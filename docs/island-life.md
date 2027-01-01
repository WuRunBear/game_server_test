# Survival Island-Life scenario (living-island vertical slice)

The **island-life** scenario is an opt-in expansion of the Survival Island
validation game (`games/survival/`). It populates the deterministic 128×128
`希望岛` island with ~50 autonomous islanders driven by needs, utility goal
selection and a bounded GOAP planner, a local 64×64 ecology layer with slow
regrowth and no magic restocks, a rabbit/boar/wolf food web, and social
interactions (deterministic Chinese dialogue, bounded bonds, food sharing).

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
  spawn planning, ecology/animal/NPC systems, social helpers, snapshot/offline
  hooks, diagnostics (`getIslandLifeStats`).
- `games/survival/life-goap.ts` — pure GOAP action definitions, symbolic
  state/conditions/effects and bounded Dijkstra planner.
- `games/survival/index.ts` — `createIslandLifeGame()` (game id
  `survival-island-life`), `survivalGame` selection, view radius.
- `scripts/island-life-sim.ts` — headless lab (`pnpm sim:island-life`).
- `clients/web/index.html` — life HUD chip, entity inspector, speech/life-event log.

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
    cumulative counters (`stats`), so clients infer the life HUD from
    replicated entities rather than receiving the grid.
- **Restore continuation caveat.** Transient planner/action/reservation state
  (current plan, targets, progress, nav path/waypoints and stuck counters,
  failure penalties, pair-talk cooldowns, animal wander/repro timers) lives in
  a `WeakMap<World, LifeRuntime>` and is rebuilt from the world after snapshot
  restore or offline advance. Persisted state is deterministic, two restores of
  the same snapshot evolve identically, and fresh runs are deterministic;
  continuation may still differ slightly from an uninterrupted run. Cumulative
  counters are persisted in `LifeEcology.stats` and survive restore/offline;
  `getIslandLifeStats` is read-only (never creates a runtime) and falls back to
  the persisted counters. Unused runtime knowledge fields (`fireX`/`shelterX`)
  were removed.
- **Twenty-day stability is not immortality.** Needs decay continuously; the
  default 2-day run has enough time/resources for everyone to cope. Navigation
  now uses cached tide-safe tile A* pathfinding, progress-based stuck detection
  and an emergency food override below hunger 30: the earlier 10/20-day
  starvation deaths (47/50 survivors with 3 starvation deaths in previous
  probes) were movement-trap deaths that no longer occur. Measured 5-, 10- and
  20-day default probes all end with **50/50 survivors and 0 NPC deaths**
  (0 dehydration/starvation deaths through 20 days). Rabbits/boars are
  density/food-limited rather than hard-pinned at their safety caps (97–107
  rabbits and 34–53 boars over 2–20 days; wolves reach the cap 8 by day 20),
  and resources recover locally (seed-bank plants, stone scree saturating at
  ~96 by day 10). The slice still has balance limits: the 20-day run shows
  action failures (socialize 129, cook 128, rest 13, fish 10, hunt 10,
  gather_berries 6, gather_wood 5, gather_stone 4, eat_berries 3, warm_up 2,
  warm_up_shelter 1; drink/craft/build 0) and raw food/spoilage remains risky.
  Longer runs are not guaranteed to preserve the population.
- **Raw food and spoilage risk.** `eat_raw` is a high-cost fallback (cost 20;
  raw meat −5 health, raw fish −3); cooking is strongly preferred. Perishables
  can spoil into `rotten`; NPCs discard rotten stacks on think/when making
  inventory room, and the cook handler aborts a long walk if carried raw food
  would spoil before arrival.
