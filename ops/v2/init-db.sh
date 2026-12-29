#!/bin/sh
set -eu
db=/var/lib/menuboard-mc-v2-api/mission-control.db
[ "${MC_DATABASE_URL:-}" = "file:$db" ] || exit 1
[ -e "$db" ] && exit 0
tmp="$db.initial"
[ ! -e "$tmp" ] || exit 1
MC_DATABASE_URL="file:$tmp" /opt/menuboard-mc-v2/runtime/node /opt/menuboard-mc-v2/node_modules/prisma/build/index.js db push --schema /opt/menuboard-mc-v2/apps/api/prisma/schema.prisma --skip-generate
[ -s "$tmp" ] || exit 1
mv -T "$tmp" "$db"
