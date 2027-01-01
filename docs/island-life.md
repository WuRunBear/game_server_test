# Survival Island-Life scenario (living-island vertical slice)

The **island-life** scenario is an opt-in expansion of the Survival Island
validation game (`games/survival/`). It populates the deterministic 128×128
`希望岛` island with ~50 autonomous islanders driven by needs, utility goal
selection and a bounded GOAP planner, a local 64×64 ecology layer with slow
regrowth and no magic restocks, a rabbit/boar/wolf food web, social
interactions (deterministic Chinese dialogue, bounded bonds, food sharing),
village facilities and a small shared economy (camp+ storehouses with
`LifeStorage`, village/town workshops and berry crops), a persisted settlement
task board and stage-based long-term goals (`LifeTasks`), a planned island
layout (four zoned village sites with internal lanes/lots, connecting trails,
a highland/forest sector and a freshwater lake/stream; `TILE_PATH` paths), and
settlements that grow from `survival` → `camp` → `village` → `town` and gate
social/leisure/facility/farm/build behavior by stage. Rabbits, boars and
wolves live in persistent social groups (warrens/sounders/packs): deterministic
clustered spawning, shared home range/forage roaming, herd alarm/fleeing, pack
hunting with kill sharing and herd ids inherited by offspring.

With all scenario environment variables unset, the original Survival Island
game (`survival-island`, 64×64 `主岛`, 32×32 `副岛`) is completely unchanged.
`SURVIVAL_SCENARIO=island-town` keeps the prior **300-NPC fixed-script
construction lab** described in [`docs/island-town.md`](island-town.md); the two
scenarios are mutually exclusive module-load choices and share the named map
generator and `Villager` component.

Implementation is code-first TypeScript:

- `games/survival/scenario-config.ts` — module-load scenario env parsing/validation.
- `games/survival/map-core.ts` — pure tile ids (`0..5`, incl. `TILE_PATH`),
  biome names, map types, PRNG/hash/value-noise primitives.
- `games/survival/map.ts` — tile queries, collision and spawn planners;
  re-exports the planned island generator and plan helpers from
  `island-plan.ts`, `希望岛` payload name.
- `games/survival/island-plan.ts` — deterministic planned-map pipeline
  (coast/highland/forest/lake/stream → regions → zoned village sites with
  planned lots/lanes → A* trails → validation → region stats), plan-aware
  spawn/resource helpers (`getIslandLifePlan`, `islandLifePlanForMap`,
  `settlementSiteForPoint`, `islandLifeExclusionTiles`,
  `planIslandLifeResourceSpawns`, `ISLAND_LIFE_LAYOUT_VERSION = 2`).
- `games/survival/island-life.ts` — components (incl. `LifeStorage`,
  `LifeTasks`), content payload additions, spawn planning, ecology/animal/NPC/
  settlement systems, stage evaluation and gating, facility/storage/farming
  helpers and actions, settlement task board/stage long-term goals/guided task
  helper, social helpers, snapshot/offline hooks, diagnostics
  (`getIslandLifeStats`).
- `games/survival/life-herds.ts` — deterministic animal herd planner
  (`planAnimalHerds`, `splitAnimalHerdSizes`, `HerdSpawnMember`,
  `AnimalHerdPlan`, `HerdSpecies`): compact warrens/sounders/packs around safe,
  spaced centers with both sexes per group.
- `games/survival/life-goap.ts` — pure GOAP action definitions, symbolic
  state/conditions/effects and bounded Dijkstra planner.
- `games/survival/index.ts` — `createIslandLifeGame()` (game id
  `survival-island-life`), `survivalGame` selection, view radius.
- `scripts/island-life-sim.ts` — headless lab (`pnpm sim:island-life`).
- `clients/web/index.html` — life/settlement HUD chip (incl. facilities/
  storage/workshops/crops when present), settlement goal/task sidebar panel,
  entity inspector with storehouse `LifeStorage` stock details, speech and
  Chinese life-event log.

## Scope and caveats (vertical slice)

This is a deliberately small **vertical slice**, not a finished life sim:

- **Main island only.** Life systems simulate entities in the `default` space
  (the 128×128 `希望岛`). The unchanged 32×32 islet keeps its legacy resources
  and initial rabbits/boars; those creatures receive `LifeCreature` components
  (so they persist/replicate consistently) but are **not driven** by
  `lifeAnimalSystem`, and the legacy `enemiesSystem` is skipped globally in this
  scenario — islet wildlife is static. New wolves spawn only on the main island.
- **Shared world, partial coupling.** Players keep the ordinary survival
  commands (move/gather/use/craft/place/attack/drink/fish/trade/etc.) on the
  same island. Players and islanders share the same `ResourceNode` depletion,
  campfires, crops and clock. However:
  - legacy player `fish` does **not** consume `LifeEcology.fish` (only NPC
    fishing draws down the local fish cell);
  - player `attack` destroys animals through the legacy combat path (drops
    `raw_meat`, emits `defeated`/`hit`) and is not recorded as a `life-event`
    hunt/death; because `enemiesSystem` is skipped, wolves/boars do not attack
    players in island-life (NPCs are the hunters/prey of the food web);
  - player gathering follows the base tool rules and depletes shared nodes
    but does not consume local grass; NPCs gather tree/driftwood/stone/berry/
    herb without tools and do not wear tool durability;
  - online `spoilSystem` still spoils every inventory including NPC
    inventories (perishables become `rotten`); NPCs discard rotten stacks on
    think or when making inventory room (see Action execution), and offline NPC
    inventories are frozen (see Snapshot/offline);
  - deaths remove the entity directly (NPC or animal) with **no corpse/loot**;
    natural/injury animal deaths emit a `death` event, while kills by NPC hunts
    or wolf predation emit `hunt`/`predation` instead;
  - `LifeEcology` is server-only (`replicated: false`) and carries persisted
    cumulative counters (`stats`); clients receive `LifeSettlements` (world
    singleton, cadence 10), `LifeStorage` (on storehouses, cadence 8) and
    `LifeTasks` (world singleton, cadence 10: task board + stage goals) plus
    replicated `LifeAgent`/`LifeCreature`/`LifeShelter` entities and infer
    needs/animal HUD from those entities rather than receiving the ecology
    grid.
  - NPC-built `storehouse`, `workshop` and `crop` entities are shared with the
    base survival world: stored stock is plain counts and does not spoil
    (online or offline), while withdrawing into an inventory creates a fresh
    spoil window (`spoilAtTick = withdrawTick + item.spoilTicks`). Players have
    no command to deposit/withdraw `LifeStorage`; NPC crops are ordinary `crop`
    entities with `Crop`, so the base `cropsSystem` grows them and the player
    `gather` command can harvest a mature plot (2 berries, resets
    `{growth:0,ready:false}` without emitting a `life-event`).
- **Restore continuation caveat.** Transient planner/action/reservation state
  (current plan, targets, progress, nav path/waypoints and stuck counters,
  failure penalties, pair-talk cooldowns, task cooldowns
  (`taskCooldowns`), animal wander/repro timers, and settlement regression
  pressure `settlementRegressTicks` / structure-overlap cache) lives in a
  `WeakMap<World, LifeRuntime>` and is rebuilt from the world after snapshot
  restore or offline advance. Facility ownership is rebuilt
  deterministically from the four structure kinds' clusters plus nearest
  persisted settlement ids on restore/pre-cadence (see Snapshot, restore and
  offline), and stale saved settlement aggregates are reconciled from actual
  world entities instead of being trusted. Persisted state is deterministic,
  two restores of the same snapshot evolve identically, and fresh runs are
  deterministic; continuation may still differ slightly from an uninterrupted
  run (e.g. a restored settlement restarts its 180/240/300-tick regression
  hysteresis window and task cooldowns reset). `LifeSettlements`,
  `LifeAgent.settlementId/stage`, `LifeTasks` (saved tasks/goals) and
  `LifeEcology.stats` are persisted and survive restore/offline (saved
  `LifeTasks` entries are validated and kept as saved until the next 30-tick
  cadence; a saved assignee need not still exist and is cleared on that
  cadence). `getIslandLifeStats` is read-only (never creates a runtime) and
  falls back to the persisted counters. Unused runtime knowledge fields
  (`fireX`/`shelterX`) were removed.
- **Twenty-day stability is not immortality.** Needs decay continuously; the
  default 2-day run has enough time/resources for everyone to cope. Navigation
  uses cached tide-safe tile A* pathfinding, progress-based stuck detection,
  an emergency food override below hunger 30 and hunt-abort when needs are
  critical. Measured 2-, 5-, 10- and 20-day default probes with the planned map
  and animal herds all end with **50/50 survivors and 0 NPC deaths** (0
  dehydration/starvation/cold deaths through 20 days). Every planned village
  site develops: 4 settlements at 2/5/10/20 days; stage distribution 2d
  `4 village`, 5d `3 village + 1 town`, 10d `1 camp + 1 village + 2 town`, 20d
  `2 village + 2 town`; transitions founded / merged / advanced / regressed /
  dissolved: 2d `4/0/8/0/0`, 5d `4/0/11/2/0`, 10d `4/0/13/4/0`, 20d
  `4/0/16/6/0` — no settlement dissolves. Membership: 50 members / 0
  unaffiliated at 2/5/10 days and 48/2 at day 20. Day 20 has all four
  settlements non-survival with one storehouse, one workshop and 2–4 crops
  (`settlement-1` village 7, `settlement-2` village 5, `settlement-3` town 19,
  `settlement-4` town 17). Animal herds remain alive across 20 days (rabbit
  109/105/84/102, boar 35/52/46/18, wolf 8 throughout; herd counts 12/11/9/6)
  and resources recover locally (seed-bank plants, planned-quarry/rock stone
  scree: recovered stone 0/73/157/176). Task board created/completed/expired/
  active: 2d `18/8/0/10`, 5d `33/13/15/5`, 10d `49/29/19/1`, 20d
  `86/61/23/2`. Remaining balance limits at day 20: action failures socialize
  87, eat_from_storage 53, cook 49, hunt 31, withdraw_wood 15, plant_crop 12,
  harvest_crop 7, gather_stone 7, gather_berries 6, fish 4, gather_wood 4,
  withdraw_stone 4, rest 4, eat_raw 2, eat_berries 1, warm_up 1,
  warm_up_shelter 1, leisure 1; no build/craft failures. Longer runs are not
  guaranteed to preserve the population.
- **Raw food and spoilage risk.** `eat_raw` is a high-cost fallback (cost 20;
  raw meat −5 health, raw fish −3); cooking is strongly preferred. Perishables
  can spoil into `rotten`; NPCs discard rotten stacks on think/when making
  inventory room, and the cook handler aborts a long walk if carried raw food
  would spoil before arrival.
- **Not the island-town town.** There is still no fixed construction
  schedule/blueprint or `Settlement`/`ConstructionSite` component, and no
  town-wide economy/government; islanders build the one facility their stage
  asks for when utility/GOAP calls for it, and settlements remain emergent
  structure clusters. The **village facilities/shared economy slice** adds:
  camp+ one `storehouse` per settlement (`LIFE_STORAGE_CAPACITY = 60` shared
  `LifeStorage` stock), village/town one `workshop` per settlement (6 wood + 3
  stone, work 100; NPC tool crafting 30→20 ticks), and village/town berry
  `crop` plots around the settlement center (target `max(1, ceil(members/6))`;
  plant/harvest; harvest yields `CROP_BERRY_YIELD = 2` and resets the plot to
  `{growth:0,ready:false}`, keeping the entity). Structure ownership is strict
  own-settlement cluster sets for campfires/shelters/storehouses/workshops
  (so neighbor facilities/crops/storehouses are never counted or usable);
  crops belong only to the strictly nearest settlement center within
  `LIFE_SETTLEMENT_CROP_RADIUS = 20` (ties unowned), are counted/ready-looked-
  up/harvested/planted own-only, and are not cluster anchors. Stage thresholds
  include `minStorehouses` (village 1, town 1) and `minWorkshops` (town 1), and
  `structures` counts campfires + shelters + storehouses + workshops. On top of
  facilities/economy, a persisted settlement task board (`LifeTasks`) and
  per-settlement stage goals guide facility/farm/storage/tool work (see
  Settlement tasks and stage long-term goals). The four planned village sites
  give every probe a stable four-settlement baseline. Stage thresholds are
  **slice tuning for the current low population and simple structures** (2d:
  4 villages; 5d: 3 villages + 1 town; 10d: 1 camp + 1 village + 2 towns; 20d:
  2 villages + 2 towns); they are not a full town
  economy/government/content system. Future stages, buildings and life content
  are still to unlock. Stage/settlement simulation is main-island only (islet
  entities are untouched).
- **Village facilities and storage caveats.** Targets are one storehouse per
  camp+ settlement and one workshop per village/town settlement (live own-
  settlement count check plus per-settlement `${settlementId}:${kind}`
  reservation prevents duplicate concurrent builds; ownership, stage and
  build-site ownership are rechecked at build start and completion; the site
  must still resolve to the builder's settlement by strict nearest-center
  ownership). Facilities, crops and storehouses
  belong to one settlement only: a neighbor's storehouse/workshop/crop can
  never satisfy metrics, craft bonus, storage actions, planting or harvesting;
  multiple own storehouses are selected nearest-first by distance then eid.
  Stored `LifeStorage` stock is plain counts, is capacity-bounded
  (`total <= capacity`), preserves items indefinitely (no spoil while stored),
  and deposit keeps personal reserves (food 1, wood 2, stone 2). In the default
  probes storage ends with food 0 at days 2/5/10 and food 4 at day 20; total
  stock is 0 at day 2, 8 (wood 7 + stone 1) at day 5, 28 (food 1 + wood 23 +
  stone 4) at day 10 and 11 (food 4 + wood 3 + stone 4) at day 20
  (`eat_from_storage` 0/0/5/65 at days 2/5/10/20). Default crops grow from none
  at day 2 to live 6/ready 4 (cumulative plant 6/harvest 5) at day 5, live
  12/ready 12 (plant 12/harvest 19) at day 10 and live 18/ready 18 (plant
  18/harvest 92) at day 20; base `Crop` growth (including NPC plots) still
  advances during offline catch-up because it is part of the unchanged base
  offline path (see Snapshot/offline).

## Activation and configuration

Enable the scenario for a `GAME=survival` world:

```bash
SURVIVAL_SCENARIO=island-life pnpm start
# Custom seed/map/population:
SURVIVAL_SCENARIO=island-life \
  SURVIVAL_LIFE_SEED=12345 SURVIVAL_LIFE_MAP_SIZE=96 SURVIVAL_LIFE_NPC_COUNT=20 \
  pnpm start
```

| Variable | Default | Valid values | Effect |
| --- | --- | --- | --- |
| `SURVIVAL_SCENARIO` | unset/empty | `island-life`, `island-town`, or unset/empty | Selects the scenario. Any other non-empty value throws `Invalid SURVIVAL_SCENARIO: ...`. |
| `SURVIVAL_LIFE_SEED` | `0x1f1fe` (`127486`) | non-negative safe integer | Map/NPC/animal/trait seed (becomes `MAP_SEED` for the scenario island). Invalid values throw `Invalid SURVIVAL_LIFE_SEED: ...`. |
| `SURVIVAL_LIFE_MAP_SIZE` | `128` | integer `64..192` | Square main-island side length (`MAP_WIDTH = MAP_HEIGHT`). Invalid values throw `Invalid SURVIVAL_LIFE_MAP_SIZE: ...`. |
| `SURVIVAL_LIFE_NPC_COUNT` | `50` | integer `2..200` | Number of spawned islanders. Invalid values throw `Invalid SURVIVAL_LIFE_NPC_COUNT: ...`. |

Notes:

- All variables are read once at module load in `scenario-config.ts`.
  `SURVIVAL_LIFE_SEED` / `SURVIVAL_LIFE_MAP_SIZE` / `SURVIVAL_LIFE_NPC_COUNT`
  are validated whenever present (fail-fast even if the scenario is disabled),
  but only take effect when `SURVIVAL_SCENARIO=island-life`; with the scenario
  disabled `ISLAND_LIFE_CONFIG` stays at defaults and the default world is
  built unchanged.
- When enabled: `survivalGame.id` is `"survival-island-life"`; default view
  radius (`SURVIVAL_DEFAULT_VIEW_RADIUS`, used by `src/main.ts` when
  `VIEW_RADIUS` is unset) is `192` instead of `24`.
  `createSurvivalGame()` always returns the default `"survival-island"` game
  with no scenario hooks; `createIslandLifeGame()` builds the scenario game
  explicitly.
- Scenario components are `[...ALL_COMPONENTS, ...ISLAND_LIFE_COMPONENTS]`
  = `36` components (9 scenario components; default `ALL_COMPONENTS` remains
  `27`; island-town remains `30`). Systems are
  `[...survivalSystems, lifeEcologySystem, lifeAnimalSystem,
  lifeSettlementSystem, lifeAgentSystem]`.
  Commands remain the same 19 survival commands; `SPACE_IDS` stays two spaces
  (`default`, `islet`).
- Default map/content/commands/entity counts and all default survival tests
  are unchanged; invalid life env fails startup even in default/island-town
  modes. `SURVIVAL_LIFE_*` are documented in `.env.example`.

## Map

`generateIslandLifeMap(seed = MAP_SEED, size = ISLAND_LIFE_CONFIG.mapSize)`
builds a cached deterministic **planned** `希望岛` layout
(`ISLAND_LIFE_LAYOUT_VERSION = 2`, implemented in `games/survival/island-plan.ts`
and re-exported through `map.ts`) — distinct from the older island-town
geometry generator. The design adapts the reference map pipeline's principles
(layered deterministic stages, regions with stats, zoned layouts/lots,
deterministic placement with footprint checks, region-based local resources and
connectivity validation) to the survival tile set as code-first TypeScript.

- **Natural structure & regions**. Seeded two-lobed coast and beach ring, one
  rocky highland sector surrounded by a forest skirt, a freshwater lake and
  outward stream in the opposite sector, and open meadow corridors. Region
  stats (`getIslandLifePlan(seed, size).regions`) expose `name`/`label`,
  `tileCount`, `centroid` and `bounds` for `ocean`, `freshwater`, `beach`,
  `meadow`, `forest`, `highland`, `village`, `trail`.
- **Village sites & zoning**. `4` planned sites at 128 (`3` at 96, `2` at 64)
  are picked deterministically around the ring where the coast clears the
  clearing radius (radial factors `0.64..0.44`, angular offsets, separated by
  more than `2 × clearingRadius`, away from highland/lake/center/other sites).
  Each clearing (`10` radius at 128, `8` at 96, `6.5` at 64) is carved to grass
  with a `3×3` central plaza, cardinal lanes and planned lots (full layout 24
  lots: `4` campfire corner slots, `10` shelter lots in the NW/NE residential
  blocks, `1` storehouse and `1` workshop in the SW civic block, `8` crop plots
  in the SE field block; compact layout at small maps keeps 4/6/1/1/3). Lanes
  and lots use `TILE_PATH = 5` (`path` biome; walkable, not tide-floodable;
  ecology counts it as low vegetation `path * 18`). A small planned quarry rock
  outcrop sits just outside each clearing for local stone. A `3×3` central
  plaza is kept at the island center.
- **Trails**. Deterministic 4-neighbour A* trails connect every site plaza to
  the central plaza, avoiding planned lots (costs: existing path `0.6`, grass
  `1`, sand `1.8`, forest `2.2`, highland `4`, water `28` so narrow stream
  crossings can become fords/bridges). `pathTiles` and `freshwaterTiles` are
  exposed on the plan.
- **Validation & cache**. `getIslandLifePlan(seed, size)` caches per
  `(seed,size)`; `islandLifePlanForMap(seed, map)` matches only the planned map
  object. `validateIslandLifePlan` fails fast if dimensions/site/lot/spawn
  invariants break, if clearings overlap, if any site is unreachable, or if the
  main walkable component holds `<98%` of land tiles.
- **Planned NPC groups & home sites**. `planIslandLifeNpcSpawns` allocates
  islanders across sites (4 sites weights `36/24/20/20%` → `18/12/10/10` for
  50; 3 sites `40/30/30%`; 2 sites `50/50%`) and samples each site's grass
  spawn tiles (seeded per site; distinct, safe, non-water/sand/path/lot,
  excluding occupied tiles). Custom/non-planned maps fall back to the legacy
  island-wide safe-tile planner. Each islander's home site is derived from its
  `islander-NNN` id (`plannedHomeSiteForAgentId`): survival-stage
  campfires/shelters walk to that site's planned lots even when far away;
  settlement builds/crops resolve the settlement center to its site
  (`settlementSiteForPoint`, `lookupRadius = clearingRadius`) and use the
  matching planned lots. When planned lots are busy, overflow placement searches
  grass tiles in the same clearing ring instead of scattering around the agent;
  non-site/synthetic settlements keep the legacy ring `2.6..5.5`.
- **Planned local resources & exclusions**. `planIslandLifeResourceSpawns`
  places deterministic local quotas near every site (`tree 3`, `stone 2`,
  `berry_bush 2`, `herb 1`, `iron_rock 1`, `driftwood 1`, capped by spec/site
  count) within `site.radius + 10`, then fills the remaining spec counts
  island-wide; initial resources and boars/rabbits/wolves exclude planned
  clearings and the central commons (`islandLifeExclusionTiles`), while the
  config'd resource counts stay unchanged.
- **Animal herd spawning**. Main-island rabbits and boars are repositioned
  into compact planned groups via `planAnimalHerds` (default 40 rabbits → 7
  warrens of 5–6, 24 boars → 5 sounders of 4–5; 96/64 maps scale group counts
  with the same target sizes), around spaced safe centers excluding resources,
  clearings and player spawn; each group has both sexes and a tight initial
  spread (≤ ~3.6 tiles radius). Wolves spawn as one pack (4, 2m/2f) in forest
  near prey herds (`nearAnchors` preference) away from settlements/player;
  group ids `rabbit-N`, `boar-N`, `wolf-N` are stored in `LifeCreature.herdId`;
  islet creatures get `islet-rabbit`/`islet-boar` and stay static. Initial
  total animal counts are unchanged.
- Default: `128×128`, seed `0x1f1fe`, area factor `4`. Main-island resource
  counts unchanged: tree `140`, stone `48`, driftwood `48`, berry_bush `60`,
  iron_rock `24`, herb `40` (360 main-island nodes); the islet adds 47 nodes
  (407 total). `SURVIVAL_LIFE_SEED`/`SURVIVAL_LIFE_MAP_SIZE` control the main
  island; **`SURVIVAL_MAP_SEED` is ignored** in this scenario, while
  `SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED` still control the islet and
  portal scale/seed and are persisted/validated.
