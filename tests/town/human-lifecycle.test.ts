import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  DEFAULT_TOWN_SEED,
  Emotions,
  HUMAN_HOUSEHOLD_MAX_SIZE,
  HUMAN_LIFECYCLE_MINUTE,
  MUTATION_MAX_DELTA,
  RESIDENT_GENE_LOCI,
  ResidentFamily,
  ResidentGenome,
  ResidentInfo,
  ResidentLifecycle,
  ResidentNeeds,
  ResidentPreferences,
  ResidentState,
  ROLE_DEFS,
  TOWN_DEFAULT_VIEW_RADIUS,
  TOWN_TICKS_PER_DAY,
  TownAIService,
  TownClock,
  TownDemography,
  TownStats,
  WORKER_ROLES,
  buildObservation,
  parseTownAIConfig,
  advanceTownOffline,
  ageGroupForRole,
  buildResidentPreferences,
  cloneResidentGenome,
  createTownGame,
  createTownSim,
  effectiveResidentLifespanTicks,
  founderResidentGenome,
  generateTownMap,
  homeHouseholdNumber,
  humanElderAgeTicks,
  inheritResidentGenome,
  initialResidentRoleCounts,
  isWorkerRole,
  planResidents,
  residentLifeStageForAge,
  type ResidentFamilyComponent,
  type ResidentInfoComponent,
  type TownGameOptions,
} from "../../games/town/index.js";

function makeServer(options: TownGameOptions = {}) {
  const game = createTownGame({
    seed: options.seed ?? DEFAULT_TOWN_SEED,
    residentCount: options.residentCount ?? 50,
    wildlifeCount: options.wildlifeCount ?? 0,
    domesticCount: options.domesticCount ?? 0,
    ...(options.mutationRate !== undefined ? { mutationRate: options.mutationRate } : {}),
    ...(options.human !== undefined ? { human: options.human } : {}),
  });
  const server = new WorldServer({
    game,
    worldId: "town-human-lifecycle-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { server, world, worldEid };
}

function attachObserver(server: WorldServer) {
  const events: Array<{ name: string; payload?: any }> = [];
  const conn = {
    id: "human-lifecycle-observer",
    send(raw: string): void {
      const msg = JSON.parse(raw) as {
        type: string;
        tick?: number;
        events?: Array<{ name: string; payload?: any }>;
      };
      if (msg.type === "state" && Array.isArray(msg.events)) events.push(...msg.events);
    },
    close(): void {},
  };
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey: "human-lifecycle-observer" }),
  );
  server.step();
  events.length = 0;
  return { conn, events };
}

function dailyTickForDay(day: number): number {
  return (day - 1) * TOWN_TICKS_PER_DAY + 600; // 06:00 game time
}

/** Jump forward to a day's 06:00 lifecycle processing tick and step once. */
function stepDay(server: WorldServer, world: any, day: number): void {
  const tick = dailyTickForDay(day);
  world.setTick(tick - 1);
  server.step();
}

function advanceDays(server: WorldServer, world: any, fromDay: number, toDay: number): void {
  for (let day = fromDay; day <= toDay; day += 1) stepDay(server, world, day);
}

function residentEid(world: any, id: string): number {
  for (const eid of world.query(ResidentInfo) as number[]) {
    if ((world.getComponent(eid, ResidentInfo) as ResidentInfoComponent).id === id) return eid;
  }
  throw new Error(`resident ${id} not found`);
}

function findResident(world: any, predicate: (info: ResidentInfoComponent, eid: number) => boolean) {
  for (const eid of world.query(ResidentInfo) as number[]) {
    const info = world.getComponent(eid, ResidentInfo) as ResidentInfoComponent;
    if (predicate(info, eid)) return { eid, info };
  }
  return null;
}

function setLifecycle(world: any, eid: number, patch: Record<string, unknown>): void {
  const current = world.getComponent(eid, ResidentLifecycle);
  world.setComponent(eid, ResidentLifecycle, { ...current, ...patch });
}

function setFamily(world: any, eid: number, patch: Partial<ResidentFamilyComponent>): void {
  const current = world.getComponent(eid, ResidentFamily) as ResidentFamilyComponent;
  world.setComponent(eid, ResidentFamily, { ...current, ...patch });
}

function setHome(world: any, eid: number, homeId: string): void {
  const info = world.getComponent(eid, ResidentInfo) as ResidentInfoComponent;
  world.setComponent(eid, ResidentInfo, {
    ...info,
    homeId,
    household: homeHouseholdNumber(homeId),
  });
  setFamily(world, eid, { homeId });
}

function marryManually(world: any, femaleEid: number, maleEid: number, homeId?: string): void {
  const female = world.getComponent(femaleEid, ResidentInfo) as ResidentInfoComponent;
  const male = world.getComponent(maleEid, ResidentInfo) as ResidentInfoComponent;
  const targetHome = homeId ?? female.homeId;
  setHome(world, femaleEid, targetHome);
  setHome(world, maleEid, targetHome);
  const marriageTick = world.tick;
  setFamily(world, femaleEid, {
    spouseId: male.id,
    marriageTick,
    widowed: false,
    courtshipPartnerId: null,
    courtshipStartTick: null,
  });
  setFamily(world, maleEid, {
    spouseId: female.id,
    marriageTick,
    widowed: false,
    courtshipPartnerId: null,
    courtshipStartTick: null,
  });
  // Helpful primed state for deterministic conception integration tests.
  for (const eid of [femaleEid, maleEid]) {
    setLifecycle(world, eid, { reproductionCooldownUntilTick: 0 });
    const needs = world.getComponent(eid, ResidentNeeds);
    world.setComponent(eid, ResidentNeeds, {
      ...needs,
      hunger: 92,
      thirst: 90,
      energy: 90,
      social: 85,
      hygiene: 85,
    });
    const emo = world.getComponent(eid, Emotions);
    world.setComponent(eid, Emotions, {
      ...emo,
      joy: 82,
      sadness: 5,
      fear: 5,
      anger: 5,
      disgust: 5,
    });
  }
}

