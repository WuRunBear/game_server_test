/**
 * Fixed-tick survival systems, executed in this exact order:
 * clock -> fire -> needs -> movement -> resources -> enemies.
 */
import type { EntityId } from "../../src/core/types.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  Campfire,
  Corpse,
  Dead,
  EnemyBrain,
  Health,
  HuntCycle,
  Needs,
  PlayerInfo,
  ResourceNode,
  Status,
  Weather,
  WorldClock,
  type EnemyBrainComponent,
  type HealthComponent,
  type NeedsComponent,
  type WeatherKind,
} from "./components.js";
import {
  CAMPFIRE_RANGE,
  COLD_HUNGER_MULTIPLIER,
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
  RABBIT_FLEE_RADIUS,
  RABBIT_MIN_PER_DAY,
  RABBIT_MIN_PLAYER_DISTANCE,
  RABBIT_SPEED,
  RABBIT_WANDER_INTERVAL_TICKS,
  RABBIT_WANDER_RADIUS,
  RABBIT_WANDER_SPEED,
  RAIN_THIRST_MULTIPLIER,
  REGEN_PER_SEC,
  REGEN_THRESHOLD,
  RESOURCE_DEFS,
  STARVATION_DAMAGE_PER_SEC,
  STORM_THIRST_MULTIPLIER,
  THIRST_DECAY_PER_SEC,
  weatherForTick,
  WOLF_MIN_PLAYER_DISTANCE,
  WOLF_SPAWN_COUNT,
} from "./content.js";
import {
  applyPlayerDeath,
  countLivingRabbits,
  deterministicWanderDirection,
  getIntent,
  getWorldEntity,
  isFiniteNumber,
  listLivingPlayers,
  nearestCampfire,
  sanitizeEnemyBrain,
  spawnEnemy,
} from "./helpers.js";
import {
  clamp,
  DEFAULT_SPACE,
  MAP_SEED,
  moveWithCollision,
  planRabbitSpawns,
  planWolfSpawns,
  PLAYER_RADIUS,
  playerSpawnPosition,
  SURVIVAL_MAP,
  tileKeyAtPosition,
} from "./map.js";

// ---------------------------------------------------------------------------
// 1. clock
// ---------------------------------------------------------------------------

function spawnNightWolves(ctx: GameContext, day: number): void {
  const { world } = ctx;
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
}

