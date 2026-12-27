# Stage 8 测试环境 Runbook：腾讯云广州竞价实例（cassiatest.cypggs.com）

> 关联 issue：CAS-288。目标：与生产同配置、全新空数据的测试环境，用于验证
> 「控制面搬到广州与沙箱同城 + 靠近用户 → 首字延迟与页面速度显著改善」这一假设。
> 生产 cassia.cypggs.com（AWS us-east-2，2C2G）不在本 Runbook 改动范围内。

## 0. 拓扑与前提

```
浏览器(深圳) ──► Caddy :443 ──┬──► Next.js :3000
                              └──► socket-server :4000 ──► AGS 沙箱（广州，工具 cassia / sdt-l1v4a4h7）
                                     └──► Kimi 网关 https://agent-gw.kimi.com/coding
```

- 代码基线：`main`（Stage 7 合并后）。**不要部署未合并的分支 head。**
- 账号：腾讯云 742889740，地域 ap-guangzhou。
- 本机前置：`tccli`（CVM/AGS）、`aliyun`（alidns 写权限，cypggs.com 托管在
  dns21/22.hichina.com）、`gh`、对生产机的 SSH（ec2-instance-connect 推送临时公钥）。
- 密钥纪律：E2B_API_KEY / ANTHROPIC_API_KEY 只经「第 4 节机对机传输」落新机
  `.env.secrets`（600），永不进 git/日志/issue/评论。

## 1. 购买竞价实例（首次或重建均同此参数）

规格与计费（2026-12-27 实测）：

| 项 | 值 |
|---|---|
| 机型 | S5.MEDIUM4（2C4G，生产 2C2G，测试环境大一档） |
| 计费 | POSTPAID_BY_HOUR + spot，one-time，MaxPrice=0.33（=同规格按量价，实际按市场价更低结算） |
| 镜像 | img-mmytdhbn（Ubuntu Server 24.04 LTS 64位） |
| 系统盘 | 50GB CLOUD_BSSD |
| 公网 | 按流量计费，带宽上限 5Mbps，分配公网 IP |
| 可用区 | ap-guangzhou-6 / ap-guangzhou-7（5 区不售 S5.MEDIUM4） |
| 月成本估算 | 竞价按市场价通常远低于按量（S5 标准型常见 1-3 折），最坏情况按量封顶 0.33×24×30≈238 元；流量费另计（测试环境极低） |
| 安全组 | 见下 |

```bash
SG=sg-98mljxjj   # cassiatest-sg：仅 22(限源 3.141.20.46/32，按需改)/80/443 入站，全出站
KEY=skey-cc2c4ppz # 密钥对 cassiatest，私钥只存 aws-ubuntu:~/.ssh/cassiatest(600)

tccli cvm RunInstances --region ap-guangzhou \
  --InstanceChargeType POSTPAID_BY_HOUR \
  --InstanceMarketOptions '{"MarketType":"spot","SpotOptions":{"SpotInstanceType":"one-time","MaxPrice":"0.33"}}' \
  --InstanceType S5.MEDIUM4 --ImageId img-mmytdhbn \
  --SystemDisk '{"DiskType":"CLOUD_BSSD","DiskSize":50}' \
  --InternetAccessible '{"InternetChargeType":"TRAFFIC_POSTPAID_BY_HOUR","InternetMaxBandwidthOut":5,"PublicIpAssigned":true}' \
  --Placement '{"Zone":"ap-guangzhou-7"}' \
  --SecurityGroupIds "[\"$SG\"]" --LoginSettings "{\"KeyIds\":[\"$KEY\"]}" \
  --HostName cassiatest --InstanceName cassiatest
```

- 竞价实例可能被回收（one-time 不自动恢复）→ 走第 6 节重建。
- 若报 `InvalidAccount.InsufficientBalance`：账号现金 259 元、冻结 291 元、
  可用 -32 元（2026-12-27 实测）时无法创建任何按量资源。需账号充值后重试，
  建议余额 ≥100 元覆盖测试环境一个月。不要为测试环境开通付费增值服务。

查 IP：

```bash
tccli cvm DescribeInstances --region ap-guangzhou \
  --Filters '[{"Name":"instance-name","Values":["cassiatest"]}]' \
  | jq -r '.InstanceSet[0].PublicIpAddresses[0]'
```

## 2. DNS

`cassiatest.cypggs.com` A 记录 → 实例公网 IP，TTL 600，脚本幂等：

```bash
./deploy/dns-cassiatest.sh <公网IP>
dig +short cassiatest.cypggs.com   # 生效后再进下一步
```

## 3. 部署（bootstrap）

新机 root 执行（user-data 或 sudo bash）：

```bash
DOMAIN=cassiatest.cypggs.com DEPLOY_REF=main \
bash <(curl -fsSL https://raw.githubusercontent.com/cypggs/cassia/main/deploy/bootstrap-cassiatest.sh)
```

脚本做：swap → Node 22/pnpm/Caddy → 克隆 main → `.env.production`（非密配置，
与生产一致：AGS 广州模板 cassia、anthropic/k3.2-flash、Kimi 网关、
SANDBOX_IMAGE_TAG=f4bbce3-ags）→ `pnpm build` → systemd（cassia-web /
cassia-socket）→ Caddyfile 域名替换（自动 HTTPS）→ 自检三连。
日志：`/var/log/cassia-bootstrap.log`。

