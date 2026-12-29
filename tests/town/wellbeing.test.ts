import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  DEFAULT_TOWN_SEED,
  ResidentInfo,
  ResidentNeeds,
  ResidentState,
  TOWN_TICKS_PER_DAY,
  TownClock,
  TownWeather,
  createTownGame,
  generateTownMap,
  isWalkableTile,
  weekdayForDay,
  type ResidentNeedsComponent,
  type ResidentStateComponent,
} from "../../games/town/index.js";

const NEED_KEYS = ["hunger", "thirst", "energy", "social", "hygiene"] as const;
type NeedKey = (typeof NEED_KEYS)[number];

interface NeedSnapshot {
  sums: Record<NeedKey, number>;
  mins: Record<NeedKey, number>;
  maxs: Record<NeedKey, number>;
  count: number;
  activities: Record<string, number>;
  lowSocial: number;
}

function emptyNeedRecord(): Record<NeedKey, number> {
  return { hunger: 0, thirst: 0, energy: 0, social: 0, hygiene: 0 };
}

function observeWorld(world: any, worldEid: number): NeedSnapshot {
  const snap: NeedSnapshot = {
    sums: emptyNeedRecord(),
    mins: { hunger: 101, thirst: 101, energy: 101, social: 101, hygiene: 101 },
    maxs: { hunger: -1, thirst: -1, energy: -1, social: -1, hygiene: -1 },
    count: 0,
    activities: {},
    lowSocial: 0,
  };
  for (const eid of world.query(ResidentInfo) as number[]) {
    const needs = world.getComponent(eid, ResidentNeeds) as ResidentNeedsComponent;
    const state = world.getComponent(eid, ResidentState) as ResidentStateComponent;
    snap.count += 1;
    for (const key of NEED_KEYS) {
      const value = needs[key];
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
      snap.sums[key] += value;
      if (value < snap.mins[key]) snap.mins[key] = value;
      if (value > snap.maxs[key]) snap.maxs[key] = value;
    }
    if (needs.social <= 10) snap.lowSocial += 1;
    snap.activities[state.activity] = (snap.activities[state.activity] ?? 0) + 1;
  }
  void worldEid;
  return snap;
}

interface DaySummary {
  day: number;
  weekday: number;
  weekend: boolean;
  observations: number;
  residentObservations: number;
  observedAvg: Record<NeedKey, number>;
  observedMin: Record<NeedKey, number>;
  observedMax: Record<NeedKey, number>;
  endAvg: Record<NeedKey, number>;
  endMin: Record<NeedKey, number>;
  endMax: Record<NeedKey, number>;
  activities: Record<string, number>;
  lowSocial: number;
  weatherKinds: Set<string>;
}