- `generateMap(seed)` dispatches to `generateIslandLifeMap` when the scenario
  is enabled; `SURVIVAL_MAP` equals it, and portals, player spawn, trader and
  base wildlife planners run on the new island unchanged. `buildMapPayload`
  emits `"5":"path"` in `biomes` only for maps that contain path tiles (default
  survival/island-town payloads remain five-biome); `SPACE_NAMES.default` stays
  `希望岛`. Both clients render the `path` biome (web palette, observer palette
  and `小径` terrain legend).
- Islanders still spawn on distinct safe interior land tiles with water, sand
  and tide-floodable or unsafe tiles excluded and portals/trader/player spawn
  avoided; initial needs are seeded in ranges: hunger/thirst `65..85`,
  energy `70..95`, warmth `75..95`, social `55..90`, health `100`.

## Components and entity kinds

Scenario-only components (defined in `games/survival/island-life.ts`, exported
as `ISLAND_LIFE_COMPONENTS`, never appended to `ALL_COMPONENTS`):

| Component | Shape | Attached to | replicated / persist / cadence |
| --- | --- | --- | --- |
| `Villager` (reused) | `{ id: string; name: string; role: "settler" }` | kind `villager` with transform | `true` / `true` / every 4 ticks |
| `LifeAgent` | `{ id, name, hunger, thirst, energy, warmth, social, health, goal, action, settlementId: string \| null, stage: LifeStage }` (0..100 satiety-style needs; goal/action codes; persisted settlement membership and stage; `"survival"`/`null` when unaffiliated) | kind `villager` with transform | `true` / `true` / every 4 ticks |
| `LifeCreature` | `{ species: "rabbit" \| "boar" \| "wolf", energy, water, sex: "m" \| "f", ageTicks, cooldownUntilTick, herdId }` (energy/water persisted to 3 decimals; `herdId` e.g. `rabbit-1`/`boar-2`/`wolf-1`, islet `islet-rabbit`) | existing `rabbit`/`boar`/`wolf` with `Health` + transform | `true` / `true` / every 4 ticks |
| `LifeShelter` | `{ ownerId: string; capacity: 6 }` | kind `shelter` with transform | `true` / `true` / every 8 ticks |
| `LifeBonds` | `{ bonds: Array<{ id, familiarity, trust, talks }> }` (≤12, strongest familiarity first) | kind `villager` | `false` / `true` |
| `LifeEcology` | `{ width: 64; height: 64; grass: number[]; moisture: number[]; fish: number[]; stats?: LifeStatsCounters }` (row-major 4096 cells each; persisted cumulative counters) | global `world` singleton | `false` / `true` |
| `LifeSettlements` | `{ settlements: LifeSettlement[]; nextId: number }` where `LifeSettlement = { id, x, y, stage, members, campfires, litCampfires, shelters, shelterCapacity, storehouses, storageCapacity, storageFood, storageWood, storageStone, workshops, crops, tools, foodUnits, stableTicks, foundedTick, stageSinceTick }` (see Life stages and settlements) | global `world` singleton | `true` / `true` / every 10 ticks |
| `LifeStorage` | `{ capacity: 60; stock: { berry, raw_fish, raw_meat, cooked_fish, cooked_meat, wood, stone } }` (plain non-negative integer counts; total ≤ capacity; `LIFE_STORAGE_ITEM_IDS` fixes the exact seven-key order) | kind `storehouse` with transform | `true` / `true` / every 8 ticks |
| `LifeTasks` | `{ tasks: LifeTask[]; goals: LifeSettlementGoal[]; nextId: number }` where `LifeTask = { id, settlementId, kind, progress, target, assigneeId, createdTick, updatedTick, expiresTick }` and `LifeSettlementGoal = { settlementId, stage, targetStage, maintain, requirements, metCount, totalCount, updatedTick }` (board + per-settlement stage checklist; see Settlement tasks and stage long-term goals) | global `world` singleton | `true` / `true` / every 10 ticks |

Entity kinds and lifecycle:

- `villager` — transform + `Villager` + `Inventory` (8 empty slots) + `LifeAgent`
  + `LifeBonds`; ids `islander-001..`, names `岛民-001..`, role `settler`. No
  `PlayerInfo`/`Needs`/`Health`; `LifeAgent.health` is their health. `Inventory`
  is owner-only and these entities have no owner key, so NPC inventories remain
  server-side (not replicated), though they are persisted and spoil online via
  the existing `spoilSystem`.
- `shelter` — transform + `LifeShelter` (`ownerId` is the builder's islander
  id, `capacity: 6`). Shared by all islanders (owner always allowed; others
  limited while fewer than `capacity` NPCs are within 2.6 tiles). No player
  command builds or uses shelters.
- `campfire` — ordinary survival `Campfire` + transform; built lit with full
  fuel (`CAMPFIRE_MAX_FUEL_TICKS = 2400`), then burns down through the existing
  `fireSystem`. Shared with players (lit fires warm players via `needsSystem`;
  players and islanders can refuel them — NPC refuel adds `WOOD_FUEL_TICKS =
  600` per wood, capped at `maxFuelTicks`, and relights the fire).
- `storehouse` — transform + `LifeStorage` (`capacity: 60`, empty stock on
  build). Built by a camp+ settlement member (one own per settlement); shared
  stock is read/written only by that settlement's members via NPC actions
  (multiple own storehouses are selected nearest-first; neighbor storehouses
  are never used). No scenario component besides `LifeStorage`; stored stock is
  not an inventory and does not spoil. No player command deposits/withdraws
  it. Every `storehouse` entity must carry a valid positive-capacity
  `LifeStorage` (and `LifeStorage` is invalid on non-storehouse entities);
  restore reconciles ownership/metrics from world entities.
- `workshop` — transform-only building. Built by a village/town member (one
  own per settlement); a live own-settlement workshop speeds NPC tool crafting
  from `ISLAND_LIFE_CRAFT_TICKS = 30` to
  `ISLAND_LIFE_WORKSHOP_CRAFT_TICKS = 20` (neighbor workshops give no bonus).
- `crop` — existing survival `Crop` + transform. Village/town members plant
  new berry plots (deterministic ring up to `LIFE_CROP_RING_MAX = 10` around
  the settlement center; 1 berry consumed per planting; site must be owned by
  the planter's settlement) and harvest mature own plots owned by the strictly
  nearest settlement center within `LIFE_SETTLEMENT_CROP_RADIUS = 20` (+2
  berries, resets `{growth:0,ready:false}`, keeps the entity; ties are
  unowned); the base `cropsSystem` grows all crops. Players can still
  `plant`/`gather` crops by the normal base rules (player gather resets the
  plot to `{growth:0,ready:false}` and yields 2 berries).
- `rabbit`/`boar`/`wolf` — existing kinds with `Health` (`ENEMY_DEFS: rabbit 10,
  boar 40, wolf 30`) + `LifeCreature`. Initial area-scaled main-island rabbits
  and boars plus **4 founder wolves** (`ISLAND_LIFE_WOLF_COUNT`, deterministic
  `planWolfSpawns` on forest tiles far from player spawn, fewer only if the map
  lacks candidate tiles; founder sexes alternate to guarantee a 2m/2f breeding
  pair); initial rabbits/boars are 40/24 on the default 128×128 main island
  plus 4/2 on the islet (scaled by area; at 64×64 the main island has 10/6),
  all carrying `LifeCreature` (islet creatures are static — see caveats).
- Feasible goals/actions codes: content `life.goals` is `drink`, `eat`, `warm`,
  `rest`, `socialize`, `shelter`, `heal`, `leisure`, `build_storehouse`,
  `build_workshop`, `farm`, `stockpile`, `task_food`, `task_harvest`,
  `task_tool`, `idle` (16 codes);
  content `life.actions` is `idle`, `moving`, `gathering`, `crafting`,
  `fishing`, `hunting`, `cooking`, `building`, `eating`, `drinking`,
  `resting`, `warming`, `talking`, `healing`, `relaxing`, `farming`,
  `storing` (17 codes); task actions reuse existing action categories
  (`gathering` for `gather_task_berries`/`harvest_task_crop`, `storing` for
  `deposit_task_food`, `crafting` for `task_tool`). Live `LifeAgent.action` values: `relaxing` for
  `leisure`, `farming` while planting a crop (after `gathering` if it had to
  pick a berry), `storing` for deposit/withdraw, `building` for
  storehouse/workshop, `gathering` for harvest, `eating` for
  `eat_from_storage`, `moving` while travelling to these targets.
- Deterministic traits per islander (`lifeTraitsFor(seed, index, id)`):
  `sociability`, `diligence`, `altruism` in 0..1, `foodPreference` in
  `berries | fish | meat | any`, and `homestead` (~28%, retained trait data;
  stage gating now governs shelter instead of a homestead utility bonus); they
  bias utility scores, GOAP costs and sharing willingness.

## Local ecology model (`LifeEcology`)

The 64×64 grid aligns to the square map (at the default 128×128 each cell
covers 2×2 tiles; cells are assigned by
`floor(x / map.width * 64)`, `floor(y / map.height * 64)`). A per-map cell-data
cache derives water fraction, rock fraction (`rockFrac`), grass carrying
capacity (from grass/forest/rock/sand tile fractions with deterministic
jitter), fish capacity (coastal water cells are richer than deep water),
water-distance BFS and, for every cell, the exact nearest safe shore-access
tile center (`waterTargetX/Y`): a walkable non-floodable land tile within
`ISLAND_LIFE_WATER_TARGET_RANGE = 1.5` of static water (ties break by y then
x). The same geometry is exported as `lifeWaterAccessTarget(map, x, y, seed?)`
and shared by NPC drinking/fishing and animal drinking; movement stops within
`ISLAND_LIFE_WATER_STOP_RANGE = 0.45`, leaving margin for the arrival check
(`isNearWaterAtTick`, radius `ISLAND_LIFE_WATER_ACCESS_RANGE = 2.2` for
drinking; fishing uses `ISLAND_LIFE_SHORE_SCAN_RANGE = 2.5`).

- **Initialization** (`createInitialLifeEcology`): water cells have moisture
  `100`, grass `0`, fish `cap * (0.45..0.83)` seeded by hash; land cells have
  fish `0`, moisture from a seeded base plus distance-to-water bonus plus a
  spring/opening-weather adjustment, and grass `cap * (0.72..0.97) * 0.95`
  seeded by hash. Cells stay bounded 0..100.
- **Step cadence**: `lifeEcologySystem` runs every `LIFE_ECOLOGY_STEP_TICKS = 30`
  ticks (deterministic from `ctx.tick`, no randomness). Weather/season come
  from the world singleton:
  - moisture diffuses toward the 4-neighbor average (`8%`), plus weather
    (`storm +2.4`, `rain +1.6`, `overcast +0.1`, `clear -0.25`), season
    (`winter -0.25`, `summer -0.15`), plus a shore pull when the cell is
    water-adjacent; water cells remain `100`;
  - grass grows slowly toward local capacity with season growth multipliers
    (`spring 1.0`, `summer 0.75`, `autumn 0.35`, `winter 0.08`), weather
    multipliers (`storm 1.35`, `rain 1.25`, `overcast 0.95`, `clear 1`) and
    moisture factor (`0.3 + 0.7 * moisture / 100`); a **zero-grass cell
    reseeds** either from a 4-neighbor with grass ≥15 (moisture ≥22, growth
    factor >0.08, `+0.35*growFactor`) or from a deterministic soil seed bank
    that sprouts `+0.12*growFactor` when moisture ≥20, growth factor >0.05 and
    `(stepNumber + cell*7) % 16 === 0`; above capacity grass decays slowly;
  - fish regrows slowly toward capacity on water cells (coastal faster;
    season `spring 1.0`, `summer 1.05`, `autumn 0.8`, `winter 0.6`; rain/storm
    `1.15`); a zero-fish cell only reseeds from an 8-neighbor with fish ≥10.
- **Depletion**: grazing consumes grass in the animal's cell; NPC gathering
  consumes a little grass at tree (`0.2`) and berry_bush/herb (`0.4`) nodes;
  NPC fishing at a water cell with stock ≥8 consumes `10`.
- **Resource nodes**: `tree`, `berry_bush` and `herb` recover slowly, at most
  `+1` remaining per node every ~20 ecology steps (per-node stagger
  `(step + eid*7) % 20 === 0`), only while the node's land cell has grass ≥20
  and moisture ≥20. A **living same-kind node within 10 tiles**
  (`ISLAND_LIFE_RECOVERY_NEIGHBOR_RADIUS`, excluding itself) is the fast seed
  source; without one (e.g. island-wide depletion), a deterministic soil
  seed-bank fallback still allows `+1` on roughly every third recovery attempt
  (`(floor(stepNumber/20) + eid) % 3 === 0`, ~1.5 game days,
  `ISLAND_LIFE_PLANT_SELF_SEED_EVERY = 3`). Each recovery resets
  `respawnAtTick` to `0`. `stone` slowly weathers `+1` from rocky substrate:
  `hasRockySubstrate` is true when the node's cell has `rockFrac > 0` or a
  4-neighbor cell has `rockFrac > 0`; recovery runs at cadence 80 ecology steps
  (`(stepNumber + eid*11) % 80 === 0`) and only starts at step 80
  (`ISLAND_LIFE_STONE_RECOVERY_MIN_STEP`). `iron_rock` and `driftwood` are
  finite and never recover. There are no timer respawns in this scenario
  (`resourcesSystem` skips legacy timer respawns; offline skips them too).
- **Legacy ecology/wildlife disabled**: in island-life `clockSystem` still
  updates clock/season/weather/tide (and ensures the legacy `Ecology` component
  exists), but skips the daily legacy ecology phase, daily rabbit/boar
  restocking, migration, disease and nightly wolf spawn/despawn;
  `resourcesSystem` skips timer respawns; `enemiesSystem` returns immediately.
  The legacy `Ecology` component therefore stays at initial values (and shows
  unchanged in traces) — the real ecology is `LifeEcology`.
- Default 2-day measurements: grass total `99510.8` (1891 grass cells, avg
  `24.29`), moisture avg `91.39`, fish total `88967.7` (2205 water cells);
  resources 360 main-island nodes with 91 depleted (655 remaining) and recovery
  counters `berry_bush: 89`, `tree: 102`; remaining tree 336 (17 depleted),
  driftwood 70 (13), stone 0 (48), berry_bush 121 (13), iron_rock 48, herb 80;
  fish is drawn down by NPC fishing and slowly regrown. Default 20-day: grass
  `99574` (avg `24.31`), moisture avg `99.91`, fish `109747.7`, resources
  remaining 780 / 42 depleted, recovered `berry_bush: 1162`, `tree: 519`,
  `stone: 178`; remaining tree 414 / driftwood 40 / stone 91 / berry_bush 107 /
  iron_rock 48 / herb 80 (driftwood 28 depleted, berry_bush 14 depleted, others
  0).

## Animal food web (rabbits / boars / wolves) and herds

`lifeAnimalSystem` replaces the legacy `enemiesSystem` for `LifeCreature`
entities in the `default` space. Each tick needs decay (`energy`: rabbit
`0.65/s`, boar `0.55`, wolf `0.45`; `water`: `0.95/0.85/0.8`), `ageTicks += 1`,
and death checks: old age (`rabbit 9000`, `boar 12000`, `wolf 16000` ticks),
starvation/dehydration (at energy/water 0, health drains `1.0`/`1.5` per
second; cause `dehydration` if water ≤0 else `starvation`), or injury
(`Health.current <= 0`, e.g. from player attacks). Energy/water are persisted
with 3-decimal precision (`clampStat`). Natural/injury deaths destroy the
entity (no corpse), update counters and emit a `life-event` death with text
`<species>倒下了` (`野兔倒下了`/`野猪倒下了`/`狼倒下了`); kills by NPC hunts or
wolf predation emit `hunt`/`predation` instead of `death`.

**Herd communities (`life-herds.ts` + runtime `herds`).** Every rabbit, boar
and wolf belongs to a persistent herd/warren/sounder/pack id stored in
`LifeCreature.herdId`. On spawn/restore, runtime groups members by id and
derives each herd's fixed territory `home` (initial group centroid; current
centroid on restore), shared `roam` target, alert state and wolf pack quarry.
Members stay cohesive around the herd centroid, share watering/forage
destinations, and remain visually clustered instead of scattering randomly.

- **Shared roaming & grazing**: each herd picks a deterministic forage cell
  within its territory (rabbit `12`, boar `14`, wolf `20` tile radius) scoring
  grass minus distance, refreshed every `110–190`/`160–270`/`200–330` ticks or
  earlier when the current forage cell's grass drops below 5. Members target a
  per-animal slot offset (`0.5–1.8`/`2.2`/`2.0` tiles) around the shared roam
  point; any member farther than cohesion radius (`rabbit 4.5`, `boar 5.5`,
  `wolf 7`) regroups toward the moving herd centroid first (even instead of
  grazing), and strays beyond territory walk back home. This produces
  wandering, grazing-together, patch-depletion and relocation cycles.
- **Herd alarm**: rabbits (wolves within `6`, hunting NPCs within `5.5`) and
  boars (wolves within `5`, hunting NPCs within `4.5`) detect threats; a
  detecting member sets the herd alert at the threat's position for 70 ticks
  and all members within alert radius (`rabbit 12`, `boar 11`) flee together.
  Reacting to an existing alert never refreshes it (no perpetual panic loop).
- **Wolves pack**: wolves share the pack `targetEid`/`targetUntilTick` (700
  ticks). A hungry member selects the nearest prey within 24 tiles (falling
  back island-wide if none nearby when hungry) and sets the pack quarry; pack
  mates within `+4` distance of the same prey join it rather than starting
  separate chases, chase at `3.9`, attack at ≤1.7 for `8` damage every 15
  ticks. On a kill, all living pack members within the pack share `+20`
  energy (killer `+35`) and the pack enters a `520`-tick hunt-ready cooldown
  (`huntReadyTick`); kills emit `predation` with `by` = wolf entity id and
  `byName: "狼"`. When not hunting wolves roam/drink as a pack.
- **Reproduction**: checked every `60..169` ticks, mature (`rabbit 220`,
  `boar 380`, `wolf 650` ticks), energy ≥60, water ≥42, `cooldownUntilTick`
  reached, species under safety cap (`rabbit 110`, `boar 55`, `wolf 8`), herd
  below soft size (`rabbit 26`, `boar 18`, `wolf 8`), enough local food
  (rabbit/boar: max grass in a 5×5-cell neighborhood ≥15; wolf: prey within 28
  tiles), and an opposite-sex mature mate within `11/12/14` tiles (same herd
  preferred, nearest other-herd same-species fallback rescues single-sex
  groups). Above 60% of the species cap, rabbit/boar births are
  density/food-limited: local grass must exceed `15 + (density - 0.6) * 180`
  and a deterministic fertility roll must pass with probability
  `clamp((1 - density) * 2.5, 0.08, 1)`. Offspring inherit the parent's
  `herdId`, join that herd's member set, average parent energy/water
  (`*0.6+roll*15`/`*0.7+roll*20`), set cooldowns (`360/620/1100`), emit `birth`
  and count it.
- **Final default probe animal metrics** (2/5/10/20 days, all runs 50/50
  islander survivors): final counts rabbit `109/105/84/102`, boar `35/52/46/18`,
  wolf `8/8/8/8`; herd counts `12/11/9/6` (rabbits `7/7/5/4`, boars
  `4/3/3/1`, wolf pack `1` each); births `86/28/4`, `128/64/4`, `228/117/4`,
  `451/181/12` (rabbit/boar/wolf); deaths `17/17/0`, `63/36/0`, `184/95/0`,
  `389/187/8`; predation `3/8/14/29`; grazes `40183/100384/194356/357277`;
  animalDrinks `311/874/1783/3376`; islander hunts `31/91/206/405`. No
  magical spawns/restocks exist; populations grow, move between patches, get
  hunted and can still go locally extinct.

- **NPC hunt safety**: `handleHunt` aborts when the hunter's own needs become
  critical (`hunger <32`, `thirst <32`, `warmth <35`, `energy <22`, `health
  <40`), releasing the prey reservation and letting the planner eat/warm/rest
  instead of chasing a fleeing herd to collapse.

## Islander needs, utility and GOAP

### Needs and death

Each tick in `lifeAgentSystem` an islander:

- decays hunger ~`100/90s` (empty in ~1.5 game days; ×1.25 when cold and not
  near warmth), thirst ~`100/60s` (×0.5 in storm, ×0.6 in rain), energy
  ~`100/72s`, social ~`100/90s`, and warmth: near a lit campfire (within
  `CAMPFIRE_RANGE = 3.0`) or a shelter (within 2.8) it recovers `+2.5/s`,
  otherwise it loses `0.25/s + coldSeverity` (`night +1.1`, `rain +0.8`,
  `storm +1.4`, `winter +0.6`). Cold risk is night, rain, storm or winter;
  being near warmth negates it.
- loses health when starving (`1.2/s`), dehydrated (`1.6/s`), freezing
  (`1.0/s`) or exhausted (`0.8/s` at energy 0) and regenerates `0.15/s` when
  hunger >40, thirst >40, warmth >30, energy >15 and health <100.
- at health ≤0 dies with cause priority `dehydration` → `starvation` → `cold`
  → `exhaustion` (action deaths can be `food` or `boar`). `killNpc` releases
  reservations, destroys the entity (no corpse) and emits a plain-JSON
  `life-event` `death` with the machine cause and text `<name>倒下了` (no
  English suffix; the web client appends the localized cause). Needs are
  persisted rounded to 0.001.

### Utility goal selection

Every `20..60` ticks (`20 + hash % 41`, staggered; failures retry in `3..7`
ticks) `thinkNpc` scores feasible goals and plans the best one. Scoring is
**stage-gated** by the islander's persisted `LifeAgent.stage` (`survival`,
`camp`, `village`, `town`; see Life stages and settlements). Scores (only
goals with score ≥2 are attempted):

