# Design: persistent world server kernel

## Goal

Build a **client-independent, continuously running, saveable/restorable virtual
world server** that multiple participants can join at the same time.

The kernel is headless. Clients are external (e.g. a Godot game) and speak the
versioned wire protocol in `docs/protocol.md`. Game logic is **code-first
TypeScript**: no JSON content DSL, no visual editor metadata, no rendering.

## Boundary: kernel vs game

**Kernel (`src/core`, `src/protocol`, `src/server`, `src/persistence`)**

- World state: entities, typed code components, optional 2D transforms + spatial index.
- Fixed-tick simulation loop and ordered systems.
- Sessions/participants, owner binding, join/leave lifecycle.
- Authoritative command intake, per-tick rate limiting, input envelope validation.
- Area-of-interest filtering and per-client delta state sync.
- Snapshot persistence (atomic file store + in-memory store), save/restore.
- Wire protocol v1 + WebSocket gateway.

**Game module (`games/<name>`)**

- Component definitions, systems, command handlers, join/leave hooks, initial content.
- Everything about a particular game's rules/content/maps lives here as TS code.

The kernel must not contain gameplay concepts (items, combat, quests, maps
generation, needs, etc.) and must not require a JSON config DSL. Game modules
register with the kernel through `GameDefinition` (`src/game/definition.ts`).

## Core model

- `ComponentType<T>` is a frozen token from `defineComponent(name, { replicated, persist })`.
  `replicated` is `false` (server-only), `true` (visible to all viewers), or
  `"owner"` (visible only to the owning participant).
  `persist` defaults to `true`; set `persist: false` for transient server state
  (input intents, caches) that snapshots must omit and the game rebuilds.
- `World` stores entities (`id`, `kind`, optional `ownerKey`, optional 2D
  `transform {x,y,space}`) and components in `Map`s. Entity ids are monotonic
  and never reused. Owner keys are unique across live entities.
- Component values and game state must be JSON-serializable whenever they need
  to be replicated or persisted.
- Entities with a transform are spatial; entities without one are global.
- `SpatialIndex` is a spatial hash rebuilt from transforms; never persisted.

## Tick semantics (`WorldServer.step`)

Every tick has a fixed `dtMs = 1000 / tickRate` (default tickRate 20).

1. `world.advanceTick()` — tick counter increments.
1a. Inbound frame budget: every `handleRawMessage` call counts against the
    connection's `maxMessagesPerTick` (default 128, integer >= 1), covering all
    frames (hello/ping/commands/malformed). Exceeding it sends
    `error {code:"message_flood"}` once, runs normal leave cleanup (onLeave
    once, queued commands/events dropped), closes with WebSocket code 1008, and
    ignores further frames from that connection; counters reset at the end of
    `step()`.
2. Drain queued client commands in arrival order and call matching handlers.
   - Each participant may queue at most `maxCommandsPerTick` (default 8)
     commands between steps; excess commands are dropped (logged).
   - Role authorization happens at receipt after envelope validation and rate
     limiting; forbidden commands are never queued or passed to handlers (see
     RBAC below).
   - Unknown command names send `error {code:"unknown_command"}` to that session.
   - A throwing handler is logged; the tick continues.
3. Run `game.systems` in declared order. A throwing system is logged; remaining
   systems still run.
4. Sync phase: unbind sessions whose entity vanished, rebuild replicated entity
   wire states, compute per-session visibility/deltas, send `state` messages.
5. Reset per-tick command counters.

Join/leave are processed synchronously when the transport delivers/disconnects
a connection (between steps). `connectedAtTick` is the world tick at that moment.

## Sessions and ownership

- A connection must send `hello` first. `participantKey` is optional; when
  absent the server generates a guest key and returns it in `welcome`. If the
  server has an `authenticate` hook configured, it validates `hello.token`
  before the duplicate-key/guest steps and may supply the participant identity
  itself (`participantKey` override) and roles (`roles`, defaulting to
  `["player"]`); failure closes with `reject`.
- Duplicate active participant key → `reject {reason:"participant_online"}`.
- On accepted join:
  1. A session is allocated (`sessionId`, `participantKey`, `connectedAtTick`,
     plus the resolved roles stored server-side).
  2. If the world already has an entity whose `ownerKey === participantKey`
     (e.g. persisted before a restart), it is bound automatically.
  3. `game.onJoin(ctx, session)` runs. The game may create/spawn an entity and
     call `ctx.bindEntity(sessionId, eid)` (sets `ownerKey = participantKey`).
  4. `welcome` is sent with the current `entityId` (or null).
