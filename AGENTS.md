# AGENTS.md

Persistent, headless, multi-participant world server. Clients (Godot, web, bots) are external and speak a versioned protocol. There is **no rendering**, **no JSON content DSL**, and **no visual editor** in this repo. Game logic is code-first TypeScript.

## Product goal

**An independent, continuously running, saveable/restorable virtual world that multiple participants can join at the same time.**

Design baseline: `docs/design.md`. Product principles and handoff checklist: `docs/principles.md`. Wire protocol: `docs/protocol.md`.

## Non-negotiables

- **Code-first game logic.** Game modules in `games/<name>/` define components, systems, commands and hooks as TypeScript. Do not add JSON config loaders, config schema DSLs, editor metadata or registries of game nouns.
- **Kernel stays game-agnostic.** `src/core`, `src/protocol`, `src/server`, `src/persistence`, `src/game` must not contain gameplay concepts (items, combat, quests, needs, specific map generators, etc.). Game-specific code goes in `games/<name>/`.
- **The world is authoritative.** Clients send `command` messages; the server validates envelopes, rate-limits commands and runs systems on fixed ticks. Never trust client positions or free-form mutations.
- **Server is headless and transport-neutral.** `WorldServer` depends on `ClientConnection`, not on sockets. The WebSocket gateways are adapters; outbound sends go through `sendWithBackpressure` (`maxBufferedBytes`, default 2 MiB) so slow clients are terminated instead of buffering without bound.
- **Secrets stay hashed/unlogged.** `AccountService` stores only SHA-256 token hashes, returns plaintext tokens once (create/rotate), and blocks disabled accounts; `AUTH_TOKEN`, `ADMIN_TOKEN`, hello tokens and account tokens must never appear in logs/responses. Ops admin account routes require `ADMIN_TOKEN`.
- **Persistence is fail-fast.** A corrupt, legacy-version or mismatched snapshot must throw (`SnapshotValidationError` / `Error`) and never be silently replaced with a fresh world (backups are rotated on save but loading never auto-falls back from a corrupt primary). Bump snapshot version / protocol version on incompatible changes; do not keep legacy compatibility code unless explicitly requested. Auto-saves coalesce rather than queuing unbounded snapshots; `FileWorldStore` backups default to 1 (`.bak.N`) and `SqliteWorldStore` keeps history (`node:sqlite`, experimental warning on import).
- **Replicated/persisted component values and `gameState` must be JSON-serializable plain data.** Serializer throws otherwise.
- **Replication/persistence policy is explicit** via `defineComponent(name, { replicated: true | "owner" | false, persist?: boolean })`. Visibility: AOI radius in same `space` + global entities (no transform) + own bound entity; `"owner"` components are only sent to the owning participant. `persist: false` omits transient server-only state (e.g. input intents) from snapshots.
- **Determinism where it matters.** Simulation uses fixed `dtMs = 1000 / tickRate` and world tick; avoid wall-clock time in game systems. Use `ctx.dtMs` / `ctx.tick`.
- **Ask before adding dependencies.** Current runtime deps: `ws`, `zod`; tests/dev: TypeScript, tsx, vitest. Local secrets/config belong in gitignored `.env` (auto-loaded by `src/main.ts`; `.env.example` documents keys like `TOWN_AI_*`); never commit `.env` or log secrets.
- **Roadmap:** `docs/roadmap.md` is the working checklist; mark items done only after tests/docs/commit are pushed.
- **ESM + TypeScript strict.** Relative imports MUST include the `.js` extension (`import { World } from "../core/world.js"`).
- **Docs drift is a bug.** When you change protocol/persistence semantics, update `docs/protocol.md` / `docs/design.md` / this file in the same change. Protocol changes also require bumping `PROTOCOL_VERSION`, updating `src/protocol/manifest.ts` + `scripts/generate-sdk.ts`, running `pnpm sdk:gen`, and passing `pnpm sdk:check`. Never hand-edit files under `sdk/`.
- **Commit and push** working increments to the `rewrite` branch (remote `origin`).

## Layout

