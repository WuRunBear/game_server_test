# Survival Island-Town scenario (autonomous 300-NPC island)

The **island-town** scenario is an opt-in expansion of the Survival Island
validation game (`games/survival/`). It activates a deterministic 128×128
square island (`希望岛`) populated by 300 autonomously working villagers that
gather wood/stone and construct a town (campfires, shelters, storehouses and
workshops), while players keep the normal survival gathering/crafting/building
gameplay. With all scenario environment variables unset, the original
Survival Island game (`survival-island`, 64×64 `主岛`, 32×32 `副岛`) is
completely unchanged.

Implementation is code-first TypeScript:

- `games/survival/scenario-config.ts` — module-load scenario env parsing/validation.
- `games/survival/map.ts` — deterministic `generateIslandTownMap(seed, size)`.
- `games/survival/island-town.ts` — components, targets/blueprints, villager
  spawn planning, systems, content payload additions, snapshot/offline hooks,
  diagnostics (`getIslandTownStats`).
- `games/survival/index.ts` — scenario `GameDefinition`
  (`createIslandTownGame`, id `survival-island-town`) plus the default
  `createSurvivalGame` (id `survival-island`).
- `scripts/island-town-sim.ts` — headless lab (`pnpm sim:island-town`).

## Activation and configuration

Enable the scenario for a `GAME=survival` world:

```bash
SURVIVAL_SCENARIO=island-town pnpm start
# Custom scenario size/seed/population:
SURVIVAL_SCENARIO=island-town \
  SURVIVAL_TOWN_SEED=12345 SURVIVAL_TOWN_MAP_SIZE=96 SURVIVAL_TOWN_NPC_COUNT=40 \
  pnpm start
```

| Variable | Default | Valid values | Effect |
| --- | --- | --- | --- |
| `SURVIVAL_SCENARIO` | unset/empty | `island-town` (or unset/empty) | Enables the scenario when `island-town`; unset/empty keeps default survival. Any other non-empty value throws `Invalid SURVIVAL_SCENARIO: ...`. |
| `SURVIVAL_TOWN_SEED` | `0x70a175` (`7381365`) | non-negative safe integer | Scenario map/NPC seed (also becomes `MAP_SEED` for the scenario island). Invalid values throw `Invalid SURVIVAL_TOWN_SEED: ...`. |
| `SURVIVAL_TOWN_MAP_SIZE` | `128` | integer `64..192` | Square main-island side length (`MAP_WIDTH = MAP_HEIGHT`). Invalid values throw `Invalid SURVIVAL_TOWN_MAP_SIZE: ...`. |
| `SURVIVAL_TOWN_NPC_COUNT` | `300` | integer `2..400` | Number of spawned villagers (minimum `2` so every town has at least one gatherer and one builder). Invalid values throw `Invalid SURVIVAL_TOWN_NPC_COUNT: ...`. |

Notes:

- All four variables are read once at module load in
  `scenario-config.ts`. `SURVIVAL_TOWN_SEED`/`SURVIVAL_TOWN_MAP_SIZE`/
  `SURVIVAL_TOWN_NPC_COUNT` are validated whenever present (fail-fast even if
  `SURVIVAL_SCENARIO` is unset), but only take effect when the scenario is
  enabled; with the scenario disabled the resolved `ISLAND_TOWN_CONFIG` stays
  at defaults and the default survival world is built.
- When enabled: `survivalGame.id` is `"survival-island-town"`; default
  view radius (`SURVIVAL_DEFAULT_VIEW_RADIUS`, used by `src/main.ts` when
  `VIEW_RADIUS` is not set) is `192` instead of `24`.
  `createSurvivalGame()` always returns the default `"survival-island"` game
  with no scenario hooks, even when the scenario module is loaded;
  `createIslandTownGame()` builds the scenario game explicitly.
- Scenario game components are `[...ALL_COMPONENTS, ...ISLAND_TOWN_COMPONENTS]`
  = 30 components (the default `ALL_COMPONENTS` remains 27), and systems are
  `[...survivalSystems, islandTownSystem]`. Commands stay the same 19
  survival commands. `SPACE_IDS` stays two spaces (`default`, `islet`).
- Default map/content/commands/entity counts and all default survival tests
  are unchanged.

## Map

