import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { silentLogger } from "../src/core/logger.js";
import { WorldServer } from "../src/server/world-server.js";
import { DailyHistoryArchive } from "../src/server/daily-history.js";
import {
  ResidentFamily,
  ResidentInfo,
  ResidentState,
  TILE_DOOR,
  TOWN_SPACE,
  TOWN_TICKS_PER_DAY,
  TownClock,
  TownConstruction,
  TownEconomy,
  TownHistoryRecorder,
  advanceConstruction,
  buildTownHistoryEvent,
  captureTownHistorySample,
  clockForTick,
  createTownGame,
  defaultTownHistorySampleEvery,
  generateTownMap,
  getTownSim,
  homeHouseholdNumber,
  resolveTownGameOptions,
  tickForMinute,
  type TownHistorySample,
} from "../games/town/index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "town-history-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPTS = { seed: 4242, residentCount: 6, wildlifeCount: 6, domesticCount: 3 };

function readJsonl(path: string): Array<Record<string, any>> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function createHarness(root: string, options: { sampleEveryTicks?: number; retentionDays?: number } = {}) {
  const resolved = resolveTownGameOptions(OPTS);
  const map = generateTownMap(resolved.seed);
  const game = createTownGame(OPTS);
  const holder: { recorder: TownHistoryRecorder } = {
    recorder: new TownHistoryRecorder({
      root,
      worldId: "history-test",
      tickRate: 20,
      ticksPerDay: TOWN_TICKS_PER_DAY,
      sampleEveryTicks: options.sampleEveryTicks ?? 120,
      map,
      seed: resolved.seed,
      config: {
        residentCount: resolved.residentCount,
        wildlifeCount: resolved.wildlifeCount,
        domesticCount: resolved.domesticCount,
      },
      retentionDays: options.retentionDays ?? 0,
      now: () => 1_700_000_000_000,
      onError: (context, error) => {
        throw new Error(`history error ${context}: ${String(error)}`);
      },
    }),
  };
  const server = new WorldServer({
    game,
    worldId: "history-test",
    tickRate: 20,
    viewRadius: 192,
    logger: silentLogger(),
    onGameEvent: (event) => holder.recorder.onGameEvent(event),
  });
  return { server, holder, map, game, sim: getTownSim(game)! };
}

