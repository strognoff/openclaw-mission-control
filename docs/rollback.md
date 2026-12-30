# Rollback — Mission Control deployment (LEGACY V1 — PUSH ARCHITECTURE)

> **This procedure describes the legacy V1 deployment** — the OpenClaw
> plugin pushing events to a public `/v1/agents` API. That architecture is
> deprecated and is not the one running today.
>
> The current rollback procedure — for the V2 pull collector, the private
> snapshot API and the owner-authenticated dashboard — is in the
> [repository README](../README.md#rollback). The deployment boundaries
> it depends on are in [`ops/v2/README.md`](../ops/v2/README.md).
>
> What follows is kept **for historical reference only**.

Every step below is independent and reversible on its own. Roll back in
reverse order of deployment. Nothing here requires a rebuild.

Before any rollback, capture what is currently live:

```bash
systemctl status menuboard-mission-control-api menuboard-mission-control-web mc-collector
sudo cp /etc/nginx/sites-available/menuboard-scraper /root/mc-scraper.vhost.bak
sudo cp /etc/nginx/sites-available/menuboard-marketing /root/mc-marketing.vhost.bak
```

## 1. Stop the collector (stops all telemetry push)

```bash
sudo systemctl disable --now mc-collector
```

This is the fastest way to halt telemetry. The collector only reads the
host and POSTs snapshots, so stopping it leaves the API and dashboard
untouched and serving whatever was last pushed.

## 2. Revert nginx to the pre-collector state

```bash
sudo cp /root/mc-scraper.vhost.bak /etc/nginx/sites-available/menuboard-scraper
sudo cp /root/mc-marketing.vhost.bak /etc/nginx/sites-available/menuboard-marketing
sudo nginx -t && sudo systemctl reload nginx
```

This restores public reachability of `/v1/agents`. Only do this if the
Tailscale-only restriction itself is what needs undoing — it exists
because the read routes were reachable from the public internet.

## 3. Stop the API and dashboard services

```bash
sudo systemctl disable --now menuboard-mission-control-web menuboard-mission-control-api
```

The `https://menuboard.online/agents` page will then 502 until the
services are started again. The existing menu/scraper vhosts are
unaffected — they are separate hosts.

## 4. Roll back the code

```bash
cd /opt/menuboard/mission-control
git fetch origin && git checkout <previous-good-sha>
npm install --omit=dev
cd apps/api && npx prisma generate && npx tsc -p tsconfig.json
cd ../dashboard && npx next build
sudo systemctl restart menuboard-mission-control-api menuboard-mission-control-web
```

## 5. Data

Agent snapshots live in the API's SQLite database
(`apps/api/prisma/dev.db` in dev). The retention timer prunes rows on a
schedule, so the table is self-limiting. To discard everything:

```bash
sudo systemctl stop menuboard-mission-control-api
sqlite3 /opt/menuboard/mission-control/apps/api/prisma/dev.db \
  'DELETE FROM snapshots;'
sudo systemctl start menuboard-mission-control-api
```

## 6. Verify the rollback

```bash
systemctl is-active menuboard-mission-control-api menuboard-mission-control-web
curl -s -o /dev/null -w '%{http_code}\n' https://menuboard.online/agents/
sudo nginx -t
```

## What rollback does NOT undo

- The admin key in `/etc/menuboard-mission-control.env`. Rotate it
  separately if the key may have leaked:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
  and restart the API.
- A bot's agent key inside that bot's own OpenClaw config. Remove it
  there and restart that gateway.
- The `menuboard-scraper` and `menuboard-marketing` vhosts themselves.
  They predate Mission Control and are never touched by its rollback.
