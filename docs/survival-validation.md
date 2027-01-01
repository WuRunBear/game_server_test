# Survival Island — validation game (code-first)

This game is the **validation vehicle** for the persistent world kernel. It lives
entirely under `games/survival/` (TS code, no JSON config) and must not require
kernel changes unless a real bug is found.

It should exercise: persistent shared world, multi-participant AOI sync,
multi-region spaces with portals, owner-only inventory, authoritative commands,
fixed-tick systems, events, day/night clock, seasons and deterministic seasonal
weather, deterministic tides with floodable sand, cold/exposure status,
fuel-burning campfires, farming/crops, mining/smithing tiers and healing herbs,
item durability and food spoilage, simple
AI/combat, predator/prey interactions, passive wildlife (rabbits), seasonal
population growth with per-space caps, closed-loop vegetation/herbivore ecology
(per-space vegetation pool, grazing, birth suppression, starvation), deterministic
weather–vegetation coupling, resource-triggered herd migration between spaces,
population-level wildlife disease/epidemics, crafting/building,
barter trading with a trader NPC, death/respawn, corpse looting, snapshot
save/restore, reconnect/resume and closed-form offline evolution, code-first
quests/achievements/factions progression, plus a machine-readable command
catalog in the content event for AI agents. It also includes two optional
mutually exclusive scenarios selected by `SURVIVAL_SCENARIO`: **island-town**
(300 autonomous villagers building a town on a generated 128×128 `希望岛`
island; see below and [`docs/island-town.md`](island-town.md)) and
**island-life** (~50 islanders with local ecology, animal food web,
stage-gated needs/utility/GOAP, social bonds, emergent stages/settlements,
a village facilities/shared-storage/farming slice and a settlement task
board/stage long-term-goal slice; see below and
[`docs/island-life.md`](island-life.md)).

### Island-town scenario

Set `SURVIVAL_SCENARIO=island-town` for `GAME=survival` to run the scenario
(default unset/empty keeps the original survival game unchanged):

- Config (`games/survival/scenario-config.ts`, read/validated at module load):
  `SURVIVAL_TOWN_SEED` (default `0x70a175` = `7381365`), `SURVIVAL_TOWN_MAP_SIZE`
  (`64..192`, default `128`), `SURVIVAL_TOWN_NPC_COUNT` (`2..400`, default
  `300`, minimum 2 so every town has at least one gatherer and builder).
  Invalid non-empty scenario/values throw; town tuning env is validated
  whenever present even when the scenario is disabled. Scenario game id is
  `"survival-island-town"` (default remains `"survival-island"`); default view
  radius is `192` vs `24`.
- Adds a deterministic square island map `generateIslandTownMap(seed, size)`
  (two-lobed coastline + bays, sand ring, central grass clearing radius
  `9*(size/64)`, grass/forest/rock interior, water border, payload name
  `希望岛`; default 128×128, area factor 4, 360 main-island resource nodes +
  47 islet = 407), 300 deterministically spawned villagers (30 gatherers, 15
  builders, 255 settlers at default; `--npc-count`/env minimum 2 yields 1/1/0
  and 1 campfire + 1 shelter + 1 storehouse targets, completing at tick 1168),
  four building blueprints (`campfire`, `shelter`, `storehouse`, `workshop`; 42
  total targets at 300 NPCs), and three scenario-only replicated/persisted
  components (`Villager`, `Settlement`, `ConstructionSite`) — scenario
  components total 30 vs default `ALL_COMPONENTS` 27. Villagers spawn and
  construction sites are placed only on non-tide-floodable grass/forest/rock
  (sand/beach excluded); villager movement rejects tide-floodable sand or
  unsafe-from-tide steps (NPCs stay on non-floodable ground at all tide
  phases), and idle/homing/wandering movement updates at stride 2 (10 Hz with
  doubled step, same speed) while task-bound gatherers/builders stay per-tick.
  The default map/content/commands/entity counts remain unchanged;
  portals/trader/player spawn/ecology/wildlife work on the new map and the
  islet is unchanged. The scenario main island uses `SURVIVAL_TOWN_SEED`/
  `SURVIVAL_TOWN_MAP_SIZE` and ignores `SURVIVAL_MAP_SEED`, while
  `SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED` still control islet/portal
  scale/seed.
- Joins emit the normal `map`/`content` events; scenario `content` adds
  `scenario` and `buildings` metadata. Broadcast events add
  `settlement-founded`, `construction-started` and `construction-completed`.
- Snapshot metadata (`gameState`) is `{ scenario: "island-town", seed, mapSize,
  npcCount, worldScale, isletSeed, isletWidth, isletHeight }`; mismatched
  scenario/islet/scale config fails restore with
  `Island town snapshot config mismatch: ...`. Offline catch-up runs the base
  survival offline evolution while villagers/construction/buildings/stock stay
  frozen (no events). Transient AI state is a `WeakMap<World, ...>` rebuilt on
  restore/next tick; restored worlds are deterministic relative to each other
  and resume building, but continuation may differ slightly from an
  uninterrupted run because transient targets/cooldowns/assignments/timers
  reset.
- Clients: `clients/web/index.html` draws villagers (role colors),
  construction sites (scaffold + progress bar) and
  `shelter`/`storehouse`/`workshop`, shows a `村民 N · 施工 N · 建筑 N` HUD chip
  whose totals come from the replicated `Settlement` singleton (campfires
  included; active sites = `startedTotal - completedTotal`; total villagers
  from content `scenario.npcCount`; role breakdown marked `视野内` when the
  visible villager subset is partial) so counts stay correct under AOI,
  localizes the three settlement events and reads map names from the payload;
  `clients/observer/index.html` adds a `聚落` group/labels/shapes and villager
  rows for scenario survival traces. Headless lab: `pnpm sim:island-town`
  (default 2 days completes the town at tick 1900; `--npc-count` `2..400`;
  `--record` writes a normal survival JSONL trace with `gameId:
  "survival-island-town"`, and trace-recording failures throw a clear
  `Failed to start/finish trace recording` error, exit 1 and produce no
  `tracePath`). Bandwidth: 300 villagers at default `VIEW_RADIUS=192` give
  ~180 KB join state and ~0.4–0.6 MB/s peak per active client; use a smaller
  `VIEW_RADIUS` or budget for higher bandwidth. Full details:
  [`docs/island-town.md`](island-town.md).

### Island-life scenario

Set `SURVIVAL_SCENARIO=island-life` for `GAME=survival` to run the living-island
vertical slice (default unset/empty keeps default survival; `island-town`
keeps the prior 300-NPC fixed-script construction lab; the two are mutually
exclusive):

- Config (`games/survival/scenario-config.ts`, read/validated at module load):
  `SURVIVAL_LIFE_SEED` (default `0x1f1fe` = `127486`), `SURVIVAL_LIFE_MAP_SIZE`
  (`64..192`, default `128`), `SURVIVAL_LIFE_NPC_COUNT` (`2..200`, default
  `50`). Invalid non-empty scenario/values throw; life tuning env is validated
  whenever present even when the scenario is disabled. Scenario game id is
  `"survival-island-life"`; default view radius is `192` vs `24`.
- Map and components: `generateIslandLifeMap(seed, size)` builds a planned
  deterministic `希望岛` island (`island-plan.ts`, `ISLAND_LIFE_LAYOUT_VERSION=2`):
  seeded coast/beach, a highland sector with forest skirt, a freshwater
  lake/stream, four planned zoned village sites (3 at 96, 2 at 64) with
  `TILE_PATH=5` lanes/lots (4 campfires, 10 shelters, storehouse, workshop, 8
  crops on the full layout), A* trails to the central plaza, planned local
  resource quotas/quarries, region stats (`ocean/freshwater/beach/meadow/
  forest/highland/village/trail`) and fail-fast layout validation; distinct
  from `generateIslandTownMap`; `biomes["5"]="path"` appears only on maps with
  path tiles; NPC spawn groups follow the planned sites; area-scaled resource
  counts stay 360 main + 47 islet = 407, ignores `SURVIVAL_MAP_SEED`;
  islet/portal scale and seed stay controlled by `SURVIVAL_WORLD_SCALE`/
  `SURVIVAL_ISLET_SEED`.
  Scenario components are `[...ALL_COMPONENTS, ...ISLAND_LIFE_COMPONENTS]` = 36
  (9 scenario components; default remains 27; island-town remains 30): reused
  `Villager` (role `settler`) plus `LifeAgent`, `LifeCreature`, `LifeShelter`,
  `LifeBonds`, `LifeEcology`, `LifeSettlements`, `LifeStorage` (replicated/
  persisted cadence 8) and `LifeTasks` (replicated/persisted cadence 10; task
  board + per-settlement stage goals). `ALL_COMPONENTS` is untouched. See the
  component table below.
- Simulation additions (`games/survival/island-life.ts`, `life-goap.ts`):
  deterministic 64×64 `LifeEcology` grid (2×2 tiles/cell at default 128×128)
  stepped every 30 ticks — moisture diffusion/weather/season, local grass
  growth with neighbor seed sources plus deterministic soil seed-bank sprouts,
  slow fish regrowth, grazing/fishing/harvest depletion, slow recovery of
  `tree`/`berry_bush`/`herb` nodes with adequate local grass/moisture and
  either a living same-kind node within 10 tiles or a slower soil seed-bank
  fallback (`respawnAtTick` reset 0), and slow `stone` recovery from
  rocky/adjacent-rock substrate (per-cell `rockFrac`, 80-ecology-step cadence
  starting at step 80); `iron_rock`/`driftwood` stay finite and there are no
  timer respawns. Cumulative counters persisted in `LifeEcology.stats` survive
  snapshot restore/offline (now incl. storage/crop/facility/task counters). Initial
  main-island rabbits/boars (area-scaled) get `LifeCreature` plus 4 founder
  wolves (guaranteed 2m/2f); main-island animals spawn in compact persistent
  herds via `life-herds.ts` (`planAnimalHerds`; default 7 rabbit warrens/5 boar
  sounders/1 wolf pack, both sexes, `LifeCreature.herdId`); `lifeAnimalSystem`
  drives herd cohesion/territory/shared forage roaming, herd alarm/fleeing,
  pack hunting with kill sharing and 520-tick pack hunt cooldown, grazing,
  drinking, wolf hunting/predation, deterministic reproduction (herd cap
  26/18/8; caps 110/55/8
  remain safety rails; above 60% of the cap rabbit/boar births require rising
  local grass toward ~87 and pass a deterministic fertility roll down to 0.08,
  so populations stay density/food-limited below the caps; maturity 220/380/
  650 and cooldown 360/620/1100 ticks; hunt yields `raw_meat` 2 rabbit / 3
  boar), fractional energy/water decay persisted to 3 decimals, and
  starvation/dehydration/old-age/injury deaths without magical spawns; animal
  water arrivals use the shared exact nearest shore-target geometry
  (`lifeWaterAccessTarget`: safe non-floodable land within 1.5 of static water,
  stop range 0.45).
  `lifeAgentSystem` drives ~50 randomly spawned islanders with needs decay +
  death causes (energy 0 adds exhaustion damage), stage-gated utility goal
  scoring and a bounded cached GOAP planner (`life-goap.ts`: **33 actions / 15
  goals**; new goals `build_storehouse`, `build_workshop`, `farm`, `stockpile`,
  `task_food`, `task_harvest`, `task_tool` and actions `eat_from_storage`,
  `withdraw_wood`, `withdraw_stone`, `deposit_surplus`, `plant_crop`,
  `harvest_crop`, `build_storehouse`, `build_workshop`, `gather_task_berries`,
  `deposit_task_food`, `harvest_task_crop`; material caps wood 0..9 / stone
  0..5; preconditions/effects/cost, aligned +1 gather yields, `eat_raw` cost
  20, `fireNearby`/low-fuel ≤600 projection and refuel-or-relight chains
  before building new fires; chains for gather→craft→fish/hunt→cook→eat,
  from-zero campfire/shelter/storehouse/workshop builds, withdrawals for
  missing materials, warm, rest, socialize, heal, leisure, storage eat,
  harvest, plant, stockpile, task food/harvest/tool; material caps, task
  guidance and progress hooks below; reservations incl. per-settlement
  facility `${settlementId}:${kind}` with reserved-node fallback, failure
  penalties, 20–60 tick staggered thinking, per-tick execution, rotten-stack
  cleanup). Navigation adds a cached per-map
  tide-safe tile navigation grid and deterministic A* (`findLifeTilePath`:
  8-neighbor, no corner cutting, bounded, snaps start/goal) with transient
  `LifeMoveNavState` for NPCs/animals, waypoint following/replanning in
  `moveTowardPoint`, and progress-based stuck detection
  (`advanceLifeMoveProgress`, `ISLAND_LIFE_MOVE_STUCK_TICKS=30` tracking best
  net distance; state resets on plan/action changes). Emergency food below
  `ISLAND_LIFE_EMERGENCY_EAT_HUNGER=30` immediately overrides to `["eat"]`
  when carrying any edible item, otherwise `chooseEmergencyFoodPlan` skips
  long cook/fire chains and picks the nearest raw source
  (`gather_berries`/`fish`/`hunt` → `eat`, plus camp+ `eat_from_storage` and
  village/town `harvest_crop`→`eat_berries`) while skipping penalized actions.
  Cook/warm handlers refuel or relight stale/out/low campfires only after
  walking into proximity (≤2.4 / ≤2.0 tiles) with carried wood, never
  remotely. Legacy test exports: `createLifeMoveNavState`,
  `advanceLifeMoveProgress`, `resetLifeMoveProgress`, `findLifeTilePath`,
  `ISLAND_LIFE_EMERGENCY_EAT_HUNGER`, `ISLAND_LIFE_MOVE_STUCK_TICKS`.
  **Village facilities, shared storage and farming slice**:
  camp+ settlement members build one `storehouse` per settlement
  (`LIFE_STOREHOUSE_COST {wood:6,stone:2}`, `LIFE_STOREHOUSE_WORK_TICKS=90`)
  with persisted+replicated `LifeStorage` (`replicateEveryTicks: 8`,
  `{capacity: 60, stock: {berry, raw_fish, raw_meat, cooked_fish, cooked_meat,
  wood, stone}}`, exact key order/caps, total ≤ capacity, counts conserved);
  village/town members build one `workshop` (`LIFE_WORKSHOP_COST
  {wood:6,stone:3}`, `LIFE_WORKSHOP_WORK_TICKS=100`; a live own-settlement
  workshop speeds NPC tool crafts 30→20 ticks, neighbor workshops never do)
  and berry `crop` plots (target `max(1, ceil(members/6))`, deterministic ring
  2.6..10; crops belong only to the strictly nearest settlement center within
  `LIFE_SETTLEMENT_CROP_RADIUS=20` (ties unowned); metrics/ready lookup/
  harvest/plant sites are own-only; plant gathers 1 berry from the nearest
  remaining berry_bush when one exists (node-1, grass-0.4), else uses a
  carried berry, then consumes 1 berry and creates `crop {growth:0,ready:false}`;
  harvest yields `CROP_BERRY_YIELD=2` and resets the plot keeping the entity).
  Structure ownership is strict own-settlement cluster sets for campfires/
  shelters/storehouses/workshops; multiple own storehouses are selected
  nearest-first, neighbor storehouses are never usable. Storehouse storage
  actions: deposit surplus keeping personal reserves (food 1, wood 2, stone 2;
  6 ticks) up to capacity, withdraw wood/stone 1 unit (4 ticks) or eat best
  stored food (`eat_from_storage`, 8 ticks, priority cooked_meat > cooked_fish
  > raw_meat > raw_fish > berry), all camp+ only within
  `LIFE_STORAGE_INTERACT_RANGE=2.2`, with stage + ownership rechecked at start
  and completion; stored stock does not spoil while withdrawn items get fresh
  `spoilAtTick` metadata; deposits/withdrawals/eat-from-storage emit no
  life-event. Facility builds recheck stage/ownership/live count/reservation
  at start and completion (including the build site still resolving to the
  builder's settlement by strict nearest-center ownership); existing/reserved
  facilities return `superseded`
  (replan penalty, no `actionFailures` increment). `build_workshop` and `farm`
  utility compete via deterministic per-agent `workPreference` plus zero-crop
  `settlementCrops` farm urgency. Builds emit `build` with
  `buildingKind:"storehouse"|"workshop"`; plant/harvest emit `plant`/
  `harvest` with `item:"berry"` and harvest `count:2`. Telemetry adds
  `actionTotals.deposit/withdraw/eat_from_storage/plant/harvest/
  build_storehouse/build_workshop`, top-level `storage {storehouses,
  capacity, total, food, wood, stone, deposits, withdrawals, depositedUnits,
  withdrawnUnits}`, `cropPlanted`/`cropHarvested` (cumulative),
  `cropsPlanted`/`cropsReady` (live), `structures.storehouses/workshops`, and
  new `LifeSettlement` fields `storehouses, storageCapacity, storageFood,
  storageWood, storageStone, workshops, crops` (also in content
  `life.buildings`).
  **Settlement tasks and stage long-term goals slice** (new): persisted+
  replicated `LifeTasks` world singleton (`replicateEveryTicks: 10`) =
  `{ tasks: LifeTask[], goals: LifeSettlementGoal[], nextId }` with
  `LifeTask = { id:"task-N", settlementId, kind: build_storehouse |
  build_workshop | stockpile_food | harvest_crops | craft_tool, progress,
  target, assigneeId, createdTick, updatedTick, expiresTick }` and
  `LifeSettlementGoal = { settlementId, stage, targetStage, maintain,
  requirements:[{key,current,target,met}], metCount, totalCount, updatedTick }`
  (requirement keys members, structures, campfires, litCampfires, shelters,
  shelterCapacity, storehouses, workshops, tools, foodDays, stable,
  stableTicks; targetStage is the next stage or town with `maintain:true`
  "维持城镇"; pure `computeLifeSettlementGoal`; exported helpers/constants
  `lifeSettlementTaskCapacity` (0 if members<=0 else max(1,min(3,floor(max(1,
  members)/3))): 2→1, 6→2, 9+→3), `LIFE_TASK_LABELS`, `LIFE_TASK_KINDS`,
  `LIFE_TASK_MAX_ACTIVE_PER_SETTLEMENT=3`, `lifeTaskToolTarget`
  survival0/camp2/village4/town4, `lifeTaskStorageFoodTarget`
  survival0/camp2/village3/town4, `LIFE_TASK_FOOD_BATCH_MAX=3`,
  `createEmptyLifeTasks`; per-kind cooldowns build_storehouse 600 /
  build_workshop 600 / stockpile_food 1800 / harvest_crops 2400 / craft_tool
  900 ticks and TTLs 2400/2400/1200/600/1200).
  `lifeSettlementSystem` every 30 ticks runs `updateLifeSettlements` →
  `updateLifeTasks` → `persistLifeStats`; goals/task board recompute each
  cadence (restore validates `LifeTasks` but keeps saved tasks/goals until the
  next cadence). Generation only for non-survival settlements with living
  members, up to per-settlement capacity, one active task per kind, skipping
  active per-settlement+kind cooldowns, priority `build_storehouse`
  (storehouses<1), `build_workshop` (village/town, workshops<1), `craft_tool`
  (tools<target && a member lacks spear, target 1), `harvest_crops`
  (village/town ready owned crops, target min(2,ready)), `stockpile_food`
  (storehouse ≥1, free capacity, storageFood<target, target min(3,shortfall,
  free), berry source = remaining berry_bush or member carrying ≥2 berries).
  Orphans of merged/dissolved settlements drop silently; deadline expiry or
  stage invalidation emits `task` phase `expired` (`任务过期：…` /
  `任务取消：…`, counter `tasksExpired`, cooldown); build tasks complete on
  the next cadence when the facility exists (`聚落仓库建成，任务完成：建造仓库`
  / `聚落工坊建成，任务完成：建造工坊`); craft assignee clears on spear/
  death/move/invalid; open tasks sort by id and assign at most one per member,
  skipping health<=30 and craft assignees with spear, deterministic score
  `hash32(eid, hashString(task.id), 0x7a5c)/2^32 + diligence*0.6 + 0.35
  berries preference (stockpile/harvest) + 0.75 safe (hunger/thirst/health≥50,
  warmth≥40, energy≥30)`, tie lower id, no assignment event. Guided utility:
  only the assigned member while safe (hunger≥50, thirst≥50, warmth≥40,
  health≥45, energy≥30) gets mapped to existing build goals / `task_food` /
  `task_harvest` / `task_tool` with `28 + diligence*6` max-combined into
  `computeLifeGoalScores` optional `guidedGoal`/`guidedScore`; planner state
  adds `canTaskStockpile`/`canTaskHarvest`/`taskFoodReady`/
  `taskFoodDeposited`/`taskHarvested`. Progress hooks: any own-settlement
  food deposit (`deposit_surplus` food portion or new food-only
  `deposit_task_food` action, using refactored
  `depositCarriedSurplusDetailed`; `depositCarriedSurplus` return unchanged)
  advances `stockpile_food`; any own-settlement harvest advances
  `harvest_crops`; any own-settlement craft advances `craft_tool`; reaching
  target removes the task, increments `tasksCompleted`/
  `tasksCompletedByKind`, starts the cooldown and emits `task` phase
  `completed` (`<byName>推动了任务完成：<label>`); created emits
  `聚落发布任务：<label>[ ×N]`; `LifeEventKind` adds `task`, payload `phase`
  gains `created|completed|expired` plus `taskId, taskKind, title, progress,
  target`; counters `tasksCreated/tasksCompleted/tasksExpired/
  tasksCompletedByKind` persist in `LifeEcology.stats`;
  `getIslandLifeStats().tasks {active,created,completed,expired,
  completedByKind,goals,list}` and lab `tasks` expose board/goals.
  Restore requires/validates `LifeTasks` strictly (missing
  `Island life snapshot is missing LifeTasks state`; task id/suffix/unique/
  existing settlement/kind/progress<target ints/target≥1/one active task per
  settlement+kind/assignee null or nonempty string with unique non-null
  assignees/ticks ordering/nextId > max; goals cover every settlement once with
  matching stage and derived-consistent targetStage/maintain, non-duplicate
  requirement keys + finite nonneg current/target + boolean met +
  totalCount/metCount + updatedTick; assignee existence is not required on
  restore and is reassigned/cleared at cadence); offline freezes
  `LifeTasks`/tasks/goals with no events and resets transient task cooldowns
  (stale cooldown entries for vanished settlements are pruned each cadence).
  **Stages & settlements slice** (`LifeStage = survival|camp|village|town`,
  persisted+replicated `LifeSettlements` world singleton cadence 10, persisted
  `LifeAgent.settlementId: string|null` + `stage`): every 30 ticks
  `lifeSettlementSystem` clusters campfires/shelters/storehouses/workshops
  (LINK=12, MERGE=15; crops are not anchors; every disconnected structure
  cluster creates a settlement even with zero nearby members), matches saved
  ids by runtime structure-id overlap first then center fallback MATCH_RADIUS=16
  (center fallback skips an old settlement only when all four structure counts
  sum to 0, so storehouse/workshop-only settlements keep their ids; split keeps
  the old id on the best-overlap cluster and allocates a new id on the others;
  merge keeps the minimum numeric id and absorbs the rest), retains prior
  zero-structure settlements (all four kinds) as regressing candidates, and
  dissolves a settlement only at `survival` with zero structures (`settlement`
  phase `dissolved` + `settlementDissolved` counter; `transitions` includes
  `dissolved`). Facility ownership is strict own-settlement cluster sets
  (campfires/shelters/storehouses/workshops) rebuilt deterministically on
  restore/pre-cadence from four-kind clusters + nearest persisted ids; crops
  belong only to the strictly nearest settlement center within 20 (ties
  unowned); neighbor facilities/crops/storehouses are never counted or used.
  Membership assigns living `default`-space NPCs to the nearest candidate
  within JOIN=26, otherwise keeps existing membership only within bounded
  STAY_RADIUS=38 when no other candidate is strictly closer, else unaffiliated
  `survival` (planned-site default probes: 50 members / 0 unaffiliated at
  2/5/10/20 days across 4 settlements).
  Regression: camp regresses on `members<1` (empty camps; a surviving
  resident with structures no longer regresses just for `members<2`), crisis,
  or zero structures. Talk recruitment is eligibility-only
  (`lifeSettlementRecruitEligible`: target within JOIN, target nearest, no
  stealing established members, survival-stage members need the target at
  least 2 units closer); actual membership resolves on the next 30-tick
  cadence. Metrics: members, own-cluster campfires/litCampfires,
  shelters/capacity, storehouses/storageCapacity/storageFood/storageWood/
  storageStone, workshops, own crops, tools, `foodUnits = carried food +
  storageFood`, `foodDays = foodUnits/(members*2)`, `structures = campfires +
  shelters + storehouses + workshops`, avg needs, criticalNeeds. Pure stage
  thresholds:
  camp members≥3, structures≥1, minLitCampfires 0, minStorehouses 0,
  minWorkshops 0, stable needs hunger/thirst≥45 warmth≥40 health≥70
  criticalNeeds=0, stableTicks≥90; village members≥8, structures≥2,
  campfires≥1, litCampfires≥1, shelters≥1,
  shelterCapacity≥ceil(members*0.5), minStorehouses 1, minWorkshops 0, tools≥2,
  foodDays≥0.1, stableTicks≥210; town members≥15, structures≥3, campfires≥2,
  litCampfires≥1, shelters≥3, shelterCapacity≥members, minStorehouses 1,
  minWorkshops 1, tools≥4, foodDays≥0.2, stableTicks≥360; one step per
  evaluation, stableTicks resets on change; hysteresis regression (camp 180 /
  village 240 / town 300 sustained ticks) triggers on crisis/loss (incl.
  village `storehouses<1`, town `storehouses<1 || workshops<1`), zero
  structures for all settled stages, and litCampfires<1 for village/town.
  Stage gates utility/GOAP: survival socialize suppressed except social<35 or
  safe immediate share/help, no homestead shelter bonus (cold/rain/storm/
  warmth<55 only), no facility/farm/stockpile/storage, no leisure; camp
  moderated socialize/cooperation, fire/shelter coverage around settlement
  center (`lifeSettlementCampfireTarget` survival0/camp1/village+town2;
  `lifeSettlementLitCampfireTarget` survival0/camp/village/town1; own-settlement
  fires preferred for projection/refuel), storehouse target 1, stockpile and
  shared-storage use enabled, no workshop/farm/leisure; village/town full
  socialize, workshop target 1, farm crops, shared storage, and `leisure`
  goal/action (`canLeisure`; live action code `relaxing`, 30 ticks at preferred
  own-settlement lit fire/shelter, fallback bounded STAY_RADIUS=38 only when
  the settlement has no owned structures/map since restore rebuilds ownership
  pre-cadence, social+30/energy+10, cooldown 420+jitter, sparse `leisure`
  event); camp+ builds in deterministic free ring (2.6..5.5, using
  `LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS=2.5`) around settlement center;
  stage-aware dialogue; communal sharing/recruitment; events `settlement`
  phases `founded|merged|dissolved` (`merged` includes `absorbedId`;
  `dissolved` has `{kind,phase,settlementId,x,y,members,text}`), `stage
  {phase:advanced|regressed,fromStage,toStage}`, `leisure`, `plant`, `harvest`,
  `task` (`phase: created|completed|expired` + task fields) and `build` with
  `buildingKind` for storehouse/workshop. Snapshots strictly validate
  `LifeSettlements` (new facility fields incl. storehouses/storageCapacity
  invariants and storage total ≤ capacity), `LifeAgent` membership/stage,
  `LifeStorage` (positive capacity, exact stock keys, non-negative integer
  counts, total ≤ capacity, unknown stock keys rejected; every `storehouse`
  must carry valid `LifeStorage` and `LifeStorage` on non-storehouse entities
  such as villagers is rejected) and `LifeTasks` (missing state, bad task
  ids/duplicates/settlement/kind/range/ticks/nextId/assignee type, duplicate
  active kind or assignee, duplicate requirement keys, missing/extra goal
  settlements, stage/targetStage/maintain mismatch, corrupt
  goals/requirements/metCount; saved tasks/goals kept until next cadence; stale
  cooldown entries pruned each cadence). On restore,
  world-derived settlement aggregates (`campfires/lit/shelters/
  shelterCapacity/storehouses/storage*/workshops/crops/foodUnits`) are
  reconciled from actual entities/agents/storage/crops (stale/tampered
  aggregates overwritten rather than trusted), stable saved fields
  (`id,x,y,stage,members,stableTicks,foundedTick,stageSinceTick,tools`) stay
  saved, runtime needs/tools/food are recomputed, and cross-settlement
  ownership isolation is preserved; offline freezes storage/settlements/
  `LifeTasks` (tasks/goals)/ecology while base `Crop` growth still advances
  (NPC plots too — documented caveat).
  Social layer: deterministic contextual Chinese `speech` events, bounded
  `LifeBonds` (≤12, familiarity/trust/talks), metadata-preserving food sharing
  conserving inventory and spoil/durability (`life-event` kind `share`).
  Action events (`build`/`craft`/`cook`/`hunt`/`shelter`/`plant`/`harvest`)
  carry stable `by` islander ids plus `byName`; predation carries the wolf
  entity id and `byName:"狼"`; death texts are `<name>倒下了` /
  `<species>倒下了` without an English cause suffix (the web client appends the
  localized cause); unused runtime knowledge fields were removed. Actions
  reuse existing content/items (`ITEMS`, `RESOURCE_DEFS`, `Campfire`/`fireSystem`,
  spoil) and `Campfire` for fires; shelters are kind `shelter` with
  `LifeShelter { ownerId, capacity: 6 }`, storehouses carry `LifeStorage`,
  workshops are transform-only, crops are existing `Crop` entities. Detailed
  tuning, actions, dialogue and caveats (main island only/islet static, no
  corpse on death, legacy player fish not consuming `LifeEcology.fish`, restore
  continuation caveat, 2-day zero deaths not immortality, 2/5/10/20-day default
  probes 50/50 survivors with 0 NPC deaths and transitions founded/merged/
  advanced/regressed/dissolved 4/0/8/0/0, 4/0/11/2/0, 4/0/13/4/0, 4/0/16/6/0;
  stage distributions 2d 4 village, 5d 3 village+1 town, 10d 1 camp+1
  village+2 town, 20d 2 village+2 town (4 settlements at every probe, 50/0
  members/unaffiliated at 2/5/10d and 48/2 at 20d); day-20 all settlements are
  non-survival with storehouse/workshop/2–4 crops; animal herds persist
  (rabbits 109/105/84/102, boars 35/52/46/18, wolves 8 throughout; herd counts
  12/11/9/6; births 86/28/4,128/64/4,228/117/4,451/181/12; predation
  3/8/14/29; hunts 31/91/206/405); resources recover via planned quarry
  substrate/seed bank (recovered berry_bush 109/310/605/1195, tree
  191/330/397/556, stone 0/73/157/176); storage totals 4/13/16/13, deposits
  1/16/74/164, withdrawals 0/24/46/65, eat_from_storage 0/0/62/166; crops live
  6/13/13/14 (ready 3/13/10/4, cumulative plant 6/13/13/14, harvest
  2/20/51/122); leisure 0/16/293/796; refuels 0/47/143/301; task counts
  created/completed/expired/active 18/8/0/10, 33/13/15/5, 49/29/19/1,
  86/61/23/2 (20d completedByKind build_storehouse 4/build_workshop 4/
  stockpile_food 24/harvest_crops 22/craft_tool 7); facility thresholds plus
  workshop/farm preference tuning produce all three settled stages by day 5;
  stage thresholds are slice tuning, not full town content) are in
  [`docs/island-life.md`](island-life.md).
- Guards replacing legacy survival logic when island-life is enabled:
  `clockSystem` still runs clock/season/weather/tide but skips the daily legacy
  ecology phase, daily rabbit/boar replenishment and migration/disease/wolf
  night cycle; `resourcesSystem` skips timer respawns; `enemiesSystem` returns
  early (replaced by `lifeAnimalSystem`); `survivalSystems` are followed by
  `lifeEcologySystem`, `lifeAnimalSystem`, `lifeSettlementSystem`,
  `lifeAgentSystem`.
- Joins emit the normal `map`/`content` events; scenario `content` adds
  `scenario` (`{id:"island-life",seed,mapSize,npcCount,ecologyGrid:64,
  ecologyStepTicks:30,stages:{order,labels,thresholds,regressTicks}}` with
  `minStorehouses`/`minWorkshops` in each threshold) and `life`
  (`{goals,actions,buildings:{campfire,shelter,storehouse,workshop}}`; goals
  add `build_storehouse`, `build_workshop`, `farm`, `stockpile`, `leisure`,
  `task_food`, `task_harvest`, `task_tool`; actions add `farming`, `storing`,
  `relaxing`, `healing`; goals total 16 incl. `idle`). Broadcast events add
  `speech` and `life-event` (incl. `settlement`/`stage`/`leisure`/`plant`/
  `harvest`/`task`); exact payloads are listed under Events below and in
  [`docs/island-life.md`](island-life.md).
- Snapshot metadata (`gameState`) is `{ scenario: "island-life",
  layoutVersion: 2, seed, mapSize, npcCount, worldScale, isletSeed, isletWidth,
  isletHeight }`; mismatched layout version/scenario/islet/scale config or
  missing `LifeEcology` fails restore
  (`Island life snapshot config mismatch: ...`), as does missing/invalid
  `LifeSettlements` or corrupt agent state (`Island life snapshot is missing or
  invalid LifeSettlements state` / `invalid LifeSettlements entry`). Restore
  validates every settlement field (finite/nonnegative safe ints incl.
  storehouses/storageCapacity/storageFood/storageWood/storageStone/workshops/
  crops, unique `settlement-<N>` ids, `litCampfires <= campfires`,
  storehouses==0 ⇒ capacity/total==0, storehouses>0 ⇒ capacity>0, stored total
  ≤ capacity, `nextId` above max suffix, finite x/y), every `LifeStorage`
  entity must be on a `storehouse` and every `storehouse` must carry it
  (capacity positive integer, stock exact known keys and nonnegative int
  counts, total ≤ capacity; `LifeStorage` on e.g. a villager rejected), every
  `LifeAgent.settlementId` existing/null and stage consistent with its
  settlement (unaffiliated must be `survival`), and `LifeTasks` (required;
  missing state throws, task ids/duplicates/settlement/kind/progress<target/
  target≥1/one active task per settlement+kind/unique non-null assignee/assignee
  null or nonempty string/tick ordering/nextId>`max suffix`; goals cover every
  settlement once with matching stage and derived-consistent
  targetStage/maintain, unique requirement keys + finite nonnegative
  current/target + boolean met + totalCount/metCount + updatedTick; assignee
  existence not required on restore and saved tasks/goals kept until next
  30-tick cadence; stale cooldown entries pruned each cadence), every
  `LifeCreature` (required on every rabbit/boar/wolf: plain object, species
  enum, energy/water 0..100, sex m/f, non-negative safe integer
  ageTicks/cooldownUntilTick, non-empty `herdId` string), then reconciles restored
  world-derived settlement aggregates (campfires/lit/shelters/
  shelterCapacity/storehouses/storage*/workshops/crops/foodUnits) from actual
  entities/agents/storage/crops via deterministic cluster + nearest persisted
  ownership (clusters matching multiple persisted settlements partition
  structures by nearest old center so pending-merge snapshots merge normally
  on the next cadence; stale/tampered aggregates overwritten, stable
  id/x/y/stage/members/stableTicks/foundedTick/stageSinceTick/tools kept,
  runtime needs/tools/food recomputed), and resets the transient regression
  hysteresis window and task cooldowns. Offline catch-up runs the base
  survival offline evolution with `skipWildlife` and `skipResourceTimerRespawn`
  while islanders/animals/ecology/NPC inventory spoil/resource recovery/
  planting-harvesting actions/`LifeSettlements`/agent stages/`LifeStorage`
  stock/`LifeTasks` tasks+goals stay frozen (no events; base `Crop` growth
  still advances for all crops incl. NPC plots — caveat); transient
  planner/target/cooldown/task-cooldown/settlement-regression/
  facility-reservation runtime is a `WeakMap` reset on restore/offline
  (reconciliation rebuilds ownership/metrics on runtime init), while
  cumulative counters persisted in `LifeEcology.stats` and persisted
  settlement membership/stages/storage/tasks/goals survive restore/offline and
  `getIslandLifeStats` is read-only (never creates runtime); restored worlds
  are deterministic relative to each other but continuation may differ
  slightly from an uninterrupted run.
- Clients/observer: `clients/web/index.html` shows the life HUD chip backed
  by the replicated `LifeSettlements` singleton (highest-stage settlement for
  the stage label, totals across all settlements for
  `阶段：… · 岛民 N · 庇护所 N · [仓库 N · 工坊 N · 农田 N ·] 篝火 N` with
  facility counts when any row carries new fields, `聚落 N` prefix when
  multiple, title per settlement incl. warehouse capacity/food/wood/stone,
  workshop and crop counts plus averages/lit fires/animal counts; falls back
  to the old shape for old payloads or `岛民 N · 庇护所 N · 篝火 N`),
  `LifeAgent`/`LifeCreature` inspector details (incl. stage + settlement
  id/`野外`, goal/action labels `build_storehouse` 建造仓库, `build_workshop`
  建造工坊, `farm` 农耕, `stockpile` 囤货, `task_food` 储备食物,
  `task_harvest` 收获作物, `task_tool` 制作工具, `farming` 农耕, `storing`
  收纳, `leisure` 休闲/`relaxing` 放松/`healing` 治疗), storehouse hover
  `LifeStorage` details (库存 total/capacity, food/wood/stone and per-item
  counts; storehouse canvas sub-label `库存 total/capacity`), speech log/bubbles
  and Chinese `life-event` formatting (new `settlement`/`stage`/`leisure`/
  `plant` 种植/`harvest` 收获/`task` 任务 labels; server sends Chinese text for
  founded/merged/dissolved settlement events, with client fallbacks covering
  `dissolved` (`已解散`) and `absorbedId`; `build` uses `buildingKind`
  `仓库`/`工坊`) plus `plant`/`harvest` fallbacks with item/count formatting
  and `task` fallbacks for created/completed/expired (server text preferred;
  `byName`, title/taskKind and progress/target amount; completed task events
  use the `success` log level, created `info`, expired `event`); missing cause
  labels `exhaustion` 力竭, `food` 食物中毒, `boar` 野猪顶伤, `injury` 受伤,
  `oldAge` 自然衰老, `unknown` 原因不明 and preferring `p.byName` before
  resolving `by`. The hidden `#life-task-panel` sidebar panel (immediately
  after `#stats-panel` on desktop; mobile order 2) is fed by the replicated
  `LifeTasks` world singleton via defensive `readLifeTasks()`: goal cards first
  (`聚落 N · <stage> → <targetStage>` or `聚落 N · 维持城镇`, `metCount/
  totalCount`, `目标已达成` badge or unmet requirement chips
  `label current/target` with all requirements in the tooltip) then active
  task cards (kind label, `progress/target` progressbar with ARIA values,
  settlement label, assignee name resolved from a visible `LifeAgent` or id
  fallback/`待指派`), rebuilt only when content changes and hidden when both
  tasks and goals are empty; labels include `LIFE_TASK_KIND_LABELS` and
  `LIFE_TASK_REQUIREMENT_LABELS` (成员/设施/篝火/点燃篝火/庇护所/庇护容量/仓库/
  工坊/工具/食物天数/稳定/稳定时长). The panel adds no commands/controls. It
  suppresses the island-town settlement chip in life mode; existing
  island-town rendering is preserved. Observer reads the unchanged survival
  trace schema (`meta.gameId: "survival-island-life"`; existing `villager`/
  `shelter`/`campfire`/`storehouse`/`workshop`/`crop`/animals/resources kinds;
  stages/settlements/storage/`LifeTasks`/task events not traced).
  Headless lab: `pnpm sim:island-life` (default 2 days: 50/50 survivors, 0
  deaths, wall time varies by machine/load; this probe run measured
  0.686/0.747/0.707/0.689 ms/tick for 2/5/10/20d, 4 settlements (4 village),
  50/0 members/unaffiliated, 15 campfires (15 lit)/13 shelters, 4 storehouses,
  0 workshops, 6 crops (3 ready), storage total 4, 0 leisure, 0 refuels, 657
  entities; tasks active/created/completed/expired 10/18/8/0; metrics JSON
  also exposes `actionFailures`, `actionTotals.refuels`/`leisure`/`deposit`/
  `withdraw`/`eat_from_storage`/`plant`/`harvest`/`build_storehouse`/
  `build_workshop`, `leisures`, `storage {...}`, `cropPlanted`/`cropHarvested`/
  `cropsPlanted`/`cropsReady`, `tasks {active,created,completed,expired,
  completedByKind,goals,list}`, `settlements {count,totalMembers,unaffiliated,
  byStage,transitions,list}` (transitions include `dissolved`, list entries
  include all new fields), `animals.herds {count,bySpecies,list}` +
  `animals.animalDrinks`/`animalHunts`; `--record` writes a normal survival
  JSONL trace (22 lines at default sampling) and failures exit 1 without
  `tracePath`; invalid args exit 2; no survivors exit 1). Default 5-day: 4
  settlements (3 village, 1 town), 50/0, 4 storehouses/3 workshops, deposits
  16/withdrawals 24/eat_from_storage 0, storage total 13 (food 1/wood 11/stone
  1), crops live 13/ready 13 (plant 13/harvest 20), leisure 16, refuels 47, 15
  campfires (9 lit)/16 shelters, transitions 4/0/11/2/0, tasks 5/33/13/15,
  animals 105/52/8 in 11 herds; 10-day: 4 settlements (1 camp, 1 village, 2
  towns), 50/0, 4 storehouses/3 workshops, deposits 74/withdrawals 46/
  eat_from_storage 62, storage total 16 (food 2/wood 8/stone 6), crops live
  13/ready 10 (plant 13/harvest 51), leisure 293, refuels 143, 15 campfires
  (10 lit)/16 shelters, transitions 4/0/13/4/0, tasks 1/49/29/19, animals
  84/46/8 in 9 herds; 20-day: 4 settlements (2 village, 2 town), 48/2, 4
  storehouses/4 workshops, deposits 164/withdrawals 65/eat_from_storage 166,
  storage total 13 (food 1/wood 0/stone 12), crops live 14/ready 4 (plant
  14/harvest 122), leisure 796, refuels 301, 15 campfires (8 lit)/16 shelters,
  transitions 4/0/16/6/0, tasks 2/86/61/23 (completedByKind build_storehouse
  4/build_workshop 4/stockpile_food 24/harvest_crops 22/craft_tool 7), 50/50
  survivors, 0 NPC deaths, animals 102/18/8 in 6 herds; all day-20 settlements
  are non-survival with storehouse/workshop/crops ≥1. Bandwidth at default
  `VIEW_RADIUS=192`: comparable join state/steady-state per active client
  (legacy full-upsert capture measured ~189 KB initial / ~0.45 MB/s before
  the latest entity additions; re-measure if bandwidth matters; lower
  `VIEW_RADIUS` or budget; Compose pins `VIEW_RADIUS: "24"`). Full details and
  measured metrics: [`docs/island-life.md`](island-life.md).

## World & map

- Two spaces (`games/survival/map.ts`):
  - `DEFAULT_SPACE = "default"` (label `主岛`, or `希望岛` in the island-town
    and island-life scenarios): deterministic 64×64 tile island generated from
    fixed `MAP_SEED` (`SURVIVAL_MAP`), unchanged layout in default survival;
    each scenario replaces it with its generated square island (see above).
  - `ISLET_SPACE = "islet"` (label `副岛`): deterministic 32×32 tile islet
    generated from fixed `ISLET_SEED` (`ISLET_MAP`, `generateIsletMap(seed)`)
    with the same noise/radial style: water border/coast, sand beach ring and
    walkable grass/forest/rock interior with enough tiles for resources,
    wildlife, portals and distant forest wolves.
  - `SPACE_IDS = ["default", "islet"]`, `SPACE_NAMES` / `SPACE_LABELS` map space
    ids to Chinese display labels `主岛` / `副岛` (`希望岛` / `副岛` in the
    scenario).
  - `getSpaceMap(space)` returns the map for a known space or `undefined`;
    `resolveSpaceMap(space)` returns `getSpaceMap(space) ?? SURVIVAL_MAP` as a
    backward-compatible fallback for unknown/pre-existing spaces. New gameplay
    code resolves maps from the entity's `transform.space`.
- Tiles: `0` water (not walkable), `1` sand, `2` grass, `3` forest, `4` rock.
  Walkable = any non-water tile (except tide-flooded sand during high tide below).
- Transform coordinates are tile coordinates (continuous) within the entity's
  `space`. Different spaces are isolated for AOI visibility, interaction,
  collision, walls, combat, gathering and station/storage lookups.
- Spawn points: default island uses the nearest walkable tile to (32, 32);
  players additionally offset on a small deterministic ring/spiral so multiple
  joiners don't stack. The islet spawn (`findIsletSpawnPoint()` =
  `playerSpawnPosition(ISLET_MAP, 0)`) is a deterministic safe non-floodable
  point near the islet center. Player spawns never land on a tide-floodable tile
  (fallback skips them). New players always spawn on the default island.
