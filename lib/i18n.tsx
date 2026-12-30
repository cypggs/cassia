'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

/**
 * 界面文案。默认英文（产品面向的外部用户先说英语），中文可选，
 * 选择存 localStorage。key 用「区域.语义」，en 文案本身当 key 的文档。
 *
 * 不加 i18n 库：文案就这么多，一个字典 + 一个 context 够了，
 * 多一层依赖换不来任何东西。
 */

/**
 * 部署方自己的客服邮箱：NEXT_PUBLIC_SUPPORT_EMAIL，未配则显示占位。
 * 页脚、法律页、充值失败提示都用这一个来源。
 */
export const SUPPORT_EMAIL =
  process.env.NEXT_PUBLIC_SUPPORT_EMAIL || 'support@example.com'

export type Lang = 'en' | 'zh'

const dict = {
  // ── 登录 ──
  'login.loading': { en: 'Loading…', zh: '载入中…' },
  'login.tagline': { en: 'A real computer for your agent', zh: '给 Agent 一台真实的电脑' },
  'login.github': { en: 'Continue with GitHub', zh: '使用 GitHub 登录' },
  'login.google': { en: 'Continue with Google', zh: '使用 Google 登录' },

  // ── 左侧栏 ──
  'nav.newTask': { en: 'New task', zh: '新任务' },
  'nav.newSide': { en: '+ Side', zh: '+ 新旁聊' },
  'nav.newSideTitle': { en: 'Start a new side chat (focused thread on your shared PC)', zh: '新建旁聊（独立上下文专题线程，共享同一台电脑）' },
  'nav.mainChat': { en: 'Main Chat', zh: '主聊天' },
  'nav.mainSubtitle': { en: 'Long-term primary thread', zh: '长期主线 · 默认记忆与汇报入口' },
  'nav.sideSection': { en: 'Side chats', zh: '旁聊' },
  'nav.sideEmpty': { en: 'No side chats yet', zh: '还没有旁聊' },
  'nav.untitledSide': { en: 'New side chat', zh: '新旁聊' },
  'nav.archivedSection': { en: 'Archived', zh: '已归档' },
  'nav.archive': { en: 'Archive', zh: '归档' },
  'nav.unarchive': { en: 'Restore', zh: '取消归档' },
  'nav.archivedBadge': { en: 'Archived', zh: '已归档' },
  'nav.searchPlaceholder': { en: 'Search all chats…', zh: '搜索全部对话…' },
  'nav.searchEmpty': { en: 'No matching messages', zh: '没有找到匹配消息' },
  'nav.searchSearching': { en: 'Searching…', zh: '搜索中…' },
  'nav.searchClear': { en: 'Clear search', zh: '清空搜索' },
  'nav.kindMain': { en: 'Main', zh: '主聊' },
  'nav.kindSide': { en: 'Side', zh: '旁聊' },
  'nav.empty': { en: 'No tasks yet', zh: '还没有任务' },
  'nav.connected': { en: 'Connected', zh: '已连接' },
  'nav.disconnected': { en: 'Disconnected', zh: '未连接' },
  'nav.signOut': { en: 'Sign out', zh: '退出' },
  'nav.pin': { en: 'Pin', zh: '置顶' },
  'nav.unpin': { en: 'Unpin', zh: '取消置顶' },
  'nav.rename': { en: 'Rename', zh: '重命名' },
  'nav.delete': { en: 'Delete', zh: '删除' },

  // ── 旁聊发回主聊天 ──
  'chat.sendToMain': { en: 'Send to Main', zh: '发回主聊天' },
  'chat.sendingToMain': { en: 'Summarizing…', zh: '正在摘要…' },
  'chat.sendToMainTitle': {
    en: 'Generate a concise summary of this side chat and send it back to Main Chat',
    zh: '一键生成本旁聊的结论摘要并发回主聊天',
  },
  'chat.sentToMainToast': {
    en: 'Summary sent to Main Chat',
    zh: '已将旁聊结论摘要发回主聊天',
  },
  'chat.viewMain': { en: 'View Main', zh: '查看主聊天' },
  'chat.sendToMainFailed': {
    en: 'Could not send summary to Main Chat',
    zh: '发回主聊天失败',
  },
  'chat.originSidePrefix': { en: 'From side chat:', zh: '来自旁聊：' },
  'chat.originScheduled': { en: 'Scheduled report', zh: '定时任务汇报' },
  'chat.originProactive': { en: 'Proactive report', zh: '主动任务汇报' },
  'chat.archivedHint': {
    en: 'This side chat is archived. Send a message or restore it to bring it back.',
    zh: '此旁聊已归档，可查看历史、取消归档或发消息自动恢复。',
  },

  // ── 删除确认 ──
  'delete.title': { en: 'Delete this task?', zh: '删除这个任务？' },
  'delete.body': {
    en: 'The conversation, its history, and its sandbox — including any sleeping snapshot and everything installed in it — will be permanently deleted. This cannot be undone.',
    zh: '会话、事件记录和它的沙箱（包括休眠快照、里面装过的所有东西）都会被永久删除，无法恢复。',
  },
  'delete.bodyShared': {
    en: 'This conversation and its history will be permanently deleted. Your shared computer (files, installed tools, and browser login state) will remain intact for your other tasks.',
    zh: '该会话及其对话记录会被永久删除；你的共享电脑（文件、已装工具和浏览器登录态）会保留给其他任务继续使用。',
  },
  'delete.cancel': { en: 'Cancel', zh: '取消' },
  'delete.confirm': { en: 'Delete', zh: '删除' },

  // ── 输入区 ──
  'composer.newFirst': { en: 'Give your agent a goal — sending starts a new task', zh: '给 Agent 一个目标 —— 发送即开始新任务' },
  'composer.steerPlaceholder': { en: 'Steer the agent…', zh: '插话干预…' },
  'composer.goalPlaceholder': {
    en: 'Give the agent a goal… (paste screenshots directly)',
    zh: '给 Agent 一个目标…（可直接粘贴截图）',
  },
  'composer.stop': { en: 'Stop', zh: '停止' },
  'composer.send': { en: 'Send', zh: '发送' },
  'composer.steer': { en: 'Steer', zh: '插话' },
  'composer.attachTitle': {
    en: 'Upload files for the agent (they land in uploads/ in the sandbox)',
    zh: '上传文件给 Agent（它会出现在沙箱的 uploads/ 目录）',
  },
  'composer.failed': { en: 'failed', zh: '失败' },
  'composer.remove': { en: 'Remove', zh: '移除' },
  'composer.autoText': { en: 'Please handle the files I uploaded.', zh: '请处理我上传的文件。' },
  'composer.pastedName': { en: 'pasted-image', zh: '粘贴图片' },

  // ── 时间线 ──
  'timeline.emptyTitle': { en: 'Give the agent a goal', zh: '给 Agent 一个目标' },
  'timeline.emptyBody': {
    en: 'It has a computer of its own — watch it work on the right.',
    zh: '它有一台自己的电脑，右侧能看到它在上面做什么。',
  },
  'timeline.running': { en: 'Running', zh: '执行中' },
  'timeline.failed': { en: 'Failed', zh: '失败' },
  'timeline.plan': { en: 'Plan', zh: '任务计划' },

  // ── 右侧计算环境 ──
  'tab.more': { en: 'More', zh: '更多' },
  'tab.screen': { en: 'Screen', zh: '画面' },
  'tab.terminal': { en: 'Terminal', zh: '终端' },
  'tab.console': { en: 'Console', zh: 'Console' },
  'tab.files': { en: 'Files', zh: '文件' },
  'tab.memory': { en: 'Memory', zh: '记忆' },
  'tab.audit': { en: 'Audit', zh: '审计' },
  'tab.logs': { en: 'Logs', zh: '日志' },
  'logs.empty': { en: 'No sandbox logs yet', zh: '还没有沙箱日志' },
  'logs.hint': {
    en: 'pi stderr and runtime lifecycle, streamed from the sandbox.',
    zh: 'pi stderr 与 runtime 生命周期事件，从沙箱实时回传。',
  },
  'logs.refresh': { en: 'Refresh', zh: '刷新' },
  'tab.cost': { en: 'Cost', zh: '成本' },
  'cost.hint': {
    en: 'Usage aggregated from usage_records — the billing source of truth.',
    zh: '数字直接汇总自 usage_records —— 计费事实来源。',
  },
  'cost.balance': { en: 'Credit balance', zh: '积分余额' },
  'cost.sandboxTitle': { en: 'Sandbox runtime', zh: '沙箱运行时长' },
  'cost.llmTitle': { en: 'Model calls', zh: '模型调用' },
  'cost.turns': { en: 'turns', zh: '轮' },
  'cost.credits': { en: 'credits', zh: '积分' },
  'cost.recent': { en: 'Recent usage', zh: '最近用量' },
  'cost.empty': { en: 'No usage yet', zh: '还没有用量记录' },
  'cost.recSandbox': { en: 'sandbox', zh: '沙箱' },
  'cost.recLlm': { en: 'llm', zh: '模型' },
  'tab.vault': { en: 'Vault', zh: '保险箱' },
  'tab.prompt': { en: 'Prompt', zh: 'Prompt' },
  'prompt.banner': {
    en: 'The exact system prompt assembled for this session (L0 constitution → L1 files → capability catalog → L2 context). Secrets are redacted.',
    zh: '本会话实际生效的系统提示词（L0 宪法 → L1 实例文件 → 能力目录 → L2 动态层），密钥已脱敏。',
  },
  'prompt.disabled': {
    en: 'Prompt pipeline is off (PROMPT_PIPELINE=0) — legacy assembly path has no viewer data.',
    zh: '组装流水线未开启（PROMPT_PIPELINE=0）—— 旧组装路径无查看器数据。',
  },
  'prompt.noSession': { en: 'Open a session first.', zh: '请先打开一个会话。' },
  'prompt.loadFailed': { en: 'Failed to load prompt assembly', zh: '加载组装结果失败' },
  'prompt.conflicts': {
    en: 'Lines conflicting with the platform constitution (L0) — quarantined, never injected',
    zh: '以下行与平台宪法（L0）冲突，已隔离未注入',
  },
  'prompt.version': { en: 'prompt_version', zh: 'prompt_version' },
  'prompt.inputHash': { en: 'input hash', zh: '输入哈希' },
  'prompt.tokens': { en: 'total tokens', zh: '总 token' },
  'prompt.assembleMs': { en: 'assembly time', zh: '组装耗时' },
  'prompt.cacheHit': { en: 'cache hit', zh: '缓存命中' },
  'prompt.cached': { en: 'cached summary (runtime offline)', zh: '摘要来自缓存（runtime 离线）' },
  'prompt.assembledAt': { en: 'assembled at', zh: '组装时间' },
  'prompt.source': { en: 'source', zh: '来源' },
  'prompt.truncated': { en: 'truncated', zh: '已截断' },
  'prompt.layerConflicts': { en: 'conflicts', zh: '冲突' },
  'prompt.showText': { en: 'Show assembled text', zh: '查看组装全文' },
  'prompt.hideText': { en: 'Hide assembled text', zh: '收起全文' },
  'prompt.legacySandbox': {
    en: 'This computer\'s runtime is an older version and does not support the Prompt viewer. You can upgrade to the latest environment with one click — all your files and memory are kept.',
    zh: '当前计算环境的 runtime 版本较旧，不支持 Prompt 查看器。可一键升级到最新环境，文件与记忆全部保留。',
  },
  'prompt.upgradeNow': { en: 'Upgrade environment', zh: '一键升级计算环境' },
  'prompt.upgrading': { en: 'Upgrading (files are being migrated)…', zh: '正在升级（迁移文件中）…' },
  'prompt.upgradeDone': { en: 'Upgrade complete. Your files and memory are intact.', zh: '升级完成，文件与记忆完好。' },
  'prompt.upgradeFailed': { en: 'Upgrade failed. Your existing environment is untouched.', zh: '升级失败，原环境未做任何改动。' },
  'prompt.rollback': { en: 'Roll back to the pre-upgrade environment', zh: '回滚到升级前的环境' },
  'prompt.rollingBack': { en: 'Rolling back…', zh: '正在回滚…' },
  'prompt.rollbackDone': { en: 'Rolled back. Your files are intact.', zh: '已回滚，文件完好。' },
  'memory.version.title': { en: 'Version history', zh: '版本历史' },
  'memory.version.empty': { en: 'No versions yet — every save records one.', zh: '还没有版本 —— 每次保存自动记录。' },
  'memory.version.src.user': { en: 'user', zh: '用户' },
  'memory.version.src.agent': { en: 'agent', zh: 'Agent' },
  'memory.version.src.rollback': { en: 'rollback', zh: '回滚' },
  'memory.version.diff': { en: 'Diff', zh: '对比' },
  'memory.version.rollback': { en: 'Rollback', zh: '回滚' },
  'memory.version.confirmRollback': {
    en: 'Restore this version? Current content will be recorded as a new version first.',
    zh: '确认回滚到该版本？当前内容会先记为新版本，可再次回滚。',
  },
  'memory.version.rollbackFailed': { en: 'Rollback failed', zh: '回滚失败' },
  'memory.version.loadFailed': { en: 'Failed to load versions', zh: '加载版本失败' },
  'memory.version.diffLegend': {
    en: '− version content · + current content (diff is computed locally)',
    zh: '− 该版本内容 · + 当前内容（diff 本地计算）',
  },
  'screen.kb': { en: '⌨', zh: '⌨' },
  'screen.kbTitle': {
    en: 'On-screen keyboard (takeover mode): type passwords / commands into the sandbox',
    zh: '虚拟键盘（接管模式）：向沙箱输入密码/命令',
  },
  'screen.kbPlaceholder': {
    en: 'Type here — goes to the sandbox screen',
    zh: '在这里输入，直接送进沙箱画面',
  },
  'vault.hint': {
    en: 'Secrets encrypted at rest (AES-256-GCM). Agents only get file injection — never the plaintext.',
    zh: '密钥静态加密存储（AES-256-GCM）。agent 只能注入沙箱文件，永远拿不到明文。',
  },
  'vault.namePlaceholder': { en: 'name (letters, digits, ._-)', zh: '名称（字母数字._-）' },
  'vault.valuePlaceholder': { en: 'secret value', zh: '凭据值' },
  'vault.save': { en: 'Save', zh: '保存' },
  'vault.saveFail': { en: 'Save failed', zh: '保存失败' },
  'vault.delete': { en: 'Delete', zh: '删除' },
  'vault.deleteConfirm': { en: 'Delete this secret?', zh: '删除这条凭据？' },
  'vault.empty': { en: 'No secrets yet', zh: '保险箱还是空的' },

  // ── Stage 3：运行中作业状态条与插话控制面 ──
  'job.running': { en: 'Running', zh: '执行中' },
  'job.steering': { en: 'Steering', zh: '插话调向中' },
  'job.awaitingApproval': { en: 'Awaiting approval', zh: '等待审批' },
  'job.stopping': { en: 'Stopping…', zh: '正在停止…' },
  'job.queued': { en: 'Queued', zh: '排队中' },
  'job.interruptible': { en: 'Steerable anytime', zh: '可随时插话' },
  'job.steerTag': { en: 'Steer', zh: '插话' },
  'job.steerBtn': { en: 'Steer', zh: '插话' },
  'job.stopBtn': { en: 'Stop', zh: '停止' },
  'job.steeredCount': { en: 'steered', zh: '次插话' },

  // ── Stage 3：审批卡与审计 ──
  'approval.pending': { en: 'Approval required', zh: '需要审批确认' },
  'approval.approved': { en: 'Approved', zh: '已批准' },
  'approval.denied': { en: 'Denied', zh: '已拒绝' },
  'approval.timedOut': { en: 'Timed out (denied)', zh: '已超时（默认拒绝）' },
  'approval.aborted': { en: 'Cancelled', zh: '已取消' },
  'approval.circuitBroken': { en: 'Circuit breaker blocked', zh: '熔断已拦截' },
  'approval.cat.delete_file': { en: 'Delete file', zh: '删除文件' },
  'approval.cat.external_send': { en: 'External send', zh: '对外发送' },
  'approval.cat.spend_money': { en: 'Spend / Billing', zh: '付费/积分' },
  'approval.cat.prod_config': { en: 'Prod config', zh: '生产配置' },
  'approval.cat.circuit_breaker': { en: 'Circuit breaker', zh: '熔断保护' },
  'approval.fieldAction': { en: 'Action', zh: '动作' },
  'approval.fieldTarget': { en: 'Target', zh: '对象' },
  'approval.fieldParams': { en: 'Parameters', zh: '参数摘要' },
  'approval.fieldSpec': { en: 'Spec hash', zh: '规格签名' },
  'approval.specTooltip': {
    en: 'Approval is strictly bound to this spec hash; any parameter change invalidates prior approval.',
    zh: '审批严格绑定此规格签名，修改任何参数旧批准立即失效。',
  },
  'approval.approveBtn': { en: 'Approve & run', zh: '批准执行' },
  'approval.denyBtn': { en: 'Deny', zh: '拒绝' },
  'approval.timeoutHint': { en: 's left · auto-deny on timeout', zh: 's 后超时默认拒绝' },
  'approval.outcomeOk': { en: 'Executed successfully', zh: '执行成功' },
  'approval.outcomeErr': { en: 'Executed with error', zh: '执行报错' },
  'approval.outcomeBlocked': { en: 'Blocked (not executed)', zh: '已阻止未执行' },
  'approval.auditTitle': { en: 'Approval & circuit-breaker audit log', zh: '审批与熔断审计记录' },
  'approval.auditEmpty': { en: 'No approval records yet', zh: '暂无审批或熔断记录' },
  'approval.filterSession': { en: 'This chat', zh: '当前会话' },
  'approval.filterAll': { en: 'All chats', zh: '全部会话' },
  'approval.refresh': { en: 'Refresh', zh: '刷新' },

  // ── Stage 3：记忆与人格文件 ──
  'memory.banner': {
    en: 'Files in your shared home (~). Main chat auto-injects them; side chats load on demand.',
    zh: '存于共享 home（~）。主聊天每轮自动注入，旁聊按需注入；文件即记忆，可直接查看、编辑与删除。',
  },
  'memory.desc.SOUL.md': { en: 'Agent persona, tone & working principles', zh: 'Agent 人格、语气与工作原则' },
  'memory.desc.IDENTITY.md': { en: 'Agent identity: name, role & boundaries', zh: 'Agent 身份档案：名字、角色与边界' },
  'memory.desc.AGENTS.md': { en: 'Conventions for agents sharing this home', zh: '共享 home 的协作约定' },
  'memory.desc.USER.md': { en: 'Your profile, preferred name & workflow habits', zh: '用户称呼、偏好与常用习惯' },
  'memory.desc.MEMORY.md': { en: 'Durable facts learned by the agent across sessions', zh: 'Agent 跨会话学到的长期持久事实' },
  'memory.loading': { en: 'Loading memory files from shared PC…', zh: '正在读取共享电脑中的记忆文件…' },
  'memory.save': { en: 'Save', zh: '保存' },
  'memory.saving': { en: 'Saving…', zh: '保存中…' },
  'memory.saved': { en: 'Saved', zh: '已保存' },
  'memory.reset': { en: 'Reset template', zh: '恢复模板' },
  'memory.delete': { en: 'Delete', zh: '删除' },
  'memory.deletedHint': {
    en: 'This file does not exist (deleted). You can recreate it from the default template or type below and save.',
    zh: '该文件当前不存在（已删除），不会自动注入。可点击「恢复模板」或直接编辑后保存重建。',
  },
  'memory.updatedByAgent': {
    en: 'Memory updated on disk — click Refresh to load the latest content.',
    zh: '磁盘上的记忆文件已更新，点击「刷新」查看最新内容。',
  },
  'memory.injectWindow': { en: 'inject cap', zh: '注入上限' },
  'nav.collapse': { en: 'Collapse sidebar', zh: '收起侧边栏' },
  'nav.collapseComputer': { en: 'Collapse computer panel', zh: '收起电脑面板' },
  'nav.expandComputer': { en: 'Expand computer panel', zh: '展开电脑面板' },
  'nav.expand': { en: 'Expand sidebar', zh: '展开侧边栏' },
  'mobile.sessions': { en: 'Sessions', zh: '会话列表' },
  'mobile.computer': { en: 'Computer panel', zh: '电脑面板' },
  'mobile.close': { en: 'Close', zh: '关闭' },
  'screen.sandboxId': { en: 'Sandbox ID', zh: '沙箱 ID' },
  'screen.sharedBadge': { en: 'Shared PC', zh: '共享电脑' },
  'screen.sharedBadgeTitle': {
    en: 'All your sessions share this same computer (home files, installed tools, and browser login state). Each session keeps its own independent chat context and terminal.',
    zh: '你的所有会话共享这台电脑（home 文件、已装工具与浏览器登录态互通）；每个会话的对话上下文与 Console 终端各自独立。',
  },
  'screen.emptyTitle': { en: 'No graphical environment in this run.', zh: '本次运行没有图形环境。' },
  'screen.emptyBody': {
    en: 'Start the sandbox with the "cassia" template and this panel connects straight to its VNC. Current template is set by E2B_TEMPLATE.',
    zh: '用 cassia 模板启动沙箱后，这里会直连沙箱的 VNC 显示浏览器画面。当前模板见 E2B_TEMPLATE。',
  },
  'screen.paused': {
    en: 'Asleep — send a message to wake it; the environment resumes as-is',
    zh: '已休眠 —— 发条消息唤醒，环境原样恢复',
  },
  'screen.connected': { en: 'Connected', zh: '已连接' },
  'screen.connecting': { en: 'Connecting…', zh: '连接中…' },
  'screen.reconnecting': { en: 'Disconnected, reconnecting…', zh: '已断开，重连中…' },
  'screen.takeover': { en: 'Take over', zh: '接管' },
  'screen.release': { en: 'Release', zh: '交还控制' },
  'screen.takeoverTitle': {
    en: 'Take over keyboard & mouse and operate this computer directly',
    zh: '接管键鼠，直接操作这台电脑',
  },
  'screen.releaseTitle': {
    en: 'Hand control back and return to view-only',
    zh: '交还控制权，回到只看模式',
  },
  'screen.expand': { en: 'Full screen', zh: '全屏' },
  'screen.expandTitle': {
    en: 'Open the screen in a full-screen window (Esc to close)',
    zh: '全屏打开画面（Esc 关闭）',
  },
  'screen.close': { en: 'Close full screen', zh: '关闭全屏' },
  'terminal.waiting': { en: 'Waiting for the agent to run commands…', zh: '等待 Agent 执行命令…' },
  'console.hint': {
    en: 'Your own shell in the sandbox — connected as the same user as the agent, files shared. Starting…',
    zh: '沙箱里的独立 shell —— 与 Agent 同一用户、文件互通。正在启动…',
  },
  'console.hintShared': {
    en: 'Independent shell for this session starting in your shared home (~). Files and installed tools are shared across all your sessions; you can cd freely. Starting…',
    zh: '本会话独立 shell（默认目录共享 home ~）—— 与你的所有会话共享文件与已装工具，可各自 cd。正在启动…',
  },
  'console.exited': {
    en: '[shell exited — press any key to reopen]',
    zh: '[shell 已退出 —— 按任意键重新打开]',
  },

  // ── 文件面板 ──
  'files.workspace': { en: 'Workspace files', zh: '工作区文件' },
  'files.workspaceShared': { en: 'Shared computer files (~)', zh: '共享电脑文件（~）' },
  'files.sharedNote': {
    en: 'Files here are shared across all your sessions on this computer.',
    zh: '这里的 home 文件在你的所有会话间互通，A 会话写入后 B 会话立即可用。',
  },
  'files.unavailable': {
    en: 'List unavailable — the sandbox is asleep; send a message to wake it first',
    zh: '列表不可用 —— 沙箱休眠中，发条消息唤醒后再看',
  },
  'files.empty': { en: 'No files yet', zh: '还没有文件' },
  'files.edits': { en: 'Edit history', zh: '编辑记录' },
  'files.noEdits': { en: 'The agent has not touched any files yet', zh: 'Agent 还没有动过文件' },
  'files.download': { en: 'Click to download', zh: '点击下载' },
  'files.opView': { en: 'Read', zh: '读取' },
  'files.opCreate': { en: 'Create', zh: '新建' },
  'files.opEdit': { en: 'Edit', zh: '编辑' },
  'files.opRunning': { en: 'In progress…', zh: '进行中…' },

  // ── 积分 / 充值 ──
  'credits.credits': { en: 'credits', zh: '积分' },
  'credits.topUp': { en: 'Top up', zh: '充值' },
  'credits.balanceTitle': {
    en: 'Credit balance — every agent run spends credits',
    zh: '积分余额 —— Agent 每次运行都会消耗积分',
  },
  'credits.sessionUsed': { en: 'used', zh: '已消耗' },
  'credits.turnUsed': { en: 'This turn used', zh: '本 turn 消耗' },
  'credits.insufficientBrief': {
    en: 'Out of credits — top up to keep going',
    zh: '积分不足 —— 充值后继续使用',
  },
  'credits.budgetCapBrief': {
    en: 'Session budget cap reached — task stopped automatically',
    zh: '会话预算已达上限，任务已自动停止',
  },
  'recharge.title': { en: 'Top up credits', zh: '充值积分' },
  'recharge.sub': {
    en: 'Credits power every agent run — sandbox, model, everything. 1 credit = $0.01 of usage.',
    zh: '积分驱动 Agent 的每一次运行（沙箱、模型全包）。1 积分 = $0.01 用量。',
  },
  'recharge.bestValue': { en: 'Best value', zh: '最划算' },
  'recharge.buy': { en: 'Buy', zh: '购买' },
  'recharge.opening': { en: 'Opening checkout…', zh: '正在打开收银台…' },
  'recharge.unavailable': {
    en: 'Payments are not configured yet — please check back soon.',
    zh: '支付通道尚未配置，请稍后再试。',
  },
  'recharge.close': { en: 'Close', zh: '关闭' },
  'recharge.failed': {
    en: `Could not open checkout — please try again in a moment. If it persists, contact ${SUPPORT_EMAIL}.`,
    zh: `收银台打开失败 —— 请稍后再试。若持续失败，请联系 ${SUPPORT_EMAIL}。`,
  },
  'recharge.successToast': {
    en: 'Payment received — credits will land in a few seconds',
    zh: '支付成功 —— 积分将在几秒内到账',
  },

  // ── 报错（hook 外也能到的地方） ──
  'error.noSession': { en: 'No active session', zh: '没有会话' },
  'error.uploadFailed': { en: 'Upload failed', zh: '上传失败' },
  'error.network': { en: 'Network error', zh: '网络错误' },
  'error.loadSession': {
    en: 'Failed to load this session — click it again to retry',
    zh: '会话加载失败 —— 再点一次重试',
  },

  // ── 全站页脚 ──
  'footer.pricing': { en: 'Pricing', zh: '定价' },
  'footer.terms': { en: 'Terms of Service', zh: '服务条款' },
  'footer.privacy': { en: 'Privacy Policy', zh: '隐私政策' },
  'footer.support': { en: 'Support', zh: '联系支持' },
  'footer.github': { en: 'GitHub', zh: 'GitHub' },

  // ── 主题切换 ──
  'theme.system': { en: 'Theme: system (click for light)', zh: '主题：跟随系统（点击切浅色）' },
  'theme.light': { en: 'Theme: light (click for dark)', zh: '主题：浅色（点击切深色）' },
  'theme.dark': { en: 'Theme: dark (click for system)', zh: '主题：深色（点击切跟随系统）' },

  // ── Stage 4：Spaces 交互空间 ──
  'spaces.section': { en: 'Spaces', zh: '空间' },
  'spaces.empty': { en: 'Ask agent to build a Space (board / tool)', zh: '让 Agent 做一个看板或小应用' },
  'spaces.backToChat': { en: 'Back to chat', zh: '返回对话' },
  'spaces.running': { en: 'Agent updating…', zh: 'Agent 执行写回中…' },
  'spaces.runs': { en: 'Runs', zh: '运行记录' },
  'spaces.runsEmpty': { en: 'No actions submitted from this Space yet', zh: '该空间还没有提交过动作' },
  'spaces.refresh': { en: 'Refresh', zh: '刷新' },
  'spaces.delete': { en: 'Delete space', zh: '删除空间' },
  'spaces.deleteConfirm': { en: 'Delete this Space and its run history?', zh: '确认删除该空间及其运行记录？' },
  'spaces.sandboxBadge': { en: 'Sandboxed iframe', zh: '沙箱隔离' },
  'spaces.sandboxBadgeTitle': {
    en: 'Runs in an opaque sandboxed iframe (no cookies, no tokens, strict CSP). Actions go through user-authenticated control plane.',
    zh: '运行在无同源权限的沙箱化 iframe（严格 CSP，不接触密钥或令牌），动作经用户鉴权控制面派发。',
  },
  'spaces.newPromptHint': { en: 'Ask agent to create a Space', zh: '让 Agent 创建新空间' },
  'spaces.run.queued': { en: 'Queued', zh: '排队中' },
  'spaces.run.running': { en: 'Running', zh: '执行中' },
  'spaces.run.completed': { en: 'Saved back', zh: '已写回' },
  'spaces.run.failed': { en: 'Failed', zh: '失败' },

  // ── Stage 4：定时任务 + 条件型 Hook + 主动汇报 ──
  'schedules.nav': { en: 'Schedules & Hooks', zh: '定时任务 & Hook' },
  'schedules.activeCount': { en: 'active', zh: '个启用' },
  'schedules.title': { en: 'Scheduled Tasks & Condition Hooks', zh: '定时任务与条件型 Hook' },
  'schedules.subtitle': {
    en: 'Reminders deliver your text directly to Main Chat. Scheduled tasks run an agent.',
    zh: '提醒按原文发到主聊天。需要查询或操作时，选择定时执行。',
  },
  'schedules.newBtn': { en: '+ New task', zh: '+ 新建任务' },
  'schedules.empty': {
    en: 'No scheduled tasks or hooks yet. Create one above or ask the agent in chat.',
    zh: '还没有定时任务或条件 Hook，可点击上方新建或在对话里让 Agent 创建。',
  },
  'schedules.kindCron': { en: 'Cron', zh: '定时' },
  'schedules.kindHook': { en: 'Hook', zh: '条件 Hook' },
  'schedules.statusActive': { en: 'Active', zh: '运行中' },
  'schedules.statusPaused': { en: 'Paused', zh: '已暂停' },
  'schedules.pause': { en: 'Pause', zh: '暂停' },
  'schedules.resume': { en: 'Resume', zh: '恢复' },
  'schedules.runNow': { en: 'Run now', zh: '立即执行' },
  'schedules.delete': { en: 'Delete', zh: '删除' },
  'schedules.nextRun': { en: 'Next', zh: '下次' },
  'schedules.checks': { en: 'polls', zh: '次轮询' },
  'schedules.wakes': { en: 'wakes', zh: '次唤醒' },
  'schedules.formTitle': { en: 'Task title', zh: '任务名称' },
  'schedules.formKind': { en: 'Trigger mode', zh: '触发方式' },
  'schedules.formExpr': { en: 'Schedule (remind, once, every or cron)', zh: '时间（remind 提醒、once 执行一次、every 重复或 cron）' },
  'schedules.hookExpr': { en: 'Polling interval (every 30s or cron)', zh: '轮询频率（every 30s 或 cron）' },
  'schedules.remind': { en: 'Remind in 1 min', zh: '1 分钟后提醒' },
  'schedules.reminderText': { en: 'Reminder text · No model call', zh: '提醒内容 · 无需调用模型' },
  'schedules.once': { en: 'Run once in 1 min', zh: '1 分钟后执行一次' },
  'schedules.rearm': { en: 'Schedule again', zh: '重新定时' },
  'schedules.formPrompt': { en: 'Agent instruction', zh: '唤醒后执行指令' },
  'schedules.formCheckScript': { en: 'Lightweight check script (runs in sandbox, 0 tokens until output changes)', zh: '轻量轮询脚本（在共享沙箱执行，输出不变零 token）' },
  'schedules.formVerifyScript': { en: 'Optional Now-vs-Then verify script (exit 0 to deliver)', zh: '可选：发出前「今昔对比」复核脚本（退出 0 才汇报）' },
  'schedules.create': { en: 'Create', zh: '创建' },
  'schedules.cancel': { en: 'Cancel', zh: '取消' },
  'schedules.recentRuns': { en: 'Recent runs', zh: '最近运行结果' },
  'schedules.runsEmpty': { en: 'No runs recorded yet', zh: '暂无运行记录' },
  'schedules.viewReport': { en: 'View in Main', zh: '查看主聊汇报' },
  'schedules.run.running': { en: 'Running', zh: '执行中' },
  'schedules.run.reported': { en: 'Reported to Main', zh: '已汇报主聊' },
  'schedules.run.suppressed': { en: 'Suppressed (Now-vs-Then)', zh: '今昔对比取消打扰' },
  'schedules.run.baseline': { en: 'Baseline (0 tokens)', zh: '采集基线（0 token）' },
  'schedules.run.unchanged': { en: 'Unchanged (0 tokens)', zh: '无变化（0 token）' },
  'schedules.run.failed': { en: 'Failed', zh: '失败' },
} as const

