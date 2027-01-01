/**
 * Closed-form offline evolution for the survival island game.
 *
 * Called by the host after restoring a snapshot and advancing the world tick.
 * Mutates persisted world state in closed form without replaying every tick
 * and without emitting client events. Deterministic and stateless.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { OfflineAdvanceContext } from "../../src/game/definition.js";
import {
  Campfire,
  Chest,
  Corpse,
  Crop,
  Dead,
  Health,
  HuntCycle,
  Inventory,
  Needs,
  PlayerInfo,
  ResourceNode,
  Season,
  Tide,
  Weather,
  WorldClock,
  type HuntCycleComponent,
} from "./components.js";
import {
  CROP_MATURE_GROWTH,
  DAY_LENGTH_TICKS,
  isResourceKind,
  NIGHT_START_TIME_OF_DAY,
  PLAYER_MAX_HEALTH,
  PLAYER_MAX_HUNGER,
  PLAYER_MAX_THIRST,
  PLAYER_START_HUNGER,
  PLAYER_START_THIRST,
  RESOURCE_DEFS,
  SEASON_DAYS,
  SEASON_GROWTH_MULTIPLIER,
  SEASON_ORDER,
  seasonForDay,
  tideAtTick,
  weatherForTick,
} from "./content.js";
import {
  applyDailyBoarsWithEcology,
  applyDailyEcologyForDay,
  applyDailyRabbitsWithEcology,
  ensureEcology,
} from "./ecology.js";
import { applyDailyWildlifeDynamics } from "./wildlife-dynamics.js";
import { spoilSlotsAt } from "./inventory.js";
import { applyOfflineNightSurvival } from "./progression.js";
import {
  getPlayerSpawnPoint,
  getWorldEntity,
  isFiniteNumber,
  roundTo3,
  spawnNightWolves,
} from "./helpers.js";
import { DEFAULT_SPACE, playerSpawnPosition, SPACE_IDS, SURVIVAL_MAP } from "./map.js";

// ---------------------------------------------------------------------------
// Crop growth integration (pure)
// ---------------------------------------------------------------------------

const SEASON_WINDOW_TICKS = SEASON_DAYS * DAY_LENGTH_TICKS;
const SEASON_CYCLE_TICKS = SEASON_WINDOW_TICKS * SEASON_ORDER.length;
const SEASON_CYCLE_GROWTH = SEASON_ORDER.reduce(
  (sum, season) => sum + SEASON_WINDOW_TICKS * SEASON_GROWTH_MULTIPLIER[season],
  0,
);

/** Sum of season growth multipliers for ticks [0, tickCount). */
function growthPrefix(tickCount: number): number {
  if (!(tickCount > 0)) return 0;
  const cycles = Math.floor(tickCount / SEASON_CYCLE_TICKS);
  let remaining = tickCount - cycles * SEASON_CYCLE_TICKS;
  let total = cycles * SEASON_CYCLE_GROWTH;
  for (const season of SEASON_ORDER) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, SEASON_WINDOW_TICKS);
    total += take * SEASON_GROWTH_MULTIPLIER[season];
    remaining -= take;
  }
  return total;
}

/**
 * Total crop growth gained during offline ticks (fromTick, toTick]: online
 * cropsSystem runs for each tick t = fromTick+1 .. toTick inclusive and adds
 * SEASON_GROWTH_MULTIPLIER[seasonForTick(t)] * (dtMs / 50). Uses the closed-form
 * season cycle sum; O(seasons) regardless of the span length.
 */
export function integrateCropGrowth(
  fromTick: number,
  toTick: number,
  tickRate: number = 20,
): number {
  if (!Number.isFinite(fromTick) || !Number.isFinite(toTick)) return 0;
  const start = Math.max(0, Math.floor(fromTick) + 1);
  const end = Math.floor(toTick);
  if (end < start) return 0;
  const total = growthPrefix(end + 1) - growthPrefix(start);
  const rate = Number.isFinite(tickRate) && tickRate > 0 ? tickRate : 20;
  return total * (20 / rate);
}