function spawnDailyRabbits(ctx: GameContext, day: number, count: number): number {
  const { world } = ctx;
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

export const clockSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const worldEid = getWorldEntity(world);
  if (worldEid === undefined) return;

  const day = Math.floor(tick / DAY_LENGTH_TICKS) + 1;
  const timeOfDay = (tick % DAY_LENGTH_TICKS) / DAY_LENGTH_TICKS;
  const phase: "day" | "night" = timeOfDay < NIGHT_START_TIME_OF_DAY ? "day" : "night";
  world.setComponent(worldEid, WorldClock, { day, timeOfDay, phase });

  const weatherKind = weatherForTick(tick);
  const previousWeather = world.getComponent(worldEid, Weather);
  if (!previousWeather || previousWeather.kind !== weatherKind) {
    world.setComponent(worldEid, Weather, { kind: weatherKind });
    if (previousWeather && previousWeather.kind !== weatherKind) {
      ctx.emitAll("weather", { kind: weatherKind, day, tick });
    }
  }

  let hunt = world.getComponent(worldEid, HuntCycle);
  let huntChanged = false;
  if (!hunt || !isFiniteNumber(hunt.lastNightDay) || !isFiniteNumber(hunt.lastDay)) {
    hunt = {
      lastNightDay:
        hunt !== undefined && isFiniteNumber(hunt.lastNightDay) ? hunt.lastNightDay : 0,
      lastDay: hunt !== undefined && isFiniteNumber(hunt.lastDay) ? hunt.lastDay : day,
    };
    huntChanged = true;
  }

  if (hunt.lastDay !== day) {
    hunt = { ...hunt, lastDay: day };
    huntChanged = true;
    const livingRabbits = countLivingRabbits(world);
    if (livingRabbits < RABBIT_MIN_PER_DAY) {
      const spawned = spawnDailyRabbits(ctx, day, RABBIT_MIN_PER_DAY - livingRabbits);
      if (spawned > 0) {
        ctx.emitAll("rabbits-returned", { day, spawned });
      }
    }
  }

  if (phase === "night") {
    if (hunt.lastNightDay !== day) {
      spawnNightWolves(ctx, day);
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
// 3. needs
// ---------------------------------------------------------------------------

export const needsSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const dtSec = ctx.dtMs / 1000;
  const worldEid = getWorldEntity(world);
  const clock = worldEid !== undefined ? world.getComponent(worldEid, WorldClock) : undefined;
  const weather = worldEid !== undefined ? world.getComponent(worldEid, Weather) : undefined;
  const phase = clock?.phase ?? "day";
  const weatherKind: WeatherKind = weather?.kind ?? "clear";
  const coldRisk = phase === "night" || weatherKind === "rain" || weatherKind === "storm";
  const playerIds = world.query(PlayerInfo);
  const indexById = new Map<EntityId, number>();
  for (let i = 0; i < playerIds.length; i += 1) {
    indexById.set(playerIds[i] as EntityId, i);
  }

  for (const eid of playerIds) {
    const transform = world.getTransform(eid);
    const nearFire =
      transform !== undefined &&
      nearestCampfire(
        world,
        transform.space,
        transform.x,
        transform.y,
        CAMPFIRE_RANGE,
        { litOnly: true },
      ) !== null;
    const cold = coldRisk && !nearFire;
    const previousStatus = world.getComponent(eid, Status);
    if (!previousStatus || previousStatus.cold !== cold || previousStatus.nearFire !== nearFire) {
      world.setComponent(eid, Status, { cold, nearFire });
    }

    const dead = world.getComponent(eid, Dead);
    if (dead) {
      if (tick >= dead.respawnAtTick) {
        const index = indexById.get(eid) ?? 0;
        const pos = playerSpawnPosition(SURVIVAL_MAP, index);
        const health = world.getComponent(eid, Health) ?? {
          current: PLAYER_MAX_HEALTH,
          max: PLAYER_MAX_HEALTH,
        };
        const existingTransform = world.getTransform(eid);
        if (existingTransform && existingTransform.space === DEFAULT_SPACE) {
          world.updateTransform(eid, { x: pos.x, y: pos.y });
        } else {
          world.setTransform(eid, { x: pos.x, y: pos.y, space: DEFAULT_SPACE });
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
          nearestCampfire(
            world,
            respawnTransform.space,
            respawnTransform.x,
            respawnTransform.y,
            CAMPFIRE_RANGE,
            { litOnly: true },
          ) !== null;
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
// 4. movement
// ---------------------------------------------------------------------------

export const movementSystem: System = (ctx: GameContext): void => {
  const { world } = ctx;
  const speed = MOVE_SPEED * (ctx.dtMs / 1000);
  for (const eid of world.query(PlayerInfo)) {
    if (world.hasComponent(eid, Dead)) continue;
    const intent = getIntent(world, eid);
    if (!intent) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;

    const { dx, dy } = intent;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
    const length = Math.hypot(dx, dy);
    if (length <= 0) continue;
    const nx = length > 1 ? dx / length : dx;
    const ny = length > 1 ? dy / length : dy;

    const moved = moveWithCollision(
      SURVIVAL_MAP,
      transform.x,
      transform.y,
      nx * speed,
      ny * speed,
      PLAYER_RADIUS,
    );
    if (moved.x !== transform.x || moved.y !== transform.y) {
      world.updateTransform(eid, { x: moved.x, y: moved.y });
    }
  }
};

// ---------------------------------------------------------------------------
// 5. resources
// ---------------------------------------------------------------------------

export const resourcesSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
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
// 6. enemies
// ---------------------------------------------------------------------------

export const enemiesSystem: System = (ctx: GameContext): void => {
  const { world, tick } = ctx;
  const dtSec = ctx.dtMs / 1000;
  const enemyIds = [...world.findByKind("boar"), ...world.findByKind("wolf")].sort(
    (a, b) => a - b,
  );

  for (const eid of enemyIds) {
    const kind = world.getKind(eid);
    const def = getEnemyDef(kind);
    if (!def) continue;
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    let transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;

    const rawBrain = world.getComponent(eid, EnemyBrain);
    const brain: EnemyBrainComponent = sanitizeEnemyBrain(rawBrain, transform);

    // Find nearest living player in the same space within aggro radius.
    let target: { eid: EntityId; x: number; y: number; health: HealthComponent } | null = null;
    let targetDistance = Infinity;
    for (const player of listLivingPlayers(world)) {
      if (player.transform.space !== transform.space) continue;
      const d = Math.hypot(
        player.transform.x - transform.x,
        player.transform.y - transform.y,
      );
      if (d > def.aggroRadius) continue;
      if (
        d < targetDistance ||
        (d === targetDistance && target !== null && player.eid < target.eid)
      ) {
        target = {
          eid: player.eid,
          x: player.transform.x,
          y: player.transform.y,
          health: player.health,
        };
        targetDistance = d;
      }
    }

    brain.targetEid = target ? target.eid : null;

    if (target !== null) {
      if (targetDistance <= def.attackRange) {
        if (tick >= brain.attackReadyTick) {
          const damage = def.damage;
          const newCurrent = Math.max(0, target.health.current - damage);
          world.setComponent(target.eid, Health, {
            current: newCurrent,
            max: target.health.max,
          });
          brain.attackReadyTick = tick + def.attackCooldownTicks;
          ctx.emitAll("hit", { by: eid, target: target.eid, damage });
          if (newCurrent <= 0) {
            applyPlayerDeath(ctx, target.eid);
          }
        }
      } else {
        const step = def.speed * dtSec;
        const moveX = ((target.x - transform.x) / targetDistance) * step;
        const moveY = ((target.y - transform.y) / targetDistance) * step;
        const moved = moveWithCollision(
          SURVIVAL_MAP,
          transform.x,
          transform.y,
          moveX,
          moveY,
          PLAYER_RADIUS,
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
      let moved = moveWithCollision(
        SURVIVAL_MAP,
        transform.x,
        transform.y,
        (wx / wlen) * step,
        (wy / wlen) * step,
        PLAYER_RADIUS,
      );
      if (Math.hypot(moved.x - brain.homeX, moved.y - brain.homeY) > def.wanderRadius) {
        moved = { x: transform.x, y: transform.y };
        if (brain.nextWanderTick > tick + 1) brain.nextWanderTick = tick + 1;
      }
      if (moved.x !== transform.x || moved.y !== transform.y) {
        world.updateTransform(eid, { x: moved.x, y: moved.y });
      }
    }

    world.setComponent(eid, EnemyBrain, brain);
  }

  // Passive wildlife: rabbits flee nearby players, otherwise wander near home.
  const rabbitIds = [...world.findByKind("rabbit")].sort((a, b) => a - b);
  for (const eid of rabbitIds) {
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    const rawBrain = world.getComponent(eid, EnemyBrain);
    const brain: EnemyBrainComponent = sanitizeEnemyBrain(rawBrain, transform);

    let fleeTarget: { eid: EntityId; x: number; y: number; distance: number } | null = null;
    for (const player of listLivingPlayers(world)) {
      if (player.transform.space !== transform.space) continue;
      const d = Math.hypot(
        player.transform.x - transform.x,
        player.transform.y - transform.y,
      );
      if (d > RABBIT_FLEE_RADIUS) continue;
      if (
        fleeTarget === null ||
        d < fleeTarget.distance ||
        (d === fleeTarget.distance && player.eid < fleeTarget.eid)
      ) {
        fleeTarget = {
          eid: player.eid,
          x: player.transform.x,
          y: player.transform.y,
          distance: d,
        };
      }
    }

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
      const moved = moveWithCollision(
        SURVIVAL_MAP,
        transform.x,
        transform.y,
        dirX * step,
        dirY * step,
        PLAYER_RADIUS,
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
        const moved = moveWithCollision(
          SURVIVAL_MAP,
          transform.x,
          transform.y,
          ((brain.homeX - transform.x) / distanceFromHome) * step,
          ((brain.homeY - transform.y) / distanceFromHome) * step,
          PLAYER_RADIUS,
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
        let moved = moveWithCollision(
          SURVIVAL_MAP,
          transform.x,
          transform.y,
          (wx / wlen) * step,
          (wy / wlen) * step,
          PLAYER_RADIUS,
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

    world.setComponent(eid, EnemyBrain, brain);
  }
};

/** Ordered systems for the game definition. */
export const survivalSystems: readonly System[] = [
  clockSystem,
  fireSystem,
  needsSystem,
  movementSystem,
  resourcesSystem,
  enemiesSystem,
];
