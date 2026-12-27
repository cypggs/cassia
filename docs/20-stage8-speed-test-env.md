# Stage 8 测试环境 Runbook：腾讯云广州（cassiatest.cypggs.com）

> 关联 issue：CAS-288。目标：与生产同配置、全新空数据的测试环境，验证
> 「控制面与沙箱同城 + 靠近用户 → 首字延迟与页面速度显著改善」。
> 2026-12-27 **已部署上线**：`https://cassiatest.cypggs.com`（证书有效，首页 200，
> 开放模式，与生产一致）。生产 cassia.cypggs.com（AWS us-east-2）未做任何改动。

## 后续试验 · 同机沙箱

广州测试站当前使用 [rootless Podman 本地沙箱](21-local-sandbox.md)。原 AGS 测试实例已暂停。下方为第一次部署的历史基线。新版探针从发送消息开始计时，并通过分段 printf 排除终端输入回显，不能直接与旧探针数值相除。

## 测试站右栏改动

桌面端通过右上角的 `»` 收起电脑面板，通过右边缘的 `«` 展开。四个常用标签旁的「更多」在窄栏显示为省略号。安装 Playwright 及 Chromium 后可运行 `WEB_URL=https://cassiatest.cypggs.com node scripts/verify-computer-panel.mjs`，脚本隔离 Socket.IO，不读写在线会话。

测试站的 `cassia-web` 使用 systemd 覆盖文件 `40-cas288-panel.conf` 单独挂载前端构建，保留 main 的原始构建。回退前端或合并后切回常规构建时，先确认主目录已有可用的 `.next`，再移除 `/etc/systemd/system/cassia-web.service.d/40-cas288-panel.conf`，执行 `sudo systemctl daemon-reload` 与 `sudo systemctl restart cassia-web`。这一步无需改动 socket 服务或沙箱。

## 0. 实测结论（2026-12-27，观测点 = 广州测试机，方法 = scripts/perf-probe.mjs，3 次中位）

| 指标 | 生产 cassia.cypggs.com | 测试 cassiatest.cypggs.com | 改善 |
|---|---|---|---|
| TLS 握手 | 1827 ms | 15 ms | ~119× |
| 首页 TTFB | 338 ms | 5 ms | ~63× |
| Socket.IO 握手 | 2340 ms | 9 ms | ~249× |
| 沙箱 console 命令往返 | 559 ms | 12 ms | ~46× |
| 真实消息首 token | 14874 ms | 3018 ms | ~4.9× |
| 沙箱就绪（热） | 7227 ms | 101 ms | ~72× |

（美国观测点交叉验证：测试机 tcp_connect 224.8ms/首 token 3939.6ms —— 跨太平洋
腿对称地变慢，证明差异来自控制面位置而非测试机性能。）

结论：**假设成立**。剩余瓶颈在首 token 内部：AGS 沙箱冷启动（首次任务约 9-10s）、
pi 进程启动、Kimi 网关应答。提速候选（待用户拍板）：沙箱预热/保活窗口加长、
首条消息前预 connect 网关、AUX_LLM 走更小模型。零风险快赢已默认具备：
gzip（nginx 默认开）、Next 静态资源 immutable 缓存头。

## 1. 部署实况（2026-12-27）

- 机器：腾讯云广州 VM `119.91.206.116`（4C8G，Ubuntu 26.04，主机名 qcloud4c8g），
  用户指定，aws-ubuntu → 该机免密 SSH（`ssh ubuntu@119.91.206.116`）。
- 代码：`main @ 02e7020`（与生产同一基线），`~/cassia`。
- 进程：systemd `cassia-web`(Next.js :3000) + `cassia-socket`(:4000)，
  仓库自带 unit（deploy/cassia-*.service）。SQLite 全新空库。
- 反代：**nginx**（用户指定）。站点文件已入库 `deploy/nginx-cassiatest.conf`：
  `/etc/nginx/sites-available/cassiatest` + sites-enabled 软链；443 ssl +
  `/socket.io/` WebSocket 升级 + 长超时。