function chooseAdultPair(
  world: any,
  exclude: ReadonlySet<number> = new Set(),
): { femaleEid: number; maleEid: number } {
  const adults: Array<{ eid: number; sex: string; info: ResidentInfoComponent }> = [];
  for (const eid of world.query(ResidentInfo) as number[]) {
    if (exclude.has(eid)) continue;
    const lifecycle = world.getComponent(eid, ResidentLifecycle);
    const info = world.getComponent(eid, ResidentInfo);
    if (lifecycle?.lifeStage !== "adult") continue;
    adults.push({ eid, sex: lifecycle.sex, info });
  }
  const female = adults.find((a) => a.sex === "female");
  const male = adults.find((a) => a.sex === "male");
  if (!female || !male) throw new Error("no adult pair");
  return { femaleEid: female.eid, maleEid: male.eid };
}

function maritalStatus(world: any): {
  married: number;
  reciprocal: boolean;
  sameHome: boolean;
  validHome: boolean;
  friends: boolean;
} {
  const living = new Map<string, any>();
  for (const eid of world.query(ResidentInfo) as number[]) {
    const info = world.getComponent(eid, ResidentInfo)!;
    living.set(info.id, { eid, info });
  }
  let married = 0;
  let reciprocal = true;
  let sameHome = true;
  let validHome = true;
  let friends = true;
  for (const [id, row] of living) {
    const family = world.getComponent(row.eid, ResidentFamily)!;
    validHome = validHome && homeHouseholdNumber(family.homeId) >= 1 && family.homeId === row.info.homeId;
    if (family.spouseId === null) continue;
    married += 1;
    const spouseRow = living.get(family.spouseId);
    if (!spouseRow) {
      reciprocal = false;
      continue;
    }
    const spouseFamily = world.getComponent(spouseRow.eid, ResidentFamily)!;
    if (spouseFamily.spouseId !== id) reciprocal = false;
    if (spouseRow.info.homeId !== row.info.homeId) sameHome = false;
    const prefs = world.getComponent(row.eid, ResidentPreferences)!;
    if (!prefs.friends.includes(family.spouseId)) friends = false;
  }
  return { married, reciprocal, sameHome, validHome, friends };
}

