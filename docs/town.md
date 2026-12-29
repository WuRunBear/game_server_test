# Town — realistic small-town validation game (code-first)

Town is a code-first validation game for the persistent world kernel
(`gameId: "town"`). It lives entirely under `games/town/` as TypeScript: no
JSON content DSL, no editor metadata, no kernel changes. It exercises
persistence, snapshot/restore, offline catch-up, multi-participant visibility,
deterministic fixed-tick simulation, A* pathfinding, a behavior-tree NPC brain,
per-creature preferences/traits and dynamic basic emotions, population
restocking, an external OpenAI-compatible AI brain bridge, commands, events and
performance at 50 residents + 160 animals on a 128×128 map.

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
| `map.ts` | 128×128 tile map generator, buildings/POIs, walkability/costs, zones, preference biome rectangles, `buildTownMapPayload`, static `TOWN_PLACE_IDS` |
| `preferences.ts` | deterministic resident/animal preference generation, place weighting/meal choice, animal destination scoring and prey selection |
| `emotions.ts` | shared basic-emotion baselines/initial values, resident & animal appraisal dynamics, `dominantEmotion`, `nudgeEmotions` |
| `pathfinding.ts` | Deterministic 8-directional A* `GridPathfinder` with reusable scratch buffers |
| `behavior-tree.ts` | Generic reactive behavior-tree engine (Selector/Sequence/Condition/Action/Inverter/Succeeder/Cooldown) |
| `planner.ts` | `planResidents`, `planAnimals` deterministic rosters + preferences |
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
| `VIEW_RADIUS` (kernel/main) | number `>= 0` | `192` for town | 192 covers any point of the 128×128 map from any other (max diagonal distance < 180; `Infinity` also works) |

`main.ts` picks `townGame` for `GAME=town` and for `WORLDS=...:<id>:town` (game
name `town`), and uses `TOWN_DEFAULT_VIEW_RADIUS = 192` as the town default.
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

Deterministic **128×128** tile grid (`TOWN_MAP_WIDTH = TOWN_MAP_HEIGHT = 128`,
16,384 tiles, row-major `tiles[y * width + x]`). The authored building/road/POI
layout is fixed; the seed varies forest/grass scatter (`generateTownMap(seed)`
is pure: identical seed → byte-identical tiles; different seed differs).
`generateTownMap` exports `BUILDING_SPECS`, `POI_SPECS`, `TOWN_PLACE_IDS`,
`TOWN_PLACE_ID_LIST`, `TOWN_SPAWN`, layout rectangles/constants (`POND_CENTER`,
`RIVER_X0..`, `BRIDGE_X0..`, `YARD_RECT`, `ORCHARD_RECT`, `NORTH_MEADOW_RECT`,
`SOUTH_GROVE_RECT`, `EAST_BANK_X0`, `EAST_WOODS_X0`, `PLAZA_RECT`, `FARM_RECT`,
`PASTURE_RECT`), `findPlace`, `placeTargetTile`, `placeTargetPoint`,
`isWalkableTile`, `isWalkableTileCode`, `nearestWalkableTileIndex`,
`buildTownMapPayload` and tile constants.

### Tiles / legend

| Code | Name | Walkable | A* cost | Notes |
|---|---|---|---|---|
| 0 | `water` | no | — | river + pond |
| 1 | `grass` | yes | 1.0 | default / meadows |
| 2 | `road` | yes | 0.6 | preferred |
| 3 | `plaza` | yes | 0.6 | central plaza |
| 4 | `forest` | yes | 1.5 | slower; cover for wildlife |
| 5 | `farmland` | yes | 1.1 | crop fields |
| 6 | `pasture` | yes | 0.95 | livestock zone |
| 7 | `building` | no | — | solid footprint |
| 8 | `door` | yes | 0.9 | one door tile per building |
| 9 | `sand` | yes | 1.05 | river/pond banks |
| 10 | `bridge` | yes | 0.65 | river crossing on the main road |

### Layout (128×128)

- **River**: `x = 104..109` for all `y`; sand banks `x = 102..103` and
  `x = 110..111`. **Bridge** tiles (code 10) at `x = 104..109, y = 62..63`
  carry the main east-west road to the east bank.
- **East bank** (`x >= 112`, 16 columns wide): riverside grass strip
  `x = 112..113`; forest scattered at 58% for `x >= 114`; habitat for deer and
  wolves (`eastWoodsTiles` = grass/forest `x >= 113`). Grass clearings at POIs
  `woods` (120,34) and `east-meadow` (120,98).
- **Pond**: center `(46, 82)`, ellipse `rx=7.8 / ry=5.3` with sand rim
  (`d <= 1.6`), inside the central-west park block (`x 30..62, y 64..93`);
  `pond` POI at (46,74).
- **Roads**: north `y=30..31, x=14..101`; main `y=62..63, x=8..124` (bridge over
  river); south `y=94..95, x=14..101`; farm lane `y=104..105, x=8..101`; west
  vertical `x=28..29, y=30..105`; center vertical `x=63..64, y=6..105`; east
  vertical `x=94..95, y=30..105`; north-west connector `x=47..48, y=14..62`.
- **Plaza**: `x=56..72, y=54..73` (code 3). **Spawn**: `TOWN_SPAWN =
  { x: 64, y: 64 }` on the plaza; visitors spread around it.
- **Farmland**: `x=10..44, y=106..124` (code 5). **Pasture**: `x=50..92,
  y=106..124` (code 6). Farmhouse/barn/stable sit above the lane at
  `y=98..102`.
- **Farmyard yard** (`YARD_RECT`): `x=18..29, y=96..103`; **Orchard**
  (`ORCHARD_RECT`): `x=68..90, y=96..103`; **North Meadow** strip
  (`NORTH_MEADOW_RECT`): `x=3..101, y=4..7`; **South Grove**
  (`SOUTH_GROVE_RECT`): `x=96..101, y=106..124`.
- **Forests / scatter**: border strips (top `y=0..3 x<=101`, west `x=0..2`,
  bottom `y=125..127 x<=101`); east bank 58% for `x>=114`; north meadow strip
  34%; northern blocks `y=8..29` 7%; orchard 35%; pond park 16%; west-south
  clinic block 20%; east-south block 12%; mid blocks 9%; south grove 36%.
  Buildings, roads, river/pond and POI clearings override scatter.

### Buildings (33)

All buildings are solid footprints (`code 7`) with exactly one walkable door
tile (`code 8`) on the perimeter. Interiors are abstracted: residents walk to
the door tile and `indoor` becomes `true` while "inside" a building.