| Goal | Trigger / score |
| --- | --- |
| `drink` | thirst <85: `(100-thirst)*1.5`, `+80` if thirst <25. |
| `eat` | hunger <80: `(100-hunger)*1.25`, `+65` if hunger <30, `+10` if carrying any food, `+6` if cooked food. |
| `warm` | `(coldRisk && warmth <80) || warmth <45`: `(100-warmth)*1.15`, `+22` when cold risk. In `camp`+ when the settlement needs campfire coverage (`campfires < 1` for camp, `< 2` for village/town from `lifeSettlementCampfireTarget`, or `litCampfires < 1` from `lifeSettlementLitCampfireTarget` for camp/village/town), a coverage score `26 + diligence*14 + (100-warmth)*0.1` replaces/maxes the warm score and plans a new/refueled own-settlement campfire. |
| `rest` | energy <68 or (night and energy <88): `(100-energy)*1.0`, `+14` at night, `+50` if energy <25. |
| `socialize` | **survival**: only when `social < 35` (score `(100-social)*0.8 + 4 + sociability*4 + 20`), or immediate help/share when carrying food, all baseline needs safe (`hunger≥50, thirst≥50, warmth≥45, health≥50`), `hunger≥60` and `social<45`. **camp**: when `social<82`, score `((100-social)*0.95 + 6 + sociability*12) * 0.8` (+20 if `social<30`). **village/town**: full score `(100-social)*0.95 + 6 + sociability*12` (+24 if `social<30`, +6 if >300 ticks since last talk). |
| `shelter` | **survival**: only when no shelter within 35 and (`warmth < 55`, rain/storm, or cold risk with `warmth<70`): `18 + diligence*10 + (100-warmth)*0.25` (no homestead bonus). **camp+**: when settlement `shelterCapacity < members`: `26 + (14 if zero shelters) + diligence*14 + (100-warmth)*0.05`; otherwise only when no shelter nearby and (`warmth<45` or rain/storm): `14 + diligence*8`. |
| `build_storehouse` | **camp+** only, when the settlement has fewer than `lifeSettlementStorehouseTarget(stage)` (1) live own-settlement storehouses and `safeForFacility` (`hunger≥45, thirst≥45, warmth≥40, health≥50, energy≥15`): `24 + diligence*12 + (4 for camp, 6 for village/town)`. `survival` never scores it. |
| `build_workshop` | **village/town** only, when the settlement has fewer than 1 live own-settlement workshop and `safeForFacility`: `26 + diligence*12 + (1 - workPreference)*6`. `survival`/`camp` never score it. |
| `farm` | **village/town** only, when own-settlement crops are below `max(1, ceil(members/6))` and `safeForFacility`: `22 + diligence*10 + workPreference*14 + (4 when settlementCrops === 0)`. `survival`/`camp` never score it. |
| `stockpile` | **camp+** only, when an own-settlement storehouse has free capacity and the islander carries surplus above personal reserves (food >1 or wood >2 or stone >2), `safeForFacility`, `hunger≥50`, `thirst≥50`: `22 + diligence*10 + (4 if hunger≥60)`. `survival` never scores it. |

`build_workshop` and `farm` compete deterministically through an optional
`workPreference` (0..1) plus optional `settlementCrops` context: pure calls
default `workPreference` to `0.75` for homesteaders, `0.68` for
berries-preferring islanders, else `0.35`, while `thinkNpc` supplies a stable
per-agent value `clamp(0.18 + hash(eid, 0x1a7e, 0)/2^32 * 0.5 + (homestead ?
0.14 : 0) + (berries ? 0.10 : 0), 0.05, 0.95)`. Higher preference favors farm
(`+preference*14`) while zero own crops adds farm urgency `+4`; lower
preference favors workshop (`+(1-preference)*6`). Facility and farm goals
still require the settlement's own live counts/crops, so neighbor facilities
never suppress or satisfy them.
| `heal` | health <55: `(100-health)*0.7 + 22`, `+8` if carrying herb. |
| `leisure` | **village/town only**: `leisureReady` (cooldown elapsed), settlement `criticalNeeds === 0`, hunger ≥55, thirst ≥55, warmth ≥50, health ≥60, energy ≥30: `8 + sociability*7`. `camp`/`survival` never score leisure. |

Assigned settlement tasks add a **guided utility hint** for the assignee
only. `thinkNpc` looks up an active `LifeTasks` task whose `assigneeId` equals
the islander id and whose `settlementId` matches the agent. Only while
`safeForTask` holds (hunger ≥50, thirst ≥50, warmth ≥40, health ≥45, energy
≥30) does it map the task to a planner goal: `build_storehouse` →
`build_storehouse` (camp+ and `storehouseNeeded`), `build_workshop` →
`build_workshop` (village/town and `workshopNeeded`), `stockpile_food` →
`task_food` (camp+ own storehouse has free capacity), `harvest_crops` →
`task_harvest` (village/town and a ready own crop exists within radius 20),
`craft_tool` → `task_tool` (camp+ and not carrying a spear). Guided score is
`28 + diligence * 6`; `computeLifeGoalScores` accepts optional `guidedGoal` /
`guidedScore` and applies the guided score via `max(existing score, guided
score)` (or adds the goal when not otherwise scored). Without guided inputs
the three task goals are not regular utility goals.

Ties break by `GOAL_ORDER` (`drink, eat, warm, rest, socialize, shelter,
build_storehouse, build_workshop, farm, stockpile, task_food, task_harvest,
task_tool, heal, leisure, idle`; the two facility goals share order 6 and the
three task goals share order 8, falling back to score order). An active plan
is kept until its goal changes; a new higher-scoring goal must beat the current
goal's score by >8 to interrupt (hysteresis), and non-`drink`/`eat` plans
(including facility/farm/stockpile, rest, warm, socialize, shelter, heal and
leisure) are interrupted immediately when thirst <12 or hunger <10. Idle
islanders wander slowly (`1.4` speed) within 1.5–4.5 tiles every 150–330 ticks.
Successful actions clear their failure penalty; failed actions increment
`stats.actionFailures[actionId]`, release reservations, add a +100 cost penalty
for that action for 320 ticks, clear the plan, and reschedule thinking in 3–7
ticks. Facility build actions superseded by an existing/reserved facility
(`status = "superseded"`: own live facility count already ≥1 or another
islander holds the settlement facility reservation at start or completion)
release reservations, add the same +100 replan cost penalty for 320 ticks,
clear the plan and reschedule in 3–7 ticks, but do **not** increment
`stats.actionFailures` telemetry.

### Bounded GOAP planner (`life-goap.ts`)

The planner is pure and deterministic: a **bounded Dijkstra search**
(`maxExpanded` default 4000, runtime uses `3000`; `maxCost` runtime `250`) over
a compact symbolic state of booleans and capped integers (`wood` 0..9, `stone`
0..5, plus availability/possession flags). It computes a backward-relevance
closure of actions reaching the goal, compiles conditions/effects into arrays,
packs symbolic states into mixed-radix integer keys (with a safe fallback),
and supports per-action `costOverrides` (trait preference and failure
penalties). It returns `null` gracefully when no plan fits the bounds; an
already-satisfied goal returns an empty plan.

Goals (15): `drink:{hydrated}`, `eat:{fed}`, `warm:{warm}`, `rest:{rested}`,
`socialize:{socialized}`, `shelter:{shelterBuilt}`, `heal:{healed}`,
`leisure:{relaxed}`, `build_storehouse:{storehouseBuilt}`,
`build_workshop:{workshopBuilt}`, `farm:{cropPlanted}`,
`stockpile:{stockpiled}`, `task_food:{taskFoodDeposited}`,
`task_harvest:{taskHarvested}`, `task_tool:{hasSpear}`.

Thirty-three actions (preconditions → effects, base cost):

- `drink` (1): `hydrated:false` → `hydrated:true`.
- `gather_berries` (2): `berriesAvailable, !hasBerry, !hasFood` →
  `hasBerry, hasFood`.
- `gather_wood` (2): `woodAvailable, wood≤8` → `wood +=1` (0..9) — matches the
  handler's 1 wood per gather so from-zero build/craft chains succeed on the
  first attempt.
- `gather_stone` (2): `stoneAvailable, stone≤4` → `stone +=1` (0..5).
- `withdraw_wood` (1): `storageWoodAvailable, wood≤8` → `wood +=1` (0..9);
  cheaper than gathering when a settlement storehouse has wood.
- `withdraw_stone` (1): `storageStoneAvailable, stone≤4` → `stone +=1`
  (0..5).
- `gather_herb` (2): `herbAvailable, !hasHerb` → `hasHerb`.
- `craft_spear` (1): `wood≥2, stone≥1, !hasSpear` → `wood-2, stone-1,
  hasSpear`.
- `craft_fishing_rod` (1): `wood≥3, stone≥1, !hasRod` → `wood-3, stone-1,
  hasRod`.
- `fish` (3): `hasRod, fishAvailable, !hasRaw, !hasFood` → `hasRaw, hasFood`.
- `hunt` (3): `hasSpear, gameAvailable, !hasRaw, !hasFood` → `hasRaw, hasFood`.
- `cook` (1): `hasRaw, fireLit, !hasCooked` → `!hasRaw, hasCooked, hasFood`.
- `eat` (1): `hasCooked, !fed` → consume food flags, `fed`.
- `eat_berries` (2): `hasBerry, !fed` → consume, `fed`.
- `eat_raw` (20): `hasRaw, !fed` → consume, `fed` (high cost because raw food
  carries a health penalty; cooking at a fire is strongly preferred).
- `eat_from_storage` (3): `storageFoodAvailable, !fed` → `fed`.
- `harvest_crop` (1): `canFarm, cropReady, !hasBerry, !hasFood` →
  `hasBerry, hasFood` (used in `eat`/emergency plans).
- `refuel_fire` (1): `wood≥1, fireNearby, !fireLit` → `wood-1, fireLit`.
- `build_campfire` (2): `wood≥3, stone≥2, !fireLit` → `wood-3, stone-2,
  fireLit`.
- `build_shelter` (2): `wood≥5, stone≥1, !shelterBuilt` → `wood-5, stone-1,
  shelterBuilt`.
- `build_storehouse` (2): `wood≥6, stone≥2, !storehouseBuilt` → `wood-6,
  stone-2, storehouseBuilt`.
- `build_workshop` (2): `wood≥6, stone≥3, !workshopBuilt` → `wood-6,
  stone-3, workshopBuilt`.
- `deposit_surplus` (2): `canStockpile, !stockpiled` → `stockpiled`.
- `plant_crop` (3): `canFarm, cropNeeded, plantReady, !cropPlanted` →
  `cropPlanted, !plantReady`.
- `gather_task_berries` (2): `canTaskStockpile, berriesAvailable,
  !taskFoodReady` → `taskFoodReady, hasBerry, hasFood` (gather handler, +2
  berries, no `!hasFood` precondition).
- `deposit_task_food` (2): `canTaskStockpile, taskFoodReady` →
  `!taskFoodReady, taskFoodDeposited` (food-only deposit above personal food
  reserve 1; requires an active `stockpile_food` task and own-settlement
  storehouse capacity/ownership at start/completion; returns `superseded` if
  the task vanished).
- `harvest_task_crop` (1): `canTaskHarvest, cropReady` →
  `taskHarvested, hasBerry, hasFood` (reuses the crop harvest handler).
- `warm_up` (2): `fireLit, !warm` → `warm`.
- `warm_up_shelter` (2): `shelterBuilt, !warm` → `warm`.
- `rest` (2): `!rested` → `rested`.
- `socialize` (2): `!socialized` → `socialized`.
- `heal` (2): `hasHerb, !healed` → `!hasHerb, healed`.
- `leisure` (2): `canLeisure, !relaxed` → `relaxed` (`canLeisure` is projected
  only for `village`/`town` members; label `relax at camp`, executed as the
  `relaxing` action).

Representative chains: berries (`gather_berries → eat_berries`), fishing
(`gather_wood×3 + gather_stone → craft_fishing_rod → fish → cook → eat`),
hunting (`gather_wood×2 + gather_stone → craft_spear → hunt → cook → eat`),
warmth (`gather_wood×3 + gather_stone×2 → build_campfire → warm_up`, or with
an existing unlit/low fire `gather_wood (if none) → refuel_fire → warm_up`, or
`build_shelter → warm_up_shelter`), shelter (`gather_wood×5 + gather_stone →
build_shelter`), healing (`gather_herb → heal`), storehouse from zero
(`withdraw_wood×6 + withdraw_stone×2` when stock is available, otherwise
`gather_wood×6 + gather_stone×2` → `build_storehouse`), workshop from zero
(6 wood + 3 stone via withdrawals/gathering → `build_workshop`), shared food
(`eat_from_storage` when carrying nothing, or `harvest_crop → eat_berries`),
farm (`plant_crop`), stockpile (`deposit_surplus`), task food
(`gather_task_berries → deposit_task_food`, or just `deposit_task_food` when
already carrying surplus above the reserve), task harvest (`harvest_task_crop`),
task tool (`craft_spear` when lacking a spear, reusing the existing tool chain),
plus `drink`, `rest`, `socialize`, stage-gated `leisure` (`relaxed`), and
`eat_raw` when cooking is infeasible.

The runtime projects the real world into planner state at think time: capped
`wood`/`stone` from inventory (min 9 / min 5); availability from any remaining
resource node of the relevant kind, any living rabbit/boar, any water cell with
fish ≥8; `fireLit` = own-settlement lit campfire within 60 (falling back to
nearest lit campfire) whose `fuelTicks >
ISLAND_LIFE_FIRE_LOW_FUEL_TICKS` (600); `fireNearby` = own-settlement campfire
within 60 first, then any campfire within 60 (including unlit or low-fuel, so
`refuel_fire` is preferred over building a new fire when wood is available);
`shelterBuilt`: for `survival`, a shelter within 35, and for `camp`+, the
settlement has enough shelter capacity (`!shelterNeeded`). When `camp`+ needs
campfire coverage: a total-campfire deficit (`campfires <
lifeSettlementCampfireTarget(stage)`) makes the `warm` plan force
`fireNearby=false` to build/refuel, while a lit-only deficit (`litCampfires <
lifeSettlementLitCampfireTarget(stage)`) keeps `fireNearby=true, fireLit=false`
so the planner prefers `refuel_fire` over a new empty fire.

Facility/farm/storage projection: only camp+ members with a persisted
settlement can use settlement storehouses (`listOwnSettlementStorehouses`
uses only tracked own-settlement structure ids — rebuilt deterministically on
restore/pre-cadence from four-kind clusters + nearest persisted ids, with no
neighbor radius fallback — sorted nearest-first by distance then eid;
`findOwnSettlementStorehouse` picks the nearest own storehouse satisfying the
action predicate). `storageFoodAvailable` / `storageWoodAvailable` /
`storageStoneAvailable` are true when any own storehouse holds food / wood /
stone; `canStockpile` (camp+) requires free capacity in an own storehouse and
carried surplus above the personal reserves (food >1, wood >2, stone >2);
`storehouseBuilt` is `!storehouseNeeded` (camp+ own live count < 1);
`workshopBuilt` is `!workshopNeeded` (village/town own live count < 1);
`canFarm` is true only for `village`/`town`; `cropNeeded` is own-settlement
crops (strictly nearest center within 20; ties unowned) <
`max(1, ceil(members/6))`; `plantReady` is any remaining berry bush or a
carried berry; `cropReady` is a ready own-settlement crop within 20 of the
settlement center. `canLeisure` is true only for `village`/`town`, `relaxed`
starts false. Task projection: `canTaskStockpile` is true only when planning
`task_food` for a camp+ member with an own storehouse that has free capacity;
`canTaskHarvest` is true only when planning `task_harvest` for a
village/town member with an own settlement; `taskFoodReady` is carried food
(`berry`/`raw_fish`/`raw_meat`/`cooked_fish`/`cooked_meat`) > personal reserve
1; `taskFoodDeposited` and `taskHarvested` start false. Satisfied thresholds:
thirst ≥85,
hunger ≥80, warmth ≥85, energy ≥88, social ≥82, health ≥70; `fed` is hunger
≥80. Trait cost overrides bias food choice: `berries` makes berries cheap and
fish/meat chains expensive; `fish` reduces
`fish`/`craft_fishing_rod`/`cook`; `meat` reduces
`hunt`/`craft_spear`/`cook`; `any` reduces fish and hunt moderately.
Planner results containing an action under an active failure penalty are
rejected so the planner tries the next-scoring goal. With resources available,
raw food plus a nearby unlit/low fire plans refuel/relight → cook → eat; with
no fire it plans a campfire (and cooking) instead of paying 20 for `eat_raw`.
Tests apply every action's symbolic effects to verify each from-zero chain
reaches its goal.

### Action execution

The runtime executes one action per tick, keeping the current plan across
think cycles until the goal changes, plan completes, or an action fails.
Transient reservations (in-memory only) prevent collisions between NPCs:
resource-node reservations, prey reservations, talking-partner reservations,
build-site tile reservations, per-settlement facility reservations
(`${settlementId}:${kind}` for storehouse/workshop), and pair-talk cooldowns;
when every matching resource node is reserved, gathering falls back to the
nearest reserved node rather than failing immediately. Actions:

| Action(s) | Requirements / duration | Effect |
| --- | --- | --- |
| `drink` | shared `lifeWaterAccessTarget`/`waterAccessTarget` shore tile within 1.5 of static water; move stop range 0.45; within `isNearWaterAtTick` 2.2; 15 ticks (`drinking`) | thirst = 100; fails on stuck/unreachable target. |
| `gather_berries` / `gather_task_berries` / `gather_wood` / `gather_stone` / `gather_herb` | node with remaining >0; within 1.7; 14 / 14 / 20 / 22 / 14 ticks (`gathering`); `gather_task_berries` is selected by the `task_food` GOAP chain and has no `hasFood` precondition | berry_bush yields 2 `berry` (both berry gathers, incl. `gather_task_berries`), others 1 (`wood` agrees trees/driftwood, `stone`, `herb`); decrements node; consumes grass 0.2 (tree) / 0.4 (berry/herb); releases node; discards rotten stacks to make room if needed. |
| `craft_spear` / `craft_fishing_rod` | 30 ticks (`crafting`), or 20 ticks (`ISLAND_LIFE_WORKSHOP_CRAFT_TICKS`) when the islander's own settlement has a live workshop (neighbor workshops never apply); inputs `wood 2 + stone 1` / `wood 3 + stone 1` | creates `spear` / `fishing_rod`; emits `craft` (with `byName`); increments any active own-settlement `craft_tool` task by 1; cleans rotten stacks if the output slot needs room. |
| `fish` | needs `fishing_rod`; shared shore target + stop range 0.45; within 2.5 of water; 40 ticks (`fishing`) | picks nearest water cell within 3 cells with fish ≥8, consumes 10 fish, adds `raw_fish` (discarding rotten stacks if full); fails if stock ran out. |
| `hunt` | needs `spear`; reserves rabbit/boar; chase at 4.2; attacks every 12 ticks for 8 damage (`hunting`) | kill destroys prey, adds `raw_meat` ×2 (rabbit) / ×3 (boar), emits `hunt` (with `byName`); attacking a boar has a 30% chance per attack tick to deal 2 damage back (can kill the islander, cause `boar`); prefers rabbits when health <45; never targets wolves. |
| `cook` | raw fish/meat; lit campfire within 60, within 2.4; 25 ticks (`cooking`) | requires fuel ≥30 ticks else relights/refuels the fire with 1 carried wood only after arriving within 2.4 (no remote wood use); aborts before a long walk if carried raw food would spoil during travel + cook + 10 ticks; consumes 1 `raw_fish` (preferred) or `raw_meat` → `cooked_fish` / `cooked_meat`; discards rotten stacks if full; emits `cook` (with `byName`). |
| `eat` / `eat_berries` / `eat_raw` | 8 ticks (`eating`) | consumes best carried food in priority `cooked_meat, cooked_fish, raw_meat, raw_fish, berry` and applies `ITEMS` effects (raw meat −5 health, raw fish −3, cooked meat +40 hunger/+10 health, cooked fish +35/+8, berry +12 hunger/+4 thirst); health ≤0 kills with cause `food`. |
| `refuel_fire` | needs `wood`; prefers own-settlement unlit/low-fuel (`fuelTicks <= 600`) campfire within 60 (falls back to the nearest own-settlement fire in range, then any fire in range; if a lit fire with fuel >600 is the only option, falls back to the nearest fire); move within 2.2 (stop 2.0); 10 ticks (`building`) | consumes 1 wood, adds `WOOD_FUEL_TICKS = 600` fuel capped at `maxFuelTicks`, sets `lit = true`, increments `refuels` (same semantics as player refuel; no life-event). |
| `build_campfire` / `build_shelter` | site chosen within ±6 tiles: non-water, non-floodable, tide-safe, ≥0.6 from self, no entity within 1.5, unreserved. `survival` searches around the builder; `camp`/`village`/`town` members search a deterministic free ring around their settlement center (`r` 2.6..5.5, using `Math.max(BUILD_RING_MIN=2.6, LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS=2.5)` as the inner clear radius, tiles sorted by distance then y/x). Move within 1.2; work 40 / 60 ticks (`building`); consume at completion `wood 3 + stone 2` / `wood 5 + stone 1` | creates lit `campfire` (`fuelTicks = 2400`) or `shelter` with `LifeShelter { ownerId, capacity: 6 }`; emits `build` / `shelter` (with `byName`). |
| `build_storehouse` / `build_workshop` | `build_storehouse` requires `camp`/`village`/`town`; `build_workshop` requires `village`/`town`; own-settlement live count for that kind must be <1 and no other islander holds the `${settlementId}:${kind}` facility reservation at both start and completion (stage + ownership + count/reservation rechecked; at completion the target site must still resolve to the builder's settlement by strict nearest-center ownership / radius 20; existing/reserved facility yields `superseded`, not a failure). Site uses the same deterministic settlement build ring and movement/range checks (`within 1.2`); work 90 (`LIFE_STOREHOUSE_WORK_TICKS`) / 100 (`LIFE_WORKSHOP_WORK_TICKS`) ticks (`building`); consumes `wood 6 + stone 2` / `wood 6 + stone 3` at completion. | Creates kind `storehouse` with `LifeStorage { capacity: 60, stock: all zeros }` or transform-only kind `workshop`; emits `build` with `buildingKind:"storehouse"|"workshop"`; increments `storehousesBuilt` / `workshopsBuilt` and `actionTotals.build_storehouse` / `build_workshop`. |
| `withdraw_wood` / `withdraw_stone` | `camp`+ member, own-settlement storehouse (nearest matching own storehouse) with stock of that item, stage/ownership rechecked at start and completion; neighbor storehouses never usable; move within `LIFE_STORAGE_INTERACT_RANGE = 2.2` (stop 2.0); 4 ticks (`LIFE_STORAGE_WITHDRAW_TICKS`, `storing`) | moves 1 unit from `LifeStorage.stock` into the islander's inventory via `withdrawStorageItemToInventory` (fresh inventory item creation; perishables get a fresh `spoilAtTick`), conserving counts; increments `withdrawals`/`withdrawnUnits`; **no life-event**; fails without partial mutation if stock ran out, ownership/stage changed, or inventory is full. |
| `deposit_surplus` | `camp`+ member, own-settlement storehouse with free capacity (nearest matching own), stage/ownership rechecked at start and completion, within 2.2; 6 ticks (`LIFE_STORAGE_DEPOSIT_TICKS`, `storing`) | `depositCarriedSurplus` deposits carried excess above reserves (food reserve 1, wood reserve 2, stone reserve 2) up to remaining capacity, food order `berry, raw_fish, raw_meat, cooked_fish, cooked_meat` then wood/stone, via `depositInventoryItemToStorage`; counts conserved, stock gets no spoil metadata; increments `deposits` by 1 and `depositedUnits` by units moved; any deposited food units also advance an active own-settlement `stockpile_food` task; **no life-event**. (`depositCarriedSurplus` now delegates to `depositCarriedSurplusDetailed` returning `{total, food}`, keeping its exported number return unchanged.) |
| `deposit_task_food` | `camp`+ member assigned/contributing to an active own-settlement `stockpile_food` task (checked at start and completion; task vanished → `superseded`), own-settlement storehouse with free capacity, within 2.2; 6 ticks (`LIFE_STORAGE_DEPOSIT_TICKS`, `storing`) | Food-only variant of `depositCarriedSurplusDetailed(..., true)`: deposits carried food above the personal reserve 1 (order `berry → raw_fish → raw_meat → cooked_fish → cooked_meat`) up to remaining capacity, leaving wood/stone untouched; increments `deposits` by 1 and `depositedUnits` by food units moved; advances the active `stockpile_food` task by deposited food units; **no life-event**. |
| `eat_from_storage` | `camp`+ member, own-settlement storehouse with food (nearest matching own), stage/ownership rechecked at start and completion, within 2.2; 8 ticks (`LIFE_STORAGE_EAT_TICKS`, `eating`) | withdraws 1 food of highest priority `cooked_meat, cooked_fish, raw_meat, raw_fish, berry` (fresh spoil window created then the item is consumed from inventory), applies `ITEMS` effects (raw penalties/cooked bonuses/berry), increments `eats` and `storageEats`; health ≤0 kills with cause `food`; **no life-event**. |
| `plant_crop` | `village`/`town` member. First, when any remaining `berry_bush` exists, gathers 1 berry from the nearest one (move within 1.7; 10 ticks `LIFE_PLANT_GATHER_TICKS`, `gathering`; decrements node remaining by 1 and consumes grass 0.4) even if already carrying berries; with no bush it falls back to a carried berry (fails if none). Then chooses a deterministic own-settlement crop site in the safe ring around the settlement center (`r` 2.6..10 (`LIFE_CROP_RING_MAX = 10`), non-water/non-floodable/tide-safe/walkable, strictly nearest to own center and not a contested tie, unreserved site not within 1.05 of another reservation, no blocking entity within 1.0), moves within 1.2 and works 20 ticks (`LIFE_PLANT_TICKS`, `farming`). | Rechecks fresh settlement stage (`village`/`town`), own plot ownership (`settlementCropOwnerId` must equal own settlement), and own crop target (`max(1, ceil(members/6))`); if another planting already reached the target, keeps the gathered berry and finishes without a crop. Otherwise consumes 1 berry from inventory and creates `crop` `{growth:0,ready:false}` at the site; increments `cropsPlanted`; emits `plant` `{kind:"plant", entityId:cropEid, name, by, byName, x, y, item:"berry", text}`. |
| `harvest_crop` / `harvest_task_crop` | `village`/`town` member; ready own-settlement `crop` (strictly nearest center within `LIFE_SETTLEMENT_CROP_RADIUS = 20`; ties/neighbor plots excluded); move within 1.7; 12 ticks (`LIFE_HARVEST_TICKS`, `gathering`; `harvest_task_crop` is an alias executed by the same handler) | Rechecks stage, ready state and current own-crop ownership at completion; adds `CROP_BERRY_YIELD = 2` berries (fresh spoil metadata), resets the crop to `{growth:0,ready:false}` keeping the entity as a replantable plot; increments `cropsHarvested`; advances an active own-settlement `harvest_crops` task by 1; emits `harvest` `{kind:"harvest", entityId:cropEid, name, by, byName, x, y, item:"berry", count:2, text}`. |
| `warm_up` / `warm_up_shelter` | `warm_up`: lit fire within 60 (else shelter within 60), targeting an unlit/low fire only when carrying wood; `warm_up_shelter`: shelter within 60, else fire within 30 (same carrying-wood condition); within 2.0; 16 ticks (`warming`) | after arriving within 2.0, relights/refuels an out/low fire with 1 carried wood if needed; warmth = 100 (passive recovery also works near lit fire/shelter). |
| `rest` | shelter within 30 with capacity (owner always allowed), else lit fire within 25, else rest in place; up to 600 ticks or until energy ≥88 (`resting`) | recovers `6.5/s` + `2.0/s` bonus at a shelter or lit fire. |
| `socialize` | partner within 50 and reservations; move within 2.6; 12 ticks (`talking`) | calls `resolveTalk` (bonds, social, share, speech event). |
| `heal` | needs `herb`; 12 ticks (`healing`) | consumes 1 herb, +25 health. |
| `leisure` | `village`/`town` only; prefers own-settlement lit campfire within 60, else own-settlement shelter within 60 (ownership is rebuilt pre-cadence on restore too; only when the settlement has no owned structures/ownership map does it fall back to nearest lit fire/shelter within `LIFE_SETTLEMENT_STAY_RADIUS = 38`); move within 2.2 (stop 2.1); 30 ticks (`ISLAND_LIFE_LEISURE_TICKS = 30`, `relaxing`) | restores social `+30` and energy `+10`; sets next leisure at `420 + hash%240` ticks (`ISLAND_LIFE_LEISURE_COOLDOWN_TICKS = 420` plus deterministic 0..239 jitter); emits a sparse `leisure` event (text at fire `…在篝火边歇息，和邻里闲谈`, at shelter `…在棚子边歇息，和邻里闲谈`); fails if target fire goes out or no fire/shelter exists. |

Movement uses collision/tide-aware grid steering (`ISLAND_LIFE_NPC_SPEED = 3.6`,
hunting `4.2`) augmented by a cached per-map tide-safe tile navigation grid
and deterministic A* (`findLifeTilePath`: 8-neighbor, no corner cutting,
bounded `maxExpanded = 14000`, snaps start/goal up to 6 tiles to the nearest
passable tile; empty when already on the goal tile, `null` when bounded out).
NPCs and animals carry transient `LifeMoveNavState` runtime (not persisted;
rebuilt on restore). `moveTowardPoint` follows A* waypoints and replans when
blocked or oscillating, and progress-based stuck detection
(`advanceLifeMoveProgress`, `ISLAND_LIFE_MOVE_STUCK_TICKS = 30`) tracks the
best net distance to the target (0.05 improvement margin), failing/replanning
when jitter/oscillation makes no real progress; progress/nav state resets on
plan/action changes and on action completion/failure. Exported for tests:
`createLifeMoveNavState`, `advanceLifeMoveProgress`, `resetLifeMoveProgress`,
`findLifeTilePath`, `ISLAND_LIFE_MOVE_STUCK_TICKS`,
`ISLAND_LIFE_EMERGENCY_EAT_HUNGER`.

- **Emergency food override** (`ISLAND_LIFE_EMERGENCY_EAT_HUNGER = 30`): before
  executing the current plan each tick, an islander with hunger <30 carrying
  any edible item switches immediately to a one-action `["eat"]` plan when not
  already eating; with no carried food, `chooseEmergencyFoodPlan` skips long
  cook/fire chains and chooses the nearest/cost-lowest raw source among
  `gather_berries`→`eat`, `fish`→`eat` (rod + fish stock), `hunt`→`eat`
  (spear + prey), plus camp+ own-settlement `eat_from_storage` (storehouse
  with food) and village/town `harvest_crop`→`eat_berries` (ready own crop
  within 20 of center), skipping actions with an active failure penalty
  (falling back to penalized candidates only if all are penalized). This fixed
  the shore/movement-trap starvation deaths.

Failures release reservations, increment `stats.actionFailures[actionId]`, add
a +100 cost penalty for 320 ticks, clear the plan and retry thinking in 3–7
ticks. Cook and warm handlers never refuel remotely: when the planned fire
went out or has too little fuel and the NPC carries wood, they walk to the
fire and only inside proximity consume one wood to add 600 fuel and relight it
(`refuelFireWithWood`; cook within ≤2.4 tiles, warm within ≤2.0), matching
planner `refuel_fire` semantics; unlit/low fires are selected as targets only
when carrying wood. Rotten stacks are discarded at think time and whenever a
handler needs inventory room (gather/fish/hunt adds, craft/cook outputs),
freeing slots. The existing `fireSystem` continues to burn NPC-built
campfires (they go out at 0 fuel and are then invalid targets for
cooking/warming unless relit with wood). Shelters and fires are shared: any
islander can warm/cook/rest at any fire or shelter (subject to capacity), and
players are warmed by the same lit campfires.

## Village facilities, shared storage and farming

The facilities/shared-economy slice adds three NPC-built kinds alongside the
existing campfire/shelter layer. All are plain persisted entities in the
`default` space; `LifeStorage` is replicated/persisted (cadence 8) while
storehouse/workshop/crop entities use the base transform/Crop persistence.

### Constants and targets

| Constant | Value | Meaning |
| --- | --- | --- |
| `LIFE_STOREHOUSE_COST` / `LIFE_STOREHOUSE_WORK_TICKS` | `{ wood: 6, stone: 2 }` / `90` | camp+ storehouse build inputs / work ticks. |
| `LIFE_WORKSHOP_COST` / `LIFE_WORKSHOP_WORK_TICKS` | `{ wood: 6, stone: 3 }` / `100` | village/town workshop build inputs / work ticks (GOAP preconditions/effects and content `life.buildings.workshop.cost` match). |
| `LIFE_STORAGE_CAPACITY` | `60` | `LifeStorage.capacity` on a new storehouse. |
| `LIFE_STORAGE_ITEM_IDS` / `LifeStorage.stock` | `berry, raw_fish, raw_meat, cooked_fish, cooked_meat, wood, stone` | exact key order in stock; `lifeStorageTotal` sums all seven, `lifeStorageFoodTotal` sums the first five. |
| `LIFE_STORAGE_FOOD_RESERVE` / `LIFE_STORAGE_WOOD_RESERVE` / `LIFE_STORAGE_STONE_RESERVE` | `1` / `2` / `2` | carried units kept when depositing surplus. |
| `LIFE_STORAGE_WITHDRAW_TICKS` / `LIFE_STORAGE_DEPOSIT_TICKS` / `LIFE_STORAGE_EAT_TICKS` | `4` / `6` / `8` | interaction durations (`storing`/`eating`); `LIFE_STORAGE_INTERACT_RANGE = 2.2`. |
| `LIFE_SETTLEMENT_CROP_RADIUS` | `20` | crops within this radius of a settlement center count for that settlement's `crops` metric; own-crop harvest/emergency search is also bounded by it. |
| `LIFE_CROP_RING_MAX` | `10` | outer radius (from settlement center) for deterministic crop plot placement; inner ring uses `LIFE_SETTLEMENT_BUILD_RING_MIN = 2.6`. |
| `LIFE_PLANT_GATHER_TICKS` / `LIFE_PLANT_TICKS` / `LIFE_HARVEST_TICKS` | `10` / `20` / `12` | gather-berry step / planting work / harvest work ticks. |
| `LIFE_CROPS_PER_MEMBERS` | `6` | crop target divisor: `max(1, ceil(members / 6))`. |
| `CROP_BERRY_YIELD` | `2` | berries yielded by a mature crop harvest (reused base constant). |

Targets are pure exported helpers: `lifeSettlementStorehouseTarget(stage)` =
`0` (survival), `1` (camp/village/town); `lifeSettlementWorkshopTarget(stage)`
= `1` for village/town, else `0`; `lifeSettlementCropTarget(stage, members)` =
`0` for survival/camp, else `max(1, ceil(max(0, members) / 6))`. One
storehouse and one workshop per settlement are enforced by own-settlement live
counts plus the per-settlement `facilityReservations` key; `handleBuild` checks
stage/ownership/live count/reservation at start and rechecks them at completion,
including that the target site still resolves to the builder's settlement by
strict nearest-center ownership (existing/reserved facilities return
`superseded`, which replans without incrementing `actionFailures`; a stale
foreign site fails without consuming materials).

### Shared stock model (`LifeStorage`)

- `createLifeStorage(capacity=60)` returns `{ capacity, stock:
  createEmptyLifeStorageStock() }`; `createEmptyLifeStorageStock()` has all
  seven item keys at 0.
- Pure helpers (immutable, return new component or `null`):
  `lifeStorageAddItem(storage, itemId, count)` rejects unknown items,
  non-positive/non-integer counts and `total + count > capacity`;
  `lifeStorageRemoveItem(storage, itemId, count)` rejects insufficient stock;
  `lifeStorageTotal`, `lifeStorageFoodTotal`,
  `lifeStorageBestFoodItem(storage)` (priority `cooked_meat, cooked_fish,
  raw_meat, raw_fish, berry`; `null` when no food).
- `withdrawStorageItemToInventory(world, eid, storehouseEid, itemId, count, tick)`
  and `depositInventoryItemToStorage(world, eid, storehouseEid, itemId, count)`
  are atomic on success (rejecting full/insufficient/capacity cases without
  changing either side). Deposit removes carried items and adds stock counts;
  withdraw removes stock and adds a new inventory stack at `tick`, so perishable
  withdrawals get a **fresh** `spoilAtTick = tick + ITEMS[item].spoilTicks` and
  stored items themselves never spoil. Counts are conserved.
- `depositCarriedSurplus(world, eid, storehouseEid)` deposits carried excess
  above the reserves (food beyond 1 total across the five food ids in order
  berry→raw_fish→raw_meat→cooked_fish→cooked_meat; wood beyond 2; stone beyond
  2) up to remaining capacity and returns units deposited.
- NPCs access only their own settlement's storehouses (`listOwnSettlementStorehouses`:
  tracked own-settlement structure ids — rebuilt deterministically on
  restore/pre-cadence from four-kind clusters + nearest persisted settlement
  ids, with no neighbor radius fallback — nearest-first by distance then eid;
  `findOwnSettlementStorehouse` picks the nearest own storehouse matching the
  action predicate, so multiple own storehouses skip empty/full ones and
  neighbor storehouses are never used). Withdraw wood/stone (`4` ticks) and
  deposit/eat (`6`/`8` ticks) require proximity ≤2.2 and recheck settlement
  stage (`camp`+; survival cannot use storage) plus storehouse ownership at
  start and completion. Deposits, withdrawals and eat-from-storage emit **no**
  life-event; counters are telemetry (`actionTotals.deposit/withdraw/
  eat_from_storage`, `stats.storage.*`).
- `eat_from_storage` calls the best-food priority, withdraws one item (fresh
  spoil window) and immediately consumes it for `ITEMS` effects; it increments
  both `eats` and `storageEats` (and can kill with cause `food` if raw food
  drops health to ≤0). Stock can be empty of food while still holding wood/
  stone.

### Crops and farming

Village/town members plant berry crops up to
`lifeSettlementCropTarget(stage, members)` (recomputed live at completion;
overshoot is avoided while keeping the gathered berry). Crop **ownership** is
strict: `settlementCropOwnerId` assigns a crop only to the strictly nearest
settlement center within `LIFE_SETTLEMENT_CROP_RADIUS = 20`, and returns
`null` for ties or plots beyond 20 (unowned). Metrics, ready-crop lookup for
emergency eating, `plant_crop` sites and `harvest_crop` targets all use this
own-only ownership, so a neighbor's plot is never counted, planted over, or
harvested even when closer to the agent than to its owner. `plant_crop` first
obtains one berry (gathers from the nearest non-depleted `berry_bush` when any
exists: +1 berry, node `remaining -= 1`, grass `-0.4`; otherwise requires a
carried berry), then walks to a deterministic walkable, non-water,
non-floodable, tide-safe, unreserved own-settlement crop site (nearest-center
ownership must equal own settlement; ring 2.6..10 around the settlement
center), works 20 ticks, consumes **1 berry** from inventory, creates a `crop`
entity with `Crop { growth: 0, ready: false }`, and emits `plant` with
`item:"berry"`. Harvesting an own ready crop (`harvest_crop`, move ≤1.7, 12
ticks; ownership/stage rechecked at completion) adds `CROP_BERRY_YIELD = 2`
berries with fresh spoil metadata, resets the plot to `{ growth: 0, ready: false }`
**keeping the entity** (the base `cropsSystem` regrows it), and emits `harvest`
with `item:"berry", count: 2`. Crops are counted per settlement only when
owned (`settlement.crops`); they are not structure-cluster anchors and do not
add to `structures`. `Crop` growth is the standard base system (season-scaled),
including offline (see Snapshot/offline).

### Workshop effect and telemetry

A settlement with a live own workshop (`liveSettlementFacilityCount` over its
tracked own-settlement structure ids only; neighbor workshops never apply)
reduces NPC `craft_spear` / `craft_fishing_rod` work from
`ISLAND_LIFE_CRAFT_TICKS = 30` to
`ISLAND_LIFE_WORKSHOP_CRAFT_TICKS = 20` ticks (no other recipe/station change).
Facility/crop/storage totals are surfaced through `getIslandLifeStats`
(`storage {storehouses, capacity, total, food, wood, stone, deposits,
withdrawals, depositedUnits, withdrawnUnits}`, `cropPlanted`/`cropHarvested`
cumulative counters vs `cropsPlanted`/`cropsReady` live entity counts,
`structures {campfires, litCampfires, shelters, storehouses, workshops}`,
`actionTotals.deposit/withdraw/eat_from_storage/plant/harvest/build_storehouse/build_workshop`,
and per-settlement new fields). See Events and Snapshot for payloads/validation.

Default-probe caveats: final `storage.food` is 0 at days 2/5/10 and 5 at day
20 (stored food gets eaten via `eat_from_storage`; stockpile keeps 1 carried
food), final stocks are stone 1 (day 5), wood 13 + stone 2 (day 10, total 15)
and food 5 + wood 15 + stone 4 (day 20, total 24); day 5 total 1 vs 13
deposited/10 withdrawn units. Facility build actions superseded by existing or
reserved facilities no longer count in `actionFailures` (0 default-probe
`build_storehouse`/`build_workshop` failures; withdraw/plant/cook actions
still retry under the normal failure penalty). Crops grow from none at day 2
to 6 planted/4 ready at day 5, 8 planted/7 ready at day 10, and 17 planted/17
ready at day 20 (cumulative harvests 5/27/83). Facility thresholds and the
tuned workshop/farm preference split produce all three settled stages by day
5 (1 camp, 1 village, 1 town); day 10 has 1 survival + 2 towns (3
settlements), day 20 has 1 camp + 2 villages + 1 town (4 settlements).

## Social interactions, dialogue, bonds and sharing

`resolveTalk` runs when a 12-tick socialize action completes, with a partner
chosen within 50 tiles (preferring nearest, respecting partner reservations and
pair cooldowns). Anti-spam limits: a 60-tick per-agent talk cooldown enforced
through `lastTalkTick` in `handleSocialize` (the exported
`ISLAND_LIFE_TALK_COOLDOWN_TICKS = 140` is not currently wired to the check), a
220-tick per-pair cooldown, and a single partner reservation at a time.

- **Speech**: emits broadcast event `speech { fromId, fromName, toId, toName,
  text, x, y, tick }` (speaker position) and increments `talks`/`speeches`.
- **Dialogue**: deterministic contextual Chinese templates selected by
  `hash(tick, fromId, toId, DIALOGUE_SALT)` from a **stage-aware** template set
  (`lifeStageDialogueLines`: `survival` practical water/food/wolves lines,
  `camp` campfire/shelter/sharing lines, `village`/`town` village/neighbor/
  leisure lines) plus lines about night, rain/storm, overcast/clear weather,
  hunger/thirst, cold, existing shelters/campfires, nearby wolves, prior bond
  (`talks ≥1`), with fallback line; food-share turns use dedicated
  give/thank-you lines and successful settlement recruitment uses dedicated
  invite/accept lines. No model calls or wall-clock time.
- **Bonds** (`LifeBonds`, `replicated:false`, persisted, ≤12 per islander):
  `resolveTalk` adds familiarity `+6`/trust `+2` (+1 trust when altruism >0.5)
  for the speaker and `+5`/`+1` for the partner, increments `talks`, clamps
  0..100, sorts by familiarity desc/id, and evicts the weakest familiarity when
  adding a 13th entry. Sharing adds `+2` familiarity and `+2` trust to both.
- **Social need**: speaker `+60`, partner `+55`, clamped. Partner component is
  written immediately; speaker's at end of its tick.
- **Food sharing**: during a talk, giver first then receiver may share 1 food
  item (`cooked_meat, cooked_fish, raw_meat, raw_fish, berry` priority) when the
  receiver is hungry (<68), the giver is not too hungry (>25), permission holds
  (receiver hunger <42, giver altruism >0.4, familiarity ≥2 or trust ≥5), the
  deterministic roll passes (`< 68 + altruism*30 + familiarity*3`), hunger
  targeting allows it (`receiver hunger < giver hunger - 8` or `giver hunger ≥
  65`), and a single-count last item is shared only when giver hunger ≥60,
  receiver hunger <35 or giver hunger ≥ receiver hunger + 12. **Settled stages
  are communal**: a giver in `camp`/`village`/`town` gets a lower altruism
  threshold (`>0.3`), always shares with same-settlement members, and gets
  `+12` on the share roll. Inventory is
  mutated atomically through the exported
  `transferSharedItemPreservingMetadata(giver, receiver, itemId, tick)` helper
  (built on `transferItemsToInventory`): exactly one item moves, total counts
  are conserved, `spoilAtTick`/`durability` metadata is preserved, and merging
  into an existing receiver stack keeps the earliest `spoilAtTick` without
  refreshing it to now+spoil. Emits `life-event kind:"share"` with
  `fromId/fromName/toId/toName/item/x/y/text`.
- **No transient knowledge**: the earlier unused runtime knowledge fields
  (`knowledge.fireX`/`shelterX`) were removed; talks only update bonds, social
  need and optional food sharing.
