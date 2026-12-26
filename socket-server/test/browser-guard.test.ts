import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { detectLoginWall } from '../../agent-runtime/pi-extension/browser-guard.js'

/**
 * 浏览器登录墙检测（CAS-281 Stage 5 浏览器会话守卫）。
 * 双确认：URL 签名 + 文案签名同时命中才算，防代码内容误报。
 */
const EXT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../agent-runtime/pi-extension')

test('detectLoginWall 命中常见登录页（URL+文案双确认）', () => {
  const samples = [
    'Navigating to https://github.com/login returned page title "Sign in to GitHub · GitHub"',
    'https://example.com/auth/session\nSign in to continue to your account. Enter your password below.',
    '浏览器停在 https://accounts.google.com/signin/v2/identifier，页面要求登录（Sign in）',
    'http://internal.corp/login?next=/dashboard 页面显示「请登录后访问」',
  ]
  for (const s of samples) {
    const hit = detectLoginWall(s)
    assert.ok(hit, `应命中: ${s.slice(0, 60)}`)
    assert.ok(hit!.url.startsWith('http'))
  }
})

test('detectLoginWall 不误报普通内容', () => {
  const negatives = [
    // 只有 URL 没有文案
    'Opened https://example.com/login-page-design-article for reading',
    // 只有文案没有 URL
    'The README says: Sign in to your account to use this feature. (描述文档，非页面)',
    // 代码内容
    'const url = req.body.callback + "/login"; // 拼接登录跳转',
    // 空串
    '',
  ]
  for (const s of negatives) {
    assert.equal(detectLoginWall(s), null, `不应命中: ${s.slice(0, 60)}`)
  }
})

test('detectLoginWall 返回截断的 snippet', () => {
  const long = 'https://github.com/login ' + 'Sign in to GitHub. '.repeat(50)
  const hit = detectLoginWall(long)
  assert.ok(hit)
  assert.ok(hit!.snippet.length <= 160)
  assert.ok(hit!.url.length <= 200)
})

void EXT_DIR