- On disconnect: `game.onLeave(ctx, session)` runs; the session is removed.
  The kernel does **not** destroy the participant's entity. If the game wants
  ephemeral avatars it destroys/cleans them in `onLeave`; otherwise the entity
  stays in the world and is rebound on the next join with the same key.
- If a bound entity is destroyed during a tick, the session becomes unbound
  (`entityId = null`); the game can spawn a replacement and bind it.

## RBAC and permissions

- **Roles**: accounts and `AuthResult.roles` carry role strings. Standard roles
  are `player`, `observer` and `admin`; `AccountService` defaults new accounts
  to `["player"]`. Unknown/custom roles remain valid account labels but grant no
  implicit permissions.
- **Auth resolution**: `WorldServer` resolves a session's roles during `hello`.
  `createAccountAuthenticator` returns the verified, enabled account's roles;
  `createTokenAuthenticator` and open-guest joins omit roles and therefore
  default to `["player"]`, preserving existing `AUTH_TOKEN`/guest behavior.
  Authenticator roles are validated (non-empty array, at most 64 entries, each
  matching `[A-Za-z0-9_-]{1,32}`), copied and deduped; malformed role data
  rejects the handshake with `reject {reason:"auth_error"}` and audit
  `auth.error` reason `invalid_roles`. Disabled accounts fail verification and
  are rejected `unauthorized`. `hello` has no role field, so clients cannot
  supply roles or escalate privileges; roles come only from the trusted
  authenticator/account store. Reconnecting re-authenticates and resolves the
  account's roles again.
- **Multiple roles**: permissions are combined by union (for example `observer`
  + `player` may execute commands; `observer` + `admin` may execute commands
  and use ops admin routes).
- **Enforcement order**: frame/schema validation → per-tick command rate limit
  (`maxCommandsPerTick`) → role authorization → queue/execute on the next tick.
  Roles are stored on the session and checked by the kernel without
  game-specific command names.

| Role | Join / receive state + events | Execute gameplay `command` | Ops admin routes (with `ADMIN_TOKEN` configured) |
| --- | --- | --- | --- |
| `player` | yes | yes | no (`403 forbidden`) |
| `observer` | yes (read-only) | no (`forbidden`) | no (`403 forbidden`) |
| `admin` | yes | yes (includes player) | yes (account bearer token) |
| custom / unknown | yes | no (`forbidden`) | no (`403 forbidden`) |

- **Forbidden commands**: never queued and never invoke game handlers (no world
  mutation from the attempt); state/events keep flowing to the session and the
  connection stays open. With `requestId` the server immediately sends
  `commandResult {ok:false, error:"forbidden", tick:<current tick>}`; without a
  `requestId` it sends the legacy non-fatal `error {code:"forbidden"}` frame.
  Each rejection records `connection.forbidden` in the audit log (connection,
  session, participant, command name, roles; no payload or secrets).
- **Ops admin auth**: admin routes are disabled (`503 admin_disabled`) unless
  `ADMIN_TOKEN` is configured. When enabled, a Bearer token is accepted if it
  matches `ADMIN_TOKEN` in constant time **or** verifies via the configured
  `AccountService` as an enabled account carrying role `admin`. Valid account
  tokens lacking `admin` (`player`, `observer`, custom) get `403 forbidden`;
  missing/invalid/disabled credentials get `401 unauthorized` with
  `WWW-Authenticate: Bearer`. Failed authorization records `admin.auth` failure
  with reason `unauthorized`, `forbidden` or `admin_disabled`, never the token.
  Account tokens do not enable admin routes when `ADMIN_TOKEN` is unset/empty.
  The shared `AccountService` is already passed to `OpsServer` in both
  single-world and multi-world modes in `src/main.ts`.

## Visibility, interest and state sync

- Viewer = the session's bound entity if it exists and has a transform.
- Visible set:
  - all entities with a transform in the viewer's `space` within
    `viewRadius` (Euclidean, inclusive; `Infinity` = whole space);
  - all global entities (no transform);
  - the viewer's own bound entity, always.
- If a session has no bound transform (or no bound entity), it sees global
  entities plus its own bound entity only.
