# Survival Island-Life scenario (living-island vertical slice)

The **island-life** scenario is an opt-in expansion of the Survival Island
validation game (`games/survival/`). It populates the deterministic 128×128
`希望岛` island with ~50 autonomous islanders driven by needs, utility goal
selection and a bounded GOAP planner, a local 64×64 ecology layer with slow
regrowth and no magic restocks, a rabbit/boar/wolf food web, social
interactions (deterministic Chinese dialogue, bounded bonds, food sharing), and
emergent settlements that grow from `survival` → `camp` → `village` → `town`
and gate social/leisure/build behavior by stage.

With all scenario environment variables unset, the original Survival Island
game (`survival-island`, 64×64 `主岛`, 32×32 `副岛`) is completely unchanged.
`SURVIVAL_SCENARIO=island-town` keeps the prior **300-NPC fixed-script
construction lab** described in [`docs/island-town.md`](island-town.md); the two
scenarios are mutually exclusive module-load choices and share the named map
generator and `Villager` component.

Implementation is code-first TypeScript:

- `games/survival/scenario-config.ts` — module-load scenario env parsing/validation.
- `games/survival/map.ts` — `generateIslandLifeMap(seed, size)` (delegates to
  `generateIslandTownMap`), `希望岛` payload name.
- `games/survival/island-life.ts` — components, content payload additions,
  spawn planning, ecology/animal/NPC/settlement systems, stage evaluation and
  gating, social helpers, snapshot/offline hooks, diagnostics
  (`getIslandLifeStats`).
- `games/survival/life-goap.ts` — pure GOAP action definitions, symbolic
  state/conditions/effects and bounded Dijkstra planner.
- `games/survival/index.ts` — `createIslandLifeGame()` (game id
  `survival-island-life`), `survivalGame` selection, view radius.
- `scripts/island-life-sim.ts` — headless lab (`pnpm sim:island-life`).
- `clients/web/index.html` — life/settlement HUD chip, entity inspector,
  speech and Chinese life-event log.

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
    singleton, cadence 10) plus replicated `LifeAgent`/`LifeCreature`/
    `LifeShelter` entities and infer needs/animal HUD from those entities
    rather than receiving the ecology grid.
- **Restore continuation caveat.** Transient planner/action/reservation state
  (current plan, targets, progress, nav path/waypoints and stuck counters,
  failure penalties, pair-talk cooldowns, animal wander/repro timers, and
  settlement regression pressure `settlementRegressTicks` / structure-overlap
  cache) lives in a `WeakMap<World, LifeRuntime>` and is rebuilt from the world
  after snapshot restore or offline advance. Persisted state is deterministic,
  two restores of the same snapshot evolve identically, and fresh runs are
  deterministic; continuation may still differ slightly from an uninterrupted
  run (e.g. a restored settlement restarts its 180/240/300-tick regression
  hysteresis window). `LifeSettlements`, `LifeAgent.settlementId/stage` and
  `LifeEcology.stats` are persisted and survive restore/offline;
  `getIslandLifeStats` is read-only (never creates a runtime) and falls back to
  the persisted counters. Unused runtime knowledge fields (`fireX`/`shelterX`)
  were removed.
- **Twenty-day stability is not immortality.** Needs decay continuously; the
  default 2-day run has enough time/resources for everyone to cope. Navigation
  now uses cached tide-safe tile A* pathfinding, progress-based stuck detection
  and an emergency food override below hunger 30: the earlier 10/20-day
  starvation deaths (47/50 survivors with 3 starvation deaths in previous
  probes) were movement-trap deaths that no longer occur. Measured 2-, 5-, 10-
  and 20-day default probes all end with **50/50 survivors and 0 NPC deaths**
  (0 dehydration/starvation deaths through 20 days). Stage transitions are
  expected under the tuned thresholds (founded / merged / advanced / regressed /
  dissolved): 2d `3/0/5/0/0`, 5d `3/0/8/2/0`, 10d `3/0/11/5/0`, 20d
  `4/0/16/9/0` — no settlement dissolves in the default probes. Membership is
  spatially bounded:
  day 2/20 have 0 unaffiliated, day 5 has 1 (nearest settlement 34.62 units),
  and day 10 has 7 unaffiliated islanders at 41.65–56.4 units from any
  settlement. By day 20 one settlement is at `survival` stage with 0 spatial
  members while retaining 4 campfires and 3 shelters by design (dissolution
  requires survival **and** zero structures). Rabbits/boars are density/food-
  limited rather than hard-pinned at their safety caps (103–107 rabbits and
  42–53 boars over 2–20 days; wolves reach the cap 8 by day 5), and resources
  recover locally (seed-bank plants, stone scree saturating at ~96 by day 10).
  The slice still has balance limits: the 20-day run shows action failures
  (socialize 50, cook 43, fish 26, hunt 12, gather_berries 7, gather_wood 5,
  gather_stone 3, warm_up 3, rest 2, eat_berries 2, warm_up_shelter 2, leisure
  1, eat_raw 1; drink/craft/build 0) and raw food/spoilage remains risky.
  Longer runs are not guaranteed to preserve the population.
- **Raw food and spoilage risk.** `eat_raw` is a high-cost fallback (cost 20;
  raw meat −5 health, raw fish −3); cooking is strongly preferred. Perishables
  can spoil into `rotten`; NPCs discard rotten stacks on think/when making
  inventory room, and the cook handler aborts a long walk if carried raw food
  would spoil before arrival.
