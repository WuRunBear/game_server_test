# Town NPC need-driven house construction

Town residents can now build new homes when housing demand rises. The feature is
code-first, deterministic and game-state driven: daily housing-demand
evaluation, deterministic site placement, conserved treasury/market/carpentry
accounting, builder assignment and travel through the existing behavior tree,
tick-based site progress, completion household moves, dynamic home interiors and
incremental `mapDelta` map updates. No JSON content DSL, no wall-clock time and
no new dependencies are added.

`docs/town.md` remains the merged authoritative summary; this companion holds
the construction contract details, schemas, formulas, events and tests.

---

## 1. Files added / changed

New files:
- `games/town/construction.ts` — demand evaluator (`evaluateHousingDemand`),
  deterministic site search (`findHouseSite`), conserved costs/payments
  (`houseConstructionCost`, `canAffordHouseConstruction`), site start/completion
  (`evaluateConstructionDemand`, `advanceConstruction`), household move
  (`moveHouseholdToNewHome`, `selectCohesiveMovers`, `scoreMoverCandidate`,
  `splitPantryStock`), map synchronization (`syncConstructionMap`),
  `mapDelta` builders (`buildConstructionStartDelta`,
  `buildConstructionCompleteDelta`), `applyConstructionToMap` (map-copy
  rebuild helper for history/lab copies) and systems
  (`createConstructionMapSyncSystem`, `createConstructionSystem`).
- `games/town/homes.ts` — runtime dynamic home/interior definitions and
  all-home lists (`completedHomes`, `activeSites`, `dynamicHomeInteriorDefs`,
  `allHomeInteriorDefs`, `allHomeIds`, `interiorDefForWorld`,
  `homeDisplayName`, `homeDisplayZh`).
- `tests/town/construction.test.ts` — 16 tests covering demand thresholds,
  density trigger/forage capacity, legacy snapshot upgrade, site
  selection/reachability/mapDelta, conserved costs/insufficient resources,
  density timber import conservation, builder travel/work-window
  progress/completion move, deterministic subset household move/pantry split
  (nuclear5, single-parent+4, orphan5, two-nuclear5, spouse/courtship pairs),
  next house (`home-20`), dynamic-home AI/preferences validation, active-site
  exclusion from non-builder brain destinations, restore/offline freeze/
  determinism, mapDelta/history categorization and realtime `townTicks` scaling.
- `docs/town-construction.md` — this document.

Modified files:
- `games/town/components.ts` — persisted+replicated `TownConstruction` world
  singleton (`ALL_TOWN_COMPONENTS`).
- `games/town/content.ts` — `CONSTRUCTION_DEFS`, `ConstructionKind`/`Def`,
  dynamic home helpers (`dynamicHomeNameForNumber`,
  `dynamicHomeZhNameForNumber`, `dynamicHomeInteriorDef`,
  `homeHouseholdNumber`, `homeIdForHousehold`, `homeNameForNumber`,
  `homeZhNameForNumber`), `buildInteriorContentEntry`, `extraInteriors`
  content option, additive content payload `constructionDefs`, `building`
  activity and `build` goal.
- `games/town/map.ts` — `computeTownZones(map.tiles, width, height)` helper and
  `applyTownMapDelta(map, patch)` for applying broadcast map deltas to map
  copies (history/lab/derived maps).
- `games/town/pathfinding.ts` — `rebuild(map)` support for map mutations.
- `games/town/systems.ts` — `createConstructionMapSyncSystem` first in system
  order, `createConstructionSystem` after `interiorsSystem`; passes assigned
  `constructionSiteId` and `activeConstructionSiteIds` to the resident
  behavior-tree context.
- `games/town/brains.ts` — `construction-branch` (`build-site` action) below
  urgent needs/illness/breakfast and before normal work/school; active sites
  excluded from non-builder destination candidates (social/leisure lists,
  nearest-place meal/errand/shelter lookups, friend/comfort/shelter favorites,
  wander fallback) and treated as non-indoor by weighting.