- Spatial candidates come from the World spatial hash: per sync pass the server
  precomputes global entity ids once, then per session calls
  `world.queryRadius(space, x, y, viewRadius)` (or `world.entitiesInSpace(space)`
  for `Infinity`) and unions the result with globals and the viewer's own entity.
  Sync cost is O(candidates) per session instead of scanning all entities.
- For each visible entity, the server builds a `WireEntity` containing `id`,
  `kind`, `transform` (if present), and replicated components:
  - `replicated: true` components always included;
  - `replicated: "owner"` components included only when
    `entity.ownerKey === session.participantKey`.
- Each sync compares each entity's replicated fields canonically
  (JSON-normalized, key-order-insensitive) against the previous sync to bump an
  internal version; unchanged entities reuse cached entries and versions, and
  per-session wire entities are built only for visible entities that need a
  full/upsert entry.
- First state after join: `full: true`, all currently visible entities.
- Later syncs: `upsert` only entities newly visible or whose version changed;
  `remove` ids that left visibility or were destroyed. `state` is skipped when
  there is nothing to send and no queued events.
- Queued events (`emitTo` / `emitAll`) are attached to that session's next
  `state` message (`events`). An event-only sync still sends a `state` message
  with empty upsert/remove.
- Errors in tick processing never crash the loop; malformed client frames send
  `error` and close the connection.

## Persistence

Snapshot document (`src/persistence/types.ts`):

```jsonc
{
  "format": "persistent-world-snapshot",
  "version": 1,
  "worldId": "demo",
  "gameId": "demo",
  "tick": 123,
  "nextEntityId": 42,
  "savedAt": 1767000000000,
  "entities": [
    {
      "id": 1,
      "kind": "player",
      "ownerKey": "alice",
      "transform": { "x": 0, "y": 0, "space": "default" },
      "components": { "Score": { "value": 3 } }
    }
  ],
  "gameState": { } // optional result of game.saveState(world)
}
```

- `serializeWorld(world, { worldId, gameId, gameState?, now? })` builds a detached
  plain-JSON snapshot.
- `validateSnapshot(raw, { worldId?, gameId?, clone? })` validates the envelope,
  version, required fields and expected ids; throws `SnapshotValidationError`
  on any problem. Corrupt or mismatched snapshots are never silently discarded
  or overwritten. `clone` defaults to `true` (returns a detached canonical
  snapshot for loads/restores); save paths pass `clone: false`, which runs the
  same validation and JSON-serializability checks but skips the full deep clone
  and returns a shallow canonical wrapper (input is never mutated), avoiding a
  redundant deep copy before `JSON.stringify`.
- `restoreWorld(world, snapshot)` requires an empty world; restores entities
  with their original ids/components/transforms/owners, tick and nextEntityId.
  Every component name in the snapshot must be registered on the world (game
  components are registered by `WorldServer`; unregistered names throw).
- `WorldStore` implementations:
  - `MemoryWorldStore`: in-memory JSON round-trip, for tests.
  - `FileWorldStore(dir, { backups? })`: one JSON file per world id
    (`<worldId>.json`), writes serialized through a queue, written to a temp
    file in the same directory, fsynced and atomically renamed. Validation,
    worldId checks and `JSON.stringify` run inside the queued async task (the
    caller only schedules the write). Before replacing an existing primary, the
    previous snapshot is copied to `<worldId>.json.bak.1` and older backups
    rotate up to `.bak.<backups>` (default 1; `0` disables). Backup rotation
    happens after the new temp is durable and before the primary rename; a
    failure leaves the primary intact. `load` returns null only on ENOENT and
    throws on unreadable/corrupt primary even when backups exist (no silent
    fallback).
  - Both stores implement optional backup helpers (`WorldStore` optional
    methods): `listBackups(worldId): Promise<BackupInfo[]>` (stepsBack ascending,
    valid flag + short error for unreadable backups) and
    `loadBackup(worldId, stepsBack = 1): Promise<WorldSnapshot | null>`
    (throws `SnapshotValidationError` for a corrupt chosen backup). `FileWorldStore`
    reads `<worldId>.json.bak.<n>`; `SqliteWorldStore` reads history rows.
    `scripts/restore-backup.ts` is a dry-run-by-default offline CLI to inspect
    or apply (`--apply`) a backup as the new primary (validated, expected
    worldId/gameId checks; current primary is retained per backup/history depth).
  - `SqliteWorldStore(dbPath, { history? })`: Node built-in `node:sqlite`
    (`DatabaseSync`) backend; WAL + `synchronous=FULL` for file DBs. Tables
    `world_snapshots` (primary) and `world_snapshot_history` (previous
    snapshots retained per world, default 2, `0` disables). Saves are queued and
    run in a `BEGIN IMMEDIATE` transaction (previous primary → history, upsert
    new primary, prune old history); `loadBackup(worldId, stepsBack)` reads
    history. Loads validate JSON/schema and throw `SnapshotValidationError` on
    corrupt rows. `close()` is idempotent; `node:sqlite` is still experimental
    in Node 22 and prints an ExperimentalWarning on import.
