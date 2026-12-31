# Town local ecology, hydrology and exposure

Town forage is no longer a set of nine global biome pools. `TownEcology`
(`games/town/ecology.ts`, `TownEcology` component) stores a persisted local
grid and a rooted plant patch per tile; `TownForage` remains the small
replicated summary derived from those stocks so the existing dashboard overlay,
lab metrics and economy continue to work.

## Grid model

| Layer | Resolution | Storage | Meaning |
| --- | --- | --- | --- |
| `soilWater`, `soilNutrients`, `litter`, `fungi`, `depth` | 64×64 root cells (2×2 map tiles) = 4,096 values each | `number[]` 0..100 (depth 0..40) | Soil water index, nutrient index, litter nutrient units, decomposer biomass, standing-water depth risk units. |
| `plantBiomass` | 128×128 tiles = 16,384 values | `number[]` | Standing biomass of one rooted plant patch per tile (forage tiles only; capacity `FORAGE_BIOME_DENSITY[biome]`). Non-forage tiles stay 0. |
| `lastDay`, counters | scalar | persisted | Day marker, `plantBirths`, `plantDeaths`, cumulative `decomposed` (litter nutrient units) and `grazed` (biomass). |

`TownEcology` is `replicated: false, persist: true`: it is in snapshots but
never sent in network state. Clients get the `TownForage` summary plus an
on-demand compact `ecology` event (see below). `TownExposure` is replicated,
persisted and lazily attached to residents, visitors and animals.

Fresh-world capacity per biome is unchanged (`createInitialForage`): the total
per-biome initial biomass is distributed across its tiles proportionally, so
existing summary invariants and client overlays keep the same meaning.

## Wake-slot clocks

Work is driven by **240 deterministic wake slots per game day**
(`ECOLOGY_SLOTS`). Every rooted tile and every soil cell is assigned a slot by
`hash32(seed, id, salt) % ECOLOGY_SLOTS`; the current slot is derived from the
absolute tick (`floor((tick % TOWN_TICKS_PER_DAY) * 240 / TOWN_TICKS_PER_DAY)`).
When the slot changes, only the cells and tiles assigned to that slot run:

1. **Soil cells first**: weather/hazard water recharge or evaporation,
   litter decomposition by fungi, fungi turnover, nutrient return, and
   standing-water depth update.
2. **Rooted plant patches second**: growth limited by local water and nutrients,
   senescence to litter, death when below `ECOLOGY_PLANT_MIN = 0.015`, or
   establishment from a living 8-neighbour patch when empty.

No per-plant timer array is persisted; wake times are a pure function of tick,
seed and id, so restarts never double-process or skip a wake-up. Slot
assignment, weather/season/hazard multipliers and the update equations are
tested for exactness, partial-day processing and snapshot-restore determinism
with active animal movement (`tests/town/ecology.test.ts`). Resident needs/emotions, animal movement and
AI timers remain per-tick systems (documented as the remaining C2 scope in
`docs/gap-plan.md`).

## Growth, grazing and decomposition

- **Growth** (`processEcologySlot`): potential =
  `capacity * FORAGE_REGROWTH_RATE * weatherRegrowth * seasonRegrowth *
  hazardRegrowth`; local factor = `min(1, water/45, nutrients/32)`; growth is
  capped by tile capacity. Each unit of growth consumes `6` water and
  `0.4` nutrient index from its root cell. `2%` of standing biomass senesces
  per wake into litter (`biomass * 0.4` nutrient units). Death transfers the
  remaining nutrient content to litter and increments `plantDeaths`.
- **Establishment / no hidden restock**: an empty patch can only appear if at
  least one of its 8 neighbours has `>= 0.12` biomass, the local cell has
  water `>= 18` and nutrients `>= 10`, and the daily deterministic roll is
  below `ECOLOGY_ESTABLISH_CHANCE = 20%`. If every neighbour is dead, the patch
  stays empty indefinitely. Removing all living plants in an area therefore
  leads to local extinction without automatic replenishment.
