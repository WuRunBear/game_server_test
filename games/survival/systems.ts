/**
 * Fixed-tick survival systems, executed in this exact order:
 * clock -> fire -> crops -> spoil -> needs -> movement -> portal -> resources -> enemies.
 */
import type { EntityId } from "../../src/core/types.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  Campfire,
  Chest,
  Corpse,
  Crop,
  Dead,
  EnemyBrain,
  Health,
  HuntCycle,
  Inventory,
  Needs,
  PlayerInfo,
  Portal,
  ResourceNode,
  Season,
  Status,
  Tide,
  Weather,
  WorldClock,
  type EnemyBrainComponent,
  type HealthComponent,
  type NeedsComponent,
  type SeasonName,
  type WeatherKind,
} from "./components.js";
import {
  BOAR_THREAT_KINDS,
  CAMPFIRE_RANGE,
  COLD_HUNGER_MULTIPLIER,
  CROP_MATURE_GROWTH,
  DAY_LENGTH_TICKS,
  getEnemyDef,
  HUNGER_DECAY_PER_SEC,
  isResourceKind,
  MOVE_SPEED,
  NIGHT_START_TIME_OF_DAY,
  PLAYER_MAX_HEALTH,
  PLAYER_MAX_HUNGER,
  PLAYER_MAX_THIRST,
  PLAYER_START_HUNGER,
  PLAYER_START_THIRST,
  PORTAL_COOLDOWN_TICKS,
  PORTAL_RADIUS,
  RABBIT_FLEE_RADIUS,
  RABBIT_FLEE_THREAT_KINDS,
  RABBIT_SPEED,
  RABBIT_WANDER_INTERVAL_TICKS,
  RABBIT_WANDER_RADIUS,
  RABBIT_WANDER_SPEED,
  RAIN_THIRST_MULTIPLIER,
  REGEN_PER_SEC,
  REGEN_THRESHOLD,
  RESOURCE_DEFS,
  SEASON_GROWTH_MULTIPLIER,
  seasonForDay,
  STARVATION_DAMAGE_PER_SEC,
  STORM_THIRST_MULTIPLIER,
  THIRST_DECAY_PER_SEC,
  tideAtTick,
  weatherForTick,
  WOLF_HUNT_RADIUS,
} from "./content.js";
import { spoilSlotsAt } from "./inventory.js";
import { recordGameplayAction, recordNightSurvival } from "./progression.js";
import {
  applyDailyBoarsWithEcology,
  applyDailyEcologyForDay,
  applyDailyRabbitsWithEcology,
  ensureEcology,
} from "./ecology.js";
import { applyDailyWildlifeDynamics } from "./wildlife-dynamics.js";
import {
  applyPlayerDeath,
  buildActivePlayerIndex,
  buildTargetCandidateIndex,
  collectWallsBySpace,
  deterministicWanderDirection,
  emitNotice,
  getCooldowns,
  getIntent,
  getPlayerSpawnPoint,
  getWorldEntity,
  hasActivePlayerNear,
  isFiniteNumber,
  moveWithEntityCollision,
  nearestLivingTargetFromIndex,
  roundTo3,
  sanitizeEnemyBrain,
  setCooldowns,
  spawnNightWolves,
  type ActivePlayerIndex,
  type AiTarget,
  type WallCollider,
} from "./helpers.js";
import {
  isSurvivalPositionActive,
  SURVIVAL_LOD_ENABLED,
  updateSurvivalActivity,
} from "./lod.js";
import { ISLAND_LIFE_ENABLED } from "./scenario-config.js";
import {
  ACTIVE_RADIUS,
  buildMapPayload,
  clamp,
  DEFAULT_SPACE,
  getSpaceMap,
  PLAYER_RADIUS,
  playerSpawnPosition,
  resolveSpaceMap,
  SPACE_IDS,
  SPACE_NAMES,
  SURVIVAL_MAP,
} from "./map.js";

// ---------------------------------------------------------------------------
// 1. clock
// ---------------------------------------------------------------------------