| Id | Type | Name | Footprint (x,y,w,h) | Door |
|---|---|---|---|---|
| `home-01` | home | Cedar Cottage | 6,8,6,5 | 8,12 |
| `home-02` | home | Willow House | 14,8,6,5 | 16,12 |
| `home-03` | home | Maple Lodge | 6,17,6,5 | 8,21 |
| `home-04` | home | Oak End | 14,17,6,5 | 16,21 |
| `home-05` | home | Harbor View | 6,24,8,4 | 10,27 |
| `home-06` | home | Rosewood | 32,8,6,5 | 35,12 |
| `home-07` | home | Fern Bank | 40,8,6,5 | 43,12 |
| `home-08` | home | Sunrise Cottage | 50,8,6,5 | 53,12 |
| `home-09` | home | Elm Corner | 57,8,6,5 | 60,12 |
| `home-10` | home | Brookside | 51,20,8,5 | 55,24 |
| `home-11` | home | Pine Rest | 68,20,7,5 | 71,24 |
| `home-12` | home | Hilltop | 68,26,7,4 | 71,29 |
| `home-13` | home | Meadow Gate | 82,26,8,4 | 85,29 |
| `home-14` | home | Mill House | 18,36,7,5 | 21,40 |
| `home-15` | home | Stonecroft | 18,45,7,5 | 21,49 |
| `home-16` | home | Lark Rise | 6,48,8,5 | 10,52 |
| `home-17` | home | Ivy Row | 6,55,6,5 | 9,59 |
| `home-18` | home | Orchard End | 16,55,7,5 | 19,59 |
| `town-hall` | town_hall | Town Hall | 68,8,12,8 | 74,15 |
| `school` | school | Schoolhouse | 82,8,10,8 | 87,15 |
| `library` | library | Town Library | 82,19,8,6 | 86,24 |
| `tavern` | tavern | The Hearth Tavern | 6,36,10,8 | 10,43 |
| `smithy` | smithy | Smithy | 32,35,8,6 | 36,40 |
| `guard-post` | guard_post | Guard Post | 41,35,6,5 | 43,39 |
| `carpentry` | carpentry | Carpentry Workshop | 32,45,8,7 | 36,51 |
| `tailor` | tailor | Tailor Shop | 41,45,6,5 | 43,49 |
| `market` | market | Market Hall | 76,36,11,8 | 81,43 |
| `shop` | shop | General Store | 80,46,10,7 | 85,52 |
| `bakery` | bakery | Bakery | 76,78,9,6 | 80,83 |
| `clinic` | clinic | Clinic | 8,72,9,7 | 12,78 |
| `farmhouse` | farmhouse | Farmhouse | 10,98,8,5 | 14,102 |
| `barn` | barn | Barn | 30,98,10,5 | 35,102 |
| `stable` | stable | Stable | 52,98,9,5 | 56,102 |

### POIs (13)

| Id | Type | Name | Tile |
|---|---|---|---|
| `plaza` | plaza | Town Plaza | 66,58 |
| `well` | well | Town Well | 59,60 |
| `pond` | pond | Town Pond | 46,74 |
| `riverbank` | riverbank | Riverbank | 102,72 |
| `farm-field` | farm_field | Farm Fields | 27,115 |
| `pasture` | pasture | Pasture | 70,115 |
| `farmyard` | yard | Farmyard | 24,101 |
| `orchard` | orchard | Orchard | 80,101 |
| `woods` | woods | East Woods | 120,34 |
| `east-meadow` | meadow | East Meadow | 120,98 |
| `north-meadow` | meadow | North Meadow | 36,5 |
| `south-grove` | grove | South Grove | 98,115 |
| `fishery` | fishery | Riverside Fishery | 110,80 |

Place IDs (buildings + POIs) are static and seed-independent
(`TOWN_PLACE_IDS`, 46 places). All place tile targets are reachable from the
plaza spawn (tested). Core IDs used by roles/preferences (`farm-field`,
`riverbank`, `plaza`, `pond`, `orchard`, `well`, `woods`, `tavern`, `library`,
`market`, `shop`, `bakery`, `clinic`, `school`, `guard-post`, `carpentry`,
`smithy`, `town-hall`, `tailor`, `stable`, `home-01..18`, …) are unchanged;
`north-meadow`, `south-grove` and `fishery` are additional leisure/favorite
places.

### Pathfinding (`pathfinding.ts`)

`GridPathfinder.findPath(startTile, goalTile): number[] | null`:

- 8-directional movement on the tile grid; water (0) and building (7) tiles are
  blocked. Diagonal steps are forbidden when either orthogonal neighbor is
  blocked (no corner cutting).
- Weighted A* with tile costs above (orthogonal step = destination tile cost;
  diagonal = cost × √2), octile heuristic using the cheapest tile cost (0.6) so
  it stays admissible/consistent. Deterministic tie-break by
  `(f, h, tileIndex)`; fixed neighbor order `E,W,S,N,NE,NW,SE,SW`. Reusable
  typed-array scratch buffers; returns tiles excluding the start (empty when
  already there), `null` when unreachable/blocked.
- Paths are transient (`ResidentMotion`/`AnimalMotion`, `persist:false`):
  after a snapshot restore each agent recomputes its path from its current tile
  and goal. A* prefers roads/plaza/bridge due to their lower cost.
- **Travel tuning for 128×128**: `RESIDENT_STEP = 0.95` tiles/tick (≈1.58
  tiles per game minute at 20 tps; up from 0.6 on the 80×80 map) and the
  dynamic commute lead is `tileDistance * 0.8 + 8` game minutes (committed
  `work`/`school`/`lunch` goals stay active until shift end). This keeps
  commute times and the daily loop/social/meal windows equivalent to the
  previous 80×80 balance; resident animals keep their own per-species speeds.

### `map` event payload

Sent on every join via `ctx.emitTo(sessionId, "map", buildTownMapPayload(map))`
(fresh copy per call; ~42.1 KB for the default 128×128 map; the first `state`
frame including map+content events and all entities is ~187 KB):

```jsonc
{
  "game": "town", "space": "default", "width": 128, "height": 128, "seed": 7377360,
  "tiles": [ /* 16384 row-major tile codes */ ],
  "biomes": { "0": "water", "1": "grass", ... },
  "legend": { "2": { "name": "road", "walkable": true, "cost": 0.6 }, ... },
  "buildings": [{ "id": "home-01", "type": "home", "name": "Cedar Cottage",
                  "x": 6, "y": 8, "w": 6, "h": 5, "door": { "x": 8, "y": 12 } }, ...],
  "pois": [{ "id": "plaza", "type": "plaza", "name": "Town Plaza", "x": 66, "y": 58 }, ...],
  "places": [{ "id": "home-01", "kind": "building", "type": "home",
               "name": "Cedar Cottage", "tileX": 8, "tileY": 12 }, ...],
  "spawn": { "x": 64, "y": 64 },
  "river": { "x0": 104, "x1": 109 },
  "bridge": { "x0": 104, "x1": 109, "y0": 62, "y1": 63 }
}
```

The `content` event payload (`buildTownContentPayload`, sent to every session on
join) includes `roles` (17), `residents` (directory with each resident's
preferences: `favoriteSocialPlace`, `favoriteLeisurePlace`, `favoriteMealVenue`,
`favoriteWeather`, `trait`, `friends`, `emotionalSensitivity`), `residentTraits`,
`mealVenues`, `residentSocialPlaces`, `residentLeisurePlaces`, `emotionKeys`
(`fear`, `joy`, `anger`, `sadness`, `disgust`), `activities` (13), `goals`,
`aiActions` (9), `animalSpecies` (11, each with `preferenceBiomes`,
`preferenceRests`, `activityCycles`, `sociabilityRange`, `prey`,
`nocturnalHunter`), `animalBehaviors`, `animalPreferenceBiomes`,
`animalPreferenceRests`, `animalActivityCycles`, `weatherKinds`, `phases`,
`places` (46), `counts`, `ticksPerDay` and the `commands` catalog. It is ~28.9 KB
for 50 residents + 13 POIs.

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
  of `RESIDENT_STEP = 0.95` tiles/tick (≈1.58 tiles per game minute at 20 tps).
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
| social | −0.028 | −0.005 | active socializing/social-venue shelter +0.14/tick, +0.06 more with company at the same place, +0.03 more with a friend, +0.015 more when joy ≥ 65; awake indoor co-location with other residents (not at work/school) +0.02/tick; social encounter +5 immediately for both participants (+3 extra for a known friend) |
| hygiene | −0.03 | −0.008 | +62 per wash (morning routine or urgent) |
| energy modifiers | — | — | joy ≥ 65 reduces awake energy decay by 0.008/tick; sadness ≥ 60 increases it by 0.006/tick |

