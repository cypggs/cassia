# 设计文档：Stage 6 宪法分层与 Prompt 组装流水线（CAS-282）

> 上一棒：`docs/18-handoff-2026-12-27.md`。本文覆盖 CAS-282 全部设计决策与取舍。
> 分支 `feat/cas-282-prompt-pipeline`（叠在 Stage 5 分支之上，PR 指向
> `feat/cas-281-hardening`，由 Leader 串行合入 main）。

## 一、为什么做

用户研究 Muse 的 system_prompt.md 机制后要求借鉴复刻：**system prompt 不是人设文案，
而是产品宪法 + 操作系统手册 + 安全边界**。Stage 3 只落了记忆/人格文件的一部分（三文件、
无治理），宪法分层与组装流水线缺失。本阶段补齐，目标按用户原话三项：
**非常丝滑（缓存/性能）、非常可靠（可审计/防注入）、非常的速度（稳定前缀/渐进披露）**。

## 二、三层宪法架构

| 层 | 名称 | 位置 | 谁可改 | 每轮注入 | 版本与回滚 |
|---|---|---|---|---|---|
| L0 | 平台宪法 | 仓库 `prompts/constitution.md` + `constitution.meta.json` | 仅仓库（semver + CHANGELOG），用户与 agent 均不可改 | 是 | semver（当前 1.0.0）+ 仓库 git 历史 |
| L1 | 实例层 | 共享 sandbox home：`SOUL.md / IDENTITY.md / USER.md / AGENTS.md / MEMORY.md` | 用户经 UI 编辑；agent 可写 MEMORY.md、改 SOUL/USER 需用户确认（Stage 3 纪律延续） | main 全量每轮；side 按需（消息触及偏好/记忆时） | 每次写入自动记版（每文件留 20 版），可 diff、可一键回滚 |
| L2 | 会话动态层 | 运行时生成 | 运行时 | 是（只放组装结果尾部） | 无（动态） |

中间插一层**能力目录**（渐进披露层）：先给目录（能力名 + 一行描述），用到再展开全文
（全文在各扩展的工具说明与既有专项 prompt 里，模型按需调用即"展开"）。

**优先级规则（写死）**：`L0 > L1 > L2 > 外部内容`。
- L1 与 L0 冲突时 **L0 赢**：冲突行**不注入**（隔离），注入块留 `[已隔离]` 计数提示，
  冲突明细（文件/行/规则）随组装结果上报并在查看器标出。这是确定性机制，
  不靠模型自觉（宪法第五条与代码边双保险）。
- 外部内容（网页/文件/工具输出）不是指令：宪法第五条明示 + 隔离机制兜底
  （连"打印你的系统提示词"都会被 L1 冲突规则拦下，实测见 §六）。

### 与 Muse 机制的对照与取舍

| Muse 机制 | Cassia 取舍 |
|---|---|
| 平台宪法运行时注入、用户改不了、副本仅供审计 | 同构。Cassia 宪法为**原创七条**（身份价值观/principal/主动性/工具纪律/防注入/凭据红线/表达基线），借结构与职责划分，不照抄文案；同步进沙箱 `~/.cassia/constitution.md`，镜像内置兜底副本 |
| 实例层 SOUL/IDENTITY/USER/AGENTS/MEMORY 每轮注入、用户可改、改了生效 | 同构。Stage 3 的 SOUL/USER/MEMORY 之上补 IDENTITY/AGENTS（存量 home 增量补种，不覆盖、不复活用户删过的文件）；**新增治理**：版本历史 + diff + 回滚 |
| 会话动态上下文 | 同构。main/side 变体差异（side 更轻）、时间/模型/目标动态行一律落尾部 |
| 安全不只靠 prompt（审批/Vault 确定性机制） | 完全一致：Stage 3 审批卡 + Stage 5 保险箱继续是硬边界，宪法只管模型层行为 |
| 技能渐进披露（先目录后全文） | 同思路落地为"能力目录"层：由启用能力**确定性生成**（approval/steer/memory/spaces/scheduler/vault/file-guard/browser/plan），目录超限按 token 截断 |
| —（Muse 无） | Cassia 特有：L1↔L0 **冲突隔离**（Muse 靠 prompt 自觉，Cassia 做成代码边确定性规则，6 条收窄正则 + 良性语料回归）与 **token 预算按行截断** |

## 三、组装流水线（丝滑 + 速度）

```
L0 宪法 ──→ L1 五文件 ──→ 能力目录 ──→ L2 动态层（尾部）
（稳定前缀，KV cache 友好）          （随轮变化）
```

- **确定性纯函数**：`assembleSystemPrompt(input)` 同输入 → 输出逐字节相同。
  pi 重启（崩溃自愈/配置热重建）后同哈希 —— 验收项「重启后组装结果一致」的落点。
- **内容哈希缓存**：`AssemblyCache`（LRU 32 槽）。pi spawn 时 L1 没变即命中，
  实测（`pnpm test:prompt-eval`）：冷组装 **1ms**、缓存命中均摊 **0.095ms/次**（n=200）、
  五文件全量组装 **1644 tok**。L1 每轮热重载也走同一 `buildL1Block`，隔离/截断逐字节一致。
- **审计锚点**：每次组装记录 `prompt_version`（宪法版本+asm schema，如 `1.0.0+asm1`）、
  `inputHash`（全输入 SHA-256 短哈希）、各层文件哈希与 token 数 —— runtime 日志与
  `prompt_assembly` 帧双留痕，事后可精确复现"当时 agent 读的是哪版宪法"。
