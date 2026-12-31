# Persistent World Server

A headless, authoritative, persistent virtual-world server kernel that multiple participants can join simultaneously. Game logic is written in **code-first TypeScript**; there is no rendering layer, no JSON content DSL, and no visual editor.

Product goal: **an independent, continuously running, saveable/restorable virtual world that multiple participants join at the same time.**

## What is in the box

- **Code-first world model** — entities with monotonic ids, typed components (`defineComponent`), optional 2D transforms, unique owner keys, spatial hash queries. No ECS library required.
- **Authoritative fixed-tick simulation** — drift-compensated ticker, queued client commands with per-tick budgets, ordered game systems, isolated error handling; per-connection inbound frame flood limit (`maxMessagesPerTick`, default 128 → `message_flood` + close 1008), outbound slow-client backpressure (`maxBufferedBytes`, default 2 MiB → terminate) and save-path snapshot validation without redundant deep cloning.
- **Multi-participant sessions** — `hello`/`welcome` handshake, guest keys, duplicate-key rejection, entity ownership binding (`ownerKey`), reconnect/resume after restart, `onJoin`/`onLeave` hooks; optional read-only observer sessions (`hello.observer: true` + `camera`) stream public AOI state with no entity, no visitor/player count, forbidden commands and zero snapshot impact (additive v2; `docs/protocol.md` §2.3).
- **Interest management & delta sync** — per-client AOI filtering (same `space`, `viewRadius`), global entities, own entity always visible, `"owner"`-only components, per-entity versioning, first-state `full` + subsequent `upsert`/`remove`/`events`. Clients can negotiate `hello.deltaComponents` to receive per-component delta upserts (only changed components/transform, `removedComponents`/`removedTransform` tombstones, complete entities for newly visible ones) and merge them into cached entities; component `replicateEveryTicks` cadence coalesces fast-changing view fields (`AnimalLifecycle` every 10 ticks) and WebSocket `permessage-deflate` compression is enabled by default — on the town demo this cuts steady wire traffic from ≈5.5 MB/s to ≈47 KB/s (~11.5 KB/tick raw, max ≈62 KB cadence frame) while the TS/Godot SDKs and browser clients negotiate/merge automatically; legacy sessions keep whole-entity upserts.
- **Versioned wire protocol v2** — JSON over WebSocket text frames (default) plus opt-in **binary frame encoding**: client sends JSON `hello` with `encoding: "binary"` and both directions switch to a compact length-delimited codec (LEB128 varints, string table, strict bounded decoder) that cuts full-state bytes ~58–84% and survival deltas ~43–77% (TS SDK `encoding` option; Godot/C# get manifest constants); transport-neutral `WorldServer` core; optional `hello.token` auth hook (`AUTH_TOKEN`), per-command `requestId` + `commandResult` acknowledgements; per-session outbound bandwidth metrics (`GET /status.bandwidth`, `pws_traffic_*`); full spec in [`docs/protocol.md`](docs/protocol.md). **Hot runtime config**: allowlisted settings (`slowTickMs`, `slowTickCooldownMs`, `slowTickTopSystems`, `viewRadius`, `maxCommandsPerTick`, `maxMessagesPerTick`) reload via `POST /admin/config/reload`, programmatic APIs, or `SIGHUP` (allowlisted `.env` keys) with atomic validation and audit.
- **Multi-world hosting & multi-process sharding** — `WorldManager` runs several `WorldHost`s in one process; `WorldGateway` routes a single WebSocket port by URL path (`/worlds/<worldId>`) with per-world/total connection caps and heartbeat; entrypoint supports `WORLDS="alpha:survival,beta:demo"`. For scale, `pnpm serve:shards` (`scripts/serve-shards.ts`) supervises worker processes partitioned by `WORLDS` + `SHARD_COUNT`/`SHARD_PORTS`, fronts them with `ShardRouter` (path→shard WebSocket proxy, `/health`, 404/502 for unknown/unreachable worlds, restart/backoff supervision) and enables **cross-world participant transfer** with state handoff: one owned entity's persisted components move via one-time hashed TTL ticket (`hello.transferTicket`, source `transfer` event + close `4002`), preserving inventory/position/components across worlds/shards of the same compatible game. Admin endpoint `POST /admin/transfer` and kernel APIs (`WorldServer`/`WorldHost`/`WorldManager.requestParticipantTransfer`). See `docs/design.md` §Sharding and cross-world transfer, `docs/protocol.md` and `docs/deployment.md`.
- **Persistent accounts** — optional `ACCOUNTS_FILE` enables per-participant accounts (`AccountService`): random bearer tokens stored only as SHA-256 hashes, roles, disable/enable, rotate/delete; tokens resolve to stable `participantKey = account name`; managed via Ops admin endpoints (`/admin/accounts...`).
- **Generated client SDKs** — single protocol manifest + `scripts/generate-sdk.ts` emits TypeScript (`sdk/ts`), Godot GDScript (`sdk/godot`) and C# protocol helpers (`sdk/csharp`); `pnpm sdk:gen` / `pnpm sdk:check` guard drift. See [`docs/sdk.md`](docs/sdk.md).
- **AI agent participants (MCP)** — dependency-free stdio MCP server (`agents/mcp-server.ts`) using the TS SDK: AI agents join as real participants with tools `world_status`, `world_observe`, `world_map`, `world_content`, `world_command`, `world_wait` for both Survival Island and the town (town-aware map ASCII/window, content summary, entities/commands). See [`docs/agent-mcp.md`](docs/agent-mcp.md).
- **Autonomous bots** — `pnpm agent:auto` (`scripts/autopilot.ts`) plays survival (explores, gathers, eats, crafts, flees predators); `pnpm agent:town` (`scripts/town-autopilot.ts`) joins the town as a visitor, BFS-navigates walkable tiles, visits places/POIs/regions, chats and reports observe/summary JSON. See [`docs/autopilot.md`](docs/autopilot.md).
- **Offline world evolution** — restoring a snapshot with `offlineProgress` advances the tick by elapsed wall-clock time (capped, default 24h) and calls the game's closed-form `advanceOffline` hook; the survival game evolves seasons/weather/crops/resources/campfires/corpses/wildlife accordingly while player vitals pause.
- **Persistence** — snapshot document v2 with ordered structural migrations (`v1→v2`), strict validation (`zod`), world/game id checks, fail-fast on corrupt or mismatched saves, versioned storage container with async gzip compression (`SNAPSHOT_COMPRESSION=gzip` default, ~6× smaller; `none` supported; legacy raw JSON auto-detected), atomic temp+fsync+rename writes with rotating `.bak.N` backups and crash-leftover cleanup (`FileWorldStore`), SQLite backend with history (`SqliteWorldStore`, Node built-in `node:sqlite`), in-memory store for tests, single-flight background auto-save with coalescing and final graceful flush (`WorldHost`, `getSaveStatus()`), `persist: false` transient components, optional `saveState`/`restoreState` game hooks.
- **Survival Island validation game** (`games/survival`) — deterministic 64×64 island, gathering, 8-slot inventory, crafting, campfire placement, hunger/thirst/health, combat, boar/wolf AI, day/night cycle, death/respawn, chat, closed-loop vegetation ecology with weather coupling, herd migration and wildlife disease outbreaks (offline-exact), world scaling, live traces and full persistence/reconnect; per-participant quest chains (`quest`), 12 achievements, two factions with reputation/daily supply (`faction`), plus quest/achievement/faction panels in the web client. Spec: [`docs/survival-validation.md`](docs/survival-validation.md).
- **Town validation game** (`games/town`) — realistic small-town stress test of the project: **128×128** town map with **17 tile types and rich named regions** (deep forest ~19% + forest ~12% = ~31% wooded: North Great Woods, East Great Woods with Hilltop Ridge & East Meadow, Old Oak Woods, South Grove; ~9% meadow regions; ~4.5% wetlands incl. Reed Marsh with boardwalk; lake/pond park; rock ridge; orchard; trails; farmlands/pasture; river valley; town center; 33 buildings, 18 POIs, 51 places, 17 named region rectangles, default view radius 192), **50 residents** by default (1..200 configurable) with 17 roles, households, A* commuting, needs (hunger/thirst/energy/social/hygiene), human-like daily/weekend schedules, weather/shelter behavior and social encounters. Residents now live a full **human lifecycle** (`ResidentLifecycle`, `ResidentFamily`, `TownDemography`): deterministic sex/age foundations, aging through child→teen→adult→elder (genome-scaled lifespan, default ~42–80 sim days), courtship→marriage (same-home blending, spouse/children links), pregnancy with persisted father genome→birth of named Chinese-heritage `rNN` residents with Mendelian-inherited temperament genome + mutation, old-age death with spouse/family/home updates, and deterministic home/job succession that keeps essential roles staffed (30d: 50→66 pop, 22 births/6 deaths/26 marriages; 60d: 45 pop, 41 births/46 deaths/36 marriages, generations 0–2; no missing worker roles, invariants clean; default 5d stays ~50 residents). Env overrides: `TOWN_HUMAN_LIFESPAN_DAYS`, `TOWN_GESTATION_DAYS`, `TOWN_HUMAN_CHILD_DAYS`, `TOWN_HUMAN_TEEN_DAYS`, `TOWN_HUMAN_COURTSHIP_DAYS`. Details: `docs/town-human-lifecycle.md`. Residents also have a bounded **long-term social/cognitive layer** (`ResidentMemory` ≤24 episodic records with valence/importance/consolidation/forgetting, `ResidentRelationships` ≤24 directed edges with familiarity/trust/affection/conflict driving friends/close friends/rivals, dynamic encounter appraisal, grief and decay, plus `ResidentSkills` across 12 role skills with practice/diminishing returns/teaching/skill-aware job succession and work/social outcomes). Memories/relationships/skills feed behavior, emotions, AI observations and offline aging (capped), and stats (`memoriesRecorded`, `friendshipsFormed`, `conflicts`, `skillLevelUps`, edge counters) + relationship status events. Details: `docs/town-memory-relationships.md`. The town also runs a closed **economy loop**: per-resident wallets + strict money conservation (wallets + market + workplaces + treasury + external == initial ≈2,697 coins), work-shift wages scaled by attendance and skill with 15% income tax/subsidies/pensions/child benefits/birth gifts/estates, shared household pantries with home meals vs tavern/bakery/shop purchases (relief safety net, no negative wallets), 14 goods, 16 weather-sensitive farmland crop plots (plant/grow/ripe/harvest by farmers; 8-day season + rain/storm modifiers), 7 workplace production chains (grain→flour→bread, meals/ale, wool→cloth→clothes, timber→furniture, eggs/milk/wool, fish), shops/market stock + bounded supply-demand prices, and a daily external caravan (surplus export / shortage import under caps). Memory/AI/offline/lifecycle integrated (`docs/town-economy.md`). All **33 buildings have interiors** (`TownInteriors`, content `interiors`/`interiorLayouts`: room layouts, access/open hours, capacities, services) with visitor `enter {buildingId}`/`exit` commands (door proximity, opening hours, public/private/staff checks, capacity, scoped `interior` enter/exit/failure notices; movement ignored indoors; `VisitorIndoor` persists); resident indoor occupancy + service capacities gate tavern/bakery meals and clinic/library/school seats; **housing expansion**: 18 homes with tier 1–3 capacity 4/6/8, comfort/cleanliness/condition, furniture (beds/tables/decor bought via economy: furniture/cloth), upgrades (coins + market timber → conserved market/carpentry/treasury transfers), cleaning/repairs, comfort effects on rest energy/hygiene/joy/emotions, lifecycle home-capacity/overcrowding/upgrades/inheritance, AI home/interior observations and offline maintenance. 30d lab: tiers 5/5/8, avg comfort 85.5, 21 upgrades/75 furniture/43 cleanings/17 repairs, money conserved, invariants zero, ~2.30 ms/tick (`docs/town-interiors-housing.md`). **Visitor interaction layer** (2.3): visitor profile with wallet (initial 30 coins funded from external balance, conserved identity now includes visitor wallets), goods inventory (9/stack, 24 total), standing and stats; `talk {residentId|name, topic}` (greet/work/family/town/mood/quest/help) yields deterministic ≤240-char Chinese contextual dialogue from live role/mood/needs/family/home/skills/bonds/memories/weather, updates resident memory/emotion and bounded `ResidentVisitorBonds` (≤8 per resident); `trade {action: buy|sell|gift|list, goodId, qty, ...}` at public venues (inside + open hours; carpentry door) with conserved money/stock flows, shop markup/wholesale + market reserve rules, or gifted goods into household pantry raising bonds/joy; `quest {list|accept|abandon|turnin}` with 3 deterministic daily offers from 7 templates (deliver goods, meet residents, visit places, market trade, help farmer, gift resident, town tour), max 3 active, progress from real talk/trade/gift/enter, coins paid by giver then treasury (conserved); scoped `dialogue`/`trade`/`quest` events, 7 `TownStats` visitor counters, offline bond decay; AI residents see interaction memories (`docs/town-interaction.md`). **Seasons, hazards, health & security** (2.4): 32-day year with four 8-day seasons + seasonal weather weights/temperature bands (`TownHazards`, `spring/summer/autumn/winter`, temp °C); deterministic hazards (`heatwave`, `drought`, `coldsnap`, `flood`; 1–3 days, severity 1–3, cooldown/grace) stressing crops/forage/market and changing needs/emotions/shelter behavior, with `town-hazard`/`town-season` events and hazard memories; per-resident `ResidentHealth` + `TownHealth` illness model (age/immunity/hygiene/season/hazard/household/workplace/indoor contact transmission, incubation→symptomatic→recovery, immunity, clinic treatment at `clinic` by doctor care skill — 3/day capacity, conserved 2-coin fee or free civic care, care skill speeds recovery; severe untreated illness can cause rare death via existing inheritance hooks, `cause:"illness"`); `TownSecurity` guard/incident system (`theft`, `dispute`, `accident`, `predator_sighting` rolled daily 18:00 with weekend/weather/hazard/crowding/guard coverage, guard prevention & skill-based delayed resolution, emotions/relationships/memories/minor injuries, guarded patrols, conserved theft loss to external balance); ill residents rest/visit clinic before work/school; AI observations/prompt guidance; offline bounded hazard/health/security handling; 10 new stats counters (`hazards, hazardDays, illnesses, recoveries, illnessDeaths, clinicVisits, incidents, incidentsResolved, incidentsPrevented, patrols`); 30d lab: 2.72 ms/tick, 525 KB snapshot, winter day 7 −5°C, 2 hazards/6 days, 14 illnesses/11 recoveries/0 deaths/5 clinic visits, security level 77, 3 incidents/3 resolved/1 prevented, money conserved, invariants zero (`docs/town-hazards.md`); **100 wildlife + 60 domesticated animals** (deer/rabbit/fox/wolf/bird/dog/cat/cow/sheep/chicken/horse) sharing six base behaviors (rest/forage/move/flee/pursue/social; existing wire labels grazing/pecking/wandering/resting/sleeping/fleeing/hunting/eating/following/patrolling/herding preserved), short behavior bouts, finite per-tile local forage patches that make hungry animals switch patch when the local tuft is depleted (ratio-improvement guard + failed-search backoff; wild animals free-roaming, livestock prefer live pasture with grass/meadow fallback), and species walk/run gaits. Every animal carries a persisted **diploid 9-locus genome** (`speed`, `fearfulness`, `sociability`, `metabolism`, `foraging`, `fertility`, `longevity`, `size`, `coat`) and **lifecycle** (sex, age/maturity/elder, satiety, persisted pregnancy with paternal genome, cooldowns): adults court and mate, litters inherit alleles with bounded mutation (`TOWN_MUTATION_RATE`), juveniles grow up, and deaths come from old age, starvation or predation — no magical daily restock. Foraging strategy (patch departure threshold, search/exploration radius, rest/forage bias, risk tolerance) is heritably derived from existing genome loci (no new gene schema) and selectable over generations. Per-tile **`TownEcology.plantBiomass`** patches (summarized by nine **`TownForage`** biome pools, weather-scaled daily regrowth, local grazing/hunting/pet feeding) regulate carrying capacity and exert selection. Residents carry a heritable **5-locus temperament genome** (`fearfulness`, `sociability`, `diligence`, `curiosity`, `metabolism`) biasing sensitivity, preferences, friend count and need decay (human births/aging are a later phase). Every creature also has deterministic **preferences** (`ResidentPreferences`/`AnimalPreferences`: favorite places, meal venues, weather, friends/prey, biome/rest/activity cycle/sociability) and dynamic **basic emotions** (`Emotions`: fear/joy/anger/sadness/disgust 0..100) that bias choices, fleeing/hunting, social/leisure/washing/shelter behavior and are included in AI observations; AI observations also include the resident temperament summary. Residents use a deterministic **behavior tree** by default; selected residents can be driven by an **external AI model** via an OpenAI-compatible HTTP endpoint (`TOWN_AI_*`) with validation, TTL, async polling, fallback to BT and secret redaction. Includes snapshot/offline support, `pnpm sim:town` headless lab and a live town dashboard. Full spec: [`docs/town.md`](docs/town.md).
- **Reference demo game** (`games/demo`) — minimal arena used by early kernel tests and as the smallest game-module example.
- **Browser reference clients** — single-file Canvas clients (no build step or dependencies) speaking protocol v2:
  - `clients/web/index.html` plays the survival game, including per-space ecology HUD and event logs.
  - `clients/town/index.html` is a live town dashboard: town map with buildings/POIs/weather day-night tint, 50 residents + animals rendered by species/role/activity, searchable roster and resident detail (role/home/work/brain/needs/AI directive), event/chat log, minimap-style pan/zoom/filters/follow-selected and WASD visitor movement.
- **Interactive evolution observer** (`clients/observer/index.html`) — single-file dashboard that loads recorded JSONL traces for both Survival Island (`pnpm sim:world --record`) and the town (`pnpm sim:town --record`): timeline play/pause/scrub/speeds, region maps (survival islands with tides/entities; town 128×128 17-tile map with regions/POIs/building + resident markers/hover + highlight filters for stage/married/high-skill/social), season/weather bands, population/resource/death/vegetation/disease charts for survival, and town cards/panels/charts for births/deaths/hunts/generations/forage/needs/emotions/activity/phenotype plus **lifecycle & society** (age stages, sex split, households/couples/pregnancies, resident generations histogram, memory totals/average/forgotten, relationship edges/friends/close friends/rivals/averages, skills averages/top skills) and **economy** (money supply/conservation ✓/⚠, account balances stack, wallets, price index/14-good price-stock table with change arrows, household food, crop stages, 15 counters, 9 linked charts incl. money/accounts/wallets/prices/goods/food/crops/flows) **interiors/housing** (avg tier/comfort/cleanliness/condition, tier counts, furniture, public building comfort, service usage, indoor occupants/overcrowding, 5 housing counters, 6 linked charts) and **seasons/hazards/health/security** (season/temperature°/band/active hazard warning, cumulative hazard counters, avg/min health + sick/incubating split, illnesses/recoveries/illness deaths/clinic visits, immunity, security level/incidents/resolved/prevented/patrols/active incident, 6 linked charts incl. temperature seasonal/hazard bands, illness & security flows; season+hazard timeline band rows; resident hover health/immunity) with linked selection; live follow mode (`&follow=1` with `pnpm serve:observer`). Legacy town traces hide new sections gracefully; survival mode is unchanged. The town map is now rendered as **top-down pixel art** (pixel terrain, pitched-roof buildings with windows/doors/signs and night lights, procedural resident/visitor/animal sprites with role outfits/activities/hats, POI props, rain streaks) instead of dot markers and flat blocks; town traces also carry optional `animals` positions and live history streams add categorized replayable `event` lines. Town data directories always include a per-day history (`?history=/data/town-history/<world>`): day selector (archived/in-progress), live-follow + auto day switch, and an **事件流** event stream panel (category filters with counts, click-to-jump to the nearest sample, active highlight/auto-scroll, band event ticks). A recorded survival demo trace is included at `examples/traces/evolution-demo.jsonl` (8 days, 4 players, 81 samples). See `docs/evolution-trace.md`.
- **Accessible & mobile browser clients** — all three single-file dashboards (`clients/town`, `clients/web`, `clients/observer`) ship semantic landmarks/headings/ARIA controls, skip links, focus-visible rings, full keyboard flows (filters, panels, roster, crafting/quests/factions, observer playback/zoom/help), polite live-region announcements, text alternatives for canvases/charts, WCAG AA contrast (audited 560+/317/212+ nodes, 0 failures), `prefers-reduced-motion`/`prefers-contrast` support, and touch-friendly 44px targets with zero horizontal overflow at 320/390/768px. Details: [`docs/accessibility.md`](docs/accessibility.md). Canvas spatial picking remains pointer-based (residents/roster keyboard-selectable; summaries provided).
- **Godot 4 example client** (`examples/godot/`) — runnable Godot project using the generated GDScript SDK: connection panel/auth, Canvas map/entities/HUD, inventory/durability/spoilage counts, tide/season/weather, WASD movement, gather/attack/drink/loot/refuel and chat. See [`examples/godot/README.md`](examples/godot/README.md).

Design baseline: [`docs/design.md`](docs/design.md). Product principles and handoff checklist: [`docs/principles.md`](docs/principles.md); reference-gap plan: [`docs/gap-plan.md`](docs/gap-plan.md). Agent/contribution rules: [`AGENTS.md`](AGENTS.md). Roadmap of remaining work: [`docs/roadmap.md`](docs/roadmap.md).

Local configuration can live in a gitignored `.env` (auto-loaded by `src/main.ts`; existing shell env wins; see the committed `.env.example`), including the optional `TOWN_AI_*` town-brain endpoint/key/model.

## Quick start

```bash
pnpm install
pnpm test          # 969 unit/integration/e2e/stability tests (vitest)
pnpm typecheck
pnpm build

# Terminal 1: run the survival island world on ws://0.0.0.0:3000
pnpm start
# Or run the town validation world (50 residents, 100 wild + 60 domestic animals)
GAME=town pnpm start
# Terminal 2: serve the browser reference client
pnpm serve:client  # http://localhost:5173 -> connect to ws://localhost:3000
# Or the live town dashboard (for GAME=town):
pnpm serve:town    # http://localhost:5175 -> connect to ws://localhost:3000
# Or run the Godot 4 example client (first import, then run):
godot --headless --path examples/godot --import && godot --path examples/godot
# Optional scripted smoke test against the demo game (start with GAME=demo):
pnpm tsx scripts/smoke-client.ts ws://127.0.0.1:3000 alice

# Headless town lab: 3 days, default 50 residents + 100 wild + 60 domestic animals
pnpm sim:town --days 3 --json
# Optional external AI brain for two residents (OpenAI-compatible endpoint):
TOWN_AI_BASE_URL=http://127.0.0.1:11434/v1 TOWN_AI_MODEL=qwen2.5:7b \
  TOWN_AI_RESIDENTS=r01,r02 GAME=town pnpm start
```

`pnpm start` runs the Survival Island validation game by default. Set `GAME=demo` for the minimal demo arena. Stop with `SIGINT`/`SIGTERM`: the server closes connections and flushes a final snapshot before exiting. Restarting with the same `WORLD_ID`/`WORLD_DATA_DIR` restores entities, tick and game state; participants reusing their `participantKey` automatically resume their owned entities and inventories.

Environment for `pnpm start`:

| Variable | Default | Meaning |
|---|---|---|
| `GAME` | `survival` | Built-in game: `survival`, `demo` or `town` (single-world mode) |
| `WORLDS` | — | Optional multi-world list `<worldId>:<game>,...` (e.g. `alpha:survival,beta:town`); first entry is default; routes `/worlds/<worldId>`, OpsServer exposes per-world endpoints |
| `PORT` | `3000` | WebSocket listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `WORLD_ID` | game id (`survival-island`/`demo`) | World id (also snapshot filename) |
| `WORLD_DATA_DIR` | `data/worlds` | Snapshot directory (also default SQLite directory) |
| `WORLD_STORE` | `file` | Persistence backend: `file` or `sqlite` |
| `WORLD_DB_PATH` | `<WORLD_DATA_DIR>/worlds.sqlite` | SQLite database path when `WORLD_STORE=sqlite` |
| `SNAPSHOT_BACKUPS` | `2` | Previous snapshots retained per world (`0` disables; `.bak.N` files or SQLite history) |
| `SNAPSHOT_COMPRESSION` | `gzip` | Snapshot storage compression: `gzip` (versioned base64 container, ~6× smaller) or `none` |
| `OFFLINE_CATCHUP` | `1` | `1`/`true` enables offline evolution on restore; `0`/`false` disables |
| `OFFLINE_MAX_HOURS` | `24` | Maximum elapsed wall-clock hours applied offline (finite >= 0) |
| `CONTROLLER_TOKEN` | unset | Optional shared token for external resident controllers: `hello.token` matching it grants the `controller` role (town allows only `control`); falls back to accounts/`AUTH_TOKEN`/open guest auth otherwise. Never logged; see `docs/town-control.md` |
| `TICK_RATE` | `20` | Simulation ticks per real second (smoothness; restart required) |
| `TOWN_TICKS_PER_DAY` | `2400` | Town ticks per game day (read at startup; legacy fast-lab default = 120 s/day at 20 tps). Real-time 1:1 with smooth 20 Hz updates: `TICK_RATE=20 TOWN_TICKS_PER_DAY=1728000` (86,400 × tick rate) → 1 tick = 0.05 game s, 1 game s = 1 real s, 1 day = 24 h. Snapshot restore requires the same value. |
| `VIEW_RADIUS` | `24` survival / `32` demo / `192` town | Interest radius in world units |
| `SAVE_INTERVAL_TICKS` | `1200` | Auto-save cadence in ticks (`0` disables) |
| `MAX_COMMANDS_PER_TICK` | `8` | Per-participant command budget between ticks (hot-reloadable) |
| `MAX_MESSAGES_PER_TICK` | `128` | Per-connection inbound frame budget per tick; exceeding sends `message_flood` and closes 1008 (hot-reloadable) |
| `MAX_CONNECTIONS` | `0` | Max concurrent WebSocket connections (`0` = unlimited) |
| `HEARTBEAT_INTERVAL_MS` | `30000` | Server WebSocket ping interval; dead clients terminated (`0` disables) |
| `MAX_BUFFERED_BYTES` | `2097152` | Max outbound socket buffer before terminating a slow client (`0` disables) |
| `SURVIVAL_WORLD_SCALE` | `1` | Survival game world scale `0.5..8` (linear map size; resources/fauna/caps scale by area; default 64×64 + 32×32; scale 8 ≈10k entities) |
| `SURVIVAL_LOD_SECTOR` | unset | Optional sector edge (world units, finite > 0) enabling survival sector LOD for wildlife AI; dormant sectors skip wildlife AI while entities stay persisted/visible |
| `SURVIVAL_LOD_RADIUS` | `ACTIVE_RADIUS` or `64` | Sector LOD active radius around living players (finite >= 0) |
| `SURVIVAL_LOD_LINGER_TICKS` | `40` | Sector hysteresis ticks before a sector becomes dormant (integer >= 0) |
| `SURVIVAL_MAP_SEED` | `0x15a1d0` | Survival main-island generation seed (non-negative integer) |
| `SURVIVAL_ISLET_SEED` | `0x15a1e7` | Survival islet generation seed (non-negative integer) |
| `SURVIVAL_ACTIVE_RADIUS` | unset | Optional finite >0 wildlife active-AI radius (same space, Euclidean); animals farther than this from every living player sleep but persist/remain visible |
| `TRACE_RECORD_PATH` | unset | Optional live evolution trace output: file path in single-world mode, directory (`<worldId>.jsonl` per survival world) with `WORLDS`; survival only; truncates on startup for observer live follow |
| `TRACE_SAMPLE_EVERY` | `120` | Positive integer ticks between live trace samples |
| `TOWN_SEED` | `7377360` | Town map/roster/weather/animal generation seed (non-negative integer) |
| `TOWN_RESIDENT_COUNT` | `50` | Town residents, 1..200 |
| `TOWN_WILDLIFE_COUNT` | `100` | Town wild animals, 0..400 (deer/rabbit/fox/wolf/bird) |
| `TOWN_DOMESTIC_COUNT` | `60` | Town domesticated animals, 0..300 (dog/cat/cow/sheep/chicken/horse) |
| `TOWN_MUTATION_RATE` | `0.05` | Per-allele mutation probability for newborn animals and resident genomes, `0..1` |
| `TOWN_HUMAN_LIFESPAN_DAYS` | `60` | Base resident lifespan in sim days before genome/hash scaling (10..200); elders at 75% |
| `TOWN_GESTATION_DAYS` | `4` | Resident pregnancy duration in sim days (1..30) |
| `TOWN_HUMAN_CHILD_DAYS` | `3` | Child stage duration in sim days (1..30) |
| `TOWN_HUMAN_TEEN_DAYS` | `6` | Teen stage duration in sim days (1..30) |
| `TOWN_HUMAN_COURTSHIP_DAYS` | `2` | Courtship duration before marriage in sim days (0..30) |
| `TOWN_HISTORY` | `1` | Enable per-day town history directories + replayable event stream (`0`/`false` disables); town worlds only |
| `TOWN_HISTORY_DIR` | `<WORLD_DATA_DIR>/town-history` | Base dir for town history; each world writes `<dir>/<worldId>/{index.json, day-NNNN/{day.json,trace.jsonl}}` |
| `TOWN_HISTORY_SAMPLE_EVERY` | `max(120, ceil(ticksPerDay/120))` | Ticks between history samples (realtime day → 14400 ticks ≈ 12 real min, 120 samples/day; fast day → 120 ticks) |
| `TOWN_HISTORY_RETENTION_DAYS` | `30` | Keep at most N day directories (oldest closed pruned; `0` = unlimited) |
| `TOWN_AI_BASE_URL` | — | Optional OpenAI-compatible API base (e.g. `http://127.0.0.1:11434/v1`) enabling external AI brain for selected town residents; unset = all behavior tree |
| `TOWN_AI_API_KEY` | — | Optional bearer token for the town AI endpoint; never logged or included in errors |
| `TOWN_AI_MODEL` | `gpt-4o-mini` | Town AI chat model name |
| `TOWN_AI_RESIDENTS` | `none` | `none`, `all`, or comma-separated resident ids/names assigned to the external AI brain |
| `TOWN_AI_INTERVAL_MS` | `3000` | Town AI polling interval in ms (10..3600000) |
| `TOWN_AI_TIMEOUT_MS` | `5000` | Town AI per-request timeout in ms (10..600000) |
| `TOWN_AI_MAX_CONCURRENCY` | `4` | Town AI max in-flight requests (1..64) |
| `TOWN_AI_TEMPERATURE` | `0.2` | Town AI sampling temperature (0..2) |
| `TOWN_AI_REASONING_EFFORT` | — | Optional `reasoning_effort` sent in chat requests (`none`/`minimal`/`low`/`medium`/`high`/`max`); empty omits field. Use `none` for reasoning models like `deepseek-v4.1-flash` |
| `TOWN_AI_MAX_REQUESTS_PER_DAY` | `500` | Global AI request budget per UTC day (`0` = unlimited); runtime-settable |
| `TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY` | `200` | Per-resident daily request budget (`0` = unlimited); runtime-settable |
| `TOWN_AI_MAX_CONSECUTIVE_FAILURES` | `5` | Circuit breaker failure threshold (`0` disables); runtime-settable |
| `TOWN_AI_CIRCUIT_COOLDOWN_MS` | `30000` | Initial circuit cooldown; doubles on repeat failures up to `TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS` (default `300000`) |
| `TOWN_AI_SKIP_SLEEPING` | `false` | `1`/`true` skips polling residents whose activity is `sleeping` |
| `TOWN_AI_PLAN_STEP_TICKS` | `60` | Default duration of one multi-step plan action (ticks) |
| `TOWN_AI_MAX_PLAN_STEPS` | `4` | Max planned steps per decision (1..4); runtime-settable |
| `TOWN_AI_MAX_OUTPUT_TOKENS` | `120` | `max_tokens` sent to the model (16..1024); runtime-settable |
| `OPS_PORT` | `3001` | HTTP ops port; `-1` disables ops server, `0` picks ephemeral port |
| `OPS_HOST` | `127.0.0.1` | HTTP ops bind address (health/metrics/admin) |
| `ADMIN_TOKEN` | — | Bearer token enabling `/status` and `/admin/save`; unset disables admin endpoints |
| `AUTH_TOKEN` | — | Shared join token required in `hello.token`; unset disables auth (ignored when `ACCOUNTS_FILE` is set) |
| `ACCOUNTS_FILE` | — | Optional persistent accounts file (e.g. `data/accounts.json`); enables per-account tokens/roles; takes precedence over `AUTH_TOKEN` |

### Run with Docker

```bash
# Compose: survival island world + persistent named volume /data
docker compose up -d --build
docker compose logs -f world
curl http://127.0.0.1:3001/health

# Or plain Docker:
docker build -t persistent-world-server .
docker run -d --name world --restart unless-stopped \
  -p 3000:3000 -p 127.0.0.1:3001:3001 \
  -v world-data:/data persistent-world-server
```

The image runs as non-root `node` (uid 1000), exposes WebSocket on `3000` and ops HTTP on `3001` (mapped to host loopback only; admin routes require `ADMIN_TOKEN`), and persists snapshots/accounts/live traces under `/data` (`WORLD_DATA_DIR=/data`). `docker stop` sends `SIGTERM` and flushes a final snapshot (Compose `stop_grace_period: 30s`); local `pnpm` workflows are unchanged. Full build, backup/restore, healthcheck, trace/observer, multi-world and security guide: [`docs/deployment.md`](docs/deployment.md).

For production, `docker-compose.prod.yml` runs hardened read-only town (and opt-in `--profile survival`) containers with loopback-only ops ports behind Caddy automatic HTTPS (`deploy/Caddyfile`; nginx alternative in `deploy/nginx/`), persisting `/data` volumes and loading optional secrets (`TOWN_AI_*`, tokens) from the gitignored `.env`. `.github/workflows/ci.yml` also builds/smoke-tests the Docker image, and `.github/workflows/release.yml` publishes multi-arch images to GHCR on `v*` tags/manual dispatch. See `docs/deployment.md` §Production deployment.

## AI agent participants (MCP)

```bash
pnpm start                                   # terminal 1: world server
pnpm agent:mcp --url ws://localhost:3000 --participant-key my-ai-agent
# MCP stdio server; add --world-id <id> for a multi-world gateway and --token / AUTH_TOKEN for auth
# Works against town worlds too (GAME=town): map ASCII/window, content summary, move/say commands
pnpm agent:town --url ws://127.0.0.1:3050 --duration 30 --json
# External per-resident controller (requires CONTROLLER_TOKEN on the server or a controller account)
pnpm town:controller -- --url ws://127.0.0.1:3000 --resident r01 --plan --decisions 1
```

The MCP server joins the world as a normal WebSocket participant via the generated TS SDK and exposes tools `world_status`, `world_observe` (entities with components, optional radius/limit/events), `world_map` (full map JSON or ASCII rows/legend; town 17-tile map with `x/y/width/height` window and region/POI summary), `world_content` (survival items/recipes catalog; town places/roles/biome labels/resident summary), `world_command` (awaits `commandResult`) and `world_wait` (wait for state ticks/events). See [`docs/agent-mcp.md`](docs/agent-mcp.md) for MCP client configuration and examples.

## Testing, load and CI

- `pnpm test` runs 997 tests across unit, in-memory server, real WebSocket e2e, survival gameplay/base building/multi-region portals/predator-prey, closed-loop vegetation ecology + weather/migration/disease/fishing/mining-smithing-herbs/trading/quests-achievements-factions, town game (rich-region map/pathfinding, behavior trees, needs/wellbeing, preferences/emotions, animal & human genetics/lifecycle/evolution, memory/relationships/skills, conserved economy/crops/production/trade, interiors/housing, visitor dialogue/trade/quests, seasons/hazards/illness/clinic/security, AI bridge incl. runtime control/plans/budgets/breaker, timed action adjudication, local conserved ecology/hydrology/exposure, external resident controller channel, species walk/run locomotion (Shift run), shared animal base behaviors/finite-patch foraging/heritable foraging strategy, daily history directories/replayable events, lab metrics/invariants, persistence/perf), offline evolution, accounts/auth/RBAC, kernel observability/audit, persistence hardening/compression/migrations, sharding/cross-world transfer, LOD/scale/soak/chaos, binary protocol/bandwidth/hot config, SDK codegen/client, Godot example sync, MCP agent, survival & town autopilots, observer live-tail/history server, live server trace recording, game event tap, ops/backup/snapshot-perf/backpressure and stability suites. `tests/stability.test.ts` covers a 32-participant/200-tick soak with disconnects and snapshot restore, 1,300+ entity AOI scale sanity, protocol/snapshot fuzzing, command-flood rate limiting, corrupt-snapshot fail-fast + backup recovery, crash/restart recovery, and multi-world isolation.
- `pnpm load:test --url ws://127.0.0.1:3000 --clients 20 --duration 10 --command-hz 2` runs a manual WebSocket load/stress test (supports `--world-id`, `--auth-token`/`AUTH_TOKEN`, `--json`, `--help`; exit 0 if at least one client connects and joins, 1 on failure, 2 invalid args).
- `pnpm sim:world --days 30 --players 4` runs the headless world-evolution lab (`scripts/world-evolution-sim.ts`): real survival game + `WorldServer`, silent bots split across main island/islet, per-day seasons/weather/tides/populations/wolves/player deaths/vegetation ecology and final tick/snapshot performance summary (`--json` for machine-readable metrics; supports `--days 1..3650`, `--players 0..200`, `--sample-every 1..N`, `--record <file.jsonl>`; see [`docs/evolution-trace.md`](docs/evolution-trace.md)). Measured baseline (with game-side + kernel optimizations and closed-loop ecology): 30 days/36,000 ticks with 4 bots = ~0.19 ms/tick (~7s wall), 181 entities, ~27 KB snapshot; max rabbits 27, boars 14, all four seasons/weather kinds and both tides observed.
- Closed-loop vegetation ecology (`docs/survival-validation.md` §Closed-loop vegetation ecology, §Weather–ecology coupling, migration & disease): per-space `Ecology` component tracks `vegetation` (capacity 100×area scale, initial 85%), seasonal growth/decay with deterministic weather modifiers (rain +0.04, storm +0.07, overcast −0.01), rabbit/boar grazing, scarcity-suppressed births/floor refill and bounded starvation deaths (`starvation` events online; identical offline daily evolution). Scarcity-triggered herd migration moves surplus rabbits/boars between the main island and islet to safer grazing (bounded, tide-safe landings, persisted migration state, `migration` events) and deterministic wildlife disease outbreaks (rain/storm/autumn/winter risk, transmission/recovery/mortality caps, 6-day immunity, 50% birth suppression while active) run online and offline identically (`disease` events). Baseline 60-day runs on default island (8 players) run at ~0.40 ms/tick, 184 entities, 30.7 KB snapshot with 4 outbreaks (9 deaths, 9 recovered, 3 suppressed births) and 3 migrations/4 animals; scale-2 closed-loop shows 8 migrations/17 animals and 4 outbreaks. Online and offline day transitions are exactly equal. Traces record ecology per sample (weather modifier, migration, disease fields additive) and the observer plots vegetation/capacity plus counters.
- World scaling simulations (`SURVIVAL_WORLD_SCALE`, `SURVIVAL_MAP_SEED`, `SURVIVAL_ISLET_SEED`; scaling formulas in [`docs/survival-validation.md`](docs/survival-validation.md) §World scaling & seeds):
  - `SURVIVAL_WORLD_SCALE=2 pnpm sim:world --days 30 --players 8`: 128×128 + 64×64 maps, 714 entities, 104 KB snapshot; ~0.68 ms/tick (~25s wall for 30 days; previously 6.22 ms/tick before optimizations); rabbits peak 108 (cap 108), boars peak 56 (cap 60), all seasons/weather/tides observed.
  - `SURVIVAL_WORLD_SCALE=3 pnpm sim:world --days 2 --players 8`: 192×192 + 96×96 maps, ~1,520 entities, ~1.0 ms/tick after game-side + kernel sync/snapshot optimizations (previously ~15.6 ms/tick game-side, ~3.8 ms/tick after game-side only; 8-day pre-optimization baseline was ~21.8 ms/tick with 1,590 entities / 230 KB snapshot).
  - `SURVIVAL_WORLD_SCALE=4 pnpm sim:world --days 1 --players 8`: 256×256 + 128×128 maps, ~2,635 entities, ~1.5 ms/tick after kernel replication caches/canonical comparison (previously ~39.7 ms/tick initially, ~6.3 ms/tick after game-side optimization); day-boundary spawn spike ~38 ms inside the 50 ms tick budget; identical deterministic results (entity counts, metrics, snapshot byte sizes).
  - Scale 6/8 + LOD: `SURVIVAL_WORLD_SCALE=8 pnpm sim:world --days 1 --players 8` ≈ 10.2k entities; with sector LOD (`SURVIVAL_LOD_SECTOR=16 SURVIVAL_LOD_RADIUS=24`) and 8 live WS clients: p50/p95/max **3.22/4.06/41.66 ms**, 0 slow ticks, raw snapshot 1.44 MB → **114 KB gzip**; scale 6 LOD p50 2.12 ms; scale 4 LOD 1.90 ms. Kernel `ActivityGrid` LOD primitive (`src/core/lod.ts`) is generic (sector grid, focus radius, linger hysteresis) for future town/ecology use; survival wildlife skips AI in dormant sectors (entities remain persisted/visible, offline path unchanged).
  - 10k-entity benchmark/soak/chaos: `pnpm bench:scale` (synthetic 10k entities, 32 WS clients, 10s): p50/p95/max 4.43/5.02/27.30 ms, 0 slow ticks, RSS 125→230 MB, snapshot 1.51 MB → 70.5 KB gzip, 2.71 MB/s state traffic, 0 errors; survival scale 8 10k: p50 9.41 / p95 11.84 ms (one join-tick spike 89 ms), 148.5 KB gzip snapshot. `pnpm soak:test` (10k entities, 32 clients, churn/saves/command bursts): 202 ticks, p50/p95 4.12/5.27 ms, 5 saves, 25 churn drops/24 reconnects, 1,910 commands 0 failed, invariants pass. `pnpm chaos:test` (scale 8, SIGKILL/SIGTERM/corrupt primary/backup restore): 10,196 entities recovered with identical entity ids/digest, 16/16 participants reconnected, fail-fast corrupt primary + backup restoration verified. See `docs/design.md` §Simulation LOD, large-scale worlds and soak/chaos testing, `docs/survival-validation.md`.
  - `SURVIVAL_ACTIVE_RADIUS` (default unset = disabled/Infinity) sleeps wildlife with no living player in the same space within that Euclidean radius while keeping entities persisted/visible; e.g. scale-4 + radius 24 measured ~5.9 ms/tick before kernel optimizations, with slightly higher surviving prey counts as sleeping animals are hunted less. See `docs/survival-validation.md`.
- Interactive evolution observer: `pnpm serve:observer` (Node built-ins static + live-tail server, default `127.0.0.1:5174`) then open `http://127.0.0.1:5174/clients/observer/index.html?trace=/examples/traces/evolution-demo.jsonl` (survival) or `?trace=/tmp/opencode/town-trace.jsonl` (town; generate with `pnpm sim:town --days 5 --record /tmp/opencode/town-trace.jsonl --sample-every 60`), or open the page and choose a trace file / drag-and-drop. For town daily history directories open `?history=/data/town-demo/town-history/town-demo` (server enables `TOWN_HISTORY*` by default; the page lists days, live-follows the latest open day and auto-switches on rollover, and replays the event stream; `GET /api/history?path=<dir>` returns the index). Add `&follow=1` (or click **实时跟随 / Live**) to poll `/api/trace` and follow a growing trace while `pnpm sim:world --record <file>` or `pnpm sim:town --record <file>` writes it, or while a live survival server runs with `TRACE_RECORD_PATH=tmp/live.jsonl TRACE_SAMPLE_EVERY=120 pnpm start` (see `docs/evolution-trace.md` §Recording a live server). Survival samples with `ecology` show per-space vegetation/capacity/disease/migration state; town traces render the pixel-art 128×128 town (terrain, buildings, residents/animals/visitors), daily-history events and births/deaths/generations/forage/needs/emotions/phenotype/activity charts. Keyboard Space play/pause, ←/→ step, speed 0.5x–8x, hover entities for details, click charts to seek.
- Autonomous survival bot: `pnpm agent:auto --url ws://127.0.0.1:3000 --duration 120` joins a running world as a real live participant through the generated SDK and plays (move/gather/eat/drink/craft/flee); see [`docs/autopilot.md`](docs/autopilot.md) for options and summary JSON.
- Town visitor bot: `pnpm agent:town --url ws://127.0.0.1:3050 --duration 30 --json` joins a town world as a visitor, BFS-navigates walkable tiles to places/POIs/region centers, chats (bounded), observes residents/animals/events and prints summary JSON (visited places/regions, distance, observed counts, chats, errors); flags `--participant-key`, `--token`, `--interval-ms`, `--quiet`, `--help`. Smoke run on default 50-resident town: 10s → 14 commands (12 move, 2 say), 0 errors, 52 tiles moved, 5 places visited, 50 residents/160 animals observed. See `docs/autopilot.md`.
- Town Lab (`pnpm sim:town`, `scripts/town-sim.ts`): headless multi-day simulation of the town game on a real `WorldServer`. Flags: `--days <1..365> --residents <1..200> --wildlife <0..400> --domestic <0..300> --seed <n> --sample-every <ticks> --record <trace.jsonl> --json --quiet`. Daily/summary/trace metrics cover activities, needs/emotions, brains (BT/AI), animals (species/ages/generations/phenotypes/births/deaths/hunts/forage), resident lifecycle (age stages/generations/births/deaths/marriages/households/occupations), society (memories/relationship edges/friends/rivals/skills), economy (money supply/conservation/accounts/wallets/prices/stocks/household food/crops/flows), interiors/housing (tiers/comfort/cleanliness/condition/furniture/services/overcrowding), visitor interaction (profiles/bonds/quests), seasons/hazards/temperature, health/illness/clinic, security/incidents/patrols, invariant counters (32 fields incl. money conservation/interaction/hazards/health/security) and tick/snapshot performance; `--record` writes an additive JSONL trace consumed by the observer (map + per-sample clock/weather/counts/activities/needs/emotions/residents + forage/lifecycle/society/economy/interiors/environment/health/security/interaction summaries). Final default run (50 residents, 100 wildlife, 60 domestic, 128×128 map): **5 simulated days ≈ 2.15 ms/tick (~26 s), 263 entities (50 residents + 211 animals), 425,201 B raw snapshot (gzip storage much smaller), all invariants zero** — spring day 6 14°C, health 100, security 70, money conserved (moneySupply 2,686 + external 11 = 2,697 incl. 30 visitor coins), 18 homes tiers 5/12/1 (avg 1.78), 540 relationship edges, 7 marriages/4 pregnancies, animals max generation 3. A **30-day run** (72,000 ticks) ≈ 2.72 ms/tick, ~525 KB snapshot, 65 residents (21 births/6 old-age deaths)/178 animals, winter −5°C, 2 hazards/6 hazard days, 14 illnesses/11 recoveries/0 illness deaths/5 clinic visits, security 77 with 3 incidents all resolved (1 prevented), money conserved, all invariants zero; 60-day human-lifecycle baseline: 45 residents, 41 births/46 deaths/36 marriages, generations 0–2, all worker roles staffed. Controlled tests isolate selection (foraging/metabolism/fearfulness shift), 30–60d demographic/economic/social stability and 5d interaction/hazard fixtures. See [`docs/town.md`](docs/town.md) §Headless simulation lab and companion deep-dives [`docs/town-human-lifecycle.md`](docs/town-human-lifecycle.md), [`docs/town-memory-relationships.md`](docs/town-memory-relationships.md), [`docs/town-economy.md`](docs/town-economy.md), [`docs/town-interiors-housing.md`](docs/town-interiors-housing.md), [`docs/town-interaction.md`](docs/town-interaction.md), [`docs/town-hazards.md`](docs/town-hazards.md), [`docs/town-llm.md`](docs/town-llm.md).
- Town live dashboard: `GAME=town pnpm start` then `pnpm serve:town` and open `http://127.0.0.1:5175` (or serve via `pnpm serve:observer` at `/clients/town/index.html?url=ws://<host>:3000`). Rich 128×128 **top-down pixel-art map** (pixel terrain atlas for all **17 tile types**, pitched-roof pixel buildings with windows/doors/signs/chimneys and night lights, procedural pixel resident/visitor/animal sprites with role outfits/hats/activity poses (Shift = visitor run), POI props, day/night tint and rain) (deep forest/forest/meadow/wetland/rock/orchard/trails with distinct textures, boardwalks beside marsh), **17 named region overlays/labels** (toggleable 区域 filter, nested regions like Hilltop Ridge), 18 POIs/33 buildings/weather day-night tint; Chinese resident names; residents by role/activity and animal species pixel sprites (hover shows behavior label, derived base behavior rest/forage/move/flee/pursue/social, gait walk/run and species walk/run speed; legend note explains nearby patch foraging and depleted-patch switching); mood/emotion HUD and per-resident mood chips/filter; roster search/filter; selected-resident detail with **5 emotion bars + dominant mood + preferences + 5-locus temperament genome + human lifecycle/family** (stage/sex, age vs lifespan, pregnancy due/litter/clickable father, spouse/parents/children links, home, cooldown); roster stage chips (儿童/青少年/成年/长者) + family chips; **memory/relationship/skill sections** (episodic memories with kind/importance/valence/place/clickable people, directed relationships with friend/close-friend/rival badges + 4 score bars, 12 skills with levels/progress/本职/最高 badges), roster sort (技能/好友/关系/记忆) + skill/friend/rival/memory indicators, **关系网 map overlay** (selected resident's close friends gold, friends green, rivals red dashed, acquaintances blue dashed), relationship event log; **economy UI** (resident wallet/work progress/earnings + household pantry + workplace stock; **作物** map filter drawing 16 crop plots with growth/health/stage tooltips + legend; collapsible economy panel with `资金守恒` badge, account chips, wallet stats, 11 flow counters, meal stacked bar, 14-good price table with bounds/cheap/high markers and change arrows, market/shop/workplace stocks, household pantry summary, crop summary, 2 trend sparklines; `wage/harvest/production/trade/purchase` events with Chinese tags); **interiors & housing UI** (nearby-door `进入 <建筑>` prompt + keyboard building picker; **室内视图** overlay with room layout, services usage, occupants, comfort/cleanliness/condition bars, `离开`/Esc, reload-restores-from-`VisitorIndoor`, WASD suppressed indoors, scoped `interior` enter/exit/failure reasons in Chinese; building detail panel + enriched tooltips with access/hours/capacity/occupants/services; resident **住宅** section with tier/capacity/furniture/household/comfort bars; housing panel with tier distribution, avg comfort/cleanliness/condition, furniture totals, 5 housing counters, low-clean alerts, comfort sparkline; public-building open/occupancy map badges; `housing` events); **visitor interaction UI** (topbar 钱包/声望/任务 chip + visitor panel with wallet, standing, inventory chips, active quest tracker, last dialogue, stats; resident detail **互动** section with 7 talk topic buttons, bond meters, proximity hint, inline dialogue/error bubble, talk/gift/trade/quest quick actions; **交易** dialog with venue list/open-closed/indoor-door status, venue-aware buy/sell rows with prices/stock/held/wallet, qty selector and Chinese failure reasons; **赠礼** dialog resident picker + inventory good/qty; **任务** dialog offers/active quests/progress bars/rewards accept-abandon-turnin; indoor interaction bar in 室内视图; scoped `dialogue`/`trade`/`quest` events logged with Chinese tags + toasts + live regions; native modal dialogs with focus/Esc handling; legacy hides interaction UI); **seasons/hazards/health/security UI** (topbar 季/温/灾害 chip + expandable env HUD, persistent hazard banner, resident 健康 section with status/progression/immunity/clinic + roster 病/潜/治 chips + sick map rings/`✚` + clinic `诊疗 N` highlight + hazard tint; evolution-panel env/health/security cards: season/temp/hazard details, clinic hours/capacity/fee/visits, live health aggregates, security level/active+last incident details/patrols, warnings, 3 sparklines; Chinese event log for `town-season`, `town-hazard`, `town-event.{hazard,illness,clinic,security,incident}`, illness death/shelter hazard suffix, memory-kind labels; legacy hidden); **population/society panel** (resident births/deaths/old-age/marriages/max generation, live couples/households/pregnancies/children/elders, age-stage bars, generation histogram, sex ratio, births/deaths trend sparkline; memory/relationship/skill cards, average score meters, 12-skill average grid, client-sampled society trend); lifecycle event rendering (`resident-born/died/married/aged`), death selection cleanup, dynamic newborn roster rows; selected-animal detail with **behavior + derived base behavior/gait/walk-run speeds, 9-locus genome phenotype bars/coat hue, generation/lineage/parents, sex, age stage vs lifespan, satiety, pregnancy/cooldown** and existing preference/emotion info; **evolution/ecology panel** (births, natural/starvation/old-age deaths, hunts, max/mean generation, species generation chips/histogram, age classes, wild/domestic phenotype means, coat distribution, 9 biome forage pools with sparklines, 草场 richness map overlay); generation/size map markers; birth/death event rendering; favorite-place highlighting; event/chat log; WASD visitor movement; pan/zoom/细节 preset/filters/follow-selected; graceful fallback on legacy servers without genomes/forage/regions. Also supports **AI residents** (`TOWN_AI_*`, e.g. `deepseek-v4.1-flash` with `TOWN_AI_REASONING_EFFORT=none`; live-verified) with **deeper LLM integration** (2.5): admin-only `ai` command (`status|assign|unassign|pause|resume|set|reload`, RBAC `admin` role; non-admin forbidden; no keys/URLs exposed; audit logged), programmatic runtime control (`updateConfig`, pause/resume, reload from env) with atomic validation and timer-safe reassignment; enriched bounded observations (season/temp/hazard remaining, health/security/guard incidents, memories recent/important, visitor bonds, home/interiors/clinic availability/services, economy, directive/plan) and prompt; multi-step `goal` + up to 4-step plans (validated per step, tick duration, skip invalid, transient, replaced cleanly by new plans/pause/unassign); token usage accounting, daily global/per-resident request budgets, skip-sleeping option, 5xx/429 circuit breaker with exponential cooldown and manual/auto recovery; live verification with real DeepSeek key (50 requests/34 ok/2 invalid/4 errors/3 fallbacks, multi-step plans, breaker open→recover, 0 secret leaks; `scripts/town-ai-smoke.ts`, `pnpm ai:smoke`). Details: [`docs/town-llm.md`](docs/town-llm.md). **Time-scale decoupling**: `TOWN_TICKS_PER_DAY` is configurable (default `2400` for fast labs; `TICK_RATE=20 TOWN_TICKS_PER_DAY=1728000` = smooth 20 Hz updates with 1 game second = 1 real second and 24 h days); needs/emotions/durations scale with game time while locomotion is capped at 10× (`townMotionRate`): every species has distinct walk/run speeds (animals `walkSpeed`/`runSpeed`, residents walk ~1.9 / run ~3.5 tiles/s when urgent/sheltering/late, visitors walk ~2.8 / run ~5.6 tiles/s with Shift) instead of freezing at one tile per ~38 s (precision-safe quantities) and the dashboard derives clock/day displays from `content.ticksPerDay`. The dashboard also supports **read-only observer mode** (`只读观察`, no visitor created, commands disabled), display-only one-tick actor interpolation for smooth 20 Hz motion, **timed `work` actions** (visitor panel progress/cancel/last result; `forage`/`fish`, completion-time revalidation, deterministic contention; [`docs/town-work.md`](docs/town-work.md)), and a **local ecology overlay** (`生态` filter: per-tile rooted plant cover + standing-water depth, hover probe for soil water/nutrients/depth; [`docs/town-ecology.md`](docs/town-ecology.md)). External per-resident controllers (`controller` role / `CONTROLLER_TOKEN`, `pnpm town:controller`) drive residents through time-bounded offers with validated actions/plans (`docs/town-control.md`); a single-writer world directory lock rejects concurrent writers (`src/persistence/world-lock.ts`). Data contract in [`docs/town.md`](docs/town.md); town trace observer support in `docs/evolution-trace.md`.

![Town evolution observer](docs/screenshots/town-observer.png)

![Town observer interiors and housing charts](docs/screenshots/town-observer-interiors.png)

![Town observer seasons, hazards, health and security charts](docs/screenshots/town-observer-hazards.png)

![Town daily history directories, replayable event stream and pixel-art map](docs/screenshots/town-history-observer.png)

![Town pixel-art map closeup (buildings, characters, animals)](docs/screenshots/town-history-pixel.png)

![Town live dashboard](docs/screenshots/town-dashboard.png)

![Town resident lifecycle and family UI](docs/screenshots/town-lifecycle.png)

![Town resident memory, relationships and skills UI](docs/screenshots/town-society.png)

![Town economy panel and crop overlay](docs/screenshots/town-economy.png)

![Town building interior view and housing detail](docs/screenshots/town-interiors.png)

![Town visitor interaction, trade and quest UI](docs/screenshots/town-interaction.png)

![Town seasons, hazards, health and security UI](docs/screenshots/town-hazards.png)

![Evolution observer dashboard](docs/screenshots/evolution-observer.png)
- Offline backup recovery: `pnpm exec tsx scripts/restore-backup.ts --backend file --data-dir data/worlds --world <id> --steps 1 [--apply] [--expect-game <gameId>]` lists/validates a backup (dry-run by default) and optionally saves it as the new primary; both `FileWorldStore` and `SqliteWorldStore` expose optional `listBackups(worldId)` / `loadBackup(worldId, stepsBack)`.
- CI (`.github/workflows/ci.yml`) runs on Node 22 + pnpm 11: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm sdk:check`.

### Persistence backends

- **`file` (default)**: `data/worlds/<worldId>.json`, a versioned container (`persistent-world-snapshot-container` v1, gzip + base64 payload by default; raw legacy JSON loads via auto-detection) written atomically via temp-file + fsync + rename. Before replacing a snapshot, the previous one is kept as `<worldId>.json.bak.1`, older ones rotate up to `.bak.<SNAPSHOT_BACKUPS>`; stale temp files are cleaned on open. Loading is fail-fast on a corrupt primary or payload (it never auto-falls back); to recover manually, copy a `.bak.1` file over the primary. Snapshot v1 documents migrate to v2 (canonical entity/component ordering); unknown/newer versions throw `SnapshotMigrationError`.
- **`sqlite`**: `WORLD_STORE=sqlite` uses Node's built-in `node:sqlite` (`WORLD_DB_PATH`, WAL + `synchronous=FULL`). Primary snapshots live in `world_snapshots` (same compressed container in TEXT columns); previous snapshots (up to `SNAPSHOT_BACKUPS`) are retained in `world_snapshot_history` and `SqliteWorldStore.loadBackup(worldId, stepsBack)` returns them. `node:sqlite` is still marked experimental by Node 22 and prints an `ExperimentalWarning` on import.
- **Async single-flight saves**: `WorldHost` serializes saves; a trigger while a write is in flight sets one pending flag instead of queuing snapshots, and one fresh snapshot runs when the write finishes. Snapshot building is synchronous on the tick thread; validation, gzip and disk I/O are async. `stop()` waits for in-flight + pending saves and flushes a final snapshot. `getSaveStatus()` / ops `/status` expose `{ lastSaveTick, lastSaveDurationMs, inFlight, pending, saves, failedSaves, lastError }` and `/metrics` exports `pws_save_*`/`pws_saves_failed_total`.
- **Limitation**: saves are full snapshots (compressed), not per-entity incremental deltas.

### Multi-world / rooms

```bash
WORLDS="alpha:survival,beta:demo" pnpm start
# alpha: ws://localhost:3000/worlds/alpha (also routed from "/" as default)
# beta:  ws://localhost:3000/worlds/beta
```

`WorldManager` composes multiple `WorldHost`s (each with its own game, ticker, sessions, snapshots); `WorldGateway` routes one WebSocket port to the right world by URL path, with `MAX_CONNECTIONS` applied per world and the same heartbeat. Both worlds share one persistence store (file directory or SQLite database, keyed by world id). Programmatic usage keys off `src/server/index.ts`. In multi-world mode `OpsServer` exposes aggregate plus per-world endpoints (`/worlds`, `/worlds/<id>/health`, `/status`, labeled `/metrics`, `/admin/save-all`, `/admin/kick`, `/worlds/<id>/...`); the HTTP ops panels stay on `OPS_PORT`/`OPS_HOST`.

Multi-process sharding: `WORLDS="alpha:survival,beta:survival,gamma:town" SHARD_COUNT=2 pnpm serve:shards` spawns one worker per shard (explicit ports via `SHARD_PORTS` or `SHARD_BASE_PORT`), fronts them with `ShardRouter` on `PORT`/`HOST` (`/` default world, `/worlds/<id>`, `/health`), restarts crashed workers with backoff and graceful SIGTERM flushing. Cross-world transfer (`POST /admin/transfer` or kernel `requestParticipantTransfer`) exports the participant's owned entity + persisted components to the destination (same `gameId`/compatible components), returns a one-time ticket via a `transfer` event and closes the source connection with `4002`; the client reconnects to the target world with `hello.transferTicket`. Tickets are hash-only, TTL-bounded, one-time, and source state is only cleaned up after destination staging succeeds (dedicated doc sections cover failure/rollback semantics). See `docs/deployment.md` for `SHARD_*`/`SHARD_TRANSFER_*` env tables and caveats.

### Client SDKs

```bash
pnpm sdk:gen     # regenerate sdk/ts, sdk/godot, sdk/csharp from the protocol manifest
pnpm sdk:check   # verify checked-in SDK files are in sync
```

- `sdk/ts/WorldClient.ts`: dependency-free TS client (global `WebSocket` or injectable), entity cache, typed events, `sendCommand` with automatic `requestId`.
- `sdk/godot/WorldProtocol.gd` + `WorldClient.gd`: Godot 4 GDScript protocol constants/builders and a `WebSocketPeer`-based `Node` client with signals and entity cache.
- `sdk/csharp/WorldProtocol.cs`: C# protocol constants and JSON builders.

Details and usage examples: [`docs/sdk.md`](docs/sdk.md).

### HTTP ops endpoints

When `OPS_PORT` is enabled the server exposes a small read/ops HTTP surface on
`OPS_HOST` (default loopback only; works in single- and multi-world modes):

```bash
curl http://127.0.0.1:3001/health                  # public liveness + world summary
curl http://127.0.0.1:3001/worlds                  # public world list
curl http://127.0.0.1:3001/metrics                 # Prometheus text (labeled per world in multi-world mode)
curl http://127.0.0.1:3001/worlds/alpha/health     # public per-world health
# Admin (requires ADMIN_TOKEN):
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/status
curl -H "Authorization: Bearer $ADMIN_TOKEN" 'http://127.0.0.1:3001/admin/audit?limit=50'
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/save
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/save-all
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"worldId":"alpha","participantKey":"alice","reason":"maintenance"}' \
  http://127.0.0.1:3001/admin/kick
# per-world admin: /worlds/<id>/status, /worlds/<id>/admin/save, /worlds/<id>/admin/kick
# Accounts (when ACCOUNTS_FILE / AccountService is configured):
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"alice","roles":["player"]}' http://127.0.0.1:3001/admin/accounts
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/accounts
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/accounts/alice/rotate
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3001/admin/accounts/alice/disable
# Also: /enable, DELETE /admin/accounts/<name>
```

Account tokens are returned once on create/rotate (only hashes are stored); clients send them as `hello.token`, which authenticates as `participantKey = account name`. Account roles enforce kernel RBAC: `player` joins and executes gameplay commands, `observer` is read-only (commands rejected with `commandResult` error `forbidden`), `admin` includes player rights and — once `ADMIN_TOKEN` is configured — can also call ops admin routes with the account token; custom roles grant no implicit permissions. Tokens/roles are never logged; failed/forbidden actions are recorded in the audit log. See `docs/design.md` §RBAC and permissions.

Kernel observability: `/status` reports per-system tick timings (`systemTimings`), tick summaries (`tickTiming`), bandwidth (`bytesSent`/`frames`/`stateFrames` per session + totals) and effective `runtimeConfig`; `/metrics` exports `pws_tick_*`/`pws_system_*_ms`, `pws_slow_ticks_total` and `pws_traffic_*` series; ticks above `SLOW_TICK_MS` (default 50, warning cooldown `SLOW_TICK_COOLDOWN_MS`, top systems `SLOW_TICK_TOP_SYSTEMS`) emit a throttled structured `slow tick` warning. Hot reload: `POST /admin/config/reload` (admin auth; optional partial overrides or `{fromEnv:true}`) or `SIGHUP` reloads only allowlisted runtime keys from `.env` with atomic validation (invalid patch keeps old config) and audit `admin.config.reload`. Security/ops actions (auth, joins/floods, admin saves/kicks/account changes/config reloads) are recorded in a bounded redacted audit ring buffer with structured `audit` logs, readable via `GET /admin/audit`. See `docs/design.md` §Observability and audit, §Protocol summary (version 2) and `docs/protocol.md` §Binary encoding.

Kicked connections close with WebSocket close code `4001`; the session's
`onLeave` hook runs once, the entity remains owned and the participant key can
rejoin immediately.

## Survival Island at a glance

![Survival Island browser client preview](docs/screenshots/survival-preview.png)

- Walk with WASD/arrows to gather `driftwood` and `stone` (hand), craft an `axe`/`spear`/`campfire`, chop trees with the axe, gather `berry`, drink near water, cook `raw_meat` at a lit campfire, place campfires, fight boars (and wolves at night), hunt rabbits, chat with other participants.
- **Living, evolving world**: deterministic seasons (spring/summer/autumn/winter; season-weighted weather, winter cold, season-dependent crop growth), deterministic weather cycles (`clear`/`overcast`/`rain`/`storm`), tides (`low`/`high` on a 600-tick cycle; floodable beach sand becomes water and blocks movement/placement/planting, map payload exposes `floodable` indices), cold at night/rain/storm/winter unless warmed by a lit campfire, campfire fuel/refueling, farming (`plant` berry → crop grows → ready → `gather` harvest), base building (shared 12-slot `chest` storage `store`/`take`, `wall` collision blocking players/enemies, `bed` respawn point `sethome`, `deconstruct`), fishing (`fishing_rod` tool with durability, `fish` near fresh water with deterministic catch chance and cooldown; `raw_fish`/`cooked_fish` campfire recipe), mining & smithing (`pickaxe` → `iron_rock` yields `iron_ore`; smelt `iron_ingot` at lit campfire; `iron_axe` 200 durability / `iron_spear` attack 20; `herb` nodes yield healing `herb`), tool/weapon durability (axe/spear/fishing rod/pickaxe wear on use, `item-broken`), food spoilage (berry/raw_meat/cooked_meat/raw_fish/cooked_fish spoil into `rotten`), death corpses (`loot`) that decay, rabbits that flee and return daily, boars that replenish daily, predator-prey interactions and seasonal populations, a barter trader NPC on the main island (`Trader`, offers via `content.trades`, `trade {offerId}`: berries→wood, herb→stone, raw fish→iron ingot), and closed-form offline evolution on server restart (including tide/spoilage/chest spoilage/home respawn).
- **Two regions + portals**: main island (`default`, 64×64) and secondary islet (`islet`, 32×32) each with their own deterministic map, resources/wildlife populations, per-space daily replenishment, night wolves per occupied space, and tide flooding; pre-placed `portal` entities auto-teleport players between regions (`Portal` component, cooldown, `travel` event + per-space `map` event) while preserving space isolation for entities/interactions/AOI.
- **Predator–prey ecology & population growth**: wolves hunt players first, then rabbits/boars (`WOLF_HUNT_RADIUS`); boars fight players and wolves; rabbits flee players/wolves; animal kills emit `hunted` (no item drops); daily per-space floor refill plus season-dependent births up to per-space caps (spring/summer births, autumn fewer, winter none), replicated in offline evolution; `content` event carries a `commands` catalog (descriptions + payload hints) for AI agents.
- Commands: `move`, `gather`, `use`, `craft`, `place`, `plant`, `store`, `take`, `sethome`, `deconstruct`, `drink`, `fish`, `trade`, `attack`, `say`, `refuel`, `loot`, `quest` (list/status/accept/complete/turnin), `faction` (status/list/pledge/supply). Events include: `map`, `content`, `notice`, `chat`, `gather`, `fish`, `craft`, `placed`, `planted`, `crop-ripe`, `stored`, `took`, `traded`, `home-set`, `deconstructed`, `drink`, `hit`, `defeated`, `hunted`, `starvation`, `player-died`, `player-respawned`, `resource-respawned`, `weather`, `season`, `tide`, `travel`, `fire-out`, `refueled`, `corpse-spawned`, `looted`, `corpse-expired`, `rabbits-returned`, `boars-returned`, `item-broken`, `quest`, `quest-progress`, `quest-complete`, `achievement`, `reputation`, `faction`. Quest chains (island welcome, crafting/camp, fishing, islet expedition, night guardian), 12 auto-unlocked achievements and two factions with reputation/daily supply perks are persisted per participant; see `docs/survival-validation.md` §Quests, achievements & factions. Map payloads carry `space`/`name`; `travel` reports `{entityId,fromSpace,toSpace,x,y}`. Client keys: `WASD`/arrows move, `E` gather, `F` attack, `R` drink, `Y` fish, `G` loot, `T` refuel, `H` sethome, `X` deconstruct, `Q` quest refresh, `B` faction refresh; select a berry to plant, other placeables to place via the placement button; near a chest, use the chest panel (`take`) and 存入箱子 (`store`). The survival web client also renders 任务日志 (accept/progress/turn in, prerequisites, rewards), 成就 (grid + unlock toasts + HUD `★ 成就 n/total`) and 阵营声望 panels (reputation bars, pledge, daily supply) from the content payload, hiding them gracefully on legacy servers; see `docs/survival-validation.md` §Web client progression UI. Details: [`docs/survival-validation.md`](docs/survival-validation.md).
- Server is authoritative: clients only send commands; entities are replicated via AOI with owner-only inventory; everything (resources, structures, campfires/fuel, corpses, creatures, players, weather, clock, stats) is persisted in snapshots or derived deterministically from the world tick.

## Writing a game

A game is a TS module exporting `defineGame({ ... })`; see `games/demo/index.ts`. Sketch:

```ts
import { defineComponent } from "../src/core/component.js";
import { defineGame } from "../src/game/definition.js";