- `games/town/interiors.ts` — dynamic completed-home interior states,
  daily/offline/summary all-home handling, `interiorDefForWorld` validation,
  `homeIdList(world?)` (all homes with world; baseline 18 otherwise), and
  construction timber-kit holdback in daily/offline home-upgrade reserves.
- `games/town/ai.ts` / `games/town/preferences.ts` — completed dynamic homes
  accepted in `validateDecisionTarget`/`validPlaces`/interior observation
  resolution; `isIndoorPlaceId` recognizes `home-N` with optional
  `constructionSiteIds` exclusion and `residentPlaceWeight` honors it.
- `games/town/human-system.ts` — marriage home search scans `allHomeIds`
  (baseline + completed dynamic homes).
- `games/town/interaction.ts` — dialogue/home labels use dynamic home display
  names/interior defs; home `building` activity label.
- `games/town/index.ts` — seeds `TownConstruction`, re-syncs construction map on
  join, passes live places + `extraInteriors: dynamicHomeInteriorDefs(world)`
  to content, exports `construction.js`/`homes.js` helpers.
- `games/town/history.ts` — `construction` event category; `buildTownHistoryEvent`
  records `mapDelta` as a normal history event record
  (`name:"mapDelta", kind:"construction", category:"construction",
  text:"地图更新", data:{tiles,buildings,places,interiors}`), recorder applies
  it to its map copy and tracks construction signature via
  `applyConstructionToMap` so new-day meta maps include restored/offline
  structures.
- `games/town/offline.ts` — active sites freeze (no offline progress,
  completion, payment, stats or events); completed dynamic homes persist.
- `scripts/town-sim.ts` — applies broadcast `mapDelta` to the lab trace map
  copy and appends `type:"event", name:"mapDelta"` records to recorded JSONL
  traces.
- `clients/town/index.html` / `clients/observer/index.html` — construction site
  rendering, `mapDelta` incremental updates (camera/selection preserved),
  `施工中` label/badge/disabled enter, `building` activity/`build` goal and
  construction event kind label.

---

## 2. `TownConstruction` component

Persisted + replicated world singleton (`components.ts`,
`ALL_TOWN_COMPONENTS`; plain JSON):

```ts
interface TownConstructionComponent {
  nextHomeNumber: number;       // starts 19
  lastDemandDay: number;        // starts 0
  lastStartDay: number;         // starts 0
  totalStarted: number;
  totalCompleted: number;
  sites: ConstructionSite[];
  completed: CompletedStructure[];
}
```

`ConstructionSite` (active site; id is the final home id):
```ts
{
  id: string;                 // e.g. "home-19"
  kind: "house";
  name: string;               // "New Home 19"
  zh: string;                 // "新居 19"
  x: number; y: number; w: number; h: number;
  door: { x: number; y: number };
  startedDay: number;
  laborRequired: number;      // townTicks(60)
  laborDone: number;
  builderIds: string[];       // resident ids (≤ maxBuilders)
  laborCoins: number;
  materialCoins: number;
  timberCost: number;
}
```

`CompletedStructure` (completed dynamic home):
```ts
{
  id: string; kind: "house"; type: "home";
  name: string; zh: string;
  x: number; y: number; w: number; h: number;
  door: { x: number; y: number };
  completedDay: number;
}
```

`ensureConstruction(world)` creates defaults when `TownConstruction` is missing
(legacy snapshots) and normalizes malformed/partial state: `nextHomeNumber` is
at least `19` and at least `max(parsed home numbers) + 1`; `totalStarted` /
`totalCompleted` default to list lengths; sites/completed entries get their
`kind: "house"`, door copies and finite counters. On join/onCreate/first tick,
`syncConstructionMap` restores persisted sites/completed homes onto the live
map before sending `map`/`content`.

---

## 3. `CONSTRUCTION_DEFS.house` (code-first definition)

