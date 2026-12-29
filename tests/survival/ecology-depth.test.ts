import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import { restoreWorld, serializeWorld } from "../../src/persistence/snapshot.js";
import {
  ALL_COMPONENTS,
  applyDailyEcologyForDay,
  applyDailyRabbitsWithEcology,
  applyDailyWildlifeDynamics,
  buildTraceSample,
  clockSystem,
  DAY_LENGTH_TICKS,
  DEFAULT_SPACE,
  diseaseOutbreakProbability,
  diseaseOutbreakRoll,
  ECOLOGY_DISEASE_MAX_DURATION_DAYS,
  ECOLOGY_DISEASE_MIN_SPECIES_FLOOR,
  ECOLOGY_MIGRATION_LANDING_RADIUS,
  ECOLOGY_MIGRATION_MAX_PER_DAY,
  ECOLOGY_MIGRATION_OVER_CAP_RATIO,
  ECOLOGY_WEATHER_GROWTH_RATIO,
  ecologyCapacity,
  ecologyWeatherForDay,
  Ecology,
  EnemyBrain,
  grazingDemand,
  Health,
  HuntCycle,
  ISLET_MAP,
  ISLET_SPACE,
  isPositionSafeFromTide,
  isTideFloodableTile,
  isTileWalkable,
  normalizeEcology,
  PLAYER_RADIUS,
  planBoarSpawns,
  planRabbitSpawns,
  rabbitCap,
  rabbitMinPerDay,
  boarCap,
  boarMinPerDay,
  resolveSpaceMap,
  seasonForDay,
  seasonalVegetationGrowth,
  spawnEnemy,
  stepVegetation,
  SURVIVAL_MAP,
  survivalGame,
  tileAt,
  traceEcologyFromRaw,
  weatherForTick,
  weatherGrowthModifier,
  type EcologyComponent,
  type NormalizedEcologyComponent,
} from "../../games/survival/index.js";
import { runEvolutionSim } from "../../scripts/world-evolution-sim.js";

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
    worldId: "ecology-depth-test",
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

function inSpace(world: World, kind: string, space: string): number[] {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === space);
}

function countInSpace(world: World, kind: string, space: string): number {
  return inSpace(world, kind, space).length;
}

function ecoOf(world: World): NormalizedEcologyComponent {
  return normalizeEcology(world.getComponent(worldEntity(world), Ecology));
}

function setEcology(world: World, ecology: EcologyComponent): void {
  world.setComponent(worldEntity(world), Ecology, ecology);
}

function snapshotRoundTrip(world: World): World {
  const snapshot = serializeWorld(world, {
    worldId: "ecology-depth",
    gameId: survivalGame.id,
  });
  const restored = new World();
  for (const component of ALL_COMPONENTS) {
    restored.registerComponentType(component as ComponentType<unknown>);
  }
  restoreWorld(restored, snapshot);
  return restored;
}

function spawnRabbits(world: World, count: number, space: string, seed = 7): number[] {
  const map = space === ISLET_SPACE ? ISLET_MAP : SURVIVAL_MAP;
  const spots = planRabbitSpawns(map, count, { seed, minDistanceFromSpawn: 0 });
  return spots.map((spot) => spawnEnemy(world, "rabbit", spot.x, spot.y, space));
}

function spawnBoars(world: World, count: number, space: string, seed = 11): number[] {
  const map = space === ISLET_SPACE ? ISLET_MAP : SURVIVAL_MAP;
  const spots = planBoarSpawns(map, count, { seed, minDistanceFromSpawn: 0 });
  return spots.map((spot) => spawnEnemy(world, "boar", spot.x, spot.y, space));
}

function setupMigrationWorld(): World {
  const world = makeWorld();
  clearWildlife(world);
  const worldEid = worldEntity(world);
  spawnRabbits(world, 10, DEFAULT_SPACE, 101); // surplus above floor 8 = 2
  spawnBoars(world, 7, DEFAULT_SPACE, 102); // surplus above floor 5 = 2
  spawnRabbits(world, 4, ISLET_SPACE, 103);
  spawnBoars(world, 2, ISLET_SPACE, 104);
  // A wall-like structure near the islet portal that landings must avoid.
  const isletPortal = world
    .findByKind("portal")
    .map((eid) => world.getTransform(eid))
    .find((transform) => transform?.space === ISLET_SPACE)!;
  world.createEntity("wall", {
    transform: { x: isletPortal.x + 0.5, y: isletPortal.y, space: ISLET_SPACE },
  });
  const ecology = ecoOf(world);
  ecology.spaces[DEFAULT_SPACE] = {
    vegetation: 0,
    starvationDeaths: 0,
    birthsSuppressed: 0,
  };
  ecology.spaces[ISLET_SPACE] = {
    vegetation: ecologyCapacity(ISLET_SPACE),
    starvationDeaths: 0,
    birthsSuppressed: 0,
  };
  setEcology(world, ecology);
  return world;
}

