# Stage 3 架构设计：插话式控制面 + 确定性审批卡/熔断 + 记忆与人格文件（CAS-279）

> 编号顺延自 `docs/15-main-side-chat-design.md`。在 Stage 1（一用户一共享沙箱）与 Stage 2（主聊天 + 旁聊模式）之上，本阶段交付 Muse 体验包 A：**插话式控制面**、**工具层确定性审批卡与熔断**、以及**共享 home 文件式记忆与人格**。三项能力各自提供独立 Feature Flag，支持零停机一键回滚。

---

## 一、插话式控制面（Steer Running Task）

### 1.1 `pi 1.2.0` RPC 原生能力实测评估与缺口补齐

实测分析容器内 `@earendil-works/pi-coding-agent@1.2.0` 的 `rpc-mode.js`、`agent-session.js` 与 `pi-agent-core/agent-loop.js`，结论如下：

| 能力 | `pi 1.2.0` 原生表现 | 缺口与 Cassia 控制面补齐策略 |
|---|---|---|
| `steer` | 写入 `agent.steeringQueue`，在当前工具调用结束、下一轮 LLM 推理前注入上下文，不丢已完成工作。默认 `steeringMode = "one-at-a-time"`。 | 1. 启动就绪时调用 `set_steering_mode("all")`，确保短时间连续多条插话按序全部注入；<br>2. **边界竞态修复**：`pi` 的 `_queueUserInput` 在 `isStreaming === false`（刚结束的毫秒窗口）时仍把消息放进 `steeringQueue` 且不自动开新轮次。`agent-runtime` 追踪 `agent_start → agent_settled` 运行态与 `unconsumedSteers`：若不在运行或 `agent_settled` 瞬间仍有未消费 steer，自动 `clear_queue` 并升格为 `prompt`，绝不静默吞消息；<br>3. 沙箱唤醒/启动窗口内的插话由控制面 `queuedPreStartSteers` 暂存，收到 `agent_start` 瞬间自动注入。 |
| `abort` | 立刻中止 LLM 流并向正在执行的工具派发 `AbortSignal`（`persistent-shell.ts` 立即发送 `\x03` Ctrl-C）。 | 1. 挂起在审批卡的 `tool_call` 需要先解锁：`agent-runtime` 收到 `abort` 时立即对所有挂起 `extension_ui_request` 回传 `aborted` 并清空队列，再调用 `pi.abort()`；<br>2. 控制面同步将挂起审批单标记 `aborted`、取消死窗重试并设 3.5s 兜底收敛定时器，确保停止按钮在任意阶段（含冷启动/审批中/长 sleep 中）即时生效。 |
| 并发 RPC 响应 | 支持每条命令携带唯一 `id` 并在 `response` 原样回传。 | `PiClient.request()` 升级为基于 `id` 精确配对，避免并发 `steer` 与 `get_state` 看门狗冲突。 |

### 1.2 统一事件队列 + 作业注册表（`socket-server/src/control-plane.ts`）

- **`JobRegistry`（作业注册表）**：为每次运行分配独立 `jobId`，维护状态机 `queued | running | steering | awaiting_approval | stopping | completed | aborted | failed`、当前阶段 `phase`、当前执行工具 `currentTool`、可中断点 `interruptPoint`（`preparing | between_turns | during_tool | awaiting_approval | none`）、已注入插话数 `steerCount`、关联审批单 `pendingApprovalId` 与耗时；随 `jobUpdate` 实时推送并在 `join_session` 返回当前活跃快照。
- **`SessionEventQueue`（统一事件队列）**：单会话所有控制面动作统一入队并按严格优先级串行消费：
  - `Priority 0`：`abort`（最高优先级，入队即清除队列中尚未执行的低优 `steer` / `prompt`）
  - `Priority 1`：`approval_decision`（审批决议不排队在普通消息之后）
  - `Priority 2`：`steer`（高优先级抢在排队 `prompt` 之前注入）
  - `Priority 3`：`prompt`（普通任务投递；后台看守 `agent_start` 不阻塞队列消费）
- **UI 控制入口（`app/page.tsx` `RunningJobBar`）**：任务执行期间在输入框正上方呈现状态条（脉冲状态灯、`#jobId`、当前工具/阶段、插话计数、实时计时、快捷「插话」聚焦与醒目红色「停止」按钮）；时间线内插话消息带 `↳ 插话` 标记。

---

## 二、审批卡与熔断器（Approval Gate + Circuit Breaker）

### 2.1 硬约束架构（确定性代码边，不靠 prompt 自觉）

拦截点位于 `pi` 扩展链第一位（`agent-runtime/pi-extension/approval-guard.ts` 的 `pi.on('tool_call')`），早于 `file-guard` 锁获取与任何工具 `execute()`：