`CONSTRUCTION_DEFS` is keyed by `ConstructionKind` (currently `"house"`, open
for future kinds). `house` values:

| Field | Value |
|---|---|
| `label` / `zh` | `House` / `住宅` |
| `footprint` | `{ w: 5, h: 4 }` tiles |
| `mapType` / `interiorType` | `home` on completion; active site map type `construction` |
| `tier` / `capacity` | `1` / `4` (tier-1 `home-tier-1` interior layout) |
| `timberCost` | `3` timber from `TownEconomy.market.stock` (kit size) |
| `laborCoins` | `20` coins |
| `laborRequired` | `townTicks(60)` labor units (1 per active builder per tick; scaled with `TOWN_TICKS_PER_DAY`) |
| `maxBuilders` | `2` |
| `namePrefix` / `zhNamePrefix` | `New Home` / `新居` → `New Home 19` / `新居 19` starting at 19 |
| `demand.headroomThreshold` | `6` |
| `demand.overcrowdedTriggers` | `true` |
| `demand.densityResidentsPerHome` | `3` (trigger when `residents > homes * 3`) |
| `demand.maxConcurrentSites` | `1` |
| `demandCheckMinute` | `420` (07:00 game time) |
| `workStartMinute` / `workEndMinute` | `420` / `1140` (07:00–19:00) |

Helper formulas:
- `houseIdForNumber(n)` / `homeIdForHousehold(n)` → `home-${padStart(2,"0")}`
  (`home-19`, `home-20`, …).
- `dynamicHomeNameForNumber(n)` → `New Home ${n}`;
  `dynamicHomeZhNameForNumber(n)` → `新居 ${n}`.
- `dynamicHomeInteriorDef(n, name?, zh?)` → tier-1 home interior schema
  (`access: "private"`, `capacity: 4`, `layoutId: "home-tier-1"`,
  `tierLayoutIds` all tier layouts, `services: []`, `openMin/closeMin: null`).
- `homeTierCapacity(tier)` remains `4 / 6 / 8` for tiers 1/2/3.

---

## 4. Demand evaluation

`evaluateHousingDemand(world)`:
- `homeOccupancy`: counts living `ResidentInfo.homeId` per home.
- `homeIds = allHomeIds(world)` = baseline `home-01..home-18` plus completed
  dynamic homes (sorted by home number).
- Per-home capacity: `TownInteriors.buildings[homeId].tier` → tier capacity
  `4/6/8` (missing state defaults to tier 1 = 4).
- `capacity = Σ cap`; `headroom = Σ(cap - occ)`; `overcrowded` = number of
  homes with `occ > cap`; `full` = number with `occ >= cap`; `residents =
  Σ occ`; `homes = homeIds.length`; `densityResidentsPerHome = 3`,
  `densityLimit = homes * 3`, `density = residents > densityLimit`.

Daily evaluation (`createConstructionSystem`): runs when
`clock.day > construction.lastDemandDay && clock.minuteOfDay >= 420` (07:00),
then sets `lastDemandDay = day`. Skips silently with a structured reason and
no events when not eligible:
1. `already_evaluated` — already ran for this day.
2. `site_active` — `sites.length >= maxConcurrentSites` (1).
3. `already_started_today` — `lastStartDay === day` (max one start/day).
4. `no_need` — not `(overcrowdedTriggers && overcrowded > 0) || headroom <= 6
   || density` (i.e., no overcrowding, headroom > 6 and residents ≤ homes×3).
5. `insufficient_resources` — treasury cannot cover coins (+ any density
   timber-import coins) or local timber kit unavailable outside density mode.
6. `no_site` — no valid deterministic site.
7. `started` — site created.

Default 50-resident probe (0 animals, 20 days): 3 completed houses
`home-19..home-21` (21 homes, population 61), no concurrent-site violation or
runaway construction, money conserved.

