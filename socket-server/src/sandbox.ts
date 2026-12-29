/**
 * agent-runtime 的供给。三种模式，同一个接口：
 *
 * - **dev**：设了 `AGENT_RUNTIME_URL` 就直接用它。开发时把 runtime 跑在本机，
 *   省掉沙箱冷启动，改一行代码立刻见效。
 * - **local**：连接同机常驻的容器，文件、命令、画面均走回环地址。
 * - **cloud**：起一个 E2B / 腾讯云 AGS 沙箱，runtime 由模板的 start_cmd 自启。
 *
 * 共享沙箱模式（CAS-277，`sharedSandbox: true`）：
 *   - 同一用户的所有 session 共用这一个 RuntimeHandle（文件根为 `/home/user`，
 *     本机开发为 `WORKSPACE/shared/<userKey>`）。
 *   - 列出文件时自动跳过隐藏目录（`.chromium`、`.pi`、`.cache`、`.supervisor` 等），
 *     既避免拉出数千条浏览器缓存，也保证只展示用户工作区文件。
 * 旧模式（`SHARED_SANDBOX=0` 回滚）：
 *   - 每个 session 独立沙箱，文件根为 `/home/user/workspace/<sessionId>`。
 */

import { sandboxProvider, LOCAL_ID, LOCAL_RUNTIME, LOCAL_ENVD, LOCAL_SCREEN } from './sandbox-provider.js'
import type { Sandbox } from 'e2b'
import { agsHeaders, isAgs } from './ags.js'
import { buildSandboxModelsJson, resolveModel } from './models.js'
import { hostCredential, hasModelCredential } from './model-relay.js'
import { userSandboxKey } from './store.js'
import { SANDBOX_VAULT_DIR } from './vault-lifecycle.js'

