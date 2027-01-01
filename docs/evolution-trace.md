# World evolution trace (JSONL)

`scripts/world-evolution-sim.ts` can stream a compact, machine-readable trace of
a headless Survival Island simulation, `scripts/island-town-sim.ts --record
<path>` records the same survival trace format for the optional island-town
scenario (`SURVIVAL_SCENARIO=island-town`, `meta.gameId:
"survival-island-town"`), `scripts/island-life-sim.ts --record <path>` records
the same survival trace format for the optional island-life scenario
(`SURVIVAL_SCENARIO=island-life`, `meta.gameId: "survival-island-life"`), a
real server (`pnpm start`) can optionally record the same trace with
`TRACE_RECORD_PATH`, and `scripts/town-sim.ts --record <path>` streams an
analogous town evolution trace (see §Town traces below). All formats are
consumed by the interactive observer dashboard
(`clients/observer/index.html`), which replays or live-follows them. Both
scenarios use the unchanged survival trace schema — only `meta.gameId`, the
128×128 `希望岛` map payload and the entity kinds differ (island-town adds
`villager`, `construction-site`, `shelter`, `storehouse`, `workshop`;
island-life reuses existing `villager`/`shelter`/`campfire`/`storehouse`/
`workshop`/`crop`/`rabbit`/`boar`/`wolf`/resource kinds). For island-life the
legacy `ecology` sample field remains at its initial values because the legacy
daily ecology is skipped, and `LifeEcology` (including its persisted `stats`
counters), `LifeSettlements`/`LifeAgent` stage/settlement membership and new
facility/storage/crop fields, `LifeStorage` stock, `LifeTasks` tasks/goals, and
broadcast `life-event` payloads (`byName`, cause-free death text,
`settlement`/`stage`/`leisure`/`plant`/`harvest`/`task`/`build buildingKind`)
are not traced (no schema change);
they are game state/events and do not alter trace lines.

The trace is **JSON Lines** (UTF-8, one JSON object per line, each line
terminated by `\n`):

1. The first line is a `meta` object describing the simulation and containing
   the full map payload for every space (or the single town map).
2. Every following line is a `sample` object: a point-in-time snapshot of the
   world's global state, counts, resource levels and all spatial entities.
3. Town history streams may additionally interleave `event` lines: timestamped,
   categorized, replayable records (see §Replayable event lines and §Town daily
   history directories). Unknown record types are still ignored.

The current schema version is `1`. Version 1 is backward-compatible with
traces recorded before the `ecology` sample field was added: `ecology` is
additive and optional per sample, and older traces without it remain valid.

## Recording a trace

```bash
# 8 in-game days, 4 bots (half on the main island, half on the islet), one
# sample every 120 ticks (10 samples/day):
pnpm sim:world --days 8 --players 4 \
  --record examples/traces/evolution-demo.jsonl --sample-every 120

# Compact 1-day trace, JSON summary on stdout:
pnpm sim:world --days 1 --players 2 \
  --record /tmp/evolution.jsonl --sample-every 600 --json

# Existing behavior without --record is unchanged.
pnpm sim:world --days 10 --players 16

# Island-town scenario trace (same survival JSONL schema; meta.gameId is
# "survival-island-town", spaces.default is the 128×128 希望岛 map):
pnpm sim:island-town --days 2 --record /tmp/island-town.jsonl --sample-every 120

# Island-life scenario trace (same survival JSONL schema; meta.gameId is
# "survival-island-life", spaces.default is the 128×128 希望岛 map):
pnpm sim:island-life --days 2 --record /tmp/island-life.jsonl --sample-every 120
```

Relevant CLI flags:

| Flag | Meaning |
| --- | --- |
| `--record <path>` | Write the JSONL trace to `<path>` (parent directories are created; the file is overwritten; streamed line-by-line so memory use stays bounded). Omit to disable trace recording. |
| `--sample-every <n>` | Record a sample every `n` ticks (positive integer, default `120`). `1` records every tick; values larger than the run length yield only the initial and final samples. |
| `--days <1..3650>` | Simulated in-game days (1200 ticks/day at 20 tps; default 10). |
| `--players <0..200>` | Silent bot participants (default 2). When `>= 2`, half are teleported to the islet space at tick 0. |
| `--quiet` / `--json` | Control stdout summary output only; they do not change the trace. |

The file is written synchronously as the simulation runs and closed on
completion or error. Invalid arguments print an error and usage and exit with
code `2`. When `--record` is passed, the printed summary also includes
`tracePath` and `samples`. For the island-town lab (`scripts/island-town-sim.ts`) and island-life lab
(`scripts/island-life-sim.ts`), trace-recording failures are fatal rather than
silently ignored: a nonexistent or unwritable path throws a clear
`Failed to start trace recording at <path>: ...` or
`Failed to finish trace recording at <path>: ...` error, exits `1`, and emits
no metrics JSON/`tracePath`.

## Recording a live server

A real `pnpm start` server can optionally write the same JSONL trace while it is
running, so the observer's live-follow mode can watch a real live world instead
of the headless lab. Recording is opt-in and survival-only:

| Environment variable | Meaning |
| --- | --- |
| `TRACE_RECORD_PATH` | Optional trace output path; unset/empty disables recording. In single-world mode (no `WORLDS`) this is the exact JSONL file path. In multi-world mode (`WORLDS` set) it is treated as a directory receiving one `<worldId>.jsonl` per survival world; demo worlds are skipped. Setting it when no survival world exists (for example `GAME=demo` single-world, or a `WORLDS` list with only demo worlds) fails startup with a clear error. |
| `TRACE_SAMPLE_EVERY` | Positive integer ticks between samples (default `120`); invalid values fail startup. |

Only Survival Island worlds (`survival`) are supported. Example commands:

```bash
# Single world: write tmp/live.jsonl inside the repository root so the
# observer server (which serves the repository root) can read it.
TRACE_RECORD_PATH=tmp/live.jsonl TRACE_SAMPLE_EVERY=120 pnpm start

# Island-town scenario (still GAME=survival; meta.gameId is
# "survival-island-town", spaces.default is 128×128 希望岛):
SURVIVAL_SCENARIO=island-town TRACE_RECORD_PATH=tmp/island-town-live.jsonl \
  TRACE_SAMPLE_EVERY=120 pnpm start

# Island-life scenario (still GAME=survival; meta.gameId is
# "survival-island-life", spaces.default is 128×128 希望岛 by default):
SURVIVAL_SCENARIO=island-life TRACE_RECORD_PATH=tmp/island-life-live.jsonl \
  TRACE_SAMPLE_EVERY=120 pnpm start

# Multi-world: tmp/live-traces is a directory; writes
# tmp/live-traces/alpha.jsonl (beta:demo is skipped).
WORLDS="alpha:survival,beta:demo" TRACE_RECORD_PATH=tmp/live-traces \
  TRACE_SAMPLE_EVERY=120 pnpm start
```

The scenario is selected with `SURVIVAL_SCENARIO=island-town` or
`SURVIVAL_SCENARIO=island-life` (module-load env; see `docs/island-town.md` and
`docs/island-life.md`) for `GAME=survival` or `WORLDS="<id>:survival"`
entries. The recorder then writes `meta.gameId: "survival-island-town"` or
`"survival-island-life"` and the scenario map payloads (`spaces.default` name
`希望岛`, width/height from `SURVIVAL_TOWN_MAP_SIZE` or
`SURVIVAL_LIFE_MAP_SIZE`, default 128×128; `spaces.islet` still sized/seeded by
`SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED`), while the JSONL record fields
and schema stay identical to default survival; the default 2-day island-town
lab completes 42 buildings at tick 1900 and the default 2-day island-life lab
keeps 50/50 islanders (0 deaths, this probe run 0.686/0.747/0.707/0.689
ms/tick for 2/5/10/20d, 4 planned settlements at every probe, transitions
4/0/8/0/0, 4/0/11/2/0, 4/0/13/4/0, 4/0/16/6/0, tasks created/completed/expired/
active 18/8/0/10, 33/13/15/5, 49/29/19/1, 86/61/23/2; stage distributions 2d
4 village, 5d 3 village+1 town, 10d 1 camp+1 village+2 towns, 20d 2
village+2 towns; animals live in herds (rabbits 109/105/84/102, boars
35/52/46/18, wolves 8 throughout; herd counts 12/11/9/6) and appear as
clusters in the trace map; island-life map payload adds `"5": "path"` for
planned lane/lot/trail tiles and the observer renders it as 小径; storage/
settlement/LifeTasks fields, `LifeCreature.herdId` and task events are not
traced)
with the unchanged schema.

Then start the observer server and open the live dashboard:

```bash
pnpm serve:observer
# open in a browser:
# http://127.0.0.1:5174/clients/observer/index.html?trace=/tmp/live.jsonl&follow=1
```

