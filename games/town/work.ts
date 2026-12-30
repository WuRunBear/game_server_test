/**
 * Timed action adjudication for the town.
 *
 * An action occupies an actor for several game-time ticks. Starting only
 * performs a lightweight precondition check and records the task: it never
 * reserves resources and never grants goods or effects early. At the completion
 * tick the shared executor re-checks the live world (position, indoor state,
 * target stock, inventory capacity, safety), settles the effect once and
 * writes a `lastAction` outcome.
 *
 * Ordering: same-tick completions are sorted by (endsTick, entityId), so the
 * result does not depend on storage/query iteration order. Interruptions
 * (movement intent, actual displacement, entering a building, offline advance)
 * drop the task without partial rewards. Nothing here blocks the simulation
 * tick and no wall-clock time is consulted.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, CommandHandler, SessionInfo, System } from "../../src/game/definition.js";
import {
  TownForage,
  TownWork,
  VisitorIndoor,
  VisitorInfo,
  VisitorIntent,
  VisitorProfile,
  type TownForageComponent,
  type TownWorkComponent,
  type VisitorProfileComponent,
  type WorkActionId,
  type WorkOutcomeComponent,
  type WorkResultCode,
  type WorkTaskComponent,
} from "./components.js";
import {
  VISITOR_INVENTORY_MAX_STACK,
  VISITOR_INVENTORY_MAX_UNITS,
  townTicks,
  type ForageBiome,
  type GoodId,
} from "./content.js";
import {
  TILE_WATER,
  tileCenter,
  type TownMap,
} from "./map.js";
import {
  cloneForage,
  consumeForage,
  createInitialForage,
  forageBiomeAtTile,
} from "./lifecycle.js";
import { getWorldEntity } from "./helpers.js";

export const WORK_ACTION_IDS: readonly WorkActionId[] = Object.freeze(["forage", "fish"]);

/** Game-time durations in legacy ticks, scaled through `townTicks` at load. */
export const WORK_LEGACY_DURATION: Readonly<Record<WorkActionId, number>> = Object.freeze({
  forage: 6,
  fish: 10,
});
export const WORK_DURATION_TICKS: Readonly<Record<WorkActionId, number>> = Object.freeze({
  forage: Math.max(1, Math.round(townTicks(WORK_LEGACY_DURATION.forage))),
  fish: Math.max(1, Math.round(townTicks(WORK_LEGACY_DURATION.fish))),
});

export const FORAGE_MIN_BIOMASS = 0.04;
export const FORAGE_CONSUME_BIOMASS = 0.25;
export const FORAGE_GOOD: GoodId = "vegetables";
export const FISH_GOOD: GoodId = "fish";
/** Maximum displacement from the start position before a task is interrupted. */
export const WORK_MAX_MOVE_DISTANCE = 0.08;
/** Maximum distance from the water tile center to fish (tiles). */
export const FISH_REACH = 2.5;
/** Chebyshev search radius for a water tile adjacent/near the actor. */
export const FISH_SEARCH_RADIUS = 2;

export interface WorkStartResult {
  ok: boolean;
  code?: WorkResultCode;
  task?: WorkTaskComponent;
  work?: TownWorkComponent;
}

function tileAtPosition(map: TownMap, x: number, y: number): number {
  const tx = Math.max(0, Math.min(map.width - 1, Math.floor(x)));
  const ty = Math.max(0, Math.min(map.height - 1, Math.floor(y)));
  return ty * map.width + tx;
}

function tileInBounds(map: TownMap, tile: number): boolean {
  return Number.isInteger(tile) && tile >= 0 && tile < map.tiles.length;
}

/** Nearest water tile within `radius` (Chebyshev), ties by distance then tile index. */
export function findWaterTarget(
  map: TownMap,
  fromTile: number,
  radius: number = FISH_SEARCH_RADIUS,
): number | null {
  const cx = fromTile % map.width;
  const cy = Math.floor(fromTile / map.width);
  let best: number | null = null;
  let bestDist = Infinity;
  for (let dy = -radius; dy <= radius; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
      const tile = y * map.width + x;
      if (map.tiles[tile] !== TILE_WATER) continue;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist || (dist === bestDist && (best === null || tile < best))) {
        best = tile;
        bestDist = dist;
      }
    }
  }
  return best;
}

