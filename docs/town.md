# Town — realistic small-town validation game (code-first)

Town is a code-first validation game for the persistent world kernel
(`gameId: "town"`). It lives entirely under `games/town/` as TypeScript: no
JSON content DSL, no editor metadata, no kernel changes. It exercises
persistence, snapshot/restore, offline catch-up, multi-participant visibility,
deterministic fixed-tick simulation, A* pathfinding, a behavior-tree NPC brain,
population restocking, an external OpenAI-compatible AI brain bridge, commands,
events and performance at 50 residents + 160 animals.

## Quick start

```bash
# Single world (default 50 residents, 100 wild + 60 domestic animals)
GAME=town pnpm start
# Ephemeral/local smoke example
PORT=3150 OPS_PORT=-1 WORLD_DATA_DIR=/tmp/town-data SAVE_INTERVAL_TICKS=0 GAME=town pnpm start

# Multi-world: one town + one demo world in one process
WORLDS=alpha:town,beta:demo pnpm start        # connect to /worlds/alpha

# External AI brain for two residents (OpenAI-compatible endpoint)
TOWN_AI_BASE_URL=http://127.0.0.1:11434/v1 TOWN_AI_MODEL=qwen2.5:7b \
TOWN_AI_RESIDENTS="r01,Mira Pryce" GAME=town pnpm start

# Town tests only
pnpm exec vitest run tests/town
```

`townGame` is the default singleton built once at module load from `TOWN_*`
env. `createTownGame({ seed, residentCount, wildlifeCount, domesticCount })`
creates isolated configurations for tests and the future headless town lab.
Snapshots are portable across restarts **only with the same configuration
(seed/counts)** — the seed/counts are not persisted in the snapshot.

## Module layout (`games/town/`)

| File | Contents |
|---|---|
| `random.ts` | `mulberry32`, `hash32`, `hashString`, deterministic shuffle, clamp/round helpers |
| `config.ts` | `parseTownGameEnv` + module-load `TOWN_SEED`, `TOWN_RESIDENT_COUNT`, `TOWN_WILDLIFE_COUNT`, `TOWN_DOMESTIC_COUNT` |
| `content.ts` | Pure enums/types, clock/weather schedule, role/schedule table, names/homes, species table, needs/animal tuning, `buildTownContentPayload` |
| `map.ts` | 80×80 tile map generator, buildings/POIs, walkability/costs, zones, `buildTownMapPayload`, static `TOWN_PLACE_IDS` |
| `pathfinding.ts` | Deterministic 8-directional A* `GridPathfinder` with reusable scratch buffers |
| `behavior-tree.ts` | Generic reactive behavior-tree engine (Selector/Sequence/Condition/Action/Inverter/Succeeder/Cooldown) |
| `planner.ts` | `planResidents`, `planAnimals` deterministic rosters |
| `components.ts` | Component tokens + shapes + `ALL_TOWN_COMPONENTS` |
| `helpers.ts` | World singleton/runtime/stats helpers, resident/animal/visitor spawn, path movement, event emission, `TownSim` |
| `brains.ts` | Routine derivation and the shared resident behavior tree + AI directive interpreter |
| `systems.ts` | `createTownSystems`: clock, residents, animals, visitors |
| `commands.ts` | `move` and `say` command handlers |
| `offline.ts` | `advanceTownOffline` coarse closed-form offline evolution |
| `ai.ts` | `parseTownAIConfig`, `describeTownAIConfig`, decision parsing/validation/application, `TownAIService` |
| `index.ts` | `createTownGame`, `townGame`, `TOWN_DEFAULT_VIEW_RADIUS`, re-exports |

## Configuration / environment variables

Parsed once at module load for `townGame` (pure parser `parseTownGameEnv(env)`
exported for tests). Invalid values throw descriptive errors at startup.

| Env | Range / values | Default | Notes |
|---|---|---|---|
| `TOWN_SEED` | non-negative safe integer | `0x70a1d0` = `7377360` | map scatter, names, routine offsets, weather, animal spawns, restock |
| `TOWN_RESIDENT_COUNT` | integer `1..200` | `50` | max 200 |
| `TOWN_WILDLIFE_COUNT` | integer `0..400` | `100` | allocated across deer/rabbit/fox/wolf/bird |
| `TOWN_DOMESTIC_COUNT` | integer `0..300` | `60` | allocated across dog/cat/cow/sheep/chicken/horse |
| `VIEW_RADIUS` (kernel/main) | number `>= 0` | `128` for town | 128 covers any point of the 80×80 map from any other (max visible distance < 112) |

`main.ts` picks `townGame` for `GAME=town` and for `WORLDS=...:<id>:town` (game
name `town`), and uses `TOWN_DEFAULT_VIEW_RADIUS = 128` as the town default.
`TOWN_AI_*` env is parsed only when at least one `town` world runs (see AI
bridge below). `TOWN_*` constants are exported from `games/town/config.ts`
(`TOWN_SEED`, `TOWN_RESIDENT_COUNT`, `TOWN_WILDLIFE_COUNT`,
`TOWN_DOMESTIC_COUNT`) and `TOWN_DEFAULTS`, `TOWN_DEFAULT_VIEW_RADIUS`,
`TOWN_TICKS_PER_DAY` from the index.

Town is run on `space: "default"` (constant `TOWN_SPACE`).

## Time model

- Fixed tick; default 20 tps. **All town rates/steps are per logical tick**
  (not `dtMs`-scaled): the simulation is identical per tick at any tick rate; a
  higher/lower tick rate only changes real-time speed.
- `TOWN_TICKS_PER_DAY = 2400` ticks = 120 s real at 20 tps. 1 in-game hour = 100
  ticks, 1 tick = 0.6 game minutes, 1 game minute = 1.667 ticks.
- `day = floor(tick / 2400) + 1` (day 1 starts at tick 0).
- `minuteOfDay = floor((tick % 2400) * 1440 / 2400)`.
- `weekday = (day - 1) % 7` (day 1 = Monday `0`, day 6 = Saturday `5`, day 7 =
  Sunday `6`; `isWeekendDay` = weekday 5 or 6). Weekends disable school and use
  role `weekendShift`s (some roles off, some shorter).
- `phase`: `night` 22:00–05:00, `dawn` 05:00–07:00, `day` 07:00–19:00, `dusk`
  19:00–22:00.
- Weather (`weatherForTick(tick, seed)`): 300-tick (3-hour) segments; the first
  segment is always `clear`; later segments pick from
  `clear .47 / overcast .25 / rain .18 / storm .10` by `hash32(seed ^ 0x5eed,
  segment, 17)`. Same tick+seed always gives the same kind. For the default
  seed day 1 is `clear, rain, clear, rain, overcast, rain, clear, clear`
  (segments of 300 ticks).
- Weekend/day season concept: no seasons; weekends only.

## Map (`map.ts`)

Deterministic 80×80 tile grid (`TOWN_MAP_WIDTH = TOWN_MAP_HEIGHT = 80`, 6400
tiles, row-major `tiles[y * width + x]`). The authored layout is fixed; the
seed only varies forest/grass scatter (`generateTownMap(seed)` is pure:
identical seed → byte-identical tiles; different seed differs). `generateTownMap`
exports building/POI specs (`BUILDING_SPECS`, `POI_SPECS`), `TOWN_PLACE_IDS`,
`TOWN_PLACE_ID_LIST`, `findPlace`, `placeTargetTile`, `placeTargetPoint`,
`isWalkableTile`, `isWalkableTileCode`, `nearestWalkableTileIndex`,
`buildTownMapPayload`, tile constants and `TILE_COST`/`TILE_WALKABLE`.

### Tiles / legend

| Code | Name | Walkable | A* cost | Notes |
|---|---|---|---|---|
| 0 | `water` | no | — | river + pond |
| 1 | `grass` | yes | 1.0 | default |
| 2 | `road` | yes | 0.6 | preferred |
| 3 | `plaza` | yes | 0.6 | central plaza |
| 4 | `forest` | yes | 1.5 | slower |
| 5 | `farmland` | yes | 1.1 | crop fields |
| 6 | `pasture` | yes | 0.95 | livestock zone |
| 7 | `building` | no | — | solid footprint |
| 8 | `door` | yes | 0.9 | one door tile per building (walkable entrance) |
| 9 | `sand` | yes | 1.05 | river/pond banks |
| 10 | `bridge` | yes | 0.65 | river crossing on the main road |

### Layout

- **River**: `x = 67..70` for all `y`; sand banks `x = 65..66` and `x = 71..72`.
  **Bridge** tiles (code 10) at `x = 67..70, y = 38..39`, carrying the main
  east-west road to the east bank.
- **East bank** (`x >= 73`, seed-scattered grass/forest): woods/meadow habitat
  for deer and wolves; two grass clearings at POIs `woods` and `east-meadow`.
- **Pond**: center `(26, 49)`, ellipse rx 3.1 / ry 2.1 with sand rim, inside the
  central-west park block (`x 21..32, y 40..57`).
- **Roads**: north `y=18..19, x=10..66`; main `y=38..39, x=6..76` (bridge at
  river); south `y=58..59, x=10..66`; farm lane `y=64..65, x=4..66`; west
  vertical `x=18..19, y=18..65`; center vertical `x=39..40, y=4..65`; east
  vertical `x=60..61, y=18..65`.
- **Plaza**: `x=34..45, y=34..43` (code 3, overrides roads/center crossing).
- **Farmland**: `x=4..27, y=66..78` (code 5). **Pasture**: `x=31..58, y=66..78`
  (code 6). Farmhouse/barn/stable sit above the lane at `y=60..63`.
- **Forests**: border strips (top `y=0..2 x<=64`, west `x=0..2`, bottom
  `y=79 x<=66`), east bank scatter (58% seed hash), orchard `x53..59,y60..63`
  (32%), east fringe `x62..66,y44..57`, west fringe `x3..5`, pond park (14%).
