/**
 * Town daily history source + recorder.
 *
 * Produces self-contained, replayable per-day JSONL streams (meta + samples +
 * events) written through the generic `DailyHistoryArchive`. Samples are a
 * live-friendly subset of the lab trace (same shape the observer normalizes):
 * full resident rows, animal/visitor positions for the map, aggregate town
 * summaries. Events are derived from broadcast game events (`town-event`,
 * `town-weather`, `town-hazard`, `town-season`, `chat`, `work`).
 */
import type { World } from "../../src/core/world.js";
import type { GameEventNotification } from "../../src/server/world-server.js";
import { DailyHistoryArchive, type HistoryDayEntry } from "../../src/server/daily-history.js";
import {
  AnimalGenome,
  AnimalInfo,
  AnimalLifecycle,
  AnimalState,
  Emotions,
  ResidentDirective,
  ResidentEconomy,
  ResidentFamily,
  ResidentGenome,
  ResidentHealth,
  ResidentInfo,
  ResidentLifecycle,
  ResidentMemory,
  ResidentNeeds,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownConstruction,
  TownCrops,
  TownEconomy,
  TownForage,
  TownHazards,
  TownHealth,
  TownSecurity,
  TownStats,
  TownWeather,
  VisitorIndoor,
  VisitorInfo,
  type ResidentMemoryComponent,
  type ResidentRelationshipsComponent,
  type ResidentSkillsComponent,
  type TownHazardsComponent,
  type TownSecurityComponent,
  type TownStatsComponent,
} from "./components.js";
import {
  ACTIVITY_CODES,
  EMOTION_KEYS,
  FORAGE_BIOMES,
  GOOD_DEFS,
  GOOD_IDS,
  RESIDENT_GENE_LOCI,
  RESIDENT_ROLES,
  SKILL_IDS,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  weekdayForDay,
  type ActivityCode,
  type AgeGroup,
  type AnimalAgeClass,
  type BrainMode,
  type EmotionKey,
  type ForageBiome,
  type GoalCode,
  type HazardKind,
  type GoodId,
  type ResidentGeneLocus,
  type ResidentRole,
  type ResidentSex,
  type Season,
  type TownPhase,
  type WeatherKind,
} from "./content.js";
import { defaultTownStats, getWorldEntity } from "./helpers.js";
import { ageClassFor } from "./lifecycle.js";
import { classifyRelationship, RELATIONSHIP_MAX_EDGES } from "./relationships.js";
import { MEMORY_MAX_ENTRIES } from "./memory.js";
import { expressResidentGenome } from "./genetics.js";
import { rolePrimarySkillFor, skillLevel, topSkills } from "./skills.js";
import { summarizeTownInteriors } from "./interiors.js";
import { summarizeTownInteraction } from "./interaction.js";
import { auditTownMoney } from "./economy.js";
import { applyTownMapDelta, buildTownMapPayload, type TownMap } from "./map.js";
import { applyConstructionToMap } from "./construction.js";

export const TOWN_HISTORY_VERSION = 1;
export const TOWN_HISTORY_GAME_ID = "town";

const NEED_KEYS = ["hunger", "thirst", "energy", "social", "hygiene"] as const;
const WILD_SPECIES = ["deer", "rabbit", "fox", "wolf", "bird"] as const;
const DOMESTIC_SPECIES = ["dog", "cat", "cow", "sheep", "chicken", "horse"] as const;