- **Not the island-town town.** There is no settlement construction schedule,
  no storehouse/workshop, no `Settlement`/`ConstructionSite` components and no
  fixed town script. Islanders build only campfires and shelters when their
  utility/GOAP plans call for them.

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
  = `33` components (default `ALL_COMPONENTS` remains `27`; island-town remains
  `30`). Systems are
  `[...survivalSystems, lifeEcologySystem, lifeAnimalSystem, lifeAgentSystem]`.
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
| `LifeAgent` | `{ id, name, hunger, thirst, energy, warmth, social, health, goal, action }` (0..100 satiety-style needs; goal/action codes) | kind `villager` with transform | `true` / `true` / every 4 ticks |
| `LifeCreature` | `{ species: "rabbit" \| "boar" \| "wolf", energy, water, sex: "m" \| "f", ageTicks, cooldownUntilTick }` (energy/water persisted to 3 decimals) | existing `rabbit`/`boar`/`wolf` with `Health` + transform | `true` / `true` / every 4 ticks |
| `LifeShelter` | `{ ownerId: string; capacity: 6 }` | kind `shelter` with transform | `true` / `true` / every 8 ticks |
| `LifeBonds` | `{ bonds: Array<{ id, familiarity, trust, talks }> }` (≤12, strongest familiarity first) | kind `villager` | `false` / `true` |
| `LifeEcology` | `{ width: 64; height: 64; grass: number[]; moisture: number[]; fish: number[]; stats?: LifeStatsCounters }` (row-major 4096 cells each; persisted cumulative counters) | global `world` singleton | `false` / `true` |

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
- Feasible goals/actions codes: goals `drink`, `eat`, `warm`, `rest`,
  `socialize`, `shelter`, `heal`, `idle`; actions `idle`, `moving`, `gathering`,
  `crafting`, `fishing`, `hunting`, `cooking`, `building`, `eating`, `drinking`,
  `resting`, `warming`, `talking`, `healing`.
- Deterministic traits per islander (`lifeTraitsFor(seed, index, id)`):
  `sociability`, `diligence`, `altruism` in 0..1, `foodPreference` in
  `berries | fish | meat | any`, and `homestead` (~28%); they bias utility
  scores, GOAP costs and sharing willingness.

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
- Default 2-day measurements: grass total `99497.8` (1891 grass cells, avg
  `24.29`), moisture avg `91.39`, fish total `89036.1` (2205 water cells);
  resources 360 main-island nodes with 61 depleted and recovery counters
  `berry_bush: 94`, `tree: 86` (stone remaining 16 / 37 depleted,
  berry_bush remaining 115 / 14 depleted); fish drawn down by NPC fishing and
  slowly regrown. Default 20-day: grass `99617.4` (avg `24.32`, ~99.6k),
  moisture avg `99.91`, fish `109803` (~109.8k), resources remaining 810 / 34
  depleted, recovered `berry_bush: 1188`, `tree: 247`, `stone: 91`; remaining
  tree 418 / driftwood 61 / stone 95 / berry_bush 108 / iron_rock 48 / herb 80
  (stone 0 depleted, berry_bush 19 depleted, driftwood 15 depleted).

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
- Default 2-day outcome: final counts rabbit 104 / boar 34 / wolf 6; births
  `101/29/2`, deaths `37/19/0`, predation `10`, grazes `39220`, animalDrinks
  `279`; 46 islander hunts. 5-day: counts 107/52/8, births 156/81/4, deaths
  89/53/0, predation 28, grazes 101441, animalDrinks 851, 114 hunts. 10-day:
  counts 104/53/8, births 298/126/5, deaths 234/97/1, predation 56, grazes
  206528, animalDrinks 1825, 237 hunts. 20-day: counts 97/52/8 (rabbits/boars
  food-limited below caps, wolves at cap 8), births `571/244/12`, deaths
  `514/216/8`, predation `124`, grazes `417181`, animalDrinks `3724`, 505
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
ticks) `thinkNpc` scores feasible goals and plans the best one. Scores (only
goals with score ≥2 are attempted):

| Goal | Trigger / score |
| --- | --- |
| `drink` | thirst <85: `(100-thirst)*1.5`, `+80` if thirst <25. |
| `eat` | hunger <80: `(100-hunger)*1.25`, `+65` if hunger <30, `+10` if carrying any food, `+6` if cooked food. |
| `warm` | `(coldRisk && warmth <80) || warmth <45`: `(100-warmth)*1.15`, `+22` when cold risk. |
| `rest` | energy <68 or (night and energy <88): `(100-energy)*1.0`, `+14` at night, `+50` if energy <25. |
| `socialize` | social <82: `(100-social)*0.95 + 6 + sociability*12`, `+24` if social <30, `+6` if >300 ticks since last talk. |
| `shelter` | no shelter within 35: homestead trait `coldRisk ? 40+diligence*28+(100-warmth)*0.25 : 13+diligence*10`; non-homestead only when cold risk and (rain/storm or warmth <55): `22+diligence*12+(100-warmth)*0.25`. |
| `heal` | health <55: `(100-health)*0.7 + 22`, `+8` if carrying herb. |