- On startup (`WorldHost.create`):
  - if a snapshot exists → validate, create the world from it, call
    `game.restoreState(world, gameState)` (when `gameState !== undefined`);
    `onCreate` is not called.
  - if no snapshot → create a fresh world and call `game.onCreate(world)`.
- `WorldHost` owns the real-time fixed ticker, optional auto-save every
  `saveIntervalTicks` ticks, `saveNow()`, and `stop()` (stops the ticker; when a
  store is configured and `saveOnStop` is true, flushes a final save).
- Auto-save builds the snapshot synchronously on the tick thread (v0 tradeoff)
  and writes asynchronously through the store; save failures are logged and never
  crash the tick loop. Explicit `saveNow()` rejects on failure.
- Auto-saves are **coalesced**: while an auto-save is in flight, later auto-save
  intervals only set a single pending flag (no extra snapshot/queue entry); when
  the in-flight write settles, one follow-up snapshot is built from the latest
  world state. Explicit `saveNow()` can overlap. `stop()` awaits in-flight saves;
  if `saveOnStop` is true it flushes a final snapshot (superseding any pending
  coalesced auto-save), otherwise a pending coalesced auto-save is dropped.
- **Offline evolution** (`WorldHostOptions.offlineProgress`):
  - `false`/absent disables it (default library behavior). When an object is
    supplied, it is enabled by default (`enabled?: boolean`), with
    `maxOfflineMs` (default 24h, finite >= 0) and injectable `now` (default
    `Date.now`).
  - After restoring a snapshot at `WorldHost.create`, elapsed wall time
    `elapsedMs = max(0, now() - snapshot.savedAt)` is capped to `appliedMs =
    min(elapsedMs, maxOfflineMs)`, and `elapsedTicks = floor(appliedMs / (1000 /
    tickRate))`. If `elapsedTicks > 0`, the world tick is advanced from
    `fromTick` to `toTick` and `game.advanceOffline(world, {fromTick, toTick,
    elapsedTicks, elapsedMs, appliedMs, tickRate})` is called (hook optional;
    hook exceptions reject `WorldHost.create`). This is closed-form evolution,
    not per-tick replay; games update persisted state and must not emit events.
    A capped jump logs a warning, otherwise an info log.
  - The entrypoint enables it by default via `OFFLINE_CATCHUP` (`1`/`true`
    default, `0`/`false` disables) and `OFFLINE_MAX_HOURS` (default 24); both
    single-world and multi-world hosts receive the option.
  - The survival game implements `advanceOffline` for clock/season/weather,
    campfire fuel, resource respawn, crop growth (season-integrated), corpse
    expiry, dead-player respawn and daily wildlife replenishment; living
    players' vitals pause while offline (documented approximation).

## Protocol summary (version 2)

See `docs/protocol.md` for message examples. Message types:

- Client → server: `hello` (optional `token`), `command` (optional `requestId`),
  `ping`.
- Server → client: `welcome`, `reject`, `state`, `commandResult`, `pong`,
  `error`.

Text frames are limited to `maxMessageBytes` (default 65536). `state` uses
per-session deltas as described above, keyed by entity id (JSON object keys are
strings).

- **Authentication hook**: `WorldServerOptions.authenticate` receives
  `{connectionId, token?, participantKey?}` on `hello` and returns
  `{ok:true, participantKey?, roles?}` or `{ok:false, reason}`; omitted roles
  default to `["player"]` and malformed roles fail with `auth_error`.
  Dependency-free helper `createTokenAuthenticator(expectedToken)` compares a
  shared token in constant time (default player role). Failures send
  `reject {reason: "unauthorized" | <reason>}` (or `auth_error` when the hook
  throws/returns an invalid identity or roles) and close; tokens are never
  logged. The entrypoint exposes this as `AUTH_TOKEN`; when unset, `token` is
  ignored.