Trace paths must resolve **inside the observer server's served root** (the
repository root by default, or `--root <dir>`); both `?trace=` and
`/api/trace?path=` reject paths escaping that root with `403`. Use a
root-relative path such as `tmp/live.jsonl` (gitignored) or
`examples/traces/live.jsonl` inside the repository. A filesystem absolute path
like `/tmp/live.jsonl` is interpreted relative to the served root; storing a
trace outside the repo requires starting the observer with a matching `--root`
(or moving/copying the trace into the repository root).

Live trace semantics (shared schema/builders with the lab; you can load and
compare lab `--record` traces and live traces with the same observer):

- The `meta` line is written at startup after snapshot restore and offline
  catch-up, before the ticker starts, with the same schema v1 fields and map
  payloads. `worldId` is the actual server world id, `tickRate` is the server's
  configured tick rate, and `days` / `players` are `0` (a live run is
  open-ended and player count is unknown at startup).
- The initial sample (`sampleIndex: 0`) is written at the starting tick (`0`
  for a fresh world, or the restored/offline-advanced tick) and reflects the
  post-restore/post-catch-up state. Periodic samples are recorded every
  `TRACE_SAMPLE_EVERY` ticks relative to that start tick; a final sample is
  written on graceful shutdown (`SIGINT`/`SIGTERM`) at the last tick if that
  tick was not already recorded. `sampleIndex` increments by 1 per sample.
- `deaths` is cumulative player death transitions observed since recording
  started. `msPerTick` is a diagnostic wall-clock average of step time (not
  deterministic); drive playback timing from `tick` / `sampleIndex`, as in the
  lab.
- The trace file is **truncated on server start**, so a restart begins a fresh
  trace; with live follow the observer sees the file shrink and triggers its
  `X-Reset: 1` reset/reparse path. Lines are written synchronously, complete
  and line-by-line (no buffering); there is no file lock, so use one writer per
  trace path.
- Trace I/O errors (open/write/close) are logged as warnings and disable
  recording for that world; they never crash the server or interrupt the tick
  loop or saves. After a failure no further trace lines are written until the
  server is restarted with a working path.
- Only one process may write a given trace path. In multi-world mode each
  survival world writes its own `<worldId>.jsonl` under `TRACE_RECORD_PATH`.

## Recording schedule

Samples are taken in this order, with `sampleIndex` starting at `0` and
incrementing by 1:

1. **Initial sample** at `tick: 0`, after `onCreate`, bot joins and the islet
   teleport of every second bot.
2. **Periodic samples** whenever `ticks % sampleEveryTicks === 0` (and that tick
   has not already been recorded).
3. **Final sample** at the end of the run if the last tick was not already
   recorded.

With the default `--sample-every 120` and `--days 1` (1200 ticks) this yields 11
samples at ticks `0, 120, 240, ..., 1200`.

## `meta` line

```json
{
  "type": "meta",
  "version": 1,
  "gameId": "survival-island",
  "worldId": "sim",
  "tickRate": 20,
  "ticksPerDay": 1200,
  "sampleEveryTicks": 120,
  "recordedAt": 1790000000000,
  "days": 8,
  "players": 4,
  "spaces": {
    "default": {
      "space": "default",
      "name": "主岛",
      "width": 64,
      "height": 64,
      "tiles": [0, 0, 2, 3, "..."],
      "biomes": { "0": "water", "1": "sand", "2": "grass", "3": "forest", "4": "rock" },
      "floodable": [123, "..." ]
    },
    "islet": { "space": "islet", "name": "副岛", "width": 32, "height": 32, "...": "..." }
  }
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | `"meta"` | Line discriminator. |
| `version` | `1` | Trace schema version (bumped on incompatible field changes). |
| `gameId` | `"survival-island"` (or `"survival-island-town"` / `"survival-island-life"` in the opt-in scenarios) | Game definition id. |
| `worldId` | string | World id: `"sim"` in the lab, or the actual server world id for a live trace. |
| `tickRate` | `20` | Fixed simulation rate (Hz, `dtMs = 1000 / tickRate`); the live server writes its configured rate. |
| `ticksPerDay` | `1200` | Ticks per in-game day (60 s at 20 tps). |
| `sampleEveryTicks` | integer | Effective `--sample-every` / `TRACE_SAMPLE_EVERY` interval. |
| `recordedAt` | number | Wall-clock timestamp in epoch milliseconds (`Date.now()`). Not deterministic. |
| `days` / `players` | integer | Planned simulation length and bot count in the lab; `0` for live server traces (open-ended, unknown at startup). |
| `spaces` | object | Map payload per space id in `SPACE_IDS` (`default`, `islet`), keyed by space id; each value is `buildMapPayload(space)` from `games/survival/map.ts` (`space`, `name`, `width`, `height` row-major `tiles`, `biomes`, and sorted `floodable` tile indices). Default survival: `主岛` 64×64 + `副岛` 32×32. Island-town scenario: `希望岛` 128×128 by default (scenario `SURVIVAL_TOWN_MAP_SIZE`) + `副岛` 32×32. Island-life scenario: planned `希望岛` 128×128 by default (scenario `SURVIVAL_LIFE_MAP_SIZE`; `island-plan.ts`) + `副岛` 32×32; its `biomes` adds `"5": "path"` for planned village lanes/lots and connecting trails when path tiles are present (schema otherwise unchanged; observer renders `path` as 小径). |

## `sample` line

```json
{
  "type": "sample",
  "sampleIndex": 0,
  "tick": 0,
  "day": 1,
  "timeOfDay": 0,
  "season": "spring",
  "weather": "clear",
  "tide": "low",
  "playersAlive": 4,
  "deaths": 0,
  "counts": { "rabbit": 14, "boar": 8, "player": 4, "tree": 53, "portal": 2 },
  "countsBySpace": {
    "default": { "rabbit": 10, "boar": 6, "tree": 35, "player": 2 },
    "islet": { "rabbit": 4, "boar": 2, "tree": 18, "player": 2 }
  },
  "resources": {
    "tree": { "total": 53, "remaining": 159, "depleted": 0 },
    "stone": { "total": 20, "remaining": 40, "depleted": 0 },
    "driftwood": { "total": 17, "remaining": 34, "depleted": 0 },
    "berry_bush": { "total": 21, "remaining": 63, "depleted": 0 },
    "iron_rock": { "total": 10, "remaining": 20, "depleted": 0 },
    "herb": { "total": 16, "remaining": 32, "depleted": 0 }
  },
  "ecology": {
    "default": { "vegetation": 85, "capacity": 100, "starvationDeaths": 0, "birthsSuppressed": 0 },
    "islet": { "vegetation": 85, "capacity": 100, "starvationDeaths": 0, "birthsSuppressed": 0 }
  },
  "entityTotal": 164,
  "msPerTick": 0,
  "entities": [
    { "id": 2, "kind": "portal", "space": "default", "x": 38.5, "y": 32.5 },
    { "id": 4, "kind": "tree", "space": "default", "x": 27.5, "y": 40.5, "remaining": 3 },
    { "id": 97, "kind": "rabbit", "space": "islet", "x": 12.5, "y": 9.5, "hp": 10 },
    { "id": 152, "kind": "player", "space": "default", "x": 31.5, "y": 32.5, "hp": 100 }
  ]
}
```

### Global fields

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | `"sample"` | Line discriminator. |
| `sampleIndex` | integer | 0-based sequential sample index. |
| `tick` | integer | World tick at which the sample was taken (0 at initial lab sample; `days * 1200` at lab end; the starting/restored tick at initial live sample and the final tick on graceful live shutdown). |
| `day` | integer | Current in-game day (1-based) from the world singleton `WorldClock`. |
| `timeOfDay` | number in `[0, 1)` | Fraction of the day from `WorldClock` (`0` = dawn; night starts at `0.7`). |
| `season` | `"spring" \| "summer" \| "autumn" \| "winter"` | Current season from `Season` on the world entity. |
| `weather` | `"clear" \| "overcast" \| "rain" \| "storm"` | Current weather from `Weather` on the world entity. |
| `tide` | `"low" \| "high"` | Current tide level from `Tide` on the world entity. |
| `playersAlive` | integer | Number of living `player` entities (without the `Dead` component) across all spaces. |
| `deaths` | integer | Cumulative player death transitions tracked since the run/recording started (monotonically non-decreasing). |
| `counts` | `{ [kind]: number }` | Live spatial entities grouped by entity `kind`, summed across all spaces. |
| `countsBySpace` | `{ [space]: { [kind]: number } }` | Same counts grouped per space id in `SPACE_IDS` (`default`, `islet`); zero-count kinds are omitted. For every kind, the per-space counts sum to `counts[kind]`. |
| `resources` | object | Always contains all six keys `tree`, `stone`, `driftwood`, `berry_bush`, `iron_rock`, `herb`; see below. |
| `ecology` | object | Optional additive field: per-space ecology state keyed by space id (`default`, `islet`); see below. Always written by the current recorder; older traces may omit it. |
| `entityTotal` | integer | Number of spatial entities in `entities` (equals the sum of `counts`). Global entities such as the `world` singleton are excluded. |
| `msPerTick` | number | Wall-clock performance: lab elapsed milliseconds divided by ticks completed so far, or live average step duration, rounded to 3 decimals (`0` at the initial sample). Diagnostic only, not deterministic. |
| `entities` | array | All live spatial entities (those with a transform), ascending by entity id. |

### `resources` per kind

| Field | Meaning |
| --- | --- |
| `total` | Number of entities of this resource kind. |
| `remaining` | Sum of `ResourceNode.remaining` across those entities (`0` for depleted nodes). |
| `depleted` | Number of nodes with `remaining <= 0`. |

### `ecology` per space

Every space id in `SPACE_IDS` is present (`default`, `islet`). Values are read
from the persisted `Ecology` component on the world singleton and normalized
with `normalizeEcology` / `ecologyCapacity` from `games/survival/ecology.ts`
(so malformed or missing component data falls back to deterministic defaults
rather than throwing). Capacity is scaled by each space's area via
`ecologyCapacity(space)` (`ECOLOGY_CAPACITY_PER_AREA = 100`; at default world
scale both `default` and `islet` resolve to `100`, and scaled runs scale
capacity by area).

| Field | Type | Meaning |
| --- | --- | --- |
| `vegetation` | number | Current vegetation pool for the space, `0..capacity`, rounded to 3 decimals (rounded again to 3 decimals by the recorder). |
| `capacity` | number | Vegetation capacity for the space from `ecologyCapacity(space)`, rounded to 3 decimals. |
| `starvationDeaths` | integer | Cumulative herbivore starvation deaths in that space (monotonically non-decreasing over the run). |
| `birthsSuppressed` | integer | Cumulative herbivore births/refills suppressed by scarcity in that space (monotonically non-decreasing over the run). |

`ecology` is an additive optional field in schema version `1`; older traces
without it are still valid and load in the observer (which hides the ecology
stats/chart when no sample carries ecology data). Live-followed traces use the
same per-sample normalization path, so ecology data appears as new samples
arrive without changing the live-tail API.

### `entities` entries

Every entry has:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | integer | Entity id (monotonic, never reused). |
| `kind` | string | Entity kind (`player`, `tree`, `rabbit`, `portal`, `trader`, `crop`, `campfire`, `chest`, `wall`, `bed`, `corpse`, etc.; island-town scenario samples additionally include `villager`, `construction-site`, `shelter`, `storehouse`, `workshop`; island-life samples include `villager`, `shelter`, `storehouse`, `workshop`, `crop`, NPC-built `campfire`, `rabbit`/`boar`/`wolf` and resources). |
| `space` | string | `transform.space` (falls back to `"default"`). |
| `x`, `y` | number | Continuous tile coordinates inside the space map, rounded to 2 decimals. |

Optional fields are present only when the entity has the corresponding
component:

| Field | Type | Source |
| --- | --- | --- |
| `hp` | number | `Health.current`, rounded to 1 decimal. |
| `remaining` | number | `ResourceNode.remaining` (integer harvests left before depletion). |
| `lit` | boolean | `Campfire.lit`. |
| `ready` | boolean | `Crop.ready`. |

Components are intentionally not dumped; the trace stays compact and only
includes the fields needed for playback and timeline charts.

## Recording scaled worlds

The survival game reads `SURVIVAL_WORLD_SCALE` (0.5..8, default 1),
`SURVIVAL_MAP_SEED` and `SURVIVAL_ISLET_SEED` at module load (see
`docs/survival-validation.md` §World scaling & seeds). Running the lab with the
same environment variables records traces for larger maps; the observer handles
arbitrary map dimensions from each trace's `meta`:

```bash
SURVIVAL_WORLD_SCALE=2 pnpm sim:world --days 8 --players 4 \
  --record evolution-2x.jsonl --sample-every 120