- Portals are placed on fresh `onCreate` (one per space); see Portals below.
- Movement collision is grid based using the entity's space map: a moving entity
  checks its destination with radius ~0.3; if blocked it tries X-only then Y-only
  slide, else stays. Never enter water. During high tide flooded sand tiles are
  blocked too, with an escape rule for entities already standing in shallow
  flood (see Tides).
- On join, a session receives events `map` and `content` (see below). The `map`
  event is built for the player's current space (restored/resumed player's
  entity transform space, otherwise default) and includes `space`, `name`,
  `width`, `height`, `tiles`, `biomes`, and `floodable: number[]` (sorted
  row-major tile indices of tide-floodable sand tiles **computed per map** using
  the same deterministic coordinate hash).

## World scaling & seeds

World size and map seeds are configured by environment variables read once at
module load in `games/survival/map.ts` (process-level configuration; changing
them requires a fresh process/module instance, and snapshots are not portable
across different world configurations):

- `SURVIVAL_WORLD_SCALE`: optional uniform linear scale factor, finite number in
  `0.5..8` inclusive (default `1`; `MIN_WORLD_SCALE = 0.5`,
  `MAX_WORLD_SCALE = 8`). Scale 8 produces a 512×512 main island and 256×256
  islet (327,680 map tiles) with 10,180 initial entities. Invalid values
  (non-numeric, empty, NaN, Infinity, out of range) throw
  `Invalid SURVIVAL_WORLD_SCALE: ...`.
- `SURVIVAL_MAP_SEED`: optional non-negative safe integer seed for the default
  island map and all default-space planner/spawn seeds (default `0x15a1d0` =
  `1417680`). Invalid values throw `Invalid SURVIVAL_MAP_SEED: ...`.
- `SURVIVAL_ISLET_SEED`: optional non-negative safe integer seed for the islet
  map and islet planner/spawn seeds (default `0x15a1e7` = `1417703`). Invalid
  values throw `Invalid SURVIVAL_ISLET_SEED: ...`.
- `SURVIVAL_ACTIVE_RADIUS`: optional wildlife active-AI radius, positive finite
  number (practical range e.g. `0.5..4096`; default unset = disabled /
  `Infinity`). Invalid values (non-numeric, empty, NaN, Infinity, zero or
  negative) throw `Invalid SURVIVAL_ACTIVE_RADIUS: ...`. See active-radius LOD
  below.
- `SURVIVAL_LOD_SECTOR`: optional sector edge length, positive finite number
  (default unset = sector LOD disabled / `Infinity`). When set, wildlife
  activity uses per-space kernel `ActivityGrid` sectors (see sector LOD below).
  Invalid values throw `Invalid SURVIVAL_LOD_SECTOR: ...`.
- `SURVIVAL_LOD_RADIUS`: optional active radius for sector LOD, positive finite
  number (default `SURVIVAL_ACTIVE_RADIUS` when finite, otherwise `64`).
  Invalid values throw `Invalid SURVIVAL_LOD_RADIUS: ...`.
- `SURVIVAL_LOD_LINGER_TICKS`: optional non-negative integer hysteresis ticks
  for sector LOD (default `40`). Invalid values throw
  `Invalid SURVIVAL_LOD_LINGER_TICKS: ...`.

Resolved exports from `map.ts` (re-exported from the game index):
`WORLD_SCALE`, `ACTIVE_RADIUS`, `LOD_SECTOR_SIZE`, `LOD_RADIUS`,
`LOD_LINGER_TICKS`, `SURVIVAL_LOD_ENABLED`, `MIN_WORLD_SCALE`,
`MAX_WORLD_SCALE`, `MAP_WIDTH`, `MAP_HEIGHT`, `MAP_SEED`, `ISLET_WIDTH`,
`ISLET_HEIGHT`, `ISLET_SEED`, `DEFAULT_AREA_SCALE`, `ISLET_AREA_SCALE`.

Scale formulas:

- `MAP_WIDTH = MAP_HEIGHT = Math.max(32, Math.round(64 * WORLD_SCALE))`
- `ISLET_WIDTH = ISLET_HEIGHT = Math.max(16, Math.round(32 * WORLD_SCALE))`
- `DEFAULT_AREA_SCALE = (MAP_WIDTH * MAP_HEIGHT) / (64 * 64)` (1 at scale 1)
- `ISLET_AREA_SCALE = (ISLET_WIDTH * ISLET_HEIGHT) / (32 * 32)` (1 at scale 1)
- Map geometry scales with the map dimensions: `generateMap` uses
  `factor = min(width, height) / 64`; `generateIsletMap` uses
  `factor = min(width, height) / 32`. Edge radii, coastline noise amplitude and
  the value-noise scales (`13/7/9` for default, `7/4/5` for islet) multiply by
  `factor`, while radial thresholds and biome cutoffs are unchanged. At scale 1
  the maps are byte-identical to the original fixed maps.
- Resource counts scale by area: `RESOURCE_DEFS[*].count` base values
  (`tree 35, stone 12, driftwood 12, berry_bush 15, iron_rock 6, herb 10`) ×
  `DEFAULT_AREA_SCALE`; `ISLET_RESOURCE_COUNTS` base values (`tree 18,
  driftwood 5, stone 8, berry_bush 6, iron_rock 4, herb 6`) ×
  `ISLET_AREA_SCALE`.
- Fauna counts/caps/births scale by area with
  `scaleCount(base, factor, min = 1) = base === 0 ? 0 : max(min, round(base * factor))`:
  - `RABBIT_COUNT` `10×DEFAULT_AREA_SCALE`, `RABBIT_MIN_PER_DAY`
    `8×DEFAULT_AREA_SCALE`, `BOAR_COUNT` `6×DEFAULT_AREA_SCALE`,
    `BOAR_MIN_PER_DAY` `5×DEFAULT_AREA_SCALE`, `BOAR_DAILY_SPAWN`
    `2×DEFAULT_AREA_SCALE`.
  - Islet: `ISLET_RABBIT_COUNT` `4×ISLET_AREA_SCALE`,
    `ISLET_RABBIT_MIN_PER_DAY` `4×ISLET_AREA_SCALE`, `ISLET_BOAR_COUNT`
    `2×ISLET_AREA_SCALE`, `ISLET_BOAR_MIN_PER_DAY` `2×ISLET_AREA_SCALE`.
  - Caps: `RABBIT_CAP_DEFAULT` `18×DEFAULT_AREA_SCALE`, `BOAR_CAP_DEFAULT`
    `10×DEFAULT_AREA_SCALE`, `ISLET_RABBIT_CAP` `9×ISLET_AREA_SCALE`,
    `ISLET_BOAR_CAP` `5×ISLET_AREA_SCALE`.
  - `SEASON_FAUNA_BIRTHS` / `ISLET_SEASON_FAUNA_BIRTHS` entries scale by their
    area factor; `0` stays `0`. Helpers `rabbitMinPerDay`, `boarMinPerDay`,
    `rabbitCap`, `boarCap` and `birthsForSeason` use the scaled constants.
- Wolves: `WOLF_SPAWN_COUNT = max(2, round(2 * WORLD_SCALE))` (2 at scale 1,
  4 at scale 2, 6 at scale 3, 8 at scale 4, 12 at scale 6, 16 at scale 8).
- Distance thresholds scale linearly with
  `max(base, round(base * WORLD_SCALE))`:
  `BOAR_MIN_DISTANCE_FROM_SPAWN` (12, exported from `content.ts`),
  `ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN` (6),
  `RABBIT_MIN_SPAWN_DISTANCE` (5),
  `ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN` (4),
  `BOAR_MIN_PLAYER_DISTANCE` (8), `RABBIT_MIN_PLAYER_DISTANCE` (8),
  `WOLF_MIN_PLAYER_DISTANCE` (10). Planner defaults for boar spawn distance and
  animal player distance follow the same rule. Small interaction radii and
  proximity exclusion radii stay fixed; portal offsets (`+6 * WORLD_SCALE`
  default, `+3 * WORLD_SCALE` islet) and trader placement (`-4 * WORLD_SCALE`,
  `maxDistance 5 * WORLD_SCALE`) scale linearly so they stay near spawn on
  larger maps.
- `buildContentPayload()` remains static (items/recipes/commands/trades); map
  payloads report the resolved width/height/tiles/floodable automatically.
- Default environment (all environment variables unset) is identical to the
  original world: 64×64 default island, 32×32 islet, base seeds, counts, caps
  and behavior; all existing tests pass unchanged.
- **Island-town scenario interaction:** when `SURVIVAL_SCENARIO=island-town`,
  `MAP_WIDTH`/`MAP_HEIGHT`/`MAP_SEED` come from `SURVIVAL_TOWN_MAP_SIZE`/
  `SURVIVAL_TOWN_SEED` (scenario map generator); `SURVIVAL_MAP_SEED` is
  ignored for this main island. `DEFAULT_AREA_SCALE` follows the scenario
  dimensions (4 at default 128×128), scaling main-island resources/fauna,
  while `SURVIVAL_WORLD_SCALE`/`SURVIVAL_ISLET_SEED` still size/seed the islet
  and portal offsets (default scale 1 keeps the islet 32×32). The resolved
  config plus `worldScale`/`isletSeed`/`isletWidth`/`isletHeight` is stored in
  snapshot `gameState` and restore fails fast on any seed/mapSize/npcCount/
  worldScale/islet mismatch. See [`docs/island-town.md`](island-town.md).

