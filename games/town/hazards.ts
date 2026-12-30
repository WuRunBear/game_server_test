/**
 * Seasons, seasonal weather extremes and hazard windows (roadmap 2.4).
 *
 * The calendar is a deterministic 32-day year (4 seasons x 8 days). The
 * weather schedule (`weatherForTick` in content.ts) uses per-season weights;
 * this module owns the persisted `TownHazards` state, daily hazard rolls and
 * crop/forage/market stress, temperature bands, hazard events/memories and the
 * conservative offline state advance.
 *
 * Determinism: all rolls use `hash32(seed, day, salt)`; no wall-clock time or
 * `Math.random`. All persisted mutations write fresh plain-JSON components.
 */
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  ResidentInfo,
  ResidentMemory,
  TownClock,
  TownCrops,
  TownEconomy,
  TownEcology,
  TownForage,
  TownHazards,
  TownRuntime,
  TownStats,
  TownWeather,
  type ActiveHazard,
  type TownHazardsComponent,
} from "./components.js";
import {
  HAZARD_COOLDOWN_DAYS,
  HAZARD_DAILY_MINUTE,
  HAZARD_DEFS,
  HAZARD_GRACE_DAYS,
  HAZARD_MAX_DURATION_DAYS,
  HAZARD_MIN_DURATION_DAYS,
  HAZARD_SPOIL_GOODS,
  SEASON_HAZARD_TABLE,
  clockForTick,
  computeTemperature,
  dayOfSeasonForDay,
  seasonForDay,
  townTicks,
  weatherForTick,
  yearForDay,
  type GoodId,
  type HazardKind,
  type Season,
  type WeatherKind,
} from "./content.js";
import {
  emitTownEvent,
  ensureRuntime,
  getWorldEntity,
  updateTownStats,
} from "./helpers.js";
import { cloneEconomy, CROP_HEALTH_FLOOR } from "./economy.js";
import { recordResidentMemory } from "./memory.js";
import { hash32 } from "./random.js";
import type { TownSim } from "./helpers.js";
import { applyEcologyHazardDay } from "./ecology.js";
import type { TownMap } from "./map.js";

const DAY_SALT = 0x4a2a;
const SEVERITY_SALT = 0x5e7;
const DURATION_SALT = 0xd002;

/** Clone a TownHazards state preserving nested activeHazard plain JSON. */
export function cloneHazards(state: TownHazardsComponent): TownHazardsComponent {
  return {
    season: state.season,
    year: state.year,
    dayOfSeason: state.dayOfSeason,
    temperature: state.temperature,
    temperatureBand: state.temperatureBand,
    activeHazard: state.activeHazard !== null ? { ...state.activeHazard } : null,
    lastHazardDay: state.lastHazardDay,
    lastHazardEndDay: state.lastHazardEndDay,
    lastDailyDay: state.lastDailyDay,
  };
}

export function createInitialHazards(seed: number): TownHazardsComponent {
  void seed;
  const day = 1;
  const temp = computeTemperature(day, "clear", null, "night");
  return {
    season: seasonForDay(day),
    year: yearForDay(day),
    dayOfSeason: dayOfSeasonForDay(day),
    temperature: temp.temperature,
    temperatureBand: temp.temperatureBand,
    activeHazard: null,
    lastHazardDay: 0,
    lastHazardEndDay: 0,
    lastDailyDay: 1,
  };
}

/** Ensure TownHazards exists (fresh worlds get it in onCreate; fallback for manual/legacy worlds). */
export function ensureHazards(world: World, seed: number): TownHazardsComponent {
  const worldEid = getWorldEntity(world);
  const existing = world.getComponent(worldEid, TownHazards);
  if (existing !== undefined) return existing;
  const created = createInitialHazards(seed);
  const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(world.tick);
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? weatherForTick(world.tick, seed);
  created.season = seasonForDay(clock.day);
  created.year = yearForDay(clock.day);
  created.dayOfSeason = dayOfSeasonForDay(clock.day);
  const temp = computeTemperature(clock.day, weather, null, clock.phase);
  created.temperature = temp.temperature;
  created.temperatureBand = temp.temperatureBand;
  created.lastDailyDay = Math.max(1, clock.day);
  world.setComponent(worldEid, TownHazards, created);
  return created;
}

