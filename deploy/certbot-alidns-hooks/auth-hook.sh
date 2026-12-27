#!/bin/bash
# certbot dns-01 auth hook：upsert _acme-challenge TXT（阿里云 DNS，CAS-288）。
# 用法：certbot certonly --manual --preferred-challenges dns \
#         --manual-auth-hook <本文件> --manual-cleanup-hook cleanup-hook.sh -d <域名>
# 前置：aliyun CLI 与 credentials 可用。aliyun 在非交互环境（如 sudo/certbot）
# 下不读 ~/.aliyun/config.json，须用环境变量注入 AK（见下方 eval）。
# 注意：阿里云 DNS TTL 取值范围 600–86400（本账号实测，60 会被拒）。
set -e
export PATH="${ALIYUN_BIN%/*}:$PATH"
ALIYUN="${ALIYUN_BIN:-/home/ubuntu/.local/bin/aliyun}"
# 从 aliyun CLI 配置取当前 profile 的 AK 注入环境变量（只读不写，不回显）
eval "$(python3 - "$ALIYUN_CFG" <<'PY'
import json, sys
cfg = sys.argv[1] if len(sys.argv) > 1 else '/home/ubuntu/.aliyun/config.json'
c = json.load(open(cfg))
p = [x for x in c['profiles'] if x['name'] == c['current']][0]
print('export ALIBABA_CLOUD_ACCESS_KEY_ID=' + p['access_key_id'])
print('export ALIBABA_CLOUD_ACCESS_KEY_SECRET=' + p['access_key_secret'])
PY
)"
DOMAIN="cypggs.com"
RR="_acme-challenge.${CERTBOT_DOMAIN%.cypggs.com}"
[ "$CERTBOT_DOMAIN" = "cypggs.com" ] && RR="_acme-challenge"
EXISTING=$($ALIYUN alidns DescribeDomainRecords --region cn-hangzhou --DomainName "$DOMAIN" --RRKeyWord "$RR" --Type TXT 2>/dev/null \
  | jq -r ".DomainRecords.Record[] | select(.RR==\"$RR\" and .Type==\"TXT\") | .RecordId" | head -1)
if [ -n "$EXISTING" ]; then
  $ALIYUN alidns UpdateDomainRecord --region cn-hangzhou --RecordId "$EXISTING" --RR "$RR" --Type TXT --Value "$CERTBOT_VALIDATION" --TTL 600 >/dev/null
else
  $ALIYUN alidns AddDomainRecord --region cn-hangzhou --DomainName "$DOMAIN" --RR "$RR" --Type TXT --Value "$CERTBOT_VALIDATION" --TTL 600 >/dev/null
fi
echo "[auth-hook] $RR TXT upserted, waiting 60s for propagation"
sleep 60