describe("human lifecycle: founders and progression", () => {
  it("plans deterministic founder lifecycle/family state consistent with roles, homes and existing genomes", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const sim = createTownSim(DEFAULT_TOWN_SEED, map, {
      residents: 50,
      wildlife: 0,
      domestic: 0,
    });
    const plans = planResidents(sim, 50);
    const again = planResidents(sim, 50);
    expect(plans).toHaveLength(50);
    expect(again.map((p) => ({ lifecycle: p.lifecycle, family: p.family }))).toEqual(
      plans.map((p) => ({ lifecycle: p.lifecycle, family: p.family })),
    );
    const ids = new Set<string>();
    const names = new Set<string>();
    let males = 0;
    let females = 0;
    for (const [index, plan] of plans.entries()) {
      const { info, lifecycle, family, genome } = plan;
      ids.add(info.id);
      names.add(info.name);
      expect(info.id).toBe(`r${String(index + 1).padStart(2, "0")}`);
      expect(info.ageGroup).toBe(ageGroupForRole(info.role));
      expect(lifecycle.lifeStage).toBe(info.ageGroup);
      expect(lifecycle.ageTicks).toBeGreaterThanOrEqual(0);
      expect(lifecycle.ageTicks).toBeLessThan(lifecycle.lifespanTicks);
      // Founders never die inside the first week (keeps default/wellbeing stable).
      expect(lifecycle.lifespanTicks - lifecycle.ageTicks).toBeGreaterThan(7 * TOWN_TICKS_PER_DAY);
      const lifespanDays = lifecycle.lifespanTicks / TOWN_TICKS_PER_DAY;
      expect(lifespanDays).toBeGreaterThanOrEqual(35);
      expect(lifespanDays).toBeLessThanOrEqual(85);
      expect(lifecycle.pregnancy).toBeNull();
      expect(lifecycle.sex === "male" || lifecycle.sex === "female").toBe(true);
      if (lifecycle.sex === "male") males += 1;
      else females += 1;
      expect(family.spouseId).toBeNull();
      expect(family.marriageTick).toBeNull();
      expect(family.widowed).toBe(false);
      expect(family.courtshipPartnerId).toBeNull();
      expect(family.courtshipStartTick).toBeNull();
      expect(family.parentIds).toEqual([]);
      expect(family.childrenIds).toEqual([]);
      expect(family.homeId).toBe(info.homeId);
      expect(genome.generation).toBe(0);
      expect(genome.parentIds).toEqual([null, null]);
    }
    expect(ids.size).toBe(50);
    expect(names.size).toBe(50);
    expect(males).toBeGreaterThan(0);
    expect(females).toBeGreaterThan(0);

    // Effective lifespan derives from metabolism genome (low metabolism lives longer).
    const base = founderResidentGenome(DEFAULT_TOWN_SEED, 0, { id: "r-test" });
    const slowLoci = { ...base.loci, metabolism: [0, 0] as [number, number] };
    const fastLoci = { ...base.loci, metabolism: [1000, 1000] as [number, number] };
    const slow = effectiveResidentLifespanTicks(
      DEFAULT_TOWN_SEED,
      { id: "r-test" },
      { ...base, loci: slowLoci },
    );
    const fast = effectiveResidentLifespanTicks(
      DEFAULT_TOWN_SEED,
      { id: "r-test" },
      { ...base, loci: fastLoci },
    );
    expect(slow).toBeGreaterThan(fast);
    // Stage helper boundaries.
    const life = plans[0]!.lifecycle;
    expect(residentLifeStageForAge(0, life.lifespanTicks)).toBe("child");
    expect(residentLifeStageForAge(4 * TOWN_TICKS_PER_DAY, life.lifespanTicks, sim.human)).toBe("teen");
    expect(residentLifeStageForAge(10 * TOWN_TICKS_PER_DAY, life.lifespanTicks, sim.human)).toBe("adult");
    expect(residentLifeStageForAge(life.lifespanTicks, life.lifespanTicks, sim.human)).toBe("elder");
  });

  it("ages stages, assigns jobs, retires, and emits bounded lifecycle events", () => {
    const { server, world, worldEid } = makeServer();
    const { events } = attachObserver(server);
    const child = findResident(world, (info) => info.role === "child")!;
    const teenager = findResident(world, (info) => info.role === "student")!;
    const adult = findResident(world, (info) => info.role === "farmer")!;
    const elder = findResident(world, (info) => info.role === "retiree")!;

    // Move each across the next daily threshold.
    setLifecycle(world, child.eid, {
      ageTicks: 3 * TOWN_TICKS_PER_DAY - TOWN_TICKS_PER_DAY,
    });
    setLifecycle(world, teenager.eid, {
      ageTicks: 9 * TOWN_TICKS_PER_DAY - TOWN_TICKS_PER_DAY,
    });
    const adultLife = world.getComponent(adult.eid, ResidentLifecycle)!;
    setLifecycle(world, adult.eid, {
      ageTicks: humanElderAgeTicks(adultLife.lifespanTicks) - TOWN_TICKS_PER_DAY,
    });
    const elderLife = world.getComponent(elder.eid, ResidentLifecycle)!;
    setLifecycle(world, elder.eid, {
      ageTicks: elderLife.lifespanTicks - TOWN_TICKS_PER_DAY,
    });

    stepDay(server, world, 2);
    const childAfter = world.getComponent(child.eid, ResidentInfo)!;
    expect(childAfter.role).toBe("student");
    expect(childAfter.ageGroup).toBe("teen");
    expect(childAfter.workplaceId).toBe("school");
    const teenAfter = world.getComponent(teenager.eid, ResidentInfo)!;
    expect(teenAfter.ageGroup).toBe("adult");
    expect(isWorkerRole(teenAfter.role)).toBe(true);
    expect(teenAfter.workplaceId).not.toBeNull();
    const adultAfter = world.getComponent(adult.eid, ResidentInfo)!;
    expect(adultAfter.role).toBe("retiree");
    expect(adultAfter.ageGroup).toBe("elder");
    expect(adultAfter.workplaceId).toBeNull();
    expect(world.hasEntity(elder.eid)).toBe(false);
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.residentDeaths).toBe(1);
    expect(stats.residentOldAgeDeaths).toBe(1);
    expect(stats.residents).toBe(49);
    expect(events.filter((e) => e.name === "town-event" && e.payload.kind === "resident-died")).toHaveLength(1);
    expect(events.filter((e) => e.name === "town-event" && e.payload.kind === "resident-aged").length).toBeGreaterThan(0);
    // Event budget bound is respected.
    const perTick = new Map<number, number>();
    for (const ev of events) {
      if (ev.name !== "town-event") continue;
      perTick.set(ev.payload.tick, (perTick.get(ev.payload.tick) ?? 0) + 1);
    }
    for (const count of perTick.values()) expect(count).toBeLessThanOrEqual(4);
  });

  it("courts, marries (spouse links, friends, shared home) and conceives only married adult couples", () => {
    const { server, world, worldEid } = makeServer();
    stepDay(server, world, 2);
    // Day 2 starts deterministic courtships among single adults.
    let courting = 0;
    for (const eid of world.query(ResidentInfo) as number[]) {
      const family = world.getComponent(eid, ResidentFamily)!;
      if (family.courtshipPartnerId !== null) courting += 1;
    }
    expect(courting).toBeGreaterThanOrEqual(2);
    // By day 4 the first two-day courtships marry.
    advanceDays(server, world, 3, 4);
    let stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.marriages).toBeGreaterThan(0);
    const status = maritalStatus(world);
    expect(status.married).toBeGreaterThan(0);
    expect(status.married % 2).toBe(0);
    expect(status.reciprocal).toBe(true);
    expect(status.sameHome).toBe(true);
    expect(status.validHome).toBe(true);
    expect(status.friends).toBe(true);
    // Married couples start conceiving; earliest human births stay after the 7-day window.
    advanceDays(server, world, 5, 7);
    let pregnancies = 0;
    for (const eid of world.query(ResidentInfo) as number[]) {
      const lifecycle = world.getComponent(eid, ResidentLifecycle)!;
      const family = world.getComponent(eid, ResidentFamily)!;
      if (lifecycle.pregnancy !== null) {
        pregnancies += 1;
        expect(lifecycle.sex).toBe("female");
        expect(family.spouseId).toBe(lifecycle.pregnancy.fatherId);
        expect(lifecycle.pregnancy.litterSize === 1 || lifecycle.pregnancy.litterSize === 2).toBe(true);
      }
    }
    expect(pregnancies).toBeGreaterThan(0);
    stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.residentBirths).toBe(0);
    expect(stats.residentDeaths).toBe(0);
    expect((world.query(ResidentInfo) as number[]).length).toBe(50);
    // Unmarried adults cannot conceive.
    for (const eid of world.query(ResidentInfo) as number[]) {
      const lifecycle = world.getComponent(eid, ResidentLifecycle)!;
      const family = world.getComponent(eid, ResidentFamily)!;
      if (family.spouseId === null) expect(lifecycle.pregnancy).toBeNull();
    }
  });
});