export const clockSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) return;
  // Legacy snapshots may lack Ecology; initialize defaults before any transition.
  ensureEcology(world, worldEid);

  const day = Math.floor(tick / DAY_LENGTH_TICKS) + 1;
  const timeOfDay = (tick % DAY_LENGTH_TICKS) / DAY_LENGTH_TICKS;
  const phase: "day" | "night" = timeOfDay < NIGHT_START_TIME_OF_DAY ? "day" : "night";
  world.setComponent(worldEid, WorldClock, { day, timeOfDay, phase });

  const seasonName = seasonForDay(day);
  const previousSeason = world.getComponent(worldEid, Season);
  if (!previousSeason || previousSeason.name !== seasonName) {
    world.setComponent(worldEid, Season, { name: seasonName });
    if (previousSeason && previousSeason.name !== seasonName) {
      ctx.emitAll("season", { name: seasonName, day });
    }
  }

  const weatherKind = weatherForTick(tick);
  const previousWeather = world.getComponent(worldEid, Weather);
  if (!previousWeather || previousWeather.kind !== weatherKind) {
    world.setComponent(worldEid, Weather, { kind: weatherKind });
    if (previousWeather && previousWeather.kind !== weatherKind) {
      ctx.emitAll("weather", { kind: weatherKind, day, tick });
    }
  }

  const tide = tideAtTick(tick);
  const previousTide = world.getComponent(worldEid, Tide);
  if (
    !previousTide ||
    previousTide.level !== tide.level ||
    previousTide.value !== tide.value
  ) {
    world.setComponent(worldEid, Tide, { level: tide.level, value: tide.value });
    if (previousTide && previousTide.level !== tide.level) {
      ctx.emitAll("tide", { level: tide.level, value: tide.value });
    }
  }

  // Island-life replaces the legacy daily ecology/wildlife replenishment and
  // nightly wolf cycle with the LifeEcology / LifeCreature systems. Keep the
  // clock, season, weather and tide transitions above active for players.
  if (!ISLAND_LIFE_ENABLED) {
    let hunt = world.getComponent(worldEid, HuntCycle);
    let huntChanged = false;
    if (
      !hunt ||
      !isFiniteNumber(hunt.lastNightDay) ||
      !isFiniteNumber(hunt.lastDay) ||
      !isFiniteNumber(hunt.lastBoarDay)
    ) {
      hunt = {
        lastNightDay:
          hunt !== undefined && isFiniteNumber(hunt.lastNightDay) ? hunt.lastNightDay : 0,
        lastDay: hunt !== undefined && isFiniteNumber(hunt.lastDay) ? hunt.lastDay : day,
        lastBoarDay:
          hunt !== undefined && isFiniteNumber(hunt.lastBoarDay) ? hunt.lastBoarDay : day,
      };
      huntChanged = true;
    }

    let dailyRolled = false;
    if (hunt.lastDay !== day) {
      dailyRolled = true;
      hunt = { ...hunt, lastDay: day };
      huntChanged = true;
      // Daily closed-loop vegetation/grazing/starvation phase runs before the
      // day's births so scarcity on day D feeds into that day's fauna updates.
      for (const event of applyDailyEcologyForDay(world, worldEid, day)) {
        ctx.emitAll("starvation", event);
      }
      for (const space of SPACE_IDS) {
        const spawned = applyDailyRabbitsWithEcology(world, worldEid, day, space);
        if (spawned > 0) {
          ctx.emitAll("rabbits-returned", { day, spawned, space });
        }
      }
      // A day rollover means the previous night ended: every living player
      // survives it for progression (achievements/quest objectives).
      recordNightSurvival(ctx, day);
    }

    if (hunt.lastBoarDay !== day) {
      dailyRolled = true;
      hunt = { ...hunt, lastBoarDay: day };
      huntChanged = true;
      for (const space of SPACE_IDS) {
        const spawned = applyDailyBoarsWithEcology(world, worldEid, day, space);
        if (spawned > 0) {
          ctx.emitAll("boars-returned", { day, spawned, space });
        }
      }
    }

    if (dailyRolled) {
      const dynamics = applyDailyWildlifeDynamics(world, worldEid, day);
      for (const event of dynamics.migration) ctx.emitAll("migration", event);
      for (const event of dynamics.disease) ctx.emitAll("disease", event);
    }

    if (phase === "night") {
      if (hunt.lastNightDay !== day) {
        for (const space of SPACE_IDS) {
          spawnNightWolves(world, day, space);
        }
        hunt = { ...hunt, lastNightDay: day };
        huntChanged = true;
      }
    } else {
      const wolves = world.findByKind("wolf");
      if (wolves.length > 0) {
        for (const wolfEid of wolves) world.destroyEntity(wolfEid);
      }
    }

    if (huntChanged) {
      world.setComponent(worldEid, HuntCycle, hunt);
    }
  }
};

