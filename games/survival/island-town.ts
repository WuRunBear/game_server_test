/**
 * Island Town scenario — code-first autonomous NPC settlement for Survival.
 *
 * Enabled only when `SURVIVAL_SCENARIO=island-town` at module load. Adds a
 * deterministic island map (generated in map.ts), 300 randomly spawned
 * villagers that gather wood/stone and build a town (campfires, shelters,
 * storehouses, workshops), and scenario snapshot/offline hooks. All persisted
 * components are plain JSON; transient AI state lives in a WeakMap<World,...>
 * and is rebuilt deterministically after snapshot restore.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, OfflineAdvanceContext, System } from "../../src/game/definition.js";
import { defineComponent } from "../../src/core/component.js";
import { Campfire, ResourceNode } from "./components.js";
import {
  buildContentPayload,
  CAMPFIRE_MAX_FUEL_TICKS,
  isResourceKind,
  RESOURCE_DEFS,
  type ContentPayload,
  type ResourceKind,
} from "./content.js";
import {
  DEFAULT_SPACE,
  ISLET_HEIGHT,
  ISLET_SEED,
  ISLET_WIDTH,
  PLAYER_RADIUS,
  SURVIVAL_MAP,
  TILE_SAND,
  WORLD_SCALE,
  findSafeTileCenter,
  getPortalSpawns,
  getTraderSpawn,
  hash32,
  isPositionSafeFromTide,
  isPositionWalkable,
  isTideFloodableTile,
  mulberry32,
  playerSpawnPosition,
  resolveSpaceMap,
  tileAt,
  tileKey,
  tileKeyAtPosition,
  tilesNearPositions,
  type IslandMap,
  type Vec2,
} from "./map.js";
import {
  collectWallsBySpace,
  getWorldEntity,
  isPlainObject,
  moveWithEntityCollision,
  type WallCollider,
} from "./helpers.js";
import {
  ISLAND_TOWN_CONFIG,
  ISLAND_TOWN_SCENARIO,
  type IslandTownConfig,
} from "./scenario-config.js";
import { advanceSurvivalOffline } from "./offline.js";

// ---------------------------------------------------------------------------
// Components and content definitions
// ---------------------------------------------------------------------------

export type VillagerRole = "gatherer" | "builder" | "settler";

export interface VillagerComponent {
  id: string;
  name: string;
  role: VillagerRole;
}

export interface SettlementStock {
  wood: number;
  stone: number;
}

export interface SettlementBuildings {
  campfire: number;
  shelter: number;
  storehouse: number;
  workshop: number;
}

export interface SettlementComponent {
  center: { x: number; y: number };
  stock: SettlementStock;
  buildings: SettlementBuildings;
  lastPlanTick: number;
  startedTotal: number;
  completedTotal: number;
  founded: boolean;
}

export type TownBuildingKind = "campfire" | "shelter" | "storehouse" | "workshop";

export interface ConstructionSiteComponent {
  id: string;
  kind: TownBuildingKind;
  progress: number;
  required: number;
  startedTick: number;
}

export const Villager = defineComponent<VillagerComponent>("Villager", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 4,
});

export const Settlement = defineComponent<SettlementComponent>("Settlement", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 5,
});

export const ConstructionSite = defineComponent<ConstructionSiteComponent>("ConstructionSite", {
  replicated: true,
  persist: true,
  replicateEveryTicks: 3,
});

/** Scenario-only components (never appended to the default ALL_COMPONENTS). */
export const ISLAND_TOWN_COMPONENTS = [Villager, Settlement, ConstructionSite] as const;

export interface TownBuildingDef {
  kind: TownBuildingKind;
  label: string;
  cost: { wood: number; stone: number };
  workTicks: number;
  capacity?: number;
  description: string;
}

export const ISLAND_TOWN_BUILDING_KINDS: readonly TownBuildingKind[] = [
  "campfire",
  "shelter",
  "storehouse",
  "workshop",
];

export const ISLAND_TOWN_BUILDINGS: Readonly<Record<TownBuildingKind, TownBuildingDef>> = {
  campfire: {
    kind: "campfire",
    label: "篝火",
    cost: { wood: 3, stone: 2 },
    workTicks: 120,
    description: "岛民建造的篝火，点燃后为附近玩家和镇民取暖。",
  },
  shelter: {
    kind: "shelter",
    label: "住所",
    cost: { wood: 5, stone: 1 },
    workTicks: 220,
    capacity: 10,
    description: "可容纳 10 名岛民的木石住所。",
  },
  storehouse: {
    kind: "storehouse",
    label: "仓库",
    cost: { wood: 8, stone: 3 },
    workTicks: 300,
    description: "小镇的公共仓库，象征聚落成型。",
  },
  workshop: {
    kind: "workshop",
    label: "工坊",
    cost: { wood: 10, stone: 4 },
    workTicks: 380,
    description: "建成后每 4 个 tick 让建造者额外推进 1 点工程进度。",
  },
};

export interface IslandTownTargets {
  campfire: number;
  shelter: number;
  storehouse: number;
  workshop: number;
  total: number;
}

/** Deterministic building targets derived from the NPC count. */
export function computeIslandTownTargets(npcCount: number): IslandTownTargets {
  const count = Math.max(0, Math.floor(npcCount));
  const campfire = Math.max(1, Math.ceil(count / 60));
  const shelter = Math.ceil(count / 10);
  const storehouse = Math.max(1, Math.floor(count / 100));
  const workshop = Math.floor(count / 75);
  return {
    campfire,
    shelter,
    storehouse,
    workshop,
    total: campfire + shelter + storehouse + workshop,
  };
}

/** Deterministic role split: ~10% gatherers, then ~5% builders, rest settlers. */
export function computeVillagerRoleCounts(npcCount: number): {
  gatherers: number;
  builders: number;
  settlers: number;
} {
  const count = Math.max(0, Math.floor(npcCount));
  if (count === 0) return { gatherers: 0, builders: 0, settlers: 0 };
  const gatherers = Math.min(count, Math.max(1, Math.round(count * 0.1)));
  const remaining = count - gatherers;
  const builders =
    remaining <= 0 ? 0 : Math.min(remaining, Math.max(1, Math.round(count * 0.05)));
  return { gatherers, builders, settlers: count - gatherers - builders };
}