### Active-radius wildlife dormancy (LOD)

`SURVIVAL_ACTIVE_RADIUS` is an optional game-side simulation LOD for wildlife
(`boar`, `wolf`, `rabbit`) in `enemiesSystem`:

- **Default disabled** (`Infinity`): every wildlife creature is simulated every
  tick exactly as before; no extra player scan or behavior change (existing
  outputs/tests remain byte-identical).
- **Enabled** (finite radius): `enemiesSystem` gathers living player positions
  once per tick (`listLivingPlayers`) into a per-space spatial grid sized by the
  radius, so activation checks stay local instead of scanning all players per
  creature. A creature is **active** for the current tick iff at least one
  living player (dead players ignored) is in the **same space** at Euclidean
  distance `<= SURVIVAL_ACTIVE_RADIUS` from the creature's current position
  (checked before that creature moves).
- Inactive creatures are skipped entirely before brain sanitization, target
  selection, movement, attacks or wander updates: their position, health and
  `EnemyBrain` state are left untouched. They still exist in the world, persist
  in snapshots, replicate and appear in traces. Spaces with no living players
  (or no players at all) put all their wildlife to sleep.
- Activation is recomputed per creature per tick. While active, a creature
  behaves exactly like non-LOD for the same state (including chasing beyond the
  radius if its target moves); if no living player is within the radius using
  its position at the start of the next tick's update, it sleeps again. A player
  moving within radius wakes creatures on that same tick.
- Only wildlife AI in `enemiesSystem` is affected; spawn planning, daily
  births, caps, seasons, commands and all non-wildlife systems are unchanged.

Examples:

```bash
SURVIVAL_WORLD_SCALE=2 pnpm exec vitest run tests/survival
SURVIVAL_WORLD_SCALE=2 SURVIVAL_MAP_SEED=12345 SURVIVAL_ISLET_SEED=67890 \
  pnpm sim:world --days 30 --players 8 --record large.jsonl
```

Performance reference (headless lab, 20 tps, 8 silent players, Node 22):
`SURVIVAL_WORLD_SCALE=3 --days 2` measures ~3.9 ms/tick with ~1520 entities
(previously ~15.6 ms/tick); scale 4 `--days 1` measures ~6.3 ms/tick with
~2635 entities (previously ~39.7 ms/tick), with the day-boundary spawn tick
peaking around ~38 ms inside the 50 ms tick budget. Deterministic outputs are
unchanged (identical final entity counts, metrics and snapshot byte sizes).

Active-radius LOD reference (`SURVIVAL_ACTIVE_RADIUS=24`, same 8-player lab):
- `SURVIVAL_WORLD_SCALE=4 --days 1`: ~5.9 ms/tick (baseline ~6.3), 2636
  entities; final rabbits 272 / boars 160 vs baseline 272 / 159 (sleeping
  wildlife is hunted less; LOD differences are expected).
- `SURVIVAL_WORLD_SCALE=3 --days 2`: ~3.6 ms/tick (baseline ~3.9), 1533
  entities; final rabbits 180 / boars 108 vs baseline 171 / 104.
With most creatures sleeping beyond the radius, remaining cost is dominated by
non-AI systems, so the measured per-tick reduction is modest (~5-7%) while
sleeping creatures still persist, replicate and appear in traces.
Game-side hot paths now build per-tick AI target indexes instead of full kind
scans per creature, snapshot wall colliders per system pass, memoize the pure
tide lookup and avoid per-sample hash/trig work in collision checks, and use a
local spatial grid for spawn-planner entity-distance checks while preserving
row-major candidate order and RNG draws.

### Sector LOD (`SURVIVAL_LOD_SECTOR`) using kernel `ActivityGrid`

`SURVIVAL_LOD_SECTOR` enables a second, sector-grid wildlife LOD built on the
game-agnostic `src/core/lod.ts` `ActivityGrid`:

- Each space (`default`, `islet`, plus any legacy/custom space) gets a
  transient `ActivityGrid` bounded to that map's dimensions with
  `sectorSize = SURVIVAL_LOD_SECTOR`, `activeRadius = LOD_RADIUS` (default:
  `SURVIVAL_ACTIVE_RADIUS` when finite, else `64`), `lingerTicks =
  SURVIVAL_LOD_LINGER_TICKS` (default `40`), `onEmptyFocus: "dormant"`.
  Living players (ignoring `Dead`, `Health.current <= 0` and transform-less
  entities) are the only focus points, one per space.
- Every `enemiesSystem` tick updates all grids from current player positions
  and skips a wildlife creature before brain sanitization/targeting/movement
  when its sector is inactive. Every sector intersecting a player circle of
  radius `LOD_RADIUS` is active, and stays active through
  `tick + lingerTicks` inclusive after the last covering focus (hysteresis for
  creatures near sector borders). Sectors are coarse: a creature in an active
  sector can be up to about one sector diagonal beyond the exact radius of a
  player and still be simulated, while dormant creatures keep their position,
  health and `EnemyBrain` untouched.
- **Precedence:** when `SURVIVAL_LOD_SECTOR` is finite, sector LOD is used
  instead of the exact `SURVIVAL_ACTIVE_RADIUS` distance check (it still
  respects `LOD_RADIUS` and linger); when only `SURVIVAL_ACTIVE_RADIUS` is
  finite, the exact active-radius behavior above is unchanged; when neither is
  set, every creature runs every tick as before.
- **Persistence/replication/offline:** activity state is a transient `WeakMap`
  keyed by the `World` (`games/survival/lod.ts`), never a component or
  snapshot field. Dormant creatures remain persisted, replicated, visible and
  included in traces. After snapshot restore a fresh `World` re-derives grids
  from current player positions on the first tick; offline evolution
  (`advanceOffline`) never calls systems and is unchanged. Same inputs and
  ticks produce identical decisions, and `getSurvivalLodStats(world)` exposes
  per-space counters (`activeSectorCount`, `markedSectorsLastUpdate`,
  `totalActiveSectorTicks`, grid tick/config) for diagnostics.
- **What is not sector-gated:** population-level daily ecology (vegetation,
  grazing, migration, disease), resource respawn, crop growth, campfires and
  spawn planning stay global/deterministic so closed-loop ecology and offline
  parity are unchanged. Freezing whole sectors of those systems would change
  daily ecology semantics; the kernel `ActivityGrid` is generic enough for a
  future town/ecology LOD integration with careful persistence rules.
- **Write-path hot spots fixed for large scales:** `createTrader` placement now
  uses a uniform-grid avoid checker for large avoid lists and
  `findSafeTileCenter` bounds its scan when `maxDistance` is set (identical
  row-major tie-breaking); portal placements and `spawnCenter` are memoized;
  `buildMapPayload` caches per-map tiles/floodable lists but returns fresh
  copies (scale-8 payload: 617,344 bytes default map, 163,365 bytes islet);
  kernel `World.findByKind`/`query` avoid sorting already-ascending id sets,
  `WorldServer` reuses its per-entity version map across ticks instead of
  rebuilding a 10k-entry map every tick, and `computeEntitySnapshots` iterates
  the world's cached ascending id reference. World snapshot/save behavior and
  bytes are unchanged.

#### Measured scale/LOD timings

All runs below used `scripts/soak-test.ts` on Node 22.19, 20 tps, 8 concurrent
WebSocket clients issuing `move` at 2 Hz, 5 s load, one final explicit gzip
snapshot save (`--scale <n> --clients 8 --seconds 5 --json`; p50/p95/max are
per-tick ms from `WorldServer.getMetrics()` via the after-step hook):

| Config | Entities (start→end) | p50 | p95 | max | slowTicks | snapshot raw → gzip container | max saveNow |
|---|---|---|---|---|---|---|---|
| scale 1 baseline | 163→171 | 0.93 | 1.73 | 6.23 | 0 | 28.8 KB → 4.5 KB | 13.9 ms |
| scale 2 baseline | 640→648 | 1.17 | 2.30 | 8.51 | 0 | 96.3 KB → 11.5 KB | 16.2 ms |
| scale 4 baseline | 2548→2556 | 1.82 | 2.89 | 18.11 | 0 | 370.5 KB → 38.7 KB | 19.3 ms |
| scale 6 baseline | 5728→5736 | 3.23 | 4.85 | 31.84 | 0 | 829.9 KB → 83.7 KB | 37.2 ms |
| scale 8 baseline | 10180→10188 | 5.02 | 8.00 | 49.53 | 0 | 1474.0 KB → 147.4 KB | 60.7 ms |
| scale 4 `ACTIVE_RADIUS=24` | 2548→2556 | 1.52 | 2.21 | 16.12 | 0 | 361.7 KB → 30.5 KB | 21.9 ms |
| scale 4 `LOD_SECTOR=16 LOD_RADIUS=24 LOD_LINGER=40` | 2548→2556 | 1.90 | 3.01 | 17.84 | 0 | 362.0 KB → 30.8 KB | 25.2 ms |
| scale 6 `ACTIVE_RADIUS=24` | 5728→5736 | 2.38 | 2.91 | 25.45 | 0 | 809.8 KB → 65.1 KB | 33.8 ms |
| scale 6 `LOD_SECTOR=16 LOD_RADIUS=24 LOD_LINGER=40` | 5728→5736 | 2.12 | 3.35 | 25.75 | 0 | 810.0 KB → 65.4 KB | 34.4 ms |
| scale 8 `ACTIVE_RADIUS=24` | 10180→10188 | 3.66 | 4.65 | 43.52 | 0 | 1438.5 KB → 114.0 KB | 52.1 ms |
| scale 8 `LOD_SECTOR=16 LOD_RADIUS=24 LOD_LINGER=40` | 10180→10188 | 3.22 | 4.06 | 41.66 | 0 | 1438.5 KB → 114.0 KB | 50.7 ms |

At scale 8 baseline wildlife `enemiesSystem` EMA ~2.1 ms/tick; after sector LOD
it drops to ~0.3 ms/tick (exact active radius ~0.5 ms), cutting total tick p50
~36% for moving-player load. LOD outputs differ from baseline as expected
(sleeping wildlife does not wander/hunt; snapshot positions/size differ). The
50 ms tick budget was occasionally exceeded in longer 10 s/32-client join-storm
runs (single slow tick 89 ms on the join tick; several 50–90 ms spikes in
chaos/auto-save runs), while steady-state p50/p95 stayed far below 50 ms.
Deterministic parity is covered by
`tests/survival/{lod,active-radius,perf-equivalence,world-scale}.test.ts` and
the existing survival suite (327 tests across 24 files incl. LOD/scale,
island-town and island-life additions).

Large-scale benchmark (`--entities 10000 --clients 32 --seconds 10 --json`,
synthetic game) measured 203 ticks, p50 4.43 ms, p95 5.02 ms, max 27.3 ms,
RSS 125→230 MB, snapshot raw 1.51 MB / gzip 70.5 KB, 32 clients receiving
2.7 MB/s state traffic. For survival `--scale 8 --clients 32 --seconds 10
--json` measured 10,180→10,212 entities, 211 ticks, p50 9.41 ms, p95 11.84 ms,
p99 16.9 ms, max 89.2 ms (1 slow join tick), RSS 170→398 MB peak, raw snapshot
1.49 MB / gzip 148.5 KB, 13.4 MB/s state traffic (including 32 × ~600 KB
initial map payloads), 0 command/error failures. See `docs/design.md` for
kernel-level details and soak/chaos results.

## Components (`games/survival/components.ts`)

All must be included in the game's `components` list (so snapshots resolve them).

| Component | Shape | replicated | persist |
|---|---|---|---|
| `PlayerInfo` | `{ name: string }` | `true` | `true` |
| `Health` | `{ current: number; max: number }` | `true` | `true` |
| `Needs` | `{ hunger: number; maxHunger: number; thirst: number; maxThirst: number }` | `true` | `true` |
| `Inventory` | `{ slots: Array<InventorySlot \| null> }` (8 slots); `InventorySlot = { itemId: string; count: number; durability?: number; spoilAtTick?: number }` | `"owner"` | `true` |
| `Equipment` | `{ tool: string \| null; weapon: string \| null }` | `true` | `true` |
| `ResourceNode` | `{ remaining: number; respawnAtTick: number }` | `true` | `true` |
| `WorldClock` | `{ day: number; timeOfDay: number; phase: "day" \| "night" }` | `true` | `true` |
| `Weather` | `{ kind: "clear" \| "overcast" \| "rain" \| "storm" }` | `true` | `true` |
| `Season` | `{ name: "spring" \| "summer" \| "autumn" \| "winter" }` | `true` | `true` |
| `Tide` | `{ level: "low" \| "high"; value: number }` | `true` | `true` |
| `Crop` | `{ growth: number; ready: boolean }` | `true` | `true` |
| `Status` | `{ cold: boolean; nearFire: boolean }` (derived) | `true` | `false` |
| `Campfire` | `{ fuelTicks: number; maxFuelTicks: number; lit: boolean }` | `true` | `true` |
| `Corpse` | `{ name: string; items: Array<InventorySlot \| null>; expiresAtTick: number }` | `true` | `true` |
| `Chest` | `{ slots: Array<InventorySlot \| null> }` (12 slots, `CHEST_SLOTS = 12`) | `true` | `true` |
| `SpawnPoint` | `{ x: number; y: number; space: string }` (optional on player; absent = default spawn) | `true` | `true` |
| `Portal` | `{ targetSpace: string; targetX: number; targetY: number }` | `true` | `true` |
| `Trader` | `{ name: string }` | `true` | `true` |
| `HuntCycle` | `{ lastNightDay: number; lastDay: number; lastBoarDay: number }` | `false` | `true` |
| `Ecology` | `{ spaces: Record<space, { vegetation: number; starvationDeaths: number; birthsSuppressed: number }>; weather: Record<space, { kind: WeatherKind; modifier: number }>; migration: { lastDay, lastSeason, totalIn, totalOut, events, bySpace: Record<space, { in, out, lastSeason }>, last: MigrationRecord \| null }; disease: Record<space, { active, kind, infected, peakInfected, population, startedDay, endedDay, outbreaks, deaths, recovered, birthsSuppressed, immunityDays, lastDay }> }` (all `SPACE_IDS`; `weather`/`migration`/`disease` optional in legacy snapshots and normalized by `ensureEcology`) | `true` | `true` |
| `Intent` | `{ dx: number; dy: number }` | `false` | `false` |
| `Dead` | `{ respawnAtTick: number }` | `false` | `true` |
| `ActionCooldowns` | `{ attackReadyTick: number; drinkReadyTick: number; gatherReadyTick: number; portalReadyTick: number; fishReadyTick: number }` | `false` | `false` |
| `EnemyBrain` | `{ targetEid: number \| null; attackReadyTick: number; wanderX: number; wanderY: number; nextWanderTick: number; homeX: number; homeY: number }` | `false` | `false` |
| `QuestLog` | `{ quests: Record<questId, { status: "active" \| "completed"; progress: Record<objectiveId, number>; acceptedAtTick: number; updatedAtTick: number; completedAtTick: number \| null }> }` | `true` | `true` |
| `Achievements` | `{ unlocked: Record<achievementId, number> }` (achievement id → unlock tick) | `true` | `true` |
| `Factions` | `{ reputation: Record<factionId, number>; pledgedFaction: string \| null; lastSupplyDay: number }` | `true` | `true` |

Entity kinds:
- `world` — global singleton (no transform): `WorldClock`, `Weather`, `Season`,
  `Tide`, `HuntCycle`, `Ecology`.
- `player` — `PlayerInfo`, `Health`, `Needs`, `Inventory`, `Equipment`, `Status`,
  `QuestLog`, `Achievements`, `Factions`, `Intent`, `ActionCooldowns`, transform.
  Dead players also carry `Dead`; players with a home bed carry `SpawnPoint`.
  Progression components live on the participant-owned player entity (ownerKey =
  participantKey), so reconnect/restore keeps them without global gameState.
- `tree`, `stone`, `driftwood`, `berry_bush`, `iron_rock`, `herb` — resources
  (`ResourceNode` + transform).
- `crop` — player-planted crop (`Crop` + transform; no ownerKey).
- `campfire` — structure (transform + `Campfire`; no ownerKey). Stays in the world
  even after burning out.
- `chest` — storage structure (transform + `Chest` with 12 slots; no ownerKey).
- `wall`, `bed` — structures (transform only; no ownerKey; no `Health`, so they
  cannot be attacked and are removed only by `deconstruct`).
- `corpse` — transform + `Corpse`; no ownerKey. Spawned on player death when the
  player carried items; removed on loot-empty or expiry.
- `portal` — transform + `Portal` (replicated/persisted; no ownerKey). Placed one
  per space on fresh `onCreate`; persisted in snapshots and never recreated on
  restore.
- `trader` — transform + `Trader { name: "流浪商人" }` (replicated/persisted; no
  ownerKey). Exactly one deterministic trader in `"default"` on fresh `onCreate`
  (none on `"islet"`); persisted in snapshots and never recreated on restore.
- `boar`, `wolf` — hostile enemies (`Health` + `EnemyBrain` + transform).
- `rabbit` — passive wildlife (`Health` 10 + `EnemyBrain` + transform; no attacks).

`Status` and `EnemyBrain` are `persist: false`; snapshots omit them and systems
recompute them after restore.

### Island-town scenario-only components and entity kinds

These exist only in the scenario game (`survivalGame.components` = 30 when
`SURVIVAL_SCENARIO=island-town`); they are never in the default
`ALL_COMPONENTS` (27) and default entity kinds above are unchanged
(`games/survival/island-town.ts`, details in
[`docs/island-town.md`](island-town.md)):

| Component | Shape | replicated | persist | cadence |
|---|---|---|---|---|
| `Villager` | `{ id: string; name: string; role: "gatherer" \| "builder" \| "settler" }` | `true` | `true` | every 4 ticks |
| `Settlement` | `{ center: {x,y}; stock: {wood,stone}; buildings: {campfire,shelter,storehouse,workshop}; lastPlanTick; startedTotal; completedTotal; founded }` (global `world` singleton) | `true` | `true` | every 5 ticks |
| `ConstructionSite` | `{ id: string; kind: "campfire" \| "shelter" \| "storehouse" \| "workshop"; progress; required; startedTick }` | `true` | `true` | every 3 ticks |

- `villager` — transform + `Villager` only (no `PlayerInfo`/`Inventory`/
  `Needs`/`Health`); deterministic island spawns with ids `villager-NNN`,
  names `岛民-NNN`.
- `construction-site` — transform + `ConstructionSite`; an in-progress town
  building, replaced on completion by the final entity at the same transform.
- `shelter`, `storehouse`, `workshop` — completed town buildings (transform
  only, no ownerKey); campfires are ordinary `campfire` entities with
  `Campfire`.

### Island-life scenario-only components and entity kinds

These exist only when `SURVIVAL_SCENARIO=island-life`
(`survivalGame.components` = 36 = 27 base + 9 life; `Villager` is reused from
island-town; never in default `ALL_COMPONENTS`; `games/survival/island-life.ts`,
details in [`docs/island-life.md`](island-life.md)):

| Component | Shape | replicated | persist | cadence |
|---|---|---|---|---|
| `Villager` | `{ id: string; name: string; role: "settler" }` | `true` | `true` | every 4 ticks |
| `LifeAgent` | `{ id, name, hunger, thirst, energy, warmth, social, health, goal, action, settlementId: string \| null, stage: LifeStage }` (needs 0..100 satiety-style; goal/action codes; persisted settlement membership and stage) | `true` | `true` | every 4 ticks |
| `LifeCreature` | `{ species: "rabbit" \| "boar" \| "wolf", energy, water, sex: "m" \| "f", ageTicks, cooldownUntilTick, herdId }` (`herdId` persistent/replicated herd/warren/pack id; islet `islet-rabbit`/`islet-boar`) | `true` | `true` | every 4 ticks |
| `LifeShelter` | `{ ownerId: string; capacity: number }` (6) | `true` | `true` | every 8 ticks |
| `LifeBonds` | `{ bonds: Array<{ id, familiarity, trust, talks }> }` (≤12) | `false` | `true` | — |
| `LifeEcology` | `{ width: 64; height: 64; grass: number[]; moisture: number[]; fish: number[]; stats?: LifeStatsCounters }` on the global `world` singleton (persisted cumulative counters survive restore/offline) | `false` | `true` | — |
| `LifeSettlements` | `{ settlements: LifeSettlement[]; nextId: number }` with `LifeSettlement = { id, x, y, stage, members, campfires, litCampfires, shelters, shelterCapacity, storehouses, storageCapacity, storageFood, storageWood, storageStone, workshops, crops, tools, foodUnits, stableTicks, foundedTick, stageSinceTick }` on the global `world` singleton | `true` | `true` | every 10 ticks |
| `LifeStorage` | `{ capacity: number; stock: { berry, raw_fish, raw_meat, cooked_fish, cooked_meat, wood, stone } }` (capacity 60 on build, validation requires positive integer; exact stock keys and non-negative integer counts; total ≤ capacity; stored stock does not spoil) on kind `storehouse` entities only (every storehouse must have it; rejected on non-storehouse entities) | `true` | `true` | every 8 ticks |
| `LifeTasks` | `{ tasks: LifeTask[]; goals: LifeSettlementGoal[]; nextId: number }` with `LifeTask = { id, settlementId, kind, progress, target, assigneeId, createdTick, updatedTick, expiresTick }` and `LifeSettlementGoal = { settlementId, stage, targetStage, maintain, requirements, metCount, totalCount, updatedTick }` (global `world` singleton; strict restore validation; saved tasks/goals kept until next 30-tick cadence) | `true` | `true` | every 10 ticks |

- `villager` — transform + `Villager` (id `islander-NNN`, name `岛民-NNN`,
  role `settler`) + `Inventory` (8 slots, owner-only so unowned inventories are
  not replicated) + `LifeAgent` + `LifeBonds`; no `PlayerInfo`/`Needs`/`Health`;
  `LifeAgent` starts with `settlementId:null, stage:"survival"` and is updated
  every 30 ticks by `lifeSettlementSystem`.
- `shelter` — transform + `LifeShelter` (shared, owner always allowed, capacity
  6); campfires are ordinary `campfire` entities with `Campfire` built lit.
- `storehouse` — transform + `LifeStorage` (camp+ one per settlement, strict
  own-settlement ownership; multiple own storehouses selected nearest-first,
  neighbor storehouses never used; no player command); `workshop` —
  transform-only building (village/town one per settlement; a live own
  workshop speeds NPC tool craft from 30→20 ticks, neighbor workshops never
  apply); `crop` — existing `Crop` + transform (village/town planted berry
  plots owned only by the strictly nearest settlement center within 20, ties
  unowned; harvest +2 berries resets `{growth:0,ready:false}`; base
  `cropsSystem` grows them and players can `gather` them normally). Every
  `storehouse` must have valid positive-capacity `LifeStorage`; `LifeStorage`
  on non-storehouse entities is rejected on restore.
- `rabbit`/`boar`/`wolf` — existing kinds + `Health` + `LifeCreature` (energy/
  water persisted to 3 decimals; `herdId` group membership/community);
  main-island animals spawn in compact herds (`life-herds.ts`: default 7
  rabbit warrens, 5 boar sounders, 1 wolf pack of 4 with 2m/2f) and remain
  cohesive (territory/roam/forage, herd alarm, pack hunting with kill sharing
  and cooldown, offspring inherit herd id); islet rabbits/boars carry
  `LifeCreature` (`islet-rabbit`/`islet-boar`) but are not driven by
  `lifeAnimalSystem`.
- Task board and stage goals (`LifeTasks`) live on the global `world` singleton; task
  actions reuse existing action codes (`gathering`/`storing`/`crafting`) and
  task/goal events are `life-event` kind `task` (`phase: created|completed|
  expired`).

## Content (`games/survival/content.ts`)

Items (id, label, stack, kind, optional durability/spoil fields, effect):

| id | label | stack | kind | extra / effect |
|---|---|---|---|---|
| `wood` | 木头 | 20 | material | also campfire fuel |
| `stone` | 石头 | 20 | material | — |
| `berry` | 浆果 | 10 | food | hunger +12, thirst +4; `spoilTicks: 600`, `spoilInto: "rotten"` |
| `raw_meat` | 生肉 | 10 | food | hunger +18, health -5 (min 1); `spoilTicks: 600`, `spoilInto: "rotten"` |
| `cooked_meat` | 熟肉 | 10 | food | hunger +40, health +10; `spoilTicks: 1200`, `spoilInto: "rotten"` |
| `raw_fish` | 生鱼 | 10 | food | hunger +15, health -3 (min 1, then normal regen); `spoilTicks: 600`, `spoilInto: "rotten"` |
| `cooked_fish` | 烤鱼 | 10 | food | hunger +35, health +8; `spoilTicks: 1200`, `spoilInto: "rotten"` |
| `rotten` | 腐肉 | 10 | food | hunger +4, health -10 (min 1) |
| `axe` | 斧头 | 1 | tool | toolType `axe` (required for trees); `maxDurability: 80` |
| `spear` | 长矛 | 1 | weapon | attack 12; `maxDurability: 50` |
| `fishing_rod` | 鱼竿 | 1 | tool | toolType `fishing` (required for `fish`); `maxDurability: 40` |
| `pickaxe` | 镐 | 1 | tool | toolType `pickaxe` (required for `iron_rock`); `maxDurability: 80` |
| `iron_ore` | 铁矿石 | 20 | material | — |
| `iron_ingot` | 铁锭 | 20 | material | smelted at a lit campfire |
| `iron_axe` | 铁斧 | 1 | tool | toolType `axe` (works on trees); `maxDurability: 200` |
| `iron_spear` | 铁矛 | 1 | weapon | attack 20; `maxDurability: 120` |
| `herb` | 草药 | 10 | food | health +25 (clamped max, no hunger/thirst change); non-perishable (no spoil) |
| `campfire` | 篝火 | 3 | placeable | places kind `campfire` (lit, with initial fuel) |
| `chest` | 箱子 | 5 | placeable | places kind `chest` (transform + `Chest` with 12 empty slots) |
| `wall` | 木墙 | 10 | placeable | places kind `wall` (transform only; blocks movement) |
| `bed` | 简易床 | 1 | placeable | places kind `bed` (transform only; sets `SpawnPoint`) |

`ItemDef` also carries optional `maxDurability`, `spoilTicks`, `spoilInto`;
`buildContentPayload()` serializes all item fields (including `rotten`).

Recipes (id, label, inputs, station?):
- `axe`: `{ wood: 2, stone: 1 }`
- `spear`: `{ wood: 2, stone: 1 }`
- `campfire`: `{ wood: 3, stone: 2 }`
- `cooked_meat`: `{ raw_meat: 1 }`, station `campfire` (nearest campfire within
  3.0 must have `Campfire.lit === true`)
- `fishing_rod`: `{ wood: 3, stone: 1 }` (no station)
- `cooked_fish`: `{ raw_fish: 1 }`, station `campfire` (nearest campfire within
  3.0 must have `Campfire.lit === true`)
- `chest`: `{ wood: 4 }`
- `wall`: `{ wood: 2 }`
- `bed`: `{ wood: 4, berry: 2 }`
- `pickaxe`: `{ wood: 2, stone: 2 }` (no station)
- `iron_ingot`: `{ iron_ore: 1, wood: 1 }`, station `campfire` (nearest campfire
  within 3.0 must have `Campfire.lit === true`)