Site id/name use `nextHomeNumber` (skipping any existing map/completed/site id,
then incrementing; `home-19` first, `home-20` after completion/next site).

---

## 5. Conserved funding & accounting

`houseConstructionCost(economy, def)` with `timberCost = 3`:
- `materialCoins = 3 * marketPrice(economy, "timber")` (market price at
  evaluation time; default timber price 2 → 6 coins unless prices moved).
- `laborCoins = def.laborCoins` (20).
- `totalCoins = materialCoins + laborCoins`.
- `canAffordHouseConstruction` (local-stock helper): `market.stock.timber - 3
  >= productionReserve(economy, "timber")` and `treasury >= totalCoins`.

Start funding in `evaluateConstructionDemand` (conserved accounting):
- `timberReserve = productionReserve(economy, "timber")`;
  `timberShort = max(0, timberReserve + 3 - stock)`.
- `importTimber = demand.density ? timberShort : 0`; `importCoins =
  importTimber * wholesalePrice(economy, "timber")` where
  `wholesalePrice = max(1, prices.timber - 1)`.
- **Local kit**: if `stock - 3 >= reserve`, remove 3 timber from
  `market.stock.timber` (floor; removes zero key).
- **Density-only import**: under density pressure only, if local stock is
  short, the missing kit is imported from external traders at wholesale price:
  `market.stock.timber` ends at `stock + importTimber - 3` (= reserve when
  starting from a short stock), `externalBalance += importCoins`, and treasury
  pays `totalCoins + importCoins`. Overcrowding-only/headroom-only shortfalls
  do **not** import and return `insufficient_resources`.
- Payment: `treasury -= totalCoins + importCoins`; `market.cash +=
  materialCoins`; `carpentry.cash += laborCoins` (workplace entry created with
  `{cash:0, stock:{}}` if absent).
- `auditTownMoney(world).conserved` remains true; no coins are minted/burned.
  Insufficient treasury (including import coins) or non-density timber shortage
  blocks the start with no payment.

**Home-upgrade timber holdback**: the daily interiors pass and offline housing
pass hold back one new-house timber kit (`3`) from market timber when any
active construction site exists, any home is overcrowded, density pressure
applies, or `headroom <= 6`. Upgrades use reserve
`productionReserve("timber") + holdback`, so housing upgrades/furniture do not
starve NPC construction demand while normal growth still upgrades when stock
exceeds the combined reserve.

---

## 6. Deterministic site selection & map update

`findHouseSite(world, sim, construction, day)`:
- Candidate grid from margin `2` tiles; footprint must be fully inside the map.
- Every footprint tile must be `TILE_GRASS` or `TILE_MEADOW` and must not be
  occupied by: spawn tile, any existing building footprint or door tile, any
  POI tile, any crop plot tile, or any entity transform tile (current tile
  occupied set).
- Door candidates on the footprint perimeter, adjacent to a walkable outside
  tile (`approach`) not occupied; candidates scored by distance from spawn
  plus deterministic hash jitter
  (`hash32(seed, day, nextHomeNumber, tx, ty, dir, 0xd00a)`).
- Footprint candidates scored by distance from center to spawn +
  `hash32(seed, day, nextHomeNumber, x, y, 0x51e)` jitter, sorted ties by
  y/x/door.
- Each candidate is validated by temporarily stamping `TILE_BUILDING` +
  `TILE_DOOR`, rebuilding `sim.pathfinder`, and checking A* reachability from
  spawn to the new door, the approach tile, every existing building door and
  every POI; invalid candidates are reverted; first valid candidate wins.
  Reachability validation is capped at the first **24** candidate trials;
  deterministic ordering is unchanged and there is no edge-centre door bias.

On start:
- tiles footprint → `TILE_BUILDING`, door tile → `TILE_DOOR`;
- `map.buildings`/`map.places`/`sim.places` get building type `construction`
  (maps name to the dynamic home name);
