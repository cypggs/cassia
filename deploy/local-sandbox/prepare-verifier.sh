#!/usr/bin/env bash
# Install a controller-only private key and publish only its public half to Podman.
set -euo pipefail
umask 077
dir=/etc/cassia-sandbox
install -d -m 700 "$dir"
if [[ ! -s "$dir/controller.pem" ]]; then
  openssl genpkey -algorithm ED25519 -out "$dir/controller.pem"
fi
pub=$(openssl pkey -in "$dir/controller.pem" -pubout -outform DER | openssl base64 -A)
test -n "$pub"
printf 'CASSIA_RUNTIME_PUBLIC_KEY=%s\n' "$pub" >"$dir/verifier.env"