Urgent thresholds: hunger ≤ 22, thirst ≤ 22, hygiene ≤ 28 **or disgust ≥ 55**,
social ≤ 18 (daytime, not raining, anger < 65, fear < 65), energy ≤ 8 (nap). Nap sleep ends once energy ≥ 40 if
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
  meals (+5), favorite meal venues (+4), friends (+0.03/tick + friend
  encounters +3), joy (+0.015/tick), and social encounter events (+5 for both
  participants). A
  typical 2h evening social session offsets ~30-35 points, with company,
  co-location and encounters covering the rest; social stays roughly 45-90
  across clear days, rainy stretches and weekends instead of drifting to zero.
- **Hygiene** decays ~52 points per day. Every resident with hygiene `< 86`
  washes at home once each morning (`wake .. wake+50min`, before breakfast;
  +62), which offsets daily decay and keeps hygiene in a healthy ~40-100 band
  with natural daily variation; the urgent wash (≤ 28) is a safety net.
- **Hunger/thirst/energy** keep their original cycles (meals, drinks, sleep):
  at 128×128 observed daytime averages hover around ~69-80 hunger, ~46-57
  thirst, ~60-69 energy with regular dips before meals/bed and occasional
  urgent overrides; end-of-day averages ~61-72 hunger, ~41-49 thirst, ~41-46
  energy; they do not saturate.

### Preferences, traits & basic emotions

Every creature carries persisted, replicated plain-JSON preference and emotion
components. Preferences are deterministic from seed + stable index/id; emotions
are dynamic integer states (0..100) driven by preferences, needs, weather,
company, crowding and predators, and in turn act as decision criteria.

#### `ResidentPreferences` (replicated, persisted)

| Field | Type / range | Meaning & behavioral use |
|---|---|---|
| `favoriteSocialPlace` | place id in `RESIDENT_SOCIAL_PLACE_POOL` (`plaza`, `tavern`, `pond`, `orchard`, `library`, `home`, `market`) | ×2.6 weight for planned/urgent social place choice; `"home"` alias maps to the resident's home building |
| `favoriteLeisurePlace` | place id in `RESIDENT_LEISURE_PLACE_POOL` (adds `fishery`, `north-meadow`, `south-grove`) | ×2.6 weight for leisure place choice |
| `favoriteMealVenue` | `"home" \| "tavern" \| "bakery"` | biases dinner/generic-lunch venue (`chooseDinnerVenue`/`chooseGenericLunchVenue`); eating at the favorite venue gives +4 social and a +6 joy nudge |
| `favoriteWeather` | `clear \| overcast \| rain \| storm` | matching current weather raises joy; disliking rain/storm raises sadness/fear outdoors; boosts matching-weather place weight |
| `trait` | `socialite \| homebody \| outdoorsy \| diligent` | socialite: social plan saturation 96, +25% social place weight, extra friend joy; homebody: home weight ×3.0, extra home joy; outdoorsy: outdoor place weight ×1.6 and clear/overcast joy; diligent: library/home weight ×1.35, errand chance 0.45 instead of 1/3 |
| `friends` | 2–4 other resident ids (directed affinity; fewer only when fewer residents exist) | awake friends' current places are added as candidates and boost weight (+1.4 per friend); friend company adds +0.03/tick social while socializing-like; a social encounter with a friend gives +3 extra social to the resident who counts the other as friend and +4 joy instead of +2; friend presence adds joy appraisal; sadness comfort prefers an awake friend's place |
| `emotionalSensitivity` | `0.65..1.35` (2 decimals) | scales all emotional appraisal deltas (baseline relaxation is not scaled) |

#### `AnimalPreferences` (replicated, persisted; all 11 species)

| Field | Type / range | Meaning & behavioral use |
|---|---|---|
| `favoriteBiome` | species-compatible set in `SPECIES_PREFERENCE_BIOMES` (`forest`, `grass`, `meadow`, `farmland`, `orchard`, `pasture`, `yard`, `home`, `plaza`, `sand`) | +34 destination score on matching tiles (major factor alongside home/current distance, weather, buddies, emotions); preferred rest/grazing/pecking; restocking prefers matching tiles |
| `favoriteRest` | species-compatible set in `SPECIES_PREFERENCE_RESTS` | +9 destination score, rest-spot emphasis at inactive cycle / sadness comfort |
| `favoritePrey` | one of `SPECIES_DEFS[species].prey` for fox (`rabbit`/`chicken`) and wolf (`deer`/`rabbit`); `null` otherwise | prey selection distance multiplier 0.58 (0.42 when angry ≥ 60, 0.95 when joyful ≥ 60 and already on favorite prey) |
| `sociability` | 0..100 (species range in `SPECIES_SOCIABILITY_RANGE`) | ≥ 50: attraction to same-buddy-group companions (up to +26 shared between candidate scoring when a buddy is near; extra under joy/sadness); < 50: prefers solitude away from same-species crowding; also affects sadness from buddy separation and crowding tolerance |
| `buddyGroup` | `${species}-0..2` | companion group key used for buddy attraction / herd cohesion |
| `favoriteWeather` | `clear \| overcast \| rain \| storm` | matching weather raises joy; bad weather disliked → fear/sadness/disgust, extra rest/cover seeking; liked storm/rain avoids those penalties |
| `activityCycle` | `diurnal \| crepuscular \| nocturnal` (species tendencies) | active-cycle flag lowers rest chance (and drives explore range +2 when fear < 25); inactive cycle raises rest chance (+30) and makes resting sleep for cats/birds/dogs; cycle determines which animals are active at night/day |

Compatible biome sets: deer/wolf `forest, meadow/grass`; rabbit
`grass, meadow, farmland, forest`; fox `forest, orchard, farmland, grass`;
bird `forest, grass, meadow, orchard`; dog `home, grass, plaza, yard`; cat
`home, grass, sand, forest, orchard`; cow/sheep/horse `pasture`; chicken
`yard, grass, farmland`.

#### `Emotions` (replicated, persisted; shared by residents and all animals)

`{ fear, joy, anger, sadness, disgust }` — integers 0..100, plain JSON.
Fractional accumulators live in transient `ResidentMotion.emotionAcc` /
`AnimalMotion.emotionAcc` (reset on restore). `dominantEmotion(emotions)`
returns the highest axis. Initial values are deterministic from
seed/id/species/preferences; every creature has an individual baseline
temperament derived from traits/preferences/id hash (and `emotionalSensitivity`)
so creatures differ. Each tick emotions relax toward baseline (rate 0.0016 per
tick of the difference) and receive appraisal deltas (scaled by sensitivity):

**Resident appraisal inputs**

| Input | Emotion effect (per tick unless noted) |
|---|---|
| weather = favoriteWeather | joy +0.03 (+0.04 if rain/storm) |
| bad weather disliked & outdoors | sadness +0.012; storm outdoors fear +0.05; rain outdoors fear +0.015 |
| night outdoors awake & not at favorite place | fear +0.02 |
| nearby wild predator (fox/wolf within 6 tiles, checked every 20 ticks outdoors) | fear +12 appraisal |
| hunger ≤ 22 / ≤ 10 | anger +0.035 (+0.03 at ≤10), sadness +0.015, joy −0.015 |
| thirst ≤ 22 | anger +0.03, disgust +0.01, joy −0.015 |
| energy ≤ 20 | sadness +0.025, anger +0.008, joy −0.01 |
| hygiene ≤ 28 | disgust +0.045, sadness +0.008, joy −0.01 |
| social ≤ 25 | sadness +0.03, joy −0.02 |
| socializing-like with company | joy +0.03, sadness −0.03, fear −0.012; friend present adds joy (+0.045 socialite/+0.03) and sadness −0.01 |
| at favorite social/leisure place | joy +0.04, sadness −0.02 |
| eating at favorite meal venue | joy +0.025 (+0.05 favorite), anger −0.015, sadness −0.015 favorite; favorite meal start also +6 joy / −2 sadness nudge |
| washing | disgust −0.16, sadness −0.01, joy +0.01; wash start nudge disgust −20, joy +2 |
| resting/leisure indoors | fear −0.03, sadness −0.015, joy +0.01 (+0.015 homebody at home) |
| sleeping | fear −0.02, sadness −0.01 |
| indoors at home | fear −0.04 |
| crowded place (≥ 4 other awake residents) | anger +0.025×(extra), disgust +0.018×(extra) |
| trait colouring | outdoorsy clear/overcast outdoor joy +0.015; diligent working/studying joy +0.01; socialite socializing with company joy +0.01 |