function simulateDays(residents: number, days: number): { days: DaySummary[]; snapshot: any } {
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount: residents,
    wildlifeCount: 0,
    domesticCount: 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-wellbeing",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  const map = generateTownMap(DEFAULT_TOWN_SEED);
  const summaries: DaySummary[] = [];

  const sampleEvery = 120;
  let current: {
    day: number;
    observations: number;
    residentObservations: number;
    sums: Record<NeedKey, number>;
    mins: Record<NeedKey, number>;
    maxs: Record<NeedKey, number>;
    activities: Record<string, number>;
    lowSocial: number;
    weatherKinds: Set<string>;
    last: NeedSnapshot;
  } | null = null;

  const beginDay = (day: number, initial: NeedSnapshot | null): void => {
    const base: NeedSnapshot = initial ?? {
      sums: emptyNeedRecord(),
      mins: { ...emptyNeedRecord(), hunger: 101, thirst: 101, energy: 101, social: 101, hygiene: 101 },
      maxs: { hunger: -1, thirst: -1, energy: -1, social: -1, hygiene: -1 },
      count: 0,
      activities: {},
      lowSocial: 0,
    };
    current = {
      day,
      observations: initial ? 1 : 0,
      residentObservations: initial ? base.count : 0,
      sums: { ...base.sums },
      mins: { ...base.mins },
      maxs: { ...base.maxs },
      activities: { ...base.activities },
      lowSocial: base.lowSocial,
      weatherKinds: new Set<string>(),
      last: base,
    };
  };

  const accumulate = (snap: NeedSnapshot, weatherKind: string): void => {
    const c = current!;
    c.observations += 1;
    c.residentObservations += snap.count;
    c.weatherKinds.add(weatherKind);
    for (const key of NEED_KEYS) {
      c.sums[key] += snap.sums[key];
      if (snap.mins[key] < c.mins[key]) c.mins[key] = snap.mins[key];
      if (snap.maxs[key] > c.maxs[key]) c.maxs[key] = snap.maxs[key];
    }
    for (const [activity, count] of Object.entries(snap.activities)) {
      c.activities[activity] = (c.activities[activity] ?? 0) + count;
    }
    c.lowSocial += snap.lowSocial;
    c.last = snap;
  };

  const initialObs = observeWorld(world, worldEid);
  for (let day = 1; day <= days; day += 1) {
    beginDay(day, day === 1 ? initialObs : null);
    for (let local = 0; local < TOWN_TICKS_PER_DAY; local += 1) {
      server.step();
      const clock = world.getComponent(worldEid, TownClock)!;
      const weather = world.getComponent(worldEid, TownWeather)!;
      current!.weatherKinds.add(weather.kind);
      if (world.tick % sampleEvery === 0) {
        if (world.tick % 480 === 0) {
          for (const eid of world.query(ResidentInfo) as number[]) {
            const tr = world.getTransform(eid)!;
            expect(isWalkableTile(map, Math.floor(tr.x), Math.floor(tr.y))).toBe(true);
          }
        }
        const snap = observeWorld(world, worldEid);
        accumulate(snap, weather.kind);
      }
      void clock;
    }
    const c = current!;
    const observedAvg = emptyNeedRecord();
    for (const key of NEED_KEYS) observedAvg[key] = c.sums[key] / c.residentObservations;
    const endAvg = emptyNeedRecord();
    for (const key of NEED_KEYS) endAvg[key] = c.last.sums[key] / c.last.count;
    summaries.push({
      day: c.day,
      weekday: weekdayForDay(c.day),
      weekend: weekdayForDay(c.day) >= 5,
      observations: c.observations,
      residentObservations: c.residentObservations,
      observedAvg,
      observedMin: c.mins,
      observedMax: c.maxs,
      endAvg,
      endMin: c.last.mins,
      endMax: c.last.maxs,
      activities: c.activities,
      lowSocial: c.lowSocial,
      weatherKinds: c.weatherKinds,
    });
  }
  const snapshot = serializeWorld(world, { worldId: "town-wellbeing", gameId: "town" });
  return { days: summaries, snapshot };
}

function averageNeed(world: any, key: NeedKey): number {
  let sum = 0;
  let count = 0;
  for (const eid of world.query(ResidentInfo) as number[]) {
    const needs = world.getComponent(eid, ResidentNeeds) as ResidentNeedsComponent;
    sum += needs[key];
    count += 1;
  }
  return count === 0 ? 0 : sum / count;
}