- `iron_axe`: `{ iron_ingot: 2, wood: 2 }` (no station)
- `iron_spear`: `{ iron_ingot: 2, wood: 2 }` (no station)

Trades (barter offers, `TRADES`: readonly `TradeOffer[]`; `TradeOffer = { id,
label, give: { itemId, count }, get: { itemId, count } }`):
- `berry_for_wood`: label `3 浆果 → 2 木头`, give `3 × berry` → get `2 × wood`
- `herb_for_stone`: label `1 草药 → 2 石头`, give `1 × herb` → get `2 × stone`
- `fish_for_ingot`: label `2 生鱼 → 1 铁锭`, give `2 × raw_fish` → get `1 × iron_ingot`

Helpers `getTradeOffer(offerId)` (returns the matching offer or `undefined`)
and `isTradeOfferId(id)` (type guard) are exported alongside `TRADES`.

Command catalog (`buildContentPayload().commands`):
`buildContentPayload()` returns
`{ items, recipes, commands, trades, quests, achievements, factions }` (plain
JSON-serializable, fresh copies per call, including fresh nested trade
`give`/`get` objects and fresh quest/achievement/faction copies). In the
island-town scenario only, the join `content` event uses
`buildIslandTownContentPayload()` which adds `scenario`
(`{ id: "island-town", seed, mapSize, npcCount, targets }`) and `buildings`
(`TownBuildingDef[]` with `kind`, `label`, `cost`, `workTicks`, optional
`capacity`, `description`); the default payload has neither key. In the
island-life scenario only, the join `content` event uses
`buildIslandLifeContentPayload()` which adds `scenario`
(`{ id: "island-life", seed, mapSize, npcCount, ecologyGrid: 64,
ecologyStepTicks: 30, stages: { order, labels, thresholds (incl.
minStorehouses/minWorkshops), regressTicks } }`) and `life` (`goals` incl.
`build_storehouse`/`build_workshop`/`farm`/`stockpile`/`leisure`/`task_food`/
`task_harvest`/`task_tool` (16 codes incl. `idle`), `actions` incl.
`farming`/`storing`/`relaxing`/`healing`, `buildings`
`{ campfire: { cost: { wood: 3, stone: 2 }, workTicks: 40 }, shelter: { cost:
{ wood: 5, stone: 1 }, workTicks: 60, capacity: 6 }, storehouse: { cost:
{ wood: 6, stone: 2 }, workTicks: 90, capacity: 60 }, workshop: { cost:
{ wood: 6, stone: 3 }, workTicks: 100 } }`); the default payload has neither
key and no new commands are added. `commands` is
keyed by every registered key of `survivalCommands` with the exact same set (19
commands): `move`, `gather`, `use`, `craft`, `place`, `plant`, `store`, `take`,
`sethome`, `deconstruct`, `drink`, `attack`, `fish`, `say`, `refuel`, `loot`,
`trade`, `quest`, `faction`.
Each value is
`{ description: string; payload?: Record<string, string> }` where
`description` is a short Chinese description and `payload` maps each expected
payload field to a type/required hint (omitted entirely for no-payload
commands):

| command | payload hints | description |
|---|---|---|
| `move` | `dx: number`, `dy: number` | 移动角色（方向向量，长度会被限制为 1） |
| `gather` | `target: number (optional entity id)` | 采集附近的资源节点或成熟作物 |
| `use` | `slot: number (0-7)` | 使用背包中的食物、工具或武器 |
| `craft` | `recipeId: string` | 按配方制作物品（部分配方需要点燃的篝火） |
| `trade` | `offerId: string` | 在商人附近按报价以物易物 |
| `place` | `slot: number (0-7)`, `x: number`, `y: number` | 在附近地面放置可放置物品 |
| `plant` | `slot: number (0-7)`, `x: number`, `y: number` | 种下一颗浆果（需要背包中有浆果） |
| `store` | `slot: number (0-7)`, `target: number (optional chest entity id)` | 将背包物品存入附近的箱子 |
| `take` | `slot: number (chest slot 0-11)`, `target: number (optional chest entity id)` | 从附近的箱子取出物品 |
| `sethome` | — | 在附近的床边设置重生点 |
| `deconstruct` | — | 拆除附近的可拆除建筑（不返还材料） |
| `drink` | — | 饮用附近淡水以恢复口渴值 |
| `attack` | — | 攻击最近的敌人或可狩猎动物（可使用武器） |
| `fish` | — | 在附近水域钓鱼（需要装备鱼竿） |
| `say` | `text: string (1-120 chars)` | 向所有玩家发送聊天消息 |
| `refuel` | — | 为附近的篝火添加木头燃料 |
| `loot` | — | 搜刮附近遗体中的物品 |
| `quest` | `action: string (list \| status \| accept \| complete)`, `questId: string (required for accept/complete)` | 查看、接受或交付生存任务 |
| `faction` | `action: string (status \| pledge \| supply)`, `factionId: string (required for pledge)` | 查看阵营声望、宣誓效忠或领取阵营补给 |

Agents (including the MCP `world_content` tool, which returns the whole content
payload) can discover every command, its purpose and payload fields directly
from the `content` event. `COMMAND_CATALOG` in `content.ts` is the source
constant.

Resources (`ResourceNode`): tree (requires equipped tool matching toolType `axe`,
e.g. `axe` or `iron_axe`): yields `wood` ×1, max 3, respawn 600 ticks; stone:
yields `stone` ×1, max 2, respawn 400; driftwood: yields `wood` ×1, max 2,
respawn 300; berry_bush: yields `berry` ×1, max 3, respawn 240; iron_rock
(requires equipped tool matching toolType `pickaxe`): yields `iron_ore` ×1,
max 2, respawn 600; herb (hand-gatherable, no tool): yields `herb` ×1, max 2,
respawn 400. Entity kind equals resource type. On depletion (`remaining → 0`)
set `respawnAtTick = tick + respawnTicks`; a system restores `remaining` to max
when due (`respawnAtTick = 0`).
- Default island `RESOURCE_SPAWN_SPECS`: tree 35 (forest), stone 12 (rock),
  driftwood 12 (sand), berry_bush 15 (grass/forest), iron_rock 6 (rock), herb 10
  (grass); initial total 90.
- Islet `ISLET_RESOURCE_SPAWN_SPECS` / `ISLET_RESOURCE_COUNTS`: tree 18, stone 8,
  driftwood 5, berry_bush 6, iron_rock 4, herb 6; initial total 47.

Creature tuning:
- Boar: health 40, damage 6, attack cooldown 10 ticks, range 1.3, aggro 6,
  speed 2.6, wander speed 1.2 radius 6 every 80 ticks. Threats are living
  players OR living wolves within `aggroRadius = 6` in the same space; targets
  the nearest threat (distance tie → ascending entity id) and chases/attacks
  with its stats. If its target is a wolf and reaches Health ≤ 0 it destroys
  the wolf and emits `hunted` (predator boar, prey wolf); boars never target
  rabbits. Existing boar vs player behavior is unchanged. Default island
  initial `BOAR_COUNT = 6`, daily minimum `BOAR_MIN_PER_DAY = 5`; islet initial
  `ISLET_BOAR_COUNT = 2`, daily minimum `ISLET_BOAR_MIN_PER_DAY = 2`; floor
  replenishment spawns at most `BOAR_DAILY_SPAWN = 2` per day per space toward
  the minimum, then seasonal births up to the cap.
- Wolf: health 30, damage 8, attack cooldown 10 ticks, range 1.3, aggro 11,
  speed 3.8, wander speed 1.2 radius 6 every 80 ticks. Targeting priority:
  1. nearest living player within `aggroRadius = 11` in the same space
  (unchanged); 2. if no player is in aggro, the nearest living prey of kind
  `rabbit` or `boar` (Health > 0, same space) within `WOLF_HUNT_RADIUS = 7`
  (distance tie → ascending entity id). Chases/attacks with the existing wolf
  stats/cooldown/range (`hit` payload unchanged). When prey Health reaches ≤ 0
  the prey is destroyed, `hunted` is emitted with predator wolf/prey kind and
  no `raw_meat`/item is dropped (the predator consumes it). Wolves never target
  wolves. Night spawn count 2 per occupied space (spaces with at least one
  living player); no players in a space means no wolves there.
- Rabbit: passive (damage 0, no attacks), health 10, flees the nearest living
  threat whose kind is in `RABBIT_FLEE_THREAT_KINDS = ["player", "wolf"]`
  within `RABBIT_FLEE_RADIUS = 4` (same space, distance tie → ascending entity
  id) at `RABBIT_SPEED = 3.2`, wanders at `RABBIT_WANDER_SPEED = 1.4` within
  `RABBIT_WANDER_RADIUS = 4` of home, re-picks its deterministic wander
  direction every `RABBIT_WANDER_INTERVAL_TICKS = 50` ticks. Boars are not
  threats and never attack rabbits. Player kills drop `raw_meat` ×1; predator
  kills emit `hunted` with no item drop. Default island initial
  `RABBIT_COUNT = 10`, daily minimum `RABBIT_MIN_PER_DAY = 8`; islet initial
  `ISLET_RABBIT_COUNT = 4`, daily minimum `ISLET_RABBIT_MIN_PER_DAY = 4`;
  floor replenishment fills to the minimum, then seasonal births apply up to
  the cap.
- Predator/prey constants (exported from `content.ts`/game index):
  `WOLF_HUNT_RADIUS = 7`, `RABBIT_FLEE_THREAT_KINDS = ["player", "wolf"]`,
  `BOAR_THREAT_KINDS = ["player", "wolf"]`.
- Seasonal births and caps (per space per day):
  - `SEASON_FAUNA_BIRTHS` (default): `spring { rabbit: 2, boar: 1 }`,
    `summer { rabbit: 2, boar: 1 }`, `autumn { rabbit: 1, boar: 0 }`,
    `winter { rabbit: 0, boar: 0 }`.
  - `ISLET_SEASON_FAUNA_BIRTHS` (islet): `spring { rabbit: 1, boar: 1 }`,
    `summer { rabbit: 1, boar: 1 }`, `autumn { rabbit: 1, boar: 0 }`,
    `winter { rabbit: 0, boar: 0 }`.
  - Caps: `RABBIT_CAP_DEFAULT = 18`, `BOAR_CAP_DEFAULT = 10`,
    `ISLET_RABBIT_CAP = 9`, `ISLET_BOAR_CAP = 5`. Helper exports:
    `birthsForSeason(space, season)`, `rabbitCap(space)`, `boarCap(space)`,
    alongside existing `rabbitMinPerDay`/`boarMinPerDay`.

Portals (`portals.ts` constants re-exported from `content.ts`):
- `PORTAL_RADIUS = 1.0`, `PORTAL_COOLDOWN_TICKS = 20`, `PORTAL_SAFE_DISTANCE = 1.5`.
- `getPortalSpawns()` deterministically plans two `portal` entities for fresh
  worlds: one in `"default"` ~6 tiles from the default spawn, one in `"islet"`
  ~3 tiles from the islet spawn. Membership: transform in the source space plus
  `Portal { targetSpace, targetX, targetY }`. Source and target points are
  walkable, non-floodable at any tide (`findSafeTileCenter` /
  `isPositionSafeFromTide` with player radius), and destination targets are at
  least `PORTAL_SAFE_DISTANCE` from the destination portal entity. Portals are
  created only in `onCreate`; they persist in snapshots and are not recreated on
  restore. Initial and replenished resources/wildlife avoid portal proximity
  (tile centers within 1.5) and spawn areas; portals are not included in offline
  teleport simulation.

Seasons (`content.ts`, exported):
- `SEASON_ORDER = ["spring", "summer", "autumn", "winter"]`,
  `SEASON_DAYS = 2` (each season lasts 2 in-game days = 2400 ticks; day length
  stays 1200 ticks).
- `seasonForDay(day)` = `SEASON_ORDER[floor((max(1, day) - 1) / SEASON_DAYS) % 4]`;
  `seasonForTick(tick)` uses the tick's clock day (`floor(tick / 1200) + 1`).
  Days 1–2 spring, 3–4 summer, 5–6 autumn, 7–8 winter, repeating.

Crops (`content.ts`, exported):
- `CROP_MATURE_GROWTH = 400`, `SEASON_GROWTH_MULTIPLIER = { spring: 1.2,
  summer: 1.0, autumn: 0.7, winter: 0.25 }`, `PLANT_RANGE = 3.0`,
  `CROP_MIN_ENTITY_DISTANCE = 0.8`, `CROP_BERRY_YIELD = 2`.

On fresh world (`onCreate`): spawn singleton `world` entity (`WorldClock` day 1,
`Weather` clear, `Season` spring, `Tide { level: "low", value: 0 }`,
`HuntCycle { lastNightDay: 0, lastDay: 1, lastBoarDay: 1 }`, `Ecology`
initialized by `initialEcology()` with `vegetation = 0.85 * capacity` per space
and zero counters); place the two
`portal` entities via `getPortalSpawns()` (one per space, see Portals). Then for
each space (`"default"` first, then `"islet"`) place resources deterministically
(via seeded PRNG) on matching walkable, non-floodable tiles, avoiding tiles
within 1.5 of portals and the space spawn area:
- Default island: 12 driftwood (sand), 12 stone (rock), 35 tree (forest), 15
  berry_bush (grass/forest), 6 iron_rock (rock), 10 herb (grass); 6 boars on
  grass/forest at least 12 tiles from spawn; 10 rabbits deterministically on
  grass/forest at least 5 tiles from spawn.
- Islet: 5 driftwood, 8 stone, 18 tree, 6 berry_bush, 4 iron_rock, 6 herb
  (`ISLET_RESOURCE_SPAWN_SPECS`); 2 boars (`ISLET_BOAR_COUNT`) at least 6 tiles
  from spawn; 4 rabbits (`ISLET_RABBIT_COUNT`) at least 4 tiles from spawn.

After default-space ecology is placed, `onCreate` creates the single `trader`
in `"default"` (never in `"islet"`) at the deterministic safe tile
`TRADER_SPAWN` (near the default spawn, away from the spawn tile and portal);
it additionally avoids every existing default-space entity by at least 1.0 tile
(falling back to the nearest safe tile within 6 tiles if the preferred tile is
occupied), so no initial resource/wildlife overlaps the trader. The islet
ecology is then spawned. Daily replenishment planners treat the trader as an
occupied transformed entity just like resources/structures.

No duplicates within a space, all on walkable non-floodable tiles within
bounds, and all resource/wildlife spawns avoid portal proximity (tile centers
within 1.5) and spawn areas. Restores never call `onCreate` (so the persisted
trader is not duplicated).

## Rules & tuning

- Tick rate default 20 (`dtMs = 50` at 20tps); always use `ctx.dtMs` / `ctx.tick`.
  Everything is deterministic; no `Math.random` or wall-clock time.
- Space-aware gameplay: movement, enemy/rabbit AI, collision, tide flooding and
  all command checks use `resolveSpaceMap(entity.transform.space)`. Commands
  (`place`, `plant`, `deconstruct`, `store`, `take`, `sethome`, `gather`,
  `craft`, `drink`, `loot`, `attack`, `refuel`, `trade`) only consider
  entities/crops/walls/campfires/chests/beds/corpses/traders/water in the
  player's space and map.
  Respawn uses `SpawnPoint` including its `space` when present, otherwise the
  default island spawn offset in `"default"`. New players spawn in `"default"`.
- Movement speed 4.5 tiles/s. Input intent `(dx,dy)` is clamped to unit length.
- Needs: hunger 100, thirst 100 start at 70; base decay 0.35/s hunger, 0.45/s
  thirst. At 0, health loses 2/s (each empty need adds damage). Health regenerates
  0.5/s up to max only when **not cold** and hunger > 40 and thirst > 40.
  Health max/start 100.
- Day length 1200 ticks (60s at 20tps): `timeOfDay = (tick % 1200) / 1200`,
  `day = floor(tick / 1200) + 1`, `phase = timeOfDay < 0.7 ? "day" : "night"`.
  `WorldClock` (world entity) updated every tick.

### Seasons, weather, cold and Status

- `clockSystem` derives the current season from the clock day
  (`seasonForDay(day)`), stores `Season` on the world entity (updating when
  missing or changed), and emits `"season" { name, day }` to all sessions only
  when the season name differs from the previously stored name. Initial
  `onCreate` season is `"spring"`; a restored midsummer entity keeps its
  persisted `Season` and emits no event when the derived name is unchanged.
- Deterministic pure schedule `weatherForTick(tick)` (`content.ts`):
  `WEATHER_SEGMENT_TICKS = 300`; segment index `seg = floor(tick / 300)`.
  For `tick < 300` (first segment / opening day) weather is always `"clear"`.
  Afterwards a fixed-seed integer hash of `seg` picks from
  `clear/overcast/rain/storm` using the weights of the season containing the
  tick (`WEATHER_WEIGHTS_BY_SEASON`, exported):

  | Season | clear | overcast | rain | storm |
  |---|---|---|---|---|
  | spring | 0.45 | 0.25 | 0.20 | 0.10 |
  | summer | 0.55 | 0.20 | 0.15 | 0.10 |
  | autumn | 0.35 | 0.30 | 0.22 | 0.13 |
  | winter | 0.30 | 0.28 | 0.18 | 0.24 |

  Same tick always yields the same kind; weather varies across segments/days.
- `clockSystem` computes the weather each tick and stores `Weather` on the world
  entity. When the kind differs from the previously stored kind, it emits
  `"weather" { kind, day, tick }` to all sessions. No event is emitted when the
  computed kind equals the stored kind (including after restore when the derived
  value is unchanged). Initial `onCreate` weather is `"clear"`, so tick 1 emits no
  event.
- `needsSystem` updates each player's derived `Status` when it changes:
  - `nearFire` = within `CAMPFIRE_RANGE = 3.0` (same space) of a campfire entity
    with `Campfire.lit === true`.
  - `coldRisk` = phase `"night"` OR weather `"rain"` OR weather `"storm"` OR
    season `"winter"`.
  - `cold = coldRisk && !nearFire`.
  - Cold multiplies hunger decay by `COLD_HUNGER_MULTIPLIER = 1.25`; it blocks
    health regeneration.
  - Weather separately scales thirst decay: rain × `RAIN_THIRST_MULTIPLIER = 0.6`,
    storm × `STORM_THIRST_MULTIPLIER = 0.5`, clear/overcast ×1.
  - Unlit campfires never warm. Starvation damage is unchanged.

### Tides and floodable sand

- Exported constants (`content.ts`, implemented in `tide.ts`):
  `TIDE_PERIOD_TICKS = 600` (30s at 20tps), `TIDE_HIGH_THRESHOLD = 0.5`.
  Pure helper `tideAtTick(tick)` computes `p = (tick % 600) / 600`,
  `value = round3(0.5 - 0.5 * cos(2πp))` (0 at tick 0, 0.5 at 150/450, 1 at
  300) and `level = value >= 0.5 ? "high" : "low"`. Over each 600-tick cycle
  the tide is high for ~301 ticks and low for ~299 ticks (low around the start
  and end of the cycle, high centered on the half-period peak).
- `clockSystem` stores `Tide { level, value }` on the world entity every tick
  (rounded to 3 decimals). When the level changes from the previously stored
  level it emits `"tide" { level, value }` to all sessions. `Tide` is replicated
  and persisted; a restored entity with the same level emits no duplicate event.
- Floodable sea sand: `isTideFloodableTile(tx, ty, tile)` selects sand tiles
  (`tile === 1`) deterministically with a fixed-seed `hash32` of tile
  coordinates and threshold `TIDE_FLOODABLE_RATIO = 0.42` (`hash / 2^32 <
  0.42`); the same coordinate hash applies to each map. A tile is flooded at a
  tick iff `tideAtTick(tick).level === "high"` and it is floodable sand:
  `isTileTideFloodedAt(map, tx, ty, tick)`. `Tide` remains a single global
  world-level component; all spaces' floodable tiles use the same tide level.
- Helpers: `isTileWalkableAtTime(map, tx, ty, tick)` (water/bounds/flood),
  `isPositionWalkableAtTime(map, x, y, radius, tick)` and
  `isWalkableAtTime(map, x, y, tick, radius = 0.3)` check the entity circle
  samples; `moveWithCollision(map, x, y, dx, dy, radius, tick = 0)` accepts the
  current tick. Movement and enemy AI pass `ctx.tick`.
- High-tide collision: entities on dry land cannot walk into flooded sand (the
  circle is blocked like water). Escape rule: if the entity's current circle
  already touches a flooded tile (e.g. the tide rose under it), it may move as
  long as the destination stays in bounds and off deep water, so it can walk
  out and is never trapped. Entities can therefore stand in shallow flood
  during high tide and leave it, but dry-land entities cannot enter it.
- `place` and `plant` reject targets whose tile is not walkable at the current
  tick (including tide-flooded sand) with the usual warn notices. `drink`
  continues to use fresh water tiles only (`nearestWaterDistance` on water).
- Resource/spawn planning avoids floodable tiles (driftwood remains on
  non-floodable sand); player spawns skip floodable tiles.
- `buildMapPayload(mapOrSpace?, space?)` (and the `map` event) includes
  `space: string`, `name: string` (`主岛`/`副岛` in default survival; `希望岛`/`副岛`
  in the island-town scenario), plus existing `width`,
  `height`, `tiles`, `biomes`, and per-map `floodable: number[]`: sorted
  ascending row-major tile indices (`ty * width + tx`) of floodable sand tiles
  matching `isTideFloodableTile`. Accepts a map and/or space name and defaults
  to the default island; `buildMapPayload("islet")`, `buildMapPayload(ISLET_MAP)`
  and `buildMapPayload(ISLET_MAP, "islet")` all produce the islet payload.
- Offline: `advanceOffline` sets `Tide` on the world entity to
  `tideAtTick(toTick)` with no events; movement/collision for each space's
  entities uses that space's map with the same global tide.

### Item metadata, durability and food spoilage

- `InventorySlot` has optional `durability?: number` and `spoilAtTick?: number`;
  existing slots without them remain valid plain data. All copies (inventory
  helpers, corpse creation/copy, loot transfer, plant consumption) preserve
  these fields.
- New stacks created by item additions (`gather` resources/crops, `craft`
  output, enemy drops, loot into a new/merged slot) initialize
  `durability = maxDurability` when defined and
  `spoilAtTick = currentTick + spoilTicks` when defined. Helpers:
  `createItemSlot(itemId, count, currentTick)` and
  `addItem(inv, itemId, count, currentTick = 0)`. Pre-existing stacks without
  metadata still work: wear initializes missing durability to `maxDurability`
  before decrementing; loot/splitting preserves existing metadata and newly
  created destination stacks fill missing metadata from the item defaults using
  the current tick.
- Stacking merge: spoilable stacks keep the earliest `spoilAtTick` (min when
  both defined; keep whichever is defined when only one is). Durable items
  (`axe` 80, `spear` 50, `fishing_rod` 40, `pickaxe` 80, `iron_axe` 200,
  `iron_spear` 120) have `stack: 1`.
- Durability wear:
  - Gathering a tree with an equipped tool matching `axe` (`axe` or `iron_axe`)
    or an `iron_rock` with a tool matching `pickaxe` decrements the equipped
    tool's matching slot by 1 after the yield is added (slot with defined
    durability preferred, else first matching). Reaching 0 removes the item
    slot, clears `Equipment.tool` if it matches, emits `"item-broken"
    { entityId, itemId, slot }` to all and sends a warn notice; the gather still
    succeeds.
  - A successful attack that deals damage with an equipped weapon having
    `attack` (`spear` 12 / 50 or `iron_spear` 20 / 120) decrements its slot the
    same way. Reaching 0 removes the item, clears `Equipment.weapon`, emits
    `"item-broken"` and a warn notice; the damage/hit still applies. Fist
    attacks and non-tool gathers (driftwood, stone, berries, herbs, crops)
    cause no wear.
- Spoilage system (`spoilSystem`, ordered after `crops` and before `needs`):
  every tick, player inventories and corpse items have slots whose ItemDef has
  `spoilTicks`/`spoilInto`, whose `spoilAtTick` is defined, and where
  `tick >= spoilAtTick`, converted to `spoilInto` (if that item exists) keeping
  `count` and dropping `spoilAtTick`/`durability`. Player owners active in a
  session receive a warn `notice` `物品腐坏了：<from> → <to>` per spoiled slot;
  corpses update silently. Null/unknown/malformed slots are skipped. `rotten`
  (腐肉) is food: hunger +4, health -10 (clamped to min 1), stack 10; it does
  not spoil further.
- Offline: `advanceOffline` converts spoiled player/corpse slots using
  `toTick` (`spoilAtTick <= toTick`) with no notices/events. Expired corpses
  are destroyed first and not spoiled. `herb` has no `spoilTicks`/`spoilInto`,
  so it never spoils or turns into `rotten` online or offline (even if a
  malformed slot carries `spoilAtTick`).

### Mining, smithing and healing herbs

- New items: `pickaxe` (镐, tool, toolType `pickaxe`, stack 1, durability 80),
  `iron_ore` (铁矿石, material, stack 20), `iron_ingot` (铁锭, material, stack
  20), `iron_axe` (铁斧, tool, toolType `axe`, stack 1, durability 200),
  `iron_spear` (铁矛, weapon, attack 20, stack 1, durability 120), `herb` (草药,
  food, stack 10, health +25, no hunger/thirst fields, no spoil).
- Recipes: `pickaxe { wood: 2, stone: 2 }` (no station), `iron_ingot
  { iron_ore: 1, wood: 1 }` station `campfire` (nearest campfire within 3.0 must
  be lit; unlit/missing/far -> warn `需要在点燃的篝火旁`), `iron_axe
  { iron_ingot: 2, wood: 2 }` and `iron_spear { iron_ingot: 2, wood: 2 }` (no
  station). All crafting failures (missing inputs, station, full inventory) are
  atomic: no inputs consumed, no output added, no `craft` event.
- Resource tool matching checks the equipped tool item's `toolType` (as well as
  the legacy raw id equality), so `Equipment.tool = "iron_axe"` (toolType `axe`)
  works on trees and `pickaxe` (toolType `pickaxe`) works on `iron_rock`.
  Denied tool gathers warn `需要斧头` / `需要镐` with no node, inventory or
  cooldown mutation. `herb` nodes are hand-gatherable (no tool/wear).
- `use` on `herb` consumes 1 herb, heals health +25 clamped to `health.max`
  (existing food clamping with min 1), leaves hunger/thirst unchanged (absent
  fields default to +0), preserves stack metadata (no `spoilAtTick`), and works
  even when hunger/thirst fields are absent. `use` on `pickaxe`/`iron_axe` sets
  `Equipment.tool` to the item id; `use` on `iron_spear` sets
  `Equipment.weapon` to `iron_spear`.
- `gather` on `iron_rock` yields `iron_ore` ×1 (max 2, respawn 600) and wears
  the equipped pickaxe after the yield; breaking emits `item-broken`, clears
  the slot/`Equipment.tool` and warns while the gather succeeds. `gather` on
  `herb` yields `herb` ×1 (max 2, respawn 400), uses the standard 10-tick gather
  cooldown, and is unaffected by held tools. `iron_axe` trees wear it from its
  200 max; `iron_spear` attacks deal 20 damage and wear it from its 120 max.
