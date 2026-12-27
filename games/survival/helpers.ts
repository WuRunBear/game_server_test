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
  Dead,
  EnemyBrain,
  Equipment,
  Health,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  type ActionCooldownsComponent,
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
  ENEMY_DEFS,
  isEnemyKind,
  PLAYER_RESPAWN_TICKS,
  type EnemyKind,
} from "./content.js";
import { createEmptyInventory } from "./inventory.js";
import {
  hash32,
  MAP_SEED,
  DEFAULT_SPACE,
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
  world.setComponent(eid, Inventory, createEmptyInventory());
  setIntent(world, eid, 0, 0);
  const dead: DeadComponent = { respawnAtTick: ctx.tick + PLAYER_RESPAWN_TICKS };
  world.setComponent(eid, Dead, dead);
  ctx.emitAll("player-died", { entityId: eid });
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