- **Spawn**: `TOWN_SPAWN = { x: 41, y: 41 }` on the plaza (tile center
  `41.5, 41.5`). Visitor join offsets spread joiners around the plaza.

### Buildings (33)

All buildings are solid footprints (`code 7`) with exactly one walkable door
tile (`code 8`) on the footprint perimeter. Interiors are abstracted: residents
walk to the door tile and the state `indoor` flag becomes `true` while they are
"inside" a building.

| Id | Type | Name | Footprint (x,y,w,h) | Door |
|---|---|---|---|---|
| `home-01` | home | Cedar Cottage | 4,4,6,5 | 6,8 |
| `home-02` | home | Willow House | 11,4,6,5 | 13,8 |
| `home-03` | home | Maple Lodge | 4,11,6,5 | 6,15 |
| `home-04` | home | Oak End | 11,11,6,5 | 13,15 |
| `home-05` | home | Harbor View | 30,14,8,4 | 33,17 |
| `home-06` | home | Rosewood | 50,13,9,5 | 54,17 |
| `home-07` | home | Fern Bank | 4,21,6,5 | 6,25 |
| `home-08` | home | Sunrise Cottage | 11,21,6,5 | 13,25 |
| `home-09` | home | Elm Corner | 13,28,4,8 | 14,35 |
| `home-10` | home | Brookside | 29,21,5,5 | 31,25 |
| `home-11` | home | Pine Rest | 35,21,4,5 | 36,25 |
| `home-12` | home | Hilltop | 29,28,10,5 | 33,32 |
| `home-13` | home | Meadow Gate | 49,21,5,5 | 51,25 |
| `home-14` | home | Mill House | 55,21,5,5 | 57,25 |
| `home-15` | home | Stonecroft | 42,28,8,5 | 45,32 |
| `home-16` | home | Lark Rise | 51,28,8,5 | 54,32 |
| `home-17` | home | Ivy Row | 4,41,6,6 | 6,46 |
| `home-18` | home | Orchard End | 11,41,6,6 | 13,46 |
| `town-hall` | town_hall | Town Hall | 21,5,11,8 | 26,12 |
| `school` | school | Schoolhouse | 33,5,6,8 | 35,12 |
| `clinic` | clinic | Clinic | 21,14,7,4 | 24,17 |
| `market` | market | Market Hall | 42,5,8,7 | 45,11 |
| `shop` | shop | General Store | 51,5,8,7 | 54,11 |
| `bakery` | bakery | Bakery | 42,13,7,5 | 45,17 |
| `tavern` | tavern | The Hearth Tavern | 4,28,8,8 | 7,35 |
| `smithy` | smithy | Smithy | 21,21,7,6 | 24,26 |
| `carpentry` | carpentry | Carpentry Workshop | 21,29,7,7 | 24,35 |
| `guard-post` | guard_post | Guard Post | 42,21,6,5 | 44,25 |
| `tailor` | tailor | Tailor Shop | 46,41,6,5 | 48,45 |
| `library` | library | Town Library | 53,41,6,5 | 55,45 |
| `farmhouse` | farmhouse | Farmhouse | 4,60,8,4 | 7,63 |
| `barn` | barn | Barn | 21,60,9,4 | 25,63 |
| `stable` | stable | Stable | 43,60,8,4 | 46,63 |

### POIs (10)

| Id | Type | Name | Tile |
|---|---|---|---|
| `plaza` | plaza | Town Plaza | 40,36 |
| `well` | well | Town Well | 36,37 |
| `pond` | pond | Town Pond | 26,45 |
| `riverbank` | riverbank | Riverbank | 65,45 |
| `farm-field` | farm_field | Farm Fields | 15,72 |
| `pasture` | pasture | Pasture | 44,72 |
| `farmyard` | yard | Farmyard | 14,62 |
| `orchard` | orchard | Orchard | 56,62 |
| `woods` | woods | East Woods | 76,20 |
| `east-meadow` | meadow | East Meadow | 76,58 |

Place IDs (buildings + POIs) are static and seed-independent
(`TOWN_PLACE_IDS`, 43 places). All place tile targets are reachable from the
plaza spawn (tested).

### Pathfinding (`pathfinding.ts`)

`GridPathfinder.findPath(startTile, goalTile): number[] | null`:

- 8-directional movement on the tile grid; water (0) and building (7) tiles are
  blocked. Diagonal steps are forbidden when either orthogonal neighbor is
  blocked (no corner cutting).
- Weighted A* with tile costs above (step cost = destination tile cost × 1 for
  orthogonal, × √2 for diagonal), octile heuristic using the cheapest tile cost
  (0.6) so it stays admissible/consistent. Deterministic tie-break by
  `(f, h, tileIndex)`; fixed neighbor order `E,W,S,N,NE,NW,SE,SW`
  (orthogonals then diagonals). Reusable typed-array scratch buffers, no allocation except the
  returned path. Returns tiles excluding the start (empty when already there),
  `null` when unreachable/blocked.
- `paths` are transient (`ResidentMotion`/`AnimalMotion`, `persist:false`):
  after a snapshot restore each agent recomputes its path from its current tile
  and goal. A* prefers roads/plaza/bridge due to their lower cost.

### `map` event payload

Sent on every join via `ctx.emitTo(sessionId, "map", buildTownMapPayload(map))`
(fresh copy per call; ~21.6 KB for the default map):

```jsonc
{
  "game": "town", "space": "default", "width": 80, "height": 80, "seed": 7377360,
  "tiles": [ /* 6400 row-major tile codes */ ],
  "biomes": { "0": "water", "1": "grass", ... },
  "legend": { "2": { "name": "road", "walkable": true, "cost": 0.6 }, ... },
  "buildings": [{ "id": "home-01", "type": "home", "name": "Cedar Cottage",
                  "x": 4, "y": 4, "w": 6, "h": 5, "door": { "x": 6, "y": 8 } }, ...],
  "pois": [{ "id": "plaza", "type": "plaza", "name": "Town Plaza", "x": 40, "y": 36 }, ...],
  "places": [{ "id": "home-01", "kind": "building", "type": "home",
               "name": "Cedar Cottage", "tileX": 6, "tileY": 8 }, ...],
  "spawn": { "x": 41, "y": 41 },
  "river": { "x0": 67, "x1": 70 },
  "bridge": { "x0": 67, "x1": 70, "y0": 38, "y1": 39 }
}
```

### `content` event payload

Sent on every join (`ctx.emitTo(sessionId, "content",
buildTownContentPayload(...))`): `game: "town"`, `roles` (17 entries: id,
label, category, workplaceId, wakeMinute, bedMinute, shift, weekendShift,
school), `residents` directory (id, name, role, ageGroup, homeId, workplaceId,
household), `activities` (13 codes), `goals` (16 codes), `aiActions` (9),
`animalSpecies` (11: id, label, wild, baseCount, prey, nocturnalHunter),
`animalBehaviors` (11), `weatherKinds` (4), `phases` (4), `places` (43: id, kind,
type, name, door), `counts` `{ residents, wildlife, domestic }`, `ticksPerDay:
2400`, `commands` catalog (`move`, `say` with descriptions/payload hints).

## Residents (`planner.ts`, `content.ts`, `brains.ts`)

### Roster & profiles

- **Count**: default 50, configurable 1..200 (`TOWN_RESIDENT_COUNT` or
  `createTownGame({ residentCount })`).
- **Ids / names**: `r01..rNN`; distinct full names drawn deterministically from
  `FIRST_NAMES` (40) × `LAST_NAMES` (25) shuffled with `mulberry32(seed ^
  0x9a11f00d)` (deterministic, same for a seed).
- **Homes**: 18 homes (`home-01..home-18`). Household distribution:
  `base = floor(count/18)`, `rem = count % 18`; homes `0..rem-1` get `base+1`
  residents, the rest `base` (for 50: 14 homes × 3, 4 homes × 2;
  `household = homeIndex + 1`). Residents spawn at their home door tile and
  start asleep (`sleeping`/`sleep`, `brain: "bt"`, `indoor: true`).
- **Roles** (`ResidentRole`, 17): farmer, baker, fisher, shopkeeper, merchant,
  tavern_keeper, guard, doctor, teacher, carpenter, smith, clerk, tailor,
  stablehand, student, child, retiree. `ROLE_TEMPLATE` is a fixed 50-slot
  interleaved list (farmer 8, baker 2, fisher 2, shopkeeper 2, merchant 2,
  tavern_keeper 2, guard 4, doctor 1, teacher 2, carpenter 2, smith 2, clerk 2,
  tailor 1, stablehand 1, student 6, child 5, retiree 6); resident `i` gets
  `ROLE_TEMPLATE[i % 50]` (counts > 50 cycle; counts < 50 take the prefix,
  which is role-diverse).
- **Age groups**: child (children), teen (students), elder (retirees), adult
  (workers). Movement speed factor child 0.85, teen 0.95, adult 1.0, elder 0.75
  of `RESIDENT_STEP = 0.6` tiles/tick (≈1 tile per game minute).
- **Workplaces**: `farmer → farm-field`, `fisher → riverbank`, `baker →
  bakery`, `shopkeeper → shop`, `merchant → market`, `tavern_keeper → tavern`,
  `guard → guard-post`, `doctor → clinic`, `teacher → school`, `carpenter →
  carpentry`, `smith → smithy`, `clerk → town-hall`, `tailor → tailor`,
  `stablehand → stable`, `student → school` (age 13–19), `child`/`retiree →
  null`.

### Role schedules (game minutes; `+shiftOffset` ±10 min on start/end)