describe("human lifecycle: births, names, lineage and scheduling", () => {
  it("conceives naturally, persists paternal genome, births unique named children, inherits recombined genome/home and survives father death + snapshot restore", () => {
    const options: TownGameOptions = {
      seed: DEFAULT_TOWN_SEED,
      residentCount: 50,
      wildlifeCount: 0,
      domesticCount: 0,
      mutationRate: 0,
    };
    const { server, world, worldEid } = makeServer(options);
    const { events } = attachObserver(server);
    const pair = chooseAdultPair(world);
    marryManually(world, pair.femaleEid, pair.maleEid);

    // Wait for deterministic conception (married adult couple; daily chance).
    let conceived = false;
    for (let day = 2; day <= 25 && !conceived; day += 1) {
      stepDay(server, world, day);
      const life = world.getComponent(pair.femaleEid, ResidentLifecycle)!;
      if (life.pregnancy !== null) conceived = true;
    }
    expect(conceived).toBe(true);
    const motherLifeBefore = world.getComponent(pair.femaleEid, ResidentLifecycle)!;
    const pregnancy = motherLifeBefore.pregnancy!;
    const motherInfo = world.getComponent(pair.femaleEid, ResidentInfo)!;
    const fatherInfo = world.getComponent(pair.maleEid, ResidentInfo)!;
    const fatherGenomeAtConception = world.getComponent(pair.maleEid, ResidentGenome)!;
    expect(pregnancy.fatherId).toBe(fatherInfo.id);
    expect(pregnancy.fatherEntityId).toBe(pair.maleEid);
    expect(pregnancy.fatherName).toBe(fatherInfo.name);
    expect(pregnancy.fatherGenome).toEqual(fatherGenomeAtConception);
    expect(pregnancy.fatherGenome).not.toBe(fatherGenomeAtConception);
    expect(pregnancy.dueTick).toBeGreaterThan(pregnancy.conceivedTick);
    expect(pregnancy.litterSize).toBeGreaterThanOrEqual(1);
    expect(pregnancy.litterSize).toBeLessThanOrEqual(2);
    const livingNames = new Set<string>();
    for (const eid of world.query(ResidentInfo) as number[]) {
      livingNames.add(world.getComponent(eid, ResidentInfo)!.name);
    }
    const livingCountBefore = (world.query(ResidentInfo) as number[]).length;
    const nextNumberBefore = world.getComponent(worldEid, TownDemography)!.nextResidentNumber;
    const homeId = motherInfo.homeId;
    const motherGenome = world.getComponent(pair.femaleEid, ResidentGenome)!;
    const dueTick = pregnancy.dueTick;

    // Snapshot mid-pregnancy and restore; the restored world must preserve the
    // exact pregnancy (including paternal genome) and complete the birth.
    const snapshot = serializeWorld(world, { worldId: "town-human-restore", gameId: "town" });
    const restored = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 50,
        wildlifeCount: 0,
        domesticCount: 0,
        mutationRate: 0,
      }),
      worldId: "town-human-restore",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const rWorld = restored.world;
    const rWorldEid = rWorld.findByKind("world")[0]!;
    const rMotherEid = residentEid(rWorld, motherInfo.id);
    const rFatherEid = residentEid(rWorld, fatherInfo.id);
    expect(rWorld.getComponent(rMotherEid, ResidentLifecycle)).toEqual(motherLifeBefore);
    expect(rWorld.getComponent(rWorldEid, TownDemography)?.nextResidentNumber).toBe(nextNumberBefore);
    expect(rWorld.getComponent(rMotherEid, ResidentFamily)!.spouseId).toBe(fatherInfo.id);

    // Kill the father by old age before the due tick: the saved paternal genome
    // and id must still produce the child.
    setLifecycle(rWorld, rFatherEid, {
      ageTicks: rWorld.getComponent(rFatherEid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    // Advance to the due day. Death processing happens at 06:00 before due births.
    const advanceUntilBirth = (srv: WorldServer, w: any, wEid: number) => {
      let guard = 0;
      while (guard < 30 && w.getComponent(wEid, TownStats)!.residentBirths === 0) {
        const dayNow = Math.floor(w.tick / TOWN_TICKS_PER_DAY) + 1;
        let nextProc = dailyTickForDay(dayNow);
        if (nextProc <= w.tick) nextProc = dailyTickForDay(dayNow + 1);
        if (nextProc > dueTick + TOWN_TICKS_PER_DAY) {
          w.setTick(dueTick - 1);
          srv.step();
        } else {
          stepDay(srv, w, Math.round((nextProc - 600) / TOWN_TICKS_PER_DAY) + 1);
        }
        guard += 1;
      }
    };
    advanceUntilBirth(restored, rWorld, rWorldEid);
    const rStats = rWorld.getComponent(rWorldEid, TownStats)!;
    expect(rStats.residentBirths).toBe(pregnancy.litterSize);
    expect(rStats.residentDeaths).toBeGreaterThanOrEqual(1);
    expect(rStats.residentOldAgeDeaths).toBeGreaterThanOrEqual(1);
    const newborns = (rWorld.query(ResidentInfo) as number[])
      .map((eid) => ({ eid, info: rWorld.getComponent(eid, ResidentInfo)! }))
      .filter((row) => row.info.id !== motherInfo.id && Number(row.info.id.replace(/^r/, "")) >= nextNumberBefore);
    expect(newborns).toHaveLength(pregnancy.litterSize);
    for (const [index, newborn] of newborns.entries()) {
      expect(newborn.info.role).toBe("child");
      expect(newborn.info.ageGroup).toBe("child");
      expect(newborn.info.workplaceId).toBeNull();
      expect(newborn.info.homeId).toBe(homeId);
      expect(newborn.info.household).toBe(homeHouseholdNumber(homeId));
      expect(newborn.info.name.startsWith(fatherInfo.name[0]!)).toBe(true);
      expect(livingNames.has(newborn.info.name)).toBe(false);
      expect(rWorld.query(ResidentInfo).filter((eid) => rWorld.getComponent(eid, ResidentInfo)!.name === newborn.info.name)).toHaveLength(1);
      const genome = rWorld.getComponent(newborn.eid, ResidentGenome)!;
      expect(genome.generation).toBe(1);
      expect(genome.parentIds).toEqual([rMotherEid, rFatherEid]);
      expect(genome.lineageId).toBe(motherGenome.lineageId);
      expect(genome.birthTick).toBe(rWorld.tick);
      for (const locus of RESIDENT_GENE_LOCI) {
        const pairAlleles = genome.loci[locus];
        expect(motherGenome.loci[locus]).toContain(pairAlleles[0]);
        expect(fatherGenomeAtConception.loci[locus]).toContain(pairAlleles[1]);
      }
      const family = rWorld.getComponent(newborn.eid, ResidentFamily)!;
      expect(family.spouseId).toBeNull();
      expect(family.parentIds).toEqual([motherInfo.id, fatherInfo.id]);
      expect(family.homeId).toBe(homeId);
      expect(rWorld.getComponent(newborn.eid, ResidentLifecycle)!.lifeStage).toBe("child");
      expect(rWorld.getComponent(newborn.eid, ResidentLifecycle)!.ageTicks).toBe(0);
      expect(rWorld.getComponent(newborn.eid, ResidentNeeds)).toBeDefined();
      expect(rWorld.getComponent(newborn.eid, ResidentPreferences)).toBeDefined();
      expect(rWorld.getComponent(newborn.eid, ResidentState)!.activity).toBe("sleeping");
      // Newborn friends include living family (mother) - father died.
      const prefs = rWorld.getComponent(newborn.eid, ResidentPreferences)!;
      expect(prefs.friends).toContain(motherInfo.id);
      void index;
    }
    const rMotherAfter = rWorld.getComponent(rMotherEid, ResidentFamily)!;
    expect(rMotherAfter.childrenIds).toEqual(expect.arrayContaining(newborns.map((n) => n.info.id)));
    expect(rMotherAfter.spouseId).toBeNull();
    expect(rMotherAfter.widowed).toBe(true);
    expect(rWorld.getComponent(rMotherEid, ResidentLifecycle)!.pregnancy).toBeNull();
    expect(rWorld.getComponent(rWorldEid, TownDemography)!.nextResidentNumber).toBe(
      nextNumberBefore + pregnancy.litterSize,
    );
    // Original world also reaches birth independently.
    advanceUntilBirth(server, world, worldEid);
    expect(world.getComponent(worldEid, TownStats)!.residentBirths).toBe(pregnancy.litterSize);
    expect(events.filter((e) => e.name === "town-event" && e.payload.kind === "resident-born").length).toBeGreaterThan(0);
    void livingCountBefore;

    // Genome inheritance helper: mutation is bounded and deterministic.
    const baseMother = founderResidentGenome(DEFAULT_TOWN_SEED, 1, { id: "m" });
    const baseFather = founderResidentGenome(DEFAULT_TOWN_SEED, 2, { id: "f" });
    const params = {
      seed: DEFAULT_TOWN_SEED,
      motherGenome: baseMother,
      motherId: 10,
      fatherGenome: baseFather,
      fatherId: 20,
      birthTick: 777,
      offspringIndex: 0,
      mutationRate: 1,
    };
    const childA = inheritResidentGenome(params);
    const childB = inheritResidentGenome(params);
    expect(childA).toEqual(childB);
    expect(childA.generation).toBe(1);
    expect(childA.parentIds).toEqual([10, 20]);
    for (const locus of RESIDENT_GENE_LOCI) {
      for (let side = 0; side < 2; side += 1) {
        const allele = childA.loci[locus][side]!;
        const parent = side === 0 ? baseMother.loci[locus] : baseFather.loci[locus];
        expect(allele).toBeGreaterThanOrEqual(0);
        expect(allele).toBeLessThanOrEqual(1000);
        expect(Math.min(Math.abs(allele - parent[0]), Math.abs(allele - parent[1]))).toBeLessThanOrEqual(
          MUTATION_MAX_DELTA,
        );
      }
    }
    expect(cloneResidentGenome(childA)).toEqual(childA);
    expect(cloneResidentGenome(childA)).not.toBe(childA);
  }, 20000);

  it("keeps children/teens in school routines and never working, and elders retired", () => {
    const { server, world } = makeServer();
    const child = findResident(world, (info) => info.role === "child")!;
    const info = child.info;
    expect(info.ageGroup).toBe("child");
    expect(info.workplaceId).toBeNull();
    // Jump to 09:30 (tick 950 = 09:30) and let the child BT travel to school.
    world.setTick(949);
    server.step();
    expect(world.getComponent(world.findByKind("world")[0]!, TownClock)?.day).toBe(1);
    let studied = false;
    let worked = false;
    for (let i = 0; i < 120; i += 1) {
      server.step();
      const state = world.getComponent(child.eid, ResidentState)!;
      if (state.activity === "studying" && state.placeId === "school") studied = true;
      if (state.activity === "working") worked = true;
    }
    expect(studied).toBe(true);
    expect(worked).toBe(false);
    const routineRole = ROLE_DEFS.child;
    expect(routineRole.school).not.toBeNull();
    expect(routineRole.shift).toBeNull();
    // Elder stays retired with no workplace during daytime.
    const elder = findResident(world, (i) => i.role === "retiree")!;
    for (let i = 0; i < 60; i += 1) {
      server.step();
      const state = world.getComponent(elder.eid, ResidentState)!;
      expect(state.activity).not.toBe("working");
    }
  });
});

describe("human lifecycle: death, inheritance, succession and offline", () => {
  it("removes old-age deaths cleanly, widows spouses, passes home/jobs to adult children and keeps essential roles staffed", () => {
    const { server, world, worldEid } = makeServer();
    const { events } = attachObserver(server);
    const doctor = findResident(world, (info) => info.role === "doctor")!;
    // --- Scenario A: widowed spouse keeps home, becomes widowed ---
    const couple = chooseAdultPair(world, new Set([doctor.eid]));
    const spouseHome = (world.getComponent(couple.femaleEid, ResidentInfo) as ResidentInfoComponent).homeId;
    marryManually(world, couple.femaleEid, couple.maleEid, spouseHome);
    const maleInfo = world.getComponent(couple.maleEid, ResidentInfo) as ResidentInfoComponent;
    const femaleInfo = world.getComponent(couple.femaleEid, ResidentInfo) as ResidentInfoComponent;
    setLifecycle(world, couple.maleEid, {
      ageTicks: world.getComponent(couple.maleEid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    // --- Scenario B: doctor dies without a spouse; an adult child inherits home + job ---
    const child = findResident(
      world,
      (info, eid) =>
        eid !== doctor.eid &&
        eid !== couple.femaleEid &&
        eid !== couple.maleEid &&
        info.role === "farmer" &&
        world.getComponent(eid, ResidentLifecycle)!.lifeStage === "adult",
    )!;
    const doctorHome = doctor.info.homeId;
    setFamily(world, doctor.eid, { spouseId: null, widowed: false, marriageTick: null });
    setFamily(world, child.eid, {
      parentIds: [doctor.info.id],
      spouseId: null,
      widowed: false,
      marriageTick: null,
    });
    setFamily(world, doctor.eid, { childrenIds: [child.info.id] });
    // Ensure the child is not already co-located (tests home inheritance move).
    if (child.info.homeId === doctorHome) {
      setHome(world, child.eid, doctorHome === "home-18" ? "home-17" : "home-18");
    }
    const childOldHome = (world.getComponent(child.eid, ResidentInfo) as ResidentInfoComponent).homeId;
    setLifecycle(world, doctor.eid, {
      ageTicks: world.getComponent(doctor.eid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    void femaleInfo;

    stepDay(server, world, 2);
    // Widow:
    expect(world.hasEntity(couple.maleEid)).toBe(false);
    const widowFamily = world.getComponent(couple.femaleEid, ResidentFamily)!;
    expect(widowFamily.spouseId).toBeNull();
    expect(widowFamily.widowed).toBe(true);
    expect(widowFamily.marriageTick).not.toBeNull();
    expect((world.getComponent(couple.femaleEid, ResidentInfo) as ResidentInfoComponent).homeId).toBe(spouseHome);
    // Doctor death + inheritance:
    expect(world.hasEntity(doctor.eid)).toBe(false);
    const childAfter = world.getComponent(child.eid, ResidentInfo) as ResidentInfoComponent;
    expect(childAfter.homeId).toBe(doctorHome);
    expect((world.getComponent(child.eid, ResidentFamily) as ResidentFamilyComponent).homeId).toBe(doctorHome);
    expect(childAfter.role).toBe("doctor");
    expect(childAfter.workplaceId).toBe("clinic");
    expect(childAfter.ageGroup).toBe("adult");
    // Stats and events:
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.residentDeaths).toBe(2);
    expect(stats.residentOldAgeDeaths).toBe(2);
    expect(stats.residents).toBe(48);
    expect(stats.residentMaxGeneration).toBe(0);
    const diedEvents = events.filter(
      (e) => e.name === "town-event" && e.payload.kind === "resident-died",
    );
    expect(diedEvents.length).toBeGreaterThanOrEqual(1);
    // Essential role coverage: every target worker role still has >= 1 living resident.
    const targets = initialResidentRoleCounts(50);
    const roles = new Set<string>();
    for (const eid of world.query(ResidentInfo) as number[]) {
      roles.add(world.getComponent(eid, ResidentInfo)!.role);
    }
    for (const role of WORKER_ROLES) {
      if ((targets[role] ?? 0) > 0) expect(roles.has(role), `role ${role} staffed`).toBe(true);
    }
    void childOldHome;

    // --- Scenario C: no adult child -> donor reassignment still covers an essential role ---
    const second = makeServer();
    const doctor2 = findResident(second.world, (info) => info.role === "doctor")!;
    setLifecycle(second.world, doctor2.eid, {
      ageTicks: second.world.getComponent(doctor2.eid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    stepDay(second.server, second.world, 2);
    expect(second.world.hasEntity(doctor2.eid)).toBe(false);
    const roles2 = new Set<string>();
    for (const eid of second.world.query(ResidentInfo) as number[]) {
      roles2.add(second.world.getComponent(eid, ResidentInfo)!.role);
    }
    expect(roles2.has("doctor")).toBe(true);
    const secondStats = second.world.getComponent(second.worldEid, TownStats)!;
    expect(secondStats.residents).toBe(49);
    expect(secondStats.residentDeaths).toBe(1);
  });

  it("pauses and shifts human timers during offline advance (bounded, no backlog births/stats change)", () => {
    const { server, world, worldEid } = makeServer();
    stepDay(server, world, 2);
    advanceDays(server, world, 3, 4);
    // Ensure there is a pregnancy and/or courtship to inspect.
    const pair = chooseAdultPair(world);
    marryManually(world, pair.femaleEid, pair.maleEid);
    stepDay(server, world, 5);
    let pregnantEid: number | null = null;
    for (let day = 6; day <= 15 && pregnantEid === null; day += 1) {
      stepDay(server, world, day);
      for (const eid of world.query(ResidentInfo) as number[]) {
        if (world.getComponent(eid, ResidentLifecycle)!.pregnancy !== null) {
          pregnantEid = eid;
          break;
        }
      }
    }
    expect(pregnantEid).not.toBeNull();
    const beforeLife = world.getComponent(pregnantEid!, ResidentLifecycle)!;
    const beforeFamily = world.getComponent(pregnantEid!, ResidentFamily)!;
    const beforeStats = { ...world.getComponent(worldEid, TownStats)! };
    const beforeResidents = (world.query(ResidentInfo) as number[]).length;
    const beforeNextNumber = world.getComponent(worldEid, TownDemography)!.nextResidentNumber;
    const fromTick = Math.max(world.tick, 1);
    const toTick = fromTick + 60 * TOWN_TICKS_PER_DAY; // 60-day offline jump
    world.setTick(toTick);
    advanceTownOffline(
      world,
      {
        fromTick,
        toTick,
        elapsedTicks: 60 * TOWN_TICKS_PER_DAY,
        elapsedMs: 60 * TOWN_TICKS_PER_DAY * 50,
        appliedMs: 60 * TOWN_TICKS_PER_DAY * 50,
        tickRate: 20,
      },
      DEFAULT_TOWN_SEED,
    );
    const afterLife = world.getComponent(pregnantEid!, ResidentLifecycle)!;
    // Aging freezes; pregnancy timers keep their remaining ticks relative to resume.
    expect(afterLife.ageTicks).toBe(beforeLife.ageTicks);
    expect(afterLife.lifespanTicks).toBe(beforeLife.lifespanTicks);
    expect(afterLife.pregnancy!.dueTick - toTick).toBe(
      Math.max(0, beforeLife.pregnancy!.dueTick - fromTick),
    );
    expect(afterLife.reproductionCooldownUntilTick - toTick).toBe(
      beforeLife.reproductionCooldownUntilTick - fromTick,
    );
    const afterFamily = world.getComponent(pregnantEid!, ResidentFamily)!;
    if (beforeFamily.courtshipStartTick !== null && afterFamily.courtshipStartTick !== null) {
      expect(toTick - afterFamily.courtshipStartTick).toBe(fromTick - beforeFamily.courtshipStartTick);
    }
    expect(world.getComponent(worldEid, TownStats)).toEqual(beforeStats);
    expect((world.query(ResidentInfo) as number[]).length).toBe(beforeResidents);
    expect(world.getComponent(worldEid, TownDemography)!.nextResidentNumber).toBe(beforeNextNumber);
    expect(world.getComponent(worldEid, TownClock)!.day).toBeGreaterThan(60);
    // Resume a few ticks: no huge backlog births/deaths burst, stats change at most via normal ticking.
    for (let i = 0; i < 5; i += 1) server.step();
    expect((world.query(ResidentInfo) as number[]).length).toBeLessThanOrEqual(beforeResidents + 2);
    expect(world.getComponent(worldEid, TownStats)!.residentBirths - beforeStats.residentBirths).toBeLessThanOrEqual(2);
  });

  it("stays deterministic across identical fresh runs and stable over 60 simulated days", () => {
    const buildRun = () => {
      const { server, world, worldEid } = makeServer();
      advanceDays(server, world, 2, 60);
      const snap = serializeWorld(world, { worldId: "town-human-60d", gameId: "town" });
      const ids = world.query(ResidentInfo) as number[];
      const ageGroups = { child: 0, teen: 0, adult: 0, elder: 0 };
      const roles = new Set<string>();
      const homes = new Map<string, number>();
      let reciprocalSpouses = true;
      let homeSync = true;
      let validMarriageAge = true;
      for (const eid of ids) {
        const info = world.getComponent(eid, ResidentInfo)!;
        const lifecycle = world.getComponent(eid, ResidentLifecycle)!;
        const family = world.getComponent(eid, ResidentFamily)!;
        const genome = world.getComponent(eid, ResidentGenome)!;
        ageGroups[lifecycle.lifeStage] += 1;
        roles.add(info.role);
        homes.set(info.homeId, (homes.get(info.homeId) ?? 0) + 1);
        if (family.homeId !== info.homeId) homeSync = false;
        if (family.spouseId !== null) {
          const spouseEid = (world.query(ResidentInfo) as number[]).find(
            (other) => world.getComponent(other, ResidentInfo)!.id === family.spouseId,
          );
          if (spouseEid === undefined) reciprocalSpouses = false;
          else if (world.getComponent(spouseEid, ResidentFamily)!.spouseId !== info.id) reciprocalSpouses = false;
          if (lifecycle.pregnancy !== null && info.id !== family.spouseId) validMarriageAge = validMarriageAge;
        }
        expect(genome.generation).toBeGreaterThanOrEqual(0);
        expect(TOWN_TICKS_PER_DAY).toBeGreaterThan(0);
      }
      const stats = world.getComponent(worldEid, TownStats)!;
      return {
        snap: JSON.stringify(snap.entities),
        stats,
        population: ids.length,
        ageGroups,
        roles,
        homes,
        reciprocalSpouses,
        homeSync,
        validMarriageAge,
      };
    };
    const a = buildRun();
    const b = buildRun();
    expect(a.snap).toBe(b.snap);
    expect(a.stats).toEqual(b.stats);
    expect(a.population).toBeGreaterThanOrEqual(25);
    expect(a.population).toBeLessThanOrEqual(68);
    expect(a.population).toBeLessThanOrEqual(18 * HUMAN_HOUSEHOLD_MAX_SIZE);
    expect(a.stats.residentBirths).toBeGreaterThan(0);
    expect(a.stats.residentDeaths).toBeGreaterThan(0);
    expect(a.stats.marriages).toBeGreaterThan(0);
    expect(a.stats.residentMaxGeneration).toBeGreaterThanOrEqual(2);
    expect(a.ageGroups.child).toBeGreaterThan(0);
    expect(a.ageGroups.teen).toBeGreaterThan(0);
    expect(a.ageGroups.adult).toBeGreaterThan(0);
    expect(a.ageGroups.elder).toBeGreaterThan(0);
    expect(a.reciprocalSpouses).toBe(true);
    expect(a.homeSync).toBe(true);
    for (const count of a.homes.values()) expect(count).toBeLessThanOrEqual(HUMAN_HOUSEHOLD_MAX_SIZE);
    const targets = initialResidentRoleCounts(50);
    for (const role of WORKER_ROLES) {
      if ((targets[role] ?? 0) > 0) expect(a.roles.has(role), `role ${role} staffed at day 60`).toBe(true);
    }
    expect(a.stats.residents).toBe(a.population);
    void ageGroupForRole;
    void buildResidentPreferences;
    void HUMAN_LIFECYCLE_MINUTE;
  }, 20000);
});

describe("human lifecycle: snapshot restore and option validation", () => {
  it("restores mid-marriage and mid-childhood snapshots and continues stage transitions deterministically", () => {
    const first = makeServer();
    advanceDays(first.server, first.world, 2, 4);
    const snapshot = serializeWorld(first.world, {
      worldId: "town-human-mid-restore",
      gameId: "town",
    });
    const restored = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 50,
        wildlifeCount: 0,
        domesticCount: 0,
      }),
      worldId: "town-human-mid-restore",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const rWorld = restored.world;
    const rWorldEid = rWorld.findByKind("world")[0]!;
    expect(rWorld.getComponent(rWorldEid, TownStats)).toEqual(
      first.world.getComponent(first.worldEid, TownStats),
    );
    expect(rWorld.getComponent(rWorldEid, TownDemography)).toEqual(
      first.world.getComponent(first.worldEid, TownDemography),
    );
    const lifecycleRows = (world: any) =>
      (world.query(ResidentInfo) as number[])
        .map((eid) => {
          const info = world.getComponent(eid, ResidentInfo)!;
          return {
            id: info.id,
            life: world.getComponent(eid, ResidentLifecycle),
            family: world.getComponent(eid, ResidentFamily),
          };
        })
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(lifecycleRows(rWorld)).toEqual(lifecycleRows(first.world));
    const married = lifecycleRows(rWorld).find((row) => row.family.spouseId !== null)!;
    expect(married).toBeDefined();
    expect(married.family.marriageTick).not.toBeNull();
    stepDay(restored, rWorld, 5);
    expect(rWorld.getComponent(rWorldEid, TownDemography)!.lastLifecycleDay).toBe(5);
    expect(rWorld.getComponent(rWorldEid, TownStats)!.marriages).toBeGreaterThanOrEqual(
      first.world.getComponent(first.worldEid, TownStats)!.marriages,
    );

    // Mid-childhood restore: founder child just before the child -> teen boundary.
    const childhood = makeServer();
    const child = findResident(childhood.world, (info) => info.role === "child")!;
    setLifecycle(childhood.world, child.eid, {
      ageTicks: 3 * TOWN_TICKS_PER_DAY - TOWN_TICKS_PER_DAY / 2,
      lifeStage: "child",
    });
    const childSnap = serializeWorld(childhood.world, {
      worldId: "town-human-child-restore",
      gameId: "town",
    });
    const restoredChildhood = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 50,
        wildlifeCount: 0,
        domesticCount: 0,
      }),
      worldId: "town-human-child-restore",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot: childSnap,
      logger: silentLogger(),
    });
    const rcWorld = restoredChildhood.world;
    const rcEid = residentEid(rcWorld, child.info.id);
    expect(rcWorld.getComponent(rcEid, ResidentLifecycle)).toEqual(
      childhood.world.getComponent(child.eid, ResidentLifecycle),
    );
    expect(rcWorld.getComponent(rcEid, ResidentFamily)).toEqual(
      childhood.world.getComponent(child.eid, ResidentFamily),
    );
    stepDay(restoredChildhood, rcWorld, 2);
    stepDay(childhood.server, childhood.world, 2);
    expect(rcWorld.getComponent(rcEid, ResidentInfo)).toEqual(
      childhood.world.getComponent(child.eid, ResidentInfo),
    );
    expect((rcWorld.getComponent(rcEid, ResidentInfo) as ResidentInfoComponent).role).toBe("student");
    expect((rcWorld.getComponent(rcEid, ResidentInfo) as ResidentInfoComponent).ageGroup).toBe("teen");
    expect(rcWorld.getComponent(rcEid, ResidentLifecycle)!.lifeStage).toBe("teen");

    // Human config options are validated.
    expect(() => createTownGame({ human: { lifespanDays: 0 } })).toThrow(/Invalid town human/);
    expect(() => createTownGame({ human: { gestationDays: 0 } })).toThrow(/Invalid town human/);
  });
});

describe("human lifecycle: AI bridge compatibility", () => {
  it("includes life-stage/family fields in AI observations and prunes dead assigned residents safely", async () => {
    const { server, world, worldEid } = makeServer({ residentCount: 12 });
    const doctor = findResident(world, (info) => info.role === "farmer")!;
    const observation = buildObservation(world, doctor.eid);
    expect(observation).not.toBeNull();
    expect(observation!.resident.sex).toBe(
      world.getComponent(doctor.eid, ResidentLifecycle)!.sex,
    );
    expect(observation!.resident.lifeStage).toBe(
      world.getComponent(doctor.eid, ResidentLifecycle)!.lifeStage,
    );
    expect(observation!.resident.ageDays).toBeGreaterThanOrEqual(0);
    expect(observation!.resident.spouseId).toBeNull();
    expect(observation!.resident.spouseName).toBeNull();
    expect(observation!.resident.childrenCount).toBe(0);
    expect(observation!.resident.parentIds).toEqual([]);
    expect(observation!.resident.pregnant).toBe(false);
    expect(observation!.resident.pregnancyDueDay).toBeNull();
    let fetchCalls = 0;
    const service = new TownAIService({
      config: parseTownAIConfig({
        TOWN_AI_BASE_URL: "http://mock.local/v1",
        TOWN_AI_RESIDENTS: doctor.info.id,
      }),
      world,
      worldId: "human-ai-cleanup",
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, text: async () => "{}" };
      },
      autoSchedule: false,
      directiveTtlTicks: 10,
    });
    service.start();
    expect(service.getStats().assigned).toBe(1);
    // Kill the assigned resident via old age; poll prunes the dead assignment.
    const doctorEid = doctor.eid;
    setLifecycle(world, doctorEid, {
      ageTicks: world.getComponent(doctorEid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    stepDay(server, world, 2);
    expect(world.hasEntity(doctorEid)).toBe(false);
    expect(world.getComponent(worldEid, TownStats)!.residentDeaths).toBe(1);
    service.poll();
    expect(service.getStats().assigned).toBe(0);
    expect(service.inFlightCount).toBe(0);
    expect(fetchCalls).toBe(0);
    await service.stop();
  });
});