- **Not the island-town town.** There is no settlement construction schedule,
  no storehouse/workshop, no `Settlement`/`ConstructionSite` components and no
  fixed town script. Islanders build only campfires and shelters when their
  utility/GOAP plans call for them, and settlements are emergent clusters of
  those two structures. Stage thresholds are **slice tuning for the current low
  population and simple structures** (the default probe reaches `town` by day 5
  with 1 `town` + 1 `village` + 1 `camp`; day 20 has 1 `town` + 2 `village` + 1
  `survival` settlement that retains structures but has 0 members); they are
  not a full town economy/government/content system. Future stages, buildings
  and life content are still to unlock. Stage/settlement simulation is
  main-island only (islet entities are untouched).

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
  = `34` components (7 scenario components; default `ALL_COMPONENTS` remains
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
returns `generateIslandTownMap(seed, size)` — the same deterministic two-lobed
coastline, sand ring, central clearing and grass/forest/rock interior with a
water border, named `希望岛` in the map payload and `SPACE_NAMES.default`.

- Default: `128×128`, seed `0x1f1fe`, area factor `4`. Main-island resources
  scale with area: tree `140`, stone `48`, driftwood `48`, berry_bush `60`,
  iron_rock `24`, herb `40` (360 main-island nodes); the islet adds 47 nodes
  (407 total). `SURVIVAL_LIFE_SEED`/`SURVIVAL_LIFE_MAP_SIZE` control the main
  island; **`SURVIVAL_MAP_SEED` is ignored** in this scenario, while
  `SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED` still control the islet and
  portal scale/seed and are persisted/validated.
- `generateMap(seed)` dispatches to `generateIslandLifeMap` when the scenario
  is enabled; `SURVIVAL_MAP` equals it, and portals, player spawn, trader and
  base wildlife planners run on the new island unchanged.
- Islanders spawn deterministically on distinct safe interior land tiles
  (grass/forest/rock; water, sand and tide-floodable or unsafe tiles excluded,
  seeded shuffle, no fixed town center) while avoiding portals, trader and
  player spawn; sand is used only as a fallback if interior candidates are
  exhausted, and the spawn planner throws if there are too few safe tiles.
  Initial needs are seeded in ranges: hunger/thirst `65..85`, energy `70..95`,
  warmth `75..95`, social `55..90`, health `100`.

## Components and entity kinds

Scenario-only components (defined in `games/survival/island-life.ts`, exported
as `ISLAND_LIFE_COMPONENTS`, never appended to `ALL_COMPONENTS`):

| Component | Shape | Attached to | replicated / persist / cadence |
| --- | --- | --- | --- |
| `Villager` (reused) | `{ id: string; name: string; role: "settler" }` | kind `villager` with transform | `true` / `true` / every 4 ticks |
| `LifeAgent` | `{ id, name, hunger, thirst, energy, warmth, social, health, goal, action, settlementId: string \| null, stage: LifeStage }` (0..100 satiety-style needs; goal/action codes; persisted settlement membership and stage; `"survival"`/`null` when unaffiliated) | kind `villager` with transform | `true` / `true` / every 4 ticks |
| `LifeCreature` | `{ species: "rabbit" \| "boar" \| "wolf", energy, water, sex: "m" \| "f", ageTicks, cooldownUntilTick }` (energy/water persisted to 3 decimals) | existing `rabbit`/`boar`/`wolf` with `Health` + transform | `true` / `true` / every 4 ticks |
| `LifeShelter` | `{ ownerId: string; capacity: 6 }` | kind `shelter` with transform | `true` / `true` / every 8 ticks |
| `LifeBonds` | `{ bonds: Array<{ id, familiarity, trust, talks }> }` (≤12, strongest familiarity first) | kind `villager` | `false` / `true` |
| `LifeEcology` | `{ width: 64; height: 64; grass: number[]; moisture: number[]; fish: number[]; stats?: LifeStatsCounters }` (row-major 4096 cells each; persisted cumulative counters) | global `world` singleton | `false` / `true` |
| `LifeSettlements` | `{ settlements: LifeSettlement[]; nextId: number }` where `LifeSettlement = { id, x, y, stage, members, campfires, litCampfires, shelters, shelterCapacity, tools, foodUnits, stableTicks, foundedTick, stageSinceTick }` (see Life stages and settlements) | global `world` singleton | `true` / `true` / every 10 ticks |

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
- `rabbit`/`boar`/`wolf` — existing kinds with `Health` (`ENEMY_DEFS: rabbit 10,
  boar 40, wolf 30`) + `LifeCreature`. Initial area-scaled main-island rabbits
  and boars plus **4 founder wolves** (`ISLAND_LIFE_WOLF_COUNT`, deterministic
  `planWolfSpawns` on forest tiles far from player spawn, fewer only if the map
  lacks candidate tiles; founder sexes alternate to guarantee a 2m/2f breeding
  pair); initial rabbits/boars are 40/24 on the default 128×128 main island
  plus 4/2 on the islet (scaled by area; at 64×64 the main island has 10/6),
  all carrying `LifeCreature` (islet creatures are static — see caveats).
- Feasible goals/actions codes: content `life.goals` is `drink`, `eat`, `warm`,
  `rest`, `socialize`, `shelter`, `heal`, `leisure`, `idle`; content
  `life.actions` is `idle`, `moving`, `gathering`, `crafting`, `fishing`,
  `hunting`, `cooking`, `building`, `eating`, `drinking`, `resting`,
  `warming`, `talking`, `healing`, `relaxing` (`relaxing` is the live
  `LifeAgent.action` during the `leisure` goal/GOAP action).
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
- Default 2-day measurements: grass total `99517.9` (1891 grass cells, avg
  `24.3`), moisture avg `91.39`, fish total `88977.1` (2205 water cells);
  resources 360 main-island nodes with 89 depleted (647 remaining) and recovery
  counters `berry_bush: 89`, `tree: 105`; remaining tree 333 (14 depleted),
  driftwood 69 (13), stone 0 (48), berry_bush 117 (14), iron_rock 48, herb 80;
  fish is drawn down by NPC fishing and slowly regrown. Default 20-day: grass
  `99551.1` (avg `24.3`), moisture avg `99.91`, fish `109430.3`, resources
  remaining 784 / 44 depleted, recovered `berry_bush: 1076`, `tree: 474`,
  `stone: 127`; remaining tree 418 / driftwood 46 / stone 96 / berry_bush 96 /
  iron_rock 48 / herb 80 (driftwood 24 depleted, berry_bush 20 depleted, others
  0).

## Animal food web (rabbits / boars / wolves)

`lifeAnimalSystem` replaces the legacy `enemiesSystem` for `LifeCreature`
entities in the `default` space. Each tick needs decay
(`energy`: rabbit `0.65/s`, boar `0.55`, wolf `0.45`; `water`: `0.95/0.85/0.8`),
`ageTicks += 1`, and death checks: old age (`rabbit 9000`, `boar 12000`,
`wolf 16000` ticks), starvation/dehydration (at energy/water 0, health drains
`1.0`/`1.5` per second; cause `dehydration` if water ≤0 else `starvation`), or
injury (`Health.current <= 0`, e.g. from player attacks). Energy/water are
persisted with 3-decimal precision (`clampStat`), so slow fractional decay
accumulates and drinking/predation work. Natural/injury deaths destroy the
entity (no corpse), update counters and emit a `life-event` death with text
`<species>倒下了` (`野兔倒下了`/`野猪倒下了`/`狼倒下了`); kills by NPC hunts or
wolf predation emit `hunt`/`predation` instead of `death`.

AI updates every other tick (`(tick + eid) % 2 === 0`, doubled dt) with
collision/tide-safe steering:

- **Wolves**: if water <20 they abandon prey targets to seek water; otherwise
  when energy <68 and no target they hunt the nearest rabbit/boar within 24
  tiles; chase at `3.9`, attack at ≤1.7 for `8` damage every 15 ticks, gaining
  `+35` energy on a kill (emits `predation` with `by` = wolf entity id and
  `byName: "狼"`). When not hunting they drink via the shared water-access
  target if water <55 (water resets to 100, counts `animalDrinks`) or wander
  around their home radius.
- **Rabbits/boars**: a rabbit flees the nearest wolf within 6 tiles or a
  hunting NPC (`LifeAgent.action === "hunting"`) within 5.5 tiles; otherwise
  when water <55 it moves to the shared water-access target (stop range
  `0.45`, `isNearWaterAtTick` radius 2.2) and drinks to 100 (counts
  `animalDrinks`); when energy <92 and local grass >0.4 it grazes (consumes
  grass at `0.45/s` doubled dt, gaining `7` energy per grass unit, counts
  `animalGrazes`); otherwise it wanders around home. Boars do not flee (they
  can be hunted by NPCs and fight back there).
- **Reproduction**: checked every `60..169` ticks (`nextReproTick` staggered),
  mature (`rabbit 220`, `boar 380`, `wolf 650` ticks), energy ≥60, water ≥42,
  `cooldownUntilTick` reached, species under safety cap (`rabbit 110`,
  `boar 55`, `wolf 8`), enough local food (rabbit/boar: local cell grass ≥15;
  wolf: prey within 28 tiles), an opposite-sex mature mate within `11/12/14`
  tiles (energy ≥55, water ≥40, cooldown ready), and a walkable, tide-safe
  birth spot within 1.4 or 2.2 tiles (12 deterministic attempts). Above 60% of
  the species cap, rabbit/boar births are density/food-limited: local grass
  must exceed `15 + (density - 0.6) * 180` (toward ~87 near the cap) and a
  deterministic fertility roll must pass with probability
  `clamp((1 - density) * 2.5, 0.08, 1)`; the caps remain safety rails rather
  than hard population pins. Births spawn a `LifeCreature` child with
  parent-averaged energy (`*0.6 + roll*15`, clamped 35..90) / water
  (`*0.7 + roll*20`, clamped 40..100), set both parents' and child's cooldown
  (`360/620/1100` ticks), emit a `birth` event and count it. No magical
  spawns/restocks exist; populations can grow, starve, be hunted or go extinct
  locally.
- Default 2-day outcome: final counts rabbit 104 / boar 42 / wolf 6; births
  `96/34/2`, deaths `32/16/0`, predation `10`, grazes `40585`, animalDrinks
  `293`; 38 islander hunts. 5-day: counts 107/49/8, births 150/89/4, deaths
  83/64/0, predation 28, grazes 104392, animalDrinks 870, 119 hunts. 10-day:
  counts 103/53/8, births 277/147/4, deaths 214/118/0, predation 58, grazes
  208365, animalDrinks 1819, 236 hunts. 20-day: counts 103/52/8 (rabbits/boars
  food-limited below caps, wolves at cap 8), births `499/306/12`, deaths
  `436/278/8`, predation `123`, grazes `417846`, animalDrinks `3709`, 475
  islander hunts.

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
| `heal` | health <55: `(100-health)*0.7 + 22`, `+8` if carrying herb. |
| `leisure` | **village/town only**: `leisureReady` (cooldown elapsed), settlement `criticalNeeds === 0`, hunger ≥55, thirst ≥55, warmth ≥50, health ≥60, energy ≥30: `8 + sociability*7`. `camp`/`survival` never score leisure. |

Ties break by `GOAL_ORDER` (`drink, eat, warm, rest, socialize, shelter, heal,
leisure, idle`). An active plan is kept until its goal changes; a new
higher-scoring goal must beat the current goal's score by >8 to interrupt
(hysteresis), and non-`drink`/`eat` plans (rest/warm/socialize/shelter/heal/
leisure) are interrupted immediately when thirst <12 or hunger <10. Idle
islanders wander slowly (`1.4` speed) within 1.5–4.5 tiles every 150–330 ticks.
Successful actions clear their failure penalty; failed actions increment
`stats.actionFailures[actionId]`, release reservations, add a +100 cost penalty
for that action for 320 ticks, clear the plan, and reschedule thinking in 3–7
ticks.

### Bounded GOAP planner (`life-goap.ts`)

The planner is pure and deterministic: a **bounded Dijkstra search**
(`maxExpanded` default 4000, runtime uses `3000`; `maxCost` runtime `250`) over
a compact symbolic state of booleans and capped integers (`wood` 0..5, `stone`
0..3, plus availability/possession flags). It computes a backward-relevance
closure of actions reaching the goal, compiles conditions/effects into arrays,
packs symbolic states into mixed-radix integer keys (with a safe fallback),
and supports per-action `costOverrides` (trait preference and failure
penalties). It returns `null` gracefully when no plan fits the bounds; an
already-satisfied goal returns an empty plan.

Goals: `drink:{hydrated}`, `eat:{fed}`, `warm:{warm}`, `rest:{rested}`,
`socialize:{socialized}`, `shelter:{shelterBuilt}`, `heal:{healed}`,
`leisure:{relaxed}`.

Twenty-two actions (preconditions → effects, base cost):

- `drink` (1): `hydrated:false` → `hydrated:true`.
- `gather_berries` (2): `berriesAvailable, !hasBerry, !hasFood` →
  `hasBerry, hasFood`.
- `gather_wood` (2): `woodAvailable, wood≤4` → `wood +=1` (0..5) — matches the
  handler's 1 wood per gather so from-zero build/craft chains succeed on the
  first attempt.
- `gather_stone` (2): `stoneAvailable, stone≤2` → `stone +=1` (0..3).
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
- `refuel_fire` (1): `wood≥1, fireNearby, !fireLit` → `wood-1, fireLit`.
- `build_campfire` (2): `wood≥3, stone≥2, !fireLit` → `wood-3, stone-2,
  fireLit`.
- `build_shelter` (2): `wood≥5, stone≥1, !shelterBuilt` → `wood-5, stone-1,
  shelterBuilt`.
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
build_shelter`), healing (`gather_herb → heal`), plus `drink`, `rest`,
`socialize`, stage-gated `leisure` (`relaxed`), and `eat_raw` when cooking is
infeasible. Tests apply every action's symbolic effects to verify each
from-zero chain reaches its goal.

The runtime projects the real world into planner state at think time: capped
`wood`/`stone` from inventory; availability from any remaining resource node
of the relevant kind, any living rabbit/boar, any water cell with fish ≥8;
`fireLit` = own-settlement lit campfire within 60 (falling back to nearest lit
campfire) whose `fuelTicks > ISLAND_LIFE_FIRE_LOW_FUEL_TICKS` (600);
`fireNearby` = own-settlement campfire within 60 first, then any campfire
within 60 (including unlit or low-fuel, so `refuel_fire` is preferred over
building a new fire when wood is available); `shelterBuilt`: for `survival`, a
shelter within 35, and for `camp`+, the settlement has enough shelter capacity
(`!shelterNeeded`). When `camp`+ needs campfire coverage: a total-campfire
deficit (`campfires < lifeSettlementCampfireTarget(stage)`) makes the `warm`
plan force `fireNearby=false` to build/refuel, while a lit-only deficit
(`litCampfires < lifeSettlementLitCampfireTarget(stage)`) keeps
`fireNearby=true, fireLit=false` so the planner prefers `refuel_fire` over a
new empty fire. `canLeisure` is true only for `village`/`town`, `relaxed`
starts false. Satisfied thresholds: thirst ≥85, hunger ≥80, warmth ≥85, energy
≥88, social ≥82, health ≥70. Trait cost overrides bias food choice: `berries`
makes berries cheap and fish/meat chains expensive; `fish` reduces
`fish`/`craft_fishing_rod`/`cook`; `meat` reduces
`hunt`/`craft_spear`/`cook`; `any` reduces fish and hunt moderately.
Planner results containing an action under an active failure penalty are
rejected so the planner tries the next-scoring goal. With resources available,
raw food plus a nearby unlit/low fire plans refuel/relight → cook → eat; with
no fire it plans a campfire (and cooking) instead of paying 20 for `eat_raw`.

### Action execution

The runtime executes one action per tick, keeping the current plan across
think cycles until the goal changes, plan completes, or an action fails.
Transient reservations (in-memory only) prevent collisions between NPCs:
resource-node reservations, prey reservations, talking-partner reservations,
build-site tile reservations, and pair-talk cooldowns; when every matching
resource node is reserved, gathering falls back to the nearest reserved node
rather than failing immediately. Actions:

| Action(s) | Requirements / duration | Effect |
| --- | --- | --- |
| `drink` | shared `lifeWaterAccessTarget`/`waterAccessTarget` shore tile within 1.5 of static water; move stop range 0.45; within `isNearWaterAtTick` 2.2; 15 ticks (`drinking`) | thirst = 100; fails on stuck/unreachable target. |
| `gather_berries` / `gather_wood` / `gather_stone` / `gather_herb` | node with remaining >0; within 1.7; 14 / 20 / 22 / 14 ticks (`gathering`) | berry_bush yields 2 `berry`, others 1 (`wood` agrees trees/driftwood, `stone`, `herb`); decrements node; consumes grass 0.2 (tree) / 0.4 (berry/herb); releases node; discards rotten stacks to make room if needed. |
| `craft_spear` / `craft_fishing_rod` | 30 ticks (`crafting`); inputs `wood 2 + stone 1` / `wood 3 + stone 1` | creates `spear` / `fishing_rod`; emits `craft` (with `byName`); cleans rotten stacks if the output slot needs room. |
| `fish` | needs `fishing_rod`; shared shore target + stop range 0.45; within 2.5 of water; 40 ticks (`fishing`) | picks nearest water cell within 3 cells with fish ≥8, consumes 10 fish, adds `raw_fish` (discarding rotten stacks if full); fails if stock ran out. |
| `hunt` | needs `spear`; reserves rabbit/boar; chase at 4.2; attacks every 12 ticks for 8 damage (`hunting`) | kill destroys prey, adds `raw_meat` ×2 (rabbit) / ×3 (boar), emits `hunt` (with `byName`); attacking a boar has a 30% chance per attack tick to deal 2 damage back (can kill the islander, cause `boar`); prefers rabbits when health <45; never targets wolves. |
| `cook` | raw fish/meat; lit campfire within 60, within 2.4; 25 ticks (`cooking`) | requires fuel ≥30 ticks else relights/refuels the fire with 1 carried wood only after arriving within 2.4 (no remote wood use); aborts before a long walk if carried raw food would spoil during travel + cook + 10 ticks; consumes 1 `raw_fish` (preferred) or `raw_meat` → `cooked_fish` / `cooked_meat`; discards rotten stacks if full; emits `cook` (with `byName`). |
| `eat` / `eat_berries` / `eat_raw` | 8 ticks (`eating`) | consumes best carried food in priority `cooked_meat, cooked_fish, raw_meat, raw_fish, berry` and applies `ITEMS` effects (raw meat −5 health, raw fish −3, cooked meat +40 hunger/+10 health, cooked fish +35/+8, berry +12 hunger/+4 thirst); health ≤0 kills with cause `food`. |
| `refuel_fire` | needs `wood`; prefers own-settlement unlit/low-fuel (`fuelTicks <= 600`) campfire within 60 (falls back to the nearest own-settlement fire in range, then any fire in range; if a lit fire with fuel >600 is the only option, falls back to the nearest fire); move within 2.2 (stop 2.0); 10 ticks (`building`) | consumes 1 wood, adds `WOOD_FUEL_TICKS = 600` fuel capped at `maxFuelTicks`, sets `lit = true`, increments `refuels` (same semantics as player refuel; no life-event). |
| `build_campfire` / `build_shelter` | site chosen within ±6 tiles: non-water, non-floodable, tide-safe, ≥0.6 from self, no entity within 1.5, unreserved. `survival` searches around the builder; `camp`/`village`/`town` members search a deterministic free ring around their settlement center (`r` 2.6..5.5, using `Math.max(BUILD_RING_MIN=2.6, LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS=2.5)` as the inner clear radius, tiles sorted by distance then y/x). Move within 1.2; work 40 / 60 ticks (`building`); consume at completion `wood 3 + stone 2` / `wood 5 + stone 1` | creates lit `campfire` (`fuelTicks = 2400`) or `shelter` with `LifeShelter { ownerId, capacity: 6 }`; emits `build` / `shelter` (with `byName`). |
| `warm_up` / `warm_up_shelter` | `warm_up`: lit fire within 60 (else shelter within 60), targeting an unlit/low fire only when carrying wood; `warm_up_shelter`: shelter within 60, else fire within 30 (same carrying-wood condition); within 2.0; 16 ticks (`warming`) | after arriving within 2.0, relights/refuels an out/low fire with 1 carried wood if needed; warmth = 100 (passive recovery also works near lit fire/shelter). |
| `rest` | shelter within 30 with capacity (owner always allowed), else lit fire within 25, else rest in place; up to 600 ticks or until energy ≥88 (`resting`) | recovers `6.5/s` + `2.0/s` bonus at a shelter or lit fire. |
| `socialize` | partner within 50 and reservations; move within 2.6; 12 ticks (`talking`) | calls `resolveTalk` (bonds, social, share, speech event). |
| `heal` | needs `herb`; 12 ticks (`healing`) | consumes 1 herb, +25 health. |
| `leisure` | `village`/`town` only; prefers own-settlement lit campfire within 60, else own-settlement shelter within 60 (only if no own-structure map exists yet, e.g. freshly restored before the next cadence, falls back to nearest lit fire/shelter within `LIFE_SETTLEMENT_STAY_RADIUS = 38`); move within 2.2 (stop 2.1); 30 ticks (`ISLAND_LIFE_LEISURE_TICKS = 30`, `relaxing`) | restores social `+30` and energy `+10`; sets next leisure at `420 + hash%240` ticks (`ISLAND_LIFE_LEISURE_COOLDOWN_TICKS = 420` plus deterministic 0..239 jitter); emits a sparse `leisure` event (text at fire `…在篝火边歇息，和邻里闲谈`, at shelter `…在棚子边歇息，和邻里闲谈`); fails if target fire goes out or no fire/shelter exists. |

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
  `gather_berries`→`eat`, `fish`→`eat` (rod + fish stock), and `hunt`→`eat`
  (spear + prey), skipping actions with an active failure penalty (falling
  back to penalized candidates only if all are penalized). This fixed the
  shore/movement-trap starvation deaths.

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
script: there is no construction schedule, storehouse/workshop, or
`Settlement`/`ConstructionSite` component — settlements are clusters of
existing campfires/shelters plus the islanders assigned to them, and stages
gate behavior.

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
  shelterCapacity, tools, foodUnits, stableTicks, foundedTick,
  stageSinceTick }` (plain JSON, ids `settlement-1`, `settlement-2`, … from
  `nextId`, sorted by numeric id). It is the seventh scenario component
  (`ISLAND_LIFE_COMPONENTS` is 7 entries; total scenario components 34).

### Aggregation (`lifeSettlementSystem`, every 30 ticks)

`lifeSettlementSystem` runs every `LIFE_SETTLEMENT_STEP_TICKS = 30` ticks,
after ecology/animals and before agents. It is deterministic (sorted entity
ids/distances/ids, no RNG) and updates both `LifeSettlements` and every living
islander's `settlementId`/`stage`:

1. **Cluster structures.** Collect campfires and shelters in the `default`
   space (sorted by entity id). Union structures within
   `LIFE_SETTLEMENT_LINK_RADIUS = 12` tiles, then repeatedly merge clusters
   whose centroids are within `LIFE_SETTLEMENT_MERGE_RADIUS = 15`. Each
   cluster has center `(round2(avg x), round2(avg y))`, sorted structures and
   `minEid`.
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
   members. Prior settlements whose structures all vanished are retained as
   **zero-structure regressing candidates** at their old center until
   regression hysteresis lowers them to `survival`; they are not mapped across
   the map. Dissolution happens only when a settlement reaches `survival`
   **and** has zero structures (see step 5 / Events).
3. **Assign living islanders.** Only living `default`-space NPCs participate.
   A member first maps to the surviving candidate of its old settlement
   (including the kept candidate on merge or split). Assignment is: nearest
   candidate center within `LIFE_SETTLEMENT_JOIN_RADIUS = 26` (ties prefer the
   existing candidate, then settlement id order); otherwise an existing member
   keeps membership only when its settlement is still within
   `LIFE_SETTLEMENT_STAY_RADIUS = 38` and no other candidate is strictly
   closer (`existingDist <= STAY_RADIUS`, no other dist < existingDist);
   otherwise it becomes unaffiliated (`settlementId = null`,
   `stage = "survival"`). This bounded stickiness intentionally leaves a small
   number of far-roaming islanders unaffiliated (default day 10: 7
   unaffiliated at 41.65–56.4 units from the nearest settlement; day 5: 1 at
   34.62 units; day 2/20: 0).
   A talk can also recruit an unaffiliated/survival listener within 26 tiles
   into a camp+ settlement of ≥3 members using non-mutating
   `lifeSettlementRecruitEligible` (see Social interactions); actual membership
   is resolved on the next 30-tick aggregation cadence.
4. **Metrics.** From the candidate's structures and living members:
   - `campfires`/`litCampfires` from campfire kind + `Campfire.lit`;
     `shelters`/`shelterCapacity` from shelter kind + `LifeShelter.capacity`
     (default 6); `structures = campfires + shelters`.
   - `tools` = carried `spear`, `fishing_rod`, `axe`, `pickaxe`, `iron_axe`,
     `iron_spear`; `foodUnits` = carried `berry`, `raw_meat`, `raw_fish`,
     `cooked_meat`, `cooked_fish`.
   - `avgHunger`/`avgThirst`/`avgWarmth`/`avgHealth` = member averages rounded
     to 0.1; `criticalNeeds` = members with hunger<20, thirst<20, warmth<20 or
     health<35; `members` = counted living members;
     `foodDays = round2(foodUnits / max(1, members * 2))`
     (`LIFE_SETTLEMENT_FOOD_UNITS_PER_MEMBER_DAY = 2`).
5. **Evaluate stage** with the pure exported helpers and write persisted
   `stage`, `stableTicks`, `stageSinceTick`, counters and events. A settlement
   at `survival` with zero structures dissolves (`settlement` phase
   `"dissolved"` event, `settlementDissolved` counter, final membership pass
   unassigns its members).

### Stage thresholds and hysteresis

Constants are exported as `LIFE_STAGE_THRESHOLDS` / `LIFE_STAGE_REGRESS_TICKS`
and included in content `scenario.stages`:

| Requirement | `camp` | `village` | `town` |
| --- | --- | --- | --- |
| members | ≥ 3 | ≥ 8 | ≥ 15 |
| structures (`campfires + shelters`) | ≥ 1 | ≥ 2 | ≥ 3 |
| campfires | 0 | ≥ 1 | ≥ 2 |
| litCampfires (`lifeSettlementLitCampfireTarget`, camp unchanged at 0) | 0 | ≥ 1 | ≥ 1 |
| shelters | 0 | ≥ 1 | ≥ 3 |
| shelterCapacity | 0 | `≥ ceil(members * 0.5)` | `≥ members` (`× 1`) |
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
  shelters <= 0`, all settled stages); crisis (`criticalNeeds >= max(1,
  ceil(members * 0.3))`, or avgHunger<25, avgThirst<25, avgWarmth<25,
  avgHealth<40, or `foodDays <= 0 && avgHunger < 45`); or stage-specific loss
  (`camp`: members<2; `village`: members<6 or shelters<1 or campfires<1 or
  `litCampfires<1`; `town`: members<12 or shelters<2 or campfires<1 or
  `litCampfires<1`). Zero-structure/lit regression pressure runs through the
  same hysteresis window. Only after the condition holds continuously for the
  stage's `regressTicks` (accumulated in 30-tick steps) does it regress **one
  stage** (reset `stableTicks`/`regressTicks`). Recovery clears the counter
  without flicker. `settlementRegressTicks` is transient runtime (reset on
  restore/offline), so restored worlds get a fresh regression window while
  `stableTicks` survives.
- A new settlement starts at `"survival"` on its founding evaluation (the
  initial 30-tick step cannot reach the 90-tick camp minimum); `foundedTick` is
  set at first creation, `stageSinceTick` updates only when `stage` changes.
- Default probes reflect the tuned thresholds: 2d 3 settlements (1 camp, 2
  village; founded 3 / merged 0 / advanced 5 / regressed 0 / dissolved 0); 5d
  1 camp, 1 village, 1 town (3 / 0 / 8 / 2 / 0); 10d same stages (3 / 0 / 11 /
  5 / 0; 7 unaffiliated); 20d 1 survival, 2 village, 1 town (4 / 0 / 16 / 9 /
  0). No default probe dissolves a settlement; the day-20 `survival`
  settlement (`settlement-1`) has 0 spatial members but retains 4 campfires
  and 3 shelters by design (dissolution is survival **and** zero structures).
  This is **slice tuning**, not full town content. Future stages/buildings/life
  systems remain to be unlocked.

### Stage-gated utility, GOAP and behavior

`LifeAgent.stage` is refreshed from the persisted settlement during
`lifeSettlementSystem` and used by `thinkNpc`/`computeLifeGoalScores`
(exact scores in Utility goal selection):

- **`survival`**: socialize is suppressed except `social<35` or safe
  immediate help/share (carrying food, baseline needs safe, hunger≥60,
  social<45); shelter only when cold/rain/storm/warmth<55 (no homestead bonus);
  no `leisure`; communal sharing/recruitment disabled. `social<35` is the
  isolated-islander pressure valve, not routine socializing.
- **`camp`**: moderated socialize below social 82 (`×0.8` multiplier, still
  numerics 0.95/6/sociability*12, +20 if social<30); shelter coverage builds
  when `shelterCapacity < members` (bonus 14 when zero shelters); campfire
  coverage (`campfires < 1` total via `lifeSettlementCampfireTarget`, or
  `litCampfires < 1` via `lifeSettlementLitCampfireTarget`) via warm/GOAP; no
  `leisure`; communal sharing and recruitment enabled.
- **`village` / `town`**: full socialize below social 82 (+24 low social, +6
  idle talk); settlement shelter coverage (`shelterCapacity < members`); fire
  coverage (`campfires < 2` total and `litCampfires < 1`); `leisure` unlocked
  (`canLeisure` in GOAP, scored only when `leisureReady`, `criticalNeeds=0`,
  hunger≥55, thirst≥55, warmth≥50, health≥60, energy≥30); stage-aware dialogue
  lines; communal sharing/recruitment.

`lifeSettlementCampfireTarget(stage)` returns 0 (survival), 1 (camp), 2
(village/town); `lifeSettlementLitCampfireTarget(stage)` returns 0 (survival),
1 (camp/village/town). Planner fire checks prefer own-settlement fires via
`nearestSettlementFire` (falling back to any nearby fire), and `refuel_fire`
prefers own-settlement unlit/low-fuel fires, so community fire coverage stays
inside the settlement's structure cluster.

`leisure` is goal/action id `leisure` (`LifeGoalId` includes `leisure`, GOAP
action `leisure` label `relax at camp`, cost 2, preconditions
`{ canLeisure: true, relaxed: false }`, effect `{ relaxed: true }`; total GOAP
actions 22, goals 8). On execution the live `LifeAgent.action` is `"relaxing"`
(30 ticks): walk to the nearest own-settlement lit campfire within 60, else
own-settlement shelter within 60 (fallback nearest lit fire/shelter within
`STAY_RADIUS = 38` only when no own-structure map exists yet), require
proximity ≤2.2, then restore social +30 and energy +10, set cooldown
`420 + hash%240` ticks, and emit a sparse `leisure` event. Camp+ build sites
are chosen in a deterministic free ring around the settlement center
(`BUILD_RING_MIN = 2.6`, `BUILD_RING_MAX = 5.5`; `minRadius =
Math.max(BUILD_RING_MIN, LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS = 2.5)` so the
exported center-clear radius is actually used and the 2.6 ring minimum remains
the effective hole; scanned ±6 tiles, non-water/non-floodable/tide-safe,
blocked/reservation checks, sorted by distance then y/x) so structures stay in
one `LINK=12` cluster.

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

Counters are persisted in `LifeEcology.stats` and exposed through
`getIslandLifeStats().settlements.transitions` as `{founded, merged, advanced,
regressed, dissolved}`; `leisure` is also `actionTotals.leisure` /
`stats.actionTotals.leisure`.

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
                  "minShelterCapacityRatio": 0, "minTools": 0, "minFoodDays": 0,
                  "minAvgHunger": 45, "minAvgThirst": 45, "minAvgWarmth": 40,
                  "minAvgHealth": 70, "maxCriticalNeeds": 0, "minStableTicks": 90 },
        "village": { "minMembers": 8, "minStructures": 2, "minCampfires": 1,
                     "minLitCampfires": 1, "minShelters": 1,
                     "minShelterCapacityRatio": 0.5, "minTools": 2,
                     "minFoodDays": 0.1, "minAvgHunger": 45, "minAvgThirst": 45,
                     "minAvgWarmth": 40, "minAvgHealth": 70,
                     "maxCriticalNeeds": 0, "minStableTicks": 210 },
        "town": { "minMembers": 15, "minStructures": 3, "minCampfires": 2,
                  "minLitCampfires": 1, "minShelters": 3,
                  "minShelterCapacityRatio": 1, "minTools": 4,
                  "minFoodDays": 0.2, "minAvgHunger": 45, "minAvgThirst": 45,
                  "minAvgWarmth": 40, "minAvgHealth": 70,
                  "maxCriticalNeeds": 0, "minStableTicks": 360 }
      },
      "regressTicks": { "camp": 180, "village": 240, "town": 300 }
    }
  },
  "life": {
    "goals": ["drink", "eat", "warm", "rest", "socialize", "shelter", "heal", "leisure", "idle"],
    "actions": ["idle", "moving", "gathering", "crafting", "fishing", "hunting",
                "cooking", "building", "eating", "drinking", "resting", "warming",
                "talking", "healing", "relaxing"],
    "buildings": {
      "campfire": { "cost": { "wood": 3, "stone": 2 }, "workTicks": 40 },
      "shelter": { "cost": { "wood": 5, "stone": 1 }, "workTicks": 60, "capacity": 6 }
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
  settlement | stage | leisure`.

| kind | fields | produces / causes |
| --- | --- | --- |
| `birth` | `{ kind, entityId, species, x, y, text }` | animal offspring (`entityId` = child). |
| `death` | animal: `{ kind, entityId, species, cause, x, y, text }`; NPC: `{ kind, entityId, name, cause, x, y, text }` | natural/injury animal deaths only (hunt/predation kills emit `hunt`/`predation`); animal causes `injury`, `old_age`, `starvation`, `dehydration`, text `野兔/野猪/狼倒下了`; NPC causes `dehydration`, `starvation`, `cold`, `exhaustion`, `food`, `boar`, text `<name>倒下了` (no English cause suffix; web client appends localized cause). |
| `hunt` | `{ kind, entityId, species, name, by, byName, x, y, text }` | `entityId` prey id, `species` prey, `name` hunter name, `by` stable hunter islander id (`islander-NNN`), `byName` hunter display name. |
| `predation` | `{ kind, entityId, species, by, byName, x, y, text }` | wolf kills rabbit/boar; `by` numeric wolf entity id, `byName: "狼"`. |
| `build` | `{ kind, entityId, name, by, byName, x, y, text }` | campfire built (`entityId` = campfire; `by` islander id, `byName`/`name` builder name). |
| `shelter` | `{ kind, entityId, name, by, byName, x, y, text }` | shelter built (`entityId` = shelter; `by` islander id, `byName`/`name` builder name). |
| `craft` | `{ kind, entityId, name, by, byName, x, y, text }` | spear/fishing rod crafted (`entityId` = islander; `by` islander id, `byName`/`name` crafter name). |
| `cook` | `{ kind, entityId, name, by, byName, x, y, text }` | raw food cooked at a lit fire (`entityId` = islander; `by` islander id, `byName`/`name` cook name). |
| `share` | `{ kind, fromId, fromName, toId, toName, item, x?, y?, text }` | 1 food item transferred by talk (metadata preserved). |
| `settlement` | `{ kind, phase: "founded" \| "merged" \| "dissolved", settlementId, x, y, members, text }` (`founded`/`merged` also carry `stage`, `merged` adds `absorbedId`; `dissolved` has no `stage`) | settlement founded, absorbed (merged event per absorbed id; `settlementId` is kept id) or dissolved at survival with zero structures. |
| `stage` | `{ kind, phase: "advanced" \| "regressed", settlementId, fromStage, toStage, members, x, y, text }` | settlement advanced/regressed one stage with hysteresis. |
| `leisure` | `{ kind, entityId, name, x, y, text }` | village/town islander relaxed 30 ticks at lit campfire/shelter (sparse; cooldown 420+ ticks). |

Default 2-day totals: 92 `speech`/talks, 18 shares, 178 bond entries / 89
bonded pairs; 341 life-events (`predation 10`, `birth 132`, `share 18`,
`build 10`, `settlement 3`, `stage 5`, `craft 34`, `shelter 8`, `cook 82`,
`hunt 38`, `leisure 1`; no `death` events in the default 2-day run). Default
5-day: 305 talks/speeches, 49 shares, 491 bond entries/250 pairs, 873
life-events (`predation 28`, `birth 243`, `share 49`, `build 10`, `settlement
3`, `stage 10`, `craft 45`, `shelter 12`, `cook 281`, `hunt 119`, `leisure
73`, `death 0`). Default 10-day: 633 talks, 90 shares, 600 bond entries/389
pairs, 1795 life-events (`leisure 245`, `stage 16`, `settlement 3`, `death 38`
animal natural/injury deaths). Default 20-day totals: 1356 talks/speeches, 129
shares, 600 bond entries / 368 pairs; 3827 life-events (`predation 123`,
`birth 817`, `share 129`, `build 12`, `settlement 4`, `stage 25`, `craft 49`,
`shelter 21`, `cook 1315`, `hunt 475`, `leisure 733`, `death 124` animal
natural/injury deaths; 0 NPC deaths).

## Snapshot, restore and offline

`saveState`/`restoreState` persist snapshot `gameState`:

```json
{
  "scenario": "island-life",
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
config/islet/scale mismatch (`Island life snapshot config mismatch: ...`), or
missing `LifeEcology` on the world (`Island life snapshot is missing
LifeEcology state`). `LifeSettlements` validation is strict: it must exist as
`{settlements: LifeSettlement[], nextId}` with an array and integer
`nextId >= 1` (`Island life snapshot is missing or invalid LifeSettlements
state`); every entry must be a plain object with unique id matching
`settlement-<N>` (`N >= 1`, `Island life snapshot has duplicate settlement id
...` / invalid id), finite `x`/`y`, a known stage enum, and every numeric field
(`members`, `campfires`, `litCampfires`, `shelters`, `shelterCapacity`,
`tools`, `foodUnits`, `stableTicks`, `foundedTick`, `stageSinceTick`) a
non-negative safe integer, with `litCampfires <= campfires`; `nextId` must be
strictly greater than the largest numeric `settlement-N` suffix. Every
`LifeAgent` is validated too: plain object, `settlementId` is `null` or a
string referencing an existing settlement, `stage` is a valid enum, and stage
is consistent with the referenced settlement stage (`settlementId = null`
requires `stage = "survival"`; mismatched/unknown ids or stages throw). On
restore the runtime recomputes settlement metrics from the actual restored
agents/inventories (member needs/tools/food) rather than trusting placeholder
averages until the next 30-tick cadence, and `settlementRegressTicks` resets
to empty (fresh regression hysteresis window; `stableTicks`/`stage` persist).
Existing default/island-town snapshots do not match the island-life game id;
use a fresh `WORLD_ID`/data directory when switching.

Offline catch-up (`advanceIslandLifeOffline`) calls the base survival offline
advance with `skipWildlife: true` and `skipResourceTimerRespawn: true`, then
drops the runtime:

- **continues** (no events): tick advance, clock/season/weather/tide at the
  final tick, crops growth, campfire fuel burn-out, corpse expiry, player
  (`PlayerInfo`-owned) inventory spoil, chest spoil, offline night-survival
  progression, dead-player respawn;
- **frozen** (no events): islanders (needs/health/plans/inventories,
  including NPC inventory spoil), `LifeAgent.settlementId`/`stage`,
  `LifeSettlements` (settlement list, membership, stages, `stableTicks`,
  `stageSinceTick`), animals, `LifeEcology` grid and persisted
  `LifeEcology.stats` counters (incl. settlement/stage/leisure counters), plant
  node recovery, quest world progression from wildlife and all legacy daily
  ecology/wildlife restocks/migrations/diseases/wolves; timer resource respawns
  are skipped.

The runtime `WeakMap` is deleted after offline advance and lazily rebuilt on
the next tick, loading cumulative counters from `LifeEcology.stats` (they are
not reset), recomputing settlement metrics from restored agents and resetting
the transient regression hysteresis window; restored/offline worlds are
deterministic relative to each other (see the restore continuation caveat).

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
shelters/gathers/warms/rests/heals/refuels/leisure), actionFailures, `leisures`,
`settlements { count, totalMembers, unaffiliated, byStage, transitions
{founded,merged,advanced,regressed,dissolved}, list }` (each entry with the
full `LifeSettlement` fields), population, animals (counts/births/deaths/
predation/hunts/animalHunts/grazes/animalDrinks), ecology (cells/grassTotal/
grassAvg/moistureAvg/fishTotal/grassCells/waterCells), resources (total/
remaining/depleted/byKind/recovered), structures (campfires/litCampfires/
shelters), social (talks/speeches/shares/bondEntries/bondedPairs), events
(speech/lifeEvents/lifeEventKinds), map and entities, and optional `tracePath`.

Measured default runs (seed `0x1f1fe`, 128×128, 50 islanders; wall time varies
by machine/load, ~0.54–0.58 ms/tick on clean probes):

| Metric | 2 days | 5 days | 10 days | 20 days |
| --- | --- | --- | --- | --- |
| Ticks | 2400 | 6000 | 12000 | 24000 |
| Survivors / NPC deaths | **50/50**, 0 | **50/50**, 0 | **50/50**, 0 | **50/50**, 0 |
| Settlements | 3 (1 camp, 2 village); 50 members / 0 unaffiliated; founded 3, merged 0, advanced 5, regressed 0, dissolved 0 | 3 (1 camp, 1 village, 1 town); 49 / 1; 3 / 0 / 8 / 2 / 0 | 3 (1 camp, 1 village, 1 town); 43 / 7; 3 / 0 / 11 / 5 / 0 | 4 (1 survival, 2 village, 1 town); 50 / 0; 4 / 0 / 16 / 9 / 0 |
| Max member distance | 29.31 | 30.25 | 32.64 | 22.88 |
| Leisure (`actionTotals.leisure` / `leisures` / `leisure` events) | 1 | 73 | 245 | 733 |
| Avg needs (hunger/thirst/energy/warmth/social/health) | 67.5 / 78.7 / 69.7 / 93.2 / 76.9 / 99.7 | 77.3 / 81.9 / 74.8 / 88.4 / 84 / 99.7 | 72 / 79.7 / 76.7 / 91.5 / 84.2 / 99.8 | 81.4 / 88.6 / 84.2 / 93.9 / 91.4 / 99.9 |
| Action totals | eats 396, drinks 195, cooks 82, fish 34, hunts 38, crafts 34, builds 10, shelters 8, gathers 467, warms 24, rests 38, heals 0, refuels 1, leisure 1 | eats 947, drinks 575, cooks 281, fish 95, hunts 119, crafts 45, builds 10, shelters 12, gathers 736, warms 40, rests 216, heals 0, refuels 43, leisure 73 | eats 1860, drinks 1177, cooks 607, fish 221, hunts 236, crafts 48, builds 10, shelters 16, gathers 1085, warms 147, rests 627, heals 0, refuels 99, leisure 245 | eats 3718, drinks 2659, cooks 1315, fish 491, hunts 475, crafts 49, builds 12, shelters 21, gathers 1813, warms 225, rests 1914, heals 0, refuels 229, leisure 733 |
| Action failures | gather_berries 2, gather_stone 3, socialize 1, fish 4, hunt 1 | gather_berries 5, gather_stone 3, socialize 6, fish 12, hunt 3, cook 15, leisure 1, rest 1, eat_berries 1, warm_up 1, warm_up_shelter 1 | gather_berries 6, gather_stone 3, socialize 18, fish 19, hunt 10, cook 25, leisure 1, rest 1, eat_berries 2, warm_up 3, warm_up_shelter 2, eat_raw 1, gather_wood 1 | socialize 50, cook 43, fish 26, hunt 12, gather_berries 7, gather_wood 5, gather_stone 3, warm_up 3, rest 2, eat_berries 2, warm_up_shelter 2, leisure 1, eat_raw 1 (drink/craft/build 0) |
| Animals final (rabbit / boar / wolf) | 104 / 42 / 6 | 107 / 49 / 8 | 103 / 53 / 8 | 103 / 52 / 8 |
| Animal births; deaths (rabbit/boar/wolf) | 96/34/2; 32/16/0 | 150/89/4; 83/64/0 | 277/147/4; 214/118/0 | 499/306/12; 436/278/8 |
| Predation / grazes / animalDrinks | 10 / 40585 / 293 | 28 / 104392 / 870 | 58 / 208365 / 1819 | 123 / 417846 / 3709 |
| Ecology | grass 99517.9 (avg 24.3), fish 88977.1, moisture avg 91.39 | grass 99518.6 (avg 24.3), fish 103301.4, moisture avg 94.95 | grass 99431.5 (avg 24.28), fish 108955.7, moisture avg 99.36 | grass 99551.1 (avg 24.3), fish 109430.3, moisture avg 99.91 |
| Resources | remaining 647, 89 depleted; recovered berry_bush 89/tree 105; tree 333/14 depleted, driftwood 69/13, stone 0/48, berry_bush 117/14, iron 48/0, herb 80/0 | remaining 754, 32 depleted; recovered berry_bush 232/tree 265/stone 73; tree 402/driftwood 67/stone 63/berry_bush 94/iron 48/herb 80 | remaining 786, 37 depleted; recovered berry_bush 503/tree 337/stone 111; tree 415/driftwood 63/stone 95/berry_bush 85/iron 48/herb 80 | remaining 784, 44 depleted; recovered berry_bush 1076/tree 474/stone 127; tree 418/driftwood 46/stone 96/berry_bush 96/iron 48/herb 80 (driftwood 24, berry_bush 20 depleted) |
| Structures | 10 campfires (10 lit), 8 shelters | 10 campfires (5 lit), 12 shelters | 10 campfires (5 lit), 16 shelters | 12 campfires (6 lit), 21 shelters |
| Social / events / entities | 92 talks/speeches, 18 shares, 178 bond entries (89 pairs); 341 life-events; 637 entities | 305 talks/speeches, 49 shares, 491 bond entries (250 pairs); 873 life-events; 653 entities | 633 talks/speeches, 90 shares, 600 bond entries (389 pairs); 1795 life-events; 657 entities | 1356 talks/speeches, 129 shares, 600 bond entries (368 pairs); 3827 life-events; 663 entities |

Trajectory notes: by day 2 three settlements form (`settlement-1` village 6
members, `settlement-2` camp 16, `settlement-3` village 28; 0 unaffiliated).
By day 5 `settlement-1` is camp 4, `settlement-2` village 14, and
`settlement-3` reaches `town` at `stageSinceTick = 2580` (≈ day 2.15); 1
islander is unaffiliated at 34.62 units from the nearest settlement. Day 10
keeps those three stages (`settlement-1` camp 4, `settlement-2` town 26 since
tick 6390 ≈ day 5.3, `settlement-3` village 13 since tick 8940 ≈ day 7.45)
with 7 unaffiliated islanders at 41.65–56.4 units from any settlement; by day
20 a fourth settlement (`settlement-4`, founded tick 12480 ≈ day 10.4) has
reached `town` (since tick 17670 ≈ day 14.7), `settlement-2`/`settlement-3`
are villages, and `settlement-1` has regressed to `survival` (since tick
22290 ≈ day 18.6) with 0 spatial members but 4 campfires and 3 shelters
retained by design. Transitions by day 20 are founded 4 / merged 0 / advanced
16 / regressed 9 / dissolved 0. Day-2 life-event kinds: `predation 10`,
`birth 132`, `share 18`, `build 10`, `settlement 3`, `stage 5`, `craft 34`,
`shelter 8`, `cook 82`, `hunt 38`, `leisure 1` (no `death`); day-20 kinds:
`predation 123`, `birth 817`, `share 129`, `build 12`, `settlement 4`, `stage
25`, `craft 49`, `shelter 21`, `cook 1315`, `hunt 475`, `leisure 733`,
`death 124` (animal natural/injury deaths; 0 NPC deaths). Trace with default
sampling has 22 lines (meta + 21 samples). See the restore/viability and
stage-tuning caveats above for longer-run behavior.

`--record` writes the standard survival JSONL trace (`meta.gameId:
"survival-island-life"`, worldId `island-life-sim`, `希望岛` 128×128 default)
with no schema change; recording failures are fatal (exit 1, no `tracePath`).
`LifeSettlements`/stages and `settlement`/`stage`/`leisure` are broadcast game
events, not trace fields; the trace still carries only existing entity kinds.

## Clients and observer

- `clients/web/index.html`:
  - Hovering a `villager` with `LifeAgent` shows name/id, hunger/thirst/energy,
    warmth/social/health, translated goal/action (`leisure` 休闲, `relaxing`
    放松, `healing` 治疗), role and entity id, plus `阶段：<求生/营地/村落/城镇> · 聚落：<settlementId
    or 野外>` when the settlement fields are present; hovering
    `rabbit`/`boar`/`wolf` with `LifeCreature` shows species, energy/water,
    sex, age and (existing) health. `HOVER_KINDS` already includes villagers
    and the three animals.
  - Adds `#hud-life-chip` backed by the replicated world-singleton
    `LifeSettlements` (`readLifeSettlements` validates/coerces rows). When
    settlements exist it picks the **highest-stage** settlement (tie: more
    members, more stableTicks, smaller id) for the stage label and shows
    `阶段：<primary stage> · 岛民 N · 庇护所 N · 篝火 N`, where the three
    counts are **totals across all settlements** (not just the primary), and
    prefixes `聚落 N · ` when there are multiple settlements; its title lists
    every settlement as `<id>：<stage> · 成员 N · 庇护所 N[/capacity] · 篝火
    N（点燃 N） [· 工具 N] [· 食物 N]` plus average needs/lit fires/animal
    totals. Without settlements it falls back to `岛民 N · 庇护所 N · 篝火 N`.
    It is shown when content `scenario.id === "island-life"`,
    `LifeAgent`/`LifeCreature` entities are present, or a `LifeSettlements`
    component is present, and hidden otherwise.
  - Preserves content `scenario`/`buildings` (empty content includes
    `scenario: null, buildings: []`), renders `speech` events in the log with
    speaker → listener and on-canvas speech bubbles (max 6, ~4.2 s TTL) and
    formats `life-event` kinds/causes/positions in Chinese with sensible
    fallbacks and `death` warn / `birth` info levels. Server death text is
    `<name>倒下了`/`<species>倒下了` without an English cause suffix; the web
    client appends the localized `（死因：…）` from `cause`, includes missing
    cause labels (`exhaustion` 力竭, `food` 食物中毒, `boar` 野猪顶伤,
    `injury` 受伤, `oldAge` 自然衰老, `unknown` 原因不明), and prefers event
    `p.byName` before resolving the `by` actor id. Event label chips add
    `settlement` 聚落, `stage` 阶段, `leisure` 休闲; the server sends Chinese
    `text` for `founded`/`merged` (including `absorbedId`)/`dissolved`
    settlement events and `advanced`/`regressed` stage events. Client
    fallbacks cover `founded`/`merged` (including `absorbedId`)/`dissolved`
    (`已解散`) and `advanced`/`regressed`; server text is always present in
    normal payloads. `leisure` events resolve the actor
    from `p.name`/`entityId` with a `正在休闲放松` fallback. Client enum labels
    cover content `life.goals` (`leisure` 休闲) and `life.actions` (`relaxing`
    放松, `healing` 治疗).
  - In life mode the settlement/town HUD chip is suppressed (`townCounts` is
    not drawn); the existing island-town settlement HUD/rendering remains
    intact when the scenario is not island-life. HUD text alternative includes
    the life summary.
- **Observer**: no changes needed — `clients/observer/index.html` already
  detects the survival trace format from `meta.spaces`, and island-life traces
  use existing survival entity kinds (`villager`, `shelter`, `campfire`,
  `rabbit`, `boar`, `wolf`, resources, etc.) plus the unchanged survival
  schema. The legacy `ecology` sample field stays at initial values because
  the legacy daily ecology is skipped; `LifeEcology` (including persisted
  `stats` counters), `LifeSettlements`/stages and the new broadcast events
  (`settlement`/`stage`/`leisure`, plus earlier `byName`/cause-free death
  text) are outside the trace schema; no trace schema change was made.

## Tests

`tests/survival/island-life.test.ts` — **38 tests** in six groups:

1. *activation, configuration and components* (4): default survival unchanged
   (game id, 27 components, 64×64 `主岛`, no snapshot hooks); scenario
   activation (`survival-island-life`, 34 components, cadences, save/restore
   hooks, view radius 192, explicit factory, `LifeSettlements` cadence 10 and
   content `scenario.stages`/`leisure` goal/`relaxing` action); custom env
   values, shared `希望岛` map (`generateIslandLifeMap === generateIslandTownMap`),
   additive content payload/fresh JSON/default payload unchanged; island-town
   still works, life env validated even when disabled, invalid scenario/life
   env rejected.
2. *world spawn and local ecology initialization* (1): 50 deterministic
   islanders (`islander-NNN`/`岛民-NNN`/`settler`), distinct safe interior
   tide-safe non-sand tiles spread across the island, player-free components,
   `Inventory` 8 empty slots, `LifeBonds` empty, `LifeAgent` initial
   `settlementId: null`/`stage: "survival"`, `LifeSettlements`
   `{settlements:[], nextId:1}`, bounded 4096-cell grass/moisture/fish
   invariants against map water tiles, deterministic resource/rabbit/boar/wolf
   counts (wolves exactly `ISLAND_LIFE_WOLF_COUNT`), `LifeCreature` on every
   initial rabbit/boar including islet, fresh-world determinism.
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
5. *regression fixes* (12): exact water-access target validity for every land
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
   asserts 1–3 settlements, stage transitions spaced ≥90 ticks, leisure events
   and `leisure` action totals).