```
LLM 发起 tool_call
  └─► approval-guard.ts 调用 @cassia/shared classifyToolApproval(toolName, input, cwd)
        ├─ 安全动作 → 放行
        ├─ 命中 hardDeny / 本轮拒绝≥3次 / 本轮危险调用≥8次 → 熔断直接 block + 写审计表 (circuit_broken)
        └─ 命中危险动作 → ctx.ui.input('__cassia_approval__', spec + specHash)
              └─► agent-runtime (挂起 pendingApprovals) ─► socket-server (落 approval_audits + 启动超时定时器 + 广播 approvalUpdate 卡片)
                    ├─ 用户点击批准(携带 specHash) → DB 事务校验(属主 + pending + 未超时 + specHash 一致) → runtime 二次校验 specHash → extension 三次重算 specHash → 放行执行 → tool_result 回写 outcome(executed_ok / executed_error)
                    ├─ 用户点击拒绝 / 超时默认拒绝 / 用户停止任务 → block: true，工具绝不执行，审计表记 outcome=blocked
                    └─ 修改任何参数重新发起 → 生成全新 specHash 与 approvalId，旧批准物理不可复用
```

### 2.2 审批规格绑定（`specHash`）与密钥零泄露

- `specHash = SHA-256(canonicalJson({ v: 1, toolName, category, action, target, input }))`（键按字典序递归规范化）。
- 三层确定性防复用校验：① SQLite/PG 事务内原子校验 `status='pending'` + `now <= expires_at` + `spec_hash = expectedSpecHash`；② `agent-runtime` 消费一次性 `pendingApprovals` 并再次校验 `specHash`；③ `approval-guard.ts` 在允许工具执行前对 `event.input` 重新计算 `specHash` 校验。
- 所有写入事件流与 `approval_audits` 的 `target` / `paramsSummary` / `outcomeSummary` 均经过 `sanitizeApprovalText()`，自动脱敏 `sk-*`、`e2b_*`、`ark_*`、`ghp_*`、`AKIA*`、`Bearer *`、`api_key/token/secret/password` 与 URL 凭据。

### 2.3 工具层可拦截危险动作清单（当前覆盖）

| 类别（`category`） | 风险级别 | 拦截工具与确定性规则 | 典型命中示例 |
|---|---|---|---|
| `delete_file`（删除文件/清空目录） | `high` / `critical` | `bash` 中的 `rm`、`unlink`、`rmdir`、`shred`、`find ... -delete` / `-exec rm`、`git clean -f`、`truncate -s 0`；Python/Node/Perl/Ruby 内联删文件（`os.remove`、`shutil.rmtree`、`fs.rmSync`、`fs.unlink*`）；匹配 `delete_/remove_/rm_/purge_/drop_/destroy_/wipe_` 前缀的自定义/MCP 工具（并穿透 `bash -c` / `sh -c` / `eval`） | `rm ~/report.txt`、`rm -rf ./build`、`git clean -fd` |
| `external_send`（对外发送/外联提交） | `high` / `critical` | `bash` 中的写请求 `curl`（`-X POST/PUT/PATCH/DELETE`、`-d`/`--data*`/`-F`/`-T`/`--json`）、`wget`（`--post-data`/`--post-file`）、`http`/`xh` 写请求；`sendmail`/`mail`/`mailx`/`msmtp`；`git push`、`gh pr|issue create|merge|comment|close|edit`；`npm/pnpm/cargo publish`、`docker push`；`scp`/`sftp`/`ftp`/`ssh`/远端 `rsync`；Python/Node `smtplib`/`requests.post`/`fetch(POST)`；匹配 `send_/post_/publish_/email_/notify_/webhook_/slack_/lark_/create_pr` 等模式的 MCP 工具 | `curl -X POST https://api.example.com/hook -d '...'`、`git push origin main` |
| `spend_money`（花费积分/付费/计费云资源） | `critical` | `bash` 中的 `stripe`、`terraform apply`、`pulumi up`、`aws ec2 run-instances`、`aws rds create-*`、`tccli ... Create*`、含 `waffo`/`paypal`/`alipay`/`wechatpay`/`checkout`/`create-order`/`topup` 语义命令；匹配 `pay_/charge_/purchase_/buy_/order_/checkout_/spend_/billing_/transfer_/topup_` 前缀的 MCP 工具 | `terraform apply`、`stripe charges create`、`tccli ags CreateSandboxTool` |
| `prod_config`（改生产配置/系统服务） | `high` / `critical` | `write` / `edit` / `multi_edit` 目标路径匹配 `.env` / `.env.*`、`Caddyfile`、`nginx*.conf`、`supervisord.conf`、`*.service`、`docker-compose*.yml`、`migrations/*.sql`、`deploy/*`、`*.production.*`、`/etc/*`、`~/.ssh/*`、`~/.aws/*`、`~/.tccli/*`、`~/.config/cassia/*`；`bash` 中的 `sudo`、`systemctl restart|stop|reload|disable|enable`、`kubectl apply|delete|patch|scale|rollout`、`crontab`、`iptables`/`ufw`、部署脚本（`deploy.sh`/`update.sh`/`switch-template.sh`）以及重定向/改写上述受保护路径 | `write ~/.env.production`、`systemctl restart cassia-socket`、`sudo ...` |
| `circuit_breaker`（确定性硬熔断） | `critical` | 递归删除根目录或家目录本身（`rm -rf /`、`rm -rf ~`、`rm -rf $HOME`、`rm -rf /etc` 等）、`mkfs*`、`wipefs`、`dd ... of=/dev/*`、fork bomb；以及单轮内累计拒绝 ≥3 次（`CASSIA_CB_MAX_DENIALS`）或危险调用 ≥8 次（`CASSIA_CB_MAX_DANGEROUS`） | 直接拦截（无批准按钮），同步写入审计表 |

