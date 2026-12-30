#!/bin/bash
# Host control traffic uses slirp port forwarding (INPUT). Reject connections
# originating inside this namespace (OUTPUT), including loopback and IPv6.
set -euo pipefail
cd /
uid=$(id -u cassia-sbx)
desktop() {
  runuser -u cassia-sbx -- env XDG_RUNTIME_DIR="/run/user/$uid" podman "$@"
}
for attempt in {1..60}; do
  pid=$(desktop inspect -f '{{.State.Pid}}' cassia-desktop 2>/dev/null || :)
  if [[ "$pid" =~ ^[1-9][0-9]+$ && -e "/proc/$pid/ns/net" ]]; then break; fi
  sleep .2
done
[[ "$pid" =~ ^[1-9][0-9]+$ && $(stat -c%u "/proc/$pid") == "$uid" ]]
# Pin the namespace, never change the host's rules if inspection failed.
exec 8<"/proc/$pid/ns/net"
[[ ! /proc/self/fd/8 -ef /proc/1/ns/net ]]
nsenter --net=/proc/self/fd/8 /usr/sbin/nft -f - <<'RULES'
table inet cassia_private {
  chain output {
    type filter hook output priority -10; policy accept;
    tcp dport { 49983, 8330, 5901 } reject
  }
}
RULES
[[ /proc/self/fd/8 -ef /proc/$pid/ns/net ]]
[[ $(desktop inspect -f '{{.State.Pid}}' cassia-desktop) == "$pid" ]]
# Enter the service account's delegated cgroup before the OCI exec.
runuser -u cassia-sbx -- env XDG_RUNTIME_DIR="/run/user/$uid" systemd-run --user --wait --collect --pipe \
  /usr/bin/podman exec --user root cassia-desktop touch /run/cassia-isolated