## 4. 密钥机对机传输（bootstrap 前后均可，唯一受控通道）

在 **aws-ubuntu**（同时能 SSH 生产机与新机）执行。口令随机生成于管道内，
不落盘、不回显、不进上下文：

```bash
NEW_IP=<新机IP>
ssh -o StrictHostKeyChecking=accept-new -i ~/.ssh/cassiatest ubuntu@$NEW_IP \
  'mkdir -p ~/cassia && chmod 700 ~/cassia'
# 1) 生产机加密密钥（aws-ubuntu 本地变量，不打印）
read -r PASS < <(openssl rand -hex 32)
printf '%s' "$PASS" | ssh -o BatchMode=yes ubuntu@77.113.168.138 \
  'cat > /tmp/.ctp && chmod 600 /tmp/.ctp'
ssh -o BatchMode=yes ubuntu@77.113.168.138 \
  'grep -E "^(E2B_API_KEY|ANTHROPIC_API_KEY)=" ~/cassia/.env.production \
     | openssl enc -aes-256-cbc -pbkdf2 -pass file:/tmp/.ctp -out /tmp/env.enc && rm -f /tmp/.ctp'
aws ec2-instance-connect send-ssh-public-key --instance-id i-040e7d7d7c747fe63 \
  --instance-os-user ubuntu --ssh-public-key file://$HOME/.ssh/id_ed25519.pub --region us-east-2 >/dev/null
scp -o BatchMode=yes ubuntu@77.113.168.138:/tmp/env.enc /tmp/env.enc
# 2) 新机解密落盘（600），合并进 .env.production 并重启 socket
scp -i ~/.ssh/cassiatest /tmp/env.enc ubuntu@$NEW_IP:/tmp/env.enc
printf '%s' "$PASS" | ssh -i ~/.ssh/cassiatest ubuntu@$NEW_IP \
  'cat > /tmp/.ctp && chmod 600 /tmp/.ctp'
ssh -i ~/.ssh/cassiatest ubuntu@$NEW_IP \
  'openssl enc -d -aes-256-cbc -pbkdf2 -pass file:/tmp/.ctp -in /tmp/env.enc \
     > ~/cassia/.env.secrets && rm -f /tmp/.ctp /tmp/env.enc
   chmod 600 ~/cassia/.env.secrets
   grep -E "^(E2B_API_KEY|ANTHROPIC_API_KEY)=" ~/cassia/.env.secrets >> ~/cassia/.env.production
   sudo systemctl restart cassia-socket cassia-web'
unset PASS; rm -f /tmp/env.enc
```

验证 socket-server 启动日志前两行：`keys:["anthropic:✓","pi_provider:✓"]`，
`runtime: e2b (template=cassia)`。出现「没有任何 provider key」= 密钥没到，重传。

## 5. 验收与测速

```bash
# ①②③ 部署自检（同 docs/deploy.md 三条）
curl -I https://cassiatest.cypggs.com
curl "https://cassiatest.cypggs.com/socket.io/?EIO=4&transport=polling"
SOCKET_URL=https://cassiatest.cypggs.com node scripts/e2e.mjs

# ④ 速度对比（与生产同法、同观测点、≥3 次取中位）
BASE_URL=https://cassia.cypggs.com     node scripts/perf-probe.mjs --runs 3
BASE_URL=https://cassiatest.cypggs.com node scripts/perf-probe.mjs --runs 3
```

`scripts/perf-probe.mjs` 五项：首页 TTFB/TLS/建连（curl 分解）、Socket.IO 握手、
真实消息首 token、沙箱 console 命令往返、沙箱就绪耗时。另从广州新机反向测
生产（同一台机器做观测点，消除观测点差异）：在新机上 `BASE_URL=https://cassia.cypggs.com node scripts/perf-probe.mjs --runs 3`。

零风险快赢（已可直接在测试环境开）：Caddy 默认开 gzip；确认 `Cache-Control`
对 _next/static 长生效（Next 默认带 immutable，Caddy 无需额外配置）。

## 6. 重建（竞价实例被回收 / IP 变化）

1. 第 1 节重新购买（参数不变；新可用区同价即可）。
2. 第 2 节 DNS 脚本重跑（幂等改值）。
3. 第 3-5 节照旧。SQLite 是全新空库，无数据可丢；用户文件都在 AGS 沙箱
   （按用户存活，与控制面机器无关）。

## 7. 停用 / 删实例

```bash
IID=$(tccli cvm DescribeInstances --region ap-guangzhou \
  --Filters '[{"Name":"instance-name","Values":["cassiatest"]}]' \
  | jq -r '.InstanceSet[0].InstanceId')
tccli cvm TerminateInstances --region ap-guangzhou --InstanceIds "[\"$IID\"]"
```

按量实例释放即停止计费（系统盘同毁）。DNS 记录可留（下次重建改值），
删除：`aliyun alidns DeleteDomainRecord --RecordId <id>`。

## 8. 变更记录

- 2026-12-27：建立本 Runbook。S5.MEDIUM4 按量 0.33 元/h（6/7 区同价）；
  安全组 sg-98mljxjj、密钥对 cassiatest 已建；账号可用余额 -32 元，
  实例购买待充值后执行（见 issue CAS-288 评论）。