/** Alias for integrateCropGrowth (growth units over (fromTick, toTick]). */
export const cropGrowthGain = integrateCropGrowth;

// ---------------------------------------------------------------------------
// Offline helpers
// ---------------------------------------------------------------------------

function respawnOfflineDeadPlayers(world: World, toTick: number): void {
  const playerIds = world.query(PlayerInfo);
  const indexById = new Map<EntityId, number>();
  for (let i = 0; i < playerIds.length; i += 1) {
    indexById.set(playerIds[i] as EntityId, i);
  }
  for (const eid of playerIds) {
    const dead = world.getComponent(eid, Dead);
    if (!dead) continue;
    if (!isFiniteNumber(dead.respawnAtTick) || dead.respawnAtTick > toTick) continue;
    const index = indexById.get(eid) ?? 0;
    const spawnPoint = getPlayerSpawnPoint(world, eid);
    const defaultPos = playerSpawnPosition(SURVIVAL_MAP, index);
    const target = spawnPoint ?? { ...defaultPos, space: DEFAULT_SPACE };
    const existingTransform = world.getTransform(eid);
    if (existingTransform && existingTransform.space === target.space) {
      world.updateTransform(eid, { x: target.x, y: target.y });
    } else {
      world.setTransform(eid, { x: target.x, y: target.y, space: target.space });
    }
    const health = world.getComponent(eid, Health) ?? {
      current: PLAYER_MAX_HEALTH,
      max: PLAYER_MAX_HEALTH,
    };
    world.setComponent(eid, Health, { current: health.max, max: health.max });
    const needs = world.getComponent(eid, Needs) ?? {
      hunger: PLAYER_START_HUNGER,
      maxHunger: PLAYER_MAX_HUNGER,
      thirst: PLAYER_START_THIRST,
      maxThirst: PLAYER_MAX_THIRST,
    };
    world.setComponent(eid, Needs, {
      hunger: Math.min(PLAYER_START_HUNGER, needs.maxHunger),
      maxHunger: needs.maxHunger,
      thirst: Math.min(PLAYER_START_THIRST, needs.maxThirst),
      maxThirst: needs.maxThirst,
    });
    world.removeComponent(eid, Dead);
  }
}

// ---------------------------------------------------------------------------
// Main offline evolution
// ---------------------------------------------------------------------------

export interface SurvivalOfflineOptions {
  /**
   * Skip timer resource respawns and the daily legacy ecology/wildlife/wolf
   * cycle (used by the island-life scenario, whose ecology and animals stay
   * frozen offline while crops, campfires, spoil and players still advance).
   */
  readonly skipWildlife?: boolean;
  readonly skipResourceTimerRespawn?: boolean;
}