| Role | Weekday shift (lunch) | Weekend shift | Wake | Bed | Outdoor work | Tavern dinner chance |
|---|---|---|---|---|---|---|
| farmer | 06:00–17:00 (12:00–13:00) | 07:00–11:00 | 05:00 | 21:30 | yes | 0.15 |
| baker | 05:00–13:00 (09:00–09:40) | 05:00–10:00 | 03:45 | 20:30 | no | 0.10 |
| fisher | 06:00–14:00 (11:30–12:10) | off | 05:15 | 21:00 | yes | 0.25 |
| shopkeeper | 09:00–18:00 (12:30–13:10) | 10:00–14:00 | 07:00 | 22:30 | no | 0.20 |
| merchant | 08:00–16:00 (12:00–12:40) | 08:00–14:00 | 06:30 | 22:00 | no | 0.25 |
| tavern_keeper | 11:00–21:00 (15:00–16:00) | 14:00–22:00 (18:00–18:40) | 08:00 | 23:00 | no | 0.60 |
| guard | 07:00–19:00 (12:00–13:00) | 07:00–19:00 (12:00–13:00) | 06:00 | 22:00 | no | 0.35 |
| doctor | 08:00–18:00 (12:00–12:40) | 09:00–13:00 | 06:30 | 22:30 | no | 0.15 |
| teacher | 08:00–15:00 (12:00–12:40) | off | 06:30 | 22:00 | no | 0.20 |
| carpenter | 08:00–17:00 (12:00–12:40) | off | 07:00 | 22:00 | no | 0.30 |
| smith | 08:00–17:00 (12:00–12:40) | off | 06:45 | 22:00 | no | 0.30 |
| clerk | 08:30–17:00 (12:00–12:40) | off | 07:00 | 22:00 | no | 0.20 |
| tailor | 09:00–17:30 (12:00–12:40) | off | 07:00 | 22:00 | no | 0.20 |
| stablehand | 06:30–16:00 (12:00–12:40) | 07:00–11:00 | 05:45 | 21:30 | no | 0.30 |
| student | school 08:30–14:30 (lunch 12:00–12:40) | off | 06:45 | 22:00 | no | 0 |
| child | school 09:00–12:00 (lunch at home) | off | 07:00 | 20:30 | no | 0 |
| retiree | no work | — | 06:30 | 21:00 | no | 0.30 |

Personal offsets (deterministic from `seed`, resident id hash): wake ±15 min,
bed −15..+20 min, shift start/end ±10 min. Dinner window is
`dinnerStartMin..+60` (18:00 for most, 17:30 retirees, 19:00 tavern keepers).
Breakfast window = `wake..wake+40 min`. Lunch window comes from the active
shift/school; generic lunch window for non-working residents is 12:00–13:00.
Social windows are derived per category (workers after shift/dinner, students
after school/evening, children after lunch, retirees mid-morning/afternoon/early
evening) and end before bed.

### Needs (`ResidentNeeds`, integers 0..100)

Initial: hunger 82, thirst 80, energy 92, social 70, hygiene 88. Values stored
as integers; fractional decay accumulates in transient `ResidentMotion.acc*`
buffers (`Math.trunc` carry; reset after restore).

| Need | Awake per tick | Sleeping per tick | Notes |
|---|---|---|---|
| hunger | −0.06 | −0.02 | +48 home meal, +55 tavern, +38 bakery, +42 packed lunch, +45 AI eat |
| thirst | −0.065 | −0.03 | +22 with any meal, +45 drink |
| energy | −0.055 | +0.11 | +0.25/tick while `resting` |
| social | −0.028 | −0.005 | active socializing/social-venue shelter +0.14/tick, +0.06 more with company at the same place; awake indoor co-location with other residents (not at work/school) +0.02/tick; social encounter +5 immediately for both participants |
| hygiene | −0.03 | −0.008 | +62 per wash (morning routine or urgent) |

Urgent thresholds: hunger ≤ 22, thirst ≤ 22, hygiene ≤ 28, social ≤ 18
(daytime, not raining), energy ≤ 8 (nap). Nap sleep ends once energy ≥ 40 if
outside the bedtime window. Durations: eating 12 ticks, drinking 6, washing 12,
shopping 20, resting 40 (rest once per 400 ticks, only before bed−60 min).
Residents never die from neglected needs; urgent branches keep needs bounded.

**Wellbeing balance (multi-day stability)**:

- **Social** decays ~46 points per day (awake 15h × 2.8/h + sleep ≈ 4.5). It is
  restored by: active `socializing` (net +0.112/tick alone, +0.172/tick with
  company at the same place; planned social time stops at social ≥ 92),
  `sheltering` at an indoor social venue (tavern/library) which counts as
  socializing for needs and encounter events, awake indoor co-location with
  other residents (family meals/evening at home, errands, not while
  working/studying; +0.02/tick, so the decay slows but does not stop), tavern
  meals (+5), and social encounter events (+5 for both participants). A
  typical 2h evening social session offsets ~30-35 points, with company,
  co-location and encounters covering the rest; social stays roughly 45-90
  across clear days, rainy stretches and weekends instead of drifting to zero.
- **Hygiene** decays ~52 points per day. Every resident with hygiene `< 86`
  washes at home once each morning (`wake .. wake+50min`, before breakfast;
  +62), which offsets daily decay and keeps hygiene in a healthy ~40-100 band
  with natural daily variation; the urgent wash (≤ 28) is a safety net.
- **Hunger/thirst/energy** keep their original cycles (meals, drinks, sleep):
  observed daytime averages hover around ~65-80 hunger, ~45-57 thirst, ~53-66
  energy with regular dips before meals/bed and occasional urgent overrides;
  they do not saturate.

### Behavior tree (`behavior-tree.ts`)

Engine semantics:

- Statuses: `success`, `failure`, `running`.
- `selector(children)`: first child not returning `failure` wins (short
  circuit). Empty selector fails.
- `sequence(children)`: fails on first failure, stops at running, succeeds if
  all succeed. Empty sequence succeeds.
- `condition(name, predicate)`, `action(name, fn)`, `inverter(child)`,
  `succeeder(child)`, `cooldown(child, ticks)`.
- **Reactive**: Selector/Sequence do not remember a running child between
  ticks; evaluation starts at the root every tick so higher-priority branches
  (urgent needs, weather, AI directives) preempt immediately. Actions keep
  progress in `ResidentState`/`ResidentMotion`.
- `cooldown`: while `ctx.tick < readyAtTick` returns `failure` without ticking
  the child; arms `readyAtTick = ctx.tick + cooldownTicks` only when the child
  returns `success`. `reset()` clears cooldowns.
- `tickBehaviorTree(root, ctx)`, `resetBehaviorTree(root)`.

Resident tree priority order (`RESIDENT_BEHAVIOR_TREE`, shared by all
residents, driven by per-tick context):

1. **Urgent hunger** (hunger ≤ 22): eat at nearest of home/tavern/bakery by
   tile distance; at night (sleep window) eat at home.
2. **Urgent thirst** (thirst ≤ 22): drink at nearest of home/well/tavern; at
   night drink at home.
3. **Sleep**: inside personal sleep window (`minute >= bed || minute < wake`),
   or continuing a nap (state sleep+goal sleep, energy < 40), or energy ≤ 8.
   Travels home; on arrival `sleeping`/`sleep`/home/indoor.
4. **Urgent hygiene** (hygiene ≤ 28): wash at home (+62; marks hygiene done for
   the day).
5. **Urgent social** (social ≤ 18, not night, not sleep window, not bad
   weather): socialize at a chosen social place.
6. **Bad-weather shelter**: rain/storm and the current schedule is not an
   indoor activity (see `scheduleIsIndoor`: sleep, morning wash, breakfast/
   lunch/dinner windows, shift/school at a building are indoor; outdoor work
   and leisure/social/commute/errands are not). Picks an indoor social venue:
   children go home, students go to the library, adults/retirees/workers go to
   the nearest of tavern/library. Stays `sheltering` indoors until the weather
   clears; emits a `shelter` event on arrival (resident cooldown 40, global
   cooldown 40). `sheltering` at the tavern/library counts as socializing for
   social need gain and social encounter events, so rainy stretches become
   indoor social time instead of isolated idling.
7. **Morning wash**: `wake..wake+50min`, hygiene < 86, not yet washed today;
   wash at home (+62 hygiene, 12 ticks, marks hygiene done for the day). Runs
   before breakfast/work and is treated as indoor by the weather check.
8. **Breakfast**: in `wake..wake+40`, hunger < 86, not yet eaten breakfast
   today; sticky once goal `breakfast`. Home, +48 hunger (+22 thirst), 12 ticks.
9. **Work / school** (when shift/school active): inner selector:
   - **Lunch break**: within shift/school lunch window, hunger < 86, not yet
     lunch today; sticky goal `lunch`. Workers have a 40% chance per day
     (`hashRoll < 0.4`) to walk to the nearest of tavern/bakery/home if it is
     within 8 tiles of the workplace; otherwise (and for students) packed lunch
     at the workplace/school (+42 hunger, +22 thirst, 12 ticks).
   - **Work / school**: travel to workplace (or school). On arrival:
     `working`/`work` for workers, `studying`/`school` for students/children,
     `indoor = building`. Emits a `work` event on arrival transitions
     (resident/global cooldown 8 ticks). A shift is active from
     `start - commuteLead` until `end`, where
     `commuteLead = tileDistanceToWorkplace * 1.3 + 8` game minutes (≈1
     tile/min at 0.6 tiles/tick), or while committed to goal `work`/`school`/
     `lunch`. Workplaces at outdoor POIs (`farm-field`, `riverbank`) are not
     indoor, so rain sends farmers/fishers to shelter.
10. **Lunch (generic)**: 12:00–13:00, hunger < 86, no active shift/school and
    not yet lunch today; home lunch 80% / tavern 20% (not children); sticky goal
    `lunch`.
11. **Dinner**: in dinner window, hunger < 88, not yet dinner today, sticky
    goal `dinner`. Role `tavernDinnerChance` (children/students 0) chooses the
    tavern, otherwise home. +48/+55 hunger (+22 thirst; tavern also +5 social).
12. **Errands/shopping**: deterministic daily preference (1/3 of days, hash of
    seed+resident+day), in errand window (workers/students after shift/school
    from max(15:00, end+5) to 17:30; off-day/retirees 10:00–16:00/10:30–16:00;
    children never). Picks shop/market/bakery/tailor by hash; `shopping` 20
    ticks at the door.
