import type { ApprovalCategory, ApprovalRiskLevel, ApprovalSpec } from './events.js'

/**
 * 确定性危险动作分类器 + 动作规格签名（CAS-279 Stage 3）。
 *
 * 设计原则：
 *   1. **硬约束在代码边，不靠 prompt 自觉**：由 `pi-extension/approval-guard.ts`
 *      在 `tool_call` 钩子中同步/阻塞判定，控制面与扩展两侧共享本模块。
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
  if (expanded === '~') expanded = cwd
  else if (expanded.startsWith('~/')) expanded = `${cwd}/${expanded.slice(2)}`
  else if (expanded.startsWith('$HOME/')) expanded = `${cwd}/${expanded.slice(6)}`
  else if (expanded === '$HOME') expanded = cwd
  const combined = expanded.startsWith('/') ? expanded : `${cwd}/${expanded}`
  const segs: string[] = []
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') segs.pop()
    else segs.push(part)
  }
  return '/' + segs.join('/')
}

// ── Shell 语句拆分与解析（识别引号，避免把 echo "rm foo" 误判为 rm） ──

interface ShellSegment {
  raw: string
  tokens: string[]
  cmd: string
}

function splitShellSegments(command: string): ShellSegment[] {
  const rawSegments: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    const next = command[i + 1]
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
    if (ch === '\n' || ch === ';') {
      if (cur.trim()) rawSegments.push(cur.trim())
      cur = ''
      continue
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) rawSegments.push(cur.trim())
      cur = ''
      i++
      continue
    }
    if (ch === '|') {
      if (cur.trim()) rawSegments.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) rawSegments.push(cur.trim())

  const out: ShellSegment[] = []
  for (const seg of rawSegments) {
    const tokens = tokenizeShell(seg)
    if (!tokens.length) continue
    // 跳过前置环境变量赋值（FOO=bar rm x）与 env/command/nohup/timeout 包装器
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++
    if (idx < tokens.length && (tokens[idx] === 'env' || tokens[idx] === 'command' || tokens[idx] === 'nohup')) {
      idx++
      while (idx < tokens.length && (/^-/.test(tokens[idx]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) idx++
    }
    const sliced = tokens.slice(idx)
    if (!sliced.length) continue
    const cmd = baseName(sliced[0])
    out.push({ raw: seg, tokens: sliced, cmd })

    // 递归检查 bash -c "..." / sh -c "..." / eval "..." 里的嵌套命令，防止套壳绕过
    if ((cmd === 'bash' || cmd === 'sh' || cmd === 'zsh' || cmd === 'dash') && sliced.includes('-c')) {
      const ci = sliced.indexOf('-c')
      const inner = sliced[ci + 1]
      if (inner) out.push(...splitShellSegments(inner))
    } else if (cmd === 'eval' && sliced.length > 1) {
      out.push(...splitShellSegments(sliced.slice(1).join(' ')))
    }
  }
  return out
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

// ── 规则匹配表 ───────────────────────────────────────────────────────

const PROD_CONFIG_PATH_RES: Array<{ re: RegExp; rule: string }> = [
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

function matchProdConfigPath(rawPath: string, cwd: string): { normalized: string; rule: string } | null {
  const norm = normalizePosixPath(rawPath, cwd)
  if (!norm) return null
  for (const item of PROD_CONFIG_PATH_RES) {
    if (item.re.test(norm)) return { normalized: norm, rule: item.rule }
  }
  return null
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
  if (trimmed === '/' || trimmed === '/*' || trimmed === '~' || trimmed === '~/' || trimmed === '$HOME' || trimmed === '$HOME/') {
    return true
  }
  const norm = normalizePosixPath(trimmed, cwd)
  if (HARD_DENY_RM_TARGETS.has(norm)) return true
  if (norm === normalizePosixPath(cwd, cwd)) return true
  return false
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

  const segments = splitShellSegments(trimmed)

  for (const seg of segments) {
    const { cmd, tokens, raw } = seg
    const args = tokens.slice(1)
    const nonFlagArgs = args.filter((a) => !a.startsWith('-'))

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

    // Python / Node 内联代码删除文件或对外发送
    if (cmd === 'python' || cmd === 'python3' || cmd === 'node' || cmd === 'perl' || cmd === 'ruby') {
      if (/\b(os\.remove|os\.unlink|shutil\.rmtree|\.unlink\s*\(|fs\.rmSync|fs\.rm\s*\(|fs\.unlinkSync|fs\.unlink\s*\(|fs\.rmdir)\b/.test(raw)) {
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
      if (/\b(smtplib|requests\.(post|put|patch|delete)|httpx\.(post|put|patch|delete)|urllib\.request\.Request\([^)]*method\s*=\s*['"](POST|PUT|DELETE|PATCH))/i.test(raw) ||
          /fetch\s*\([^)]*method\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/i.test(raw)) {
        matches.push({
          category: 'external_send',
          riskLevel: 'high',
          action: `bash:${cmd}_external_send`,
          title: '通过脚本对外发送请求/邮件',
          target: extractUrlFromText(raw) ?? sanitizeApprovalText(raw, 120),
          matchedRule: `bash:${cmd}_external_send`,
          severity: 60,
        })
      }
    }

    // 2. 对外发送（external_send）
    if (cmd === 'curl' || cmd === 'wget' || cmd === 'http' || cmd === 'xh') {
      const mutatingCurl =
        cmd === 'curl' &&
        (args.some((a) =>
          ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '--json'].includes(a) ||
          a.startsWith('-d') || a.startsWith('--data=') || a.startsWith('--json='),
        ) ||
          args.some((a, i) => (a === '-X' || a === '--request') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? '')) ||
          args.some((a) => /^-(?:X|--request=)(POST|PUT|PATCH|DELETE)$/i.test(a)))
      const mutatingWget =
        cmd === 'wget' &&
        args.some((a) => a.startsWith('--post-data') || a.startsWith('--post-file') || /^--method=(POST|PUT|PATCH|DELETE)$/i.test(a))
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

    if (cmd === 'scp' || cmd === 'sftp' || cmd === 'ftp' || cmd === 'ssh' || (cmd === 'rsync' && args.some((a) => /[^/]:/.test(a)))) {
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
    if (cmd === 'sudo') {
      matches.push({
        category: 'prod_config',
        riskLevel: 'critical',
        action: 'bash:sudo',
        title: '提权执行系统管理命令（sudo）',
        target: sanitizeApprovalText(args.slice(0, 4).join(' ') || 'sudo', 160),
        matchedRule: 'bash:sudo',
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
        target: sanitizeApprovalText(tokens[0], 160),
        matchedRule: 'bash:deploy_script',
        severity: 80,
      })
    }

    // 检查 bash 写入/重定向/覆写受保护的生产配置文件（如 > .env.production、sed -i、tee、cp、mv）
    const isFileWriteCmd =
      ['tee', 'cp', 'mv', 'chmod', 'chown'].includes(cmd) ||
      (cmd === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i'))) ||
      />{1,2}\s*\S+/.test(raw)
    if (isFileWriteCmd) {
      const candidatePaths: string[] = [...nonFlagArgs]
      const redirMatches = raw.matchAll(/>{1,2}\s*['"]?([^\s'";|&]+)/g)
      for (const m of redirMatches) {
        if (m[1]) candidatePaths.push(m[1])
      }
      for (const cp of candidatePaths) {
        const hit = matchProdConfigPath(cp, cwd)
        if (hit) {
          matches.push({
            category: 'prod_config',
            riskLevel: 'critical',
            action: 'bash:modify_prod_config',
            title: '修改生产/系统配置文件',
            target: hit.normalized,
            matchedRule: `bash:${hit.rule}`,
            severity: 75,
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

/**
 * 确定性危险动作判定主入口：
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
    matched = classifyBashCommand(command, cwd)
    paramsSummary = sanitizeApprovalText(command, 260)
  } else if (toolName === 'write' || toolName === 'edit' || toolName === 'multi_edit') {
    const rawPath = String(safeInput.path ?? safeInput.file_path ?? '').trim()
    if (!rawPath) return null
    const hit = matchProdConfigPath(rawPath, cwd)
    if (hit) {
      matched = {
        category: 'prod_config',
        riskLevel: 'critical',
        action: `${toolName}:prod_config`,
        title: toolName === 'write' ? '写入生产/系统配置文件' : '编辑生产/系统配置文件',
        target: hit.normalized,
        matchedRule: `${toolName}:${hit.rule}`,
        severity: 75,
      }
      const preview =
        toolName === 'write'
          ? `path=${hit.normalized} (${String(safeInput.content ?? '').length} chars)`
          : `path=${hit.normalized} (${Array.isArray(safeInput.edits) ? safeInput.edits.length : 1} edit(s))`
      paramsSummary = sanitizeApprovalText(preview, 260)
    }
  } else if (
    toolName !== 'read' &&
    toolName !== 'ls' &&
    toolName !== 'find' &&
    toolName !== 'grep' &&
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
    if (matched) {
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
