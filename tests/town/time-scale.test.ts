import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Time-scale decoupling tests.
 *
 * Default `TOWN_TICKS_PER_DAY` stays 2400 (legacy fast labs). Real-time scale
 * is `TOWN_TICKS_PER_DAY = 1728000` with `TICK_RATE = 20` (1 game second = 1
 * real second, 20 ticks/game second). Tests load fresh module graphs with
 * `vi.resetModules()` so the module-load env is re-read.
 */

type TownModule = typeof import("../../games/town/index.js");
type ContentModule = typeof import("../../games/town/content.js");
type WorldModule = typeof import("../../src/core/world.js");
type ServerModule = typeof import("../../src/server/world-server.js");
type SnapshotModule = typeof import("../../src/persistence/snapshot.js");
type LoggerModule = typeof import("../../src/core/logger.js");

interface LoadedTown {
  town: TownModule;
  World: WorldModule["World"];
  WorldServer: ServerModule["WorldServer"];
  serializeWorld: SnapshotModule["serializeWorld"];
  silentLogger: LoggerModule["silentLogger"];
}

function withEnv<T>(ticksPerDay: string | number | undefined, fn: () => Promise<T>): Promise<T> {
  if (ticksPerDay === undefined) delete process.env.TOWN_TICKS_PER_DAY;
  else process.env.TOWN_TICKS_PER_DAY = String(ticksPerDay);
  return fn();
}

async function loadContent(ticksPerDay?: string | number): Promise<ContentModule> {
  vi.resetModules();
  return withEnv(ticksPerDay, () => import("../../games/town/content.js"));
}

async function loadTown(ticksPerDay?: string | number): Promise<LoadedTown> {
  vi.resetModules();
  return withEnv(ticksPerDay, async () => {
    const [town, core, server, snapshot, logger] = await Promise.all([
      import("../../games/town/index.js"),
      import("../../src/core/world.js"),
      import("../../src/server/world-server.js"),
      import("../../src/persistence/snapshot.js"),
      import("../../src/core/logger.js"),
    ]);
    return {
      town,
      World: core.World,
      WorldServer: server.WorldServer,
      serializeWorld: snapshot.serializeWorld,
      silentLogger: logger.silentLogger,
    };
  });
}