- **Settlement recruitment**: during a talk, `lifeSettlementRecruitEligible`
  checks (without mutating membership) whether a listener can be recruited by
  a `camp`+ settlement with at least 3 members: the listener must not already
  belong to the target, must be unaffiliated or a `survival`-stage member (a
  member of another established settlement is never stolen), must be within
  `JOIN = 26` tiles of the target center, the target must be the nearest
  settlement (no other settlement strictly closer), and a listener currently in
  a `survival`-stage settlement must have the target at least 2 units closer
  than its current settlement. A successful eligibility check selects the
  invite/accept speech lines but does not edit `settlementId`/`stage`; actual
  membership is resolved consistently by the next 30-tick
  `lifeSettlementSystem` pass (with metrics and stage events).
- **Shelter capacity**: shelters hold `capacity: 6`; the owner is always
  admitted and other islanders count occupants within 2.6 tiles for rest.

## Life stages and settlements

The living-island slice adds an emergent settlement layer on top of the
existing NPCs and campfires/shelters. It is **not** the island-town fixed
script: there is no construction schedule/blueprint or
`Settlement`/`ConstructionSite` component — settlements are clusters of
existing campfires/shelters plus the camp+ storehouse and village/town workshop
(storehouse/workshop anchors too), with the islanders assigned to them, and
stages gate behavior (including facility, shared storage and farm work).

### Stages and components

`LifeStage = "survival" | "camp" | "village" | "town"` (order exported as
`LIFE_STAGE_ORDER`; labels `LIFE_STAGE_LABELS`: `求生` / `营地` / `村落` /
`城镇`). Persisted/replicated state:

- On every `LifeAgent`: `settlementId: string | null` (null = unaffiliated)
  and `stage: LifeStage` (`"survival"` when unaffiliated or in a `survival`
  settlement).
- World singleton `LifeSettlements` (`replicated: true`, `persist: true`,
  `replicateEveryTicks: 10`): `{ settlements: LifeSettlement[]; nextId }`;
  spawn initializes `{ settlements: [], nextId: 1 }`. Each `LifeSettlement` has
  exactly `{ id, x, y, stage, members, campfires, litCampfires, shelters,
  shelterCapacity, storehouses, storageCapacity, storageFood, storageWood,
  storageStone, workshops, crops, tools, foodUnits, stableTicks, foundedTick,
  stageSinceTick }` (plain JSON, ids `settlement-1`, `settlement-2`, … from
  `nextId`, sorted by numeric id). It is the seventh entry in
  `ISLAND_LIFE_COMPONENTS`; `LifeStorage` (replicated/persisted, cadence 8) is
  the eighth and `LifeTasks` (replicated/persisted, cadence 10) is the ninth,
  so total scenario components are **36** (27 base + 9).

### Aggregation (`lifeSettlementSystem`, every 30 ticks)

`lifeSettlementSystem` runs every `LIFE_SETTLEMENT_STEP_TICKS = 30` ticks,
after ecology/animals and before agents. It is deterministic (sorted entity
ids/distances/ids, no RNG) and updates both `LifeSettlements` and every living
islander's `settlementId`/`stage`:

1. **Cluster structures.** Collect campfires, shelters, storehouses and
   workshops in the `default` space (sorted by entity id; crops are **not**
   cluster anchors). Union structures within `LIFE_SETTLEMENT_LINK_RADIUS = 12`
   tiles, then repeatedly merge clusters whose centroids are within
   `LIFE_SETTLEMENT_MERGE_RADIUS = 15`. Each cluster has center `(round2(avg x),
   round2(avg y))`, sorted structures and `minEid`.
2. **Match saved ids.** Match each persisted settlement to a new cluster using
   structure-id overlap recorded in runtime (`settlementStructureEids`) first,
   falling back to center proximity within
   `LIFE_SETTLEMENT_MATCH_RADIUS = 16` when runtime ids are unavailable (e.g.
   after restore). Each old settlement claims at most one cluster (the cluster
   with the largest structure overlap; ties break by center distance then
   cluster order). A split keeps the old id on the best-overlap cluster and
   creates a new `settlement-N` for the other cluster. A cluster can match
   multiple old settlements (e.g. two camps grew together): keep the **minimum
   numeric id**, and mark the rest as merged/absorbed. A cluster with no old
   match is a new candidate (new ids allocate `settlement-N` from `nextId`).
   **Every** structure cluster creates a settlement even if it has zero nearby
   members. Prior settlements whose structures all vanished (campfires +
   shelters + storehouses + workshops = 0) are retained as **zero-structure
   regressing candidates** at their old center until regression hysteresis
   lowers them to `survival`; they are not mapped across the map. The center
   fallback (pass 2) skips an old settlement only when **all four** structure
   counts are zero (`campfires + shelters + storehouses + workshops <= 0`), so
   a facility-only restored settlement (storehouse/workshop with no
   campfire/shelter) retains its id by center fallback; structure-less old
   settlements remain regressing candidates. Dissolution happens only when a
   settlement reaches `survival` **and** has zero structures (see step 5 /
   Events).
3. **Assign living islanders.** Only living `default`-space NPCs participate.
   A member first maps to the surviving candidate of its old settlement
   (including the kept candidate on merge or split). Assignment is: nearest
   candidate center within `LIFE_SETTLEMENT_JOIN_RADIUS = 26` (ties prefer the
   existing candidate, then settlement id order); otherwise an existing member
   keeps membership only when its settlement is still within
   `LIFE_SETTLEMENT_STAY_RADIUS = 38` and no other candidate is strictly
   closer (`existingDist <= STAY_RADIUS`, no other dist < existingDist);
   otherwise it becomes unaffiliated (`settlementId = null`,
   `stage = "survival"`). With planned village groups around the four sites,
   the default probes keep all 50 islanders affiliated (unaffiliated 0 at
   2/5/10/20 days; 50 members across 4 settlements).
   A talk can also recruit an unaffiliated/survival listener within 26 tiles
   into a camp+ settlement of ≥3 members using non-mutating
   `lifeSettlementRecruitEligible` (see Social interactions); actual membership
   is resolved on the next 30-tick aggregation cadence.
4. **Metrics.** From the candidate's own structure cluster, own storage and
   living members:
   - `campfires`/`litCampfires` from own cluster campfires + `Campfire.lit`;
     `shelters`/`shelterCapacity` from own cluster shelters +
     `LifeShelter.capacity` (default 6); `storehouses`/`workshops` from own
     cluster kinds; `storageCapacity` = sum of own storehouse
     `LifeStorage.capacity`; `storageFood` = sum of `lifeStorageFoodTotal`;
     `storageWood`/`storageStone` = sum of own stock wood/stone; `structures =
     campfires + shelters + storehouses + workshops`. Neighbor facilities are
     never included.
   - `crops` = live `crop` entities in `default` space owned by this
     settlement via strict nearest center within
     `LIFE_SETTLEMENT_CROP_RADIUS = 20` (ties unowned; not anchors).
   - `tools` = carried `spear`, `fishing_rod`, `axe`, `pickaxe`, `iron_axe`,
     `iron_spear`; `foodUnits` = carried `berry`, `raw_meat`, `raw_fish`,
     `cooked_meat`, `cooked_fish` **plus** `storageFood` (shared storehouse
     food is included in settlement food security).
   - `avgHunger`/`avgThirst`/`avgWarmth`/`avgHealth` = member averages rounded
     to 0.1; `criticalNeeds` = members with hunger<20, thirst<20, warmth<20 or
     health<35; `members` = counted living members;
     `foodDays = round2(foodUnits / max(1, members * 2))`
     (`LIFE_SETTLEMENT_FOOD_UNITS_PER_MEMBER_DAY = 2`).
5. **Evaluate stage** with the pure exported helpers and write persisted
   `stage`, `stableTicks`, `stageSinceTick`, counters and events. A settlement
   at `survival` with zero structures (all four kinds) dissolves (`settlement`
   phase `"dissolved"` event, `settlementDissolved` counter, final membership
   pass unassigns its members).

### Stage thresholds and hysteresis

Constants are exported as `LIFE_STAGE_THRESHOLDS` / `LIFE_STAGE_REGRESS_TICKS`
and included in content `scenario.stages`:

| Requirement | `camp` | `village` | `town` |
| --- | --- | --- | --- |
| members | ≥ 3 | ≥ 8 | ≥ 15 |
| structures (`campfires + shelters + storehouses + workshops`) | ≥ 1 | ≥ 2 | ≥ 3 |
| campfires | 0 | ≥ 1 | ≥ 2 |
| litCampfires (`lifeSettlementLitCampfireTarget`, camp unchanged at 0) | 0 | ≥ 1 | ≥ 1 |
| shelters | 0 | ≥ 1 | ≥ 3 |
| shelterCapacity | 0 | `≥ ceil(members * 0.5)` | `≥ members` (`× 1`) |
| `minStorehouses` | 0 | ≥ 1 | ≥ 1 |
| `minWorkshops` | 0 | 0 | ≥ 1 |
| tools | 0 | ≥ 2 | ≥ 4 |
| foodDays | 0 | ≥ 0.1 | ≥ 0.2 |
| stable needs | avg hunger ≥45, thirst ≥45, warmth ≥40, health ≥70, `criticalNeeds = 0` | same | same |
| `minStableTicks` | 90 | 210 | 360 |
| `regressTicks` | 180 | 240 | 300 |

`evaluateLifeSettlementStage` is a pure per-30-tick step:

- `isLifeSettlementStable(metrics)` requires `members > 0` and the four need
  floors + `criticalNeeds <= 0`.
- `stableTicks` adds `stepTicks` (30) while stable, otherwise resets to 0.
  Advancement checks only the **next** stage's thresholds and requires
  `stableTicks >= next.minStableTicks`; it advances at most **one stage per
  evaluation** even if higher thresholds are already met, and resets
  `stableTicks`/`regressTicks` to 0. `stableTicks` is persisted; it resets on
  any stage change.
- Regression pressure (`lifeStageRegressionCondition`) is true when stage is
  not `survival` and any of: `members <= 0`; zero structures (`campfires +
  shelters + storehouses + workshops <= 0`, all settled stages); crisis
  (`criticalNeeds >= max(1, ceil(members * 0.3))`, or avgHunger<25,
  avgThirst<25, avgWarmth<25, avgHealth<40, or `foodDays <= 0 && avgHunger <
  45`); or stage-specific loss (`camp`: members<1 — empty camps still regress, while
  a camp with a surviving resident and structures no longer regresses merely
  on members<2; `village`: members<6 or
  shelters<1 or campfires<1 or `litCampfires<1` or `storehouses<1`; `town`:
  members<12 or shelters<2 or campfires<1 or `litCampfires<1` or
  `storehouses<1` or `workshops<1`). Zero-structure/lit/facility regression
  pressure runs through the same hysteresis window. Only after the condition holds continuously for the
  stage's `regressTicks` (accumulated in 30-tick steps) does it regress **one
  stage** (reset `stableTicks`/`regressTicks`). Recovery clears the counter
  without flicker. `settlementRegressTicks` is transient runtime (reset on
  restore/offline), so restored worlds get a fresh regression window while
  `stableTicks` survives.
- A new settlement starts at `"survival"` on its founding evaluation (the
  initial 30-tick step cannot reach the 90-tick camp minimum); `foundedTick` is
  set at first creation, `stageSinceTick` updates only when `stage` changes.
- Default probes reflect the planned sites, tuned thresholds and animal herds:
  2d 4 settlements (4 village; founded 4 / merged 0 / advanced 8 / regressed 0
  / dissolved 0; 50 members); 5d 3 village + 1 town (4 / 0 / 11 / 2 / 0; 50
  members); 10d 1 camp + 1 village + 2 town (4 / 0 / 13 / 4 / 0; 50 members);
  20d 2 village + 2 town (4 / 0 / 16 / 6 / 0; 48 members, 2 unaffiliated). No
  default probe dissolves a settlement; day 20 has all four settlements
  non-survival with storehouse, workshop and crops ≥1. This is
  **slice tuning**, not full town content. Future stages/buildings/life systems
  remain to be unlocked.

### Stage-gated utility, GOAP and behavior

`LifeAgent.stage` is refreshed from the persisted settlement during
`lifeSettlementSystem` and used by `thinkNpc`/`computeLifeGoalScores`
(exact scores in Utility goal selection):

- **`survival`**: socialize is suppressed except `social<35` or safe
  immediate help/share (carrying food, baseline needs safe, hunger≥60,
  social<45); shelter only when cold/rain/storm/warmth<55 (no homestead bonus);
  no `leisure`; no facility (`build_storehouse`/`build_workshop`), `farm`, or
  `stockpile`; no shared-storage withdrawal/deposit/eat; communal
  sharing/recruitment disabled. `social<35` is the isolated-islander pressure
  valve, not routine socializing.
- **`camp`**: moderated socialize below social 82 (`×0.8` multiplier, still
  numerics 0.95/6/sociability*12, +20 if social<30); shelter coverage builds
  when `shelterCapacity < members` (bonus 14 when zero shelters); campfire
  coverage (`campfires < 1` total via `lifeSettlementCampfireTarget`, or
  `litCampfires < 1` via `lifeSettlementLitCampfireTarget`) via warm/GOAP;
  **storehouse** target 1 (`build_storehouse`), **stockpile** enabled
  (`deposit_surplus` above reserves when a storehouse has room), shared
  storage withdraw/eat_from_storage enabled; no workshop/farm; no `leisure`;
  communal sharing and recruitment enabled. Storehouse must be built before
  storage actions can run (`camp` gate rechecks `storehouseNeeded`/capacity).
- **`village` / `town`**: full socialize below social 82 (+24 low social, +6
  idle talk); settlement shelter coverage (`shelterCapacity < members`); fire
  coverage (`campfires < 2` total and `litCampfires < 1`); **workshop** target 1
  (`build_workshop`; speeds tool craft 30→20), **farm** target
  `max(1, ceil(members/6))` crops (`plant_crop`/`harvest_crop` within 20 of
  center; consume 1 berry, harvest +2 and reset plot), shared storage/staging
  full use; `leisure` unlocked (`canLeisure` in GOAP, scored only when
  `leisureReady`, `criticalNeeds=0`, hunger≥55, thirst≥55, warmth≥50,
  health≥60, energy≥30); stage-aware dialogue lines; communal
  sharing/recruitment.

`lifeSettlementCampfireTarget(stage)` returns 0 (survival), 1 (camp), 2
(village/town); `lifeSettlementLitCampfireTarget(stage)` returns 0 (survival),
1 (camp/village/town). Planner fire checks prefer own-settlement fires via
`nearestSettlementFire` (falling back to any nearby fire), and `refuel_fire`
prefers own-settlement unlit/low-fuel fires, so community fire coverage stays
inside the settlement's structure cluster.

`leisure` is goal/action id `leisure` (`LifeGoalId` includes `leisure`, GOAP
action `leisure` label `relax at camp`, cost 2, preconditions
`{ canLeisure: true, relaxed: false }`, effect `{ relaxed: true }`; total GOAP
actions 33, goals 15). On execution the live `LifeAgent.action` is `"relaxing"`
(30 ticks): walk to the nearest own-settlement lit campfire within 60, else
own-settlement shelter within 60 (fallback nearest lit fire/shelter within
`STAY_RADIUS = 38` only when the settlement has no owned structures/map, since
ownership is rebuilt pre-cadence on restore), require
proximity ≤2.2, then restore social +30 and energy +10, set cooldown
`420 + hash%240` ticks, and emit a sparse `leisure` event. Camp+ build sites
are chosen in a deterministic free ring around the settlement center
(`BUILD_RING_MIN = 2.6`, `BUILD_RING_MAX = 5.5`; `minRadius =
Math.max(BUILD_RING_MIN, LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS = 2.5)` so the
exported center-clear radius is actually used and the 2.6 ring minimum remains
the effective hole; scanned ±6 tiles, non-water/non-floodable/tide-safe,
blocked/reservation checks, sorted by distance then y/x) so structures stay in
one `LINK=12` cluster. Facility builds use the same ring and per-settlement
facility reservation; crop plots use a wider ring (`2.6..10`) but the same
tide-safe/walkable checks and settlement-center radius rules (see Village
facilities, shared storage and farming).

### Events

All are broadcast `life-event` payloads (plain JSON, undefined keys omitted):

- `settlement`: `{ kind:"settlement", phase:"founded"|"merged"|"dissolved",
  settlementId, x, y, members, stage, text }` for `founded`/`merged`; merged
  also carries `absorbedId` (kept `settlementId` + absorbed id). `founded` text
  `"<members>名岛民聚集起来，建立了<stageLabel>聚落"`; `merged` emits one event
  per absorbed id with text `"聚落<absorbedId>并入<keptId>，<members>人聚居一处"`
  and `settlementId` = kept id; `dissolved` has fields `{kind:"settlement",
  phase:"dissolved", settlementId, x, y, members, text}` (no `stage`) with text
  `"聚落<settlementId>解散，<members>名岛民重新独自求生"`. Counters
  `settlementFounded` / `settlementMerged` / `settlementDissolved`.
- `stage`: `{ kind:"stage", phase:"advanced"|"regressed", settlementId,
  fromStage, toStage, members, x, y, text }`; text
  `"聚落晋升为<toLabel>（<members>人）"` or
  `"聚落退回<toLabel>（<members>人）"`. Counters `stageAdvanced` /
  `stageRegressed`.
- `leisure`: `{ kind:"leisure", entityId, name, x, y, text }`; text
  `"<name>在篝火边歇息，和邻里闲谈"` or shelter variant; counter `leisures`.
- `build` (storehouse/workshop): `{ kind:"build", buildingKind:"storehouse"|
  "workshop", entityId, name, by, byName, x, y, text }` (text `"<name>建起了
  仓库"` / `"<name>建起了工坊"`); campfire `build` events have no
  `buildingKind`. Counters `storehousesBuilt` / `workshopsBuilt`. Shelter
  builds still emit `shelter`, not `build`.
- `plant`: `{ kind:"plant", entityId:cropEid, name, by, byName, x, y,
  item:"berry", text }` (text `"<name>种下了浆果"`); counter `cropsPlanted`.
- `harvest`: `{ kind:"harvest", entityId:cropEid, name, by, byName, x, y,
  item:"berry", count:2, text }` (text `"<name>收获了浆果"`); counter
  `cropsHarvested`. Fields `x`/`y` on harvest come from the harvester's
  position (falling back to the crop transform), while plant uses the plot
  position.
- `task`: `{ kind:"task", phase:"created"|"completed"|"expired", taskId,
  taskKind, title, settlementId, progress, target, x, y, text, byName? }`
  (creation on the 30-tick board cadence, build completion at cadence,
  action-driven completion at the action, expiry/cancel at cadence; see
  Settlement tasks and stage long-term goals).
- Deposits, withdrawals, eat-from-storage and facility/storage repairs emit
  **no** life-event; they only update persisted counters/telemetry (task
  progress on deposits/harvests/crafts emits a `task` event only when the task
  completes).

Counters are persisted in `LifeEcology.stats` and exposed through
`getIslandLifeStats().settlements.transitions` as `{founded, merged, advanced,
regressed, dissolved}`; `leisure` is also `actionTotals.leisure` /
`stats.actionTotals.leisure`. Storage/crop counters: `stats.deposits`,
`withdrawals`, `storageEats`, `depositedUnits`, `withdrawnUnits`,
`cropsPlanted`, `cropsHarvested`, `storehousesBuilt`, `workshopsBuilt`, with
derived `storage.*`, `cropPlanted/cropHarvested` (cumulative) and
`cropsPlanted/cropsReady` (live crop entities), plus `actionTotals.deposit/
withdraw/eat_from_storage/plant/harvest/build_storehouse/build_workshop` and
`structures.storehouses/workshops`. Task counters (`tasksCreated`,
`tasksCompleted`, `tasksExpired`, `tasksCompletedByKind`) are persisted in
`LifeEcology.stats` and exposed under `getIslandLifeStats().tasks` /
lab `tasks`.

## Settlement tasks and stage long-term goals

The late vertical-slice layer adds a persisted settlement task board plus a
per-settlement stage checklist (`LifeTasks`). It gives settlements explicit
community work (finish facilities, stockpile food, harvest crops, craft tools)
and exposes each settlement's next-stage long-term goal to clients; it is not a
scripted town schedule or a player-editable quest system.

### Components and schema

`LifeTasks` is a persisted, replicated world singleton (`replicated: true`,
`persist: true`, `replicateEveryTicks: 10`) and the ninth entry in
`ISLAND_LIFE_COMPONENTS`, so scenario components total **36** (`27` base + `9`
life; `ALL_COMPONENTS` remains 27; island-town remains 30). It is initialized on
spawn with `createEmptyLifeTasks()` = `{ tasks: [], goals: [], nextId: 1 }`.

```ts
interface LifeTask {
  id: string; // "task-N" monotonic from nextId
  settlementId: string;
  kind: "build_storehouse" | "build_workshop" | "stockpile_food"
    | "harvest_crops" | "craft_tool";
  progress: number; // 0 <= progress < target while active
  target: number; // >= 1
  assigneeId: string | null; // islander id or null
  createdTick: number;
  updatedTick: number;
  expiresTick: number;
}

interface LifeSettlementGoal {
  settlementId: string;
  stage: LifeStage; // current settlement stage
  targetStage: LifeStage; // next stage, or "town" when maintain=true
  maintain: boolean; // true only for town ("维持城镇")
  requirements: Array<{
    key: LifeTaskRequirementKey;
    current: number;
    target: number;
    met: boolean;
  }>;
  metCount: number;
  totalCount: number;
  updatedTick: number;
}
```

`LifeTaskRequirementKey` covers exactly `members`, `structures`, `campfires`,
`litCampfires`, `shelters`, `shelterCapacity`, `storehouses`, `workshops`,
`tools`, `foodDays`, `stable`, `stableTicks`
(`LIFE_TASK_REQUIREMENT_KEYS`). The pure exported
`computeLifeSettlementGoal(settlement, metrics, tick)` derives the goal:

- `targetStage` is the next stage in `survival → camp → village → town`; a
  `town` settlement uses `targetStage: "town"`, `maintain: true` (its checklist
  is the town thresholds).
- Requirements include `members` and `structures` always, then each target
  threshold field only when its threshold is nonzero (`campfires`,
  `litCampfires`, `shelters`, `shelterCapacity` with target
  `ceil(members * minShelterCapacityRatio)`, `storehouses`, `workshops`,
  `tools`, `foodDays`), plus `stable` (current 1/0 from
  `isLifeSettlementStable(metrics)`, target 1) and `stableTicks` (current is
  `min(settlement.stableTicks, target)`, target `minStableTicks`). A `survival`
  settlement targeting `camp` therefore has 4 requirements — `members`,
  `structures`, `stable`, `stableTicks`; `camp → village` has 11 (no
  `workshops`); `village → town` and town maintenance have 12.