export interface RuntimeHandle {
  /** AGS 管理凭证只用于服务端到沙箱的请求 */
  headers?: Record<string, string>
  pause?(): Promise<void>
  sandboxId: string
  /** 本沙箱使用的模板名（如 cassia / cassia-lite / local） */
  template: string
  /** agent-runtime 的 WebSocket 地址 */
  wsUrl: string
  /** attach 时发给 agent-runtime 的鉴权 token（对应 runtime 的 RUNTIME_AUTH_TOKEN） */
  token?: string
  /** 沙箱画面上游。原生 E2B 直连，AGS 由服务端添加鉴权头。 */
  vncUrl?: string
  webRTCUrl?: string
  /** 续期硬超时（带 60s 防抖） */
  touch(): void
  /** 恢复被暂停的沙箱（本机模式 no-op） */
  resume(): Promise<void>
  kill(): Promise<void>
  /** 附件通道：工作区根内的相对路径读写与列表 */
  writeFile(rel: string, data: Buffer | ReadableStream<Uint8Array>): Promise<void>
  readFile(rel: string): Promise<ReadableStream<Uint8Array>>
  readTextFile(rel: string): Promise<string | null>
  deleteFile(rel: string): Promise<boolean>
  fileExists(rel: string): Promise<boolean>
  listFiles(): Promise<{ path: string; size: number; mtime: number }[]>
  /** uploads/ 目录当前总字节数（上传配额硬限制用；目录不存在返回 0） */
  uploadsSize(): Promise<number>
  /**
   * 轻量命令执行（Stage 4 条件型 Hook 轮询与今昔对比复核）：
   * 直接在用户沙箱内以非特权 user 执行，不唤醒 pi、不消耗 LLM token，不注入模型密钥。
   */
  execCommand(
    command: string,
    opts?: { timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>
  /** 凭据保险箱受控注入/清理：写到临时目录（容器内为 tmpfs），目录 700 / 文件 600 */
  writeVaultSecret?(name: string, plain: string): Promise<string>
  deleteVaultSecret?(name: string): Promise<void>
  clearVaultSecrets?(): Promise<void>
}

export interface ProvisionOptions {
  model: string
  sessionId: string
  sharedSandbox?: boolean
  userId?: string | null
}

const RUNTIME_PORT = 8330
const VNC_PORT = 5901
const NEKO_PORT = 8333

/** 模板里烤死的旧会话工作区根（SHARED_SANDBOX=0） */
const E2B_WORKSPACE = '/home/user/workspace'
/** 共享沙箱模式下的用户共享 home 根（SHARED_SANDBOX=1） */
const E2B_SHARED_HOME = '/home/user'

/** 带画面通道的模板。lite 只有 runtime，没有 Xorg / x11vnc / neko。 */
const SCREEN_TEMPLATES = new Set(['cassia', 'agentbox'])

function sanitizeUserKey(raw?: string | null): string {
  const clean = userSandboxKey(raw).replace(/[^a-zA-Z0-9._-]/g, '_')
  return clean || 'default'
}

export async function provision(opts: ProvisionOptions): Promise<RuntimeHandle> {
  if (sandboxProvider() === 'local') {
    if (opts.userId) throw new Error('本地容器不允许跨用户共用')
    return localDesktop(opts.sessionId, opts.model, opts.sharedSandbox)
  }
  const local = process.env.AGENT_RUNTIME_URL
  if (local) {
    const root = process.env.WORKSPACE
    const shared = !!opts.sharedSandbox
    const scopeDir = shared ? `shared/${sanitizeUserKey(opts.userId)}` : opts.sessionId
    return {
      sandboxId: shared ? `local-${sanitizeUserKey(opts.userId)}` : 'local',
      template: 'local',
      wsUrl: local.replace(/\/$/, '') + '/ws',
      token: process.env.RUNTIME_AUTH_TOKEN,
      touch() {},
      async resume() {},
      async kill() {},
      async writeFile(rel, data) {
        const fs = await import('node:fs/promises')
        const p = localPath(root, scopeDir, rel)
        await fs.mkdir(p.slice(0, p.lastIndexOf('/')), { recursive: true })
        if (Buffer.isBuffer(data)) await fs.writeFile(p, data)
        else await fs.writeFile(p, await collect(data))
      },
      async readFile(rel) {
        const fs = await import('node:fs/promises')
        return bufferStream(await fs.readFile(localPath(root, scopeDir, rel)))
      },
      async readTextFile(rel) {
        const fs = await import('node:fs/promises')
        try {
          return await fs.readFile(localPath(root, scopeDir, rel), 'utf8')
        } catch {
          return null
        }
      },
      async deleteFile(rel) {
        const fs = await import('node:fs/promises')
        try {
          await fs.rm(localPath(root, scopeDir, rel), { force: true })
          return true
        } catch {
          return false
        }
      },
      async fileExists(rel) {
        const fs = await import('node:fs/promises')
        try {
          await fs.access(localPath(root, scopeDir, rel))
          return true
        } catch {
          return false
        }
      },
      async listFiles() {
        const fs = await import('node:fs/promises')
        const base = localPath(root, scopeDir, '.')
        const out: { path: string; size: number; mtime: number }[] = []
        const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
          if (depth > 4) return
          for (const ent of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
            if (ent.name.startsWith('.') || ent.name === 'node_modules') continue
            const rel = prefix ? `${prefix}/${ent.name}` : ent.name
            if (ent.isDirectory()) await walk(`${dir}/${ent.name}`, rel, depth + 1)
            else {
              const st = await fs.stat(`${dir}/${ent.name}`)
              out.push({ path: rel, size: st.size, mtime: st.mtimeMs })
            }
          }
        }
        await walk(base, '', 0)
        return out.sort((a, b) => b.mtime - a.mtime)
      },
      async uploadsSize() {
        const fs = await import('node:fs/promises')
        const dir = localPath(root, scopeDir, 'uploads')
        let total = 0
        const walk = async (d: string): Promise<void> => {
          for (const ent of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
            const p = `${d}/${ent.name}`
            if (ent.isDirectory()) await walk(p)
            else total += (await fs.stat(p)).size
          }
        }
        await walk(dir)
        return total
      },
      async execCommand() {
        // A local runtime URL does not imply a sandbox on the control-plane host.
        throw new Error('轮询和复核脚本需要隔离沙箱，本机模式不执行脚本')
      },
      async writeVaultSecret(name, plain) {
        const fs = await import('node:fs/promises')
        const dir = localPath(root, scopeDir, '.cassia-vault')
        const file = `${dir}/${name}`
        await fs.mkdir(dir, { recursive: true, mode: 0o700 })
        await fs.chmod(dir, 0o700)
        await fs.writeFile(file, `${plain}\n`, { encoding: 'utf8', mode: 0o600 })
        await fs.chmod(file, 0o600)
        return file
      },
      async deleteVaultSecret(name) {
        const fs = await import('node:fs/promises')
        await fs.rm(localPath(root, scopeDir, `.cassia-vault/${name}`), { force: true }).catch(() => {})
      },
      async clearVaultSecrets() {
        const fs = await import('node:fs/promises')
        await fs.rm(localPath(root, scopeDir, '.cassia-vault'), { recursive: true, force: true }).catch(() => {})
      },
    }
  }
  return provisionE2B(opts)
}

/** 本机模式拼路径：WORKSPACE 未设时无法定位 runtime 的目录，明说原因 */
function localPath(root: string | undefined, scopeDir: string, rel: string): string {
  if (!root) throw new Error('本机模式传文件需要 WORKSPACE 环境变量（和 runtime 同一个）')
  return `${root}/${scopeDir}/${rel}`
}

async function collect(s: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  const reader = s.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

function bufferStream(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.enqueue(buf); c.close() } })
}

