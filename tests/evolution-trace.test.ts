import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_SAMPLE_EVERY_TICKS,
  TICKS_PER_DAY,
  TRACE_VERSION,
  parseArgs,
  runEvolutionSim,
  traceEcologyFromRaw,
  usage,
  type Options,
  type TraceEntity,
  type TraceMeta,
  type TraceSample,
} from "../scripts/world-evolution-sim.js";
import {
  SPACE_IDS,
  buildMapPayload,
  ecologyCapacity,
  ecologyInitialVegetation,
} from "../games/survival/index.js";

const RESOURCE_KINDS = [
  "tree",
  "stone",
  "driftwood",
  "berry_bush",
  "iron_rock",
  "herb",
] as const;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "evolution-trace-"));
  tempDirs.push(dir);
  return dir;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function requireParsed(value: string | Options): Options {
  if (typeof value === "string") throw new Error(`expected parsed options, got error: ${value}`);
  return value;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("evolution trace CLI arguments", () => {
  it("parses defaults and trace-related options", () => {
    const defaults = requireParsed(parseArgs([]));
    expect(defaults.days).toBe(10);
    expect(defaults.players).toBe(2);
    expect(defaults.quiet).toBe(false);
    expect(defaults.json).toBe(false);
    expect(defaults.help).toBe(false);
    expect(defaults.sampleEvery).toBe(DEFAULT_SAMPLE_EVERY_TICKS);
    expect(defaults.sampleEvery).toBe(120);
    expect(defaults.recordPath).toBeUndefined();

    const parsed = requireParsed(
      parseArgs([
        "--days",
        "3",
        "--players",
        "4",
        "--quiet",
        "--json",
        "--record",
        "traces/out.jsonl",
        "--sample-every",
        "60",
      ]),
    );
    expect(parsed).toEqual({
      days: 3,
      players: 4,
      quiet: true,
      json: true,
      help: false,
      recordPath: "traces/out.jsonl",
      sampleEvery: 60,
    });

    expect(requireParsed(parseArgs(["--help"])).help).toBe(true);
    expect(requireParsed(parseArgs(["-h"])).help).toBe(true);
    expect(requireParsed(parseArgs(["--sample-every", "1"])).sampleEvery).toBe(1);
  });

  it("rejects invalid --sample-every and missing --record values", () => {
    for (const bad of ["0", "-1", "1.5", "abc", "", "NaN", "Infinity"]) {
      const result = parseArgs(["--sample-every", bad]);
      expect(typeof result).toBe("string");
      expect(result).toContain("Invalid --sample-every");
    }
    const missingSample = parseArgs(["--sample-every"]);
    expect(typeof missingSample).toBe("string");
    expect(missingSample).toContain("Invalid --sample-every");

    for (const argv of [["--record"], ["--record", ""], ["--record", "--quiet"]]) {
      const result = parseArgs(argv);
      expect(typeof result).toBe("string");
      expect(result).toContain("Invalid --record");
    }
    expect(parseArgs(["--unknown"])).toContain("Unknown argument");
    expect(parseArgs(["--days", "0"])).toContain("Invalid --days");
    expect(parseArgs(["--players", "-1"])).toContain("Invalid --players");

    const helpText = usage();
    expect(helpText).toContain("--record <path>");
    expect(helpText).toContain("--sample-every <n>");
    expect(helpText).toContain("--days");
    expect(helpText).toContain("--json");
    expect(helpText).toContain("--quiet");
    expect(helpText).toContain("--help");
  });

  it("validates runEvolutionSim options before simulating", () => {
    expect(() => runEvolutionSim({ days: 0 })).toThrow(/days/);
    expect(() => runEvolutionSim({ players: -1 })).toThrow(/players/);
    expect(() => runEvolutionSim({ sampleEvery: 0 })).toThrow(/sampleEvery/);
    expect(() => runEvolutionSim({ sampleEvery: 1.5 })).toThrow(/sampleEvery/);
  });
});

describe("evolution trace recording", () => {
  it("writes a JSONL meta + sample trace with consistent spatial snapshots", () => {
    const dir = makeTempDir();
    const tracePath = join(dir, "nested", "trace.jsonl");
    const result = runEvolutionSim({
      days: 1,
      players: 2,
      recordPath: tracePath,
      sampleEvery: 120,
    });

    const raw = readFileSync(tracePath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const lines = raw.split("\n");
    expect(lines[lines.length - 1]).toBe("");
    const parsed = lines
      .slice(0, -1)
      .map((line) => JSON.parse(line) as TraceMeta | TraceSample);
    expect(parsed).toHaveLength(12);

    const meta = parsed[0] as TraceMeta;
    expect(meta.type).toBe("meta");
    expect(meta.version).toBe(TRACE_VERSION);
    expect(meta.version).toBe(1);
    expect(meta.gameId).toBe("survival-island");
    expect(meta.worldId).toBe("sim");
    expect(meta.tickRate).toBe(20);
    expect(meta.ticksPerDay).toBe(TICKS_PER_DAY);
    expect(meta.ticksPerDay).toBe(1200);
    expect(meta.sampleEveryTicks).toBe(120);
    expect(meta.days).toBe(1);
    expect(meta.players).toBe(2);
    expect(typeof meta.recordedAt).toBe("number");
    expect(Number.isFinite(meta.recordedAt)).toBe(true);
    expect(meta.recordedAt).toBeGreaterThan(0);
    expect(Object.keys(meta.spaces).sort()).toEqual([...SPACE_IDS].sort());
    for (const space of SPACE_IDS) {
      const payload = meta.spaces[space]!;
      expect(payload).toEqual(buildMapPayload(space));
      expect(payload.space).toBe(space);
      expect(payload.width).toBeGreaterThan(0);
      expect(payload.height).toBeGreaterThan(0);
      expect(payload.tiles).toHaveLength(payload.width * payload.height);
      expect(payload.biomes["0"]).toBe("water");
      expect(payload.floodable.length).toBeGreaterThan(0);
    }
    expect(meta.spaces.default!.name).toBe("主岛");
    expect(meta.spaces.default!.width).toBe(64);
    expect(meta.spaces.default!.height).toBe(64);
    expect(meta.spaces.islet!.name).toBe("副岛");
    expect(meta.spaces.islet!.width).toBe(32);
    expect(meta.spaces.islet!.height).toBe(32);

    const samples = parsed.slice(1) as TraceSample[];
    expect(samples).toHaveLength(11);
    expect(samples.map((sample) => sample.sampleIndex)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(samples.map((sample) => sample.tick)).toEqual(
      Array.from({ length: 11 }, (_, index) => index * 120),
    );
    expect(samples[0]!.tick).toBe(0);
    expect(samples[samples.length - 1]!.tick).toBe(TICKS_PER_DAY);
    expect(samples[0]!.day).toBe(1);
    expect(samples[0]!.timeOfDay).toBe(0);
    expect(samples[0]!.season).toBe("spring");
    expect(samples[0]!.weather).toBe("clear");
    expect(samples[0]!.tide).toBe("low");
    expect(samples[0]!.playersAlive).toBe(2);
    expect(samples[0]!.deaths).toBe(0);
    expect(samples[0]!.msPerTick).toBe(0);

    let previousDeaths = 0;
    for (const [index, sample] of samples.entries()) {
      expect(sample.type).toBe("sample");
      expect(sample.sampleIndex).toBe(index);
      expect(typeof sample.day).toBe("number");
      expect(sample.day).toBeGreaterThanOrEqual(1);
      expect(typeof sample.timeOfDay).toBe("number");
      expect(sample.timeOfDay).toBeGreaterThanOrEqual(0);
      expect(sample.timeOfDay).toBeLessThan(1);
      expect(["spring", "summer", "autumn", "winter"]).toContain(sample.season);
      expect(["clear", "overcast", "rain", "storm"]).toContain(sample.weather);
      expect(["low", "high"]).toContain(sample.tide);
      expect(Number.isInteger(sample.playersAlive)).toBe(true);
      expect(sample.playersAlive).toBeGreaterThanOrEqual(0);
      expect(sample.playersAlive).toBeLessThanOrEqual(2);
      expect(Number.isInteger(sample.deaths)).toBe(true);
      expect(sample.deaths).toBeGreaterThanOrEqual(previousDeaths);
      previousDeaths = sample.deaths;
      expect(typeof sample.msPerTick).toBe("number");
      expect(sample.msPerTick).toBeGreaterThanOrEqual(0);
      expect(sample.entityTotal).toBe(sample.entities.length);
      expect(sample.entities.length).toBeGreaterThan(100);

      expect(Object.keys(sample.resources).sort()).toEqual([
        "berry_bush",
        "driftwood",
        "herb",
        "iron_rock",
        "stone",
        "tree",
      ]);
      for (const kind of RESOURCE_KINDS) {
        const stats = sample.resources[kind];
        expect(stats).toBeDefined();
        expect(Number.isInteger(stats.total)).toBe(true);
        expect(stats.total).toBe(sample.counts[kind] ?? 0);
        expect(stats.remaining).toBeGreaterThanOrEqual(0);
        expect(stats.depleted).toBeGreaterThanOrEqual(0);
        expect(stats.depleted).toBeLessThanOrEqual(stats.total);
      }

      expect(Object.keys(sample.countsBySpace).sort()).toEqual([...SPACE_IDS].sort());
      expect(Object.keys(sample.ecology ?? {}).sort()).toEqual([...SPACE_IDS].sort());
      const summedCounts: Record<string, number> = {};
      let spaceEntityTotal = 0;
      for (const space of SPACE_IDS) {
        const spaceCounts = sample.countsBySpace[space]!;
        expect(spaceCounts).toBeDefined();
        for (const [kind, count] of Object.entries(spaceCounts)) {
          expect(count).toBeGreaterThan(0);
          summedCounts[kind] = (summedCounts[kind] ?? 0) + count;
          spaceEntityTotal += count;
        }
      }
      expect(summedCounts).toEqual(sample.counts);
      expect(spaceEntityTotal).toBe(sample.entityTotal);

      const entityKindCounts: Record<string, number> = {};
      for (const entity of sample.entities as TraceEntity[]) {
        expect(Number.isInteger(entity.id)).toBe(true);
        expect(entity.id).toBeGreaterThan(0);
        expect(typeof entity.kind).toBe("string");
        expect(entity.kind.length).toBeGreaterThan(0);
        expect(SPACE_IDS).toContain(entity.space);
        expect(Number.isFinite(entity.x)).toBe(true);
        expect(Number.isFinite(entity.y)).toBe(true);
        expect(entity.x).toBe(roundTo(entity.x, 2));
        expect(entity.y).toBe(roundTo(entity.y, 2));
        if (entity.hp !== undefined) {
          expect(typeof entity.hp).toBe("number");
          expect(entity.hp).toBe(roundTo(entity.hp, 1));
        }
        if (entity.remaining !== undefined) {
          expect(typeof entity.remaining).toBe("number");
        }
        if (entity.lit !== undefined) expect(typeof entity.lit).toBe("boolean");
        if (entity.ready !== undefined) expect(typeof entity.ready).toBe("boolean");
        entityKindCounts[entity.kind] = (entityKindCounts[entity.kind] ?? 0) + 1;
      }
      expect(entityKindCounts).toEqual(sample.counts);

      for (const kind of RESOURCE_KINDS) {
        const matching = sample.entities.filter((entity) => entity.kind === kind);
        const stats = sample.resources[kind];
        expect(stats.total).toBe(matching.length);
        expect(stats.remaining).toBe(
          matching.reduce((sum, entity) => sum + (entity.remaining ?? 0), 0),
        );
        expect(stats.depleted).toBe(
          matching.filter((entity) => (entity.remaining ?? 0) <= 0).length,
        );
      }
    }

    const first = samples[0]!;
    expect(first.counts.portal).toBe(2);
    expect(first.counts.player).toBe(2);
    expect(first.counts.tree).toBe(53);
    expect(first.resources.tree).toEqual({ total: 53, remaining: 159, depleted: 0 });
    expect(first.countsBySpace.default!.player).toBe(1);
    expect(first.countsBySpace.islet!.player).toBe(1);
    expect(first.countsBySpace.default!.tree).toBe(35);
    expect(first.countsBySpace.islet!.tree).toBe(18);
    // Globals (world entity) are skipped; spatial entities carry optional components.
    expect(first.entities.some((entity) => entity.kind === "world")).toBe(false);
    expect(
      first.entities.some((entity) => entity.kind === "tree" && entity.remaining === 3),
    ).toBe(true);
    expect(
      first.entities.filter((entity) => entity.kind === "player").every((entity) => entity.hp === 100),
    ).toBe(true);

    expect(result.tracePath).toBe(tracePath);
    expect(result.samples).toBe(11);
    expect(result.summary.tracePath).toBe(tracePath);
    expect(result.summary.samples).toBe(11);
    expect(result.summary.daysMetrics).toHaveLength(1);
    expect(result.summary.totalEntities).toBeGreaterThan(0);
  });

  it("records ecology for every sample and space across a short multi-day run", () => {
    const dir = makeTempDir();
    const tracePath = join(dir, "ecology.jsonl");
    const result = runEvolutionSim({
      days: 2,
      players: 2,
      recordPath: tracePath,
      sampleEvery: 600,
    });
    const raw = readFileSync(tracePath, "utf8");
    const parsed = raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceMeta | TraceSample);
    const samples = parsed.slice(1) as TraceSample[];
    expect(samples).toHaveLength(5);
    expect(result.samples).toBe(5);

    const previousStarvation: Record<string, number> = {};
    const previousSuppressed: Record<string, number> = {};
    for (const space of SPACE_IDS) {
      previousStarvation[space] = 0;
      previousSuppressed[space] = 0;
    }

    for (const sample of samples) {
      expect(sample.ecology).toBeDefined();
      const ecology = sample.ecology!;
      expect(Object.keys(ecology).sort()).toEqual([...SPACE_IDS].sort());
      for (const space of SPACE_IDS) {
        const state = ecology[space]!;
        expect(state.capacity).toBe(ecologyCapacity(space));
        expect(state.capacity).toBeGreaterThan(0);
        expect(typeof state.vegetation).toBe("number");
        expect(Number.isFinite(state.vegetation)).toBe(true);
        expect(state.vegetation).toBeGreaterThanOrEqual(0);
        expect(state.vegetation).toBeLessThanOrEqual(state.capacity);
        expect(state.vegetation).toBe(roundTo(state.vegetation, 3));
        expect(Number.isInteger(state.starvationDeaths)).toBe(true);
        expect(state.starvationDeaths).toBeGreaterThanOrEqual(0);
        expect(state.starvationDeaths).toBeGreaterThanOrEqual(previousStarvation[space]!);
        expect(Number.isInteger(state.birthsSuppressed)).toBe(true);
        expect(state.birthsSuppressed).toBeGreaterThanOrEqual(0);
        expect(state.birthsSuppressed).toBeGreaterThanOrEqual(previousSuppressed[space]!);
        previousStarvation[space] = state.starvationDeaths;
        previousSuppressed[space] = state.birthsSuppressed;
      }
    }

    const first = samples[0]!;
    for (const space of SPACE_IDS) {
      expect(first.ecology![space]).toEqual({
        vegetation: ecologyInitialVegetation(space),
        capacity: ecologyCapacity(space),
        starvationDeaths: 0,
        birthsSuppressed: 0,
      });
    }
  });

  it("normalizes malformed or missing Ecology component data deterministically", () => {
    const fromMissing = traceEcologyFromRaw(undefined);
    expect(Object.keys(fromMissing).sort()).toEqual([...SPACE_IDS].sort());
    for (const space of SPACE_IDS) {
      expect(fromMissing[space]).toEqual({
        vegetation: ecologyInitialVegetation(space),
        capacity: ecologyCapacity(space),
        starvationDeaths: 0,
        birthsSuppressed: 0,
      });
    }

    const malformed = traceEcologyFromRaw({
      spaces: {
        default: { vegetation: 9999, starvationDeaths: -4, birthsSuppressed: 2.9 },
        islet: { vegetation: -5, starvationDeaths: 3, birthsSuppressed: "bad" },
      },
    });
    expect(malformed.default).toEqual({
      vegetation: ecologyCapacity("default"),
      capacity: ecologyCapacity("default"),
      starvationDeaths: 0,
      birthsSuppressed: 2,
    });
    expect(malformed.islet).toEqual({
      vegetation: 0,
      capacity: ecologyCapacity("islet"),
      starvationDeaths: 3,
      birthsSuppressed: 0,
    });
    expect(traceEcologyFromRaw("not-an-object")).toEqual(fromMissing);
    expect(traceEcologyFromRaw(null)).toEqual(fromMissing);
  });

  it("omits trace fields and writes no trace when --record is absent", () => {
    const result = runEvolutionSim({ days: 1, players: 0, sampleEvery: 1200 });
    const summary = result.summary;
    expect("tracePath" in summary).toBe(false);
    expect("samples" in summary).toBe(false);
    expect(summary.tracePath).toBeUndefined();
    expect(summary.samples).toBeUndefined();
    expect(result.tracePath).toBeUndefined();
    expect(result.samples).toBe(0);
    expect(summary.days).toBe(1);
    expect(summary.players).toBe(0);
    expect(summary.ticks).toBe(TICKS_PER_DAY);
    expect(summary.totalEntities).toBeGreaterThan(0);
    expect(summary.final?.day).toBe(1);
    expect(summary.daysMetrics).toHaveLength(1);
    expect(summary.seasonSequence).toEqual(["spring"]);
    expect(summary.maxRabbits).toBeGreaterThan(0);
    expect(summary.maxBoars).toBeGreaterThan(0);
    expect(summary.mapBytes.default).toBeGreaterThan(0);
    expect(summary.mapBytes.islet).toBeGreaterThan(0);
    expect(summary.world).toEqual({
      default: { width: 64, height: 64 },
      islet: { width: 32, height: 32 },
    });
    expect(summary.healthSample).toEqual([]);
    expect(summary.snapshotBytes).toBeGreaterThan(0);
  });
});
