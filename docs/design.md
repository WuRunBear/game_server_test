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
- **Read-only observer sessions**: additive `hello.observer: true` (with optional
  `hello.camera: {x, y, space?}`) opens a spectator session. The server forces
  roles to `["observer"]`, generates an `observer-<N>` key, skips owner lookup
  and binding, and uses `camera` (default `{0, 0, "default"}`) as the AOI
  anchor instead of a bound entity. Games see `SessionInfo.observer === true`
  in `onJoin` and only emit public map/content events (no spawn). Gameplay
  commands are rejected with `forbidden` by existing RBAC; `bindEntity` throws
  for observer sessions. Owner-only components stay hidden; the observer never
  creates entities or owns state, so snapshots are byte-identical with/without
  it. `participantKey` and `transferTicket` are rejected in observer hellos;
  when authentication is configured, `token` is still checked. See
  `docs/protocol.md` §2.3.

## RBAC and permissions

- **Roles**: accounts and `AuthResult.roles` carry role strings. Standard roles
  are `player`, `observer`, `controller` and `admin`; `AccountService` defaults
  new accounts to `["player"]`. Unknown/custom roles remain valid account labels
  but grant no implicit permissions. `controller` is for external actor
  controllers: it may only execute command names in
  `GameDefinition.controllerCommands` (allowlist checked by
  `canExecuteCommand`; player/admin run all commands; observer/unknown none).
  `SessionInfo.controller` is a non-enumerable read-only getter; games skip
  spawning player/visitor entities for controller-only sessions. Optional
  `CONTROLLER_TOKEN` composes `createControllerTokenAuthenticator` with the
  player authenticator in the entrypoint (matching token grants
  `roles:["controller"]` without overriding participantKey; otherwise falls
  back to accounts/`AUTH_TOKEN` or open guest behavior when no player auth is
  configured). See `docs/town-control.md`.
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
- **Game handler visibility**: `SessionInfo.roles` exposes the resolved roles
  as a read-only, non-enumerable live getter (so existing session-view
  equality/JSON shapes are unchanged). Games may use it for additional
  admin-gated actions without kernel changes (e.g. the town's admin-only `ai`
  runtime-control command checks `roles.includes("admin")`; non-admin commands
  return scoped `forbidden` feedback and are audit logged). The kernel itself
  never grants permissions from role names supplied by clients.
- **Enforcement order**: frame/schema validation → per-tick command rate limit
  (`maxCommandsPerTick`) → role authorization → queue/execute on the next tick.
  Roles are stored on the session and checked by the kernel without
  game-specific command names.

| Role | Join / receive state + events | Execute gameplay `command` | Ops admin routes (with `ADMIN_TOKEN` configured) |
| --- | --- | --- | --- |
| `player` | yes | yes | no (`403 forbidden`) |
| `observer` | yes (read-only) | no (`forbidden`) | no (`403 forbidden`) |
| `controller` | yes | only `GameDefinition.controllerCommands` (else `forbidden`) | no (`403 forbidden`) |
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
  full/upsert entry. Component values are diffed per component name: unchanged
  normalized component entries are reused (no deep clone of large components on
  transform-only moves), changed/added components are normalized on demand and
  receive a new per-component version, while removed components drop their
  version. Entity snapshots also track separate transform and component
  generation counters, and ownership changes bump the component generation.
- First state after join: `full: true`, all currently visible entities (always
  complete, even for delta sessions).
- Later syncs: `upsert` only entities newly visible or whose version changed;
  `remove` ids that left visibility or were destroyed. `state` is skipped when
  there is nothing to send and no queued events.
- **Component replication cadence**: `defineComponent(name, { replicateEveryTicks })`
  (default `1`) lets fast-changing view components refresh clients less often
  (e.g. town `AnimalLifecycle` uses `10`): off-cadence world mutations stay
  exact in authoritative state/snapshots but keep the previous replicated
  value/version until the next tick divisible by the cadence (full states and
  newly visible entities still use current values).
- **WebSocket compression**: gateways enable `perMessageDeflate`
  (`threshold: 1024`); browsers/clients negotiate it automatically. With delta
  components (town ~11.5 KB/tick raw, max ~62 KB on cadence ticks) compressed
  town demo traffic measured ≈47 KB/s wire vs ≈5.5 MB/s with legacy
  whole-entity upserts (≈100× reduction). Bandwidth metrics still count
  uncompressed frame bytes.
- **Legacy sessions** (`hello.deltaComponents` omitted/`false`) keep receiving
  the complete replicated component set on every changed upsert. **Negotiated
  delta sessions** (`hello.deltaComponents: true`) track per-entity sent state
  (`entityVersion`, `kind`, `transformVersion`/`hasTransform`,
  `componentsGeneration`, and a `component name -> version` map). Newly visible
  entities (AOI enter, newly created, first state) send a complete entity.
  Known entities send partial upserts: `id`/`kind` always, `transform` only
  when changed/added, `components` only added/changed visible components,
  `removedComponents` for deleted or newly owner-hidden component names, and
  `removedTransform: true` when a transform was removed. Ownership transfers are
  handled per session via the sent component-name map, so the previous owner
  receives `removedComponents` and the new owner receives the owner component as
  an added component. AOI leave/destroy removes the sent tracking record and
  emits `remove`. Both legacy and delta paths share the same per-entity sync
  pass, so bandwidth for large-component entities drops from re-sending all
  components on movement to only the changed pieces.
- Queued events (`emitTo` / `emitAll`) are attached to that session's next
  `state` message (`events`). An event-only sync still sends a `state` message
  with empty upsert/remove.
- Errors in tick processing never crash the loop; malformed client frames send
  `error` and close the connection.

## Persistence

### Snapshot document and migrations

Snapshot document (`src/persistence/types.ts`):

