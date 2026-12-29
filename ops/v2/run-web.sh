#!/bin/sh
set -eu
MC_ADMIN_KEY="$(cat "$CREDENTIALS_DIRECTORY/api-key")"; export MC_ADMIN_KEY
MC_OWNER_TOKEN="$(cat "$CREDENTIALS_DIRECTORY/owner-token")"; export MC_OWNER_TOKEN
exec /opt/menuboard-mc-v2/runtime/node /opt/menuboard-mc-v2/apps/dashboard/.next/standalone/apps/dashboard/server.js
