import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { World, type ComponentEntry } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import {
  ActionCooldowns,
  ALL_COMPONENTS,
  BOAR_CAP_DEFAULT,
  BOAR_THREAT_KINDS,
  birthsForSeason,
  clockSystem,
  countItem,
  createEmptyInventory,
  DAY_LENGTH_TICKS,
  enemiesSystem,
  EnemyBrain,
  Equipment,
  findIsletSpawnPoint,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  ISLET_BOAR_CAP,
  ISLET_MAP,
  ISLET_RABBIT_CAP,
  ISLET_SEASON_FAUNA_BIRTHS,
  isPositionWalkable,
  Needs,
  PlayerInfo,
  RABBIT_CAP_DEFAULT,
  RABBIT_FLEE_THREAT_KINDS,
  spawnEnemy,
  Status,
  SURVIVAL_MAP,
  survivalGame,
  TILE_FOREST,
  TILE_GRASS,
  tileAtPosition,
  WOLF_HUNT_RADIUS,
  SEASON_FAUNA_BIRTHS,
  type IslandMap,
  type Vec2,
} from "../../games/survival/index.js";

interface RecordedEvent {
  name: string;
  payload?: any;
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
    worldId: "ecology-test",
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

function makeWorld(): World {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  survivalGame.onCreate?.(world);
  return world;
}

function clearWildlife(world: World, spaces?: readonly string[]): void {
  for (const kind of ["boar", "wolf", "rabbit"]) {
    for (const eid of [...world.findByKind(kind)]) {
      const transform = world.getTransform(eid);
      if (!transform || spaces === undefined || spaces.includes(transform.space)) {
        world.destroyEntity(eid);
      }
    }
  }
}

function createPlayer(world: World, x: number, y: number, space: string): number {
  const components: ComponentEntry[] = [
    [PlayerInfo, { name: "tester" }],
    [Health, { current: 100, max: 100 }],
    [
      Needs,
      { hunger: 70, maxHunger: 100, thirst: 70, maxThirst: 100 },
    ],
    [Inventory, createEmptyInventory()],
    [Equipment, { tool: null, weapon: null }],
    [Status, { cold: false, nearFire: false }],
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
  ];
  return world.createEntity("player", {
    transform: { x, y, space },
    components,
  });
}

function isLandTile(map: IslandMap, tx: number, ty: number): boolean {
  const tile = tileAtPosition(map, tx + 0.5, ty + 0.5);
  return tile === TILE_GRASS || tile === TILE_FOREST;
}

/** Adjacent horizontal pair of land tile centers (distance 1.0). */
function findAdjacentLandPair(map: IslandMap): { a: Vec2; b: Vec2 } {
  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 0; tx < map.width - 2; tx += 1) {
      if (!isLandTile(map, tx, ty) || !isLandTile(map, tx + 1, ty)) continue;
      const a = { x: tx + 0.5, y: ty + 0.5 };
      const b = { x: tx + 1.5, y: ty + 0.5 };
      if (
        isPositionWalkable(map, a.x, a.y, 0.3) &&
        isPositionWalkable(map, b.x, b.y, 0.3)
      ) {
        return { a, b };
      }
    }
  }
  throw new Error("no adjacent land pair found");
}

/** Horizontal run of three walkable land tiles; returns left/middle/right centers. */
function findLandRun3(map: IslandMap): { left: Vec2; middle: Vec2; right: Vec2 } {
  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 1; tx < map.width - 3; tx += 1) {
      if (
        !isLandTile(map, tx, ty) ||
        !isLandTile(map, tx + 1, ty) ||
        !isLandTile(map, tx + 2, ty)
      ) {
        continue;
      }
      const left = { x: tx + 0.5, y: ty + 0.5 };
      const middle = { x: tx + 1.5, y: ty + 0.5 };
      const right = { x: tx + 2.5, y: ty + 0.5 };
      if (
        isPositionWalkable(map, left.x, left.y, 0.3) &&
        isPositionWalkable(map, middle.x, middle.y, 0.3) &&
        isPositionWalkable(map, right.x, right.y, 0.3)
      ) {
        return { left, middle, right };
      }
    }
  }
  throw new Error("no land run of 3 found");
}