**Animal appraisal inputs**

| Input | Emotion effect (per tick unless noted) |
|---|---|
| nearest fox/wolf predator (prey species) | fear +(1 − d/(fleeRadius+5)) × 0.26 for d < fleeRadius+5 |
| nearest human (deer/rabbit/bird/chicken) | fear +(1 − d/(fleeRadius+4)) × 0.12 (0.06 chicken) |
| storm/rain disliked | fear +0.09/+0.04, sadness +0.01; disgust +0.05 when exposed (`atCover=false`) |
| night for diurnal prey | fear +0.015 |
| fleeing | fear +0.1 |
| favorite biome / favorite rest while resting/grazing/sleeping | joy +0.022 / +0.02 |
| weather = favoriteWeather | joy +0.028 |
| buddy within 3 tiles (sociability ≥ 50) | joy +0.03×sociability, sadness −0.025, fear −0.02 |
| eating / grazing or pecking when calm / active & low fear | joy +0.06 / +0.015 / +0.008 |
| hunting predator / predator off cooldown in active cycle | anger +0.12 / +0.008 (or +0.004 otherwise) |
| crowding above threshold (5 if sociability ≥ 50, 3 if ≥ 30, else 2) | anger +0.035×excess, disgust +0.025×excess |
| sociability ≥ 50 & buddy missing or > 10 tiles | sadness +0.04 |
| resting/sleeping & fear < 40 | sadness −0.04, fear −0.05, anger −0.03 |

**Behavioral effects of emotions**

- **Residents (behavior tree, below urgent survival needs / sleep)**:
  - **Fear ≥ 65** → go home and calm down (`leisure` at home) instead of
    work/errands/social/leisure away; at home fear decays quickly.
  - **Disgust ≥ 55** (even if hygiene is not low) → urgent wash at home, which
    drops disgust by 20 immediately and during washing.
  - **Anger ≥ 65** → skips urgent/planned socializing and errands, picks quiet
    leisure places (home/library/pond) and avoids crowded/plaza/market/tavern
    candidates via place weights.
  - **Sadness ≥ 60** → comfort branch before planned socializing: visits an
    awake friend's place if available, otherwise favorite leisure place (or
    home in the 90 min before bed).
  - **Joy ≥ 65** → planned socializing continues up to social 98 (+2 threshold,
    socialite 96+2), adds +0.015 social/tick while socializing-like and slows
    awake energy decay by 0.008/tick.
  - **Favorites / friends / weather / trait** drive social/leisure place
    weights, dinner/generic-lunch venue choice, favorite-meal satisfaction, and
    friend place joining; see the preferences table above.
- **Animals (loop)**:
  - **Fear** widens effective flee radius
    `baseFleeRadius × (1 + fear/150)`, lengthens flee duration
    (`35 + round(fear×0.2)` ticks) and flee speed
    (`fleeSpeed × (1 + fear/300)`); fleeing/being chased adds fear; high fear
    (≥ 60) without a threat makes prey retreat toward preferred cover; fear
    also adds cover/home bias to destination scoring. Chickens are treated as
    flee-capable with base radius 3.
  - **Joy ≥ 60** lengthens decision intervals (linger/graze +25%) and boosts
    favorite-biome destination scoring; **sadness ≥ 60** raises rest chance and
    strengthens buddy attraction; **anger ≥ 60** raises predator hunt
    willingness (hash gate 70% instead of 35%), speeds up chasing (+10%) and
    shortens hunt cooldown after a catch (×0.6), and biases prey selection
    toward the favorite prey (factor 0.42); crowding raises anger/disgust which
    penalizes crowded destinations; **disgust ≥ 50** penalizes crowded
    candidates and boosts cover.
  - On a successful catch the predator gets joy +12, anger −8, fear −5.
  - Bad weather disliked by the animal raises rest chance and biases candidate
    scoring toward cover (forest/door/yard, pasture edge for grazers).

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
4. **Urgent hygiene** (hygiene ≤ 28 **or disgust ≥ 55**): wash at home (+62
   hygiene, disgust nudge −20; marks hygiene done for the day).
5. **Urgent social** (social ≤ 18, not night, not sleep window, not bad
   weather, anger < 65, fear < 65): socialize at a chosen social place.
6. **High fear** (fear ≥ 65): go home and calm down (`leisure` at home), even
   during work/errands/leisure; fear decays quickly indoors at home.
7. **Bad-weather shelter**: rain/storm and the current schedule is not an
   indoor activity (see `scheduleIsIndoor`: sleep, morning wash, breakfast/
   lunch/dinner windows, shift/school at a building are indoor; outdoor work
   and leisure/social/commute/errands are not). Picks an indoor social venue:
   children go home, students go to the library, adults/retirees/workers go to
   the nearest of tavern/library (preferring a favorite social venue if it is
   within 14 tiles of the nearest). Stays `sheltering` indoors until the
   weather clears; emits a `shelter` event on arrival (resident cooldown 40,
   global cooldown 40). `sheltering` at the tavern/library counts as
   socializing for social need gain and social encounter events, so rainy
   stretches become indoor social time instead of isolated idling.
8. **Morning wash**: `wake..wake+50min`, hygiene < 86, not yet washed today;
   wash at home (+62 hygiene, 12 ticks, marks hygiene done for the day). Runs
   before breakfast/work and is treated as indoor by the weather check.
9. **Breakfast**: in `wake..wake+40`, hunger < 86, not yet eaten breakfast
   today; sticky once goal `breakfast`. Home, +48 hunger (+22 thirst), 12 ticks.
10. **Work / school** (when shift/school active): inner selector:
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
     `commuteLead = tileDistanceToWorkplace * 0.8 + 8` game minutes, or while
     committed to goal `work`/`school`/`lunch`. Workplaces at outdoor POIs
     (`farm-field`, `riverbank`) are not indoor, so rain sends farmers/fishers
     to shelter.
11. **Lunch (generic)**: 12:00–13:00, hunger < 86, no active shift/school and
    not yet lunch today; venue via `chooseGenericLunchVenue`
    (favoriteMealVenue tavern: 50% tavern; bakery: 35% bakery; otherwise 15%
    tavern / home; children always home); sticky goal `lunch`.
12. **Dinner**: in dinner window, hunger < 88, not yet dinner today, sticky
    goal `dinner`. Venue via `chooseDinnerVenue`: role `tavernDinnerChance`
    adjusted by favoriteMealVenue (tavern +0.35 capped 0.85; home ×0.35;
    bakery ×0.5 and 22% bakery dinner for non-children), otherwise home.
    +48/+55/+38 hunger (+22 thirst; tavern +5 social; favorite venue +4
    social and +6 joy).
13. **Errands/shopping**: deterministic daily preference (1/3 of days, or 0.45
    for diligent, hash of seed+resident+day), in errand window (workers/
    students after shift/school from max(15:00, end+5) to 17:30; off-day/
    retirees 10:00–16:00/10:30–16:00; children never). Skipped when anger ≥ 65.
    Picks shop/market/bakery/tailor by hash; `shopping` 20 ticks at the door.