```jsonc
{
  "format": "persistent-world-snapshot",
  "version": 2,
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

- `serializeWorld(world, { worldId, gameId, gameState?, now? })` builds a
  detached deterministic plain-JSON snapshot (entities sorted by id, component
  keys sorted, no envelope timestamps).
- `validateSnapshot(raw, { worldId?, gameId?, clone? })` validates the current
  snapshot version, required fields and expected ids; throws
  `SnapshotValidationError` on any problem. Corrupt, legacy-version or
  mismatched snapshots are never silently discarded or overwritten. `clone`
  defaults to `true` (returns a detached canonical snapshot for loads/restores);
  save paths pass `clone: false`, which runs the same validation and
  JSON-serializability checks but skips the full deep clone and returns a
  shallow canonical wrapper (input is never mutated), avoiding a redundant deep
  copy before `JSON.stringify`.
- **Versioned migrations** (`src/persistence/migrations.ts`): snapshot version
  changes are structural and explicit. `SNAPSHOT_VERSION` is `2`; the ordered
  `SNAPSHOT_MIGRATIONS` table maps a source version to the next-version
  transform (`1 -> 2` canonicalizes legacy entity-id/component-key ordering;
  optional fields missing from older payloads such as `gameState`, `ownerKey`
  or `transform` remain absent). On load, stored payloads are migrated
  sequentially to the current version, then fully validated before restore;
  `migrateSnapshotDocument` throws `SnapshotMigrationError` (a
  `SnapshotValidationError` subclass) on missing/unknown versions, versions
  newer than supported, a missing migration link, or a migration error.
  Adding a future structural change means bumping `SNAPSHOT_VERSION` and adding
  the next ordered migration; old payloads are never invented or reset to a
  fresh world.
- `restoreWorld(world, snapshot)` requires an empty world; restores entities
  with their original ids/components/transforms/owners, tick and nextEntityId.
  Every component name in the snapshot must be registered on the world (game
  components are registered by `WorldServer`; unregistered names throw).

### Storage container and compression

Stored snapshots are wrapped in a versioned JSON container envelope
(`src/persistence/codec.ts`) in files, SQLite TEXT rows and the memory store:

```jsonc
{
  "format": "persistent-world-snapshot-container",
  "version": 1,
  "compression": "gzip",          // "gzip" (default) | "none"
  "payloadEncoding": "base64",    // "base64" for gzip, "utf8" for none
  "snapshotFormat": "persistent-world-snapshot",
  "snapshotVersion": 2,
  "worldId": "demo",
  "gameId": "demo",
  "payload": "H4sI..."            // base64(gzip(snapshot JSON)) or raw JSON text
}
```

- Compression is gzip via async `node:zlib` (`gzip`/`gunzip`) for saves and
  loads, base64-wrapped so the container remains valid JSON text for files and
  SQLite. The container carries snapshot format/version/game/world metadata and
  no timestamps; snapshot JSON content stays deterministic (wall-clock only in
  the snapshot's existing `savedAt` field). Typical validation snapshots
  compress to ~15% of raw JSON.
- Configure via `SNAPSHOT_COMPRESSION=gzip|none` (read by store constructors
  after `.env` loading; default `gzip`) or store option `compression`. Invalid
  values fail constructor validation.
- Loads auto-detect legacy raw (uncompressed, non-container) snapshot JSON
  from earlier repository versions, migrate it, and validate it transparently.
  Corrupt/truncated gzip, invalid base64/container fields, metadata mismatches
  between container and payload, unknown container versions, unknown/newer
  snapshot versions and invalid snapshots fail fast with
  `SnapshotValidationError`/`SnapshotMigrationError` naming the file/DB/world
  source; they never silently replace a world with a fresh one and never
  overwrite stored bytes.
- `WorldStore` implementations:
  - `MemoryWorldStore({ compression? })`: in-memory container JSON round-trip
    using the same codec, for tests.
  - `FileWorldStore(dir, { backups?, compression? })`: one container file per
    world id (`<worldId>.json`), writes serialized through an internal queue.
    Validation, encoding/gzip and file I/O run inside the queued async task (the
    caller only schedules the write and the tick loop does not wait). Write
    sequence: temp file in the same directory (`.world.tmp.<pid>.<seq>`) →
    write + fsync + directory sync → stage old primary (hard link, durable copy
    fallback) → **atomic rename** temp over primary → sync → rotate backups
    (stage old primary becomes `.bak.1`, older `.bak.n` shift up to
    `backups`, default 1; `0` disables) → sync/prune. A failure before rename
    leaves the previous primary and backups untouched and cleans temp files; a
    failure during post-rename rotation still leaves the new valid primary in
    place and rejects so callers can retry. Crash leftovers
    (`.world.tmp.*`, `.world.bak.tmp.*`, legacy `.world.<pid>.<seq>.tmp`) are
    ignored by loads/backup listing and best-effort cleaned on subsequent
    load/save; the corrupt primary itself is never touched. `load` returns null
    only on ENOENT and throws on unreadable/corrupt primary even when backups
    exist (no silent fallback).
  - Both file and SQLite stores implement optional backup helpers
    (`WorldStore` optional methods): `listBackups(worldId): Promise<BackupInfo[]>`
    (stepsBack ascending, valid flag + short error for unreadable backups) and
    `loadBackup(worldId, stepsBack = 1): Promise<WorldSnapshot | null>`
    (validates/decodes/migrates; throws `SnapshotValidationError` for a corrupt
    chosen backup). `FileWorldStore` reads `<worldId>.json.bak.<n>`;
    `SqliteWorldStore` reads history rows. `scripts/restore-backup.ts` is a
    dry-run-by-default offline CLI to inspect or apply (`--apply`) a backup as
    the new primary (validated, expected worldId/gameId checks; current primary
    retained per backup/history depth); it works with compressed containers and
    legacy raw snapshots.
  - `SqliteWorldStore(dbPath, { history?, compression? })`: Node built-in
    `node:sqlite` (`DatabaseSync`) backend; WAL + `synchronous=FULL` for file
    DBs. Tables `world_snapshots` (primary) and `world_snapshot_history`
    (previous snapshots retained per world, default 2, `0` disables) store the
    same compressed container TEXT. Saves queue validation/async gzip and then
    run a short synchronous `BEGIN IMMEDIATE` transaction (previous primary →
    history, upsert new primary, prune old history). `loadBackup(worldId,
    stepsBack)` reads history; loads decode/migrate and throw on corrupt
    rows/containers without modifying them. `close()` is idempotent;
    `node:sqlite` is still experimental in Node 22 and prints an
    ExperimentalWarning on import. (SQLite's commit itself is synchronous and
    briefly blocks the event loop; file backend writes and both backends'
    validation/gzip work are async.)
- On startup (`WorldHost.create`):
  - if a snapshot exists → load/decode/migrate/validate, create the world from
    it, call `game.restoreState(world, gameState)` (when `gameState !==
    undefined`); `onCreate` is not called.
  - if no snapshot → create a fresh world and call `game.onCreate(world)`.
  - load errors reject startup before any ticker/network starts; the primary
    file/row is left untouched for offline recovery with `restore-backup`.
- `WorldHost` owns the real-time fixed ticker, optional auto-save every
  `saveIntervalTicks` ticks, `saveNow()`, and `stop()`.

### Single-writer world lock

- **Entrypoint scope.** `src/main.ts` acquires one lock per hosted world
  (`<WORLD_DATA_DIR>/<worldId>.lock`) before opening stores or creating hosts,
  for both single-world and `WORLDS` multi-world mode and for both the file and
  SQLite backends. Programmatic `FileWorldStore`/`SqliteWorldStore`/
  `WorldHost` construction does not lock by default. If any acquisition fails,
  locks already acquired by that startup are released, the failure is logged
  (holder pid/hostname, no secrets), and startup fails fast. Graceful
  `SIGINT`/`SIGTERM` shutdown closes stores and releases all locks.
- **Lock file and conflict rules.** `acquireWorldLock(dir, worldId, options?)`
  / `acquireWorldLocks` in `src/persistence/world-lock.ts` (exported from
  `src/persistence/index.ts`) atomically creates the lock with an exclusive
  `wx` open, writes `{pid, hostname, acquiredAt, worldId, token}`, and fsyncs
  it. World ids are validated against the same safe pattern used by stores
  (no path traversal). An existing lock held by a same-host live pid (or by a
  different host, where liveness cannot be verified) fails with a clear error
  naming the holder pid and hostname. A same-host dead pid (`ESRCH`; `EPERM`
  counts as alive) is stale: the lock is re-read and checked by content +
  inode/mtime before removal, then acquisition is retried once. Malformed or
  empty lock files are refused while recent and become recoverable only after
  the stale timeout (default 5 minutes, configurable on the helper). `release()`
  is idempotent and unlinks only when the file still carries the handle's
  random token, so an old or stale-recovered holder cannot delete a newer
  lock.
- **Limitation.** This is a cooperative local-filesystem guard with a
  same-host PID liveness check, not a distributed lock. It does not protect
  network filesystems (NFS), multiple hosts sharing a volume (a foreign-host
  lock always fails and must be cleared manually once no writer runs),
  containers with different hostnames/PID namespaces sharing a volume, or
  PID-reuse/clock-skew edge cases. SQLite's own file locking does not make two
  writers safe for the same world id, so the entrypoint applies the same
  per-world lock to SQLite as to file stores (keyed by `WORLD_DATA_DIR` +
  `worldId`; a custom `WORLD_DB_PATH` outside that directory is not separately
  keyed).

### Background, coalesced saves and status

- **Single-flight saves**: at most one snapshot write (auto or explicit) is in
  flight per host, so snapshots never overlap in a snapshot stream; the tick
  loop continues advancing while the async write (validation/compression/disk
  I/O) runs. Interval triggers and `saveNow()` calls arriving while a write is
  in flight coalesce into at most **one** pending follow-up (a boolean flag plus
  shared waiter list, never an unbounded queue entry per trigger). When the
  in-flight write settles, one follow-up snapshot is built from the latest
  world state; all coalesced `saveNow()` promises settle with that follow-up.
- Snapshot building (`game.saveState` + `serializeWorld`) still runs
  synchronously on the tick thread when a save cycle starts; only validation,
  encoding/compression and storage I/O are deferred/async. Saves are **full
  snapshots** each cycle — there is no per-entity incremental delta log (compression
  reduces storage size, not serialization work). This is the deliberate 3.3
  approximation.
- Failure handling: a failed save never crashes the tick loop; auto-save
  failures are logged and release the in-flight slot so pending/later triggers
  can retry. Stores keep the last good primary (failures before atomic rename
  leave it untouched) and do not delete valid snapshots. Explicit `saveNow()`
  rejects on failure; `stop()` rejects when the final flush fails.
- `stop()` stops the ticker, waits for in-flight saves, then: with
  `saveOnStop` enabled (default) flushes one final snapshot covering the latest
  state (superseding any pending coalesced auto-save, and settling pending
  `saveNow()` waiters); with `saveOnStop` disabled, executes/waits for a pending
  coalesced save once rather than dropping it. No new auto-save starts after
  stop.
- Save status API: `host.getSaveStatus()` / `host.saveStatus` (also included as
  `saveStatus` in `host.getMetrics()`) returns
  `{ lastSaveTick, lastSaveDurationMs, inFlight, pending, saves, failedSaves,
  lastError }`; `lastError` is a bounded single-line message (no stack/secrets)
  cleared by the next success. `OpsServer` exposes it in authenticated
  `/status` (single-world `saveStatus` object/spread fields and multi-world
  `saveStatus` map) and Prometheus metrics (`pws_saves_failed_total`,
  `pws_save_in_flight`, `pws_save_pending`, `pws_last_save_tick`,
  `pws_last_save_duration_ms`).
- **Crash recovery**: atomic rename means a crash leaves either the previous
  or new complete primary, never a partially written primary; temp/staging
  leftovers are ignored and cleaned on the next load/save. A corrupt/truncated
  primary fails startup fast (no auto-fallback and no fresh-world overwrite);
  operators inspect/restore backups with `scripts/restore-backup.ts` and the
  server restores the promoted snapshot. Interrupted-file/crash-restart tests
  live in `tests/persistence-hardening.test.ts` and `tests/stability.test.ts`.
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
- **Read-only observers**: `hello.observer: true` + optional `camera` opens a
  no-entity spectator session (`roles: ["observer"]`, generated `observer-N`
  key, AOI anchored at camera, commands forbidden). Games skip spawning on
  `SessionInfo.observer`. Additive v2 field; no snapshot impact.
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
  - Frame encodings: gateways forward WebSocket text and binary frames to
    `WorldServer.handleRawMessage` (`ClientConnection.send` accepts a JSON
    string or `Uint8Array`). JSON remains the default; a binary frame is only
    accepted after the connection's JSON `hello` requested
    `encoding: "binary"` (see "Optional binary wire encoding" below). Wrong
    frame kind / malformed binary frames use the normal `invalid_message` close
    path; binary frames are not blanket-rejected by the transport anymore.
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
    `POST /admin/config/reload` and `POST /worlds/<id>/admin/config/reload`
    (hot runtime config, see "Hot runtime configuration reload" below);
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
    `admin.kick`, `admin.config.reload`, `admin.account.create`,
    `admin.account.rotate`, `admin.account.disable`, `admin.account.enable`,
    `admin.account.delete`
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

### Bandwidth accounting and optional binary wire encoding

- **Accounting (bounded scalars).** `WorldServer` counts every successfully
  sent outbound frame: `bytesSent` (encoded payload bytes, no WebSocket framing
  overhead), `frames`, and `stateFrames` (frames with `type: "state"`; JSON
  UTF-8 byte length or binary byte length). Totals are cumulative; per-active-
  session rows (`sessionId`, `participantKey`, `encoding`, counters) are
  exposed by `WorldServer.getBandwidthStats()` (rows disappear on leave while
  totals stay cumulative). `WorldServer.getMetrics()` includes aggregate
  `bandwidth` + `runtimeConfig`; `WorldHost.getMetrics()` forwards them.
  `OpsServer` admin `GET /status` adds top-level `bandwidth` (single world:
  `getBandwidthStats()` incl. sessions; multi-world: per-world map) and
  `runtimeConfig`; `/metrics` adds `pws_traffic_bytes_sent_total`,
  `pws_traffic_frames_total` and `pws_traffic_state_frames_total` (unlabeled
  single-world, `world_id` labeled multi-world). Existing endpoints/shapes are
  unchanged (`GET /worlds/<id>/status` still has the original fields).
- **Optional binary encoding.** Protocol v2 stays at `PROTOCOL_VERSION = 2`;
  `hello.encoding?: "json" | "binary"` (default `"json"`) is additive and
  opt-in. A client sends a JSON text `hello` with `encoding: "binary"`; once it
  validates, every subsequent server frame (including the `welcome`/reject for
  that hello) and every client frame on that connection are WebSocket binary
  frames using `src/protocol/binary.ts` (`PW` magic, format version 1,
  little-endian LEB128 varints, per-frame string table, immediate small ints,
  tagged generic JSON values, message-specific layouts; strict bounded decode
  returning `invalid_binary: ...` errors that map to `invalid_message` +
  close). Wrong frame kind before/after negotiation, malformed/truncated/
  oversized frames are rejected on the same safe path as malformed JSON (never
  crash the server, no raw payload/token logging). `hello` validation is shared
  via zod so binary and JSON client errors are equivalent. The JSON contract
  and all existing JSON clients/gateways/agents/scripts are unchanged. Full
  wire spec: `docs/protocol.md` §1.1/2.2/3.3. Generated TS SDK:
  `sdk/ts/binary.ts` + `WorldClient({ encoding: "binary" })`; Godot/C# only get
  the new manifest constants/optional hello encoding arg (JSON default, no
  binary codec generated) — see `docs/sdk.md`.
- **Measured JSON vs binary state frames** (`scripts/bandwidth-bench.ts`, Node
  22, real in-process `WorldServer` + game definitions, full first state vs
  one delta frame, encode/decode averaged over 10–500 iterations; `synthetic`
  = synthetic prop game with transforms + replicated components, `survival` =
  real `games/survival` with join `map`/`content` events, 20 tps):

| Scenario | Entities | Frame (upsert/events) | JSON bytes | Binary bytes | Savings | JSON→binary encode ms | JSON→binary decode ms |
|---|---|---|---|---|---|---|---|
| synthetic 200 | 201 | full (201/0) | 30,753 | 4,962 | 83.86% | 0.076→0.206 | 0.137→0.224 |
| synthetic 200 | 201 | delta (1/0) | 180 | 64 | 64.44% | 0.0007→0.0027 | 0.0009→0.0031 |
| synthetic 2,601 | 2,601 | full (2,601/0) | 404,756 | 70,058 | 82.69% | 1.039→1.135 | 1.646→2.568 |
| synthetic 2,601 | 2,601 | delta (1/0) | 182 | 64 | 64.84% | 0.0007→0.0027 | 0.0009→0.0020 |
| synthetic 10,001 | 10,001 | full (10,001/0) | 1,573,091 | 279,562 | 82.23% | 3.568→4.561 | 6.304→8.825 |
| synthetic 10,001 | 10,001 | delta (1/0) | 184 | 64 | 65.22% | 0.0007→0.0026 | 0.0008→0.0021 |
| survival scale 1 | 164 | full (110/2) | 36,603 | 15,360 | 58.04% | 0.108→0.401 | 0.140→0.346 |
| survival scale 1 | 164 | delta (18/0) | 4,151 | 1,534 | 63.05% | 0.0193→0.0542 | 0.0176→0.0418 |
| survival scale 4 | 2,549 | full (1,700/2) | 418,904 | 147,260 | 64.85% | 1.408→1.568 | 1.877→2.076 |
| survival scale 4 | 2,549 | delta (258/0) | 42,410 | 10,191 | 75.97% | 0.141→0.118 | 0.186→0.252 |
| survival scale 8 | 10,181 | full (6,788/2) | 1,659,746 | 569,336 | 65.70% | 5.172→4.435 | 6.122→7.136 |
| survival scale 8 | 10,181 | delta (1,026/0) | 164,688 | 37,839 | 77.02% | 0.521→0.291 | 0.690→0.900 |
| survival scale 8, AOI 24 | 10,181 | full (106/2) | 644,408 | 328,793 | 48.98% | 1.930→2.600 | 2.416→2.406 |
| survival scale 8, AOI 24 | 10,181 | delta (3/0) | 1,808 | 1,039 | 42.53% | 0.0039→0.0368 | 0.0061→0.0317 |

  Profiling finding: the existing JSON sync path already skips empty states and
  sends only changed entities; the remaining payload is dominated by repeated
  field/component/kind/space names and, in survival joins, the `map`/`content`
  event payloads (arrays of small numbers/short strings). The binary string
  table + immediate small-int tags cut full frames by ~48–84% and deltas by
  ~42–77%, while preserving exact message semantics; no JSON wire-shape or AOI
  change was needed. Binary JS encode/decode is within roughly 0.5–2× JSON
  native speed depending on frame shape (slightly slower for large frames,
  sometimes faster for 2.6k/survival deltas); it trades modest CPU for large
  bandwidth savings. Reproduce with
  `tsx scripts/bandwidth-bench.ts --game synthetic --entities 10000 --json` or
  `tsx scripts/bandwidth-bench.ts --game survival --scale 8 [--view-radius 24] --json`
  (JSON report; `--game demo` also supported). The benchmark verifies
  deep-equality of binary-decoded wire state against JSON before reporting.
  Tests: `tests/protocol-binary.test.ts` (roundtrips, strict decode/fuzz,
  src↔SDK parity), `tests/protocol-binary-e2e.test.ts` (JSON vs binary
  sessions, binary commands/ping, generated `WorldClient` binary option,
  malformed/oversized hardening + log redaction, legacy JSON client),
  `tests/bandwidth-metrics.test.ts` (per-session/aggregate accounting, Ops
  status/metrics), plus existing suites.

### Hot runtime configuration reload

- **Allowlist (safe, live-effective kernel settings):**
  `slowTickMs`, `slowTickCooldownMs`, `slowTickTopSystems` (also update the live
  `TickMetrics` thresholds/cooldown via `TickMetrics.updateOptions`),
  `viewRadius` (AOI radius), `maxCommandsPerTick` and `maxMessagesPerTick`.
  Deliberately not reloadable: ports/hosts, `tickRate`, auth tokens/accounts,
  persistence/store settings, shard registry/transfer settings,
  `maxMessageBytes` (gateway `ws` maxPayload is fixed at start),
  `maxBufferedBytes`/gateway socket limits, game/world structural config. Env
  names: `SLOW_TICK_MS`, `SLOW_TICK_COOLDOWN_MS`, `SLOW_TICK_TOP_SYSTEMS`,
  `VIEW_RADIUS`, `MAX_COMMANDS_PER_TICK`, `MAX_MESSAGES_PER_TICK` (entrypoint
  now also passes `MAX_MESSAGES_PER_TICK`, default 128, into `WorldServer`).
- **Programmatic API:** `WorldServer.updateRuntimeConfig(partial)` and
  `WorldHost.reloadConfig(partial)` validate the whole patch first
  (`validateRuntimeConfigPatch`, throws `RuntimeConfigError` on bad
  object/keys/values; checks are finite/integer/range with `viewRadius`
  allowing `Infinity`), apply atomically (a failed patch leaves every field and
  thresholds unchanged), return the new `RuntimeConfig`, and log
  `runtime config updated` (changed keys + config, no secrets).
  `getRuntimeConfig()` is exposed on both and included in `getMetrics()`.
  Changes take effect on the next tick/frame (viewRadius changes remove/upsert
  AOI entities on the next sync; maxMessages/maxCommands immediately govern the
  next inbound frames/commands; slow-tick threshold/cooldown/top systems affect
  the next `recordTick`/warning while preserving counters).
- **Ops admin route:** `POST /admin/config/reload` (single or multi-world) and
  `POST /worlds/<id>/admin/config/reload`, same auth as other admin routes
  (`ADMIN_TOKEN` or admin-role account bearer; non-admin `403`, bad/missing
  `401`, admin disabled `503`, non-POST `405` before auth). Body is optional
  JSON: empty/`{}` (no override keys and `fromEnv` unset) reloads allowlisted
  keys from process env (`OpsServerOptions.env`, default `process.env`);
  explicit partial overrides (`slowTickMs`, `slowTickCooldownMs`,
  `slowTickTopSystems`, `viewRadius`, `maxCommandsPerTick`,
  `maxMessagesPerTick`) apply atomically; `{fromEnv:true}` merges env then
  overrides (overrides win); `{fromEnv:false}` with no overrides is a no-op.
  Optional `worldId` targets one multi-world host; per-world path rejects a
  mismatching body `worldId`/unknown world with `404 unknown_world`; invalid
  JSON `400 invalid_json`; unknown fields/invalid values/invalid env values
  `400 invalid_request` with a message and the old config kept. Response:
  single/targeted `{ok:true, worldId, config}`; multi-world all hosts
  `{ok:true, multiWorld:true, worlds:[{worldId, config}]}`. Audit action
  `admin.config.reload` on success (`worldIds`, `fromEnv`, changed keys) and
  failure (`error`), never including tokens/secrets.
- **SIGHUP (`src/main.ts`):** single- and multi-world processes register
  `SIGHUP`; `reloadRuntimeConfigEnvFile` reads `TOWN_ENV_FILE`/`.env` (if
  present), copies **only** the six allowlisted env keys from the file into
  `process.env` (other keys such as `AUTH_TOKEN` are never copied/touched),
  then parses allowlisted env values and applies the validated patch to all
  hosts. Missing/blank keys leave the current host value unchanged; invalid
  file/env values log `runtime config reload failed` and keep the old config.
  Missing `.env` is not an error (falls back to current process env allowlisted
  keys). Service/container deployment note: restart is still required for
  non-allowlisted settings; see parent report for `docs/deployment.md` if
  desired.
- **Tests:** `tests/runtime-config.test.ts` covers `TickMetrics.updateOptions`,
  atomic validation/rollback, live slow-tick warning/threshold behavior, live
  `viewRadius` AOI remove/upsert, live command/message limits,
  `WorldHost.reloadConfig`, Ops route auth/RBAC/audit/validation/fromEnv/
  multi-world/per-world, env helper (allowlist/atomic failure) and a real
  child-process `SIGHUP` reload keeping old config on invalid values.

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
  control-frame heartbeat, `maxPayloadBytes`, JSON/binary frame forwarding
  (binary frames are only accepted by `WorldServer` after `hello.encoding:
  "binary"` negotiation), and connection caps (`maxConnectionsPerWorld`, total
  `maxConnections`) closing excess sockets with 1013 before attaching them to a
  `WorldServer`.
- The entrypoint enables multi-world mode via `WORLDS="id:game,id2:game2"`
  (first entry is the default world). Multi-world mode shares one `WorldStore`
  (file directory or SQLite DB keyed by world id) and applies the same
  `AUTH_TOKEN`/accounts authenticator to all worlds; `OpsServer` runs in both
  modes (`/health`, `/metrics`, `/worlds`, per-world routes and admin routes).

## Sharding, routing and supervision

- **`ShardRouter`** (`src/server/shard-router.ts`) is a game-agnostic public
  WebSocket shard gateway. It takes a static registry of shards
  `{shardId, host?, port, worlds}` (world ids globally unique), routes
  `/worlds/<worldId>` to the owning shard's internal WebSocket port, and routes
  `/` (or the bare path prefix) to the configured default world's shard. It is
  a raw HTTP-upgrade/TCP tunnel: the original request line/headers and `head`
  bytes are forwarded upstream, and frames flow bidirectionally, so WebSocket
  close codes, ping/pong and upstream handshake rejections pass through
  unchanged. Unknown worlds/malformed paths are rejected before upgrade with
  HTTP 404 JSON (`unknown_world` / `not_found`) matching `WorldGateway`; an
  unreachable upstream returns HTTP 502 (`upstream_unavailable`). Tunnels are
  bounded per direction (`maxBufferedBytes`, default 2 MiB): writes pause when
  the destination socket is full and terminate the tunnel if buffered data
  exceeds the cap. `status()` and `GET /health` expose the registry, routes,
  active/total connection counts and per-shard last error (+ optional
  supervisor-provided worker status). No game concepts are involved.
- **`ShardSupervisor`** (`src/server/shard-supervisor.ts`) and the entrypoint
  `scripts/serve-shards.ts` run multiple worker processes. `WORLDS` entries are
  partitioned round-robin across `SHARD_COUNT` workers (each worker runs the
  normal server entrypoint in multi-world mode with its disjoint `WORLDS`
  subset and its own internal `PORT` and optional loopback `OPS_PORT`). Data can
  be shared (`WORLD_DATA_DIR`, safe for `FileWorldStore` because each world id
  has its own file) or per-shard (`SHARD_DATA_MODE=per-shard`, each worker gets
  `WORLD_DATA_DIR/shard-<i>` and its own SQLite file). Startup waits for all
  workers to be healthy (worker ops `/health` verifies the expected worlds when
  ops is enabled, otherwise a TCP probe of the worker port) before starting the
  public router and declaring ready. Unexpected worker exits are restarted with
  exponential backoff (`initialDelayMs`/`maxDelayMs` bounded, `maxRestarts`
  consecutive-failure limit reset after a stable ready period); operations are
  logged as structured JSON with `shardId`. `SIGINT`/`SIGTERM` closes the public
  router, sends `SIGTERM` to every worker, waits up to `shutdownGraceMs` for
  final snapshot saves, then `SIGKILL`s stragglers; startup failure tears all
  children down. Cross-shard transfers use loopback ops endpoints
  `/internal/transfers/handoff` and `/internal/transfers/abort` protected by a
  shared internal bearer secret (`SHARD_TRANSFER_SECRET`, generated by the
  supervisor when not supplied) and a per-world endpoint map passed to workers;
  the internal request body cap is 1 MiB, endpoints are 404 when the secret is
  unset, and secrets/tickets are never logged. World routing is static; there is
  no dynamic resharding or live migration of non-participant world entities.

## Cross-world participant transfer

- **Scope.** A transfer moves one participant's **owned entity**
  (`ownerKey === participantKey`) — `kind`, optional `transform`, `ownerKey`, and
  every component with `persist !== false` (including server-only and
  `replicated: "owner"` persisted components; `persist: false` transient state
  is skipped) — as detached plain JSON. `gameState`, other entities, component
  scripts and cross-game conversion are **not** transferred. The destination
  must run the same `gameId` and register every transferred component with
  `persist !== false`; otherwise the import fails with `incompatible_game` /
  `incompatible_components` before mutating the destination world. Entity ids
  are world-local and are re-created in the destination; `ownerKey` is
  preserved so the participant resumes the imported entity. If the destination
  already has a live entity or active session for that `participantKey`, the
  transfer is rejected with `destination_conflict` (no merge/replace).
- **Kernel APIs.** `WorldServer.exportParticipantTransfer(participantKey,
  targetWorldId)`, `WorldServer.importParticipantTransfer(payload, {ttlTicks?})`
  (alias `receiveParticipantTransfer`), `WorldServer.abortParticipantTransfer(
  ticket)`, `WorldServer.requestParticipantTransfer(participantKey,
  targetWorldId, handoff, options?)`; `WorldHost.requestParticipantTransfer`
  (uses its resolver or an explicit `handoff`); `WorldManager
  .requestParticipantTransfer(sourceWorldId, participantKey, targetWorldId)`
  (sibling worlds hand off in-process synchronously, external worlds use the
  configured remote resolver). `createHttpTransferResolver({endpoints,
  secret})` implements the cross-process handoff via the destination's internal
  ops endpoint; `WorldManager`/`WorldHost` accept a resolver in options and
  `main.ts` builds one from `SHARD_TRANSFER_ENDPOINTS` +
  `SHARD_TRANSFER_SECRET`. Operators can trigger transfers through the admin
  HTTP route `POST /admin/transfer` (`{worldId?, participantKey,
  targetWorldId, ttlTicks?}`) or `POST /worlds/<id>/admin/transfer`
  (`{participantKey, targetWorldId, ttlTicks?}`); the response contains only a
  safe `ticketFingerprint`, never the raw ticket. Games initiate transfers by
  calling the host/manager/server API programmatically (from ops/admin/scripts
  between ticks); there is no `GameContext` transfer method.
- **Transactional semantics.** The destination validates and imports the entity
  and issues the ticket *before* the source commits. If the destination rejects
  the transfer (conflict, incompatible game/components, unavailable endpoint),
  the source world/session/entity are untouched, no event is sent and no ticket
  is issued; the request can be retried. After an async handoff the source
  re-exports and compares the participant/session state; if it changed while
  waiting, the source invokes the destination rollback (removes the just-imported
  entity and invalidates the unused ticket) and raises `source_changed`,
  keeping the source. The source commit is synchronous: queue a `transfer`
  event, flush it immediately in a `state` frame, run `game.onLeave` while the
  source entity is still present, remove the source entity, and close the source
  connection with WebSocket code `4002` (`transferred`). Offline owned entities
  are removed without an event and the ticket is returned only to the
  programmatic caller. Limitation: if the handoff HTTP response is lost after
  the destination committed, the destination may retain the staged entity/ticket
  while the source remains; a retry reports `destination_conflict` until the
  staged ticket is aborted via the destination's internal abort endpoint.
- **Tickets and security.** Tickets are 32 random bytes from `node:crypto`
  (`base64url`, 43 chars), stored only as SHA-256 hashes in a bounded per-world
  map (default max 1024, expired tombstones bounded) keyed by hash; the TTL is
  counted in destination ticks (default 1200, configurable via
  `transferTicketTtlTicks` / `TRANSFER_TICKET_TTL_TICKS` / admin `ttlTicks`),
  valid while `world.tick <= expiresAtTick`. A ticket is bound to target world
  and `participantKey`, single-use (consumed only after a successful join; a
  failed join leaves it unused), and rejected with `transfer_invalid` on
  replay/wrong world/wrong participant and `transfer_expired` past expiry.
  Expiry rejects the stale ticket but keeps the imported entity in the
  destination so state is not lost; because tickets are in-memory, a worker
  restart loses outstanding tickets (imported entities persist via normal
  snapshot saves). When the destination has an authenticator, normal `hello`
  auth is still required and the authenticated identity must match the ticket;
  in open worlds the ticket supplies/binds `participantKey` (mismatched
  `hello.participantKey` is rejected). Raw tickets appear only in the
  destination->source internal response and the source's `transfer` event;
  logs/responses never contain them (audit records a 16-hex `transferDigest`
  fingerprint; `AuditLog` also defensively redacts keys containing `ticket`).

## Simulation LOD, large-scale worlds and soak/chaos testing

### Kernel LOD primitive: `ActivityGrid` (`src/core/lod.ts`)

The kernel provides a game-agnostic, deterministic sector activity model; it
knows nothing about wildlife, players or any specific game:

- `new ActivityGrid({ sectorSize, activeRadius?, lingerTicks?, bounds?, onEmptyFocus? })`
  partitions a bounded 2D world (`bounds: { width, height, originX?, originY? }`)
  or an unbounded plane into square sectors of `sectorSize`.
- `update(tick, foci)` takes focus points `{ x, y, radius? }` (per-focus radius
  overrides `activeRadius`; default 0 marks only the containing half-open
  sector). Every sector intersecting a focus circle is marked active through
  `tick + lingerTicks` inclusive. `lingerTicks` is hysteresis: a sector stays
  active for that many extra ticks after the last covering focus leaves, so
  entities near sector borders do not thrash between awake and dormant.
  Expired sectors are pruned each update; updates cost O(active sectors +
  sectors covered by foci) and are deterministic.
- `isActive(x, y)` / `isSectorActive(sx, sy)` query the current activity;
  out-of-bounds/out-of-grid points and non-integer sectors are inactive.
  `activeSectors` returns deterministic `(sx, sy)` sorted by `sy` then `sx`;
  `forEachActiveSector` iterates the same order.
- Empty focus list: `onEmptyFocus: "dormant"` (default) lets active sectors
  expire after `lingerTicks`; `onEmptyFocus: "all-active"` marks every bounded
  sector active (requires bounds)—useful as a fallback when a game wants full
  simulation without observers.
- Diagnostics: `getStats()` returns bounded scalar counters (`tick`, `updates`,
  `activeSectorCount`, `lastFocusCount`, `markedSectorsLastUpdate`,
  `totalActiveSectorTicks`); `snapshot()` adds config/bounds/`activeSectors`;
  `reset()` clears state (tests/diagnostics). No focus or sector list is
  persisted by the kernel; games derive activity transiently each tick.
- Unit tests: `tests/lod.test.ts` covers bounds/negative coordinates, circle
  vs AABB sector coverage, multiple foci, linger refresh/expiry, empty-focus
  modes, determinism/snapshots and a 512×512 / 4,096-sector update workload.
- **Limitations:** activation is sector-granular (a point in an active sector
  may be slightly farther than the exact focus radius, at most about a sector
  diagonal), `update()` is expected once per simulation tick with monotonic
  ticks, and the grid is planned transiently (WeakMap/closure owned by game
  systems). A game opting into LOD owns focus selection and which systems honor
  `isActive`; entities should remain persisted/replicated even while dormant.

### Survival integration and large-world scale

`games/survival/` uses `ActivityGrid` for wildlife AI when
`SURVIVAL_LOD_SECTOR` is set (see `docs/survival-validation.md` for env rules,
precedence and measured survival timings): per-space transient grids are keyed
by `World` in a `WeakMap`, updated once per `enemiesSystem` tick from living
players, and dormant wildlife keep position/health/brain untouched while
staying persisted/visible/traced. Snapshots contain no activity flags; restore
re-derives from current player positions and offline `advanceOffline` is
unaffected. `SURVIVAL_WORLD_SCALE` now supports `0.5..8`; scale 8 yields a
512×512 main island + 256×256 islet (~327k map tiles) and ~10,180 initial
entities (resources, boars, rabbits, portals, trader; wolves spawn at night).
Survival creates 10,180 entities in ~150 ms at scale 8; raw snapshot ~1.47 MB,
gzip container ~147 KB, serialize ~6–11 ms, full FileWorldStore save ~50–60 ms
(including fsync/rotation). `buildMapPayload` returns fresh arrays backed by
per-map cached tile/floodable data; the scale-8 default map event is ~617 KB
JSON (~163 KB islet), which is the principal join-storm serialization cost.

Kernel-side scale optimizations (behavior-preserving): `World.findByKind` /
`query` return ascending id arrays with a linear already-sorted check instead
of always sorting (delete/re-add order changes still fall back to sorting);
`WorldServer` reuses its per-entity replication version map across ticks
(pruning destroyed ids and only scanning when the map size differs from the
world count) instead of allocating a new 10k-entry map every tick; the
survival spawn placement avoid-list uses a uniform grid, `findSafeTileCenter`
bounds its scan by `maxDistance`, and `spawnCenter`/portal placements are
memoized. Existing snapshot/wire bytes and deterministic outputs are unchanged;
`tests/world-server.test.ts` canonical-change/in-place mutation and
sync-exception tests still pass.

### Benchmark/soak/chaos harness (`scripts/soak-test.ts`)

One dependency-free script (uses existing `ws`/Node built-ins) covers three
modes; all print a JSON summary with `--json` and exit non-zero on invariant
failure:

```bash
# In-process real WorldHost + WsGateway/WorldGateway benchmark (default ~10k synthetic props)
pnpm exec tsx scripts/soak-test.ts --entities 10000 --clients 32 --seconds 10 --json
# Real survival scale 8 (~10.2k entities)
pnpm exec tsx scripts/soak-test.ts --scale 8 --clients 32 --seconds 10 --json
# Survival scale/LOD comparisons
pnpm exec tsx scripts/soak-test.ts --scale 8 --clients 8 --seconds 5 --json
pnpm exec tsx scripts/soak-test.ts --scale 8 --active-radius 24 --clients 8 --seconds 5 --json
SURVIVAL_LOD_SECTOR=16 SURVIVAL_LOD_RADIUS=24 SURVIVAL_LOD_LINGER_TICKS=40 \
  pnpm exec tsx scripts/soak-test.ts --scale 8 --clients 8 --seconds 5 --json
