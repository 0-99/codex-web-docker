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
  mkdir -p /data/{cli,web,auth,workspace,codex-web}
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

socket=/run/codex/app-server.sock
"${run_cli[@]}" rm -f "$socket"
umask 0002
(cd /workspace && exec "${run_cli[@]}" codex app-server --listen "unix://$socket") &
children=($!)
stop_children() {
  trap - TERM INT EXIT
  kill -TERM "${children[@]}" 2>/dev/null || true
  wait "${children[@]}" 2>/dev/null || true
}
trap stop_children EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

if [[ $web_uid != 1000 ]]; then
  # The actual CLI daemon socket is private to UID 1000. Relay only that
  # stream to the shared group, without opening a TCP listener or its home.
  relay=/run/codex-web/app-server.sock
  "${run_cli[@]}" rm -f "$relay"
  "${run_cli[@]}" socat "UNIX-LISTEN:$relay,fork,mode=0660" "UNIX-CONNECT:$socket" &
  children+=($!)
  export CODEX_APP_SERVER_URL="unix://$relay"
  export HOME=/home/codex-web CODEX_HOME=/data/web CODEX_WEB_USER_DATA_DIR=/data/web
fi
"${run_web[@]}" "$@" &
children+=($!)
wait -n "${children[@]}" || exit $?
exit 1