- `syncConstructionMap` rebuilds `map.zones = computeTownZones(map.tiles, w, h)`
  and `sim.pathfinder.rebuild(map)`;
- footprint `TownEcology.plantBiomass` is cleared (`adjustPlantBiomass(-all)`
  on each footprint tile) and `TownForage.biomes[biome].capacity` is reduced by
  `FORAGE_BIOME_DENSITY[biome]` once per footprint tile of that biome (even
  when its standing biomass was already 0; biomass is clamped to the new
  capacity); the reduction is applied idempotently across `syncConstructionMap`;
- affected resident/animal motion paths containing blocked tiles are cleared.

On completion:
- building/place map type flips `construction` → `home`;
- `TownInteriors` gets the dynamic tier-1 state via `ensureInteriors` /
  `ensureDynamicHomeInteriors`;
- `buildConstructionCompleteDelta` emits the new home interior entry (with
  door) and map buildings/places update.

---

## 7. Builders, behavior tree & work progress

`pickBuilders(rows, maxBuilders, excludedIds)` (rows sorted by resident id):
1. living `carpenter` residents first (not assigned to another active site);
2. then living adults/elders as fallback (`ageGroup` `adult`/`elder`);
3. up to `maxBuilders = 2`.

On each `advanceConstruction` tick, dead/missing builders are removed and
replaced deterministically by the same selection when `< maxBuilders`;
`builderIds` order changes are persisted.

Behavior tree (`brains.ts`): after urgent needs / illness / breakfast and before
work-or-school, a `construction-branch` condition `activeConstructionSite(ctx)`
checks:
- the resident is an assigned builder for an active site (`ctx.constructionSiteId`);
- current minute is within `420..1139` (07:00–19:00);
- the sim place exists and `place.type === "construction"`.

`actionBuildSite` travels to the site (`travelToPlace(siteId, "build",
"building")`). The site is outdoor (`place.kind === "building" &&
place.type !== "construction"` is false, so `indoor` remains `false`); on
arrival state is `{ activity: "building", goal: "build", placeId: siteId,
indoor: false, brain }`. Outside the work window the condition fails and
residents return to normal routine; builders still walk/commute during the
window.

Progress in `advanceConstruction(world, sim, ctx)` (per tick, only inside
`420 <= minute < 1140`): each assigned builder contributes `+1 laborDone` when:
- state `activity === "building"` and `goal === "build"`;
- `state.indoor === false`;
- not transient-busy (`ResidentMotion.busyUntilTick <= tick`);
- near the site (`Math.hypot(x - (door.x+0.5), y - (door.y+0.5)) <= 2.25`)
  or `state.placeId === site.id`.

Sites with no active builders pause (no progress/decay); progress caps at
`laborRequired`. Halfway event fires when crossing `laborRequired / 2`.

---

## 8. Completion & household move

When `laborDone >= laborRequired`, the site moves to `completed`:
- `CompletedStructure` gets `type: "home"`, `completedDay = day`, name/zh,
  footprint and door; `totalCompleted += 1`; `sites` drops it.
- Map flips building/place type to `home`; dynamic interior state/def exists;
  content/visitor/marriage/interior systems see the new home via `allHomeIds`/
  `allHomeInteriorDefs`/`interiorDefForWorld`.
