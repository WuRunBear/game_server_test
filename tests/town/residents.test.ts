import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldServer } from "../../src/server/world-server.js";
import type { World } from "../../src/core/world.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  DEFAULT_TOWN_SEED,
  MAX_TOWN_EVENTS_PER_TICK,
  ResidentInfo,
  ResidentMotion,
  ResidentNeeds,
  ResidentState,
  TOWN_TICKS_PER_DAY,
  TownClock,
  TownWeather,
  createTownGame,
  generateTownMap,
  isWalkableTile,
  weatherForTick,
  type ResidentInfoComponent,
  type ResidentNeedsComponent,
  type ResidentStateComponent,
  type TownGameOptions,
} from "../../games/town/index.js";

class CaptureConnection implements ClientConnection {
  readonly id = "capture";
  readonly batches: Array<{ tick: number; events: Array<{ name: string; payload?: any }> }> = [];
  send(raw: string): void {
    const msg = JSON.parse(raw) as {
      type: string;
      tick?: number;
      events?: Array<{ name: string; payload?: any }>;
    };
    if (msg.type === "state" && Array.isArray(msg.events) && msg.tick !== undefined) {
      this.batches.push({ tick: msg.tick, events: msg.events });
    }
  }
  close(): void {}
}

function makeServer(options: TownGameOptions, join = true) {
  const game = createTownGame({
    seed: options.seed ?? DEFAULT_TOWN_SEED,
    residentCount: options.residentCount ?? 50,
    wildlifeCount: options.wildlifeCount ?? 0,
    domesticCount: options.domesticCount ?? 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-residents-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  const conn = new CaptureConnection();
  if (join) {
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "observer" }),
    );
  }
  return { server, world, worldEid, conn };
}

function activityCounts(world: World): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const eid of world.query(ResidentInfo)) {
    const state = world.getComponent(eid, ResidentState)!;
    counts[state.activity] = (counts[state.activity] ?? 0) + 1;
  }
  return counts;
}

function setNeeds(
  world: World,
  eid: number,
  patch: Partial<ResidentNeedsComponent>,
): void {
  const current = world.getComponent(eid, ResidentNeeds)!;
  world.setComponent(eid, ResidentNeeds, { ...current, ...patch });
}

function stepUntil(
  server: WorldServer,
  predicate: () => boolean,
  maxTicks: number,
): boolean {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return true;
    server.step();
  }
  return predicate();
}