6. *stages, settlement aggregation and stage gating* (10): pure threshold
   evaluation (camp/village/town threshold gates incl. `minLitCampfires`,
   stableTicks accumulation and reset, one stage per evaluation, regression
   hysteresis 240 for village, crisis/zero-structure/lit-fire/shelter/member
   loss conditions); stage-gated utility (survival social suppression + safe
   help/share, no homestead shelter bonus, cold/rain-only shelter; camp
   moderated socialize/coverage/no leisure; village/town full social + leisure
   under safety/cooldown/critical-needs conditions; live/own-settlement fire
   coverage targets; 22 GOAP actions and `canLeisure` preconditions/effects;
   stage-aware dialogue); deterministic clustering/membership/stage advance/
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
   `transitions.dissolved`; corrupt `LifeSettlements`/`LifeAgent` snapshot
   state rejected fail-fast (all fields/ids/nextId/agent references/stage
   consistency); snapshot restore preserves `LifeSettlements` and agent
   `settlementId`/`stage`, two restored twins evolve identically, offline
   freezes settlements/stages with 0 events.

Current totals (verified `vitest list`): `tests/survival/island-life.test.ts`
**38 tests** pass; `tests/survival/island-town.test.ts` **12 tests** pass;
survival suite **24 files / 298 tests**; full suite **103 files / 1064 tests**
(`vitest list`; a full parallel `pnpm test` run passed 1063/1064 with the
pre-existing unrelated town/animals test timing out at 30 s, and targeted runs
are stable). See [`docs/survival-validation.md`](survival-validation.md) for
the base game and [`docs/island-town.md`](island-town.md) for the prior 300-NPC
construction lab.