- **Persistent accounts** (`src/server/accounts.ts`, enabled by
  `ACCOUNTS_FILE`): `AccountService` stores accounts `{name, roles, disabled,
  createdAt, tokenHash}` in an atomically written JSON file (optional in-memory
  mode); validation is fail-fast on corrupt data and mutations roll back on
  save failure. Tokens are 32 random bytes (base64url), returned once on
  `createAccount`/`rotateToken`, and only their SHA-256 hash is stored.
  `verifyToken` rejects unknown/disabled accounts; `createAccountAuthenticator`
  maps a valid token to `participantKey = account.name` and
  `roles = account.roles`. Ops admin routes (`ADMIN_TOKEN` or admin-role account
  bearer token) manage accounts: `GET/POST /admin/accounts`,
  `POST /admin/accounts/<name>/rotate|disable|enable`,
  `DELETE /admin/accounts/<name>`; creation/rotation return the token once,
  listings never expose hashes. `ACCOUNTS_FILE` takes precedence over
  `AUTH_TOKEN` (warning logged); single-world and multi-world hosts share the
  same account service.
- **Command acknowledgements / RBAC**: commands may carry `requestId` (1..64 chars).
  Each such command produces exactly one `commandResult {requestId, name, ok,
  error?, tick}`: `ok:true` on dispatch, or `ok:false` with `error` one of
  `rate_limited`, `unknown_command`, `handler_error`, `forbidden`. Commands
  without `requestId` keep the legacy v1 behavior (no result; `error` on
  unknown/forbidden command). `ok:true` confirms dispatch only; gameplay
  outcome remains in events and state.

## Operations and connection hardening

- **WsGateway** is still only a transport adapter:
  - WebSocket control-frame heartbeat: every `heartbeatIntervalMs` (default
    30000, `0` disables) the gateway pings each socket; a socket that misses its
    pong is terminated and detached. This is independent of the JSON `ping`/`pong`
    messages.
  - `maxConnections` (default `0` = unlimited): excess sockets are closed with
    code 1013 before joining the world server.
  - Outbound slow-client backpressure (`maxBufferedBytes`, default 2 MiB, `0`
    disables): both gateways send through `sendWithBackpressure`; if a socket's
    `bufferedAmount > maxBufferedBytes` before a send, the warning is logged,
    the socket is terminated (cleanup via the close handler) and the frame is
    dropped; send failures also terminate. Entrypoint env: `MAX_BUFFERED_BYTES`.
- **OpsServer** (`src/server/ops-server.ts`) optionally exposes HTTP operations
  on a separate port/host (default `127.0.0.1:3001`; `OPS_PORT=-1` disables).
  It accepts either `{ host }` (single world) or `{ manager }` (multi-world):
  - Public: `GET /health` (single summary / multi-world aggregate + totals),
    `GET /worlds`, `GET /worlds/<id>/health`, `GET /metrics` (single unlabeled
    series; multi-world labeled per `world_id`/`game_id` plus `pws_worlds_total`),
    `pws_uptime_seconds`.
  - Admin (Bearer `ADMIN_TOKEN` matched in constant time, or an enabled
    `AccountService` account bearer with role `admin`; no `ADMIN_TOKEN`
    configured → `503 admin_disabled`): `GET /status`; `POST /admin/save`
    (single host or all worlds in multi-world); `POST /admin/save-all`;
    `GET /worlds/<id>/status`; `POST /worlds/<id>/admin/save`;
    `POST /admin/kick` and `POST /worlds/<id>/admin/kick`
    (`{sessionId?|participantKey?, worldId?, reason?}` JSON body);
    `GET /admin/audit` (recent audit entries, see Observability and audit
    below). Non-admin account tokens get `403 forbidden`; invalid/disabled
    credentials get `401 unauthorized`.
  - `WorldServer.kickSession(sessionId, reason?)` /
    `kickParticipant(participantKey, reason?)` run `onLeave` once, drop queued
    commands/events, detach the session/connection, close with WebSocket code
    4001 (`reason ?? "kicked"`), and leave the owned entity intact; a duplicate
    later detach is harmless and the key can rejoin immediately. Tokens are
    never logged.
  - Multi-world mode in `main.ts` now starts `OpsServer({ manager })` on the
    same `OPS_PORT`/`OPS_HOST`/`ADMIN_TOKEN` configuration.