- Offline `advanceOffline` uses `RESOURCE_DEFS[kind].max` for depleted due nodes,
  so `iron_rock` and `herb` restore to `remaining = 2` (`respawnAtTick = 0`)
  exactly like existing resource kinds; herbs in inventories never spoil.

### Fishing and fish cooking

- Tuning constants (`content.ts`, exported): `FISH_WATER_RANGE = 3.0`,
  `FISH_COOLDOWN_TICKS = 80`, `FISH_CATCH_CHANCE = 0.65`.
- Items: `fishing_rod` (鱼竿, kind `tool`, stack 1, toolType `fishing`,
  `maxDurability: 40`; recipe `fishing_rod` `{ wood: 3, stone: 1 }`, no
  station), `raw_fish` (生鱼, food, stack 10, hunger +15, health -3, clamp min 1,
  `spoilTicks: 600`, `spoilInto: "rotten"`), `cooked_fish` (烤鱼, food, stack 10,
  hunger +35, health +8, `spoilTicks: 1200`, `spoilInto: "rotten"`; recipe
  `cooked_fish` `{ raw_fish: 1 }`, station `campfire` requiring a lit campfire
  within 3.0). New stacks get the usual durability/spoil metadata.
- `use` on `fishing_rod` (kind tool) sets `Equipment.tool = "fishing_rod"`
  (tool items equip by item id, matching `axe`); `use` on `raw_fish`/
  `cooked_fish` consumes one and applies food effects with the existing
  clamping; spoilage converts them to `rotten` via the normal `spoilSystem` /
  offline spoilage rules.
- Deterministic catch roll: `fishCatchSucceeds(tick, entityId)` computes
  `hash32(tick, entityId, fixed salt) / 2^32 < 0.65` (`hash32` from `map.ts`,
  no `Math.random`); the same tick and entity id always agree, while different
  ticks vary, and both success and failure are reachable.
- `ActionCooldowns.fishReadyTick` (default 0; missing/malformed fields fall back
  to 0; `persist: false`, transient) tracks the next allowed cast tick.
- `fish {}` (living bound player only; payload ignored, malformed non-plain-
  object payloads ignored):
  1. Requires `Equipment.tool === "fishing_rod"` **and** a `fishing_rod` item
     slot in the player inventory; otherwise warn notice `需要装备鱼竿` with no
     side effects. If equipment matches but the rod item is missing, it is
     treated as no rod.
  2. If `tick < fishReadyTick` -> warn notice `还在等待鱼儿上钩`, no wear or
     attempt.
  3. Requires a fresh water tile (`tile id 0`) within `FISH_WATER_RANGE` (3.0)
     of the player on the player's current space map (`resolveSpaceMap`, via
     `hasWaterWithin`/`nearestWaterDistance`); tide-flooded sand is not water
     and does not count. Otherwise warn notice `附近没有可钓鱼的水域`, no side
     effects.
  4. Dry-runs `addItem(inventory, "raw_fish", 1, tick)` before the attempt; if
     one `raw_fish` stack cannot fit -> warn notice `背包已满`, no attempt,
     cooldown or wear.
  5. Attempt: sets `fishReadyTick = tick + 80` and wears the equipped
     `fishing_rod` durability by 1 (missing durability initializes to
     `maxDurability` 40; reaching <= 0 removes the rod slot, clears
     `Equipment.tool` if it was `fishing_rod`, emits
     `"item-broken" { entityId, itemId: "fishing_rod", slot }` and sends a warn
     notice). Then rolls the deterministic catch: success adds `raw_fish` ×1
     with `spoilAtTick = tick + 600`, sends info notice `钓到了 生鱼！`, and
     emits `"fish" { entityId, success: true, itemId: "raw_fish", count: 1 }`;
     failure sends info notice `没有鱼儿上钩` and emits
     `"fish" { entityId, success: false }` (no `itemId`/`count`). Cooldown and
     wear apply to both outcomes, and a rod that breaks on this cast still
     catches fish if the roll succeeds (`item-broken` may be emitted before
     `fish`).
- Offline: the fishing cooldown is transient and no offline fishing is
  simulated; caught fish items spoil normally through the existing offline
  spoilage path.

### Campfire fuel and refueling

- Tuning: `CAMPFIRE_INITIAL_FUEL_TICKS = 1200`,
  `CAMPFIRE_MAX_FUEL_TICKS = 2400`, `WOOD_FUEL_TICKS = 600`,
  `CAMPFIRE_RANGE = 3.0`.
- `place` creates a `campfire` entity with transform and
  `Campfire { fuelTicks: 1200, maxFuelTicks: 2400, lit: true }`.
- `fireSystem` processes every entity kind `"campfire"` that has a `Campfire`
  component (missing component → ignored):
  - `fuelTicks > 0`: decrement by 1 and write the component. If it reaches 0,
    set `lit = false`; emit `"fire-out" { entityId }` only when transitioning
    `lit true → false`.
  - `fuelTicks <= 0`: if still `lit`, fix it to `lit = false` once, emitting
    `"fire-out"` for the true→false transition; no repeated events afterwards.
  - Campfire entities stay in the world after burning out; an unlit campfire
    cannot be used as a cooking station and does not warm players.
- `refuel {}` (no payload required): living bound player finds nearest campfire
  entity (lit or unlit, must have `Campfire`) within 3.0 in the same space, else
  notice `附近没有篝火`. Requires at least 1 `wood` in inventory, else notice
  `没有木头` (both checks happen before any mutation). Consumes 1 wood, sets
  `fuelTicks = min(maxFuelTicks, fuelTicks + WOOD_FUEL_TICKS)`, sets `lit = true`,
  emits `"refueled" { entityId: campfireEid, fuelTicks, by: playerEid }` and an
  info notice with the new fuel amount.

### Crops and farming

- Component `Crop { growth: number; ready: boolean }` (replicated, persisted) on
  entities kind `"crop"` (transform, no ownerKey).
- `cropsSystem` (after `fire`, before `needs`): for each entity kind `"crop"`
  with a `Crop` component that is not `ready`, read the current season from the
  world entity's `Season` component (fallback `"spring"` if missing) and advance
  `growth = min(CROP_MATURE_GROWTH, roundTo3(growth +
  SEASON_GROWTH_MULTIPLIER[season] * (dtMs / 50)))` (at 20 tps: +1.2 spring,
  +1.0 summer, +0.7 autumn, +0.25 winter per tick; growth kept rounded to 3
  decimals). When growth reaches `CROP_MATURE_GROWTH` (400) and the crop was not
  ready, set `ready = true` and emit `"crop-ripe" { entityId }` to all. Ready
  crops skip updates (partial restored `Crop` growth resumes from the persisted
  value). `Crop` values are plain JSON.
- `plant { slot, x, y }` (living bound player only, same dead/unbound guards as
  other commands):
  - `slot` must be an integer in `0..7`; the slot must be non-null with
    `itemId === "berry"` and `count >= 1`, else notice warn (e.g. `需要浆果`).
  - `x`/`y` must be finite; target must be within `PLANT_RANGE = 3.0` (Euclidean)
    of the player (uses the player's space), else notice warn `距离太远`.
  - Target tile must be in bounds and walkable via the map helpers, else notice
    warn `这里无法种植`.
  - No other transformed entity in the player's space may be within
    `CROP_MIN_ENTITY_DISTANCE = 0.8` of the target (the acting player is
    excluded; all transformed entities count: resources, crops, buildings,
    creatures, players), else notice warn `这里无法种植`.
  - All checks happen before mutation (atomic). On success consume 1 berry from
    the chosen slot (slot becomes null when count reaches 0), create entity kind
    `"crop"` at `{ x, y, space: playerSpace }` with
    `Crop { growth: 0, ready: false }` and no ownerKey, emit `"planted"
    { entityId, by: playerEid, x, y }`, and send an info notice. Commands run
    before systems, so the crop also receives that tick's growth if the tick
    is not yet over.
- `gather` harvests crops as well as resource nodes:
  - Explicit `target` is used when the entity exists within `GATHER_RANGE = 2.2`
    and is a resource node with `remaining > 0` or a crop (`kind === "crop"` with
    a `Crop` component). Otherwise selection falls back to the nearest eligible
    candidate (resources with `remaining > 0` and crops within 2.2, same space;
    deterministic tie-break by distance then ascending entity id).
  - Cooldown is checked before target selection (`ActionCooldowns.gatherReadyTick`,
    10 ticks) and applies to both resources and crops.
  - Chosen crop not ready: notice warn `作物尚未成熟`, no cooldown, no mutation.
  - Chosen crop ready: dry-run inventory fit for `berry` × `CROP_BERRY_YIELD` (2);
    if full notice warn `背包已满` with no mutation; else add 2 berries, reset
    `Crop` to `{ growth: 0, ready: false }` via `setComponent`, set the 10-tick
    gather cooldown, emit `"gather" { entityId: playerEid, kind: "crop",
    itemId: "berry", count: 2 }`, and send an info notice.
  - Resource gathering behavior is unchanged (tree requires axe, yields 1,
    depletes/respawns); explicit depleted resource with no other nearby candidate
    keeps the `资源已耗尽` warning.

### Base building, storage, beds and walls

- Tuning constants (`content.ts`, exported): `CHEST_SLOTS = 12`,
  `CHEST_RANGE = 2.0`, `CHEST_TARGET_RANGE = 2.5`, `BED_RANGE = 2.0`,
  `STRUCTURE_RANGE = 2.0`, `WALL_HALF_EXTENT = 0.45`.
- `place` supports the new placeable items: `chest` creates entity kind `chest`
  with transform + `Chest { slots: Array(12).fill(null) }`; `wall` and `bed`
  create transform-only entities; none have an `ownerKey`. Existing range,
  walkability/tide, bounds, overlap (`PLACE_MIN_ENTITY_DISTANCE = 0.8`) and
  same-space checks apply unchanged, so adjacent wall centers 1.0 apart are
  allowed.
- `store { slot, target? }` (living bound player):
  - Chest resolution: an explicit `target` is used strictly when it is an
    existing entity of kind `chest` with a `Chest` component in the player's
    space within `CHEST_TARGET_RANGE = 2.5`; otherwise the command warns and
    fails (it never falls back to a different chest). Without `target`, the
    nearest chest in the same space within `CHEST_RANGE = 2.0` is used
    (deterministic tie-break: distance then ascending entity id). No chest →
    warn notice, no mutation.
  - `slot` must be an integer player inventory slot with a non-null stack; an
    empty/invalid slot warns with no mutation. Transfers as many items as fit
    into the chest's 12 slots using stack-aware transfer: top up existing
    matching stacks first, then fill empty slots; partial stacks may split and
    the remainder stays in the player slot. Durability/`spoilAtTick` metadata is
    preserved (durable `stack: 1` items never merge; merged spoilable stacks
    keep the earliest `spoilAtTick`; missing metadata on newly created stacks is
    initialized from item defaults at the current tick).
  - Both `Inventory` and `Chest` are updated via `setComponent` atomically. If
    nothing fits (`moved = 0`, chest full) the actor receives warn notice
    `箱子已满` with no mutation or event. Otherwise emit `"stored" { by,
    entityId, itemId, count }` to all and an info notice to the actor.
- `take { slot, target? }` (living bound player): resolves the chest with the
  same explicit-target/nearest rules. `slot` indexes `Chest.slots` (0..11); an
  out-of-range index or empty slot warns with no mutation. Transfers as many
  items as fit from that chest slot into the player inventory using the same
  stack-aware metadata-preserving rules (top up existing stacks, then empty
  slots; partial splits leave leftovers in the chest slot). Both components are
  updated atomically. If nothing fits the actor gets warn notice `背包已满`
  with no mutation/event; empty/invalid chest slot warns. Otherwise emit
  `"took" { by, entityId, itemId, count }` to all and an info notice.
- `sethome {}` (living bound player): finds the nearest `bed` entity in the same
  space within `BED_RANGE = 2.0` (distance then ascending entity id), else warn
  notice. Sets `SpawnPoint { x, y, space }` on the player entity from the bed's
  transform (absent component means default spawn), sends an info notice and
  emits `"home-set" { entityId: playerEntityId, x, y }`.
- Respawn uses `SpawnPoint` when present (same x/y/space, online `needsSystem`
  death respawn and offline dead-player respawn); otherwise the existing default
  spawn ring offset logic is used. `SpawnPoint` is never cleared on death or
  respawn and persists even if the bed is later deconstructed.
- `deconstruct {}` (living bound player): finds the nearest structure entity
  among kinds `wall`, `chest`, `bed`, `campfire` in the same space within
  `STRUCTURE_RANGE = 2.0` (nearest distance, then ascending entity id); none →
  warn notice. If the nearest structure is a chest with any non-null slot, warn
  notice `箱子不是空的` and do not mutate anything. Otherwise the entity is
  destroyed (`world.destroyEntity`), `"deconstructed" { entityId, by, kind }`
  is emitted to all and the actor gets an info notice. There is **no material
  refund** for deconstructing structures. Destroyed beds do not clear existing
  `SpawnPoint` components.
- Wall collision: walls block movement of players and all enemies. Each wall is
  a square AABB of half extent `WALL_HALF_EXTENT = 0.45`; a position `(x, y)`
  with entity radius `r` is blocked by a wall at `(wx, wy)` in the same space
  when `abs(x - wx) <= WALL_HALF_EXTENT + r && abs(y - wy) <= WALL_HALF_EXTENT + r`.
  Walls in other spaces never block. Helper `isBlockedByWalls(world, space, x,
  y, radius = 0.3, ignoreEid?)` exposes the check. Movement combines map/tide
  collision with wall collision using axis-separated sliding: try full
  displacement; if blocked by map/tide or walls try X-only then Y-only; if all
  are blocked stay. If an entity's current center is already inside a wall
  footprint (abnormal, e.g. a wall moved onto it), the wall(s) containing the
  current center are ignored for that move so it can escape; normal wall
  collision still applies. Walls have no `Health` and cannot be attacked; only
  `deconstruct` removes them.
- Chest spoilage: `spoilSystem` also processes `Chest.slots` on every chest
  entity, converting expired items (`tick >= spoilAtTick`) to `spoilInto`, keeping
  count and dropping `spoilAtTick`/`durability` silently (no notices/events);
  chests are updated via `setComponent` only when changed. Offline evolution
  spoils chest slots at `toTick` the same way with no events, and leaves
  chests, walls, beds and `SpawnPoint` components intact.

### Closed-loop vegetation ecology

- Component `Ecology` (`{ spaces: Record<string, { vegetation: number;
  starvationDeaths: number; birthsSuppressed: number }> }`), replicated `true`
  and persisted `true`, lives on the world singleton. Every id in `SPACE_IDS`
  is always present; fresh worlds initialize `vegetation = round3(capacity *
  0.85)` and both counters to `0`. `capacity = ECOLOGY_CAPACITY_PER_AREA (100)
  * areaScale(space)` (`DEFAULT_AREA_SCALE` for default, `ISLET_AREA_SCALE` for
  islet), so at `SURVIVAL_WORLD_SCALE=2` capacity is `400` and initial
  vegetation `340` in both spaces. `ensureEcology(world, worldEid)` normalizes
  missing/malformed values (including restored legacy snapshots without
  `Ecology`) to these defaults without throwing, clamps vegetation to
  `0..capacity`, and runs from `clockSystem`, `advanceOffline` and the daily
  ecology helpers.
- Exported tuning (`content.ts`): `ECOLOGY_CAPACITY_PER_AREA = 100`,
  `ECOLOGY_INITIAL_VEGETATION_RATIO = 0.85`,
  `ECOLOGY_SEASON_GROWTH_RATIO = { spring: 0.20, summer: 0.14, autumn: 0.04,
  winter: -0.04 }` (fraction of capacity added on that day's transition;
  negative means decline), `ECOLOGY_WEATHER_GROWTH_RATIO = { clear: 0,
  overcast: -0.01, rain: 0.04, storm: 0.07 }` (additive growth-ratio modifier
  applied on top of the seasonal ratio), `ECOLOGY_RABBIT_GRAZE = 0.25`,
  `ECOLOGY_BOAR_GRAZE = 0.9` (vegetation units consumed per living animal per
  day), `ECOLOGY_BIRTH_SCARCITY_RATIO = 0.30`,
  `ECOLOGY_FLOOR_SCARCITY_RATIO = 0.15`,
  `ECOLOGY_MAX_STARVATION_PER_DAY = 2` (base per space/day, scaled with
  `scaleCount(base, areaScale)`).
- Weather–vegetation coupling: daily vegetation growth for day `D` uses
  `effectiveRatio = ECOLOGY_SEASON_GROWTH_RATIO[seasonForDay(D)] +
  ECOLOGY_WEATHER_GROWTH_RATIO[ecologyWeatherForDay(D)]`, where
  `ecologyWeatherForDay(D) = weatherForTick((D - 1) * 1200)` (the weather kind
  at that day boundary; pure and identical online/offline). Patchy sun/clear is
  neutral, overcast adds slight shade stress, rain/storm add a moisture bonus
  that also softens winter decline (e.g. winter storm: `-0.04 + 0.07 = +0.03`
  capacity; summer rain: `0.14 + 0.04 = 0.18`). `seasonalVegetationGrowth(space,
  season, weather = "clear")`, `stepVegetation({ ..., weather? })` and
  `applyDailyEcologyForDay(world, eid, day, weatherOverride?)` extend the
  existing formulas; `weatherGrowthModifier(kind)` returns the additive delta.
  After each daily step `Ecology.weather[space]` is updated to
  `{ kind, modifier }` (persisted/replicated); fresh worlds start at
  `{ kind: "clear", modifier: 0 }`. Weather does not change crop growth or
  thirst/cold rules (those remain season-only / separately weather-scaled).
- Daily order at the transition to day `D` (same in online `clockSystem` when
  `HuntCycle.lastDay !== D` and offline `advanceSurvivalOffline` for each
  crossed day `D`; per space in `SPACE_IDS` order):
  1. Read living rabbits and boars in the space (`Health.current > 0`); wolves
     do not graze. Counts are taken before any births/starvation removals.
  2. Regrow: `available = clamp(round3(vegetation + capacity * (seasonRatio +
     weatherModifier)), 0, capacity)`.
  3. Graze: `demand = round3(rabbits * 0.25 + boars * 0.9)`. If
     `demand <= available`, `vegetation = round3(available - demand)` and
     `deficit = 0`; otherwise `vegetation = 0` and
     `deficit = round3(demand - available)`.
  4. If `deficit > 0` and herbivores exist, compute bounded starvation:
     `raw = ceil(round3(totalHerbivores * deficit / demand))`,
     `deaths = min(totalHerbivores, max(1, scaleCount(2, areaScale)),
     max(1, raw))`. Deaths are allocated between rabbits and boars
     proportionally to each species' grazing demand (largest-remainder
     rounding, ties to rabbits), never exceeding living counts. Within each
     species, remove the lowest `Health.current` first, ties ascending entity
     id (`world.removeWeakestLivingSpecies` / `world.destroyEntity`).
     `starvationDeaths` increases by the number actually removed; online emits
     one event per affected species
     `starvation { day, space, kind: "rabbit" | "boar", count, vegetation }`
     (`ctx.emitAll`), while offline performs the identical removals with no
     events.
  5. Write `Ecology.spaces[space] = { vegetation, starvationDeaths,
     birthsSuppressed }` (`vegetation` rounded to 3 decimals) and
     `Ecology.weather[space] = { kind, modifier }`.
  6. Rabbit daily update for day `D` (same day): floor refill toward
     `rabbitMinPerDay(space)` is skipped when `vegetation / capacity < 0.15`
     (severe scarcity); seasonal births toward `rabbitCap(space)` are skipped
     when `vegetation / capacity < 0.30`, and multiplied by `(1 -
     ECOLOGY_DISEASE_FERTILITY_REDUCTION)` while that species has an active
     outbreak in the space. Skipped floor animals and skipped seasonal room
     are added to `birthsSuppressed`; disease-reduced births are added to
     `Ecology.disease[space].birthsSuppressed`. When allowed, the existing
     deterministic spawn planners create rabbits and `rabbits-returned` is
     emitted per space only when `spawned > 0`.
  7. Boar daily update for day `D` (`HuntCycle.lastBoarDay !== D`) uses the
     same two thresholds and disease fertility reduction; floor refill is
     still capped at `BOAR_DAILY_SPAWN` per day/space and `boars-returned` is
     unchanged.
  8. Migration + disease daily dynamics for day `D` run once after the boar
     update (both online `clockSystem` and offline day loop, events emitted
     online only): resource-triggered cross-space herd migration first, then
     per-space disease progression (detailed below). Both phases are guarded
     by persisted day markers (`Ecology.migration.lastDay` and
     `Ecology.disease[space].lastDay`), so same-day restores never duplicate
     and lagging snapshots catch up deterministically.
- Vegetation is always a finite number clamped to `0..capacity`; all state is
  plain JSON, deterministic, closed-form/day-stepped and invariant across
  world scales (counts and capacity both scale with area). Helpers exported via
  `ecology.ts`/`wildlife-dynamics.ts`/game index: `ecologyAreaScale`,
  `ecologyCapacity`, `ecologyInitialVegetation`, `initialEcology`,
  `normalizeEcology`, `ensureEcology`, `weatherGrowthModifier`,
  `ecologyWeatherForDay`, `grazingDemand`, `seasonalVegetationGrowth`,
  `vegetationRatio`, `stepVegetation`, `removeWeakestLivingSpecies`,
  `applyDailyEcologyForDay`, `applyDailyRabbitsWithEcology`,
  `applyDailyBoarsWithEcology`, `diseaseOutbreakProbability`,
  `diseaseOutbreakRoll`, `applyDailyWildlifeDynamics`.