describe("town daily history recorder", () => {
  it("writes per-day directories with meta, samples and replayable events across rollover and resume", () => {
    const root = join(makeTempDir(), "history-test");
    const { server, holder } = createHarness(root, { sampleEveryTicks: 120 });
    const world = server.world;

    // Step through day 1 and 200 ticks into day 2.
    const firstRunTicks = TOWN_TICKS_PER_DAY + 200;
    for (let i = 0; i < firstRunTicks; i += 1) {
      server.step();
      holder.recorder.afterStep(world, world.tick);
    }
    holder.recorder.finish(world, world.tick);

    expect(readdirSync(root).sort()).toEqual(["day-0001", "day-0002", "index.json"]);
    const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8")) as {
      type: string;
      worldId: string;
      gameId: string;
      days: Array<Record<string, any>>;
    };
    expect(index.type).toBe("history-index");
    expect(index.worldId).toBe("history-test");
    expect(index.gameId).toBe("town");
    expect(index.days.map((d) => d.day)).toEqual([1, 2]);

    const day1Entry = index.days[0]!;
    expect(day1Entry.dir).toBe("day-0001");
    expect(day1Entry.closed).toBe(true);
    expect(day1Entry.startTick).toBe(1);
    expect(day1Entry.endTick).toBe(TOWN_TICKS_PER_DAY - 1);
    expect(day1Entry.samples).toBe(20);
    expect(day1Entry.events).toBeGreaterThan(0);
    expect(day1Entry.summary).toMatchObject({ residents: 6, wildlife: 6, domestic: 3 });

    const day1Json = JSON.parse(readFileSync(join(root, "day-0001", "day.json"), "utf8")) as Record<string, any>;
    expect(day1Json).toEqual(day1Entry);

    const day1Lines = readJsonl(join(root, "day-0001", "trace.jsonl"));
    expect(day1Lines[0]!.type).toBe("meta");
    expect(day1Lines[0]!.gameId).toBe("town");
    expect(day1Lines[0]!.worldId).toBe("history-test");
    expect(day1Lines[0]!.ticksPerDay).toBe(TOWN_TICKS_PER_DAY);
    expect(day1Lines[0]!.sampleEveryTicks).toBe(120);
    expect(day1Lines[0]!.history).toMatchObject({ daily: true, day: 1 });
    expect(day1Lines[0]!.map).toMatchObject({ game: "town", width: 128, height: 128, space: "default" });
    expect(Array.isArray(day1Lines[0]!.map.tiles)).toBe(true);
    expect(day1Lines[0]!.map.tiles).toHaveLength(128 * 128);
    expect(Array.isArray(day1Lines[0]!.map.buildings)).toBe(true);
    expect(day1Lines[0]!.map.buildings.length).toBeGreaterThan(20);

    const samples1 = day1Lines.filter((l) => l.type === "sample") as unknown as TownHistorySample[];
    const events1 = day1Lines.filter((l) => l.type === "event");
    expect(samples1).toHaveLength(day1Entry.samples);
    expect(events1).toHaveLength(day1Entry.events);
    expect(day1Lines.filter((l) => l.type === "meta")).toHaveLength(1);
    expect(samples1.map((s) => s.sampleIndex)).toEqual(samples1.map((_, i) => i));
    for (let i = 1; i < samples1.length; i += 1) {
      expect(samples1[i]!.tick).toBeGreaterThan(samples1[i - 1]!.tick);
      expect(samples1[i]!.day).toBe(1);
    }
    const first = samples1[0]!;
    expect(first.residents).toHaveLength(6);
    expect(first.animals).toHaveLength(9);
    expect(first.visitors).toEqual([]);
    expect(first.counts.resident).toBe(6);
    expect(first.counts.world).toBe(1);
    expect(first.activityCounts.sleeping).toBe(6);
    expect(first.economy.conserved).toBe(true);
    expect(first.environment.season).toBe("spring");
    for (const resident of first.residents) {
      expect(resident.x).toBeGreaterThanOrEqual(0);
      expect(resident.x).toBeLessThan(128);
      expect(resident.y).toBeGreaterThanOrEqual(0);
      expect(resident.y).toBeLessThan(128);
      expect(resident.name.length).toBeGreaterThan(0);
    }
    for (const animal of first.animals) {
      expect(animal.x).toBeGreaterThanOrEqual(0);
      expect(animal.x).toBeLessThan(128);
      expect(animal.wild).toBeTypeOf("boolean");
      expect(animal.species.length).toBeGreaterThan(0);
    }
    expect(first.interiors).not.toBeNull();
    expect(first.society.memories).toBeDefined();

    // Every event record is replayable: tick/day/time/category/text/data.
    for (const event of events1) {
      expect(event.day).toBe(1);
      expect(typeof event.tick).toBe("number");
      expect(event.minuteOfDay).toBeGreaterThanOrEqual(0);
      expect(event.minuteOfDay).toBeLessThan(1440);
      expect(typeof event.timeOfDay).toBe("string");
      expect(typeof event.kind).toBe("string");
      expect(typeof event.category).toBe("string");
      expect(typeof event.text).toBe("string");
      expect(event.data).toBeTypeOf("object");
    }
    expect(new Set(events1.map((e) => e.name))).toContain("town-event");
    expect(events1.every((e) => e.name !== "town-day" && e.name !== "town-phase")).toBe(true);

    const day2Entry = index.days[1]!;
    expect(day2Entry.closed).toBe(false);
    expect(day2Entry.startTick).toBe(TOWN_TICKS_PER_DAY);
    expect(day2Entry.samples).toBe(2); // initial day-2 sample at 2400 + one at 2520
    const day2Lines = readJsonl(join(root, "day-0002", "trace.jsonl"));
    expect(day2Lines[0]!.type).toBe("meta");
    expect(day2Lines[0]!.history).toMatchObject({ daily: true, day: 2 });
    expect(new Set(day2Lines.slice(1).map((l) => l.type))).toContain("event");
    expect(day2Lines.filter((l) => l.type === "sample").every((s) => s.day === 2)).toBe(true);

    // Resume mid-day with a fresh recorder: day 2 appends without duplicating
    // meta or sample indexes.
    const resumed = new TownHistoryRecorder({
      root,
      worldId: "history-test",
      tickRate: 20,
      ticksPerDay: TOWN_TICKS_PER_DAY,
      sampleEveryTicks: 120,
      map: generateTownMap(4242),
      seed: 4242,
      config: { residentCount: 6, wildlifeCount: 6, domesticCount: 3 },
    });
    holder.recorder = resumed;
    for (let i = 0; i < 130; i += 1) {
      server.step();
      resumed.afterStep(world, world.tick);
    }
    resumed.finish(world, world.tick);

    const day2After = readJsonl(join(root, "day-0002", "trace.jsonl"));
    expect(day2After.filter((l) => l.type === "meta")).toHaveLength(1);
    const samples2 = day2After.filter((l) => l.type === "sample") as unknown as TownHistorySample[];
    expect(samples2.length).toBeGreaterThanOrEqual(4);
    expect(samples2.map((s) => s.sampleIndex)).toEqual(samples2.map((_, i) => i));
    expect(samples2.every((s) => s.day === 2)).toBe(true);
    const day2Index = JSON.parse(readFileSync(join(root, "index.json"), "utf8")) as {
      days: Array<Record<string, any>>;
    };
    expect(day2Index.days.find((d) => d.day === 2)!.samples).toBe(samples2.length);
    expect(day2Index.days.find((d) => d.day === 2)!.closed).toBe(false);
  });

  it("prunes oldest closed day directories when retentionDays is set", () => {
    const root = join(makeTempDir(), "retained");
    const { server, holder } = createHarness(root, { sampleEveryTicks: 1200, retentionDays: 1 });
    const world = server.world;
    // Day 3 begins at tick 2 * TOWN_TICKS_PER_DAY + 1 after stepping.
    for (let i = 0; i < TOWN_TICKS_PER_DAY * 2 + 10; i += 1) {
      server.step();
      holder.recorder.afterStep(world, world.tick);
    }
    holder.recorder.finish(world, world.tick);
    const dirs = readdirSync(root).filter((n) => n.startsWith("day-")).sort();
    expect(dirs).toEqual(["day-0003"]);
    const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8")) as {
      days: Array<{ day: number; closed: boolean }>;
    };
    expect(index.days.map((d) => d.day)).toEqual([3]);
    expect(index.days[0]!.closed).toBe(false);
  });

  it("rebuilds a missing or corrupt index from day directories", () => {
    const root = join(makeTempDir(), "rebuild");
    const dir = join(root, "day-0007");
    // Create a valid day directory via the archive first.
    const archive = new DailyHistoryArchive({
      root,
      worldId: "w",
      gameId: "town",
      now: () => 1000,
    });
    archive.beginDay({
      day: 7,
      startTick: 100,
      startMinuteOfDay: 60,
      weekday: 2,
      meta: { type: "meta", version: 1, gameId: "town" },
    });
    archive.append({ type: "sample", sampleIndex: 0, tick: 100, minuteOfDay: 60, day: 7 });
    archive.append({ type: "event", tick: 101, minuteOfDay: 60, day: 7, name: "town-event", kind: "meal", text: "x" });
    archive.close();

    // Corrupt the index; a new archive instance must rebuild from day-0007.
    writeFileSync(join(root, "index.json"), "{not json", "utf8");
    const rebuilt = new DailyHistoryArchive({ root, worldId: "w", gameId: "town" });
    const days = rebuilt.listDays();
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({
      day: 7,
      dir: "day-0007",
      startTick: 100,
      closed: false,
      samples: 1,
      events: 1,
    });
    expect(existsSync(join(dir, "day.json"))).toBe(true);
    const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8")) as { days: unknown[] };
    expect(index.days).toHaveLength(1);

    // Missing index also rebuilds.
    rmSync(join(root, "index.json"));
    const rebuiltAgain = new DailyHistoryArchive({ root, worldId: "w", gameId: "town" });
    expect(rebuiltAgain.listDays().map((d) => d.day)).toEqual([7]);
  });

  it("maps broadcast game events into categorized replay events and ignores noise", () => {
    const meal = buildTownHistoryEvent(
      {
        name: "town-event",
        scope: "broadcast",
        tick: 360,
        payload: { kind: "meal", text: "r1 is having lunch", tick: 360, residentId: "r1" },
      },
      TOWN_TICKS_PER_DAY,
    );
    expect(meal).toMatchObject({
      type: "event",
      tick: 360,
      day: 1,
      name: "town-event",
      kind: "meal",
      category: "daily",
      text: "r1 is having lunch",
    });
    expect(meal!.data).toEqual({ residentId: "r1" });

    const chat = buildTownHistoryEvent(
      { name: "chat", scope: "broadcast", tick: TOWN_TICKS_PER_DAY + 5, payload: { from: "alice", text: "hi", entityId: 9 } },
      TOWN_TICKS_PER_DAY,
    );
    expect(chat).toMatchObject({ day: 2, name: "chat", kind: "chat", category: "chat", text: "alice：hi" });

    const work = buildTownHistoryEvent(
      {
        name: "work",
        scope: "broadcast",
        tick: 10,
        payload: { phase: "completed", action: "forage", actorName: "alice", code: "ok" },
      },
      TOWN_TICKS_PER_DAY,
    );
    expect(work).toMatchObject({ name: "work", kind: "work", category: "work" });
    expect(work!.text).toContain("alice");
    expect(work!.text).toContain("采集");

    const hazard = buildTownHistoryEvent(
      {
        name: "town-hazard",
        scope: "broadcast",
        tick: 20,
        payload: { action: "start", kind: "flood", label: "洪涝", severity: 2, startDay: 1, endDay: 3 },
      },
      TOWN_TICKS_PER_DAY,
    );
    expect(hazard).toMatchObject({ name: "town-hazard", kind: "flood", category: "environment" });
    expect(hazard!.text).toContain("洪涝");

    // Pure clock noise and session-scoped events are not recorded.
    expect(
      buildTownHistoryEvent({ name: "town-day", scope: "broadcast", tick: 1, payload: { day: 1 } }, TOWN_TICKS_PER_DAY),
    ).toBeNull();
    expect(
      buildTownHistoryEvent({ name: "town-phase", scope: "broadcast", tick: 1, payload: {} }, TOWN_TICKS_PER_DAY),
    ).toBeNull();
    expect(
      buildTownHistoryEvent(
        { name: "map", scope: "session", sessionId: "s1", tick: 1, payload: { width: 128 } },
        TOWN_TICKS_PER_DAY,
      ),
    ).toBeNull();
  });

  it("records mapDelta history events and syncs recorder map meta from restored active-site and completed-house state", () => {
    const root = join(makeTempDir(), "history-construction");
    const { server, holder, sim } = createHarness(root, { sampleEveryTicks: 120 });
    const world = server.world;
    const worldEid = world.findByKind("world")[0]!;
    const rows: Array<{ eid: number; info: { id: string } }> = [];
    for (const eid of world.query(ResidentInfo) as number[]) {
      const info = world.getComponent(eid, ResidentInfo);
      if (info !== undefined) rows.push({ eid, info });
    }
    rows.sort((a, b) => (a.info.id < b.info.id ? -1 : 1));
    for (const row of rows.slice(0, 5)) {
      const info = world.getComponent(row.eid, ResidentInfo)!;
      world.setComponent(row.eid, ResidentInfo, {
        ...info,
        homeId: "home-01",
        household: homeHouseholdNumber("home-01"),
      });
      const family = world.getComponent(row.eid, ResidentFamily);
      if (family !== undefined) {
        world.setComponent(row.eid, ResidentFamily, { ...family, homeId: "home-01" });
      }
    }
    const economy = structuredClone(
      world.getComponent(worldEid, TownEconomy)!,
    );
    const added = Math.max(0, 200 - economy.treasury);
    economy.treasury += added;
    economy.externalBalance -= added;
    economy.market.stock.timber = Math.max(8, economy.market.stock.timber ?? 0);
    world.setComponent(worldEid, TownEconomy, economy);

    let started = false;
    for (let i = 0; i < 820 && !started; i += 1) {
      server.step();
      holder.recorder.afterStep(world, world.tick);
      started = world.getComponent(worldEid, TownConstruction)!.sites.length > 0;
    }
    expect(started).toBe(true);
    const site = world.getComponent(worldEid, TownConstruction)!.sites[0]!;
    expect(site.id).toBe("home-19");

    holder.recorder.finish(world, world.tick);
    const day1Lines = readJsonl(join(root, "day-0001", "trace.jsonl"));
    const day1Events = day1Lines.filter((line) => line.type === "event");
    const mapDeltaEvents = day1Events.filter((line) => line.name === "mapDelta");
    expect(mapDeltaEvents.length).toBeGreaterThanOrEqual(1);
    expect(mapDeltaEvents[0]).toMatchObject({
      type: "event",
      name: "mapDelta",
      kind: "construction",
      category: "construction",
      text: "地图更新",
      day: 1,
    });
    expect(typeof mapDeltaEvents[0]!.tick).toBe("number");
    expect(mapDeltaEvents[0]!.data.buildings[0]).toMatchObject({
      id: "home-19",
      type: "construction",
      name: "New Home 19",
    });
    expect(mapDeltaEvents[0]!.data.places[0]).toMatchObject({
      id: "home-19",
      tileX: site.door.x,
      tileY: site.door.y,
      door: site.door,
    });
    expect(day1Lines[0]!.map.buildings.some((b: any) => b.id === "home-19")).toBe(false);
    const indexAfterDay1 = JSON.parse(readFileSync(join(root, "index.json"), "utf8")) as {
      days: Array<Record<string, any>>;
    };
    expect(indexAfterDay1.days.find((d) => d.day === 1)!.events).toBe(day1Events.length);

    const makeRecorder = () =>
      new TownHistoryRecorder({
        root,
        worldId: "history-test",
        tickRate: 20,
        ticksPerDay: TOWN_TICKS_PER_DAY,
        sampleEveryTicks: 120,
        map: generateTownMap(4242),
        seed: 4242,
        config: { residentCount: 6, wildlifeCount: 6, domesticCount: 3 },
        retentionDays: 0,
        now: () => 1_700_000_000_000,
        onError: (context, error) => {
          throw new Error(`history error ${context}: ${String(error)}`);
        },
      });

    // Fresh recorder mid-restore with an active persisted site: day-2 meta has the site.
    const activeRecorder = makeRecorder();
    holder.recorder = activeRecorder;
    const day2Tick = TOWN_TICKS_PER_DAY + 10;
    world.setTick(day2Tick);
    world.setComponent(worldEid, TownClock, clockForTick(day2Tick));
    activeRecorder.afterStep(world, day2Tick);
    activeRecorder.finish(world, day2Tick);
    const day2Meta = readJsonl(join(root, "day-0002", "trace.jsonl"))[0]!;
    expect(day2Meta.map.buildings.find((b: any) => b.id === "home-19")).toMatchObject({
      id: "home-19",
      type: "construction",
      name: "New Home 19",
      x: site.x,
      y: site.y,
      w: site.w,
      h: site.h,
      door: site.door,
    });
    expect(day2Meta.map.places.find((p: any) => p.id === "home-19")).toMatchObject({
      id: "home-19",
      type: "construction",
    });
    expect(day2Meta.map.tiles[site.door.y * 128 + site.door.x]).toBe(TILE_DOOR);

    // Complete the house offline/no-delta, then a new recorder's next-day meta reflects it.
    const construction = world.getComponent(worldEid, TownConstruction)!;
    world.setComponent(worldEid, TownConstruction, {
      ...construction,
      sites: [
        {
          ...site,
          laborRequired: 1,
          laborDone: 0,
          builderIds: [site.builderIds[0]!],
        },
      ],
    });
    const builder = rows.find((row) => row.info.id === site.builderIds[0])!;
    world.setTransform(builder.eid, {
      x: site.door.x + 0.5,
      y: site.door.y + 0.5,
      space: TOWN_SPACE,
    });
    world.setComponent(builder.eid, ResidentState, {
      activity: "building",
      goal: "build",
      placeId: site.id,
      brain: "bt",
      indoor: false,
    });
    const completeTick = tickForMinute(2, 430);
    world.setTick(completeTick);
    world.setComponent(worldEid, TownClock, clockForTick(completeTick));
    advanceConstruction(world, sim);
    expect(world.getComponent(worldEid, TownConstruction)!.completed).toHaveLength(1);

    const completedRecorder = makeRecorder();
    holder.recorder = completedRecorder;
    const day3Tick = 2 * TOWN_TICKS_PER_DAY + 10;
    world.setTick(day3Tick);
    world.setComponent(worldEid, TownClock, clockForTick(day3Tick));
    completedRecorder.afterStep(world, day3Tick);
    completedRecorder.finish(world, day3Tick);
    const day3Meta = readJsonl(join(root, "day-0003", "trace.jsonl"))[0]!;
    expect(day3Meta.map.buildings.find((b: any) => b.id === "home-19")).toMatchObject({
      id: "home-19",
      type: "home",
      name: "New Home 19",
    });
    expect(day3Meta.map.places.find((p: any) => p.id === "home-19")).toMatchObject({
      id: "home-19",
      type: "home",
    });
    expect(day3Meta.map.tiles[site.door.y * 128 + site.door.x]).toBe(TILE_DOOR);
    for (let yy = site.y; yy < site.y + site.h; yy += 1) {
      for (let xx = site.x; xx < site.x + site.w; xx += 1) {
        const expected =
          xx === site.door.x && yy === site.door.y ? TILE_DOOR : 7;
        expect(day3Meta.map.tiles[yy * 128 + xx]).toBe(expected);
      }
    }
  });

  it("default sample cadence keeps roughly 240 samples/day and never exceeds 120-tick spacing", () => {
    expect(defaultTownHistorySampleEvery(2400)).toBe(120);
    expect(defaultTownHistorySampleEvery(1728000)).toBe(14400);
    expect(defaultTownHistorySampleEvery(7200)).toBe(120);
  });

  it("captures live samples directly from a fresh world", () => {
    const game = createTownGame(OPTS);
    const server = new WorldServer({
      game,
      worldId: "direct",
      tickRate: 20,
      viewRadius: 192,
      logger: silentLogger(),
    });
    const sample = captureTownHistorySample(server.world, 0, 0, TOWN_TICKS_PER_DAY);
    expect(sample.type).toBe("sample");
    expect(sample.tick).toBe(0);
    expect(sample.day).toBe(1);
    expect(sample.minuteOfDay).toBe(0);
    expect(sample.timeOfDay).toBe("00:00");
    expect(sample.phase).toBe("night");
    expect(sample.residents).toHaveLength(6);
    expect(sample.animals).toHaveLength(9);
    expect(sample.economy.crops).toMatchObject({ plots: 16 });
    expect(sample.stats.residents).toBe(6);
  });
});
