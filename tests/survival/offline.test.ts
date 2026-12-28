import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { ComponentType } from "../../src/core/component.js";
import { World, type ComponentEntry } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  ALL_COMPONENTS,
  BOAR_MIN_PER_DAY,
  Campfire,
  CAMPFIRE_MAX_FUEL_TICKS,
  Corpse,
  createEmptyInventory,
  createSurvivalGame,
  cropGrowthGain,
  Crop,
  CROP_MATURE_GROWTH,
  cropsSystem,
  DAY_LENGTH_TICKS,
  Dead,
  Equipment,
  Health,
  HuntCycle,
  integrateCropGrowth,
  Intent,
  Inventory,
  Needs,
  NIGHT_START_TIME_OF_DAY,
  PlayerInfo,
  playerSpawnPosition,
  RABBIT_MIN_PER_DAY,
  ResourceNode,
  Season,
  seasonForDay,
  seasonForTick,
  Status,
  SURVIVAL_MAP,
  survivalGame,
  Tide,
  tideAtTick,
  TILE_FOREST,
  TILE_GRASS,
  tileAtPosition,
  Weather,
  weatherForTick,
  WorldClock,
} from "../../games/survival/index.js";

function makeEmptyWorld(): World {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  return world;
}

function makeSurvivalWorld(): World {
  const world = makeEmptyWorld();
  survivalGame.onCreate?.(world);
  return world;
}

interface PlayerOptions {
  x?: number;
  y?: number;
  hunger?: number;
  thirst?: number;
  health?: number;
  deadAtTick?: number;
}

function createPlayer(world: World, options: PlayerOptions = {}): number {
  const components: ComponentEntry[] = [
    [PlayerInfo, { name: "tester" }],
    [Health, { current: options.health ?? 100, max: 100 }],
    [
      Needs,
      {
        hunger: options.hunger ?? 70,
        maxHunger: 100,
        thirst: options.thirst ?? 70,
        maxThirst: 100,
      },
    ],
    [Inventory, createEmptyInventory()],
    [Equipment, { tool: null, weapon: null }],
    [Status, { cold: false, nearFire: false }],
    [Intent, { dx: 0, dy: 0 }],
    [
      ActionCooldowns,
      { attackReadyTick: 0, drinkReadyTick: 0, gatherReadyTick: 0, fishReadyTick: 0 },
    ],
  ];
  if (options.deadAtTick !== undefined) {
    components.push([Dead, { respawnAtTick: options.deadAtTick }]);
  }
  return world.createEntity("player", {
    transform: { x: options.x ?? 32.5, y: options.y ?? 32.5, space: "default" },
    components,
  });
}

function offlineContext(
  fromTick: number,
  toTick: number,
  tickRate: number = 20,
  elapsedMs?: number,
): {
  fromTick: number;
  toTick: number;
  elapsedTicks: number;
  elapsedMs: number;
  appliedMs: number;
  tickRate: number;
} {
  const elapsedTicks = toTick - fromTick;
  const appliedMs = elapsedMs ?? elapsedTicks * (1000 / tickRate);
  return {
    fromTick,
    toTick,
    elapsedTicks,
    elapsedMs: appliedMs,
    appliedMs,
    tickRate,
  };
}

function advanceOffline(
  world: World,
  fromTick: number,
  toTick: number,
  tickRate: number = 20,
): void {
  expect(survivalGame.advanceOffline).toBeTypeOf("function");
  world.setTick(toTick);
  survivalGame.advanceOffline?.(world, offlineContext(fromTick, toTick, tickRate));
}

function expectedClockAt(tick: number): {
  day: number;
  timeOfDay: number;
  phase: "day" | "night";
} {
  const day = Math.floor(tick / DAY_LENGTH_TICKS) + 1;
  const timeOfDay = (tick % DAY_LENGTH_TICKS) / DAY_LENGTH_TICKS;
  const phase: "day" | "night" =
    timeOfDay < NIGHT_START_TIME_OF_DAY ? "day" : "night";
  return { day, timeOfDay, phase };
}