13. **Social (planned)**: inside a free-time social window, social need < 92,
    not bad weather. Social place chosen by category/day/4h-block hash
    (`plaza`, `tavern`, `pond`, `orchard`, `library`, `home`). On arrival
    `socializing`/`socialize`.
14. **Daytime rest**: outside sleep window, before bed−60 min, energy < 35,
    at least 400 ticks since last rest: go home, `resting` 40 ticks (+10 energy
    via +0.25/tick).
15. **Leisure**: place chosen by category/day/4h-block hash (`home` biased to
    75% in the last 2h before bed); travel then `leisure`/`leisure`.
16. **Wander** fallback: cycles plaza/pond/orchard/home (2h blocks).

Every action goes through `travelToPlace`/`goToPlace`: while traveling the
state is `commuting` with the goal/place set; on arrival the state switches to
the activity and `indoor = (place.kind === "building")`. Travel speed is 0.6
tiles/tick × age factor; movement steps to tile centers via A* path
(`advanceAlongPath`).

**Social encounters & company**: while a resident is `socializing` (or
`sheltering` at an indoor social venue — tavern/library), if another resident
is within `SOCIAL_COMPANY_RADIUS = 3` tiles (spatial query), the resident has
not emitted a social event in the last 400 ticks and global cooldown 25 ticks +
event budget allow, a `town-event` kind `social` is emitted with both names,
`TownStats.socialEncounters` increments, and **both participants immediately
gain +5 social**. Company also adds +0.06/tick social while socializing-like
when at least one other awake non-commuting resident shares the same place
(computed once per tick from `ResidentState.placeId` occupancy); awake
non-working/non-studying residents sharing an indoor place get +0.02/tick
co-location (slows decay). The base socializing gain itself does not require
company.

**Meals**: `eatAtPlace` patches hunger/thirst, sets `busyUntilTick = tick+12`
(`eating`), increments `TownStats.meals`, and emits a `meal` event (global
cooldown 18, budget). While busy (`busyUntilTick > tick`) the resident does not
run the BT; after busy ends the tree re-evaluates (sticky meal goals guarantee
the resident completes the trip even if the window closes mid-walk).

## Animals (`planner.ts`, `systems.ts`, `content.ts`)

Default total 160 (100 wild + 60 domestic). Counts for arbitrary
`wildlifeCount`/`domesticCount` are allocated proportionally to the base counts
by largest remainder with stable species-order tie-break
(`allocateSpeciesCounts`). Entity kind = species name; all animals use the same
`"default"` space.

| Species | Wild | Base count (default) | Speed / flee | Decision ticks | Flee radius | Hunt radius / prey / cooldown |
|---|---|---|---|---|---|---|
| deer | yes | 22 | 0.24 / 0.40 | 80–200 | 5 (people, fox/wolf) | — |
| rabbit | yes | 34 | 0.20 / 0.36 | 50–140 | 4 (people, fox/wolf) | — |
| fox | yes | 10 | 0.24 / 0.34 | 70–160 | — | 9 / rabbit, chicken / 900 (any time) |
| wolf | yes | 6 | 0.28 / 0.36 | 80–190 | — | 11 / deer, rabbit / 900 (dusk/night only: 19:00–06:00) |
| bird | yes | 28 | 0.36 / 0.55 | 35–110 | 3 (people, fox/wolf) | — |
| dog | no | 10 | 0.28 / 0.34 | 30–70 | — | follows owner (home door patrol otherwise) |
| cat | no | 14 | 0.16 / 0.28 | 70–180 | — | — |
| cow | no | 8 | 0.08 / 0.12 | 140–300 | — | — |
| sheep | no | 12 | 0.10 / 0.16 | 110–260 | — | — |
| chicken | no | 12 | 0.08 / 0.20 | 35–90 | — | — |
| horse | no | 4 | 0.18 / 0.26 | 100–220 | — | — |

(Speeds are tiles/tick.)

- **Habitats / zones**: deer and wolves spawn in east-bank woods (`x >= 74`);
  rabbits and birds in grass/forest tiles; foxes in the south fringe/orchard/
  farm edge/west edge; dogs at an owner's home door (owner chosen from
  non-child residents, stride 7); cats at home doors (round-robin homes); cows
  and sheep on pasture tiles; chickens on the farmyard yard tiles (`x12..17,
  y60..63` around `(14,62)`); horses on pasture tiles near the stable.
- **Behavior loops**: each animal has a transient `AnimalMotion` with a path,
  decision timer, flee/hunt timers and target. Normal decisions choose a
  species-specific destination (cows/sheep/horses pick a nearby tile **of tile
  code 6 (pasture)** within 4–5 tiles so livestock stay in the pasture;
  chickens/cats/dogs/rabbits/birds wander near their home anchor; deer/wolves
  pick east-bank habitat; foxes wander near their home anchor). Idle choices
  set `resting` (cats sleep at night; birds/wolves rest at night). While
  moving behavior labels include `grazing`, `wandering`, `pecking`,
  `patrolling`, `following` (dog following owner within 2.2 tiles; dogs rest
  near home at night), `herding`.
- **Fleeing**: prey check every `12 + eid % 7` ticks for species with
  `fleeRadius > 0` (deer, rabbit, bird); a fox/wolf (or resident/visitor for
  these prey) within flee radius triggers a flee path away from the threat
  (35 ticks, flee speed, `fleeing`). Chickens do not flee.
- **Hunting**: a predator checks every `50 + eid % 19` ticks if
  `huntReadyTick <= tick`, it has not hunted today (`lastHuntDay !== day`),
  and (for wolves) it is dusk/night. With 35% hash gate it picks the nearest
  prey in its prey list within `huntRadius` (spatial query), then chases
  (repath every 10 ticks, speed × 1.15). Within 1.15 tiles it catches: the
  prey entity is destroyed, `AnimalMotion.busyUntilTick = tick + 40` (predator
  eats), `huntReadyTick = tick + cooldown`, `lastHuntDay = day`, a `town-event`
  kind `hunt` is emitted (`predator`, `prey`, entity ids, `"A fox caught a
  rabbit."`), and `TownStats.hunts` increments. Chases are abandoned if prey
  disappears, leaves the radius (> 18 tiles away, species mismatch), the wolf's
  hunting window ends, or the path is unreachable.
- **Restocking**: at a day change (`clock.day > runtime.lastRestockDay`), for
  each species whose live count is below its base count, spawn up to 2 animals
  (wild or domestic) at deterministic habitat tiles / home doors, capped at the
  base count, emit one `restock` town-event, and refresh `TownStats` counts.
  `TownRuntime.lastRestockDay` is initialized to the current day on a
  restore/offline jump, so no restock burst happens immediately after restoring
  a snapshot.
- **Population outcome (default seed, 50 residents + 160 animals)**: day 1 has
  ~5–6 hunts; after 24h: ~96–97 wildlife, 59–60 domestic; day-2 restock returns
  missing animals up to base. Species never explode above base and do not
  vanish in normal play (tested over two days).

## Components (`games/town/components.ts`)

All values are plain JSON. `replicated: true` components are sent to every
session that can see the entity; `persist: true` components are stored in
snapshots. `TownRuntime`, paths/motions, visitor intents and AI stats are
transient (`persist: false`).

| Component | Shape | replicated | persist | Notes |
|---|---|---|---|---|
| `ResidentInfo` | `{ id, name, role, ageGroup, homeId, workplaceId: string\|null, household }` | true | true | persistent identity |
| `ResidentState` | `{ activity, goal, placeId: string\|null, brain: "bt"\|"ai", indoor: boolean }` | true | true | `activity`/`goal` from enums above; `placeId` target/current place |
| `ResidentNeeds` | `{ hunger, thirst, energy, social, hygiene }` (0..100 ints) | true | true | |
| `ResidentDirective` | `{ action, target: string\|null, reason, issuedTick, untilTick }` | true | true | present only while an AI directive is active; expiry = `tick + ttlTicks` |
| `ResidentMotion` | offsets, path/pathPos/destTile/destKey, busyUntilTick/busyAction, need accumulators, daily meal/errand/wash flags, event cooldowns, aiAppliedKey | false | false | lazily rebuilt after restore |
| `VisitorInfo` | `{ name }` (participant key) | true | true | visitor avatar identity |
| `VisitorIntent` | `{ dx, dy }` | false | false | transient movement input, cleared on leave |
| `AnimalInfo` | `{ species, wild, homeId, ownerResidentId: string\|null }` | true | true | |
| `AnimalState` | `{ behavior }` (11 codes: grazing, wandering, resting, fleeing, hunting, eating, following, patrolling, pecking, herding, sleeping) | true | true | |
| `AnimalMotion` | homeTile, path/dest, decision/flee/hunt timers, targetEid/targetTile, lastHuntDay, busyUntilTick | false | false | lazily rebuilt after restore |
| `TownClock` | `{ day, minuteOfDay, phase, weekday }` | true | true | world singleton |
| `TownWeather` | `{ kind: "clear"\|"overcast"\|"rain"\|"storm" }` | true | true | world singleton |
| `TownStats` | `{ residents, wildlife, domestic, hunts, socialEncounters, meals }` | true | true | world singleton |
| `TownAIStats` | `{ enabled, assigned, requests, ok, invalid, errors, fallbacks, avgLatencyMs }` | true | false | world singleton; updated by `TownAIService`; reset to zeros on restore |
| `TownRuntime` | `{ eventBudget, lastEventTick: Record<string, number>, lastRestockDay }` | false | false | server-only scratch, lazily ensured |

Entity kinds:

- `world` — global singleton (no transform): `TownClock`, `TownWeather`,
  `TownStats`, `TownAIStats`, `TownRuntime`.
- `resident` — transform + `ResidentInfo`, `ResidentState`, `ResidentNeeds`,
  optional `ResidentDirective`; transient `ResidentMotion`.
