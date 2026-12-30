import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  CLINIC_TREATMENT_FEE,
  DEFAULT_TOWN_SEED,
  Emotions,
  HAZARD_DAILY_MINUTE,
  HEALTH_DAILY_MINUTE,
  ILLNESS_KINDS,
  INCIDENT_KINDS,
  ResidentEconomy,
  ResidentHealth,
  ResidentInfo,
  ResidentMemory,
  ResidentNeeds,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  SECURITY_MAX_THEFT_LOSS,
  TOWN_TICKS_PER_DAY,
  TownCrops,
  TownDemography,
  TownEconomy,
  TownForage,
  TownHazards,
  TownHealth,
  TownInteriors,
  TownSecurity,
  TownStats,
  WORKER_ROLES,
  advanceTownOffline,
  applyHazardDayEffects,
  auditTownMoney,
  buildObservation,
  computeTemperature,
  createTownGame,
  generateTownMap,
  guardCoveragePreview,
  initialResidentRoleCounts,
  isSymptomatic,
  rollHazardForDay,
  seasonForDay,
  temperatureBandFor,
  tickForMinute,
  weatherForTick,
  yearForDay,
  dayOfSeasonForDay,
  type ResidentHealthComponent,
  type ResidentInfoComponent,
  type TownGameOptions,
} from "../../games/town/index.js";
import { runTownSim } from "../../scripts/town-sim.js";

const SEED = DEFAULT_TOWN_SEED;
const MAP = generateTownMap(SEED);
const NO_ANIMALS = { wildlifeCount: 0, domesticCount: 0 } as const;

