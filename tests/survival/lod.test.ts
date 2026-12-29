import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Vec2 } from "../../games/survival/map.js";
import type { ComponentType } from "../../src/core/component.js";
import type { GameContext } from "../../src/game/definition.js";
import type { World, ComponentEntry } from "../../src/core/world.js";

type SurvivalModule = typeof import("../../games/survival/index.js");

const ENV_KEYS = [
  "SURVIVAL_WORLD_SCALE",
  "SURVIVAL_MAP_SEED",
  "SURVIVAL_ISLET_SEED",
  "SURVIVAL_ACTIVE_RADIUS",
  "SURVIVAL_LOD_SECTOR",
  "SURVIVAL_LOD_RADIUS",
  "SURVIVAL_LOD_LINGER_TICKS",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];
type EnvOverrides = Partial<Record<EnvKey, string>>;

function clearSurvivalEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

async function loadSurvival(
  env: EnvOverrides = {},
): Promise<{ S: SurvivalModule; WorldCtor: typeof World }> {
  vi.resetModules();
  vi.unstubAllEnvs();
  clearSurvivalEnv();
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) vi.stubEnv(key, value);
  }
  const S = await import("../../games/survival/index.js");
  const { World: WorldCtor } = await import("../../src/core/world.js");
  return { S, WorldCtor };
}

interface RecordedEvent {
  name: string;
  payload?: unknown;
}

function fakeContext(
  world: World,
  tick: number,
  events: RecordedEvent[] = [],
): GameContext {
  return {
    world,
    tick,
    dtMs: 50,
    tickRate: 20,
    worldId: "lod-test",
    listSessions: () => [],
    getSession: () => undefined,
    bindEntity: () => {},
    unbindEntity: () => {},
    emitTo: (_sessionId, name, payload) => {
      events.push({ name, payload });
    },
    emitAll: (name, payload) => {
      events.push({ name, payload });
    },
  };
}

function makeWorld(S: SurvivalModule, WorldCtor: typeof World): World {
  const world = new WorldCtor();
  for (const component of S.ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  return world;
}

function createPlayer(
  S: SurvivalModule,
  world: World,
  x: number,
  y: number,
  space: string,
): number {
  const components: ComponentEntry[] = [
    [S.PlayerInfo, { name: "tester" }],
    [S.Health, { current: 100, max: 100 }],
    [S.Needs, { hunger: 70, maxHunger: 100, thirst: 70, maxThirst: 100 }],
    [S.Inventory, S.createEmptyInventory()],
    [S.Equipment, { tool: null, weapon: null }],
    [S.Status, { cold: false, nearFire: false }],
    [S.Intent, { dx: 0, dy: 0 }],
    [
      S.ActionCooldowns,
      {
        attackReadyTick: 0,
        drinkReadyTick: 0,
        gatherReadyTick: 0,
        portalReadyTick: 0,
        fishReadyTick: 0,
      },
    ],
  ];
  return world.createEntity("player", {
    transform: { x, y, space },
    components,
  });
}

function findInteriorLandPoint(
  S: SurvivalModule,
  map: import("../../games/survival/map.js").IslandMap,
): Vec2 {
  for (let ty = 2; ty < map.height - 2; ty += 1) {
    for (let tx = 2; tx < map.width - 2; tx += 1) {
      let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const tile = S.tileAt(map, tx + dx, ty + dy);
          if (tile !== S.TILE_GRASS && tile !== S.TILE_FOREST) {
            ok = false;
            break;
          }
        }
      }
      if (ok) return { x: tx + 0.5, y: ty + 0.5 };
    }
  }
  throw new Error("no interior land point found");
}

/** A center point with grass/forest in a wide radius so creatures can move. */
function findOpenLandPoint(
  S: SurvivalModule,
  map: import("../../games/survival/map.js").IslandMap,
  radius = 4,
): Vec2 {
  for (let ty = radius + 2; ty < map.height - radius - 2; ty += 1) {
    for (let tx = radius + 2; tx < map.width - radius - 2; tx += 1) {
      let ok = true;
      for (let dy = -radius; dy <= radius && ok; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const tile = S.tileAt(map, tx + dx, ty + dy);
          if (tile !== S.TILE_GRASS && tile !== S.TILE_FOREST) {
            ok = false;
            break;
          }
        }
      }
      if (ok) return { x: tx + 0.5, y: ty + 0.5 };
    }
  }
  return findInteriorLandPoint(S, map);
}

