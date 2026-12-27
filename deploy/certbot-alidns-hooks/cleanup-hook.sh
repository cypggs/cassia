#!/bin/bash
# certbot dns-01 cleanup hook：删除 _acme-challenge TXT（与 auth-hook.sh 配对）
set -e
export PATH="${ALIYUN_BIN%/*}:$PATH"
ALIYUN="${ALIYUN_BIN:-/home/ubuntu/.local/bin/aliyun}"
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
  $ALIYUN alidns DeleteDomainRecord --region cn-hangzhou --RecordId "$EXISTING" >/dev/null
  echo "[cleanup-hook] $RR TXT removed"
fi
exit 0