- `current` is clamped non-negative and rounded to 2 decimals when fractional
  (`foodDays` is already rounded to 2 decimals); `stableTicks` is clamped to
  its target. `met` is `current >= target` except `foodDays` uses a `1e-9`
  tolerance and `stableTicks` requires `stableTicks >= target && stableNow`.
  `metCount = requirements.filter(met).length`,
  `totalCount = requirements.length`, `updatedTick = tick`.

### Constants and targets

| Constant / helper | Value | Meaning |
| --- | --- | --- |
| `LIFE_TASK_KINDS` | `build_storehouse`, `build_workshop`, `stockpile_food`, `harvest_crops`, `craft_tool` | Exact task kinds. |
| `LIFE_TASK_LABELS` | 建造仓库 / 建造工坊 / 储备食物 / 收获作物 / 制作工具 | Event titles and labels. |
| `LIFE_TASK_MAX_ACTIVE_PER_SETTLEMENT` | `3` | Upper bound on concurrent active tasks per settlement. |
| `lifeSettlementTaskCapacity(members)` | `0` if `members <= 0` (or non-finite), else `max(1, min(3, floor(max(1, members) / 3)))` | Concurrent task worker slots: 2→1, 5→1, 6→2, 9+→3. |
| `LIFE_TASK_COOLDOWN_TICKS` | build_storehouse 600, build_workshop 600, stockpile_food 1800, harvest_crops 2400, craft_tool 900 | Per-settlement + per-kind cooldown after completion/expiry/cancel (transient runtime, reset on restore). |
| `LIFE_TASK_TTL_TICKS` | build_storehouse 2400, build_workshop 2400, stockpile_food 1200, harvest_crops 600, craft_tool 1200 | `expiresTick = createdTick + TTL`. |
| `LIFE_TASK_TOOL_TARGETS` / `lifeTaskToolTarget(stage)` | survival 0, camp 2, village 4, town 4 | Target settlement carried tools for `craft_tool` generation. |
| `LIFE_TASK_STORAGE_FOOD_TARGETS` / `lifeTaskStorageFoodTarget(stage)` | survival 0, camp 2, village 3, town 4 | Target stored food units for `stockpile_food` generation. |
| `LIFE_TASK_FOOD_BATCH_MAX` | `3` | Max `stockpile_food` batch target per task. |
| `createEmptyLifeTasks()` | `{ tasks: [], goals: [], nextId: 1 }` | Spawn/initial component value. |

### Cadence, generation and lifecycle

`lifeSettlementSystem` runs every `LIFE_SETTLEMENT_STEP_TICKS = 30` ticks and
now executes `updateLifeSettlements(ctx, runtime)` → `updateLifeTasks(ctx,
runtime)` → `persistLifeStats(ctx.world, runtime)`. Goals are recomputed for
every persisted settlement on each cadence (including `survival`/zero-member
settlements) and the task board is reconciled/generated/assigned on that
cadence; snapshot restore validates `LifeTasks` but keeps the saved tasks/goals
unchanged until the next 30-tick cadence.

Each `updateLifeTasks` pass:

1. **Reconcile existing tasks.** Tasks whose settlement no longer exists
   (orphans from merged/dissolved settlements) are dropped silently (no event,
   counter or cooldown). In order: `expiresTick <= tick` → remove, increment
   `tasksExpired`, start the per-settlement/kind cooldown, emit `task` event
   phase `expired` with text `任务过期：<label>`; a `build_storehouse` /
   `build_workshop` task whose settlement now has `storehouses >= 1` /
   `workshops >= 1` completes on this cadence with the build-specific text
   (`聚落仓库建成，任务完成：建造仓库` / `聚落工坊建成，任务完成：建造工坊`);
   a task kind disallowed at the settlement's current stage (build_storehouse/
   stockpile_food/craft_tool need camp+, build_workshop/harvest_crops need
   village/town) → remove, increment `tasksExpired`, start cooldown, emit phase
   `expired` with text `任务取消：<label>`. An assignee who is dead, moved to
   another settlement or otherwise no longer a living member is cleared to
   `null` (`updatedTick = tick`, no event/cooldown); a `craft_tool` assignee who
   now carries a spear is likewise cleared. Surviving tasks keep their assignment.
2. **Generate tasks.** Only settlements with `stage !== "survival"` and at
   least one living member generate tasks. Desired candidates in priority
   order:
   - `build_storehouse` target 1 when own live storehouses < 1.
   - `build_workshop` target 1 when village/town and own live workshops < 1.
   - `craft_tool` target 1 when own `tools < lifeTaskToolTarget(stage)` and at
     least one living member lacks a spear.
   - `harvest_crops` when village/town and owned ready crops > 0, target
     `min(2, readyOwnCrops)`.
   - `stockpile_food` when own storehouses ≥ 1, storage has free capacity and
     `storageFood < lifeTaskStorageFoodTarget(stage)`: target
     `min(LIFE_TASK_FOOD_BATCH_MAX, shortfall, freeCapacity)`, and only when a
     berry source exists (any remaining `berry_bush` node or a living member
     carrying ≥2 `berry`).
   Candidates are created while active task count is below
   `lifeSettlementTaskCapacity(members)`, skipping kinds already active for that
   settlement and kinds whose `${settlementId}:${kind}` cooldown is still in the
   future (expired cooldown entries are deleted). A new task gets
   `id: task-${nextId}`, `progress: 0`, `assigneeId: null`, `createdTick = updatedTick = tick`,
   `expiresTick = tick + TTL`, increments `nextId`/`stats.tasksCreated` and
   emits `task` phase `created` with text
   `聚落发布任务：<label>` plus ` ×<target>` when `target > 1` (e.g.
   `聚落发布任务：储备食物 ×2`).
3. **Assign open tasks.** All tasks are sorted by numeric id (`task-1`,
   `task-2`, …). For each task with `assigneeId === null`, eligible living
   members of that task's settlement exclude members already assigned to one
   task, members with `health <= 30`, and for `craft_tool` members carrying a
   spear. Deterministic score:

   ```text
   hash32(eid, hashString(task.id), 0x7a5c) / 2^32
   + diligence * 0.6
   + (task.kind is stockpile_food|harvest_crops && foodPreference === "berries" ? 0.35 : 0)
   + (hunger >= 50 && thirst >= 50 && health >= 50 && warmth >= 40 && energy >= 30 ? 0.75 : 0)
   ```

   Ties break to the lower islander id. A member gets at most one task;
   assignments update `updatedTick` and are visible via the replicated
   `assigneeId`, with no assignment life-event. Task guidance in
   `thinkNpc` only applies to the assigned member while `safeForTask`
   (hunger ≥50, thirst ≥50, warmth ≥40, health ≥45, energy ≥30) and maps to
   planner goals `build_storehouse`/`build_workshop`/`task_food`/`task_harvest`/
   `task_tool` with guided score `28 + diligence * 6` (see Utility goal
   selection and GOAP).

### Progress hooks, GOAP and events

- **stockpile_food** — any living member depositing food into an own-settlement
  storehouse advances the active task by deposited food units: normal
  `deposit_surplus` food portion and the food-only `deposit_task_food` action
  both call the hook. `depositCarriedSurplus` was refactored to delegate to
  `depositCarriedSurplusDetailed` returning `{total, food}` (its exported
  number return is unchanged); `handleDepositTaskFood` is new, requires an
  active `stockpile_food` task at start and completion (returns `superseded` if
  it vanished), keeps personal food reserve 1, and increments
  `deposits`/`depositedUnits` by the food units moved.
- **harvest_crops** — any successful own-settlement harvest (`harvest_crop` or
  `harvest_task_crop`) advances the active task by 1.
- **craft_tool** — any successful own-settlement craft (`craft_spear` or
  `craft_fishing_rod`) advances the active task by 1.
- **build_storehouse / build_workshop** — completion is detected on the next
  30-tick cadence via the settlement's live own facility count (progress is set
  to target for the completion event).
- `recordLifeTaskProgress` finds the task by `settlementId + kind`, adds
  floored units capped at `target`, and updates `progress`/`updatedTick`.
  Reaching target removes the task, increments `stats.tasksCompleted` and
  `stats.tasksCompletedByKind[kind]`, starts the per-kind cooldown and emits a
  `task` completed event (`<byName>推动了任务完成：<label>`, or
  `任务完成：<label>` without a contributor; build completion uses the fixed
  build texts above). Task progress updates do not modify goals until the next
  30-tick cadence.
- **GOAP additions** — 3 new actions and 3 new goals bring `life-goap.ts` to
  **33 actions / 15 goals**: `gather_task_berries` (cost 2; preconditions
  `canTaskStockpile, berriesAvailable, !taskFoodReady`; effects
  `taskFoodReady, hasBerry, hasFood`; same gather handler yielding 2 berries,
  no `!hasFood` precondition), `deposit_task_food` (cost 2; preconditions
  `canTaskStockpile, taskFoodReady`; effects `!taskFoodReady, taskFoodDeposited`),
  `harvest_task_crop` (cost 1; preconditions `canTaskHarvest, cropReady`;
  effects `taskHarvested, hasBerry, hasFood`; reuses harvest handler); goals
  `task_food:{taskFoodDeposited}`, `task_harvest:{taskHarvested}`,
  `task_tool:{hasSpear}` (uses the existing `craft_spear` chain). Planner state
  adds `canTaskStockpile`, `canTaskHarvest`, `taskFoodReady`,
  `taskFoodDeposited`, `taskHarvested`; content `ISLAND_LIFE_GOAL_CODES` grows
  to 16 codes (adds `task_food`, `task_harvest`, `task_tool`); action
  categories stay the existing `gathering`/`storing` (`gather_task_berries`/
  `harvest_task_crop` → `gathering`, `deposit_task_food` → `storing`).
- **Events** — `LifeEventKind` adds `"task"`; the shared payload `phase` union
  is extended with `created | completed | expired`, plus optional
  `taskId, taskKind, title, progress, target`. A `task` event carries
  `{kind:"task", phase, taskId, taskKind, title, settlementId, x, y, progress,
  target, text, byName?}` (`x`/`y` from the settlement if present; `byName` on
  action-completed tasks). Texts: created `聚落发布任务：<label>[ ×N]`; build
  completed `聚落仓库建成，任务完成：建造仓库` / `聚落工坊建成，任务完成：建造工坊`;
  action completed `<byName>推动了任务完成：<label>` (fallback
  `任务完成：<label>`); expired `任务过期：<label>` or stage-invalid
  `任务取消：<label>`. Orphan drops and assignee clears emit no event.
  `LifeTasks` itself has no per-tick events; assignments are observed through
  the replicated component.
- **Counters and telemetry** — persisted counters in `LifeEcology.stats` add
  `tasksCreated`, `tasksCompleted`, `tasksExpired` and
  `tasksCompletedByKind` (all five kinds initialized to 0). `getIslandLifeStats`
  exposes `tasks: { active, created, completed, expired, completedByKind, goals,
  list }` (plain JSON copies; `active = list.length`, goals sorted by numeric
  settlement id, tasks sorted by numeric task id). The headless lab exposes the
  same `tasks` shape and prints a summary line with active/created/completed/
  expired/byKind/goal progress.

### Snapshot validation, restore and offline

Restore requires `LifeTasks` on the world entity
(`Island life snapshot is missing LifeTasks state`) and validates it strictly
before keeping the saved value:

- Tasks: array; each entry plain object; `id` matches `^task-[1-9]\d*$` and is
  unique; `settlementId` references an existing persisted settlement; only one
  active task per `(settlementId, kind)` pair; `kind` is one of the five kinds;
  `progress`/`target` are non-negative safe integers with `target >= 1` and
  `progress < target`; `assigneeId` is `null` or a non-empty string and no
  non-null assignee appears on more than one task (assignee existence is **not**
  required on restore; invalid assignees are cleared on the next cadence);
  `createdTick`/`updatedTick`/`expiresTick` are non-negative safe integers with
  `expiresTick > createdTick` and `updatedTick >= createdTick`; `nextId` is a
  safe integer `>= 1` and strictly greater than the largest numeric `task-N`
  suffix.
- Goals: array; each entry plain object; goals cover every persisted settlement
  exactly once (unique existing `settlementId`); `stage` equals that
  settlement's stage; `stage`/`targetStage` are valid `LifeStage` enums;
  `maintain` is boolean and consistent with the derived target
  (`maintain === (stage === "town")`, `targetStage` is the next stage or
  `town` when maintaining); `requirements` is an array of plain objects with
  valid, non-duplicate requirement keys, finite non-negative numbers for
  `current`/`target`, and boolean `met`; `totalCount === requirements.length`,
  `metCount` equals the number of `met` requirements, and `updatedTick` is a
  non-negative safe integer.

Saved tasks/goals are not regenerated or reconciled during restore; they stay
as saved until the next 30-tick cadence (which recomputes goals, clears invalid
assignees and may expire/build-complete tasks). Offline catch-up freezes
`LifeTasks` (tasks and goals unchanged) and emits no task events; saved task
counters in `LifeEcology.stats` survive, while transient `taskCooldowns` reset
on restore/offline like other runtime reservations. During normal cadence
updates stale cooldown entries for merged/dissolved settlements are pruned.

Default-probe task board and goal checklist (task counts created / completed /
expired / active; completed by kind at day 20):

| Metric | 2 days | 5 days | 10 days | 20 days |
| --- | --- | --- | --- | --- |
| Task counts (created/completed/expired/active) | 18 / 8 / 0 / 10 | 33 / 13 / 15 / 5 | 49 / 29 / 19 / 1 | 86 / 61 / 23 / 2 |
| Completed by kind | build_storehouse 4, harvest_crops 1, craft_tool 3 | build_storehouse 4, build_workshop 3, harvest_crops 2, craft_tool 4 | build_storehouse 4, build_workshop 3, stockpile_food 8, harvest_crops 9, craft_tool 5 | build_storehouse 4, build_workshop 4, stockpile_food 24, harvest_crops 22, craft_tool 7 |
| Active task kinds | 10 active across build_storehouse/build_workshop/harvest_crops/craft_tool/task_food | 5 active | 1 active | 2 active |
| Goal checklist summary (`metCount/totalCount`) | village 11/12, village 8/12, village 9/12, village 8/12 | village 10/12, village 8/12, town maintain 11/12, village 11/12 | town maintain 12/12, camp 10/11, village 11/12, town maintain 12/12 | village 10/12, village 9/12, town maintain 12/12, town maintain 12/12 |

## Content payload and event schemas

Join `content` uses `buildIslandLifeContentPayload()` = default content plus:

```json
{
  "scenario": {
    "id": "island-life",
    "seed": 127486,
    "mapSize": 128,
    "npcCount": 50,
    "ecologyGrid": 64,
    "ecologyStepTicks": 30,
    "stages": {
      "order": ["survival", "camp", "village", "town"],
      "labels": { "survival": "求生", "camp": "营地", "village": "村落", "town": "城镇" },
      "thresholds": {
        "camp": { "minMembers": 3, "minStructures": 1, "minCampfires": 0,
                  "minLitCampfires": 0, "minShelters": 0,
                  "minShelterCapacityRatio": 0, "minStorehouses": 0,
                  "minWorkshops": 0, "minTools": 0, "minFoodDays": 0,
                  "minAvgHunger": 45, "minAvgThirst": 45, "minAvgWarmth": 40,
                  "minAvgHealth": 70, "maxCriticalNeeds": 0, "minStableTicks": 90 },
        "village": { "minMembers": 8, "minStructures": 2, "minCampfires": 1,
                     "minLitCampfires": 1, "minShelters": 1,
                     "minShelterCapacityRatio": 0.5, "minStorehouses": 1,
                     "minWorkshops": 0, "minTools": 2, "minFoodDays": 0.1,
                     "minAvgHunger": 45, "minAvgThirst": 45,
                     "minAvgWarmth": 40, "minAvgHealth": 70,
                     "maxCriticalNeeds": 0, "minStableTicks": 210 },
        "town": { "minMembers": 15, "minStructures": 3, "minCampfires": 2,
                  "minLitCampfires": 1, "minShelters": 3,
                  "minShelterCapacityRatio": 1, "minStorehouses": 1,
                  "minWorkshops": 1, "minTools": 4, "minFoodDays": 0.2,
                  "minAvgHunger": 45, "minAvgThirst": 45,
                  "minAvgWarmth": 40, "minAvgHealth": 70,
                  "maxCriticalNeeds": 0, "minStableTicks": 360 }
      },
      "regressTicks": { "camp": 180, "village": 240, "town": 300 }
    }
  },
  "life": {
    "goals": ["drink", "eat", "warm", "rest", "socialize", "shelter", "heal",
               "leisure", "build_storehouse", "build_workshop", "farm",
               "stockpile", "task_food", "task_harvest", "task_tool", "idle"],
    "actions": ["idle", "moving", "gathering", "crafting", "fishing", "hunting",
                "cooking", "building", "eating", "drinking", "resting", "warming",
                "talking", "healing", "relaxing", "farming", "storing"],
    "buildings": {
      "campfire": { "cost": { "wood": 3, "stone": 2 }, "workTicks": 40 },
      "shelter": { "cost": { "wood": 5, "stone": 1 }, "workTicks": 60, "capacity": 6 },
      "storehouse": { "cost": { "wood": 6, "stone": 2 }, "workTicks": 90,
                       "capacity": 60 },
      "workshop": { "cost": { "wood": 6, "stone": 3 }, "workTicks": 100 }
    }
  }
}
```

Fresh plain-JSON copies per call; default `buildContentPayload()` has neither
`scenario` nor `life`. No commands, protocol messages, SDKs or trace schema
change.

Broadcast events (`emitAll`, plain JSON, undefined keys omitted):

- `speech`: `{ fromId, fromName, toId, toName, text, x, y, tick }`.
- `life-event`: `{ kind, ...payload }` with `kind` in
  `birth | death | hunt | predation | build | craft | share | cook | shelter |
  settlement | stage | leisure | plant | harvest | task`.

| kind | fields | produces / causes |
| --- | --- | --- |
| `birth` | `{ kind, entityId, species, x, y, text }` | animal offspring (`entityId` = child). |
| `death` | animal: `{ kind, entityId, species, cause, x, y, text }`; NPC: `{ kind, entityId, name, cause, x, y, text }` | natural/injury animal deaths only (hunt/predation kills emit `hunt`/`predation`); animal causes `injury`, `old_age`, `starvation`, `dehydration`, text `野兔/野猪/狼倒下了`; NPC causes `dehydration`, `starvation`, `cold`, `exhaustion`, `food`, `boar`, text `<name>倒下了` (no English cause suffix; web client appends localized cause). |
| `hunt` | `{ kind, entityId, species, name, by, byName, x, y, text }` | `entityId` prey id, `species` prey, `name` hunter name, `by` stable hunter islander id (`islander-NNN`), `byName` hunter display name. |
| `predation` | `{ kind, entityId, species, by, byName, x, y, text }` | wolf kills rabbit/boar; `by` numeric wolf entity id, `byName: "狼"`. |
| `build` | `{ kind, entityId, name, by, byName, x, y, text }` for campfire; `{ kind, entityId, name, by, byName, x, y, buildingKind: "storehouse"\|"workshop", text }` for facilities | campfire (`entityId` = campfire, no `buildingKind`) or storehouse/workshop (`entityId` = new building; text `建起了仓库`/`建起了工坊`) built; `by` islander id, `byName`/`name` builder name; superseded facility builds emit no event. |
| `shelter` | `{ kind, entityId, name, by, byName, x, y, text }` | shelter built (`entityId` = shelter; `by` islander id, `byName`/`name` builder name). |
| `craft` | `{ kind, entityId, name, by, byName, x, y, text }` | spear/fishing rod crafted (`entityId` = islander; `by` islander id, `byName`/`name` crafter name). |
| `cook` | `{ kind, entityId, name, by, byName, x, y, text }` | raw food cooked at a lit fire (`entityId` = islander; `by` islander id, `byName`/`name` cook name). |
| `share` | `{ kind, fromId, fromName, toId, toName, item, x?, y?, text }` | 1 food item transferred by talk (metadata preserved). |
| `settlement` | `{ kind, phase: "founded" \| "merged" \| "dissolved", settlementId, x, y, members, text }` (`founded`/`merged` also carry `stage`, `merged` adds `absorbedId`; `dissolved` has no `stage`) | settlement founded, absorbed (merged event per absorbed id; `settlementId` is kept id) or dissolved at survival with zero structures. |
| `stage` | `{ kind, phase: "advanced" \| "regressed", settlementId, fromStage, toStage, members, x, y, text }` | settlement advanced/regressed one stage with hysteresis. |
| `leisure` | `{ kind, entityId, name, x, y, text }` | village/town islander relaxed 30 ticks at lit campfire/shelter (sparse; cooldown 420+ ticks). |
| `plant` | `{ kind, entityId, name, by, byName, x, y, item: "berry", text }` | village/town islander planted a berry crop (`entityId` = new crop; `x`/`y` = plot; text `"<name>种下了浆果"`). |
| `harvest` | `{ kind, entityId, name, by, byName, x, y, item: "berry", count: 2, text }` | village/town islander harvested a mature crop (`entityId` = crop; `x`/`y` = harvester position fallback crop; text `"<name>收获了浆果"`). |
| `task` | `{ kind: "task", phase: "created" \| "completed" \| "expired", taskId, taskKind, title, settlementId, progress, target, x?, y?, text, byName? }` | settlement task published/completed/expired or stage-cancelled (`byName` on action-completed tasks; see Settlement tasks and stage long-term goals). |

