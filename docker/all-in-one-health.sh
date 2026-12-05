#!/bin/sh
set -eu
# Docker starts probes as the configured container user, independently of
# PID 1. Drop that identity immediately before inspecting the CLI socket.
if [ "$(id -u)" = 0 ]; then
  exec su-exec node "$0"
fi
test -S /run/codex/app-server.sock
exec node -e "fetch(new URL(process.env.CODEX_WEB_BASE_PATH||'/', 'http://127.0.0.1:8214'),{headers:{Accept:'text/html'}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