function inventoryUnits(profile: VisitorProfileComponent): number {
  let total = 0;
  const inv = profile.inventory ?? {};
  for (const key of Object.keys(inv) as GoodId[]) {
    const value = inv[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      total += Math.floor(value);
    }
  }
  return total;
}

function stackCount(profile: VisitorProfileComponent, good: GoodId): number {
  const value = profile.inventory?.[good];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function canCarry(profile: VisitorProfileComponent, good: GoodId): boolean {
  return (
    inventoryUnits(profile) < VISITOR_INVENTORY_MAX_UNITS &&
    stackCount(profile, good) < VISITOR_INVENTORY_MAX_STACK
  );
}

function addInventoryGood(
  profile: VisitorProfileComponent,
  good: GoodId,
  qty: number,
): VisitorProfileComponent {
  const inventory = { ...(profile.inventory ?? {}) };
  inventory[good] = stackCount(profile, good) + qty;
  return { ...profile, inventory };
}

/** Lazily create the persisted/replicated work component for an actor. */
export function ensureTownWork(world: World, eid: EntityId): TownWorkComponent {
  let work = world.getComponent(eid, TownWork);
  if (work === undefined) {
    work = { working: null, lastAction: null, completed: 0, failed: 0, cancelled: 0 };
    world.setComponent(eid, TownWork, work);
  }
  return work;
}

function actorLabel(world: World, eid: EntityId): string | undefined {
  const info = world.getComponent(eid, VisitorInfo);
  return info?.name;
}

function emitWorkEvent(
  ctx: GameContext,
  payload: Record<string, unknown>,
  sessionId?: string,
): void {
  if (sessionId !== undefined) ctx.emitTo(sessionId, "work", payload);
  else ctx.emitAll("work", payload);
}

/**
 * Start a timed visitor action. Pure with respect to resources: validates the
 * current state, records the task, and returns; it does not touch inventory or
 * forage pools even when the action is expected to succeed.
 */
export function beginVisitorWork(
  world: World,
  sim: { map: TownMap },
  tick: number,
  eid: EntityId,
  actionRaw: string,
): WorkStartResult {
  if (actionRaw !== "forage" && actionRaw !== "fish") return { ok: false, code: "invalid_action" };
  const action: WorkActionId = actionRaw;
  if (!world.hasEntity(eid) || !world.hasComponent(eid, VisitorInfo)) {
    return { ok: false, code: "not_visitor" };
  }
  const transform = world.getTransform(eid);
  if (transform === undefined) return { ok: false, code: "not_here" };
  if (world.hasComponent(eid, VisitorIndoor)) return { ok: false, code: "unsafe" };
  const work = ensureTownWork(world, eid);
  if (work.working !== null) return { ok: false, code: "busy" };
  const profile = world.getComponent(eid, VisitorProfile);
  if (profile === undefined) return { ok: false, code: "not_visitor" };
  const map = sim.map;
  const tile = tileAtPosition(map, transform.x, transform.y);

  let targetTile = tile;
  let biome: ForageBiome | undefined;
  if (action === "forage") {
    const found = forageBiomeAtTile(map, tile);
    if (found === null) return { ok: false, code: "not_here" };
    biome = found;
    const worldEid = getWorldEntity(world);
    let forage = world.getComponent(worldEid, TownForage);
    if (forage === undefined) {
      forage = createInitialForage(map);
      world.setComponent(worldEid, TownForage, forage);
    }
    if ((forage.biomes[found]?.biomass ?? 0) < FORAGE_MIN_BIOMASS) {
      return { ok: false, code: "depleted" };
    }
    if (!canCarry(profile, FORAGE_GOOD)) return { ok: false, code: "hands_full" };
  } else {
    const water = findWaterTarget(map, tile);
    if (water === null) return { ok: false, code: "not_here" };
    targetTile = water;
    if (!canCarry(profile, FISH_GOOD)) return { ok: false, code: "hands_full" };
  }

  const task: WorkTaskComponent = {
    action,
    startedTick: tick,
    endsTick: tick + WORK_DURATION_TICKS[action],
    targetTile,
    ...(biome !== undefined ? { biome } : {}),
    originX: transform.x,
    originY: transform.y,
  };
  const next: TownWorkComponent = { ...work, working: task };
  world.setComponent(eid, TownWork, next);
  return { ok: true, task, work: next };
}

/** Explicitly cancel an active task. No inventory or resource changes occur. */
export function cancelTownWork(
  world: World,
  tick: number,
  eid: EntityId,
): { ok: boolean; code: WorkResultCode; work?: TownWorkComponent; outcome?: WorkOutcomeComponent } {
  const work = world.getComponent(eid, TownWork);
  if (work === undefined || work.working === null) return { ok: false, code: "not_working" };
  const outcome: WorkOutcomeComponent = {
    action: work.working.action,
    tick,
    code: "cancelled",
    targetTile: work.working.targetTile,
  };
  const next: TownWorkComponent = {
    ...work,
    working: null,
    lastAction: outcome,
    cancelled: work.cancelled + 1,
  };
  world.setComponent(eid, TownWork, next);
  return { ok: true, code: "cancelled", work: next, outcome };
}

function finishWork(
  world: World,
  eid: EntityId,
  work: TownWorkComponent,
  outcome: WorkOutcomeComponent,
): TownWorkComponent {
  const next: TownWorkComponent = {
    ...work,
    working: null,
    lastAction: outcome,
    completed: work.completed + (outcome.code === "ok" ? 1 : 0),
    failed: work.failed + (outcome.code === "ok" ? 0 : 1),
  };
  world.setComponent(eid, TownWork, next);
  return next;
}

function sameTileNear(
  map: TownMap,
  transform: { x: number; y: number },
  tile: number,
): boolean {
  if (!tileInBounds(map, tile)) return false;
  return tileAtPosition(map, transform.x, transform.y) === tile;
}

/**
 * Complete one due task (or fail a revalidation). Shared by every actor using
 * the work component. Returns the updated work state and the emitted payload.
 */
function resolveTask(
  world: World,
  sim: { map: TownMap },
  tick: number,
  eid: EntityId,
  work: TownWorkComponent,
  task: WorkTaskComponent,
  forageBox: { forage: TownForageComponent | null; dirty: boolean; loaded: boolean },
): { work: TownWorkComponent; outcome: WorkOutcomeComponent; goodId?: GoodId; qty?: number } {
  const map = sim.map;
  const transform = world.getTransform(eid);
  const displaced =
    transform === undefined ||
    Math.hypot(transform.x - task.originX, transform.y - task.originY) > WORK_MAX_MOVE_DISTANCE;
  const leftForageTile =
    task.action === "forage" && transform !== undefined &&
    !sameTileNear(map, transform, task.targetTile);
  if (displaced || leftForageTile) {
    const out: WorkOutcomeComponent = {
      action: task.action,
      tick,
      code: "moved",
      targetTile: task.targetTile,
    };
    return { work: finishWork(world, eid, work, out), outcome: out };
  }
  // The caller (work system) already interrupts moved tasks; check again here
  // so direct executor use also enforces origin distance.
  const profile = world.getComponent(eid, VisitorProfile);
  if (profile === undefined) {
    const out: WorkOutcomeComponent = { action: task.action, tick, code: "not_visitor", targetTile: task.targetTile };
    return { work: finishWork(world, eid, work, out), outcome: out };
  }
  if (task.action === "forage") {
    const biome = task.biome ?? forageBiomeAtTile(map, task.targetTile);
    if (biome === null || biome === undefined) {
      const out: WorkOutcomeComponent = { action: task.action, tick, code: "not_here", targetTile: task.targetTile };
      return { work: finishWork(world, eid, work, out), outcome: out };
    }
    const worldEid = getWorldEntity(world);
    if (!forageBox.loaded) {
      const current = world.getComponent(worldEid, TownForage) ?? createInitialForage(map);
      forageBox.forage = cloneForage(current);
      forageBox.loaded = true;
    }
    const forage = forageBox.forage!;
    const pool = forage.biomes[biome];
    if (pool === undefined || pool.biomass < FORAGE_MIN_BIOMASS) {
      const out: WorkOutcomeComponent = { action: task.action, tick, code: "depleted", targetTile: task.targetTile };
      return { work: finishWork(world, eid, work, out), outcome: out };
    }
    if (!canCarry(profile, FORAGE_GOOD)) {
      const out: WorkOutcomeComponent = { action: task.action, tick, code: "hands_full", targetTile: task.targetTile };
      return { work: finishWork(world, eid, work, out), outcome: out };
    }
    consumeForage(forage, biome, Math.min(FORAGE_CONSUME_BIOMASS, pool.biomass));
    forageBox.dirty = true;
    world.setComponent(eid, VisitorProfile, addInventoryGood(profile, FORAGE_GOOD, 1));
    const out: WorkOutcomeComponent = {
      action: task.action,
      tick,
      code: "ok",
      targetTile: task.targetTile,
      goodId: FORAGE_GOOD,
      qty: 1,
    };
    return { work: finishWork(world, eid, work, out), outcome: out, goodId: FORAGE_GOOD, qty: 1 };
  }
  // fish
  if (!tileInBounds(map, task.targetTile) || map.tiles[task.targetTile] !== TILE_WATER) {
    const out: WorkOutcomeComponent = { action: task.action, tick, code: "not_here", targetTile: task.targetTile };
    return { work: finishWork(world, eid, work, out), outcome: out };
  }
  const center = tileCenter(task.targetTile, map.width);
  if (Math.hypot(transform.x - center.x, transform.y - center.y) > FISH_REACH) {
    const out: WorkOutcomeComponent = { action: task.action, tick, code: "out_of_range", targetTile: task.targetTile };
    return { work: finishWork(world, eid, work, out), outcome: out };
  }
  if (!canCarry(profile, FISH_GOOD)) {
    const out: WorkOutcomeComponent = { action: task.action, tick, code: "hands_full", targetTile: task.targetTile };
    return { work: finishWork(world, eid, work, out), outcome: out };
  }
  world.setComponent(eid, VisitorProfile, addInventoryGood(profile, FISH_GOOD, 1));
  const out: WorkOutcomeComponent = {
    action: task.action,
    tick,
    code: "ok",
    targetTile: task.targetTile,
    goodId: FISH_GOOD,
    qty: 1,
  };
  return { work: finishWork(world, eid, work, out), outcome: out, goodId: FISH_GOOD, qty: 1 };
}

function eventPayload(
  world: World,
  eid: EntityId,
  phase: "started" | "completed" | "failed" | "cancelled" | "rejected",
  action: string,
  tick: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    phase,
    action,
    tick,
    actorEntityId: eid,
    ...(actorLabel(world, eid) !== undefined ? { actorName: actorLabel(world, eid) } : {}),
    ...extra,
  };
}