`generateIslandTownMap(seed = MAP_SEED, size = ISLAND_TOWN_CONFIG.mapSize)`
builds a deterministic square island using only the five survival tile ids
(water `0`, sand `1`, grass `2`, forest `3`, rock `4`):

- Water border around all four edges; a **two-lobed wavy coastline** with
  carved bays (`bayNoise`), a **sand beach ring**, and a guaranteed **central
  grass clearing** of radius `9 * (size / 64)` (`18` tiles at size 128) for
  the settlement.
- Interior is grass/forest/rock from deterministic value noise; layout is
  deliberately distinct from the original `generateMap` radial island.
- Default scenario island: `128×128`, seed `0x70a175`, area factor
  `DEFAULT_AREA_SCALE = 4`. Map payload name for `default` space is
  `希望岛` (`ISLAND_TOWN_SPACE_NAME`); `islet` remains `副岛`.
- Main-island resources scale with area `4`: tree `140`, stone `48`,
  driftwood `48`, berry_bush `60`, iron_rock `24`, herb `40` (360 main-island
  nodes). The unchanged 32×32 islet contributes 47 nodes, for 407 total
  resource nodes in the default scenario world.
- Portals, player spawn, trader placement, per-space ecology and wildlife
  planners run unchanged; they place deterministically and safely on the new
  island (two portals, one per space; trader on `default`). The islet map and
  `SPACE_IDS` are not changed.
- In the scenario, main-island size/seed come from `SURVIVAL_TOWN_MAP_SIZE` /
  `SURVIVAL_TOWN_SEED`; `SURVIVAL_MAP_SEED` is ignored for the scenario main
  island. `SURVIVAL_WORLD_SCALE` and `SURVIVAL_ISLET_SEED` still control the
  islet size/seed and portal offsets (default `SURVIVAL_WORLD_SCALE=1` keeps
  the islet 32×32) and are persisted/validated in snapshot `gameState`.
- `generateMap(seed)` dispatches to `generateIslandTownMap` when the scenario
  is enabled; `SURVIVAL_MAP` equals it and `buildMapPayload(DEFAULT_SPACE)`
  reports `name: "希望岛"`, width/height and the scenario `floodable` sand
  indices.

## Villagers, settlement and components

Scenario-only components (defined in `games/survival/island-town.ts`,
exported as `ISLAND_TOWN_COMPONENTS`, never appended to `ALL_COMPONENTS`):

| Component | Shape | Attached to | replicated / persist / cadence |
| --- | --- | --- | --- |
| `Villager` | `{ id: string; name: string; role: "gatherer" \| "builder" \| "settler" }` | kind `villager` entity with transform | `true` / `true` / `replicateEveryTicks: 4` |
| `Settlement` | `{ center: {x,y}; stock: {wood,stone}; buildings: {campfire,shelter,storehouse,workshop}; lastPlanTick; startedTotal; completedTotal; founded }` | global `world` singleton | `true` / `true` / `replicateEveryTicks: 5` |
| `ConstructionSite` | `{ id: string; kind: "campfire" \| "shelter" \| "storehouse" \| "workshop"; progress: number; required: number; startedTick: number }` | kind `construction-site` entity with transform | `true` / `true` / `replicateEveryTicks: 3` |

Transient AI/runtime state (targets, node lists, anchors, schedule suffix
needs, builder assignments, site candidates) lives only in a
`WeakMap<World, IslandTownRuntime>` and is rebuilt deterministically from the
world after snapshot restore.

### Villager spawning and roles

On fresh scenario world creation (`onCreate`, after the base survival world is
created), a deterministic settlement center is chosen on safe land south-west
of the player spawn, avoiding the player spawn, trader and portals. Then
`npcCount` villagers are spawned:

- Candidate tiles are grass/forest/rock only (water and sand/beach tiles are
  excluded), non-tide-floodable and safe from tide (`isPositionSafeFromTide`),
  excluding tiles within 2.2 of the settlement center, player spawn, trader
  and default portals, and tiles occupied by existing base-ecology
  entities/structures. Candidates are deterministically
  shuffled with the seed-derived RNG, the first `npcCount` are selected, and
  those are sorted by distance to the settlement center so the **nearest**
  become gatherers, next builders and the rest settlers. Spawn positions are
  therefore spread across the whole island (deterministic and collision-safe).