- Household move (`moveHouseholdToNewHome`):
  - group living residents by `homeId` (sorted id within each home); each old
    home's actual tier capacity comes from `homeCapacity(world, id)` (4/6/8);
  - candidates are other occupied homes sorted by: overcrowded (`occ > cap`)
    first, then full (`occ >= cap`), then highest occupancy, then home id; the
    first candidate in this order is chosen and always yields a **non-empty**
    mover set, so an overcrowded home is never bypassed in favor of a
    non-overcrowded home;
  - if all occupants fit the new home's capacity 4, the whole household moves;
    otherwise deterministic `selectCohesiveMovers` searches every non-empty
    subset of the chosen home's living occupants of size ≤4 and
    `scoreMoverCandidate`/`compareMoverCandidates` pick the best-scored subset
    (deterministic lexicographic resident-id tie-break). Ranking prioritizes:
    1. `oldSafe` — no old-home minor is left behind with all its in-home
       parents moved (keeps old-home minors with a parent when one exists);
    2. `meetsMin` — moves at least `max(0, occupants - oldCapacity)` for
       old-home capacity relief;
    3. `strict` — strict coherence: no spouse split, no courtship split, no
       moved minor without a moved parent, no old-home minor left unsafe;
    4. `movedSafe` — no moved minor lacks a moved parent;
    5. fewer spouse splits, then fewer courtship splits;
    6. preference score: intact spouse/courtship pairs, moved parented minors
       and orphan minor cohorts, minors, adults and total movers;
    7. larger subset (up to 4), then lexicographic resident id key;
    a deterministic non-empty fallback still takes up to 4 occupants from the
    chosen home if no subset was scored;
  - deterministic edge outcomes: a nuclear family of 5 (2 parents + 3 minor
    children, >4) splits as one parent + all children (4 movers; the other
    parent stays); a single parent + 4 minor children falls back to the
    deterministic sibling minor cohort (4 children move, parent stays);
    orphan minor cohorts (no in-home parents) are allowed and move up to 4
    minors; spouse/courtship pairs stay intact when capacity permits; two
    nuclear families of 5 in one home move one family (4 movers, old home
    relieved to 6); two overcrowded homes prefer the lexicographically earlier
    id (`home-01` over `home-04`);
  - each mover updates `ResidentInfo.homeId` to the new id and `.household` to
    the home number, updates `ResidentFamily.homeId`, and records a milestone
    memory (`importance: 30`, `valence: 12`, `placeId: structure.id`,
    `summary: "Moved into New Home N"`);
  - pantry: if the old home becomes empty, its pantry entry (or `{stock:{}}`
    when absent) moves to the new home and the old key is deleted. On a partial
    move, each good splits exactly as `moved = floor(qty * movers /
    oldOccupants)`, `stayed = qty - moved`; the new home always gets a pantry
    entry `{stock: moved}` and the old pantry (when present) keeps
    `{stock: stayed}`;
  - emits `town-event` kind `housing` phase `move` when at least one mover.

**Dynamic homes in AI/preferences/interiors**: completed dynamic homes are
included in AI `validPlaces`, `validateDecisionTarget` accepts them via
`interiorDefForWorld` (active construction sites remain invalid),
`interiors.current` resolves runtime interior defs, `homeIdList(world?)`
returns all homes (baseline 18 without a world), `isIndoorPlaceId` recognizes
`home-N` with optional `constructionSiteIds` exclusion, and
`residentPlaceWeight` honors that exclusion (active sites are weighted outdoor
/non-indoor).

**Active construction sites in brains**: active site ids are excluded from
non-builder destination candidates: social/leisure lists (`uniqueValidPlaces`),
nearest-place lookups for meals/urgent food/lunch/errands/shelter
(`nearestPlace`), awake friend places, comfort/shelter favorites and wander
fallback. Residual site references are weighted non-indoor via
`residentPlaceWeight` + `constructionSiteIds`; `systems.ts` passes both the
assigned `constructionSiteId` and `activeConstructionSiteIds` to the brain
context. Assigned builders are routed to the site only by the dedicated
`construction-branch` (`build-site`, within 07:00–19:00), never by general
destination lists.

Next home number continues (`home-19` → `nextHomeNumber = 20` → `home-20`).

---

## 9. Events, mapDelta & history

### `town-event` kind `construction` (cooldown `townTicks(5)`, event budget)

- `phase: "started"`: `{ phase, id, homeId, name, zh, structureKind: "house",
  tile (door tile index), x, y, w, h, door: {x,y}, laborRequired, builderIds,
  builderNames, laborCoins, materialCoins, timberCost, startedDay }`; text
  `"<builders> started building New Home N."`.