```

The summary JSON includes `world.default.{width,height}` and
`world.islet.{width,height}` for the active scale. Island-town scenario maps
are instead sized by `SURVIVAL_TOWN_MAP_SIZE` (`64..192`, default 128) and
seeded by `SURVIVAL_TOWN_SEED`; use `pnpm sim:island-town --map-size ... --seed
... --record ...`. Island-life scenario maps are sized by
`SURVIVAL_LIFE_MAP_SIZE` (`64..192`, default 128) and seeded by
`SURVIVAL_LIFE_SEED`; use `pnpm sim:island-life --map-size ... --seed ...
--record ...` (the scenario map payload is recorded in the same `spaces` meta
field).

## Town traces (JSONL)

The town lab (`scripts/town-sim.ts`, alias `pnpm sim:town`) records a related
but distinct JSONL schema with `meta.gameId === "town"`:

```bash
# 3 simulated days, one sample every 60 ticks (121 samples incl. tick 0 / end)
pnpm sim:town --days 3 --record town-trace.jsonl --sample-every 60
# default cadence (120 ticks): ~61 samples for 3 days
pnpm sim:town --days 5 --record /tmp/town-trace.jsonl
```

1. The first line is `meta` with the full town map payload under `map` (no
   `spaces` map; there is only one 128×128 town map). Fields:
   `type:"meta"`, `version:1`, `gameId:"town"`, `seed`, `config:{residentCount,
   wildlifeCount, domesticCount}`, `tickRate` (20), `ticksPerDay` (2400),
   `sampleEveryTicks`, `recordedAt`, `days`, and `map` (the exact join `map`
   payload: `width`, `height`, 16,384 row-major `tiles`, `biomes`, `legend`
   for 17 tile codes, 33 `buildings`, 18 `pois`, 51 `places`, 17 `regions`,
   `spawn`, `river`, `bridge`; ~52 KB). There is no `players` field for town
   traces.
2. Every following line is a town `sample`:
   `type:"sample"`, `sampleIndex`, `tick`, `day`, `minuteOfDay` (0..1439),
   `timeOfDay` (**"HH:MM" string**), `phase` (`night|dawn|day|dusk`),
   `weekday` (0=Mon..6=Sun), `weather` (`clear|overcast|rain|storm`),
   `season` (`spring|summer|autumn|winter`), `year`, `dayOfSeason` (1..8 within
   an 8-day season / 32-day year), `temperature` (integer °C),
   `temperatureBand` (`freezing|cold|cool|mild|warm|hot|scorching`), `hazard`
   (`{kind,severity,startDay,endDay}` or `null`), `healthAvg`, `sickCount`,
   `securityLevel`, `activeIncidentKind` (additive season/hazard/health/security
   shorthand mirrors; see below),
   `counts` (entity counts by kind incl. `world`, `resident`, `visitor` and all
   11 animal species), `animalCounts` (`total`, `wildlife`, `domestic`,
   `wildBySpecies`, `domesticBySpecies`, `ageClasses: {juvenile,adult,elder}`,
   `ageClassesBySpecies`, `generations: {min,max,mean,maxGeneration,counts}`,
   `phenotypes: {overall,wild,domestic,bySpecies}` where phenotype metrics are
   `{avg,min,max}` per 9 loci), `activityCounts` (13 activity codes),
   `brainCounts: {bt,ai}`, `aiDirectives`, `needsAvg` (5 needs),
   `emotionsAvg` (5 emotions), `stats` (the full `TownStats`: residents,
   wildlife, domestic, hunts, socialEncounters, meals, births, naturalDeaths,
   starvationDeaths, oldAgeDeaths, maxGeneration, plus the additive resident /
   society counters listed below, the 15 economy counters, the 5
   interiors/housing counters and the 10 hazard/health/security counters), `forage`
   (`totalBiomass`, `totalCapacity`, `pools` per 9 biomes `{biomass,capacity}`),
   `residentTemperamentAvg` (5 loci 0..1), `msPerTick`, `entityTotal`,
   `residentLifecycle`, `society`, `economy` (money/accounts/wallets/prices/
   stocks/food/crops summary, additive optional), `interiors`
   (interiors/housing aggregate summary, additive optional), `environment`
   (season/temperature/active-hazard summary, additive optional), `health`
   (health/illness/clinic summary, additive optional), `security`
   (security/incident summary, additive optional), and `residents` — a compact
   array of the residents (initial count plus births, id-keyed): `{id,name,
   role,ageGroup,sex,ageDays,generation,spouseId,childrenCount,activity,goal,
   brain,placeId,indoor,needs,emotions,memoryCount,relationshipCount,
   friendCount,rivalCount,avgAffection,avgTrust,topSkill,roleSkill,socialSkill,
   wallet,health,immunity,illnessKind,illnessSeverity,illnessTreated,symptomatic,
   x,y}` (`wallet` and the health fields are additive, current per-resident values),
   plus `animals` — an additive optional array of individual animal positions
   `{id, species, wild, x, y, ageClass, generation, behavior}` (species names
   as in `wildBySpecies`/`domesticBySpecies`). Current lab and live-history
   recordings always include `animals`; older traces without it remain valid
   and the observer falls back to aggregate-only animal counts. Live-history
   samples also include `visitors`: `[{id, name, x, y, indoor}]`.

   **Additive resident lifecycle, society and stats fields** (present in current
   recordings; older traces without them remain valid and load in the observer):

   - `stats` adds cumulative counters `residentBirths`, `residentDeaths`,
     `residentOldAgeDeaths`, `marriages`, `residentMaxGeneration` (human
     lifecycle) and `memoriesRecorded`, `memoriesForgotten`,
     `friendshipsFormed`, `conflicts`, `skillLevelUps`,
     `relationshipEdgesFormed`, `relationshipEdgesPruned` (memory /
     relationships / skills). The old animal counters keep their original names
     and meaning (`births`, `naturalDeaths`, `oldAgeDeaths`, `maxGeneration`).
   - `residentLifecycle`: `{population, ageGroups:{child,teen,adult,elder},
     sex:{male,female}, generations:{min,max,mean,maxGeneration,counts},`
     `households, couples, pregnancies, occupations, targetOccupations,`
     `missingWorkerRoles}`. `households` is occupied homes; `couples` is living
     married pairs; `missingWorkerRoles` lists staffed worker roles with zero
     current occupants.
   - `society`: `{memories:{total,avgPerResident,maxPerResident,capacity,
     avgImportance,kinds}, relationships:{edges,avgPerResident,maxPerResident,
     maxEdges,avgAffection,avgTrust,avgFamiliarity,avgConflict,friends,
     closeFriends,rivals}, skills:{avgBySkill,topSkills:[{id,avg}],
     avgRoleSkill,avgSocial,avgLearning,maxLevel}, stats:{memoriesRecorded,
     memoriesForgotten,friendshipsFormed,conflicts,skillLevelUps,
     relationshipEdgesFormed,relationshipEdgesPruned}}`. Relationship counts
     are directed edges; `friends` includes `closeFriends`, `rivals` are
     conflict-classified edges.
   - Per-resident fields: lifecycle `ageGroup` (`child|teen|adult|elder`), `sex`
     (`male|female`), `ageDays`, `generation`, `spouseId` (or `null`),
     `childrenCount`; society `memoryCount`, `relationshipCount`,
     `friendCount`, `rivalCount`, `avgAffection`, `avgTrust`, `topSkill`
     (`{id,level}` or `null`), `roleSkill`, `socialSkill`; economy `wallet`
     (integer coins).
   - `society.stats` duplicates the same cumulative counters as `stats`; the
     observer prefers `stats` and falls back to `society.stats`.
   - `economy` (additive optional snapshot built by `buildEconomySummary` in
     `scripts/town-sim.ts`): `{moneySupply, totalMoney, initialMoney,
     conserved, accounts:{residents,market,workplaces,treasury,external},
     wallets:{total,avg,median,min,max,zero}, prices:Record<GoodId,number>,
     priceIndex, stocks:Record<GoodId,number>, householdsFood,
     crops:{plots,growing,ripe,fallow,byCrop:{wheat,vegetables},avgGrowth,
     avgHealth}}`. `moneySupply` is resident wallets + market + workplaces +
     treasury; `totalMoney` includes the external counterparty balance and
     `conserved` is `totalMoney === initialMoney`. `prices` and `stocks` cover
     all 14 goods (`grain`, `flour`, `vegetables`, `eggs`, `milk`, `wool`,
     `fish`, `bread`, `meal`, `ale`, `cloth`, `clothes`, `timber`,
     `furniture`); `priceIndex` is the mean current/base price ratio;
     `stocks` aggregates market + workplace stock; `householdsFood` sums food
     goods in household pantries; `crops` summarizes the 16 field plots.
   - `stats` adds the 15 cumulative economy counters: `moneySupply`,
     `wagesPaid`, `taxesCollected`, `subsidiesPaid`, `reliefSpent`,
     `purchases`, `retailSpent`, `mealsHome`, `mealsPurchased`, `mealsRelief`,
     `cropsHarvested`, `goodsProduced`, `goodsConsumed`, `tradeImports`,
     `tradeExports`. Older recordings without economy fields remain valid and
     load in the observer with economy UI hidden.
   - `interiors` (additive optional snapshot built by `buildInteriorSummary` in
     `scripts/town-sim.ts`): `{buildings, homes, publicBuildings,
     residentsIndoor, visitorsIndoor, residentsAtHome, residentsInPublic,
     visitorsAtHome, visitorsInPublic, occupiedHomes, overcrowdedHomes,
     avgTier, tiers:{"1","2","3"}, avgHomeComfort, avgHomeCleanliness,
     avgHomeCondition, avgPublicComfort, avgPublicCleanliness,
     avgPublicCondition, furniture:{beds,tables,decor}, serviceUsage:
     {tavernSeats,tavernSeatCapacity,clinicBeds,clinicBedCapacity,
     schoolDesks,schoolDeskCapacity,shopCounters,shopCounterCapacity}}`.
     `buildings` = `homes` + `publicBuildings` (33 buildings, 18 homes and 15
     public buildings in the default town); `tiers` counts homes by tier 1..3
     and `avgTier` is the mean home tier; `avgHome*` averages are over homes
     while `avgPublic*` are over public buildings (0..100); `furniture` sums
     owned beds / tables / decor across homes; `occupiedHomes` /
     `overcrowdedHomes` count homes with residents and homes above their tier
     capacity; `serviceUsage` reports occupied vs capacity seats / beds /
     desks / counters for tavern / clinic / school / shop.
   - `stats` adds the 5 cumulative interiors/housing counters:
     `interiorVisits` (successful visitor interior enter commands),
     `homeUpgrades` (completed home tier upgrades), `furnitureBought`
     (furniture/decor items purchased for homes), `homeCleanings` (household
     cleaning actions) and `homeRepairs` (household-funded repairs). Older
     recordings without interiors fields remain valid and load in the observer
     with interiors UI hidden.
   - `environment` (additive optional snapshot built by `buildEnvironmentSummary`
     in `scripts/town-sim.ts`): `{season, year, dayOfSeason, temperature,
     temperatureBand, hazard, hazardsStarted, hazardDays}`. `season` is
     `spring|summer|autumn|winter` over an 8-day season and 32-day year
     (`dayOfSeason` 1..8); `temperature` is the integer °C after season,
     weather, phase and hazard offsets; `temperatureBand` is
     `freezing|cold|cool|mild|warm|hot|scorching`; `hazard` is the active
     extreme-weather window `{kind, severity, startDay, endDay}` (`kind` is
     `heatwave|drought|coldsnap|flood`, `severity` 1..3, inclusive
     `startDay..endDay`) or `null`; `hazardsStarted` / `hazardDays` are the
     cumulative since-start counters. Top-level `season`, `year`,
     `dayOfSeason`, `temperature`, `temperatureBand` and `hazard` mirror the
     summary.
   - `health` (additive optional snapshot built by `buildHealthSummary`):
     `{avgHealth, minHealth, maxHealth, avgImmunity, sick, symptomatic,
     incubating, illnesses, recoveries, illnessDeaths, clinicVisits}`.
     `avgHealth` / `minHealth` / `maxHealth` are over living residents and
     `avgImmunity` is the mean immunity (0..100); `sick` is currently ill
     residents split into `symptomatic` and `incubating`; `illnesses`,
     `recoveries`, `illnessDeaths` and `clinicVisits` are cumulative counters.
     Top-level `healthAvg` and `sickCount` mirror current values.
   - Per-resident health fields: `health` (1..100), `immunity` (0..100),
     `illnessKind` (`cold|flu|heatstroke|foodborne|injury` or `null`),
     `illnessSeverity` (0..3), `illnessTreated` (boolean) and `symptomatic`
     (boolean).
   - `security` (additive optional snapshot built by `buildSecuritySummary`):
     `{level, activeIncident, lastIncident, lastIncidentDay, cooldownUntilDay,
     patrols, incidents, resolved, prevented}`. `level` is the 0..100 security
     level; `activeIncident` / `lastIncident` are incident views `{id, kind,
     day, placeId, severity, status, victimId, otherId, responderId,
     reportedTick, resolveTick, resolvedTick, lossCoins, injuryHealthLoss}` or
     `null`, where `kind` is `theft|dispute|accident|predator_sighting` and
     `status` is `pending|resolved|prevented|unresolved`; `patrols` and the
     incident counters are cumulative. Top-level `securityLevel` and
     `activeIncidentKind` mirror current values.
   - `stats` adds the 10 cumulative hazard/health/security counters:
     `hazards`, `hazardDays`, `illnesses`, `recoveries`, `illnessDeaths`,
     `clinicVisits`, `incidents`, `incidentsResolved`, `incidentsPrevented`
     and `patrols`. Older recordings without environment/health/security fields
     remain valid and load in the observer with the corresponding UI hidden.

**Town trace data limitations**

- `residents` always have positions (`x,y` in tile coordinates). Current
  recordings also include individual `animals` positions (and live-history
  samples include `visitors`); there is still no generic `entities` array and
  no per-entity animal genome/lifecycle dump. Traces recorded by older tools or
  older lab builds may omit `animals`; the observer then falls back to
  aggregate-only animal counts and never invents animal markers.
- Memory / relationship / skill data is summary only (`society` aggregates plus
  per-resident counts, `topSkill`, `roleSkill`, `socialSkill`): the trace does
  **not** include individual memory records, relationship edge lists or full
  skill maps. Per-resident `topSkill` is `null` for residents with no practised
  skill.
- Lab traces written by `scripts/town-sim.ts --record` carry only cumulative
  `stats` counters, not per-event records; the lab event breakdown
  (`resident-born`, `resident-died`, `marriage`, `resident-aged`,
  `relationship`, etc.) is printed in the lab summary/stdout. Replayable event
  records are written by the live town history recorder (`type:"event"` lines,
  see below), and the observer shows them in an event stream panel + band
  markers when present (lab summaries still visualise cumulative counters and
  optional cumulative chart series).
- Town samples use the town shape above (no survival `resources`, `ecology`,
  `countsBySpace`, spatial `entities`, or `tide`; town `season` comes from the
  additive environment summary). `msPerTick` is diagnostic wall-clock time and
  must not drive playback timing (use `tick` / `sampleIndex`).
- Economy data is **summary only**: the trace has aggregate accounts, wallet
  quantiles, prices, stocks and crop stage counts, not per-resident ledgers,
  per-good price history beyond one value per sample, per-household pantries
  or per-plot crop dumps. Cumulative flows live in `sample.stats` (they are
  not duplicated per event); there is no economy event log. `meta.config` only
  contains `residentCount`, `wildlifeCount`, `domesticCount` (no goods catalog
  or base prices), so the observer carries the 14-good Chinese names and base
  prices as a built-in fallback matching `games/town/content.ts` and appends
  any unknown good ids present in `economy.prices`/`stocks` by id.
- Interiors/housing data is **summary only**: the trace has aggregate home /
  public-building quality averages, tier counts, furniture totals, service
  occupancy and indoor counts, not per-building dumps, per-room layouts,
  per-resident home ids/comfort fields or an interior event log. Town resident
  samples carry no home fields (only `indoor` and `placeId`), so the observer
  never invents per-resident home tier/comfort for map tooltips and charts
  only what `interiors` / `stats` provide.
- Environment/health/security data is **summary only**: `environment` carries
  the current season/temperature/active hazard window and cumulative hazard
  counters, not a weather/hazard event timeline beyond the samples; `health`
  carries aggregate health/illness counters plus only current per-resident
  health/illness fields (no diagnosis/treatment event log); `security` carries
  only the active and last incident detail plus cumulative counters (no full
  incident list or per-place history). There is no event log in trace lines.
  Legacy traces without these fields still load with the new UI hidden;
  partially missing summary fields render placeholders (`—`) instead of
  invented values.
- `days` in `meta` is the planned run length; samples are at tick 0, every
  `sampleEveryTicks`, and the final tick if not already sampled. The town lab
  writes synchronously line-by-line, so the observer's live-follow mode works
  while `pnpm sim:town --record` is still writing (see §Live observation).
- **Dynamic map updates (construction)**: broadcast `mapDelta` is recorded as
  a normal trace/history event line (`name:"mapDelta"`, `kind:"construction"`,
  `category:"construction"`, `text:"地图更新"`, `data:{tiles,buildings,places,
  interiors}`). The town lab and live history recorder also apply each delta to
  their map copy (tiles/buildings/places/interiors upserts via
  `applyTownMapDelta`), and the recorder rebuilds its map from baseline +
  persisted completed/sites via `applyConstructionToMap` on signature changes
  so new-day meta maps include restored/offline structures. Completion deltas
  repeat the footprint/door tiles idempotently; place payloads include `door`
  and additive `tileX`/`tileY`. `town-event` kinds `construction`
  (started/halfway/completed) and `housing` (`phase: "move"`) remain in the
  event stream under `construction`/`economy`. Observer/dashboard parse and
  live-tail apply trace `mapDelta` records to `meta.map` and suppress them from
  the visible event list; observer replay therefore shows the latest structure
  state across the trace/day for all samples.

### Replayable event lines (`type:"event"`)

Town daily-history streams interleave `sample` lines with `event` lines. Each
event line is self-contained and ordered by `tick` (then by line order):

```json
{"type":"event","tick":364,"day":1,"minuteOfDay":218,"timeOfDay":"03:38",
 "name":"town-event","kind":"meal","category":"daily",
 "text":"高若曦 is having breakfast at Oak End.",
 "data":{"residentId":"r04","residentName":"高若曦","placeId":"home-04"}}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | `"event"` | Line discriminator. |
