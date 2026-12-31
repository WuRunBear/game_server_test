/**
 * Shared world helpers for the town game: entity/state accessors, transient
 * motion builders, path movement, events, spawning and stats.
 *
 * All persistent mutations go through `world.setComponent` / transform updates
 * with fresh plain objects so replication and persistence see every change.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import {
  AnimalGenome,
  AnimalInfo,
  AnimalLifecycle,
  AnimalMotion,
  AnimalPreferences,
  AnimalState,
  Emotions,
  ResidentDirective,
  ResidentFamily,
  ResidentGenome,
  ResidentHealth,
  ResidentInfo,
  ResidentLifecycle,
  ResidentEconomy,
  ResidentMemory,
  ResidentMotion,
  ResidentNeeds,
  ResidentPreferences,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  TownAIStats,
  TownClock,
  TownRuntime,
  TownStats,
  TownWeather,
  VisitorInfo,
  VisitorIntent,
  type AnimalGenomeComponent,
  type AnimalInfoComponent,
  type AnimalLifecycleComponent,
  type AnimalMotionComponent,
  type AnimalPreferencesComponent,
  type AnimalStateComponent,
  type EmotionsComponent,
  type ResidentFamilyComponent,
  type ResidentGenomeComponent,
  type ResidentEconomyComponent,
  type ResidentHealthComponent,
  type ResidentInfoComponent,
  type ResidentLifecycleComponent,
  type ResidentMemoryComponent,
  type ResidentMotionComponent,
  type ResidentNeedsComponent,
  type ResidentPreferencesComponent,
  type ResidentRelationshipsComponent,
  type ResidentSkillsComponent,
  type ResidentStateComponent,
  type TownAIStatsComponent,
  type TownRuntimeComponent,
  type TownStatsComponent,
} from "./components.js";
import { zeroEmotionAcc, initialResidentEmotions, initialAnimalEmotions } from "./emotions.js";
import { DEFAULT_TOWN_MUTATION_RATE } from "./config.js";
import { expressAnimalGenome, founderAnimalGenome, founderResidentGenome } from "./genetics.js";
import { founderAnimalLifecycle } from "./lifecycle.js";
import {
  ACTIVITY_CODES,
  DEFAULT_TOWN_HUMAN_LIFECYCLE,
  DOMESTIC_SPECIES,
  INITIAL_NEEDS,
  MAX_TOWN_EVENTS_PER_TICK,
  SPECIES_DEFS,
  TOWN_TIME_SCALE,
  VISITOR_RADIUS,
  townTicks,
  WILDLIFE_SPECIES,
  allocateSpeciesCounts,
  type ActivityCode,
  type AnimalBehavior,
  type AnimalSpecies,
  type GoalCode,
  type TownHumanLifecycleConfig,
} from "./content.js";
import {
  TILE_WALKABLE,
  TOWN_SPACE,
  findPlace,
  isWalkableTile,
  nearestWalkableTileIndex,
  placeTargetTile,
  tileCenter,
  type PlaceDef,
  type TownMap,
} from "./map.js";
import { GridPathfinder } from "./pathfinding.js";
import { clamp, hash32, hashString, roundTo3 } from "./random.js";

// ---------------------------------------------------------------------------
// Simulation context shared by systems/brains/commands for one game config
// ---------------------------------------------------------------------------

export interface TownCounts {
  residents: number;
  wildlife: number;
  domestic: number;
}

export interface TownSim {
  seed: number;
  map: TownMap;
  pathfinder: GridPathfinder;
  places: ReadonlyMap<string, PlaceDef>;
  counts: TownCounts;
  baseWildlifeCounts: Record<string, number>;
  baseDomesticCounts: Record<string, number>;
  /** Per-allele mutation probability (TOWN_MUTATION_RATE, 0..1). */
  mutationRate: number;
  /** Hard safety ceiling for natural population growth (2x initial counts, min 20). */
  animalCap: number;
  /** Human lifecycle timing configuration resolved from env/game options. */
  human: TownHumanLifecycleConfig;
  /** Soft resident population target (initial founder count). */
  residentPopulationTarget: number;
  /** Hard resident population cap used to suppress births when reached. */
  residentPopulationCap: number;
}