- `<species>` (`deer`, `rabbit`, `fox`, `wolf`, `bird`, `dog`, `cat`, `cow`,
  `sheep`, `chicken`, `horse`) — transform + `AnimalInfo`, `AnimalState`;
  transient `AnimalMotion`.
- `visitor` — transform + `VisitorInfo`; transient `VisitorIntent`; owned by
  the participant (`ownerKey = participantKey`).

Default total entities on a fresh world: `1 + 50 + 160 = 211` (plus visitor
entities when participants join).

## Systems (`systems.ts`)

Executed in order every tick after queued commands:

1. `clockSystem`: resets `TownRuntime.eventBudget = 4`, ensures `TownAIStats`,
   writes `TownClock`/`TownWeather` from pure tick functions and emits
   `town-day` (day change), `town-phase` (phase change), `town-weather` (kind
   change) only on change.
2. `residentSystem`: for each resident in ascending entity id: ensure motion;
   expire/remove `ResidentDirective` past `untilTick` (reset brain to `bt`,
   clear busy); update needs; if busy skip (keeps state); else run AI directive
   (`brain: "ai"`) or the behavior tree (`brain: "bt"`); advance along path;
   social encounter event check.
3. `animalSystem`: daily restock check, resident lookup for dog owners, then
   for each animal in ascending id: busy check, prey flee check, predator
   chase/hunt, normal decision, advance along path; refresh `TownStats` when a
   hunt/restock changed populations.
4. `visitorSystem`: for each `VisitorIntent` with non-zero direction, move
   `VISITOR_STEP = 0.7` tiles/tick scaled by intent length (≤1), with tile
   circle collision (`VISITOR_RADIUS = 0.28`) and axis slide.

## Participant lifecycle & commands (`commands.ts`, `index.ts`)

- `onJoin(ctx, session)`: always emits `map` and `content` to the session. If
  the session is already bound (reconnect / restored `ownerKey`), nothing else
  happens. Otherwise spawns a `visitor` entity at a deterministic plaza offset
  (index = number of existing `visitor` entities) and calls
  `ctx.bindEntity(sessionId, eid)`.
- `onLeave`: clears `VisitorIntent` to `{dx:0, dy:0}`; the visitor entity stays
  in the world (reconnect re-binds it; position persists).
- Commands (also listed in `content.commands`):
  - `move` `{ dx: number, dy: number }` (finite; vector clamped to length ≤ 1;
    malformed payloads ignored). Sets the visitor's intent; collision keeps
    visitors out of water/buildings/out of bounds (axis slide on obstacles).
  - `say` `{ text: string }` — trimmed, control characters stripped, 1..120
    chars, otherwise ignored. Broadcasts `chat` event
    `{ from: participantKey, entityId, text }` to all sessions.
  - Protocol-level `commandResult` acknowledgements work as usual when
    `requestId` is supplied. Residents/animals are server-driven and cannot be
    commanded directly.

## Events

All events are transient and delivered attached to the session's next `state`
message. `town-event` payloads include `kind`, `text`, `tick`, plus
kind-specific fields; only 4 `town-event`s can be emitted per tick
(`MAX_TOWN_EVENTS_PER_TICK`) and per-kind cooldowns suppress chatter.

| Event | When | Payload |
|---|---|---|
| `map` | every join (to that session) | map payload above |
| `content` | every join (to that session) | content payload above |
| `town-day` | day increments | `{ day, weekday }` |
| `town-phase` | night↔dawn↔day↔dusk change | `{ phase, day, minuteOfDay }` |
| `town-weather` | weather kind change | `{ kind, day, minuteOfDay }` |
| `town-event` kind `work` | resident starts/returns to work or school | `{ kind, text, tick, residentId, residentName, placeId }` (cooldown 8) |
| `town-event` kind `meal` | resident starts eating breakfast/lunch/dinner/snack | `{ kind, text, tick, residentId, residentName, placeId }` (cooldown 18) |
| `town-event` kind `social` | two residents near each other while socializing or sheltering at tavern/library | `{ kind, text, tick, residentId, residentName, otherResidentId, otherResidentName, placeId }` (global cooldown 25, resident 400; both participants gain +5 social) |
| `town-event` kind `shelter` | resident arrives at shelter during rain/storm | `{ kind, text, tick, residentId, residentName, placeId }` (cooldowns 40) |
| `town-event` kind `hunt` | predator catches prey | `{ kind, text, tick, predator, prey, predatorEntityId, preyEntityId }` |
| `town-event` kind `restock` | daily restock spawned animals | `{ kind, text, tick, count }` |
| `chat` | `say` command | `{ from, entityId, text }` |

Example texts: `"Mira Pryce started a shift at General Store."`, `"Lena Riverton
is having lunch at The Hearth Tavern."`, `"Tessa Ashford and Freya Grove
chatted at Town Plaza."`, `"Freya Grove took shelter at The Hearth Tavern from
the rain."`, `"A fox caught a rabbit."`, `"3 animals returned to the town wilds
and farms."`.

## External AI brain bridge (`ai.ts`)

Default: every resident uses the deterministic behavior tree
(`ResidentState.brain === "bt"`). Setting `TOWN_AI_BASE_URL` enables
`TownAIService` in `main.ts` for town worlds and assigns the residents named by
`TOWN_AI_RESIDENTS` to the external model. Residents not assigned stay on BT.

### AI environment variables

| Env | Values / range | Default | Notes |
|---|---|---|---|
| `TOWN_AI_BASE_URL` | `http://` or `https://` URL | unset/empty = disabled | OpenAI-compatible **API base** (e.g. `http://127.0.0.1:11434/v1`); `/chat/completions` is appended. A trailing `/chat/completions` is stripped/normalized. |
| `TOWN_AI_API_KEY` | string | unset | optional Bearer token; sent only in `Authorization` header; never logged/stored in stats/errors |
| `TOWN_AI_MODEL` | non-empty ≤120 chars | `gpt-4o-mini` | model name |
| `TOWN_AI_RESIDENTS` | `none`, `all`, or comma-separated resident ids/names | `none` | case-insensitive match against `ResidentInfo.id` or `ResidentInfo.name`; entries separated by commas (names may contain spaces); unknown entries are warned and ignored |
| `TOWN_AI_INTERVAL_MS` | integer `10..3600000` | `3000` | polling interval wall-clock ms per assigned batch |
| `TOWN_AI_TIMEOUT_MS` | integer `10..600000` | `5000` | per-request timeout ms |
| `TOWN_AI_MAX_CONCURRENCY` | integer `1..64` | `4` | max in-flight requests per service |
| `TOWN_AI_TEMPERATURE` | finite `0..2` | `0.2` | sampling temperature |

`parseTownAIConfig(env)` validates eagerly; error messages never echo the API
key or raw base URL. `describeTownAIConfig(config)` returns a secret-free
summary (`enabled, model, residents, intervalMs, timeoutMs, maxConcurrency,
temperature, baseUrlConfigured, apiKeyConfigured`) used in logs.
`resolveResidentSelection(world, spec)` returns `{ eids, unknown }`; if no
resident matches, the service still starts logically but warns and issues no
requests (all residents remain on BT). `apiKey` is `null` when unset/empty.

### Service lifecycle (`TownAIService`)

`new TownAIService({ config, world, worldId?, fetchImpl?, now?, logger?,
autoSchedule?, directiveTtlTicks?, tickRate?, setIntervalFn?, clearIntervalFn?,
setTimeoutFn?, clearTimeoutFn? })` — all timers/fetch/clock injectable for tests
(`autoSchedule: false` disables the interval; call `poll()` manually and
`await whenIdle()`).

- `start()`: idempotent; marks running, syncs `TownAIStats` (`enabled: true,
  assigned`), logs secret-free start config, warns for unknown resident entries
  and for zero matches, then (if `autoSchedule` and assigned > 0) starts the
  interval timer calling `poll()`. Calling after `dispose()` throws.
- `poll()`: round-robin cursor over assigned residents, skipping in-flight or
  vanished residents, launching requests until `maxConcurrency` in-flight or a
  full scan.
- `stop()` (async, idempotent) / `dispose()` (`stop` + forbids restart):
  clears the timer, aborts all in-flight `AbortController`s, awaits settled
  requests, clears in-flight state, syncs `TownAIStats.enabled = false`. A
  generation counter invalidates any late/late-resolving result: results that
  complete after stop (or after an abort) are never applied and do not change
  stats.
- `whenIdle()`: awaits currently in-flight requests (testing helper).
- `getStats()` returns a copy including counters, `avgLatencyMs`,
  `totalLatencyMs`, `completed`; `TownAIStats` (world component, replicated,
  transient) mirrors the counters without latency totals.
- Directive TTL default:
  `directiveTtlTicks = max(2, round(intervalMs / (1000 / tickRate) * 2))` (at
  default 3000 ms & 20 tps = 120 ticks).

### Observation & request

Each request captures a compact observation at launch (in the service, off the
simulation tick) and POSTs JSON to `${baseUrl}/chat/completions`:

```jsonc
// Request body
{
  "model": "gpt-4o-mini",
  "messages": [
    { "role": "system", "content": "<TOWN_AI_SYSTEM_PROMPT>" },
    { "role": "user", "content": "<observation JSON string>" }
  ],
  "temperature": 0.2,
  "max_tokens": 120,
  "stream": false
}

// Observation JSON (user message content)
{
  "tick": 120, "day": 1, "time": "08:12", "phase": "day", "weather": "clear", "weekday": 0,
  "resident": {
    "id": "r01", "name": "Lena Riverton", "role": "farmer", "ageGroup": "adult",
    "activity": "commuting", "goal": "work", "placeId": "farm-field", "indoor": false,
    "homeId": "home-01", "workplaceId": "farm-field",
    "needs": { "hunger": 74, "thirst": 71, "energy": 88, "social": 62, "hygiene": 80 }
  },
  "position": { "x": 12, "y": 30 },
  "nearbyResidents": [{ "id": "r07", "name": "Wren Dunmore", "activity": "commuting" }],
  "validPlaces": ["bakery", "barn", "carpentry", "...all 43 place ids..."]
}
```