Ties break by `GOAL_ORDER` (`drink, eat, warm, rest, socialize, shelter, heal,
idle`). An active plan is kept until its goal changes; a new higher-scoring
goal must beat the current goal's score by >8 to interrupt (hysteresis), and
non-`drink`/`eat` plans are interrupted immediately when thirst <12 or hunger
<10. Idle islanders wander slowly (`1.4` speed) within 1.5–4.5 tiles every
150–330 ticks. Successful actions clear their failure penalty; failed actions
increment `stats.actionFailures[actionId]`, release reservations, add a +100
cost penalty for that action for 320 ticks, clear the plan, and reschedule
thinking in 3–7 ticks.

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
`socialize:{socialized}`, `shelter:{shelterBuilt}`, `heal:{healed}`.

Twenty-one actions (preconditions → effects, base cost):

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

Representative chains: berries (`gather_berries → eat_berries`), fishing
(`gather_wood×3 + gather_stone → craft_fishing_rod → fish → cook → eat`),
hunting (`gather_wood×2 + gather_stone → craft_spear → hunt → cook → eat`),
warmth (`gather_wood×3 + gather_stone×2 → build_campfire → warm_up`, or with
an existing unlit/low fire `gather_wood (if none) → refuel_fire → warm_up`, or
`build_shelter → warm_up_shelter`), shelter (`gather_wood×5 + gather_stone →
build_shelter`), healing (`gather_herb → heal`), plus `drink`, `rest`,
`socialize`, and `eat_raw` when cooking is infeasible. Tests apply every
action's symbolic effects to verify each from-zero chain reaches its goal.

