#!/usr/bin/env bash
# Select the provider for the host-installed cassia-socket systemd unit.
set -euo pipefail
mode=${1:-}
case "$mode" in
  local|cloud) ;;
  *) echo 'usage: sudo bash deploy/local-sandbox/select.sh local|cloud' >&2; exit 2 ;;
esac
dir=/etc/systemd/system/cassia-socket.service.d
install -d "$dir"
file="$dir/50-sandbox-provider.conf"
backup=$(mktemp -d)
trap 'rm -f "$backup/previous" "$backup/next"; rmdir "$backup"' EXIT
if [[ -f $file ]]; then cp "$file" "$backup/previous"; fi
env_file="$(systemctl show cassia-socket -p WorkingDirectory --value)/.env.production"
port=${SOCKET_PORT:-}
if [[ -z $port && -f $env_file ]]; then port=$(sed -n 's/^SOCKET_PORT=//p' "$env_file" | tail -n 1); fi
: "${port:=4000}"
if [[ $mode == local ]]; then
  systemctl start cassia-sandbox
  for path in 18330/healthz 49983/health; do
    curl --noproxy '*' -fsS --max-time 5 --retry 12 --retry-delay 1 --retry-all-errors -o /dev/null "http://127.0.0.1:$path"
  done
  cat > "$backup/next" <<'UNIT'
[Unit]
Wants=cassia-sandbox.service
After=cassia-sandbox.service
[Service]
LoadCredential=CASSIA_SIGNING_KEY:/etc/cassia-sandbox/controller.pem
UnsetEnvironment=E2B_API_KEY E2B_ACCESS_TOKEN RUNTIME_AUTH_TOKEN
UNIT
else
  if ! grep -Eq '^E2B_API_KEY=.+$' "$env_file"; then
    echo 'Set E2B_API_KEY in .env.production before selecting cloud.' >&2
    exit 1
  fi
  printf '[Service]\n' > "$backup/next"
fi
# Upgraded hosts can have host-only model credentials in this drop-in
# instead of the base unit. Preserve only canonical model credential paths.
if [[ -f $backup/previous ]]; then
  for key in DEEPSEEK_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY MOONSHOT_API_KEY KIMI_API_KEY OPENROUTER_API_KEY ZAI_API_KEY; do
    entry="LoadCredential=$key:/etc/cassia-model/$key"
    if grep -Fxq "$entry" "$backup/previous"; then
      test -s "/etc/cassia-model/$key"
      printf '%s\n' "$entry" >> "$backup/next"
    fi
  done
fi
printf '%s\n' 'UnsetEnvironment=RUNTIME_AUTH_TOKEN ANTHROPIC_API_KEY DEEPSEEK_API_KEY PI_API_KEY OPENAI_API_KEY MOONSHOT_API_KEY KIMI_API_KEY OPENROUTER_API_KEY ZAI_API_KEY' >> "$backup/next"
# EnvironmentFile entries take precedence over Environment entries from drop-ins.
printf 'SANDBOX_PROVIDER=%s\n' "$mode" > "$dir/$mode.env"
printf 'EnvironmentFile=%s/%s.env\n' "$dir" "$mode" >> "$backup/next"
install -m 644 "$backup/next" "$file"
systemctl daemon-reload
check() {
  for ((n=0; n<20; n++)); do
    if curl --noproxy '*' -sf --max-time 2 "http://127.0.0.1:$port/healthz" | grep -q "\"sandboxProvider\":\"$mode\""; then return 0; fi
    sleep 1
  done
  return 1
}
if ! systemctl restart cassia-socket || ! check; then
  echo 'Provider check failed. Restoring the previous configuration.' >&2
  if [[ -f $backup/previous ]]; then
    install -m 644 "$backup/previous" "$file"
  else
    rm -f "$file"
  fi
  systemctl daemon-reload
  systemctl restart cassia-socket
  exit 1
fi
if [[ $mode == local ]]; then
  systemctl enable cassia-sandbox
elif [[ -f /etc/systemd/system/cassia-sandbox.service ]]; then
  systemctl disable --now cassia-sandbox
fi
echo "Cassia sandbox provider = $mode"
