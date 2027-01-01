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
  Achievements,
  ActionCooldowns,
  ALL_COMPONENTS,
  Dead,
  Ecology,
  Equipment,
  Factions,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  Portal,
  QuestLog,
  ResourceNode,
  Season,
  Status,
  Tide,
  Trader,
  Weather,
  WorldClock,
} from "./components.js";
import { survivalCommands } from "./commands.js";
import {
  BOAR_COUNT,
  BOAR_MIN_DISTANCE_FROM_SPAWN,
  buildContentPayload,
  ISLET_BOAR_COUNT,
  ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN,
  ISLET_RABBIT_COUNT,
  ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN,
  ISLET_RESOURCE_SPAWN_SPECS,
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
  TRADER_NAME,
  TRADER_SPAWN,
} from "./content.js";
import { spawnEnemy, setIntent } from "./helpers.js";
import { createEmptyInventory } from "./inventory.js";
import {
  buildMapPayload,
  DEFAULT_SPACE,
  findSafeTileCenter,
  getPortalSpawns,
  ISLET_MAP,
  ISLET_SPACE,
  islandLifeExclusionTiles,
  islandLifePlanForMap,
  planBoarSpawns,
  planIslandLifeResourceSpawns,
  planRabbitSpawns,
  planResourceSpawns,
  playerSpawnPosition,
  resolveSpaceMap,
  SURVIVAL_MAP,
  tileKeyAtPosition,
  tilesNearPositions,
  type IslandMap,
  type PortalPlacement,
  type ResourceSpawnSpec,
  type Vec2,
} from "./map.js";
import { initialEcology } from "./ecology.js";
import { survivalSystems } from "./systems.js";
import { advanceSurvivalOffline } from "./offline.js";
import {
  createInitialAchievements,
  createInitialFactions,
  createInitialQuestLog,
} from "./progression.js";
import {
  ISLAND_LIFE_CONFIG,
  ISLAND_LIFE_ENABLED,
  ISLAND_TOWN_ENABLED,
} from "./scenario-config.js";
import {
  advanceIslandLifeOffline,
  buildIslandLifeContentPayload,
  islandLifeSystems,
  ISLAND_LIFE_COMPONENTS,
  restoreIslandLifeState,
  saveIslandLifeState,
  spawnIslandLifeWorld,
} from "./island-life.js";
import {
  advanceIslandTownOffline,
  buildIslandTownContentPayload,
  ISLAND_TOWN_COMPONENTS,
  islandTownSystem,
  restoreIslandTownState,
  saveIslandTownState,
  spawnIslandTownWorld,
} from "./island-town.js";

export * from "./components.js";
export * from "./content.js";
export * from "./ecology.js";
export * from "./wildlife-dynamics.js";
export * from "./inventory.js";
export * from "./map.js";
export * from "./helpers.js";
export * from "./commands.js";
export * from "./systems.js";
export * from "./offline.js";
export * from "./progression.js";
export * from "./trace.js";
export * from "./lod.js";
export * from "./scenario-config.js";
export * from "./island-town.js";
export * from "./island-life.js";
export * from "./life-goap.js";

/** Portal proximity exclusion radius used by resource/wildlife planners. */
const PORTAL_SPAWN_EXCLUSION_RADIUS = 1.5;
/** Spawn-area exclusion radius for initial resources. */
const SPAWN_EXCLUSION_RADIUS = 1.5;
/** Minimum clearance between the trader and any other default-space entity. */
const TRADER_MIN_ENTITY_DISTANCE = 1.0;
/** Search radius around TRADER_SPAWN if its preferred tile is occupied. */
const TRADER_PLACEMENT_SEARCH_RADIUS = 6;

function createWorldEntity(world: World): void {
  world.createEntity("world", {
    components: [
      [WorldClock, { day: 1, timeOfDay: 0, phase: "day" }],
      [Weather, { kind: "clear" }],
      [Season, { name: "spring" }],
      [Tide, { level: "low", value: 0 }],
      [HuntCycle, { lastNightDay: 0, lastDay: 1, lastBoarDay: 1 }],
      [Ecology, initialEcology()],
    ],
  });
}

