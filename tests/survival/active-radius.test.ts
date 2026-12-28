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
    worldId: "active-radius-test",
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
  options: { dead?: boolean } = {},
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
  if (options.dead) components.push([S.Dead, { respawnAtTick: 999 }]);
  return world.createEntity("player", {
    transform: { x, y, space },
    components,
  });
}

/** Center of a 3x3 block of grass/forest tiles so short moves always succeed. */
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

function findFarInteriorLandPoint(
  S: SurvivalModule,
  map: import("../../games/survival/map.js").IslandMap,
  origin: Vec2,
  minDistance: number,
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
      if (!ok) continue;
      const point = { x: tx + 0.5, y: ty + 0.5 };
      if (Math.hypot(point.x - origin.x, point.y - origin.y) >= minDistance) {
        return point;
      }
    }
  }
  throw new Error("no far interior land point found");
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

describe("SURVIVAL_ACTIVE_RADIUS configuration", () => {
  it("defaults to Infinity (disabled) and parses a valid positive radius", async () => {
    const defaults = await loadSurvival();
    expect(defaults.S.ACTIVE_RADIUS).toBe(Infinity);

    const enabled = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "24" });
    expect(enabled.S.ACTIVE_RADIUS).toBe(24);

    const fractional = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "0.5" });
    expect(fractional.S.ACTIVE_RADIUS).toBe(0.5);
  });

  it("rejects invalid SURVIVAL_ACTIVE_RADIUS values at module load", async () => {
    for (const bad of [
      "abc",
      "",
      " ",
      "0",
      "0.0",
      "-1",
      "-0.5",
      "NaN",
      "Infinity",
      "-Infinity",
      "1.5x",
    ]) {
      vi.resetModules();
      vi.unstubAllEnvs();
      clearSurvivalEnv();
      vi.stubEnv("SURVIVAL_ACTIVE_RADIUS", bad);
      await expect(
        import("../../games/survival/map.js"),
        `radius ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_ACTIVE_RADIUS/);
    }
  });

  it("when disabled (default), distant wildlife still moves and updates its brain", async () => {
    const { S, WorldCtor } = await loadSurvival();
    const world = makeWorld(S, WorldCtor);
    const creaturePos = findInteriorLandPoint(S, S.SURVIVAL_MAP);
    const playerPos = findFarInteriorLandPoint(
      S,
      S.SURVIVAL_MAP,
      creaturePos,
      12,
    );
    createPlayer(S, world, playerPos.x, playerPos.y, S.DEFAULT_SPACE);
    const boar = S.spawnEnemy(world, "boar", creaturePos.x, creaturePos.y, S.DEFAULT_SPACE);
    const beforeBrain = world.getComponent(boar, S.EnemyBrain);

    stepEnemies(S, world, 1);

    const after = world.getTransform(boar)!;
    expect(after.x !== creaturePos.x || after.y !== creaturePos.y).toBe(true);
    const afterBrain = world.getComponent(boar, S.EnemyBrain)!;
    expect(afterBrain.nextWanderTick).toBe(1 + S.ENEMY_DEFS.boar.wanderIntervalTicks);
    expect(afterBrain).not.toEqual(beforeBrain);
  });
});

describe("wildlife active-radius dormancy", () => {
  it("skips far wildlife entirely (no movement, attack or brain mutation)", async () => {
    const { S, WorldCtor } = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "8" });
    const world = makeWorld(S, WorldCtor);
    const creaturePos = findInteriorLandPoint(S, S.SURVIVAL_MAP);
    const playerPos = findFarInteriorLandPoint(S, S.SURVIVAL_MAP, creaturePos, 12);

    const player = createPlayer(S, world, playerPos.x, playerPos.y, S.DEFAULT_SPACE);
    const boar = S.spawnEnemy(world, "boar", creaturePos.x, creaturePos.y, S.DEFAULT_SPACE);
    const rabbit = S.spawnEnemy(world, "rabbit", creaturePos.x, creaturePos.y, S.DEFAULT_SPACE);
    const sentinelBrain = {
      targetEid: null,
      attackReadyTick: 7,
      wanderX: 0.5,
      wanderY: -0.5,
      nextWanderTick: 0,
      homeX: creaturePos.x,
      homeY: creaturePos.y,
    };
    world.setComponent(boar, S.EnemyBrain, { ...sentinelBrain });
    world.setComponent(rabbit, S.EnemyBrain, { ...sentinelBrain });

    const events: RecordedEvent[] = [];
    stepEnemies(S, world, 20, events);

    expect(world.getTransform(boar)).toMatchObject(creaturePos);
    expect(world.getTransform(rabbit)).toMatchObject(creaturePos);
    expect(world.getComponent(boar, S.EnemyBrain)).toEqual(sentinelBrain);
    expect(world.getComponent(rabbit, S.EnemyBrain)).toEqual(sentinelBrain);
    expect(world.getComponent(player, S.Health)).toMatchObject({ current: 100 });
    expect(events).toHaveLength(0);
  });

  it("activates creatures within radius: boars chase/attack and rabbits flee", async () => {
    const { S, WorldCtor } = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "8" });
    const center = findInteriorLandPoint(S, S.SURVIVAL_MAP);

    // Boar within active radius but outside attack range chases the player.
    {
      const world = makeWorld(S, WorldCtor);
      const player = createPlayer(S, world, center.x, center.y, S.DEFAULT_SPACE);
      const boar = S.spawnEnemy(
        world,
        "boar",
        center.x + 2,
        center.y,
        S.DEFAULT_SPACE,
      );
      const startDistance = 2;
      stepEnemies(S, world, 1);
      const moved = world.getTransform(boar)!;
      const newDistance = Math.hypot(moved.x - center.x, moved.y - center.y);
      expect(newDistance).toBeLessThan(startDistance);
      expect(newDistance).toBeCloseTo(
        startDistance - S.ENEMY_DEFS.boar.speed * 0.05,
        5,
      );
      expect(world.getComponent(boar, S.EnemyBrain)?.targetEid).toBe(player);
    }

    // Boar in attack range deals damage and emits hit.
    {
      const world = makeWorld(S, WorldCtor);
      const player = createPlayer(S, world, center.x, center.y, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "boar", center.x + 1, center.y, S.DEFAULT_SPACE);
      const events: RecordedEvent[] = [];
      stepEnemies(S, world, 1, events);
      expect(world.getComponent(player, S.Health)?.current).toBe(100 - S.ENEMY_DEFS.boar.damage);
      expect(events.some((event) => event.name === "hit")).toBe(true);
    }

    // Rabbit within active radius flees the player.
    {
      const world = makeWorld(S, WorldCtor);
      const player = createPlayer(S, world, center.x, center.y, S.DEFAULT_SPACE);
      const rabbit = S.spawnEnemy(
        world,
        "rabbit",
        center.x + 2,
        center.y,
        S.DEFAULT_SPACE,
      );
      const startDistance = 2;
      stepEnemies(S, world, 1);
      const moved = world.getTransform(rabbit)!;
      const newDistance = Math.hypot(moved.x - center.x, moved.y - center.y);
      expect(newDistance).toBeGreaterThan(startDistance);
      expect(newDistance).toBeCloseTo(
        startDistance + S.RABBIT_SPEED * 0.05,
        5,
      );
      expect(world.getComponent(rabbit, S.EnemyBrain)?.targetEid).toBe(player);
    }
  });

  it("activates a sleeping creature on the tick a living player moves into radius", async () => {
    const { S, WorldCtor } = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "8" });
    const world = makeWorld(S, WorldCtor);
    const creaturePos = findInteriorLandPoint(S, S.SURVIVAL_MAP);
    const farPos = findFarInteriorLandPoint(S, S.SURVIVAL_MAP, creaturePos, 12);
    const player = createPlayer(S, world, farPos.x, farPos.y, S.DEFAULT_SPACE);
    const boar = S.spawnEnemy(world, "boar", creaturePos.x, creaturePos.y, S.DEFAULT_SPACE);
    const sleepingBrain = world.getComponent(boar, S.EnemyBrain);

    stepEnemies(S, world, 1);
    expect(world.getTransform(boar)).toMatchObject(creaturePos);
    expect(world.getComponent(boar, S.EnemyBrain)).toEqual(sleepingBrain);

    world.updateTransform(player, { x: creaturePos.x + 2, y: creaturePos.y });
    stepEnemies(S, world, 2);
    const moved = world.getTransform(boar)!;
    expect(moved.x).toBeGreaterThan(creaturePos.x);
    expect(world.getComponent(boar, S.EnemyBrain)?.targetEid).toBe(player);
  });

  it("does not activate across spaces or without living players, and ignores dead players", async () => {
    const { S, WorldCtor } = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "8" });
    const defaultPos = findInteriorLandPoint(S, S.SURVIVAL_MAP);
    const isletPos = findInteriorLandPoint(S, S.ISLET_MAP);

    // Player in another space at the same coordinates: default creatures sleep.
    {
      const world = makeWorld(S, WorldCtor);
      createPlayer(S, world, defaultPos.x, defaultPos.y, S.ISLET_SPACE);
      const boar = S.spawnEnemy(
        world,
        "boar",
        defaultPos.x,
        defaultPos.y,
        S.DEFAULT_SPACE,
      );
      const rabbit = S.spawnEnemy(
        world,
        "rabbit",
        defaultPos.x,
        defaultPos.y,
        S.DEFAULT_SPACE,
      );
      const brain = {
        targetEid: null,
        attackReadyTick: 0,
        wanderX: 0,
        wanderY: 0,
        nextWanderTick: 0,
        homeX: defaultPos.x,
        homeY: defaultPos.y,
      };
      world.setComponent(boar, S.EnemyBrain, { ...brain });
      world.setComponent(rabbit, S.EnemyBrain, { ...brain });
      stepEnemies(S, world, 10);
      expect(world.getTransform(boar)).toMatchObject(defaultPos);
      expect(world.getTransform(rabbit)).toMatchObject(defaultPos);
      expect(world.getComponent(boar, S.EnemyBrain)).toEqual(brain);
      expect(world.getComponent(rabbit, S.EnemyBrain)).toEqual(brain);
    }

    // Player in default space: islet creatures all sleep (no living players there).
    {
      const world = makeWorld(S, WorldCtor);
      createPlayer(S, world, defaultPos.x, defaultPos.y, S.DEFAULT_SPACE);
      const creatures = [
        S.spawnEnemy(world, "boar", isletPos.x, isletPos.y, S.ISLET_SPACE),
        S.spawnEnemy(world, "rabbit", isletPos.x, isletPos.y, S.ISLET_SPACE),
        S.spawnEnemy(world, "wolf", isletPos.x, isletPos.y, S.ISLET_SPACE),
      ];
      const brains = creatures.map((eid) => world.getComponent(eid, S.EnemyBrain));
      stepEnemies(S, world, 10);
      creatures.forEach((eid, index) => {
        expect(world.getTransform(eid)).toMatchObject(isletPos);
        expect(world.getComponent(eid, S.EnemyBrain)).toEqual(brains[index]);
      });
    }

    // Only living players count: a nearby dead player does not activate.
    {
      const world = makeWorld(S, WorldCtor);
      createPlayer(S, world, defaultPos.x, defaultPos.y, S.DEFAULT_SPACE, {
        dead: true,
      });
      const boar = S.spawnEnemy(
        world,
        "boar",
        defaultPos.x + 1,
        defaultPos.y,
        S.DEFAULT_SPACE,
      );
      const before = world.getTransform(boar);
      stepEnemies(S, world, 10);
      expect(world.getTransform(boar)).toMatchObject(before!);
    }

    // No players anywhere: every creature sleeps.
    {
      const world = makeWorld(S, WorldCtor);
      const boar = S.spawnEnemy(
        world,
        "boar",
        defaultPos.x + 1,
        defaultPos.y,
        S.DEFAULT_SPACE,
      );
      const rabbit = S.spawnEnemy(
        world,
        "rabbit",
        defaultPos.x + 1,
        defaultPos.y,
        S.DEFAULT_SPACE,
      );
      const beforeBoarBrain = {
        targetEid: null,
        attackReadyTick: 0,
        wanderX: 0.25,
        wanderY: 0.75,
        nextWanderTick: 0,
        homeX: defaultPos.x + 1,
        homeY: defaultPos.y,
      };
      const beforeRabbitBrain = { ...beforeBoarBrain };
      world.setComponent(boar, S.EnemyBrain, beforeBoarBrain);
      world.setComponent(rabbit, S.EnemyBrain, beforeRabbitBrain);
      stepEnemies(S, world, 30);
      expect(world.getTransform(boar)).toMatchObject({
        x: defaultPos.x + 1,
        y: defaultPos.y,
      });
      expect(world.getTransform(rabbit)).toMatchObject({
        x: defaultPos.x + 1,
        y: defaultPos.y,
      });
      expect(world.getComponent(boar, S.EnemyBrain)).toEqual(beforeBoarBrain);
      expect(world.getComponent(rabbit, S.EnemyBrain)).toEqual(beforeRabbitBrain);
    }
  });

  it("is deterministic across identical worlds and ticks", async () => {
    const { S, WorldCtor } = await loadSurvival({ SURVIVAL_ACTIVE_RADIUS: "8" });
    const center = findInteriorLandPoint(S, S.SURVIVAL_MAP);

    const build = (): { world: World; player: number } => {
      const world = makeWorld(S, WorldCtor);
      const player = createPlayer(S, world, center.x, center.y, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "boar", center.x + 1.5, center.y, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "rabbit", center.x - 2, center.y, S.DEFAULT_SPACE);
      S.spawnEnemy(world, "wolf", center.x, center.y + 2, S.DEFAULT_SPACE);
      return { world, player };
    };

    const a = build();
    const b = build();
    const eventsA: RecordedEvent[] = [];
    const eventsB: RecordedEvent[] = [];
    for (let tick = 1; tick <= 30; tick += 1) {
      stepEnemies(S, a.world, tick, eventsA);
      stepEnemies(S, b.world, tick, eventsB);
    }

    expect(eventsA).toEqual(eventsB);
    expect(a.world.getComponent(a.player, S.Health)).toEqual(
      b.world.getComponent(b.player, S.Health),
    );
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
  });
});