describe("town resident daily life (behavior tree)", () => {
  it("runs a human-like day with sleep, commute/work, meals, social/leisure, weather and restores needs", () => {
    const { server, world, worldEid, conn } = makeServer({ residentCount: 50 });
    const residents = world.query(ResidentInfo);
    expect(residents).toHaveLength(50);

    // Initial midnight state: everyone asleep at home.
    const initialActivities = activityCounts(world);
    expect(initialActivities.sleeping).toBe(50);

    const startPositions = new Map<number, { x: number; y: number }>();
    for (const eid of residents) {
      const t = world.getTransform(eid)!;
      startPositions.set(eid, { x: t.x, y: t.y });
    }
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const seenActivities = new Set<string>();
    const seenPerResident = new Map<number, Set<string>>();
    let unwalkableResidentTicks = 0;
    let maxTownEventsPerState = 0;
    let lunchEatingSeen = false;
    let socializingEveningSeen = false;
    let workAtMorning = 0;
    let studyingAtMorning = 0;
    let shelteringAtRain = 0;
    let rainTickSeen = 0;
    let movedResidents = 0;

    // Sample midnight sleep restoration at day 2 ~03:00 (tick 2700).
    let day2NightSleeping = 0;
    let day2NightAvgEnergy = 0;
    let day1EveningEnergyAvg = 0;

    const totalTicks = 2820;
    for (let t = 1; t <= totalTicks; t += 1) {
      server.step();
      const tick = world.tick;
      if (tick % 25 === 1) {
        for (const eid of residents) {
          const tr = world.getTransform(eid)!;
          if (!isWalkableTile(map, Math.floor(tr.x), Math.floor(tr.y))) {
            unwalkableResidentTicks += 1;
          }
        }
      }
      for (const eid of residents) {
        const state = world.getComponent(eid, ResidentState)!;
        seenActivities.add(state.activity);
        let set = seenPerResident.get(eid);
        if (!set) {
          set = new Set();
          seenPerResident.set(eid, set);
        }
        set.add(state.activity);
      }
      if (tick === 870) {
        for (const eid of residents) {
          const s = world.getComponent(eid, ResidentState)!;
          if (s.activity === "working") workAtMorning += 1;
          if (s.activity === "studying") studyingAtMorning += 1;
        }
      }
      if (tick >= 1150 && tick <= 1320) {
        for (const eid of residents) {
          const s = world.getComponent(eid, ResidentState)!;
          if (s.activity === "eating" && s.goal === "lunch") lunchEatingSeen = true;
        }
      }
      if (tick >= 1650 && tick <= 2050) {
        for (const eid of residents) {
          const s = world.getComponent(eid, ResidentState)!;
          if (s.activity === "socializing") socializingEveningSeen = true;
        }
      }
      if (tick >= 900 && tick < 1200) {
        const weather = world.getComponent(worldEid, TownWeather)!;
        if (weather.kind === "rain") {
          rainTickSeen += 1;
          for (const eid of residents) {
            const s = world.getComponent(eid, ResidentState)!;
            if (s.activity === "sheltering" && s.indoor) shelteringAtRain += 1;
          }
        }
      }
      if (tick === 950 || tick === 1900) {
        for (const eid of residents) {
          const tr = world.getTransform(eid)!;
          const start = startPositions.get(eid)!;
          if (Math.hypot(tr.x - start.x, tr.y - start.y) > 1) movedResidents += 1;
        }
      }
      if (tick === 2390) {
        const counts = activityCounts(world);
        expect(counts.sleeping ?? 0).toBeGreaterThanOrEqual(40);
      }
      if (tick === 2050) {
        let sum = 0;
        for (const eid of residents) sum += world.getComponent(eid, ResidentNeeds)!.energy;
        day1EveningEnergyAvg = sum / residents.length;
      }
      if (tick === 2700) {
        let sum = 0;
        for (const eid of residents) {
          const s = world.getComponent(eid, ResidentState)!;
          const needs = world.getComponent(eid, ResidentNeeds)!;
          if (s.activity === "sleeping") day2NightSleeping += 1;
          sum += needs.energy;
        }
        day2NightAvgEnergy = sum / residents.length;
      }
      // Event batches of this tick (compacted per state message).
      for (const batch of conn.batches.splice(0)) {
        let townEvents = 0;
        for (const ev of batch.events) {
          if (ev.name === "town-event") townEvents += 1;
        }
        maxTownEventsPerState = Math.max(maxTownEventsPerState, townEvents);
      }
    }
    for (const batch of conn.batches.splice(0)) {
      let townEvents = 0;
      for (const ev of batch.events) if (ev.name === "town-event") townEvents += 1;
      maxTownEventsPerState = Math.max(maxTownEventsPerState, townEvents);
    }

    // Morning: work/school underway, most residents out of bed.
    expect(workAtMorning).toBeGreaterThanOrEqual(15);
    expect(studyingAtMorning).toBeGreaterThanOrEqual(4);
    expect(unwalkableResidentTicks).toBe(0);
    expect(movedResidents).toBeGreaterThanOrEqual(40);

    // Day activities + meals + social/leisure.
    for (const activity of [
      "sleeping",
      "eating",
      "working",
      "studying",
      "commuting",
      "socializing",
      "leisure",
      "sheltering",
    ]) {
      expect(seenActivities.has(activity), `seen activity ${activity}`).toBe(true);
    }
    expect(lunchEatingSeen).toBe(true);
    expect(socializingEveningSeen).toBe(true);

    // Weather response during the deterministic day-1 rain segment (09:00-12:00).
    expect(rainTickSeen).toBe(300);
    expect(shelteringAtRain).toBeGreaterThan(100);

    // Events are bounded per tick.
    expect(maxTownEventsPerState).toBeLessThanOrEqual(MAX_TOWN_EVENTS_PER_TICK);

    // Needs: low evening energy recovers overnight.
    expect(day1EveningEnergyAvg).toBeLessThan(70);
    expect(day2NightSleeping).toBeGreaterThanOrEqual(45);
    expect(day2NightAvgEnergy).toBeGreaterThan(day1EveningEnergyAvg + 15);

    // Every resident follows a multi-activity routine (no one stuck all day).
    let multiActivity = 0;
    for (const set of seenPerResident.values()) {
      if (set.size >= 4) multiActivity += 1;
    }
    expect(multiActivity).toBeGreaterThanOrEqual(45);

    // Needs stayed within bounds, and stats recorded meals.
    for (const eid of residents) {
      const needs = world.getComponent(eid, ResidentNeeds)!;
      for (const value of [needs.hunger, needs.thirst, needs.energy, needs.social, needs.hygiene]) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
    const clock = world.getComponent(worldEid, TownClock)!;
    expect(clock.day).toBe(2);
  }, 20_000); // full-day live-tree run; generous timeout for parallel suite load

  it("emits weather, phase, day and town-event notifications on change only, bounded per tick", () => {
    const { server, world, worldEid, conn } = makeServer({ residentCount: 16 });
    const events: Array<{ name: string; payload?: any }> = [];
    const messagesPerTick = new Map<number, Array<{ name: string; payload?: any }>>();
    const originalSend = conn.send.bind(conn);
    conn.send = (raw: string): void => {
      const parsed = JSON.parse(raw) as {
        type: string;
        tick?: number;
        events?: Array<{ name: string; payload?: any }>;
      };
      if (parsed.type === "state" && parsed.tick !== undefined && parsed.events) {
        events.push(...parsed.events);
        messagesPerTick.set(parsed.tick, parsed.events);
      }
      originalSend(raw);
    };
    server.step(); // flush join attachemnts (map/content)
    const initialNames = events.map((e) => e.name);
    expect(initialNames).toContain("map");
    expect(initialNames).toContain("content");
    events.length = 0;
    messagesPerTick.clear();

    // Simulate the first day (2400 ticks) + first tick of day 2.
    for (let i = 0; i < TOWN_TICKS_PER_DAY + 1; i += 1) server.step();

    const weatherEvents = events.filter((e) => e.name === "town-weather");
    const phaseEvents = events.filter((e) => e.name === "town-phase");
    const dayEvents = events.filter((e) => e.name === "town-day");
    const townEvents = events.filter((e) => e.name === "town-event");
    const mealEvents = townEvents.filter((e) => e.payload?.kind === "meal");
    const workEvents = townEvents.filter((e) => e.payload?.kind === "work");
    const socialEvents = townEvents.filter((e) => e.payload?.kind === "social");

    // Weather events only fire when kind changes; verify against pure schedule.
    const kinds: string[] = [];
    for (let t = 1; t <= TOWN_TICKS_PER_DAY + 1; t += 1) {
      const kind = weatherForTick(t, DEFAULT_TOWN_SEED);
      if (kind !== (kinds[kinds.length - 1] ?? "clear")) kinds.push(kind);
    }
    expect(weatherEvents.length).toBeGreaterThanOrEqual(2);
    expect(weatherEvents.length).toBeLessThanOrEqual(kinds.length);
    const kindsSeen = new Set(weatherEvents.map((e) => e.payload.kind));
    expect(kindsSeen.has("rain")).toBe(true);
    expect(kindsSeen.has("overcast")).toBe(true);
    // No duplicate consecutive weather kinds in emitted events.
    for (let i = 1; i < weatherEvents.length; i += 1) {
      expect(weatherEvents[i]!.payload.kind).not.toBe(weatherEvents[i - 1]!.payload.kind);
    }

    // Phase transitions: day1 starts night -> dawn -> day -> dusk -> night, day2 starts night.
    expect(phaseEvents.length).toBeGreaterThanOrEqual(4);
    expect(phaseEvents.some((e) => e.payload.phase === "day")).toBe(true);
    expect(phaseEvents.some((e) => e.payload.phase === "night")).toBe(true);
    expect(phaseEvents.some((e) => e.payload.phase === "dusk")).toBe(true);
    expect(phaseEvents.some((e) => e.payload.phase === "dawn")).toBe(true);
    expect(dayEvents).toHaveLength(1);
    expect(dayEvents[0]!.payload).toEqual({ day: 2, weekday: 1 });

    // Town events are tasteful and bounded: <= MAX per tick, all kinds valid.
    expect(mealEvents.length).toBeGreaterThanOrEqual(5);
    expect(workEvents.length).toBeGreaterThanOrEqual(3);
    expect(socialEvents.length).toBeGreaterThanOrEqual(1);
    for (const [tick, evs] of messagesPerTick) {
      const townInTick = evs.filter((e) => e.name === "town-event").length;
      expect(townInTick, `town events at tick ${tick}`).toBeLessThanOrEqual(MAX_TOWN_EVENTS_PER_TICK);
    }
    for (const ev of townEvents) {
      expect(typeof ev.payload.text).toBe("string");
      expect(ev.payload.text.length).toBeGreaterThan(3);
      expect(ev.payload.text.length).toBeLessThan(200);
    }
    // No event spam: well under one town-event per tick on average.
    expect(townEvents.length).toBeLessThan(TOWN_TICKS_PER_DAY * 0.25);
    void world;
    void worldEid;
  });

  it("lets urgent needs override schedule (hunger, thirst, hygiene, energy)", () => {
    const { server, world } = makeServer({ residentCount: 12 });
    // Jump to 10:00 on day 1 so the farmers/workers are at work.
    world.setTick(599);
    server.step(); // tick 600, 10:00
    const eid = world.query(ResidentInfo)[0]!;
    const info = world.getComponent(eid, ResidentInfo) as ResidentInfoComponent;
    expect(info.role).toBe("farmer");
    // Let the resident arrive at the farm field and work.
    expect(stepUntil(server, () => {
      const s = world.getComponent(eid, ResidentState) as ResidentStateComponent;
      return s.activity === "working" && s.goal === "work";
    }, 320)).toBe(true);

    // Hunger override.
    setNeeds(world, eid, { hunger: 5 });
    server.step();
    let state = world.getComponent(eid, ResidentState) as ResidentStateComponent;
    expect(state.goal).toBe("eat");
    const wasAtWork = state.activity === "commuting" || state.activity === "eating";
    expect(wasAtWork).toBe(true);
    expect(stepUntil(server, () => {
      const s = world.getComponent(eid, ResidentState) as ResidentStateComponent;
      return s.activity === "eating";
    }, 120)).toBe(true);
    const hungerAfterEat = world.getComponent(eid, ResidentNeeds)!.hunger;
    expect(hungerAfterEat).toBeGreaterThan(30);

    // Wait until the meal finishes.
    expect(stepUntil(server, () => {
      const m = world.getComponent(eid, ResidentMotion);
      return m === undefined || m.busyUntilTick <= world.tick;
    }, 30)).toBe(true);
    server.step();

    // Thirst override.
    setNeeds(world, eid, { hunger: 80, thirst: 5 });
    server.step();
    state = world.getComponent(eid, ResidentState) as ResidentStateComponent;
    expect(state.goal).toBe("drink");
    expect(stepUntil(server, () => {
      const s = world.getComponent(eid, ResidentState) as ResidentStateComponent;
      return s.activity === "drinking";
    }, 120)).toBe(true);
    expect(world.getComponent(eid, ResidentNeeds)!.thirst).toBeGreaterThan(40);
    expect(stepUntil(server, () => {
      const m = world.getComponent(eid, ResidentMotion);
      return m === undefined || m.busyUntilTick <= world.tick;
    }, 30)).toBe(true);
    server.step();

    // Hygiene override.
    setNeeds(world, eid, { thirst: 80, hygiene: 5 });
    server.step();
    state = world.getComponent(eid, ResidentState) as ResidentStateComponent;
    expect(state.goal).toBe("wash");
    expect(stepUntil(server, () => {
      const s = world.getComponent(eid, ResidentState) as ResidentStateComponent;
      return s.activity === "washing";
    }, 150)).toBe(true);
    expect(world.getComponent(eid, ResidentNeeds)!.hygiene).toBeGreaterThan(40);
    expect(stepUntil(server, () => {
      const m = world.getComponent(eid, ResidentMotion);
      return m === undefined || m.busyUntilTick <= world.tick;
    }, 30)).toBe(true);
    server.step();

    // Energy override (nap / sleep).
    setNeeds(world, eid, { hygiene: 80, energy: 5 });
    server.step();
    state = world.getComponent(eid, ResidentState) as ResidentStateComponent;
    expect(state.goal).toBe("sleep");
  });

  it("sends residents to shelter during rain/storm and resumes normal schedule when clear", () => {
    const { server, world, worldEid } = makeServer({ residentCount: 50 });
    // Tick 900 is the start of a deterministic rain segment (09:00-12:00).
    world.setTick(899);
    server.step(); // tick 900
    expect(world.getComponent(worldEid, TownWeather)!.kind).toBe("rain");
    let maxSheltering = 0;
    let shelteringIndoorSeen = 0;
    for (let i = 0; i < 100; i += 1) {
      server.step();
      let sheltering = 0;
      for (const eid of world.query(ResidentInfo)) {
        const s = world.getComponent(eid, ResidentState)!;
        if (s.activity === "sheltering") {
          sheltering += 1;
          if (s.indoor) shelteringIndoorSeen += 1;
        }
      }
      maxSheltering = Math.max(maxSheltering, sheltering);
    }
    expect(maxSheltering).toBeGreaterThanOrEqual(5);
    expect(shelteringIndoorSeen).toBeGreaterThan(0);
    // Weather clears at tick 1200 (overcast); by 1260 nobody is sheltering.
    server.step();
    while (world.tick < 1260) server.step();
    expect(world.getComponent(worldEid, TownWeather)!.kind).not.toBe("rain");
    let stillSheltering = 0;
    for (const eid of world.query(ResidentInfo)) {
      const s = world.getComponent(eid, ResidentState)!;
      if (s.activity === "sheltering") stillSheltering += 1;
    }
    expect(stillSheltering).toBe(0);
  });

  it("is deterministic across two identical fresh runs", () => {
    const run = () => {
      const { server, world } = makeServer({ residentCount: 20, wildlifeCount: 0, domesticCount: 0 });
      for (let i = 0; i < 500; i += 1) server.step();
      const rows: any[] = [];
      for (const eid of world.query(ResidentInfo)) {
        const tr = world.getTransform(eid)!;
        rows.push({
          info: world.getComponent(eid, ResidentInfo),
          state: world.getComponent(eid, ResidentState),
          needs: world.getComponent(eid, ResidentNeeds),
          x: tr.x,
          y: tr.y,
        });
      }
      const clock = world.getComponent(world.findByKind("world")[0]!, TownClock);
      return { rows, clock, tick: world.tick };
    };
    expect(run()).toEqual(run());
  });
});
