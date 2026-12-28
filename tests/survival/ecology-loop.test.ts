import { describe, expect, it, vi } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { silentLogger } from "../../src/core/logger.js";
import { World, type ComponentEntry } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  ALL_COMPONENTS,
  applyDailyEcologyForDay,
  clockSystem,
  createEmptyInventory,
  createSurvivalGame,
  DAY_LENGTH_TICKS,
  DEFAULT_SPACE,
  Ecology,
  ECOLOGY_BIRTH_SCARCITY_RATIO,
  ECOLOGY_CAPACITY_PER_AREA,
  ECOLOGY_INITIAL_VEGETATION_RATIO,
  ecologyAreaScale,
  ecologyCapacity,
  ecologyInitialVegetation,
  Equipment,
  grazingDemand,
  Health,
  HuntCycle,
  initialEcology,
  Intent,
  Inventory,
  ISLET_SPACE,
  Needs,
  PlayerInfo,
  Season,
  seasonForDay,
  spawnEnemy,
  Status,
  survivalGame,
  stepVegetation,
  type EcologyComponent,
} from "../../games/survival/index.js";
import {
  DEFAULT_AREA_SCALE,
  ISLET_AREA_SCALE,
} from "../../games/survival/map.js";

interface RecordedEvent {
  name: string;
  payload?: any;
}

function makeWorld(): World {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  survivalGame.onCreate?.(world);
  return world;
}

function worldEntity(world: World): number {
  return world.findByKind("world")[0]!;
}