- IDs/names are `villager-001`, `岛民-001`, … (`villager-NNN`, `岛民-NNN`).
- Role counts (`computeVillagerRoleCounts(npcCount)`):
  - `gatherers = min(n, max(1, round(n * 0.1)))`
  - `builders = min(n - gatherers, max(1, round(n * 0.05)))` (0 if no remainder)
  - `settlers = n - gatherers - builders`

  At the default `300`: **30 gatherers, 15 builders, 255 settlers**. At the
  minimum `2`: 1 gatherer, 1 builder, 0 settlers (targets: 1 campfire, 1
  shelter, 1 storehouse, 0 workshop; deterministic completion at tick 1168).
- Villagers are pure town NPCs: kind `villager`, transform + `Villager` only
  (no `PlayerInfo`, `Inventory`, `Needs` or `Health`).

### Buildings, targets and costs

`ISLAND_TOWN_BUILDINGS` defines four blueprints:

| kind | label | target count for `n` NPCs | at `n=300` | cost (wood + stone) | `workTicks` | capacity | completed entity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `campfire` | 篝火 | `max(1, ceil(n / 60))` | 5 | 3 wood + 2 stone | 120 | — | kind `campfire` + `Campfire { fuelTicks: 2400, maxFuelTicks: 2400, lit: true }` |
| `shelter` | 住所 | `ceil(n / 10)` | 30 | 5 wood + 1 stone | 220 | 10 | kind `shelter` (transform only) |
| `storehouse` | 仓库 | `max(1, floor(n / 100))` | 3 | 8 wood + 3 stone | 300 | — | kind `storehouse` (transform only) |
| `workshop` | 工坊 | `floor(n / 75)` | 4 | 10 wood + 4 stone | 380 | — | kind `workshop` (transform only) |

The default 300-NPC target set is **42 buildings** (5 + 30 + 3 + 4).
Completed villager campfires are ordinary `Campfire` entities, so they burn
fuel, can be refueled and warm nearby players through the normal
`needsSystem` (`Status.nearFire`). `TownBuildingDef` entries in content carry
`kind`, `label`, `cost`, `workTicks`, optional `capacity` (shelter = 10) and a
Chinese `description`; `shelter` has no other special behavior yet.

### Construction planning

- **Build schedule**: deterministic round-robin over
  `campfire → workshop → storehouse → shelter` until each kind reaches its
  target count (`buildIslandTownSchedule`).
- **Concurrency**: at most **2 active construction sites** at once
  (`ISLAND_TOWN_MAX_CONCURRENT_SITES`), and at most **4 builders assigned per
  site** (`ISLAND_TOWN_MAX_BUILDERS_PER_SITE`).
- **Materials**: a site can start only if the settlement stock covers its full
  blueprint cost. The cost is deducted atomically at site start
  (`startedTotal` increments, site id `site-001`, `site-002`, …, and
  `lastPlanTick` updates). There is no double spending: sites are created and
  charged sequentially within the tick, and gathering stops once stock covers
  the projected needs of the remaining schedule.
- **Site placement** (`chooseSitePosition`): deterministic non-tide-floodable
  grass/forest/rock tile centers (water and sand/beach tiles excluded, also
  `isPositionSafeFromTide`) within radius `centerClearRadius = 4` ..
  `min(50, max(8, size * 0.4))` (50 at size 128), sorted by distance to
  center (then y, x). A candidate must be at least **4 tiles** from existing
  sites and completed town buildings, at least **3 tiles** from the player
  spawn, default portals and any trader/portal entities, and have no entity
  within `0.6` tiles (`queryRadius`). Existing buildings are never moved.
- **Builders**: when the active-site set changes, builders are reassigned
  deterministically: for each site (ascending entity id), take the nearest
  unassigned builders up to 4 (distance² then entity id). Builders move to
  within build range `2.0` tiles at speed `3.2` tiles/s. Each tick an arrived
  assigned builder adds `1` progress; once at least one **workshop** is
  completed (`settlement.buildings.workshop > 0`), every working builder adds
  `+1` extra progress on ticks where `tick % 4 === 0` (i.e. +1 extra per
  working builder every 4th tick). Progress is clamped to `required`.
