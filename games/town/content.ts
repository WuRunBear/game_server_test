/**
 * Pure content, tuning and schedule definitions for the town game.
 *
 * Code-first: roles, names, schedules, species, timings and the content event
 * payload all live in TypeScript. The only environment input is
 * `TOWN_TICKS_PER_DAY`, read once at module load to decouple simulation tick
 * rate from game time (see docs/town.md "Time-scale decoupling").
 */
import { hash32, hashString } from "./random.js";

// ---------------------------------------------------------------------------
// Tile / biome display metadata (shared by map payload and content payload)
// ---------------------------------------------------------------------------

export interface BiomeLabel {
  name: string;
  label: string;
  zh: string;
}

/** Display names for every tile/biome code (keyed by tile-code string). */
export const TOWN_BIOME_LABELS: Readonly<Record<string, BiomeLabel>> = Object.freeze({
  "0": { name: "water", label: "Water", zh: "水域" },
  "1": { name: "grass", label: "Grass", zh: "草地" },
  "2": { name: "road", label: "Road", zh: "道路" },
  "3": { name: "plaza", label: "Plaza", zh: "广场" },
  "4": { name: "forest", label: "Forest", zh: "森林" },
  "5": { name: "farmland", label: "Farmland", zh: "农田" },
  "6": { name: "pasture", label: "Pasture", zh: "牧场" },
  "7": { name: "building", label: "Building", zh: "建筑" },
  "8": { name: "door", label: "Door", zh: "门口" },
  "9": { name: "sand", label: "Sand", zh: "沙地" },
  "10": { name: "bridge", label: "Bridge", zh: "桥" },
  "11": { name: "deep_forest", label: "Deep Forest", zh: "深林" },
  "12": { name: "meadow", label: "Meadow", zh: "草甸" },
  "13": { name: "wetland", label: "Wetland", zh: "湿地" },
  "14": { name: "rock", label: "Rock", zh: "岩地" },
  "15": { name: "orchard", label: "Orchard", zh: "果园" },
  "16": { name: "trail", label: "Trail", zh: "林间小径" },
});

// ---------------------------------------------------------------------------
// Time / clock
// ---------------------------------------------------------------------------

/** Legacy fast-lab reference: 2400 ticks/day at 20 tps = 120 s per game day. */
export const LEGACY_TOWN_TICKS_PER_DAY = 2400;
export const MIN_TOWN_TICKS_PER_DAY = 240;
export const MAX_TOWN_TICKS_PER_DAY = 1_728_000;

/**
 * Logical ticks in one in-game day (24h). Read from `TOWN_TICKS_PER_DAY` once
 * at module load (default 2400, valid integer 240..1,728,000). Set the env
 * var before the process/module loads, e.g. `TOWN_TICKS_PER_DAY=1728000` with
 * `TICK_RATE=20` gives 1 game second = 1 real second (86,400 s/day).
 */
export const TOWN_TICKS_PER_DAY = (() => {
  const raw = process.env.TOWN_TICKS_PER_DAY;
  if (raw === undefined || raw.trim() === "") return LEGACY_TOWN_TICKS_PER_DAY;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_TOWN_TICKS_PER_DAY ||
    value > MAX_TOWN_TICKS_PER_DAY
  ) {
    throw new Error(
      `Invalid TOWN_TICKS_PER_DAY: ${JSON.stringify(raw)} (expected an integer in ${MIN_TOWN_TICKS_PER_DAY}..${MAX_TOWN_TICKS_PER_DAY})`,
    );
  }
  return value;
})();

/**
 * Game-time scale factor relative to the legacy 2400-tick reference day.
 * 1 = legacy fast lab; 720 = real-time at 20 tps (1,728,000 ticks/day).
 */
export const TOWN_TIME_SCALE = TOWN_TICKS_PER_DAY / LEGACY_TOWN_TICKS_PER_DAY;

/** Scale a duration/interval expressed in legacy 2400-tick units to live ticks. */
export function townTicks(legacyTicks: number): number {
  return legacyTicks * TOWN_TIME_SCALE;
}

/** Scale a per-tick rate expressed at the legacy 2400-tick day to live ticks. */
export function townRate(legacyPerTick: number): number {
  return legacyPerTick / TOWN_TIME_SCALE;
}

/**
 * Locomotion time scale. Needs/emotions/schedules follow full game time
 * (TOWN_TIME_SCALE), but walking speed stops slowing down past 10x: at the
 * real-time scale (720x) pure game-time scaling would move residents at
 * ~0.026 tiles/s (one tile per 38 real seconds), which looks frozen and makes
 * commutes/interaction unusable. Capping locomotion at 10x keeps legacy and
 * slow labs bit-compatible while realtime worlds move at ~1.9 tiles/s for
 * residents (0.095 tiles/tick at 20 Hz).
 */
export const TOWN_MOTION_TIME_SCALE_CAP = 10;
export const TOWN_MOTION_TIME_SCALE = Math.min(TOWN_TIME_SCALE, TOWN_MOTION_TIME_SCALE_CAP);
/** Scale a locomotion step expressed at the legacy 2400-tick day. */
export function townMotionRate(legacyPerTick: number): number {
  return legacyPerTick / TOWN_MOTION_TIME_SCALE;
}
/** Resident walking step (calm/commuting): legacy 0.95, realtime cap 0.095 (~1.9 tiles/s at 20 Hz). */
export const RESIDENT_WALK_STEP = townMotionRate(0.95);
/** Resident running step (urgent/shelter/late): legacy 1.75, realtime cap 0.175 (~3.5 tiles/s at 20 Hz). */
export const RESIDENT_RUN_STEP = townMotionRate(1.75);
/** Human interaction speeds in scaled modes: visitor walks ~2.8 tiles/s, runs ~5.6 tiles/s at 20 Hz. */
export const VISITOR_INTERACTIVE_WALK_STEP = 0.14;
export const VISITOR_INTERACTIVE_RUN_STEP = 0.28;

const TOWN_QUANTITY_EXTRA_DIGITS =
  TOWN_TIME_SCALE <= 1 ? 0 : Math.ceil(Math.log10(TOWN_TIME_SCALE)) + 2;

/**
 * Round a simulated quantity (satiety, biomass) to legacy 3 decimals at
 * scale 1 (bit-identical snapshots) and to extra precision at higher tick
 * rates so tiny per-tick increments are not rounded away.
 */
export function roundTownQuantity(value: number, baseDecimals = 3): number {
  const factor = 10 ** (baseDecimals + TOWN_QUANTITY_EXTRA_DIGITS);
  return Math.round(value * factor) / factor;
}

/** Conservative rounding for a periodic modulo check interval in live ticks. */
export function townCheckInterval(legacyTicks: number): number {
  return Math.max(1, Math.round(townTicks(legacyTicks)));
}

export const MINUTES_PER_DAY = 1440;
export const MINUTES_PER_HOUR = 60;
/** Simulation ticks per in-game hour (100 at the default 2400 ticks/day). */
export const TICKS_PER_HOUR = TOWN_TICKS_PER_DAY / 24;
/** Simulation ticks per in-game hour (used for rate constants). */
export const TICKS_PER_GAME_HOUR = TICKS_PER_HOUR;

export type WeatherKind = "clear" | "overcast" | "rain" | "storm";
export type TownPhase = "night" | "dawn" | "day" | "dusk";

export type Season = "spring" | "summer" | "autumn" | "winter";
export const SEASONS: readonly Season[] = ["spring", "summer", "autumn", "winter"];
/** Days per season (4 seasons = 32-day year; fast enough for short labs). */
export const SEASON_DAYS = 8;
export const SEASONS_PER_YEAR = 4;
export const YEAR_DAYS = SEASON_DAYS * SEASONS_PER_YEAR;

export interface TownClockValue {
  day: number;
  minuteOfDay: number;
  phase: TownPhase;
  weekday: number;
}

export function dayForTick(tick: number): number {
  return Math.floor(tick / TOWN_TICKS_PER_DAY) + 1;
}

export function minuteForTick(tick: number): number {
  const wrapped = ((tick % TOWN_TICKS_PER_DAY) + TOWN_TICKS_PER_DAY) % TOWN_TICKS_PER_DAY;
  return Math.floor((wrapped * MINUTES_PER_DAY) / TOWN_TICKS_PER_DAY);
}

/** Absolute world tick at a given day (1-based) and minute-of-day. */
export function tickForMinute(day: number, minuteOfDay: number): number {
  return Math.floor((day - 1) * TOWN_TICKS_PER_DAY + (minuteOfDay * TOWN_TICKS_PER_DAY) / MINUTES_PER_DAY);
}

export function weekdayForDay(day: number): number {
  // day 1 = Monday (0) .. day 6 = Saturday (5), day 7 = Sunday (6).
  return (Math.max(1, day) - 1) % 7;
}

export function isWeekendDay(day: number): boolean {
  const weekday = weekdayForDay(day);
  return weekday === 5 || weekday === 6;
}

export function isWeekendTick(tick: number): boolean {
  return isWeekendDay(dayForTick(tick));
}