- Herd migration (`wildlife-dynamics.ts`): triggered once per day when a
  source space's vegetation ratio is `<= ECOLOGY_MIGRATION_SOURCE_RATIO
  (0.35)`, the other space's ratio is `>= ECOLOGY_MIGRATION_DEST_RATIO (0.55)`,
  and the gradient is `>= ECOLOGY_MIGRATION_MIN_GRADIENT (0.20)`. For each
  species (`rabbit`, `boar` in that order) and each ordered space pair in
  `SPACE_IDS` order: only surplus above the source daily floor
  (`rabbitMinPerDay`/`boarMinPerDay`) may leave, at most
  `scaleCount(ECOLOGY_MIGRATION_MAX_PER_DAY = 2, areaScale)` per species per
  trigger, and only while the destination is below its bounded herd ceiling
  `cap + max(1, round(cap * ECOLOGY_MIGRATION_OVER_CAP_RATIO (0.20)))`.
  Deterministic living source entities (ascending entity id) are moved to
  deterministic landing tiles near the destination space's portal (or spawn
  center if no portal): grass/forest walkable, non-floodable, safe from tide at
  player radius, at least `1.0` tile from every existing transformed entity in
  the destination (resources, buildings, walls, portals, players, animals),
  nearest-first then y/x order with full-map fallback. Movement uses
  `world.updateTransform(eid, { x, y, space })` (same spatial/AOI transition
  path as portal travel, so old-space visibility removes and new-space adds
  through normal sync) and re-anchors `EnemyBrain` home/target at the landing
  tile. Each species move emits `migration` (`ctx.emitAll`) and updates
  persisted `Ecology.migration` (`lastDay`, `lastSeason`, `totalIn`,
  `totalOut`, `events`, `bySpace[from/to]`, `last`); offline runs identical
  moves with no events. Because migration may lift a destination above its
  birth cap by at most the 20% herd ceiling (bounded, never unbounded growth),
  births for that species simply stop until population falls back below cap.
- Wildlife disease (`wildlife-dynamics.ts`): each space has a persisted
  population-level outbreak state in `Ecology.disease[space]`
  (`active`, `kind: "rabbit" | "boar" | null`, `infected`, `peakInfected`,
  `population`, `startedDay`, `endedDay`, `outbreaks`, `deaths`, `recovered`,
  `birthsSuppressed`, `immunityDays`, `lastDay`). Tuning (`content.ts`):
  `ECOLOGY_DISEASE_BASE_OUTBREAK_CHANCE = 0.08`, rain bonus `0.06`, storm
  bonus `0.10`, autumn bonus `0.03`, winter bonus `0.05`,
  `ECOLOGY_DISEASE_OUTBREAK_SEED = 143` (chosen so no outbreak roll triggers
  on days 2..12), `ECOLOGY_DISEASE_SPECIES_SEED = 0x5f356495`,
  `ECOLOGY_DISEASE_INITIAL_PREVALENCE = 0.25`,
  `ECOLOGY_DISEASE_TRANSMISSION_RATE = 0.30`,
  `ECOLOGY_DISEASE_RECOVERY_RATE = 0.28`,
  `ECOLOGY_DISEASE_MORTALITY_RATE = 0.10`,
  `ECOLOGY_DISEASE_MAX_DEATHS_PER_DAY = 2` (area-scaled),
  `ECOLOGY_DISEASE_MIN_SPECIES_FLOOR = 2`,
  `ECOLOGY_DISEASE_MIN_POPULATION = 3`,
  `ECOLOGY_DISEASE_MAX_DURATION_DAYS = 8`,
  `ECOLOGY_DISEASE_IMMUNITY_DAYS = 6`,
  `ECOLOGY_DISEASE_FERTILITY_REDUCTION = 0.5`. When inactive and
  `immunityDays === 0`, the daily outbreak probability from that day's
  weather/season is compared to `diseaseOutbreakRoll(day, space) =
  hash32(day, spaceIndex, 143) / 2^32`; eligible species need at least 3 living
  animals, species selection is a deterministic hash bit, and initial infected
  is `clamp(round(living * 0.25), 1, living - 2)`. Active outbreaks: daily new
  infections `min(susceptible, ceil(infected * 0.30))`, deaths
  `ceil(infected * 0.10)` capped by area-scaled daily cap, remaining living
  above floor 2, and infected pool (actual removals use lowest-health then
  ascending entity id), recovery `max(1, ceil(remainingInfected * 0.28))`,
  then `infectedNext = remaining - recovered`. An outbreak ends when
  `infectedNext <= 0`, living `<= 2`, or duration reaches 8 days; ending clears
  `infected`/`active`, records `endedDay`, grants `immunityDays = 6` (decremented
  on inactive days), and emits `ended`. Active outbreaks also reduce that
  species' seasonal births by 50% in that space (recorded in
  `disease.birthsSuppressed`). Online emits bounded `disease` events per
  space/day: one `outbreak`, an optional daily `recovered` when any recover,
  and one `ended`; offline performs identical state/entity mutations with no
  events. Deaths never reduce a species below floor 2 due to disease and
  outbreaks never start below population 3.
- Individual `Ecology` sub-objects stay plain JSON and backward-compatible:
  per-space `spaces[space]` keeps exactly the original three counters; fresh
  worlds initialize `weather` clear/0, `migration` at `lastDay: 1` with zero
  counters/`last: null`, and `disease` at inactive zero state. Legacy snapshots
  missing the depth fields are normalized deterministically by `ensureEcology`.
- Short-run compatibility: through day 12 a default world with near-cap
  populations keeps the original season-only counts/events (disease salt yields
  no outbreak rolls and vegetation stays above migration thresholds); default
  reaches 18 rabbits / 10 boars and islet 9 / 5 by day 12 with no starvation,
  zero `birthsSuppressed`, no migration and no disease (default vegetation
  `68.55` at day 12 with weather bonuses; scale 2 `274.2`). Measured 60-day
  closed-loop evolution (`SURVIVAL_WORLD_SCALE=1`, day transitions only):
  default vegetation peaks at `92.1` (day 2), hits `0` from day 24, starvation
  starts day 24 (`starvationDeaths` 10 total; `birthsSuppressed` 35), default
  ends at 18 rabbits / 10 boars with vegetation `56.15`; islet vegetation
  swings `65.25..97.2` with no starvation and ends at 10 rabbits / 6 boars
  (temporary herd-ceiling over-cap from migration); 4 migration events move 5
  animals default→islet (days 15, 25, 26), 4 disease outbreaks occur (days 13,
  23, 51, 59; 10 disease deaths, 11 recovered, 3 births suppressed) and day 60
  ends with an active islet rabbit outbreak (2/10 infected). At scale 2
  (capacity 400): default vegetation `274.2` day 12, `0` day 24, final `209.5`;
  starvation deaths `32`, births suppressed `126`; islet vegetation
  `246.25..388.8`, final `367.65`; 8 migration events move 17 animals
  default→islet; 4 outbreaks cause 28 deaths, 59 recoveries and 20 suppressed
  births; default/islet end at 72/39 and 41/24 animals. Online vs offline
  60-day closed-loop advancement is byte-identical for normalized `Ecology`,
  `HuntCycle` and all rabbit/boar entity ids/transforms at both scales.
  (Earlier season-only baseline numbers are superseded by these weather-coupled
  results; `weather`/`migration`/`disease` fields are additive to
  `Ecology`.)

#### Ecology depth metrics, traces and measured lab runs

- `scripts/world-evolution-sim.ts` extends `DayMetrics` additively with
  `vegetationDefault`, `vegetationIslet`, `weatherModifierDefault`,
  `weatherModifierIslet`, `migrationEvents`, `migrationTotalIn`,
  `migrationTotalOut`, `migrationSeason`, `migrationLast`,
  `diseaseOutbreaks`, `diseaseDeaths`, `diseaseRecovered`,
  `diseaseActiveDefault`, `diseaseActiveIslet`, `diseasePrevalenceDefault`,
  `diseasePrevalenceIslet`; existing day fields keep their names/meaning. The
  final summary adds `vegetation`, `weatherModifiers`, `migration` and
  `disease` objects (cumulative totals/last migration/prevalence), and the
  per-day CLI line appends `veg=`, `wxMod=`, `mig=` and `dis=` diagnostics.
  Existing `--json` fields remain compatible; `--record` samples from
  `buildTraceSample` add optional per-space `ecology` fields when non-default:
  `weatherModifier` + `weather`, `migrationIn`/`migrationOut`/
  `migrationSeason`, and (`diseaseActive`, `diseaseKind`, `diseaseInfected`,
  `diseasePrevalence`, `diseaseOutbreaks`, `diseaseDeaths`,
  `diseaseRecovered`, `diseaseBirthsSuppressed` once a space has disease
  activity). Default/neutral values are omitted, so fresh legacy samples keep
  exactly the original four per-space fields (`vegetation`, `capacity`,
  `starvationDeaths`, `birthsSuppressed`); `traceEcologyFromRaw` still returns
  that legacy shape and the observer ignores unknown additive fields.
- Measured 60-day headless lab (`pnpm sim:world --days 60 --players 8
  --json`, Node 22): default scale — `0.401 ms/tick`, `28.9 s`, `184` total
  entities, snapshot `1 ms` / `30,757` bytes; final vegetation default
  `77.1` / islet `91.95` (day-end ranges default `4.05..92.1`, islet
  `61.25..97.45`), final rabbits `21` / boars `14` (max sampled `29`/`16`,
  `maxWolves 4`), final weather modifier rain `+0.04`, migration `3` events /
  `4` animals moved (last day 31 winter boar 1 default→islet), disease `4`
  outbreaks / `9` deaths / `9` recovered / `3` births suppressed (day 60 ends
  with active islet rabbit outbreak, prevalence `0.111`). At
  `SURVIVAL_WORLD_SCALE=2` — `0.745 ms/tick`, `53.7 s`, `718` entities,
  snapshot `1 ms` / `106,874` bytes; final vegetation default `346.55` /
  islet `373.5` (ranges `156..370.85` / `268..390.7`), final rabbits `107` /
  boars `51` (max sampled `108`/`54`, `maxWolves 8`), final weather modifier
  `+0.04`, migration `0` events in this hunted run (vegetation stayed above the
  `0.35` scarcity trigger; closed-loop scale 2 does migrate 8 events / 17
  animals), disease `4` outbreaks / `27` deaths / `56` recovered / `22`
  suppressed births (active islet prevalence `0.171`).
- Measured 60-day closed-loop online/offline parity (day transitions only,
  no players): default — normalized `Ecology` and `HuntCycle` plus every
  rabbit/boar entity id/transform are exactly equal; offline advance takes
  `~18.6 ms` (`offlineMs`), final default vegetation `56.15` with 18 rabbits /
  10 boars, islet `91.85` with 10 rabbits / 6 boars, 10 starvation deaths / 35
  suppressed births, migration 4 events / 5 animals, disease 4 outbreaks (10
  deaths / 11 recovered / 3 births suppressed). Scale 2 — exact parity too,
  offline advance `~71.7 ms`, capacity 400, final default vegetation `209.5`
  with 72 rabbits / 39 boars, islet `367.65` with 41 rabbits / 24 boars,
  starvation 32 / suppressed 126, migration 8 events / 17 animals, disease 4
  outbreaks (28 deaths / 59 recovered / 20 suppressed births). All measured
  numbers exclude wall-clock-free simulation overhead aside from `msPerTick`
  and offline durations, which are diagnostic.

### Day/night, wolves, boars and rabbits

- Ecology is applied per space while `HuntCycle` keeps global day markers
  (`lastNightDay`, `lastDay`, `lastBoarDay`).
- Night wolves: when phase transitions to night and `HuntCycle.lastNightDay !==
  day`, for each space that has at least one living player spawn 2 `wolf`
  entities (health 30) on that space's map forest tiles at least 10 tiles from
  every living player in that space (deterministic per-space seed/tile hash);
  set `lastNightDay = day`. Spaces with no living players get no wolves. During
  day, any remaining `wolf` entities across all spaces are removed.
- Daily rabbits (`HuntCycle.lastDay !== clock.day`): set `lastDay = day`, run
  the daily ecology phase for all spaces (regrowth/grazing/starvation, see
  Closed-loop vegetation ecology), then for each space, on that day's season
  (`seasonForDay(day)`):
  1. Floor replenishment: count living rabbits (`kind "rabbit"`, Health > 0)
     in that space; if below `rabbitMinPerDay(space)` and vegetation/capacity
     `>= ECOLOGY_FLOOR_SCARCITY_RATIO (0.15)`, spawn the full deficit on
     grass/forest tiles of that space's map at least 8 tiles from living players
     in that space, not overlapping existing entity tiles and avoiding
     portals/spawn areas (unchanged deterministic planner/spawn). Below `0.15`
     the floor refill is skipped and its deficit is recorded in
     `Ecology.birthsSuppressed`.
  2. Seasonal births: count again after the floor; if below
     `rabbitCap(space)` (`RABBIT_CAP_DEFAULT = 18` default,
     `ISLET_RABBIT_CAP = 9` islet) and vegetation/capacity
     `>= ECOLOGY_BIRTH_SCARCITY_RATIO (0.30)`, spawn up to
     `birthsForSeason(space, season).rabbit` newborn rabbits (`spring`/`summer`
     2 default / 1 islet, `autumn` 1, `winter` 0), limited by
     `cap - count`, with the same deterministic spawn rules
     (grass/forest, away from living players/entities/portals/floodable;
     standard Health/EnemyBrain). Below `0.30` the seasonal room is skipped
     and recorded in `Ecology.birthsSuppressed`.
  3. Combine floor + birth counts into a single
     `"rabbits-returned" { day, spawned, space }` event per space, emitted only
     when `spawned > 0` (the event name is unchanged and `spawned` includes
     births). No duplicate spawn same day after restore.
- Daily boars (`HuntCycle.lastBoarDay !== clock.day`; starts at 1): set
  `lastBoarDay = day`, then for each space, on that day's season (same
  vegetation thresholds as rabbits, using the day's updated `Ecology`):
  1. Floor replenishment: if living boars (`kind "boar"` with Health > 0) are
     below `boarMinPerDay(space)` (`BOAR_MIN_PER_DAY = 5` default,
     `ISLET_BOAR_MIN_PER_DAY = 2` islet) and vegetation/capacity `>= 0.15`,
     spawn `min(BOAR_DAILY_SPAWN = 2, minimum - count)` boars on grass/forest
     tiles (seed derived from day + space) at least 8 tiles from every living
     player in that space, not within 0.8 of existing transformed entities and
     avoiding portals/spawn areas; below `0.15` the attempt is counted as
     suppressed.
  2. Seasonal births: if count after floor is below `boarCap(space)`
     (`BOAR_CAP_DEFAULT = 10` default, `ISLET_BOAR_CAP = 5` islet) and
     vegetation/capacity `>= 0.30`, spawn up to
     `birthsForSeason(space, season).boar` newborn boars (`spring`/`summer`
     1 default / 1 islet, `autumn` 0, `winter` 0), limited by
     `cap - count`, using the same deterministic boar spawn planner
     (grass/forest, away from players/entities/portals/floodable, standard
     Health/EnemyBrain); below `0.30` the room is counted as suppressed.
  3. Combine floor + birth counts into a single
     `"boars-returned" { day, spawned, space }` event per space when
     `spawned > 0`. No duplicate spawn same day (including after restore);
     populations never exceed the per-space caps.
- Predator/prey AI (all queries same-space and deterministic, distance tie →
  ascending entity id; brain `targetEid` is recomputed each tick and cleared
  when prey is destroyed):
  - **Wolves** target (priority 1) the nearest living player within aggro
    radius 11; if none, the nearest living rabbit or boar within
    `WOLF_HUNT_RADIUS = 7`. They chase/attack with wolf stats/cooldowns/range
    and emit the unchanged `hit` shape. When prey Health reaches ≤ 0 the prey
    entity is destroyed and `"hunted" { predatorEntityId, predatorKind: "wolf",
    preyEntityId, preyKind, x, y }` is emitted (x/y = prey position); no item
    drop and no `defeated` event. If the player target dies, existing
    `applyPlayerDeath` behavior applies.
  - **Boars** target the nearest living player OR living wolf within aggro
    radius 6 (`BOAR_THREAT_KINDS = ["player", "wolf"]`), chase/attack with boar
    stats; killing a wolf destroys it and emits
    `"hunted" { predatorEntityId: boarEid, predatorKind: "boar", preyEntityId:
    wolfEid, preyKind: "wolf", x, y }`, with no item drop. Boar vs player
    behavior is unchanged.
  - **Rabbits** flee the nearest living player or wolf within
    `RABBIT_FLEE_RADIUS = 4` (`RABBIT_FLEE_THREAT_KINDS = ["player", "wolf"]`)
    directly away at 3.2 tiles/s with grid collision (x/y slide); otherwise
    wander around `EnemyBrain.home` at 1.4 tiles/s within 4 tiles, re-picking
    direction deterministically every 50 ticks. Boars are ignored (rabbits do
    not flee boars and boars never target rabbits). Never enters water or leaves
    bounds; fleeing uses collision so it stays walkable.
- Player kills are unchanged: `attack` targets the nearest living
  enemy/huntable creature within 2.5 (boar/wolf/rabbit), applies weapon/fist
  damage, emits `hit`; on death emits `defeated { by, kind, x, y }`, destroys
  the entity and tries to add `raw_meat` ×1 to the killer's inventory (notice
  if full). Animal-caused kills never drop items or emit `defeated`.

### Barter trader and trades

- Component: `Trader { name: string }`, replicated `true`, persisted `true`, on
  entity kind `"trader"` with a `Transform` (no ownerKey), in `ALL_COMPONENTS`.
- Constants (exported from `content.ts`/index): `TRADE_RANGE = 2.5`,
  `TRADER_NAME = "流浪商人"`, `TRADER_SPAWN` (deterministic safe tile near the
  default spawn from `getTraderSpawn()` in `map.ts`; walkable, non-floodable at
  any tide, away from spawn and default portal). One trader is created in
  `onCreate` only in `"default"` (see World & map / onCreate); it is placed
  after initial default ecology while avoiding all existing default-space
  entities (>= 1.0 tile clearance), so no initial resource/animal overlaps it.
  There is no trader on `"islet"`. The trader is persisted in snapshots and
  never recreated on restore (no duplicates); offline evolution leaves it
  untouched and never simulates trades.
- `trade { offerId }` (living bound player only; dead/unbound players are
  ignored; payload must be a plain object with a string `offerId`, otherwise the
  command is ignored):
  1. `offerId` must match an entry in `TRADES` (`getTradeOffer`), else warn
     notice `未知报价`.
  2. Find the nearest `trader` entity (same space, distance then ascending
     entity id) within `TRADE_RANGE = 2.5` of the player, else warn notice
     `附近没有商人` (players on the islet / without a trader nearby always fail).
  3. Check the player inventory holds `offer.give.count` of `offer.give.itemId`
     (`countItem`), else warn notice `材料不足` with no mutation.
  4. Dry-run inventory capacity on cloned inventory: consume the give items via
     `removeItem` first (freed/emptied slots count as available), then add
     `offer.get.count` of `offer.get.itemId` via `addItem` at the current tick;
     if the output does not fit, warn notice `背包已满` with no mutation.
  5. Apply atomically: write the resulting inventory via `setComponent`
     (`removeItem` preserves metadata on remaining stacks such as
     `spoilAtTick`/`durability`; `addItem` creates/merges destination stacks
     with fresh metadata at the current tick via the existing helpers).
  6. Emit `"traded"` to all `{ entityId, offerId, giveItemId, giveCount,
     getItemId, getCount }` and send the actor an info notice
     `交易完成：<offer.label>` (e.g. `交易完成：3 浆果 → 2 木头`).
  Barter offers are unlimited (no trader inventory or per-player limits and no
  cooldown). Any validation failure before step 5 is atomic: no inventory,
  trader or event side effects besides the warning notice.

### Quests, achievements and factions (progression)

All progression is code-first TS in `games/survival/content.ts` (definitions and
tuning) and `games/survival/progression.ts` (runtime helpers/hooks), with state
in three persisted, replicated player components (`QuestLog`, `Achievements`,
`Factions`, all `replicated: true, persist: true`). Fresh players spawn with
initial values (`{ quests: {} }`, `{ unlocked: {} }`,
`{ reputation: { settlers: 0, keepers: 0 }, pledgedFaction: null,
lastSupplyDay: 0 }`); snapshots keep them on the player entity, and legacy
snapshots missing these components are normalized to defaults on access. Every
participant is isolated by their owned player entity (ownerKey =
participantKey), so reconnect/restore keeps progress and multi-participant
actions never share state. All progression events are emitted to the owning
session (`emitTo`) when online; offline/unconnected players still persist state
changes without events. No global entities or `gameState` are added (snapshots
stay lean; trace format unchanged).

#### Quests

Authored chain (`QUESTS`, `getQuestDef`, `isQuestId`):

| id | label | prerequisites | objectives (target) | reward |
|---|---|---|---|---|
| `island_welcome` | 初到荒岛 | — | gather `berry` ×3, gather `wood` ×4, drink ×1 | `berry` ×2, `wood` ×2, `settlers` +2 |
| `craft_and_camp` | 工具与篝火 | `island_welcome` | craft `axe` ×1, craft `campfire` ×1, place campfire ×1, eat any food ×1 | `stone` ×2, `herb` ×1, `settlers` +3 |
| `tide_and_fish` | 潮汐渔夫 | `craft_and_camp` | craft `fishing_rod` ×1, catch fish ×1, craft `cooked_fish` ×1 | `cooked_fish` ×1, `herb` ×1, `keepers` +4 |
| `islet_expedition` | 副岛探险 | `island_welcome` | travel to `islet` ×1, gather `herb` ×1, defeat boar or wolf ×1 | `iron_ingot` ×1, `herb` ×1, `keepers` +3 |
| `night_guardian` | 守夜人 | `craft_and_camp` | craft `spear` ×1, defeat boar/wolf/rabbit ×1, survive night ×1 | `raw_meat` ×1, heal +20, `settlers` +4 |

Objective kinds: `gather` (optional `itemId`), `drink`, `eat` (optional
`itemId`), `craft` (optional `recipeId`), `place` (optional `placeKind`), `fish`
(successful catches only), `travel` (optional `toSpace`), `defeat` (optional
`enemyKinds`), `trade`, `plant`, `survive_night`. Quest progress is advanced
only by successful authoritative gameplay actions via `recordGameplayAction`
called from `gather`/`use` food/`craft`/`place`/`plant`/`drink`/`fish`
success/`attack` kill/`trade` commands, `portalSystem` travel, and
`clockSystem` day rollovers (`recordNightSurvival`). Progress increments are
clamped to the objective target; damaged/extra actions never overshoot or
re-emit events, and completed quests stop progressing. A day rollover means the
previous night ended; every living player advances active `survive_night`
objectives by 1 and unlocks `first_night_survived`.

`QuestLog.quests[questId]` shape:
`{ status: "active" | "completed", progress: Record<objectiveId, number>,
acceptedAtTick, updatedAtTick, completedAtTick: number | null }`. Derived view
status is `"completed"` / `"active"` when present, otherwise `"available"` when
all prerequisites are completed or `"locked"`. Acceptance captures
`acceptedAtTick = ctx.tick` and zeroed progress; every progress change updates
`updatedAtTick`; turn-in sets `status: "completed"` and
`completedAtTick = ctx.tick`.

`quest { action, questId? }` (living bound player only; plain-object payload;
`action` defaults to `"status"`; aliases `list` = `status`, `turnin` =
`complete`; unknown actions warn `未知任务操作`):
- `status` / `list`: emits actor `quest` event
  `{ action: "status", entityId, quests: QuestView[] }` where each view carries
  `id, label, description, status, prerequisites, objectives[{id, label, kind,
  progress, target, done}], acceptedAtTick, updatedAtTick, completedAtTick,
  reward`. Query only reads state.
- `accept { questId }`: validates known quest, prerequisites completed, not
  already active/completed (warnings `未知任务` / `缺少任务编号` /
  `尚未完成前置任务` / `任务已在进行中` / `任务已完成`). Success writes active
  state and emits actor `quest` `{ action: "accept", entityId, questId,
  acceptedAtTick }` + info notice `接受了任务：<label>`. Re-accepting is
  idempotent (no state/event change).
- `complete` / `turnin { questId }`: requires active quest with every objective
  at target (`任务未接受` / `任务已完成` / `任务目标尚未完成`). Rewards are
  dry-run atomically on a cloned inventory with `addItem(..., ctx.tick)` (fresh
  durability/spoil metadata); if any reward item cannot fit, nothing mutates
  and the actor gets warn `背包已满`. On success: reward items are written,
  optional `heal` clamps health to `1..max`, quest becomes `completed`,
  actor `quest-complete` `{ entityId, questId, completedAtTick, reward }` is
  emitted, reward reputation applies via `reputation`, and `first_quest`
  unlocks. Repeat turn-in is rejected with no extra rewards/events.

Progress changes emit actor `quest-progress`
`{ entityId, questId, objectiveId, progress, target }` once per changed
objective (crop harvest yields 2 count toward gather objectives).

#### Achievements

`ACHIEVEMENT_DEFS` (`getAchievementDef`, `isAchievementId`): `first_gather`
(gather success), `first_craft` (craft success), `first_meal` (use any food),
`first_campfire` (place campfire), `first_plant` (plant crop), `first_fish`
(successful catch), `first_trade` (trade success), `first_hunt` (any animal
kill), `first_night_survived` (alive at a day rollover / offline day crossing),
`islet_traveler` (arrive on `islet`), `first_quest` (first quest turn-in),
`first_pledge` (first faction pledge). `Achievements.unlocked[id]` stores the
unlock tick; a second trigger is a no-op (same tick, no duplicate event).
Unlock emits actor `achievement` `{ entityId, achievementId, unlockedAtTick }`.

#### Factions and reputation

`FACTIONS` (`getFactionDef`, `isFactionId`): `settlers` (`岛民互助会`, supply
`wood ×2, stone ×1`) and `keepers` (`潮汐守望者`, supply `herb ×1, berry ×2`).
`Factions.reputation[factionId]` starts at `0` and is clamped to
`FACTION_REPUTATION_MIN = -100 .. FACTION_REPUTATION_MAX = 100`;
`pledgedFaction` is one-time; `lastSupplyDay` is the last 1-based clock day a
supply bundle was claimed. Deterministic gameplay deltas
(`FACTION_REPUTATION_GAINS`):

| reason | action | faction | delta |
|---|---|---|---|
| `gather_herb` | gather herb | keepers | +2 |
| `gather_berry` | gather berry (bush) | keepers | +1 |
| `gather_crop` | harvest planted crop | keepers | +1 |
| `plant` | plant crop | keepers | +2 |
| `fish` | successful catch | keepers | +2 |
| `defeat_rabbit` | kill rabbit | keepers | -2 |
| `craft` | craft item | settlers | +1 |
| `place_structure` | place campfire/chest/wall/bed | settlers | +2 |
| `trade` | barter trade | settlers | +2 |
| `defeat_predator` | kill boar/wolf | settlers | +6 |
| `pledge` | faction pledge | pledged faction | +10 |
| `quest` | quest reward reputation (per quest) | per quest | +2..+4 |

Every effective delta (after clamping) updates `Factions` and emits actor
`reputation` `{ entityId, factionId, delta, value, reason }` (no event when
already at the clamp or invalid faction).

`faction { action?, factionId? }` (living bound player only; empty/undefined
payload defaults to `status`; malformed non-plain payload ignored; unknown
action warns `未知阵营操作`):
- `status` / `list`: emits actor `faction` `{ action: "status", entityId,
  pledgedFaction, reputation, day, factions: FactionView[] }` where each view
  has `id, name, description, reputation, pledged, supplyReady, supply`.
  `supplyReady` is true iff pledged to that faction, reputation ≥
  `FACTION_SUPPLY_REPUTATION = 20`, and `lastSupplyDay < currentDay`.
- `pledge { factionId }`: validates faction (`未知阵营`); one-time (`已经效忠该
  阵营` / `已效忠其他阵营`). Success sets `pledgedFaction`, adds +10 reputation
  (clamped), emits `reputation` then actor `faction` `{ action: "pledge",
  entityId, factionId, pledgedFaction, reputation }`, unlocks `first_pledge`,
  and sends info notice `已效忠<name>`.
- `supply`: requires pledge (`尚未宣誓效忠阵营`), reputation ≥ 20 (`阵营声望不足`),
  not yet claimed on the current clock day (`今日已领取补给`), and inventory
  space for the whole bundle (dry-run; `背包已满` atomic failure without
  advancing `lastSupplyDay`). Success adds bundle items with current-tick
  metadata, sets `lastSupplyDay = currentDay`
  (`floor(tick / 1200) + 1`), and emits actor `faction` `{ action: "supply",
  entityId, factionId, day, items }` + info notice `领取了<name>补给`.

#### Web client progression UI (`clients/web/index.html`)

The single-file survival client renders progression only when the server's
`content` payload carries `quests`/`achievements`/`factions`; legacy servers
without those fields hide the progression panels and HUD chip, and a player
missing `QuestLog`/`Achievements`/`Factions` components falls back to
empty/default state without errors.

- Quest panel (`#quest-panel`): lists `content.quests` joined with the owned
  player's `QuestLog` (available/active/ready/completed/locked derived like the
  server), with description, prerequisites, per-objective `progress/target`
  bars, reward summary (items, heal, faction reputation), status tag and one
  action button: `接受` (`quest { action: "accept", questId }`), disabled `完成`
  while incomplete, `领取奖励` (`quest { action: "turnin", questId }`) when all
  objectives are done, disabled `已完成`/`未解锁`. Buttons disable while
  disconnected or dead. Header `刷新` / hotkey `Q` sends
  `quest { action: "list" }`.
- Achievements panel (`#achievement-panel`) + top-bar chip `成就 n/total`: all
  `content.achievements` with description, locked/unlocked styling and unlock
  day/tick from `Achievements.unlocked`; `achievement` events show a gold
  celebration toast and log entry.
- Faction panel (`#faction-panel`): `content.factions` with reputation score and
  bar (range -100..100, marker at the 20 supply threshold), pledged badge,
  daily supply bundle and availability (`lastSupplyDay` vs `WorldClock.day`,
  shortage hint); buttons `查看` (`faction { action: "status", factionId }`),
  `效忠` (`faction { action: "pledge", factionId }`, disabled with warning once
  pledged anywhere because pledge is one-time) and `领取补给` (`faction
  { action: "supply" }`, enabled only when pledged to that faction with
  reputation ≥ 20 and not yet claimed today). Header `刷新` / hotkey `B` sends
  `faction { action: "list" }`.
- Events `quest`, `quest-progress`, `quest-complete`, `achievement`,
  `reputation`, `faction` and `notice` update logs/toasts; panels rebuild only
  when their state signature changes (checked in the 100ms HUD loop, so smooth
  with thousands of entities). Command failures surface through the existing
  `commandResult` toast/log path.

### Portals and multi-space travel

- Component: `Portal { targetSpace: string; targetX: number; targetY: number }`,
  replicated `true`, persisted `true`, on entity kind `"portal"` with a
  `Transform` in the source space (no ownerKey). In `ALL_COMPONENTS`.
- Constants: `PORTAL_RADIUS = 1.0`, `PORTAL_COOLDOWN_TICKS = 20`,
  `PORTAL_SAFE_DISTANCE = 1.5`.
- Fresh `onCreate` creates two portals via `getPortalSpawns()`: a default-space
  portal near the default spawn (~6 tiles away) targeting the islet, and an
  islet-space portal near the islet spawn (~3 tiles away) targeting the default
  island. Both portal sources and target coordinates are walkable,
  non-floodable at any tide (player radius sampled), targets are at least
  `PORTAL_SAFE_DISTANCE` from the destination portal entity, and initial/daily
  resources and wildlife avoid portal proximity (within 1.5) and spawns.
- `portalSystem` runs after `movement` and before `resources`:
  `clock → fire → crops → spoil → needs → movement → portal → resources → enemies`.
  For each player entity with a `Transform` that is not `Dead`: if
  `tick < ActionCooldowns.portalReadyTick` skip; otherwise find portals in the
  same space with Euclidean distance `<= PORTAL_RADIUS`, choosing nearest then
  lowest entity id. Teleport with `updateTransform(eid, { x: portal.targetX, y:
  portal.targetY, space: portal.targetSpace })`, set
  `ActionCooldowns.portalReadyTick = tick + PORTAL_COOLDOWN_TICKS` (Intent left
  unchanged), emit `"travel" { entityId, fromSpace, toSpace, x, y }` to all, and
  to the owning session (found via `ctx.listSessions()` with matching
  `entityId`) emit `"map"` with the target space's payload (including
  `space`/`name`) plus an info `"notice"` (`已穿越到主岛/副岛`, or
  `已穿越到希望岛/副岛` in the island-town scenario). Players outside
  radius, dead players, and players on portal cooldown are ignored; multiple
  players travel independently. Target landing is far enough from the
  destination portal that cooldown also prevents immediate bounce.