- **Completion**: finished sites are completed in ascending site entity id
  order: the `construction-site` entity is destroyed, the final entity is
  created at the **same transform** (campfires include the `Campfire`
  component), `buildings[kind]` and `completedTotal` increment, and a
  `construction-completed` event is emitted.

### Behavior details

- **Gatherers (30 by default)** — collect wood from `tree`/`driftwood` nodes
  and stone from `stone` nodes while the settlement stock is below the
  projected suffix need of the remaining unstarted build schedule. When both
  materials are needed, villagers with `index % 4 === 3` gather stone and the
  rest wood (≈3:1 wood/stone); when only one is needed, all active gatherers
  target that material. They move at `2.8` tiles/s, gather within `1.6` tiles
  with a `20`-tick cooldown, harvest `1` from the `ResourceNode`
  (`remaining - 1`; on depletion set `respawnAtTick = tick +
  RESOURCE_DEFS[kind].respawnTicks`), add `1` wood/stone directly to
  `Settlement.stock` according to the resource yields, and pick the nearest
  valid node (tie → lower entity id). A stuck gatherer ignores the target for
  200 ticks. No `gather` events or notices are emitted for NPCs. If no
  material is needed, gatherers idle near town.
- **Builders (15 by default)** — travel at `3.2` tiles/s to assigned sites,
  build within `2.0` tiles as above, and idle near town when no site is
  active. They are assigned only when the active site set changes (nearest
  free builders).
- **Settlers (255 by default)** — travel at `2.0` tiles/s to deterministic
  golden-angle ring anchors around the settlement center: ring radius is
  `ringMax * (0.4 | 0.7 | 1.0)` cycled by villager index with
  `ringMax = min(20, max(6, mapWidth * 0.14))` (`≈17.9` tiles at 128), angle
  `index * 2.399963229728653 rad` (golden angle), snapped to safe land. After
  arrival they occasionally wander within a small safe radius (`0.8..2.8`
  tiles) at deterministic hash-selected intervals (`140 + hash % 180` ticks).
  All villagers use collision-safe `moveWithEntityCollision` (walkable land,
  wall/tide aware) and steer around obstacles with rotated fallback steps;
  any step that would enter tide-floodable sand or an unsafe-from-tide
  position (`isPositionSafeFromTide`) is rejected, so NPCs stay on
  non-floodable ground at all tide phases.
- **Movement cadence**: idle/homing/wandering villagers (including settlers)
  update movement at stride 2 — a 10 Hz update with a doubled step and the
  same speed — to reduce transform replication; gatherers/builders moving to
  active tasks still move every tick.
- When gatherers/builders have no work, their anchors are jittered safe
  positions near town (radius `3.5..8.5` around center) and idle speed is
  `1.8` tiles/s; settlers keep their ring anchors and idle/wander there.
- Players keep normal survival gathering/crafting/place behavior; NPCs do not
  interact with player inventories and emit no gather/movement events.

## Events and content additions

Broadcast events emitted via `ctx.emitAll` (in addition to all normal
survival events):

| Event | Payload | When |
| --- | --- | --- |
| `settlement-founded` | `{ x, y, npcCount, targets: { campfire, shelter, storehouse, workshop } }` | Once, on the first scenario system tick (`Settlement.founded` flips to `true`). |
| `construction-started` | `{ entityId, id, kind, x, y, required, startedTick }` | When a `construction-site` entity is created and its materials are deducted. |
| `construction-completed` | `{ entityId, siteEntityId, siteId, kind, x, y }` | When a site completes and its final building entity is created (`entityId` = final entity, `siteEntityId` = destroyed site). |

On join in the scenario game only, the `content` event is
`buildIslandTownContentPayload()`: the normal survival content payload plus:

- `scenario`: `{ id: "island-town", seed, mapSize, npcCount, targets }`
- `buildings`: `TownBuildingDef[]` for the four blueprints
  (`kind`, `label`, `cost`, `workTicks`, optional `capacity`, `description`).

The default survival content payload has neither `scenario` nor `buildings`
(and its `content` event is unchanged). The `map` event carries the scenario
map payload (`name: "希望岛"` for `default`).

## Snapshot, restore and offline

- Scenario `saveState()` returns
  `{ scenario: "island-town", seed, mapSize, npcCount, worldScale, isletSeed,
  isletWidth, isletHeight }`; the snapshot `gameId` is
  `"survival-island-town"`. The additional fields guard the scenario's
  islet/portal/scale environment.
