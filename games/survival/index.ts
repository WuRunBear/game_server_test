/**
 * Survival Island — the code-first validation game for the persistent world
 * kernel. The game definition is stateless apart from immutable module
 * constants, so the exported singleton can safely be reused across hosts.
 */
import type { World } from "../../src/core/world.js";
import { defineGame } from "../../src/game/definition.js";
import type {
  GameContext,
  GameDefinition,
  OfflineAdvanceContext,
  SessionInfo,
} from "../../src/game/definition.js";
import {
  ActionCooldowns,
  ALL_COMPONENTS,
  Dead,
  Equipment,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  ResourceNode,
  Season,
  Status,
  Tide,
  Weather,
  WorldClock,
} from "./components.js";
import { survivalCommands } from "./commands.js";
import {
  BOAR_COUNT,
  buildContentPayload,
  isResourceKind,
  PLAYER_MAX_HEALTH,
  PLAYER_MAX_HUNGER,
  PLAYER_MAX_THIRST,
  PLAYER_START_HUNGER,
  PLAYER_START_THIRST,
  RABBIT_COUNT,
  RABBIT_MIN_SPAWN_DISTANCE,
  RESOURCE_DEFS,
  RESOURCE_SPAWN_SPECS,
} from "./content.js";
import { spawnEnemy, setIntent } from "./helpers.js";
import { createEmptyInventory } from "./inventory.js";
import {
  buildMapPayload,
  DEFAULT_SPACE,
  MAP_SEED,
  planBoarSpawns,
  planRabbitSpawns,
  planResourceSpawns,
  playerSpawnPosition,
  SURVIVAL_MAP,
  tileKeyAtPosition,
} from "./map.js";
import { survivalSystems } from "./systems.js";
import { advanceSurvivalOffline } from "./offline.js";

export * from "./components.js";
export * from "./content.js";
export * from "./inventory.js";
export * from "./map.js";
export * from "./helpers.js";
export * from "./commands.js";
export * from "./systems.js";
export * from "./offline.js";

/** Minimal deterministic boar distance from spawn (avoids harassing fresh joins). */
const BOAR_MIN_DISTANCE_FROM_SPAWN = 12;

function createWorldEntity(world: World): void {
  world.createEntity("world", {
    components: [
      [WorldClock, { day: 1, timeOfDay: 0, phase: "day" }],
      [Weather, { kind: "clear" }],
      [Season, { name: "spring" }],
      [Tide, { level: "low", value: 0 }],
      [HuntCycle, { lastNightDay: 0, lastDay: 1, lastBoarDay: 1 }],
    ],
  });
}

function spawnInitialResources(world: World): Set<string> {
  const occupiedTiles = new Set<string>();
  const spawns = planResourceSpawns(SURVIVAL_MAP, RESOURCE_SPAWN_SPECS);
  for (const spawn of spawns) {
    if (!isResourceKind(spawn.kind)) continue;
    const def = RESOURCE_DEFS[spawn.kind];
    world.createEntity(spawn.kind, {
      transform: { x: spawn.x, y: spawn.y, space: DEFAULT_SPACE },
      components: [[ResourceNode, { remaining: def.max, respawnAtTick: 0 }]],
    });
    occupiedTiles.add(tileKeyAtPosition(spawn.x, spawn.y));
  }
  return occupiedTiles;
}

function spawnInitialBoars(world: World, occupiedTiles: Set<string>): void {
  const positions = planBoarSpawns(SURVIVAL_MAP, BOAR_COUNT, {
    minDistanceFromSpawn: BOAR_MIN_DISTANCE_FROM_SPAWN,
    excludeTiles: occupiedTiles,
  });
  for (const pos of positions) {
    spawnEnemy(world, "boar", pos.x, pos.y, DEFAULT_SPACE);
    occupiedTiles.add(tileKeyAtPosition(pos.x, pos.y));
  }
}

function spawnInitialRabbits(world: World, occupiedTiles: ReadonlySet<string>): void {
  const positions = planRabbitSpawns(SURVIVAL_MAP, RABBIT_COUNT, {
    seed: (MAP_SEED ^ 0x7abb17) >>> 0,
    minDistanceFromSpawn: RABBIT_MIN_SPAWN_DISTANCE,
    excludeTiles: occupiedTiles,
  });
  for (const pos of positions) {
    spawnEnemy(world, "rabbit", pos.x, pos.y, DEFAULT_SPACE);
  }
}

function spawnPlayerEntity(world: World, session: SessionInfo): number {
  const livingCount = world
    .query(PlayerInfo)
    .filter((eid) => !world.hasComponent(eid, Dead)).length;
  const position = playerSpawnPosition(SURVIVAL_MAP, livingCount);
  return world.createEntity("player", {
    transform: { x: position.x, y: position.y, space: DEFAULT_SPACE },
    components: [
      [PlayerInfo, { name: session.participantKey }],
      [Health, { current: PLAYER_MAX_HEALTH, max: PLAYER_MAX_HEALTH }],
      [
        Needs,
        {
          hunger: PLAYER_START_HUNGER,
          maxHunger: PLAYER_MAX_HUNGER,
          thirst: PLAYER_START_THIRST,
          maxThirst: PLAYER_MAX_THIRST,
        },
      ],
      [Inventory, createEmptyInventory()],
      [Equipment, { tool: null, weapon: null }],
      [Status, { cold: false, nearFire: false }],
      [Intent, { dx: 0, dy: 0 }],
      [ActionCooldowns, { attackReadyTick: 0, drinkReadyTick: 0, gatherReadyTick: 0 }],
    ],
  });
}

/** Build a fresh, stateless survival-island GameDefinition. */
export function createSurvivalGame(): GameDefinition {
  return defineGame({
    id: "survival-island",
    components: ALL_COMPONENTS,
    systems: survivalSystems,
    commands: survivalCommands,

    onCreate(world: World): void {
      createWorldEntity(world);
      const occupiedTiles = spawnInitialResources(world);
      spawnInitialBoars(world, occupiedTiles);
      spawnInitialRabbits(world, occupiedTiles);
    },

    onJoin(ctx: GameContext, session: SessionInfo): void {
      ctx.emitTo(session.sessionId, "map", buildMapPayload(SURVIVAL_MAP));
      ctx.emitTo(session.sessionId, "content", buildContentPayload());
      if (session.entityId !== null) return;
      const eid = spawnPlayerEntity(ctx.world, session);
      ctx.bindEntity(session.sessionId, eid);
    },

    onLeave(ctx: GameContext, session: SessionInfo): void {
      if (session.entityId === null) return;
      const eid = session.entityId;
      if (!ctx.world.hasEntity(eid)) return;
      // Stop drifting while offline; the entity itself persists for reconnect.
      setIntent(ctx.world, eid, 0, 0);
    },

    advanceOffline(world: World, context: OfflineAdvanceContext): void {
      advanceSurvivalOffline(world, context);
    },
  });
}

/** Shared stateless game instance; safe across multiple hosts in tests. */
export const survivalGame: GameDefinition = createSurvivalGame();