- **Animal grazing** (`grazeLocalPatch`): each foraging tick an animal consumes
  its intake (biomass scaled by species `intakeScale`; rabbit 1.6×, bird 1.8×,
  chicken 1×, deer 2.2×, sheep 2.8×, cow 3×, horse 3.2×, predators/pets 1×) from
  the nearest live tiles in its species-sized local patch around the current
  tile (`AnimalForagingStrategy.patchRadius`, Chebyshev radius: 0 = current
  tile only, 1 = 3×3 for deer/cow/sheep/horse; ordered by squared distance/tile
  index). Patches retain a root reserve of `ECOLOGY_GRAZING_RESERVE = 0.08`,
  so ordinary grazing does not kill a patch. Satiety uses the steepened
  foraging-locus conversion `biomass × (0.45 + 1.15*foraging) × (1.1 -
  0.25*metabolism) * 1.35`. Because per-tile stock is finite, a hungry forager
  whose local patch ratio (`localForagePatchRatio`: standing edible biomass /
  capacity within `patchRadius`) falls at/below its species+heritable
  `depletionThreshold` while `satiety < satietyTarget` immediately switches
  patch (`isLocalForagePatchDepleted` / `findNearbyLiveForageTile` in
  `foraging.ts`): deterministic outward Chebyshev ring scan up to the species
  search radius (every ring scanned; `searchStep` only batches early-stop
  checks), skipping non-walkable tiles and requiring a candidate ratio
  `>= currentRatio + minImprovement` (default 0.06) over the current patch
  (initially `>= max(minimumRatio, depletionThreshold)`, with a
  `minimumRatio`-only fallback) so equal/depleted tiles do not churn; failed searches
  or paths set the transient `AnimalMotion.nextForageSearchTick` backoff
  (scaled `max(8, ceil(moveBout × 4))` legacy ticks). Wild animals pass home
  range 0/current-tile anchor (free to relocate from spawn); domestic animals
  use their `homeRangeRadius` where >0 (dog 10, cat 6, chicken 8). Livestock
  (cow/sheep/horse) are not pasture-locked: any `speciesCanForageBiome` tile is
  edible, `strictPreferredBiome` tries live pasture first and falls back to
  grass/meadow when pasture is depleted. On success the animal paths/walks
  there (`move` label) and resumes its species `forage` label on arrival — the
  foraging loop emerges from depletion + satiety feedback. `grazeNearbyForage`
  remains only a legacy 5×5 wrapper around `grazeLocalPatch(..., 2)`. Each
  eaten unit returns `25%` of its nutrient content to the local cell as dung
  litter; the rest is respired/lost (tracked as grazing loss).
- **Visitor harvest** (`work` forage): completion calls `grazeLocalPlant(...,
  preserveRoot = false)`, so visitors may harvest the last tissue and kill a
  patch; a completed forage consumes up to `0.25` biomass and grants 1
  `vegetables` after revalidation (see `docs/town-work.md`).
- **Decomposers** (`fungi`): each wake pass decomposes
  `min(litter, litter * 0.15 * activity + min(litter, 0.01 * activity))`,
  where `activity = clamp(water/60, 0.1, 1.1) * temperatureFactor`
  (`temperatureFactor = clamp((tempC + 8)/28, 0.25, 1.2)`, coldsnap ×~0.55).
  `15%` of decomposed litter becomes fungi, `85%` soil nutrients; fungi turn
  over `2% * activity` per pass to soil. Nutrient-capped overflow is parked in
  litter so the local ledger stays closed. The ledger
  `soilNutrients + litter + fungi + plantBiomass * 0.4` is conserved by
  growth, senescence, death, decomposition and establishment (tested over a
  full day with no grazers); grazing has the explicit 25% dung return / 75%
  loss above.
- **Hazards**: `applyEcologyHazardDay` (called by `applyHazardDayEffects`
  with the map) removes `forageLossPerSeverity * severity` of every living
  patch (half of its nutrient content to litter, half lost), shifts soil water
  (drought `-12*sev`, heatwave `-6*sev`, coldsnap `-2*sev`, flood `+16*sev`),
  and updates the summary. Local drought/climate factors also reduce growth.
- **Crops** (`economy.ts`): `advanceCropsDay` accepts an optional per-plot
  `soilFactor`; `cropSoilFactor` gives `0.45..1.08` from the plot root cell's
  water and depth (waterlogging penalty). `settleTownDay` and offline
  settlement pass it; harvest adds `0.35` residue to cell litter and withdraws
  water/nutrients; planting withdraws a little water/nutrient. Pure callers
  without a factor keep identical growth (tests unchanged).
- **Offline**: `advanceTownEcologyOffline` freezes soil/plant/litter/fungi
  arrays and aligns `lastDay`/`TownForage.lastRegrowthDay` to the resume day;
  no backlog growth or decomposition can explode on resume.

## Hydrology and exposure