function stepEnemies(
  S: SurvivalModule,
  world: World,
  tick: number,
  events: RecordedEvent[] = [],
): void {
  world.setTick(tick);
  S.enemiesSystem(fakeContext(world, tick, events));
}

beforeEach(() => {
  clearSurvivalEnv();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  clearSurvivalEnv();
});

describe("sector LOD configuration", () => {
  it("defaults to disabled and resolves sector/radius/linger env values", async () => {
    const defaults = await loadSurvival();
    expect(defaults.S.LOD_SECTOR_SIZE).toBe(Infinity);
    expect(defaults.S.LOD_RADIUS).toBe(64);
    expect(defaults.S.LOD_LINGER_TICKS).toBe(40);
    expect(defaults.S.SURVIVAL_LOD_ENABLED).toBe(false);

    const configured = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "16",
      SURVIVAL_LOD_RADIUS: "24",
      SURVIVAL_LOD_LINGER_TICKS: "5",
    });
    expect(configured.S.LOD_SECTOR_SIZE).toBe(16);
    expect(configured.S.LOD_RADIUS).toBe(24);
    expect(configured.S.LOD_LINGER_TICKS).toBe(5);
    expect(configured.S.SURVIVAL_LOD_ENABLED).toBe(true);

    // LOD radius defaults to ACTIVE_RADIUS when finite.
    const derived = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "20",
      SURVIVAL_ACTIVE_RADIUS: "12",
    });
    expect(derived.S.LOD_RADIUS).toBe(12);
  });

  it("rejects invalid LOD env values at module load", async () => {
    const cases: Array<[EnvKey, string[], RegExp]> = [
      [
        "SURVIVAL_LOD_SECTOR",
        ["abc", "", " ", "0", "-1", "NaN", "Infinity"],
        /Invalid SURVIVAL_LOD_SECTOR/,
      ],
      [
        "SURVIVAL_LOD_RADIUS",
        ["abc", "", " ", "0", "-2", "NaN", "Infinity"],
        /Invalid SURVIVAL_LOD_RADIUS/,
      ],
      [
        "SURVIVAL_LOD_LINGER_TICKS",
        ["abc", "", " ", "-1", "1.5", "NaN", "Infinity"],
        /Invalid SURVIVAL_LOD_LINGER_TICKS/,
      ],
    ];
    for (const [key, values, pattern] of cases) {
      for (const bad of values) {
        vi.resetModules();
        vi.unstubAllEnvs();
        clearSurvivalEnv();
        vi.stubEnv(key, bad);
        await expect(
          import("../../games/survival/map.js"),
          `${key}=${JSON.stringify(bad)}`,
        ).rejects.toThrow(pattern);
      }
    }
  });
});