export function createTownSim(
  seed: number,
  map: TownMap,
  counts: TownCounts,
  mutationRate: number = DEFAULT_TOWN_MUTATION_RATE,
  human: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): TownSim {
  const places = new Map<string, PlaceDef>();
  for (const place of map.places) places.set(place.id, place);
  const totalInitial = counts.wildlife + counts.domestic;
  return {
    seed,
    map,
    pathfinder: new GridPathfinder(map),
    places,
    counts,
    baseWildlifeCounts: allocateSpeciesCounts(counts.wildlife, WILDLIFE_SPECIES),
    baseDomesticCounts: allocateSpeciesCounts(counts.domestic, DOMESTIC_SPECIES),
    mutationRate: Math.max(0, Math.min(1, mutationRate)),
    animalCap: totalInitial <= 0 ? 0 : Math.max(20, Math.round(totalInitial * 1.35)),
    human: {
      lifespanDays: human.lifespanDays,
      gestationDays: human.gestationDays,
      childDays: human.childDays,
      teenDays: human.teenDays,
      courtshipDays: human.courtshipDays,
    },
    residentPopulationTarget: counts.residents,
    residentPopulationCap: Math.max(20, counts.residents, Math.round(counts.residents * 1.35)),
  };
}

export function getSimPlace(sim: TownSim, id: string | null): PlaceDef | undefined {
  if (id === null) return undefined;
  return sim.places.get(id) ?? findPlace(sim.map, id);
}

// ---------------------------------------------------------------------------
// World singleton helpers
// ---------------------------------------------------------------------------

export function getWorldEntity(world: World): EntityId {
  const ids = world.findByKind("world");
  const eid = ids[0];
  if (eid === undefined) throw new Error("town: world singleton entity is missing");
  return eid;
}

export function currentDay(world: World): number {
  const clock = world.getComponent(getWorldEntity(world), TownClock);
  return clock?.day ?? 1;
}

export function currentMinute(world: World): number {
  const clock = world.getComponent(getWorldEntity(world), TownClock);
  return clock?.minuteOfDay ?? 0;
}

function defaultRuntime(_day: number): TownRuntimeComponent {
  return {
    eventBudget: MAX_TOWN_EVENTS_PER_TICK,
    lastEventTick: {},
  };
}

export function ensureRuntime(world: World): TownRuntimeComponent {
  const worldEid = getWorldEntity(world);
  let runtime = world.getComponent(worldEid, TownRuntime);
  if (runtime === undefined) {
    runtime = defaultRuntime(currentDay(world));
    world.setComponent(worldEid, TownRuntime, runtime);
  }
  return runtime;
}

export function defaultTownAIStats(): TownAIStatsComponent {
  return {
    enabled: false,
    paused: false,
    model: "",
    assigned: 0,
    requests: 0,
    totalRequests: 0,
    ok: 0,
    invalid: 0,
    errors: 0,
    fallbacks: 0,
    skipped: 0,
    rateLimited: 0,
    planSteps: 0,
    planCompletions: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    avgLatencyMs: 0,
    circuitState: "closed",
    consecutiveFailures: 0,
  };
}

export function ensureAiStats(world: World): TownAIStatsComponent {
  const worldEid = getWorldEntity(world);
  let stats = world.getComponent(worldEid, TownAIStats);
  if (stats === undefined) {
    stats = defaultTownAIStats();
    world.setComponent(worldEid, TownAIStats, stats);
  }
  return stats;
}