| `tick` / `day` | integer | World tick and 1-based day (`floor(tick / ticksPerDay) + 1`). |
| `minuteOfDay` / `timeOfDay` | `0..1439` / `"HH:MM"` | Game clock time derived from the tick. |
| `name` | string | Source broadcast event: `town-event`, `town-weather`, `town-hazard`, `town-season`, `chat`, `work`, `mapDelta` (unknown broadcast events are kept generically). `mapDelta` records carry tiles/buildings/places/interiors in `data`. |
| `kind` | string | Specific kind (`meal`, `birth`, `death`, `marriage`, `wage`, `trade`, `harvest`, `housing` incl. construction household `move`, `construction`, `hazard`, `illness`, `incident`, `work`, `chat`, `weather`, ...; for `town-weather` it is the new weather kind). |
| `category` | string | Filter bucket: `life`, `daily`, `economy`, `health`, `safety`, `environment`, `chat`, `work`, `construction`, `other`. |
| `text` | string | Human-readable description (from the event payload; chat/work/weather/hazard/season events get a derived label). |
| `data` | object | Kind-specific payload fields copied from the broadcast event (e.g. `residentId`, `placeId`, `species`, `incidentId`, `goodId`, ...). |

Session-scoped events (`map`, `content`, `ecology`, `interior`, `dialogue`,
`trade`, `quest`, `ai`, per-session `work` rejections) and pure clock events
(`town-day`, `town-phase`, which are already represented by directories and
samples) are **not** recorded. Event kinds are budget/cooldown-bounded by the
game's existing `emitTownEvent` rules, so the stream is compact and complete
for the events the game actually broadcasts.