- Scenario `restoreState(world, state)` validates a plain object, that
  `state.scenario === "island-town"`, that `world` has the `Settlement`
  singleton, and that `seed`, `mapSize`, `npcCount`, `worldScale`,
  `isletSeed`, `isletWidth` and `isletHeight` exactly match the current
  module config. A mismatch throws
  `Island town snapshot config mismatch: snapshot {...} does not match current {...}`
  (and does not fall back to a fresh world). Changing any of the scenario
  env vars (`SURVIVAL_TOWN_*`, or the islet/portal-affecting
  `SURVIVAL_WORLD_SCALE` / `SURVIVAL_ISLET_SEED`) therefore requires a fresh
  world/snapshot (restore is fail-fast).
- The transient `IslandTownRuntime` WeakMap entry is dropped on restore and
  rebuilt on the next tick from persisted components/entities; all
  `Villager`, `Settlement`, `ConstructionSite` and final building entities are
  persisted plain data and resume building (including mid-build active sites
  with progress). Because transient runtime state (gatherer targets/cooldowns,
  builder assignments, wander timers) resets on restore, two restores of the
  same snapshot continue deterministically relative to each other, but the
  continuation may differ slightly from an uninterrupted live run.
- The default survival game defines **no** `saveState`/`restoreState` (and no
  `gameState`).
- Scenario `advanceOffline(world, ctx)` runs the base
  `advanceSurvivalOffline` closed-form progression (clock/season/weather/tide,
  resources/crops/campfires/spoilage/corpses/dead respawn, daily
  ecology/wildlife, final wolves state, progression — no events) and then
  drops the transient runtime. Villagers, construction sites, completed town
  buildings and settlement stock/buildings/counters stay **frozen** across the
  offline jump; no scenario events are emitted offline. Online stepping
  resumes construction afterwards with the same restored-runtime caveat
  above.

## Headless lab (`pnpm sim:island-town`)

`scripts/island-town-sim.ts` sets `SURVIVAL_SCENARIO=island-town` (and the
resolved seed/size/NPC env) before importing the game, creates a fresh
scenario `WorldServer` at 20 tps with the scenario view radius, steps for the
requested in-game days, and prints town metrics.

```bash
pnpm sim:island-town
pnpm sim:island-town --days 2 --seed 0x70a175 --map-size 128 --npc-count 300 --json
pnpm sim:island-town --days 2 --record /tmp/island-town.jsonl --sample-every 120 --quiet
pnpm exec tsx scripts/island-town-sim.ts --help
```

| Flag | Meaning |
| --- | --- |
| `--days <1..3650>` | Simulated in-game days at 20 tps, 1200 ticks/day (default `2`). |
| `--seed <non-negative safe integer>` | Scenario seed (default `0x70a175` / `7381365`). |
| `--map-size <64..192>` | Square island size (default `128`). |
| `--npc-count <2..400>` | Villager count (default `300`). |
| `--record <path>` | Write a survival JSONL evolution trace to `path`; missing/unwritable paths fail the run (exit 1) with a clear error. |
| `--sample-every <1..1000000>` | Trace sample cadence in ticks (default `120`). |
| `--quiet` | Suppress the compact summary lines (final JSON block still prints). |
| `--json` | Print only compact JSON metrics on stdout. |
| `--help` | Show usage. |

Environment defaults when flags are omitted: `SURVIVAL_TOWN_SEED`,
`SURVIVAL_TOWN_MAP_SIZE`, `SURVIVAL_TOWN_NPC_COUNT` (validated with the same
ranges; the script itself forces `SURVIVAL_SCENARIO=island-town`).

Exit codes: **0** town completed within the run, **1** town incomplete (or
runtime error, including trace recording failure), **2** invalid arguments.

Recording failures are not silently ignored: if `--record` cannot start or
finish (for example a nonexistent/unwritable path), the CLI throws
`Failed to start trace recording at <path>: ...` or `Failed to finish trace
recording at <path>: ...`, exits **1**, and emits no metrics JSON/`tracePath`.
The default 2-day exit-code-0 run applies to the default 300 NPCs; allowed
higher counts can need more than 2 days (400 NPCs with the default seed/map
complete at tick 2376, close to the 2400-tick limit: use `--days 3`, and note
`--days 2 --npc-count 400` may exit 1 incomplete on harder configs).