The runtime projects the real world into planner state at think time: capped
`wood`/`stone` from inventory; availability from any remaining resource node
of the relevant kind, any living rabbit/boar, any water cell with fish ≥8;
`fireLit` = nearest lit campfire within 60 whose `fuelTicks >
ISLAND_LIFE_FIRE_LOW_FUEL_TICKS` (600); `fireNearby` = any campfire within 60
(including unlit or low-fuel, so `refuel_fire` is preferred over building a
new fire when wood is available); `shelterBuilt` = shelter within 35;
satisfied thresholds: thirst ≥85, hunger ≥80, warmth ≥85, energy ≥88, social
≥82, health ≥70. Trait cost overrides bias food choice: `berries` makes
berries cheap and fish/meat chains expensive; `fish` reduces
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
| `refuel_fire` | needs `wood`; nearest campfire within 60 (if lit with fuel >600, falls back to the nearest fire in range); move within 2.2 (stop 2.0); 10 ticks (`building`) | consumes 1 wood, adds `WOOD_FUEL_TICKS = 600` fuel capped at `maxFuelTicks`, sets `lit = true`, increments `refuels` (same semantics as player refuel; no life-event). |
| `build_campfire` / `build_shelter` | site chosen within ±6 tiles: non-water, non-floodable, tide-safe, ≥0.6 from self, no entity within 1.5, unreserved; move within 1.2; work 40 / 60 ticks (`building`); consume at completion `wood 3 + stone 2` / `wood 5 + stone 1` | creates lit `campfire` (`fuelTicks = 2400`) or `shelter` with `LifeShelter { ownerId, capacity: 6 }`; emits `build` / `shelter` (with `byName`). |
| `warm_up` / `warm_up_shelter` | `warm_up`: lit fire within 60 (else shelter within 60), targeting an unlit/low fire only when carrying wood; `warm_up_shelter`: shelter within 60, else fire within 30 (same carrying-wood condition); within 2.0; 16 ticks (`warming`) | after arriving within 2.0, relights/refuels an out/low fire with 1 carried wood if needed; warmth = 100 (passive recovery also works near lit fire/shelter). |
| `rest` | shelter within 30 with capacity (owner always allowed), else lit fire within 25, else rest in place; up to 600 ticks or until energy ≥88 (`resting`) | recovers `6.5/s` + `2.0/s` bonus at a shelter or lit fire. |
| `socialize` | partner within 50 and reservations; move within 2.6; 12 ticks (`talking`) | calls `resolveTalk` (bonds, social, share, speech event). |
| `heal` | needs `herb`; 12 ticks (`healing`) | consumes 1 herb, +25 health. |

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
  `hash(tick, fromId, toId, DIALOGUE_SALT)` from lines about night, rain/storm,
  overcast/clear weather, hunger/thirst, cold, existing shelters/campfires,
  nearby wolves, prior bond (`talks ≥1`), with fallback line; food-share turns
  use dedicated give/thank-you lines. No model calls or wall-clock time.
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
  receiver hunger <35 or giver hunger ≥ receiver hunger + 12. Inventory is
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
- **Shelter capacity**: shelters hold `capacity: 6`; the owner is always
  admitted and other islanders count occupants within 2.6 tiles for rest.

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
    "ecologyStepTicks": 30
  },
  "life": {
    "goals": ["drink", "eat", "warm", "rest", "socialize", "shelter", "heal", "idle"],
    "actions": ["idle", "moving", "gathering", "crafting", "fishing", "hunting",
                "cooking", "building", "eating", "drinking", "resting", "warming",
                "talking", "healing"],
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
  `birth | death | hunt | predation | build | craft | share | cook | shelter`.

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

Default 2-day totals: 164 `speech`/talks, 12 shares, 270 bond entries / 135
bonded pairs; 338 life-events (`predation 10`, `birth 132`, `shelter 6`,
`build 6`, `share 12`, `craft 30`, `hunt 46`, `cook 96`; no `death` events in
the default 2-day run). Default 20-day totals: 1713 `speech`/talks, 95 shares,
600 bond entries / 378 pairs; 2876 life-events (`predation 124`, `birth 827`,
`shelter 6`, `build 7`, `share 95`, `craft 43`, `hunt 505`, `cook 1160`,
`death 109` animal natural/injury deaths; 0 NPC deaths).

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
LifeEcology state`). Existing default/island-town snapshots do not match the
island-life game id; use a fresh `WORLD_ID`/data directory when switching.

Offline catch-up (`advanceIslandLifeOffline`) calls the base survival offline
advance with `skipWildlife: true` and `skipResourceTimerRespawn: true`, then
drops the runtime:

- **continues** (no events): tick advance, clock/season/weather/tide at the
  final tick, crops growth, campfire fuel burn-out, corpse expiry, player
  (`PlayerInfo`-owned) inventory spoil, chest spoil, offline night-survival
  progression, dead-player respawn;
- **frozen**: islanders (needs/health/plans/inventories, including NPC
  inventory spoil), animals, `LifeEcology` grid and persisted `LifeEcology.stats`
  counters, plant node recovery, quest world progression from wildlife and all
  legacy daily ecology/wildlife restocks/migrations/diseases/wolves; timer
  resource respawns are skipped.

The runtime `WeakMap` is deleted after offline advance and lazily rebuilt on
the next tick, loading cumulative counters from `LifeEcology.stats` (they are
not reset); restored/offline worlds are deterministic relative to each other
(see the restore continuation caveat).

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
shelters/gathers/warms/rests/heals/refuels), actionFailures, population, animals
(counts/births/deaths/predation/hunts/animalHunts/grazes/animalDrinks), ecology
(cells/grassTotal/grassAvg/moistureAvg/fishTotal/grassCells/waterCells),
resources (total/remaining/depleted/byKind/recovered), structures (campfires/
litCampfires/shelters), social (talks/speeches/shares/bondEntries/bondedPairs),
events (speech/lifeEvents/lifeEventKinds), map and entities, and optional
`tracePath`.

Measured default runs (seed `0x1f1fe`, 128×128, 50 islanders; wall time varies
by machine):

| Metric | 2 days | 10 days | 20 days |
| --- | --- | --- | --- |
| Ticks / runtime | 2400 / ~0.56 ms/tick | 12000 / ~0.6 ms/tick | 24000 / ~0.6 ms/tick |
| Survivors / deaths | **50/50**, 0 deaths | **50/50**, 0 deaths | **50/50**, 0 deaths |
| Avg needs (hunger/thirst/energy/warmth/social/health) | 75.9 / 84 / 78.3 / 94.8 / 90.6 / 99.9 | 78.3 / 85.4 / 79.2 / 94.8 / 86.7 / 99.3 | 77.6 / 85.7 / 77.3 / 88.3 / 86.5 / 99.5 |
| Action totals | eats 415, drinks 250, cooks 96, fish 28, hunts 46, crafts 30, builds 6, shelters 6, gathers 375, warms 18, rests 221, heals 0, refuels 1 | eats 1997, drinks 1331, cooks 561, fish 187, hunts 237, crafts 40, builds 7, shelters 6, gathers 988, warms 95, rests 1470, heals 0, refuels 59 | eats 3864, drinks 2800, cooks 1160, fish 392, hunts 505, crafts 43, builds 7, shelters 6, gathers 1636, warms 156, rests 2950, heals 0, refuels 120 |
| Action failures | socialize 16, gather_berries 1, gather_stone 1, cook 3 | socialize 57, cook 37, hunt 8, rest 5, fish 4, gather_berries 4, gather_stone 3, eat_berries 1, gather_wood 1 (drink/craft/build 0) | socialize 129, cook 128, rest 13, fish 10, hunt 10, gather_berries 6, gather_wood 5, gather_stone 4, eat_berries 3, warm_up 2, warm_up_shelter 1 (drink/craft/build 0) |
| Animals final | rabbit 104 / boar 34 / wolf 6 | rabbit 104 / boar 53 / wolf 8 | rabbit 97 / boar 52 / wolf 8 |
| Animal births; deaths | 101/29/2; 37/19/0 | 298/126/5; 234/97/1 | 571/244/12; 514/216/8 |
| Predation / grazes / animalDrinks | 10 / 39220 / 279 | 56 / 206528 / 1825 | 124 / 417181 / 3724 |
| Ecology | grass 99497.8 (avg 24.29), fish 89036.1, moisture avg 91.39 | grass 99658.2 (avg 24.33), fish 109118.4, moisture avg 99.36 | grass 99617.4 (avg 24.32), fish 109803, moisture avg 99.91 |
| Resources | remaining 725, 61 depleted; recovered berry_bush 94/tree 86; stone remaining 16 / 37 depleted; berry_bush remaining 115 / 14 depleted | remaining 804, 32 depleted; recovered berry_bush 587/tree 194/stone 91; stone remaining 96 / 0 depleted; berry_bush remaining 93 / 19 depleted | remaining 810, 34 depleted; recovered berry_bush 1188/tree 247/stone 91; remaining tree 418/driftwood 61/stone 95/berry_bush 108/iron_rock 48/herb 80 |
| Structures | 6 campfires (6 lit), 6 shelters | 7 campfires (3 lit), 6 shelters | 7 campfires (2 lit), 6 shelters |
| Social / events / entities | 164 talks/speeches, 12 shares, 270 bond entries (135 pairs); 338 life-events; 623 entities | 810 talks/speeches, 51 shares, 598 bond entries (398 pairs); 1426 life-events; 645 entities | 1713 talks/speeches, 95 shares, 600 bond entries (378 pairs); 2876 life-events; 637 entities |

5-day default probe: 50/50 survivors, 0 deaths; animals 107/52/8 (births
156/81/4, deaths 89/53/0, predation 28, grazes 101441, animalDrinks 851);
114 hunts, 6 campfires (4 lit)/6 shelters, 26 refuels; recovered berry_bush
259/tree 141/stone 63. 2-day life-event kinds: `predation 10`, `birth 132`,
`share 12`, `shelter 6`, `build 6`, `craft 30`, `hunt 46`, `cook 96` (no
`death`); 20-day kinds: `predation 124`, `birth 827`, `share 95`, `shelter 6`,
`build 7`, `craft 43`, `hunt 505`, `cook 1160`, `death 109` (animal
natural/injury deaths; 0 NPC deaths). Trace with default sampling has 22 lines
(meta + 21 samples). See the restore/viability caveats above for longer-run
behavior.

`--record` writes the standard survival JSONL trace (`meta.gameId:
"survival-island-life"`, worldId `island-life-sim`, `希望岛` 128×128 default)
with no schema change; recording failures are fatal (exit 1, no `tracePath`).

## Clients and observer

- `clients/web/index.html`:
  - Hovering a `villager` with `LifeAgent` shows name/id, hunger/thirst/energy,
    warmth/social/health, translated goal/action, role and entity id; hovering
    `rabbit`/`boar`/`wolf` with `LifeCreature` shows species, energy/water,
    sex, age and (existing) health. `HOVER_KINDS` already includes villagers
    and the three animals.
  - Adds `#hud-life-chip` (`海岛 · 岛民 N · 庇护所 N · 篝火 N`, i.e. summary
    `岛民 N · 庇护所 N · 篝火 N`); its title lists average needs, shelter count,
    campfires with lit count, animal totals by species. It is shown when
    content `scenario.id === "island-life"` or `LifeAgent`/`LifeCreature`
    entities are present, and hidden otherwise.
  - Preserves content `scenario`/`buildings` (empty content includes
    `scenario: null, buildings: []`), renders `speech` events in the log with
    speaker → listener and on-canvas speech bubbles (max 6, ~4.2 s TTL) and
    formats `life-event` kinds/causes/positions in Chinese with sensible
    fallbacks and `death` warn / `birth` info levels. Server death text is
    `<name>倒下了`/`<species>倒下了` without an English cause suffix; the web
    client appends the localized `（死因：…）` from `cause`, includes missing
    cause labels (`exhaustion` 力竭, `food` 食物中毒, `boar` 野猪顶伤,
    `injury` 受伤, `oldAge` 自然衰老, `unknown` 原因不明), and prefers event
    `p.byName` before resolving the `by` actor id.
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
  `stats` counters) is not traced and no trace schema change was made; the
  broadcast event additions (`byName`, cause-free death text) are outside the
  trace schema.

