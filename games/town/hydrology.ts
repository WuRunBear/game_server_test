/**
 * Local hydrology exposure shared by residents, visitors and animals.
 *
 * Standing-water depth lives in TownEcology.depth per 2x2-tile root cell and
 * is updated by the local ecology wake slots from baseline water proximity,
 * weather and hazard surges. Bridges, buildings and door tiles are dry.
 *
 * Shallow water (depth > 2) wets an actor; deeper wading slows movement
 * (>5); deep water (>20) drains breath. At air 0 the actor drowns: visitors
 * persist as read-only dead entities, residents go through the shared death
 * hooks (estate/family/job succession), and animals are removed with stats.
 * Offline closed-form advance does not simulate exposure (no deaths added).
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  AnimalInfo,
  ResidentInfo,
  ResidentState,
  TownEcology,
  TownExposure,
  TownRuntime,
  TownStats,
  VisitorIndoor,
  VisitorInfo,
  type TownEcologyComponent,
  type TownExposureComponent,
} from "./components.js";
import { roundTownQuantity, townRate, townTicks } from "./content.js";
import { ecologyCellForTile } from "./ecology.js";
import {
  emitTownEvent,
  ensureRuntime,
  getWorldEntity,
  updateTownStats,
} from "./helpers.js";
import { handleResidentDeath } from "./human-system.js";
import { TILE_BRIDGE, TILE_BUILDING, TILE_DOOR, TILE_WATER, type TownMap } from "./map.js";
import type { TownSim } from "./helpers.js";

export const EXPOSURE_SHALLOW_DEPTH = 2;
export const EXPOSURE_WADE_DEPTH = 5;
export const EXPOSURE_DEEP_DEPTH = 20;
export const EXPOSURE_SEVERE_DEPTH = 30;

function tileAt(map: TownMap, x: number, y: number): number {
  const tx = Math.max(0, Math.min(map.width - 1, Math.floor(x)));
  const ty = Math.max(0, Math.min(map.height - 1, Math.floor(y)));
  return ty * map.width + tx;
}

/** Depth sampled from a map tile's root cell; roofs, doors and bridges are dry. */
export function depthAtTile(
  map: TownMap,
  eco: Pick<TownEcologyComponent, "depth">,
  tile: number,
): number {
  if (tile < 0 || tile >= map.tiles.length) return 0;
  const code = map.tiles[tile];
  if (code === TILE_BRIDGE || code === TILE_BUILDING || code === TILE_DOOR) return 0;
  const cellDepth = eco.depth[ecologyCellForTile(map, tile)] ?? 0;
  if (code === TILE_WATER) {
    // Open-water tiles are deep; land tiles in the same mixed bank cell use
    // the stored shallow depth from the grid.
    return Math.max(30, Number.isFinite(cellDepth) ? cellDepth : 30);
  }
  return Number.isFinite(cellDepth) && cellDepth > 0 ? cellDepth : 0;
}

export function depthAtPosition(
  map: TownMap,
  eco: Pick<TownEcologyComponent, "depth">,
  x: number,
  y: number,
): number {
  return depthAtTile(map, eco, tileAt(map, x, y));
}

/** Movement speed multiplier from standing-water depth (1 dry .. 0.45 deep). */
export function speedFactorForDepth(depth: number): number {
  if (!Number.isFinite(depth) || depth <= EXPOSURE_WADE_DEPTH) return 1;
  if (depth <= 10) return 0.75;
  if (depth <= EXPOSURE_DEEP_DEPTH) return 0.6;
  return 0.45;
}

export function movementSpeedFactor(
  world: World,
  map: TownMap,
  eco: Pick<TownEcologyComponent, "depth"> | undefined,
  eid: EntityId,
): number {
  if (eco === undefined) return 1;
  const transform = world.getTransform(eid);
  if (transform === undefined) return 1;
  return speedFactorForDepth(depthAtPosition(map, eco, transform.x, transform.y));
}

export function ensureTownExposure(world: World, eid: EntityId): TownExposureComponent {
  let exposure = world.getComponent(eid, TownExposure);
  if (exposure === undefined) {
    exposure = { wet: 0, air: 100, alive: true, depth: 0 };
    world.setComponent(eid, TownExposure, exposure);
  }
  return exposure;
}

/** True when the actor has no exposure record or has not drowned. */
export function isTownActorAlive(world: World, eid: EntityId): boolean {
  const exposure = world.getComponent(eid, TownExposure);
  return exposure === undefined || exposure.alive !== false;
}

/**
 * Update wetness/breath for one actor at its current position. Returns the
 * updated component (or null when the actor entity no longer exists). A
 * drowning sets alive=false, cause="drowning" and invokes the supplied
 * onDrown callback exactly once.
 */
