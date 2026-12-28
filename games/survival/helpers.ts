/**
 * Shared entity/component helpers for systems and command handlers.
 * Pure functions; all persistent mutations replace component values via
 * world.setComponent so replication/persistence sees the change.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import {
  ActionCooldowns,
  Campfire,
  Chest,
  Corpse,
  Dead,
  EnemyBrain,
  Equipment,
  Health,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  SpawnPoint,
  Trader,
  type ActionCooldownsComponent,
  type CampfireComponent,
  type ChestComponent,
  type CorpseComponent,
  type DeadComponent,
  type EnemyBrainComponent,
  type EquipmentComponent,
  type HealthComponent,
  type IntentComponent,
  type InventoryComponent,
  type NeedsComponent,
  type PlayerInfoComponent,
  type TraderComponent,
} from "./components.js";
import {
  birthsForSeason,
  BOAR_DAILY_SPAWN,
  BOAR_MIN_ENTITY_DISTANCE,
  BOAR_MIN_PLAYER_DISTANCE,
  boarCap,
  boarMinPerDay,
  CORPSE_TTL_TICKS,
  ENEMY_DEFS,
  FISH_CATCH_CHANCE,
  isEnemyKind,
  PLAYER_RESPAWN_TICKS,
  RABBIT_MIN_PLAYER_DISTANCE,
  rabbitCap,
  rabbitMinPerDay,
  seasonForDay,
  TRADER_NAME,
  WALL_HALF_EXTENT,
  WOLF_MIN_PLAYER_DISTANCE,
  WOLF_SPAWN_COUNT,
  type EnemyKind,
} from "./content.js";
import { cloneInventory, cloneSlot, createEmptyInventory } from "./inventory.js";
import {
  canStepOnto,
  clampToMap,
  hash32,
  MAP_SEED,
  DEFAULT_SPACE,
  PLAYER_RADIUS,
  planAnimalSpawns,
  planRabbitSpawns,
  planWolfSpawns,
  resolveSpaceMap,
  spaceSeed,
  spawnCenter,
  tileKeyAtPosition,
  tilesNearPositions,
  type IslandMap,
  type Vec2,
} from "./map.js";
import type { Transform } from "../../src/core/types.js";

export interface LivingPlayer {
  eid: EntityId;
  info: PlayerInfoComponent;
  health: HealthComponent;
  needs: NeedsComponent;
  transform: Transform;
  equipment: EquipmentComponent;
  inventory: InventoryComponent;
}

export interface LivingEnemy {
  eid: EntityId;
  kind: EnemyKind;
  health: HealthComponent;
  transform: Transform;
}

/** Resolved AI target (living player or living enemy) with space-local distance. */
export interface AiTarget {
  eid: EntityId;
  kind: "player" | EnemyKind;
  x: number;
  y: number;
  health: HealthComponent;
  distance: number;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function distanceBetween(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function getWorldEntity(world: World): EntityId | undefined {
  const byKind = world.findByKind("world");
  if (byKind.length > 0) return byKind[0];
  return undefined;
}

export function getCooldowns(world: World, eid: EntityId): ActionCooldownsComponent {
  const current = world.getComponent(eid, ActionCooldowns);
  if (!current) {
    return {
      attackReadyTick: 0,
      drinkReadyTick: 0,
      gatherReadyTick: 0,
      portalReadyTick: 0,
      fishReadyTick: 0,
    };
  }
  return {
    attackReadyTick: isFiniteNumber(current.attackReadyTick) ? current.attackReadyTick : 0,
    drinkReadyTick: isFiniteNumber(current.drinkReadyTick) ? current.drinkReadyTick : 0,
    gatherReadyTick: isFiniteNumber(current.gatherReadyTick) ? current.gatherReadyTick : 0,
    portalReadyTick: isFiniteNumber(current.portalReadyTick) ? current.portalReadyTick : 0,
    fishReadyTick: isFiniteNumber(current.fishReadyTick) ? current.fishReadyTick : 0,
  };
}

export function setCooldowns(
  world: World,
  eid: EntityId,
  patch: Partial<ActionCooldownsComponent>,
): ActionCooldownsComponent {
  const next: ActionCooldownsComponent = { ...getCooldowns(world, eid), ...patch };
  world.setComponent(eid, ActionCooldowns, next);
  return next;
}

export function getInventory(world: World, eid: EntityId): InventoryComponent {
  const current = world.getComponent(eid, Inventory);
  if (current && Array.isArray(current.slots)) return current;
  return createEmptyInventory();
}

export function getEquipment(world: World, eid: EntityId): EquipmentComponent {
  const current = world.getComponent(eid, Equipment);
  return {
    tool: current?.tool ?? null,
    weapon: current?.weapon ?? null,
  };
}

export function getIntent(world: World, eid: EntityId): IntentComponent | undefined {
  const intent = world.getComponent(eid, Intent);
  if (!intent) return undefined;
  return {
    dx: isFiniteNumber(intent.dx) ? intent.dx : 0,
    dy: isFiniteNumber(intent.dy) ? intent.dy : 0,
  };
}

export function setIntent(
  world: World,
  eid: EntityId,
  dx: number,
  dy: number,
): IntentComponent {
  const next: IntentComponent = { dx, dy };
  world.setComponent(eid, Intent, next);
  return next;
}

export function isPlayerDead(world: World, eid: EntityId): boolean {
  return world.hasComponent(eid, Dead);
}

export function getLivingPlayer(world: World, eid: EntityId | null): LivingPlayer | null {
  if (eid === null || !world.hasEntity(eid)) return null;
  if (!world.hasComponent(eid, PlayerInfo)) return null;
  if (world.hasComponent(eid, Dead)) return null;
  const health = world.getComponent(eid, Health);
  if (!health || health.current <= 0) return null;
  const transform = world.getTransform(eid);
  if (!transform) return null;
  const needs = world.getComponent(eid, Needs) ?? {
    hunger: 0,
    maxHunger: 100,
    thirst: 0,
    maxThirst: 100,
  };
  return {
    eid,
    info: world.getComponent(eid, PlayerInfo) ?? { name: "" },
    health,
    needs,
    transform: { ...transform },
    equipment: getEquipment(world, eid),
    inventory: getInventory(world, eid),
  };
}

export function listLivingPlayers(world: World): LivingPlayer[] {
  const result: LivingPlayer[] = [];
  for (const eid of world.query(PlayerInfo)) {
    const player = getLivingPlayer(world, eid);
    if (player) result.push(player);
  }
  return result;
}

export function listLivingEnemies(world: World): LivingEnemy[] {
  const result: LivingEnemy[] = [];
  const ids = [
    ...world.findByKind("boar"),
    ...world.findByKind("wolf"),
    ...world.findByKind("rabbit"),
  ].sort((a, b) => a - b);
  for (const eid of ids) {
    const kind = world.getKind(eid);
    if (!isEnemyKind(kind)) continue;
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;
    result.push({ eid, kind, health, transform: { ...transform } });
  }
  return result;
}

/**
 * Living-player positions bucketed into a per-space spatial grid of cell size
 * `radius`, built once per tick so wildlife active-radius checks stay local on
 * large maps instead of scanning every player for every creature.
 */
export interface ActivePlayerIndex {
  radius: number;
  cellsBySpace: Map<string, Map<string, Vec2[]>>;
}

export function buildActivePlayerIndex(
  world: World,
  radius: number,
): ActivePlayerIndex {
  const cellsBySpace = new Map<string, Map<string, Vec2[]>>();
  for (const player of listLivingPlayers(world)) {
    const { x, y, space } = player.transform;
    let cells = cellsBySpace.get(space);
    if (!cells) {
      cells = new Map();
      cellsBySpace.set(space, cells);
    }
    const key = `${Math.floor(x / radius)},${Math.floor(y / radius)}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = [];
      cells.set(key, cell);
    }
    cell.push({ x, y });
  }
  return { radius, cellsBySpace };
}

/** Whether any indexed living player in `space` is within radius (<=) of (x, y). */
export function hasActivePlayerNear(
  index: ActivePlayerIndex,
  space: string,
  x: number,
  y: number,
): boolean {
  const cells = index.cellsBySpace.get(space);
  if (!cells) return false;
  const radius = index.radius;
  const cellX = Math.floor(x / radius);
  const cellY = Math.floor(y / radius);
  for (let gx = cellX - 1; gx <= cellX + 1; gx += 1) {
    for (let gy = cellY - 1; gy <= cellY + 1; gy += 1) {
      const cell = cells.get(`${gx},${gy}`);
      if (!cell) continue;
      for (const player of cell) {
        if (Math.hypot(player.x - x, player.y - y) <= radius) return true;
      }
    }
  }
  return false;
}

export function nearestLivingEnemy(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
): LivingEnemy | null {
  let best: LivingEnemy | null = null;
  let bestDistance = Infinity;
  for (const enemy of listLivingEnemies(world)) {
    if (enemy.transform.space !== space) continue;
    const d = Math.hypot(enemy.transform.x - x, enemy.transform.y - y);
    if (d > maxDistance) continue;
    if (d < bestDistance || (d === bestDistance && best !== null && enemy.eid < best.eid)) {
      best = enemy;
      bestDistance = d;
    }
  }
  return best;
}

/**
 * Nearest living target among the given kinds in `space` within maxDistance.
 * `kinds` may include "player" and any enemy kind; distance ties break by
 * ascending entity id. Missing/dead entities are ignored, and `excludeEid`
 * excludes the acting entity itself when needed.
 */
export function nearestLivingTarget(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
  kinds: readonly string[],
  excludeEid?: EntityId,
): AiTarget | null {
  let best: AiTarget | null = null;
  const consider = (candidate: AiTarget): void => {
    if (candidate.distance > maxDistance) return;
    if (
      best === null ||
      candidate.distance < best.distance ||
      (candidate.distance === best.distance && candidate.eid < best.eid)
    ) {
      best = candidate;
    }
  };

  if (kinds.includes("player")) {
    for (const player of listLivingPlayers(world)) {
      if (player.eid === excludeEid) continue;
      if (player.transform.space !== space) continue;
      const distance = Math.hypot(player.transform.x - x, player.transform.y - y);
      consider({
        eid: player.eid,
        kind: "player",
        x: player.transform.x,
        y: player.transform.y,
        health: { ...player.health },
        distance,
      });
    }
  }
  for (const enemy of listLivingEnemies(world)) {
    if (enemy.eid === excludeEid) continue;
    if (!kinds.includes(enemy.kind)) continue;
    if (enemy.transform.space !== space) continue;
    const distance = Math.hypot(enemy.transform.x - x, enemy.transform.y - y);
    consider({
      eid: enemy.eid,
      kind: enemy.kind,
      x: enemy.transform.x,
      y: enemy.transform.y,
      health: { ...enemy.health },
      distance,
    });
  }
  return best;
}

/** Per-space candidate buckets used by the per-tick AI target search. */
export interface TargetCandidateBucket {
  player: EntityId[];
  boar: EntityId[];
  wolf: EntityId[];
  rabbit: EntityId[];
}

export interface TargetCandidateIndex {
  bySpace: Map<string, TargetCandidateBucket>;
}

export interface EnemyKindIdLists {
  boar?: readonly EntityId[];
  wolf?: readonly EntityId[];
  rabbit?: readonly EntityId[];
}

/**
 * Build a per-space candidate index once per tick (or per system pass) so AI
 * target selection does not rescan every entity for every creature.
 */
export function buildTargetCandidateIndex(
  world: World,
  enemyKindIds?: EnemyKindIdLists,
): TargetCandidateIndex {
  const bySpace = new Map<string, TargetCandidateBucket>();
  const bucketFor = (space: string): TargetCandidateBucket => {
    let bucket = bySpace.get(space);
    if (!bucket) {
      bucket = { player: [], boar: [], wolf: [], rabbit: [] };
      bySpace.set(space, bucket);
    }
    return bucket;
  };
  for (const eid of world.query(PlayerInfo)) {
    const transform = world.getTransform(eid);
    if (!transform) continue;
    bucketFor(transform.space).player.push(eid);
  }
  const kindIds: Record<EnemyKind, readonly EntityId[]> = {
    boar: enemyKindIds?.boar ?? world.findByKind("boar"),
    wolf: enemyKindIds?.wolf ?? world.findByKind("wolf"),
    rabbit: enemyKindIds?.rabbit ?? world.findByKind("rabbit"),
  };
  for (const kind of ["boar", "wolf", "rabbit"] as const) {
    for (const eid of kindIds[kind]) {
      const transform = world.getTransform(eid);
      if (!transform) continue;
      bucketFor(transform.space)[kind].push(eid);
    }
  }
  return { bySpace };
}

/**
 * Same result as nearestLivingTarget, but reads candidate ids from a
 * per-space index. Liveness, health and position are still read live so
 * mid-tick attacks, deaths and movement match the uncached search exactly.
 */
export function nearestLivingTargetFromIndex(
  index: TargetCandidateIndex,
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
  kinds: readonly string[],
  excludeEid?: EntityId,
): AiTarget | null {
  const bucket = index.bySpace.get(space);
  if (!bucket) return null;
  let best: AiTarget | null = null;

  const considerIds = (ids: readonly EntityId[], kind: "player" | EnemyKind): void => {
    for (const candidateEid of ids) {
      if (candidateEid === excludeEid) continue;
      if (!world.hasEntity(candidateEid)) continue;
      if (kind === "player") {
        if (!world.hasComponent(candidateEid, PlayerInfo)) continue;
        if (world.hasComponent(candidateEid, Dead)) continue;
      }
      const health = world.getComponent(candidateEid, Health);
      if (!health || health.current <= 0) continue;
      const transform = world.getTransform(candidateEid);
      if (!transform || transform.space !== space) continue;
      const distance = Math.hypot(transform.x - x, transform.y - y);
      if (distance > maxDistance) continue;
      if (
        best !== null &&
        (distance > best.distance ||
          (distance === best.distance && candidateEid >= best.eid))
      ) {
        continue;
      }
      best = {
        eid: candidateEid,
        kind,
        x: transform.x,
        y: transform.y,
        health: { ...health },
        distance,
      };
    }
  };

  if (kinds.includes("player")) considerIds(bucket.player, "player");
  for (const kind of kinds) {
    if (kind === "boar" || kind === "wolf" || kind === "rabbit") {
      considerIds(bucket[kind], kind);
    }
  }
  return best;
}

/** Player index used for deterministic spawn offsets (ascending entity id). */
export function playerIndex(world: World, eid: EntityId): number {
  const players = world.query(PlayerInfo);
  const index = players.indexOf(eid);
  return index >= 0 ? index : 0;
}

export function applyPlayerDeath(ctx: GameContext, eid: EntityId): void {
  const { world } = ctx;
  if (!world.hasEntity(eid)) return;
  if (world.hasComponent(eid, Dead)) return;
  const health = world.getComponent(eid, Health);
  if (health) {
    world.setComponent(eid, Health, { current: 0, max: health.max });
  }
  const inventory = getInventory(world, eid);
  const hasItems = inventory.slots.some((slot) => slot !== null && slot.count > 0);
  const transform = world.getTransform(eid);
  if (hasItems && transform) {
    const corpseEid = world.createEntity("corpse", {
      transform: { x: transform.x, y: transform.y, space: transform.space },
      components: [
        [
          Corpse,
          {
            name: world.getComponent(eid, PlayerInfo)?.name ?? "未知",
            items: cloneInventory(inventory).slots,
            expiresAtTick: ctx.tick + CORPSE_TTL_TICKS,
          },
        ],
      ],
    });
    ctx.emitAll("corpse-spawned", {
      entityId: corpseEid,
      ownerEntityId: eid,
      x: transform.x,
      y: transform.y,
    });
  }
  world.setComponent(eid, Inventory, createEmptyInventory());
  setIntent(world, eid, 0, 0);
  const dead: DeadComponent = { respawnAtTick: ctx.tick + PLAYER_RESPAWN_TICKS };
  world.setComponent(eid, Dead, dead);
  ctx.emitAll("player-died", { entityId: eid });
}

export interface NearbyCampfire {
  eid: EntityId;
  campfire: CampfireComponent;
  transform: Transform;
  distance: number;
}

/** Nearest campfire entity (with a Campfire component) within maxDistance. */
export function nearestCampfire(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
  options: { litOnly?: boolean } = {},
): NearbyCampfire | null {
  let best: NearbyCampfire | null = null;
  for (const eid of world.findByKind("campfire")) {
    const campfire = world.getComponent(eid, Campfire);
    if (!campfire) continue;
    if ((options.litOnly ?? false) && campfire.lit !== true) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    const distance = Math.hypot(transform.x - x, transform.y - y);
    if (distance > maxDistance) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && eid < best.eid)
    ) {
      best = {
        eid,
        campfire: { ...campfire },
        transform: { ...transform },
        distance,
      };
    }
  }
  return best;
}

export interface NearbyCorpse {
  eid: EntityId;
  corpse: CorpseComponent;
  transform: Transform;
  distance: number;
}

/** Nearest lootable corpse within maxDistance in the same space. */
export function nearestCorpse(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
): NearbyCorpse | null {
  let best: NearbyCorpse | null = null;
  for (const eid of world.findByKind("corpse")) {
    const corpse = world.getComponent(eid, Corpse);
    if (!corpse) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    const distance = Math.hypot(transform.x - x, transform.y - y);
    if (distance > maxDistance) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && eid < best.eid)
    ) {
      best = {
        eid,
        corpse: {
          name: corpse.name,
          items: corpse.items.map((slot) => (slot ? cloneSlot(slot) : null)),
          expiresAtTick: corpse.expiresAtTick,
        },
        transform: { ...transform },
        distance,
      };
    }
  }
  return best;
}

export interface NearbyChest {
  eid: EntityId;
  chest: ChestComponent;
  transform: Transform;
  distance: number;
}

/** Nearest chest entity (kind "chest" with a Chest component) in range. */
export function nearestChest(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
): NearbyChest | null {
  let best: NearbyChest | null = null;
  for (const eid of world.findByKind("chest")) {
    const chest = world.getComponent(eid, Chest);
    if (!chest) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    const distance = Math.hypot(transform.x - x, transform.y - y);
    if (distance > maxDistance) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && eid < best.eid)
    ) {
      best = {
        eid,
        chest: {
          slots: Array.isArray(chest.slots)
            ? chest.slots.map((slot) => (slot ? cloneSlot(slot) : null))
            : [],
        },
        transform: { ...transform },
        distance,
      };
    }
  }
  return best;
}

export interface NearbyBed {
  eid: EntityId;
  transform: Transform;
  distance: number;
}

/** Nearest bed entity in range (same space, distance then ascending eid). */
export function nearestBed(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
): NearbyBed | null {
  let best: NearbyBed | null = null;
  for (const eid of world.findByKind("bed")) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    const distance = Math.hypot(transform.x - x, transform.y - y);
    if (distance > maxDistance) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && eid < best.eid)
    ) {
      best = { eid, transform: { ...transform }, distance };
    }
  }
  return best;
}

export interface NearbyTrader {
  eid: EntityId;
  trader: TraderComponent;
  transform: Transform;
  distance: number;
}

/**
 * Nearest trader entity (kind "trader") within maxDistance in the same space.
 * Distance ties break by ascending entity id; a missing Trader component falls
 * back to the default trader name.
 */
export function nearestTrader(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
): NearbyTrader | null {
  let best: NearbyTrader | null = null;
  for (const eid of world.findByKind("trader")) {
    const trader = world.getComponent(eid, Trader);
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    const distance = Math.hypot(transform.x - x, transform.y - y);
    if (distance > maxDistance) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && eid < best.eid)
    ) {
      best = {
        eid,
        trader: { name: trader?.name ?? TRADER_NAME },
        transform: { ...transform },
        distance,
      };
    }
  }
  return best;
}

export type StructureKind = "wall" | "chest" | "bed" | "campfire";

const STRUCTURE_KINDS: readonly StructureKind[] = ["wall", "chest", "bed", "campfire"];

export interface NearbyStructure {
  eid: EntityId;
  kind: StructureKind;
  transform: Transform;
  distance: number;
}

/** Nearest structure (wall/chest/bed/campfire) in range, distance then eid. */
export function nearestStructure(
  world: World,
  space: string,
  x: number,
  y: number,
  maxDistance: number,
): NearbyStructure | null {
  let best: NearbyStructure | null = null;
  for (const kind of STRUCTURE_KINDS) {
    for (const eid of world.findByKind(kind)) {
      const transform = world.getTransform(eid);
      if (!transform || transform.space !== space) continue;
      const distance = Math.hypot(transform.x - x, transform.y - y);
      if (distance > maxDistance) continue;
      if (
        best === null ||
        distance < best.distance ||
        (distance === best.distance && eid < best.eid)
      ) {
        best = { eid, kind, transform: { ...transform }, distance };
      }
    }
  }
  return best;
}

/** Player's custom spawn point when set and valid; null falls back to default. */
export function getPlayerSpawnPoint(
  world: World,
  eid: EntityId,
): { x: number; y: number; space: string } | null {
  const spawnPoint = world.getComponent(eid, SpawnPoint);
  if (!spawnPoint) return null;
  if (
    !isFiniteNumber(spawnPoint.x) ||
    !isFiniteNumber(spawnPoint.y) ||
    typeof spawnPoint.space !== "string"
  ) {
    return null;
  }
  return { x: spawnPoint.x, y: spawnPoint.y, space: spawnPoint.space };
}

/** Tile keys near portals in `space` that spawns should avoid. */
export function getPortalExclusionTiles(
  world: World,
  space: string,
  map: IslandMap = resolveSpaceMap(space),
  radius: number = 1.5,
): Set<string> {
  const positions: Vec2[] = [];
  for (const portalEid of world.findByKind("portal")) {
    const transform = world.getTransform(portalEid);
    if (transform && transform.space === space) {
      positions.push({ x: transform.x, y: transform.y });
    }
  }
  return tilesNearPositions(map, positions, radius);
}

/**
 * Living rabbits in `space` (entities kind "rabbit" with Health > 0). When
 * `space` is omitted, counts living rabbits across all spaces.
 */
export function countLivingRabbits(world: World, space?: string): number {
  let count = 0;
  for (const eid of world.findByKind("rabbit")) {
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;
    if (space !== undefined && transform.space !== space) continue;
    count += 1;
  }
  return count;
}

/**
 * Living boars in `space` (entities kind "boar" with Health > 0). When `space`
 * is omitted, counts living boars across all spaces.
 */
export function countLivingBoars(world: World, space?: string): number {
  let count = 0;
  for (const eid of world.findByKind("boar")) {
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;
    if (space !== undefined && transform.space !== space) continue;
    count += 1;
  }
  return count;
}

/** Round a growth value to 3 decimal places to avoid floating-point noise. */
export function roundTo3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Deterministically spawn daily replenishment rabbits without events. */
export function spawnDailyRabbits(
  world: World,
  day: number,
  count: number,
  space: string = DEFAULT_SPACE,
): number {
  if (count <= 0) return 0;
  const map = resolveSpaceMap(space);
  const playerPositions = listLivingPlayers(world)
    .filter((player) => player.transform.space === space)
    .map((player) => ({
      x: player.transform.x,
      y: player.transform.y,
    }));
  const occupied = new Set<string>();
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === space) {
      occupied.add(tileKeyAtPosition(transform.x, transform.y));
    }
  }
  for (const key of getPortalExclusionTiles(world, space, map)) occupied.add(key);
  for (const key of tilesNearPositions(map, [spawnCenter(map)], 1.5)) occupied.add(key);
  const seed = (spaceSeed(space) ^ Math.imul(day, 2654435761) ^ 0x7abb17) >>> 0;
  const spots = planRabbitSpawns(map, count, {
    seed,
    minDistanceFromSpawn: 0,
    playerPositions,
    minPlayerDistance: RABBIT_MIN_PLAYER_DISTANCE,
    excludeTiles: occupied,
  });
  for (const spot of spots) {
    spawnEnemy(world, "rabbit", spot.x, spot.y, space);
  }
  return spots.length;
}

/** Deterministically spawn daily replenishment boars without events. */
export function spawnDailyBoars(
  world: World,
  day: number,
  count: number,
  space: string = DEFAULT_SPACE,
): number {
  if (count <= 0) return 0;
  const map = resolveSpaceMap(space);
  const playerPositions = listLivingPlayers(world)
    .filter((player) => player.transform.space === space)
    .map((player) => ({
      x: player.transform.x,
      y: player.transform.y,
    }));
  const entityPositions: Vec2[] = [];
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === space) {
      entityPositions.push({ x: transform.x, y: transform.y });
    }
  }
  const excludeTiles = getPortalExclusionTiles(world, space, map);
  for (const key of tilesNearPositions(map, [spawnCenter(map)], 1.5)) {
    excludeTiles.add(key);
  }
  const seed = (spaceSeed(space) ^ Math.imul(day, 2654435761) ^ 0xb0a2) >>> 0;
  // Margin over the spec minimums so a freshly spawned boar that wanders on
  // the same tick still satisfies ">= 8 tiles from players" and "not within
  // 0.8 of existing transformed entities".
  const spots = planAnimalSpawns(map, count, {
    seed,
    minDistanceFromSpawn: 0,
    playerPositions,
    minPlayerDistance: BOAR_MIN_PLAYER_DISTANCE + 1,
    entityPositions,
    minEntityDistance: BOAR_MIN_ENTITY_DISTANCE + 0.5,
    excludeTiles,
  });
  for (const spot of spots) {
    spawnEnemy(world, "boar", spot.x, spot.y, space);
  }
  return spots.length;
}

/**
 * Apply one day's rabbit population update for a space: first floor
 * replenishment up to the daily minimum, then seasonal births up to the
 * space's rabbit cap. Returns the total number of rabbits spawned.
 */
export function applyDailyRabbitsForSpace(
  world: World,
  day: number,
  space: string = DEFAULT_SPACE,
): number {
  let spawned = 0;
  const minimum = rabbitMinPerDay(space);
  const living = countLivingRabbits(world, space);
  if (living < minimum) {
    spawned += spawnDailyRabbits(world, day, minimum - living, space);
  }
  const afterFloor = countLivingRabbits(world, space);
  const cap = rabbitCap(space);
  if (afterFloor < cap) {
    const births = birthsForSeason(space, seasonForDay(day)).rabbit;
    const room = Math.min(births, cap - afterFloor);
    if (room > 0) {
      spawned += spawnDailyRabbits(world, day, room, space);
    }
  }
  return spawned;
}

/**
 * Apply one day's boar population update for a space: first floor
 * replenishment toward the daily minimum (at most BOAR_DAILY_SPAWN), then
 * seasonal births up to the space's boar cap. Returns the total spawned.
 */
export function applyDailyBoarsForSpace(
  world: World,
  day: number,
  space: string = DEFAULT_SPACE,
): number {
  let spawned = 0;
  const minimum = boarMinPerDay(space);
  const living = countLivingBoars(world, space);
  if (living < minimum) {
    const floorCount = Math.min(BOAR_DAILY_SPAWN, minimum - living);
    if (floorCount > 0) {
      spawned += spawnDailyBoars(world, day, floorCount, space);
    }
  }
  const afterFloor = countLivingBoars(world, space);
  const cap = boarCap(space);
  if (afterFloor < cap) {
    const births = birthsForSeason(space, seasonForDay(day)).boar;
    const room = Math.min(births, cap - afterFloor);
    if (room > 0) {
      spawned += spawnDailyBoars(world, day, room, space);
    }
  }
  return spawned;
}

/** Deterministically spawn the nightly wolf pair without events. */
export function spawnNightWolves(
  world: World,
  day: number,
  space: string = DEFAULT_SPACE,
): number {
  const map = resolveSpaceMap(space);
  const playerPositions = listLivingPlayers(world)
    .filter((player) => player.transform.space === space)
    .map((player) => ({
      x: player.transform.x,
      y: player.transform.y,
    }));
  if (playerPositions.length === 0) return 0;
  const occupied = new Set<string>();
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === space) {
      occupied.add(tileKeyAtPosition(transform.x, transform.y));
    }
  }
  for (const key of getPortalExclusionTiles(world, space, map)) occupied.add(key);
  for (const key of tilesNearPositions(map, [spawnCenter(map)], 1.5)) occupied.add(key);
  const seed = (spaceSeed(space) ^ Math.imul(day, 2654435761)) >>> 0;
  // Add one tile of margin over the spec minimum so a wolf that starts
  // chasing on the same tick still satisfies ">= 10 tiles at spawn".
  const spots = planWolfSpawns(map, playerPositions, WOLF_SPAWN_COUNT, seed, {
    minPlayerDistance: WOLF_MIN_PLAYER_DISTANCE + 1,
    excludeTiles: occupied,
  });
  for (const spot of spots) {
    spawnEnemy(world, "wolf", spot.x, spot.y, space);
  }
  return spots.length;
}

export function emitNotice(
  ctx: GameContext,
  sessionId: string,
  level: "info" | "warn",
  message: string,
): void {
  ctx.emitTo(sessionId, "notice", { level, message });
}

export function makeEnemyBrain(x: number, y: number): EnemyBrainComponent {
  return {
    targetEid: null,
    attackReadyTick: 0,
    wanderX: 0,
    wanderY: 0,
    nextWanderTick: 0,
    homeX: x,
    homeY: y,
  };
}

/**
 * Validate/repair an enemy brain. Restored enemies have no EnemyBrain (persist:
 * false), so missing or malformed fields fall back to safe values anchored at
 * the current transform.
 */
export function sanitizeEnemyBrain(
  brain: EnemyBrainComponent | undefined,
  transform: Transform,
): EnemyBrainComponent {
  const hasHome =
    brain !== undefined && isFiniteNumber(brain.homeX) && isFiniteNumber(brain.homeY);
  return {
    targetEid:
      brain !== undefined &&
      brain.targetEid !== null &&
      Number.isInteger(brain.targetEid) &&
      brain.targetEid > 0
        ? brain.targetEid
        : null,
    attackReadyTick:
      brain !== undefined && isFiniteNumber(brain.attackReadyTick) && brain.attackReadyTick >= 0
        ? brain.attackReadyTick
        : 0,
    wanderX: brain !== undefined && isFiniteNumber(brain.wanderX) ? brain.wanderX : 0,
    wanderY: brain !== undefined && isFiniteNumber(brain.wanderY) ? brain.wanderY : 0,
    nextWanderTick:
      brain !== undefined && isFiniteNumber(brain.nextWanderTick) && brain.nextWanderTick >= 0
        ? brain.nextWanderTick
        : 0,
    homeX: hasHome && brain !== undefined ? brain.homeX : transform.x,
    homeY: hasHome && brain !== undefined ? brain.homeY : transform.y,
  };
}

export function spawnEnemy(
  world: World,
  kind: EnemyKind,
  x: number,
  y: number,
  space: string = DEFAULT_SPACE,
): EntityId {
  const def = ENEMY_DEFS[kind];
  return world.createEntity(kind, {
    transform: { x, y, space },
    components: [
      [Health, { current: def.health, max: def.health }],
      [EnemyBrain, makeEnemyBrain(x, y)],
    ],
  });
}

/** Deterministic unit wander vector derived from enemy id and tick. */
export function deterministicWanderDirection(eid: EntityId, tick: number): Vec2 {
  const angle = (hash32(eid, tick, MAP_SEED) / 4294967296) * Math.PI * 2;
  return { x: Math.cos(angle), y: Math.sin(angle) };
}

const FISH_ROLL_SALT = 0xf15a7;

/**
 * Deterministic fishing catch roll for an attempt tick and player entity id:
 * hash32(tick, entityId, fixed salt) / 2^32 < FISH_CATCH_CHANCE. Same tick and
 * entity always agree; different ticks vary.
 */
export function fishCatchSucceeds(tick: number, entityId: EntityId): boolean {
  return hash32(tick, entityId, FISH_ROLL_SALT) / 4294967296 < FISH_CATCH_CHANCE;
}

// ---------------------------------------------------------------------------
// Wall collision
// ---------------------------------------------------------------------------

function wallFootprintBlocks(
  world: World,
  space: string,
  x: number,
  y: number,
  radius: number,
  ignored: ReadonlySet<EntityId>,
  ignoreEid?: EntityId,
): boolean {
  for (const wallEid of world.findByKind("wall")) {
    if (wallEid === ignoreEid || ignored.has(wallEid)) continue;
    const transform = world.getTransform(wallEid);
    if (!transform || transform.space !== space) continue;
    if (
      Math.abs(x - transform.x) <= WALL_HALF_EXTENT + radius &&
      Math.abs(y - transform.y) <= WALL_HALF_EXTENT + radius
    ) {
      return true;
    }
  }
  return false;
}

export interface WallCollider {
  eid: EntityId;
  x: number;
  y: number;
}

/** Snapshot wall colliders grouped by space once for a system pass. */
export function collectWallsBySpace(world: World): Map<string, WallCollider[]> {
  const bySpace = new Map<string, WallCollider[]>();
  for (const wallEid of world.findByKind("wall")) {
    const transform = world.getTransform(wallEid);
    if (!transform) continue;
    let list = bySpace.get(transform.space);
    if (!list) {
      list = [];
      bySpace.set(transform.space, list);
    }
    list.push({ eid: wallEid, x: transform.x, y: transform.y });
  }
  return bySpace;
}

function wallListBlocks(
  walls: readonly WallCollider[],
  x: number,
  y: number,
  radius: number,
  ignored: ReadonlySet<EntityId> | undefined,
  ignoreEid?: EntityId,
): boolean {
  for (const wall of walls) {
    if (wall.eid === ignoreEid || (ignored !== undefined && ignored.has(wall.eid))) continue;
    if (
      Math.abs(x - wall.x) <= WALL_HALF_EXTENT + radius &&
      Math.abs(y - wall.y) <= WALL_HALF_EXTENT + radius
    ) {
      return true;
    }
  }
  return false;
}

const NO_IGNORED_WALLS: ReadonlySet<EntityId> = new Set();

/**
 * Whether position (x, y) with `radius` overlaps any wall AABB in `space`.
 * Walls are square footprints of half extent WALL_HALF_EXTENT (0.45).
 */
export function isBlockedByWalls(
  world: World,
  space: string,
  x: number,
  y: number,
  radius: number = PLAYER_RADIUS,
  ignoreEid?: EntityId,
): boolean {
  return wallFootprintBlocks(world, space, x, y, radius, NO_IGNORED_WALLS, ignoreEid);
}

/**
 * Move an entity with combined map/tide collision and wall collision:
 * try the full displacement; when blocked by either map/tide or walls try
 * X-only then Y-only sliding; otherwise stay. Entities whose current center is
 * already inside a wall footprint (e.g. a wall moved onto them) may escape by
 * ignoring the wall(s) containing their current center; walls never trap them.
 */
export function moveWithEntityCollision(
  world: World,
  eid: EntityId,
  space: string,
  map: IslandMap,
  x: number,
  y: number,
  dx: number,
  dy: number,
  radius: number = PLAYER_RADIUS,
  tick: number = 0,
  precomputedWalls?: readonly WallCollider[],
): Vec2 {
  const start = clampToMap(map, x, y, radius);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return start;
  if (dx === 0 && dy === 0) return start;

  let walls: readonly WallCollider[];
  if (precomputedWalls !== undefined) {
    walls = precomputedWalls;
  } else {
    const collected: WallCollider[] = [];
    for (const wallEid of world.findByKind("wall")) {
      const transform = world.getTransform(wallEid);
      if (!transform || transform.space !== space) continue;
      collected.push({ eid: wallEid, x: transform.x, y: transform.y });
    }
    walls = collected;
  }

  const targetX = start.x + dx;
  const targetY = start.y + dy;

  if (walls.length === 0) {
    if (canStepOnto(map, start.x, start.y, targetX, targetY, radius, tick)) {
      return { x: targetX, y: targetY };
    }
    if (dx !== 0 && canStepOnto(map, start.x, start.y, targetX, start.y, radius, tick)) {
      return { x: targetX, y: start.y };
    }
    if (dy !== 0 && canStepOnto(map, start.x, start.y, start.x, targetY, radius, tick)) {
      return { x: start.x, y: targetY };
    }
    return start;
  }

  let escapingWalls: Set<EntityId> | undefined;
  for (const wall of walls) {
    if (wall.eid === eid) continue;
    if (
      Math.abs(start.x - wall.x) <= WALL_HALF_EXTENT &&
      Math.abs(start.y - wall.y) <= WALL_HALF_EXTENT
    ) {
      (escapingWalls ??= new Set<EntityId>()).add(wall.eid);
    }
  }

  const canOccupy = (nx: number, ny: number): boolean => {
    if (!canStepOnto(map, start.x, start.y, nx, ny, radius, tick)) return false;
    return !wallListBlocks(walls, nx, ny, radius, escapingWalls, eid);
  };

  if (canOccupy(targetX, targetY)) return { x: targetX, y: targetY };
  if (dx !== 0 && canOccupy(targetX, start.y)) return { x: targetX, y: start.y };
  if (dy !== 0 && canOccupy(start.x, targetY)) return { x: start.x, y: targetY };
  return start;
}