export function phaseForMinute(minuteOfDay: number): TownPhase {
  const m = ((minuteOfDay % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  if (m >= 300 && m < 420) return "dawn"; // 05:00-07:00
  if (m >= 420 && m < 1140) return "day"; // 07:00-19:00
  if (m >= 1140 && m < 1320) return "dusk"; // 19:00-22:00
  return "night";
}

export function clockForTick(tick: number): TownClockValue {
  const day = dayForTick(tick);
  const minuteOfDay = minuteForTick(tick);
  return {
    day,
    minuteOfDay,
    phase: phaseForMinute(minuteOfDay),
    weekday: weekdayForDay(day),
  };
}

// ---------------------------------------------------------------------------
// Seasons / calendar (deterministic 32-day year: 4 seasons x 8 days)
// ---------------------------------------------------------------------------

export function seasonForDay(day: number): Season {
  const index = Math.floor(((Math.max(1, day) - 1) % YEAR_DAYS) / SEASON_DAYS);
  return SEASONS[index] ?? "spring";
}

export function yearForDay(day: number): number {
  return Math.floor((Math.max(1, day) - 1) / YEAR_DAYS) + 1;
}

/** 1-based day within the current 8-day season. */
export function dayOfSeasonForDay(day: number): number {
  return ((Math.max(1, day) - 1) % SEASON_DAYS) + 1;
}

/** Draft crop growth multiplier per season (aligned with hazard effects). */
export const SEASON_CROP_GROWTH: Readonly<Record<Season, number>> = Object.freeze({
  spring: 1.0,
  summer: 1.15,
  autumn: 0.95,
  winter: 0.5,
});

/** Daily forage regrowth multiplier per season. */
export const SEASON_FORAGE_REGROWTH: Readonly<Record<Season, number>> = Object.freeze({
  spring: 1.1,
  summer: 1.05,
  autumn: 0.9,
  winter: 0.5,
});

export const SEASON_BASE_TEMPERATURE: Readonly<Record<Season, number>> = Object.freeze({
  spring: 16,
  summer: 28,
  autumn: 14,
  winter: 2,
});

export type TemperatureBand =
  | "freezing"
  | "cold"
  | "cool"
  | "mild"
  | "warm"
  | "hot"
  | "scorching";
export const TEMPERATURE_BANDS: readonly TemperatureBand[] = [
  "freezing",
  "cold",
  "cool",
  "mild",
  "warm",
  "hot",
  "scorching",
];

export function temperatureBandFor(temperature: number): TemperatureBand {
  if (temperature <= -5) return "freezing";
  if (temperature <= 5) return "cold";
  if (temperature <= 14) return "cool";
  if (temperature <= 22) return "mild";
  if (temperature <= 29) return "warm";
  if (temperature <= 36) return "hot";
  return "scorching";
}

// ---------------------------------------------------------------------------
// Weather (deterministic schedule, seasonal weights)
// ---------------------------------------------------------------------------

export const WEATHER_SEGMENT_TICKS = TOWN_TICKS_PER_DAY / 8; // 3 in-game hours
export const WEATHER_KINDS: readonly WeatherKind[] = ["clear", "overcast", "rain", "storm"];
/** Base weights (also spring weights) preserve the original day-1 schedule. */
export const WEATHER_WEIGHTS: ReadonlyArray<readonly [WeatherKind, number]> = [
  ["clear", 0.47],
  ["overcast", 0.25],
  ["rain", 0.18],
  ["storm", 0.1],
];
export const SEASON_WEATHER_WEIGHTS: Readonly<
  Record<Season, ReadonlyArray<readonly [WeatherKind, number]>>
> = Object.freeze({
  spring: WEATHER_WEIGHTS,
  summer: [
    ["clear", 0.54],
    ["overcast", 0.16],
    ["rain", 0.12],
    ["storm", 0.18],
  ],
  autumn: [
    ["clear", 0.42],
    ["overcast", 0.26],
    ["rain", 0.22],
    ["storm", 0.1],
  ],
  winter: [
    ["clear", 0.34],
    ["overcast", 0.3],
    ["rain", 0.14],
    ["storm", 0.22],
  ],
});

export function isBadWeather(kind: WeatherKind): boolean {
  return kind === "rain" || kind === "storm";
}

/**
 * Pure deterministic weather for a tick. The first segment of day 1 is always
 * clear; later 300-tick segments pick a kind by weighted hash of
 * (seed, segment) using the current season's distribution.
 */
export function weatherForTick(tick: number, seed: number): WeatherKind {
  if (tick < WEATHER_SEGMENT_TICKS) return "clear";
  const segment = Math.floor(tick / WEATHER_SEGMENT_TICKS);
  const roll = hash32(seed ^ 0x5eed, segment, 17) / 4294967296;
  const weights = SEASON_WEATHER_WEIGHTS[seasonForDay(dayForTick(tick))];
  let cumulative = 0;
  for (const [kind, weight] of weights) {
    cumulative += weight;
    if (roll < cumulative) return kind;
  }
  return "clear";
}

// ---------------------------------------------------------------------------
// Extreme weather hazards (roadmap 2.4)
// ---------------------------------------------------------------------------

export type HazardKind = "heatwave" | "drought" | "coldsnap" | "flood";
export const HAZARD_KINDS: readonly HazardKind[] = ["heatwave", "drought", "coldsnap", "flood"];
export type SeverityLevel = 1 | 2 | 3;
export type HazardSeverity = SeverityLevel;
export const HAZARD_MIN_SEVERITY = 1;
export const HAZARD_MAX_SEVERITY = 3;
export const HAZARD_MIN_DURATION_DAYS = 1;
export const HAZARD_MAX_DURATION_DAYS = 3;
/** Daily hazard roll runs at 07:00 (after human lifecycle 06:00). */
export const HAZARD_DAILY_MINUTE = 420;
/** No hazard can start before day 3 (grace for short tests / fresh worlds). */
export const HAZARD_GRACE_DAYS = 2;
/** Minimum hazard-free days between hazard windows. */
export const HAZARD_COOLDOWN_DAYS = 1;

export interface HazardDef {
  id: HazardKind;
  label: string;
  zh: string;
  /** Seasons in which the hazard can start (weighted table below). */
  seasons: readonly Season[];
  /** Temperature offset per severity point (integer degrees C). */
  tempOffsetPerSeverity: number;
  cropHealthLossPerSeverity: number;
  cropGrowthLossPerSeverity: number;
  /** Fraction of forage biomass lost per active hazard day per severity. */
  forageLossPerSeverity: number;
  /** Multiplier applied to daily forage regrowth while this hazard is active. */
  forageRegrowthFactor: number;
  /** Units of perishable market stock lost per active hazard day per severity. */
  marketSpoilPerSeverity: number;
}

export const HAZARD_DEFS: Readonly<Record<HazardKind, HazardDef>> = Object.freeze({
  heatwave: {
    id: "heatwave",
    label: "Heatwave",
    zh: "热浪",
    seasons: ["summer"],
    tempOffsetPerSeverity: 7,
    cropHealthLossPerSeverity: 5,
    cropGrowthLossPerSeverity: 5,
    forageLossPerSeverity: 0.02,
    forageRegrowthFactor: 0.85,
    marketSpoilPerSeverity: 1,
  },
  drought: {
    id: "drought",
    label: "Drought",
    zh: "干旱",
    seasons: ["summer"],
    tempOffsetPerSeverity: 5,
    cropHealthLossPerSeverity: 4,
    cropGrowthLossPerSeverity: 8,
    forageLossPerSeverity: 0.05,
    forageRegrowthFactor: 0.45,
    marketSpoilPerSeverity: 1,
  },
  coldsnap: {
    id: "coldsnap",
    label: "Cold Snap",
    zh: "寒潮",
    seasons: ["winter"],
    tempOffsetPerSeverity: -8,
    cropHealthLossPerSeverity: 6,
    cropGrowthLossPerSeverity: 16,
    forageLossPerSeverity: 0.03,
    forageRegrowthFactor: 0.55,
    marketSpoilPerSeverity: 0,
  },
  flood: {
    id: "flood",
    label: "Flood",
    zh: "洪涝",
    seasons: ["spring", "autumn"],
    tempOffsetPerSeverity: -3,
    cropHealthLossPerSeverity: 12,
    cropGrowthLossPerSeverity: 18,
    forageLossPerSeverity: 0.04,
    forageRegrowthFactor: 0.75,
    marketSpoilPerSeverity: 2,
  },
});

/** Per-season daily hazard probability table: [kind, probability]. */
export const SEASON_HAZARD_TABLE: Readonly<
  Record<Season, ReadonlyArray<readonly [HazardKind, number]>>
> = Object.freeze({
  spring: [["flood", 0.055]],
  summer: [
    ["heatwave", 0.075],
    ["drought", 0.045],
  ],
  autumn: [["flood", 0.06]],
  winter: [["coldsnap", 0.1]],
});

/** Perishable market goods spoiled by heat/drought/flood hazards. */
export const HAZARD_SPOIL_GOODS: readonly string[] = [
  "vegetables",
  "eggs",
  "milk",
  "fish",
  "bread",
  "meal",
];

export function isHarshEnvironment(
  weather: WeatherKind,
  hazard: HazardKind | null,
  temperatureBand: TemperatureBand,
): boolean {
  return (
    isBadWeather(weather) ||
    hazard !== null ||
    temperatureBand === "freezing" ||
    temperatureBand === "scorching"
  );
}

/** Compute the displayed integer temperature and band from deterministic inputs. */
export function computeTemperature(
  day: number,
  weather: WeatherKind,
  hazard: { kind: HazardKind; severity: number } | null,
  phase: TownPhase,
): { temperature: number; temperatureBand: TemperatureBand } {
  const season = seasonForDay(day);
  let temperature = SEASON_BASE_TEMPERATURE[season];
  if (weather === "clear") temperature += 2;
  else if (weather === "overcast") temperature -= 1;
  else if (weather === "rain") temperature -= 3;
  else if (weather === "storm") temperature -= 5;
  if (phase === "night") temperature -= 4;
  else if (phase === "day") temperature += 2;
  if (hazard !== null) {
    temperature += HAZARD_DEFS[hazard.kind].tempOffsetPerSeverity * hazard.severity;
  }
  temperature = Math.max(-20, Math.min(45, Math.round(temperature)));
  return { temperature, temperatureBand: temperatureBandFor(temperature) };
}

// ---------------------------------------------------------------------------
// Health / illness & clinic (roadmap 2.4)
// ---------------------------------------------------------------------------

export type IllnessKind = "cold" | "flu" | "heatstroke" | "foodborne" | "injury";
export const ILLNESS_KINDS: readonly IllnessKind[] = [
  "cold",
  "flu",
  "heatstroke",
  "foodborne",
  "injury",
];

export interface IllnessDef {
  id: IllnessKind;
  label: string;
  zh: string;
  /** Base symptomatic days at severity 1. */
  baseDurationDays: number;
}

export const ILLNESS_DEFS: Readonly<Record<IllnessKind, IllnessDef>> = Object.freeze({
  cold: { id: "cold", label: "Cold", zh: "感冒", baseDurationDays: 2 },
  flu: { id: "flu", label: "Flu", zh: "流感", baseDurationDays: 3 },
  heatstroke: { id: "heatstroke", label: "Heatstroke", zh: "中暑", baseDurationDays: 1 },
  foodborne: { id: "foodborne", label: "Foodborne Illness", zh: "肠胃炎", baseDurationDays: 1 },
  injury: { id: "injury", label: "Injury", zh: "外伤", baseDurationDays: 2 },
});

export const HEALTH_MIN = 1;
export const HEALTH_MAX = 100;
export const HEALTH_INITIAL = 100;
export const HEALTH_DAILY_MINUTE = 420; // 07:00
export const HEALTH_GRACE_DAYS = 2;
export const HEALTH_DAILY_BASE_RISK = 0.0045;
/** At most this fraction of living residents may be sick from new onsets. */
export const HEALTH_MAX_SICK_FRACTION = 0.18;
/** At most ceil(living * fraction) new onsets per day (min 1). */
export const HEALTH_MAX_NEW_ONSETS_FRACTION = 0.06;
export const HEALTH_INITIAL_IMMUNITY_MIN = 40;
export const HEALTH_INITIAL_IMMUNITY_MAX = 55;
export const HEALTH_RECOVERY_IMMUNITY_BOOST = 25;
export const HEALTH_IMMUNITY_DECAY_FLOOR = 35;
export const CLINIC_DAILY_CAPACITY = 3;
export const CLINIC_TREATMENT_FEE = 2;
export const CLINIC_TREATMENT_REDUCTION_DAYS = 1;

// ---------------------------------------------------------------------------
// Security / guard incidents (roadmap 2.4)
// ---------------------------------------------------------------------------

export type IncidentKind = "theft" | "dispute" | "accident" | "predator_sighting";
export const INCIDENT_KINDS: readonly IncidentKind[] = [
  "theft",
  "dispute",
  "accident",
  "predator_sighting",
];

export interface IncidentDef {
  id: IncidentKind;
  label: string;
  zh: string;
  /** Base contribution to the daily incident roll weight. */
  weight: number;
}

export const INCIDENT_DEFS: Readonly<Record<IncidentKind, IncidentDef>> = Object.freeze({
  theft: { id: "theft", label: "Theft", zh: "盗窃", weight: 1 },
  dispute: { id: "dispute", label: "Dispute", zh: "纠纷", weight: 1.1 },
  accident: { id: "accident", label: "Accident", zh: "意外", weight: 0.8 },
  predator_sighting: { id: "predator_sighting", label: "Predator Sighting", zh: "野兽出没", weight: 0.6 },
});

export const SECURITY_INITIAL_LEVEL = 70;
export const SECURITY_INCIDENT_MINUTE = 1080; // 18:00, while the day guard shift is active
export const SECURITY_GRACE_DAYS = 2;
export const SECURITY_COOLDOWN_DAYS = 4;
export const SECURITY_RESPONSE_TICKS = townTicks(60); // legacy ~36 game minutes
export const SECURITY_BASE_INCIDENT_CHANCE = 0.16;
export const SECURITY_MAX_THEFT_LOSS = 3;
export const SECURITY_MAX_INJURY_HEALTH_LOSS = 8;
export const SECURITY_INCIDENT_PLACES: readonly string[] = [
  "market",
  "tavern",
  "shop",
  "plaza",
  "bakery",
  "farm-field",
  "orchard",
];

// ---------------------------------------------------------------------------
// Shared gameplay enums
// ---------------------------------------------------------------------------

export type AgeGroup = "child" | "teen" | "adult" | "elder";
export type ResidentSex = "male" | "female";

export interface TownHumanLifecycleConfig {
  /** Base human lifespan in simulated days (genome metabolism/variation scales it). */
  lifespanDays: number;
  /** Ticks from conception to birth, in simulated days. */
  gestationDays: number;
  /** Child stage duration in simulated days (birth -> teen). */
  childDays: number;
  /** Teen stage duration in simulated days (teen -> adult). */
  teenDays: number;
  /** Deterministic courtship duration before marriage, in simulated days. */
  courtshipDays: number;
}

export const DEFAULT_TOWN_HUMAN_LIFECYCLE: Readonly<TownHumanLifecycleConfig> = Object.freeze({
  lifespanDays: 60,
  gestationDays: 4,
  childDays: 3,
  teenDays: 6,
  courtshipDays: 2,
});

/** Maximum residents sharing one home before new births/merges are deferred. */
export const HUMAN_HOUSEHOLD_MAX_SIZE = 8;
/** Probability a human conception is twins (otherwise singleton). */
export const HUMAN_TWINS_CHANCE = 0.04;
/** Fraction of lifespan after which a resident becomes an elder (retiree). */
export const HUMAN_ELDER_FRACTION = 0.75;
/** Remaining lifespan (days) guaranteed for founder elders so short runs stay stable. */
export const HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS = 8;
/** Daily lifecycle processing time: 06:00 game time (after wake, before most shifts). */
export const HUMAN_LIFECYCLE_MINUTE = 360;
/** Days after birth before a mother can conceive again. */
export const HUMAN_BIRTH_COOLDOWN_DAYS = 2;
/** Base per-couple daily conception chance before nutrition/mood/genome/population scaling. */
export const HUMAN_CONCEPTION_BASE_CHANCE = 0.28;

export function homeHouseholdNumber(homeId: string): number {
  const match = /^home-(\d+)$/.exec(homeId);
  if (!match) return 1;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

export function homeIdForHousehold(household: number): string {
  const value = Number.isFinite(household) ? Math.max(1, Math.floor(household)) : 1;
  return `home-${String(value).padStart(2, "0")}`;
}

/** Number of founders assigned each role by the roster template for `count` residents. */
export function initialResidentRoleCounts(count: number): Record<ResidentRole, number> {
  const counts = {} as Record<ResidentRole, number>;
  for (const role of RESIDENT_ROLES) counts[role] = 0;
  for (let i = 0; i < count; i += 1) {
    const role = ROLE_TEMPLATE[i % ROLE_TEMPLATE.length]!;
    counts[role] = (counts[role] ?? 0) + 1;
  }
  return counts;
}

export type ResidentRole =
  | "farmer"
  | "baker"
  | "fisher"
  | "shopkeeper"
  | "merchant"
  | "tavern_keeper"
  | "guard"
  | "doctor"
  | "teacher"
  | "carpenter"
  | "smith"
  | "clerk"
  | "tailor"
  | "stablehand"
  | "student"
  | "child"
  | "retiree";

export const RESIDENT_ROLES: readonly ResidentRole[] = [
  "farmer",
  "baker",
  "fisher",
  "shopkeeper",
  "merchant",
  "tavern_keeper",
  "guard",
  "doctor",
  "teacher",
  "carpenter",
  "smith",
  "clerk",
  "tailor",
  "stablehand",
  "student",
  "child",
  "retiree",
];

export type ActivityCode =
  | "sleeping"
  | "eating"
  | "drinking"
  | "working"
  | "building"
  | "commuting"
  | "shopping"
  | "socializing"
  | "leisure"
  | "sheltering"
  | "wandering"
  | "resting"
  | "studying"
  | "washing";

export const ACTIVITY_CODES: readonly ActivityCode[] = [
  "sleeping",
  "eating",
  "drinking",
  "working",
  "building",
  "commuting",
  "shopping",
  "socializing",
  "leisure",
  "sheltering",
  "wandering",
  "resting",
  "studying",
  "washing",
];

export type GoalCode =
  | "sleep"
  | "eat"
  | "breakfast"
  | "lunch"
  | "dinner"
  | "drink"
  | "wash"
  | "work"
  | "build"
  | "school"
  | "socialize"
  | "leisure"
  | "shop"
  | "shelter"
  | "rest"
  | "wander"
  | "ai";

export const GOAL_CODES: readonly GoalCode[] = [
  "sleep",
  "eat",
  "breakfast",
  "lunch",
  "dinner",
  "drink",
  "wash",
  "work",
  "build",
  "school",
  "socialize",
  "leisure",
  "shop",
  "shelter",
  "rest",
  "wander",
  "ai",
];

export type BrainMode = "bt" | "ai";

export type AiAction =
  | "go_to"
  | "eat"
  | "drink"
  | "sleep"
  | "work"
  | "socialize"
  | "wander"
  | "wait"
  | "shelter";

export const AI_ACTIONS: readonly AiAction[] = [
  "go_to",
  "eat",
  "drink",
  "sleep",
  "work",
  "socialize",
  "wander",
  "wait",
  "shelter",
];

export type AnimalSpecies =
  | "deer"
  | "rabbit"
  | "fox"
  | "wolf"
  | "bird"
  | "dog"
  | "cat"
  | "cow"
  | "sheep"
  | "chicken"
  | "horse";

export type AnimalBehavior =
  | "grazing"
  | "wandering"
  | "resting"
  | "fleeing"
  | "hunting"
  | "eating"
  | "following"
  | "patrolling"
  | "pecking"
  | "herding"
  | "sleeping";

export const ANIMAL_BEHAVIORS: readonly AnimalBehavior[] = [
  "grazing",
  "wandering",
  "resting",
  "fleeing",
  "hunting",
  "eating",
  "following",
  "patrolling",
  "pecking",
  "herding",
  "sleeping",
];

/**
 * Shared small base-behavior set executed for every animal species. Species
 * differences come from `SPECIES_FORAGE_DEFS` parameters and visible wire
 * labels, never from per-species behavior code.
 */
export type AnimalBaseBehavior = "rest" | "forage" | "move" | "flee" | "pursue" | "social";

export const ANIMAL_BASE_BEHAVIORS: readonly AnimalBaseBehavior[] = [
  "rest",
  "forage",
  "move",
  "flee",
  "pursue",
  "social",
];

// ---------------------------------------------------------------------------
// Roles / schedules
// ---------------------------------------------------------------------------

export interface ShiftDef {
  startMin: number;
  endMin: number;
  lunchStartMin?: number;
  lunchEndMin?: number;
}

export interface SchoolDef {
  startMin: number;
  endMin: number;
  lunchStartMin?: number;
  lunchEndMin?: number;
}

export interface RoleDef {
  id: ResidentRole;
  label: string;
  category: "worker" | "student" | "child" | "retiree";
  workplaceId: string | null;
  /** Default worker shift on weekdays. */
  shift: ShiftDef | null;
  /** Optional shorter/different weekend shift (null = day off). */
  weekendShift: ShiftDef | null;
  /** School hours for students/children (weekdays only). */
  school: SchoolDef | null;
  wakeMin: number;
  bedMin: number;
  /** Workplace is an outdoor POI; bad weather sends the worker to shelter. */
  outdoorWork: boolean;
  dinnerStartMin: number;
  /** Relative likelihood (0..1) of choosing the tavern for dinner. */
  tavernDinnerChance: number;
}

function shift(
  startMin: number,
  endMin: number,
  lunchStartMin?: number,
  lunchEndMin?: number,
): ShiftDef {
  return {
    startMin,
    endMin,
    ...(lunchStartMin !== undefined ? { lunchStartMin } : {}),
    ...(lunchEndMin !== undefined ? { lunchEndMin } : {}),
  };
}

export const ROLE_DEFS: Readonly<Record<ResidentRole, RoleDef>> = {
  farmer: {
    id: "farmer",
    label: "Farmer",
    category: "worker",
    workplaceId: "farm-field",
    shift: shift(360, 1020, 720, 780),
    weekendShift: shift(420, 660),
    school: null,
    wakeMin: 300,
    bedMin: 1290,
    outdoorWork: true,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.15,
  },
  baker: {
    id: "baker",
    label: "Baker",
    category: "worker",
    workplaceId: "bakery",
    shift: shift(300, 780, 540, 580),
    weekendShift: shift(300, 600),
    school: null,
    wakeMin: 225,
    bedMin: 1230,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.1,
  },
  fisher: {
    id: "fisher",
    label: "Fisher",
    category: "worker",
    workplaceId: "riverbank",
    shift: shift(360, 840, 690, 730),
    weekendShift: null,
    school: null,
    wakeMin: 315,
    bedMin: 1260,
    outdoorWork: true,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.25,
  },
  shopkeeper: {
    id: "shopkeeper",
    label: "Shopkeeper",
    category: "worker",
    workplaceId: "shop",
    shift: shift(540, 1080, 750, 790),
    weekendShift: shift(600, 840),
    school: null,
    wakeMin: 420,
    bedMin: 1350,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.2,
  },
  merchant: {
    id: "merchant",
    label: "Market Merchant",
    category: "worker",
    workplaceId: "market",
    shift: shift(480, 960, 720, 760),
    weekendShift: shift(480, 840),
    school: null,
    wakeMin: 390,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.25,
  },
  tavern_keeper: {
    id: "tavern_keeper",
    label: "Tavern Keeper",
    category: "worker",
    workplaceId: "tavern",
    shift: shift(660, 1260, 900, 960),
    weekendShift: shift(840, 1320, 1080, 1120),
    school: null,
    wakeMin: 480,
    bedMin: 1380,
    outdoorWork: false,
    dinnerStartMin: 1140,
    tavernDinnerChance: 0.6,
  },
  guard: {
    id: "guard",
    label: "Town Guard",
    category: "worker",
    workplaceId: "guard-post",
    shift: shift(420, 1140, 720, 780),
    weekendShift: shift(420, 1140, 720, 780),
    school: null,
    wakeMin: 360,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.35,
  },
  doctor: {
    id: "doctor",
    label: "Doctor",
    category: "worker",
    workplaceId: "clinic",
    shift: shift(480, 1080, 720, 760),
    weekendShift: shift(540, 780),
    school: null,
    wakeMin: 390,
    bedMin: 1350,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.15,
  },
  teacher: {
    id: "teacher",
    label: "Teacher",
    category: "worker",
    workplaceId: "school",
    shift: shift(480, 900, 720, 760),
    weekendShift: null,
    school: null,
    wakeMin: 390,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.2,
  },
  carpenter: {
    id: "carpenter",
    label: "Carpenter",
    category: "worker",
    workplaceId: "carpentry",
    shift: shift(480, 1020, 720, 760),
    weekendShift: null,
    school: null,
    wakeMin: 420,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.3,
  },
  smith: {
    id: "smith",
    label: "Blacksmith",
    category: "worker",
    workplaceId: "smithy",
    shift: shift(480, 1020, 720, 760),
    weekendShift: null,
    school: null,
    wakeMin: 405,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.3,
  },
  clerk: {
    id: "clerk",
    label: "Town Clerk",
    category: "worker",
    workplaceId: "town-hall",
    shift: shift(510, 1020, 720, 760),
    weekendShift: null,
    school: null,
    wakeMin: 420,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.2,
  },
  tailor: {
    id: "tailor",
    label: "Tailor",
    category: "worker",
    workplaceId: "tailor",
    shift: shift(540, 1050, 720, 760),
    weekendShift: null,
    school: null,
    wakeMin: 420,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.2,
  },
  stablehand: {
    id: "stablehand",
    label: "Stablehand",
    category: "worker",
    workplaceId: "stable",
    shift: shift(390, 960, 720, 760),
    weekendShift: shift(420, 660),
    school: null,
    wakeMin: 345,
    bedMin: 1290,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0.3,
  },
  student: {
    id: "student",
    label: "Student",
    category: "student",
    workplaceId: "school",
    shift: null,
    weekendShift: null,
    school: { startMin: 510, endMin: 870, lunchStartMin: 720, lunchEndMin: 760 },
    wakeMin: 405,
    bedMin: 1320,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0,
  },
  child: {
    id: "child",
    label: "Child",
    category: "child",
    workplaceId: null,
    shift: null,
    weekendShift: null,
    school: { startMin: 540, endMin: 720 },
    wakeMin: 420,
    bedMin: 1230,
    outdoorWork: false,
    dinnerStartMin: 1080,
    tavernDinnerChance: 0,
  },
  retiree: {
    id: "retiree",
    label: "Retiree",
    category: "retiree",
    workplaceId: null,
    shift: null,
    weekendShift: null,
    school: null,
    wakeMin: 390,
    bedMin: 1260,
    outdoorWork: false,
    dinnerStartMin: 1050,
    tavernDinnerChance: 0.3,
  },
};

export const ROLE_TEMPLATE: readonly ResidentRole[] = [
  "farmer",
  "student",
  "shopkeeper",
  "baker",
  "guard",
  "child",
  "teacher",
  "carpenter",
  "fisher",
  "retiree",
  "smith",
  "clerk",
  "doctor",
  "tavern_keeper",
  "merchant",
  "tailor",
  "stablehand",
  "farmer",
  "student",
  "child",
  "guard",
  "farmer",
  "retiree",
  "baker",
  "student",
  "farmer",
  "child",
  "fisher",
  "guard",
  "shopkeeper",
  "retiree",
  "student",
  "farmer",
  "carpenter",
  "child",
  "teacher",
  "smith",
  "retiree",
  "clerk",
  "farmer",
  "student",
  "guard",
  "tavern_keeper",
  "merchant",
  "retiree",
  "farmer",
  "child",
  "student",
  "farmer",
  "retiree",
];

/** Primary role skill practiced at work/study and used for job succession. */
export const ROLE_PRIMARY_SKILL: Readonly<Record<ResidentRole, SkillId | null>> = {
  farmer: "farming",
  baker: "cooking",
  fisher: "fishing",
  shopkeeper: "trade",
  merchant: "trade",
  tavern_keeper: "cooking",
  guard: "guarding",
  doctor: "care",
  teacher: "teaching",
  carpenter: "crafting",
  smith: "crafting",
  clerk: "clerical",
  tailor: "crafting",
  stablehand: "husbandry",
  student: "learning",
  child: "learning",
  retiree: null,
};

export function ageGroupForRole(role: ResidentRole): AgeGroup {
  if (role === "child") return "child";
  if (role === "student") return "teen";
  if (role === "retiree") return "elder";
  return "adult";
}

// ---------------------------------------------------------------------------
// Names / homes
// ---------------------------------------------------------------------------

export const HOME_COUNT = 18;

/** Display names for home-01 .. home-18. */
export const HOME_NAMES: readonly string[] = [
  "Cedar Cottage",
  "Willow House",
  "Maple Lodge",
  "Oak End",
  "Harbor View",
  "Rosewood",
  "Fern Bank",
  "Sunrise Cottage",
  "Elm Corner",
  "Brookside",
  "Pine Rest",
  "Hilltop",
  "Meadow Gate",
  "Mill House",
  "Stonecroft",
  "Lark Rise",
  "Ivy Row",
  "Orchard End",
];

/** Given-name pool (used as the second part of Chinese full names). */
export const FIRST_NAMES: readonly string[] = [
  "晓梅", "建国", "秀英", "志强", "丽娜", "文博", "雨桐", "子涵", "明轩", "思远",
  "静怡", "浩然", "嘉怡", "宇航", "欣怡", "俊杰", "佳琪", "晨曦", "语嫣", "天宇",
  "若曦", "子墨", "梦琪", "诗涵", "一鸣", "紫萱", "欣妍", "泽宇", "春燕", "玉兰",
  "国庆", "海洋", "雪梅", "金龙", "美玲", "德明", "淑芬", "卫东", "丽华", "晓东",
];

/** Surname pool (used as the first part of Chinese full names). */
export const LAST_NAMES: readonly string[] = [
  "李", "王", "张", "刘", "陈", "杨", "黄", "赵", "吴", "周",
  "徐", "孙", "马", "朱", "胡", "郭", "何", "高", "林", "罗",
  "郑", "梁", "谢", "宋", "唐",
];

// ---------------------------------------------------------------------------
// Animals
// ---------------------------------------------------------------------------

export interface SpeciesDef {
  species: AnimalSpecies;
  label: string;
  wild: boolean;
  /** Default count within its group (wildlife sums to 100, domestic to 60). */
  baseCount: number;
  /** Calm walk step in tiles per tick (0.05s at 20 Hz; 0.3 = 6 tiles/s). */
  walkSpeed: number;
  /** Run step (fleeing, hunting, chasing) in tiles per tick; always > walkSpeed. */
  runSpeed: number;
  decisionMin: number;
  decisionMax: number;
  fleeRadius: number;
  huntRadius: number;
  huntCooldownTicks: number;
  prey: readonly AnimalSpecies[];
  /** Wolves only hunt during dusk/night. */
  nocturnalHunter: boolean;
  /** Flees when residents/visitors come close. */
  fleesPeople: boolean;
}

export const SPECIES_DEFS: Readonly<Record<AnimalSpecies, SpeciesDef>> = {
  deer: {
    species: "deer",
    label: "Deer",
    wild: true,
    baseCount: 22,
    walkSpeed: townMotionRate(0.22),
    runSpeed: townMotionRate(0.46),
    decisionMin: townTicks(80),
    decisionMax: townTicks(200),
    fleeRadius: 5,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: true,
  },
  rabbit: {
    species: "rabbit",
    label: "Rabbit",
    wild: true,
    baseCount: 34,
    walkSpeed: townMotionRate(0.18),
    runSpeed: townMotionRate(0.4),
    decisionMin: townTicks(50),
    decisionMax: townTicks(140),
    fleeRadius: 4,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: true,
  },
  fox: {
    species: "fox",
    label: "Fox",
    wild: true,
    baseCount: 10,
    walkSpeed: townMotionRate(0.22),
    runSpeed: townMotionRate(0.46),
    decisionMin: townTicks(70),
    decisionMax: townTicks(160),
    fleeRadius: 0,
    huntRadius: 9,
    huntCooldownTicks: townTicks(900),
    prey: ["rabbit", "chicken"],
    nocturnalHunter: false,
    fleesPeople: false,
  },
  wolf: {
    species: "wolf",
    label: "Wolf",
    wild: true,
    baseCount: 6,
    walkSpeed: townMotionRate(0.26),
    runSpeed: townMotionRate(0.52),
    decisionMin: townTicks(80),
    decisionMax: townTicks(190),
    fleeRadius: 0,
    huntRadius: 11,
    huntCooldownTicks: townTicks(900),
    prey: ["deer", "rabbit"],
    nocturnalHunter: true,
    fleesPeople: false,
  },
  bird: {
    species: "bird",
    label: "Bird",
    wild: true,
    baseCount: 28,
    walkSpeed: townMotionRate(0.34),
    runSpeed: townMotionRate(0.62),
    decisionMin: townTicks(35),
    decisionMax: townTicks(110),
    fleeRadius: 3,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: true,
  },
  dog: {
    species: "dog",
    label: "Dog",
    wild: false,
    baseCount: 10,
    walkSpeed: townMotionRate(0.26),
    runSpeed: townMotionRate(0.42),
    decisionMin: townTicks(30),
    decisionMax: townTicks(70),
    fleeRadius: 0,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: false,
  },
  cat: {
    species: "cat",
    label: "Cat",
    wild: false,
    baseCount: 14,
    walkSpeed: townMotionRate(0.15),
    runSpeed: townMotionRate(0.34),
    decisionMin: townTicks(70),
    decisionMax: townTicks(180),
    fleeRadius: 0,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: false,
  },
  cow: {
    species: "cow",
    label: "Cow",
    wild: false,
    baseCount: 8,
    walkSpeed: townMotionRate(0.07),
    runSpeed: townMotionRate(0.15),
    decisionMin: townTicks(140),
    decisionMax: townTicks(300),
    fleeRadius: 0,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: false,
  },
  sheep: {
    species: "sheep",
    label: "Sheep",
    wild: false,
    baseCount: 12,
    walkSpeed: townMotionRate(0.09),
    runSpeed: townMotionRate(0.19),
    decisionMin: townTicks(110),
    decisionMax: townTicks(260),
    fleeRadius: 0,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: false,
  },
  chicken: {
    species: "chicken",
    label: "Chicken",
    wild: false,
    baseCount: 12,
    walkSpeed: townMotionRate(0.07),
    runSpeed: townMotionRate(0.22),
    decisionMin: townTicks(35),
    decisionMax: townTicks(90),
    fleeRadius: 0,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: false,
  },
  horse: {
    species: "horse",
    label: "Horse",
    wild: false,
    baseCount: 4,
    walkSpeed: townMotionRate(0.18),
    runSpeed: townMotionRate(0.42),
    decisionMin: townTicks(100),
    decisionMax: townTicks(220),
    fleeRadius: 0,
    huntRadius: 0,
    huntCooldownTicks: townTicks(0),
    prey: [],
    nocturnalHunter: false,
    fleesPeople: false,
  },
};

export const WILDLIFE_SPECIES: readonly AnimalSpecies[] = ["deer", "rabbit", "fox", "wolf", "bird"];
export const DOMESTIC_SPECIES: readonly AnimalSpecies[] = [
  "dog",
  "cat",
  "cow",
  "sheep",
  "chicken",
  "horse",
];

export interface SpeciesActivityWeights {
  forage: number;
  rest: number;
  move: number;
  social: number;
}

/**
 * Species foraging/activity parameter table (all 11 species share the same
 * base-behavior executor). Durations are expressed in legacy 2400-ticks/day
 * units and scaled at runtime with `townTicks`; ratios are relative to local
 * per-tile forage capacity.
 */
export interface SpeciesForageDef {
  /** Wire-visible label while eating local forage. */
  forageLabel: AnimalBehavior;
  /** Wire-visible label while resting during the active cycle. */
  restLabel: AnimalBehavior;
  /** Wire-visible label while moving/wandering. */
  moveLabel: AnimalBehavior;
  /** Wire-visible label while moving with companions (following/herding). */
  socialLabel: AnimalBehavior;
  /** Chebyshev radius (tiles) of the small local grazing patch; 0 = current tile only. */
  patchRadius: number;
  /** Local patch biomass ratio (0..1 of capacity) at/below which a hungry animal switches patches. */
  depletionThreshold: number;
  /** Base search radius (tiles) for a nearby live forage patch. */
  searchRadius: number;
  /** Ring spacing for the deterministic expanding live-forage search (1 = every ring). */
  searchStep: number;
  /** Max distance from AnimalMotion.homeTile for anchored species; 0 = roam freely. */
  homeRangeRadius: number;
  /** Relative biomass intake multiplier (large grazers process more plant matter than rabbits). */
  intakeScale: number;
  /** Legacy-tick bout lengths (scaled via townTicks at runtime). */
  forageBoutLegacyTicks: number;
  restBoutLegacyTicks: number;
  moveBoutLegacyTicks: number;
  socialBoutLegacyTicks: number;
  /** Satiety below which the animal is hungry and prioritizes foraging. */
  hungerThreshold: number;
  /** Satiety at/above which the animal prefers rest/social over active foraging. */
  satietyTarget: number;
  /** Relative activity budget weights (before heritable strategy modulation). */
  activityWeights: SpeciesActivityWeights;
}

export const SPECIES_FORAGE_DEFS: Readonly<Record<AnimalSpecies, SpeciesForageDef>> = Object.freeze({
  deer: {
    forageLabel: "grazing",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 1,
    depletionThreshold: 0.35,
    searchRadius: 12,
    searchStep: 2,
    homeRangeRadius: 0,
    intakeScale: 2.2,
    forageBoutLegacyTicks: 10,
    restBoutLegacyTicks: 18,
    moveBoutLegacyTicks: 4,
    socialBoutLegacyTicks: 6,
    hungerThreshold: 52,
    satietyTarget: 90,
    activityWeights: { forage: 5, rest: 3, move: 2, social: 2 },
  },
  rabbit: {
    forageLabel: "grazing",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 0,
    depletionThreshold: 0.34,
    searchRadius: 6,
    searchStep: 1,
    homeRangeRadius: 0,
    intakeScale: 1.6,
    forageBoutLegacyTicks: 0.8,
    restBoutLegacyTicks: 2,
    moveBoutLegacyTicks: 1,
    socialBoutLegacyTicks: 1.2,
    hungerThreshold: 52,
    satietyTarget: 90,
    activityWeights: { forage: 5, rest: 2.5, move: 3, social: 1.5 },
  },
  fox: {
    forageLabel: "eating",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "following",
    patchRadius: 0,
    depletionThreshold: 0.3,
    searchRadius: 10,
    searchStep: 1,
    homeRangeRadius: 0,
    intakeScale: 1,
    forageBoutLegacyTicks: 1,
    restBoutLegacyTicks: 4,
    moveBoutLegacyTicks: 2,
    socialBoutLegacyTicks: 2,
    hungerThreshold: 55,
    satietyTarget: 88,
    activityWeights: { forage: 0, rest: 2.2, move: 4, social: 0.8 },
  },
  wolf: {
    forageLabel: "eating",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 0,
    depletionThreshold: 0.3,
    searchRadius: 14,
    searchStep: 2,
    homeRangeRadius: 0,
    intakeScale: 1,
    forageBoutLegacyTicks: 1,
    restBoutLegacyTicks: 5,
    moveBoutLegacyTicks: 2.5,
    socialBoutLegacyTicks: 4,
    hungerThreshold: 55,
    satietyTarget: 90,
    activityWeights: { forage: 0, rest: 2.5, move: 3.5, social: 2.5 },
  },
  bird: {
    forageLabel: "pecking",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 0,
    depletionThreshold: 0.42,
    searchRadius: 8,
    searchStep: 1,
    homeRangeRadius: 0,
    intakeScale: 1.8,
    forageBoutLegacyTicks: 0.5,
    restBoutLegacyTicks: 1.5,
    moveBoutLegacyTicks: 0.8,
    socialBoutLegacyTicks: 1,
    hungerThreshold: 55,
    satietyTarget: 88,
    activityWeights: { forage: 5, rest: 2, move: 3, social: 2 },
  },
  dog: {
    forageLabel: "eating",
    restLabel: "resting",
    moveLabel: "patrolling",
    socialLabel: "following",
    patchRadius: 0,
    depletionThreshold: 0.36,
    searchRadius: 6,
    searchStep: 1,
    homeRangeRadius: 10,
    intakeScale: 1,
    forageBoutLegacyTicks: 0.5,
    restBoutLegacyTicks: 3,
    moveBoutLegacyTicks: 1.2,
    socialBoutLegacyTicks: 1,
    hungerThreshold: 40,
    satietyTarget: 80,
    activityWeights: { forage: 0.8, rest: 3, move: 4, social: 2 },
  },
  cat: {
    forageLabel: "eating",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "following",
    patchRadius: 0,
    depletionThreshold: 0.36,
    searchRadius: 5,
    searchStep: 1,
    homeRangeRadius: 6,
    intakeScale: 1,
    forageBoutLegacyTicks: 0.5,
    restBoutLegacyTicks: 5,
    moveBoutLegacyTicks: 1.5,
    socialBoutLegacyTicks: 2,
    hungerThreshold: 30,
    satietyTarget: 80,
    activityWeights: { forage: 0.5, rest: 5, move: 2, social: 1 },
  },
  cow: {
    forageLabel: "grazing",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 1,
    depletionThreshold: 0.42,
    searchRadius: 10,
    searchStep: 2,
    homeRangeRadius: 0,
    intakeScale: 3,
    forageBoutLegacyTicks: 12,
    restBoutLegacyTicks: 20,
    moveBoutLegacyTicks: 4,
    socialBoutLegacyTicks: 6,
    hungerThreshold: 50,
    satietyTarget: 92,
    activityWeights: { forage: 6, rest: 4, move: 1.5, social: 1.5 },
  },
  sheep: {
    forageLabel: "grazing",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 1,
    depletionThreshold: 0.44,
    searchRadius: 8,
    searchStep: 2,
    homeRangeRadius: 0,
    intakeScale: 2.8,
    forageBoutLegacyTicks: 9,
    restBoutLegacyTicks: 16,
    moveBoutLegacyTicks: 3,
    socialBoutLegacyTicks: 5,
    hungerThreshold: 50,
    satietyTarget: 90,
    activityWeights: { forage: 6, rest: 3.5, move: 2, social: 3 },
  },
  chicken: {
    forageLabel: "pecking",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 0,
    depletionThreshold: 0.42,
    searchRadius: 4,
    searchStep: 1,
    homeRangeRadius: 8,
    intakeScale: 1,
    forageBoutLegacyTicks: 0.4,
    restBoutLegacyTicks: 1.2,
    moveBoutLegacyTicks: 0.5,
    socialBoutLegacyTicks: 0.8,
    hungerThreshold: 55,
    satietyTarget: 90,
    activityWeights: { forage: 6, rest: 2.5, move: 2.5, social: 2 },
  },
  horse: {
    forageLabel: "grazing",
    restLabel: "resting",
    moveLabel: "wandering",
    socialLabel: "herding",
    patchRadius: 1,
    depletionThreshold: 0.42,
    searchRadius: 12,
    searchStep: 2,
    homeRangeRadius: 0,
    intakeScale: 3.2,
    forageBoutLegacyTicks: 10,
    restBoutLegacyTicks: 18,
    moveBoutLegacyTicks: 3,
    socialBoutLegacyTicks: 5,
    hungerThreshold: 50,
    satietyTarget: 92,
    activityWeights: { forage: 5.5, rest: 3, move: 2.5, social: 1.5 },
  },
});

// ---------------------------------------------------------------------------
// Heritable genomes, lifecycle and forage/ecology definitions
// ---------------------------------------------------------------------------

/** Pair of diploid alleles (integer 0..1000) for one gene locus. */
export type DiploidPair = [number, number];

export type AnimalGeneLocus =
  | "speed"
  | "fearfulness"
  | "sociability"
  | "metabolism"
  | "foraging"
  | "fertility"
  | "longevity"
  | "size"
  | "coat";

export const ANIMAL_GENE_LOCI: readonly AnimalGeneLocus[] = [
  "speed",
  "fearfulness",
  "sociability",
  "metabolism",
  "foraging",
  "fertility",
  "longevity",
  "size",
  "coat",
];

export interface GeneMeta {
  id: string;
  label: string;
  zh: string;
  effect: string;
}

export const ANIMAL_GENE_META: Readonly<Record<AnimalGeneLocus, GeneMeta>> = {
  speed: {
    id: "speed",
    label: "Speed",
    zh: "速度",
    effect: "movement, flee and chase speed multiplier (0.75..1.25)",
  },
  fearfulness: {
    id: "fearfulness",
    label: "Fearfulness",
    zh: "警觉",
    effect: "flee-radius multiplier and fear reactivity (0.8..1.2)",
  },
  sociability: {
    id: "sociability",
    label: "Sociability",
    zh: "群居性",
    effect: "buddy/herd attraction and crowding tolerance",
  },
  metabolism: {
    id: "metabolism",
    label: "Metabolism",
    zh: "代谢",
    effect: "satiety decay rate (higher = faster drain)",
  },
  foraging: {
    id: "foraging",
    label: "Foraging",
    zh: "觅食",
    effect: "biomass intake efficiency and satiety gain",
  },
  fertility: {
    id: "fertility",
    label: "Fertility",
    zh: "繁殖力",
    effect: "conception chance, litter size and mating cooldown",
  },
  longevity: {
    id: "longevity",
    label: "Longevity",
    zh: "寿命",
    effect: "lifespan multiplier (0.8..1.25)",
  },
  size: {
    id: "size",
    label: "Body Size",
    zh: "体型",
    effect: "capture reach, satiety demand and visual scale hint",
  },
  coat: {
    id: "coat",
    label: "Coat Hue",
    zh: "毛色",
    effect: "neutral visual/drift marker (no fitness effect)",
  },
};

export type ResidentGeneLocus =
  | "fearfulness"
  | "sociability"
  | "diligence"
  | "curiosity"
  | "metabolism";

export const RESIDENT_GENE_LOCI: readonly ResidentGeneLocus[] = [
  "fearfulness",
  "sociability",
  "diligence",
  "curiosity",
  "metabolism",
];

export const RESIDENT_GENE_META: Readonly<Record<ResidentGeneLocus, GeneMeta>> = {
  fearfulness: {
    id: "fearfulness",
    label: "Fearfulness",
    zh: "警觉",
    effect: "emotional sensitivity, fear baseline and weather-wariness",
  },
  sociability: {
    id: "sociability",
    label: "Sociability",
    zh: "社交性",
    effect: "friend count, trait weighting and social/group venue preference",
  },
  diligence: {
    id: "diligence",
    label: "Diligence",
    zh: "勤勉",
    effect: "diligent trait weighting and errand/work place affinity",
  },
  curiosity: {
    id: "curiosity",
    label: "Curiosity",
    zh: "好奇心",
    effect: "outdoorsy trait weighting and leisure/new-POI preference",
  },
  metabolism: {
    id: "metabolism",
    label: "Metabolism",
    zh: "代谢",
    effect: "slight hunger/thirst/energy need-rate multiplier (0.9..1.1)",
  },
};

export type AnimalSex = "male" | "female";
export type AnimalAgeClass = "juvenile" | "adult" | "elder";

export type ForageBiome =
  | "grass"
  | "meadow"
  | "forest"
  | "deep_forest"
  | "wetland"
  | "orchard"
  | "farmland"
  | "pasture"
  | "yard";

export const FORAGE_BIOMES: readonly ForageBiome[] = [
  "grass",
  "meadow",
  "forest",
  "deep_forest",
  "wetland",
  "orchard",
  "farmland",
  "pasture",
  "yard",
];

export interface SpeciesLifecycleDef {
  /** Ticks from birth to reproductive maturity (20 tps, 2400 ticks/day). */
  maturityTicks: number;
  /** Base adult lifespan in ticks before longevity phenotype scaling. */
  lifespanTicks: number;
  /** Base gestation in ticks before fertility scaling. */
  gestationTicks: number;
  /** Base post-conception mating cooldown in ticks. */
  matingCooldownTicks: number;
  /** Maximum litter size (at high fertility). */
  maxLitter: number;
  /** Household pets are provisioned daily and may scavenge from yard/grass. */
  pet: boolean;
  /** Forage biomes this species can eat from (empty for strict predators). */
  forageBiomes: readonly ForageBiome[];
}

export const SPECIES_LIFECYCLE: Readonly<Record<AnimalSpecies, SpeciesLifecycleDef>> = {
  deer: {
    maturityTicks: townTicks(3600),
    lifespanTicks: townTicks(57600),
    gestationTicks: townTicks(1800),
    matingCooldownTicks: townTicks(3600),
    maxLitter: 2,
    pet: false,
    forageBiomes: ["deep_forest", "forest", "meadow", "grass"],
  },
  rabbit: {
    maturityTicks: townTicks(2400),
    lifespanTicks: townTicks(48000),
    gestationTicks: townTicks(1200),
    matingCooldownTicks: townTicks(2400),
    maxLitter: 4,
    pet: false,
    forageBiomes: ["meadow", "grass", "farmland", "orchard", "forest"],
  },
  fox: {
    maturityTicks: townTicks(3600),
    lifespanTicks: townTicks(57600),
    gestationTicks: townTicks(1800),
    matingCooldownTicks: townTicks(3600),
    maxLitter: 3,
    pet: false,
    forageBiomes: [],
  },
  wolf: {
    maturityTicks: townTicks(4800),
    lifespanTicks: townTicks(67200),
    gestationTicks: townTicks(2400),
    matingCooldownTicks: townTicks(4800),
    maxLitter: 3,
    pet: false,
    forageBiomes: [],
  },
  bird: {
    maturityTicks: townTicks(2400),
    lifespanTicks: townTicks(48000),
    gestationTicks: townTicks(1200),
    matingCooldownTicks: townTicks(2400),
    maxLitter: 2,
    pet: false,
    forageBiomes: ["meadow", "wetland", "orchard", "farmland", "grass", "forest", "deep_forest"],
  },
  dog: {
    maturityTicks: townTicks(3600),
    lifespanTicks: townTicks(67200),
    gestationTicks: townTicks(1800),
    matingCooldownTicks: townTicks(3600),
    maxLitter: 3,
    pet: true,
    forageBiomes: ["yard", "grass"],
  },
  cat: {
    maturityTicks: townTicks(3600),
    lifespanTicks: townTicks(67200),
    gestationTicks: townTicks(1800),
    matingCooldownTicks: townTicks(3600),
    maxLitter: 3,
    pet: true,
    forageBiomes: ["yard", "grass"],
  },
  cow: {
    maturityTicks: townTicks(4800),
    lifespanTicks: townTicks(67200),
    gestationTicks: townTicks(2400),
    matingCooldownTicks: townTicks(4800),
    maxLitter: 2,
    pet: false,
    forageBiomes: ["pasture", "grass", "meadow"],
  },
  sheep: {
    maturityTicks: townTicks(3600),
    lifespanTicks: townTicks(57600),
    gestationTicks: townTicks(1800),
    matingCooldownTicks: townTicks(3600),
    maxLitter: 2,
    pet: false,
    forageBiomes: ["pasture", "grass", "meadow"],
  },
  chicken: {
    maturityTicks: townTicks(2400),
    lifespanTicks: townTicks(48000),
    gestationTicks: townTicks(1200),
    matingCooldownTicks: townTicks(2400),
    maxLitter: 3,
    pet: false,
    forageBiomes: ["yard", "farmland", "orchard", "meadow", "grass"],
  },
  horse: {
    maturityTicks: townTicks(4800),
    lifespanTicks: townTicks(67200),
    gestationTicks: townTicks(2400),
    matingCooldownTicks: townTicks(4800),
    maxLitter: 2,
    pet: false,
    forageBiomes: ["pasture", "grass", "meadow"],
  },
};

/** Relative forage density per map tile (capacity = tiles * density). */
export const FORAGE_BIOME_DENSITY: Readonly<Record<ForageBiome, number>> = {
  grass: 0.8,
  meadow: 1.0,
  forest: 0.9,
  deep_forest: 0.75,
  wetland: 0.9,
  orchard: 1.2,
  farmland: 1.2,
  pasture: 1.4,
  yard: 4.0,
};

/**
 * Allocate `total` animals across species proportionally to their base counts
 * using largest remainder, deterministic tie-break by list order.
 */
export function allocateSpeciesCounts(
  total: number,
  species: readonly AnimalSpecies[],
): Record<string, number> {
  const result: Record<string, number> = {};
  const baseTotal = species.reduce((sum, s) => sum + SPECIES_DEFS[s].baseCount, 0);
  if (total <= 0 || baseTotal <= 0) {
    for (const s of species) result[s] = 0;
    return result;
  }
  const entries = species.map((s, index) => {
    const exact = (total * SPECIES_DEFS[s].baseCount) / baseTotal;
    const floor = Math.floor(exact);
    return { species: s, index, floor, remainder: exact - floor };
  });
  let assigned = entries.reduce((sum, entry) => sum + entry.floor, 0);
  for (const entry of entries) result[entry.species] = entry.floor;
  const byRemainder = entries
    .slice()
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  let cursor = 0;
  while (assigned < total && byRemainder.length > 0) {
    const entry = byRemainder[cursor % byRemainder.length]!;
    result[entry.species] = (result[entry.species] ?? 0) + 1;
    assigned += 1;
    cursor += 1;
  }
  return result;
}

/** Default initial behavior when an animal spawns or is restocked. */
export function initialAnimalBehavior(species: AnimalSpecies): AnimalBehavior {
  switch (species) {
    case "deer":
    case "cow":
    case "sheep":
    case "horse":
      return "grazing";
    case "chicken":
      return "pecking";
    case "dog":
      return "patrolling";
    case "cat":
      return "resting";
    case "fox":
    case "wolf":
    case "rabbit":
    case "bird":
      return "wandering";
  }
}

export function defaultWildlifeCounts(): Record<AnimalSpecies, number> {
  return allocateSpeciesCounts(100, WILDLIFE_SPECIES) as Record<AnimalSpecies, number>;
}

export function defaultDomesticCounts(): Record<AnimalSpecies, number> {
  return allocateSpeciesCounts(60, DOMESTIC_SPECIES) as Record<AnimalSpecies, number>;
}

// ---------------------------------------------------------------------------
// Creature preferences, traits and emotions
// ---------------------------------------------------------------------------

export type ResidentTrait = "socialite" | "homebody" | "outdoorsy" | "diligent";
export const RESIDENT_TRAITS: readonly ResidentTrait[] = [
  "socialite",
  "homebody",
  "outdoorsy",
  "diligent",
];

// ---------------------------------------------------------------------------
// Long-term memory, dynamic relationships and skills (roadmap 1.7)
// ---------------------------------------------------------------------------

/** Role-relevant and general resident skills (integers 0..100 persisted). */
export type SkillId =
  | "farming"
  | "cooking"
  | "fishing"
  | "trade"
  | "guarding"
  | "care"
  | "teaching"
  | "crafting"
  | "clerical"
  | "husbandry"
  | "learning"
  | "social";

export const SKILL_IDS: readonly SkillId[] = [
  "farming",
  "cooking",
  "fishing",
  "trade",
  "guarding",
  "care",
  "teaching",
  "crafting",
  "clerical",
  "husbandry",
  "learning",
  "social",
];

export interface SkillMeta {
  id: SkillId;
  label: string;
  zh: string;
}

export const SKILL_META: Readonly<Record<SkillId, SkillMeta>> = {
  farming: { id: "farming", label: "Farming", zh: "农耕" },
  cooking: { id: "cooking", label: "Cooking", zh: "烹饪" },
  fishing: { id: "fishing", label: "Fishing", zh: "捕鱼" },
  trade: { id: "trade", label: "Trade", zh: "商贸" },
  guarding: { id: "guarding", label: "Guarding", zh: "守卫" },
  care: { id: "care", label: "Care / Medicine", zh: "医护" },
  teaching: { id: "teaching", label: "Teaching", zh: "教学" },
  crafting: { id: "crafting", label: "Crafting", zh: "工艺" },
  clerical: { id: "clerical", label: "Clerical", zh: "文书" },
  husbandry: { id: "husbandry", label: "Animal Husbandry", zh: "畜牧" },
  learning: { id: "learning", label: "Learning / Study", zh: "学识" },
  social: { id: "social", label: "Social / Communication", zh: "社交" },
};

export type MemoryKind =
  | "social"
  | "conflict"
  | "help"
  | "work"
  | "study"
  | "meal"
  | "leisure"
  | "shelter"
  | "wedding"
  | "birth"
  | "death"
  | "milestone"
  | "illness"
  | "recovery"
  | "clinic"
  | "hazard"
  | "incident";

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "social",
  "conflict",
  "help",
  "work",
  "study",
  "meal",
  "leisure",
  "shelter",
  "wedding",
  "birth",
  "death",
  "milestone",
  "illness",
  "recovery",
  "clinic",
  "hazard",
  "incident",
];

export type RelationshipKind =
  | "stranger"
  | "acquaintance"
  | "friend"
  | "close_friend"
  | "rival";

export const RELATIONSHIP_KINDS: readonly RelationshipKind[] = [
  "stranger",
  "acquaintance",
  "friend",
  "close_friend",
  "rival",
];

export type MealVenue = "home" | "tavern" | "bakery";
export const MEAL_VENUES: readonly MealVenue[] = ["home", "tavern", "bakery"];

/** Candidate place ids for resident favorites (all are valid map places). */
export const RESIDENT_SOCIAL_PLACE_POOL: readonly string[] = [
  "plaza",
  "tavern",
  "pond",
  "orchard",
  "library",
  "home",
  "market",
];
export const RESIDENT_LEISURE_PLACE_POOL: readonly string[] = [
  "plaza",
  "pond",
  "orchard",
  "library",
  "home",
  "tavern",
  "market",
  "fishery",
  "north-meadow",
  "south-grove",
  "great-woods",
  "old-oak",
  "marsh",
  "wildflower-meadow",
  "hilltop",
];

/** Shared emotion axes (integers 0..100, persisted & replicated). */
export type EmotionKey = "fear" | "joy" | "anger" | "sadness" | "disgust";
export const EMOTION_KEYS: readonly EmotionKey[] = ["fear", "joy", "anger", "sadness", "disgust"];

export type AnimalBiomePreference =
  | "forest"
  | "deep_forest"
  | "grass"
  | "meadow"
  | "wetland"
  | "rock"
  | "farmland"
  | "orchard"
  | "pasture"
  | "yard"
  | "home"
  | "plaza"
  | "sand";
export const ANIMAL_BIOME_PREFERENCES: readonly AnimalBiomePreference[] = [
  "forest",
  "deep_forest",
  "grass",
  "meadow",
  "wetland",
  "rock",
  "farmland",
  "orchard",
  "pasture",
  "yard",
  "home",
  "plaza",
  "sand",
];
export type AnimalRestPreference =
  | "forest"
  | "deep_forest"
  | "grass"
  | "meadow"
  | "wetland"
  | "rock"
  | "farmland"
  | "orchard"
  | "pasture"
  | "yard"
  | "home"
  | "sand";
export const ANIMAL_REST_PREFERENCES: readonly AnimalRestPreference[] = [
  "forest",
  "deep_forest",
  "grass",
  "meadow",
  "wetland",
  "rock",
  "farmland",
  "orchard",
  "pasture",
  "yard",
  "home",
  "sand",
];
export type AnimalActivityCycle = "diurnal" | "crepuscular" | "nocturnal";
export const ANIMAL_ACTIVITY_CYCLES: readonly AnimalActivityCycle[] = [
  "diurnal",
  "crepuscular",
  "nocturnal",
];

/** Species-compatible favorite biomes (preference is always drawn from this set). */
export const SPECIES_PREFERENCE_BIOMES: Readonly<
  Record<AnimalSpecies, readonly AnimalBiomePreference[]>
> = {
  deer: ["deep_forest", "forest", "meadow", "grass"],
  rabbit: ["meadow", "grass", "farmland", "forest", "orchard"],
  fox: ["orchard", "wetland", "forest", "deep_forest", "meadow"],
  wolf: ["deep_forest", "forest", "meadow"],
  bird: ["meadow", "wetland", "forest", "deep_forest", "orchard", "grass"],
  dog: ["home", "grass", "plaza", "yard", "meadow"],
  cat: ["home", "grass", "sand", "forest", "orchard", "meadow", "rock"],
  cow: ["pasture"],
  sheep: ["pasture"],
  chicken: ["yard", "grass", "farmland", "meadow", "orchard"],
  horse: ["pasture"],
};

export const SPECIES_PREFERENCE_RESTS: Readonly<
  Record<AnimalSpecies, readonly AnimalRestPreference[]>
> = {
  deer: ["deep_forest", "forest", "meadow"],
  rabbit: ["meadow", "grass", "farmland", "forest", "orchard"],
  fox: ["deep_forest", "forest", "orchard", "wetland"],
  wolf: ["deep_forest", "forest"],
  bird: ["forest", "deep_forest", "orchard", "meadow", "wetland"],
  dog: ["home", "grass", "yard", "meadow"],
  cat: ["home", "grass", "sand", "orchard", "meadow", "rock"],
  cow: ["pasture"],
  sheep: ["pasture"],
  chicken: ["yard", "orchard", "farmland"],
  horse: ["pasture"],
};

/** Species activity-cycle tendencies (one is picked deterministically per animal). */
export const SPECIES_ACTIVITY_CYCLES: Readonly<
  Record<AnimalSpecies, readonly AnimalActivityCycle[]>
> = {
  deer: ["crepuscular", "diurnal", "diurnal"],
  rabbit: ["crepuscular", "crepuscular", "nocturnal"],
  fox: ["nocturnal", "crepuscular", "diurnal"],
  wolf: ["nocturnal", "crepuscular", "nocturnal"],
  bird: ["diurnal", "diurnal", "crepuscular"],
  dog: ["diurnal", "diurnal", "crepuscular"],
  cat: ["nocturnal", "crepuscular", "diurnal"],
  cow: ["diurnal"],
  sheep: ["diurnal"],
  chicken: ["diurnal"],
  horse: ["diurnal"],
};

/** Sociability range [min, max] (0..100) used when generating animal preferences. */
export const SPECIES_SOCIABILITY_RANGE: Readonly<Record<AnimalSpecies, readonly [number, number]>> = {
  deer: [55, 95],
  rabbit: [30, 75],
  fox: [10, 55],
  wolf: [60, 95],
  bird: [55, 95],
  dog: [50, 90],
  cat: [10, 60],
  cow: [45, 90],
  sheep: [65, 98],
  chicken: [50, 90],
  horse: [45, 85],
};

export const PREFERENCE_WEATHER_WEIGHTS: readonly (readonly [WeatherKind, number])[] = [
  ["clear", 0.38],
  ["overcast", 0.24],
  ["rain", 0.22],
  ["storm", 0.16],
];

// Emotion thresholds used by decision rules.
export const RESIDENT_FEAR_SAFE_THRESHOLD = 65;
export const RESIDENT_ANGER_AVOID_SOCIAL_THRESHOLD = 65;
export const RESIDENT_SADNESS_COMFORT_THRESHOLD = 60;
export const RESIDENT_DISGUST_WASH_THRESHOLD = 55;
export const RESIDENT_JOY_BOOST_THRESHOLD = 65;
export const ANIMAL_HIGH_FEAR_THRESHOLD = 60;
export const ANIMAL_HIGH_ANGER_THRESHOLD = 60;
export const ANIMAL_HIGH_SADNESS_THRESHOLD = 60;
export const ANIMAL_HIGH_JOY_THRESHOLD = 60;
export const ANIMAL_HIGH_DISGUST_THRESHOLD = 50;

// ---------------------------------------------------------------------------
// Needs / movement / interaction tuning
// ---------------------------------------------------------------------------

export const NEEDS_MAX = 100;
export const INITIAL_NEEDS = {
  hunger: 82,
  thirst: 80,
  energy: 92,
  social: 70,
  hygiene: 88,
} as const;

/** Per-tick decay rates while awake (scaled to the live tick rate; integer needs are accumulated). */
export const NEED_RATES = {
  hunger: townRate(-0.06),
  thirst: townRate(-0.065),
  energy: townRate(-0.055),
  social: townRate(-0.028),
  hygiene: townRate(-0.03),
} as const;

export const SLEEP_RATES = {
  hunger: townRate(-0.02),
  thirst: townRate(-0.03),
  energy: townRate(0.11),
  social: townRate(-0.005),
  hygiene: townRate(-0.008),
} as const;

/**
 * Active socializing adds this on top of the awake social decay (net +0.112
 * per tick alone, +0.172 with company; planned social time stops at
 * social >= 92). A typical 2h evening social session offsets roughly 30-35
 * points of the ~46/day social decay; company, co-location and encounters
 * cover the rest, keeping social in a moderate, naturally varying band.
 */
export const SOCIALIZING_SOCIAL_BONUS = townRate(0.14);
/** Extra social gain while socializing with at least one other resident at the same place. */
export const SOCIAL_COMPANY_BONUS = townRate(0.06);
/**
 * Passive social contact while awake indoors with at least one other awake
 * resident at the same place (family meals/evening at home, tavern/library
 * company, sheltering together): offsets most of the awake social decay.
 */
export const COLOCATED_SOCIAL_BONUS = townRate(0.02);
/** Immediate social boost for both participants when a social encounter fires. */
export const SOCIAL_ENCOUNTER_BOOST = 5;
export const SOCIAL_COMPANY_RADIUS = 3;
export const RESTING_ENERGY_BONUS = townRate(0.25);

/**
 * Places treated as indoor social venues: planned socializing there works in
 * bad weather, and `sheltering` at one counts as socializing for needs/events.
 */
export const SOCIAL_VENUE_PLACE_IDS: readonly string[] = ["tavern", "library"];
export function isSocialVenuePlace(placeId: string | null): boolean {
  return placeId !== null && SOCIAL_VENUE_PLACE_IDS.includes(placeId);
}

export const URGENT_HUNGER = 22;
export const URGENT_THIRST = 22;
export const URGENT_HYGIENE = 28;
export const URGENT_SOCIAL = 18;
export const URGENT_ENERGY = 8;
export const NAP_RECOVER_ENERGY = 40;
export const REST_ENERGY_THRESHOLD = 35;
export const REST_COOLDOWN_TICKS = townTicks(400);

/** Backwards-compatible alias for the resident walking step. */
export const RESIDENT_STEP = RESIDENT_WALK_STEP;
/** Visitor walking/running steps: legacy keeps the old 0.7/1.05; scaled modes use interactive minimums. */
export const VISITOR_WALK_STEP = TOWN_TIME_SCALE <= 1
  ? townRate(0.7)
  : Math.max(VISITOR_INTERACTIVE_WALK_STEP, townMotionRate(0.7));
export const VISITOR_RUN_STEP = TOWN_TIME_SCALE <= 1
  ? townRate(1.05)
  : Math.max(VISITOR_INTERACTIVE_RUN_STEP, townMotionRate(1.05));
/** Backwards-compatible alias for the visitor walking step. */
export const VISITOR_STEP = VISITOR_WALK_STEP;
export const VISITOR_RADIUS = 0.28;
export const AGE_SPEED_FACTOR: Readonly<Record<AgeGroup, number>> = {
  child: 0.85,
  teen: 0.95,
  adult: 1,
  elder: 0.75,
};

export const COMMUTE_MARGIN_MINUTES = 8;
export const COMMUTE_DISTANCE_FACTOR = 0.8;
export const BREAKFAST_WINDOW_MINUTES = 40;
export const BREAKFAST_HUNGER_THRESHOLD = 86;
export const LUNCH_HUNGER_THRESHOLD = 86;
export const DINNER_HUNGER_THRESHOLD = 88;
export const DINNER_WINDOW_MINUTES = 60;

export const EAT_DURATION_TICKS = townTicks(12);
export const DRINK_DURATION_TICKS = townTicks(6);
export const WASH_DURATION_TICKS = townTicks(12);
export const SHOP_DURATION_TICKS = townTicks(20);
export const REST_DURATION_TICKS = townTicks(40);
export const SHELTER_STAY_TICKS = 0; // sheltering lasts while the weather is bad

export const EAT_RESTORE_HOME = 48;
export const EAT_RESTORE_TAVERN = 55;
export const EAT_RESTORE_BAKERY = 38;
export const EAT_RESTORE_PACKED = 42;
export const EAT_THIRST_RESTORE = 22;
export const DRINK_RESTORE = 45;
export const WASH_RESTORE = 62;
/** Morning wash-up window starts at wake and lasts this many game minutes. */
export const MORNING_WASH_WINDOW_MINUTES = 50;
/** Morning wash happens only when hygiene is below this value (skips if already clean). */
export const MORNING_WASH_THRESHOLD = 86;
export const REST_RESTORE = 10; // via RESTING_ENERGY_BONUS over 40 ticks

export const LUNCH_OUT_MAX_TILES = 8; // nearest food place within this distance of work
export const LUNCH_OUT_CHANCE = 0.4;
export const SHOP_CHANCE_PER_DAY = 0.85;
export const TAVERN_DINNER_BONUS = 0.15;

export const SOCIAL_EVENT_COOLDOWN_TICKS = townTicks(400);
export const MEAL_EVENT_COOLDOWN_TICKS = townTicks(18);
export const WORK_EVENT_COOLDOWN_TICKS = townTicks(8);
export const SHELTER_EVENT_COOLDOWN_TICKS = townTicks(40);
export const MAX_TOWN_EVENTS_PER_TICK = 4; // operational per-tick budget (not game time)

export const HUNT_EAT_TICKS = townTicks(40);
export const FLEE_DURATION_TICKS = townTicks(35);
export const FLEE_CHECK_INTERVAL = townTicks(12);
export const HUNT_CHECK_INTERVAL = townTicks(50);
export const RESTOCK_MAX_WILD_PER_DAY = 2;
export const RESTOCK_MAX_DOMESTIC_PER_DAY = 2;

export const ANIMAL_PREY_FOR_FLEE: readonly AnimalSpecies[] = ["fox", "wolf"];

export const TOWN_RESTOCK_CHECK_EVERY_TICKS = 1; // operational (unused legacy constant)

// ---------------------------------------------------------------------------
// Economy: goods, crops, production recipes, wages (roadmap 2.1)
// ---------------------------------------------------------------------------

/** Tradeable/consumable goods (code-first definitions; no JSON content). */
export type GoodId =
  | "grain"
  | "flour"
  | "vegetables"
  | "eggs"
  | "milk"
  | "wool"
  | "fish"
  | "bread"
  | "meal"
  | "ale"
  | "cloth"
  | "clothes"
  | "timber"
  | "furniture";

export const GOOD_IDS: readonly GoodId[] = [
  "grain",
  "flour",
  "vegetables",
  "eggs",
  "milk",
  "wool",
  "fish",
  "bread",
  "meal",
  "ale",
  "cloth",
  "clothes",
  "timber",
  "furniture",
];

export interface GoodDef {
  id: GoodId;
  label: string;
  zh: string;
  /** Retail reference price in integer coins (bounds scale from this). */
  basePrice: number;
  /** Target town stock at the default 50-resident scale (scaled by population). */
  targetStock: number;
  /** True for food/serving goods that can satisfy a home meal. */
  food: boolean;
}

export const GOOD_DEFS: Readonly<Record<GoodId, GoodDef>> = {
  grain: { id: "grain", label: "Grain", zh: "谷物", basePrice: 2, targetStock: 24, food: true },
  flour: { id: "flour", label: "Flour", zh: "面粉", basePrice: 2, targetStock: 12, food: true },
  vegetables: { id: "vegetables", label: "Vegetables", zh: "蔬菜", basePrice: 2, targetStock: 24, food: true },
  eggs: { id: "eggs", label: "Eggs", zh: "鸡蛋", basePrice: 2, targetStock: 16, food: true },
  milk: { id: "milk", label: "Milk", zh: "牛奶", basePrice: 2, targetStock: 16, food: true },
  wool: { id: "wool", label: "Wool", zh: "羊毛", basePrice: 2, targetStock: 14, food: false },
  fish: { id: "fish", label: "Fish", zh: "鱼", basePrice: 2, targetStock: 16, food: true },
  bread: { id: "bread", label: "Bread", zh: "面包", basePrice: 2, targetStock: 18, food: true },
  meal: { id: "meal", label: "Cooked Meal", zh: "餐食", basePrice: 3, targetStock: 16, food: true },
  ale: { id: "ale", label: "Ale", zh: "麦酒", basePrice: 3, targetStock: 12, food: false },
  cloth: { id: "cloth", label: "Cloth", zh: "布匹", basePrice: 3, targetStock: 10, food: false },
  clothes: { id: "clothes", label: "Clothes", zh: "衣物", basePrice: 6, targetStock: 5, food: false },
  timber: { id: "timber", label: "Timber", zh: "木材", basePrice: 2, targetStock: 12, food: false },
  furniture: { id: "furniture", label: "Furniture", zh: "家具", basePrice: 8, targetStock: 3, food: false },
};

/** Preferred order when a household meal is taken from the shared pantry. */
export const FOOD_GOODS: readonly GoodId[] = [
  "meal",
  "bread",
  "fish",
  "vegetables",
  "eggs",
  "milk",
  "grain",
  "flour",
];

/** Goods bought on grocery errands (shop/market/bakery). */
export const GROCERY_GOODS: readonly GoodId[] = [
  "bread",
  "vegetables",
  "eggs",
  "milk",
  "fish",
  "grain",
];

/** Goods the central market imports from the external caravan when short. */
export const IMPORTABLE_GOODS: readonly GoodId[] = [
  "grain",
  "vegetables",
  "eggs",
  "milk",
  "wool",
  "fish",
  "bread",
  "timber",
];

/** Daily full-attendance base wage per role (integer coins). */
export const ROLE_DAILY_WAGE: Readonly<Record<ResidentRole, number>> = {
  farmer: 9,
  baker: 10,
  fisher: 9,
  shopkeeper: 10,
  merchant: 10,
  tavern_keeper: 10,
  guard: 9,
  doctor: 11,
  teacher: 10,
  carpenter: 9,
  smith: 10,
  clerk: 9,
  tailor: 9,
  stablehand: 9,
  student: 0,
  child: 0,
  retiree: 0,
};

/** Private (self-financing) workplaces; all other worker roles are civic/treasury. */
export const PRIVATE_WORKPLACES: readonly string[] = [
  "farm-field",
  "stable",
  "riverbank",
  "bakery",
  "tavern",
  "market",
  "shop",
  "tailor",
  "carpentry",
];

export function isPublicRole(role: ResidentRole): boolean {
  return ROLE_DEFS[role].category === "worker" && !PRIVATE_WORKPLACES.includes(ROLE_DEFS[role].workplaceId ?? "");
}

export function isPrivateWorkplace(workplaceId: string | null): boolean {
  return workplaceId !== null && PRIVATE_WORKPLACES.includes(workplaceId);
}

/** Deterministic founder starting wallet by role/age (no wallets for newborns). */
export function initialResidentWallet(
  seed: number,
  info: Pick<{ id: string; role: ResidentRole; ageGroup: AgeGroup }, "id" | "role" | "ageGroup">,
): number {
  const h = hashString(info.id);
  if (info.role === "child" || info.ageGroup === "child") return 2 + (hash32(seed, h, 0xe0) % 3);
  if (info.role === "student" || info.ageGroup === "teen") return 5 + (hash32(seed, h, 0xe1) % 4);
  if (info.role === "retiree" || info.ageGroup === "elder") return 22 + (hash32(seed, h, 0xe2) % 7);
  return 12 + (hash32(seed, h, 0xe3) % 9);
}

export type CropKind = "wheat" | "vegetables";
export const CROP_KINDS: readonly CropKind[] = ["wheat", "vegetables"];
export type CropStage = "fallow" | "growing" | "ripe";

export interface CropDef {
  id: CropKind;
  label: string;
  zh: string;
  good: GoodId;
  /** Days at neutral weather/season to reach ripe (100 growth). */
  growDays: number;
  /** Base harvest yield per plot at full health/skill. */
  baseYield: number;
}

export const CROP_DEFS: Readonly<Record<CropKind, CropDef>> = {
  wheat: { id: "wheat", label: "Wheat", zh: "小麦", good: "grain", growDays: 4, baseYield: 22 },
  vegetables: { id: "vegetables", label: "Vegetables", zh: "蔬菜", good: "vegetables", growDays: 5, baseYield: 20 },
};

export interface ProductionRecipeDef {
  id: string;
  label: string;
  inputs: Partial<Record<GoodId, number>>;
  outputs: Partial<Record<GoodId, number>>;
  /** Production batches per unit of full-attendance labor (before skill factor). */
  batchesPerLabor: number;
}

/**
 * Code-first workplace recipes. `farm-field` (crops), `market` and `shop`
 * (commerce) intentionally have no transform recipes.
 */
export const WORKPLACE_RECIPES: Readonly<Record<string, readonly ProductionRecipeDef[]>> = {
  stable: [
    {
      id: "livestock",
      label: "Livestock produce",
      inputs: { grain: 1 },
      outputs: { eggs: 5, milk: 4, wool: 3 },
      batchesPerLabor: 6,
    },
  ],
  riverbank: [
    {
      id: "fishing",
      label: "Fishing",
      inputs: {},
      outputs: { fish: 8 },
      batchesPerLabor: 5,
    },
  ],
  bakery: [
    {
      id: "mill",
      label: "Mill grain to flour",
      inputs: { grain: 2 },
      outputs: { flour: 2 },
      batchesPerLabor: 4,
    },
    {
      id: "bake",
      label: "Bake flour to bread",
      inputs: { flour: 2 },
      outputs: { bread: 4 },
      batchesPerLabor: 4,
    },
  ],
  tavern: [
    {
      id: "cook",
      label: "Cook meals",
      inputs: { vegetables: 2, grain: 1, eggs: 1 },
      outputs: { meal: 5 },
      batchesPerLabor: 2.5,
    },
    {
      id: "brew",
      label: "Brew ale",
      inputs: { grain: 2 },
      outputs: { ale: 4 },
      batchesPerLabor: 0.5,
    },
  ],
  tailor: [
    {
      id: "weave",
      label: "Weave cloth",
      inputs: { wool: 2 },
      outputs: { cloth: 2 },
      batchesPerLabor: 2,
    },
    {
      id: "sew",
      label: "Sew clothes",
      inputs: { cloth: 2 },
      outputs: { clothes: 1 },
      batchesPerLabor: 2.5,
    },
  ],
  carpentry: [
    {
      id: "furniture",
      label: "Craft furniture",
      inputs: { timber: 2 },
      outputs: { furniture: 1 },
      batchesPerLabor: 1.2,
    },
  ],
};

// ---------------------------------------------------------------------------
// Building interiors & housing (roadmap 2.2)
// ---------------------------------------------------------------------------

/** Access policy for a building interior (visitors may only enter public interiors during opening hours). */
export type InteriorAccess = "public" | "private" | "staff";
export const INTERIOR_ACCESS_POLICIES: readonly InteriorAccess[] = ["public", "private", "staff"];

export type InteriorServiceKind =
  | "seats"
  | "beds"
  | "desks"
  | "counters"
  | "shelves"
  | "stalls"
  | "workstations"
  | "living"
  | "storage";
export const INTERIOR_SERVICE_KINDS: readonly InteriorServiceKind[] = [
  "seats",
  "beds",
  "desks",
  "counters",
  "shelves",
  "stalls",
  "workstations",
  "living",
  "storage",
];

export interface InteriorRoomDef {
  id: string;
  label: string;
  zh: string;
  /** Local room rectangle inside the interior grid (cells, x/y top-left, w/h size). */
  x: number;
  y: number;
  w: number;
  h: number;
  kind: string;
}

export interface InteriorLayoutDef {
  id: string;
  width: number;
  height: number;
  rooms: readonly InteriorRoomDef[];
}

export interface InteriorServiceDef {
  kind: InteriorServiceKind;
  capacity: number;
}

export interface InteriorDef {
  /** Interior id (equals building/place id). */
  id: string;
  buildingId: string;
  type: string;
  name: string;
  zh: string;
  access: InteriorAccess;
  /** Opening minute-of-day (0..1439) inclusive; null = always open (homes). */
  openMin: number | null;
  /** Closing minute-of-day (0..1440) exclusive; wraps when closeMin <= openMin; null = always open. */
  closeMin: number | null;
  weekdaysOnly: boolean;
  /** Total visitor/resident capacity (homes use tier capacity 4/6/8 via HOME_TIER_DEFS). */
  capacity: number;
  /** Static layout used by public/staff buildings. */
  layoutId: string;
  /** Home tier layouts indexed by tier 1..3 (homes only). */
  tierLayoutIds?: readonly string[];
  services: readonly InteriorServiceDef[];
  staffRoles?: readonly ResidentRole[];
}

function room(
  id: string,
  label: string,
  zh: string,
  x: number,
  y: number,
  w: number,
  h: number,
  kind: string,
): InteriorRoomDef {
  return { id, label, zh, x, y, w, h, kind };
}

function layout(
  id: string,
  width: number,
  height: number,
  rooms: readonly InteriorRoomDef[],
): InteriorLayoutDef {
  return { id, width, height, rooms };
}

/** Local room layouts shared by interiors (15 layouts: 3 home tiers + 12 public/staff). */
export const INTERIOR_LAYOUTS: Readonly<Record<string, InteriorLayoutDef>> = Object.freeze({
  "home-tier-1": layout("home-tier-1", 6, 5, [
    room("living", "Living Room", "起居室", 0, 0, 3, 2, "living"),
    room("kitchen", "Kitchen", "厨房", 3, 0, 3, 2, "kitchen"),
    room("bedroom", "Bedroom", "卧室", 0, 2, 3, 3, "bedroom"),
    room("washroom", "Washroom", "盥洗室", 3, 2, 3, 3, "washroom"),
  ]),
  "home-tier-2": layout("home-tier-2", 8, 5, [
    room("living", "Living Room", "起居室", 0, 0, 3, 2, "living"),
    room("kitchen", "Kitchen", "厨房", 3, 0, 3, 2, "kitchen"),
    room("bedroom-main", "Main Bedroom", "主卧", 6, 0, 2, 5, "bedroom"),
    room("bedroom-small", "Small Bedroom", "次卧", 0, 2, 3, 3, "bedroom"),
    room("washroom", "Washroom", "盥洗室", 3, 2, 3, 3, "washroom"),
  ]),
  "home-tier-3": layout("home-tier-3", 10, 6, [
    room("living", "Living Room", "起居室", 0, 0, 4, 3, "living"),
    room("kitchen", "Kitchen", "厨房", 4, 0, 3, 3, "kitchen"),
    room("study", "Study", "书房", 7, 0, 3, 3, "study"),
    room("bedroom-main", "Main Bedroom", "主卧", 0, 3, 3, 3, "bedroom"),
    room("bedroom-2", "Bedroom", "卧室", 3, 3, 3, 3, "bedroom"),
    room("bedroom-3", "Bedroom", "卧室", 6, 3, 2, 3, "bedroom"),
    room("washroom", "Washroom", "盥洗室", 8, 3, 2, 3, "washroom"),
  ]),
  "civic-hall": layout("civic-hall", 10, 6, [
    room("foyer", "Foyer", "门厅", 0, 0, 3, 2, "foyer"),
    room("chamber", "Council Chamber", "议事厅", 3, 0, 7, 2, "chamber"),
    room("records", "Records Office", "档案室", 0, 2, 10, 4, "office"),
  ]),
  schoolhouse: layout("schoolhouse", 10, 6, [
    room("classroom", "Classroom", "教室", 0, 0, 7, 4, "classroom"),
    room("library-nook", "Reading Nook", "图书角", 7, 0, 3, 4, "library"),
    room("cloakroom", "Cloakroom", "衣帽间", 0, 4, 10, 2, "storage"),
  ]),
  library: layout("library", 8, 6, [
    room("reading-room", "Reading Room", "阅览室", 0, 0, 5, 4, "reading"),
    room("stacks", "Stacks", "书库", 5, 0, 3, 6, "storage"),
    room("foyer", "Foyer", "门厅", 0, 4, 5, 2, "foyer"),
  ]),
  tavern: layout("tavern", 10, 6, [
    room("common-room", "Common Room", "大堂", 0, 0, 7, 4, "seating"),
    room("bar", "Bar", "吧台", 7, 0, 3, 4, "counter"),
    room("kitchen", "Kitchen", "厨房", 0, 4, 5, 2, "kitchen"),
    room("pantry", "Pantry", "储藏间", 5, 4, 5, 2, "storage"),
  ]),
  shop: layout("shop", 8, 5, [
    room("sales-floor", "Sales Floor", "售货区", 0, 0, 5, 5, "counter"),
    room("stockroom", "Stockroom", "库房", 5, 0, 3, 5, "storage"),
  ]),
  market: layout("market", 12, 6, [
    room("stalls", "Market Stalls", "摊位区", 0, 0, 12, 4, "stalls"),
    room("storage", "Storage", "仓库", 0, 4, 12, 2, "storage"),
  ]),
  bakery: layout("bakery", 8, 5, [
    room("shop-front", "Shop Front", "店面", 0, 0, 3, 5, "counter"),
    room("bakehouse", "Bakehouse", "烘焙间", 3, 0, 5, 3, "kitchen"),
    room("store", "Store", "储藏间", 3, 3, 5, 2, "storage"),
  ]),
  clinic: layout("clinic", 8, 5, [
    room("waiting-room", "Waiting Room", "候诊室", 0, 0, 3, 5, "seating"),
    room("exam-room", "Exam Room", "诊室", 3, 0, 3, 5, "clinic"),
    room("dispensary", "Dispensary", "药房", 6, 0, 2, 5, "storage"),
  ]),
  workshop: layout("workshop", 8, 5, [
    room("workshop-floor", "Workshop Floor", "工坊", 0, 0, 5, 5, "workshop"),
    room("store-room", "Store Room", "储料间", 5, 0, 3, 2, "storage"),
    room("office", "Office", "账房", 5, 2, 3, 3, "office"),
  ]),
  farmhouse: layout("farmhouse", 8, 5, [
    room("kitchen", "Kitchen", "厨房", 0, 0, 3, 3, "kitchen"),
    room("living", "Living Room", "起居室", 3, 0, 5, 3, "living"),
    room("storeroom", "Storeroom", "储藏室", 0, 3, 8, 2, "storage"),
  ]),
  barn: layout("barn", 10, 5, [
    room("stalls", "Livestock Stalls", "畜栏", 0, 0, 6, 5, "stalls"),
    room("hayloft", "Hayloft", "草料棚", 6, 0, 4, 5, "storage"),
  ]),
  stable: layout("stable", 10, 5, [
    room("stalls", "Horse Stalls", "马厩", 0, 0, 7, 5, "stalls"),
    room("tack-room", "Tack Room", "鞍具间", 7, 0, 3, 5, "storage"),
  ]),
});

export type HomeTier = 1 | 2 | 3;
export const HOME_TIERS: readonly HomeTier[] = [1, 2, 3];

export interface HomeTierDef {
  tier: HomeTier;
  label: string;
  zh: string;
  /** Household capacity (aligned with HUMAN_HOUSEHOLD_MAX_SIZE = 8 at tier 3). */
  capacity: number;
  /** Base comfort points before cleanliness/condition/furniture. */
  baseComfort: number;
  /** Coins paid from household wallet on upgrade to this tier (0 for tier 1). */
  upgradeCoins: number;
  /** Timber goods consumed from market stock on upgrade to this tier. */
  upgradeTimber: number;
  layoutId: string;
}

export const HOME_TIER_DEFS: readonly HomeTierDef[] = Object.freeze([
  {
    tier: 1,
    label: "Cottage",
    zh: "小屋",
    capacity: 4,
    baseComfort: 30,
    upgradeCoins: 0,
    upgradeTimber: 0,
    layoutId: "home-tier-1",
  },
  {
    tier: 2,
    label: "Family Home",
    zh: "家庭住宅",
    capacity: 6,
    baseComfort: 42,
    upgradeCoins: 8,
    upgradeTimber: 1,
    layoutId: "home-tier-2",
  },
  {
    tier: 3,
    label: "Grand House",
    zh: "大宅",
    capacity: 8,
    baseComfort: 52,
    upgradeCoins: 22,
    upgradeTimber: 2,
    layoutId: "home-tier-3",
  },
]);

export function homeTierDef(tier: number): HomeTierDef {
  for (const def of HOME_TIER_DEFS) {
    if (def.tier === tier) return def;
  }
  return HOME_TIER_DEFS[0]!;
}

export function homeTierCapacity(tier: number): number {
  return homeTierDef(tier).capacity;
}

export type FurnitureKind = "bed" | "table" | "decor";
export const FURNITURE_KINDS: readonly FurnitureKind[] = ["bed", "table", "decor"];

export interface FurnitureDef {
  kind: FurnitureKind;
  label: string;
  zh: string;
  /** Market/workplace good consumed when a household buys this item. */
  good: GoodId;
  maxPerHome: number;
  comfort: number;
  venues: readonly string[];
}

export const FURNITURE_DEFS: Readonly<Record<FurnitureKind, FurnitureDef>> = Object.freeze({
  bed: {
    kind: "bed",
    label: "Bed",
    zh: "床",
    good: "furniture",
    maxPerHome: 8,
    comfort: 2,
    venues: ["shop", "market"],
  },
  table: {
    kind: "table",
    label: "Table",
    zh: "桌子",
    good: "furniture",
    maxPerHome: 2,
    comfort: 4,
    venues: ["shop", "market"],
  },
  decor: {
    kind: "decor",
    label: "Decor",
    zh: "装饰",
    good: "cloth",
    maxPerHome: 4,
    comfort: 3,
    venues: ["tailor", "market"],
  },
});

export interface HomeFurnitureCounts {
  beds: number;
  tables: number;
  decor: number;
}

/** Visitor enter range (tiles from the building door tile center). */
export const INTERIOR_ENTER_RADIUS = 1.6;
/** Daily home cleanliness/condition decay and restoration tuning. */
export const HOME_CLEAN_THRESHOLD = 82;
export const HOME_CLEAN_RESTORE = 16;
export const HOME_REPAIR_THRESHOLD = 70;
export const HOME_REPAIR_RESTORE = 12;
export const HOME_REPAIR_COST = 3;
export const PUBLIC_CLEAN_THRESHOLD = 80;
export const PUBLIC_CLEAN_RESTORE = 9;
export const PUBLIC_REPAIR_THRESHOLD = 65;
export const PUBLIC_REPAIR_RESTORE = 8;
export const PUBLIC_REPAIR_COST = 2;
export const INTERIOR_MIN_CONDITION = 20;
export const PUBLIC_CLEAN_MIN_DECAY = 1;
export const HOME_CLEAN_MIN_DECAY = 1;
/** Household coin reserves kept when buying furniture/upgrading. */
export const HOUSING_FURNITURE_RESERVE = 3;
export const HOUSING_UPGRADE_RESERVE = 2;
/** Offline housing evolution is capped to this many simulated days. */
export const OFFLINE_HOUSING_MAX_DAYS = 7;

/** Comfort effect coefficients (per 100 comfort unless noted). */
export const HOME_SLEEP_ENERGY_COMFORT_BONUS = townRate(0.04);
export const HOME_REST_ENERGY_COMFORT_BONUS = townRate(0.12);
export const HOME_HYGIENE_COMFORT_BONUS = townRate(0.004);
export const HOME_JOY_COMFORT_BONUS = townRate(0.02);
export const PUBLIC_CLEAN_HYGIENE_BONUS = townRate(0.004);
export const PUBLIC_LOW_CLEANLINESS_THRESHOLD = 45;
export const PUBLIC_LOW_CLEANLINESS_DISGUST = townRate(0.01);
export const PUBLIC_HIGH_COMFORT_JOY = townRate(0.005);
export const CLINIC_RECOVERY_ENERGY_BONUS = townRate(0.08);

/** Home comfort 0..100 from structural tier, cleanliness, condition, furniture and crowding. */
export function computeHomeComfort(
  tier: number,
  cleanliness: number,
  condition: number,
  furniture: Pick<HomeFurnitureCounts, "beds" | "tables" | "decor">,
  occupancy: number,
): number {
  const def = homeTierDef(tier);
  const cleanPart = Math.round(clampNumber(cleanliness, 0, 100) * 0.25);
  const condPart = Math.round(clampNumber(condition, 0, 100) * 0.15);
  const bedCoverage = Math.min(
    6,
    Math.round(
      (clampNumber(furniture.beds, 0, def.capacity) / Math.max(1, def.capacity)) * 6,
    ),
  );
  const tablePart = Math.min(10, Math.max(0, Math.floor(furniture.tables)) * 4);
  const decorPart = Math.min(12, Math.max(0, Math.floor(furniture.decor)) * 3);
  const crowding = Math.max(0, occupancy - def.capacity) * 6;
  return Math.round(
    clampNumber(
      def.baseComfort + cleanPart + condPart + bedCoverage + tablePart + decorPart - crowding,
      0,
      100,
    ),
  );
}

/** Public interior comfort 0..100 from cleanliness and condition. */
export function computePublicComfort(cleanliness: number, condition: number): number {
  return Math.round(
    clampNumber(
      clampNumber(cleanliness, 0, 100) * 0.5 +
        clampNumber(condition, 0, 100) * 0.3 +
        10,
      0,
      100,
    ),
  );
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function desiredFurnitureCounts(
  tier: number,
  capacity: number,
  occupancy: number,
): HomeFurnitureCounts {
  const occ = Math.max(0, Math.floor(occupancy));
  const bedTarget = Math.min(Math.max(1, capacity), Math.max(2, occ));
  return {
    beds: bedTarget,
    tables: tier >= 2 ? 2 : 1,
    decor: tier >= 3 ? 4 : tier === 2 ? 2 : 1,
  };
}

/** Next useful furniture kind for a home (priority bed -> table -> decor), or null. */
export function chooseFurnitureKind(
  current: HomeFurnitureCounts,
  tier: number,
  capacity: number,
  occupancy: number,
): FurnitureKind | null {
  const target = desiredFurnitureCounts(tier, capacity, occupancy);
  if (current.beds < target.beds) return "bed";
  if (current.tables < target.tables) return "table";
  if (current.decor < target.decor) return "decor";
  return null;
}

export function isInteriorOpenAt(
  def: InteriorDef,
  minuteOfDay: number,
  weekday: number,
): boolean {
  if (def.openMin === null || def.closeMin === null) return true;
  if (def.weekdaysOnly && weekday >= 5) return false;
  const minute = ((minuteOfDay % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  if (def.openMin < def.closeMin) return minute >= def.openMin && minute < def.closeMin;
  return minute >= def.openMin || minute < def.closeMin;
}

/** Chinese display names for home-01 .. home-18. */
export const HOME_ZH_NAMES: readonly string[] = [
  "雪松小屋",
  "柳树屋",
  "枫林小屋",
  "橡树尽头",
  "海港景",
  "玫瑰木屋",
  "蕨岸",
  "朝阳小屋",
  "榆树角",
  "溪边居",
  "松憩",
  "山顶屋",
  "草甸门",
  "磨坊屋",
  "石田居",
  "云雀坡",
  "常春藤巷",
  "果园尽头",
];

interface PublicInteriorSpec {
  id: string;
  type: string;
  name: string;
  zh: string;
  access: InteriorAccess;
  openMin: number | null;
  closeMin: number | null;
  weekdaysOnly: boolean;
  capacity: number;
  layoutId: string;
  services: readonly InteriorServiceDef[];
  staffRoles?: readonly ResidentRole[];
}

const PUBLIC_INTERIOR_SPECS: readonly PublicInteriorSpec[] = [
  {
    id: "town-hall",
    type: "town_hall",
    name: "Town Hall",
    zh: "市政厅",
    access: "public",
    openMin: 510,
    closeMin: 1020,
    weekdaysOnly: true,
    capacity: 20,
    layoutId: "civic-hall",
    services: [
      { kind: "workstations", capacity: 3 },
      { kind: "shelves", capacity: 4 },
      { kind: "seats", capacity: 8 },
    ],
    staffRoles: ["clerk"],
  },
  {
    id: "school",
    type: "school",
    name: "Schoolhouse",
    zh: "学校",
    access: "public",
    openMin: 480,
    closeMin: 900,
    weekdaysOnly: true,
    capacity: 30,
    layoutId: "schoolhouse",
    services: [
      { kind: "desks", capacity: 20 },
      { kind: "shelves", capacity: 2 },
    ],
    staffRoles: ["teacher", "student", "child"],
  },
  {
    id: "library",
    type: "library",
    name: "Town Library",
    zh: "图书馆",
    access: "public",
    openMin: 540,
    closeMin: 1140,
    weekdaysOnly: false,
    capacity: 18,
    layoutId: "library",
    services: [
      { kind: "seats", capacity: 10 },
      { kind: "shelves", capacity: 6 },
    ],
  },
  {
    id: "tavern",
    type: "tavern",
    name: "The Hearth Tavern",
    zh: "炉边酒馆",
    access: "public",
    openMin: 480,
    closeMin: 1410,
    weekdaysOnly: false,
    capacity: 20,
    layoutId: "tavern",
    services: [
      { kind: "seats", capacity: 14 },
      { kind: "counters", capacity: 2 },
    ],
    staffRoles: ["tavern_keeper"],
  },
  {
    id: "smithy",
    type: "smithy",
    name: "Smithy",
    zh: "铁匠铺",
    access: "staff",
    openMin: 480,
    closeMin: 1020,
    weekdaysOnly: false,
    capacity: 8,
    layoutId: "workshop",
    services: [{ kind: "workstations", capacity: 2 }],
    staffRoles: ["smith"],
  },
  {
    id: "guard-post",
    type: "guard_post",
    name: "Guard Post",
    zh: "守卫哨所",
    access: "staff",
    openMin: 420,
    closeMin: 1140,
    weekdaysOnly: false,
    capacity: 10,
    layoutId: "workshop",
    services: [
      { kind: "workstations", capacity: 3 },
      { kind: "seats", capacity: 3 },
    ],
    staffRoles: ["guard"],
  },
  {
    id: "carpentry",
    type: "carpentry",
    name: "Carpentry Workshop",
    zh: "木工坊",
    access: "staff",
    openMin: 480,
    closeMin: 1020,
    weekdaysOnly: false,
    capacity: 8,
    layoutId: "workshop",
    services: [
      { kind: "workstations", capacity: 2 },
      { kind: "storage", capacity: 4 },
    ],
    staffRoles: ["carpenter"],
  },
  {
    id: "tailor",
    type: "tailor",
    name: "Tailor Shop",
    zh: "裁缝铺",
    access: "public",
    openMin: 540,
    closeMin: 1050,
    weekdaysOnly: false,
    capacity: 8,
    layoutId: "workshop",
    services: [
      { kind: "counters", capacity: 2 },
      { kind: "workstations", capacity: 2 },
    ],
    staffRoles: ["tailor"],
  },
  {
    id: "market",
    type: "market",
    name: "Market Hall",
    zh: "集市大厅",
    access: "public",
    openMin: 480,
    closeMin: 1020,
    weekdaysOnly: false,
    capacity: 24,
    layoutId: "market",
    services: [
      { kind: "stalls", capacity: 6 },
      { kind: "counters", capacity: 2 },
    ],
    staffRoles: ["merchant"],
  },
  {
    id: "shop",
    type: "shop",
    name: "General Store",
    zh: "杂货铺",
    access: "public",
    openMin: 540,
    closeMin: 1080,
    weekdaysOnly: false,
    capacity: 12,
    layoutId: "shop",
    services: [
      { kind: "counters", capacity: 3 },
      { kind: "shelves", capacity: 4 },
    ],
    staffRoles: ["shopkeeper"],
  },
  {
    id: "bakery",
    type: "bakery",
    name: "Bakery",
    zh: "面包房",
    access: "public",
    openMin: 300,
    closeMin: 840,
    weekdaysOnly: false,
    capacity: 10,
    layoutId: "bakery",
    services: [
      { kind: "counters", capacity: 4 },
      { kind: "workstations", capacity: 2 },
    ],
    staffRoles: ["baker"],
  },
  {
    id: "clinic",
    type: "clinic",
    name: "Clinic",
    zh: "诊所",
    access: "public",
    openMin: 480,
    closeMin: 1080,
    weekdaysOnly: false,
    capacity: 12,
    layoutId: "clinic",
    services: [
      { kind: "beds", capacity: 3 },
      { kind: "seats", capacity: 4 },
    ],
    staffRoles: ["doctor"],
  },
  {
    id: "farmhouse",
    type: "farmhouse",
    name: "Farmhouse",
    zh: "农舍",
    access: "staff",
    openMin: 300,
    closeMin: 1200,
    weekdaysOnly: false,
    capacity: 10,
    layoutId: "farmhouse",
    services: [
      { kind: "living", capacity: 4 },
      { kind: "storage", capacity: 4 },
    ],
    staffRoles: ["farmer"],
  },
  {
    id: "barn",
    type: "barn",
    name: "Barn",
    zh: "谷仓",
    access: "staff",
    openMin: 300,
    closeMin: 1200,
    weekdaysOnly: false,
    capacity: 16,
    layoutId: "barn",
    services: [
      { kind: "stalls", capacity: 6 },
      { kind: "storage", capacity: 6 },
    ],
    staffRoles: ["farmer", "stablehand"],
  },
  {
    id: "stable",
    type: "stable",
    name: "Stable",
    zh: "马厩",
    access: "staff",
    openMin: 360,
    closeMin: 1200,
    weekdaysOnly: false,
    capacity: 14,
    layoutId: "stable",
    services: [
      { kind: "stalls", capacity: 6 },
      { kind: "storage", capacity: 2 },
    ],
    staffRoles: ["stablehand"],
  },
];

/** Stable public construction prefix/helpers for dynamically built homes. */
export function dynamicHomeNameForNumber(homeNumber: number): string {
  return `New Home ${homeNumber}`;
}

export function dynamicHomeZhNameForNumber(homeNumber: number): string {
  return `新居 ${homeNumber}`;
}

/** Build a dynamic tier-1 home interior definition (same schema as baseline homes). */
export function dynamicHomeInteriorDef(
  homeNumber: number,
  name?: string,
  zh?: string,
): InteriorDef {
  const id = homeIdForHousehold(homeNumber);
  return {
    id,
    buildingId: id,
    type: "home",
    name: name ?? dynamicHomeNameForNumber(homeNumber),
    zh: zh ?? dynamicHomeZhNameForNumber(homeNumber),
    access: "private",
    openMin: null,
    closeMin: null,
    weekdaysOnly: false,
    capacity: homeTierDef(1).capacity,
    layoutId: homeTierDef(1).layoutId,
    tierLayoutIds: HOME_TIER_DEFS.map((tier) => tier.layoutId),
    services: [],
  };
}

/** Baseline home name, or deterministic dynamic name for home-19+. */
export function homeNameForNumber(homeNumber: number): string {
  if (homeNumber >= 1 && homeNumber <= HOME_COUNT) {
    return HOME_NAMES[homeNumber - 1] ?? homeIdForHousehold(homeNumber);
  }
  return dynamicHomeNameForNumber(homeNumber);
}

/** Baseline home zh name, or deterministic dynamic name for home-19+. */
export function homeZhNameForNumber(homeNumber: number): string {
  if (homeNumber >= 1 && homeNumber <= HOME_COUNT) {
    return HOME_ZH_NAMES[homeNumber - 1] ?? homeIdForHousehold(homeNumber);
  }
  return dynamicHomeZhNameForNumber(homeNumber);
}

// ---------------------------------------------------------------------------
// NPC construction definitions (code-first; extensible construct kinds)
// ---------------------------------------------------------------------------

export type ConstructionKind = "house";

export interface ConstructionWorkWindow {
  startMinute: number;
  endMinute: number;
}

export interface ConstructionDemandDef {
  /** Trigger when total spare beds across all homes <= this threshold. */
  headroomThreshold: number;
  /** Trigger immediately when any home occupancy exceeds capacity. */
  overcrowdedTriggers: boolean;
  /** Trigger when residents exceed homes * densityResidentsPerHome. */
  densityResidentsPerHome: number;
  /** Maximum concurrent active sites by policy. */
  maxConcurrentSites: number;
}

export interface ConstructionDef {
  id: ConstructionKind;
  kind: ConstructionKind;
  label: string;
  zh: string;
  footprint: { w: number; h: number };
  mapType: string;
  interiorType: string;
  tier: number;
  capacity: number;
  timberCost: number;
  laborCoins: number;
  /** Work units required; one builder contributes 1 per tick at the site. */
  laborRequired: number;
  maxBuilders: number;
  namePrefix: string;
  zhNamePrefix: string;
  demand: ConstructionDemandDef;
  /** Daily demand evaluation/window (minutes of day). */
  demandCheckMinute: number;
  workStartMinute: number;
  workEndMinute: number;
}

export const CONSTRUCTION_DEFS: Readonly<Record<ConstructionKind, ConstructionDef>> = Object.freeze({
  house: {
    id: "house",
    kind: "house",
    label: "House",
    zh: "住宅",
    footprint: { w: 5, h: 4 },
    mapType: "home",
    interiorType: "home",
    tier: 1,
    capacity: 4,
    timberCost: 3,
    laborCoins: 20,
    laborRequired: townTicks(60),
    maxBuilders: 2,
    namePrefix: "New Home",
    zhNamePrefix: "新居",
    demand: {
      headroomThreshold: 6,
      overcrowdedTriggers: true,
      densityResidentsPerHome: 3,
      maxConcurrentSites: 1,
    },
    demandCheckMinute: 420,
    workStartMinute: 420,
    workEndMinute: 1140,
  },
});

/** All 33 building interiors (18 private homes + 15 public/staff buildings), sorted by id. */
export const INTERIOR_DEF_LIST: readonly InteriorDef[] = Object.freeze([
  ...Array.from({ length: HOME_COUNT }, (_, index): InteriorDef => {
    const id = homeIdForHousehold(index + 1);
    return {
      id,
      buildingId: id,
      type: "home",
      name: HOME_NAMES[index] ?? id,
      zh: HOME_ZH_NAMES[index] ?? id,
      access: "private",
      openMin: null,
      closeMin: null,
      weekdaysOnly: false,
      capacity: HOME_TIER_DEFS[0]!.capacity,
      layoutId: HOME_TIER_DEFS[0]!.layoutId,
      tierLayoutIds: HOME_TIER_DEFS.map((tier) => tier.layoutId),
      services: [],
    };
  }),
  ...PUBLIC_INTERIOR_SPECS.map((spec): InteriorDef => ({ ...spec, buildingId: spec.id })),
].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));

export const INTERIOR_DEFS: Readonly<Record<string, InteriorDef>> = Object.freeze(
  Object.fromEntries(INTERIOR_DEF_LIST.map((def) => [def.id, def])),
);

export function interiorDefFor(buildingId: string): InteriorDef | undefined {
  return INTERIOR_DEFS[buildingId];
}

// ---------------------------------------------------------------------------
// Visitor interaction: dialogue, trade, gifts, quests (roadmap 2.3)
// ---------------------------------------------------------------------------

export type InteractionTopic = "greet" | "work" | "family" | "town" | "mood" | "quest" | "help";
export const INTERACTION_TOPICS: readonly InteractionTopic[] = [
  "greet",
  "work",
  "family",
  "town",
  "mood",
  "quest",
  "help",
];
export const INTERACTION_TOPIC_ZH: Readonly<Record<InteractionTopic, string>> = {
  greet: "问候",
  work: "工作",
  family: "家庭",
  town: "小镇",
  mood: "心情",
  quest: "委托",
  help: "帮助",
};

/** Visitor economy/interaction tuning constants (code-first; content payload mirrors the key limits). */
export const VISITOR_INITIAL_WALLET = 30;
export const VISITOR_INVENTORY_MAX_UNITS = 24;
export const VISITOR_INVENTORY_MAX_STACK = 9;
export const VISITOR_BOND_MAX_EDGES = 8;
export const TALK_RADIUS = 2.5;
export const TALK_VISITOR_COOLDOWN_TICKS = 2; // operational command rate limit (not game time)
export const TALK_RESIDENT_COOLDOWN_TICKS = 20; // operational command rate limit (not game time)
export const TRADE_DOOR_RADIUS = 2.0;
export const TRADE_MAX_QTY = 20;
export const TRADE_VISITOR_COOLDOWN_TICKS = 2; // operational command rate limit (not game time)
export const QUEST_MAX_ACTIVE = 3;
export const QUEST_OFFER_COUNT = 3;
export const QUEST_ACCEPT_RADIUS = 4;
export const QUEST_TURNIN_RADIUS = 3;
export const QUEST_VISITOR_COOLDOWN_TICKS = 1; // operational command rate limit (not game time)
export const OFFLINE_BOND_MAX_DAYS = 14;
export const OFFLINE_BOND_DECAY_PER_DAY = 1;
export const DIALOGUE_MAX_CHARS = 240;

export type TradeVenueId = "market" | "shop" | "bakery" | "tavern" | "tailor" | "carpentry";
export interface TradeVenueDef {
  id: TradeVenueId;
  buildingId: string;
  name: string;
  zh: string;
  /** True when visitors must be inside the interior (public); false = staff workshop door trade. */
  requiresInside: boolean;
  /** Goods the venue buys from visitors at wholesale price (bounded by venue stock cap). */
  buys: readonly GoodId[];
}

export const TRADE_VENUE_DEFS: readonly TradeVenueDef[] = Object.freeze([
  {
    id: "market",
    buildingId: "market",
    name: "Market Hall",
    zh: "集市大厅",
    requiresInside: true,
    buys: [...GOOD_IDS],
  },
  {
    id: "shop",
    buildingId: "shop",
    name: "General Store",
    zh: "杂货铺",
    requiresInside: true,
    buys: ["bread", "vegetables", "eggs", "milk", "fish", "grain", "furniture"],
  },
  {
    id: "bakery",
    buildingId: "bakery",
    name: "Bakery",
    zh: "面包房",
    requiresInside: true,
    buys: ["grain", "flour"],
  },
  {
    id: "tavern",
    buildingId: "tavern",
    name: "The Hearth Tavern",
    zh: "炉边酒馆",
    requiresInside: true,
    buys: ["vegetables", "grain", "eggs"],
  },
  {
    id: "tailor",
    buildingId: "tailor",
    name: "Tailor Shop",
    zh: "裁缝铺",
    requiresInside: true,
    buys: ["wool", "cloth"],
  },
  {
    id: "carpentry",
    buildingId: "carpentry",
    name: "Carpentry Workshop",
    zh: "木工坊",
    requiresInside: false,
    buys: ["timber"],
  },
]);

export const TRADE_VENUE_IDS: readonly TradeVenueId[] = TRADE_VENUE_DEFS.map((v) => v.id);

export function tradeVenueDefFor(id: string): TradeVenueDef | undefined {
  return TRADE_VENUE_DEFS.find((venue) => venue.id === id || venue.buildingId === id);
}

export type QuestTemplateId =
  | "deliver_goods"
  | "meet_residents"
  | "visit_places"
  | "market_trade"
  | "help_farmer"
  | "gift_resident"
  | "town_tour";

export interface QuestTemplateDef {
  id: QuestTemplateId;
  label: string;
  zh: string;
  targetMin: number;
  targetMax: number;
  rewardCoinsBase: number;
  rewardCoinsPerTarget: number;
  rewardStanding: number;
}

export const QUEST_TEMPLATES: readonly QuestTemplateDef[] = Object.freeze([
  {
    id: "deliver_goods",
    label: "Deliver goods",
    zh: "递送物资",
    targetMin: 1,
    targetMax: 2,
    rewardCoinsBase: 4,
    rewardCoinsPerTarget: 2,
    rewardStanding: 4,
  },
  {
    id: "meet_residents",
    label: "Meet residents",
    zh: "走访镇民",
    targetMin: 2,
    targetMax: 3,
    rewardCoinsBase: 4,
    rewardCoinsPerTarget: 2,
    rewardStanding: 3,
  },
  {
    id: "visit_places",
    label: "Visit public places",
    zh: "参观公共场所",
    targetMin: 2,
    targetMax: 2,
    rewardCoinsBase: 3,
    rewardCoinsPerTarget: 2,
    rewardStanding: 3,
  },
  {
    id: "market_trade",
    label: "Trade goods",
    zh: "集市买卖",
    targetMin: 2,
    targetMax: 4,
    rewardCoinsBase: 3,
    rewardCoinsPerTarget: 1,
    rewardStanding: 3,
  },
  {
    id: "help_farmer",
    label: "Help the farmer",
    zh: "帮助农夫",
    targetMin: 2,
    targetMax: 3,
    rewardCoinsBase: 4,
    rewardCoinsPerTarget: 2,
    rewardStanding: 4,
  },
  {
    id: "gift_resident",
    label: "Gift a resident",
    zh: "赠送心意",
    targetMin: 1,
    targetMax: 2,
    rewardCoinsBase: 3,
    rewardCoinsPerTarget: 1,
    rewardStanding: 3,
  },
  {
    id: "town_tour",
    label: "Town tour",
    zh: "小镇深度游",
    targetMin: 3,
    targetMax: 3,
    rewardCoinsBase: 2,
    rewardCoinsPerTarget: 2,
    rewardStanding: 4,
  },
]);

export function questTemplateDef(id: string): QuestTemplateDef | undefined {
  return QUEST_TEMPLATES.find((template) => template.id === id);
}

/** Goods eligible for `deliver_goods` quest offers. */
export const QUEST_DELIVER_GOODS: readonly GoodId[] = [
  "bread",
  "meal",
  "vegetables",
  "eggs",
  "milk",
  "fish",
];
/** Farm produce counted by `help_farmer` when sold at the market. */
export const QUEST_FARMER_GOODS: readonly GoodId[] = ["grain", "vegetables"];

// ---------------------------------------------------------------------------
// Command catalog / content payload
// ---------------------------------------------------------------------------

export const TOWN_COMMAND_CATALOG: Readonly<
  Record<string, { description: string; payload?: Record<string, string> }>
> = {
  move: {
    description: "Move your visitor around town (direction vector, length clamped to 1).",
    payload: { dx: "number", dy: "number" },
  },
  say: {
    description: "Send a short chat message to all connected participants.",
    payload: { text: "string (1-120 chars)" },
  },
  enter: {
    description:
      "Enter a public building interior near its door during opening hours (server validates proximity, access, hours and capacity).",
    payload: { buildingId: "string (building/place id)" },
  },
  exit: {
    description: "Exit the building interior your visitor is currently inside and return to its door tile.",
  },
  talk: {
    description:
      "Talk to a nearby resident (or a resident inside the same public building) with an optional topic; emits a scoped dialogue event.",
    payload: {
      residentId: "string (resident id) or name: string",
      topic: "greet|work|family|town|mood|quest|help (optional)",
    },
  },
  trade: {
    description:
      "Buy/sell goods at an accessible venue (public venues require being inside; carpentry trades at its door), gift items to a nearby resident, or list wallet/inventory/prices; emits a scoped trade event.",
    payload: {
      action: "buy|sell|gift|list",
      goodId: "GoodId (buy/sell/gift)",
      qty: "integer 1-20 (optional, default 1)",
      residentId: "resident id or name (gift)",
      buildingId: "trade venue/building id (optional)",
    },
  },
  quest: {
    description:
      "List offers, accept an offer (at the plaza/town-hall board or near the giver), abandon an active quest, or turn in a completed quest near its giver; emits a scoped quest event.",
    payload: {
      action: "list|accept|abandon|turnin",
      questId: "string (accept/abandon/turnin)",
    },
  },
  work: {
    description:
      "Start a timed physical action (forage wild greens on a forage tile, or fish near water) or cancel the active one. Start does not reserve resources; completion revalidates the live world and settles once; moving/entering a building cancels the task.",
    payload: { action: "forage|fish|cancel" },
  },
  ecology: {
    description:
      "Request the compact current local ecology view (per-tile rooted plant richness, per-root-cell soil water/nutrients and standing-water depth) as a scoped `ecology` event for map overlays and terrain probes.",
  },
  control: {
    description:
      "External controller channel (requires the kernel `controller` role): attach to one living resident, poll for a time-bounded decision offer, decide with a validated AI action/plan, release, or inspect status. Scoped `control` events carry offers/results; stale/late/duplicate decisions are rejected and the world never waits.",
    payload: {
      action: "attach|poll|decide|release|status",
      residentId: "string (attach; resident id/name optional alias resident)",
      mode: "continuous|daily (attach, optional; default continuous)",
      offerId: "string (decide)",
      answer: "object|string (decide; validated TownAIDecision action/plan)",
    },
  },
};

export interface ContentPlace {
  id: string;
  kind: "building" | "poi";
  type: string;
  name: string;
  door: { x: number; y: number };
  /** Additive tile alias matching the join `map.places` payload shape. */
  tileX?: number;
  tileY?: number;
}

export interface ContentResident {
  id: string;
  name: string;
  role: ResidentRole;
  ageGroup: AgeGroup;
  homeId: string;
  workplaceId: string | null;
  household: number;
  favoriteSocialPlace: string;
  favoriteLeisurePlace: string;
  favoriteMealVenue: MealVenue;
  favoriteWeather: WeatherKind;
  trait: ResidentTrait;
  friends: string[];
  emotionalSensitivity: number;
}

/** Shared interior upsert/content entry schema (also used by `mapDelta`). */
export function buildInteriorContentEntry(
  def: InteriorDef,
  door?: { x: number; y: number },
): Record<string, unknown> {
  return {
    id: def.id,
    buildingId: def.buildingId,
    type: def.type,
    name: def.name,
    zh: def.zh,
    access: def.access,
    openMin: def.openMin,
    closeMin: def.closeMin,
    weekdaysOnly: def.weekdaysOnly,
    capacity: def.capacity,
    layout: def.layoutId,
    ...(def.tierLayoutIds !== undefined ? { tierLayouts: [...def.tierLayoutIds] } : {}),
    services: def.services.map((s) => ({ kind: s.kind, capacity: s.capacity })),
    ...(def.staffRoles !== undefined ? { staffRoles: [...def.staffRoles] } : {}),
    ...(door !== undefined ? { door: { x: door.x, y: door.y } } : {}),
  };
}

export interface TownContentPayloadOptions {
  /** Additional dynamic interior definitions (e.g. constructed homes). */
  extraInteriors?: readonly InteriorDef[];
}

/**
 * Build the `content` event payload: roles, residents, activities, species,
 * places and the command catalog (fresh plain JSON-serializable object).
 */
export function buildTownContentPayload(
  places: readonly ContentPlace[],
  residents: readonly ContentResident[],
  counts: { wildlife: number; domestic: number },
  options?: TownContentPayloadOptions,
): Record<string, unknown> {
  const roles = RESIDENT_ROLES.map((role) => {
    const def = ROLE_DEFS[role];
    return {
      id: def.id,
      label: def.label,
      category: def.category,
      workplaceId: def.workplaceId,
      primarySkill: ROLE_PRIMARY_SKILL[role],
      wakeMinute: def.wakeMin,
      bedMinute: def.bedMin,
      shift: def.shift,
      weekendShift: def.weekendShift,
      school: def.school,
    };
  });
  const species = (Object.keys(SPECIES_DEFS) as AnimalSpecies[]).map((s) => {
    const def = SPECIES_DEFS[s];
    const forageDef = SPECIES_FORAGE_DEFS[s];
    return {
      id: def.species,
      label: def.label,
      wild: def.wild,
      baseCount: def.baseCount,
      walkSpeed: def.walkSpeed,
      runSpeed: def.runSpeed,
      prey: [...def.prey],
      nocturnalHunter: def.nocturnalHunter,
      preferenceBiomes: [...SPECIES_PREFERENCE_BIOMES[s]],
      preferenceRests: [...SPECIES_PREFERENCE_RESTS[s]],
      activityCycles: [...SPECIES_ACTIVITY_CYCLES[s]],
      sociabilityRange: [...SPECIES_SOCIABILITY_RANGE[s]],
      forage: {
        labels: {
          forage: forageDef.forageLabel,
          rest: forageDef.restLabel,
          move: forageDef.moveLabel,
          social: forageDef.socialLabel,
        },
        patchRadius: forageDef.patchRadius,
        depletionThreshold: forageDef.depletionThreshold,
        searchRadius: forageDef.searchRadius,
        searchStep: forageDef.searchStep,
        homeRangeRadius: forageDef.homeRangeRadius,
        intakeScale: forageDef.intakeScale,
        forageBoutLegacyTicks: forageDef.forageBoutLegacyTicks,
        restBoutLegacyTicks: forageDef.restBoutLegacyTicks,
        moveBoutLegacyTicks: forageDef.moveBoutLegacyTicks,
        socialBoutLegacyTicks: forageDef.socialBoutLegacyTicks,
        hungerThreshold: forageDef.hungerThreshold,
        satietyTarget: forageDef.satietyTarget,
        activityWeights: { ...forageDef.activityWeights },
      },
      lifecycle: {
        maturityTicks: SPECIES_LIFECYCLE[s].maturityTicks,
        lifespanTicks: SPECIES_LIFECYCLE[s].lifespanTicks,
        gestationTicks: SPECIES_LIFECYCLE[s].gestationTicks,
        matingCooldownTicks: SPECIES_LIFECYCLE[s].matingCooldownTicks,
        maxLitter: SPECIES_LIFECYCLE[s].maxLitter,
        pet: SPECIES_LIFECYCLE[s].pet,
        forageBiomes: [...SPECIES_LIFECYCLE[s].forageBiomes],
      },
    };
  });
  const doorById = new Map(places.map((p) => [p.id, { x: p.door.x, y: p.door.y }]));
  const allInteriorDefs: InteriorDef[] = [...INTERIOR_DEF_LIST];
  const seenInteriorIds = new Set(allInteriorDefs.map((def) => def.id));
  for (const def of options?.extraInteriors ?? []) {
    if (seenInteriorIds.has(def.id)) continue;
    seenInteriorIds.add(def.id);
    allInteriorDefs.push(def);
  }
  const interiors = allInteriorDefs.map((def) =>
    buildInteriorContentEntry(def, doorById.get(def.id)),
  );
  const interiorLayouts: Record<string, unknown> = {};
  for (const lay of Object.values(INTERIOR_LAYOUTS)) {
    interiorLayouts[lay.id] = {
      width: lay.width,
      height: lay.height,
      rooms: lay.rooms.map((r) => ({
        id: r.id,
        label: r.label,
        zh: r.zh,
        x: r.x,
        y: r.y,
        w: r.w,
        h: r.h,
        kind: r.kind,
      })),
    };
  }
  const housing = {
    maxHouseholdSize: HUMAN_HOUSEHOLD_MAX_SIZE,
    enterRadius: INTERIOR_ENTER_RADIUS,
    tiers: HOME_TIER_DEFS.map((tier) => ({
      tier: tier.tier,
      label: tier.label,
      zh: tier.zh,
      capacity: tier.capacity,
      baseComfort: tier.baseComfort,
      upgradeCoins: tier.upgradeCoins,
      upgradeTimber: tier.upgradeTimber,
      layout: tier.layoutId,
    })),
    furniture: FURNITURE_KINDS.map((kind) => {
      const def = FURNITURE_DEFS[kind];
      return {
        kind: def.kind,
        label: def.label,
        zh: def.zh,
        good: def.good,
        maxPerHome: def.maxPerHome,
        comfort: def.comfort,
        venues: [...def.venues],
      };
    }),
    effects: {
      homeSleepEnergyPer100: HOME_SLEEP_ENERGY_COMFORT_BONUS,
      homeRestEnergyPer100: HOME_REST_ENERGY_COMFORT_BONUS,
      homeHygienePer100: HOME_HYGIENE_COMFORT_BONUS,
      homeJoyPer100: HOME_JOY_COMFORT_BONUS,
      publicCleanHygieneBonus: PUBLIC_CLEAN_HYGIENE_BONUS,
      publicLowCleanlinessThreshold: PUBLIC_LOW_CLEANLINESS_THRESHOLD,
      publicLowCleanlinessDisgust: PUBLIC_LOW_CLEANLINESS_DISGUST,
      publicHighComfortJoy: PUBLIC_HIGH_COMFORT_JOY,
      clinicRecoveryEnergyBonus: CLINIC_RECOVERY_ENERGY_BONUS,
    },
    cleaning: {
      threshold: HOME_CLEAN_THRESHOLD,
      restore: HOME_CLEAN_RESTORE,
      repairThreshold: HOME_REPAIR_THRESHOLD,
      repairRestore: HOME_REPAIR_RESTORE,
      repairCostCoins: HOME_REPAIR_COST,
      publicCleanThreshold: PUBLIC_CLEAN_THRESHOLD,
      publicCleanRestore: PUBLIC_CLEAN_RESTORE,
      publicRepairThreshold: PUBLIC_REPAIR_THRESHOLD,
      publicRepairRestore: PUBLIC_REPAIR_RESTORE,
      publicRepairCostCoins: PUBLIC_REPAIR_COST,
      minCondition: INTERIOR_MIN_CONDITION,
    },
  };
  return {
    game: "town",
    roles,
    residents: residents.map((r) => ({ ...r, friends: [...r.friends] })),
    residentTraits: [...RESIDENT_TRAITS],
    skills: SKILL_IDS.map((id) => ({ ...SKILL_META[id] })),
    memoryKinds: [...MEMORY_KINDS],
    relationshipKinds: [...RELATIONSHIP_KINDS],
    mealVenues: [...MEAL_VENUES],
    residentSocialPlaces: [...RESIDENT_SOCIAL_PLACE_POOL],
    residentLeisurePlaces: [...RESIDENT_LEISURE_PLACE_POOL],
    emotionKeys: [...EMOTION_KEYS],
    activities: [...ACTIVITY_CODES],
    goals: [...GOAL_CODES],
    aiActions: [...AI_ACTIONS],
    animalSpecies: species,
    animalBehaviors: [...ANIMAL_BEHAVIORS],
    animalBaseBehaviors: [...ANIMAL_BASE_BEHAVIORS],
    animalGeneLoci: ANIMAL_GENE_LOCI.map((locus) => ({ ...ANIMAL_GENE_META[locus] })),
    residentGeneLoci: RESIDENT_GENE_LOCI.map((locus) => ({ ...RESIDENT_GENE_META[locus] })),
    forageBiomes: [...FORAGE_BIOMES],
    biomeLabels: Object.fromEntries(
      Object.entries(TOWN_BIOME_LABELS).map(([code, b]) => [code, { ...b }]),
    ),
    animalPreferenceBiomes: [...ANIMAL_BIOME_PREFERENCES],
    animalPreferenceRests: [...ANIMAL_REST_PREFERENCES],
    animalActivityCycles: [...ANIMAL_ACTIVITY_CYCLES],
    weatherKinds: [...WEATHER_KINDS],
    seasons: SEASONS.map((id) => ({
      id,
      days: SEASON_DAYS,
      baseTemperature: SEASON_BASE_TEMPERATURE[id],
      weatherWeights: SEASON_WEATHER_WEIGHTS[id].map(([kind, weight]) => ({ kind, weight })),
      hazardWeights: SEASON_HAZARD_TABLE[id].map(([kind, weight]) => ({ kind, weight })),
      cropGrowth: SEASON_CROP_GROWTH[id],
      forageRegrowth: SEASON_FORAGE_REGROWTH[id],
    })),
    calendar: {
      daysPerSeason: SEASON_DAYS,
      seasonsPerYear: SEASONS_PER_YEAR,
      yearDays: YEAR_DAYS,
    },
    hazards: HAZARD_KINDS.map((id) => ({
      ...HAZARD_DEFS[id],
      seasons: [...HAZARD_DEFS[id].seasons],
    })),
    temperatureBands: [...TEMPERATURE_BANDS],
    illnesses: ILLNESS_KINDS.map((id) => ({ ...ILLNESS_DEFS[id] })),
    incidents: INCIDENT_KINDS.map((id) => ({ ...INCIDENT_DEFS[id] })),
    health: {
      min: HEALTH_MIN,
      max: HEALTH_MAX,
      initial: HEALTH_INITIAL,
      dailyMinute: HEALTH_DAILY_MINUTE,
      dailyBaseRisk: HEALTH_DAILY_BASE_RISK,
      maxSickFraction: HEALTH_MAX_SICK_FRACTION,
      clinicDailyCapacity: CLINIC_DAILY_CAPACITY,
      clinicTreatmentFee: CLINIC_TREATMENT_FEE,
    },
    security: {
      initialLevel: SECURITY_INITIAL_LEVEL,
      incidentMinute: SECURITY_INCIDENT_MINUTE,
      cooldownDays: SECURITY_COOLDOWN_DAYS,
      responseTicks: SECURITY_RESPONSE_TICKS,
      baseIncidentChance: SECURITY_BASE_INCIDENT_CHANCE,
    },
    goods: GOOD_IDS.map((id) => ({ ...GOOD_DEFS[id] })),
    crops: CROP_KINDS.map((id) => ({ ...CROP_DEFS[id] })),
    privateWorkplaces: [...PRIVATE_WORKPLACES],
    recipes: Object.entries(WORKPLACE_RECIPES).map(([workplaceId, list]) => ({
      workplaceId,
      recipes: list.map((recipe) => ({
        id: recipe.id,
        label: recipe.label,
        inputs: { ...recipe.inputs },
        outputs: { ...recipe.outputs },
        batchesPerLabor: recipe.batchesPerLabor,
      })),
    })),
    phases: ["night", "dawn", "day", "dusk"],
    interiors,
    interiorLayouts,
    housing,
    constructionDefs: Object.values(CONSTRUCTION_DEFS).map((def) => ({
      id: def.id,
      kind: def.kind,
      label: def.label,
      zh: def.zh,
      footprint: { ...def.footprint },
      mapType: def.mapType,
      interiorType: def.interiorType,
      tier: def.tier,
      capacity: def.capacity,
      timberCost: def.timberCost,
      laborCoins: def.laborCoins,
      laborRequired: def.laborRequired,
      maxBuilders: def.maxBuilders,
      namePrefix: def.namePrefix,
      zhNamePrefix: def.zhNamePrefix,
      demand: { ...def.demand },
      demandCheckMinute: def.demandCheckMinute,
      workStartMinute: def.workStartMinute,
      workEndMinute: def.workEndMinute,
    })),
    interaction: {
      initialWallet: VISITOR_INITIAL_WALLET,
      inventoryMaxUnits: VISITOR_INVENTORY_MAX_UNITS,
      inventoryMaxStack: VISITOR_INVENTORY_MAX_STACK,
      bondMaxEdges: VISITOR_BOND_MAX_EDGES,
      talkRadius: TALK_RADIUS,
      tradeDoorRadius: TRADE_DOOR_RADIUS,
      maxTradeQty: TRADE_MAX_QTY,
      questMaxActive: QUEST_MAX_ACTIVE,
      questOfferCount: QUEST_OFFER_COUNT,
      questAcceptRadius: QUEST_ACCEPT_RADIUS,
      questTurninRadius: QUEST_TURNIN_RADIUS,
      topics: INTERACTION_TOPICS.map((id) => ({ id, zh: INTERACTION_TOPIC_ZH[id] })),
      venues: TRADE_VENUE_DEFS.map((venue) => ({
        id: venue.id,
        buildingId: venue.buildingId,
        zh: venue.zh,
        requiresInside: venue.requiresInside,
        buys: [...venue.buys],
      })),
      questTemplates: QUEST_TEMPLATES.map((template) => ({
        id: template.id,
        zh: template.zh,
        rewardCoinsBase: template.rewardCoinsBase,
        rewardCoinsPerTarget: template.rewardCoinsPerTarget,
        rewardStanding: template.rewardStanding,
      })),
    },
    places: places.map((p) => ({
      id: p.id,
      kind: p.kind,
      type: p.type,
      name: p.name,
      door: { x: p.door.x, y: p.door.y },
    })),
    counts: {
      residents: residents.length,
      wildlife: counts.wildlife,
      domestic: counts.domestic,
    },
    ticksPerDay: TOWN_TICKS_PER_DAY,
    commands: JSON.parse(JSON.stringify(TOWN_COMMAND_CATALOG)) as Record<string, unknown>,
  };
}