`nearbyResidents` = up to 5 other residents within 6 tiles sorted by distance
then id. `TOWN_AI_SYSTEM_PROMPT` asks for one strict JSON object and nothing
else, listing all allowed actions, default targets, reason length (<140) and
requiring targets from `validPlaces` (or a resident id/name for `socialize`).

### Response contract, validation & fallback

The assistant content (`choices[0].message.content` string or text parts;
legacy `choices[0].text`) is parsed as a single JSON object
(`parseAiDecision`):

```json
{ "action": "go_to", "target": "plaza", "reason": "enjoy the plaza" }
```

- Markdown fences (```` ```json ... ``` ````) are stripped; if there is prose
  around a single `{...}` the object is extracted. Must be a plain JSON object.
- `action`: required string, trimmed/lowercased, one of `go_to`, `eat`, `drink`,
  `sleep`, `work`, `socialize`, `wander`, `wait`, `shelter`.
- `target`: optional string/null; trimmed; ≤64 chars, no control characters;
  empty/null → `null`. `go_to` requires a non-null target.
- `reason`: optional string/null; control chars replaced by spaces, trimmed,
  truncated to 160 chars; non-string invalid.
- `validateDecisionTarget`: target must be a known place id (`TOWN_PLACE_IDS`);
  for `socialize` a resident id or full name (case-insensitive) is also
  accepted. Unknown target → invalid.
- Non-JSON/unparseable decision text, unknown action, invalid target, missing
  assistant content and unparseable response-envelope JSON count as `invalid`.
  Network/transport errors, timeouts (request race with `TOWN_AI_TIMEOUT_MS`
  and `AbortController`), non-2xx HTTP status and responses > 64 KiB count as
  `errors`. `requests` increments when a request is launched.
- On a valid decision, `applyAiDecision(world, eid, decision, { tick:
  world.tick, ttlTicks })` writes `ResidentDirective { action, target, reason,
  issuedTick, untilTick }`, sets `ResidentState.brain = "ai"` immediately and
  clears transient busy state so the next tick follows the directive.
  Accepting a decision increments `ok`.
- **Fallback**: the behavior tree always continues if there is no active
  directive. A failed/invalid request increments `fallbacks` only when the
  resident has no unexpired active directive at completion time. Expired
  directives are removed on the next tick and the resident resumes its BT with
  `brain: "bt"`. Requests run asynchronously off the tick; results are applied
  between steps using the current world tick. No unhandled rejections (timeout
  and abort races attach catches).

Directive action semantics (`brains.ts → runAiDirective`, while active and not
in a short busy action):

| Action | Behavior |
|---|---|
| `go_to` | Travel to target place; on arrival `leisure`/`ai`/target (indoor if building) |
| `eat` | Travel to target or nearest of home/tavern/bakery; on arrival `eating`/`ai`, +45 hunger (+22 thirst), 12-tick busy, once per directive (`aiAppliedKey`), counts as meal/event |
| `drink` | Travel to target or nearest of home/well/tavern; on arrival `drinking`/`ai`, +45 thirst, 6-tick busy, once per directive |
| `sleep` | Travel to target or home; on arrival `sleeping`/`ai` (energy restores via needs) |
| `work` | Travel to target or workplace (fallback plaza); on arrival `working`/`ai` |
| `socialize` | Target resident id/name → follow to within 2 tiles and `socializing`/`ai`; target place → socialize there; null/unknown resident → default social place |
| `wander` | Travel to target place or deterministic leisure place (hourly hash); `leisure`/`ai` |
| `wait` | Stop path; stay put with `leisure`/`ai` |
| `shelter` | Travel to target or the bad-weather venue (tavern/library nearest; library for students, home for children); on arrival `sheltering`/`ai` indoor |

While a directive is active, `ResidentState.brain` stays `"ai"`, `goal` is
`"ai"`, and the sticky BT branches do not run. Short busy timers (eat/drink)
still pause actions; after they finish the directive continues until expiry.

### Security & logging

- API key is read from env and only placed in the `Authorization: Bearer ...`
  request header. It is never included in `describeTownAIConfig`, service
  stats, `TownAIStats`, error strings returned/logged, or debug logs. Error
  text is truncated to 160 chars, `Bearer ...` patterns and any literal key
  occurrences are replaced with `[redacted]`. Raw prompts, observations and
  model responses are never logged (debug logs only outcome category/action,
  resident id, latency).
- Service logs: start (sanitized config, assigned count, TTL), unknown-resident
  warnings, zero-match warning, poll failure warnings, per-request debug logs.
- `main.ts` wires `TownAIService` only for town worlds: in single-world mode
  when `GAME=town` and `TOWN_AI_BASE_URL` is set, and in multi-world mode one
  service per `town` world sharing the parsed config. It logs the sanitized
  config summary, and stops/disposes all services before closing hosts on
  shutdown or startup/ops failures. If the base URL is unset it logs that town
  AI is disabled (BT only) and starts no service/timer. If configured but no
  resident matches, the service logs a warning and makes no requests.
- There is intentionally no runtime command to switch a resident's brain
  (avoiding unauthenticated control of NPCs); assignment is env-driven.
  `applyAiDecision`/`TownAIService` are exported for tests, the lab and future
  operator tooling.

## Persistence, determinism & offline evolution

- Persisted components: everything marked `persist:true` in the component
  table; transient `ResidentMotion`, `AnimalMotion`, `VisitorIntent`,
  `TownRuntime`, `TownAIStats` are omitted from snapshots.
- On restore (`WorldServer` constructs world from snapshot, `onCreate` is not
  called): residents/animals/visitors/world components come back exactly;
  motions/runtime are recreated lazily on the next tick; AI stats reset to
  zeros; a persisted active `ResidentDirective` (with absolute `untilTick`)
  survives and resumes, and expires when tick reaches `untilTick`.
  `VisitorIntent` resets (restored visitors stand still until a new `move`).
- Determinism: no `Math.random`, `Date.now` or wall-clock time in the game
  simulation; all randomness is deterministic hashing of tick/seed/ids.
  Two fresh runs with identical config/tick count produce identical snapshot
  entities (`tests/town/lifecycle.test.ts`). After snapshot restore, paths and
  fractional need accumulators are reset, so continuation is behaviorally close
  to (not byte-identical with) an uninterrupted run: clock/weather/counts exact,
  goal/place agreement high (test asserts ≥ 8/12 with 12 residents), needs
  evolve normally.
- Offline (`advanceOffline` → `advanceTownOffline(world, context, seed)`, used
  by `WorldHost` `OFFLINE_CATCHUP=1` default): closed-form, no events, no
  per-tick replay. Sets `TownClock` and `TownWeather` to `toTick`, drops
  `TownRuntime` (so the next tick initializes `lastRestockDay` to the current
  day — no restock burst), removes expired `ResidentDirective`s (brain back to
  `bt`), and removes transient motion components so the next tick re-plans.
  Resident needs/positions and animal positions pause while offline; no hunts
  or meals occur offline. A capped jump of days is O(residents+animals), no
  loops.
- Snapshot size for the default world is ~55 KB (~34% smaller with 0 animals:
  ~21 KB for 50 residents). `validateSnapshot`/fail-fast persistence rules are
  unchanged kernel behavior.

## Performance reference

Measured in this repo on Node 22, 20 tps, single process, no client
(see `tests/town/perf.test.ts` for non-flaky ceilings):

| Scenario | Ticks | ms/tick | Entities | Snapshot bytes |
|---|---|---|---|---|
| default 50 residents + 100 wild + 60 domestic | 1000 | ~0.51 | 207 (after 5 hunts) | ~54.7 KB |
| default 50 residents + 160 animals (full day) | 2400 | ~0.47 | 209 | ~55.0 KB |
| 50 residents only | 2400 | ~0.20 | 52 | ~21.3 KB |
| 200 residents (max) | 60 | ~0.52 | 202 | ~83.9 KB |

First full `state` message for a joining client with `viewRadius 128`
(including the attached `map`+`content` events): ~95 KB (map payload ~21.6 KB,
content payload ~16.4 KB, rest is entities). Snapshot after one full day:
~55 KB. Town tests (`tests/town/`): 8 files, 48 tests, ~2 s (with `tests/town-sim.test.ts`: 9 files, 55 tests, ~2.4 s).

## Client contract (for the future town web dashboard)

A client connects by WebSocket, sends protocol v2 `hello`, receives `welcome`
with its visitor `entityId`, then the first `state` (`full: true`) with `events`
containing `map` and `content` (keep those payloads; later joins/reconnects
receive them again). Recommended rendering/state use:

- **Map**: draw `width × height` grid from `tiles` using `legend[code]`
  (walkable/cost/name) and `biomes`; draw `buildings` rectangles (`x,y,w,h`)
  with a door marker at `door`; label `pois`/`places`.
- **Entities** (`state.upsert` / `state.remove` deltas, rebuild on `full`):
  - `kind === "world"` (no `transform`): `TownClock {day, minuteOfDay, phase,
    weekday}`, `TownWeather {kind}`, `TownStats {residents, wildlife, domestic,
    hunts, socialEncounters, meals}`, `TownAIStats {enabled, assigned, requests,
    ok, invalid, errors, fallbacks, avgLatencyMs}`.
  - `kind === "resident"`: position `transform {x,y}`; `ResidentInfo` (id,
    name, role, ageGroup, homeId, workplaceId, household); `ResidentState`
    (`activity`, `goal`, `placeId`, `brain`, `indoor`) for labels/animations
    (e.g. sleeping Z, speech bubble for socializing, rain shelter icon when
    `activity === "sheltering"`, AI badge when `brain === "ai"` or
    `ResidentDirective` present); `ResidentNeeds` bars (0..100);
    `ResidentDirective` tooltip (action/target/reason).
  - animal entities (any other spatial kind): `AnimalInfo {species, wild,
    homeId, ownerResidentId}` and `AnimalState {behavior}` — sprite species +
    behavior animation; `wild` distinguishes wildlife from livestock/pets.
  - `kind === "visitor"`: `VisitorInfo {name}` (own entity is
    `welcome.entityId`, transform updated as you move).