/** `work { action: "forage" | "fish" | "cancel" }`: start or cancel a timed visitor task. */
export function townWorkCommand(sim: { map: TownMap }): CommandHandler {
  return (ctx: GameContext, session: SessionInfo, payload: unknown): void => {
    const { world } = ctx;
    const eid = session.entityId;
    if (eid === null || !world.hasEntity(eid)) {
      emitWorkEvent(ctx, { phase: "rejected", action: "work", tick: ctx.tick, code: "not_visitor" }, session.sessionId);
      return;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload) ||
        typeof (payload as { action?: unknown }).action !== "string") {
      emitWorkEvent(ctx, { phase: "rejected", action: "work", tick: ctx.tick, code: "invalid_action" }, session.sessionId);
      return;
    }
    const actionRaw = (payload as { action: string }).action.trim().toLowerCase();
    if (actionRaw === "cancel") {
      const result = cancelTownWork(world, ctx.tick, eid);
      if (!result.ok) {
        emitWorkEvent(ctx, { phase: "rejected", action: "cancel", tick: ctx.tick, code: "not_working" }, session.sessionId);
        return;
      }
      emitWorkEvent(ctx, eventPayload(world, eid, "cancelled", result.outcome!.action, ctx.tick, {
        code: "cancelled",
        targetTile: result.outcome!.targetTile,
      }));
      return;
    }
    const result = beginVisitorWork(world, sim, ctx.tick, eid, actionRaw);
    if (!result.ok) {
      emitWorkEvent(ctx, eventPayload(world, eid, "rejected", actionRaw, ctx.tick, {
        code: result.code,
      }), session.sessionId);
      return;
    }
    emitWorkEvent(ctx, eventPayload(world, eid, "started", actionRaw, ctx.tick, {
      startedTick: result.task!.startedTick,
      endsTick: result.task!.endsTick,
      targetTile: result.task!.targetTile,
      ...(result.task!.biome !== undefined ? { biome: result.task!.biome } : {}),
    }));
  };
}