14. **Sadness comfort** (sadness ≥ 60): visit an awake friend's current place
    if available, otherwise favoriteLeisurePlace (or home in the 90 min before
    bed); `leisure`/`leisure`.
15. **Social (planned)**: inside a free-time social window, social need below
    saturation (92, socialite 96, +2 if joy ≥ 65, max 98), not bad weather,
    anger < 65, fear < 65. Social place chosen by weighted roll over
    category candidates + favoriteSocialPlace + awake friends' places, weighted
    by `residentPlaceWeight` (favorites ×2.6, friends +1.4 each, trait, weather,
    emotions). On arrival `socializing`/`socialize`.
16. **Daytime rest**: outside sleep window, before bed−60 min, energy < 35,
    at least 400 ticks since last rest: go home, `resting` 40 ticks (+10 energy
    via +0.25/tick).
17. **Leisure**: place chosen by weighted roll over category candidates +
    favoriteLeisurePlace + awake friends' places, weighted by
    `residentPlaceWeight`; angry (≥ 65) residents restrict candidates to
    home/library/pond; in the last 2h before bed home weight ×3 and others ×0.3;
    travel then `leisure`/`leisure`.
18. **Wander** fallback: cycles plaza/pond/orchard/home (2h blocks).

Every action goes through `travelToPlace`/`goToPlace`: while traveling the
state is `commuting` with the goal/place set; on arrival the state switches to
the activity and `indoor = (place.kind === "building")`. Travel speed is 0.95
tiles/tick × age factor (128×128 tuning); movement steps to tile centers via
A* path (`advanceAlongPath`).

**Social encounters & company**: while a resident is `socializing` (or
`sheltering` at an indoor social venue — tavern/library), if another resident
is within `SOCIAL_COMPANY_RADIUS = 3` tiles (spatial query), the resident has
not emitted a social event in the last 400 ticks and global cooldown 25 ticks +
event budget allow, a `town-event` kind `social` is emitted with both names and
`friends: boolean` (whether either resident lists the other as friend),
`TownStats.socialEncounters` increments, and **both participants immediately
gain +5 social (+3 extra if they are friends)** plus a joy nudge (+2, or +4 if
friends). Company also adds +0.06/tick social (+0.03 more with a friend)
while socializing-like when at least one other awake non-commuting resident
shares the same place (computed once per tick from `ResidentState.placeId`
occupancy); awake non-working/non-studying residents sharing an indoor place
get +0.02/tick co-location (slows decay). The base socializing gain itself does
not require company.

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

- **Habitats / zones (128×128)**: deer and wolves spawn in east-bank woods
  (`x >= 113`); rabbits and birds in grass/forest tiles; foxes in
  `foxHabitatTiles` (south fringe `y96..105`, orchard, west edge); dogs at an
  owner's home door (owner chosen from non-child residents, stride 7); cats at
  home doors (round-robin homes); cows and sheep on pasture tiles; chickens on
  the farmyard yard tiles (`YARD_RECT`: `x18..29, y96..103` around `(24,101)`);
  horses on pasture tiles near the stable.
- **Preferences & emotions in the loop**: every animal has
  `AnimalPreferences` and `Emotions` (see above). Each tick appraises emotions
  from nearby predators/humans, weather, cover, favorite biome/rest, buddies,
  crowding, rest and hunting. Normal decisions (every `decisionMin..Max` ticks,
  modified by joy +25% interval / fear −25%) sample species-specific
  destination candidates (deer/wolf from east-bank woods pool; fox from
  fox-habitat pool + nearby; rabbit/bird/dog/cat/chicken from nearby walkable
  tiles around home anchor; grazers from nearby **pasture** tiles within 4–5
  tiles) and pick the best `scoreAnimalDestination` candidate: favorite biome
  +34, favorite rest +9, home/current distance penalties, buddy attraction
  when sociability ≥ 50 (or solitude when < 50), weather-sensitive cover bonus
  (+26 × cover for bad weather disliked), and emotional biases (fear/joy/
  anger/sadness/disgust). Rest is chosen via `animalRestChance` (species base,
  activityCycle ±, sadness +18, joy −10, fear −5 when active, bad weather +12)
  and sleeps (`sleeping`) when the activity cycle is inactive for cats/birds/
  dogs; on rest with disliked bad weather and no cover, the animal first moves
  to the best cover candidate. Low fear (< 25) extends nearby wander radius by
  2 tiles. Dogs follow their owner within 2.2 tiles during the owner's active
  cycle, otherwise patrol/rest by home; grazers stay on pasture tiles
  (`TILE_PASTURE`). Behavior labels: `grazing`, `wandering`, `resting`,
  `sleeping`, `pecking`, `patrolling`, `following`, `fleeing`, `hunting`,
  `eating`, `herding`.
- **Fleeing**: prey check every `12 + eid % 7` ticks for flee-capable species
  (deer, rabbit, bird, and chickens with base radius 3); a fox/wolf (or
  resident/visitor for prey) within the effective radius
  `baseFleeRadius × (1 + fear/150)` triggers a flee path away from the threat
  (`35 + round(fear × 0.2)` ticks, speed `fleeSpeed × (1 + fear/300)`,
  `fleeing`, fear nudge +6). High fear (≥ 60) without an immediate threat and
  not on cover triggers a retreat toward the best cover candidate. A calm
  rabbit at 5 tiles from a fox stays; a fearful one flees.
- **Hunting**: a predator checks every `50 + eid % 19` ticks if
  `huntReadyTick <= tick`, it has not hunted today (`lastHuntDay !== day`),
  and (for wolves) it is dusk/night. The hash gate is 35% (70% when anger ≥ 60).
  Prey within `huntRadius` (spatial query) are scored by
  `selectPreyByPreference`: distance × 0.58 for favoritePrey (×0.42 when anger
  ≥ 60, ×0.95 when joyful ≥ 60), then it chases (repath every 10 ticks, speed
  × 1.15, +10% when anger ≥ 60). Within 1.15 tiles it catches: prey entity
  destroyed, predator busy eating 40 ticks, `huntReadyTick = tick + cooldown`
  (× 0.6 when anger ≥ 60), `lastHuntDay = day`, emotions joy +12 / anger −8 /
  fear −5, a `town-event` kind `hunt` is emitted (`predator`, `prey`, entity
  ids, `"A fox caught a rabbit."`), and `TownStats.hunts` increments. Chases are
  abandoned if prey disappears, leaves radius (> 18 tiles, species mismatch),
  the wolf's hunting window ends, or the path is unreachable.
- **Restocking**: at a day change (`clock.day > runtime.lastRestockDay`), for
  each species whose live count is below its base count, spawn up to 2 animals
  (wild or domestic) with deterministic fresh preferences
  (`buildAnimalPreferences(seed, species, hash(seed, day, k))`) at preference-
  matching habitat tiles / home doors, capped at the base count; emit one
  `restock` town-event and refresh `TownStats` counts.
  `TownRuntime.lastRestockDay` is initialized to the current day on a
  restore/offline jump, so no restock burst happens immediately after restoring
  a snapshot.