/** e2b files.write 吃 ArrayBuffer 不吃 Buffer —— Buffer 转底层 ArrayBuffer 再传 */
function toUploadPayload(
  data: Buffer | ReadableStream<Uint8Array>,
): ArrayBuffer | ReadableStream<Uint8Array> {
  if (!Buffer.isBuffer(data)) return data
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
}

/** Only attach to the installed container. No cloud lifecycle calls or host filesystem access. */
async function localDesktop(sessionId: string, model: string, shared?: boolean): Promise<RuntimeHandle> {
  if (!shared) throw new Error('本地容器需要 SHARED_SANDBOX=1')
  if (!hostCredential('CASSIA_SIGNING_KEY')) throw new Error('本地容器需要 CASSIA_SIGNING_KEY')
  const { Sandbox } = await import('e2b')
  // SDK debug mode binds the envd client directly, bypassing the E2B API.
  const sbx = await Sandbox.connect(LOCAL_ID, { debug: true, sandboxUrl: `http://${LOCAL_ENVD}` })
  async function ready() {
    await Promise.all([LOCAL_RUNTIME + '/healthz', LOCAL_ENVD + '/health'].map(async (path) => {
      const response = await fetch('http://' + path, { redirect: 'error', signal: AbortSignal.timeout(4000) })
      if (!response.ok) throw new Error(`本地沙箱未就绪 (HTTP ${response.status})`)
    }))
  }
  await ready()
  const models = hasModelCredential(model) ? buildSandboxModelsJson(model) : undefined
  if (models) await writePiAgentFile(sbx, 'models.json', models)
  if (process.env.MCP_SERVERS) await writePiAgentFile(sbx, 'mcp.json', process.env.MCP_SERVERS)
  return {
    sandboxId: LOCAL_ID,
    template: LOCAL_ID,
    wsUrl: `ws://${LOCAL_RUNTIME}/ws`,
    vncUrl: `ws://${LOCAL_SCREEN}/websockify`,
    headers: {}, // Trigger the same server-side screen proxy as AGS.
    touch() {},
    resume: ready,
    async kill() {}, // systemd owns this persistent container.
    ...sandboxIO(() => sbx, sessionId, true),
  }
}