Default 2-day totals: 82 `speech`/talks, 16 shares, 160 bond entries / 80
bonded pairs; 358 life-events (`predation 10`, `birth 135`, `share 16`,
`build 11`, `settlement 3`, `stage 3`, `task 11`, `craft 33`, `shelter 5`,
`cook 90`, `hunt 41`; no `plant`/`harvest`/`leisure`/`death`). Default 5-day:
265 talks/speeches, 52 shares, 447 bond entries/224 pairs, 798 life-events
(`predation 28`, `birth 234`, `share 52`, `build 15`, `settlement 3`, `stage
10`, `task 33`, `craft 36`, `shelter 8`, `cook 256`, `hunt 108`, `plant 6`,
`harvest 5`, `leisure 4`; no `death`). Default 10-day: 577 talks/speeches, 104
shares, 600 bond entries/387 pairs, 1649 life-events (`predation 58`, `birth
424`, `share 104`, `build 19`, `settlement 4`, `stage 19`, `task 68`, `craft
41`, `shelter 15`, `cook 558`, `hunt 220`, `plant 12`, `harvest 19`, `leisure
42`, `death 46` animal natural/injury deaths). Default 20-day totals: 1289
talks/speeches, 159 shares, 600 bond entries / 369 pairs; 3545 life-events
(`predation 117`, `birth 792`, `share 159`, `build 26`, `settlement 5`, `stage
34`, `task 153`, `craft 49`, `shelter 19`, `cook 1147`, `hunt 439`, `plant 18`,
`harvest 92`, `leisure 355`, `death 140` animal natural/injury deaths; 0 NPC
deaths).

## Snapshot, restore and offline

`saveState`/`restoreState` persist snapshot `gameState`:

```json
{
  "scenario": "island-life",
  "layoutVersion": 2,
  "seed": 127486,
  "mapSize": 128,
  "npcCount": 50,
  "worldScale": 1,
  "isletSeed": 1417703,
  "isletWidth": 32,
  "isletHeight": 32
}
```

Restore throws fail-fast on non-object state, wrong scenario
(`Invalid island-life snapshot state: scenario must be "island-life"`), any
layout-version or config/islet/scale mismatch (`Island life snapshot config
mismatch: ...`; `layoutVersion` must equal `ISLAND_LIFE_LAYOUT_VERSION = 2`, so
snapshots saved before the planned-map layout are rejected rather than restored
onto mismatched terrain), or
missing `LifeEcology` on the world (`Island life snapshot is missing
LifeEcology state`). `LifeSettlements` validation is strict: it must exist as
`{settlements: LifeSettlement[], nextId}` with an array and integer
`nextId >= 1` (`Island life snapshot is missing or invalid LifeSettlements
state`); every entry must be a plain object with unique id matching
`settlement-<N>` (`N >= 1`, `Island life snapshot has duplicate settlement id
...` / invalid id), finite `x`/`y`, a known stage enum, and every numeric field
(`members`, `campfires`, `litCampfires`, `shelters`, `shelterCapacity`,
`storehouses`, `storageCapacity`, `storageFood`, `storageWood`, `storageStone`,
`workshops`, `crops`, `tools`, `foodUnits`, `stableTicks`, `foundedTick`,
`stageSinceTick`) a non-negative safe integer, with `litCampfires <=
campfires`. Facility/storage invariants are strict too: `storehouses == 0`
requires `storageCapacity == 0` and `storageFood + storageWood + storageStone
== 0` (`has storage without storehouses`); `storehouses > 0` requires
`storageCapacity > 0` (`storehouses with zero capacity`); stored units must not
exceed `storageCapacity` (`stored units exceed storageCapacity`); `nextId` must
be strictly greater than the largest numeric `settlement-N` suffix. Every
entity carrying `LifeStorage` is validated (`validateRestoredLifeStorage`):
it must be kind `storehouse` (`LifeStorage on non-storehouse rejected`, e.g. a
villager), and every `storehouse` entity must carry `LifeStorage`. Each valid
component is a plain object with **positive** integer
`capacity` (`capacity == 0`/negative/non-integer rejected), plain-object
`stock` whose keys must all be known stock ids (unknown key → `unknown stock
item <key>`), every one of the seven `LIFE_STORAGE_ITEM_IDS` present as a
non-negative safe integer (missing/non-integer/negative rejected), and
`sum(stock) <= capacity`. Every `LifeAgent` is validated too: plain object,
`settlementId` is `null` or a string referencing an existing settlement,
`stage` is a valid enum, and stage is consistent with the referenced
settlement stage (`settlementId = null` requires `stage = "survival"`;
mismatched/unknown ids or stages throw). `LifeCreature` validation
(`validateRestoredLifeCreatures`) requires every `rabbit`/`boar`/`wolf` entity
to carry one and checks: plain object, species in `rabbit|boar|wolf`, finite
`energy`/`water` in `0..100`, `sex` `m|f`, non-negative safe integer
`ageTicks`/`cooldownUntilTick`, and non-empty string `herdId`.

`LifeTasks` is required (`Island life snapshot is missing LifeTasks state`)
and validated strictly: `{tasks: [], goals: [], nextId}` arrays; every task
has unique `task-<N>` id, existing settlement, valid kind, one active task per
settlement+kind, non-negative safe integer `progress < target` (`target >= 1`),
`assigneeId` null or non-empty string with no assignee on multiple tasks
(assignee existence is **not** required on restore; invalid assignees are
cleared at the next cadence), non-negative ticks with `expiresTick >
createdTick` and `updatedTick >= createdTick`; `nextId >= 1` and greater than
the largest task suffix. Goals must cover every settlement exactly once with
matching settlement stage, valid and consistent `targetStage`/`maintain`,
requirement arrays with valid non-duplicate keys, finite non-negative
`current`/`target` and boolean `met`, `totalCount === requirements.length`,
`metCount` equal to the number of met requirements, and a non-negative integer
`updatedTick`. Saved tasks/goals are kept as saved (not reconciled) until the
next 30-tick cadence; stale cooldown entries of vanished settlements are pruned
each cadence.