const BUILD_SCHEDULE_ORDER: readonly TownBuildingKind[] = [
  "campfire",
  "workshop",
  "storehouse",
  "shelter",
];

/** Deterministic round-robin build plan for the target counts. */
export function buildIslandTownSchedule(targets: IslandTownTargets): TownBuildingKind[] {
  const remaining: Record<TownBuildingKind, number> = {
    campfire: targets.campfire,
    shelter: targets.shelter,
    storehouse: targets.storehouse,
    workshop: targets.workshop,
  };
  const schedule: TownBuildingKind[] = [];
  let any = true;
  while (any) {
    any = false;
    for (const kind of BUILD_SCHEDULE_ORDER) {
      if (remaining[kind] > 0) {
        schedule.push(kind);
        remaining[kind] -= 1;
        any = true;
      }
    }
  }
  return schedule;
}

export interface IslandTownContentPayload extends ContentPayload {
  scenario: {
    id: typeof ISLAND_TOWN_SCENARIO;
    seed: number;
    mapSize: number;
    npcCount: number;
    targets: IslandTownTargets;
  };
  buildings: TownBuildingDef[];
}

/** Scenario-only content payload: default content plus town scenario metadata. */
export function buildIslandTownContentPayload(): IslandTownContentPayload {
  const config = ISLAND_TOWN_CONFIG;
  return {
    ...buildContentPayload(),
    scenario: {
      id: ISLAND_TOWN_SCENARIO,
      seed: config.seed,
      mapSize: config.mapSize,
      npcCount: config.npcCount,
      targets: computeIslandTownTargets(config.npcCount),
    },
    buildings: ISLAND_TOWN_BUILDING_KINDS.map((kind) => {
      const def = ISLAND_TOWN_BUILDINGS[kind];
      return { ...def, cost: { ...def.cost } };
    }),
  };
}

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

export const ISLAND_TOWN_NPC_SPEED = 2.8;
export const ISLAND_TOWN_BUILDER_SPEED = 3.2;
export const ISLAND_TOWN_SETTLER_SPEED = 2.0;
export const ISLAND_TOWN_IDLE_SPEED = 1.8;
export const ISLAND_TOWN_GATHER_COOLDOWN_TICKS = 20;
export const ISLAND_TOWN_GATHER_RANGE = 1.6;
export const ISLAND_TOWN_BUILD_RANGE = 2.0;
export const ISLAND_TOWN_BUILDING_MIN_SPACING = 4;
export const ISLAND_TOWN_CENTER_CLEAR_RADIUS = 4;
export const ISLAND_TOWN_MAX_CONCURRENT_SITES = 2;
export const ISLAND_TOWN_MAX_BUILDERS_PER_SITE = 4;
export const ISLAND_TOWN_WORKSHOP_BONUS_PERIOD = 4;
export const ISLAND_TOWN_MAX_SITE_RADIUS = 50;
export const ISLAND_TOWN_IDLE_WANDER_RADIUS = 2.0;
export const ISLAND_TOWN_ARRIVE_RADIUS = 0.45;

const SETTLEMENT_CENTER_OFFSET = 5;
const ANCHOR_SALT = 0x701a;
const TARGET_SALT = 0x701b;
const WANDER_SALT = 0x701c;
const VILLAGER_SEED_SALT = 0x701d;

// ---------------------------------------------------------------------------
// Deterministic spawn / center planning
// ---------------------------------------------------------------------------

function defaultPortals(): Array<{ x: number; y: number }> {
  return getPortalSpawns()
    .filter((placement) => placement.sourceSpace === DEFAULT_SPACE)
    .map((placement) => ({ x: placement.sourceX, y: placement.sourceY }));
}

function avoidMinimumDistance(factor: number): number {
  return Math.max(3, 3 * factor);
}

/**
 * Deterministic settlement center target: safe non-floodable land near the
 * island center, offset south-west of the player spawn and avoiding the
 * trader and portal positions.
 */
export function computeIslandTownCenter(map: IslandMap = SURVIVAL_MAP): Vec2 {
  const spawn = playerSpawnPosition(map, 0);
  const factor = Math.min(map.width, map.height) / 64;
  const trader = getTraderSpawn();
  const portals = defaultPortals();
  const avoid = [
    { x: spawn.x, y: spawn.y, minDistance: avoidMinimumDistance(factor) },
    { x: trader.x, y: trader.y, minDistance: 3 },
    ...portals.map((portal) => ({ x: portal.x, y: portal.y, minDistance: 3 })),
  ];
  const nearX = spawn.x - SETTLEMENT_CENTER_OFFSET * factor;
  const nearY = spawn.y + SETTLEMENT_CENTER_OFFSET * factor;
  return findSafeTileCenter(map, nearX, nearY, {
    avoid,
    maxDistance: 12 * factor,
  });
}

/**
 * Resolve the settlement center against the live world (avoids existing
 * base-ecology entities such as resource nodes on the exact center tile).
 */
export function resolveIslandTownCenter(
  world: World,
  map: IslandMap = SURVIVAL_MAP,
): Vec2 {
  const nominal = computeIslandTownCenter(map);
  const occupied = new Set<string>();
  const spawn = playerSpawnPosition(map, 0);
  const trader = getTraderSpawn();
  const portals = defaultPortals();
  for (const key of tilesNearPositions(
    map,
    [spawn, trader, ...portals],
    2.2,
  )) {
    occupied.add(key);
  }
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    occupied.add(tileKeyAtPosition(transform.x, transform.y));
  }
  try {
    return findSafeTileCenter(map, nominal.x, nominal.y, {
      excludeTiles: occupied,
      maxDistance: 10,
    });
  } catch {
    return nominal;
  }
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i] as T;
    items[i] = items[j] as T;
    items[j] = tmp;
  }
}