function makeServer(options: TownGameOptions = {}, worldId = "town-2-4-test") {
  const game = createTownGame({
    seed: options.seed ?? SEED,
    residentCount: options.residentCount ?? 20,
    wildlifeCount: options.wildlifeCount ?? 0,
    domesticCount: options.domesticCount ?? 0,
    ...(options.mutationRate !== undefined ? { mutationRate: options.mutationRate } : {}),
    ...(options.human !== undefined ? { human: options.human } : {}),
  });
  const server = new WorldServer({
    game,
    worldId,
    tickRate: 20,
    viewRadius: 0,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { server, world, worldEid };
}

function residentRows(world: any) {
  return (world.query(ResidentInfo) as number[])
    .map((eid) => ({
      eid,
      info: world.getComponent(eid, ResidentInfo) as ResidentInfoComponent,
    }))
    .sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
}

function findResident(world: any, predicate: (info: ResidentInfoComponent) => boolean) {
  const row = residentRows(world).find((entry) => predicate(entry.info));
  if (row === undefined) throw new Error("resident not found");
  return row;
}

function setHealth(
  world: any,
  eid: number,
  patch: Partial<ResidentHealthComponent>,
): void {
  const current = world.getComponent(eid, ResidentHealth) as ResidentHealthComponent;
  world.setComponent(eid, ResidentHealth, { ...current, ...patch });
}

function skipDailyLifecycle(world: any, worldEid: number, day: number): void {
  const demography = world.getComponent(worldEid, TownDemography);
  if (demography !== undefined) {
    world.setComponent(worldEid, TownDemography, {
      ...demography,
      lastLifecycleDay: Math.max(demography.lastLifecycleDay, day),
    });
  }
}

function skipDailyHealth(world: any, worldEid: number, day: number): void {
  const health = world.getComponent(worldEid, TownHealth);
  if (health !== undefined) {
    world.setComponent(worldEid, TownHealth, {
      ...health,
      lastDailyDay: Math.max(health.lastDailyDay, day),
    });
  }
}

function skipDailyHazards(world: any, worldEid: number, day: number): void {
  const hazards = world.getComponent(worldEid, TownHazards);
  if (hazards !== undefined) {
    world.setComponent(worldEid, TownHazards, {
      ...hazards,
      lastDailyDay: Math.max(hazards.lastDailyDay, day),
    });
  }
}

function stepToMinute(
  server: WorldServer,
  world: any,
  day: number,
  minute: number,
): void {
  const target = tickForMinute(day, minute);
  world.setTick(target - 1);
  server.step();
}

describe("town seasons, hazards, health and security (roadmap 2.4)", () => {
  it("cycles 4 seasons x 8 days deterministically and keeps day-1 weather stable", () => {
    const days = Array.from({ length: 33 }, (_, i) => i + 1);
    expect(days.map(seasonForDay).slice(0, 8)).toEqual(Array(8).fill("spring"));
    expect(days.map(seasonForDay).slice(8, 16)).toEqual(Array(8).fill("summer"));
    expect(days.map(seasonForDay).slice(16, 24)).toEqual(Array(8).fill("autumn"));
    expect(days.map(seasonForDay).slice(24, 32)).toEqual(Array(8).fill("winter"));
    expect(seasonForDay(33)).toBe("spring");
    expect(yearForDay(1)).toBe(1);
    expect(yearForDay(32)).toBe(1);
    expect(yearForDay(33)).toBe(2);
    expect(dayOfSeasonForDay(1)).toBe(1);
    expect(dayOfSeasonForDay(8)).toBe(8);
    expect(dayOfSeasonForDay(9)).toBe(1);
    // Original day-1 schedule is preserved (tests/Clients rely on it).
    for (let tick = 0; tick < 300; tick += 1) {
      expect(weatherForTick(tick, SEED)).toBe("clear");
    }
    expect(weatherForTick(900, SEED)).toBe("rain");
    expect(weatherForTick(900, SEED)).toBe(weatherForTick(900, SEED));
    // Seasonal weather differs over a year boundary and stays valid.
    const kinds = new Set<string>();
    for (let tick = 0; tick < 32 * TOWN_TICKS_PER_DAY; tick += 300) {
      kinds.add(weatherForTick(tick, SEED));
    }
    expect(kinds.has("rain")).toBe(true);
    expect(kinds.has("overcast")).toBe(true);
    expect(temperatureBandFor(-10)).toBe("freezing");
    expect(temperatureBandFor(0)).toBe("cold");
    expect(temperatureBandFor(18)).toBe("mild");
    expect(temperatureBandFor(35)).toBe("hot");
    expect(temperatureBandFor(38)).toBe("scorching");
  });

  it("rolls bounded seasonal hazards with grace/cooldown and deterministic windows", () => {
    for (const season of ["spring", "summer", "autumn", "winter"] as const) {
      expect(["spring", "summer", "autumn", "winter"]).toContain(season);
    }
    expect(rollHazardForDay(SEED, 1, 0)).toBeNull();
    expect(rollHazardForDay(SEED, 2, 0)).toBeNull();
    // Any returned hazard has 1..3 severity and 1..3 day duration within season kind defs.
    let found = 0;
    for (let day = 3; day <= 64; day += 1) {
      const hazard = rollHazardForDay(SEED, day, 0);
      if (hazard === null) continue;
      found += 1;
      expect(hazard.kind).toSatisfy((kind: string) =>
        ["heatwave", "drought", "coldsnap", "flood"].includes(kind),
      );
      expect(hazard.severity).toBeGreaterThanOrEqual(1);
      expect(hazard.severity).toBeLessThanOrEqual(3);
      expect(hazard.endDay - hazard.startDay + 1).toBeGreaterThanOrEqual(1);
      expect(hazard.endDay - hazard.startDay + 1).toBeLessThanOrEqual(3);
      expect(rollHazardForDay(SEED, day, 0)).toEqual(hazard);
    }
    expect(found).toBeGreaterThan(0);
    // Spring/summer flood/heatwave seasons: day 8 roll triggers for the default seed.
    expect(rollHazardForDay(SEED, 8, 0)).toMatchObject({
      kind: "flood",
      startDay: 8,
    });
    expect(rollHazardForDay(SEED, 3, 100)).toBeNull();
  });

  it("starts a hazard at 07:00 day 8, updates season/temperature/crops/forage, snapshots and expires", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 20 }, "hazard-lifecycle");
    skipDailyLifecycle(world, worldEid, 8);
    skipDailyHealth(world, worldEid, 8);
    const cropsBefore = JSON.parse(JSON.stringify(world.getComponent(worldEid, TownCrops))) as {
      lastGrowthDay: number;
      plots: Array<{ health: number; growth: number; stage: string; crop: string | null }>;
    };
    const forageBefore = JSON.parse(JSON.stringify(world.getComponent(worldEid, TownForage))) as {
      lastRegrowthDay: number;
      biomes: Record<string, { biomass: number; capacity: number }>;
    };
    const economyBefore = JSON.parse(JSON.stringify(world.getComponent(worldEid, TownEconomy)));
    world.setTick(tickForMinute(8, HAZARD_DAILY_MINUTE) - 1);
    server.step();
    const hazards = world.getComponent(worldEid, TownHazards)!;
    expect(hazards.season).toBe("spring");
    expect(hazards.year).toBe(1);
    expect(hazards.dayOfSeason).toBe(8);
    expect(hazards.activeHazard).not.toBeNull();
    expect(hazards.activeHazard!.kind).toBe("flood");
    expect(hazards.activeHazard!.startDay).toBe(8);
    expect(hazards.activeHazard!.endDay).toBeGreaterThanOrEqual(8);
    expect(hazards.lastDailyDay).toBe(8);
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.hazards).toBe(1);
    expect(stats.hazardDays).toBe(1);
    const weather = weatherForTick(world.tick, SEED);
    const expectedTemp = computeTemperature(8, weather, hazards.activeHazard, "day");
    expect(hazards.temperatureBand).toBe(temperatureBandFor(hazards.temperature));
    expect(Number.isInteger(hazards.temperature)).toBe(true);
    expect(hazards.temperature).toBeGreaterThanOrEqual(-20);
    expect(hazards.temperature).toBeLessThanOrEqual(45);
    expect(expectedTemp.temperature).toBe(hazards.temperature);
    // Crops/forage took hazard stress; market goods spoiled; money conserved.
    const cropsAfter = world.getComponent(worldEid, TownCrops)!;
    const forageAfter = world.getComponent(worldEid, TownForage)!;
    const damagedPlots = cropsAfter.plots.filter((plot, idx) => plot.crop !== null && plot.health < cropsBefore.plots[idx]!.health);
    expect(damagedPlots.length).toBeGreaterThan(0);
    const totalForageBefore = Object.values(forageBefore.biomes).reduce((sum, p) => sum + p.biomass, 0);
    const totalForageAfter = Object.values(forageAfter.biomes).reduce((sum, p) => sum + p.biomass, 0);
    // Ecology regrows after the hazard stress pass on the same day, so the net
    // change is not necessarily negative (direct stress is covered below).
    expect(totalForageAfter).not.toBe(totalForageBefore);
    expect(auditTownMoney(world)!.conserved).toBe(true);
    expect(world.getComponent(worldEid, TownEconomy)!.initialMoney).toBe(
      economyBefore.initialMoney,
    );
    // Snapshot/restore mid-hazard preserves exact state and continues deterministically.
    const snapshot = serializeWorld(world, { worldId: "hazard-restore", gameId: "town" });
    const restore = () => {
      const server2 = new WorldServer({
        game: createTownGame({
          seed: SEED,
          residentCount: 20,
          wildlifeCount: 0,
          domesticCount: 0,
        }),
        worldId: "hazard-restore",
        tickRate: 20,
        viewRadius: 0,
        snapshot: JSON.parse(JSON.stringify(snapshot)),
        logger: silentLogger(),
      });
      return server2;
    };
    const a = restore();
    const b = restore();
    const wa = a.world;
    const wb = b.world;
    const waEid = wa.findByKind("world")[0]!;
    const wbEid = wb.findByKind("world")[0]!;
    expect(wa.getComponent(waEid, TownHazards)).toEqual(
      world.getComponent(worldEid, TownHazards),
    );
    for (let i = 0; i < 50; i += 1) {
      a.step();
      b.step();
    }
    expect(serializeWorld(wa, { worldId: "hazard-restore", gameId: "town" }).entities).toEqual(
      serializeWorld(wb, { worldId: "hazard-restore", gameId: "town" }).entities,
    );
    // Expiry clears the active window after endDay at the next daily tick.
    const endDay = hazards.activeHazard!.endDay;
    skipDailyLifecycle(world, worldEid, endDay + 1);
    skipDailyHealth(world, worldEid, endDay + 1);
    skipDailyHazards(world, worldEid, endDay);
    world.setTick(tickForMinute(endDay + 1, HAZARD_DAILY_MINUTE) - 1);
    server.step();
    const expired = world.getComponent(worldEid, TownHazards)!;
    expect(expired.activeHazard).toBeNull();
    expect(expired.lastHazardEndDay).toBe(endDay);
  });

  it("applyHazardDayEffects damages crops/forage/market deterministically without minting money", () => {
    const { world, worldEid } = makeServer({ residentCount: 4 }, "hazard-effects");
    const cropsBefore = JSON.parse(JSON.stringify(world.getComponent(worldEid, TownCrops))) as {
      lastGrowthDay: number;
      plots: Array<{ health: number; growth: number; stage: string; crop: string | null }>;
    };
    const forageBefore = JSON.parse(JSON.stringify(world.getComponent(worldEid, TownForage))) as {
      lastRegrowthDay: number;
      biomes: Record<string, { biomass: number; capacity: number }>;
    };
    const economyBefore = JSON.parse(JSON.stringify(world.getComponent(worldEid, TownEconomy)));
    const auditBefore = auditTownMoney(world)!;
    const hazard = { kind: "flood" as const, severity: 3 as const, startDay: 5, endDay: 5 };
    const resultA = applyHazardDayEffects(world, hazard);
    const cropsAfter = world.getComponent(worldEid, TownCrops)!;
    const forageAfter = world.getComponent(worldEid, TownForage)!;
    expect(resultA.plotsDamaged).toBeGreaterThan(0);
    expect(resultA.forageLost).toBeGreaterThan(0);
    for (const [index, plot] of cropsAfter.plots.entries()) {
      expect(plot.health).toBeGreaterThanOrEqual(30);
      expect(plot.growth).toBeGreaterThanOrEqual(0);
      if (plot.crop !== null) {
        expect(plot.health).toBeLessThanOrEqual(cropsBefore.plots[index]!.health);
      }
    }
    const totalBefore = Object.values(forageBefore.biomes).reduce((s, p) => s + p.biomass, 0);
    const totalAfter = Object.values(forageAfter.biomes).reduce((s, p) => s + p.biomass, 0);
    expect(totalAfter).toBeLessThan(totalBefore);
    const auditAfter = auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);
    expect(world.getComponent(worldEid, TownEconomy)!.treasury).toBe(economyBefore.treasury);
    // Deterministic second world produces identical state.
    const other = makeServer({ residentCount: 4 }, "hazard-effects-2");
    const resultB = applyHazardDayEffects(other.world, hazard);
    expect(resultB).toEqual(resultA);
    expect(other.world.getComponent(other.worldEid, TownCrops)).toEqual(cropsAfter);
    expect(other.world.getComponent(other.worldEid, TownForage)).toEqual(forageAfter);
  });

  it("active heatwave raises temperature band and drives outdoor workers to shelter", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 20 }, "hazard-behavior");
    const day = 10; // summer
    skipDailyLifecycle(world, worldEid, day);
    skipDailyHealth(world, worldEid, day);
    skipDailyHazards(world, worldEid, day);
    const current = world.getComponent(worldEid, TownHazards)!;
    world.setComponent(worldEid, TownHazards, {
      ...current,
      activeHazard: { kind: "heatwave", severity: 3, startDay: 9, endDay: 11 },
      lastHazardDay: 9,
      lastDailyDay: day,
    });
    stepToMinute(server, world, day, 600); // 10:00
    expect(world.getComponent(worldEid, TownHazards)!.temperatureBand).toBe("scorching");
    let shelteringAtWorkTime = 0;
    let indoorWorkTime = 0;
    for (let i = 0; i < 220; i += 1) {
      server.step();
      for (const eid of world.query(ResidentInfo) as number[]) {
        const state = world.getComponent(eid, ResidentState)!;
        if (state.activity === "sheltering") shelteringAtWorkTime += 1;
        if (state.indoor) indoorWorkTime += 1;
      }
    }
    expect(shelteringAtWorkTime).toBeGreaterThan(0);
    expect(indoorWorkTime).toBeGreaterThan(0);
    // Needs remain bounded under extreme heat.
    for (const eid of world.query(ResidentInfo) as number[]) {
      const needs = world.getComponent(eid, ResidentNeeds)!;
      for (const value of Object.values(needs)) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });

  it("recovers illness at the daily pass, raises immunity, records memory and updates stats", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 12 }, "health-recover");
    const { eid, info } = findResident(world, (i) => i.id === "r01");
    skipDailyLifecycle(world, worldEid, 3);
    const before = world.getComponent(eid, ResidentHealth)!;
    setHealth(world, eid, {
      health: 70,
      illness: {
        kind: "cold",
        severity: 1,
        startDay: 2,
        symptomDay: 2,
        endDay: 2,
        treated: false,
        treatmentDay: 0,
      },
    });
    world.setTick(tickForMinute(3, HEALTH_DAILY_MINUTE) - 1);
    server.step();
    const after = world.getComponent(eid, ResidentHealth)!;
    expect(after.illness).toBeNull();
    expect(after.health).toBeGreaterThan(70);
    expect(after.immunity).toBeGreaterThan(before.immunity);
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.recoveries).toBe(1);
    const memory = world.getComponent(eid, ResidentMemory)!;
    expect(memory.memories.some((m) => m.kind === "recovery")).toBe(true);
    expect(info.id).toBe("r01");
    expect(isSymptomatic(after, 3)).toBe(false);
  });

  it("severe untreated illness can kill a resident; estate is conserved and roles stay staffed", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 50 }, "health-death");
    const target = findResident(world, (i) => i.role === "farmer");
    skipDailyLifecycle(world, worldEid, 3);
    skipDailyHazards(world, worldEid, 3);
    skipDailyHealth(world, worldEid, 2);
    setHealth(world, target.eid, {
      health: 1,
      immunity: 30,
      illness: {
        kind: "flu",
        severity: 3,
        startDay: 1,
        symptomDay: 2,
        endDay: 5,
        treated: false,
        treatmentDay: 0,
      },
    });
    const beforeStats = world.getComponent(worldEid, TownStats)!;
    world.setTick(tickForMinute(3, HEALTH_DAILY_MINUTE) - 1);
    server.step();
    expect(world.hasEntity(target.eid)).toBe(false);
    const afterStats = world.getComponent(worldEid, TownStats)!;
    expect(afterStats.residentDeaths).toBe(beforeStats.residentDeaths + 1);
    expect(afterStats.illnessDeaths).toBe(beforeStats.illnessDeaths + 1);
    expect(afterStats.residentOldAgeDeaths).toBe(beforeStats.residentOldAgeDeaths);
    expect(auditTownMoney(world)!.conserved).toBe(true);
    const roles = new Set(
      residentRows(world).map((row) => row.info.role),
    );
    const targets = initialResidentRoleCounts(50);
    for (const role of WORKER_ROLES) {
      if ((targets[role] ?? 0) > 0) expect(roles.has(role), `role ${role}`).toBe(true);
    }
  });

  it("clinic treatment consumes a conserved fee, marks treated, practices care skill and is capacity bounded", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 20 }, "health-clinic");
    const day = 4;
    skipDailyLifecycle(world, worldEid, day);
    skipDailyHazards(world, worldEid, day);
    skipDailyHealth(world, worldEid, day);
    const econState = world.getComponent(worldEid, TownEconomy)!;
    world.setComponent(worldEid, TownEconomy, { ...econState, lastSettledDay: day });
    const interiorState = world.getComponent(worldEid, TownInteriors)!;
    world.setComponent(worldEid, TownInteriors, { ...interiorState, lastDailyDay: day });
    world.setTick(tickForMinute(day, 600) - 1); // 10:00, tick % 20 === 0 after step
    const rows = residentRows(world).slice(0, 4);
    const ill = rows.map((row) => ({
      ...row,
      info: row.info,
    }));
    for (const row of ill) {
      const currentHealth = world.getComponent(row.eid, ResidentHealth)!;
      world.setComponent(row.eid, ResidentHealth, {
        ...currentHealth,
        health: 80,
        illness: {
          kind: "flu",
          severity: 2,
          startDay: day - 1,
          symptomDay: day - 1,
          endDay: day + 2,
          treated: false,
          treatmentDay: 0,
        },
      });
      world.setComponent(row.eid, ResidentState, {
        activity: "resting",
        goal: "rest",
        placeId: "clinic",
        indoor: true,
        brain: "bt",
      });
      // Put the entity at the clinic door so resident movement does not invalidate state.
      const clinic = MAP.places.find((p) => p.id === "clinic")!;
      world.updateTransform(row.eid, { x: clinic.door.x + 0.5, y: clinic.door.y + 0.5, space: "default" });
    }
    const walletBeforeByEid = new Map(
      ill.map((row) => [row.eid, world.getComponent(row.eid, ResidentEconomy)!.wallet]),
    );
    const doctor = findResident(world, (i) => i.role === "doctor");
    const doctorSkillsBefore = world.getComponent(doctor.eid, ResidentSkills)!;
    const treasuryBefore = world.getComponent(worldEid, TownEconomy)!.treasury;
    const escortAuditBefore = auditTownMoney(world)!;
    server.step();
    const treatedRows = ill.filter((row) => world.getComponent(row.eid, ResidentHealth)!.illness?.treated === true);
    expect(treatedRows.length).toBeGreaterThan(0);
    expect(treatedRows.length).toBeLessThanOrEqual(3);
    for (const row of treatedRows) {
      const health = world.getComponent(row.eid, ResidentHealth)!;
      expect(health.illness!.treatmentDay).toBe(day);
      expect(health.illness!.endDay).toBeLessThanOrEqual(day + 1);
      expect(world.getComponent(row.eid, ResidentEconomy)!.wallet).toBe(
        walletBeforeByEid.get(row.eid)! - CLINIC_TREATMENT_FEE,
      );
      const memory = world.getComponent(row.eid, ResidentMemory)!;
      expect(memory.memories.some((m) => m.kind === "clinic")).toBe(true);
    }
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.clinicVisits).toBe(treatedRows.length);
    expect(world.getComponent(worldEid, TownEconomy)!.treasury).toBe(
      treasuryBefore + treatedRows.length * CLINIC_TREATMENT_FEE,
    );
    expect(auditTownMoney(world)!.conserved).toBe(true);
    expect(auditTownMoney(world)!.total).toBe(escortAuditBefore.total);
    const doctorSkillsAfter = world.getComponent(doctor.eid, ResidentSkills)!;
    expect((doctorSkillsAfter.progress.care ?? 0) + (doctorSkillsAfter.levels.care ?? 0) * 100).toBeGreaterThan(
      (doctorSkillsBefore.progress.care ?? 0) + (doctorSkillsBefore.levels.care ?? 0) * 100,
    );
  });

  it("transmits illness through household contact with bounded daily onsets and preserves kind", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 50 }, "health-transmit");
    const day = 4;
    skipDailyLifecycle(world, worldEid, day);
    skipDailyHazards(world, worldEid, day);
    skipDailyHealth(world, worldEid, day - 1);
    world.setTick(tickForMinute(day, HEALTH_DAILY_MINUTE) - 1);
    const rows = residentRows(world);
    const source = rows[0]!;
    const others = rows.slice(1, 16);
    // Crowd contacts into one household with low immunity/hygiene to exercise transmission deterministically.
    for (const row of [source, ...others]) {
      const info = world.getComponent(row.eid, ResidentInfo)!;
      world.setComponent(row.eid, ResidentInfo, { ...info, homeId: "home-01", household: 1 });
      const needs = world.getComponent(row.eid, ResidentNeeds)!;
      world.setComponent(row.eid, ResidentNeeds, { ...needs, hygiene: 20 });
      setHealth(world, row.eid, { immunity: 0, health: 100 });
    }
    setHealth(world, source.eid, {
      illness: {
        kind: "flu",
        severity: 2,
        startDay: day - 1,
        symptomDay: day - 1,
        endDay: day + 1,
        treated: false,
        treatmentDay: 0,
      },
    });
    const statsBefore = world.getComponent(worldEid, TownStats)!;
    server.step();
    const statsAfter = world.getComponent(worldEid, TownStats)!;
    const newOnsets = statsAfter.illnesses - statsBefore.illnesses;
    // Cap is ceil(50 * 0.06) = 3 per day; deterministic seed produces at least one.
    expect(newOnsets).toBeGreaterThanOrEqual(1);
    expect(newOnsets).toBeLessThanOrEqual(3);
    let fluCount = 0;
    for (const row of others) {
      const health = world.getComponent(row.eid, ResidentHealth)!;
      if (health.illness !== null) {
        fluCount += 1;
        expect(ILLNESS_KINDS).toContain(health.illness.kind);
        expect(health.illness.severity).toBeGreaterThanOrEqual(1);
        expect(health.illness.severity).toBeLessThanOrEqual(3);
      }
    }
    expect(fluCount).toBeLessThanOrEqual(16);
    expect(statsAfter.illnesses).toBeLessThan(50 * 0.18 + 3);
  });

  it("symptomatic residents rest at home or visit the clinic instead of working", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 20 }, "health-behavior");
    const day = 4;
    skipDailyLifecycle(world, worldEid, day);
    skipDailyHazards(world, worldEid, day);
    skipDailyHealth(world, worldEid, day);
    const target = findResident(world, (i) => i.role === "farmer");
    setHealth(world, target.eid, {
      health: 70,
      illness: {
        kind: "flu",
        severity: 2,
        startDay: day - 1,
        symptomDay: day - 1,
        endDay: day + 2,
        treated: false,
        treatmentDay: 0,
      },
    });
    stepToMinute(server, world, day, 600);
    let sawRest = false;
    let sawClinic = false;
    for (let i = 0; i < 400; i += 1) {
      server.step();
      const state = world.getComponent(target.eid, ResidentState)!;
      if (state.activity === "resting") sawRest = true;
      if (state.placeId === "clinic") sawClinic = true;
      if (sawRest && sawClinic) break;
    }
    const state = world.getComponent(target.eid, ResidentState)!;
    expect(sawRest || state.activity === "resting").toBe(true);
    expect(
      state.placeId === "clinic" ||
        state.placeId === target.info.homeId ||
        state.activity === "commuting",
    ).toBe(true);
    expect(sawClinic).toBe(true);
    expect(world.getComponent(worldEid, TownStats)!.clinicVisits).toBeGreaterThanOrEqual(0);
  });

  it("security coverage prevents incidents; guard resolution changes emotions/relationships and conserves money", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 20 }, "security-prevent");
    const day = 13;
    skipDailyLifecycle(world, worldEid, day);
    skipDailyHealth(world, worldEid, day);
    skipDailyHazards(world, worldEid, day);
    // Put all guards on duty at the post with high guarding skill and max safety.
    const guards = residentRows(world).filter((row) => row.info.role === "guard");
    expect(guards.length).toBeGreaterThan(0);
    for (const guard of guards) {
      const skills = world.getComponent(guard.eid, ResidentSkills)!;
      world.setComponent(guard.eid, ResidentSkills, {
        ...skills,
        levels: { ...skills.levels, guarding: 100 },
      });
      world.setComponent(guard.eid, ResidentState, {
        activity: "working",
        goal: "work",
        placeId: "guard-post",
        indoor: true,
        brain: "bt",
      });
    }
    const security = world.getComponent(worldEid, TownSecurity)!;
    world.setComponent(worldEid, TownSecurity, { ...security, securityLevel: 95 });
    const coverage = guardCoveragePreview(world);
    expect(coverage.guardCount).toBe(guards.length);
    expect(coverage.preventChance).toBeGreaterThan(0.4);
    const auditBefore = auditTownMoney(world)!;
    world.setTick(tickForMinute(day, 1080) - 1);
    server.step(); // 18:00 incident roll
    const stats = world.getComponent(worldEid, TownStats)!;
    const sec = world.getComponent(worldEid, TownSecurity)!;
    expect(sec.lastIncident).not.toBeNull();
    expect(stats.incidents).toBeGreaterThanOrEqual(1);
    if (sec.lastIncident!.status === "prevented") {
      expect(stats.incidentsPrevented).toBeGreaterThanOrEqual(1);
      expect(stats.incidentsResolved).toBeGreaterThanOrEqual(1);
      expect(sec.lastIncident!.responderId).not.toBeNull();
    }
    expect(auditTownMoney(world)!.conserved).toBe(true);
    expect(auditTownMoney(world)!.total).toBe(auditBefore.total);

    // Directly stage a dispute resolution to verify relationship/emotion/memory effects.
    const disputeWorld = makeServer({ residentCount: 20 }, "security-dispute");
    const rows = residentRows(disputeWorld.world);
    const a = rows.find((r) => r.info.id === "r01")!;
    const b = rows.find((r) => r.info.id === "r02")!;
    const dDay = 4;
    skipDailyLifecycle(disputeWorld.world, disputeWorld.worldEid, dDay);
    skipDailyHealth(disputeWorld.world, disputeWorld.worldEid, dDay);
    skipDailyHazards(disputeWorld.world, disputeWorld.worldEid, dDay);
    const dGuards = residentRows(disputeWorld.world).filter((r) => r.info.role === "guard");
    for (const guard of dGuards) {
      const skills = disputeWorld.world.getComponent(guard.eid, ResidentSkills)!;
      disputeWorld.world.setComponent(guard.eid, ResidentSkills, {
        ...skills,
        levels: { ...skills.levels, guarding: 100 },
      });
      disputeWorld.world.setComponent(guard.eid, ResidentState, {
        activity: "working",
        goal: "work",
        placeId: "guard-post",
        indoor: true,
        brain: "bt",
      });
    }
    const dSec = disputeWorld.world.getComponent(disputeWorld.worldEid, TownSecurity)!;
    const tick = tickForMinute(dDay, 600);
    disputeWorld.world.setComponent(disputeWorld.worldEid, TownSecurity, {
      ...dSec,
      securityLevel: 90,
      activeIncident: {
        id: "inc-direct-1",
        kind: "dispute",
        day: dDay,
        placeId: "tavern",
        severity: 2,
        status: "pending",
        victimId: a.info.id,
        otherId: b.info.id,
        responderId: null,
        reportedTick: tick - 1,
        resolveTick: tick,
        resolvedTick: null,
        lossCoins: 0,
        injuryHealthLoss: 0,
      },
    });
    const angerBeforeA = disputeWorld.world.getComponent(a.eid, Emotions)!.anger;
    const angerBeforeB = disputeWorld.world.getComponent(b.eid, Emotions)!.anger;
    disputeWorld.world.setTick(tick - 1);
    disputeWorld.server.step();
    const resolved = disputeWorld.world.getComponent(disputeWorld.worldEid, TownSecurity)!;
    expect(resolved.activeIncident).toBeNull();
    expect(resolved.lastIncident?.status).toBe("resolved");
    expect(resolved.lastIncident?.responderId).not.toBeNull();
    expect(disputeWorld.world.getComponent(disputeWorld.worldEid, TownStats)!.incidentsResolved).toBeGreaterThanOrEqual(1);
    const relA = disputeWorld.world.getComponent(a.eid, ResidentRelationships)!;
    const edgeAB = relA.edges.find((edge) => edge.id === b.info.id);
    expect(edgeAB?.conflict ?? 0).toBeGreaterThan(0);
    expect(disputeWorld.world.getComponent(a.eid, Emotions)!.anger).toBeGreaterThanOrEqual(angerBeforeA);
    expect(disputeWorld.world.getComponent(b.eid, Emotions)!.anger).toBeGreaterThanOrEqual(angerBeforeB);
    const memoryA = disputeWorld.world.getComponent(a.eid, ResidentMemory)!;
    expect(memoryA.memories.some((m) => m.kind === "incident")).toBe(true);
    const guardResponder = residentRows(disputeWorld.world).find(
      (r) => r.info.id === resolved.lastIncident?.responderId,
    );
    if (guardResponder !== undefined) {
      const guardSkills = disputeWorld.world.getComponent(guardResponder.eid, ResidentSkills)!;
      expect((guardSkills.levels.guarding ?? 0) >= 0).toBe(true);
    }
    expect(auditTownMoney(disputeWorld.world)!.conserved).toBe(true);
  });

  it("unresolved theft moves a small coin loss to the external counterparty and stays conserved", () => {
    // 4 founders have no guard role, so the staged theft resolves unresolved.
    const { server, world, worldEid } = makeServer({ residentCount: 4 }, "security-theft");
    const victim = findResident(world, (i) => i.id === "r01");
    const day = 4;
    skipDailyLifecycle(world, worldEid, day);
    skipDailyHealth(world, worldEid, day);
    skipDailyHazards(world, worldEid, day);
    const econState = world.getComponent(worldEid, TownEconomy)!;
    world.setComponent(worldEid, TownEconomy, { ...econState, lastSettledDay: day });
    const interiorState = world.getComponent(worldEid, TownInteriors)!;
    world.setComponent(worldEid, TownInteriors, { ...interiorState, lastDailyDay: day });
    const walletBefore = world.getComponent(victim.eid, ResidentEconomy)!.wallet;
    expect(walletBefore).toBeGreaterThanOrEqual(SECURITY_MAX_THEFT_LOSS);
    const treasuryBefore = world.getComponent(worldEid, TownEconomy)!.treasury;
    const externalBefore = world.getComponent(worldEid, TownEconomy)!.externalBalance;
    const auditBefore = auditTownMoney(world)!;
    const tick = tickForMinute(day, 600);
    const sec = world.getComponent(worldEid, TownSecurity)!;
    world.setComponent(worldEid, TownSecurity, {
      ...sec,
      activeIncident: {
        id: "inc-theft-1",
        kind: "theft",
        day,
        placeId: "market",
        severity: 3,
        status: "pending",
        victimId: victim.info.id,
        otherId: null,
        responderId: null,
        reportedTick: tick - 1,
        resolveTick: tick,
        resolvedTick: null,
        lossCoins: 0,
        injuryHealthLoss: 0,
      },
    });
    world.setTick(tick - 1);
    server.step();
    const after = world.getComponent(worldEid, TownSecurity)!;
    expect(after.activeIncident).toBeNull();
    expect(after.lastIncident?.status).toBe("unresolved");
    expect(after.lastIncident?.lossCoins).toBe(SECURITY_MAX_THEFT_LOSS);
    expect(world.getComponent(victim.eid, ResidentEconomy)!.wallet).toBe(
      walletBefore - SECURITY_MAX_THEFT_LOSS,
    );
    const eco = world.getComponent(worldEid, TownEconomy)!;
    expect(eco.externalBalance).toBe(externalBefore + SECURITY_MAX_THEFT_LOSS);
    expect(eco.treasury).toBe(treasuryBefore);
    const auditAfter = auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);
    expect(world.getComponent(worldEid, TownStats)!.moneySupply).toBe(auditAfter.townMoney);
    const memory = world.getComponent(victim.eid, ResidentMemory)!;
    expect(memory.memories.some((m) => m.kind === "incident")).toBe(true);
  });

  it("offline advance is conservative: hazards expire, health/wallets/stats stay bounded and incidents stay conserved", () => {
    const build = () => {
      const { server, world, worldEid } = makeServer({ residentCount: 20 }, "offline-2-4");
      const rows = residentRows(world);
      const target = rows[0]!;
      const hazardState = world.getComponent(worldEid, TownHazards)!;
      world.setComponent(worldEid, TownHazards, {
        ...hazardState,
        activeHazard: { kind: "flood", severity: 2, startDay: 2, endDay: 3 },
        lastHazardDay: 2,
      });
      setHealth(world, target.eid, {
        health: 50,
        illness: {
          kind: "cold",
          severity: 2,
          startDay: 2,
          symptomDay: 2,
          endDay: 4,
          treated: false,
          treatmentDay: 0,
        },
      });
      const sec = world.getComponent(worldEid, TownSecurity)!;
      world.setComponent(worldEid, TownSecurity, {
        ...sec,
        activeIncident: {
          id: "inc-offline",
          kind: "theft",
          day: 2,
          placeId: "market",
          severity: 2,
          status: "pending",
          victimId: target.info.id,
          otherId: null,
          responderId: null,
          reportedTick: 5000,
          resolveTick: 5060,
          resolvedTick: null,
          lossCoins: 0,
          injuryHealthLoss: 0,
        },
      });
      for (let i = 0; i < 100; i += 1) server.step();
      return { server, world, worldEid, target };
    };
    const a = build();
    const b = build();
    const fromTick = a.world.tick;
    const toTick = fromTick + 45 * TOWN_TICKS_PER_DAY;
    for (const ctx of [a, b]) {
      const statsBefore = JSON.stringify(ctx.world.getComponent(ctx.worldEid, TownStats));
      const walletsBefore = residentRows(ctx.world).map((row) => [
        row.info.id,
        ctx.world.getComponent(row.eid, ResidentEconomy)!.wallet,
      ]);
      const auditBefore = auditTownMoney(ctx.world)!;
      ctx.world.setTick(toTick);
      advanceTownOffline(
        ctx.world,
        {
          fromTick,
          toTick,
          elapsedTicks: toTick - fromTick,
          elapsedMs: (toTick - fromTick) * 50,
          appliedMs: (toTick - fromTick) * 50,
          tickRate: 20,
        },
        SEED,
      );
      expect(JSON.stringify(ctx.world.getComponent(ctx.worldEid, TownStats))).toBe(statsBefore);
      expect(
        residentRows(ctx.world).map((row) => [
          row.info.id,
          ctx.world.getComponent(row.eid, ResidentEconomy)!.wallet,
        ]),
      ).toEqual(walletsBefore);
      expect(auditTownMoney(ctx.world)!.conserved).toBe(true);
      expect(auditTownMoney(ctx.world)!.total).toBe(auditBefore.total);
      const hazards = ctx.world.getComponent(ctx.worldEid, TownHazards)!;
      expect(hazards.activeHazard).toBeNull();
      expect(hazards.season).toBe(seasonForDay(Math.floor(toTick / TOWN_TICKS_PER_DAY) + 1));
      expect(hazards.temperatureBand).toBe(temperatureBandFor(hazards.temperature));
      const health = ctx.world.getComponent(ctx.target.eid, ResidentHealth)!;
      expect(health.health).toBeGreaterThanOrEqual(1);
      expect(health.health).toBeLessThanOrEqual(100);
      expect(
        health.illness === null ||
          (health.illness.endDay >= health.illness.symptomDay &&
            health.illness.symptomDay >= health.illness.startDay),
      ).toBe(true);
      const sec = ctx.world.getComponent(ctx.worldEid, TownSecurity)!;
      expect(sec.activeIncident).toBeNull();
      expect(sec.securityLevel).toBeGreaterThanOrEqual(0);
      expect(sec.securityLevel).toBeLessThanOrEqual(100);
    }
    expect(serializeWorld(a.world, { worldId: "offline-a", gameId: "town" }).entities).toEqual(
      serializeWorld(b.world, { worldId: "offline-b", gameId: "town" }).entities,
    );
  });

  it("AI observations include season, temperature/hazard, health/illness and security context", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 20 }, "ai-2-4");
    skipDailyLifecycle(world, worldEid, 10);
    skipDailyHealth(world, worldEid, 10);
    skipDailyHazards(world, worldEid, 10);
    const hazards = world.getComponent(worldEid, TownHazards)!;
    world.setComponent(worldEid, TownHazards, {
      ...hazards,
      activeHazard: { kind: "heatwave", severity: 2, startDay: 9, endDay: 11 },
      lastHazardDay: 9,
      lastDailyDay: 10,
    });
    const target = findResident(world, (i) => i.role === "farmer");
    setHealth(world, target.eid, {
      health: 82,
      illness: {
        kind: "cold",
        severity: 1,
        startDay: 9,
        symptomDay: 10,
        endDay: 11,
        treated: false,
        treatmentDay: 0,
      },
    });
    world.setTick(tickForMinute(10, 600) - 1);
    server.step();
    const obs = buildObservation(world, target.eid)!;
    expect(obs).not.toBeNull();
    expect(["spring", "summer", "autumn", "winter"]).toContain(obs.season);
    expect(obs.season).toBe("summer");
    expect(obs.year).toBe(1);
    expect(obs.dayOfSeason).toBe(2);
    expect(obs.temperatureBand).toBe("scorching");
    expect(obs.hazard).toEqual({
      kind: "heatwave",
      severity: 2,
      startDay: 9,
      endDay: 11,
    });
    expect(obs.resident.health).toBe(82);
    expect(obs.resident.ill).toBe(true);
    expect(obs.resident.illnessKind).toBe("cold");
    expect(obs.resident.illnessSeverity).toBe(1);
    expect(obs.resident.symptomatic).toBe(true);
    expect(obs.security.level).toBeGreaterThanOrEqual(0);
    expect(obs.security.activeIncident === null || typeof obs.security.activeIncident === "string").toBe(true);
  });

  it("join content payload includes season/hazard/illness/incident/health/security metadata", () => {
    const { server, world } = makeServer({ residentCount: 12 }, "content-2-4");
    let contentPayload: Record<string, unknown> | null = null;
    const conn = {
      id: "content-observer",
      send(raw: string): void {
        const msg = JSON.parse(raw) as {
          type?: string;
          events?: Array<{ name?: string; payload?: Record<string, unknown> }>;
        };
        if (msg.type !== "state" || !Array.isArray(msg.events)) return;
        for (const ev of msg.events) {
          if (ev.name === "content" && ev.payload) contentPayload = ev.payload;
        }
      },
      close(): void {},
    };
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "content-observer" }),
    );
    server.step();
    expect(contentPayload).not.toBeNull();
    const payload = contentPayload as unknown as {
      seasons: Array<{ id: string; days: number }>;
      calendar: { daysPerSeason: number; seasonsPerYear: number; yearDays: number };
      hazards: Array<{ id: string }>;
      illnesses: Array<{ id: string }>;
      incidents: Array<{ id: string }>;
      health: { clinicDailyCapacity: number; clinicTreatmentFee: number };
      security: { initialLevel: number; responseTicks: number };
    };
    expect(payload.seasons.map((s) => s.id)).toEqual([
      "spring",
      "summer",
      "autumn",
      "winter",
    ]);
    expect(payload.seasons.every((s) => s.days === 8)).toBe(true);
    expect(payload.calendar).toEqual({ daysPerSeason: 8, seasonsPerYear: 4, yearDays: 32 });
    expect(payload.hazards.map((h) => h.id).sort()).toEqual([
      "coldsnap",
      "drought",
      "flood",
      "heatwave",
    ]);
    expect(payload.illnesses).toHaveLength(5);
    expect(payload.incidents).toHaveLength(4);
    expect(payload.health).toMatchObject({
      clinicDailyCapacity: 3,
      clinicTreatmentFee: CLINIC_TREATMENT_FEE,
    });
    expect(payload.security.initialLevel).toBe(70);
    expect(payload.security.responseTicks).toBe(60);
    expect(world).toBeDefined();
  });

  it("identical fresh runs with forced hazard/illness/incident state remain byte-identical", () => {
    const run = () => {
      const { server, world, worldEid } = makeServer({ residentCount: 20 }, "det-2-4");
      const day = 10;
      skipDailyLifecycle(world, worldEid, day);
      skipDailyHealth(world, worldEid, day);
      const hazards = world.getComponent(worldEid, TownHazards)!;
      world.setComponent(worldEid, TownHazards, {
        ...hazards,
        activeHazard: { kind: "heatwave", severity: 2, startDay: 9, endDay: 12 },
        lastDailyDay: day,
      });
      const target = findResident(world, (i) => i.id === "r01");
      setHealth(world, target.eid, {
        health: 88,
        illness: {
          kind: "flu",
          severity: 2,
          startDay: day - 1,
          symptomDay: day,
          endDay: day + 2,
          treated: false,
          treatmentDay: 0,
        },
      });
      world.setTick(tickForMinute(day, 600) - 1);
      for (let i = 0; i < 120; i += 1) server.step();
      return serializeWorld(world, { worldId: "det-2-4", gameId: "town" }).entities;
    };
    expect(run()).toEqual(run());
  });

  it("32-day small-town lab observes seasons/hazards/illness/incidents while staying healthy and conserved", () => {
    const result = runTownSim({
      days: 32,
      residents: 16,
      wildlife: 0,
      domestic: 0,
      seed: SEED,
      sampleEvery: TOWN_TICKS_PER_DAY,
    });
    const summary = result.summary;
    expect(summary.invariants.ok).toBe(true);
    expect(summary.invariants.invalidHazards).toBe(0);
    expect(summary.invariants.invalidHealth).toBe(0);
    expect(summary.invariants.invalidSecurity).toBe(0);
    expect(summary.economy.conserved).toBe(true);
    expect(summary.stats.hazards).toBeGreaterThan(0);
    expect(summary.stats.illnesses).toBeGreaterThan(0);
    expect(summary.stats.recoveries).toBeGreaterThan(0);
    expect(summary.stats.incidents).toBeGreaterThan(0);
    expect(summary.events["town-hazard"] ?? 0).toBeGreaterThan(0);
    expect(summary.events["town-season"] ?? 0).toBeGreaterThan(0);
    expect(summary.environment.year).toBe(2);
    expect(summary.environment.season).toBe("spring");
    expect(summary.environment.dayOfSeason).toBe(1);
    expect(summary.health.sick).toBeLessThanOrEqual(Math.max(2, Math.floor(summary.residents * 0.4)));
    expect(summary.residents).toBeGreaterThanOrEqual(12);
    expect(summary.residentLifecycle.missingWorkerRoles).toEqual([]);
    expect(summary.needs.avg.hunger).toBeGreaterThan(30);
    expect(summary.emotions.avg.joy).toBeGreaterThan(25);
    expect(summary.snapshotBytes).toBeGreaterThan(0);
    expect(summary.snapshotBytes).toBeLessThan(430_000);
    expect(summary.msPerTick).toBeLessThan(10);
    // Trace/day metrics expose the new additive fields.
    const seasonsSeen = new Set(result.dayMetrics.map((day) => day.environment.season));
    expect(seasonsSeen.has("spring")).toBe(true);
    expect(seasonsSeen.has("summer")).toBe(true);
    expect(seasonsSeen.has("autumn")).toBe(true);
    expect(seasonsSeen.has("winter")).toBe(true);
    expect(result.dayMetrics.some((day) => (day.events["town-event.hazard"] ?? 0) > 0)).toBe(true);
    expect(result.dayMetrics.some((day) => (day.events["town-event.incident"] ?? 0) > 0)).toBe(true);
    expect(INCIDENT_KINDS.length).toBe(4);
    expect(computeTemperature(10, "clear", null, "day").temperature).toBeGreaterThan(
      computeTemperature(10, "storm", null, "night").temperature,
    );
  }, 180_000);
});