/**
 * Pure deterministic hazard roll for a day (no active hazard in state). Returns
 * null when no hazard starts. Caller is responsible for grace/cooldown/active
 * checks; this function also checks grace/cooldown defensively.
 */
export function rollHazardForDay(
  seed: number,
  day: number,
  lastHazardEndDay: number,
): ActiveHazard | null {
  if (day <= HAZARD_GRACE_DAYS) return null;
  if (day <= lastHazardEndDay + HAZARD_COOLDOWN_DAYS) return null;
  const season = seasonForDay(day);
  const table = SEASON_HAZARD_TABLE[season];
  let total = 0;
  for (const [, weight] of table) total += weight;
  if (total <= 0) return null;
  const roll = hash32(seed, day, DAY_SALT) / 4294967296;
  if (roll >= total) return null;
  let kind: HazardKind = table[0]![0];
  let cumulative = 0;
  for (const [candidate, weight] of table) {
    cumulative += weight;
    if (roll < cumulative) {
      kind = candidate;
      break;
    }
  }
  const yearRoll = hash32(seed, day, SEVERITY_SALT);
  const severity = (1 + (yearRoll % 3)) as 1 | 2 | 3;
  const durationRoll = hash32(seed, day, DURATION_SALT);
  const duration =
    HAZARD_MIN_DURATION_DAYS +
    (durationRoll % (HAZARD_MAX_DURATION_DAYS - HAZARD_MIN_DURATION_DAYS + 1));
  return { kind, severity, startDay: day, endDay: day + duration - 1 };
}

/**
 * Apply one day of hazard stress to crops, forage and perishable market stock.
 * Pure-ish state mutation on the world components; no events/memories/stats.
 * Returns what changed for tests/summaries.
 */
export function applyHazardDayEffects(
  world: World,
  hazard: ActiveHazard,
  map?: TownMap,
): {
  plotsDamaged: number;
  forageLost: number;
  marketUnitsSpoiled: number;
} {
  const def = HAZARD_DEFS[hazard.kind];
  const worldEid = getWorldEntity(world);
  let plotsDamaged = 0;
  let forageLost = 0;
  let marketUnitsSpoiled = 0;

  const crops = world.getComponent(worldEid, TownCrops);
  if (crops !== undefined) {
    const plots = crops.plots.map((plot) => {
      if (plot.crop === null) return { ...plot };
      const healthLoss = def.cropHealthLossPerSeverity * hazard.severity;
      const growthLoss = def.cropGrowthLossPerSeverity * hazard.severity;
      const health = Math.max(
        CROP_HEALTH_FLOOR,
        Math.min(100, Math.round(plot.health - healthLoss)),
      );
      if (plot.stage === "ripe") {
        plotsDamaged += 1;
        return { ...plot, health };
      }
      const growth = Math.max(0, Math.min(100, Math.round(plot.growth - growthLoss)));
      plotsDamaged += 1;
      return {
        ...plot,
        health,
        growth,
        stage: growth >= 100 ? ("ripe" as const) : ("growing" as const),
      };
    });
    world.setComponent(worldEid, TownCrops, { ...crops, plots });
  }

  const forage = world.getComponent(worldEid, TownForage);
  const eco = world.getComponent(worldEid, TownEcology);
  if (forage !== undefined && eco !== undefined) {
    forageLost = applyEcologyHazardDay(eco, forage, hazard, map);
    world.setComponent(worldEid, TownEcology, { ...eco });
    world.setComponent(worldEid, TownForage, { ...forage, biomes: { ...forage.biomes } });
  } else if (forage !== undefined) {
    const lossFraction = def.forageLossPerSeverity * hazard.severity;
    const biomes = { ...forage.biomes };
    for (const key of Object.keys(biomes) as Array<keyof typeof biomes>) {
      const pool = biomes[key]!;
      const before = pool.biomass;
      const after = Math.max(0, Math.round(before * (1 - lossFraction) * 1000) / 1000);
      forageLost += before - after;
      biomes[key] = { ...pool, biomass: after };
    }
    world.setComponent(worldEid, TownForage, { ...forage, biomes });
  }

  if (def.marketSpoilPerSeverity > 0) {
    const economyRaw = world.getComponent(worldEid, TownEconomy);
    if (economyRaw !== undefined) {
      const economy = cloneEconomy(economyRaw);
      const perGood = def.marketSpoilPerSeverity * hazard.severity;
      for (const goodName of HAZARD_SPOIL_GOODS) {
        const good = goodName as GoodId;
        const have = economy.market.stock[good] ?? 0;
        if (have <= 0) continue;
        const take = Math.min(have, perGood);
        if (take <= 0) continue;
        const left = have - take;
        if (left > 0) economy.market.stock[good] = left;
        else delete economy.market.stock[good];
        marketUnitsSpoiled += take;
      }
      if (marketUnitsSpoiled > 0) {
        world.setComponent(worldEid, TownEconomy, economy);
      }
    }
  }

  return { plotsDamaged, forageLost: Math.round(forageLost * 1000) / 1000, marketUnitsSpoiled };
}