export function defaultTownStats(counts: TownCounts): TownStatsComponent {
  return {
    residents: counts.residents,
    wildlife: counts.wildlife,
    domestic: counts.domestic,
    hunts: 0,
    socialEncounters: 0,
    meals: 0,
    births: 0,
    naturalDeaths: 0,
    starvationDeaths: 0,
    oldAgeDeaths: 0,
    maxGeneration: 0,
    residentBirths: 0,
    residentDeaths: 0,
    residentOldAgeDeaths: 0,
    marriages: 0,
    residentMaxGeneration: 0,
    memoriesRecorded: 0,
    memoriesForgotten: 0,
    friendshipsFormed: 0,
    conflicts: 0,
    skillLevelUps: 0,
    relationshipEdgesFormed: 0,
    relationshipEdgesPruned: 0,
    moneySupply: 0,
    wagesPaid: 0,
    taxesCollected: 0,
    subsidiesPaid: 0,
    reliefSpent: 0,
    purchases: 0,
    retailSpent: 0,
    mealsHome: 0,
    mealsPurchased: 0,
    mealsRelief: 0,
    cropsHarvested: 0,
    goodsProduced: 0,
    goodsConsumed: 0,
    tradeImports: 0,
    tradeExports: 0,
    interiorVisits: 0,
    homeUpgrades: 0,
    furnitureBought: 0,
    homeCleanings: 0,
    homeRepairs: 0,
    visitorTalks: 0,
    visitorTrades: 0,
    visitorGifts: 0,
    visitorQuestsAccepted: 0,
    visitorQuestsCompleted: 0,
    visitorCoinsSpent: 0,
    visitorCoinsEarned: 0,
    hazards: 0,
    hazardDays: 0,
    illnesses: 0,
    recoveries: 0,
    illnessDeaths: 0,
    clinicVisits: 0,
    incidents: 0,
    incidentsResolved: 0,
    incidentsPrevented: 0,
    patrols: 0,
  };
}

/** Deterministic initial ResidentHealth (fresh spawn / fallback for legacy worlds). */
export function makeInitialResidentHealth(
  seed: number,
  id: string,
  day: number,
): ResidentHealthComponent {
  const h = hashString(id);
  const immunity = 40 + (hash32(seed, h, 0x4ea1) % 16);
  return {
    health: 100,
    immunity,
    illness: null,
    lastCheckDay: Math.max(1, Math.floor(day)),
    lastClinicDay: 0,
  };
}