/** Advance all survival world state in closed form from ctx.fromTick to ctx.toTick. */
export function advanceSurvivalOffline(
  world: World,
  ctx: OfflineAdvanceContext,
  options: SurvivalOfflineOptions = {},
): void {
  const fromTick = Number.isFinite(ctx.fromTick) ? Math.floor(ctx.fromTick) : 0;
  const toTick = Number.isFinite(ctx.toTick) ? Math.floor(ctx.toTick) : fromTick;
  if (toTick <= fromTick) return;
  if (world.tick !== toTick) world.setTick(toTick);
  const elapsedTicks = Number.isFinite(ctx.elapsedTicks)
    ? Math.max(0, Math.floor(ctx.elapsedTicks))
    : Math.max(0, toTick - fromTick);

  const worldEid = getWorldEntity(world);
  const day = Math.floor(toTick / DAY_LENGTH_TICKS) + 1;
  const timeOfDay = (toTick % DAY_LENGTH_TICKS) / DAY_LENGTH_TICKS;
  const phase: "day" | "night" = timeOfDay < NIGHT_START_TIME_OF_DAY ? "day" : "night";

  // 1. Clock, season, weather and tide at the final tick.
  if (worldEid !== undefined) {
    world.setComponent(worldEid, WorldClock, { day, timeOfDay, phase });
    world.setComponent(worldEid, Season, { name: seasonForDay(day) });
    world.setComponent(worldEid, Weather, { kind: weatherForTick(toTick) });
    world.setComponent(worldEid, Tide, tideAtTick(toTick));
  }

  // 2. Resources, crops, campfires, corpses, dead players.
  if (!options.skipResourceTimerRespawn) {
    for (const eid of world.query(ResourceNode)) {
      const node = world.getComponent(eid, ResourceNode);
      if (!node) continue;
      if (node.remaining <= 0 && node.respawnAtTick > 0 && node.respawnAtTick <= toTick) {
        const kind = world.getKind(eid);
        if (!isResourceKind(kind)) continue;
        const def = RESOURCE_DEFS[kind];
        world.setComponent(eid, ResourceNode, { remaining: def.max, respawnAtTick: 0 });
      }
    }
  }

  const cropGain = integrateCropGrowth(fromTick, toTick, ctx.tickRate);
  for (const eid of world.findByKind("crop")) {
    const crop = world.getComponent(eid, Crop);
    if (!crop || crop.ready) continue;
    const base = isFiniteNumber(crop.growth) ? Math.max(0, crop.growth) : 0;
    const growth = Math.min(CROP_MATURE_GROWTH, roundTo3(base + cropGain));
    const ready = growth >= CROP_MATURE_GROWTH;
    if (growth !== crop.growth || ready !== crop.ready) {
      world.setComponent(eid, Crop, { growth, ready });
    }
  }

  for (const eid of world.findByKind("campfire")) {
    const fire = world.getComponent(eid, Campfire);
    if (!fire) continue;
    const baseFuel = isFiniteNumber(fire.fuelTicks) ? Math.max(0, fire.fuelTicks) : 0;
    const fuelTicks = baseFuel > 0 ? Math.max(0, baseFuel - elapsedTicks) : 0;
    // Match fireSystem: unlit fires stay unlit while fuel remains; reaching 0
    // always extinguishes, and an already-empty lit fire is repaired.
    const lit = fuelTicks > 0 ? fire.lit === true : false;
    if (fire.fuelTicks !== fuelTicks || fire.lit !== lit) {
      world.setComponent(eid, Campfire, {
        fuelTicks,
        maxFuelTicks: fire.maxFuelTicks,
        lit,
      });
    }
  }

  for (const eid of world.findByKind("corpse")) {
    const corpse = world.getComponent(eid, Corpse);
    if (!corpse) continue;
    if (corpse.expiresAtTick <= toTick) {
      world.destroyEntity(eid);
      continue;
    }
    if (Array.isArray(corpse.items)) {
      const result = spoilSlotsAt(corpse.items, toTick);
      if (result) {
        world.setComponent(eid, Corpse, { ...corpse, items: result.slots });
      }
    }
  }

  // Spoil perishables in player inventories at toTick (no notices/events).
  // In island-life mode (skipWildlife) NPC inventories stay frozen offline;
  // only owned player inventories (PlayerInfo) continue spoiling.
  for (const eid of world.query(Inventory)) {
    if (options.skipWildlife && !world.hasComponent(eid, PlayerInfo)) continue;
    const inventory = world.getComponent(eid, Inventory);
    if (!inventory || !Array.isArray(inventory.slots)) continue;
    const result = spoilSlotsAt(inventory.slots, toTick);
    if (result) {
      world.setComponent(eid, Inventory, { slots: result.slots });
    }
  }

  // Spoil perishables stored in chests too (silent, no events).
  for (const eid of world.findByKind("chest")) {
    const chest = world.getComponent(eid, Chest);
    if (!chest || !Array.isArray(chest.slots)) continue;
    const result = spoilSlotsAt(chest.slots, toTick);
    if (result) {
      world.setComponent(eid, Chest, { ...chest, slots: result.slots });
    }
  }

  // Progression stays intact offline; crossed day boundaries count as survived
  // nights for players alive when the offline span began (Dead players are
  // still marked Dead here, before respawn handling). Silent: no events.
  const fromDay = Math.floor(fromTick / DAY_LENGTH_TICKS) + 1;
  const crossedNights = Math.max(0, day - fromDay);
  applyOfflineNightSurvival(world, crossedNights, toTick);

  // Living players' Needs/Health are intentionally paused offline.
  respawnOfflineDeadPlayers(world, toTick);

  if (worldEid === undefined) return;
  // Island-life freezes ecology, wildlife and NPC state offline. Base clock,
  // season, weather, tide, crops, campfires, spoil and player progression above
  // still advance.
  if (options.skipWildlife) return;
  // Old snapshots without Ecology get fresh defaults before any daily step.
  ensureEcology(world, worldEid);

  // 3. Day-based ecology + wildlife replenishment, then 4. final wolves state.
  const currentHunt = world.getComponent(worldEid, HuntCycle);
  const hunt: HuntCycleComponent = {
    lastNightDay:
      currentHunt !== undefined && isFiniteNumber(currentHunt.lastNightDay)
        ? currentHunt.lastNightDay
        : 0,
    lastDay:
      currentHunt !== undefined && isFiniteNumber(currentHunt.lastDay)
        ? currentHunt.lastDay
        : fromDay,
    lastBoarDay:
      currentHunt !== undefined && isFiniteNumber(currentHunt.lastBoarDay)
        ? currentHunt.lastBoarDay
        : fromDay,
  };
  let huntChanged =
    currentHunt === undefined ||
    currentHunt.lastNightDay !== hunt.lastNightDay ||
    currentHunt.lastDay !== hunt.lastDay ||
    currentHunt.lastBoarDay !== hunt.lastBoarDay;

  const firstTick = fromTick + 1;
  const firstDay = Math.floor(firstTick / DAY_LENGTH_TICKS) + 1;
  const finalDay = day;
  for (let d = firstDay; d <= finalDay; d += 1) {
    let dailyRolled = false;
    if (hunt.lastDay !== d) {
      dailyRolled = true;
      hunt.lastDay = d;
      huntChanged = true;
      // Mirror clockSystem order exactly: vegetation/grazing/starvation, then
      // per-space rabbit floor/births (no events offline).
      applyDailyEcologyForDay(world, worldEid, d);
      for (const space of SPACE_IDS) {
        applyDailyRabbitsWithEcology(world, worldEid, d, space);
      }
    }
    if (hunt.lastBoarDay !== d) {
      dailyRolled = true;
      hunt.lastBoarDay = d;
      huntChanged = true;
      for (const space of SPACE_IDS) {
        applyDailyBoarsWithEcology(world, worldEid, d, space);
      }
    }
    if (dailyRolled) {
      // Migration + disease phase for day d (events discarded offline).
      applyDailyWildlifeDynamics(world, worldEid, d);
    }
    // No early stop: vegetation/regrowth and starvation can still change state
    // even while every space is at both population caps.
  }

  if (phase === "night") {
    if (hunt.lastNightDay !== finalDay) {
      // Any older wolves belong to an earlier night that ended during the
      // offline span: the final night starts with fresh deterministic pairs
      // in each space that has a living player.
      for (const wolfEid of world.findByKind("wolf")) world.destroyEntity(wolfEid);
      for (const space of SPACE_IDS) {
        spawnNightWolves(world, finalDay, space);
      }
      hunt.lastNightDay = finalDay;
      huntChanged = true;
    }
  } else {
    for (const wolfEid of world.findByKind("wolf")) world.destroyEntity(wolfEid);
  }

  if (huntChanged) {
    world.setComponent(worldEid, HuntCycle, hunt);
  }
}