function emitHazardStart(
  ctx: GameContext,
  runtime: ReturnType<typeof ensureRuntime>,
  world: World,
  hazard: ActiveHazard,
  day: number,
): void {
  const def = HAZARD_DEFS[hazard.kind];
  ctx.emitAll("town-hazard", {
    action: "start",
    kind: hazard.kind,
    label: def.label,
    severity: hazard.severity,
    startDay: hazard.startDay,
    endDay: hazard.endDay,
    day,
  });
  emitTownEvent(
    ctx,
    runtime,
    "hazard",
    townTicks(120),
    `${def.label} (severity ${hazard.severity}) settled over the town until day ${hazard.endDay}.`,
    {
      action: "start",
      hazard: hazard.kind,
      severity: hazard.severity,
      startDay: hazard.startDay,
      endDay: hazard.endDay,
      day,
    },
  );
  const tick = ctx.tick;
  // One bounded hazard memory per resident at onset.
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    if (!world.hasComponent(eid, ResidentMemory)) continue;
    recordResidentMemory(world, eid, {
      tick,
      kind: "hazard",
      importance: 20 + hazard.severity * 6,
      valence: -12 - hazard.severity * 6,
      placeId: info.homeId,
      summary: `${def.label} began (day ${day})`,
    });
  }
}

function emitHazardEnd(
  ctx: GameContext,
  runtime: ReturnType<typeof ensureRuntime>,
  hazard: ActiveHazard,
): void {
  const def = HAZARD_DEFS[hazard.kind];
  ctx.emitAll("town-hazard", {
    action: "end",
    kind: hazard.kind,
    label: def.label,
    severity: hazard.severity,
    startDay: hazard.startDay,
    endDay: hazard.endDay,
  });
  emitTownEvent(
    ctx,
    runtime,
    "hazard",
    townTicks(120),
    `${def.label} eased over the town.`,
    {
      action: "end",
      hazard: hazard.kind,
      severity: hazard.severity,
      startDay: hazard.startDay,
      endDay: hazard.endDay,
    },
  );
}

/**
 * Hazards/environment system: keeps TownHazards calendar + temperature synced
 * every tick (only writing on change), and once per day at/after 07:00 runs
 * expiry, optional new hazard roll, daily stress application and stats/events.
 */