/** Land tile center at a distance in [minDistance, maxDistance] from `origin`. */
function findLandTileAtDistance(
  map: IslandMap,
  origin: Vec2,
  minDistance: number,
  maxDistance: number,
  avoid: Vec2[] = [],
): Vec2 {
  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 0; tx < map.width - 1; tx += 1) {
      if (!isLandTile(map, tx, ty)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionWalkable(map, x, y, 0.3)) continue;
      const d = Math.hypot(x - origin.x, y - origin.y);
      if (d < minDistance || d > maxDistance) continue;
      if (avoid.some((point) => Math.hypot(x - point.x, y - point.y) < 1.5)) continue;
      return { x, y };
    }
  }
  throw new Error("no land tile at requested distance");
}

/** Land tile center at least `minDistance` from every other prey in `space`. */
function findIsolatedPreySpot(world: World, map: IslandMap, space: string): Vec2 {
  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 0; tx < map.width - 1; tx += 1) {
      if (!isLandTile(map, tx, ty)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionWalkable(map, x, y, 0.3)) continue;
      let isolated = true;
      for (const eid of [...world.findByKind("rabbit"), ...world.findByKind("boar")]) {
        const transform = world.getTransform(eid);
        if (!transform || transform.space !== space) continue;
        if (Math.hypot(transform.x - x, transform.y - y) < 8) {
          isolated = false;
          break;
        }
      }
      if (isolated) return { x, y };
    }
  }
  throw new Error("no isolated prey spot found");
}

function stepEnemies(world: World, tick: number, events: RecordedEvent[] = []): void {
  world.setTick(tick);
  enemiesSystem(fakeContext(world, tick, events));
}

function advanceToDay(world: World, day: number): RecordedEvent[] {
  const tick = (day - 1) * DAY_LENGTH_TICKS;
  const events: RecordedEvent[] = [];
  world.setTick(tick);
  clockSystem(fakeContext(world, tick, events));
  return events;
}

function advanceOffline(world: World, toTick: number, fromTick = 0): void {
  const elapsedTicks = toTick - fromTick;
  survivalGame.advanceOffline?.(world, {
    fromTick,
    toTick,
    elapsedTicks,
    elapsedMs: elapsedTicks * 50,
    appliedMs: elapsedTicks * 50,
    tickRate: 20,
  });
}

function inSpace(world: World, kind: string, space: string): number[] {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === space);
}

function faunaEvents(events: RecordedEvent[]): RecordedEvent[] {
  return events.filter(
    (event) =>
      event.name === "rabbits-returned" || event.name === "boars-returned",
  );
}

// ---------------------------------------------------------------------------
// Predator/prey interactions
// ---------------------------------------------------------------------------