function fakeCropContext(
  world: World,
  tick: number,
  events: Array<{ name: string; payload?: unknown }>,
): GameContext {
  return {
    world,
    tick,
    dtMs: 50,
    tickRate: 20,
    worldId: "test",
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

function defaultSpaceEntities(world: World, kind: string): number[] {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === "default");
}

function makeWildlifeWorld(): { world: World; player: number } {
  const world = makeSurvivalWorld();
  for (const eid of [
    ...defaultSpaceEntities(world, "boar"),
    ...defaultSpaceEntities(world, "rabbit"),
  ]) {
    world.destroyEntity(eid);
  }
  const player = createPlayer(world, { x: 32.5, y: 32.5 });
  return { world, player };
}

describe("survival offline evolution (direct hook)", () => {
  it("updates WorldClock, Season, Weather and Tide to the exact state at toTick", () => {
    for (const toTick of [1, 150, 451, 2399, 2400, 4800, 7200, 9600, 19500]) {
      const world = makeSurvivalWorld();
      const worldEid = world.findByKind("world")[0]!;
      // Stale values verify offline recomputes rather than only filling gaps.
      world.setComponent(worldEid, Season, { name: "winter" });
      world.setComponent(worldEid, WorldClock, {
        day: 99,
        timeOfDay: 0.9,
        phase: "night",
      });
      world.setComponent(worldEid, Weather, { kind: "storm" });
      world.setComponent(worldEid, Tide, { level: "high", value: 1 });
      advanceOffline(world, 0, toTick);
      const clock = expectedClockAt(toTick);
      expect(world.tick).toBe(toTick);
      expect(world.getComponent(worldEid, WorldClock)).toEqual(clock);
      expect(world.getComponent(worldEid, Season)).toEqual({
        name: seasonForDay(clock.day),
      });
      expect(world.getComponent(worldEid, Weather)).toEqual({
        kind: weatherForTick(toTick),
      });
      expect(world.getComponent(worldEid, Tide)).toEqual(tideAtTick(toTick));
    }
  });

  it("spoils player and corpse perishables at toTick without notices or refreshing metadata", () => {
    const world = makeSurvivalWorld();
    const player = createPlayer(world, { x: 32.5, y: 32.5 });
    const empty = createEmptyInventory();
    world.setComponent(player, Inventory, {
      slots: [
        { itemId: "berry", count: 3, spoilAtTick: 150 },
        { itemId: "raw_meat", count: 2, spoilAtTick: 250 },
        { itemId: "cooked_meat", count: 1, spoilAtTick: 200 },
        { itemId: "wood", count: 5 },
        { itemId: "berry", count: 1, spoilAtTick: 300 },
        null,
        null,
        null,
      ],
    });
    const liveCorpse = world.createEntity("corpse", {
      transform: { x: 30, y: 30, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "live",
            items: [
              { itemId: "berry", count: 2, spoilAtTick: 100 },
              { itemId: "raw_meat", count: 1, spoilAtTick: 500 },
              null,
              null,
              null,
              null,
              null,
              null,
            ],
            expiresAtTick: 500,
          },
        ],
      ],
    });
    const expiredCorpse = world.createEntity("corpse", {
      transform: { x: 31, y: 30, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "expired",
            items: [
              { itemId: "berry", count: 1, spoilAtTick: 100 },
              null,
              null,
              null,
              null,
              null,
              null,
              null,
            ],
            expiresAtTick: 150,
          },
        ],
      ],
    });

    advanceOffline(world, 0, 200);

    const inv = world.getComponent(player, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "rotten", count: 3 });
    expect(inv.slots[1]).toEqual({ itemId: "raw_meat", count: 2, spoilAtTick: 250 });
    expect(inv.slots[2]).toEqual({ itemId: "rotten", count: 1 });
    expect(inv.slots[3]).toEqual({ itemId: "wood", count: 5 });
    expect(inv.slots[4]).toEqual({ itemId: "berry", count: 1, spoilAtTick: 300 });
    expect(world.hasEntity(expiredCorpse)).toBe(false);
    expect(world.hasEntity(liveCorpse)).toBe(true);
    const corpse = world.getComponent(liveCorpse, Corpse)!;
    expect(corpse.items[0]).toEqual({ itemId: "rotten", count: 2 });
    expect(corpse.items[1]).toEqual({ itemId: "raw_meat", count: 1, spoilAtTick: 500 });
    // Odd empty inventory helper still valid.
    expect(empty.slots.every((slot) => slot === null)).toBe(true);
  });

  it("burns down campfires, respawns due resources and removes expired corpses", () => {
    const world = makeSurvivalWorld();
    const fireShort = world.createEntity("campfire", {
      transform: { x: 10, y: 10, space: "default" },
      components: [
        [
          Campfire,
          { fuelTicks: 100, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: true },
        ],
      ],
    });
    const fireLong = world.createEntity("campfire", {
      transform: { x: 11, y: 10, space: "default" },
      components: [[Campfire, { fuelTicks: 500, maxFuelTicks: 1800, lit: true }]],
    });
    const fireUnlit = world.createEntity("campfire", {
      transform: { x: 13, y: 10, space: "default" },
      components: [
        [
          Campfire,
          { fuelTicks: 500, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: false },
        ],
      ],
    });
    const fireZeroLit = world.createEntity("campfire", {
      transform: { x: 12, y: 10, space: "default" },
      components: [
        [
          Campfire,
          { fuelTicks: 0, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: true },
        ],
      ],
    });
    const depletedTree = world.createEntity("tree", {
      transform: { x: 20, y: 20, space: "default" },
      components: [[ResourceNode, { remaining: 0, respawnAtTick: 150 }]],
    });
    const stillDepletedStone = world.createEntity("stone", {
      transform: { x: 21, y: 20, space: "default" },
      components: [[ResourceNode, { remaining: 0, respawnAtTick: 250 }]],
    });
    const intactBush = world.createEntity("berry_bush", {
      transform: { x: 22, y: 20, space: "default" },
      components: [[ResourceNode, { remaining: 2, respawnAtTick: 0 }]],
    });
    const emptyItems = [null, null, null, null, null, null, null, null];
    const expiredCorpse = world.createEntity("corpse", {
      transform: { x: 30, y: 30, space: "default" },
      components: [
        [Corpse, { name: "old", items: emptyItems, expiresAtTick: 150 }],
      ],
    });
    const liveCorpse = world.createEntity("corpse", {
      transform: { x: 31, y: 30, space: "default" },
      components: [
        [Corpse, { name: "new", items: emptyItems, expiresAtTick: 251 }],
      ],
    });

    advanceOffline(world, 100, 200);

    expect(world.getComponent(fireShort, Campfire)).toEqual({
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    expect(world.getComponent(fireLong, Campfire)).toEqual({
      fuelTicks: 400,
      maxFuelTicks: 1800,
      lit: true,
    });
    expect(world.getComponent(fireUnlit, Campfire)).toEqual({
      fuelTicks: 400,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    expect(world.getComponent(fireZeroLit, Campfire)).toEqual({
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    expect(world.getComponent(depletedTree, ResourceNode)).toEqual({
      remaining: 3,
      respawnAtTick: 0,
    });
    expect(world.getComponent(stillDepletedStone, ResourceNode)).toEqual({
      remaining: 0,
      respawnAtTick: 250,
    });
    expect(world.getComponent(intactBush, ResourceNode)).toEqual({
      remaining: 2,
      respawnAtTick: 0,
    });
    expect(world.hasEntity(expiredCorpse)).toBe(false);
    expect(world.hasEntity(liveCorpse)).toBe(true);
  });

  it("respawns due dead players at deterministic spawn offsets and leaves living vitals untouched", () => {
    const world = makeSurvivalWorld();
    const living = createPlayer(world, {
      x: 10,
      y: 10,
      hunger: 20,
      thirst: 30,
      health: 15,
    });
    const dead = createPlayer(world, {
      x: 50,
      y: 50,
      hunger: 0,
      thirst: 0,
      health: 0,
      deadAtTick: 180,
    });
    const waiting = createPlayer(world, {
      x: 51,
      y: 50,
      hunger: 0,
      thirst: 0,
      health: 0,
      deadAtTick: 500,
    });

    advanceOffline(world, 100, 200);

    expect(world.getComponent(living, Health)).toEqual({ current: 15, max: 100 });
    expect(world.getComponent(living, Needs)).toEqual({
      hunger: 20,
      maxHunger: 100,
      thirst: 30,
      maxThirst: 100,
    });
    expect(world.getTransform(living)).toEqual({ x: 10, y: 10, space: "default" });

    expect(world.hasComponent(dead, Dead)).toBe(false);
    expect(world.getComponent(dead, Health)).toEqual({ current: 100, max: 100 });
    expect(world.getComponent(dead, Needs)).toEqual({
      hunger: 70,
      maxHunger: 100,
      thirst: 70,
      maxThirst: 100,
    });
    const spawn1 = playerSpawnPosition(SURVIVAL_MAP, 1);
    expect(world.getTransform(dead)).toEqual({
      x: spawn1.x,
      y: spawn1.y,
      space: "default",
    });

    expect(world.hasComponent(waiting, Dead)).toBe(true);
    expect(world.getComponent(waiting, Dead)).toEqual({ respawnAtTick: 500 });
    expect(world.getComponent(waiting, Health)).toEqual({ current: 0, max: 100 });
    expect(world.getTransform(waiting)).toEqual({ x: 51, y: 50, space: "default" });
  });

  it("integrates crop growth in closed form and matches online stepping across a season boundary", () => {
    expect(integrateCropGrowth(0, 0)).toBe(0);
    expect(integrateCropGrowth(10, 5)).toBe(0);
    // (fromTick, toTick] includes tick 2400 (summer), not tick 0.
    expect(cropGrowthGain(0, 2400)).toBeCloseTo(2399 * 1.2 + 1 * 1.0, 9);
    expect(integrateCropGrowth(2400, 4800)).toBeCloseTo(2399 * 1.0 + 1 * 0.7, 9);
    expect(integrateCropGrowth(0, 9600)).toBeCloseTo(
      2400 * (1.2 + 1.0 + 0.7 + 0.25),
      9,
    );
    const fromTick = 2390;
    const toTick = 2410;
    // Ticks 2391..2399 (9 spring ticks) and 2400..2410 (11 summer ticks).
    expect(integrateCropGrowth(fromTick, toTick)).toBeCloseTo(9 * 1.2 + 11 * 1.0, 9);

    // Online stepping calls cropsSystem at ticks (fromTick, toTick].
    const onlineWorld = makeEmptyWorld();
    const onlineWorldEid = onlineWorld.createEntity("world", {
      components: [[Season, { name: seasonForTick(fromTick) }]],
    });
    const onlineCrop = onlineWorld.createEntity("crop", {
      transform: { x: 1, y: 1, space: "default" },
      components: [[Crop, { growth: 0, ready: false }]],
    });
    const events: Array<{ name: string; payload?: unknown }> = [];
    for (let t = fromTick + 1; t <= toTick; t += 1) {
      onlineWorld.setComponent(onlineWorldEid, Season, { name: seasonForTick(t) });
      cropsSystem(fakeCropContext(onlineWorld, t, events));
    }
    expect(events).toEqual([]);
    const onlineResult = onlineWorld.getComponent(onlineCrop, Crop)!;
    expect(onlineResult).toEqual({ growth: 21.8, ready: false });

    const offlineWorld = makeSurvivalWorld();
    const offlineCrop = offlineWorld.createEntity("crop", {
      transform: { x: 1, y: 1, space: "default" },
      components: [[Crop, { growth: 0, ready: false }]],
    });
    advanceOffline(offlineWorld, fromTick, toTick);
    expect(offlineWorld.getComponent(offlineCrop, Crop)).toEqual(onlineResult);

    // Maturity across the boundary caps at 400 and marks ready (no events).
    const matureWorld = makeSurvivalWorld();
    const matureCrop = matureWorld.createEntity("crop", {
      transform: { x: 1, y: 1, space: "default" },
      components: [[Crop, { growth: 390, ready: false }]],
    });
    // 390 + 21.8 = 411.8 -> capped at 400 and ready.
    advanceOffline(matureWorld, fromTick, toTick);
    expect(matureWorld.getComponent(matureCrop, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });

    // Already-ready crops are untouched by offline evolution.
    const readyWorld = makeSurvivalWorld();
    const readyCrop = readyWorld.createEntity("crop", {
      transform: { x: 1, y: 1, space: "default" },
      components: [[Crop, { growth: 10, ready: true }]],
    });
    advanceOffline(readyWorld, 0, 2400);
    expect(readyWorld.getComponent(readyCrop, Crop)).toEqual({ growth: 10, ready: true });
  });

  it("applies deterministic daily rabbit and boar replenishment plus seasonal births once per day offline", () => {
    const a = makeWildlifeWorld();
    const b = makeWildlifeWorld();
    advanceOffline(a.world, 0, 1200);
    advanceOffline(b.world, 0, 1200);

    // Day 2 (spring): rabbits floor to 8 + 2 births = 10; boars 2 floor + 1 birth = 3.
    expect(defaultSpaceEntities(a.world, "rabbit")).toHaveLength(RABBIT_MIN_PER_DAY + 2);
    expect(defaultSpaceEntities(a.world, "boar")).toHaveLength(3);
    const worldEidA = a.world.findByKind("world")[0]!;
    expect(a.world.getComponent(worldEidA, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    expect(defaultSpaceEntities(a.world, "rabbit")).toEqual(defaultSpaceEntities(b.world, "rabbit"));
    expect(defaultSpaceEntities(a.world, "boar")).toEqual(defaultSpaceEntities(b.world, "boar"));
    for (const eid of [
      ...defaultSpaceEntities(a.world, "rabbit"),
      ...defaultSpaceEntities(a.world, "boar"),
    ]) {
      const transform = a.world.getTransform(eid)!;
      expect(b.world.getTransform(eid)).toEqual(transform);
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(SURVIVAL_MAP, transform.x, transform.y),
      );
      const playerTransform = a.world.getTransform(a.player)!;
      expect(
        Math.hypot(transform.x - playerTransform.x, transform.y - playerTransform.y),
      ).toBeGreaterThanOrEqual(8 - 1e-9);
    }
    for (const boar of defaultSpaceEntities(a.world, "boar")) {
      const tb = a.world.getTransform(boar)!;
      for (const eid of a.world.entityIds()) {
        if (eid === boar) continue;
        const te = a.world.getTransform(eid);
        if (!te || te.space !== "default") continue;
        expect(Math.hypot(tb.x - te.x, tb.y - te.y)).toBeGreaterThanOrEqual(0.8);
      }
    }

    // Same day does not spawn duplicates.
    const rabbitBefore = defaultSpaceEntities(a.world, "rabbit")
      .map((eid) => ({ ...a.world.getTransform(eid)! }));
    const boarBefore = defaultSpaceEntities(a.world, "boar")
      .map((eid) => ({ ...a.world.getTransform(eid)! }));
    advanceOffline(a.world, 1200, 1300);
    expect(defaultSpaceEntities(a.world, "rabbit")).toHaveLength(RABBIT_MIN_PER_DAY + 2);
    expect(defaultSpaceEntities(a.world, "boar")).toHaveLength(3);
    expect(
      defaultSpaceEntities(a.world, "rabbit").map((eid) => ({ ...a.world.getTransform(eid)! })),
    ).toEqual(rabbitBefore);
    expect(
      defaultSpaceEntities(a.world, "boar").map((eid) => ({ ...a.world.getTransform(eid)! })),
    ).toEqual(boarBefore);
    expect(a.world.getComponent(worldEidA, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });

    // Multi-day jump to day 4: rabbits grow by 2 births each summer day to 14;
    // boars floor to 5 on day 3 then add summer births to 7.
    const c = makeWildlifeWorld();
    const d = makeWildlifeWorld();
    advanceOffline(c.world, 0, 3600);
    advanceOffline(d.world, 0, 3600);
    expect(defaultSpaceEntities(c.world, "rabbit")).toHaveLength(14);
    expect(defaultSpaceEntities(c.world, "boar")).toHaveLength(7);
    expect(
      c.world.getComponent(c.world.findByKind("world")[0]!, HuntCycle),
    ).toEqual({ lastNightDay: 0, lastDay: 4, lastBoarDay: 4 });
    expect(defaultSpaceEntities(c.world, "boar")).toEqual(defaultSpaceEntities(d.world, "boar"));
    for (const eid of defaultSpaceEntities(c.world, "boar")) {
      expect(c.world.getTransform(eid)).toEqual(d.world.getTransform(eid));
    }
  });

  it("sets the final wolves state: fresh pair at night, keep same-night wolves, destroy at day", () => {
    const { world, player } = makeWildlifeWorld();
    const worldEid = world.findByKind("world")[0]!;

    advanceOffline(world, 0, 900);
    expect(world.getComponent(worldEid, WorldClock)?.phase).toBe("night");
    expect(world.findByKind("wolf")).toHaveLength(2);
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(1);
    const firstWolves = world.findByKind("wolf");
    for (const eid of firstWolves) {
      const transform = world.getTransform(eid)!;
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      const playerTransform = world.getTransform(player)!;
      expect(
        Math.hypot(
          transform.x - playerTransform.x,
          transform.y - playerTransform.y,
        ),
      ).toBeGreaterThanOrEqual(10);
      expect(world.getComponent(eid, Health)).toEqual({ current: 30, max: 30 });
    }
    const firstPositions = firstWolves.map((eid) => ({
      ...world.getTransform(eid)!,
    }));

    // Same night keeps existing wolves (no movement offline, no duplicates).
    advanceOffline(world, 900, 950);
    expect(world.findByKind("wolf")).toEqual(firstWolves);
    expect(firstWolves.map((eid) => ({ ...world.getTransform(eid)! }))).toEqual(
      firstPositions,
    );
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(1);

    // Final daytime destroys remaining wolves; lastNightDay is unchanged.
    advanceOffline(world, 950, 1201);
    expect(world.getComponent(worldEid, WorldClock)?.phase).toBe("day");
    expect(world.findByKind("wolf")).toHaveLength(0);
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(1);

    // Final night of day 2 spawns a fresh deterministic pair.
    advanceOffline(world, 1201, 2100);
    expect(world.getComponent(worldEid, WorldClock)?.phase).toBe("night");
    const nextWolves = world.findByKind("wolf");
    expect(nextWolves).toHaveLength(2);
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(2);
    expect(nextWolves.some((eid) => firstWolves.includes(eid))).toBe(false);
    for (const eid of nextWolves) {
      const transform = world.getTransform(eid)!;
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      const playerTransform = world.getTransform(player)!;
      expect(
        Math.hypot(
          transform.x - playerTransform.x,
          transform.y - playerTransform.y,
        ),
      ).toBeGreaterThanOrEqual(10);
    }

    // A direct night-to-night jump replaces old wolves rather than stacking.
    const cross = makeWildlifeWorld();
    advanceOffline(cross.world, 0, 900);
    expect(cross.world.findByKind("wolf")).toHaveLength(2);
    advanceOffline(cross.world, 900, 2100);
    expect(cross.world.findByKind("wolf")).toHaveLength(2);
    expect(
      cross.world.getComponent(cross.world.findByKind("world")[0]!, HuntCycle)
        ?.lastNightDay,
    ).toBe(2);
  });
});

describe("survival offline evolution through WorldHost", () => {
  it("applies offlineProgress on restore with an injected clock and advances persisted state", async () => {
    const store = new MemoryWorldStore();
    const host1 = await WorldHost.create({
      server: {
        game: survivalGame,
        worldId: "survival-offline-host",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world1 = host1.server.world;
    world1.setTick(2390);
    const fire = world1.createEntity("campfire", {
      transform: { x: 40, y: 40, space: "default" },
      components: [
        [
          Campfire,
          { fuelTicks: 100, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: true },
        ],
      ],
    });
    const crop = world1.createEntity("crop", {
      transform: { x: 41, y: 40, space: "default" },
      components: [[Crop, { growth: 0, ready: false }]],
    });
    const driftwood = world1.findByKind("driftwood")[0]!;
    world1.setComponent(driftwood, ResourceNode, { remaining: 0, respawnAtTick: 2500 });
    const living = createPlayer(world1, {
      x: 10,
      y: 10,
      hunger: 20,
      thirst: 30,
      health: 15,
    });
    world1.setComponent(living, Inventory, {
      slots: [
        { itemId: "berry", count: 2, spoilAtTick: 2700 },
        { itemId: "raw_meat", count: 1, spoilAtTick: 2800 },
        null,
        null,
        null,
        null,
        null,
        null,
      ],
    });
    const dead = createPlayer(world1, {
      x: 50,
      y: 50,
      hunger: 0,
      thirst: 0,
      health: 0,
      deadAtTick: 2500,
    });

    await host1.saveNow();
    const snapshot = await store.load("survival-offline-host");
    expect(snapshot).not.toBeNull();
    snapshot!.savedAt = 1_000_000;
    await store.save(snapshot!);

    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "survival-offline-host",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
      offlineProgress: { now: () => 1_020_000 },
    });
    // 20_000 ms / 50 ms per tick = 400 offline ticks.
    expect(host2.tick).toBe(2790);
    const world2 = host2.server.world;
    const worldEid2 = world2.findByKind("world")[0]!;
    const clock = expectedClockAt(2790);
    expect(world2.getComponent(worldEid2, WorldClock)).toEqual(clock);
    expect(world2.getComponent(worldEid2, Season)).toEqual({
      name: seasonForDay(clock.day),
    });
    expect(world2.getComponent(worldEid2, Weather)).toEqual({
      kind: weatherForTick(2790),
    });
    expect(world2.getComponent(worldEid2, Tide)).toEqual(tideAtTick(2790));
    expect(world2.getComponent(worldEid2, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 3,
      lastBoarDay: 3,
    });
    expect(world2.getComponent(fire, Campfire)).toEqual({
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    expect(world2.getComponent(crop, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });
    expect(world2.getComponent(driftwood, ResourceNode)).toEqual({
      remaining: 2,
      respawnAtTick: 0,
    });
    expect(world2.getComponent(living, Health)).toEqual({ current: 15, max: 100 });
    expect(world2.getComponent(living, Needs)).toEqual({
      hunger: 20,
      maxHunger: 100,
      thirst: 30,
      maxThirst: 100,
    });
    expect(world2.getTransform(living)).toEqual({ x: 10, y: 10, space: "default" });
    expect(world2.getComponent(living, Inventory)?.slots.slice(0, 2)).toEqual([
      { itemId: "rotten", count: 2 },
      { itemId: "raw_meat", count: 1, spoilAtTick: 2800 },
    ]);
    expect(world2.hasComponent(dead, Dead)).toBe(false);
    expect(world2.getComponent(dead, Health)).toEqual({ current: 100, max: 100 });
    expect(world2.getComponent(dead, Needs)).toEqual({
      hunger: 70,
      maxHunger: 100,
      thirst: 70,
      maxThirst: 100,
    });
    const spawn1 = playerSpawnPosition(SURVIVAL_MAP, 1);
    expect(world2.getTransform(dead)).toEqual({
      x: spawn1.x,
      y: spawn1.y,
      space: "default",
    });
  });
});