// ---------------------------------------------------------------------------
// 2. fire
// ---------------------------------------------------------------------------

export const fireSystem: System = (ctx: GameContext): void => {
  const { world } = ctx;
  for (const eid of world.findByKind("campfire")) {
    const fire = world.getComponent(eid, Campfire);
    if (!fire) continue;
    if (fire.fuelTicks > 0) {
      const fuelTicks = fire.fuelTicks - 1;
      const lit = fuelTicks > 0 ? fire.lit : false;
      world.setComponent(eid, Campfire, {
        fuelTicks,
        maxFuelTicks: fire.maxFuelTicks,
        lit,
      });
      if (fuelTicks === 0 && fire.lit) {
        ctx.emitAll("fire-out", { entityId: eid });
      }
    } else if (fire.lit) {
      world.setComponent(eid, Campfire, {
        fuelTicks: 0,
        maxFuelTicks: fire.maxFuelTicks,
        lit: false,
      });
      ctx.emitAll("fire-out", { entityId: eid });
    }
  }
};

// ---------------------------------------------------------------------------
// 3. crops
// ---------------------------------------------------------------------------

export const cropsSystem: System = (ctx: GameContext): void => {
  const { world } = ctx;
  const worldEid = getWorldEntity(world);
  const seasonName: SeasonName =
    (worldEid !== undefined ? world.getComponent(worldEid, Season)?.name : undefined) ??
    "spring";
  const multiplier =
    SEASON_GROWTH_MULTIPLIER[seasonName] ?? SEASON_GROWTH_MULTIPLIER.spring;
  const step = multiplier * (ctx.dtMs / 50);
  for (const eid of world.findByKind("crop")) {
    const crop = world.getComponent(eid, Crop);
    if (!crop || crop.ready) continue;
    const base = isFiniteNumber(crop.growth) ? Math.max(0, crop.growth) : 0;
    const growth = Math.min(CROP_MATURE_GROWTH, roundTo3(base + step));
    const ready = growth >= CROP_MATURE_GROWTH;
    world.setComponent(eid, Crop, { growth, ready });
    if (ready) {
      ctx.emitAll("crop-ripe", { entityId: eid });
    }
  }
};

// ---------------------------------------------------------------------------
// 4. spoil
// ---------------------------------------------------------------------------

export const spoilSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  for (const eid of world.query(Inventory)) {
    const inventory = world.getComponent(eid, Inventory);
    if (!inventory || !Array.isArray(inventory.slots)) continue;
    const result = spoilSlotsAt(inventory.slots, tick);
    if (!result) continue;
    world.setComponent(eid, Inventory, { slots: result.slots });
    const session = ctx.listSessions().find((entry) => entry.entityId === eid);
    if (session) {
      for (const spoiled of result.spoiled) {
        ctx.emitTo(session.sessionId, "notice", {
          level: "warn",
          message: `物品腐坏了：${spoiled.fromLabel} → ${spoiled.toLabel}`,
        });
      }
    }
  }
  for (const eid of world.findByKind("corpse")) {
    const corpse = world.getComponent(eid, Corpse);
    if (!corpse || !Array.isArray(corpse.items)) continue;
    const result = spoilSlotsAt(corpse.items, tick);
    if (!result) continue;
    world.setComponent(eid, Corpse, { ...corpse, items: result.slots });
  }
  for (const eid of world.findByKind("chest")) {
    const chest = world.getComponent(eid, Chest);
    if (!chest || !Array.isArray(chest.slots)) continue;
    const result = spoilSlotsAt(chest.slots, tick);
    if (!result) continue;
    world.setComponent(eid, Chest, { slots: result.slots });
  }
};

// ---------------------------------------------------------------------------
// 5. needs
// ---------------------------------------------------------------------------