- `onJoin` sends the `map` event for the session's current space: an existing
  bound entity's `transform.space` (so a resumed player in `"islet"` gets the
  islet map), otherwise `"default"`. New players spawn on the default island.
- Portals persist in snapshots with their `Portal` component; `onCreate` is not
  re-run on restore. Offline evolution never simulates portal travel.

### Player commands, death, corpses and loot

- Player commands validation: payloads must be plain JSON with finite numbers /
  strings; never trust client. Invalid payload → ignore (or notice where useful).
  Commands requiring a living bound player are ignored when dead/unbound.
- Player combat: attack nearest living enemy within 2.5; damage = equipped
  weapon's `attack` or 3 (fists); cooldown 10 ticks; successful weapon hits wear
  the equipped weapon by 1 durability (breaking removes it/clears `Equipment.weapon`
  with `item-broken` + warn notice while damage still applies); kill → destroy
  enemy, try add `raw_meat` ×1 (with current-tick spoil metadata) to attacker
  inventory (notice if full), emit `defeated`.
- Death: when player Health reaches 0, before clearing inventory: if inventory
  has any item, create a `corpse` entity at the player's current transform/space
  (no ownerKey) with `Corpse { name: PlayerInfo.name ?? "未知", items:
  cloneInventory(inv).slots (metadata preserved), expiresAtTick: tick +
  CORPSE_TTL_TICKS (1200) }`
  and emit `"corpse-spawned" { entityId, ownerEntityId, x, y }`. Empty inventory
  spawns no corpse/event. Then clear player inventory to 8 empty slots, zero
  Intent, add/update `Dead { respawnAtTick: tick + 60 }` (3s), emit
  `player-died`. When due: teleport to the player's `SpawnPoint` when set (using
  its x/y/space, e.g. an islet bed) else the default island spawn ring offset in
  `"default"`, Health=100, Hunger=70, Thirst=70, remove Dead, emit
  `player-respawned`. `SpawnPoint` persists. Dead players skip movement/AI/
  commands and portal triggers (chat allowed).
- Corpse expiry: `resourcesSystem` destroys any `corpse` entity with
  `tick >= expiresAtTick` and emits `"corpse-expired" { entityId }` (exactly at
  the due tick).
- Inventory: 8 slots, stack by item maxStack, gather/craft outputs respect space;
  if output doesn't fit, reject action with notice and no side effects.
- Looting: command `loot {}` (living bound player). Finds nearest `corpse` with
  `Corpse` within `CORPSE_LOOT_RANGE = 1.5` in the same space, else notice
  `附近没有可搜刮的遗体`. Transfers items stack-aware from corpse slots into the
  player inventory as far as they fit (top up existing stacks first, then empty
  slots; partial stack split allowed; leftovers stay in the corpse). Existing
  durability/spoilAtTick metadata is preserved (never refreshed); merged stacks
  keep the earliest spoil tick; missing metadata on new destination stacks is
  initialized from item defaults using the current tick. Both components updated
  atomically. If nothing can be taken (inventory full), notice `背包已满` with no
  event/mutation. If `taken > 0`: emit `"looted" { entityId: corpseEid, by:
  playerEid, taken, remaining }` (item counts), info notice, and destroy the
  corpse if no items remain.
- Gathering: command `gather { target?: number }` — resource nodes with
  `remaining > 0` and crops (see crops rules above). Tool check: tree requires
  an equipped tool whose item `toolType === "axe"` (`axe` or `iron_axe`);
  `iron_rock` requires an equipped tool with `toolType === "pickaxe"`
  (`pickaxe`); herbs need no tool. Cooldown 10 ticks via
  `ActionCooldowns.gatherReadyTick`. On resource success decrement remaining, add
  yield (with metadata at current tick), update cooldown, emit `gather`;
  tree/iron_rock gathers with the required tool also wear that equipped tool by
  1 (breaking clears the slot and `Equipment.tool`, emits `item-broken` + warn
  notice; gather still yields). Insufficient tool / nothing nearby / full
  inventory → `notice` to actor, no mutation.
- Plant: command `plant { slot, x, y }` — consumes 1 `berry` from the slot and
  creates a `crop` entity at the target in the player's space/map (see crops
  rules above); validates slot, item, range, walkability/in-bounds at the
  current tick via the player's space map (rejecting tide-flooded target tiles)
  and same-space entity overlap before mutation; emits `planted` and a notice.
- Use item: command `use { slot }` — food: consume 1, apply effects (clamp health
  1..max, hunger/thirst 0..max; includes `herb`: health +25 with no hunger/thirst
  change, `rotten`: hunger +4, health -10, `raw_fish`: hunger +15 health -3,
  `cooked_fish`: hunger +35 health +8); tool/weapon: set Equipment field
  (`Equipment.tool = itemId` for `axe`/`pickaxe`/`iron_axe`/`fishing_rod`,
  `Equipment.weapon = itemId` for `spear`/`iron_spear`); else notice.
- Craft: command `craft { recipeId }` — check inputs, station proximity, output
  fits; consume inputs and add output atomically; emit `craft`; failures notice.
  Station `campfire` requires nearest campfire within 3.0 to have `lit === true`,
  otherwise notice `需要在点燃的篝火旁`.
- Place: command `place { slot, x, y }` — item must be placeable; target within
  3.0 of player, walkable at the current tick via the player's space map
  (including not tide-flooded), in bounds, in the player's space, and not within
  0.8 of another non-player entity in that space; consume 1; create entity of
  the item's `placeKind` at target in the player's space (`campfire` gets
  transform + `Campfire { fuelTicks: 1200, maxFuelTicks: 2400, lit: true }`;
  `chest` gets transform + `Chest { slots: 12 × null }`; `wall`/`bed` get
  transform only; no ownerKey); emit `placed`. Placeable in both `"default"`
  and `"islet"`.
- Drink: command `drink {}` — requires a water tile within 2.0 of player on the
  player's space map; cooldown 20 ticks; thirst +30 clamped; emit `drink`
  `{ entityId, thirst }` or notice if no water/cooldown.
- Say: command `say { text }` — string 1..120 chars, strip control chars; emit
  `chat { from: participantKey, text }` to all.
- Move: command `move { dx, dy }` — finite numbers, clamp magnitude ≤1, set
  player's Intent component.
- Quest / Faction: `quest { action, questId? }` and `faction { action,
  factionId? }` — actor-scoped progression queries/actions; see Quests,
  achievements and factions above for validation, rewards, events and atomicity.

### Offline evolution (`advanceOffline`)

When the host restores a snapshot with offline progress enabled, it advances
`world.tick` to `toTick = fromTick + elapsedTicks` and calls the game's
`advanceOffline(world, context)` hook. Survival Island implements closed-form
offline evolution in `games/survival/offline.ts`, mutating persisted state only
via `setComponent`/`createEntity`/`destroyEntity` and **never emitting events**:

1. **Clock/season/weather/tide**: set `WorldClock`, `Season`, `Weather`, and
   `Tide` on the world entity to exactly what `clockSystem` would compute at
   `toTick` (day, `timeOfDay`, phase, `seasonForDay(day)`,
   `weatherForTick(toTick)`, `tideAtTick(toTick)`). No events.
2. **Resources, crops, campfires, spoilage, corpses, dead players**:
   - **Campfires**: subtract `ctx.elapsedTicks` from `fuelTicks` (clamp 0);
     unlit fires with remaining fuel stay unlit (matching `fireSystem`),
     reaching 0 sets `lit = false`, and already-zero lit fires are repaired to
     unlit.
   - **Crops**: for each not-ready crop add
     `integrateCropGrowth(fromTick, toTick, tickRate)` growth, where the
     integral covers online ticks `t = fromTick + 1 .. toTick` inclusive using
     `SEASON_GROWTH_MULTIPLIER[seasonForTick(t)] * (dtMs / 50)` (closed-form
     season cycle sum; identical to online stepping across season boundaries),
     cap at 400 and set `ready = true` without emitting `crop-ripe`. Ready crops
     are skipped.
   - **Resources**: any `ResourceNode` with `remaining <= 0`, `respawnAtTick > 0`
     and `respawnAtTick <= toTick` is restored to the kind's max with
     `respawnAtTick = 0` (including `iron_rock`/`herb`, max 2 via
     `RESOURCE_DEFS`).
   - **Corpses and chests**: destroy kind `"corpse"` entities whose
     `expiresAtTick <= toTick`; for remaining corpses, all player `Inventory`
     components, and all chest `Chest.slots` across all spaces, convert any slot
     with `spoilAtTick <= toTick` to its `spoilInto` item keeping count and
     dropping spoil/durability metadata (no notices/events; expired corpses need
     no spoilage). Chests, walls, beds, portals and `SpawnPoint` components are
     otherwise left intact offline. Entities in both spaces (including the
     persisted portals, islet crops/chests/corpses/resources) are handled by the
     same global queries.
   - **Dead players**: players with `Dead.respawnAtTick <= toTick` respawn at
     their `SpawnPoint` when present (using its x/y/space, including islet),
     else at the same deterministic default-island spawn offset as
     `needsSystem` in `"default"` (Health to max=100, hunger/thirst to start
     values 70, remove `Dead`) with no events. `SpawnPoint` persists. Living
     players' `Needs`/`Health` are intentionally **not** decayed offline (player
     vitals pause while offline); no online combat/AI is simulated and players
     standing on portals are never teleported offline.
   - **Progression**: `QuestLog`, `Achievements` and `Factions` are persisted
     player components and are never reset by offline evolution. For each
     crossed clock-day boundary (`day - fromDay > 0`), players that were alive
     when the offline span began (not `Dead` at this point, before respawn
     handling) advance active `survive_night` quest objectives (clamped to
     target, `updatedAtTick = toTick`) and unlock `first_night_survived` at
     `toTick`; other quest progress, active/complete statuses, unlock ticks,
     reputation, pledge and `lastSupplyDay` are left intact. Offline progression
     emits no `quest`, `quest-progress`, `quest-complete`, `achievement`,
     `reputation` or `faction` events.
3. **Day-based ecology and wildlife**: for each distinct clock day crossed by
   ticks `(fromTick, toTick]` (including a lagging `lastDay`/`lastBoarDay`),
   apply the same per-space daily order as online using the new day's season
   (`seasonForDay(day)`), with `ensureEcology` initializing missing legacy
   `Ecology` first:
   - ecology phase (`applyDailyEcologyForDay`, all spaces in `SPACE_IDS`
     order): seasonal regrowth, grazing demand from living rabbits/boars,
     vegetation clamp, bounded proportional starvation removal (lowest health
     then ascending eid per species) and `Ecology` writes; **no `starvation`
     events offline** but identical entity removals;
   - rabbits (`applyDailyRabbitsWithEcology`): floor replenishment to
     `RABBIT_MIN_PER_DAY = 8` / `ISLET_RABBIT_MIN_PER_DAY = 4` only when
     vegetation ratio `>= 0.15`, then seasonal births up to
     `RABBIT_CAP_DEFAULT = 18` / `ISLET_RABBIT_CAP = 9` only when ratio
     `>= 0.30`;
   - boars (`applyDailyBoarsWithEcology`): floor replenishment toward
     `BOAR_MIN_PER_DAY = 5` / `ISLET_BOAR_MIN_PER_DAY = 2` with at most
     `BOAR_DAILY_SPAWN = 2` per day per space only when ratio `>= 0.15`, then
     seasonal births up to `BOAR_CAP_DEFAULT = 10` / `ISLET_BOAR_CAP = 5`
     only when ratio `>= 0.30` (suppressed counts update
     `Ecology.birthsSuppressed`).

   Uses the same deterministic helpers (`spawnDailyRabbits` / `spawnDailyBoars`
   per space with seed = day + space, away from surviving living
   players/entities in that space at the end tick, avoiding
   portals/spawns/floodable tiles); update global `HuntCycle.lastDay` and
   `lastBoarDay`. For each processed day it then calls the same
   `applyDailyWildlifeDynamics(world, worldEid, d)` phase used online:
   resource-triggered cross-space herd migration (same vegetation thresholds,
   bounded counts, landing planner, `world.updateTransform` space changes,
   `EnemyBrain` re-anchoring) and per-space disease progression (same seeded
   outbreak roll, transmission, bounded deaths, recovery, immunity and
   `birthsSuppressed` updates), with returned migration/disease events ignored.
   Persisted `Ecology.migration.lastDay` and `Ecology.disease[space].lastDay`
   ensure restored snapshots do not replay or skip a day's phase. Weather for
   each crossed day's vegetation step is the same pure
   `ecologyWeatherForDay(d)` schedule and updates `Ecology.weather[space]`.
   The loop is bounded by the number of crossed days (24h
   offline cap default = at most 1440 days) and has **no early-stop
   optimization**: vegetation regrowth/grazing and starvation can still change
   `Ecology` and populations even at population caps, so every crossed day runs
   the same daily transition as online. Offline emits no
   `starvation`/`rabbits-returned`/`boars-returned`/`migration`/`disease`
   events; counts, `Ecology` state, weather/migration/disease state, removals,
   moved entity spaces/transforms and deterministic spawn positions/ids match
   online day transitions.