async function provisionE2B(opts: ProvisionOptions): Promise<RuntimeHandle> {
  const { Sandbox } = await import('e2b')

  const template = process.env.E2B_TEMPLATE ?? 'cassia-lite'
  const ags = isAgs()
  if (ags && !process.env.E2B_TEMPLATE) throw new Error('请将 E2B_TEMPLATE 设置为腾讯云自定义桌面工具名')
  const timeoutMs = Number(process.env.E2B_TIMEOUT_MS ?? 30 * 60 * 1000)
  const modelsJson = hasModelCredential(opts.model) ? buildSandboxModelsJson(opts.model) : undefined

  const metadata: Record<string, string> = opts.sharedSandbox
    ? { app: 'cassia', mode: 'shared', userId: userSandboxKey(opts.userId), sessionId: opts.sessionId }
    : { app: 'cassia', sessionId: opts.sessionId }

  const sbx = await withTimeout(
    Sandbox.create(template, {
      timeoutMs,
      requestTimeoutMs: 115_000,
      envs: {
        PI_MODEL: opts.model,
        ...(process.env.PI_PROVIDER ? { PI_PROVIDER: process.env.PI_PROVIDER } : {}),
        ...(process.env.PI_TOOLS_ADJUST ? { PI_TOOLS_ADJUST: process.env.PI_TOOLS_ADJUST } : {}),
      },
      metadata,
      secure: true,
      lifecycle: ags ? undefined : {
        onTimeout: { action: 'pause' },
        autoResume: false,
      },
    }),
    120_000,
    `沙箱创建超过 120 秒未返回（模板 ${template}）`,
  )

  try {
    await waitHealthy(sbx)
    if (modelsJson) {
      await writePiAgentFile(sbx, 'models.json', modelsJson)
    }
  } catch (e) {
    await sbx.kill().catch(() => {})
    throw e
  }

  const mcpJson = process.env.MCP_SERVERS
  if (mcpJson) {
    try {
      await writePiAgentFile(sbx, 'mcp.json', mcpJson)
    } catch (e) {
      console.warn(`[mcp] mcp.json 写入失败(会话不带 MCP 继续):`, e instanceof Error ? e.message : e)
    }
  }

  return sandboxHandle(
    sbx,
    opts.sessionId,
    timeoutMs,
    template,
    SCREEN_TEMPLATES.has(template) || ags,
    !!opts.sharedSandbox,
  )
}

async function writePiAgentFile(sbx: Sandbox, filename: string, content: string): Promise<void> {
  await sbx.commands.run('mkdir -p /home/user/.pi/agent', { user: 'user', cwd: '/home/user' })
  await sbx.files.write(`/home/user/.pi/agent/${filename}`, content, { user: 'user' })
}

function isHiddenOrIgnored(relPath: string): boolean {
  return relPath.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules')
}

function sandboxHandle(
  sbx: Sandbox,
  sessionId: string,
  timeoutMs: number,
  template: string,
  desktop: boolean,
  sharedSandbox: boolean,
): RuntimeHandle {
  const ags = isAgs()
  let pausing: Promise<void> | undefined
  return {
    sandboxId: sbx.sandboxId,
    template,
    get headers() { return agsHeaders(sbx) },
    get wsUrl() { return `wss://${sbx.getHost(RUNTIME_PORT)}/ws` },
    get vncUrl() { return desktop ? `wss://${sbx.getHost(VNC_PORT)}/websockify` : undefined },
    get webRTCUrl() { return desktop && !ags ? `wss://${sbx.getHost(NEKO_PORT)}/api/ws` : undefined },
    touch: makeTouch(() => sbx, timeoutMs),
    pause: ags ? () => {
      pausing ??= sbx.pause({ requestTimeoutMs: 90_000 }).then((paused) => {
        if (!paused) throw new Error('暂停尚未完成')
      }).finally(() => { pausing = undefined })
      return pausing
    } : undefined,
    async resume() {
      await pausing?.catch(() => {})
      sbx = await connectSandbox(sbx.sandboxId, timeoutMs)
    },
    async kill() {
      await pausing?.catch(() => {})
      await sbx.kill()
    },
    ...sandboxIO(() => sbx, sessionId, sharedSandbox),
  }
}