JSON metrics include: `gameId` (`survival-island-town`), `worldId`
(`island-town-sim`), `seed`, `mapSize`, `npcCount`, `days`, `ticks`,
`elapsedMs`, `msPerTick`, `completeTick` (null if not complete), `townComplete`,
`targets`, `buildings`, `startedTotal`, `completedTotal`, `activeSites`,
`stock`, `npcs { count, roles }`, `map { width, height, name }`, `resources
{ total, remaining, depleted }`, `entities` (world entity count) and optional
`tracePath`.

Measured default run (`--days 2 --json`, Node 22):

- 2400 ticks, **town complete at tick 1900** (deterministic), 42/42 buildings
  (`campfire 5, shelter 30, storehouse 3, workshop 4`), final stock `wood 1,
  stone 0`, active sites `0`.
- 300 NPCs (`gatherer 30, builder 15, settler 255`), map `希望岛`
  128×128, 407 resource nodes (`remaining 1034`, `depleted 0`), 851 entities.
- ≈0.27 ms/tick (~650 ms total) on the reference machine; timing is
  diagnostic, only `completeTick`/counts are deterministic.

`--record` uses the shared `LiveTraceRecorder` and writes the regular
survival JSONL trace (meta + samples): `meta.gameId` is
`"survival-island-town"`, `meta.spaces.default` is the 128×128 `希望岛` map
(name/tiles/floodable), `spaces.islet` is unchanged, and sample
`counts`/`entities` include the new entity kinds. Trace schema v1 is
unchanged; sample entity entries still carry only the existing optional
fields (`hp`, `remaining`, `lit`, `ready`), so villager roles and construction
progress are not dumped in traces.

## Clients and observer

`clients/web/index.html` (survival browser client) renders the scenario
additively and hides everything when a world has no scenario entities:

- **Villagers**: drawn as role-colored figures (gatherer green, builder amber
  hat, settler blue accent) with hover tooltip (name/role); name labels render
  only on the hovered villager so 300 NPCs do not flood the map (kind label
  `村民` is used in panels/logs).
- **Construction sites**: amber blueprint pad + scaffolding + scaffold pulse,
  blueprint silhouette per target kind, progress bar/label from
  `ConstructionSite.progress / required`, hover tooltip with target kind and
  progress.
- **Buildings**: `shelter`, `storehouse`, `workshop` have dedicated drawings
  and hover tooltips; villager-built `campfire` renders as a normal campfire.
- **HUD**: `#hud-town-chip` shows `村民 N · 施工 N · 建筑 N` from the
  replicated `Settlement` singleton as the authoritative source: total
  villagers from content `scenario.npcCount`, active sites from
  `startedTotal - completedTotal`, and building totals from
  `Settlement.buildings` (including campfires), so counts stay correct under
  AOI. The detailed title breaks down building kinds and roles from visible
  villagers (`视野内` prefix on the role breakdown when the visible villager
  count differs from `scenario.npcCount`); hidden when all town counts are
  zero. Accessible game summary includes the town counts.
- **Events**: `settlement-founded`, `construction-started` and
  `construction-completed` are localized in the log/toasts (聚落建立 / 开始施工 /
  建筑落成 with Chinese building labels and coordinates).
- Region/map name comes from the `map` payload (`希望岛` on the scenario
  main island) rather than the hard-coded region label; default worlds still
  show `主岛`/`副岛`.

`clients/observer/index.html` (trace dashboard) supports scenario survival
traces without a schema change:

- New kind labels/styles/shapes: `villager` (person), `construction-site`
  (scaffold), `shelter` (house), `storehouse` (granary), `workshop`; new
  legend row and filter group **聚落** (`settlement`) containing
  `villager`, `construction-site`, `shelter`, `storehouse`, `workshop`.
- Population table adds a `村民` row when villagers exist; the "other" counts
  table includes the new kinds; construction-site/buildings get map labels;
  villagers only show name labels while hovered so hundreds do not flood the
  map.