export const needsSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const dtSec = ctx.dtMs / 1000;
  const worldEid = getWorldEntity(world);
  const clock = worldEid !== undefined ? world.getComponent(worldEid, WorldClock) : undefined;
  const weather = worldEid !== undefined ? world.getComponent(worldEid, Weather) : undefined;
  const seasonName: SeasonName =
    (worldEid !== undefined ? world.getComponent(worldEid, Season)?.name : undefined) ??
    "spring";
  const phase = clock?.phase ?? "day";
  const weatherKind: WeatherKind = weather?.kind ?? "clear";
  const coldRisk =
    phase === "night" ||
    weatherKind === "rain" ||
    weatherKind === "storm" ||
    seasonName === "winter";
  const playerIds = world.query(PlayerInfo);
  const indexById = new Map<EntityId, number>();
  for (let i = 0; i < playerIds.length; i += 1) {
    indexById.set(playerIds[i] as EntityId, i);
  }
  // Lit campfires do not change during needsSystem; snapshot them once so
  // each player's warmth check does not rescan every entity.
  const litCampfires: Array<{ x: number; y: number; space: string }> = [];
  for (const campfireEid of world.findByKind("campfire")) {
    const campfire = world.getComponent(campfireEid, Campfire);
    if (!campfire || campfire.lit !== true) continue;
    const campfireTransform = world.getTransform(campfireEid);
    if (!campfireTransform) continue;
    litCampfires.push({
      x: campfireTransform.x,
      y: campfireTransform.y,
      space: campfireTransform.space,
    });
  }
  const isNearLitCampfire = (space: string, x: number, y: number): boolean => {
    for (const campfire of litCampfires) {
      if (campfire.space !== space) continue;
      if (Math.hypot(campfire.x - x, campfire.y - y) <= CAMPFIRE_RANGE) return true;
    }
    return false;
  };

  for (const eid of playerIds) {
    const transform = world.getTransform(eid);
    const nearFire =
      transform !== undefined && isNearLitCampfire(transform.space, transform.x, transform.y);
    const cold = coldRisk && !nearFire;
    const previousStatus = world.getComponent(eid, Status);
    if (!previousStatus || previousStatus.cold !== cold || previousStatus.nearFire !== nearFire) {
      world.setComponent(eid, Status, { cold, nearFire });
    }

    const dead = world.getComponent(eid, Dead);
    if (dead) {
      if (tick >= dead.respawnAtTick) {
        const index = indexById.get(eid) ?? 0;
        const spawnPoint = getPlayerSpawnPoint(world, eid);
        const defaultPos = playerSpawnPosition(SURVIVAL_MAP, index);
        const target = spawnPoint ?? { ...defaultPos, space: DEFAULT_SPACE };
        const health = world.getComponent(eid, Health) ?? {
          current: PLAYER_MAX_HEALTH,
          max: PLAYER_MAX_HEALTH,
        };
        const existingTransform = world.getTransform(eid);
        if (existingTransform && existingTransform.space === target.space) {
          world.updateTransform(eid, { x: target.x, y: target.y });
        } else {
          world.setTransform(eid, { x: target.x, y: target.y, space: target.space });
        }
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
        const respawnTransform = world.getTransform(eid);
        const respawnNearFire =
          respawnTransform !== undefined &&
          isNearLitCampfire(respawnTransform.space, respawnTransform.x, respawnTransform.y);
        world.setComponent(eid, Status, {
          cold: coldRisk && !respawnNearFire,
          nearFire: respawnNearFire,
        });
        ctx.emitAll("player-respawned", { entityId: eid });
      }
      continue;
    }

    const health = world.getComponent(eid, Health);
    const needs = world.getComponent(eid, Needs);
    if (!health || !needs) continue;

    const hungerMultiplier = cold ? COLD_HUNGER_MULTIPLIER : 1;
    const thirstMultiplier =
      weatherKind === "storm"
        ? STORM_THIRST_MULTIPLIER
        : weatherKind === "rain"
          ? RAIN_THIRST_MULTIPLIER
          : 1;
    const hunger = clamp(
      needs.hunger - HUNGER_DECAY_PER_SEC * hungerMultiplier * dtSec,
      0,
      needs.maxHunger,
    );
    const thirst = clamp(
      needs.thirst - THIRST_DECAY_PER_SEC * thirstMultiplier * dtSec,
      0,
      needs.maxThirst,
    );
    let current = health.current;
    if (hunger <= 0) current -= STARVATION_DAMAGE_PER_SEC * dtSec;
    if (thirst <= 0) current -= STARVATION_DAMAGE_PER_SEC * dtSec;
    if (!cold && hunger > REGEN_THRESHOLD && thirst > REGEN_THRESHOLD && current > 0) {
      current = Math.min(health.max, current + REGEN_PER_SEC * dtSec);
    }
    current = clamp(current, 0, health.max);

    const nextNeeds: NeedsComponent = {
      hunger,
      maxHunger: needs.maxHunger,
      thirst,
      maxThirst: needs.maxThirst,
    };
    const nextHealth: HealthComponent = { current, max: health.max };
    world.setComponent(eid, Needs, nextNeeds);
    world.setComponent(eid, Health, nextHealth);

    if (current <= 0) {
      applyPlayerDeath(ctx, eid);
    }
  }
};