describe("wildlife sector LOD", () => {
  it("keeps far creatures dormant and activates creatures in player-covered sectors", async () => {
    const { S, WorldCtor } = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "16",
      SURVIVAL_LOD_RADIUS: "8",
      SURVIVAL_LOD_LINGER_TICKS: "0",
    });
    const world = makeWorld(S, WorldCtor);
    const defaultPoint = findOpenLandPoint(S, S.SURVIVAL_MAP);
    // Player sector at (20,20) with sector size 16 is (1,1); a creature at
    // (18,18) is inside the active sector and within radius; a creature at
    // (44,44) is far in sector (2,2).
    const player = createPlayer(S, world, 20.5, 20.5, S.DEFAULT_SPACE);
    const nearBoar = S.spawnEnemy(world, "boar", 22, 20.5, S.DEFAULT_SPACE);
    const farBoar = S.spawnEnemy(world, "boar", 44.5, 44.5, S.DEFAULT_SPACE);
    const farRabbit = S.spawnEnemy(world, "rabbit", 44.5, 44.5, S.DEFAULT_SPACE);
    const farBrainBefore = { ...world.getComponent(farBoar, S.EnemyBrain)! };
    const farRabbitBrainBefore = { ...world.getComponent(farRabbit, S.EnemyBrain)! };

    stepEnemies(S, world, 1);
    // Near boar chases the player and updates its brain.
    expect(world.getComponent(nearBoar, S.EnemyBrain)?.targetEid).toBe(player);
    expect(world.getTransform(nearBoar)).not.toMatchObject({ x: 22, y: 20.5 });
    // Far creatures stay dormant (position/brain untouched, still in world).
    expect(world.getTransform(farBoar)).toMatchObject({ x: 44.5, y: 44.5 });
    expect(world.getTransform(farRabbit)).toMatchObject({ x: 44.5, y: 44.5 });
    expect(world.getComponent(farBoar, S.EnemyBrain)).toEqual(farBrainBefore);
    expect(world.getComponent(farRabbit, S.EnemyBrain)).toEqual(farRabbitBrainBefore);
    expect(world.hasEntity(farBoar)).toBe(true);
    expect(world.entityCount()).toBeGreaterThanOrEqual(4);
    expect(defaultPoint).toBeDefined();

    const stats = S.getSurvivalLodStats(world);
    expect(stats.enabled).toBe(true);
    expect(stats.spaces[S.DEFAULT_SPACE]?.activeSectorCount).toBeGreaterThan(0);
    expect(stats.spaces[S.DEFAULT_SPACE]?.tick).toBe(1);
    // Space with no living players has no active sectors.
    expect(stats.spaces[S.ISLET_SPACE]?.activeSectorCount).toBe(0);
  });

  it("uses sector granularity: a same-sector creature beyond exact radius is still active", async () => {
    const { S, WorldCtor } = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "64",
      SURVIVAL_LOD_RADIUS: "4",
      SURVIVAL_LOD_LINGER_TICKS: "0",
    });
    const world = makeWorld(S, WorldCtor);
    // sectorSize 64 makes the whole 64x64 map sector (0,0): player and boar are
    // in the same active sector even though their distance (5) exceeds the
    // exact active radius (4), so coarse sector LOD still activates.
    const base = findOpenLandPoint(S, S.SURVIVAL_MAP, 6);
    createPlayer(S, world, base.x, base.y, S.DEFAULT_SPACE);
    const boar = S.spawnEnemy(world, "boar", base.x + 5, base.y, S.DEFAULT_SPACE);
    stepEnemies(S, world, 1);
    expect(world.getTransform(boar)).not.toMatchObject({ x: base.x + 5, y: base.y });
  });

  it("applies linger hysteresis so border creatures do not thrash after players leave", async () => {
    const { S, WorldCtor } = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "16",
      SURVIVAL_LOD_RADIUS: "8",
      SURVIVAL_LOD_LINGER_TICKS: "3",
    });
    const world = makeWorld(S, WorldCtor);
    const player = createPlayer(S, world, 20, 20, S.DEFAULT_SPACE);
    // Boar in adjacent sector (2,1) [32,48) not touched by radius 8 at x=20.
    const boar = S.spawnEnemy(world, "rabbit", 36, 20, S.DEFAULT_SPACE);

    stepEnemies(S, world, 1);
    expect(world.getComponent(boar, S.EnemyBrain)).toBeDefined();
    const dormantBrain = { ...world.getComponent(boar, S.EnemyBrain)! };
    const dormantPos = { ...world.getTransform(boar)! };
    // Still dormant while player's circle does not touch sector (2,1).
    stepEnemies(S, world, 2);
    expect(world.getTransform(boar)).toEqual(dormantPos);
    expect(world.getComponent(boar, S.EnemyBrain)).toEqual(dormantBrain);

    // Move player into touching distance so sector (2,1) becomes active.
    world.updateTransform(player, { x: 27, y: 20 });
    stepEnemies(S, world, 3);
    expect(
      S.getSurvivalLodStats(world).spaces[S.DEFAULT_SPACE]?.activeSectorCount,
    ).toBeGreaterThanOrEqual(2);
    expect(world.getTransform(boar)).not.toEqual(dormantPos);

    // Player teleports away; the sector lingers through tick 3+3=6, then sleeps.
    world.updateTransform(player, { x: 5, y: 5 });
    const beforeLinger = { ...world.getTransform(boar)! };
    stepEnemies(S, world, 4);
    expect(world.getComponent(boar, S.EnemyBrain)).toBeDefined();
    expect(world.getTransform(boar)).not.toEqual(beforeLinger);
    stepEnemies(S, world, 6);
    expect(world.getTransform(boar)).not.toEqual(beforeLinger);
    const asleepPos = { ...world.getTransform(boar)! };
    const asleepBrain = { ...world.getComponent(boar, S.EnemyBrain)! };
    stepEnemies(S, world, 7);
    expect(world.getTransform(boar)).toEqual(asleepPos);
    expect(world.getComponent(boar, S.EnemyBrain)).toEqual(asleepBrain);
    expect(S.getSurvivalLodStats(world).spaces[S.DEFAULT_SPACE]?.activeSectorCount).toBe(1);
  });

  it("respects multiple spaces and ignores dead players as activity foci", async () => {
    const { S, WorldCtor } = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "16",
      SURVIVAL_LOD_RADIUS: "8",
      SURVIVAL_LOD_LINGER_TICKS: "0",
    });
    const isletPoint = findOpenLandPoint(S, S.ISLET_MAP);
    {
      const world = makeWorld(S, WorldCtor);
      // Player on islet; default-space creature same coordinates stays asleep.
      createPlayer(S, world, isletPoint.x, isletPoint.y, S.ISLET_SPACE);
      const boar = S.spawnEnemy(world, "boar", isletPoint.x, isletPoint.y, S.DEFAULT_SPACE);
      const before = { ...world.getTransform(boar)! };
      stepEnemies(S, world, 1);
      expect(world.getTransform(boar)).toEqual(before);
      const stats = S.getSurvivalLodStats(world);
      expect(stats.spaces[S.DEFAULT_SPACE]?.activeSectorCount).toBe(0);
      expect(stats.spaces[S.ISLET_SPACE]?.activeSectorCount).toBeGreaterThan(0);
    }
    {
      const world = makeWorld(S, WorldCtor);
      const deadPlayer = createPlayer(S, world, 20, 20, S.DEFAULT_SPACE);
      world.setComponent(deadPlayer, S.Dead, { respawnAtTick: 9999 });
      const boar = S.spawnEnemy(world, "boar", 22, 20, S.DEFAULT_SPACE);
      const before = { ...world.getTransform(boar)! };
      stepEnemies(S, world, 1);
      expect(world.getTransform(boar)).toEqual(before);
      expect(
        S.getSurvivalLodStats(world).spaces[S.DEFAULT_SPACE]?.activeSectorCount,
      ).toBe(0);
    }
  });

  it("takes precedence over exact active radius and still honors linger", async () => {
    const { S, WorldCtor } = await loadSurvival({
      SURVIVAL_ACTIVE_RADIUS: "8",
      SURVIVAL_LOD_SECTOR: "16",
      SURVIVAL_LOD_LINGER_TICKS: "5",
    });
    expect(S.LOD_RADIUS).toBe(8);
    const world = makeWorld(S, WorldCtor);
    const player = createPlayer(S, world, 20, 20, S.DEFAULT_SPACE);
    const rabbit = S.spawnEnemy(world, "rabbit", 22, 20, S.DEFAULT_SPACE);
    stepEnemies(S, world, 1);
    expect(world.getTransform(rabbit)).not.toMatchObject({ x: 22, y: 20 });

    // Player moves far away; exact ACTIVE_RADIUS alone would sleep immediately
    // on tick 2, but sector linger keeps the rabbit active through tick 6.
    world.updateTransform(player, { x: 58, y: 58 });
    const before = { ...world.getTransform(rabbit)! };
    stepEnemies(S, world, 2);
    expect(world.getTransform(rabbit)).not.toEqual(before);
    stepEnemies(S, world, 6);
    const after6 = { ...world.getTransform(rabbit)! };
    stepEnemies(S, world, 7);
    expect(world.getTransform(rabbit)).toEqual(after6);
  });

  it("is deterministic across worlds and does not persist activity flags across snapshot restore", async () => {
    const { S, WorldCtor } = await loadSurvival({
      SURVIVAL_LOD_SECTOR: "16",
      SURVIVAL_LOD_RADIUS: "8",
      SURVIVAL_LOD_LINGER_TICKS: "4",
    });
    const { serializeWorld } = await import("../../src/persistence/snapshot.js");
    const { restoreWorld } = await import("../../src/persistence/snapshot.js");

    const build = (): { world: World; player: number } => {
      const world = makeWorld(S, WorldCtor);
      const player = createPlayer(S, world, 20, 20, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "boar", 22, 20, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "rabbit", 22, 18, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "wolf", 44, 44, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "rabbit", 44, 42, S.DEFAULT_SPACE);
      return { world, player };
    };
    const a = build();
    const b = build();
    const eventsA: RecordedEvent[] = [];
    const eventsB: RecordedEvent[] = [];
    for (let tick = 1; tick <= 12; tick += 1) {
      if (tick === 5) {
        a.world.updateTransform(a.player, { x: 6, y: 6 });
        b.world.updateTransform(b.player, { x: 6, y: 6 });
      }
      stepEnemies(S, a.world, tick, eventsA);
      stepEnemies(S, b.world, tick, eventsB);
    }
    expect(eventsA).toEqual(eventsB);
    expect(S.getSurvivalLodStats(a.world)).toEqual(S.getSurvivalLodStats(b.world));
    const ids = a.world.entityIds();
    expect(b.world.entityIds()).toEqual(ids);
    for (const eid of ids) {
      expect(b.world.getTransform(eid)).toEqual(a.world.getTransform(eid));
      expect(b.world.getComponent(eid, S.EnemyBrain)).toEqual(
        a.world.getComponent(eid, S.EnemyBrain),
      );
      expect(b.world.getComponent(eid, S.Health)).toEqual(
        a.world.getComponent(eid, S.Health),
      );
    }

    // Snapshot the deterministic world and restore into a fresh World. Active
    // flags are transient (WeakMap runtime, not components): the restored world
    // has no stale sector state and re-derives activity from player positions.
    const snapshot = serializeWorld(a.world, { worldId: "lod-world", gameId: S.survivalGame.id });
    const restored = makeWorld(S, WorldCtor);
    restoreWorld(restored, snapshot);
    expect(S.getSurvivalLodStats(restored).spaces).toEqual({});
    expect(restored.findByKind("player")).toHaveLength(1);
    // Player is at (6,6); far wolf/rabbit at 44,44 must stay asleep, while any
    // near creature in an active sector resumes; first tick must not throw.
    const farBoar = restored.findByKind("wolf")[0]!;
    const farPos = { ...restored.getTransform(farBoar)! };
    restored.setTick(13);
    S.enemiesSystem(fakeContext(restored, 13));
    expect(restored.getTransform(farBoar)).toEqual(farPos);
    expect(S.getSurvivalLodStats(restored).spaces[S.DEFAULT_SPACE]?.tick).toBe(13);
    // Snapshot does not contain any LOD component/state.
    expect(snapshot.entities.every((entity) => !JSON.stringify(entity).includes("Lod"))).toBe(true);

    // Offline evolution does not run systems or create transient LOD state.
    const offlineRestored = makeWorld(S, WorldCtor);
    restoreWorld(offlineRestored, snapshot);
    offlineRestored.setTick(120);
    S.advanceSurvivalOffline(offlineRestored, {
      fromTick: 12,
      toTick: 120,
      elapsedTicks: 108,
      elapsedMs: 5400,
      appliedMs: 5400,
      tickRate: 20,
    });
    expect(S.getSurvivalLodStats(offlineRestored).spaces).toEqual({});
  });
});