const MAX_PENDING_EVENTS = 4096;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function formatMinuteOfDay(minuteOfDay: number): string {
  const total = ((Math.floor(minuteOfDay) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Default history sample cadence: roughly 120 samples per in-game day, never
 * faster than every 120 ticks. For the 20 Hz real-time day (1,728,000 ticks)
 * that is one sample every ~12 real minutes (~8 MB/day with the default 50
 * residents); for the legacy 2400-tick lab day it clamps to every 120 ticks
 * (20 samples/day).
 */
export function defaultTownHistorySampleEvery(ticksPerDay: number): number {
  if (!Number.isFinite(ticksPerDay) || ticksPerDay <= 0) return 120;
  return Math.max(120, Math.ceil(ticksPerDay / 120));
}

// ---------------------------------------------------------------------------
// Event mapping
// ---------------------------------------------------------------------------

export type TownHistoryEventCategory =
  | "life"
  | "daily"
  | "economy"
  | "health"
  | "safety"
  | "environment"
  | "chat"
  | "work"
  | "construction"
  | "other";

export interface TownHistoryEventRecord {
  type: "event";
  tick: number;
  day: number;
  minuteOfDay: number;
  timeOfDay: string;
  name: string;
  kind: string;
  category: TownHistoryEventCategory;
  text: string;
  data: Record<string, unknown>;
}

const EVENT_KIND_CATEGORY: Readonly<Record<string, TownHistoryEventCategory>> = {
  birth: "life",
  death: "life",
  marriage: "life",
  pregnancy: "life",
  // lifecycle/social events
  adolescence: "life",
  // daily life
  meal: "daily",
  meal_venue: "daily",
  social: "daily",
  relationship: "daily",
  shelter: "daily",
  housing: "economy",
  // economy
  wage: "economy",
  trade: "economy",
  purchase: "economy",
  production: "economy",
  harvest: "economy",
  price: "economy",
  // health
  illness: "health",
  clinic: "health",
  exposure: "health",
  // safety
  incident: "safety",
  security: "safety",
  hunt: "safety",
  // environment
  hazard: "environment",
  weather: "environment",
  season: "environment",
  // work
  work: "work",
  // construction
  construction: "construction",
};

const WEATHER_ZH: Readonly<Record<string, string>> = {
  clear: "晴",
  overcast: "阴",
  rain: "小雨",
  storm: "暴雨",
};

const SEASON_ZH: Readonly<Record<string, string>> = {
  spring: "春季",
  summer: "夏季",
  autumn: "秋季",
  winter: "冬季",
};

const WORK_ACTION_ZH: Readonly<Record<string, string>> = {
  forage: "采集",
  fish: "捕鱼",
  cancel: "取消",
  work: "劳作",
};

const WORK_PHASE_ZH: Readonly<Record<string, string>> = {
  started: "开始",
  completed: "完成",
  failed: "失败",
  cancelled: "取消",
  rejected: "被拒绝",
};

export function categorizeTownHistoryEvent(
  name: string,
  kind: string,
): TownHistoryEventCategory {
  if (name === "chat") return "chat";
  if (name === "work") return "work";
  if (name === "town-weather" || name === "town-hazard" || name === "town-season") {
    return "environment";
  }
  return EVENT_KIND_CATEGORY[kind] ?? "other";
}

/**
 * Convert a broadcast `WorldServer` event notification into a replayable
 * history event record. Returns null for session-scoped events and for the
 * high-frequency pure clock events (`town-day`, `town-phase`) that are already
 * represented by the per-day directory / samples.
 */
export function buildTownHistoryEvent(
  notification: GameEventNotification,
  ticksPerDay: number,
): TownHistoryEventRecord | null {
  if (notification.scope !== "broadcast") return null;
  const name = notification.name;
  if (name === "town-day" || name === "town-phase") return null;
  const payload = isPlainObject(notification.payload) ? notification.payload : {};
  const tick = Number.isFinite(notification.tick) ? Math.max(0, Math.trunc(notification.tick)) : 0;
  const day = Math.floor(tick / ticksPerDay) + 1;
  const minuteOfDay = Math.floor(
    (((tick % ticksPerDay) + ticksPerDay) % ticksPerDay) * 1440 / ticksPerDay,
  );
  const base = {
    type: "event" as const,
    tick,
    day,
    minuteOfDay,
    timeOfDay: formatMinuteOfDay(minuteOfDay),
  };

  if (name === "mapDelta") {
    return {
      ...base,
      name,
      kind: "construction",
      category: "construction",
      text: "地图更新",
      data: { ...payload },
    };
  }

  if (name === "town-event") {
    const kind = typeof payload.kind === "string" && payload.kind.length > 0 ? payload.kind : "event";
    const text = typeof payload.text === "string" ? payload.text : "";
    const { kind: _kind, text: _text, tick: _tick, ...rest } = payload;
    return {
      ...base,
      name,
      kind,
      category: categorizeTownHistoryEvent(name, kind),
      text,
      data: rest,
    };
  }

  if (name === "town-weather") {
    const kind = typeof payload.kind === "string" ? payload.kind : "clear";
    const label = WEATHER_ZH[kind] ?? kind;
    return {
      ...base,
      name,
      kind,
      category: "environment",
      text: `天气转为${label}`,
      data: { ...payload },
    };
  }

  if (name === "town-hazard") {
    const action = typeof payload.action === "string" ? payload.action : "";
    const kind = typeof payload.kind === "string" ? payload.kind : "hazard";
    const label = typeof payload.label === "string" ? payload.label : kind;
    const severity = payload.severity;
    const startDay = payload.startDay;
    const endDay = payload.endDay;
    const verb = action === "start" ? "开始" : action === "end" ? "结束" : action;
    const text = `灾害${verb}：${label}` +
      (severity !== undefined ? `（强度 ${String(severity)}` : "（") +
      (startDay !== undefined && endDay !== undefined
        ? `，第 ${String(startDay)}-${String(endDay)} 天）`
        : "）");
    return {
      ...base,
      name,
      kind,
      category: "environment",
      text,
      data: { ...payload },
    };
  }

  if (name === "town-season") {
    const season = typeof payload.season === "string" ? payload.season : "";
    const seasonLabel = SEASON_ZH[season] ?? season;
    const year = payload.year;
    const dayOfSeason = payload.dayOfSeason;
    const text = `季节更替：${seasonLabel}` +
      (year !== undefined ? ` · 第 ${String(year)} 年` : "") +
      (dayOfSeason !== undefined ? ` 第 ${String(dayOfSeason)} 天` : "");
    return {
      ...base,
      name,
      kind: "season",
      category: "environment",
      text,
      data: { ...payload },
    };
  }

  if (name === "chat") {
    const from = typeof payload.from === "string" && payload.from.length > 0 ? payload.from : "访客";
    const text = typeof payload.text === "string" ? payload.text : "";
    return {
      ...base,
      name,
      kind: "chat",
      category: "chat",
      text: `${from}：${text}`,
      data: { ...payload },
    };
  }

  if (name === "work") {
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    const action = typeof payload.action === "string" ? payload.action : "work";
    const actor = typeof payload.actorName === "string" && payload.actorName.length > 0
      ? payload.actorName
      : "访客";
    const phaseLabel = WORK_PHASE_ZH[phase] ?? phase;
    const actionLabel = WORK_ACTION_ZH[action] ?? action;
    const code = typeof payload.code === "string" && phase !== "started" && phase !== "completed"
      ? `（${payload.code}）`
      : "";
    return {
      ...base,
      name,
      kind: "work",
      category: "work",
      text: `${actor} ${actionLabel}${phaseLabel}${code}`,
      data: { ...payload },
    };
  }

  // Unknown broadcast event: keep it as a generic record with a readable text.
  const kind = typeof payload.kind === "string" && payload.kind.length > 0 ? payload.kind : name;
  const text = typeof payload.text === "string" ? payload.text : name;
  return {
    ...base,
    name,
    kind,
    category: categorizeTownHistoryEvent(name, kind),
    text,
    data: { ...payload },
  };
}

// ---------------------------------------------------------------------------
// Meta + sample builders
// ---------------------------------------------------------------------------

export interface TownHistoryConfig {
  residentCount: number;
  wildlifeCount: number;
  domesticCount: number;
}

export interface TownHistoryMetaInput {
  worldId: string;
  seed: number;
  config: TownHistoryConfig;
  tickRate: number;
  ticksPerDay: number;
  sampleEveryTicks: number;
  map: TownMap;
  day: number;
  recordedAt?: number;
}

export function buildTownHistoryMeta(input: TownHistoryMetaInput): Record<string, unknown> {
  return {
    type: "meta",
    version: TOWN_HISTORY_VERSION,
    gameId: TOWN_HISTORY_GAME_ID,
    worldId: input.worldId,
    seed: input.seed,
    config: {
      residentCount: input.config.residentCount,
      wildlifeCount: input.config.wildlifeCount,
      domesticCount: input.config.domesticCount,
    },
    tickRate: input.tickRate,
    ticksPerDay: input.ticksPerDay,
    sampleEveryTicks: input.sampleEveryTicks,
    recordedAt: input.recordedAt ?? Date.now(),
    days: 1,
    day: input.day,
    history: { daily: true, day: input.day, version: TOWN_HISTORY_VERSION },
    map: buildTownMapPayload(input.map),
  };
}

export interface TownResidentHistorySample {
  id: string;
  name: string;
  role: ResidentRole;
  ageGroup: AgeGroup;
  sex: ResidentSex;
  ageDays: number;
  generation: number;
  spouseId: string | null;
  childrenCount: number;
  activity: ActivityCode;
  goal: GoalCode;
  brain: BrainMode;
  placeId: string | null;
  indoor: boolean;
  needs: { hunger: number; thirst: number; energy: number; social: number; hygiene: number };
  emotions: { fear: number; joy: number; anger: number; sadness: number; disgust: number };
  memoryCount: number;
  relationshipCount: number;
  friendCount: number;
  rivalCount: number;
  avgAffection: number;
  avgTrust: number;
  topSkill: { id: string; level: number } | null;
  roleSkill: number;
  socialSkill: number;
  wallet: number;
  health: number;
  immunity: number;
  illnessKind: string | null;
  illnessSeverity: number;
  illnessTreated: boolean;
  symptomatic: boolean;
  x: number;
  y: number;
}

export interface TownAnimalHistorySample {
  id: string;
  species: string;
  wild: boolean;
  x: number;
  y: number;
  ageClass: AnimalAgeClass;
  generation: number;
  behavior: string;
}

export interface TownVisitorHistorySample {
  id: string;
  name: string;
  x: number;
  y: number;
  indoor: boolean;
}

export interface TownHistorySample {
  type: "sample";
  sampleIndex: number;
  tick: number;
  day: number;
  minuteOfDay: number;
  timeOfDay: string;
  phase: TownPhase;
  weekday: number;
  weather: WeatherKind;
  season: Season;
  year: number;
  dayOfSeason: number;
  temperature: number;
  temperatureBand: string;
  hazard: { kind: HazardKind; severity: number; startDay: number; endDay: number } | null;
  healthAvg: number;
  sickCount: number;
  securityLevel: number;
  activeIncidentKind: string | null;
  environment: Record<string, unknown>;
  health: Record<string, unknown>;
  security: Record<string, unknown>;
  counts: Record<string, number>;
  animalCounts: Record<string, unknown>;
  activityCounts: Record<ActivityCode, number>;
  brainCounts: { bt: number; ai: number };
  aiDirectives: number;
  needsAvg: Record<string, number>;
  emotionsAvg: Record<string, number>;
  entityTotal: number;
  stats: TownStatsComponent;
  forage: Record<string, unknown>;
  residentTemperamentAvg: Record<string, number>;
  residentLifecycle: Record<string, unknown>;
  society: Record<string, unknown>;
  economy: Record<string, unknown>;
  interiors: Record<string, unknown> | null;
  interaction: Record<string, unknown>;
  residents: TownResidentHistorySample[];
  animals: TownAnimalHistorySample[];
  visitors: TownVisitorHistorySample[];
}

function emptyActivityCounts(): Record<ActivityCode, number> {
  const out = {} as Record<ActivityCode, number>;
  for (const code of ACTIVITY_CODES) out[code] = 0;
  return out;
}

function emptyNeeds(): { hunger: number; thirst: number; energy: number; social: number; hygiene: number } {
  return { hunger: 0, thirst: 0, energy: 0, social: 0, hygiene: 0 };
}

function emptyEmotions(): { fear: number; joy: number; anger: number; sadness: number; disgust: number } {
  return { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
}

function cloneIncidentView(
  incident: NonNullable<TownSecurityComponent["activeIncident"]> | null | undefined,
): Record<string, unknown> | null {
  if (incident === null || incident === undefined) return null;
  return {
    id: incident.id,
    kind: incident.kind,
    day: incident.day,
    placeId: incident.placeId,
    severity: incident.severity,
    status: incident.status,
    victimId: incident.victimId,
    otherId: incident.otherId,
    responderId: incident.responderId,
    reportedTick: incident.reportedTick,
    resolveTick: incident.resolveTick,
    resolvedTick: incident.resolvedTick,
    lossCoins: incident.lossCoins,
    injuryHealthLoss: incident.injuryHealthLoss,
  };
}

function emptyWalletSummary(): Record<string, number> {
  return { total: 0, avg: 0, median: 0, min: 0, max: 0, zero: 0 };
}

function buildEconomySnapshot(
  world: World,
  worldEid: number,
  stats: TownStatsComponent,
): Record<string, unknown> {
  const economy = world.getComponent(worldEid, TownEconomy);
  const audit = auditTownMoney(world);
  const wallets: number[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const econ = world.getComponent(eid, ResidentEconomy);
    if (econ !== undefined && Number.isFinite(econ.wallet)) {
      wallets.push(Math.max(0, Math.trunc(econ.wallet)));
    }
  }
  wallets.sort((a, b) => a - b);
  const count = wallets.length;
  const total = wallets.reduce((sum, value) => sum + value, 0);
  const walletSummary = emptyWalletSummary();
  walletSummary.total = total;
  walletSummary.avg = count > 0 ? roundTo(total / count, 2) : 0;
  walletSummary.median = count > 0
    ? (count % 2 === 1
        ? wallets[Math.floor(count / 2)]!
        : roundTo((wallets[count / 2 - 1]! + wallets[count / 2]!) / 2, 2))
    : 0;
  walletSummary.min = count > 0 ? wallets[0]! : 0;
  walletSummary.max = count > 0 ? wallets[count - 1]! : 0;
  walletSummary.zero = wallets.filter((value) => value === 0).length;

  const prices: Record<string, number> = {};
  const stocks: Record<string, number> = {};
  let priceRatioSum = 0;
  let householdsFood = 0;
  for (const good of GOOD_IDS) {
    const def = GOOD_DEFS[good];
    const price = economy?.prices?.[good];
    const safePrice = typeof price === "number" && Number.isFinite(price) ? price : def.basePrice;
    prices[good] = safePrice;
    priceRatioSum += safePrice / def.basePrice;
    let stock = economy?.market?.stock?.[good] ?? 0;
    if (economy !== undefined) {
      for (const wp of Object.values(economy.workplaces ?? {})) {
        stock += wp.stock?.[good] ?? 0;
      }
      for (const household of Object.values(economy.households ?? {})) {
        const qty = household.stock?.[good] ?? 0;
        if (def.food) householdsFood += qty;
        stock += qty;
      }
    }
    stocks[good] = stock;
  }

  const cropsComponent = world.getComponent(worldEid, TownCrops);
  let plots = 0;
  let growing = 0;
  let ripe = 0;
  let fallow = 0;
  let growthSum = 0;
  let healthSum = 0;
  const byCrop: Record<string, number> = { wheat: 0, vegetables: 0 };
  for (const plot of cropsComponent?.plots ?? []) {
    plots += 1;
    if (plot.stage === "growing") growing += 1;
    else if (plot.stage === "ripe") ripe += 1;
    else fallow += 1;
    if (plot.crop !== null) byCrop[plot.crop] = (byCrop[plot.crop] ?? 0) + 1;
    growthSum += plot.growth;
    healthSum += plot.health;
  }

  return {
    moneySupply: audit !== null ? audit.townMoney : (stats.moneySupply ?? 0),
    totalMoney: audit !== null ? audit.total : null,
    initialMoney: audit !== null ? audit.initialMoney : (economy?.initialMoney ?? null),
    conserved: audit !== null ? audit.conserved : null,
    accounts: audit !== null
      ? {
          residents: audit.residents,
          visitors: audit.visitors,
          market: audit.market,
          workplaces: audit.workplaces,
          treasury: audit.treasury,
          external: audit.external,
        }
      : null,
    wallets: walletSummary,
    prices,
    priceIndex: GOOD_IDS.length > 0 ? roundTo(priceRatioSum / GOOD_IDS.length, 4) : 1,
    stocks,
    householdsFood,
    crops: {
      plots,
      growing,
      ripe,
      fallow,
      byCrop,
      avgGrowth: plots > 0 ? roundTo(growthSum / plots, 2) : 0,
      avgHealth: plots > 0 ? roundTo(healthSum / plots, 2) : 0,
    },
  };
}

function buildForageSummary(world: World, worldEid: number): Record<string, unknown> {
  const forage = world.getComponent(worldEid, TownForage);
  const pools: Record<string, { biomass: number; capacity: number }> = {};
  let totalBiomass = 0;
  let totalCapacity = 0;
  for (const biome of FORAGE_BIOMES as readonly ForageBiome[]) {
    const raw = forage?.biomes?.[biome];
    const biomass = raw !== undefined && Number.isFinite(raw.biomass) ? roundTo(raw.biomass, 3) : 0;
    const capacity = raw !== undefined && Number.isFinite(raw.capacity) ? roundTo(raw.capacity, 3) : 0;
    pools[biome] = { biomass, capacity };
    totalBiomass += biomass;
    totalCapacity += capacity;
  }
  return {
    totalBiomass: roundTo(totalBiomass, 3),
    totalCapacity: roundTo(totalCapacity, 3),
    pools,
  };
}

/** Capture one live-history sample from the current town world state. */
export function captureTownHistorySample(
  world: World,
  tick: number,
  sampleIndex: number,
  ticksPerDay: number = TOWN_TICKS_PER_DAY,
): TownHistorySample {
  const worldEid = getWorldEntity(world);
  const clockComponent = world.getComponent(worldEid, TownClock);
  const clock = clockComponent ?? clockForTick(tick);
  const weather: WeatherKind = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const statsComponent = world.getComponent(worldEid, TownStats) ?? defaultTownStats({
    residents: 0,
    wildlife: 0,
    domestic: 0,
  });

  const activityCounts = emptyActivityCounts();
  const brainCounts = { bt: 0, ai: 0 };
  let aiDirectives = 0;
  const needsSums = emptyNeeds();
  const emotionSums = emptyEmotions();
  const residents: TownResidentHistorySample[] = [];

  const ageGroups: Record<AgeGroup, number> = { child: 0, teen: 0, adult: 0, elder: 0 };
  const sex: { male: number; female: number } = { male: 0, female: 0 };
  const households = new Set<string>();
  let marriedResidents = 0;
  let pregnancies = 0;
  const occupations: Record<string, number> = {};
  for (const role of RESIDENT_ROLES) occupations[role] = 0;
  let genMin = Infinity;
  let genMax = -Infinity;
  let genSum = 0;
  let genCount = 0;
  const genCounts: Record<string, number> = {};

  let memoryTotal = 0;
  let memoryMax = 0;
  let memoryImportanceSum = 0;
  const memoryKinds: Record<string, number> = {};
  let relEdges = 0;
  let relMax = 0;
  let relFriends = 0;
  let relCloseFriends = 0;
  let relRivals = 0;
  let sumAffection = 0;
  let sumTrust = 0;
  let sumFamiliarity = 0;
  let sumConflict = 0;
  let edgeCount = 0;
  const skillSums: Record<string, number> = {};
  let skillMax = 0;
  let roleSkillSum = 0;
  let roleSkillCount = 0;
  let socialSum = 0;
  let learningSum = 0;

  const temperamentSum: Record<string, number> = {};
  const temperamentCount: Record<string, number> = {};
  for (const locus of RESIDENT_GENE_LOCI) {
    temperamentSum[locus] = 0;
    temperamentCount[locus] = 0;
  }

  const residentEids = world.query(ResidentInfo);
  for (const eid of residentEids) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    const state = world.getComponent(eid, ResidentState);
    const needs = world.getComponent(eid, ResidentNeeds);
    const transform = world.getTransform(eid);
    const lifecycle = world.getComponent(eid, ResidentLifecycle);
    const family = world.getComponent(eid, ResidentFamily);
    const genome = world.getComponent(eid, ResidentGenome);
    const emotions = world.getComponent(eid, Emotions);
    const economy = world.getComponent(eid, ResidentEconomy);
    const health = world.getComponent(eid, ResidentHealth);
    const memory = world.getComponent(eid, ResidentMemory);
    const relationships = world.getComponent(eid, ResidentRelationships);
    const skills = world.getComponent(eid, ResidentSkills);

    ageGroups[info.ageGroup] += 1;
    households.add(info.homeId);
    occupations[info.role] = (occupations[info.role] ?? 0) + 1;
    if (lifecycle !== undefined) {
      sex[lifecycle.sex] += 1;
      if (lifecycle.pregnancy !== null) pregnancies += 1;
    }
    if (family !== undefined && family.spouseId !== null) marriedResidents += 1;

    let generation = 0;
    if (genome !== undefined) {
      generation = genome.generation;
      genCount += 1;
      genSum += generation;
      if (generation < genMin) genMin = generation;
      if (generation > genMax) genMax = generation;
      const key = String(generation);
      genCounts[key] = (genCounts[key] ?? 0) + 1;
      const temperament = expressResidentGenome(genome);
      for (const locus of RESIDENT_GENE_LOCI as readonly ResidentGeneLocus[]) {
        const value = temperament[locus];
        if (typeof value === "number" && Number.isFinite(value)) {
          temperamentSum[locus] = (temperamentSum[locus] ?? 0) + value;
          temperamentCount[locus] = (temperamentCount[locus] ?? 0) + 1;
        }
      }
    }

    const activity: ActivityCode = state?.activity ?? "wandering";
    const goal: GoalCode = state?.goal ?? "wander";
    const brain: BrainMode = state?.brain ?? "bt";
    const placeId = state?.placeId ?? null;
    const indoor = state?.indoor ?? false;
    activityCounts[activity] = (activityCounts[activity] ?? 0) + 1;
    brainCounts[brain] += 1;
    if (world.hasComponent(eid, ResidentDirective)) aiDirectives += 1;

    const needsRow = needs !== undefined
      ? {
          hunger: needs.hunger,
          thirst: needs.thirst,
          energy: needs.energy,
          social: needs.social,
          hygiene: needs.hygiene,
        }
      : emptyNeeds();
    for (const key of NEED_KEYS) needsSums[key] += needsRow[key];

    const emo = emotions !== undefined
      ? {
          fear: emotions.fear,
          joy: emotions.joy,
          anger: emotions.anger,
          sadness: emotions.sadness,
          disgust: emotions.disgust,
        }
      : emptyEmotions();
    for (const key of EMOTION_KEYS as readonly EmotionKey[]) emotionSums[key] += emo[key];

    const memoryCount = memory?.memories.length ?? 0;
    memoryTotal += memoryCount;
    if (memoryCount > memoryMax) memoryMax = memoryCount;
    for (const entry of memory?.memories ?? []) {
      memoryImportanceSum += entry.importance;
      memoryKinds[entry.kind] = (memoryKinds[entry.kind] ?? 0) + 1;
    }

    const edges = relationships?.edges ?? [];
    relEdges += edges.length;
    if (edges.length > relMax) relMax = edges.length;
    let friendCount = 0;
    let rivalCount = 0;
    let affectionSum = 0;
    let trustSum = 0;
    for (const edge of edges) {
      const kind = classifyRelationship(edge);
      if (kind === "friend" || kind === "close_friend") {
        relFriends += 1;
        friendCount += 1;
      }
      if (kind === "close_friend") relCloseFriends += 1;
      if (kind === "rival") {
        relRivals += 1;
        rivalCount += 1;
      }
      sumAffection += edge.affection;
      sumTrust += edge.trust;
      sumFamiliarity += edge.familiarity;
      sumConflict += edge.conflict;
      edgeCount += 1;
      affectionSum += edge.affection;
      trustSum += edge.trust;
    }

    for (const id of SKILL_IDS) {
      const level = skillLevel(skills, id);
      skillSums[id] = (skillSums[id] ?? 0) + level;
      if (level > skillMax) skillMax = level;
    }
    const socialSkill = skillLevel(skills, "social");
    const learningSkill = skillLevel(skills, "learning");
    socialSum += socialSkill;
    learningSum += learningSkill;
    const rolePrimary = rolePrimarySkillFor(info.role);
    const roleSkill = rolePrimary !== null ? skillLevel(skills, rolePrimary) : 0;
    if (rolePrimary !== null) {
      roleSkillSum += roleSkill;
      roleSkillCount += 1;
    }
    const residentTopSkill = topSkills(skills, 1)[0] ?? null;

    const residentIllness = health?.illness ?? null;
    const residentSymptomatic = residentIllness !== null &&
      clock.day >= residentIllness.symptomDay &&
      clock.day <= residentIllness.endDay;
    const wallet = Math.max(0, Math.trunc(economy?.wallet ?? 0));

    residents.push({
      id: info.id,
      name: info.name,
      role: info.role,
      ageGroup: info.ageGroup,
      sex: lifecycle?.sex ?? "female",
      ageDays: lifecycle !== undefined ? Math.floor(lifecycle.ageTicks / ticksPerDay) : 0,
      generation,
      spouseId: family?.spouseId ?? null,
      childrenCount: family?.childrenIds.length ?? 0,
      activity,
      goal,
      brain,
      placeId,
      indoor,
      needs: needsRow,
      emotions: emo,
      memoryCount,
      relationshipCount: edges.length,
      friendCount,
      rivalCount,
      avgAffection: edges.length > 0 ? roundTo(affectionSum / edges.length, 2) : 0,
      avgTrust: edges.length > 0 ? roundTo(trustSum / edges.length, 2) : 0,
      topSkill: residentTopSkill !== null
        ? { id: residentTopSkill.id, level: residentTopSkill.level }
        : null,
      roleSkill,
      socialSkill,
      wallet,
      health: health?.health ?? 100,
      immunity: health?.immunity ?? 45,
      illnessKind: residentIllness?.kind ?? null,
      illnessSeverity: residentIllness?.severity ?? 0,
      illnessTreated: residentIllness?.treated ?? false,
      symptomatic: residentSymptomatic,
      x: roundTo(transform?.x ?? 0, 2),
      y: roundTo(transform?.y ?? 0, 2),
    });
  }

  // --- animals -----------------------------------------------------------
  const wildBySpecies: Record<string, number> = {};
  for (const species of WILD_SPECIES) wildBySpecies[species] = 0;
  const domesticBySpecies: Record<string, number> = {};
  for (const species of DOMESTIC_SPECIES) domesticBySpecies[species] = 0;
  const ageClasses: Record<string, number> = { juvenile: 0, adult: 0, elder: 0 };
  const animals: TownAnimalHistorySample[] = [];
  let wildlifeCount = 0;
  let domesticCount = 0;
  let animalGenMin = Infinity;
  let animalGenMax = -Infinity;
  let animalGenSum = 0;
  let animalGenCount = 0;
  const animalGenCounts: Record<string, number> = {};
  for (const eid of world.query(AnimalInfo)) {
    const info = world.getComponent(eid, AnimalInfo);
    if (info === undefined) continue;
    if (info.wild) {
      wildlifeCount += 1;
      wildBySpecies[info.species] = (wildBySpecies[info.species] ?? 0) + 1;
    } else {
      domesticCount += 1;
      domesticBySpecies[info.species] = (domesticBySpecies[info.species] ?? 0) + 1;
    }
    const genome = world.getComponent(eid, AnimalGenome);
    const lifecycle = world.getComponent(eid, AnimalLifecycle);
    const animalState = world.getComponent(eid, AnimalState);
    const transform = world.getTransform(eid);
    const ageClass: AnimalAgeClass = lifecycle !== undefined ? ageClassFor(lifecycle) : "adult";
    ageClasses[ageClass] = (ageClasses[ageClass] ?? 0) + 1;
    let generation = 0;
    if (genome !== undefined) {
      generation = genome.generation;
      animalGenCount += 1;
      animalGenSum += generation;
      if (generation < animalGenMin) animalGenMin = generation;
      if (generation > animalGenMax) animalGenMax = generation;
      const key = String(generation);
      animalGenCounts[key] = (animalGenCounts[key] ?? 0) + 1;
    }
    animals.push({
      id: `a${eid}`,
      species: info.species,
      wild: info.wild,
      x: roundTo(transform?.x ?? 0, 2),
      y: roundTo(transform?.y ?? 0, 2),
      ageClass,
      generation,
      behavior: animalState?.behavior ?? "wander",
    });
  }
  const totalAnimals = wildlifeCount + domesticCount;
  const animalCounts = {
    total: totalAnimals,
    wildlife: wildlifeCount,
    domestic: domesticCount,
    wildBySpecies,
    domesticBySpecies,
    ageClasses,
    generations: {
      min: animalGenCount > 0 ? animalGenMin : 0,
      max: animalGenCount > 0 ? animalGenMax : 0,
      mean: animalGenCount > 0 ? roundTo(animalGenSum / animalGenCount, 3) : 0,
      maxGeneration: statsComponent.maxGeneration ?? 0,
      counts: animalGenCounts,
    },
  };

  // --- visitors ----------------------------------------------------------
  const visitors: TownVisitorHistorySample[] = [];
  for (const eid of world.query(VisitorInfo)) {
    const info = world.getComponent(eid, VisitorInfo);
    const transform = world.getTransform(eid);
    if (transform === undefined) continue;
    visitors.push({
      id: `v${eid}`,
      name: info?.name ?? `visitor-${eid}`,
      x: roundTo(transform.x, 2),
      y: roundTo(transform.y, 2),
      indoor: world.hasComponent(eid, VisitorIndoor),
    });
  }

  // --- counts ------------------------------------------------------------
  const counts: Record<string, number> = {};
  for (const eid of world.entityIds()) {
    const kind = world.getKind(eid);
    if (kind === undefined) continue;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }

  const residentCount = residents.length;
  const needsAvg = emptyNeeds();
  if (residentCount > 0) {
    for (const key of NEED_KEYS) needsAvg[key] = roundTo(needsSums[key] / residentCount, 2);
  }
  const emotionsAvg = emptyEmotions();
  if (residentCount > 0) {
    for (const key of EMOTION_KEYS as readonly EmotionKey[]) {
      emotionsAvg[key] = roundTo(emotionSums[key] / residentCount, 2);
    }
  }

  const residentTemperamentAvg: Record<string, number> = {};
  for (const locus of RESIDENT_GENE_LOCI) {
    const count = temperamentCount[locus] ?? 0;
    residentTemperamentAvg[locus] = count > 0 ? roundTo(temperamentSum[locus]! / count, 4) : 0;
  }

  const skillAverages: Record<string, number> = {};
  for (const id of SKILL_IDS) {
    skillAverages[id] = residentCount > 0 ? roundTo((skillSums[id] ?? 0) / residentCount, 2) : 0;
  }
  const sortedTopSkills = Object.keys(skillAverages)
    .map((id) => ({ id, avg: skillAverages[id]! }))
    .sort((a, b) => b.avg - a.avg || a.id.localeCompare(b.id))
    .slice(0, 5);

  // --- environment / health / security ----------------------------------
  const hazardsComponent: TownHazardsComponent | undefined = world.getComponent(worldEid, TownHazards);
  const hazard = hazardsComponent?.activeHazard !== null && hazardsComponent?.activeHazard !== undefined
    ? {
        kind: hazardsComponent.activeHazard.kind,
        severity: hazardsComponent.activeHazard.severity,
        startDay: hazardsComponent.activeHazard.startDay,
        endDay: hazardsComponent.activeHazard.endDay,
      }
    : null;
  const environment = {
    season: hazardsComponent?.season ?? "spring",
    year: hazardsComponent?.year ?? 1,
    dayOfSeason: hazardsComponent?.dayOfSeason ?? 1,
    temperature: hazardsComponent?.temperature ?? 16,
    temperatureBand: hazardsComponent?.temperatureBand ?? "mild",
    hazard,
    hazardsStarted: statsComponent.hazards ?? 0,
    hazardDays: statsComponent.hazardDays ?? 0,
  };

  let healthCount = 0;
  let healthSum = 0;
  let healthMin = Infinity;
  let healthMax = -Infinity;
  let immunitySum = 0;
  let sick = 0;
  let symptomatic = 0;
  let incubating = 0;
  for (const eid of world.query(ResidentHealth)) {
    const h = world.getComponent(eid, ResidentHealth);
    if (h === undefined) continue;
    healthCount += 1;
    healthSum += h.health;
    immunitySum += h.immunity;
    if (h.health < healthMin) healthMin = h.health;
    if (h.health > healthMax) healthMax = h.health;
    if (h.illness !== null) {
      sick += 1;
      if (clock.day >= h.illness.symptomDay && clock.day <= h.illness.endDay) symptomatic += 1;
      else if (clock.day < h.illness.symptomDay) incubating += 1;
    }
  }
  const health = {
    avgHealth: healthCount > 0 ? roundTo(healthSum / healthCount, 2) : 0,
    minHealth: healthCount > 0 ? healthMin : 0,
    maxHealth: healthCount > 0 ? healthMax : 0,
    avgImmunity: healthCount > 0 ? roundTo(immunitySum / healthCount, 2) : 0,
    sick,
    symptomatic,
    incubating,
    illnesses: statsComponent.illnesses ?? 0,
    recoveries: statsComponent.recoveries ?? 0,
    illnessDeaths: statsComponent.illnessDeaths ?? 0,
    clinicVisits: statsComponent.clinicVisits ?? 0,
  };

  const securityComponent = world.getComponent(worldEid, TownSecurity);
  const security = {
    level: securityComponent?.securityLevel ?? 70,
    activeIncident: cloneIncidentView(securityComponent?.activeIncident),
    lastIncident: cloneIncidentView(securityComponent?.lastIncident),
    lastIncidentDay: securityComponent?.lastIncidentDay ?? 0,
    cooldownUntilDay: securityComponent?.cooldownUntilDay ?? 0,
    patrols: securityComponent?.patrols ?? 0,
    incidents: statsComponent.incidents ?? 0,
    resolved: statsComponent.incidentsResolved ?? 0,
    prevented: statsComponent.incidentsPrevented ?? 0,
  };

  // --- society / lifecycle / economy ------------------------------------
  const stats = { ...statsComponent };
  const residentLifecycle = {
    population: residentCount,
    ageGroups,
    sex,
    generations: {
      min: genCount > 0 ? genMin : 0,
      max: genCount > 0 ? genMax : 0,
      mean: genCount > 0 ? roundTo(genSum / genCount, 3) : 0,
      maxGeneration: stats.residentMaxGeneration ?? 0,
      counts: genCounts,
    },
    households: households.size,
    couples: Math.floor(marriedResidents / 2),
    pregnancies,
    occupations,
  };
  const society = {
    memories: {
      total: memoryTotal,
      avgPerResident: residentCount > 0 ? roundTo(memoryTotal / residentCount, 2) : 0,
      maxPerResident: memoryMax,
      capacity: MEMORY_MAX_ENTRIES,
      avgImportance: memoryTotal > 0 ? roundTo(memoryImportanceSum / memoryTotal, 2) : 0,
      kinds: memoryKinds,
    },
    relationships: {
      edges: relEdges,
      avgPerResident: residentCount > 0 ? roundTo(relEdges / residentCount, 2) : 0,
      maxPerResident: relMax,
      maxEdges: RELATIONSHIP_MAX_EDGES,
      avgAffection: edgeCount > 0 ? roundTo(sumAffection / edgeCount, 2) : 0,
      avgTrust: edgeCount > 0 ? roundTo(sumTrust / edgeCount, 2) : 0,
      avgFamiliarity: edgeCount > 0 ? roundTo(sumFamiliarity / edgeCount, 2) : 0,
      avgConflict: edgeCount > 0 ? roundTo(sumConflict / edgeCount, 2) : 0,
      friends: relFriends,
      closeFriends: relCloseFriends,
      rivals: relRivals,
    },
    skills: {
      avgBySkill: skillAverages,
      topSkills: sortedTopSkills,
      avgRoleSkill: roleSkillCount > 0 ? roundTo(roleSkillSum / roleSkillCount, 2) : 0,
      avgSocial: residentCount > 0 ? roundTo(socialSum / residentCount, 2) : 0,
      avgLearning: residentCount > 0 ? roundTo(learningSum / residentCount, 2) : 0,
      maxLevel: skillMax,
    },
    stats: {
      memoriesRecorded: stats.memoriesRecorded ?? 0,
      memoriesForgotten: stats.memoriesForgotten ?? 0,
      friendshipsFormed: stats.friendshipsFormed ?? 0,
      conflicts: stats.conflicts ?? 0,
      skillLevelUps: stats.skillLevelUps ?? 0,
      relationshipEdgesFormed: stats.relationshipEdgesFormed ?? 0,
      relationshipEdgesPruned: stats.relationshipEdgesPruned ?? 0,
    },
  };

  const economy = buildEconomySnapshot(world, worldEid, stats);
  const interiors = summarizeTownInteriors(world);
  const interaction = summarizeTownInteraction(world);
  const forage = buildForageSummary(world, worldEid);
  const activeIncident = securityComponent?.activeIncident ?? null;

  return {
    type: "sample",
    sampleIndex,
    tick,
    day: clock.day,
    minuteOfDay: clock.minuteOfDay,
    timeOfDay: formatMinuteOfDay(clock.minuteOfDay),
    phase: clock.phase,
    weekday: clock.weekday,
    weather,
    season: environment.season as Season,
    year: environment.year,
    dayOfSeason: environment.dayOfSeason,
    temperature: environment.temperature,
    temperatureBand: environment.temperatureBand,
    hazard,
    healthAvg: health.avgHealth,
    sickCount: health.sick,
    securityLevel: security.level,
    activeIncidentKind: activeIncident?.kind ?? null,
    environment,
    health,
    security,
    counts,
    animalCounts,
    activityCounts,
    brainCounts,
    aiDirectives,
    needsAvg,
    emotionsAvg,
    entityTotal: world.entityCount(),
    stats,
    forage,
    residentTemperamentAvg,
    residentLifecycle,
    society,
    economy,
    interiors: interiors !== null ? { ...interiors } : null,
    interaction: { ...interaction },
    residents,
    animals,
    visitors,
  };
}

export interface TownHistoryRecorderOptions {
  /** Directory for this world's history (includes the worldId). */
  root: string;
  worldId: string;
  tickRate: number;
  ticksPerDay: number;
  sampleEveryTicks: number;
  map: TownMap;
  seed: number;
  config: TownHistoryConfig;
  retentionDays?: number;
  now?: () => number;
  onError?: (context: string, error: unknown) => void;
}

/**
 * Live recorder: buffers broadcast events from the `WorldServer` event tap and
 * flushes them (plus periodic samples) in `afterStep`. Handles day rollover by
 * closing the previous day directory and opening the next one with its own
 * meta + initial sample so every day file is independently replayable.
 */
export class TownHistoryRecorder {
  readonly root: string;
  readonly worldId: string;
  readonly ticksPerDay: number;
  readonly sampleEveryTicks: number;

  private readonly archive: DailyHistoryArchive;
  private readonly tickRate: number;
  private readonly seed: number;
  private readonly config: TownHistoryConfig;
  private readonly map: TownMap;
  private readonly baselineMap: TownMap;
  private lastConstructionSignature: string | null = null;
  private readonly onError: ((context: string, error: unknown) => void) | undefined;
  private readonly now: () => number;
  private pendingEvents: TownHistoryEventRecord[] = [];
  private currentDayValue: number | null = null;
  private sampleIndex = 0;
  private lastSampleTick = -Infinity;
  private lastSample: TownHistorySample | null = null;
  private closed = false;
  private rollbackWarned = false;
  private overflowWarned = false;

  constructor(options: TownHistoryRecorderOptions) {
    if (!Number.isInteger(options.sampleEveryTicks) || options.sampleEveryTicks < 1) {
      throw new Error(
        `TownHistoryRecorder: sampleEveryTicks must be a positive integer, got ${String(options.sampleEveryTicks)}`,
      );
    }
    if (!Number.isFinite(options.ticksPerDay) || options.ticksPerDay <= 0) {
      throw new Error("TownHistoryRecorder: ticksPerDay must be a finite number > 0");
    }
    this.root = options.root;
    this.worldId = options.worldId;
    this.ticksPerDay = options.ticksPerDay;
    this.sampleEveryTicks = options.sampleEveryTicks;
    this.tickRate = options.tickRate;
    this.seed = options.seed;
    this.config = { ...options.config };
    this.map = options.map;
    this.baselineMap = structuredClone(options.map);
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
    this.archive = new DailyHistoryArchive({
      root: options.root,
      worldId: options.worldId,
      gameId: TOWN_HISTORY_GAME_ID,
      ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
  }

  get archiveRef(): DailyHistoryArchive {
    return this.archive;
  }

  get currentDay(): number | null {
    return this.currentDayValue;
  }

  /** Event tap sink (call from `WorldServerOptions.onGameEvent`). */
  onGameEvent(notification: GameEventNotification): void {
    if (this.closed) return;
    if (notification.name === "mapDelta" && notification.scope === "broadcast") {
      if (notification.payload !== null && typeof notification.payload === "object") {
        applyTownMapDelta(this.map, notification.payload as Parameters<typeof applyTownMapDelta>[1]);
      }
    }
    const record = buildTownHistoryEvent(notification, this.ticksPerDay);
    if (record === null) return;
    if (this.pendingEvents.length >= MAX_PENDING_EVENTS) {
      if (!this.overflowWarned) {
        this.overflowWarned = true;
        this.report("eventOverflow", new Error(`dropped events past ${MAX_PENDING_EVENTS} pending`));
      }
      this.pendingEvents.shift();
    }
    this.pendingEvents.push(record);
  }

  /**
   * Keep the recorder's map copy in sync with persisted construction state
   * (restored snapshots, offline catch-up, missed deltas). Cheap when unchanged.
   */
  private syncConstructionFromWorld(world: World): void {
    const worldEid = getWorldEntity(world);
    const construction = world.getComponent(worldEid, TownConstruction);
    const completed = construction?.completed ?? [];
    const sites = construction?.sites ?? [];
    const signature = JSON.stringify({
      completed: completed.map((entry) => [
        entry.id,
        entry.type,
        entry.name,
        entry.x,
        entry.y,
        entry.w,
        entry.h,
        entry.door.x,
        entry.door.y,
      ]),
      sites: sites.map((entry) => [
        entry.id,
        entry.kind,
        entry.name,
        entry.x,
        entry.y,
        entry.w,
        entry.h,
        entry.door.x,
        entry.door.y,
      ]),
    });
    if (this.lastConstructionSignature === signature) return;
    const fresh = structuredClone(this.baselineMap);
    applyConstructionToMap(fresh, { completed, sites });
    Object.assign(this.map, fresh);
    this.lastConstructionSignature = signature;
  }

  /** Flush queued events + write due samples for the current tick. */
  afterStep(world: World, tick: number): void {
    if (this.closed) return;
    this.syncConstructionFromWorld(world);
    const before = getWorldEntity(world);
    const clock = world.getComponent(before, TownClock) ?? clockForTick(tick);
    const day = Math.max(1, Math.trunc(clock.day));
    const pending = this.pendingEvents;
    this.pendingEvents = [];

    const latest = this.archive.latestDay();
    if (latest !== null && day < latest) {
      if (!this.rollbackWarned) {
        this.rollbackWarned = true;
        this.report(
          "rollback",
          new Error(`world day ${day} is behind recorded history day ${latest}; new records skipped`),
        );
      }
      return;
    }

    if (this.currentDayValue !== day) {
      if (this.currentDayValue !== null) {
        const summary = this.summaryFromSample(this.lastSample);
        this.archive.closeDay(this.currentDayValue, {
          endTick: Math.max(0, tick - 1),
          endMinuteOfDay: this.lastSample?.minuteOfDay ?? null,
          summary,
        });
      }
      const meta = buildTownHistoryMeta({
        worldId: this.worldId,
        seed: this.seed,
        config: this.config,
        tickRate: this.tickRate,
        ticksPerDay: this.ticksPerDay,
        sampleEveryTicks: this.sampleEveryTicks,
        map: this.map,
        day,
        recordedAt: this.now(),
      });
      this.archive.beginDay({
        day,
        startTick: tick,
        startMinuteOfDay: clock.minuteOfDay,
        weekday: clock.weekday,
        meta,
      });
      const existing = this.archive.getDay(day);
      this.sampleIndex = existing?.samples ?? 0;
      this.currentDayValue = day;
      // Initial sample of the day boundary so the day stream is replayable
      // even if events arrive first.
      this.writeSample(world, tick);
    }

    for (const event of pending) {
      if (event.day === day) this.archive.append(event as unknown as Record<string, unknown>);
    }

    if (tick - this.lastSampleTick >= this.sampleEveryTicks) {
      this.writeSample(world, tick);
    }
    this.archive.flushMeta();
  }

  /** Final flush + close the archive file handle; the open day stays resumable. */
  finish(world: World, tick: number): void {
    if (this.closed) return;
    this.afterStep(world, tick);
    this.archive.close();
    this.closed = true;
  }

  private writeSample(world: World, tick: number): void {
    const sample = captureTownHistorySample(world, tick, this.sampleIndex, this.ticksPerDay);
    this.sampleIndex += 1;
    this.archive.append(sample as unknown as Record<string, unknown>);
    this.lastSampleTick = tick;
    this.lastSample = sample;
  }

  private summaryFromSample(sample: TownHistorySample | null): Record<string, unknown> {
    if (sample === null) return {};
    const stats = sample.stats;
    return {
      day: sample.day,
      season: sample.season,
      weather: sample.weather,
      residents: sample.residents.length,
      wildlife: sample.animalCounts.wildlife,
      domestic: sample.animalCounts.domestic,
      animals: sample.animalCounts.total,
      visitors: sample.visitors.length,
      moneySupply: typeof sample.economy.moneySupply === "number" ? sample.economy.moneySupply : null,
      stats: {
        births: stats.births ?? 0,
        naturalDeaths: stats.naturalDeaths ?? 0,
        residentBirths: stats.residentBirths ?? 0,
        residentDeaths: stats.residentDeaths ?? 0,
        residentOldAgeDeaths: stats.residentOldAgeDeaths ?? 0,
        marriages: stats.marriages ?? 0,
        hunts: stats.hunts ?? 0,
        meals: stats.meals ?? 0,
        tradeImports: stats.tradeImports ?? 0,
        tradeExports: stats.tradeExports ?? 0,
      },
    };
  }

  private report(context: string, error: unknown): void {
    if (this.onError !== undefined) {
      try {
        this.onError(context, error);
      } catch {
        // ignore logging failures
      }
    }
  }
}

/** Read an archived day entry for tests / diagnostics. */
export function readTownHistoryDay(
  recorder: TownHistoryRecorder,
  day: number,
): HistoryDayEntry | null {
  return recorder.archiveRef.getDay(day);
}