### Town daily history directories (live server)

Instead of a single growing trace, a live town world writes a **directory per
in-game day** through the game-agnostic `DailyHistoryArchive`
(`src/server/daily-history.ts`) and the town `TownHistoryRecorder`
(`games/town/history.ts`). `src/main.ts` enables it for town worlds by default
(single-world and `WORLDS` multi-world):

```
<TOWN_HISTORY_DIR>/<worldId>/
  index.json                    {type:"history-index",version,worldId,gameId,updatedAt,days:[...]}
  day-0001/
    day.json                    day manifest/summary (same shape as index entry)
    trace.jsonl                 meta line, then samples + events for that day
  day-0002/
    ...
```

- **`index.json` / `day.json`**: day entries `{day, dir, startTick, endTick,
  startMinuteOfDay, endMinuteOfDay, weekday, closed, samples, events, openedAt,
  closedAt, summary}`. `summary` (written when a day closes) carries residents,
  wildlife, domestic, animals, visitors, season, weather, money supply and key
  cumulative counters (births/natural deaths/resident births/deaths/marriages/
  hunts/meals/imports/exports). Open days have `closed:false`; `index.json` is
  rewritten whenever metadata changes (samples/events counts, day rollover).
- **`trace.jsonl`**: starts with a town `meta` line (same fields as lab traces
  plus `worldId`, `day`, `history:{daily:true,day,version}`; `days:1`,
  `sampleEveryTicks` = effective cadence) and then interleaves `sample` and
  `event` lines. A sample is written when a day opens (day boundary), every
  `sampleEveryTicks` ticks, and at every periodic boundary; events belong to
  the day of their tick. Samples carry the same shape the observer already
  normalizes (residents, `animals`, `visitors`, `environment`, `health`,
  `security`, `stats`, `forage`, `lifecycle`, `society`, `economy`, `interiors`,
  `interaction`) but **not** `msPerTick`/lab-only timing.
- **Rollover**: when the clock day increases, the previous day is closed
  (`closed:true`, `endTick`, summary), its directory finalises, and the next
  day directory opens with its own meta line and initial sample, so every day
  file replays independently.