```
src/core/         World, entities, typed components, transforms, spatial hash, logger
src/game/         GameDefinition / GameContext / SessionInfo contracts (code-first game API)
src/protocol/     Wire messages, zod inbound validation, manifest (single source for SDK gen)
src/persistence/  Snapshot serialize/validate/restore, MemoryWorldStore, FileWorldStore (backups), SqliteWorldStore (node:sqlite)
src/server/       WorldServer, WorldHost (ticker + autosave), WsGateway/WorldGateway + backpressure, WorldManager, ShardRouter/ShardSupervisor + cross-world transfer, OpsServer, auth, accounts, RBAC
games/demo/       Minimal sample game (movement, orbs, score)
games/survival/   Survival Island validation game (code-first TS; spec in docs/survival-validation.md)
games/town/       Town validation game: 50 residents + wildlife/domestic animals, behavior-tree/AI brains, A* paths, NPC house construction/dynamic homes (docs/town.md, docs/town-construction.md)
clients/web/      Single-file browser reference client (survival)
clients/town/     Single-file live town dashboard (map/roster/details/chat)
clients/observer/ Single-file interactive world-evolution trace dashboard (docs/evolution-trace.md)
examples/godot/   Godot 4 example client project (self-contained; SDK copies under examples/godot/sdk are generated by sdk:gen)
examples/traces/  Recorded evolution trace(s) for the observer dashboard
sdk/              AUTO-GENERATED TS / Godot GDScript / C# protocol SDKs — edit scripts/generate-sdk.ts + manifest, never edit sdk/ by hand
agents/           MCP stdio agent server (AI participants: world_status/observe/command/wait)
tests/            Vitest suites (kernel unit/in-memory/WS e2e + tests/survival + tests/town + SDK/MCP/autopilot/live-trace/stability)
docs/             design.md, protocol.md, sdk.md, agent-mcp.md, autopilot.md, survival-validation.md, town.md, town-human-lifecycle.md, town-memory-relationships.md, town-economy.md, town-interiors-housing.md, town-interaction.md, town-hazards.md, town-llm.md, town-construction.md, evolution-trace.md, accessibility.md, deployment.md, roadmap.md
scripts/          smoke-client.ts, generate-sdk.ts, load-test.ts, soak-test.ts, restore-backup.ts, world-evolution-sim.ts, town-sim.ts, observer-server.ts, autopilot.ts, town-autopilot.ts, serve-shards.ts
Dockerfile        Multi-stage production image (Node 22 slim, non-root, /data volume, healthcheck)
docker-compose.yml Compose service (world + world-data volume, ops on host loopback)
```

## Core model cheat sheet

