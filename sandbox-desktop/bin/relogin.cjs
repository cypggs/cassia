#!/usr/bin/env node
/**
 * cassia-relogin：登录墙自动重登（CAS-281 Stage 5 清单第 5 项补齐）。
 *
 * 用法: node /opt/cassia-desktop/bin/relogin.cjs <url>
 *
 * 约定：凭据文件 /tmp/cassia-vault/<host>.env（host = URL 域名，如 github.com），
 * 由用户存入保险箱后经 vault_inject 注入，内容为 KEY=VALUE 行：
 *   LOGIN_USER=you@example.com
 *   LOGIN_PASS=your-password
 *
 * 行为（确定性，不看模型脸色）：
 *   0. 页面没有密码框（已登录或无需登录）→ 退出码 0，relogin=not_needed；
 *   3. 凭据缺失/字段不全 → 退出码 3，stderr 写明缺什么；
 *   1. 提交后复检密码框仍在 → 退出码 1（卡点：仍停留登录页，可能有验证码/
 *      二次验证/风控/凭据错误），stderr 输出 JSON 说明；
 *   0. 密码框消失 → 退出码 0，输出落地页标题。
 *
 * 结尾必须 disconnect（CDP 连接会撑住事件循环，脚本不退出命令会挂到超时）。
 */
'use strict'

const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createRequire } = require('node:module')

async function main() {
  const url = process.argv[2]
  if (!url) {
    console.error('用法: relogin.cjs <url>')
    process.exit(64)
  }
  let target
  try {
    target = new URL(url)
  } catch {
    console.error("URL 不合法")
    process.exit(64)
  }
  const host = target.hostname
  if (target.protocol !== 'https:' || target.port || target.username || target.password ||
      !/^[a-z0-9-]+(?:[.][a-z0-9-]+)*$/i.test(host)) throw new Error('Untrusted credential origin')

  let creds = {}
  const envDir = process.env.CASSIA_VAULT_DIR
  const candidates = [
    ...(envDir ? [join(envDir, `${host}.env`), join(envDir, host)] : []),
    join('/tmp/cassia-vault', `${host}.env`),
    join('/tmp/cassia-vault', host),
  ]
  let credPath = candidates[0]
  let raw = null
  for (const p of candidates) {
    try {
      raw = readFileSync(p, 'utf8')
      credPath = p
      break
    } catch { /* try next candidate */ }
  }
  if (raw !== null) {
    for (const line of raw.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
      if (m) creds[m[1]] = m[2]
    }
  } else {
    console.error(
      JSON.stringify({
        ok: false,
        reason: 'no_saved_credential',
        note: `未找到 ${host} 的已保存凭据（已查找 ${candidates.join(', ')}）。请让用户在保险箱保存名为 ${host} 的凭据（内容 LOGIN_USER / LOGIN_PASS 两行）并 vault_inject 注入，或画面接管登录。`,
      }),
    )
    process.exit(3)
  }
  if (!creds.LOGIN_USER || !creds.LOGIN_PASS) {
    console.error(JSON.stringify({ ok: false, reason: 'bad_credential_format', note: '凭据文件缺少 LOGIN_USER / LOGIN_PASS 字段' }))
    process.exit(3)
  }

  // playwright-core 全局安装（镜像内），用 createRequire + 全局路径解析
  const req = createRequire(__filename)
  const playwrightPath = req.resolve('playwright-core', {paths:['/usr/local/lib/node_modules']})
  const { chromium } = await import(playwrightPath)

  const browser = await chromium.connectOverCDP('http://localhost:9222')
  try {
    const ctx = browser.contexts()[0]
    let page = ctx.pages().find((p) => p.url().split('/',3).join('/') === target.origin) ?? ctx.pages()[0]
    if (!page) page = await ctx.newPage()
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.waitForTimeout(1500)

    const hasVisiblePassword = () =>
      page.evaluate(() => {
        const els = [...document.querySelectorAll('input[type=password]')]
        return els.some((el) => el.offsetParent !== null)
      })

    if (!(await hasVisiblePassword())) {
      console.log(JSON.stringify({ ok: true, relogin: 'not_needed', note: '页面没有密码框（可能已登录或无需登录）' }))
      return
    }

    if (new URL(page.url()).origin !== target.origin) throw new Error('Origin changed')
    const filled = await page.evaluate(
      ([user, pass, origin]) => {
        if (location.origin !== origin) throw new Error('Origin changed')
        const pwd = [...document.querySelectorAll('input[type=password]')].find((el) => el.offsetParent !== null)
        if (!pwd) return false
        if (pwd.form && new URL(pwd.form.action).origin !== origin) throw new Error('Form origin changed')
        const scope = pwd.form ?? pwd.closest('form') ?? document
        // 最简确定性策略：表单内第一个可见的非密码输入框当作用户名框
        const userEl = [...scope.querySelectorAll('input')].find(
          (el) => el !== pwd && el.type !== 'hidden' && el.type !== 'password' && el.offsetParent !== null,
        )
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        for (const [el, v] of [
          [userEl, user],
          [pwd, pass],
        ]) {
          if (!el) continue
          el.focus()
          setter.call(el, v)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        return true
      },
      [creds.LOGIN_USER, creds.LOGIN_PASS, target.origin],
    )
    if (!filled) {
      console.log(JSON.stringify({ ok: true, relogin: 'not_needed', note: '提交前密码框已消失' }))
      return
    }

    if (new URL(page.url()).origin !== target.origin) throw new Error('Origin changed')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(3_000)

    if (await hasVisiblePassword()) {
      console.error(
        JSON.stringify({
          ok: false,
          reason: 'still_on_login_page',
          note: '提交后仍停留在登录页（密码框仍在）——可能凭据错误、需要验证码/二次验证，或站点风控。请用户画面接管完成登录。',
        }),
      )
      process.exit(1)
    }
    const title = await page.title().catch(() => '')
    console.log(JSON.stringify({ ok: true, relogin: 'success', title }))
  } finally {
    await browser.close().catch(() => {})
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, reason: 'script_error', note: '无法安全完成重登，请手动接管' }))
  process.exit(1)
})