function ecologyOf(world: World): EcologyComponent {
  return world.getComponent(worldEntity(world), Ecology)!;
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
    worldId: "ecology-loop-test",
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

function advanceToDay(world: World, day: number, events: RecordedEvent[] = []): void {
  const tick = (day - 1) * DAY_LENGTH_TICKS;
  world.setTick(tick);
  clockSystem(fakeContext(world, tick, events));
}

function advanceOffline(world: World, fromTick: number, toTick: number): void {
  const elapsedTicks = toTick - fromTick;
  world.setTick(toTick);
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

function createPlayer(world: World, x: number, y: number, space: string): number {
  const components: ComponentEntry[] = [
    [PlayerInfo, { name: "tester" }],
    [Health, { current: 100, max: 100 }],
    [Needs, { hunger: 70, maxHunger: 100, thirst: 70, maxThirst: 100 }],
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

interface ClosedLoopDay {
  day: number;
  season: string;
  defaultVegetation: number;
  defaultRabbits: number;
  defaultBoars: number;
  isletVegetation: number;
  isletRabbits: number;
  isletBoars: number;
  starvationEvents: RecordedEvent[];
  faunaEvents: RecordedEvent[];
}

function runClosedLoop(days: number): {
  world: World;
  history: ClosedLoopDay[];
  allEvents: RecordedEvent[];
} {
  const world = makeWorld();
  const allEvents: RecordedEvent[] = [];
  const history: ClosedLoopDay[] = [];
  for (let day = 2; day <= days; day += 1) {
    const dayEvents: RecordedEvent[] = [];
    advanceToDay(world, day, dayEvents);
    const ecology = ecologyOf(world);
    history.push({
      day,
      season: seasonForDay(day),
      defaultVegetation: ecology.spaces[DEFAULT_SPACE]!.vegetation,
      defaultRabbits: inSpace(world, "rabbit", DEFAULT_SPACE).length,
      defaultBoars: inSpace(world, "boar", DEFAULT_SPACE).length,
      isletVegetation: ecology.spaces[ISLET_SPACE]!.vegetation,
      isletRabbits: inSpace(world, "rabbit", ISLET_SPACE).length,
      isletBoars: inSpace(world, "boar", ISLET_SPACE).length,
      starvationEvents: dayEvents.filter((event) => event.name === "starvation"),
      faunaEvents: dayEvents.filter(
        (event) => event.name === "rabbits-returned" || event.name === "boars-returned",
      ),
    });
    allEvents.push(...dayEvents);
  }
  return { world, history, allEvents };
}

describe("closed-loop vegetation ecology", () => {
  it("initializes deterministic area-scaled Ecology on the world singleton", () => {
    const a = makeWorld();
    const b = makeWorld();
    const eidA = worldEntity(a);
    const eidB = worldEntity(b);
    const both = initialEcology();

    expect(a.getComponent(eidA, Ecology)).toEqual(both);
    expect(b.getComponent(eidB, Ecology)).toEqual(both);
    expect(both.spaces[DEFAULT_SPACE]).toEqual({
      vegetation: ecologyInitialVegetation(DEFAULT_SPACE),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    });
    expect(both.spaces[ISLET_SPACE]).toEqual({
      vegetation: ecologyInitialVegetation(ISLET_SPACE),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    });
    expect(ecologyAreaScale(DEFAULT_SPACE)).toBe(DEFAULT_AREA_SCALE);
    expect(ecologyAreaScale(ISLET_SPACE)).toBe(ISLET_AREA_SCALE);
    expect(ecologyCapacity(DEFAULT_SPACE)).toBe(
      ECOLOGY_CAPACITY_PER_AREA * DEFAULT_AREA_SCALE,
    );
    expect(ecologyCapacity(ISLET_SPACE)).toBe(
      ECOLOGY_CAPACITY_PER_AREA * ISLET_AREA_SCALE,
    );
    expect(ecologyInitialVegetation(DEFAULT_SPACE)).toBe(
      ecologyCapacity(DEFAULT_SPACE) * ECOLOGY_INITIAL_VEGETATION_RATIO,
    );
    expect(grazingDemand(10, 6)).toBe(7.9);
    expect(grazingDemand(0, 0)).toBe(0);
  });

  it("scales Ecology capacity, regrowth, demand and starvation by world area scale", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("SURVIVAL_WORLD_SCALE", "2");
    try {
      const S = await import("../../games/survival/index.js");
      expect(S.DEFAULT_AREA_SCALE).toBe(4);
      expect(S.ISLET_AREA_SCALE).toBe(4);
      expect(S.ecologyCapacity(S.DEFAULT_SPACE)).toBe(400);
      expect(S.ecologyCapacity(S.ISLET_SPACE)).toBe(400);
      const initial = S.initialEcology();
      expect(initial.spaces[S.DEFAULT_SPACE]!.vegetation).toBe(340);
      expect(initial.spaces[S.ISLET_SPACE]!.vegetation).toBe(340);

      // 4x the scale-1 counts/vegetation produce the 4x scaled demand/starvation.
      const scaled = S.stepVegetation({
        space: S.DEFAULT_SPACE,
        vegetation: 0,
        rabbits: 40,
        boars: 24,
        season: "winter",
      });
      expect(scaled.capacity).toBe(400);
      expect(scaled.available).toBe(0);
      expect(scaled.demand).toBeCloseTo(31.6, 6);
      // Max starvation scales with area: scaleCount(2, 4) = 8.
      expect(scaled.totalDeaths).toBe(8);
      expect(scaled.vegetation).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("persists Ecology through snapshots and backfills missing Ecology from legacy snapshots", async () => {
    const store = new MemoryWorldStore();
    const host1 = await WorldHost.create({
      server: {
        game: survivalGame,
        worldId: "ecology-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world1 = host1.server.world;
    const worldEid1 = worldEntity(world1);
    const before = world1.getComponent(worldEid1, Ecology)!;
    host1.server.world.setTick(DAY_LENGTH_TICKS - 1);
    host1.step(); // tick 1200, day 2 -> spring ecology transition
    const saved = world1.getComponent(worldEid1, Ecology)!;
    expect(saved).not.toEqual(before);
    expect(saved.spaces[DEFAULT_SPACE]!.vegetation).toBeLessThan(
      ecologyCapacity(DEFAULT_SPACE),
    );
    await host1.saveNow();

    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "ecology-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    expect(host2.server.world.getComponent(worldEid1, Ecology)).toEqual(saved);

    const snapshot = await store.load("ecology-persist");
    expect(snapshot).not.toBeNull();
    const rawEntities = snapshot!.entities as Array<Record<string, any>>;
    const rawWorld = rawEntities.find((entity) => entity.kind === "world")!;
    expect(rawWorld.components.Ecology).toEqual(saved);
    delete rawWorld.components.Ecology;
    await store.save(snapshot!);

    const host3 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "ecology-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world3 = host3.server.world;
    expect(world3.getComponent(worldEid1, Ecology)).toBeUndefined();
    host3.step(); // tick 1201 same day; clockSystem initializes legacy Ecology
    expect(world3.getComponent(worldEid1, Ecology)).toEqual(initialEcology());
  });

  it("drives a deterministic multi-season closed loop with scarcity, starvation, suppression and recovery", () => {
    const first = runClosedLoop(60);
    const second = runClosedLoop(60);
    expect(second.history).toEqual(first.history);
    expect(second.allEvents).toEqual(first.allEvents);

    // Through day 12 near-cap populations behave exactly like season-only fauna:
    // no starvation, no suppressed births, caps reached on default & islet.
    const through12 = first.history.filter((day) => day.day <= 12);
    expect(through12.every((day) => day.starvationEvents.length === 0)).toBe(true);
    const day12 = through12[through12.length - 1]!;
    expect(day12.defaultRabbits).toBe(18);
    expect(day12.defaultBoars).toBe(10);
    expect(day12.isletRabbits).toBe(9);
    expect(day12.isletBoars).toBe(5);
    expect(ecologyOf(first.world).spaces[DEFAULT_SPACE]!.starvationDeaths).toBeGreaterThan(0);
    expect(ecologyOf(first.world).spaces[DEFAULT_SPACE]!.birthsSuppressed).toBeGreaterThan(0);
    expect(
      first.history.some(
        (day) => day.day <= 12 && day.faunaEvents.length > 0 && day.defaultRabbits > 18,
      ),
    ).toBe(false);

    const starvationEvents = first.history.flatMap((day) => day.starvationEvents);
    expect(starvationEvents.length).toBeGreaterThan(0);
    for (const event of starvationEvents) {
      expect(event.payload).toMatchObject({
        space: expect.any(String),
        kind: expect.stringMatching(/^(rabbit|boar)$/),
        count: expect.any(Number),
        vegetation: expect.any(Number),
      });
      expect(event.payload.count).toBeGreaterThan(0);
      expect(event.payload.vegetation).toBeGreaterThanOrEqual(0);
    }

    // Vegetation depletes to zero under autumn/winter grazing at high density...
    const after12 = first.history.filter((day) => day.day > 12);
    const minVegetation = Math.min(...after12.map((day) => day.defaultVegetation));
    expect(minVegetation).toBeLessThanOrEqual(5);
    const firstStarvationDay = first.history.find((day) => day.starvationEvents.length > 0)!.day;
    expect(firstStarvationDay).toBeGreaterThanOrEqual(13);

    // ...population dips, then spring/summer regrowth lifts vegetation back
    // over the birth threshold and births resume afterwards.
    const afterStarvation = first.history.filter((day) => day.day > firstStarvationDay);
    const recoveredBirthDay = afterStarvation.find(
      (day) =>
        day.faunaEvents.some(
          (event) =>
            event.name === "rabbits-returned" ||
            event.name === "boars-returned",
        ) && day.defaultVegetation / ecologyCapacity(DEFAULT_SPACE) >= ECOLOGY_BIRTH_SCARCITY_RATIO,
    );
    expect(recoveredBirthDay).toBeDefined();
    const maxRecoveredVegetation = Math.max(...afterStarvation.map((day) => day.defaultVegetation));
    expect(maxRecoveredVegetation).toBeGreaterThanOrEqual(
      ecologyCapacity(DEFAULT_SPACE) * ECOLOGY_BIRTH_SCARCITY_RATIO,
    );
    const troughRabbits = Math.min(...after12.map((day) => day.defaultRabbits));
    const troughBoars = Math.min(...after12.map((day) => day.defaultBoars));
    expect(troughRabbits).toBeLessThan(day12.defaultRabbits);
    expect(troughBoars).toBeLessThan(day12.defaultBoars);
    expect(
      afterStarvation.some((day) => day.defaultRabbits > troughRabbits || day.defaultBoars > troughBoars),
    ).toBe(true);

    // Islet stays below its carrying capacity but still shows seasonal swings.
    const isletVegetation = first.history.map((day) => day.isletVegetation);
    expect(Math.max(...isletVegetation)).toBeGreaterThan(Math.min(...isletVegetation) + 20);
  });

  it("keeps online and offline long-span evolution identical when vegetation feedback fires", () => {
    const onlineWorld = makeWorld();
    const onlineEvents: RecordedEvent[] = [];
    for (let day = 2; day <= 40; day += 1) {
      advanceToDay(onlineWorld, day, onlineEvents);
    }
    const offlineWorld = makeWorld();
    advanceOffline(offlineWorld, 0, 39 * DAY_LENGTH_TICKS);

    expect(onlineEvents.some((event) => event.name === "starvation")).toBe(true);
    expect(ecologyOf(offlineWorld)).toEqual(ecologyOf(onlineWorld));
    expect(ecologyOf(onlineWorld).spaces[DEFAULT_SPACE]!.starvationDeaths).toBeGreaterThan(0);
    expect(ecologyOf(onlineWorld).spaces[DEFAULT_SPACE]!.birthsSuppressed).toBeGreaterThan(0);

    const worldEidOnline = worldEntity(onlineWorld);
    const worldEidOffline = worldEntity(offlineWorld);
    expect(offlineWorld.getComponent(worldEidOffline, HuntCycle)).toEqual(
      onlineWorld.getComponent(worldEidOnline, HuntCycle),
    );
    for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
      for (const kind of ["rabbit", "boar"]) {
        const onlineIds = inSpace(onlineWorld, kind, space);
        const offlineIds = inSpace(offlineWorld, kind, space);
        expect(offlineIds).toEqual(onlineIds);
        expect(offlineIds.map((eid) => offlineWorld.getTransform(eid))).toEqual(
          onlineIds.map((eid) => onlineWorld.getTransform(eid)),
        );
      }
    }
  });

  it("starves only living rabbits/boars in the affected space, prefers lowest health then eid, and emits starvation", () => {
    const world = makeWorld();
    clearWildlife(world);
    const worldEid = worldEntity(world);
    const playerDefault = createPlayer(world, 20.5, 20.5, DEFAULT_SPACE);
    const playerIslet = createPlayer(world, 16.5, 16.5, ISLET_SPACE);

    const healthyRabbit = spawnEnemy(world, "rabbit", 10.5, 10.5, DEFAULT_SPACE);
    const weakRabbit = spawnEnemy(world, "rabbit", 11.5, 10.5, DEFAULT_SPACE);
    const rabbitTie = spawnEnemy(world, "rabbit", 12.5, 10.5, DEFAULT_SPACE);
    world.setComponent(weakRabbit, Health, { current: 3, max: 10 });
    const healthyBoar = spawnEnemy(world, "boar", 13.5, 10.5, DEFAULT_SPACE);
    const weakBoar = spawnEnemy(world, "boar", 14.5, 10.5, DEFAULT_SPACE);
    world.setComponent(weakBoar, Health, { current: 5, max: 40 });
    const wolf = spawnEnemy(world, "wolf", 15.5, 10.5, DEFAULT_SPACE);
    const isletRabbit = spawnEnemy(world, "rabbit", 10.5, 10.5, ISLET_SPACE);
    const isletBoar = spawnEnemy(world, "boar", 11.5, 10.5, ISLET_SPACE);

    // Default is barren (winter day 7 offers no regrowth); islet is lush.
    world.setComponent(worldEid, Ecology, {
      spaces: {
        [DEFAULT_SPACE]: {
          vegetation: 0,
          starvationDeaths: 0,
          birthsSuppressed: 0,
        },
        [ISLET_SPACE]: {
          vegetation: ecologyCapacity(ISLET_SPACE),
          starvationDeaths: 0,
          birthsSuppressed: 0,
        },
      },
    });
    world.setComponent(worldEid, HuntCycle, {
      lastNightDay: 7,
      lastDay: 6,
      lastBoarDay: 6,
    });
    const events: RecordedEvent[] = [];
    // Day 7, 0.75 into the day (night): keeps the test wolf, no wolf spawn.
    const tick = 6 * DAY_LENGTH_TICKS + 900;
    world.setTick(tick);
    clockSystem(fakeContext(world, tick, events));

    // One rabbit and one boar starve in default (2-death daily cap); the
    // lowest-health entity of each species is removed first.
    expect(world.hasEntity(weakRabbit)).toBe(false);
    expect(world.hasEntity(weakBoar)).toBe(false);
    expect(world.hasEntity(healthyRabbit)).toBe(true);
    expect(world.hasEntity(rabbitTie)).toBe(true);
    expect(world.hasEntity(healthyBoar)).toBe(true);

    // Wolves, players and the other space's fauna are untouched.
    expect(world.hasEntity(wolf)).toBe(true);
    expect(world.hasEntity(playerDefault)).toBe(true);
    expect(world.hasEntity(playerIslet)).toBe(true);
    expect(world.hasEntity(isletRabbit)).toBe(true);
    expect(world.hasEntity(isletBoar)).toBe(true);
    expect(inSpace(world, "rabbit", DEFAULT_SPACE)).toHaveLength(2);
    expect(inSpace(world, "boar", DEFAULT_SPACE)).toHaveLength(1);
    expect(inSpace(world, "wolf", DEFAULT_SPACE)).toEqual([wolf]);

    expect(inSpace(world, "rabbit", ISLET_SPACE).length).toBeGreaterThanOrEqual(1);
    const defaultStarvation = events.filter(
      (event) =>
        event.name === "starvation" && event.payload?.space === DEFAULT_SPACE,
    );
    expect(defaultStarvation).toEqual([
      {
        name: "starvation",
        payload: { day: 7, space: DEFAULT_SPACE, kind: "rabbit", count: 1, vegetation: 0 },
      },
      {
        name: "starvation",
        payload: { day: 7, space: DEFAULT_SPACE, kind: "boar", count: 1, vegetation: 0 },
      },
    ]);
    expect(
      events.some((event) => event.name === "starvation" && event.payload?.space === ISLET_SPACE),
    ).toBe(false);
    const defaultEcology = ecologyOf(world).spaces[DEFAULT_SPACE]!;
    expect(defaultEcology.starvationDeaths).toBe(2);
    expect(defaultEcology.vegetation).toBe(0);
  });

  it("suppresses seasonal births at moderate scarcity and floor refill at severe scarcity", () => {
    // Moderate scarcity: vegetation 0 + spring growth 20 = 20/100 (ratio 0.20),
    // above floor threshold 0.15 but below birth threshold 0.30.
    const moderate = makeWorld();
    const moderateEid = worldEntity(moderate);
    clearWildlife(moderate, [DEFAULT_SPACE]);
    moderate.setComponent(moderateEid, Ecology, {
      spaces: {
        [DEFAULT_SPACE]: {
          vegetation: 0,
          starvationDeaths: 0,
          birthsSuppressed: 0,
        },
        [ISLET_SPACE]: {
          vegetation: ecologyCapacity(ISLET_SPACE),
          starvationDeaths: 0,
          birthsSuppressed: 0,
        },
      },
    });
    const moderateEvents: RecordedEvent[] = [];
    advanceToDay(moderate, 2, moderateEvents); // spring day 2
    expect(inSpace(moderate, "rabbit", DEFAULT_SPACE)).toHaveLength(8);
    expect(inSpace(moderate, "boar", DEFAULT_SPACE)).toHaveLength(2);
    expect(moderateEvents).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 2, spawned: 8, space: DEFAULT_SPACE },
    });
    expect(moderateEvents).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: 2, space: DEFAULT_SPACE },
    });
    expect(ecologyOf(moderate).spaces[DEFAULT_SPACE]).toEqual({
      vegetation: 20,
      starvationDeaths: 0,
      birthsSuppressed: 3,
    });

    // Severe scarcity: winter day 7 with vegetation 0 has no regrowth, so both
    // floor refill and seasonal births are suppressed (empty default space).
    const severe = makeWorld();
    const severeEid = worldEntity(severe);
    clearWildlife(severe, [DEFAULT_SPACE]);
    severe.setComponent(severeEid, Ecology, {
      spaces: {
        [DEFAULT_SPACE]: {
          vegetation: 0,
          starvationDeaths: 0,
          birthsSuppressed: 0,
        },
        [ISLET_SPACE]: {
          vegetation: ecologyCapacity(ISLET_SPACE),
          starvationDeaths: 0,
          birthsSuppressed: 0,
        },
      },
    });
    severe.setComponent(severeEid, HuntCycle, {
      lastNightDay: 1,
      lastDay: 6,
      lastBoarDay: 6,
    });
    const severeEvents: RecordedEvent[] = [];
    advanceToDay(severe, 7, severeEvents);
    expect(inSpace(severe, "rabbit", DEFAULT_SPACE)).toHaveLength(0);
    expect(inSpace(severe, "boar", DEFAULT_SPACE)).toHaveLength(0);
    expect(
      severeEvents.some(
        (event) =>
          (event.name === "rabbits-returned" || event.name === "boars-returned") &&
          event.payload?.space === DEFAULT_SPACE,
      ),
    ).toBe(false);
    expect(ecologyOf(severe).spaces[DEFAULT_SPACE]).toEqual({
      vegetation: 0,
      starvationDeaths: 0,
      // Rabbit floor deficit 8 + boar floor attempt min(2, 5) = 10.
      birthsSuppressed: 10,
    });

    // Pure step exposes the same season/grazing/scale formulas for tests.
    const winterStep = stepVegetation({
      space: DEFAULT_SPACE,
      vegetation: 100,
      rabbits: 18,
      boars: 10,
      season: "winter",
    });
    expect(winterStep.available).toBe(96);
    expect(winterStep.demand).toBe(13.5);
    expect(winterStep.vegetation).toBe(82.5);
    expect(winterStep.deficit).toBe(0);

    // Direct daily ecology call on a fresh snapshot-less save also works.
    const direct = makeWorld();
    const directEid = worldEntity(direct);
    direct.setComponent(directEid, Ecology, { spaces: {} });
    expect(applyDailyEcologyForDay(direct, directEid, 2)).toEqual([]);
    expect(ecologyOf(direct).spaces[DEFAULT_SPACE]!.vegetation).toBeGreaterThan(0);
  });
});