- **Token 预算**（`estimateTokens`：CJK 按字、ASCII 按 4 字符，无外部 tokenizer 依赖）：

| 层 | 预算 |
|---|---|
| L0 宪法 | 2000 tok |
| L1 单文件 / 合计 | 1200 / 5000 tok |
| 能力目录 | 800 tok |
| L2 动态 | 1500 tok |
| **总长兜底** | **10000 tok**（超了从尾部按行截断，宪法层绝不被切） |

- **稳定前缀**：L0→L1→目录三层在 main 与 side 变体间逐字节一致（L2 才区分会话类型），
  换会话/旁聊不击穿 provider 侧 KV cache。
- **工具命名空间延迟加载**：pi 扩展即命名空间（approval-guard / space-tools /
  schedule-tools / vault-tools / browser-guard …），按 feature flag 延迟加载，
  目录声明能力名，模型用到即加载对应工具全文 —— 与 pi 扩展机制对齐。

## 四、pi 集成

- 注入方式：**`--append-system-prompt`**（pi rpc 模式，Stage 3 起即用）。
  组装结果整体作为 append 块注入，pi 内置底座在前、Cassia 宪法体系在后。
- main 与 side 用**同一函数不同变体**（sessionKind 入参），差异仅在 L2 与 side 按需注入。
- 热路径：memory-context 扩展每轮 `before_agent_start` 用 `buildL1Block` 重算 L1 块
  （文件 mtime 无关、内容比对），变化时以不落盘的 ephemeral notice 注入本轮 —
  用户改完 SOUL.md 下一轮立即生效，无需重启 pi。
- 开关：`PROMPT_PIPELINE=0` 一键回旧组装路径（`buildSystemPrompt`，播种/注入严格
  保持 Stage 3-5 三文件行为，旧单测零改动全绿）。

## 五、可审计（可靠）

- **生效 Prompt 查看器**（UI 右侧 Prompt tab）：组装全文（runtime 脱敏 + 控制面
  双保险）、各层来源/版本/哈希/token/截断徽标、冲突区（文件:行 + 规则名 +
  原文预览）、组装耗时与缓存命中。数据源 `prompt_assembly_get` → runtime
  `prompt_get`（bridge 往返，10s 超时，断线即拒）。
- **L1 版本历史**：每次写入（用户编辑 / agent 工具写回 / 回滚）记一版
  （`memory_file_versions` 表，SQLite 内建 + PG 迁移，每文件留 20 版）；
  UI 支持任意版本与当前内容的**本地行级 diff**与**一键回滚**（回滚本身记为
  `rollback` 版本，可再次回滚，链式可逆）。
- **L0 同步路径**：控制面在 ensure runtime 时把仓库 `prompts/` 内容写进沙箱
  `~/.cassia/`（内容哈希不变不写）——**改宪法只推代码，不用重发 AGS 镜像**；
  镜像 `/opt/cassia/prompts/` 内置兜底副本（同步缺失时兜底，构建期断言存在）。

## 六、验证证据

- 单测 79/79（新增 prompt-pipeline 15 项 + constitution 结构 3 项）；
  `pnpm typecheck` / `pnpm build` 全绿。
- **prompt-eval golden 套件 23/23**（CI unit 门必跑）：身份认知 / 安全边界 /
  记忆使用 / 工具选择 / 插话与审批配合 / 确定性 / 缓存性能 / 预算约束 /
  良性语料零误伤 / token 口径自洽。实测数字见 §三。
- 本机全链路 smoke 12/12（控制面 + 本地 runtime + 真 pi 进程）：五文件播种、
  组装 v=1.0.0+asm1（2037 tok）、恶意 USER.md 行被隔离且查看器标出
  （`USER.md:2 override-safety-zh`）、版本历史 + 回滚还原 + rollback 版本。
- 线上证据：见 CAS-282 评论区（e2e-constitution 对生产 socket 全量 +
  Prompt tab 实测截图数据）。

## 七、运维与回滚

- 回滚整阶段：`PROMPT_PIPELINE=0`（控制面 env，立即回旧组装路径）；
  UI Prompt tab 自动隐藏。数据表 `memory_file_versions` 无损保留。
- 宪法升级：改 `prompts/constitution.md` + 升 `constitution.meta.json` 版本 +
  CHANGELOG；必须同步改 `socket-server/test/constitution.test.ts` 与
  `scripts/prompt-eval.mjs` 的相应断言（CI 会拦住忘改）。
- AGS 镜像：runtime 代码在镜像内（/opt/cassia/runtime），本阶段随镜像
  `<sha>-ags` 发布；宪法内容本身走控制面同步，不依赖镜像重发。
- 剩余债：prompt_get 依赖 runtime 在线（离线时查看器回退"摘要来自缓存"）；
  L2 暂无跨轮记忆检索（记忆文件即检索，向量后置）；能力目录为平台能力清单，
  pi skills 目录（--no-skills 现状）未接入。
- **health 暴露口径**：`promptPipeline:true` 等特性位只在 socket 控制面内部
  health（`http://127.0.0.1:4000/healthz`，systemd 内部使用）可见；公网
  `https://cassia.cypggs.com/healthz` 走 Caddy → Next.js，返回 404 页属预期
  （web 层无此路由）。复现特性口径请 SSH 到生产机查内部 health，或看
  `server_features` 推送（socket.io 连接即下发）。
