/**
 * E2E 一键 runner（CAS-281 Stage 5）—— `pnpm test:e2e` 全跑核心套件。
 *
 * 用法：
 *   pnpm test:e2e              # 全跑核心套件（需 SOCKET_URL 指向活服务）
 *   pnpm test:e2e -- --smoke   # 只跑免 LLM 冒烟（CI 无密钥门）
 *   pnpm test:e2e -- --only=e2e,e2e-isolation
 *   pnpm test:e2e -- --skip=e2e-dormancy
 *   pnpm test:e2e -- --list    # 列出套件清单
 *
 * 约定：
 * - 套件间串行，各自独立进程；单个超时（默认 5min）判失败不拖死全局。
 * - 有 .env 时统一注入 --env-file=.env（历史套件手写的加载方式收敛到一处）。
 * - 默认套件清单是「核心套件」——新套件进 package.json 后要在下面登记。
 * - 汇总表 + 非零退出：任何套件失败 exit 1（CI「红了不许合」的落点）。
 */
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ENV_FILE = join(ROOT, '.env')
const DEFAULT_TIMEOUT_MS = 5 * 60_000

/** 核心套件清单（顺序即执行顺序：快的在前） */
const SUITES = [
  { name: 'e2e-smoke', file: 'e2e-smoke.mjs', smoke: true, timeout: 120_000 },
  { name: 'e2e-persistence', file: 'e2e-persistence.mjs', selfContained: true, timeout: 120_000 },
  { name: 'e2e-vault', file: 'e2e-vault.mjs', timeout: 120_000 },
  { name: 'e2e-upload-limits', file: 'e2e-upload-limits.mjs', selfContained: true, timeout: 120_000 },
  { name: 'e2e', file: 'e2e.mjs', timeout: 240_000 },
  { name: 'e2e-console', file: 'e2e-console.mjs', timeout: 180_000 },
  { name: 'e2e-isolation', file: 'e2e-isolation.mjs', timeout: 300_000 },
  { name: 'e2e-files', file: 'e2e-files.mjs', timeout: 300_000 },
  { name: 'e2e-upload', file: 'e2e-upload.mjs', timeout: 300_000 },
  { name: 'e2e-shell', file: 'e2e-shell.mjs', timeout: 300_000 },
  { name: 'e2e-plan', file: 'e2e-plan.mjs', timeout: 300_000 },
  { name: 'e2e-mcp', file: 'e2e-mcp.mjs', timeout: 300_000 },
  { name: 'e2e-main-side', file: 'e2e-main-side.mjs', timeout: 420_000 },
  { name: 'e2e-steer', file: 'e2e-steer.mjs', timeout: 420_000 },
  { name: 'e2e-approval', file: 'e2e-approval.mjs', timeout: 420_000 },
  { name: 'e2e-memory', file: 'e2e-memory.mjs', timeout: 420_000 },
  { name: 'e2e-constitution', file: 'e2e-constitution.mjs', timeout: 420_000 },
  { name: 'e2e-spaces', file: 'e2e-spaces.mjs', timeout: 420_000 },
  { name: 'e2e-schedules', file: 'e2e-schedules.mjs', timeout: 420_000 },
  { name: 'e2e-stage4-isolation', file: 'e2e-stage4-isolation.mjs', timeout: 420_000 },
  { name: 'e2e-dormancy', file: 'e2e-dormancy.mjs', sandbox: true, timeout: 420_000 },
  { name: 'e2e-chaos', file: 'e2e-chaos.mjs', sandbox: true, timeout: 420_000 },
]

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const flagValue = (name) => {
  const a = args.find((x) => x.startsWith(`--${name}=`))
  return a ? a.split('=').slice(1).join('=') : undefined
}

if (flag('list')) {
  for (const s of SUITES) {
    console.log(
      `${s.name.padEnd(22)} ${s.file.padEnd(28)} ` +
        `${s.smoke ? '[smoke] ' : ''}${s.selfContained ? '[self-contained] ' : ''}${s.sandbox ? '[needs-sandbox] ' : ''}`.trim(),
    )
  }
  process.exit(0)
}

const smokeOnly = flag('smoke')
const only = flagValue('only')?.split(',').filter(Boolean)
const skip = new Set(flagValue('skip')?.split(',').filter(Boolean) ?? [])

const selected = SUITES.filter((s) => {
  if (only) return only.includes(s.name)
  if (smokeOnly) return s.smoke || s.selfContained
  return true
}).filter((s) => !skip.has(s.name))

if (!selected.length) {
  console.error('没有选中任何套件（检查 --only/--skip/--smoke）')
  process.exit(2)
}

console.log(`e2e runner：${selected.length} 个套件，SOCKET_URL=${process.env.SOCKET_URL ?? '(默认 localhost:4000)'}${smokeOnly ? '，smoke 模式' : ''}`)
if (existsSync(ENV_FILE)) console.log(`注入 --env-file=.env`)

function runSuite(s) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const argv = [...(existsSync(ENV_FILE) ? ['--env-file=.env'] : []), join(ROOT, 'scripts', s.file)]
    const child = spawn('node', argv, {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ ...s, ok: false, ms: Date.now() - t0, out, err: `超时 ${s.timeout}ms` })
    }, s.timeout ?? DEFAULT_TIMEOUT_MS)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ...s, ok: false, ms: Date.now() - t0, out, err: e.message })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ ...s, ok: code === 0, ms: Date.now() - t0, out, err: code === 0 ? undefined : `exit ${code}` })
    })
  })
}

const results = []
for (const s of selected) {
  process.stdout.write(`\n━━━ ${s.name} ${'─'.repeat(Math.max(1, 40 - s.name.length))}\n`)
  const r = await runSuite(s)
  // 尾部留 30 行足够定位，又不淹没汇总
  const tail = r.out.trim().split('\n').slice(-30).join('\n')
  if (tail) process.stdout.write(tail + '\n')
  results.push(r)
  console.log(`${r.ok ? '✅' : '❌'} ${s.name}  ${(r.ms / 1000).toFixed(1)}s${r.err ? `  (${r.err})` : ''}`)
}

console.log('\n═══════════ 汇总 ═══════════')
let failed = 0
for (const r of results) {
  if (!r.ok) failed++
  console.log(`${r.ok ? '✅' : '❌'} ${r.name.padEnd(24)} ${(r.ms / 1000).toFixed(1).padStart(7)}s${r.err ? `  ${r.err}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)