function createPortals(world: World): PortalPlacement[] {
  const placements = getPortalSpawns();
  for (const placement of placements) {
    world.createEntity("portal", {
      transform: {
        x: placement.sourceX,
        y: placement.sourceY,
        space: placement.sourceSpace,
      },
      components: [
        [
          Portal,
          {
            targetSpace: placement.targetSpace,
            targetX: placement.targetX,
            targetY: placement.targetY,
          },
        ],
      ],
    });
  }
  return placements;
}

function spaceExclusionTiles(
  map: IslandMap,
  space: string,
  portals: readonly PortalPlacement[],
): Set<string> {
  const positions: Vec2[] = [];
  for (const placement of portals) {
    if (placement.sourceSpace === space) {
      positions.push({ x: placement.sourceX, y: placement.sourceY });
    }
  }
  positions.push(playerSpawnPosition(map, 0));
  const excluded = tilesNearPositions(map, positions, PORTAL_SPAWN_EXCLUSION_RADIUS);
  for (const key of tilesNearPositions(
    map,
    [playerSpawnPosition(map, 0)],
    SPAWN_EXCLUSION_RADIUS,
  )) {
    excluded.add(key);
  }
  if (ISLAND_LIFE_ENABLED && space === DEFAULT_SPACE) {
    const plan = islandLifePlanForMap(ISLAND_LIFE_CONFIG.seed, map);
    if (plan !== null) {
      for (const key of islandLifeExclusionTiles(plan)) excluded.add(key);
    }
  }
  return excluded;
}

function spawnInitialResources(
  world: World,
  map: IslandMap,
  space: string,
  specs: readonly ResourceSpawnSpec[],
  excludeTiles: ReadonlySet<string>,
): Set<string> {
  const occupiedTiles = new Set<string>();
  const lifePlan =
    ISLAND_LIFE_ENABLED && space === DEFAULT_SPACE
      ? islandLifePlanForMap(ISLAND_LIFE_CONFIG.seed, map)
      : null;
  const spawns =
    lifePlan !== null
      ? planIslandLifeResourceSpawns(lifePlan, specs, { excludeTiles })
      : planResourceSpawns(map, specs, { excludeTiles });
  for (const spawn of spawns) {
    if (!isResourceKind(spawn.kind)) continue;
    const def = RESOURCE_DEFS[spawn.kind];
    world.createEntity(spawn.kind, {
      transform: { x: spawn.x, y: spawn.y, space },
      components: [[ResourceNode, { remaining: def.max, respawnAtTick: 0 }]],
    });
    occupiedTiles.add(tileKeyAtPosition(spawn.x, spawn.y));
  }
  return occupiedTiles;
}

function spawnInitialBoars(
  world: World,
  map: IslandMap,
  space: string,
  count: number,
  minDistanceFromSpawn: number,
  occupiedTiles: Set<string>,
): void {
  const positions = planBoarSpawns(map, count, {
    minDistanceFromSpawn,
    excludeTiles: occupiedTiles,
  });
  for (const pos of positions) {
    spawnEnemy(world, "boar", pos.x, pos.y, space);
    occupiedTiles.add(tileKeyAtPosition(pos.x, pos.y));
  }
}

function spawnInitialRabbits(
  world: World,
  map: IslandMap,
  space: string,
  count: number,
  minDistanceFromSpawn: number,
  occupiedTiles: ReadonlySet<string>,
): void {
  const positions = planRabbitSpawns(map, count, {
    minDistanceFromSpawn,
    excludeTiles: occupiedTiles,
  });
  for (const pos of positions) {
    spawnEnemy(world, "rabbit", pos.x, pos.y, space);
  }
}