export function updateTownStats(
  world: World,
  patch: Partial<TownStatsComponent>,
): TownStatsComponent {
  const worldEid = getWorldEntity(world);
  const current = world.getComponent(worldEid, TownStats) ?? defaultTownStats({
    residents: 0,
    wildlife: 0,
    domestic: 0,
  });
  const next: TownStatsComponent = { ...current, ...patch };
  if (
    next.residents !== current.residents ||
    next.wildlife !== current.wildlife ||
    next.domestic !== current.domestic ||
    next.hunts !== current.hunts ||
    next.socialEncounters !== current.socialEncounters ||
    next.meals !== current.meals ||
    next.births !== current.births ||
    next.naturalDeaths !== current.naturalDeaths ||
    next.starvationDeaths !== current.starvationDeaths ||
    next.oldAgeDeaths !== current.oldAgeDeaths ||
    next.maxGeneration !== current.maxGeneration ||
    next.residentBirths !== current.residentBirths ||
    next.residentDeaths !== current.residentDeaths ||
    next.residentOldAgeDeaths !== current.residentOldAgeDeaths ||
    next.marriages !== current.marriages ||
    next.residentMaxGeneration !== current.residentMaxGeneration ||
    next.memoriesRecorded !== current.memoriesRecorded ||
    next.memoriesForgotten !== current.memoriesForgotten ||
    next.friendshipsFormed !== current.friendshipsFormed ||
    next.conflicts !== current.conflicts ||
    next.skillLevelUps !== current.skillLevelUps ||
    next.relationshipEdgesFormed !== current.relationshipEdgesFormed ||
    next.relationshipEdgesPruned !== current.relationshipEdgesPruned ||
    next.moneySupply !== current.moneySupply ||
    next.wagesPaid !== current.wagesPaid ||
    next.taxesCollected !== current.taxesCollected ||
    next.subsidiesPaid !== current.subsidiesPaid ||
    next.reliefSpent !== current.reliefSpent ||
    next.purchases !== current.purchases ||
    next.retailSpent !== current.retailSpent ||
    next.mealsHome !== current.mealsHome ||
    next.mealsPurchased !== current.mealsPurchased ||
    next.mealsRelief !== current.mealsRelief ||
    next.cropsHarvested !== current.cropsHarvested ||
    next.goodsProduced !== current.goodsProduced ||
    next.goodsConsumed !== current.goodsConsumed ||
    next.tradeImports !== current.tradeImports ||
    next.tradeExports !== current.tradeExports ||
    next.interiorVisits !== current.interiorVisits ||
    next.homeUpgrades !== current.homeUpgrades ||
    next.furnitureBought !== current.furnitureBought ||
    next.homeCleanings !== current.homeCleanings ||
    next.homeRepairs !== current.homeRepairs ||
    next.visitorTalks !== current.visitorTalks ||
    next.visitorTrades !== current.visitorTrades ||
    next.visitorGifts !== current.visitorGifts ||
    next.visitorQuestsAccepted !== current.visitorQuestsAccepted ||
    next.visitorQuestsCompleted !== current.visitorQuestsCompleted ||
    next.visitorCoinsSpent !== current.visitorCoinsSpent ||
    next.visitorCoinsEarned !== current.visitorCoinsEarned ||
    next.hazards !== current.hazards ||
    next.hazardDays !== current.hazardDays ||
    next.illnesses !== current.illnesses ||
    next.recoveries !== current.recoveries ||
    next.illnessDeaths !== current.illnessDeaths ||
    next.clinicVisits !== current.clinicVisits ||
    next.incidents !== current.incidents ||
    next.incidentsResolved !== current.incidentsResolved ||
    next.incidentsPrevented !== current.incidentsPrevented ||
    next.patrols !== current.patrols
  ) {
    world.setComponent(worldEid, TownStats, next);
    return next;
  }
  return current;
}

/**
 * Emit a bounded, cooldown-gated `town-event` to all sessions. Returns false
 * when the per-tick budget or per-kind cooldown suppressed it. `cooldownTicks`
 * is in live ticks (game-time cooldown constants are scaled via townTicks).
 */
export function emitTownEvent(
  ctx: GameContext,
  runtime: TownRuntimeComponent,
  kind: string,
  cooldownTicks: number,
  text: string,
  extra?: Record<string, unknown>,
): boolean {
  if (runtime.eventBudget <= 0) return false;
  const last = runtime.lastEventTick[kind];
  if (last !== undefined && ctx.tick - last < cooldownTicks) return false;
  runtime.eventBudget -= 1;
  runtime.lastEventTick[kind] = ctx.tick;
  ctx.emitAll("town-event", {
    kind,
    text,
    tick: ctx.tick,
    ...(extra ?? {}),
  });
  return true;
}

// ---------------------------------------------------------------------------
// Resident state / needs / motion
// ---------------------------------------------------------------------------

export const ACTIVITY_SET: ReadonlySet<string> = new Set(ACTIVITY_CODES);

/** Snap a movement coordinate: 3 decimals at legacy scale (faithful old snapshots), 9 decimals when scaled. */
export function roundTownCoord(value: number): number {
  if (TOWN_TIME_SCALE === 1) return roundTo3(value);
  return Math.round(value * 1e9) / 1e9;
}

export function makeResidentState(
  activity: ActivityCode,
  goal: GoalCode,
  placeId: string | null,
  brain: "bt" | "ai",
  indoor: boolean,
): ResidentStateComponent {
  return { activity, goal, placeId, brain, indoor };
}