On restore, after validation the world-derived settlement aggregates are
**reconciled from actual world entities**, not trusted from the snapshot:
`reconcileLifeSettlementsFromWorld` collects and clusters all four structure
kinds (LINK 12 / MERGE 15), rebuilds strict own-settlement structure ownership
by matching each cluster to the persisted settlement(s) within
`LIFE_SETTLEMENT_MATCH_RADIUS = 16` whose saved four-kind structure sum is >0:
a cluster matching one settlement gets all its structures, while a cluster
matching multiple persisted settlements (for example a snapshot saved after a
merge-triggering bridge structure was built but before the next cadence)
partitions each structure to its nearest matching persisted settlement (ties by
settlement id) so both old ids stay populated and the next cadence emits the
normal `merged` event instead of dissolving a zero-structure ghost; leftover
clusters attach to the nearest still-unowned persisted settlement within 16.
Reconciliation then recomputes from actual entities/agents/storage/crops: `campfires`, `litCampfires`, `shelters`, `shelterCapacity`,
`storehouses`, `storageCapacity`, `storageFood`, `storageWood`, `storageStone`,
`workshops`, `crops`, `foodUnits`. Stable saved fields (`id, x, y, stage,
members, stableTicks, foundedTick, stageSinceTick, tools`) remain as saved; the
runtime metrics map additionally recomputes member needs/tools/food from the
restored agents/inventories plus the reconciled own facility/storage/crop
fields. Thus an internally valid but stale/tampered saved aggregate (e.g.
storehouses 1 / capacity 60 but `storageFood/Wood/Stone 0`, `workshops 0`,
`crops 0`, `foodUnits 0` while the world actually holds storage 2/3/1, a
workshop and a crop) is overwritten with actual values, and cross-settlement
ownership stays isolated (a neighbor's storehouse/workshop/crop never leaks
into another settlement's saved aggregates or storage handlers). The same
reconciliation fills the runtime ownership sets/metrics before the first
30-tick cadence, so restored worlds cannot use neighbor facilities pre-cadence;
restored facility-only settlements (storehouse/workshop without any
campfire/shelter) keep their ids because center fallback skips only when all
four structure counts sum to 0. `lifeSettlementMetricsFromSaved` roundtrips the
facility fields with placeholder needs. `settlementRegressTicks` resets to
empty (fresh regression hysteresis window; `stableTicks`/`stage` persist).
Existing default/island-town snapshots do not match the island-life game id;
use a fresh `WORLD_ID`/data directory when switching; older pre-facility
island-life snapshots without the new settlement fields are rejected fail-fast
(no legacy fallback).

Offline catch-up (`advanceIslandLifeOffline`) calls the base survival offline
advance with `skipWildlife: true` and `skipResourceTimerRespawn: true`, then
drops the runtime:

- **continues** (no events): tick advance, clock/season/weather/tide at the
  final tick, **standard `Crop` growth for every crop entity (including
  NPC-planted settlement plots; ready flips/`growth` cap 400)**, campfire fuel
  burn-out, corpse expiry, player (`PlayerInfo`-owned) inventory spoil, chest
  spoil, offline night-survival progression, dead-player respawn;
- **frozen** (no events): islanders (needs/health/plans/inventories,
  including NPC inventory spoil), `LifeAgent.settlementId`/`stage`,
  `LifeSettlements` (settlement list, membership, stages, `stableTicks`,
  `stageSinceTick`, new facility/storage/crop counts), `LifeStorage` stock and
  storehouse/workshop entities (no withdrawal/deposit/spoil/repair), planting/
  harvesting actions (crops already planted still grow via the base `Crop`
  step above — the documented offline caveat), `LifeTasks` tasks/goals (no
  board tick, assignment, expiry, progress or task events), animals,
  `LifeEcology` grid and persisted `LifeEcology.stats` counters (incl.
  settlement/stage/leisure/storage/crop/facility/task counters), plant node
  recovery, quest world progression from wildlife and all legacy daily
  ecology/wildlife restocks/migrations/diseases/wolves; timer resource
  respawns are skipped.

The runtime `WeakMap` is deleted after offline advance and lazily rebuilt on
the next tick, loading cumulative counters from `LifeEcology.stats` (they are
not reset), reconciling settlement ownership/metrics/aggregates from the
actual restored entities/agents/storage/crops (same deterministic
`reconcileLifeSettlementsFromWorld` path, no trusting stale saved aggregates),
clearing transient facility/site reservations, resetting transient task
cooldowns, and resetting the transient regression hysteresis window;
restored/offline worlds are deterministic relative to each other (see the
restore continuation caveat). `LifeStorage` persists through snapshot
restore/offline unchanged (stock is never spoiled); `LifeTasks` persists its
saved tasks/goals/nextId unchanged until the next 30-tick cadence, while the
base offline `Crop` growth still advances NPC plots; stored inventory
withdrawn online after offline gets fresh spoil metadata.

## Headless lab (`pnpm sim:island-life`)

`scripts/island-life-sim.ts` sets `SURVIVAL_SCENARIO=island-life` (and
`SURVIVAL_LIFE_*` from options) before importing the game module, creates a
fresh `WorldServer` with no players, steps it, records optional trace and
prints metrics.

```bash
pnpm sim:island-life
pnpm sim:island-life --days 2 --seed 127486 --map-size 128 --npc-count 50 --json
pnpm sim:island-life --days 2 --record /tmp/island-life.jsonl --sample-every 120 --quiet
pnpm exec tsx scripts/island-life-sim.ts --help
```

Flags: `--days <1..3650>` (default 2; 1200 ticks/day at 20 tps),
`--seed <non-negative safe int>` (default `0x1f1fe`), `--map-size <64..192>`,
`--npc-count <2..200>`, `--record <path>`, `--sample-every <1..1000000>`
(default 120), `--json` (plain JSON only), `--quiet` (suppress readable
summary, still prints final JSON), `--help`. When flags are omitted, env
defaults `SURVIVAL_LIFE_SEED`/`SURVIVAL_LIFE_MAP_SIZE`/`SURVIVAL_LIFE_NPC_COUNT`
apply. Exit codes: `0` completed with at least one survivor, `1` no survivors /
runtime or trace-recording error (no metrics JSON; `Failed to start/finish
trace recording at <path>: ...`), `2` invalid arguments.

Result JSON includes scenario/gameId/worldId, seed/mapSize/npcCount, days,
ticks, elapsedMs/msPerTick, survivors/deaths/deathsByCause, avgNeeds/minNeeds,
goals/actions, actionTotals (eats/drinks/cooks/fish/hunts/crafts/builds/
shelters/gathers/warms/rests/heals/refuels/leisure **plus deposit/withdraw/
eat_from_storage/plant/harvest/build_storehouse/build_workshop**),
actionFailures, `leisures`, **`storage {storehouses, capacity, total, food,
wood, stone, deposits, withdrawals, depositedUnits, withdrawnUnits}`**,
**`cropPlanted`, `cropHarvested`, `cropsPlanted`, `cropsReady`**,
**`tasks { active, created, completed, expired, completedByKind, goals, list }`**
(goal checklists with requirements and active task board; plain JSON copies),
`settlements { count, totalMembers, unaffiliated, byStage, transitions
{founded,merged,advanced,regressed,dissolved}, list }` (each entry with the
full `LifeSettlement` fields incl. `storehouses, storageCapacity, storageFood,
storageWood, storageStone, workshops, crops`), population, animals (counts/
herds {count, bySpecies, list:[{id,species,members,x,y}]} / births/deaths/
predation/hunts/animalHunts/grazes/animalDrinks), ecology
(cells/grassTotal/grassAvg/moistureAvg/fishTotal/grassCells/waterCells),
resources (total/remaining/depleted/byKind/recovered), structures (campfires/
litCampfires/shelters/**storehouses/workshops**), social (talks/speeches/
shares/bondEntries/bondedPairs), events (speech/lifeEvents/lifeEventKinds),
map and entities, and optional `tracePath`. The readable summary prints a
`tasks active=... created=... completed=... expired=... byKind=... goals=...`
line with each settlement's stage/targetStage/maintain/met counts.

Measured default planned-map runs with animal herds (seed `0x1f1fe`,
128×128, 50 islanders; wall time varies by machine/load — this probe run
measured `0.686 / 0.747 / 0.707 / 0.689` ms/tick for 2/5/10/20 days):

| Metric | 2 days | 5 days | 10 days | 20 days |
| --- | --- | --- | --- | --- |
| Ticks | 2400 | 6000 | 12000 | 24000 |
| Survivors / NPC deaths | **50/50**, 0 | **50/50**, 0 | **50/50**, 0 | **50/50**, 0 |
| Settlements | 4 (4 village); 50 members / 0 unaffiliated; 4 / 0 / 8 / 0 / 0 | 4 (3 village, 1 town); 50 / 0; 4 / 0 / 11 / 2 / 0 | 4 (1 camp, 1 village, 2 town); 50 / 0; 4 / 0 / 13 / 4 / 0 | 4 (2 village, 2 town); 48 / 2; 4 / 0 / 16 / 6 / 0 |
| Tasks created / completed / expired / active | 18 / 8 / 0 / 10 | 33 / 13 / 15 / 5 | 49 / 29 / 19 / 1 | 86 / 61 / 23 / 2 |
| Tasks completed by kind | build_storehouse 4, harvest_crops 1, craft_tool 3 | build_storehouse 4, build_workshop 3, harvest_crops 2, craft_tool 4 | build_storehouse 4, build_workshop 3, stockpile_food 8, harvest_crops 9, craft_tool 5 | build_storehouse 4, build_workshop 4, stockpile_food 24, harvest_crops 22, craft_tool 7 |
| Leisure (`actionTotals.leisure` / `leisures` / `leisure` events) | 0 | 16 | 293 | 796 |
| Facilities / storage / crops | 4 storehouses, 0 workshops; storage total 4 (food 0, wood 4, stone 0; deposits 1, withdrawals 0, units 4/0, eat_from_storage 0); live crops 6/ready 3, plant 6, harvest 2 | 4 storehouses, 3 workshops; storage total 13 (food 1, wood 11, stone 1; deposits 16, withdrawals 24, units 37/24, eat_from_storage 0); live crops 13/ready 13, plant 13 / harvest 20 | 4 storehouses, 3 workshops; storage total 16 (food 2, wood 8, stone 6; deposits 74, withdrawals 46, units 124/46, eat_from_storage 62); live crops 13/ready 10, plant 13 / harvest 51 | 4 storehouses, 4 workshops; storage total 13 (food 1, wood 0, stone 12; deposits 164, withdrawals 65, units 244/65, eat_from_storage 166); live crops 14/ready 4, plant 14 / harvest 122 |
| Refuels | 0 | 47 | 143 | 301 |
| Avg needs (hunger/thirst/energy/warmth/social/health) | 71.3 / 82.5 / 72.5 / 93.2 / 86.3 / 99.9 | 72.8 / 81.7 / 77.2 / 93.8 / 87.7 / 99.9 | 74.7 / 85.1 / 79.1 / 93.6 / 85.9 / 99.7 | 77.1 / 85.7 / 79.9 / 91.4 / 87.8 / 99.9 |
| Action totals | eats 446, drinks 209, cooks 70, fish 26, hunts 31, crafts 25, builds 15, shelters 13, gathers 519, warms 23, rests 37, heals 0, refuels 0, leisure 0, deposit 1, withdraw 0, eat_from_storage 0, plant 6, harvest 2, build_storehouse 4, build_workshop 0 | eats 1007, drinks 538, cooks 239, fish 87, hunts 91, crafts 33, builds 15, shelters 16, gathers 848, warms 28, rests 161, heals 0, refuels 47, leisure 16, deposit 16, withdraw 24, eat_from_storage 0, plant 13, harvest 20, build_storehouse 4, build_workshop 3 | eats 1994, drinks 1266, cooks 549, fish 206, hunts 206, crafts 34, builds 15, shelters 16, gathers 1189, warms 80, rests 793, heals 0, refuels 143, leisure 293, deposit 74, withdraw 46, eat_from_storage 62, plant 13, harvest 51, build_storehouse 4, build_workshop 3 | eats 3910, drinks 2701, cooks 1122, fish 441, hunts 405, crafts 38, builds 15, shelters 16, gathers 1935, warms 147, rests 1899, heals 0, refuels 301, leisure 796, deposit 164, withdraw 65, eat_from_storage 166, plant 14, harvest 122, build_storehouse 4, build_workshop 4 |
| Action failures | gather_berries 2, gather_stone 7, socialize 5, hunt 2, fish 1, plant_crop 6, cook 1, eat_raw 1, harvest_crop 2 | gather_berries 2, gather_stone 7, socialize 19, hunt 3, fish 1, plant_crop 6, cook 6, eat_raw 1, harvest_crop 5, withdraw_wood 13, gather_wood 1 | gather_berries 3, gather_stone 7, socialize 37, hunt 4, fish 1, plant_crop 7, cook 18, eat_raw 1, harvest_crop 6, withdraw_wood 14, gather_wood 2, eat_from_storage 17, rest 2 | socialize 87, eat_from_storage 53, cook 49, hunt 31, withdraw_wood 15, plant_crop 12, harvest_crop 7, gather_stone 7, gather_berries 6, fish 4, gather_wood 4, withdraw_stone 4, rest 4, eat_raw 2, eat_berries 1, warm_up 1, warm_up_shelter 1, leisure 1 |
| Animals final (rabbit / boar / wolf) | 109 / 35 / 8 | 105 / 52 / 8 | 84 / 46 / 8 | 102 / 18 / 8 |
| Herd counts (rabbit / boar / wolf) | 7 / 4 / 1 (12 groups) | 7 / 3 / 1 (11 groups) | 5 / 3 / 1 (9 groups) | 4 / 1 / 1 (6 groups) |
| Animal births; deaths (rabbit/boar/wolf) | 86/28/4; 17/17/0 | 128/64/4; 63/36/0 | 228/117/4; 184/95/0 | 451/181/12; 389/187/8 |
| Predation / grazes / animalDrinks / hunts | 3 / 40183 / 311 / 31 | 8 / 100384 / 874 / 91 | 14 / 194356 / 1783 / 206 | 29 / 357277 / 3376 / 405 |
| Ecology | grass 103270.2 (avg 25.21), fish 89991.5, moisture avg 91.88 | grass 103073.3 (avg 25.16), fish 104517.1, moisture avg 95.04 | grass 103467.2 (avg 25.26), fish 110232.9, moisture avg 99.37 | grass 103198.3 (avg 25.19), fish 110804.6, moisture avg 99.91 |
| Resources | remaining 661, 73 depleted; recovered berry_bush 109/tree 191; tree 364/0 depleted, driftwood 92/2, stone 0/48, berry_bush 77/23, iron 48/0, herb 80/0 | remaining 715, 58 depleted; recovered berry_bush 310/tree 330/stone 73; tree 396/0, driftwood 87/3, stone 17/31, berry_bush 87/24, iron 48/0, herb 80/0 | remaining 816, 25 depleted; recovered berry_bush 605/tree 397/stone 157; tree 416/0, driftwood 84/4, stone 96/0, berry_bush 92/21, iron 48/0, herb 80/0 | remaining 803, 31 depleted; recovered berry_bush 1195/tree 556/stone 176; tree 414/0, driftwood 77/8, stone 96/0, berry_bush 88/23, iron 48/0, herb 80/0 |
| Structures | 15 campfires (15 lit), 13 shelters, 4 storehouses, 0 workshops | 15 campfires (9 lit), 16 shelters, 4 storehouses, 3 workshops | 15 campfires (10 lit), 16 shelters, 4 storehouses, 3 workshops | 15 campfires (8 lit), 16 shelters, 4 storehouses, 4 workshops |
| Social / events / entities | 106 talks/speeches, 15 shares, 184 bond entries (92 pairs); 340 life-events; 657 entities | 318 talks/speeches, 33 shares, 510 bond entries (259 tracked pairs); 765 life-events; 683 entities | 711 talks/speeches, 48 shares, 600 bond entries (402 tracked pairs); 1772 life-events; 656 entities | 1471 talks/speeches, 86 shares, 600 bond entries (378 tracked pairs); 3641 life-events; 648 entities |

Trajectory notes: at day 2 all four planned village sites are `village`:
`settlement-1` SE site 20 members (4 fires/4 lit, 4 shelters, 1 storehouse, 4
crops, tools? goal 11/12), `settlement-2` NW 11 members (4/4, 2 shelters, 1
storehouse, goal 8/12), `settlement-3` SW 10 members (2/2, 2 shelters, 1
storehouse, 1 crop, goal 9/12), `settlement-4` NE 9 members (5/5, 5 shelters,
1 storehouse, 1 crop, goal 8/12); transitions 4/0/8/0/0, 50/0 members/
unaffiliated. By day 5: `settlement-1` village 10, `settlement-2` village 8
(no workshop yet), `settlement-3` town 20 (4 crops), `settlement-4` village
12; transitions 4/0/11/2/0. Day 10: `settlement-1` town 18, `settlement-2`
camp 7, `settlement-3` village 10, `settlement-4` town 15; transitions
4/0/13/4/0. By day 20 all four are non-survival with one storehouse, one
workshop and 2–4 crops each: `settlement-1` village 7 (goal 10/12),
`settlement-2` village 5 (goal 9/12), `settlement-3` town 19 (12/12 maintain),
`settlement-4` town 17 (12/12 maintain); 48 members / 2 unaffiliated;
transitions 4/0/16/6/0. Animal herds remain cohesive at day 20: 4 rabbit
warrens, 1 boar sounder and 1 wolf pack (rabbit 102 / boar 18 / wolf 8).
Day-2 life-event kinds: `birth 118`, `predation 3`, `build 19`, `settlement
4`, `stage 8`, `task 26`, `share 15`, `craft 25`, `hunt 31`, `cook 70`,
`shelter 13`, `plant 6`, `harvest 2` (no `death`/`leisure`); day-5 adds
`leisure 16`; day-10 adds `leisure 293`, `death 59` (animal deaths); day-20
has `leisure 796`, `death 150`, `task 170`, `harvest 122`, `plant 14`.

## Clients and observer

- `clients/web/index.html`:
  - Hovering a `villager` with `LifeAgent` shows name/id, hunger/thirst/energy,
    warmth/social/health, translated goal/action, role and entity id, plus
    `阶段：<求生/营地/村落/城镇> · 聚落：<settlementId or 野外>` when the
    settlement fields are present. Goal labels now include
    `build_storehouse` 建造仓库, `build_workshop` 建造工坊, `farm` 农耕,
    `stockpile` 囤货 (plus `leisure` 休闲); action labels include `farming`
    农耕, `storing` 收纳, `relaxing` 放松, `healing` 治疗 (plus existing
    `building`/`gathering`/`eating`/etc.). Hovering `rabbit`/`boar`/`wolf`
    with `LifeCreature` shows species, energy/water, sex, age, `群落` label
    from `LifeCreature.herdId` (rabbit→`野兔群-N`, boar→`野猪群-N`,
    wolf→`狼群-N`) and (existing) health. `HOVER_KINDS` includes villagers, animals and the building/crop
    kinds (`storehouse`, `workshop`, `crop`).
  - Hovering a `storehouse` with `LifeStorage` shows the building title plus
    `库存：total / capacity`, `食物 F · 木头 W · 石头 S`, and itemized stock
    lines (`浆果`/`生鱼`/`生肉`, `烤鱼`/`熟肉`) before `已完成建筑 · 实体 #N`;
    storehouse canvas labels also show `库存 total/capacity` as a sub-label.
    `workshop`/`shelter` hovers show the building kind; `crop` hover/label
    shows `作物（可收获）` vs `作物` with the growth bar/ready glow (existing
    crop rendering reused).
  - Adds `#hud-life-chip` backed by the replicated world-singleton
    `LifeSettlements` (`readLifeSettlements` validates/coerces rows, including
    the facility/storage/crop fields and `hasFacilities` when any new field
    is present). Picks the **highest-stage** settlement (tie: more members,
    more stableTicks, smaller id) for the stage label and totals across all
    settlements. When any settlement row has facility fields it shows
    `阶段：<primary stage> · 岛民 N · 庇护所 N · 仓库 N · 工坊 N · 农田 N · 篝火 N`;
    when `hasFacilities` is false (old payloads) it falls back to the previous
    `阶段：<primary> · 岛民 N · 庇护所 N · 篝火 N`, and without settlements to
    `岛民 N · 庇护所 N · 篝火 N`; prefixes `聚落 N · ` when multiple. Its title
    lists every settlement as `<id>：<stage> · 成员 N · 庇护所 N[/capacity] ·
    篝火 N（点燃 N） [· 工具 N] [· 食物 N] [· 仓库 N（容量 C · 食物 F · 木头 W
    · 石头 S） · 工坊 N · 农田 N]`, adds an aggregate facility line
    `仓库 N（容量 C · 食物 F · 木头 W · 石头 S） · 工坊 N · 农田 N` when
    facilities are present, plus average needs/lit fires/animal totals.
    Shown when content `scenario.id === "island-life"`,
    `LifeAgent`/`LifeCreature` entities are present, or a `LifeSettlements`
    component is present; hidden otherwise.
  - Adds a hidden `#life-task-panel` sidebar panel after `#stats-panel`
    (title `聚落任务`, subtitle `—` or `<N> 进行中 · <M> 目标`) fed by the
    replicated `LifeTasks` world singleton through defensive `readLifeTasks()`
    (coerces task/goal/requirement fields, clamps counts, derives
    `metCount`/`met` when missing, skips malformed entries and returns empty
    when the component is absent). The panel stays hidden while both tasks and
    goals are empty. Goal cards come first (sorted by numeric settlement id):
    title `聚落 N · <stage> → <targetStage>` or `聚落 N · 维持城镇` for
    `maintain`, `metCount/totalCount`, a `目标已达成` badge when all
    requirements are met, otherwise unmet requirement chips
    `label current/target` (all requirements with met ✓ in the tooltip).
    Task cards follow (sorted by settlement then numeric task id): kind label,
    `progress/target`, a `role="progressbar"` bar with
    `aria-label`/`aria-valuenow`/`aria-valuemax`/`aria-valuetext`, settlement
    label, and assignee name resolved from a visible `LifeAgent` (falling back
    to the id, or `待指派`); rebuilds only when a content signature changes.
    Mobile sidebar order now places `#life-task-panel` immediately after
    `#stats-panel` (before inventory); prefers-contrast borders include the
    new cards.
  - Client schema contract is unchanged for the facility fixes: labels/HUD
    already support facilities, storage and farming, and the client does not
    display building costs (content `life.buildings.workshop.cost` updates
    automatically to `{ wood: 6, stone: 3 }` in `buildIslandLifeContentPayload`);
    the task panel adds no commands or controls and no new wire contract.
  - Preserves content `scenario`/`buildings`, renders `speech` events in the
    log with speaker → listener and on-canvas speech bubbles (max 6, ~4.2 s
    TTL) and formats `life-event` kinds/causes/positions in Chinese with
    sensible fallbacks (`task` labels/fallbacks and success/info/event levels
    included, `death` warn / `birth` info levels). Server death
    text is `<name>倒下了`/`<species>倒下了` without an English cause suffix;
    the web client appends the localized `（死因：…）` from `cause`, includes
    missing cause labels (`exhaustion` 力竭, `food` 食物中毒, `boar` 野猪顶伤,
    `injury` 受伤, `oldAge` 自然衰老, `unknown` 原因不明), drops raw id-like
    `byName` values, and prefers event `p.byName` before resolving the `by`
    actor id. Event label chips add `settlement` 聚落, `stage` 阶段, `leisure`
    休闲, `plant` 种植, `harvest` 收获, `task` 任务; the server sends Chinese
    `text` for `founded`/`merged` (including `absorbedId`)/`dissolved`
    settlement events, `advanced`/`regressed` stage events and task
    created/completed/expired events. Client fallbacks cover
    `founded`/`merged` (including `absorbedId`)/`dissolved` (`已解散`) and
    `advanced`/`regressed`; `build` fallbacks use `buildingKind` via
    `kindLabel` (`仓库`/`工坊`/campfire fallback `建筑`), `plant` falls back to
    `<actor> 种下了<item>`, and `harvest` falls back to
    `<actor> 收获了<item> ×<count>` (count >1); server text is always present
    in normal payloads. `leisure` events resolve the actor from
    `p.name`/`entityId` with a `正在休闲放松` fallback. Client enum labels
    cover content `life.goals` (`build_storehouse`, `build_workshop`, `farm`,
    `stockpile`, `leisure`, `task_food`, `task_harvest`, `task_tool`),
    `life.actions` (`farming`, `storing`, `relaxing`, `healing`), plus item
    labels for `berry`/`raw_meat`/`cooked_meat`/`wood`/`stone`. `LIFE_EVENT_KIND_LABELS`
    adds `task` 任务; task event formatting prefers server Chinese `text` and
    falls back for `created`/`completed`/`expired` phases using `title`/
    `taskKind`, `byName` on completed, and a `（progress/target）` amount;
    completed task events use the new `success` log level, created use `info`,
    expired use `event`.
  - In life mode the settlement/town HUD chip is suppressed (`townCounts` is
    not drawn); the existing island-town settlement HUD/rendering remains
    intact when the scenario is not island-life. Storehouse/workshop/crop
    drawing reuses existing island-town/survival renderers.
- **Observer**: no changes needed — `clients/observer/index.html` detects the
  survival trace format from `meta.spaces`, and island-life traces use
  existing survival entity kinds (`villager`, `shelter`, `campfire`,
  `storehouse`, `workshop`, `crop`, `rabbit`, `boar`, `wolf`, resources, etc.)
  plus the unchanged survival schema. The legacy `ecology` sample field stays
  at initial values because the legacy daily ecology is skipped; `LifeEcology`
  (including persisted `stats` counters), `LifeSettlements`/stages/facility
  fields, `LifeStorage` stock, `LifeTasks` tasks/goals, crop-planting/harvest
  state and the new broadcast events
  (`settlement`/`stage`/`leisure`/`plant`/`harvest`/`task`, plus earlier
  `byName`/cause-free death text) are outside the trace schema; no trace
  schema change was made.

## Tests

`tests/survival/island-life.test.ts` — **67 tests** in seven groups
(5 + 2 + 4 + 7 + 13 + 10 + 26):

1. *activation, configuration and components* (5): default survival unchanged
   (game id, 27 components, 64×64 `主岛`, no snapshot hooks); scenario
   activation (`survival-island-life`, **36 components = 27 + 9**, cadences
   incl. `LifeStorage` every 8 ticks and `LifeTasks` every 10 ticks,
   save/restore hooks, view radius 192, explicit factory, `LifeSettlements`
   and `LifeTasks` cadence 10 and content
   `scenario.stages`/goals `build_storehouse`/`build_workshop`/`farm`/
   `stockpile`/`leisure`/`task_food`/`task_harvest`/`task_tool`/actions
   `farming`/`storing`/`relaxing`/`healing` and 4 building defs); custom env
   values, planned `希望岛` map (`SURVIVAL_MAP` is the planned
   `generateIslandLifeMap`, distinct from `generateIslandTownMap`, payload
   includes `biomes["5"] = "path"`), additive content payload/fresh JSON/default
   payload unchanged; planned-island test (deterministic plan/cache, 4 sites,
   regions with counts/centroid/bounds, freshwater/forest/highland/village/
   trail stats, plaza/lot/path invariants, 24 lots with 4 campfire / 10 shelter
   / 1 storehouse / 1 workshop / 8 crop, spawn grass safety, separated
   clearings, path connectivity from center to every site, per-site local
   resource quotas); island-town still works, life env validated even when
   disabled, invalid scenario/life env rejected.
2. *world spawn and local ecology initialization* (2): 50 deterministic
   islanders (`islander-NNN`/`岛民-NNN`/`settler`), distinct safe interior
   tide-safe non-sand tiles distributed across the four planned villages
   (`[18,12,10,10]`), player-free components,
   `Inventory` 8 empty slots, `LifeBonds` empty, `LifeAgent` initial
   `settlementId: null`/`stage: "survival"`, `LifeSettlements`
   `{settlements:[], nextId:1}`, bounded 4096-cell grass/moisture/fish
   invariants against map water tiles, deterministic resource/rabbit/boar/wolf
   counts (wolves exactly `ISLAND_LIFE_WOLF_COUNT`), `LifeCreature` on every
   initial rabbit/boar including islet, fresh-world determinism; animal herd
   test: compact initial warrens/sounders/pack (7/5/1 groups, both sexes,
   spread ≤5.5, same-species spacing >10, `herdId` format), after 600 ticks
   herds still cohesive (≥10 groups, avg radius <6.5, 70% groups <8, centers
   within territory, cap sizes, births inherit existing herd ids, wolf pack
   2..8) and `animals.herds` stats expose bySpecies/list.
3. *GOAP planner* (4): fishing chain when berries absent (rod → fish → cook →
   eat, gathers before craft); aligned +1 `gather_wood`/`gather_stone` effects
   and from-zero shelter/campfire/cook/hunt/fish chains (including
   refuel_fire plans for an unlit/low fire instead of building a new one);
   warmth chain (wood/stone → campfire → warm_up); shelter chain (5× wood +
   stone → build_shelter), precondition/effect/cost validation, empty plan
   when satisfied, graceful `null` on impossibility/expansion bound, and trait
   cost overrides steering away from berries.
4. *simulation behavior* (7): one-day live actions/events (eat/drink/rest/
   warm/cook/fish/hunt/craft/build/shelter/gathers/talks/shares/bonds,
   animalDrinks/animalHunts/grazes, sparse plain-JSON `speech`/
   `life-event` kinds, stable `by` islander ids + `byName`, `byName:"狼"`
   predation, bounded bonds, zero drink/craft/build failures, ecology/animal/
   resource changes); no magic wildlife restock or timer respawn (rabbits/
   boars removed stay 0, no `rabbits-returned`/`boars-returned`/`migration`/
   `disease`/`resource-respawned`, berry recovers via seed neighbor plus
   seed-bank fallback after island-wide depletion, stone does not recover in
   the first day); stone slow scree recovery from rocky substrate and
   island-wide berry-bush recovery after depletion; NPC death at health 0
   removes entity and emits plain-JSON `death` with cause `starvation` and
   text `<name>倒下了`; determinism/snapshot/offline (fresh runs identical,
   exact `gameState`, all mismatch/shape rejections, `WorldHost` save/restore
   roundtrip, two restored worlds match, `LifeEcology.stats` counters survive
   restore/offline, offline freezes agents/creatures/ecology/stats while
   clock/crop/campfire advance with zero events, resumed worlds deterministic,
   end-to-end mismatched-config restore rejection); 50-islander per-tick
   budget (<8 ms/tick); headless sim defaults/exit-relevant metrics
   (`actionTotals.leisure`, `leisures`, `settlements` shape/counts/events)
   and `--record` trace (`meta.gameId: "survival-island-life"`).
5. *regression fixes* (13): exact water-access target validity for every land
   cell and all stop-range arrival points; fractional animal energy/water
   decay persistence and boar drinking via `lifeWaterAccessTarget`;
   dehydration/starvation animal deaths with `<species>倒下了` text plus wolf
   hunting energy gain/`byName:"狼"` predation; exhaustion damage at energy 0
   with cause/text; refueling/relighting an unlit campfire with wood and
   warming; metadata-preserving food sharing (earliest spoil kept, counts
   conserved); observation-only `getIslandLifeStats` with fresh/restored twin
   determinism; progress-based movement stuck detection (`advanceLifeMoveProgress`
   fails after `ISLAND_LIFE_MOVE_STUCK_TICKS` despite jitter); tide-safe A*
   pathfinding around water and off floodable shore with start snapping;
   emergency raw-food eating at critical hunger surviving the shore trap;
   proximity-only campfire relight/refuel for cook and warm (no remote wood
   consumption); 10-day default viability regression (day 5/day 10 starvation
   0, survivors ≥48/≥47 (actual 50), no dehydration deaths,
   animals/births/predation/animalDrinks, refuels/cooks, berry/tree/stone
   recoveries and remaining nodes, zero drink/craft/build failures; also
   asserts 1–4 settlements, stage transitions spaced ≥90 ticks, leisure events
   and `leisure` action totals); 20-day default progression (`progresses all
   default settlements with facilities, crops, tasks and goals by 20 days`:
   50 survivors, 0 deaths, ≥4 settlements with no survival stage, ≥4 workshops,
   ≥4 workshop builds, ≥4 plant actions, harvests and task completions
   (`build_storehouse` ≥1), all settlements with ≥1 storehouse/workshop/crop,
   one goal per settlement whose stage matches and targetStage is the next
   stage or town maintain, settlement-4 non-survival with workshop+crop, a
   town present, plain-JSON stats roundtrip).
6. *stages, settlement aggregation and stage gating* (10): pure threshold
   evaluation (camp/village/town threshold gates incl. `minLitCampfires`,
   stableTicks accumulation and reset, one stage per evaluation, regression
   hysteresis 240 for village, crisis/zero-structure/lit-fire/shelter/member
   loss conditions); stage-gated utility (survival social suppression + safe
   help/share, no homestead shelter bonus, cold/rain-only shelter; camp
   moderated socialize/coverage/no leisure; village/town full social + leisure
   under safety/cooldown/critical-needs conditions; live/own-settlement fire
   coverage targets; 33 GOAP actions / 15 goals and `canLeisure`
   preconditions/effects (new facility/storage/farm/task actions covered by
   group 7); stage-aware dialogue); deterministic clustering/membership/stage advance/
   dissolve (structure fields exact, every cluster creates a settlement,
   sticky membership + unaffiliated survival, settlement/founded and stage
   event payload keys, stage advance after 90 stable ticks, last structure
   removal retains a zero-structure regressing settlement until survival then
   dissolves with a `dissolved` event, new ids monotonic); merge keeping min
   id with bridge fire and merged event (`absorbedId`), plus split retaining
   the old id on the best-overlap cluster and creating a new id for the other
   with members following local structures; village→camp regression after 240
   pressure ticks with `stageSinceTick`; membership stickiness bounded by
   `STAY_RADIUS = 38` and far ghosts dropped; talk recruitment limited to
   bounded non-stealing `lifeSettlementRecruitEligible` checks with actual
   membership deferred to the next cadence; zero-structure/village regression
   through hysteresis emitting `dissolved` and incrementing
   `transitions.dissolved`; corrupt `LifeSettlements`/`LifeAgent`/
   `LifeCreature` snapshot state rejected fail-fast (all fields/ids/nextId/
   agent references/stage consistency; creature species/energy/water bounds/
   sex/age/cooldown/herdId and missing LifeCreature); snapshot restore preserves `LifeSettlements` and agent
   `settlementId`/`stage`, two restored twins evolve identically, offline
   freezes settlements/stages with 0 events.

7. *village facilities, shared storage, farming and settlement tasks* (26):
   pure storage
   helpers (key order, immutable add/remove, capacity/unknown/non-integer
   rejection, best-food priority order, withdraw fresh `spoilAtTick` metadata
   + count conservation, atomic failures on full/insufficient); GOAP plans for
   `eat_from_storage`, `build_storehouse` via 6 withdraw_wood + 2
   withdraw_stone (and gather fallback), `build_workshop` via **6 wood + 3
   stone** (withdraw/gather), `deposit_surplus`, `plant_crop`, `harvest_crop`
   + `eat_berries`; stage-gated utility goals (survival none; camp
   storehouse/stockpile; village/town workshop/farm/stockpile; unsafe needs
   suppress); storehouse built from zero at camp with
   `build`+`buildingKind:"storehouse"` event, empty `LifeStorage` at creation
   (later legitimate surplus deposits are allowed) and telemetry; planned
   village site test builds the workshop and plants crops
   on the site's zoned workshop/crop lots (exact lot coordinates); camp gating
   rejects workshop/crops, village builds workshop +
   plants a crop from zero with `build`/`plant` events, growth to maturity and
   metrics; eat-from-storage best-food consumption/nutrition/conservation;
   withdraw wood/stone building a campfire with exact conservation; stockpile
   surplus above reserves/capacity boundary + no deposit event; harvest mature
   crop +2 berries, reset `{growth:0,ready:false}` keeping entity, eat
   afterwards and `harvest` event count 2; facility thresholds/regression
   (village needs storehouse; town needs storehouse and workshop; 240/300
   hysteresis; saved-metrics roundtrip); clustering storehouse/workshop
   anchors with storage food included in `foodUnits` and crops counted only
   when owned within radius 20 (exact settlement fields); corrupt `LifeStorage`
   (capacity/stock keys/counts/total<=capacity) and settlement facility fields
   rejected fail-fast + snapshot restore/offline freeze of `LifeStorage`/
   facility fields while base `Crop` growth advances offline; **restores a
   facility-only settlement without rekeying or dissolving** (storehouse+
   workshop only, center fallback skips only when all four structure counts
   are 0; pre-cadence reconciliation and post-cadence settlement keep id and
   counts/storage); **restores a pending merge snapshot** (two persisted camps
   plus a bridge fire saved before cadence: pre-cadence reconciliation keeps
   both ids with partitioned structures, next cadence merges into the min id
   with `absorbedId` and members 4, no `dissolved` event); **rejects invalid
   storehouse LifeStorage and reconciles
   stale settlement storage on restore** (capacity 0, missing LifeStorage on
   storehouse, LifeStorage on villager rejected; internally valid but stale
   storage/workshop/crop/foodUnits aggregates recomputed from actual entities);
   **isolates nearby settlement metrics, crops and planted plot ownership**
   (18-unit settlements: own-only storage/workshop/crop metrics, B's ready crop
   excluded, A's new plots strictly nearer A center and ≤20);
   **keeps neighbor crops, workshops and storehouses isolated across 18-unit
   settlements** (A cannot harvest B's ready crop, B's workshop does not halve
   A's 30-tick crafting, A's storage ignores B's storehouse); **resolves shared
   storage only among own settlement storehouses before and after restore**
   (multiple own storehouses nearest eligible, neighbor ignored, restored
   pre-cadence owner with no own storehouse cannot use B's). The final 8 tests
   cover settlement tasks and stage long-term goals: pure `LifeSettlementGoal`
   derivation/threshold requirements (survival→camp 4, camp→village 11,
   village→town/town maintain 12, `metCount`/`stableTicks` semantics, target
   helper values and capacity scaling); task GOAP plans
   (`gather_task_berries → deposit_task_food`, `harvest_task_crop`,
   `craft_spear` for `task_tool`) and guided utility only when
   `guidedGoal`/`guidedScore` are provided (max with existing score); task
   publication/assignment/completion/event/cooldown/goal update for
   `build_storehouse`; guided food gathering + `deposit_task_food` completion
   for `stockpile_food`; guided mature-crop harvest completion for
   `harvest_crops`; guided spear craft completion for `craft_tool`; corrupt
   `LifeTasks` validation (missing component, bad ids/duplicates/kind/range/
   ticks/nextId/assignee type, duplicate active kind or assignee, duplicate
   requirement keys, goals missing settlements/stage or targetStage/maintain
   mismatch, other goals/requirements corrupt, metCount mismatch);
   and `LifeTasks` snapshot persistence plus offline freeze of tasks/goals
   with zero events.

Current totals (verified `vitest list`): `tests/survival/island-life.test.ts`
**67 tests** in seven groups pass (`npx vitest run
tests/survival/island-life.test.ts`); `tests/survival/island-town.test.ts`
**12 tests** pass; survival suite **24 files / 327 tests**; full suite **103
files / 1093 tests** (`vitest list`; final full parallel run passed
1093/1093). See
[`docs/survival-validation.md`](survival-validation.md) for the base game and
[`docs/island-town.md`](island-town.md) for the prior 300-NPC construction lab.
