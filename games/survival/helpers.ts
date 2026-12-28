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
  Corpse,
  Dead,
  EnemyBrain,
  Equipment,
  Health,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  type ActionCooldownsComponent,
  type CampfireComponent,
  type CorpseComponent,
  type DeadComponent,
  type EnemyBrainComponent,
  type EquipmentComponent,
  type HealthComponent,
  type IntentComponent,
  type InventoryComponent,
  type NeedsComponent,
  type PlayerInfoComponent,
} from "./components.js";
import {
  BOAR_MIN_ENTITY_DISTANCE,
  BOAR_MIN_PLAYER_DISTANCE,
  CORPSE_TTL_TICKS,
  ENEMY_DEFS,
  isEnemyKind,
  PLAYER_RESPAWN_TICKS,
  RABBIT_MIN_PLAYER_DISTANCE,
  WOLF_MIN_PLAYER_DISTANCE,
  WOLF_SPAWN_COUNT,
  type EnemyKind,
} from "./content.js";
import { cloneInventory, createEmptyInventory } from "./inventory.js";
import {
  hash32,
  MAP_SEED,
  DEFAULT_SPACE,
  planAnimalSpawns,
  planRabbitSpawns,
  planWolfSpawns,
  SURVIVAL_MAP,
  tileKeyAtPosition,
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
    return { attackReadyTick: 0, drinkReadyTick: 0, gatherReadyTick: 0 };
  }
  return {
    attackReadyTick: isFiniteNumber(current.attackReadyTick) ? current.attackReadyTick : 0,
    drinkReadyTick: isFiniteNumber(current.drinkReadyTick) ? current.drinkReadyTick : 0,
    gatherReadyTick: isFiniteNumber(current.gatherReadyTick) ? current.gatherReadyTick : 0,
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
  const ids = world.entityIds();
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
          items: corpse.items.map((slot) =>
            slot ? { itemId: slot.itemId, count: slot.count } : null,
          ),
          expiresAtTick: corpse.expiresAtTick,
        },
        transform: { ...transform },
        distance,
      };
    }
  }
  return best;
}

/** Living rabbits (entities kind "rabbit" with Health > 0). */
export function countLivingRabbits(world: World): number {
  let count = 0;
  for (const eid of world.findByKind("rabbit")) {
    const health = world.getComponent(eid, Health);
    if (health && health.current > 0) count += 1;
  }
  return count;
}

/** Living boars (entities kind "boar" with Health > 0). */
export function countLivingBoars(world: World): number {
  let count = 0;
  for (const eid of world.findByKind("boar")) {
    const health = world.getComponent(eid, Health);
    if (health && health.current > 0) count += 1;
  }
  return count;
}

/** Round a growth value to 3 decimal places to avoid floating-point noise. */
export function roundTo3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Deterministically spawn daily replenishment rabbits without events. */
export function spawnDailyRabbits(world: World, day: number, count: number): number {
  if (count <= 0) return 0;
  const playerPositions = listLivingPlayers(world).map((player) => ({
    x: player.transform.x,
    y: player.transform.y,
  }));
  const occupied = new Set<string>();
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === DEFAULT_SPACE) {
      occupied.add(tileKeyAtPosition(transform.x, transform.y));
    }
  }
  const seed = (MAP_SEED ^ Math.imul(day, 2654435761) ^ 0x7abb17) >>> 0;
  const spots = planRabbitSpawns(SURVIVAL_MAP, count, {
    seed,
    minDistanceFromSpawn: 0,
    playerPositions,
    minPlayerDistance: RABBIT_MIN_PLAYER_DISTANCE,
    excludeTiles: occupied,
  });
  for (const spot of spots) {
    spawnEnemy(world, "rabbit", spot.x, spot.y, DEFAULT_SPACE);
  }
  return spots.length;
}

/** Deterministically spawn daily replenishment boars without events. */
export function spawnDailyBoars(world: World, day: number, count: number): number {
  if (count <= 0) return 0;
  const playerPositions = listLivingPlayers(world).map((player) => ({
    x: player.transform.x,
    y: player.transform.y,
  }));
  const entityPositions: Vec2[] = [];
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === DEFAULT_SPACE) {
      entityPositions.push({ x: transform.x, y: transform.y });
    }
  }
  const seed = (MAP_SEED ^ Math.imul(day, 2654435761) ^ 0xb0a2) >>> 0;
  // Margin over the spec minimums so a freshly spawned boar that wanders on
  // the same tick still satisfies ">= 8 tiles from players" and "not within
  // 0.8 of existing transformed entities".
  const spots = planAnimalSpawns(SURVIVAL_MAP, count, {
    seed,
    minDistanceFromSpawn: 0,
    playerPositions,
    minPlayerDistance: BOAR_MIN_PLAYER_DISTANCE + 1,
    entityPositions,
    minEntityDistance: BOAR_MIN_ENTITY_DISTANCE + 0.5,
  });
  for (const spot of spots) {
    spawnEnemy(world, "boar", spot.x, spot.y, DEFAULT_SPACE);
  }
  return spots.length;
}

/** Deterministically spawn the nightly wolf pair without events. */
export function spawnNightWolves(world: World, day: number): number {
  const playerPositions = listLivingPlayers(world).map((player) => ({
    x: player.transform.x,
    y: player.transform.y,
  }));
  const occupied = new Set<string>();
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === DEFAULT_SPACE) {
      occupied.add(tileKeyAtPosition(transform.x, transform.y));
    }
  }
  const seed = (MAP_SEED ^ Math.imul(day, 2654435761)) >>> 0;
  // Add one tile of margin over the spec minimum so a wolf that starts
  // chasing on the same tick still satisfies ">= 10 tiles at spawn".
  const spots = planWolfSpawns(SURVIVAL_MAP, playerPositions, WOLF_SPAWN_COUNT, seed, {
    minPlayerDistance: WOLF_MIN_PLAYER_DISTANCE + 1,
    excludeTiles: occupied,
  });
  for (const spot of spots) {
    spawnEnemy(world, "wolf", spot.x, spot.y, DEFAULT_SPACE);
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