describe("weather-coupled vegetation ecology", () => {
  it("exposes deterministic weather modifiers and applies them on top of seasonal growth", () => {
    expect(ECOLOGY_WEATHER_GROWTH_RATIO).toEqual({
      clear: 0,
      overcast: -0.01,
      rain: 0.04,
      storm: 0.07,
    });
    expect(weatherGrowthModifier("clear")).toBe(0);
    expect(weatherGrowthModifier("overcast")).toBe(-0.01);
    expect(weatherGrowthModifier("rain")).toBe(0.04);
    expect(weatherGrowthModifier("storm")).toBe(0.07);

    expect(ecologyWeatherForDay(1)).toBe("clear");
    expect(ecologyWeatherForDay(2)).toBe("clear");
    expect(ecologyWeatherForDay(3)).toBe("rain");
    expect(ecologyWeatherForDay(3)).toBe(weatherForTick(2 * DAY_LENGTH_TICKS));
    expect(ecologyWeatherForDay(8)).toBe("storm");
    expect(seasonForDay(3)).toBe("summer");

    expect(seasonalVegetationGrowth(DEFAULT_SPACE, "summer", "clear")).toBe(14);
    expect(seasonalVegetationGrowth(DEFAULT_SPACE, "summer", "overcast")).toBe(13);
    expect(seasonalVegetationGrowth(DEFAULT_SPACE, "summer", "rain")).toBe(18);
    expect(seasonalVegetationGrowth(DEFAULT_SPACE, "summer", "storm")).toBe(21);
    // Default argument remains neutral (clear) for legacy two-arg callers.
    expect(seasonalVegetationGrowth(DEFAULT_SPACE, "summer")).toBe(14);

    const baseInput = {
      space: DEFAULT_SPACE,
      vegetation: 50,
      rabbits: 8,
      boars: 3,
      season: "summer" as const,
    };
    const clear = stepVegetation({ ...baseInput, weather: "clear" });
    const rain = stepVegetation({ ...baseInput, weather: "rain" });
    const storm = stepVegetation({ ...baseInput, weather: "storm" });
    const overcast = stepVegetation({ ...baseInput, weather: "overcast" });
    expect(clear.available).toBe(64);
    expect(rain.available).toBe(68);
    expect(storm.available).toBe(71);
    expect(overcast.available).toBe(63);
    expect(rain.weather).toBe("rain");
    expect(rain.weatherModifier).toBe(0.04);
    expect(rain.demand).toBe(grazingDemand(8, 3));
    expect(stepVegetation({ ...baseInput, weather: "rain" })).toEqual(rain);
  });

  it("updates Ecology weather state during daily transitions identically online and offline", () => {
    const world = makeWorld();
    clearWildlife(world);
    const worldEid = worldEntity(world);
    const ecology = ecoOf(world);
    for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
      ecology.spaces[space] = {
        vegetation: 50,
        starvationDeaths: 0,
        birthsSuppressed: 0,
      };
    }
    setEcology(world, ecology);

    // Day 3 boundary is rain (summer): +0.18 capacity instead of +0.14.
    const starvation = applyDailyEcologyForDay(world, worldEid, 3);
    expect(starvation).toEqual([]);
    const after = ecoOf(world);
    expect(after.weather[DEFAULT_SPACE]).toEqual({ kind: "rain", modifier: 0.04 });
    expect(after.weather[ISLET_SPACE]).toEqual({ kind: "rain", modifier: 0.04 });
    expect(after.spaces[DEFAULT_SPACE]!.vegetation).toBe(68);
    expect(after.spaces[ISLET_SPACE]!.vegetation).toBe(68);

    // Explicit override mirrors the same pure formula (clear gives +14).
    const clearWorld = makeWorld();
    clearWildlife(clearWorld);
    const clearEid = worldEntity(clearWorld);
    const clearEco = ecoOf(clearWorld);
    for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
      clearEco.spaces[space] = {
        vegetation: 50,
        starvationDeaths: 0,
        birthsSuppressed: 0,
      };
    }
    setEcology(clearWorld, clearEco);
    applyDailyEcologyForDay(clearWorld, clearEid, 3, "clear");
    const afterClear = ecoOf(clearWorld);
    expect(afterClear.weather[DEFAULT_SPACE]).toEqual({ kind: "clear", modifier: 0 });
    expect(afterClear.spaces[DEFAULT_SPACE]!.vegetation).toBe(64);

    // Online clock transition on day 8 (winter storm) matches offline day step.
    const prepareDay8 = (): World => {
      const world = makeWorld();
      clearWildlife(world);
      const eid = worldEntity(world);
      const eco = ecoOf(world);
      for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
        eco.spaces[space] = {
          vegetation: 40,
          starvationDeaths: 0,
          birthsSuppressed: 0,
        };
        eco.disease[space]!.lastDay = 7;
      }
      eco.migration.lastDay = 7;
      setEcology(world, eco);
      world.setComponent(eid, HuntCycle, {
        lastNightDay: 1,
        lastDay: 7,
        lastBoarDay: 7,
      });
      return world;
    };
    const online = prepareDay8();
    advanceToDay(online, 8);
    const offlineDay8 = prepareDay8();
    const day8Tick = 7 * DAY_LENGTH_TICKS;
    advanceOffline(offlineDay8, day8Tick - 1, day8Tick);
    expect(offlineDay8.getComponent(worldEntity(offlineDay8), Ecology)).toEqual(
      online.getComponent(worldEntity(online), Ecology),
    );
    expect(ecoOf(online).weather[DEFAULT_SPACE]).toEqual({
      kind: "storm",
      modifier: 0.07,
    });
    // Winter base -4 + storm +7 = +3 capacity on 40 vegetation.
    expect(ecoOf(online).spaces[DEFAULT_SPACE]!.vegetation).toBe(43);
    expect(ecoOf(offlineDay8).spaces[DEFAULT_SPACE]!.vegetation).toBe(43);
  });
});

