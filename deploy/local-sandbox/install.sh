#!/usr/bin/env bash
# Install before selecting local. Input is an OCI / docker-save archive on stdin.
set -euo pipefail
cd "$(dirname "$0")"
: "${APP_USER:=ubuntu}"
app_uid=$(id -u "$APP_USER")
if ! id cassia-sbx >/dev/null 2>&1; then
  useradd -m -s /usr/sbin/nologin cassia-sbx
fi
uid=$(id -u cassia-sbx)
[[ $uid != 0 && $uid != "$app_uid" ]]
loginctl enable-linger cassia-sbx
systemctl start "user@$uid.service"
podman_sbx() {
  (cd / && runuser -u cassia-sbx -- env XDG_RUNTIME_DIR="/run/user/$uid" podman "$@")
}
if [[ -n ${1:-} ]]; then
  podman_sbx load
  podman_sbx tag "$1" localhost/cassia-local:installed
fi
podman_sbx image exists localhost/cassia-local:installed
dir=/etc/cassia-sandbox
install -d -m 700 "$dir"
umask 077
if [[ ! -s "$dir/runtime.env" ]]; then
  token=$(openssl rand -hex 32)
  printf 'RUNTIME_AUTH_TOKEN=%s\n' "$token" > "$dir/runtime.env"
fi
sed -e "s/@UID@/$uid/g" -e "s/@APP_UID@/$app_uid/g" guard.nft > "$dir/guard.nft"
nft -c -f "$dir/guard.nft"
sed "s/@UID@/$uid/g" cassia-sandbox.service > /etc/systemd/system/cassia-sandbox.service
chmod 644 /etc/systemd/system/cassia-sandbox.service
systemctl daemon-reload
systemctl enable cassia-sandbox
systemctl restart cassia-sandbox