function spawnSpaceEcology(
  world: World,
  map: IslandMap,
  space: string,
  portals: readonly PortalPlacement[],
): void {
  const occupiedTiles = spaceExclusionTiles(map, space, portals);
  const isIslet = space === ISLET_SPACE;
  const resourceTiles = spawnInitialResources(
    world,
    map,
    space,
    isIslet ? ISLET_RESOURCE_SPAWN_SPECS : RESOURCE_SPAWN_SPECS,
    occupiedTiles,
  );
  for (const key of resourceTiles) occupiedTiles.add(key);
  spawnInitialBoars(
    world,
    map,
    space,
    isIslet ? ISLET_BOAR_COUNT : BOAR_COUNT,
    isIslet ? ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN : BOAR_MIN_DISTANCE_FROM_SPAWN,
    occupiedTiles,
  );
  spawnInitialRabbits(
    world,
    map,
    space,
    isIslet ? ISLET_RABBIT_COUNT : RABBIT_COUNT,
    isIslet ? ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN : RABBIT_MIN_SPAWN_DISTANCE,
    occupiedTiles,
  );
}

/**
 * Create the single barter trader in the default space. Placed after initial
 * ecology but deterministically avoids every existing default-space entity
 * (if the TRADER_SPAWN tile itself is occupied, falls back to the nearest safe
 * tile within the search radius), so resources/wildlife never overlap it.
 */
function createTrader(world: World): number {
  const avoid: Array<{ x: number; y: number; minDistance: number }> = [];
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== DEFAULT_SPACE) continue;
    avoid.push({
      x: transform.x,
      y: transform.y,
      minDistance: TRADER_MIN_ENTITY_DISTANCE,
    });
  }
  const position = findSafeTileCenter(SURVIVAL_MAP, TRADER_SPAWN.x, TRADER_SPAWN.y, {
    avoid,
    maxDistance: TRADER_PLACEMENT_SEARCH_RADIUS,
  });
  return world.createEntity("trader", {
    transform: { x: position.x, y: position.y, space: DEFAULT_SPACE },
    components: [[Trader, { name: TRADER_NAME }]],
  });
}

function spawnPlayerEntity(world: World, session: SessionInfo): number {
  const livingCount = world
    .query(PlayerInfo)
    .filter((eid) => {
      if (world.hasComponent(eid, Dead)) return false;
      const transform = world.getTransform(eid);
      return transform !== undefined && transform.space === DEFAULT_SPACE;
    }).length;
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
      [QuestLog, createInitialQuestLog()],
      [Achievements, createInitialAchievements()],
      [Factions, createInitialFactions()],
      [Intent, { dx: 0, dy: 0 }],
      [
        ActionCooldowns,
        {
          attackReadyTick: 0,
          drinkReadyTick: 0,
          gatherReadyTick: 0,
          portalReadyTick: 0,
          fishReadyTick: 0,
        },
      ],
    ],
  });
}

function sessionSpace(world: World, session: SessionInfo): string {
  if (session.entityId !== null) {
    const transform = world.getTransform(session.entityId);
    if (transform) return transform.space;
  }
  return DEFAULT_SPACE;
}

function createBaseWorld(world: World): void {
  createWorldEntity(world);
  const portals = createPortals(world);
  spawnSpaceEcology(world, SURVIVAL_MAP, DEFAULT_SPACE, portals);
  createTrader(world);
  spawnSpaceEcology(world, ISLET_MAP, ISLET_SPACE, portals);
}

function joinSurvivalSession(
  ctx: GameContext,
  session: SessionInfo,
  content: unknown,
): void {
  const space = sessionSpace(ctx.world, session);
  ctx.emitTo(session.sessionId, "map", buildMapPayload(resolveSpaceMap(space), space));
  ctx.emitTo(session.sessionId, "content", content);
  if (session.observer === true) return;
  if (
    session.controller === true &&
    !(session.roles ?? []).some((role) => role === "player" || role === "admin")
  ) {
    return;
  }
  if (session.entityId !== null) return;
  const eid = spawnPlayerEntity(ctx.world, session);
  ctx.bindEntity(session.sessionId, eid);
}

function leaveSurvivalSession(ctx: GameContext, session: SessionInfo): void {
  if (session.entityId === null) return;
  const eid = session.entityId;
  if (!ctx.world.hasEntity(eid)) return;
  // Stop drifting while offline; the entity itself persists for reconnect.
  setIntent(ctx.world, eid, 0, 0);
}

