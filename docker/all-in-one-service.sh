#!/usr/bin/env bash
# Each supervisor runs as its service user. The two pipes arrive on stdin
# and stdout across exec. Restore container logging before starting services.
set -euo pipefail
exec 3<&0 4>&1 </dev/null >&5 5>&-
side=$1
shift
children=()
head -c 1 <&3 4>&- >/dev/null &
peer=$!
stop_children() {
  trap - TERM INT EXIT
  # Web requests shutdown first and waits for CLI cleanup before PID 1
  # exits. The CLI acknowledges by closing its writer after its children exit.
  if [[ $side == web ]]; then
    # tini also inherited the writer, so signal normal shutdown explicitly.
    (printf x >&4) 2>/dev/null || true
    exec 4>&-
  fi
  if (( ${#children[@]} )); then
    kill -TERM "${children[@]}" 2>/dev/null || true
    wait "${children[@]}" 2>/dev/null || true
  fi
  if [[ $side == cli ]]; then
    exec 4>&-
    kill "$peer" 2>/dev/null || true
  fi
  wait "$peer" 2>/dev/null || true
}
trap stop_children EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

if [[ $side == cli ]]; then
  cd /workspace
  socket=/run/codex/app-server.sock
  rm -f "$socket"
  codex app-server --listen "unix://$socket" 3<&- 4>&- &
  children+=($!)
  if [[ ${CODEX_WEB_SHARED_UID:-0} != 1 ]]; then
    # Expose only the daemon stream to the Web group, without a TCP port.
    relay=/run/codex-web/app-server.sock
    rm -f "$relay"
    socat "UNIX-LISTEN:$relay,fork,mode=0660" "UNIX-CONNECT:$socket" 3<&- 4>&- &
    children+=($!)
  fi
else
  "$@" 3<&- 4>&- &
  children+=($!)
fi
# Any unexpected exit invalidates the combined service. Let Docker apply
# its restart policy instead of leaving a partially working container.
wait -n "$peer" "${children[@]}" || exit $?
exit 1
