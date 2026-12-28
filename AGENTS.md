# AGENTS.md

Persistent, headless, multi-participant world server. Clients (Godot, web, bots) are external and speak a versioned protocol. There is **no rendering**, **no JSON content DSL**, and **no visual editor** in this repo. Game logic is code-first TypeScript.

## Product goal

**An independent, continuously running, saveable/restorable virtual world that multiple participants can join at the same time.**

Design baseline: `docs/design.md`. Wire protocol: `docs/protocol.md`.

## Non-negotiables

- **Code-first game logic.** Game modules in `games/<name>/` define components, systems, commands and hooks as TypeScript. Do not add JSON config loaders, config schema DSLs, editor metadata or registries of game nouns.
- **Kernel stays game-agnostic.** `src/core`, `src/protocol`, `src/server`, `src/persistence`, `src/game` must not contain gameplay concepts (items, combat, quests, needs, specific map generators, etc.). Game-specific code goes in `games/<name>/`.
- **The world is authoritative.** Clients send `command` messages; the server validates envelopes, rate-limits commands and runs systems on fixed ticks. Never trust client positions or free-form mutations.
- **Server is headless and transport-neutral.** `WorldServer` depends on `ClientConnection`, not on sockets. The WebSocket gateway in `src/server/ws-gateway.ts` is only an adapter.
- **Persistence is fail-fast.** A corrupt, legacy-version or mismatched snapshot must throw (`SnapshotValidationError` / `Error`) and never be silently replaced with a fresh world (backups are rotated on save but loading never auto-falls back from a corrupt primary). Bump snapshot version / protocol version on incompatible changes; do not keep legacy compatibility code unless explicitly requested. Auto-saves coalesce rather than queuing unbounded snapshots; `FileWorldStore` backups default to 1 (`.bak.N`) and `SqliteWorldStore` keeps history (`node:sqlite`, experimental warning on import).
- **Replicated/persisted component values and `gameState` must be JSON-serializable plain data.** Serializer throws otherwise.
- **Replication/persistence policy is explicit** via `defineComponent(name, { replicated: true | "owner" | false, persist?: boolean })`. Visibility: AOI radius in same `space` + global entities (no transform) + own bound entity; `"owner"` components are only sent to the owning participant. `persist: false` omits transient server-only state (e.g. input intents) from snapshots.
- **Determinism where it matters.** Simulation uses fixed `dtMs = 1000 / tickRate` and world tick; avoid wall-clock time in game systems. Use `ctx.dtMs` / `ctx.tick`.
- **Ask before adding dependencies.** Current runtime deps: `ws`, `zod`; tests/dev: TypeScript, tsx, vitest.
- **ESM + TypeScript strict.** Relative imports MUST include the `.js` extension (`import { World } from "../core/world.js"`).
- **Docs drift is a bug.** When you change protocol/persistence semantics, update `docs/protocol.md` / `docs/design.md` / this file in the same change. Protocol changes also require bumping `PROTOCOL_VERSION`, updating `src/protocol/manifest.ts` + `scripts/generate-sdk.ts`, running `pnpm sdk:gen`, and passing `pnpm sdk:check`. Never hand-edit files under `sdk/`.
- **Commit and push** working increments to the `rewrite` branch (remote `origin`).

## Layout

```
src/core/         World, entities, typed components, transforms, spatial hash, logger
src/game/         GameDefinition / GameContext / SessionInfo contracts (code-first game API)
src/protocol/     Wire messages, zod inbound validation, manifest (single source for SDK gen)
src/persistence/  Snapshot serialize/validate/restore, MemoryWorldStore, FileWorldStore (backups), SqliteWorldStore (node:sqlite)
src/server/       WorldServer, WorldHost (ticker + autosave), WsGateway, WorldManager/WorldGateway (multi-world), OpsServer, auth
games/demo/       Minimal sample game (movement, orbs, score)
games/survival/   Survival Island validation game (code-first TS; spec in docs/survival-validation.md)
clients/web/      Single-file browser reference client (no build step)
sdk/              AUTO-GENERATED TS / Godot GDScript / C# protocol SDKs — edit scripts/generate-sdk.ts + manifest, never edit sdk/ by hand
agents/           MCP stdio agent server (AI participants: world_status/observe/command/wait)
tests/            Vitest suites (kernel unit/in-memory/WS e2e + tests/survival + SDK/MCP/stability)
docs/             design.md, protocol.md, sdk.md, agent-mcp.md, survival-validation.md
scripts/          smoke-client.ts, generate-sdk.ts, load-test.ts, restore-backup.ts
```

## Core model cheat sheet

- `ComponentType<T>` = frozen token from `defineComponent`. World stores components in `Map`s; no bitECS/SoA hacks.
- Entities: monotonic ids, `kind`, optional unique `ownerKey` (participant key), optional 2D `transform {x,y,space}`.
- Transform entities are spatial; entities without transform are global (replicated to everyone unless filtered).
- Sessions are bound to at most one entity; `ctx.bindEntity(sessionId, eid)` sets `ownerKey = participantKey`. Entities persist and auto-rebind by `ownerKey` on reconnect/restart unless the game destroys them. Optional `authenticate` hook validates `hello.token` before joining and may override the participant key; tokens are never logged. Commands may carry `requestId` to get a `commandResult` (`ok`/`error`: `rate_limited`, `unknown_command`, `handler_error`); without it legacy behavior applies.
- Tick order: `world.advanceTick()` → drain queued commands → game systems in order → reconcile destroyed bound entities → per-client delta sync.
- Offline evolution: `WorldHostOptions.offlineProgress` advances the tick by capped wall-clock elapsed time after snapshot restore and calls optional `GameDefinition.advanceOffline(world, ctx)` (closed-form, no events, hook errors reject startup); entrypoint enables it via `OFFLINE_CATCHUP`/`OFFLINE_MAX_HOURS`. The survival game implements it in `games/survival/offline.ts`.
- AI participants join as normal clients: `agents/mcp-server.ts` wraps generated TS `WorldClient` in a stdio MCP server (`pnpm agent:mcp`); docs in `docs/agent-mcp.md`.
- Interest/state sync: per-entity replicated wire version; per-session last-sent version; first state `full: true`, later delta `upsert`/`remove`; `events` attached to the next state. See `docs/design.md` §Visibility.

## Workflow

```bash
pnpm test        # vitest run (all suites)
pnpm typecheck   # tsc --noEmit
pnpm build       # tsc emit to dist/
pnpm sdk:check   # generated SDK files match manifest/generator
pnpm load:test   # manual WebSocket load test (see scripts/load-test.ts --help)
pnpm agent:mcp   # MCP stdio agent participant server (docs/agent-mcp.md)
pnpm dev         # run server with tsx watch
pnpm start       # run server (GAME=survival default; WORLDS=... for multi-world)
```

Checks expected before committing: `pnpm test`, `pnpm typecheck`, `pnpm build`, and `pnpm sdk:check` for protocol changes (CI runs the same on Node 22 + pnpm 11; see `.github/workflows/ci.yml`). `tests/stability.test.ts` covers soak/fuzz/crash-recovery/AOI scale/multi-world; keep tests deterministic and fast, use `silentLogger()`.

## Extension pattern (new game)

Create `games/<name>/index.ts` exporting `defineGame({ id, components, systems, commands, onCreate, onJoin, onLeave, saveState, restoreState })`. Read `games/demo/index.ts` as the reference. Wire it in `src/main.ts` or a new entry script; never add game specifics to `src/`.