describe("survival predator/prey ecology", () => {
  it("exports the predator/prey and seasonal population tuning constants", () => {
    expect(WOLF_HUNT_RADIUS).toBe(7);
    expect(RABBIT_FLEE_THREAT_KINDS).toEqual(["player", "wolf"]);
    expect(BOAR_THREAT_KINDS).toEqual(["player", "wolf"]);
    expect(SEASON_FAUNA_BIRTHS).toEqual({
      spring: { rabbit: 2, boar: 1 },
      summer: { rabbit: 2, boar: 1 },
      autumn: { rabbit: 1, boar: 0 },
      winter: { rabbit: 0, boar: 0 },
    });
    expect(ISLET_SEASON_FAUNA_BIRTHS).toEqual({
      spring: { rabbit: 1, boar: 1 },
      summer: { rabbit: 1, boar: 1 },
      autumn: { rabbit: 1, boar: 0 },
      winter: { rabbit: 0, boar: 0 },
    });
    expect(RABBIT_CAP_DEFAULT).toBe(18);
    expect(BOAR_CAP_DEFAULT).toBe(10);
    expect(ISLET_RABBIT_CAP).toBe(9);
    expect(ISLET_BOAR_CAP).toBe(5);
    expect(birthsForSeason("default", "spring")).toEqual({ rabbit: 2, boar: 1 });
    expect(birthsForSeason("default", "winter")).toEqual({ rabbit: 0, boar: 0 });
    expect(birthsForSeason("islet", "autumn")).toEqual({ rabbit: 1, boar: 0 });
    expect(birthsForSeason("other", "summer")).toEqual({ rabbit: 2, boar: 1 });
  });

  it("wolf hunts and kills a rabbit without a player target, emits hunted and drops no meat", () => {
    const world = makeWorld();
    clearWildlife(world);
    const player = createPlayer(
      world,
      findIsletSpawnPoint().x,
      findIsletSpawnPoint().y,
      "islet",
    );
    const { a, b } = findAdjacentLandPair(SURVIVAL_MAP);
    const wolfEid = spawnEnemy(world, "wolf", a.x, a.y, "default");
    const rabbitEid = spawnEnemy(world, "rabbit", b.x, b.y, "default");
    const events: RecordedEvent[] = [];
    let lastRabbit: Vec2 = { x: b.x, y: b.y };
    let hunted: RecordedEvent | undefined;
    for (let tick = 1; tick <= 200 && !hunted; tick += 1) {
      lastRabbit = { ...world.getTransform(rabbitEid)! };
      events.length = 0;
      stepEnemies(world, tick, events);
      hunted = events.find((event) => event.name === "hunted");
    }
    expect(hunted).toBeDefined();
    expect(hunted!.payload).toEqual({
      predatorEntityId: wolfEid,
      predatorKind: "wolf",
      preyEntityId: rabbitEid,
      preyKind: "rabbit",
      x: lastRabbit.x,
      y: lastRabbit.y,
    });
    expect(world.hasEntity(rabbitEid)).toBe(false);
    expect(world.hasEntity(wolfEid)).toBe(true);
    expect(events.some((event) => event.name === "defeated")).toBe(false);
    expect(world.findByKind("corpse")).toHaveLength(0);
    expect(countItem(world.getComponent(player, Inventory)!, "raw_meat")).toBe(0);
    // The predator's attacks still emit the unchanged hit shape.
    expect(
      events.some(
        (event) =>
          event.name === "hit" &&
          event.payload?.by === wolfEid &&
          event.payload?.target === rabbitEid &&
          event.payload?.damage === 8,
      ),
    ).toBe(true);
  });

  it("wolf hunts and kills a boar without a player target, emits hunted and drops no meat", () => {
    const world = makeWorld();
    clearWildlife(world);
    const isletSpawn = findIsletSpawnPoint();
    const player = createPlayer(world, isletSpawn.x, isletSpawn.y, "islet");
    const { a, b } = findAdjacentLandPair(SURVIVAL_MAP);
    // Spawn the wolf first so it acts before the boar on each tick.
    const wolfEid = spawnEnemy(world, "wolf", a.x, a.y, "default");
    const boarEid = spawnEnemy(world, "boar", b.x, b.y, "default");
    const events: RecordedEvent[] = [];
    for (let tick = 1; tick <= 60 && world.hasEntity(boarEid); tick += 1) {
      events.length = 0;
      stepEnemies(world, tick, events);
    }
    expect(world.hasEntity(boarEid)).toBe(false);
    expect(world.hasEntity(wolfEid)).toBe(true);
    expect(events).toContainEqual({
      name: "hunted",
      payload: {
        predatorEntityId: wolfEid,
        predatorKind: "wolf",
        preyEntityId: boarEid,
        preyKind: "boar",
        x: b.x,
        y: b.y,
      },
    });
    expect(events.some((event) => event.name === "defeated")).toBe(false);
    expect(world.findByKind("corpse")).toHaveLength(0);
    expect(countItem(world.getComponent(player, Inventory)!, "raw_meat")).toBe(0);
  });

  it("wolf prioritizes a player within aggro radius over a closer prey and switches to prey when the player leaves", () => {
    const world = makeWorld();
    clearWildlife(world);
    const { a, b } = findAdjacentLandPair(SURVIVAL_MAP);
    const wolfSpot = b;
    const rabbitSpot = a; // distance 1.0 from the wolf
    const playerSpot = findLandTileAtDistance(SURVIVAL_MAP, wolfSpot, 3.0, 5.0, [
      rabbitSpot,
    ]);
    const player = createPlayer(world, playerSpot.x, playerSpot.y, "default");
    const wolfEid = spawnEnemy(world, "wolf", wolfSpot.x, wolfSpot.y, "default");
    const rabbitEid = spawnEnemy(world, "rabbit", rabbitSpot.x, rabbitSpot.y, "default");

    stepEnemies(world, 1);
    expect(world.getComponent(wolfEid, EnemyBrain)?.targetEid).toBe(player);
    expect(world.getComponent(rabbitEid, Health)?.current).toBe(10);
    expect(world.hasEntity(rabbitEid)).toBe(true);

    // Move the player well outside the wolf aggro radius (11) so the wolf hunts prey.
    const wolfPos = world.getTransform(wolfEid)!;
    const farPlayer = findLandTileAtDistance(SURVIVAL_MAP, wolfPos, 15.0, 20.0);
    world.updateTransform(player, { x: farPlayer.x, y: farPlayer.y });
    stepEnemies(world, 2);
    expect(world.getComponent(wolfEid, EnemyBrain)?.targetEid).toBe(rabbitEid);
  });

  it("boar attacks and kills a wolf, emits hunted and drops no meat", () => {
    const world = makeWorld();
    clearWildlife(world);
    const isletSpawn = findIsletSpawnPoint();
    const player = createPlayer(world, isletSpawn.x, isletSpawn.y, "islet");
    const { a, b } = findAdjacentLandPair(SURVIVAL_MAP);
    // Boar first so it acts before the wolf when both are in range.
    const boarEid = spawnEnemy(world, "boar", a.x, a.y, "default");
    const wolfEid = spawnEnemy(world, "wolf", b.x, b.y, "default");
    const events: RecordedEvent[] = [];
    for (let tick = 1; tick <= 60 && world.hasEntity(wolfEid); tick += 1) {
      events.length = 0;
      stepEnemies(world, tick, events);
    }
    expect(world.hasEntity(wolfEid)).toBe(false);
    expect(world.hasEntity(boarEid)).toBe(true);
    expect(events).toContainEqual({
      name: "hunted",
      payload: {
        predatorEntityId: boarEid,
        predatorKind: "boar",
        preyEntityId: wolfEid,
        preyKind: "wolf",
        x: b.x,
        y: b.y,
      },
    });
    expect(events.some((event) => event.name === "defeated")).toBe(false);
    expect(world.findByKind("corpse")).toHaveLength(0);
    expect(countItem(world.getComponent(player, Inventory)!, "raw_meat")).toBe(0);
    expect(world.getComponent(boarEid, Health)?.current).toBeGreaterThan(0);
  });

  it("boar targets the nearest threat among player and wolf", () => {
    const world = makeWorld();
    clearWildlife(world);
    const { a, b } = findAdjacentLandPair(SURVIVAL_MAP);
    const boarSpot = a;
    const wolfSpot = b; // distance 1.0
    const playerSpot = findLandTileAtDistance(SURVIVAL_MAP, boarSpot, 3.0, 5.0, [
      wolfSpot,
    ]);
    const player = createPlayer(world, playerSpot.x, playerSpot.y, "default");
    const boarEid = spawnEnemy(world, "boar", boarSpot.x, boarSpot.y, "default");
    const wolfEid = spawnEnemy(world, "wolf", wolfSpot.x, wolfSpot.y, "default");

    stepEnemies(world, 1);
    expect(world.getComponent(boarEid, EnemyBrain)?.targetEid).toBe(wolfEid);
    expect(world.getComponent(wolfEid, EnemyBrain)?.targetEid).toBe(player);
  });

  it("rabbit flees from a wolf but not from a boar", () => {
    const world = makeWorld();
    clearWildlife(world);
    const isletSpawn = findIsletSpawnPoint();
    createPlayer(world, isletSpawn.x, isletSpawn.y, "islet");
    const { middle, right } = findLandRun3(SURVIVAL_MAP);
    const rabbitEid = spawnEnemy(world, "rabbit", middle.x, middle.y, "default");

    // A boar next to the rabbit is not a threat: rabbit ignores it and the boar ignores the rabbit.
    const boarEid = spawnEnemy(world, "boar", right.x, right.y, "default");
    stepEnemies(world, 1);
    expect(world.getComponent(rabbitEid, EnemyBrain)?.targetEid).toBeNull();
    expect(world.getComponent(boarEid, EnemyBrain)?.targetEid).toBeNull();
    expect(world.hasEntity(rabbitEid)).toBe(true);
    expect(world.getComponent(rabbitEid, Health)?.current).toBe(10);
    world.destroyEntity(boarEid);

    // Replace the boar with a wolf: the rabbit flees away from the wolf.
    const rabbitStart = { ...world.getTransform(rabbitEid)! };
    const wolfEid = spawnEnemy(world, "wolf", rabbitStart.x + 1.0, rabbitStart.y, "default");
    stepEnemies(world, 2);
    expect(world.getComponent(rabbitEid, EnemyBrain)?.targetEid).toBe(wolfEid);
    const rabbitAfter = world.getTransform(rabbitEid)!;
    // Movement is directly away from the wolf.
    expect(rabbitAfter.x).toBeLessThan(rabbitStart.x);
    expect(Math.abs(rabbitAfter.y - rabbitStart.y)).toBeLessThan(1e-6);
    expect(world.hasEntity(rabbitEid)).toBe(true);
  });

  it("keeps predator/prey AI isolated per space", () => {
    const world = makeWorld();
    clearWildlife(world);
    const base = { x: 8.5, y: 8.5 };
    const player = createPlayer(world, base.x, base.y, "default");
    const defaultRabbit = spawnEnemy(world, "rabbit", base.x + 1, base.y, "default");
    const isletWolf = spawnEnemy(world, "wolf", base.x, base.y, "islet");
    const isletRabbit = spawnEnemy(world, "rabbit", base.x + 1, base.y, "islet");

    stepEnemies(world, 1);
    // Islet wolf ignores the same-coordinate default player and hunts its islet prey.
    expect(world.getComponent(isletWolf, EnemyBrain)?.targetEid).toBe(isletRabbit);
    // Default rabbit flees its same-space player, never the islet wolf.
    expect(world.getComponent(defaultRabbit, EnemyBrain)?.targetEid).toBe(player);
    // Islet rabbit flees the islet wolf.
    expect(world.getComponent(isletRabbit, EnemyBrain)?.targetEid).toBe(isletWolf);
    expect(world.getComponent(player, Health)?.current).toBe(100);
    expect(world.hasEntity(defaultRabbit)).toBe(true);

    // A boar in another space ignores a player standing at the same coordinates.
    for (const eid of [defaultRabbit, isletWolf, isletRabbit]) world.destroyEntity(eid);
    const isletBoar = spawnEnemy(world, "boar", base.x, base.y, "islet");
    stepEnemies(world, 2);
    expect(world.getComponent(isletBoar, EnemyBrain)?.targetEid).toBeNull();
    expect(world.getComponent(player, Health)?.current).toBe(100);
  });

  it("copes with prey destroyed mid-tick and stale EnemyBrain targets", () => {
    const world = makeWorld();
    clearWildlife(world);
    const { a, b } = findAdjacentLandPair(SURVIVAL_MAP);
    const rabbitEid = spawnEnemy(world, "rabbit", b.x, b.y, "default");
    world.setComponent(rabbitEid, Health, { current: 5, max: 10 });
    const wolf1 = spawnEnemy(world, "wolf", a.x, a.y, "default");
    const wolf2 = spawnEnemy(world, "wolf", a.x, a.y, "default");
    world.setComponent(wolf2, EnemyBrain, {
      targetEid: 999999,
      attackReadyTick: 0,
      wanderX: 0,
      wanderY: 0,
      nextWanderTick: 0,
      homeX: a.x,
      homeY: a.y,
    });
    const events: RecordedEvent[] = [];
    stepEnemies(world, 1, events);
    expect(world.hasEntity(rabbitEid)).toBe(false);
    expect(world.hasEntity(wolf1)).toBe(true);
    expect(world.hasEntity(wolf2)).toBe(true);
    expect(world.getComponent(wolf1, EnemyBrain)?.targetEid).toBeNull();
    expect(world.getComponent(wolf2, EnemyBrain)?.targetEid).toBeNull();
    const hunted = events.filter((event) => event.name === "hunted");
    expect(hunted).toHaveLength(1);
    expect(hunted[0]!.payload.predatorEntityId).toBe(wolf1);
    expect(world.getComponent(wolf2, EnemyBrain)?.homeX).toBeCloseTo(a.x, 5);
  });
});