describe("deterministic wildlife migration", () => {
  it("moves bounded herds from scarce to lush space onto safe walkable tiles and persists state", () => {
    const world = setupMigrationWorld();
    const worldEid = worldEntity(world);
    const isletMap = resolveSpaceMap(ISLET_SPACE);
    const isletPortal = world
      .findByKind("portal")
      .map((eid) => world.getTransform(eid))
      .find((transform) => transform?.space === ISLET_SPACE)!;
    const preExisting = new Set<number>();
    const preExistingPositions: Array<{ x: number; y: number }> = [];
    for (const eid of world.entityIds()) {
      const transform = world.getTransform(eid);
      if (!transform || transform.space !== ISLET_SPACE) continue;
      preExisting.add(eid);
      preExistingPositions.push({ x: transform.x, y: transform.y });
    }

    const result = applyDailyWildlifeDynamics(world, worldEid, 2);
    expect(result.migration).toHaveLength(2);
    expect(result.migration).toEqual([
      {
        day: 2,
        season: "spring",
        kind: "rabbit",
        count: 2,
        fromSpace: DEFAULT_SPACE,
        toSpace: ISLET_SPACE,
        reason: "scarcity",
      },
      {
        day: 2,
        season: "spring",
        kind: "boar",
        count: 2,
        fromSpace: DEFAULT_SPACE,
        toSpace: ISLET_SPACE,
        reason: "scarcity",
      },
    ]);
    expect(result.migration.reduce((sum, event) => sum + event.count, 0)).toBeLessThanOrEqual(
      ECOLOGY_MIGRATION_MAX_PER_DAY * 2,
    );

    // Source keeps its daily floor; destination stays under the bounded herd ceiling.
    expect(countInSpace(world, "rabbit", DEFAULT_SPACE)).toBe(rabbitMinPerDay(DEFAULT_SPACE));
    expect(countInSpace(world, "boar", DEFAULT_SPACE)).toBe(boarMinPerDay(DEFAULT_SPACE));
    expect(countInSpace(world, "rabbit", ISLET_SPACE)).toBe(6);
    expect(countInSpace(world, "boar", ISLET_SPACE)).toBe(4);
    expect(countInSpace(world, "rabbit", ISLET_SPACE)).toBeLessThanOrEqual(
      rabbitCap(ISLET_SPACE) +
        Math.ceil(rabbitCap(ISLET_SPACE) * ECOLOGY_MIGRATION_OVER_CAP_RATIO),
    );
    expect(countInSpace(world, "boar", ISLET_SPACE)).toBeLessThanOrEqual(
      boarCap(ISLET_SPACE) +
        Math.ceil(boarCap(ISLET_SPACE) * ECOLOGY_MIGRATION_OVER_CAP_RATIO),
    );

    const moved = inSpace(world, "rabbit", ISLET_SPACE)
      .concat(inSpace(world, "boar", ISLET_SPACE))
      .filter((eid) => !preExisting.has(eid));
    expect(moved).toHaveLength(4);
    const landings = moved.map((eid) => world.getTransform(eid)!);
    for (const transform of landings) {
      expect(transform.space).toBe(ISLET_SPACE);
      const tx = Math.floor(transform.x);
      const ty = Math.floor(transform.y);
      const tile = tileAt(isletMap, tx, ty);
      expect(isTileWalkable(isletMap, tx, ty)).toBe(true);
      expect(isTideFloodableTile(tx, ty, tile)).toBe(false);
      expect(isPositionSafeFromTide(isletMap, transform.x, transform.y, PLAYER_RADIUS)).toBe(true);
      expect([2, 3]).toContain(tile);
      expect(
        Math.hypot(transform.x - isletPortal.x, transform.y - isletPortal.y),
      ).toBeLessThanOrEqual(ECOLOGY_MIGRATION_LANDING_RADIUS * 1 + 1e-9);
      for (const existing of preExistingPositions) {
        expect(Math.hypot(transform.x - existing.x, transform.y - existing.y)).toBeGreaterThanOrEqual(
          1.0 - 1e-9,
        );
      }
      // Moved animals get a fresh brain anchored at the landing tile.
      const movedEid = moved.find((eid) => {
        const current = world.getTransform(eid)!;
        return current.x === transform.x && current.y === transform.y && current.space === transform.space;
      })!;
      expect(world.getComponent(movedEid, EnemyBrain)).toMatchObject({
        homeX: transform.x,
        homeY: transform.y,
      });
    }
    for (const transform of landings) {
      for (const other of landings) {
        if (transform === other) continue;
        expect(Math.hypot(transform.x - other.x, transform.y - other.y)).toBeGreaterThanOrEqual(
          1.0 - 1e-9,
        );
      }
    }

    const ecology = ecoOf(world);
    expect(ecology.migration.lastDay).toBe(2);
    expect(ecology.migration.lastSeason).toBe("spring");
    expect(ecology.migration.totalOut).toBe(4);
    expect(ecology.migration.totalIn).toBe(4);
    expect(ecology.migration.events).toBe(2);
    expect(ecology.migration.bySpace[DEFAULT_SPACE]).toEqual({
      in: 0,
      out: 4,
      lastSeason: "spring",
    });
    expect(ecology.migration.bySpace[ISLET_SPACE]).toEqual({
      in: 4,
      out: 0,
      lastSeason: "spring",
    });
    expect(ecology.migration.last).toEqual(result.migration[1]);

    // Same-day repeat is a no-op (no duplicate moves/events).
    const repeat = applyDailyWildlifeDynamics(world, worldEid, 2);
    expect(repeat).toEqual({ migration: [], disease: [] });
    expect(countInSpace(world, "rabbit", ISLET_SPACE)).toBe(6);
    expect(ecoOf(world).migration.totalIn).toBe(4);

    // Identical setup yields byte-identical events/state/transforms.
    const worldB = setupMigrationWorld();
    const resultB = applyDailyWildlifeDynamics(worldB, worldEntity(worldB), 2);
    expect(resultB.migration).toEqual(result.migration);
    expect(ecoOf(worldB)).toEqual(ecology);
    for (const kind of ["rabbit", "boar"]) {
      for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
        expect(inSpace(worldB, kind, space)).toEqual(inSpace(world, kind, space));
        expect(inSpace(worldB, kind, space).map((eid) => worldB.getTransform(eid))).toEqual(
          inSpace(world, kind, space).map((eid) => world.getTransform(eid)),
        );
      }
    }
  });

  it("respects the destination herd ceiling and never migrates below the source floor", () => {
    const world = makeWorld();
    clearWildlife(world);
    const worldEid = worldEntity(world);
    spawnRabbits(world, 12, DEFAULT_SPACE, 201);
    spawnRabbits(world, 11, ISLET_SPACE, 202); // already at islet herd ceiling (9 + ceil(1.8))
    const ecology = ecoOf(world);
    ecology.spaces[DEFAULT_SPACE] = {
      vegetation: 0,
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
    ecology.spaces[ISLET_SPACE] = {
      vegetation: ecologyCapacity(ISLET_SPACE),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
    setEcology(world, ecology);

    const result = applyDailyWildlifeDynamics(world, worldEid, 2);
    expect(result.migration.filter((event) => event.kind === "rabbit")).toEqual([]);
    expect(countInSpace(world, "rabbit", DEFAULT_SPACE)).toBe(12);
    expect(countInSpace(world, "rabbit", ISLET_SPACE)).toBe(11);

    // Source at its floor never migrates even when destination has room.
    const floorWorld = makeWorld();
    clearWildlife(floorWorld);
    const floorEid = worldEntity(floorWorld);
    spawnRabbits(floorWorld, rabbitMinPerDay(DEFAULT_SPACE), DEFAULT_SPACE, 203);
    spawnRabbits(floorWorld, 4, ISLET_SPACE, 204);
    const floorEco = ecoOf(floorWorld);
    floorEco.spaces[DEFAULT_SPACE] = {
      vegetation: 0,
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
    floorEco.spaces[ISLET_SPACE] = {
      vegetation: ecologyCapacity(ISLET_SPACE),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
    setEcology(floorWorld, floorEco);
    const floorResult = applyDailyWildlifeDynamics(floorWorld, floorEid, 2);
    expect(floorResult.migration).toEqual([]);
    expect(countInSpace(floorWorld, "rabbit", DEFAULT_SPACE)).toBe(
      rabbitMinPerDay(DEFAULT_SPACE),
    );
  });

  it("emits bounded migration events online and matches offline evolution", () => {
    const online = setupMigrationWorld();
    online.setComponent(worldEntity(online), HuntCycle, {
      lastNightDay: 1,
      lastDay: 1,
      lastBoarDay: 1,
    });
    const events: RecordedEvent[] = [];
    advanceToDay(online, 2, events);
    const migrationEvents = events.filter((event) => event.name === "migration");
    expect(migrationEvents.length).toBeGreaterThan(0);
    expect(migrationEvents.length).toBeLessThanOrEqual(4);
    for (const event of migrationEvents) {
      expect(event.payload).toMatchObject({
        day: 2,
        season: "spring",
        kind: expect.stringMatching(/^(rabbit|boar)$/),
        fromSpace: DEFAULT_SPACE,
        toSpace: ISLET_SPACE,
        reason: "scarcity",
      });
      expect(event.payload.count).toBeGreaterThan(0);
      expect(event.payload.count).toBeLessThanOrEqual(ECOLOGY_MIGRATION_MAX_PER_DAY);
    }

    const offline = setupMigrationWorld();
    offline.setComponent(worldEntity(offline), HuntCycle, {
      lastNightDay: 1,
      lastDay: 1,
      lastBoarDay: 1,
    });
    advanceOffline(offline, 0, DAY_LENGTH_TICKS);
    expect(offline.getComponent(worldEntity(offline), Ecology)).toEqual(
      online.getComponent(worldEntity(online), Ecology),
    );
    for (const kind of ["rabbit", "boar"]) {
      for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
        const onlineIds = inSpace(online, kind, space);
        const offlineIds = inSpace(offline, kind, space);
        expect(offlineIds).toEqual(onlineIds);
        expect(offlineIds.map((eid) => offline.getTransform(eid))).toEqual(
          onlineIds.map((eid) => online.getTransform(eid)),
        );
      }
    }
  });

  it("persists migration state through snapshot restore without replaying the day", () => {
    const world = setupMigrationWorld();
    const worldEid = worldEntity(world);
    const first = applyDailyWildlifeDynamics(world, worldEid, 2);
    expect(first.migration).toHaveLength(2);
    const beforeEco = ecoOf(world);
    const beforeTransforms = new Map(
      world.entityIds().map((eid) => [eid, world.getTransform(eid)]),
    );

    const restored = snapshotRoundTrip(world);
    const restoredEco = ecoOf(restored);
    expect(restoredEco).toEqual(beforeEco);
    expect(restoredEco.migration.lastDay).toBe(2);
    for (const eid of restored.entityIds()) {
      expect(restored.getTransform(eid)).toEqual(beforeTransforms.get(eid));
    }

    // Restoring after the day's migration does not re-run/replay day 2.
    const restoredEid = worldEntity(restored);
    const repeat = applyDailyWildlifeDynamics(restored, restoredEid, 2);
    expect(repeat).toEqual({ migration: [], disease: [] });
    expect(ecoOf(restored)).toEqual(beforeEco);

    // Continuing both worlds on day 3 stays deterministic and identical.
    const originalDay3 = applyDailyWildlifeDynamics(world, worldEid, 3);
    const restoredDay3 = applyDailyWildlifeDynamics(restored, restoredEid, 3);
    expect(restoredDay3).toEqual(originalDay3);
    expect(ecoOf(restored)).toEqual(ecoOf(world));
    for (const kind of ["rabbit", "boar"]) {
      for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
        expect(inSpace(restored, kind, space)).toEqual(inSpace(world, kind, space));
        expect(inSpace(restored, kind, space).map((eid) => restored.getTransform(eid))).toEqual(
          inSpace(world, kind, space).map((eid) => world.getTransform(eid)),
        );
      }
    }
  });
});

describe("deterministic wildlife disease and epidemics", () => {
  it("does not roll outbreaks on days 2..12 and deterministically starts one on day 13 default", () => {
    for (let day = 2; day <= 12; day += 1) {
      for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
        expect(diseaseOutbreakRoll(day, space)).toBeGreaterThanOrEqual(
          diseaseOutbreakProbability(day),
        );
      }
    }
    expect(diseaseOutbreakRoll(13, DEFAULT_SPACE)).toBeLessThan(
      diseaseOutbreakProbability(13),
    );
    expect(diseaseOutbreakRoll(13, ISLET_SPACE)).toBeGreaterThanOrEqual(
      diseaseOutbreakProbability(13),
    );
    expect(diseaseOutbreakProbability(13)).toBeGreaterThan(
      diseaseOutbreakProbability(51),
    ); // autumn vs summer baseline? same weather clear; autumn +0.03 vs summer 0
    expect(weatherForTick(12 * DAY_LENGTH_TICKS)).toBe("clear"); // day13 boundary

    const a = makeWorld();
    const b = makeWorld();
    const resultA = applyDailyWildlifeDynamics(a, worldEntity(a), 13);
    const resultB = applyDailyWildlifeDynamics(b, worldEntity(b), 13);
    expect(resultB).toEqual(resultA);
    expect(resultA.disease).toHaveLength(1);
    const outbreak = resultA.disease[0]!;
    expect(outbreak).toMatchObject({
      day: 13,
      space: DEFAULT_SPACE,
      phase: "outbreak",
      kind: "boar",
    });
    expect(outbreak.infected).toBeGreaterThan(0);
    expect(outbreak.infected).toBeLessThanOrEqual(
      outbreak.population! - ECOLOGY_DISEASE_MIN_SPECIES_FLOOR,
    );
    expect(outbreak.prevalence).toBeGreaterThan(0);
    const ecoA = ecoOf(a);
    expect(ecoA.disease[DEFAULT_SPACE]).toMatchObject({
      active: true,
      kind: "boar",
      infected: outbreak.infected,
      peakInfected: outbreak.infected,
      outbreaks: 1,
      startedDay: 13,
      endedDay: 0,
    });
    expect(ecoA.disease[ISLET_SPACE]).toMatchObject({
      active: false,
      outbreaks: 0,
    });
    expect(ecoOf(b)).toEqual(ecoA);

    // Repeat same day emits nothing and mutates nothing.
    expect(applyDailyWildlifeDynamics(a, worldEntity(a), 13)).toEqual({
      migration: [],
      disease: [],
    });
    expect(ecoOf(a)).toEqual(ecoA);
  });

  it("transmits, recovers, kills with bounded mortality, ends and grants immunity", () => {
    const world = makeWorld();
    clearWildlife(world);
    const worldEid = worldEntity(world);
    spawnRabbits(world, 18, DEFAULT_SPACE, 301);
    const initialLiving = countInSpace(world, "rabbit", DEFAULT_SPACE);
    expect(initialLiving).toBe(18);

    const allEvents: Array<{ day: number; event: any }> = [];
    for (let day = 51; day <= 60; day += 1) {
      const result = applyDailyWildlifeDynamics(world, worldEid, day);
      for (const event of result.disease) allEvents.push({ day, event });
      const living = countInSpace(world, "rabbit", DEFAULT_SPACE);
      expect(living).toBeGreaterThanOrEqual(ECOLOGY_DISEASE_MIN_SPECIES_FLOOR);
      expect(living).toBeLessThanOrEqual(initialLiving);
      // Invalid/other spaces never have outbreaks (islet has no animals).
      expect(result.disease.every((event) => event.space === DEFAULT_SPACE)).toBe(true);
      expect(result.migration).toEqual([]);
      // Bounded events per day/space.
      expect(result.disease.length).toBeLessThanOrEqual(2);
    }

    const outbreak = allEvents.find((entry) => entry.event.phase === "outbreak")!;
    expect(outbreak).toBeDefined();
    expect(outbreak.event).toMatchObject({
      day: 51,
      space: DEFAULT_SPACE,
      kind: "rabbit",
    });
    const initialInfected = outbreak.event.infected;
    expect(initialInfected).toBeGreaterThan(0);
    const recoveries = allEvents.filter((entry) => entry.event.phase === "recovered");
    expect(recoveries.length).toBeGreaterThan(0);
    for (const recovery of recoveries) {
      expect(recovery.event.kind).toBe("rabbit");
      expect(recovery.event.count).toBeGreaterThan(0);
      expect(recovery.event.prevalence).toBeGreaterThanOrEqual(0);
      expect(recovery.event.prevalence).toBeLessThanOrEqual(1);
    }
    const ended = allEvents.find((entry) => entry.event.phase === "ended")!;
    expect(ended).toBeDefined();
    expect(ended.day - outbreak.day + 1).toBeLessThanOrEqual(ECOLOGY_DISEASE_MAX_DURATION_DAYS);
    const eco = ecoOf(world);
    const state = eco.disease[DEFAULT_SPACE]!;
    expect(state.outbreaks).toBe(1);
    expect(state.active).toBe(false);
    expect(state.endedDay).toBe(ended.day);
    expect(state.deaths).toBeGreaterThan(0);
    expect(state.deaths).toBeLessThanOrEqual(initialLiving - ECOLOGY_DISEASE_MIN_SPECIES_FLOOR);
    expect(state.recovered).toBeGreaterThan(0);
    // Transmission grew the infected pool above the initial seed.
    expect(state.peakInfected).toBeGreaterThan(initialInfected);
    expect(state.kind).toBe("rabbit");
    expect(state.immunityDays).toBeLessThanOrEqual(6);
    // Mortality never wiped the species and actual living count matches.
    expect(countInSpace(world, "rabbit", DEFAULT_SPACE)).toBe(
      initialLiving - state.deaths,
    );
    expect(countInSpace(world, "rabbit", DEFAULT_SPACE)).toBeGreaterThanOrEqual(
      ECOLOGY_DISEASE_MIN_SPECIES_FLOOR,
    );

    // A separate identical run is byte-identical (same seed/same outcomes).
    const twin = makeWorld();
    clearWildlife(twin);
    const twinEid = worldEntity(twin);
    spawnRabbits(twin, 18, DEFAULT_SPACE, 301);
    for (let day = 51; day <= 60; day += 1) {
      applyDailyWildlifeDynamics(twin, twinEid, day);
    }
    expect(ecoOf(twin)).toEqual(eco);
    expect(inSpace(twin, "rabbit", DEFAULT_SPACE)).toEqual(
      inSpace(world, "rabbit", DEFAULT_SPACE),
    );
  });

  it("reduces births while the species outbreak is active and records suppression", () => {
    const control = makeWorld();
    clearWildlife(control);
    const controlEid = worldEntity(control);
    spawnRabbits(control, 10, DEFAULT_SPACE, 401);
    const spawnedControl = applyDailyRabbitsWithEcology(
      control,
      controlEid,
      2,
      DEFAULT_SPACE,
    );
    expect(spawnedControl).toBe(2);
    expect(countInSpace(control, "rabbit", DEFAULT_SPACE)).toBe(12);

    const infected = makeWorld();
    clearWildlife(infected);
    const infectedEid = worldEntity(infected);
    spawnRabbits(infected, 10, DEFAULT_SPACE, 401);
    const eco = ecoOf(infected);
    eco.disease[DEFAULT_SPACE] = {
      active: true,
      kind: "rabbit",
      infected: 2,
      peakInfected: 2,
      population: 10,
      startedDay: 1,
      endedDay: 0,
      outbreaks: 1,
      deaths: 0,
      recovered: 0,
      birthsSuppressed: 0,
      immunityDays: 0,
      lastDay: 1,
    };
    setEcology(infected, eco);
    const spawnedInfected = applyDailyRabbitsWithEcology(
      infected,
      infectedEid,
      2,
      DEFAULT_SPACE,
    );
    expect(spawnedInfected).toBe(1);
    expect(countInSpace(infected, "rabbit", DEFAULT_SPACE)).toBe(11);
    const after = ecoOf(infected).disease[DEFAULT_SPACE]!;
    expect(after.birthsSuppressed).toBe(1);
    expect(after.active).toBe(true);
    expect(after.infected).toBe(2);
  });

  it("persists active outbreaks and continues identically after snapshot restore", () => {
    const world = makeWorld();
    clearWildlife(world);
    const worldEid = worldEntity(world);
    spawnRabbits(world, 18, DEFAULT_SPACE, 501);
    const start = applyDailyWildlifeDynamics(world, worldEid, 51);
    expect(start.disease[0]?.phase).toBe("outbreak");
    const savedEco = ecoOf(world);
    expect(savedEco.disease[DEFAULT_SPACE]!.active).toBe(true);

    const restored = snapshotRoundTrip(world);
    const restoredEid = worldEntity(restored);
    expect(ecoOf(restored)).toEqual(savedEco);
    expect(restored.getComponent(restoredEid, Ecology)).toEqual(
      world.getComponent(worldEid, Ecology),
    );

    for (let day = 52; day <= 57; day += 1) {
      const a = applyDailyWildlifeDynamics(world, worldEid, day);
      const b = applyDailyWildlifeDynamics(restored, restoredEid, day);
      expect(b).toEqual(a);
      expect(ecoOf(restored)).toEqual(ecoOf(world));
      expect(inSpace(restored, "rabbit", DEFAULT_SPACE)).toEqual(
        inSpace(world, "rabbit", DEFAULT_SPACE),
      );
    }
    expect(ecoOf(restored).disease[DEFAULT_SPACE]!.endedDay).toBeGreaterThanOrEqual(51);
  });
});

