#!/usr/bin/env bash
# Install before selecting local. Input is an OCI / docker-save archive on stdin when $1 is given.
# Env: APP_USER (control-plane user, default ubuntu), SBX_HOME (optional home dir for cassia-sbx).
set -euo pipefail
cd "$(dirname "$0")"
: "${APP_USER:=ubuntu}"
sbx_home="${SBX_HOME:-/home/cassia-sbx}"
app_uid=$(id -u "$APP_USER")
if ! id cassia-sbx >/dev/null 2>&1; then
  useradd -m -d "$sbx_home" -s /usr/sbin/nologin cassia-sbx
elif [[ -n ${SBX_HOME:-} && $(getent passwd cassia-sbx | cut -d: -f6) != "$sbx_home" ]]; then
  usermod -d "$sbx_home" cassia-sbx
fi
sbx_home=$(getent passwd cassia-sbx | cut -d: -f6)
# Ensure subuid/subgid mappings exist even if the user pre-existed without them.
for sub in subuid subgid; do
  if ! grep -q '^cassia-sbx:' "/etc/$sub" 2>/dev/null; then
    start=100000
    while grep -qE ":$start:" "/etc/$sub" 2>/dev/null; do start=$((start + 65536)); done
    usermod "--add-$sub" "$start-$((start + 65535))" cassia-sbx
  fi
done
uid=$(id -u cassia-sbx)
gid=$(id -g cassia-sbx)
[[ $uid != 0 && $uid != "$app_uid" ]]
install -d -m 700 -o "$uid" -g "$gid" "$sbx_home"
loginctl enable-linger cassia-sbx
systemctl start "user@$uid.service"
if [[ ! -d "/run/user/$uid" ]]; then
  install -d -m 700 -o "$uid" -g "$gid" "/run/user/$uid"
fi
# podman load unpacks into TMPDIR; keep it on the sandbox home filesystem so small root disks don't fill /var/tmp.
tmp_dir="$sbx_home/.tmp"
install -d -m 700 -o "$uid" -g "$gid" "$tmp_dir"
podman_sbx() {
  (cd / && runuser -u cassia-sbx -- env HOME="$sbx_home" TMPDIR="$tmp_dir" XDG_RUNTIME_DIR="/run/user/$uid" podman "$@")
}
if [[ -n ${1:-} ]]; then
  podman_sbx load
  podman_sbx run --init --rm --network=none --entrypoint /usr/bin/test "$1" -f /opt/cassia/runtime/model-relay.js
  podman_sbx tag "$1" localhost/cassia-local:installed
fi
podman_sbx image exists localhost/cassia-local:installed
dir=/etc/cassia-sandbox
install -d -m 700 "$dir"
umask 077
podman_sbx run --init --rm --network=none --entrypoint /usr/bin/test localhost/cassia-local:installed -f /opt/cassia/runtime/model-relay.js
bash ./prepare-verifier.sh
install -m 700 isolate.sh "$dir/isolate.sh"
sed -e "s/@UID@/$uid/g" -e "s/@APP_UID@/$app_uid/g" guard.nft > "$dir/guard.nft"
nft -c -f "$dir/guard.nft"
sed "s/@UID@/$uid/g" cassia-sandbox.service > /etc/systemd/system/cassia-sandbox.service
chmod 644 /etc/systemd/system/cassia-sandbox.service
systemctl daemon-reload
systemctl enable cassia-sandbox
systemctl restart cassia-sandbox