export function createHazardsSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const weatherKind = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
    const current = ensureHazards(world, sim.seed);
    const next = cloneHazards(current);
    const runtime = world.getComponent(worldEid, TownRuntime) ?? ensureRuntime(world);
    let changed = false;
    let hazardEnded: ActiveHazard | null = null;
    let hazardStarted: ActiveHazard | null = null;
    let startedStats = 0;
    let hazardDayTick = false;

    const season: Season = seasonForDay(clock.day);
    const year = yearForDay(clock.day);
    const dayOfSeason = dayOfSeasonForDay(clock.day);
    if (next.season !== season || next.year !== year || next.dayOfSeason !== dayOfSeason) {
      next.season = season;
      next.year = year;
      next.dayOfSeason = dayOfSeason;
      changed = true;
      if (current.season !== season || current.year !== year) {
        ctx.emitAll("town-season", {
          season,
          year,
          day: clock.day,
          dayOfSeason,
        });
      }
    }

    // Expire hazard as soon as its inclusive endDay has passed.
    if (next.activeHazard !== null && clock.day > next.activeHazard.endDay) {
      hazardEnded = next.activeHazard;
      next.lastHazardEndDay = Math.max(next.lastHazardEndDay, next.activeHazard.endDay);
      next.activeHazard = null;
      changed = true;
    }

    // Daily roll/stress pass at 07:00 (after human lifecycle at 06:00).
    if (clock.day > next.lastDailyDay && clock.minuteOfDay >= HAZARD_DAILY_MINUTE) {
      next.lastDailyDay = clock.day;
      changed = true;
      if (next.activeHazard === null) {
        const rolled = rollHazardForDay(sim.seed, clock.day, next.lastHazardEndDay);
        if (rolled !== null) {
          next.activeHazard = rolled;
          next.lastHazardDay = clock.day;
          hazardStarted = rolled;
          startedStats = 1;
        }
      }
      if (next.activeHazard !== null) {
        hazardDayTick = true;
        applyHazardDayEffects(world, next.activeHazard, sim.map);
      }
    }

    const temp = computeTemperature(clock.day, weatherKind, next.activeHazard, clock.phase);
    if (next.temperature !== temp.temperature || next.temperatureBand !== temp.temperatureBand) {
      next.temperature = temp.temperature;
      next.temperatureBand = temp.temperatureBand;
      changed = true;
    }

    if (changed) {
      world.setComponent(worldEid, TownHazards, next);
    }
    if (hazardEnded !== null) emitHazardEnd(ctx, runtime, hazardEnded);
    if (hazardStarted !== null) emitHazardStart(ctx, runtime, world, hazardStarted, clock.day);
    if (hazardStarted !== null || hazardDayTick) {
      const stats = world.getComponent(worldEid, TownStats);
      if (stats !== undefined) {
        updateTownStats(world, {
          hazards: stats.hazards + startedStats,
          hazardDays: stats.hazardDays + (hazardDayTick ? 1 : 0),
        });
      }
    }
  };
}

/**
 * Conservative closed-form offline hazard advance (no events/stats/memories, no
 * crop/forage stress): season/year/temperature sync to the resume clock, an
 * active hazard whose window passed is cleared, and lastDailyDay is moved
 * forward so no backlog daily pass explodes on resume. New hazards do not
 * start while offline (documented).
 */
export function advanceTownHazardsOffline(
  world: World,
  seed: number,
  _fromTick: number,
  toTick: number,
): void {
  const worldEid = getWorldEntity(world);
  const clock = clockForTick(toTick);
  const current = ensureHazards(world, seed);
  const next = cloneHazards(current);
  next.season = seasonForDay(clock.day);
  next.year = yearForDay(clock.day);
  next.dayOfSeason = dayOfSeasonForDay(clock.day);
  if (next.activeHazard !== null && clock.day > next.activeHazard.endDay) {
    next.lastHazardEndDay = Math.max(next.lastHazardEndDay, next.activeHazard.endDay);
    next.activeHazard = null;
  }
  const resumedDay =
    clock.minuteOfDay >= HAZARD_DAILY_MINUTE ? clock.day : Math.max(1, clock.day - 1);
  next.lastDailyDay = Math.max(next.lastDailyDay, resumedDay);
  const weatherKind: WeatherKind =
    world.getComponent(worldEid, TownWeather)?.kind ?? weatherForTick(toTick, seed);
  const temp = computeTemperature(clock.day, weatherKind, next.activeHazard, clock.phase);
  next.temperature = temp.temperature;
  next.temperatureBand = temp.temperatureBand;
  world.setComponent(worldEid, TownHazards, next);
}