- **Population outcome (default seed, 128×128, 50 residents + 160 animals)**:
  day 1 has ~4 hunts; over 5 days 22 hunts with daily restock: final
  wildlife 97 / domestic 60 (total 157); species never exceed base and do not
  vanish in normal play (tested over two days/ten-day lab runs).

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
| `ResidentPreferences` | `{ favoriteSocialPlace, favoriteLeisurePlace, favoriteMealVenue, favoriteWeather, trait, friends: string[], emotionalSensitivity }` | true | true | deterministic identity traits; see Preferences section |
| `Emotions` | `{ fear, joy, anger, sadness, disgust }` (0..100 ints) | true | true | shared by residents and all animals; dynamic basic emotions |
| `ResidentDirective` | `{ action, target: string\|null, reason, issuedTick, untilTick }` | true | true | present only while an AI directive is active; expiry = `tick + ttlTicks` |
| `ResidentMotion` | offsets, path/pathPos/destTile/destKey, busyUntilTick/busyAction, need accumulators, emotion accumulators, daily meal/errand/wash flags, event cooldowns, aiAppliedKey | false | false | lazily rebuilt after restore |
| `VisitorInfo` | `{ name }` (participant key) | true | true | visitor avatar identity |
| `VisitorIntent` | `{ dx, dy }` | false | false | transient movement input, cleared on leave |
| `AnimalInfo` | `{ species, wild, homeId, ownerResidentId: string\|null }` | true | true | |
| `AnimalState` | `{ behavior }` (11 codes: grazing, wandering, resting, fleeing, hunting, eating, following, patrolling, pecking, herding, sleeping) | true | true | |
| `AnimalPreferences` | `{ favoriteBiome, favoriteRest, favoritePrey: species\|null, sociability, buddyGroup, favoriteWeather, activityCycle, emotionalSensitivity }` | true | true | deterministic per animal; see Preferences section |
| `AnimalMotion` | homeTile, path/dest, decision/flee/hunt timers, targetEid/targetTile, lastHuntDay, busyUntilTick, emotion accumulators | false | false | lazily rebuilt after restore |
| `TownClock` | `{ day, minuteOfDay, phase, weekday }` | true | true | world singleton |
| `TownWeather` | `{ kind: "clear"\|"overcast"\|"rain"\|"storm" }` | true | true | world singleton |
| `TownStats` | `{ residents, wildlife, domestic, hunts, socialEncounters, meals }` | true | true | world singleton |
| `TownAIStats` | `{ enabled, assigned, requests, ok, invalid, errors, fallbacks, avgLatencyMs }` | true | false | world singleton; updated by `TownAIService`; reset to zeros on restore |
| `TownRuntime` | `{ eventBudget, lastEventTick: Record<string, number>, lastRestockDay }` | false | false | server-only scratch, lazily ensured |

Entity kinds:

- `world` — global singleton (no transform): `TownClock`, `TownWeather`,
  `TownStats`, `TownAIStats`, `TownRuntime`.
- `resident` — transform + `ResidentInfo`, `ResidentState`, `ResidentNeeds`,
  `ResidentPreferences`, `Emotions`, optional `ResidentDirective`; transient
  `ResidentMotion`.
- `<species>` (`deer`, `rabbit`, `fox`, `wolf`, `bird`, `dog`, `cat`, `cow`,
  `sheep`, `chicken`, `horse`) — transform + `AnimalInfo`, `AnimalState`,
  `AnimalPreferences`, `Emotions`; transient `AnimalMotion`.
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
2. `residentSystem`: ensure prefs/emotions/motion (fallback creation if
   missing); expire/remove `ResidentDirective` past `untilTick`; build per-tick
   awake place occupants (companions/friends) and resident id map; update needs
   (with emotion/friend/company modifiers); appraise resident emotions
   (including staggered predator proximity check); if busy skip (keeps state);
   else run AI directive (`brain: "ai"`) or the behavior tree (`brain: "bt"`);
   advance along path; social encounter event check (friend boost + joy nudge).
