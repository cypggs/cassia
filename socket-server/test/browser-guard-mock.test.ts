/**
 * browser-guard 扩展 mock 驱动集成测试（CAS-281 审核补齐）：
 * 最小 ExtensionAPI mock 注册扩展，喂合成 tool_result，
 * 验证「真实事件 → 两阶段 notify 负载」全接线。
 * 模块级状态（wallStates/lastBlockedAt/sawReloginAttempt）跨用例持久，
 * 每个用例用唯一 URL 隔离；凭据文件用临时目录造/删。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import ext from '../../agent-runtime/pi-extension/browser-guard.js'

interface CapturedNotify {
  message: string
  level: string
}

function mockPi() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const notifies: CapturedNotify[] = []
  const api = {
    on: (ev: string, fn: (...args: unknown[]) => unknown) => handlers.set(ev, fn),
    registerTool: () => {},
    _handlers: handlers,
  }
  const ctx = { ui: { notify: (m: string, level: string) => notifies.push({ message: m, level }) } }
  return { api, ctx, handlers, notifies }
}

const toolResult = (text: string) => ({ toolCallId: 't1', content: [{ type: 'text', text }] })
const flush = () => new Promise((r) => setImmediate(r))
async function withCred(host: string, fn: () => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-bg-fixture-'))
  const prev = process.env.CASSIA_VAULT_DIR
  process.env.CASSIA_VAULT_DIR = dir
  try {
    writeFileSync(join(dir, host + '.env'), 'LOGIN_USER=u\nLOGIN_PASS=p\n', {mode:0o600})
    await fn()
  } finally {
    if (prev == null) delete process.env.CASSIA_VAULT_DIR
    else process.env.CASSIA_VAULT_DIR = prev
    rmSync(dir, {recursive:true, force:true})
  }
}

test('接线：登录墙且无凭据 → notify blocked(no_credential) + warning', async () => {
  const { api, ctx, handlers, notifies } = mockPi()
  ext(api as never)
  const onResult = handlers.get('tool_result')!
  onResult(toolResult('打开 https://t1-nocred.example/login 看到 Sign in to continue'), ctx)
  await flush()
  assert.equal(notifies.length, 1)
  const payload = JSON.parse(notifies[0].message)
  assert.equal(payload.__cassiaBrowser, 'login_wall')
  assert.equal(payload.phase, 'blocked')
  assert.equal(payload.reason, 'no_credential')
  assert.equal(payload.credSaved, false)
  assert.equal(notifies[0].level, 'warning')
})

test('接线：同 URL 5 分钟内限频，不重复 blocked', async () => {
  const { api, ctx, handlers, notifies } = mockPi()
  ext(api as never)
  const onResult = handlers.get('tool_result')!
  const text = '打开 https://t2-rate.example/login 看到 Sign in to continue'
  onResult(toolResult(text), ctx)
  onResult(toolResult(text), ctx)
  await flush()
  assert.equal(notifies.length, 1)
})

test('接线全路径：有凭据 → auto_relogin(info) → relogin 尝试 → 墙仍在×2 → blocked(relogin_failed)', async () => {
  const host = 't3-full.example'
  await withCred(host, async () => {
    const { api, ctx, handlers, notifies } = mockPi()
    ext(api as never)
    const onResult = handlers.get('tool_result')!
    const wall = `打开 https://${host}/login 看到 Sign in to continue`

    // 第 1 次命中：有凭据 → auto_relogin
    onResult(toolResult(wall), ctx)
    await flush()
    assert.equal(notifies.length, 1)
    let payload = JSON.parse(notifies[0].message)
    assert.equal(payload.phase, 'auto_relogin')
    assert.equal(payload.credSaved, true)
    assert.equal(notifies[0].level, 'info')

    // agent 按指引跑 relogin.cjs（标记浏览器级尝试）
    onResult(toolResult(`node /opt/cassia-desktop/bin/relogin.cjs https://${host}/login 退出码 0`), ctx)

    // 重登后墙仍在 × grace(2) 次 → blocked(relogin_failed)
    onResult(toolResult(wall), ctx)
    onResult(toolResult(wall), ctx)
    await flush()
    const blocked = notifies.map((n) => JSON.parse(n.message)).filter((p) => p.phase === 'blocked')
    assert.equal(blocked.length, 1)
    assert.equal(blocked[0].reason, 'relogin_failed')
  })
})

test('接线：临时保险箱目录（CASSIA_VAULT_DIR/<host>）同样被识别为已保存凭据', async () => {
  const host = 't4-tmpvault.example'
  const dir = mkdtempSync(join(tmpdir(), 'cassia-bg-vault-'))
  const prev = process.env.CASSIA_VAULT_DIR
  process.env.CASSIA_VAULT_DIR = dir
  writeFileSync(join(dir, host), 'LOGIN_USER=u\nLOGIN_PASS=p\n', { mode: 0o600 })
  try {
    const { api, ctx, handlers, notifies } = mockPi()
    ext(api as never)
    const onResult = handlers.get('tool_result')!
    onResult(toolResult(`打开 https://${host}/login 看到 Sign in to continue`), ctx)
    await flush()
    assert.equal(notifies.length, 1)
    const payload = JSON.parse(notifies[0].message)
    assert.equal(payload.phase, 'auto_relogin')
    assert.equal(payload.credSaved, true)
  } finally {
    if (prev === undefined) delete process.env.CASSIA_VAULT_DIR
    else process.env.CASSIA_VAULT_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
