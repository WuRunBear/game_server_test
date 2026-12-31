# Town — realistic small-town validation game (code-first)

Town is a code-first validation game for the persistent world kernel
(`gameId: "town"`). It lives entirely under `games/town/` as TypeScript: no
JSON content DSL, no editor metadata, no kernel changes. It exercises
persistence, snapshot/restore, offline catch-up, multi-participant visibility,
deterministic fixed-tick simulation, A* pathfinding, a behavior-tree NPC brain,
per-creature deterministic preferences/traits and dynamic basic emotions,
multi-generation animal genetics (diploid genomes, mutation, lifecycle,
predation and local patch forage-driven carrying capacity, shared animal base
behaviors with heritable foraging strategy), heritable resident
temperament genomes with a full human lifecycle (aging, courtship, marriage,
pregnancy/birth, old-age death, home/job inheritance and succession), bounded
long-term memory/dynamic relationships/skill growth, a closed economy loop
(per-resident wallets and accounts with strict money conservation, attendance/
skill wages with 15% income tax, subsidies/transfers/pensions/benefits/estates,
shared household pantries with home/purchased/relief meals, 14 goods, 16
weather/season-sensitive farmland crop plots, workplace production recipes,
market/shop stock and bounded prices, and a capped external caravan), 33
baseline enterable building interiors (plus dynamically constructed homes) with
15 room layouts, NPC need-driven house construction (`TownConstruction`:
daily demand, deterministic sites, conserved treasury/market/carpentry funding,
builder BT branch, progress/completion/household move, dynamic home interiors,
`mapDelta`), visitor `enter`/`exit` and
scoped `interior` notices, household home tiers/furniture/comfort linked to the
conserved economy with tier-based household capacity, a visitor interaction
layer (deterministic contextual Chinese `talk` dialogue, conserved venue
`trade`/gifts, visitor wallet/inventory/standing, bounded resident→visitor
bonds and deterministic daily `quest`s), a deterministic 32-day four-season
calendar with extreme-weather hazards (`heatwave`/`drought`/`coldsnap`/`flood`
stressing crops, forage and perishable market stock, with temperature bands
feeding needs/emotions/shelter), resident health/illness/clinic treatment
(incubation/symptomatic/recovery, immunity, household/workplace/shared-indoor
contagion, conserved clinic fees, severe untreated illness death through the
human death/estate/succession hooks), town security/guard incidents
(theft/dispute/accident/predator sighting with guard prevention/response,
security level and conserved external-counterparty theft losses), an external
OpenAI-compatible AI brain bridge with deeper LLM integration (admin-only
runtime `ai` control over RBAC, enriched bounded observations, validated
multi-step `ResidentAIPlan` goals/plans executed in simulation ticks, provider
token and daily request-budget accounting, sleep skipping, a
consecutive-failure circuit breaker with capped exponential backoff, and
secret-free status/smoke tooling), commands, events and performance at 50
residents + ~160 expanding animals on a 128×128 map.

Detailed companions (implementation deep-dives): [docs/town-human-lifecycle.md](town-human-lifecycle.md)
(human lifecycle, 1.6), [docs/town-memory-relationships.md](town-memory-relationships.md)
(memory/relationships/skills, 1.7), [docs/town-economy.md](town-economy.md)
(economy, 2.1), [docs/town-interiors-housing.md](town-interiors-housing.md)
(building interiors & housing, 2.2), [docs/town-interaction.md](town-interaction.md)
(visitor interaction, 2.3), [docs/town-hazards.md](town-hazards.md)
(seasons, hazards, health & security, 2.4), [docs/town-llm.md](town-llm.md)
(deeper LLM integration, 2.5) and
[docs/town-construction.md](town-construction.md)
(NPC need-driven house construction, 4.12). This file is the merged,
authoritative summary; keep the companions in sync for exhaustive formulas/tests.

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
TOWN_AI_RESIDENTS="r01,林晓梅" GAME=town pnpm start

# Admin runtime AI control smoke helper (token from OpsServer /admin/accounts)
TOWN_AI_SMOKE_TOKEN=... pnpm ai:smoke --url ws://127.0.0.1:3000 --assign r01,r02

# Town tests only
pnpm exec vitest run tests/town
```

`townGame` is the default singleton built once at module load from `TOWN_*`
env. `createTownGame({ seed, residentCount, wildlifeCount, domesticCount,
mutationRate, human })` creates isolated configurations for tests and the
headless town lab (`human` overrides `{ lifespanDays, gestationDays,
childDays, teenDays, courtshipDays }`). Snapshots are portable across restarts
**only with the same configuration (seed/counts/mutationRate/human)** —
configuration is not persisted in the snapshot.

## Module layout (`games/town/`)

| File | Contents |
|---|---|
| `random.ts` | `mulberry32`, `hash32`, `hashString`, deterministic shuffle, clamp/round helpers |
| `config.ts` | `parseTownGameEnv` + module-load `TOWN_SEED`, `TOWN_RESIDENT_COUNT`, `TOWN_WILDLIFE_COUNT`, `TOWN_DOMESTIC_COUNT`, `TOWN_MUTATION_RATE`, `TOWN_HUMAN_LIFESPAN_DAYS`, `TOWN_GESTATION_DAYS`, `TOWN_HUMAN_CHILD_DAYS`, `TOWN_HUMAN_TEEN_DAYS`, `TOWN_HUMAN_COURTSHIP_DAYS` |
| `content.ts` | Pure enums/types, `TOWN_TICKS_PER_DAY` env read + time-scale helpers (`TOWN_TIME_SCALE`, `townTicks`, `townRate`, `TOWN_MOTION_TIME_SCALE_CAP`/`TOWN_MOTION_TIME_SCALE`/`townMotionRate`, `RESIDENT_RUN_STEP`/`VISITOR_WALK_STEP`/`VISITOR_RUN_STEP`/`VISITOR_INTERACTIVE_WALK_STEP`/`VISITOR_INTERACTIVE_RUN_STEP`, `roundTownQuantity`, `townCheckInterval`), species `walkSpeed`/`runSpeed` table, shared animal base behaviors (`AnimalBaseBehavior`, `ANIMAL_BASE_BEHAVIORS`), species forage/activity parameter table (`SPECIES_FORAGE_DEFS`/`SpeciesForageDef`: wire labels, `patchRadius`, `depletionThreshold`, `searchRadius`, `searchStep`, `homeRangeRadius`, `intakeScale`, forage/rest/move/social bout durations, `hungerThreshold`, `satietyTarget`, activity weights), tile/biome display labels (`TOWN_BIOME_LABELS`), gene loci metadata (`ANIMAL_GENE_LOCI`, `RESIDENT_GENE_LOCI`), species lifecycle/forage tables (`SPECIES_LIFECYCLE`, `FORAGE_BIOME_DENSITY`), clock/weather schedule (`TICKS_PER_HOUR`, `WEATHER_SEGMENT_TICKS = TOWN_TICKS_PER_DAY/8`), role/schedule table, names/homes, species table (speeds/durations scaled), needs/animal tuning (per-tick rates scaled), `TownHumanLifecycleConfig`/`DEFAULT_TOWN_HUMAN_LIFECYCLE` + `HUMAN_*` constants, `ROLE_PRIMARY_SKILL`, `SKILL_IDS`/`SKILL_META`, `MEMORY_KINDS`, `RELATIONSHIP_KINDS`, economy tables (`GOOD_DEFS`, `FOOD_GOODS`, `GROCERY_GOODS`, `IMPORTABLE_GOODS`, `ROLE_DAILY_WAGE`, `PRIVATE_WORKPLACES`, `CROP_DEFS`, `WORKPLACE_RECIPES`, `initialResidentWallet`), interior/housing schema (`INTERIOR_LAYOUTS`, `INTERIOR_DEF_LIST`/`INTERIOR_DEFS`, access/hours/services, `HOME_TIER_DEFS`, `FURNITURE_DEFS`, comfort/cleaning/effect constants, `computeHomeComfort`/`computePublicComfort`/`desiredFurnitureCounts`/`chooseFurnitureKind`/`isInteriorOpenAt`), interaction schema (`INTERACTION_TOPICS`/`INTERACTION_TOPIC_ZH`, `VISITOR_INITIAL_WALLET=30`, inventory caps 9/24, bond cap 8, talk/trade/quest radii/cooldowns/limits, `TRADE_VENUE_DEFS`, `QUEST_TEMPLATES`, `QUEST_DELIVER_GOODS`/`QUEST_FARMER_GOODS`), 2.4 seasons/hazards/health/security schema (`SEASONS`/`SEASON_DAYS`/`YEAR_DAYS`, `seasonForDay`/`yearForDay`/`dayOfSeasonForDay`, `SEASON_WEATHER_WEIGHTS`, `SEASON_CROP_GROWTH`, `SEASON_FORAGE_REGROWTH`, `SEASON_BASE_TEMPERATURE`, `computeTemperature`/`temperatureBandFor`/`TEMPERATURE_BANDS`, `HAZARD_DEFS`/`SEASON_HAZARD_TABLE`/`HAZARD_*`, `isHarshEnvironment`, `ILLNESS_DEFS`/`HEALTH_*`/`CLINIC_*`, `INCIDENT_DEFS`/`SECURITY_*`), command catalog (`enter`/`exit`/`move`/`quest`/`say`/`talk`/`trade`), `buildTownContentPayload` (incl. additive `interaction`, 2.4 `seasons`/`calendar`/`hazards`/`temperatureBands`/`illnesses`/`incidents`/`health`/`security`, shared-behavior `animalBaseBehaviors` + per-species `forage` metadata, and NPC construction `constructionDefs`, dynamic home helpers, `buildInteriorContentEntry`/`extraInteriors`, live `places`, activity `building` and goal `build`) |
| `map.ts` | 128×128 tile map generator with 17 tile types and named ecological/land-use regions, buildings/POIs, walkability/costs, zones (`computeTownZones`), region rectangles (`TOWN_REGIONS`), `buildTownMapPayload`, static `TOWN_PLACE_IDS`, `applyTownMapDelta` (map-copy upsert helper for `mapDelta`) |
| `preferences.ts` | deterministic resident/animal preference generation (biome/trait/favorite/friend weighting from genomes), place weighting/meal choice (dynamic `home-N` indoor classification + `constructionSiteIds` outdoor exclusion), animal destination scoring and prey selection |
| `emotions.ts` | shared basic-emotion baselines/initial values, resident & animal appraisal dynamics (incl. optional interior home comfort / public cleanliness/comfort appraisal, 2.4 temperature-band/hazard/illness discomfort appraisal), genome temperament/fearfulness bias, `dominantEmotion`, `nudgeEmotions` |
| `genetics.ts` | diploid genome helpers (`pairPhenotype`, `expressAnimalGenome`, `expressResidentGenome`), deterministic founder genomes, Mendelian `inheritAnimalGenome`/`inheritResidentGenome`, bounded `mutateAllele`, litter/sex helpers, `cloneResidentGenome` |
| `lifecycle.ts` | species maturity/lifespan/gestation/cooldown/forage helpers (`isForagingSpecies`, `isPredatorSpecies`, `isPetSpecies`, `speciesCanForageBiome`, `forageBiomeAtTile`), `FORAGE_START_FRACTION = 0.65`, `founderAnimalLifecycle`, `newbornAnimalLifecycle`, `ageClassFor`, `ageSpeedFactor`, satiety/forage intake (`forageIntakePerTick`: biomass scaled by species `intakeScale`; satiety `biomass × (0.45 + 1.15*foraging) × (1.1 - 0.25*metabolism) × 1.35`, steeper foraging-locus response), `TownForage` capacity/initial/regrowth/consume helpers |
| `foraging.ts` | Shared animal base-behavior and foraging-strategy helpers: `ANIMAL_ACTIVITY_LABEL_BASE`, `baseBehaviorForLabel`, `behaviorLabelForBase`, `deriveAnimalForagingStrategy` (heritable patch threshold/search/exploration/risk/forage+rest bias/activity weights/bout durations from existing genome loci), `localForagePatchRatio`, `isLocalForagePatchDepleted`, `findNearbyLiveForageTile` (deterministic all-ring Chebyshev search over local `TownEcology.plantBiomass` patches; `currentRatio`/`minImprovement` guard against equal-patch churn, `strictPreferredBiome` fallback, optional domestic home range, skips non-walkable tiles), `speciesForageDef` |
| `human-lifecycle.ts` | Pure deterministic human lifecycle helpers/constants: effective lifespan/elder boundary/stage helpers, founder/newborn lifecycle & family, sex/birth helpers, conception chance & litter size, pregnancy creation/clone, newborn naming, close-kin/courtship compatibility, `WORKER_ROLES` |
| `human-system.ts` | `createHumanLifecycleSystem(sim)`: daily 06:00 aging/stage transitions/old-age deaths/courtship/marriage/home inheritance/job succession/conception + every-tick due births/deferred-pregnancy retry; conserved birth-gift and estate economy hooks; `handleResidentIllnessDeath` reuses the same grief/estate/widow/home-inheritance/job-succession hooks with `cause: "illness"` and `illnessDeaths++`; home capacity/room checks use `homeCapacity` (tier 4/6/8); marriage home search scans `allHomeIds` (baseline + completed dynamic homes) |
| `hazards.ts` | 2.4 seasons/temperature/weather-extreme layer: `createInitialHazards`/`ensureHazards`, pure `cloneHazards`/`rollHazardForDay`/`applyHazardDayEffects`, `createHazardsSystem` (every-tick season/temperature sync, daily 07:00 expiry/roll/crop-forage-market stress/stats/events/memories), conservative `advanceTownHazardsOffline` (see [docs/town-hazards.md](town-hazards.md)) |
| `health.ts` | 2.4 resident health/illness/clinic layer: initial/fallback `ResidentHealth` (`makeInitialResidentHealth` in helpers), `ensureTownHealthComponent`/`ensureResidentHealth`, `isSymptomatic`/`isIncubating`/`hasLivingDoctor`/`isClinicOpen`, `runDailyHealthPass` (07:00 progression/recovery/death/onsets/stats/events), per-20-tick `createHealthSystem` clinic treatment (doctor care skill, capacity, conserved fee), capped `advanceTownHealthOffline` (see [docs/town-hazards.md](town-hazards.md)) |
| `security.ts` | 2.4 town security/guard incidents: `createInitialSecurity`/`ensureSecurity`, `guardCoveragePreview`, `incidentPlaceForDay`/`incidentKindForDay`, `runDailySecurityRoll` (18:00), `resolveActiveIncident` (60 ticks), `createSecuritySystem`, outcomes (theft external loss, dispute relationships, accident health, predator fear), patrols/securityLevel/stats/events/memories, bounded `advanceTownSecurityOffline` (see [docs/town-hazards.md](town-hazards.md)) |
| `memory.ts` | Bounded episodic memory helpers/constants: record/consolidate/decay/forget/retrieve/place & person bias/recall emotion tint/AI summary/offline aging |
| `relationships.ts` | Bounded directed relationship helpers/constants: initial/newborn edges, classification thresholds, encounter quality appraisal, delta/trim, daily decay/prune, dynamic friend/close-friend/rival helpers, offline aging |
| `skills.ts` | 12 skill ids/`ROLE_PRIMARY_SKILL` mapping, founder/newborn profiles, learning-rate/diminishing-return/practice arithmetic, top skills, offline practice |
| `social-system.ts` | `createSocietySystem(sim)`: per-tick work/study skill practice (teacher bonus), daily memory/relationship pass & co-working bonds; marriage/birth/death hooks and memory helpers for meals/shelter/favorites/work |
| `economy.ts` | Money accounts/conservation audit (incl. visitor wallets via `sumVisitorWallets`, `MoneyAudit.visitors`, `computeMoneySupplyTown(..., visitorWallets = 0)`, exported `writeTownEconomy` and `marketStockCap`/`workplaceStockCap`), wages/taxes/subsidies/transfers, shared household pantries, meal/drink/shopping (furniture errands route into home furniture/comfort), 16 crop plots, workplace production, shop restock, bounded prices and external caravan trade, birth-gift/estate hooks, `createEconomySystem`, `advanceTownEconomyOffline`, economy helpers/constants (see [docs/town-economy.md](town-economy.md)) |
| `interiors.ts` | Initial/fallback interior state (`createInitialInteriors`/`ensureInteriors`), derived occupancy/service usage, visitor `enter`/`exit` handlers with validation + scoped `interior` notices (successful `enter` calls `onVisitorEnteredBuilding` for visit quests), daily housing pass (`runDailyInteriorsPass`), `createInteriorsSystem`, capped offline housing pass (`advanceTownInteriorsOffline`), `summarizeTownInteriors`, `homeCapacity`; dynamic constructed-home interior states/defs (`ensureDynamicHomeInteriors`, `allHomeInteriorDefs`, `interiorDefForWorld`, `homeIdList(world?)`), and construction timber-kit holdback in daily/offline home-upgrade reserves (see [docs/town-interiors-housing.md](town-interiors-housing.md)) |
| `construction.ts` | NPC need-driven house construction: `ensureConstruction`, `evaluateHousingDemand`/`evaluateConstructionDemand`, `findHouseSite`, `houseConstructionCost`/`canAffordHouseConstruction`, conserved start payment, `advanceConstruction` (builder progress/completion/household move/pantry transfer), `syncConstructionMap` (baseline + completed/sites → map/zones/pathfinder/places/interiors), `buildConstructionStartDelta`/`buildConstructionCompleteDelta`, `applyConstructionToMap` (map-copy restore helper), density-aware demand/timber import, deterministic subset household selection/cohesive move/pantry split, footprint forage-capacity clearing, `createConstructionMapSyncSystem`/`createConstructionSystem` (see [docs/town-construction.md](town-construction.md)) |
| `homes.ts` | Runtime dynamic home helpers: `completedHomes`/`activeSites`, `dynamicHomeInteriorDefs`/`allHomeInteriorDefs`/`allHomeIds`, `interiorDefForWorld`, `homeDisplayName`/`homeDisplayZh` (baseline `home-01..18` + completed constructed homes) |
| `interaction.ts` | Visitor interaction layer: `ensureVisitorProfile`/quests/runtime, resident→visitor bond updates, deterministic contextual Chinese dialogue composer, `talk`/`trade`/`quest` command handlers, quest offer generation/progress/turn-in hooks (`onVisitorEnteredBuilding`), capped offline bond decay `advanceTownInteractionOffline`, `summarizeTownInteraction` (see [docs/town-interaction.md](town-interaction.md)) |
| `pathfinding.ts` | Deterministic 8-directional A* `GridPathfinder` with reusable scratch buffers and `rebuild(map)` for map mutations |
| `behavior-tree.ts` | Generic reactive behavior-tree engine (Selector/Sequence/Condition/Action/Inverter/Succeeder/Cooldown) |
| `planner.ts` | `planResidents`, `planAnimals` deterministic rosters + preferences + founder genomes/lifecycles; founder lifecycles/families/skills, deterministic founder wallets (`ResidentPlan.economy`), empty memories, initial relationships; wildlife spawns choose pool tiles matching each animal's favorite biome |
| `components.ts` | Component tokens + shapes + `ALL_TOWN_COMPONENTS` (incl. persisted server-only `TownWorldMeta` seed, `ResidentEconomy`, `TownEconomy`, `TownCrops`, `TownInteriors`, persisted+replicated `TownConstruction`, `VisitorIndoor`, `VisitorProfile`, `VisitorQuests`, `ResidentVisitorBonds`, transient `VisitorInteractionRuntime`, 2.4 `TownHazards`, `TownHealth`, `TownSecurity`, `ResidentHealth`, 2.5 transient replicated `ResidentAIPlan` and expanded transient `TownAIStats` fields `enabled, paused, model, assigned, requests, totalRequests, ok, invalid, errors, fallbacks, skipped, rateLimited, planSteps, planCompletions, promptTokens, completionTokens, totalTokens, avgLatencyMs, circuitState, consecutiveFailures`, and 37 additive `TownStats` counters: 15 economy + 5 interiors/housing + 7 visitor interaction + 10 hazards/health/security; optional transient `TownRuntime.pendingHousingEvent`) |
| `helpers.ts` | World singleton/runtime/stats defaults/comparison (economy + interiors/housing + visitor interaction + 2.4 hazards/health/security stats, `defaultTownAIStats`/`ensureAiStats`), `makeInitialResidentHealth`, spawn `ResidentEconomy`/`ResidentHealth`, resident/animal/visitor spawn, path movement, event emission, `TownSim` |
| `brains.ts` | Routine derivation, `residentTravelGait` (walk/run decision), the shared resident behavior tree + AI directive interpreter (dynamic friend/rival/memory place weighting, memory hooks; pantry/purchase meal and drink hooks, tavern-seat/bakery-counter service capacity gate with home/packed-lunch fallback, economy-aware errands, major-purchase event; 2.4 illness clinic/rest branches before work/school and `isHarshEnvironment` shelter trigger with optional `hazard` event field; NPC construction `build-site` branch (`goal: "build"`, activity `building`, outdoor site) after urgent/illness/breakfast and before normal work/school; active construction sites excluded from non-builder social/leisure/nearest-place/friend/comfort/shelter/wander candidates and weighted non-indoor) |
| `systems.ts` | `createTownSystems`: construction map sync first (`createConstructionMapSyncSystem`: ensure `TownConstruction` + re-apply restored/completed/sites to map/zones/pathfinder/places/interiors), clock, hazards (season/temperature sync + daily 07:00 hazard pass), ecology (local wake-slot soil/plant patches + derived `TownForage` summary), human lifecycle, health (20-tick clinic treatment + daily 07:00 illness pass), society (memory/relationships/skills), security (incident resolution + daily 18:00 roll), AI plan system (`createAiPlanSystem` before residents advances/expires `ResidentAIPlan` steps), residents (needs/emotions incl. interior + hazard/illness context, passes `constructionSiteId`/`activeConstructionSiteIds` to BT), economy (work accrual + daily settlement, seasonal crops), interiors (daily housing pass + deferred `housing` event), construction (`createConstructionSystem`: daily 07:00+ demand check then per-tick site progress/completion), animals (shared six base behaviors `rest`/`forage`/`move`/`flee`/`pursue`/`social`, finite local patch foraging with depletion-triggered patch switching, species-sized `grazeLocalPatch` intake, lifecycle/birth/death/predation), visitors (skip `VisitorIndoor`) |
| `commands.ts` | `move`, `say`, `enter`, `exit`, `talk`, `trade`, `quest` and admin-only `ai` command handlers (`ai` omitted from public visitor `content.commands`; interaction handlers live in `interaction.ts`; `ai` handler lives in `ai.ts`; movement ignored while inside) |
| `offline.ts` | `advanceTownOffline` coarse closed-form offline evolution (paused human/animal biology; timer shifting; capped memory/relationship/skill aging; bounded 3-day offline economy; capped 7-day offline housing; capped 14-day visitor bond decay preserving profiles/quests; 2.4 conservative hazards sync/expiry, capped 3-day health, capped 3-day security with no new hazards/stress/stats/events/money movement) |
| `ai.ts` | Full 2.5 bridge: `parseTownAIConfig`/`normalizeTownAIConfig`/`applyTownAIConfigPatch`/`describeTownAIConfig` (incl. `TOWN_AI_REASONING_EFFORT`, budgets/circuit/skip-sleeping/plan keys), dynamic completed-home `validPlaces`/`validateDecisionTarget` support (active sites invalid), `TownAIService` (secret-free, runtime update/assign/unassign/pause/resume/reload, token budgets, circuit breaker, timer/generation lifecycle, `WeakMap<World, TownAIService>` registry, dead-assigned pruning), `buildObservation` (enriched bounded deterministic context), `TOWN_AI_SYSTEM_PROMPT`, `buildChatRequestBody`, `parseAiDecision`/`validateDecisionTarget`/`validatePlanDecision`/`applyAiDecision`/`applyAiPlan`/`extractUsage`, `createAiPlanSystem` (tick-time multi-step `ResidentAIPlan`), `townAiCommand` (admin `ai`), required User-Agent/per-resident session headers |
| `history.ts` | Daily history & replayable events: `TownHistoryRecorder` (buffers broadcast events from the `WorldServer.onGameEvent` tap, writes samples/events in `afterStep`, handles day rollover/resume via `DailyHistoryArchive`), `captureTownHistorySample` (live world sample: residents, `animals`, `visitors`, counts/activity/needs/emotions, environment/health/security, lifecycle/society/economy/interiors/interaction summaries, forage, temperament; no lab timing), `buildTownHistoryMeta` (town map payload + `worldId`/`day`/`history`), `buildTownHistoryEvent`/`categorizeTownHistoryEvent` (broadcast events → categorized `event` records incl. `mapDelta` as `name:"mapDelta"`, `kind/category:"construction"`, `text:"地图更新"`, `data:{tiles,buildings,places,interiors}`; recorder applies deltas to its map copy and syncs construction signature via `applyConstructionToMap` for new-day meta maps), `defaultTownHistorySampleEvery` (≈120 samples/day, ≥120 ticks) |
| `index.ts` | `createTownGame` (incl. `human` option), `townGame`, `TOWN_DEFAULT_VIEW_RADIUS`, economy/crops/`TownInteriors`/`TownConstruction`/2.4 `TownHazards`/`TownHealth`/`TownSecurity` world-singleton creation in `onCreate`, `createTownCommands(sim)`, `onJoin` first-time visitor profile/quests ensure (initial 30-coin wallet funded once from external balance), construction map re-sync + live places/content extras (`extraInteriors: dynamicHomeInteriorDefs`), re-exports (incl. `economy.js`, `interiors.js`, `construction.js`, `homes.js`, `interaction.js`, `hazards.js`, `health.js`, `security.js`, `ai.js`) |

## Configuration / environment variables

Parsed once at module load for `townGame` (pure parser `parseTownGameEnv(env)`
exported for tests). Invalid values throw descriptive errors at startup.

| Env | Range / values | Default | Notes |
|---|---|---|---|
| `TOWN_SEED` | non-negative safe integer | `0x70a1d0` = `7377360` | map scatter, names, routine offsets, weather, animal founder spawns/genomes |
| `TOWN_RESIDENT_COUNT` | integer `1..200` | `50` | max 200 |
| `TOWN_WILDLIFE_COUNT` | integer `0..400` | `100` | allocated across deer/rabbit/fox/wolf/bird |
| `TOWN_DOMESTIC_COUNT` | integer `0..300` | `60` | allocated across dog/cat/cow/sheep/chicken/horse |
| `TOWN_MUTATION_RATE` | finite `0..1` | `0.05` | per-allele mutation probability for newborn animals and humans (`0` = no mutation; `1` = every allele mutates by 1..`MUTATION_MAX_DELTA`=90, clamped 0..1000) |
| `TOWN_HUMAN_LIFESPAN_DAYS` | integer `10..200` | `60` | base human lifespan in sim days before genome/hash scaling (effective ~42–80 days at default) |
| `TOWN_GESTATION_DAYS` | integer `1..30` | `4` | human conception → birth delay in sim days |
| `TOWN_HUMAN_CHILD_DAYS` | integer `1..30` | `3` | child stage duration (birth → teen) in sim days |
| `TOWN_HUMAN_TEEN_DAYS` | integer `1..30` | `6` | teen stage duration (teen → adult) in sim days |
| `TOWN_HUMAN_COURTSHIP_DAYS` | integer `0..30` | `2` | courtship duration before marriage in sim days (`0` = immediate next daily step) |
| `VIEW_RADIUS` (kernel/main) | number `>= 0` | `192` for town | 192 covers any point of the 128×128 map from any other (max diagonal distance < 180; `Infinity` also works) |
| `TOWN_TICKS_PER_DAY` | integer `240..1728000` (read by `content.ts` at module load, **not** `parseTownGameEnv`) | `2400` | Simulation ticks per in-game day (24h). `2400` is the legacy fast-lab default (120 s/day at 20 tps); `1728000` with `TICK_RATE=20` gives 1 game second = 1 real second (24 h/day). See §Time-scale decoupling. |
| `TOWN_HISTORY` (`main.ts`) | `1/true/on` or `0/false/off` | enabled | Enable per-day town history directories + replayable event stream (`games/town/history.ts` + `src/server/daily-history.ts`). Only town worlds record history. |
| `TOWN_HISTORY_DIR` (`main.ts`) | non-empty path (no NUL) | `<WORLD_DATA_DIR>/town-history` | Base directory; each town world writes `<dir>/<worldId>/` (`index.json` + `day-NNNN/{day.json,trace.jsonl}`). |
| `TOWN_HISTORY_SAMPLE_EVERY` (`main.ts`) | positive integer ticks | `max(120, ceil(ticksPerDay / 120))` | History sample cadence. Realtime `1,728,000` ticks/day → `14400` ticks (~12 real minutes, 120 samples/day); fast `2400` → `120` ticks (20/day). |
| `TOWN_HISTORY_RETENTION_DAYS` (`main.ts`) | integer `>= 0` | `30` | Keep at most this many day directories; oldest closed days are pruned on rollover (`0` = keep all). |

`main.ts` picks `townGame` for `GAME=town` and for `WORLDS=...:<id>:town` (game
name `town`), and uses `TOWN_DEFAULT_VIEW_RADIUS = 192` as the town default.
`TOWN_AI_*` env is parsed by `parseTownAIConfig` only when at least one `town`
world runs; the full 18-key table (including the 2.5 budget, circuit-breaker,
skip-sleeping, plan-step/max-steps and max-output-token keys) is in the AI
bridge section below. `TOWN_*` constants are exported from `games/town/config.ts`
(`TOWN_SEED`, `TOWN_RESIDENT_COUNT`, `TOWN_WILDLIFE_COUNT`,
`TOWN_DOMESTIC_COUNT`, `TOWN_MUTATION_RATE`, `TOWN_HUMAN_LIFESPAN_DAYS`,
`TOWN_GESTATION_DAYS`, `TOWN_HUMAN_CHILD_DAYS`, `TOWN_HUMAN_TEEN_DAYS`,
`TOWN_HUMAN_COURTSHIP_DAYS`) and `TOWN_DEFAULTS` (incl. `human`),
`TOWN_DEFAULT_VIEW_RADIUS`, `TOWN_TICKS_PER_DAY` from the index. The same
human timing options can be overridden per game via
`createTownGame({ human: { lifespanDays, gestationDays, childDays, teenDays,
courtshipDays } })`; values are validated in `resolveTownGameOptions`.

Town is run on `space: "default"` (constant `TOWN_SPACE`). Economy tuning
(wages, prices/production reserves, levies/transfers, crop/offline caps) is
fixed in `content.ts` and `economy.ts` (no dedicated `TOWN_*` env knobs); all
economy state is persisted in snapshots. Interiors/housing tuning (access
hours, capacities, services, home tiers, furniture catalog, comfort/cleaning
constants, offline 7-day cap) is fixed in `content.ts`; 2.2 adds no new
`TOWN_*` env knobs, and dynamic interior state (`TownInteriors`) + visitor
indoor state (`VisitorIndoor`) persist in snapshots. Visitor interaction tuning
(initial wallet 30, inventory 9/stack & 24 total, bond cap 8, radii/cooldowns,
7 dialogue topics, 6 trade venues, 7 quest templates, offline 14-day bond decay
cap) is likewise fixed in `content.ts`/`interaction.ts`; 2.3 adds no new
`TOWN_*` env knobs, and `VisitorProfile`, `VisitorQuests` and lazy
`ResidentVisitorBonds` persist in snapshots. Two-point-four tuning (32-day
calendar, seasonal weather weights/temperature bands, hazard definitions/grace/
cooldown, health/illness/clinic and security/incident constants) is likewise
fixed in `content.ts`; 2.4 adds no new `TOWN_*` env knobs, and `TownHazards`,
`TownHealth`, `TownSecurity` and `ResidentHealth` persist in snapshots. 2.5
adds only optional `TOWN_AI_*` cost/control knobs (all defaulted; see AI bridge
below); it adds no persisted components, no content metadata and no non-AI
`TOWN_*` env knobs.

## Time model

- Fixed tick; default server tick rate 20 tps (`TICK_RATE`). **All town
  rates/steps are per logical tick** (not `dtMs`-scaled): the simulation is
  deterministic per tick at any tick rate. Game time is decoupled from tick
  rate by `TOWN_TICKS_PER_DAY` (see §Time-scale decoupling below).
- `TOWN_TICKS_PER_DAY` defaults to the legacy fast-lab `2400` ticks/day (= 120 s
  real at 20 tps; 1 in-game hour = 100 ticks, 1 tick = 0.6 game minutes, 1 game
  minute = 1.667 ticks). Set `TOWN_TICKS_PER_DAY=1728000` with `TICK_RATE=20`
  for real time: 20 ticks per game second (1 tick = 0.05 game seconds), 72,000
  ticks per game hour, 1 game day = 86,400 game seconds = 24 real hours.
- `day = floor(tick / TOWN_TICKS_PER_DAY) + 1` (day 1 starts at tick 0).
- `minuteOfDay = floor((tick % TOWN_TICKS_PER_DAY) * 1440 /
  TOWN_TICKS_PER_DAY)`; `tickForMinute(day, minuteOfDay)` is the inverse;
  `TICKS_PER_HOUR = TOWN_TICKS_PER_DAY / 24`.
- `weekday = (day - 1) % 7` (day 1 = Monday `0`, day 6 = Saturday `5`, day 7 =
  Sunday `6`; `isWeekendDay` = weekday 5 or 6). Weekends disable school and use
  role `weekendShift`s (some roles off, some shorter).
- **Calendar/seasons (2.4)**: 32-day year = 4 seasons × 8 days (`SEASON_DAYS =
  8`, `SEASONS_PER_YEAR = 4`, `YEAR_DAYS = 32`); days 1–8 spring, 9–16 summer,
  17–24 autumn, 25–32 winter, 33+ year 2 (`seasonForDay`, `yearForDay`,
  `dayOfSeasonForDay`). Weekday/weekend cycles stay independent of season.
- `phase`: `night` 22:00–05:00, `dawn` 05:00–07:00, `day` 07:00–19:00, `dusk`
  19:00–22:00.
- Weather (`weatherForTick(tick, seed)`): `TOWN_TICKS_PER_DAY / 8`-tick (3-hour) segments (300 ticks at the default 2400/day); the first
  segment of day 1 is always `clear`; later segments pick by `hash32(seed ^
  0x5eed, segment, 17)` using the current season's weights (`SEASON_WEATHER_WEIGHTS`:
  spring `clear .47 / overcast .25 / rain .18 / storm .10`; summer `.54/.16/.12/.18`;
  autumn `.42/.26/.22/.10`; winter `.34/.30/.14/.22`). Same tick+seed always
  gives the same kind; day 1 keeps the original spring schedule
  (`clear, rain, clear, rain, overcast, rain, clear, clear` for the default
  seed). `WeatherKind` stays `clear|overcast|rain|storm`; `TownWeather` remains
  `{ kind }`, while `TownHazards` carries season/year/day-of-season, integer
  temperature °C + band and the active hazard window (see §Seasons, hazards,
  health & security).

### Time-scale decoupling (`TOWN_TICKS_PER_DAY`)

The town decouples **simulation cadence** (ticks/second, e.g. 20 Hz smooth
movement/interactions) from **game time** (1 game second = 1 real second, 1 game
day = 24 real hours) without changing game-time semantics.

- **Configuration**: `TOWN_TICKS_PER_DAY` is read once at module load in
  `games/town/content.ts` (`process.env.TOWN_TICKS_PER_DAY`; valid integer
  `240..1,728,000`; default `2400`; invalid values throw
  `Invalid TOWN_TICKS_PER_DAY: ...`). It must be set before the server process
  starts (`.env` is loaded before the town module is imported by `main.ts`;
  standalone labs/scripts need the variable in the process environment).
  `TOWN_TIME_SCALE = TOWN_TICKS_PER_DAY / 2400` (legacy 2400-tick reference
  day; `1` = legacy labs, `720` = real time at 20 tps).
- **Real-time recipe**: `TICK_RATE=20 TOWN_TICKS_PER_DAY=1728000` (formula:
  `TOWN_TICKS_PER_DAY = 86400 * TICK_RATE` for 1 game second = 1 real second).
  At 20 tps: 1 tick = 0.05 game seconds, 1 game minute = 1,200 ticks (60 s
  real), 1 game hour = 72,000 ticks, 1 game day = 1,728,000 ticks = 24 h real,
  with 20 Hz updates and interactions. `TICK_RATE` only changes real-time speed;
  `TOWN_TICKS_PER_DAY` fixes how much game time a tick represents.
- **Legacy default**: unset/`2400` makes `TOWN_TIME_SCALE = 1` and keeps all
  existing fast labs/tests bit-identical (1 game day = 120 s at 20 tps, 720×
  fast-forward).
- **Helpers**: `townTicks(legacyTicks)` scales a duration/interval/cooldown
  stated in legacy 2400-tick units to live ticks (`legacyTicks *
  TOWN_TIME_SCALE`); `townRate(legacyPerTick)` scales a per-tick rate to live
  ticks (`legacyPerTick / TOWN_TIME_SCALE`); `townMotionRate(legacyPerTick)`
  scales locomotion with `TOWN_MOTION_TIME_SCALE = min(TOWN_TIME_SCALE, 10)`
  (see below); `roundTownQuantity` keeps 3 decimals at scale 1 and extra
  precision at higher rates so tiny per-tick satiety/forage increments are not
  rounded away; `townCheckInterval(legacy)` returns an integer live-tick
  cadence for modulo checks.
- **Locomotion cap (interactive realtime speed)**: needs/emotions/schedules
  follow full game time, but walking is only slowed up to
  `TOWN_MOTION_TIME_SCALE_CAP = 10`. At scale 1–10 movement steps equal
  `townRate` (so legacy/scale-10 parity holds); at real-time scale 720
  `RESIDENT_WALK_STEP = RESIDENT_STEP = 0.95 / 10 = 0.095` tiles/tick (~1.9
  tiles/s at 20 Hz) and `RESIDENT_RUN_STEP = 1.75 / 10 = 0.175` (~3.5 tiles/s);
  animal `walkSpeed`/`runSpeed` use `townMotionRate` (e.g. deer walk 0.022 /
  run 0.046 tiles/tick ≈ 0.44 / 0.92 tiles/s, wolf run ~1.04 tiles/s),
  `VISITOR_WALK_STEP = max(0.14, townMotionRate(0.7))` = 0.14 (~2.8 tiles/s)
  and `VISITOR_RUN_STEP = max(0.28, townMotionRate(1.05))` = 0.28 (~5.6
  tiles/s) in scaled modes (legacy 0.7 / 1.05). Without the cap the realtime
  scale gave ~0.0013 tiles/tick (one tile per ~38 real seconds) for
  residents/visitors and froze the live world.
- **Animal behavior cadence**: animal behavior bouts are game-time scaled
  (`townTicks`) from short legacy-tick lengths (`SPECIES_FORAGE_DEFS`), so at
  realtime (1 legacy tick = 36 real seconds at 20 Hz) small foragers
  (chicken/bird/rabbit) switch every tens of seconds to ~2 minutes and grazers
  switch every ~6–12 minutes (up to ~17 with heritable modifiers) — never
  hours-long static grazing/pecking. A depleted local forage patch can still
  force an earlier move (patch switch) regardless of the bout timer.
  `walkSpeed` is used for ordinary travel/foraging/resting (`forage`/`move`/
  `rest`/`social`); `runSpeed` is used for `fleeing` and `hunting`/chasing.
- **Scaled with game time**: all per-tick rates (needs decay/recovery,
  emotion relaxation/appraisal, social/comfort/illness/weather modifiers, animal
  satiety decay/forage intake, animal satiety/forage/movement speed up to the
  locomotion cap, skill practice rates, time-scale comfort coefficients);
  all durations/intervals/cooldowns/windows/timers (meal/wash/shop/rest
  activities, event cooldowns, rest/flee/hunt intervals, animal behavior
  bout/search/rest durations and hunt cooldowns, mating checks, gestation/maturity/lifespan and
  starvation ticks, security response ticks, human courtship/gestation/birth
  cooldown/aging via `TOWN_TICKS_PER_DAY`, deferred pregnancy `townTicks(600)`,
  schedule windows and opening hours remain game-minute based); day/minute/season
  calendar and weather segments derive from `TOWN_TICKS_PER_DAY` /
  `tickForMinute`; daily passes key off day/minute boundaries (06:00 lifecycle,
  07:00 hazards/health, 18:00 security) and weather lookups use
  `tickForMinute(day, 360)` / `tickForMinute(day, 720)` instead of legacy
  `6*100` / `1200`.
- **Accumulators / precision**: integer needs/emotions persist as 0..100
  integers, using the transient fractional accumulators in `ResidentMotion`
  (`accHunger`, ..., `emotionAcc`, `skillAcc`) so high ticks/day per-tick deltas
  do not round to zero. Animal satiety and forage biomass use
  `roundTownQuantity` extra precision; movement coordinates snap to 3 decimals
  at scale 1 (unchanged snapshots) and 9 decimals when scaled. Work accrual
  counts live ticks (+1/tick) while `roleShiftTicks` uses live ticks too, so
  attendance and wages are invariant per game time; `workTicksToday` is a scaled
  tick count and resets each settlement.
- **Intentionally operational (not game-time scaled)**: the per-tick event
  budget `MAX_TOWN_EVENTS_PER_TICK = 4`; visitor command rate limits
  (`TALK_VISITOR_COOLDOWN_TICKS = 2`, `TALK_RESIDENT_COOLDOWN_TICKS = 20`,
  `TRADE_VISITOR_COOLDOWN_TICKS = 2`, `QUEST_VISITOR_COOLDOWN_TICKS = 1` ticks,
  client shows retry seconds via `tickRate`); fixed server scan/flush cadences
  (`healthSystem` clinic check every 20 ticks, `economySystem` work-accrual
  flush every 20 ticks); `AnimalLifecycle.replicateEveryTicks = 10` (2 Hz at
  20 tps); `TownRuntime.pendingHousingEvent` 8-tick next-few-ticks flush delay;
  `TOWN_AI_PLAN_STEP_TICKS`/`MAX_AI_PLAN_STEP_TICKS` plan-step durations,
  `directiveTtlTicks` (derived from wall-clock `TOWN_AI_INTERVAL_MS` and
  `tickRate`) and AI polling/timeouts/circuit-breaker/day budgets (wall-clock
  or operational); `--sample-every` trace cadence and `replicateEveryTicks`.
  At real time a 60-tick AI plan step is 3 s real; raise
  `TOWN_AI_PLAN_STEP_TICKS` if longer real-time plan steps are desired.
- **Snapshot/restore**: snapshots persist absolute ticks (`ageTicks`, `dueTick`,
  memory ticks, etc.) and do **not** store `TOWN_TICKS_PER_DAY`. Restore a
  snapshot with the same `TOWN_TICKS_PER_DAY` used to create it; changing it on
  restart reinterprets day lengths and age/due timings.
- **Labs/tests**: `scripts/town-sim.ts` uses live `TOWN_TICKS_PER_DAY`
  (default 2400; trace meta/summary record `ticksPerDay`) and runs one loop per
  tick, so a real-time multi-day lab is intentionally huge; keep 2400 for
  fast-forward labs. `tests/town/time-scale.test.ts` covers env validation,
  realtime clock/weather, parity at scale 10, realtime scale-720 capped
  locomotion/needs/
  animals, and realtime snapshot/offline determinism. The town dashboard
  (`clients/town/index.html`) reads `content.ticksPerDay` (falling back to
  2400 for legacy servers) for calendar/time-ago/age/reproduction/work-shift
  displays.

## Map (`map.ts`)

Deterministic **128×128** tile grid (`TOWN_MAP_WIDTH = TOWN_MAP_HEIGHT = 128`,
16,384 tiles, row-major `tiles[y * width + x]`). The authored landscape is a
rich patchwork of distinct ecological and land-use regions, not a scaled-up
80×80 plan: large deep-forest tracts (North/East Great Woods, Old Oak Woods,
South Grove), four named meadows, a lake-and-wetland park, a reed marsh, a
rocky ridge, an orchard, farmlands, pasture, the river valley and the town
core. The seed varies woodland/meadow/wetland scatter and biome textures
(`generateTownMap(seed)` is pure: identical seed → byte-identical tiles;
different seed differs). `map.ts` exports:
`BUILDING_SPECS`, `POI_SPECS`, `TOWN_PLACE_IDS`, `TOWN_PLACE_ID_LIST`,
`TOWN_SPAWN`, `TOWN_REGIONS`, layout rectangles/constants (`POND_CENTER`,
`RIVER_X0..`, `BRIDGE_X0..`, `NORTH_WOODS_RECT`, `NORTH_MEADOW_RECT`,
`OLD_OAK_WOODS_RECT`, `WILDFLOWER_MEADOW_RECT`, `POND_PARK_RECT`,
`SOUTH_MEADOW_RECT`, `REED_MARSH_RECT`, `EAST_BANK_X0`, `EAST_WOODS_X0`,
`EAST_WOODS_RECT`, `EAST_MEADOW_RECT`, `ROCKY_RIDGE_RECT`,
`SOUTH_GROVE_RECT`, `YARD_RECT`, `ORCHARD_RECT`, `PLAZA_RECT`, `FARM_RECT`,
`PASTURE_RECT`), `findPlace`, `placeTargetTile`, `placeTargetPoint`,
`isWalkableTile`, `isWalkableTileCode`, `nearestWalkableTileIndex`,
`buildTownMapPayload` and every tile constant.

### Tiles / legend (17 codes)

Each `TILE_LEGEND[code]` entry is
`{ name, label, zh, walkable, cost }`; `biomes` maps the numeric code to
`name`. New tile codes are **11–16** and all six are walkable; only code 0
`water` and code 7 `building` are non-walkable.

| Code | Name (`name`) | Label / 中文 (`label` / `zh`) | Walkable | A* cost | Notes |
|---|---|---|---|---|---|
| 0 | `water` | Water / 水域 | no | — | river + lake + marsh pools |
| 1 | `grass` | Grass / 草地 | yes | 1.0 | open grass / borders / yard |
| 2 | `road` | Road / 道路 | yes | 0.6 | preferred town roads |
| 3 | `plaza` | Plaza / 广场 | yes | 0.6 | central plaza |
| 4 | `forest` | Forest / 森林 | yes | 1.5 | woodland / forest edges (cover 0.9) |
| 5 | `farmland` | Farmland / 农田 | yes | 1.1 | crop fields |
| 6 | `pasture` | Pasture / 牧场 | yes | 0.95 | livestock/grazing zone |
| 7 | `building` | Building / 建筑 | no | — | solid footprint |
| 8 | `door` | Door / 门口 | yes | 0.9 | one door tile per building |
| 9 | `sand` | Sand / 沙地 | yes | 1.05 | river bridge landings / POI clearings |
| 10 | `bridge` | Bridge / 桥 | yes | 0.65 | river crossing on the main road |
| 11 | `deep_forest` | Deep Forest / 深林 | yes | 1.8 | dense contiguous forest core (cover 1.0) |
| 12 | `meadow` | Meadow / 草甸 | yes | 0.95 | flower/wild meadow regions |
| 13 | `wetland` | Wetland / 湿地 | yes | 1.75 | marsh, riverbanks, lake rim (cover 0.6) |
| 14 | `rock` | Rock / 岩地 | yes | 1.8 | rocky ridge/outcrops (cover 0.3) |
| 15 | `orchard` | Orchard / 果园 | yes | 1.0 | orchard rows (cover 0.7) |
| 16 | `trail` | Trail / 林间小径 | yes | 0.75 | dirt trails/boardwalks through woods, marsh and orchard |

`TILE_COST` and `TILE_WALKABLE` are indexed by code (length 17). A* treats
`water`/`building` as blocked, prefers road/plaza/bridge/trail costs, and can
traverse every natural region (`deep_forest`, `wetland`, `rock` are slower but
passable). `animalCoverScore` uses deep forest 1.0, forest 0.9, door 1.0,
orchard 0.7, wetland 0.6, yard 0.85, pasture edge 0.65 / interior 0.3, rock
0.3, favorite rest fallback 0.5, trail/grass 0.

### Map composition (default seed)

| Biome / feature | Tiles | Share of 128×128 |
|---|---|---|
| `deep_forest` (11) | 3,131 | 19.11% |
| `forest` (4) | 1,973 | 12.04% |
| **forest + deep forest** | **5,104** | **31.15%** |
| `meadow` (12) | 1,479 | 9.03% |
| `wetland` (13) | 734 | 4.48% |
| `rock` (14) | 183 | 1.12% |
| `orchard` (15) | 161 | 0.98% |
| `trail` (16) | 500 | 3.05% |
| `water` (0) | 723 | 4.41% |
| `grass` (1) | 3,294 | 20.10% |
| `farmland` (5) | 560 | 3.42% |
| `pasture` (6) | 688 | 4.20% |
| `building` (7) + `door` (8) | 1,458 | 8.90% |
| `road` (2) + `plaza` (3) + `bridge` (10) | 1,466 | 8.95% |
| `sand` (9) | 34 | 0.21% |

Largest 4-neighbor contiguous blocks: deep forest **519** tiles (East Great
Woods south-east core), regular forest 240, meadow 227, wetland 178. The old
border-strip map had <12% forest; the new map has >31% forest+deep forest and
>19% deep forest in multiple large blocks.

### Named regions metadata (`map.regions` / `TOWN_REGIONS`)

`map.regions` is an array of 17 plain objects
`{ id, name, zh, type, x0, y0, x1, y1 }` (inclusive tile bounds) included in
the `map` payload so dashboards can label and visualize distinct areas.
`x0..x1` / `y0..y1` are in map tile coordinates; regions may intentionally
nest/overlay (e.g. `rocky-ridge`, `east-meadow` and `river-valley` overlap
`east-great-woods`/other broad regions; a renderer can draw them in array order
or prioritize smaller `type` overlays).

| Id | Name / 中文 | Type | x0,y0 → x1,y1 | Character (approx. tile counts in region) |
|---|---|---|---|---|
| `north-great-woods` | North Great Woods / 北林海 | `woods` | 0,0 → 29,29 | 30×30 Great Woods block: 450 deep forest, 399 forest, 51 trail; deep-forest elliptical core + cross trails |
| `north-meadow` | North Meadow / 北草甸 | `meadow` | 30,0 → 95,7 | 528 tiles: 440 meadow, 45 grass, 27 trail, 16 road (center road crosses); POI `north-meadow` |
| `wildflower-meadow` | Wildflower Meadow / 野花草甸 | `meadow` | 49,32 → 62,53 | 308 tiles: 235 meadow, 38 grass, 35 trail; central cross trails/Poi `wildflower-meadow` |
| `town-center` | Town Center & Plaza / 城镇中心广场 | `town` | 56,54 → 72,73 | 340 plaza tiles, spawn `(64,64)` |
| `east-great-woods` | East Great Woods / 东大林 | `woods` | 104,0 → 127,127 | 3,072 tiles: 1,735 deep forest, 696 forest, 238 meadow (East Meadow), 183 rock (Hilltop Ridge), 182 trail, 32 grass, 6 sand (fishery landing); overlays nest inside |
| `rocky-ridge` | Hilltop Ridge / 岩丘山脊 | `rock` | 115,4 → 127,22 | 183 rock, 28 forest, 17 deep forest, 19 trail; POI `hilltop` |
| `east-meadow` | East Meadow / 东草甸 | `meadow` | 112,88 → 127,105 | 238 meadow, 32 grass, 18 trail; POI `east-meadow` |
| `old-oak-woods` | Old Oak Woods / 老橡树林 | `woods` | 0,64 → 27,93 | 377 deep forest, 354 forest, 60 meadow glade, 49 trail; POI `old-oak` at (14,78) |
| `pond-park` | Pond Park & Lake / 湖滨公园 | `park` | 30,64 → 62,93 | 990 tiles: 203 water (lake), 89 wetland rim, 264 grass, 134 meadow, 135 forest, 56 deep forest, 39 trail, 70 plaza (NE corner overlaps town-center plaza) |
| `south-meadow` | South Meadow / 南草甸 | `meadow` | 66,74 → 89,93 | 480 tiles: 150 meadow, 115 building + 2 door (clinic+bakery), 81 deep forest, 77 forest, 55 grass |
| `reed-marsh` | Reed Marsh / 芦苇湿地 | `wetland` | 90,66 → 98,103 | 342 tiles: 235 wetland, 38 trail (boardwalk x94), 32 grass, 16 water, 13 sand, 8 meadow; POI `marsh` |
| `orchard` | Orchard / 果园 | `orchard` | 66,96 → 89,103 | 161 orchard + 31 trail aisles; POI `orchard` |
| `farmyard` | Farmyard / 农家院 | `yard` | 18,96 → 29,103 | 80 grass + 16 road (west road x28..29); around `(24,101)`; farmhouse/barn flank it |
| `farmlands` | Farmlands / 农田 | `farmland` | 10,106 → 44,121 | 560 farmland; POI `farm-field` |
| `pasture` | Pasture / 牧场 | `pasture` | 50,106 → 92,121 | 688 pasture; POI `pasture`; stable/horse paddock at north edge |
| `south-grove` | South Grove / 南林 | `grove` | 0,122 → 95,127 | 576 tiles: 349 deep forest, 195 forest, 20 meadow, 12 trail; POI `south-grove` on central trail |
| `river-valley` | River Valley / 河谷 | `river` | 96,0 → 103,127 | 1,024 tiles: river water x99..102 (504 non-bridge tiles), 470 wetland banks, 28 sand, 12 road, 8 bridge, 2 trail (x103 bridge landing) |

### Layout details

- **River Valley**: river `x=99..102` for all `y`. Wetland banks
  `x=96..98` and `x=103`; sand bridge approaches `x=97..98, y=58..67`.
  **Bridge** tiles (code 10) at `x=99..102, y=62..63`; the main road crosses
  here. South of the main road the river west bank widens into Reed Marsh
  (`x=90..98, y=66..103`, mostly wetland with grass islands/water pools and a
  boardwalk trail at `x=94`). East bank (`x >= 103`, 25 wide) is dominated by
  East Great Woods (`x=104..127`, 24 wide × full height). `EAST_BANK_X0=103`,
  `EAST_WOODS_X0=104`.
- **East Great Woods**: forest base with large deep-forest cores:
  `x=111..127, y=0..61`; `x=112..127, y=64..87`; `x=108..111, y=88..127`;
  `x=112..127, y=106..127`; plus 12% forest→deep scatter. Overlays:
  Hilltop Ridge (`x=115..127, y=4..22`, rock with forest/deep pockets),
  East Meadow (`x=112..127, y=88..105`, meadow with grass patches). Trails:
  main east-west trail `y=62..63, x=103..127` (continuation of bridge road),
  north-south trail `x=120, y=0..61` and `x=120, y=64..105`, east-west
  branches `y=40, x=104..120` and `y=80, x=104..120`. POIs: `woods` (120,34),
  `great-woods` (112,40), `hilltop` (121,12), `east-meadow` (118,98),
  `fishery` (104,80 with a 3×3 sand landing at `x=103..105, y=79..81`).
- **North Great Woods**: `x=0..29, y=0..29`, forest with a broad deep-forest
  elliptical core and crossing trails (`x=14, y=0..29` and `y=14, x=4..25`).
  This replaces the old north-west homes, which moved into the north-center
  district (home-01/02/03/04/05). West border woodland `x=0..2, y=30..63`
  links it toward Old Oak Woods. A separate rock-free **trail-free border**
  remains on the far west.
- **North Meadow**: `x=30..95, y=0..7`, mostly meadow with light grass
  patches; the center road `x=63..64` starts at `y=0` and bisects it; a trail
  `y=5, x=36..62` leads to POI `north-meadow` (36,5).
- **Wildflower Meadow**: `x=49..62, y=32..53` between the north-west
  connector road (`x=47..48`) and center road (`x=63..64`), north of the
  plaza; meadow with grass patches and a cross trail (`x=55, y=32..53`,
  `y=46, x=49..62`); POI `wildflower-meadow` at (55,46).
- **Old Oak Woods**: `x=0..27, y=64..93`, forest with deep-forest core and a
  meadow glade (ellipse centered `(14,78)`, rx 5.6 / ry 4.4); trails
  `x=14, y=64..93` and `y=78, x=4..23`; POI `old-oak` at (14,78).
- **Pond Park & Lake**: `x=30..62, y=64..93`; enlarged lake centered
  `POND_CENTER=(46,82)` with radii `rx=9.8, ry=6.8` (normalized d≤1 water,
  d≤1.42 wetland rim → 203 water + 89 wetland), meadow/grass fill with
  forest/deep corners (NW, NE, SW, SE) and trails `x=46, y=64..74` and
  `y=74, x=32..60`; POI `pond` at (46,74) on the north-shore trail.
- **South Meadow**: `x=66..89, y=74..93` (plus green buffer `x=66..89,
  y=64..73` east of the plaza / south of the main road). Meadow with grass
  scatter; clinic footprint `x=66..74, y=75..81` (door 70,81); bakery
  `x=76..84, y=78..83` (door 80,83); forest strip `x=85..89, y=64..92`
  (deep core x86..88, y66..90) buffering Reed Marsh, and woodland patch
  `x=66..72, y=84..92` (deep x67..71, y86..91). The clinic relocated here
  from Old Oak Woods.
- **Reed Marsh**: `x=90..98, y=66..103`; wetland base with hash grass
  islands, shallow pools and meadow patches; boardwalk trail `x=94, y=64..103`
  crossing south toward the farm lane; POI `marsh` at (94,84). South road
  stops at x=89 (causeway ends before marsh; wetland/trail provide passage).
- **Orchard**: `x=66..89, y=96..103`; code 15 orchard with trail aisles
  `x=76, y=96..103` and `y=100, x=66..89`; POI `orchard` at (80,101).
- **Farmlands / Pasture**: `FARM_RECT x=10..44, y=106..121` (560 farmland);
  `PASTURE_RECT x=50..92, y=106..121` (688 pasture). Farmhouse `x=10..17,
  y=98..102`, barn `x=30..39, y=98..102`, stable `x=52..60, y=98..102`;
  `YARD_RECT x=18..29, y=96..103` (west road x28..29 crosses its east edge;
  `yardTiles` excludes road). West meadow fringe `x=0..9, y=106..121` with
  forest/deep border `x=0..2`; central grass strip `x=45..49, y=106..121`
  carries the 2-wide trail `x=47..48, y=106..127` into South Grove; river
  buffer `x=93..98, y=106..121` is wetland/grass. The economy's 16 `TownCrops`
  plots use unique farmland tiles nearest a deterministic 4×4 target grid
  (`x = 13 + 8*gx`, `y = 108 + 3*gy`) in this region (see Economy below).
- **South Grove**: forest belt `x=0..95, y=122..127` below the farm lane;
  deep-forest blocks `x=8..43, y=123..127` and `x=52..88, y=123..127`;
  occasional meadow/forest hash swaps; central trail `x=47..48`; POI
  `south-grove` at (48,124). Riverbank wetland `x=96..98` continues below.
- **Roads**: north `y=30..31, x=8..95`; main `y=62..63, x=8..98` plus bridge
  `x=99..102` and East Great Woods trail `x=103..127`; south `y=94..95,
  x=14..89`; farm lane `y=104..105, x=8..98`; west vertical `x=28..29,
  y=30..105`; center vertical `x=63..64, y=0..105`; east vertical `x=94..95,
  y=30..62`; north-west connector `x=47..48, y=8..62`. **Plaza** `x=56..72,
  y=54..73` (code 3) overrides roads inside it. **Spawn**: `TOWN_SPAWN =
  { x: 64, y: 64 }` on the plaza.
- **Homes & civic buildings (baseline)**: 18 homes (`home-01..home-18`) + 15
  public buildings = 33. The north district hosts home-01..13 and
  town-hall/school/library; home-14..18 remain around the west-central tavern;
  clinic moved to South Meadow. Runtime NPC house construction can append
  dynamic homes (`home-19+`) and active `construction` sites; see
  [docs/town-construction.md](town-construction.md).
- **POIs (18)**: existing IDs `plaza`, `well`, `pond`, `riverbank`,
  `farm-field`, `pasture`, `farmyard`, `orchard`, `woods`, `east-meadow`,
  `north-meadow`, `south-grove`, `fishery` are all preserved (some moved);
  new IDs `great-woods`, `old-oak`, `marsh`, `wildflower-meadow`, `hilltop`.
  `RESIDENT_LEISURE_PLACE_POOL` has 15 options, including the new POIs
  `great-woods`, `old-oak`, `marsh`, `wildflower-meadow` and `hilltop`.

### Buildings (33 baseline; dynamic NPC construction adds homes/sites)

All baseline buildings are solid footprints (`code 7`) with exactly one
walkable door tile (`code 8`) on the perimeter. Each of the 33 baseline
buildings has a static interior definition (`content.ts`: 18 private homes + 9
public buildings + 6 staff-only buildings; 15 shared room layouts,
access/opening hours/capacity/services), linked by the same building/place id
and door tile; dynamic state lives in the world `TownInteriors` singleton.
Dynamically constructed homes (`home-19+`, runtime `dynamicHomeInteriorDef`)
get equivalent interior defs/states via `homes.ts`/`interiors.ts`; active sites
use map type `construction` (not enterable). Residents walk to the door tile
and `indoor` becomes `true` while "inside" a building; visitors enter public
interiors via `enter { buildingId }` / `exit` (see Building interiors & housing
and [docs/town-construction.md](town-construction.md)). The table below lists
the baseline 33 buildings; runtime construction appends new entries and
broadcasts `mapDelta`.

| Id | Type | Name | Footprint (x,y,w,h) | Door |
|---|---|---|---|---|
| `home-01` | home | Cedar Cottage | 49,14,6,5 | 51,18 |
| `home-02` | home | Willow House | 56,14,6,5 | 58,18 |
| `home-03` | home | Maple Lodge | 76,16,6,5 | 78,20 |
| `home-04` | home | Oak End | 76,22,6,5 | 78,26 |
| `home-05` | home | Harbor View | 49,25,6,5 | 51,29 |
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
| `clinic` | clinic | Clinic | 66,75,9,7 | 70,81 |
| `farmhouse` | farmhouse | Farmhouse | 10,98,8,5 | 14,102 |
| `barn` | barn | Barn | 30,98,10,5 | 35,102 |
| `stable` | stable | Stable | 52,98,9,5 | 56,102 |

### POIs (18)

| Id | Type | Name | Tile |
|---|---|---|---|
| `plaza` | plaza | Town Plaza | 66,58 |
| `well` | well | Town Well | 59,60 |
| `pond` | pond | Town Pond | 46,74 |
| `riverbank` | riverbank | Riverbank | 97,72 |
| `farm-field` | farm_field | Farm Fields | 27,115 |
| `pasture` | pasture | Pasture | 70,115 |
| `farmyard` | yard | Farmyard | 24,101 |
| `orchard` | orchard | Orchard | 80,101 |
| `woods` | woods | East Woods | 120,34 |
| `east-meadow` | meadow | East Meadow | 118,98 |
| `north-meadow` | meadow | North Meadow | 36,5 |
| `south-grove` | grove | South Grove | 48,124 |
| `fishery` | fishery | Riverside Fishery | 104,80 |
| `great-woods` | woods | Great Woods | 112,40 |
| `old-oak` | landmark | The Old Oak | 14,78 |
| `marsh` | wetland | Reed Marsh | 94,84 |
| `wildflower-meadow` | meadow | Wildflower Meadow | 55,46 |
| `hilltop` | rock | Hilltop Rocks | 121,12 |

Baseline place IDs (33 buildings + 18 POIs) are static and seed-independent
(`TOWN_PLACE_IDS`, **51 baseline places**); runtime NPC construction appends
new building/place entries (`home-19+`) and broadcasts `mapDelta`. All baseline
place tile targets are reachable from the plaza spawn (tested via A*); all 33
baseline home/workplace IDs used by roles still exist (`workplaceId` unchanged;
doctor still walks to `clinic` at its new South Meadow location). POI clearings are small and explicit: 3×3 sand at
`riverbank` (x96..98,y71..73), 3×3 sand at `fishery` (x103..105,y79..81),
and the `hilltop` tile is rock; other natural POIs sit on trail/meadow/orchard
tiles. `north-meadow`, `great-woods`, `old-oak`, `marsh`,
`wildflower-meadow` and `hilltop` are valid resident leisure favorites.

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
  and goal. A* prefers roads/plaza/bridge/trail due to lower costs; deep
  forest/wetland/rock are slower but walkable, so woods/ridge/marsh are
  traversable while trails stay preferred shortcuts.
- **Travel tuning for 128×128**: `RESIDENT_STEP = 0.95` tiles/tick at legacy
  scale (≈1.58 tiles per game minute at 20 tps; 0.095 tiles/tick ≈ 1.9
  tiles/s at realtime via the 10× motion cap) and the dynamic commute lead is
  `tileDistance * 0.8 + 8` game minutes (committed `work`/`school`/`lunch`
  goals stay active until shift end). This keeps commute times and the daily
  loop/social/meal windows equivalent to the previous balance; resident
  animals keep their own per-species speeds (also via `townMotionRate`).

### `map` event payload

Sent on every join via `ctx.emitTo(sessionId, "map", buildTownMapPayload(map))`
(fresh copy per call; **~51.9 KB** / 51,903 UTF-8 bytes, 51,725 JSON chars for
the baseline 128×128 map; joins reflect the live map at join time — baseline +
persisted/active constructed sites and completed homes, see
[docs/town-construction.md](town-construction.md); the first `state` frame including map+content events
and all entities was **~294 KB** before the human-lifecycle additions (~310 KB
after 1.6; ~355 KB with 2.1; 375,192 B with 2.2; 378,572 B with 2.3 visitor
interaction components + content metadata; 387,171 B with 2.4
hazards/health/security components + content metadata; **387,379 B** with 2.5
(+208 B expanded transient `TownAIStats`)); join map+content event
payloads totaled ~86.2 KB before 1.7 content metadata, ~107 KB with 2.2
content, ~110 KB with 2.3 content, and ~114 KB with 2.4/2.5 content (content
alone **61,674 B** in 2.4/2.5, 58,411 B in 2.3)):

```jsonc
{
  "game": "town", "space": "default", "width": 128, "height": 128, "seed": 7377360,
  "tiles": [ /* 16384 row-major tile codes 0..16 */ ],
  "biomes": { "0": "water", "1": "grass", "4": "forest", "11": "deep_forest",
              "12": "meadow", "13": "wetland", "14": "rock", "15": "orchard", "16": "trail", ... },
  "legend": {
    "2": { "name": "road", "label": "Road", "zh": "道路", "walkable": true, "cost": 0.6 },
    "11": { "name": "deep_forest", "label": "Deep Forest", "zh": "深林", "walkable": true, "cost": 1.8 },
    "16": { "name": "trail", "label": "Trail", "zh": "林间小径", "walkable": true, "cost": 0.75 }, ...
  },
  "buildings": [{ "id": "home-01", "type": "home", "name": "Cedar Cottage",
                  "x": 49, "y": 14, "w": 6, "h": 5, "door": { "x": 51, "y": 18 } }, ...],
  "pois": [{ "id": "plaza", "type": "plaza", "name": "Town Plaza", "x": 66, "y": 58 }, ...],
  "places": [{ "id": "home-01", "kind": "building", "type": "home",
               "name": "Cedar Cottage", "tileX": 51, "tileY": 18 }, ...],
  "spawn": { "x": 64, "y": 64 },
  "regions": [
    { "id": "east-great-woods", "name": "East Great Woods", "zh": "东大林", "type": "woods",
      "x0": 104, "y0": 0, "x1": 127, "y1": 127 },
    { "id": "reed-marsh", "name": "Reed Marsh", "zh": "芦苇湿地", "type": "wetland",
      "x0": 90, "y0": 66, "x1": 98, "y1": 103 }, ...
  ],
  "river": { "x0": 99, "x1": 102 },
  "bridge": { "x0": 99, "x1": 102, "y0": 62, "y1": 63 }
}
```

The `content` event payload (`buildTownContentPayload`, sent to every session on
join) includes `roles` (17; each role carries `primarySkill` — one of the 12
skill ids or `null` for `retiree`), `residents` (join-time directory built from
the current living roster, falling back to the planned founders if the roster
is empty, with each resident's preferences:
`favoriteSocialPlace`, `favoriteLeisurePlace`, `favoriteMealVenue`,
`favoriteWeather`, `trait`, `friends`, `emotionalSensitivity`), `residentTraits`,
`skills` (12 `{id, label, zh}` skill metadata), `memoryKinds` (17), `relationshipKinds`
(5: `stranger`, `acquaintance`, `friend`, `close_friend`, `rival`), `mealVenues`,
`residentSocialPlaces`, `residentLeisurePlaces`, `emotionKeys` (`fear`, `joy`,
`anger`, `sadness`, `disgust`), `biomeLabels` (Chinese/English labels for every
tile/biome code 0..16, e.g. `"11": { name: "deep_forest", label: "Deep Forest",
zh: "深林" }`), `activities` (14 including `building`), `goals` (including
`build`), `aiActions` (9; unchanged in 2.5),
`animalSpecies` (11,
each with `walkSpeed`, `runSpeed`, `preferenceBiomes`, `preferenceRests`,
`activityCycles`, `sociabilityRange`, `prey`, `nocturnalHunter`, `forage`
(`labels.forage/rest/move/social`, `patchRadius`, `depletionThreshold`,
`searchRadius`, `searchStep`, `homeRangeRadius`, `intakeScale`,
`forageBoutLegacyTicks`/`restBoutLegacyTicks`/`moveBoutLegacyTicks`/
`socialBoutLegacyTicks`, `hungerThreshold`, `satietyTarget`, `activityWeights`)
and `lifecycle` `{maturityTicks, lifespanTicks, gestationTicks,
matingCooldownTicks, maxLitter, pet, forageBiomes}`), `animalBehaviors` (11
legacy wire labels), `animalBaseBehaviors` (6 shared base behaviors),
`animalGeneLoci` (9 gene metadata
objects `{id,label,zh,effect}`), `residentGeneLoci` (5 metadata objects),
`forageBiomes` (9), `animalPreferenceBiomes` (13 incl. `deep_forest`, `meadow`,
`wetland`, `rock`, `orchard`), `animalPreferenceRests`, `animalActivityCycles`,
`weatherKinds`, `phases`, `places` (live map places: 51 baseline + dynamic
constructed/site entries at join), `counts`, `ticksPerDay`, the
`commands` catalog (`enter`, `exit`, `move`, `quest`, `say`, `talk`, `trade`;
the admin-only `ai` runtime-control command is intentionally omitted from the
public visitor catalog),
additive 2.1 economy metadata: `goods` (14 `{ id, label, zh, basePrice,
targetStock, food }`), `crops` (`wheat`/`vegetables` `{ id, label, zh, good,
growDays, baseYield }`), `privateWorkplaces` (9 ids), and `recipes`
(`[{ workplaceId, recipes: [{ id, label, inputs, outputs, batchesPerLabor }] }]`
for the six recipe workplaces), additive 2.2 interiors/housing metadata:
`interiors` (33 baseline entries with access/hours/capacity/services/layout/
tierLayouts/staffRoles/door, plus dynamic completed-home entries via
`extraInteriors`), `interiorLayouts` (15 `{ width, height, rooms }` layouts), and
`housing` (tier table, furniture catalog, effect/cleaning constants; full schema
in Building interiors & housing), and additive 2.3 interaction metadata:
`interaction` (`initialWallet: 30`, `inventoryMaxUnits: 24`,
`inventoryMaxStack: 9`, `bondMaxEdges: 8`, `talkRadius: 2.5`,
`tradeDoorRadius: 2.0`, `maxTradeQty: 20`, `questMaxActive: 3`,
`questOfferCount: 3`, `questAcceptRadius: 4`, `questTurninRadius: 3`, `topics`
7 `{id,zh}`, `venues` 6 `{id,buildingId,zh,requiresInside,buys}`, and
`questTemplates` 7 `{id,zh,rewardCoinsBase,rewardCoinsPerTarget,rewardStanding}`),
and additive 2.4 seasons/hazards/health/security metadata: `seasons` (4
`{id, days, baseTemperature, weatherWeights, hazardWeights, cropGrowth,
forageRegrowth}`), `calendar` (`{daysPerSeason, seasonsPerYear, yearDays}`),
`hazards` (4 definitions), `temperatureBands` (7 ids), `illnesses` (5
`{id, label, zh, baseDurationDays}`), `incidents` (4 `{id, label, zh, weight}`),
`health` (`{min, max, initial, dailyMinute, dailyBaseRisk, maxSickFraction,
clinicDailyCapacity, clinicTreatmentFee}`), `security` (`{initialLevel,
incidentMinute, cooldownDays, responseTicks, baseIncidentChance}`), and NPC
construction `constructionDefs` (serialized `CONSTRUCTION_DEFS` entries incl.
footprint/mapType/interiorType/tier/capacity/timberCost/laborCoins/
laborRequired/maxBuilders/namePrefix/zhNamePrefix/demand/windows); built homes
also appear in `interiors` and `places`.
`content.residents` and `counts` reflect the living roster and live wildlife/
domestic counts at join time (births/deaths after join still arrive only via
entity state; clients must maintain the live roster from entities). The payload
was **~33.8 KB** (33,815 chars; ~34 KB UTF-8) for 50 residents + 18 POIs before
1.7 added `skills`/`memoryKinds`/`relationshipKinds` and
`roles[].primarySkill` (2.1 added further economy metadata; 2.2 was 55,402 B;
2.3 was 58,411 B; 2.4/2.5 was **61,674 B** / ~60.2 KiB; shared-behavior metadata
adds per-species `forage` fields and `animalBaseBehaviors`).

## Local ecology, hydrology & exposure

`games/town/ecology.ts` replaces the old biome-wide forage regrowth with a
persisted local grid: 64×64 root cells (soil water, nutrients, litter, fungi,
standing-water depth) and one rooted plant patch per 128×128 tile
(`TownEcology`, `replicated: false`, `persist: true`). `TownForage` remains as
the replicated per-biome summary rebuilt from local stocks so the dashboard's
`草场` overlay, economy/lab metrics and capacities keep working. Plants/cells
wake in 240 deterministic slots per day derived from `(seed, id)` and absolute
tick; growth is limited by local water/nutrients/weather/season/hazard. Animal
grazing consumes the species-sized local patch around the current tile
(`grazeLocalPatch`, `patchRadius`: 0 = current tile only, 1 = 3×3 including
deer/cow/sheep/horse, biomass scaled by species `intakeScale`) while patches
retain a root reserve (`ECOLOGY_GRAZING_RESERVE`). As soon as a hungry forager's
local patch ratio falls below its species/strategy departure threshold (or
intake stalls), it selects a nearby live forage tile within its species search
radius, path/walks there and resumes foraging, so foraging loops (eat →
deplete → move → eat → rest → repeat) emerge from finite local food and satiety
feedback rather than a scripted cycle. Visitor forage can harvest the last
tissue, dead tissue/animal dung enters litter and fungi decompose it back to
soil nutrients (conserved nutrient ledger), and empty patches only establish
from a living neighbour (no hidden restock).
`applyEcologyHazardDay` applies drought/heat/cold/flood stress locally and
`cropSoilFactor` couples farmland crop growth/residue to local soil.
`hydrology.ts` adds local depth-driven exposure (`TownExposure` wet/air/alive)
shared by residents, visitors and animals: shallow water wets, depth >5 slows
movement, depth >20 drains breath and can drown (visitor read-only dead
entity, resident shared death hook, animal removal). The compact `ecology`
command/event provides base64 plant/water/nutrient/depth grids for the
dashboard's `生态` overlay and hover probe. Full contract and limits:
[`docs/town-ecology.md`](town-ecology.md).

### Locomotion: species walk/run speeds (`content.ts`, `systems.ts`, `brains.ts`)

Every creature has a **species-defined** locomotion table with distinct calm
**walk** and fast **run** speeds. `SPECIES_DEFS[species].walkSpeed` is used for
ordinary travel/foraging/wandering/resting; `runSpeed` is used for fleeing and
hunting/chasing. Both are defined in legacy per-tick units and converted with
`townMotionRate` (full game-time scaling up to 10×, capped at scale 720 so
realtime stays observable). Realtime values below are tiles/second at 20 Hz
(legacy values are tiles/tick × 20 Hz; scale-10 labs are 10× slower).

| Species | walkSpeed (legacy/tick → realtime tiles/s) | runSpeed (legacy/tick → realtime tiles/s) |
| --- | --- | --- |
| deer | 0.22 → 0.44 | 0.46 → 0.92 |
| rabbit | 0.18 → 0.36 | 0.40 → 0.80 |
| fox | 0.22 → 0.44 | 0.46 → 0.92 |
| wolf | 0.26 → 0.52 | 0.52 → 1.04 |
| bird | 0.34 → 0.68 | 0.62 → 1.24 |
| dog | 0.26 → 0.52 | 0.42 → 0.84 |
| cat | 0.15 → 0.30 | 0.34 → 0.68 |
| cow | 0.07 → 0.14 | 0.15 → 0.30 |
| sheep | 0.09 → 0.18 | 0.19 → 0.38 |
| chicken | 0.07 → 0.14 | 0.22 → 0.44 |
| horse | 0.18 → 0.36 | 0.42 → 0.84 |

- **Animals**: fleeing uses `runSpeed × (1 + fear/300) × speedGeneFactor ×
  ageSpeedFactor × satiety × hydro`; hunting/chasing uses `runSpeed ×
  aggression (1.1 when anger ≥ 60) × speedGeneFactor × ageSpeedFactor ×
  satiety × hydro`; normal movement (shared base behaviors `forage`/`move`/
  `rest`/`social`) uses `walkSpeed` with the same modifiers.
  `buildTownContentPayload()` exposes `walkSpeed`/`runSpeed` per species; the
  town dashboard shows them as tiles/second on the species chips and animal
  hover/detail when present.
- **Residents (human species)**: `RESIDENT_WALK_STEP = townMotionRate(0.95)`
  and `RESIDENT_RUN_STEP = townMotionRate(1.75)` (legacy 0.95/1.75 tiles/tick;
  realtime 0.095/0.175 = ~1.9/3.5 tiles/s). `residentTravelGait(ctx)` returns
  `"run"` while commuting for `shelter`, with any urgent need
  (hunger/thirst/energy/hygiene/social at `URGENT_*` thresholds), or when
  already at/after a work/school/lunch start; otherwise `"walk"`. The chosen
  gait is stored transiently in `ResidentMotion.gait` and movement multiplies
  by the age factor (`AGE_SPEED_FACTOR`) and hydro depth factor.
- **Visitors**: `move` payload accepts optional `run: true`; `VISITOR_WALK_STEP`
  / `VISITOR_RUN_STEP` are 0.7/1.05 at legacy scale and at least
  0.14/0.28 tiles/tick (~2.8/5.6 tiles/s at 20 Hz) in scaled modes. The town
  dashboard holds **Shift** to run while WASD/arrows are held and sends
  `run: true`; releasing Shift returns to walking.

## Residents (`planner.ts`, `content.ts`, `brains.ts`)

### Roster & profiles

- **Count**: default 50, configurable 1..200 (`TOWN_RESIDENT_COUNT` or
  `createTownGame({ residentCount })`).
- **Ids / names**: `r01..rNN`; distinct full names drawn deterministically from
  `FIRST_NAMES` (40 given names) × `LAST_NAMES` (25 surnames), combined as
  Chinese full names `surname + given` (e.g. `林晓梅`), shuffled with `mulberry32(seed ^
  0x9a11f00d)` (deterministic, same for a seed).
- **Homes (baseline)**: 18 homes (`home-01..home-18`); completed constructed homes (`home-19+`) are added at runtime via `TownConstruction`/`homes.ts`. Founder household distribution:
  `base = floor(count/18)`, `rem = count % 18`; homes `0..rem-1` get `base+1`
  residents, the rest `base` (for 50: 14 homes × 3, 4 homes × 2;
  `household = homeIndex + 1`). Residents spawn at their home door tile and
  start asleep (`sleeping`/`sleep`, `brain: "bt"`, `indoor: true`). Households
  are dynamic after founders: marriages merge/move households and births join
  the mother's home, capped by the home's tier capacity 4/6/8 (`homeCapacity`,
  tier 3 aligns with `HUMAN_HOUSEHOLD_MAX_SIZE = 8`; legacy fallback 8; 18
  homes → max 144 residents); see Human lifecycle and Building interiors &
  housing below.
- **Roles** (`ResidentRole`, 17): farmer, baker, fisher, shopkeeper, merchant,
  tavern_keeper, guard, doctor, teacher, carpenter, smith, clerk, tailor,
  stablehand, student, child, retiree. `ROLE_TEMPLATE` is a fixed 50-slot
  interleaved list (farmer 8, baker 2, fisher 2, shopkeeper 2, merchant 2,
  tavern_keeper 2, guard 4, doctor 1, teacher 2, carpenter 2, smith 2, clerk 2,
  tailor 1, stablehand 1, student 6, child 5, retiree 6); resident `i` gets
  `ROLE_TEMPLATE[i % 50]` (counts > 50 cycle; counts < 50 take the prefix,
  which is role-diverse). Roles are dynamic after founders: aging promotes
  child→student, teen→adult worker, adult→retiree, and daily job succession
  fills vacancies; `ROLE_TEMPLATE` still defines initial role targets.
- **Age groups**: child (children), teen (students), elder (retirees), adult
  (workers). Movement speed factor child 0.85, teen 0.95, adult 1.0, elder 0.75
  of `RESIDENT_STEP` (0.95 tiles/tick legacy ≈ 1.58 tiles/game-minute; 0.095
  ≈ 1.9 tiles/s at realtime) and `RESIDENT_RUN_STEP` for urgent travel
  (1.75 legacy; 0.175 ≈ 3.5 tiles/s at realtime).
  Founders are initialized into the age group matching their role; newborn
  residents start as `child` at age 0 (see Human lifecycle below).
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
| thirst | −0.065 | −0.03 | +22 with any meal, +45 drink; 2.4 hot/scorching bands increase thirst decay (indoor comfort mitigates) and heatwave/drought add further thirst drain |
| energy | −0.055 | +0.11 | +0.25/tick while `resting`; cold/freezing outdoors (also coldsnap) drain energy, hot bands add small awake drain; indoor home/public comfort mitigates temperature exposure |
| social | −0.028 | −0.005 | active socializing/social-venue shelter +0.14/tick, +0.06 more with company at the same place, +0.03 more with a dynamic friend, +0.015 more when joy ≥ 65; awake indoor co-location with other residents (not at work/school) +0.02/tick; social encounter outcome-dependent immediate boost (positive +5 for both, +3 extra for a dynamic friend, +up to 2 social-skill bonus; help +1 more; conflict +1; tense +2; see Memory/relationships) |
| hygiene | −0.03 | −0.008 | +62 per wash (morning routine or urgent); home comfort adds +0.004×comfort/100 per tick while sleeping/resting at home (half awake) and public interior cleanliness adds +0.004×cleanliness/100; 2.4 coldsnap/flood add small drain, symptomatic illness lowers awake hygiene progress |
| energy modifiers | — | — | joy ≥ 65 reduces awake energy decay by 0.008/tick; sadness ≥ 60 increases it by 0.006/tick; home comfort adds +0.04 (sleeping) / +0.12 (resting) × comfort/100 per tick; clinic resting/sleeping +0.08/tick (see Building interiors & housing); 2.4 symptomatic illness reduces energy recovery/drain and slows sleep recovery (treated halves it, severity 1..3) |

Urgent thresholds: hunger ≤ 22, thirst ≤ 22, hygiene ≤ 28 **or disgust ≥ 55**,
social ≤ 18 (daytime, not raining, anger < 65, fear < 65), energy ≤ 8 (nap). Nap sleep ends once energy ≥ 40 if
outside the bedtime window. Durations: eating 12 ticks, drinking 6, washing 12,
shopping 20, resting 40 (rest once per 400 ticks, only before bed−60 min).
Residents never die from neglected needs; urgent branches keep needs bounded.
Meals settle through the economy's `consumeMeal` (shared household pantry,
tavern/bakery purchase, or in-kind relief): restore values and
`TownStats.meals` above are unchanged, a paid meal adds +2 joy/−1 sadness, and
urgent drinks at the tavern buy ale via `consumeDrink` (see Economy below).
2.4 environment/health coupling adds temperature-band and hazard modifiers to
the per-tick need rates (cold/freezing outdoor energy drain mitigated indoors
by home/public comfort; hot/scorching thirst and slight energy drain;
heatwave/drought extra thirst; coldsnap extra energy/hygiene drain; flood
hygiene drain) and symptomatic-illness penalties (energy recovery/drain slowed,
awake hygiene slightly lower; treated halves the illness modifier). Full
formulas are in [docs/town-hazards.md](town-hazards.md) §2–3.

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
components, and both residents and animals carry diploid heritable genomes.
Preferences are deterministic from seed + stable index/id (with resident
preference generation biased by `ResidentGenome`); emotions are dynamic integer
states (0..100) driven by preferences, needs, weather, company, crowding,
predators, genome temperament and — for animals — fearfulness, and in turn act
as decision criteria.

#### `ResidentPreferences` (replicated, persisted)

| Field | Type / range | Meaning & behavioral use |
|---|---|---|
| `favoriteSocialPlace` | place id in `RESIDENT_SOCIAL_PLACE_POOL` (`plaza`, `tavern`, `pond`, `orchard`, `library`, `home`, `market`) | ×2.6 weight for planned/urgent social place choice; `"home"` alias maps to the resident's home building |
| `favoriteLeisurePlace` | place id in `RESIDENT_LEISURE_PLACE_POOL` (15 options: `plaza`, `pond`, `orchard`, `library`, `home`, `tavern`, `market`, `fishery`, `north-meadow`, `south-grove`, `great-woods`, `old-oak`, `marsh`, `wildflower-meadow`, `hilltop`) | ×2.6 weight for leisure place choice |
| `favoriteMealVenue` | `"home" \| "tavern" \| "bakery"` | biases dinner/generic-lunch venue (`chooseDinnerVenue`/`chooseGenericLunchVenue`); eating at the favorite venue gives +4 social and a +6 joy nudge |
| `favoriteWeather` | `clear \| overcast \| rain \| storm` | matching current weather raises joy; disliking rain/storm raises sadness/fear outdoors; boosts matching-weather place weight |
| `trait` | `socialite \| homebody \| outdoorsy \| diligent` | socialite: social plan saturation 96, +25% social place weight, extra friend joy; homebody: home weight ×3.0, extra home joy; outdoorsy: outdoor place weight ×1.6 and clear/overcast joy; diligent: library/home weight ×1.35, errand chance 0.9 instead of 0.85 |
| `friends` | 2–4 other resident ids for founders (directed affinity; fewer only when fewer residents exist; marriage/birth family links may add more) | static/legacy friendship list: seeds initial `ResidentRelationships` edges and remains the fallback when relationship data is absent. Runtime behavior uses dynamic relationship classifications (friend/close_friend/rival): awake friends' current places are added as candidates and boost weight (+1.4 per friend); friend company adds +0.03/tick social while socializing-like; social encounters with a friend add +3 extra social and +4 joy instead of +2; close friends are preferred for sadness comfort; rivals are avoided |
| `emotionalSensitivity` | `0.65..1.35` (2 decimals) | scales all emotional appraisal deltas (baseline relaxation is not scaled) |

#### `AnimalPreferences` (replicated, persisted; all 11 species)

| Field | Type / range | Meaning & behavioral use |
|---|---|---|
| `favoriteBiome` | species-compatible set in `SPECIES_PREFERENCE_BIOMES` (`forest`, `deep_forest`, `grass`, `meadow`, `wetland`, `rock`, `farmland`, `orchard`, `pasture`, `yard`, `home`, `plaza`, `sand`) | +34 destination score on matching tiles (major factor alongside home/current distance, weather, buddies, emotions); preferred rest/grazing/pecking; wildlife founder spawns and offspring choose matching habitats where possible |
| `favoriteRest` | species-compatible set in `SPECIES_PREFERENCE_RESTS` (rest options include `deep_forest`, `forest`, `grass`, `meadow`, `wetland`, `rock`, `farmland`, `orchard`, `pasture`, `yard`, `home`, `sand`) | +9 destination score, rest-spot emphasis at inactive cycle / sadness comfort; newborn animals inherit heritable preferences separately via AnimalGenome |
| `favoritePrey` | one of `SPECIES_DEFS[species].prey` for fox (`rabbit`/`chicken`) and wolf (`deer`/`rabbit`); `null` otherwise | prey selection distance multiplier 0.58 (0.42 when angry ≥ 60, 0.95 when joyful ≥ 60 and already on favorite prey) |
| `sociability` | 0..100 (species range in `SPECIES_SOCIABILITY_RANGE`) | ≥ 50: attraction to same-buddy-group companions (up to +26 shared between candidate scoring when a buddy is near; extra under joy/sadness); < 50: prefers solitude away from same-species crowding; also affects sadness from buddy separation and crowding tolerance |
| `buddyGroup` | `${species}-0..2` | companion group key used for buddy attraction / herd cohesion |
| `favoriteWeather` | `clear \| overcast \| rain \| storm` | matching weather raises joy; bad weather disliked → fear/sadness/disgust, extra rest/cover seeking; liked storm/rain avoids those penalties |
| `activityCycle` | `diurnal \| crepuscular \| nocturnal` (species tendencies) | active-cycle flag lowers rest chance (and drives explore range +2 when fear < 25); inactive cycle raises rest chance (+30) and makes resting sleep for cats/birds/dogs; cycle determines which animals are active at night/day |

Biome matching is exact for the new tile codes: `deep_forest` matches code 11,
`meadow` matches code 12, `wetland` matches code 13, `rock` matches code 14,
`orchard` matches code 15; `forest` matches code 4 (not deep forest), `grass`
matches code 1, `farmland` 5, `pasture` 6, `plaza` 3, `sand` 9, `home` door 8;
`yard` matches walkable non-water tiles inside `YARD_RECT`. `trail` is not a
biome preference (fast travel tile with cover 0). `animalCoverScore` for
destination scoring: deep forest 1.0, forest 0.9, door 1.0, yard 0.85, orchard
0.7, pasture edge 0.65 / interior 0.3, wetland 0.6, rock 0.3, favorite-rest
fallback 0.5, grass/trail 0.

Compatible biome sets (`SPECIES_PREFERENCE_BIOMES`; rest sets are the same
minus `grass`/some options per species in `SPECIES_PREFERENCE_RESTS`):
deer `deep_forest, forest, meadow, grass`; wolf `deep_forest, forest, meadow`;
fox `orchard, wetland, forest, deep_forest, meadow`; rabbit `meadow, grass,
farmland, forest, orchard`; bird `meadow, wetland, forest, deep_forest,
orchard, grass`; dog `home, grass, plaza, yard, meadow`; cat `home, grass,
sand, forest, orchard, meadow, rock`; cow/sheep/horse `pasture`; chicken
`yard, grass, farmland, meadow, orchard`. Every species therefore has access
to at least one of the new deep forest / meadow / wetland / rock / orchard
biomes except cow/sheep/horse, whose preference set is pasture only (their
live-forage selection prefers live pasture while any exists but can fall back
to grass/meadow when pasture is depleted; spatial variety comes from pasture,
buddy groups, weather and cycle).

`buildAnimalPreferences` derives favorite biome/rest/prey/sociability/
buddyGroup/weather/cycle/sensitivity deterministically from
`hash32(seed, variant, speciesCode, salt)`; founder spawn planning uses
species-local indices `0..count-1`; each newborn receives a deterministic fresh
preference variant derived from `hash32(seed, birthTick, motherId,
offspringIndex)` (heritable genes live in `AnimalGenome`).

#### `Emotions` (replicated, persisted; shared by residents and all animals)

`{ fear, joy, anger, sadness, disgust }` — integers 0..100, plain JSON.
Fractional accumulators live in transient `ResidentMotion.emotionAcc` /
`AnimalMotion.emotionAcc` (reset on restore). `dominantEmotion(emotions)`
returns the highest axis. Initial values are deterministic from
seed/id/species/preferences/genome; every creature has an individual baseline
temperament derived from traits/preferences/id hash, resident `ResidentGenome`
(fearfulness/sociability baseline shifts) and animal genome `fearfulness`
(baseline fear `+(p-0.5)*10`; positive fear appraisals ×`(0.75+0.5*p)`) so
creatures differ. Each tick emotions relax toward baseline (rate 0.0016 per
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
| indoors at home (interior comfort) | joy +((homeComfort − 50)/100) × 0.02 (may be slightly negative in uncomfortable homes) |
| indoors at a public interior | if cleanliness < 45: disgust +0.01, joy −0.005; else if comfort ≥ 70: joy +0.005 |
| crowded place (≥ 4 other awake residents) | anger +0.025×(extra), disgust +0.018×(extra) |
| working with role primary skill level s (0..1) | joy +0.02×s, anger −0.008×s (guards also fear −0.006×s) |
| studying with learning skill level s (0..1) | joy +0.02×s, anger −0.006×s |
| rival among co-located awake residents | anger +0.025, joy −0.012, fear +0.006 |
| daily memory recall tint (society daily pass) | top-3 recall weighted valence ≥ 0.25 → joy +1..2; ≤ −0.25 → sadness +1..2; conflict memory age ≤ 2d → anger +1; death memory age ≤ 2d → sadness +1 (bounded ≤ 2/axis) |
| temperature extreme outdoors (2.4) | cold/freezing: sadness +0.008/+0.018, fear +40% of that; hot/scorching: anger +0.007/+0.016, fear +30%, joy −70% |
| active hazard (2.4) | outdoors: fear +0.015, sadness +0.01 per tick; indoors at home with comfort ≥ 65: fear −0.006, sadness −0.004 (relief) |
| symptomatic illness (2.4) | severity 1..3 × (treated ? 0.5 : 1): sadness +(resting/sleeping 0.006 : 0.012), joy −0.012, fear +0.005, anger +0.004 per tick; clinic treatment nudges patient joy +2/fear −2/sadness −2, doctor joy +2/sadness −1 |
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
    awake close friend's place (dynamic `close_friend`; fallback to favorite
    leisure place or home in the 90 min before bed).
  - **Joy ≥ 65** → planned socializing continues up to social 98 (+2 threshold,
    socialite 96+2), adds +0.015 social/tick while socializing-like and slows
    awake energy decay by 0.008/tick.
  - **Symptomatic illness (2.4)** → behavior-tree clinic/rest branches (below)
    take priority over work/school; symptoms also add the appraisal above and
    reduce energy/hygiene in needs.
  - **Favorites / friends / weather / trait** drive social/leisure place
    weights, dinner/generic-lunch venue choice, favorite-meal satisfaction, and
    friend place joining; see the preferences table above.
- **Animals (loop)**:
  - **Fear** widens effective flee radius
    `baseFleeRadius × (1 + fear/150)`, lengthens flee duration
    (`35 + round(fear×0.2)` ticks) and flee speed
    (`runSpeed × (1 + fear/300)`); fleeing/being chased adds fear; high fear
    (≥ 60) without a threat makes prey retreat toward preferred cover; fear
    also adds cover/home bias to destination scoring. Chickens are treated as
    flee-capable with base radius 3.
  - **Joy ≥ 60** lowers animal rest chance (−10 in `animalRestChance`) and
    boosts favorite-biome/buddy destination scoring (joy ≥ 50 emotional bonus;
    it no longer stretches decision intervals — bouts come from the heritable
    strategy budget); **sadness ≥ 60** raises rest chance (+18) and strengthens
    buddy attraction; **anger ≥ 60** raises predator hunt willingness (hash
    gate 65% instead of 30%), speeds up chasing (+10%) and shortens hunt
    cooldown after a catch (×0.6), and biases prey selection toward the
    favorite prey (factor 0.42); crowding raises anger/disgust which penalizes
    crowded destinations; **disgust ≥ 50** penalizes crowded candidates and
    boosts cover; **fear ≥ 60** on an active cycle lowers rest chance (−5).
  - On a successful catch the predator gets joy +12, anger −8, fear −5.
  - Bad weather disliked by the animal raises rest chance and biases candidate
    scoring toward cover (deep forest/forest/orchard/wetland/door/yard,
    pasture edge for grazers).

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
7. **Illness clinic visit (2.4)**: `needsClinicVisit` — active symptomatic
   illness (`day >= symptomDay && day <= endDay`), untreated, a living doctor
   exists (`hasLivingDoctor`, doctor health > 15), and either already
   resting/sleeping at the clinic or clinic open (08:00–18:00 daily) with
   `severity >= 2 || day > symptomDay`; travels to `clinic` with goal `rest`
   / activity `resting`.
8. **Illness rest (2.4)**: any active symptomatic illness otherwise rests at
   home (`rest`/`resting`, 40-tick busy). Both illness branches run before
   work/school (and after urgent needs/fear) so sick residents skip shifts;
   clinic/rest also cover treated residents until recovery.
9. **Harsh-environment shelter (2.4)**: `isHarshEnvironment(weather, hazard,
   temperatureBand)` — rain/storm, **or** an active hazard, **or**
   `freezing`/`scorching` temperature — and the current schedule is not an
   indoor activity (see `scheduleIsIndoor`: sleep, morning wash, breakfast/
   lunch/dinner windows, shift/school at a building are indoor; outdoor work
   and leisure/social/commute/errands are not). Picks an indoor social venue:
   children go home, students go to the library, adults/retirees/workers go to
   the nearest of tavern/library (preferring a favorite social venue if it is
   within 14 tiles of the nearest). Stays `sheltering` indoors until the
   environment clears; emits a `shelter` event on arrival (resident cooldown
   40, global cooldown 40) with optional `hazard` (hazard kind) when active.
   `sheltering` at the tavern/library counts as socializing for social need
   gain and social encounter events, so rainy/hazard stretches become indoor
   social time instead of isolated idling.
10. **Morning wash**: `wake..wake+50min`, hygiene < 86, not yet washed today;
    wash at home (+62 hygiene, 12 ticks, marks hygiene done for the day). Runs
    before breakfast/work and is treated as indoor by the weather check.
11. **Breakfast**: in `wake..wake+40`, hunger < 86, not yet eaten breakfast
    today; sticky once goal `breakfast`. Home, +48 hunger (+22 thirst), 12 ticks.
12. **Work / school** (when shift/school active): inner selector:
    - **Lunch break**: within shift/school lunch window, hunger < 86, not yet
      lunch today; sticky goal `lunch`. Workers have a 40% chance per day
      (`hashRoll < 0.4`) to walk to the nearest of tavern/bakery/home if it is
      within 8 tiles of the workplace; otherwise (and for students) packed lunch
      at the workplace/school (+42 hunger, +22 thirst, 12 ticks) consumes one
      household pantry unit (or relief if empty). A chosen tavern/bakery venue
      that is full (no free seat/counter) falls back to packed lunch at the
      workplace.
    - **Work / school**: travel to workplace (or school). On arrival:
      `working`/`work` for workers, `studying`/`school` for students/children,
      `indoor = building`. Emits a `work` event on arrival transitions
      (resident/global cooldown 8 ticks). A shift is active from
      `start - commuteLead` until `end`, where
      `commuteLead = tileDistanceToWorkplace * 0.8 + 8` game minutes, or while
      committed to goal `work`/`school`/`lunch`. Workplaces at outdoor POIs
      (`farm-field`, `riverbank`) are not indoor, so rain/hazards/extreme
      temperatures send farmers/fishers to shelter.
13. **Lunch (generic)**: 12:00–13:00, hunger < 86, no active shift/school and
    not yet lunch today; venue via `chooseGenericLunchVenue`
    (favoriteMealVenue tavern: 50% tavern; bakery: 35% bakery; otherwise 15%
    tavern / home; children always home); sticky goal `lunch`. A chosen
    tavern/bakery falls back home when its seats/counters are full.
14. **Dinner**: in dinner window, hunger < 88, not yet dinner today, sticky
    goal `dinner`. Venue via `chooseDinnerVenue`: role `tavernDinnerChance`
    adjusted by favoriteMealVenue (tavern +0.35 capped 0.85; home ×0.35;
    bakery ×0.5 and 22% bakery dinner for non-children), otherwise home. A
    chosen tavern/bakery falls back home when its seats/counters are full.
    +48/+55/+38 hunger (+22 thirst; tavern +5 social; favorite venue +4
    social and +6 joy). Venue meals consume pantry units or buy tavern
    meal/bakery bread when stocked and affordable, else fall back to relief
    (paid meals add +2 joy/−1 sadness; see Economy).
15. **Errands/shopping**: deterministic daily roll in the errand window
    (`shouldShop` chance 0.85/day, 0.9 for diligent; once per resident/day;
    workers from max(10:00, shift end+5), students from max(10:00, school
    end+10), off-day workers 10:30, retirees 10:00, ending 17:45; children
    never). Skipped when anger ≥ 65. If household food units <
    householdSize×3.5 picks `shop`/`market` by hash; otherwise hashes among
    `shop`/`market`/`bakery`/`tailor`. On arrival `shopping` 20 ticks at the
    door and `conductShopping` buys a grocery basket/luxury item (see Economy).
16. **Sadness comfort** (sadness ≥ 60): visit an awake close friend's current
    place if available, otherwise favoriteLeisurePlace (or home in the 90 min
    before bed); `leisure`/`leisure`.
17. **Social (planned)**: inside a free-time social window, social need below
    saturation (92, socialite 96, +2 if joy ≥ 65, max 98), not bad weather,
    anger < 65, fear < 65. Social place chosen by weighted roll over
    category candidates + favoriteSocialPlace + awake dynamic friends' places,
    weighted by `residentPlaceWeight` (favorites ×2.6, friends +1.4 each,
    rival places ×0.45, memory place bias ×0.4..1.6, trait, weather,
    emotions). On arrival `socializing`/`socialize`.
18. **Daytime rest**: outside sleep window, before bed−60 min, energy < 35,
    at least 400 ticks since last rest: go home, `resting` 40 ticks (+10 energy
    via +0.25/tick).
19. **Leisure**: place chosen by weighted roll over category candidates +
    favoriteLeisurePlace + awake dynamic friends' places, weighted by
    `residentPlaceWeight` (rival penalty and memory place bias included);
    angry (≥ 65) residents restrict candidates to home/library/pond; in the
    last 2h before bed home weight ×3 and others ×0.3; travel then
    `leisure`/`leisure`.
20. **Wander** fallback: cycles plaza/pond/orchard/home (2h blocks).

Every action goes through `travelToPlace`/`goToPlace`: while traveling the
state is `commuting` with the goal/place set; on arrival the state switches to
the activity and `indoor = (place.kind === "building")`. Travel speed is
`RESIDENT_STEP`/`RESIDENT_RUN_STEP` × age factor (`residentTravelGait`; 0.95/1.75
legacy, 0.095/0.175 realtime); movement steps to tile centers via A* path
(`advanceAlongPath`).

**Social encounters & company**: while a resident is `socializing` (or
`sheltering` at an indoor social venue — tavern/library), if another resident
is within `SOCIAL_COMPANY_RADIUS = 3` tiles (spatial query), the resident has
not emitted a social event in the last 400 ticks and global cooldown 25 ticks +
event budget allow, a `town-event` kind `social` is emitted with both names and
`friends: boolean` (whether either resident is a dynamic friend of the other),
and `TownStats.socialEncounters` increments. The deterministic encounter
outcome quality (based on both directed edges, social skills, mood, trait/
sociability compatibility, partner memory bias and hash jitter) selects a
branch (see Memory/relationships/skills below): **positive** → both gain +5
social (+3 extra if friends, plus up to +2 social-skill bonus) and joy +2/+4
(friends); **help** → one-sided care/social support with +6 social +1 extra,
joy/anger relief; **tense** → +2 social, joy −1/sadness +1; **conflict** → +1
social, anger +8/joy −4/sadness +3. Outcomes update both directed
relationship edges, record `social`/`help`/`conflict` memories on both sides,
practice the `social` skill once per encounter, and may emit a bounded
`relationship` event on notable transitions. Company also adds +0.06/tick
social (+0.03 more with a dynamic friend) while socializing-like when at least
one other awake non-commuting resident shares the same place (computed once
per tick from `ResidentState.placeId` occupancy); awake non-working/non-studying
residents sharing an indoor place get +0.02/tick co-location (slows decay).
The base socializing gain itself does not require company. A co-located rival
adds anger +0.025/joy −0.012/fear +0.006 per tick instead of the friend bonus.

**Meals**: `eatAtPlace` calls `consumeMeal` (household pantry / tavern or
bakery purchase / relief), patches hunger/thirst, sets
`busyUntilTick = tick+12` (`eating`), increments `TownStats.meals`, and emits
a `meal` event (global cooldown 18, budget). A paid meal adds +2 joy/−1
sadness. While busy (`busyUntilTick > tick`) the resident does not run the BT;
after busy ends the tree re-evaluates (sticky meal goals guarantee the resident
completes the trip even if the window closes mid-walk).

**Visitor interactions**: visitor `say` chat is broadcast-only and is never
processed by residents. Visitor `talk`/`gift`/quest turn-in commands apply
one-off resident `social`/`help` memories, small emotion nudges and
resident→visitor bond updates outside the behavior tree (see Visitor
interaction below). Resident needs and `ResidentRelationships` edges are
unchanged by visitor interactions; `ResidentVisitorBonds` is a separate
lazy-created resident component (directed resident→visitor, ≤8 edges).

### `ResidentGenome` (replicated, persisted; heritable 5-locus temperament genome)

Residents carry a diploid 5-locus temperament genome:
`loci: Record<"fearfulness"|"sociability"|"diligence"|"curiosity"|"metabolism",
[number, number]>` (alleles integer 0..1000, phenotype = mean/1000 in 0..1),
plus metadata `{ generation, lineageId, parentIds: [number|null, number|null],
birthTick }`. Founder genomes are deterministic from
`seed/index/resident id` (`founderResidentGenome`, generation 0, lineage
`resident-L<index+1>`, `parentIds: [null, null]`, `birthTick: 0`); human
births now implement Mendelian inheritance with per-allele mutation
(`inheritResidentGenome`, `TOWN_MUTATION_RATE`, bounded delta 90) — child
generation = `max(mother.generation, fatherGenome.generation) + 1`, lineage id
inherited from the mother, `parentIds = [motherEid, fatherEntityId]` (entity
ids), `birthTick = tick`; child lifespans/traits/preferences/emotions derive
from the inherited genome (see Human lifecycle below). Gene effects are
deliberately measurable through existing systems:

| Resident locus | Behavioral/physiological influence |
|---|---|
| `fearfulness` | raises `emotionalSensitivity` (`0.65 + 0.55*fearfulness + 0.15*hash` clamped 0.65..1.35), raises emotion-baseline fear and lowers joy, biases favorite weather toward clear/overcast, and increases fear reactivity appraisal (`updateEmotions` baseline fear `+(fearfulness-0.5)*10`, cautious weather wariness) |
| `sociability` | weights `trait` selection toward `socialite`/away from `homebody`, biases favorite social venue toward tavern/plaza/market, increases desired friend count (`2..4`) and same-household friend probability, lowers home favorite weight |
| `diligence` | weights `trait` selection toward `diligent` (higher errand chance 0.9 vs 0.85 and library/home weights), raises library weight |
| `curiosity` | weights `trait` selection toward `outdoorsy`, biases favorite leisure toward outdoor/new POIs (`great-woods`, `old-oak`, `marsh`, `wildflower-meadow`, `hilltop`, `pond`, `orchard`, etc.) and outdoor place weights |
| `metabolism` | scales awake/sleeping hunger, thirst and energy decay rates by `0.9 + 0.2*metabolism` in `updateNeeds` (slight: 0.9x..1.1x) |

Founder traits/preferences remain deterministic: `buildResidentPreferences(seed,
index, info, roster, genome)` uses the genome for weighted trait/venue/friend/
weather choices; `residentPhenotype(genome,locus)`/`expressResidentGenome`
expose 0..1 phenotypes. Newborns use the same preference builder with their
inherited genome, then add living parents/siblings as friends. The AI
observation includes a compact `temperament` object (same five expressed 0..1
loci). The `generation`/`lineageId`/`parentIds`/`birthTick` metadata is now
shared with human births and drives client pedigree/lifecycle views.

### Human lifecycle (`human-lifecycle.ts`, `human-system.ts`)

Deterministic, fixed-tick, plain-JSON lifecycle for residents; exhaustive
helpers/formulas/tests live in the companion
[docs/town-human-lifecycle.md](town-human-lifecycle.md). New persisted
components are `ResidentLifecycle` and `ResidentFamily` (resident) and
`TownDemography` (world singleton); `TownStats` gains `residentBirths`,
`residentDeaths`, `residentOldAgeDeaths`, `marriages`, `residentMaxGeneration`
(2.4 adds `illnessDeaths`; `residentDeaths` now counts old-age + illness deaths
while `residentOldAgeDeaths` stays old-age-only).
Founders keep their ids/names/roles/homes/workplaces/ageGroups/preferences/
schedules; the roster is dynamic after world creation.

**Timescale & tuning (defaults)**: child 0–3d, teen 3–9d, adult 9d–elder,
elder at 75% of individual lifespan (`HUMAN_ELDER_FRACTION`), old-age death at
individual lifespan (~42–80 days at default base 60, depending on heritable
metabolism and deterministic ±6% variation). Env / `createTownGame({ human })`
overrides: `TOWN_HUMAN_LIFESPAN_DAYS=60` (10..200),
`TOWN_GESTATION_DAYS=4` (1..30), `TOWN_HUMAN_CHILD_DAYS=3` (1..30),
`TOWN_HUMAN_TEEN_DAYS=6` (1..30), `TOWN_HUMAN_COURTSHIP_DAYS=2` (0..30). Fixed
constants (`content.ts`): `HUMAN_HOUSEHOLD_MAX_SIZE=8` (tier-3 capacity and
legacy fallback; effective home capacity is tier 1/2/3 = 4/6/8 via
`homeCapacity`, so a fresh town's 18 tier-1 homes hold 72 residents until
upgraded; births/merges defer when full), `HUMAN_TWINS_CHANCE=0.04`,
`HUMAN_ELDER_FRACTION=0.75`, `HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS=8`,
`HUMAN_LIFECYCLE_MINUTE=360` (06:00 game time), `HUMAN_BIRTH_COOLDOWN_DAYS=2`,
`HUMAN_CONCEPTION_BASE_CHANCE=0.28`. Soft population target = initial resident
count; hard cap = `max(20, initial, round(initial * 1.35))` (68 for default
50). Daily processing runs once when
`clock.day > TownDemography.lastLifecycleDay && minuteOfDay >= 360` (fresh
`TownDemography`: `nextResidentNumber = residentCount + 1`, `lastLifecycleDay =
1`; first daily pass is day 2 06:00), then sets `lastLifecycleDay = clock.day`.
Due births are checked every tick.

**Founder initialization** (`planResidents` → `founderResidentLifecycle` /
`founderResidentFamily`):

- **Sex**: `hash32(seed, index, hashString(id), 0x5e6) % 2` (even female, odd
  male; default 50 → 24 female / 26 male).
- **Lifespan**: `lifespanDays * (1.25 - 0.5*metabolism) * (0.94 + 0.12*u)` where
  `u` is a deterministic seed/id hash in `[0,1)` and `metabolism` is the
  `ResidentGenome` phenotype 0..1 (low metabolism lives longer).
- **Age by role ageGroup**: child `childDays * (0.12 + 0.58*u)` (default
  ~0.36–2.1d); teen `childDays+0.2 .. childDays+teenDays-0.25` (~3.2–8.75d);
  adult `childDays+teenDays+0.25 .. min(elderDays-1, adultAge+10)` (~9.25–19d);
  elder `elderDays+0.25 .. lifespanDays-8` with at least
  `HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS` remaining.
- **Family**: all founders start single (`spouseId=null`, `marriageTick=null`,
  `widowed=false`, no courtship), generation 0, no kin (`parentIds=[]`,
  `childrenIds=[]`), `homeId` synced with `ResidentInfo.homeId`; founder
  genomes/lineages unchanged.

**Daily pass order (06:00)**: (1) age every living resident by `TOWN_TICKS_PER_DAY` ticks (2400 default) and
recompute `lifeStage`, queueing old-age deaths; (2) process old-age deaths;
(3) stage transitions; (4) courtship progression/marriage and new courtships;
(5) job succession; (6) conception for married adult couples; (7) every tick:
due births / deferred-pregnancy retry.

- **Aging & stage transitions**: `residentLifeStageForAge` = child below
  `childDays`, teen below `childDays + teenDays`, elder at
  `max(childDays + teenDays, round(lifespanTicks * 0.75))` or later, else
  adult. child→teen: role `student`, `ageGroup="teen"`,
  `workplaceId="school"`. teen→adult: `ageGroup="adult"` + worker role via job
  succession. adult→elder: role `retiree`, `ageGroup="elder"`,
  `workplaceId=null`, active courtship cleared, worker vacancy recorded. Each
  transition emits bounded `resident-aged` (cooldown 40). Human death causes
  are old age (06:00 lifecycle pass) and severe untreated illness (07:00 health
  pass via `handleResidentIllnessDeath`, 2.4); both reuse the same grief/estate/
  widow/home-inheritance/job-succession hooks.
- **Courtship & marriage**: eligible = living `adult`, `spouseId === null`,
  no current courtship partner (widowed adults may remarry), opposite sex, not
  close kin (`areCloseKin`: self/parent/child/sibling sharing a parent), not
  already in a valid courtship. Deterministic daily matching (no spatial
  requirement; favorites are affinity signals) scores pairs
  `hash(seed,day,idA,idB)*1.5 + 2.5*(A friends B) + 2.5*(B friends A) +
  0.35*(same household) + 0.4*(same trait) + 0.3*(same favorite social place) -
  ageGapDays/30 - 0.5*|sociabilityA - sociabilityB|`, sorted score desc/tie
  pair key, greedy disjoint selection up to
  `max(1, round(singleAdults * 0.12))` new pairs/day. Reciprocal
  `courtshipPartnerId`/`courtshipStartTick` are set; a valid courtship
  progresses after `courtshipDays * TOWN_TICKS_PER_DAY` ticks (default 2d → earliest marriage
  day 4 06:00); invalid courtships (death, stage change, kin, marriage) clear
  both sides. Marriage requires both still single/adult/opposite sex/not kin and
  chooses a shared home: same home → no move; otherwise keep the partner home
  that fits the mover plus their living co-resident spouse/minor children
  (≤ `homeCapacity(world, homeId)` = tier 4/6/8, preferring a home with minor
  children then lower occupancy), else scan `home-01..home-18` for a home
  fitting both groups; if none fits (or the tier-1 homes are full) the marriage
  is deferred (courtship remains) until upgrades/deaths free room. On
  marriage: reciprocal `spouseId`, `marriageTick`, `widowed=false`, courtship
  cleared, `ResidentInfo.homeId`/`household` and `ResidentFamily.homeId`
  synced, spouse added to both static `friends` lists, spouse relationship
  bonds raised + wedding memories/emotion nudges (via society hooks),
  `TownStats.marriages++`, bounded `marriage` event (cooldown 10).
- **Conception & pregnancy**: daily check for each living married female adult:
  no active pregnancy, `tick >= reproductionCooldownUntilTick`, husband living
  male adult with reciprocal `spouseId`, same home, home room > 0
  (`homeRoom = max(0, homeCapacity - occupancy)`), living population below hard
  cap. Daily chance:
  ```text
  chance = clamp(0.28
    * populationFactor            // 1 below target; above target linear (live-target)/(cap-target), clamped 0.05..1; conception skipped at/above cap
    * (0.45 + 0.55 * nutrition)   // (hunger + thirst) / 200
    * (0.45 + 0.55 * mood)        // (joy + (100-sadness) + 0.5*(100-fear)) / 250
    * (0.8 + 0.4 * temperament)   // avg sociability+diligence+(1-metabolism) of both parents
    * ageFactor, 0, 0.85)         // 0.55 if mother age >= 70% of elder threshold, else 1
  ```
  Roll `hash32(seed, day, motherEid, fatherEid, 0xc0ce) / 2^32 < chance`.
  Pregnancy stores `dueTick = tick + gestationDays*TOWN_TICKS_PER_DAY`, `conceivedTick`,
  `fatherId`, `fatherEntityId`, `fatherName`, deep-cloned `fatherGenome`
  (`cloneResidentGenome`, survives father death/restore) and `litterSize` (1,
  or 2 on `HUMAN_TWINS_CHANCE=4%`). Mother cooldown = `dueTick + 2*TOWN_TICKS_PER_DAY`;
  normal needs/schedule continue (no special pregnancy schedule).
- **Birth**: checked every tick; a living female with `pregnancy !== null &&
  tick >= dueTick` gives birth if home room ≥ litter size (`homeCapacity -
  occupancy`) and population cap allows, otherwise the pregnancy is deferred
  (`dueTick = tick + townTicks(600)`, 6 game hours; 600 at the default 2400/day); twins are born together in one
  litter. Home interior state (tier/furniture/cleanliness/condition/comfort) is
  preserved across births, death/inheritance and move-ins. Each child gets: an id from
  persisted `TownDemography.nextResidentNumber` (`rNN`, zero-padded ≥2 digits,
  skipping existing ids); a name preferring the father's surname (from saved
  `fatherName`, else mother's) + deterministic `FIRST_NAMES` given name,
  retried until unique among living residents (deterministic suffix fallback);
  genome via `inheritResidentGenome` (Mendelian one allele/locus from each
  parent + per-allele mutation using `TOWN_MUTATION_RATE`, bounded
  `MUTATION_MAX_DELTA=90`, maternal lineage, generation
  `max(parents)+1`, `parentIds=[motherEid, fatherEntityId]`); deterministic
  ~50/50 sex; `ResidentLifecycle` (`ageTicks=0`, lifeStage child, lifespan from
  child genome); `ResidentFamily` (`parentIds=[motherId, fatherId]`, mother's
  home, single); `ResidentInfo` role `child`, ageGroup `child`,
  `workplaceId=null`, parents' home/household; preferences from
  `buildResidentPreferences(seed, number, info, roster, genome)` plus living
  parents/siblings added as friends both ways; fresh `ResidentSkills` (empty —
  no inherited skills), empty `ResidentMemory`, and initial
  `ResidentRelationships` (parents/siblings/housemates; society birth hook);
  spawned sleeping at the home door like founders. Newborns start with wallet
  `0`; each parent transfers a conserved birth gift `min(2, parent.wallet)`
  (`handleResidentBirthEconomy`, called right after the birth hook). Stats
  `residentBirths++`, `residents` synced, `residentMaxGeneration` updated;
  bounded `resident-born` event (cooldown 5; twins share a tick so cooldown may
  emit one event with `twins: true`). Mother's pregnancy clears and cooldown is
  at least `tick + 2*TOWN_TICKS_PER_DAY`.
- **Old-age death**: during daily aging, `ageTicks >= lifespanTicks` queues
  death. Before family links clear, the society grief hook records death
  memories/emotions/edge cleanup, then `handleResidentEstate` distributes the
  wallet (living spouse → living children split equally with remainder to
  lowest id → treasury; conserved, deceased wallet zeroed). Surviving spouse
  keeps the home, becomes
  `spouseId=null`, `widowed=true`, courtship cleared. Deceased removed from
  living parents' `childrenIds` (children keep historical `parentIds`). If no
  surviving spouse, the oldest living adult child not already in the home may
  move into it with their co-resident spouse/minor children if
  `occupancy + group size <= homeCapacity(world, oldHome)` (tier 4/6/8);
  otherwise nothing moves and an empty home stays available to later marriage
  placement. A
  worker role vacancy is recorded with the deceased's `childrenIds` for family
  job succession. Entity destroyed; `residents--`, `residentDeaths++`,
  `residentOldAgeDeaths++`; bounded `resident-died` event (cooldown 10,
  `cause: "old_age"`). **Illness death (2.4)** (`handleResidentIllnessDeath`)
  runs the same society grief hook, `handleResidentEstate`, widowed spouse
  update, living-parent `childrenIds` cleanup, home inheritance by the oldest
  adult child when space allows, worker vacancy and `runJobSuccession`, then
  destroys the entity and increments `residents--`, `residentDeaths++`,
  `illnessDeaths++` (not `residentOldAgeDeaths`) with bounded `resident-died`
  event `cause: "illness"` (cooldown 10).
- **Job succession**: 17 roles with 14 worker roles (`WORKER_ROLES`, excluding
  `student`/`child`/`retiree`); initial role targets come from
  `initialResidentRoleCounts(residentCount)` / `ROLE_TEMPLATE` (for 50: 33
  worker slots incl. 8 farmer, 4 guard, 2 teacher, 1 doctor, 1 tailor, 1
  stablehand). Daily after stage transitions: (a) named vacancies — an adult
  child of the former holder inherits if their current worker role has >1
  holder, candidates ranked role skill desc, age desc, resident id; (b) new adults —
  underfilled parental role first, else largest underfilled worker-role
  deficit preferring higher target-role skill, else parent role or
  deterministic role hash; (c) essential coverage — if a target role has 0
  living holders, reassign a worker from a role with >1 holder (ranked surplus
  desc, target-role skill desc, donor role size desc, resident id); (d)
  rebalance — fill underfilled target roles from above-target surplus roles
  (>1 holder) with donor preference for higher target-role skill. `assignRole`
  updates role/workplace/ageGroup and applies a small aptitude floor
  `min(45, round(learning*0.3) + 8)` to the new primary skill (never lowers
  it). Default 50-resident labs keep all 14 worker roles staffed
  (`missingWorkerRoles=[]` over 5/30/60 days).
- **Stages & existing behavior**: child (`child`, school 09:00–12:00) and
  teen (`student`, school 08:30–14:30) never run a work branch; adults use
  their worker shift or retiree schedule; elders are `retiree` (no workplace).
  Symptomatic illness (2.4) overrides work/school with clinic/rest branches
  (see Behavior tree and Health below).
  Newborns are normal resident entities for needs, behavior tree, spatial
  queries, social encounters, replication, AI observations and snapshots.
  Visitor interaction: quest givers are living residents at offer generation;
  if a giver dies while a quest is active, turn-in returns `giver_unavailable`
  (abandon still works). `ResidentVisitorBonds` is separate from lifecycle/
  family/relationship edges and does not affect inheritance or succession.

### Long-term memory, dynamic relationships & skills (`memory.ts`, `relationships.ts`, `skills.ts`, `social-system.ts`)

Deterministic, code-first, fully replicated/persisted per-resident state added
in 1.7; exhaustive formulas/tests live in the companion
[docs/town-memory-relationships.md](town-memory-relationships.md). Founders get
empty `ResidentMemory`, deterministic `ResidentSkills` and initial
`ResidentRelationships` edges from `planResidents`/`spawnResident`; newborns
get empty skills/memory and parent/sibling/housemate edges. Existing
`ResidentPreferences.friends` remains unchanged for compatibility; runtime
behavior uses dynamic relationship classifications with static friends as
initial ties/fallback when relationship data is absent.

#### `ResidentMemory` (replicated, persisted)

`{ memories: MemoryRecord[], lastDecayDay }`, at most
`MEMORY_MAX_ENTRIES=24` records:
`{ tick, kind, importance: 1..100, valence: -100..100, placeId?: string (≤40
chars), residentIds?: string[] (sorted unique, each ≤32 chars), summary?: string
(≤80 chars) }`. `kind` is one of 17 `MEMORY_KINDS`: `social`, `conflict`,
`help`, `work`, `study`, `meal`, `leisure`, `shelter`, `wedding`, `birth`,
`death`, `milestone`, plus 2.4 `illness`, `recovery`, `clinic`, `hazard`,
`incident`. Only major events store `summary`; routine memories are compact and
derive one-line summaries at read time (`memorySummaryLine`). Records may
reference dead resident ids safely.

- **Recording** (`recordResidentMemory`): normalizes ranges/optional fields;
  missing component or dead entity is a no-op. **Consolidation**: routine kinds
  (`social`, `conflict`, `help`, `work`, `study`, `meal`, `leisure`, `shelter`)
  merge with an existing entry of the same kind, same `placeId` (incl. both
  absent), same `residentIds` set within `MEMORY_CONSOLIDATION_TICKS = 2 days`
  (and existing memory age ≤2 days): tick = newest, importance =
  `min(100, max(old, new) + 2)`, valence = `round(old*0.4 + new*0.6)`, optional
  fields kept/replaced. Major kinds (`wedding`/`birth`/`death`/`milestone`)
  and the 2.4 episodic kinds (`illness`/`recovery`/`clinic`/`hazard`/
  `incident`) never consolidate. **Capacity**: over 24 entries, keep the top 24 by
  retention score `importance * (0.55 + 0.45 * (1 - min(1, ageTicks/(45d))))`
  (ties newer tick), counting evictions as forgotten. Every accepted record
  increments `memoriesRecorded`; evictions increment `memoriesForgotten`.
- **Daily forgetting** (`decayMemoryComponent` when `lastDecayDay < day`):
  `daysPassed = day - lastDecayDay`; for entries with age > 2 days importance
  −= `daysPassed`, valence moves toward 0 by `daysPassed`; drop when importance
  ≤ 0 or (`ageDays >= 45` and importance ≤ 10); enforce capacity again; set
  `lastDecayDay = day`.
- **Retrieval & bias**: helpers `recentMemories`, `importantMemories`,
  `topMemoriesForRecall` (score `importance*0.7 + recency*30`, recency linear
  over `MEMORY_RECALL_BIAS_DAYS=30` days), `positiveMemories`,
  `negativeMemories`, `memoriesAboutPlace`, `memoriesAboutResident`,
  `memoryPlaceBias`/`memoryPlaceBiasMap`, `memoryPersonBias`,
  `memoryEmotionDelta`, `memorySummaryLine`. Place bias = weighted valence
  sum `(importance/100) * (0.35 + 0.65 * recency)` scaled `×1.6`, clamped
  `[-1,1]`; brain place weighting multiplies candidate weight by
  `clamp(1 + bias*0.5, 0.4, 1.6)`. Person bias similarly weighted per resident
  and used at `×0.25` in social encounter quality.
- **Daily recall tint**: top 3 recall memories weighted by importance/recency
  produce a small bounded emotion nudge: weighted valence ≥ 0.25 → joy +1..2;
  ≤ −0.25 → sadness +1..2; conflict memory age ≤ 2d → anger +1; death memory
  age ≤ 2d → sadness +1 (≤2 per axis).
- **Recorded sources**: social encounters → `social`/`conflict`/`help`;
  work/school arrival → `work`/`study` (valence from role/learning skill,
  `diligent` trait, mood); meals → `meal` only for dinner or favorite venue
  (importance 15/26); favorite social/leisure arrivals → `social`/`leisure`
  (importance 24/14, valence 22/12; favorite only); weather shelter →
  `shelter` (storm 26/−8, other 19/−3); marriage hook → `wedding` for couple
  (70/70) and friends/family guests (45/55); birth hook → `birth` for parents
  (65/65–70) and siblings (42/50); death hook → `death` for qualifying
  survivors (importance 40..95, valence −25..−90 by closeness); offline resume
  → one `milestone` per resident per offline advance (importance 12, valence
  0, `"resumed after N days away"`). Visitor interaction (2.3): successful
  `talk` → `social`, `gift`/quest `turnin` → `help` memories with the visitor
  key in `summary` (residentIds schema unchanged; consolidation/caps apply).
  2.4 sources: hazard onset → one bounded `hazard` memory per existing resident
  (importance `20 + 6*severity`, valence `-12 - 6*severity`, home placeId);
  illness symptom onset → `illness` memory (on onset day if same-day or on
  delayed `symptomDay` at the daily pass); recovery → `recovery` memory;
  clinic treatment → patient `clinic` memory (with doctor id) and doctor
  `clinic` memory; security incidents → `incident` memories for victims,
  dispute participants, and responding/preventing guards. No `memory` event is
  emitted (major memories piggyback on existing events).

#### `ResidentRelationships` (replicated, persisted)

`{ edges: RelationshipEdge[], lastDecayDay }`, at most
`RELATIONSHIP_MAX_EDGES=24` directed edges
`{ id, familiarity, trust, affection, conflict, lastContactDay }` (scores
integers 0..100; `id` = other resident's stable id, never self). Reciprocal
interactions update both residents' edges. Classification precedence:
`rival` (`conflict >= 35`) → `close_friend` (`affection >= 70`, `trust >= 55`,
`conflict < 25`) → `friend` (`affection >= 55`, `trust >= 40`,
`conflict < 35`) → `acquaintance` (`familiarity >= 15`) → `stranger`.

- **Initial edges** (`buildInitialRelationships`/`buildNewbornRelationships`,
  deterministic, sorted by id, trimmed to 24 by retention score):
  static `ResidentPreferences.friends` 48/48/60/0 (friend); spouse 70/65/75/0
  (close friend); parent/child family 60/55/65/0 (close friend); same household
  32/30/32/0 (acquaintance); same workplace (worker roles, up to 4 sorted
  colleagues) 24/24/18/0 (acquaintance); newborn → living parent 55/55/70/0
  (close friend), sibling 40/40/50/0 (friend), other housemate 25/25/28/0
  (acquaintance).
- **Runtime updates** (`applyRelationshipDelta`/`updateResidentRelationship`):
  additive deltas clamped 0..100, set `lastContactDay = day`, create missing
  edge (counts `relationshipEdgesFormed`), trim over capacity by retention
  score `familiarity*0.3 + trust*0.35 + affection*0.35 - conflict*0.25`
  (evictions count `relationshipEdgesPruned`), increment `friendshipsFormed`
  when classification crosses from non-friend to `friend`/`close_friend`.
- **Social encounter quality** (`evaluateSocialEncounter`, deterministic hash
  jitter ±0.12):
  ```text
  edgeBias(edge) = ((affection-35)/65)*0.25 + ((trust-30)/70)*0.15
                   - (conflict/100)*0.9 + ((familiarity-40)/60)*0.05
  mood(emotions) = (joy*0.7 - anger*0.85 - sadness*0.5 - fear*0.25 - disgust*0.35)/100
  quality = clamp(0.14 + avg(edgeBias A→B, edgeBias B→A)
    + ((socialA + socialB)/200)*0.35 + (avg(moodA, moodB))*0.25
    + (same trait ? +0.05 : 0) - |sociabilityA - sociabilityB|*0.06
    + avg(memoryPersonBiasA(B), memoryPersonBiasB(A))*0.25 + jitter, -1, 1)
  ```

  | Branch | Condition | Deltas (both sides) | Memory / emotion / social effect |
  |---|---|---|---|
  | conflict | `quality <= -0.22` | familiarity +4, trust `-(8+6*severity)`, affection `-(10+10*severity)`, conflict `+(12+10*severity)`, `severity=clamp(-quality,0,1)` | `conflict` memory valence `round(quality*70)` clamp −80..−20, importance 40..70; anger +8, joy −4, sadness +3; social +1; `stats.conflicts++` |
  | help | not conflict, `quality >= 0.42`, other in distress (`sadness>=40` or `fear>=50` or `anger>=45` or `disgust>=45`), helper `care>=40` or `social>=50` | familiarity +8, trust +9, affection +7, conflict −6 | `help` memory valence 30..60, importance 34; helper joy +4/anger −2, other joy +6/sadness −4/fear −2; social boost +1 over the base positive boost |
  | tense | not conflict/help, `quality <= 0.02` | familiarity +3, trust −2, affection −3, conflict +4 | `social` memory valence ≤0, importance 18; social +2, joy −1, sadness +1 |
  | positive | otherwise | familiarity +7, trust `3+round(quality*4)`, affection `4+round(quality*5)`, conflict −2 | `social` memory valence `15+quality*45`, importance 18..40; social `5 + friend?3 + min(2, round((socialA+socialB)/200))`; joy +2 (+4 if dynamic friend) |
  Both participants practice `social` skill (base hundredths
  `max(4, round(8 + max(0, quality)*8))`). The existing `social` event remains
  the per-encounter gate (cooldown 25, resident 400, shared event budget); a
  separate optional `relationship` event (cooldown 80) is emitted only on
  notable friendship/rival/conflict transitions with `change` in
  `friend|close_friend|rival|conflict`.
- **Other relationship updates**: shared meal bond (`recordSharedMealBond`:
  when another resident is already eating/drinking at the same place, both
  edges familiarity +1 and on even days affection +1); daily co-working
  (each workplace group sorted by id; each worker contacts next 2 colleagues:
  familiarity +1 daily, trust +1 every 2nd day and affection +1 every 3rd day
  when conflict ≤ 10, plus conflict −1 fading); marriage hook raises spouse
  bonds to familiarity ≥75/trust ≥70/affection ≥80/conflict ≤5 and nudges the
  couple joy +8/sadness −4/fear −2; birth hook connects newborn with parents/
  siblings/housemates and raises reciprocal parent/sibling edges; death hook
  (before entity destroy; shared by old-age and 2.4 illness deaths) computes closeness
  (spouse 1.0, parent/child 0.85, sibling 0.7, else
  `clamp((aff*0.5 + trust*0.35 + fam*0.15)/100 - conflict/300, 0, 1)`),
  qualifying survivors = family/friend/close_friend/familiarity ≥15 record a
  `death` memory and receive sadness
  `round((5 + closeness*18) * sensitivity * (1 - careMitigation))`, joy loss
  `round(2 + closeness*10)`, small fear for spouse/child; `careMitigation =
  best living doctor's care skill / 100 * 0.25`; edges to the deceased are
  removed (`relationshipEdgesPruned++`); memories referencing dead ids remain
  safe history. 2.4 additions: successful illness recovery strengthens one
  deterministic housemate edge (patient familiarity +1/trust +2/affection +2,
  helper +1/+1/+1); clinic treatment updates patient→doctor familiarity +3/
  trust +4/affection +3; resolved/prevented theft updates victim→responding
  guard +4/+4/+2; disputes update both participants +familiarity 2 and
  `conflict +4` (resolved/prevented) or `+8` (unresolved).
- **Daily decay** (`decayRelationshipsComponent` on day change): conflict −1
  every 2 idle days; familiarity −1 every 2 idle days once idle ≥2; affection
  −1 every 3 days once idle ≥3; trust −1 every 4 days once idle ≥4 (idle =
  `day - lastContactDay`); prune when `conflict===0 && ((idle>=14 && fam<=8 &&
  aff<=15 && trust<=15) || (fam<=1 && aff<=5 && trust<=5))`; dead-edge sweep
  removes edges to non-living ids (counts pruned).
- **Visitor bonds (2.3, separate component)**: `ResidentVisitorBonds` (lazy
  created on first successful `talk`/`gift`/turn-in, ≤8 edges) stores
  resident→visitor `{ visitorKey, familiarity, trust, affection, gifts,
  talkCount, lastTick }`; not part of `ResidentRelationships`, society edge
  counts or daily relationship decay, and decayed offline only (capped 14
  days; see Visitor interaction below).
- **Dynamic friend/rival helpers**: `dynamicFriendIds` ranks friend/close
  edges by `affection*0.5 + trust*0.3 + familiarity*0.2 - conflict*0.6`
  (fallback static prefs when no edges/friend edges exist), `closeFriendIds`,
  `rivalIds`,
  `isDynamicFriendOf`, `isRivalOf`. Brains use dynamic friends for place
  joining/social weighting, close friends only for sadness comfort (fallback
  favorite leisure), rival awake places penalize candidate weight ×0.45, and
  rival presence co-located adds anger/joy/fear appraisal; friend presence
  drives friend-company social/emotion bonuses.

#### `ResidentSkills` (replicated, persisted)

`{ levels: Partial<Record<SkillId, number>>, progress: Partial<Record<SkillId,
number>> }`; 12 `SkillId`s: `farming`, `cooking`, `fishing`, `trade`,
`guarding`, `care`, `teaching`, `crafting`, `clerical`, `husbandry`,
`learning`, `social` (`SKILL_META` has English/Chinese labels). Levels are
integer 0..100; `progress` is integer 0..99 hundredths of a level toward the
next; missing key = 0; only practiced skills are stored (newborn/child
snapshots stay small). `ResidentMotion.skillAcc` transiently accumulates
fractional practice and is reset on restore/offline.

Role primary skill (`ROLE_PRIMARY_SKILL`, also `content.roles[].primarySkill`):

| Role | Primary skill | Role | Primary skill |
|---|---|---|---|
| farmer | farming | carpenter | crafting |
| baker | cooking | smith | crafting |
| fisher | fishing | clerk | clerical |
| shopkeeper | trade | tailor | crafting |
| merchant | trade | stablehand | husbandry |
| tavern_keeper | cooking | student | learning |
| guard | guarding | child | learning |
| doctor | care | retiree | null |
| teacher | teaching | | |

- **Initial values**: founder primary skill
  `22 + hash%12 + round(diligence*6) + (diligent trait ? 2 : 0)` (~22..42);
  founder social `12 + hash%10 + (socialite ? 6 : 0)`; founder learning
  `8 + hash%8 + round(curiosity*4)`. Children/teens start small
  (learning/social ~2..20, children tiny farming exposure); retirees get broad
  social + one deterministic hobby from
  `farming/cooking/crafting/teaching/care/trade`; all workers also start with
  modest social/learning. Newborns start with no skill levels/progress (no
  skill inheritance; learning rate comes from genome/trait/age).
- **Learning formula**: rate multiplier =
  `ageFactor * (diligent trait ? 1.12 : 1) * (0.75 + 0.45*diligence + 0.2*curiosity)`
  with ageFactor child 1.5, teen 1.3, adult 1.0, elder 0.55 (diligence/
  curiosity expressed genome phenotypes, default 0.5 if genome missing).
  Diminishing returns `diminishingFactor(level) = max(0.05, 1 - level/100)`.
  Practice rates (hundredths of a level per active tick, before rate and
  diminishing): work `0.25` on role primary skill while `working` at own
  workplace; study `0.30` on `learning` while `studying` at school, multiplied
  by `1 + 0.35 * (best working teacher's teaching skill / 100)`; social
  encounters `max(4, round(8 + max(0, quality)*8))` hundredths once per
  encounter; 2.4 clinic treatment practices doctor `care` `12 + 8*severity`
  hundredths per treated patient; 2.4 incident response/prevention practices
  guard `guarding` `12 + 6*severity` hundredths; offline `110` hundredths per
  simulated day (workers practice their role primary skill; students and
  children practice `learning`).
  Progress arithmetic: 100 progress units =
  one level, carry into levels, clamp 100, delete zero progress/level-100
  progress; each level-up increments `TownStats.skillLevelUps`.
- **Observable effects**: working adds joy `+0.02*(skill/100)`, anger
  `−0.008*(skill/100)` and for guards fear `−0.006*(skill/100)` per tick;
  studying adds joy `+0.02*(skill/100)`, anger `−0.006*(skill/100)`. Working
  teachers at school boost student learning; living doctors' highest `care`
  skill mitigates death grief sadness by up to 25% (`careMitigation`) and best
  living doctor's `care` drives clinic treatment speed/health restore/progress
  (2.4; `care >= 50` shortens endDay by an extra day); `care` >=40 or `social`
  >=50 enables `help` encounter outcomes; `guarding` drives guard coverage
  prevention and incident resolution-success chance (2.4); job succession
  orders candidates/donors by target-role skill and applies the aptitude floor
  `min(45, round(learning*0.3)+8)` on assignment; work/study memories use
  skill/trait/mood-informed valence.

**Behavior integration**: `societySystem` runs after human lifecycle and before
resident/animal systems so skill/emotion/relationship updates apply in the
same tick; `brains.ts`/`systems.ts` use dynamic friend/rival lists, memory
place bias, close-friend comfort, rival avoidance and skill-driven satisfaction,
and record memories on work/study/meal/shelter/favorite/social hooks. AI
directives run unchanged through `ResidentDirective` (their meals/arrivals
record memories through shared action code).

## Economy — money, crops, production, shops & trade (`economy.ts`, 2.1)

Code-first closed economy: deterministic fixed-tick (no wall-clock time or
`Math.random`; variation from `sim.seed`, day/tick and resident/plot ids), no
new dependencies, all state plain JSON in replicated + persisted components.
Exhaustive formulas/tables/implementation notes live in the companion
[docs/town-economy.md](town-economy.md). New components/fields are
`ResidentEconomy`, `TownEconomy`, `TownCrops` (+ `CropPlot`),
`ResidentMotion.economyWorkAcc` (transient), `ResidentPlan.economy` (founder
wallet seeding) and 15 additive `TownStats` counters (see Components); content
adds `goods`, `crops`, `privateWorkplaces`, `recipes`. 2.3 interaction keeps
`TownEconomy` unchanged and extends the conservation identity with visitor
wallets (`residents + visitors + market.cash + sum(workplace.cash) + treasury
+ externalBalance === initialMoney`; `MoneyAudit.visitors`,
`sumVisitorWallets`, `computeMoneySupplyTown(economy, residentWallets,
visitorWallets = 0)`, exported `writeTownEconomy` and
`marketStockCap`/`workplaceStockCap`; trade/gift/quest flows in Visitor
interaction). 2.4 hazards/health/security keep `TownEconomy`'s shape: clinic
fees move 2 coins from a resident wallet to treasury (conserved), unresolved
theft moves up to 3 coins from a victim wallet to `externalBalance` (town money
supply drops, total `townMoney + externalBalance` conserved), and hazard market
spoilage removes perishable stock units without any coin movement.

### Goods & prices

14 `GoodId`s (`GOOD_DEFS` in `content.ts`); `targetStock` is for the default
50 residents and scales with `populationScale`:

| Good | Label / 中文 | Base price | Target stock @50 | Food |
|---|---|---:|---:|---|
| `grain` | Grain / 谷物 | 2 | 24 | yes |
| `flour` | Flour / 面粉 | 2 | 12 | yes (intermediate) |
| `vegetables` | Vegetables / 蔬菜 | 2 | 24 | yes |
| `eggs` | Eggs / 鸡蛋 | 2 | 16 | yes |
| `milk` | Milk / 牛奶 | 2 | 16 | yes |
| `wool` | Wool / 羊毛 | 2 | 14 | no |
| `fish` | Fish / 鱼 | 2 | 16 | yes |
| `bread` | Bread / 面包 | 2 | 18 | yes |
| `meal` | Cooked Meal / 餐食 | 3 | 16 | yes |
| `ale` | Ale / 麦酒 | 3 | 12 | no |
| `cloth` | Cloth / 布匹 | 3 | 10 | no |
| `clothes` | Clothes / 衣物 | 6 | 5 | no |
| `timber` | Timber / 木材 | 2 | 12 | no |
| `furniture` | Furniture / 家具 | 8 | 3 | no |

- `FOOD_GOODS` household meal priority: `meal, bread, fish, vegetables, eggs,
  milk, grain, flour`; `GROCERY_GOODS` errand list: `bread, vegetables, eggs,
  milk, fish, grain`; `IMPORTABLE_GOODS`: `grain, vegetables, eggs, milk, wool,
  fish, bread, timber`. `flour` is a bakery-only intermediate (not bought by
  households, not restocked by the shop, not imported).
- `prices[good]` is the integer reference/retail price (all 14 keys always
  present; starts at `basePrice`). **Wholesale** = `max(1, prices[good] - 1)`
  (market pays local producers, charges processors for inputs, and prices
  external trade symmetrically). **Retail**: market, bakery, tavern, tailor and
  carpentry sell at `prices[good]`; shop adds `SHOP_MARKUP = 1`.
- **Bounds**: `min = max(1, round(basePrice*0.6))`,
  `max = max(min+1, round(basePrice*1.6))` (base 2 → 1..3, base 3 → 2..5,
  base 6 → 4..10, base 8 → 5..13).
- **Daily adjustment** (`adjustPrices`): total town stock = market stock + all
  workplace stocks; target = `max(2, targetStock * populationScale)` where
  `populationScale = clamp(livingResidents / 50, 0.25, 4)` refreshed at each
  daily settlement. Below `0.55*target` price +1 (clamp max); above
  `0.85*target` price −1 (clamp min); otherwise unchanged (≤ ±1/good/day).

### Accounts, wages & fiscal/lifecycle flows

- **Conservation** (`auditTownMoney`, lab `invalidEconomy`): every coin lives
  in resident wallets, visitor wallets, treasury, market cash, workplace cash
  or the signed external counterparty balance:
  ```text
  residents + visitors + market.cash + sum(workplace.cash) + treasury + externalBalance === initialMoney  (always)
  townMoney = residents + visitors + market.cash + sum(workplace.cash) + treasury
            = initialMoney - externalBalance
  moneySupply = townMoney   (TownStats.moneySupply)
  total       = townMoney + externalBalance
  ```
  `MoneyAudit` exposes `{ residents, visitors, market, workplaces, treasury,
  external, townMoney, total, initialMoney, conserved }`; `auditTownMoney`
  sums visitor wallets with `sumVisitorWallets(world)`, and
  `computeMoneySupplyTown(economy, residentWallets, visitorWallets = 0)` keeps
  pre-2.3 worlds/labs with no visitors unchanged. `TownEconomy` itself is
  unchanged (no visitor fields). `initialMoney` (default 50 residents ≈
  **2,697** coins) is founder wallets (`initialResidentWallet`: child 2–4,
  student 5–8, retiree 22–28, adult worker 12–20 by hash) + market 500 + 8
  initial workplace accounts (70–100 each: `farm-field, stable, riverbank,
  bakery, tavern, shop, tailor, carpentry`) + treasury 800. First-time visitor
  profile creation grants `VISITOR_INITIAL_WALLET = 30` once from
  `externalBalance -= 30` (signed; may go negative; reconnect/restore does not
  re-fund). `TownStats.moneySupply` mirrors `townMoney`; external caravan
  trade, the conserved first-join visitor grant and unresolved theft
  (victim→`externalBalance`, 2.4) are the only town-money-supply changes
  (clinic fees are resident→treasury conserved transfers), and every
  interaction mutation goes through a cloned economy + `writeTownEconomy`.
- **Work accrual** (`createEconomySystem`): each tick an adult (`ageGroup ===
  "adult"`) worker in a `worker` role with `ResidentState.activity ===
  "working"` and `placeId === workplaceId` increments transient
  `ResidentMotion.economyWorkAcc`; every 20 ticks it flushes into persisted
  `ResidentEconomy.workTicksToday` (the daily settlement captures any
  remainder and resets `workTicksToday` to 0).
- **Wages** (daily settlement): for each adult worker with `workTicksToday > 0`
  and a scheduled shift, `attendance = clamp(workTicks / scheduledShiftTicks(role,
  settledDay), 0, 1)` (weekday shift, or weekend shift when the settled day is
  a weekend; `scheduledShiftTicks = max(1, round((endMin - startMin) * TOWN_TICKS_PER_DAY /
  1440))`), `skill = roleSkillLevel(skills, role)`, `skillFactor = 0.7 +
  0.6*skill/100`, `gross = round(ROLE_DAILY_WAGE[role] * attendance *
  skillFactor)`. Base daily wages: farmer 9, baker 10, fisher 9, shopkeeper 10,
  merchant 10, tavern_keeper 10, guard 9, doctor 11, teacher 10, carpenter 9,
  smith 10, clerk 9, tailor 9, stablehand 9; student/child/retiree 0. No wage
  for zero work ticks, children/students/retirees, zero-wage roles or
  shift-less roles; days off, bad weather shelter and absence reduce
  attendance/pay.
- **Income tax & employer funding**: `tax = floor(paid*0.15)` withheld to the
  treasury; `net = paid - tax` credited to wallet (`totalEarned += net`).
  Public roles (`guard, doctor, teacher, smith, clerk`) are paid from the
  treasury (limited by available treasury cash). Private workplaces
  (`farm-field, stable, riverbank, bakery, tavern, market, shop, tailor,
  carpentry`) pay from their workplace account (`workplaces[workplaceId]`; no
  pre-funded `market` workplace account exists, so merchant pay is
  treasury-subsidized); if short, the treasury tops up the shortfall
  (`subsidiesPaid`), and if both are exhausted the worker receives partial pay
  (`paid = min(account + subsidy, gross)`). No account can go negative. First
  wage (`totalEarned == 0` before payment) records a `milestone` memory
  ("Earned first wage", importance 32, valence 24).
- **Business levy**: during settlement, each private account above its
  operating float (`market` float 180, other workplaces 50) pays
  `floor((cash - float)*0.25)` to the treasury (included in
  `taxesCollected`).
- **Civic transfers** (from treasury, only while it has cash): elder pension
  `PENSION_PER_ELDER = 2`/day to residents with role `retiree` or ageGroup
  `elder`; child benefit `CHILD_BENEFIT = 1`/day to `child`/`teen` age groups.
- **Parent allowance**: each child/teen whose sorted `ResidentFamily.parentIds`
  includes a co-resident parent (`homeId` equal) whose wallet exceeds
  `ALLOWANCE_PARENT_RESERVE + DAILY_ALLOWANCE = 4` receives `DAILY_ALLOWANCE = 1`
  coin/day from the lowest-id qualifying parent.
- **Treasury rebate**: when `treasury > TREASURY_TARGET (350) +
  livingResidents`, every resident receives `min(TREASURY_MAX_DIVIDEND (3),
  floor((treasury - 350) / livingResidents))` coins from the treasury.
- **Birth gift**: newborns start with wallet `0`; each present parent transfers
  `min(BIRTH_GIFT (2), parent.wallet)` to the child (conserved).
- **Marriage**: co-residents share the household pantry (`homeId`), wallets
  stay individual.
- **Death/estate** (before entity destruction, after the society grief hook):
  deceased wallet goes to the living spouse, else living children sorted by id
  split equally with remainder to the lowest id(s), else the treasury; wallet
  zeroed, total conserved.

### Meals, shopping & household provisioning

- **Pantries**: `TownEconomy.households[homeId].stock` is shared by all
  co-residents; founder households start with seeded `bread`/`vegetables`
  (`2 + floor(size/2)`), `eggs` (`1 + (size>=3 ? 1 : 0)`), `milk` 1 and
  `grain` 1.
- **Meals** (`consumeMeal`, called from `eatAtPlace`, packed lunch and AI
  `eat`; hunger/thirst restore values and `TownStats.meals` unchanged):
  home/packed lunch removes 1 unit from the pantry in `FOOD_GOODS` order
  (`mealsHome`, `goodsConsumed`, no wallet change); tavern buys 1 `meal`,
  bakery buys 1 `bread` at its retail price if stock > 0 and `wallet >= price`
  (transfer wallet → venue account, decrement stock, `mealsPurchased`,
  `goodsConsumed`, `purchases`, `retailSpent`; paid BT meal adds +2 joy/−1
  sadness, AI `eat` +2 joy). If pantry/stock is unavailable or unaffordable,
  **in-kind relief**
  feeds the resident anyway: `mealsRelief`, `goodsConsumed`, wallet unchanged,
  venue stock not decremented; if `treasury >= RELIEF_COST (1)` the treasury
  pays 1 coin to the responsible venue/market account (`reliefSpent`). Relief
  never mints money or creates negative wallets.
- **Drinks**: urgent tavern drinks call `consumeDrink` (buy 1 `ale` at tavern
  price if stocked and affordable → `purchases`, `retailSpent`,
  `goodsConsumed`); home/well drinks remain free.
- **Errands** (`conductShopping` from the BT shopping action; window/chance see
  Behavior tree): shop/market/bakery buy groceries from `GROCERY_GOODS` (bakery
  only `bread`) lowest-pantry-first toward `perGoodTarget = max(2,
  round(householdSize*0.85))`, up to `basketLimit = min(12, max(5,
  ceil(householdSize*3.5)))` items/trip, only in-stock goods with `wallet >=
  price + GROCERY_RESERVE (2)`; market purchases additionally respect the
  production reserve. Tailor buys 1 `clothes` if `wallet >= price +
  LUXURY_RESERVE (3)` and stocked. Shop/market optionally buy 1 `furniture`
  when stocked, `wallet >= price + FURNITURE_RESERVE (12)` and deterministic
  roll `hash32(hashString(residentId), day, 0xf00d) % 100 < 18`. Major
  purchases (`clothes`/`furniture`) record a `milestone` memory (importance 24,
  valence 18), nudge joy +2 and emit bounded `purchase` event.
- **Household provisioning fallback** (daily settlement): each occupied
  household with food units below `size*4` tops up up to 10 units/day, lowest
  pantry count first, from the shop (retail) then the market above its
  production reserve, paid by the richest member's wallet while keeping
  `PROVISION_RESERVE = 2`; stock/cash/wallet/stats (`purchases`,
  `retailSpent`) transfer normally (no free goods).

### Crops & farmland plots

- `TownCrops` holds 16 `CropPlot`s (`id, x, y, crop, stage, growth 0..100,
  health 0..100`) on unique `farmland` tiles nearest the deterministic 4×4
  grid `(13+8*gx, 108+3*gy)` in the farmlands region; initial crops are growing
  wheat/vegetables (`growth = 30 + hash32(seed,x,y,0xc40)%55`, health 100).
  Crop definitions: `wheat` → `grain`, `growDays 4`, `baseYield 22`;
  `vegetables` → `vegetables`, `growDays 5`, `baseYield 20`.
- **Daily growth** (`advanceCropsDay`, once per settlement using deterministic
  weather at 06:00 of the settled day, `tickForMinute(day, 360)` (legacy `(day-1)*2400 + 600`): growth
  factors clear 1.05 / overcast 0.9 / rain 1.35 / storm 0.6; health deltas
  clear +1 / overcast +1 / rain +2 / storm −6, clamped `[CROP_HEALTH_FLOOR 30,
  100]` (storms cannot wipe fields). **2.4 seasons** replace the old 8-day
  gentle factor cycle with the 4-season `SEASON_CROP_GROWTH` (spring 1.0,
  summer 1.15, autumn 0.95, winter 0.5) and `seasonYieldFactor = 0.85 + 0.3 *
  seasonFactor(day)`. Growth step = `round((100/growDays) * weatherGrowth *
  season * (0.6 + 0.4*health/100))` clamped 0..100; stage becomes `ripe` at
  100. **2.4 hazard stress** runs in `hazardsSystem` at daily 07:00 before
  economy: active hazard per-severity crop health/growth loss (health clamped
  at floor 30; ripe crops take health loss only), forage biomass loss and
  market spoilage of perishable goods (`vegetables, eggs, milk, fish, bread,
  meal`; stock only, no coin movement); see Seasons/hazards below.
- **Farmer labor**: same labor formula as production using actual farmer work
  ticks (`attendance` clamp 0..1.1, `attendance * (0.6 + 0.8*skill/100)` per
  farmer; average skill factor-weighted). Harvest slots = `max(1,
  floor(farmLabor / 0.4))`, or when `farmLabor == 0` at most one ripe plot on
  days with `hash32(seed, day, 0xfa11) % 3 === 0`; yield = `max(1,
  round(baseYield * (0.7 + 0.6*skill/100) * (0.4 + 0.6*health/100) *
  seasonYieldFactor(day) * (farmLabor > 0 ? 1 : 0.75)))`. Harvested goods enter
  market stock and pay `farm-field` `min(market.cash, qty * wholesalePrice)`
  (`cropsHarvested`); plot resets to fallow (`crop=null, stage="fallow",
  growth=0, health=100`). Planting slots = `max(1, floor(farmLabor / 0.3))`
  (or ≤1 fallow plot on `hash32(seed, day, 0x91a7) % 2 === 0` with zero labor);
  crop alternates by `(plot.id + day) % 2 === 0 ? "wheat" : "vegetables"` and
  starts `growth=0, health=100`.

### Workplace production

`WORKPLACE_RECIPES` (code-first in `content.ts`; `PRIVATE_WORKPLACES` = 9
workplace ids incl. commerce-only `market`/`shop`; `farm-field` uses crops):

| Workplace (role) | Recipe | Inputs | Outputs | Batches/labor | Output destination |
|---|---|---|---|---:|---|
| `stable` (stablehand) | livestock | `grain 1` | `eggs 5, milk 4, wool 3` | 6 | market (wholesale credit) |
| `riverbank` (fisher) | fishing | none | `fish 8` | 5 | market (wholesale credit) |
| `bakery` (baker) | mill | `grain 2` | `flour 2` | 4 | bakery stock |
| `bakery` (baker) | bake | `flour 2` | `bread 4` | 4 | bakery stock |
| `tavern` (tavern_keeper) | cook | `vegetables 2, grain 1, eggs 1` | `meal 5` | 2.5 | tavern stock |
| `tavern` (tavern_keeper) | brew | `grain 2` | `ale 4` | 0.5 | tavern stock |
| `tailor` (tailor) | weave | `wool 2` | `cloth 2` | 2 | tailor stock |
| `tailor` (tailor) | sew | `cloth 2` | `clothes 1` | 2.5 | tailor stock |
| `carpentry` (carpenter) | furniture | `timber 2` | `furniture 1` | 1.2 | market (wholesale credit) |

- **Production labor**: for adult workers in worker roles with work ticks,
  `attendance = clamp(workTicks / scheduledShiftTicks(role, settledDay), 0,
  1.1)`, `workerFactor = attendance * (0.6 + 0.8*roleSkill/100)`; a workplace's
  `labor` is the sum of factors and its `skill` the factor-weighted average of
  role skill. Recipes per workplace run in declaration order (mill before bake,
  weave before sew); each computes `maxBatches = min(14, floor(labor *
  batchesPerLabor * (0.75 + 0.5*skill/100)))`.
- **Batches** stop safely when output stock room (workplace cap `max(4,
  round(targetStock*scale*1.25))`, market cap `max(12, round(targetStock*scale*
  2.5))`), input availability or workplace cash is insufficient. Inputs use
  the workplace's own stock first (e.g. bakery `flour`, tailor `cloth`), then
  buy the remainder from the central market at market price (paid to market
  cash); missing input/stock/cash stops the batch with no partial state.
- **Outputs**: processor outputs add to workplace stock; raw producers
  (`stable`, `riverbank`, `carpentry`) deliver to market and receive
  `min(market.cash, qty*wholesalePrice(good))` wholesale credit (partial if the
  market is temporarily cash-poor). After production, bakery `bread` above
  `max(6, round(8*populationScale))` is sold to the market at wholesale within
  market room/cash. Workplaces are settled in sorted order `bakery, carpentry,
  riverbank, stable, tailor, tavern`. Skills grow via the existing society
  work-practice system and feed wages/production/harvest quality.

### Shop restock, reserves, external caravan & integration

- **Shop restock** (daily, before trade): for `bread, vegetables, eggs, milk,
  fish, grain, furniture` (no `flour`), the shop buys toward `max(1,
  round(targetStock * popScale * (furniture ? 0.4 : 0.6)))` from market stock
  above the production reserve, paying market price (limited by shop cash);
  the shop sells at `prices + 1`.
- **Production reserves** protect next-day inputs in market stock: shop
  restocking, household provisioning from the market and market errands may
  not dip below `grain 5, flour 2, vegetables 4, eggs 3, milk 2, wool 3,
  timber 2`, scaled `max(1, round(base * clamp(popScale, 0.5, 1.5)))`.
- **External caravan** (`runExternalTrade`, once/day): exports first for goods
  with total town stock (market + workplaces) `> 1.6*target` and market stock
  `> round(marketTarget*1.3)` (`marketTarget = max(2, round(0.6*target))`), up
  to `min(marketStock - round(marketTarget*1.3), 6 units/good, value room to
  80/day)` at wholesale → proceeds to market cash, `externalBalance -=
  proceeds`, `tradeExports`. Imports (only
  `IMPORTABLE_GOODS`) when town stock `< 0.55*target` and market stock
  `< 0.8*marketTarget`, up to `min(fill to 0.8*marketTarget, 6 units/good)`
  limited by market cash, remaining daily value cap 80 and net-outflow budget
  `exportValue + 20 - importValue` → paid from market cash, `externalBalance +=
  cost`, `tradeImports`. Trade is symmetric at wholesale; net town outflow ≤20
  coins/day, keeps supply bounded.
- **Events** (shared 4/tick budget + per-kind cooldowns): `wage` (cooldown 1200
  ticks; `{day, workers, paid, tax, subsidies}`), `harvest` (300; `{day, crops,
  goods}`), `production` (220; `{day, produced}`), `trade` (400; `{day,
  imports, exports, importValue, exportValue}` — imports/exports are quantity
  maps), `purchase` (240; `{residentId, residentName, placeId, item, spent}`).
  See Events table for full payloads.
- **Integration**: AI observation adds compact `economy: {wallet,
  householdFood, workplaceStock, prices:{bread,meal,ale,vegetables,eggs,milk}}`
  and a prompt guidance line; `eat` uses `consumeMeal` (paid meal +2 joy).
  Memory hooks: first wage + major clothes/furniture purchases; paid-meal and
  shared-meal bond behavior unchanged. Human lifecycle hooks: wallet-0 births
  with parent gifts, elder pensions, estate distribution. Offline: bounded
  ≤3-day simplified economy (see Persistence, determinism & offline evolution).
- **Measured lab summary** (default seed/config, `scripts/town-sim.ts`; details
  in Headless simulation lab; 2.3 baseline, 2.4 current below): 5 days ~2.085 ms/tick, 419,304 B
  snapshot, 263 entities, money conserved (`moneySupply 2686 + external 11 =
  initial 2697`; residents 1052 / visitors 30 / market 269 / workplaces 792 /
  treasury 543), all interaction and visitor stat counters 0 (passive
  observer); 30 days ~2.93 ms/tick, 519,253 B snapshot, 242 entities,
  population 67, money conserved (`2451 + external 246 = 2697`; residents
  1232 / visitors 30 / market 336 / workplaces 628 / treasury 225),
  priceIndex 1.1994, all visitor stat counters 0. 2.1 economy baseline (kept
  in Headless simulation lab): 5 days ~1.886 ms/tick, 416,784 B, conserved
  `2682 + 15 = 2697`, meals 554 home / 91 purchased / 55 relief, harvest 325
  / produced 537 / trade 45 in / 51 out, priceIndex 0.958; 30 days ~2.349
  ms/tick, 526,593 B, population 66, conserved `2542 + 155 = 2697`,
  priceIndex 1.199, invariants zero.

### Economy system & daily settlement order

`createEconomySystem` runs in the tick order after `residentSystem` and before
`interiorsSystem` (see Systems). Each tick it ensures `TownEconomy`/`TownCrops`
and missing `ResidentEconomy` components; when `clock.day >
economy.lastSettledDay` it runs `settleTownDay(lastSettledDay, clock.day)`;
then it accrues work ticks and flushes every 20 ticks. 2.4 hazard crop/forage/
market stress is applied earlier that day by `hazardsSystem` at 07:00, so the
economy settlement sees damaged plots, reduced forage and spoiled market stock
without any coin movement. `TownStats` adds 10 additive 2.4 counters
(`hazards, hazardDays, illnesses, recoveries, illnessDeaths, clinicVisits,
incidents, incidentsResolved, incidentsPrevented, patrols`).

`settleTownDay` order (deterministic): (1) gather living residents, flush work
accumulators, compute workplace/farm labor & skill; (2) grow
crops/harvest/plant (weather at 06:00 of the settled day) → market stock + farm
wholesale credit; (3) workplace production in sorted order; (4) sell bakery
bread surplus to market; (5) shop restock from market above production reserve;
(6) adjust prices ±1 then external caravan trade (exports first, imports
bounded); (7) wages (15% withheld, private accounts with treasury subsidy,
public roles from treasury, first-wage memories, reset `workTicksToday`);
(8) civic transfers (elder pension, child benefit); (9) parent allowances;
(10) household provisioning fallback; (11) business levy on private cash above
floats; (12) treasury surplus rebate; (13) commit residents/`TownEconomy`/
`TownCrops`, update `TownStats` (`moneySupply` + flow deltas) and emit bounded
summary events (`wage`, `harvest`, `production`, `trade`).

## Building interiors & housing (`interiors.ts`, `content.ts`, 2.2)

Code-first interiors/housing layer: static interior schema (rooms, access,
opening hours, capacities, services) lives in `content.ts`; compact dynamic
state lives in the replicated+persisted world singleton `TownInteriors` and
per-visitor `VisitorIndoor`; visitor `enter`/`exit` commands are server-validated
and emit scoped `interior` notices; residents derive indoor occupancy/service
use; home tiers, furniture, cleaning/repairs and upgrades are conserved flows
inside the economy; comfort feeds resident needs/emotions and tier-based
household capacity. Exhaustive schemas/formulas/client contract live in the
companion [docs/town-interiors-housing.md](town-interiors-housing.md). No new
entity kinds, no new dependencies, deterministic fixed-tick (no wall-clock
time/`Math.random`).

### Static interiors & content payload

- **33 baseline interiors** (+ dynamic completed-home interiors): 18 private homes (`home-01..home-18`, `access: "private"`,
  always-open `openMin`/`closeMin: null`, no services, live capacity from home
  tier 4/6/8) + **9 public** + **6 staff-only** buildings. Every interior id
  equals its building/place id; `door` comes from the same map place
  (`map.buildings`/`content.places`).
- **15 room layouts** (`INTERIOR_LAYOUTS`, static client/UI metadata only —
  resident/visitor simulation is abstract single-space):
  `home-tier-1` 6×5, `home-tier-2` 8×5, `home-tier-3` 10×6, `civic-hall` 10×6,
  `schoolhouse` 10×6, `library` 8×6, `tavern` 10×6, `shop` 8×5, `market` 12×6,
  `bakery` 8×5, `clinic` 8×5, `workshop` 8×5 (shared by smithy/guard-post/
  carpentry/tailor), `farmhouse` 8×5, `barn` 10×5, `stable` 10×5. Layout shape:
  `{ id, width, height, rooms: [{ id, label, zh, x, y, w, h, kind }] }` in local
  grid cells. Homes select `tierLayouts[tier-1]` from live tier.
- **Access/hours/capacity/services** (`InteriorDef`:
  `{ id, buildingId, type, name, zh, access, openMin, closeMin, weekdaysOnly,
  capacity, layoutId, tierLayoutIds?, services: [{kind, capacity}],
  staffRoles? }`). `openMin`/`closeMin` are game minutes (inclusive open,
  exclusive close; wrap when `closeMin <= openMin`; `null` = always open);
  `weekdaysOnly` rejects `weekday >= 5` (Sat/Sun). `capacity` is total occupants
  (residents + visitors; homes use tier capacity).

| Public building | Hours (game minutes) | Capacity | Services (capacity) |
|---|---|---:|---|
| `town-hall` | 08:30–17:00 weekdaysOnly | 20 | workstations 3, shelves 4, seats 8 |
| `school` | 08:00–15:00 weekdaysOnly | 30 | desks 20, shelves 2 |
| `library` | 09:00–19:00 | 18 | seats 10, shelves 6 |
| `tavern` | 08:00–23:30 | 20 | seats 14, counters 2 |
| `tailor` | 09:00–17:30 | 8 | counters 2, workstations 2 |
| `market` | 08:00–17:00 | 24 | stalls 6, counters 2 |
| `shop` | 09:00–18:00 | 12 | counters 3, shelves 4 |
| `bakery` | 05:00–14:00 | 10 | counters 4, workstations 2 |
| `clinic` | 08:00–18:00 | 12 | beds 3, seats 4 |

- **Staff-only** (`access: "staff"`, visitor entry denied `staff_only`):
  `smithy` (08:00–17:00, cap 8; workstations 2), `guard-post` (07:00–19:00,
  cap 10; workstations 3, seats 3), `carpentry` (08:00–17:00, cap 8;
  workstations 2, storage 4), `farmhouse` (05:00–20:00, cap 10; living 4,
  storage 4), `barn` (05:00–20:00, cap 16; stalls 6, storage 6), `stable`
  (06:00–20:00, cap 14; stalls 6, storage 2). Residents are never blocked by
  access/hours/capacity (graceful overflow for work/sleep).
- **Content payload additions** (additive join-time): `interiors` (33 entries
  `{ id, buildingId, type, name, zh, access, openMin, closeMin, weekdaysOnly,
  capacity, layout, tierLayouts?, services, staffRoles?, door: {x,y} }`),
  `interiorLayouts` (`Record<layoutId, { width, height, rooms }>`), and
  `housing` (`{ maxHouseholdSize: 8, enterRadius: 1.6, tiers: [{ tier, label,
  zh, capacity, baseComfort, upgradeCoins, upgradeTimber, layout }], furniture:
  [{ kind, label, zh, good, maxPerHome, comfort, venues }], effects:
  { homeSleepEnergyPer100, homeRestEnergyPer100, homeHygienePer100,
  homeJoyPer100, publicCleanHygieneBonus, publicLowCleanlinessThreshold,
  publicLowCleanlinessDisgust, publicHighComfortJoy,
  clinicRecoveryEnergyBonus }, cleaning: { threshold, restore, repairThreshold,
  repairRestore, repairCostCoins, publicCleanThreshold, publicCleanRestore,
  publicRepairThreshold, publicRepairRestore, publicRepairCostCoins,
  minCondition } }`). `commands` catalog gains `enter
  { buildingId: "string (building/place id)" }` and `exit` (no payload); 2.3
  adds `talk`/`trade`/`quest` metadata (see Visitor interaction); 2.4 adds
  seasons/hazards/health/security metadata (see Seasons, hazards, health &
  security) and shared-behavior `animalBaseBehaviors` + per-species `forage`
  metadata. Content payload was **61,674 B** in 2.4/2.5 (58,411 B in 2.3;
  55,402 B in 2.2; ~40 KB before 2.2) before the shared-behavior fields.

### Visitor `enter` / `exit`, occupancy & services

- `createTownCommands(sim)` registers `move`, `say`, `enter`, `exit`, `talk`,
  `trade`, `quest`; interior handlers live in `interiors.ts` (interaction
  handlers in `interaction.ts`). Both `enter`/`exit` always emit a **scoped** `interior`
  event to the acting session (`ctx.emitTo(sessionId, "interior", payload)`) on
  success/failure, never throw and never broadcast global `town-event`s (no
  chatty spam); protocol `requestId` still yields `commandResult { ok: true }`
  for handled commands (business failures are in the `interior` event).
- **`enter { buildingId }` validation order/reason codes**:
  1. `invalid_payload` — not plain object/non-string/empty or >64-char trimmed id;
  2. `no_session_entity` — no bound entity/vanished entity (also if transform
     is missing later);
  3. `not_visitor` — entity lacks `VisitorInfo`;
  4. `already_inside` — entity already has `VisitorIndoor`;
  5. `unknown_building` — not a known interior/static building place;
  6. `too_far` — visitor > 1.6 tiles (`INTERIOR_ENTER_RADIUS`) from door tile
     center `(door.x + 0.5, door.y + 0.5)`;
  7. `private` — home interiors;
  8. `staff_only` — staff interiors;
  9. `closed` — outside opening hours or weekdaysOnly on weekend, computed from
     logical `ctx.tick` (`clockForTick` + `isInteriorOpenAt`);
  10. `full` — derived occupants (residents `indoor && placeId === id &&
     activity !== "commuting"` + matching `VisitorIndoor`) ≥ capacity.
  On success: `VisitorIntent` cleared to `{dx:0,dy:0}`; transform snaps to door
  center; `VisitorIndoor = { buildingId, enteredTick: ctx.tick }` written
  (replicated+persisted); `TownStats.interiorVisits++`; scoped event
  `{ action: "enter", ok: true, buildingId, interiorId, type, name, tick,
  occupants, capacity, residentOccupants }`; then `onVisitorEnteredBuilding`
  advances active visit quests (possible scoped `quest` `progress` events).
  Failure: `{ action: "enter", ok: false, buildingId: string|null, reason, tick }`.
- **`exit`**: checks `no_session_entity`, `not_visitor`, then `not_inside`;
  removes `VisitorIndoor`, clears intent, restores transform to the stored
  building's door center (spawn door if place missing; nearest walkable tile
  fallback within 8 tiles), emits `{ action: "exit", ok: true, buildingId,
  interiorId: buildingId, tick }` (failure `{ action: "exit", ok: false,
  buildingId: null, reason, tick }`).
- **Movement & persistence**: `move` while `VisitorIndoor` is ignored (intent
  set to `{dx:0,dy:0}`); `visitorSystem` skips entities with `VisitorIndoor`;
  `onLeave` clears intent only, so an indoor visitor stays inside across
  disconnect/reconnect and snapshot restore (rebound by `ownerKey`; `exit`
  works after reconnect). `VisitorInfo` remains `{ name }`.
- **Interaction at interiors (2.3)**: public venue interiors (`market`, `shop`,
  `bakery`, `tavern`, `tailor`) host visitor `talk`/`gift` and `trade`
  buy/sell while inside and open; indoor `talk`/`gift` requires the resident to
  be inside the same public building. `carpentry` is staff-only and trades
  outdoors at its door within `TRADE_DOOR_RADIUS = 2.0` tiles while open. See
  Visitor interaction below.
- **Derived occupancy** (`interiorOccupants`): sorted resident ids inside
  (`ResidentState.indoor && placeId === buildingId && activity !==
  "commuting"`) + sorted visitor entity ids with matching `VisitorIndoor`; not
  duplicated in persisted state.
- **Derived service usage** (`interiorServiceUsage`, residents only; visitors
  count toward capacity only): `seats` — tavern occupants with `eating|
  drinking|socializing|leisure|sheltering|resting`, library with `studying|
  leisure|socializing|sheltering|resting`; `beds` — clinic non-doctor occupants
  `sleeping|resting|eating` (clinic `seats` = all non-doctor occupants); 2.4
  clinic treatment capacity is separately bounded at `CLINIC_DAILY_CAPACITY =
  3` (matching the 3 beds) and requires a symptomatic untreated resident
  resting/sleeping at `clinic` with a living doctor; `desks` — school occupants
  `studying` or role `student`/`child`; `counters` — shop/market/bakery/tailor
  occupants `shopping|eating|drinking`. Missing service kind = unlimited;
  `hasInteriorServiceCapacity(world, id, kind, extra=1)` checks `used + extra
  <= capacity`.
- **Meal service gating**: `brains.ts mealPlaceWithCapacity` maps a chosen
  tavern meal to the resident's home when tavern `seats` are full and bakery to
  home when bakery `counters` are full; lunch-out falls back to packed lunch at
  the workplace; AI `eat` honors the same gate. Committed meal goals
  (`dinner`/`lunch` with place) are not re-rolled mid-travel; urgent BT hunger
  snacks and direct `consumeMeal` calls are not gated.

### Home tiers, furniture, daily housing pass & comfort

- **Home tiers** (`HOME_TIER_DEFS`; public/staff `tier = 0`):

| Tier | Label / 中文 | Capacity | Base comfort | Upgrade cost | Upgrade layout |
|---:|---|---:|---:|---|---|
| 1 | Cottage / 小屋 | 4 | 30 | — (founders start here) | `home-tier-1` |
| 2 | Family Home / 家庭住宅 | 6 | 42 | 8 coins + 1 market `timber` | `home-tier-2` |
| 3 | Grand House / 大宅 | 8 | 52 | 22 coins + 2 market `timber` | `home-tier-3` |

- **Initial state** (`createInitialInteriors(seed, residents)`): homes tier 1,
  `beds = clamp(occupancy,1,4)`, `tables = 1`, `decor = 0`, cleanliness
  `82 + hash%13` (82..94), condition `86 + hash%11` (86..96); public/staff
  cleanliness `80 + hash%15` (80..94), condition `85 + hash%11` (85..95), `tier
  = 0`; comfort from formulas; `lastDailyDay = 1`. Fresh worlds seed
  `TownInteriors` in `onCreate`; legacy/manual worlds get a deterministic
  fallback via `ensureInteriors`.
- **Comfort formulas**:
  - Home: `round(clamp(tierDef.baseComfort + round(clamp(cleanliness,0,100)*0.25)
    + round(clamp(condition,0,100)*0.15) + min(6,
    round(clamp(beds,0,capacity)/max(1,capacity)*6)) + min(10,
    max(0,floor(tables))*4) + min(12, max(0,floor(decor))*3) - max(0,
    occupancy - capacity)*6, 0, 100))` (crowding above capacity penalizes 6 per
    extra resident).
  - Public/staff: `round(clamp(cleanliness*0.5 + condition*0.3 + 10, 0, 100))`.
- **Furniture catalog** (`FURNITURE_DEFS`; desired counts via
  `desiredFurnitureCounts`/`chooseFurnitureKind` pick first needed bed → table
  → decor):

| Kind | Label / 中文 | Good | Venues (in order) | Max/home | Comfort | Desired count |
|---|---|---|---|---:|---:|---|
| `bed` | Bed / 床 | `furniture` | `shop`, `market` | 8 | 2 | `min(max(1, capacity), max(2, occupancy))` |
| `table` | Table / 桌子 | `furniture` | `shop`, `market` | 2 | 4 | `tier >= 2 ? 2 : 1` |
| `decor` | Decor / 装饰 | `cloth` | `tailor`, `market` | 4 | 3 | `tier >= 3 ? 4 : tier === 2 ? 2 : 1` |

- **Daily housing pass** (`runDailyInteriorsPass`, once per day when
  `clock.day > TownInteriors.lastDailyDay`, system after economy):
  - **Homes** (sorted by interior id), weather at pass tick (`stormDay = kind
    === "storm"`):
    - cleanliness decay `max(1, 2 - (tier - 1)) + (occupancy >= 4 ? 1 : 0)`;
      condition decay `1 + (storm ? 1 : 0)` clamped to floor **20**
      (`INTERIOR_MIN_CONDITION`);
    - if occupied and cleanliness < 82: `+16 + (tier-1)*2` (cap 100),
      `lastCleanDay`, `homeCleanings++`;
    - if occupied and condition < 70: richest member (wallet desc, id asc)
      pays `HOME_REPAIR_COST = 3` coins when wallet ≥ 5 to
      `workplaces.carpentry.cash` (or treasury), `condition += 12` (cap 100),
      `lastRepairDay`, `homeRepairs++`;
    - **upgrade** when `tier < 3` and occupancy ≥ `tierDef.capacity - 1`: next
      tier cost `totalCoins = next.upgradeCoins + next.upgradeTimber *
      marketPrice(economy, "timber")`; requires market `timber` stock after
      taking ≥ `productionReserve(economy, "timber")` and richest wallet ≥
      `totalCoins + HOUSING_UPGRADE_RESERVE (2)`. Conserved transfer: payer
      wallet −totalCoins; market `timber` stock −timber; market cash
      +`timber*price`; `upgradeCoins` split `round(0.7*upgradeCoins)` to
      carpentry (or treasury) labor + remainder treasury permit; `tier`,
      `lastUpgradeDay`, `homeUpgrades++`; payer milestone memory
      `{ kind: "milestone", importance: 36, valence: 26, placeId: homeId,
      summary: "Upgraded home to <label>" }`; upgrade queued for the bounded
      `housing` event;
    - **furniture purchase** (≤1 item per home per day) when a needed kind
      exists and richest wallet ≥ `price + HOUSING_FURNITURE_RESERVE (3)`:
      bed/table consume `furniture` from shop stock >0 else market stock above
      its production reserve, at `retailPrice` (shop base+1, market base);
      decor consumes `cloth` from tailor stock >0 else market above reserve, at
      `retailPrice`; conserved venue stock −1 / venue cash +price / payer wallet
      −price & `totalSpent += price`; count +1, `furnitureBought++`,
      `purchases++`, `retailSpent += price`; no per-purchase event/memory here.
    - recompute home comfort.
  - **Public/staff**: cleanliness `-1` (`-2` on storm), condition `-1` (floor
    20); if staffed (any living resident `workplaceId === id`), cleanliness <
    80 restores +9 (summary-only `publicCleanings`) and condition < 65 restores
    +8 funded by `treasury -2 → carpentry +2` (conserved, only if treasury ≥
    2); recompute public comfort.
  - Commits changed resident wallets, `TownEconomy`, `TownInteriors` (single
    write, `lastDailyDay = day`) and batched `TownStats` increments +
    recomputed `moneySupply`; all money flows are conserved transfers (no
    minting/burning; audited exact in tests/lab).
  - Emits `town-event` kind `housing` (cooldown 300; one summary per day):
    single `"<name> upgraded a home to tier N."` or multiple `"<count>
    households upgraded their homes (day D)."` with payload `{ day, count,
    upgrades: [{ homeId, tier, residentId, residentName, cost, materials:
    { timber } }] }`. If the shared 4-event/day-boundary budget is exhausted,
    one compact summary is deferred in transient
    `TownRuntime.pendingHousingEvent = { text, extra, queuedTick }` and flushed
    by `createInteriorsSystem` on a following tick (dropped after 8 ticks if
    still blocked).
- **On-errand furniture purchase** (`economy.ts → conductShopping`): when a
  resident buys furniture at `shop`/`market` via the existing 18% major-
  purchase roll, stock/cash/wallet transfers are unchanged, `furnitureBought++`
  and the item routes into the home's next needed furniture kind (updating
  furniture/comfort); existing `purchases`/`retailSpent`, milestone memory and
  `purchase` event still apply.
- **Comfort effects** (per resident per tick when `state.indoor &&
  state.placeId` is an interior — 33 baseline + dynamic constructed homes; context `{ atHome, homeComfort,
  publicComfort, publicCleanliness, clinic }`, defaults 50/80 if components
  missing):
  - Needs: sleeping at home `energy += 0.04×comfort/100`, `hygiene +=
    0.004×comfort/100`; resting at home `energy += 0.12×comfort/100`,
    `hygiene += 0.004×comfort/100`; awake at home `hygiene += 0.002×comfort/
    100`; indoor non-home public interior `hygiene += 0.004×cleanliness/100`;
    clinic while `resting`/`sleeping` `energy += 0.08`.
  - 2.4 temperature/hazard mitigation: home comfort scales indoor insulation
    against cold/freezing and hot/scorching need penalties and hazard hunger/
    thirst drains; home comfort ≥ 65 gives fear/sadness relief while a hazard
    is active; in the daily health pass, indoor hazard exposure is `0.6` (or
    `0.35` when home comfort ≥ 70) versus `2.2` for outdoor-work roles. Clinic
    treatment (2.4) requires a living doctor and a symptomatic untreated
    resident resting/sleeping there; 3 treatments/day, conserved 2-coin fee to
    treasury when affordable else free civic care, doctor `care` skill drives
    duration/health benefits (see Health below).
  - Emotions (scaled by `emotionalSensitivity` like other appraisals): at home
    `joy += ((comfort - 50)/100) * 0.02` (can be slightly negative); public
    interior cleanliness < 45 → `disgust += 0.01`, `joy -= 0.005`; else if
    comfort ≥ 70 → `joy += 0.005`.
- **Human lifecycle capacity**: `homeCapacity(world, homeId)` returns tier
  capacity 4/6/8 from `TownInteriors` (fallback `HUMAN_HOUSEHOLD_MAX_SIZE = 8`
  only when the component is absent; missing home entry → tier 1 = 4). Used by
  marriage destination/available-home scan, birth room/deferral, conception
  `homeRoom` and death inheritance room checks (see Human lifecycle above).
  Home state is not reset on death/inheritance/move-in; founders start tier 1;
  upgrades expand capacity so families can grow; newborns spawn in the mother's
  home and inherit its state. Overcrowding (> capacity) lowers comfort and is
  reported by invariant `homeOverCapacity` (residents are never blocked from
  sleeping/working by capacity).

### AI, offline, stats/lab & client contract

- **AI** (`ai.ts`): observations gain additive `home` (`{ homeId, tier,
  capacity, comfort, cleanliness, condition, furniture {beds,tables,decor},
  householdSize, overcrowded }`) and `interiors` (`{ current: { buildingId,
  type, access, cleanliness, comfort, occupants } | null, services:
  { tavernSeatsFree, clinicBedsFree, schoolDesksFree, shopCountersFree } }`)
  blocks plus one prompt guidance line (comfortable/upgraded homes restore
  energy/hygiene and lift mood; tavern meals need a free seat and bakery meals
  a free counter else choose home; clinic beds aid recovery; avoid dirty/
  crowded interiors). 2.5 extends the observation with `interiors.venues` (9
  public venues open/occupancy/free), `clinicOpen`, `clinicStaffed`, and
  `resident.directive`/`resident.plan` progress (see External AI brain
  bridge). Directives work indoors/outdoors: `wait` preserves
  `placeId`/`indoor`, `go_to` travels normally, `eat` applies the tavern/
  bakery service gate.
- **Offline** (`advanceTownInteriorsOffline`, called from
  `advanceTownOffline` after the 3-day offline economy): elapsed whole days
  capped at `OFFLINE_HOUSING_MAX_DAYS = 7`; per day (deterministic weather):
  homes cleanliness −(1+storm?1:0), condition −1 (floor 20), occupied homes
  below 75 cleanliness self-clean +12 (`lastCleanDay`); public/staff
  cleanliness −1, condition −1 (floor 20), staffed below 80 cleanliness +8
  (`publicCleanings`); comfort recomputed. At most **one** overcrowded home
  (`occupancy > tier capacity`) per advance upgrades one tier when treasury ≥
  `upgradeCoins + upgradeTimber*marketPrice(economy,"timber")` and market has
  timber: conserved transfers treasury −totalCoins; carpentry cash
  +`upgradeCoins` (or treasury); market cash +materialCoins; market timber
  −upgradeTimber. No resident wallet is touched, no memory, **no events and no
  `TownStats` changes**; `TownInteriors.lastDailyDay` moves to
  `max(old, floor(toTick/TOWN_TICKS_PER_DAY)+1)`; `VisitorIndoor` persists and `exit` works
  on resume.
- **Stats/events/trace/lab**: `TownStats` adds cumulative integers
  `interiorVisits`, `homeUpgrades`, `furnitureBought`, `homeCleanings`,
  `homeRepairs` (default 0; all five compared by `updateTownStats`). `interior`
  is a scoped event (not `town-event`); `town-event.housing` is budget/cooldown
  bounded. `scripts/town-sim.ts` adds `TownInteriorSummary`
  (`summary.interiors`, `daysMetrics[i].interiors`, trace `sample.interiors`:
  `{ buildings: 33, homes: 18, publicBuildings: 15, residentsIndoor,
  visitorsIndoor, residentsAtHome, residentsInPublic, visitorsAtHome,
  visitorsInPublic, occupiedHomes, overcrowdedHomes, avgTier, tiers {"1","2","3"},
  avgHomeComfort, avgHomeCleanliness, avgHomeCondition, avgPublicComfort,
  avgPublicCleanliness, avgPublicCondition, furniture {beds,tables,decor},
  serviceUsage { tavernSeats, tavernSeatCapacity, clinicBeds,
  clinicBedCapacity, schoolDesks, schoolDeskCapacity, shopCounters,
  shopCounterCapacity } }`), human formatters (`interiors[...]`,
  `housing: ...`, `interiors services: ...`), `events` bucket
  `town-event.housing` (0 included), and invariant counters `invalidInteriors`
  (missing/malformed component/buildings, out-of-range values, bad tier/
  furniture), `homeOverCapacity`, `visitorsIndoorInvalid` (unknown building,
  bad `enteredTick`, missing/non-door transform/unwalkable tile) — all must be
  0 for `invariants.ok`.
- **Measured default lab** (`scripts/town-sim.ts --days 5/30 --quiet --json`,
  default seed `0x70a1d0`, 50 founders + 100 wildlife + 60 domestic, observer
  visitor attached; 2.3 baseline rows — 2.4 current runs in Headless lab;
  timings vary by machine; housing flows are identical to the 2.2 baseline
  because the passive observer issues no interaction commands):

| Run | ms/tick | Entities | Snapshot bytes | Residents / births / deaths / marriages | Home tiers (1/2/3) | Avg home comfort / cleanliness / condition | Furniture beds/tables/decor | Upgrades / furnitureBought / cleanings / repairs | Housing events | Invariants |
|---|---:|---:|---:|---|---|---|---:|---:|---:|---|
| 5 days | 2.085 | 263 (50 res + 211 animals + world + visitor) | 419,304 | 50 / 0 / 0 / 7 | 5 / 12 / 1 (avgTier 1.78) | 83.83 / 90.22 / 86.50 | 52 / 21 / 6 | 14 / 11 / 10 / 0 | 4 | all zero incl. `invalidInteraction` (101 samples) |
| 30 days | 2.93 | 242 (67 res + 173 animals + world + visitor) | 519,253 | 67 / 23 / 6 / 26 | 5 / 5 / 8 (avgTier 2.17) | 85.50 / 81.00 / 68.83 | 82 / 27 / 34 | 21 / 75 / 43 / 17 | 11 | all zero incl. `invalidInteraction` (601 samples) |

  - 5-day final needs avg hunger 68.36 / thirst 43.28 / energy 50.98 / social
    77.16 / hygiene 52.56; emotions avg fear 4.42 / joy 72.64 / anger 19.60 /
    sadness 6.50 / disgust 14.88; money conserved 2686 town + 11 external =
    2697 initial (residents 1052 / visitors 30 / market 269 / workplaces 792 /
    treasury 543); meals 707 (home 556 / purchased 92 / relief 59); purchases
    683, retailSpent 1369, wages 1109, crops 325, produced 537; public avg
    comfort 77.87 / cleanliness 83.93 / condition 85.93; indoor 50 all at home
    at day end; `interiorVisits` 0 and all interaction/visitor stats 0
    (passive observer; visitor enter/exit and interaction covered by tests).
  - 30-day final needs avg hunger 61.72 / thirst 44.00 / energy 53.63 / social
    78.09 / hygiene 59.00; emotions avg fear 5.24 / joy 73.36 / anger 49.66 /
    sadness 6.46 / disgust 35.12; population 67 (child 1 / teen 5 / adult 48 /
    elder 13), households 12, couples 26, pregnancies 3, generations
    `{0:44,1:22,2:1}`; money conserved 2451 town + 246 external = 2697
    (residents 1232 / visitors 30 / market 336 / workplaces 628 / treasury
    225); price index 1.1994; meals 4913 (home 3484 / purchased 534 / relief
    895), purchases 4119, retailSpent 8221, wages 8227, crops 2152, produced
    3001; public avg comfort 69.33 / cleanliness 78.33 / condition 66.80;
    overcrowdedHomes 0; indoor 67 at home at day end.
  - Content/first-state budget (2.5 baseline before shared-behavior metadata):
    `content` 61,674 B, map 51,903 B,
    first full state frame **387,379 B** (2.4 was 387,171 B; +208 B from
    expanded transient `TownAIStats`; perf-test ceiling 395,000 B, ~7.6 KB
    headroom; 2.3 was 58,411 B / 378,572 B / 380,000 B); 1000-tick/
    200-resident perf tests pass.
- **Client contract**: all interior/housing data is additive replicated state +
  content payloads; do not hardcode buildings, rooms, access, hours, tiers,
  furniture or effects. Join `content.interiors` with `map.buildings`/
  `content.places` by id and render local room layouts from
  `content.interiorLayouts` (`width,height,rooms`); read live per-building
  dynamic state from world `TownInteriors`, visitor `VisitorIndoor`, derive
  occupant/service loads from residents and `VisitorIndoor`, show the five
  interiors/housing `TownStats` counters (plus the 7 visitor counters in
  Visitor interaction), send `enter { buildingId }`/`exit` near/inside doors,
  and handle scoped `interior` events vs global `town-event.housing` toasts.
  Legacy servers omit these components/content/commands — hide interior/
  housing panels and tolerate missing optional fields. Full contract:
  [docs/town-interiors-housing.md](town-interiors-housing.md) §10; 2.3 adds
  `talk`/`trade`/`quest` plus visitor components/events (see Visitor
  interaction); dashboard layers 2.2/2.3/4.1 are implemented and described
  under Client contract and Town live dashboard (`clients/town` renders
  interiors/housing 84/84 CDP checks and visitor interaction live flows:
  visitor HUD/panel, 互动 talk topics/bonds/dialogue, trade/gift dialogs,
  quest board, indoor interaction bar, scoped event log, legacy fallback).

## NPC house construction (`construction.ts`, `homes.ts`, 4.12)

Code-first need-driven construction layer: persisted+replicated
`TownConstruction` world singleton (`{ nextHomeNumber: 19, lastDemandDay,
lastStartDay, totalStarted, totalCompleted, sites, completed }`),
`CONSTRUCTION_DEFS.house` (5×4 footprint on grass/meadow, map type
`construction` → `home`, tier-1 capacity 4 `home-tier-1` interior, timber 3,
laborCoins 20, laborRequired `townTicks(60)`, maxBuilders 2, names
`New Home N` / `新居 N` from 19, daily demand 07:00 check with
`headroomThreshold: 6`, overcrowded trigger, density trigger
`residents > homes * 3` (`densityResidentsPerHome: 3`), max 1 concurrent site,
work window 07:00–19:00), conserved treasury → market (`materialCoins = 3 *
timber price`) + carpentry (`laborCoins = 20`) funding with density-only
missing-kit import from external traders at wholesale price (conserved;
overcrowding-only shortfall still blocks), deterministic reachable site
placement (≤24 candidate trials), footprint forage-capacity clearing, builder
BT branch (`construction-branch`/`build-site` → activity `building`, goal
`build`, outdoor site, carpenters preferred then adults/elders, max 2),
progress (`+1` per active builder per tick in window, halfway/completed
events), completion household move (uses old-home tier capacity; prioritizes
overcrowded/full/fullest homes with the first ranked home always yielding a
non-empty mover set and never bypassing to a non-overcrowded home; whole
household if ≤4 else deterministic subset scoring up to 4 movers prioritizing
old-home minors with a parent, old-capacity relief, strict coherence and fewer
spouse/courtship splits; nuclear5 splits one parent+children, single-parent+4
uses sibling-cohort fallback, orphan minor cohorts allowed; pantry split
`floor(qty*movers/oldOccupants)` with remainder old and new pantry always
created), active construction sites excluded from non-builder brain
destination candidates (social/leisure/nearest-place/friend/comfort/shelter/
wander) and weighted non-indoor while builders use only the dedicated
`build-site` branch, dynamic home interiors/names/lists (`homes.ts`;
AI/preference validation accepts completed homes, rejects active sites; daily/
offline home upgrades hold back one 3-timber house kit under construction
pressure),
`mapDelta` start/complete broadcasts (complete includes footprint tiles; places
carry `door` + `tileX`/`tileY`; applied incrementally by clients preserving
camera/selection), history records `mapDelta` event lines (recorder applies
deltas + rebuilds meta map from baseline via `applyConstructionToMap`),
offline freeze (no progress/completion/payment/events) and restore map re-sync.

Exhaustive definitions, formulas, payloads, systems, client contract and tests:
[docs/town-construction.md](town-construction.md).

## Visitor interaction — dialogue, trade, gifts & quests (`interaction.ts`, 2.3)

Code-first visitor interaction layer: visitor wallet/inventory/standing
(`VisitorProfile`), deterministic daily quests (`VisitorQuests`), bounded
resident→visitor bonds (`ResidentVisitorBonds`, lazy-created) and transient
cooldowns (`VisitorInteractionRuntime`), plus `talk`/`trade`/`quest` commands.
All persistent state is plain JSON replicated + persisted; deterministic
fixed-tick (no wall-clock/`Math.random`), no new dependencies, no kernel or
protocol wire changes. Exhaustive schemas/formulas/events/client contract live
in the companion [docs/town-interaction.md](town-interaction.md).

### Visitor profile, inventory, standing & conservation
- `VisitorProfile` on the visitor entity (`replicated: true, persist: true`):
  `{ wallet, inventory, standing, totalEarned, totalSpent, talks, trades,
  gifts, questsCompleted }`. On join/reconnect `ensureVisitorProfile` creates
  it if missing and ensures `VisitorQuests` (`{ offersDay, offers, active,
  completedCount }`); first creation funds `VISITOR_INITIAL_WALLET = 30` coins
  **once** from `TownEconomy.externalBalance -= 30` (conserved; signed external
  may go negative; reconnect/restore does not re-fund).
- Inventory: `Partial<Record<GoodId, number>>` over the 14 goods, positive
  integer stacks canonicalized in `GOOD_IDS` order; `VISITOR_INVENTORY_MAX_STACK
  = 9` per good and `VISITOR_INVENTORY_MAX_UNITS = 24` total units. Goods enter
  only by buying venue stock and leave by selling back or gifting into the
  resident's household pantry (`TownEconomy.households[homeId].stock`).
- Standing 0..100: +1 when a new resident bond is created (first talk with
  that resident), +1 per gift, `+ rewardStanding` on quest turn-in (cap 100);
  no negative paths.
  `totalEarned` counts sells + quest rewards (not the initial grant),
  `totalSpent` counts buys, and `talks`/`trades`/`gifts`/`questsCompleted` are
  cumulative successful-action counters.
- `TownEconomy` shape is unchanged; conservation identity includes visitor
  wallets: `residents + visitors + market.cash + sum(workplace.cash) +
  treasury + externalBalance === initialMoney`, `townMoney`/`moneySupply`
  includes visitor wallets, and `MoneyAudit.visitors`, `sumVisitorWallets`,
  `computeMoneySupplyTown(..., visitorWallets = 0)` and `writeTownEconomy` keep
  accounts/`TownStats.moneySupply` in sync. The lab observer's 30-coin grant
  shifts `moneySupply` +30 / `external` −30 vs 2.2 while total stays 2697.

### Dialogue (`talk`) & resident→visitor bonds
- Deterministic contextual Chinese text bounded to `DIALOGUE_MAX_CHARS = 240`
  UTF-16 chars (slice + `…`), assembled from live resident state: role/age,
  activity/place, needs, dominant emotion + value, trait, favorite leisure
  place, skills, wallet, family (spouse/children/parents/widowed), home tier/
  comfort, dynamic friends/rival, recent memory summary, clock phase/weather,
  visitor standing/bond, active quests and current interior. Variation hash
  `hash32(seed, hashString(resident.id), hashString(visitorKey),
  hashString(topic), tick)` selects phrasing variants. Not LLM-generated; plain
  text (no HTML/markdown).
- 7 topics (`INTERACTION_TOPICS` / `content.interaction.topics`): `greet`
  (default), `work`, `family`, `town`, `mood`, `quest`, `help`
  (`INTERACTION_TOPIC_ZH` Chinese labels). Full per-topic context lives in
  [docs/town-interaction.md](town-interaction.md) §5.
- Success effects: `VisitorProfile.talks++` / `TownStats.visitorTalks++`;
  bond update below; standing +1 when a new bond is created (first talk with
  that resident, cap 100);
  resident `social` memory (importance `13 + min(5, floor(prevFamiliarity/10))
  + (topic mood|family ? 2 : 0)`, valence `clamp(6 + floor((joy-40)/10) +
  floor(standing/25) + (existingBond ? 2 : 0), -20, 30)`, summary
  `与访客<visitorKey>聊了<topicZh>`, placeId resident place / visitor building);
  small integer emotion nudge (always `joy +1`; dominant anger ≥55 + `mood` →
  anger −1; dominant sadness ≥50 + `mood|family` → sadness −1, joy +2; fear
  ≥50 + `greet` → fear −1; disgust ≥50 + `help` → disgust −1);
  `meet_residents` quest hook; scoped `dialogue` event `{ action:"talk",
  ok:true, residentId, residentName, topic, text, affinity, bond:
  {familiarity,trust,affection,talkCount}, standing, mood?, tick }`.
- `ResidentVisitorBonds` on the resident entity (`replicated: true, persist:
  true`, **lazy-created** on first successful talk/gift/turn-in):
  `{ edges: VisitorBondEdge[], lastDecayDay }`, max `VISITOR_BOND_MAX_EDGES =
  8` directed resident→visitor edges `{ visitorKey, familiarity, trust,
  affection, gifts, talkCount, lastTick }` (integer scores 0..100, stored
  sorted by `visitorKey`; `visitorKey` = `VisitorInfo.name` truncated to 24
  chars). Separate from `ResidentRelationships` (not counted in relationship
  edges/caps or daily relationship decay). Talk deltas: familiarity +3 first
  else +2; trust +2 for `family|quest|help` else +1; affection +2 when
  resident joy ≥40 or trait `socialite` else +1; `talkCount++`,
  `lastTick = tick`. Over capacity evicts the weakest **other** edge by
  `familiarity + trust + affection + min(20, talkCount) + 2*gifts` (tie older
  `lastTick`, then `visitorKey`), so the current visitor is never immediately
  forgotten.

### Trade & gifts (`trade`)
- Payload `{ action: "buy"|"sell"|"gift"|"list", goodId?, qty? (integer 1..20,
  default 1), residentId?|name? (gift), buildingId? }`. Responses are scoped
  `trade` events to the acting session (never global). Non-list actions share
  `TRADE_VISITOR_COOLDOWN_TICKS = 2` per visitor; `list` is free, read-only and
  checked before the cooldown gate. Proximity uses authoritative transforms +
  `VisitorIndoor` and logical clock (`clockForTick` + `isInteriorOpenAt`).
- Venue catalog (`TRADE_VENUE_DEFS` / `content.interaction.venues`):

  | Venue | Building (access) | Trade location | Open (game min) | Sells | Buys from visitor |
  |---|---|---|---|---|---|
  | `market` | `market` (public) | inside, open | 480–1020 (08:00–17:00) | stock above `productionReserve` | all 14 goods |
  | `shop` | `shop` (public) | inside, open | 540–1080 (09:00–18:00) | its stock (>0) | bread, vegetables, eggs, milk, fish, grain, furniture |
  | `bakery` | `bakery` (public) | inside, open | 300–840 (05:00–14:00) | its stock | grain, flour |
  | `tavern` | `tavern` (public) | inside, open | 480–1410 (08:00–23:30) | its stock | vegetables, grain, eggs |
  | `tailor` | `tailor` (public) | inside, open | 540–1050 (09:00–17:30) | its stock | wool, cloth |
  | `carpentry` | `carpentry` (staff-only) | outdoors ≤ `TRADE_DOOR_RADIUS = 2.0` tiles from door, open | 480–1020 (08:00–17:00) | its stock | timber |

  Explicit `buildingId` must map to a venue (`unknown_venue`); public venues
  require being inside that exact building (`not_inside` within door radius
  outdoors, `not_at_venue` if inside another building, `too_far` beyond 2.0
  tiles, `closed` outside hours). Carpentry rejects indoor visits
  (`not_inside`) and trades within 2.0 tiles of its door while open. Without
  `buildingId`, an indoor public venue is used (`not_at_venue` elsewhere), else
  carpentry door first, then near-public-door `not_inside`/`closed`, else
  `too_far`.
- Prices: wholesale `max(1, prices[good] - 1)`; retail `max(1,
  prices[good]) + (venueId === "shop" ? SHOP_MARKUP(1) : 0)`. No per-transaction
  price recalculation; stock/cash changes feed the existing next-day
  settlement/price adjustment. Venue account: `market` → `TownEconomy.market`;
  all others → `economy.workplaces[venueId]` (ensured if missing).
- **Buy**: available = market stock − `productionReserve` (others venue
  stock); `qty > available` → `insufficient_stock` (+`available`); total =
  retail × qty, wallet < total → `insufficient_funds`; stack + qty > 9 →
  `inventory_stack_full`; total units + qty > 24 → `inventory_full`. Success:
  venue stock −qty, venue cash +total, visitor wallet −total, inventory +qty,
  `totalSpent += total`, `trades++`; `visitorTrades++`,
  `visitorCoinsSpent += total`.
- **Sell**: venue `buys` check (`venue_does_not_buy`); visitor stock ≥ qty
  (`insufficient_items`); venue stock cap check (`venue_stock_full` + capacity/
  stock): market `max(12, round(targetStock*scale*2.5))`, shop `max(1,
  round(targetStock*scale*(furniture ? 0.4 : 0.6)))`, other workplaces
  `max(4, round(targetStock*scale*1.25))`; venue cash ≥ wholesale × qty
  (`venue_cash_low` + `availableCash`; no treasury subsidy). Success: visitor
  inventory −qty, venue stock +qty, venue cash −total, visitor wallet +total,
  `totalEarned += total`, `trades++`; `visitorTrades++`,
  `visitorCoinsEarned += total`.
- **Gift** (no money): same resident validation/reachability as talk (sleeping/
  commuting rejected; indoors resident must be in the same public building;
  outdoors ≤ `TALK_RADIUS = 2.5` tiles); inventory ≥ qty. Success: visitor
  inventory −qty; `qty` units added to `households[resident.homeId].stock`
  (conserved goods, no minting); visitor `gifts++`, standing +1 (cap 100),
  `visitorGifts++`; bond familiarity +2, trust `+1 + min(3, qty)`, affection
  `+2 + min(2, qty)`, `gifts++`; resident joy `+2 + min(3, qty)`, sadness −1
  when ≥45; `help` memory importance `20 + min(4, qty)`, valence 18, summary
  `收到访客<visitorKey>赠送的<goodZh>x<qty>`; hashed Chinese thank-you text
  (3 templates); quest hooks `deliver_goods` (matching giver + good + qty) and
  `gift_resident` (qty). Gift is not counted as a trade action.
- Buy/sell hooks: any successful buy/sell adds qty to `market_trade`; selling
  `grain` or `vegetables` at `market` adds qty to `help_farmer`.
- Failure `trade` event `{ action, ok:false, reason, tick }` plus relevant
  context (`venueId`, `buildingId`, `goodId`, `qty`, `residentId`,
  `residentName`, `available`, `capacity`, `stock`, `wallet`, `unitPrice`,
  `total`, `availableCash`, `maxStack`, `maxUnits`, `retryAfterTicks`; invalid
  payload/action failure events use `action:"trade"` with optional
  `requestedAction`). `list` returns `{ action:"list", ok:true, wallet,
  inventory, inventoryUnits, maxUnits, maxStack, standing, accessibleVenueId,
  venues:[{ id, buildingId, name, zh, requiresInside, open, sells:[{goodId,
  price, stock}], buys:[{goodId, price, stock, cap}] }], tick }`.

### Quests (`quest`)
- Payload `{ action: "list"|"accept"|"abandon"|"turnin", questId? (required
  non-list, ≤80 chars) }`. After payload/action/visitor checks, a 1-tick
  visitor cooldown (`QUEST_VISITOR_COOLDOWN_TICKS = 1`) gates all quest actions;
  successful non-list actions set `lastQuestTick`, `list` does not set it
  (same-tick `list` right after an action still returns `cooldown`).
- Offers are generated lazily when `VisitorQuests.offersDay !== day` (any valid
  quest command that passes cooldown): 3 unique templates (`QUEST_OFFER_COUNT =
  3`) shuffled with `mulberry32(hash32(seed, hashString(visitorKey), day,
  0x5157))`; living residents sorted by id then shuffled as givers (distinct
  where possible; `help_farmer` prefers a living `farmer`; `deliver_goods`
  picks from `QUEST_DELIVER_GOODS = bread, meal, vegetables, eggs, milk,
  fish`); target from `hash32(seed, hashString(visitorKey), day, index, 0x7a2)`;
  id `q<day>-<index>-<templateId>`; `rewardCoins = rewardCoinsBase +
  rewardCoinsPerTarget * target + min(4, floor(max(0, standing) / 25))`
  (standing at offer generation); `rewardStanding` per template; Chinese title/
  description stored on the offer. Offers persist in `VisitorQuests.offers`
  until accepted or replaced next day; active quests persist across days with
  no expiry and no abandon penalty.
- 7 templates (`QUEST_TEMPLATES` / `content.interaction.questTemplates`):

  | Template id | 中文 | Target | Progress hook | Reward base + per target | Standing |
  |---|---|---|---|---:|---:|
  | `deliver_goods` | 递送物资 | 1–2 units of chosen good | `trade gift` matching giver+good | 4 + 2×target | +4 |
  | `meet_residents` | 走访镇民 | 2–3 distinct residents | `talk` to distinct residents | 4 + 2×target | +3 |
  | `visit_places` | 参观公共场所 | 2 distinct public interiors | successful `enter` | 3 + 2×target | +3 |
  | `market_trade` | 集市买卖 | 2–4 units | any successful buy/sell | 3 + 1×target | +3 |
  | `help_farmer` | 帮助农夫 | 2–3 units | sell `grain`/`vegetables` at `market` | 4 + 2×target | +4 |
  | `gift_resident` | 赠送心意 | 1–2 units | any successful `gift` | 3 + 1×target | +3 |
  | `town_tour` | 小镇深度游 | 3 distinct public interiors | successful `enter` | 2 + 2×target | +4 |

- **Accept**: requires being at the quest board (standing on a `TILE_PLAZA`
  tile or indoors at `town-hall`) **or** near the giver within
  `QUEST_ACCEPT_RADIUS = 4` tiles (both outdoors, or both inside the same
  building; sleeping/commuting do not block proximity for accepting), else
  `too_far`. Max `QUEST_MAX_ACTIVE = 3` active (`too_many_active` +
  `maxActive`); unknown/already-active offer → `unknown_offer`/
  `already_active`. Success copies the offer into `active` with `progress: 0`,
  `progressIds: []`, `acceptedDay`, `acceptedTick`, removes it from `offers`,
  `TownStats.visitorQuestsAccepted++`; event `{ action:"accept", ok:true,
  quest, activeCount, tick }`.
- **Progress**: `advanceQuestProgress` runs after successful talk/trade/gift
  and from `interiors.ts` `onVisitorEnteredBuilding` after `enter` (only when
  `VisitorQuests` exists; joined visitors always have it). Progress clamps to
  target; `progressIds` keeps distinct resident/building ids for set objectives
  (`meet_residents`, `visit_places`, `town_tour`); each changed quest emits
  scoped `quest` `{ action:"progress", ok:true, questId, templateId, title,
  progress, target, ready: progress >= target, tick }`.
- **Abandon**: removes an active quest, no penalty (`not_active` failure);
  event `{ action:"abandon", ok:true, questId, activeCount, tick }`.
- **Turn-in**: requires active quest (`not_active`), `progress >= target`
  (`not_complete` + `progress`/`target`), living giver (`giver_unavailable`),
  and reachability with sleeping/commuting rejected: indoors → giver must be
  inside the same building (`resident_not_here`); outdoors → giver not indoors
  (`resident_indoors`) and within `QUEST_TURNIN_RADIUS = 3` tiles (`too_far`).
  Payment is conserved, never minted: `giverPay = min(rewardCoins,
  max(0, giver.wallet))` from `ResidentEconomy`, then `treasuryPay =
  min(rewardCoins - giverPay, max(0, economy.treasury))` from treasury;
  `totalPaid = giverPay + treasuryPay` (may be partial only if both are
  exhausted; event reports split). Visitor `wallet += totalPaid`,
  `totalEarned += totalPaid`, `questsCompleted++`, standing `+ rewardStanding`
  (cap 100); `visitorQuestsCompleted++`, `visitorCoinsEarned += totalPaid`;
  giver bond familiarity/trust/affection +4 (bounded); giver joy +4; `help`
  memory importance 26, valence 22, summary
  `访客<visitorKey>完成了委托「<title>」`; quest removed from `active`,
  `completedCount++`. Event
  `{ action:"turnin", ok:true, quest, paidCoins, paidByGiver, paidByTreasury,
  rewardStanding, standing, wallet, activeCount, completedCount, bond:
  {familiarity,trust,affection}, tick }`.
- **List**: `{ action:"list", ok:true, offers, active, completedCount,
  standing, tick }`; no proximity/board access required.
- Reason codes: `invalid_payload`, `unknown_action`, `no_session_entity`,
  `not_visitor`, `cooldown` (+`retryAfterTicks`), `already_active`,
  `unknown_offer`, `too_many_active` (+`maxActive`), `too_far`, `not_active`,
  `not_complete` (+`progress`,`target`), `giver_unavailable`,
  `resident_not_here`, `resident_indoors`, `sleeping`, `commuting`. Rejections
  do not mutate existing profiles/bonds/economy/quest progress (new visitors
  already have a profile from join; legacy worlds lazily create one on the
  first action); daily offer refresh can persist rolled offers before a later
  action rejection.

### Timed actions (`work` command, `TownWork`)

Visitors can start physical timed tasks with `work { action: "forage" | "fish"
| "cancel" }` (`games/town/work.ts`, full contract in
[`docs/town-work.md`](town-work.md)). Starting records `TownWork.working`
(`action`, `startedTick`, `endsTick`, `targetTile`, `originX`, `originY`,
optional `biome`) and **never reserves resources or grants goods early**.
At the completion tick the shared executor revalidates the live world and
settles once: `forage` consumes up to 0.25 biomass from the current forage pool
and adds 1 `vegetables`; `fish` adds 1 `fish` when a water tile is within reach.
Same-tick completions sort by `(endsTick, entityId)`, so the lowest entity id
wins contested biomass independent of command/query order. Movement intent,
displacement > 0.08 tiles, entering a building, explicit `cancel` (`cancelled`)
or offline advance (`offline`) drop the task with no yield and no biomass
deduction; inventory capacity is rechecked at completion (`hands_full`).
`TownWork` is replicated + persisted; the dashboard's visitor panel shows
progress/remaining ticks, action buttons and last result, and handles `work`
events (`started`/`completed`/`failed`/`cancelled`/`rejected`) in the log/toast.
Resident activities still use their own `busyAction`/`busyUntilTick` timers
(tracked in `docs/gap-plan.md`).

### External resident controller channel (`control`)

Authenticated sessions with the kernel `controller` role (accounts with role
`controller` or matching `CONTROLLER_TOKEN`) can claim a living resident via
`control` command: `attach` (one resident per session / one controller per
resident), `poll` (time-bounded offer + `buildObservation` snapshot),
`decide` (validated AI action or ≤4-step plan applied through
`applyAiDecision`/`applyAiPlan`, same `ResidentDirective`/`ResidentAIPlan` as
the in-server AI bridge), `release`, `status`. Operational cadence: poll
interval 60 ticks, offer TTL 120 ticks, decision TTL 180 ticks, plan step 60
ticks; `daily` mode schedules the next offer for 07:00 next day; stale,
duplicate, expired or non-controller requests are rejected and offers never
block the world. Leases/offers live in memory only and are released when the
controller disconnects (resident returns to behavior tree). Full protocol,
reasons, counters and example client: [`docs/town-control.md`](town-control.md)
(`pnpm town:controller`). Tests: `tests/town/control.test.ts`.

### Offline, AI, security, stats & lab integration
- **Offline** (`advanceTownInteractionOffline`, called from `offline.ts` after
  housing): `VisitorProfile`/`VisitorQuests` preserved untouched (no earnings,
  quest expiry/progress or offer regeneration). `ResidentVisitorBonds` decay
  with `days = min(floor((toTick - fromTick)/TOWN_TICKS_PER_DAY), OFFLINE_BOND_MAX_DAYS =
  14)`: familiarity/trust/affection `-= days` floored at 0; gifts, talkCount,
  lastTick unchanged; `lastDecayDay` set to resume day; zero-edge components
  only update `lastDecayDay`. No events, no `TownStats` changes; money/goods
  untouched; deterministic. Bonds do not decay online daily yet.
- **AI**: 2.3 added no dedicated visitor observation block; AI residents see
  interaction `social`/`help` memories through `memories.top`/`recent`/
  `important`, and resident mood/needs/relationships continue to drive
  behavior. 2.5 adds compact `relationships.visitorBonds` (top 3 by recent
  contact) and prompt guidance (see External AI brain bridge). Visitor `say`
  chat is ignored by residents.
- **Security/bounds**: every payload validated; proximity from authoritative
  transforms/`VisitorIndoor`; all command responses scoped to the acting
  session (`ctx.emitTo`); no secrets/credentials in dialogue/events/logs;
  inventory/bonds/quests/cooldown map (per-visitor talk map pruned to 16
  entries) bounded; goods/money transfers conserved through cloned economy +
  `writeTownEconomy`.
- **Stats/events/trace/lab**: 7 cumulative `TownStats` counters
  (`visitorTalks`, `visitorTrades`, `visitorGifts`,
  `visitorQuestsAccepted`, `visitorQuestsCompleted`, `visitorCoinsSpent`,
  `visitorCoinsEarned`; default 0; unchanged offline/systems; incremented only
  by successful commands). Scoped events `dialogue`/`trade`/`quest` never reach
  other sessions or the lab observer. `TownInteractionSummary` `{ visitors,
  visitorWallets, inventoryUnits, bonds, activeQuests, offers }` appears in
  observations, day metrics, trace samples and final summary;
  `TownEconomySummary.accounts.visitors = sum(visitor wallets)`; invariant
  `invalidInteraction` validates profiles (present, wallet/standing/counters/
  inventory caps+GoodIds), quests (≤3 offers/active, progress 0..target, unique
  active ids, rewards) and bonds (≤8 unique edges, 0..100 fields) and must be 0
  for `invariants.ok`; formatters print `interaction[...]`,
  `accounts[...,visitors=...]` and `invalidInteraction`. Lab observer visitor
  receives the conserved 30-coin grant (interaction summary
  `{visitors:1, visitorWallets:30, inventoryUnits:0, bonds:0, activeQuests:0,
  offers:0}`, all 7 visitor stat counters 0 since passive).
- **Measured lab & perf ceiling** (2.3 baseline; 2.4 current rows in Headless
  lab): 5 days 2.085 ms/tick, 419,304 B snapshot,
  2686 + 11 = 2697 (accounts residents 1052 / visitors 30 / market 269 /
  workplaces 792 / treasury 543); 30 days 2.93 ms/tick, 519,253 B snapshot
  (+366 B vs 2.2), 2451 + 246 = 2697, price index 1.1994; 30-day small-town
  (8 residents, no animals) 0.27 ms/tick, 89,815 B, 19 entities, accounts
  residents 1107 / visitors 30 / market 65 / workplaces 463 / treasury 446 /
  external −60, `moneySupply 2111 + external −60 = initialMoney 2051`
  conserved; all invariants 0 incl. `invalidInteraction` (101/601/601 samples).
  Content 58,411 B in 2.3 (+~3 KB vs 2.2), first full 50-resident state frame
  378,572 B (2.5 baseline: content 61,674 B before shared-behavior metadata,
  first state **387,379 B** under the 395,000 B perf-test ceiling; 2.4 was
  387,171 B); full default lab flows
  otherwise match the 2.2 baseline (passive observer).
- **Tests**: `tests/town/interaction.test.ts` 17 tests covers funding/
  conservation/reconnect, talk validation/dialogue/effects/eviction, trade
  list/venues/doors/caps/gifts, quests offers/progress/rewards/limits,
  snapshot restore/determinism, offline decay, and a 30-day small-town lab;
  `tests/town/lifecycle.test.ts` catalog expectation includes
  `quest`/`talk`/`trade`; `tests/town/wellbeing.test.ts` had a test-only timeout
  bump 15s→30s for its 7-day 24-resident regression (assertions unchanged).
  Counts at this change: `tests/town` 25 files; full suite **101 files / 1014
  tests** (typecheck/build/sdk:check pass).

## Seasons, hazards, health & security (`hazards.ts`, `health.ts`, `security.ts`, 2.4)

Code-first 2.4 layer: deterministic 32-day four-season calendar with seasonal
weather/temperature and extreme-weather hazards, resident health/illness/
clinic treatment and illness mortality, and town security/guard incidents.
Exhaustive formulas/tables/client contract live in the companion
[docs/town-hazards.md](town-hazards.md). No new dependencies, no new entity
kinds and all state is plain JSON in replicated+persisted components:
`TownHazards`, `TownHealth`, `TownSecurity` (world singletons) and
`ResidentHealth` (resident). `TownWeather` remains `{ kind }`; existing
component/event shapes stay additive-compatible. `TownStats` gains 10 counters
(`hazards`, `hazardDays`, `illnesses`, `recoveries`, `illnessDeaths`,
`clinicVisits`, `incidents`, `incidentsResolved`, `incidentsPrevented`,
`patrols`), `MemoryKind` gains `illness`, `recovery`, `clinic`, `hazard`,
`incident`, and `content` gains additive 2.4 metadata (see Components/Content).

### Calendar, seasons, weather & temperature

- **32-day year = 4 seasons × 8 days** (`SEASON_DAYS = 8`,
  `SEASONS_PER_YEAR = 4`, `YEAR_DAYS = 32`; `seasonForDay`, `yearForDay`,
  `dayOfSeasonForDay`): days 1–8 spring, 9–16 summer, 17–24 autumn, 25–32
  winter; 33+ is year 2. The weekday/weekend cycle is unchanged and independent.
- **Seasonal weather** (`weatherForTick`, 300-tick segments, day-1 segment 0
  always clear) uses per-season weights while preserving the original day-1
  spring schedule/tests exactly:

  | Season | clear | overcast | rain | storm |
  |---|---:|---:|---:|---:|
  | spring | 0.47 | 0.25 | 0.18 | 0.10 |
  | summer | 0.54 | 0.16 | 0.12 | 0.18 |
  | autumn | 0.42 | 0.26 | 0.22 | 0.10 |
  | winter | 0.34 | 0.30 | 0.14 | 0.22 |

- **Temperature** (`computeTemperature(day, weather, hazard, phase)`):
  `base[season]` (spring 16, summer 28, autumn 14, winter 2 °C) + weather
  (`clear +2`, `overcast -1`, `rain -3`, `storm -5`) + phase (`day +2`,
  `night -4`, dawn/dusk 0) + active hazard `tempOffsetPerSeverity * severity`
  (`heatwave +7`, `drought +5`, `coldsnap -8`, `flood -3`), rounded and clamped
  `-20..45` °C. Bands: `<= -5 freezing`, `<= 5 cold`, `<= 14 cool`, `<= 22
  mild`, `<= 29 warm`, `<= 36 hot`, `> 36 scorching`.
- **Seasonal ecology**: crops use `SEASON_CROP_GROWTH` (spring 1.0, summer
  1.15, autumn 0.95, winter 0.5) in `advanceCropsDay` and `seasonYieldFactor =
  0.85 + 0.3 * factor`; forage daily regrowth uses `SEASON_FORAGE_REGROWTH`
  (spring 1.1, summer 1.05, autumn 0.9, winter 0.5) multiplied by the weather
  factor and any active hazard's `forageRegrowthFactor` (`ecologySystem`).
  Existing single-day weather/skill crop comparisons are unchanged.

### Hazards (`TownHazards`)

`TownHazards = { season, year, dayOfSeason, temperature, temperatureBand,
activeHazard: { kind, severity: 1|2|3, startDay, endDay } | null,
lastHazardDay, lastHazardEndDay, lastDailyDay }`. `createHazardsSystem` syncs
calendar/temperature/band every tick (writing only on change; emits
`town-season` on season/year change), expires a hazard as soon as
`clock.day > endDay` (recording `lastHazardEndDay` and emitting `town-hazard`
end), and runs a deterministic daily pass at/after `HAZARD_DAILY_MINUTE = 420`
(07:00): roll a new hazard if eligible, apply one day of stress while active,
increment `TownStats.hazards` (start) and `TownStats.hazardDays` (each active
hazard day), and emit bounded events/memories.

| Kind | Seasons | Temp offset/sev | Crop health loss/sev | Crop growth loss/sev | Forage loss/day/sev | Forage regrowth × | Market spoil/sev |
|---|---|---:|---:|---:|---:|---:|---:|
| `heatwave` | summer | +7 °C | 5 | 5 | 2% | 0.85 | 1 |
| `drought` | summer | +5 °C | 4 | 8 | 5% | 0.45 | 1 |
| `coldsnap` | winter | -8 °C | 6 | 16 | 3% | 0.55 | 0 |
| `flood` | spring, autumn | -3 °C | 12 | 18 | 4% | 0.75 | 2 |

- **Scheduling** (`rollHazardForDay(seed, day, lastHazardEndDay)`): no start on
  days 1–2 (`HAZARD_GRACE_DAYS = 2`); no start while active or within
  `HAZARD_COOLDOWN_DAYS = 1` hazard-free day after `lastHazardEndDay`; per-season
  daily probabilities `SEASON_HAZARD_TABLE`: spring `flood 0.055`, summer
  `heatwave 0.075 + drought 0.045`, autumn `flood 0.06`, winter `coldsnap 0.10`;
  roll `hash32(seed, day, 0x4a2a) / 2^32 < seasonTotal` selects weighted kind;
  severity `1 + hash32(seed, day, 0x5e7) % 3`; duration
  `1 + hash32(seed, day, 0xd002) % 3` days (1–3); `endDay = startDay +
  duration - 1`. `lastHazardDay` tracks the latest start.
- **Daily stress** (`applyHazardDayEffects`, called in `hazardsSystem` at 07:00
  before ecology/economy): plotted crop health loses
  `cropHealthLossPerSeverity * severity` clamped at `CROP_HEALTH_FLOOR = 30`
  (rounded); non-ripe crop growth loses `cropGrowthLossPerSeverity * severity`
  clamped `0..100` (ripe crops take health damage only, never un-ripen); every
  forage biome biomass × `(1 - forageLossPerSeverity * severity)` rounded to 3
  decimals (plus reduced regrowth while active); each perishable market good
  (`vegetables, eggs, milk, fish, bread, meal`) loses up to
  `marketSpoilPerSeverity * severity` units from market stock (goods only, no
  coin movement).
- **Events/memories**: `town-hazard` global event on start/end (see Events);
  `town-event.hazard` (cooldown 120, budget-bounded); hazard start records one
  bounded `hazard` memory per existing resident (importance `20 + 6*severity`,
  valence `-12 - 6*severity`, placeId home).
- **Needs/emotions/shelter**: `residentSystem` feeds `temperatureBand` and
  hazard kind into `updateNeeds`/`updateResidentEmotions` (cold/freezing outdoors
  drains energy, coldsnap extra energy/hygiene; hot/scorching extra thirst and
  awake energy drain; heatwave/drought extra thirst; flood hygiene drain; indoor
  home comfort mitigates exposure). Emotions add outdoor cold heat sadness/fear
  or hot anger/fear/joy loss, outdoor hazard fear/sadness, indoor comfortable
  home relief while a hazard is active. The behavior tree's
  `isHarshEnvironment(weather, hazard, temperatureBand)` treats rain/storm,
  active hazard **or** freezing/scorching as harsh, triggering the existing
  indoor shelter venue logic for non-indoor schedules; the `shelter` event
  payload gains optional `hazard` kind.

### Health, illness & clinic (`ResidentHealth`, `TownHealth`)

`ResidentHealth = { health: 1..100, immunity: 0..100, illness:
{ kind: "cold"|"flu"|"heatstroke"|"foodborne"|"injury", severity: 1|2|3,
startDay, symptomDay, endDay, treated, treatmentDay } | null, lastCheckDay,
lastClinicDay }`; `TownHealth = { lastDailyDay, lastOnsetDay }` (world
bookkeeping). New residents (founders/births) spawn with `health = 100`,
deterministic `immunity = 40 + hash32(seed, idHash, 0x4ea1) % 16` (40..55),
`illness = null`, `lastClinicDay = 0`, `lastCheckDay = day`. There is no separate persisted illness state/incubation/
infectious field: status is derived from the day against `symptomDay`/`endDay`
(`isSymptomatic` = `day >= symptomDay && day <= endDay`, `isIncubating` =
`day < symptomDay`; contact factor 1 symptomatic / 0.5 incubating / 0 ended).
`createHealthSystem` ensures components and at 07:00 (`HEALTH_DAILY_MINUTE =
420`) runs `runDailyHealthPass` once per day:

1. **Progress existing illness** (`day >= endDay` recovery; else symptomatic
   if `day >= symptomDay`; else incubating):
   - Recovery: clear illness, `health += 8 + 2*severity` (clamp 1..100),
     `immunity += 25` (clamp 100), `TownStats.recoveries++`, `recovery` memory,
     emotion relief (joy +4/sadness −3/fear −2), and a deterministic housemate
     bond boost (patient familiarity +1/trust +2/affection +2; helper +1/+1/+1).
   - Symptomatic drain: `round(base[severity] * ageVulnerability * (treated ?
     0.4 : 1))` with base `{1:3, 2:8, 3:16}`, minimum 1; age vulnerability child
     1.25, teen 1.05, adult 1, elder 1.25; health can reach 0 before death.
     Symptom onset records an `illness` memory (same-day at onset, delayed on
     the first symptomatic day). Incubating days have no drain and give +1
     immunity on even days.
   - Death check: `health <= 0` **or** severe untreated illness (`severity ===
     3`, `!treated`, `health <= 35`, hash32(seed, day, eid, 0xdead)/2^32 < 0.5).
     Death calls `human-system.handleResidentIllnessDeath`: same grief/estate/
     widow/parent-child/home-inheritance/job-succession path as old-age death,
     increments `residentDeaths` and `illnessDeaths` (not
     `residentOldAgeDeaths`), and emits `resident-died` with `cause: "illness"`
     (cooldown 10).
   - Healthy residents recover `+2 health/day` up to 100 and lose 1 immunity on
     even days down to floor 35.
2. **New illnesses** (only `day > HEALTH_GRACE_DAYS = 2`; suppressed when active
   sick count ≥ `max(1, floor(living * 0.18))`; at most
   `max(1, ceil(living * 0.06))` new onsets/day):
   - Base risk `0.0045 × ageFactor × immunityFactor
     clamp(1.15 - immunity/200, 0.6, 1.15) × hygieneFactor (1.35 if hygiene <
     35) × seasonFactor` (spring 1.0, summer 0.75, autumn 1.15, winter 1.6);
     ageFactor is the same vulnerability (child/elder 1.25, teen 1.05, adult 1).
   - Hazard exposure risk: heatwave `0.018 * severity * exposure` and drought
     `0.008 * severity * exposure` → `heatstroke`; coldsnap `0.016 * severity *
     exposure` → `cold`; flood `0.014 * severity * exposure` → `injury`.
     Exposure is `2.2` for outdoor-work roles; otherwise `1.2` outdoors, `0.6`
     indoors, and `0.35` indoors when home comfort ≥ 70.
   - Contact transmission: each contagious resident contributes factor `1`
     symptomatic / `0.5` incubating; household `0.024`, same workplace worker
     `0.012`, same occupied indoor place `0.010` (×1.3 if target hygiene < 40);
     total contact risk capped `0.25` then multiplied by
     `max(0.7, 1.2 - immunity/250)`.
   - Total chance capped `0.35`, roll `hash32(seed, day, eid, 0x111)/2^32`.
     Kind: 60% contact source, else 65% hazard hint when present, else seasonal
     roll (winter flu/cold, autumn cold/flu/foodborne, summer foodborne/cold/
     heatstroke, spring cold/foodborne/flu). Severity roll `%100 <68` mild,
     `<94` moderate, else severe. Symptom delay 1 day when
     `hash32(... 0x666) % 3 === 0`, else same day. Duration
     `min(4, baseDurationDays + severity - 1)` (`cold 2, flu 3, heatstroke 1,
     foodborne 1, injury 2`), `endDay = symptomDay + duration - 1`. Onset
     immediately drops health by 2 (severity 1) or 4 (severity 2–3), adds
     `TownStats.illnesses += newOnsets`, and when any onset/recovery/death
     occurred that day a bounded `illness` summary event (`cooldown 60`)
     reports `{ day, newOnsets, recoveries, deaths, kinds }`.
3. **Symptoms & behavior**: symptomatic residents' needs/emotions are modified
   each tick (energy recovery/drain slowed, awake hygiene lower, sadness/fear/
   anger up, joy down; treated halves the discomfort). The behavior tree runs
   `illness-clinic` then `illness-rest` after urgent needs/fear and before
   work/school: `needsClinicVisit` requires a symptomatic untreated illness, a
   living doctor (`hasLivingDoctor`, doctor health > 15), and either already
   resting/sleeping at `clinic` or the clinic open (08:00–18:00 daily) with
   `severity >= 2 || day > symptomDay`; otherwise any symptomatic resident rests
   at home (`rest`/`resting`).
4. **Clinic treatment** (`createHealthSystem`, every 20 ticks): a symptomatic
   untreated resident resting/sleeping at `clinic` with a living doctor and
   fewer than `CLINIC_DAILY_CAPACITY = 3` treatments that day is treated by the
   best living doctor by `care` skill. Fee `CLINIC_TREATMENT_FEE = 2`: if the
   patient wallet ≥ 2 it pays 2 to treasury (`totalSpent += 2`, conserved);
   otherwise free civic care. Treatment sets `treated = true`,
   `treatmentDay = day`, reduces `endDay` by `1 + (care >= 50 ? 1 : 0)` (min
   `day + 1`), restores `clamp(4 + round(care/25), 4, 8)` health, marks
   `lastClinicDay`, records patient `clinic` memory + emotion relief, updates
   patient→doctor relationship, records doctor `clinic` memory + emotion,
   practices doctor `care` (`12 + 8*severity` hundredths; level-ups counted),
   increments `TownStats.clinicVisits`, and emits `town-event.clinic` (cooldown
   30) `{ day, treated, fee, doctorId }`.

### Security & guard incidents (`TownSecurity`)

`TownSecurity = { lastDailyDay, securityLevel: 0..100 (starts 70),
activeIncident: SecurityIncident|null, lastIncident: SecurityIncident|null,
lastIncidentDay, cooldownUntilDay, patrols }`; `SecurityIncident = { id, kind:
"theft"|"dispute"|"accident"|"predator_sighting", day, placeId, severity: 1..3,
status: "pending"|"resolved"|"prevented"|"unresolved", victimId, otherId,
responderId, reportedTick, resolveTick, resolvedTick, lossCoins,
injuryHealthLoss }`.

- **Guard coverage** (`guardCoveragePreview`): living guards with health > 15;
  `onDuty` = guards working at `guard-post`; `avgSkill` = mean `guarding` level;
  `preventChance = clamp(onDuty*0.15 + avgSkill/400 + (securityLevel-50)/500,
  0, 0.55)`.
- **Daily incident roll** (`runDailySecurityRoll` at `SECURITY_INCIDENT_MINUTE =
  1080`, 18:00, once per day when no incident is active and
  `day > SECURITY_GRACE_DAYS = 2`, not before `cooldownUntilDay`):
  `chance = 0.16 × (weekend ? 1.1 : 1) + rain 0.02 / storm 0.04 + winter 0.02
  + hazard 0.02 + min(0.05, crowded/300)`, where `crowded` counts residents in
  `tavern/market/plaza/shop`; multiplied by `1 - min(0.65, onDuty*0.12 +
  avgSkill/500)`, clamped `0.02..0.4`; roll `hash32(seed, day, 0x1d1d)/2^32`.
  Place is one of `market, tavern, shop, plaza, bakery, farm-field, orchard`
  (`hash32(seed, day, 0x91ac) % 7`); kind from place/season/weather/hazard
  (`incidentKindForDay`): tavern dispute/theft, market/shop theft/dispute/
  accident, plaza dispute/accident, bakery accident/theft, farm-field/orchard
  predator sighting/accident (edge risk rises in winter/autumn/storm/rain/
  hazard). Participants: theft targets wealthiest resident (tie id); dispute
  picks two distinct adults/teens (fallback all residents); accident picks
  someone at the place else deterministic resident; predator sighting picks
  rural workers (`farm-field`/`stable`/`riverbank` or farmer/stablehand) first;
  severity `1 + hash32(seed, day, 0x5e7, 0x1d) % 3`.
- Every generated incident increments `TownStats.incidents` (including
  prevented) and sets cooldown `cooldownUntilDay = max(old, day + 4)`. Prevention
  roll `hash32(seed, day, 0x9e1)/2^32 < preventChance` with a living guard →
  incident finalized `prevented` immediately: `securityLevel +3`, `patrols`
  (both `TownSecurity.patrols` and `TownStats.patrols`), `incidentsResolved++`,
  `incidentsPrevented++`, guard skill/memory/emotion and outcome effects, and an
  immediate `town-event.incident` (cooldown 60). Otherwise `activeIncident` is
  pending with `resolveTick = tick + SECURITY_RESPONSE_TICKS (60)` and a
  `town-event.security` report (cooldown 60).
- **Resolution** (per tick once `tick >= resolveTick`): the best living guard
  (highest guarding skill, on-duty tie-break, id) responds; if none, status is
  `unresolved`. Success chance `clamp(0.55 + skill/250 + (onDuty ? 0.15 : 0) +
  (securityLevel-50)/400 - severity*0.08, 0.2, 0.95)`, roll
  `hash32(seed, incident.day, hashString(incident.id), 0x7e5)/2^32`. Success →
  `resolved`, else `unresolved`; `securityLevel +2` / `-4`; guard response
  increments `patrols`, practices `guarding` (`12 + 6*severity` hundredths,
  level-ups counted), records `incident` memory and gets a small emotion nudge.
  Finalization sets `activeIncident = null`, `lastIncident`,
  `lastIncidentDay`, `resolvedTick`, and emits `town-event.incident` (cooldown
  60).
- **Outcomes** (bounded): `theft` unresolved → victim wallet loses
  `min(wallet, min(3, 1+severity))` and `TownEconomy.externalBalance += loss`
  (thief escaped; total `townMoney + externalBalance` conserved, `moneySupply`
  refreshed; `lossCoins` recorded); resolved/prevented theft → no loss, victim
  relationship to responding guard strengthens (fam +4/trust +4/aff +2).
  `dispute` → both participants anger +4 (resolved/prevented) or +8
  (unresolved), joy −3, fear +2, relationship familiarity +2 and `conflict +4`
  or `+8`, `incident` memories; no money. `accident` → victim loses health
  `severity` (resolved/prevented) or `severity*2+2` (unresolved), capped 8 and
  floor 1, `injuryHealthLoss` recorded, fear/sadness up; `incident` memory.
  `predator_sighting` → victim fear/sadness up (stronger unresolved), `incident`
  memory; no health/money. Guard response records an `incident` memory
  (importance 34 prevented / 38 otherwise; valence −10 unresolved / +18), and
  victims/participants record bounded `incident` memories. `town-event.incident`
  payload carries `day, incidentId, incident (kind), placeId, severity, status,
  responderId, victimId, otherId, lossCoins, injuryHealthLoss`.

### Systems order (deterministic)

`createTownSystems` order is verified against HEAD:

1. `clockSystem` — resets event budget/`TownAIStats`, `TownClock`/`TownWeather`,
   day/phase/weather events.
2. `hazardsSystem` (`hazards.ts`) — every-tick season/temperature/band sync,
   daily 07:00 hazard expiry/roll/stress/stats/events/memories.
3. `ecologySystem` — `createLocalEcologySystem` wrapper: 240 wake slots/day
   update local soil/plant patches and rebuild the derived `TownForage`
   summary (see Local ecology above).
4. `humanLifecycleSystem` — 06:00 aging/stage/marriage/birth/old-age death/
   succession; also exports `handleResidentIllnessDeath`.
5. `healthSystem` (`health.ts`) — every-20-tick clinic treatment checks and
   daily 07:00 health pass (illness progression/recovery/deaths/onsets/stats/
   events).
6. `societySystem` — memory/relationship/skill daily and per-tick practice.
7. `securitySystem` (`security.ts`) — pending incident resolution when due and
   daily 18:00 incident roll/prevention.
8. `aiPlanSystem` (`createAiPlanSystem` from `ai.ts`, 2.5) — advances/expires
   `ResidentAIPlan` steps in simulation tick time before residents (duration/
   target validation/expired/mismatched directive triggers next step, fresh
   `ResidentDirective` per step, `planSteps`/`planCompletions`, clears to BT
   when exhausted; no-op scan when no plans exist).
9. `residentSystem` — needs/emotions/BT movement; receives hazard/temperature/
   health context and clinic availability; symptom rest/clinic behavior.
10. `economySystem` — work accrual + daily settlement with 4-season crops and
    seasonal weather.
11. `interiorsSystem` — daily housing pass + deferred `housing` event.
12. `animalSystem` — shared animal base behaviors, local foraging/patch switching, lifecycle/birth/death/predation.
13. `visitorSystem` — visitor movement (skip `VisitorIndoor`).

### AI, offline, lab, client & tests (2.4)

- **AI** (`ai.ts`): top-level observation adds `season, year, dayOfSeason,
  temperature, temperatureBand, hazard: {kind, severity, startDay, endDay} |
  null`; resident adds `health, immunity, ill, illnessKind, illnessSeverity,
  illnessTreated, symptomatic`; top-level `security: { level, activeIncident
  (kind|null) }`. Missing components use safe defaults (spring/year 1/day 1,
  16 °C mild, no hazard; health 100/immunity 45; security level 70/no active).
  `TOWN_AI_SYSTEM_PROMPT` adds guidance to shelter indoors during hazards/extreme
  temperatures and to rest at home/visit the clinic when symptomatic, avoid
  work/outdoor exertion while severely ill. 2.5 extends the observation with
  `hazardDaysRemaining`, `security.incident` (active incident details) and
  `security.guards` (`count, onDuty, preventChance`), plus the 2.5 memories/
  bonds/venues/directive/plan fields and prompt guidance (see External AI
  brain bridge).
- **Offline** (`advanceTownOffline` after clock/weather sync):
  `advanceTownHazardsOffline` syncs calendar/temperature/band, clears an active
  hazard whose `endDay` passed (updating `lastHazardEndDay`), advances
  `lastDailyDay`; no new hazards, crop/forage/market stress, stats, events or
  memories. `advanceTownHealthOffline` caps at `OFFLINE_HEALTH_MAX_DAYS = 3`
  whole days: existing illness clears if its `endDay` passed on resume day
  (`health +8`, `immunity +25`), otherwise loses
  `min(10, daysApplied*severity*2)` health (treated: ceil half) floored at 1;
  healthy residents gain `daysApplied*2` health (max 100); `lastCheckDay`/
  `TownHealth.lastDailyDay` advance; no new illnesses/deaths/stats/events/
  memories. `advanceTownSecurityOffline` caps at `OFFLINE_SECURITY_MAX_DAYS =
  3`: a pending incident finalizes abstractly (guard → resolved +2, else
  unresolved −2; no money loss/injury; patrol increment when guard), and
  simplified daily rolls update `lastIncident`/level/cooldown/patrols only; no
  stats, events, memories, wallet/money movement or injuries. Zero-length
  advance is a no-op; offline tests keep wallets and `TownStats` byte-identical.
- **Events/stats** (all bounded; exact payloads in Events table): new global
  events `town-season`, `town-hazard`; new `town-event` kinds `hazard`
  (cooldown 120), `illness` (60), `clinic` (30), `security` (60), `incident`
  (60); `resident-died` gains `cause: "illness"`; `shelter` payload gains
  optional `hazard`. 10 new `TownStats` counters listed above.
- **Lab/trace/invariants** (`scripts/town-sim.ts`): day metrics, summary and
  trace samples add `environment` (`season, year, dayOfSeason, temperature,
  temperatureBand, hazard, hazardsStarted, hazardDays`), `health` (`avgHealth,
  minHealth, maxHealth, avgImmunity, sick, symptomatic, incubating, illnesses,
  recoveries, illnessDeaths, clinicVisits`) and `security` (`level,
  activeIncident, lastIncident, lastIncidentDay, cooldownUntilDay, patrols,
  incidents, resolved, prevented`); `TownResidentSample` adds `health,
  immunity, illnessKind, illnessSeverity, illnessTreated, symptomatic`; trace
  samples add top-level `season, year, dayOfSeason, temperature,
  temperatureBand, hazard, healthAvg, sickCount, securityLevel,
  activeIncidentKind` plus cloned `environment/health/security` (`TOWN_TRACE_VERSION`
  stays 1, additive). Event counters add `town-hazard`, `town-season` and
  `town-event.{hazard,illness,clinic,incident,security}`. Invariants add
  `invalidHazards`, `invalidHealth` and `invalidSecurity` (all included in
  `invariants.ok`); formatters append `env[...]`, `health[...]`, `security[...]`
  and summary lines.
- **Measured default lab** (seed `0x70a1d0`, 50 residents + 100 wildlife + 60
  domestic; measured on final 2.4 code, timings vary by machine):
  - 5 days (12,000 ticks): **2.347 ms/tick**, snapshot **425,201 B**, 263
    entities, spring year 1 day 6, 14 °C cool, no hazard (0 starts/0 days),
    health avg 100 / 0 sick / 0 illnesses / 0 recoveries / 0 illness deaths / 0
    clinic visits, security level 70 / 0 incidents, `moneySupply 2686 +
    external 11 = 2697` conserved, invariants ok (101 samples, all counters 0).
  - 30 days (72,000 ticks): **2.72 ms/tick**, snapshot **525,162 B**, 245
    entities (65 residents, 178 animals, world + visitor), winter year 1 day 7,
    -5 °C freezing, no active hazard (2 starts / 6 hazard days: day 8 flood 3
    days, day 15 drought severity 3 3 days), health avg 99.89 (min 95), 2 sick,
    14 illnesses / 11 recoveries / 0 illness deaths / 5 clinic visits, security
    level 77, 3 incidents / 3 resolved (1 prevented) / 3 patrols, last day 24
    accident@orchard resolved, `moneySupply 2286 + external 411 = 2697`
    conserved, invariants ok (601 samples, all counters 0). 30-day population
    65 (21 births, 6 old-age deaths, 0 illness deaths, 26 marriages), all
    worker roles staffed, final needs hunger 61.23/24/81, thirst 42.98/23/67,
    energy 45.32/20/100, social 79.69/7/98, hygiene 62.52/32/98 (avg/min/max),
    emotions fear 4.43/0/21, joy 71.09/53/99, anger 46.98/17/69, sadness
    10.83/0/37, disgust 31.37/3/39; ledger conserved with external movements
    only from trade/theft. A 32-day small-town run (16 residents, 0 animals,
    ~40 s in the new test) observes all four seasons, hazards, illnesses/
    recoveries and incidents with all invariants zero.
  - Perf ceiling: `tests/town/perf.test.ts` first-state bound raised 380 KB →
    **395,000 B**; measured first full state **387,171 B** at 50 residents in
    2.4 (+8.6 KB: 3 world singletons, 50 `ResidentHealth`, content metadata;
    1000-tick snapshot remains < 400,000 B). 2.5 measures **387,379 B** (+208 B
    from expanded transient `TownAIStats`). Content payload **61,674 B** in
    2.4/2.5 before shared-behavior metadata.
- **Tests**: new `tests/town/hazards-health-security.test.ts` (17 tests) covers
  calendar/season cycle and day-1 weather, hazard schedule/grace/cooldown/
  window/expiry, day-8 flood stress + snapshot/restore, pure hazard damage
  determinism/conservation, heatwave shelter behavior, illness recovery/
  immunity/memory/stats, severe untreated death/estate/roles, clinic fee/
  treated/care/capacity/conservation, household contact/bounded onsets,
  symptomatic rest/clinic behavior, security prevention/resolution effects,
  unresolved theft external conservation, conservative offline behavior, AI
  observation fields, content metadata, deterministic forced state, and the
  32-day small-town lab. Counts at this change: `tests/town` **25 files**;
  full suite **101 files / 1014 tests** (typecheck/build/sdk:check pass).
  `perf.test.ts` updated to the
  395 KB ceiling; `tests/town-sim.test.ts` checks the new fields/formatters/
  resident health/invariants.
- **Client contract & UI (implemented)**: all 2.4 state is replicated plain
  JSON and content metadata is additive. Observer (`clients/observer`) renders
  environment/health/security cards + 6 linked charts + season/hazard band
  rows (98 CDP assertions; `docs/evolution-trace.md`). Town dashboard
  (`clients/town`) renders: topbar `#hud-env-chip`/`#hud-env-details`
  (season/day/year, °C + band 严寒/寒冷/凉爽/温和/暖和/炎热/酷热, active hazard
  pill), persistent `#hazard-banner`; resident `#det-health-section` (health
  status 健康/康复中/潜伏期/患病/患病（已治疗）, progression/expected recovery,
  immunity bar, last clinic day, symptom note), roster `.sick-chip`
  (`病/潜/治`), sick map ring + `✚`, clinic pulse + `诊疗 N`, hazard tint;
  evolution-panel `#evo-env-details` with environment/hazard/clinic cards,
  live health aggregates (avg/min, symptomatic/incubating/treated/avg
  immunity/low-health), security level/label/active+last incident details/
  incidents-resolved-prevented-patrols, `#env-warnings` thresholds (level <50
  warn / <30 critical, active incident, sick ≥ max(2,ceil(count×0.1)) or
  severe>0, low health <35 or avg <70), 3 sparklines `#env-temp-spark`/
  `#env-health-spark`/`#env-security-spark` (0.6 s, 48 pts); event rendering
  for `town-season`, `town-hazard` start/end (dedupe paired `town-event.hazard`),
  `town-event.{hazard,illness,clinic,security,incident}` with Chinese tags,
  `resident-died` cause illness → `因病逝世`, `shelter` hazard suffix, new
  memory-kind labels. Dashboard verification: live clean-HEAD server hazard
  HUD vs probe, synthetic modern fixture 65/65, legacy 0-error fallback, 33/33
  regression/mobile/a11y checks, 0 JS errors; screenshot
  `docs/screenshots/town-hazards.png`. No new client commands required.
- **Limitations**: hazards/temperature are town-wide bands (not per-tile
  weather or buildings); 4 hazard kinds/severity 1–3, crop stress floors at 30
  (no crop destruction), market spoilage affects perishable stock only; offline
  starts no new hazards and applies no crop/forage/market stress. Illness is one
  active episode per resident; contagion is a daily probabilistic hash model
  across household/workplace/shared-indoor contacts (not individual pathogens/
  continuous exposure); clinic treatment is daily-capacity 3, requires a living
  doctor, has a fixed 2-coin conserved fee (or free civic care) and no medicine
  good/clothing inventory; accidents apply direct health loss rather than an
  `injury` episode; security incidents are abstract town events (no physical
  culprit/movement/jail); only unresolved theft moves money (to the external
  counterparty, conserved); offline security is bookkeeping-only with no money
  or injury movement.

## Animals (`planner.ts`, `systems.ts`, `content.ts`, `foraging.ts`)

Default total 160 (100 wild + 60 domestic). Counts for arbitrary
`wildlifeCount`/`domesticCount` are allocated proportionally to the base counts
by largest remainder with stable species-order tie-break
(`allocateSpeciesCounts`). Entity kind = species name; all animals use the same
`"default"` space.

### Shared base behaviors

All 11 species execute the same six base behaviors — `rest`, `forage`, `move`,
`flee`, `pursue`, `social` (`ANIMAL_BASE_BEHAVIORS` / `AnimalBaseBehavior`):
species differences live only in the `SPECIES_FORAGE_DEFS` parameter tables
and wire labels, never in per-species behavior code. Wire/trace
`AnimalState.behavior` keeps the 11 legacy labels; the pure mapping
(`ANIMAL_ACTIVITY_LABEL_BASE`, `baseBehaviorForLabel`, `behaviorLabelForBase`,
mirrored by the town dashboard's hover/detail derivation) is:

| Base behavior | Existing wire labels | Gait / motion | Notes |
|---|---|---|---|
| `rest` | `resting`, `sleeping` | walk/stationary | `sleeping` used on inactive cycles for cat/bird/dog; bad disliked weather moves to cover when available |
| `forage` | `grazing`, `pecking`, `eating` | walk | `eating` is the species `forageLabel` for fox/wolf/dog/cat: dogs/cats show `eating` when scavenging at `satiety < 20`, predators (no forage biomes) show `eating` as their post-catch feeding label; others use `grazing`/`pecking` |
| `move` | `wandering`, `patrolling` | walk | ordinary destination travel / patrol; dog's move label is `patrolling` |
| `flee` | `fleeing` | **run** | fear/flee path uses `runSpeed` |
| `pursue` | `hunting` | **run** | predator chase uses `runSpeed` |
| `social` | `following`, `herding` | walk | dog owner-follow and juvenile mother-follow use `following`; herd/companion label per species (`herding` or `following`) |

At bout expiry the shared activity budget chooses `forage`, `rest`, `move`
or `social` (with species parameter weights × heritable strategy biases, satiety
factors, `animalRestChance`, cycle, weather and sociability — see below); an
in-progress move/forage path is not re-rolled until arrival, dogs/juveniles
override to follow owner/mother when farther than ~2.2 tiles, and hungry
predators (`satiety < 65`) override to roam toward the nearest available prey.
`fleeing` and `hunting` always use `runSpeed`; all other behavior uses
`walkSpeed` (plus speed-gene/age/satiety/hydro multipliers; see Locomotion).

### Finite local patches & patch switching

`TownEcology.plantBiomass` is per-tile finite (see Local ecology above). Each
foraging tick consumes the species-sized local patch around the animal's tile:
`grazeLocalPatch(..., strategy.patchRadius)` (`patchRadius`: 0 = current tile
only, 1 = 3×3 Chebyshev for deer/cow/sheep/horse), preferring closer live
tiles, preserving `ECOLOGY_GRAZING_RESERVE = 0.08`, and scaling biomass
consumption by species `intakeScale` (`forageIntakePerTick` in `lifecycle.ts`:
rabbit 1.6×, bird 1.8×, chicken 1×, deer 2.2×, sheep 2.8×, cow 3×, horse
3.2×; predators/pets 1×). Satiety gain uses the steepened foraging-locus
response `biomass × (0.45 + 1.15*foraging) × (1.1 - 0.25*metabolism) × 1.35`;
the steeper response keeps low-foraging phenotypes selected under finite
patches while high-foraging phenotypes sustain active patch switching, and
rabbit/bird `intakeScale` offsets local-patch travel overhead. `FORAGE_START_FRACTION = 0.65`
sets initial standing biomass; species thresholds stay at least 0.05 below it
even at high foraging (small foragers chicken/bird/rabbit at least 0.15 below),
so fresh patches are not abandoned immediately.

When a hungry forager's local patch ratio (`localForagePatchRatio`: edible
biome standing biomass / capacity within `patchRadius`) falls at/below its
species+strategy `depletionThreshold` while `satiety < satietyTarget` (checked
every tick; not while sleeping/fleeing/hunting and only when
`ctx.tick >= (AnimalMotion.nextForageSearchTick ?? 0)`), the animal
immediately switches patch (`isLocalForagePatchDepleted` /
`findNearbyLiveForageTile` in `foraging.ts`):

- **Improvement guard**: a candidate must have patch ratio at least
  `currentRatio + minImprovement` (default `0.06`; `minimumRatio >= 1` returns
  null). The primary scan requires ratio `>= max(minimumRatio,
  depletionThreshold)`; if no candidate qualifies and `minimumRatio <
  depletionThreshold`, a fallback scan uses `minimumRatio`. This rejects
  equal-ratio/depleted targets and prevents churn on uniformly barren ground.
- **Ring scan**: deterministic outward Chebyshev rings up to
  `strategy.searchRadius`; every ring is scanned (`searchStep` only batches
  early-stop checks, so even rings are never skipped). Early stop occurs once
  the best candidate reaches `earlyStopRatio = clamp(max(strictFloor + 0.1,
  minimumRatio + 0.15), 0, 1)` at an outer/batched ring. Non-walkable tiles and
  tiles with biomass `<= reserve + 0.01` are skipped; optional `homeRangeRadius`
  is applied only to domestic animals where >0 (dog 10, cat 6, chicken 8;
  rabbit/bird 0 = free). Wild animals always pass `homeRangeRadius: 0` and use
  their current tile as anchor — they can relocate far from their spawn anchor
  (wild home-range filter removed; domestic animals keep `motion.homeTile`).
- **Livestock preference, not lock**: `animalForageTileAllowed` accepts any
  `speciesCanForageBiome` tile for all species (no pasture-only forage lock).
  Cow/sheep/horse pass `strictPreferredBiome: true` with their pasture
  favourite: the first scan tries only live preferred-biome (pasture) tiles
  above the floor, then falls back to all edible biomes (grass/meadow) when
  pasture is depleted.
- **Scoring**: biomass ratio weight `12 + 14*foraging + 6*(exploration - 0.5)`,
  favourite biome +2.5, distance cost `2.0 / max(0.5, exploration)`, plus
  deterministic jitter; tie-break lowest tile id. (Destination candidate
  sampling for grazers still samples nearby pasture tiles; the non-pasture
  fallback applies to live-forage patch selection and consumption.)
- **Path, arrival & backoff**: on success the animal paths with a `forage:`
  destination key while showing its `move` label; on arrival it clears the
  path, resets `nextForageSearchTick = 0`, shows its species `forage` label
  (`grazing`/`pecking`/`eating`) and gets a forage bout. A failed search or
  failed path sets transient `AnimalMotion.nextForageSearchTick = tick +
  animalForageSearchBackoffTicks(strategy)` (`max(8, ceil(moveBout * 4))`
  legacy ticks, scaled) so searches/pathfinding do not retry every tick on
  barren ground; the same depleted-patch check also runs when a `forage` bout
  is chosen. `AnimalMotion` remains transient-only (`persist: false`).
- **Move fallback**: a `move` bout with no scored destination picks a nearby
  walkable tile within 2 tiles (`pickNearbyWalkableMoveTile`, respecting
  domestic home range and livestock pasture), else falls back to the `forage`
  label when hungry or the `rest` label; arriving at a non-forage destination
  triggers an immediate next decision so a `move` label never stands still.

Foraging loops (eat → deplete local patch → move → eat → rest → repeat)
therefore emerge from finite local food and satiety feedback instead of a
scripted cycle. The legacy 5×5 helper `grazeNearbyForage` remains only as a
wrapper around `grazeLocalPatch(..., 2)`. `tests/town/ecology.test.ts`
restore-determinism checks account for active animal movement after restore.
`tests/town/foraging-emergence.test.ts` covers far-from-spawn wild relocation,
threshold margin below `FORAGE_START_FRACTION`, equal-ratio rejection/backoff,
all-ring scan with `searchStep > 1`, livestock grass/meadow fallback when
pasture is depleted, bounded failed-search backoff, no standing move decisions,
multi-day rabbit/bird balance, strategy inheritance and content metadata.
Core balance probes: 5-day rabbit mean satiety 92.5, bird 91.6, 0 starvation
deaths; 10-day starvation deaths 26 → 1 after the energy/re-route fixes.

### Heritable foraging strategy

Every animal's strategy is a pure deterministic function of its species
parameters and existing expressed genome loci (`deriveAnimalForagingStrategy`
in `foraging.ts`), using `foraging` (F), `metabolism` (M), `fearfulness` (Ff),
`sociability` (S) and `speed` (Sp) phenotypes 0..1. No new genome schema, loci
or snapshot fields are added; inheritance and `TOWN_MUTATION_RATE` therefore
make these behavioral traits selectable across generations.

| Strategy parameter | Derivation / effect (clamped) |
|---|---|
| `exploration` | `clamp(0.95 + 0.55*(F-0.5) + 0.25*(Sp-0.5) - 0.35*(Ff-0.5), 0.45, 1.6)`; scales search radius, move weight, move bout duration and travel cost |
| `depletionThreshold` | `clamp(base + 0.14*(F-0.5), 0.05, 0.85)` — higher foraging leaves a thinning patch sooner |
| `searchRadius` | `max(1, round(base.searchRadius * exploration))` |
| `riskTolerance` | `clamp(1.0 - 0.65*(Ff-0.5) + 0.25*(F-0.5) + 0.15*(Sp-0.5), 0.25, 1.75)`; feeds move activity weight (`0.8 + 0.4*riskTolerance`) |
| `forageBias` | `clamp(1.0 + 0.35*(F-0.5) + 0.15*(M-0.5) - 0.10*(Ff-0.5), 0.5, 1.5)`; multiplies forage weight |
| `restBias` | `clamp(1.0 - 0.30*(F-0.5) - 0.20*(M-0.5) - 0.20*(Ff-0.5) + 0.15*(S-0.5), 0.5, 1.5)`; multiplies rest weight |
| `satietyTarget` / `hungerThreshold` | `clamp(base ± 6*(F-0.5) ∓ 5*(M-0.5), 55, 99)` / `clamp(base + 4*(M-0.5) - 3*(F-0.5), 20, 85)` |
| `activityWeights` | base weights × `forageBias` (forage), × `restBias` (rest), × `(0.75 + 0.5*exploration)*(0.8 + 0.4*riskTolerance)` (move), × `(0.65 + 0.7*clamp(S))` (social) |
| `boutLegacyTicks` | forage `×(0.9 + 0.2*(1-F) + 0.1*M)`, rest `×(0.8 + 0.4*(1-M) + 0.2*(1-F))`, move `×(0.8 + 0.4*exploration)`, social `×(0.8 + 0.4*S)`; min 0.05 legacy tick |

Evolutionary direction: higher `foraging` leaves depleted patches sooner,
searches wider and forages more; higher `metabolism` increases hunger-driven
foraging/energy drain and lowers rest; higher `fearfulness` narrows
exploration, lowers risk tolerance and raises rest; higher `sociability` adds
social/herding time; higher `speed` widens exploration and move time.
`findNearbyLiveForageTile` also uses `foraging`/`exploration` in its richness
and travel-cost weights. `coat` remains neutral.

### Species forage / activity parameter table (`SPECIES_FORAGE_DEFS`)

Labels are `forage / rest / move / social` wire labels; `Patch r / thr` =
Chebyshev patch radius (tiles) / local biomass-ratio departure threshold;
`Search r (step) / home` = base search radius (ring step only batches early-stop
checks; all rings are scanned) / domestic home-range anchor radius (0 = free;
wild animals always use 0/current tile); `Intake` = biomass intake multiplier;
`Bouts F/R/M/S` =
base forage/rest/move/social bout lengths in legacy 2400-ticks/day units
(scaled with `townTicks`, then heritable modifiers); `Hunger / target` =
hunger threshold / satiety target; `Weights F/R/M/S` = base activity weights;
walk/run speeds are in the Locomotion table above.

| Species | Wild | Base | Labels F / R / M / S | Patch r / thr | Search r (step) / home | Intake | Bouts F/R/M/S | Hunger / target | Weights F/R/M/S | Flee radius | Hunt radius / prey / cooldown |
|---|---|---|---|---|---|---|---|---|---|---|---|
| deer | yes | 22 | grazing / resting / wandering / herding | 1 / 0.35 | 12 (2) / 0 | 2.2× | 10 / 18 / 4 / 6 | 52 / 90 | 5 / 3 / 2 / 2 | 5 (people, fox/wolf) | — |
| rabbit | yes | 34 | grazing / resting / wandering / herding | 0 / 0.34 | 6 (1) / 0 | 1.6× | 0.8 / 2 / 1 / 1.2 | 52 / 90 | 5 / 2.5 / 3 / 1.5 | 4 (people, fox/wolf) | — |
| fox | yes | 10 | eating / resting / wandering / following | 0 / 0.30 | 10 (1) / 0 | 1× | 1 / 4 / 2 / 2 | 55 / 88 | 0 / 2.2 / 4 / 0.8 | — | 9 / rabbit, chicken / 900 (any time) |
| wolf | yes | 6 | eating / resting / wandering / herding | 0 / 0.30 | 14 (2) / 0 | 1× | 1 / 5 / 2.5 / 4 | 55 / 90 | 0 / 2.5 / 3.5 / 2.5 | — | 11 / deer, rabbit / 900 (dusk/night only: 19:00–06:00) |
| bird | yes | 28 | pecking / resting / wandering / herding | 0 / 0.42 | 8 (1) / 0 | 1.8× | 0.5 / 1.5 / 0.8 / 1 | 55 / 88 | 5 / 2 / 3 / 2 | 3 (people, fox/wolf) | — |
| dog | no | 10 | eating / resting / patrolling / following | 0 / 0.36 | 6 (1) / 10 | 1× | 0.5 / 3 / 1.2 / 1 | 40 / 80 | 0.8 / 3 / 4 / 2 | — | follows owner (social `following`; `patrolling` move label) |
| cat | no | 14 | eating / resting / wandering / following | 0 / 0.36 | 5 (1) / 6 | 1× | 0.5 / 5 / 1.5 / 2 | 30 / 80 | 0.5 / 5 / 2 / 1 | — | — |
| cow | no | 8 | grazing / resting / wandering / herding | 1 / 0.42 | 10 (2) / 0 | 3× | 12 / 20 / 4 / 6 | 50 / 92 | 6 / 4 / 1.5 / 1.5 | — | — |
| sheep | no | 12 | grazing / resting / wandering / herding | 1 / 0.44 | 8 (2) / 0 | 2.8× | 9 / 16 / 3 / 5 | 50 / 90 | 6 / 3.5 / 2 / 3 | — | — |
| chicken | no | 12 | pecking / resting / wandering / herding | 0 / 0.42 | 4 (1) / 8 | 1× | 0.4 / 1.2 / 0.5 / 0.8 | 55 / 90 | 6 / 2.5 / 2.5 / 2 | — | — |
| horse | no | 4 | grazing / resting / wandering / herding | 1 / 0.42 | 12 (2) / 0 | 3.2× | 10 / 18 / 3 / 5 | 50 / 92 | 5.5 / 3 / 2.5 / 1.5 | — | — |

At realtime (`TOWN_TICKS_PER_DAY=1728000`, 20 Hz) one legacy tick = 36 real
seconds, so e.g. chicken forage/rest bouts are ~14 s / ~43 s, bird ~18 s /
~54 s, rabbit ~29 s / ~72 s, fox ~36 s / ~144 s, and grazers
deer/cow/sheep/horse ~6–12 minutes (up to ~17 minutes with heritable
modifiers) — short behavior switches, never hours-long static
grazing/pecking. A depleted local patch triggers an immediate relocation
regardless of the remaining bout.

- **Habitats / zones (128×128)**: `TownZones` exposes `grassTiles`,
  `forestTiles`, `deepForestTiles`, `meadowTiles`, `wetlandTiles`, `rockTiles`,
  `orchardTiles`, `trailTiles`, `eastWoodsTiles` (walkable forest/deep
  forest/meadow/grass in East Great Woods x≥104), `grassForestTiles` (natural
  grass/forest/deep/meadow/wetland/orchard), `foxHabitatTiles` (natural tiles
  in North/East Great Woods, Old Oak Woods, South Grove, orchard, Reed Marsh,
  south fringe y96..105 and river buffer x93..98), `northMeadowTiles`,
  `southGroveTiles`, `yardTiles` (walkable non-road tiles in `YARD_RECT`),
  `pastureTiles`, `farmTiles`, `eastBankTiles` (x≥103), `walkableTiles`.
  Wild species founder spawns use preference-aware deterministic pools; each
  wild animal's spawn tile matches its favorite biome whenever that biome
  exists in the pool:
  - **deer, wolf**: East Great Woods natural pool (`eastWoodsTiles`: deep
    forest/forest/meadow/grass); homeId `woods`.
  - **rabbit**: meadow + grass + forest + orchard + farmland pool; homeId
    `meadow`.
  - **fox**: `foxHabitatTiles` (orchard/wetland/forest/deep forest/meadow/grass
    in woodlands, orchard, marsh, south fringe & river buffer); homeId
    `orchard`.
  - **bird**: meadow + wetland + forest + deep forest + orchard + grass pool;
    homeId `meadow`.
  - **dog**: owner's home door (owner chosen from non-child residents, stride
    7); **cat**: home doors round-robin; **cow/sheep**: `pastureTiles`;
    **chicken**: yard tiles in `YARD_RECT` `x18..29,y96..103` around
    `(24,101)` (road tiles excluded); **horse**: pasture tiles near the stable
    door. Domestic newborns inherit `wild=false`, `homeId` and
    `ownerResidentId` from the mother.
  - Default-seed founders: 100 wild + 60 domestic; each spawns on its favorite
    biome, covering deep forest/forest/meadow/wetland/orchard/grass/farmland.
    `TownStats` counts, ids/generations, genomes and lifecycles are
    deterministic from seed/counts.
- **Preferences & emotions in the loop**: every animal has
  `AnimalPreferences`, `AnimalGenome`, `AnimalLifecycle` and `Emotions` (see
  above and genetics/lifecycle sections below). Each tick appraises emotions
  from nearby predators/humans, weather, cover, favorite biome/rest, buddies,
  crowding, rest, hunting, **genome fearfulness** and **genome sociability**
  (scoring blends 40% preference / 60% expressed sociability). At bout expiry
  the shared activity budget chooses among `forage`/`rest`/`move`/`social`:
  `forage` weight = `strategy.activityWeights.forage` × satiety factor
  (`×2.4` below `hungerThreshold`, `×0.15` at/above `satietyTarget`, else
  `×1`; only for actively foraging species — predators never graze, pets
  dog/cat only when scavenging at `satiety < 20`); `rest` weight =
  `activityWeights.rest` × satiety factor (`×1.7` at/above target, `×0.5`
  below hunger) × `(0.6 + restChance/120)` where `restChance` is
  `animalRestChance` (species base, active cycle −10 / inactive +30, sadness
  ≥ 60 +18, joy ≥ 60 −10, fear ≥ 60 & active −5, disliked bad weather +12,
  clamp 5..90); `move` weight = `activityWeights.move` × (active cycle ? 1 :
  0.7); `social` weight = `activityWeights.social` × (0.7 + 0.6 ×
  sociability/100). Chosen destination candidates are sampled by species
  (deer/wolf from east-bank woods pool; fox from fox-habitat pool + nearby;
  rabbit/bird/dog/cat/chicken from nearby walkable tiles around home anchor;
  grazers from nearby **pasture** tiles within 4–5 tiles, plus nearby live
  rooted patches for hungry foragers) and pass through
  `scoreAnimalDestination`: favorite biome +34, favorite rest +9, home/current
  distance penalties, buddy attraction when sociability ≥ 50 (or solitude when
  < 50), weather-sensitive cover bonus (+26 × cover for bad weather disliked),
  genome sociability blend and emotional biases (fear/joy/anger/sadness/
  disgust); hungry animals (`satiety < 65`) get a forage-availability bonus
  from live local patch biomass (`selectBestAnimalCandidate`). Resting with
  disliked bad weather and no cover first moves to the best cover candidate;
  `sleeping` (`rest`) is used on the inactive cycle for cats/birds/dogs. Low
  fear (<25) extends the nearby wander radius by 2 tiles. Dogs follow their
  owner within 2.2 tiles during the owner's active cycle (otherwise
  patrol/rest by home); juveniles (<maturity) follow their living mother
  (`parentIds[0]`) when farther than ~2.2 tiles. Cow/sheep/horse still sample
  nearby pasture for ordinary destination moves and prefer live pasture for
  forage patch selection (`strictPreferredBiome`), but are no longer
  pasture-locked: when nearby pasture is depleted they can walk to and graze
  grass/meadow tiles allowed by `speciesCanForageBiome` (daily provisioning
  ≥ 60 unchanged). Wild animals have no home-range lock (0 home range, current
  tile anchor) and can relocate from their spawn area. A `move` decision with
  no scored destination picks a nearby walkable tile, else falls back to
  `forage`/`rest`; arriving at a non-forage destination triggers an immediate
  next decision. Behavior labels: `grazing`, `wandering`, `resting`,
  `sleeping`, `pecking`, `patrolling`, `following`, `fleeing`, `hunting`,
  `eating`, `herding`.
- **Fleeing**: prey check every `12 + eid % 7` ticks for flee-capable species
  (deer, rabbit, bird, and chickens with base radius 3); a fox/wolf (or
  resident/visitor for prey) within the effective radius
  `baseFleeRadius × (0.8 + 0.4*fearfulness) × (1 + fear/150)` triggers a flee
  path away from the threat (`35 + round(fear × 0.2)` ticks, speed
  `runSpeed × (1 + fear/300) × speedGeneFactor × ageSpeedFactor`, `fleeing`,
  fear nudge +6). High fear (≥60) without an immediate threat and not on cover
  triggers a retreat toward the best cover candidate. A calm low-fear rabbit at
  5 tiles from a fox stays; a fearful/high-fearfulness one flees.
- **Hunting & predators**: predators (`fox`, `wolf`) check every
  `50 + eid % 19` ticks when `huntReadyTick <= tick`, `satiety < 80`,
  (`lastHuntDay !== day` or `satiety < 30` emergency), and (for wolves) it is
  dusk/night (19:00–06:00). The per-check hash gate is 30% (65% when
  `anger ≥ 60` or hungry `satiety < 55`); hungry predators (`satiety < 55`) also
  get `huntRadius + 4` (fox 13, wolf 15). Prey within hunt radius are scored by
  `selectPreyByPreference` (favoritePrey distance ×0.58, ×0.42 when anger ≥60,
  ×0.95 when joyful ≥60 and already favorite), then the predator chases/repaths
  every 10 ticks at speed `def.runSpeed × aggression (1.1 when anger ≥60) ×
  speedGeneFactor × ageSpeedFactor`. Capture radius is
  `clamp(1.15 + 0.35*(predatorSize-0.5) - 0.25*(preySize-0.5), 0.75, 1.75)`
  using expressed `size` phenotypes. A catch destroys the prey entity
  (`hunts++`, population update), sets predator busy eating 40 ticks,
  `huntReadyTick = tick + cooldown` (×0.6 when anger ≥60), `lastHuntDay = day`,
  restores predator satiety `95 × (0.7 + 0.6*preySize)` (clamped 100), emotions
  joy +12/anger −8/fear −5, and emits `town-event` kind `hunt`
  (`predator`, `prey`, entity ids, `"A fox caught a rabbit."`). Chases are
  abandoned if prey disappears, leaves radius (>18 tiles, species mismatch),
  the wolf hunting window ends, or the path is unreachable. A hungry predator
  whose activity bout expires (`satiety < 65`) roams toward the nearest
  available prey (deterministic entity scan) until it enters hunt radius.
- **Natural lifecycle instead of restock**: the old daily restock mechanism is
  **removed** (no `restock` event or up-to-base spawning). Founders start as
  generation-0 adults (age `maturity + hash % ((lifespan-maturity)*0.08)`,
  sex alternating female/male by founder index, satiety 65..90); population
  turnover comes only from natural births, predation, starvation and old age.
  Hard safety caps prevent unbounded growth: global live-animal cap
  `max(20, round((wildlife+domestic)*1.35))` and per-species cap
  `max(2, ceil(baseAllocation*1.35))` (births beyond cap are suppressed).
  Default 5-day lab: **207 animals** (123 wild + 84 domestic), births 78,
  starvation deaths 14, hunts 17, max generation 3; all 11 species persist.

## Genetics, evolution & forage (`genetics.ts`, `lifecycle.ts`)

### `AnimalGenome` (replicated, persisted; all 11 species)

Diploid genome component: `{ species, generation, lineageId, parentIds:
[number|null, number|null], birthTick, loci: Record<AnimalGeneLocus,
[alleleA, alleleB]> }`. Alleles are integers 0..1000; phenotype per locus =
`(alleleA + alleleB) / 2000` in 0..1 (`pairPhenotype`). Metadata: founders have
`generation: 0`, `parentIds: [null, null]`, `birthTick: 0`, deterministic
`lineageId` `${species}-L<variant>`; offspring `generation = max(mother.gen,
sire.gen)+1`, `lineageId` inherited from mother, `parentIds = [motherEid,
sireEid]` (ids may reference a dead father; the persisted pregnancy stores his
loci), `birthTick` = birth tick.

| Locus | Phenotype effect (helper formulas) |
|---|---|
| `speed` | movement/flee/chase multiplier `0.75 + 0.5*p` (0.75..1.25); feeds derived foraging strategy (`exploration`, `riskTolerance`) |
| `fearfulness` | flee radius `× (0.8 + 0.4*p)`; positive fear appraisal `× (0.75 + 0.5*p)`; emotion baseline fear `+(p-0.5)*10`; feeds strategy (narrows exploration, lowers risk tolerance, raises rest bias) |
| `sociability` | destination scoring effective sociability `round(0.4*prefs.sociability + 0.6*p*100)`; drives buddy attraction/crowding behavior; feeds strategy (social activity weight and social bout duration) |
| `metabolism` | satiety decay multiplier `(0.7 + 0.6*p)` and forage gain `(1.1 - 0.25*p)` (higher = faster drain / lower conversion); feeds strategy (hunger threshold, satiety target, forage/rest biases, bout durations) |
| `foraging` | biomass satiety conversion `(0.45 + 1.15*p)` (steeper response keeps low-foraging phenotypes selected under finite patches while high-foraging can sustain patch switching); feeds strategy (higher patch departure threshold, wider search/exploration, stronger forage bias, richness weight, bout durations) |
| `fertility` | conception chance (`avgFert`), litter size, gestation/cooldown scaling (higher = larger litters & shorter cycles) |
| `longevity` | lifespan `baseLifespan × (0.8 + 0.45*p)` |
| `size` | biomass intake/demand factor `0.8 + 0.4*p`, satiety decay `×(0.8 + 0.35*p)`, capture radius `+0.35*(predSize-0.5) - 0.25*(preySize-0.5)`; also exposed as visual scale hint (never changes transform coordinates) |
| `coat` | neutral 0..1 phenotype/visual hue marker for drift visualization; **no fitness/behavior effect** |

Deterministic helpers: `founderAnimalGenome(seed, species, variant)` draws two
alleles per locus from `hash32(seed, speciesCode, variant, locusIndex,
side, 1001) % 1001`; `expressAnimalGenome` returns all nine 0..1 phenotypes;
`inheritAnimalGenome` picks one random allele from each parent per locus and
applies mutation with probability `sim.mutationRate` (env `TOWN_MUTATION_RATE`,
default 0.05) per allele, bounded delta `MUTATION_MAX_DELTA = 90`, clamped
0..1000; `conceiveLitterSize(seed, species, fertility, tick, motherId,
sireId)` computes deterministic litter size in `1..maxLitter`;
`sexForBirth` gives deterministic 50/50 sex.

**Heritable foraging strategy**: `deriveAnimalForagingStrategy(species, genome)`
(`foraging.ts`) derives patch departure threshold, search/exploration radius,
risk tolerance, forage/rest bias, hunger/satiety targets, activity weights and
bout lengths as a pure deterministic function of the expressed `foraging`,
`metabolism`, `fearfulness`, `sociability` and `speed` phenotypes (formulas in
Animals → Heritable foraging strategy). No new genome loci, schema or snapshot
fields are added: inheritance plus `TOWN_MUTATION_RATE` make these behavioral
parameters selectable over generations (see the formulas table for how each
locus shifts behavior). `coat` stays neutral.

### `AnimalLifecycle` (replicated, persisted)

`{ sex: "male"|"female", ageTicks, maturityTicks, lifespanTicks, satiety
(0..100), reproductionCooldownUntilTick, pregnancy: AnimalPregnancy|null,
starveTicks, lastFedDay }` where pregnancy is `{ dueTick, conceivedTick, sireId,
sireGeneration, sireLoci: AnimalGenomeLoci, litterSize }`. Transient motion
(`AnimalMotion`) stays `persist:false`; fractional satiety uses round-3
precision in the component. Age increments every tick; `ageClassFor` is
`juvenile` (<maturity), `adult`, or `elder` (≥80% lifespan). Aging effects:
juvenile cannot mate and moves at ×0.65 speed; elder moves at ×0.75 speed and
has ×0.5 fertility; old-age death at `ageTicks >= lifespanTicks`.

| Species | Maturity (ticks/days) | Base lifespan | Gestation | Cooldown | Max litter | Forage biomes / feeding |
|---|---|---|---|---|---|---|
| deer | 3600 / 1.5d | 57600 / 24d | 1800 | 3600 | 2 | deep_forest, forest, meadow, grass |
| rabbit | 2400 / 1d | 48000 / 20d | 1200 | 2400 | 4 | meadow, grass, farmland, orchard, forest |
| fox | 3600 / 1.5d | 57600 / 24d | 1800 | 3600 | 3 | predator (hunts only) |
| wolf | 4800 / 2d | 67200 / 28d | 2400 | 4800 | 3 | predator (hunts only) |
| bird | 2400 / 1d | 48000 / 20d | 1200 | 2400 | 2 | meadow, wetland, orchard, farmland, grass, forest, deep_forest |
| dog | 3600 / 1.5d | 67200 / 28d | 1800 | 3600 | 3 | pet: daily home feed to ≥85 + scavenge yard/grass if <20 |
| cat | 3600 / 1.5d | 67200 / 28d | 1800 | 3600 | 3 | pet: daily home feed to ≥85 + scavenge yard/grass if <20 |
| cow | 4800 / 2d | 67200 / 28d | 2400 | 4800 | 2 | pasture, grass, meadow + daily provision ≥60 |
| sheep | 3600 / 1.5d | 57600 / 24d | 1800 | 3600 | 2 | pasture, grass, meadow + daily provision ≥60 |
| chicken | 2400 / 1d | 48000 / 20d | 1200 | 2400 | 3 | yard, farmland, orchard, meadow, grass + daily provision ≥60 |
| horse | 4800 / 2d | 67200 / 28d | 2400 | 4800 | 2 | pasture, grass, meadow + daily provision ≥60 |

(Ticks listed in legacy units at 20 tps, 2400 ticks/day; live ticks = `townTicks(value)`. Actual lifespan =
base × (0.8 + 0.45*longevity phenotype).)

**Mating, pregnancy & birth**: every 60 legacy ticks (`MATING_CHECK_INTERVAL`,
scaled via `townTicks`; at default scale `(tick+eid)%60===0`) an adult,
non-pregnant, cooldown-ready animal with
`satiety ≥ 55` (not fleeing/hunting) does a `world.queryRadius` spatial query
within `MATING_RADIUS = 16` for the nearest opposite-sex mature same-species
partner (nearest distance, tie-break eid) also meeting cooldown/satiety/
pregnancy constraints. Conception roll uses
`avgFert = (motherFertility*elderFactor + fatherFertility*elderFactor)/2`
(clamped 0..1), `satietyFactor = 0.5 + 0.5*clamp((min(satiety)-55)/45,0,1)`,
`chance = clamp((0.18 + 0.45*avgFert) * satietyFactor, 0.06, 0.75)` with
`hash32(seed, tick, motherId, fatherId, 0x0c0)`. On success:
`gestation = max(120, round(baseGestation * (1.1 - 0.2*avgFert)))`, litter
`1 + floor(clamp(fertilityScaled*(0.85 + 0.3*roll),0,1) * (maxLitter-1))`
clamped 1..maxLitter; mother gets pengnancy `{dueTick: tick+gestation,
conceivedTick: tick, sireId, sireGeneration, sireLoci: clone, litterSize}` and
cooldown `tick + gestation + cooldownFor(motherFertility)`;
father cooldown `tick + cooldownFor(fatherFertility)`; failure sets both
cooldowns to `tick + townTicks(600)`. `cooldownFor = max(townTicks(240), round(baseCooldown *
(1.25 - 0.5*fertility)))`. At `tick >= dueTick`, the mother gives birth to
`litterSize` newborns on deterministic nearby walkable tiles (`findBirthTile`),
each with `inheritAnimalGenome` (seed mutation rate), deterministic sex, fresh
preferences, `newbornAnimalLifecycle` (`ageTicks=0`, `maturityTicks=base`,
`lifespanTicks` from its longevity, `satiety=58`, cooldown until maturity),
respecting global/per-species caps. Mother pregnancy clears and cooldown is at
least `tick + cooldownFor`. `TownStats.births += born`,
`maxGeneration` updates, `town-event` kind `birth` emitted (cooldown 20 ticks,
budget-bounded) with `{ species, motherId, fatherId, count, generation,
litterSize }`. Newborns are juveniles, follow their mother when >2.2 tiles
away (`social`/`following` bout), and cannot mate until mature.

### `TownForage` & carrying capacity (persisted global `TownForage`)

`TownForage` component on the world entity:
`{ lastRegrowthDay, biomes: Record<ForageBiome, { biomass, capacity }> }` for
nine biomes mapped from rich-map tiles: `grass` (grass outside yard),
`meadow`, `forest`, `deep_forest`, `wetland`, `orchard`, `farmland`, `pasture`,
`yard` (grass inside `YARD_RECT`). Capacities = tile count × density
(`grass 0.8, meadow 1.0, forest 0.9, deep_forest 0.75, wetland 0.9, orchard
1.2, farmland 1.2, pasture 1.4, yard 4.0`; default total capacity 10,997.4
units); starting biomass is 65% of capacity. **`createEcologySystem`** runs
after `hazardsSystem` (second/third in system order): when
`clock.day > lastRegrowthDay`, each pool regrows `capacity * 0.35 *
weatherFactor * seasonalFactor * hazardFactor` (clamped to capacity; weather
factors clear 1.05, overcast 0.95, rain 1.25, storm 0.80; 2.4 seasonal
`SEASON_FORAGE_REGROWTH` spring 1.1 / summer 1.05 / autumn 0.9 / winter 0.5;
active hazard `forageRegrowthFactor`, default 1) and `lastRegrowthDay` updates.
2.4 hazard daily stress also removes a per-severity fraction of biomass from
every pool. `consumeForage` deducts biomass with 0.001 precision.

Satiety decay per tick is `0.016 * (0.7+0.6*metabolism) * (0.8+0.35*size)` ×
sleeping 0.6 × predator 0.08, applied **after** feeding/forage each tick.
Herbivores (and pets scavenging below 20 satiety) on a tile whose biome is in
their species forage set and `satiety < 95` (not fleeing/hunting) consume
`0.012 * (0.8+0.4*size) * intakeScale * (petScavenge ? 0.5 : 1)` biomass and
gain satiety `eaten * (0.45 + 1.15*foraging) * (1.1 - 0.25*metabolism) * 1.35`
(`intakeScale` rabbit 1.6, bird 1.8, chicken 1, deer 2.2, sheep 2.8, cow 3,
horse 3.2, predators/pets 1). If the local patch is empty, no intake; low
`foraging`/high `metabolism` animals lose satiety and can starve (selective
pressure), while high `foraging`/low `metabolism` maintain positive energy
balance (steeper 0.45+1.15 response + rabbit/bird species scale keeps small
foragers sustainable: 5-day probe rabbit mean satiety 92.5 / bird 91.6 with 0
starvation deaths; 10-day starvation deaths 26 → 1). Pets (dog/cat) are fed by
their household once per day to at least 85 satiety; domestic livestock/poultry
(cow/sheep/horse/chicken) are provisioned once per day to at least 60 satiety
(they graze pasture, or fall back to grass/meadow when pasture is depleted);
predators (fox/wolf) gain satiety only from successful hunts
(`95 × (0.7 + 0.6*preySize)`, capped 100). Satiety 0 for
`STARVATION_DEATH_TICKS = townTicks(360)` consecutive ticks causes starvation death
(`satiety > 0` resets `starveTicks`); `ageTicks >= lifespanTicks` causes
old-age death. Both destroy the entity, increment `TownStats.naturalDeaths`
and `starvationDeaths`/`oldAgeDeaths`, and emit `town-event` kind `death`
(cooldown 20 ticks) `{ species, animalEntityId, cause: "starvation"|"old_age",
generation }`. Predation destroys prey and increments `hunts` (separate from
natural deaths). Births are suppressed when global live count reaches
`max(20, round((wildlifeCount+domesticCount)*1.35))` or a species reaches
`max(2, ceil(baseSpeciesAllocation*1.35))`.

## Components (`games/town/components.ts`)

All values are plain JSON. `replicated: true` components are sent to every
session that can see the entity; `persist: true` components are stored in
snapshots. `TownRuntime` (incl. `pendingHousingEvent`), paths/motions, visitor
intents, `VisitorInteractionRuntime`, `TownAIStats` and `ResidentAIPlan` are
transient (`persist: false`). 2.2 adds `TownInteriors` (world), `VisitorIndoor`
(visitor), 5 `TownStats` counters and the optional
`TownRuntime.pendingHousingEvent` field. 2.3 adds `VisitorProfile` and
`VisitorQuests` (visitor), `ResidentVisitorBonds` (resident, lazy-created),
transient `VisitorInteractionRuntime` (visitor) and 7 additive `TownStats`
visitor counters; no new entity kinds; existing component shapes stay
compatible (`VisitorInfo` remains `{ name }`, `TownEconomy` unchanged,
`TownStats.moneySupply` comment now includes visitor wallets). 2.4 adds
`TownHazards`, `TownHealth` and `TownSecurity` (world), `ResidentHealth`
(resident), 10 `TownStats` counters and 5 `MemoryKind` values; all are
persisted+replicated plain JSON with no transient fields and no new entity kinds.
2.5 adds only transient replicated `ResidentAIPlan` (resident multi-step plan
progress) and expands transient `TownAIStats`; runtime config/budgets/circuit
breaker live in the `TownAIService` process, no persisted component/content
metadata or entity kind is added (snapshot bytes unchanged in kind).

| Component | Shape | replicated | persist | Notes |
|---|---|---|---|---|
| `ResidentInfo` | `{ id, name, role, ageGroup, homeId, workplaceId: string\|null, household }` | true | true | persistent identity; `role`/`ageGroup`/`homeId`/`household` can change via lifecycle/marriage/inheritance/succession |
| `ResidentState` | `{ activity, goal, placeId: string\|null, brain: "bt"\|"ai", indoor: boolean }` | true | true | `activity`/`goal` from enums above; `placeId` target/current place |
| `ResidentNeeds` | `{ hunger, thirst, energy, social, hygiene }` (0..100 ints) | true | true | |
| `ResidentPreferences` | `{ favoriteSocialPlace, favoriteLeisurePlace, favoriteMealVenue, favoriteWeather, trait, friends: string[], emotionalSensitivity }` | true | true | deterministic identity traits (biased by `ResidentGenome`); `friends` is static/legacy seed + fallback for dynamic relationships; see Preferences section |
| `ResidentGenome` | `{ generation, lineageId, parentIds: [number\|null, number\|null], birthTick, loci: Record<"fearfulness"\|"sociability"\|"diligence"\|"curiosity"\|"metabolism", [number, number]> }` | true | true | diploid 5-locus temperament genome; founders generation 0; human offspring recombine + mutate |
| `ResidentLifecycle` | `{ sex: "male"\|"female", ageTicks, lifeStage: "child"\|"teen"\|"adult"\|"elder", lifespanTicks, pregnancy: { dueTick, conceivedTick, fatherId, fatherEntityId, fatherName, fatherGenome, litterSize }\|null, reproductionCooldownUntilTick }` | true | true | persisted age/stage/lifespan/pregnancy; `fatherGenome` is a deep clone so restore/father death mid-pregnancy works |
| `ResidentFamily` | `{ spouseId: string\|null, marriageTick: number\|null, widowed: boolean, courtshipPartnerId: string\|null, courtshipStartTick: number\|null, parentIds: string[], childrenIds: string[], homeId: string }` | true | true | stable resident ids (`rNN`), not entity ids; `childrenIds` = living children; `homeId` synced with `ResidentInfo` |
| `ResidentMemory` | `{ memories: MemoryRecord[], lastDecayDay }` (≤24 records: `{ tick, kind, importance 1..100, valence -100..100, placeId?, residentIds?, summary? }`) | true | true | bounded episodic memory; kinds `social\|conflict\|help\|work\|study\|meal\|leisure\|shelter\|wedding\|birth\|death\|milestone\|illness\|recovery\|clinic\|hazard\|incident` |
| `ResidentRelationships` | `{ edges: RelationshipEdge[], lastDecayDay }` (≤24 directed edges: `{ id, familiarity, trust, affection, conflict, lastContactDay }`, scores 0..100) | true | true | bounded directed relationships; classification friend/close_friend/rival/acquaintance/stranger |
| `ResidentVisitorBonds` | `{ edges: VisitorBondEdge[], lastDecayDay }` (≤8 edges: `{ visitorKey, familiarity, trust, affection, gifts, talkCount, lastTick }`) | true | true | **lazy-created** on first successful talk/gift/turn-in; directed resident→visitor bonds (visitorKey = `VisitorInfo.name` truncated to 24 chars); separate from `ResidentRelationships`; offline decay only (cap 14 days) |
| `ResidentSkills` | `{ levels: Partial<Record<SkillId, number>>, progress: Partial<Record<SkillId, number>> }` (levels 0..100, progress 0..99 hundredths) | true | true | 12 skills; missing key = 0; only practiced skills stored |
| `ResidentEconomy` | `{ wallet, workTicksToday, totalEarned, totalSpent }` | true | true | integer coins; wallet always >= 0; `workTicksToday` resets at daily settlement; totals are cumulative net earnings / retail spending |
| `ResidentHealth` | `{ health: 1..100, immunity: 0..100, illness: ResidentIllness \| null, lastCheckDay, lastClinicDay }`; `ResidentIllness = { kind: "cold"\|"flu"\|"heatstroke"\|"foodborne"\|"injury", severity: 1\|2\|3, startDay, symptomDay, endDay, treated, treatmentDay }` | true | true | 2.4 per-resident health/immunity/one active illness; spawns `health=100`, deterministic immunity 40..55, `illness=null`, `lastClinicDay=0`; see Seasons/hazards/health |
| `Emotions` | `{ fear, joy, anger, sadness, disgust }` (0..100 ints) | true | true | shared by residents and all animals; dynamic basic emotions |
| `ResidentDirective` | `{ action, target: string\|null, reason, issuedTick, untilTick }` | true | true | present only while an AI directive is active; single-action expiry = `tick + ttlTicks`; each accepted plan step is written as a fresh directive expiring at `stepUntilTick` |
| `ResidentAIPlan` | `{ goal, steps: [{ action, target: string\|null, reason, untilTicks }], index, issuedTick, stepStartedTick, stepUntilTick, updatedTick }` | true | false | 2.5 transient multi-step AI plan progress; replicated for dashboards; dropped on snapshot restore (the active `ResidentDirective` still runs to its stored expiry, then the resident returns to BT and the next poll asks for a fresh decision/plan); advanced/expired by `createAiPlanSystem` |
| `ResidentMotion` | offsets, path/pathPos/destTile/destKey, busyUntilTick/busyAction, need accumulators, emotion accumulators, skillAcc, economyWorkAcc, daily meal/errand/wash flags, event cooldowns, aiAppliedKey | false | false | lazily rebuilt after restore; fractional need/emotion/skill accumulators reset; `economyWorkAcc` transient work-tick accumulator flushed every 20 ticks |
| `VisitorInfo` | `{ name }` (participant key) | true | true | visitor avatar identity (unchanged) |
| `VisitorIndoor` | `{ buildingId, enteredTick }` | true | true | present **only while inside** a building; removed on `exit`, persists across disconnect/reconnect and restore |
| `VisitorIntent` | `{ dx, dy }` | false | false | transient movement input, cleared on leave; cleared/ignored while `VisitorIndoor` |
| `VisitorProfile` | `{ wallet, inventory, standing, totalEarned, totalSpent, talks, trades, gifts, questsCompleted }` | true | true | visitor wallet/inventory/standing/cumulative stats; created/funded (30 coins from external balance) once on first join; survives reconnect/restore |
| `VisitorQuests` | `{ offersDay, offers: QuestOffer[], active: ActiveVisitorQuest[], completedCount }` | true | true | ≤3 daily offers + ≤3 active quests; plain quest records (see Visitor interaction); persists across days/restore |
| `VisitorInteractionRuntime` | `{ lastTalkTick, lastTradeTick, lastQuestTick, talkCooldownByResident: Record<string, number> }` | false | false | transient per-visitor cooldowns; per-resident talk map pruned to 16 recent entries; reset on restore |
| `AnimalInfo` | `{ species, wild, homeId, ownerResidentId: string\|null }` | true | true | |
| `AnimalState` | `{ behavior }` (11 codes: grazing, wandering, resting, fleeing, hunting, eating, following, patrolling, pecking, herding, sleeping) | true | true | unchanged wire/trace labels; mapped to the 6 shared base behaviors rest/forage/move/flee/pursue/social (`ANIMAL_ACTIVITY_LABEL_BASE`, `foraging.ts`) |
| `AnimalPreferences` | `{ favoriteBiome, favoriteRest, favoritePrey: species\|null, sociability, buddyGroup, favoriteWeather, activityCycle, emotionalSensitivity }` | true | true | deterministic per animal; see Preferences section |
| `AnimalGenome` | `{ species, generation, lineageId, parentIds: [number\|null, number\|null], birthTick, loci: Record<"speed"\|"fearfulness"\|"sociability"\|"metabolism"\|"foraging"\|"fertility"\|"longevity"\|"size"\|"coat", [number, number]> }` | true | true | diploid 9-locus genome, alleles 0..1000; founders generation 0, offspring recombine + mutate |
| `AnimalLifecycle` | `{ sex: "male"\|"female", ageTicks, maturityTicks, lifespanTicks, satiety, reproductionCooldownUntilTick, pregnancy: { dueTick, conceivedTick, sireId, sireGeneration, sireLoci, litterSize }\|null, starveTicks, lastFedDay }` | true | true | persisted vitals/reproduction; pregnancy stores paternal loci so restore mid-pregnancy works |
| `AnimalMotion` | homeTile, path/dest (incl. `forage:` patch-switch destinations), bout decision/flee/hunt timers, `nextForageSearchTick?: number` (failed-search/path backoff, init 0), targetEid/targetTile, lastHuntDay, busyUntilTick, emotion accumulators | false | false | lazily rebuilt after restore; heritable foraging strategy is not persisted (re-derived from `AnimalGenome`) |
| `TownClock` | `{ day, minuteOfDay, phase, weekday }` | true | true | world singleton |
| `TownWeather` | `{ kind: "clear"\|"overcast"\|"rain"\|"storm" }` | true | true | world singleton; unchanged by 2.4 (season/temperature/hazard live in `TownHazards`) |
| `TownDemography` | `{ nextResidentNumber, lastLifecycleDay }` | true | true | world singleton human demography bookkeeping; fresh world starts at `residentCount + 1` and `lastLifecycleDay: 1` |
| `TownHazards` | `{ season, year, dayOfSeason, temperature, temperatureBand, activeHazard: { kind, severity, startDay, endDay } \| null, lastHazardDay, lastHazardEndDay, lastDailyDay }` | true | true | 2.4 world singleton; season/year/dayOfSeason synced from `TownClock`, temperature °C -20..45 + band, active hazard window (or null), cooldown/history bookkeeping |
| `TownHealth` | `{ lastDailyDay, lastOnsetDay }` | true | true | 2.4 world singleton health-pass bookkeeping (last completed 07:00 pass day, last day with new onsets; 0 = none) |
| `TownSecurity` | `{ lastDailyDay, securityLevel: 0..100, activeIncident: SecurityIncident \| null, lastIncident: SecurityIncident \| null, lastIncidentDay, cooldownUntilDay, patrols }`; `SecurityIncident = { id, kind: "theft"\|"dispute"\|"accident"\|"predator_sighting", day, placeId, severity: 1\|2\|3, status: "pending"\|"resolved"\|"prevented"\|"unresolved", victimId: string\|null, otherId: string\|null, responderId: string\|null, reportedTick, resolveTick, resolvedTick: number\|null, lossCoins, injuryHealthLoss }` | true | true | 2.4 world singleton; `securityLevel` starts 70; one pending incident + last finalized incident; guard patrol bookkeeping; see Security below |
| `TownStats` | `{ residents, wildlife, domestic, hunts, socialEncounters, meals, births, naturalDeaths, starvationDeaths, oldAgeDeaths, maxGeneration, residentBirths, residentDeaths, residentOldAgeDeaths, marriages, residentMaxGeneration, memoriesRecorded, memoriesForgotten, friendshipsFormed, conflicts, skillLevelUps, relationshipEdgesFormed, relationshipEdgesPruned, moneySupply, wagesPaid, taxesCollected, subsidiesPaid, reliefSpent, purchases, retailSpent, mealsHome, mealsPurchased, mealsRelief, cropsHarvested, goodsProduced, goodsConsumed, tradeImports, tradeExports, interiorVisits, homeUpgrades, furnitureBought, homeCleanings, homeRepairs, visitorTalks, visitorTrades, visitorGifts, visitorQuestsAccepted, visitorQuestsCompleted, visitorCoinsSpent, visitorCoinsEarned, hazards, hazardDays, illnesses, recoveries, illnessDeaths, clinicVisits, incidents, incidentsResolved, incidentsPrevented, patrols }` | true | true | world singleton; animal `naturalDeaths = starvationDeaths + oldAgeDeaths` (predation counted in hunts); `residentDeaths = residentOldAgeDeaths + illnessDeaths`; 37 additive counters: 15 economy + 5 interiors/housing (`interiorVisits`, `homeUpgrades`, `furnitureBought`, `homeCleanings`, `homeRepairs`) + 7 visitor interaction (`visitorTalks`, `visitorTrades`, `visitorGifts`, `visitorQuestsAccepted`, `visitorQuestsCompleted`, `visitorCoinsSpent`, `visitorCoinsEarned`) + 10 hazards/health/security (`hazards`, `hazardDays`, `illnesses`, `recoveries`, `illnessDeaths`, `clinicVisits`, `incidents`, `incidentsResolved`, `incidentsPrevented`, `patrols`); `moneySupply` includes visitor wallets |
| `TownForage` | `{ lastRegrowthDay, biomes: Record<"grass"\|"meadow"\|"forest"\|"deep_forest"\|"wetland"\|"orchard"\|"farmland"\|"pasture"\|"yard", { biomass, capacity }> }` | true | true | world singleton forage biomass pools / daily regrowth |
| `TownEconomy` | `{ lastSettledDay, initialMoney, treasury, externalBalance, market: { cash, stock }, workplaces: Record<workplaceId, { cash, stock }>, households: Record<homeId, { stock }>, prices: Record<GoodId, number>, populationScale }` | true | true | world singleton accounts/stocks/prices (unchanged by 2.3); `stock` sparse `Partial<Record<GoodId, number>>` positive ints; `prices` holds all 14 goods; household pantries keyed `home-01..18` baseline + completed dynamic homes (`home-19+`); conservation includes visitor wallets (`MoneyAudit.visitors`, `sumVisitorWallets`) |
| `TownCrops` | `{ lastGrowthDay, plots: CropPlot[] }`; `CropPlot = { id, x, y, crop: CropKind\|null, stage: "fallow"\|"growing"\|"ripe", growth: 0..100, health: 0..100 }` | true | true | world singleton 16 farmland plot states persisted/replicated for client overlay |
| `TownInteriors` | `{ lastDailyDay, buildings: Record<buildingId, InteriorState> }`; `InteriorState = { cleanliness: 0..100, condition: 20..100, comfort: 0..100, tier: 1..3 (homes) \| 0 (public/staff), furniture?: { beds, tables, decor }, lastUpgradeDay?, lastCleanDay?, lastRepairDay? }` | true | true | world singleton dynamic state for all 33 baseline interiors + completed dynamic constructed homes (static rooms/access/capacities remain in `content.ts`/`homes.ts`; `ensureDynamicHomeInteriors` lazily creates states); homes have `furniture`; optional day fields omitted until set; ~3–4 KB baseline in snapshots |
| `TownConstruction` | `{ nextHomeNumber, lastDemandDay, lastStartDay, totalStarted, totalCompleted, sites: ConstructionSite[], completed: CompletedStructure[] }` (`ConstructionSite` fields incl. `id/kind:"house"/name/zh/x/y/w/h/door/startedDay/laborRequired/laborDone/builderIds/laborCoins/materialCoins/timberCost`; `CompletedStructure` adds `type:"home"`, `completedDay`) | true | true | world singleton NPC construction state; starts `nextHomeNumber: 19`, empty lists; `ensureConstruction` defaults/normalizes legacy snapshots; see [docs/town-construction.md](town-construction.md) |
| `TownAIStats` | `{ enabled, paused, model, assigned, requests, totalRequests, ok, invalid, errors, fallbacks, skipped, rateLimited, planSteps, planCompletions, promptTokens, completionTokens, totalTokens, avgLatencyMs, circuitState: "closed"\|"open"\|"half_open", consecutiveFailures }` | true | false | world singleton; updated by `TownAIService`; reset to defaults on restore (`enabled:false`, `paused:false`, `model:""`, `circuitState:"closed"`, counters 0); `getStats()` additionally exposes `totalLatencyMs` and `completed` |
| `TownRuntime` | `{ eventBudget, lastEventTick: Record<string, number>, pendingHousingEvent?: { text, extra, queuedTick } }` | false | false | server-only scratch, lazily ensured (no restock timer); `pendingHousingEvent` defers one housing summary when day-boundary event budget is exhausted (dropped after 8 ticks if still blocked) |

Entity kinds:

- `world` — global singleton (no transform): `TownClock`, `TownWeather`,
  `TownHazards`, `TownHealth`, `TownSecurity`, `TownDemography`, `TownForage`,
  `TownEconomy`, `TownCrops`, `TownInteriors`, `TownConstruction`, `TownStats`,
  `TownAIStats`, `TownRuntime`.
- `resident` — transform + `ResidentInfo`, `ResidentState`, `ResidentNeeds`,
  `ResidentPreferences`, `ResidentGenome`, `ResidentLifecycle`,
  `ResidentFamily`, `ResidentMemory`, `ResidentRelationships`,
  `ResidentSkills`, `ResidentEconomy`, `ResidentHealth`, `Emotions`, optional
  `ResidentDirective`, optional lazy `ResidentVisitorBonds`; transient
  `ResidentMotion` and optional transient `ResidentAIPlan`.
- `<species>` (`deer`, `rabbit`, `fox`, `wolf`, `bird`, `dog`, `cat`, `cow`,
  `sheep`, `chicken`, `horse`) — transform + `AnimalInfo`, `AnimalState`,
  `AnimalPreferences`, `AnimalGenome`, `AnimalLifecycle`, `Emotions`; transient
  `AnimalMotion`.
- `visitor` — transform + `VisitorInfo`, `VisitorProfile`, `VisitorQuests`,
  optional `VisitorIndoor` (only while inside a building); transient
  `VisitorIntent`, `VisitorInteractionRuntime`; owned by the participant
  (`ownerKey = participantKey`).

Default total entities on a fresh world: `1 + 50 + 160 = 211` (plus visitor
entities when participants join; no new entity kinds in 2.2/2.3/2.4/4.12 —
construction adds a world singleton and map/place/interior entries only).

## Systems (`systems.ts`)

Executed in order every tick after queued commands (NPC construction adds
step 0 first and step 11b after interiors; the other numbering is unchanged):

0. `constructionMapSyncSystem` (`createConstructionMapSyncSystem` in
   `construction.ts`): ensures `TownConstruction` and runs
   `syncConstructionMap` to re-apply persisted completed homes/active sites to
   the map, zones, pathfinder, places and dynamic interiors (idempotent via
   baseline signature; handles restore/legacy worlds before anything else).
1. `clockSystem`: resets `TownRuntime.eventBudget = 4`, ensures `TownAIStats`,
   writes `TownClock`/`TownWeather` from pure tick functions and emits
   `town-day` (day change), `town-phase` (phase change), `town-weather` (kind
   change) only on change.
2. `hazardsSystem` (2.4): ensures `TownHazards`; syncs season/year/dayOfSeason/
   temperature/band every tick (write only on change; `town-season` on season/
   year change), expires ended hazards (`town-hazard` end), runs the daily 07:00
   pass (roll hazard when eligible, apply crop/forage/market stress, update
   `TownStats.hazards`/`hazardDays`, emit `town-hazard` start/`town-event.hazard`
   and hazard memories). See Seasons, hazards, health & security above.
3. `ecologySystem` (`createEcologySystem` → `createLocalEcologySystem`):
   ensures `TownEcology` + derived `TownForage` summary; 240 deterministic wake
   slots per day process soil cells (water/litter/fungi/depth) and rooted plant
   patches (local growth/senescence/death/establishment from living neighbours);
   `TownForage` biome pools are rebuilt from local stocks rather than
   biome-wide daily regrowth. See Local ecology above.
4. `humanLifecycleSystem`: ensures missing `ResidentLifecycle`/`ResidentFamily`/
   `TownDemography` for fallback/manually built worlds; once per day at/after
   06:00 (`clock.day > lastLifecycleDay && minuteOfDay >= 360`) runs aging,
   old-age deaths, stage transitions, courtship/marriage, job succession and
   conception, then sets `lastLifecycleDay`; every tick checks and processes due
   births/deferred pregnancies. See Human lifecycle above.
5. `healthSystem` (2.4): ensures `TownHealth`/`ResidentHealth`; every 20 ticks
   checks clinic treatment for eligible symptomatic untreated residents resting/
   sleeping at `clinic` with a living doctor (capacity 3/day, conserved fee or
   free care, doctor care skill/relationship/memories/stats/events); once per
   day at/after 07:00 runs `runDailyHealthPass` (existing illness progression/
   recovery/deaths, new bounded onsets/contact/hazard risk, stats/events/
   memories). See Health above.
6. `societySystem`: lazily ensures missing `ResidentSkills`/`ResidentMemory`/
   `ResidentRelationships`; computes highest working teacher `teaching` skill;
   per tick iterates residents to apply work/study skill practice (fractional
   gain in `ResidentMotion.skillAcc`, integer hundredths applied to persisted
   progress/levels with teacher bonus); residents with stale `lastDecayDay` get
   the daily pass: memory decay/forgetting + recall emotion tint, relationship
   decay/pruning + dead-edge sweep, light same-workplace co-working bonds;
   writes batched `TownStats` updates for level-ups/forgotten memories/edge
   changes. Runs before resident/animal systems so society/emotion/skill effects
   apply the same tick.
7. `securitySystem` (2.4): ensures `TownSecurity`; when a pending incident
   reaches `resolveTick`, resolves it with the best living guard (guarding skill
   chance, outcomes/relations/health/money conservation, patrols/securityLevel/
   memories/stats/events); once per day at/after 18:00 runs the daily incident
   roll (guard coverage prevention or pending incident + `security` report).
   See Security above.
8. `aiPlanSystem` (`createAiPlanSystem` from `ai.ts`, 2.5): iterates residents
   with transient `ResidentAIPlan`; when `tick >= stepUntilTick`, the directive
   is missing/expired/mismatched, or the current step target became invalid,
   finds the next valid step (skipping invalid targets), writes it as a fresh
   `ResidentDirective` (`issuedTick = tick`, `untilTick = tick + step.untilTicks`),
   updates `index/stepStartedTick/stepUntilTick/updatedTick` and increments
   `TownAIStats.planSteps`; when none remain, clears plan+directive, returns
   `brain` to `"bt"` and increments `planCompletions`. Runs before
   `residentSystem` so a new step is live the same tick; scans zero entities
   when no plans exist.
9. `residentSystem`: ensure `ResidentGenome`/prefs/emotions/motion (fallback
   creation); expire/remove `ResidentDirective` past `untilTick`; build per-tick
   awake place occupants (companions/dynamic friends/rivals) and resident id
   map; derive per-resident interior comfort/cleanliness context when indoors at
   an interior; update needs (trait/emotion/friend/company + genome metabolism
   modifier + home/public comfort & clinic effects + 2.4 temperature-band/hazard
   and illness-symptom modifiers); appraise resident emotions (including genome
   temperament baseline, skill work/study effects, rival presence, staggered
   predator proximity check, interior comfort/cleanliness and 2.4 temperature/
   hazard/illness appraisal); resolve symptomatic/clinic context; if busy skip;
   else AI directive or BT (using memory/relationship/skills, tavern-seat/
   bakery-counter meal gating with fallback, 2.4 illness clinic/rest and
   harsh-environment shelter branches, and NPC construction `build-site`
   branch with assigned `constructionSiteId`; passes
   `activeConstructionSiteIds` to exclude active sites from non-builder
   destination candidates); advance along path; social
   encounter event check (encounter appraisal updates relationships/memories/
   emotions/skills).
10. `economySystem`: ensure `TownEconomy`/`TownCrops` and missing
    `ResidentEconomy`; when `clock.day > lastSettledDay` run deterministic
    `settleTownDay` for the completed day (4-season crops → production → bakery
    surplus → shop restock → price adjust/trade → wages → civic transfers →
    allowances → provisioning → business levy → treasury rebate →
    commit/stats/events); accrue `working` adult-worker ticks in transient
    `economyWorkAcc` into persisted `workTicksToday` every 20 ticks. See Economy
    above.
11. `interiorsSystem` (2.2, `createInteriorsSystem` after economy): ensure
    `TownInteriors` (deterministic fallback for legacy/manual worlds); when
    `clock.day > lastDailyDay` run `runDailyInteriorsPass` (home/public decay,
    household cleaning/repairs, home upgrades + furniture purchases, conserved
    transfers, stats/`moneySupply`, bounded `housing` event); flush a deferred
    `TownRuntime.pendingHousingEvent` on the next tick with event budget (drop
    after 8 ticks if still blocked). See Building interiors & housing above.
11b. `constructionSystem` (`createConstructionSystem` in `construction.ts`):
    ensures `TownConstruction`; when `clock.day > lastDemandDay &&
    minuteOfDay >= 420` runs `evaluateConstructionDemand` (07:00 daily demand
    check, deterministic site/payment/start + `town-event.construction` +
    `mapDelta`); then `advanceConstruction` replaces dead builders, adds +1
    labor per active builder per tick during 07:00–19:00, emits halfway event
    and completes at `laborRequired` (map flip, dynamic interior, household
    move/pantry transfer, `housing` move event, `mapDelta`). See
    [docs/town-construction.md](town-construction.md).
12. `animalSystem`: clone/read `TownForage`/`TownEcology`; build
    resident/human/predator lookup; collect animal entries and species positions;
    for each animal in ascending id: derive `strategy =
    deriveAnimalForagingStrategy(species, genome)`; age + old-age death check;
    pet/domestic daily provisioning; local patch grazing via `grazeLocalPatch`
    with `strategy.patchRadius` and intake scaled by `intakeScale` (or pet
    scavenging); satiety decay; starvation counter/death check; due-birth litter
    creation; spatial-query mating and pregnancy update; write
    `AnimalLifecycle`; appraise emotions (with genome fearfulness); busy check;
    fear/speed-gene-scaled prey flee/retreat; predatory prey-seeking/hunting with
    favorite-prey, anger, size-capture and satiety; then shared base behavior:
    patch arrival (`forage:` path → species forage label + forage bout, reset
    search backoff), depletion-triggered patch switch for hungry foragers
    (`depletionThreshold`/`satietyTarget` → `findNearbyLiveForageTile` with
    `currentRatio` and `minImprovement` (~0.06) guard, all-ring scan,
    `homeRangeRadius` only for domestic animals, `strictPreferredBiome`
    livestock pasture preference with grass/meadow fallback → move label +
    path; failed search/path sets `nextForageSearchTick` backoff), and on bout
    expiry the weighted `forage`/`rest`/`move`/`social` decision (heritable
    activity weights, satiety/rest chance/weather/cycle/sociability, dog
    owner-follow, juvenile mother-follow, hungry predator prey-roam; no
    re-roll mid-path; move with no scored destination picks a nearby walkable
    tile or falls back to `forage`/`rest`; arrival at a non-forage destination
    triggers an immediate decision); advance along path at `walkSpeed` (flee/
    hunt already advanced at `runSpeed`); persist forage/ecology pools if
    consumed; refresh `TownStats` population counts. Hunt/birth/starvation/
    old-age all update stats and emit bounded events.
13. `visitorSystem`: for each visitor with `VisitorIntent` and no
    `VisitorIndoor` component, move with non-zero direction using
    `VISITOR_WALK_STEP` or `VISITOR_RUN_STEP` when `intent.run === true`
    (0.7/1.05 tiles/tick legacy; ≥0.14/0.28 = ~2.8/5.6 tiles/s at 20 Hz in
    scaled modes) scaled by intent length (≤1), with tile circle collision
    (`VISITOR_RADIUS = 0.28`) and axis slide. Visitors with `VisitorIndoor` are
    skipped (indoor movement ignored).

Visitor interaction (2.3) adds no per-tick system: `talk`/`trade`/`quest`
handlers run when queued commands are drained, `enter` calls
`onVisitorEnteredBuilding` for visit quests, and `advanceTownOffline` calls
`advanceTownInteractionOffline` for capped bond decay. 2.5 adds only the
`aiPlanSystem` step above before `residentSystem`; external requests remain
asynchronous off-tick, and admin runtime control runs in the queued `ai`
command handler.

## Participant lifecycle & commands (`commands.ts`, `index.ts`)

- `onJoin(ctx, session)`: always emits `map` and `content` to the session. If
  the session is already bound (reconnect / restored `ownerKey`), it keeps the
  same entity; otherwise it spawns a `visitor` entity at a deterministic plaza
  offset (index = number of existing `visitor` entities) and calls
  `ctx.bindEntity(sessionId, eid)`. If the entity has `VisitorInfo`,
  `ensureVisitorProfile` creates missing `VisitorProfile`/`VisitorQuests`:
  first creation funds `VISITOR_INITIAL_WALLET = 30` coins once from
  `TownEconomy.externalBalance -= 30`; reconnect/restore reuses the persisted
  profile and does not re-fund.
- `onLeave`: clears `VisitorIntent` to `{dx:0, dy:0}`; the visitor entity stays
  in the world (reconnect re-binds it; position, profile, inventory, standing,
  quests and bonds persist). A visitor inside a building keeps `VisitorIndoor`
  across disconnect/reconnect; `exit` works after reconnect.
- Commands (`createTownCommands(sim)` registers `move`, `say`, `enter`, `exit`,
  `talk`, `trade`, `quest` and the admin-only `ai` runtime-control command;
  public `content.commands` lists only `enter`, `exit`, `move`, `quest`, `say`,
  `talk`, `trade` — `ai` is intentionally omitted from the visitor catalog):
  - `move` `{ dx: number, dy: number }` (finite; vector clamped to length ≤ 1;
    malformed payloads ignored). Sets the visitor's intent; collision keeps
    visitors out of water/buildings/out of bounds (axis slide on obstacles).
    Ignored while `VisitorIndoor` (intent forced to `{dx:0,dy:0}`).
  - `say` `{ text: string }` — trimmed, control characters stripped, 1..120
    chars, otherwise ignored. Broadcasts `chat` event
    `{ from: participantKey, entityId, text }` to all sessions; not processed
    by residents.
  - `enter` `{ buildingId: string }` — validated visitor interior entry
    (plain-object/non-empty ≤64-char id, bound visitor entity, not already
    inside, known building, within 1.6 tiles of door, public access, open
    hours/weekday, not full); success snaps to door tile, clears intent, sets
    `VisitorIndoor`, increments `TownStats.interiorVisits` and calls
    `onVisitorEnteredBuilding` (visit-quest progress); emits a scoped
    `interior` event to the acting session on success or failure (`reason`:
    `invalid_payload`, `no_session_entity`, `not_visitor`, `already_inside`,
    `unknown_building`, `too_far`, `private`, `staff_only`, `closed`, `full`).
  - `exit` — clears `VisitorIndoor`, clears intent and restores the visitor to
    the door tile (spawn/nearest walkable fallback); emits scoped `interior`
    (`not_inside` if not inside). See Building interiors & housing and
    [docs/town-interiors-housing.md](town-interiors-housing.md) §4.
  - `talk` `{ residentId?: string (≤64), name?: string (≤40), topic?: string }`
    — at least one of `residentId`/`name` (exact resident id matched first,
    else exact name); `topic` defaults to `greet`, normalized lowercase, one of
    `greet|work|family|town|mood|quest|help` (unknown → `unknown_topic`, bad
    type/length/missing target → `invalid_payload`). `no_session_entity`,
    `not_visitor`; `unknown_resident`; reachability (`sleeping`/`commuting`
    rejected; if visitor indoors at building B resident must be inside the
    same B else `resident_not_here`; outdoors rejects any indoor resident with
    `resident_indoors` and requires distance ≤ `TALK_RADIUS = 2.5` tiles else
    `too_far`); cooldown `TALK_VISITOR_COOLDOWN_TICKS = 2` per visitor and
    `TALK_RESIDENT_COOLDOWN_TICKS = 20` per visitor+resident (`cooldown` +
    `retryAfterTicks`). Success emits scoped `dialogue` to the acting session
    only (never global), updates profile/bond/standing/memory/emotion/quest
    progress (see Visitor interaction); failure emits scoped `dialogue` with
    `ok:false, reason, tick` (+ available topic/resident/retryAfterTicks).
  - `trade` `{ action: "buy"|"sell"|"gift"|"list", goodId?, qty?: integer
    1..20 (default 1), residentId?|name?, buildingId?: string (≤64) }` —
    payload/action checks `invalid_payload`/`unknown_action`/
    `no_session_entity`/`not_visitor`/`invalid_qty` (`buildingId`/`qty`
    checked before `list`); non-list actions share
    `TRADE_VISITOR_COOLDOWN_TICKS = 2` per visitor (`cooldown` +
    `retryAfterTicks`) checked before `goodId`/target/venue validation; `list`
    is free/read-only (skips cooldown) and returns wallet/inventory/venue
    prices/stock/open state. Public venues (`market`, `shop`, `bakery`,
    `tavern`, `tailor`) require being inside that building while open; staff-
    only `carpentry` trades outdoors within `TRADE_DOOR_RADIUS = 2.0` tiles of
    its door while open (`unknown_good`, `unknown_venue`, `closed`,
    `not_at_venue`, `not_inside`, `too_far`). Gift uses the same resident
    reachability as talk
    (`unknown_resident`, `resident_not_here`, `resident_indoors`, `sleeping`,
    `commuting`, `too_far`) and inventory/stock checks. Buy/sell/gift flow,
    prices, caps, stock/cash reasons (`insufficient_stock`, `insufficient_funds`,
    `inventory_full`, `inventory_stack_full`, `insufficient_items`,
    `venue_does_not_buy`, `venue_stock_full`, `venue_cash_low`) in Visitor
    interaction. Success/failure emits scoped `trade` event only to the acting
    session.
  - `quest` `{ action: "list"|"accept"|"abandon"|"turnin", questId?: string
    (required non-list, ≤80) }` — `invalid_payload`/`unknown_action`/
    `no_session_entity`/`not_visitor`; 1-tick visitor cooldown gates all quest
    actions (`QUEST_VISITOR_COOLDOWN_TICKS = 1`; `cooldown` + `retryAfterTicks`;
    successful non-list actions set it, `list` does not set it but same-tick
    `list` after an action is still gated); accept requires the quest board (plaza tile or inside
    `town-hall`) or proximity to the giver within `QUEST_ACCEPT_RADIUS = 4`
    tiles (both outdoors, or same indoor building; sleeping/commuting do not
    block) and active count < `QUEST_MAX_ACTIVE = 3`; turn-in requires active
    complete quest and living giver `giver_unavailable` and same indoor
    building or outdoors within `QUEST_TURNIN_RADIUS = 3` tiles (sleeping/
    commuting rejected); other reasons `already_active`, `unknown_offer`,
    `too_many_active`, `too_far`, `not_active`, `not_complete`,
    `resident_not_here`, `resident_indoors`. Success/failure emits scoped
    `quest` event only to the acting session (`list`/`accept`/`abandon`/
    `turnin`, plus `progress` emitted by talk/trade/gift/enter hooks). Details
    in Visitor interaction.
  - `ai` `{ action: "status"|"assign"|"unassign"|"pause"|"resume"|"set"|"reload", ... }`
    — admin-only runtime control of the running `TownAIService` (2.5,
    omitted from `content.commands`). Payloads: `status` none; `assign`
    `{ residents: "none"|"all"|"id1,id2" }`; `unassign`
    `{ residents?: "all"|"id1,name2" }` (omitted/`all` clears all); `pause`/
    `resume` none; `set` `{ config: { <runtime config keys> } }`; `reload`
    none. Requires the real RBAC `admin` role via the additive kernel
    `SessionInfo.roles?: readonly string[]` (non-enumerable live getter
    populated from validated WorldServer session roles; missing/unreadable
    roles deny by default). `player`/open-join guests (default `["player"]`)
    reach the handler and receive `{ ok:false, error:"forbidden",
    reason:"admin_role_required", roles }`; `observer` is rejected by kernel
    RBAC before the handler (`commandResult` `ok:false, error:"forbidden"` +
    kernel audit `connection.forbidden`, no `ai` event). Every response is a
    scoped `ai` event (`ctx.emitTo(sessionId, "ai", payload)`) including
    `tick`; success payloads `{ ok:true, action, ... }` (`status` → `status`;
    `assign` → `assigned, assignedEntityIds, unknown, status`; `unassign` →
    `removed, removedIds, assigned, assignedEntityIds, unknown, status`;
    `pause`/`resume` → `status`; `set` → `changedKeys, config, status`;
    `reload` → `config, status`), failures `{ ok:false, action, error, reason?,
    message? }` with `error` one of `forbidden`, `invalid_payload`,
    `unknown_action`, `ai_unavailable`, `invalid_request`; the handler never
    throws. `set` accepts only runtime keys (`model, residents, intervalMs,
    timeoutMs, maxConcurrency, temperature, reasoningEffort,
    maxRequestsPerDay, maxRequestsPerResidentPerDay, maxConsecutiveFailures,
    circuitCooldownMs, circuitMaxCooldownMs, skipSleeping, planStepTicks,
    maxPlanSteps, maxOutputTokens`), rejects `baseUrl`/`apiKey`/`enabled` as
    server-side, validates atomically (rejected patch leaves config/timers/
    circuit unchanged), and never returns URLs/keys/secrets. Service lookup
    uses the `WeakMap<World, TownAIService>` registry
    (`getTownAIServiceForWorld`), so the live instance is found in single- and
    multi-world runs and even with `TOWN_AI_RESIDENTS=none`; a missing service
    returns `ai_unavailable` (`reason: "no_ai_service"`). Runtime changes
    apply immediately: timers rescheduled only when needed (never
    duplicated), generation bumped and in-flight requests aborted (stale
    results ignored), assignment removal/unassign clears removed residents'
    plans+directives (back to BT), `pause` clears active plans+their
    directives and skips polls, `resume` resets the circuit breaker and
    resumes polling, `reload` re-reads allowlisted `TOWN_AI_*` from process env
    plus env file (`TOWN_ENV_FILE` or `.env`; file keys override process env
    for allowlisted keys), validates before applying, may change
    `baseUrl`/`apiKey` server-side, and clears plans+directives if AI becomes
    disabled. Allowed/denied admin attempts emit structured
    `town AI runtime control` audit log entries (scope `town-ai`; actor,
    action, outcome, sanitized details; never secrets/URLs). See External AI
    brain bridge and [docs/town-llm.md](town-llm.md) §3 for exhaustive detail.
  - Protocol-level `commandResult` acknowledgements work as usual when
    `requestId` is supplied (handled `enter`/`exit`/`talk`/`trade`/`quest`/`ai`
    failures still return `ok: true` at the protocol layer — except the
    kernel-blocked observer `ai` call, which returns `forbidden`; business
    results are in the scoped `interior`/`dialogue`/`trade`/`quest`/`ai`
    events). Residents/animals are server-driven and cannot be commanded
    directly.

## Daily history directories & replayable events (`history.ts`, `src/server/daily-history.ts`)

Town live worlds maintain a durable, replayable per-day archive independent of
the snapshot file. The generic writer lives in the kernel
(`src/server/daily-history.ts` → `DailyHistoryArchive`), the town sample/event
builder in `games/town/history.ts` (`TownHistoryRecorder`), the generic event
tap in `WorldServer` (`onGameEvent`, invoked once per broadcast or per session
`emitTo` target even with no clients connected), and `src/main.ts` wires them
for single- and multi-world town hosts. `TownWorldMeta { seed }` is persisted on
the world singleton so map regeneration for history metadata is deterministic
after restore regardless of env changes.

Layout under `<TOWN_HISTORY_DIR>/<worldId>/`:

```
index.json                 {type:"history-index",version:1,worldId,gameId,updatedAt,days:[HistoryDayEntry...]}
day-0001/day.json          HistoryDayEntry (same object as in index.days)
day-0001/trace.jsonl       first line meta (type:"meta", gameId:"town", worldId, seed,
                           config, tickRate, ticksPerDay, sampleEveryTicks, recordedAt,
                           days:1, day, history:{daily:true,day,version}, map)
                           then interleaved {type:"sample"} and {type:"event"} lines
```

`HistoryDayEntry` = `{day, dir, startTick, endTick, startMinuteOfDay,
endMinuteOfDay, weekday, closed, samples, events, openedAt, closedAt, summary}`.
`summary` (written when the day closes) records `day, season, weather,
residents, wildlife, domestic, animals, visitors, moneySupply` and key
cumulative `stats` (`births, naturalDeaths, residentBirths, residentDeaths,
residentOldAgeDeaths, marriages, hunts, meals, tradeImports, tradeExports`).

- **Day rollover**: when the clock day increases, `closeDay(prev, {endTick,
  endMinuteOfDay, summary})` finalises the previous directory, then the next
  day directory opens with its own meta line, an initial sample at the boundary
  tick, and a fresh `sampleIndex` sequence. Every day file is independently
  replayable by the observer.
- **Samples**: taken at the day boundary and every `sampleEveryTicks`; shape is
  the town sample the observer normalizes (`residents` full per-resident rows,
  `animals` `{id,species,wild,x,y,ageClass,generation,behavior}`, `visitors`
  `{id,name,x,y,indoor}`, `counts`, `animalCounts`, `activityCounts`,
  `brainCounts`, `aiDirectives`, `needsAvg`, `emotionsAvg`, `environment`,
  `health`, `security`, `stats`, `forage`, `residentTemperamentAvg`,
  `residentLifecycle`, `society`, `economy`, `interiors`, `interaction`,
  `entityTotal`) but omits lab timing (`msPerTick`) — live server samples do not
  measure per-tick duration.
- **Events**: the `WorldServer.onGameEvent` tap forwards broadcasts to the
  recorder; `buildTownHistoryEvent` maps `town-event` (payload `kind`/`text` +
  `data` extras), `town-weather`, `town-hazard`, `town-season`, `chat`,
  `work` (broadcast work phases) and `mapDelta` into `{type:"event", tick,
  day, minuteOfDay, timeOfDay, name, kind, category, text, data}`. `mapDelta`
  is recorded as `{name:"mapDelta", kind:"construction", category:"construction",
  text:"地图更新", data:{tiles,buildings,places,interiors}}`; the recorder
  applies deltas to its map copy, and tracks the construction signature to
  rebuild its map from baseline + `applyConstructionToMap` so new-day meta maps
  include restored/offline structures. Categories: `life`, `daily`, `economy`,
  `health`, `safety`, `environment`, `chat`, `work`, `construction`, `other`.
  Session-scoped events
  (`map`/`content`/`ecology`/`interior`/`dialogue`/`trade`/`quest`/`ai`/
  per-session work rejections) and pure clock events (`town-day`,
  `town-phase`) are not recorded. Events are buffered from the
  tap and flushed in `afterStep` with the day's samples (queue capped at 4096,
  oldest dropped with one warning). See `docs/evolution-trace.md` §Replayable
  event lines for the record table.
- **Restart / resume / errors**: a new recorder resumes the archive from
  `index.json` (or rebuilds it from `day-*/day.json` / scanning `trace.jsonl`
  when missing/corrupt). `beginDay` on an existing day rescans the trace for
  sample/event counts and last tick, appends without duplicating the meta line,
  and continues `sampleIndex` from the existing sample count. A world restored
  to a day older than recorded history skips new records with one warning.
  `finish()` flushes the last pending events/sample and closes the file handle
  without closing the day (`closed:false` so it resumes after restart).
  Retention prunes oldest closed day directories beyond
  `TOWN_HISTORY_RETENTION_DAYS`. All file errors are reported through
  `onError`/logged warnings; a failed recorder setup disables history without
  failing world startup.
- **Observer**: `scripts/observer-server.ts` adds `GET /api/history?path=<dir>`
  (returns the history index JSON; 400/403/404/422 on bad input). The observer
  page accepts `?history=/data/town-demo/town-history/town-demo` (optional
  `&day=N`, `&follow=0`), shows a **每日目录** day selector, live-follows the
  latest open day and auto-switches when the index reports a new day, and
  renders an **事件流** panel (category filters, click-to-jump to the nearest
  sample, active event highlight/auto-scroll) plus band event ticks. The town
  map is drawn as top-down pixel art: cached pixel terrain, pixel buildings
  with pitched roofs/windows/doors/signs and warm night window light, resident/
  visitor/animal pixel sprites (activities/roles/hats, shadows, activity foot
  rings, AI sparkles), POI props, day/night tint and rain streaks — no dot
  markers or flat square building blocks. Legacy lab traces without events or
  animal/visitor positions still load; `?history=` works for any archived
  world directory.
- **Live town dashboard (`clients/town/index.html`)**: the same pixel-art
  style is applied to the live WS map — cached pixel terrain atlas (17 tile
  types), pitched-roof pixel buildings with windows/doors/signs/chimneys and
  night window/lamp lighting, procedural pixel resident sprites (role outfits/
  hats/activity poses/AI sparkle/activity foot rings/health rings), pixel
  animal and visitor sprites, POI props, crop/forage/ecology overlays, day/night
  tint and animated rain; hover, click selection, interior markers, occupancy
  badges, favorite/relationship overlays and hit testing keep working. Animal
  hover/detail show the shared base behavior, gait and species walk/run speeds,
  and the legend notes nearby patch foraging and depleted-patch switching.

## Events

All events are transient and delivered attached to the session's next `state`
message. `town-event` payloads include `kind`, `text`, `tick`, plus
kind-specific fields; only 4 `town-event`s can be emitted per tick
(`MAX_TOWN_EVENTS_PER_TICK`) and per-kind cooldowns suppress chatter. Live town
history additionally mirrors broadcast events (`town-event`, `town-weather`,
`town-hazard`, `town-season`, `chat`, broadcast `work`, and `mapDelta`) into the
daily replayable `event` stream (see §Daily history directories & replayable
events); `mapDelta` is logged as a `construction` event and applied to the map
copy. Observer traces apply `mapDelta` to `meta.map` during parse/live tail and
suppress it from the visible event list (replay shows the latest structure
state across the trace).
`interior`, `dialogue`, `trade`, `quest` and `ai` are **scoped** session
events delivered via `ctx.emitTo` only to the acting session (never broadcast
as `town-event`, no global event budget/cooldown).

| Event | When | Payload |
|---|---|---|
| `map` | every join (to that session) | map payload above |
| `content` | every join (to that session) | content payload above |
| `mapDelta` | broadcast (`ctx.emitAll`) when NPC construction starts/completes a site; also recorded as a history/trace `event` line (`category:"construction"`) | `{ tiles: [{x,y,code}], buildings: [MapBuildingPayload], places: [ContentPlace], interiors: [ContentInteriorPayload] }`; start = footprint/door tiles + building/place type `construction` + `interiors: []`; complete = footprint/door tiles + building/place type `home` + new home interior entry; places include `door` + `tileX`/`tileY`; see [docs/town-construction.md](town-construction.md) |
| `interior` | scoped to acting session (`ctx.emitTo`) on visitor `enter`/`exit` success or failure; never broadcast as `town-event` | `{ action: "enter"\|"exit", ok, buildingId: string\|null, interiorId?, type?, name?, reason?, tick, occupants?, capacity?, residentOccupants? }` (`reason`: `invalid_payload`, `no_session_entity`, `not_visitor`, `already_inside`, `not_inside`, `unknown_building`, `too_far`, `private`, `staff_only`, `closed`, `full`) |
| `dialogue` | scoped to acting session on `talk` success/failure (never global) | success `{ action:"talk", ok:true, residentId, residentName, topic, text (≤240 chars), affinity, bond:{familiarity,trust,affection,talkCount}, standing, mood?, tick }`; failure `{ action:"talk", ok:false, reason, tick, topic?, residentId?, residentName?, retryAfterTicks? }` (`reason`: `invalid_payload`, `unknown_topic`, `no_session_entity`, `not_visitor`, `unknown_resident`, `sleeping`, `commuting`, `resident_not_here`, `resident_indoors`, `too_far`, `cooldown`) |
| `trade` | scoped to acting session on `trade` command success/failure; distinct from `town-event` kind `trade` (daily caravan) | `list`: `{ action:"list", ok:true, wallet, inventory, inventoryUnits, maxUnits, maxStack, standing, accessibleVenueId, venues:[...], tick }`; `buy`/`sell`: `{ action, ok:true, venueId, buildingId, goodId, qty, unitPrice, total, wallet, inventory, inventoryUnits, stock, tick }`; `gift`: `{ action:"gift", ok:true, goodId, qty, residentId, residentName, text, bond:{familiarity,trust,affection,gifts}, standing, inventory, tick }`; failure `{ action, ok:false, reason, tick, ...context }` (`reason`: `invalid_payload`, `unknown_action`, `no_session_entity`, `not_visitor`, `unknown_good`, `invalid_qty`, `unknown_venue`, `closed`, `not_at_venue`, `not_inside`, `too_far`, `unknown_resident`, `resident_not_here`, `resident_indoors`, `sleeping`, `commuting`, `cooldown`, `insufficient_funds`, `insufficient_stock`, `inventory_full`, `inventory_stack_full`, `insufficient_items`, `venue_does_not_buy`, `venue_stock_full`, `venue_cash_low`) |
| `quest` | scoped to acting session on `quest` command and successful `enter` visit-quest hook | `list`: `{ action:"list", ok:true, offers, active, completedCount, standing, tick }`; `accept`: `{ action:"accept", ok:true, quest, activeCount, tick }`; `abandon`: `{ action:"abandon", ok:true, questId, activeCount, tick }`; `turnin`: `{ action:"turnin", ok:true, quest, paidCoins, paidByGiver, paidByTreasury, rewardStanding, standing, wallet, activeCount, completedCount, bond:{familiarity,trust,affection}, tick }`; `progress`: `{ action:"progress", ok:true, questId, templateId, title, progress, target, ready, tick }`; failure `{ action, ok:false, reason, questId?, tick, ... }` (`reason`: `invalid_payload`, `unknown_action`, `no_session_entity`, `not_visitor`, `cooldown`, `already_active`, `unknown_offer`, `too_many_active`, `too_far`, `not_active`, `not_complete`, `giver_unavailable`, `resident_not_here`, `resident_indoors`, `sleeping`, `commuting`) |
| `control` | scoped to the controller session via `emitTo` for `attach`/`offer`/`idle`/`decision_result`/`release`/`status`/rejections (never broadcast; never consumes `town-event` budget) | `{ action, ok, reason?, ... }` — see [`docs/town-control.md`](town-control.md) for attach/poll/decide/release/status payloads, observation, offer ids/deadlines, error reasons and counter fields |
| `work` | `started`/`completed`/`failed`/`cancelled` broadcast via `emitAll`; per-session rejections via `emitTo` (never consumes the global `town-event` budget) | `{ phase: "started"\|"completed"\|"failed"\|"cancelled"\|"rejected", action, tick, actorEntityId, actorName?, code?, targetTile?, startedTick?, endsTick?, biome?, goodId?, qty? }`; see `docs/town-work.md` |
| `ai` | scoped to requesting session on admin `ai` command success/failure (never broadcast; observer blocked by kernel RBAC before handler, no `ai` event) | success `{ ok:true, action, tick, ... }` (`status` → `status`; `assign` → `assigned, assignedEntityIds, unknown, status`; `unassign` → `removed, removedIds, assigned, assignedEntityIds, unknown, status`; `pause`/`resume` → `status`; `set` → `changedKeys, config, status`; `reload` → `config, status`; `status` is secret-free `TownAIStatus` with `running/paused/timerScheduled/inFlight/assignedEntityIds/unknownResidents/config/stats/circuit/budgets`, `config` is `describeTownAIConfig`); failure `{ ok:false, action, tick, error, reason?, message? }` (`error`: `forbidden` with `reason:"admin_role_required"` + `roles`, `invalid_payload`, `unknown_action`, `ai_unavailable` with `reason:"no_ai_service"`, `invalid_request`) |
| `town-day` | day increments | `{ day, weekday }` |
| `town-phase` | night↔dawn↔day↔dusk change | `{ phase, day, minuteOfDay }` |
| `town-weather` | weather kind change | `{ kind, day, minuteOfDay }` |
| `town-season` | 2.4 season/year change (global `emitAll`, rare) | `{ season, year, day, dayOfSeason }` |
| `town-hazard` | 2.4 hazard start/end (global `emitAll`) | start `{ action: "start", kind, label, severity, startDay, endDay, day }`; end `{ action: "end", kind, label, severity, startDay, endDay }` |
| `town-event` kind `work` | resident starts/returns to work or school | `{ kind, text, tick, residentId, residentName, placeId }` (cooldown 8) |
| `town-event` kind `meal` | resident starts eating breakfast/lunch/dinner/snack | `{ kind, text, tick, residentId, residentName, placeId }` (cooldown 18) |
| `town-event` kind `social` | two residents near each other while socializing or sheltering at tavern/library | `{ kind, text, tick, residentId, residentName, otherResidentId, otherResidentName, placeId, friends: boolean }` (global cooldown 25, resident 400; `friends` = either is a dynamic friend; outcome-dependent social/relationship/memory/emotion effects, see Memory/relationships) |
| `town-event` kind `shelter` | resident arrives at shelter during rain/storm/hazard/temperature extreme | `{ kind, text, tick, residentId, residentName, placeId, hazard? }` (cooldowns 40; `hazard` = hazard kind when sheltering from an active hazard) |
| `town-event` kind `hunt` | predator catches prey | `{ kind, text, tick, predator, prey, predatorEntityId, preyEntityId }` |
| `town-event` kind `birth` | litter born after pregnancy (cooldown 20; budget-bounded) | `{ kind, text, tick, species, motherId, fatherId, count, generation, litterSize }` |
| `town-event` kind `death` | starvation or old age removes an animal (cooldown 20; budget-bounded) | `{ kind, text, tick, species, animalEntityId, cause: "starvation"\|"old_age", generation }` |
| `town-event` kind `marriage` | couple marries (cooldown 10; budget-bounded) | `{ kind, text, tick, residentId, residentName, spouseId, spouseName, homeId, marriageTick }` |
| `town-event` kind `resident-aged` | resident stage transition child→teen, teen→adult, adult→elder (cooldown 40; budget-bounded) | `{ kind, text, tick, residentId, residentName, fromStage, toStage, ageDays, role }` |
| `town-event` kind `resident-born` | human birth(s) (cooldown 5; budget-bounded; twins share one tick/event with `twins: true`; some births may only exist in components/stats due to cooldown/budget) | `{ kind, text, tick, residentId, residentName, motherId, motherName, fatherId, fatherName, sex, generation, homeId, birthTick, twins }` |
| `town-event` kind `resident-died` | human old-age or severe-illness death (cooldown 10; budget-bounded) | `{ kind, text, tick, residentId, residentName, cause: "old_age"\|"illness", ageDays, generation, homeId, sex }` |
| `town-event` kind `relationship` | notable friendship/rival/conflict transition (cooldown 80; budget-bounded) | `{ kind, text, tick, residentId, otherResidentId, change: "friend"\|"close_friend"\|"rival"\|"conflict", placeId }` |
| `town-event` kind `wage` | daily settlement with ≥1 paid worker (cooldown 1200; budget-bounded) | `{ kind, text, tick, day, workers, paid, tax, subsidies }` (`paid` = gross wages incl. withheld tax) |
| `town-event` kind `harvest` | daily settlement with crop harvests (cooldown 300; budget-bounded) | `{ kind, text, tick, day, crops: Partial<Record<CropKind, number>>, goods: Partial<Record<GoodId, number>> }` |
| `town-event` kind `production` | daily settlement with workplace output (cooldown 220; budget-bounded) | `{ kind, text, tick, day, produced: Partial<Record<GoodId, number>> }` |
| `town-event` kind `trade` | daily settlement with imports/exports (cooldown 400; budget-bounded) | `{ kind, text, tick, day, imports, exports, importValue, exportValue }` (`imports`/`exports` are `Partial<Record<GoodId, number>>` maps) |
| `town-event` kind `purchase` | major clothes/furniture purchase from the shopping action (cooldown 240; budget-bounded) | `{ kind, text, tick, residentId, residentName, placeId, item: "clothes"\|"furniture", spent }` (`spent` = total shopping trip cost) |
| `town-event` kind `housing` | daily housing pass with ≥1 home upgrade (cooldown 300; budget-bounded; one summary per day, deferred via `TownRuntime.pendingHousingEvent` when the day-boundary budget was spent) **or** household move into a completed constructed home (`phase: "move"`) | daily pass `{ kind, text, tick, day, count, upgrades: [{ homeId, tier, residentId, residentName, cost, materials: { timber } }] }`; move `{ kind, text, tick, phase: "move", homeId, fromHomeId, residentIds, day }` |
| `town-event` kind `construction` | NPC construction site started / halfway / completed (cooldown `townTicks(5)`; budget-bounded) | started `{ kind, text, tick, phase: "started", id, homeId, structureKind: "house", tile, x, y, w, h, door, laborRequired, builderIds, builderNames, laborCoins, materialCoins, timberCost, startedDay }`; halfway `{ phase: "halfway", id, homeId, structureKind, tile, laborDone, laborRequired, builderIds }`; completed `{ phase: "completed", id, homeId, structureKind, tile, x, y, w, h, door, completedDay }` |
| `town-event` kind `hazard` | 2.4 hazard start/end summary (cooldown 120; budget-bounded) | start `{ kind, text, tick, action: "start", hazard, severity, startDay, endDay, day }`; end `{ kind, text, tick, action: "end", hazard, severity, startDay, endDay }` |
| `town-event` kind `illness` | 2.4 daily health pass with new onsets/recoveries/deaths (cooldown 60; budget-bounded) | `{ kind, text, tick, day, newOnsets, recoveries, deaths, kinds }` (`kinds` maps illness kind → onset count) |
| `town-event` kind `clinic` | 2.4 clinic treatment check treated ≥1 patient (cooldown 30; budget-bounded) | `{ kind, text, tick, day, treated, fee, doctorId }` |
| `town-event` kind `security` | 2.4 daily incident roll produced a pending incident (cooldown 60; budget-bounded) | `{ kind, text, tick, day, incidentId, incident, placeId, severity, status: "pending", victimId, otherId }` |
| `town-event` kind `incident` | 2.4 incident prevented or resolved/unresolved (cooldown 60; budget-bounded) | `{ kind, text, tick, day, incidentId, incident, placeId, severity, status, responderId, victimId, otherId, lossCoins, injuryHealthLoss }` |
| `chat` | `say` command | `{ from, entityId, text }` |

Example texts: `"林晓梅 started a shift at General Store."`, `"周子涵
is having lunch at The Hearth Tavern."`, `"王嘉怡 and 陈思远
chatted at Town Plaza."`, `"陈思远 took shelter at The Hearth Tavern from
the rain."`, `"A fox caught a rabbit."`, `"A rabbit gave birth to 2 rabbits."`,
`"A fox starved."`, `"A deer died of old age."`, `"<name> and <name> married at
Cedar Cottage."`, `"<name> gave birth to <child>."`, `"<name> died peacefully at
home of old age (<N> days)."`, `"<name> and <name> grew closer at Town Plaza."`,
`"Payday: 33 workers earned 47 coins."`, `"Farmers harvested 12 crops from the
fields."`, `"Town workshops produced 9 goods."`, `"Market caravans imported 2 and
exported 1 goods."`, `"<name> bought new clothes at Tailor Shop."`,
`"<name> upgraded a home to tier 2."`, `"2 households upgraded their homes
(day 7)."`, `"Heatwave (severity 2) settled over the town until day 12."`,
`"Heatwave eased over the town."`, `"Town health: 1 new illness, 2 recovered
(day 6)."`, `"Clinic treated 1 patient (2 coins in fees)."`, `"Report: theft at
market."`, `"Guards resolved a theft at market."`, `"Guard r07 prevented a
dispute at tavern."`, `"<name> died after a severe illness (14 days)."`.

## External AI brain bridge (`ai.ts`, 2.5)

Default: every resident uses the deterministic behavior tree
(`ResidentState.brain === "bt"`). Setting `TOWN_AI_BASE_URL` enables a
`TownAIService` in `main.ts` for town worlds and assigns the residents named by
`TOWN_AI_RESIDENTS` to the external model. Residents not assigned stay on BT.
2.5 deeper LLM integration adds admin-only runtime control, enriched bounded
observations, validated multi-step plans, token/daily budgets, sleep skipping,
a circuit breaker and live smoke tooling; exhaustive detail lives in
[docs/town-llm.md](town-llm.md).

### Architecture & kernel touchpoint

- `ai.ts`: config/parser (`parseTownAIConfig`, `normalizeTownAIConfig`,
  `applyTownAIConfigPatch`, `describeTownAIConfig`), `TownAIService`,
  observation/request/prompt (`buildObservation`, `buildChatRequestBody`,
  `TOWN_AI_SYSTEM_PROMPT`), decision/plan parsing/validation/application
  (`parseAiDecision`, `validateDecisionTarget`, `validatePlanDecision`,
  `applyAiDecision`, `applyAiPlan`, `extractUsage`, `clearResidentAiPlan`,
  `clearResidentAiState`), tick-time `createAiPlanSystem`, and the admin
  `townAiCommand`.
- Service registry: `WeakMap<World, TownAIService>` in `ai.ts`;
  `getTownAIServiceForWorld(world)` lets the game command find the running
  instance without kernel coupling. Constructor registers, `dispose()`
  removes. `main.ts` already constructs one service per town world whenever
  `TOWN_AI_BASE_URL` is set and calls `start()`/`stop()` (no 2.5 wiring
  change); `TOWN_AI_RESIDENTS=none` still constructs and starts a
  zero-assignment service ready for runtime `assign`.
- Command: `commands.ts` registers `ai` alongside `move/say/enter/exit/talk/
  trade/quest`; intentionally omitted from the public `content.commands`
  visitor catalog.
- Components/system: `ResidentAIPlan` (`replicated: true`, `persist: false`)
  and expanded `TownAIStats` in `components.ts`; `createAiPlanSystem()` runs
  in `createTownSystems` before `createResidentSystem`.
- Kernel RBAC touchpoint (additive): `SessionInfo.roles?: readonly string[]`
  in `src/game/definition.ts`, populated in `src/server/world-server.ts` from
  validated session roles as a non-enumerable live getter on the session view
  (existing session-view equality/snapshots unchanged). Open/auth-token joins
  without an authenticator default to `["player"]`; `observer` is blocked by
  kernel RBAC before handlers; the town `ai` command requires `admin` and
  denies absent/unreadable roles by default.
- Smoke helper: `scripts/town-ai-smoke.ts` (`pnpm ai:smoke`), using the admin
  account token from `TOWN_AI_SMOKE_TOKEN`; never prints tokens/keys/URLs.

### AI environment variables

| Env | Values / range | Default | Notes |
|---|---|---|---|
| `TOWN_AI_BASE_URL` | `http://` or `https://` URL | unset/empty = disabled | OpenAI-compatible **API base** (e.g. `http://127.0.0.1:11434/v1`); `/chat/completions` is appended. A trailing `/chat/completions` is stripped/normalized. Server-side only (not runtime-settable except `reload`). |
| `TOWN_AI_API_KEY` | string | unset | optional Bearer token; sent only in `Authorization` header; never logged/stored in stats/errors. Server-side only. |
| `TOWN_AI_MODEL` | non-empty ≤120 chars | `gpt-4o-mini` | model name; runtime-settable |
| `TOWN_AI_RESIDENTS` | `none`, `all`, or comma-separated resident ids/names | `none` | case-insensitive match against `ResidentInfo.id` or `ResidentInfo.name`; entries separated by commas (names may contain spaces); unknown entries are warned and ignored; runtime `assign`/`unassign` |
| `TOWN_AI_INTERVAL_MS` | integer `10..3600000` | `3000` | polling interval wall-clock ms per assigned batch; runtime change replaces the timer cleanly |
| `TOWN_AI_TIMEOUT_MS` | integer `10..600000` | `5000` | per-request timeout ms |
| `TOWN_AI_MAX_CONCURRENCY` | integer `1..64` | `4` | max in-flight requests per service; runtime change applies to subsequent polls |
| `TOWN_AI_TEMPERATURE` | finite `0..2` | `0.2` | sampling temperature |
| `TOWN_AI_REASONING_EFFORT` | `none`, `minimal`, `low`, `medium`, `high`, `max` (case-insensitive, trimmed) | unset → `null` | optional chat-completions `reasoning_effort` (included in request body only when non-null; empty/whitespace = omit; invalid value errors with `Invalid TOWN_AI_REASONING_EFFORT`). Useful for reasoning-capable endpoints (e.g. `none` prevents reasoning tokens consuming `max_tokens`); runtime `null`/empty omits. |
| `TOWN_AI_MAX_REQUESTS_PER_DAY` | integer `0..1000000` (`0` = unlimited) | `500` | global wall-clock UTC-day cap across assigned residents; reset at UTC date change |
| `TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY` | integer `0..100000` (`0` = unlimited) | `200` | per-resident wall-clock UTC-day cap |
| `TOWN_AI_MAX_CONSECUTIVE_FAILURES` | integer `0..100` (`0` disables breaker) | `5` | consecutive transport/HTTP/timeout errors (invalid model content does not count) before opening circuit |
| `TOWN_AI_CIRCUIT_COOLDOWN_MS` | integer `100..3600000` | `30000` | base cooldown when the breaker opens |
| `TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS` | integer `100..3600000`, `>= TOWN_AI_CIRCUIT_COOLDOWN_MS` | `300000` | cap for exponential backoff (`base * 2^(openCount-1)`) |
| `TOWN_AI_SKIP_SLEEPING` | `1`/`true`/`0`/`false` (case-insensitive) | `false` | when true, poll skips residents with `ResidentState.activity === "sleeping"` (counted in `skipped`); default false keeps legacy behavior |
| `TOWN_AI_PLAN_STEP_TICKS` | integer `1..600` | `60` | default duration in **operational ticks** for a plan step without `until` (not scaled by `TOWN_TICKS_PER_DAY`; 60 ticks = 3 s real at 20 tps) |
| `TOWN_AI_MAX_PLAN_STEPS` | integer `1..4` | `4` | maximum accepted plan length (larger plans are `invalid` with `plan_too_long`) |
| `TOWN_AI_MAX_OUTPUT_TOKENS` | integer `16..1024` | `120` | `max_tokens` sent in chat-completions request (legacy default preserves provider/test behavior; raise for multi-step plans if needed) |

Optional 2.5 keys are omitted from `parseTownAIConfig({})` so the legacy
config object shape stays compatible, and are resolved to defaults by
`normalizeTownAIConfig`/`TownAIService`/`describeTownAIConfig`.
`parseTownAIConfig(env)` validates eagerly; error messages never echo the API
key or raw base URL. `describeTownAIConfig(config)` returns a secret-free
summary (`enabled, model, residents, intervalMs, timeoutMs, maxConcurrency,
temperature, reasoningEffort, maxRequestsPerDay,
maxRequestsPerResidentPerDay, maxConsecutiveFailures, circuitCooldownMs,
circuitMaxCooldownMs, skipSleeping, planStepTicks, maxPlanSteps,
maxOutputTokens, baseUrlConfigured, apiKeyConfigured`; booleans only for
baseUrl/key) used in logs/status. Runtime patch validation
(`applyTownAIConfigPatch`) accepts only runtime keys (`model, residents,
intervalMs, timeoutMs, maxConcurrency, temperature, reasoningEffort,
maxRequestsPerDay, maxRequestsPerResidentPerDay, maxConsecutiveFailures,
circuitCooldownMs, circuitMaxCooldownMs, skipSleeping, planStepTicks,
maxPlanSteps, maxOutputTokens`) and rejects unknown keys and server-side
`baseUrl`/`apiKey`/`enabled`; validation is atomic. `TownAIService` always
sends `user-agent: persistent-world-server/0.1`
and a stable per-resident `x-opencode-session: town-<worldId or default>-<residentId
or eid>` header (e.g. `town-town-ai-test-r01`; no secrets); some
OpenAI-compatible gateways require these to avoid missing-session errors.
`buildChatRequestBody` includes `reasoning_effort` only when
`config.reasoningEffort !== null` and sends `max_tokens =
config.maxOutputTokens ?? 120` (stream false).
`resolveResidentSelection(world, spec)` returns `{ eids, unknown }`; if no
resident matches, the service still starts logically but warns and issues no
requests (all residents remain on BT). `apiKey` is `null` when unset/empty.

### Runtime control (admin-only `ai` command, 2.5)

The `ai` command is handled by `townAiCommand` against the live service from
the `WeakMap<World, TownAIService>` registry. Every response is a scoped `ai`
event to the requester (plus `tick`); the handler never throws. Failure shape
`{ ok:false, action, error, reason?, message? }` with `error` ∈ `forbidden`,
`invalid_payload`, `unknown_action`, `ai_unavailable`, `invalid_request`.
Payloads/results:

| Action | Payload | Result event payload |
|---|---|---|
| `status` | — | `{ ok:true, action:"status", status }` |
| `assign` | `{ residents: "none"\|"all"\|"id1,id2" }` | `{ ok:true, action:"assign", assigned, assignedEntityIds, unknown, status }` |
| `unassign` | `{ residents?: "all"\|"id1,name2" }` (omitted/`all` clears all) | `{ ok:true, action:"unassign", removed, removedIds, assigned, assignedEntityIds, unknown, status }` |
| `pause` | — | `{ ok:true, action:"pause", status }` |
| `resume` | — | `{ ok:true, action:"resume", status }` (also resets circuit breaker) |
| `set` | `{ config: { <runtime config keys> } }` | `{ ok:true, action:"set", changedKeys, config: describeTownAIConfig, status }` |
| `reload` | — | `{ ok:true, action:"reload", config: describeTownAIConfig, status }` |

Authorization/audit:

- Requires real RBAC `admin` from the additive kernel `SessionInfo.roles`
  (`session.roles.includes("admin")`). Missing/unreadable roles deny by
  default.
- `player`/open-join guests (default `["player"]`) reach the handler and get
  `{ ok:false, error:"forbidden", reason:"admin_role_required", roles }`
  without mutation. `observer` is blocked by kernel RBAC before the handler
  (`commandResult ok:false, error:"forbidden"`, kernel audit
  `connection.forbidden`, no `ai` event).
- Allowed and denied admin attempts emit structured `town AI runtime control`
  audit log entries through the `TownAIService` logger (scope `town-ai`; actor,
  action, outcome, sanitized assigned/changed keys/counts; never secrets/URLs).
  Kernel audit covers authentication session roles and observer blocks.
  `ai_unavailable` (no service attached) cannot log via a service logger.
- `set` validates before mutation (atomic; rejected patch leaves config,
  timers and circuit unchanged) and rejects server-side keys `baseUrl`,
  `apiKey`, `enabled`; no response contains URLs/keys/secrets.

Runtime apply semantics on the live service:

- Config patches validated atomically, timers rescheduled only when needed
  (interval change, assignment, pause/resume; never duplicated); `stop()`/
  `dispose()`/`pause()` clear the timer.
- Config/assignment changes bump the request generation and abort in-flight
  requests; late/stale results from an old generation are ignored entirely
  (no directive applied, no stats/token outcome).
- Assignment changes clear plans + directives for removed residents (back to
  BT); kept residents continue. `assign`/`unassign` are the dedicated commands;
  `set.config.residents` (and programmatic `updateConfig({residents})`) also
  works and behaves like assign.
- `pause()` stops the timer, aborts in-flight requests, clears active
  multi-step plans and their directives, and skips polls (`skipped`
  increments); existing single-action directives from earlier decisions expire
  naturally.
- `resume()` clears the paused flag, resets the circuit breaker (manual
  recovery), reschedules the timer and resumes polling.
- `reload` (`reloadFromEnv`) re-reads allowlisted `TOWN_AI_*` keys
  (`TOWN_AI_ENV_KEYS`, all 18 keys above) from process env plus env file
  (`TOWN_ENV_FILE` or `.env`; file keys override process env for allowlisted
  keys), validates fully before applying, may change `baseUrl`/`apiKey`
  server-side, and only reports/logs the sanitized config. If the reloaded
  config disables AI (no `baseUrl`), the timer stops, in-flight requests abort,
  and plans + directives are cleared so residents return to BT. If
  `TOWN_AI_RESIDENTS=none` is in `.env`, `reload` resets assignment to `none`.

Programmatic API (`TownAIService`):

- `updateConfig(partial: TownAIConfigPatch): ResolvedTownAIConfig` — atomic
  patch + immediate apply, returns new resolved config.
- `assignResidents(spec): TownAIAssignResult` — `{ assigned,
  assignedEntityIds, unknown }`.
- `unassignResidents(spec?): TownAIUnassignResult` — adds `{ removed,
  removedIds }`; omitted/`all` clears all.
- `pause(): void`, `resume(): void`.
- `getStatus(): TownAIStatus` — `{ running, paused, timerScheduled, inFlight,
  assignedEntityIds, unknownResidents, config: describeTownAIConfig, stats,
  circuit: { state, consecutiveFailures, openUntilMs, openCount }, budgets:
  { day, globalUsed, globalLimit, perResidentLimit } }`; secret-free.
- `reloadFromEnv(options?)` — injectable `{ env, envFile, useEnvFile, exists,
  readFile }` for tests; returns resolved config.
- `getStats()`, `start()`, `stop()`, `dispose()`, `whenIdle()`, `poll()`;
  `directiveTtlTicks` follows the runtime `intervalMs` unless an explicit
  constructor override is supplied.
- Registry/helpers: `getTownAIServiceForWorld(world)`, `hasTownAIAdminRole(session)`,
  `extractUsage(envelope)`, `applyTownAIConfigPatch(current, patch)`.
  `applyAiDecision`/`applyAiPlan` are exported for tests/operators.

### Service lifecycle (`TownAIService`)

`new TownAIService({ config, world, worldId?, fetchImpl?, now?, logger?,
autoSchedule?, directiveTtlTicks?, tickRate?, setIntervalFn?, clearIntervalFn?,
setTimeoutFn?, clearTimeoutFn? })` — all timers/fetch/clock injectable for tests
(`autoSchedule: false` disables the interval; call `poll()` manually and
`await whenIdle()`).

- `start()`: idempotent; marks running, syncs `TownAIStats` (`enabled: true,
  paused: false, model, assigned`), logs secret-free start config, warns for
  unknown resident entries and for zero matches, then (if `autoSchedule`,
  enabled, not paused and assigned > 0) starts the interval timer calling
  `poll()`. Calling after `dispose()` throws.
- `poll()`: checks `active`/disposed/enabled/baseUrl; refreshes UTC budget day;
  prunes dead/disappeared assigned residents (`TownAIStats.assigned` updated);
  skips (incrementing `skipped`) when paused, circuit open, half-open with
  in-flight work, active plan, `skipSleeping` sleeping, or daily budget cap;
  otherwise round-robin cursor over assigned residents skipping in-flight,
  vanished, active-plan, sleeping, budget-blocked and already-in-flight ones,
  launching up to `maxConcurrency` requests (half-open: concurrency 1, at most
  one probe when nothing in flight). Any late in-flight result for a dead
  entity is ignored via `hasEntity`/apply guards. Initial assignment is
  resolved at construction; runtime `assign all`/`assignResidents("all")`
  refreshes to currently living residents; newborns otherwise stay on BT.
- `stop()` (async, idempotent) / `dispose()` (`stop` + forbids restart): clears
  the timer, aborts all in-flight `AbortController`s, awaits settled requests,
  clears in-flight state, syncs `TownAIStats.enabled = false`, and clears
  active `ResidentAIPlan`s (with their directives) for assigned residents. A
  generation counter invalidates late/aborted results: they never apply, do
  not change stats/tokens and emit no directives.
- `whenIdle()`: awaits currently in-flight requests (testing helper).
- `getStats()` returns a copy of all `TownAIStats` fields plus
  `totalLatencyMs` and `completed`; `TownAIStats` (world component, replicated,
  transient) mirrors the secret-free counters without latency totals.
- Directive TTL default:
  `directiveTtlTicks = max(2, round(intervalMs / (1000 / tickRate) * 2))` (at
  default 3000 ms & 20 tps = 120 ticks); follows runtime `intervalMs` unless
  constructor `directiveTtlTicks` override is set.

### Observation & request

Each request captures a compact, deterministic observation at launch (in the
service, off the simulation tick; fixed key order and sorted/capped arrays) and
POSTs JSON to `${baseUrl}/chat/completions`:

```jsonc
// Request body
{
  "model": "gpt-4o-mini",
  "messages": [
    { "role": "system", "content": "<TOWN_AI_SYSTEM_PROMPT>" },
    { "role": "user", "content": "<observation JSON string>" }
  ],
  "temperature": 0.2,
  "max_tokens": 120, /* = TOWN_AI_MAX_OUTPUT_TOKENS (default 120) */
  "stream": false,
  "reasoning_effort": "none" /* optional: present only when TOWN_AI_REASONING_EFFORT is set */
}

// Observation JSON (user message content; 2.5 enriched fields shown)
{
  "tick": 120, "day": 1, "time": "08:12", "phase": "day", "weather": "clear", "weekday": 0,
  "season": "spring", "year": 1, "dayOfSeason": 1,
  "temperature": 18, "temperatureBand": "mild",
  "hazard": null /* or { "kind": "heatwave", "severity": 2, "startDay": 9, "endDay": 11 } */,
  "hazardDaysRemaining": null /* = max(0, endDay - day + 1) when active */,
  "resident": {
    "id": "r01", "name": "林晓梅", "role": "farmer", "ageGroup": "adult",
    "activity": "commuting", "goal": "work", "placeId": "farm-field", "indoor": false,
    "homeId": "home-01", "workplaceId": "farm-field",
    "sex": "female", "lifeStage": "adult", "ageDays": 14,
    "spouseId": null, "spouseName": null, "childrenCount": 0,
    "parentIds": [], "pregnant": false, "pregnancyDueDay": null,
    "widowed": false, "courtshipPartnerId": null,
    "directive": null /* or { action, target, untilTick, remainingTicks } */,
    "plan": null /* or { goal, index, totalSteps, remainingSteps,
                    currentStep: { action, target, reason, untilTick, remainingTicks } } */,
    "needs": { "hunger": 74, "thirst": 71, "energy": 88, "social": 62, "hygiene": 80 },
    "health": 100, "immunity": 48, "ill": false, "illnessKind": null,
    "illnessSeverity": 0, "illnessTreated": false, "symptomatic": false
  },
  "preferences": {
    "favoriteSocialPlace": "tavern", "favoriteLeisurePlace": "pond",
    "favoriteMealVenue": "home", "favoriteWeather": "clear", "trait": "socialite",
    "friends": ["r07", "r14"], "emotionalSensitivity": 1.02
  },
  "emotions": { "fear": 8, "joy": 67, "anger": 18, "sadness": 9, "disgust": 12, "dominant": "joy" },
  "temperament": {
    "fearfulness": 0.52, "sociability": 0.61, "diligence": 0.48,
    "curiosity": 0.57, "metabolism": 0.5
  },
  "position": { "x": 49, "y": 34 },
  "nearbyResidents": [{ "id": "r07", "name": "周子涵", "activity": "commuting" }],
  "validPlaces": ["bakery", "barn", "carpentry", "...all 51 place ids..."],
  "memories": {
    "count": 12,
    "top": [{ "day": 1, "kind": "meal", "importance": 15, "valence": 10,
              "placeId": "home-01", "summary": "d1 meal @home-01 (imp 15, +10)" }],
    "recent": [ /* up to 3 newest memories, same row shape */ ],
    "important": [ /* up to 3 highest-importance memories, same row shape */ ]
  },
  "relationships": {
    "edges": 9, "friends": ["r07"], "closeFriends": [], "rivals": [],
    "top": [{ "id": "r07", "kind": "friend", "familiarity": 55, "trust": 44,
              "affection": 58, "conflict": 0 }],
    "visitorBonds": [ /* up to 3 by lastTick desc, visitorKey asc:
      { visitorKey, familiarity, trust, affection, gifts, talkCount, lastDay } */ ]
  },
  "skills": {
    "top": [{ "id": "farming", "level": 31 }],
    "roleSkill": { "id": "farming", "level": 31 },
    "social": 14, "learning": 9
  },
  "economy": {
    "wallet": 25, "householdFood": 12, "workplaceStock": 0,
    "prices": { "bread": 2, "meal": 3, "ale": 3, "vegetables": 2, "eggs": 2, "milk": 2 }
  },
  "home": {
    "homeId": "home-01", "tier": 1, "capacity": 4, "comfort": 72,
    "cleanliness": 86, "condition": 92,
    "furniture": { "beds": 2, "tables": 1, "decor": 0 },
    "householdSize": 3, "overcrowded": false
  },
  "interiors": {
    "current": { "buildingId": "tavern", "type": "tavern", "access": "public",
                 "cleanliness": 88, "comfort": 79, "occupants": 2 } /* or null */,
    "services": {
      "tavernSeatsFree": 12, "clinicBedsFree": 3,
      "schoolDesksFree": 20, "shopCountersFree": 3
    },
    "venues": [ /* all 9 public interiors sorted by id:
      { "id": "bakery", "type": "bakery", "open": true, "capacity": 10,
        "occupants": 1, "free": 9 }, ... */ ],
    "clinicOpen": true,
    "clinicStaffed": true
  },
  "security": {
    "level": 70, "activeIncident": null /* or incident kind */,
    "incident": null /* or { kind, placeId, severity, day, status } */,
    "guards": { "count": 4, "onDuty": 2, "preventChance": 0.42 }
  }
}
```

`nearbyResidents` = up to 5 other residents within 6 tiles sorted by distance
then id. Top-level fields (`season`, `year`, `dayOfSeason`, `temperature`,
`temperatureBand`, `hazard {kind, severity, startDay, endDay} | null`) derive
from `TownHazards` (fallbacks spring/year 1/day 1, 16 °C mild, no hazard);
`hazardDaysRemaining` = `max(0, endDay - day + 1)` for an active hazard, else
`null`. Resident health fields (`health`, `immunity`, `ill`, `illnessKind`,
`illnessSeverity`, `illnessTreated`, `symptomatic`) derive from
`ResidentHealth` (fallbacks 100/45/false/null/0/false/false). `resident`
lifecycle fields (`sex`, `lifeStage`, `ageDays`, `spouseId`/`spouseName`,
`childrenCount`, `parentIds`, `pregnant`, `pregnancyDueDay` =
`floor(dueTick/TOWN_TICKS_PER_DAY)+1`, `widowed`, `courtshipPartnerId`) are additive summaries
derived from `ResidentLifecycle`/`ResidentFamily` (fallback values when
absent). `resident.directive` = `{action, target, untilTick, remainingTicks}`
from active `ResidentDirective` (else null); `resident.plan` = `{goal, index,
totalSteps, remainingSteps, currentStep: {action, target, reason, untilTick,
remainingTicks}}` from active `ResidentAIPlan` (else null). `preferences`
mirrors `ResidentPreferences`; `emotions` carries the five axes plus `dominant`
(`dominantEmotion`); `temperament` is the expressed 0..1 `ResidentGenome`
phenotype summary (fearfulness/sociability/diligence/curiosity/metabolism).

`memories` has `count`, top 5 recall memories (`top`), up to 3 newest
(`recent`) and up to 3 highest-importance (`important`); each row is `{day,
kind, importance, valence, placeId?, residentIds?, summary}` with derived
`summary` ≤120 chars. `relationships` has edge count, dynamic
friends/closeFriends/rivals (up to 5 each), top 5 edges by score with
classification, and `visitorBonds` (up to 3 `ResidentVisitorBonds` edges sorted
`lastTick` desc then `visitorKey` asc: `{visitorKey, familiarity, trust,
affection, gifts, talkCount, lastDay}`; empty when no bonds). `skills` has top
4 skills, role primary skill (`roleSkill` or null), `social` and `learning`
levels. `economy` adds the resident's `wallet`, total `householdFood` units in
the shared pantry, total items in the current `workplaceStock` (0 if none) and
six reference prices (`bread`, `meal`, `ale`, `vegetables`, `eggs`, `milk`;
safe defaults if the world economy is absent). `home` summarizes the resident's
home interior (`tier` 1..3, `capacity`, `comfort`, `cleanliness`, `condition`,
furniture counts, `householdSize`, `overcrowded`). `interiors.current` is the
current indoor interior (`null` when not indoors at one) with its derived
`occupants`; `interiors.services` reports free tavern seats / clinic beds /
school desks / shop counters (`0` if absent); `interiors.venues` lists the 9
public interiors sorted by id with `{id, type, open, capacity, occupants,
free}` (`open` from current minute/weekday opening hours, `free = max(0,
capacity - occupants)`); `interiors.clinicOpen` and `clinicStaffed` (living
doctor exists). `security` has `level` and `activeIncident` (kind|null) from
`TownSecurity` (fallback level 70/null), plus `incident` `{kind, placeId,
severity, day, status}|null` for the active incident and `guards` `{count,
onDuty, preventChance}` from `guardCoveragePreview`. Missing components use
safe defaults (tier 1, comfort 50, cleanliness/condition 80, zero
furniture/service capacities, no bonds/plans/incidents). Caps keep the JSON
compact and bounded: baseline 50-resident observation measures ~4.1 KB (empty
memories/plan); tests enforce `JSON.stringify(observation).length <=
MAX_AI_OBSERVATION_CHARS` (`12000`).

`TOWN_AI_SYSTEM_PROMPT` asks for one strict JSON object and nothing else,
listing all 9 allowed actions, default targets, reason length (<140) and
requiring targets from `validPlaces` (includes completed dynamic constructed homes `home-N+`; active construction sites are invalid; or a resident id/name for `socialize`),
plus the optional `goal`/`plan` contract (1..4 steps, first applied
immediately, optional `until` 1..600 ticks). It instructs the model to use life
stage (child/teen/adult/elder), family (spouseId, childrenCount, parentIds,
pregnant, widowed, courtshipPartnerId; children/teens attend school, adults
work/court/marry/raise families, elders retire, pregnant residents stay near
home/comfort, widowed residents may grieve or value close friends),
preferences (favorite places, meal venue, weather, trait, friends), heritable
temperament (fearfulness/sociability/diligence/curiosity/metabolism), current
emotions (fearful → seek safety/home; angry → avoid crowds/conflict; sad →
seek close friends or favorite comfort; joyful → socialize/leisure; disgusted →
wash/leave dirty or crowded spots), memories (`top`/`recent`/`important`:
prefer places/people with positive memories), dynamic relationships (trusted
friends, avoid rivals, `visitorBonds` friendly visitors worth greeting),
skills (skilled workers happier at work, teach/learn faster), economy (work
shifts to earn wages, buy groceries/meals when affordable, choose affordable
food venues; a town safety net prevents starvation), housing/interiors
(comfortable/upgraded homes restore energy/hygiene and lift mood; tavern meals
need a free seat and bakery meals a free counter else choose home; clinic beds
aid recovery and treatment needs an open staffed clinic; check
`interiors.venues` before choosing them; avoid dirty/crowded interiors),
season/hazards (`season, dayOfSeason, temperatureBand, temperature, hazard,
hazardDaysRemaining`: seek indoor shelter and avoid prolonged outdoor exposure),
health (when symptomatic rest at home or visit the clinic when staffed; avoid
work/outdoor exertion while severely ill), security (`level, activeIncident,
incident, guards`: avoid incident place, stay near home/guard coverage, stay
indoors/populated when security is low), and `resident.directive`/`plan`
continuity (stay consistent with the plan unless needs/safety/health require
changing it), while still respecting needs, schedule, health and bad weather.

Visitor interaction (2.3) `social`/`help` memories appear in memories rows
(visitor key in `summary`) and 2.5 adds `relationships.visitorBonds` (top 3)
plus prompt guidance. Visitor `say` chat is not included in AI observations or
processed by AI residents.

### Response contract, validation & fallback

Backward-compatible single-action response (the assistant content from
`choices[0].message.content` string or text parts; legacy `choices[0].text`):

```json
{ "action": "go_to", "target": "plaza", "reason": "enjoy the plaza" }
```

Optional multi-step plan (still one JSON object; markdown fences stripped,
prose around a single `{...}` tolerated):

```json
{
  "action": "go_to",
  "target": "clinic",
  "reason": "get care",
  "goal": "recover",
  "plan": [
    { "action": "go_to", "target": "clinic", "reason": "go", "until": 4 },
    { "action": "wait", "target": null, "reason": "rest" },
    { "action": "eat", "target": null, "reason": "lunch", "until": 2 }
  ]
}
```

Rules (`parseAiDecision` / `validatePlanDecision`, exact errors in
[docs/town-llm.md](town-llm.md) §5):

- Must be a plain JSON object; non-JSON/unparseable, empty, non-object or
  missing action are `invalid`.
- `action`: required string (trimmed/lowercased), one of `go_to`, `eat`,
  `drink`, `sleep`, `work`, `socialize`, `wander`, `wait`, `shelter`.
- `target`: optional string/null; trimmed; ≤64 chars, no control characters;
  empty/null → `null`. `go_to` requires a non-null target.
- `reason`: optional string/null; control chars replaced by spaces, trimmed,
  truncated to 160 chars; non-string invalid.
- `goal`: optional string/null; control chars → spaces, trimmed, ≤120 chars;
  non-string → `invalid_goal`.
- `plan`: optional array; if present must have 1..4 steps
  (`invalid_plan`/`plan_too_long`). Each step is a plain object with a required
  valid action, optional `target`/`reason` (same rules, `go_to` target
  required) and optional `until` integer ticks `1..600` (`invalid_plan_until`);
  malformed steps → `invalid_plan`.
- If both top-level `action` and `plan` are present, top-level action must
  equal the first step action (`plan_mismatch`); if top-level action is omitted
  with a plan, the first step supplies `action/target/reason` for the returned
  decision (plan without top-level action is accepted; top-level target/reason
  are ignored when a plan is present).
- `validateDecisionTarget(world, decision)`: target must be a known place id
  (`TOWN_PLACE_IDS`); for `socialize` a resident id or full name
  (case-insensitive) is also accepted. Unknown target → invalid
  (`unknown_target`; single action invalid).
- `validatePlanDecision(world, decision, maxPlanSteps)` enforces configured
  `maxPlanSteps` and validates every step target with `validateDecisionTarget`;
  any invalid target at acceptance makes the whole response `invalid`
  (`invalid_plan_target`), and no plan/directive is applied (`apply_failed` if
  applying fails).
- Non-JSON/unparseable decision text, unknown action, invalid target, missing
  assistant content and unparseable response-envelope JSON count as `invalid`.
  Network/transport errors, timeouts (request race with `TOWN_AI_TIMEOUT_MS`
  and `AbortController`), non-2xx HTTP status and responses > 64 KiB count as
  `errors`. `requests`/`totalRequests` increment when a request is launched.
- On a valid single decision, `applyAiDecision(world, eid, decision, { tick:
  world.tick, ttlTicks })` validates the target, removes any active
  `ResidentAIPlan`, writes `ResidentDirective { action, target, reason,
  issuedTick, untilTick }`, sets `ResidentState.brain = "ai"` immediately and
  clears transient busy state so the next tick follows the directive.
  Accepting a single decision or plan increments `ok`; accepting a plan also
  increments `planSteps` for its initial step.
- **Fallback**: the behavior tree always continues if there is no active
  directive. A failed/invalid request increments `fallbacks` only when the
  resident has no unexpired active directive at completion time. Expired
  directives are removed on the next tick and the resident resumes its BT with
  `brain: "bt"`. Requests run asynchronously off the tick; results are applied
  between steps using the current world tick. No unhandled rejections (timeout
  and abort races attach catches).

### Multi-step plan execution (`ResidentAIPlan`, 2.5)

- Accepted plans write `ResidentAIPlan { goal, steps:[{action, target, reason,
  untilTicks}], index, issuedTick, stepStartedTick, stepUntilTick,
  updatedTick }` and immediately write the first step as `ResidentDirective`
  via `applyAiPlan` (same validation/target rules, busy-state clear, brain
  `ai`). `untilTicks = step.until ?? config.planStepTicks` is captured per
  step at acceptance; later config changes do not rewrite stored plans. `goal`
  defaults to the first step reason or `plan:<action>`.
- `createAiPlanSystem` runs before `residentSystem` each tick:
  - advances to the next valid step when `tick >= stepUntilTick`, the directive
    is missing/expired/mismatched, or the current step target is invalid;
  - skips subsequent steps whose target became invalid (e.g. a `socialize`
    resident target died/disappeared); if none remain, removes
    `ResidentAIPlan` + directive, clears busy state and sets brain `bt`;
  - applies each new step as a fresh `ResidentDirective` with `issuedTick =
    tick`, `untilTick = tick + step.untilTicks`;
  - increments `TownAIStats.planSteps` on every applied step (including the
    initial step) and `planCompletions` when a plan ends/skips out.
- Steps are duration-driven in simulation ticks; action completion itself does
  not shorten a step (no early-completion detection). Every step is validated
  by the same action/target rules; there are no shortcuts around validation.
- While a resident has an active `ResidentAIPlan`, `poll()` does not launch a
  model request for that resident (counted in `skipped`), so a plan runs to
  completion and the next poll asks the model for a new decision/plan. Lower
  `TOWN_AI_PLAN_STEP_TICKS`/`until` for faster plans.
- A new AI decision (single action or new plan) replaces an existing plan
  cleanly (`applyAiDecision` removes `ResidentAIPlan`; `applyAiPlan` overwrites
  it). `pause()`, `unassign`/assignment removal, `stop()` and `reload`
  disabling AI clear active plans (and directives for removed/unassigned
  residents; pause clears plan directives too; reload disabling clears all
  plans + directives) so residents safely return to BT.
- Persistence: `ResidentAIPlan` is `replicated: true, persist: false`
  (transient). Snapshots keep `ResidentDirective` but drop the plan; after
  restore the restored directive runs to its stored expiry and the resident
  returns to BT; the next service poll asks for a fresh decision/plan. This is
  covered by `tests/town/ai-deep.test.ts`.

### Cost, budgets, circuit breaker & stats controls

- **Token usage**: OpenAI-compatible `usage` is parsed tolerantly by
  `extractUsage`: `prompt_tokens`, `completion_tokens`, `total_tokens`
  (missing fields count 0; missing `total_tokens` falls back to
  prompt+completion; invalid/negative values ignored). Tokens accumulate for
  valid and invalid model-content responses whose envelope parsed (stale/
  aborted results are ignored entirely). No hardcoded price/cost estimate is
  computed; token counts are the cost signal.
- **Daily budgets**: caps use injected clock `now()` mapped to UTC date
  `YYYY-MM-DD`; counters reset at date change. Caps `0 = unlimited`. Requests
  increment global and per-resident counters at launch (aborted requests still
  count as launched). Polls consult caps before launch and count blocked
  candidates in `skipped`; no model call is made.
- **Sleep skipping**: `skipSleeping` (default `false`) skips residents whose
  current activity is `sleeping` (`skipped` increments). `paused` polls,
  active-plan residents, circuit-open skips, budget caps and sleeping skips all
  increment `skipped` without making requests.
- **Circuit breaker**: counts consecutive **error** outcomes (non-2xx HTTP
  including 429, network errors, timeouts, oversized responses). Invalid model
  content/unknown targets count as `invalid`, reset consecutive failures and
  close a half-open breaker (provider was reachable), falling back to BT
  without tripping the breaker; `rateLimited` increments on HTTP 429. When
  `consecutiveFailures >= maxConsecutiveFailures` (threshold > 0), circuit
  opens until `now + min(circuitMaxCooldownMs, circuitCooldownMs *
  2^(openCount-1))`; while open polls skip all assigned residents. After
  cooldown, state becomes `half_open`; `poll()` launches at most one probe
  (concurrency 1, only when nothing is in flight). Success (ok or invalid)
  closes/resets the circuit; an error re-opens with next doubled backoff
  capped at `circuitMaxCooldownMs`. `resume()` (programmatic or admin command)
  and changing any circuit config field reset the breaker manually; `pause()`
  stops the timer, `resume()` reschedules it. State is transient per service
  process (not persisted across restart). Existing directives keep stored
  `untilTick`; changing `intervalMs` changes `directiveTtlTicks` for new
  single-action directives unless an explicit constructor override is used.
- **Stats**: `TownAIStats` (world component, replicated, transient)
  and `TownAIService.getStats()` expose `enabled, paused, model, assigned,
  requests, totalRequests (alias), ok, invalid, errors, fallbacks, skipped,
  rateLimited, planSteps, planCompletions, promptTokens, completionTokens,
  totalTokens, avgLatencyMs, circuitState, consecutiveFailures`; service stats
  also include `totalLatencyMs` and `completed`. Stats are secret-free and
  `main.ts` logs use `describeTownAIConfig`.

Directive action semantics (`brains.ts → runAiDirective`, while active and not
in a short busy action):

| Action | Behavior |
|---|---|
| `go_to` | Travel to target place (exits indoors/travels normally); on arrival `leisure`/`ai`/target (indoor if building) |
| `eat` | Target or nearest food place, then `mealPlaceWithCapacity`: a full tavern (seats) or bakery (counters) falls back to home; travel, on arrival `eating`/`ai`, `consumeMeal` (pantry/tavern/bakery purchase or relief; paid meal +2 joy), +45 hunger (+22 thirst), 12-tick busy, once per directive (`aiAppliedKey`), counts as meal/event |
| `drink` | Travel to target or nearest of home/well/tavern; on arrival `drinking`/`ai`, +45 thirst, 6-tick busy, once per directive (AI `drink` is free; tavern `consumeDrink` ale purchase applies to urgent BT drinks) |
| `sleep` | Travel to target or home; on arrival `sleeping`/`ai` (energy restores via needs) |
| `work` | Travel to target or workplace (fallback plaza); on arrival `working`/`ai` |
| `socialize` | Target resident id/name → follow to within 2 tiles and `socializing`/`ai`; target place → socialize there; null/unknown resident → default social place |
| `wander` | Travel to target place or deterministic leisure place (hourly hash); `leisure`/`ai` |
| `wait` | Stop path; stay put with `leisure`/`ai`, preserving current `placeId`/`indoor` (works indoors) |
| `shelter` | Travel to target or the bad-weather venue (tavern/library nearest; library for students, home for children); on arrival `sheltering`/`ai` indoor |

While a directive is active, `ResidentState.brain` stays `"ai"`, `goal` is
`"ai"`, and the sticky BT branches do not run. Short busy timers (eat/drink)
still pause actions; after they finish the directive continues until expiry.

### Security & logging

- API key/base URL stay server-side: `apiKey` is only placed in the
  `Authorization: Bearer ...` request header; `set` rejects `baseUrl`/`apiKey`/
  `enabled` as server-side keys; `status`/`getStats`/`describeTownAIConfig`
  never return keys or URLs (configured booleans only); `reload` reads them
  only from server-side env/env file and logs only sanitized config. Error
  strings are truncated to 160 chars, `Bearer ...` patterns and any literal key
  occurrences are replaced with `[redacted]`. Raw prompts, observations and
  model responses are never logged (debug logs only outcome category/action,
  resident id, latency).
- Admin-only control uses kernel RBAC `admin` role through `SessionInfo.roles`;
  open joins default to `player` and cannot control AI; `observer` is
  kernel-forbidden before the handler (kernel audit `connection.forbidden`).
  Runtime control log entries (scope `town-ai`, message `town AI runtime
  control`) record actor/action/outcome and sanitized details; forbidden admin
  attempts are logged too. Kernel audit records auth success/failure and
  observer blocks.
- Service logs: start (sanitized config, assigned count, TTL), unknown-resident
  warnings, zero-match warning, poll failure warnings, per-request debug logs,
  runtime config update/assign/pause/resume/reload lines (all sanitized).
- `main.ts` wires `TownAIService` only for town worlds: in single-world mode
  when `GAME=town` and `TOWN_AI_BASE_URL` is set, and in multi-world mode one
  service per `town` world sharing the parsed config (logger scope `town-ai`).
  It logs the sanitized config summary, and stops/disposes all services before
  closing hosts on shutdown or startup/ops failures. If the base URL is unset
  it logs that town AI is disabled (BT only) and starts no service/timer. If
  configured but no resident matches, the service still starts (ready for
  runtime `assign`) and warns with zero requests until assigned.
- No game-protocol path can supply a new base URL/API key or enable AI from
  disabled: `set` rejects those keys and `reload` only reads server-side
  env/env file. `applyAiDecision`/`applyAiPlan`/`TownAIService` and helpers are
  exported for tests, the lab and operator tooling.

### Live verification & smoke helper (2.5)

`scripts/town-ai-smoke.ts` (`pnpm ai:smoke`) is an optional live client using
an admin account token from `TOWN_AI_SMOKE_TOKEN`; it connects over WebSocket,
sends `ai` commands (`status`/`set`/`assign`/`pause`/`resume`/`unassign`), and
prints a JSON summary with stats, sample directives/plans and budget/circuit
status. It never prints tokens, API keys or provider URLs.

```bash
# create/obtain an admin account token via OpsServer /admin/accounts, then:
TOWN_AI_SMOKE_TOKEN=... pnpm exec tsx scripts/town-ai-smoke.ts \
  --url ws://127.0.0.1:3300 --assign r01,r02 --seconds 12 \
  --interval-ms 1500 --max-output-tokens 300 --pause-seconds 2 \
  [--bad-model-probe] [--bad-model invalid-model-smoke-probe]
# package alias: TOWN_AI_SMOKE_TOKEN=... pnpm ai:smoke --url ... --assign ...
```

Live verification against the real `.env` provider (`deepseek-v4.1-flash`,
`reasoningEffort: "none"`, real API key/base URL; temporary server on
`127.0.0.1:3311`/ops `3312`, temp data/accounts, `TOWN_AI_RESIDENTS=none`,
`TOWN_RESIDENT_COUNT=20`, wildlife 10, domestic 10, `OFFLINE_CATCHUP=0`,
`SAVE_INTERVAL_TICKS=0`, runtime `set` `intervalMs:1500, maxConcurrency:2,
maxOutputTokens:300`; `.env` untouched/unprinted, temporary admin account,
token only via env):

- Run 1 (`r01,r02` assigned 20 s): pause froze requests at 24 then resume
  reached 27; final `requests=27, ok=24, invalid=0, errors=0, fallbacks=0,
  skipped=1, rateLimited=0, planSteps=1, planCompletions=0, promptTokens=57,588,
  completionTokens=777, totalTokens=58,365, avgLatencyMs=1,266`; `unassign all`
  left `assigned=0`, timer unscheduled.
- Run 2 (`r03,r04` assigned 28 s): cumulative `requests=37, ok=30, invalid=2,
  errors=0, fallbacks=1, skipped=24, planSteps=13, planCompletions=3,
  promptTokens=78,592, completionTokens=1,559, totalTokens=80,151,
  avgLatencyMs=1,376` (run delta +10 requests/+6 ok/+2 invalid/+1 fallback/
  +12 planSteps/+3 completions). Real multi-step plan samples captured:
  `r03` goal `"Start shopkeeping shift"`, index 0/3, step `go_to shop`
  (`untilTicks:30`); `r04` goal `"Start baking shift at the bakery"`, index
  1/3, step `work bakery` (`untilTicks:240`). Invalid responses fell back to
  BT/directives (`fallbacks=1`).
- Invalid-model/circuit probe (`r05,r06`): `set` model to
  `invalid-model-smoke-probe` with `maxConsecutiveFailures=2,
  circuitCooldownMs=5000` produced provider errors `+2` per probe and opened
  the circuit (`state=open`, `openCount=1`, `openUntilMs` set,
  `consecutiveFailures=2`) with fallbacks; switching back via `set` to
  `deepseek-v4.1-flash` + `reasoningEffort=none` and `resume` reset the circuit
  (`state=closed`, `consecutiveFailures=0`, `openUntilMs=null`) and subsequent
  real calls succeeded (`ok` +1). Final cumulative: `requests=50,
  totalRequests=50, ok=34, invalid=2, errors=4, fallbacks=3, skipped=29,
  rateLimited=0, planSteps=15, planCompletions=3, promptTokens=90,060,
  completionTokens=1,773, totalTokens=91,833, avgLatencyMs=1,319,
  completed=40, circuitState=closed`.
- Secret scan over server log, four smoke summaries and stderr: **0 matches**
  for the real API key, base URL, admin token or smoke account token; no
  literal `Bearer` header in logs; 0 error log lines, 1 expected warning
  (`residents=none` startup); audit lines `town AI runtime control` present
  with actor/action/outcome and no secrets. Server stopped (SIGTERM), temp
  data/accounts/log/token files removed, ports freed.
- 5-day default lab check (`TOWN_AI_RESIDENTS=none`, 50 residents/100
  wildlife/60 domestic): elapsed ~24.6 s, ~2.05 ms/tick, snapshot ~425 KB
  (transient `TownAIStats`/`ResidentAIPlan` are `persist:false`, so snapshot
  and determinism are unaffected; plan system scans zero entities when no
  plans exist).

`tests/town/ai-deep.test.ts` (15 tests, deterministic mock fetch/clock/timers,
fast) covers new env parsing/defaults/ranges (including `TOWN_AI_SKIP_SLEEPING`
1/true/0/false validation), `normalizeTownAIConfig`,
`applyTownAIConfigPatch` atomic/secret rejection, admin `ai` command through
`WorldServer` with admin/player/observer/open-join guest roles, scoped `ai`
events, kernel observer `forbidden`, atomic invalid updates, timer replacement,
pause/resume, in-flight abort/late-result ignore on unassign, registry/dispose,
`reloadFromEnv`/command reload from temp env file, enriched observation
schema/caps/sorting/determinism/bounds/prompt, plan parsing/validation/
execution/skips/replacement/pause/unassign cleanup/snapshot drop, token
accumulation/stats, UTC daily budgets/reset, circuit breaker 429/5xx/backoff/
half-open/recovery/manual resume, `skipSleeping` default/enabled, stale in-flight
invalidation/model switch, and secret-free `getStatus`. Existing
`tests/town/ai.test.ts` passes unchanged (legacy config shape, `max_tokens:
120`, headers/secret checks, concurrency, stop/abort, HTTP mock,
timeout/fallback).

## Persistence, determinism & offline evolution

- Persisted components: everything marked `persist:true` in the component
  table — including `ResidentGenome`, `ResidentLifecycle`, `ResidentFamily`,
  `ResidentMemory`, `ResidentRelationships`, `ResidentSkills`,
  `ResidentEconomy`, `ResidentHealth`, `TownEconomy`, `TownCrops`,
  `TownInteriors`, `TownHazards`, `TownHealth`, `TownSecurity`,
  `VisitorIndoor`, `VisitorProfile`, `VisitorQuests`, lazy-created
  `ResidentVisitorBonds`, `AnimalGenome`, `AnimalLifecycle`, `TownDemography`,
  `TownForage`, `ResidentPreferences`, `AnimalPreferences`, `Emotions` and the
  extended `TownStats`; transient `ResidentMotion` (incl. `skillAcc`,
  `economyWorkAcc`), `AnimalMotion`, `VisitorIntent`,
  `VisitorInteractionRuntime`, `TownRuntime` (incl. `pendingHousingEvent`),
  `TownAIStats` and `ResidentAIPlan` are omitted from snapshots. 2.5 adds no
  persisted components/content (runtime AI config/budgets/circuit live in the
  service process only).
- On restore (`WorldServer` constructs world from snapshot, `onCreate` is not
  called): residents/animals/visitors/world components come back exactly,
  including genomes, human lifecycles (pregnancy with deep-cloned
  `fatherGenome`, `dueTick`, `litterSize`, father id/name/entity id), family
  links (`spouseId`, `marriageTick`, `widowed`, courtship, `parentIds`,
  `childrenIds`, `homeId`), `TownDemography` (`nextResidentNumber`,
  `lastLifecycleDay`), memory/relationship/skill components, economy/crops
  state (`TownEconomy` accounts/stocks/pantries/prices/external balance,
  `TownCrops` plots, `ResidentEconomy` wallets/earnings/spending and the 15
  economy `TownStats` counters), interiors/housing state (`TownInteriors` all
  33 interior states, `VisitorIndoor` on indoor visitors and the 5 interiors/
  housing `TownStats` counters), visitor interaction state (`VisitorProfile`
  wallet/inventory/standing/totals, `VisitorQuests` offers/active/progress,
  lazy `ResidentVisitorBonds`, and the 7 visitor `TownStats` counters; the
  initial visitor wallet is not re-funded on restore/reconnect), 2.4
  hazards/health/security state (`TownHazards` active window/temperature,
  `TownHealth`/`ResidentHealth` illness timelines, `TownSecurity` active/last
  incident and the 10 2.4 `TownStats` counters; a live hazard window and
  mid-illness restore/continue deterministically), animal
  lifecycles/pregnancies with
  `sireLoci`/`sireGeneration`/`litterSize`/`dueTick`, and forage pools with
  `lastRegrowthDay`; motions/runtime and fractional emotion/need/skill
  accumulators are recreated lazily on the next tick (`VisitorInteractionRuntime`
  cooldowns reset on restore; missing economy/crops/
  interior components on manually built worlds are lazily ensured without
  minting money; missing society components are lazily created by
  `societySystem`; legacy visitors get `VisitorProfile`/`VisitorQuests` lazily
  on join/action); AI stats reset to defaults (`enabled:false`, `paused:false`,
  `model:""`, counters 0, `circuitState:"closed"`, `consecutiveFailures:0`);
  a persisted active `ResidentDirective` (with absolute `untilTick`) survives
  and resumes, and expires when tick reaches `untilTick`. Transient
  `ResidentAIPlan` is dropped on restore: the restored directive runs to its
  stored expiry, then the resident returns to BT (`brain: "bt"`), and the next
  service poll asks the model for a fresh decision/plan. `VisitorIntent` resets
  (restored visitors stand still until a new `move`), while `VisitorIndoor`
  persists (a visitor inside remains inside and `exit` works after
  restore/reconnect). A
  mid-pregnancy snapshot restores and gives birth normally at `dueTick` without
  needing the living father: animal mid-pregnancy in
  `tests/town/evolution.test.ts`, human
  mid-pregnancy/father-death/mid-marriage/mid-childhood in
  `tests/town/human-lifecycle.test.ts`, memory/relationship/skill mid-state in
  `tests/town/memory-relationships.test.ts`, mid-day economy/crops/production
  state with deterministic continuation in `tests/town/economy.test.ts`,
  mid-indoor visitor + home interior state with deterministic continuation in
  `tests/town/interiors-housing.test.ts`, mid-quest/trade/interior +
  reconnect deterministic continuation in `tests/town/interaction.test.ts`,
  and mid-hazard/illness/incident state in
  `tests/town/hazards-health-security.test.ts`.
- Determinism: no `Math.random`, `Date.now` or wall-clock time in the game
  simulation; all randomness is deterministic hashing of tick/seed/ids.
  Two fresh runs with identical config/tick count produce identical snapshot
  entities (`tests/town/lifecycle.test.ts`);
  `tests/town/evolution.test.ts` verifies deterministic founder genomes,
  inheritance/mutation, forage and evolution metrics; identical fresh runs
  produce byte-identical evolution snapshots. Human lifecycle 60-day fast-forward
  runs are byte-identical across fresh runs
  (`tests/town/human-lifecycle.test.ts`), 1-day memory/relationship/skill
  state/stats are identical across fresh runs
  (`tests/town/memory-relationships.test.ts`), economy/crops state is
  byte-identical across fresh runs (`tests/town/economy.test.ts`), fresh
  runs are identical across daily housing progression
  (`tests/town/interiors-housing.test.ts`), fresh scripted interaction
  runs are deterministic for snapshots/dialogue/offers with deterministic
  mid-quest/trade/interior restore (`tests/town/interaction.test.ts`), and
  forced hazard/illness/incident fresh runs are byte-identical
  (`tests/town/hazards-health-security.test.ts`). After
  snapshot restore, paths and
  fractional need/emotion/skill accumulators are reset, so continuation is
  behaviorally close to (not byte-identical with) an uninterrupted run:
  clock/weather/counts exact, goal/place agreement high (test asserts ≥ 8/12
  with 12 residents), needs/society/economy/interiors/interaction evolve
  normally.
- Offline (`advanceOffline` → `advanceTownOffline(world, context, seed)`, used
  by `WorldHost` `OFFLINE_CATCHUP=1` default): closed-form, no events, no
  per-tick replay. Sets `TownClock` and `TownWeather` to `toTick`, drops
  `TownRuntime`, removes expired `ResidentDirective`s (brain back to `bt`),
  removes transient motion components (incl. `skillAcc`, `economyWorkAcc`),
  and pauses biological
  processes: resident needs/emotions/positions and human `ageTicks`, animal
  aging/satiety/positions remain frozen; `TownForage` biomass is unchanged and
  `lastRegrowthDay` is moved to the new day (no regrowth backlog). Human/animal
  pregnancy and cooldown remaining ticks are shifted to `toTick` (human
  pregnancy `dueTick`/`conceivedTick`, `reproductionCooldownUntilTick`, courtship
  `courtshipStartTick`; `marriageTick` unchanged; so near-term pregnancies do
  not explode on resume and reproductive timing is preserved).
  `TownDemography.lastLifecycleDay` is aligned forward to the resume clock
  (`clock.day` if resumed at/after 06:00, else `clock.day - 1`) so the next daily
  lifecycle runs at the next 06:00 boundary with no backlog aging/births/deaths
  burst. No hunts, births, deaths, starvations or online meals occur offline;
  `TownStats` is unchanged. For full simulated days elapsed
  (`floor((toTick - fromTick)/TOWN_TICKS_PER_DAY)`), capped at `OFFLINE_MAX_AGED_DAYS = 120`:
  memory ages by closed-form decay/forgetting/capacity trim plus one compact
  `milestone` reflection per resident per advance; relationships loop the daily
  decay/prune rules; skills take one simplified practice step per simulated day
  for workers/students (learning/role primary skill, level cap 100).
  `advanceTownEconomyOffline` also runs for at most `OFFLINE_ECONOMY_MAX_DAYS =
  3` whole elapsed days: crops grow with deterministic weather and are
  partially harvested/planted (simplified farm labor 0.5 when farmers exist,
  else fallback), workplaces run simplified production at
  `OFFLINE_PRODUCTION_LABOR_FACTOR = 0.4 * workerCount` labor (same
  recipes/input/cash rules, no wages), and households consume up to one pantry
  unit per resident per day (no relief); wages, taxes, prices, trade, events
  and `TownStats` are frozen, `TownEconomy.lastSettledDay` and
  `TownCrops.lastGrowthDay` move to the resume day so no backlog settlement
  burst occurs, and only internal production/harvest transfers move money
  (conserved). `advanceTownInteriorsOffline` runs after the offline economy for
  at most `OFFLINE_HOUSING_MAX_DAYS = 7` whole elapsed days: per day homes decay
  cleanliness −(1+storm?1:0)/condition −1 (floor 20), occupied homes below 75
  cleanliness self-clean +12, public/staff decay −1/−1 with staffed below 80
  cleanliness +8, comfort recomputed; at most one overcrowded home
  (`occupancy > tier capacity`) upgrades one tier when treasury ≥
  `upgradeCoins + upgradeTimber*marketPrice(economy,"timber")` and market timber
  suffices (conserved treasury → carpentry labor `upgradeCoins` + market
  material cash + market timber decrement); resident wallets, memory, events
  and `TownStats` are untouched and `TownInteriors.lastDailyDay` moves to
  `max(old, floor(toTick/TOWN_TICKS_PER_DAY)+1)`. `advanceTownInteractionOffline` then runs:
  `VisitorProfile` and `VisitorQuests` are preserved untouched (no earnings,
  quest expiry/progress or offer regeneration), while each resident's
  `ResidentVisitorBonds` familiarity/trust/affection decays by
  `days = min(floor((toTick-fromTick)/TOWN_TICKS_PER_DAY), OFFLINE_BOND_MAX_DAYS = 14)`
  floored at 0 (gifts/talkCount/lastTick unchanged; `lastDecayDay` = resume
  day; zero-edge components only update `lastDecayDay`). `VisitorIndoor`
  persists across offline (exit works on resume). 2.4 offline paths also run in
  `advanceTownOffline` after clock/weather sync: `advanceTownHazardsOffline`
  syncs season/year/temperature/band to the resume clock, expires an active
  hazard whose `endDay` passed (updating `lastHazardEndDay`) and advances
  `lastDailyDay`, but never starts a new hazard or applies crop/forage/market
  stress; `advanceTownHealthOffline` caps at `OFFLINE_HEALTH_MAX_DAYS = 3`
  whole days (existing illness clears on resume day if `endDay` passed with
  +8 health/+25 immunity, else loses `min(10, daysApplied*severity*2)` health,
  treated ceil-half, floored at 1; healthy gain `daysApplied*2` health max 100;
  no new illness, deaths, stats, events or memories);
  `advanceTownSecurityOffline` caps at `OFFLINE_SECURITY_MAX_DAYS = 3` days
  (pending incident finalizes abstractly with no loss/injury, simplified daily
  rolls update only `lastIncident`/level/cooldown/patrol bookkeeping; no stats,
  events, memories, wallet/money movement or injuries). A zero-length offline
  advance is a no-op for these paths. These offline paths emit no events and do
  not modify `TownStats` or replay population/lifecycle events; offline tests
  keep resident wallets and `TownStats` byte-identical. A capped jump of days
  is O(residents+animals+forage pools+33 baseline interiors (+ dynamic constructed homes)+bond edges), no unbounded
  loops; deterministic and safe after extreme jumps. Full online-vs-offline
  parity is not expected because biology is paused by design and social/economy/
  housing/interaction/hazard/health/security aging are simplified closed forms.
- Snapshot size for the default 128×128 world (measured; timings/sizes vary
  with state): pre-1.6 baseline ~205.6 KB fresh (160 founder animals), ~256.8 KB
  after 5 days (207 animals), ~223.9 KB after 30 days (173 animals); after
  human lifecycle (1.6): 5 days ~275.6 KB, 30 days ~240.9 KB (66 residents),
  60 days ~236.7 KB (144k ticks, 45 residents); after memory/relationships/
  skills (1.7): 397,817 B (~388 KiB) after 5 days (259 entities, 50 residents,
  207 animals) and 504,405 B (~493 KiB) after 30 days (237 entities, 66
  residents, 169 animals; ~7.6 KB per resident average including all
  pre-existing state). After the 2.1 economy: **416,784 B (~407 KiB) after 5
  days** (264 entities: 50 residents, 212 animals, world + observer) and
  **526,593 B (~514 KiB) after 30 days** (252 entities: 66 residents, 184
  animals, world + observer) — about +19 KB / +22 KB over 1.7. After 2.2
  interiors/housing: **418,938 B (~409 KiB) after 5 days** (263 entities: 50
  residents, 211 animals, world + observer) and **518,887 B (~507 KiB) after
  30 days** (242 entities: 67 residents, 173 animals, world + observer; run
  variation vs the 2.1 baseline). After 2.3 visitor interaction:
  **419,304 B (~409 KiB) after 5 days** and **519,253 B (~507 KiB) after 30
  days** (+366 B each vs 2.2; observer profile/quests only, bonds lazy-created
  so no bond growth in the passive lab; small 30-day 8-resident lab 89,815 B).
  After 2.4 hazards/health/security: **425,201 B (~415 KiB) after 5 days**
  (263 entities: 50 residents, 211 animals, world + visitor) and **525,162 B
  (~513 KiB) after 30 days** (245 entities: 65 residents, 178 animals, world +
  visitor) — +~5.9 KB each vs 2.3 (3 world singletons + per-resident
  `ResidentHealth` + 10 stats counters); 32-day 16-resident lab <350,000 B.
  2.5 adds no persisted state (`ResidentAIPlan`/expanded `TownAIStats` are
  transient `persist:false`), so 5-day/30-day snapshots remain **425,201 B /
  525,162 B** in kind (5-day 2.5 verification lab ~425 KB, ~24.6 s, ~2.05
  ms/tick on its machine).
  Growth is bounded (`TownCrops` 16 plots,
  sparse `TownEconomy` stocks/pantries/accounts/prices, `ResidentEconomy`/
  `ResidentHealth` per resident, compact `TownInteriors` for 33 baseline buildings (+ dynamic constructed homes) ~3–4
  KB, fixed-size `TownHazards`/`TownHealth`/`TownSecurity`, static rooms in
  content not snapshots; no arrays grow with time). The bounded memory/
  relationship/skill/interaction caps (24 memories, 24 edges, 8 visitor bonds
  per resident, 24 inventory units, ≤3 quests; skill levels 0..100) keep
  snapshot growth sub-linear in days; plain JSON persistence/fail-fast
  validation rules are unchanged. First full `state` frame was ~294 KB before
  1.6, ~310,026 B after 1.6, ~354,983 B with 2.1 economy/crops, 375,192 B with
  2.2 interiors/housing, 378,572 B with 2.3 interaction, 387,171 B with 2.4
  hazards/health/security components + content metadata, and measures
  **387,379 B** with 2.5 (expanded transient `TownAIStats`; +208 B;
  perf-test ceiling 395,000 B; ~7.6 KB headroom); map payload ~51.9 KB and
  content payload **61,674 B** in 2.4/2.5 before shared-behavior metadata
  (58,411 B in 2.3; 55,402 B in 2.2; ~40 KB before 2.2; pre-1.7 ~33,815 chars
  + 2.1 economy metadata).

## Performance reference

Measured on Node 22, 20 tps, single process, rich 128×128 map with evolution
(see `tests/town/perf.test.ts` for non-flaky ceilings; `--json` lab timing
excludes snapshots/sampling, the standalone bench measures a server with one
connected `viewRadius=192` client and snapshot serialization after the loop):

| Scenario | Ticks | Lab ms/tick | Connected bench ms/tick | Entities | Snapshot bytes |
|---|---|---|---|---|---|
| default 50 residents + 211 animals, 5-day lab (2.4/2.5 current persisted state: + hazards/health/security; 2.5 AI transient-only, passive observer) | 12000 | **2.347** | — | 263 | **425,201 B** (~415 KiB) |
| default 65 residents + 178 animals, 30-day lab (2.4/2.5 current persisted state: + hazards/health/security; 2.5 AI transient-only, passive observer) | 72000 | **2.72** | — | 245 | **525,162 B** (~513 KiB) |
| default 50 residents + 211 animals, 5-day lab (2.3 previous: + interaction, passive observer) | 12000 | 2.085 | — | 263 | 419,304 B (~409 KiB) |
| default 67 residents + 173 animals, 30-day lab (2.3 previous: + interaction, passive observer) | 72000 | 2.93 | — | 242 | 519,253 B (~507 KiB) |
| small 8-resident 30-day lab (2.3 interaction test) | 72000 | ~0.27 | — | 19 | **89,815 B** |
| default 50 residents + 211 animals, 5-day lab (2.2 baseline: + interiors/housing) | 12000 | 2.063 | — | 263 | 418,938 B (~409 KiB) |
| default 67 residents + 173 animals, 30-day lab (2.2 baseline: + interiors/housing) | 72000 | 2.301 | — | 242 | 518,887 B (~507 KiB) |
| default 50 residents + 212 animals, 5-day lab (2.1 baseline: + economy) | 12000 | ~1.89 (1.886) | — | 264 | 416,784 B (~407 KiB) |
| default 66 residents + 184 animals, 30-day lab (2.1 baseline: + economy) | 72000 | ~2.35 (2.349) | — | 252 | 526,593 B (~514 KiB) |
| default 50 residents + 207 animals, 5-day lab (1.7 pre-economy baseline) | 12000 | ~1.78–1.86 | — | 259 | ~397.8 KB |
| default 66 residents + 169 animals, 30-day lab (1.7 pre-economy baseline) | 72000 | ~2.28 | — | 237 | ~504.4 KB |
| default 50 residents, 5-day lab (1.6 human lifecycle, before society components) | 12000 | ~1.47 | — | 261 | ~275.6 KB |
| default 45 residents, 60-day lab (1.6 human lifecycle) | 144000 | ~1.51 | — | 220 | ~236.7 KB |
| default 1000 ticks connected bench (pre-1.6 baseline) | 1000 | — | ~3.09 | 206 | ~206.9 KB |
| default 1 day connected bench (pre-1.6 baseline) | 2400 | — | ~2.85 | 226 | ~224.1 KB |
| 50 residents only connected bench (pre-1.6 baseline) | 2400 | — | ~0.50 | 52 | ~47.2 KB |
| 200 residents max connected bench (pre-1.6 baseline) | 60 | — | ~1.17 | 202 | ~186.3 KB |

Lab ms/tick is ~2.35–2.72 ms/tick at the default 50 founders + growing
~160-212 animals (2.4 5-day run 2.347 ms/tick, 30-day 2.72 ms/tick; 2.5
verification 5-day run ~2.05 ms/tick / ~24.6 s on its machine, timing varies;
within the <3.5 ms/tick target; pre-optimization 2.4 30-day was 3.114 before
moving lazy `ResidentHealth` creation to the 20-tick clinic cadence; 1.7
30-day run ~164 s wall time on this machine); the connected bench is higher because it serializes
AOI state deltas to a live client each tick (connected rows above were measured
before 1.6/1.7/2.1/2.2/2.3/2.4 and will be higher now). Pre-1.6 fresh snapshot
~205.6 KB; after 1.7 5-day/30-day snapshots were ~398 KB / ~504 KB; with 2.1
economy 416,784 B / 526,593 B; with 2.2 interiors/housing 418,938 B / 518,887 B;
with 2.3 visitor interaction 419,304 B / 519,253 B; with 2.4
hazards/health/security **425,201 B / 525,162 B** (+~5.9 KB each; bounded by
compact 16-plot crops, sparse stocks/pantries, per-resident `ResidentEconomy`/
`ResidentHealth`, compact 33-interior `TownInteriors`, fixed 2.4 world
singletons, capped inventory/bonds/quests; small 30-day 8-resident lab 0.27
ms/tick, 89,815 B, 19 entities; 32-day 16-resident lab under 350,000 B and
<10 ms/tick). First full `state` message was ~310,026 B after 1.6, ~354,983 B
with 2.1 economy/crops, 375,192 B with 2.2 interiors/housing, 378,572 B with
2.3 interaction, **387,171 B** with 2.4 hazards/health/security components
+ content metadata, and **387,379 B** with 2.5 (expanded transient
`TownAIStats`; +208 B; perf-test ceiling 395,000 B, ~7.6 KB headroom; map payload
~51.9 KB, content payload 61,674 B from ~33,815 chars pre-1.7 + economy +
interiors + interaction + 2.4 metadata, entities the rest).
2.5 adds no persisted state and `createAiPlanSystem` scans zero entities when
no plans exist, so default-lab tick overhead is unchanged.
Economy/interiors/interaction/2.4 per-tick overhead is small: per-tick work
accrual batches persisted writes every 20 ticks, clinic checks run every 20
ticks, meal/shopping/interaction actions are command/event-driven (no per-tick
interaction system), daily settlement, hazard/health/security daily passes and
the housing pass run once per `TOWN_TICKS_PER_DAY` (2400 default), and interior comfort/occupancy/
temperature lookups are O(1)/small per resident. Construction adds O(sites)
tick work plus daily 07:00 site scan/path validation only when demand starts.
Town tests: `tests/town/` **25 files**; full suite **101 files / 1014 tests**
(typecheck/build/sdk:check pass). Timings vary by machine/load; all bounds are
deliberately generous.

## Client contract (for the future town web dashboard)

A client connects by WebSocket, sends protocol v2 `hello`, receives `welcome`
with its visitor `entityId`, then the first `state` (`full: true`) with `events`
containing `map` and `content` (keep those payloads; later joins/reconnects
receive them again). Recommended rendering/state use:

- **Map**: draw `width × height` grid from `tiles` using `legend[code]`
  (`name`, English `label`, Chinese `zh`, `walkable`, `cost`) and `biomes`
  (code→name); draw `buildings` rectangles (`x,y,w,h`) with a door marker at
  `door`; label `pois`/`places` (51 baseline places in 128×128; runtime construction can extend live map places). New tile codes are
  **11 `deep_forest` (Deep Forest / 深林, cost 1.8, cover 1.0)**, **12 `meadow`
  (Meadow / 草甸, 0.95)**, **13 `wetland` (Wetland / 湿地, 1.75, cover 0.6)**,
  **14 `rock` (Rock / 岩地, 1.8, cover 0.3)**, **15 `orchard` (Orchard / 果园,
  1.0, cover 0.7)** and **16 `trail` (Trail / 林间小径, 0.75)**; all six are
  walkable, so renderers must not hard-code walkability as only codes 1–6/8–10.
- **Regions**: `map.regions` is an array of 17
  `{ id, name, zh, type, x0, y0, x1, y1 }` objects (inclusive tile bounds) for
  labels/overlays/tooltips: `north-great-woods`, `north-meadow`,
  `wildflower-meadow`, `town-center`, `east-great-woods`, `rocky-ridge`,
  `east-meadow`, `old-oak-woods`, `pond-park`, `south-meadow`, `reed-marsh`,
  `orchard`, `farmyard`, `farmlands`, `pasture`, `south-grove`, `river-valley`.
  `type` is one of `woods|meadow|rock|town|park|wetland|orchard|yard|farmland|
  pasture|grove|river`. Regions may overlap for nested sub-areas (e.g.
  `rocky-ridge`/`east-meadow` inside `east-great-woods`; draw boundary/label
  with smaller overlays prioritized). `content.biomeLabels` carries
  `{ name, label, zh }` per code 0..16 (same labels as `map.legend`).
- **Legacy server/client fallback**: a client should read `legend`/`biomes`
  dynamically and treat any unknown code as non-blocking fallback (e.g. grass
  color, walkable only if `legend[code]?.walkable === true`). When connected to
  an older server (only codes 0..10, 43 places, 13 POIs, no `regions`):
  `legend[code].label`/`zh` may be absent → fall back to `name`/code; missing
  `regions` → hide region overlay/labels; `content.biomeLabels` may be absent →
  derive labels from `map.biomes`. Older clients receiving new codes 11..16
  should map via `legend[code].name` or render a neutral walkable terrain color
  instead of crashing (the TCP/WS JSON payload itself is backward-compatible).
  Do not assume 80×80 or 128×128 bounds, old POI coordinates, or 43/46 places;
  derive all geometry from the payload.
- **Entities** (`state.upsert` / `state.remove` deltas, rebuild on `full`):
  - `kind === "world"` (no `transform`): `TownClock {day, minuteOfDay, phase,
    weekday}`, `TownWeather {kind}`, `TownForage {lastRegrowthDay, biomes}`,
    `TownDemography {nextResidentNumber, lastLifecycleDay}`,
    `TownEconomy {lastSettledDay, initialMoney, treasury, externalBalance,
    market: {cash, stock}, workplaces: Record<workplaceId, {cash, stock}>,
    households: Record<homeId, {stock}>, prices: Record<GoodId, number>,
    populationScale}`, `TownCrops {lastGrowthDay, plots: [{id, x, y, crop,
    stage, growth, health}]}`,
    `TownInteriors {lastDailyDay, buildings: Record<buildingId, {cleanliness,
    condition, comfort, tier, furniture?: {beds, tables, decor},
    lastUpgradeDay?, lastCleanDay?, lastRepairDay?}>}` (2.2 world singleton),
    `TownHazards {season, year, dayOfSeason, temperature, temperatureBand,
    activeHazard: {kind, severity, startDay, endDay}|null, lastHazardDay,
    lastHazardEndDay, lastDailyDay}`, `TownHealth {lastDailyDay, lastOnsetDay}`,
    `TownSecurity {lastDailyDay, securityLevel, activeIncident, lastIncident,
    lastIncidentDay, cooldownUntilDay, patrols}` (2.4 world singletons),
    `TownStats {residents, wildlife, domestic, hunts, socialEncounters, meals,
    births, naturalDeaths, starvationDeaths, oldAgeDeaths, maxGeneration,
    residentBirths, residentDeaths, residentOldAgeDeaths, marriages,
    residentMaxGeneration, memoriesRecorded, memoriesForgotten,
    friendshipsFormed, conflicts, skillLevelUps, relationshipEdgesFormed,
    relationshipEdgesPruned, moneySupply, wagesPaid, taxesCollected,
    subsidiesPaid, reliefSpent, purchases, retailSpent, mealsHome,
    mealsPurchased, mealsRelief, cropsHarvested, goodsProduced, goodsConsumed,
    tradeImports, tradeExports, interiorVisits, homeUpgrades, furnitureBought,
    homeCleanings, homeRepairs, visitorTalks, visitorTrades, visitorGifts,
    visitorQuestsAccepted, visitorQuestsCompleted, visitorCoinsSpent,
    visitorCoinsEarned, hazards, hazardDays, illnesses, recoveries,
    illnessDeaths, clinicVisits, incidents, incidentsResolved,
    incidentsPrevented, patrols}` (resident* fields are additive human counters;
    the first seven after `residentMaxGeneration` are additive society counters;
    the 15 after those are additive economy counters; the next 5 are additive
    2.2 interiors/housing counters; the next 7 are additive 2.3 visitor
    interaction counters; the final 10 are additive 2.4 hazards/health/security
    counters; `residentDeaths = residentOldAgeDeaths + illnessDeaths`; treat
    missing counters as 0 on legacy servers),
    `TownAIStats {enabled, paused, model, assigned, requests, totalRequests,
    ok, invalid, errors, fallbacks, skipped, rateLimited, planSteps,
    planCompletions, promptTokens, completionTokens, totalTokens, avgLatencyMs,
    circuitState, consecutiveFailures}` (transient; treat missing fields as 0
    or defaults on legacy servers).
  - `kind === "resident"`: position `transform {x,y}`; `ResidentInfo` (id,
    name, role, ageGroup, homeId, workplaceId, household); `ResidentState`
    (`activity`, `goal`, `placeId`, `brain`, `indoor`) for labels/animations
    (e.g. sleeping Z, speech bubble for socializing, rain shelter icon when
    `activity === "sheltering"`, AI badge when `brain === "ai"` or
    `ResidentDirective`/`ResidentAIPlan` present); `ResidentNeeds` bars (0..100);
    `ResidentPreferences` (favorite social/leisure place, favorite meal venue,
    favorite weather, trait, friends, emotionalSensitivity) for profile/favorite
    icons and highlighting favorite places; `ResidentGenome` (5 diploid
    temperament loci `[a,b]` 0..1000 + generation/lineageId/parentIds/birthTick;
    express 0..1 for temperament UI: fearfulness/sociability/diligence/
    curiosity/metabolism); `Emotions` (fear, joy, anger, sadness, disgust
    0..100; `dominantEmotion` for mood indicator); optional `ResidentDirective`
    tooltip (action/target/reason) and optional transient `ResidentAIPlan`
    (goal/index/steps/stepUntilTick) for plan/goal status; `ResidentLifecycle` (`sex: "male"|"female"`,
    `ageTicks`, `lifeStage: "child"|"teen"|"adult"|"elder"`, `lifespanTicks`,
    `pregnancy: {dueTick, conceivedTick, fatherId, fatherEntityId, fatherName,
    fatherGenome, litterSize} | null`, `reproductionCooldownUntilTick`) and
    `ResidentFamily` (`spouseId`, `marriageTick`, `widowed`,
    `courtshipPartnerId`, `courtshipStartTick`, `parentIds`, `childrenIds`,
    `homeId`). Both are replicated/persisted plain JSON; all family ids are
    stable resident ids (`rNN`), not entity ids. One day = `TOWN_TICKS_PER_DAY` ticks (2400 default); stage
    boundaries are child < `childDays`, teen < `childDays + teenDays`, elder at
    75% of `lifespanTicks` (the client can show day-based age/stage without
    knowing config). Living resident births (`rNN` above the initial count)
    arrive as new resident entities via state upserts; old-age deaths destroy
    the entity and arrive via `state.remove`. `content.residents` is a join-time
    snapshot only (roster/counts at join), so clients must maintain the live
    roster from entities: newborns appear automatically and deceased residents
    disappear from map/roster; relatives missing from live entities are shown
    as `已故/未知`. `ResidentMemory` (`{memories: [{tick, kind, importance,
    valence, placeId?, residentIds?, summary?}], lastDecayDay}`, ≤24),
    `ResidentRelationships` (`{edges: [{id, familiarity, trust, affection,
    conflict, lastContactDay}], lastDecayDay}`, ≤24 directed edges) and
    `ResidentSkills` (`{levels, progress}` keyed by 12 skill ids; levels 0..100,
    progress 0..99 hundredths; missing key = 0), `ResidentEconomy` (`{wallet,
    workTicksToday, totalEarned, totalSpent}`; integer coins, wallet >= 0) and
    `ResidentHealth` (`{health 1..100, immunity 0..100, illness: {kind,
    severity, startDay, symptomDay, endDay, treated, treatmentDay}|null,
    lastCheckDay, lastClinicDay}`; 2.4 replicated/persisted), plus
    optional lazy `ResidentVisitorBonds` (`{edges: [{visitorKey, familiarity,
    trust, affection, gifts, talkCount, lastTick}], lastDecayDay}`, ≤8 directed
    resident→visitor edges; absent until first interaction with that resident)
    are also replicated/persisted plain JSON (current dashboard renders the
    society sections below; economy UI contract is in the next subsection;
    2.4 environment/health/security UI is pending — server contract in
    "Seasons, hazards, health & security" above and
    [docs/town-hazards.md](town-hazards.md) §10).
  - animal entities (any other spatial kind): `AnimalInfo {species, wild,
    homeId, ownerResidentId}`, `AnimalState {behavior}`,
    `AnimalPreferences` (favoriteBiome, favoriteRest, favoritePrey,
    sociability, buddyGroup, favoriteWeather, activityCycle,
    emotionalSensitivity), `AnimalGenome` (species, generation, lineageId,
    parentIds, birthTick, 9 diploid loci `[a,b]` 0..1000 — speed, fearfulness,
    sociability, metabolism, foraging, fertility, longevity, size, neutral coat
    hue), `AnimalLifecycle` (sex, ageTicks, maturityTicks, lifespanTicks,
    satiety, reproductionCooldownUntilTick, pregnancy|null with
    dueTick/sireLoci/litterSize, starveTicks, lastFedDay), and `Emotions` —
    sprite species + behavior animation, wild vs livestock/pet distinction,
    juvenile/adult/elder visual scale from age phenotype, body-size/coat
    visual hints from expressed genome (never mutate transform coordinates
    from genome data), pregnancy/mood status, generation/lineage tooltips and
    forage/energy bars. `AnimalGenome.generation`/`parentIds` allow pedigree
    views; `AnimalLifecycle.pregnancy` is plain JSON and replicated.
  - `kind === "visitor"`: `VisitorInfo {name}` (own entity is
    `welcome.entityId`, transform updated as you move), `VisitorProfile`
    (`{wallet, inventory, standing, totalEarned, totalSpent, talks, trades,
    gifts, questsCompleted}`; HUD wallet/inventory/standing/totals/stat
    counters), `VisitorQuests` (`{offersDay, offers, active, completedCount}`;
    offers ≤3 with `id/templateId/giverId/giverName/title/description/target/
    goodId?/rewardCoins/rewardStanding/day`; active adds `progress`,
    `progressIds`, `acceptedDay`, `acceptedTick`), and optional
    `VisitorIndoor {buildingId, enteredTick}` present only while inside a
    building (replicated/persisted; removed on `exit`). All are replicated/
    persisted plain JSON except transient `VisitorIntent`/interaction runtime;
    absent interaction components on legacy servers mean hide interaction UI.
- **Events**: `town-weather`/`town-phase`/`town-day` for HUD banners;
  `town-event` (`kind`: work/meal/social/shelter/hunt/birth/death plus human
  lifecycle kinds; `text` is display-ready; birth carries
  species/motherId/fatherId/count/generation, death carries
  species/animalEntityId/cause/generation); clients should tolerate unknown
  future kinds. Human lifecycle `town-event`s (bounded by the shared per-tick
  event budget and per-kind cooldown, so some births/deaths are represented
  only in components/stats) carry:
  - `resident-born` (cooldown 5): `residentId`, `residentName`, `motherId`,
    `motherName`, `fatherId`, `fatherName`, `sex`, `generation`, `homeId`,
    `birthTick`, `twins`;
  - `resident-died` (cooldown 10): `residentId`, `residentName`,
    `cause: "old_age"|"illness"`, `ageDays`, `generation`, `homeId`, `sex`;
  - `marriage` (cooldown 10): `residentId`, `residentName`, `spouseId`,
    `spouseName`, `homeId`, `marriageTick`;
  - `resident-aged` (cooldown 40): `residentId`, `residentName`, `fromStage`,
    `toStage`, `ageDays`, `role`;
  - `relationship` (cooldown 80): `residentId`, `otherResidentId`, `change`
    (`"friend"|"close_friend"|"rival"|"conflict"`), `placeId` — emitted only
    for notable friendship/rival/conflict transitions and budget-bounded; the
    existing `social` event still fires for encounters with `friends: boolean`
    (dynamic friend check).
  - economy `town-event`s (budget/cooldown bounded, payloads in Events table):
    `wage` (`day, workers, paid, tax, subsidies`), `harvest` (`day, crops,
    goods`), `production` (`day, produced`), `trade` (`day, imports, exports,
    importValue, exportValue`), `purchase` (`residentId, residentName,
    placeId, item, spent`).
  - 2.2 interiors/housing events: scoped `interior` (to the acting session
    only; `{action: "enter"|"exit", ok, buildingId, interiorId?, type?, name?,
    reason?, tick, occupants?, capacity?, residentOccupants?}`) and
    `town-event` kind `housing` (`day, count, upgrades: [{homeId, tier,
    residentId, residentName, cost, materials: {timber}}]`; cooldown 300,
    budget-bounded/deferred).
  - 2.3 interaction events (all scoped to the acting session only, never
    broadcast): `dialogue` (talk success text ≤240 chars/bond/standing/mood/
    topic; failures `{action:"talk", ok:false, reason, tick, ...}`),
    `trade` (list/buy/sell/gift success payloads + failures; not the global
    `town-event` kind `trade`), and `quest` (list/accept/abandon/turnin +
    `progress` emitted by talk/trade/gift/enter hooks; failures). Full shapes/
    reason codes in Events table and [docs/town-interaction.md](town-interaction.md).
    A successful `enter` may emit `interior` then one or more scoped `quest`
    progress events.
  - 2.4 hazard/health/security events: global `town-season` (`season, year,
    day, dayOfSeason`) and `town-hazard` (`action: "start"|"end", kind, label,
    severity, startDay, endDay, day?`); `town-event` kinds `hazard` (`action,
    hazard, severity, startDay, endDay, day?`), `illness` (`day, newOnsets,
    recoveries, deaths, kinds`), `clinic` (`day, treated, fee, doctorId`),
    `security` (`day, incidentId, incident, placeId, severity, status:
    "pending", victimId, otherId`), `incident` (`day, incidentId, incident,
    placeId, severity, status, responderId, victimId, otherId, lossCoins,
    injuryHealthLoss`); `shelter` payload optional `hazard`. Payloads/cooldowns
    in Events table and [docs/town-hazards.md](town-hazards.md) §8.
  `chat` for messages; `map`/`content` for static setup. `content` additionally
  exposes `animalGeneLoci` (id/label/zh/effect), `residentGeneLoci`,
  `forageBiomes`, `skills` (`{id, label, zh}`), `memoryKinds`,
  `relationshipKinds`, `roles[].primarySkill`, each species' `lifecycle`
  metadata (maturity/lifespan/gestation/cooldown/maxLitter/pet/forageBiomes),
  economy metadata: `goods` (`id/label/zh/basePrice/targetStock/food`),
  `crops` (`id/label/zh/good/growDays/baseYield`), `privateWorkplaces`, and
  `recipes` grouped by `workplaceId` (`id/label/inputs/outputs/batchesPerLabor`),
  2.2 interiors/housing metadata: `interiors` (33 entries incl. access/
  hours/capacity/services/layout/tierLayouts/door), `interiorLayouts` (15
  `{width, height, rooms}` layouts), `housing` (tiers/furniture catalog/effects/
  cleaning constants), 2.3 interaction metadata: `interaction` (`initialWallet`,
  `inventoryMaxUnits`, `inventoryMaxStack`, `bondMaxEdges`, `talkRadius`,
  `tradeDoorRadius`, `maxTradeQty`, `questMaxActive`, `questOfferCount`,
  `questAcceptRadius`, `questTurninRadius`, `topics`, `venues`,
  `questTemplates`), 2.4 seasons/hazards/health/security metadata: `seasons`,
  `calendar`, `hazards`, `temperatureBands`, `illnesses`, `incidents`, `health`,
  `security`, 4.12 NPC construction `constructionDefs` (definitions as above),
  live `places` (baseline + active sites/completed homes), dynamic completed
  home entries in `interiors`, activities incl. `building` / goals incl.
  `build`, and `commands` catalog (`enter`/`exit`/`move`/`quest`/
  `say`/`talk`/`trade`).
- **Commands**: send `command` `move {dx,dy}` each tick/change to walk (visitor
  entity walks with collision, speed 0.7 tiles/tick); `say {text}` to chat;
  `enter {buildingId}` near a public door during opening hours and `exit`
  while indoors (2.2; business success/failure arrives in the scoped `interior`
  event, and `move` is ignored while `VisitorIndoor`); `talk
  {residentId|name, topic?}`, `trade {action, goodId?, qty?, residentId|name?,
  buildingId?}` and `quest {action, questId?}` (2.3; results arrive in scoped
  `dialogue`/`trade`/`quest` events). Optional `requestId` gives a
  `commandResult` (handled command business failures still ack `ok: true`).
- Whole town visibility: join with viewRadius 192 (server default) or larger;
  AOI still works if the operator lowers `VIEW_RADIUS`.
- Map dimensions are 128×128 (`spawn {x:64,y:64}`), with 33 baseline
  buildings, **18 POIs**, 51 baseline places and 17 named regions; a dashboard
  must not assume old 80×80 coordinates, old POI coordinates or 13 POIs /
  43/46 places. Runtime NPC construction appends dynamic homes (`home-19+`) and
  active `construction` building/place entries via `mapDelta`:
  - Active sites have map building type `construction` (`施工中`, amber scaffold
    rendering, disabled enter/no interior); completing flips the same id to
    `home` and adds its interior/place entry.
  - Clients must apply `mapDelta` incrementally (`tiles` patches, `buildings`/
    `places`/`interiors` upserts by id, rebuild terrain/biome labels/legend/
    building select/interior metadata, queued until `map`+`content` if needed),
    preserve camera/selection/roster, and not call fitTown or reset selection.
  - `content.interiors` and `content.places` at join include dynamic completed
    homes; `content.constructionDefs` is additive. Legacy servers omit
    `TownConstruction`/`mapDelta`/`constructionDefs` and continue to render
    baseline maps; missing `TownConstruction` snapshots are defaulted
    server-side.
- **Legacy evolution fallback**: older servers omit `AnimalGenome`,
  `AnimalLifecycle`, `ResidentGenome`, `ResidentLifecycle`, `ResidentFamily`,
  `ResidentMemory`, `ResidentRelationships`, `ResidentSkills`,
  `ResidentEconomy`, `TownEconomy`, `TownCrops`, `TownInteriors`,
  `ResidentHealth`, `TownHazards`, `TownHealth`, `TownSecurity`,
  `VisitorIndoor`, `VisitorProfile`, `VisitorQuests`, `ResidentVisitorBonds`,
  `TownDemography`, `TownForage`,
  new `TownStats` fields (resident*, society, economy, interiors/housing,
  visitor interaction and hazards/health/security counters), content gene/
  skill/economy/interiors/interaction/seasons-hazards-health-security metadata
  (`skills`, `memoryKinds`, `relationshipKinds`,
  `roles[].primarySkill`, `goods`, `crops`, `privateWorkplaces`, `recipes`,
  `interiors`, `interiorLayouts`, `housing`, `interaction`, `seasons`,
  `calendar`, `hazards`, `temperatureBands`, `illnesses`, `incidents`,
  `health`, `security`),
  `enter`/`exit`/`talk`/`trade`/`quest` commands, and emit `restock` instead of
  `birth`/`death`; clients should render absent genome/lifecycle/forage/society/
  memory/economy/interiors/interaction panels conditionally, hide life-stage
  roster filters/badges and
  show legacy notes in resident detail when lifecycle/family/memory components
  are absent, hide crop/economy overlays and wallet/price panels when economy
  components/content are absent, hide interior/housing overlays/panels when
  interiors components/content/commands are absent, hide visitor interaction
  HUD/dialogue/trade/quest panels when `VisitorProfile`/`VisitorQuests`/
  `content.interaction` or `talk`/`trade`/`quest` metadata are absent (and
  ignore unknown `dialogue`/`trade`/`quest` events safely), hide 2.4 season/
  hazard/health/security HUD/panels when `TownHazards`/`ResidentHealth`/
  `TownSecurity` or `content.seasons`/`hazards`/`illnesses`/`incidents`/
  `health`/`security` are absent, treat missing stats
  counters as 0 when doing arithmetic (the dashboard displays placeholders `—`
  for absent fields), and handle both `restock` (legacy) and
  `birth`/`death`/`relationship`/economy/housing/interaction/2.4
  (`town-season`/`town-hazard`/`town-event.{hazard,illness,clinic,security,
  incident}`) event kinds gracefully. Unknown future `town-event` kinds must
  still fall back to their `text` payload. See
  [docs/town-interaction.md](town-interaction.md) §10 for the full 2.3
  interaction panel/flow/fallback contract; 2.4 dashboard and observer UI
  (environment HUD/banner, resident health + sick markers, env/health/security
  panel + sparklines, events, observer cards/charts/band) are implemented as
  described above and in [docs/town-hazards.md](town-hazards.md) §10.

### Economy — client contract and dashboard UI

`clients/town/index.html` renders the 2.1 layer (headless Chrome CDP: 99/99
checks across live state 35, crop overlay 12, resident/regression 22,
a11y/mobile/contrast 17, legacy fallback 13; 0 JS errors; legacy servers
without economy components hide the sections):

All persisted economy state is replicated plain JSON (`replicated: true,
persist: true`) with a conservative additive contract (existing component/event
shapes stay backward-compatible; new fields/kinds are additive).

- **World entity** (`kind === "world"`, global, visible at any AOI radius):
  - `TownEconomy`: use `prices` (14 goods), `market.stock`, `workplaces[id].stock`,
    `households[homeId].stock`, `treasury`, `market.cash`, `workplaces[id].cash`
    and `externalBalance` for market/treasury/trade panels; `audit` conservation
    is derivable (`resident wallets + visitor wallets + market.cash +
    sum(workplaces.cash) + treasury + externalBalance === initialMoney`, with
    visitor wallets from live `VisitorProfile.wallet`; `accounts.visitors` in
    lab summaries); `lastSettledDay`/`populationScale` are metadata.
  - `TownCrops`: draw a field overlay at tile `(x, y)` on the same grid as
    `map.tiles` (16 farmland plots near `farm-field`/`farmhouse`/`barn`): color
    by `crop` (`wheat` gold / `vegetables` green); show `stage` (`fallow` bare
    soil, `growing` progress from `growth/100`, `ripe` harvest marker); reflect
    storm damage via `health/100` (dim/brown); tooltip with crop label from
    `content.crops`, growth, health and plot id.
- **Resident entities**: `ResidentEconomy` → wallet badge/tooltip, daily work
  progress (`workTicksToday` vs shift) and earnings/spending profile; wallet is
  always a non-negative integer.
- **Content payload**: `goods` (labels, base price, target stock, food flag),
  `crops`, `privateWorkplaces`, `recipes` per workplace (see above). Clients
  should tolerate missing economy fields from older servers and ignore unknown
  future fields/events.
- **Events/stats/trace**: existing `town-event` budget/cooldowns unchanged; add
  `wage`, `harvest`, `production`, `trade`, `purchase` event rendering, the 15
  `TownStats` economy counters, and observer/trace compatibility: trace samples
  add a compact `economy` summary (`moneySupply`, `totalMoney`, `initialMoney`,
  `conserved`, `accounts`, `wallets`, `prices`, `priceIndex`, `stocks`,
  `householdsFood`, `crops`) and per-resident `wallet`; `TOWN_TRACE_VERSION`
  stays 1 (additive schema) and old observer clients ignore additive fields.
  2.3 adds `accounts.visitors`, the `interaction` summary and 7 visitor
  counters (see Visitor interaction).
- **Dashboard implementation**: resident detail section
  `#det-resident-economy-section` (wallet, today work ticks + shift %, total
  earned/spent, household pantry chips from `households[homeId]`, workplace/market
  cash+stock) and resident tooltip economy line; crop map filter
  `[data-filter="crops"]` (`作物`, default off, hidden without `TownCrops`, reset
  by 重置视图; draws 16 plots with fallow/growing/ripe styling, growth fill,
  health dimming/bar, ripe ✓, hover/click tooltip with crop/stage/growth/health/
  coords/plot id; legend `农田与作物`); collapsible economy panel
  `#evo-economy-details` (legacy `#evo-economy-legacy`) with conservation badge
  `#eco-invariant` (`资金守恒: N ✓/✗`), account chips, wallet avg/median/min/max/
  zero, price index, 11 flow counters, meals stacked bar, price table
  `#eco-price-body` (base/bounds/cheap/high markers + client-tracked ▲/▼),
  market/shop/workplace stock rows `#eco-stocks`, pantry summary
  `#eco-pantries`, crop summary `#eco-crops-summary`, client-sampled sparklines
  `#eco-trend-spark` (wallet/price index/treasury) and `#eco-meals-spark`
  (home vs purchased, 0.6 s cadence, max 48 points); event tags/icons
  `wage 工资 💰`, `harvest 收获 🌾`, `production 生产 🛠`, `trade 贸易 🚚`,
  `purchase 购买 🛍` with `text`/unknown fallback.
- **Observer**: town trace `economy` aggregate renders cards, account stack,
  wallet/price/Food/crop panels, 14-good price/stock table with change arrows
  and 9 linked charts (see `docs/evolution-trace.md`).
- **Commands**: no new commands in 2.1 (2.2 added visitor `enter`/`exit`; 2.3
  adds `talk`/`trade`/`quest`; 2.5 adds admin-only `ai` runtime control,
  omitted from the public visitor `content.commands` catalog — see Visitor
  interaction, Participant lifecycle & commands, and Client contract above;
  residents remain server-driven; the dashboard's 2.3 interaction panels are
  implemented and described above/under Town live dashboard).

### Building interiors & housing — client contract and dashboard UI

`clients/town/index.html` renders the 2.2 layer (headless Chrome CDP: 84/84
checks passed, 0 JS errors; legacy servers without interiors/content hide the
UI gracefully; screenshot `docs/screenshots/town-interiors.png`). The server
data/command contract (full version:
[docs/town-interiors-housing.md](town-interiors-housing.md) §10) is:

- **Content** (`content` event on join): `content.interiors` (33 entries keyed
  by `id`/`buildingId`; join with `map.buildings`/`content.places` by id;
  `door` (from the map place) + `map.buildings` footprint for placement;
  `access: public|private|staff`;
  `openMin`/`closeMin` minutes (null = always; wrap when close <= open) +
  `weekdaysOnly`; `capacity`; `services`; `layout`/`tierLayouts` ids into
  `content.interiorLayouts` (`width,height,rooms[{id,label,zh,x,y,w,h,kind}]`)
  for rendering a local interior grid/panel); `content.housing` (tier table
  with capacity/baseComfort/upgradeCoins/upgradeTimber/layout; furniture
  catalog with kind/label/zh/good/maxPerHome/comfort/venues; effect/cleaning
  constants); `content.commands.enter`/`.exit` metadata.
- **Live state** (state upserts): world `TownInteriors` per building
  `{ cleanliness, condition, comfort, tier, furniture?, lastUpgradeDay?,
  lastCleanDay?, lastRepairDay? }` (homes pick `tierLayouts[tier-1]`; tolerate
  missing optional fields); visitor `VisitorIndoor` `{ buildingId, enteredTick }`
  present only while inside; resident occupancy derived from
  `ResidentState.indoor === true && placeId === buildingId && activity !==
  "commuting"` (resident identity from `ResidentInfo`); service use derived
  with the same rules as the server (seats tavern/library, beds clinic non-
  doctor occupants sleeping/resting/eating + clinic seats non-doctor occupants,
  desks school, counters shop/market/bakery/tailor; visitors count toward
  occupancy/capacity, not service units); `TownStats` counters `interiorVisits,
  homeUpgrades, furnitureBought, homeCleanings, homeRepairs`; `TownEconomy`
  still drives prices/stocks (housing panel can show market timber/furniture,
  tailor cloth, carpentry cash and resident wallet affordability hints).
- **Commands/events**: send `enter { buildingId }` near a public building door
  and `exit` while indoors; treat `commandResult ok` as command accepted and
  use the scoped `interior` event for business success/denial `reason`
  (`private`, `staff_only`, `closed`, `full`, `too_far`, `unknown_building`,
  `already_inside`, `not_inside`, `invalid_payload`, `no_session_entity`,
  `not_visitor`). On `ok:true enter`, transform snaps to door tile and
  `VisitorIndoor` appears; show interior panel/overlay and hide/ghost outdoor
  avatar; movement is ignored indoors. `town-event` kind `housing` shows a
  notification/toast. Tolerate absent 2.2 components/content/commands on legacy
  servers by hiding interior/housing panels; older clients ignore unknown
  components/commands/events safely and `VisitorInfo` remains `{name}`.
- **Dashboard implementation**: nearby-door prompt (`附近：…` + `进入 <建筑>`)
  using `content.housing.enterRadius` (fallback 1.6) and open/access state;
  building picker `<select>` grouped public/staff/private; **室内视图** overlay
  (`#inside-view`) showing name/type/access/hours/capacity, comfort/cleanliness/
  condition bars, room layout from `content.interiorLayouts`/`tierLayouts`,
  service usage, resident occupant buttons + visitor list, and `离开` button
  (Esc exits, focus moves into/out of the panel); reload/reconnect with
  `VisitorIndoor` restores the view from replicated state; WASD/arrow movement
  suppressed inside; chat stays enabled; scoped `interior` events show toast +
  log + live-region announcement with Chinese reason map; building click opens
  a `detail-building` panel and enriches tooltips (type/access/hours/capacity/
  services/occupants/comfort/cleanliness/condition/home tier/furniture);
  resident detail gains a `住宅 Housing` section (home, tier/capacity, furniture
  counts, household size/overcrowded, comfort/cleanliness/condition bars,
  recent clean/repair/upgrade days); housing panel `#evo-housing-details`
  (tier distribution, avg tier/comfort/cleanliness/condition for homes and
  public buildings, furniture totals, `interiorVisits`, `homeUpgrades`,
  `furnitureBought`, `homeCleanings`, `homeRepairs`, low-clean/repair alerts,
  comfort sparkline); map markers add public-building open/closed dots and
  occupancy badges when zoomed; `town-event` kind `housing` renders tag `住房`
  with upgrade names/tier/cost, `interior` events log with `室内` tag; legacy
  fallback hides interior bar/picker/inside view and shows “旧版服务器…” notes.

### Memory, relationships & skills — client contract and dashboard UI

`clients/town/index.html` renders the 1.7 layer (headless Chrome CDP:
25/25 feature + 8/8 regression/a11y + 5/5 legacy + 6/6 partial-content checks
passed, 0 JS errors; legacy servers without these components hide the sections):

- **Per-resident components** via state upsert: `ResidentMemory.memories[]`
  (`tick, kind, importance, valence, placeId?, residentIds?, summary?`),
  `ResidentRelationships.edges[]` (`id, familiarity, trust, affection, conflict,
  lastContactDay`) and `ResidentSkills.levels`/`progress` keyed by `SkillId`.
  Missing skill keys mean 0; memory `residentIds` may reference dead residents
  safely, but relationship edges only reference living resident ids.
- **Resident detail**: summary chips (`#det-society-chips`); **记忆** section
  (`#det-resident-memory-section`) lists newest-first memories with Chinese kind
  label/icon, absolute day/time + relative age, importance/valence badges+bars,
  server `summary` (or derived Chinese summary), place name and clickable
  resident links (`已故/未知` fallback), plus count/avg note; **人际关系**
  (`#det-resident-rel-section`) sorted by affinity shows clickable other
  resident, classification badge (rival conflict ≥35, close friend affection
  ≥70/trust ≥55/conflict <25, friend affection ≥55/trust ≥40/conflict <35,
  acquaintance familiarity ≥15, else stranger), familiarity/trust/affection/
  conflict bars + values and last-contact day; **技能**
  (`#det-resident-skill-section`) lists all 12 skills in fixed order with level
  bar + progress segment + numeric `level.xx`, `本职` from
  `content.roles[].primarySkill` and `最高` badge. Sections hide when the
  component is absent; missing content labels fall back to built-in Chinese
  dictionaries (`SKILL_ZH_FALLBACK`, `ROLE_PRIMARY_SKILL_FALLBACK`,
  `MEMORY_KIND_ZH`, `REL_KIND_ZH`).
- **Roster**: `#roster-sort` (`id|skill|friends|relations|memories`), top-skill
  chip, `友N 敌N 忆N` sub-line indicators, search haystack includes skill names
  and social terms; sorted rows reorder DOM preserving focus/scroll.
- **Society panel** (`#soc-social-section` inside `#evo-society-section`):
  memory total/avg/peak/recorded/forgotten/avg valence, relationship edges/
  friends/close/rivals/formed/pruned/friendshipsFormed/conflicts + average
  meters, skill role/social/learning/max averages + 12-skill grid + level-ups,
  and a client-sampled trend sparkline (`#soc-social-spark`: memories/resident,
  edges/resident, role-skill avg; ~0.6 s cadence, max 48 points). Hidden when
  neither social components nor new stats exist.
- **Map / tooltip / events**: toolbar filter `[data-filter="relationships"]`
  (`关系网`, default off, reset by 重置视图) draws selected resident's outgoing
  relationship edges to visible residents (close friend gold, friend green,
  rival red dashed, acquaintance blue dashed; strangers skipped) and compact
  memory/relationship/skill rows in resident tooltips; `town-event` kind
  `relationship` renders tag `关系`, 🤝/⚔ icons and Chinese
  `成为朋友/成为密友/成为对手/发生冲突` with resolved names/place. Classification
  thresholds and event payloads match the server definitions above.
- **AI/lab/trace**: AI observation fields `memories`/`relationships`/`skills`
  (top-N compact); lab/trace `society` aggregates and resident sample fields
  (also visualized by the observer).

### Town live dashboard (`clients/town/index.html`)

Single-file vanilla HTML/CSS/Canvas dashboard (no build step, no external
assets; served with `pnpm serve:town` on port 5175 or any static server over the
repository root). Open it with `?url=ws://host:port` to prefill the server
address (default `ws://<host>:3000`); it speaks protocol v2 `hello` with an
editable participant key stored in `localStorage`
(`pworld.town.client.participantKey`). The topbar shows clock/day/weekday/phase,
weather, population counts, evolution counters, brain counts, average resident
mood, AI stats, visitor position, connection status and tick/RTT; the species
strip shows live counts for all 11 species.

> 2.2/2.3/4.1 UI (implemented, live CDP verified): interiors/housing UI
> (`进入 <建筑>`/building picker, 室内视图, building detail, resident 住宅
> section, housing panel, public-building badges, `housing` events — 84/84 CDP
> checks, `town-interiors.png`) and visitor interaction UI (topbar
> `#hud-interaction-chip` + `#visitor-panel`, resident
> `#det-interaction-section` with 7 topic buttons/bond meters/inline
> `#det-dialogue-box`, `#interior-view-interact` bar inside 室内视图, modal
> `<dialog>`s `#trade-dialog`/`#gift-dialog`/`#quest-dialog` with venue/stock/
> price/qty handling, gift picker, quest offers/active/progress/turn-in,
> scoped `dialogue`/`trade`/`quest` event log/toasts/live regions, Esc/focus
> restore, legacy hiding — screenshot `town-interaction.png`).
>
> 2.4 UI (implemented): observer environment/health/security panel, 6 linked
> charts and season/hazard band rows (`docs/evolution-trace.md`,
> `town-observer-hazards.png`); dashboard season/temperature/hazard HUD,
> resident 健康 section + sick markers, hazards/health/security panel cards
> with sparklines/warnings, `town-season`/`town-hazard`/`town-event.{hazard,
> illness,clinic,security,incident}` rendering and legacy fallback
> (screenshot `town-hazards.png`). Server contract: "Seasons, hazards, health
> & security" and "Client contract" above; deep-dive:
> [docs/town-hazards.md](town-hazards.md) §10.

- **Read-only observer mode & smooth motion**: connection panel adds a
  `只读观察` button that sends `hello {observer: true, camera: {x: 64, y: 64}}`
  (protocol v2 additive field, `docs/protocol.md` §2.3). The observer receives
  the same `map`/`content` events and public AOI state (town view radius 192
  covers the whole map) but creates no visitor, occupies no visitor count,
  cannot move/chat/interact (server rejects commands with `forbidden`; visitor
  panel, interior bar and chat are hidden/disabled) and leaves the world
  snapshot unchanged. The HUD shows `观察者（只读）`, connection meta shows
  `只读观察者 observer-N`, and disconnect never sends `move`. Displayed actor
  positions (residents, animals, visitors, selection rings, relationship
  lines, hit testing) use display-only interpolation from the previous shown
  point to the latest authoritative transform over one tick (capped 30–350 ms;
  jumps > 12 tiles snap; `prefers-reduced-motion` disables easing). Server
  transforms remain authoritative and hit-testing still selects by rendered
  marker position; no visual coordinate is ever sent back as a game rule.
- **Map & controls**: 128×128 rich map with all 17 tile codes (procedural detail
  glyphs, boardwalks beside water/wetland), 17 named region overlays/labels, 33
  buildings with doors, 18 POIs and 51 baseline places (plus dynamic constructed homes/sites via `mapDelta`); drag pan, wheel zoom, fit/detail
  presets, follow selection, entity/building/POI/region tooltips and click
  selection. Filters: `居民`, `野生`, `家养`, `建筑`, `POI`, `区域` and `草场`
  (forage overlay, default off; green = biomass rich → red = depleted, mapped
  from the nine `TownForage` pools: grass outside the farmyard, `yard` for grass
  inside the farmyard region, and the matching meadow/forest/deep_forest/wetland/
  orchard/farmland/pasture tiles; reset view restores defaults with forage off).
  Animal markers are subtly scaled by expressed `size` phenotype (`0.86..1.14`,
  transform coordinates never mutated), show a generation ring when
  `AnimalGenome.generation >= 1` (colour cycles by generation) and a `Gx` badge
  when zoomed in. Animal hover tooltips show the existing behavior label
  (`AnimalState.behavior`), a derived base behavior (`rest`/`forage`/`move`/
  `flee`/`pursue`/`social` from `ANIMAL_ACTIVITY_LABEL_BASE`), gait
  (`奔跑` for `fleeing`/`hunting`, `走路` otherwise) and species walk/run speeds
  (tiles/s from `content.animalSpecies[].walkSpeed/runSpeed × tickRate`, hidden
  when absent); the selected-animal detail shows the same summary, and species
  chips show walk/run speed in their title. Legend includes the animal section
  note ("动物就近采食，小块食物耗尽会换点；受惊或追猎时奔跑。基础行为：休息 /
  采食 / 移动 / 逃跑 / 追猎 / 社交") plus evolution/ecology markers (forage
  gradient, generation ring, coat swatch). Hotkeys: WASD/arrows move the visitor
  (`move`), Esc closes the legend or clears selection, Enter connects while
  disconnected; chat sends `say` (≤120 chars). Mobile layout stacks the sidebar
  without horizontal overflow.
- **Accessibility & mobile**: skip link + `header`/`main`/`aside` landmarks;
  focusable map canvas (`role="application"`, `aria-describedby` textual map
  summary updated with counts/selection) and keyboard-operable filters, zoom,
  follow, legend (`aria-expanded`/`aria-pressed`, Esc closes), evolution
  `<details>` and roster (`aria-pressed` rows, `✓` selection cue, accessible
  labels, live selection announcement). Stage filter chips are native buttons
  with `aria-pressed`; relative links in resident detail are native buttons
  (`data-select-rid`, visible focus ring, ≥44px touch targets on narrow/coarse
  pointers). The connection settings `<details>` collapses by default on narrow
  screens; 44px touch targets, safe-area insets and
  `prefers-reduced-motion`/`prefers-contrast` styling are applied. See
  `docs/accessibility.md` for the shared keyboard/contrast/verification summary
  (including the pointer-only limitation for selecting animals directly on the
  canvas).
- **Resident detail**: existing home/work/household/position, activity/goal/
  place/indoor pills, AI directive, needs bars, emotions bars + dominant mood,
  preferences and favorite-place highlighting, plus a `ResidentGenome` section
  when present: generation/lineage note (parents/birthTick in tooltip) and all
  five temperament loci (`fearfulness`, `sociability`, `diligence`, `curiosity`,
  `metabolism`) expressed as `(alleleA+alleleB)/2000` percentages with bars and
  effect/allele tooltips. The section is hidden on legacy servers; resident
  tooltips also include a compact genome summary. When `ResidentLifecycle`
  is present the header adds a life-stage badge (`儿童`/`青少年`/`成年`/`长者`
  with stage class) plus a sex badge (`性别 男/女（male/female）`), and the
  `生命史 Lifecycle` section shows stage/sex, age in days (day-based,
  `ageTicks / content.ticksPerDay` to 1 decimal, e.g. `3.2 天`; exact `ageTicks` in title),
  lifespan progress (`ageTicks / lifespanTicks` percent bar plus
  `已活 / 寿命 天 · 剩余 N 天`), a pregnancy box (`预产 第 D 天 HH:MM · 剩余 X 天`,
  litter `胎数 1（单胎）|2（双胞胎）`, conception day/time, and a clickable
  father link `父亲：名字（rNN）` that selects the father when alive, else
  `已故/未知`), and a reproduction-cooldown note when not pregnant and
  `reproductionCooldownUntilTick > tick`. When `ResidentFamily` is present the
  `家庭 Family` section shows spouse (clickable live relative plus marriage
  day/time from `marriageTick`; `丧偶（widowed）` state; or `单身（未婚）`),
  parents (`母`/`父` clickable links; `创始居民（无亲本）` for founders),
  living children count + clickable links (`无子女` when none), home/household
  (`place · 第 N 户`), and active courtship partner + start day/time when
  `courtshipPartnerId` is set. Related residents resolve against live entities
  first and fall back to remembered names + `已故/未知` when dead/missing; all
  relative clicks call the existing resident-select flow. When the selected
  resident dies or leaves, the selection is cleared with a log entry, polite
  live-region announcement and the empty-detail prompt (no stale detail or JS
  errors). On legacy servers without `ResidentLifecycle`/`ResidentFamily` the
  badges/content hide and a legacy note is shown; tooltips include a compact
  life stage/sex/age and spouse/children/pregnancy summary row when the
  components exist.
- **Roster**: each row mirrors live resident entities (initial `content` roster
  is only used before the first entity snapshot arrives, so births add rows and
  deaths remove rows automatically). When `ResidentLifecycle` is present rows
  show a compact life-stage badge (`童`/`少`/`成`/`长` with
  `生命阶段` tooltip), sex glyph (`♂`/`♀` with accessible label), and a family
  indicator chip (`婚`/`孕`/`寡`/`恋`/`子N`) plus a family-status prefix
  (`已婚`/`单身`/`丧偶`/`追求中`/`怀孕中`, child count) and household number in
  the title. Stage filter chips (`全部`/`儿童`/`青少年`/`成年`/`长者`,
  `aria-pressed`) combine with the existing search/role/mood filters without
  changing their behavior; stage UI hides and resets on legacy servers. Clicking
  a row selects the resident (existing focus/announce behavior).
- **Animal detail**: behavior label + derived base behavior/gait/walk-run speed
  (`基础行为：… · 步态：… · 走 X / 跑 Y 格/秒`), home/owner/position, emotions,
  mood badge and preferences, plus a `生命史 Lifecycle` section when `AnimalLifecycle` is
  present: sex, age class (`juvenile` < maturity, `elder` ≥ 80% lifespan,
  otherwise `adult`), age/maturity/lifespan in days (`ticks / content.ticksPerDay`; exact ticks
  in tooltip), a 0..100 satiety bar/value, and reproduction status — pregnancy
  (remaining ticks/days, litter size, sire generation; sireId in tooltip) or
  cooldown (remaining ticks/days) or ready. A `基因组 Genome` section (when
  `AnimalGenome` is present) shows generation, `lineageId`, `parentIds` (null →
  `创始个体`), all nine loci (`speed`, `fearfulness`, `sociability`,
  `metabolism`, `foraging`, `fertility`, `longevity`, `size`, `coat`) as
  phenotype bars/percentages with gene metadata tooltips, and a coat swatch
  (`hsl(round(coat*340), 62%, 54%)`). Tooltips include generation/lineage/parents,
  lifecycle summary, all nine phenotype percentages and the coat swatch. Sections
  hide gracefully when the components are absent.
- **Evolution & ecology panel** (collapsible `<details>`, sidebar below the
  detail panel): `TownStats` cards (births, natural deaths, starvation/old-age
  deaths, hunts, max generation), live animal totals wild/domestic (stats +
  entities), computed live mean/max generation from `AnimalGenome`, species
  chips with count and mean/max generation, generation histogram, age-class
  counts, 9-locus phenotype means (overall/wild/domestic sums computed client-
  side from live entities), 6-bin coat hue distribution, and `TownForage` rows
  for all 9 biomes with biomass/capacity bars, percentage, total and
  `lastRegrowthDay`. Forage sparklines are collected client-side from state
  updates (one point about every 600 ms, max 48 points per biome, cleared on
  disconnect/reconnect). A topbar chip summarizes `出生 · 死亡 · 最高代`. On
  legacy servers (no genome/lifecycle/forage/new TownStats counters) the panel
  shows a fallback notice and hides the missing sections. The evolution panel
  starts with a **人口 · 家庭 · 社会** section when `ResidentLifecycle`,
  `ResidentFamily` or the new resident `TownStats` counters exist: cards for
  live resident total, `residentBirths`, `residentDeaths`,
  `residentOldAgeDeaths`, `marriages`, `residentMaxGeneration`, and live
  sex ratio (`男 M / 女 F`, ratio/share in title); live-computed chips for
  couples (reciprocal `spouseId`), occupied households, pregnancies, children
  and elders; 4-row age-stage distribution bars (`儿童`/`青少年`/`成年`/`长者`);
  a resident generation histogram (`G0..Gn` from `ResidentGenome.generation`,
  extending to `TownStats.residentMaxGeneration`); and a client-collected
  recent births/deaths trend sparkline (cumulative `residentBirths` /
  `residentDeaths` deltas sampled about every 600 ms, max 48 points, green
  births / red deaths) with a textual sample/cumulative note. The section hides
  and shows a legacy note when those components/counters are absent. The 1.7
  memory/relationship/skill components render in the resident detail sections
  and the society panel (`#soc-social-section`, see the contract above); the
  population/society trend sparkline sits next to the births/deaths trend.
- **Events**: `town-event` renders `work`/`meal`/`social`/`shelter`/`hunt`
  (`物种 捕到了 物种`) plus `birth` (`物种 新生 N 只（第 G 代 · 母 #id 父 #id）`)
  and `death` (`物种 #id 饿死|老死（第 G 代）`); legacy `restock` remains
  supported. Human lifecycle events render with Chinese tags/icons:
  `resident-born` → tag `新生`/icon 👶 (e.g. `母亲 生下 名字（rNN · 男 ·
  第 G 代） · 父 名字 · 住所`, plus `双胞胎` when `twins`),
  `resident-died` → `逝世`/🕯 (`名字（rNN · 性别 · 享年 N 天 · 第 G 代 ·
  住所） 寿终正寝（老死）`), `marriage` → `婚姻`/💍 (`A 与 B 结为夫妻（住所 ·
  第 D 天 HH:MM）`), and `resident-aged` → `成长`/🌱 (stage/role Chinese text +
  age days). Unknown future kinds fall back to their `text` payload. Example
  screenshots: `docs/screenshots/town-dashboard.png` (population/society panel)
  and `docs/screenshots/town-lifecycle.png` (pregnant resident lifecycle/family
  detail with pregnancy box, spouse link and lifespan bar).

**Lifecycle dashboard verification (headless Chrome CDP):** a dedicated fresh
town server was run with `TICK_RATE=100`,
`TOWN_HUMAN_LIFESPAN_DAYS=10 TOWN_GESTATION_DAYS=1 TOWN_HUMAN_CHILD_DAYS=1
TOWN_HUMAN_TEEN_DAYS=1 TOWN_HUMAN_COURTSHIP_DAYS=0`, `TOWN_WILDLIFE_COUNT=24
TOWN_DOMESTIC_COUNT=12`, `OPS_PORT=-1 SAVE_INTERVAL_TICKS=0` and
`MAX_BUFFERED_BYTES=8388608` (at 100 tps the 50-resident state broadcast is
~5 MB/s; the default 2 MiB backpressure limit / 200 tps saturated the headless
browser). Result: **19/19 checks passed, 0 JS exceptions/console errors**,
covering initial join/roster/stage-sex badges/society panel, elder +
pregnant/married + newborn detail/family links, father/parent/child click
selection (plus a spouse-link click smoke), roster stage/role/mood/search
filters, keyboard Esc/legend flows, all four
lifecycle event kinds, resident tooltip summary, selection cleanup on death
(selected `r10` died at day 4 06:00, row removed, detail cleared, log/live
announcement), dynamic roster add/remove, society counters/stage/gen/trend
updates, exact live couples/households/pregnancies/stages/sex vs probe state,
existing map/poi/animal/evolution/forage/chat/WASD/zoom/follow regressions,
contrast audits (639 initial, 1635 lifecycle detail, 1605 dynamic text nodes,
0 failures), and mobile 390px (0 overflow, 0 touch targets <44px). A legacy mock
(old map/stats, no lifecycle/family components) joined with stage chips/society
hidden, lifecycle/family legacy notes shown, detail/emotion fallbacks intact
and 0 errors. Measured server-time events at 100 tps: first `resident-aged`
tick 3000 (~30.2 s), first pregnancy detected tick 5401 (~54.2 s), first
`marriage` tick 5400 (~54.2 s), first `resident-died` and `resident-born`
tick 7800 (~78.2 s). Screenshots: `docs/screenshots/town-dashboard.png`,
`docs/screenshots/town-lifecycle.png`.

### Observer dashboard support for town traces

`clients/observer/index.html` auto-detects town JSONL traces (`meta.gameId ===
"town"`, or a `meta.map` payload without `spaces`; see `docs/evolution-trace.md`
§Town traces) alongside Survival traces. Town mode renders the 128×128 map
(17 tile legend, regions, buildings/doors, POIs), plots the trace's **resident**
positions with role/activity markers and hover details (role, activity/goal,
place, brain, coordinates, needs, emotions), and shows population, statistics,
and timeline charts: wild/domestic/resident counts; cumulative births/natural
deaths/starvation/old-age deaths/hunts/max generation (toggleable series);
total forage biomass vs capacity; resident average needs and emotions; a
time band for phase/weather; and stats sections for species chips, generation
histogram, age classes, brain/activity counts, phenotype means, needs/emotions/
temperament averages and all nine forage biome pools. Trace samples also carry
additive `economy.accounts.visitors` and `interaction` summary fields (visitor
count/wallets/inventory units/bonds/active quests/offers), and 2.4 adds
top-level `season, year, dayOfSeason, temperature, temperatureBand, hazard,
healthAvg, sickCount, securityLevel, activeIncidentKind` plus cloned
`environment`/`health`/`security` summaries and resident `health, immunity,
illnessKind, illnessSeverity, illnessTreated, symptomatic`; old observers
ignore them safely. 2.4 observer/dashboard UI is implemented (see above).
Town traces contain no animal/visitor coordinates (only aggregate
animal stats), so the observer does not fabricate animal markers; playback
controls, timeline scrub, speed, chart hover/click, keyboard shortcuts
(space/←/→), zoom/pan, and `?follow=1` live tail work the same as for Survival
traces. Survival trace rendering is unchanged. Example screenshot:
`docs/screenshots/town-observer.png`.

## Tests (`tests/town/`)

Town test suites: `tests/town/` has **25 files** at this change; the full
repository suite is **101 files / 1014 tests** (typecheck/build/sdk:check
pass). Counts below are per-file; keep tests deterministic and fast.

- `behavior-tree.test.ts` — engine semantics: selector/sequence short-circuit,
  conditions/actions/inverter/succeeder, cooldown arming/reset, reactive
  priority preemption.
- `map.test.ts` — 128×128 determinism, all 17 tile codes/behaviors, rich-region
  assertions (forest+deep ≥25% / deep ≥12% of map, combined ~31%, largest
  contiguous deep ≥400 / forest ≥200, meadows/wetland/rock/orchard/trails
  counts, per-region terrain character, bounds/ids), river/bridge/lake,
  33 non-overlapping buildings with doors, 18 POIs / all 51 place doors
  reachable from spawn via A*, pathfinding around water/buildings, road/trail
  preference & bridge crossing, map payload legend labels/zh/regions, default
  view radius coverage, env parsing/validation, resident/animal planning,
  wildlife spawning on favorite biomes, household/role/species counts,
  allocation helper.
- `residents.test.ts` — full simulated day with 50 residents (sleep → commute →
  work/school → lunch → social/leisure → dinner → sleep), needs recovery,
  weather shelter response, lunch/meal/social/work presence, bounded events,
  urgent-override tests (hunger/thirst/hygiene/energy), fresh-run determinism.
- `animals.test.ts` — species mix & configurable counts, movement/behaviors,
  walkable tiles, livestock/chicken/cat zones, hunting events/stats, two-day
  natural population persistence (bounded by caps), removal of magical restock
  (destroyed animals are not magically respawned while natural births occur).
- `ai.test.ts` — config parse/defaults/validation (`TOWN_AI_REASONING_EFFORT`)
  & secret-free describe, resident selection, decision parser (fences/strict
  validation), target validation, directive apply/expiry/snapshot persistence,
  service success path (request shape incl. optional `reasoning_effort`,
  observation fields incl. temperament/lifecycle/family/memories/relationships/
  skills, Authorization + User-Agent + per-resident
  `x-opencode-session` headers, stats/component, logs),
  invalid/unknown/HTTP/reject/timeout fallbacks, concurrency & round-robin,
  stop abort/late-result invalidation, zero-match warning, real local HTTP
  server with interval timer, dead assigned-resident pruning (passes unchanged
  in 2.5; legacy config shape, `max_tokens: 120`).
- `ai-deep.test.ts` — 15 tests for 2.5: new env parsing/defaults/ranges and
  `normalizeTownAIConfig`/`applyTownAIConfigPatch` atomic validation/secret
  rejection; admin `ai` command through `WorldServer` with admin/player/
  observer/open-join guest roles, scoped `ai` events, kernel observer
  `forbidden`, atomic invalid updates, secret/URL non-leakage, timer single
  ownership/replacement, pause/resume, in-flight abort/late-result ignore on
  unassign, service registry/dispose; `reloadFromEnv`/command reload from temp
  env file + invalid atomic reload; enriched observation schema/caps/sorting/
  determinism/bounds/prompt (memories recent/important, visitor bonds, venues,
  clinic open/staffed, hazard remaining, security incident/guards,
  directive/plan progress); plan parsing/validation (plain/fenced/goal/until/
  invalid cases), step-by-step execution in tick time, poll skipping while
  active, completion/next single action, malformed/too-long plans, runtime
  invalid target skip, replacement, pause/unassign clearing, snapshot drops
  plan keeps directive and restores to BT; token usage accumulation
  (missing/invalid tolerant) and stats fields; per-resident/global UTC daily
  budgets/reset; circuit breaker 503/429/backoff cap/half-open probe/recovery/
  manual `resume`; skip-sleeping default false vs enabled; stale in-flight
  invalidation on model config update, atomic invalid patch, new model in next
  request body, runtime concurrency change; secret-free `getStatus`.
- `human-lifecycle.test.ts` — 10 tests: founder lifecycle/family determinism,
  role/age consistency, sex balance, lifespan derivation/range and stage
  helpers; aging/stage transitions/new-adult job assignment/retirement/old-age
  death/stats/bounded events; courtship → marriage (reciprocal spouse links,
  shared home, friend links), pregnancies only for married adult couples, no
  births/deaths in first 7 days; natural conception with saved paternal genome,
  mid-pregnancy snapshot restore, father dying before due birth, birth
  names/home/genome lineage/Mendelian alleles/mutation bounds/twins; child/teen
  school schedule (studying, never working) and elder retirement; old-age
  death cleanup, widowed spouse, home+job inheritance by adult child, fallback
  essential-role coverage; offline pause/timer-shift boundedness (60-day jump:
  no stats/entity changes, no backlog on resume); 60-day deterministic
  fast-forward stability (identical snapshots, population 25..68,
  births/deaths/marriages, generations ≥2, all age groups, home sync/capacity,
  essential roles staffed); mid-marriage/mid-childhood snapshot restore +
  human option validation; AI observation lifecycle fields and dead
  assigned-resident cleanup.
- `memory-relationships.test.ts` — 13 tests: memory recording/consolidation/
  capacity/forgetting/retrieval/bias/daily recall/AI summary/snapshot restore
  and place-rival weight effects; relationship initialization from static
  friends/family/housemates/co-workers, classification thresholds, capacity
  trimming, positive/negative interaction updates, friend/rival crossing,
  decay/pruning and deterministic social encounter appraisal
  (positive/conflict/help); live behavior (sad residents seek close friends,
  rival/memory place weights, natural marriage hook memories/spouse bonds,
  newborn fresh skills/memory/parent edges, death grief/emotion/edge cleanup,
  skill-based job succession); skills role mapping/founder determinism/newborn
  empty, age/genome/trait learning rates, diminishing returns/bounds, live
  work/study growth, teacher-bonus data path and high-skill work joy/anger
  effect; 1-day determinism, mid-state snapshot restore, AI observation/prompt
  fields, offline aging safety/determinism/extreme jumps, pure offline helpers
  and a 30-day small-town lab run (6 residents, 0 animals, sampleEvery 2400;
  invariants/bounds/evolution/health/perf/snapshot).
- `economy.test.ts` — 13 tests: deterministic initial wallets/accounts/prices/
  crops with conserved money; wages only for actual work ticks with skill
  scaling and no child/student pay; estate spouse→children→treasury and
  conserved birth gifts; parent allowance/child benefit/elder pension; home
  pantry vs tavern/bakery purchases, relief safety net and ale drinks; grocery
  errands/reserves/luxury and broke-resident no-op; crop weather/season growth,
  storm health, skill yield, fallback and long-run bounds; production
  input→output, missing-input pause, skill scaling and raw market delivery;
  shop restock/production reserve, price bounds, bounded export/import trade
  and conservation; full direct settlement conservation/counters; mid-day
  snapshot restore + deterministic continuation; identical fresh-run
  byte-identical economy/crops state; capped deterministic offline bounds with
  unchanged `TownStats`; 30-day small-town lab stability/performance/snapshot.
- `interiors-housing.test.ts` — 13 tests: visitor `enter`/`exit` validation order
  (proximity, unknown building, private/staff, closed hours, malformed payload,
  not inside, full capacity with resident overflow), success snapping/intent
  clear/stats, scoped `interior` events (no global broadcast spam), replicated
  `VisitorIndoor`, indoor movement ignored, exit to walkable door & movement
  restored, `VisitorInfo` unchanged; resident indoor occupancy + derived service
  usage (seats/beds/desks/counters), summary counts, overflow grace; home
  comfort sleep/rest energy/hygiene/joy effects, comfort formula monotonicity/
  crowding, tier capacities 4/6/8, clinic recovery & dirty public disgust;
  tavern seat full → home meal fallback; housing economy upgrade + furniture
  conserved transfers/stock/stats/memory/bounded summary, next-day table
  purchase, insufficient-savings no-op, cleaning/repair/public staffed
  maintenance, `conductShopping` furniture routing; human lifecycle tier
  capacity marriage destination/birth deferral/home-state preservation;
  mid-indoor snapshot restore + reconnect + deterministic continuation; fresh-run
  determinism across housing progression; AI `home`/`interiors` observations &
  directives indoors/outdoors; offline capped/deterministic/conserved/no stats/
  wallets unchanged + one treasury-funded overcrowded-home upgrade; 30-day
  small-town lab stability/invariants/snapshot bounds.
- `interaction.test.ts` — 17 tests: visitor profile funding/conservation/
  replication/reconnect no re-fund; talk validation failures + scoped events +
  no mutation + cooldowns; deterministic contextual Chinese dialogue for all 7
  topics (role/family/home/mood/needs/skill/memory/standing/quest/trade
  context, baker variation); talk effects on bond/memory/emotion/standing/stats
  + bond-cap eviction; `trade list` prices/stock/venues; public venue enter
  requirement/closed hours/proximity/payload errors/shop markup/market wholesale
  sell/conservation/production reserve/scoped events; inventory stack/total
  caps, insufficient funds/items, venue stock cap/cash limit; carpentry
  staff-only door trade open/closed/range; gift pantry transfer/bond/memory/
  joy/standing/no duplication + indoor gift; deterministic quest offers + list/
  accept board/giver/duplicate/abandon/unknown/too_far; meet/visit/tour progress
  via talk/enter distinct ids + turn-in validation/conserved reward; trade/gift/
  deliver progress + giver-first/treasury-fallback conserved payment; max active
  quests/day-2 offer regeneration/active persistence; snapshot restore
  mid-quest/trade/interior + reconnect + deterministic continuation; fresh-run
  deterministic scripted interaction (snapshots + dialogue/offers); offline
  profiles/quests preserved + capped deterministic bond decay + unchanged
  stats + conserved; 30-day small-town lab invariants incl. `invalidInteraction`
  0, conservation with visitor wallets, bounded snapshot/ms-per-tick.
- `lifecycle.test.ts` — join map/content/full state (command catalog expectation
  updated to `["enter","exit","move","quest","say","talk","trade"]`),
  viewRadius 192 and Infinity, multi-participant
  visibility, move/say commands & validation, collision at river, leave/reconnect
  without duplicate visitors, snapshot save/restore mid-day (no transient
  components, state equality, resumption, fresh-vs-restored tolerance),
  deterministic fresh runs, offline cap/clock/weather/no backlog burst.
- `evolution.test.ts` — 11 tests: founder genome determinism/diversity and
  diploid phenotype helpers; Mendelian recombination, mutation bounds/
  determinism, generation/lineage/parents, fertility-dependent litter size;
  controlled low-forage viability selection + offspring inheritance and a
  five-generation pure-selection shift of foraging; juvenile maturation/mating
  cooldown/pregnancy/average gestation/birth/event/stats, restored
  mid-pregnancy with paternal loci and juvenile following; old-age and
  starvation deaths/stats/events; forage consumption/clamp/weather regrowth;
  offline timer/forage pause; resident temperament genome determinism,
  trait/preferences/friend/emotion/need-decay influence and persistence;
  evolution content/replication join payloads; byte-identical fresh snapshots.
- `perf.test.ts` — 1000-tick default world run with error-free logs, full state
  (`<395_000` bytes after lifecycle/family/economy/interiors/interaction plus
  2.4 hazards/health/security components + content metadata and 2.5 expanded
  transient `TownAIStats`; measured **387,379 B**, ~7.6 KB headroom) and
  snapshot (`<400_000` bytes) size bounds, 200-resident max config sanity.
- `hazards-health-security.test.ts` (17 tests) — season/calendar cycle and
  day-1 weather stability; hazard schedule/grace/cooldown/window plus day-8
  flood crop/forage/market stress/temp band/live snapshot restore/expiry; pure
  hazard damage determinism and money conservation; heatwave shelter behavior;
  illness recovery/immunity/memory/stats; severe untreated illness death with
  conserved estate and staffed roles; clinic fee/treated/care/capacity/
  conservation; household contact transmission/bounded onsets; symptomatic
  rest/clinic behavior; guard coverage prevention and resolution emotion/
  relationship/memory effects; unresolved theft external-counterparty loss and
  `moneySupply` refresh; conservative offline hazards/health/security; AI
  observation fields; content payload metadata; deterministic forced
  hazard/illness/incident runs; 32-day small-town lab (16 residents, seasons/
  hazards/illnesses/recoveries/incidents/invariants/needs/emotions/snapshot
  bounds).
- `wellbeing.test.ts` — 7-day scaled regression (24 residents, no animals, Mon-Sun
  incl. weekend and rainy days): social/hygiene stay healthy, hunger/thirst/
  energy vary without saturating, rainy-day shelter venues (adults at
  tavern/library, students at library, children at home), activity coverage,
  multi-day determinism. First 7-day test has a test-only timeout bump from
  15s to 30s (passes ~8.5s alone; parallel full-suite CPU contention pushed it
  past 15s); assertions unchanged.
- `preferences-emotions.test.ts` — preference planning validity/variety/
  determinism for residents and all 11 animal species (incl. enriched biome/
  rest sets for `deep_forest`/`meadow`/`wetland`/`rock`/`orchard`); place-weight,
  meal venue and generic lunch choice; resident emotion appraisal (needs,
  weather, favorites, friends, crowding, predators, sensitivity, resting/
  washing); live-tree overrides for fear (home calm), disgust (wash), anger
  (avoid social/crowd), sadness (comfort); new-biome tile matching and
  preference-aware spawn distribution across deep forest/wetland/orchard/
  meadow; destination scoring for all new biomes + forest/grass/rest/buddies/
  weather cover/fear/crowding; favorite-prey/anger weighting, rest chance and
  cycles, animal emotion appraisal, calm-vs-fearful rabbit flee-radius
  integration; replication, snapshot save/restore, content payload
  (`biomeLabels`, new biomes) and AI observation/prompt checks.
- `construction.test.ts` (16 tests) — NPC need-driven house construction:
  demand/headroom/overcrowding/density triggers, legacy snapshot upgrade,
  deterministic reachable site start/07:00 timing/forage capacity clearing/
  `mapDelta`/carpenter preference, conserved treasury → market/carpentry
  payment and insufficient resources, density-only timber-kit import
  conservation, builder travel/work-window pause/completion/household move/
  interior/delta, deterministic subset household selection/pantry split
  (nuclear5, single-parent+4, orphan5, two-nuclear5 without bypassing
  `home-01`, spouse/courtship pair ties) and next house (`home-20`),
  dynamic-home AI/controller validation & preference weighting, active-site
  exclusion from non-builder brain destinations with dedicated builder branch,
  snapshot restore + offline freeze + determinism, `mapDelta` map
  copies/history category, and realtime `townTicks` labor scaling (see
  [docs/town-construction.md](town-construction.md)).
- `tests/town-sim.test.ts` (outside `tests/town/`, 7 tests) — CLI arg parsing/
  defaults/validation/usage/runner options; deterministic 1-day simulation with
  `residentLifecycle`/`society`/`economy` plus 2.4 `environment`/`health`/
  `security` summaries, `brainCounts`/`aiDirectives`/`aiStats` (`enabled: false`
  in the passive lab), trace meta/sample schema
  (including resident/society/lifecycle/health fields, `economy` summary,
  per-resident `wallet`), invariant counters/formatting (incl.
  `invalidEconomy`/`invalidCrops` and 2.4 `invalidHazards`/`invalidHealth`/
  `invalidSecurity`) and formatted day-line/summary output; zero-animal and
  non-dividing `sampleEvery` final-sample edge cases.
- `tests/town-autopilot.test.ts` (outside `tests/town/`, 10 tests) — town
  autopilot map/content parsing, navigation/regions/targets, bounded chat,
  CLI args/exit codes and live join/move/chat smoke; included by the
  `tests/town` path filter (part of the 25-file town test set / full 101-file,
  1014-test suite above).

## Limitations & future work

- **Building interiors & housing (2.2) limitations** (see
  [docs/town-interiors-housing.md](town-interiors-housing.md) §12): interiors are
  abstract single-space rooms (no per-room navigation/collision inside; room
  layouts are client/UI metadata) and visitor `enter`/`exit` only — no visitor
  movement indoors, no private-home invitations or owner/guest ACL beyond
  `private` denial, and no visitor entry to staff buildings. Residents are
  server-driven and ignore interior capacity/access for work/sleep (graceful
  overflow). Opening hours are one interval (`openMin`/`closeMin`, optional
  weekdaysOnly) with no holiday/seasonal schedules. Furniture is counts
  (beds/tables/decor) affecting comfort, not placed objects; upgrades consume
  coins + market timber (not furniture goods); no rent/upkeep/taxes; home
  repairs are household-paid (3 coins) to carpentry/treasury and public repairs
  are treasury-funded (2 coins) only when staffed; home ownership is household
  membership by `homeId` (state persists across inheritance; no deeds). Clinic
  supports recovery via rest/sleep energy bonus and 2.4 illness treatment; school
  desks/shop counters are informational service loads (not
  blocking); only tavern seats and bakery counters gate meals. Offline housing
  is a closed-form 7-day cap with no household purchases/wallet-paid upgrades
  and at most one treasury-funded overcrowded-home upgrade per advance, no
  events/`TownStats`. The `housing` summary is one event per day, deferred to
  the next tick if the shared 4-event budget was spent; under extreme event
  contention some upgrades may only be visible in stats/components. AI
  observations include compact summaries only; legacy worlds lacking
  `TownInteriors` get a lazily created fallback (first-tick lifecycle uses the
  8-capacity fallback). 2.2 content grew ~15 KB; 2.3 adds ~3 KB (58,411 B);
  2.4 adds ~3.3 KB (61,674 B); 2.5 adds no content metadata (still 61,674 B),
  first full state is **387,379 B** (2.4 387,171 B + 208 B expanded transient
  `TownAIStats`) under the 395,000 B perf ceiling with ~7.6 KB headroom
  (revisit the ceiling/trim labels before adding more content metadata).
- **Visitor interaction (2.3) limitations** (see
  [docs/town-interaction.md](town-interaction.md) §11): dialogue is
  deterministic templated Chinese from live resident state (7 fixed topics,
  ≤240 chars), not LLM-generated; free-form visitor `say` chat is not processed
  by residents and AI observations only expose interaction memories (via
  `memories.top`/`recent`/`important`) plus 2.5's compact
  `relationships.visitorBonds` (top 3) — no full visitor profile/quest block.
  Quests are 7 code-first
  templates with 3 deterministic daily offers, max 3 active, no branching
  story, no quest item rewards (coins/standing/bond only), no expiry and no
  abandon penalty; `visit_places`/`town_tour` share the distinct public-interior
  enter hook; daily offer refresh can persist offers before a later rejected
  action; if a giver dies, turn-in returns `giver_unavailable` (abandon still
  works); reward payment can be partial only if giver wallet and treasury are
  both exhausted (`paidCoins` reports actual). Trade has no haggling,
  commission fees, per-visitor reputation discounts, shopkeeper-presence
  requirement, order book or immediate price impact (stock/cash changes feed
  the next daily settlement); venue sell rejections avoid treasury subsidy/
  minting; `carpentry` trades only at its door because its interior is
  staff-only. Gifts transfer goods into the household pantry with no item-use/
  decoration effects. Visitor inventory (9/stack, 24 total, qty 1..20) has no
  equipment/consumption/crafting and visitor needs are not simulated. Standing
  only increases (first meetings, gifts, quests) with no negative/crime path.
  Bonds are directed resident→visitor (`ResidentVisitorBonds`, separate from
  `ResidentRelationships`, lazy-created, ≤8 edges; visitor key truncated to 24
  chars), decay offline only with a 14-day cap (no online daily decay), and
  interaction memories keep the visitor key in `summary` (not `residentIds`);
  multiple visitor profiles keyed by truncated visitor name could collide for
  long participant keys sharing a 24-char prefix. Initial visitor wallet is an
  external-counterparty grant (`externalBalance` may go negative); visitor
  entities are never deleted so profiles persist across disconnects. The 2.3
  dashboard interaction panels are implemented (visitor panel, resident 互动
  section, trade/gift/quest dialogs, indoor interaction bar; legacy fallback).
- **Seasons, hazards, health & security (2.4) limitations** (see
  [docs/town-hazards.md](town-hazards.md) §13): temperature and hazards are
  town-wide bands (not per-tile weather, microclimate or building physics); no
  snow weather kind or precipitation simulation; 4 hazard kinds with severity
  1–3/1–3 day windows; crop stress clamps at `CROP_HEALTH_FLOOR = 30` (no crop
  destruction); market spoilage affects only perishable stock (no coin
  movement). Offline hazards sync/expire only and start no new hazards or apply
  crop/forage/market stress. Illness is one active episode per resident;
  contagion is a daily probabilistic hash model across household/workplace/
  shared-indoor contacts (not individual pathogens or continuous exposure, no
  masks/ventilation); clinic treatment is capacity-limited to 3/day, requires
  a living doctor, uses a fixed 2-coin conserved fee or free civic care, and has
  no medicine good, clothing inventory or individual insulation; injury from
  accidents is direct `ResidentHealth` health loss (not full `injury` illness
  episode). Security incidents are abstract town events (no physical culprit/
  movement/jail); only unresolved theft moves money (to the external
  counterparty, conserved); offline security is bookkeeping-only with no money/
  injury movement. Minor health loss from accidents is not rolled into illness
  onset/healthcare systems beyond direct health decrement. 2.4 dashboard and
  observer UI are implemented (see above and `docs/town-hazards.md` §10).
- Remaining general gaps: individual carried resident inventory/item quality,
  predator attacks on residents beyond abstract `predator_sighting` incidents;
  dogs follow owners but do not herd or defend; chickens flee foxes/people with
  a small base radius but have no dedicated coop entity. Money, shopping, crop
  growth, livestock produce and workplace production are implemented by the 2.1
  economy (see its limitations below). Visitor interaction (2.3) adds the
  visitor-only inventory/gifts/conserved venue trade and quest rewards;
  residents still have no carried inventory.
- Preferences/emotions are deterministic appraisal approximations: favorites
  enter weighted choice/scoring rather than hard constraints; urgent
  needs/weather safety override them. Animals now have a satiety/vitals meter
  (`AnimalLifecycle.satiety`) and heritable genomes. Forage is local and
  conserved in `TownEcology` (64×64 soil cells + one rooted patch per tile,
  local grazing/decomposition/hydrology) with `TownForage` kept as the
  replicated per-biome summary; it is still tile/cluster granularity rather
  than individual blades/trees, has no wildfire ash/erosion/sediment loop, and
  predation remains a species-level hunt without carcasses, disease or
  detailed age-structured demography beyond maturity/elder/old-age (see
  [`docs/town-ecology.md`](town-ecology.md)).
  Human lifecycle now implements diploid resident inheritance (Mendelian +
  mutation), aging, courtship, opposite-sex marriage, pregnancy/birth,
  old-age death and home/job succession; memory/relationships/skills add
  bounded episodic memory, directed relationship edges and skill growth with
  behavior/AI effects. See the dedicated limitations below.
- **Human lifecycle limitations**: couples are opposite-sex only (no
  configurable pairing switch); no divorce, illness during pregnancy (2.4
  resident illness can kill), starvation/maternal mortality, stillbirth or
  fertility treatment — death causes are old age and severe untreated illness
  (widowed residents may remarry through the same courtship logic); wealth
  moves only through conserved birth gifts, daily allowances and estate
  inheritance (spouse → children → treasury; no wills/dowries/deeds) — no
  separate infancy stage (newborns are `child` role and follow the
  existing child school/play schedule immediately; no childcare need or parent
  escorting requirement); home ownership is occupancy-based (no deed registry:
  surviving spouse keeps the home, otherwise oldest adult child may move in
  when space allows, empty homes stay available to later marriage placement);
  names use the existing Chinese surname × given-name pools with uniqueness
  checked among living residents; initial AI assignment is resolved at service
  start (newborns stay behavior-tree driven unless assigned explicitly or via
  runtime `assign all`/`assignResidents("all")`; dead assigned residents are
  pruned safely on polling); offline
  evolution pauses human biology and shifts timers rather than running an
  online-equivalent closed form; population can drift below the initial target
  over long horizons (60-day lab ended at 45 residents, bounded by housing/cap
  with no extinction or explosion).
- **Memory/relationships/skills limitations**: memories are structured episodic
  records with derived summaries (no generative free-text diary or memory
  replay scene; only major events persist a short `summary` string); social
  encounter partner selection still uses the existing deterministic first
  nearby resident (dynamic rankings affect place choice, sadness comfort,
  rival/memory weighting and appraisal, not a dedicated target picker);
  conflict/help outcomes are compact deterministic approximations and conflicts
  are rare in default runs (40 over 30 days) though rivalry/conflict edges and
  memories do form and fade; skills affect work satisfaction, teaching bonus,
  care grief mitigation, social encounter outcomes, job succession
  preference/aptitude and 2.1 wage/production/harvest quality, but there is no
  task-completion speed or item-quality system; memory/relationship caps
  (24/24) use retention-score eviction (evicted entries are forgotten rather
  than summarized into coarser long-term facts beyond periodic consolidation);
  offline social aging is simplified to capped 120-day loops with one
  reflection memory and increments no cumulative `TownStats`; persisted
  memory/relationship/skill components grow snapshots (1.7 pre-economy:
  397,817 B at 5 days and 504,405 B at 30 days vs ~276 KB/241 KB for 1.6;
  2.1 raises these to 416,784 B / 526,593 B), though 24-memory/24-edge caps and
  integer skill bounds keep growth sub-linear over time; no legacy snapshot
  conversion layer is kept (additive components are lazily created and new
  stats default to zero); the memory/relationship/skill, economy,
  2.2 interiors/housing, 2.3 interaction and 2.4 hazards/health/security UI all
  render in the dashboard/observer (see above and 4.1).
- **Economy limitations**: shared household pantry keyed by `homeId` (no
  individual resident carried food inventory, household pantry spoilage,
  quality or theft; 2.4 adds perishable market stock spoilage and unresolved
  security theft losses; wallets are individual and only move via transfers/
  gifts/allowances/estates/clinic fees/unresolved theft);
  one town-wide reference price per good with a +1 shop markup, bounded ±1/day —
  no per-venue auctions, haggling, commission or debt/credit/interest or
  supply-chain routing (visitor trade uses the same wholesale/retail formulas
  and next-day adjustment); flat 15% income tax, fixed daily wages/levies/pensions/benefits/
  allowances/dividends and only partial pay when both employer and treasury
  are empty; safety-net relief is in-kind (no venue stock decrement, no money
  mint, no negative wallets; `reliefSpent` counts only affordable 1-coin
  treasury→venue transfers) and is a non-trivial share of meals in long runs
  (~8% of meals in the default 5-day lab, ~18% in 30 days as aging/non-working
  households grow); external caravan trade is once-daily, symmetric at
  wholesale, capped at 6 units/good, 80 value/side and net outflow 20
  coins/day — a stabilizing bound, not a trade simulation; luxury goods can
  sit near price bounds when supply exceeds low demand; only the 15 listed
  `TownStats` economy flows have dedicated counters (public wages/pensions/
  benefits/dividends are accounted in the ledger/accounts and `moneySupply`
  always conserves exactly); offline economy is capped at 3 whole days of
  simplified crops/production/pantry consumption with wages/taxes/prices/
  trade/events/`TownStats` frozen; crop seasons are the 4-season growth/yield
  factor with 2.4 hazard stress/market spoilage applied by `hazardsSystem`
  (no crop destruction); recipes are fixed
  code-first data with batch caps (14) and stock caps, no production quality
  tiers.
- Residents/animals do not collide with each other (they may overlap at doors
  or while socializing); visitors collide with terrain/buildings only.
- Schedules are 24-hour game days expressed in game minutes. The default
  `TOWN_TICKS_PER_DAY=2400` compresses a day to 120 s at 20 tps for fast labs;
  `TOWN_TICKS_PER_DAY=1728000` with `TICK_RATE=20` runs 1:1 real time (24 h
  day) with 20 Hz updates. Movement remains per game time (~0.95 tiles per
  legacy tick = ~1.58 tiles per game minute), so at 1:1 real time crossing the
  128×128 map takes tens of real minutes and AI plan steps (kept as operational
  ticks, e.g. 60 ticks = 3 s real at 20 tps) may be shorter than travel —
  operators can raise `TOWN_AI_PLAN_STEP_TICKS` or use more game-time-scaled
  AI scheduling. `scripts/town-autopilot.ts` still uses a legacy-step
  deceleration heuristic (`TOWN_VISITOR_STEP = 0.7`); it still steers and
  arrives at 1:1 scale but approaches the final ~0.7 tile slowly. Weekend
  behavior is modeled via role weekend shifts/school off; no holiday calendar.
- **Time-scale limitations**: snapshots do not embed `TOWN_TICKS_PER_DAY`;
  restore with the same env value (changing it changes day length/aging/due
  semantics). The clock/day/minute and tick counters are safe integers for many
  simulated years at 1,728,000 ticks/day, and realtime runs still execute every
  system on every tick (CPU cost scales with ticks, so prefer default 2400 for
  long fast-forward labs and `TOWN_TICKS_PER_DAY=2400` for deterministic test
  fixtures). Operational timers listed in §Time-scale decoupling deliberately do
  not stretch with game time; they are rate limits/write cadences and should
  stay short at real time. `scripts/town-sim.ts` defaults `--sample-every 120`
  ticks, so realtime-scale lab runs need a much larger `--sample-every` to keep
  trace sizes practical. Client/human displays derive days/hours from
  `content.ticksPerDay` and fall back to 2400 on legacy servers.
- **External AI / deeper LLM (2.5) limitations** (see
  [docs/town-llm.md](town-llm.md) §11): runtime `ai` control requires a running
  `TownAIService`, created only when `TOWN_AI_BASE_URL` is configured at server
  startup; no game-protocol path can supply a new base URL/API key (`set`
  rejects `baseUrl`/`apiKey`/`enabled`; `reload` only reads server-side
  env/env file). Budgets and circuit breaker state are wall-clock/in-memory per
  service process; restart resets counters/budgets/circuit and stats. The daily
  budget uses UTC date from injected `now()` (not in-game day). Plan steps are
  duration-based in operational simulation ticks (not game-time scaled by `TOWN_TICKS_PER_DAY`); there is no explicit early-completion
  detector (validation failures skip immediately). `ResidentAIPlan` is
  transient (not persisted) and replicated for observability; snapshot restore
  drops plan progress while preserving the current directive until expiry. Plan
  acceptance validates every step target, but future/closed venue semantics are
  not treated as invalid targets (only known place/resident checks; runtime
  invalidation uses the same target rules each advance). No price/cost
  estimation is included (tokens are tracked raw); no new actions were added
  (still the 9 existing actions); `skipSleeping` defaults off to preserve
  legacy behavior; observation is bounded (≤12,000 chars, 50-resident baseline
  ~4.1 KB) and can approach the ceiling only with maximal memory/bond/venue
  data. Prompt/response caching and hard per-request cost limits are still not
  implemented. AI-dependent state (`TownAIStats`, `ResidentAIPlan`) is
  transient; directives are persisted with absolute tick expiry. Runtime
  switching of residents is admin-only via `ai` (RBAC) or programmatic API,
  still bound to a service configured at startup. Requests always send
  `user-agent: persistent-world-server/0.1` and a stable per-resident
  `x-opencode-session` header; `TOWN_AI_REASONING_EFFORT` is optional and
  omitted unless configured (useful for gateway endpoints that otherwise spend
  `max_tokens` on reasoning).
- Offline evolution is coarse and deliberately conservative: clock/weather
  advance and expired directives are cleared, while needs/positions, human
  aging/courtship/birth/death, animal aging/satiety/reproduction, deaths and
  forage regrowth pause; human/animal pregnancy/cooldown/courtship timers are
  shifted to the resume tick, `TownDemography.lastLifecycleDay` is aligned to
  the resume clock, and `TownForage.lastRegrowthDay` is set to the new day so
  no offline backlog births/regrowth/explosions occur. Memory/relationship/
  skill aging runs as simplified closed-form daily passes for full elapsed days
  capped at 120 days (one reflection memory per resident, no events/stats);
  economy offline runs capped 3-day simplified crops/production/pantry
  consumption with no wages/taxes/prices/trade/events/`TownStats` and resume
  markers (`lastSettledDay`/`lastGrowthDay`) aligned to the new day; housing
  offline runs capped 7-day decay/cleaning and at most one treasury-funded
  overcrowded-home upgrade (no wallets/events/`TownStats`, `lastDailyDay`
  aligned); interaction offline preserves visitor profiles/quests untouched and
  decays resident→visitor bonds by elapsed days capped at 14 (no
  events/`TownStats`); 2.4 hazards offline sync/expire cleared windows only (no
  new hazards/stress), health offline is capped at 3 days with recovery/
  limited drain and no deaths/new onsets/stats/events, and security offline is
  capped at 3 days of abstract finalization/rolls with no money/injury
  movement/stats/events. Full online-vs-offline parity is not expected. Snapshot
  portability
  requires the same seed/count/mutationRate/human configuration.
- Map layout is an authored 128×128 plan with named regions; only terrain
  scatter/texture variation is seed-driven. The rich map increases the join map
  payload to ~51.9 KB (raw 16,384-code array + legend labels/zh + 17-region
  metadata); combined with genomes/lifecycles/forage/society components, first
  full state was ~294 KB before 1.6 and ~310,026 B after 1.6; with 2.1
  economy/crops components + content metadata it is ~354,983 B; with 2.2
  interiors/housing components + content metadata it is 375,192 B; with 2.3
  interaction components + content metadata it is 378,572 B; with 2.4
  hazards/health/security components + content metadata it is 387,171 B; with
  2.5 it is **387,379 B** (+208 B expanded transient `TownAIStats`; perf-test
  ceiling 395,000 B, content 61,674 B); snapshots measured 5-day
  397,817 B / 30-day 504,405 B after 1.7, 416,784 B / 526,593 B after 2.1,
  418,938 B / 518,887 B after 2.2, 419,304 B / 519,253 B after 2.3, and
  425,201 B / 525,162 B after 2.4/2.5 (2.5 adds no persisted state; pre-1.6
  fresh ~205.6 KB); no RLE is used. Region
  metadata rectangles are coarse bounding boxes (not per-tile masks) and can
  intentionally overlap for nested sub-regions; the Orchard/Hilltop/East Meadow
  sub-areas sit inside or beside larger woods regions.
- New biomes are implemented as tile codes + habitat/scoring/preference rules;
  there are no separate 3D terrain layers, elevation model, or per-tile
  harvestable resources in the sim (rock is walkable slow terrain with cover
  0.3; trails are fast travel tiles that are not biome preferences; crops are
  the 16 aggregate `TownCrops` plots).
- The headless town lab lives in `scripts/town-sim.ts` (see Headless
  simulation lab below); the web dashboard lives in `clients/town/index.html`
  and the observer (`clients/observer/index.html`) replays or live-follows town
  traces; `createTownGame`, planners, map payloads, systems, economy/interaction/
  hazards/health/security helpers and AI service are exported for them.
- **Roadmap status**: all Phase 2 items 2.1 economy, 2.2 interiors & housing,
  2.3 visitor interaction (backend + dashboard UI), 2.4 seasons/hazards/
  health/security (backend + observer UI + dashboard UI), **2.5 deeper LLM
  integration** (`docs/town-llm.md`) and Phase 4.1 town interactive web
  gameplay are implemented and verified; final docs/validation are merged
  (no pending feature lanes). Optional follow-ups:
  room-level movement, invited home visits/ownership deeds, more public service
  gating; visitor needs/consumption/crafting, full AI observation visitor
  block, haggling/reputation discounts, shopkeeper presence, online bond decay,
  quest item rewards; durable AI service budget/circuit state across restarts,
  prompt/response caching, provider cost estimation, and richer early plan
  completion detection.

## Headless simulation lab

`scripts/town-sim.ts` runs the real town game definition on `WorldServer`
without sockets for N simulated days, printing per-day and overall metrics and
optionally streaming a JSONL trace. It builds an isolated configuration via
`createTownGame({ seed, residentCount, wildlifeCount, domesticCount,
mutationRate })` (mutationRate defaults to `DEFAULT_TOWN_MUTATION_RATE=0.05`;
human lifecycle uses `DEFAULT_TOWN_HUMAN_LIFECYCLE` — no human-timing CLI flags),
so `TOWN_*` environment variables do not affect the run. One silent observer
participant (`town-sim-observer`) is attached to capture emitted events and to
verify the join `map`/`content` payloads; the observer spawns one `visitor`
entity at the plaza (included in entity counts and snapshots; `onJoin` creates
its `VisitorProfile`/`VisitorQuests` and funds the conserved 30-coin initial
wallet from `externalBalance -= 30`) and uses AOI
radius 0 so per-tick observer frames stay small while metrics are read directly
from the world. The observer issues no interaction commands and scoped
`dialogue`/`trade`/`quest` events never reach it, so all visitor stat counters
stay 0 in default lab runs.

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
| `--days` | `1..365`, default `3` | Simulated days (live `TOWN_TICKS_PER_DAY` ticks/day; default 2400 at 20 tps; env override supported) |
| `--residents` | `1..200`, default `50` | `residentCount` passed to `createTownGame` |
| `--wildlife` | `0..400`, default `100` | `wildlifeCount` passed to `createTownGame` |
| `--domestic` | `0..300`, default `60` | `domesticCount` passed to `createTownGame` |
| `--seed` | non-negative safe integer, default `DEFAULT_TOWN_SEED` (`0x70a1d0`) | Map scatter, names, routines, weather, founder spawns/genomes |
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
  `domestic`, `wildBySpecies`, `domesticBySpecies`, `ageClasses` +
  `ageClassesBySpecies`, `generations` `{min,max,mean,maxGeneration,counts}`,
  `phenotypes` `{overall,wild,domestic: per-locus avg/min/max, bySpecies:
  per-locus avg}`), `animalsMinMax` (per-tick min/max totals/wildlife/domestic
  across all days), `forage` `{totalBiomass,totalCapacity,pools}`,
  `residentTemperament` `{avg,min,max}` per resident locus.
- `residentLifecycle`: final human summary `{ population, ageGroups
  {child,teen,adult,elder}, sex {male,female}, generations {min,max,mean,
  maxGeneration,counts}, households, couples, pregnancies, occupations,
  targetOccupations, missingWorkerRoles }`.
- `society`: final memory/relationship/skill summary `{ memories {total,
  avgPerResident, maxPerResident, capacity, avgImportance, kinds},
  relationships {edges, avgPerResident, maxPerResident, maxEdges,
  avgAffection, avgTrust, avgFamiliarity, avgConflict, friends, closeFriends,
  rivals}, skills {avgBySkill, topSkills, avgRoleSkill, avgSocial, avgLearning,
  maxLevel}, stats {memoriesRecorded, memoriesForgotten, friendshipsFormed,
  conflicts, skillLevelUps, relationshipEdgesFormed,
  relationshipEdgesPruned} }`.
- `economy`: final `TownEconomySummary` `{ moneySupply, totalMoney,
  initialMoney, conserved, accounts {residents, visitors, market, workplaces,
  treasury, external}, wallets {total, avg, median, min, max, zero}, prices,
  priceIndex
  (mean price/basePrice across 14 goods), stocks (town total per good: market +
  workplaces), householdsFood (food units in all pantries), crops {plots,
  growing, ripe, fallow, byCrop, avgGrowth, avgHealth} }`.
- `interiors`: final `TownInteriorSummary` `{ buildings, homes, publicBuildings,
  residentsIndoor, visitorsIndoor, residentsAtHome, residentsInPublic,
  visitorsAtHome, visitorsInPublic, occupiedHomes, overcrowdedHomes, avgTier,
  tiers {"1","2","3"}, avgHomeComfort, avgHomeCleanliness, avgHomeCondition,
  avgPublicComfort, avgPublicCleanliness, avgPublicCondition, furniture
  {beds,tables,decor}, serviceUsage {tavernSeats, tavernSeatCapacity,
  clinicBeds, clinicBedCapacity, schoolDesks, schoolDeskCapacity, shopCounters,
  shopCounterCapacity} }`.
- `interaction`: final `TownInteractionSummary` `{ visitors, visitorWallets,
  inventoryUnits, bonds, activeQuests, offers }` (also on observations, day
  metrics and trace samples).
- `environment`: final `TownEnvironmentSummary` `{ season, year, dayOfSeason,
  temperature, temperatureBand, hazard {kind, severity, startDay, endDay} |
  null, hazardsStarted, hazardDays }` (also on observations/day metrics/trace).
- `health`: final `TownHealthSummary` `{ avgHealth, minHealth, maxHealth,
  avgImmunity, sick, symptomatic, incubating, illnesses, recoveries,
  illnessDeaths, clinicVisits }` (also on observations/day metrics/trace).
- `security`: final `TownSecuritySummary` `{ level, activeIncident,
  lastIncident, lastIncidentDay, cooldownUntilDay, patrols, incidents,
  resolved, prevented }` (incident views carry full `SecurityIncident` fields;
  also on observations/day metrics/trace).
- Final world `stats` (full `TownStats`: animal + human + society + 37 additive
  counters: 15 economy + 5 interiors/housing + 7 visitor interaction + 10
  hazards/health/security).
- Needs at the end of the final day: `needs: { avg, min, max }` per need
  (`hunger`, `thirst`, `energy`, `social`, `hygiene`).
- `activityCounts` (all 14 activity codes including `building` summed across all day observations),
  `activitiesSeen`, `events`, `totalEvents`, `needs`, `emotions` (final
  avg/min/max for fear/joy/anger/sadness/disgust across residents),
  `invariants`.
- `events` counts emitted `chat`, `town-day`, `town-phase`, `town-weather`,
  `town-season`, `town-hazard` and `town-event.<kind>` (`work`, `meal`,
  `social`, `shelter`, `hunt`, `birth`, `death`, `marriage`, `resident-aged`,
  `resident-born`, `resident-died`, `relationship`, `wage`, `harvest`,
  `production`, `trade`, `purchase`, `housing`, `hazard`, `illness`, `clinic`,
  `security`, `incident`; `town-event.housing` is initialized to 0 even when
  none fire) captured from the observer (join `map`/`content` are excluded and
  reported in `observer`; scoped `interior`/`dialogue`/`trade`/`quest`/`ai`
  events are not broadcast to the observer; the lab observer issues no
  interaction commands, so interaction event/stat counts are 0).
  Counts are **emitted** events (subject to cooldowns and the per-tick budget),
  not raw state transitions; `TownStats` carries the exact cumulative counters
  (human births/deaths/marriages, animal births/deaths, society, economy,
  interiors/housing, visitor interaction and hazards/health/security flows).
- `invariants`: checked at every observation (initial, sampled, day-end):
  `samples`, `missingTransforms`, `outOfBounds`, `unwalkableResidents`,
  `unwalkableAnimals`, `invalidNeeds`, `residentCountMismatch` (live residents
  vs `TownStats.residents`; configured count is no longer fixed),
  `residentCountOverCap`, `invalidResidentLifecycles`, `speciesOverBase` (now:
  exceeds the hard per-species cap `ceil(baseAllocation*1.35)`),
  `animalCountOverBase` (exceeds the hard global cap `floor/round initial
  total*1.35`), `invalidGenomes`, `invalidLifecycles`, `invalidForage`,
  `invalidMemory`, `memoryOverCapacity`, `invalidRelationships`,
  `relationshipOverCapacity`, `relationshipsWithDeadEdges`, `invalidSkills`,
  `invalidEconomy` (missing/bad accounts, negative/non-integer wallets/cash,
  price out of bounds, negative stock, `moneySupply` mismatch or broken
  conservation), `invalidCrops` (missing/empty crops, duplicate/invalid id,
  bad tile/range/stage consistency, plot not on a farmland tile),
  `invalidInteriors` (missing/malformed `TownInteriors`, missing interior ids,
  out-of-range cleanliness/condition/comfort/tier/furniture, bad public tier),
  `homeOverCapacity` (living residents > home tier capacity),
  `visitorsIndoorInvalid` (`VisitorIndoor` referencing an unknown building, bad
  `enteredTick`, missing/non-door transform or unwalkable tile), and
  `invalidInteraction` (every `VisitorInfo` has `VisitorProfile`/`VisitorQuests`;
  wallet/standing/totals/counters valid integers/non-negative, standing 0..100;
  inventory valid GoodIds positive integers ≤9 per stack and ≤24 total; quest
  offers/active ≤3, active progress integer 0..target, non-negative rewards,
  unique active ids; resident bonds ≤8 edges with unique non-empty keys and
  0..100 familiarity/trust/affection, non-negative gifts/talkCount/lastTick),
  `invalidHazards` (missing `TownHazards`, bad season/date/temperature/band or
  hazard window, expired active hazard), `invalidHealth` (missing `TownHealth`/
  `ResidentHealth`, out-of-range health/immunity, invalid illness timeline/
  treatment fields), `invalidSecurity` (missing `TownSecurity`, bad level/
  incident fields/status, impossible resolved/prevented counters), and `ok`
  (true when every violation is zero, incl. `invalidEconomy`/`invalidCrops`/
  `invalidInteriors`/`homeOverCapacity`/`visitorsIndoorInvalid`/
  `invalidInteraction`/`invalidHazards`/`invalidHealth`/`invalidSecurity`).
  Violations are reported, not thrown.
- `observer`: `{ participantKey, visitorEntityId, mapSeen, contentSeen,
  mapBytes, contentBytes }`.
- `daysMetrics`: one `TownDayMetrics` per day:
  - `day`, `weekday` (0=Mon), `weekend`, `startTick`, `endTick`
    (`day * TOWN_TICKS_PER_DAY`; end-of-day state is tick 00:00 at the start of the next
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
    count; `ResidentAIPlan` progress is transient), `aiStats` (full expanded
    `TownAIStats` copy: `enabled, paused, model, assigned, requests,
    totalRequests, ok, invalid, errors, fallbacks, skipped, rateLimited,
    planSteps, planCompletions, promptTokens, completionTokens, totalTokens,
    avgLatencyMs, circuitState, consecutiveFailures`), `stats` (`TownStats`
    copy),
    `economy` (end-of-day `TownEconomySummary`; same shape as summary
    `economy`), `interiors` (end-of-day `TownInteriorSummary`; same shape as
    summary `interiors`), `interaction` (end-of-day `TownInteractionSummary`;
    same shape as summary `interaction`), `environment`/`health`/`security`
    (end-of-day 2.4 summaries; same shapes as summary).
  - `animals`: end-of-day `total`/`wildlife`/`domestic` +
    `wildBySpecies`/`domesticBySpecies` (all 11 species keys present, zeros
    included), `ageClasses`/`ageClassesBySpecies`, `generations`,
    `phenotypes`, plus per-tick `minTotal`/`maxTotal`, `minWildlife`/
    `maxWildlife`, `minDomestic`/`maxDomestic`. End-of-day `forage`,
    `residentTemperament`, `residentLifecycle`, `society`, `economy`,
    `interiors`, `interaction`, `environment`, `health` and `security`
    summaries; `stats` includes all `TownStats`
    counters (animal evolution counters, human `residentBirths`/`residentDeaths`/
    `residentOldAgeDeaths`/`marriages`/`residentMaxGeneration`, society
    counters, 15 economy counters, 5 interiors/housing counters, 7 visitor
    interaction counters and 10 2.4 hazards/health/security counters).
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
  "map": { /* exact join `map` payload (~51.9 KB for 128x128): tiles, buildings, pois, regions, ... */ }
}

// sample
{
  "type": "sample", "sampleIndex": 0, "tick": 0, "day": 1,
  "minuteOfDay": 0, "timeOfDay": "00:00", "phase": "night", "weekday": 0,
  "weather": "clear",
  "season": "spring", "year": 1, "dayOfSeason": 1,
  "temperature": 14, "temperatureBand": "cool", "hazard": null,
  "healthAvg": 100, "sickCount": 0, "securityLevel": 70, "activeIncidentKind": null,
  "counts": { "world": 1, "resident": 50, "visitor": 1, "deer": 22, ... },
  "animalCounts": {
    "total": 160, "wildlife": 100, "domestic": 60,
    "wildBySpecies": { "deer": 22, "rabbit": 34, "fox": 10, "wolf": 6, "bird": 28 },
    "domesticBySpecies": { "dog": 10, "cat": 14, "cow": 8, "sheep": 12, "chicken": 12, "horse": 4 },
    "ageClasses": { "juvenile": 0, "adult": 160, "elder": 0 },
    "ageClassesBySpecies": { "deer": { "juvenile": 0, "adult": 22, "elder": 0 }, ... },
    "generations": { "min": 0, "max": 0, "mean": 0, "maxGeneration": 0, "counts": { "0": 160 } },
    "phenotypes": {
      "overall": { "speed": { "avg": 0.5, "min": 0.1, "max": 0.9 }, ... },
      "wild": { ... }, "domestic": { ... }, "bySpecies": { "rabbit": { "foraging": 0.5, ... }, ... }
    }
  },
  "activityCounts": { "sleeping": 50, "eating": 0, ... /* all 14 codes incl. building */ },
  "brainCounts": { "bt": 50, "ai": 0 }, "aiDirectives": 0,
  "needsAvg": { "hunger": 82, "thirst": 80, "energy": 92, "social": 70, "hygiene": 88 },
  "emotionsAvg": { "fear": 12, "joy": 48, "anger": 10, "sadness": 9, "disgust": 8 },
  "entityTotal": 212,
  "stats": { "residents": 50, "wildlife": 100, "domestic": 60, "hunts": 0, "socialEncounters": 0, "meals": 0, "births": 0, "naturalDeaths": 0, "starvationDeaths": 0, "oldAgeDeaths": 0, "maxGeneration": 0, "residentBirths": 0, "residentDeaths": 0, "residentOldAgeDeaths": 0, "marriages": 0, "residentMaxGeneration": 0, "memoriesRecorded": 0, "memoriesForgotten": 0, "friendshipsFormed": 0, "conflicts": 0, "skillLevelUps": 0, "relationshipEdgesFormed": 0, "relationshipEdgesPruned": 0, "moneySupply": 2727, "wagesPaid": 0, "taxesCollected": 0, "subsidiesPaid": 0, "reliefSpent": 0, "purchases": 0, "retailSpent": 0, "mealsHome": 0, "mealsPurchased": 0, "mealsRelief": 0, "cropsHarvested": 0, "goodsProduced": 0, "goodsConsumed": 0, "tradeImports": 0, "tradeExports": 0, "interiorVisits": 0, "homeUpgrades": 0, "furnitureBought": 0, "homeCleanings": 0, "homeRepairs": 0, "visitorTalks": 0, "visitorTrades": 0, "visitorGifts": 0, "visitorQuestsAccepted": 0, "visitorQuestsCompleted": 0, "visitorCoinsSpent": 0, "visitorCoinsEarned": 0, "hazards": 0, "hazardDays": 0, "illnesses": 0, "recoveries": 0, "illnessDeaths": 0, "clinicVisits": 0, "incidents": 0, "incidentsResolved": 0, "incidentsPrevented": 0, "patrols": 0 },
  "forage": { "totalBiomass": 7148.3, "totalCapacity": 10997.4, "pools": { ... } },
  "residentTemperamentAvg": { "fearfulness": 0.5, "sociability": 0.5, "diligence": 0.5, "curiosity": 0.5, "metabolism": 0.5 },
  "residentLifecycle": { "population": 50, "ageGroups": { "child": 5, "teen": 6, "adult": 33, "elder": 6 }, "sex": { "male": 26, "female": 24 }, "generations": { "min": 0, "max": 0, "mean": 0, "maxGeneration": 0, "counts": { "0": 50 } }, "households": 18, "couples": 0, "pregnancies": 0, "occupations": { ... }, "targetOccupations": { ... }, "missingWorkerRoles": [] },
  "society": {
    "memories": { "total": 0, "avgPerResident": 0, "maxPerResident": 0, "capacity": 24, "avgImportance": 0, "kinds": {} },
    "relationships": { "edges": ..., "avgPerResident": ..., "maxPerResident": ..., "maxEdges": 24, "avgAffection": ..., "avgTrust": ..., "avgFamiliarity": ..., "avgConflict": ..., "friends": ..., "closeFriends": ..., "rivals": ... },
    "skills": { "avgBySkill": { ... }, "topSkills": [ ... ], "avgRoleSkill": ..., "avgSocial": ..., "avgLearning": ..., "maxLevel": ... },
    "stats": { "memoriesRecorded": 0, "memoriesForgotten": 0, "friendshipsFormed": 0, "conflicts": 0, "skillLevelUps": 0, "relationshipEdgesFormed": 0, "relationshipEdgesPruned": 0 }
  },
  "economy": {
    "moneySupply": 2727, "totalMoney": 2697, "initialMoney": 2697, "conserved": true,
    "accounts": { "residents": 747, "visitors": 30, "market": 500, "workplaces": 650, "treasury": 800, "external": -30 },
    "wallets": { "total": 747, "avg": 14.94, "median": ..., "min": ..., "max": ..., "zero": 0 },
    "prices": { "grain": 2, "flour": 2, "vegetables": 2, "eggs": 2, "milk": 2, "wool": 2,
                "fish": 2, "bread": 2, "meal": 3, "ale": 3, "cloth": 3, "clothes": 6,
                "timber": 2, "furniture": 8 },
    "priceIndex": 1, "stocks": { ... }, "householdsFood": ...,
    "crops": { "plots": 16, "growing": 16, "ripe": 0, "fallow": 0, "byCrop": { "wheat": 8, "vegetables": 8 }, "avgGrowth": ..., "avgHealth": 100 }
  },
  "interiors": {
    "buildings": 33, "homes": 18, "publicBuildings": 15,
    "residentsIndoor": 50, "visitorsIndoor": 0,
    "residentsAtHome": 50, "residentsInPublic": 0,
    "visitorsAtHome": 0, "visitorsInPublic": 0,
    "occupiedHomes": 18, "overcrowdedHomes": 0,
    "avgTier": 1, "tiers": { "1": 18, "2": 0, "3": 0 },
    "avgHomeComfort": ..., "avgHomeCleanliness": ..., "avgHomeCondition": ...,
    "avgPublicComfort": ..., "avgPublicCleanliness": ..., "avgPublicCondition": ...,
    "furniture": { "beds": ..., "tables": 18, "decor": 0 },
    "serviceUsage": { "tavernSeats": 0, "tavernSeatCapacity": 14,
      "clinicBeds": 0, "clinicBedCapacity": 3, "schoolDesks": 0,
      "schoolDeskCapacity": 20, "shopCounters": 0, "shopCounterCapacity": 3 }
  },
  "interaction": { "visitors": 1, "visitorWallets": 30, "inventoryUnits": 0, "bonds": 0, "activeQuests": 0, "offers": 0 },
  "environment": { "season": "spring", "year": 1, "dayOfSeason": 1, "temperature": 14, "temperatureBand": "cool", "hazard": null, "hazardsStarted": 0, "hazardDays": 0 },
  "health": { "avgHealth": 100, "minHealth": 100, "maxHealth": 100, "avgImmunity": ..., "sick": 0, "symptomatic": 0, "incubating": 0, "illnesses": 0, "recoveries": 0, "illnessDeaths": 0, "clinicVisits": 0 },
  "security": { "level": 70, "activeIncident": null, "lastIncident": null, "lastIncidentDay": 0, "cooldownUntilDay": 0, "patrols": 0, "incidents": 0, "resolved": 0, "prevented": 0 },
  "msPerTick": 0,
  "residents": [
    { "id": "r01", "name": "...", "role": "farmer", "ageGroup": "adult", "sex": "female",
      "ageDays": ..., "generation": 0, "spouseId": null, "childrenCount": 0,
      "activity": "sleeping", "goal": "sleep", "brain": "bt", "placeId": "home-01", "indoor": true,
      "needs": { "hunger": 82, "thirst": 80, "energy": 92, "social": 70, "hygiene": 88 },
      "emotions": { "fear": 8, "joy": 52, "anger": 9, "sadness": 7, "disgust": 6 },
      "memoryCount": 0, "relationshipCount": ..., "friendCount": ..., "rivalCount": 0,
      "avgAffection": ..., "avgTrust": ..., "topSkill": ..., "roleSkill": ...,
      "socialSkill": ..., "wallet": 14, "health": 100, "immunity": 45,
      "illnessKind": null, "illnessSeverity": 0, "illnessTreated": false,
      "symptomatic": false, "x": 6.5, "y": 8.5 }
  ]
}
```

Samples are recorded at tick `0`, every `sampleEveryTicks` ticks, and at the
final tick if it was not already recorded:
`1 + floor(totalTicks / sampleEveryTicks) + (totalTicks % sampleEveryTicks !== 0 ? 1 : 0)`
sample lines (e.g. 21 samples for 1 day at 120; 61 for 3 days). Each sample
contains a compact resident array (`id`, `name`, `role`, `ageGroup`, `sex`,
`ageDays`, `generation`, `spouseId`, `childrenCount`, `activity`, `goal`,
`brain`, `placeId`, `indoor`, `needs`, `emotions`, `memoryCount`,
`relationshipCount`, `friendCount`, `rivalCount`, `avgAffection`, `avgTrust`,
`topSkill`, `roleSkill`, `socialSkill`, `wallet`, `health`, `immunity`,
`illnessKind`, `illnessSeverity`, `illnessTreated`, `symptomatic`, `x`, `y`),
`emotionsAvg`, `animalCounts` with species/age/generation/phenotype summaries,
`forage` pool summary, `residentTemperamentAvg`, `residentLifecycle`,
`society`, `economy`, `interiors`, `interaction`, `environment`, `health` and
`security`; 1-day default traces are larger than before
because of the
rich 128×128 meta map (~51.9 KB), extra preference/emotion/lifecycle/society
fields, economy/interiors/interaction/2.4 summary/wallet/health fields and
genome/lifecycle/phenotype
metrics (still practical). `counts`, `animalCounts`, `needsAvg`, `emotionsAvg`,
`stats`, `forage`, `residentLifecycle`, `society`, `economy`, `interiors`,
`interaction`, `environment`, `health` and `security` are enough for aggregate
analysis without reading the resident
array. At tick 0 the observer's initial 30-coin grant is already reflected
(`accounts.visitors = 30`, `external = -30`, `moneySupply = 2727`, total 2697).

### Determinism

The simulation uses no wall-clock time or `Math.random`; with the same options
and seed, two runs produce identical day metrics (ignoring `elapsedMs` /
`msPerTick`), identical summary fields (ignoring `elapsedMs`, `msPerTick`,
`snapshotMs`, `tracePath`, `samples`), and identical trace samples (ignoring
per-sample `msPerTick`) and `meta` (ignoring `recordedAt`). The observer
participant key and visitor spawn are fixed, so observer presence is
deterministic. `tests/town-sim.test.ts` verifies determinism across two recorded
runs plus arg parsing/defaults/validation, trace schema/counts (including
resident lifecycle/society/economy summaries, per-resident `wallet`, trace
resident fields and per-sample `emotionsAvg`), economy/crop invariant checks
(`invalidEconomy`/`invalidCrops` zero), zero-animal and non-dividing
`sampleEvery` final-sample edge cases. Human lifecycle 60-day fast-forward runs
are byte-identical across fresh runs (`tests/town/human-lifecycle.test.ts`),
1-day memory/relationship/skill rows/stats are identical across fresh runs
(`tests/town/memory-relationships.test.ts`), economy/crops state is
byte-identical across fresh runs + deterministic after mid-day restore
(`tests/town/economy.test.ts`), fresh-run interiors/housing daily
progression is deterministic (`tests/town/interiors-housing.test.ts`; trace
samples include `interiors`, `interiors`-related invariants
`invalidInteriors`/`homeOverCapacity`/`visitorsIndoorInvalid`), and visitor
interaction fresh-run scripted determinism + mid-quest/trade/interior restore
are covered by `tests/town/interaction.test.ts` (trace samples also include
`interaction` and `invalidInteraction`), and forced hazard/illness/incident
fresh runs are byte-identical (`tests/town/hazards-health-security.test.ts`;
trace samples also include `environment`, `health`, `security` and
`invalidHazards`/`invalidHealth`/`invalidSecurity`). 2.5 adds no simulation
randomness or persisted state; the default lab has no AI service attached
(`TownAIStats` transient, `ResidentAIPlan` absent), so runs remain
deterministic and snapshots unchanged.

### Measured benchmarks & default behavior

Measured in this workspace (Node 22, 20 tps, single process, no sockets;
timings vary by machine/load), default seed 0x70a1d0 on the rich 128×128 map
with evolution/forage. Observer visitor is included in end entities/snapshot
bytes. Map composition is unchanged (deep forest 3,131 = 19.11%, forest 1,973 =
12.04% → combined 5,104 = 31.15%; meadow 1,479; wetland 734; rock 183; orchard
161; trail 500; water 723; farmland 560; pasture 688). Numbers below separate
the current 2.4 hazards/health/security runs from the 2.3 interaction baseline,
the 2.2 interiors/housing baseline, the
2.1 economy baseline, the 1.7
pre-economy lifecycle+society baseline, the 1.6 human-lifecycle run and the
earlier evolution-only baseline (kept for trend reference).

**Current 2.4 default runs (50 founders + 100 wildlife + 60 domestic; economy + interiors/housing + visitor interaction + hazards/health/security; passive observer)**:

| Run | Ticks | ms/tick | Snapshot bytes | End entities | End residents / animals | Environment / health / security highlights |
|---|---|---|---|---|---|---|
| 5 days | 12000 | 2.347 | 425,201 | 263 | 50 / 211 | spring year 1 day 6, 14 °C cool, no hazard (0 starts / 0 days); health avg 100, 0 sick, 0 illnesses / 0 recoveries / 0 deaths / 0 clinic visits; security level 70, 0 incidents; `moneySupply 2686 + external 11 = 2697` conserved; invariants 0 incl. `invalidHazards`/`invalidHealth`/`invalidSecurity` (101 samples) |
| 30 days | 72000 | 2.72 | 525,162 | 245 | 65 / 178 | winter year 1 day 7, -5 °C freezing, no active hazard (2 starts / 6 hazard days: day 8 flood 3 days, day 15 drought severity 3 3 days); health avg 99.89 (min 95), 2 sick, 14 illnesses / 11 recoveries / 0 illness deaths / 5 clinic visits; security level 77, 3 incidents / 3 resolved (1 prevented) / 3 patrols, last day 24 accident@orchard resolved; `moneySupply 2286 + external 411 = 2697` conserved; invariants 0 (601 samples) |

- **5-day 2.4 run** (2.347 ms/tick; 425,201 B snapshot; 263 entities = 50
  residents + 211 animals + world + visitor): money conserved `2686 + 11 =
  2697`; all health/security counters 0; season/year/day/temperature synced
  daily; 2.5 current first full state **387,379 B** (2.4 was 387,171 B; perf
  ceiling 395,000 B), content 61,674 B; 2.5 verification run (same persisted
  state) measured ~24.6 s / ~2.05 ms/tick on its machine, snapshot ~425 KB.
- **30-day 2.4 run** (2.72 ms/tick; 525,162 B snapshot; 245 entities = 65
  residents + 178 animals + world + visitor): population 65 (21 births, 6
  old-age deaths, 0 illness deaths, 26 marriages), all worker roles staffed,
  final needs hunger 61.23/24/81, thirst 42.98/23/67, energy 45.32/20/100,
  social 79.69/7/98, hygiene 62.52/32/98 (avg/min/max), emotions fear
  4.43/0/21, joy 71.09/53/99, anger 46.98/17/69, sadness 10.83/0/37, disgust
  31.37/3/39; ledger conserved with external counterparty movements only from
  trade/theft; snapshot stayed in the historical 419–527 KB range.
- **32-day small-town 2.4 lab** (16 residents, 0 animals, in
  `tests/town/hazards-health-security.test.ts`, ~40 s): all four seasons,
  hazards, illnesses/recoveries and incidents observed; year 2 spring day 1 at
  end; invariants ok; snapshot <350,000 B and ms/tick <10. Pre-optimization
  30-day ms/tick was 3.114 before moving lazy `ResidentHealth` creation to the
  20-tick clinic cadence.

**Previous 2.3 default runs (50 founders + 100 wildlife + 60 domestic; economy + interiors/housing + visitor interaction; passive observer)**:

| Run | Ticks | ms/tick | Snapshot bytes | End entities | End residents | End animals | Interaction / economy highlights |
|---|---|---|---|---|---|---|---|
| 5 days | 12000 | 2.085 | 419,304 | 263 | 50 | 211 | `interaction {visitors:1, visitorWallets:30, inventoryUnits:0, bonds:0, activeQuests:0, offers:0}`; accounts residents 1052 / visitors 30 / market 269 / workplaces 792 / treasury 543 / external 11; `moneySupply 2686 + external 11 = 2697`, conserved; all 7 visitor stat counters 0; housing/resident flows identical to 2.2 baseline (home tiers 5/12/1, upgrades 14, etc.); invariants 0 incl. `invalidInteraction` (101 samples) |
| 30 days | 72000 | 2.93 | 519,253 | 242 | 67 | 173 | `interaction {visitors:1, visitorWallets:30, inventoryUnits:0, bonds:0, activeQuests:0, offers:0}`; accounts residents 1232 / visitors 30 / market 336 / workplaces 628 / treasury 225 / external 246; `moneySupply 2451 + external 246 = 2697`, conserved; all 7 visitor stat counters 0; price index 1.1994; population 67 (births 23 / deaths 6 / marriages 26), flows same as 2.2 baseline; invariants 0 incl. `invalidInteraction` (601 samples) |

- **5-day 2.3 run** (2.085 ms/tick; 419,304 B snapshot = 2.2 418,938 B + 366 B;
  263 entities = 50 residents + 211 animals + world + visitor): money conserved
  `2686 + 11 = 2697` (residents 1052 / visitors 30 / market 269 / workplaces
  792 / treasury 543); meals/purchases/wages/crops/produced/comfort/needs/
  emotions identical to the 2.2 baseline (observer issues no interaction
  commands; conserved 30-coin grant shifts external 41 → 11 and moneySupply
  2656 → 2686 while total remains 2697); visitor indoor 0, `interiorVisits` 0,
  `missingWorkerRoles=[]`; content 58,411 B, map 51,903 B, first full state
  378,572 B (perf ceiling 380,000 B, ~1.4 KB headroom).
- **30-day 2.3 run** (2.93 ms/tick; 519,253 B snapshot = 2.2 518,887 B + 366 B;
  242 entities = 67 residents + 173 animals + world + visitor): 23 births /
  6 deaths / 26 marriages; money conserved `2451 + 246 = 2697` (residents 1232
  / visitors 30 / market 336 / workplaces 628 / treasury 225); price index
  1.1994; meals/purchases/wages/crops/produced/comfort/needs/emotions identical
  to the 2.2 baseline; all essential worker roles staffed, overcrowdedHomes 0,
  final indoor 67 at home; all 7 visitor stat counters 0, `invalidInteraction
  0`, `ok: true`.
- **30-day small-town interaction lab** (8 residents, no animals, 30 days;
  `tests/town/interaction.test.ts`): 0.27 ms/tick, 89,815 B snapshot, 19
  entities, accounts residents 1107 / visitors 30 / market 65 / workplaces 463
  / treasury 446 / external −60, `moneySupply 2111 + external −60 = initialMoney
  2051` (conserved), 601 samples, all invariants 0 incl. `invalidInteraction 0`,
  snapshot <350,000 B and ms/tick <10.

**Previous 2.2 default runs (50 founders + 100 wildlife + 60 domestic; economy + interiors/housing enabled; kept for comparison)**:

| Run | Ticks | ms/tick | Snapshot bytes | End entities | End residents | End animals | Housing / economy highlights |
|---|---|---|---|---|---|---|---|
| 5 days | 12000 | 2.063 | 418,938 | 263 | 50 | 211 | home tiers 5/12/1 (avgTier 1.78), avg home comfort 83.83 / cleanliness 90.22 / condition 86.50, furniture 52/21/6, upgrades 14 / furnitureBought 11 / cleanings 10 / repairs 0, 4 housing events; moneySupply 2656 + external 41 = 2697; needs hunger 68.36 / thirst 43.28 / energy 50.98 / social 77.16 / hygiene 52.56; invariants 0 (101 samples) |
| 30 days | 72000 | 2.301 | 518,887 | 242 | 67 | 173 | home tiers 5/5/8 (avgTier 2.17), avg home comfort 85.50 / cleanliness 81.00 / condition 68.83, furniture 82/27/34, upgrades 21 / furnitureBought 75 / cleanings 43 / repairs 17, 11 housing events; moneySupply 2421 + external 276 = 2697; population 67 (1 child/5 teen/48 adult/13 elder), births 23 / deaths 6 / marriages 26, overcrowdedHomes 0; invariants 0 (601 samples) |

- **5-day 2.2 baseline** (2.063 ms/tick; 418,938 B snapshot; 263 entities = 50
  residents + 211 animals + world + visitor): money conserved `2656 + 41 =
  2697` (residents 1052 / market 269 / workplaces 792 / treasury 543); meals
  707 (home 556 / purchased 92 / relief 59); purchases 683, retailSpent 1369,
  wages 1109, crops 325, produced 537; public avg comfort 77.87 / cleanliness
  83.93 / condition 85.93; emotions avg fear 4.42 / joy 72.64 / anger 19.60 /
  sadness 6.50 / disgust 14.88; indoor 50 all at home at day end; visitor
  indoor 0 (`interiorVisits` 0; the lab observer is passive, visitor
  enter/exit is covered by tests); `missingWorkerRoles=[]`.
- **30-day 2.2 baseline** (2.301 ms/tick; 518,887 B snapshot; 242 entities = 67
  residents + 173 animals + world + visitor): 23 births / 6 deaths / 26
  marriages; households 12, couples 26, pregnancies 3, generations
  `{0:44,1:22,2:1}` max 2; money conserved `2421 + 276 = 2697` (residents 1232
  / market 336 / workplaces 628 / treasury 225); price index 1.1994; meals 4913
  (home 3484 / purchased 534 / relief 895), purchases 4119, retailSpent 8221,
  wages 8227, crops 2152, produced 3001; public avg comfort 69.33 / cleanliness
  78.33 / condition 66.80; needs hunger 61.72 / thirst 44.00 / energy 53.63 /
  social 78.09 / hygiene 59.00; emotions avg fear 5.24 / joy 73.36 / anger
  49.66 / sadness 6.46 / disgust 35.12; all essential worker roles staffed,
  overcrowdedHomes 0, final indoor 67 at home (sleeping). Content 55,402 B,
  map 51,903 B, first full state 375,192 B (perf ceiling 380,000 B).

**Previous 2.1 default runs (50 founders + 100 wildlife + 60 domestic; economy enabled; kept for comparison)**:

| Run | Ticks | ms/tick | Snapshot bytes | End entities | End residents | End animals | Economy highlights |
|---|---|---|---|---|---|---|---|
| 5 days | 12000 | 1.886 | 416,784 | 264 | 50 | 212 | moneySupply 2682 + external 15 = 2697; wallets avg 25.74 / median 24.5 / min 7 / max 54 / zero 0; wages 1097 / taxes 1110 / subsidies 84 / relief 55; meals 554 home / 91 purchased / 55 relief (716 consumed); harvest 325 / produced 537 / trade 45 in / 51 out; priceIndex 0.958; 16 active plots avg growth 45.19 / health 98.13; invariants 0 |
| 30 days | 72000 | 2.349 | 526,593 | 252 | 66 | 184 | moneySupply 2542 + external 155 = 2697; accounts residents 1440 / market 311 / workplaces 582 / treasury 209; wallets avg 21.82 / median 13 / min 1 / zero 0; wages 7915 / taxes 5960 / subsidies 1857 / relief 918; meals 3450 home / 546 purchased / 918 relief (5002 consumed); harvest 2142 / produced 2869 / trade 341 in / 393 out; priceIndex 1.199; crops 16 plots avg growth 71.5 / health 100; invariants 0 |

- **5-day 2.1 run** (1.886 ms/tick; 416,784 B snapshot; 264 entities = 50
  residents + 212 animals + world + observer): exact money conservation
  `2682 + 15 = 2697`; accounts residents 1287 / market 247 / workplaces 669 /
  treasury 479; `purchases 675`, `retailSpent 1298`, `goodsProduced 537`,
  `goodsConsumed 716`; prices bounded (grain 2, flour 2, vegetables 1, eggs 1,
  milk 1, wool 1, fish 3, bread 1, meal 2, ale 5, cloth 5, clothes 4, timber 3,
  furniture 10); stocks (grain 5, flour 10, vegetables 4, eggs 3, milk 2, wool
  17, fish 0, bread 8, meal 19, ale 4, cloth 6, clothes 6, timber 6, furniture
  3) and `householdsFood 187`; healthy needs avg hunger 68.34 / thirst 45.38 /
  energy 41.98 / social 76.44 / hygiene 48.90, emotions joy 69.1 / anger 19.1;
  population 50 with 7 marriages / 4 pregnancies, all worker roles staffed
  (`missingWorkerRoles=none`), all invariants (incl. `invalidEconomy`/
  `invalidCrops`) zero; bounded events 5× wage/harvest/production/trade, 2
  purchase + existing meal/work/social/shelter/animal events (926 captures
  over 5 days).
- **30-day 2.1 run** (2.349 ms/tick; 526,593 B snapshot; 252 entities = 66
  residents + 184 animals + world + observer): population 66 (50 adult, 13
  elder, 3 teen), 22 births, 6 old-age deaths, 26 marriages, no missing worker
  roles; needs avg hunger 58.32 / thirst 44.00 / energy 44.23 / social 79.35 /
  hygiene 57.76, joy 70.2 / anger 49.4 / fear 4.4; all invariants zero.
  External trade balanced (341 imports / 393 exports units over 30 days; net
  outflow ≤20 coins/day); meals 5002 consumed with relief 918 (~18% safety-net
  support for aging/non-working households, no starvation); all 14 prices
  inside bounds (priceIndex 1.199); 16 plots (8 wheat / 8 vegetables, all
  growing at end, avg growth 71.5 / health 100).

**1.7 pre-economy default runs (50 founders + 100 wildlife + 60 domestic; kept for comparison)**:

| Scenario | Ticks | ms/tick | Elapsed | Snapshot bytes | End entities | End residents | End animals (wild/domestic) | Resident births/deaths/marriages | Society highlights |
|---|---|---|---|---|---|---|---|---|---|
| 5 days | 12000 | 1.78–1.86 | 21,400–22,300 ms | 397,817 | 259 | 50 | 207 (123/84) | 0 / 0 / 7 | 719 memories, 529 edges, friends 156/close 26/rivals 2, avg role skill 32.18 (from ~27.3), max 47 |
| 30 days | 72000 | 2.28 | ~164,200 ms | 504,405 | 237 | 66 | 169 (122/47) | 22 / 6 / 26 | 1,502 memories, 973 edges, friends 213/close 143/rivals 4, avg role skill 39.08, max 71 |

- **5-day 1.7 pre-economy run** (1.78–1.86 ms/tick; ~21.4–22.3 s; invariants zero across
  101 observations): memories **719** (avg 14.38/resident, max 24/24, avg
  importance 28.77; kinds `social 389, meal 96, shelter 95, wedding 52, work 38,
  leisure 28, study 11, conflict 10`); relationships **529 edges** (avg 10.58,
  max 23/24; avg affection 27.32, trust 23.47, familiarity 26.64, conflict
  0.62; friends 156, close friends 26, rivals 2); skills avg role skill
  **32.18**, max level **47**, social avg 16.74, learning 14.16, top skill
  averages social 16.74, learning 14.16, farming 5.82, crafting 4.50, cooking
  3.98; stats `memoriesRecorded 2046, memoriesForgotten 34, friendshipsFormed 6,
  conflicts 6, skillLevelUps 292, relationshipEdgesFormed 399,
  relationshipEdgesPruned 138`; `socialEncounters 246, meals 706`; final needs
  avg hunger 70.48, thirst 45.64, energy 41.94, social 78.10, hygiene 48.62;
  final emotions avg fear 3.86, joy 69.14, anger 19.38, sadness 7.56, disgust
  14.34; no missing worker roles. Emitted events include `social 246`,
  `work 233`, `meal 178`, `shelter 81`, `relationship 5`, `birth 49`,
  `death 15`, `marriage 2`, `resident-aged 4` (all within 4/tick).
- **30-day 1.7 pre-economy run** (2.28 ms/tick; ~164.2 s; invariants zero across 601
  observations): memories **1,502** (avg 22.76/resident, max 24/24, avg
  importance 32.67; kinds `social 678, shelter 225, meal 143, wedding 117, work
  96, leisure 82, birth 53, conflict 39, study 35, death 32, help 2`);
  relationships **973 edges** (avg 14.74, max 24/24; avg affection 28.03, trust
  23.90, familiarity 28.70, conflict 0.70; friends 213, close friends 143,
  rivals 4); skills avg role skill **39.08** (from 27.32), max level **71**,
  avg social 13.58, avg learning 15.47, top averages learning 15.47, social
  13.58, farming 7.83, crafting 6.97, cooking 6.41; cumulative stats
  `memoriesRecorded 13,416, memoriesForgotten 3,217, friendshipsFormed 105,
  conflicts 40, skillLevelUps 1,834, relationshipEdgesFormed 2,455,
  relationshipEdgesPruned 1,793`, `socialEncounters 1,423`, resident births 22,
  resident deaths 6, marriages 26. Trajectory (day → memories/avg, edges,
  friends, close, rivals, avg role skill, friendshipsFormed, conflicts):
  d1: 238 / 4.76, 318, 150, 1, 0, 27.32, 0, 1;
  d5: 719 / 14.38, 529, 156, 26, 2, 32.18, 6, 6;
  d10: 1127 / 20.13, 789, 196, 68, 3, 32.14, 34, 14;
  d15: 1191 / 22.06, 738, 194, 90, 2, 35.45, 57, 18;
  d20: 1294 / 20.54, 851, 190, 123, 6, 34.21, 82, 28;
  d25: 1419 / 21.50, 927, 204, 130, 8, 37.51, 95, 35;
  d30: 1502 / 22.76, 973, 213, 143, 4, 39.08, 105, 40. Final needs avg hunger
  60.09, thirst 44.92, energy 44.12, social 80.27, hygiene 55.23; final
  emotions avg fear 5.65, joy 70.18, anger 50.09, sadness 7.11, disgust 35.36;
  population 66 with no missing worker roles and all essential worker roles
  staffed (26 couples, 13 elders, 3 teens); 48 emitted `relationship` events
  over 30 days (cooldown/budget bounded). Small test lab (6 residents, 0
  animals, 30 days): ~0.13 ms/tick, ~50.6 KB snapshot, 11 residents end,
  invariants ok, memories bounded at 24/resident, friendships/skills evolved.

**Human lifecycle lab (1.6 run; 5/30/60 days)** — snapshot/ms figures were
measured before the 1.7 memory/relationship/skill components and 2.1 economy
were added; the 2.1 5/30-day runs above supersede operational metrics, while
the 60-day demography trajectory is the latest 60-day measurement:

| Run | Ticks | ms/tick | Elapsed | Snapshot bytes (1.6) | End entities | End residents | Resident births / deaths / marriages | Max resident gen |
|---|---|---|---|---|---|---|---|---|
| 5 days | 12000 | 1.466 | 17,588 ms | 275,633 | 261 | 50 | 0 / 0 / 7 | 0 |
| 30 days | 72000 | 1.573 | 113,238 ms | 240,868 | 219 | 66 | 22 / 6 / 26 | 1 |
| 60 days | 144000 | 1.514 | 217,974 ms | 236,743 | 220 | 45 | 41 / 46 / 36 | 2 |

- **5-day**: ageGroups `{child:0, teen:6, adult:38, elder:6}`, households 18,
  couples 7, pregnancies 4, generations `{0:50}`, `missingWorkerRoles=[]`;
  events `marriage=2, resident-aged=4, resident-born=0, resident-died=0`
  (cooldowns suppress some); needs avg hunger 69.22, thirst 45.00, energy 41.06,
  social 76.72, hygiene 48.28; emotions avg fear 4.26, joy 67.84, anger 19.30,
  sadness 7.52, disgust 14.34; invariants zero; default behavior stays ~50
  residents with no births/deaths.
- **30-day**: population 50 → 66 (capped ≤68), ageGroups `{child:0, teen:3,
  adult:50, elder:13}`, generations `{0:44, 1:22}` (min 0, max 1, mean 0.333),
  households 13, couples 26, pregnancies 1, `missingWorkerRoles=[]`; events
  `marriage=16, resident-born=10, resident-died=5, resident-aged=25`; needs avg
  hunger 64.89, thirst 47.17, energy 42.88, social 76.35, hygiene 58.21;
  emotions avg fear 2.71, joy 68.68, anger 49.39, sadness 7.98, disgust 34.09;
  invariants ok.
- **60-day**: population trajectory 50 → 66 (d30) → 59 (d45) → 45 (d60);
  ageGroups `{child:1, teen:8, adult:21, elder:15}`, generations `{0:4, 1:25,
  2:16}` (min 0, max 2, mean 1.267), households 10, couples 15, pregnancies 0,
  `missingWorkerRoles=[]`; events `marriage=26, resident-born=25,
  resident-died=27, resident-aged=53`; needs avg hunger 70.00, thirst 42.02,
  energy 43.67, social 81.44, hygiene 50.78; emotions avg fear 6.60, joy 68.49,
  anger 18.51, sadness 6.18, disgust 13.56; invariants ok; multiple generations
  + succession (all 14 worker roles staffed by 21 adults); no
  extinction/explosion; population remains below target at day 60 (45) with 41
  births and 46 old-age deaths cumulative.

**Earlier evolution-only baseline (before 1.6/1.7; kept for animal/forage/
phenotype trend reference; values differ in current runs)**

| Scenario | Ticks | ms/tick | Elapsed | Snapshot bytes | End entities | End animals (wild/domestic) | Events (hunts/births/natural deaths) |
|---|---|---|---|---|---|---|---|
| default 50 + 100 wild + 60 domestic, 5 days | 12000 | 1.604–1.711 | 19,245–20,537 ms | 256,761 | 259 | 207 (123/84) | 17 / 78 / 14 |
| default, 30 days | 72000 | 1.423 | 102,427 ms | 223,880 | 225 | 173 (125/48) | 60 / 282 / 209 |

- **Baseline 5-day run** (all invariants zero across 101 observations; final
  snapshot 256.8 KB; end entities 259): animals end **207** = 123 wild (`deer
  20, rabbit 45, fox 12, wolf 8, bird 38`) + 84 domestic (`dog 14, cat 19, cow
  11, sheep 17, chicken 17, horse 6`); age classes `{juvenile:8, adult:199,
  elder:0}`; generations `{min:0,max:3,mean:0.42,maxGeneration:3,
  counts: {"0":134,"1":60,"2":12,"3":1}}`. Vital stats `births 78`,
  `naturalDeaths 14` (`starvationDeaths 14`, `oldAgeDeaths 0`), `hunts 17`;
  emitted events include `birth 49, death 14, hunt 17, meal 177, shelter 82,
  social 256, work 236`. Phenotype means (overall, 9 loci): speed 0.478,
  fearfulness 0.530, sociability 0.497, metabolism 0.476, foraging 0.499,
  fertility 0.499, longevity 0.524, size 0.493, coat 0.482; wild subset
  fearfulness 0.539, foraging 0.512, metabolism 0.497. Forage total biomass
  9,465.1 / 10,997.4 (orchard 70.9/193.2, farmland 246.8/672, pasture
  353.6/963.2, yard 117.4/320 drawn down). Residents final needs avg hunger
  67.06 / thirst 47.86 / energy 43.40 / social 74.20 / hygiene 49.68; observed
  daily social 68.83–78.62, end social 72.98–85.04, observed hygiene
  67.46–76.92, end hygiene 49.68–60.52, observed hunger 69.58–80.34, thirst
  46.91–57.25, energy 60.35–68.87; final emotions {fear 5.16, joy 66.66, anger
  18.68, sadness 8.78, disgust 13.76}; temperament means (fearfulness 0.508,
  sociability 0.513, diligence 0.504, curiosity 0.486, metabolism 0.491).
  Day-1 activity histogram over 21 observations (1,050
  resident-observations): sleeping 394, commuting 264, working 182, sheltering
  60, leisure 41, eating 39, studying 35, socializing 18, resting 11, drinking
  3, washing 3.
- **Baseline 30-day run** (all invariants zero across 601 observations): 173
  animals = 125 wild (`deer 29, rabbit 46, fox 6, wolf 6, bird 38`) + 48
  domestic (`dog 13, cat 8, cow 3, sheep 4, chicken 17, horse 3`), no species
  extinct; age classes `{juvenile:15, adult:135, elder:23}`; generations 0..8,
  mean 3.387; cumulative `births 282`, `naturalDeaths 209`
  (`starvationDeaths 41, oldAgeDeaths 168`), `hunts 60`; events `birth 220,
  death 186, hunt 60, meal 1067, shelter 310, social 1416, work 1347`;
  population trajectory 174 (d1) → 207 (d5) → 209 (d10) → 212 (d15) → 207
  (d20) → 179 (d25) → 173 (d30). Selection signal: overall foraging **0.623**
  (wild 0.641), metabolism **0.374** (wild 0.361), fearfulness **0.598** (wild
  0.663), longevity **0.562**, speed 0.450, sociability 0.466, fertility 0.500,
  size 0.494, neutral coat 0.492; domestic foraging 0.575 / metabolism 0.409 /
  longevity 0.619 / fearfulness 0.429 (wild prey/predators retain higher
  fearfulness). `tests/town/evolution.test.ts` additionally runs a controlled
  low-satiety forage-pressure experiment (low-foraging rabbits starve while
  high-foraging survivors breed, shifting mean foraging from 0.5 to >0.8) and a
  5-generation truncation-selection loop raising mean foraging by >0.15 while
  neutral coat stays variable. Forage at day 30: 9,961.4 / 10,997.4 (farmland
  293.8/672, pasture 497.4/963.2, yard 139.9/320 drawn down). Residents healthy:
  final needs avg hunger 60.66 / thirst 50.74 / energy 44.08 / social 79.78 /
  hygiene 55.48; final emotions avg fear 3.52 / joy 68.80 / anger 44.26 /
  sadness 8.32 / disgust 31.46.
- **Determinism & regression guards**: same options/seed produce identical
  summaries/day metrics/trace (ignoring timestamps/timing); evolution snapshots
  are byte-identical across fresh runs (`tests/town-sim.test.ts`,
  `tests/town/evolution.test.ts`); human lifecycle 60-day snapshots are
  byte-identical (`tests/town/human-lifecycle.test.ts`); 1-day society state is
  deterministic (`tests/town/memory-relationships.test.ts`); economy/crops
  state is byte-identical across fresh runs and deterministic after mid-day
  restore (`tests/town/economy.test.ts`); interaction fresh-run scripted
  state/dialogue/offers and mid-quest/trade/interior restore are deterministic
  (`tests/town/interaction.test.ts`); 2.4 hazard/illness/incident forced fresh
  runs are byte-identical and deterministic (`tests/town/hazards-health-security.test.ts`). Regression
  guards: `tests/town/evolution.test.ts` (genetics/lifecycle/forage/selection/
  restore/offline/resident genome), `tests/town/human-lifecycle.test.ts`
  (aging/marriage/birth/death/succession/offline/AI),
  `tests/town/memory-relationships.test.ts` (memory/relationships/skills/
  offline), `tests/town/economy.test.ts` (accounts/wages/meals/crops/
  production/trade/offline/restore), `tests/town/interiors-housing.test.ts`
  (visitor interiors/housing/tiers/furniture/comfort/offline/snapshot/AI/lab),
  `tests/town/interaction.test.ts` (visitor profile/dialogue/trade/gifts/
  quests/bonds/offline/snapshot/lab),
  `tests/town/hazards-health-security.test.ts` (seasons/hazards/health/clinic/
  security/offline/AI/content/lab), `tests/town/wellbeing.test.ts` (7-day
  resident needs/schedules), `tests/town/map.test.ts` (rich regions),
  `tests/town/preferences-emotions.test.ts` (preferences/emotions/AI) and
  `tests/town/animals.test.ts` (natural turnover/no restock).

### Using the lab to validate changes

- Run `pnpm exec tsx scripts/town-sim.ts --days 3 --json` before/after a
  game/content/system change and diff `daysMetrics` (activities, observed
  needs, animal species counts, events, `residentLifecycle`, `society`,
  `economy`, `interiors`, `interaction`, `environment`, `health`, `security`)
  and `invariants` (incl. human-lifecycle/
  memory/relationship/skill, `invalidEconomy`/`invalidCrops`,
  `invalidInteriors`/`homeOverCapacity`/`visitorsIndoorInvalid`,
  `invalidInteraction` and 2.4 `invalidHazards`/`invalidHealth`/
  `invalidSecurity` checks); use `--seed` to test
  other weather/routine schedules. Observer wallet 30 / external −30 shows in
  every default run (money supply +30, total conserved).
- Use `--record /tmp/town-trace.jsonl` for per-sample resident/needs/activity/
  lifecycle/society/health/environment/security timelines; strip
  `msPerTick`/`recordedAt` to compare runs for determinism.
- Benchmark with `--residents`, `--wildlife`, `--domestic` and `--days` (for
  example `--residents 100 --days 3 --json`); `msPerTick` excludes trace I/O
  and snapshots so trace recording does not skew tick timing.
- `pnpm exec vitest run tests/town-sim.test.ts` runs the fast CLI/simulation/
  trace/emotion-metrics/determinism tests (short 1-day runs).
- For 2.5 AI runtime behavior, run `pnpm exec vitest run tests/town/ai.test.ts
  tests/town/ai-deep.test.ts` (mock fetch/clock/timers; fast) and, against a
  live server with a configured provider, `scripts/town-ai-smoke.ts`
  (`pnpm ai:smoke`; see External AI brain bridge). The default lab does not
  attach a `TownAIService`, so `daysMetrics[].aiStats` stays disabled/zeros
  unless an external service drives the world.
