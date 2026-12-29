#!/bin/sh
set -eu
MC_ADMIN_KEY="$(cat "$CREDENTIALS_DIRECTORY/api-key")"; export MC_ADMIN_KEY
exec /opt/menuboard-mc-v2/runtime/node /opt/menuboard-mc-v2/apps/api/dist/server.js