# Soak: churn + bursts + periodic coalesced saves
pnpm exec tsx scripts/soak-test.ts --mode soak --entities 10000 --clients 32 --seconds 10 \
  --churn --save-every-ms 2000 --burst-every-ms 1000 --burst-size 4 --json
# Multi-world soak (WorldManager + WorldGateway)
pnpm exec tsx scripts/soak-test.ts --mode soak --entities 5000 --worlds 2 --clients 16 \
  --seconds 5 --churn --save-every-ms 2000 --json
# Chaos/recovery: child server process SIGKILL/SIGTERM restarts + corrupt primary + backup restore
pnpm exec tsx scripts/soak-test.ts --mode chaos --scale 8 --clients 16 --seconds 6 --json
```

Options include `--entities`/`--scale`, `--game`, `--worlds`, `--clients`,
`--seconds`, `--command-hz`, `--burst-every-ms`, `--burst-size`, `--churn` /
`--no-churn`, `--save-every-ms`, `--save-interval-ticks`,
`--max-buffered-bytes`, `--no-snapshot`, `--keep-data`, and survival LOD flags
`--active-radius`, `--lod-sector`, `--lod-radius`, `--lod-linger`. The script
measures per-tick ms via `WorldServer.getMetrics()`/after-step hooks (child
mode streams per-tick samples over IPC), p50/p95/p99/max, slow ticks, RSS trend
(in-process `process.memoryUsage()`; child via IPC RSS samples), snapshot raw
and gzip-container bytes/serialize/gzip/saveNow timings/file size, AOI/repl
traffic (`stateMessages`, `stateUpserts/Removes`, bytes in/out and state bytes
per second), command results/errors, rejections, reconnect/churn/close codes,
and periodic save failure counts. Synthetic game mode defines 10,000 static
props in a grid plus moving player entities; survival mode uses the real game.

Chaos mode spawns a real child server process (`node --import tsx
scripts/soak-test.ts --child-server ...` with fixed loopback ports and file
store backups=2), drives clients with churn/movement and auto-saves, forces an
explicit save, then: (1) `SIGKILL`s and restarts from the snapshot, checking
tick/entity count/participant entity-id bindings restore; (2) runs a graceful
`SIGTERM` cycle and verifies exit 0 + final snapshot + recovery; (3) overwrites
the primary snapshot with garbage, verifies startup fails fast (non-zero exit)
and the primary bytes are untouched, promotes backup 1 via
`scripts/restore-backup.ts` (`restoreBackup({apply:true})`), restarts and
verifies tick/entities; a small multi-world chaos smoke also passes with
`--worlds 2` (all worlds restored; corrupt primary restored from backup).
Tests: `tests/lod.test.ts`, `tests/survival/lod.test.ts`,
`tests/survival/world-scale.test.ts` (scale 8), `tests/scale-benchmark.test.ts`
(10k in-memory tick/AOI/snapshot with generous budgets),
`tests/chaos-recovery.test.ts` (real WS clients + restart + corrupt primary +
backup restore), plus existing `tests/stability.test.ts` crash/fuzz/soak.

#### Measured results (Node 22, local loopback, 20 tps, run alongside normal dev load)

10k benchmark (10 s, 32 clients, 2 Hz move commands, explicit final save):

| Run | Entities | Ticks | p50/p95/p99/max ms | slow ticks | RSS start→end (peak) | Snapshot raw / gzip | state traffic | errors |
|---|---|---|---|---|---|---|---|---|
| synthetic 10k | 10,000→10,032 | 203 | 4.43 / 5.02 / 7.70 / 27.30 | 0 | 125→230 MB (230) | 1,510,147 / 70,533 B | 2.71 MB/s (32 c) | 0 cmd/proto/server |
| survival scale 8 | 10,180→10,212 | 211 | 9.41 / 11.84 / 16.90 / 89.16 | 1 | 170→363 MB (398) | 1,487,831 / 148,509 B | 13.36 MB/s (32 c) | 0 cmd/proto/server |

The survival join tick (32 clients joining at once, each full state including
~617 KB map event) exceeded the 50 ms budget at 89 ms once; steady state stayed
well under budget. Snapshot `maxSaveNow` was 56.0 ms synthetic / 58.3 ms
survival (serialize 10.4–10.9 ms + async gzip + fsync/rotation; save is
single-flight and coalesced).

10k soak (`--mode soak --entities 10000 --clients 32 --seconds 10 --churn
--save-every-ms 2000 --burst-every-ms 1000 --burst-size 4 --json`): 202 ticks,
p50/p95/p99/max 4.12/5.27/7.32/28.21 ms, 0 slow ticks; 5 saves (4 periodic + 1
final, 0 failed); 25 churn drops, 24 reconnects, 32/32 clients welcomed; 1,910
commands (1,735 results ok, 0 errors); 27.1 MB received (2.7 MB/s); RSS
122→229 MB; snapshot raw 1,510,145 B / gzip 70,529 B; 0 protocol/server errors.

Multi-world soak (`--entities 5000 --worlds 2 --clients 16 --seconds 5 --churn
--save-every-ms 2000`): worlds `soak-0`/`soak-1` each 5,000→5,008 entities,
102 ticks each, total 204 tick samples p50/p95/p99/max 1.51/2.24/5.76/19.80 ms,
12 reconnects/12 churn drops, 6 saves (0 failed), 2.36 MB in, RSS 124→168 MB,
0 errors.

Chaos survival scale 8 (`--mode chaos --scale 8 --clients 16 --seconds 6
--json`): 108 tick samples p50/p95/p99/max 7.09/25.63/59.66/72.72 ms (3 samples
>50 ms, tied to auto-save every 20 ticks and restart join storms), RSS child
216→238 MB, 6 observed saves (last duration 58.7 ms), primary max 147,809 B.
Recovery: SIGKILL saved tick 61 / 10,196 entities (SHA-256 digest
`c3bbaed8…a7cfd3`), restored tick 64 / 10,196 entities, 16/16 participants
reconnected with matching entity ids; graceful SIGTERM exit 0, pre-stop tick
96 / 10,196 entities, snapshot tick 96 restored at tick 100 / 10,196 entities,
16/16 matches; corrupt primary startup exited 1 with primary bytes unchanged,
backup tick 100 / 10,196 entities restored via `restoreBackup` and loaded at
tick 100 / 10,196 entities. 42 reconnects, 10 churn drops, 492 commands (476
results ok, 0 failed), 46.3 MB received, 0 protocol/server errors (26 expected
connection errors while the child was killed/restarting). All invariants
passed.

#### Limitations / recommendations

- Sector LOD is coarse by design and currently wildlife-only in survival;
  daily ecology, crops, fire, resources and offline evolution remain global to
  preserve deterministic/closed-loop behavior. A future town/ecology LOD pass
  can reuse `ActivityGrid` but should define explicit persistence/offline rules.
- Full snapshots still serialize/validate/compress on the event loop during a
  save (synchronous build ~6–11 ms at 10k, validation/gzip can add tens of ms
  in a burst); single-flight/coalesced saves prevent overlap, but large worlds
  should budget for occasional slow ticks around auto-save or prefer larger
  `SAVE_INTERVAL_TICKS`. Shared map/content join events are serialized per
  session; a batched or pre-serialized event path would reduce join-storm
  spikes at high concurrency.
- The harness covers multi-world (same process and child process) but not
  multi-process shards; sharding/transfer is covered by `tests/sharding.test.ts`
  / `tests/transfer.test.ts`. SQLite `node:sqlite` still prints an
  ExperimentalWarning on import (file benchmark path avoids importing it).
- Suggested package scripts (not added here to avoid touching `package.json`):
  `"soak:test": "tsx scripts/soak-test.ts"`, `"bench:scale": "tsx
  scripts/soak-test.ts --mode benchmark"`.

