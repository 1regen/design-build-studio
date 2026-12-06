#!/bin/sh
set -eu
export STUDIO_DOWNLOAD_URL="$(node -p "require('/app/release.json').download")"
if [ "$(id -u)" = 0 ]; then
  install -d -m 700 -o node -g node "$STUDIO_HOSTED_DATA"
  exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node /app/hosted/server.mjs "$@"
fi
exec node /app/hosted/server.mjs "$@"