// ---------------------------------------------------------------------------
// 5. movement
// ---------------------------------------------------------------------------

const NO_WALLS: readonly WallCollider[] = [];

export const movementSystem: System = (ctx: GameContext): void => {
  const { world } = ctx;
  const speed = MOVE_SPEED * (ctx.dtMs / 1000);
  let wallsBySpace: Map<string, WallCollider[]> | undefined;
  for (const eid of world.query(PlayerInfo)) {
    if (world.hasComponent(eid, Dead)) continue;
    const intent = getIntent(world, eid);
    if (!intent) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;

    const { dx, dy } = intent;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
    const length = Math.hypot(dx, dy);
    if (length <= 0) continue;
    const nx = length > 1 ? dx / length : dx;
    const ny = length > 1 ? dy / length : dy;

    if (wallsBySpace === undefined) wallsBySpace = collectWallsBySpace(world);
    const moved = moveWithEntityCollision(
      world,
      eid,
      transform.space,
      resolveSpaceMap(transform.space),
      transform.x,
      transform.y,
      nx * speed,
      ny * speed,
      PLAYER_RADIUS,
      ctx.tick,
      wallsBySpace.get(transform.space) ?? NO_WALLS,
    );
    if (moved.x !== transform.x || moved.y !== transform.y) {
      world.updateTransform(eid, { x: moved.x, y: moved.y });
    }
  }
};

// ---------------------------------------------------------------------------
// 6. portal
// ---------------------------------------------------------------------------

export const portalSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const portalEntities = world.findByKind("portal");
  if (portalEntities.length === 0) return;

  for (const eid of world.query(PlayerInfo)) {
    if (world.hasComponent(eid, Dead)) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;
    const cooldowns = getCooldowns(world, eid);
    if (tick < cooldowns.portalReadyTick) continue;

    let chosen: { portalEid: EntityId; distance: number; targetSpace: string; targetX: number; targetY: number } | null = null;
    for (const portalEid of portalEntities) {
      const portal = world.getComponent(portalEid, Portal);
      if (!portal) continue;
      const portalTransform = world.getTransform(portalEid);
      if (!portalTransform || portalTransform.space !== transform.space) continue;
      if (!getSpaceMap(portal.targetSpace)) continue;
      if (!isFiniteNumber(portal.targetX) || !isFiniteNumber(portal.targetY)) continue;
      const distance = Math.hypot(
        portalTransform.x - transform.x,
        portalTransform.y - transform.y,
      );
      if (distance > PORTAL_RADIUS) continue;
      if (
        chosen === null ||
        distance < chosen.distance ||
        (distance === chosen.distance && portalEid < chosen.portalEid)
      ) {
        chosen = {
          portalEid,
          distance,
          targetSpace: portal.targetSpace,
          targetX: portal.targetX,
          targetY: portal.targetY,
        };
      }
    }
    if (chosen === null) continue;

    const fromSpace = transform.space;
    world.updateTransform(eid, {
      x: chosen.targetX,
      y: chosen.targetY,
      space: chosen.targetSpace,
    });
    setCooldowns(world, eid, { portalReadyTick: tick + PORTAL_COOLDOWN_TICKS });
    ctx.emitAll("travel", {
      entityId: eid,
      fromSpace,
      toSpace: chosen.targetSpace,
      x: chosen.targetX,
      y: chosen.targetY,
    });
    const session = ctx.listSessions().find((entry) => entry.entityId === eid);
    if (session) {
      ctx.emitTo(
        session.sessionId,
        "map",
        buildMapPayload(resolveSpaceMap(chosen.targetSpace), chosen.targetSpace),
      );
      const label = SPACE_NAMES[chosen.targetSpace] ?? chosen.targetSpace;
      emitNotice(ctx, session.sessionId, "info", `已穿越到${label}`);
    }
    recordGameplayAction(ctx, eid, { type: "travel", toSpace: chosen.targetSpace });
  }
};

// ---------------------------------------------------------------------------
// 7. resources
// ---------------------------------------------------------------------------