## Protocol manifest and SDK generation

- `src/protocol/manifest.ts` is the machine-readable summary of protocol
  facts (version, message names, reject reasons, command error codes, limits,
  route prefix, encodings `["json","binary"]` + default `"json"`, binary format
  version/magic) importing `PROTOCOL_VERSION`/`DEFAULT_MAX_MESSAGE_BYTES` and
  encoding/binary constants from `messages.ts`/`binary.ts`.
- `scripts/generate-sdk.ts` deterministically generates client SDKs from that
  manifest: `sdk/ts/protocol.ts` (constants/builders/types, including
  `ENCODINGS`/`DEFAULT_ENCODING`/`BINARY_FORMAT_VERSION`/`BINARY_MAGIC` and
  `buildHello({ encoding })`), `sdk/ts/binary.ts` (emitted verbatim from
  self-contained `src/protocol/binary.ts` with only the type import path
  rewritten), `sdk/ts/WorldClient.ts` (typed client with entity cache, events,
  automatic `requestId`, optional `encoding: "binary"` negotiation/framing),
  `sdk/godot/WorldProtocol.gd` + `sdk/godot/WorldClient.gd` (Godot 4
  `WebSocketPeer` client, buffering packets before emitting close so reject
  frames are not lost; binary encoding constants + optional `encoding` arg on
  `build_hello`, no Godot binary codec), and `sdk/csharp/WorldProtocol.cs`
  (constants + JSON builders incl. optional `encoding` arg, no C# binary
  codec). The Godot files are also written byte-identically into the
  self-contained `examples/godot/sdk/` example project. `pnpm sdk:gen` writes
  all 8 files; `pnpm sdk:check` fails when checked-in files are stale (tested
  in `tests/sdk-codegen.test.ts` and `tests/godot-example.test.ts`). Never
  hand-edit `sdk/` or `examples/godot/sdk/`.