export function updateActorExposure(
  world: World,
  map: TownMap,
  eco: Pick<TownEcologyComponent, "depth">,
  eid: EntityId,
  indoor: boolean,
): { exposure: TownExposureComponent; drownedNow: boolean; changed: boolean } {
  const current = ensureTownExposure(world, eid);
  if (current.alive === false) return { exposure: current, drownedNow: false, changed: false };
  const transform = world.getTransform(eid);
  if (transform === undefined) return { exposure: current, drownedNow: false, changed: false };
  const depth = indoor ? 0 : depthAtPosition(map, eco, transform.x, transform.y);
  let wet = current.wet;
  let air = current.air;
  if (depth > EXPOSURE_SHALLOW_DEPTH) {
    wet = Math.min(100, wet + townRate(depth > EXPOSURE_DEEP_DEPTH ? 7 : 3));
  } else {
    wet = Math.max(0, wet - townRate(1.5));
  }
  if (depth > EXPOSURE_DEEP_DEPTH) {
    air = Math.max(0, air - townRate(4 * (depth > EXPOSURE_SEVERE_DEPTH ? 1.5 : 1)));
  } else {
    air = Math.min(100, air + townRate(8));
  }
  wet = roundTownQuantity(wet);
  air = roundTownQuantity(air);
  const drownedNow = air <= 0;
  const next: TownExposureComponent = {
    wet,
    air,
    alive: !drownedNow,
    depth: roundTownQuantity(depth),
    ...(drownedNow ? { cause: "drowning" as const } : {}),
  };
  const changed =
    next.wet !== current.wet ||
    next.air !== current.air ||
    next.alive !== current.alive ||
    next.depth !== current.depth ||
    next.cause !== current.cause;
  if (changed) world.setComponent(eid, TownExposure, next);
  return { exposure: next, drownedNow, changed };
}

/** System: sample exposure/drowning for every living actor, after movement. */
export function createExposureSystem(sim: TownSim): System {
  const map = sim.map;
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const eco = world.getComponent(worldEid, TownEcology);
    if (eco === undefined) return;
    const runtime = world.getComponent(worldEid, TownRuntime) ?? ensureRuntime(world);

    // Residents (indoor residents stay dry).
    for (const eid of world.query(ResidentInfo)) {
      const info = world.getComponent(eid, ResidentInfo);
      const state = world.getComponent(eid, ResidentState);
      if (info === undefined) continue;
      const result = updateActorExposure(world, map, eco, eid, state?.indoor === true);
      if (!result.drownedNow) continue;
      const name = info.name;
      handleResidentDeath(ctx, world, sim, info.id, "drowning");
      emitTownEvent(
        ctx,
        runtime,
        "exposure",
        townTicks(10),
        `${name} drowned in the floodwater.`,
        { action: "drowned", residentId: info.id, residentName: name },
      );
    }

    // Visitors (indoor visitors stay dry; dead visitors remain as read-only entities).
    for (const eid of world.query(VisitorInfo)) {
      const info = world.getComponent(eid, VisitorInfo);
      if (info === undefined) continue;
      const result = updateActorExposure(
        world,
        map,
        eco,
        eid,
        world.hasComponent(eid, VisitorIndoor),
      );
      if (!result.drownedNow) continue;
      emitTownEvent(
        ctx,
        runtime,
        "exposure",
        townTicks(10),
        `A visitor (${info.name}) drowned in the floodwater.`,
        { action: "drowned", visitorEntityId: eid, visitorName: info.name },
      );
    }

    // Animals (no indoor state).
    let wildlifeDelta = 0;
    let domesticDelta = 0;
    let deaths = 0;
    for (const eid of world.query(AnimalInfo)) {
      const info = world.getComponent(eid, AnimalInfo);
      if (info === undefined) continue;
      const result = updateActorExposure(world, map, eco, eid, false);
      if (!result.drownedNow) continue;
      world.destroyEntity(eid);
      deaths += 1;
      if (info.wild) wildlifeDelta -= 1;
      else domesticDelta -= 1;
      emitTownEvent(
        ctx,
        runtime,
        "exposure",
        townTicks(10),
        `A ${info.species} drowned in the floodwater.`,
        { action: "drowned", species: info.species, animalEntityId: eid },
      );
    }
    if (deaths > 0) {
      const stats = world.getComponent(worldEid, TownStats);
      if (stats !== undefined) {
        updateTownStats(world, {
          wildlife: Math.max(0, stats.wildlife + wildlifeDelta),
          domestic: Math.max(0, stats.domestic + domesticDelta),
          naturalDeaths: stats.naturalDeaths + deaths,
        });
      }
    }
  };
}
