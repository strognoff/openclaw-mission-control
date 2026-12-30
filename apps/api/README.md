# Mission Control API

REST + SSE API for the OpenClaw Mission Control dashboard. Fastify + Prisma + SQLite.

> **Current architecture: Mission Control V2.** The API stores read-only
> **snapshots** pushed by the collector and serves them to the
> owner-authenticated dashboard. It binds to `127.0.0.1:8794` and is not
> exposed publicly — the dashboard reaches it over loopback through its own
> server-side proxy. See the [repository README](../../README.md) for the
> full architecture and [`ops/v2/README.md`](../../ops/v2/README.md) for the
> deployment contract.
>
> The **agent-facing event-ingest endpoints** further down this page are
> **legacy V1** endpoints. They are not used by V2 — no agent calls them,
> and the dashboard's proxy refuses to forward to them.

## Quickstart (local dev)

```bash
cd apps/api
cp .env.example .env
# Generate a real admin key:
node -e "console.log('MC_ADMIN_KEY=' + require('crypto').randomBytes(32).toString('hex'))" >> .env

npm install
npm run build           # generates Prisma client + compiles TS
npx tsx prisma/seed.ts  # creates dev.db
npm run dev             # tsx watch on src/server.ts
```

## Production

```bash
NODE_ENV=production npm run build
node dist/server.js
```

Behind nginx, add a vhost snippet that proxies `/v1/agents/events/stream`
with `proxy_buffering off` (otherwise SSE dies). See `ops/nginx/`.

## Endpoints

### V2 — snapshot API (current)

| Method | Path | Auth | Purpose |
|--------|-----------------------------------|-------------|---------|
| `GET`  | `/health`                         | none        | Liveness probe. |
| `POST` | `/v1/agents/snapshots`            | admin       | Ingest a snapshot batch. What the collector calls. |
| `GET`  | `/v1/agents/snapshots`            | admin       | Recent snapshots. |
| `GET`  | `/v1/agents/:id/snapshots`        | admin       | One agent's snapshot history. |
| `GET`  | `/v1/agents`                      | admin       | Agent list. |
| `GET`  | `/v1/agents/:id`                  | admin       | Agent + recent events + recent runs. |
| `GET`  | `/v1/agents/:id/events?cursor=…`  | admin       | Cursor-paginated events. |
| `GET`  | `/v1/agents/:id/runs?cursor=…`    | admin       | Cursor-paginated runs. |
| `GET`  | `/v1/agents/events/recent?limit=` | admin       | Most recent N events across all agents. |
| `GET`  | `/v1/agents/events/stream`        | admin       | SSE feed. Proxied to the browser by the dashboard — the browser never holds the admin key. |

`admin` means the `MC_ADMIN_KEY` bearer token. Ingested snapshots are
validated against [`src/snapshot-schema.ts`](src/snapshot-schema.ts),
which rejects a cost in any currency other than USD or with a basis other
than `runtime-estimated`.

### Legacy V1 — event ingest (deprecated, unused by V2)

Briefly:

| Method | Path                              | Auth        | Purpose |
|--------|-----------------------------------|-------------|---------|
| POST   | `/v1/agents/register`             | (carries key) | Bootstrap an agent. 201 + token metadata. |
| POST   | `/v1/agents/events`               | agent       | Bulk ingest events. 202 + ids. |
| POST   | `/v1/agents/heartbeat`            | agent       | Heartbeat; bumps lastHeartbeat. |
| POST   | `/v1/agents/admin/keys`           | admin       | Mint an agent API key. Plaintext returned ONCE. |
| DELETE | `/v1/agents/admin/keys/:id`       | admin       | Revoke a key. |
| GET    | `/v1/agents/admin/keys`           | admin       | List keys (no hashes). |

## Env

See `.env.example`. Required: `MC_ADMIN_KEY`. Everything else has a sane
default.

## Retention

In-process scheduler with a file lock so multiple API processes don't all
run it. Override via `MC_RETENTION_DAYS` (default 30) and
`MC_RETENTION_INTERVAL_MS` (default 1 hour). Runs are never deleted.