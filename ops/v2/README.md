# Mission Control V2 — deployment boundaries

This release replaces the old dashboard integration with a deterministic,
read-only collector. It does not install skills/plugins or change OpenClaw
services, jobs, configuration, prompts, or sessions on any monitored host.

- Four literal pinned Tailscale hosts, a single fixed Python program on SSH
  stdin, one bounded poll approximately per minute per host. No agent/model
  invocation. Credentials live only in dedicated systemd credential directories.
- The same poll also reads the host's own session usage counters for the
  token/cost panel. It is the same bounded read-only program on the same
  connection: no extra SSH connection, no extra schedule, no extra
  credential, no write path. Measured cost ≈2.7 ms of SQL and ≈50 ms of
  wall clock per host per poll. See `docs/token-cost.md`.
- Dashboard: 127.0.0.1:8791, existing HTTPS /agents prefix; private API:
  127.0.0.1:8794 (NOT legacy public-route upstream 8788); health: 8793.
- Dedicated DynamicUser services and immutable root-owned /opt/menuboard-mc-v2.
  No writable bot source is executed by these services. Credential source files
  under /etc/menuboard-mc-v2/credentials must be root:root 0400, directory 0700.
  Only the collector receives the four SSH credentials. Never commit them.
  Install root-owned ssh_known_hosts (0644) and ssh_askpass.sh (0755) at
  /etc/menuboard-mc-v2, with exactly the four previously verified
  ed25519 host keys. No keyscan trust-on-first-use or secret copying to user home.
- Supply collector-config JSON with exact four hosts fields `id`, `name`,
  `address`, `port`, `user`, `hostKeyFingerprint`, `credentialId` (ssh-rod,
  ssh-quinn, ssh-nova, ssh-jarvis). Mode 0400, no password values. Generated
  drop-in for collector IPAddressAllow must include ONLY those four exact
  /32 addresses and loopback; validate systemd enforcement before production.
- Use verified release binary at runtime/node (Node 24.24.0 or later patched
  24.x). Build separately from legacy bot/website checkout. Copy the Next
  standalone static assets and public directory into standalone app path.
- Bootstrap new SQLite only, never run prisma db push against an existing
  production DB. Existing old API stays masked; do not use its DB or port.
- Start private services first, check ready, exact four snapshots and credential
  isolation from the normal bot account. Confirm API and health private.
  No route changes until all those checks and actual loopback owner sign-in,
  wrong-token/forged-cookie, GET-only proxy and SSE checks pass.
- Back up exact existing Nginx marketing and API config, change only /agents
  and /agents/ upstream from 8789 to 8791. Legacy /v1/agents public route
  must not expose V2 directly (new API uses 8794 and leave legacy backend off).
  Validate nginx -t before reload, and recheck other site routes.
- If any check fails, restore exact prior Nginx configuration, validate/reload,
  stop only the three V2 services; do not restart or alter any bot. Keep
  V2 private data for diagnosis. Never send owner token into shared output.

The database, real credentials, host configuration and build output are
deployment-only state and do not belong in GitHub.
