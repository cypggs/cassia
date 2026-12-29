#!/usr/bin/env bash
# Run on the systemd + rootless Podman host via SSH. Never print environment values.
set -euo pipefail
cd /tmp
pid=$(sudo -n -u cassia-sbx -H env XDG_RUNTIME_DIR="/run/user/$(id -u cassia-sbx)" \
  podman inspect --type container --format '{{.State.Pid}}' cassia-desktop)
[[ "$pid" =~ ^[1-9][0-9]+$ && "$pid" != 1 ]]
sudo -n python3 -I - "$pid" <<'PY'
import sys
from pathlib import Path
import subprocess
import stat

def check(condition, reason):
    if not condition:
        raise SystemExit(reason)

for unit in ("cassia-socket", "cassia-web", "cassia-sandbox"):
    pid = subprocess.check_output(["systemctl", "show", unit, "-p", "MainPID", "--value"], text=True).strip()
    check(pid.isdecimal() and int(pid) > 1, f"{unit} inactive")
    fields = Path("/proc", pid, "environ").read_bytes().split(b"\0")
    names = {item.partition(b"=")[0] for item in fields}
    check(not any(k.endswith(b"_API_KEY") or k in (b"RUNTIME_AUTH_TOKEN", b"ANTHROPIC_AUTH_TOKEN",
        b"CASSIA_SIGNING_KEY") for k in names), f"{unit} unexpected credentials in environment")
    if unit == "cassia-socket":
        check(b"CREDENTIALS_DIRECTORY" in names, "Controller missing systemd credentials")
        model_dir = Path("/etc/cassia-model")
        models = list(model_dir.glob("*_API_KEY"))
        check(models, "Missing model credential files")
        for path in (model_dir, *models, Path("/etc/cassia-sandbox/controller.pem")):
            info = path.lstat()
            check(info.st_uid == 0 and not info.st_mode & 0o077 and
                  (stat.S_ISDIR(info.st_mode) if path == model_dir else
                   stat.S_ISREG(info.st_mode) and info.st_size > 0), "Check credential permissions")
    print(unit, "PASS")

# Limit the scan to the desktop container's PID namespace, including its
# management processes. Do not rely on executables inside the desktop.
namespace = Path("/proc", sys.argv[1], "ns/pid").stat().st_ino
check(namespace != Path("/proc/self/ns/pid").stat().st_ino, "Expected a private PID namespace")
seen = skipped = flagged = pi = shell = 0
for proc in Path("/proc").glob("[0-9]*"):
    try:
        if (proc / "ns/pid").stat().st_ino != namespace:
            continue
        name = (proc / "comm").read_bytes().strip()
        names = {v.partition(b"=")[0] for v in (proc / "environ").read_bytes().split(b"\0")}
    except (FileNotFoundError, ProcessLookupError):  # Already exited, no live environment.
        continue
    except OSError:
        skipped += 1
        continue
    # Chromium ships a separate distribution key. It is not a Cassia provider.
    flagged += any((k.endswith(b"_API_KEY") and k != b"GOOGLE_API_KEY") or
                   k in (b"ANTHROPIC_AUTH_TOKEN", b"RUNTIME_AUTH_TOKEN", b"CASSIA_SIGNING_KEY")
                   for k in names)
    pi += name == b"pi"
    shell += name == b"bash"
    seen += 1
print(f"desktop scanned={seen} pi={pi} bash={shell} skipped={skipped} flagged={flagged}")
if flagged or skipped or not seen:
    raise SystemExit(1)
PY