- `phase: "halfway"`: `{ phase, id, homeId, name, zh, structureKind, tile,
  laborDone, laborRequired, builderIds }`; text `"New Home N construction
  reached halfway."`.
- `phase: "completed"`: `{ phase, id, homeId, name, zh, structureKind, tile,
  x, y, w, h, door, completedDay }`; text `"New Home N was completed."`.
- `town-event` kind `housing` phase `"move"`: `{ phase: "move", homeId,
  fromHomeId, residentIds, day }`; text
  `"<name> and N others moved into New Home N."`.

### Broadcast `mapDelta` (via `ctx.emitAll("mapDelta", payload)`)

Payload shape (`MapDeltaPayload`; all four arrays are emitted, empty where
unchanged; clients tolerate omitted arrays):
```ts
{
  tiles: Array<{ x: number; y: number; code: number }>;
  buildings: MapBuildingPayload[]; // {id,type,name,x,y,w,h,door}
  places: ContentPlace[];          // {id,kind,type,name,door,tileX,tileY}
  interiors: Array<Record<string, unknown>>; // ContentInteriorPayload entries incl. door
}
```
- **Start**: tiles = footprint (`TILE_BUILDING`) + door (`TILE_DOOR`), building
  and place with `type: "construction"`, `places` carry both `door` and
  additive `tileX`/`tileY`, `interiors: []`.
- **Complete**: tiles = the same footprint (`TILE_BUILDING`) + door
  (`TILE_DOOR`) so a map copy that missed the start delta still receives them
  idempotently; building and place flip to `type: "home"`; `interiors:
  [buildInteriorContentEntry(dynamicHomeInteriorDef(...), door)]`; places carry
  `door` + `tileX`/`tileY`.

`applyTownMapDelta(map, patch)` (`map.ts`) applies the same upserts to map
copies. `buildTownHistoryEvent` now records broadcast `mapDelta` as a normal
history event line:
`{ type:"event", name:"mapDelta", kind:"construction", category:"construction",
text:"地图更新", data:{ tiles, buildings, places, interiors } }`.
`TownHistoryRecorder.onGameEvent` applies each delta to its map copy and queues
that event line; the recorder also tracks a construction signature
(`completed` + active `sites`) and rebuilds its map from the baseline via
exported `applyConstructionToMap(map, { completed, sites })` whenever state
changes, so a new-day `meta.map` after restart/offline catch-up includes
restored/completed structures. `scripts/town-sim.ts` applies deltas to the lab
trace map and appends matching `mapDelta` event lines to recorded JSONL traces.
`categorizeTownHistoryEvent` maps construction events to category
`"construction"`; other events map as before. Observer/dashboard behavior:
observer parses/applies trace `mapDelta` records to `meta.map` during static
parse and live tail, suppresses them from the visible event stream, and shows
the latest structure state across the trace for all samples; the town
dashboard normalizes map-delta places to `{id,kind,type,name,tileX,tileY}`
(falling back to `door`) and applies updates incrementally without resetting
camera/selection.

### Content payload additions (`buildTownContentPayload`)

Additive join-time fields: `constructionDefs` (array of serialized
`CONSTRUCTION_DEFS` entries with footprint/mapType/interiorType/tier/
capacity/timberCost/laborCoins/laborRequired/maxBuilders/namePrefix/
zhNamePrefix/demand/demandCheckMinute/workStartMinute/workEndMinute),
`activities` now includes `building`, `goals` includes `build`, `interiors`
includes dynamic completed-home entries (`extraInteriors` from
`dynamicHomeInteriorDefs(world)`), and `places` reflects live map places
(baseline + active sites/completed homes) on join.