const Health = defineComponent<{ current: number; max: number }>("Health", { replicated: true });
const Input = defineComponent<{ dx: number; dy: number }>("Input", { replicated: false, persist: false });

export const myGame = defineGame({
  id: "my-game",
  components: [Health, Input],
  systems: [
    (ctx) => {
      for (const eid of ctx.world.query(Input)) {
        const input = ctx.world.getComponent(eid, Input)!;
        const t = ctx.world.getTransform(eid);
        if (!t) continue;
        ctx.world.updateTransform(eid, { x: t.x + input.dx, y: t.y + input.dy });
      }
    },
  ],
  commands: {
    move: (ctx, session, payload) => {
      // validate payload yourself; never trust raw client data
      if (session.entityId === null) return;
      const p = payload as { dx?: unknown; dy?: unknown };
      if (typeof p?.dx !== "number" || typeof p?.dy !== "number") return;
      ctx.world.setComponent(session.entityId, Input, { dx: p.dx, dy: p.dy });
    },
  },
  onCreate(world) {
    // seed initial entities
  },
  onJoin(ctx, session) {
    if (session.entityId !== null) return; // resumed persisted entity
    const eid = ctx.world.createEntity("avatar", { transform: { x: 0, y: 0, space: "default" } });
    ctx.world.setComponent(eid, Health, { current: 100, max: 100 });
    ctx.bindEntity(session.sessionId, eid);
  },
});
```

Then pass `myGame` to `WorldHost.create({ server: { game: myGame, worldId }, store: new FileWorldStore("data/worlds") })` and attach `WsGateway`.

Kernel boundaries: `src/` stays game-agnostic; all game-specific code lives under `games/<name>/`.

## Layout

```
src/core/         World, typed components, spatial hash, logger
src/game/         GameDefinition / GameContext / SessionInfo contracts
src/protocol/     Protocol v2 messages, zod inbound validation, manifest
src/persistence/  Snapshot serialize/validate/restore, memory/file (backups) + SQLite stores
src/server/       WorldServer, WorldHost, FixedTicker, WsGateway, WorldManager, WorldGateway, ShardRouter, ShardSupervisor, transfer, OpsServer, auth, accounts, RBAC
games/demo/       Minimal demo game (kernel tests + smallest example)
games/survival/   Survival Island validation game (code-first TS)
games/town/       Realistic town validation game: 50 residents + animals, behavior-tree/AI brains, headless lab
clients/web/      Single-file browser reference client (survival)
clients/town/     Single-file live town dashboard (residents/animals/map/roster/chat)
clients/observer/ Interactive world-evolution trace dashboard (single file, no build step)
examples/godot/   Godot 4 example client project (uses generated GDScript SDK copies)
examples/traces/  Recorded evolution traces (demo trace for the observer dashboard)
sdk/              Generated TS / Godot GDScript / C# protocol SDKs
agents/           MCP stdio agent server (AI participants via tools)
tests/            Kernel unit/integration/e2e + tests/survival + SDK/MCP/stability tests
docs/             design.md, protocol.md, sdk.md, agent-mcp.md, autopilot.md, survival-validation.md, town.md, town-human-lifecycle.md, town-memory-relationships.md, town-economy.md, town-interiors-housing.md, town-interaction.md, town-hazards.md, town-llm.md, evolution-trace.md, accessibility.md, deployment.md, roadmap.md, screenshots/
scripts/          smoke-client.ts, generate-sdk.ts, load-test.ts, soak-test.ts, bandwidth-bench.ts, restore-backup.ts, world-evolution-sim.ts, town-sim.ts, town-ai-smoke.ts, observer-server.ts (static + /api/trace + /api/history), autopilot.ts, town-autopilot.ts, serve-shards.ts
Dockerfile        Multi-stage production image (Node 22 slim, non-root, /data volume, healthcheck)
docker-compose.yml Compose service (world + world-data volume, ops on host loopback)
docker-compose.prod.yml  Hardened production compose (read-only containers, loopback ops, optional survival profile)
deploy/           Caddy automatic-HTTPS + Nginx WebSocket reverse-proxy examples
.github/          CI workflow (verify + Docker build/smoke) and GHCR release workflow (v* tags / manual)
```

## Deliberate non-goals / boundaries

- No rendering, UI, audio or client prediction/reconciliation in the server; browser/Godot clients are external.
- No UDP/WebRTC transport or lag compensation; default transport is JSON over WebSocket with optional opt-in binary frames.
- TLS termination and OAuth/SSO/password login are external (reverse-proxy examples provided); built-in auth is hashed bearer tokens, accounts file and RBAC roles.
- Static world→shard mapping; no live resharding or automatic world migration between shards (cross-world participant transfer moves one owned entity between compatible games).
- Offline progression is game-defined (`GameDefinition.advanceOffline`), closed-form and capped by `OFFLINE_MAX_HOURS`; arbitrary worlds without a hook simply resume from the saved tick.
- No web-based content editor or JSON content DSL: game logic/content stays code-first TypeScript.
