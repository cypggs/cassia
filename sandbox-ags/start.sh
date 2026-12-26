#!/bin/bash
set -euo pipefail
# 管理进程需要 chown 上传的文件，桌面和 pi 始终以无特权用户运行。
/usr/bin/envd &
exec runuser -u user -- /opt/cassia-desktop/start.sh
