import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ACTIVITY_CODES,
  DEFAULT_DOMESTIC_COUNT,
  EMOTION_KEYS,
  MEMORY_MAX_ENTRIES,
  RELATIONSHIP_MAX_EDGES,
  DEFAULT_RESIDENT_COUNT,
  DEFAULT_TOWN_SEED,
  DEFAULT_WILDLIFE_COUNT,
  TOWN_TICKS_PER_DAY,
  weatherForTick,
} from "../games/town/index.js";
import {
  DEFAULT_SAMPLE_EVERY_TICKS,
  DEFAULT_TOWN_SIM_DAYS,
  TOWN_TRACE_VERSION,
  formatDayLine,
  formatSummary,
  parseTownSimArgs,
  runTownSim,
  usage,
  type TownDayMetrics,
  type TownSimCliOptions,
  type TownSimSummary,
  type TownTraceMeta,
  type TownTraceSample,
} from "../scripts/town-sim.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "town-sim-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function requireParsed(value: TownSimCliOptions | string): TownSimCliOptions {
  if (typeof value === "string") {
    throw new Error(`expected parsed options, got error: ${value}`);
  }
  return value;
}

function stripDayTiming(metrics: TownDayMetrics): Omit<TownDayMetrics, "elapsedMs" | "msPerTick"> {
  const { elapsedMs: _elapsedMs, msPerTick: _msPerTick, ...rest } = metrics;
  return rest;
}

function stripSummaryTiming(summary: TownSimSummary): Omit<
  TownSimSummary,
  "elapsedMs" | "msPerTick" | "snapshotMs" | "tracePath" | "samples" | "daysMetrics"
> {
  const {
    elapsedMs: _elapsedMs,
    msPerTick: _msPerTick,
    snapshotMs: _snapshotMs,
    tracePath: _tracePath,
    samples: _samples,
    daysMetrics: _daysMetrics,
    ...rest
  } = summary;
  return rest;
}

function stripSampleTiming(sample: TownTraceSample): Omit<TownTraceSample, "msPerTick"> {
  const { msPerTick: _msPerTick, ...rest } = sample;
  return rest;
}

function readTrace(path: string): { meta: TownTraceMeta; samples: TownTraceSample[] } {
  const raw = readFileSync(path, "utf8");
  expect(raw.endsWith("\n")).toBe(true);
  const lines = raw.slice(0, -1).split("\n");
  const records = lines.map((line) => JSON.parse(line) as { type?: string });
  expect(records[0]!.type).toBe("meta");
  for (const record of records.slice(1)) expect(record.type).toBe("sample");
  return {
    meta: records[0] as unknown as TownTraceMeta,
    samples: records.slice(1) as unknown as TownTraceSample[],
  };
}

