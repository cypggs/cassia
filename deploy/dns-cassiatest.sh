#!/bin/bash
# cassiatest.cypggs.com A 记录 upsert（阿里云 DNS，CAS-288）。
# 幂等：同 RR+Type 已存在则改值，不存在则新增。
#
# 用法：./deploy/dns-cassiatest.sh <公网IP>
# 前置：本机 aliyun CLI 已登录有 alidns 写权限的账号（RAM 或主账号均可）。
set -euo pipefail
IP="${1:?用法: dns-cassiatest.sh <公网IP>}"
DOMAIN="cypggs.com"
RR="cassiatest"
TYPE="A"

command -v aliyun >/dev/null || { echo "aliyun CLI 未安装"; exit 1; }

EXISTING=$(aliyun alidns DescribeDomainRecords --DomainName "$DOMAIN" --RRKeyWord "$RR" --Type "$TYPE" 2>/dev/null \
  | jq -r ".DomainRecords.Record[] | select(.RR==\"$RR\" and .Type==\"$TYPE\") | .RecordId" | head -1)

if [ -n "$EXISTING" ]; then
  aliyun alidns UpdateDomainRecord --RecordId "$EXISTING" --RR "$RR" --Type "$TYPE" --Value "$IP" --TTL 600 >/dev/null
  echo "updated: $RR.$DOMAIN $TYPE $IP (RecordId=$EXISTING, TTL=600)"
else
  aliyun alidns AddDomainRecord --DomainName "$DOMAIN" --RR "$RR" --Type "$TYPE" --Value "$IP" --TTL 600 >/dev/null
  echo "added: $RR.$DOMAIN $TYPE $IP (TTL=600)"
fi
echo "验证: dig +short $RR.$DOMAIN → $(dig +short "$RR.$DOMAIN" @dns21.hichina.com | tr '\n' ' ')"
