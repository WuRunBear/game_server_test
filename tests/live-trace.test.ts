import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_SAMPLE_EVERY_TICKS,
  LiveTraceRecorder,
  SPACE_IDS,
  TICKS_PER_DAY,
  TRACE_VERSION,
  buildMapPayload,
  buildTraceMeta,
  parseTraceRecordPath,
  parseTraceSampleEvery,
  survivalGame,
  type TraceMeta,
  type TraceSample,
} from "../games/survival/index.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { WorldHost } from "../src/server/host.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "live-trace-"));
  tempDirs.push(dir);
  return dir;
}

function parseTraceFile(path: string): { meta: TraceMeta; samples: TraceSample[]; lines: string[] } {
  const raw = readFileSync(path, "utf8");
  expect(raw.endsWith("\n")).toBe(true);
  const lines = raw.slice(0, -1).split("\n");
  const parsed = lines.map((line) => JSON.parse(line) as TraceMeta | TraceSample);
  expect(parsed[0]?.type).toBe("meta");
  return {
    meta: parsed[0] as TraceMeta,
    samples: parsed.slice(1) as TraceSample[],
    lines,
  };
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("live trace env parsing", () => {
  it("parses TRACE_SAMPLE_EVERY and validates positive integers", () => {
    expect(parseTraceSampleEvery(undefined)).toBe(DEFAULT_SAMPLE_EVERY_TICKS);
    expect(parseTraceSampleEvery(undefined)).toBe(120);
    expect(parseTraceSampleEvery("")).toBe(120);
    expect(parseTraceSampleEvery("   ")).toBe(120);
    expect(parseTraceSampleEvery("1")).toBe(1);
    expect(parseTraceSampleEvery("240")).toBe(240);
    for (const bad of ["0", "-1", "1.5", "abc", "NaN", "Infinity", " 0 "]) {
      expect(() => parseTraceSampleEvery(bad)).toThrow(/TRACE_SAMPLE_EVERY/);
    }
  });

  it("parses TRACE_RECORD_PATH with empty values disabling recording", () => {
    expect(parseTraceRecordPath(undefined)).toBeUndefined();
    expect(parseTraceRecordPath("")).toBeUndefined();
    expect(parseTraceRecordPath("   ")).toBeUndefined();
    expect(parseTraceRecordPath("tmp/live.jsonl")).toBe("tmp/live.jsonl");
    expect(parseTraceRecordPath("traces/live world.jsonl")).toBe("traces/live world.jsonl");
    expect(() => parseTraceRecordPath("bad\0path.jsonl")).toThrow(/TRACE_RECORD_PATH/);
  });

  it("builds live-compatible meta with zero days/players defaults", () => {
    const meta = buildTraceMeta({
      worldId: "live",
      gameId: survivalGame.id,
      tickRate: 20,
      sampleEveryTicks: 120,
    });
    expect(meta.type).toBe("meta");
    expect(meta.version).toBe(TRACE_VERSION);
    expect(meta.worldId).toBe("live");
    expect(meta.gameId).toBe(survivalGame.id);
    expect(meta.ticksPerDay).toBe(TICKS_PER_DAY);
    expect(meta.days).toBe(0);
    expect(meta.players).toBe(0);
    expect(Object.keys(meta.spaces).sort()).toEqual([...SPACE_IDS].sort());
    for (const space of SPACE_IDS) {
      expect(meta.spaces[space]).toEqual(buildMapPayload(space));
    }
  });
});

describe("live world trace recording", () => {
  it("records meta + periodic/final samples for a running WorldHost", async () => {
    const dir = makeTempDir();
    const tracePath = join(dir, "nested", "live.jsonl");
    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: { game: survivalGame, worldId: "live-world", tickRate: 20 },
      store,
      saveOnStop: false,
      logger: silentLogger(),
    });

    const recorder = new LiveTraceRecorder({
      path: tracePath,
      worldId: host.worldId,
      gameId: host.gameId,
      tickRate: host.server.tickRate,
      sampleEveryTicks: 50,
    });
    expect(recorder.start(host.server.world)).toBe(true);
    expect(recorder.isActive).toBe(true);
    host.setAfterStepHook((server) => {
      recorder.afterStep(server.world);
    });

    for (let i = 0; i < 300; i += 1) host.step();
    expect(recorder.sampleCount).toBe(7);
    expect(recorder.finish(host.server.world)).toBe(true);
    expect(recorder.isActive).toBe(false);
    expect(recorder.hasFailed).toBe(false);
    await host.stop();

    const { meta, samples, lines } = parseTraceFile(tracePath);
    expect(lines).toHaveLength(8);
    expect(meta.type).toBe("meta");
    expect(meta.version).toBe(TRACE_VERSION);
    expect(meta.gameId).toBe("survival-island");
    expect(meta.worldId).toBe("live-world");
    expect(meta.tickRate).toBe(20);
    expect(meta.ticksPerDay).toBe(TICKS_PER_DAY);
    expect(meta.sampleEveryTicks).toBe(50);
    expect(meta.days).toBe(0);
    expect(meta.players).toBe(0);
    expect(typeof meta.recordedAt).toBe("number");
    expect(meta.recordedAt).toBeGreaterThan(0);
    expect(Object.keys(meta.spaces).sort()).toEqual([...SPACE_IDS].sort());
    for (const space of SPACE_IDS) {
      expect(meta.spaces[space]).toEqual(buildMapPayload(space));
      expect(meta.spaces[space]!.width).toBeGreaterThan(0);
      expect(meta.spaces[space]!.tiles).toHaveLength(
        meta.spaces[space]!.width * meta.spaces[space]!.height,
      );
    }

    expect(samples).toHaveLength(7);
    expect(samples.map((sample) => sample.tick)).toEqual([0, 50, 100, 150, 200, 250, 300]);
    expect(samples.map((sample) => sample.sampleIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    for (const sample of samples) {
      expect(sample.type).toBe("sample");
      expect(sample.playersAlive).toBe(0);
      expect(sample.deaths).toBe(0);
      expect(Number.isFinite(sample.msPerTick)).toBe(true);
      expect(sample.msPerTick).toBeGreaterThanOrEqual(0);
      expect(sample.entityTotal).toBe(sample.entities.length);
      expect(sample.entityTotal).toBeGreaterThan(100);
      expect(Object.keys(sample.countsBySpace).sort()).toEqual([...SPACE_IDS].sort());
      expect(Object.keys(sample.ecology ?? {}).sort()).toEqual([...SPACE_IDS].sort());
      expect(Object.keys(sample.resources).sort()).toEqual([
        "berry_bush",
        "driftwood",
        "herb",
        "iron_rock",
        "stone",
        "tree",
      ]);
      for (const entity of sample.entities) {
        expect(SPACE_IDS).toContain(entity.space);
        expect(Number.isFinite(entity.x)).toBe(true);
        expect(Number.isFinite(entity.y)).toBe(true);
      }
    }
    const first = samples[0]!;
    expect(first.day).toBe(1);
    expect(first.timeOfDay).toBe(0);
    expect(first.msPerTick).toBe(0);
    expect(first.season).toBe("spring");
    expect(first.weather).toBe("clear");
    expect(first.tide).toBe("low");
    expect(first.counts.portal).toBe(2);
    expect(samples[samples.length - 1]!.tick).toBe(300);
  });

  it("logs post-step hook errors without interrupting stepping or saving", async () => {
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push(message);
      },
    };
    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: { game: survivalGame, worldId: "hook-error", tickRate: 20 },
      store,
      saveIntervalTicks: 2,
      saveOnStop: false,
      logger,
      onAfterStep: () => {
        throw new Error("hook boom");
      },
    });
    expect(() => {
      host.step();
      host.step();
    }).not.toThrow();
    expect(host.tick).toBe(2);
    const deadline = Date.now() + 2000;
    while (host.saves < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(errors).toContain("step hook failed");
    expect(host.saves).toBe(1);
    expect((await store.load("hook-error"))!.tick).toBe(2);

    // Clearing the hook restores normal stepping; explicit saves still work.
    host.setAfterStepHook(undefined);
    expect(() => host.step()).not.toThrow();
    expect(host.tick).toBe(3);
    await expect(host.saveNow()).resolves.toBeUndefined();
    expect(host.saves).toBe(2);
    expect((await store.load("hook-error"))!.tick).toBe(3);

    expect(() =>
      host.setAfterStepHook("not-a-function" as unknown as (server: unknown) => void),
    ).toThrow(/hook/);
    await expect(
      WorldHost.create({
        server: { game: survivalGame, worldId: "bad-hook", tickRate: 20 },
        logger: silentLogger(),
        onAfterStep: "not-a-function" as unknown as () => void,
      }),
    ).rejects.toThrow(/onAfterStep/);
    await host.stop();
  });

  it("reports trace open failures non-fatally and keeps the host ticking", async () => {
    const dir = makeTempDir();
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "blocker");
    const badPath = join(blocker, "live.jsonl");
    const host = await WorldHost.create({
      server: { game: survivalGame, worldId: "trace-fail", tickRate: 20 },
      logger: silentLogger(),
    });
    const errors: string[] = [];
    const recorder = new LiveTraceRecorder({
      path: badPath,
      worldId: host.worldId,
      gameId: host.gameId,
      tickRate: host.server.tickRate,
      sampleEveryTicks: 1,
      onError: (context, error) => {
        errors.push(`${context}:${error instanceof Error ? error.message : String(error)}`);
      },
    });
    expect(recorder.start(host.server.world)).toBe(false);
    expect(recorder.hasFailed).toBe(true);
    expect(recorder.isActive).toBe(false);
    expect(errors.some((entry) => entry.startsWith("start:"))).toBe(true);
    expect(existsSync(badPath)).toBe(false);

    host.setAfterStepHook((server) => {
      recorder.afterStep(server.world);
    });
    expect(() => {
      host.step();
      host.step();
    }).not.toThrow();
    expect(host.tick).toBe(2);
    expect(recorder.finish(host.server.world)).toBe(false);
    expect(errors).toHaveLength(1);
    await host.stop();
  });

  it("starts after restore/offline catch-up, truncates stale files and writes a final sample", async () => {
    const dir = makeTempDir();
    const store = new MemoryWorldStore();
    const host1 = await WorldHost.create({
      server: { game: survivalGame, worldId: "restore-world", tickRate: 20 },
      store,
      logger: silentLogger(),
    });
    for (let i = 0; i < 25; i += 1) host1.step();
    await host1.saveNow();
    const saved = (await store.load("restore-world"))!;
    const now = 1_700_000_000_000;
    await store.save({ ...saved, savedAt: now - 3000 });

    const host2 = await WorldHost.create({
      server: { game: survivalGame, worldId: "restore-world", tickRate: 20 },
      store,
      offlineProgress: { maxOfflineMs: 60_000, now: () => now },
      saveOnStop: false,
      logger: silentLogger(),
    });
    // 3000ms offline at 20 Hz = 60 ticks applied on top of restored tick 25.
    expect(host2.tick).toBe(85);

    const tracePath = join(dir, "restored.jsonl");
    writeFileSync(tracePath, '{"type":"stale"}\n');
    const recorder = new LiveTraceRecorder({
      path: tracePath,
      worldId: host2.worldId,
      gameId: host2.gameId,
      tickRate: host2.server.tickRate,
      sampleEveryTicks: 20,
    });
    expect(recorder.start(host2.server.world)).toBe(true);
    expect(recorder.sampleCount).toBe(1);
    host2.setAfterStepHook((server) => {
      recorder.afterStep(server.world);
    });

    for (let i = 0; i < 20; i += 1) host2.step(); // tick 105 -> sampled
    for (let i = 0; i < 7; i += 1) host2.step(); // tick 112 -> final sample on finish
    expect(host2.tick).toBe(112);
    expect(recorder.sampleCount).toBe(2);
    expect(recorder.finish(host2.server.world)).toBe(true);
    expect(recorder.sampleCount).toBe(3);
    // Repeated finish is a no-op.
    expect(recorder.finish(host2.server.world)).toBe(true);
    expect(recorder.sampleCount).toBe(3);
    await host2.stop();

    const { meta, samples, lines } = parseTraceFile(tracePath);
    expect(lines).toHaveLength(4);
    expect(lines.some((line) => line.includes("stale"))).toBe(false);
    expect(meta.worldId).toBe("restore-world");
    expect(meta.sampleEveryTicks).toBe(20);
    expect(samples.map((sample) => sample.tick)).toEqual([85, 105, 112]);
    expect(samples.map((sample) => sample.sampleIndex)).toEqual([0, 1, 2]);
    expect(samples[0]!.msPerTick).toBe(0);
    expect(samples[0]!.playersAlive).toBe(0);
    expect(samples[2]!.entityTotal).toBeGreaterThan(100);
  });
});