describe("town-sim CLI arguments", () => {
  it("parses defaults matching the town defaults", () => {
    const parsed = requireParsed(parseTownSimArgs([]));
    expect(parsed).toEqual({
      days: DEFAULT_TOWN_SIM_DAYS,
      residents: DEFAULT_RESIDENT_COUNT,
      wildlife: DEFAULT_WILDLIFE_COUNT,
      domestic: DEFAULT_DOMESTIC_COUNT,
      seed: DEFAULT_TOWN_SEED,
      sampleEvery: DEFAULT_SAMPLE_EVERY_TICKS,
      quiet: false,
      json: false,
      help: false,
    });
    expect(DEFAULT_TOWN_SIM_DAYS).toBe(3);
    expect(DEFAULT_SAMPLE_EVERY_TICKS).toBe(120);
    expect(DEFAULT_RESIDENT_COUNT).toBe(50);
    expect(DEFAULT_WILDLIFE_COUNT).toBe(100);
    expect(DEFAULT_DOMESTIC_COUNT).toBe(60);
  });

  it("parses custom flags including record, json and quiet", () => {
    const parsed = requireParsed(
      parseTownSimArgs([
        "--days",
        "5",
        "--residents",
        "12",
        "--wildlife",
        "0",
        "--domestic",
        "9",
        "--seed",
        "42",
        "--sample-every",
        "60",
        "--record",
        "/tmp/town/x.jsonl",
        "--json",
        "--quiet",
      ]),
    );
    expect(parsed).toEqual({
      days: 5,
      residents: 12,
      wildlife: 0,
      domestic: 9,
      seed: 42,
      sampleEvery: 60,
      recordPath: "/tmp/town/x.jsonl",
      quiet: true,
      json: true,
      help: false,
    });
    expect(requireParsed(parseTownSimArgs(["--help"])).help).toBe(true);
    expect(requireParsed(parseTownSimArgs(["-h"])).help).toBe(true);
  });

  it("rejects invalid values with descriptive errors", () => {
    const cases: Array<[string[], RegExp]> = [
      [["--days", "0"], /Invalid --days/],
      [["--days", "366"], /Invalid --days/],
      [["--days", "1.5"], /Invalid --days/],
      [["--days", "abc"], /Invalid --days/],
      [["--days"], /Invalid --days/],
      [["--residents", "0"], /Invalid --residents/],
      [["--residents", "201"], /Invalid --residents/],
      [["--residents", "2.5"], /Invalid --residents/],
      [["--wildlife", "-1"], /Invalid --wildlife/],
      [["--wildlife", "401"], /Invalid --wildlife/],
      [["--domestic", "-1"], /Invalid --domestic/],
      [["--domestic", "301"], /Invalid --domestic/],
      [["--seed", "-1"], /Invalid --seed/],
      [["--seed", "1.5"], /Invalid --seed/],
      [["--seed", "nope"], /Invalid --seed/],
      [["--seed"], /Invalid --seed/],
      [["--sample-every", "0"], /Invalid --sample-every/],
      [["--sample-every", "1.5"], /Invalid --sample-every/],
      [["--sample-every"], /Invalid --sample-every/],
      [["--record"], /Invalid --record/],
      [["--record", "--json"], /Invalid --record/],
      [["--unknown"], /Unknown argument: --unknown/],
    ];
    for (const [argv, pattern] of cases) {
      const parsed = parseTownSimArgs(argv);
      expect(typeof parsed, `argv ${argv.join(" ")}`).toBe("string");
      expect(parsed as string).toMatch(pattern);
    }
  });

  it("prints usage with all flags and examples", () => {
    const text = usage();
    for (const flag of [
      "--days",
      "--residents",
      "--wildlife",
      "--domestic",
      "--seed",
      "--sample-every",
      "--record",
      "--quiet",
      "--json",
      "--help",
    ]) {
      expect(text).toContain(flag);
    }
    expect(text).toContain("pnpm exec tsx scripts/town-sim.ts --days 3 --json");
    expect(text).toContain("Exit codes: 0 success, 2 invalid arguments, 1 runtime error.");
  });

  it("validates runner options", () => {
    expect(() => runTownSim({ days: 0 })).toThrow(/days/);
    expect(() => runTownSim({ days: 366 })).toThrow(/days/);
    expect(() => runTownSim({ residents: 0 })).toThrow(/residents/);
    expect(() => runTownSim({ residents: 201 })).toThrow(/residents/);
    expect(() => runTownSim({ wildlife: 401 })).toThrow(/wildlife/);
    expect(() => runTownSim({ domestic: 301 })).toThrow(/domestic/);
    expect(() => runTownSim({ seed: -1 })).toThrow(/seed/);
    expect(() => runTownSim({ sampleEvery: 0 })).toThrow(/sampleEvery/);
    expect(() => runTownSim({ recordPath: "" })).toThrow(/recordPath/);
  });
});