- **Restart / resume**: snapshots and the history archive are independent. On
  restart the recorder resumes the current day directory (existing
  `trace.jsonl` is appended; `sampleIndex` continues from the existing sample
  count; `index.json` counts are rescanned from the file); a rollback to a day
  older than recorded history is skipped with one warning. Corrupt or missing
  `index.json` is rebuilt from `day-*/day.json` / `trace.jsonl` on startup
  instead of blocking the world.
- **Retention**: `TOWN_HISTORY_RETENTION_DAYS` (default 30; `0` = keep all)
  prunes oldest *closed* day directories once new days open.
- **I/O safety**: history writes are synchronous line appends; errors are
  logged (`town history failed`) and never crash the tick loop or persistence.
  Write failures are reported through `onError` (main logs warnings).

| Env | Default | Meaning |
| --- | --- | --- |
| `TOWN_HISTORY` | `1`/`true`/`on` | Set `0`/`false`/`off` to disable town history recording. |
| `TOWN_HISTORY_DIR` | `<WORLD_DATA_DIR>/town-history` | Base directory; each world writes `<dir>/<worldId>/`. |
| `TOWN_HISTORY_SAMPLE_EVERY` | `max(120, ceil(ticksPerDay / 120))` | Positive integer ticks between history samples. For 20 Hz real-time (`1,728,000` ticks/day) the default is `14400` ticks (~12 real minutes, ~120 samples/day); for the 2400-tick fast lab day it is `120` ticks (20 samples/day). |
| `TOWN_HISTORY_RETENTION_DAYS` | `30` | Keep at most this many day directories, pruning oldest closed days. `0` = unlimited. |

#### Observer history mode (`?history=`)

The observer server adds `GET /api/history?path=<root-relative dir>` returning
the directory's `index.json` (`400` missing path, `403` traversal/escape, `404`
missing directory/index, `422` invalid JSON or missing `days` array). The
observer page accepts a history directory URL:

```
http://127.0.0.1:5174/clients/observer/index.html?history=/data/town-demo/town-history/town-demo
# optional: &day=2 selects a day, &follow=0 disables polling (default follows)
```

In history mode the map panel shows a **每日目录** day selector (each option:
day, season, event count, sample count, archived/in-progress). Selecting a day
loads that day's `trace.jsonl`; the latest open day is live-tailed through
`/api/trace` and the observer polls `index.json` every 3 s, auto-switching to a
new day when the selected latest day rolls over. The same effect works with
plain `?trace=/data/town-history/<world>/day-0002/trace.jsonl` (event lines are
parsed in any trace). Event lines power the **事件流** panel (time + category
color dot + kind badge + text, category filter chips with counts, click to jump
to the nearest sample at/just before that tick, current event highlighted and
auto-scrolled, seasons/days shown when a trace spans multiple days) and small
category-colored ticks along the timeline band chart.

## Observer dashboard consumption

The observer dashboard (`clients/observer/index.html`, served with
`pnpm serve:observer` and opened with `?trace=...`, or loaded via file picker /
drag-and-drop) consumes either trace format directly, with no build step. The
format is detected from the first `meta` line (`spaces` = Survival Island,
including `meta.gameId === "survival-island-town"` and
`meta.gameId === "survival-island-life"` — trace schema unchanged;
`LifeEcology.stats`, `LifeSettlements`/stages (incl. `storehouses`/
`storageCapacity`/`storageFood`/`storageWood`/`storageStone`/`workshops`/
`crops`), `LifeStorage` stock, `LifeTasks` tasks/goals and life-event
fields/events such as `byName`, `settlement`/`stage`/`leisure`/`plant`/
`harvest`/`task`/`build buildingKind` are not traced —
and `meta.gameId === "town"` or `meta.map` without `spaces` = town), and the
UI switches map renderer,
legends, filters, stats sections, band and charts accordingly while keeping
the same playback/live controls:

1. Fetch or load the `.jsonl` text and parse line by line.
2. **Survival meta:** read `spaces` from line 1 (`type:"meta"`): render each
   space from `tiles`/`biomes` (island-life path tiles render as 小径), highlight `floodable` sand tiles during
   `tide:"high"`, and use `tickRate`, `ticksPerDay`, `sampleEveryTicks`, `days`
   and `players` for timeline controls and titles. Map payloads are sent once,
   in meta only.
3. **Town meta:** map `meta.map` to one space (`小镇`, 128×128) and render a
   **top-down pixel-art town view** (no dot markers or flat square tiles): an
   8×8-pixels-per-tile cached pixel terrain atlas (asphalt roads with lane
   dashes/curbs, cobblestone plaza, grass/meadow flowers, layered tree canopies
   for forest/deep forest, furrowed farmland, pasture, orchard trees, wetland
   pools/reeds, rock boulders, water with shoreline foam/waves, trails,
   plank bridges, building foundations), pixel buildings drawn per footprint
   with a pitched roof (lit upper plane, shaded lower plane, ridge, shingles,
   eave shadow, chimney, cupolas), plaster/timber walls, dark-framed windows,
   wooden door at the building's door tile, steps, and type-colored sign/awning
   (bakery/tavern/market stripes, clinic cross), plus small POI pixel props
   (fountain, well, old oak, dock/reeds, scarecrow, fence/hay, signpost).
   Characters are procedural pixel sprites (not circles): residents show head/
   hair or role hat, skin, role-colored torso, arms, legs and shoes with
   activity-specific accessories (tool for `working`, food, book, bag, cup,
   wave arms, stride for commuting/wandering), ground shadow, activity-colored
   foot ring at zoom, AI sparkle, sleeping/shelter glyphs; indoor residents are
   inside buildings and counted in the header instead of drawn on streets.
   `animals` are drawn as species-specific pixel animals (deer/fox/wolf/rabbit/
   bird/cow/sheep/horse/dog/cat/chicken with distinct palettes) and `visitors`
   as teal-clad pixel people; all three are hoverable and filterable. Day/night
   atmosphere tints the map, windows glow warmly and public doors/plaza get
   soft lamp halos after dark; rain/storm adds deterministic slanted rain
   streaks. Filters toggle 居民 / 访客 / 动物 / 建筑 / 地标 / 区域; building/POI
   labels appear only at higher zoom. Hover tooltips show resident details
   (name/id, role, wallet, health/illness, life stage/sex/age/generation,
   family, activity/goal/indoor, place, brain, coordinates, memory/relationships/
   skills, needs, emotions), animal details (species, wild/domestic, age class,
   generation, behavior, coordinates), visitor details, and building/POI details
   (type, footprint, coordinates). When per-resident lifecycle or society fields
   exist, the filter row adds a **居民高亮** selector (全部居民 / 儿童与青少年 /
   老年居民 / 已婚居民 / 高技能前 10 / 社交活跃好友 ≥ 4) that dims other
   residents and adds a highlight ring plus a match count in `#map-summary`.
   Legacy traces without `animals`/`visitors` show aggregate counts and state
   `动物仅有聚合统计`. Timeline/toolbar chips show weekday, phase
   (`night|dawn|day|dusk`) and weather (`timeOfDay` is parsed from
   `minuteOfDay` or the `"HH:MM"` string), plus season/year/day-of-season,
   temperature/band (and active hazard when present), health average/sick count
   and security level/active incident when the new summaries exist. The
   **事件流** panel (in the stats sidebar) and band event ticks are driven by
   `trace.events` (`type:"event"` lines) as described above.