describe("multi-season ecology depth stability and metrics", () => {
  it("stays deterministic and bounded over 120 days with weather, migration and disease", () => {
    const run = (): {
      world: World;
      history: Array<Record<string, number | boolean>>;
      events: RecordedEvent[];
    } => {
      const world = makeWorld();
      const history: Array<Record<string, number | boolean>> = [];
      const events: RecordedEvent[] = [];
      for (let day = 2; day <= 120; day += 1) {
        const dayEvents: RecordedEvent[] = [];
        advanceToDay(world, day, dayEvents);
        events.push(...dayEvents);
        const eco = ecoOf(world);
        history.push({
          day,
          defaultVegetation: eco.spaces[DEFAULT_SPACE]!.vegetation,
          defaultRabbits: countInSpace(world, "rabbit", DEFAULT_SPACE),
          defaultBoars: countInSpace(world, "boar", DEFAULT_SPACE),
          isletVegetation: eco.spaces[ISLET_SPACE]!.vegetation,
          isletRabbits: countInSpace(world, "rabbit", ISLET_SPACE),
          isletBoars: countInSpace(world, "boar", ISLET_SPACE),
          migrationEvents: eco.migration.events,
          defaultOutbreaks: eco.disease[DEFAULT_SPACE]!.outbreaks,
          isletOutbreaks: eco.disease[ISLET_SPACE]!.outbreaks,
          weatherModifierDefault: eco.weather[DEFAULT_SPACE]!.modifier,
          weatherModifierIslet: eco.weather[ISLET_SPACE]!.modifier,
        });
      }
      return { world, history, events };
    };
    const first = run();
    const second = run();
    expect(second.history).toEqual(first.history);
    expect(second.events).toEqual(first.events);

    const ceilings: Record<string, number> = {
      defaultRabbits: rabbitCap(DEFAULT_SPACE) +
        Math.ceil(rabbitCap(DEFAULT_SPACE) * ECOLOGY_MIGRATION_OVER_CAP_RATIO),
      defaultBoars: boarCap(DEFAULT_SPACE) +
        Math.ceil(boarCap(DEFAULT_SPACE) * ECOLOGY_MIGRATION_OVER_CAP_RATIO),
      isletRabbits: rabbitCap(ISLET_SPACE) +
        Math.ceil(rabbitCap(ISLET_SPACE) * ECOLOGY_MIGRATION_OVER_CAP_RATIO),
      isletBoars: boarCap(ISLET_SPACE) +
        Math.ceil(boarCap(ISLET_SPACE) * ECOLOGY_MIGRATION_OVER_CAP_RATIO),
    };
    const keys = [
      "defaultRabbits",
      "defaultBoars",
      "isletRabbits",
      "isletBoars",
    ] as const;
    for (const entry of first.history) {
      for (const key of keys) {
        const value = entry[key] as number;
        expect(value).toBeGreaterThanOrEqual(1);
        expect(value).toBeLessThanOrEqual(ceilings[key]!);
      }
      expect(entry.defaultVegetation as number).toBeGreaterThanOrEqual(0);
      expect(entry.defaultVegetation as number).toBeLessThanOrEqual(
        ecologyCapacity(DEFAULT_SPACE),
      );
      expect(entry.isletVegetation as number).toBeGreaterThanOrEqual(0);
      expect(entry.isletVegetation as number).toBeLessThanOrEqual(
        ecologyCapacity(ISLET_SPACE),
      );
    }
    const finalEco = ecoOf(first.world);
    expect(finalEco.migration.events).toBeGreaterThan(0);
    expect(
      finalEco.disease[DEFAULT_SPACE]!.outbreaks +
        finalEco.disease[ISLET_SPACE]!.outbreaks,
    ).toBeGreaterThan(0);
    const seenModifiers = new Set<number>();
    for (const entry of first.history) {
      seenModifiers.add(entry.weatherModifierDefault as number);
      seenModifiers.add(entry.weatherModifierIslet as number);
    }
    for (const expectedModifier of [0, 0.04, -0.01, 0.07]) {
      expect(seenModifiers.has(expectedModifier)).toBe(true);
    }
    const eventCounts = first.events.reduce<Record<string, number>>((acc, event) => {
      acc[event.name] = (acc[event.name] ?? 0) + 1;
      return acc;
    }, {});
    expect(eventCounts.migration ?? 0).toBeGreaterThan(0);
    expect(eventCounts.migration ?? 0).toBeLessThanOrEqual(120 * 4);
    expect(eventCounts.disease ?? 0).toBeGreaterThan(0);
    expect(eventCounts.disease ?? 0).toBeLessThanOrEqual(120 * 2 * 2);
    expect(() =>
      serializeWorld(first.world, { worldId: "ecology-depth-120", gameId: survivalGame.id }),
    ).not.toThrow();
  });

  it("keeps 60-day online closed-loop state/entities identical to offline advancement", () => {
    const online = makeWorld();
    const onlineEvents: RecordedEvent[] = [];
    for (let day = 2; day <= 60; day += 1) {
      advanceToDay(online, day, onlineEvents);
    }
    const offline = makeWorld();
    advanceOffline(offline, 0, 59 * DAY_LENGTH_TICKS);

    const onlineEco = ecoOf(online);
    const offlineEco = ecoOf(offline);
    expect(offlineEco).toEqual(onlineEco);
    expect(onlineEco.migration.events).toBeGreaterThan(0);
    expect(onlineEco.disease[DEFAULT_SPACE]!.outbreaks).toBeGreaterThan(0);
    expect(onlineEco.disease[ISLET_SPACE]!.outbreaks).toBeGreaterThan(0);
    expect(
      onlineEvents.some((event) => event.name === "migration"),
    ).toBe(true);
    expect(
      onlineEvents.some(
        (event) => event.name === "disease" && event.payload?.phase === "outbreak",
      ),
    ).toBe(true);
    for (const kind of ["rabbit", "boar"]) {
      for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
        const onlineIds = inSpace(online, kind, space);
        const offlineIds = inSpace(offline, kind, space);
        expect(offlineIds).toEqual(onlineIds);
        expect(offlineIds.map((eid) => offline.getTransform(eid))).toEqual(
          onlineIds.map((eid) => online.getTransform(eid)),
        );
      }
    }
    expect(
      online.getComponent(worldEntity(online), HuntCycle),
    ).toEqual(offline.getComponent(worldEntity(offline), HuntCycle));
  });

  it("includes additive weather/migration/disease fields in trace samples and sim metrics", () => {
    const fresh = makeWorld();
    const legacySample = buildTraceSample(fresh, 0, 0);
    expect(Object.keys(legacySample.ecology![DEFAULT_SPACE]!).sort()).toEqual([
      "birthsSuppressed",
      "capacity",
      "starvationDeaths",
      "vegetation",
    ]);
    const legacyEcology = traceEcologyFromRaw(
      fresh.getComponent(worldEntity(fresh), Ecology),
    );
    expect(Object.keys(legacyEcology[DEFAULT_SPACE]!).sort()).toEqual([
      "birthsSuppressed",
      "capacity",
      "starvationDeaths",
      "vegetation",
    ]);

    const world = makeWorld();
    const worldEid = worldEntity(world);
    const ecology = ecoOf(world);
    ecology.weather[DEFAULT_SPACE] = { kind: "rain", modifier: 0.04 };
    ecology.weather[ISLET_SPACE] = { kind: "storm", modifier: 0.07 };
    ecology.migration.bySpace[DEFAULT_SPACE] = {
      in: 0,
      out: 2,
      lastSeason: "winter",
    };
    ecology.migration.bySpace[ISLET_SPACE] = {
      in: 2,
      out: 0,
      lastSeason: "winter",
    };
    ecology.disease[DEFAULT_SPACE] = {
      active: true,
      kind: "rabbit",
      infected: 3,
      peakInfected: 5,
      population: 12,
      startedDay: 20,
      endedDay: 0,
      outbreaks: 2,
      deaths: 1,
      recovered: 4,
      birthsSuppressed: 1,
      immunityDays: 0,
      lastDay: 21,
    };
    ecology.disease[ISLET_SPACE] = {
      active: false,
      kind: "boar",
      infected: 0,
      peakInfected: 2,
      population: 5,
      startedDay: 10,
      endedDay: 13,
      outbreaks: 1,
      deaths: 2,
      recovered: 2,
      birthsSuppressed: 0,
      immunityDays: 2,
      lastDay: 21,
    };
    setEcology(world, ecology);
    const sample = buildTraceSample(world, 25200, 3);
    expect(sample.ecology![DEFAULT_SPACE]).toMatchObject({
      weatherModifier: 0.04,
      weather: "rain",
      migrationOut: 2,
      migrationSeason: "winter",
      diseaseActive: true,
      diseaseKind: "rabbit",
      diseaseInfected: 3,
      diseasePrevalence: 0.25,
      diseaseOutbreaks: 2,
      diseaseDeaths: 1,
      diseaseRecovered: 4,
      diseaseBirthsSuppressed: 1,
    });
    expect(sample.ecology![ISLET_SPACE]).toMatchObject({
      weatherModifier: 0.07,
      weather: "storm",
      migrationIn: 2,
      migrationSeason: "winter",
      diseaseActive: false,
      diseaseKind: "boar",
      diseaseInfected: 0,
      diseasePrevalence: 0,
      diseaseOutbreaks: 1,
      diseaseDeaths: 2,
      diseaseRecovered: 2,
    });
    expect(sample.ecology![DEFAULT_SPACE]!.migrationIn).toBe(0);
    expect(sample.ecology![DEFAULT_SPACE]!.migrationOut).toBe(2);
    expect(sample.ecology![ISLET_SPACE]!.migrationIn).toBe(2);
    expect(sample.ecology![ISLET_SPACE]!.migrationOut).toBe(0);
    expect(sample.ecology![ISLET_SPACE]!.diseaseBirthsSuppressed).toBeUndefined();

    const sim = runEvolutionSim({ days: 1, players: 0, sampleEvery: 1200 });
    expect(sim.summary.final).not.toBeNull();
    expect(typeof sim.summary.final!.vegetationDefault).toBe("number");
    expect(typeof sim.summary.final!.weatherModifierDefault).toBe("number");
    expect(typeof sim.summary.final!.migrationEvents).toBe("number");
    expect(typeof sim.summary.final!.migrationTotalIn).toBe("number");
    expect(typeof sim.summary.final!.diseaseOutbreaks).toBe("number");
    expect(typeof sim.summary.final!.diseaseDeaths).toBe("number");
    expect(typeof sim.summary.final!.diseasePrevalenceDefault).toBe("number");
    expect(sim.summary.vegetation).toEqual({
      default: expect.any(Number),
      islet: expect.any(Number),
    });
    expect(sim.summary.weatherModifiers).toEqual({
      default: expect.any(Number),
      islet: expect.any(Number),
    });
    expect(sim.summary.migration).toMatchObject({
      events: expect.any(Number),
      totalIn: expect.any(Number),
      totalOut: expect.any(Number),
    });
    expect(sim.summary.migration).toHaveProperty("lastSeason");
    expect(sim.summary.disease).toMatchObject({
      activeSpaces: expect.any(Number),
      outbreaks: expect.any(Number),
      deaths: expect.any(Number),
      recovered: expect.any(Number),
      birthsSuppressed: expect.any(Number),
      prevalence: {
        default: expect.any(Number),
        islet: expect.any(Number),
      },
    });
  });
});

