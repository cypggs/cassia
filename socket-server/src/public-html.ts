import type { AgentEvent } from '../../shared/src/events.js'

// Only classify direct user instructions. A route can offer a file, never authorize upload.
export function target(text: string): 'ship' | 'space' | 'cancel' | undefined {
  const s = text
    .toLowerCase()
    .replace(/```[\s\S]*?```|^\s*>.*$|“[^”]*”|「[^」]*」/gm, '')
    .replace(/https?:\/\/(?!ship\.page\b)[a-z0-9.:/_?&%+=#-]+/g, ' ')
    .trim()
  if (!s || /怎么部署|如何部署|如何发布|how (?:do|can|to) |只.*(?:解释|方案)|不要执行/.test(s)) return
  const positive = s.replace(
    /(?:不是|不用|不要|别|不放到|而非|不要部署到|不要放到)\s*(?:cassia\s*)?空间|not (?:a |the )?space\b/g,
    '',
  )
  if (
    /(?:不要|不用|不需要|先别|暂不)(?:公开|发布|部署|上线)|不(?:要|用)上传|取消(?:发布|部署)|别(?:发布|部署)|不要用\s*ship\.page|do not (?:publish|deploy)|don.t (?:publish|deploy)/.test(
      positive,
    )
  )
    return 'cancel'
  if (/(?:后端|数据库|容器|docker|backend|服务器|微服务)/.test(positive) && !/html|ship\.page/.test(positive)) return
  if (/空间|\bcassia space\b/.test(positive) && !/空间站|存储空间|磁盘空间/.test(positive)) return 'space'
  if (/(?:vercel|netlify|github pages|cloudflare|服务器|本地部署|内网|生产环境|测试环境)/.test(positive)) return
  if (/ship\.page/.test(positive) && /部署|发布|上线|上传|托管|用|\b(?:publish|deploy|host|use)\b/.test(positive))
    return 'ship'
  if (
    /(?:部署|发布|传|放|挂)(?:到|在|至)?(?:公网|网上|外网|互联网上)|公网(?:链接|地址|访问)|公开(?:链接|网址)|可访问的(?:链接|网址)|\b(?:publish|deploy) (?:it |this )?(?:online|publicly)\b/.test(
      positive,
    )
  )
    return 'ship'
  if (
    /(?:html|网页|页面|落地页|静态网站|web ?page)/.test(positive) &&
    /部署|发布|上线|托管|\b(?:publish|deploy|host)\b/.test(positive)
  )
    return 'ship'
}

export const shipHint =
  '\n\n[交付目标：公网静态网页，ship.page] Cassia 已内置 ship.page 发布。仅在工作区写出自包含 HTML，优先用 write 工具；若是追问就复用上轮实际文件。若只有旧空间产物，请从可用上下文生成独立文件，不恢复已删除的空间。不要创建或更新空间，不要探测部署 CLI、凭据、网络托管商或自行上传。交付一个 [预览](相对路径.html) 链接，回复结束时 Cassia 自动在聊天中附加该文件的「发布到 ship.page」按钮。只需简短引导用户点击下方按钮并在弹窗确认，系统会自动上传并回传公网链接。文字请求不等于弹窗确认。绝不要求用户提供触发方式、命令、凭据或手动上传，不要解释内部约束或说缺少工具，不要声称已部署。无法确定文件时先问用户。'

function htmlPath(raw: string) {
  try {
    const path = decodeURIComponent(raw)
      .replace(/^sandbox:/, '')
      .replace(/^\/home\/user\/(?:workspace\/[\w-]+\/)?/, '')
      .replace(/^\.\//, '')
    if (path.length > 512 || /[\\:\x00-\x1f?#]/.test(path) || path.split('/').some((p) => !p || p.startsWith('.')))
      return
    if (/\.html?$/i.test(path)) return path
  } catch {}
}

export class PublicHtmlJobs {
  private jobs = new Map<string, { id: string; files: Set<string>; reply: string; cancelled: boolean }>()

  observe(sid: string, e: AgentEvent) {
    if (e.type === 'chat' && e.sender === 'user' && !e.origin && e.jobId) {
      const route = target(e.content)
      const job = this.jobs.get(sid)
      if (job?.id !== e.jobId || route === 'space') this.jobs.delete(sid)
      if (route === 'ship') this.jobs.set(sid, { id: e.jobId, files: new Set(), reply: '', cancelled: false })
      if (route === 'cancel' && job?.id === e.jobId) job.cancelled = true
      return
    }
    const job = this.jobs.get(sid)
    if (!job || (e.type === 'chat' && e.jobId && e.jobId !== job.id)) return
    if (e.type === 'chat' && e.sender === 'assistant' && !e.origin && !e.noPersistent)
      job.reply = e.content.slice(-8192)
    if (e.type === 'toolUsed' && e.status === 'success' && e.detail && 'textEditor' in e.detail) {
      const op = e.detail.textEditor
      const path = htmlPath(op.path)
      if (path && op.action !== 'view' && job.files.size < 16) job.files.add(path)
    }
  }

  blocks(sid: string, id: string | undefined, tool: string) {
    return (
      !!id && this.jobs.get(sid)?.id === id && ['space_create', 'space_update', 'space_save_result'].includes(tool)
    )
  }

  finish(sid: string, id: string, completed: boolean) {
    const job = this.jobs.get(sid)
    if (!job || job.id !== id) return
    this.jobs.delete(sid)
    if (!completed || job.cancelled) return
    const links = new Set<string>()
    for (const m of job.reply.matchAll(/\]\(([^)\n]+)\)/g)) {
      const path = htmlPath(m[1])
      if (path && (!job.files.size || job.files.has(path))) links.add(path)
    }
    if (links.size === 1) return [...links][0]
    if (job.files.size === 1) return [...job.files][0]
  }
}