Client contract: the town dashboard handles `mapDelta` incrementally (queued
until `map`/`content`, applies tiles/buildings/places/interiors, rebuilds
terrain/legend/selectors/detail/map summary, preserves camera and selection,
does not reset roster or refit), renders active sites as amber/scaffold
`施工中` buildings with disabled enter, and renders completed homes/interiors
through the existing home path. The observer has a `construction` event kind
label (`建造`).

---

## 10. System order, persistence & offline

`createTownSystems` order:
1. **`createConstructionMapSyncSystem`** (FIRST each tick): ensure
   `TownConstruction`; `syncConstructionMap` re-applies restored/completed/
   active structures to map, zones, pathfinder, places and dynamic interiors
   (idempotent via baseline cache signature).
2. `clockSystem`
3. `hazardsSystem`
4. `ecologySystem` (local wake-slot ecology)
5. `humanLifecycleSystem`
6. `healthSystem`
7. `societySystem`
8. `securitySystem`
9. `aiPlanSystem`
10. `residentSystem` (builder context / BT)
11. `economySystem`
12. `interiorsSystem`
13. **`createConstructionSystem`**: daily 07:00+ demand evaluation (after
    economy/interiors) then per-tick site progress/completion.
14. `animalSystem`
15. `visitorSystem`
16. `workSystem`
17. `exposureSystem`

Persistence/offline:
- `TownConstruction` is persisted/replicated; active sites and completed
  structures restore exactly.
- Offline evolution freezes active sites: no labor progress, completion,
  payment, stats or events occur offline; completed dynamic homes persist and
  remain available to interiors/content/marriage.
- On restore, `syncConstructionMap` re-applies persisted completed homes and
  active sites to the fresh map closure before map/content are sent and on the
  first tick; legacy snapshots missing `TownConstruction` get the safe default
  state.
- Dynamic home interiors are ensured by `ensureInteriors`/
  `ensureDynamicHomeInteriors` and included in daily/offline housing passes,
  `summarizeTownInteriors`, visitor enter validation and content payload.

---

## 11. Tests & validation

`tests/town/construction.test.ts` (16 tests):
1. does not start construction when housing demand is low;
2. starts on low bed headroom without overcrowding and upgrades legacy
   snapshots missing `TownConstruction`;
3. starts one valid reachable house site at 07:00 when overcrowded, clears
   footprint forage, emits `mapDelta` and prefers carpenters;
4. pays house costs with conserved treasury → market/carpentry transfers and
   blocks when resources are insufficient (treasury or timber reserve);
5. moves builders physically to the site, pauses outside work hours or without
   builders, and completes with household move/interior/delta;
6. completes a house with exact pantry transfer, records movers, and starts the
   next house as `home-20`;
7. restores active-site and completed-house snapshots, syncs map/interiors/
   content, freezes sites offline, and stays deterministic;
8. applies `mapDelta` to map copies and categorizes construction history
   events (record/meta-sync history regression covered in
   `tests/town-history.test.ts`);
9. prioritizes overcrowded homes, moves one cohesive family, splits pantry
   stock conservatively and creates the `home-19` pantry;
10. triggers on density above 3 residents per home, is bounded after a new
    home, and clears footprint forage capacity;
11. imports the missing timber kit only under density pressure when treasury
    can pay, conserving money, and still blocks without funds;
12. accepts completed dynamic homes in AI/controller validation, observations
    and preference weighting, but rejects active sites;
13. handles nuclear5, single-parent+4, orphan5 and two-nuclear5 overcrowded
    homes without bypassing `home-01`;
14. keeps spouse/courtship pairs intact when capacity permits and prioritizes
    `home-01` over `home-04`;
15. excludes active construction sites from non-builder brain destination
    selection while keeping the builder branch;
16. scales construction labor requirements with `townTicks` at realtime scale.

Full suite at this change: **101 test files / 1014 tests pass**;
typecheck, build and `sdk:check` pass (no protocol version bump; `mapDelta`,
`building` activity and `build` goal are additive game events/enum values, and
`TownConstruction`/dynamic homes are additive persisted game components/content
fields).