4. Iterate `sample` lines by `sampleIndex`. Each sample is self-contained:
   - **Survival:** draw `entities` by `space`/`kind`/coordinates (optionally
     interpolating positions between consecutive samples using `tick`), show
     `hp`/`remaining`/`lit`/`ready` badges, and drive HUD charts from `counts`,
     `countsBySpace`, `resources`, `playersAlive`, `deaths`, `day`, `timeOfDay`,
     `season`, `weather` and `tide`. Island-town scenario traces require no
     schema change: the new kinds are rendered with dedicated labels/styles and
     shapes (`villager` person figure, `construction-site` amber scaffold,
     `shelter` house, `storehouse` granary, `workshop`), selectable in a new
     `聚落` (`settlement`) filter group. `villager` count is added as a row in
     the population table (when > 0) and the new kinds appear in the other-count
     table; construction sites/buildings get map labels, while villager name
     labels render only for the hovered villager to avoid flooding the map.
     Trace sample entity entries still carry only the existing optional fields
     (`hp`, `remaining`, `lit`, `ready`), so villager roles and construction
     progress are not present in traces. When present, optional `ecology` drives the
     per-space vegetation / capacity chart (solid vegetation lines with dashed
     capacity references) and the ecology stats section (vegetation percent and
     cumulative starvation/suppressed counters); legacy traces without
     `ecology` still load with those UI blocks hidden.
   - **Town:** stats cards (time, day/weekday, phase, weather, residents,
     animals wild/domestic, cumulative births, natural deaths with
     starvation/old-age split, hunts, max/mean generation, social/meals,
     ms/tick). When the newer fields are present, additional cards show
     age-stage distribution (幼/少/成/老), sex split, households/couples/
     pregnancies, resident births/deaths (with old-age split) and marriages/
     max resident generation, memory totals/average, relationship edges with
     friends/rivals, and skill averages/max. Legacy traces without the new
     fields omit those cards. New `residentLifecycle` panel (`#town-lifecycle`):
     population, households/couples/pregnancies, age-stage bars with
     percentages, sex split chips and proportion bar, resident-generation
     mean/range/cumulative max and histogram (`G0`, `G1`, ...), cumulative
     resident counters, a missing-worker-roles warning (`⚠ 缺员职业`) or all-
     staffed confirmation, and occupation chips `current/target`. New `society`
     panel (`#town-society`): memory total / per-resident average / peak /
     capacity / avg importance / recorded / forgotten and memory-kind chips;
     relationship edges / per-resident average / peak / cap, friends / close
     friends / rivals, formed/pruned/friendship/conflict counters, and
     average familiarity / trust / affection / conflict meters; skill averages
     (all skills / role / social / learning / max level / level-ups) and top
     skill bars. Existing panels remain: species chips for all 11 species;
     animal generation histogram, age-class chips, BT/AI/directive counts,
     current activity breakdown and 9-locus phenotype means; resident average
     needs/emotions meters and `residentTemperamentAvg`; and 9 forage-biome
     biomass/capacity bars plus total. Charts: population (wildlife/domestic/
     residents), cumulative births/natural deaths/hunts with toggleable
     starvation/old-age/max-generation series (plus optional resident births/
     deaths/old-age/marriages series when the resident counters exist), forage
     total biomass vs capacity (solid/dashed), average needs (5 series) and
     average emotions (5 series), plus a collapsible **居民与社会** section
     (`#town-society-charts`, 收起/展开 button with `aria-expanded`): 8 charts
     in a responsive 2-column grid — `life` population + age stages, `gen`
     resident generations (mean / max / optional cumulative max), `family`
     households / couples / pregnancies, `memory` memory total + recorded +
     forgotten, `memoryAvg` per-resident average / peak / capacity, `relations`
     edges / friends / close friends / rivals (+ optional formed/pruned),
     `relAvg` average familiarity / trust / affection / conflict, and `skills`
     role / social / learning averages + max level. Every new chart shares the
     timeline selection line, hover crosshair/tooltip, click-to-select sample,
     focus/arrow key stepping, accessible summaries, and per-series legend
     toggle buttons (`aria-pressed`). The time band shows phase and weather with
     a weekday/phase/weather hover tooltip; when the environment summary exists
     it adds a season row and a hazard row (active hazard days colored by kind
     and severity, dark when no hazard), expands its height for town traces,
     adds season/hazard chips to `#band-legend`, retitles the band, and extends
     the hover tooltip with season/year/day-of-season, temperature/band and a
     highlighted active-hazard row (remaining days or ended). Legacy town traces
     keep the original two-row (phase/weather) 44px band, and survival bands are
     unchanged. Legacy town traces (without `residentLifecycle`, `society`, or
     the new per-resident fields) gracefully hide the new sections, cards,
     chart group and highlight selector; partially missing per-sample fields
     render placeholders; unknown fields are ignored.
   - **Town economy (only when `sample.economy` exists):** a new
     `#town-economy-section` panel renders 9 economy cards (money supply,
     total/initial money, conservation ✓/⚠ status, wallet avg/median/min/max,
     zero-wallet count, price index, household food, crop plots/stages) plus a
     conservation note, a stacked account-balance bar and account chips
     (residents / market / workplaces / treasury / external), wallet and crop
     chips (incl. wheat/vegetables, avg growth/health), all 15 cumulative
     economy counters, and a 14-good price/stock detail table (Chinese name,
     price, base price, change vs the previous sample with economy data,
     `▲`/`▼`/`0` indicator, stock with mini bar). The table and all cards update
     when the timeline is scrubbed/clicked. A second collapsible **城镇经济**
     section (`#town-economy-charts`, 收起/展开 button with `aria-expanded` and
     `aria-controls`, collapsed state independent of 居民与社会) adds 9 charts
     in the same 2-column responsive grid: `econMoney` (moneySupply /
     totalMoney / dashed initialMoney with red `!` markers on `conserved:false`
     samples), `econAccounts` (5 account balances), `econWallets`
     (avg/median/min/max), `econPrices` (priceIndex), `econGoodPrices`
     (grain/bread/meal/ale/furniture), `econFood` (household food + cumulative
     mealsHome/mealsPurchased/mealsRelief), `econCrops` (plots/fallow/growing/
     ripe), `econFlows` (wages/taxes/subsidies/relief/retailSpent) and
     `econGoods` (produced/consumed/cropsHarvested/imports/exports + optional
     purchases). Every chart shares the timeline selection line, hover
     crosshair/tooltip (econMoney tooltip shows ✓/⚠ conservation), click-to-
     select sample, focus/arrow-key stepping, accessible summaries and legend
     toggle buttons (`aria-pressed`). Charts use a 0-based y-axis, so a negative
     external account balance is shown exactly in the panel/tooltip but clamped
     to the baseline in `econAccounts`. Toolbar chips, map summary and the
     screen-reader chart summary include economy totals, and town resident map
     tooltips show `wallet` when present. Legacy town traces without `economy`
     (and survival traces) hide the economy panel, charts and toolbar chip
     entirely; collapsing the economy section leaves society unaffected.
     Live-followed town traces that start legacy and later append economy
     samples reveal the economy panel, charts, legends and cards when the first
     economy sample arrives (same caps-change path as lifecycle/society).
   - **Town interiors/housing (only when `sample.interiors` exists):** a new
     `#town-interiors-section` panel (`#town-interiors`) renders cards for
     buildings (homes / public), average home tier, tier distribution
     (T1/T2/T3), average home comfort / cleanliness / condition, public
     building count with average public comfort, furniture totals (beds /
     tables / decor / total), indoor residents / visitors, occupied /
     overcrowded homes, and the 5 cumulative counters (`interiorVisits`,
     `homeUpgrades`, `furnitureBought`, `homeCleanings`, `homeRepairs`). A
     status note warns on overcrowded homes or average cleanliness below 60
     and otherwise confirms normal housing status; the panel also shows home
     vs public quality meters, tier bars, furniture and occupancy chips, and
     `serviceUsage` bars (tavern seats, clinic beds, school desks, shop
     counters vs capacity). A third collapsible **住房与室内** chart section
     (`#town-interiors-charts`, 收起/展开 button with `aria-expanded` /
     `aria-controls`, collapsed state independent of the other two sections)
     adds 6 charts in the same 2-column responsive grid: `intQuality` (home
     comfort / cleanliness / condition; public averages as optional toggles),
     `intTiers` (`avgTier`), `intTierCounts` (T1/T2/T3 counts), `intFurniture`
     (beds / tables / decor / dashed total), `intCounters`
     (interiorVisits / homeUpgrades / furnitureBought / homeCleanings /
     homeRepairs, shown when the counters exist) and `intOccupancy` (indoor
     residents, at-home, in-public, indoor visitors, occupied homes,
     overcrowded homes). Every chart shares the timeline selection line, hover
     crosshair/tooltip, click-to-select sample, focus/arrow-key stepping,
     accessible summaries and legend toggle buttons (`aria-pressed`). Toolbar
     chips, map summary and the screen-reader chart summary include housing
     metrics. Legacy town traces without `interiors` (and survival traces)
     hide the interiors panel, charts, legends and toolbar chip entirely;
     partially missing interior fields render `—`/placeholder text instead of
     inventing values, and live-followed town traces that start legacy and
     later append `interiors` samples reveal the panel, charts, legends and
     cards when the first interior sample arrives (same caps-change path as
     lifecycle / society / economy). Map tooltips do not add per-resident home
     comfort/tier because town resident samples carry no home fields.
     `docs/screenshots/town-observer-interiors.png` shows the six interiors
     charts for a 5-day town trace at sample #100.
   - **Town seasons/hazards/health/security (only when the corresponding
     `environment` / `health` / `security` fields exist):** a combined
     `#town-environment-section` panel (`#town-environment`) shows only the
     groups present in the trace. The **environment** group renders cards for
     season / year / day-of-season, temperature + band (`°C` and Chinese band
     label, e.g. `44 °C · 酷热`), and active hazard (kind / severity / remaining
     inclusive days or `已结束` / `无`), plus cumulative hazard count and hazard
     days (`hazardsStarted`/`hazardDays`, falling back to `stats.hazards`/
     `stats.hazardDays`), start day when active, and a warning note for an
     active hazard or freezing/scorching temperature (or a no-active-hazard
     confirmation). The **health** group renders cards for average / minimum
     health, current sick count with symptomatic/incubating split, cumulative
     illnesses / recoveries, and illness deaths / clinic visits, plus chips for
     average immunity, maximum health, symptomatic and incubating counts and
     average/minimum health meters; it warns on average health below 85, any
     current illness (or high burden at ≥ 5 sick or ≥ 10% of residents) and
     cumulative illness deaths, otherwise confirms normal health. The
     **security** group renders cards for security level (`/100`), active
     incident (kind / severity / day / status or `无`), last incident (with
     lastIncidentDay fallback), cumulative incidents / resolved / prevented and
     patrols, plus chips for last incident day, incident cooldown day and active
     incident place/loss/injury, and a security-level meter; it warns on an
     active incident, security level below 50, ≥ 3 cumulative incidents or
     unresolved incidents, otherwise confirms normal security. Main stat cards
     add compact season/temperature, active hazard, health and security cards;
     toolbar chips, map summary and the screen-reader chart summary include the
     same metrics, and town resident map tooltips add health/immunity and
     illness state when per-resident health fields exist. A fourth independent
     collapsible section (`#town-environment-charts`, 收起/展开 button
     `#town-environment-toggle` with `aria-expanded` / `aria-controls`) adds 6
     charts in the same 2-column responsive grid: `envTemp` (temperature line
     with seasonal background bands and translucent hazard shading; optional
     `hazardSeverity` toggle; y-axis supports sub-zero temperatures), `envHazards`
     (cumulative `hazards` and `hazardDays` plus optional active
     `hazardSeverity`), `healthVitals` (`healthAvg` / `healthMin` / `sick` plus
     optional `symptomatic`), `illnessFlow` (cumulative `illnesses` /
     `recoveries` / `illnessDeaths` / `clinicVisits`), `securityLevel`
     (`securityLevel` plus optional active-incident 0/1 flag) and `securityFlow`
     (cumulative `incidents` / `incidentsResolved` / `incidentsPrevented` /
     `patrols`). Every chart shares the timeline selection line, hover
     crosshair/tooltip (env charts add season / temperature band / active hazard
     rows; securityLevel adds active/last incident rows), click-to-select
     sample, focus/arrow-key stepping, accessible summaries and `aria-pressed`
     legend toggles. Legacy town traces without these fields (and survival
     traces) hide the panel, chart section, legend/toolbar chips and band rows
     entirely; partially missing fields render `—` placeholders and only the
     groups/charts whose capability is present; live-followed town traces that
     start legacy and later append `environment`/`health`/`security` samples
     reveal the panel, charts, legends and cards when the new fields arrive
     (same caps-change path as lifecycle/society/economy/interiors).
     `docs/screenshots/town-observer-hazards.png` shows the six charts for a
     30-day town trace at sample #78 (active summer drought, high temperature,
     illness and security counters visible).
