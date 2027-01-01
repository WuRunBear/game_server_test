/**
 * Island Life scenario — a living-island vertical slice for Survival.
 *
 * Enabled only when `SURVIVAL_SCENARIO=island-life` at module load. Adds:
 *  - a deterministic 64x64-cell local ecology layer (LifeEcology) aligned to
 *    the 希望岛 map: grass biomass, moisture and fish stock with slow local
 *    regrowth/diffusion and no magic wildlife or timer respawns;
 *  - ~50 randomly spawned islander NPCs (Villager + Inventory + LifeAgent +
 *    LifeBonds) driven by utility goal selection + a bounded GOAP planner;
 *  - a food web of rabbits/boars/wolves using persistent compact LifeCreature
 *    components, local grazing/drinking/hunting/reproduction/death;
 *  - social interactions with deterministic Chinese dialogue, bonds, food
 *    sharing and structured `speech` / `life-event` broadcasts.
 *
 * All persisted components are plain JSON. Transient planner/runtime state
 * lives in a WeakMap<World, LifeRuntime> and is rebuilt deterministically after
 * snapshot restore; offline progression freezes NPC/animal/ecology state while
 * base survival clock/crops/campfires/players continue.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, OfflineAdvanceContext, System } from "../../src/game/definition.js";
import { defineComponent } from "../../src/core/component.js";
import {
  Campfire,
  Crop,
  Health,
  Inventory,
  ResourceNode,
  Season,
  Weather,
  WorldClock,
  type InventoryComponent,
  type SeasonName,
  type WeatherKind,
} from "./components.js";
import {
  buildContentPayload,
  CAMPFIRE_MAX_FUEL_TICKS,
  CAMPFIRE_RANGE,
  CROP_BERRY_YIELD,
  ENEMY_DEFS,
  ITEMS,
  RESOURCE_DEFS,
  WOOD_FUEL_TICKS,
  type ContentPayload,
  type ResourceKind,
} from "./content.js";
import {
  addItem,
  cloneSlot,
  consumeInputs,
  countItem,
  createEmptyInventory,
  removeItem,
  transferItemsToInventory,
} from "./inventory.js";
import {
  collectWallsBySpace,
  getInventory,
  getWorldEntity,
  isPlainObject,
  moveWithEntityCollision,
  type WallCollider,
} from "./helpers.js";
import {
  clamp,
  DEFAULT_SPACE,
  hash32,
  ISLET_HEIGHT,
  ISLET_SEED,
  ISLET_WIDTH,
  isPositionSafeFromTide,
  isPositionWalkable,
  isTileTideFloodedAt,
  isTideFloodableTile,
  mulberry32,
  PLAYER_RADIUS,
  planWolfSpawns,
  playerSpawnPosition,
  getPortalSpawns,
  getTraderSpawn,
  ISLET_SPACE,
  islandLifeExclusionTiles,
  islandLifePlanForMap,
  ISLAND_LIFE_LAYOUT_VERSION,
  settlementSiteForPoint,
  SURVIVAL_MAP,
  TILE_FOREST,
  TILE_GRASS,
  TILE_PATH,
  TILE_ROCK,
  TILE_SAND,
  TILE_WATER,
  tileAt,
  tilesNearPositions,
  WORLD_SCALE,
  type IslandLifePlan,
  type IslandLifeSettlementSite,
  type IslandMap,
  type LifeSettlementLotKind,
  type Vec2,
} from "./map.js";
import {
  planAnimalHerds,
  type AnimalHerdPlan,
} from "./life-herds.js";
import {
  ISLAND_LIFE_CONFIG,
  ISLAND_LIFE_SCENARIO,
  type IslandLifeConfig,
} from "./scenario-config.js";
import { advanceSurvivalOffline } from "./offline.js";
import { Villager, type VillagerRole } from "./island-town.js";
import {
  initialLifePlannerState,
  LIFE_GOAP_ACTION_BY_ID,
  planLifeActions,
  type LifeGoalId,
  type LifeState,
} from "./life-goap.js";

// ---------------------------------------------------------------------------
// Life stages and settlement readiness
// ---------------------------------------------------------------------------

export const LIFE_STAGE_ORDER = ["survival", "camp", "village", "town"] as const;
export type LifeStage = (typeof LIFE_STAGE_ORDER)[number];

export const LIFE_STAGE_LABELS: Readonly<Record<LifeStage, string>> = Object.freeze({
  survival: "求生",
  camp: "营地",
  village: "村落",
  town: "城镇",
});

/** Fixed cadence (ticks) of the settlement aggregation system. */
export const LIFE_SETTLEMENT_STEP_TICKS = 30;
/** Structures closer than this are linked into the same settlement cluster. */
export const LIFE_SETTLEMENT_LINK_RADIUS = 12;
/** Cluster centers closer than this are merged (keeping the min id). */
export const LIFE_SETTLEMENT_MERGE_RADIUS = 15;
/** Unaffiliated islanders within this distance of a settlement center join it. */
export const LIFE_SETTLEMENT_JOIN_RADIUS = 26;
/**
 * Bounded radius retained for membership hysteresis: an existing member who
 * is outside JOIN_RADIUS keeps membership only while still nearest to its
 * settlement and within this distance (not an island-wide ghost link).
 */
export const LIFE_SETTLEMENT_STAY_RADIUS = 38;
/** Max center drift when matching a fresh structure cluster to a saved id. */
export const LIFE_SETTLEMENT_MATCH_RADIUS = 16;
/** Clear radius around the settlement center kept free of new structures. */
export const LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS = 2.5;
/** Deterministic build ring around the settlement center (stays inside LINK). */
export const LIFE_SETTLEMENT_BUILD_RING_MIN = 2.6;
export const LIFE_SETTLEMENT_BUILD_RING_MAX = 5.5;
/** Carried edible units a member is assumed to consume per game day. */
export const LIFE_SETTLEMENT_FOOD_UNITS_PER_MEMBER_DAY = 2;
/** Sustained-tick hysteresis before a settlement regresses one stage. */
export const LIFE_STAGE_REGRESS_TICKS: Readonly<
  Record<Exclude<LifeStage, "survival">, number>
> = Object.freeze({
  camp: 180,
  village: 240,
  town: 300,
});

export interface LifeSettlementMetrics {
  members: number;
  campfires: number;
  litCampfires: number;
  shelters: number;
  shelterCapacity: number;
  storehouses: number;
  storageCapacity: number;
  storageFood: number;
  storageWood: number;
  storageStone: number;
  workshops: number;
  crops: number;
  tools: number;
  /** Total carried food + shared storehouse food (storageFood). */
  foodUnits: number;
  foodDays: number;
  avgHunger: number;
  avgThirst: number;
  avgWarmth: number;
  avgHealth: number;
  criticalNeeds: number;
  structures: number;
}

export interface LifeStageThresholds {
  minMembers: number;
  minStructures: number;
  minCampfires: number;
  minLitCampfires: number;
  minShelters: number;
  /** Shelter capacity must be >= ceil(members * ratio). */
  minShelterCapacityRatio: number;
  minStorehouses: number;
  minWorkshops: number;
  minTools: number;
  minFoodDays: number;
  minAvgHunger: number;
  minAvgThirst: number;
  minAvgWarmth: number;
  minAvgHealth: number;
  maxCriticalNeeds: number;
  minStableTicks: number;
}

export const LIFE_STAGE_THRESHOLDS: Readonly<
  Record<Exclude<LifeStage, "survival">, LifeStageThresholds>
> = Object.freeze({
  camp: Object.freeze({
    minMembers: 3,
    minStructures: 1,
    minCampfires: 0,
    minLitCampfires: 0,
    minShelters: 0,
    minShelterCapacityRatio: 0,
    minStorehouses: 0,
    minWorkshops: 0,
    minTools: 0,
    minFoodDays: 0,
    minAvgHunger: 45,
    minAvgThirst: 45,
    minAvgWarmth: 40,
    minAvgHealth: 70,
    maxCriticalNeeds: 0,
    minStableTicks: 90,
  }),
  village: Object.freeze({
    minMembers: 8,
    minStructures: 2,
    minCampfires: 1,
    minLitCampfires: 1,
    minShelters: 1,
    minShelterCapacityRatio: 0.5,
    minStorehouses: 1,
    minWorkshops: 0,
    minTools: 2,
    minFoodDays: 0.1,
    minAvgHunger: 45,
    minAvgThirst: 45,
    minAvgWarmth: 40,
    minAvgHealth: 70,
    maxCriticalNeeds: 0,
    minStableTicks: 210,
  }),
  town: Object.freeze({
    minMembers: 15,
    minStructures: 3,
    minCampfires: 2,
    minLitCampfires: 1,
    minShelters: 3,
    minShelterCapacityRatio: 1,
    minStorehouses: 1,
    minWorkshops: 1,
    minTools: 4,
    minFoodDays: 0.2,
    minAvgHunger: 45,
    minAvgThirst: 45,
    minAvgWarmth: 40,
    minAvgHealth: 70,
    maxCriticalNeeds: 0,
    minStableTicks: 360,
  }),
});

export const LIFE_STAGE_STABILITY: Readonly<{
  maxCriticalNeeds: number;
  minAvgHunger: number;
  minAvgThirst: number;
  minAvgWarmth: number;
  minAvgHealth: number;
}> = Object.freeze({
  maxCriticalNeeds: 0,
  minAvgHunger: 45,
  minAvgThirst: 45,
  minAvgWarmth: 40,
  minAvgHealth: 70,
});

export interface LifeStageEvaluationInput {
  currentStage: LifeStage;
  metrics: LifeSettlementMetrics;
  stableTicks: number;
  regressTicks: number;
  stepTicks: number;
}

export interface LifeStageEvaluationResult {
  stage: LifeStage;
  advanced: boolean;
  regressed: boolean;
  stable: boolean;
  stableTicks: number;
  regressTicks: number;
}

export function isLifeSettlementStable(metrics: LifeSettlementMetrics): boolean {
  if (metrics.members <= 0) return false;
  return (
    metrics.criticalNeeds <= LIFE_STAGE_STABILITY.maxCriticalNeeds &&
    metrics.avgHunger >= LIFE_STAGE_STABILITY.minAvgHunger &&
    metrics.avgThirst >= LIFE_STAGE_STABILITY.minAvgThirst &&
    metrics.avgWarmth >= LIFE_STAGE_STABILITY.minAvgWarmth &&
    metrics.avgHealth >= LIFE_STAGE_STABILITY.minAvgHealth
  );
}

export function meetsLifeStageThresholds(
  stage: Exclude<LifeStage, "survival">,
  metrics: LifeSettlementMetrics,
): boolean {
  const t = LIFE_STAGE_THRESHOLDS[stage];
  return (
    metrics.members >= t.minMembers &&
    metrics.structures >= t.minStructures &&
    metrics.campfires >= t.minCampfires &&
    metrics.litCampfires >= t.minLitCampfires &&
    metrics.shelters >= t.minShelters &&
    metrics.shelterCapacity >= Math.ceil(metrics.members * t.minShelterCapacityRatio) &&
    metrics.storehouses >= t.minStorehouses &&
    metrics.workshops >= t.minWorkshops &&
    metrics.tools >= t.minTools &&
    metrics.foodDays >= t.minFoodDays &&
    metrics.avgHunger >= t.minAvgHunger &&
    metrics.avgThirst >= t.minAvgThirst &&
    metrics.avgWarmth >= t.minAvgWarmth &&
    metrics.avgHealth >= t.minAvgHealth &&
    metrics.criticalNeeds <= t.maxCriticalNeeds
  );
}

export function lifeStageRegressionCondition(
  stage: LifeStage,
  metrics: LifeSettlementMetrics,
): boolean {
  if (stage === "survival") return false;
  if (metrics.members <= 0) return true;
  if (metrics.structures <= 0) return true;
  const crisis =
    metrics.criticalNeeds >= Math.max(1, Math.ceil(metrics.members * 0.3)) ||
    metrics.avgHunger < 25 ||
    metrics.avgThirst < 25 ||
    metrics.avgWarmth < 25 ||
    metrics.avgHealth < 40 ||
    (metrics.foodDays <= 0 && metrics.avgHunger < 45);
  if (crisis) return true;
  // A camp with a surviving resident and structures stays camp; without this
  // a single-member camp oscillates camp <-> survival as its resident wanders
  // past the assignment radius. Empty camps still regress via members <= 0.
  if (stage === "camp") return metrics.members < 1;
  const minLit = stage === "village"
    ? LIFE_STAGE_THRESHOLDS.village.minLitCampfires
    : LIFE_STAGE_THRESHOLDS.town.minLitCampfires;
  if (stage === "village") {
    return (
      metrics.members < 6 ||
      metrics.shelters < 1 ||
      metrics.campfires < 1 ||
      metrics.litCampfires < minLit ||
      metrics.storehouses < LIFE_STAGE_THRESHOLDS.village.minStorehouses
    );
  }
  return (
    metrics.members < 12 ||
    metrics.shelters < 2 ||
    metrics.campfires < 1 ||
    metrics.litCampfires < minLit ||
    metrics.storehouses < LIFE_STAGE_THRESHOLDS.town.minStorehouses ||
    metrics.workshops < LIFE_STAGE_THRESHOLDS.town.minWorkshops
  );
}

/**
 * Pure per-cadence stage evaluation: advances at most one stage when all next
 * stage thresholds are met after sustained stability; regresses at most one
 * stage only after the regression condition holds for the full hysteresis
 * window so crises never flicker stages tick-to-tick.
 */
export function evaluateLifeSettlementStage(
  input: LifeStageEvaluationInput,
): LifeStageEvaluationResult {
  const { currentStage, metrics } = input;
  const step = Math.max(0, input.stepTicks);
  const stable = isLifeSettlementStable(metrics);
  const stableTicks = stable ? Math.max(0, input.stableTicks) + step : 0;
  const currentIndex = LIFE_STAGE_ORDER.indexOf(currentStage);
  const next = LIFE_STAGE_ORDER[currentIndex + 1];
  if (next !== undefined) {
    const nextKey = next as Exclude<LifeStage, "survival">;
    if (
      meetsLifeStageThresholds(nextKey, metrics) &&
      stableTicks >= LIFE_STAGE_THRESHOLDS[nextKey].minStableTicks
    ) {
      return {
        stage: next,
        advanced: true,
        regressed: false,
        stable,
        stableTicks: 0,
        regressTicks: 0,
      };
    }
  }
  let regressTicks = 0;
  if (currentStage !== "survival" && lifeStageRegressionCondition(currentStage, metrics)) {
    regressTicks = Math.max(0, input.regressTicks) + step;
    if (regressTicks >= LIFE_STAGE_REGRESS_TICKS[currentStage]) {
      const previous = LIFE_STAGE_ORDER[currentIndex - 1] ?? "survival";
      return {
        stage: previous,
        advanced: false,
        regressed: true,
        stable,
        stableTicks: 0,
        regressTicks: 0,
      };
    }
  }
  return {
    stage: currentStage,
    advanced: false,
    regressed: false,
    stable,
    stableTicks,
    regressTicks,
  };
}

// ---------------------------------------------------------------------------
// Components and content
// ---------------------------------------------------------------------------

export const LIFE_ECOLOGY_SIZE = 64;
export const LIFE_ECOLOGY_STEP_TICKS = 30;

export type LifeSpecies = "rabbit" | "boar" | "wolf";

export interface LifeEcologyComponent {
  width: number;
  height: number;
  /** Per-cell grass biomass 0..100 (row-major, 64x64). */
  grass: number[];
  /** Per-cell moisture 0..100. */
  moisture: number[];
  /** Per-cell fish stock 0..100 (water cells only; land is 0). */
  fish: number[];
  /** Persisted cumulative scenario counters (survive snapshot/restore). */
  stats?: LifeStatsCounters;
}

export interface LifeCreatureComponent {
  species: LifeSpecies;
  energy: number;
  water: number;
  sex: "m" | "f";
  ageTicks: number;
  cooldownUntilTick: number;
  /** Persisted herd/warren/pack id (`rabbit-1`, `boar-2`, `wolf-1`, ...). */
  herdId: string;
}

export interface LifeAgentComponent {
  id: string;
  name: string;
  hunger: number;
  thirst: number;
  energy: number;
  warmth: number;
  social: number;
  health: number;
  goal: string;
  action: string;
  /** Persisted settlement membership (null when unaffiliated). */
  settlementId: string | null;
  /** Runtime stage of the member's settlement, or "survival" when unaffiliated. */
  stage: LifeStage;
}

export interface LifeSettlement {
  id: string;
  x: number;
  y: number;
  stage: LifeStage;
  members: number;
  campfires: number;
  litCampfires: number;
  shelters: number;
  shelterCapacity: number;
  storehouses: number;
  storageCapacity: number;
  storageFood: number;
  storageWood: number;
  storageStone: number;
  workshops: number;
  crops: number;
  tools: number;
  /** Total carried food + storageFood. */
  foodUnits: number;
  stableTicks: number;
  foundedTick: number;
  stageSinceTick: number;
}

export const LIFE_STORAGE_ITEM_IDS = [
  "berry",
  "raw_fish",
  "raw_meat",
  "cooked_fish",
  "cooked_meat",
  "wood",
  "stone",
] as const;
export type LifeStorageItemId = (typeof LIFE_STORAGE_ITEM_IDS)[number];

export interface LifeStorageStock {
  berry: number;
  raw_fish: number;
  raw_meat: number;
  cooked_fish: number;
  cooked_meat: number;
  wood: number;
  stone: number;
}

export interface LifeStorageComponent {
  /** Maximum total stored units across all stock items. */
  capacity: number;
  stock: LifeStorageStock;
}

export const LIFE_TASK_KINDS = [
  "build_storehouse",
  "build_workshop",
  "stockpile_food",
  "harvest_crops",
  "craft_tool",
] as const;
export type LifeTaskKind = (typeof LIFE_TASK_KINDS)[number];

export const LIFE_TASK_LABELS: Readonly<Record<LifeTaskKind, string>> = Object.freeze({
  build_storehouse: "建造仓库",
  build_workshop: "建造工坊",
  stockpile_food: "储备食物",
  harvest_crops: "收获作物",
  craft_tool: "制作工具",
});

export const LIFE_TASK_REQUIREMENT_KEYS = [
  "members",
  "structures",
  "campfires",
  "litCampfires",
  "shelters",
  "shelterCapacity",
  "storehouses",
  "workshops",
  "tools",
  "foodDays",
  "stable",
  "stableTicks",
] as const;
export type LifeTaskRequirementKey = (typeof LIFE_TASK_REQUIREMENT_KEYS)[number];

export interface LifeTaskRequirement {
  key: LifeTaskRequirementKey;
  current: number;
  target: number;
  met: boolean;
}

export interface LifeTask {
  id: string;
  settlementId: string;
  kind: LifeTaskKind;
  progress: number;
  target: number;
  assigneeId: string | null;
  createdTick: number;
  updatedTick: number;
  expiresTick: number;
}

/** Stage-based long-term objective derived from a settlement's next threshold. */
export interface LifeSettlementGoal {
  settlementId: string;
  stage: LifeStage;
  targetStage: LifeStage;
  maintain: boolean;
  requirements: LifeTaskRequirement[];
  metCount: number;
  totalCount: number;
  updatedTick: number;
}

export interface LifeTasksComponent {
  tasks: LifeTask[];
  goals: LifeSettlementGoal[];
  nextId: number;
}

export interface LifeSettlementsComponent {
  settlements: LifeSettlement[];
  nextId: number;
}

export interface LifeBondEntry {
  id: string;
  familiarity: number;
  trust: number;
  talks: number;
}

export interface LifeBondsComponent {
  bonds: LifeBondEntry[];
}

export interface LifeShelterComponent {
  ownerId: string;
  capacity: number;
}

export const LifeEcology = defineComponent<LifeEcologyComponent>("LifeEcology", {
  replicated: false,
  persist: true,
});

export const LifeCreature = defineComponent<LifeCreatureComponent>("LifeCreature", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 4,
});

export const LifeAgent = defineComponent<LifeAgentComponent>("LifeAgent", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 4,
});

export const LifeBonds = defineComponent<LifeBondsComponent>("LifeBonds", {
  replicated: false,
  persist: true,
});

export const LifeShelter = defineComponent<LifeShelterComponent>("LifeShelter", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 8,
});

export const LifeSettlements = defineComponent<LifeSettlementsComponent>("LifeSettlements", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 10,
});

export const LifeStorage = defineComponent<LifeStorageComponent>("LifeStorage", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 8,
});

export const LifeTasks = defineComponent<LifeTasksComponent>("LifeTasks", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 10,
});

/** Scenario-only components (never appended to the default ALL_COMPONENTS). */
export const ISLAND_LIFE_COMPONENTS = [
  Villager,
  LifeEcology,
  LifeCreature,
  LifeAgent,
  LifeBonds,
  LifeShelter,
  LifeSettlements,
  LifeStorage,
  LifeTasks,
] as const;

export const LIFE_SHELTER_CAPACITY = 6;
export const LIFE_SHELTER_COST = Object.freeze({ wood: 5, stone: 1 });
export const LIFE_CAMPFIRE_COST = Object.freeze({ wood: 3, stone: 2 });
export const LIFE_STOREHOUSE_COST = Object.freeze({ wood: 6, stone: 2 });
export const LIFE_WORKSHOP_COST = Object.freeze({ wood: 6, stone: 3 });
export const LIFE_SHELTER_WORK_TICKS = 60;
export const LIFE_CAMPFIRE_WORK_TICKS = 40;
export const LIFE_STOREHOUSE_WORK_TICKS = 90;
export const LIFE_WORKSHOP_WORK_TICKS = 100;
export const LIFE_STORAGE_CAPACITY = 60;
export const LIFE_STORAGE_WITHDRAW_TICKS = 4;
export const LIFE_STORAGE_DEPOSIT_TICKS = 6;
export const LIFE_STORAGE_EAT_TICKS = 8;
export const LIFE_STORAGE_INTERACT_RANGE = 2.2;
/** Personal carried reserves kept when depositing surplus into storage. */
export const LIFE_STORAGE_FOOD_RESERVE = 1;
export const LIFE_STORAGE_WOOD_RESERVE = 2;
export const LIFE_STORAGE_STONE_RESERVE = 2;
/** Crops within this radius of a settlement center belong to that settlement. */
export const LIFE_SETTLEMENT_CROP_RADIUS = 20;
/** Max distance from settlement center for deterministic crop placement. */
export const LIFE_CROP_RING_MAX = 10;
export const LIFE_PLANT_GATHER_TICKS = 10;
export const LIFE_PLANT_TICKS = 20;
export const LIFE_HARVEST_TICKS = 12;
/** Target crop count per settlement: max(1, ceil(members / 6)). */
export const LIFE_CROPS_PER_MEMBERS = 6;
/** Per-settlement task board tuning. */
export const LIFE_TASK_MAX_ACTIVE_PER_SETTLEMENT = 3;

/** Scale concurrent task workers with settlement size so small camps keep socializing. */
export function lifeSettlementTaskCapacity(members: number): number {
  if (!Number.isFinite(members) || members <= 0) return 0;
  return Math.max(
    1,
    Math.min(
      LIFE_TASK_MAX_ACTIVE_PER_SETTLEMENT,
      Math.floor(Math.max(1, members) / 3),
    ),
  );
}
export const LIFE_TASK_COOLDOWN_TICKS: Readonly<Record<LifeTaskKind, number>> = Object.freeze({
  build_storehouse: 600,
  build_workshop: 600,
  stockpile_food: 1800,
  harvest_crops: 2400,
  craft_tool: 900,
});
export const LIFE_TASK_TTL_TICKS: Readonly<Record<LifeTaskKind, number>> = Object.freeze({
  build_storehouse: 2400,
  build_workshop: 2400,
  stockpile_food: 1200,
  harvest_crops: 600,
  craft_tool: 1200,
});
export const LIFE_TASK_TOOL_TARGETS: Readonly<Record<LifeStage, number>> = Object.freeze({
  survival: 0,
  camp: 2,
  village: 4,
  town: 4,
});
export const LIFE_TASK_STORAGE_FOOD_TARGETS: Readonly<Record<LifeStage, number>> = Object.freeze({
  survival: 0,
  camp: 2,
  village: 3,
  town: 4,
});
export const LIFE_TASK_FOOD_BATCH_MAX = 3;

export function createEmptyLifeTasks(): LifeTasksComponent {
  return { tasks: [], goals: [], nextId: 1 };
}

export function createEmptyLifeStorageStock(): LifeStorageStock {
  return {
    berry: 0,
    raw_fish: 0,
    raw_meat: 0,
    cooked_fish: 0,
    cooked_meat: 0,
    wood: 0,
    stone: 0,
  };
}

export function createLifeStorage(capacity: number = LIFE_STORAGE_CAPACITY): LifeStorageComponent {
  return { capacity, stock: createEmptyLifeStorageStock() };
}

export function isLifeStorageItemId(value: string): value is LifeStorageItemId {
  return (LIFE_STORAGE_ITEM_IDS as readonly string[]).includes(value);
}

export function lifeStorageTotal(storage: LifeStorageComponent): number {
  let total = 0;
  for (const itemId of LIFE_STORAGE_ITEM_IDS) total += storage.stock[itemId];
  return total;
}

export function lifeStorageFoodTotal(storage: LifeStorageComponent): number {
  const stock = storage.stock;
  return stock.berry + stock.raw_fish + stock.raw_meat + stock.cooked_fish + stock.cooked_meat;
}

/** Priority order for consuming shared food: cooked > raw > berries. */
export function lifeStorageBestFoodItem(
  storage: LifeStorageComponent,
): LifeStorageItemId | null {
  const priority: readonly LifeStorageItemId[] = [
    "cooked_meat",
    "cooked_fish",
    "raw_meat",
    "raw_fish",
    "berry",
  ];
  for (const itemId of priority) {
    if (storage.stock[itemId] > 0) return itemId;
  }
  return null;
}

/** Pure deposit respecting capacity; returns a new component or null. */
export function lifeStorageAddItem(
  storage: LifeStorageComponent,
  itemId: LifeStorageItemId,
  count: number = 1,
): LifeStorageComponent | null {
  if (!isLifeStorageItemId(itemId)) return null;
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  const capacity = Math.max(0, Math.floor(storage.capacity));
  if (lifeStorageTotal(storage) + count > capacity) return null;
  return {
    capacity: storage.capacity,
    stock: { ...storage.stock, [itemId]: storage.stock[itemId] + count },
  };
}

/** Pure withdrawal; returns a new component or null when stock is short. */
export function lifeStorageRemoveItem(
  storage: LifeStorageComponent,
  itemId: LifeStorageItemId,
  count: number = 1,
): LifeStorageComponent | null {
  if (!isLifeStorageItemId(itemId)) return null;
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  if (storage.stock[itemId] < count) return null;
  return {
    capacity: storage.capacity,
    stock: { ...storage.stock, [itemId]: storage.stock[itemId] - count },
  };
}

export interface IslandLifeContentPayload extends ContentPayload {
  scenario: {
    id: typeof ISLAND_LIFE_SCENARIO;
    seed: number;
    mapSize: number;
    npcCount: number;
    ecologyGrid: number;
    ecologyStepTicks: number;
    stages: {
      order: LifeStage[];
      labels: Record<LifeStage, string>;
      thresholds: Record<Exclude<LifeStage, "survival">, LifeStageThresholds>;
      regressTicks: Record<Exclude<LifeStage, "survival">, number>;
    };
  };
  life: {
    goals: string[];
    actions: string[];
    buildings: {
      campfire: { cost: { wood: number; stone: number }; workTicks: number };
      shelter: {
        cost: { wood: number; stone: number };
        workTicks: number;
        capacity: number;
      };
      storehouse: {
        cost: { wood: number; stone: number };
        workTicks: number;
        capacity: number;
      };
      workshop: { cost: { wood: number; stone: number }; workTicks: number };
    };
  };
}

export const ISLAND_LIFE_GOAL_CODES = [
  "drink",
  "eat",
  "warm",
  "rest",
  "socialize",
  "shelter",
  "heal",
  "leisure",
  "build_storehouse",
  "build_workshop",
  "farm",
  "stockpile",
  "task_food",
  "task_harvest",
  "task_tool",
  "idle",
] as const;

export const ISLAND_LIFE_ACTION_CODES = [
  "idle",
  "moving",
  "gathering",
  "crafting",
  "fishing",
  "hunting",
  "cooking",
  "building",
  "eating",
  "drinking",
  "resting",
  "warming",
  "talking",
  "healing",
  "relaxing",
  "farming",
  "storing",
] as const;

/** Scenario-only content payload: default content plus living-island metadata. */
export function buildIslandLifeContentPayload(): IslandLifeContentPayload {
  const config = ISLAND_LIFE_CONFIG;
  return {
    ...buildContentPayload(),
    scenario: {
      id: ISLAND_LIFE_SCENARIO,
      seed: config.seed,
      mapSize: config.mapSize,
      npcCount: config.npcCount,
      ecologyGrid: LIFE_ECOLOGY_SIZE,
      ecologyStepTicks: LIFE_ECOLOGY_STEP_TICKS,
      stages: {
        order: [...LIFE_STAGE_ORDER],
        labels: { ...LIFE_STAGE_LABELS },
        thresholds: {
          camp: { ...LIFE_STAGE_THRESHOLDS.camp },
          village: { ...LIFE_STAGE_THRESHOLDS.village },
          town: { ...LIFE_STAGE_THRESHOLDS.town },
        },
        regressTicks: { ...LIFE_STAGE_REGRESS_TICKS },
      },
    },
    life: {
      goals: [...ISLAND_LIFE_GOAL_CODES],
      actions: [...ISLAND_LIFE_ACTION_CODES],
      buildings: {
        campfire: { cost: { ...LIFE_CAMPFIRE_COST }, workTicks: LIFE_CAMPFIRE_WORK_TICKS },
        shelter: {
          cost: { ...LIFE_SHELTER_COST },
          workTicks: LIFE_SHELTER_WORK_TICKS,
          capacity: LIFE_SHELTER_CAPACITY,
        },
        storehouse: {
          cost: { ...LIFE_STOREHOUSE_COST },
          workTicks: LIFE_STOREHOUSE_WORK_TICKS,
          capacity: LIFE_STORAGE_CAPACITY,
        },
        workshop: {
          cost: { ...LIFE_WORKSHOP_COST },
          workTicks: LIFE_WORKSHOP_WORK_TICKS,
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

export const ISLAND_LIFE_NPC_SPEED = 3.6;
export const ISLAND_LIFE_HUNT_SPEED = 4.2;
export const ISLAND_LIFE_NPC_SPAWN_SPEED = 1.4;
export const ISLAND_LIFE_GATHER_RANGE = 1.7;
export const ISLAND_LIFE_BUILD_RANGE = 1.2;
export const ISLAND_LIFE_TALK_RANGE = 2.6;
export const ISLAND_LIFE_TALK_SEARCH_RANGE = 50;
export const ISLAND_LIFE_TALK_TICKS = 12;
export const ISLAND_LIFE_TALK_COOLDOWN_TICKS = 140;
export const ISLAND_LIFE_PAIR_COOLDOWN_TICKS = 220;
export const ISLAND_LIFE_DRINK_TICKS = 15;
export const ISLAND_LIFE_EAT_TICKS = 8;
export const ISLAND_LIFE_COOK_TICKS = 25;
export const ISLAND_LIFE_CRAFT_TICKS = 30;
export const ISLAND_LIFE_WORKSHOP_CRAFT_TICKS = 20;
export const ISLAND_LIFE_FISH_TICKS = 40;
export const ISLAND_LIFE_GATHER_TICKS = 16;
export const ISLAND_LIFE_WARM_TICKS = 16;
export const ISLAND_LIFE_HEAL_TICKS = 12;
export const ISLAND_LIFE_LEISURE_TICKS = 30;
export const ISLAND_LIFE_LEISURE_COOLDOWN_TICKS = 420;
export const ISLAND_LIFE_MAX_REST_TICKS = 600;
export const ISLAND_LIFE_REST_ENERGY_PER_SEC = 6.5;
export const ISLAND_LIFE_FISH_MIN_STOCK = 8;
export const ISLAND_LIFE_FISH_CONSUME = 10;
export const ISLAND_LIFE_FISH_REGROW = 0.35;
export const ISLAND_LIFE_RECOVERY_NEIGHBOR_RADIUS = 10;
export const ISLAND_LIFE_RECOVERY_MIN_GRASS = 20;
export const ISLAND_LIFE_RECOVERY_MIN_MOISTURE = 20;
export const ISLAND_LIFE_GRAZE_RATE_PER_SEC = 0.45;
export const ISLAND_LIFE_MAX_RABBITS = 110;
export const ISLAND_LIFE_MAX_BOARS = 55;
export const ISLAND_LIFE_MAX_WOLVES = 8;
export const ISLAND_LIFE_WOLF_COUNT = 4;
export const ISLAND_LIFE_MAX_BONDS = 12;
export const ISLAND_LIFE_WATER_ACCESS_RANGE = 2.2;
export const ISLAND_LIFE_WATER_STOP_RANGE = 0.45;
/** Shore-target center distance to water; leaves margin for stopRange + arrival. */
export const ISLAND_LIFE_WATER_TARGET_RANGE = 1.5;
export const ISLAND_LIFE_SHORE_SCAN_RANGE = 2.5;
export const ISLAND_LIFE_FIRE_SEARCH_RANGE = 60;
/** Critical hunger where carried food is eaten / nearest food sought at once. */
export const ISLAND_LIFE_EMERGENCY_EAT_HUNGER = 30;
/** Consecutive ticks without meaningful net progress before movement fails. */
export const ISLAND_LIFE_MOVE_STUCK_TICKS = 30;
export const ISLAND_LIFE_FIRE_LOW_FUEL_TICKS = 600;
export const ISLAND_LIFE_REFUEL_TICKS = 10;
export const ISLAND_LIFE_STONE_RECOVERY_CADENCE = 80;
export const ISLAND_LIFE_STONE_RECOVERY_MIN_STEP = 80;
export const ISLAND_LIFE_PLANT_SELF_SEED_EVERY = 3;

const NPC_SEED_SALT = 0x11fe01;
const WOLF_SEED_SALT = 0x11fe02;
const ANIMAL_SEED_SALT = 0x11fe03;
const DIALOGUE_SALT = 0x11fe06;
const SHARE_SALT = 0x11fe07;
const TRAIT_SALT = 0x11fe08;

// Consumption/decay rates per game second (a 1200-tick day at 20 Hz is 60 s).
const NPC_HUNGER_DECAY_PER_SEC = 100 / (1.5 * 60); // 1.5 days to empty
const NPC_THIRST_DECAY_PER_SEC = 100 / 60; // 1 day
const NPC_ENERGY_DECAY_PER_SEC = 100 / (1.2 * 60); // ~1.2 days awake
const NPC_SOCIAL_DECAY_PER_SEC = 100 / (1.5 * 60); // 1.5 days
const NPC_BASE_WARMTH_DECAY_PER_SEC = 0.25;
const NPC_WARM_RECOVER_PER_SEC = 2.5;
const NPC_SOCIAL_TALK_GAIN = 60;
const NPC_SOCIAL_PARTNER_GAIN = 55;
const NPC_HEALTH_REGEN_PER_SEC = 0.15;

const ANIMAL_ENERGY_DECAY_PER_SEC: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 0.65,
  boar: 0.55,
  wolf: 0.45,
};
const ANIMAL_WATER_DECAY_PER_SEC: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 0.95,
  boar: 0.85,
  wolf: 0.8,
};
const ANIMAL_MAX_AGE_TICKS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 9000,
  boar: 12000,
  wolf: 16000,
};
const ANIMAL_MATURE_AGE_TICKS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 220,
  boar: 380,
  wolf: 650,
};
const ANIMAL_REPRO_COOLDOWN_TICKS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 360,
  boar: 620,
  wolf: 1100,
};
const ANIMAL_MATE_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 11,
  boar: 12,
  wolf: 14,
};
const ANIMAL_SPEED: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 3.4,
  boar: 2.4,
  wolf: 3.9,
};
const ANIMAL_WANDER_SPEED: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 1.4,
  boar: 1.1,
  wolf: 1.3,
};
const ANIMAL_WANDER_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 5,
  boar: 6,
  wolf: 7,
};
const ANIMAL_SPECIES_CAP: Readonly<Record<LifeSpecies, number>> = {
  rabbit: ISLAND_LIFE_MAX_RABBITS,
  boar: ISLAND_LIFE_MAX_BOARS,
  wolf: ISLAND_LIFE_MAX_WOLVES,
};
/** Shared herd territory radius around its home anchor. */
const ANIMAL_HERD_TERRITORY_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 12,
  boar: 14,
  wolf: 20,
};
/** Per-herd soft carrying capacity: births pause when a herd is full. */
const ANIMAL_HERD_MAX_SIZE: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 26,
  boar: 18,
  wolf: 8,
};
/** Members farther than this from the herd centroid regroup toward it. */
const ANIMAL_HERD_COHESION_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 4.5,
  boar: 5.5,
  wolf: 7,
};
/** Individual slot spread around the shared herd roam target. */
const ANIMAL_HERD_SPREAD: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 1.8,
  boar: 2.2,
  wolf: 2.0,
};
const ANIMAL_HERD_ROAM_MIN_TICKS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 110,
  boar: 160,
  wolf: 200,
};
const ANIMAL_HERD_ROAM_VARIANCE: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 80,
  boar: 110,
  wolf: 130,
};
const ANIMAL_HERD_ALERT_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 12,
  boar: 11,
  wolf: 0,
};
const ANIMAL_THREAT_WOLF_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 6,
  boar: 5,
  wolf: 0,
};
const ANIMAL_THREAT_HUNTER_RADIUS: Readonly<Record<LifeSpecies, number>> = {
  rabbit: 5.5,
  boar: 4.5,
  wolf: 0,
};

// ---------------------------------------------------------------------------
// Deterministic traits and spawns
// ---------------------------------------------------------------------------

export interface LifeTraits {
  sociability: number;
  diligence: number;
  altruism: number;
  foodPreference: "berries" | "fish" | "meat" | "any";
  homestead: boolean;
}

export function lifeTraitsFor(seed: number, index: number, id: string): LifeTraits {
  const idHash = hashString(id);
  const roll = (salt: number): number => hash32(seed, index, idHash, salt) / 4294967296;
  const prefRoll = Math.floor(roll(TRAIT_SALT + 4) * 4);
  const foodPreference =
    prefRoll === 0 ? "berries" : prefRoll === 1 ? "fish" : prefRoll === 2 ? "meat" : "any";
  return {
    sociability: roll(TRAIT_SALT + 1),
    diligence: roll(TRAIT_SALT + 2),
    altruism: roll(TRAIT_SALT + 3),
    foodPreference,
    homestead: roll(TRAIT_SALT + 5) < 0.28,
  };
}

export function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function islandLifeNpcId(index: number): string {
  return `islander-${String(index + 1).padStart(3, "0")}`;
}

export function islandLifeNpcName(index: number): string {
  return `岛民-${String(index + 1).padStart(3, "0")}`;
}

export interface IslandLifeNpcSpawn {
  index: number;
  id: string;
  name: string;
  role: VillagerRole;
  x: number;
  y: number;
}

export interface IslandLifeNpcSpawnOptions {
  seed?: number;
  excludeTiles?: ReadonlySet<string>;
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i] as T;
    items[i] = items[j] as T;
    items[j] = tmp;
  }
}

/**
 * Deterministically pick distinct safe non-floodable interior land tiles for
 * the islanders (seeded shuffle, no fixed town center). Falls back to safe
 * sand tiles only if interior candidates are exhausted.
 */
export function planIslandLifeNpcSpawns(
  map: IslandMap,
  npcCount: number,
  options: IslandLifeNpcSpawnOptions = {},
): IslandLifeNpcSpawn[] {
  const count = Math.max(0, Math.floor(npcCount));
  if (count === 0) return [];
  const seed = options.seed ?? ISLAND_LIFE_CONFIG.seed;
  const plan = islandLifePlanForMap(seed, map);
  if (plan !== null && plan.sites.length > 0) {
    const planned = planNpcSpawnsOnSites(plan, count, seed, options.excludeTiles);
    if (planned.length === count) {
      return planned.map((position, index) => ({
        index,
        id: islandLifeNpcId(index),
        name: islandLifeNpcName(index),
        role: "settler" as const,
        x: position.x,
        y: position.y,
      }));
    }
  }
  return planNpcSpawnsFallback(map, count, seed, options.excludeTiles);
}

function plannedSiteNpcCounts(siteCount: number, count: number): number[] {
  const weights =
    siteCount >= 4
      ? [0.36, 0.24, 0.2, 0.2]
      : siteCount === 3
        ? [0.4, 0.3, 0.3]
        : siteCount === 2
          ? [0.5, 0.5]
          : [1];
  const counts = new Array<number>(siteCount).fill(0);
  let assigned = 0;
  for (let i = 0; i < siteCount; i += 1) {
    const weight = siteCount >= 4 && i < 4 ? weights[i]! : 1 / siteCount;
    const value = Math.floor(count * weight);
    counts[i] = value;
    assigned += value;
  }
  let remaining = count - assigned;
  for (let i = 0; remaining > 0; i = (i + 1) % siteCount) {
    counts[i] = (counts[i] ?? 0) + 1;
    remaining -= 1;
  }
  // When count is smaller than the number of sites, keep earlier sites filled.
  if (count < siteCount) {
    for (let i = 0; i < siteCount; i += 1) {
      counts[i] = i < count ? 1 : 0;
    }
  }
  return counts;
}

function plannedHomeSiteForAgentId(
  plan: IslandLifePlan,
  agentId: string,
): IslandLifeSettlementSite | null {
  const match = /^islander-(\d+)$/.exec(agentId);
  if (!match) return null;
  const numeric = Number(match[1]);
  if (!Number.isSafeInteger(numeric) || numeric < 1) return null;
  const index = numeric - 1;
  const counts = plannedSiteNpcCounts(plan.sites.length, ISLAND_LIFE_CONFIG.npcCount);
  let cursor = 0;
  for (let siteIndex = 0; siteIndex < plan.sites.length; siteIndex += 1) {
    const count = counts[siteIndex] ?? 0;
    if (index >= cursor && index < cursor + count) return plan.sites[siteIndex]!;
    cursor += count;
  }
  return plan.sites[Math.min(plan.sites.length - 1, Math.floor(index / Math.max(1, ISLAND_LIFE_CONFIG.npcCount / plan.sites.length)))] ?? null;
}

function planNpcSpawnsOnSites(
  plan: IslandLifePlan,
  count: number,
  seed: number,
  excludeTiles: ReadonlySet<string> | undefined,
): Vec2[] {
  const excluded = excludeTiles ?? new Set<string>();
  const result: Vec2[] = [];
  const used = new Set<string>();
  const desired = plannedSiteNpcCounts(plan.sites.length, count);
  for (let siteIndex = 0; siteIndex < plan.sites.length; siteIndex += 1) {
    const site = plan.sites[siteIndex]!;
    const wanted = desired[siteIndex] ?? 0;
    if (wanted <= 0) continue;
    const candidates: Vec2[] = [];
    for (const position of site.spawnTiles) {
      const key = `${Math.floor(position.x)},${Math.floor(position.y)}`;
      if (used.has(key) || excluded.has(key)) continue;
      candidates.push({ x: position.x, y: position.y });
    }
    const rng = mulberry32(hash32(seed, NPC_SEED_SALT, site.index + 1, count));
    shuffleInPlace(candidates, rng);
    const take = Math.min(wanted, candidates.length);
    for (let i = 0; i < take; i += 1) {
      const position = candidates[i]!;
      const key = `${Math.floor(position.x)},${Math.floor(position.y)}`;
      used.add(key);
      result.push(position);
    }
  }
  if (result.length >= count) return result.slice(0, count);
  // Fallback fill from any safe interior land tiles if a site pool shrank.
  const fillNeeded = count - result.length;
  if (fillNeeded > 0) {
    const excludedWithUsed = new Set<string>(excludeTiles ?? []);
    for (const key of used) excludedWithUsed.add(key);
    const fallback = planNpcSpawnsFallback(plan.map, fillNeeded, seed, excludedWithUsed);
    for (const spawn of fallback) result.push({ x: spawn.x, y: spawn.y });
  }
  return result;
}

function planNpcSpawnsFallback(
  map: IslandMap,
  count: number,
  seed: number,
  excludeTiles: ReadonlySet<string> | undefined,
): IslandLifeNpcSpawn[] {
  if (count <= 0) return [];
  const rng = mulberry32(hash32(seed, NPC_SEED_SALT, count));
  const excluded = new Set<string>(excludeTiles ?? []);
  const spawn = playerSpawnPosition(map, 0);
  const trader = getTraderSpawn();
  for (const key of tilesNearPositions(
    map,
    [spawn, trader, ...defaultPortalPositions()],
    2.2,
  )) {
    excluded.add(key);
  }

  const interior: Vec2[] = [];
  const fallback: Vec2[] = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile === TILE_WATER) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      if (excluded.has(`${tx},${ty}`)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      if (tile === TILE_SAND) fallback.push({ x, y });
      else interior.push({ x, y });
    }
  }
  let candidates = interior;
  if (candidates.length < count) {
    candidates = [...interior, ...fallback];
  }
  if (candidates.length < count) {
    throw new Error(
      `Island life map has only ${candidates.length} safe spawn tiles for ${count} islanders`,
    );
  }
  shuffleInPlace(candidates, rng);
  const selected = candidates.slice(0, count);
  return selected.map((position, index) => ({
    index,
    id: islandLifeNpcId(index),
    name: islandLifeNpcName(index),
    role: "settler" as const,
    x: position.x,
    y: position.y,
  }));
}

function defaultPortalPositions(): Vec2[] {
  return getPortalSpawns()
    .filter((placement) => placement.sourceSpace === DEFAULT_SPACE)
    .map((placement) => ({ x: placement.sourceX, y: placement.sourceY }));
}

// ---------------------------------------------------------------------------
// Ecology grid geometry and initial state
// ---------------------------------------------------------------------------

interface LifeCellMapData {
  width: number;
  height: number;
  waterFrac: Float32Array;
  rockFrac: Float32Array;
  grassCap: Float32Array;
  fishCap: Float32Array;
  /** Cell-level BFS distance to the nearest cell containing water (0 = water cell). */
  waterDist: Uint8Array;
  /** Nearest safe shore-access tile center for each cell (guaranteed in range). */
  waterTargetX: Float32Array;
  waterTargetY: Float32Array;
}

const cellMapDataCache = new WeakMap<IslandMap, LifeCellMapData>();

function cellIndexForCell(cx: number, cy: number): number {
  return cy * LIFE_ECOLOGY_SIZE + cx;
}

/** Cell coordinate (0..63) containing continuous position (x, y). */
export function lifeCellCoordForPosition(map: IslandMap, x: number, y: number): { cx: number; cy: number } {
  const cx = clamp(Math.floor((x / map.width) * LIFE_ECOLOGY_SIZE), 0, LIFE_ECOLOGY_SIZE - 1);
  const cy = clamp(Math.floor((y / map.height) * LIFE_ECOLOGY_SIZE), 0, LIFE_ECOLOGY_SIZE - 1);
  return { cx, cy };
}

export function lifeCellIndexForPosition(map: IslandMap, x: number, y: number): number {
  const { cx, cy } = lifeCellCoordForPosition(map, x, y);
  return cellIndexForCell(cx, cy);
}

export function lifeCellCenterPosition(map: IslandMap, cellIndex: number): Vec2 {
  const cx = cellIndex % LIFE_ECOLOGY_SIZE;
  const cy = Math.floor(cellIndex / LIFE_ECOLOGY_SIZE);
  return {
    x: (cx + 0.5) * (map.width / LIFE_ECOLOGY_SIZE),
    y: (cy + 0.5) * (map.height / LIFE_ECOLOGY_SIZE),
  };
}

/** Exact local water check over a small tile window (never scans the full map). */
export function isNearWaterLocal(
  map: IslandMap,
  x: number,
  y: number,
  range: number,
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const minTx = Math.max(0, Math.floor(x - range - 1));
  const maxTx = Math.min(map.width - 1, Math.floor(x + range + 1));
  const minTy = Math.max(0, Math.floor(y - range - 1));
  const maxTy = Math.min(map.height - 1, Math.floor(y + range + 1));
  for (let ty = minTy; ty <= maxTy; ty += 1) {
    const rowOffset = ty * map.width;
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      if (map.tiles[rowOffset + tx] !== TILE_WATER) continue;
      const closestX = Math.min(Math.max(x, tx), tx + 1);
      const closestY = Math.min(Math.max(y, ty), ty + 1);
      if (Math.hypot(x - closestX, y - closestY) <= range) return true;
    }
  }
  return false;
}

/** Tide-aware local water check: at high tide flooded sand counts as water. */
export function isNearWaterAtTick(
  map: IslandMap,
  x: number,
  y: number,
  range: number,
  tick: number,
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const minTx = Math.max(0, Math.floor(x - range - 1));
  const maxTx = Math.min(map.width - 1, Math.floor(x + range + 1));
  const minTy = Math.max(0, Math.floor(y - range - 1));
  const maxTy = Math.min(map.height - 1, Math.floor(y + range + 1));
  for (let ty = minTy; ty <= maxTy; ty += 1) {
    const rowOffset = ty * map.width;
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      const tile = map.tiles[rowOffset + tx];
      if (tile === undefined) continue;
      const isWater =
        tile === TILE_WATER || isTileTideFloodedAt(map, tx, ty, tick);
      if (!isWater) continue;
      const closestX = Math.min(Math.max(x, tx), tx + 1);
      const closestY = Math.min(Math.max(y, ty), ty + 1);
      if (Math.hypot(x - closestX, y - closestY) <= range) return true;
    }
  }
  return false;
}

function buildLifeCellMapData(map: IslandMap, seed: number): LifeCellMapData {
  const size = LIFE_ECOLOGY_SIZE;
  const totalCells = size * size;
  const counts = new Uint16Array(totalCells);
  const biomeCounts = [
    new Uint16Array(totalCells),
    new Uint16Array(totalCells),
    new Uint16Array(totalCells),
    new Uint16Array(totalCells),
    new Uint16Array(totalCells),
    new Uint16Array(totalCells),
  ];
  for (let ty = 0; ty < map.height; ty += 1) {
    const cy = clamp(Math.floor((ty / map.height) * size), 0, size - 1);
    for (let tx = 0; tx < map.width; tx += 1) {
      const cx = clamp(Math.floor((tx / map.width) * size), 0, size - 1);
      const cell = cy * size + cx;
      counts[cell] = (counts[cell] ?? 0) + 1;
      const tile = tileAt(map, tx, ty);
      const bucket = biomeCounts[tile]!;
      bucket[cell] = (bucket[cell] ?? 0) + 1;
    }
  }
  const waterFrac = new Float32Array(totalCells);
  const rockFrac = new Float32Array(totalCells);
  const grassCap = new Float32Array(totalCells);
  for (let cell = 0; cell < totalCells; cell += 1) {
    const total = counts[cell] ?? 0;
    if (total <= 0) continue;
    const water = (biomeCounts[TILE_WATER]![cell] ?? 0) / total;
    waterFrac[cell] = water;
    const grass = (biomeCounts[TILE_GRASS]![cell] ?? 0) / total;
    const forest = (biomeCounts[TILE_FOREST]![cell] ?? 0) / total;
    const rock = (biomeCounts[TILE_ROCK]![cell] ?? 0) / total;
    const sand = (biomeCounts[TILE_SAND]![cell] ?? 0) / total;
    const path = (biomeCounts[TILE_PATH]![cell] ?? 0) / total;
    rockFrac[cell] = rock;
    if (water > 0) continue;
    const base = grass * 75 + forest * 65 + rock * 22 + sand * 12 + path * 18;
    const jitter = 0.85 + (hash32(seed, cell, 0xec01) / 4294967296) * 0.3;
    grassCap[cell] = Math.round(clamp(base * jitter, 0, 100) * 10) / 10;
  }

  const waterDist = new Uint8Array(totalCells);
  waterDist.fill(255);
  const queue: number[] = [];
  for (let cell = 0; cell < totalCells; cell += 1) {
    if ((waterFrac[cell] ?? 0) > 0) {
      waterDist[cell] = 0;
      queue.push(cell);
    }
  }
  const dirs4: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let head = 0; head < queue.length; head += 1) {
    const cell = queue[head]!;
    const cx = cell % size;
    const cy = Math.floor(cell / size);
    const baseDist = waterDist[cell] ?? 0;
    if (baseDist >= 250) continue;
    for (const [dx, dy] of dirs4) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const next = ny * size + nx;
      if ((waterDist[next] ?? 255) > baseDist + 1) {
        waterDist[next] = baseDist + 1;
        queue.push(next);
      }
    }
  }

  const dirs8: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];

  // Collect safe shore-access tiles whose center is guaranteed to be within
  // drinking range after arrival: target distance to static water is capped at
  // ISLAND_LIFE_WATER_TARGET_RANGE, leaving margin for the movement stopRange.
  const shorePoints: Array<{ x: number; y: number }> = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile === TILE_WATER) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionWalkable(map, x, y, PLAYER_RADIUS)) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      if (!isNearWaterLocal(map, x, y, ISLAND_LIFE_WATER_TARGET_RANGE)) continue;
      shorePoints.push({ x, y });
    }
  }
  // Assign every cell the nearest safe shore-access tile center (exact
  // Euclidean scan; build once per map and cached).
  const waterTargetX = new Float32Array(totalCells);
  const waterTargetY = new Float32Array(totalCells);
  const center = { x: map.width / 2, y: map.height / 2 };
  if (shorePoints.length === 0) {
    for (let cell = 0; cell < totalCells; cell += 1) {
      waterTargetX[cell] = center.x;
      waterTargetY[cell] = center.y;
    }
  } else {
    for (let cell = 0; cell < totalCells; cell += 1) {
      const cellCenterX = (cell % size + 0.5) * (map.width / size);
      const cellCenterY = (Math.floor(cell / size) + 0.5) * (map.height / size);
      let bestPoint = shorePoints[0]!;
      let bestDist = Infinity;
      for (let i = 0; i < shorePoints.length; i += 1) {
        const point = shorePoints[i]!;
        const dx = point.x - cellCenterX;
        const dy = point.y - cellCenterY;
        const dist = dx * dx + dy * dy;
        if (
          dist < bestDist ||
          (dist === bestDist &&
            (point.y < bestPoint.y || (point.y === bestPoint.y && point.x < bestPoint.x)))
        ) {
          bestDist = dist;
          bestPoint = point;
        }
      }
      waterTargetX[cell] = bestPoint.x;
      waterTargetY[cell] = bestPoint.y;
    }
  }

  const fishCap = new Float32Array(totalCells);
  for (let cell = 0; cell < totalCells; cell += 1) {
    if ((waterFrac[cell] ?? 0) <= 0) continue;
    const cx = cell % size;
    const cy = Math.floor(cell / size);
    let coastal = (waterFrac[cell] ?? 1) < 0.999;
    if (!coastal) {
      for (const [dx, dy] of dirs8) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        if ((waterFrac[ny * size + nx] ?? 0) <= 0) {
          coastal = true;
          break;
        }
      }
    }
    const base = coastal ? 78 : 48;
    fishCap[cell] = Math.round(base * (0.6 + 0.4 * (waterFrac[cell] ?? 0)));
  }

  return {
    width: size,
    height: size,
    waterFrac,
    rockFrac,
    grassCap,
    fishCap,
    waterDist,
    waterTargetX,
    waterTargetY,
  };
}

function getLifeCellMapData(map: IslandMap, seed: number): LifeCellMapData {
  const cached = cellMapDataCache.get(map);
  if (cached !== undefined) return cached;
  const built = buildLifeCellMapData(map, seed);
  cellMapDataCache.set(map, built);
  return built;
}

/**
 * Deterministic safe water-access target for a world position. The returned
 * point is a walkable non-floodable land tile center within
 * ISLAND_LIFE_WATER_TARGET_RANGE of static water, so reaching it (stopRange
 * <= ISLAND_LIFE_WATER_STOP_RANGE) guarantees the drinking check passes.
 */
export function lifeWaterAccessTarget(
  map: IslandMap,
  x: number,
  y: number,
  seed: number = ISLAND_LIFE_CONFIG.seed,
): Vec2 {
  const data = getLifeCellMapData(map, seed);
  const cell = lifeCellIndexForPosition(map, x, y);
  return {
    x: data.waterTargetX[cell] ?? x,
    y: data.waterTargetY[cell] ?? y,
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Deterministically initialize the 64x64 local ecology from map + weather/season. */
export function createInitialLifeEcology(
  map: IslandMap = SURVIVAL_MAP,
  seed: number = ISLAND_LIFE_CONFIG.seed,
): LifeEcologyComponent {
  const data = getLifeCellMapData(map, seed);
  const total = LIFE_ECOLOGY_SIZE * LIFE_ECOLOGY_SIZE;
  const grass = new Array<number>(total).fill(0);
  const moisture = new Array<number>(total).fill(0);
  const fish = new Array<number>(total).fill(0);
  for (let cell = 0; cell < total; cell += 1) {
    const waterFrac = data.waterFrac[cell] ?? 0;
    const dist = data.waterDist[cell] ?? 255;
    const h1 = hash32(seed, cell, 0xec11) / 4294967296;
    const h2 = hash32(seed, cell, 0xec12) / 4294967296;
    const h3 = hash32(seed, cell, 0xec13) / 4294967296;
    if (waterFrac > 0) {
      grass[cell] = 0;
      const cap = data.fishCap[cell] ?? 0;
      fish[cell] = round1(clamp(cap * (0.45 + h3 * 0.38), 0, 100));
      moisture[cell] = 100;
      continue;
    }
    fish[cell] = 0;
    let baseMoisture = 34 + h2 * 16;
    if (dist <= 1) baseMoisture += 28;
    else if (dist <= 2) baseMoisture += 18;
    else if (dist <= 4) baseMoisture += 10;
    else if (dist <= 8) baseMoisture += 4;
    baseMoisture += 8; // spring
    baseMoisture -= 2; // opening clear segment
    moisture[cell] = round1(clamp(baseMoisture, 0, 100));
    const cap = data.grassCap[cell] ?? 0;
    grass[cell] = round1(clamp(cap * (0.72 + h1 * 0.25) * 0.95, 0, 100));
  }
  return {
    width: LIFE_ECOLOGY_SIZE,
    height: LIFE_ECOLOGY_SIZE,
    grass,
    moisture,
    fish,
    stats: createEmptyCounters(),
  };
}

// ---------------------------------------------------------------------------
// Event payloads and transient runtime
// ---------------------------------------------------------------------------

export type LifeEventKind =
  | "birth"
  | "death"
  | "hunt"
  | "predation"
  | "build"
  | "craft"
  | "share"
  | "cook"
  | "shelter"
  | "settlement"
  | "stage"
  | "leisure"
  | "plant"
  | "harvest"
  | "task";

export interface LifeEventPayload {
  kind: LifeEventKind;
  entityId?: number;
  species?: string;
  name?: string;
  x?: number;
  y?: number;
  text?: string;
  cause?: string;
  by?: string | number;
  byName?: string;
  fromId?: string;
  fromName?: string;
  toId?: string;
  toName?: string;
  item?: string;
  phase?:
    | "founded"
    | "merged"
    | "advanced"
    | "regressed"
    | "dissolved"
    | "created"
    | "completed"
    | "expired";
  settlementId?: string;
  taskId?: string;
  taskKind?: LifeTaskKind;
  title?: string;
  progress?: number;
  target?: number;
  /** For a merge event: the settlement id absorbed into settlementId. */
  absorbedId?: string;
  fromStage?: LifeStage;
  toStage?: LifeStage;
  members?: number;
  stage?: LifeStage;
  buildingKind?: "campfire" | "shelter" | "storehouse" | "workshop";
  count?: number;
}

export interface LifeSpeechPayload {
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  text: string;
  x: number;
  y: number;
  tick: number;
}

function emitLifeEvent(ctx: GameContext, payload: LifeEventPayload): void {
  const clean: Record<string, unknown> = { kind: payload.kind };
  for (const key of Object.keys(payload) as Array<keyof LifeEventPayload>) {
    const value = payload[key];
    if (value !== undefined) clean[key] = value;
  }
  ctx.emitAll("life-event", clean);
}

interface ResourceNodeInfo {
  eid: EntityId;
  kind: ResourceKind;
  yieldItem: string;
  recoverable: boolean;
  x: number;
  y: number;
}

export interface LifeMoveNavState {
  goalX: number | null;
  goalY: number | null;
  path: Vec2[] | null;
  pathIndex: number;
  nextPathTick: number;
  bestDist: number;
  noProgressTicks: number;
}

export function createLifeMoveNavState(): LifeMoveNavState {
  return {
    goalX: null,
    goalY: null,
    path: null,
    pathIndex: 0,
    nextPathTick: 0,
    bestDist: Infinity,
    noProgressTicks: 0,
  };
}

/**
 * Track meaningful net progress toward a movement target. Jitter/oscillation
 * that never reduces the best distance by a small margin accumulates
 * noProgressTicks even while the entity keeps moving; returns true once stuck.
 */
export function advanceLifeMoveProgress(
  nav: LifeMoveNavState,
  destX: number,
  destY: number,
  dist: number,
): boolean {
  const changed =
    nav.goalX === null ||
    nav.goalY === null ||
    Math.hypot(destX - nav.goalX, destY - nav.goalY) > 0.75;
  syncLifeMoveGoal(nav, destX, destY, dist);
  if (changed) return false;
  return applyLifeMoveProgress(nav, dist);
}

export function resetLifeMoveProgress(nav: LifeMoveNavState): void {
  nav.goalX = null;
  nav.goalY = null;
  nav.path = null;
  nav.pathIndex = 0;
  nav.nextPathTick = 0;
  nav.bestDist = Infinity;
  nav.noProgressTicks = 0;
}

export interface LifeNpcRuntime {
  eid: EntityId;
  id: string;
  name: string;
  index: number;
  traits: LifeTraits;
  plan: string[] | null;
  planIndex: number;
  activeActionId: string | null;
  currentGoal: string;
  nextThinkTick: number;
  targetEid: EntityId | null;
  targetX: number | null;
  targetY: number | null;
  siteKey: string | null;
  progress: number;
  actionStep: number;
  stuckTicks: number;
  nav: LifeMoveNavState;
  huntAttackReadyTick: number;
  lastTalkTick: number;
  nextLeisureTick: number;
  idleNextWanderTick: number;
  idleTargetX: number | null;
  idleTargetY: number | null;
  actionPenalties: Map<string, number>;
  dead: boolean;
}

interface LifeAnimalRuntime {
  eid: EntityId;
  species: LifeSpecies;
  herdId: string;
  homeX: number;
  homeY: number;
  targetEid: EntityId | null;
  attackReadyTick: number;
  nextReproTick: number;
  wanderX: number;
  wanderY: number;
  nextWanderTick: number;
  behavior: string;
  nav: LifeMoveNavState;
}

interface LifeHerdRuntime {
  id: string;
  species: LifeSpecies;
  /** Fixed territory anchor (initial group centroid; current centroid on restore). */
  homeX: number;
  homeY: number;
  /** Shared roam / forage target all members orient around. */
  roamX: number;
  roamY: number;
  nextRoamTick: number;
  lastRoamTick: number;
  members: Set<EntityId>;
  /** Prey alert position for rabbits/boars; pack quarry for wolves. */
  alertX: number;
  alertY: number;
  alertUntilTick: number;
  targetEid: EntityId | null;
  targetUntilTick: number;
  /** Pack-level digestion/cooldown after a successful kill. */
  huntReadyTick: number;
}

export interface LifeStatsCounters {
  eats: number;
  drinks: number;
  cooks: number;
  fish: number;
  hunts: number;
  crafts: number;
  builds: number;
  shelters: number;
  gathers: number;
  warms: number;
  rests: number;
  heals: number;
  refuels: number;
  talks: number;
  speeches: number;
  shares: number;
  leisures: number;
  deposits: number;
  withdrawals: number;
  storageEats: number;
  depositedUnits: number;
  withdrawnUnits: number;
  cropsPlanted: number;
  cropsHarvested: number;
  storehousesBuilt: number;
  workshopsBuilt: number;
  settlementFounded: number;
  settlementMerged: number;
  settlementDissolved: number;
  stageAdvanced: number;
  stageRegressed: number;
  npcDeaths: number;
  npcDeathsByCause: Record<string, number>;
  animalBirths: Record<LifeSpecies, number>;
  animalDeaths: Record<LifeSpecies, number>;
  animalPredation: number;
  animalHunts: number;
  animalGrazes: number;
  animalDrinks: number;
  nodesRecovered: Record<string, number>;
  ecologySteps: number;
  actionFailures: Record<string, number>;
  tasksCreated: number;
  tasksCompleted: number;
  tasksExpired: number;
  tasksCompletedByKind: Record<LifeTaskKind, number>;
}

function createEmptyCounters(): LifeStatsCounters {
  return {
    eats: 0,
    drinks: 0,
    cooks: 0,
    fish: 0,
    hunts: 0,
    crafts: 0,
    builds: 0,
    shelters: 0,
    gathers: 0,
    warms: 0,
    rests: 0,
    heals: 0,
    refuels: 0,
    talks: 0,
    speeches: 0,
    shares: 0,
    leisures: 0,
    deposits: 0,
    withdrawals: 0,
    storageEats: 0,
    depositedUnits: 0,
    withdrawnUnits: 0,
    cropsPlanted: 0,
    cropsHarvested: 0,
    storehousesBuilt: 0,
    workshopsBuilt: 0,
    settlementFounded: 0,
    settlementMerged: 0,
    settlementDissolved: 0,
    stageAdvanced: 0,
    stageRegressed: 0,
    npcDeaths: 0,
    npcDeathsByCause: {},
    animalBirths: { rabbit: 0, boar: 0, wolf: 0 },
    animalDeaths: { rabbit: 0, boar: 0, wolf: 0 },
    animalPredation: 0,
    animalHunts: 0,
    animalGrazes: 0,
    animalDrinks: 0,
    nodesRecovered: {},
    ecologySteps: 0,
    actionFailures: {},
    tasksCreated: 0,
    tasksCompleted: 0,
    tasksExpired: 0,
    tasksCompletedByKind: {
      build_storehouse: 0,
      build_workshop: 0,
      stockpile_food: 0,
      harvest_crops: 0,
      craft_tool: 0,
    },
  };
}

function cloneCounters(counters: LifeStatsCounters): LifeStatsCounters {
  return {
    ...counters,
    npcDeathsByCause: { ...counters.npcDeathsByCause },
    animalBirths: { ...counters.animalBirths },
    animalDeaths: { ...counters.animalDeaths },
    nodesRecovered: { ...counters.nodesRecovered },
    actionFailures: { ...counters.actionFailures },
    tasksCompletedByKind: { ...counters.tasksCompletedByKind },
  };
}

interface LifeRuntime {
  worldEid: EntityId;
  map: IslandMap;
  seed: number;
  cellData: LifeCellMapData;
  npcs: LifeNpcRuntime[];
  npcByEid: Map<EntityId, LifeNpcRuntime>;
  animals: Map<EntityId, LifeAnimalRuntime>;
  herds: Map<string, LifeHerdRuntime>;
  nodes: ResourceNodeInfo[];
  nodeReservations: Map<EntityId, EntityId>;
  preyReservations: Map<EntityId, EntityId>;
  talkReservations: Map<EntityId, EntityId>;
  siteReservations: Map<string, EntityId>;
  facilityReservations: Map<string, EntityId>;
  pairTalkCooldown: Map<string, number>;
  taskCooldowns: Map<string, number>;
  settlementRegressTicks: Map<string, number>;
  settlementMetrics: Map<string, LifeSettlementMetrics>;
  settlementStructureEids: Map<string, Set<EntityId>>;
  stats: LifeStatsCounters;
}

const runtimeByWorld = new WeakMap<World, LifeRuntime>();

function resourceYieldForKind(kind: ResourceKind): string {
  if (kind === "tree" || kind === "driftwood") return "wood";
  if (kind === "stone") return "stone";
  if (kind === "berry_bush") return "berry";
  if (kind === "herb") return "herb";
  return "iron_ore";
}

function isRecoverableResource(kind: ResourceKind): boolean {
  return kind === "tree" || kind === "berry_bush" || kind === "herb";
}

function createRuntimeForWorld(world: World): LifeRuntime {
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) {
    throw new Error("Island life runtime requires a world entity");
  }
  const map = SURVIVAL_MAP;
  const seed = ISLAND_LIFE_CONFIG.seed;
  const cellData = getLifeCellMapData(map, seed);
  const npcs: LifeNpcRuntime[] = [];
  const npcByEid = new Map<EntityId, LifeNpcRuntime>();
  const npcEids = world
    .query(LifeAgent)
    .slice()
    .sort((a, b) => {
      const ai = world.getComponent(a, LifeAgent)?.id ?? "";
      const bi = world.getComponent(b, LifeAgent)?.id ?? "";
      return ai < bi ? -1 : ai > bi ? 1 : a - b;
    });
  for (const eid of npcEids) {
    const comp = world.getComponent(eid, LifeAgent);
    if (!comp) continue;
    const index = Math.max(0, Number.parseInt(comp.id.replace(/\D+/g, ""), 10) - 1 || 0);
    const traits = lifeTraitsFor(seed, index, comp.id);
    const runtime: LifeNpcRuntime = {
      eid,
      id: comp.id,
      name: comp.name,
      index,
      traits,
      plan: null,
      planIndex: 0,
      activeActionId: null,
      currentGoal: "idle",
      nextThinkTick: world.tick + (hash32(eid, seed, 0x91) % 30),
      targetEid: null,
      targetX: null,
      targetY: null,
      siteKey: null,
      progress: 0,
      actionStep: 0,
      stuckTicks: 0,
      nav: createLifeMoveNavState(),
      huntAttackReadyTick: 0,
      lastTalkTick: -10000,
      nextLeisureTick: 0,
      idleNextWanderTick: world.tick + (hash32(eid, seed, 0x92) % 180),
      idleTargetX: null,
      idleTargetY: null,
      actionPenalties: new Map(),
      dead: false,
    };
    npcs.push(runtime);
    npcByEid.set(eid, runtime);
  }

  const animals = new Map<EntityId, LifeAnimalRuntime>();
  const herds = new Map<string, LifeHerdRuntime>();
  const animalEids = world
    .query(LifeCreature)
    .slice()
    .sort((a, b) => a - b);
  for (const eid of animalEids) {
    const creature = world.getComponent(eid, LifeCreature);
    const transform = world.getTransform(eid);
    if (!creature || !transform || transform.space !== DEFAULT_SPACE) continue;
    const herdId =
      typeof creature.herdId === "string" && creature.herdId.length > 0
        ? creature.herdId
        : `${creature.species}-solo-${eid}`;
    animals.set(eid, {
      eid,
      species: creature.species,
      herdId,
      homeX: transform.x,
      homeY: transform.y,
      targetEid: null,
      attackReadyTick: 0,
      nextReproTick: world.tick + 20 + (hash32(eid, seed, 0x93) % 160),
      wanderX: 0,
      wanderY: 0,
      nextWanderTick: world.tick + (hash32(eid, seed, 0x94) % 80),
      behavior: "idle",
      nav: createLifeMoveNavState(),
    });
    let herd = herds.get(herdId);
    if (!herd) {
      herd = {
        id: herdId,
        species: creature.species,
        homeX: transform.x,
        homeY: transform.y,
        roamX: transform.x,
        roamY: transform.y,
        nextRoamTick: world.tick + 40 + (hash32(hashString(herdId), seed, 0x4f11) % 70),
        lastRoamTick: world.tick,
        members: new Set<EntityId>(),
        alertX: 0,
        alertY: 0,
        alertUntilTick: 0,
        targetEid: null,
        targetUntilTick: 0,
        huntReadyTick: 0,
      };
      herds.set(herdId, herd);
    }
    herd.members.add(eid);
  }
  for (const herd of herds.values()) {
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (const memberEid of herd.members) {
      const memberTransform = world.getTransform(memberEid);
      if (!memberTransform || memberTransform.space !== DEFAULT_SPACE) continue;
      sx += memberTransform.x;
      sy += memberTransform.y;
      count += 1;
    }
    if (count > 0) {
      herd.homeX = round2(sx / count);
      herd.homeY = round2(sy / count);
      herd.roamX = herd.homeX;
      herd.roamY = herd.homeY;
    }
    for (const memberEid of herd.members) {
      const animal = animals.get(memberEid);
      if (animal) {
        animal.homeX = herd.homeX;
        animal.homeY = herd.homeY;
      }
    }
  }
  for (const animal of animals.values()) {
    const herd = herds.get(animal.herdId);
    if (herd) {
      animal.homeX = herd.homeX;
      animal.homeY = herd.homeY;
    }
  }

  const nodes: ResourceNodeInfo[] = [];
  const nodeEids = world
    .query(ResourceNode)
    .slice()
    .sort((a, b) => a - b);
  for (const eid of nodeEids) {
    const kind = world.getKind(eid);
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    if (
      kind !== "tree" &&
      kind !== "stone" &&
      kind !== "driftwood" &&
      kind !== "berry_bush" &&
      kind !== "iron_rock" &&
      kind !== "herb"
    ) {
      continue;
    }
    nodes.push({
      eid,
      kind,
      yieldItem: resourceYieldForKind(kind),
      recoverable: isRecoverableResource(kind),
      x: transform.x,
      y: transform.y,
    });
  }

  const persistedEcology = world.getComponent(worldEid, LifeEcology);
  let settlementMetrics = new Map<string, LifeSettlementMetrics>();
  let settlementStructureEids = new Map<string, Set<EntityId>>();
  const persistedSettlements = world.getComponent(worldEid, LifeSettlements);
  if (persistedSettlements) {
    // Recompute real member needs/tools/food plus owned facility/crop/storage
    // metrics and rebuild structure ownership from restored world entities
    // rather than trusting stale aggregates or radius fallbacks.
    const reconciled = reconcileLifeSettlementsFromWorld(
      world,
      persistedSettlements.settlements,
    );
    settlementMetrics = reconciled.metrics;
    settlementStructureEids = reconciled.structureEids;
  }
  const runtime: LifeRuntime = {
    worldEid,
    map,
    seed,
    cellData,
    npcs,
    npcByEid,
    animals,
    herds,
    nodes,
    nodeReservations: new Map(),
    preyReservations: new Map(),
    talkReservations: new Map(),
    siteReservations: new Map(),
    facilityReservations: new Map(),
    pairTalkCooldown: new Map(),
    taskCooldowns: new Map(),
    // Stage/stableTicks persist; the transient regression hysteresis window
    // intentionally resets on restore (documented behavior).
    settlementRegressTicks: new Map(),
    settlementMetrics,
    settlementStructureEids,
    stats:
      persistedEcology?.stats !== undefined
        ? cloneCounters(persistedEcology.stats)
        : createEmptyCounters(),
  };
  runtimeByWorld.set(world, runtime);
  return runtime;
}

function getLifeRuntime(world: World): LifeRuntime {
  const existing = runtimeByWorld.get(world);
  if (existing !== undefined) return existing;
  return createRuntimeForWorld(world);
}

/** Write cumulative runtime counters into the persisted ecology component. */
function persistLifeStats(world: World, runtime: LifeRuntime): void {
  const ecology = world.getComponent(runtime.worldEid, LifeEcology);
  if (!ecology) return;
  world.setComponent(runtime.worldEid, LifeEcology, {
    ...ecology,
    stats: cloneCounters(runtime.stats),
  });
}

function releaseReservations(runtime: LifeRuntime, holderEid: EntityId): void {
  for (const map of [
    runtime.nodeReservations,
    runtime.preyReservations,
    runtime.talkReservations,
  ] as Array<Map<EntityId, EntityId>>) {
    for (const [key, value] of map) {
      if (value === holderEid) map.delete(key);
    }
  }
  for (const [key, value] of runtime.siteReservations) {
    if (value === holderEid) runtime.siteReservations.delete(key);
  }
  for (const [key, value] of runtime.facilityReservations) {
    if (value === holderEid) runtime.facilityReservations.delete(key);
  }
}

function getLifeEcology(world: World, runtime: LifeRuntime): LifeEcologyComponent | undefined {
  return world.getComponent(runtime.worldEid, LifeEcology);
}

function consumeGrassAt(
  world: World,
  runtime: LifeRuntime,
  x: number,
  y: number,
  amount: number,
): number {
  const ecology = getLifeEcology(world, runtime);
  if (!ecology) return 0;
  const cell = lifeCellIndexForPosition(runtime.map, x, y);
  const current = ecology.grass[cell] ?? 0;
  if (current <= 0 || !(amount > 0)) return 0;
  const take = Math.min(current, amount);
  ecology.grass[cell] = round2(current - take);
  world.setComponent(runtime.worldEid, LifeEcology, { ...ecology });
  return take;
}

function findFishCellNear(
  world: World,
  runtime: LifeRuntime,
  x: number,
  y: number,
  radiusCells: number,
  minStock: number,
): number | null {
  const ecology = getLifeEcology(world, runtime);
  if (!ecology) return null;
  const map = runtime.map;
  const { cx, cy } = lifeCellCoordForPosition(map, x, y);
  let bestCell = -1;
  let bestDist = Infinity;
  for (let dy = -radiusCells; dy <= radiusCells; dy += 1) {
    for (let dx = -radiusCells; dx <= radiusCells; dx += 1) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= LIFE_ECOLOGY_SIZE || ny >= LIFE_ECOLOGY_SIZE) continue;
      const cell = cellIndexForCell(nx, ny);
      if ((runtime.cellData.waterFrac[cell] ?? 0) <= 0) continue;
      const stock = ecology.fish[cell] ?? 0;
      if (stock < minStock) continue;
      const center = lifeCellCenterPosition(map, cell);
      const dist = (center.x - x) * (center.x - x) + (center.y - y) * (center.y - y);
      if (dist < bestDist || (dist === bestDist && (bestCell < 0 || cell < bestCell))) {
        bestDist = dist;
        bestCell = cell;
      }
    }
  }
  return bestCell >= 0 ? bestCell : null;
}

// ---------------------------------------------------------------------------
// Scenario world creation
// ---------------------------------------------------------------------------

function createInitialLifeCreature(
  species: LifeSpecies,
  eid: EntityId,
  seed: number,
  herdId: string = `${species}-solo-${eid}`,
): LifeCreatureComponent {
  const roll = (salt: number): number =>
    hash32(seed, eid, ANIMAL_SEED_SALT + salt) / 4294967296;
  const energy = species === "wolf" ? 65 + roll(1) * 25 : 52 + roll(1) * 33;
  const water = 58 + roll(2) * 32;
  const sex = (hash32(seed, eid, ANIMAL_SEED_SALT + 3) & 1) === 0 ? "m" : "f";
  const ageBase = species === "rabbit" ? 420 : species === "boar" ? 620 : 980;
  const ageTicks = Math.floor(ageBase + roll(4) * 700);
  const cooldownBase = species === "rabbit" ? 100 : species === "boar" ? 220 : 520;
  const cooldownRange = species === "rabbit" ? 260 : species === "boar" ? 360 : 600;
  return {
    species,
    energy: round1(clamp(energy, 0, 100)),
    water: round1(clamp(water, 0, 100)),
    sex,
    ageTicks,
    cooldownUntilTick: Math.floor(cooldownBase + roll(5) * cooldownRange),
    herdId,
  };
}

/** Create the living-island scenario world state on top of base survival. */
export function spawnIslandLifeWorld(world: World): void {
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) {
    throw new Error("spawnIslandLifeWorld: world entity is missing");
  }
  const map = SURVIVAL_MAP;
  const config: IslandLifeConfig = ISLAND_LIFE_CONFIG;
  const seed = config.seed;

  world.setComponent(worldEid, LifeEcology, createInitialLifeEcology(map, seed));
  world.setComponent(worldEid, LifeSettlements, { settlements: [], nextId: 1 });
  world.setComponent(worldEid, LifeTasks, createEmptyLifeTasks());

  // Attach LifeCreature to the existing initial rabbits/boars (main island and
  // islet; main-island creatures are simulated by the life animal system).
  for (const kind of ["rabbit", "boar"] as const) {
    for (const eid of world.findByKind(kind).slice().sort((a, b) => a - b)) {
      if (world.hasComponent(eid, LifeCreature)) continue;
      const transform = world.getTransform(eid);
      const herdId =
        transform?.space === ISLET_SPACE ? `islet-${kind}` : `${kind}-pending-${eid}`;
      world.setComponent(eid, LifeCreature, createInitialLifeCreature(kind, eid, seed, herdId));
    }
  }

  const occupiedTiles = new Set<string>();
  const existingCenters: Vec2[] = [];
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const kind = world.getKind(eid);
    // Main-island rabbits/boars are repositioned into planned herds below.
    if (kind === "rabbit" || kind === "boar") continue;
    occupiedTiles.add(`${Math.floor(transform.x)},${Math.floor(transform.y)}`);
  }
  const playerSpawn = playerSpawnPosition(map, 0);

  const assignHerdGroup = (
    eids: readonly EntityId[],
    plans: readonly AnimalHerdPlan[],
  ): void => {
    let cursor = 0;
    for (const plan of plans) {
      for (const member of plan.members) {
        const eid = eids[cursor];
        if (eid === undefined) {
          throw new Error("spawnIslandLifeWorld: herd plan exceeds available animals");
        }
        cursor += 1;
        const comp = world.getComponent(eid, LifeCreature);
        if (!comp) continue;
        world.updateTransform(eid, { x: member.x, y: member.y });
        world.setComponent(eid, LifeCreature, {
          ...comp,
          sex: member.sex,
          herdId: plan.id,
        });
        occupiedTiles.add(`${Math.floor(member.x)},${Math.floor(member.y)}`);
      }
    }
    if (cursor !== eids.length) {
      throw new Error("spawnIslandLifeWorld: herd plan does not cover all animals");
    }
  };

  // Main-island rabbits and boars spawn in compact warrens/sounders spread
  // around the island instead of uniformly random points.
  const mainRabbits = world
    .findByKind("rabbit")
    .filter((eid) => world.getTransform(eid)?.space === DEFAULT_SPACE)
    .slice()
    .sort((a, b) => a - b);
  const rabbitPlans = planAnimalHerds(map, "rabbit", mainRabbits.length, {
    seed,
    excludeTiles: occupiedTiles,
    minCenterDistanceFrom: playerSpawn,
    minCenterDistance: 8,
    salt: 1,
  });
  assignHerdGroup(mainRabbits, rabbitPlans);
  for (const plan of rabbitPlans) existingCenters.push({ x: plan.x, y: plan.y });

  const mainBoars = world
    .findByKind("boar")
    .filter((eid) => world.getTransform(eid)?.space === DEFAULT_SPACE)
    .slice()
    .sort((a, b) => a - b);
  const boarPlans = planAnimalHerds(map, "boar", mainBoars.length, {
    seed,
    excludeTiles: occupiedTiles,
    minCenterDistanceFrom: playerSpawn,
    minCenterDistance: 8,
    avoidCenters: rabbitPlans.map((plan) => ({ x: plan.x, y: plan.y })),
    avoidDistance: 5,
    salt: 2,
  });
  assignHerdGroup(mainBoars, boarPlans);
  for (const plan of boarPlans) existingCenters.push({ x: plan.x, y: plan.y });

  const plan = islandLifePlanForMap(seed, map);
  const wolfExclude = new Set(occupiedTiles);
  if (plan !== null) {
    for (const key of islandLifeExclusionTiles(plan)) wolfExclude.add(key);
  }
  const wolfMinDistance = Math.max(8, Math.min(map.width, map.height) * 0.12);
  const wolfPlans = planAnimalHerds(map, "wolf", ISLAND_LIFE_WOLF_COUNT, {
    seed,
    excludeTiles: wolfExclude,
    minCenterDistanceFrom: playerSpawn,
    minCenterDistance: wolfMinDistance,
    avoidCenters: existingCenters,
    avoidDistance: 8,
    nearAnchors: existingCenters,
    nearMaxDistance: 20,
    salt: 3,
  });
  for (const herdPlan of wolfPlans) {
    for (const member of herdPlan.members) {
      const wolfEid = world.createEntity("wolf", {
        transform: { x: member.x, y: member.y, space: DEFAULT_SPACE },
        components: [
          [Health, { current: ENEMY_DEFS.wolf.health, max: ENEMY_DEFS.wolf.health }],
        ],
      });
      const creature = createInitialLifeCreature("wolf", wolfEid, seed, herdPlan.id);
      world.setComponent(wolfEid, LifeCreature, { ...creature, sex: member.sex });
      occupiedTiles.add(`${Math.floor(member.x)},${Math.floor(member.y)}`);
    }
  }

  // Spawn the islander population on distinct safe interior land tiles.
  const spawns = planIslandLifeNpcSpawns(map, config.npcCount, {
    seed,
    excludeTiles: occupiedTiles,
  });
  for (const spawn of spawns) {
    const roll = (salt: number): number =>
      hash32(seed, spawn.index, TRAIT_SALT + salt) / 4294967296;
    const hunger = Math.round(65 + roll(10) * 20);
    const thirst = Math.round(65 + roll(11) * 20);
    const energy = Math.round(70 + roll(12) * 25);
    const warmth = Math.round(75 + roll(13) * 20);
    const social = Math.round(55 + roll(14) * 35);
    world.createEntity("villager", {
      transform: { x: spawn.x, y: spawn.y, space: DEFAULT_SPACE },
      components: [
        [
          Villager,
          {
            id: spawn.id,
            name: spawn.name,
            role: spawn.role,
          },
        ],
        [Inventory, createEmptyInventory()],
        [
          LifeAgent,
          {
            id: spawn.id,
            name: spawn.name,
            hunger,
            thirst,
            energy,
            warmth,
            social,
            health: 100,
            goal: "idle",
            action: "idle",
            settlementId: null,
            stage: "survival",
          },
        ],
        [LifeBonds, { bonds: [] }],
      ],
    });
  }
  runtimeByWorld.delete(world);
}

// ---------------------------------------------------------------------------
// Snapshot state and offline
// ---------------------------------------------------------------------------

export interface IslandLifeSnapshotState {
  scenario: typeof ISLAND_LIFE_SCENARIO;
  layoutVersion: number;
  seed: number;
  mapSize: number;
  npcCount: number;
  worldScale: number;
  isletSeed: number;
  isletWidth: number;
  isletHeight: number;
}

export function saveIslandLifeState(): IslandLifeSnapshotState {
  const config: IslandLifeConfig = ISLAND_LIFE_CONFIG;
  return {
    scenario: ISLAND_LIFE_SCENARIO,
    layoutVersion: ISLAND_LIFE_LAYOUT_VERSION,
    seed: config.seed,
    mapSize: config.mapSize,
    npcCount: config.npcCount,
    worldScale: WORLD_SCALE,
    isletSeed: ISLET_SEED,
    isletWidth: ISLET_WIDTH,
    isletHeight: ISLET_HEIGHT,
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateLifeSettlementEntry(settlement: unknown): asserts settlement is LifeSettlement {
  if (!isPlainObject(settlement)) {
    throw new Error("Island life snapshot has an invalid LifeSettlements entry");
  }
  const id = settlement.id;
  if (typeof id !== "string" || !/^settlement-[1-9]\d*$/.test(id)) {
    throw new Error("Island life snapshot has an invalid settlement id");
  }
  if (typeof settlement.x !== "number" || !Number.isFinite(settlement.x)) {
    throw new Error(`Island life snapshot settlement ${id} has an invalid x`);
  }
  if (typeof settlement.y !== "number" || !Number.isFinite(settlement.y)) {
    throw new Error(`Island life snapshot settlement ${id} has an invalid y`);
  }
  if (!LIFE_STAGE_ORDER.includes(settlement.stage as LifeStage)) {
    throw new Error(`Island life snapshot settlement ${id} has an invalid stage`);
  }
  for (const key of [
    "members",
    "campfires",
    "litCampfires",
    "shelters",
    "shelterCapacity",
    "storehouses",
    "storageCapacity",
    "storageFood",
    "storageWood",
    "storageStone",
    "workshops",
    "crops",
    "tools",
    "foodUnits",
    "stableTicks",
    "foundedTick",
    "stageSinceTick",
  ] as const) {
    if (!isNonNegativeSafeInteger(settlement[key])) {
      throw new Error(`Island life snapshot settlement ${id} has an invalid ${key}`);
    }
  }
  if ((settlement.litCampfires as number) > (settlement.campfires as number)) {
    throw new Error(`Island life snapshot settlement ${id} has litCampfires > campfires`);
  }
  const storehouses = settlement.storehouses as number;
  const storageCapacity = settlement.storageCapacity as number;
  const storageTotal =
    (settlement.storageFood as number) +
    (settlement.storageWood as number) +
    (settlement.storageStone as number);
  if (storehouses === 0) {
    if (storageCapacity !== 0 || storageTotal !== 0) {
      throw new Error(
        `Island life snapshot settlement ${id} has storage without storehouses`,
      );
    }
  } else if (storageCapacity <= 0) {
    throw new Error(
      `Island life snapshot settlement ${id} has storehouses with zero capacity`,
    );
  }
  if (storageTotal > storageCapacity) {
    throw new Error(
      `Island life snapshot settlement ${id} stored units exceed storageCapacity`,
    );
  }
}

function validateLifeStorageEntry(eid: EntityId, storage: unknown): asserts storage is LifeStorageComponent {
  if (!isPlainObject(storage)) {
    throw new Error(`Island life snapshot LifeStorage ${eid} is not a plain object`);
  }
  if (!isNonNegativeSafeInteger(storage.capacity) || storage.capacity <= 0) {
    throw new Error(`Island life snapshot LifeStorage ${eid} has an invalid capacity`);
  }
  if (!isPlainObject(storage.stock)) {
    throw new Error(`Island life snapshot LifeStorage ${eid} has an invalid stock`);
  }
  const stock = storage.stock;
  let total = 0;
  for (const key of Object.keys(stock)) {
    if (!isLifeStorageItemId(key)) {
      throw new Error(`Island life snapshot LifeStorage ${eid} has unknown stock item ${key}`);
    }
  }
  for (const itemId of LIFE_STORAGE_ITEM_IDS) {
    const value = stock[itemId];
    if (!isNonNegativeSafeInteger(value)) {
      throw new Error(
        `Island life snapshot LifeStorage ${eid} has an invalid ${itemId} count`,
      );
    }
    total += value;
  }
  if (total > storage.capacity) {
    throw new Error(
      `Island life snapshot LifeStorage ${eid} stock total ${total} exceeds capacity ${storage.capacity}`,
    );
  }
}

function validateRestoredLifeStorage(world: World): void {
  for (const eid of world.query(LifeStorage)) {
    if (!world.hasEntity(eid)) continue;
    if (world.getKind(eid) !== "storehouse") {
      throw new Error(
        `Island life snapshot LifeStorage ${eid} must belong to a storehouse`,
      );
    }
    validateLifeStorageEntry(eid, world.getComponent(eid, LifeStorage));
  }
  for (const eid of world.findByKind("storehouse")) {
    if (!world.hasEntity(eid)) continue;
    if (!world.hasComponent(eid, LifeStorage)) {
      throw new Error(`Island life snapshot storehouse ${eid} is missing LifeStorage`);
    }
    validateLifeStorageEntry(eid, world.getComponent(eid, LifeStorage));
  }
}

function validateRestoredLifeCreatures(world: World): void {
  for (const kind of ["rabbit", "boar", "wolf"] as const) {
    for (const eid of world.findByKind(kind)) {
      if (!world.hasEntity(eid)) continue;
      if (!world.hasComponent(eid, LifeCreature)) {
        throw new Error(`Island life snapshot ${kind} ${eid} is missing LifeCreature`);
      }
    }
  }
  for (const eid of world.query(LifeCreature)) {
    if (!world.hasEntity(eid)) continue;
    const creature: unknown = world.getComponent(eid, LifeCreature);
    if (!isPlainObject(creature)) {
      throw new Error(`Island life snapshot LifeCreature ${eid} is not a plain object`);
    }
    if (
      creature.species !== "rabbit" &&
      creature.species !== "boar" &&
      creature.species !== "wolf"
    ) {
      throw new Error(`Island life snapshot LifeCreature ${eid} has an invalid species`);
    }
    for (const key of ["energy", "water"] as const) {
      const value = creature[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
        throw new Error(`Island life snapshot LifeCreature ${eid} has an invalid ${key}`);
      }
    }
    if (creature.sex !== "m" && creature.sex !== "f") {
      throw new Error(`Island life snapshot LifeCreature ${eid} has an invalid sex`);
    }
    for (const key of ["ageTicks", "cooldownUntilTick"] as const) {
      if (!isNonNegativeSafeInteger(creature[key])) {
        throw new Error(`Island life snapshot LifeCreature ${eid} has an invalid ${key}`);
      }
    }
    if (typeof creature.herdId !== "string" || creature.herdId.length === 0) {
      throw new Error(`Island life snapshot LifeCreature ${eid} has an invalid herdId`);
    }
  }
}

function validateRestoredLifeAgents(
  world: World,
  settlementById: ReadonlyMap<string, LifeSettlement>,
): void {
  for (const eid of world.query(LifeAgent)) {
    if (!world.hasEntity(eid)) continue;
    const agent: unknown = world.getComponent(eid, LifeAgent);
    if (!isPlainObject(agent)) {
      throw new Error(`Island life snapshot LifeAgent ${eid} is not a plain object`);
    }
    if (agent.settlementId !== null && typeof agent.settlementId !== "string") {
      throw new Error(
        `Island life snapshot LifeAgent ${eid} has an invalid settlementId`,
      );
    }
    if (!LIFE_STAGE_ORDER.includes(agent.stage as LifeStage)) {
      throw new Error(`Island life snapshot LifeAgent ${eid} has an invalid stage`);
    }
    if (typeof agent.settlementId === "string") {
      const settlement = settlementById.get(agent.settlementId);
      if (!settlement) {
        throw new Error(
          `Island life snapshot LifeAgent ${eid} references unknown settlement ${agent.settlementId}`,
        );
      }
      if (agent.stage !== settlement.stage) {
        throw new Error(
          `Island life snapshot LifeAgent ${eid} stage does not match settlement ${settlement.id}`,
        );
      }
    } else if (agent.stage !== "survival") {
      throw new Error(
        `Island life snapshot unaffiliated LifeAgent ${eid} must have stage survival`,
      );
    }
  }
}

function validateLifeTaskEntry(
  task: unknown,
  settlementIds: ReadonlyMap<string, LifeSettlement>,
  seenTaskIds: Set<string>,
): asserts task is LifeTask {
  if (!isPlainObject(task)) {
    throw new Error("Island life snapshot has an invalid LifeTasks entry");
  }
  const id = task.id;
  if (typeof id !== "string" || !/^task-[1-9]\d*$/.test(id)) {
    throw new Error("Island life snapshot has an invalid task id");
  }
  if (seenTaskIds.has(id)) {
    throw new Error(`Island life snapshot has duplicate task id ${id}`);
  }
  seenTaskIds.add(id);
  if (typeof task.settlementId !== "string" || !settlementIds.has(task.settlementId)) {
    throw new Error(`Island life snapshot task ${id} references an unknown settlement`);
  }
  if (!(LIFE_TASK_KINDS as readonly string[]).includes(task.kind as string)) {
    throw new Error(`Island life snapshot task ${id} has an invalid kind`);
  }
  if (!isNonNegativeSafeInteger(task.progress) || !isNonNegativeSafeInteger(task.target)) {
    throw new Error(`Island life snapshot task ${id} has an invalid progress/target`);
  }
  if (task.target < 1 || task.progress >= task.target) {
    throw new Error(`Island life snapshot task ${id} has out-of-range progress/target`);
  }
  if (task.assigneeId !== null && (typeof task.assigneeId !== "string" || task.assigneeId.length === 0)) {
    throw new Error(`Island life snapshot task ${id} has an invalid assigneeId`);
  }
  for (const key of ["createdTick", "updatedTick", "expiresTick"] as const) {
    if (!isNonNegativeSafeInteger(task[key])) {
      throw new Error(`Island life snapshot task ${id} has an invalid ${key}`);
    }
  }
  const createdTick = task.createdTick as number;
  const updatedTick = task.updatedTick as number;
  const expiresTick = task.expiresTick as number;
  if (expiresTick <= createdTick || updatedTick < createdTick) {
    throw new Error(`Island life snapshot task ${id} has invalid tick ordering`);
  }
}

function validateLifeTasksComponent(
  component: unknown,
  settlementIds: ReadonlyMap<string, LifeSettlement>,
): asserts component is LifeTasksComponent {
  if (!isPlainObject(component)) {
    throw new Error("Island life snapshot has an invalid LifeTasks state");
  }
  if (!Array.isArray(component.tasks) || !Array.isArray(component.goals)) {
    throw new Error("Island life snapshot LifeTasks tasks/goals must be arrays");
  }
  if (!isNonNegativeSafeInteger(component.nextId) || component.nextId < 1) {
    throw new Error("Island life snapshot LifeTasks nextId is invalid");
  }
  const seenTaskIds = new Set<string>();
  const seenTaskKinds = new Set<string>();
  const seenAssignees = new Set<string>();
  let maxTaskNumeric = 0;
  for (const task of component.tasks) {
    validateLifeTaskEntry(task, settlementIds, seenTaskIds);
    const kindKey = `${task.settlementId}:${task.kind}`;
    if (seenTaskKinds.has(kindKey)) {
      throw new Error(
        `Island life snapshot has duplicate active task kind ${task.kind} for ${task.settlementId}`,
      );
    }
    seenTaskKinds.add(kindKey);
    if (task.assigneeId !== null) {
      if (seenAssignees.has(task.assigneeId)) {
        throw new Error(
          `Island life snapshot assignee ${task.assigneeId} is assigned to multiple tasks`,
        );
      }
      seenAssignees.add(task.assigneeId);
    }
    maxTaskNumeric = Math.max(maxTaskNumeric, Number(task.id.slice("task-".length)));
  }
  if (component.nextId <= maxTaskNumeric) {
    throw new Error(
      `Island life snapshot LifeTasks nextId ${component.nextId} must be greater than max task id ${maxTaskNumeric}`,
    );
  }
  const seenGoalSettlements = new Set<string>();
  for (const goal of component.goals) {
    if (!isPlainObject(goal)) {
      throw new Error("Island life snapshot has an invalid LifeTasks goal");
    }
    const settlement =
      typeof goal.settlementId === "string"
        ? settlementIds.get(goal.settlementId)
        : undefined;
    if (!settlement) {
      throw new Error("Island life snapshot LifeTasks goal references an unknown settlement");
    }
    if (seenGoalSettlements.has(goal.settlementId as string)) {
      throw new Error(`Island life snapshot has duplicate goal for ${goal.settlementId}`);
    }
    seenGoalSettlements.add(goal.settlementId as string);
    if (!LIFE_STAGE_ORDER.includes(goal.stage as LifeStage)) {
      throw new Error("Island life snapshot LifeTasks goal has an invalid stage");
    }
    if (goal.stage !== settlement.stage) {
      throw new Error(
        `Island life snapshot LifeTasks goal stage does not match settlement ${settlement.id}`,
      );
    }
    if (!LIFE_STAGE_ORDER.includes(goal.targetStage as LifeStage)) {
      throw new Error("Island life snapshot LifeTasks goal has an invalid targetStage");
    }
    if (typeof goal.maintain !== "boolean") {
      throw new Error("Island life snapshot LifeTasks goal has an invalid maintain flag");
    }
    const expectedMaintain = goal.stage === "town";
    const stageIndex = LIFE_STAGE_ORDER.indexOf(goal.stage as LifeStage);
    const expectedTarget = expectedMaintain
      ? "town"
      : (LIFE_STAGE_ORDER[stageIndex + 1] ?? "town");
    if (goal.maintain !== expectedMaintain || goal.targetStage !== expectedTarget) {
      throw new Error(
        `Island life snapshot LifeTasks goal targetStage/maintain is inconsistent for ${settlement.id}`,
      );
    }
    if (!Array.isArray(goal.requirements)) {
      throw new Error("Island life snapshot LifeTasks goal requirements must be an array");
    }
    if (
      !isNonNegativeSafeInteger(goal.metCount) ||
      !isNonNegativeSafeInteger(goal.totalCount) ||
      goal.totalCount !== goal.requirements.length ||
      goal.metCount > goal.totalCount ||
      !isNonNegativeSafeInteger(goal.updatedTick)
    ) {
      throw new Error("Island life snapshot LifeTasks goal has invalid counts/updatedTick");
    }
    const requirementKeys = new Set<string>();
    let metCount = 0;
    for (const requirement of goal.requirements) {
      if (!isPlainObject(requirement)) {
        throw new Error("Island life snapshot LifeTasks goal has an invalid requirement");
      }
      if (
        typeof requirement.key !== "string" ||
        !(LIFE_TASK_REQUIREMENT_KEYS as readonly string[]).includes(requirement.key)
      ) {
        throw new Error("Island life snapshot LifeTasks goal has an invalid requirement key");
      }
      if (requirementKeys.has(requirement.key)) {
        throw new Error(
          `Island life snapshot LifeTasks goal for ${settlement.id} has duplicate requirement ${requirement.key}`,
        );
      }
      requirementKeys.add(requirement.key);
      if (
        typeof requirement.current !== "number" ||
        !Number.isFinite(requirement.current) ||
        requirement.current < 0 ||
        typeof requirement.target !== "number" ||
        !Number.isFinite(requirement.target) ||
        requirement.target < 0 ||
        typeof requirement.met !== "boolean"
      ) {
        throw new Error("Island life snapshot LifeTasks goal requirement values are invalid");
      }
      if (requirement.met) metCount += 1;
    }
    if (metCount !== goal.metCount) {
      throw new Error("Island life snapshot LifeTasks goal metCount mismatch");
    }
  }
  if (seenGoalSettlements.size !== settlementIds.size) {
    throw new Error("Island life snapshot LifeTasks goals must cover every settlement");
  }
}

export function restoreIslandLifeState(world: World, state: unknown): void {
  if (!isPlainObject(state)) {
    throw new Error("Invalid island-life snapshot state: expected a plain object");
  }
  if (state.scenario !== ISLAND_LIFE_SCENARIO) {
    throw new Error(
      `Invalid island-life snapshot state: scenario must be "${ISLAND_LIFE_SCENARIO}"`,
    );
  }
  const config = ISLAND_LIFE_CONFIG;
  if (
    state.layoutVersion !== ISLAND_LIFE_LAYOUT_VERSION ||
    state.seed !== config.seed ||
    state.mapSize !== config.mapSize ||
    state.npcCount !== config.npcCount ||
    state.worldScale !== WORLD_SCALE ||
    state.isletSeed !== ISLET_SEED ||
    state.isletWidth !== ISLET_WIDTH ||
    state.isletHeight !== ISLET_HEIGHT
  ) {
    throw new Error(
      `Island life snapshot config mismatch: snapshot ${JSON.stringify({
        layoutVersion: state.layoutVersion,
        seed: state.seed,
        mapSize: state.mapSize,
        npcCount: state.npcCount,
        worldScale: state.worldScale,
        isletSeed: state.isletSeed,
        isletWidth: state.isletWidth,
        isletHeight: state.isletHeight,
      })} does not match current ${JSON.stringify({
        layoutVersion: ISLAND_LIFE_LAYOUT_VERSION,
        seed: config.seed,
        mapSize: config.mapSize,
        npcCount: config.npcCount,
        worldScale: WORLD_SCALE,
        isletSeed: ISLET_SEED,
        isletWidth: ISLET_WIDTH,
        isletHeight: ISLET_HEIGHT,
      })}`,
    );
  }
  runtimeByWorld.delete(world);
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined || !world.hasComponent(worldEid, LifeEcology)) {
    throw new Error("Island life snapshot is missing LifeEcology state");
  }
  const settlements = world.getComponent(worldEid, LifeSettlements);
  if (
    !settlements ||
    !isPlainObject(settlements) ||
    !Array.isArray(settlements.settlements) ||
    !Number.isSafeInteger(settlements.nextId) ||
    settlements.nextId < 1
  ) {
    throw new Error("Island life snapshot is missing or invalid LifeSettlements state");
  }
  const settlementIds = new Map<string, LifeSettlement>();
  let maxNumericId = 0;
  for (const settlement of settlements.settlements) {
    validateLifeSettlementEntry(settlement);
    if (settlementIds.has(settlement.id)) {
      throw new Error(`Island life snapshot has duplicate settlement id ${settlement.id}`);
    }
    const numeric = Number(settlement.id.slice("settlement-".length));
    if (!Number.isSafeInteger(numeric) || numeric < 1) {
      throw new Error(`Island life snapshot has an invalid settlement id ${settlement.id}`);
    }
    maxNumericId = Math.max(maxNumericId, numeric);
    settlementIds.set(settlement.id, settlement);
  }
  if (settlements.nextId <= maxNumericId) {
    throw new Error(
      `Island life snapshot nextId ${settlements.nextId} must be greater than max settlement id ${maxNumericId}`,
    );
  }
  validateRestoredLifeStorage(world);
  validateRestoredLifeCreatures(world);
  validateRestoredLifeAgents(world, settlementIds);
  const tasks = world.getComponent(worldEid, LifeTasks);
  if (!tasks) {
    throw new Error("Island life snapshot is missing LifeTasks state");
  }
  validateLifeTasksComponent(tasks, settlementIds);
  const reconciled = reconcileRestoredLifeSettlements(world, worldEid);
  if (reconciled !== null) {
    world.setComponent(worldEid, LifeSettlements, {
      settlements: reconciled.settlements,
      nextId: settlements.nextId,
    });
  }
  runtimeByWorld.delete(world);
}

export function advanceIslandLifeOffline(world: World, context: OfflineAdvanceContext): void {
  // Base survival clock/crops/campfires/spoil/player progression continues,
  // while NPCs, animals, resource recovery and local ecology stay frozen.
  advanceSurvivalOffline(world, context, {
    skipWildlife: true,
    skipResourceTimerRespawn: true,
  });
  runtimeByWorld.delete(world);
}

// ---------------------------------------------------------------------------
// Ecology system (slow deterministic local dynamics + node recovery)
// ---------------------------------------------------------------------------

const SEASON_GRASS_GROWTH: Readonly<Record<SeasonName, number>> = {
  spring: 1.0,
  summer: 0.75,
  autumn: 0.35,
  winter: 0.08,
};

const SEASON_FISH_GROWTH: Readonly<Record<SeasonName, number>> = {
  spring: 1.0,
  summer: 1.05,
  autumn: 0.8,
  winter: 0.6,
};

function neighborIndices(cx: number, cy: number): number[] {
  const out: number[] = [];
  if (cx > 0) out.push(cellIndexForCell(cx - 1, cy));
  if (cx < LIFE_ECOLOGY_SIZE - 1) out.push(cellIndexForCell(cx + 1, cy));
  if (cy > 0) out.push(cellIndexForCell(cx, cy - 1));
  if (cy < LIFE_ECOLOGY_SIZE - 1) out.push(cellIndexForCell(cx, cy + 1));
  return out;
}

function neighborIndices8(cx: number, cy: number): number[] {
  const out: number[] = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= LIFE_ECOLOGY_SIZE || ny >= LIFE_ECOLOGY_SIZE) continue;
      out.push(cellIndexForCell(nx, ny));
    }
  }
  return out;
}

/** Slow deterministic ecology step: moisture, local grass, fish and node recovery. */
export const lifeEcologySystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  if (tick % LIFE_ECOLOGY_STEP_TICKS !== 0) return;
  const runtime = getLifeRuntime(world);
  const ecology = getLifeEcology(world, runtime);
  if (!ecology) return;
  runtime.stats.ecologySteps += 1;
  const stepNumber = Math.floor(tick / LIFE_ECOLOGY_STEP_TICKS);
  const data = runtime.cellData;
  const size = LIFE_ECOLOGY_SIZE;
  const total = size * size;
  const weather: WeatherKind = world.getComponent(runtime.worldEid, Weather)?.kind ?? "clear";
  const season: SeasonName = world.getComponent(runtime.worldEid, Season)?.name ?? "spring";
  const weatherMoisture =
    weather === "storm" ? 2.4 : weather === "rain" ? 1.6 : weather === "overcast" ? 0.1 : -0.25;
  const seasonMoisture = season === "winter" ? -0.25 : season === "summer" ? -0.15 : 0;
  const grassSeason = SEASON_GRASS_GROWTH[season] ?? 1;
  const grassWeather = weather === "storm" ? 1.35 : weather === "rain" ? 1.25 : weather === "overcast" ? 0.95 : 1;
  const fishSeason = SEASON_FISH_GROWTH[season] ?? 1;
  const fishWeather = weather === "rain" || weather === "storm" ? 1.15 : 1;

  const prevGrass = ecology.grass;
  const prevMoisture = ecology.moisture;
  const prevFish = ecology.fish;
  const nextMoisture = new Array<number>(total).fill(0);
  const nextGrass = new Array<number>(total).fill(0);
  const nextFish = new Array<number>(total).fill(0);

  for (let cell = 0; cell < total; cell += 1) {
    const waterFrac = data.waterFrac[cell] ?? 0;
    if (waterFrac > 0) {
      nextMoisture[cell] = 100;
      nextGrass[cell] = 0;
      continue;
    }
    const cx = cell % size;
    const cy = Math.floor(cell / size);
    const m = prevMoisture[cell] ?? 0;
    let sum = 0;
    let count = 0;
    if (cx > 0) { sum += prevMoisture[cell - 1] ?? 0; count += 1; }
    if (cx < size - 1) { sum += prevMoisture[cell + 1] ?? 0; count += 1; }
    if (cy > 0) { sum += prevMoisture[cell - size] ?? 0; count += 1; }
    if (cy < size - 1) { sum += prevMoisture[cell + size] ?? 0; count += 1; }
    const avg = count > 0 ? sum / count : m;
    const dist = data.waterDist[cell] ?? 255;
    const waterPull = dist <= 1 && m < 55 ? (55 - m) * 0.18 : 0;
    const nextM = round1(
      clamp(m + (avg - m) * 0.08 + weatherMoisture + seasonMoisture + waterPull, 0, 100),
    );
    nextMoisture[cell] = nextM;

    // Grass grows slowly toward the local carrying capacity; empty cells only
    // receive grass from a living neighboring cell (local seed source).
    const cap = data.grassCap[cell] ?? 0;
    if (cap <= 0) {
      nextGrass[cell] = 0;
      continue;
    }
    const moistureFactor = 0.3 + 0.7 * (nextM / 100);
    const growFactor = grassSeason * grassWeather * moistureFactor;
    const current = prevGrass[cell] ?? 0;
    if (current <= 0) {
      let seedNeighbor = false;
      if (nextM >= 22 && growFactor > 0.08) {
        for (const neighbor of neighborIndices(cx, cy)) {
          if ((prevGrass[neighbor] ?? 0) >= 15) {
            seedNeighbor = true;
            break;
          }
        }
      }
      // Local soil seed bank: healthy cells with no living grass neighbor can
      // still sprout slowly at a staggered deterministic cadence.
      const seedBank =
        !seedNeighbor &&
        nextM >= 20 &&
        growFactor > 0.05 &&
        (stepNumber + cell * 7) % 16 === 0;
      nextGrass[cell] = seedNeighbor
        ? round2(clamp(0.35 * growFactor, 0, cap))
        : seedBank
          ? round2(clamp(0.12 * growFactor, 0, cap))
          : 0;
    } else if (current < cap) {
      const delta = 0.55 * growFactor * (1 - current / Math.max(cap, 1) * 0.4);
      nextGrass[cell] = round2(clamp(Math.min(cap, current + delta), 0, 100));
    } else {
      nextGrass[cell] = round2(clamp(Math.max(cap, current - 0.4), 0, 100));
    }
  }

  for (let cell = 0; cell < total; cell += 1) {
    const waterFrac = data.waterFrac[cell] ?? 0;
    if (waterFrac <= 0) {
      nextFish[cell] = 0;
      continue;
    }
    const cx = cell % size;
    const cy = Math.floor(cell / size);
    const cap = data.fishCap[cell] ?? 0;
    const current = prevFish[cell] ?? 0;
    let coastal = waterFrac < 0.999;
    let neighborFishSeed = false;
    for (const neighbor of neighborIndices8(cx, cy)) {
      if (!coastal && (data.waterFrac[neighbor] ?? 0) <= 0) coastal = true;
      if ((prevFish[neighbor] ?? 0) >= 10) neighborFishSeed = true;
    }
    const factor = fishSeason * fishWeather * (coastal ? 1 : 0.55);
    if (current <= 0) {
      nextFish[cell] = neighborFishSeed ? round2(0.08 * factor) : 0;
    } else if (current < cap) {
      nextFish[cell] = round1(clamp(current + 0.25 * factor * (1 - current / (cap * 1.5)), 0, cap));
    } else {
      nextFish[cell] = round1(clamp(Math.max(cap, current - 0.5), 0, 100));
    }
  }

  world.setComponent(runtime.worldEid, LifeEcology, {
    width: size,
    height: size,
    grass: nextGrass,
    moisture: nextMoisture,
    fish: nextFish,
    stats: cloneCounters(runtime.stats),
  });

  // Local plant recovery: tree/berry_bush/herb can slowly regenerate up to
  // their node max only when the local cell has adequate grass/moisture.
  // A living same-kind neighbor within the seed radius speeds recovery; if a
  // cluster is completely depleted, a low deterministic soil seed-bank fallback
  // lets healthy cells recover slowly instead of going permanently extinct.
  // Stone weathers slowly from rocky substrate (scree); iron_rock and
  // driftwood stay finite.
  const seedNodesByKind = new Map<ResourceKind, Array<{ eid: EntityId; x: number; y: number }>>();
  for (const info of runtime.nodes) {
    if (!info.recoverable) continue;
    if (!world.hasEntity(info.eid)) continue;
    const node = world.getComponent(info.eid, ResourceNode);
    if (!node || node.remaining <= 0) continue;
    let list = seedNodesByKind.get(info.kind);
    if (list === undefined) {
      list = [];
      seedNodesByKind.set(info.kind, list);
    }
    list.push({ eid: info.eid, x: info.x, y: info.y });
  }
  const radiusSq = ISLAND_LIFE_RECOVERY_NEIGHBOR_RADIUS * ISLAND_LIFE_RECOVERY_NEIGHBOR_RADIUS;
  for (const info of runtime.nodes) {
    if (!world.hasEntity(info.eid)) continue;
    const def = RESOURCE_DEFS[info.kind];
    const node = world.getComponent(info.eid, ResourceNode);
    if (!node || node.remaining >= def.max) continue;
    const cell = lifeCellIndexForPosition(runtime.map, info.x, info.y);
    if (!info.recoverable) {
      if (info.kind !== "stone") continue;
      if (stepNumber < ISLAND_LIFE_STONE_RECOVERY_MIN_STEP) continue;
      if ((stepNumber + info.eid * 11) % ISLAND_LIFE_STONE_RECOVERY_CADENCE !== 0) continue;
      if (!hasRockySubstrate(data, cell)) continue;
      world.setComponent(info.eid, ResourceNode, {
        remaining: Math.min(def.max, node.remaining + 1),
        respawnAtTick: 0,
      });
      runtime.stats.nodesRecovered[info.kind] = (runtime.stats.nodesRecovered[info.kind] ?? 0) + 1;
      continue;
    }
    if ((stepNumber + info.eid * 7) % 20 !== 0) continue;
    if ((data.waterFrac[cell] ?? 0) > 0) continue;
    const grass = nextGrass[cell] ?? 0;
    const moisture = nextMoisture[cell] ?? 0;
    if (grass < ISLAND_LIFE_RECOVERY_MIN_GRASS || moisture < ISLAND_LIFE_RECOVERY_MIN_MOISTURE) {
      continue;
    }
    const seeds = seedNodesByKind.get(info.kind) ?? [];
    let hasSeed = false;
    for (const seed of seeds) {
      if (seed.eid === info.eid) continue;
      const dx = seed.x - info.x;
      const dy = seed.y - info.y;
      if (dx * dx + dy * dy <= radiusSq) {
        hasSeed = true;
        break;
      }
    }
    if (!hasSeed) {
      // Deterministic soil seed-bank fallback: roughly one unit every
      // PLANT_SELF_SEED_EVERY recovery attempts (0.5d cadence) when healthy.
      const attempt = Math.floor(stepNumber / 20);
      if ((attempt + info.eid) % ISLAND_LIFE_PLANT_SELF_SEED_EVERY !== 0) continue;
    }
    world.setComponent(info.eid, ResourceNode, {
      remaining: Math.min(def.max, node.remaining + 1),
      respawnAtTick: 0,
    });
    runtime.stats.nodesRecovered[info.kind] = (runtime.stats.nodesRecovered[info.kind] ?? 0) + 1;
  }
  persistLifeStats(world, runtime);
};

// ---------------------------------------------------------------------------
// Animal food web (rabbits / boars / wolves)
// ---------------------------------------------------------------------------

const NO_WALLS: readonly WallCollider[] = [];
const STEER_ANGLES: readonly number[] = [
  Math.PI / 4,
  -Math.PI / 4,
  Math.PI / 2,
  -Math.PI / 2,
  (Math.PI * 3) / 4,
  (-Math.PI * 3) / 4,
];

function defaultSpaceWalls(world: World): readonly WallCollider[] {
  if (world.findByKind("wall").length === 0) return NO_WALLS;
  return collectWallsBySpace(world).get(DEFAULT_SPACE) ?? NO_WALLS;
}

interface MoveTowardResult {
  arrived: boolean;
  moved: boolean;
  stuck: boolean;
}

interface LifeTileNavGrid {
  width: number;
  height: number;
  /** 1 when the tile center is walkable, water-free and safe from high tide. */
  passable: Uint8Array;
}

const tileNavGridCache = new WeakMap<IslandMap, LifeTileNavGrid>();

function getLifeTileNavGrid(map: IslandMap): LifeTileNavGrid {
  const cached = tileNavGridCache.get(map);
  if (cached !== undefined) return cached;
  const width = map.width;
  const height = map.height;
  const passable = new Uint8Array(width * height);
  for (let ty = 0; ty < height; ty += 1) {
    for (let tx = 0; tx < width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile === TILE_WATER) continue;
      const cx = tx + 0.5;
      const cy = ty + 0.5;
      if (!isPositionWalkable(map, cx, cy, PLAYER_RADIUS)) continue;
      if (!isPositionSafeFromTide(map, cx, cy, PLAYER_RADIUS)) continue;
      passable[ty * width + tx] = 1;
    }
  }
  const grid: LifeTileNavGrid = { width, height, passable };
  tileNavGridCache.set(map, grid);
  return grid;
}

function nearestPassableTile(
  grid: LifeTileNavGrid,
  tx: number,
  ty: number,
  maxRadius: number,
): number {
  const cx = clamp(tx, 0, grid.width - 1);
  const cy = clamp(ty, 0, grid.height - 1);
  if (grid.passable[cy * grid.width + cx] === 1) return cy * grid.width + cx;
  let best = -1;
  let bestDist = Infinity;
  for (let r = 1; r <= maxRadius; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= grid.width || ny >= grid.height) continue;
        const idx = ny * grid.width + nx;
        if (grid.passable[idx] !== 1) continue;
        const dist = dx * dx + dy * dy;
        if (dist < bestDist || (dist === bestDist && (best < 0 || idx < best))) {
          bestDist = dist;
          best = idx;
        }
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}

const NAV_DIRS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
];

/**
 * Deterministic A* over the cached tide-safe land tile grid. Returns tile-center
 * waypoints excluding the start tile (empty when already on the goal tile), or
 * null when no safe path exists within the expansion bound.
 */
export function findLifeTilePath(
  map: IslandMap,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): Vec2[] | null {
  if (!Number.isFinite(fromX) || !Number.isFinite(fromY)) return null;
  if (!Number.isFinite(toX) || !Number.isFinite(toY)) return null;
  const grid = getLifeTileNavGrid(map);
  const w = grid.width;
  const h = grid.height;
  const total = w * h;
  const start = nearestPassableTile(
    grid,
    Math.floor(fromX),
    Math.floor(fromY),
    6,
  );
  const goal = nearestPassableTile(grid, Math.floor(toX), Math.floor(toY), 6);
  if (start < 0 || goal < 0) return null;
  if (start === goal) return [];
  const goalX = goal % w;
  const goalY = Math.floor(goal / w);
  const heuristic = (idx: number): number => {
    const x = idx % w;
    const y = Math.floor(idx / w);
    const dx = Math.abs(x - goalX);
    const dy = Math.abs(y - goalY);
    const min = Math.min(dx, dy);
    const max = Math.max(dx, dy);
    return max - min + min * Math.SQRT2;
  };
  const gScore = new Float32Array(total);
  gScore.fill(Infinity);
  const fScore = new Float32Array(total);
  fScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);
  const heap: number[] = [];
  const push = (idx: number): void => {
    heap.push(idx);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const a = heap[i]!;
      const b = heap[parent]!;
      const fa = fScore[a]!;
      const fb = fScore[b]!;
      if (fa < fb || (fa === fb && a < b)) {
        heap[i] = b;
        heap[parent] = a;
        i = parent;
      } else {
        break;
      }
    }
  };
  const pop = (): number => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        let bestNode = heap[smallest]!;
        let bestF = fScore[bestNode]!;
        if (left < heap.length) {
          const a = heap[left]!;
          const fa = fScore[a]!;
          if (fa < bestF || (fa === bestF && a < bestNode)) {
            smallest = left;
            bestNode = a;
            bestF = fa;
          }
        }
        if (right < heap.length) {
          const a = heap[right]!;
          const fa = fScore[a]!;
          if (fa < bestF || (fa === bestF && a < bestNode)) {
            smallest = right;
            bestNode = a;
            bestF = fa;
          }
        }
        if (smallest === i) break;
        const tmp = heap[i]!;
        heap[i] = heap[smallest]!;
        heap[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  };
  gScore[start] = 0;
  fScore[start] = heuristic(start);
  push(start);
  let expanded = 0;
  const maxExpanded = 14000;
  let found = false;
  while (heap.length > 0) {
    const current = pop();
    if (closed[current] === 1) continue;
    if (current === goal) {
      found = true;
      break;
    }
    closed[current] = 1;
    expanded += 1;
    if (expanded > maxExpanded) return null;
    const cx = current % w;
    const cy = Math.floor(current / w);
    for (const [dx, dy, cost] of NAV_DIRS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const next = ny * w + nx;
      if (grid.passable[next] !== 1 || closed[next] === 1) continue;
      if (dx !== 0 && dy !== 0) {
        if (grid.passable[cy * w + nx] !== 1) continue;
        if (grid.passable[ny * w + cx] !== 1) continue;
      }
      const tentative = gScore[current]! + cost;
      if (tentative < gScore[next]!) {
        gScore[next] = tentative;
        fScore[next] = tentative + heuristic(next);
        cameFrom[next] = current;
        push(next);
      }
    }
  }
  if (!found) return null;
  const nodes: number[] = [];
  let cursor = goal;
  while (cursor !== start) {
    nodes.push(cursor);
    const prev = cameFrom[cursor]!;
    if (prev < 0) return null;
    cursor = prev;
  }
  nodes.reverse();
  return nodes.map((idx) => ({
    x: (idx % w) + 0.5,
    y: Math.floor(idx / w) + 0.5,
  }));
}

function syncLifeMoveGoal(
  nav: LifeMoveNavState,
  destX: number,
  destY: number,
  dist: number,
): void {
  if (
    nav.goalX === null ||
    nav.goalY === null ||
    Math.hypot(destX - nav.goalX, destY - nav.goalY) > 0.75
  ) {
    nav.goalX = destX;
    nav.goalY = destY;
    nav.path = null;
    nav.pathIndex = 0;
    nav.nextPathTick = 0;
    nav.bestDist = dist;
    nav.noProgressTicks = 0;
  }
}

function applyLifeMoveProgress(nav: LifeMoveNavState, dist: number): boolean {
  if (dist < nav.bestDist - 0.05) {
    nav.bestDist = dist;
    nav.noProgressTicks = 0;
  } else {
    nav.noProgressTicks += 1;
  }
  return nav.noProgressTicks >= ISLAND_LIFE_MOVE_STUCK_TICKS;
}

/** Collision-safe (and tide-safe) steering with optional tile pathfinding. */
function moveTowardPoint(
  world: World,
  map: IslandMap,
  walls: readonly WallCollider[],
  eid: EntityId,
  destX: number,
  destY: number,
  speed: number,
  stopRange: number,
  tick: number,
  dtSec: number,
  nav?: LifeMoveNavState,
): MoveTowardResult {
  const transform = world.getTransform(eid);
  if (!transform) return { arrived: false, moved: false, stuck: false };
  const dx = destX - transform.x;
  const dy = destY - transform.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= stopRange) {
    if (nav) {
      nav.goalX = destX;
      nav.goalY = destY;
      nav.path = null;
      nav.pathIndex = 0;
      nav.bestDist = 0;
      nav.noProgressTicks = 0;
    }
    return { arrived: true, moved: false, stuck: false };
  }
  const maxStep = speed * dtSec;
  if (!(maxStep > 0)) return { arrived: false, moved: false, stuck: false };
  if (nav) {
    syncLifeMoveGoal(nav, destX, destY, dist);
    if (nav.path !== null && nav.noProgressTicks >= 12 && tick >= nav.nextPathTick) {
      nav.nextPathTick = tick + 20;
      const replanned = findLifeTilePath(map, transform.x, transform.y, destX, destY);
      if (replanned !== null && replanned.length > 0) {
        nav.path = replanned;
        nav.pathIndex = 0;
        nav.bestDist = Math.hypot(
          replanned[0]!.x - transform.x,
          replanned[0]!.y - transform.y,
        );
        nav.noProgressTicks = 0;
      } else {
        nav.path = null;
        nav.pathIndex = 0;
      }
    }
    if (nav.path === null && nav.noProgressTicks >= 4 && tick >= nav.nextPathTick) {
      nav.nextPathTick = tick + 25;
      const planned = findLifeTilePath(map, transform.x, transform.y, destX, destY);
      if (planned !== null && planned.length > 0) {
        nav.path = planned;
        nav.pathIndex = 0;
        nav.bestDist = Math.hypot(
          planned[0]!.x - transform.x,
          planned[0]!.y - transform.y,
        );
        nav.noProgressTicks = 0;
      }
    }
    while (nav.path !== null && nav.pathIndex < nav.path.length) {
      const wp = nav.path[nav.pathIndex]!;
      if (Math.hypot(wp.x - transform.x, wp.y - transform.y) <= 0.4) {
        nav.pathIndex += 1;
        nav.noProgressTicks = 0;
        const nextWp = nav.path[nav.pathIndex];
        if (nextWp === undefined) {
          nav.path = null;
          nav.pathIndex = 0;
          nav.bestDist = dist;
        } else {
          nav.bestDist = Math.hypot(nextWp.x - transform.x, nextWp.y - transform.y);
        }
      } else {
        break;
      }
    }
  }
  let aimX = destX;
  let aimY = destY;
  if (nav && nav.path !== null && nav.pathIndex < nav.path.length) {
    const wp = nav.path[nav.pathIndex]!;
    aimX = wp.x;
    aimY = wp.y;
  }
  const adx = aimX - transform.x;
  const ady = aimY - transform.y;
  const adist = Math.hypot(adx, ady);
  if (!(adist > 0)) {
    return { arrived: false, moved: false, stuck: false };
  }
  const step = Math.min(maxStep, adist);
  const ux = adx / adist;
  const uy = ady / adist;
  const tryMove = (mx: number, my: number): Vec2 | null => {
    const moved = moveWithEntityCollision(
      world,
      eid,
      transform.space,
      map,
      transform.x,
      transform.y,
      mx,
      my,
      PLAYER_RADIUS,
      tick,
      walls,
    );
    if (moved.x === transform.x && moved.y === transform.y) return null;
    // moveWithEntityCollision already enforces map bounds, water and current
    // tide flooding (with the standard flood-escape rule). Low-tide beach sand
    // is traversable so islanders can reach the water; high-tide flooded sand
    // is blocked like water.
    return moved;
  };
  let moved = tryMove(ux * step, uy * step);
  if (moved === null) {
    for (const angle of STEER_ANGLES) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const rx = ux * cos - uy * sin;
      const ry = ux * sin + uy * cos;
      const candidate = tryMove(rx * step, ry * step);
      if (candidate !== null) {
        moved = candidate;
        break;
      }
    }
  }
  if (moved === null) {
    if (nav) {
      const aimDist = Math.hypot(aimX - transform.x, aimY - transform.y);
      return {
        arrived: false,
        moved: false,
        stuck: applyLifeMoveProgress(nav, aimDist),
      };
    }
    return { arrived: false, moved: false, stuck: false };
  }
  world.updateTransform(eid, { x: moved.x, y: moved.y });
  if (nav) {
    if (nav.path !== null && nav.pathIndex < nav.path.length) {
      const wp = nav.path[nav.pathIndex]!;
      if (Math.hypot(wp.x - moved.x, wp.y - moved.y) <= 0.35) {
        nav.pathIndex += 1;
        nav.noProgressTicks = 0;
        const nextWp = nav.path[nav.pathIndex];
        if (nextWp === undefined) {
          nav.path = null;
          nav.pathIndex = 0;
          nav.bestDist = Math.hypot(destX - moved.x, destY - moved.y);
        } else {
          nav.bestDist = Math.hypot(nextWp.x - moved.x, nextWp.y - moved.y);
        }
      } else {
        const wpDist = Math.hypot(wp.x - moved.x, wp.y - moved.y);
        return {
          arrived: false,
          moved: true,
          stuck: applyLifeMoveProgress(nav, wpDist),
        };
      }
    } else {
      const nextDist = Math.hypot(destX - moved.x, destY - moved.y);
      if (applyLifeMoveProgress(nav, nextDist)) {
        return { arrived: false, moved: true, stuck: true };
      }
    }
  }
  return { arrived: false, moved: true, stuck: false };
}

function waterAccessTarget(runtime: LifeRuntime, x: number, y: number): Vec2 {
  const cell = lifeCellIndexForPosition(runtime.map, x, y);
  return {
    x: runtime.cellData.waterTargetX[cell] ?? x,
    y: runtime.cellData.waterTargetY[cell] ?? y,
  };
}

/** True when a cell's own or adjacent cell has rocky substrate for scree. */
function hasRockySubstrate(data: LifeCellMapData, cell: number): boolean {
  if ((data.rockFrac[cell] ?? 0) > 0) return true;
  const cx = cell % LIFE_ECOLOGY_SIZE;
  const cy = Math.floor(cell / LIFE_ECOLOGY_SIZE);
  for (const neighbor of neighborIndices(cx, cy)) {
    if ((data.rockFrac[neighbor] ?? 0) > 0) return true;
  }
  return false;
}

function animalSpeciesLabel(species: LifeSpecies): string {
  return species === "rabbit" ? "野兔" : species === "boar" ? "野猪" : "狼";
}

function cleanupAnimalRuntime(runtime: LifeRuntime, eid: EntityId): void {
  const animal = runtime.animals.get(eid);
  runtime.animals.delete(eid);
  if (animal) {
    const herd = runtime.herds.get(animal.herdId);
    if (herd) {
      herd.members.delete(eid);
      if (herd.members.size === 0) runtime.herds.delete(herd.id);
    }
  }
  for (const herd of runtime.herds.values()) {
    if (herd.targetEid === eid) {
      herd.targetEid = null;
      herd.targetUntilTick = 0;
    }
  }
  runtime.preyReservations.delete(eid);
  for (const other of runtime.animals.values()) {
    if (other.targetEid === eid) other.targetEid = null;
  }
}

function safePointNear(
  map: IslandMap,
  x: number,
  y: number,
  maxRadiusTiles: number,
): Vec2 {
  if (
    isPositionWalkable(map, x, y, PLAYER_RADIUS) &&
    isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)
  ) {
    return { x, y };
  }
  const baseTx = Math.floor(x);
  const baseTy = Math.floor(y);
  for (let r = 1; r <= maxRadiusTiles; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const tx = baseTx + dx;
        const ty = baseTy + dy;
        if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
        const px = tx + 0.5;
        const py = ty + 0.5;
        if (!isPositionWalkable(map, px, py, PLAYER_RADIUS)) continue;
        if (!isPositionSafeFromTide(map, px, py, PLAYER_RADIUS)) continue;
        return { x: px, y: py };
      }
    }
  }
  return { x, y };
}

function herdRoamTarget(
  world: World,
  runtime: LifeRuntime,
  herd: LifeHerdRuntime,
  tick: number,
): Vec2 {
  const species = herd.species;
  const herdHash = hashString(herd.id);
  if (species === "wolf") {
    const baseAngle = (hash32(herdHash, tick, 0x7a11) / 4294967296) * Math.PI * 2;
    const territory = ANIMAL_HERD_TERRITORY_RADIUS.wolf;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const angle = baseAngle + attempt * 0.71;
      const radius =
        3 + (hash32(herdHash, tick, attempt, 0x7a12) / 4294967296) * (territory - 4);
      const px = herd.homeX + Math.cos(angle) * radius;
      const py = herd.homeY + Math.sin(angle) * radius;
      if (!isPositionWalkable(runtime.map, px, py, PLAYER_RADIUS)) continue;
      if (!isPositionSafeFromTide(runtime.map, px, py, PLAYER_RADIUS)) continue;
      return { x: px, y: py };
    }
    return { x: herd.homeX, y: herd.homeY };
  }
  const ecology = getLifeEcology(world, runtime);
  if (!ecology) return { x: herd.homeX, y: herd.homeY };
  const territory = ANIMAL_HERD_TERRITORY_RADIUS[species];
  const scale = LIFE_ECOLOGY_SIZE / runtime.map.width;
  const minCx = clamp(
    Math.floor((herd.homeX - territory) * scale),
    0,
    LIFE_ECOLOGY_SIZE - 1,
  );
  const maxCx = clamp(
    Math.floor((herd.homeX + territory) * scale),
    0,
    LIFE_ECOLOGY_SIZE - 1,
  );
  const minCy = clamp(
    Math.floor((herd.homeY - territory) * scale),
    0,
    LIFE_ECOLOGY_SIZE - 1,
  );
  const maxCy = clamp(
    Math.floor((herd.homeY + territory) * scale),
    0,
    LIFE_ECOLOGY_SIZE - 1,
  );
  let bestCell = -1;
  let bestScore = -Infinity;
  for (let cy = minCy; cy <= maxCy; cy += 1) {
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      const cell = cellIndexForCell(cx, cy);
      if ((runtime.cellData.waterFrac[cell] ?? 0) > 0) continue;
      const center = lifeCellCenterPosition(runtime.map, cell);
      const dist = Math.hypot(center.x - herd.homeX, center.y - herd.homeY);
      if (dist > territory) continue;
      const grass = ecology.grass[cell] ?? 0;
      const jitter = (hash32(herdHash, tick, cell, 0x7a13) / 4294967296) * 0.6;
      const score = grass - dist * 0.6 + jitter;
      if (
        score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 && (bestCell < 0 || cell < bestCell))
      ) {
        bestScore = score;
        bestCell = cell;
      }
    }
  }
  if (bestCell < 0) return { x: herd.homeX, y: herd.homeY };
  const center = lifeCellCenterPosition(runtime.map, bestCell);
  return safePointNear(runtime.map, center.x, center.y, 2);
}

function refreshHerdRoam(
  world: World,
  runtime: LifeRuntime,
  herd: LifeHerdRuntime,
  tick: number,
): void {
  const target = herdRoamTarget(world, runtime, herd, tick);
  herd.roamX = round2(target.x);
  herd.roamY = round2(target.y);
  herd.lastRoamTick = tick;
  const species = herd.species;
  herd.nextRoamTick =
    tick +
    ANIMAL_HERD_ROAM_MIN_TICKS[species] +
    (hash32(hashString(herd.id), tick, 0x7a15) % ANIMAL_HERD_ROAM_VARIANCE[species]);
}

function shouldRefreshHerdRoam(
  world: World,
  runtime: LifeRuntime,
  herd: LifeHerdRuntime,
  tick: number,
): boolean {
  if (herd.members.size === 0) return false;
  if (tick >= herd.nextRoamTick) return true;
  if (herd.species === "wolf") return false;
  if (tick - herd.lastRoamTick < 26) return false;
  const ecology = getLifeEcology(world, runtime);
  if (!ecology) return false;
  const cell = lifeCellIndexForPosition(runtime.map, herd.roamX, herd.roamY);
  return (ecology.grass[cell] ?? 0) < 5;
}

function killWildAnimal(
  ctx: GameContext,
  runtime: LifeRuntime,
  eid: EntityId,
  species: LifeSpecies,
  cause: string,
  x: number,
  y: number,
): void {
  if (ctx.world.hasEntity(eid)) ctx.world.destroyEntity(eid);
  cleanupAnimalRuntime(runtime, eid);
  runtime.stats.animalDeaths[species] = (runtime.stats.animalDeaths[species] ?? 0) + 1;
  emitLifeEvent(ctx, {
    kind: "death",
    entityId: eid,
    species,
    cause,
    x,
    y,
    text: `${animalSpeciesLabel(species)}倒下了`,
  });
}

function findNearestPreyForWolf(
  runtime: LifeRuntime,
  world: World,
  wolfEid: EntityId,
  x: number,
  y: number,
  maxDistance: number,
): LifeAnimalRuntime | null {
  let best: LifeAnimalRuntime | null = null;
  let bestDist = Infinity;
  for (const other of runtime.animals.values()) {
    if (other.eid === wolfEid) continue;
    if (other.species !== "rabbit" && other.species !== "boar") continue;
    if (!world.hasEntity(other.eid)) continue;
    const health = world.getComponent(other.eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(other.eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > maxDistance) continue;
    if (
      dist < bestDist ||
      (dist === bestDist && (best === null || other.eid < best.eid))
    ) {
      best = other;
      bestDist = dist;
    }
  }
  return best;
}

function findAnimalMate(
  runtime: LifeRuntime,
  world: World,
  species: LifeSpecies,
  eid: EntityId,
  x: number,
  y: number,
  sex: "m" | "f",
  tick: number,
  herdId: string,
): { eid: EntityId; x: number; y: number } | null {
  let best: { eid: EntityId; x: number; y: number } | null = null;
  let bestDist = Infinity;
  let fallback: { eid: EntityId; x: number; y: number } | null = null;
  let fallbackDist = Infinity;
  for (const other of runtime.animals.values()) {
    if (other.eid === eid || other.species !== species) continue;
    if (!world.hasEntity(other.eid)) continue;
    const comp = world.getComponent(other.eid, LifeCreature);
    if (!comp || comp.sex === sex) continue;
    if (comp.ageTicks < ANIMAL_MATURE_AGE_TICKS[species]) continue;
    if (comp.energy < 55 || comp.water < 40) continue;
    if (tick < comp.cooldownUntilTick) continue;
    const transform = world.getTransform(other.eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > ANIMAL_MATE_RADIUS[species]) continue;
    const sameHerd = herdId.length > 0 && other.herdId === herdId;
    if (sameHerd) {
      if (
        dist < bestDist ||
        (dist === bestDist && (best === null || other.eid < best.eid))
      ) {
        best = { eid: other.eid, x: transform.x, y: transform.y };
        bestDist = dist;
      }
    } else if (
      dist < fallbackDist ||
      (dist === fallbackDist && (fallback === null || other.eid < fallback.eid))
    ) {
      fallback = { eid: other.eid, x: transform.x, y: transform.y };
      fallbackDist = dist;
    }
  }
  return best ?? fallback;
}

function findAnimalBirthPosition(
  map: IslandMap,
  x: number,
  y: number,
  seed: number,
): Vec2 | null {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const angle = (hash32(seed, attempt, 0xab01) / 4294967296) * Math.PI * 2;
    const radius = attempt < 6 ? 1.4 : 2.2;
    const px = x + Math.cos(angle) * radius;
    const py = y + Math.sin(angle) * radius;
    if (!isPositionWalkable(map, px, py, PLAYER_RADIUS)) continue;
    if (!isPositionSafeFromTide(map, px, py, PLAYER_RADIUS)) continue;
    return { x: px, y: py };
  }
  return null;
}

function animalLocalGrassMax(
  runtime: LifeRuntime,
  ecology: LifeEcologyComponent,
  x: number,
  y: number,
): number {
  const { cx, cy } = lifeCellCoordForPosition(runtime.map, x, y);
  let best = 0;
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= LIFE_ECOLOGY_SIZE || ny >= LIFE_ECOLOGY_SIZE) continue;
      const cell = cellIndexForCell(nx, ny);
      const value = ecology.grass[cell] ?? 0;
      if (value > best) best = value;
    }
  }
  return best;
}

/**
 * Deterministic animal reproduction: adults with high energy/water, a nearby
 * opposite-sex mate in the same cooldown window, and sufficient local food
 * spawn one offspring. Returns the parent's new cooldown tick (or unchanged).
 */
function tryAnimalBirth(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeAnimalRuntime,
  eid: EntityId,
  species: LifeSpecies,
  creature: LifeCreatureComponent,
  x: number,
  y: number,
  energy: number,
  water: number,
  cooldownUntilTick: number,
  tick: number,
): number {
  state.nextReproTick = tick + 60 + (hash32(eid, tick, 0xab03) % 110);
  if (creature.ageTicks < ANIMAL_MATURE_AGE_TICKS[species]) return cooldownUntilTick;
  if (energy < 60 || water < 42) return cooldownUntilTick;
  if (tick < cooldownUntilTick) return cooldownUntilTick;
  if (!worldHasSpace(runtime, species)) return cooldownUntilTick;
  const ownHerd = runtime.herds.get(state.herdId);
  if (ownHerd && ownHerd.members.size >= ANIMAL_HERD_MAX_SIZE[species]) {
    return cooldownUntilTick;
  }
  if (species === "wolf") {
    const prey = findNearestPreyForWolf(runtime, ctx.world, eid, x, y, 28);
    if (!prey) return cooldownUntilTick;
  } else {
    const ecology = getLifeEcology(ctx.world, runtime);
    let localGrass = 100;
    if (ecology) {
      localGrass = animalLocalGrassMax(runtime, ecology, x, y);
    }
    if (localGrass < 15) return cooldownUntilTick;
    // Density/food-limited fertility near the safety cap: as the local
    // population approaches its cap, births need richer local grass and pass
    // a deterministic fertility roll so dynamics stay below a hard cap wall.
    const population = countAnimalsOfSpecies(runtime, species);
    const density = population / ANIMAL_SPECIES_CAP[species];
    if (density > 0.6) {
      const requiredGrass = 15 + (density - 0.6) * 180;
      if (localGrass < requiredGrass) return cooldownUntilTick;
      const fertility = clamp((1 - density) * 2.5, 0.08, 1);
      const fertilityRoll = hash32(eid, tick, 0xab09) / 4294967296;
      if (fertilityRoll > fertility) return cooldownUntilTick;
    }
  }
  const mate = findAnimalMate(
    runtime,
    ctx.world,
    species,
    eid,
    x,
    y,
    creature.sex,
    tick,
    creature.herdId,
  );
  if (!mate) return cooldownUntilTick;
  const spot = findAnimalBirthPosition(runtime.map, x, y, hash32(eid, tick, 0xab02));
  if (!spot) return cooldownUntilTick;
  const def = ENEMY_DEFS[species];
  const roll = hash32(eid, tick, 0xab04) / 4294967296;
  const roll2 = hash32(eid, tick, 0xab08) / 4294967296;
  const mateState = ctx.world.getComponent(mate.eid, LifeCreature);
  const parentEnergy = (energy + (mateState?.energy ?? energy)) / 2;
  const parentWater = (water + (mateState?.water ?? water)) / 2;
  const childEnergy = round1(clamp(parentEnergy * 0.6 + roll * 15, 35, 90));
  const childWater = round1(clamp(parentWater * 0.7 + roll2 * 20, 40, 100));
  const herdId = state.herdId;
  const childEid = ctx.world.createEntity(species, {
    transform: { x: spot.x, y: spot.y, space: DEFAULT_SPACE },
    components: [
      [Health, { current: def.health, max: def.health }],
      [
        LifeCreature,
        {
          species,
          energy: childEnergy,
          water: childWater,
          sex: (hash32(eid, tick, 0xab05) & 1) === 0 ? "m" : "f",
          ageTicks: 0,
          cooldownUntilTick: tick + ANIMAL_REPRO_COOLDOWN_TICKS[species],
          herdId,
        },
      ],
    ],
  });
  let herd = runtime.herds.get(herdId);
  if (!herd) {
    herd = {
      id: herdId,
      species,
      homeX: state.homeX,
      homeY: state.homeY,
      roamX: state.homeX,
      roamY: state.homeY,
      nextRoamTick: tick + 60,
      lastRoamTick: tick,
      members: new Set<EntityId>(),
      alertX: 0,
      alertY: 0,
      alertUntilTick: 0,
      targetEid: null,
      targetUntilTick: 0,
      huntReadyTick: 0,
    };
    runtime.herds.set(herd.id, herd);
  }
  herd.members.add(childEid);
  runtime.animals.set(childEid, {
    eid: childEid,
    species,
    herdId: herd.id,
    homeX: herd.homeX,
    homeY: herd.homeY,
    targetEid: null,
    attackReadyTick: 0,
    nextReproTick: tick + 120 + (hash32(childEid, tick, 0xab06) % 160),
    wanderX: 0,
    wanderY: 0,
    nextWanderTick: tick + 30 + (hash32(childEid, tick, 0xab07) % 60),
    behavior: "idle",
    nav: createLifeMoveNavState(),
  });
  const mateComp = ctx.world.getComponent(mate.eid, LifeCreature);
  if (mateComp) {
    ctx.world.setComponent(mate.eid, LifeCreature, {
      ...mateComp,
      cooldownUntilTick: tick + ANIMAL_REPRO_COOLDOWN_TICKS[species],
    });
  }
  runtime.stats.animalBirths[species] = (runtime.stats.animalBirths[species] ?? 0) + 1;
  emitLifeEvent(ctx, {
    kind: "birth",
    entityId: childEid,
    species,
    x: spot.x,
    y: spot.y,
    text: `${animalSpeciesLabel(species)}幼崽出生了`,
  });
  return tick + ANIMAL_REPRO_COOLDOWN_TICKS[species];
}

function countAnimalsOfSpecies(runtime: LifeRuntime, species: LifeSpecies): number {
  let count = 0;
  for (const animal of runtime.animals.values()) {
    if (animal.species === species) count += 1;
  }
  return count;
}

function worldHasSpace(runtime: LifeRuntime, species: LifeSpecies): boolean {
  return countAnimalsOfSpecies(runtime, species) < ANIMAL_SPECIES_CAP[species];
}

function animalWanderStep(
  world: World,
  runtime: LifeRuntime,
  state: LifeAnimalRuntime,
  eid: EntityId,
  x: number,
  y: number,
  species: LifeSpecies,
  tick: number,
  dtSec: number,
  walls: readonly WallCollider[],
  herd: LifeHerdRuntime | null = null,
  herdCenter: Vec2 | null = null,
): void {
  const map = runtime.map;
  let targetX: number;
  let targetY: number;
  if (herd !== null) {
    const territory = ANIMAL_HERD_TERRITORY_RADIUS[species];
    const homeDist = Math.hypot(x - herd.homeX, y - herd.homeY);
    if (homeDist > territory) {
      targetX = herd.homeX;
      targetY = herd.homeY;
    } else {
      const slotAngle = (hash32(eid, 0x5a17) / 4294967296) * Math.PI * 2;
      const slotRadius =
        0.5 + (hash32(eid, 0x5a18) / 4294967296) * ANIMAL_HERD_SPREAD[species];
      targetX = herd.roamX + Math.cos(slotAngle) * slotRadius;
      targetY = herd.roamY + Math.sin(slotAngle) * slotRadius;
      if (
        !isPositionWalkable(map, targetX, targetY, PLAYER_RADIUS) ||
        !isPositionSafeFromTide(map, targetX, targetY, PLAYER_RADIUS)
      ) {
        targetX = herd.roamX;
        targetY = herd.roamY;
      }
      if (!isPositionWalkable(map, targetX, targetY, PLAYER_RADIUS)) {
        targetX = herd.homeX;
        targetY = herd.homeY;
      }
      const center = herdCenter ?? { x: herd.roamX, y: herd.roamY };
      if (Math.hypot(x - center.x, y - center.y) > ANIMAL_HERD_COHESION_RADIUS[species]) {
        targetX = center.x;
        targetY = center.y;
        if (!isPositionWalkable(map, targetX, targetY, PLAYER_RADIUS)) {
          targetX = herd.homeX;
          targetY = herd.homeY;
        }
      }
    }
  } else {
    if (tick >= state.nextWanderTick) {
      const angle = (hash32(eid, tick, 0x7711) / 4294967296) * Math.PI * 2;
      state.wanderX = Math.cos(angle);
      state.wanderY = Math.sin(angle);
      state.nextWanderTick = tick + 50 + (hash32(eid, tick, 0x7712) % 80);
    }
    let wx = state.wanderX;
    let wy = state.wanderY;
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || (wx === 0 && wy === 0)) {
      const angle = (hash32(eid, tick, 0x7713) / 4294967296) * Math.PI * 2;
      wx = Math.cos(angle);
      wy = Math.sin(angle);
      state.wanderX = wx;
      state.wanderY = wy;
    }
    const radius = ANIMAL_WANDER_RADIUS[species];
    const homeDist = Math.hypot(x - state.homeX, y - state.homeY);
    targetX = state.homeX + wx * radius * 0.7;
    targetY = state.homeY + wy * radius * 0.7;
    if (homeDist > radius) {
      targetX = state.homeX;
      targetY = state.homeY;
    }
  }
  state.behavior = "wander";
  moveTowardPoint(
    world,
    runtime.map,
    walls,
    eid,
    targetX,
    targetY,
    ANIMAL_WANDER_SPEED[species],
    0.3,
    tick,
    dtSec,
    state.nav,
  );
}

/** Replace the legacy enemies system: local needs, grazing, hunting, births. */
export const lifeAnimalSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const runtime = getLifeRuntime(world);
  if (!runtime) return;
  const map = runtime.map;
  const dtSec = ctx.dtMs / 1000;
  const walls = defaultSpaceWalls(world);

  // Per-tick herd frame: centroid of living members and shared roam/forage
  // target refresh (herbivores relocate when the current patch is depleted).
  const herdCenters = new Map<string, Vec2>();
  for (const herd of runtime.herds.values()) {
    if (herd.members.size === 0) continue;
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (const memberEid of herd.members) {
      const memberTransform = world.getTransform(memberEid);
      if (!memberTransform || memberTransform.space !== DEFAULT_SPACE) continue;
      sx += memberTransform.x;
      sy += memberTransform.y;
      count += 1;
    }
    if (count > 0) {
      herdCenters.set(herd.id, { x: sx / count, y: sy / count });
    }
    if (herd.targetEid !== null && tick > herd.targetUntilTick) {
      herd.targetEid = null;
      herd.targetUntilTick = 0;
    }
    if (shouldRefreshHerdRoam(world, runtime, herd, tick)) {
      refreshHerdRoam(world, runtime, herd, tick);
    }
  }

  const eids = [...runtime.animals.keys()];
  for (const eid of eids) {
    if (!world.hasEntity(eid)) {
      cleanupAnimalRuntime(runtime, eid);
      continue;
    }
    const creature = world.getComponent(eid, LifeCreature);
    const transform = world.getTransform(eid);
    if (!creature || !transform || transform.space !== DEFAULT_SPACE) {
      if (!creature) cleanupAnimalRuntime(runtime, eid);
      continue;
    }
    const species = creature.species;
    const state = runtime.animals.get(eid);
    if (!state) continue;
    const herdId = state.herdId;
    const herd = runtime.herds.get(herdId) ?? null;
    const herdCenter =
      herd !== null
        ? (herdCenters.get(herd.id) ?? { x: herd.homeX, y: herd.homeY })
        : null;
    let health = world.getComponent(eid, Health);
    if (!health) {
      health = { current: ENEMY_DEFS[species].health, max: ENEMY_DEFS[species].health };
      world.setComponent(eid, Health, health);
    }
    if (health.current <= 0) {
      killWildAnimal(ctx, runtime, eid, species, "injury", transform.x, transform.y);
      continue;
    }

    let energy = clamp(creature.energy - ANIMAL_ENERGY_DECAY_PER_SEC[species] * dtSec, 0, 100);
    let water = clamp(creature.water - ANIMAL_WATER_DECAY_PER_SEC[species] * dtSec, 0, 100);
    let cooldownUntilTick = creature.cooldownUntilTick;
    let ageTicks = creature.ageTicks + 1;
    let x = transform.x;
    let y = transform.y;

    if (ageTicks > ANIMAL_MAX_AGE_TICKS[species]) {
      killWildAnimal(ctx, runtime, eid, species, "old_age", x, y);
      continue;
    }
    if (energy <= 0 || water <= 0) {
      const damage = ((energy <= 0 ? 1.0 : 0) + (water <= 0 ? 1.5 : 0)) * dtSec;
      const nextHealth = Math.max(0, health.current - damage);
      if (nextHealth <= 0) {
        const cause = water <= 0 ? "dehydration" : "starvation";
        killWildAnimal(ctx, runtime, eid, species, cause, x, y);
        continue;
      }
      if (nextHealth !== health.current) {
        world.setComponent(eid, Health, { current: nextHealth, max: health.max });
        health = { current: nextHealth, max: health.max };
      }
    }

    if ((tick + eid) % 2 === 0) {
      const dtAI = dtSec * 2;
      if (species === "wolf") {
        let targetState =
          state.targetEid !== null ? runtime.animals.get(state.targetEid) : undefined;
        if (
          targetState &&
          (targetState.species === "wolf" ||
            !world.hasEntity(targetState.eid) ||
            !world.getComponent(targetState.eid, LifeCreature))
        ) {
          state.targetEid = null;
          targetState = undefined;
        }
        // Severe thirst overrides hunting so wolves do not chase forever.
        if (targetState && water < 20) {
          state.targetEid = null;
          targetState = undefined;
        }
        // Pack hunting: pack members converge on the shared quarry selected
        // by any hungry member; the pack target expires if stale or dead.
        let packTarget: LifeAnimalRuntime | undefined;
        if (herd !== null && herd.targetEid !== null) {
          const candidate = runtime.animals.get(herd.targetEid);
          if (
            candidate &&
            candidate.eid !== eid &&
            candidate.species !== "wolf" &&
            world.hasEntity(candidate.eid) &&
            (world.getComponent(candidate.eid, Health)?.current ?? 0) > 0
          ) {
            packTarget = candidate;
          } else {
            herd.targetEid = null;
            herd.targetUntilTick = 0;
          }
        }
        const herdHuntReady = herd === null || tick >= herd.huntReadyTick;
        if (!targetState && water >= 20 && herdHuntReady) {
          let nearestPrey: LifeAnimalRuntime | null = null;
          if (energy < 68) {
            nearestPrey = findNearestPreyForWolf(runtime, world, eid, x, y, 24);
            // No local prey: follow the hunger drive island-wide so a pack
            // whose territory drifts from prey herds does not starve.
            if (!nearestPrey) {
              nearestPrey = findNearestPreyForWolf(
                runtime,
                world,
                eid,
                x,
                y,
                Number.POSITIVE_INFINITY,
              );
            }
          }
          if (nearestPrey !== null) {
            let usePackTarget = false;
            if (packTarget) {
              const packTransform = world.getTransform(packTarget.eid);
              const nearestTransform = world.getTransform(nearestPrey.eid);
              if (packTransform && nearestTransform) {
                const packDist = Math.hypot(packTransform.x - x, packTransform.y - y);
                const nearestDist = Math.hypot(nearestTransform.x - x, nearestTransform.y - y);
                usePackTarget = packDist <= nearestDist + 4;
              }
            }
            if (usePackTarget && packTarget) {
              targetState = packTarget;
              state.targetEid = packTarget.eid;
            } else {
              targetState = nearestPrey;
              state.targetEid = nearestPrey.eid;
              if (herd !== null && herd.targetEid === null) {
                herd.targetEid = nearestPrey.eid;
                herd.targetUntilTick = tick + 700;
              }
            }
          } else if (packTarget) {
            targetState = packTarget;
            state.targetEid = packTarget.eid;
          }
        }
        if (targetState) {
          state.behavior = "hunt";
          const preyTransform = world.getTransform(targetState.eid);
          const preyHealth = world.getComponent(targetState.eid, Health);
          if (preyTransform && preyHealth && preyHealth.current > 0) {
            const dist = Math.hypot(preyTransform.x - x, preyTransform.y - y);
            if (dist <= 1.7) {
              if (tick >= state.attackReadyTick) {
                state.attackReadyTick = tick + 15;
                const damage = 8;
                const nextPreyHealth = Math.max(0, preyHealth.current - damage);
                world.setComponent(targetState.eid, Health, {
                  current: nextPreyHealth,
                  max: preyHealth.max,
                });
                if (nextPreyHealth <= 0) {
                  const preyX = preyTransform.x;
                  const preyY = preyTransform.y;
                  const preySpecies = targetState.species;
                  if (world.hasEntity(targetState.eid)) world.destroyEntity(targetState.eid);
                  cleanupAnimalRuntime(runtime, targetState.eid);
                  if (herd !== null) {
                    if (herd.targetEid === targetState.eid) {
                      herd.targetEid = null;
                      herd.targetUntilTick = 0;
                    }
                    herd.huntReadyTick = tick + 520;
                    // Pack feeding: nearby packmates share the kill so one
                    // successful hunt feeds the group and limits overhunting.
                    for (const memberEid of herd.members) {
                      if (memberEid === eid) continue;
                      if (!world.hasEntity(memberEid)) continue;
                      const memberComp = world.getComponent(memberEid, LifeCreature);
                      if (!memberComp) continue;
                      world.setComponent(memberEid, LifeCreature, {
                        ...memberComp,
                        energy: round1(clamp(memberComp.energy + 20, 0, 100)),
                      });
                    }
                  }
                  runtime.stats.animalDeaths[preySpecies] =
                    (runtime.stats.animalDeaths[preySpecies] ?? 0) + 1;
                  runtime.stats.animalPredation += 1;
                  emitLifeEvent(ctx, {
                    kind: "predation",
                    entityId: targetState.eid,
                    species: preySpecies,
                    by: eid,
                    byName: "狼",
                    x: preyX,
                    y: preyY,
                    text: `狼捕食了${animalSpeciesLabel(preySpecies)}`,
                  });
                  energy = Math.min(100, energy + 35);
                  state.targetEid = null;
                }
              }
            } else {
              moveTowardPoint(
                world,
                map,
                walls,
                eid,
                preyTransform.x,
                preyTransform.y,
                3.9,
                1.4,
                tick,
                dtAI,
                state.nav,
              );
              const movedTransform = world.getTransform(eid);
              if (movedTransform) {
                x = movedTransform.x;
                y = movedTransform.y;
              }
            }
          } else {
            state.targetEid = null;
          }
        } else if (water < 55) {
          if (isNearWaterAtTick(map, x, y, ISLAND_LIFE_WATER_ACCESS_RANGE, tick)) {
            water = 100;
            runtime.stats.animalDrinks += 1;
            state.behavior = "drink";
          } else {
            const target = waterAccessTarget(runtime, x, y);
            state.behavior = "drink";
            moveTowardPoint(
              world,
              map,
              walls,
              eid,
              target.x,
              target.y,
              2.8,
              ISLAND_LIFE_WATER_STOP_RANGE,
              tick,
              dtAI,
              state.nav,
            );
            const movedTransform = world.getTransform(eid);
            if (movedTransform) {
              x = movedTransform.x;
              y = movedTransform.y;
            }
          }
        } else {
          animalWanderStep(
            world,
            runtime,
            state,
            eid,
            x,
            y,
            species,
            tick,
            dtAI,
            walls,
            herd,
            herdCenter,
          );
          const movedTransform = world.getTransform(eid);
          if (movedTransform) {
            x = movedTransform.x;
            y = movedTransform.y;
          }
        }
      } else if (species === "rabbit" || species === "boar") {
        let detectedThreat: { x: number; y: number } | null = null;
        let threatDist = Infinity;
        const wolfRadius = ANIMAL_THREAT_WOLF_RADIUS[species];
        for (const other of runtime.animals.values()) {
          if (other.species !== "wolf" || other.eid === eid) continue;
          const otherTransform = world.getTransform(other.eid);
          if (!otherTransform) continue;
          const dist = Math.hypot(otherTransform.x - x, otherTransform.y - y);
          if (dist <= wolfRadius && dist < threatDist) {
            detectedThreat = { x: otherTransform.x, y: otherTransform.y };
            threatDist = dist;
          }
        }
        const hunterRadius = ANIMAL_THREAT_HUNTER_RADIUS[species];
        for (const npc of runtime.npcs) {
          if (npc.dead) continue;
          const agentComp = world.getComponent(npc.eid, LifeAgent);
          if (!agentComp || agentComp.action !== "hunting") continue;
          const npcTransform = world.getTransform(npc.eid);
          if (!npcTransform) continue;
          const dist = Math.hypot(npcTransform.x - x, npcTransform.y - y);
          if (dist <= hunterRadius && dist < threatDist) {
            detectedThreat = { x: npcTransform.x, y: npcTransform.y };
            threatDist = dist;
          }
        }
        let threat: { x: number; y: number } | null = detectedThreat;
        // Herd alarm: one member spotting danger makes the group bolt together.
        // Reacting to an existing alarm never refreshes it (prevents panic loops).
        if (herd !== null && herd.alertUntilTick >= tick) {
          const alertDist = Math.hypot(x - herd.alertX, y - herd.alertY);
          if (alertDist <= ANIMAL_HERD_ALERT_RADIUS[species] && alertDist < threatDist) {
            threat = { x: herd.alertX, y: herd.alertY };
            threatDist = alertDist;
          }
        }
        if (threat !== null) {
          if (herd !== null && detectedThreat !== null) {
            herd.alertX = detectedThreat.x;
            herd.alertY = detectedThreat.y;
            herd.alertUntilTick = Math.max(herd.alertUntilTick, tick + 70);
          }
          state.behavior = "flee";
          const dx = x - threat.x;
          const dy = y - threat.y;
          const len = Math.hypot(dx, dy);
          const ux = len > 0 ? dx / len : 1;
          const uy = len > 0 ? dy / len : 0;
          const step = ANIMAL_SPEED[species] * dtAI;
          const moved = moveWithEntityCollision(
            world,
            eid,
            DEFAULT_SPACE,
            map,
            x,
            y,
            ux * step,
            uy * step,
            PLAYER_RADIUS,
            tick,
            walls,
          );
          if (moved.x !== x || moved.y !== y) {
            world.updateTransform(eid, { x: moved.x, y: moved.y });
            x = moved.x;
            y = moved.y;
          }
        } else if (water < 55) {
          if (isNearWaterAtTick(map, x, y, ISLAND_LIFE_WATER_ACCESS_RANGE, tick)) {
            water = 100;
            runtime.stats.animalDrinks += 1;
            state.behavior = "drink";
          } else {
            const target = waterAccessTarget(runtime, x, y);
            state.behavior = "drink";
            moveTowardPoint(
              world,
              map,
              walls,
              eid,
              target.x,
              target.y,
              ANIMAL_SPEED[species],
              ISLAND_LIFE_WATER_STOP_RANGE,
              tick,
              dtAI,
              state.nav,
            );
            const movedTransform = world.getTransform(eid);
            if (movedTransform) {
              x = movedTransform.x;
              y = movedTransform.y;
            }
          }
        } else if (
          herd !== null &&
          herdCenter !== null &&
          Math.hypot(x - herdCenter.x, y - herdCenter.y) >
            ANIMAL_HERD_COHESION_RADIUS[species]
        ) {
          // Stragglers regroup with the herd instead of grazing alone far away.
          animalWanderStep(
            world,
            runtime,
            state,
            eid,
            x,
            y,
            species,
            tick,
            dtAI,
            walls,
            herd,
            herdCenter,
          );
          const movedTransform = world.getTransform(eid);
          if (movedTransform) {
            x = movedTransform.x;
            y = movedTransform.y;
          }
        } else if (energy < 92) {
          const ecology = getLifeEcology(world, runtime);
          const cell = lifeCellIndexForPosition(map, x, y);
          const grass = ecology?.grass[cell] ?? 0;
          if (grass > 0.4) {
            const took = consumeGrassAt(
              world,
              runtime,
              x,
              y,
              ISLAND_LIFE_GRAZE_RATE_PER_SEC * dtAI,
            );
            if (took > 0) {
              energy = Math.min(100, energy + took * 7);
              runtime.stats.animalGrazes += 1;
              state.behavior = "graze";
            }
          } else {
            animalWanderStep(
              world,
              runtime,
              state,
              eid,
              x,
              y,
              species,
              tick,
              dtAI,
              walls,
              herd,
              herdCenter,
            );
            const movedTransform = world.getTransform(eid);
            if (movedTransform) {
              x = movedTransform.x;
              y = movedTransform.y;
            }
          }
        } else {
          animalWanderStep(
            world,
            runtime,
            state,
            eid,
            x,
            y,
            species,
            tick,
            dtAI,
            walls,
            herd,
            herdCenter,
          );
          const movedTransform = world.getTransform(eid);
          if (movedTransform) {
            x = movedTransform.x;
            y = movedTransform.y;
          }
        }
      }
      if (tick >= state.nextReproTick && world.hasEntity(eid)) {
        cooldownUntilTick = tryAnimalBirth(
          ctx,
          runtime,
          state,
          eid,
          species,
          { ...creature, energy, water, ageTicks, cooldownUntilTick, herdId },
          x,
          y,
          energy,
          water,
          cooldownUntilTick,
          tick,
        );
      }
    }

    if (!world.hasEntity(eid)) continue;
    world.setComponent(eid, LifeCreature, {
      species,
      energy: clampStat(energy),
      water: clampStat(water),
      sex: creature.sex,
      ageTicks,
      cooldownUntilTick,
      herdId,
    });
  }
  persistLifeStats(world, runtime);
};

// ---------------------------------------------------------------------------
// Settlement aggregation (clusters of campfires/shelters + member assignment)
// ---------------------------------------------------------------------------

const LIFE_TOOL_ITEM_IDS: ReadonlySet<string> = new Set([
  "spear",
  "fishing_rod",
  "axe",
  "pickaxe",
  "iron_axe",
  "iron_spear",
]);
const LIFE_FOOD_ITEM_IDS: ReadonlySet<string> = new Set([
  "berry",
  "raw_meat",
  "raw_fish",
  "cooked_meat",
  "cooked_fish",
]);

interface LifeStructureInfo {
  eid: EntityId;
  kind: "campfire" | "shelter" | "storehouse" | "workshop";
  x: number;
  y: number;
  lit: boolean;
  capacity: number;
  storage: LifeStorageComponent | null;
}

interface LifeStructureCluster {
  structures: LifeStructureInfo[];
  x: number;
  y: number;
  minEid: EntityId;
}

/**
 * Persisted-compatible metrics snapshot derived only from LifeSettlement
 * fields. It intentionally does not include live member needs; runtime restore
 * recomputes real needs/tools/food from restored LifeAgent/Inventory components
 * (computeRestoredSettlementMetrics) instead of gating on these placeholders.
 */
export function lifeSettlementMetricsFromSaved(settlement: LifeSettlement): LifeSettlementMetrics {
  const members = Math.max(0, settlement.members);
  return {
    members,
    campfires: settlement.campfires,
    litCampfires: settlement.litCampfires,
    shelters: settlement.shelters,
    shelterCapacity: settlement.shelterCapacity,
    storehouses: settlement.storehouses,
    storageCapacity: settlement.storageCapacity,
    storageFood: settlement.storageFood,
    storageWood: settlement.storageWood,
    storageStone: settlement.storageStone,
    workshops: settlement.workshops,
    crops: settlement.crops,
    tools: settlement.tools,
    foodUnits: settlement.foodUnits,
    foodDays:
      Math.round(
        (settlement.foodUnits /
          Math.max(1, members * LIFE_SETTLEMENT_FOOD_UNITS_PER_MEMBER_DAY)) *
          100,
      ) / 100,
    avgHunger: 100,
    avgThirst: 100,
    avgWarmth: 100,
    avgHealth: 100,
    criticalNeeds: 0,
    structures:
      settlement.campfires +
      settlement.shelters +
      settlement.storehouses +
      settlement.workshops,
  };
}

function collectLifeStructures(world: World): LifeStructureInfo[] {
  const out: LifeStructureInfo[] = [];
  const eids: EntityId[] = [];
  for (const eid of world.findByKind("campfire")) eids.push(eid);
  for (const eid of world.findByKind("shelter")) eids.push(eid);
  for (const eid of world.findByKind("storehouse")) eids.push(eid);
  for (const eid of world.findByKind("workshop")) eids.push(eid);
  eids.sort((a, b) => a - b);
  for (const eid of eids) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const kind = world.getKind(eid);
    if (kind === "campfire") {
      const fire = world.getComponent(eid, Campfire);
      out.push({
        eid,
        kind: "campfire",
        x: transform.x,
        y: transform.y,
        lit: fire?.lit === true,
        capacity: 0,
        storage: null,
      });
    } else if (kind === "shelter") {
      const shelter = world.getComponent(eid, LifeShelter);
      out.push({
        eid,
        kind: "shelter",
        x: transform.x,
        y: transform.y,
        lit: false,
        capacity: shelter?.capacity ?? LIFE_SHELTER_CAPACITY,
        storage: null,
      });
    } else if (kind === "storehouse") {
      const storage = world.getComponent(eid, LifeStorage);
      out.push({
        eid,
        kind: "storehouse",
        x: transform.x,
        y: transform.y,
        lit: false,
        capacity: 0,
        storage: storage !== undefined ? { capacity: storage.capacity, stock: { ...storage.stock } } : null,
      });
    } else if (kind === "workshop") {
      out.push({
        eid,
        kind: "workshop",
        x: transform.x,
        y: transform.y,
        lit: false,
        capacity: 0,
        storage: null,
      });
    }
  }
  return out;
}

function clusterLifeStructures(
  structures: readonly LifeStructureInfo[],
): LifeStructureCluster[] {
  const n = structures.length;
  if (n === 0) return [];
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (index: number): number => {
    let cursor = index;
    while (parent[cursor] !== cursor) cursor = parent[cursor]!;
    let node = index;
    while (parent[node] !== node) {
      const next = parent[node]!;
      parent[node] = cursor;
      node = next;
    }
    return cursor;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };
  const linkSq = LIFE_SETTLEMENT_LINK_RADIUS * LIFE_SETTLEMENT_LINK_RADIUS;
  for (let i = 0; i < n; i += 1) {
    const a = structures[i]!;
    for (let j = i + 1; j < n; j += 1) {
      const b = structures[j]!;
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      if (dx * dx + dy * dy <= linkSq) union(i, j);
    }
  }
  const mergeSq = LIFE_SETTLEMENT_MERGE_RADIUS * LIFE_SETTLEMENT_MERGE_RADIUS;
  for (;;) {
    const groups = new Map<number, number[]>();
    for (let i = 0; i < n; i += 1) {
      const root = find(i);
      let group = groups.get(root);
      if (!group) {
        group = [];
        groups.set(root, group);
      }
      group.push(i);
    }
    const ordered = [...groups.entries()].sort((a, b) => a[0] - b[0]);
    const centroids = ordered.map(([root, indices]) => {
      let sx = 0;
      let sy = 0;
      for (const idx of indices) {
        sx += structures[idx]!.x;
        sy += structures[idx]!.y;
      }
      return { root, indices, x: sx / indices.length, y: sy / indices.length };
    });
    let merged = false;
    outer: for (let i = 0; i < centroids.length; i += 1) {
      for (let j = i + 1; j < centroids.length; j += 1) {
        const dx = centroids[i]!.x - centroids[j]!.x;
        const dy = centroids[i]!.y - centroids[j]!.y;
        if (dx * dx + dy * dy <= mergeSq) {
          union(centroids[i]!.indices[0]!, centroids[j]!.indices[0]!);
          merged = true;
          break outer;
        }
      }
    }
    if (!merged) break;
  }
  const finalGroups = new Map<number, LifeStructureInfo[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    let group = finalGroups.get(root);
    if (!group) {
      group = [];
      finalGroups.set(root, group);
    }
    group.push(structures[i]!);
  }
  const clusters: LifeStructureCluster[] = [];
  for (const group of finalGroups.values()) {
    group.sort((a, b) => a.eid - b.eid);
    let sx = 0;
    let sy = 0;
    for (const structure of group) {
      sx += structure.x;
      sy += structure.y;
    }
    clusters.push({
      structures: group,
      x: round2(sx / group.length),
      y: round2(sy / group.length),
      minEid: group[0]!.eid,
    });
  }
  clusters.sort((a, b) => a.minEid - b.minEid);
  return clusters;
}

function settlementNumericId(id: string): number {
  const match = /^settlement-(\d+)$/.exec(id);
  if (!match) return Number.MAX_SAFE_INTEGER;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function compareSettlementIds(a: string, b: string): number {
  const na = settlementNumericId(a);
  const nb = settlementNumericId(b);
  if (na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

type LifeSettlementMemberMetrics = Pick<
  LifeSettlementMetrics,
  | "members"
  | "tools"
  | "foodUnits"
  | "foodDays"
  | "avgHunger"
  | "avgThirst"
  | "avgWarmth"
  | "avgHealth"
  | "criticalNeeds"
>;

function computeLifeSettlementMemberMetrics(
  world: World,
  members: readonly EntityId[],
): LifeSettlementMemberMetrics {
  let tools = 0;
  let foodUnits = 0;
  let sumHunger = 0;
  let sumThirst = 0;
  let sumWarmth = 0;
  let sumHealth = 0;
  let criticalNeeds = 0;
  let counted = 0;
  for (const eid of members) {
    const agent = world.getComponent(eid, LifeAgent);
    if (!agent) continue;
    counted += 1;
    sumHunger += agent.hunger;
    sumThirst += agent.thirst;
    sumWarmth += agent.warmth;
    sumHealth += agent.health;
    if (
      agent.hunger < 20 ||
      agent.thirst < 20 ||
      agent.warmth < 20 ||
      agent.health < 35
    ) {
      criticalNeeds += 1;
    }
    const inv = world.getComponent(eid, Inventory);
    if (!inv) continue;
    for (const slot of inv.slots) {
      if (!slot || slot.count <= 0) continue;
      if (LIFE_TOOL_ITEM_IDS.has(slot.itemId)) tools += slot.count;
      else if (LIFE_FOOD_ITEM_IDS.has(slot.itemId)) foodUnits += slot.count;
    }
  }
  const membersCount = counted;
  const avg = (sum: number): number =>
    membersCount > 0 ? Math.round((sum / membersCount) * 10) / 10 : 0;
  return {
    members: membersCount,
    tools,
    foodUnits,
    foodDays:
      Math.round(
        (foodUnits /
          Math.max(1, membersCount * LIFE_SETTLEMENT_FOOD_UNITS_PER_MEMBER_DAY)) *
          100,
      ) / 100,
    avgHunger: avg(sumHunger),
    avgThirst: avg(sumThirst),
    avgWarmth: avg(sumWarmth),
    avgHealth: avg(sumHealth),
    criticalNeeds,
  };
}

interface LifeSettlementCropCenter {
  id: string;
  x: number;
  y: number;
}

/**
 * A crop belongs to the nearest settlement center when that center is within
 * LIFE_SETTLEMENT_CROP_RADIUS; ties resolve deterministically by settlement
 * id so two nearby settlements never both claim the same plot.
 */
function settlementCropOwnerId(
  centers: readonly LifeSettlementCropCenter[],
  x: number,
  y: number,
): string | null {
  let bestId: string | null = null;
  let bestDist = Infinity;
  let tied = false;
  for (const center of centers) {
    const dist = Math.hypot(x - center.x, y - center.y);
    if (bestId === null || dist < bestDist - 1e-9) {
      bestId = center.id;
      bestDist = dist;
      tied = false;
    } else if (Math.abs(dist - bestDist) <= 1e-9) {
      tied = true;
    }
  }
  if (bestId === null || tied || bestDist > LIFE_SETTLEMENT_CROP_RADIUS) return null;
  return bestId;
}

function countOwnedCropsForSettlement(
  world: World,
  centers: readonly LifeSettlementCropCenter[],
  settlement: LifeSettlementCropCenter,
): { total: number; ready: number } {
  let total = 0;
  let ready = 0;
  for (const eid of world.findByKind("crop")) {
    if (!world.hasEntity(eid)) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    if (settlementCropOwnerId(centers, transform.x, transform.y) !== settlement.id) continue;
    total += 1;
    if (world.getComponent(eid, Crop)?.ready === true) ready += 1;
  }
  return { total, ready };
}

interface LifeStructureSummary {
  campfires: number;
  litCampfires: number;
  shelters: number;
  shelterCapacity: number;
  storehouses: number;
  storageCapacity: number;
  storageFood: number;
  storageWood: number;
  storageStone: number;
  workshops: number;
}

function summarizeLifeStructures(
  structures: readonly LifeStructureInfo[],
): LifeStructureSummary {
  let campfires = 0;
  let litCampfires = 0;
  let shelters = 0;
  let shelterCapacity = 0;
  let storehouses = 0;
  let storageCapacity = 0;
  let storageFood = 0;
  let storageWood = 0;
  let storageStone = 0;
  let workshops = 0;
  for (const structure of structures) {
    if (structure.kind === "campfire") {
      campfires += 1;
      if (structure.lit) litCampfires += 1;
    } else if (structure.kind === "shelter") {
      shelters += 1;
      shelterCapacity += structure.capacity;
    } else if (structure.kind === "storehouse") {
      storehouses += 1;
      if (structure.storage) {
        storageCapacity += structure.storage.capacity;
        storageFood += lifeStorageFoodTotal(structure.storage);
        storageWood += structure.storage.stock.wood;
        storageStone += structure.storage.stock.stone;
      }
    } else {
      workshops += 1;
    }
  }
  return {
    campfires,
    litCampfires,
    shelters,
    shelterCapacity,
    storehouses,
    storageCapacity,
    storageFood,
    storageWood,
    storageStone,
    workshops,
  };
}

function computeLifeSettlementMetrics(
  world: World,
  members: readonly EntityId[],
  structures: readonly LifeStructureInfo[],
  crops: number,
): LifeSettlementMetrics {
  const structureSummary = summarizeLifeStructures(structures);
  const memberMetrics = computeLifeSettlementMemberMetrics(world, members);
  const foodUnits = memberMetrics.foodUnits + structureSummary.storageFood;
  const foodDays =
    Math.round(
      (foodUnits /
        Math.max(1, memberMetrics.members * LIFE_SETTLEMENT_FOOD_UNITS_PER_MEMBER_DAY)) *
        100,
    ) / 100;
  return {
    ...memberMetrics,
    ...structureSummary,
    foodUnits,
    foodDays,
    crops,
    structures:
      structureSummary.campfires +
      structureSummary.shelters +
      structureSummary.storehouses +
      structureSummary.workshops,
  };
}

interface LifeSettlementReconciliation {
  structureEids: Map<string, Set<EntityId>>;
  metrics: Map<string, LifeSettlementMetrics>;
  settlements: LifeSettlement[];
}

/**
 * Deterministically rebuild facility ownership, storage/facility/crop metrics
 * and recomputed settlement aggregate fields from the live world. Used both
 * before the first cadence after restore and when reconciling restored
 * snapshots so stale saved aggregates never leak between settlements.
 */
function reconcileLifeSettlementsFromWorld(
  world: World,
  persistedSettlements: readonly LifeSettlement[],
): LifeSettlementReconciliation {
  const structures = collectLifeStructures(world);
  const clusters = clusterLifeStructures(structures);
  const structureByEid = new Map<EntityId, LifeStructureInfo>();
  for (const structure of structures) structureByEid.set(structure.eid, structure);
  const structureEids = new Map<string, Set<EntityId>>();
  for (const settlement of persistedSettlements) {
    structureEids.set(settlement.id, new Set<EntityId>());
  }
  const assignedClusters = new Set<number>();
  for (let i = 0; i < clusters.length; i += 1) {
    const cluster = clusters[i]!;
    const matches: LifeSettlement[] = [];
    for (const settlement of persistedSettlements) {
      if (
        settlement.campfires +
          settlement.shelters +
          settlement.storehouses +
          settlement.workshops <=
        0
      ) {
        continue;
      }
      const dist = Math.hypot(cluster.x - settlement.x, cluster.y - settlement.y);
      if (dist > LIFE_SETTLEMENT_MATCH_RADIUS) continue;
      matches.push(settlement);
    }
    if (matches.length === 0) continue;
    if (matches.length === 1) {
      const owned = structureEids.get(matches[0]!.id)!;
      for (const structure of cluster.structures) owned.add(structure.eid);
    } else {
      // A cluster can span multiple persisted settlements (e.g. snapshot saved
      // after a bridge structure triggered a pending merge). Keep each old id
      // attached to its nearest structures so the next cadence performs the
      // normal merge + absorbedId event instead of creating a zero-structure ghost.
      matches.sort((a, b) => compareSettlementIds(a.id, b.id));
      for (const structure of cluster.structures) {
        let bestSettlement: LifeSettlement = matches[0]!;
        let bestDist = Infinity;
        for (const settlement of matches) {
          const dist = Math.hypot(structure.x - settlement.x, structure.y - settlement.y);
          if (
            dist < bestDist - 1e-9 ||
            (Math.abs(dist - bestDist) <= 1e-9 &&
              compareSettlementIds(settlement.id, bestSettlement.id) < 0)
          ) {
            bestSettlement = settlement;
            bestDist = dist;
          }
        }
        structureEids.get(bestSettlement.id)!.add(structure.eid);
      }
    }
    assignedClusters.add(i);
  }
  // Stale/tampered saved facility counts can be zero even though the cluster
  // still exists; attach such leftover clusters to the nearest still-unowned
  // persisted settlement so restored aggregates recompute from real entities.
  for (let i = 0; i < clusters.length; i += 1) {
    if (assignedClusters.has(i)) continue;
    const cluster = clusters[i]!;
    let best: LifeSettlement | null = null;
    let bestDist = Infinity;
    for (const settlement of persistedSettlements) {
      if (structureEids.get(settlement.id)!.size > 0) continue;
      const dist = Math.hypot(cluster.x - settlement.x, cluster.y - settlement.y);
      if (dist > LIFE_SETTLEMENT_MATCH_RADIUS) continue;
      if (
        best === null ||
        dist < bestDist - 1e-9 ||
        (Math.abs(dist - bestDist) <= 1e-9 &&
          compareSettlementIds(settlement.id, best.id) < 0)
      ) {
        best = settlement;
        bestDist = dist;
      }
    }
    if (best === null) continue;
    const owned = structureEids.get(best.id)!;
    for (const structure of cluster.structures) owned.add(structure.eid);
  }
  const centers: LifeSettlementCropCenter[] = persistedSettlements.map((settlement) => ({
    id: settlement.id,
    x: settlement.x,
    y: settlement.y,
  }));
  const membersBySettlement = new Map<string, EntityId[]>();
  for (const settlement of persistedSettlements) {
    membersBySettlement.set(settlement.id, []);
  }
  for (const eid of world.query(LifeAgent)) {
    if (!world.hasEntity(eid)) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const agent = world.getComponent(eid, LifeAgent);
    if (typeof agent?.settlementId !== "string") continue;
    membersBySettlement.get(agent.settlementId)?.push(eid);
  }
  const metrics = new Map<string, LifeSettlementMetrics>();
  const updatedSettlements: LifeSettlement[] = [];
  for (const settlement of persistedSettlements) {
    const ownedEids = structureEids.get(settlement.id)!;
    const ownedStructures: LifeStructureInfo[] = [];
    for (const eid of ownedEids) {
      const info = structureByEid.get(eid);
      if (info !== undefined) ownedStructures.push(info);
    }
    const crops = countOwnedCropsForSettlement(world, centers, {
      id: settlement.id,
      x: settlement.x,
      y: settlement.y,
    }).total;
    const computed = computeLifeSettlementMetrics(
      world,
      membersBySettlement.get(settlement.id) ?? [],
      ownedStructures,
      crops,
    );
    metrics.set(settlement.id, computed);
    updatedSettlements.push({
      ...settlement,
      campfires: computed.campfires,
      litCampfires: computed.litCampfires,
      shelters: computed.shelters,
      shelterCapacity: computed.shelterCapacity,
      storehouses: computed.storehouses,
      storageCapacity: computed.storageCapacity,
      storageFood: computed.storageFood,
      storageWood: computed.storageWood,
      storageStone: computed.storageStone,
      workshops: computed.workshops,
      crops: computed.crops,
      foodUnits: computed.foodUnits,
    });
  }
  return { structureEids, metrics, settlements: updatedSettlements };
}

function reconcileRestoredLifeSettlements(
  world: World,
  worldEid: EntityId,
): LifeSettlementReconciliation | null {
  const component = world.getComponent(worldEid, LifeSettlements);
  if (!component) return null;
  return reconcileLifeSettlementsFromWorld(world, component.settlements);
}

interface LifeSettlementCandidate {
  tempId: string;
  x: number;
  y: number;
  structures: LifeStructureInfo[];
  kept: LifeSettlement | null;
  mergedOld: LifeSettlement[];
  isNew: boolean;
  isRegressing: boolean;
  members: EntityId[];
  metrics?: LifeSettlementMetrics;
  finalId?: string;
  finalStage?: LifeStage;
}

/**
 * Deterministic settlement aggregation:
 *  - clusters campfires/shelters into connected components (LINK/MERGE), and
 *    retains prior settlements whose structures all vanished as zero-structure
 *    regressing candidates until hysteresis lowers them to survival;
 *  - matches old settlements to clusters by previous structure-id overlap
 *    (runtime), falling back to center proximity: when an old settlement splits
 *    across clusters one keeps its id and the other becomes a new settlement;
 *    when clusters merge the min id survives and absorbs the rest;
 *  - assigns every islander to the nearest settlement within JOIN_RADIUS, or
 *    keeps existing membership only within bounded STAY_RADIUS when its
 *    settlement is still the nearest one; otherwise unaffiliated survival;
 *  - evaluates stages with hysteresis, dissolves only after survival with no
 *    structures and emits settlement/stage events (merged includes absorbedId).
 */
function updateLifeSettlements(ctx: GameContext, runtime: LifeRuntime): void {
  const world = ctx.world;
  const tick = ctx.tick;
  const worldEid = runtime.worldEid;
  const persisted = world.getComponent(worldEid, LifeSettlements) ?? {
    settlements: [],
    nextId: 1,
  };
  const oldSettlements = persisted.settlements
    .slice()
    .sort((a, b) => compareSettlementIds(a.id, b.id));
  const structures = collectLifeStructures(world);
  const clusters = clusterLifeStructures(structures);
  const nextId = { value: Math.max(1, persisted.nextId) };

  const clusterOldMatches: LifeSettlement[][] = clusters.map(() => []);
  const clusterEidSets = clusters.map(
    (cluster) => new Set<EntityId>(cluster.structures.map((structure) => structure.eid)),
  );
  const matchedOldIds = new Set<string>();
  // Pass 1: structure-id overlap wins; an old settlement's split structures
  // claim exactly one cluster (its best overlap), the other becomes new.
  for (const old of oldSettlements) {
    const oldEids = runtime.settlementStructureEids.get(old.id);
    if (oldEids === undefined || oldEids.size === 0) continue;
    let bestCluster = -1;
    let bestOverlap = 0;
    let bestDist = Infinity;
    for (let i = 0; i < clusters.length; i += 1) {
      const cluster = clusters[i]!;
      const clusterEids = clusterEidSets[i]!;
      let overlap = 0;
      for (const eid of oldEids) {
        if (clusterEids.has(eid)) overlap += 1;
      }
      if (overlap <= 0) continue;
      const dist = Math.hypot(cluster.x - old.x, cluster.y - old.y);
      if (
        overlap > bestOverlap ||
        (overlap === bestOverlap &&
          (dist < bestDist || (dist === bestDist && (bestCluster < 0 || i < bestCluster))))
      ) {
        bestOverlap = overlap;
        bestDist = dist;
        bestCluster = i;
      }
    }
    if (bestCluster >= 0) {
      clusterOldMatches[bestCluster]!.push(old);
      matchedOldIds.add(old.id);
    }
  }
  // Pass 2: restored worlds lack runtime structure ids; fall back to matching
  // unmatched old centers to a nearby cluster within MATCH_RADIUS.
  for (const old of oldSettlements) {
    if (matchedOldIds.has(old.id)) continue;
    // A structure-less settlement must never claim a live structure cluster
    // through the center fallback; it remains a regressing candidate below.
    if (
      old.campfires + old.shelters + old.storehouses + old.workshops <=
      0
    ) {
      continue;
    }
    let bestCluster = -1;
    let bestDist = Infinity;
    for (let i = 0; i < clusters.length; i += 1) {
      const cluster = clusters[i]!;
      const dist = Math.hypot(cluster.x - old.x, cluster.y - old.y);
      if (dist > LIFE_SETTLEMENT_MATCH_RADIUS) continue;
      if (dist < bestDist) {
        bestDist = dist;
        bestCluster = i;
      }
    }
    if (bestCluster >= 0) {
      clusterOldMatches[bestCluster]!.push(old);
      matchedOldIds.add(old.id);
    }
  }

  const candidates: LifeSettlementCandidate[] = clusters.map((cluster, index) => {
    const matches = clusterOldMatches[index]!.slice().sort((a, b) =>
      compareSettlementIds(a.id, b.id),
    );
    const kept = matches[0] ?? null;
    const mergedOld = matches.slice(1);
    return {
      tempId: kept !== null ? kept.id : `__new_${index}`,
      x: cluster.x,
      y: cluster.y,
      structures: cluster.structures,
      kept,
      mergedOld,
      isNew: kept === null,
      isRegressing: false,
      members: [],
    };
  });
  // Prior settlements that lost every structure stay as regressing candidates
  // (not mapped across the map) so regression hysteresis and dissolve events
  // happen instead of immediate deletion.
  for (const old of oldSettlements) {
    if (matchedOldIds.has(old.id)) continue;
    candidates.push({
      tempId: old.id,
      x: old.x,
      y: old.y,
      structures: [],
      kept: old,
      mergedOld: [],
      isNew: false,
      isRegressing: true,
      members: [],
    });
  }

  const oldIdToCandidate = new Map<string, LifeSettlementCandidate>();
  for (const candidate of candidates) {
    if (candidate.kept !== null) oldIdToCandidate.set(candidate.kept.id, candidate);
    for (const old of candidate.mergedOld) oldIdToCandidate.set(old.id, candidate);
  }

  const assignments = new Map<EntityId, LifeSettlementCandidate>();
  for (const state of runtime.npcs) {
    if (state.dead || !world.hasEntity(state.eid)) continue;
    const agent = world.getComponent(state.eid, LifeAgent);
    if (!agent) continue;
    const transform = world.getTransform(state.eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const existing =
      typeof agent.settlementId === "string"
        ? (oldIdToCandidate.get(agent.settlementId) ?? null)
        : null;
    let nearest: LifeSettlementCandidate | null = null;
    let nearestIndex = -1;
    let nearestDist = Infinity;
    let existingDist = Infinity;
    const distances = new Array<number>(candidates.length);
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      const dist = Math.hypot(transform.x - candidate.x, transform.y - candidate.y);
      distances[i] = dist;
      if (candidate === existing) existingDist = dist;
      const closer = dist < nearestDist - 1e-9;
      const tie = Math.abs(dist - nearestDist) <= 1e-9;
      if (
        closer ||
        (tie &&
          (candidate === existing ||
            (nearest !== existing &&
              (nearest === null || i < nearestIndex))))
      ) {
        nearest = candidate;
        nearestIndex = i;
        nearestDist = dist;
      }
    }
    let assigned: LifeSettlementCandidate | null = null;
    if (nearest !== null && nearestDist <= LIFE_SETTLEMENT_JOIN_RADIUS + 1e-9) {
      assigned = nearest;
    } else if (existing !== null && existingDist <= LIFE_SETTLEMENT_STAY_RADIUS + 1e-9) {
      let otherCloser = false;
      for (let i = 0; i < candidates.length; i += 1) {
        if (candidates[i] === existing) continue;
        if (distances[i]! < existingDist - 1e-9) {
          otherCloser = true;
          break;
        }
      }
      if (!otherCloser) assigned = existing;
    }
    if (assigned !== null) {
      assigned.members.push(state.eid);
      assignments.set(state.eid, assigned);
    }
  }

  const settlements: LifeSettlement[] = [];
  const finalSettlementById = new Map<string, LifeSettlement>();
  const metricsUpdates = new Map<string, LifeSettlementMetrics>();
  const persistedCandidates: LifeSettlementCandidate[] = [];
  const candidateCropCenters: LifeSettlementCropCenter[] = candidates.map(
    (candidate) => ({
      id: candidate.tempId,
      x: candidate.x,
      y: candidate.y,
    }),
  );
  for (const candidate of candidates) {
    const cropCount = countOwnedCropsForSettlement(
      world,
      candidateCropCenters,
      { id: candidate.tempId, x: candidate.x, y: candidate.y },
    ).total;
    const metrics = computeLifeSettlementMetrics(
      world,
      candidate.members,
      candidate.structures,
      cropCount,
    );
    candidate.metrics = metrics;
    if (candidate.isNew) {
      const id = `settlement-${nextId.value}`;
      nextId.value += 1;
      candidate.finalId = id;
      const evaluation = evaluateLifeSettlementStage({
        currentStage: "survival",
        metrics,
        stableTicks: 0,
        regressTicks: 0,
        stepTicks: LIFE_SETTLEMENT_STEP_TICKS,
      });
      const settlement: LifeSettlement = {
        id,
        x: candidate.x,
        y: candidate.y,
        stage: evaluation.stage,
        members: metrics.members,
        campfires: metrics.campfires,
        litCampfires: metrics.litCampfires,
        shelters: metrics.shelters,
        shelterCapacity: metrics.shelterCapacity,
        storehouses: metrics.storehouses,
        storageCapacity: metrics.storageCapacity,
        storageFood: metrics.storageFood,
        storageWood: metrics.storageWood,
        storageStone: metrics.storageStone,
        workshops: metrics.workshops,
        crops: metrics.crops,
        tools: metrics.tools,
        foodUnits: metrics.foodUnits,
        stableTicks: evaluation.stableTicks,
        foundedTick: tick,
        stageSinceTick: tick,
      };
      candidate.finalStage = settlement.stage;
      settlements.push(settlement);
      finalSettlementById.set(id, settlement);
      metricsUpdates.set(id, metrics);
      persistedCandidates.push(candidate);
      runtime.settlementRegressTicks.set(id, evaluation.regressTicks);
      runtime.stats.settlementFounded += 1;
      emitLifeEvent(ctx, {
        kind: "settlement",
        phase: "founded",
        settlementId: id,
        x: settlement.x,
        y: settlement.y,
        members: settlement.members,
        stage: settlement.stage,
        text: `${settlement.members}名岛民聚集起来，建立了${LIFE_STAGE_LABELS[settlement.stage]}聚落`,
      });
    } else {
      const kept = candidate.kept!;
      const id = kept.id;
      const previousStage = kept.stage;
      const previousRegress = runtime.settlementRegressTicks.get(kept.id) ?? 0;
      const evaluation = evaluateLifeSettlementStage({
        currentStage: previousStage,
        metrics,
        stableTicks: kept.stableTicks,
        regressTicks: previousRegress,
        stepTicks: LIFE_SETTLEMENT_STEP_TICKS,
      });
      const stageChanged = evaluation.stage !== previousStage;
      const settlement: LifeSettlement = {
        id,
        x: candidate.x,
        y: candidate.y,
        stage: evaluation.stage,
        members: metrics.members,
        campfires: metrics.campfires,
        litCampfires: metrics.litCampfires,
        shelters: metrics.shelters,
        shelterCapacity: metrics.shelterCapacity,
        storehouses: metrics.storehouses,
        storageCapacity: metrics.storageCapacity,
        storageFood: metrics.storageFood,
        storageWood: metrics.storageWood,
        storageStone: metrics.storageStone,
        workshops: metrics.workshops,
        crops: metrics.crops,
        tools: metrics.tools,
        foodUnits: metrics.foodUnits,
        stableTicks: evaluation.stableTicks,
        foundedTick: kept.foundedTick,
        stageSinceTick: stageChanged ? tick : kept.stageSinceTick,
      };
      if (evaluation.advanced || evaluation.regressed) {
        if (evaluation.advanced) runtime.stats.stageAdvanced += 1;
        else runtime.stats.stageRegressed += 1;
        emitLifeEvent(ctx, {
          kind: "stage",
          phase: evaluation.advanced ? "advanced" : "regressed",
          settlementId: id,
          fromStage: previousStage,
          toStage: evaluation.stage,
          members: metrics.members,
          x: settlement.x,
          y: settlement.y,
          text:
            evaluation.advanced
              ? `聚落晋升为${LIFE_STAGE_LABELS[evaluation.stage]}（${metrics.members}人）`
              : `聚落退回${LIFE_STAGE_LABELS[evaluation.stage]}（${metrics.members}人）`,
        });
      }
      if (candidate.structures.length === 0 && evaluation.stage === "survival") {
        // Regression hysteresis has reached survival and no structures remain:
        // dissolve now and unassign members on the final membership pass.
        runtime.settlementRegressTicks.delete(id);
        runtime.stats.settlementDissolved += 1;
        emitLifeEvent(ctx, {
          kind: "settlement",
          phase: "dissolved",
          settlementId: id,
          x: settlement.x,
          y: settlement.y,
          members: metrics.members,
          text: `聚落${id}解散，${metrics.members}名岛民重新独自求生`,
        });
        continue;
      }
      candidate.finalId = id;
      candidate.finalStage = settlement.stage;
      settlements.push(settlement);
      finalSettlementById.set(id, settlement);
      metricsUpdates.set(id, metrics);
      persistedCandidates.push(candidate);
      if (evaluation.regressTicks > 0) runtime.settlementRegressTicks.set(id, evaluation.regressTicks);
      else runtime.settlementRegressTicks.delete(id);
      for (const absorbed of candidate.mergedOld) {
        runtime.settlementRegressTicks.delete(absorbed.id);
        runtime.stats.settlementMerged += 1;
        emitLifeEvent(ctx, {
          kind: "settlement",
          phase: "merged",
          settlementId: id,
          absorbedId: absorbed.id,
          x: settlement.x,
          y: settlement.y,
          members: settlement.members,
          stage: settlement.stage,
          text: `聚落${absorbed.id}并入${id}，${settlement.members}人聚居一处`,
        });
      }
    }
  }

  settlements.sort((a, b) => compareSettlementIds(a.id, b.id));
  runtime.settlementStructureEids.clear();
  for (const candidate of persistedCandidates) {
    runtime.settlementStructureEids.set(
      candidate.finalId!,
      new Set(candidate.structures.map((structure) => structure.eid)),
    );
  }

  // Resolve final membership on every living islander (dissolved candidates
  // have no finalId and therefore become unaffiliated survival).
  for (const state of runtime.npcs) {
    if (state.dead || !world.hasEntity(state.eid)) continue;
    const agent = world.getComponent(state.eid, LifeAgent);
    if (!agent) continue;
    const candidate = assignments.get(state.eid);
    const finalId =
      candidate !== undefined &&
      candidate.finalId !== undefined &&
      finalSettlementById.has(candidate.finalId)
        ? candidate.finalId
        : null;
    const settlement = finalId !== null ? finalSettlementById.get(finalId) : undefined;
    const finalStage: LifeStage = settlement?.stage ?? "survival";
    if (agent.settlementId !== finalId || agent.stage !== finalStage) {
      world.setComponent(state.eid, LifeAgent, {
        ...agent,
        settlementId: finalId,
        stage: finalStage,
      });
    }
  }

  runtime.settlementMetrics.clear();
  for (const [id, metrics] of metricsUpdates) runtime.settlementMetrics.set(id, metrics);
  for (const id of [...runtime.settlementRegressTicks.keys()]) {
    if (!finalSettlementById.has(id)) runtime.settlementRegressTicks.delete(id);
  }
  world.setComponent(worldEid, LifeSettlements, {
    settlements,
    nextId: nextId.value,
  });
}

// ---------------------------------------------------------------------------
// Settlement tasks + stage-based long-term goals
// ---------------------------------------------------------------------------

export function lifeTaskToolTarget(stage: LifeStage): number {
  return LIFE_TASK_TOOL_TARGETS[stage];
}

export function lifeTaskStorageFoodTarget(stage: LifeStage): number {
  return LIFE_TASK_STORAGE_FOOD_TARGETS[stage];
}

function lifeTaskNumericId(id: string): number {
  if (!/^task-[1-9]\d*$/.test(id)) return 0;
  return Number(id.slice("task-".length));
}

function compareLifeTaskIds(a: string, b: string): number {
  const na = lifeTaskNumericId(a);
  const nb = lifeTaskNumericId(b);
  if (na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundTaskRequirementCurrent(value: number): number {
  return Number.isInteger(value) ? value : Math.round(value * 100) / 100;
}

/**
 * Pure stage-based long-term objective for a settlement: the next stage's
 * threshold checklist (or the town maintenance checklist once at town).
 */
export function computeLifeSettlementGoal(
  settlement: LifeSettlement,
  metrics: LifeSettlementMetrics,
  tick: number,
): LifeSettlementGoal {
  const stageIndex = LIFE_STAGE_ORDER.indexOf(settlement.stage);
  const maintain = settlement.stage === "town";
  const targetStage: LifeStage = maintain
    ? "town"
    : (LIFE_STAGE_ORDER[stageIndex + 1] ?? "town");
  const thresholds = LIFE_STAGE_THRESHOLDS[targetStage as Exclude<LifeStage, "survival">];
  const stableNow = isLifeSettlementStable(metrics);
  const requirements: LifeTaskRequirement[] = [];
  const add = (
    key: LifeTaskRequirementKey,
    current: number,
    target: number,
    met?: boolean,
  ): void => {
    requirements.push({
      key,
      current: roundTaskRequirementCurrent(Math.max(0, current)),
      target: Math.max(0, target),
      met: met ?? current >= target,
    });
  };
  add("members", metrics.members, thresholds.minMembers);
  add("structures", metrics.structures, thresholds.minStructures);
  if (thresholds.minCampfires > 0) {
    add("campfires", metrics.campfires, thresholds.minCampfires);
  }
  if (thresholds.minLitCampfires > 0) {
    add("litCampfires", metrics.litCampfires, thresholds.minLitCampfires);
  }
  if (thresholds.minShelters > 0) {
    add("shelters", metrics.shelters, thresholds.minShelters);
  }
  if (thresholds.minShelterCapacityRatio > 0) {
    const target = Math.ceil(metrics.members * thresholds.minShelterCapacityRatio);
    add("shelterCapacity", metrics.shelterCapacity, target);
  }
  if (thresholds.minStorehouses > 0) {
    add("storehouses", metrics.storehouses, thresholds.minStorehouses);
  }
  if (thresholds.minWorkshops > 0) {
    add("workshops", metrics.workshops, thresholds.minWorkshops);
  }
  if (thresholds.minTools > 0) {
    add("tools", metrics.tools, thresholds.minTools);
  }
  if (thresholds.minFoodDays > 0) {
    add(
      "foodDays",
      metrics.foodDays,
      thresholds.minFoodDays,
      metrics.foodDays >= thresholds.minFoodDays - 1e-9,
    );
  }
  add("stable", stableNow ? 1 : 0, 1);
  if (thresholds.minStableTicks > 0) {
    add(
      "stableTicks",
      Math.min(settlement.stableTicks, thresholds.minStableTicks),
      thresholds.minStableTicks,
      settlement.stableTicks >= thresholds.minStableTicks && stableNow,
    );
  }
  const metCount = requirements.filter((requirement) => requirement.met).length;
  return {
    settlementId: settlement.id,
    stage: settlement.stage,
    targetStage,
    maintain,
    requirements,
    metCount,
    totalCount: requirements.length,
    updatedTick: tick,
  };
}

function lifeTaskAllowedAtStage(kind: LifeTaskKind, stage: LifeStage): boolean {
  if (kind === "build_storehouse" || kind === "stockpile_food" || kind === "craft_tool") {
    return stage !== "survival";
  }
  return stage === "village" || stage === "town";
}

function emitLifeTaskEvent(
  ctx: GameContext,
  phase: "created" | "completed" | "expired",
  settlement: LifeSettlement | undefined,
  task: LifeTask,
  text: string,
  byName?: string,
): void {
  emitLifeEvent(ctx, {
    kind: "task",
    phase,
    taskId: task.id,
    taskKind: task.kind,
    title: LIFE_TASK_LABELS[task.kind],
    settlementId: task.settlementId,
    progress: task.progress,
    target: task.target,
    x: settlement?.x,
    y: settlement?.y,
    ...(byName !== undefined ? { byName } : {}),
    text,
  });
}

function finishLifeTask(
  ctx: GameContext,
  runtime: LifeRuntime,
  settlement: LifeSettlement | undefined,
  task: LifeTask,
  text: string,
  byName?: string,
): void {
  const completedTask: LifeTask = { ...task, progress: task.target };
  runtime.stats.tasksCompleted += 1;
  runtime.stats.tasksCompletedByKind[task.kind] =
    (runtime.stats.tasksCompletedByKind[task.kind] ?? 0) + 1;
  runtime.taskCooldowns.set(
    `${task.settlementId}:${task.kind}`,
    ctx.tick + LIFE_TASK_COOLDOWN_TICKS[task.kind],
  );
  emitLifeTaskEvent(ctx, "completed", settlement, completedTask, text, byName);
}

/**
 * Progress an active own-settlement task from an action hook. Any member's
 * contribution counts for community storage/harvest/craft tasks; the task is
 * removed and a `task` completed event emitted when progress reaches target.
 */
function recordLifeTaskProgress(
  ctx: GameContext,
  runtime: LifeRuntime,
  settlementId: string | null | undefined,
  kind: LifeTaskKind,
  amount: number,
  byName?: string,
): void {
  if (typeof settlementId !== "string" || !Number.isFinite(amount) || amount <= 0) return;
  const world = ctx.world;
  const component = world.getComponent(runtime.worldEid, LifeTasks);
  if (!component) return;
  const index = component.tasks.findIndex(
    (task) => task.settlementId === settlementId && task.kind === kind,
  );
  if (index < 0) return;
  const task = component.tasks[index]!;
  const added = Math.max(0, Math.floor(amount));
  if (added <= 0) return;
  const nextProgress = Math.min(task.target, task.progress + added);
  if (nextProgress <= task.progress) return;
  const updated: LifeTask = { ...task, progress: nextProgress, updatedTick: ctx.tick };
  if (nextProgress >= task.target) {
    const settlement = getPersistedSettlement(world, runtime, settlementId);
    const tasks = component.tasks.filter((_, i) => i !== index);
    world.setComponent(runtime.worldEid, LifeTasks, {
      tasks,
      goals: component.goals,
      nextId: component.nextId,
    });
    const label = LIFE_TASK_LABELS[kind];
    finishLifeTask(
      ctx,
      runtime,
      settlement,
      updated,
      byName ? `${byName}推动了任务完成：${label}` : `任务完成：${label}`,
      byName,
    );
  } else {
    const tasks = component.tasks.slice();
    tasks[index] = updated;
    world.setComponent(runtime.worldEid, LifeTasks, {
      tasks,
      goals: component.goals,
      nextId: component.nextId,
    });
  }
}

function updateLifeTasks(ctx: GameContext, runtime: LifeRuntime): void {
  const world = ctx.world;
  const tick = ctx.tick;
  const worldEid = runtime.worldEid;
  const component = world.getComponent(worldEid, LifeTasks);
  const settlementsComponent = world.getComponent(worldEid, LifeSettlements);
  if (!component || !settlementsComponent) return;
  const settlements = settlementsComponent.settlements
    .slice()
    .sort((a, b) => compareSettlementIds(a.id, b.id));
  const settlementById = new Map(settlements.map((settlement) => [settlement.id, settlement]));
  const metricsById = new Map<string, LifeSettlementMetrics>();
  for (const settlement of settlements) {
    metricsById.set(
      settlement.id,
      runtime.settlementMetrics.get(settlement.id) ??
        lifeSettlementMetricsFromSaved(settlement),
    );
  }
  const goals: LifeSettlementGoal[] = settlements.map((settlement) =>
    computeLifeSettlementGoal(settlement, metricsById.get(settlement.id)!, tick),
  );
  const aliveMembersBySettlement = new Map<
    string,
    Array<{ state: LifeNpcRuntime; agent: LifeAgentComponent; eid: EntityId }>
  >();
  for (const state of runtime.npcs) {
    if (state.dead || !world.hasEntity(state.eid)) continue;
    const agent = world.getComponent(state.eid, LifeAgent);
    if (!agent || typeof agent.settlementId !== "string") continue;
    let list = aliveMembersBySettlement.get(agent.settlementId);
    if (!list) {
      list = [];
      aliveMembersBySettlement.set(agent.settlementId, list);
    }
    list.push({ state, agent, eid: state.eid });
  }
  const readyCenters =
    settlements.length > 0 ? getPersistedSettlementCenters(world, runtime) : [];
  let nextId = Math.max(1, component.nextId);
  const tasks: LifeTask[] = [];

  // Reconcile existing tasks: drop orphans, expire deadlines, complete build
  // projects whose facility now exists, clear invalid assignees.
  for (const raw of component.tasks) {
    const settlement = settlementById.get(raw.settlementId);
    if (!settlement) continue;
    const metrics = metricsById.get(settlement.id)!;
    const task: LifeTask = { ...raw };
    if (task.expiresTick <= tick) {
      runtime.stats.tasksExpired += 1;
      runtime.taskCooldowns.set(
        `${task.settlementId}:${task.kind}`,
        tick + LIFE_TASK_COOLDOWN_TICKS[task.kind],
      );
      emitLifeTaskEvent(
        ctx,
        "expired",
        settlement,
        task,
        `任务过期：${LIFE_TASK_LABELS[task.kind]}`,
      );
      continue;
    }
    if (task.kind === "build_storehouse" && metrics.storehouses >= 1) {
      finishLifeTask(
        ctx,
        runtime,
        settlement,
        task,
        "聚落仓库建成，任务完成：建造仓库",
      );
      continue;
    }
    if (task.kind === "build_workshop" && metrics.workshops >= 1) {
      finishLifeTask(
        ctx,
        runtime,
        settlement,
        task,
        "聚落工坊建成，任务完成：建造工坊",
      );
      continue;
    }
    if (!lifeTaskAllowedAtStage(task.kind, settlement.stage)) {
      runtime.stats.tasksExpired += 1;
      runtime.taskCooldowns.set(
        `${task.settlementId}:${task.kind}`,
        tick + LIFE_TASK_COOLDOWN_TICKS[task.kind],
      );
      emitLifeTaskEvent(
        ctx,
        "expired",
        settlement,
        task,
        `任务取消：${LIFE_TASK_LABELS[task.kind]}`,
      );
      continue;
    }
    if (task.assigneeId !== null) {
      const member = (aliveMembersBySettlement.get(settlement.id) ?? []).find(
        (candidate) => candidate.state.id === task.assigneeId,
      );
      if (!member) {
        task.assigneeId = null;
        task.updatedTick = tick;
      } else if (
        task.kind === "craft_tool" &&
        countItem(getInventory(world, member.eid), "spear") > 0
      ) {
        task.assigneeId = null;
        task.updatedTick = tick;
      }
    }
    tasks.push(task);
  }

  const activeCountBySettlement = new Map<string, number>();
  const activeKindsBySettlement = new Map<string, Set<LifeTaskKind>>();
  for (const task of tasks) {
    activeCountBySettlement.set(
      task.settlementId,
      (activeCountBySettlement.get(task.settlementId) ?? 0) + 1,
    );
    let kinds = activeKindsBySettlement.get(task.settlementId);
    if (!kinds) {
      kinds = new Set<LifeTaskKind>();
      activeKindsBySettlement.set(task.settlementId, kinds);
    }
    kinds.add(task.kind);
  }
  const assignedIds = new Set<string>();
  for (const task of tasks) {
    if (task.assigneeId !== null) assignedIds.add(task.assigneeId);
  }

  for (const settlement of settlements) {
    if (settlement.stage === "survival") continue;
    const settlementMembers = aliveMembersBySettlement.get(settlement.id) ?? [];
    if (settlementMembers.length === 0) continue;
    const metrics = metricsById.get(settlement.id)!;
    const farmStage = settlement.stage === "village" || settlement.stage === "town";
    const desired: Array<{ kind: LifeTaskKind; target: number }> = [];
    if (metrics.storehouses < 1) {
      desired.push({ kind: "build_storehouse", target: 1 });
    }
    if (farmStage && metrics.workshops < 1) {
      desired.push({ kind: "build_workshop", target: 1 });
    }
    if (
      metrics.tools < lifeTaskToolTarget(settlement.stage) &&
      settlementMembers.some(
        (member) => countItem(getInventory(world, member.eid), "spear") === 0,
      )
    ) {
      desired.push({ kind: "craft_tool", target: 1 });
    }
    if (farmStage) {
      const readyCrops = countOwnedCropsForSettlement(
        world,
        readyCenters,
        settlement,
      ).ready;
      if (readyCrops > 0) {
        desired.push({ kind: "harvest_crops", target: Math.min(2, readyCrops) });
      }
    }
    if (metrics.storehouses >= 1) {
      const storageTotal =
        metrics.storageFood + metrics.storageWood + metrics.storageStone;
      const freeCapacity = metrics.storageCapacity - storageTotal;
      const foodTarget = lifeTaskStorageFoodTarget(settlement.stage);
      if (freeCapacity > 0 && metrics.storageFood < foodTarget) {
        const shortfall = foodTarget - metrics.storageFood;
        const target = Math.min(LIFE_TASK_FOOD_BATCH_MAX, shortfall, freeCapacity);
        if (target > 0) {
          const hasFoodSource =
            anyNodeWithRemaining(runtime, world, ["berry_bush"]) ||
            settlementMembers.some(
              (member) => countItem(getInventory(world, member.eid), "berry") >= 2,
            );
          if (hasFoodSource) desired.push({ kind: "stockpile_food", target });
        }
      }
    }
    const taskCapacity = lifeSettlementTaskCapacity(metrics.members);
    for (const draft of desired) {
      if ((activeCountBySettlement.get(settlement.id) ?? 0) >= taskCapacity) {
        break;
      }
      let kinds = activeKindsBySettlement.get(settlement.id);
      if (!kinds) {
        kinds = new Set<LifeTaskKind>();
        activeKindsBySettlement.set(settlement.id, kinds);
      }
      if (kinds.has(draft.kind)) continue;
      const cooldownKey = `${settlement.id}:${draft.kind}`;
      const cooldownUntil = runtime.taskCooldowns.get(cooldownKey);
      if (cooldownUntil !== undefined) {
        if (cooldownUntil > tick) continue;
        runtime.taskCooldowns.delete(cooldownKey);
      }
      const task: LifeTask = {
        id: `task-${nextId}`,
        settlementId: settlement.id,
        kind: draft.kind,
        progress: 0,
        target: draft.target,
        assigneeId: null,
        createdTick: tick,
        updatedTick: tick,
        expiresTick: tick + LIFE_TASK_TTL_TICKS[draft.kind],
      };
      nextId += 1;
      runtime.stats.tasksCreated += 1;
      tasks.push(task);
      kinds.add(draft.kind);
      activeCountBySettlement.set(
        settlement.id,
        (activeCountBySettlement.get(settlement.id) ?? 0) + 1,
      );
      emitLifeTaskEvent(
        ctx,
        "created",
        settlement,
        task,
        `聚落发布任务：${LIFE_TASK_LABELS[draft.kind]}${
          draft.target > 1 ? " ×" + draft.target : ""
        }`,
      );
    }
  }

  // Deterministically assign open tasks to free, suitable settlement members.
  tasks.sort((a, b) => compareLifeTaskIds(a.id, b.id));
  for (const task of tasks) {
    if (task.assigneeId !== null) continue;
    const members = aliveMembersBySettlement.get(task.settlementId) ?? [];
    const taskSalt = hashString(task.id);
    let best: { state: LifeNpcRuntime; eid: EntityId } | null = null;
    let bestScore = -Infinity;
    for (const member of members) {
      if (assignedIds.has(member.state.id)) continue;
      if (member.agent.health <= 30) continue;
      if (
        task.kind === "craft_tool" &&
        countItem(getInventory(world, member.eid), "spear") > 0
      ) {
        continue;
      }
      let score =
        hash32(member.state.eid, taskSalt, 0x7a5c) / 4294967296 +
        member.state.traits.diligence * 0.6;
      if (
        (task.kind === "stockpile_food" || task.kind === "harvest_crops") &&
        member.state.traits.foodPreference === "berries"
      ) {
        score += 0.35;
      }
      if (
        member.agent.hunger >= 50 &&
        member.agent.thirst >= 50 &&
        member.agent.health >= 50 &&
        member.agent.warmth >= 40 &&
        member.agent.energy >= 30
      ) {
        score += 0.75;
      }
      if (
        score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 &&
          (best === null || member.state.id < best.state.id))
      ) {
        best = { state: member.state, eid: member.eid };
        bestScore = score;
      }
    }
    if (best !== null) {
      task.assigneeId = best.state.id;
      task.updatedTick = tick;
      assignedIds.add(best.state.id);
    }
  }

  for (const key of [...runtime.taskCooldowns.keys()]) {
    const settlementId = key.slice(0, key.indexOf(":"));
    if (!settlementById.has(settlementId)) runtime.taskCooldowns.delete(key);
  }
  world.setComponent(worldEid, LifeTasks, { tasks, goals, nextId });
}

export const lifeSettlementSystem: System = (ctx: GameContext): void => {
  if (ctx.tick % LIFE_SETTLEMENT_STEP_TICKS !== 0) return;
  const runtime = getLifeRuntime(ctx.world);
  updateLifeSettlements(ctx, runtime);
  updateLifeTasks(ctx, runtime);
  persistLifeStats(ctx.world, runtime);
};

function getPersistedSettlement(
  world: World,
  runtime: LifeRuntime,
  settlementId: string | null | undefined,
): LifeSettlement | undefined {
  if (typeof settlementId !== "string") return undefined;
  const component = world.getComponent(runtime.worldEid, LifeSettlements);
  if (!component) return undefined;
  return component.settlements.find((settlement) => settlement.id === settlementId);
}

function settlementStageOf(agent: LifeAgentComponent): LifeStage {
  if (agent.stage !== undefined && LIFE_STAGE_ORDER.includes(agent.stage)) return agent.stage;
  return "survival";
}

function settlementForAgent(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
): { settlement: LifeSettlement | undefined; metrics: LifeSettlementMetrics | undefined } {
  if (typeof agent.settlementId !== "string") {
    return { settlement: undefined, metrics: undefined };
  }
  return {
    settlement: getPersistedSettlement(world, runtime, agent.settlementId),
    metrics: runtime.settlementMetrics.get(agent.settlementId),
  };
}

// ---------------------------------------------------------------------------
// Settlement facilities, shared storage and farming helpers
// ---------------------------------------------------------------------------

/** Camp+ targets one storehouse per settlement; survival builds none. */
export function lifeSettlementStorehouseTarget(stage: LifeStage): number {
  return stage === "survival" ? 0 : 1;
}

/** Village/town target one workshop per settlement. */
export function lifeSettlementWorkshopTarget(stage: LifeStage): number {
  return stage === "village" || stage === "town" ? 1 : 0;
}

/** Village/town target max(1, ceil(members / LIFE_CROPS_PER_MEMBERS)) crops. */
export function lifeSettlementCropTarget(stage: LifeStage, members: number): number {
  if (stage !== "village" && stage !== "town") return 0;
  return Math.max(1, Math.ceil(Math.max(0, members) / LIFE_CROPS_PER_MEMBERS));
}

interface LifeStorehouseInfo {
  eid: EntityId;
  x: number;
  y: number;
  storage: LifeStorageComponent;
}

function getPersistedSettlementCenters(
  world: World,
  runtime: LifeRuntime,
): LifeSettlementCropCenter[] {
  const component = world.getComponent(runtime.worldEid, LifeSettlements);
  if (!component) return [];
  return component.settlements.map((settlement) => ({
    id: settlement.id,
    x: settlement.x,
    y: settlement.y,
  }));
}

/**
 * Storehouses belonging to the agent's own settlement (tracked structure ids
 * only; restored worlds rebuild ownership before the first cadence).
 * Sorted nearest-first, deterministic by eid.
 */
function listOwnSettlementStorehouses(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
  x: number,
  y: number,
): LifeStorehouseInfo[] {
  if (typeof agent.settlementId !== "string") return [];
  const ownEids = runtime.settlementStructureEids.get(agent.settlementId);
  if (ownEids === undefined || ownEids.size === 0) return [];
  const out: LifeStorehouseInfo[] = [];
  for (const eid of ownEids) {
    if (!world.hasEntity(eid) || world.getKind(eid) !== "storehouse") continue;
    const transform = world.getTransform(eid);
    const storage = world.getComponent(eid, LifeStorage);
    if (!transform || transform.space !== DEFAULT_SPACE || !storage) continue;
    out.push({
      eid,
      x: transform.x,
      y: transform.y,
      storage: { capacity: storage.capacity, stock: { ...storage.stock } },
    });
  }
  out.sort(
    (a, b) =>
      Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y) || a.eid - b.eid,
  );
  return out;
}

function isOwnSettlementStorehouse(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
  eid: EntityId,
): boolean {
  if (typeof agent.settlementId !== "string") return false;
  const ownEids = runtime.settlementStructureEids.get(agent.settlementId);
  if (ownEids === undefined || !ownEids.has(eid)) return false;
  if (!world.hasEntity(eid) || world.getKind(eid) !== "storehouse") return false;
  return world.getComponent(eid, LifeStorage) !== undefined;
}

function findOwnSettlementStorehouse(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
  x: number,
  y: number,
  accept: (storage: LifeStorageComponent) => boolean,
): LifeStorehouseInfo | null {
  for (const info of listOwnSettlementStorehouses(world, runtime, agent, x, y)) {
    if (accept(info.storage)) return info;
  }
  return null;
}

function tagSettlementStructure(
  runtime: LifeRuntime,
  settlementId: string | null,
  eid: EntityId,
): void {
  if (typeof settlementId !== "string") return;
  let set = runtime.settlementStructureEids.get(settlementId);
  if (!set) {
    set = new Set<EntityId>();
    runtime.settlementStructureEids.set(settlementId, set);
  }
  set.add(eid);
}

/** Live count of a settlement's facilities (own tracked structure ids only). */
function liveSettlementFacilityCount(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
  kind: "storehouse" | "workshop",
): number {
  if (typeof agent.settlementId !== "string") return 0;
  const ownEids = runtime.settlementStructureEids.get(agent.settlementId);
  if (ownEids === undefined) return 0;
  let count = 0;
  for (const eid of ownEids) {
    if (world.hasEntity(eid) && world.getKind(eid) === kind) count += 1;
  }
  return count;
}

function countSidebarSettlementCrops(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
): { total: number; ready: number; center: Vec2 | null } {
  if (typeof agent.settlementId !== "string") {
    return { total: 0, ready: 0, center: null };
  }
  const settlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (!settlement) return { total: 0, ready: 0, center: null };
  const centers = getPersistedSettlementCenters(world, runtime);
  const counts = countOwnedCropsForSettlement(world, centers, settlement);
  return { total: counts.total, ready: counts.ready, center: { x: settlement.x, y: settlement.y } };
}

function findNearestReadyOwnCrop(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
  x: number,
  y: number,
): { eid: EntityId; x: number; y: number } | null {
  if (typeof agent.settlementId !== "string") return null;
  const settlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (!settlement) return null;
  const centers = getPersistedSettlementCenters(world, runtime);
  let best: { eid: EntityId; x: number; y: number } | null = null;
  let bestDist = Infinity;
  for (const eid of world.findByKind("crop")) {
    if (!world.hasEntity(eid)) continue;
    const crop = world.getComponent(eid, Crop);
    const transform = world.getTransform(eid);
    if (!crop || !crop.ready || !transform || transform.space !== DEFAULT_SPACE) continue;
    if (settlementCropOwnerId(centers, transform.x, transform.y) !== settlement.id) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (
      dist < bestDist - 1e-9 ||
      (Math.abs(dist - bestDist) <= 1e-9 &&
        (best === null || eid < best.eid))
    ) {
      bestDist = dist;
      best = { eid, x: transform.x, y: transform.y };
    }
  }
  return best;
}

export function withdrawStorageItemToInventory(
  world: World,
  eid: EntityId,
  storehouseEid: EntityId,
  itemId: LifeStorageItemId,
  count: number,
  tick: number,
): boolean {
  const storage = world.getComponent(storehouseEid, LifeStorage);
  if (!storage) return false;
  const nextStorage = lifeStorageRemoveItem(storage, itemId, count);
  if (!nextStorage) return false;
  const inv = getInventory(world, eid);
  const nextInv = addLifeItem(world, eid, inv, itemId, count, tick);
  if (!nextInv) return false;
  world.setComponent(storehouseEid, LifeStorage, nextStorage);
  world.setComponent(eid, Inventory, nextInv);
  return true;
}

export function depositInventoryItemToStorage(
  world: World,
  eid: EntityId,
  storehouseEid: EntityId,
  itemId: LifeStorageItemId,
  count: number,
): boolean {
  if (count <= 0) return false;
  const storage = world.getComponent(storehouseEid, LifeStorage);
  if (!storage) return false;
  const nextStorage = lifeStorageAddItem(storage, itemId, count);
  if (!nextStorage) return false;
  const inv = getInventory(world, eid);
  if (countItem(inv, itemId) < count) return false;
  const nextInv = removeItem(inv, itemId, count);
  if (!nextInv) return false;
  world.setComponent(storehouseEid, LifeStorage, nextStorage);
  world.setComponent(eid, Inventory, nextInv);
  return true;
}

// ---------------------------------------------------------------------------
// Social helpers: bonds, dialogue, food sharing
// ---------------------------------------------------------------------------

function clampStat(value: number): number {
  // Keep fractional precision in persisted component values; rounding to 0.1
  // every tick would bias slow per-tick need decay (0.05..0.09/tick).
  return Math.round(clamp(value, 0, 100) * 1000) / 1000;
}

function getBondEntry(
  world: World,
  eid: EntityId,
  otherId: string,
): LifeBondEntry | undefined {
  const bonds = world.getComponent(eid, LifeBonds);
  if (!bonds) return undefined;
  return bonds.bonds.find((entry) => entry.id === otherId);
}

function updateBond(
  world: World,
  eid: EntityId,
  otherId: string,
  familiarityDelta: number,
  trustDelta: number,
): void {
  const current = world.getComponent(eid, LifeBonds) ?? { bonds: [] };
  const bonds = current.bonds.map((entry) => ({ ...entry }));
  let entry = bonds.find((candidate) => candidate.id === otherId);
  if (entry === undefined) {
    if (bonds.length >= ISLAND_LIFE_MAX_BONDS) {
      let weakestIndex = 0;
      for (let i = 1; i < bonds.length; i += 1) {
        const a = bonds[i]!;
        const b = bonds[weakestIndex]!;
        if (a.familiarity < b.familiarity || (a.familiarity === b.familiarity && a.id < b.id)) {
          weakestIndex = i;
        }
      }
      bonds.splice(weakestIndex, 1);
    }
    entry = { id: otherId, familiarity: 0, trust: 0, talks: 0 };
    bonds.push(entry);
  }
  entry.familiarity = Math.round(clamp(entry.familiarity + familiarityDelta, 0, 100));
  entry.trust = Math.round(clamp(entry.trust + trustDelta, 0, 100));
  entry.talks += 1;
  bonds.sort((a, b) => b.familiarity - a.familiarity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  world.setComponent(eid, LifeBonds, { bonds });
}

function nearestLitFire(
  world: World,
  x: number,
  y: number,
  maxDistance: number = Infinity,
): { eid: EntityId; x: number; y: number; fuelTicks: number } | null {
  let best: { eid: EntityId; x: number; y: number; fuelTicks: number } | null = null;
  let bestDist = Infinity;
  for (const eid of world.findByKind("campfire")) {
    const fire = world.getComponent(eid, Campfire);
    if (!fire || fire.lit !== true) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > maxDistance) continue;
    if (dist < bestDist || (dist === bestDist && (best === null || eid < best.eid))) {
      bestDist = dist;
      best = { eid, x: transform.x, y: transform.y, fuelTicks: fire.fuelTicks };
    }
  }
  return best;
}

/** Nearest campfire belonging to a settlement's tracked structure cluster. */
function nearestSettlementFire(
  world: World,
  runtime: LifeRuntime,
  settlementId: string,
  x: number,
  y: number,
  maxDistance: number = Infinity,
  requireLit = false,
): { eid: EntityId; x: number; y: number; lit: boolean; fuelTicks: number } | null {
  const eids = runtime.settlementStructureEids.get(settlementId);
  if (eids === undefined || eids.size === 0) return null;
  let best: { eid: EntityId; x: number; y: number; lit: boolean; fuelTicks: number } | null = null;
  let bestDist = Infinity;
  for (const eid of eids) {
    if (!world.hasEntity(eid) || world.getKind(eid) !== "campfire") continue;
    const fire = world.getComponent(eid, Campfire);
    const transform = world.getTransform(eid);
    if (!fire || !transform || transform.space !== DEFAULT_SPACE) continue;
    if (requireLit && fire.lit !== true) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > maxDistance) continue;
    if (dist < bestDist || (dist === bestDist && (best === null || eid < best.eid))) {
      bestDist = dist;
      best = {
        eid,
        x: transform.x,
        y: transform.y,
        lit: fire.lit === true,
        fuelTicks: fire.fuelTicks,
      };
    }
  }
  return best;
}

/** Nearest campfire regardless of lit/fuel state (for refuel/relight). */
function nearestFire(
  world: World,
  x: number,
  y: number,
  maxDistance: number = Infinity,
): { eid: EntityId; x: number; y: number; lit: boolean; fuelTicks: number } | null {
  let best: { eid: EntityId; x: number; y: number; lit: boolean; fuelTicks: number } | null = null;
  let bestDist = Infinity;
  for (const eid of world.findByKind("campfire")) {
    const fire = world.getComponent(eid, Campfire);
    const transform = world.getTransform(eid);
    if (!fire || !transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > maxDistance) continue;
    if (dist < bestDist || (dist === bestDist && (best === null || eid < best.eid))) {
      bestDist = dist;
      best = { eid, x: transform.x, y: transform.y, lit: fire.lit === true, fuelTicks: fire.fuelTicks };
    }
  }
  return best;
}

function nearestShelter(
  world: World,
  x: number,
  y: number,
  maxDistance: number = Infinity,
): { eid: EntityId; x: number; y: number; capacity: number } | null {
  let best: { eid: EntityId; x: number; y: number; capacity: number } | null = null;
  let bestDist = Infinity;
  for (const eid of world.findByKind("shelter")) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > maxDistance) continue;
    const comp = world.getComponent(eid, LifeShelter);
    const capacity = comp?.capacity ?? LIFE_SHELTER_CAPACITY;
    if (dist < bestDist || (dist === bestDist && (best === null || eid < best.eid))) {
      bestDist = dist;
      best = { eid, x: transform.x, y: transform.y, capacity };
    }
  }
  return best;
}

function findNodeInfo(runtime: LifeRuntime, eid: EntityId): ResourceNodeInfo | undefined {
  for (const info of runtime.nodes) {
    if (info.eid === eid) return info;
  }
  return undefined;
}

function findNearestResource(
  runtime: LifeRuntime,
  world: World,
  holderEid: EntityId,
  kinds: readonly ResourceKind[],
  x: number,
  y: number,
): ResourceNodeInfo | null {
  let best: ResourceNodeInfo | null = null;
  let bestDist = Infinity;
  let fallback: ResourceNodeInfo | null = null;
  let fallbackDist = Infinity;
  for (const info of runtime.nodes) {
    if (!kinds.includes(info.kind)) continue;
    if (!world.hasEntity(info.eid)) continue;
    const reserved = runtime.nodeReservations.get(info.eid);
    const node = world.getComponent(info.eid, ResourceNode);
    if (!node || node.remaining <= 0) continue;
    const dist = Math.hypot(info.x - x, info.y - y);
    if (reserved === undefined || reserved === holderEid) {
      if (dist < bestDist || (dist === bestDist && (best === null || info.eid < best.eid))) {
        bestDist = dist;
        best = info;
      }
    } else if (
      dist < fallbackDist ||
      (dist === fallbackDist && (fallback === null || info.eid < fallback.eid))
    ) {
      fallbackDist = dist;
      fallback = info;
    }
  }
  return best ?? fallback;
}

function findNearestPrey(
  runtime: LifeRuntime,
  world: World,
  holderEid: EntityId,
  x: number,
  y: number,
  preferSmallOnly: boolean,
): { eid: EntityId; species: LifeSpecies; x: number; y: number } | null {
  let best: { eid: EntityId; species: LifeSpecies; x: number; y: number } | null = null;
  let bestDist = Infinity;
  for (const animal of runtime.animals.values()) {
    if (animal.species !== "rabbit" && animal.species !== "boar") continue;
    if (preferSmallOnly && animal.species !== "rabbit") continue;
    if (!world.hasEntity(animal.eid)) continue;
    const reserved = runtime.preyReservations.get(animal.eid);
    if (reserved !== undefined && reserved !== holderEid) continue;
    const health = world.getComponent(animal.eid, Health);
    if (!health || health.current <= 0) continue;
    const creature = world.getComponent(animal.eid, LifeCreature);
    if (!creature) continue;
    const transform = world.getTransform(animal.eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist < bestDist || (dist === bestDist && (best === null || animal.eid < best.eid))) {
      bestDist = dist;
      best = { eid: animal.eid, species: creature.species, x: transform.x, y: transform.y };
    }
  }
  return best;
}

function findTalkPartner(
  runtime: LifeRuntime,
  world: World,
  self: LifeNpcRuntime,
  tick: number,
  x: number,
  y: number,
): LifeNpcRuntime | null {
  let best: LifeNpcRuntime | null = null;
  let bestDist = Infinity;
  for (const other of runtime.npcs) {
    if (other.eid === self.eid || other.dead) continue;
    if (!world.hasEntity(other.eid)) continue;
    if (!world.getComponent(other.eid, LifeAgent)) continue;
    const reserved = runtime.talkReservations.get(other.eid);
    if (reserved !== undefined && reserved !== self.eid) continue;
    const pairKey =
      self.id < other.id ? `${self.id}|${other.id}` : `${other.id}|${self.id}`;
    const cooldown = runtime.pairTalkCooldown.get(pairKey);
    if (cooldown !== undefined && cooldown > tick) continue;
    const transform = world.getTransform(other.eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const dist = Math.hypot(transform.x - x, transform.y - y);
    if (dist > ISLAND_LIFE_TALK_SEARCH_RANGE) continue;
    if (dist < bestDist || (dist === bestDist && (best === null || other.eid < best.eid))) {
      bestDist = dist;
      best = other;
    }
  }
  return best;
}

function hasNearbySiteReservation(
  runtime: LifeRuntime,
  holderEid: EntityId,
  x: number,
  y: number,
  radius: number,
): boolean {
  const radiusSq = radius * radius;
  for (const [key, holder] of runtime.siteReservations) {
    if (holder === holderEid) continue;
    const comma = key.indexOf(",");
    if (comma < 0) continue;
    const tx = Number(key.slice(0, comma));
    const ty = Number(key.slice(comma + 1));
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) continue;
    const dx = tx + 0.5 - x;
    const dy = ty + 0.5 - y;
    if (dx * dx + dy * dy < radiusSq) return true;
  }
  return false;
}

function isBuildSiteBlocked(world: World, x: number, y: number): boolean {
  for (const eid of world.queryRadius(DEFAULT_SPACE, x, y, 1.5)) {
    const kind = world.getKind(eid);
    if (
      kind === "villager" ||
      kind === "player" ||
      kind === "trader" ||
      kind === "rabbit" ||
      kind === "boar" ||
      kind === "wolf"
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function choosePlannedSiteForRuntime(
  runtime: LifeRuntime,
  x: number,
  y: number,
  maxDistance: number,
): { plan: IslandLifePlan; site: IslandLifeSettlementSite } | null {
  const plan = islandLifePlanForMap(ISLAND_LIFE_CONFIG.seed, runtime.map);
  if (plan === null) return null;
  const site = settlementSiteForPoint(plan, x, y, maxDistance);
  return site === null ? null : { plan, site };
}

function plannedBuildLotFor(
  world: World,
  runtime: LifeRuntime,
  holderEid: EntityId,
  lotKind: LifeSettlementLotKind | null,
  settlementCenter: Vec2 | null,
  x: number,
  y: number,
  homeSite: IslandLifeSettlementSite | null = null,
): { x: number; y: number; key: string; lotKind: LifeSettlementLotKind } | null {
  if (lotKind === null) return null;
  const plan = islandLifePlanForMap(ISLAND_LIFE_CONFIG.seed, runtime.map);
  if (plan === null) return null;
  const site =
    settlementCenter !== null
      ? settlementSiteForPoint(
          plan,
          settlementCenter.x,
          settlementCenter.y,
          plan.sites[0]?.lookupRadius ?? 10,
        )
      : (homeSite ??
        settlementSiteForPoint(plan, x, y, (plan.sites[0]?.radius ?? 10) + 1.5));
  if (site === null) return null;
  for (const lot of site.lots) {
    if (lot.kind !== lotKind) continue;
    const key = `${lot.tx},${lot.ty}`;
    const reserved = runtime.siteReservations.get(key);
    if (reserved !== undefined && reserved !== holderEid) continue;
    if (hasNearbySiteReservation(runtime, holderEid, lot.x, lot.y, 2)) continue;
    if (isBuildSiteBlocked(world, lot.x, lot.y)) continue;
    runtime.siteReservations.set(key, holderEid);
    return { x: lot.x, y: lot.y, key, lotKind };
  }
  // Planned lots are all busy: overflow inside the same village clearing
  // instead of scattering structures around the NPC's current position.
  const overflow = plannedOverflowSite(
    world,
    runtime,
    holderEid,
    site,
    lotKind === "crop" ? 1.05 : 2,
  );
  if (overflow !== null) return { ...overflow, lotKind };
  return null;
}

function plannedOverflowSite(
  world: World,
  runtime: LifeRuntime,
  holderEid: EntityId,
  site: IslandLifeSettlementSite,
  spacing: number,
): { x: number; y: number; key: string } | null {
  const map = runtime.map;
  const limit = Math.ceil(site.radius) + 1;
  const candidates: Array<{ x: number; y: number; angle: number; dist: number }> = [];
  for (let dy = -limit; dy <= limit; dy += 1) {
    for (let dx = -limit; dx <= limit; dx += 1) {
      const tx = site.tx + dx;
      const ty = site.ty + dy;
      if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
      const tile = tileAt(map, tx, ty);
      if (tile !== TILE_GRASS) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      const dist = Math.hypot(x - site.x, y - site.y);
      if (dist < LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS) continue;
      if (dist > site.radius - 0.25) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      const key = `${tx},${ty}`;
      const reserved = runtime.siteReservations.get(key);
      if (reserved !== undefined && reserved !== holderEid) continue;
      if (hasNearbySiteReservation(runtime, holderEid, x, y, spacing)) continue;
      candidates.push({ x, y, angle: Math.atan2(y - site.y, x - site.x), dist });
    }
  }
  candidates.sort((a, b) => a.angle - b.angle || a.dist - b.dist || a.y - b.y || a.x - b.x);
  for (const candidate of candidates) {
    if (isBuildSiteBlocked(world, candidate.x, candidate.y)) continue;
    const key = `${Math.floor(candidate.x)},${Math.floor(candidate.y)}`;
    runtime.siteReservations.set(key, holderEid);
    return { x: candidate.x, y: candidate.y, key };
  }
  return null;
}

function chooseBuildSite(
  world: World,
  runtime: LifeRuntime,
  holderEid: EntityId,
  x: number,
  y: number,
  settlementCenter: Vec2 | null = null,
  lotKind: LifeSettlementLotKind | null = null,
  homeSite: IslandLifeSettlementSite | null = null,
): { x: number; y: number; key: string } | null {
  const planned = plannedBuildLotFor(
    world,
    runtime,
    holderEid,
    lotKind,
    settlementCenter,
    x,
    y,
    homeSite,
  );
  if (planned !== null) return { x: planned.x, y: planned.y, key: planned.key };
  const map = runtime.map;
  const candidates: Array<{ x: number; y: number; d2: number }> = [];
  if (settlementCenter !== null) {
    // Settlement members build in a deterministic free ring around the
    // settlement center, staying compact enough to remain in one cluster.
    const baseTx = Math.floor(settlementCenter.x);
    const baseTy = Math.floor(settlementCenter.y);
    const minRadius = Math.max(
      LIFE_SETTLEMENT_BUILD_RING_MIN,
      LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS,
    );
    const minSq = minRadius * minRadius;
    const maxSq = LIFE_SETTLEMENT_BUILD_RING_MAX * LIFE_SETTLEMENT_BUILD_RING_MAX;
    for (let dy = -6; dy <= 6; dy += 1) {
      for (let dx = -6; dx <= 6; dx += 1) {
        const tx = baseTx + dx;
        const ty = baseTy + dy;
        if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
        const tile = tileAt(map, tx, ty);
        if (tile === TILE_WATER) continue;
        if (isTideFloodableTile(tx, ty, tile)) continue;
        const cx = tx + 0.5;
        const cy = ty + 0.5;
        if (!isPositionSafeFromTide(map, cx, cy, PLAYER_RADIUS)) continue;
        const dxc = cx - settlementCenter.x;
        const dyc = cy - settlementCenter.y;
        const d2 = dxc * dxc + dyc * dyc;
        if (d2 < minSq || d2 > maxSq) continue;
        candidates.push({ x: cx, y: cy, d2 });
      }
    }
  } else {
    const baseTx = Math.floor(x);
    const baseTy = Math.floor(y);
    for (let dy = -6; dy <= 6; dy += 1) {
      for (let dx = -6; dx <= 6; dx += 1) {
        const tx = baseTx + dx;
        const ty = baseTy + dy;
        if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
        const tile = tileAt(map, tx, ty);
        if (tile === TILE_WATER) continue;
        if (isTideFloodableTile(tx, ty, tile)) continue;
        const cx = tx + 0.5;
        const cy = ty + 0.5;
        if (!isPositionSafeFromTide(map, cx, cy, PLAYER_RADIUS)) continue;
        const d2 = (cx - x) * (cx - x) + (cy - y) * (cy - y);
        if (d2 < 0.36) continue;
        candidates.push({ x: cx, y: cy, d2 });
      }
    }
  }
  candidates.sort((a, b) => a.d2 - b.d2 || a.y - b.y || a.x - b.x);
  for (const candidate of candidates) {
    const key = `${Math.floor(candidate.x)},${Math.floor(candidate.y)}`;
    const reserved = runtime.siteReservations.get(key);
    if (reserved !== undefined && reserved !== holderEid) continue;
    if (hasNearbySiteReservation(runtime, holderEid, candidate.x, candidate.y, 2)) continue;
    if (isBuildSiteBlocked(world, candidate.x, candidate.y)) continue;
    runtime.siteReservations.set(key, holderEid);
    return { x: candidate.x, y: candidate.y, key };
  }
  return null;
}

function isCropSiteBlocked(world: World, x: number, y: number): boolean {
  for (const eid of world.queryRadius(DEFAULT_SPACE, x, y, 1.0)) {
    const kind = world.getKind(eid);
    if (
      kind === "villager" ||
      kind === "player" ||
      kind === "trader" ||
      kind === "rabbit" ||
      kind === "boar" ||
      kind === "wolf"
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function plannedCropLotFor(
  world: World,
  runtime: LifeRuntime,
  holderEid: EntityId,
  settlement: LifeSettlement,
  centers: readonly LifeSettlementCropCenter[],
): { x: number; y: number; key: string } | null {
  const plan = islandLifePlanForMap(ISLAND_LIFE_CONFIG.seed, runtime.map);
  if (plan === null) return null;
  const site = settlementSiteForPoint(
    plan,
    settlement.x,
    settlement.y,
    plan.sites[0]?.lookupRadius ?? 10,
  );
  if (site === null) return null;
  for (const lot of site.lots) {
    if (lot.kind !== "crop") continue;
    const key = `${lot.tx},${lot.ty}`;
    const reserved = runtime.siteReservations.get(key);
    if (reserved !== undefined && reserved !== holderEid) continue;
    if (hasNearbySiteReservation(runtime, holderEid, lot.x, lot.y, 1.05)) continue;
    if (settlementCropOwnerId(centers, lot.x, lot.y) !== settlement.id) continue;
    if (isCropSiteBlocked(world, lot.x, lot.y)) continue;
    runtime.siteReservations.set(key, holderEid);
    return { x: lot.x, y: lot.y, key };
  }
  const overflow = plannedOverflowCrop(
    world,
    runtime,
    holderEid,
    site,
    settlement,
    centers,
  );
  if (overflow !== null) return overflow;
  return null;
}

function plannedOverflowCrop(
  world: World,
  runtime: LifeRuntime,
  holderEid: EntityId,
  site: IslandLifeSettlementSite,
  settlement: LifeSettlement,
  centers: readonly LifeSettlementCropCenter[],
): { x: number; y: number; key: string } | null {
  const map = runtime.map;
  const limit = Math.ceil(site.radius) + 1;
  const candidates: Array<{ x: number; y: number; angle: number; dist: number }> = [];
  for (let dy = -limit; dy <= limit; dy += 1) {
    for (let dx = -limit; dx <= limit; dx += 1) {
      const tx = site.tx + dx;
      const ty = site.ty + dy;
      if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
      const tile = tileAt(map, tx, ty);
      if (tile !== TILE_GRASS) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      const dist = Math.hypot(x - site.x, y - site.y);
      if (dist < LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS) continue;
      if (dist > site.radius - 0.25) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      if (settlementCropOwnerId(centers, x, y) !== settlement.id) continue;
      const key = `${tx},${ty}`;
      const reserved = runtime.siteReservations.get(key);
      if (reserved !== undefined && reserved !== holderEid) continue;
      if (hasNearbySiteReservation(runtime, holderEid, x, y, 1.05)) continue;
      candidates.push({ x, y, angle: Math.atan2(y - site.y, x - site.x), dist });
    }
  }
  candidates.sort((a, b) => a.angle - b.angle || a.dist - b.dist || a.y - b.y || a.x - b.x);
  for (const candidate of candidates) {
    if (isCropSiteBlocked(world, candidate.x, candidate.y)) continue;
    const key = `${Math.floor(candidate.x)},${Math.floor(candidate.y)}`;
    runtime.siteReservations.set(key, holderEid);
    return { x: candidate.x, y: candidate.y, key };
  }
  return null;
}

/** Deterministic crop plot in a safe ring near the settlement center. */
function chooseCropSite(
  world: World,
  runtime: LifeRuntime,
  holderEid: EntityId,
  settlement: LifeSettlement,
  centers: readonly LifeSettlementCropCenter[],
): { x: number; y: number; key: string } | null {
  const map = runtime.map;
  const planned = plannedCropLotFor(
    world,
    runtime,
    holderEid,
    settlement,
    centers,
  );
  if (planned !== null) return planned;
  const candidates: Array<{ x: number; y: number; d2: number }> = [];
  const center: Vec2 = { x: settlement.x, y: settlement.y };
  const baseTx = Math.floor(center.x);
  const baseTy = Math.floor(center.y);
  const minSq = LIFE_SETTLEMENT_BUILD_RING_MIN * LIFE_SETTLEMENT_BUILD_RING_MIN;
  const maxSq = LIFE_CROP_RING_MAX * LIFE_CROP_RING_MAX;
  const span = Math.ceil(LIFE_CROP_RING_MAX) + 1;
  for (let dy = -span; dy <= span; dy += 1) {
    for (let dx = -span; dx <= span; dx += 1) {
      const tx = baseTx + dx;
      const ty = baseTy + dy;
      if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
      const tile = tileAt(map, tx, ty);
      if (tile === TILE_WATER) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      const cx = tx + 0.5;
      const cy = ty + 0.5;
      if (!isPositionWalkable(map, cx, cy, PLAYER_RADIUS)) continue;
      if (!isPositionSafeFromTide(map, cx, cy, PLAYER_RADIUS)) continue;
      const dxc = cx - center.x;
      const dyc = cy - center.y;
      const d2 = dxc * dxc + dyc * dyc;
      if (d2 < minSq || d2 > maxSq) continue;
      // Never plant in another settlement's nearest area (or a contested tie).
      if (settlementCropOwnerId(centers, cx, cy) !== settlement.id) continue;
      candidates.push({ x: cx, y: cy, d2 });
    }
  }
  candidates.sort((a, b) => a.d2 - b.d2 || a.y - b.y || a.x - b.x);
  for (const candidate of candidates) {
    const key = `${Math.floor(candidate.x)},${Math.floor(candidate.y)}`;
    const reserved = runtime.siteReservations.get(key);
    if (reserved !== undefined && reserved !== holderEid) continue;
    if (hasNearbySiteReservation(runtime, holderEid, candidate.x, candidate.y, 1.05)) continue;
    if (isCropSiteBlocked(world, candidate.x, candidate.y)) continue;
    runtime.siteReservations.set(key, holderEid);
    return { x: candidate.x, y: candidate.y, key };
  }
  return null;
}

/** Pure copy of an inventory with rotten stacks removed (frees slots). */
function inventoryWithoutRotten(inv: InventoryComponent): {
  inventory: InventoryComponent;
  removed: number;
} {
  let removed = 0;
  const slots = inv.slots.map((slot) => {
    if (slot && slot.itemId === "rotten") {
      removed += slot.count;
      return null;
    }
    return slot ? cloneSlot(slot) : null;
  });
  return { inventory: { slots }, removed };
}

/** Drop spoiled/rotten stacks so they cannot clog all inventory slots. */
function discardRottenItems(world: World, eid: EntityId): number {
  const inv = getInventory(world, eid);
  const cleaned = inventoryWithoutRotten(inv);
  if (cleaned.removed > 0) world.setComponent(eid, Inventory, cleaned.inventory);
  return cleaned.removed;
}

function addLifeItem(
  world: World,
  eid: EntityId,
  inv: InventoryComponent,
  itemId: string,
  count: number,
  tick: number,
): InventoryComponent | null {
  const direct = addItem(inv, itemId, count, tick);
  if (direct) return direct;
  if (discardRottenItems(world, eid) <= 0) return null;
  return addItem(getInventory(world, eid), itemId, count, tick);
}

function chooseCarriedFood(inv: InventoryComponent): string | null {
  const priority = [
    "cooked_meat",
    "cooked_fish",
    "raw_meat",
    "raw_fish",
    "berry",
  ] as const;
  for (const itemId of priority) {
    if (countItem(inv, itemId) > 0) return itemId;
  }
  return null;
}

function isEmergencyFoodPlan(state: LifeNpcRuntime): boolean {
  if (state.currentGoal !== "eat" || state.plan === null) return false;
  if (state.plan.length === 1 && state.plan[0] === "eat_from_storage") return true;
  if (
    state.plan.length === 2 &&
    state.plan[0] === "harvest_crop" &&
    state.plan[1] === "eat_berries"
  ) {
    return true;
  }
  return (
    state.plan.length === 2 &&
    state.plan[1] === "eat" &&
    (state.plan[0] === "gather_berries" ||
      state.plan[0] === "fish" ||
      state.plan[0] === "hunt")
  );
}

/**
 * When hunger is critical and no food is carried, skip long cooking/fire
 * chains and directly acquire the nearest reachable raw food source.
 */
function chooseEmergencyFoodPlan(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
): string[] | null {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return null;
  const x = transform.x;
  const y = transform.y;
  const tick = ctx.tick;
  const inv = getInventory(world, state.eid);
  const stepPerTick = Math.max(
    0.01,
    ISLAND_LIFE_NPC_SPEED * (ctx.dtMs / 1000),
  );
  const penalized = (actionId: string): boolean =>
    (state.actionPenalties.get(actionId) ?? 0) > tick;
  const candidates: Array<{ ids: string[]; actionId: string; cost: number }> = [];
  const agent = world.getComponent(state.eid, LifeAgent);
  const emergencySettlement = agent
    ? getPersistedSettlement(world, runtime, agent.settlementId)
    : undefined;
  if (
    agent &&
    emergencySettlement !== undefined &&
    emergencySettlement.stage !== "survival" &&
    typeof agent.settlementId === "string"
  ) {
    const storehouse = findOwnSettlementStorehouse(
      world,
      runtime,
      agent,
      x,
      y,
      (storage) => lifeStorageFoodTotal(storage) > 0,
    );
    if (storehouse) {
      const dist = Math.hypot(storehouse.x - x, storehouse.y - y);
      candidates.push({
        ids: ["eat_from_storage"],
        actionId: "eat_from_storage",
        cost: dist / stepPerTick + LIFE_STORAGE_EAT_TICKS + 2,
      });
    }
    if (agent.stage === "village" || agent.stage === "town") {
      const crop = findNearestReadyOwnCrop(world, runtime, agent, x, y);
      if (crop) {
        const dist = Math.hypot(crop.x - x, crop.y - y);
        candidates.push({
          ids: ["harvest_crop", "eat_berries"],
          actionId: "harvest_crop",
          cost: dist / stepPerTick + LIFE_HARVEST_TICKS + 8,
        });
      }
    }
  }
  const berry = findNearestResource(runtime, world, state.eid, ["berry_bush"], x, y);
  if (berry) {
    const dist = Math.hypot(berry.x - x, berry.y - y);
    candidates.push({
      ids: ["gather_berries", "eat"],
      actionId: "gather_berries",
      cost: dist / stepPerTick + 14,
    });
  }
  if (countItem(inv, "fishing_rod") > 0 && hasAnyFishStock(world, runtime)) {
    const target = waterAccessTarget(runtime, x, y);
    const dist = Math.hypot(target.x - x, target.y - y);
    candidates.push({
      ids: ["fish", "eat"],
      actionId: "fish",
      cost: dist / stepPerTick + 40,
    });
  }
  if (countItem(inv, "spear") > 0 && hasAnyPrey(runtime, world)) {
    const prey = findNearestPrey(runtime, world, state.eid, x, y, false);
    if (prey) {
      const dist = Math.hypot(prey.x - x, prey.y - y);
      // Hunt travel plus chase/flee window; only attractive when prey is near.
      candidates.push({
        ids: ["hunt", "eat"],
        actionId: "hunt",
        cost: dist / (stepPerTick * 1.1) + 80,
      });
    }
  }
  if (candidates.length === 0) return null;
  const unpenalized = candidates.filter((entry) => !penalized(entry.actionId));
  const pool = unpenalized.length > 0 ? unpenalized : candidates;
  pool.sort((a, b) => a.cost - b.cost);
  return pool[0]!.ids;
}

/**
 * Move exactly one item from giver to receiver while preserving slot metadata
 * (spoilAtTick/durability). Never refreshes spoil times and conserves counts.
 */
export function transferSharedItemPreservingMetadata(
  giver: InventoryComponent,
  receiver: InventoryComponent,
  itemId: string,
  currentTick: number,
): { giver: InventoryComponent; receiver: InventoryComponent } | null {
  const slotIndex = giver.slots.findIndex(
    (slot) => slot !== null && slot.itemId === itemId && slot.count > 0,
  );
  if (slotIndex < 0) return null;
  const sourceSlot = cloneSlot(giver.slots[slotIndex]!);
  sourceSlot.count = 1;
  const transfer = transferItemsToInventory(receiver, [sourceSlot], currentTick);
  if (transfer.taken !== 1) return null;
  const giverSlots = giver.slots.map((slot) => (slot ? cloneSlot(slot) : null));
  const movedSlot = giverSlots[slotIndex];
  if (!movedSlot) return null;
  movedSlot.count -= 1;
  if (movedSlot.count <= 0) giverSlots[slotIndex] = null;
  return { giver: { slots: giverSlots }, receiver: transfer.inventory };
}

function attemptFoodShare(
  ctx: GameContext,
  runtime: LifeRuntime,
  giverState: LifeNpcRuntime,
  receiverState: LifeNpcRuntime,
  giverAgent: LifeAgentComponent,
  receiverAgent: LifeAgentComponent,
  giverEid: EntityId,
  receiverEid: EntityId,
): { item: string; text: string } | null {
  if (receiverAgent.hunger >= 68 || giverAgent.hunger <= 25) return null;
  const giverInv = getInventory(ctx.world, giverEid);
  const receiverInv = getInventory(ctx.world, receiverEid);
  const bond = getBondEntry(ctx.world, giverEid, receiverState.id);
  const familiarity = bond?.familiarity ?? 0;
  const trust = bond?.trust ?? 0;
  const giverStage = settlementStageOf(giverAgent);
  const communal = giverStage !== "survival";
  const sameSettlement =
    communal &&
    giverAgent.settlementId !== null &&
    giverAgent.settlementId === receiverAgent.settlementId;
  const allowed =
    receiverAgent.hunger < 42 ||
    giverState.traits.altruism > (communal ? 0.3 : 0.4) ||
    familiarity >= 2 ||
    trust >= 5 ||
    sameSettlement;
  if (!allowed) return null;
  if (receiverAgent.hunger >= giverAgent.hunger - 8 && giverAgent.hunger < 65) return null;
  const roll = hash32(ctx.tick, giverEid, receiverEid, SHARE_SALT) % 100;
  const stageShareBonus = communal ? 12 : 0;
  if (roll >= 68 + giverState.traits.altruism * 30 + familiarity * 3 + stageShareBonus) {
    return null;
  }
  const priority = ["cooked_meat", "cooked_fish", "raw_meat", "raw_fish", "berry"] as const;
  let chosen: string | null = null;
  for (const itemId of priority) {
    const count = countItem(giverInv, itemId);
    if (count <= 0) continue;
    if (
      count >= 2 ||
      giverAgent.hunger >= 60 ||
      receiverAgent.hunger < 35 ||
      giverAgent.hunger >= receiverAgent.hunger + 12
    ) {
      chosen = itemId;
      break;
    }
  }
  if (chosen === null) return null;
  const transferred = transferSharedItemPreservingMetadata(
    giverInv,
    receiverInv,
    chosen,
    ctx.tick,
  );
  if (!transferred) return null;
  ctx.world.setComponent(giverEid, Inventory, transferred.giver);
  ctx.world.setComponent(receiverEid, Inventory, transferred.receiver);
  const label = ITEMS[chosen]?.label ?? chosen;
  const text = `${giverAgent.name}把${label}分给了${receiverAgent.name}`;
  const giverTransform = ctx.world.getTransform(giverEid);
  emitLifeEvent(ctx, {
    kind: "share",
    fromId: giverState.id,
    fromName: giverAgent.name,
    toId: receiverState.id,
    toName: receiverAgent.name,
    item: chosen,
    x: giverTransform?.x,
    y: giverTransform?.y,
    text,
  });
  runtime.stats.shares += 1;
  return { item: chosen, text };
}

/** Stage-aware dialogue templates: survival practical, village/town domestic. */
export function lifeStageDialogueLines(stage: LifeStage): string[] {
  if (stage === "survival") {
    return [
      "先找水和吃的，别在林子里待太久。",
      "天黑前记得生火，狼就在附近。",
      "这岛上人少，处处都得小心些。",
    ];
  }
  if (stage === "camp") {
    return [
      "营地的火不能断，大家轮着添点柴。",
      "棚子搭起来就安稳多了，再多搭几个。",
      "打到的吃的分一分，谁也别饿着。",
      "有了仓库，多余的粮和木石就存起来。",
    ];
  }
  if (stage === "village") {
    return [
      "村里现在热闹了，晚上去火边坐坐。",
      "邻里之间互相照应，日子越过越稳。",
      "忙完了就去棚子边歇会儿，聊聊天。",
      "田里的浆果熟了记得收，仓库里也存着粮。",
    ];
  }
  return [
    "村里现在热闹了，晚上去火边坐坐。",
    "邻里之间互相照应，日子越过越稳。",
    "忙完了就去棚子边歇会儿，聊聊天。",
    "田里的浆果熟了记得收，仓库里也存着粮。",
    "工坊里做工具省力，缺材料就去仓库取。",
  ];
}

function buildDialogueText(
  ctx: GameContext,
  runtime: LifeRuntime,
  self: LifeNpcRuntime,
  partner: LifeNpcRuntime,
  agent: LifeAgentComponent,
  partnerAgent: LifeAgentComponent,
  env: { phase: "day" | "night"; weather: WeatherKind; season: SeasonName; coldRisk: boolean },
  share: { giver: "self" | "partner"; item: string } | null,
  bond: LifeBondEntry | undefined,
): string {
  if (share !== null) {
    const label = ITEMS[share.item]?.label ?? share.item;
    if (share.giver === "self") return `这些${label}你拿着，别饿着。`;
    return `谢谢你分我${label}，真是帮了大忙！`;
  }
  const lines: string[] = [];
  lines.push(...lifeStageDialogueLines(settlementStageOf(agent)));
  if (env.phase === "night") {
    lines.push("天黑了，夜里凉，记得靠近火堆。");
    lines.push("晚上别走远，林子里有狼。");
  } else if (env.weather === "rain" || env.weather === "storm") {
    lines.push("下雨了，水边路滑，小心些。");
    lines.push("这场雨过后，草木和鱼都会长起来。");
  } else if (env.weather === "overcast") {
    lines.push("天阴下来了，可能快下雨了。");
  } else {
    lines.push("今天天气不错，适合去水边看看。");
  }
  if (agent.hunger < 50 || partnerAgent.hunger < 50) {
    lines.push("我有点饿了，得去找点吃的。");
    lines.push("你那儿还有吃的吗？浆果和鱼都行。");
  }
  if (agent.thirst < 50 || partnerAgent.thirst < 50) {
    lines.push("我去水边喝过水了，你也别忘了喝水。");
  }
  if (agent.warmth < 55 || (env.coldRisk && agent.warmth < 75)) {
    lines.push("有点冷，生堆篝火会好很多。");
  }
  if (worldShelterCount(ctx.world) > 0) {
    lines.push("那边搭了棚子，夜里可以避避风雨。");
    lines.push("有了棚子，晚上睡觉踏实多了。");
  } else if (worldCampfireCount(ctx.world) > 0) {
    lines.push("火边暖和，大家一起烤点东西吃吧。");
  }
  if (worldKindCount(ctx.world, "storehouse") > 0) {
    lines.push("仓库里存着大家攒下的粮食和木石，缺了就去取。");
  }
  if (worldKindCount(ctx.world, "workshop") > 0) {
    lines.push("有了工坊，做工具省力多了。");
  }
  if (worldKindCount(ctx.world, "crop") > 0) {
    lines.push("田里的浆果长势不错，熟了记得去收。");
  }
  if (worldWolfCount(ctx.world) > 0) {
    lines.push("林子里有狼叫，走路小心些。");
  }
  if ((bond?.talks ?? 0) >= 1) {
    lines.push("上次多谢你照应，往后也互相帮忙。");
  }
  if (lines.length === 0) lines.push("岛上的日子慢慢过，总会好起来的。");
  const index =
    hash32(ctx.tick, hashString(self.id), hashString(partner.id), DIALOGUE_SALT) % lines.length;
  return lines[index] ?? lines[0]!;
}

function worldCampfireCount(world: World): number {
  let count = 0;
  for (const eid of world.findByKind("campfire")) {
    const transform = world.getTransform(eid);
    const fire = world.getComponent(eid, Campfire);
    if (transform?.space === DEFAULT_SPACE && fire?.lit === true) count += 1;
  }
  return count;
}

function worldShelterCount(world: World): number {
  let count = 0;
  for (const eid of world.findByKind("shelter")) {
    const transform = world.getTransform(eid);
    if (transform?.space === DEFAULT_SPACE) count += 1;
  }
  return count;
}

function worldKindCount(world: World, kind: string): number {
  let count = 0;
  for (const eid of world.findByKind(kind)) {
    const transform = world.getTransform(eid);
    if (transform?.space === DEFAULT_SPACE) count += 1;
  }
  return count;
}

function worldWolfCount(world: World): number {
  let count = 0;
  for (const eid of world.findByKind("wolf")) {
    const transform = world.getTransform(eid);
    if (transform?.space === DEFAULT_SPACE) count += 1;
  }
  return count;
}

/**
 * Pure recruitment eligibility check. Membership is intentionally NOT mutated
 * here: the next settlement cadence performs the same bounded spatial
 * assignment (nearest within JOIN_RADIUS, bounded STAY hysteresis) with
 * consistent metrics/events. A member of another established settlement is
 * never stolen; a survival-stage member needs the target clearly closer.
 */
export function lifeSettlementRecruitEligible(
  world: World,
  targetSettlementId: string,
  listenerEid: EntityId,
): boolean {
  if (!world.hasEntity(listenerEid)) return false;
  const listenerAgent = world.getComponent(listenerEid, LifeAgent);
  if (!listenerAgent) return false;
  if (listenerAgent.settlementId === targetSettlementId) return false;
  if (
    listenerAgent.settlementId !== null &&
    settlementStageOf(listenerAgent) !== "survival"
  ) {
    return false;
  }
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) return false;
  const component = world.getComponent(worldEid, LifeSettlements);
  const target = component?.settlements.find(
    (settlement) => settlement.id === targetSettlementId,
  );
  if (!component || !target || target.members < 3) return false;
  const listenerTransform = world.getTransform(listenerEid);
  if (!listenerTransform || listenerTransform.space !== DEFAULT_SPACE) return false;
  const targetDist = Math.hypot(
    listenerTransform.x - target.x,
    listenerTransform.y - target.y,
  );
  if (targetDist > LIFE_SETTLEMENT_JOIN_RADIUS) return false;
  let currentDist: number | null = null;
  for (const settlement of component.settlements) {
    const dist = Math.hypot(
      listenerTransform.x - settlement.x,
      listenerTransform.y - settlement.y,
    );
    if (settlement.id === targetSettlementId) continue;
    if (dist < targetDist - 1e-9) return false;
    if (listenerAgent.settlementId === settlement.id) currentDist = dist;
  }
  if (currentDist !== null && targetDist + 2 > currentDist) return false;
  return true;
}

function tryRecruitToSettlement(
  world: World,
  runtime: LifeRuntime,
  recruiterAgent: LifeAgentComponent,
  listenerEid: EntityId,
  _listenerAgent: LifeAgentComponent,
): boolean {
  const recruiterStage = settlementStageOf(recruiterAgent);
  if (recruiterStage === "survival" || recruiterAgent.settlementId === null) return false;
  const settlement = getPersistedSettlement(world, runtime, recruiterAgent.settlementId);
  if (!settlement || settlement.members < 3) return false;
  // Eligibility only; the next cadence updates membership consistently with
  // metrics and stage events instead of mutating a partial copy here.
  return lifeSettlementRecruitEligible(world, settlement.id, listenerEid);
}

function resolveTalk(
  ctx: GameContext,
  runtime: LifeRuntime,
  self: LifeNpcRuntime,
  partner: LifeNpcRuntime,
  agent: LifeAgentComponent,
  partnerAgent: LifeAgentComponent,
  x: number,
  y: number,
  env: { phase: "day" | "night"; weather: WeatherKind; season: SeasonName; coldRisk: boolean },
): void {
  const world = ctx.world;
  const tick = ctx.tick;
  const pairKey = self.id < partner.id ? `${self.id}|${partner.id}` : `${partner.id}|${self.id}`;
  runtime.pairTalkCooldown.set(pairKey, tick + ISLAND_LIFE_PAIR_COOLDOWN_TICKS);

  updateBond(world, self.eid, partner.id, 6, 2 + (self.traits.altruism > 0.5 ? 1 : 0));
  updateBond(world, partner.eid, self.id, 5, 1);
  agent.social = clampStat(agent.social + NPC_SOCIAL_TALK_GAIN);
  partnerAgent.social = clampStat(partnerAgent.social + NPC_SOCIAL_PARTNER_GAIN);

  let share: { giver: "self" | "partner"; item: string } | null = null;
  const selfShare = attemptFoodShare(
    ctx,
    runtime,
    self,
    partner,
    agent,
    partnerAgent,
    self.eid,
    partner.eid,
  );
  if (selfShare !== null) {
    share = { giver: "self", item: selfShare.item };
  } else {
    const partnerShare = attemptFoodShare(
      ctx,
      runtime,
      partner,
      self,
      partnerAgent,
      agent,
      partner.eid,
      self.eid,
    );
    if (partnerShare !== null) share = { giver: "partner", item: partnerShare.item };
  }
  if (share !== null) {
    updateBond(world, self.eid, partner.id, 2, 2);
    updateBond(world, partner.eid, self.id, 2, 2);
  }
  let recruitment: "self" | "partner" | null = null;
  if (tryRecruitToSettlement(world, runtime, agent, partner.eid, partnerAgent)) {
    recruitment = "self";
  } else if (tryRecruitToSettlement(world, runtime, partnerAgent, self.eid, agent)) {
    recruitment = "partner";
  }
  const bond = getBondEntry(world, self.eid, partner.id);
  const text =
    recruitment === "self"
      ? "我们营地就在附近，跟我们一起过来吧。"
      : recruitment === "partner"
        ? "好，我这就跟你们去营地看看。"
        : buildDialogueText(ctx, runtime, self, partner, agent, partnerAgent, env, share, bond);
  const transform = world.getTransform(self.eid);
  ctx.emitAll("speech", {
    fromId: self.id,
    fromName: agent.name,
    toId: partner.id,
    toName: partnerAgent.name,
    text,
    x: transform?.x ?? x,
    y: transform?.y ?? y,
    tick,
  });
  runtime.stats.talks += 1;
  runtime.stats.speeches += 1;
  self.lastTalkTick = tick;
  if (tick > partner.lastTalkTick) partner.lastTalkTick = tick;

  // Persist partner's updated needs/social immediately; own write happens at
  // the end of the self agent's update.
  world.setComponent(partner.eid, LifeAgent, {
    ...partnerAgent,
    social: clampStat(partnerAgent.social),
  });
}

// ---------------------------------------------------------------------------
// NPC utility goal selection + GOAP state projection
// ---------------------------------------------------------------------------

export interface LifeEnv {
  phase: "day" | "night";
  weather: WeatherKind;
  season: SeasonName;
  coldRisk: boolean;
}

const GOAL_ORDER: Readonly<Record<string, number>> = {
  drink: 0,
  eat: 1,
  warm: 2,
  rest: 3,
  socialize: 4,
  shelter: 5,
  build_storehouse: 6,
  build_workshop: 6,
  farm: 7,
  stockpile: 8,
  task_food: 8,
  task_harvest: 8,
  task_tool: 8,
  heal: 9,
  leisure: 10,
  idle: 11,
};

export interface LifeUtilityContext {
  agent: Pick<
    LifeAgentComponent,
    "hunger" | "thirst" | "energy" | "warmth" | "social" | "health" | "stage"
  >;
  traits: LifeTraits;
  env: LifeEnv;
  tick: number;
  lastTalkTick: number;
  hasFood: boolean;
  hasCooked: boolean;
  hasHerb: boolean;
  shelterNear: boolean;
  /** Settlement needs more shelter capacity for its members (camp+). */
  shelterNeeded: boolean;
  /** Current number of shelters in the settlement (used for coverage urgency). */
  shelterCount: number;
  /** Settlement needs another campfire for its stage (camp+). */
  fireNeeded: boolean;
  leisureReady: boolean;
  settlementCriticalNeeds: number;
  /** Settlement needs its first storehouse (camp+). */
  storehouseNeeded?: boolean;
  /** Settlement needs its first workshop (village/town). */
  workshopNeeded?: boolean;
  /** Settlement has fewer planted crops than its village/town target. */
  farmNeeded?: boolean;
  /** Camp+ storehouse has capacity and the NPC carries surplus above reserves. */
  stockpileReady?: boolean;
  /** Deterministic 0..1 per-islander preference split between farming and workshop. */
  workPreference?: number;
  /** Current count of own-settlement crops (0 triggers mild farm urgency). */
  settlementCrops?: number;
  /** Assigned settlement task goal to bias above routine duties (when safe). */
  guidedGoal?: LifeGoalId;
  guidedScore?: number;
}

export interface LifeUtilityScore {
  goal: LifeGoalId;
  score: number;
}

/** Campfire coverage target that prepares the next stage's threshold. */
export function lifeSettlementCampfireTarget(stage: LifeStage): number {
  if (stage === "camp") return 1;
  if (stage === "village" || stage === "town") return 2;
  return 0;
}

/**
 * Lit campfire coverage target: settled stages keep at least one fire lit so
 * village/town readiness and regression checks reflect a real living hearth.
 */
export function lifeSettlementLitCampfireTarget(stage: LifeStage): number {
  return stage === "survival" ? 0 : 1;
}

/**
 * Pure stage-gated utility scoring. Survival prioritizes water/food/warmth/
 * rest/heal with social only near critical or for immediate sharing; camp
 * socializes moderately and builds for settlement coverage; village/town
 * unlock full socializing and safe baseline leisure.
 */
export function computeLifeGoalScores(input: LifeUtilityContext): LifeUtilityScore[] {
  const { agent, traits, env, tick, lastTalkTick } = input;
  const stage = agent.stage;
  const scores: LifeUtilityScore[] = [];
  const baselineSafe =
    agent.hunger >= 50 &&
    agent.thirst >= 50 &&
    agent.warmth >= 45 &&
    agent.health >= 50;

  if (agent.thirst < 85) {
    let score = (100 - agent.thirst) * 1.5;
    if (agent.thirst < 25) score += 80;
    scores.push({ goal: "drink", score });
  }
  if (agent.hunger < 80) {
    let score = (100 - agent.hunger) * 1.25;
    if (agent.hunger < 30) score += 65;
    if (input.hasFood) score += 10;
    if (input.hasCooked) score += 6;
    scores.push({ goal: "eat", score });
  }
  let warmScore = 0;
  if ((env.coldRisk && agent.warmth < 80) || agent.warmth < 45) {
    warmScore = (100 - agent.warmth) * 1.15;
    if (env.coldRisk) warmScore += 22;
    scores.push({ goal: "warm", score: warmScore });
  }
  if (input.fireNeeded && stage !== "survival") {
    // Coverage maintenance (new hearth / relight or refuel an existing fire)
    // is a persistent community duty, not only a cold-night reaction.
    const coverageScore = 26 + traits.diligence * 14 + (100 - agent.warmth) * 0.1;
    const existing = scores.find((entry) => entry.goal === "warm");
    if (existing) existing.score = Math.max(existing.score, coverageScore);
    else scores.push({ goal: "warm", score: coverageScore });
  }
  if (agent.energy < 68 || (env.phase === "night" && agent.energy < 88)) {
    let score = (100 - agent.energy) * 1.0;
    if (env.phase === "night") score += 14;
    if (agent.energy < 25) score += 50;
    scores.push({ goal: "rest", score });
  }
  if (stage === "survival") {
    const criticalSocial = agent.social < 35;
    const helpNeed =
      input.hasFood &&
      baselineSafe &&
      agent.hunger >= 60 &&
      agent.social < 45;
    if (criticalSocial || helpNeed) {
      let score = (100 - agent.social) * 0.8 + 4 + traits.sociability * 4;
      if (criticalSocial) score += 20;
      scores.push({ goal: "socialize", score });
    }
  } else if (stage === "camp") {
    if (agent.social < 82) {
      let score = ((100 - agent.social) * 0.95 + 6 + traits.sociability * 12) * 0.8;
      if (agent.social < 30) score += 20;
      scores.push({ goal: "socialize", score });
    }
  } else if (agent.social < 82) {
    let score = (100 - agent.social) * 0.95 + 6 + traits.sociability * 12;
    if (agent.social < 30) score += 24;
    if (tick - lastTalkTick > 300) score += 6;
    scores.push({ goal: "socialize", score });
  }
  if (stage === "survival") {
    if (
      !input.shelterNear &&
      (agent.warmth < 55 ||
        env.weather === "rain" ||
        env.weather === "storm" ||
        (env.coldRisk && agent.warmth < 70))
    ) {
      const score = 18 + traits.diligence * 10 + (100 - agent.warmth) * 0.25;
      scores.push({ goal: "shelter", score });
    }
  } else if (input.shelterNeeded) {
    const firstShelterUrgency = input.shelterCount === 0 ? 14 : 0;
    const score =
      26 + firstShelterUrgency + traits.diligence * 14 + (100 - agent.warmth) * 0.05;
    scores.push({ goal: "shelter", score });
  } else if (
    !input.shelterNear &&
    (agent.warmth < 45 || env.weather === "rain" || env.weather === "storm")
  ) {
    scores.push({ goal: "shelter", score: 14 + traits.diligence * 8 });
  }
  const safeForFacility =
    agent.hunger >= 45 &&
    agent.thirst >= 45 &&
    agent.warmth >= 40 &&
    agent.health >= 50 &&
    agent.energy >= 15;
  if (stage !== "survival" && input.storehouseNeeded === true && safeForFacility) {
    const score = 24 + traits.diligence * 12 + (stage === "camp" ? 4 : 6);
    scores.push({ goal: "build_storehouse", score });
  }
  const workPreference = input.workPreference ??
    (traits.homestead ? 0.75 : traits.foodPreference === "berries" ? 0.68 : 0.35);
  const preference = clamp(workPreference, 0, 1);
  if (
    (stage === "village" || stage === "town") &&
    input.workshopNeeded === true &&
    safeForFacility
  ) {
    scores.push({
      goal: "build_workshop",
      score: 26 + traits.diligence * 12 + (1 - preference) * 6,
    });
  }
  if (
    (stage === "village" || stage === "town") &&
    input.farmNeeded === true &&
    safeForFacility
  ) {
    const farmingUrgency = input.settlementCrops === 0 ? 4 : 0;
    scores.push({
      goal: "farm",
      score: 22 + traits.diligence * 10 + preference * 14 + farmingUrgency,
    });
  }
  if (
    stage !== "survival" &&
    input.stockpileReady === true &&
    safeForFacility &&
    agent.hunger >= 50 &&
    agent.thirst >= 50
  ) {
    scores.push({
      goal: "stockpile",
      score: 22 + traits.diligence * 10 + (agent.hunger >= 60 ? 4 : 0),
    });
  }
  if (agent.health < 55) {
    let score = (100 - agent.health) * 0.7 + 22;
    if (input.hasHerb) score += 8;
    scores.push({ goal: "heal", score });
  }
  if (
    (stage === "village" || stage === "town") &&
    input.leisureReady &&
    input.settlementCriticalNeeds === 0 &&
    agent.hunger >= 55 &&
    agent.thirst >= 55 &&
    agent.warmth >= 50 &&
    agent.health >= 60 &&
    agent.energy >= 30
  ) {
    scores.push({ goal: "leisure", score: 8 + traits.sociability * 7 });
  }
  if (input.guidedGoal !== undefined && (input.guidedScore ?? 0) > 0) {
    const guidedGoal = input.guidedGoal;
    const guidedScore = input.guidedScore!;
    const existing = scores.find((entry) => entry.goal === guidedGoal);
    if (existing) existing.score = Math.max(existing.score, guidedScore);
    else scores.push({ goal: guidedGoal, score: guidedScore });
  }
  scores.sort(
    (a, b) =>
      b.score - a.score ||
      (GOAL_ORDER[a.goal] ?? 99) - (GOAL_ORDER[b.goal] ?? 99),
  );
  return scores;
}

function anyNodeWithRemaining(
  runtime: LifeRuntime,
  world: World,
  kinds: readonly ResourceKind[],
): boolean {
  for (const info of runtime.nodes) {
    if (!kinds.includes(info.kind)) continue;
    if (!world.hasEntity(info.eid)) continue;
    const node = world.getComponent(info.eid, ResourceNode);
    if (node && node.remaining > 0) return true;
  }
  return false;
}

function hasAnyPrey(runtime: LifeRuntime, world: World): boolean {
  for (const animal of runtime.animals.values()) {
    if (animal.species !== "rabbit" && animal.species !== "boar") continue;
    if (!world.hasEntity(animal.eid)) continue;
    const health = world.getComponent(animal.eid, Health);
    if (health && health.current > 0) return true;
  }
  return false;
}

function hasAnyFishStock(world: World, runtime: LifeRuntime): boolean {
  const ecology = getLifeEcology(world, runtime);
  if (!ecology) return false;
  const fish = ecology.fish;
  for (let i = 0; i < fish.length; i += 1) {
    if ((fish[i] ?? 0) >= ISLAND_LIFE_FISH_MIN_STOCK) return true;
  }
  return false;
}

function buildPlannerStateForNpc(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  stage: LifeStage,
  metrics: LifeSettlementMetrics | undefined,
  goalId: LifeGoalId,
): LifeState {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  const x = transform?.x ?? 0;
  const y = transform?.y ?? 0;
  const inv = getInventory(world, state.eid);
  const count = (itemId: string): number => countItem(inv, itemId);
  const hasBerry = count("berry") > 0;
  const hasRaw = count("raw_fish") + count("raw_meat") > 0;
  const hasCooked = count("cooked_fish") + count("cooked_meat") > 0;
  const hasFood = hasBerry || hasRaw || hasCooked;
  const settlementId = typeof agent.settlementId === "string" ? agent.settlementId : null;
  const ownFire =
    settlementId !== null
      ? nearestSettlementFire(
          world,
          runtime,
          settlementId,
          x,
          y,
          ISLAND_LIFE_FIRE_SEARCH_RANGE,
          false,
        )
      : null;
  const ownLitFire =
    settlementId !== null
      ? nearestSettlementFire(
          world,
          runtime,
          settlementId,
          x,
          y,
          ISLAND_LIFE_FIRE_SEARCH_RANGE,
          true,
        )
      : null;
  const anyFire = ownFire ?? nearestFire(world, x, y, ISLAND_LIFE_FIRE_SEARCH_RANGE);
  const usableFire =
    ownLitFire ?? nearestLitFire(world, x, y, ISLAND_LIFE_FIRE_SEARCH_RANGE);
  const fireLit =
    usableFire !== null && usableFire.fuelTicks > ISLAND_LIFE_FIRE_LOW_FUEL_TICKS;
  const survivalStage = stage === "survival";
  const shelterNeeded =
    !survivalStage && metrics !== undefined && metrics.shelterCapacity < metrics.members;
  const shelterBuilt = survivalStage
    ? nearestShelter(world, x, y, 35) !== null
    : !shelterNeeded;
  const totalFireDeficit =
    !survivalStage &&
    metrics !== undefined &&
    metrics.campfires < lifeSettlementCampfireTarget(stage);
  const litFireDeficit =
    !survivalStage &&
    metrics !== undefined &&
    metrics.litCampfires < lifeSettlementLitCampfireTarget(stage);
  const forceNewFire = goalId === "warm" && totalFireDeficit;
  const forceFireMaintenance = goalId === "warm" && !forceNewFire && litFireDeficit;
  // Building a new fire uses fireNearby=false to force the build chain;
  // maintaining a lit hearth keeps fireNearby=true + fireLit=false so the
  // planner prefers refuel_fire (relight/low-fuel) over another empty fire.
  const forceFire = forceNewFire || forceFireMaintenance;
  const fireNearby = forceNewFire ? false : anyFire !== null;
  const settlement =
    settlementId !== null ? getPersistedSettlement(world, runtime, settlementId) : undefined;
  const farmStage = stage === "village" || stage === "town";
  const storehouses =
    !survivalStage && settlement !== undefined
      ? listOwnSettlementStorehouses(world, runtime, agent, x, y)
      : [];
  let storageFoodAvailable = false;
  let storageWoodAvailable = false;
  let storageStoneAvailable = false;
  let storageHasCapacity = false;
  for (const info of storehouses) {
    if (lifeStorageFoodTotal(info.storage) > 0) storageFoodAvailable = true;
    if (info.storage.stock.wood > 0) storageWoodAvailable = true;
    if (info.storage.stock.stone > 0) storageStoneAvailable = true;
    if (lifeStorageTotal(info.storage) < info.storage.capacity) storageHasCapacity = true;
  }
  const settlementCrops =
    settlement !== undefined
      ? countOwnedCropsForSettlement(
          world,
          getPersistedSettlementCenters(world, runtime),
          settlement,
        )
      : { total: 0, ready: 0 };
  const cropTarget = lifeSettlementCropTarget(stage, metrics?.members ?? 0);
  const storehouseNeeded =
    !survivalStage &&
    settlement !== undefined &&
    liveSettlementFacilityCount(world, runtime, agent, "storehouse") <
      lifeSettlementStorehouseTarget(stage);
  const workshopNeeded =
    farmStage &&
    settlement !== undefined &&
    liveSettlementFacilityCount(world, runtime, agent, "workshop") <
      lifeSettlementWorkshopTarget(stage);
  const cropNeeded = farmStage && settlement !== undefined && settlementCrops.total < cropTarget;
  const carriedFood =
    count("berry") + count("raw_fish") + count("raw_meat") + count("cooked_fish") + count("cooked_meat");
  const canStockpile =
    !survivalStage &&
    settlement !== undefined &&
    storageHasCapacity &&
    (carriedFood > LIFE_STORAGE_FOOD_RESERVE ||
      count("wood") > LIFE_STORAGE_WOOD_RESERVE ||
      count("stone") > LIFE_STORAGE_STONE_RESERVE);
  const taskFoodActive =
    goalId === "task_food" &&
    !survivalStage &&
    settlement !== undefined &&
    storageHasCapacity;
  const taskHarvestActive =
    goalId === "task_harvest" && farmStage && settlement !== undefined;
  return initialLifePlannerState({
    wood: Math.min(9, count("wood")),
    stone: Math.min(5, count("stone")),
    woodAvailable: anyNodeWithRemaining(runtime, world, ["tree", "driftwood"]),
    stoneAvailable: anyNodeWithRemaining(runtime, world, ["stone"]),
    berriesAvailable: anyNodeWithRemaining(runtime, world, ["berry_bush"]),
    herbAvailable: anyNodeWithRemaining(runtime, world, ["herb"]),
    gameAvailable: hasAnyPrey(runtime, world),
    fishAvailable: hasAnyFishStock(world, runtime),
    hasBerry,
    hasRaw,
    hasCooked,
    hasFood,
    hasHerb: count("herb") > 0,
    hasRod: count("fishing_rod") > 0,
    hasSpear: count("spear") > 0,
    fireNearby,
    fireLit: forceFire ? false : fireLit,
    shelterBuilt: forceFire ? false : shelterBuilt,
    hydrated: agent.thirst >= 85,
    fed: agent.hunger >= 80,
    warm: forceFire ? false : agent.warmth >= 85,
    rested: agent.energy >= 88,
    socialized: agent.social >= 82,
    healed: agent.health >= 70,
    canLeisure: farmStage,
    relaxed: false,
    storageFoodAvailable,
    storageWoodAvailable,
    storageStoneAvailable,
    storehouseBuilt: !storehouseNeeded,
    workshopBuilt: !workshopNeeded,
    canStockpile,
    stockpiled: false,
    canFarm: farmStage,
    cropNeeded,
    plantReady: anyNodeWithRemaining(runtime, world, ["berry_bush"]) || hasBerry,
    cropReady:
      farmStage &&
      settlement !== undefined &&
      findNearestReadyOwnCrop(world, runtime, agent, x, y) !== null,
    cropPlanted: false,
    canTaskStockpile: taskFoodActive,
    canTaskHarvest: taskHarvestActive,
    taskFoodReady: carriedFood > LIFE_STORAGE_FOOD_RESERVE,
    taskFoodDeposited: false,
    taskHarvested: false,
  });
}

function buildCostOverrides(state: LifeNpcRuntime, tick: number): Record<string, number> {
  const overrides: Record<string, number> = {};
  const pref = state.traits.foodPreference;
  // Food-preference traits bias the planner between cheap berries, fishing and
  // hunting, so a mixed population exercises every food chain.
  if (pref === "berries") {
    overrides.gather_berries = 1;
    overrides.eat_berries = 1;
  } else {
    overrides.gather_berries = 8;
    overrides.eat_berries = 6;
  }
  if (pref === "fish") {
    overrides.fish = 1;
    overrides.craft_fishing_rod = 0.5;
    overrides.cook = 0.5;
  } else if (pref === "meat") {
    overrides.hunt = 1;
    overrides.craft_spear = 0.5;
    overrides.cook = 0.5;
  } else if (pref === "any") {
    overrides.fish = 2.5;
    overrides.hunt = 2.5;
  }
  for (const [actionId, untilTick] of state.actionPenalties) {
    if (untilTick <= tick) continue;
    const base = LIFE_GOAP_ACTION_BY_ID[actionId]?.cost ?? 2;
    overrides[actionId] = Math.max(overrides[actionId] ?? 0, base + 100);
  }
  return overrides;
}

function resetNpcPlanState(runtime: LifeRuntime, state: LifeNpcRuntime): void {
  releaseReservations(runtime, state.eid);
  state.plan = null;
  state.planIndex = 0;
  state.activeActionId = null;
  state.targetEid = null;
  state.targetX = null;
  state.targetY = null;
  state.siteKey = null;
  state.progress = 0;
  state.actionStep = 0;
  state.stuckTicks = 0;
  resetLifeMoveProgress(state.nav);
}

function setIdleGoal(state: LifeNpcRuntime): void {
  state.currentGoal = "idle";
}

function thinkNpc(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  env: LifeEnv,
): void {
  const world = ctx.world;
  const tick = ctx.tick;
  state.nextThinkTick = tick + 20 + (hash32(state.eid, tick, 0x9921) % 41);
  const transform = world.getTransform(state.eid);
  if (!transform) return;
  const x = transform.x;
  const y = transform.y;
  if (
    getInventory(world, state.eid).slots.some((slot) => slot?.itemId === "rotten")
  ) {
    discardRottenItems(world, state.eid);
  }
  const inv = getInventory(world, state.eid);
  const hasBerry = countItem(inv, "berry") > 0;
  const hasRaw = countItem(inv, "raw_fish") + countItem(inv, "raw_meat") > 0;
  const hasCooked = countItem(inv, "cooked_fish") + countItem(inv, "cooked_meat") > 0;
  const hasFood = hasBerry || hasRaw || hasCooked;
  const hasHerb = countItem(inv, "herb") > 0;
  const hasSpear = countItem(inv, "spear") > 0;
  const shelterNear = nearestShelter(world, x, y, 35) !== null;
  const stage = settlementStageOf(agent);
  agent.stage = stage;
  const { metrics } = settlementForAgent(world, runtime, agent);
  const shelterNeeded =
    stage !== "survival" &&
    metrics !== undefined &&
    metrics.shelterCapacity < metrics.members;
  const fireNeeded =
    stage !== "survival" &&
    metrics !== undefined &&
    (metrics.campfires < lifeSettlementCampfireTarget(stage) ||
      metrics.litCampfires < lifeSettlementLitCampfireTarget(stage));
  const settlement =
    typeof agent.settlementId === "string"
      ? getPersistedSettlement(world, runtime, agent.settlementId)
      : undefined;
  const farmStage = stage === "village" || stage === "town";
  const settlementCrops =
    settlement !== undefined
      ? countOwnedCropsForSettlement(
          world,
          getPersistedSettlementCenters(world, runtime),
          settlement,
        )
      : { total: 0, ready: 0 };
  const cropTarget = lifeSettlementCropTarget(stage, metrics?.members ?? 0);
  const storehouseNeeded =
    stage !== "survival" &&
    settlement !== undefined &&
    liveSettlementFacilityCount(world, runtime, agent, "storehouse") <
      lifeSettlementStorehouseTarget(stage);
  const workshopNeeded =
    farmStage &&
    settlement !== undefined &&
    liveSettlementFacilityCount(world, runtime, agent, "workshop") <
      lifeSettlementWorkshopTarget(stage);
  const farmNeeded =
    farmStage && settlement !== undefined && settlementCrops.total < cropTarget;
  const carriedFood =
    countItem(inv, "berry") +
    countItem(inv, "raw_fish") +
    countItem(inv, "raw_meat") +
    countItem(inv, "cooked_fish") +
    countItem(inv, "cooked_meat");
  const storehouses =
    stage !== "survival" && settlement !== undefined
      ? listOwnSettlementStorehouses(world, runtime, agent, x, y)
      : [];
  const storageHasCapacity = storehouses.some(
    (info) => lifeStorageTotal(info.storage) < info.storage.capacity,
  );
  const stockpileReady =
    stage !== "survival" &&
    settlement !== undefined &&
    storageHasCapacity &&
    (carriedFood > LIFE_STORAGE_FOOD_RESERVE ||
      countItem(inv, "wood") > LIFE_STORAGE_WOOD_RESERVE ||
      countItem(inv, "stone") > LIFE_STORAGE_STONE_RESERVE);
  const effortRoll = hash32(state.eid, 0x1a7e, 0) / 4294967296;
  const workPreference = clamp(
    0.18 +
      effortRoll * 0.5 +
      (state.traits.homestead ? 0.14 : 0) +
      (state.traits.foodPreference === "berries" ? 0.1 : 0),
    0.05,
    0.95,
  );
  let guidedGoal: LifeGoalId | undefined;
  let guidedScore = 0;
  const taskComponent = world.getComponent(runtime.worldEid, LifeTasks);
  const assignedTask =
    taskComponent !== undefined && typeof agent.settlementId === "string"
      ? taskComponent.tasks.find(
          (task) =>
            task.assigneeId === state.id &&
            task.settlementId === agent.settlementId,
        )
      : undefined;
  const safeForTask =
    agent.hunger >= 50 &&
    agent.thirst >= 50 &&
    agent.warmth >= 40 &&
    agent.health >= 45 &&
    agent.energy >= 30;
  if (assignedTask !== undefined && safeForTask) {
    if (
      assignedTask.kind === "build_storehouse" &&
      stage !== "survival" &&
      storehouseNeeded
    ) {
      guidedGoal = "build_storehouse";
    } else if (
      assignedTask.kind === "build_workshop" &&
      farmStage &&
      workshopNeeded
    ) {
      guidedGoal = "build_workshop";
    } else if (
      assignedTask.kind === "stockpile_food" &&
      stage !== "survival" &&
      settlement !== undefined &&
      storageHasCapacity
    ) {
      guidedGoal = "task_food";
    } else if (
      assignedTask.kind === "harvest_crops" &&
      farmStage &&
      settlement !== undefined &&
      findNearestReadyOwnCrop(world, runtime, agent, x, y) !== null
    ) {
      guidedGoal = "task_harvest";
    } else if (
      assignedTask.kind === "craft_tool" &&
      stage !== "survival" &&
      !hasSpear
    ) {
      guidedGoal = "task_tool";
    }
    if (guidedGoal !== undefined) {
      guidedScore = 28 + state.traits.diligence * 6;
    }
  }
  const scores: LifeUtilityScore[] = computeLifeGoalScores({
    agent: { ...agent, stage },
    traits: state.traits,
    env,
    tick,
    lastTalkTick: state.lastTalkTick,
    hasFood,
    hasCooked,
    hasHerb,
    shelterNear,
    shelterNeeded,
    shelterCount: metrics?.shelters ?? 0,
    fireNeeded,
    leisureReady: tick >= state.nextLeisureTick,
    settlementCriticalNeeds: metrics?.criticalNeeds ?? 0,
    storehouseNeeded,
    workshopNeeded,
    farmNeeded,
    stockpileReady,
    workPreference,
    settlementCrops: settlementCrops.total,
    guidedGoal,
    guidedScore,
  });
  const top = scores[0];
  const activePlan = state.plan !== null && state.planIndex < state.plan.length;

  const tryPlan = (startIndex: number): void => {
    const overrides = buildCostOverrides(state, tick);
    for (let i = startIndex; i < scores.length; i += 1) {
      const candidate = scores[i]!;
      if (candidate.score < 2) break;
      const plannerState = buildPlannerStateForNpc(
        ctx,
        runtime,
        state,
        agent,
        stage,
        metrics,
        candidate.goal,
      );
      const result = planLifeActions(candidate.goal, plannerState, {
        maxExpanded: 3000,
        maxCost: 250,
        costOverrides: overrides,
      });
      if (
        result &&
        result.ids.length > 0 &&
        !result.ids.some((id) => (state.actionPenalties.get(id) ?? 0) > tick)
      ) {
        releaseReservations(runtime, state.eid);
        state.currentGoal = candidate.goal;
        state.plan = result.ids;
        state.planIndex = 0;
        state.activeActionId = null;
        state.targetEid = null;
        state.targetX = null;
        state.targetY = null;
        state.siteKey = null;
        state.progress = 0;
        state.actionStep = 0;
        state.stuckTicks = 0;
        return;
      }
    }
    releaseReservations(runtime, state.eid);
    state.plan = null;
    state.planIndex = 0;
    state.activeActionId = null;
    state.targetEid = null;
    state.targetX = null;
    state.targetY = null;
    state.siteKey = null;
    state.progress = 0;
    state.actionStep = 0;
    setIdleGoal(state);
  };

  if (!activePlan || state.currentGoal === "idle") {
    if (top !== undefined && top.score >= 2) {
      const startIndex = scores.indexOf(top);
      tryPlan(Math.max(0, startIndex));
      if (state.plan === null) setIdleGoal(state);
    } else {
      setIdleGoal(state);
      state.plan = null;
    }
  } else if (top !== undefined && top.goal !== state.currentGoal) {
    const currentScore = scores.find((entry) => entry.goal === state.currentGoal)?.score ?? 0;
    if (!(currentScore > 0 && top.score <= currentScore + 8)) {
      tryPlan(Math.max(0, scores.indexOf(top)));
    }
  }
}

// ---------------------------------------------------------------------------
// NPC action execution handlers
// ---------------------------------------------------------------------------

type ActionStatus = "running" | "done" | "failed" | "superseded";

function moveNpcToward(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  destX: number,
  destY: number,
  speed: number,
  stopRange: number,
): "arrived" | "moving" | "stuck" {
  const result = moveTowardPoint(
    ctx.world,
    runtime.map,
    walls,
    state.eid,
    destX,
    destY,
    speed,
    stopRange,
    ctx.tick,
    ctx.dtMs / 1000,
    state.nav,
  );
  state.stuckTicks = result.stuck ? state.nav.noProgressTicks : 0;
  if (result.arrived) return "arrived";
  if (result.stuck) return "stuck";
  return "moving";
}

function killNpc(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  cause: string,
): void {
  if (state.dead) return;
  const transform = ctx.world.getTransform(state.eid);
  const x = transform?.x ?? 0;
  const y = transform?.y ?? 0;
  releaseReservations(runtime, state.eid);
  runtime.talkReservations.delete(state.eid);
  state.dead = true;
  runtime.stats.npcDeaths += 1;
  runtime.stats.npcDeathsByCause[cause] = (runtime.stats.npcDeathsByCause[cause] ?? 0) + 1;

  if (ctx.world.hasEntity(state.eid)) ctx.world.destroyEntity(state.eid);
  emitLifeEvent(ctx, {
    kind: "death",
    entityId: state.eid,
    name: agent.name,
    cause,
    x,
    y,
    // Client appends the localized cause; keep server text free of raw
    // English cause keys to avoid duplicated/English suffixes.
    text: `${agent.name}倒下了`,
  });
}

function shelterHasCapacity(
  world: World,
  runtime: LifeRuntime,
  shelterEid: EntityId,
  sx: number,
  sy: number,
  capacity: number,
  selfEid: EntityId,
): boolean {
  const ownerComp = world.getComponent(shelterEid, LifeShelter);
  if (ownerComp && world.getComponent(selfEid, LifeAgent)?.id === ownerComp.ownerId) return true;
  let occupants = 0;
  for (const npc of runtime.npcs) {
    if (npc.eid === selfEid || npc.dead) continue;
    const t = world.getTransform(npc.eid);
    if (!t || t.space !== DEFAULT_SPACE) continue;
    if (Math.hypot(t.x - sx, t.y - sy) <= 2.6) occupants += 1;
  }
  return occupants < capacity;
}

function handleDrink(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const map = runtime.map;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  const x = transform.x;
  const y = transform.y;
  if (state.targetX === null || state.targetY === null) {
    const target = waterAccessTarget(runtime, x, y);
    state.targetX = target.x;
    state.targetY = target.y;
  }
  if (isNearWaterAtTick(map, x, y, ISLAND_LIFE_WATER_ACCESS_RANGE, ctx.tick)) {
    agent.action = "drinking";
    state.progress += 1;
    if (state.progress >= ISLAND_LIFE_DRINK_TICKS) {
      agent.thirst = 100;
      runtime.stats.drinks += 1;
      return "done";
    }
    return "running";
  }
  agent.action = "moving";
  const res = moveNpcToward(
    ctx,
    runtime,
    walls,
    state,
    state.targetX,
    state.targetY,
    ISLAND_LIFE_NPC_SPEED,
    ISLAND_LIFE_WATER_STOP_RANGE,
  );
  if (res === "stuck") {
    state.targetX = null;
    state.targetY = null;
    return "failed";
  }
  if (res === "arrived") {
    const arrivedTransform = world.getTransform(state.eid);
    if (
      arrivedTransform &&
      isNearWaterAtTick(
        map,
        arrivedTransform.x,
        arrivedTransform.y,
        ISLAND_LIFE_WATER_ACCESS_RANGE,
        ctx.tick,
      )
    ) {
      return "running";
    }
    // Target centers are prevalidated within range with stop-range margin, so
    // this should only happen if blocked; clear so the next plan can retry.
    state.targetX = null;
    state.targetY = null;
    return "failed";
  }
  return "running";
}

const GATHER_CONFIG: Readonly<
  Record<
    string,
    { kinds: readonly ResourceKind[]; ticks: number }
  >
> = {
  gather_berries: { kinds: ["berry_bush"], ticks: 14 },
  gather_task_berries: { kinds: ["berry_bush"], ticks: 14 },
  gather_wood: { kinds: ["tree", "driftwood"], ticks: 20 },
  gather_stone: { kinds: ["stone"], ticks: 22 },
  gather_herb: { kinds: ["herb"], ticks: 14 },
};

function handleGather(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  actionId: string,
): ActionStatus {
  const world = ctx.world;
  const config = GATHER_CONFIG[actionId];
  if (!config) return "failed";
  if (state.targetEid !== null) {
    const info = findNodeInfo(runtime, state.targetEid);
    const node =
      info !== undefined ? world.getComponent(state.targetEid, ResourceNode) : undefined;
    if (!info || !world.hasEntity(state.targetEid) || !node || node.remaining <= 0) {
      runtime.nodeReservations.delete(state.targetEid);
      state.targetEid = null;
      state.progress = 0;
      state.stuckTicks = 0;
    }
  }
  if (state.targetEid === null) {
    const transform = world.getTransform(state.eid);
    if (!transform) return "failed";
    const info = findNearestResource(
      runtime,
      world,
      state.eid,
      config.kinds,
      transform.x,
      transform.y,
    );
    if (!info) return "failed";
    runtime.nodeReservations.set(info.eid, state.eid);
    state.targetEid = info.eid;
    state.progress = 0;
    state.stuckTicks = 0;
  }
  const info = findNodeInfo(runtime, state.targetEid);
  const node = world.getComponent(state.targetEid, ResourceNode);
  if (!info || !node || node.remaining <= 0) return "failed";
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  const dist = Math.hypot(info.x - transform.x, info.y - transform.y);
  if (dist > ISLAND_LIFE_GATHER_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      info.x,
      info.y,
      ISLAND_LIFE_NPC_SPEED,
      ISLAND_LIFE_GATHER_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "gathering";
  state.progress += 1;
  if (state.progress < config.ticks) return "running";
  const inv = getInventory(world, state.eid);
  const yieldCount = info.kind === "berry_bush" ? 2 : 1;
  const withItem = addLifeItem(
    world,
    state.eid,
    inv,
    info.yieldItem,
    yieldCount,
    ctx.tick,
  );
  if (!withItem) return "failed";
  world.setComponent(state.targetEid, ResourceNode, {
    remaining: node.remaining - 1,
    respawnAtTick: 0,
  });
  world.setComponent(state.eid, Inventory, withItem);
  if (info.kind === "tree") consumeGrassAt(world, runtime, info.x, info.y, 0.2);
  else if (info.kind === "berry_bush" || info.kind === "herb") {
    consumeGrassAt(world, runtime, info.x, info.y, 0.4);
  }
  runtime.nodeReservations.delete(state.targetEid);
  runtime.stats.gathers += 1;
  return "done";
}

function handleCraft(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  actionId: string,
): ActionStatus {
  const world = ctx.world;
  const isSpear = actionId === "craft_spear";
  const itemId = isSpear ? "spear" : "fishing_rod";
  const inputs = isSpear ? { wood: 2, stone: 1 } : { wood: 3, stone: 1 };
  agent.action = "crafting";
  state.progress += 1;
  // A settlement workshop speeds up tool crafting (simple functional bonus).
  const craftTicks =
    liveSettlementFacilityCount(world, runtime, agent, "workshop") > 0
      ? ISLAND_LIFE_WORKSHOP_CRAFT_TICKS
      : ISLAND_LIFE_CRAFT_TICKS;
  if (state.progress < craftTicks) return "running";
  const inv = getInventory(world, state.eid);
  const consumed = consumeInputs(inv, inputs);
  if (!consumed) return "failed";
  let withTool = addItem(consumed, itemId, 1, ctx.tick);
  if (!withTool) {
    const cleaned = inventoryWithoutRotten(consumed);
    if (cleaned.removed > 0) {
      withTool = addItem(cleaned.inventory, itemId, 1, ctx.tick);
    }
  }
  if (!withTool) return "failed";
  world.setComponent(state.eid, Inventory, withTool);
  runtimeStatsCraft(ctx, state, agent, itemId);
  return "done";
}

function runtimeStatsCraft(
  ctx: GameContext,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  itemId: string,
): void {
  const runtime = getLifeRuntime(ctx.world);
  runtime.stats.crafts += 1;
  const transform = ctx.world.getTransform(state.eid);
  emitLifeEvent(ctx, {
    kind: "craft",
    entityId: state.eid,
    name: agent.name,
    by: state.id,
    byName: agent.name,
    x: transform?.x,
    y: transform?.y,
    text: `${agent.name}制作了${ITEMS[itemId]?.label ?? itemId}`,
  });
  recordLifeTaskProgress(ctx, runtime, agent.settlementId, "craft_tool", 1, agent.name);
}

function handleEat(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const inv = getInventory(world, state.eid);
  const itemId = chooseCarriedFood(inv);
  if (itemId === null) return "failed";
  agent.action = "eating";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_EAT_TICKS) return "running";
  const currentInv = getInventory(world, state.eid);
  const chosen = chooseCarriedFood(currentInv);
  if (chosen === null) return "failed";
  const after = removeItem(currentInv, chosen, 1);
  if (!after) return "failed";
  world.setComponent(state.eid, Inventory, after);
  const def = ITEMS[chosen];
  if (def) {
    agent.hunger = clamp(agent.hunger + (def.hunger ?? 0), 0, 100);
    agent.thirst = clamp(agent.thirst + (def.thirst ?? 0), 0, 100);
    agent.health = clamp(agent.health + (def.health ?? 0), 0, 100);
  }
  if (agent.health <= 0) {
    killNpc(ctx, runtime, state, agent, "food");
    return "failed";
  }
  runtime.stats.eats += 1;
  return "done";
}

function handleFish(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const map = runtime.map;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (countItem(getInventory(world, state.eid), "fishing_rod") <= 0) return "failed";
  const x = transform.x;
  const y = transform.y;
  if (state.targetX === null || state.targetY === null) {
    const target = waterAccessTarget(runtime, x, y);
    state.targetX = target.x;
    state.targetY = target.y;
  }
  if (isNearWaterAtTick(map, x, y, ISLAND_LIFE_SHORE_SCAN_RANGE, ctx.tick)) {
    agent.action = "fishing";
    state.progress += 1;
    if (state.progress < ISLAND_LIFE_FISH_TICKS) return "running";
    const cell = findFishCellNear(
      world,
      runtime,
      x,
      y,
      3,
      ISLAND_LIFE_FISH_MIN_STOCK,
    );
    if (cell === null) return "failed";
    const inv = getInventory(world, state.eid);
    const withFish = addLifeItem(world, state.eid, inv, "raw_fish", 1, ctx.tick);
    if (!withFish) return "failed";
    const ecology = getLifeEcology(world, runtime);
    if (!ecology) return "failed";
    const stock = ecology.fish[cell] ?? 0;
    if (stock < ISLAND_LIFE_FISH_MIN_STOCK) return "failed";
    ecology.fish[cell] = round1(Math.max(0, stock - ISLAND_LIFE_FISH_CONSUME));
    world.setComponent(runtime.worldEid, LifeEcology, { ...ecology });
    world.setComponent(state.eid, Inventory, withFish);
    runtime.stats.fish += 1;
    return "done";
  }
  agent.action = "moving";
  const res = moveNpcToward(
    ctx,
    runtime,
    walls,
    state,
    state.targetX,
    state.targetY,
    ISLAND_LIFE_NPC_SPEED,
    ISLAND_LIFE_WATER_STOP_RANGE,
  );
  if (res === "stuck") {
    state.targetX = null;
    state.targetY = null;
    return "failed";
  }
  if (res === "arrived") {
    const arrivedTransform = world.getTransform(state.eid);
    if (
      arrivedTransform &&
      isNearWaterAtTick(
        map,
        arrivedTransform.x,
        arrivedTransform.y,
        ISLAND_LIFE_SHORE_SCAN_RANGE,
        ctx.tick,
      )
    ) {
      return "running";
    }
    state.targetX = null;
    state.targetY = null;
    return "failed";
  }
  return "running";
}

function handleHunt(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  if (countItem(getInventory(world, state.eid), "spear") <= 0) return "failed";
  // Do not let a long chase override life-threatening needs: break off the
  // hunt and let the planner eat/warm/rest instead of collapsing in the field.
  if (
    agent.hunger < 32 ||
    agent.thirst < 32 ||
    agent.warmth < 35 ||
    agent.energy < 22 ||
    agent.health < 40
  ) {
    if (state.targetEid !== null) {
      runtime.preyReservations.delete(state.targetEid);
      state.targetEid = null;
    }
    return "failed";
  }
  let transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  let preyState =
    state.targetEid !== null ? runtime.animals.get(state.targetEid) : undefined;
  if (
    preyState &&
    (preyState.species === "wolf" ||
      !world.hasEntity(preyState.eid) ||
      !world.getComponent(preyState.eid, LifeCreature) ||
      (world.getComponent(preyState.eid, Health)?.current ?? 0) <= 0)
  ) {
    runtime.preyReservations.delete(preyState.eid);
    state.targetEid = null;
    preyState = undefined;
    state.stuckTicks = 0;
  }
  if (!preyState) {
    const prey = findNearestPrey(
      runtime,
      world,
      state.eid,
      transform.x,
      transform.y,
      agent.health < 45,
    );
    if (!prey) return "failed";
    runtime.preyReservations.set(prey.eid, state.eid);
    state.targetEid = prey.eid;
    preyState = runtime.animals.get(prey.eid);
    state.stuckTicks = 0;
  }
  if (!preyState) return "failed";
  const preyTransform = world.getTransform(preyState.eid);
  if (!preyTransform) {
    runtime.preyReservations.delete(preyState.eid);
    state.targetEid = null;
    return "failed";
  }
  agent.action = "hunting";
  const dist = Math.hypot(preyTransform.x - transform.x, preyTransform.y - transform.y);
  if (dist > 1.8) {
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      preyTransform.x,
      preyTransform.y,
      ISLAND_LIFE_HUNT_SPEED,
      1.5,
    );
    if (res === "stuck") {
      runtime.preyReservations.delete(preyState.eid);
      state.targetEid = null;
      return "failed";
    }
    return "running";
  }
  if (ctx.tick < state.huntAttackReadyTick) return "running";
  state.huntAttackReadyTick = ctx.tick + 12;
  const preyHealth = world.getComponent(preyState.eid, Health);
  if (!preyHealth) return "failed";
  const nextHealth = Math.max(0, preyHealth.current - 8);
  world.setComponent(preyState.eid, Health, {
    current: nextHealth,
    max: preyHealth.max,
  });
  if (nextHealth <= 0) {
    const preyEid = preyState.eid;
    const preySpecies = preyState.species;
    const preyX = preyTransform.x;
    const preyY = preyTransform.y;
    if (world.hasEntity(preyEid)) world.destroyEntity(preyEid);
    cleanupAnimalRuntime(runtime, preyEid);
    runtime.stats.animalDeaths[preySpecies] =
      (runtime.stats.animalDeaths[preySpecies] ?? 0) + 1;
    runtime.stats.hunts += 1;
    runtime.stats.animalHunts += 1;
    const inv = getInventory(world, state.eid);
    const meatCount = preySpecies === "boar" ? 3 : 2;
    const withMeat = addLifeItem(world, state.eid, inv, "raw_meat", meatCount, ctx.tick);
    if (withMeat) world.setComponent(state.eid, Inventory, withMeat);
    emitLifeEvent(ctx, {
      kind: "hunt",
      entityId: preyEid,
      species: preySpecies,
      name: agent.name,
      by: state.id,
      byName: agent.name,
      x: preyX,
      y: preyY,
      text: `${agent.name}猎到了${animalSpeciesLabel(preySpecies)}`,
    });
    runtime.preyReservations.delete(preyEid);
    state.targetEid = null;
    return "done";
  }
  if (preyState.species === "boar" && hash32(ctx.tick, state.eid, preyState.eid) % 100 < 30) {
    agent.health = clamp(agent.health - 2, 0, 100);
    if (agent.health <= 0) {
      killNpc(ctx, runtime, state, agent, "boar");
      return "failed";
    }
  }
  return "running";
}

/** Add one wood to an existing campfire (same fuel semantics as refuel). */
function refuelFireWithWood(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  fireEid: EntityId,
): boolean {
  const world = ctx.world;
  const fire = world.getComponent(fireEid, Campfire);
  if (!fire) return false;
  const inv = getInventory(world, state.eid);
  const afterRemove = removeItem(inv, "wood", 1);
  if (!afterRemove) return false;
  const fuelTicks = Math.min(fire.maxFuelTicks, fire.fuelTicks + WOOD_FUEL_TICKS);
  world.setComponent(state.eid, Inventory, afterRemove);
  world.setComponent(fireEid, Campfire, { ...fire, fuelTicks, lit: true });
  runtime.stats.refuels += 1;
  return true;
}

function handleCook(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const inv = getInventory(world, state.eid);
  if (countItem(inv, "raw_fish") <= 0 && countItem(inv, "raw_meat") <= 0) return "failed";
  if (state.targetEid !== null) {
    const fire = world.getComponent(state.targetEid, Campfire);
    const transform = world.getTransform(state.targetEid);
    if (!fire || fire.lit !== true || !transform || transform.space !== DEFAULT_SPACE) {
      state.targetEid = null;
      state.targetX = null;
      state.targetY = null;
    } else {
      state.targetX = transform.x;
      state.targetY = transform.y;
    }
  }
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetEid === null) {
    let fire = nearestLitFire(world, transform.x, transform.y, ISLAND_LIFE_FIRE_SEARCH_RANGE);
    if (!fire) {
      // Plan-time fire may have gone out: walk to the nearest campfire and
      // relight it only after arriving within interaction range (never consume
      // wood remotely).
      const anyFire = nearestFire(world, transform.x, transform.y, ISLAND_LIFE_FIRE_SEARCH_RANGE);
      if (anyFire && countItem(inv, "wood") > 0) {
        fire = { eid: anyFire.eid, x: anyFire.x, y: anyFire.y, fuelTicks: anyFire.fuelTicks };
      }
    }
    if (!fire) return "failed";
    state.targetEid = fire.eid;
    state.targetX = fire.x;
    state.targetY = fire.y;
  }
  if (state.targetX === null || state.targetY === null) return "failed";
  const dist = Math.hypot(state.targetX - transform.x, state.targetY - transform.y);
  if (dist > 2.4) {
    // Abort before the raw food spoils during a long walk so the next plan can
    // fall back to eating raw / other food instead of wasting the meal.
    let soonestSpoil = Infinity;
    for (const slot of inv.slots) {
      if (!slot) continue;
      if (slot.itemId !== "raw_fish" && slot.itemId !== "raw_meat") continue;
      if (typeof slot.spoilAtTick === "number" && slot.spoilAtTick < soonestSpoil) {
        soonestSpoil = slot.spoilAtTick;
      }
    }
    const travelTicks =
      dist / Math.max(0.01, ISLAND_LIFE_NPC_SPEED * (ctx.dtMs / 1000));
    if (Number.isFinite(soonestSpoil) && soonestSpoil - ctx.tick <= travelTicks + ISLAND_LIFE_COOK_TICKS + 10) {
      return "failed";
    }
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      2.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  let fire = world.getComponent(state.targetEid, Campfire);
  if (!fire) return "failed";
  if (fire.lit !== true || fire.fuelTicks < ISLAND_LIFE_COOK_TICKS + 5) {
    if (!refuelFireWithWood(ctx, runtime, state, state.targetEid)) return "failed";
    fire = world.getComponent(state.targetEid, Campfire);
    if (!fire || fire.lit !== true) return "failed";
  }
  agent.action = "cooking";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_COOK_TICKS) return "running";
  const currentInv = getInventory(world, state.eid);
  const rawItem =
    countItem(currentInv, "raw_fish") > 0
      ? "raw_fish"
      : countItem(currentInv, "raw_meat") > 0
        ? "raw_meat"
        : null;
  if (rawItem === null) return "failed";
  const consumed = consumeInputs(currentInv, { [rawItem]: 1 });
  if (!consumed) return "failed";
  const cookedItem = rawItem === "raw_fish" ? "cooked_fish" : "cooked_meat";
  let cooked = addItem(consumed, cookedItem, 1, ctx.tick);
  if (!cooked) {
    const cleaned = inventoryWithoutRotten(consumed);
    if (cleaned.removed > 0) {
      cooked = addItem(cleaned.inventory, cookedItem, 1, ctx.tick);
    }
  }
  if (!cooked) return "failed";
  world.setComponent(state.eid, Inventory, cooked);
  runtime.stats.cooks += 1;
  emitLifeEvent(ctx, {
    kind: "cook",
    entityId: state.eid,
    name: agent.name,
    by: state.id,
    byName: agent.name,
    x: transform.x,
    y: transform.y,
    text: `${agent.name}烤好了${ITEMS[cookedItem]?.label ?? cookedItem}`,
  });
  return "done";
}

function handleBuild(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  actionId: string,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  const isShelter = actionId === "build_shelter";
  const isStorehouse = actionId === "build_storehouse";
  const isWorkshop = actionId === "build_workshop";
  const isFacility = isStorehouse || isWorkshop;
  let facilitySettlement: LifeSettlement | undefined;
  let facilityKind: "storehouse" | "workshop" | null = null;
  if (isFacility) {
    facilityKind = isStorehouse ? "storehouse" : "workshop";
    facilitySettlement = getPersistedSettlement(world, runtime, agent.settlementId);
    if (!facilitySettlement) return "failed";
    const stage = facilitySettlement.stage;
    if (isStorehouse && stage === "survival") return "failed";
    if (isWorkshop && stage !== "village" && stage !== "town") return "failed";
    if (liveSettlementFacilityCount(world, runtime, agent, facilityKind) >= 1) {
      return "superseded";
    }
    const reservationKey = `${facilitySettlement.id}:${facilityKind}`;
    const holder = runtime.facilityReservations.get(reservationKey);
    if (holder !== undefined && holder !== state.eid) return "superseded";
  }
  if (state.targetX === null || state.targetY === null) {
    let ringCenter: Vec2 | null = null;
    if (agent.stage === "camp" || agent.stage === "village" || agent.stage === "town") {
      const settlement = getPersistedSettlement(world, runtime, agent.settlementId);
      if (settlement) ringCenter = { x: settlement.x, y: settlement.y };
    }
    const lotKind: LifeSettlementLotKind = isStorehouse
      ? "storehouse"
      : isWorkshop
        ? "workshop"
        : isShelter
          ? "shelter"
          : "campfire";
    let homeSite: IslandLifeSettlementSite | null = null;
    if (ringCenter === null) {
      const plan = islandLifePlanForMap(ISLAND_LIFE_CONFIG.seed, runtime.map);
      if (plan !== null) homeSite = plannedHomeSiteForAgentId(plan, state.id);
    }
    const site = chooseBuildSite(
      world,
      runtime,
      state.eid,
      transform.x,
      transform.y,
      ringCenter,
      lotKind,
      homeSite,
    );
    if (!site) return "failed";
    state.targetX = site.x;
    state.targetY = site.y;
    state.siteKey = site.key;
    state.progress = 0;
    state.stuckTicks = 0;
    if (isFacility && facilitySettlement && facilityKind) {
      runtime.facilityReservations.set(
        `${facilitySettlement.id}:${facilityKind}`,
        state.eid,
      );
    }
  }
  const dist = Math.hypot(state.targetX - transform.x, state.targetY - transform.y);
  if (dist > ISLAND_LIFE_BUILD_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      ISLAND_LIFE_BUILD_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "building";
  state.progress += 1;
  const required = isStorehouse
    ? LIFE_STOREHOUSE_WORK_TICKS
    : isWorkshop
      ? LIFE_WORKSHOP_WORK_TICKS
      : isShelter
        ? LIFE_SHELTER_WORK_TICKS
        : LIFE_CAMPFIRE_WORK_TICKS;
  if (state.progress < required) return "running";
  if (isFacility && facilitySettlement && facilityKind) {
    const fresh = getPersistedSettlement(world, runtime, agent.settlementId);
    if (!fresh) return "failed";
    if (isStorehouse && fresh.stage === "survival") return "failed";
    if (isWorkshop && fresh.stage !== "village" && fresh.stage !== "town") return "failed";
    if (liveSettlementFacilityCount(world, runtime, agent, facilityKind) >= 1) {
      return "superseded";
    }
    const holder = runtime.facilityReservations.get(`${fresh.id}:${facilityKind}`);
    if (holder !== undefined && holder !== state.eid) return "superseded";
    const ownerAtSite = settlementCropOwnerId(
      getPersistedSettlementCenters(world, runtime),
      state.targetX,
      state.targetY,
    );
    if (ownerAtSite !== fresh.id) return "failed";
  }
  const inv = getInventory(world, state.eid);
  const inputs = isStorehouse
    ? LIFE_STOREHOUSE_COST
    : isWorkshop
      ? LIFE_WORKSHOP_COST
      : isShelter
        ? LIFE_SHELTER_COST
        : LIFE_CAMPFIRE_COST;
  const consumed = consumeInputs(inv, inputs);
  if (!consumed) return "failed";
  world.setComponent(state.eid, Inventory, consumed);
  if (isShelter) {
    const shelterEid = world.createEntity("shelter", {
      transform: { x: state.targetX, y: state.targetY, space: DEFAULT_SPACE },
      components: [
        [LifeShelter, { ownerId: state.id, capacity: LIFE_SHELTER_CAPACITY }],
      ],
    });
    tagSettlementStructure(runtime, agent.settlementId, shelterEid);
    runtime.stats.shelters += 1;
    emitLifeEvent(ctx, {
      kind: "shelter",
      entityId: shelterEid,
      name: agent.name,
      by: state.id,
      byName: agent.name,
      x: state.targetX,
      y: state.targetY,
      text: `${agent.name}搭起了棚子`,
    });
  } else if (isStorehouse) {
    const storehouseEid = world.createEntity("storehouse", {
      transform: { x: state.targetX, y: state.targetY, space: DEFAULT_SPACE },
      components: [[LifeStorage, createLifeStorage(LIFE_STORAGE_CAPACITY)]],
    });
    tagSettlementStructure(runtime, agent.settlementId, storehouseEid);
    runtime.stats.storehousesBuilt += 1;
    emitLifeEvent(ctx, {
      kind: "build",
      entityId: storehouseEid,
      name: agent.name,
      by: state.id,
      byName: agent.name,
      x: state.targetX,
      y: state.targetY,
      buildingKind: "storehouse",
      text: `${agent.name}建起了仓库`,
    });
  } else if (isWorkshop) {
    const workshopEid = world.createEntity("workshop", {
      transform: { x: state.targetX, y: state.targetY, space: DEFAULT_SPACE },
      components: [],
    });
    tagSettlementStructure(runtime, agent.settlementId, workshopEid);
    runtime.stats.workshopsBuilt += 1;
    emitLifeEvent(ctx, {
      kind: "build",
      entityId: workshopEid,
      name: agent.name,
      by: state.id,
      byName: agent.name,
      x: state.targetX,
      y: state.targetY,
      buildingKind: "workshop",
      text: `${agent.name}建起了工坊`,
    });
  } else {
    const fireEid = world.createEntity("campfire", {
      transform: { x: state.targetX, y: state.targetY, space: DEFAULT_SPACE },
      components: [
        [
          Campfire,
          {
            fuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
            maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
            lit: true,
          },
        ],
      ],
    });
    tagSettlementStructure(runtime, agent.settlementId, fireEid);
    runtime.stats.builds += 1;
    emitLifeEvent(ctx, {
      kind: "build",
      entityId: fireEid,
      name: agent.name,
      by: state.id,
      byName: agent.name,
      x: state.targetX,
      y: state.targetY,
      text: `${agent.name}搭起了篝火`,
    });
  }
  if (state.siteKey !== null) runtime.siteReservations.delete(state.siteKey);
  if (isFacility && facilitySettlement && facilityKind) {
    runtime.facilityReservations.delete(`${facilitySettlement.id}:${facilityKind}`);
  }
  return "done";
}

function handleRefuelFire(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  if (countItem(getInventory(world, state.eid), "wood") <= 0) return "failed";
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetEid !== null) {
    const fire = world.getComponent(state.targetEid, Campfire);
    const targetTransform = world.getTransform(state.targetEid);
    if (!fire || !targetTransform || targetTransform.space !== DEFAULT_SPACE) {
      state.targetEid = null;
      state.targetX = null;
      state.targetY = null;
      state.progress = 0;
    } else {
      state.targetX = targetTransform.x;
      state.targetY = targetTransform.y;
    }
  }
  if (state.targetEid === null) {
    let chosen: {
      eid: EntityId;
      x: number;
      y: number;
      lit: boolean;
      fuelTicks: number;
    } | null = null;
    if (typeof agent.settlementId === "string") {
      const ownEids = runtime.settlementStructureEids.get(agent.settlementId);
      if (ownEids !== undefined && ownEids.size > 0) {
        let bestDist = Infinity;
        let fallbackDist = Infinity;
        let fallback: {
          eid: EntityId;
          x: number;
          y: number;
          lit: boolean;
          fuelTicks: number;
        } | null = null;
        for (const eid of ownEids) {
          if (!world.hasEntity(eid) || world.getKind(eid) !== "campfire") continue;
          const fire = world.getComponent(eid, Campfire);
          const t = world.getTransform(eid);
          if (!fire || !t || t.space !== DEFAULT_SPACE) continue;
          const dist = Math.hypot(t.x - transform.x, t.y - transform.y);
          if (dist > ISLAND_LIFE_FIRE_SEARCH_RANGE) continue;
          if (dist < fallbackDist) {
            fallbackDist = dist;
            fallback = {
              eid,
              x: t.x,
              y: t.y,
              lit: fire.lit === true,
              fuelTicks: fire.fuelTicks,
            };
          }
          const needsFuel =
            fire.lit !== true || fire.fuelTicks <= ISLAND_LIFE_FIRE_LOW_FUEL_TICKS;
          if (!needsFuel) continue;
          if (dist < bestDist) {
            bestDist = dist;
            chosen = {
              eid,
              x: t.x,
              y: t.y,
              lit: fire.lit === true,
              fuelTicks: fire.fuelTicks,
            };
          }
        }
        if (!chosen) chosen = fallback;
      }
    }
    if (!chosen) {
      chosen = nearestFire(world, transform.x, transform.y, ISLAND_LIFE_FIRE_SEARCH_RANGE);
      if (chosen && chosen.lit && chosen.fuelTicks > ISLAND_LIFE_FIRE_LOW_FUEL_TICKS) {
        chosen = null;
      }
      if (!chosen) {
        // Fall back to any campfire in range (e.g. another fire was refuelled).
        chosen = nearestFire(world, transform.x, transform.y, ISLAND_LIFE_FIRE_SEARCH_RANGE);
      }
    }
    if (!chosen) return "failed";
    state.targetEid = chosen.eid;
    state.targetX = chosen.x;
    state.targetY = chosen.y;
    state.progress = 0;
  }
  if (state.targetX === null || state.targetY === null) return "failed";
  const dist = Math.hypot(state.targetX - transform.x, state.targetY - transform.y);
  if (dist > 2.2) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      2.0,
    );
    if (res === "stuck") {
      state.targetEid = null;
      state.targetX = null;
      state.targetY = null;
      state.progress = 0;
      return "failed";
    }
    return "running";
  }
  const fire = world.getComponent(state.targetEid, Campfire);
  if (!fire) return "failed";
  agent.action = "building";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_REFUEL_TICKS) return "running";
  const inv = getInventory(world, state.eid);
  const afterRemove = removeItem(inv, "wood", 1);
  if (!afterRemove) return "failed";
  const fuelTicks = Math.min(
    fire.maxFuelTicks,
    fire.fuelTicks + WOOD_FUEL_TICKS,
  );
  world.setComponent(state.eid, Inventory, afterRemove);
  world.setComponent(state.targetEid, Campfire, {
    ...fire,
    fuelTicks,
    lit: true,
  });
  runtime.stats.refuels += 1;
  return "done";
}

function handleWarm(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  actionId: string,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetEid !== null) {
    const targetExists = world.hasEntity(state.targetEid);
    const kind = targetExists ? world.getKind(state.targetEid) : undefined;
    const t = targetExists ? world.getTransform(state.targetEid) : undefined;
    let valid = false;
    if (t && t.space === DEFAULT_SPACE) {
      if (kind === "campfire") {
        valid = world.getComponent(state.targetEid, Campfire)?.lit === true;
      } else if (kind === "shelter") {
        valid = true;
      }
    }
    if (!valid) {
      state.targetEid = null;
      state.targetX = null;
      state.targetY = null;
    } else if (t) {
      state.targetX = t.x;
      state.targetY = t.y;
    }
  }
  if (state.targetEid === null) {
    let chosen: { eid: EntityId; x: number; y: number } | null = null;
    if (actionId === "warm_up_shelter") {
      const shelter = nearestShelter(world, transform.x, transform.y, 60);
      if (shelter) chosen = { eid: shelter.eid, x: shelter.x, y: shelter.y };
    }
    if (!chosen) {
      const searchRange = actionId === "warm_up" ? ISLAND_LIFE_FIRE_SEARCH_RANGE : 30;
      const fire = nearestLitFire(world, transform.x, transform.y, searchRange);
      if (fire) chosen = { eid: fire.eid, x: fire.x, y: fire.y };
      else {
        // Unlit campfire: walk there first, then relight in proximity (never
        // consume wood from across the island).
        const anyFire = nearestFire(world, transform.x, transform.y, searchRange);
        if (
          anyFire &&
          countItem(getInventory(world, state.eid), "wood") > 0
        ) {
          chosen = { eid: anyFire.eid, x: anyFire.x, y: anyFire.y };
        }
      }
    }
    if (!chosen) {
      const shelter = nearestShelter(world, transform.x, transform.y, 60);
      if (shelter) chosen = { eid: shelter.eid, x: shelter.x, y: shelter.y };
    }
    if (!chosen) return "failed";
    state.targetEid = chosen.eid;
    state.targetX = chosen.x;
    state.targetY = chosen.y;
  }
  if (state.targetX === null || state.targetY === null) return "failed";
  const dist = Math.hypot(state.targetX - transform.x, state.targetY - transform.y);
  if (dist > 2.0) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      1.9,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  const kind = world.getKind(state.targetEid);
  if (kind === "campfire") {
    const fire = world.getComponent(state.targetEid, Campfire);
    if (!fire) return "failed";
    if (fire.lit !== true || fire.fuelTicks < ISLAND_LIFE_WARM_TICKS + 5) {
      if (!refuelFireWithWood(ctx, runtime, state, state.targetEid)) return "failed";
      if (world.getComponent(state.targetEid, Campfire)?.lit !== true) return "failed";
    }
  }
  if (kind === "shelter" && !world.hasEntity(state.targetEid)) return "failed";
  agent.action = "warming";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_WARM_TICKS) return "running";
  agent.warmth = 100;
  runtime.stats.warms += 1;
  return "done";
}

function handleRest(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetX === null || state.targetY === null) {
    const shelter = nearestShelter(world, transform.x, transform.y, 30);
    if (
      shelter &&
      shelterHasCapacity(
        world,
        runtime,
        shelter.eid,
        shelter.x,
        shelter.y,
        shelter.capacity,
        state.eid,
      )
    ) {
      state.targetEid = shelter.eid;
      state.targetX = shelter.x;
      state.targetY = shelter.y;
    } else {
      const fire = nearestLitFire(world, transform.x, transform.y, 25);
      if (fire) {
        state.targetEid = fire.eid;
        state.targetX = fire.x;
        state.targetY = fire.y;
      } else {
        state.targetEid = null;
        state.targetX = transform.x;
        state.targetY = transform.y;
      }
    }
    state.progress = 0;
  }
  if (state.targetEid !== null && !world.hasEntity(state.targetEid)) {
    state.targetX = null;
    state.targetY = null;
    state.targetEid = null;
    return "failed";
  }
  const stopRange = state.targetEid !== null ? 1.9 : 0.4;
  const dist = Math.hypot(state.targetX - transform.x, state.targetY - transform.y);
  if (dist > stopRange) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      stopRange - 0.1,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "resting";
  state.progress += 1;
  let restRate = ISLAND_LIFE_REST_ENERGY_PER_SEC;
  if (state.targetEid !== null) {
    const targetKind = world.getKind(state.targetEid);
    if (targetKind === "shelter") restRate += 2.0;
    else if (targetKind === "campfire" && world.getComponent(state.targetEid, Campfire)?.lit === true) {
      restRate += 2.0;
    }
  }
  agent.energy = clamp(agent.energy + restRate * (ctx.dtMs / 1000), 0, 100);
  if (agent.energy >= 88 || state.progress >= ISLAND_LIFE_MAX_REST_TICKS) {
    runtime.stats.rests += 1;
    return "done";
  }
  return "running";
}

function handleSocialize(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  env: LifeEnv,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (ctx.tick - state.lastTalkTick < 60) return "failed";
  if (state.targetEid !== null) {
    const partner = runtime.npcByEid.get(state.targetEid);
    const partnerAgent =
      partner !== undefined ? world.getComponent(state.targetEid, LifeAgent) : undefined;
    if (
      !partner ||
      partner.dead ||
      !world.hasEntity(state.targetEid) ||
      !partnerAgent
    ) {
      runtime.talkReservations.delete(state.targetEid);
      state.targetEid = null;
      state.progress = 0;
      state.stuckTicks = 0;
      return "failed";
    }
  }
  if (state.targetEid === null) {
    const partner = findTalkPartner(
      runtime,
      world,
      state,
      ctx.tick,
      transform.x,
      transform.y,
    );
    if (!partner) return "failed";
    runtime.talkReservations.set(partner.eid, state.eid);
    state.targetEid = partner.eid;
    state.progress = 0;
    state.stuckTicks = 0;
  }
  const partnerState = runtime.npcByEid.get(state.targetEid);
  const partnerAgent = world.getComponent(state.targetEid, LifeAgent);
  const partnerTransform = world.getTransform(state.targetEid);
  if (!partnerState || !partnerAgent || !partnerTransform) return "failed";
  const dist = Math.hypot(
    partnerTransform.x - transform.x,
    partnerTransform.y - transform.y,
  );
  if (dist > ISLAND_LIFE_TALK_RANGE) {
    agent.action = "moving";
    state.progress = 0;
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      partnerTransform.x,
      partnerTransform.y,
      ISLAND_LIFE_NPC_SPEED,
      ISLAND_LIFE_TALK_RANGE - 0.4,
    );
    if (res === "stuck") {
      runtime.talkReservations.delete(state.targetEid);
      state.targetEid = null;
      return "failed";
    }
    return "running";
  }
  agent.action = "talking";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_TALK_TICKS) return "running";
  resolveTalk(
    ctx,
    runtime,
    state,
    partnerState,
    agent,
    { ...partnerAgent },
    transform.x,
    transform.y,
    env,
  );
  runtime.talkReservations.delete(state.targetEid);
  state.targetEid = null;
  return "done";
}

function handleLeisure(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (agent.stage !== "village" && agent.stage !== "town") return "failed";
  const ownEids =
    typeof agent.settlementId === "string"
      ? runtime.settlementStructureEids.get(agent.settlementId)
      : undefined;
  if (state.targetEid !== null) {
    const exists = world.hasEntity(state.targetEid);
    const kind = exists ? world.getKind(state.targetEid) : undefined;
    const target = exists ? world.getTransform(state.targetEid) : undefined;
    const owned = ownEids === undefined || ownEids.has(state.targetEid);
    const valid =
      owned &&
      target !== undefined &&
      target.space === DEFAULT_SPACE &&
      (kind === "shelter" ||
        (kind === "campfire" && world.getComponent(state.targetEid, Campfire)?.lit === true));
    if (!valid) {
      state.targetEid = null;
      state.targetX = null;
      state.targetY = null;
      state.progress = 0;
    } else {
      state.targetX = target.x;
      state.targetY = target.y;
    }
  }
  if (state.targetEid === null) {
    let chosen: { eid: EntityId; x: number; y: number } | null = null;
    // Prefer structures belonging to the member's own settlement; only if
    // no owned map exists yet (freshly restored before cadence) fall back to
    // a bounded nearest search so leisure never wanders across the island.
    if (ownEids !== undefined && ownEids.size > 0) {
      let bestFireDist = Infinity;
      let bestFire: { eid: EntityId; x: number; y: number } | null = null;
      let bestShelterDist = Infinity;
      let bestShelter: { eid: EntityId; x: number; y: number } | null = null;
      for (const eid of ownEids) {
        if (!world.hasEntity(eid)) continue;
        const kind = world.getKind(eid);
        const t = world.getTransform(eid);
        if (!t || t.space !== DEFAULT_SPACE) continue;
        const dist = Math.hypot(t.x - transform.x, t.y - transform.y);
        if (dist > 60) continue;
        if (kind === "campfire" && world.getComponent(eid, Campfire)?.lit === true) {
          if (dist < bestFireDist) {
            bestFireDist = dist;
            bestFire = { eid, x: t.x, y: t.y };
          }
        } else if (kind === "shelter" && dist < bestShelterDist) {
          bestShelterDist = dist;
          bestShelter = { eid, x: t.x, y: t.y };
        }
      }
      chosen = bestFire ?? bestShelter;
    } else {
      const fire = nearestLitFire(world, transform.x, transform.y, LIFE_SETTLEMENT_STAY_RADIUS);
      if (fire) chosen = { eid: fire.eid, x: fire.x, y: fire.y };
      else {
        const shelter = nearestShelter(
          world,
          transform.x,
          transform.y,
          LIFE_SETTLEMENT_STAY_RADIUS,
        );
        if (shelter) chosen = { eid: shelter.eid, x: shelter.x, y: shelter.y };
      }
    }
    if (!chosen) return "failed";
    state.targetEid = chosen.eid;
    state.targetX = chosen.x;
    state.targetY = chosen.y;
    state.progress = 0;
  }
  if (state.targetX === null || state.targetY === null) return "failed";
  const dist = Math.hypot(state.targetX - transform.x, state.targetY - transform.y);
  if (dist > 2.2) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      2.1,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  const kind = world.getKind(state.targetEid);
  if (kind === "campfire" && world.getComponent(state.targetEid, Campfire)?.lit !== true) {
    return "failed";
  }
  agent.action = "relaxing";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_LEISURE_TICKS) return "running";
  agent.social = clampStat(agent.social + 30);
  agent.energy = clampStat(agent.energy + 10);
  runtime.stats.leisures += 1;
  state.nextLeisureTick =
    ctx.tick +
    ISLAND_LIFE_LEISURE_COOLDOWN_TICKS +
    (hash32(state.eid, ctx.tick, 0x1e15) % 240);
  const x = transform.x;
  const y = transform.y;
  emitLifeEvent(ctx, {
    kind: "leisure",
    entityId: state.eid,
    name: agent.name,
    x,
    y,
    text:
      kind === "campfire"
        ? `${agent.name}在篝火边歇息，和邻里闲谈`
        : `${agent.name}在棚子边歇息，和邻里闲谈`,
  });
  return "done";
}

function handleHeal(
  ctx: GameContext,
  runtime: LifeRuntime,
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  if (countItem(getInventory(world, state.eid), "herb") <= 0) return "failed";
  agent.action = "healing";
  state.progress += 1;
  if (state.progress < ISLAND_LIFE_HEAL_TICKS) return "running";
  const inv = getInventory(world, state.eid);
  const after = removeItem(inv, "herb", 1);
  if (!after) return "failed";
  world.setComponent(state.eid, Inventory, after);
  agent.health = clamp(agent.health + (ITEMS.herb?.health ?? 25), 0, 100);
  runtime.stats.heals += 1;
  return "done";
}

function sharedStorageSettlementForAgent(
  world: World,
  runtime: LifeRuntime,
  agent: LifeAgentComponent,
): LifeSettlement | null {
  const settlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (!settlement || settlement.stage === "survival") return null;
  return settlement;
}

function handleWithdraw(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  actionId: string,
): ActionStatus {
  const world = ctx.world;
  if (sharedStorageSettlementForAgent(world, runtime, agent) === null) return "failed";
  const itemId: LifeStorageItemId = actionId === "withdraw_wood" ? "wood" : "stone";
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetEid === null) {
    const info = findOwnSettlementStorehouse(
      world,
      runtime,
      agent,
      transform.x,
      transform.y,
      (storage) =>
        itemId === "wood" ? storage.stock.wood > 0 : storage.stock.stone > 0,
    );
    if (!info) return "failed";
    state.targetEid = info.eid;
    state.progress = 0;
  }
  const storehouseEid = state.targetEid;
  if (!isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)) {
    return "failed";
  }
  const storage = world.getComponent(storehouseEid, LifeStorage);
  const storeTransform = world.getTransform(storehouseEid);
  if (!storage || !storeTransform || storeTransform.space !== DEFAULT_SPACE) return "failed";
  if ((itemId === "wood" ? storage.stock.wood : storage.stock.stone) <= 0) return "failed";
  const dist = Math.hypot(storeTransform.x - transform.x, storeTransform.y - transform.y);
  if (dist > LIFE_STORAGE_INTERACT_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      storeTransform.x,
      storeTransform.y,
      ISLAND_LIFE_NPC_SPEED,
      LIFE_STORAGE_INTERACT_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "storing";
  state.progress += 1;
  if (state.progress < LIFE_STORAGE_WITHDRAW_TICKS) return "running";
  if (
    sharedStorageSettlementForAgent(world, runtime, agent) === null ||
    !isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)
  ) {
    return "failed";
  }
  if (!withdrawStorageItemToInventory(world, state.eid, storehouseEid, itemId, 1, ctx.tick)) {
    return "failed";
  }
  runtime.stats.withdrawals += 1;
  runtime.stats.withdrawnUnits += 1;
  return "done";
}

function handleEatFromStorage(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  if (sharedStorageSettlementForAgent(world, runtime, agent) === null) return "failed";
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetEid === null) {
    const info = findOwnSettlementStorehouse(
      world,
      runtime,
      agent,
      transform.x,
      transform.y,
      (storage) => lifeStorageFoodTotal(storage) > 0,
    );
    if (!info) return "failed";
    state.targetEid = info.eid;
    state.progress = 0;
  }
  const storehouseEid = state.targetEid;
  if (!isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)) {
    return "failed";
  }
  const storage = world.getComponent(storehouseEid, LifeStorage);
  const storeTransform = world.getTransform(storehouseEid);
  if (!storage || !storeTransform || storeTransform.space !== DEFAULT_SPACE) return "failed";
  if (lifeStorageFoodTotal(storage) <= 0) return "failed";
  const dist = Math.hypot(storeTransform.x - transform.x, storeTransform.y - transform.y);
  if (dist > LIFE_STORAGE_INTERACT_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      storeTransform.x,
      storeTransform.y,
      ISLAND_LIFE_NPC_SPEED,
      LIFE_STORAGE_INTERACT_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "eating";
  state.progress += 1;
  if (state.progress < LIFE_STORAGE_EAT_TICKS) return "running";
  if (
    sharedStorageSettlementForAgent(world, runtime, agent) === null ||
    !isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)
  ) {
    return "failed";
  }
  const freshStorage = world.getComponent(storehouseEid, LifeStorage);
  if (!freshStorage) return "failed";
  const itemId = lifeStorageBestFoodItem(freshStorage);
  if (itemId === null) return "failed";
  if (
    !withdrawStorageItemToInventory(world, state.eid, storehouseEid, itemId, 1, ctx.tick)
  ) {
    return "failed";
  }
  const inv = getInventory(world, state.eid);
  const after = removeItem(inv, itemId, 1);
  if (!after) return "failed";
  world.setComponent(state.eid, Inventory, after);
  const def = ITEMS[itemId];
  if (def) {
    agent.hunger = clamp(agent.hunger + (def.hunger ?? 0), 0, 100);
    agent.thirst = clamp(agent.thirst + (def.thirst ?? 0), 0, 100);
    agent.health = clamp(agent.health + (def.health ?? 0), 0, 100);
  }
  if (agent.health <= 0) {
    killNpc(ctx, runtime, state, agent, "food");
    return "failed";
  }
  runtime.stats.eats += 1;
  runtime.stats.storageEats += 1;
  return "done";
}

function depositCarriedSurplusDetailed(
  world: World,
  eid: EntityId,
  storehouseEid: EntityId,
  foodOnly: boolean = false,
): { total: number; food: number } {
  const storage = world.getComponent(storehouseEid, LifeStorage);
  if (!storage) return { total: 0, food: 0 };
  let remainingCapacity = Math.max(0, storage.capacity - lifeStorageTotal(storage));
  if (remainingCapacity <= 0) return { total: 0, food: 0 };
  const inv = getInventory(world, eid);
  let total = 0;
  let food = 0;
  const tryDeposit = (itemId: LifeStorageItemId, wanted: number): void => {
    if (wanted <= 0 || remainingCapacity <= 0) return;
    const available = countItem(getInventory(world, eid), itemId);
    const count = Math.min(available, wanted, remainingCapacity);
    if (count <= 0) return;
    if (!depositInventoryItemToStorage(world, eid, storehouseEid, itemId, count)) return;
    total += count;
    if (itemId !== "wood" && itemId !== "stone") food += count;
    remainingCapacity -= count;
  };
  const foodOrder: readonly LifeStorageItemId[] = [
    "berry",
    "raw_fish",
    "raw_meat",
    "cooked_fish",
    "cooked_meat",
  ];
  let carriedFood = 0;
  for (const itemId of foodOrder) carriedFood += countItem(inv, itemId);
  let foodExcess = Math.max(0, carriedFood - LIFE_STORAGE_FOOD_RESERVE);
  for (const itemId of foodOrder) {
    if (foodExcess <= 0 || remainingCapacity <= 0) break;
    const want = Math.min(foodExcess, countItem(getInventory(world, eid), itemId));
    if (want <= 0) continue;
    const before = total;
    tryDeposit(itemId, want);
    foodExcess -= total - before;
  }
  if (!foodOnly) {
    tryDeposit(
      "wood",
      Math.max(0, countItem(getInventory(world, eid), "wood") - LIFE_STORAGE_WOOD_RESERVE),
    );
    tryDeposit(
      "stone",
      Math.max(
        0,
        countItem(getInventory(world, eid), "stone") - LIFE_STORAGE_STONE_RESERVE,
      ),
    );
  }
  return { total, food };
}

export function depositCarriedSurplus(
  world: World,
  eid: EntityId,
  storehouseEid: EntityId,
): number {
  return depositCarriedSurplusDetailed(world, eid, storehouseEid).total;
}

function handleDepositSurplus(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  if (sharedStorageSettlementForAgent(world, runtime, agent) === null) return "failed";
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  if (state.targetEid === null) {
    const info = findOwnSettlementStorehouse(
      world,
      runtime,
      agent,
      transform.x,
      transform.y,
      (storage) => lifeStorageTotal(storage) < storage.capacity,
    );
    if (!info) return "failed";
    state.targetEid = info.eid;
    state.progress = 0;
  }
  const storehouseEid = state.targetEid;
  if (!isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)) {
    return "failed";
  }
  const storage = world.getComponent(storehouseEid, LifeStorage);
  const storeTransform = world.getTransform(storehouseEid);
  if (!storage || !storeTransform || storeTransform.space !== DEFAULT_SPACE) return "failed";
  if (lifeStorageTotal(storage) >= storage.capacity) return "failed";
  const dist = Math.hypot(storeTransform.x - transform.x, storeTransform.y - transform.y);
  if (dist > LIFE_STORAGE_INTERACT_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      storeTransform.x,
      storeTransform.y,
      ISLAND_LIFE_NPC_SPEED,
      LIFE_STORAGE_INTERACT_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "storing";
  state.progress += 1;
  if (state.progress < LIFE_STORAGE_DEPOSIT_TICKS) return "running";
  if (
    sharedStorageSettlementForAgent(world, runtime, agent) === null ||
    !isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)
  ) {
    return "failed";
  }
  const deposited = depositCarriedSurplusDetailed(world, state.eid, storehouseEid);
  if (deposited.total <= 0) return "failed";
  runtime.stats.deposits += 1;
  runtime.stats.depositedUnits += deposited.total;
  if (deposited.food > 0) {
    recordLifeTaskProgress(
      ctx,
      runtime,
      agent.settlementId,
      "stockpile_food",
      deposited.food,
      agent.name,
    );
  }
  return "done";
}

function handleDepositTaskFood(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  if (sharedStorageSettlementForAgent(world, runtime, agent) === null) return "failed";
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  const activeTask =
    typeof agent.settlementId === "string"
      ? world
          .getComponent(runtime.worldEid, LifeTasks)
          ?.tasks.find(
            (task) =>
              task.settlementId === agent.settlementId &&
              task.kind === "stockpile_food",
          )
      : undefined;
  if (activeTask === undefined) return "superseded";
  if (state.targetEid === null) {
    const info = findOwnSettlementStorehouse(
      world,
      runtime,
      agent,
      transform.x,
      transform.y,
      (storage) => lifeStorageTotal(storage) < storage.capacity,
    );
    if (!info) return "failed";
    state.targetEid = info.eid;
    state.progress = 0;
  }
  const storehouseEid = state.targetEid;
  if (!isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)) {
    return "failed";
  }
  const storage = world.getComponent(storehouseEid, LifeStorage);
  const storeTransform = world.getTransform(storehouseEid);
  if (!storage || !storeTransform || storeTransform.space !== DEFAULT_SPACE) return "failed";
  if (lifeStorageTotal(storage) >= storage.capacity) return "failed";
  const dist = Math.hypot(storeTransform.x - transform.x, storeTransform.y - transform.y);
  if (dist > LIFE_STORAGE_INTERACT_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      storeTransform.x,
      storeTransform.y,
      ISLAND_LIFE_NPC_SPEED,
      LIFE_STORAGE_INTERACT_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "storing";
  state.progress += 1;
  if (state.progress < LIFE_STORAGE_DEPOSIT_TICKS) return "running";
  if (
    sharedStorageSettlementForAgent(world, runtime, agent) === null ||
    !isOwnSettlementStorehouse(world, runtime, agent, storehouseEid)
  ) {
    return "failed";
  }
  const freshTask =
    typeof agent.settlementId === "string"
      ? world
          .getComponent(runtime.worldEid, LifeTasks)
          ?.tasks.find(
            (task) =>
              task.settlementId === agent.settlementId &&
              task.kind === "stockpile_food",
          )
      : undefined;
  if (freshTask === undefined) return "superseded";
  const deposited = depositCarriedSurplusDetailed(
    world,
    state.eid,
    storehouseEid,
    true,
  );
  if (deposited.food <= 0) return "failed";
  runtime.stats.deposits += 1;
  runtime.stats.depositedUnits += deposited.food;
  recordLifeTaskProgress(
    ctx,
    runtime,
    agent.settlementId,
    "stockpile_food",
    deposited.food,
    agent.name,
  );
  return "done";
}

function handlePlantCrop(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  const settlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (!settlement) return "failed";
  if (settlement.stage !== "village" && settlement.stage !== "town") return "failed";
  if (state.actionStep === 0) {
    if (state.targetEid !== null) {
      const info = findNodeInfo(runtime, state.targetEid);
      const node =
        info !== undefined ? world.getComponent(state.targetEid, ResourceNode) : undefined;
      if (!info || !world.hasEntity(state.targetEid) || !node || node.remaining <= 0) {
        runtime.nodeReservations.delete(state.targetEid);
        state.targetEid = null;
        state.progress = 0;
      }
    }
    if (state.targetEid === null) {
      const berryBush = findNearestResource(
        runtime,
        world,
        state.eid,
        ["berry_bush"],
        transform.x,
        transform.y,
      );
      if (berryBush) {
        runtime.nodeReservations.set(berryBush.eid, state.eid);
        state.targetEid = berryBush.eid;
        state.progress = 0;
      } else if (countItem(getInventory(world, state.eid), "berry") > 0) {
        state.actionStep = 1;
        state.progress = 0;
      } else {
        return "failed";
      }
    }
    if (state.actionStep === 0) {
      const info = findNodeInfo(runtime, state.targetEid!);
      const node = world.getComponent(state.targetEid!, ResourceNode);
      if (!info || !node || node.remaining <= 0) return "failed";
      const dist = Math.hypot(info.x - transform.x, info.y - transform.y);
      if (dist > ISLAND_LIFE_GATHER_RANGE) {
        agent.action = "moving";
        const res = moveNpcToward(
          ctx,
          runtime,
          walls,
          state,
          info.x,
          info.y,
          ISLAND_LIFE_NPC_SPEED,
          ISLAND_LIFE_GATHER_RANGE - 0.2,
        );
        if (res === "stuck") return "failed";
        return "running";
      }
      agent.action = "gathering";
      state.progress += 1;
      if (state.progress < LIFE_PLANT_GATHER_TICKS) return "running";
      const inv = getInventory(world, state.eid);
      const withBerry = addLifeItem(world, state.eid, inv, "berry", 1, ctx.tick);
      if (!withBerry) return "failed";
      world.setComponent(state.eid, Inventory, withBerry);
      world.setComponent(state.targetEid!, ResourceNode, {
        remaining: node.remaining - 1,
        respawnAtTick: 0,
      });
      consumeGrassAt(world, runtime, info.x, info.y, 0.4);
      runtime.nodeReservations.delete(state.targetEid!);
      state.targetEid = null;
      state.actionStep = 1;
      state.progress = 0;
      state.stuckTicks = 0;
      return "running";
    }
  }
  const currentTransform = world.getTransform(state.eid);
  if (!currentTransform) return "failed";
  if (state.targetX === null || state.targetY === null) {
    const site = chooseCropSite(
      world,
      runtime,
      state.eid,
      settlement,
      getPersistedSettlementCenters(world, runtime),
    );
    if (!site) return "failed";
    state.targetX = site.x;
    state.targetY = site.y;
    state.siteKey = site.key;
    state.progress = 0;
    state.stuckTicks = 0;
  }
  const dist = Math.hypot(state.targetX - currentTransform.x, state.targetY - currentTransform.y);
  if (dist > ISLAND_LIFE_BUILD_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      state.targetX,
      state.targetY,
      ISLAND_LIFE_NPC_SPEED,
      ISLAND_LIFE_BUILD_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "farming";
  state.progress += 1;
  if (state.progress < LIFE_PLANT_TICKS) return "running";
  const freshSettlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (
    !freshSettlement ||
    (freshSettlement.stage !== "village" && freshSettlement.stage !== "town")
  ) {
    return "failed";
  }
  const freshCenters = getPersistedSettlementCenters(world, runtime);
  if (
    settlementCropOwnerId(freshCenters, state.targetX, state.targetY) !==
    freshSettlement.id
  ) {
    return "failed";
  }
  const cropTarget = lifeSettlementCropTarget(freshSettlement.stage, freshSettlement.members);
  const existingCrops = countOwnedCropsForSettlement(
    world,
    freshCenters,
    freshSettlement,
  ).total;
  if (existingCrops >= cropTarget) {
    // Another member already reached the settlement crop target: do not
    // overshoot; keep the gathered berry in inventory and finish cleanly.
    if (state.siteKey !== null) {
      runtime.siteReservations.delete(state.siteKey);
      state.siteKey = null;
    }
    return "done";
  }
  const inv = getInventory(world, state.eid);
  const after = removeItem(inv, "berry", 1);
  if (!after) return "failed";
  world.setComponent(state.eid, Inventory, after);
  const cropEid = world.createEntity("crop", {
    transform: { x: state.targetX, y: state.targetY, space: DEFAULT_SPACE },
    components: [[Crop, { growth: 0, ready: false }]],
  });
  runtime.stats.cropsPlanted += 1;
  if (state.siteKey !== null) {
    runtime.siteReservations.delete(state.siteKey);
    state.siteKey = null;
  }
  emitLifeEvent(ctx, {
    kind: "plant",
    entityId: cropEid,
    name: agent.name,
    by: state.id,
    byName: agent.name,
    x: state.targetX,
    y: state.targetY,
    item: "berry",
    text: `${agent.name}种下了浆果`,
  });
  return "done";
}

function handleHarvestCrop(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
): ActionStatus {
  const world = ctx.world;
  const transform = world.getTransform(state.eid);
  if (!transform) return "failed";
  const settlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (!settlement) return "failed";
  if (settlement.stage !== "village" && settlement.stage !== "town") return "failed";
  const centers = getPersistedSettlementCenters(world, runtime);
  if (state.targetEid !== null) {
    const crop = world.getComponent(state.targetEid, Crop);
    const cropTransform = world.getTransform(state.targetEid);
    let valid = false;
    if (crop?.ready === true && cropTransform && cropTransform.space === DEFAULT_SPACE) {
      valid = settlementCropOwnerId(centers, cropTransform.x, cropTransform.y) === settlement.id;
    }
    if (!valid) {
      state.targetEid = null;
      state.progress = 0;
    }
  }
  if (state.targetEid === null) {
    const crop = findNearestReadyOwnCrop(world, runtime, agent, transform.x, transform.y);
    if (!crop) return "failed";
    state.targetEid = crop.eid;
    state.progress = 0;
  }
  const cropEid = state.targetEid;
  const cropTransform = world.getTransform(cropEid);
  const crop = world.getComponent(cropEid, Crop);
  if (crop?.ready !== true || !cropTransform || cropTransform.space !== DEFAULT_SPACE) {
    return "failed";
  }
  const dist = Math.hypot(cropTransform.x - transform.x, cropTransform.y - transform.y);
  if (dist > ISLAND_LIFE_GATHER_RANGE) {
    agent.action = "moving";
    const res = moveNpcToward(
      ctx,
      runtime,
      walls,
      state,
      cropTransform.x,
      cropTransform.y,
      ISLAND_LIFE_NPC_SPEED,
      ISLAND_LIFE_GATHER_RANGE - 0.2,
    );
    if (res === "stuck") return "failed";
    return "running";
  }
  agent.action = "gathering";
  state.progress += 1;
  if (state.progress < LIFE_HARVEST_TICKS) return "running";
  const freshSettlement = getPersistedSettlement(world, runtime, agent.settlementId);
  if (
    !freshSettlement ||
    (freshSettlement.stage !== "village" && freshSettlement.stage !== "town")
  ) {
    return "failed";
  }
  const freshCenters = getPersistedSettlementCenters(world, runtime);
  const freshCrop = world.getComponent(cropEid, Crop);
  const freshTransform = world.getTransform(cropEid);
  if (
    !freshCrop ||
    freshCrop.ready !== true ||
    !freshTransform ||
    freshTransform.space !== DEFAULT_SPACE ||
    settlementCropOwnerId(freshCenters, freshTransform.x, freshTransform.y) !==
      freshSettlement.id
  ) {
    return "failed";
  }
  const inv = getInventory(world, state.eid);
  const withBerries = addLifeItem(
    world,
    state.eid,
    inv,
    "berry",
    CROP_BERRY_YIELD,
    ctx.tick,
  );
  if (!withBerries) return "failed";
  world.setComponent(state.eid, Inventory, withBerries);
  world.setComponent(cropEid, Crop, { growth: 0, ready: false });
  runtime.stats.cropsHarvested += 1;
  const curTransform = world.getTransform(state.eid);
  emitLifeEvent(ctx, {
    kind: "harvest",
    entityId: cropEid,
    name: agent.name,
    by: state.id,
    byName: agent.name,
    x: curTransform?.x ?? freshTransform.x,
    y: curTransform?.y ?? freshTransform.y,
    item: "berry",
    count: CROP_BERRY_YIELD,
    text: `${agent.name}收获了浆果`,
  });
  recordLifeTaskProgress(
    ctx,
    runtime,
    freshSettlement.id,
    "harvest_crops",
    1,
    agent.name,
  );
  return "done";
}

function executeNpcAction(
  ctx: GameContext,
  runtime: LifeRuntime,
  walls: readonly WallCollider[],
  state: LifeNpcRuntime,
  agent: LifeAgentComponent,
  actionId: string,
  env: LifeEnv,
): ActionStatus {
  if (actionId === "drink") return handleDrink(ctx, runtime, walls, state, agent);
  if (actionId in GATHER_CONFIG) {
    return handleGather(ctx, runtime, walls, state, agent, actionId);
  }
  if (actionId === "craft_spear" || actionId === "craft_fishing_rod") {
    return handleCraft(ctx, runtime, state, agent, actionId);
  }
  if (actionId === "fish") return handleFish(ctx, runtime, walls, state, agent);
  if (actionId === "hunt") return handleHunt(ctx, runtime, walls, state, agent);
  if (actionId === "cook") return handleCook(ctx, runtime, walls, state, agent);
  if (actionId === "eat" || actionId === "eat_berries" || actionId === "eat_raw") {
    return handleEat(ctx, runtime, state, agent);
  }
  if (actionId === "eat_from_storage") {
    return handleEatFromStorage(ctx, runtime, walls, state, agent);
  }
  if (
    actionId === "build_campfire" ||
    actionId === "build_shelter" ||
    actionId === "build_storehouse" ||
    actionId === "build_workshop"
  ) {
    return handleBuild(ctx, runtime, walls, state, agent, actionId);
  }
  if (actionId === "withdraw_wood" || actionId === "withdraw_stone") {
    return handleWithdraw(ctx, runtime, walls, state, agent, actionId);
  }
  if (actionId === "deposit_surplus") {
    return handleDepositSurplus(ctx, runtime, walls, state, agent);
  }
  if (actionId === "deposit_task_food") {
    return handleDepositTaskFood(ctx, runtime, walls, state, agent);
  }
  if (actionId === "plant_crop") {
    return handlePlantCrop(ctx, runtime, walls, state, agent);
  }
  if (actionId === "harvest_crop" || actionId === "harvest_task_crop") {
    return handleHarvestCrop(ctx, runtime, walls, state, agent);
  }
  if (actionId === "refuel_fire") {
    return handleRefuelFire(ctx, runtime, walls, state, agent);
  }
  if (actionId === "warm_up" || actionId === "warm_up_shelter") {
    return handleWarm(ctx, runtime, walls, state, agent, actionId);
  }
  if (actionId === "rest") return handleRest(ctx, runtime, walls, state, agent);
  if (actionId === "socialize") {
    return handleSocialize(ctx, runtime, walls, state, agent, env);
  }
  if (actionId === "leisure") return handleLeisure(ctx, runtime, walls, state, agent);
  if (actionId === "heal") return handleHeal(ctx, runtime, state, agent);
  return "failed";
}

// ---------------------------------------------------------------------------
// NPC system
// ---------------------------------------------------------------------------

export const lifeAgentSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const runtime = getLifeRuntime(world);
  if (!runtime) return;
  const dtSec = ctx.dtMs / 1000;
  const walls = defaultSpaceWalls(world);
  const worldEid = runtime.worldEid;
  const clock = world.getComponent(worldEid, WorldClock);
  const weather: WeatherKind = world.getComponent(worldEid, Weather)?.kind ?? "clear";
  const season: SeasonName = world.getComponent(worldEid, Season)?.name ?? "spring";
  const phase: "day" | "night" = clock?.phase ?? "day";
  const coldRisk =
    phase === "night" || weather === "rain" || weather === "storm" || season === "winter";
  const env: LifeEnv = { phase, weather, season, coldRisk };

  const litFires: Array<{ x: number; y: number }> = [];
  for (const eid of world.findByKind("campfire")) {
    const fire = world.getComponent(eid, Campfire);
    const transform = world.getTransform(eid);
    if (fire?.lit === true && transform?.space === DEFAULT_SPACE) {
      litFires.push({ x: transform.x, y: transform.y });
    }
  }
  const shelters: Array<{ x: number; y: number }> = [];
  for (const eid of world.findByKind("shelter")) {
    const transform = world.getTransform(eid);
    if (transform?.space === DEFAULT_SPACE) shelters.push({ x: transform.x, y: transform.y });
  }
  const coldSeverity =
    (phase === "night" ? 1.1 : 0) +
    (weather === "rain" ? 0.8 : 0) +
    (weather === "storm" ? 1.4 : 0) +
    (season === "winter" ? 0.6 : 0);

  for (const state of runtime.npcs) {
    if (state.dead) continue;
    if (!world.hasEntity(state.eid)) {
      state.dead = true;
      releaseReservations(runtime, state.eid);
      continue;
    }
    const comp = world.getComponent(state.eid, LifeAgent);
    if (!comp) continue;
    const agent: LifeAgentComponent = { ...comp };
    const transform = world.getTransform(state.eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;

    let nearWarm = false;
    for (const fire of litFires) {
      if (Math.hypot(fire.x - transform.x, fire.y - transform.y) <= CAMPFIRE_RANGE) {
        nearWarm = true;
        break;
      }
    }
    if (!nearWarm) {
      for (const shelter of shelters) {
        if (Math.hypot(shelter.x - transform.x, shelter.y - transform.y) <= 2.8) {
          nearWarm = true;
          break;
        }
      }
    }

    const coldNow = coldRisk && !nearWarm;
    agent.hunger = clamp(
      agent.hunger - NPC_HUNGER_DECAY_PER_SEC * (coldNow ? 1.25 : 1) * dtSec,
      0,
      100,
    );
    const thirstMultiplier = weather === "storm" ? 0.5 : weather === "rain" ? 0.6 : 1;
    agent.thirst = clamp(
      agent.thirst - NPC_THIRST_DECAY_PER_SEC * thirstMultiplier * dtSec,
      0,
      100,
    );
    agent.energy = clamp(agent.energy - NPC_ENERGY_DECAY_PER_SEC * dtSec, 0, 100);
    if (nearWarm) {
      agent.warmth = clamp(agent.warmth + NPC_WARM_RECOVER_PER_SEC * dtSec, 0, 100);
    } else {
      agent.warmth = clamp(
        agent.warmth - (NPC_BASE_WARMTH_DECAY_PER_SEC + coldSeverity) * dtSec,
        0,
        100,
      );
    }
    agent.social = clamp(agent.social - NPC_SOCIAL_DECAY_PER_SEC * dtSec, 0, 100);
    let health = agent.health;
    if (agent.hunger <= 0) health -= 1.2 * dtSec;
    if (agent.thirst <= 0) health -= 1.6 * dtSec;
    if (agent.warmth <= 0) health -= 1.0 * dtSec;
    if (agent.energy <= 0) health -= 0.8 * dtSec;
    if (
      agent.hunger > 40 &&
      agent.thirst > 40 &&
      agent.warmth > 30 &&
      agent.energy > 15 &&
      health < 100
    ) {
      health += NPC_HEALTH_REGEN_PER_SEC * dtSec;
    }
    agent.health = clamp(health, 0, 100);
    if (agent.health <= 0) {
      const cause =
        agent.thirst <= 0
          ? "dehydration"
          : agent.hunger <= 0
            ? "starvation"
            : agent.warmth <= 0
              ? "cold"
              : "exhaustion";
      killNpc(ctx, runtime, state, agent, cause);
      continue;
    }

    if (tick >= state.nextThinkTick) {
      thinkNpc(ctx, runtime, state, agent, env);
    }

    if (state.plan !== null) {
      const currentAction =
        state.planIndex < state.plan.length ? state.plan[state.planIndex]! : null;
      if (currentAction !== null) {
        // Interrupt only non-survival plans (rest/warm/socialize/shelter/heal)
        // when a critical need appears. Drink/eat plans are never cancelled by
        // the other critical need (avoids an interrupt/replan loop when both
        // hunger and thirst are low).
        const survivalGoal = state.currentGoal === "drink" || state.currentGoal === "eat";
        if (!survivalGoal && (agent.thirst < 12 || agent.hunger < 10)) {
          resetNpcPlanState(runtime, state);
          state.currentGoal = "idle";
          state.nextThinkTick = tick + 1;
          agent.action = "idle";
        }
      }
    }

    // Emergency food override: when hunger is critical and any edible item is
    // carried, eat it immediately instead of walking a longer cooking chain;
    // otherwise acquire the nearest raw food source directly.
    if (agent.hunger < ISLAND_LIFE_EMERGENCY_EAT_HUNGER) {
      const plannedAction =
        state.plan !== null && state.planIndex < state.plan.length
          ? state.plan[state.planIndex]!
          : null;
      const inv = getInventory(world, state.eid);
      const edible =
        countItem(inv, "cooked_meat") +
          countItem(inv, "cooked_fish") +
          countItem(inv, "raw_meat") +
          countItem(inv, "raw_fish") +
          countItem(inv, "berry") >
        0;
      if (edible) {
        if (plannedAction !== "eat") {
          resetNpcPlanState(runtime, state);
          state.plan = ["eat"];
          state.planIndex = 0;
          state.currentGoal = "eat";
          state.nextThinkTick = tick + 20;
        }
      } else if (!isEmergencyFoodPlan(state)) {
        const plan = chooseEmergencyFoodPlan(ctx, runtime, state);
        if (plan !== null) {
          resetNpcPlanState(runtime, state);
          state.plan = plan;
          state.planIndex = 0;
          state.currentGoal = "eat";
          state.nextThinkTick = tick + 20;
        }
      }
    }

    const actionId =
      state.plan !== null && state.planIndex < state.plan.length
        ? state.plan[state.planIndex]!
        : null;
    if (actionId !== null) {
      if (state.activeActionId !== actionId) {
        releaseReservations(runtime, state.eid);
        state.activeActionId = actionId;
        state.targetEid = null;
        state.targetX = null;
        state.targetY = null;
        state.siteKey = null;
        state.progress = 0;
        state.actionStep = 0;
        state.stuckTicks = 0;
        resetLifeMoveProgress(state.nav);
      }
      const status = executeNpcAction(ctx, runtime, walls, state, agent, actionId, env);
      if (!world.hasEntity(state.eid) || state.dead) continue;
      if (status === "failed" || status === "superseded") {
        releaseReservations(runtime, state.eid);
        if (status === "failed") {
          runtime.stats.actionFailures[actionId] =
            (runtime.stats.actionFailures[actionId] ?? 0) + 1;
        }
        state.actionPenalties.set(actionId, tick + 320);
        state.plan = null;
        state.planIndex = 0;
        state.activeActionId = null;
        state.targetEid = null;
        state.targetX = null;
        state.targetY = null;
        state.siteKey = null;
        state.progress = 0;
        state.actionStep = 0;
        state.stuckTicks = 0;
        resetLifeMoveProgress(state.nav);
        state.nextThinkTick = tick + 3 + (hash32(state.eid, tick, 0xfa11) % 5);
        agent.action = "idle";
      } else if (status === "done") {
        releaseReservations(runtime, state.eid);
        state.actionPenalties.delete(actionId);
        state.planIndex += 1;
        state.activeActionId = null;
        state.targetEid = null;
        state.targetX = null;
        state.targetY = null;
        state.siteKey = null;
        state.progress = 0;
        state.actionStep = 0;
        state.stuckTicks = 0;
        resetLifeMoveProgress(state.nav);
        if (state.plan !== null && state.planIndex >= state.plan.length) {
          state.plan = null;
          state.planIndex = 0;
          state.currentGoal = "idle";
          state.nextThinkTick = Math.min(state.nextThinkTick, tick + 1);
          agent.action = "idle";
        }
      }
    } else {
      state.currentGoal = "idle";
      agent.action = "idle";
      if (
        state.idleTargetX === null ||
        state.idleTargetY === null
      ) {
        if (tick >= state.idleNextWanderTick) {
          const angle = (hash32(state.eid, tick, 0x1d1e) / 4294967296) * Math.PI * 2;
          const radius = 1.5 + (hash32(state.eid, tick, 0x1d1f) % 300) / 100;
          const tx = transform.x + Math.cos(angle) * radius;
          const ty = transform.y + Math.sin(angle) * radius;
          if (
            isPositionWalkable(runtime.map, tx, ty, PLAYER_RADIUS) &&
            isPositionSafeFromTide(runtime.map, tx, ty, PLAYER_RADIUS)
          ) {
            state.idleTargetX = tx;
            state.idleTargetY = ty;
          }
          state.idleNextWanderTick = tick + 150 + (hash32(state.eid, tick, 0x1d20) % 180);
        }
      } else {
        const res = moveNpcToward(
          ctx,
          runtime,
          walls,
          state,
          state.idleTargetX,
          state.idleTargetY,
          ISLAND_LIFE_NPC_SPAWN_SPEED,
          0.35,
        );
        if (res !== "moving") {
          state.idleTargetX = null;
          state.idleTargetY = null;
        }
      }
    }
    if (!world.hasEntity(state.eid) || state.dead) continue;

    agent.goal = state.currentGoal;
    agent.hunger = clampStat(agent.hunger);
    agent.thirst = clampStat(agent.thirst);
    agent.energy = clampStat(agent.energy);
    agent.warmth = clampStat(agent.warmth);
    agent.social = clampStat(agent.social);
    agent.health = clampStat(agent.health);
    world.setComponent(state.eid, LifeAgent, agent);
  }
  persistLifeStats(world, runtime);
};

/** Ordered island-life systems appended after survivalSystems. */
export const islandLifeSystems: readonly System[] = [
  lifeEcologySystem,
  lifeAnimalSystem,
  lifeSettlementSystem,
  lifeAgentSystem,
];

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

export interface IslandLifeStats {
  scenario: typeof ISLAND_LIFE_SCENARIO;
  npcCount: number;
  survivors: number;
  deaths: number;
  deathsByCause: Record<string, number>;
  avgNeeds: {
    hunger: number;
    thirst: number;
    energy: number;
    warmth: number;
    social: number;
    health: number;
  };
  minNeeds: {
    hunger: number;
    thirst: number;
    energy: number;
    warmth: number;
    social: number;
    health: number;
  };
  goals: Record<string, number>;
  actions: Record<string, number>;
  actionTotals: {
    eats: number;
    drinks: number;
    cooks: number;
    fish: number;
    hunts: number;
    crafts: number;
    builds: number;
    shelters: number;
    gathers: number;
    warms: number;
    rests: number;
    heals: number;
    refuels: number;
    leisure: number;
    deposit: number;
    withdraw: number;
    eat_from_storage: number;
    plant: number;
    harvest: number;
    build_storehouse: number;
    build_workshop: number;
  };
  storage: {
    storehouses: number;
    capacity: number;
    total: number;
    food: number;
    wood: number;
    stone: number;
    deposits: number;
    withdrawals: number;
    depositedUnits: number;
    withdrawnUnits: number;
  };
  cropPlanted: number;
  cropHarvested: number;
  cropsPlanted: number;
  cropsReady: number;
  tasks: {
    active: number;
    created: number;
    completed: number;
    expired: number;
    completedByKind: Record<LifeTaskKind, number>;
    goals: LifeSettlementGoal[];
    list: LifeTask[];
  };
  settlements: {
    count: number;
    totalMembers: number;
    unaffiliated: number;
    byStage: Record<LifeStage, number>;
    transitions: {
      founded: number;
      merged: number;
      advanced: number;
      regressed: number;
      dissolved: number;
    };
    list: LifeSettlement[];
  };
  social: {
    talks: number;
    speeches: number;
    shares: number;
    bondEntries: number;
    bondedPairs: number;
  };
  animals: {
    counts: Record<LifeSpecies, number>;
    herds: {
      count: number;
      bySpecies: Record<LifeSpecies, number>;
      list: Array<{
        id: string;
        species: LifeSpecies;
        members: number;
        x: number;
        y: number;
      }>;
    };
    births: Record<LifeSpecies, number>;
    deaths: Record<LifeSpecies, number>;
    predation: number;
    hunts: number;
    grazes: number;
    animalDrinks: number;
    animalHunts: number;
  };
  actionFailures: Record<string, number>;
  ecology: {
    cells: number;
    grassTotal: number;
    grassAvg: number;
    moistureAvg: number;
    fishTotal: number;
    grassCells: number;
    waterCells: number;
  };
  resources: {
    total: number;
    remaining: number;
    depleted: number;
    byKind: Record<string, { total: number; remaining: number; depleted: number }>;
    recovered: Record<string, number>;
  };
  structures: {
    campfires: number;
    litCampfires: number;
    shelters: number;
    storehouses: number;
    workshops: number;
  };
}

function emptyNeedsStats(): {
  hunger: number;
  thirst: number;
  energy: number;
  warmth: number;
  social: number;
  health: number;
} {
  return { hunger: 0, thirst: 0, energy: 0, warmth: 0, social: 0, health: 0 };
}

export function getIslandLifeStats(world: World): IslandLifeStats {
  // Observation only: never create the transient runtime or seed schedules.
  const runtime = runtimeByWorld.get(world);
  const worldEid = runtime?.worldEid ?? getWorldEntity(world);
  const ecology =
    worldEid !== undefined ? world.getComponent(worldEid, LifeEcology) : undefined;
  const stats =
    runtime !== undefined
      ? runtime.stats
      : ecology?.stats !== undefined
        ? ecology.stats
        : createEmptyCounters();
  const map = runtime?.map ?? SURVIVAL_MAP;
  const cellData = runtime?.cellData ?? getLifeCellMapData(map, ISLAND_LIFE_CONFIG.seed);
  const agents: LifeAgentComponent[] = [];
  for (const eid of world.query(LifeAgent)) {
    if (!world.hasEntity(eid)) continue;
    if (world.getTransform(eid)?.space !== DEFAULT_SPACE) continue;
    const agent = world.getComponent(eid, LifeAgent);
    if (agent) agents.push(agent);
  }
  const goals: Record<string, number> = {};
  const actions: Record<string, number> = {};
  const avg = emptyNeedsStats();
  const min = {
    hunger: 100,
    thirst: 100,
    energy: 100,
    warmth: 100,
    social: 100,
    health: 100,
  };
  for (const agent of agents) {
    goals[agent.goal] = (goals[agent.goal] ?? 0) + 1;
    actions[agent.action] = (actions[agent.action] ?? 0) + 1;
    for (const key of [
      "hunger",
      "thirst",
      "energy",
      "warmth",
      "social",
      "health",
    ] as const) {
      avg[key] += agent[key];
      if (agent[key] < min[key]) min[key] = agent[key];
    }
  }
  if (agents.length > 0) {
    for (const key of [
      "hunger",
      "thirst",
      "energy",
      "warmth",
      "social",
      "health",
    ] as const) {
      avg[key] = Math.round((avg[key] / agents.length) * 10) / 10;
    }
  } else {
    for (const key of [
      "hunger",
      "thirst",
      "energy",
      "warmth",
      "social",
      "health",
    ] as const) {
      min[key] = 0;
    }
  }

  let bondEntries = 0;
  const pairKeys = new Set<string>();
  for (const eid of world.query(LifeBonds)) {
    if (world.getTransform(eid)?.space !== DEFAULT_SPACE) continue;
    const bonds = world.getComponent(eid, LifeBonds);
    const selfId = world.getComponent(eid, LifeAgent)?.id ?? world.getComponent(eid, Villager)?.id;
    if (!bonds) continue;
    for (const entry of bonds.bonds) {
      bondEntries += 1;
      if (entry.talks > 0 && selfId !== undefined) {
        pairKeys.add(selfId < entry.id ? `${selfId}|${entry.id}` : `${entry.id}|${selfId}`);
      }
    }
  }

  const animalCounts: Record<LifeSpecies, number> = { rabbit: 0, boar: 0, wolf: 0 };
  const herdAccumulator = new Map<
    string,
    { id: string; species: LifeSpecies; members: number; sumX: number; sumY: number }
  >();
  for (const eid of world.query(LifeCreature)) {
    if (world.getTransform(eid)?.space !== DEFAULT_SPACE) continue;
    if (!world.hasEntity(eid)) continue;
    const creature = world.getComponent(eid, LifeCreature);
    if (!creature) continue;
    animalCounts[creature.species] += 1;
    const herdId =
      typeof creature.herdId === "string" && creature.herdId.length > 0
        ? creature.herdId
        : `${creature.species}-solo-${eid}`;
    const key = `${creature.species}:${herdId}`;
    const transform = world.getTransform(eid);
    let entry = herdAccumulator.get(key);
    if (!entry) {
      entry = { id: herdId, species: creature.species, members: 0, sumX: 0, sumY: 0 };
      herdAccumulator.set(key, entry);
    }
    entry.members += 1;
    if (transform) {
      entry.sumX += transform.x;
      entry.sumY += transform.y;
    }
  }
  const animalHerdsList = [...herdAccumulator.values()]
    .map((entry) => ({
      id: entry.id,
      species: entry.species,
      members: entry.members,
      x: round2(entry.sumX / entry.members),
      y: round2(entry.sumY / entry.members),
    }))
    .sort((a, b) => (a.species < b.species ? -1 : a.species > b.species ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const animalHerds = {
    count: animalHerdsList.length,
    bySpecies: { rabbit: 0, boar: 0, wolf: 0 } as Record<LifeSpecies, number>,
    list: animalHerdsList,
  };
  for (const entry of animalHerdsList) animalHerds.bySpecies[entry.species] += 1;

  let grassTotal = 0;
  let grassCells = 0;
  let waterCells = 0;
  let fishTotal = 0;
  let moistureTotal = 0;
  const totalCells = LIFE_ECOLOGY_SIZE * LIFE_ECOLOGY_SIZE;
  if (ecology) {
    for (let i = 0; i < totalCells; i += 1) {
      const grass = ecology.grass[i] ?? 0;
      grassTotal += grass;
      if (grass > 0) grassCells += 1;
      fishTotal += ecology.fish[i] ?? 0;
      moistureTotal += ecology.moisture[i] ?? 0;
      if ((cellData.waterFrac[i] ?? 0) > 0) waterCells += 1;
    }
  }

  const resources = {
    total: 0,
    remaining: 0,
    depleted: 0,
    byKind: {} as Record<string, { total: number; remaining: number; depleted: number }>,
    recovered: { ...stats.nodesRecovered },
  };
  for (const eid of world.query(ResourceNode).slice().sort((a, b) => a - b)) {
    if (!world.hasEntity(eid)) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const kind = world.getKind(eid);
    if (
      kind !== "tree" &&
      kind !== "stone" &&
      kind !== "driftwood" &&
      kind !== "berry_bush" &&
      kind !== "iron_rock" &&
      kind !== "herb"
    ) {
      continue;
    }
    const node = world.getComponent(eid, ResourceNode);
    if (!node) continue;
    resources.total += 1;
    resources.remaining += Math.max(0, node.remaining);
    if (node.remaining <= 0) resources.depleted += 1;
    let entry = resources.byKind[kind];
    if (!entry) {
      entry = { total: 0, remaining: 0, depleted: 0 };
      resources.byKind[kind] = entry;
    }
    entry.total += 1;
    entry.remaining += Math.max(0, node.remaining);
    if (node.remaining <= 0) entry.depleted += 1;
  }

  let campfires = 0;
  let litCampfires = 0;
  for (const eid of world.findByKind("campfire")) {
    if (world.getTransform(eid)?.space !== DEFAULT_SPACE) continue;
    campfires += 1;
    if (world.getComponent(eid, Campfire)?.lit === true) litCampfires += 1;
  }
  let shelters = 0;
  for (const eid of world.findByKind("shelter")) {
    if (world.getTransform(eid)?.space === DEFAULT_SPACE) shelters += 1;
  }
  let storehouses = 0;
  let storageCapacity = 0;
  let storageTotal = 0;
  let storageFood = 0;
  let storageWood = 0;
  let storageStone = 0;
  for (const eid of world.findByKind("storehouse")) {
    if (world.getTransform(eid)?.space !== DEFAULT_SPACE) continue;
    storehouses += 1;
    const storage = world.getComponent(eid, LifeStorage);
    if (!storage) continue;
    storageCapacity += storage.capacity;
    storageTotal += lifeStorageTotal(storage);
    storageFood += lifeStorageFoodTotal(storage);
    storageWood += storage.stock.wood;
    storageStone += storage.stock.stone;
  }
  let workshops = 0;
  for (const eid of world.findByKind("workshop")) {
    if (world.getTransform(eid)?.space === DEFAULT_SPACE) workshops += 1;
  }
  let cropsPlanted = 0;
  let cropsReady = 0;
  for (const eid of world.findByKind("crop")) {
    if (!world.hasEntity(eid)) continue;
    if (world.getTransform(eid)?.space !== DEFAULT_SPACE) continue;
    cropsPlanted += 1;
    if (world.getComponent(eid, Crop)?.ready === true) cropsReady += 1;
  }

  const settlementsComponent =
    worldEid !== undefined ? world.getComponent(worldEid, LifeSettlements) : undefined;
  const settlementList = (settlementsComponent?.settlements ?? [])
    .slice()
    .sort((a, b) => compareSettlementIds(a.id, b.id))
    .map((settlement) => ({ ...settlement }));
  const settlementsByStage: Record<LifeStage, number> = {
    survival: 0,
    camp: 0,
    village: 0,
    town: 0,
  };
  let settlementTotalMembers = 0;
  for (const settlement of settlementList) {
    settlementsByStage[settlement.stage] = (settlementsByStage[settlement.stage] ?? 0) + 1;
    settlementTotalMembers += settlement.members;
  }
  const unaffiliated = agents.filter((agent) => agent.settlementId === null).length;
  const lifeTasks =
    worldEid !== undefined ? world.getComponent(worldEid, LifeTasks) : undefined;
  const taskGoals = (lifeTasks?.goals ?? [])
    .slice()
    .sort((a, b) => compareSettlementIds(a.settlementId, b.settlementId))
    .map((goal) => ({
      ...goal,
      requirements: goal.requirements.map((requirement) => ({ ...requirement })),
    }));
  const taskList = (lifeTasks?.tasks ?? [])
    .slice()
    .sort((a, b) => compareLifeTaskIds(a.id, b.id))
    .map((task) => ({ ...task }));

  return {
    scenario: ISLAND_LIFE_SCENARIO,
    npcCount: ISLAND_LIFE_CONFIG.npcCount,
    survivors: agents.length,
    deaths: stats.npcDeaths,
    deathsByCause: { ...stats.npcDeathsByCause },
    avgNeeds: avg,
    minNeeds: min,
    goals,
    actions,
    actionTotals: {
      eats: stats.eats,
      drinks: stats.drinks,
      cooks: stats.cooks,
      fish: stats.fish,
      hunts: stats.hunts,
      crafts: stats.crafts,
      builds: stats.builds,
      shelters: stats.shelters,
      gathers: stats.gathers,
      warms: stats.warms,
      rests: stats.rests,
      heals: stats.heals,
      refuels: stats.refuels,
      leisure: stats.leisures,
      deposit: stats.deposits,
      withdraw: stats.withdrawals,
      eat_from_storage: stats.storageEats,
      plant: stats.cropsPlanted,
      harvest: stats.cropsHarvested,
      build_storehouse: stats.storehousesBuilt,
      build_workshop: stats.workshopsBuilt,
    },
    storage: {
      storehouses,
      capacity: storageCapacity,
      total: storageTotal,
      food: storageFood,
      wood: storageWood,
      stone: storageStone,
      deposits: stats.deposits,
      withdrawals: stats.withdrawals,
      depositedUnits: stats.depositedUnits,
      withdrawnUnits: stats.withdrawnUnits,
    },
    cropPlanted: stats.cropsPlanted,
    cropHarvested: stats.cropsHarvested,
    cropsPlanted,
    cropsReady,
    tasks: {
      active: taskList.length,
      created: stats.tasksCreated,
      completed: stats.tasksCompleted,
      expired: stats.tasksExpired,
      completedByKind: { ...stats.tasksCompletedByKind },
      goals: taskGoals,
      list: taskList,
    },
    settlements: {
      count: settlementList.length,
      totalMembers: settlementTotalMembers,
      unaffiliated,
      byStage: settlementsByStage,
      transitions: {
        founded: stats.settlementFounded,
        merged: stats.settlementMerged,
        advanced: stats.stageAdvanced,
        regressed: stats.stageRegressed,
        dissolved: stats.settlementDissolved,
      },
      list: settlementList,
    },
    social: {
      talks: stats.talks,
      speeches: stats.speeches,
      shares: stats.shares,
      bondEntries,
      bondedPairs: pairKeys.size,
    },
    animals: {
      counts: animalCounts,
      herds: animalHerds,
      births: { ...stats.animalBirths },
      deaths: { ...stats.animalDeaths },
      predation: stats.animalPredation,
      hunts: stats.hunts,
      grazes: stats.animalGrazes,
      animalDrinks: stats.animalDrinks,
      animalHunts: stats.animalHunts,
    },
    actionFailures: { ...stats.actionFailures },
    ecology: {
      cells: totalCells,
      grassTotal: Math.round(grassTotal * 10) / 10,
      grassAvg: Math.round((grassTotal / totalCells) * 100) / 100,
      moistureAvg: Math.round((moistureTotal / totalCells) * 100) / 100,
      fishTotal: Math.round(fishTotal * 10) / 10,
      grassCells,
      waterCells,
    },
    resources,
    structures: { campfires, litCampfires, shelters, storehouses, workshops },
  };
}