- TLS：Let's Encrypt，**dns-01**（http-01 不可用：该域名未备案，腾讯云对大陆机房
  80 端口按 Host/SNI 拦截 302 到 dnspod webblock 页；443 目前未拦截）。
  hooks 入库 `deploy/certbot-alidns-hooks/`（auth/cleanup），aliyun CLI 环境变量
  注入 AK；**TTL 必须 600–86400（本账号实测 60 被拒）**。
  证书在 aws-ubuntu `/etc/letsencrypt/`，需把 live/ + archive/ 两个目录一起
  tar 传到目标机同路径（live 里是指向 archive 的软链）。
- DNS：`cassiatest.cypggs.com A 119.91.206.116 TTL 600`（阿里云 DNS，
  `deploy/dns-cassiatest.sh` 幂等 upsert）。
- 依赖坑：该 VM 上 mirrors.tencentyun.com npm 源 TLS 不通，已切
  `registry.npmmirror.com`（~/.npmrc 与 /root/.npmrc 均已配）；Node 22.22.1
  预装；pnpm 10.34.10 全局。
- 密钥：`E2B_API_KEY`/`ANTHROPIC_API_KEY` 经机对机加密传输落
  `~/cassia/.env.secrets`(600)，合并进 `.env.production`(600)，socket-server
  启动日志确认 `keys:["anthropic:✓","pi_provider:✓"]`。

验证（全部实测 PASS）：`scripts/e2e.mjs`（真实沙箱+流式 tick）、
`e2e-main-side.mjs`（主聊/旁聊全流程）、`e2e-spaces.mjs`（空间闭环+越权拒绝）。

## 2. 日常运维（测试机）

```bash
ssh ubuntu@119.91.206.116
journalctl -u cassia-socket -f          # socket-server 日志
sudo systemctl restart cassia-web cassia-socket
cd ~/cassia && git pull --ff-only && pnpm install --frozen-lockfile && pnpm build && sudo systemctl restart cassia-web cassia-socket
```

测速复跑：`BASE_URL=https://cassiatest.cypggs.com node scripts/perf-probe.mjs --runs 3`
（在 ~/cassia 下跑；跨观测点对比时另从 aws-ubuntu 跑同脚本同参数）。

证书续期（90 天，aws-ubuntu 上执行）：

```bash
sudo certbot renew --manual-auth-hook ~/cassia/deploy/certbot-alidns-hooks/auth-hook.sh \
  --manual-cleanup-hook ~/cassia/deploy/certbot-alidns-hooks/cleanup-hook.sh
# 然后把 live/ + archive/ 传测试机对应路径并 sudo systemctl reload nginx
```

## 3. 机器重建 / 迁移（竞价实例或换新机）

新 Ubuntu 24.04+ 机器上可直接用一键脚本：

```bash
DOMAIN=cassiatest.cypggs.com DEPLOY_REF=main bash deploy/bootstrap-cassiatest.sh
```

（脚本走 Caddy；若沿用 nginx 路线则按第 1 节清单手工装：node22/pnpm、nginx、
letsencrypt hooks、仓库 unit、站点 conf、dns-cassiatest.sh。）

购买参数（如改用竞价实例）：S5.MEDIUM4 按量 0.33 元/h（广州 6/7 区），
spot MaxPrice≤0.33、one-time；安全组仅 22(限源)/80/443；竞价回收后照本节重建 +
`deploy/dns-cassiatest.sh <新IP>`。账号余额不足时创建会被
`InvalidAccount.InsufficientBalance` 拦截（需充值，别自行充）。

## 4. 停用

- 只是暂停计费：腾讯云控制台停机（或 `tccli cvm StopInstances`，按量实例停机
  不收计算费）。
- 彻底拆除：删实例 + `aliyun alidns DeleteDomainRecord --RecordId <A记录ID>`。

## 5. 变更记录

- 2026-12-27：用户指定改用现有广州机器 119.91.206.116（原竞价实例方案因账号
  可用余额 -32 元被 InsufficientBalance 拦截，搁置为备选）。nginx + LE dns-01
  部署上线，e2e/主旁聊/Spaces 全过，测速对比表见第 0 节。