- `ComponentType<T>` = frozen token from `defineComponent`. World stores components in `Map`s; no bitECS/SoA hacks.
- Entities: monotonic ids, `kind`, optional unique `ownerKey` (participant key), optional 2D `transform {x,y,space}`.
- Transform entities are spatial; entities without transform are global (replicated to everyone unless filtered).
- Sessions are bound to at most one entity; `ctx.bindEntity(sessionId, eid)` sets `ownerKey = participantKey`. Entities persist and auto-rebind by `ownerKey` on reconnect/restart unless the game destroys them. Optional `authenticate` hook validates `hello.token` before joining and may override the participant key; tokens are never logged. Commands may carry `requestId` to get a `commandResult` (`ok`/`error`: `rate_limited`, `unknown_command`, `handler_error`); without it legacy behavior applies.
- Tick order: `world.advanceTick()` → drain queued commands → game systems in order → reconcile destroyed bound entities → per-client delta sync. Each connection has an inbound frame budget `maxMessagesPerTick` (default 128): exceeding it sends `message_flood`, leaves the session, and closes 1008; counters reset every `step()`. Snapshot validation supports `clone: false` for save paths (same rules, no redundant deep clone).
- Offline evolution: `WorldHostOptions.offlineProgress` advances the tick by capped wall-clock elapsed time after snapshot restore and calls optional `GameDefinition.advanceOffline(world, ctx)` (closed-form, no events, hook errors reject startup); entrypoint enables it via `OFFLINE_CATCHUP`/`OFFLINE_MAX_HOURS`. The survival game implements it in `games/survival/offline.ts`.
- AI participants join as normal clients: `agents/mcp-server.ts` wraps generated TS `WorldClient` in a stdio MCP server (`pnpm agent:mcp`); docs in `docs/agent-mcp.md`. A scripted autonomous survival participant (`scripts/autopilot.ts`, `pnpm agent:auto`) uses the same SDK/WebSocket path; docs in `docs/autopilot.md`.
- Evolution traces (JSONL) are produced by the headless lab (`pnpm sim:world --record`, shared builder in `games/survival/trace.ts`) and optionally by a live server (`TRACE_RECORD_PATH` / `TRACE_SAMPLE_EVERY`, wired from `src/main.ts` through the game-agnostic `WorldHost` `onAfterStep` hook); the observer (`pnpm serve:observer`, live tail via `/api/trace`) replays or follows them. See `docs/evolution-trace.md`.
- Town validation game (`games/town/`): deterministic fixed-tick town sim (defaults `TOWN_RESIDENT_COUNT=50`, `TOWN_WILDLIFE_COUNT=100`, `TOWN_DOMESTIC_COUNT=60`, `TOWN_MUTATION_RATE=0.05`; rich 128×128 map with 17 tile types/deep forest/meadow/wetland/rock/orchard/trails and 17 named regions, 33 baseline buildings, 18 POIs/51 baseline places, view radius 192, A* pathfinding, behavior-tree resident brains + OpenAI-compatible external AI service `TOWN_AI_*` incl. `TOWN_AI_REASONING_EFFORT` and Go endpoint headers with BT fallback, animals with diploid 9-locus genomes, lifecycle mating/pregnancy/mutation/births, old-age/starvation/predation deaths and no magical restock, shared six-base animal behaviors (rest/forage/move/flee/pursue/social) with finite local patch foraging/switch and heritable foraging strategy, per-biome `TownForage` carrying capacity, heritable resident temperament genome, full human lifecycle (aging child/teen/adult/elder, courtship/marriage, pregnancy/birth with inherited genome + Chinese names, old-age death, home/job succession; `TOWN_HUMAN_*`/`TOWN_GESTATION_DAYS`), bounded long-term memory/relationship edges/skills (episodic memory ≤24, directed relationships ≤24 with friends/rivals, 12 role skills) feeding behavior/emotions/AI/offline, closed economy loop (wallets, conserved money, wages/taxes/treasury, shared pantries and meal purchases, 14 goods, 16 crop plots, production recipes, shop/market prices, bounded caravan trade; `docs/town-economy.md`), building interiors/housing layer (`TownInteriors`, visitor `enter`/`exit`, 33 baseline interiors/room layouts/access hours/capacities/services + dynamic constructed homes, home tiers 4/6/8, furniture/upgrades conserved via economy, comfort effects on rest/hygiene/emotions, lifecycle capacity/overcrowding, offline maintenance; `docs/town-interiors-housing.md`), NPC need-driven house construction (`TownConstruction`, `construction.ts`/`homes.ts`: daily 07:00 demand on overcrowding/headroom≤6/density >3 per home, deterministic reachable grass/meadow sites near spawn (≤24 trials), conserved treasury → market 3-timber + carpentry 20-coin funding with density-only timber import and upgrade kit holdback, builder BT branch `build-site`/activity `building`/goal `build` 07:00–19:00 progress, deterministic subset household move (nuclear5/single-parent+4/orphan cohorts, spouse/courtship pair preservation, no overcrowded-home bypass)/exact pantry split/dynamic tier-1 interiors, active construction sites excluded from non-builder destination candidates, `mapDelta` start/complete broadcasts recorded as history/trace events with recorder meta-map rebuild, `construction` history category, offline freeze/restore map sync; `docs/town-construction.md`), visitor interaction layer (`VisitorProfile` wallet/inventory/standing, conserved trade/gift at venues, deterministic contextual Chinese `talk` dialogue, `ResidentVisitorBonds`, daily deterministic quests via `quest` command; `docs/town-interaction.md`), seasons/extreme-weather hazards (`TownHazards` 32-day year, heatwave/drought/coldsnap/flood), resident illness/clinic health (`ResidentHealth`/`TownHealth`, doctor care, conserved fees, rare illness deaths), guard security/incidents (`TownSecurity` theft/dispute/accident/predator sighting, patrols/prevention/resolution); `docs/town-hazards.md`), deeper LLM bridge (admin `ai` runtime control via RBAC, enriched observations, validated multi-step `ResidentAIPlan`, token/budget accounting, circuit breaker, reload-from-env, live smoke; `docs/town-llm.md`), local ecology/hydrology/exposure (`TownEcology` 64×64 soil cells + one rooted patch/tile with 240 wake slots/day, local grazing/decomposition/reseeding, crop soil coupling, `TownExposure` wet/air/drowning across residents/visitors/animals, `ecology` compact view; `docs/town-ecology.md`), timed action adjudication (`TownWork`: start without reservation, completion revalidation, interrupts, deterministic contention, `work` command; `docs/town-work.md`), external per-resident controller channel (`controller` RBAC role + `controllerCommands` allowlist + optional `CONTROLLER_TOKEN`, `control` attach/poll/decide/release/status with offer deadlines/stale rejection, validated plans via `applyAiDecision`/`applyAiPlan`; `pnpm town:controller`, `docs/town-control.md`), configurable time scale (`TOWN_TICKS_PER_DAY` default 2400; `TICK_RATE=20 TOWN_TICKS_PER_DAY=1728000` = smooth 20 Hz + 1:1 real-time 24 h days, all per-tick rates/durations scaled), daily history directories + replayable event stream (`TOWN_HISTORY*` env, game-agnostic `DailyHistoryArchive` in `src/server/daily-history.ts`, `games/town/history.ts` recorder, `WorldServer.onGameEvent` tap, observer `?history=` day selector/event panel), deterministic preferences/traits and dynamic basic emotions fear/joy/anger/sadness/disgust shared by all creatures, snapshot/offline hooks; `pnpm sim:town` headless lab). The kernel stays generic; entrypoint wiring lives in `src/main.ts`. See `docs/town.md` and `docs/town-construction.md`.
- Interest/state sync: per-entity replicated wire version; per-session last-sent version; first state `full: true`, later delta `upsert`/`remove`; `events` attached to the next state. See `docs/design.md` §Visibility.