/** Patch ResidentState, writing only when a field actually changes. */
export function patchResidentState(
  world: World,
  eid: EntityId,
  current: ResidentStateComponent,
  patch: Partial<ResidentStateComponent>,
): ResidentStateComponent {
  const activity = patch.activity ?? current.activity;
  const goal = patch.goal ?? current.goal;
  const placeId = patch.placeId !== undefined ? patch.placeId : current.placeId;
  const brain = patch.brain ?? current.brain;
  const indoor = patch.indoor ?? current.indoor;
  if (
    activity === current.activity &&
    goal === current.goal &&
    placeId === current.placeId &&
    brain === current.brain &&
    indoor === current.indoor
  ) {
    return current;
  }
  const next: ResidentStateComponent = { activity, goal, placeId, brain, indoor };
  world.setComponent(eid, ResidentState, next);
  return next;
}

export function patchResidentNeeds(
  world: World,
  eid: EntityId,
  current: ResidentNeedsComponent,
  patch: Partial<ResidentNeedsComponent>,
): ResidentNeedsComponent {
  const hunger = patch.hunger !== undefined ? clampInt(patch.hunger) : current.hunger;
  const thirst = patch.thirst !== undefined ? clampInt(patch.thirst) : current.thirst;
  const energy = patch.energy !== undefined ? clampInt(patch.energy) : current.energy;
  const social = patch.social !== undefined ? clampInt(patch.social) : current.social;
  const hygiene = patch.hygiene !== undefined ? clampInt(patch.hygiene) : current.hygiene;
  if (
    hunger === current.hunger &&
    thirst === current.thirst &&
    energy === current.energy &&
    social === current.social &&
    hygiene === current.hygiene
  ) {
    return current;
  }
  const next: ResidentNeedsComponent = { hunger, thirst, energy, social, hygiene };
  world.setComponent(eid, ResidentNeeds, next);
  return next;
}