## Observability and audit

### Per-system tick timing

- `WorldServer.step()` measures monotonic-clock durations (in milliseconds) for
  each game system and for the whole tick pipeline (advance tick, command
  drain, systems, reconcile, sync, per-tick counters). The clock is
  `WorldServerOptions.now` (default `performance.now`; injectable for
  deterministic tests and accepted through `WorldHostOptions.server.now`).
- Systems stay game-agnostic: the kernel only reads system function names
  (`Function.name`); anonymous systems get a stable declaration-order name
  `system-<index>` (`system-0`, `system-1`, ...). Duplicate names are
  disambiguated with `#2`, `#3`, ... suffixes. No gameplay concepts are
  involved.
- Metrics are bounded scalar accumulators only (no per-tick history):
  - per system: `lastMs`, `emaMs` (EMA factor `0.2`, first sample seeds the
    EMA), `maxMs`, `totalMs`, `samples`, `errors` (throwing systems keep
    running as before; the error is counted);
  - total tick: `lastMs`, `emaMs`, `maxMs`, `ticks`, `slowTicks`,
    `suppressedSlowTicks`, `slowTickMs`, `slowTickCooldownMs`.
  Memory is O(number of systems) regardless of tick count.
- Snapshot APIs:
  - `WorldServer.getTickTiming()` / `getMetrics()` and getters
    `systemTimings` / `tickTiming` (returns
    `{tick, tickRate, systemTimings, tickTiming}`);
  - `WorldHost.getMetrics()` / getter `metrics` plus `systemTimings` /
    `tickTiming` getters (adds `worldId`, `gameId`).
- `OpsServer` `/status` exposes the timing snapshot:
  - single-world: top-level `systemTimings` array and `tickTiming` summary;
  - multi-world: top-level `timings` object keyed by `worldId`, each value
    `{systemTimings, tickTiming}` (existing `worlds` entries and
    `/worlds/<id>/status` keep their existing shapes).
- `OpsServer` `/metrics` adds timing samples (unlabeled single-world, labeled
  with `world_id` multi-world):
  - scalar: `pws_ticks_total` (counter), `pws_tick_ms`, `pws_tick_ema_ms`,
    `pws_tick_max_ms`, `pws_slow_ticks_total` (counter),
    `pws_slow_ticks_suppressed_total` (counter),
    `pws_slow_tick_threshold_ms`;
  - per-system (with `system` label; multi-world also `world_id`):
    `pws_system_last_ms`, `pws_system_ema_ms`, `pws_system_max_ms`,
    `pws_system_total_ms` (counter).
  Non-finite values are formatted as `0`.
- `TickMetrics` and `resolveSlowTickOptions` live in
  `src/core/observability.ts` and are exported for direct use/tests.

### Slow tick tracing

- Options on `WorldServerOptions` and `WorldHostOptions` (host options win;
  `WorldManager` entries forward them):
  - `slowTickMs` — tick duration threshold in ms, default `50` (finite `> 0`);
  - `slowTickCooldownMs` — minimum ms between slow-tick warnings, default
    `5000` (finite `>= 0`; `0` warns on every slow tick);
  - `slowTickTopSystems` — number of slowest systems attached to a warning,
    default `5` (integer `>= 1`).
- Environment fallbacks when the corresponding option is omitted:
  `SLOW_TICK_MS`, `SLOW_TICK_COOLDOWN_MS`, `SLOW_TICK_TOP_SYSTEMS` (blank
  uses the default; invalid values throw eagerly at server construction, so
  startup fails fast). Because `WorldServer` resolves them at construction,
  `.env` auto-loading in `src/main.ts` applies without extra wiring; host-level
  options override env/server options.
- When a tick's total duration exceeds `slowTickMs`, `slowTicks` increments.
  If the cooldown elapsed (or no warning was emitted yet), a structured
  warning is logged:
  `logger.warn("slow tick", {worldId, tick, totalMs, thresholdMs, slowTicks,
  suppressedSlowTicks, topSystems: [{name, ms}, ...]})`, where `topSystems`
  holds up to `slowTickTopSystems` systems with positive duration, sorted
  slowest first (ties keep declaration order). Slow ticks inside the cooldown
  increment `suppressedSlowTicks` instead of logging, preventing log floods.