## Tests

`tests/survival/island-life.test.ts` — **28 tests** in five groups:

1. *activation, configuration and components* (4): default survival unchanged
   (game id, 27 components, 64×64 `主岛`, no snapshot hooks); scenario
   activation (`survival-island-life`, 33 components, cadences, save/restore
   hooks, view radius 192, explicit factory); custom env values, shared
   `希望岛` map (`generateIslandLifeMap === generateIslandTownMap`), additive
   content payload/fresh JSON/default payload unchanged; island-town still
   works, life env validated even when disabled, invalid scenario/life env
   rejected.
2. *world spawn and local ecology initialization* (1): 50 deterministic
   islanders (`islander-NNN`/`岛民-NNN`/`settler`), distinct safe interior
   tide-safe non-sand tiles spread across the island, player-free components,
   `Inventory` 8 empty slots, `LifeBonds` empty, bounded 4096-cell
   grass/moisture/fish invariants against map water tiles, deterministic
   resource/rabbit/boar/wolf counts (wolves exactly
   `ISLAND_LIFE_WOLF_COUNT`), `LifeCreature` on every initial rabbit/boar
   including islet, fresh-world determinism.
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
   budget (<8 ms/tick); headless sim defaults/exit-relevant metrics and
   `--record` trace (`meta.gameId: "survival-island-life"`).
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
   recoveries and remaining nodes, zero drink/craft/build failures).

Current totals: `tests/survival/island-life.test.ts` **28 tests** pass;
`tests/survival/island-town.test.ts` **12 tests** pass; survival suite
**24 files / 288 tests**; full suite **103 files / 1054 tests**
(`vitest list`). Full parallel runs have occasional pre-existing flaky
timeouts unrelated to doc changes; targeted runs are stable. See
[`docs/survival-validation.md`](survival-validation.md) for the base game and
[`docs/island-town.md`](island-town.md) for the prior 300-NPC construction lab.