// Cloud resumes can rotate the envd access token, so read the current client on every call.
function sandboxIO(client: () => Sandbox, sessionId: string, sharedSandbox: boolean):
  Pick<
    RuntimeHandle,
    | 'writeFile'
    | 'readFile'
    | 'readTextFile'
    | 'deleteFile'
    | 'fileExists'
    | 'listFiles'
    | 'uploadsSize'
    | 'execCommand'
    | 'writeVaultSecret'
    | 'deleteVaultSecret'
    | 'clearVaultSecrets'
  > {
  const rootDir = sharedSandbox ? E2B_SHARED_HOME : `${E2B_WORKSPACE}/${sessionId}`
  return {
    async writeFile(rel, data) {
      await client().files.write(`${rootDir}/${rel}`, toUploadPayload(data), { user: 'user' })
    },
    async readFile(rel) {
      return client().files.read(`${rootDir}/${rel}`, { format: 'stream', user: 'user' })
    },
    async readTextFile(rel) {
      try {
        return await client().files.read(`${rootDir}/${rel}`, { format: 'text', user: 'user' })
      } catch {
        return null
      }
    },
    async deleteFile(rel) {
      try {
        await client().files.remove(`${rootDir}/${rel}`, { user: 'user' })
        return true
      } catch {
        return false
      }
    },
    async fileExists(rel) {
      try {
        return await client().files.exists(`${rootDir}/${rel}`, { user: 'user' })
      } catch {
        return false
      }
    },
    async listFiles() {
      if (!sharedSandbox) {
        const entries = await client().files.list(rootDir, { depth: 4, user: 'user' })
        return entries
          .filter((e) => e.type === 'file')
          .map((e) => ({
            path: e.path.slice(rootDir.length + 1),
            size: e.size,
            mtime: e.modifiedTime?.getTime() ?? 0,
          }))
          .sort((a, b) => b.mtime - a.mtime)
      }
      // 共享 home 模式：先 depth=1 列出顶层，跳过 .chromium/.pi/.cache/.supervisor 等
      // 隐藏目录，只对可见子目录递归 depth=3，防止浏览器缓存文件拖慢列表请求。
      const top = await client().files.list(rootDir, { depth: 1, user: 'user' })
      const out: { path: string; size: number; mtime: number }[] = []
      const dirs: string[] = []
      for (const e of top) {
        const rel = e.path.slice(rootDir.length + 1)
        if (!rel || isHiddenOrIgnored(rel)) continue
        if (e.type === 'file') {
          out.push({ path: rel, size: e.size, mtime: e.modifiedTime?.getTime() ?? 0 })
        } else if (e.type === 'dir') {
          dirs.push(e.path)
        }
      }
      for (const d of dirs.slice(0, 20)) {
        const sub = await client().files.list(d, { depth: 3, user: 'user' }).catch(() => [])
        for (const e of sub) {
          if (e.type !== 'file') continue
          const rel = e.path.slice(rootDir.length + 1)
          if (!rel || isHiddenOrIgnored(rel)) continue
          out.push({ path: rel, size: e.size, mtime: e.modifiedTime?.getTime() ?? 0 })
        }
      }
      return out.sort((a, b) => b.mtime - a.mtime)
    },
    async uploadsSize() {
      try {
        const entries = await client().files.list(`${rootDir}/uploads`, { depth: 4, user: 'user' })
        return entries.filter((e) => e.type === 'file').reduce((sum, e) => sum + e.size, 0)
      } catch {
        // uploads 目录不存在（从未上传过）按 0 计
        return 0
      }
    },
    async execCommand(command, cmdOpts) {
      const timeoutMs = Math.max(1_000, Math.min(60_000, cmdOpts?.timeoutMs ?? 15_000))
      try {
        const res = await client().commands.run(command, {
          user: 'user',
          cwd: rootDir,
          timeoutMs,
        })
        return {
          stdout: String(res.stdout ?? ''),
          stderr: String(res.stderr ?? ''),
          exitCode: typeof res.exitCode === 'number' ? res.exitCode : 0,
        }
      } catch (e) {
        const err = e as {
          result?: { stdout?: string; stderr?: string; exitCode?: number }
          stdout?: string
          stderr?: string
          exitCode?: number
          message?: string
        }
        const r = err.result ?? err
        return {
          stdout: String(r.stdout ?? ''),
          stderr: String(r.stderr ?? '') || String(err.message ?? 'command failed'),
          exitCode: typeof r.exitCode === 'number' ? r.exitCode : 1,
        }
      }
    },
    async writeVaultSecret(name, plain) {
      const sbx = client()
      const targetPath = `${SANDBOX_VAULT_DIR}/${name}`
      const quoted = `'${targetPath.replace(/'/g, "'\\''")}'`
      await sbx.commands.run(
        `mkdir -p -m 700 '${SANDBOX_VAULT_DIR}' && chmod 700 '${SANDBOX_VAULT_DIR}'`,
        { user: 'user', cwd: rootDir, timeoutMs: 10_000 },
      )
      await sbx.files.write(targetPath, toUploadPayload(Buffer.from(`${plain}\n`, 'utf8')), { user: 'user' })
      await sbx.commands.run(`chmod 600 -- ${quoted}`, { user: 'user', cwd: rootDir, timeoutMs: 10_000 })
      return targetPath
    },
    async deleteVaultSecret(name) {
      await client().files.remove(`${SANDBOX_VAULT_DIR}/${name}`, { user: 'user' }).catch(() => {})
    },
    async clearVaultSecrets() {
      await client()
        .commands.run(`rm -rf '${SANDBOX_VAULT_DIR}'`, { user: 'user', cwd: rootDir, timeoutMs: 10_000 })
        .catch(() => {})
    },
  }
}