- Any breaking protocol change requires bumping `PROTOCOL_VERSION`, updating
  manifest + generator, regenerating the SDKs, and updating `docs/protocol.md`.
  Additive optional v2 fields (such as `hello.transferTicket` / the `transfer`
  event) are documented in `docs/protocol.md`, added to manifest limits/reasons
  and regenerated into all SDKs.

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

- No client prediction / lag compensation; no Udp/WebRTC. JSON remains the
  default wire encoding; the optional per-connection binary codec is additive
  in protocol v2 (see "Bandwidth accounting and optional binary wire encoding").
- Accounts are local file-backed (`AccountService`, opt-in via `ACCOUNTS_FILE`)
  with built-in RBAC for gameplay commands (`player`/`observer`/`admin`) and
  ops admin routes, but no OAuth/SSO or password login; TLS termination remains
  a deployment/proxy concern.
- Multi-process hosting exists via `ShardSupervisor` + `ShardRouter` (static
  world-to-shard map, worker restart supervision, cross-shard transfer handoff),
  but there is no dynamic shard rebalancing/live world migration, and
  cross-world transfer only moves one participant's owned entity between worlds
  with the same game id and compatible persisted components (no full-world
  migration or cross-game conversion).
- Offline evolution is closed-form through the optional `advanceOffline` hook
  (tick advances by capped wall-clock elapsed time); there is no per-tick replay
  or full offline simulation.
