# Deployment and operations (Docker)

The world server ships as a production-ready container image:

- multi-stage `Dockerfile` (`node:22-slim`, pnpm 11 for the build, `pnpm build` → `dist/`);
- runtime image contains only Node, compiled `dist/src`, `dist/games`,
  `dist/scripts/restore-backup.js`, `package.json` and production
  `node_modules` (`ws`, `zod`);
- runs as the non-root `node` user (uid/gid `1000`);
- persistent data lives in the `/data` volume (`WORLD_DATA_DIR=/data`);
- WebSocket on `3000`, HTTP ops on `3001`.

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
`WORLDS`, `AUTH_TOKEN`, `ADMIN_TOKEN`, `ACCOUNTS_FILE`. A gitignored `.env`
file is auto-loaded by `src/main.ts` before store construction, so
`SNAPSHOT_COMPRESSION` and the other variables can be set there too.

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

- `SURVIVAL_WORLD_SCALE` (`0.5..4`), `SURVIVAL_MAP_SEED`,
  `SURVIVAL_ISLET_SEED`, `SURVIVAL_ACTIVE_RADIUS` tune the survival world.
- `TICK_RATE`, `VIEW_RADIUS`, `SAVE_INTERVAL_TICKS`, `SNAPSHOT_BACKUPS`,
  `MAX_CONNECTIONS`, `MAX_BUFFERED_BYTES`, `HEARTBEAT_INTERVAL_MS` tune kernel
  runtime behavior.
- `SLOW_TICK_MS`, `SLOW_TICK_COOLDOWN_MS`, `SLOW_TICK_TOP_SYSTEMS` control
  slow-tick warning thresholds/cooldown/top-system count.
- `OFFLINE_CATCHUP` / `OFFLINE_MAX_HOURS` control closed-form evolution applied
  from elapsed wall-clock time after a restore (default 1 / 24 hours).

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
  deployments, and restrict ops traffic to trusted networks.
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