> **安全边界说明**：只读工具（`read`、`ls`、`find`、`grep`、`plan`）、普通 `curl` GET 请求、在工作区普通文件写入（含 `SOUL.md` / `USER.md` / `MEMORY.md`）以及普通 `echo`/`cat`/`python3` 计算不弹审批卡，避免过度打扰；且 `echo "rm -rf /"` 这类引号内文本不会被误判为删文件命令。

### 2.4 可审计持久化表（`approval_audits`）

SQLite（`store-sqlite.ts` 自动建表）与 PostgreSQL（`migrations/20261226160000_stage3-approvals.sql` + `store-pg.ts` + RLS）同步落盘字段：
`id`、`user_id`、`session_id`、`job_id`、`tool_call_id`、`category`、`risk_level`、`tool_name`、`action`、`title`、`target`、`params_summary`、`spec_hash`、`status`、`decided_by`、`decision_reason`、`outcome`、`outcome_summary`、`created_at`、`expires_at`、`decided_at`、`executed_at`。
服务重启时自动调用 `expirePendingApprovals()` 将历史残留 `pending` 单标记为 `timed_out`（fail-closed）。

---

## 三、共享 home 记忆与人格文件（SOUL.md / USER.md / MEMORY.md）

- **文件即记忆**：直接存于用户共享沙箱 home 目录（`~/SOUL.md`、`~/USER.md`、`~/MEMORY.md`），无黑盒向量库，用户可在右侧面板 **Memory（记忆）** 标签页或终端/文件面板直接查看、编辑、恢复模板或删除。
- **首次非破坏性播种**：通过 `~/.cassia-memory-seeded` 标记文件保证：
  1. 新共享 home 首次启动或打开记忆面板时自动写入三份清晰模板（`flag: 'wx'`，绝不覆盖已有内容）；
  2. 用户主动删除某文件后，保留 `.cassia-memory-seeded` 标记，不会悄悄复活被删文件；点击「恢复模板」或重新保存即可按需重建。
- **主聊自动热注入 vs 旁聊按需注入**：
  - `main` 会话：启动时 `buildSystemPrompt` 注入 + 每轮 `before_agent_start`（`pi-extension/memory-context.ts`）从磁盘热读取最新三文件并替换 `<!-- CASSIA_MEMORY_START -->...<!-- CASSIA_MEMORY_END -->` 区块，**改完 `USER.md` 或 Agent 写回 `MEMORY.md` 后无需重启 `pi` 即可在下一轮立即可见**；防符号链接越界，单文件注入上限 4000 字符。
  - `side` 会话：默认不注入记忆文件保持轻上下文与隔离；仅当本轮消息触及偏好/长期记忆/人格文件关键词（`shouldInjectSideMemoryOnDemand`）时按需注入，且提示 Agent 可按需 `read ~/MEMORY.md`。
- **可见写回**：`MAIN_SESSION_PROMPT` / `SIDE_SESSION_PROMPT` 明确要求 Agent 学到持久事实时写回 `~/MEMORY.md` 并在回复中可见告知用户（严禁写密钥）；`agent-runtime` 监听到记忆文件写回时推送 `memory_file_changed` 自动刷新前端记忆面板。
- **Stage 6 前向衔接**：本阶段采用的标准文件名与受控区块边界可直接由 CAS-282（宪法分层与 Prompt 组装流水线）平滑接管并扩展版本历史、哈希缓存与冲突检测。

---

## 四、独立 Feature Flags 与回滚策略

| 环境变量 | 默认值 | 关闭效果（置 `0` 并重启 `cassia-socket`） |
|---|---|---|
| `STEER_CONTROL_PLANE` | `1` | 关闭作业注册表、事件队列增强与前端运行状态条，回退至 Stage 2 基础 steer/abort |
| `APPROVAL_GATE` | `1` | 关闭工具层审批拦截、审批卡与审计标签页（已有审计表记录无损保留） |
| `APPROVAL_TIMEOUT_MS` | `60000` | 审批默认超时时间（ms），到期自动拒绝（最小 3000ms） |
| `MEMORY_FILES` | `1` | 关闭记忆编辑器标签页与 `before_agent_start` 动态刷新（共享 home 里的 `.md` 文件无损保留） |

控制面通过 `server_features` 与 `/healthz` 下发开关状态，前端自动适配，**回滚无需重建前端镜像、无需回滚数据库**。