- Survival trace detection is unchanged (town is detected by `gameId ===
  "town"` / town map without `spaces`; everything with `spaces` is survival),
  so `meta.gameId === "survival-island-town"` renders in survival mode with
  the `希望岛` 128×128 map, tides, resources, counts and charts. Trace format
  itself is unchanged.

## Live server and trace

```bash
# Server (default world id becomes survival-island-town, view radius 192)
SURVIVAL_SCENARIO=island-town pnpm start

# Optional live trace (survival recording, includes scenario entity kinds)
SURVIVAL_SCENARIO=island-town TRACE_RECORD_PATH=tmp/island-town-live.jsonl \
  TRACE_SAMPLE_EVERY=120 pnpm start
# Then:
pnpm serve:client      # http://127.0.0.1:5173 -> ws://127.0.0.1:3000
pnpm serve:observer    # http://127.0.0.1:5174/clients/observer/index.html?trace=/tmp/island-town-live.jsonl&follow=1
```

- `WORLD_ID` defaults to the game id, i.e. `survival-island-town` in the
  scenario (snapshot `data/worlds/survival-island-town.json` under file
  storage) unless overridden; the default game remains `survival-island`.
- `TRACE_RECORD_PATH` works because the game is still selected with
  `GAME=survival` (single-world) or `WORLDS="<id>:survival"` (multi-world);
  the recorder uses the active game id (`survival-island-town`). The trace is
  truncated on server start and includes meta/samples (no scenario events are
  recorded beyond standard survival trace samples).
- `VIEW_RADIUS` is 192 by default in the scenario; setting `VIEW_RADIUS`
  explicitly (for example in production Compose where it is pinned) overrides
  it. With 300 villagers at radius 192, join state is large (~180 KB) and an
  active client can see ~0.4–0.6 MB/s peak while the town is busy; use a
  smaller `VIEW_RADIUS` for remote/production clients or expect the higher
  bandwidth (local demo is fine). The authoritative `Settlement` HUD counts
  stay correct with a smaller radius.
- `SURVIVAL_SCENARIO=island-town` is module-load global for survival worlds
  in the process; a snapshot saved under another seed/size/NPC count/world
  scale/islet config fails fast on restore. Restarting with the same env
  resumes NPCs, construction sites, buildings and stock; restored-world
  continuation is deterministic relative to other restores of the same
  snapshot but may differ slightly from an uninterrupted run because
  transient runtime state resets (see Snapshot, restore and offline).

## Tests

- `tests/survival/island-town.test.ts` — **12 tests** covering:
  - default survival unchanged (game id/components/map/seed/space name/no
    snapshot hooks); scenario activation (game id, 30 components, cadences,
    snapshot hooks, view radius 192, exported default factory); invalid env
    rejection (including `SURVIVAL_TOWN_NPC_COUNT` bounds `2..400`) and custom
    env application; additive content payload (scenario/buildings, fresh JSON
    copies).
  - scenario map determinism/water border/all biomes/central clearing/name
    `希望岛`/area-scaled resources/portals/trader safety/distinct layout.
  - 300 deterministic spread villagers (ids/names roles 30/15/255, safe
    distinct non-sand tide-safe tiles, no player components, deterministic
    across worlds/ticks, bounded town growth); 300-NPC per-tick performance
    budget.
  - gathering/building loop on a small 24-NPC world (material increases and
    atomic deductions, sites ≤2, progress, builder movement, depleted node
    respawn tick scheduling, all targets complete, final entities at site
    transforms, lit campfire warms a joined player, post-completion
    stability, sparse events + content/map events, no NPC gather events);
    default 300-NPC completion ≤2400 ticks, exact building counts, walkable
    tide-safe ends, settlers in town ring.
  - snapshot mid-build (`gameState` metadata including
    `worldScale`/`isletSeed`/`isletWidth`/`isletHeight`, same-snapshot restore
    determinism across independent restores and continuation to completion,
    offline freeze with base clock advancing, resumed progress) and snapshot
    state validation/config mismatch fail-fast (seed/mapSize/npcCount/
    worldScale/isletSeed/isletWidth/isletHeight/shape, end-to-end `WorldHost`
    rejection).
- `tests/survival/` has **23 files / 260 tests**; the full suite has
  **102 files / 1026 tests** (`pnpm test`), and `pnpm typecheck`,
  `pnpm build`, `pnpm sdk:check` pass. Existing default survival tests are
  unchanged.