### Structured audit log

- `src/core/audit.ts` provides `AuditLog`: a bounded in-memory circular ring
  (default capacity `200`, positive integer) of immutable entries with
  monotonic ids and wall-clock `timestamp` (`now`, default `Date.now`).
  API: `record(input)`, `recent(limit?)` (newest first, immutable entries),
  `size`, `capacity`, `total` (ever recorded), plus `isAuditLogLike` /
  `sanitizeAuditDetails`. `recent()` / `recent(limit)` retains at most
  `capacity` entries; old entries are evicted from memory only.
- Entry shape: `{id, timestamp, actor, action, outcome, target?, worldId?,
  details?}` with `outcome` one of `success | failure | error`.
- Every recorded entry is emitted to a structured logger with scope `audit`
  (success -> `info`, failure -> `warn`, error -> `error`; message = action)
  in addition to the optional `sink` callback. Emitting happens for every
  entry even after ring eviction (durable structured log / custom sink),
  while the in-memory view stays bounded.
- Logging scopes: `createScopedLogger("audit", parent)` (in
  `src/core/logger.ts`) reuses the parent logger's sink/level with scope
  `audit`. `WorldServer`/`WorldHost`/`WorldManager` default to a scoped
  `audit` logger built from their configured logger; `OpsServer` falls back to
  `createScopedLogger("audit", options.logger)`. An explicit `AuditLog` can be
  injected via `audit` on `WorldServerOptions`, `WorldHostOptions`,
  `WorldManagerOptions`/`ManagedWorldEntry`, or `OpsServerOptions`.
- Sharing: `WorldHost` exposes `auditLog`; `WorldManager` creates one shared
  `auditLog` for its hosts and exposes it; `OpsServer` reuses the host/manager
  audit log by default, so client auth events from `WorldServer` and ops
  actions from `OpsServer` appear in the same recent audit list.
- Redaction: `sanitizeAuditDetails` deep-copies details, replacing keys
  matching token/password/passwd/secret/authorization/credential/cookie/api-key
  with `"[redacted]"`, redacting `Bearer <...>` fragments inside strings, and
  dropping unknown top-level fields. Size is capped (depth 5, 100 array/object
  items, 2048-char strings); cycles become `"[circular]"`, non-finite numbers
  become `null`. Callers still never pass tokens, passwords or Authorization
  headers; stored audit records only include connection ids, participant/
  account names, roles, request method/path, error codes and reasons.
- Audited actions:
  - `WorldServer`: `auth.success`, `auth.failure`, `auth.error`,
    `session.join`, `session.reject` (protocol mismatch, duplicate online,
    join failure), `connection.flood`, `connection.forbidden` (command name
    and roles, never payloads/tokens);
  - `OpsServer` admin mutations: `admin.save`, `admin.save-all`,
    `admin.kick`, `admin.account.create`, `admin.account.rotate`,
    `admin.account.disable`, `admin.account.enable`, `admin.account.delete`
    (each with success/failure/error outcome and error code, never returned
    tokens); failed admin authorization records `admin.auth` failure with
    method/path and reason (`unauthorized` / `forbidden` / `admin_disabled`),
    never the Authorization header or token. Read-only status/account-list/audit
    GETs are not audited.
- Admin endpoint `GET /admin/audit?limit=N` (same admin bearer auth as other
  admin routes: `ADMIN_TOKEN` or admin-role account token; `503 admin_disabled`
  when `ADMIN_TOKEN` unset, `401 unauthorized` / `403 forbidden`, `405` for
  non-GET before auth): `limit` must be a
  positive integer (invalid -> `400 invalid_request`; otherwise sliced to the
  retained count). Response (no-store JSON):
  `{entries: AuditEntry[], capacity, size, total}` with newest entries first.
  The route is global ops scope (not per-world prefixed).

## Multi-world hosting

- **`WorldManager`** composes multiple `WorldHost` instances in one process, each
  keyed by a unique `worldId` with its own game definition, store, ticker,
  sessions and snapshots. It exposes `get`/`require`/`worldIds`/`list`,
  `start()`, `stop()`, `saveAll()` and `status()`. Start/stop/save aggregate
  failures: all worlds settle before the first error is rethrown; `start()`
  rolls back hosts it already started if one fails.