function clampInt(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function buildResidentMotion(seed: number, info: ResidentInfoComponent): ResidentMotionComponent {
  const h = hashString(info.id);
  return {
    wakeOffset: (hash32(seed, h, 101) % 31) - 15,
    bedOffset: (hash32(seed, h, 102) % 36) - 15,
    shiftOffset: (hash32(seed, h, 103) % 21) - 10,
    path: [],
    pathPos: 0,
    destTile: null,
    destKey: null,
    busyUntilTick: 0,
    busyAction: null,
    accHunger: 0,
    accThirst: 0,
    accEnergy: 0,
    accSocial: 0,
    accHygiene: 0,
    lastBreakfastDay: 0,
    lastLunchDay: 0,
    lastDinnerDay: 0,
    lastShopDay: 0,
    lastRestTick: -townTicks(10000),
    lastSocialEventTick: -townTicks(10000),
    lastShelterEventTick: -townTicks(10000),
    lastWashDay: 0,
    emotionAcc: zeroEmotionAcc(),
    aiAppliedKey: null,
    skillAcc: {},
    economyWorkAcc: 0,
    gait: "walk",
  };
}

export function ensureResidentMotion(
  world: World,
  eid: EntityId,
  info: ResidentInfoComponent,
  seed: number,
): ResidentMotionComponent {
  let motion = world.getComponent(eid, ResidentMotion);
  if (motion === undefined) {
    motion = buildResidentMotion(seed, info);
    world.setComponent(eid, ResidentMotion, motion);
  }
  return motion;
}

export function buildAnimalMotion(homeTile: number): AnimalMotionComponent {
  return {
    homeTile,
    path: [],
    pathPos: 0,
    destTile: null,
    destKey: null,
    nextDecisionTick: 0,
    huntReadyTick: 0,
    fleeUntilTick: 0,
    nextFleeCheckTick: 0,
    nextHuntCheckTick: 0,
    targetEid: null,
    targetTile: null,
    repathTick: 0,
    lastHuntDay: 0,
    busyUntilTick: 0,
    nextForageSearchTick: 0,
    emotionAcc: zeroEmotionAcc(),
  };
}

function animalAnchorTile(map: TownMap, info: AnimalInfoComponent, currentTile: number): number {
  if (info.wild) return currentTile;
  const placeTile = placeTargetTile(map, info.homeId);
  if (placeTile !== null) return placeTile;
  return currentTile;
}

export function ensureAnimalMotion(
  world: World,
  eid: EntityId,
  info: AnimalInfoComponent,
  map: TownMap,
): AnimalMotionComponent {
  let motion = world.getComponent(eid, AnimalMotion);
  if (motion === undefined) {
    const transform = world.getTransform(eid);
    const tile =
      transform !== undefined
        ? tileOfPosition(map, transform.x, transform.y)
        : map.spawn.y * map.width + map.spawn.x;
    motion = buildAnimalMotion(animalAnchorTile(map, info, tile));
    world.setComponent(eid, AnimalMotion, motion);
  }
  return motion;
}

export function tileOfPosition(map: TownMap, x: number, y: number): number {
  const tx = Math.max(0, Math.min(map.width - 1, Math.floor(x)));
  const ty = Math.max(0, Math.min(map.height - 1, Math.floor(y)));
  const idx = ty * map.width + tx;
  if (isWalkableTile(map, tx, ty) && TILE_WALKABLE[map.tiles[idx] ?? 7]) return idx;
  const nearest = nearestWalkableTileIndex(map, tx, ty, 8);
  return nearest >= 0 ? nearest : map.spawn.y * map.width + map.spawn.x;
}

export function setAnimalBehavior(
  world: World,
  eid: EntityId,
  current: AnimalStateComponent | undefined,
  behavior: AnimalBehavior,
): AnimalStateComponent {
  if (current !== undefined && current.behavior === behavior) return current;
  const next: AnimalStateComponent = { behavior };
  world.setComponent(eid, AnimalState, next);
  return next;
}

// ---------------------------------------------------------------------------
// Path following / movement
// ---------------------------------------------------------------------------

/**
 * Ensure `motion` has a path to `targetTile` for destination `destKey`.
 * Reuses the existing path when the destination is unchanged. Returns false
 * when unreachable.
 */
export function setPathDestination(
  sim: TownSim,
  motion: {
    path: number[];
    pathPos: number;
    destTile: number | null;
    destKey: string | null;
  },
  fromTile: number,
  targetTile: number,
  destKey: string,
): boolean {
  if (!isWalkableTile(sim.map, targetTile % sim.map.width, Math.floor(targetTile / sim.map.width))) {
    return false;
  }
  if (motion.destKey === destKey && motion.destTile === targetTile) {
    return true;
  }
  if (fromTile === targetTile) {
    motion.path = [];
    motion.pathPos = 0;
    motion.destTile = targetTile;
    motion.destKey = destKey;
    return true;
  }
  const path = sim.pathfinder.findPath(fromTile, targetTile);
  if (path === null) return false;
  motion.path = path;
  motion.pathPos = 0;
  motion.destTile = targetTile;
  motion.destKey = destKey;
  return true;
}

export function clearDestination(motion: {
  path: number[];
  pathPos: number;
  destTile: number | null;
  destKey: string | null;
}): void {
  motion.path = [];
  motion.pathPos = 0;
  motion.destTile = null;
  motion.destKey = null;
}

export function isAtDestination(motion: {
  path: number[];
  pathPos: number;
  destTile: number | null;
}): boolean {
  return motion.destTile !== null && motion.pathPos >= motion.path.length;
}

/**
 * Move an entity along its motion path by up to `step` tiles. Returns true if
 * the entity moved.
 */
export function advanceAlongPath(
  world: World,
  eid: EntityId,
  motion: {
    path: number[];
    pathPos: number;
    destTile: number | null;
    destKey: string | null;
  },
  step: number,
  map: TownMap,
): boolean {
  if (step <= 0 || motion.pathPos >= motion.path.length) return false;
  const transform = world.getTransform(eid);
  if (!transform) return false;
  let x = transform.x;
  let y = transform.y;
  let remaining = step;
  let moved = false;
  let guard = 0;
  while (remaining > 1e-9 && motion.pathPos < motion.path.length && guard < 8) {
    guard += 1;
    const nextTile = motion.path[motion.pathPos]!;
    const target = tileCenter(nextTile, map.width);
    const dx = target.x - x;
    const dy = target.y - y;
    const dist = Math.hypot(dx, dy);
    if (dist <= remaining + 1e-9) {
      x = target.x;
      y = target.y;
      remaining -= dist;
      motion.pathPos += 1;
      moved = true;
      if (dist < 1e-9) break;
    } else {
      x += (dx / dist) * remaining;
      y += (dy / dist) * remaining;
      remaining = 0;
      moved = true;
    }
  }
  if (moved) {
    world.updateTransform(eid, { x: roundTownCoord(x), y: roundTownCoord(y), space: TOWN_SPACE });
  }
  return moved;
}

export function canStandAt(map: TownMap, x: number, y: number, radius: number): boolean {
  const points: ReadonlyArray<readonly [number, number]> = [
    [x, y],
    [x - radius, y - radius],
    [x + radius, y - radius],
    [x - radius, y + radius],
    [x + radius, y + radius],
  ];
  for (const [px, py] of points) {
    if (!isWalkableTile(map, Math.floor(px), Math.floor(py))) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------

export interface ResidentPlan {
  info: ResidentInfoComponent;
  preferences: ResidentPreferencesComponent;
  genome: ResidentGenomeComponent;
  lifecycle: ResidentLifecycleComponent;
  family: ResidentFamilyComponent;
  homeTile: number;
  skills?: ResidentSkillsComponent;
  memory?: ResidentMemoryComponent;
  relationships?: ResidentRelationshipsComponent;
  economy?: ResidentEconomyComponent;
}

export function spawnResident(world: World, sim: TownSim, plan: ResidentPlan): EntityId {
  const center = tileCenter(plan.homeTile, sim.map.width);
  const day = currentDay(world);
  return world.createEntity("resident", {
    transform: { x: center.x, y: center.y, space: TOWN_SPACE },
    components: [
      [ResidentInfo, plan.info],
      [ResidentPreferences, plan.preferences],
      [ResidentGenome, plan.genome],
      [ResidentLifecycle, plan.lifecycle],
      [ResidentFamily, plan.family],
      [ResidentMemory, plan.memory ?? { memories: [], lastDecayDay: day }],
      [
        ResidentRelationships,
        plan.relationships ?? { edges: [], lastDecayDay: day },
      ],
      [ResidentSkills, plan.skills ?? { levels: {}, progress: {} }],
      [
        ResidentEconomy,
        plan.economy ?? { wallet: 0, workTicksToday: 0, totalEarned: 0, totalSpent: 0 },
      ],
      [ResidentNeeds, { ...INITIAL_NEEDS }],
      [ResidentHealth, makeInitialResidentHealth(sim.seed, plan.info.id, day)],
      [Emotions, initialResidentEmotions(sim.seed, plan.info, plan.preferences, plan.genome)],
      [
        ResidentState,
        makeResidentState("sleeping", "sleep", plan.info.homeId, "bt", true),
      ],
    ],
  });
}

export interface AnimalPlan {
  info: AnimalInfoComponent;
  preferences: AnimalPreferencesComponent;
  genome: AnimalGenomeComponent;
  lifecycle: AnimalLifecycleComponent;
  species: AnimalSpecies;
  tile: number;
  behavior: AnimalBehavior;
}

export function spawnAnimal(world: World, sim: TownSim, plan: AnimalPlan): EntityId {
  const center = tileCenter(plan.tile, sim.map.width);
  const x = roundTo3(center.x + (((hash32(plan.tile, plan.species.length) % 5) - 2) * 0.05));
  const y = roundTo3(center.y + (((hash32(plan.tile, plan.species.length, 3) % 5) - 2) * 0.05));
  return world.createEntity(plan.species, {
    transform: { x, y, space: TOWN_SPACE },
    components: [
      [AnimalInfo, plan.info],
      [AnimalPreferences, plan.preferences],
      [AnimalGenome, plan.genome],
      [AnimalLifecycle, plan.lifecycle],
      [AnimalState, { behavior: plan.behavior }],
      [
        Emotions,
        initialAnimalEmotions(
          sim.seed,
          plan.species,
          plan.preferences,
          expressAnimalGenome(plan.genome).fearfulness,
        ),
      ],
    ],
  });
}

const VISITOR_SPAWN_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
];

export function visitorSpawnPosition(map: TownMap, index: number): { x: number; y: number } {
  const ring = VISITOR_SPAWN_OFFSETS;
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const offset = ring[(index + attempt) % ring.length]!;
    const distance = Math.floor((index + attempt) / ring.length);
    const tx = map.spawn.x + offset[0] + distance * 3;
    const ty = map.spawn.y + offset[1];
    if (isWalkableTile(map, tx, ty)) return { x: tx + 0.5, y: ty + 0.5 };
  }
  return { x: map.spawn.x + 0.5, y: map.spawn.y + 0.5 };
}

export function spawnVisitor(
  world: World,
  map: TownMap,
  participantKey: string,
  index: number,
): EntityId {
  const pos = visitorSpawnPosition(map, index);
  return world.createEntity("visitor", {
    transform: { x: pos.x, y: pos.y, space: TOWN_SPACE },
    components: [
      [VisitorInfo, { name: participantKey }],
      [VisitorIntent, { dx: 0, dy: 0 }],
    ],
  });
}

/** Ensure a resident has a deterministic founder-style genome (fallback for manual worlds). */
export function ensureResidentGenome(
  world: World,
  eid: EntityId,
  seed: number,
  index: number,
  info: ResidentInfoComponent,
): ResidentGenomeComponent {
  let genome = world.getComponent(eid, ResidentGenome);
  if (genome === undefined) {
    genome = founderResidentGenome(seed, index, info);
    world.setComponent(eid, ResidentGenome, genome);
  }
  return genome;
}

/** Ensure an animal has a deterministic genome (fallback for manual/restored worlds). */
export function ensureAnimalGenome(
  world: World,
  eid: EntityId,
  seed: number,
  info: AnimalInfoComponent,
): AnimalGenomeComponent {
  let genome = world.getComponent(eid, AnimalGenome);
  if (genome === undefined) {
    genome = founderAnimalGenome(seed, info.species, eid >>> 0);
    world.setComponent(eid, AnimalGenome, genome);
  }
  return genome;
}

/** Ensure an animal has lifecycle/vitals state (fallback for manual/restored worlds). */
export function ensureAnimalLifecycle(
  world: World,
  eid: EntityId,
  seed: number,
  info: AnimalInfoComponent,
  genome: AnimalGenomeComponent,
): AnimalLifecycleComponent {
  let lifecycle = world.getComponent(eid, AnimalLifecycle);
  if (lifecycle === undefined) {
    lifecycle = founderAnimalLifecycle(seed, info.species, eid >>> 0, genome);
    world.setComponent(eid, AnimalLifecycle, lifecycle);
  }
  return lifecycle;
}

export function countAnimalSpecies(world: World): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const eid of world.query(AnimalInfo)) {
    const info = world.getComponent(eid, AnimalInfo);
    if (!info) continue;
    counts[info.species] = (counts[info.species] ?? 0) + 1;
  }
  return counts;
}

export function countWildlife(world: World): number {
  let count = 0;
  for (const eid of world.query(AnimalInfo)) {
    if (world.getComponent(eid, AnimalInfo)?.wild) count += 1;
  }
  return count;
}

export function countDomestic(world: World): number {
  let count = 0;
  for (const eid of world.query(AnimalInfo)) {
    if (world.getComponent(eid, AnimalInfo)?.wild === false) count += 1;
  }
  return count;
}

export function speciesBaseCount(sim: TownSim, species: AnimalSpecies): number {
  return sim.baseWildlifeCounts[species] ?? sim.baseDomesticCounts[species] ?? 0;
}

export function isWildSpecies(species: AnimalSpecies): boolean {
  return SPECIES_DEFS[species].wild;
}