export const resourcesSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  // Island-life replaces timer respawns with local ecology recovery; depleted
  // finite nodes (stone/iron/driftwood) never come back.
  if (!ISLAND_LIFE_ENABLED) {
    for (const eid of world.query(ResourceNode)) {
      const node = world.getComponent(eid, ResourceNode);
      if (!node) continue;
      if (node.remaining <= 0 && node.respawnAtTick > 0 && tick >= node.respawnAtTick) {
        const kind = world.getKind(eid);
        if (!isResourceKind(kind)) continue;
        const def = RESOURCE_DEFS[kind];
        world.setComponent(eid, ResourceNode, { remaining: def.max, respawnAtTick: 0 });
        ctx.emitAll("resource-respawned", { entityId: eid, kind });
      }
    }
  }
  for (const eid of world.findByKind("corpse")) {
    const corpse = world.getComponent(eid, Corpse);
    if (!corpse) continue;
    if (tick >= corpse.expiresAtTick) {
      world.destroyEntity(eid);
      ctx.emitAll("corpse-expired", { entityId: eid });
    }
  }
};

// ---------------------------------------------------------------------------
// 8. enemies
// ---------------------------------------------------------------------------

const WOLF_PLAYER_KINDS: readonly string[] = ["player"];
const WOLF_PREY_KINDS: readonly string[] = ["rabbit", "boar"];

