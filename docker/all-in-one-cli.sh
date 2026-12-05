#!/bin/sh
# docker exec inherits the initializer UID. Keep the documented interactive
# commands on the CLI account and its persisted home.
set -eu
program=/usr/local/bin/${0##*/}
if [ "$(id -u)" = 0 ]; then
  exec su-exec node "$program" "$@"
fi
exec "$program" "$@"