- **`WorldGateway`** (`src/server/world-gateway.ts`) binds one HTTP/WebSocket
  port and routes each upgrade by URL path: `${pathPrefix}/<worldId>` (default
  prefix `/worlds`, single URL-decoded segment), plus `/` and the bare prefix
  when `defaultWorldId` is configured. Query strings are ignored. Unmatched
  upgrades get HTTP 404 JSON (`unknown_world` / `not_found`); normal HTTP
  requests also get `404 {"error":"not_found"}`. It mirrors `WsGateway`:
  control-frame heartbeat, `maxPayloadBytes`, binary-frame rejection, and
  connection caps (`maxConnectionsPerWorld`, total `maxConnections`) closing
  excess sockets with 1013 before attaching them to a `WorldServer`.
- The entrypoint enables multi-world mode via `WORLDS="id:game,id2:game2"`
  (first entry is the default world). Multi-world mode shares one `WorldStore`
  (file directory or SQLite DB keyed by world id), applies the same
  `AUTH_TOKEN` authenticator to all worlds, and does **not** start `OpsServer`
  (single-world mode keeps `/health`, `/metrics`, `/status`, `/admin/save`).

## Protocol manifest and SDK generation

- `src/protocol/manifest.ts` is the machine-readable summary of protocol
  facts (version, message names, reject reasons, command error codes, limits,
  route prefix) importing `PROTOCOL_VERSION`/`DEFAULT_MAX_MESSAGE_BYTES` from
  `messages.ts`.
- `scripts/generate-sdk.ts` deterministically generates client SDKs from that
  manifest: `sdk/ts/protocol.ts` + `sdk/ts/WorldClient.ts` (typed client with
  entity cache, events, automatic `requestId`), `sdk/godot/WorldProtocol.gd` +
  `sdk/godot/WorldClient.gd` (Godot 4 `WebSocketPeer` client, buffering packets
  before emitting close so reject frames are not lost), and
  `sdk/csharp/WorldProtocol.cs` (constants + JSON builders). The Godot files are
  also written byte-identically into the self-contained `examples/godot/sdk/`
  example project. `pnpm sdk:gen` writes all 7 files; `pnpm sdk:check` fails
  when checked-in files are stale (tested in `tests/sdk-codegen.test.ts` and
  `tests/godot-example.test.ts`). Never hand-edit `sdk/` or
  `examples/godot/sdk/`.
- Any protocol change requires bumping `PROTOCOL_VERSION`, updating manifest +
  generator, regenerating the SDKs, and updating `docs/protocol.md`.

## AI agent participants (MCP)

`agents/mcp-server.ts` is a dependency-free MCP stdio server (newline-delimited
JSON-RPC 2.0) that joins a world as an ordinary participant through the
generated TS `WorldClient` (so it exercises the same protocol, auth token,
world routing and command-result path as any other client). It exposes four
tools:

- `world_status` — connection/join state, session/entity ids, tick, counts.
- `world_observe` — own + visible entities with components, optional radius
  filter/limit, and recent non-map/content events (rolling buffer).
- `world_command` — send a game command with auto `requestId`, await
  `commandResult`, return `{ok, error?, tick, requestId}` plus events observed
  while waiting.
- `world_wait` — wait for observed state tick to advance by N ticks.

Logs go to stderr only; stdout carries JSON-RPC exclusively. No auto-reconnect
after rejection/disconnect. See `docs/agent-mcp.md`.

## Replication non-goals in v0

- No client prediction / lag compensation; no binary encoding; no Udp/WebRTC.
- Accounts are local file-backed (`AccountService`, opt-in via `ACCOUNTS_FILE`)
  with built-in RBAC for gameplay commands (`player`/`observer`/`admin`) and
  ops admin routes, but no OAuth/SSO or password login; TLS termination remains
  a deployment/proxy concern.
- No multi-process sharding; one process can host multiple worlds via
  `WorldManager`/`WorldGateway`, but each `WorldHost` is still a single-process
  world instance and there is no cross-process handoff/sharding.
- Offline evolution is closed-form through the optional `advanceOffline` hook
  (tick advances by capped wall-clock elapsed time); there is no per-tick replay
  or full offline simulation.