export const enemiesSystem: System = (ctx: GameContext): void => {
  // Island-life drives all animals through its own LifeCreature system.
  if (ISLAND_LIFE_ENABLED) return;
  const { world, tick } = ctx;
  const dtSec = ctx.dtMs / 1000;
  const boarIds = world.findByKind("boar");
  const wolfIds = world.findByKind("wolf");
  const enemyIds = [...boarIds, ...wolfIds].sort((a, b) => a - b);
  const rabbitIds = world.findByKind("rabbit");
  // Snapshot candidate ids by space/kind once per tick. Positions, health and
  // liveness are still read live inside the loop so mid-tick kills/movement
  // match the original full-scan search exactly.
  const targetIndex = buildTargetCandidateIndex(world, {
    boar: boarIds,
    wolf: wolfIds,
    rabbit: rabbitIds,
  });
  const wallsBySpace = collectWallsBySpace(world);
  // Optional sector LOD (ActivityGrid, SURVIVAL_LOD_SECTOR): update transient
  // per-space activity grids from living players once per tick. Disabled by
  // default. When enabled it takes precedence over the exact active radius.
  if (SURVIVAL_LOD_ENABLED) updateSurvivalActivity(world, tick);
  // Optional active-radius LOD: disabled (Infinity) by default, so default
  // behavior does no extra work. When enabled, the per-space player grid is
  // built once and sleeping creatures are skipped before touching brain/AI.
  const activePlayers: ActivePlayerIndex | null =
    !SURVIVAL_LOD_ENABLED && Number.isFinite(ACTIVE_RADIUS)
      ? buildActivePlayerIndex(world, ACTIVE_RADIUS)
      : null;
  const creatureActive = (space: string, x: number, y: number): boolean => {
    if (SURVIVAL_LOD_ENABLED) return isSurvivalPositionActive(world, space, x, y);
    if (activePlayers !== null) return hasActivePlayerNear(activePlayers, space, x, y);
    return true;
  };

  for (const eid of enemyIds) {
    if (!world.hasEntity(eid)) continue;
    const kind = world.getKind(eid);
    const def = getEnemyDef(kind);
    if (!def) continue;
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    let transform = world.getTransform(eid);
    if (!transform) continue;
    if (!creatureActive(transform.space, transform.x, transform.y)) {
      continue;
    }
    const map = resolveSpaceMap(transform.space);

    const rawBrain = world.getComponent(eid, EnemyBrain);
    const brain: EnemyBrainComponent = sanitizeEnemyBrain(rawBrain, transform);

    // Target selection:
    // - Wolves prioritize the nearest living player within aggroRadius, else
    //   the nearest living rabbit/boar within WOLF_HUNT_RADIUS.
    // - Boars target the nearest living player or wolf within aggroRadius.
    let target: AiTarget | null = null;
    if (kind === "wolf") {
      target = nearestLivingTargetFromIndex(
        targetIndex,
        world,
        transform.space,
        transform.x,
        transform.y,
        def.aggroRadius,
        WOLF_PLAYER_KINDS,
        eid,
      );
      if (target === null) {
        target = nearestLivingTargetFromIndex(
          targetIndex,
          world,
          transform.space,
          transform.x,
          transform.y,
          WOLF_HUNT_RADIUS,
          WOLF_PREY_KINDS,
          eid,
        );
      }
    } else if (kind === "boar") {
      target = nearestLivingTargetFromIndex(
        targetIndex,
        world,
        transform.space,
        transform.x,
        transform.y,
        def.aggroRadius,
        BOAR_THREAT_KINDS,
        eid,
      );
    }

    brain.targetEid = target ? target.eid : null;
    const targetDistance = target !== null ? target.distance : Infinity;

    if (target !== null) {
      if (targetDistance <= def.attackRange) {
        if (tick >= brain.attackReadyTick && world.hasEntity(target.eid)) {
          const damage = def.damage;
          const newCurrent = Math.max(0, target.health.current - damage);
          world.setComponent(target.eid, Health, {
            current: newCurrent,
            max: target.health.max,
          });
          brain.attackReadyTick = tick + def.attackCooldownTicks;
          ctx.emitAll("hit", { by: eid, target: target.eid, damage });
          if (newCurrent <= 0) {
            if (target.kind === "player") {
              applyPlayerDeath(ctx, target.eid);
            } else {
              // Predator consumes prey: destroy it, emit hunted, no item drop.
              const preyTransform = world.getTransform(target.eid);
              const preyX = preyTransform?.x ?? target.x;
              const preyY = preyTransform?.y ?? target.y;
              const preyKind = target.kind;
              world.destroyEntity(target.eid);
              brain.targetEid = null;
              ctx.emitAll("hunted", {
                predatorEntityId: eid,
                predatorKind: kind,
                preyEntityId: target.eid,
                preyKind,
                x: preyX,
                y: preyY,
              });
            }
          }
        }
      } else {
        const step = def.speed * dtSec;
        const moveX = ((target.x - transform.x) / targetDistance) * step;
        const moveY = ((target.y - transform.y) / targetDistance) * step;
        const moved = moveWithEntityCollision(
          world,
          eid,
          transform.space,
          map,
          transform.x,
          transform.y,
          moveX,
          moveY,
          PLAYER_RADIUS,
          tick,
          wallsBySpace.get(transform.space) ?? NO_WALLS,
        );
        if (moved.x !== transform.x || moved.y !== transform.y) {
          world.updateTransform(eid, { x: moved.x, y: moved.y });
          transform = { ...transform, x: moved.x, y: moved.y };
        }
      }
    } else {
      // Idle wander within wanderRadius of home, deterministic direction.
      if (tick >= brain.nextWanderTick) {
        const dir = deterministicWanderDirection(eid, tick);
        brain.wanderX = dir.x;
        brain.wanderY = dir.y;
        brain.nextWanderTick = tick + def.wanderIntervalTicks;
      }
      let wx = brain.wanderX;
      let wy = brain.wanderY;
      let wlen = Math.hypot(wx, wy);
      if (!(wlen > 0) || !Number.isFinite(wlen)) {
        const dir = deterministicWanderDirection(eid, tick);
        wx = dir.x;
        wy = dir.y;
        wlen = 1;
        brain.wanderX = wx;
        brain.wanderY = wy;
        brain.nextWanderTick = tick + def.wanderIntervalTicks;
      }
      const step = def.wanderSpeed * dtSec;
      let moved = moveWithEntityCollision(
        world,
        eid,
        transform.space,
        map,
        transform.x,
        transform.y,
        (wx / wlen) * step,
        (wy / wlen) * step,
        PLAYER_RADIUS,
        tick,
        wallsBySpace.get(transform.space) ?? NO_WALLS,
      );
      if (Math.hypot(moved.x - brain.homeX, moved.y - brain.homeY) > def.wanderRadius) {
        moved = { x: transform.x, y: transform.y };
        if (brain.nextWanderTick > tick + 1) brain.nextWanderTick = tick + 1;
      }
      if (moved.x !== transform.x || moved.y !== transform.y) {
        world.updateTransform(eid, { x: moved.x, y: moved.y });
      }
    }

    if (world.hasEntity(eid)) {
      world.setComponent(eid, EnemyBrain, brain);
    }
  }

  // Passive wildlife: rabbits flee nearby living players/wolves, otherwise
  // wander near home; boars are not threats.
  for (const eid of rabbitIds) {
    if (!world.hasEntity(eid)) continue;
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;
    if (!creatureActive(transform.space, transform.x, transform.y)) {
      continue;
    }
    const map = resolveSpaceMap(transform.space);
    const rawBrain = world.getComponent(eid, EnemyBrain);
    const brain: EnemyBrainComponent = sanitizeEnemyBrain(rawBrain, transform);

    const threat = nearestLivingTargetFromIndex(
      targetIndex,
      world,
      transform.space,
      transform.x,
      transform.y,
      RABBIT_FLEE_RADIUS,
      RABBIT_FLEE_THREAT_KINDS,
      eid,
    );
    const fleeTarget = threat
      ? { eid: threat.eid, x: threat.x, y: threat.y, distance: threat.distance }
      : null;

    brain.targetEid = fleeTarget ? fleeTarget.eid : null;

    if (fleeTarget !== null) {
      let dirX: number;
      let dirY: number;
      if (fleeTarget.distance > 1e-9) {
        dirX = (transform.x - fleeTarget.x) / fleeTarget.distance;
        dirY = (transform.y - fleeTarget.y) / fleeTarget.distance;
      } else {
        const dir = deterministicWanderDirection(eid, tick);
        dirX = dir.x;
        dirY = dir.y;
      }
      const step = RABBIT_SPEED * dtSec;
      const moved = moveWithEntityCollision(
        world,
        eid,
        transform.space,
        map,
        transform.x,
        transform.y,
        dirX * step,
        dirY * step,
        PLAYER_RADIUS,
        tick,
        wallsBySpace.get(transform.space) ?? NO_WALLS,
      );
      if (moved.x !== transform.x || moved.y !== transform.y) {
        world.updateTransform(eid, { x: moved.x, y: moved.y });
      }
    } else {
      const distanceFromHome = Math.hypot(
        transform.x - brain.homeX,
        transform.y - brain.homeY,
      );
      if (distanceFromHome > RABBIT_WANDER_RADIUS) {
        // Return toward home after fleeing instead of freezing outside it.
        const step = RABBIT_WANDER_SPEED * dtSec;
        const moved = moveWithEntityCollision(
          world,
          eid,
          transform.space,
          map,
          transform.x,
          transform.y,
          ((brain.homeX - transform.x) / distanceFromHome) * step,
          ((brain.homeY - transform.y) / distanceFromHome) * step,
          PLAYER_RADIUS,
          tick,
          wallsBySpace.get(transform.space) ?? NO_WALLS,
        );
        if (moved.x !== transform.x || moved.y !== transform.y) {
          world.updateTransform(eid, { x: moved.x, y: moved.y });
        }
      } else {
        if (tick >= brain.nextWanderTick) {
          const dir = deterministicWanderDirection(eid, tick);
          brain.wanderX = dir.x;
          brain.wanderY = dir.y;
          brain.nextWanderTick = tick + RABBIT_WANDER_INTERVAL_TICKS;
        }
        let wx = brain.wanderX;
        let wy = brain.wanderY;
        let wlen = Math.hypot(wx, wy);
        if (!(wlen > 0) || !Number.isFinite(wlen)) {
          const dir = deterministicWanderDirection(eid, tick);
          wx = dir.x;
          wy = dir.y;
          wlen = 1;
          brain.wanderX = wx;
          brain.wanderY = wy;
          brain.nextWanderTick = tick + RABBIT_WANDER_INTERVAL_TICKS;
        }
        const step = RABBIT_WANDER_SPEED * dtSec;
        let moved = moveWithEntityCollision(
          world,
          eid,
          transform.space,
          map,
          transform.x,
          transform.y,
          (wx / wlen) * step,
          (wy / wlen) * step,
          PLAYER_RADIUS,
          tick,
          wallsBySpace.get(transform.space) ?? NO_WALLS,
        );
        if (Math.hypot(moved.x - brain.homeX, moved.y - brain.homeY) > RABBIT_WANDER_RADIUS) {
          moved = { x: transform.x, y: transform.y };
          if (brain.nextWanderTick > tick + 1) brain.nextWanderTick = tick + 1;
        }
        if (moved.x !== transform.x || moved.y !== transform.y) {
          world.updateTransform(eid, { x: moved.x, y: moved.y });
        }
      }
    }

    if (world.hasEntity(eid)) {
      world.setComponent(eid, EnemyBrain, brain);
    }
  }
};

/** Ordered systems for the game definition. */
export const survivalSystems: readonly System[] = [
  clockSystem,
  fireSystem,
  cropsSystem,
  spoilSystem,
  needsSystem,
  movementSystem,
  portalSystem,
  resourcesSystem,
  enemiesSystem,
];