- **Events**: `town-weather`/`town-phase`/`town-day` for HUD banners;
  `town-event` (`kind`: work/meal/social/shelter/hunt/restock, `text` is
  display-ready); `chat` for messages; `map`/`content` for static setup.
- **Commands**: send `command` `move {dx,dy}` each tick/change to walk (visitor
  entity walks with collision, speed 0.7 tiles/tick); `say {text}` to chat.
  Optional `requestId` gives a `commandResult`.
- Whole town visibility: join with viewRadius 128 (server default) or larger;
  AOI still works if the operator lowers `VIEW_RADIUS`.

## Tests (`tests/town/`)

- `behavior-tree.test.ts` — engine semantics: selector/sequence short-circuit,
  conditions/actions/inverter/succeeder, cooldown arming/reset, reactive
  priority preemption.
- `map.test.ts` — determinism, tile coverage, river/bridge/pond, 33
  non-overlapping buildings with doors, all place doors reachable, pathfinding
  around water/buildings, road preference & bridge crossing, map payload,
  env parsing/validation, resident/animal planning, household/role/species
  counts, allocation helper.
- `residents.test.ts` — full simulated day with 50 residents (sleep → commute →
  work/school → lunch → social/leisure → dinner → sleep), needs recovery,
  weather shelter response, lunch/meal/social/work presence, bounded events,
  urgent-override tests (hunger/thirst/hygiene/energy), fresh-run determinism.
- `animals.test.ts` — species mix & configurable counts, movement/behaviors,
  walkable tiles, livestock/chicken/cat zones, hunting events/stats, two-day
  population stability, daily restock caps & stats/events.
- `ai.test.ts` — config parse/defaults/validation & secret-free describe,
  resident selection, decision parser (fences/strict validation), target
  validation, directive apply/expiry/snapshot persistence, service success
  path (request shape, observation fields, auth header, stats/component,
  logs), invalid/unknown/HTTP/reject/timeout fallbacks, concurrency &
  round-robin, stop abort/late-result invalidation, zero-match warning, real
  local HTTP server with interval timer.
- `lifecycle.test.ts` — join map/content/full state, viewRadius 128 and Infinity, multi-participant
  visibility, move/say commands & validation, collision at river, leave/reconnect
  without duplicate visitors, snapshot save/restore mid-day (no transient
  components, state equality, resumption, fresh-vs-restored tolerance),
  deterministic fresh runs, offline cap/clock/weather/no restock burst.
- `perf.test.ts` — 1000-tick default world run with error-free logs, full state
  and snapshot size bounds, 200-resident max config sanity.
- `wellbeing.test.ts` — 7-day scaled regression (24 residents, no animals, Mon-Sun
  incl. weekend and rainy days): social/hygiene stay healthy, hunger/thirst/
  energy vary without saturating, rainy-day shelter venues (adults at
  tavern/library, students at library, children at home), activity coverage,
  multi-day determinism.

## Limitations & future work

- Building interiors are abstracted to door tiles + `indoor` flag; no room
  layout, interior pathfinding or visitor entry interactions.
- No resident health/death, money/wallet/inventory, shopping purchases, crop
  growth, seasons, livestock products or predator attacks on residents; dogs
  follow owners but do not herd or defend; chickens do not flee or have a
  dedicated coop entity.
- Residents/animals do not collide with each other (they may overlap at doors
  or while socializing); visitors collide with terrain/buildings only.
- Schedules are compressed to a 120-second day at 20 tps; movement is 0.6
  tiles/tick (~1 tile per game minute) so travel fits meals/shifts. Weekend
  behavior is modeled via role weekend shifts/school off; no holiday calendar.
- External AI: one decision per interval per assigned resident; decisions are
  high-level directives (not free-form path/command control); TTL is fixed from
  interval/tickRate; prompt/response caching, token accounting and per-request
  cost limits are not implemented. AI-dependent state (`TownAIStats`) is
  transient; directives are persisted with absolute tick expiry. Runtime
  switching of a resident's brain is env-only.
- Offline evolution is coarse: clock/weather advance and expired directives are
  cleared, but needs/positions/animals pause (no population simulation while
  offline). Snapshot portability requires the same seed/count configuration.
- Map layout is an authored 80×80 plan; only terrain scatter is seed-driven.
- The headless town lab lives in `scripts/town-sim.ts` (see Headless
  simulation lab below); the town web dashboard is a separate follow-up lane;
  `createTownGame`, planners, map payloads, systems and AI service are exported
  for it.

## Headless simulation lab

`scripts/town-sim.ts` runs the real town game definition on `WorldServer`
without sockets for N simulated days, printing per-day and overall metrics and
optionally streaming a JSONL trace. It builds an isolated configuration via
`createTownGame({ seed, residentCount, wildlifeCount, domesticCount })`, so
`TOWN_*` environment variables do not affect the run. One silent observer
participant (`town-sim-observer`) is attached to capture emitted events and to
verify the join `map`/`content` payloads; the observer spawns one `visitor`
entity at the plaza (included in entity counts and snapshots) and uses AOI
radius 0 so per-tick observer frames stay small while metrics are read directly
from the world.

### Usage

```bash
# Human-readable per-day lines + final summary
# (defaults: 3 days, 50 residents, 100 wildlife, 60 domestic, seed 0x70a1d0)
pnpm exec tsx scripts/town-sim.ts --days 3

# One machine-readable JSON object on stdout (no progress lines)
pnpm exec tsx scripts/town-sim.ts --days 3 --json

# Write a JSONL trace (parent dirs created, file truncated)
pnpm exec tsx scripts/town-sim.ts --days 5 --record /tmp/town-trace.jsonl

# Small quick run for tuning/tests
pnpm exec tsx scripts/town-sim.ts --days 1 --residents 12 --wildlife 10 --domestic 8

# Help
pnpm exec tsx scripts/town-sim.ts --help
```

`pnpm sim:town` is the package-script alias for the same CLI. Invalid
arguments print an error + usage to stderr and exit `2`; runtime errors exit
`1`; success exits `0`. `--quiet` suppresses per-day lines (the final summary
is still printed); `--json` prints only the summary JSON object.

| Flag | Values / default | Notes |
|---|---|---|
| `--days` | `1..365`, default `3` | Simulated days (`TOWN_TICKS_PER_DAY = 2400` ticks/day at 20 tps) |
| `--residents` | `1..200`, default `50` | `residentCount` passed to `createTownGame` |
| `--wildlife` | `0..400`, default `100` | `wildlifeCount` passed to `createTownGame` |
| `--domestic` | `0..300`, default `60` | `domesticCount` passed to `createTownGame` |
| `--seed` | non-negative safe integer, default `DEFAULT_TOWN_SEED` (`0x70a1d0`) | Map scatter, names, routines, weather, spawns, restock |
| `--sample-every` | positive integer ticks, default `120` | Trace sample cadence and day-metric observation cadence (tick 0 and each day-end are also observed for day metrics) |
| `--record <path>` | path (non-empty, not starting with `--`) | Stream `meta` + `sample` JSONL lines; summary gains `tracePath` and `samples` |
| `--quiet` | flag | No per-day human lines |
| `--json` | flag | Print one JSON summary object only |
| `--help`, `-h` | flag | Print usage |

### Summary and per-day metrics

The runner returns `{ summary, dayMetrics, samples, tracePath? }`; the CLI
prints `formatSummary(summary)` (human) or `JSON.stringify(summary)`
(`--json`). `summary` includes:

- `gameId`, `seed`, `config: { residentCount, wildlifeCount, domesticCount }`,
  `days`, `ticksPerDay`, `ticks`, `tickRate`, `sampleEveryTicks`.
- Performance: `elapsedMs` and `msPerTick` (sum of `server.step()` time only —
  sampling, snapshots and trace writes are excluded; non-deterministic),
  `snapshotMs`, `snapshotBytes` (end-of-run snapshot), `entityTotal`,
  `entitiesByKind`, `residents`, `animals` (final `total`, `wildlife`,
  `domestic`, `wildBySpecies`, `domesticBySpecies`), `animalsMinMax` (per-tick
  min/max totals/wildlife/domestic across all days).
- Needs at the end of the final day: `needs: { avg, min, max }` per need
  (`hunger`, `thirst`, `energy`, `social`, `hygiene`).
- `activityCounts` (all 13 activity codes summed across all day observations),
  `activitiesSeen`, `events`, `totalEvents`, `needs`, `invariants`.
- `events` counts emitted `chat`, `town-day`, `town-phase`, `town-weather` and
  `town-event.<kind>` (`work`, `meal`, `social`, `shelter`, `hunt`, `restock`)
  captured from the observer (join `map`/`content` are excluded and reported in
  `observer`). Counts are **emitted** events (subject to cooldowns and the
  per-tick budget), not raw state transitions.
- `invariants`: checked at every observation (initial, sampled, day-end):
  `samples`, `missingTransforms`, `outOfBounds`, `unwalkableResidents`,
  `unwalkableAnimals`, `invalidNeeds`, `residentCountMismatch`,
  `speciesOverBase`, `animalCountOverBase`, and `ok` (true when every violation
  is zero). Violations are reported, not thrown.
- `observer`: `{ participantKey, visitorEntityId, mapSeen, contentSeen,
  mapBytes, contentBytes }`.