5. Entity ids are stable across samples in Survival traces, so entities can be
   joined from sample to sample; destroyed entities simply disappear and newly
   spawned ones appear with new ids. Town residents are joined by `id` across
   samples (initial roster plus births; dead residents drop out) and markers are
   drawn from each sample's `residents` array. Live-followed town traces that
   start with legacy lines and later append lifecycle/society/economy/interiors
   or environment/health/security fields reveal the new panels, charts, cards,
   legends, band rows and highlight selector when the new fields arrive.
   Unknown optional fields should be ignored for forward compatibility.

Timing should be driven by `tick` (or `sampleIndex`), not `msPerTick`, which is
machine-dependent lab telemetry.

### Observer accessibility & mobile controls

The observer is keyboard-operable: `Space` plays/pauses, `←`/`→` step samples,
`Home`/`End` jump to the first/last sample, the timeline range keeps native
keyboard behavior (and `Space` toggles playback), space tabs use
`role="tablist"`/`aria-selected` with arrow/Home/End navigation, chart canvases
accept sample-step arrows while focused, and focusing the map canvas enables
`+`/`-`/`0` zoom/reset. `?` toggles a shortcut help panel; `Esc` closes help,
then the status banner, then tooltips. Map and chart canvases carry accessible
names plus visually-hidden textual summaries (`#map-summary`, `#chart-summary`)
updated for the current sample; manual sample steps/play-pause are announced via
a polite live region (throttled, not per playback tick). Mobile layouts wrap
toolbar groups, resize charts to the viewport without horizontal overflow, and
meet 44px touch targets; reduced-motion and higher-contrast preferences are
respected. See `docs/accessibility.md` for details and verification summary.

## Live observation

The observer server also exposes `GET /api/history?path=<dir>` for town daily
history indexes; see §Town daily history directories. The rest of this section
covers live-following a single growing trace file.

The observer can follow a trace while `pnpm sim:world --record <file>` or
`pnpm sim:town --record <file>` is still writing it (the same generic server and
live-tail API serve both formats). Start the observer server (Node-built-ins-only
static server plus a live tail API) and record a trace inside the repository root:

```bash
pnpm serve:observer
# prints: Observer server listening on http://127.0.0.1:5174

pnpm sim:world --days 30 --players 8 --record my-trace.jsonl --sample-every 120 --quiet
```

Then open the live dashboard in a browser:

```text
http://127.0.0.1:5174/clients/observer/index.html?trace=/my-trace.jsonl&follow=1
```

`?trace=...` loads the existing file immediately as before, and `follow=1` (or
`follow=true`) turns the **实时跟随 / Live** toggle on automatically. You can
also load `?trace=/my-trace.jsonl` without `follow=1` and click **实时跟随**
afterwards. The toggle is only available for URL-loaded traces (the file picker
and drag-and-drop keep working offline with no server path); it polls about
once per second, appends new `sample` lines without reparsing the whole file,
and advances the displayed sample when you are already at the latest sample.
If you scrub back into history, your selected sample stays put (clamped) while
new data accumulates. The live status indicator shows `● LIVE`, connection
attempts, or a non-fatal fetch/parse error; the last loaded data stays visible.
Live-followed samples pass through the same normalization as initial loads, so
optional `ecology` fields in appended samples update the ecology stats and
chart as they arrive.

The server serves the repository root statically and accepts only `GET`/`HEAD`
with path traversal blocked:

```text
GET /api/trace?path=/my-trace.jsonl&offset=<byte-offset>
```

- `path` is a root-relative (leading `/` optional) or relative path inside the
  served root; paths escaping the root are rejected (`403`). Missing files
  return `404` JSON.
- `offset` is a non-negative integer byte offset (default `0`). The response
  body contains the raw bytes from `offset` to the current end of the file
  (empty body at EOF).
- Response headers: `Content-Type: application/x-ndjson; charset=utf-8`,
  `X-Start-Offset` (byte offset of the first returned byte),
  `X-End-Offset` (pass this as the next `offset`), `X-File-Size`, and
  `Cache-Control: no-store`.
- If `offset` is greater than the current file size (the file was truncated or
  restarted), the server returns `X-Reset: 1`, starts again from byte `0`, and
  sends the full current file. The dashboard detects this, clears its parsed
  data, reparses from 0, and shows a brief reset notice.

Server CLI flags: `--port <n>` (default `5174`), `--host <addr>` (default
`127.0.0.1`), `--root <dir>` (default repository root), and `--help`. Trace
paths must resolve inside the served root (the repository root by default), so
use a relative `--record my-trace.jsonl` path or pass `--root` accordingly.
Offline file-picker / drag-and-drop mode is unchanged and needs no server.

## File size hints

- The `meta` line is roughly 12 KB (12,111 bytes with the 64×64 default island
  and 32×32 islet payloads).
- Each sample is roughly 10–15 KB for a typical world (~160–180 spatial
  entities; ~13 KB measured early in a run, slightly more while wolves are
  active). The optional `ecology` object adds only a few hundred bytes per
  sample.
- At the default `--sample-every 120` there are 10 samples per day plus the
  initial sample: about 140 KB per simulated day, ~1.1 MB for 8 days, and ~4–5 MB
  for 30 days.
- Size scales linearly with entity count and sample count. Use a larger
  `--sample-every` for long runs (e.g. `1200` = one sample per day) to keep
  traces small; samples are streamed synchronously and never buffered in memory.
- Town traces use the same JSONL envelope but a larger 128×128 map meta
  (~52 KB) and a richer per-sample payload (50+ residents with lifecycle,
  society and wallet fields + aggregate stats + `economy` summary): measured
  5-day trace at `--sample-every 120` (101 samples) = ~3.7 MB (~36.6 KB per
  sample); measured 10-day trace at `--sample-every 240` (101 samples) =
  ~3.6 MB (~36 KB per sample). Older traces without the society/lifecycle/
  economy fields are smaller. Increase `--sample-every` for multi-week town
  runs.