describe("town-sim headless simulation lab", () => {
  it("runs one day with residents + wildlife + domestic, records a trace and is deterministic", () => {
    const dir = makeTempDir();
    const traceA = join(dir, "nested", "trace-a.jsonl");
    const traceB = join(dir, "nested", "trace-b.jsonl");
    const baseOptions = {
      days: 1,
      residents: 10,
      wildlife: 10,
      domestic: 8,
      seed: DEFAULT_TOWN_SEED,
      sampleEvery: 120,
    };

    let onDayCalls = 0;
    const resultA = runTownSim({
      ...baseOptions,
      recordPath: traceA,
      onDay: (metrics) => {
        onDayCalls += 1;
        expect(metrics.day).toBe(1);
      },
    });
    const resultB = runTownSim({ ...baseOptions, recordPath: traceB });

    expect(onDayCalls).toBe(1);
    const summary = resultA.summary;
    expect(summary.gameId).toBe("town");
    expect(summary.seed).toBe(DEFAULT_TOWN_SEED);
    expect(summary.config).toEqual({
      residentCount: 10,
      wildlifeCount: 10,
      domesticCount: 8,
    });
    expect(summary.days).toBe(1);
    expect(summary.ticks).toBe(TOWN_TICKS_PER_DAY);
    expect(summary.ticksPerDay).toBe(TOWN_TICKS_PER_DAY);
    expect(summary.tickRate).toBe(20);
    expect(summary.sampleEveryTicks).toBe(120);
    expect(summary.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(summary.msPerTick)).toBe(true);
    expect(summary.msPerTick).toBeGreaterThan(0);
    expect(summary.snapshotMs).toBeGreaterThanOrEqual(0);
    expect(summary.snapshotBytes).toBeGreaterThan(0);

    // 1 world + 10 residents + live animals + 1 observer visitor.
    expect(summary.residents).toBe(10);
    expect(summary.residentLifecycle.population).toBe(10);
    expect(
      summary.residentLifecycle.ageGroups.child +
        summary.residentLifecycle.ageGroups.teen +
        summary.residentLifecycle.ageGroups.adult +
        summary.residentLifecycle.ageGroups.elder,
    ).toBe(10);
    expect(summary.residentLifecycle.sex.male + summary.residentLifecycle.sex.female).toBe(10);
    expect(summary.residentLifecycle.households).toBeGreaterThan(0);
    expect(summary.residentLifecycle.couples).toBe(0);
    expect(summary.residentLifecycle.pregnancies).toBe(0);
    expect(summary.residentLifecycle.generations.max).toBe(0);
    expect(summary.residentLifecycle.missingWorkerRoles).toEqual([]);
    expect(summary.residentLifecycle.occupations.farmer).toBeGreaterThan(0);
    expect(summary.stats.residentBirths).toBe(0);
    expect(summary.stats.residentDeaths).toBe(0);
    expect(summary.stats.marriages).toBe(0);
    expect(summary.stats.residentMaxGeneration).toBe(0);
    expect(summary.animals.total).toBe(summary.animals.wildlife + summary.animals.domestic);
    // Natural births can grow the population up to the hard safety cap (1.35x initial).
    const animalCap = Math.max(20, Math.round((10 + 8) * 1.35));
    expect(summary.animals.wildlife).toBeGreaterThanOrEqual(0);
    expect(summary.animals.domestic).toBeGreaterThanOrEqual(0);
    expect(summary.animals.total).toBeLessThanOrEqual(animalCap);
    expect(summary.animals.ageClasses.juvenile + summary.animals.ageClasses.adult + summary.animals.ageClasses.elder).toBe(
      summary.animals.total,
    );
    expect(summary.animals.generations.min).toBeLessThanOrEqual(summary.animals.generations.max);
    expect(summary.animals.generations.mean).toBeGreaterThanOrEqual(summary.animals.generations.min);
    expect(summary.animals.generations.mean).toBeLessThanOrEqual(summary.animals.generations.max);
    for (const locus of ["speed", "fearfulness", "sociability", "metabolism", "foraging", "fertility", "longevity", "size", "coat"]) {
      const stat = summary.animals.phenotypes.overall[locus as keyof typeof summary.animals.phenotypes.overall];
      expect(stat.avg).toBeGreaterThanOrEqual(0);
      expect(stat.avg).toBeLessThanOrEqual(1);
      expect(stat.min).toBeLessThanOrEqual(stat.avg);
      expect(stat.max).toBeGreaterThanOrEqual(stat.avg);
    }
    expect(summary.forage.totalBiomass).toBeGreaterThanOrEqual(0);
    expect(summary.forage.totalCapacity).toBeGreaterThan(0);
    expect(summary.forage.totalBiomass).toBeLessThanOrEqual(summary.forage.totalCapacity + 0.01);
    expect(Object.keys(summary.forage.pools)).toHaveLength(9);
    for (const locus of ["fearfulness", "sociability", "diligence", "curiosity", "metabolism"] as const) {
      expect(summary.residentTemperament.avg[locus]).toBeGreaterThanOrEqual(0);
      expect(summary.residentTemperament.avg[locus]).toBeLessThanOrEqual(1);
      expect(summary.residentTemperament.min[locus]).toBeLessThanOrEqual(summary.residentTemperament.avg[locus]);
      expect(summary.residentTemperament.max[locus]).toBeGreaterThanOrEqual(summary.residentTemperament.avg[locus]);
    }
    expect(summary.entityTotal).toBe(1 + 10 + 1 + summary.animals.total);
    expect(summary.entitiesByKind.resident).toBe(10);
    expect(summary.entitiesByKind.world).toBe(1);
    expect(summary.entitiesByKind.visitor).toBe(1);
    for (const species of ["deer", "rabbit", "fox", "wolf", "bird"]) {
      expect(summary.animals.wildBySpecies[species]).toBeGreaterThanOrEqual(0);
      expect(summary.animals.wildBySpecies).toHaveProperty(species);
    }
    for (const species of ["dog", "cat", "cow", "sheep", "chicken", "horse"]) {
      expect(summary.animals.domesticBySpecies[species]).toBeGreaterThanOrEqual(0);
      expect(summary.animals.domesticBySpecies).toHaveProperty(species);
    }
    expect(summary.animalsMinMax.minTotal).toBeLessThanOrEqual(summary.animalsMinMax.maxTotal);
    expect(summary.animalsMinMax.maxTotal).toBeLessThanOrEqual(animalCap);

    // Observer join was verified and map/content events were captured.
    expect(summary.observer.participantKey).toBe("town-sim-observer");
    expect(typeof summary.observer.visitorEntityId).toBe("number");
    expect(summary.observer.mapSeen).toBe(true);
    expect(summary.observer.contentSeen).toBe(true);
    expect(summary.observer.mapBytes).toBeGreaterThan(20_000);
    expect(summary.observer.contentBytes).toBeGreaterThan(5_000);

    // Day metrics.
    expect(resultA.dayMetrics).toHaveLength(1);
    const day = resultA.dayMetrics[0]!;
    expect(day.day).toBe(1);
    expect(day.weekday).toBe(0);
    expect(day.weekend).toBe(false);
    expect(day.startTick).toBe(0);
    expect(day.endTick).toBe(TOWN_TICKS_PER_DAY);
    expect(day.residents).toBe(10);
    expect(day.weather).toBe(weatherForTick(TOWN_TICKS_PER_DAY - 1, DEFAULT_TOWN_SEED));
    expect(day.weatherSequence[0]).toBe("clear");
    expect(day.weatherSequence).toContain("rain");
    expect(day.weatherSequence).toContain("overcast");
    expect(day.weatherSequence[day.weatherSequence.length - 1]).toBe(day.weather);
    expect(day.observations).toBe(21); // tick 0 + 20 samples (every 120 ticks).
    for (const code of ACTIVITY_CODES) {
      expect(day.activityCounts).toHaveProperty(code);
      expect(day.endActivities).toHaveProperty(code);
    }
    expect(day.activityCounts.sleeping).toBeGreaterThan(0);
    expect(day.activityCounts.working).toBeGreaterThan(0);
    expect(day.activityCounts.commuting).toBeGreaterThan(0);
    expect(day.activityCounts.eating).toBeGreaterThan(0);
    expect(day.activityCounts.socializing).toBeGreaterThan(0);
    expect(day.endActivities.sleeping).toBeGreaterThanOrEqual(5);
    const sumActivities = Object.values(day.activityCounts).reduce((a, b) => a + b, 0);
    expect(sumActivities).toBe(day.observations * 10);

    // Needs evolve within bounds across the day; end-of-day differs from initial.
    expect(day.observedNeeds.avg.hunger).toBeGreaterThan(0);
    expect(day.observedNeeds.min.energy).toBeLessThan(92);
    expect(day.observedNeeds.min.hunger).toBeLessThan(82);
    expect(day.observedNeeds.max.hunger).toBeGreaterThan(82);
    expect(day.observedNeeds.max.energy).toBeGreaterThan(day.observedNeeds.min.energy);
    expect(day.observedNeeds.min.hygiene).toBeLessThan(88);
    for (const key of ["hunger", "thirst", "energy", "social", "hygiene"] as const) {
      expect(day.needs.min[key]).toBeGreaterThanOrEqual(0);
      expect(day.needs.max[key]).toBeLessThanOrEqual(100);
      expect(day.needs.avg[key]).toBeGreaterThanOrEqual(day.needs.min[key]);
      expect(day.needs.avg[key]).toBeLessThanOrEqual(day.needs.max[key]);
      expect(day.needs.min[key]).toBeLessThanOrEqual(day.needs.max[key]);
    }
    expect(day.needs.avg).not.toEqual({
      hunger: 82,
      thirst: 80,
      energy: 92,
      social: 70,
      hygiene: 88,
    });
    expect(day.brainCounts).toEqual({ bt: 10, ai: 0 });
    expect(day.aiDirectives).toBe(0);
    expect(day.aiStats.enabled).toBe(false);
    expect(day.stats.residents).toBe(10);
    expect(day.stats.meals).toBeGreaterThan(0);
    expect(day.stats.socialEncounters).toBeGreaterThan(0);
    expect(day.stats.births).toBeGreaterThanOrEqual(0);
    expect(day.stats.naturalDeaths).toBeGreaterThanOrEqual(0);
    expect(day.stats.starvationDeaths + day.stats.oldAgeDeaths).toBeLessThanOrEqual(day.stats.naturalDeaths);
    expect(day.stats.residentBirths).toBe(0);
    expect(day.stats.residentDeaths).toBe(0);
    expect(day.stats.marriages).toBe(0);
    expect(day.stats.residentMaxGeneration).toBe(0);
    expect(day.residentLifecycle.population).toBe(10);
    expect(day.residentLifecycle.households).toBeGreaterThan(0);
    expect(day.residentLifecycle.occupations.farmer).toBeGreaterThan(0);
    expect(day.forage.totalCapacity).toBeGreaterThan(0);
    expect(day.residentTemperament.avg.fearfulness).toBeGreaterThanOrEqual(0);
    expect(day.society.memories.capacity).toBe(MEMORY_MAX_ENTRIES);
    expect(day.society.memories.total).toBeGreaterThan(0);
    expect(day.society.memories.maxPerResident).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
    expect(day.society.relationships.maxEdges).toBe(RELATIONSHIP_MAX_EDGES);
    expect(day.society.relationships.maxPerResident).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
    expect(day.society.relationships.edges).toBeGreaterThan(0);
    expect(day.society.skills.avgRoleSkill).toBeGreaterThan(0);
    expect(day.society.stats.memoriesRecorded).toBeGreaterThan(0);
    expect(day.society.stats.skillLevelUps).toBeGreaterThan(0);
    expect(day.society.relationships.friends).toBeGreaterThan(0);
    expect(day.animals.generations.counts).toBeDefined();
    expect(day.animals.ageClasses.juvenile + day.animals.ageClasses.adult + day.animals.ageClasses.elder).toBe(
      day.animals.total,
    );
    expect(day.animals.total).toBe(summary.animals.total);
    expect(day.snapshotBytes).toBe(summary.snapshotBytes);
    expect(day.entityTotal).toBe(day.animals.total + 10 + 1 + 1);
    expect(Number.isFinite(day.msPerTick)).toBe(true);
    expect(day.elapsedMs).toBeGreaterThanOrEqual(0);

    // Events: weather/phase/day/meals/work/social captured via observer; join excluded.
    expect(day.events["town-day"]).toBeGreaterThanOrEqual(1);
    expect(day.events["town-phase"]).toBeGreaterThanOrEqual(4);
    expect(day.events["town-weather"]).toBeGreaterThanOrEqual(2);
    expect(day.events["town-event.meal"]).toBeGreaterThan(0);
    expect(day.events["town-event.work"]).toBeGreaterThan(0);
    expect(day.events["town-event.social"]).toBeGreaterThan(0);
    expect(day.events["town-event.shelter"]).toBeGreaterThan(0);
    expect(summary.events).toEqual(day.events);
    expect(summary.totalEvents).toBeGreaterThan(0);
    expect(summary.events).not.toHaveProperty("map");
    expect(summary.events).not.toHaveProperty("content");

    // Invariants and aggregated day metrics.
    expect(summary.invariants.ok).toBe(true);
    expect(summary.invariants.samples).toBe(21);
    expect(summary.invariants.missingTransforms).toBe(0);
    expect(summary.invariants.outOfBounds).toBe(0);
    expect(summary.invariants.unwalkableResidents).toBe(0);
    expect(summary.invariants.unwalkableAnimals).toBe(0);
    expect(summary.invariants.invalidNeeds).toBe(0);
    expect(summary.invariants.residentCountMismatch).toBe(0);
    expect(summary.invariants.speciesOverBase).toBe(0);
    expect(summary.invariants.animalCountOverBase).toBe(0);
    expect(summary.invariants.invalidGenomes).toBe(0);
    expect(summary.invariants.invalidLifecycles).toBe(0);
    expect(summary.invariants.invalidForage).toBe(0);
    expect(summary.invariants.residentCountMismatch).toBe(0);
    expect(summary.invariants.residentCountOverCap).toBe(0);
    expect(summary.invariants.invalidResidentLifecycles).toBe(0);
    expect(summary.invariants.invalidMemory).toBe(0);
    expect(summary.invariants.memoryOverCapacity).toBe(0);
    expect(summary.invariants.invalidRelationships).toBe(0);
    expect(summary.invariants.relationshipOverCapacity).toBe(0);
    expect(summary.invariants.relationshipsWithDeadEdges).toBe(0);
    expect(summary.invariants.invalidSkills).toBe(0);
    expect(summary.invariants.invalidEconomy).toBe(0);
    expect(summary.invariants.invalidCrops).toBe(0);
    expect(summary.invariants.invalidHazards).toBe(0);
    expect(summary.invariants.invalidHealth).toBe(0);
    expect(summary.invariants.invalidSecurity).toBe(0);
    expect(summary.environment.season).toBe("spring");
    expect(summary.environment.year).toBe(1);
    expect(typeof summary.environment.temperatureBand).toBe("string");
    expect(summary.health.avgHealth).toBeGreaterThan(0);
    expect(summary.health.incubating).toBeGreaterThanOrEqual(0);
    expect(summary.security.level).toBeGreaterThanOrEqual(0);
    expect(summary.security.incidents).toBeGreaterThanOrEqual(0);
    expect(day.environment.season).toBe("spring");
    expect(day.health.sick).toBeGreaterThanOrEqual(0);
    expect(day.security.activeIncident === null || typeof day.security.activeIncident === "object").toBe(true);
    expect(summary.economy.conserved).toBe(true);
    expect(summary.economy.moneySupply).toBeGreaterThan(0);
    expect(summary.economy.crops.plots).toBe(16);
    expect(day.economy.conserved).toBe(true);
    expect(summary.society).toEqual(day.society);
    expect(summary.activitiesSeen).toEqual(
      expect.arrayContaining(["sleeping", "eating", "working", "commuting", "socializing"]),
    );
    expect(summary.needs.avg).not.toEqual({ hunger: 0, thirst: 0, energy: 0, social: 0, hygiene: 0 });
    for (const key of EMOTION_KEYS) {
      expect(summary.emotions.avg[key]).toBeGreaterThanOrEqual(0);
      expect(summary.emotions.avg[key]).toBeLessThanOrEqual(100);
      expect(summary.emotions.min[key]).toBeLessThanOrEqual(summary.emotions.avg[key]);
      expect(summary.emotions.max[key]).toBeGreaterThanOrEqual(summary.emotions.avg[key]);
      expect(day.observedEmotions.avg[key]).toBeGreaterThanOrEqual(0);
      expect(day.observedEmotions.avg[key]).toBeLessThanOrEqual(100);
      expect(day.endEmotions[key]).toBeGreaterThanOrEqual(0);
      expect(day.endEmotions[key]).toBeLessThanOrEqual(100);
    }
    expect(summary.daysMetrics).toEqual(resultA.dayMetrics);
    expect(resultA.tracePath).toBe(traceA);
    expect(resultA.samples).toBe(21);
    expect(summary.tracePath).toBe(traceA);
    expect(summary.samples).toBe(21);

    // Trace file: meta + initial + every 120 ticks (final tick 2400 already included).
    const traceARead = readTrace(traceA);
    const meta = traceARead.meta;
    expect(meta.type).toBe("meta");
    expect(meta.version).toBe(TOWN_TRACE_VERSION);
    expect(TOWN_TRACE_VERSION).toBe(1);
    expect(meta.gameId).toBe("town");
    expect(meta.seed).toBe(DEFAULT_TOWN_SEED);
    expect(meta.config).toEqual({
      residentCount: 10,
      wildlifeCount: 10,
      domesticCount: 8,
    });
    expect(meta.tickRate).toBe(20);
    expect(meta.ticksPerDay).toBe(TOWN_TICKS_PER_DAY);
    expect(meta.sampleEveryTicks).toBe(120);
    expect(meta.days).toBe(1);
    expect(Number.isFinite(meta.recordedAt)).toBe(true);
    expect(meta.recordedAt).toBeGreaterThan(0);
    expect(meta.map.width).toBe(128);
    expect(meta.map.height).toBe(128);
    expect(meta.map.tiles).toHaveLength(16384);
    expect(meta.map.spawn).toEqual({ x: 64, y: 64 });

    const samples = traceARead.samples;
    expect(samples).toHaveLength(21);
    expect(samples[0]!.tick).toBe(0);
    expect(samples[0]!.sampleIndex).toBe(0);
    expect(samples[0]!.timeOfDay).toBe("00:00");
    expect(samples[0]!.activityCounts.sleeping).toBe(10);
    expect(samples[samples.length - 1]!.tick).toBe(TOWN_TICKS_PER_DAY);
    expect(samples[samples.length - 1]!.sampleIndex).toBe(20);
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index]!;
      expect(sample.type).toBe("sample");
      expect(sample.sampleIndex).toBe(index);
      expect(sample.tick).toBe(index * 120);
      expect(sample.residents).toHaveLength(10);
      expect(sample.counts.resident).toBe(10);
      expect(sample.counts.visitor).toBe(1);
      expect(sample.counts.world).toBe(1);
      expect(sample.economy.conserved).toBe(true);
      expect(sample.economy.crops.plots).toBe(16);
      expect(sample.economy.priceIndex).toBeGreaterThan(0);
      expect(sample.entityTotal).toBe(1 + 10 + 1 + sample.animalCounts.total);
      expect(sample.animalCounts.total).toBe(
        sample.animalCounts.wildlife + sample.animalCounts.domestic,
      );
      expect(Object.values(sample.activityCounts).reduce((a, b) => a + b, 0)).toBe(10);
      expect(sample.needsAvg.hunger).toBeGreaterThanOrEqual(0);
      expect(sample.needsAvg.hunger).toBeLessThanOrEqual(100);
      expect(sample.brainCounts.bt + sample.brainCounts.ai).toBe(10);
      expect(sample.msPerTick).toBeGreaterThanOrEqual(0);
      expect(sample.season).toBe(sample.environment.season);
      expect(sample.year).toBeGreaterThanOrEqual(1);
      expect(sample.dayOfSeason).toBeGreaterThanOrEqual(1);
      expect(sample.dayOfSeason).toBeLessThanOrEqual(8);
      expect(sample.temperature).toBeGreaterThanOrEqual(-20);
      expect(sample.temperature).toBeLessThanOrEqual(45);
      expect(typeof sample.temperatureBand).toBe("string");
      expect(sample.healthAvg).toBeGreaterThanOrEqual(1);
      expect(sample.healthAvg).toBeLessThanOrEqual(100);
      expect(sample.sickCount).toBeGreaterThanOrEqual(0);
      expect(sample.securityLevel).toBeGreaterThanOrEqual(0);
      expect(sample.health).toBeDefined();
      expect(sample.security).toBeDefined();
      expect(sample.forage.totalBiomass).toBeGreaterThanOrEqual(0);
      expect(sample.residentTemperamentAvg.fearfulness).toBeGreaterThanOrEqual(0);
      expect(sample.society.memories.capacity).toBe(MEMORY_MAX_ENTRIES);
      expect(sample.society.relationships.maxEdges).toBe(RELATIONSHIP_MAX_EDGES);
      expect(sample.residentLifecycle.population).toBe(10);
      expect(sample.residentLifecycle.ageGroups.child + sample.residentLifecycle.ageGroups.teen + sample.residentLifecycle.ageGroups.adult + sample.residentLifecycle.ageGroups.elder).toBe(10);
      expect(sample.animalCounts.ageClasses.juvenile + sample.animalCounts.ageClasses.adult + sample.animalCounts.ageClasses.elder).toBe(
        sample.animalCounts.total,
      );
      expect(sample.animalCounts.generations.max).toBeGreaterThanOrEqual(0);
      expect(sample.animalCounts.phenotypes.overall.foraging.avg).toBeGreaterThanOrEqual(0);
      for (const resident of sample.residents) {
        expect(typeof resident.id).toBe("string");
        expect(typeof resident.name).toBe("string");
        expect(typeof resident.role).toBe("string");
        expect(["child", "teen", "adult", "elder"]).toContain(resident.ageGroup);
        expect(["male", "female"]).toContain(resident.sex);
        expect(resident.ageDays).toBeGreaterThanOrEqual(0);
        expect(resident.generation).toBeGreaterThanOrEqual(0);
        expect(resident.spouseId === null || typeof resident.spouseId === "string").toBe(true);
        expect(resident.childrenCount).toBeGreaterThanOrEqual(0);
        expect(resident.memoryCount).toBeGreaterThanOrEqual(0);
        expect(resident.memoryCount).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
        expect(resident.relationshipCount).toBeGreaterThanOrEqual(0);
        expect(resident.relationshipCount).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
        expect(resident.friendCount).toBeGreaterThanOrEqual(0);
        expect(resident.rivalCount).toBeGreaterThanOrEqual(0);
        expect(resident.avgAffection).toBeGreaterThanOrEqual(0);
        expect(resident.avgTrust).toBeGreaterThanOrEqual(0);
        expect(resident.roleSkill).toBeGreaterThanOrEqual(0);
        expect(resident.socialSkill).toBeGreaterThanOrEqual(0);
        expect(resident.wallet).toBeGreaterThanOrEqual(0);
        expect(Number.isInteger(resident.wallet)).toBe(true);
        expect(resident.health).toBeGreaterThanOrEqual(1);
        expect(resident.health).toBeLessThanOrEqual(100);
        expect(resident.immunity).toBeGreaterThanOrEqual(0);
        expect(resident.immunity).toBeLessThanOrEqual(100);
        expect(typeof resident.symptomatic).toBe("boolean");
        expect(resident.illnessKind === null || typeof resident.illnessKind === "string").toBe(true);
        expect(["bt", "ai"]).toContain(resident.brain);
        expect(resident.needs.hunger).toBeGreaterThanOrEqual(0);
        expect(resident.needs.hunger).toBeLessThanOrEqual(100);
        for (const key of EMOTION_KEYS) {
          expect(resident.emotions[key]).toBeGreaterThanOrEqual(0);
          expect(resident.emotions[key]).toBeLessThanOrEqual(100);
          expect(sample.emotionsAvg[key]).toBeGreaterThanOrEqual(0);
          expect(sample.emotionsAvg[key]).toBeLessThanOrEqual(100);
        }
        expect(resident.x).toBeGreaterThanOrEqual(0);
        expect(resident.x).toBeLessThan(128);
        expect(resident.y).toBeGreaterThanOrEqual(0);
        expect(resident.y).toBeLessThan(128);
      }
    }
    const sampleActivities = new Set<string>();
    const sampleWeather = new Set<string>();
    for (const sample of samples) {
      for (const code of ACTIVITY_CODES) {
        if (sample.activityCounts[code] > 0) sampleActivities.add(code);
      }
      sampleWeather.add(sample.weather);
    }
    for (const code of ["sleeping", "eating", "working", "commuting", "socializing"]) {
      expect(sampleActivities.has(code), `sample activity ${code}`).toBe(true);
    }
    expect(sampleWeather.has("clear")).toBe(true);
    expect(sampleWeather.has("rain")).toBe(true);

    // Determinism: identical options/seed produce identical state ignoring timing/timestamps.
    expect(stripSummaryTiming(resultB.summary)).toEqual(stripSummaryTiming(resultA.summary));
    expect(resultB.dayMetrics.map(stripDayTiming)).toEqual(resultA.dayMetrics.map(stripDayTiming));
    const traceBRead = readTrace(traceB);
    const { recordedAt: _recordedAtA, ...metaRestA } = traceARead.meta;
    const { recordedAt: _recordedAtB, ...metaRestB } = traceBRead.meta;
    expect(metaRestB).toEqual(metaRestA);
    expect(traceBRead.samples.map(stripSampleTiming)).toEqual(
      traceARead.samples.map(stripSampleTiming),
    );

    // Human formatters are populated (used by the CLI).
    expect(formatDayLine(day)).toContain("Day  1 Mon");
    expect(formatDayLine(day)).toContain("weather=clear>rain");
    const summaryText = formatSummary(summary);
    expect(summaryText).toContain("--- summary ---");
    expect(summaryText).toContain(`trace: ${traceA} samples=21`);
    expect(summaryText).toContain("emotions (final avg/min/max):");
    expect(summaryText).toContain("forage: biomass=");
    expect(summaryText).toContain("animal generations:");
    expect(summaryText).toContain("animal ages:");
    expect(summaryText).toContain("phenotypes (avg):");
    expect(summaryText).toContain("temperament (avg):");
    expect(formatDayLine(day)).toContain("emotions(obs avg)");
    expect(formatDayLine(day)).toContain("ages[");
    expect(formatDayLine(day)).toContain("forage=");
    expect(formatDayLine(day)).toContain("life[child=");
    expect(formatDayLine(day)).toContain("hh=");
    expect(summaryText).toContain("residents lifecycle:");
    expect(summaryText).toContain("resident generations:");
    expect(summaryText).toContain("resident occupations:");
    expect(summaryText).toContain("resident stats:");
    expect(summaryText).toContain("society memories:");
    expect(summaryText).toContain("society relationships:");
    expect(summaryText).toContain("society skills:");
    expect(formatDayLine(day)).toContain("society[");
    expect(formatDayLine(day)).toContain("env[season=");
    expect(formatDayLine(day)).toContain("health[avg=");
    expect(formatDayLine(day)).toContain("security[level=");
    expect(summaryText).toContain("environment:");
    expect(summaryText).toContain("health:");
    expect(summaryText).toContain("security:");
  }, 20000);

  it("writes a final sample when sampleEvery does not divide the day and supports zero animals", () => {
    const dir = makeTempDir();
    const tracePath = join(dir, "edge.jsonl");
    const result = runTownSim({
      days: 1,
      residents: 4,
      wildlife: 0,
      domestic: 0,
      seed: 7,
      sampleEvery: 1000,
      recordPath: tracePath,
    });
    const summary = result.summary;
    expect(summary.residents).toBe(4);
    expect(summary.animals.total).toBe(0);
    expect(summary.animals.wildlife).toBe(0);
    expect(summary.animals.domestic).toBe(0);
    expect(summary.animals.ageClasses).toEqual({ juvenile: 0, adult: 0, elder: 0 });
    expect(summary.animals.generations.max).toBe(0);
    expect(summary.forage.totalBiomass).toBeGreaterThan(0);
    expect(summary.entityTotal).toBe(1 + 4 + 1);
    expect(summary.invariants.ok).toBe(true);
    expect(result.dayMetrics[0]!.observations).toBe(4); // tick 0, 1000, 2000, day-end 2400
    expect(result.samples).toBe(4);
    const { meta, samples } = readTrace(tracePath);
    expect(meta.config).toEqual({ residentCount: 4, wildlifeCount: 0, domesticCount: 0 });
    expect(samples.map((s) => s.tick)).toEqual([0, 1000, 2000, 2400]);
    expect(samples.map((s) => s.sampleIndex)).toEqual([0, 1, 2, 3]);
    expect(summary.tracePath).toBe(tracePath);
    expect(summary.samples).toBe(4);
    expect(samples.every((s) => s.animalCounts.total === 0)).toBe(true);
  }, 15000);
});