`TownEcology.depth` is a standing-water risk index (0..40) per root cell:

- Baseline: open-water cells store land depth 0, but `depthAtTile` reports
  `>= 30` for `TILE_WATER`; mixed bank cells store a shallow edge depth
  `2..7`; wetland cells `5..12`; cells next to water/wetland `1..3`; other
  cells 0. `TILE_BRIDGE`, `TILE_BUILDING` and door tiles are always dry.
- Wake-slot updates: base-depth cells gain `+1` in rain, `+3` in storm,
  `+6 * severity` in flood, `-2 * severity` in drought, `-1 * severity` in
  heatwave (clamped 0..40).
- `speedFactorForDepth`: `<= 5` → 1.0, `<= 10` → 0.75, `<= 20` → 0.6,
  `> 20` → 0.45. Applied to resident/animal/visitor movement speed via
  `movementSpeedFactor`.
- `TownExposure { wet, air, alive, depth, cause? }` is lazily attached to
  residents, visitors and animals. Each tick after movement, the exposure
  system samples depth at the actor's tile (indoor actors are dry):
  - `depth > 2`: `wet += townRate(depth > 20 ? 7 : 3)`; otherwise
    `wet -= townRate(1.5)`.
  - `depth > 20`: `air -= townRate(4 * (depth > 30 ? 1.5 : 1))`; otherwise
    `air += townRate(8)`.
  - At `air <= 0`, the actor drowns (`alive=false, cause="drowning"`):
    - **Visitors** remain as read-only dead entities; `move`, `work`,
      `talk`, `trade`, `quest` and `enter` are rejected with reason/code
      `dead`, and the dashboard disables work/movement and shows `已溺亡`.
    - **Residents** go through `handleResidentDeath(ctx, world, sim, id,
      "drowning")` (the generalised illness/old-age hook: estate/family/job
      succession, `residentDeaths`, `resident-died` event with
      `cause:"drowning"`).
    - **Animals** are removed and `TownStats` wildlife/domestic/naturalDeaths
      are updated.
  - Offline closed-form advance does not simulate exposure or drown actors.

## Public view, client and lab

- Command `ecology` (no payload) replies with a scoped `ecology` event:
  `{ type:"ecology", tick, day, width, height, soilCols, cellSize, plant,
  water, nutrients, depth }`, where each grid is base64 bytes:
  `plant` = 128×128 normalized biomass/capacity (0..255); `water`/`nutrients`
  = 64×64 normalized 0..100; `depth` = 64×64 normalized 0..40. Observers receive
  it on join; players request it on join and when the overlay is open. Payload
  is ~42 KB raw base64 only on demand, not in periodic state.
- The dashboard adds a `生态` filter chip: green overlay = rooted plant
  coverage, blue = standing-water depth; hovering the map shows a probe line
  `(x,y) biome · 植被 % · 土壤水 · 养分 · 水深` (with shallow/deep warnings;
  screenshot `docs/screenshots/town-ecology.png`).
  Observer sessions get the payload automatically and cannot ask for refresh
  (they use the join snapshot); `TownForage` overlay remains available.
- Lab (`scripts/town-sim.ts`): `forage.ecology` on observations/day/summary
  reports plant biomass/patches, mean soil water/nutrients, litter, fungi,
  births/deaths, decomposed, grazed, `nutrientTotal` and `valid`; new
  invariant `invalidEcology` checks grid lengths/ranges. Snapshot size grows by
  the persisted grid (~0.50–0.60 MB raw JSON for full/default town; gzip
  compresses strongly); first-state network size grows only by ~12 KB for
  replicated `TownExposure` records (bound raised to 415 KB).

## Limits

- One rooted patch per map tile (not individual blades/trees/fungi); soil and
  depth are 2×2-tile cells rather than continuous fields.
- Crops and wild plants share soil water/nutrients at cell resolution; no
  erosion/sediment transport or wildfire ash loop (hazard set remains
  heatwave/drought/coldsnap/flood).
- Exposure does not feed back into resident comfort/needs or animal movement
  choices beyond speed (hungry/thirsty effects of wetness are not modeled);
  drowning only occurs in deep water (>20) during severe flood cells.
- Offline advance freezes ecology/exposure (no deaths or regrowth backlog).
- `TownEcology` values are large persisted arrays; snapshot size bound is
  raised (perf tests allow <560 KB snapshot / <415 KB first state), and the lab
  reports measure actual sizes each run.