/** Build a fresh, stateless survival-island GameDefinition. */
export function createSurvivalGame(): GameDefinition {
  return defineGame({
    id: "survival-island",
    components: ALL_COMPONENTS,
    systems: survivalSystems,
    commands: survivalCommands,

    onCreate(world: World): void {
      createBaseWorld(world);
    },

    onJoin(ctx: GameContext, session: SessionInfo): void {
      joinSurvivalSession(ctx, session, buildContentPayload());
    },

    onLeave(ctx: GameContext, session: SessionInfo): void {
      leaveSurvivalSession(ctx, session);
    },

    advanceOffline(world: World, context: OfflineAdvanceContext): void {
      advanceSurvivalOffline(world, context);
    },
  });
}

/**
 * Build the isolated island-town scenario GameDefinition: the default
 * survival game plus the 300-NPC town scenario, scenario components, system
 * and snapshot/save hooks (game id "survival-island-town").
 */
export function createIslandTownGame(): GameDefinition {
  return defineGame({
    id: "survival-island-town",
    components: [...ALL_COMPONENTS, ...ISLAND_TOWN_COMPONENTS],
    systems: [...survivalSystems, islandTownSystem],
    commands: survivalCommands,

    onCreate(world: World): void {
      createBaseWorld(world);
      spawnIslandTownWorld(world);
    },

    onJoin(ctx: GameContext, session: SessionInfo): void {
      joinSurvivalSession(ctx, session, buildIslandTownContentPayload());
    },

    onLeave(ctx: GameContext, session: SessionInfo): void {
      leaveSurvivalSession(ctx, session);
    },

    saveState(): unknown {
      return saveIslandTownState();
    },

    restoreState(world: World, state: unknown): void {
      restoreIslandTownState(world, state);
    },

    advanceOffline(world: World, context: OfflineAdvanceContext): void {
      advanceIslandTownOffline(world, context);
    },
  });
}

/**
 * Build the living-island scenario GameDefinition: the default survival game
 * plus local ecology, animal food web, GOAP islanders and snapshot/offline
 * hooks (game id "survival-island-life").
 */
export function createIslandLifeGame(): GameDefinition {
  return defineGame({
    id: "survival-island-life",
    components: [...ALL_COMPONENTS, ...ISLAND_LIFE_COMPONENTS],
    systems: [...survivalSystems, ...islandLifeSystems],
    commands: survivalCommands,

    onCreate(world: World): void {
      createBaseWorld(world);
      spawnIslandLifeWorld(world);
    },

    onJoin(ctx: GameContext, session: SessionInfo): void {
      joinSurvivalSession(ctx, session, buildIslandLifeContentPayload());
    },

    onLeave(ctx: GameContext, session: SessionInfo): void {
      leaveSurvivalSession(ctx, session);
    },

    saveState(): unknown {
      return saveIslandLifeState();
    },

    restoreState(world: World, state: unknown): void {
      restoreIslandLifeState(world, state);
    },

    advanceOffline(world: World, context: OfflineAdvanceContext): void {
      advanceIslandLifeOffline(world, context);
    },
  });
}

/** Default AOI radius for the active survival module instance. */
export const SURVIVAL_DEFAULT_VIEW_RADIUS =
  ISLAND_TOWN_ENABLED || ISLAND_LIFE_ENABLED ? 192 : 24;

/**
 * Shared stateless game instance; safe across multiple hosts in tests. When
 * `SURVIVAL_SCENARIO=island-town` is set at module load this is the scenario
 * game ("survival-island-town"); `SURVIVAL_SCENARIO=island-life` selects
 * "survival-island-life"; otherwise the original survival-island game.
 */
export const survivalGame: GameDefinition = ISLAND_TOWN_ENABLED
  ? createIslandTownGame()
  : ISLAND_LIFE_ENABLED
    ? createIslandLifeGame()
    : createSurvivalGame();