3. `animalSystem`: daily preference-aware restock check; build resident/human
   and predator lookup; collect animal entries and per-species positions, ensure
   AnimalPreferences/Emotions/motion; for each animal in ascending id appraise
   emotions (predator/human distance, buddy/crowding, weather/cover, favorites,
   behavior), then busy check, fear-scaled prey flee/retreat, anger-scaled
   predator chase/hunt with favorite-prey weighting, preference/emotion-scored
   destination or rest decision, advance along path; refresh `TownStats` when a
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
| `town-event` kind `social` | two residents near each other while socializing or sheltering at tavern/library | `{ kind, text, tick, residentId, residentName, otherResidentId, otherResidentName, placeId, friends: boolean }` (global cooldown 25, resident 400; both participants gain +5 social, +3 extra if they are friends, plus joy nudge) |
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
  "preferences": {
    "favoriteSocialPlace": "tavern", "favoriteLeisurePlace": "pond",
    "favoriteMealVenue": "home", "favoriteWeather": "clear", "trait": "socialite",
    "friends": ["r07", "r14"], "emotionalSensitivity": 1.02
  },
  "emotions": { "fear": 8, "joy": 67, "anger": 18, "sadness": 9, "disgust": 12, "dominant": "joy" },
  "position": { "x": 12, "y": 30 },
  "nearbyResidents": [{ "id": "r07", "name": "Wren Dunmore", "activity": "commuting" }],
  "validPlaces": ["bakery", "barn", "carpentry", "...all 46 place ids..."]
}
```

`nearbyResidents` = up to 5 other residents within 6 tiles sorted by distance
then id. `preferences` mirrors `ResidentPreferences`; `emotions` carries the
five axes plus `dominant` (`dominantEmotion`). `TOWN_AI_SYSTEM_PROMPT` asks for
one strict JSON object and nothing else, listing all allowed actions, default
targets, reason length (<140) and requiring targets from `validPlaces` (or a
resident id/name for `socialize`). It instructs the model to use preferences
(favorite places, meal venue, weather, trait, friends) and current emotions
(fearful → seek safety/home; angry → avoid crowds/conflict; sad → seek friends
or favorite comfort; joyful → socialize/leisure; disgusted → wash/leave dirty
or crowded spots) as guidance, while still respecting needs, schedule, health
and bad weather.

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
  called): residents/animals/visitors/world components — including
  `ResidentPreferences`, `AnimalPreferences` and `Emotions` — come back
  exactly; motions/runtime and fractional emotion/need accumulators are
  recreated lazily on the next tick; AI stats reset to zeros; a persisted active
  `ResidentDirective` (with absolute `untilTick`) survives and resumes, and
  expires when tick reaches `untilTick`. `VisitorIntent` resets (restored
  visitors stand still until a new `move`).
- Determinism: no `Math.random`, `Date.now` or wall-clock time in the game
  simulation; all randomness is deterministic hashing of tick/seed/ids.
  Two fresh runs with identical config/tick count produce identical snapshot
  entities (`tests/town/lifecycle.test.ts`);
  `tests/town/preferences-emotions.test.ts` verifies preference/emotion
  planning, replication, snapshot round-trip and appraisal determinism. After
  snapshot restore, paths and fractional need/emotion accumulators are reset,
  so continuation is behaviorally close
  to (not byte-identical with) an uninterrupted run: clock/weather/counts exact,
  goal/place agreement high (test asserts ≥ 8/12 with 12 residents), needs
  evolve normally.
- Offline (`advanceOffline` → `advanceTownOffline(world, context, seed)`, used
  by `WorldHost` `OFFLINE_CATCHUP=1` default): closed-form, no events, no
  per-tick replay. Sets `TownClock` and `TownWeather` to `toTick`, drops
  `TownRuntime` (so the next tick initializes `lastRestockDay` to the current
  day — no restock burst), removes expired `ResidentDirective`s (brain back to
  `bt`), and removes transient motion components so the next tick re-plans.
  Resident needs/emotions/positions and animal emotions/positions pause while
  offline; no hunts or meals occur offline. A capped jump of days is
  O(residents+animals), no loops.
- Snapshot size for the default 128×128 world is ~113-115 KB (~36 KB for 50
  residents with 0 animals; ~150 KB for 100 residents + animals; ~142 KB for
  200 residents only) because preferences and emotions are persisted for every
  creature. `validateSnapshot`/fail-fast persistence rules are unchanged kernel
  behavior.

## Performance reference

Measured in this repo on Node 22, 20 tps, single process, 128×128 map
(see `tests/town/perf.test.ts` for non-flaky ceilings; `--json` lab timing
excludes snapshots/sampling, the standalone bench measures a server with one
connected `viewRadius=192` client and snapshot serialization after the loop):

| Scenario | Ticks | Lab ms/tick | Connected bench ms/tick | Entities | Snapshot bytes |
|---|---|---|---|---|---|
| default 50 residents + 100 wild + 60 domestic, 1000 ticks | 1000 | — | ~1.30 | 208 | ~112.9 KB |
| default 50 residents + 160 animals (full day) | 2400 | ~0.80 (1-day lab) | ~1.00 | 211 | ~114.3 KB |
| default 50 residents + 160 animals (5-day lab) | 12000 | ~0.62 | — | 209 | ~113.4 KB |
| 50 residents only | 2400 | — | ~0.40 | 52 | ~35.7 KB |
| 200 residents (max) | 60 | — | ~0.91 | 202 | ~141.7 KB |

First full `state` message for a joining client with `viewRadius 192`
(including the attached `map` + `content` events): ~187 KB for the default
world (map payload ~42.1 KB, content payload ~28.9 KB, entities including
preferences/emotions the rest; 200 residents ~263 KB). Town tests
(`tests/town/`): 9 files, 61 tests (~4-5 s; with `tests/town-sim.test.ts`:
10 files, 68 tests). All bounds are deliberately generous; measured numbers
vary by machine/load.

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
    `ResidentPreferences` (favorite social/leisure place, favorite meal venue,
    favorite weather, trait, friends, emotionalSensitivity) for profile/favorite
    icons and highlighting favorite places; `Emotions` (fear, joy, anger,
    sadness, disgust 0..100; `dominantEmotion` for mood indicator); optional
    `ResidentDirective` tooltip (action/target/reason).
  - animal entities (any other spatial kind): `AnimalInfo {species, wild,
    homeId, ownerResidentId}`, `AnimalState {behavior}`,
    `AnimalPreferences` (favoriteBiome, favoriteRest, favoritePrey,
    sociability, buddyGroup, favoriteWeather, activityCycle,
    emotionalSensitivity) and `Emotions` — sprite species + behavior animation,
    wild vs livestock/pet distinction, mood icons and preference tooltips.
  - `kind === "visitor"`: `VisitorInfo {name}` (own entity is
    `welcome.entityId`, transform updated as you move).
- **Events**: `town-weather`/`town-phase`/`town-day` for HUD banners;
  `town-event` (`kind`: work/meal/social/shelter/hunt/restock, `text` is
  display-ready); `chat` for messages; `map`/`content` for static setup.
- **Commands**: send `command` `move {dx,dy}` each tick/change to walk (visitor
  entity walks with collision, speed 0.7 tiles/tick); `say {text}` to chat.
  Optional `requestId` gives a `commandResult`.
- Whole town visibility: join with viewRadius 192 (server default) or larger;
  AOI still works if the operator lowers `VIEW_RADIUS`.
- Map dimensions are 128×128 (`spawn {x:64,y:64}`), with 33 buildings and 13
  POIs; a dashboard must not assume the old 80×80 coordinates or 43 places.

## Tests (`tests/town/`)

- `behavior-tree.test.ts` — engine semantics: selector/sequence short-circuit,
  conditions/actions/inverter/succeeder, cooldown arming/reset, reactive
  priority preemption.
- `map.test.ts` — 128×128 determinism, tile coverage, river/bridge/pond, 33
  non-overlapping buildings with doors, 13 POIs / all 46 place doors reachable,
  pathfinding around water/buildings, road preference & bridge crossing, map
  payload, default view radius coverage, env parsing/validation, resident/
  animal planning, household/role/species counts, allocation helper.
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
- `lifecycle.test.ts` — join map/content/full state, viewRadius 192 and Infinity, multi-participant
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
- `preferences-emotions.test.ts` — preference planning validity/variety/
  determinism for residents and all 11 animal species; place-weight, meal venue
  and generic lunch choice; resident emotion appraisal (needs, weather,
  favorites, friends, crowding, predators, sensitivity, resting/washing);
  live-tree overrides for fear (home calm), disgust (wash), anger (avoid
  social/crowd), sadness (comfort); animal biome/rest matching, rest chance
  and cycles, destination scoring (favorite biome/rest, buddies, weather cover,
  fear, anger/disgust crowding), favorite-prey/anger weighting, animal emotion
  appraisal, calm-vs-fearful rabbit flee-radius integration; replication,
  snapshot save/restore, content payload and AI observation/prompt checks.

## Limitations & future work

- Building interiors are abstracted to door tiles + `indoor` flag; no room
  layout, interior pathfinding or visitor entry interactions.
- No resident health/death, money/wallet/inventory, shopping purchases, crop
  growth, seasons, livestock products or predator attacks on residents; dogs
  follow owners but do not herd or defend; chickens flee foxes/people with a
  small base radius but have no dedicated coop entity.
- Preferences/emotions are deterministic appraisal approximations: there is no
  planning/search over preferences (favorites enter weighted choice and scoring
  rather than hard constraints; urgent needs/weather safety override them), no
  long-term mood memory beyond decaying axes + baseline temperament, and animals
  do not have a literal hunger/food meter (predator drive comes from hunting
  cooldown/activity cycle/anger; forage preference uses favorite biome/rest).
- Residents/animals do not collide with each other (they may overlap at doors
  or while socializing); visitors collide with terrain/buildings only.
- Schedules are compressed to a 120-second day at 20 tps; movement is 0.95
  tiles/tick (~1.58 tiles per game minute at 20 tps) so travel on the 128×128
  map fits meals/shifts/weekend social time. Weekend behavior is modeled via
  role weekend shifts/school off; no holiday calendar.
- External AI: one decision per interval per assigned resident; decisions are
  high-level directives (not free-form path/command control); TTL is fixed from
  interval/tickRate; prompt/response caching, token accounting and per-request
  cost limits are not implemented. AI-dependent state (`TownAIStats`) is
  transient; directives are persisted with absolute tick expiry. Runtime
  switching of a resident's brain is env-only.
- Offline evolution is coarse: clock/weather advance and expired directives are
  cleared, but needs/positions/animals pause (no population simulation while
  offline). Snapshot portability requires the same seed/count configuration.
- Map layout is an authored 128×128 plan; only terrain scatter is seed-driven.
  The 128×128 map increases the join map payload to ~42 KB and first full state
  to ~187 KB (default 50 residents); no RLE is used (raw tile array).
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
  `activitiesSeen`, `events`, `totalEvents`, `needs`, `emotions` (final
  avg/min/max for fear/joy/anger/sadness/disgust across residents),
  `invariants`.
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
  - `observedEmotions` (avg/min/max across every resident observation in the
    day) and `endEmotions` (averages at the end-of-day snapshot).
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
  "map": { /* exact join `map` payload (~42.1 KB for 128x128): tiles, buildings, pois, ... */ }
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
  "emotionsAvg": { "fear": 12, "joy": 48, "anger": 10, "sadness": 9, "disgust": 8 },
  "entityTotal": 212,
  "stats": { "residents": 50, "wildlife": 100, "domestic": 60, "hunts": 0, "socialEncounters": 0, "meals": 0 },
  "msPerTick": 0,
  "residents": [
    { "id": "r01", "name": "...", "role": "farmer", "activity": "sleeping",
      "goal": "sleep", "brain": "bt", "placeId": "home-01", "indoor": true,
      "needs": { "hunger": 82, "thirst": 80, "energy": 92, "social": 70, "hygiene": 88 },
      "emotions": { "fear": 8, "joy": 52, "anger": 9, "sadness": 7, "disgust": 6 },
      "x": 6.5, "y": 8.5 }
  ]
}
```