function makeTouch(
  getSbx: () => { sandboxId: string; setTimeout(timeoutMs: number): Promise<unknown> },
  timeoutMs: number,
): () => void {
  const MIN_INTERVAL = 60_000
  let last = 0
  let inflight = false
  return () => {
    const now = Date.now()
    if (inflight || now - last < MIN_INTERVAL) return
    last = now
    inflight = true
    getSbx()
      .setTimeout(timeoutMs)
      .catch((e) => {
        const msg = e instanceof Error ? e.message : String(e)
        if (/not found/i.test(msg)) return
        console.warn(`[${getSbx().sandboxId}] 续期失败:`, msg)
      })
      .finally(() => {
        inflight = false
      })
  }
}

export async function reconnect(
  sandboxId: string,
  sessionId: string,
  model = resolveModel(),
  opts: { sharedSandbox?: boolean; template?: string } = {},
): Promise<RuntimeHandle> {
  const timeoutMs = Number(process.env.E2B_TIMEOUT_MS ?? 30 * 60 * 1000)
  if (sandboxProvider() === 'local') {
    if (sandboxId !== LOCAL_ID) throw new Error('无法将云沙箱接到本地容器')
    return localDesktop(sessionId, model, opts.sharedSandbox)
  }
  const template = opts.template ?? process.env.E2B_TEMPLATE ?? 'cassia-lite'
  const modelsJson = hasModelCredential(model) ? buildSandboxModelsJson(model) : undefined
  const sbx = await connectSandbox(sandboxId, timeoutMs)
  if (modelsJson) {
    await writePiAgentFile(sbx, 'models.json', modelsJson)
  }
  const desktop = SCREEN_TEMPLATES.has(template) || isAgs()
  return sandboxHandle(sbx, sessionId, timeoutMs, template, desktop, !!opts.sharedSandbox)
}

async function connectSandbox(sandboxId: string, timeoutMs: number): Promise<Sandbox> {
  const { Sandbox } = await import('e2b')
  let sbx: Awaited<ReturnType<typeof Sandbox.connect>> | undefined
  let lastErr: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      sbx = await withTimeout(
        Sandbox.connect(sandboxId, { timeoutMs, requestTimeoutMs: 85_000 }),
        90_000,
        `接回沙箱 ${sandboxId} 超过 90 秒`,
      )
      break
    } catch (e) {
      lastErr = e
      if (attempt < 3) await new Promise((r) => setTimeout(r, 5_000))
    }
  }
  if (!sbx) throw lastErr
  await waitHealthy(sbx)
  return sbx
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(what)), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

async function waitHealthy(sbx: Sandbox, tries = 45): Promise<void> {
  const url = `https://${sbx.getHost(RUNTIME_PORT)}/healthz`
  const headers = agsHeaders(sbx)
  for (let i = 0; i < tries; i++) {
    const r = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(4000) })
      .catch(() => undefined)
    if (r?.ok) return
    if (headers && (r?.status === 401 || r?.status === 403)) {
      throw new Error(`腾讯云沙箱 runtime 鉴权失败 (HTTP ${r.status})`)
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`agent-runtime 在沙箱 ${sbx.sandboxId} 内 ${tries} 次检查仍未就绪`)
}
