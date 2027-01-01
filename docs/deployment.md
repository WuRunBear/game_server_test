# Deployment and operations (Docker)

The world server ships as a production-ready container image:

- multi-stage `Dockerfile` (`node:22-slim`, pnpm 11 for the build, `pnpm build` → `dist/`);
- runtime image contains only Node, compiled `dist/src`, `dist/games`,
  `dist/scripts/restore-backup.js`, `package.json` and production
  `node_modules` (`ws`, `zod`);
- runs as the non-root `node` user (uid/gid `1000`);
- runs compiled JS (`node dist/src/main.js`) with no `tsx`/TypeScript in the runtime stage; Node 22's built-in `node:sqlite` supports the optional `WORLD_STORE=sqlite` backend;
- persistent data lives in the `/data` volume (`WORLD_DATA_DIR=/data`);
- WebSocket on `3000`, HTTP ops on `3001`;
- a production Compose + TLS reverse-proxy example lives in
  `docker-compose.prod.yml` and `deploy/` (see
  [Production deployment](#production-deployment-compose--tls)).

Local `pnpm` development workflows (`pnpm start`, `pnpm test`, etc.) are
unchanged. Environment variables are documented in the
[README environment table](../README.md#quick-start) and in `src/main.ts`.

## Quick start

### Docker Compose (recommended)

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f world
curl http://127.0.0.1:3001/health
```

Clients connect to `ws://localhost:3000`. `docker compose stop` sends `SIGTERM`
and waits up to `stop_grace_period: 30s` for the final snapshot; `docker compose
down` keeps the `world-data` volume (`down -v` deletes it). Check the resolved
configuration with `docker compose config`.

### `docker build` / `docker run`

```bash
docker build -t persistent-world-server .
docker run -d --name world --restart unless-stopped \
  -p 3000:3000 \
  -p 127.0.0.1:3001:3001 \
  -v world-data:/data \
  persistent-world-server
```

`docker stop -t 30 world` (or Compose's 30s grace period) lets the server close
connections, wait for any in-flight/coalesced snapshot save, and flush its final
snapshot. `docker kill` skips the final save; unsaved progress since the last
auto-save is lost (`SAVE_INTERVAL_TICKS=1200` at 20 Hz = 60 s). Auto-saves run
in the background without blocking the tick loop, are single-flight with
coalesced pending triggers, and expose status via authenticated `/status`
(`saveStatus`) and Prometheus save metrics.

Build args: `NODE_VERSION` (default `22`) and `PNPM_VERSION` (default
`11.22.0`). Behind an HTTP proxy pass
`--build-arg HTTP_PROXY=... --build-arg HTTPS_PROXY=...` (and lowercase
variants) or configure BuildKit/Docker proxy settings.

## Ports and network exposure

| Port | Purpose | Exposure |
|---|---|---|
| `3000/tcp` | WebSocket game protocol v2 (`/` single-world, `/worlds/<id>` multi-world) | Publish as needed (`-p 3000:3000`) |
| `3001/tcp` | Ops HTTP: `/health`, `/worlds`, `/worlds/<id>/health`, `/metrics` (public); `/status`, `/admin/*`, `/admin/accounts*`, `/admin/audit` (Bearer `ADMIN_TOKEN`) | Publish to **host loopback only**: `-p 127.0.0.1:3001:3001` |

The image sets `OPS_HOST=0.0.0.0` because Docker port publishing targets the
container network interface, not container loopback; `docker-compose.yml`
therefore maps the ops port to `127.0.0.1` on the host. The in-container
healthcheck still talks to `127.0.0.1:3001`. If you do not need host access to
ops, omit `-p 127.0.0.1:3001:3001` entirely — health checks keep working inside
the container, and `docker exec` can reach the endpoint. Never publish `3001`
to an untrusted network: admin routes are disabled without `ADMIN_TOKEN` (`503
admin_disabled`), and with a token they grant save/kick/account management.

Host port overrides in Compose (container ports stay `3000`/`3001`):

```bash
PORT=3080 OPS_PORT=3101 docker compose up -d
# host 3080 -> container 3000, host 127.0.0.1:3101 -> container 3001
```

For internet-facing deployments use
[`docker-compose.prod.yml`](#production-deployment-compose--tls): only Caddy's
`80`/`443` are published, the WebSocket port stays on the internal Compose
network, and ops remains on host loopback (`127.0.0.1:3101`/`3102`).

## Production deployment (Compose + TLS)

The production example (`docker-compose.prod.yml`) runs the game server
behind a TLS-terminating reverse proxy (Caddy with automatic HTTPS by
default; an Nginx + certbot alternative is provided) and hardens the world
containers. Only ports `80` and `443` are public; the WebSocket port (`3000`)
is internal to the Compose network and the ops port (`3001`) is published on
host loopback only.

### Files

| File | Purpose |
|---|---|
| `docker-compose.prod.yml` | Production stack: `world-town` (default), `world-survival` (profile `survival`), `caddy` TLS front, named data volumes |
| `deploy/Caddyfile` | Caddy config (automatic HTTPS, WebSocket proxy, security headers, `/worlds/<id>` prefix stripping) |
| `deploy/nginx/persistent-world.conf` | Nginx + certbot alternative config |
| `Dockerfile` | Multi-stage hardened runtime image (OCI labels, compiled entry, `node:sqlite` check) |
| `.dockerignore` | Excludes `.env*`, certs/keys, data, docs, clients, examples; `tests` stay in the build context because `tsc` typechecks them, while runtime copies only `dist/src`, `dist/games`, `dist/scripts/restore-backup.js`, `package.json`, prod `node_modules` |
| `.github/workflows/ci.yml` | Verify job + Docker build/smoke job |
| `.github/workflows/release.yml` | Tag/manual GHCR image build and push |

### Topology

```
internet ── 80/443 ──▶ caddy ──┬─ /                     ─▶ world-town:3000 (default)
                               ├─ /worlds/town          ─▶ world-town:3000 (prefix stripped)
                               └─ /worlds/survival      ─▶ world-survival:3000 (profile survival)

operators ── SSH tunnel / localhost ──▶ 127.0.0.1:3101 (world-town ops)
                                        127.0.0.1:3102 (world-survival ops)
```

- `world-town` sets `GAME=town`, `WORLD_ID=town`, `WORLD_DATA_DIR=/data`,
  `OPS_PORT=3001`, `ACCOUNTS_FILE=/data/accounts.json`,
  `SNAPSHOT_BACKUPS=5`, `SNAPSHOT_COMPRESSION=gzip`, `SLOW_TICK_MS=50`,
  `SLOW_TICK_COOLDOWN_MS=5000`, `SLOW_TICK_TOP_SYSTEMS=5`, `WORLD_STORE=file`
  (override with `WORLD_STORE=sqlite` in `.env`).
- `world-survival` uses the same settings with `GAME=survival`,
  `WORLD_ID=survival-island`, `VIEW_RADIUS=24`, and a separate
  `survival-data` volume. It is behind the `survival` profile so a town-only
  host does not pay for it. To enable the island-town or island-life scenario
  on this survival container in production Compose, add
  `SURVIVAL_SCENARIO=island-town` or `SURVIVAL_SCENARIO=island-life` to the env
  file (`.env` is passed via `env_file`) and also override the pinned
  `VIEW_RADIUS: "24"` (for example with `SURVIVAL_SCENARIO` and `VIEW_RADIUS`
  environment entries or by editing the compose override; scenario defaults
  are 192); use a fresh `WORLD_ID`/volume or clear the old
  `survival-island`/scenario snapshot (see §World tuning). For the basic
  `docker-compose.yml`, add those variables under the service's
  `environment:` mapping (or pass them with `docker run -e`), since that file
  does not use `env_file`.
- Both worlds run with `restart: unless-stopped`, `init: true`,
  `read_only: true` root filesystem, `tmpfs` at `/tmp`, `cap_drop: [ALL]`,
  `no-new-privileges`, image/Compose healthchecks, `stop_grace_period: 30s`,
  JSON-file log rotation (`10m` × 3), and Compose resource limits
  (`cpus: 1.0`, `memory: 512M` per world; raise for larger populations or
  player counts).
- `caddy` publishes `80/tcp`, `443/tcp`, `443/udp` (HTTP/3) only. It stores
  certificates/ACME state in the `caddy-data` and `caddy-config` volumes.

### First-time setup

1. **DNS and firewall.** Point an `A`/`AAAA` record for your domain at the
   host, then allow only SSH plus HTTP/HTTPS inbound. Never open `3000`,
   `3001`, `3101` or `3102` to the internet. Example with `ufw`:

   ```bash
   sudo ufw allow OpenSSH
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   # optional HTTP/3:
   sudo ufw allow 443/udp
   sudo ufw enable
   ```

2. **Create `.env`** in the repository root (gitignored and excluded from the
   Docker build context; restrict permissions with `chmod 600 .env`):

   ```bash
   cat > .env <<'EOF'
   DOMAIN=world.example.com
   ACME_EMAIL=ops@example.com
   ADMIN_TOKEN=replace-with-openssl-rand-base64-32
   # Optional: persistent per-account auth is enabled by default via
   # ACCOUNTS_FILE=/data/accounts.json in docker-compose.prod.yml.
   # Set ACCOUNTS_FILE= (empty) for open guest joins, or use AUTH_TOKEN for a
   # shared join token instead (AUTH_TOKEN is ignored when accounts are enabled).
   # ACCOUNTS_FILE=
   # AUTH_TOKEN=replace-with-shared-join-token

   # Optional persistence/store tuning:
   # WORLD_STORE=sqlite
   # SNAPSHOT_BACKUPS=5
   # SNAPSHOT_COMPRESSION=gzip

   # Optional town LLM brains (passed to the container via the optional
   # env_file: .env block; never hardcode these in compose or the image):
   # TOWN_AI_BASE_URL=https://api.openai.com/v1
   # TOWN_AI_API_KEY=...
   # TOWN_AI_MODEL=gpt-4o-mini
   # TOWN_AI_RESIDENTS=all

   # Optional image selection for upgrades (build locally by default):
   # WORLD_IMAGE=ghcr.io/<owner>/<repo>:v0.1.0
   EOF
   chmod 600 .env
   ```

   `.env` only supplies Compose interpolation (`DOMAIN`, `ACME_EMAIL`,
   `ADMIN_TOKEN`, `WORLD_*` overrides) and acts as the optional `env_file`
   for the world containers (`TOWN_AI_*`, tokens). Explicit `environment`
   entries in `docker-compose.prod.yml` win over `env_file` values. No real
   secret is committed anywhere in the repository.

3. **Start the stack** (builds the image locally unless you set
   `WORLD_IMAGE` to a pulled tag):

   ```bash
   # Town + Caddy (default):
   docker compose -f docker-compose.prod.yml up -d --build

   # Town + survival + Caddy (both worlds):
   docker compose -f docker-compose.prod.yml --profile survival up -d --build
   # ...or add COMPOSE_PROFILES=survival to .env and use the plain command.

   # Survival only (set DEFAULT_UPSTREAM=world-survival:3000 in .env first):
   docker compose -f docker-compose.prod.yml --profile survival up -d --build caddy world-survival
   ```

   Validate the rendered configuration without starting containers:

   ```bash
   DOMAIN=world.example.com ACME_EMAIL=ops@example.com \
     docker compose -f docker-compose.prod.yml --profile survival config -q
   ```

4. **Verify health and TLS** (ops stays on host loopback):

   ```bash
   docker compose -f docker-compose.prod.yml ps
   curl -fsS http://127.0.0.1:3101/health        # world-town
   curl -fsS http://127.0.0.1:3102/health        # world-survival (if started)
   curl -fsS http://127.0.0.1:3101/metrics | grep pws_tick
   docker compose -f docker-compose.prod.yml logs -f --tail=100 caddy world-town

   # WebSocket over TLS (expect HTTP/1.1 101 Switching Protocols):
   curl --http1.1 -i --max-time 5 \
     -H "Connection: Upgrade" -H "Upgrade: websocket" \
     -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Sec-WebSocket-Version: 13" \
     "https://${DOMAIN}/"
   ```

   Do not expect `/health` on `https://DOMAIN/`: the reverse proxy only
   forwards the game WebSocket endpoint, never the ops API.

### Accounts and authentication bootstrap

The production compose defaults to `ACCOUNTS_FILE=/data/accounts.json`
(persisted in the world volume), which enables per-account token auth and
`/admin/accounts*`. Clients must then present `hello.token`. Create the first
account through the loopback ops port; `ADMIN_TOKEN` must be set in `.env`:

```bash
curl -fsS -X POST \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"alice","roles":["player"]}' \
  http://127.0.0.1:3101/admin/accounts
```

The response contains the plaintext account token exactly once; only its
SHA-256 hash is stored in `/data/accounts.json`. Rotate/disable/delete accounts
via `/admin/accounts/<name>/rotate|disable|enable` (DELETE to remove). If
`ACCOUNTS_FILE` is enabled with an empty account list, joins are rejected with
`unauthorized` until an account is created — set `ACCOUNTS_FILE=` in `.env`
(and recreate the container) for open guest joins, or use `AUTH_TOKEN` with
accounts disabled. Never reuse the admin token as a client token.

### TLS reverse proxy

**Caddy (default).** `deploy/Caddyfile` obtains and renews certificates
automatically once DNS points at the host and ports 80/443 are reachable
(Let's Encrypt HTTP-01/TLS-ALPN). Certificates and ACME account state live in
the `caddy-data`/`caddy-config` volumes; keep `caddy-data` in backups or let
Caddy re-issue on a new host (mind rate limits). If DNS or firewall changes
are still in progress, uncomment the `acme_ca` staging line in
`deploy/Caddyfile` to avoid production rate limits, then remove it.

- Route `/` goes to `DEFAULT_UPSTREAM` (`world-town:3000` by default).
- `/worlds/town` and `/worlds/survival` are forwarded by `handle_path`, which
  strips the prefix because each single-world container accepts WebSocket
  upgrades on `/`. If you instead run one backend in multi-world mode
  (`WORLDS=town:town,survival:survival`), proxy `/worlds/*` without stripping
  the prefix.
- `reverse_proxy` handles WebSocket `Connection`/`Upgrade` headers
  automatically; `flush_interval -1` disables response buffering and
  `read_timeout`/`write_timeout` are set to `24h` for long-lived sessions.
  Security headers (`Strict-Transport-Security`, `X-Content-Type-Options`,
  `X-Frame-Options`, `Referrer-Policy`) are set on proxied responses.
- **Ops is never proxied.** Caddy has no route to port `3001`; only the
  loopback port mappings (`127.0.0.1:3101`, `127.0.0.1:3102`) reach ops.
  For remote administration, tunnel over SSH
  (`ssh -L 3101:127.0.0.1:3101 host`) or use a private network/VPN.
- **Optional HTTP Basic auth** can be layered in front of the WebSocket route
  with `basic_auth` in `deploy/Caddyfile` (hash via
  `docker run --rm caddy:2-alpine caddy hash-password`). Prefer the server's
  `ACCOUNTS_FILE`/`AUTH_TOKEN` auth for game clients and bots, which send
  `hello.token` natively; Basic auth must be supported by every client.

**Nginx + certbot (alternative).** `deploy/nginx/persistent-world.conf` is a
drop-in `conf.d` server block for `nginx:1.27-alpine` (or host Nginx):

1. Replace `world.example.com` in the file with your `DOMAIN` and adjust the
   certificate paths if needed.
2. Issue certificates with certbot webroot:
   `certbot certonly --webroot -w /var/www/certbot -d "$DOMAIN" --email "$ACME_EMAIL" --agree-tos`
   (renew with `certbot renew --deploy-hook 'nginx -s reload'`).
3. Mount the file at `/etc/nginx/conf.d/persistent-world.conf`; the upstream
   names `world-town:3000`/`world-survival:3000` assume the Compose network
   (replace with `127.0.0.1:3000` etc. for host Nginx). The config sends
   `Upgrade`/`Connection` with `proxy_http_version 1.1`, disables buffering,
   sets `proxy_read_timeout`/`proxy_send_timeout` to `24h`, forwards
   `Host`/`X-Real-IP`/`X-Forwarded-For`/`X-Forwarded-Proto`, sets the same
   security headers, redirects HTTP to HTTPS, strips `/worlds/<id>` prefixes,
   and never proxies ops. Validate with `nginx -t`.

### Hardening, resources and logs

- **Hardening:** non-root uid/gid `1000`; `read_only: true` root filesystem
  with writable `/data` volume and `tmpfs` `/tmp`; `cap_drop: [ALL]`;
  `no-new-privileges:true`; `init: true` for signal forwarding/zombie reaping;
  `stop_grace_period: 30s` for final snapshot flush. Host bind mounts (if you
  replace named volumes) must be writable by uid/gid `1000`:
  `chown -R 1000:1000 /path/to/data`.
- **Resources:** tune `deploy.resources.limits` in `docker-compose.prod.yml`.
  Memory is the main constraint for larger worlds/populations (town defaults
  to 210 entities on a 128×128 map; survival scale 8 has ~10,180 entities on
  512×512 + 256×256 maps). Verified survival scale-8 measurements (Node 22,
  20 tps, FileWorldStore gzip): startup ~150 ms, initial entity memory ~170 MB
  RSS after create, ~230–240 MB RSS in a dedicated server process with 16
  WebSocket clients and ~360–400 MB when server + 32 clients share one
  process; raw snapshot ~1.47 MB, gzip container ~147 KB, full save ~50–60 ms
  (serialize ~6–11 ms, rest async gzip/fsync). The default 512 MB Compose limit
  is tight for scale 8 with 32+ clients; raise it to 1 GB (or lower
  `SURVIVAL_WORLD_SCALE`/client count) for production scale-8 deployments.
  CPU matters for high tick rates; steady state is ~5–9 ms/tick p50 at scale 8
  but concurrent joins/map payload serialization and auto-save bursts can spike
  one tick to 50–90 ms. SQLite commits block the event loop briefly, so keep
  headroom if `WORLD_STORE=sqlite`.
- **Log rotation:** Compose config uses the `json-file` driver with
  `max-size: 10m`, `max-file: 3`; logs are structured JSON lines
  (`ts`, `level`, `scope`, `message`, plus fields) on stdout/stderr and can be
  followed with `docker compose -f docker-compose.prod.yml logs -f world-town`.
  Secrets and tokens are never logged; audit events use scope `audit`.

### Observability and healthchecks

- **Healthchecks:** the image `HEALTHCHECK` (and the Compose override every
  `15s`, `start_period: 10s`) probes `http://127.0.0.1:$OPS_PORT/health` and
  falls back to a TCP check on `$PORT` when `OPS_PORT=-1|0`. Check status with
  `docker compose -f docker-compose.prod.yml ps` or
  `docker inspect --format '{{.State.Health.Status}}' <container>`.
- **Public (via loopback ops port only):** `GET /health` (liveness/world
  summary), `GET /metrics` (Prometheus: `pws_tick`, `pws_tick_ms`,
  `pws_tick_ema_ms`, `pws_tick_max_ms`, `pws_ticks_total`,
  `pws_slow_ticks_total`, `pws_slow_tick_threshold_ms`, `pws_system_*`,
  `pws_save_*`), `GET /worlds`.
- **Admin (Bearer `ADMIN_TOKEN`):** `GET /status` (system timings, `saveStatus`),
  `POST /admin/save`, `POST /admin/save-all`, `POST /admin/kick`,
  `/admin/accounts*`, `GET /admin/audit`. Admin routes are `503 admin_disabled`
  without `ADMIN_TOKEN`.
- **Slow ticks:** configure via `SLOW_TICK_MS` (default `50`),
  `SLOW_TICK_COOLDOWN_MS` (`5000`), `SLOW_TICK_TOP_SYSTEMS` (`5`); slow-tick
  warnings include the slowest systems. Scrape `/metrics` with your Prometheus
  instance over an SSH tunnel/private network, never by exposing ops publicly.

### Backups, restore and upgrades

Production Compose uses fixed project name `persistent-world-prod`, so named
volumes are `persistent-world-prod_town-data`,
`persistent-world-prod_survival-data` (when used), plus
`persistent-world-prod_caddy-data`/`_caddy-config`. The world volume contains
snapshots (`<worldId>.json` or `worlds.sqlite`), rotated backups
(`SNAPSHOT_BACKUPS`), `accounts.json` and optional trace files.

```bash
# Logical backup (stop the world first for the cleanest snapshot/SQLite WAL):
docker compose -f docker-compose.prod.yml stop world-town
mkdir -p backups
docker run --rm \
  -v persistent-world-prod_town-data:/data \
  -v "$PWD/backups":/backup \
  alpine:3.20 tar czf /backup/town-data-$(date +%Y%m%d-%H%M%S).tar.gz -C /data .
docker compose -f docker-compose.prod.yml start world-town

# Restore (keep the container stopped):
docker compose -f docker-compose.prod.yml stop world-town
docker run --rm \
  -v persistent-world-prod_town-data:/data \
  -v "$PWD/backups":/backup \
  alpine:3.20 sh -c 'find /data -mindepth 1 -delete && tar xzf /backup/<archive>.tar.gz -C /data && chown -R 1000:1000 /data'
docker compose -f docker-compose.prod.yml start world-town

# Built-in previous-snapshot recovery (dry-run first; --apply offline):
docker compose -f docker-compose.prod.yml exec world-town \
  node dist/scripts/restore-backup.js --backend file --data-dir /data --world town --steps 1
docker compose -f docker-compose.prod.yml stop world-town
docker compose -f docker-compose.prod.yml run --rm --no-deps world-town \
  node dist/scripts/restore-backup.js --backend file --data-dir /data --world town --steps 1 --apply
docker compose -f docker-compose.prod.yml start world-town
# For WORLD_STORE=sqlite use --backend sqlite --data-dir /data instead.
```

Upgrade checklist:

1. Take a backup (above) and note the currently deployed image tag/digest.
2. Pull or build the new image (`docker compose -f docker-compose.prod.yml pull`
   for a GHCR tag, or `up -d --build`); `docker compose -f docker-compose.prod.yml up -d`
   recreates containers and sends `SIGTERM` with the 30s grace period, flushing
   a final snapshot.
3. Snapshot format is versioned (`version: 2`, container format
   `persistent-world-snapshot-container` v1) and older snapshots are migrated
   sequentially on load; newer/unknown versions, corrupt containers or
   validation errors fail fast and never silently reset the world.
   `SNAPSHOT_COMPRESSION=gzip` is the default; `none` is for debugging only.
   A failed upgrade leaves the pre-upgrade snapshot/volume intact — roll back
   the image tag and, if a migration had run, restore the backup.
4. Check `health`, `/status` (`saveStatus`, `resumedTick` in startup logs) and
   metrics after the restart. Offline catch-up (`OFFLINE_CATCHUP=1`,
   `OFFLINE_MAX_HOURS=24`) applies elapsed time on restore.

### CI and release (GHCR)

- `.github/workflows/ci.yml`: `verify` runs typecheck/tests/build/SDK check;
  `docker` builds the image with Buildx + GHA cache, then starts a hardened
  container (`GAME=town`, `WORLD_STORE=sqlite`, `ADMIN_TOKEN`) and smoke-tests
  `/health`, `/metrics`, a WebSocket `hello`→`welcome` handshake, `/admin/save`,
  the SQLite file under `/data`, and graceful `shutdown complete` on SIGTERM.
- `.github/workflows/release.yml`: triggers on version tags `v*` and manual
  `workflow_dispatch` (input `platforms`: `linux/amd64` default, or
  `linux/amd64,linux/arm64`). Uses `docker/login-action` with `GITHUB_TOKEN`
  (`packages: write`), `docker/metadata-action` (semver tags for `vX.Y.Z`,
  `latest` for stable version tags, `sha-*`, branch tag on manual dispatch),
  and `docker/build-push-action` pushing to
  `ghcr.io/${{ github.repository }}` with GHA layer cache. No extra repository
  secrets are required; `GITHUB_TOKEN` is provided by GitHub Actions. Pull a
  released image with `docker pull ghcr.io/<owner>/<repo>:v<version>` (make
  the GHCR package public or `docker login ghcr.io` for private packages) and
  set `WORLD_IMAGE` in `.env`. A local run cannot verify GHCR push; validate
  workflows with `python3 -c "import yaml; yaml.safe_load(open('.github/workflows/release.yml'))"` and inspect the Actions run after pushing a tag.

### Troubleshooting (production)

| Symptom | Likely cause / fix |
|---|---|
| Caddy logs ACME errors / no certificate | DNS not pointing at host, port 80/443 blocked by firewall/cloud security group, or rate limit. Fix DNS/firewall; use the `acme_ca` staging line while testing. |
| `502`/`503` from Caddy | Upstream container not running or unhealthy. Start the right profile (`--profile survival` for `world-survival`) or check `DEFAULT_UPSTREAM`/`TOWN_UPSTREAM`/`SURVIVAL_UPSTREAM`. |
| WebSocket 401/unauthorized after startup | `ACCOUNTS_FILE` default is enabled with no accounts. Bootstrap an account with `ADMIN_TOKEN` (see above) or set `ACCOUNTS_FILE=` in `.env` and recreate. |
| `admin_disabled` (503) on `/admin/*` | `ADMIN_TOKEN` is empty in `.env`/environment; set it and `docker compose -f docker-compose.prod.yml up -d`. |
| Ops port unreachable from workstation | Expected: it is bound to `127.0.0.1:3101`/`3102` on the server. Use SSH tunnel or run curl on the host; never publish `3001` publicly. |
| Container exits with `EACCES`/read-only errors | Keep `/data` as a writable volume, keep the `/tmp` tmpfs, and ensure host bind mounts are owned by uid/gid `1000`. |
| Healthcheck stays `unhealthy` | Check logs; verify `OPS_HOST=0.0.0.0`, `OPS_PORT` not set to `-1`/`0` (or rely on TCP fallback), and allow `start_period` on slow hosts. |
| SQLite `database is locked`/WAL restore issues | Stop the world container before copying/restoring the volume; raise memory/disk headroom; or use the file backend when event-loop latency matters. |
| Container OOM-killed / slow ticks | Raise `deploy.resources.limits.memory`/`cpus`, lower `TOWN_*_COUNT` or `TICK_RATE`, inspect `/metrics` `pws_slow_ticks_total` and `/status` timings. |
| Port 80/443 already in use | Stop the conflicting host service (e.g. another web server) or change Caddy port mappings and put an external LB in front. |

### Local production verification (tested)

The following checks were run locally (Docker 29.9.2, Compose v5.6.1) on
the working tree:

```bash
docker build --progress=plain -t pws:test .            # cold build 84s, exit 0
docker image inspect pws:test --format '{{.Size}}'     # 232509757 bytes (~233 MB)
docker compose config -q                               # default compose OK
DOMAIN=world.example.com ACME_EMAIL=ops@example.com \
  docker compose -f docker-compose.prod.yml --profile survival config -q  # OK
# Caddyfile validation and live TLS/WebSocket proxy test (localhost internal CA):
docker run --rm -e DOMAIN=world.example.com -e ACME_EMAIL=ops@example.com \
  -e DEFAULT_UPSTREAM=world-town:3000 -e TOWN_UPSTREAM=world-town:3000 \
  -e SURVIVAL_UPSTREAM=world-survival:3000 \
  -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" \
  caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile
# nginx -t with dummy certs + hosts for upstream names: syntax ok
# Hardened container smoke (read-only rootfs, cap_drop ALL, tmpfs /tmp, sqlite):
#   /health -> {"ok":true,"status":"ok","worldId":"town-smoke","gameId":"town",...}
#   WS hello -> welcome (protocol 2), /admin/save -> {"ok":true,"persisted":true,...}
#   /data/worlds.sqlite created, SIGTERM logs "shutdown complete"
# Caddy TLS smoke: HTTPS / -> 101 Switching Protocols; /worlds/town -> 101;
#   HTTP :80 -> 308 redirect to HTTPS; security headers present.
python3 -c "import yaml; [yaml.safe_load(open(f)) for f in ['.github/workflows/ci.yml','.github/workflows/release.yml']]"
```

Not verified locally: real Let's Encrypt issuance (requires public DNS/ports)
and GHCR image push (requires GitHub Actions/GITHUB_TOKEN).

## Environment configuration

Image defaults:

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `production` | |
| `WORLD_DATA_DIR` | `/data` | Snapshot directory and default SQLite directory |
| `PORT` | `3000` | WebSocket listen port |
| `OPS_PORT` | `3001` | `-1` disables ops, `0` picks ephemeral port |
| `OPS_HOST` | `0.0.0.0` | Container-scoped bind; see port exposure above |
| `SNAPSHOT_COMPRESSION` | `gzip` | Snapshot container payload compression: `gzip` or `none`; invalid values fail startup/store construction |

`docker-compose.yml` also sets `GAME=survival`, `WORLD_ID=survival-island`,
`WORLD_STORE=file`, `TICK_RATE=20`, `VIEW_RADIUS=24`, `SAVE_INTERVAL_TICKS=1200`,
`SNAPSHOT_BACKUPS=2`, `OFFLINE_CATCHUP=1`, `OFFLINE_MAX_HOURS=24` and
`SNAPSHOT_COMPRESSION=gzip` (the last defaults to `gzip` when unset/empty).
Optional variables are listed as comments in `docker-compose.yml`:
`TRACE_RECORD_PATH`, `TRACE_SAMPLE_EVERY`, `SURVIVAL_WORLD_SCALE`,
`SURVIVAL_MAP_SEED`, `SURVIVAL_ISLET_SEED`, `SURVIVAL_ACTIVE_RADIUS`,
`SURVIVAL_LOD_SECTOR`, `SURVIVAL_LOD_RADIUS`, `SURVIVAL_LOD_LINGER_TICKS`,
`WORLDS`, `AUTH_TOKEN`, `ADMIN_TOKEN`, `ACCOUNTS_FILE`. The scenario variables
(`SURVIVAL_SCENARIO`, `SURVIVAL_TOWN_SEED`, `SURVIVAL_TOWN_MAP_SIZE`,
`SURVIVAL_TOWN_NPC_COUNT`, `SURVIVAL_LIFE_SEED`, `SURVIVAL_LIFE_MAP_SIZE`,
`SURVIVAL_LIFE_NPC_COUNT`) are not pre-listed in `docker-compose.yml`; add them
under `environment:` (or pass with `docker run -e`) as described in §World
tuning. A gitignored `.env` file is
auto-loaded by `src/main.ts` before store construction when present in the
container, so `SNAPSHOT_COMPRESSION` and the other variables can be set there
too (the production Compose file passes `.env` via `env_file`).

Example with `docker run` environment flags:

```bash
docker run -d --name world --restart unless-stopped \
  -p 3000:3000 -p 127.0.0.1:3001:3001 -v world-data:/data \
  -e ADMIN_TOKEN="$ADMIN_TOKEN" \
  -e SNAPSHOT_BACKUPS=5 \
  -e SAVE_INTERVAL_TICKS=600 \
  persistent-world-server
```

Never commit real tokens to the repository or compose file. Pass them through
shell environment variables, a gitignored `.env` file (already ignored by
`.gitignore` and `.dockerignore`), `--env-file`, or your orchestrator's secret
store. Compose interpolation can read them once the relevant lines are
uncommented:

```yaml
# in docker-compose.yml
# ADMIN_TOKEN: "${ADMIN_TOKEN}"
# AUTH_TOKEN: "${AUTH_TOKEN}"
# ACCOUNTS_FILE: /data/accounts.json
```

## Data persistence and backups

**Single writer per world:** startup acquires `<WORLD_DATA_DIR>/<worldId>.lock`
and rejects a second live server configured with the same `WORLD_DATA_DIR`
and `WORLD_ID` (file or SQLite backend, including duplicate world ids across
sharded workers). Stop the old process/container before starting a
replacement; remove a leftover `.lock` file manually only after confirming no
writer is running.

Everything the server persists is under `/data` (named volume `world-data` in
Compose, or a host bind mount):

- **Snapshot container and compression**: stored snapshots are versioned JSON
  containers (`format: "persistent-world-snapshot-container"`, container
  `version: 1`) carrying compression, snapshot format/version, world/game id and
  payload. The default `gzip` compression (async `node:zlib`, base64-wrapped)
  shrinks validation snapshots to roughly 15% of raw JSON; set
  `SNAPSHOT_COMPRESSION=none` only for debugging/inspection (larger files).
  Legacy uncompressed raw snapshot JSON from older versions is auto-detected,
  migrated and validated on load. Corrupt/truncated gzip, container metadata
  mismatches, unknown/newer snapshot versions and schema-invalid data fail fast
  with a clear error; they are never replaced with an empty world.
- **File backend (default, `WORLD_STORE=file`)**: `/data/<worldId>.json` (e.g.
  `survival-island.json`, now the compressed JSON container) plus rotated
  previous snapshots `/data/<worldId>.json.bak.1` … `.bak.N`
  (`N = SNAPSHOT_BACKUPS`, default 2; `0` disables backups). Writes serialize per
  store: temp file in the same directory + fsync + directory sync, stage the
  old primary, atomic rename new primary into place, then rotate backups and
  sync. A crash leaves either the old or new complete primary, never a partial
  one. Crash leftovers (`.worldId.tmp.<pid>.<seq>`, `.worldId.bak.tmp...`,
  legacy `.worldId.<pid>.<seq>.tmp`, where `worldId` is the actual world id) are ignored and best-effort cleaned on
  subsequent load/save. A failure before rename leaves the prior primary/backups
  untouched; a rotation failure after the swap leaves the new valid primary and
  rejects so the save can be retried. Loading a corrupt primary fails fast and
  never silently falls back to a backup.
- **SQLite backend (`WORLD_STORE=sqlite`)**: `/data/worlds.sqlite` (plus WAL/SHM
  files), storing the same compressed container text in `world_snapshots` and
  history rows in `world_snapshot_history` (controlled by `SNAPSHOT_BACKUPS`;
  override with `WORLD_DB_PATH`). WAL + `synchronous=FULL`; saves run in one
  transaction after async validation/gzip. `node:sqlite` is synchronous during
  its commit and briefly blocks the event loop; file snapshots are fully async.
- **Versioned migrations**: snapshot `version` is bumped on structural changes
  and migrated sequentially on load (`v1 -> v2` canonicalizes legacy ordering)
  before validation/restore. Unknown/newer versions or migration failures reject
  loudly; there are no legacy gameplay fallbacks. See `docs/design.md`.
- **Accounts** (when `ACCOUNTS_FILE=/data/accounts.json`): SHA-256 token hashes
  and account metadata.
- **Live trace** (optional, `TRACE_RECORD_PATH=/data/live.jsonl` or a directory
  in multi-world mode): JSONL evolution trace.

Auto-saves run every `SAVE_INTERVAL_TICKS` in the background without blocking
simulation ticks; saves are single-flight and triggers during a write coalesce
into at most one pending follow-up (full snapshots, not per-entity incremental
deltas). Graceful stop waits for in-flight/pending saves and always flushes a
final snapshot. Save failures are logged and do not crash the tick loop; inspect
save state via `GET /status` (`saveStatus`: `lastSaveTick`,
`lastSaveDurationMs`, `inFlight`, `pending`, `saves`, `failedSaves`,
`lastError`) or `/metrics`. Use `POST /admin/save` (requires `ADMIN_TOKEN`) to
force one at any time.

### Back up the volume

```bash
mkdir -p backups
# For `docker run` the volume is named `world-data`. Compose prefixes the
# project name (find it with `docker volume ls`, e.g. game_server_test_world-data).
docker run --rm \
  -v world-data:/data \
  -v "$PWD/backups":/backup \
  alpine:3.20 \
  tar czf /backup/world-data-$(date +%Y%m%d-%H%M%S).tar.gz -C /data .
```

For the cleanest snapshot (especially SQLite/WAL), `docker compose stop world`
before copying and `docker compose start world` afterwards.

### Restore the volume

```bash
docker compose stop world
docker run --rm \
  -v world-data:/data \
  -v "$PWD/backups":/backup \
  alpine:3.20 \
  sh -c 'find /data -mindepth 1 -delete && tar xzf /backup/<archive>.tar.gz -C /data && chown -R 1000:1000 /data'
docker compose start world
```

`chown -R 1000:1000 /data` keeps the volume writable by the non-root `node`
user in the image.

### Recover a previous snapshot (built-in tool)

The image includes the compiled backup restore CLI at
`dist/scripts/restore-backup.js` (same options as
`scripts/restore-backup.ts`; dry-run by default, `--apply` writes the restored
backup as the new primary, and the previous primary is retained per backup
depth). It reads compressed containers and legacy raw snapshots, validates and
migrates the chosen snapshot, and writes a current compressed container. Stop
the server before using `--apply` so its shutdown save cannot overwrite the
restored primary.

```bash
# Dry-run (read-only; safe while running) - inspect the most recent backup
docker compose exec world node dist/scripts/restore-backup.js \
  --backend file --data-dir /data --world survival-island --steps 1

# Apply offline: stop the server, run a one-off container on the same volume
docker compose stop world
docker compose run --rm --no-deps world node dist/scripts/restore-backup.js \
  --backend file --data-dir /data --world survival-island --steps 1 --apply
docker compose start world
```

Without Compose use
`docker run --rm -v world-data:/data persistent-world-server node dist/scripts/restore-backup.js ...`.
For SQLite use `--backend sqlite --data-dir /data` (add `--db /data/<file>`
when `WORLD_DB_PATH` differs). `--steps 1` is the most recent previous backup
(`.bak.1`); `--expect-game survival-island` optionally validates the game id.
Node prints an `ExperimentalWarning` for `node:sqlite` on module import; it is
harmless for the file backend.

## Health, metrics and ops endpoints

The image defines a `HEALTHCHECK` every 30s (`--timeout=3s --start-period=10s
--retries=3`) that calls `fetch("http://127.0.0.1:$OPS_PORT/health")` with
Node's built-in `fetch`. It reads `OPS_PORT` at runtime, so overriding the ops
port inside the container still works. When `OPS_PORT=-1` (ops disabled) or
`0` (ephemeral), it falls back to a TCP connect check on `127.0.0.1:$PORT`.

```bash
docker inspect --format '{{.State.Health.Status}}' world   # starting -> healthy
docker compose ps                                          # shows health status

curl http://127.0.0.1:3001/health                          # public liveness/world summary
curl http://127.0.0.1:3001/metrics                         # Prometheus text (pws_tick, pws_tick_ms, pws_save_*, pws_system_*, ...)
curl http://127.0.0.1:3001/worlds                          # world list (one entry in single-world mode)
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/status   # includes systemTimings/tickTiming/saveStatus
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/audit?limit=50
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/save
```

Admin routes (`/status`, `/admin/save`, `/admin/save-all`, `/admin/kick`,
`/admin/accounts*`, `/admin/audit`) return `503 admin_disabled` unless
`ADMIN_TOKEN` is set and `401` for a missing/wrong bearer token. In multi-world
mode, per-world routes are `/worlds/<id>/health`, `/worlds/<id>/status`,
`/worlds/<id>/admin/save`, `/worlds/<id>/admin/kick`; `/admin/audit` remains a
global ops route. `/metrics` exposes per-system tick timings
(`pws_system_last_ms`, `pws_system_ema_ms`, `pws_system_max_ms`,
`pws_system_total_ms`) and total tick/slow-tick counters (`pws_tick_ms`,
`pws_tick_ema_ms`, `pws_tick_max_ms`, `pws_ticks_total`, `pws_slow_ticks_total`,
`pws_slow_ticks_suppressed_total`, `pws_slow_tick_threshold_ms`). If
`OPS_PORT=-1` is set, there is no HTTP health endpoint; rely on the TCP
fallback healthcheck and container logs.

Slow-tick warnings are controlled by `SLOW_TICK_MS` (default `50`),
`SLOW_TICK_COOLDOWN_MS` (default `5000`), and `SLOW_TICK_TOP_SYSTEMS` (default
`5`); invalid values fail startup. Audit entries are also emitted to the
structured log with scope `audit`; recent entries are bounded in memory and
available at `GET /admin/audit`.

## Live trace and observer dashboard

The optional live evolution trace is survival-only and written under the
`/data` volume:

- single-world: `TRACE_RECORD_PATH=/data/live.jsonl` (exact file path);
- multi-world (`WORLDS` set): `TRACE_RECORD_PATH=/data/traces` (directory
  receiving `<worldId>.jsonl` per survival world);
- `TRACE_SAMPLE_EVERY` (default `120` ticks = 6s at 20 Hz).

With `SURVIVAL_SCENARIO=island-town` or `SURVIVAL_SCENARIO=island-life` on
the survival container the live trace uses the same survival JSONL schema with
`meta.gameId` `"survival-island-town"` / `"survival-island-life"` and the
128×128 `希望岛` map; the observer renders both via survival mode (island-town
settlement kinds, island-life `villager`/`shelter`/campfires/`storehouse`/
`workshop`/`crop`/animals; legacy `ecology` samples stay at initial values in
island-life; island-life `LifeSettlements`/stages incl. facility/storage
fields, `LifeStorage` stock, `LifeTasks` tasks/goals and
`settlement`/`stage`/`leisure`/`plant`/`harvest`/`task` events are not
traced).

The file is truncated on server start and a final sample is written on graceful
shutdown. To view it with the host observer dashboard (`pnpm serve:observer`,
which serves the repository root), either mount a host directory under the repo
so the observer can read it and live-follow:

```bash
mkdir -p tmp/docker-data && chown 1000:1000 tmp/docker-data   # node uid/gid in container
docker run -d --name world -p 3000:3000 -p 127.0.0.1:3001:3001 \
  -v "$PWD/tmp/docker-data:/data" \
  -e TRACE_RECORD_PATH=/data/live.jsonl \
  persistent-world-server

pnpm serve:observer
# open http://127.0.0.1:5174/clients/observer/index.html?trace=/tmp/docker-data/live.jsonl&follow=1
```

Or copy the file out of the named volume and open it without live follow:

```bash
docker cp world:/data/live.jsonl ./tmp/live.jsonl
# open http://127.0.0.1:5174/clients/observer/index.html?trace=/tmp/live.jsonl
```

Trace paths must stay inside the observer server's served root (the
repository root by default); see [`docs/evolution-trace.md`](evolution-trace.md).

## Multi-world, auth and tuning

### Multi-world hosting

```bash
docker run -d --name world --restart unless-stopped \
  -p 3000:3000 -p 127.0.0.1:3001:3001 -v world-data:/data \
  -e WORLDS="alpha:survival,beta:demo" \
  persistent-world-server
```

Or uncomment `WORLDS: "alpha:survival,beta:demo"` in `docker-compose.yml`
(`GAME`/`WORLD_ID` are ignored in multi-world mode). Routes:
`ws://host:3000/worlds/alpha`, `ws://host:3000/worlds/beta`; `/` routes the
first world. Snapshots are `/data/alpha.json` and `/data/beta.json`; ops exposes
`/worlds`, `/worlds/<id>/health`, `/metrics` with per-world labels, and
`/admin/save-all`.

### Multi-process sharding

`scripts/serve-shards.ts` runs a supervisor process with N worker processes,
each hosting a disjoint subset of `WORLDS`, behind one public WebSocket
gateway (`ShardRouter`). It is game-agnostic and reuses the same
`src/main.ts` worker entrypoint (including auth, stores, trace, ops, and
transfer env vars). Run it directly:

```bash
WORLDS="alpha:survival,beta:survival,gamma:demo" \
SHARD_COUNT=2 SHARD_PORTS=3101,3102 SHARD_OPS_PORT_BASE=3201 \
PORT=3000 HOST=0.0.0.0 WORLD_DATA_DIR=/data \
ADMIN_TOKEN="$ADMIN_TOKEN" \
pnpm exec tsx scripts/serve-shards.ts
# clients: ws://host:3000/worlds/alpha | /worlds/beta | /worlds/gamma | / (default = alpha)
curl -fsS http://127.0.0.1:3000/health   # routing map + worker pids/state/restarts
```

`WORLDS` entries are partitioned round-robin in listed order (with 3 worlds and
`SHARD_COUNT=2`, `shard-0` hosts entries 0 and 2, `shard-1` hosts entry 1; the
first `WORLDS` entry is the default `/` world). Workers are spawned with
`node --import tsx src/main.ts` (single process per worker, no tsx CLI wrapper)
and get a disjoint `WORLDS` subset plus overrides below. The public router only
starts after every worker is healthy (worker ops `/health` verifies all expected
worlds when ops ports are enabled, otherwise a TCP probe of the worker port).
Supervisor/worker logs are structured JSON with `shardId`.

| Variable | Default | Meaning |
|---|---|---|
| `WORLDS` | required | Comma list `<worldId>:<game>`; partitioned across shards. |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Public shard gateway (`ShardRouter`) bind. |
| `SHARD_COUNT` | `1` | Number of worker processes (`1..WORLDS.count`). Inferred from `SHARD_PORTS` if omitted. |
| `SHARD_PORTS` | — | Comma list of exact internal worker WebSocket ports (`1..65535`, unique). Cannot be combined with `SHARD_BASE_PORT`. |
| `SHARD_BASE_PORT` | `3100` | Base internal worker port when `SHARD_PORTS` is unset; worker `i` uses `base+i`. |
| `SHARD_OPS_PORT_BASE` | disabled (`OPS_PORT=-1`) | Optional base loopback worker ops port (`base+i`); enables worker `/health`, per-shard ops/admin, and **cross-shard transfer handoff**. |
| `SHARD_HOST` | `127.0.0.1` | Internal worker WebSocket bind host. |
| `WORLD_DATA_DIR` | `data/worlds` | Shared data directory by default. |
| `SHARD_DATA_MODE` | `shared` | `shared` (same `WORLD_DATA_DIR`) or `per-shard` (each worker gets `WORLD_DATA_DIR/shard-<i>` and its own `WORLD_DB_PATH`). |
| `SHARD_TRANSFER_SECRET` | generated if ops enabled | Shared internal bearer secret for `/internal/transfers/*` on worker ops. Passed to workers with a generated per-world `SHARD_TRANSFER_ENDPOINTS` map; never logged. |
| `SHARD_READY_TIMEOUT_MS` | `30000` | Max wait for all workers healthy before startup fails. |
| `SHARD_SHUTDOWN_GRACE_MS` | `30000` | Grace period for worker SIGTERM/final saves before SIGKILL. |
| `SHARD_RESTART_INITIAL_MS` / `SHARD_RESTART_MAX_DELAY_MS` | `200` / `5000` | Exponential restart backoff bounds for unexpected worker exit. |
| `SHARD_MAX_RESTARTS` | `5` | Max consecutive restarts before marking a shard `failed` (consecutive count resets after `SHARD_RESTART_RESET_MS`). |
| `SHARD_RESTART_RESET_MS` | `10000` | Stable-ready time before resetting consecutive restart failures. |
| `TRANSFER_TICKET_TTL_TICKS` | `1200` | Inherited by workers; destination-world tick lifetime of transfer tickets. |
| `SHARD_WORKER_COMMAND` / `SHARD_WORKER_ARGS` | — | Test/override hook: executable and JSON array or whitespace-separated args to spawn per worker instead of the default entrypoint. |

`ADMIN_TOKEN`, `AUTH_TOKEN`, `ACCOUNTS_FILE`, `WORLD_STORE`, `WORLD_DB_PATH`
(shared mode), `SNAPSHOT_*`, `TICK_RATE`, `TRACE_RECORD_PATH`, town AI env vars
and other runtime settings are inherited by workers. Each worker's ops port
listens on `127.0.0.1` (`OPS_HOST` is forced to loopback); use per-shard ops
ports for admin access (`/worlds/<id>/admin/transfer`, `/admin/audit`, etc.).
The public router returns `GET /health` (registry/routes/connection counts plus
`supervisor.shards` with pids/states/restarts); other HTTP paths return 404
JSON. Unknown worlds fail the upgrade with HTTP 404 `{error:"unknown_world"}`;
an unreachable worker returns HTTP 502 `{error:"upstream_unavailable"}`.
Close codes/frames are proxied unchanged. `SIGINT`/`SIGTERM` to the supervisor
closes the public router, sends `SIGTERM` to workers for final saves, then
SIGKILLs stragglers.

**Caveats and failure semantics**

- **Data stores.** `shared` mode is safe for `FileWorldStore` (one
  `<worldId>.json` per world, disjoint per worker). Sharing one SQLite database
  file across multiple worker processes is not supported/safe for concurrent
  writers; use `SHARD_DATA_MODE=per-shard` (each shard gets its own
  `WORLD_DATA_DIR/shard-<i>` and `WORLD_DB_PATH`) with `WORLD_STORE=sqlite`.
  Backups/restore and per-shard ops APIs remain per worker.
- **Transfer scope.** Cross-world transfers move one participant's owned entity
  plus its persisted components (`persist !== false`) to a world with the same
  game id and compatible component definitions; no `gameState`, other entities,
  or cross-game conversion. Destination existing entity/session for the
  participant → `destination_conflict` (no merge). Transfers are materialized
  in the destination before reconnect; stale/expired tickets reject with
  `transfer_expired` but the destination entity is retained. In-flight tickets
  are in-memory and lost on worker restart (entities persist via snapshots).
  Cross-shard migration requires `SHARD_OPS_PORT_BASE` (or an equivalent
  external `SHARD_TRANSFER_ENDPOINTS` + `SHARD_TRANSFER_SECRET` topology);
  same-shard transfers work without it. Authenticated destinations still
  require normal `hello.token`/account auth plus the matching ticket.
- **Supervision limits.** World→shard routing is static: no dynamic sharding or
  live migration of whole worlds; restarting a worker drops its WebSocket
  clients (clients reconnect through the still-running public router once the
  worker is ready) and resets in-memory transfer tickets. A shard that exceeds
  `SHARD_MAX_RESTARTS` stays `failed` until the supervisor is restarted.
  `SHARD_WORKER_COMMAND` wrappers that spawn grandchild processes are not
  process-group tracked; the default single-process worker command is
  recommended. `ACCOUNTS_FILE` is loaded per worker at startup; account
  mutations made through one shard's ops port are not live-propagated to
  sibling workers until they restart (shared `AUTH_TOKEN` is checked per
  request on every worker).

### Authentication and accounts

```bash
# Shared join token: clients must send hello.token
docker run ... -e AUTH_TOKEN="$AUTH_TOKEN" persistent-world-server

# Persistent per-account tokens (takes precedence over AUTH_TOKEN)
docker run ... -e ADMIN_TOKEN="$ADMIN_TOKEN" -e ACCOUNTS_FILE=/data/accounts.json persistent-world-server
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"alice","roles":["player"]}' http://127.0.0.1:3001/admin/accounts
```

Account tokens are returned once on create/rotate (only SHA-256 hashes are
persisted in `/data/accounts.json`) and are used by clients as `hello.token`;
`participantKey` becomes the account name. Tokens are never logged.

### World tuning

- `SURVIVAL_WORLD_SCALE` (`0.5..8`), `SURVIVAL_MAP_SEED`,
  `SURVIVAL_ISLET_SEED`, `SURVIVAL_ACTIVE_RADIUS`,
  `SURVIVAL_LOD_SECTOR`, `SURVIVAL_LOD_RADIUS`, `SURVIVAL_LOD_LINGER_TICKS`
  tune the survival world and wildlife sector LOD (scale 8 ≈ 10.2k entities,
  512×512 + 256×256 maps).
- `SURVIVAL_SCENARIO=island-town` enables the survival island-town scenario
  (default unset keeps default survival; invalid values fail startup).
  `SURVIVAL_TOWN_SEED` (non-negative safe integer, default `0x70a175`),
  `SURVIVAL_TOWN_MAP_SIZE` (`64..192`, default `128`) and
  `SURVIVAL_TOWN_NPC_COUNT` (`2..400`, default `300`) tune it; all are read at
  module load and validated whenever set. The scenario main map uses
  `SURVIVAL_TOWN_SEED`/`SURVIVAL_TOWN_MAP_SIZE` and ignores `SURVIVAL_MAP_SEED`,
  while `SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED` still control the islet
  and portal scale/seed. The scenario uses game id `survival-island-town`
  (default `survival-island`) and its own snapshot `gameState`
  (`{scenario, seed, mapSize, npcCount, worldScale, isletSeed, isletWidth,
  isletHeight}`); a snapshot saved under a different seed/map size/NPC
  count/world scale/islet config fails restore (`Island town snapshot config
  mismatch`), and existing default-survival snapshots do not match the scenario
  game id. Restored worlds are deterministic relative to each other but
  continuation may differ slightly from an uninterrupted run (transient
  runtime state resets). Use a
  fresh `WORLD_ID`/data directory when switching; in a plain `pnpm start` /
  `docker run` without `WORLD_ID`, the world id defaults to the scenario game
  id `survival-island-town`, while Compose files pin `WORLD_ID=survival-island`
  (override it together with a fresh volume if you want a new world id).
- `SURVIVAL_SCENARIO=island-life` enables the survival island-life vertical
  slice (mutually exclusive with `island-town`; default unset keeps default
  survival; invalid values fail startup). `SURVIVAL_LIFE_SEED` (non-negative
  safe integer, default `0x1f1fe` = `127486`), `SURVIVAL_LIFE_MAP_SIZE`
  (`64..192`, default `128`) and `SURVIVAL_LIFE_NPC_COUNT` (`2..200`, default
  `50`) tune it; all are read at module load and validated whenever set (even
  when the scenario is disabled). The scenario main map uses
  `SURVIVAL_LIFE_SEED`/`SURVIVAL_LIFE_MAP_SIZE` and ignores `SURVIVAL_MAP_SEED`,
  while `SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED` still control the islet
  and portal scale/seed. The island uses the planned generator
  (`island-plan.ts`, `ISLAND_LIFE_LAYOUT_VERSION=2`): four zoned village sites
  with `TILE_PATH` lanes/lots, connecting trails, highland/forest regions and
  a freshwater lake/stream; old snapshots without the matching `layoutVersion`
  are rejected on restore. It uses game id `survival-island-life` and its own
  snapshot `gameState` (`{scenario, layoutVersion, seed, mapSize, npcCount,
  worldScale, isletSeed, isletWidth, isletHeight}`); mismatched layout version
  or config fails restore
  (`Island life snapshot config mismatch`), and restore strictly validates
  `LifeSettlements` (finite/nonnegative ints incl. `storehouses`,
  `storageCapacity`, `storageFood`, `storageWood`, `storageStone`, `workshops`,
  `crops`; unique `settlement-<N>` ids; `litCampfires <= campfires`; storehouse
  storage invariants/total ≤ capacity; `nextId` above max suffix; finite x/y),
  every `LifeStorage` entity (must be on a storehouse, positive capacity,
  exact stock keys/counts, total ≤ capacity, unknown keys rejected; every
  storehouse must carry one; LifeStorage on non-storehouse rejected), every
  `LifeAgent` membership/stage, every `LifeCreature` (required on every
  rabbit/boar/wolf: plain object, species enum, energy/water 0..100, sex m/f,
  non-negative safe integer ageTicks/cooldownUntilTick, non-empty `herdId`) and
  `LifeTasks` (required; missing state throws,
  task ids/unique/settlement/kind/progress<target/target≥1/one active task per
  settlement+kind/unique non-null assignee/assignee null or nonempty
  string/ticks/nextId>max; goals cover every settlement once with matching
  stage and derived-consistent targetStage/maintain, unique requirement keys +
  finite nonneg current/target + boolean met + counts; assignee existence not
  required; saved tasks/goals kept until next 30-tick cadence; stale cooldown
  entries pruned each cadence); restore reconciles world-derived settlement
  aggregates (campfires/lit/shelters/shelterCapacity/storehouses/storage*/
  workshops/crops/foodUnits) from actual entities/agents/storage/crops via
  deterministic four-kind cluster + nearest persisted ownership (clusters
  spanning multiple persisted settlements partition structures by nearest old
  center so pending-merge snapshots merge normally; stale/tampered aggregates
  overwritten; stable id/x/y/stage/members/stableTicks/
  foundedTick/stageSinceTick/tools kept; runtime needs/tools/food recomputed;
  cross-settlement ownership isolated; center fallback skips only when all
  four structure counts sum to 0 so facility-only settlements keep ids);
  existing default/island-town snapshots do not match the life game id.
  Offline freezes islanders/animals/ecology/NPC inventory spoil/resource
  recovery, `LifeSettlements`/stages, `LifeStorage` stock, `LifeTasks`
  tasks/goals and planting/harvesting actions while base clock/crops/campfires/
  player spoil/progression advance (standard `Crop` growth still advances NPC
  plots — caveat); cumulative counters persisted in `LifeEcology.stats` and
  persisted settlement membership/stages/storage/tasks/goals survive restore/
  offline (ownership/aggregates/metrics are reconciled from actual world
  entities/agents/storage/crops; transient `settlementRegressTicks`/facility
  reservations/task cooldowns reset on restore). The scenario adds **36
  components** (9 scenario incl. replicated `LifeSettlements` cadence 10,
  `LifeAgent.settlementId/stage`, replicated/persisted `LifeStorage` cadence 8
  and replicated/persisted `LifeTasks` cadence 10) and a stage/settlement +
  **village facilities/shared economy/farming** + **settlement task board &
  stage long-term goals** slice (`LifeTasks` world singleton `{tasks, goals,
  nextId}` with `LifeTask={id:"task-N",settlementId,kind,progress,target,
  assigneeId,createdTick,updatedTick,expiresTick}` and `LifeSettlementGoal=
  {settlementId,stage,targetStage,maintain,requirements,metCount,totalCount,
  updatedTick}`; next-stage checklist or town maintain "维持城镇"; pure
  `computeLifeSettlementGoal`/capacity 2→1/6→2/9+→3, task labels/cooldowns
  600/600/1800/2400/900 and TTLs 2400/2400/1200/600/1200; 30-tick cadence
  `updateLifeSettlements`→`updateLifeTasks`→`persistLifeStats` recomputing
  goals/task board; generation for non-survival settlements with living
  members only, up to capacity, one active per kind, priority build_storehouse→
  build_workshop→craft_tool→harvest_crops→stockpile_food (berry source
  required), cooldown-gated; silent orphan drop, deadline/stage expiry events,
  build completion on cadence; deterministic one-task-per-member assignment
  score (hash/diligence/berries/safe, tie lower id), no assignment event;
  assigned safe-only guided utility 28+diligence*6 to build/`task_food`/
  `task_harvest`/`task_tool`; GOAP 33 actions/15 goals (+ gather_task_berries,
  deposit_task_food, harvest_task_crop; goals task_food/task_harvest/
  task_tool); progress hooks own-settlement food deposit/harvest/craft;
  `task` life-event (`phase created|completed|expired` + taskId/taskKind/title/
  progress/target); persisted counters tasksCreated/tasksCompleted/
  tasksExpired/tasksCompletedByKind; `getIslandLifeStats().tasks` and lab
  `tasks`; client `#life-task-panel` shows goals/active tasks; offline freezes
  tasks/goals with no events) and survival→camp→village→town
  thresholds/gating/leisure/events; camp+ one storehouse per settlement with
  60-unit capacity and deposit/withdraw/eat-from-storage actions reserving
  personal food1/wood2/stone2 and never spoiling stored stock; village/town
  one workshop (6 wood + 3 stone, work 100; own-settlement tool craft 30→20
  ticks) and berry crops target `max(1,ceil(members/6))` harvested for +2
  berries keeping/resetting plots; strict own-settlement facility/crop
  ownership (neighbor facilities/crops/storehouses never counted or usable;
  multiple own storehouses nearest-first; crops strictly nearest center within
  20, ties unowned; superseded facility builds replan without `actionFailures`
  increment; workshop vs farm utility split via deterministic per-agent
  `workPreference` + zero-crop urgency; camp regression on members<1 only);
  structures = campfires+shelters+storehouses+workshops; stage thresholds add
  minStorehouses/minWorkshops; regression checks facility loss; every
  structure cluster creates a settlement; old-id match by runtime structure
  overlap then center fallback MATCH_RADIUS=16; merge keeps min id and emits
  `merged` with `absorbedId`; membership nearest JOIN=26 or existing within
  STAY_RADIUS=38 else unaffiliated; zero-structure old settlements regress
  through hysteresis and dissolve only at survival with zero structures via
  `dissolved` event + `settlementDissolved`; village/town require
  `litCampfires >= 1`; regression checks lit<1 for village/town, facility loss,
  and structures<=0 for settled stages; events plant/harvest/build
  buildingKind). Default planned-map + herd lab: 50/50 survivors, 0 deaths, this probe run
  0.686/0.747/0.707/0.689 ms/tick for 2/5/10/20d, 4 settlements at every probe
  (2d 4 village, 50/0 members/unaffiliated, 4 storehouses/0 workshops, storage
  total 4, 6 crops (3 ready), 0 leisure, 0 refuels, 15/15 lit fires, 13
  shelters, 657 entities, tasks active/created/completed/expired 10/18/8/0,
  animals 109/35/8 in 12 herds; 5d 3 village+1 town, 50/0, 4/3
  storehouses/workshops, deposits 16/withdrawals 24/eat 0, storage total 13
  (food 1/wood 11/stone 1), crops live 13/ready 13 (plant 13/harvest 20), 16
  leisure, 47 refuels, 9/15 lit fires, 16 shelters, 683 entities, transitions
  4/0/11/2/0, tasks 5/33/13/15, animals 105/52/8 in 11 herds; 10d 1 camp+1
  village+2 towns, 50/0, 4/3, deposits 74/withdrawals 46/eat 62, storage total
  16 (food 2/wood 8/stone 6), crops live 13/ready 10 (plant 13/harvest 51),
  293 leisure, 143 refuels, 10/15 lit fires, 16 shelters, 656 entities,
  transitions 4/0/13/4/0, tasks 1/49/29/19, animals 84/46/8 in 9 herds; 20d 2
  village+2 towns, 48/2, 4/4, deposits 164/withdrawals 65/eat 166, storage
  total 13 (food 1/wood 0/stone 12), crops live 14/ready 4 (plant 14/harvest
  122), 796 leisure, 301 refuels, 8/15 lit fires, 16 shelters, 648 entities,
  50/50 survivors, 0 NPC deaths, transitions 4/0/16/6/0, tasks 2/86/61/23
  (completedByKind build_storehouse 4/build_workshop 4/stockpile_food 24/
  harvest_crops 22/craft_tool 7), animals 102/18/8 in 6 herds); all day-20
  settlements non-survival with storehouse/workshop/crops ≥1 (`settlement-1`/
  `settlement-2` village, `settlement-3`/`settlement-4` town); stone recovered
  0/73/157/176. Storage food is 0/0/1/3 because stored food is consumed; facility thresholds + Storage food is 0/0/1/3 because stored food is consumed; facility thresholds +
  preference tuning produce all three settled stages by day 5; stage thresholds
  are slice tuning
  for the low-pop/simple-structure vertical slice, not full town content. Use a
  fresh `WORLD_ID`/data directory when switching; in plain `pnpm start` /
  `docker run` without `WORLD_ID`, the world id defaults to the game id
  `survival-island-life`, while Compose files pin `WORLD_ID=survival-island`
  (override together with a fresh volume). See
  [`docs/island-life.md`](island-life.md).
- Default survival `VIEW_RADIUS` is `24`, but the island-town and island-life
  scenarios default to `192`. With 300 villagers at radius 192, join state is
  large (~180 KB) and an active client can see ~0.4–0.6 MB/s peak while the
  town is busy; the default island-life world (50 islanders + animals/360
  resources + facilities/crops/tasks at radius 192, ~648–683 entities across
  2–20 days after the facilities/tasks/herd slices) measured comparable join
  state/steady-state per active client in legacy full-upsert captures (~189 KB
  initial / ~0.45 MB/s before the latest entity additions; `LifeStorage` adds a
  small cadence-8 component per storehouse and `LifeTasks` a small cadence-10
  world singleton for tasks/goals; re-measure if bandwidth-critical). For
  remote/production clients lower `VIEW_RADIUS` (the replicated `Settlement`
  HUD totals stay authoritative under AOI; island-life settlement HUD totals
  come from the replicated `LifeSettlements` world singleton, storehouse hover
  stock from replicated `LifeStorage`, while need/animal aggregates cover
  visible entities only) or
  budget the bandwidth (local demo is fine).
  `docker-compose.yml` / `docker-compose.prod.yml` pin `VIEW_RADIUS=24` for
  `world-survival`, and the basic Compose file does not pass arbitrary `.env`
  keys into the container; set `VIEW_RADIUS=192` (or another value) and the
  scenario env explicitly (`environment:` entries or `docker run -e`, or
  `.env` + override in production Compose). See
  [`docs/island-town.md`](island-town.md) and
  [`docs/island-life.md`](island-life.md).
- `TICK_RATE`, `VIEW_RADIUS`, `SAVE_INTERVAL_TICKS`, `SNAPSHOT_BACKUPS`,
  `MAX_CONNECTIONS`, `MAX_BUFFERED_BYTES`, `HEARTBEAT_INTERVAL_MS` tune kernel
  runtime behavior.
- `SLOW_TICK_MS`, `SLOW_TICK_COOLDOWN_MS`, `SLOW_TICK_TOP_SYSTEMS` control
  slow-tick warning thresholds/cooldown/top-system count.
- `OFFLINE_CATCHUP` / `OFFLINE_MAX_HOURS` control closed-form evolution applied
  from elapsed wall-clock time after a restore (default 1 / 24 hours).

### Scale verification and soak/chaos drill

Before/after deployments or config changes, run the repo harness against the
candidate build (requires the checkout, not the production image):

```bash
pnpm exec tsx scripts/soak-test.ts --scale 8 --clients 32 --seconds 10 --json
pnpm exec tsx scripts/soak-test.ts --mode soak --entities 10000 --clients 32 \
  --seconds 10 --churn --save-every-ms 2000 --json
pnpm exec tsx scripts/soak-test.ts --mode chaos --scale 8 --clients 16 \
  --seconds 6 --json
```

Measured reference results and invariants are documented in
[`docs/design.md`](design.md#simulation-lod-large-scale-worlds-and-soakchaos-testing);
for production, watch `pws_tick_ms`, `pws_slow_ticks_total`, `saveStatus`
(`lastSaveDurationMs`, `failedSaves`), RSS memory and disk write latency as the
world grows. For scale-8 worlds with many concurrent clients, consider raising
`SLOW_TICK_MS` above 50 only for alerting noise—keep `SAVE_INTERVAL_TICKS` and
`SNAPSHOT_BACKUPS` aligned with your RPO and disk budget (each gzip snapshot is
~140–150 KB at ~10k survival entities).

### Graceful shutdown

`src/main.ts` handles `SIGINT`/`SIGTERM`: it stops accepting clients, closes
the ops server and gateways, calls `host.stop()` (which awaits in-flight saves
and flushes a final snapshot), finishes the trace, and closes the store.
`STOPSIGNAL SIGTERM` is set in the image; Compose sets `stop_grace_period: 30s`
(verified shutdown takes well under a second for a default world). On restart
the server logs `resumedTick` and, when `OFFLINE_CATCHUP=1`, applies elapsed
offline ticks before listening; persisted participant entities rebind when a
client reconnects with the same `participantKey`.

## Security notes

- **Non-root runtime**: container runs as `node` (uid/gid `1000`); `/data` is
  owned by `node`. Host bind mounts must be writable by uid `1000` (e.g.
  `chown 1000:1000 tmp/docker-data`).
- **Minimal runtime**: production dependencies only (`ws`, `zod`); source,
  tests and dev tooling are not copied into the runtime stage.
- **Ops exposure**: Compose binds ops to `127.0.0.1` on the host. Inside the
  container `OPS_HOST=0.0.0.0` is required for Docker port publishing and the
  healthcheck; keep the published binding on loopback (or omit it) and never
  expose `3001` publicly without a reverse proxy and auth. Admin endpoints are
  disabled without `ADMIN_TOKEN`.
- **Secrets**: never commit `AUTH_TOKEN`, `ADMIN_TOKEN`, account tokens or
  `ACCOUNTS_FILE` contents. `.env` is ignored by git and by the Docker build;
  tokens are never logged. Prefer environment injection or secrets management.
- **TLS**: the server speaks plain WebSocket/HTTP; terminate TLS at a reverse
  proxy (Nginx/Caddy/Traefik) in front of port `3000` for internet-facing
  deployments, and restrict ops traffic to trusted networks. Ready-to-use
  configs are in `deploy/Caddyfile` and
  `deploy/nginx/persistent-world.conf` (see
  [Production deployment](#production-deployment-compose--tls)).
- **Persistence safety**: corrupt, truncated-gzip, mismatched or unknown/newer
  snapshot versions fail fast instead of being overwritten; backups rotate after
  the atomic swap with leftovers cleaned automatically; use the backup restore
  tool for recovery. Persistence is full-snapshot (no incremental deltas), so
  save interval/cost scales with world state size.
  Keep volume backups protected (they contain full world state and account
  hashes).

## Verification checklist

```bash
docker compose config
docker build -t persistent-world-server:test .
docker run -d --name world-test \
  -p 3146:3000 -p 127.0.0.1:3147:3001 \
  -v world-data-test:/data -e ADMIN_TOKEN=test-admin \
  persistent-world-server:test
docker inspect --format '{{.State.Health.Status}}' world-test   # healthy (first probe within ~30s)
curl -fsS http://127.0.0.1:3147/health
curl -fsS http://127.0.0.1:3147/metrics | grep pws_tick
pnpm exec tsx scripts/autopilot.ts --url ws://127.0.0.1:3146 --duration 2 --quiet \
  --participant-key docker-smoke                           # exit 0, commands ok
curl -fsS -X POST -H "Authorization: Bearer test-admin" \
  http://127.0.0.1:3147/admin/save                         # persisted snapshot in /data
docker stop world-test                                     # logs "shutdown complete"
docker start world-test                                    # logs "resumedTick"; /health tick resumes
curl -fsS -H "Authorization: Bearer test-admin" http://127.0.0.1:3147/status
docker rm -f world-test && docker volume rm world-data-test
```

## Hot runtime configuration, bandwidth and binary protocol

- **Hot reload (no restart)**: allowlisted runtime keys `SLOW_TICK_MS`, `SLOW_TICK_COOLDOWN_MS`, `SLOW_TICK_TOP_SYSTEMS`, `VIEW_RADIUS`, `MAX_COMMANDS_PER_TICK`, `MAX_MESSAGES_PER_TICK` can be changed via `POST /admin/config/reload` (admin bearer; optional partial JSON body or `{"fromEnv":true}`) or by sending `SIGHUP` to a `pnpm start` process (re-reads allowlisted keys from `.env`, existing env wins). Invalid values are rejected atomically (HTTP 400 / logged warning) and keep the previous config; reloads are audit-logged as `admin.config.reload`. Ports, tick rate, auth/accounts, persistence and shard/transfer settings still require a restart.
- **Bandwidth**: `GET /status` reports per-session/aggregate `bandwidth` (`bytesSent`, `frames`, `stateFrames`) and `/metrics` exports `pws_traffic_*`; `pnpm bench:bandwidth` compares JSON vs binary state frame sizes/latency on synthetic and survival worlds. Clients can opt into binary frames with `hello.encoding = "binary"` (TS SDK `encoding` option); JSON remains the default. In Docker, signals can be sent with `docker kill -s HUP <container>`; ops endpoints remain loopback-only as before.