function makeServer(
  loaded: LoadedTown,
  options: { residentCount?: number; wildlifeCount?: number; domesticCount?: number } = {},
) {
  const { town } = loaded;
  const game = town.createTownGame({
    seed: town.DEFAULT_TOWN_SEED,
    residentCount: options.residentCount ?? 1,
    wildlifeCount: options.wildlifeCount ?? 0,
    domesticCount: options.domesticCount ?? 0,
  });
  const server = new loaded.WorldServer({
    game,
    worldId: "town-time-scale-test",
    tickRate: 20,
    viewRadius: town.TOWN_DEFAULT_VIEW_RADIUS,
    logger: loaded.silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { server, world, worldEid };
}

function stepN(server: { step(): void }, count: number): void {
  for (let i = 0; i < count; i += 1) server.step();
}

function makeSim(town: TownModule) {
  const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
  const resolved = town.resolveTownGameOptions({
    seed: town.DEFAULT_TOWN_SEED,
    residentCount: 1,
    wildlifeCount: 0,
    domesticCount: 0,
  });
  return town.createTownSim(
    town.DEFAULT_TOWN_SEED,
    map,
    { residents: 1, wildlife: 0, domestic: 0 },
    resolved.mutationRate,
    resolved.human,
  );
}

function straightWalkPath(town: TownModule, map: ReturnType<TownModule["generateTownMap"]>): number[] {
  for (let y = 54; y <= 73; y += 1) {
    for (let x = 56; x <= 62; x += 1) {
      const tiles: number[] = [];
      let ok = true;
      for (let k = 0; k < 14; k += 1) {
        if (!town.isWalkableTile(map, x + k, y)) {
          ok = false;
          break;
        }
        tiles.push(y * map.width + (x + k));
      }
      if (ok) return tiles;
    }
  }
  throw new Error("no straight walkable path found in plaza");
}

function walkAlongPath(loaded: LoadedTown, steps: number) {
  const { town } = loaded;
  const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
  const path = straightWalkPath(town, map);
  const startTile = path[0]!;
  const startX = (startTile % map.width) + 0.5;
  const startY = Math.floor(startTile / map.width) + 0.5;
  const world = new loaded.World();
  const eid = world.createEntity("resident", {
    transform: { x: startX, y: startY, space: town.TOWN_SPACE },
  });
  const motion = {
    path: path.slice(1),
    pathPos: 0,
    destTile: path[path.length - 1]!,
    destKey: "time-scale-test",
  };
  for (let i = 0; i < steps; i += 1) {
    town.advanceAlongPath(world, eid, motion, town.RESIDENT_STEP, map);
  }
  const transform = world.getTransform(eid)!;
  return { world, eid, motion, startX, startY, x: transform.x, y: transform.y };
}

afterEach(() => {
  delete process.env.TOWN_TICKS_PER_DAY;
  vi.resetModules();
});

describe("town time-scale env/config", () => {
  it("defaults to legacy 2400 ticks/day and exports identity scale helpers", async () => {
    const content = await loadContent();
    expect(content.TOWN_TICKS_PER_DAY).toBe(2400);
    expect(content.LEGACY_TOWN_TICKS_PER_DAY).toBe(2400);
    expect(content.TOWN_TIME_SCALE).toBe(1);
    expect(content.townTicks(137)).toBe(137);
    expect(content.townRate(-0.06)).toBe(-0.06);
    expect(content.TICKS_PER_HOUR).toBe(100);
    expect(content.WEATHER_SEGMENT_TICKS).toBe(300);
    expect(content.EAT_DURATION_TICKS).toBe(12);
    expect(content.SECURITY_RESPONSE_TICKS).toBe(60);
    expect(content.SPECIES_LIFECYCLE.rabbit.maturityTicks).toBe(2400);
    expect(content.NEED_RATES.hunger).toBe(-0.06);
    expect(content.TOWN_MOTION_TIME_SCALE).toBe(1);
    expect(content.townMotionRate(0.95)).toBe(0.95);
    expect(content.RESIDENT_WALK_STEP).toBe(0.95);
    expect(content.RESIDENT_RUN_STEP).toBe(1.75);
    expect(content.RESIDENT_STEP).toBe(0.95);
    expect(content.VISITOR_WALK_STEP).toBe(0.7);
    expect(content.VISITOR_RUN_STEP).toBeCloseTo(1.05, 12);
    expect(content.VISITOR_STEP).toBe(0.7);

    expect(content.dayForTick(0)).toBe(1);
    expect(content.dayForTick(2400)).toBe(2);
    expect(content.tickForMinute(1, 600)).toBe(1000);
    const clock = content.clockForTick(1000);
    expect(clock).toEqual({ day: 1, minuteOfDay: 600, phase: "day", weekday: 0 });
    expect(content.seasonForDay(1)).toBe("spring");
    expect(content.seasonForDay(9)).toBe("summer");
    expect(content.seasonForDay(17)).toBe("autumn");
    expect(content.seasonForDay(25)).toBe("winter");
  });

  it("validates TOWN_TICKS_PER_DAY integer range with clear errors", async () => {
    for (const invalid of ["abc", "0", "239", "1728001", "240.5", "1e9"]) {
      await expect(loadContent(invalid)).rejects.toThrow(/Invalid TOWN_TICKS_PER_DAY/);
    }
    const content = await loadContent("1728000");
    expect(content.TOWN_TICKS_PER_DAY).toBe(1_728_000);
  });

  it("models realtime 1,728,000 ticks/day at 20 tps as 1 game second = 1 real second", async () => {
    const legacy = await loadContent();
    const legacyWeather = new Map<string, string>();
    const seed = 0x70a1d0;
    for (const day of [1, 2, 9]) {
      for (const minute of [0, 180, 360, 540, 720, 900, 1080, 1260]) {
        legacyWeather.set(
          `${day}:${minute}`,
          legacy.weatherForTick(legacy.tickForMinute(day, minute), seed),
        );
      }
    }

    const content = await loadContent("1728000");
    expect(content.TOWN_TICKS_PER_DAY).toBe(1_728_000);
    expect(content.TOWN_TIME_SCALE).toBe(720);
    expect(content.TICKS_PER_HOUR).toBe(72_000);
    expect(content.WEATHER_SEGMENT_TICKS).toBe(216_000);
    expect(content.townTicks(12)).toBe(8640);
    expect(content.townRate(-0.06)).toBeCloseTo(-0.06 / 720, 15);
    // Locomotion is capped at 10x (interactive realtime speed) instead of 720x.
    expect(content.TOWN_MOTION_TIME_SCALE_CAP).toBe(10);
    expect(content.TOWN_MOTION_TIME_SCALE).toBe(10);
    expect(content.townMotionRate(0.95)).toBeCloseTo(0.095, 15);
    expect(content.RESIDENT_WALK_STEP).toBeCloseTo(0.095, 15);
    expect(content.RESIDENT_RUN_STEP).toBeCloseTo(0.175, 15);
    expect(content.RESIDENT_STEP).toBeCloseTo(0.095, 15);
    expect(content.VISITOR_WALK_STEP).toBeCloseTo(0.14, 15);
    expect(content.VISITOR_RUN_STEP).toBeCloseTo(0.28, 15);
    expect(content.VISITOR_STEP).toBeCloseTo(0.14, 15);
    expect(content.NEED_RATES.hunger).toBeCloseTo(-0.06 / 720, 15);
    expect(content.SPECIES_DEFS.deer.walkSpeed).toBeCloseTo(0.22 / 10, 15);
    expect(content.SPECIES_DEFS.deer.runSpeed).toBeCloseTo(0.46 / 10, 15);
    expect(content.SPECIES_LIFECYCLE.rabbit.maturityTicks).toBe(2400 * 720);
    expect(content.SPECIES_LIFECYCLE.rabbit.gestationTicks).toBe(1200 * 720);
    expect(content.SECURITY_RESPONSE_TICKS).toBe(60 * 720);
    expect(content.EAT_DURATION_TICKS).toBe(12 * 720);
    // Content payload exposes live ticksPerDay for the dashboard.
    const payload = content.buildTownContentPayload([], [], { wildlife: 0, domestic: 0 });
    expect(payload.ticksPerDay).toBe(1_728_000);
    // Operational (non-game-time) constants stay unscaled.
    expect(content.MAX_TOWN_EVENTS_PER_TICK).toBe(4);
    expect(content.TALK_VISITOR_COOLDOWN_TICKS).toBe(2);
    expect(content.TALK_RESIDENT_COOLDOWN_TICKS).toBe(20);
    expect(content.TRADE_VISITOR_COOLDOWN_TICKS).toBe(2);
    expect(content.QUEST_VISITOR_COOLDOWN_TICKS).toBe(1);

    // 20 ticks real per second at 20 tps; 1 tick = 0.05 game seconds.
    const ticksPerGameSecond = content.TOWN_TICKS_PER_DAY / 86_400;
    expect(ticksPerGameSecond).toBe(20);
    expect(1 / ticksPerGameSecond).toBe(0.05);
    // 1 game day = 24 real hours at 20 tps.
    expect(content.TOWN_TICKS_PER_DAY / 20).toBe(86_400);
    const oneMinute = content.TOWN_TICKS_PER_DAY / 1440;
    expect(oneMinute).toBe(1200);
    expect(content.tickForMinute(1, 0)).toBe(0);
    expect(content.tickForMinute(1, 360)).toBe(432_000);
    expect(content.clockForTick(432_000).minuteOfDay).toBe(360);
    expect(content.clockForTick(432_000).phase).toBe("dawn");
    expect(content.clockForTick(504_000)).toMatchObject({ minuteOfDay: 420, phase: "day" });
    expect(content.clockForTick(1_368_000)).toMatchObject({ minuteOfDay: 1140, phase: "dusk" });
    expect(content.clockForTick(1_584_000)).toMatchObject({ minuteOfDay: 1320, phase: "night" });
    expect(content.dayForTick(1_727_999)).toBe(1);
    expect(content.dayForTick(1_728_000)).toBe(2);
    expect(content.tickForMinute(2, 0)).toBe(1_728_000);
    expect(content.clockForTick(content.tickForMinute(1, 720))).toMatchObject({
      day: 1,
      minuteOfDay: 720,
      phase: "day",
      weekday: 0,
    });

    // Calendar/season and deterministic weather are identical per game time.
    for (const day of [1, 2, 9]) {
      for (const minute of [0, 180, 360, 540, 720, 900, 1080, 1260]) {
        const tick = content.tickForMinute(day, minute);
        expect(content.weatherForTick(tick, seed)).toBe(legacyWeather.get(`${day}:${minute}`));
      }
      expect(content.seasonForDay(day)).toBe(legacy.seasonForDay(day));
      expect(content.yearForDay(day)).toBe(legacy.yearForDay(day));
    }
  });
});

describe("town time-scale behavioral parity (default 2400 vs scale 10 = 24000)", () => {
  it("scales sleeping need decay/emotions per game time with no accumulator loss", async () => {
    const run = async (ticksPerDay: number | undefined, steps: number) => {
      const loaded = await loadTown(ticksPerDay);
      const { server, world } = makeServer(loaded);
      const [eid] = world.query(loaded.town.ResidentInfo);
      stepN(server, steps);
      const needs = world.getComponent(eid!, loaded.town.ResidentNeeds)!;
      const state = world.getComponent(eid!, loaded.town.ResidentState)!;
      const motion = world.getComponent(eid!, loaded.town.ResidentMotion)!;
      const emotions = world.getComponent(eid!, loaded.town.Emotions)!;
      return {
        clock: loaded.town.clockForTick(world.tick),
        needs,
        state,
        emotions,
        acc: {
          hunger: motion.accHunger,
          thirst: motion.accThirst,
          energy: motion.accEnergy,
          social: motion.accSocial,
          hygiene: motion.accHygiene,
        },
      };
    };
    const base = await run(undefined, 100);
    const scaled = await run(24000, 1000);
    expect(base.state.activity).toBe("sleeping");
    expect(scaled.state).toEqual(base.state);
    expect(scaled.clock).toEqual(base.clock);
    expect(scaled.needs).toEqual(base.needs);
    expect(scaled.emotions).toEqual(base.emotions);
    expect(scaled.acc.hunger).toBeCloseTo(base.acc.hunger, 9);
    expect(scaled.acc.thirst).toBeCloseTo(base.acc.thirst, 9);
    expect(scaled.acc.hygiene).toBeCloseTo(base.acc.hygiene, 9);
    expect(scaled.acc.social).toBeCloseTo(base.acc.social, 9);
    expect(Math.abs(scaled.acc.thirst)).toBeGreaterThan(0.02);
  });

  it("preserves schedule transitions, eating duration, needs and movement per game time", async () => {
    const run = async (ticksPerDay: number | undefined, steps: number) => {
      const loaded = await loadTown(ticksPerDay);
      const { server, world } = makeServer(loaded);
      const [eid] = world.query(loaded.town.ResidentInfo);
      let eatingTicks = 0;
      let breakfastSeen = false;
      for (let i = 0; i < steps; i += 1) {
        server.step();
        const state = world.getComponent(eid!, loaded.town.ResidentState)!;
        if (state.activity === "eating") {
          eatingTicks += 1;
          if (state.goal === "breakfast") breakfastSeen = true;
        }
      }
      return {
        clock: loaded.town.clockForTick(world.tick),
        state: world.getComponent(eid!, loaded.town.ResidentState)!,
        needs: world.getComponent(eid!, loaded.town.ResidentNeeds)!,
        transform: world.getTransform(eid!)!,
        eatingTicks,
        breakfastSeen,
      };
    };
    const base = await run(undefined, 600);
    const scaled = await run(24000, 6000);
    expect(base.clock.minuteOfDay).toBe(360);
    expect(scaled.clock).toEqual(base.clock);
    expect(base.breakfastSeen).toBe(true);
    expect(scaled.breakfastSeen).toBe(true);
    expect(scaled.eatingTicks).toBe(base.eatingTicks * 10);
    expect(scaled.state.activity).toBe(base.state.activity);
    expect(scaled.state.goal).toBe(base.state.goal);
    expect(scaled.state.placeId).toBe(base.state.placeId);
    expect(Math.abs(scaled.transform.x - base.transform.x)).toBeLessThan(1e-4);
    // Same-path distance differs only by discrete minute-boundary phase (<1 legacy step).
    expect(Math.abs(scaled.transform.y - base.transform.y)).toBeLessThan(1.5);
    for (const key of ["hunger", "thirst", "energy", "social", "hygiene"] as const) {
      expect(Math.abs(scaled.needs[key] - base.needs[key])).toBeLessThanOrEqual(1);
    }
  });

  it("preserves animal satiety/forage intake and age timing per game time", async () => {
    const run = async (ticksPerDay: number | undefined, steps: number) => {
      const loaded = await loadTown(ticksPerDay);
      const { town } = loaded;
      const { server, world, worldEid } = makeServer(loaded, {
        residentCount: 1,
        wildlifeCount: 4,
        domesticCount: 0,
      });
      const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
      const animals = world.query(town.AnimalInfo);
      const before: Array<{ satiety: number; age: number }> = [];
      for (const aeid of animals) {
        world.setComponent(aeid, town.AnimalState, { behavior: "sleeping" });
        const info = world.getComponent(aeid, town.AnimalInfo)!;
        const motion =
          world.getComponent(aeid, town.AnimalMotion) ??
          town.ensureAnimalMotion(world, aeid, info, map);
        motion.nextDecisionTick = Number.MAX_SAFE_INTEGER;
        motion.nextFleeCheckTick = Number.MAX_SAFE_INTEGER;
        motion.nextHuntCheckTick = Number.MAX_SAFE_INTEGER;
        motion.fleeUntilTick = 0;
        motion.busyUntilTick = 0;
        const life = world.getComponent(aeid, town.AnimalLifecycle)!;
        before.push({ satiety: life.satiety, age: life.ageTicks });
      }
      const forageBefore = town.totalForageBiomass(world.getComponent(worldEid, town.TownForage)!);
      stepN(server, steps);
      const after = animals.map((aeid, index) => {
        const life = world.getComponent(aeid, town.AnimalLifecycle)!;
        return {
          satiety: life.satiety,
          ageDelta: life.ageTicks - before[index]!.age,
        };
      });
      const forageAfter = town.totalForageBiomass(world.getComponent(worldEid, town.TownForage)!);
      return { after, forageDelta: forageBefore - forageAfter };
    };
    const base = await run(undefined, 100);
    const scaled = await run(24000, 1000);
    expect(scaled.after).toHaveLength(base.after.length);
    for (let i = 0; i < base.after.length; i += 1) {
      const a = base.after[i]!;
      const b = scaled.after[i]!;
      expect(b.ageDelta).toBe(a.ageDelta * 10);
      // Legacy scale rounds satiety to 3 decimals and local patche boundaries
      // quantize the last bite; tolerance covers that discretization.
      expect(Math.abs(b.satiety - a.satiety)).toBeLessThan(0.1);
    }
    // Local ecology grows on staggered wake slots, so a partial-hour snapshot
    // may be net-positive or net-negative; parity is what matters here.
    expect(Math.abs(scaled.forageDelta - base.forageDelta)).toBeLessThan(0.05);
    expect(Number.isFinite(base.forageDelta)).toBe(true);
  });

  it("preserves work attendance and daily wage settlement per game time", async () => {
    const run = async (ticksPerDay: number | undefined, scale: number) => {
      const loaded = await loadTown(ticksPerDay);
      const { town } = loaded;
      const { server, world } = makeServer(loaded);
      const [eid] = world.query(town.ResidentInfo);
      stepN(server, 1000 * scale);
      const info = world.getComponent(eid!, town.ResidentInfo)!;
      const econ = world.getComponent(eid!, town.ResidentEconomy)!;
      const motion = world.getComponent(eid!, town.ResidentMotion)!;
      const worked = econ.workTicksToday + motion.economyWorkAcc;
      const shift = town.ROLE_DEFS[info.role].shift!;
      const expected = Math.max(
        1,
        Math.round(((shift.endMin - shift.startMin) * town.TOWN_TICKS_PER_DAY) / 1440),
      );
      const sim = makeSim(town);
      const summary = town.settleTownDay(world, sim, 1, 2, "clear", { tick: world.tick });
      return {
        worked,
        expected,
        attendance: worked / expected,
        workersPaid: summary.workersPaid,
        wagesPaid: summary.wagesPaid,
        wallet: world.getComponent(eid!, town.ResidentEconomy)!.wallet,
      };
    };
    const base = await run(undefined, 1);
    const scaled = await run(24000, 10);
    expect(base.expected).toBeGreaterThan(0);
    expect(scaled.expected).toBe(base.expected * 10);
    expect(Math.abs(scaled.attendance - base.attendance)).toBeLessThan(0.01);
    expect(scaled.workersPaid).toBe(base.workersPaid);
    expect(scaled.wagesPaid).toBe(base.wagesPaid);
    expect(scaled.wallet).toBe(base.wallet);
  });

  it("keeps day-based crops/human/animal lifecycle units aligned per game day", async () => {
    const mapDay = async (ticksPerDay: number | undefined, scale: number) => {
      const loaded = await loadTown(ticksPerDay);
      const { town } = loaded;
      const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
      const crops = town.createInitialCrops(map, town.DEFAULT_TOWN_SEED);
      const weather = town.weatherForTick(town.tickForMinute(2, 360), town.DEFAULT_TOWN_SEED);
      const cropResult = town.advanceCropsDay(crops, 2, weather, 1, 40, town.DEFAULT_TOWN_SEED);
      const animalGenome = town.founderAnimalGenome(town.DEFAULT_TOWN_SEED, "rabbit", 3);
      const animalLife = town.founderAnimalLifecycle(town.DEFAULT_TOWN_SEED, "rabbit", 3, animalGenome);
      const newborn = town.newbornAnimalLifecycle(
        "rabbit",
        animalGenome,
        1000 * scale,
        "female",
        1,
      );
      const residentGenome = town.founderResidentGenome(
        town.DEFAULT_TOWN_SEED,
        0,
        { id: "r01" },
      );
      const lifespan = town.effectiveResidentLifespanTicks(
        town.DEFAULT_TOWN_SEED,
        { id: "r01" },
        residentGenome,
        town.DEFAULT_TOWN_HUMAN_LIFECYCLE,
      );
      return {
        weather,
        cropPlots: cropResult.crops.plots,
        harvests: cropResult.harvests,
        species: {
          maturityTicks: town.SPECIES_LIFECYCLE.rabbit.maturityTicks,
          lifespanTicks: town.SPECIES_LIFECYCLE.rabbit.lifespanTicks,
          gestationTicks: town.SPECIES_LIFECYCLE.rabbit.gestationTicks,
          matingCooldownTicks: town.SPECIES_LIFECYCLE.rabbit.matingCooldownTicks,
        },
        founderAnimal: {
          maturity: animalLife.maturityTicks,
          lifespan: animalLife.lifespanTicks,
        },
        newborn: {
          maturity: newborn.maturityTicks,
          cooldownDelta: newborn.reproductionCooldownUntilTick - 1000 * scale,
        },
        human: {
          gestation: town.humanGestationTicks(town.DEFAULT_TOWN_HUMAN_LIFECYCLE),
          birthCooldown: town.humanBirthCooldownTicks(),
          lifespan,
          lifespanDays: lifespan / town.TOWN_TICKS_PER_DAY,
        },
      };
    };
    const base = await mapDay(undefined, 1);
    const scaled = await mapDay(24000, 10);
    expect(scaled.weather).toBe(base.weather);
    expect(scaled.cropPlots).toEqual(base.cropPlots);
    expect(scaled.harvests).toEqual(base.harvests);
    for (const key of ["maturityTicks", "lifespanTicks", "gestationTicks", "matingCooldownTicks"] as const) {
      expect(scaled.species[key]).toBe(base.species[key] * 10);
    }
    expect(scaled.founderAnimal.maturity).toBe(base.founderAnimal.maturity * 10);
    // Lifespan includes Math.round at the live tick scale; allow sub-tick rounding.
    expect(Math.abs(scaled.founderAnimal.lifespan - base.founderAnimal.lifespan * 10)).toBeLessThanOrEqual(10);
    expect(scaled.newborn.maturity).toBe(base.newborn.maturity * 10);
    expect(scaled.newborn.cooldownDelta).toBe(scaled.newborn.maturity);
    expect(base.newborn.cooldownDelta).toBe(base.newborn.maturity);
    expect(scaled.newborn.cooldownDelta).toBe(base.newborn.cooldownDelta * 10);
    expect(scaled.human.gestation).toBe(base.human.gestation * 10);
    expect(scaled.human.birthCooldown).toBe(base.human.birthCooldown * 10);
    expect(Math.abs(scaled.human.lifespanDays - base.human.lifespanDays)).toBeLessThan(1e-3);
  });

  it("fires day rollover settlement and the 06:00 daily lifecycle at equivalent game time", async () => {
    const run = async (ticksPerDay: number | undefined) => {
      const loaded = await loadTown(ticksPerDay);
      const { town } = loaded;
      const { server, world, worldEid } = makeServer(loaded, { residentCount: 2 });
      // Jump to the day-2 06:00 boundary (world tick +1 per step); the daily
      // economy settlement and 06:00 lifecycle pass must both fire on day 2.
      world.setTick(town.tickForMinute(2, 360) - 1);
      stepN(server, 2);
      return {
        clock: world.getComponent(worldEid, town.TownClock)!,
        lastSettledDay: world.getComponent(worldEid, town.TownEconomy)!.lastSettledDay,
        lastLifecycleDay: world.getComponent(worldEid, town.TownDemography)!.lastLifecycleDay,
        cropsDay: world.getComponent(worldEid, town.TownCrops)!.lastGrowthDay,
      };
    };
    const base = await run(undefined);
    const scaled = await run(24000);
    for (const result of [base, scaled]) {
      expect(result.clock.day).toBe(2);
      expect(result.clock.minuteOfDay).toBeGreaterThanOrEqual(360);
      expect(result.lastSettledDay).toBe(2);
      expect(result.lastLifecycleDay).toBe(2);
      // Day-2 tick settles day 1 (crops pass runs for settledDay=1).
      expect(result.cropsDay).toBe(1);
    }
    expect(scaled.clock).toEqual(base.clock);
  });
});

describe("town realtime scale (1,728,000 ticks/day, scale 720)", () => {
  it("keeps 1x/10x movement parity and caps realtime locomotion at interactive speed", async () => {
    const legacy = await loadTown();
    const base = walkAlongPath(legacy, 1);
    const baseDelta = base.x - base.startX;
    expect(baseDelta).toBeGreaterThan(0.9);
    expect(base.motion.pathPos).toBe(0);

    // Scale 10 is still within the locomotion cap: same distance per game time.
    const slowLab = await loadTown("24000");
    const parity = walkAlongPath(slowLab, 10);
    expect(parity.x - parity.startX).toBeCloseTo(baseDelta, 4);
    expect(Math.abs(parity.y - base.y)).toBeLessThan(1e-6);

    // Realtime (720x): locomotion uses the 10x motion cap = 0.095 tiles/tick,
    // ~1.9 tiles/s at 20 Hz instead of the unusable 0.0013 tiles/tick
    // (one tile per ~38 real seconds).
    const realtime = await loadTown("1728000");
    const fiveSeconds = walkAlongPath(realtime, 100);
    expect(fiveSeconds.x - fiveSeconds.startX).toBeCloseTo(0.095 * 100, 3);
    expect(fiveSeconds.x - fiveSeconds.startX).toBeGreaterThan(8);
    expect(realtime.town.VISITOR_WALK_STEP).toBeCloseTo(0.14, 12);
    expect(realtime.town.VISITOR_RUN_STEP).toBeCloseTo(0.28, 12);
    expect(realtime.town.VISITOR_WALK_STEP * 20).toBeCloseTo(2.8, 12);
    expect(realtime.town.VISITOR_RUN_STEP * 20).toBeCloseTo(5.6, 12);
    const tenLegacy = walkAlongPath(legacy, 10);
    expect(tenLegacy.x - tenLegacy.startX).toBeCloseTo(9.5, 3);
    const tenOldTicksScaled = walkAlongPath(realtime, 2400);
    expect(tenOldTicksScaled.x - tenOldTicksScaled.startX).toBeGreaterThan(12);
  });

  it("runs 20 Hz smoothly: 1200 ticks = 1 game minute, movement and needs accumulate", async () => {
    const loaded = await loadTown("1728000");
    const { town } = loaded;
    expect(town.EAT_DURATION_TICKS).toBe(8640);
    const { server, world } = makeServer(loaded);
    const [eid] = world.query(town.ResidentInfo);
    const startX = world.getTransform(eid!)!.x;
    const startY = world.getTransform(eid!)!.y;
    // 07:00 game time (awake, work shift active).
    world.setTick(town.tickForMinute(1, 420));
    stepN(server, 1200);
    expect(town.clockForTick(world.tick).minuteOfDay).toBe(421);
    const midTransform = world.getTransform(eid!)!;
    const midDistance = Math.hypot(midTransform.x - startX, midTransform.y - startY);
    // Realtime locomotion (motion cap 10x, ~1.9 tiles/s) covers dozens of
    // tiles in 60 real seconds instead of freezing at ~1.6 tiles.
    expect(midDistance).toBeGreaterThan(5);
    expect(midDistance).toBeLessThan(120);
    const midMotion = world.getComponent(eid!, town.ResidentMotion)!;
    expect(midMotion.accHunger).toBeLessThan(-0.05);
    expect(midMotion.accHunger).toBeGreaterThan(-0.15);
    expect(Number.isFinite(midMotion.accThirst)).toBe(true);
    // 1 game minute = 60 real seconds at 20 tps; 1 tick = 0.05 game seconds.
    expect(1200 / 20).toBe(60);

    // Keep running awake for 10.5 game minutes; integer hunger must drop by at
    // least 1 point (no per-tick rounding to zero).
    stepN(server, 11_400);
    const needs = world.getComponent(eid!, town.ResidentNeeds)!;
    expect(needs.hunger).toBeLessThanOrEqual(81);
    expect(needs.thirst).toBeLessThanOrEqual(80);
    for (const value of [needs.hunger, needs.thirst, needs.energy, needs.social, needs.hygiene]) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
  });

  it("keeps 720-tick animal satiety/forage intake close to 1 legacy tick", async () => {
    const legacy = await loadTown();
    const realtime = await loadTown("1728000");
    const run = async (loaded: LoadedTown, steps: number) => {
      const { town } = loaded;
      const { server, world, worldEid } = makeServer(loaded, {
        residentCount: 1,
        wildlifeCount: 4,
        domesticCount: 0,
      });
      const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
      const animals = world.query(town.AnimalInfo);
      const before: number[] = [];
      for (const aeid of animals) {
        world.setComponent(aeid, town.AnimalState, { behavior: "sleeping" });
        const info = world.getComponent(aeid, town.AnimalInfo)!;
        const motion =
          world.getComponent(aeid, town.AnimalMotion) ??
          town.ensureAnimalMotion(world, aeid, info, map);
        motion.nextDecisionTick = Number.MAX_SAFE_INTEGER;
        motion.nextFleeCheckTick = Number.MAX_SAFE_INTEGER;
        motion.nextHuntCheckTick = Number.MAX_SAFE_INTEGER;
        before.push(world.getComponent(aeid, town.AnimalLifecycle)!.satiety);
      }
      const forageBefore = town.totalForageBiomass(world.getComponent(worldEid, town.TownForage)!);
      stepN(server, steps);
      const after = animals.map((aeid) => world.getComponent(aeid, town.AnimalLifecycle)!.satiety);
      const forageDelta =
        forageBefore - town.totalForageBiomass(world.getComponent(worldEid, town.TownForage)!);
      return { before, after, forageDelta };
    };
    const base = await run(legacy, 1);
    const scaled = await run(realtime, 720);
    for (let i = 0; i < base.before.length; i += 1) {
      const baseChange = base.after[i]! - base.before[i]!;
      const scaledChange = scaled.after[i]! - scaled.before[i]!;
      expect(Math.abs(baseChange - scaledChange)).toBeLessThan(0.01);
    }
    expect(Math.abs(scaled.forageDelta - base.forageDelta)).toBeLessThan(0.01);
    expect(base.forageDelta).toBeGreaterThan(0);
  });

  it("offline advance is deterministic at realtime scale (60 real seconds and 1 game day) and conserves money", async () => {
    const loaded = await loadTown("1728000");
    const { town } = loaded;
    const make = () => {
      const { server, world, worldEid } = makeServer(loaded, {
        residentCount: 2,
        wildlifeCount: 4,
        domesticCount: 2,
      });
      stepN(server, 20);
      return { world, worldEid };
    };
    const runOffline = (world: { setTick(tick: number): void }, toTick: number) => {
      world.setTick(toTick);
      town.advanceTownOffline(
        world as never,
        {
          fromTick: 20,
          toTick,
          elapsedTicks: toTick - 20,
          elapsedMs: (toTick - 20) * 50,
          appliedMs: (toTick - 20) * 50,
          tickRate: 20,
        },
        town.DEFAULT_TOWN_SEED,
      );
      const snapshot = JSON.parse(
        JSON.stringify(
          loaded.serializeWorld(world as never, { worldId: "town-time-scale-test", gameId: "town" }),
        ),
      ) as Record<string, unknown>;
      delete snapshot.savedAt;
      return JSON.stringify(snapshot);
    };

    // 60 real seconds at 20 tps = 1200 ticks = 1 game minute at realtime scale.
    const a = make();
    const b = make();
    const snapA = runOffline(a.world, 1220);
    const snapB = runOffline(b.world, 1220);
    expect(snapA).toBe(snapB);
    expect(town.clockForTick(a.world.tick)).toMatchObject({ day: 1, minuteOfDay: 1 });
    expect(a.world.getComponent(a.worldEid, town.TownClock)).toMatchObject({
      day: 1,
      minuteOfDay: 1,
    });
    expect(town.auditTownMoney(a.world as never)?.conserved).toBe(true);

    // One full real day offline = 1,728,000 ticks = 1 game day: day-based
    // systems advance exactly one day and remain deterministic.
    const c = make();
    const d = make();
    const daySnapC = runOffline(c.world, 1_728_020);
    const daySnapD = runOffline(d.world, 1_728_020);
    expect(daySnapC).toBe(daySnapD);
    expect(town.clockForTick(c.world.tick)).toMatchObject({ day: 2, minuteOfDay: 0 });
    expect(c.world.getComponent(c.worldEid, town.TownClock)).toMatchObject({
      day: 2,
      minuteOfDay: 0,
    });
    expect(c.world.getComponent(c.worldEid, town.TownEconomy)!.lastSettledDay).toBe(2);
    expect(c.world.getComponent(c.worldEid, town.TownCrops)!.lastGrowthDay).toBe(2);
    expect(c.world.getComponent(c.worldEid, town.TownForage)!.lastRegrowthDay).toBe(2);
    expect(town.auditTownMoney(c.world as never)?.conserved).toBe(true);
  });
});