/** System: advance/interrupt/complete timed work once per tick. */
export function createWorkSystem(sim: { map: TownMap }): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const eids = world.query(TownWork);
    if (eids.length === 0) return;
    interface Due {
      eid: EntityId;
      task: WorkTaskComponent;
    }
    const due: Due[] = [];
    const worldEid = getWorldEntity(world);
    const forageBox: { forage: TownForageComponent | null; dirty: boolean; loaded: boolean } = {
      forage: null,
      dirty: false,
      loaded: false,
    };
    for (const eid of eids) {
      const work = world.getComponent(eid, TownWork);
      if (work?.working == null) continue;
      const task = work.working;
      const transform = world.getTransform(eid);
      const intent = world.getComponent(eid, VisitorIntent);
      const pushing = intent !== undefined && (Math.abs(intent.dx) > 1e-6 || Math.abs(intent.dy) > 1e-6);
      const moved =
        transform === undefined ||
        world.hasComponent(eid, VisitorIndoor) ||
        pushing ||
        Math.hypot(transform.x - task.originX, transform.y - task.originY) > WORK_MAX_MOVE_DISTANCE;
      if (moved) {
        const out: WorkOutcomeComponent = {
          action: task.action,
          tick: ctx.tick,
          code: "moved",
          targetTile: task.targetTile,
        };
        const next = finishWork(world, eid, work, out);
        void next;
        emitWorkEvent(ctx, eventPayload(world, eid, "failed", task.action, ctx.tick, {
          code: out.code,
          targetTile: out.targetTile,
        }));
        continue;
      }
      if (ctx.tick >= task.endsTick) due.push({ eid, task });
    }
    if (due.length === 0) {
      if (forageBox.dirty && forageBox.forage !== null) {
        world.setComponent(worldEid, TownForage, forageBox.forage);
      }
      return;
    }
    due.sort((a, b) => a.task.endsTick - b.task.endsTick || a.eid - b.eid);
    for (const entry of due) {
      const current = world.getComponent(entry.eid, TownWork);
      if (current === undefined || current.working === null) continue;
      if (current.working.startedTick !== entry.task.startedTick ||
          current.working.action !== entry.task.action) continue;
      const result = resolveTask(world, sim, ctx.tick, entry.eid, current, current.working, forageBox);
      const outcome = result.outcome;
      if (outcome.code === "ok") {
        emitWorkEvent(ctx, eventPayload(world, entry.eid, "completed", entry.task.action, ctx.tick, {
          code: "ok",
          targetTile: outcome.targetTile,
          goodId: outcome.goodId,
          qty: outcome.qty,
        }));
      } else {
        emitWorkEvent(ctx, eventPayload(world, entry.eid, "failed", entry.task.action, ctx.tick, {
          code: outcome.code,
          ...(outcome.targetTile !== undefined ? { targetTile: outcome.targetTile } : {}),
        }));
      }
    }
    if (forageBox.dirty && forageBox.forage !== null) {
      world.setComponent(worldEid, TownForage, forageBox.forage);
    }
  };
}

/**
 * Offline advance cannot replay the skipped ticks closed-form for work targets.
 * Cancel every in-flight task with `offline` (no partial yield, no reservation)
 * so a restore never awards stale work; time invested before shutdown is kept
 * as the recorded outcome and started resources are untouched.
 */
export function advanceTownWorkOffline(world: World, toTick: number): void {
  for (const eid of world.query(TownWork)) {
    const work = world.getComponent(eid, TownWork);
    if (work === undefined || work.working === null) continue;
    const outcome: WorkOutcomeComponent = {
      action: work.working.action,
      tick: toTick,
      code: "offline",
      targetTile: work.working.targetTile,
    };
    world.setComponent(eid, TownWork, {
      ...work,
      working: null,
      lastAction: outcome,
      failed: work.failed + 1,
    });
  }
}