export function villagerIdFor(index: number): string {
  return `villager-${String(index + 1).padStart(3, "0")}`;
}

export function villagerNameFor(index: number): string {
  return `岛民-${String(index + 1).padStart(3, "0")}`;
}

export interface IslandTownVillagerSpawn {
  id: string;
  name: string;
  role: VillagerRole;
  x: number;
  y: number;
  index: number;
}

export interface VillagerSpawnPlanOptions {
  seed?: number;
  excludeTiles?: ReadonlySet<string>;
}

/**
 * Deterministically pick `npcCount` distinct safe land tiles across the whole
 * island (seeded shuffle), then assign roles by distance to the settlement
 * center: nearest are gatherers, next builders, rest settlers.
 */
export function planIslandTownVillagerSpawns(
  map: IslandMap,
  npcCount: number,
  center: Vec2,
  options: VillagerSpawnPlanOptions = {},
): IslandTownVillagerSpawn[] {
  const count = Math.max(0, Math.floor(npcCount));
  if (count === 0) return [];
  const seed = options.seed ?? ISLAND_TOWN_CONFIG.seed;
  const rng = mulberry32(hash32(seed, VILLAGER_SEED_SALT, count));
  const excluded = new Set<string>(options.excludeTiles ?? []);
  const spawn = playerSpawnPosition(map, 0);
  const trader = getTraderSpawn();
  for (const key of tilesNearPositions(
    map,
    [center, spawn, trader, ...defaultPortals()],
    2.2,
  )) {
    excluded.add(key);
  }

  const candidates: Vec2[] = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile === 0 || tile === TILE_SAND) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      if (excluded.has(tileKey(tx, ty))) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      candidates.push({ x, y });
    }
  }
  if (candidates.length < count) {
    throw new Error(
      `Island town map has only ${candidates.length} safe spawn tiles for ${count} villagers`,
    );
  }
  shuffleInPlace(candidates, rng);
  const selected = candidates.slice(0, count);
  selected.sort((a, b) => {
    const da = (a.x - center.x) * (a.x - center.x) + (a.y - center.y) * (a.y - center.y);
    const db = (b.x - center.x) * (b.x - center.x) + (b.y - center.y) * (b.y - center.y);
    if (da !== db) return da - db;
    if (a.y !== b.y) return a.y - b.y;
    return a.x - b.x;
  });
  const roleCounts = computeVillagerRoleCounts(count);
  const builderEnd = roleCounts.gatherers + roleCounts.builders;
  return selected.map((position, index) => {
    const role: VillagerRole =
      index < roleCounts.gatherers
        ? "gatherer"
        : index < builderEnd
          ? "builder"
          : "settler";
    return {
      index,
      id: villagerIdFor(index),
      name: villagerNameFor(index),
      role,
      x: position.x,
      y: position.y,
    };
  });
}

// ---------------------------------------------------------------------------
// World creation (called from the scenario game's onCreate after base ecology)
// ---------------------------------------------------------------------------

/** Create the settlement singleton and spawn all scenario villagers. */
export function spawnIslandTownWorld(world: World): void {
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) {
    throw new Error("spawnIslandTownWorld: world entity is missing");
  }
  const map = SURVIVAL_MAP;
  const center = resolveIslandTownCenter(world, map);
  world.setComponent(worldEid, Settlement, {
    center: { x: center.x, y: center.y },
    stock: { wood: 0, stone: 0 },
    buildings: { campfire: 0, shelter: 0, storehouse: 0, workshop: 0 },
    lastPlanTick: 0,
    startedTotal: 0,
    completedTotal: 0,
    founded: false,
  });

  const excludeTiles = new Set<string>();
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    excludeTiles.add(tileKeyAtPosition(transform.x, transform.y));
  }
  const spawns = planIslandTownVillagerSpawns(
    map,
    ISLAND_TOWN_CONFIG.npcCount,
    center,
    { excludeTiles },
  );
  for (const spawn of spawns) {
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
      ],
    });
  }
}

// ---------------------------------------------------------------------------
// Snapshot state hooks
// ---------------------------------------------------------------------------

export interface IslandTownSnapshotState {
  scenario: typeof ISLAND_TOWN_SCENARIO;
  seed: number;
  mapSize: number;
  npcCount: number;
  /** Other module-load map parameters that affect the secondary islet/portals. */
  worldScale: number;
  isletSeed: number;
  isletWidth: number;
  isletHeight: number;
}

export function saveIslandTownState(): IslandTownSnapshotState {
  const config: IslandTownConfig = ISLAND_TOWN_CONFIG;
  return {
    scenario: ISLAND_TOWN_SCENARIO,
    seed: config.seed,
    mapSize: config.mapSize,
    npcCount: config.npcCount,
    worldScale: WORLD_SCALE,
    isletSeed: ISLET_SEED,
    isletWidth: ISLET_WIDTH,
    isletHeight: ISLET_HEIGHT,
  };
}