- `daysMetrics`: one `TownDayMetrics` per day:
  - `day`, `weekday` (0=Mon), `weekend`, `startTick`, `endTick`
    (`day * 2400`; end-of-day state is tick 00:00 at the start of the next
    calendar day), `weather` (last calendar tick of the day),
    `weatherSequence` (consecutive distinct kinds over the day's calendar ticks
    `startTick..endTick-1`), `residents`.
  - `activityCounts` (activity histogram across the day's resident observations,
    including tick 0 for day 1), `endActivities` (counts at the end-of-day
    snapshot), `observations` (number of state observations aggregated).
  - `needs` (avg/min/max across residents at end of day) and `observedNeeds`
    (avg/min/max across every resident observation in the day).
  - `brainCounts: { bt, ai }`, `aiDirectives` (active `ResidentDirective`
    count), `aiStats` (`TownAIStats` copy), `stats` (`TownStats` copy).
  - `animals`: end-of-day `total`/`wildlife`/`domestic` +
    `wildBySpecies`/`domesticBySpecies` (all 11 species keys present, zeros
    included) plus per-tick `minTotal`/`maxTotal`, `minWildlife`/`maxWildlife`,
    `minDomestic`/`maxDomestic`.
  - `entityTotal`, `snapshotBytes` (end-of-day snapshot), `events` (events
    during that day's stepping; boundary tick included in the day stepped),
    `elapsedMs`, `msPerTick`.

### JSONL trace (`--record`)

Format: UTF-8 JSON Lines, one complete object per line terminated by `\n`,
written synchronously with `fs.writeSync`; parent directories are created and
the file is truncated on open; the fd is closed on success and error paths.
The first line is `meta` and every following line is `sample`:

```jsonc
// meta (version 1)
{
  "type": "meta", "version": 1, "gameId": "town", "seed": 7381456,
  "config": { "residentCount": 50, "wildlifeCount": 100, "domesticCount": 60 },
  "tickRate": 20, "ticksPerDay": 2400, "sampleEveryTicks": 120,
  "recordedAt": 1760000000000, "days": 3,
  "map": { /* exact join `map` payload (~21.6 KB): tiles, buildings, pois, ... */ }
}

// sample
{
  "type": "sample", "sampleIndex": 0, "tick": 0, "day": 1,
  "minuteOfDay": 0, "timeOfDay": "00:00", "phase": "night", "weekday": 0,
  "weather": "clear",
  "counts": { "world": 1, "resident": 50, "visitor": 1, "deer": 22, ... },
  "animalCounts": {
    "total": 160, "wildlife": 100, "domestic": 60,
    "wildBySpecies": { "deer": 22, "rabbit": 34, "fox": 10, "wolf": 6, "bird": 28 },
    "domesticBySpecies": { "dog": 10, "cat": 14, "cow": 8, "sheep": 12, "chicken": 12, "horse": 4 }
  },
  "activityCounts": { "sleeping": 50, "eating": 0, ... /* all 13 codes */ },
  "brainCounts": { "bt": 50, "ai": 0 }, "aiDirectives": 0,
  "needsAvg": { "hunger": 82, "thirst": 80, "energy": 92, "social": 70, "hygiene": 88 },
  "entityTotal": 212,
  "stats": { "residents": 50, "wildlife": 100, "domestic": 60, "hunts": 0, "socialEncounters": 0, "meals": 0 },
  "msPerTick": 0,
  "residents": [
    { "id": "r01", "name": "...", "role": "farmer", "activity": "sleeping",
      "goal": "sleep", "brain": "bt", "placeId": "home-01", "indoor": true,
      "needs": { "hunger": 82, "thirst": 80, "energy": 92, "social": 70, "hygiene": 88 },
      "x": 6.5, "y": 8.5 }
  ]
}
```

Samples are recorded at tick `0`, every `sampleEveryTicks` ticks, and at the
final tick if it was not already recorded:
`1 + floor(totalTicks / sampleEveryTicks) + (totalTicks % sampleEveryTicks !== 0 ? 1 : 0)`
sample lines (e.g. 21 samples for 1 day at 120; 61 for 3 days). Each sample
contains a compact resident array (id, name, role, activity, goal, brain,
placeId, indoor, needs, x, y) and animal counts by species; all 50-resident
1-day default traces are ~280 KB total (22 lines including meta). `counts`
and `animalCounts` are enough for aggregate analysis without reading the
resident array.

### Determinism

The simulation uses no wall-clock time or `Math.random`; with the same options
and seed, two runs produce identical day metrics (ignoring `elapsedMs` /
`msPerTick`), identical summary fields (ignoring `elapsedMs`, `msPerTick`,
`snapshotMs`, `tracePath`, `samples`), and identical trace samples (ignoring
per-sample `msPerTick`) and `meta` (ignoring `recordedAt`). The observer
participant key and visitor spawn are fixed, so observer presence is
deterministic. `tests/town-sim.test.ts` verifies determinism across two recorded
runs plus arg parsing/defaults/validation, trace schema/counts, zero-animal and
non-dividing `sampleEvery` final-sample edge cases.

### Measured benchmarks & default behavior

Measured in this workspace (Node 22, 20 tps, single process, no sockets;
timings vary by machine/load; `snapshotMs` ~1 ms). Observer visitor is included
in end entities/snapshot bytes:

| Scenario | Ticks | ms/tick | Elapsed | Snapshot bytes | End entities | End animals (wild/domestic) | Events (hunts/meals/restock) |
|---|---|---|---|---|---|---|---|
| default 50 + 100 wild + 60 domestic, 1 day | 2400 | 0.284 | 682 ms | 55,277 | 210 | 158 (98/60) | 5 / 33 / 1 |
| default, 3 days | 7200 | 0.250 | 1803 ms | 54,431 | 206 | 154 (94/60) | 21 / 102 / 3 |
| default, 5 days | 12000 | 0.243 | 2911 ms | 53,374 | 201 | 149 (89/60) | 35 / 178 / 5 |
| 100 residents + 100 wild + 60 domestic, 3 days | 7200 | 0.384 | 2766 ms | 75,940 | 259 | 157 (97/60) | 16 / 117 / 3 |

Default 50/100/60, 5-day run observations (all invariants zero across 101
observations):

- Day 1 (Mon, `clear>rain>clear>rain>overcast>rain>clear`): activity histogram
  over 21 observations (1050 resident-observations): sleeping 374, commuting
  250, working 191, sheltering 72, eating 43, studying 39, socializing 31,
  leisure 17, wandering 17, resting 9, drinking 4, washing 3. End of day:
  hunger 71.52 / thirst 42.34 / energy 34.22 / social 77.64 / hygiene 50.48.
  Observed avg hunger 80.29 / thirst 57.09 / energy 66.16 / social 68.99 /
  hygiene 76.60 (observed social min/max 30/100, hygiene 45/100).
- Day 2 (Tue, `clear>storm>rain>clear>rain`): 20 observations; observed avg
  hunger 72.7 / thirst 50.03 / energy 55.26 / social 71.36 / hygiene 67.14;
  end-of-day avg social 71.9 / hygiene 51.56; events include 10 hunts, 29
  meals, 15 shelter, 62 social, 36 work.
- Day 3 (Wed, `clear>storm>clear>rain>clear>rain>clear`): observed avg hunger
  69.24 / thirst 45.23 / energy 56.29 / social 68.41 / hygiene 67.25; end
  avg social 75.54 / hygiene 51.0. Day 4 observed social 68.99 / hygiene
  66.65; Day 5 (end of run) observed social 72.4 / hygiene 67.51, final avg
  hunger 67.32 / thirst 45.42 / energy 33.58 / social 73.92 / hygiene 50.76.
  Cumulative 5-day event totals: hunts 35, meals 178, restock 5, shelter 73,
  social 275, work 218, weather 30, phase 20, day 5.
- 10-day run (two full weeks incl. weekend days 6-7, `ms/tick` 0.240):
  observed social avg 68.4–80.9 and end-of-day social avg 71.9–82.7 every day
  (weekend days: observed 76.62 / 80.93, end 82.66 / 82.22), hygiene observed
  avg 66.7–67.5 with end-of-day avg 50.5–52.8 and observed minimum 26–46;
  hunger observed 68.7–80.3, thirst 42.3–57.1, energy 53.5–66.2 with regular
  pre-meal / end-of-day dips (hunger min 18–31, energy min 0–7), so needs stay
  meaningful and never trivially maxed. Brief individual low-social dips occur
  (min 0–30) but never persist for a day; socializing, sheltering, work,
  school, meals and sleep all continue normally on rain-heavy and weekend days.
- Animals: hunts draw down wildlife (total 160→149 over 5 days; domestic stays
  60) while daily restock (1 event/day, max 2/species) keeps species from
  vanishing; species never exceed base allocation (`speciesOverBase = 0`).
- Root cause of the earlier multi-day social/hygiene collapse (kept as tuning
  history): social decayed ~0.04/tick awake (~69 points/day) while active
  socializing only gave +0.06/tick net and the planned social branch/gain was
  blocked by rain (shelter sent everyone to isolated buildings), and social
  encounters did not restore needs; hygiene only washed when ≤15 with +55
  restore, below the ~55-point daily decay. The fix rebalances decay/gain,
  makes rain shelter use indoor social venues (tavern/library, counted as
  socializing), adds company/co-location bonuses, restores social for both
  encounter participants, and adds the daily morning wash routine (+62) with
  urgent threshold 28. `tests/town/wellbeing.test.ts` guards multi-day social
  and hygiene stability (7 simulated days including weekend and rainy days,
  plus multi-day determinism).

### Using the lab to validate changes

- Run `pnpm exec tsx scripts/town-sim.ts --days 3 --json` before/after a
  game/content/system change and diff `daysMetrics` (activities, observed
  needs, animal species counts, events) and `invariants`; use `--seed` to test
  other weather/routine schedules.
- Use `--record /tmp/town-trace.jsonl` for per-sample resident/needs/activity
  timelines; strip `msPerTick`/`recordedAt` to compare runs for determinism.
- Benchmark with `--residents`, `--wildlife`, `--domestic` and `--days` (for
  example `--residents 100 --days 3 --json`); `msPerTick` excludes trace I/O
  and snapshots so trace recording does not skew tick timing.
- `pnpm exec vitest run tests/town-sim.test.ts` runs the fast CLI/simulation/
  trace/determinism tests (short 1-day runs).