4. **Final wolves state**: if `toTick` is night and
   `HuntCycle.lastNightDay !== finalDay`, replace any old wolves and spawn 2
   deterministic wolves per occupied space (spaces with at least one living
   player, using that space's map/forest planner; none for unoccupied spaces),
   then set `lastNightDay = finalDay`; if already the same night, keep existing
   wolves. If `toTick` is day, destroy any remaining `"wolf"` entities across all
   spaces (`lastNightDay` unchanged). Missing spawn positions/spots are handled
   gracefully (no throw).

Ordering is clock/season/weather/tide → resources/crops/campfires/spoilage/
corpses/dead respawn (with offline progression night survival evaluated before
dead respawn) → day transitions/ecology+wildlife (weather-coupled vegetation,
starvation, rabbits, boars, migration, disease) → final wolves. The hook uses
only game modules/constants (no closure state, no wall clock, no `Math.random`).

**Island-town scenario offline:** `advanceIslandTownOffline` first runs the
base `advanceSurvivalOffline` above, then drops the transient
`IslandTownRuntime` WeakMap entry. Scenario entities/state — villagers
(positions/roles), construction sites/progress, completed town
`shelter`/`storehouse`/`workshop` entities, `Settlement` stock/buildings/
counters — are left untouched (frozen) across the offline jump with no
scenario events; the next online tick rebuilds runtime state and resumes
construction. Restored worlds are deterministic relative to each other, but
continuation may differ slightly from an uninterrupted run because transient
runtime state (gatherer targets/cooldowns, builder assignments, wander
timers) resets. Scenario snapshot config mismatches fail restore before
offline evolution runs.

**Island-life scenario offline:** `advanceIslandLifeOffline` calls the base
survival offline evolution with `skipWildlife: true` and
`skipResourceTimerRespawn: true`, then drops the transient `LifeRuntime`
WeakMap. Clock/season/weather/tide, standard `Crop` growth (including
NPC-planted settlement plots), campfire fuel, corpse expiry, `PlayerInfo`-owned
inventory spoil, chest spoil, offline night-survival progression and dead-player
respawn still advance with no events; islanders (needs/plans/inventory), NPC
inventory spoil, animals, `LifeEcology`, plant node recovery,
`LifeSettlements`/agent stages (incl. new facility/storage/crop counts),
`LifeStorage` stock, `LifeTasks` tasks/goals, storehouse/workshop entities,
planting/harvesting actions and all legacy daily ecology/wildlife/restock/
timer respawns are frozen. Restored worlds are deterministic relative to each
other but continuation may differ slightly from an uninterrupted run
(transient planner/targets/cooldowns/failure penalties, task cooldowns,
facility/site reservations and the settlement regression hysteresis window
reset; restored settlement ownership/aggregates/metrics are reconciled from
actual world entities/agents/storage/crops via deterministic four-kind
clusters + nearest persisted ids, overwriting stale saved aggregates while
keeping stable id/x/y/stage/members/stableTicks/foundedTick/stageSinceTick/
tools; saved `LifeTasks` entries are validated and kept unchanged until the
next cadence); cumulative counters persisted in `LifeEcology.stats` are
frozen/kept through restore and offline. Snapshot config mismatches and corrupt
`LifeSettlements`/`LifeAgent`/`LifeStorage`/`LifeTasks` state (including
missing/invalid storehouse `LifeStorage`, `LifeStorage` on a non-storehouse, or
corrupt task ids/ranges/ticks/duplicate kinds or assignees/goals/coverage/
stage-target consistency/requirements/metCount) fail restore before
offline evolution runs.

## Commands summary (client → server `command` name/payload)

`move {dx,dy}`, `gather {target?}`, `use {slot}`, `craft {recipeId}`,
`place {slot,x,y}`, `plant {slot,x,y}`, `store {slot,target?}`,
`take {slot,target?}`, `sethome {}`, `deconstruct {}`, `drink {}`, `refuel {}`,
`loot {}`, `attack {}`, `fish {}`, `say {text}`, `trade {offerId}`,
`quest {action?, questId?}`, `faction {action?, factionId?}`.

`refuel`, `loot`, `sethome`, `deconstruct`, `fish` and `faction` accept
empty/undefined payload (extra payload fields are ignored if the payload is a
plain object; malformed payloads are ignored; `quest` defaults a missing
`action` to `"status"` when given a plain object, and `faction` defaults to
`"status"` for empty/undefined payload). The same command set, with Chinese
descriptions and payload field hints, is advertised machine-readably in the
`content` event's `commands` object (see Content above).

## Events summary (delivered in `state.events`)

| name | target | payload |
|---|---|---|
| `map` | on join / portal travel, `emitTo` | `{ space: "default" \| "islet", name: "主岛" \| "副岛", width, height, tiles: number[] (row-major), biomes: { "0": "water", "1": "sand", "2": "grass", "3": "forest", "4": "rock" }, floodable: number[] (sorted row-major floodable sand indices for that map) }` (default 64×64 / islet 32×32; island-town scenario `default` is `希望岛` at scenario size, default 128×128) |
| `travel` | all | `{ entityId, fromSpace, toSpace, x, y }` (portal teleport) |
| `content` | on join, `emitTo` | `{ items: Record<id, {label,stack,kind,maxDurability?,spoilTicks?,spoilInto?,...}>, recipes: Array<{id,label,inputs,station?}>, commands: Record<commandName, { description: string, payload?: Record<field, hint> }>, trades: TradeOffer[], quests: QuestDef[], achievements: AchievementDef[], factions: FactionDef[] }` |
| `notice` | actor `emitTo` | `{ level: "info" \| "warn", message: string }` |
| `chat` | all | `{ from: string, text: string }` |
| `gather` | all | `{ entityId, kind, itemId, count }` |
| `craft` | all | `{ entityId, recipeId }` |
| `placed` | all | `{ entityId, itemId, x, y }` |
| `drink` | all | `{ entityId, thirst }` |
| `fish` | all | `{ entityId, success: true, itemId: "raw_fish", count: 1 }` or `{ entityId, success: false }` (cooldown/wear still applied) |
| `refueled` | all | `{ entityId, fuelTicks, by }` |
| `looted` | all | `{ entityId, by, taken, remaining }` |
| `traded` | all | `{ entityId, offerId, giveItemId, giveCount, getItemId, getCount }` (barter trade completed) |
| `hit` | all | `{ by, target, damage }` |
| `defeated` | all | `{ by, kind, x, y }` (player kill; drops `raw_meat` ×1) |
| `hunted` | all | `{ predatorEntityId, predatorKind: "wolf" \| "boar", preyEntityId, preyKind: "rabbit" \| "boar" \| "wolf", x, y }` (animal-caused kill; no item drop) |
| `player-died` | all | `{ entityId }` |
| `player-respawned` | all | `{ entityId }` |
| `corpse-spawned` | all | `{ entityId, ownerEntityId, x, y }` |
| `corpse-expired` | all | `{ entityId }` |
| `resource-respawned` | all | `{ entityId, kind }` |
| `weather` | all | `{ kind, day, tick }` |
| `season` | all | `{ name, day }` (emitted when the derived season name changes) |
| `tide` | all | `{ level: "low" \| "high", value: number }` (emitted when `Tide.level` changes) |
| `item-broken` | all | `{ entityId, itemId, slot }` (equipped tool/weapon durability reached 0) |
| `fire-out` | all | `{ entityId }` |
| `rabbits-returned` | all | `{ day, spawned, space: "default" \| "islet" }` (`spawned` = floor replenishment + seasonal births) |
| `boars-returned` | all | `{ day, spawned, space: "default" \| "islet" }` (`spawned` = floor replenishment + seasonal births) |
| `starvation` | all | `{ day, space: "default" \| "islet", kind: "rabbit" \| "boar", count, vegetation }` (daily vegetation scarcity; one per affected species/space) |
| `migration` | all | `{ day, season, kind: "rabbit" \| "boar", count, fromSpace: "default" \| "islet", toSpace: "default" \| "islet", reason: "scarcity" }` (bounded herd movement, at most `ECOLOGY_MIGRATION_MAX_PER_DAY` per species/trigger) |
| `disease` | all | `{ day, space, phase: "outbreak" \| "recovered" \| "ended", kind: "rabbit" \| "boar", infected, prevalence, population?, count?, deaths?, recovered?, durationDays? }` (`outbreak` carries `population`; daily `recovered` carries `count`; `ended` carries `deaths`, `recovered`, `durationDays`) |
| `planted` | all | `{ entityId, by, x, y }` |
| `crop-ripe` | all | `{ entityId }` |
| `stored` | all | `{ by, entityId, itemId, count }` (player → chest) |
| `took` | all | `{ by, entityId, itemId, count }` (chest → player) |
| `home-set` | all | `{ entityId: playerEntityId, x, y }` |
| `deconstructed` | all | `{ entityId, by, kind }` (`kind` ∈ wall/chest/bed/campfire) |
| `quest` | actor `emitTo` | `{ action: "accept", entityId, questId, acceptedAtTick }` or `{ action: "status", entityId, quests: QuestView[] }` |
| `quest-progress` | actor `emitTo` | `{ entityId, questId, objectiveId, progress, target }` |
| `quest-complete` | actor `emitTo` | `{ entityId, questId, completedAtTick, reward: { items, heal?, reputation? } }` |
| `achievement` | actor `emitTo` | `{ entityId, achievementId, unlockedAtTick }` |
| `reputation` | actor `emitTo` | `{ entityId, factionId, delta, value, reason }` |
| `faction` | actor `emitTo` | `{ action: "status", entityId, pledgedFaction, reputation, day, factions: FactionView[] }`, `{ action: "pledge", entityId, factionId, pledgedFaction, reputation }`, or `{ action: "supply", entityId, factionId, day, items }` |
| `settlement-founded` | all (island-town scenario only) | `{ x, y, npcCount, targets: { campfire, shelter, storehouse, workshop } }` (once on the first scenario system tick) |
| `construction-started` | all (island-town scenario only) | `{ entityId, id, kind, x, y, required, startedTick }` (`id` = `site-NNN`) |
| `construction-completed` | all (island-town scenario only) | `{ entityId, siteEntityId, siteId, kind, x, y }` (`entityId` = final building, `siteEntityId` = removed site) |
| `speech` | all (island-life scenario only) | `{ fromId, fromName, toId, toName, text, x, y, tick }` (deterministic contextual Chinese talk completion) |
| `life-event` | all (island-life scenario only) | `{ kind, ...payload }`; kind ∈ `birth` (`{entityId,species,x,y,text}`), `death` (natural/injury animal deaths only: `{entityId,species,cause,x,y,text}`, text `野兔/野猪/狼倒下了`, cause `injury\|old_age\|starvation\|dehydration`; NPC `{entityId,name,cause,x,y,text}`, text `<name>倒下了` without English cause suffix, cause `dehydration\|starvation\|cold\|exhaustion\|food\|boar`; hunt/predation kills emit `hunt`/`predation` instead), `hunt` (`{entityId,species,name,by,byName,x,y,text}`), `predation` (`{entityId,species,by,byName,x,y,text}` with `by` wolf entity id and `byName:"狼"`), `build` (`{entityId,name,by,byName,x,y,text}` for campfire; plus `buildingKind:"storehouse"\|"workshop"` for facilities), `shelter`/`craft`/`cook` (`{entityId,name,by,byName,x,y,text}`; `by` is stable `islander-NNN` id, `byName` display name), `plant` (`{kind,entityId:cropEid,name,by,byName,x,y,item:"berry",text}`), `harvest` (`{kind,entityId:cropEid,name,by,byName,x,y,item:"berry",count:2,text}`), `share` (`{fromId,fromName,toId,toName,item,x?,y?,text}`), `settlement` (`{kind,phase:"founded"\|"merged"\|"dissolved",settlementId,x,y,members,text}`; founded/merged also carry `stage`, merged adds `absorbedId`, dissolved has no `stage`), `stage` (`{kind,phase:"advanced"\|"regressed",settlementId,fromStage,toStage,members,x,y,text}`), `leisure` (`{kind,entityId,name,x,y,text}`), `task` (`{kind:"task",phase:"created"\|"completed"\|"expired",taskId,taskKind,title,settlementId,progress,target,x?,y?,text,byName?}`; created `聚落发布任务：…`, build completion `聚落仓库/工坊建成，任务完成：…`, action completion `<byName>推动了任务完成：…`, expired `任务过期：…`/`任务取消：…`); deposits/withdrawals/eat-from-storage emit no life-event (task completion emits only the `task` event); undefined keys omitted, plain JSON |

## System order (fixed)

1. `clock` — ensure/default `Ecology`; `WorldClock` update; derive/store
   `Season` (+ `season` event on name change); compute/store `Weather`
   (+ `weather` event on kind change); compute/store global `Tide` (+ `tide`
   event on level change); `HuntCycle` day rollover + daily closed-loop ecology
   phase for all spaces (seasonal regrowth, rabbit/boar grazing, bounded
   starvation removals + `starvation` events per affected species/space),
   then deterministic per-space daily rabbit replenishment/births
   (`rabbits-returned` with `space`, vegetation-threshold suppressed) and
   per-space daily boar replenishment/births (`boars-returned` with `space`,
   vegetation-threshold suppressed), including seasonal births up to per-space
   caps; then daily ecology depth (`applyDailyWildlifeDynamics`: bounded
   scarcity-triggered herd `migration` events default↔islet on safe landing
   tiles, followed by per-space disease `outbreak`/`recovered`/`ended`
   progression and fertility suppression; persisted day markers prevent
   same-day replay); per-occupied-space night wolf spawn (once per night, sets
   global `lastNightDay`) / day wolf despawn across all spaces. On a day
   rollover (`HuntCycle.lastDay !== day`, `day >= 2`) it also runs
   `recordNightSurvival`: living players advance active `survive_night` quest
   objectives and unlock `first_night_survived` (actor-scoped events).
2. `fire` — decrement `Campfire.fuelTicks`, extinguish at 0 with `fire-out`,
   one-time fix for already-empty lit fires; ignores campfires without component.
3. `crops` — grow not-ready `Crop` entities by the current season multiplier,
   emit `crop-ripe` on reaching maturity, skip ready crops.
4. `spoil` — convert overdue perishables (`spoilAtTick <= tick`) in player
   inventories (warn notice to owning session), corpse items and chest slots
   (both silent) to `spoilInto` (`rotten`), keeping counts and dropping
   spoil/durability metadata.
5. `needs` — derive/update `Status` (nearFire/cold including winter), hunger/
   thirst decay with cold and weather multipliers, starvation/regen (no regen
   while cold), death & respawn (at `SpawnPoint` when present, else default
   spawn ring).
6. `movement` — player intent movement using the player's space map with grid
   collision (tide-aware at `ctx.tick`; escape from flooded tiles) plus wall
   collision in the same space (AABB footprints; axis-separated slide; escape
   from a wall footprint containing the center).
7. `portal` — for each non-dead player with a transform and cooldown ready,
   find the nearest same-space portal within `PORTAL_RADIUS`, teleport to its
   target space/coordinates, set `portalReadyTick = tick + 20`, emit `travel`
   (all) and `map` (owning session) + info notice, then record a travel
   progression action (`travel` quest objectives / `islet_traveler`).
   Leaves Intent unchanged.
8. `resources` — resource respawn across all spaces; corpse expiry at
   `expiresAtTick` with `corpse-expired`.
9. `enemies` — boar/wolf target selection and chase/attack/wander in their own
   space map (tide-aware + wall-aware collision at `ctx.tick`): wolves prefer
   nearest living player in aggro radius 11, else hunt nearest rabbit/boar
   within 7; boars target nearest living player or wolf within 6; prey death
   destroys prey and emits `hunted` with no item drop; missing prey/targets and
   stale `EnemyBrain.targetEid` are handled gracefully; rabbit flees nearest
   living player/wolf within 4 (ignores boars) or wanders. When
   `SURVIVAL_ACTIVE_RADIUS` is finite, only wildlife with a living player in the
   same space within that radius of its pre-move position is simulated; sleeping
   creatures keep their position and brain state untouched.

Commands are drained by the kernel before systems run each tick. In the
island-town scenario, `islandTownSystem` is appended after the base
`survivalSystems` list (components `[...ALL_COMPONENTS, ...ISLAND_TOWN_COMPONENTS]`,
systems `[...survivalSystems, islandTownSystem]`). In the island-life scenario,
`lifeEcologySystem`, `lifeAnimalSystem`, `lifeSettlementSystem` and
`lifeAgentSystem` are appended in that order
(`[...survivalSystems, ...islandLifeSystems]`; 36 components), while
`clockSystem` skips the legacy daily ecology/wildlife/wolf cycle and keeps
clock/season/weather/tide, `resourcesSystem` skips timer respawns, and
`enemiesSystem` returns immediately. All other base systems (fire/crops/spoil/
needs/movement/portal) remain active for players and shared structures.

## Validation checklist

- Unit/integration tests under `tests/survival/` (or `tests/survival-*.test.ts`):
  map determinism/walkability, world init (world singleton, resources, boars,
  rabbits, Weather/Season/Tide/HuntCycle/Ecology defaults), join spawn, owner-only inventory,
  movement collision, gather/tool checks/respawn, craft/station(requires lit
  campfire)/full-inventory, use/drink/place(campfire with fuel), weather schedule
  determinism/first-segment clear/seasonal weights/variation, weather and season
  component/event transitions (persisted midsummer season no duplicate event),
  rain/storm thirst multipliers, night/rain/storm/winter cold (`hunger ×1.25`,
  no regen), lit campfire warming vs unlit, `Status` updates, campfire fuel
  decrement/fire-out/one-time fix, refuel (wood consumption, clamp, relight,
  atomic failures), crop component policies, `plant` validation (slot/item/range/
  walkability/overlap/flooded target/atomic failures/dead-unbound ignore), crop
  growth per season/rounding/partial restore/ready event/ready skip/season
  fallback, crop gather (immature warn, yield 2, reset, cooldown, full inventory,
  explicit and nearest selection, tie-break, resource gather unchanged),
  tide `tideAtTick` determinism/period/levels/values, `clock` Tide component +
  `tide` event transitions, floodable sand subset/hash/map payload indices,
  resource/spawn/wildlife avoidance of floodable tiles, movement into flooded
  sand blocked at high tide / allowed low tide / escape when trapped, place/plant
  blocked on flooded targets, offline Tide update, item metadata creation/merge
  (earliest spoil) / gather/craft/drop metadata, axe durability wear/break on
  trees + legacy init + no wear on other resources, spear wear/break on attacks
  + legacy init + damage still applied, `spoilSystem` conversions in inventories
  (notices) and corpses (silent), malformed slots, rotten food effects, loot/
  corpse metadata preservation & missing-metadata init, offline spoilage,
  attack/combat/AI damage, rabbit spawns/biome/flee/wander/attack/drop/daily
  replenish/restart `lastDay`, boar daily replenishment (minimum floor, 2/day
  cap, seasonal births, per-space caps, event count includes births,
  deterministic, persistence `lastBoarDay`, no same-day duplicate), predator/
  prey rules (wolf hunts/kills rabbit and boar without a player target →
  `hunted`, prey removed, no meat drop, `hit` unchanged; wolf prioritizes
  player in aggro over closer prey and switches when out of aggro; boar targets
  nearest player/wolf, kills wolf → `hunted`; rabbit flees wolf/player but not
  boar; boars never target rabbits; per-space AI isolation; prey destroyed
  mid-tick/stale `EnemyBrain.targetEid` handled; player kills still emit
  `defeated` and drop `raw_meat`), seasonal births/caps (spring/summer vs
  autumn/winter counts, default/islet caps enforced, combined
  `rabbits-returned`/`boars-returned` payloads, winter zero births, hunting
  reduces population then floor+birth refill), content command catalog
  (`commands` exact key set equals `survivalCommands`, non-empty Chinese
  descriptions, payload hints, no-payload commands omitted, fresh JSON copies,
  `trades` exact offers/fresh copies), barter trader/trades (see dedicated
  checklist item below), death/respawn, corpse
  spawn/empty-death, loot transfer (all/partial/stack limits/full inventory/
  range/space/destroy emptied), corpse expiry at exact tick, day/night wolves,
  chat, snapshot save/restore + resume (Weather/Season/Tide, Crop partial growth,
  Campfire fuel/lit burning continues, Corpse items/expires and loot/expiry
  after restore, rabbits/EnemyBrain rebuild, HuntCycle/its lastDay/lastBoarDay,
  Status omitted and recomputed, no duplicate resources or weather/season/tide
  events), offline `advanceOffline` direct and host integration (clock/season/
  weather/tide at toTick, campfire burn, crop growth crossing season boundary matching
  online stepping, resource respawn, corpse expiry, spoilage of player/corpse
  items at toTick, dead respawn, living vitals unchanged, deterministic daily
  rabbit/boar replenishment/births no duplicates, offline multi-day counts/caps
  matching online day transitions, final night wolves/day despawn, no
  events), command validation including `refuel`/`loot`/`plant`.
- Base-building and storage (`tests/survival/building.test.ts`): new items/
  recipes/component policies/constants, crafting chest/wall/bed consumes inputs,
  placement creates proper entities/components (chest 12 empty slots, wall/bed
  transform-only, no ownerKey, adjacent walls 1.0 apart allowed), chest
  store/take nearest + explicit target resolution (strict explicit validation,
  range failures 2.0/2.5, wrong kind/space/absent target, multiple chests
  nearest tie-break), stack-aware partial transfers with durability/spoil
  metadata preservation and earliest-spoil merge, full chest `箱子已满`/full
  inventory `背包已满`/empty slot notices, events `stored`/`took`, atomicity,
  chest spoilage online and offline, snapshot persistence of chests/walls/beds/
  `SpawnPoint`, `sethome` near/far/multi-bed/space validation and `SpawnPoint`
  setting + `home-set`, online/offline death respawn at home while default
  spawn remains when unset, `deconstruct` nearest structure (wall/campfire/bed/
  empty chest) with `deconstructed` event/notice, non-empty chest blocked with
  `箱子不是空的`, range/space checks, deterministic tie-break, no refund, wall
  collision helper footprint/same-space, player and enemy blocking, X/Y sliding,
  parallel movement, multiple walls, other-space walls ignored, wall-aware
  movement matching tide flood collision.
- Multi-region maps and portals (`tests/survival/regions-portals.test.ts`):
  deterministic 32×32 islet (dimensions, all biomes, water edge, safe spawn),
  space map resolution/fallback + labels, map payload `space`/`name` and
  per-map `floodable`, fresh-world portals (one per space, valid safe targets,
  safe distance, all resources/animals walkable/non-floodable/off portal/spawn
  proximity, per-space counts), portal travel (target coords/space,
  `travel` + owning-session `map` + notice, cooldown prevents immediate bounce,
  after cooldown return trip, outside radius/dead ignored, two players
  independent, restored portals preserved and resumed islet player receives
  islet map, new joiner gets default map), space isolation (AOI visibility,
  portals per space, gather across spaces blocked, default-space wall does not
  block islet movement, islet map collision), islet `place`/`plant`/`drink`/
  `sethome`, per-space daily replenishment + seasonal births events with
  `space` and islet minima/caps, night wolves per occupied space / no players
  no wolves / day removes all spaces, respawn at `SpawnPoint` space (islet) or
  default fallback, `ActionCooldowns.portalReadyTick`, fixed system order with
  `portalSystem` between movement and resources, offline per-space day
  replenishment/births and final wolves per occupied space, offline dead
  respawn at islet SpawnPoint, offline never portal-teleports.
- Fishing and fish cooking (`tests/survival/fishing.test.ts`): item/recipe/
  constants/durability/spoil content and `COMMAND_CATALOG.fish`,
  craft/equip `fishing_rod`, deterministic roll (same tick/eid repeatable,
  success and failure ticks reachable), successful cast adds `raw_fish` with
  fresh `spoilAtTick` + `fish` event + notice + cooldown + rod wear, failed
  cast notice/`fish` event without item while still applying cooldown/wear,
  legacy rod durability initialization, cooldown blocks second cast (warn
  `还在等待鱼儿上钩`) and allows at exact ready tick, no rod / unequipped /
  missing rod item / wrong tool / no water / full inventory / dead player no
  side effects, rod breaking on a cast emits `item-broken` before `fish`,
  removes/unequips rod and still catches on success, islet-space fishing uses
  the islet map (same coordinates fail in default space), tide-flooded sand
  does not count as water at high tide, `cooked_fish` requires a lit campfire
  and consumes `raw_fish`, raw/cooked food effects with clamping, online
  spoilage notices and offline closed-form spoilage to `rotten`.
- Barter trader and trades (`tests/survival/trading.test.ts`): `TRADES` exact
  offers/labels, `getTradeOffer`/`isTradeOfferId`, content payload `trades`
  fresh JSON copies, `COMMAND_CATALOG.trade` description/payload hints and
  command key set equals `survivalCommands`; fresh-world single deterministic
  `trader` entity kind `"trader"` with replicated/persisted `Trader { name }`
  at `TRADER_SPAWN` in `"default"` only (walkable, safe from tide, away from
  spawn/portal, no overlap within 0.8 of resources/animals/portals, none on
  islet, identical across independent worlds); snapshot save/restore persists
  the trader without duplication and offline advance leaves trader plus
  player inventories unchanged with no simulated trades; `trade` command near
  trader success for all three offers (exact counts, give consumed, partial
  stack preserved with `spoilAtTick`, fresh destination stack metadata, exact
  `traded` broadcast and actor-only info notice `交易完成：<label>`), stack
  split across slots, freed-slot capacity success, atomic failures for
  insufficient materials, full inventory without a freed slot, unknown offer,
  malformed payloads, missing/far trader (range boundary 2.5 succeeds, 2.6
  fails), wrong space (islet) and dead/unbound players.
- Mining, smithing and healing herbs (`tests/survival/mining-herbs.test.ts`):
  content items/recipes/labels/resource defs/spawn counts (default/islet),
  command catalog unchanged (`gather`/`craft`/`use`), new item stack/metadata
  (iron_ore/iron_ingot/herb stacking without spoil or durability leakage,
  durable pickaxe/iron_axe/iron_spear slots), deterministic spawn placement on
  rock/grass walkable non-floodable tiles avoiding portals/spawn/entities,
  offline respawn of depleted `iron_rock`/`herb` and herb non-spoil offline,
  hand-gather herb with cooldown/notice/depletion/respawn, `iron_rock` tool gate
  (`需要镐`) with no tool/wrong tool denied without mutation, pickaxe
  recipe/craft/equip/iron_ore yield/wear 80->79->78/break/legacy init, smelting
  `iron_ingot` requires lit campfire within 3.0 (no/unlit/far denied; missing
  inputs/full inventory atomic failures), crafting `iron_axe`/`iron_spear`
  durability 200/120 and missing-input atomic failures, `iron_axe` tree
  gathering/wear/break/legacy init, `iron_spear` 20 damage/wear/break/legacy
  init, herb `use` heals +25 clamped to max without changing hunger/thirst and
  consumes one per use.
- Closed-loop vegetation ecology (`tests/survival/ecology-loop.test.ts`):
  `Ecology` in `ALL_COMPONENTS` with replicated/persisted policy, fresh-world
  deterministic initial per-space vegetation (85% of `100*areaScale`, scale2 =
  340), snapshot save/restore persistence and missing-Ecology legacy snapshot
  fallback; 60-day deterministic closed loop (no starvation/suppression through
  day 12 and caps unchanged; default vegetation depletes to 0, `starvation`
  events/counters and `birthsSuppressed` appear, vegetation recovers over the
  birth threshold and births resume, population dips then rebounds; islet
  seasonal swings); online vs offline 40-day parity after feedback fires
  (identical `Ecology`, `HuntCycle`, rabbit/boar entity ids and transforms,
  starvation events only online); starvation isolates the affected space and
  removes only living rabbits/boars (not wolves/players/other space), respects
  bounded cap, species demand-proportional allocation and lowest-health then
  ascending-eid order, emits exact `starvation` payloads; moderate scarcity
  suppresses seasonal births while allowing floor refill, severe scarcity
  suppresses floor refill and increments `birthsSuppressed`; pure helpers
  `grazingDemand`/`stepVegetation`/`ecologyCapacity` scale-checked.
- Ecology depth — weather coupling, migration, disease and metrics
  (`tests/survival/ecology-depth.test.ts`, 13 tests):
  weather modifier constants/pure helpers (`weatherGrowthModifier`,
  `ecologyWeatherForDay`, `seasonalVegetationGrowth`, `stepVegetation`
  clear/overcast/rain/storm ordering and neutral default), daily
  `Ecology.weather` updates (day 3 rain `+0.04` -> 68 vs clear 64; day 8 winter
  storm `+0.07` -> 43 from 40) and online/offline day-8 equality; migration
  trigger from scarce source to lush destination, bounded counts/events and
  destination herd ceiling, source floor preserved, deterministic moved entity
  ids/transforms, landing tiles walkable/non-floodable/tide-safe/grass-or-forest
  within landing radius and >=1.0 from pre-existing entities including a wall,
  fresh `EnemyBrain` homes, persisted `Ecology.migration` counters/bySpace/last,
  same-day no-op, snapshot restore round-trip without replay, bounded online
  `migration` events and offline parity, destination-ceiling/source-floor
  no-move cases; disease salt has no outbreak rolls days 2..12, day 13 default
  deterministic outbreak event/state, active-outbreak transmission (peak >
  initial), recoveries, bounded deaths capped at species floor 2, ended event
  and immunity, duplicate-run determinism, 50% fertility reduction with
  `disease.birthsSuppressed`, snapshot restore mid-outbreak continuation
  equality; 120-day deterministic bounded sim (populations never extinct and
  within migration herd ceilings, vegetation within capacity, weather
  modifiers all seen, migration/disease events bounded, snapshot
  serializable); 60-day online/offline deep parity (identical normalized
  `Ecology`, `HuntCycle`, rabbit/boar ids/transforms with real migrations and
  outbreaks); additive trace sample fields (`weatherModifier`/`weather`,
  `migrationIn`/`Out`/`Season`, disease active/kind/infected/prevalence/
  outbreaks/deaths/recovered/birthsSuppressed; legacy fresh samples keep the
  original 4 per-space fields and `traceEcologyFromRaw` stays legacy-exact)
  and `runEvolutionSim` daily/summary additive metrics.
  The survival suite was 21 test files / 239 tests at that point (now 24 files
  / 327 tests with island-town and island-life); all pass alongside `typecheck`, `build`,
  trace/offline-advance/stability and persistence-policy suites.
- Quests, achievements and factions (`tests/survival/quests-achievements-factions.test.ts`):
  content payload quests/achievements/factions/commands/fresh copies, component
  policies and spawn defaults, legacy normalization, quest status/accept/locked
  validation/real-gameplay progress all objective kinds/clamping/events/turn-in
  reward items+metadata/heal/reputation/achievement/prerequisite unlock,
  atomic full-inventory failure, repeat accept/complete idempotency, incomplete
  turn-in rejection, actor isolation, snapshot restore + reconnect progress
  continuation, identical-world determinism, every achievement unlock/idempotent
  tick/actor event, faction action reputation deltas/clamping/pledge one-time/
  status query/supply daily perk+threshold+atomic full inventory, faction
  snapshot persistence, offline snapshot restore preserving progression while
  advancing crossed-night progress/achievement silently, dead players skipped
  offline.
- Island-town scenario (`tests/survival/island-town.test.ts`, 12 tests; full
  design in [`docs/island-town.md`](island-town.md)): default survival
  unchanged when scenario env unset (game id, 27 components, 64×64 map,
  `主岛`, no snapshot hooks, default factory stays default); scenario
  activation (game id `survival-island-town`, 30 components, cadences,
  save/restore hooks, view radius 192); invalid scenario/town env fail-fast
  (including `SURVIVAL_TOWN_NPC_COUNT` bounds `2..400`) while empty scenario
  stays default; custom seed/map-size/npc-count applied; additive content
  payload (scenario + 4 buildings, fresh JSON copies, default content
  unchanged); deterministic 128×128 `希望岛` map (water border, all biomes,
  central clearing, area-scaled resources, distinct from legacy layout, safe
  portals/trader); 300 deterministic spread villagers with role split
  30/15/255, unique names/ids, safe distinct tide-safe non-sand tiles, no
  player components/Needs/Health, determinism across worlds/ticks; per-tick
  performance budget; gather→build loop (atomic stock deduction, ≤2 sites,
  builder assignment/progress, node depletion/respawn scheduling, all targets
  completed on final transforms, lit campfire warms player via `needsSystem`,
  post-completion stability, sparse JSON events, no NPC gather events);
  default 300-NPC completion within 2400 ticks (42 buildings, walkable
  tide-safe settler ends in town ring); snapshot/restore mid-build checks
  (gameState includes `worldScale`/`isletSeed`/`isletWidth`/`isletHeight`,
  two independent restores match, continuation to completion), offline freeze
  with base clock advancing and resume; snapshot config mismatch/shape
  validation (all gameState fields) and end-to-end `WorldHost` rejection.
- Island-life scenario (`tests/survival/island-life.test.ts`, 67 tests in seven
  groups (5 + 2 + 4 + 7 + 13 + 10 + 26); full design in
  [`docs/island-life.md`](island-life.md)): activation/
  config/components (default survival unchanged, game id/components/cadences/
  snapshot hooks incl. `LifeTasks` cadence 10 and 36 components, custom life
  env + planned `希望岛` map distinct from island-town with `path` biome +
  additive `scenario`/`life` content incl. task goals, island-town still
  works, invalid env bounds rejected); planned island test (deterministic
  plan/cache, region stats, freshwater/forest/highland/village/trail regions,
  4 sites with 24 zoned lots, safe spawn/plaza/path invariants, path
  connectivity to center, separated clearings, local resource quotas);
  spawn/ecology initialization (50 safe deterministic islanders distributed
  across the four planned sites `[18,12,10,10]`, bounded
  4096-cell ecology, area-scaled rabbits/boars, exact `ISLAND_LIFE_WOLF_COUNT`
  wolves); animal herds (compact initial 7 rabbit/5 boar/1 wolf groups with
  both sexes and `herdId`, 600-tick cohesion/territory/cap checks, births
  inherit existing herd ids, `animals.herds` stats, corrupt `LifeCreature`
  snapshot validation); GOAP planner (fishing→cook→eat, aligned +1 gather yields and
  refuel/relight plans from zero wood or with an unlit fire, cold→campfire→warm,
  shelter, preconditions/effects/costs, empty plan, graceful `null`, trait
  overrides); one-day live behavior (all actions incl. events/bonds,
  `by` stable ids + `byName` on action events, `byName:"狼"` predation, no
  drink/craft/build failures, animalDrinks/animalHunts/grazes, plain JSON;
  campfire refuel/relight covered in the regression group);
  no-magic-restock/timer-respawn checks (berry neighbor recovery and seed-bank
  fallback, stone deferred scree recovery, finite iron/driftwood, no legacy
  restock events); NPC death (health 0, plain-JSON death, text `<name>倒下了`,
  cause/stats); determinism/snapshot/offline (exact `gameState`/all mismatch +
  shape rejections, `WorldHost` roundtrip preserving `LifeEcology.stats`
  counters, offline freeze of agents/creatures/ecology/stats while base clock/
  crop/campfire advance with zero events, end-to-end mismatch rejection);
  50-islander per-tick budget; headless sim defaults/metrics/exit semantics and
  `--record` trace (`meta.gameId: "survival-island-life"`). Regression group:
  exact water-access target geometry for every land cell + all stop-range
  arrivals; fractional animal energy/water persistence + boar drinking;
  dehydration/starvation deaths + wolf predation energy gain; exhaustion damage
  at energy 0; refuel/relight unlit campfire and warm up; metadata-preserving
  food sharing (earliest spoil kept, counts conserved); observation-only
  `getIslandLifeStats` with fresh/restored twin determinism; progress-based
  movement stuck detection despite jitter; tide-safe A* path around water and
  off floodable shore; emergency raw-food eating at critical hunger surviving
  the shore trap; proximity-only campfire relight/refuel for cook and warm;
  10-day default viability regression (day 5/day 10 starvation 0, survivors
  ≥48/≥47 (actual 50), no dehydration deaths, animals/births/predation/
  animalDrinks, refuels/cooks, berry/tree/stone recovery and remaining nodes,
  zero drink/craft/build failures; also settlements/leisure assertions);
  20-day default progression (50 survivors, 0 deaths, ≥4 settlements with no
  survival stage, ≥4 workshops/workshop builds/plant actions, harvests/task
  completions incl. build_storehouse, every settlement with ≥1 storehouse/
  workshop/crop, one goal per settlement with matching stage/next targetStage
  or town maintain, settlement-4 non-survival with workshop+crop, a town
  present, JSON roundtrip).
  Stage/settlement group (10 tests): pure stage threshold/stableTicks/
  regression hysteresis evaluation (incl. lit campfire requirements and
  zero-structure/lit regression conditions); stage-gated utility (survival
  social suppression/safe help/no homestead shelter/no leisure, camp moderated
  socialize/coverage, village/town full social/leisure safety/cooldown/
  critical needs, own-settlement fire targets), 33 GOAP actions / 15 goals
  incl. `canLeisure` leisure action and task goals, stage-aware dialogue; deterministic clustering/
  membership/advance/dissolve (LINK=12, MERGE=15, JOIN=26, exact settlement
  keys, founded/stage event payloads, zero-structure retention then
  `dissolved` event); merge keeping min id with `absorbedId` and split
  retaining old id/new id; village→camp 240-tick regression hysteresis;
  membership bounded by STAY_RADIUS=38; talk recruitment bounded/non-stealing
  eligibility deferred to cadence; zero-structure village regression through
  hysteresis emitting `dissolved` (`transitions.dissolved = 1`); corrupt
  `LifeSettlements`/`LifeAgent` snapshot state rejected fail-fast; snapshot
  restore preserving `LifeSettlements`/agent stage/membership, deterministic
  restored twins and offline freezing stages/settlements with 0 events.
  Village facilities/shared-storage/farming/tasks group (25 tests): pure
  `LifeStorage` add/remove/capacity/key-order/best-food/fresh-spoil/count
  conservation helpers; GOAP plans for `eat_from_storage`, storehouse (6 wood
  + 2 stone via withdrawals/gather), workshop (6 wood + 3 stone), deposit,
  plant, harvest; stage-gated utility (survival none, camp
  storehouse/stockpile, village/town workshop/farm/stockpile, unsafe
  suppression); camp storehouse build from zero with
  `build`+`buildingKind:"storehouse"` event and telemetry; camp rejects
  workshop/crops while village builds workshop + plants crop (events, growth,
  metrics); eat-from-storage priority/nutrition/conservation; withdraw
  wood/stone for a campfire build conserving counts; stockpile surplus above
  reserves/capacity boundary without event spam; harvest +2 berries resetting
  plot while keeping entity/eating; storehouse/workshop threshold and
  facility-loss regression hysteresis tests (village 240 ticks, town 300
  ticks, saved-metrics roundtrip); storehouse/workshop cluster anchors with
  storage food in `foodUnits` and crops counted only when owned within radius
  20; corrupt `LifeStorage`/settlement facility snapshot state rejected
  fail-fast and offline freeze of storage/facilities while base `Crop` growth
  advances; facility-only settlement restore keeps its id without
  rekeying/dissolving (center fallback skips only when all four structure
  counts sum to 0, pre-cadence reconciliation); pending-merge restore keeps
  both saved ids with partitioned structures before cadence, then merges into
  the min id with `absorbedId` and no dissolved event; invalid storehouse LifeStorage
  (capacity 0, missing component, on villager) rejected and stale
  storage/facility/crop/foodUnits aggregates recomputed from actual entities;
  nearby 18-unit settlements isolate metrics/crops/planted plot ownership
  (strict nearest center, ties unowned), neighbor crops/workshops/storehouses
  (no harvest, no craft bonus, no storage use), and shared storage resolves
  only among own storehouses before/after restore (nearest eligible own,
  neighbor ignored). The final 8 task tests cover pure stage-goal/target/
  capacity helpers (`computeLifeSettlementGoal` requirement keys/met counts/
  town maintain, `lifeSettlementTaskCapacity`, tool/storage-food targets);
  task GOAP plans and guided utility (`guidedGoal`/`guidedScore` max merge);
  `build_storehouse` task publish/assign/complete/event/goal update; guided
  `stockpile_food` gather + `deposit_task_food` completion; guided
  `harvest_crops` completion; guided `craft_tool` completion; corrupt
  `LifeTasks` rejections (missing component, ids/duplicates/settlement/kind/
  range/assignee type/ticks/nextId, corrupt goals/requirements/metCount); and
  `LifeTasks` snapshot persistence with offline freeze of tasks/goals and zero
  events; planned village site test builds the workshop and plants crops on
  the site's zoned lots. Full suite now 103 files / 1093 tests (`vitest list`;
  327 survival tests / 24 files; targeted island-life 67 pass; final full
  parallel run passed 1093/1093).
- At least one real WebSocket e2e test with two participants on `survivalGame`
  (join, map/content events, visibility, chat, gather/craft, save/restart resume).