Samples are recorded at tick `0`, every `sampleEveryTicks` ticks, and at the
final tick if it was not already recorded:
`1 + floor(totalTicks / sampleEveryTicks) + (totalTicks % sampleEveryTicks !== 0 ? 1 : 0)`
sample lines (e.g. 21 samples for 1 day at 120; 61 for 3 days). Each sample
contains a compact resident array (id, name, role, activity, goal, brain,
placeId, indoor, needs, emotions, x, y), `emotionsAvg` per sample and animal
counts by species; 1-day default traces are larger than before because of the
128×128 meta map and extra preference/emotion fields (still roughly a few
hundred KB). `counts`, `animalCounts`, `needsAvg` and `emotionsAvg` are enough
for aggregate analysis without reading the resident array.

### Determinism

The simulation uses no wall-clock time or `Math.random`; with the same options
and seed, two runs produce identical day metrics (ignoring `elapsedMs` /
`msPerTick`), identical summary fields (ignoring `elapsedMs`, `msPerTick`,
`snapshotMs`, `tracePath`, `samples`), and identical trace samples (ignoring
per-sample `msPerTick`) and `meta` (ignoring `recordedAt`). The observer
participant key and visitor spawn are fixed, so observer presence is
deterministic. `tests/town-sim.test.ts` verifies determinism across two recorded
runs plus arg parsing/defaults/validation, trace schema/counts (including resident emotion averages and per-sample
`emotionsAvg`), zero-animal and non-dividing `sampleEvery` final-sample edge
cases.

### Measured benchmarks & default behavior

Measured in this workspace (Node 22, 20 tps, single process, no sockets;
timings vary by machine/load; `snapshotMs` ~1 ms), default seed 0x70a1d0 on
the 128×128 map. Observer visitor is included in end entities/snapshot bytes
and resident emotion averages:

| Scenario | Ticks | ms/tick | Elapsed | Snapshot bytes | End entities | End animals (wild/domestic) | Events (hunts/meals/restock) |
|---|---|---|---|---|---|---|---|
| default 50 + 100 wild + 60 domestic, 1 day | 2400 | 0.796 | 1910 ms | 114,384 | 211 | 159 (99/60) | 4 / 31 / 1 |
| default, 3 days | 7200 | 0.651 | 4688 ms | 112,923 | 208 | 156 (96/60) | 15 / 98 / 3 |
| default, 5 days | 12000 | 0.618 | 7417 ms | 113,372 | 209 | 157 (97/60) | 22 / 174 / 5 |
| 100 residents + 100 wild + 60 domestic, 3 days | 7200 | 0.935 | 6735 ms | 149,654 | 261 | 159 (99/60) | 12 / 116 / 3 |

Default 50/100/60, 5-day run observations (all invariants zero across 101
observations; 10-day run also all-zero invariants, `ms/tick` ~0.609, snapshot
~114.9 KB):

- Day 1 (Mon, `clear>rain>clear>rain>overcast>rain>clear`): activity histogram
  over 21 observations (1050 resident-observations): sleeping 397, commuting
  258, working 188, sheltering 61, leisure 51, eating 40, studying 34,
  socializing 15, resting 3, washing 3. End of day: hunger 72.16 / thirst 41.34
  / energy 46.14 / social 72.34 / hygiene 54.56. Observed avg hunger 80.26 /
  thirst 57.32 / energy 68.67 / social 68.77 / hygiene 77.52. Observed
  emotions avg fear 7.31 / joy 62.89 / anger 25.27 / sadness 7.19 /
  disgust 17.48 (observed max fear 73, anger 81, joy 100, disgust 55 — the
  fear/anger/disgust thresholds do fire for some residents).
- Day 2 (Tue, `clear>storm>rain>clear>rain`): observed avg hunger 71.64 /
  thirst 48.88 / energy 62.66 / social 69.57 / hygiene 67.95; end-of-day avg
  social 75.06 / hygiene 51.62; observed emotions avg fear 7.67 / joy 67.71 /
  anger 29.63 / sadness 6.63 / disgust 19.45; events include 8 hunts, 31 meals,
  19 shelter, 61 social, 40 work.
- Day 3 (Wed): observed avg hunger 70.0 / thirst 47.53 / energy 61.61 / social
  72.17 / hygiene 69.05; end social 76.72 / hygiene 61.70; observed emotions
  fear 7.95 / joy 66.79 / anger 32.55 / sadness 8.24 / disgust 21.13.
- Day 4 / Day 5: observed social 72.10 / 76.56, end social 83.42 / 71.52;
  observed hygiene 70.82 / 69.13, end hygiene 69.12 / 48.32; final avg hunger
  68.76 / thirst 45.88 / energy 43.40 / social 71.52 / hygiene 48.32; final
  emotions avg fear 6.98 / joy 64.56 / anger 18.86 / sadness 9.18 / disgust
  13.98 (final min fear 0 / joy 49 / anger 7 / sadness 0 / disgust 7, max
  fear 44 / joy 84 / anger 32 / sadness 28 / disgust 23). Cumulative 5-day
  event totals: hunts 22, meals 174, restock 5, shelter 77, social 249,
  work 228, weather 30, phase 20, day 5.
- 10-day run (two full weeks incl. weekend days 6-7, `ms/tick` ~0.609):
  observed social 68.8–81.2 and end-of-day social 68.7–83.4 every day
  (weekend days: observed 76.77 / 81.22, end 83.16 / 81.62), observed hygiene
  66.0–77.5 with end-of-day avg 48.3–69.1; observed hunger 69.2–80.3,
  thirst 46.5–57.3, energy 59.7–68.7 (end energy 41.2–48.2) with regular
  pre-meal/bed dips, so needs stay meaningful and never trivially maxed.
  Resident observed emotion averages stay in a stable band: fear ~7.3–9.7,
  joy ~62.9–68.9, anger ~22.8–37.1, sadness ~5.8–8.7, disgust ~14.6–23.1,
  with individual spikes reaching fear 80–90, anger 72–100, joy 95–100,
  disgust 48–59. Brief individual low-social dips occur but never persist for
  a day; socializing, sheltering, work, school, meals and sleep all continue
  normally on rain-heavy and weekend days.
- Animals: hunts draw down wildlife (total 160→157 over 5 days; domestic stays
  60) while daily restock (1 event/day, max 2/species) keeps species from
  vanishing; species never exceed base allocation (`speciesOverBase = 0`).
- Multi-day wellbeing and preference/emotion behavior are guarded by
  `tests/town/wellbeing.test.ts` (7 scaled days incl. weekend/rain, needs
  stability, determinism) and `tests/town/preferences-emotions.test.ts`
  (preference planning, appraisal, behavioral overrides, animal scoring/flee,
  replication/persistence/AI observation).
- Earlier social/hygiene tuning history (superseded): social used to decay
  ~0.04/tick awake against only +0.06/tick net socializing and was blocked by
  rain while shelter isolated residents; hygiene only washed at ≤15 with +55
  restore. That was fixed by rebalanced rates, indoor social-venue sheltering,
  company/friend/co-location bonuses, both-participant encounter boosts and the
  daily morning wash (+62, urgent threshold 28); the labs above confirm the fix
  holds after the 128×128 enlargement and preferences/emotions additions.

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
  trace/emotion-metrics/determinism tests (short 1-day runs).