## Workflow

```bash
pnpm test        # vitest run (all suites)
pnpm typecheck   # tsc --noEmit
pnpm build       # tsc emit to dist/
pnpm sdk:check   # generated SDK files match manifest/generator
pnpm load:test   # manual WebSocket load test (see scripts/load-test.ts --help)
pnpm sim:world   # headless long-run world evolution lab (scripts/world-evolution-sim.ts --help)
pnpm sim:town    # headless town simulation lab (scripts/town-sim.ts --help; docs/town.md)
pnpm serve:client  # static server for clients/web (5173; survival)
pnpm serve:town    # static server for clients/town (5175; town dashboard)
pnpm serve:observer # static + live-tail observer server (default 127.0.0.1:5174; docs/evolution-trace.md)
pnpm agent:mcp   # MCP stdio agent participant server (docs/agent-mcp.md)
pnpm agent:auto  # scripted autonomous survival WebSocket participant (docs/autopilot.md)
pnpm dev         # run server with tsx watch
pnpm start       # run server (GAME=survival default; WORLDS=... for multi-world; TRACE_RECORD_PATH optional live trace)
pnpm serve:shards # multi-process sharded worlds behind ShardRouter + one-time-ticket cross-world transfer (SHARD_* env)
```

Checks expected before committing: `pnpm test`, `pnpm typecheck`, `pnpm build`, and `pnpm sdk:check` for protocol changes (CI runs the same on Node 22 + pnpm 11; see `.github/workflows/ci.yml`). `tests/stability.test.ts` covers soak/fuzz/crash-recovery/AOI scale/multi-world; keep tests deterministic and fast, use `silentLogger()`.

## Extension pattern (new game)

Create `games/<name>/index.ts` exporting `defineGame({ id, components, systems, commands, onCreate, onJoin, onLeave, saveState, restoreState })`. Read `games/demo/index.ts` as the reference. Wire it in `src/main.ts` or a new entry script; never add game specifics to `src/`.