describe("town multi-day wellbeing (social/hygiene tuning regression)", () => {
  it("keeps social and hygiene healthy across rainy days and weekends while needs still vary", () => {
    const { days, snapshot } = simulateDays(24, 7);
    expect(days).toHaveLength(7);
    expect(snapshot.entities.length).toBe(1 + 24);

    // Weekdays Mon-Fri + weekend Sat/Sun are all covered.
    expect(days.map((d) => d.weekday)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(days[5]!.weekend).toBe(true);
    expect(days[6]!.weekend).toBe(true);

    const allActivities = new Set<string>();
    let totalResidentObservations = 0;
    let totalLowSocial = 0;
    let minSocialEver = 101;
    let maxSocialEver = -1;
    let minHygieneEver = 101;
    let maxHygieneEver = -1;
    let minHungerEver = 101;
    let minThirstEver = 101;
    let minEnergyEver = 101;
    let maxHungerEver = -1;
    let maxEnergyEver = -1;

    for (const day of days) {
      // No multi-day social or hygiene collapse.
      expect(day.observedAvg.social, `day ${day.day} observed social`).toBeGreaterThanOrEqual(45);
      expect(day.observedAvg.social, `day ${day.day} observed social`).toBeLessThanOrEqual(92);
      expect(day.endAvg.social, `day ${day.day} end social`).toBeGreaterThanOrEqual(40);
      expect(day.endAvg.social, `day ${day.day} end social`).toBeLessThanOrEqual(96);

      expect(day.observedAvg.hygiene, `day ${day.day} observed hygiene`).toBeGreaterThanOrEqual(50);
      expect(day.observedMin.hygiene, `day ${day.day} min hygiene`).toBeGreaterThanOrEqual(15);
      expect(day.endAvg.hygiene, `day ${day.day} end hygiene`).toBeGreaterThanOrEqual(35);
      expect(day.endAvg.hygiene, `day ${day.day} end hygiene`).toBeLessThanOrEqual(95);

      // Hunger/thirst/energy stay stable but meaningful (never trivially maxed).
      expect(day.observedAvg.hunger).toBeGreaterThanOrEqual(45);
      expect(day.observedAvg.hunger).toBeLessThanOrEqual(88);
      expect(day.observedAvg.thirst).toBeGreaterThanOrEqual(35);
      expect(day.observedAvg.thirst).toBeLessThanOrEqual(78);
      expect(day.observedAvg.energy).toBeGreaterThanOrEqual(40);
      expect(day.observedAvg.energy).toBeLessThanOrEqual(82);
      expect(day.endAvg.hunger).toBeGreaterThanOrEqual(30);
      expect(day.endAvg.hunger).toBeLessThanOrEqual(90);
      expect(day.endAvg.thirst).toBeGreaterThanOrEqual(20);
      expect(day.endAvg.thirst).toBeLessThanOrEqual(85);
      expect(day.endAvg.energy).toBeGreaterThanOrEqual(12);
      expect(day.endAvg.energy).toBeLessThanOrEqual(82);

      // Socializing activity still happens (not only passive sheltering), and
      // rainy days still shelter residents.
      expect(day.activities.socializing ?? 0, `day ${day.day} socializing`).toBeGreaterThan(0);
      if (day.weatherKinds.has("rain") || day.weatherKinds.has("storm")) {
        expect(day.activities.sheltering ?? 0, `day ${day.day} sheltering`).toBeGreaterThan(0);
        expect(day.observedAvg.social, `rainy day ${day.day} social`).toBeGreaterThanOrEqual(45);
      }
      expect(day.activities.sleeping ?? 0).toBeGreaterThan(0);
      expect(day.activities.commuting ?? 0).toBeGreaterThan(0);
      expect(day.activities.working ?? 0).toBeGreaterThan(0);
      expect(day.activities.eating ?? 0).toBeGreaterThan(0);
      expect(day.activities.washing ?? 0).toBeGreaterThan(0);
      for (const [activity, count] of Object.entries(day.activities)) {
        if (count > 0) allActivities.add(activity);
      }

      totalResidentObservations += day.residentObservations;
      totalLowSocial += day.lowSocial;
      minSocialEver = Math.min(minSocialEver, day.observedMin.social);
      maxSocialEver = Math.max(maxSocialEver, day.observedMax.social);
      minHygieneEver = Math.min(minHygieneEver, day.observedMin.hygiene);
      maxHygieneEver = Math.max(maxHygieneEver, day.observedMax.hygiene);
      minHungerEver = Math.min(minHungerEver, day.observedMin.hunger);
      minThirstEver = Math.min(minThirstEver, day.observedMin.thirst);
      minEnergyEver = Math.min(minEnergyEver, day.observedMin.energy);
      maxHungerEver = Math.max(maxHungerEver, day.observedMax.hunger);
      maxEnergyEver = Math.max(maxEnergyEver, day.observedMax.energy);
    }

    // Day 1 still covers the expected human daily loop.
    const day1 = days[0]!;
    for (const activity of [
      "sleeping",
      "commuting",
      "working",
      "studying",
      "eating",
      "socializing",
      "leisure",
      "sheltering",
    ]) {
      expect(day1.activities[activity] ?? 0, `day 1 activity ${activity}`).toBeGreaterThan(0);
    }
    expect(allActivities.has("washing")).toBe(true);
    expect(allActivities.has("drinking")).toBe(true);

    // Natural variation: needs swing between high and low, with occasional
    // unmet dips but not sustained collapse for social/hygiene.
    expect(maxSocialEver).toBeGreaterThanOrEqual(95);
    expect(minSocialEver).toBeLessThanOrEqual(25);
    expect(maxHygieneEver).toBeGreaterThanOrEqual(95);
    expect(minHygieneEver).toBeLessThanOrEqual(50);
    expect(maxHungerEver).toBeGreaterThanOrEqual(88);
    expect(minHungerEver).toBeLessThanOrEqual(55);
    expect(minThirstEver).toBeLessThanOrEqual(50);
    expect(maxEnergyEver).toBeGreaterThanOrEqual(85);
    expect(minEnergyEver).toBeLessThanOrEqual(45);
    // Brief low-social moments for individuals are rare (< 5% of observations).
    expect(totalLowSocial / totalResidentObservations).toBeLessThan(0.05);
  }, 30000); // parallel full-suite CPU contention makes the 15s budget flaky (~8.5s alone)

  it("shelters adults at indoor social venues and students at the library during rain", () => {
    const game = createTownGame({
      seed: DEFAULT_TOWN_SEED,
      residentCount: 24,
      wildlifeCount: 0,
      domesticCount: 0,
    });
    const server = new WorldServer({
      game,
      worldId: "town-rain-venues",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: silentLogger(),
    });
    const world = server.world;
    const worldEid = world.findByKind("world")[0]!;
    // Tick 1500 starts a deterministic rain segment (15:00-18:00) after school
    // is out, so students and workers are both in free-time shelter mode.
    world.setTick(1499);
    server.step();
    expect(world.getComponent(worldEid, TownWeather)!.kind).toBe("rain");
    const socialAtRainStart = averageNeed(world, "social");
    let adultVenueShelters = 0;
    let studentLibraryShelters = 0;
    let homeShelters = 0;
    for (let i = 0; i < 120; i += 1) {
      server.step();
      for (const eid of world.query(ResidentInfo) as number[]) {
        const info = world.getComponent(eid, ResidentInfo)!;
        const state = world.getComponent(eid, ResidentState)!;
        if (state.activity !== "sheltering" || !state.indoor) continue;
        if (state.placeId === "tavern" || state.placeId === "library") {
          if (info.role === "student") {
            expect(state.placeId).toBe("library");
            studentLibraryShelters += 1;
          } else if (info.role !== "child") {
            adultVenueShelters += 1;
          }
        } else if (state.placeId === info.homeId) {
          expect(info.role).toBe("child");
          homeShelters += 1;
        }
      }
    }
    expect(adultVenueShelters).toBeGreaterThan(20);
    expect(studentLibraryShelters).toBeGreaterThan(5);
    expect(homeShelters).toBeGreaterThan(0);
    // Sheltering at social venues keeps social need from collapsing in the rain.
    expect(averageNeed(world, "social")).toBeGreaterThanOrEqual(socialAtRainStart - 5);
  }, 15000);

  it("preserves multi-day determinism after the tuning changes", () => {
    const run = () => simulateDays(12, 2);
    const a = run();
    const b = run();
    expect(a.snapshot.entities).toEqual(b.snapshot.entities);
    expect(a.snapshot.tick).toBe(b.snapshot.tick);
    expect(a.snapshot.nextEntityId).toBe(b.snapshot.nextEntityId);
    expect(a.days.map((d) => ({ ...d, weatherKinds: [...d.weatherKinds].sort() }))).toEqual(
      b.days.map((d) => ({ ...d, weatherKinds: [...d.weatherKinds].sort() })),
    );
  }, 15000);
});