export function restoreIslandTownState(world: World, state: unknown): void {
  if (!isPlainObject(state)) {
    throw new Error("Invalid island-town snapshot state: expected a plain object");
  }
  if (state.scenario !== ISLAND_TOWN_SCENARIO) {
    throw new Error(
      `Invalid island-town snapshot state: scenario must be "${ISLAND_TOWN_SCENARIO}"`,
    );
  }
  const config = ISLAND_TOWN_CONFIG;
  if (
    state.seed !== config.seed ||
    state.mapSize !== config.mapSize ||
    state.npcCount !== config.npcCount ||
    state.worldScale !== WORLD_SCALE ||
    state.isletSeed !== ISLET_SEED ||
    state.isletWidth !== ISLET_WIDTH ||
    state.isletHeight !== ISLET_HEIGHT
  ) {
    throw new Error(
      `Island town snapshot config mismatch: snapshot ${JSON.stringify({
        seed: state.seed,
        mapSize: state.mapSize,
        npcCount: state.npcCount,
        worldScale: state.worldScale,
        isletSeed: state.isletSeed,
        isletWidth: state.isletWidth,
        isletHeight: state.isletHeight,
      })} does not match current ${JSON.stringify({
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
  if (worldEid === undefined || !world.hasComponent(worldEid, Settlement)) {
    throw new Error("Island town snapshot is missing Settlement state");
  }
}

export function advanceIslandTownOffline(world: World, ctx: OfflineAdvanceContext): void {
  // Base survival offline progression continues, while NPC construction and
  // movement stay frozen (persisted state untouched, no events). Transient
  // runtime state is dropped so the next tick rebuilds it deterministically.
  advanceSurvivalOffline(world, ctx);
  runtimeByWorld.delete(world);
}

// ---------------------------------------------------------------------------
// Transient runtime (WeakMap per World; rebuilt deterministically on restore)
// ---------------------------------------------------------------------------

type ResourceClass = "wood" | "stone";

interface ResourceNodeInfo {
  eid: EntityId;
  kind: ResourceKind;
  x: number;
  y: number;
  resourceClass: ResourceClass;
}

interface SiteCandidate {
  x: number;
  y: number;
  d2: number;
}

interface VillagerRuntimeState {
  eid: EntityId;
  index: number;
  role: VillagerRole;
  anchorX: number;
  anchorY: number;
  destX: number;
  destY: number;
  atDest: boolean;
  idle: boolean;
  wandering: boolean;
  nextWanderTick: number;
  stuckTicks: number;
  targetEid: EntityId | null;
  cooldownUntilTick: number;
  ignoreTargetEid: EntityId | null;
  ignoreUntilTick: number;
  assignedSiteEid: EntityId | null;
}

interface IslandTownRuntime {
  worldEid: EntityId;
  center: Vec2;
  villagers: VillagerRuntimeState[];
  gatherers: VillagerRuntimeState[];
  builders: VillagerRuntimeState[];
  settlers: VillagerRuntimeState[];
  resourceByEid: Map<EntityId, ResourceNodeInfo>;
  woodNodes: ResourceNodeInfo[];
  stoneNodes: ResourceNodeInfo[];
  siteCandidates: SiteCandidate[];
  siteAvoidPoints: Vec2[];
  schedule: TownBuildingKind[];
  woodNeedSuffix: number[];
  stoneNeedSuffix: number[];
  targets: IslandTownTargets;
  assignmentKey: string;
}

const runtimeByWorld = new WeakMap<World, IslandTownRuntime>();

function isSafeStaticPosition(map: IslandMap, x: number, y: number): boolean {
  return (
    isPositionWalkable(map, x, y, PLAYER_RADIUS) &&
    isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)
  );
}

function snapSafePosition(map: IslandMap, nearX: number, nearY: number): Vec2 {
  const cx = Math.floor(nearX);
  const cy = Math.floor(nearY);
  for (let radius = 0; radius <= 4; radius += 1) {
    const options: Array<{ x: number; y: number; d2: number }> = [];
    for (let ty = cy - radius; ty <= cy + radius; ty += 1) {
      for (let tx = cx - radius; tx <= cx + radius; tx += 1) {
        if (Math.max(Math.abs(tx - cx), Math.abs(ty - cy)) !== radius) continue;
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (!isSafeStaticPosition(map, x, y)) continue;
        const dx = x - nearX;
        const dy = y - nearY;
        options.push({ x, y, d2: dx * dx + dy * dy });
      }
    }
    if (options.length > 0) {
      options.sort((a, b) => a.d2 - b.d2 || a.y - b.y || a.x - b.x);
      const best = options[0]!;
      return { x: best.x, y: best.y };
    }
  }
  const fallback = findSafeTileCenter(map, nearX, nearY);
  return { x: fallback.x, y: fallback.y };
}

function anchorForVillager(
  index: number,
  role: VillagerRole,
  center: Vec2,
  map: IslandMap,
): Vec2 {
  let radius: number;
  let angle: number;
  if (role === "settler") {
    const ringMax = Math.min(20, Math.max(6, map.width * 0.14));
    const ringIdx = index % 3;
    const fracs = [0.4, 0.7, 1.0] as const;
    radius = ringMax * (fracs[ringIdx] ?? 1);
    angle = (index * 2.399963229728653) % (Math.PI * 2);
  } else {
    const jitter = (hash32(index, ANCHOR_SALT) % 1000) / 1000;
    radius = 3.5 + jitter * 5;
    angle = (hash32(index, ANCHOR_SALT ^ 0x99) / 4294967296) * Math.PI * 2;
  }
  const targetX = center.x + Math.cos(angle) * radius;
  const targetY = center.y + Math.sin(angle) * radius;
  return snapSafePosition(map, targetX, targetY);
}

function createIslandTownRuntime(world: World): IslandTownRuntime | undefined {
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) return undefined;
  const settlement = world.getComponent(worldEid, Settlement);
  if (!settlement) return undefined;
  const map = resolveSpaceMap(DEFAULT_SPACE);
  const center: Vec2 = { x: settlement.center.x, y: settlement.center.y };

  const villagers: VillagerRuntimeState[] = [];
  for (const eid of world.query(Villager)) {
    const component = world.getComponent(eid, Villager);
    if (!component) continue;
    const index = villagers.length;
    const anchor = anchorForVillager(index, component.role, center, map);
    villagers.push({
      eid,
      index,
      role: component.role,
      anchorX: anchor.x,
      anchorY: anchor.y,
      destX: anchor.x,
      destY: anchor.y,
      atDest: false,
      idle: true,
      wandering: false,
      nextWanderTick: 0,
      stuckTicks: 0,
      targetEid: null,
      cooldownUntilTick: 0,
      ignoreTargetEid: null,
      ignoreUntilTick: 0,
      assignedSiteEid: null,
    });
  }
  const gatherers = villagers.filter((v) => v.role === "gatherer");
  const builders = villagers.filter((v) => v.role === "builder");
  const settlers = villagers.filter((v) => v.role === "settler");

  const resourceByEid = new Map<EntityId, ResourceNodeInfo>();
  const woodNodes: ResourceNodeInfo[] = [];
  const stoneNodes: ResourceNodeInfo[] = [];
  for (const eid of world.query(ResourceNode)) {
    const kind = world.getKind(eid);
    if (!isResourceKind(kind)) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    let resourceClass: ResourceClass | null = null;
    if (kind === "tree" || kind === "driftwood") resourceClass = "wood";
    else if (kind === "stone") resourceClass = "stone";
    if (resourceClass === null) continue;
    const info: ResourceNodeInfo = {
      eid,
      kind,
      x: transform.x,
      y: transform.y,
      resourceClass,
    };
    resourceByEid.set(eid, info);
    if (resourceClass === "wood") woodNodes.push(info);
    else stoneNodes.push(info);
  }

  const siteAvoidPoints: Vec2[] = [
    { ...playerSpawnPosition(map, 0) },
    ...defaultPortals(),
  ];
  for (const kind of ["trader", "portal"]) {
    for (const eid of world.findByKind(kind)) {
      const transform = world.getTransform(eid);
      if (!transform || transform.space !== DEFAULT_SPACE) continue;
      siteAvoidPoints.push({ x: transform.x, y: transform.y });
    }
  }

  const maxSiteRadius = Math.min(
    ISLAND_TOWN_MAX_SITE_RADIUS,
    Math.max(8, map.width * 0.4),
  );
  const maxSiteRadiusSq = maxSiteRadius * maxSiteRadius;
  const clearRadiusSq = ISLAND_TOWN_CENTER_CLEAR_RADIUS * ISLAND_TOWN_CENTER_CLEAR_RADIUS;
  const siteCandidates: SiteCandidate[] = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile === 0 || tile === TILE_SAND) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      const dx = x - center.x;
      const dy = y - center.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxSiteRadiusSq || d2 < clearRadiusSq) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      siteCandidates.push({ x, y, d2 });
    }
  }
  siteCandidates.sort((a, b) => a.d2 - b.d2 || a.y - b.y || a.x - b.x);

  const targets = computeIslandTownTargets(ISLAND_TOWN_CONFIG.npcCount);
  const schedule = buildIslandTownSchedule(targets);
  const woodNeedSuffix = new Array<number>(schedule.length + 1).fill(0);
  const stoneNeedSuffix = new Array<number>(schedule.length + 1).fill(0);
  for (let i = schedule.length - 1; i >= 0; i -= 1) {
    const def = ISLAND_TOWN_BUILDINGS[schedule[i]!];
    woodNeedSuffix[i] = (woodNeedSuffix[i + 1] ?? 0) + def.cost.wood;
    stoneNeedSuffix[i] = (stoneNeedSuffix[i + 1] ?? 0) + def.cost.stone;
  }

  const runtime: IslandTownRuntime = {
    worldEid,
    center,
    villagers,
    gatherers,
    builders,
    settlers,
    resourceByEid,
    woodNodes,
    stoneNodes,
    siteCandidates,
    siteAvoidPoints,
    schedule,
    woodNeedSuffix,
    stoneNeedSuffix,
    targets,
    assignmentKey: "",
  };
  runtimeByWorld.set(world, runtime);
  return runtime;
}

function getIslandTownRuntime(world: World): IslandTownRuntime | undefined {
  const existing = runtimeByWorld.get(world);
  if (existing !== undefined) return existing;
  return createIslandTownRuntime(world);
}

// ---------------------------------------------------------------------------
// Movement helpers
// ---------------------------------------------------------------------------

const NO_WALLS: readonly WallCollider[] = [];
const STEER_ANGLES: readonly number[] = [
  Math.PI / 4,
  -Math.PI / 4,
  Math.PI / 2,
  -Math.PI / 2,
];

/**
 * Move a villager toward (destX, destY) using collision-safe stepping. Returns
 * true once within stopRange. On obstacles tries deterministic rotated steps
 * before counting a stuck tick.
 */
function moveVillagerToward(
  world: World,
  map: IslandMap,
  walls: readonly WallCollider[],
  v: VillagerRuntimeState,
  tick: number,
  dtSec: number,
  speed: number,
  destX: number,
  destY: number,
  stopRange: number,
): boolean {
  const transform = world.getTransform(v.eid);
  if (!transform) return false;
  const dx = destX - transform.x;
  const dy = destY - transform.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= stopRange) {
    v.stuckTicks = 0;
    return true;
  }
  const step = Math.min(speed * dtSec, dist);
  const ux = dx / dist;
  const uy = dy / dist;
  const tryStep = (mx: number, my: number): Vec2 => {
    const moved = moveWithEntityCollision(
      world,
      v.eid,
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
    if (moved.x === transform.x && moved.y === transform.y) return moved;
    // Villagers stay on non-floodable ground at all tide phases.
    if (!isPositionSafeFromTide(map, moved.x, moved.y, PLAYER_RADIUS)) {
      return { x: transform.x, y: transform.y };
    }
    return moved;
  };
  let moved = tryStep(ux * step, uy * step);
  if (moved.x === transform.x && moved.y === transform.y) {
    for (const angle of STEER_ANGLES) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const rx = ux * cos - uy * sin;
      const ry = ux * sin + uy * cos;
      const candidate = tryStep(rx * step, ry * step);
      if (candidate.x !== transform.x || candidate.y !== transform.y) {
        moved = candidate;
        break;
      }
    }
  }
  if (moved.x !== transform.x || moved.y !== transform.y) {
    world.updateTransform(v.eid, { x: moved.x, y: moved.y });
    v.stuckTicks = 0;
    return false;
  }
  v.stuckTicks += 1;
  return false;
}

function idleIntervalTicks(v: VillagerRuntimeState): number {
  return 140 + (hash32(v.eid, v.index, WANDER_SALT) % 180);
}

/** Idle/homing/wander behavior shared by all role groups. */
function updateIdleVillager(
  world: World,
  map: IslandMap,
  walls: readonly WallCollider[],
  v: VillagerRuntimeState,
  tick: number,
  dtSec: number,
  speed: number,
): void {
  if (!v.idle) {
    v.idle = true;
    v.wandering = false;
    v.destX = v.anchorX;
    v.destY = v.anchorY;
    v.atDest = false;
  }
  // Idle/homing settlers dominate the 300-NPC population; stepping them at
  // 10 Hz (double step on their turn) cuts transform replication roughly in
  // half with no visible speed change.
  const idleStride = 2;
  if ((tick + v.index) % idleStride !== 0) return;
  const moveDtSec = dtSec * idleStride;
  if (!v.atDest) {
    const arrived = moveVillagerToward(
      world,
      map,
      walls,
      v,
      tick,
      moveDtSec,
      speed,
      v.destX,
      v.destY,
      ISLAND_TOWN_ARRIVE_RADIUS,
    );
    if (arrived) {
      v.atDest = true;
      v.wandering = false;
      v.nextWanderTick = tick + idleIntervalTicks(v);
      return;
    }
    if (v.stuckTicks > 70) {
      const transform = world.getTransform(v.eid);
      if (transform) {
        v.anchorX = transform.x;
        v.anchorY = transform.y;
      }
      v.destX = v.anchorX;
      v.destY = v.anchorY;
      v.atDest = true;
      v.stuckTicks = 0;
      v.nextWanderTick = tick + idleIntervalTicks(v);
    }
    return;
  }
  if (tick < v.nextWanderTick) return;
  v.nextWanderTick = tick + idleIntervalTicks(v);
  const roll = hash32(v.eid, tick, WANDER_SALT) / 4294967296;
  const roll2 = hash32(v.eid, tick, WANDER_SALT ^ 0x5a5a) / 4294967296;
  const angle = roll * Math.PI * 2;
  const radius = 0.8 + roll2 * ISLAND_TOWN_IDLE_WANDER_RADIUS;
  const tx = v.anchorX + Math.cos(angle) * radius;
  const ty = v.anchorY + Math.sin(angle) * radius;
  if (!isSafeStaticPosition(map, tx, ty)) return;
  v.destX = tx;
  v.destY = ty;
  v.atDest = false;
  v.wandering = true;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

interface ActiveSite {
  eid: EntityId;
  id: string;
  kind: TownBuildingKind;
  x: number;
  y: number;
  required: number;
  progress: number;
  startedTick: number;
  dirty: boolean;
}

function chooseSitePosition(
  world: World,
  runtime: IslandTownRuntime,
  sites: readonly ActiveSite[],
): Vec2 | null {
  const minSpacingSq =
    ISLAND_TOWN_BUILDING_MIN_SPACING * ISLAND_TOWN_BUILDING_MIN_SPACING;
  const existing: Vec2[] = [];
  for (const site of sites) existing.push({ x: site.x, y: site.y });
  for (const kind of ISLAND_TOWN_BUILDING_KINDS) {
    for (const eid of world.findByKind(kind)) {
      const transform = world.getTransform(eid);
      if (!transform || transform.space !== DEFAULT_SPACE) continue;
      existing.push({ x: transform.x, y: transform.y });
    }
  }
  for (const candidate of runtime.siteCandidates) {
    let blocked = false;
    for (const point of existing) {
      const dx = candidate.x - point.x;
      const dy = candidate.y - point.y;
      if (dx * dx + dy * dy < minSpacingSq) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    for (const point of runtime.siteAvoidPoints) {
      const dx = candidate.x - point.x;
      const dy = candidate.y - point.y;
      if (dx * dx + dy * dy < 9) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    if (world.queryRadius(DEFAULT_SPACE, candidate.x, candidate.y, 0.6).length > 0) {
      continue;
    }
    return { x: candidate.x, y: candidate.y };
  }
  return null;
}

export const islandTownSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const runtime = getIslandTownRuntime(world);
  if (!runtime) return;
  const worldEid = runtime.worldEid;
  const rawSettlement = world.getComponent(worldEid, Settlement);
  if (!rawSettlement) return;
  const dtSec = ctx.dtMs / 1000;
  const map = resolveSpaceMap(DEFAULT_SPACE);

  let settlement = rawSettlement;
  let settlementDirty = false;
  const ensureSettlement = (): SettlementComponent => {
    if (!settlementDirty) {
      settlement = {
        center: { x: settlement.center.x, y: settlement.center.y },
        stock: { wood: settlement.stock.wood, stone: settlement.stock.stone },
        buildings: {
          campfire: settlement.buildings.campfire,
          shelter: settlement.buildings.shelter,
          storehouse: settlement.buildings.storehouse,
          workshop: settlement.buildings.workshop,
        },
        lastPlanTick: settlement.lastPlanTick,
        startedTotal: settlement.startedTotal,
        completedTotal: settlement.completedTotal,
        founded: settlement.founded,
      };
      settlementDirty = true;
    }
    return settlement;
  };

  // 1. One-time settlement-founded announcement.
  if (!settlement.founded) {
    const s = ensureSettlement();
    s.founded = true;
    ctx.emitAll("settlement-founded", {
      x: s.center.x,
      y: s.center.y,
      npcCount: runtime.villagers.length,
      targets: {
        campfire: runtime.targets.campfire,
        shelter: runtime.targets.shelter,
        storehouse: runtime.targets.storehouse,
        workshop: runtime.targets.workshop,
      },
    });
  }

  const wallsBySpace =
    world.findByKind("wall").length > 0 ? collectWallsBySpace(world) : null;
  const walls = wallsBySpace?.get(DEFAULT_SPACE) ?? NO_WALLS;

  // 2. Gather active construction sites, then run the planner.
  const siteInfos: ActiveSite[] = [];
  for (const eid of world.findByKind("construction-site")) {
    const comp = world.getComponent(eid, ConstructionSite);
    const transform = world.getTransform(eid);
    if (!comp || !transform) continue;
    siteInfos.push({
      eid,
      id: comp.id,
      kind: comp.kind,
      x: transform.x,
      y: transform.y,
      required: comp.required,
      progress: comp.progress,
      startedTick: comp.startedTick,
      dirty: false,
    });
  }

  while (
    siteInfos.length < ISLAND_TOWN_MAX_CONCURRENT_SITES &&
    settlement.startedTotal < runtime.schedule.length
  ) {
    const kind = runtime.schedule[settlement.startedTotal];
    if (kind === undefined) break;
    const def = ISLAND_TOWN_BUILDINGS[kind];
    if (
      settlement.stock.wood < def.cost.wood ||
      settlement.stock.stone < def.cost.stone
    ) {
      break;
    }
    const position = chooseSitePosition(world, runtime, siteInfos);
    if (position === null) break;
    const s = ensureSettlement();
    s.stock.wood -= def.cost.wood;
    s.stock.stone -= def.cost.stone;
    const siteNumber = s.startedTotal + 1;
    s.startedTotal = siteNumber;
    s.lastPlanTick = tick;
    const siteId = `site-${String(siteNumber).padStart(3, "0")}`;
    const siteEid = world.createEntity("construction-site", {
      transform: { x: position.x, y: position.y, space: DEFAULT_SPACE },
      components: [
        [
          ConstructionSite,
          {
            id: siteId,
            kind,
            progress: 0,
            required: def.workTicks,
            startedTick: tick,
          },
        ],
      ],
    });
    siteInfos.push({
      eid: siteEid,
      id: siteId,
      kind,
      x: position.x,
      y: position.y,
      required: def.workTicks,
      progress: 0,
      startedTick: tick,
      dirty: false,
    });
    ctx.emitAll("construction-started", {
      entityId: siteEid,
      id: siteId,
      kind,
      x: position.x,
      y: position.y,
      required: def.workTicks,
      startedTick: tick,
    });
  }

  // 3. Builder assignment (up to 4 builders per active site, 2 sites max).
  // Recompute only when the active site set changes; pick the nearest free
  // builders so workers do not criss-cross the whole town on every completion.
  const siteByEid = new Map<EntityId, ActiveSite>();
  for (const site of siteInfos) siteByEid.set(site.eid, site);
  const assignmentKey = siteInfos.map((site) => site.eid).join(",");
  if (runtime.assignmentKey !== assignmentKey) {
    runtime.assignmentKey = assignmentKey;
    for (const builder of runtime.builders) builder.assignedSiteEid = null;
    const free = [...runtime.builders];
    for (const site of siteInfos) {
      const scored: Array<{ builder: VillagerRuntimeState; distanceSq: number }> = [];
      for (const builder of free) {
        const transform = world.getTransform(builder.eid);
        if (!transform) continue;
        const dx = transform.x - site.x;
        const dy = transform.y - site.y;
        scored.push({ builder, distanceSq: dx * dx + dy * dy });
      }
      scored.sort(
        (a, b) => a.distanceSq - b.distanceSq || a.builder.eid - b.builder.eid,
      );
      const take = Math.min(ISLAND_TOWN_MAX_BUILDERS_PER_SITE, scored.length);
      for (let i = 0; i < take; i += 1) {
        const selected = scored[i]!.builder;
        selected.assignedSiteEid = site.eid;
        const index = free.indexOf(selected);
        if (index >= 0) free.splice(index, 1);
      }
    }
  }
  for (const v of runtime.builders) {
    if (!world.hasEntity(v.eid)) continue;
    const site =
      v.assignedSiteEid !== null ? siteByEid.get(v.assignedSiteEid) : undefined;
    if (!site) {
      updateIdleVillager(world, map, walls, v, tick, dtSec, ISLAND_TOWN_IDLE_SPEED);
      continue;
    }
    v.idle = false;
    const arrived = moveVillagerToward(
      world,
      map,
      walls,
      v,
      tick,
      dtSec,
      ISLAND_TOWN_BUILDER_SPEED,
      site.x,
      site.y,
      ISLAND_TOWN_BUILD_RANGE,
    );
    if (arrived) {
      if (site.progress < site.required) {
        const workshopBonus =
          settlement.buildings.workshop > 0 &&
          tick % ISLAND_TOWN_WORKSHOP_BONUS_PERIOD === 0
            ? 1
            : 0;
        site.progress = Math.min(site.required, site.progress + 1 + workshopBonus);
        site.dirty = true;
      }
      v.stuckTicks = 0;
    } else if (v.stuckTicks > 120) {
      v.stuckTicks = 0;
    }
  }

  // 4. Complete finished sites (ascending site entity id).
  for (const site of siteInfos) {
    if (site.progress >= site.required) {
      world.destroyEntity(site.eid);
      if (site.kind === "campfire") {
        const buildingEid = world.createEntity("campfire", {
          transform: { x: site.x, y: site.y, space: DEFAULT_SPACE },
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
        const s = ensureSettlement();
        s.buildings.campfire += 1;
        s.completedTotal += 1;
        ctx.emitAll("construction-completed", {
          entityId: buildingEid,
          siteEntityId: site.eid,
          siteId: site.id,
          kind: site.kind,
          x: site.x,
          y: site.y,
        });
      } else {
        const buildingEid = world.createEntity(site.kind, {
          transform: { x: site.x, y: site.y, space: DEFAULT_SPACE },
        });
        const s = ensureSettlement();
        s.buildings[site.kind] += 1;
        s.completedTotal += 1;
        ctx.emitAll("construction-completed", {
          entityId: buildingEid,
          siteEntityId: site.eid,
          siteId: site.id,
          kind: site.kind,
          x: site.x,
          y: site.y,
        });
      }
    } else if (site.dirty) {
      world.setComponent(site.eid, ConstructionSite, {
        id: site.id,
        kind: site.kind,
        progress: site.progress,
        required: site.required,
        startedTick: site.startedTick,
      });
    }
  }

  // 5. Gatherers.
  const needIndex = Math.min(settlement.startedTotal, runtime.schedule.length);
  const remainingWood = runtime.woodNeedSuffix[needIndex] ?? 0;
  const remainingStone = runtime.stoneNeedSuffix[needIndex] ?? 0;
  const needWood = settlement.stock.wood < remainingWood;
  const needStone = settlement.stock.stone < remainingStone;
  for (const v of runtime.gatherers) {
    if (!world.hasEntity(v.eid)) continue;
    let resourceClass: ResourceClass | null = null;
    if (needWood && needStone) {
      resourceClass = v.index % 4 === 3 ? "stone" : "wood";
    } else if (needWood) {
      resourceClass = "wood";
    } else if (needStone) {
      resourceClass = "stone";
    }
    if (resourceClass === null) {
      updateIdleVillager(world, map, walls, v, tick, dtSec, ISLAND_TOWN_IDLE_SPEED);
      continue;
    }

    let target: ResourceNodeInfo | undefined;
    if (v.targetEid !== null) {
      const info = runtime.resourceByEid.get(v.targetEid);
      if (info !== undefined && info.resourceClass === resourceClass) {
        const node = world.getComponent(v.targetEid, ResourceNode);
        if (node && node.remaining > 0) target = info;
      }
      if (target === undefined) v.targetEid = null;
    }
    if (target === undefined) {
      const transform = world.getTransform(v.eid);
      if (!transform) continue;
      const list = resourceClass === "wood" ? runtime.woodNodes : runtime.stoneNodes;
      const ignored =
        v.ignoreUntilTick > tick ? v.ignoreTargetEid : null;
      let bestDistanceSq = Infinity;
      let bestNode: ResourceNodeInfo | undefined;
      for (const node of list) {
        if (node.eid === ignored) continue;
        const nodeComponent = world.getComponent(node.eid, ResourceNode);
        if (!nodeComponent || nodeComponent.remaining <= 0) continue;
        const dx = node.x - transform.x;
        const dy = node.y - transform.y;
        const distanceSq = dx * dx + dy * dy;
        if (
          distanceSq < bestDistanceSq ||
          (distanceSq === bestDistanceSq &&
            bestNode !== undefined &&
            node.eid < bestNode.eid)
        ) {
          bestDistanceSq = distanceSq;
          bestNode = node;
        }
      }
      if (bestNode !== undefined) {
        target = bestNode;
        v.targetEid = bestNode.eid;
      }
    }
    if (target === undefined) {
      updateIdleVillager(world, map, walls, v, tick, dtSec, ISLAND_TOWN_IDLE_SPEED);
      continue;
    }

    v.idle = false;
    const arrived = moveVillagerToward(
      world,
      map,
      walls,
      v,
      tick,
      dtSec,
      ISLAND_TOWN_NPC_SPEED,
      target.x,
      target.y,
      ISLAND_TOWN_GATHER_RANGE,
    );
    if (arrived) {
      if (tick >= v.cooldownUntilTick) {
        const node = world.getComponent(target.eid, ResourceNode);
        if (node && node.remaining > 0 && isResourceKind(target.kind)) {
          const def = RESOURCE_DEFS[target.kind];
          const remaining = node.remaining - 1;
          const respawnAtTick = remaining <= 0 ? tick + def.respawnTicks : 0;
          world.setComponent(target.eid, ResourceNode, { remaining, respawnAtTick });
          const s = ensureSettlement();
          if (def.yields === "wood") s.stock.wood += 1;
          else if (def.yields === "stone") s.stock.stone += 1;
          v.cooldownUntilTick = tick + ISLAND_TOWN_GATHER_COOLDOWN_TICKS;
          if (remaining <= 0) v.targetEid = null;
        } else {
          v.targetEid = null;
        }
      }
    } else if (v.stuckTicks > 45) {
      if (v.targetEid !== null) {
        v.ignoreTargetEid = v.targetEid;
        v.ignoreUntilTick = tick + 200;
        v.targetEid = null;
      }
      v.stuckTicks = 0;
    }
  }

  // 6. Settlers: walk from random island spawns into rings around town, then
  // idle and wander infrequently.
  for (const v of runtime.settlers) {
    if (!world.hasEntity(v.eid)) continue;
    updateIdleVillager(
      world,
      map,
      walls,
      v,
      tick,
      dtSec,
      ISLAND_TOWN_SETTLER_SPEED,
    );
  }

  if (settlementDirty) {
    world.setComponent(worldEid, Settlement, settlement);
  }
};

// ---------------------------------------------------------------------------
// Diagnostics helper
// ---------------------------------------------------------------------------

export interface IslandTownStats {
  npcCount: number;
  roles: { gatherer: number; builder: number; settler: number };
  buildings: SettlementBuildings;
  stock: SettlementStock;
  startedTotal: number;
  completedTotal: number;
  activeSites: number;
  targets: IslandTownTargets;
  townComplete: boolean;
  settlement: SettlementComponent | undefined;
}

export function getIslandTownStats(world: World): IslandTownStats {
  const roles = { gatherer: 0, builder: 0, settler: 0 };
  let npcCount = 0;
  for (const eid of world.query(Villager)) {
    const comp = world.getComponent(eid, Villager);
    if (!comp) continue;
    npcCount += 1;
    roles[comp.role] += 1;
  }
  const worldEid = getWorldEntity(world);
  const settlement =
    worldEid !== undefined ? world.getComponent(worldEid, Settlement) : undefined;
  const targets = computeIslandTownTargets(ISLAND_TOWN_CONFIG.npcCount);
  const buildings = settlement?.buildings ?? {
    campfire: 0,
    shelter: 0,
    storehouse: 0,
    workshop: 0,
  };
  const stock = settlement?.stock ?? { wood: 0, stone: 0 };
  const completedTotal = settlement?.completedTotal ?? 0;
  return {
    npcCount,
    roles,
    buildings: { ...buildings },
    stock: { ...stock },
    startedTotal: settlement?.startedTotal ?? 0,
    completedTotal,
    activeSites: world.findByKind("construction-site").length,
    targets,
    townComplete:
      buildings.campfire >= targets.campfire &&
      buildings.shelter >= targets.shelter &&
      buildings.storehouse >= targets.storehouse &&
      buildings.workshop >= targets.workshop,
    settlement,
  };
}