export type I18nKey = keyof typeof dict

interface I18nValue {
  lang: Lang
  /** toLocaleString 系用的区域串 */
  locale: string
  setLang(l: Lang): void
  t(key: I18nKey): string
}

const Ctx = createContext<I18nValue | null>(null)

export function I18nProvider({ children }: { children: ReactNode }) {
  // 初始恒为 'en'（SSR 与首渲染一致），挂载后再读 localStorage 修正
  const [lang, setLangState] = useState<Lang>('en')

  useEffect(() => {
    const saved = localStorage.getItem('cassia-lang')
    if (saved === 'zh' || saved === 'en') setLangState(saved)
  }, [])

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
  }, [lang])

  const setLang = useCallback((l: Lang) => {
    setLangState(l)
    localStorage.setItem('cassia-lang', l)
  }, [])

  const value = useMemo<I18nValue>(
    () => ({
      lang,
      locale: lang === 'zh' ? 'zh-CN' : 'en-US',
      setLang,
      t: (key) => dict[key][lang],
    }),
    [lang, setLang],
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useI18n(): I18nValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useI18n 必须在 I18nProvider 内')
  return v
}

/** 语言切换。显示的是「切过去是什么」，不是「现在是什么」。 */
export function LangToggle() {
  const { lang, setLang } = useI18n()
  return (
    <button
      className="lang-toggle"
      onClick={() => setLang(lang === 'en' ? 'zh' : 'en')}
      title="Switch language / 切换语言"
    >
      {lang === 'en' ? '中文' : 'EN'}
    </button>
  )
}
