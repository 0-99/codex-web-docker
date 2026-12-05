#!/usr/bin/env bash
set -euo pipefail
case "${CODEX_WEB_SHARED_UID:-0}" in
  0) web_uid=1001 ;;
  1) web_uid=1000 ;;
  *) echo "CODEX_WEB_SHARED_UID must be 0 or 1" >&2; exit 2 ;;
esac
helpers=/opt/codex-web/docker
run_cli=()
run_web=()
if [[ $(id -u) == 0 ]]; then
  node "$helpers/all-in-one-init.mjs"
  run_cli=(su-exec node)
  run_web=(su-exec "$web_uid:1000")
elif [[ $web_uid == 1000 && $(id -u) == 1000 ]]; then
  for dir in /data/{cli,web,auth,workspace,codex-web}; do
    if ! mkdir -p "$dir" || [[ ! -w $dir || ! -x $dir ]]; then
      echo "UID 1000 needs write and search access to $dir. Prepare the volume before starting without root." >&2
      exit 1
    fi
  done
else
  echo "Split users require the image initializer. For a shared UID read the README before enabling CODEX_WEB_SHARED_UID=1." >&2
  exit 1
fi

if [[ $web_uid != 1000 ]]; then
  "${run_cli[@]}" node "$helpers/check-auth-paths.mjs"
  migration="$helpers/workspace-permissions.mjs"
  version=$("${run_web[@]}" node "$migration" version)
  if [[ $version == 0 ]]; then
    "${run_cli[@]}" node "$migration" share
    "${run_web[@]}" node "$migration" complete
  fi
fi

# Docker starts this script as PID 1. Replace it with unprivileged tini
# after launching the CLI side. No privileged parent survives initialization.
# Two anonymous pipes let each UID stop its own children on peer shutdown.
# Save stdout for CLI logs because the coprocess uses stdout for its pipe.
umask 0002
supervisor="$helpers/all-in-one-service.sh"
exec 5>&1
coproc CLI { exec "${run_cli[@]}" bash "$supervisor" cli; }

if [[ $web_uid != 1000 ]]; then
  export CODEX_APP_SERVER_URL=unix:///run/codex-web/app-server.sock
  export HOME=/home/codex-web CODEX_HOME=/data/web CODEX_WEB_USER_DATA_DIR=/data/web
fi
exec "${run_web[@]}" /sbin/tini -- bash "$supervisor" web "$@" <&"${CLI[0]}" >&"${CLI[1]}"