// ---------------------------------------------------------------------------
// Seasonal births and population caps
// ---------------------------------------------------------------------------

describe("survival seasonal population growth", () => {
  it("adds seasonal births per space with caps and emits combined spawn events", () => {
    const world = makeWorld();
    clearWildlife(world);

    const expectCounts = (
      defaultRabbit: number,
      defaultBoar: number,
      isletRabbit: number,
      isletBoar: number,
    ): void => {
      expect(inSpace(world, "rabbit", "default")).toHaveLength(defaultRabbit);
      expect(inSpace(world, "boar", "default")).toHaveLength(defaultBoar);
      expect(inSpace(world, "rabbit", "islet")).toHaveLength(isletRabbit);
      expect(inSpace(world, "boar", "islet")).toHaveLength(isletBoar);
    };

    // Day 2 (spring): floor refill + births combined into one event per kind/space.
    let events = faunaEvents(advanceToDay(world, 2));
    expectCounts(10, 3, 5, 3);
    expect(events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 2, spawned: 10, space: "default" },
    });
    expect(events).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: 3, space: "default" },
    });
    expect(events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 2, spawned: 5, space: "islet" },
    });
    expect(events).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: 3, space: "islet" },
    });
    // Exactly two events per space (no duplicate floor/birth events).
    expect(events).toHaveLength(4);

    // Day 3 (summer): births add on top of floor refill for boars.
    events = faunaEvents(advanceToDay(world, 3));
    expectCounts(12, 6, 6, 4);
    expect(events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: 2, space: "default" },
    });
    expect(events).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 3, space: "default" },
    });
    expect(events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: 1, space: "islet" },
    });
    expect(events).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 1, space: "islet" },
    });

    // Day 4 (summer): boars reach the islet cap (5), rabbits keep growing.
    events = faunaEvents(advanceToDay(world, 4));
    expectCounts(14, 7, 7, 5);
    expect(events).toContainEqual({
      name: "boars-returned",
      payload: { day: 4, spawned: 1, space: "islet" },
    });

    // Day 5 (autumn): rabbits +1; autumn boar births are 0.
    events = faunaEvents(advanceToDay(world, 5));
    expectCounts(15, 7, 8, 5);
    expect(events).toEqual([
      { name: "rabbits-returned", payload: { day: 5, spawned: 1, space: "default" } },
      { name: "rabbits-returned", payload: { day: 5, spawned: 1, space: "islet" } },
    ]);

    // Day 6 (autumn): islet rabbits reach their cap (9).
    events = faunaEvents(advanceToDay(world, 6));
    expectCounts(16, 7, 9, 5);
    expect(events).toEqual([
      { name: "rabbits-returned", payload: { day: 6, spawned: 1, space: "default" } },
      { name: "rabbits-returned", payload: { day: 6, spawned: 1, space: "islet" } },
    ]);

    // Winter (days 7-8): no births and all spaces are above minimums -> no spawns.
    expect(faunaEvents(advanceToDay(world, 7))).toEqual([]);
    expectCounts(16, 7, 9, 5);
    expect(faunaEvents(advanceToDay(world, 8))).toEqual([]);
    expectCounts(16, 7, 9, 5);

    // Day 9 (spring): default rabbits cap at 18, default boars grow to 8;
    // islet populations are already at both caps so no islet events.
    events = faunaEvents(advanceToDay(world, 9));
    expectCounts(18, 8, 9, 5);
    expect(events).toEqual([
      { name: "rabbits-returned", payload: { day: 9, spawned: 2, space: "default" } },
      { name: "boars-returned", payload: { day: 9, spawned: 1, space: "default" } },
    ]);

    // Day 10 (spring): default rabbits are capped -> no rabbit event.
    events = faunaEvents(advanceToDay(world, 10));
    expectCounts(18, 9, 9, 5);
    expect(events).toEqual([
      { name: "boars-returned", payload: { day: 10, spawned: 1, space: "default" } },
    ]);

    // Day 11 (summer): default boars cap at 10; day 12 has nothing left to spawn.
    events = faunaEvents(advanceToDay(world, 11));
    expectCounts(18, 10, 9, 5);
    expect(events).toEqual([
      { name: "boars-returned", payload: { day: 11, spawned: 1, space: "default" } },
    ]);
    expect(faunaEvents(advanceToDay(world, 12))).toEqual([]);
    expectCounts(18, 10, 9, 5);
  });

  it("refills deficits and births after hunting reduces the population", () => {
    const world = makeWorld();
    clearWildlife(world);
    const isletSpawn = findIsletSpawnPoint();
    const player = createPlayer(world, isletSpawn.x, isletSpawn.y, "islet");
    advanceToDay(world, 2); // spring: default 10 rabbits, 3 boars
    expect(inSpace(world, "rabbit", "default")).toHaveLength(10);
    expect(inSpace(world, "boar", "default")).toHaveLength(3);

    // Wolf hunts one default rabbit (isolated from other prey).
    const rabbitSpot = findIsolatedPreySpot(world, SURVIVAL_MAP, "default");
    const rabbitEid = inSpace(world, "rabbit", "default")[0]!;
    world.updateTransform(rabbitEid, { x: rabbitSpot.x, y: rabbitSpot.y });
    world.setComponent(rabbitEid, Health, { current: 5, max: 10 });
    const rabbitWolf = spawnEnemy(world, "wolf", rabbitSpot.x + 0.5, rabbitSpot.y, "default");
    const huntEvents: RecordedEvent[] = [];
    stepEnemies(world, 1201, huntEvents);
    expect(world.hasEntity(rabbitEid)).toBe(false);
    expect(huntEvents.some((event) => event.name === "hunted")).toBe(true);
    world.destroyEntity(rabbitWolf);
    expect(inSpace(world, "rabbit", "default")).toHaveLength(9);

    // Wolf hunts one default boar (weakened so the wolf wins the exchange).
    const boarSpot = findIsolatedPreySpot(world, SURVIVAL_MAP, "default");
    const boarEid = inSpace(world, "boar", "default")[0]!;
    world.updateTransform(boarEid, { x: boarSpot.x, y: boarSpot.y });
    world.setComponent(boarEid, Health, { current: 8, max: 40 });
    const boarWolf = spawnEnemy(world, "wolf", boarSpot.x + 0.5, boarSpot.y, "default");
    const boarHuntEvents: RecordedEvent[] = [];
    stepEnemies(world, 1202, boarHuntEvents);
    expect(world.hasEntity(boarEid)).toBe(false);
    expect(
      boarHuntEvents.some(
        (event) => event.name === "hunted" && event.payload?.preyKind === "boar",
      ),
    ).toBe(true);
    world.destroyEntity(boarWolf);
    expect(inSpace(world, "boar", "default")).toHaveLength(2);

    // Day 3 (summer): rabbit births replace the hunted rabbit; boars floor-refill then birth.
    const events = faunaEvents(advanceToDay(world, 3));
    expect(inSpace(world, "rabbit", "default")).toHaveLength(11);
    expect(inSpace(world, "boar", "default")).toHaveLength(5);
    expect(events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: 2, space: "default" },
    });
    expect(events).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 3, space: "default" },
    });
    expect(countItem(world.getComponent(player, Inventory)!, "raw_meat")).toBe(0);
  });

  it("matches offline multi-day births and caps with online day transitions", () => {
    const makeCleanWorld = (): World => {
      const world = makeWorld();
      clearWildlife(world);
      return world;
    };

    // Mid-span day 5 (spring -> summer -> autumn) parity.
    const online5 = makeCleanWorld();
    for (let day = 2; day <= 5; day += 1) advanceToDay(online5, day);
    const offline5 = makeCleanWorld();
    advanceOffline(offline5, 4 * DAY_LENGTH_TICKS);
    for (const space of ["default", "islet"]) {
      for (const kind of ["rabbit", "boar"]) {
        const offlineTransforms = inSpace(offline5, kind, space).map((eid) =>
          offline5.getTransform(eid),
        );
        const onlineTransforms = inSpace(online5, kind, space).map((eid) =>
          online5.getTransform(eid),
        );
        expect(offlineTransforms).toEqual(onlineTransforms);
        expect(inSpace(offline5, kind, space)).toHaveLength(
          inSpace(online5, kind, space).length,
        );
      }
    }
    expect(inSpace(online5, "rabbit", "default")).toHaveLength(15);
    expect(inSpace(online5, "boar", "default")).toHaveLength(7);
    expect(inSpace(online5, "rabbit", "islet")).toHaveLength(8);
    expect(inSpace(online5, "boar", "islet")).toHaveLength(5);
    const worldEid5 = online5.findByKind("world")[0]!;
    expect(offline5.getComponent(offline5.findByKind("world")[0]!, HuntCycle)).toEqual(
      online5.getComponent(worldEid5, HuntCycle),
    );

    // Long span to day 12 (crosses winter and caps, offline early-stops at caps).
    const online12 = makeCleanWorld();
    for (let day = 2; day <= 12; day += 1) advanceToDay(online12, day);
    const offline12 = makeCleanWorld();
    advanceOffline(offline12, 11 * DAY_LENGTH_TICKS);
    for (const space of ["default", "islet"]) {
      for (const kind of ["rabbit", "boar"]) {
        expect(inSpace(offline12, kind, space)).toHaveLength(
          inSpace(online12, kind, space).length,
        );
        const offlineTransforms = inSpace(offline12, kind, space).map((eid) =>
          offline12.getTransform(eid),
        );
        const onlineTransforms = inSpace(online12, kind, space).map((eid) =>
          online12.getTransform(eid),
        );
        expect(offlineTransforms).toEqual(onlineTransforms);
      }
    }
    expect(inSpace(online12, "rabbit", "default")).toHaveLength(RABBIT_CAP_DEFAULT);
    expect(inSpace(online12, "boar", "default")).toHaveLength(BOAR_CAP_DEFAULT);
    expect(inSpace(online12, "rabbit", "islet")).toHaveLength(ISLET_RABBIT_CAP);
    expect(inSpace(online12, "boar", "islet")).toHaveLength(ISLET_BOAR_CAP);
    const worldEid12 = online12.findByKind("world")[0]!;
    expect(offline12.getComponent(offline12.findByKind("world")[0]!, HuntCycle)).toEqual(
      online12.getComponent(worldEid12, HuntCycle),
    );
    expect(online12.getComponent(worldEid12, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 12,
      lastBoarDay: 12,
    });
    // Offline span matches a second identical offline run.
    const offline12b = makeCleanWorld();
    advanceOffline(offline12b, 11 * DAY_LENGTH_TICKS);
    expect(inSpace(offline12b, "rabbit", "default")).toEqual(
      inSpace(offline12, "rabbit", "default"),
    );
    expect(inSpace(offline12b, "boar", "default")).toEqual(
      inSpace(offline12, "boar", "default"),
    );
    expect(ISLET_MAP.width).toBe(32);
  });
});
