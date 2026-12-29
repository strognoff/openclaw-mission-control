#!/bin/sh
set -eu
export MC_COLLECTOR_CONFIG="$CREDENTIALS_DIRECTORY/collector-config"
exec /opt/menuboard-mc-v2/runtime/node /opt/menuboard-mc-v2/apps/collector/dist/run.js
