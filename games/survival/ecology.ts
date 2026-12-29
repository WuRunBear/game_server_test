/**
 * Deterministic closed-loop vegetation/herbivore ecology for the survival game.
 *
 * All daily transitions are synchronous, event-free (callers emit returned
 * events online only) and use only integer day/season derivation, so online
 * `clockSystem` day boundaries and offline `advanceSurvivalOffline` produce
 * identical state. No wall clock, no RNG.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import {
  Ecology,
  Health,
  type DiseaseOutbreakState,
  type EcologyComponent,
  type EcologyMigrationRecord,
  type EcologyMigrationSpaceState,
  type EcologyMigrationState,
  type EcologyWeatherState,
  type NormalizedEcologyComponent,
  type SeasonName,
  type SpaceEcologyState,
  type WeatherKind,
} from "./components.js";
import {
  birthsForSeason,
  BOAR_DAILY_SPAWN,
  boarCap,
  boarMinPerDay,
  DAY_LENGTH_TICKS,
  ECOLOGY_BIRTH_SCARCITY_RATIO,
  ECOLOGY_BOAR_GRAZE,
  ECOLOGY_CAPACITY_PER_AREA,
  ECOLOGY_DISEASE_FERTILITY_REDUCTION,
  ECOLOGY_FLOOR_SCARCITY_RATIO,
  ECOLOGY_INITIAL_VEGETATION_RATIO,
  ECOLOGY_MAX_STARVATION_PER_DAY,
  ECOLOGY_RABBIT_GRAZE,
  ECOLOGY_SEASON_GROWTH_RATIO,
  ECOLOGY_WEATHER_GROWTH_RATIO,
  rabbitCap,
  rabbitMinPerDay,
  scaleCount,
  seasonForDay,
  weatherForTick,
} from "./content.js";
import {
  countLivingBoars,
  countLivingRabbits,
  isFiniteNumber,
  isPlainObject,
  roundTo3,
  spawnDailyBoars,
  spawnDailyRabbits,
} from "./helpers.js";
import {
  DEFAULT_AREA_SCALE,
  ISLET_AREA_SCALE,
  ISLET_SPACE,
  SPACE_IDS,
} from "./map.js";

export interface VegetationStepInput {
  space: string;
  vegetation: number;
  rabbits: number;
  boars: number;
  season: SeasonName;
  /** Weather kind driving the daily growth modifier (defaults to clear/neutral). */
  weather?: WeatherKind;
}

export interface VegetationStepResult {
  capacity: number;
  /** Vegetation after seasonal + weather regrowth, clamped to 0..capacity. */
  available: number;
  /** Rabbit + boar daily grazing demand. */
  demand: number;
  /** Vegetation after grazing, clamped to 0..capacity (rounded to 3 decimals). */
  vegetation: number;
  /** Unmet grazing demand (0 unless vegetation hit 0). */
  deficit: number;
  /** Deterministic starvation removals for this day/space. */
  rabbitDeaths: number;
  boarDeaths: number;
  totalDeaths: number;
  /** Weather kind applied to this step. */
  weather: WeatherKind;
  /** Additive growth-ratio modifier applied on top of the seasonal ratio. */
  weatherModifier: number;
}

export interface StarvationEventPayload {
  day: number;
  space: string;
  kind: "rabbit" | "boar";
  count: number;
  vegetation: number;
}

/** Spatial area factor used for a space's vegetation capacity/regrowth. */
export function ecologyAreaScale(space: string): number {
  return space === ISLET_SPACE ? ISLET_AREA_SCALE : DEFAULT_AREA_SCALE;
}

/** Base vegetation capacity for a space (scaled by area). */
export function ecologyCapacity(space: string): number {
  return roundTo3(ECOLOGY_CAPACITY_PER_AREA * ecologyAreaScale(space));
}

/** Fresh-world initial vegetation for a space. */
export function ecologyInitialVegetation(space: string): number {
  return roundTo3(ecologyCapacity(space) * ECOLOGY_INITIAL_VEGETATION_RATIO);
}

const SEASON_NAMES: readonly SeasonName[] = ["spring", "summer", "autumn", "winter"];
const WEATHER_KINDS: readonly WeatherKind[] = ["clear", "overcast", "rain", "storm"];

function isSeasonName(value: unknown): value is SeasonName {
  return typeof value === "string" && (SEASON_NAMES as readonly string[]).includes(value);
}

function isWeatherKind(value: unknown): value is WeatherKind {
  return typeof value === "string" && (WEATHER_KINDS as readonly string[]).includes(value);
}

function initialWeatherState(): EcologyWeatherState {
  return { kind: "clear", modifier: 0 };
}

function initialMigrationState(): EcologyMigrationState {
  const bySpace: Record<string, EcologyMigrationSpaceState> = {};
  for (const space of SPACE_IDS) {
    bySpace[space] = { in: 0, out: 0, lastSeason: null };
  }
  return {
    lastDay: 1,
    lastSeason: null,
    totalIn: 0,
    totalOut: 0,
    events: 0,
    bySpace,
    last: null,
  };
}

function initialDiseaseState(): DiseaseOutbreakState {
  return {
    active: false,
    kind: null,
    infected: 0,
    peakInfected: 0,
    population: 0,
    startedDay: 0,
    endedDay: 0,
    outbreaks: 0,
    deaths: 0,
    recovered: 0,
    birthsSuppressed: 0,
    immunityDays: 0,
    lastDay: 1,
  };
}

/** Fresh-world Ecology component covering every known space. */
export function initialEcology(): NormalizedEcologyComponent {
  const spaces: Record<string, SpaceEcologyState> = {};
  const weather: Record<string, EcologyWeatherState> = {};
  const disease: Record<string, DiseaseOutbreakState> = {};
  for (const space of SPACE_IDS) {
    spaces[space] = {
      vegetation: ecologyInitialVegetation(space),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
    weather[space] = initialWeatherState();
    disease[space] = initialDiseaseState();
  }
  return { spaces, weather, migration: initialMigrationState(), disease };
}

function nonNegativeCounter(value: unknown): number {
  if (!isFiniteNumber(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegativeDay(value: unknown, fallback: number): number {
  if (!isFiniteNumber(value) || value < 0) return fallback;
  return Math.floor(value);
}

function normalizeWeatherState(raw: unknown): EcologyWeatherState {
  if (!isPlainObject(raw)) return initialWeatherState();
  const kind = isWeatherKind(raw.kind) ? raw.kind : "clear";
  const modifier = isFiniteNumber(raw.modifier)
    ? roundTo3(Math.max(-1, Math.min(1, raw.modifier)))
    : weatherGrowthModifier(kind);
  return { kind, modifier };
}

function normalizeMigrationSpaceState(raw: unknown): EcologyMigrationSpaceState {
  if (!isPlainObject(raw)) return { in: 0, out: 0, lastSeason: null };
  return {
    in: nonNegativeCounter(raw.in),
    out: nonNegativeCounter(raw.out),
    lastSeason: isSeasonName(raw.lastSeason) ? raw.lastSeason : null,
  };
}

function normalizeMigrationRecord(raw: unknown): EcologyMigrationRecord | null {
  if (!isPlainObject(raw)) return null;
  if (
    !isFiniteNumber(raw.day) ||
    !isSeasonName(raw.season) ||
    (raw.kind !== "rabbit" && raw.kind !== "boar") ||
    !isFiniteNumber(raw.count) ||
    raw.count < 0 ||
    typeof raw.fromSpace !== "string" ||
    typeof raw.toSpace !== "string" ||
    raw.reason !== "scarcity"
  ) {
    return null;
  }
  return {
    day: Math.floor(raw.day),
    season: raw.season,
    kind: raw.kind,
    count: Math.floor(raw.count),
    fromSpace: raw.fromSpace,
    toSpace: raw.toSpace,
    reason: "scarcity",
  };
}

function normalizeMigrationState(raw: unknown): EcologyMigrationState {
  const defaults = initialMigrationState();
  if (!isPlainObject(raw)) return defaults;
  const rawBySpace = isPlainObject(raw.bySpace) ? raw.bySpace : undefined;
  const bySpace: Record<string, EcologyMigrationSpaceState> = {};
  for (const space of SPACE_IDS) {
    bySpace[space] = normalizeMigrationSpaceState(rawBySpace?.[space]);
  }
  return {
    lastDay: nonNegativeDay(raw.lastDay, defaults.lastDay),
    lastSeason: isSeasonName(raw.lastSeason) ? raw.lastSeason : null,
    totalIn: nonNegativeCounter(raw.totalIn),
    totalOut: nonNegativeCounter(raw.totalOut),
    events: nonNegativeCounter(raw.events),
    bySpace,
    last: normalizeMigrationRecord(raw.last),
  };
}

function normalizeDiseaseState(raw: unknown): DiseaseOutbreakState {
  const defaults = initialDiseaseState();
  if (!isPlainObject(raw)) return defaults;
  const kind = raw.kind === "rabbit" || raw.kind === "boar" ? raw.kind : null;
  const active = raw.active === true && kind !== null;
  const population = nonNegativeCounter(raw.population);
  const infected = active ? Math.min(nonNegativeCounter(raw.infected), Math.max(0, population)) : 0;
  return {
    active,
    kind,
    infected,
    peakInfected: Math.max(infected, nonNegativeCounter(raw.peakInfected)),
    population,
    startedDay: nonNegativeDay(raw.startedDay, 0),
    endedDay: nonNegativeDay(raw.endedDay, 0),
    outbreaks: nonNegativeCounter(raw.outbreaks),
    deaths: nonNegativeCounter(raw.deaths),
    recovered: nonNegativeCounter(raw.recovered),
    birthsSuppressed: nonNegativeCounter(raw.birthsSuppressed),
    immunityDays: Math.max(0, Math.floor(nonNegativeCounter(raw.immunityDays))),
    lastDay: nonNegativeDay(raw.lastDay, defaults.lastDay),
  };
}

/**
 * Normalize persisted/legacy Ecology data: missing spaces get fresh defaults,
 * non-finite vegetation clamps to 0..capacity and counters default to 0.
 * Optional weather/migration/disease depth fields are backfilled for legacy
 * snapshots while keeping the original per-space shape intact.
 */
export function normalizeEcology(raw: unknown): NormalizedEcologyComponent {
  const rawSpaces =
    isPlainObject(raw) && isPlainObject(raw.spaces) ? raw.spaces : undefined;
  const rawWeather =
    isPlainObject(raw) && isPlainObject(raw.weather) ? raw.weather : undefined;
  const rawDisease =
    isPlainObject(raw) && isPlainObject(raw.disease) ? raw.disease : undefined;
  const spaces: Record<string, SpaceEcologyState> = {};
  const weather: Record<string, EcologyWeatherState> = {};
  const disease: Record<string, DiseaseOutbreakState> = {};
  for (const space of SPACE_IDS) {
    const capacity = ecologyCapacity(space);
    const source = rawSpaces !== undefined && isPlainObject(rawSpaces[space])
      ? (rawSpaces[space] as Record<string, unknown>)
      : undefined;
    const rawVegetation = source?.vegetation;
    const vegetation = isFiniteNumber(rawVegetation)
      ? Math.min(capacity, Math.max(0, roundTo3(rawVegetation)))
      : ecologyInitialVegetation(space);
    spaces[space] = {
      vegetation,
      starvationDeaths: nonNegativeCounter(source?.starvationDeaths),
      birthsSuppressed: nonNegativeCounter(source?.birthsSuppressed),
    };
    weather[space] = normalizeWeatherState(rawWeather?.[space]);
    disease[space] = normalizeDiseaseState(rawDisease?.[space]);
  }
  return {
    spaces,
    weather,
    migration: normalizeMigrationState(isPlainObject(raw) ? raw.migration : undefined),
    disease,
  };
}

function ecologyMatches(raw: unknown, normalized: NormalizedEcologyComponent): boolean {
  if (!isPlainObject(raw) || !isPlainObject(raw.spaces)) return false;
  return JSON.stringify(raw) === JSON.stringify(normalized);
}

/**
 * Read and normalize `Ecology` from the world singleton; writes a default/fixed
 * component when missing or malformed (old snapshots) so callers never throw.
 */
export function ensureEcology(world: World, worldEid: EntityId): NormalizedEcologyComponent {
  const raw = world.getComponent(worldEid, Ecology);
  const normalized = normalizeEcology(raw);
  if (!ecologyMatches(raw, normalized)) {
    world.setComponent(worldEid, Ecology, normalized);
  }
  return normalized;
}

/** Total daily grazing demand for a count of living rabbits and boars. */
export function grazingDemand(rabbits: number, boars: number): number {
  const r = isFiniteNumber(rabbits) ? Math.max(0, rabbits) : 0;
  const b = isFiniteNumber(boars) ? Math.max(0, boars) : 0;
  return roundTo3(r * ECOLOGY_RABBIT_GRAZE + b * ECOLOGY_BOAR_GRAZE);
}

/** Additive daily growth-ratio modifier for a weather kind. */
export function weatherGrowthModifier(weather: WeatherKind): number {
  return ECOLOGY_WEATHER_GROWTH_RATIO[weather] ?? 0;
}

/**
 * Deterministic weather used by the daily ecology step for a 1-based clock day:
 * the weather kind at that day's boundary tick (`(day - 1) * 1200`). Online
 * clockSystem and offline day stepping both use this same pure derivation.
 */
export function ecologyWeatherForDay(day: number): WeatherKind {
  const normalized = isFiniteNumber(day) ? Math.max(1, Math.floor(day)) : 1;
  return weatherForTick((normalized - 1) * DAY_LENGTH_TICKS);
}

/**
 * Seasonal vegetation regrowth (negative in winter) for a space, optionally
 * shifted by the day's deterministic weather modifier (clear/neutral default).
 */
export function seasonalVegetationGrowth(
  space: string,
  season: SeasonName,
  weather: WeatherKind = "clear",
): number {
  const ratio = (ECOLOGY_SEASON_GROWTH_RATIO[season] ?? 0) + weatherGrowthModifier(weather);
  return roundTo3(ecologyCapacity(space) * ratio);
}

/** Vegetation as a fraction of capacity (clamped to 0..1). */
export function vegetationRatio(vegetation: number, capacity: number): number {
  if (!(capacity > 0) || !isFiniteNumber(vegetation)) return 0;
  return Math.min(1, Math.max(0, vegetation / capacity));
}

/**
 * Allocate a bounded number of starvation deaths between rabbits and boars
 * proportionally to each species' grazing demand (largest-remainder rounding,
 * ties to rabbits). Deterministic and never exceeds living counts.
 */
function allocateStarvationDeaths(
  rabbits: number,
  boars: number,
  totalDeaths: number,
): { rabbitDeaths: number; boarDeaths: number } {
  if (totalDeaths <= 0 || rabbits + boars <= 0) {
    return { rabbitDeaths: 0, boarDeaths: 0 };
  }
  const total = Math.min(totalDeaths, rabbits + boars);
  const rabbitDemand = Math.max(0, rabbits) * ECOLOGY_RABBIT_GRAZE;
  const boarDemand = Math.max(0, boars) * ECOLOGY_BOAR_GRAZE;
  const demand = rabbitDemand + boarDemand;
  if (!(demand > 0)) {
    const rabbitDeaths = Math.min(rabbits, total);
    return { rabbitDeaths, boarDeaths: Math.min(boars, total - rabbitDeaths) };
  }
  const rabbitRaw = (total * rabbitDemand) / demand;
  const boarRaw = (total * boarDemand) / demand;
  let rabbitDeaths = Math.min(rabbits, Math.floor(rabbitRaw));
  let boarDeaths = Math.min(boars, Math.floor(boarRaw));
  let remaining = total - rabbitDeaths - boarDeaths;
  const rabbitFrac = rabbitRaw - Math.floor(rabbitRaw);
  const boarFrac = boarRaw - Math.floor(boarRaw);
  while (remaining > 0 && rabbitDeaths + boarDeaths < total) {
    const rabbitRoom = rabbits - rabbitDeaths;
    const boarRoom = boars - boarDeaths;
    if (rabbitRoom <= 0 && boarRoom <= 0) break;
    let giveRabbit: boolean;
    if (rabbitRoom <= 0) giveRabbit = false;
    else if (boarRoom <= 0) giveRabbit = true;
    else if (rabbitFrac > boarFrac + 1e-9) giveRabbit = true;
    else if (boarFrac > rabbitFrac + 1e-9) giveRabbit = false;
    else giveRabbit = true;
    if (giveRabbit) rabbitDeaths += 1;
    else boarDeaths += 1;
    remaining -= 1;
  }
  return { rabbitDeaths, boarDeaths };
}

/**
 * Pure daily vegetation step for one space: apply seasonal regrowth, consume
 * grazing demand, clamp to 0..capacity and compute bounded starvation deaths.
 * `rabbits`/`boars` are living counts at the day transition before any births.
 */
export function stepVegetation(input: VegetationStepInput): VegetationStepResult {
  const capacity = ecologyCapacity(input.space);
  const weather: WeatherKind = input.weather ?? "clear";
  const weatherModifier = weatherGrowthModifier(weather);
  const rabbits = isFiniteNumber(input.rabbits)
    ? Math.max(0, Math.floor(input.rabbits))
    : 0;
  const boars = isFiniteNumber(input.boars)
    ? Math.max(0, Math.floor(input.boars))
    : 0;
  const current = isFiniteNumber(input.vegetation)
    ? Math.min(capacity, Math.max(0, input.vegetation))
    : 0;
  const growth = seasonalVegetationGrowth(input.space, input.season, weather);
  const available = roundTo3(Math.min(capacity, Math.max(0, current + growth)));
  const demand = grazingDemand(rabbits, boars);

  let vegetation: number;
  let deficit: number;
  const rawDeficit = demand - available;
  if (rawDeficit <= 0) {
    vegetation = roundTo3(Math.max(0, available - demand));
    deficit = 0;
  } else {
    vegetation = 0;
    deficit = roundTo3(rawDeficit);
  }

  let rabbitDeaths = 0;
  let boarDeaths = 0;
  const totalHerbivores = rabbits + boars;
  if (rawDeficit > 0 && totalHerbivores > 0 && demand > 0) {
    const rawDeaths = roundTo3((totalHerbivores * rawDeficit) / demand);
    const maxDeaths = scaleCount(ECOLOGY_MAX_STARVATION_PER_DAY, ecologyAreaScale(input.space));
    const totalDeaths = Math.min(
      totalHerbivores,
      Math.max(1, maxDeaths),
      Math.max(1, Math.ceil(rawDeaths)),
    );
    const allocated = allocateStarvationDeaths(rabbits, boars, totalDeaths);
    rabbitDeaths = allocated.rabbitDeaths;
    boarDeaths = allocated.boarDeaths;
  }

  return {
    capacity,
    available,
    demand,
    vegetation,
    deficit,
    rabbitDeaths,
    boarDeaths,
    totalDeaths: rabbitDeaths + boarDeaths,
    weather,
    weatherModifier,
  };
}

/**
 * Remove up to `count` living rabbits/boars in a space deterministically:
 * lowest Health.current first, ties ascending entity id. Returns actual removed.
 */
export function removeWeakestLivingSpecies(
  world: World,
  kind: "rabbit" | "boar",
  space: string,
  count: number,
): number {
  if (count <= 0) return 0;
  const candidates: Array<{ eid: EntityId; health: number }> = [];
  for (const eid of world.findByKind(kind)) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    const health = world.getComponent(eid, Health);
    if (!health || !isFiniteNumber(health.current) || health.current <= 0) continue;
    candidates.push({ eid, health: health.current });
  }
  candidates.sort((a, b) => a.health - b.health || a.eid - b.eid);
  const removed = candidates.slice(0, count);
  for (const candidate of removed) world.destroyEntity(candidate.eid);
  return removed.length;
}

const destroyStarvingSpecies = removeWeakestLivingSpecies;

/**
 * Run the deterministic per-day ecology phase for every space: seasonal
 * regrowth + grazing + bounded starvation removal. Returns starvation event
 * payloads in space order (rabbit before boar); callers emit them online and
 * ignore them offline.
 */
export function applyDailyEcologyForDay(
  world: World,
  worldEid: EntityId,
  day: number,
  weatherOverride?: WeatherKind,
): StarvationEventPayload[] {
  const ecology = ensureEcology(world, worldEid);
  const season = seasonForDay(day);
  const weather = weatherOverride ?? ecologyWeatherForDay(day);
  const events: StarvationEventPayload[] = [];
  for (const space of SPACE_IDS) {
    const state = ecology.spaces[space] ?? {
      vegetation: ecologyInitialVegetation(space),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
    const rabbits = countLivingRabbits(world, space);
    const boars = countLivingBoars(world, space);
    const step = stepVegetation({
      space,
      vegetation: state.vegetation,
      rabbits,
      boars,
      season,
      weather,
    });
    const rabbitDeaths =
      step.rabbitDeaths > 0
        ? destroyStarvingSpecies(world, "rabbit", space, step.rabbitDeaths)
        : 0;
    const boarDeaths =
      step.boarDeaths > 0
        ? destroyStarvingSpecies(world, "boar", space, step.boarDeaths)
        : 0;
    ecology.spaces[space] = {
      vegetation: step.vegetation,
      starvationDeaths: state.starvationDeaths + rabbitDeaths + boarDeaths,
      birthsSuppressed: state.birthsSuppressed,
    };
    ecology.weather[space] = { kind: weather, modifier: step.weatherModifier };
    if (rabbitDeaths > 0) {
      events.push({
        day,
        space,
        kind: "rabbit",
        count: rabbitDeaths,
        vegetation: step.vegetation,
      });
    }
    if (boarDeaths > 0) {
      events.push({
        day,
        space,
        kind: "boar",
        count: boarDeaths,
        vegetation: step.vegetation,
      });
    }
  }
  world.setComponent(worldEid, Ecology, ecology);
  return events;
}

function spaceScarcity(world: World, worldEid: EntityId, space: string): {
  birthsAllowed: boolean;
  floorAllowed: boolean;
} {
  const ecology = ensureEcology(world, worldEid);
  const state = ecology.spaces[space];
  const ratio = vegetationRatio(
    state?.vegetation ?? ecologyInitialVegetation(space),
    ecologyCapacity(space),
  );
  return {
    birthsAllowed: ratio >= ECOLOGY_BIRTH_SCARCITY_RATIO,
    floorAllowed: ratio >= ECOLOGY_FLOOR_SCARCITY_RATIO,
  };
}

function recordBirthsSuppressed(
  world: World,
  worldEid: EntityId,
  space: string,
  suppressed: number,
): void {
  if (suppressed <= 0) return;
  const ecology = ensureEcology(world, worldEid);
  const state = ecology.spaces[space];
  if (!state) return;
  ecology.spaces[space] = {
    ...state,
    birthsSuppressed: state.birthsSuppressed + suppressed,
  };
  world.setComponent(worldEid, Ecology, ecology);
}

function recordDiseaseBirthsSuppressed(
  world: World,
  worldEid: EntityId,
  space: string,
  suppressed: number,
): void {
  if (suppressed <= 0) return;
  const ecology = ensureEcology(world, worldEid);
  const state = ecology.disease[space];
  if (!state) return;
  ecology.disease[space] = {
    ...state,
    birthsSuppressed: state.birthsSuppressed + suppressed,
  };
  world.setComponent(worldEid, Ecology, ecology);
}

/**
 * Daily rabbit update with vegetation feedback: floor refill is suppressed
 * below the severe-scarcity ratio, seasonal births below the scarcity ratio.
 * Identical spawn order/planner as the original daily rabbit update.
 */
export function applyDailyRabbitsWithEcology(
  world: World,
  worldEid: EntityId,
  day: number,
  space: string,
): number {
  const { birthsAllowed, floorAllowed } = spaceScarcity(world, worldEid, space);
  const disease = ensureEcology(world, worldEid).disease[space];
  const fertilityReduced = disease?.active === true && disease.kind === "rabbit";
  let spawned = 0;
  let suppressed = 0;
  let diseaseSuppressed = 0;
  const minimum = rabbitMinPerDay(space);
  const living = countLivingRabbits(world, space);
  if (living < minimum) {
    const deficit = minimum - living;
    if (floorAllowed) {
      spawned += spawnDailyRabbits(world, day, deficit, space);
    } else {
      suppressed += deficit;
    }
  }
  const afterFloor = countLivingRabbits(world, space);
  const cap = rabbitCap(space);
  if (afterFloor < cap) {
    const baseBirths = birthsForSeason(space, seasonForDay(day)).rabbit;
    const births = fertilityReduced
      ? Math.floor(baseBirths * (1 - ECOLOGY_DISEASE_FERTILITY_REDUCTION))
      : baseBirths;
    const room = Math.min(births, cap - afterFloor);
    const baseRoom = Math.min(baseBirths, cap - afterFloor);
    diseaseSuppressed = Math.max(0, baseRoom - room);
    if (room > 0) {
      if (birthsAllowed) {
        spawned += spawnDailyRabbits(world, day, room, space);
      } else {
        suppressed += room;
      }
    }
  }
  recordBirthsSuppressed(world, worldEid, space, suppressed);
  recordDiseaseBirthsSuppressed(world, worldEid, space, diseaseSuppressed);
  return spawned;
}

/**
 * Daily boar update with vegetation feedback (same rules/planners as rabbits,
 * boar floor capped at BOAR_DAILY_SPAWN per day per space).
 */
export function applyDailyBoarsWithEcology(
  world: World,
  worldEid: EntityId,
  day: number,
  space: string,
): number {
  const { birthsAllowed, floorAllowed } = spaceScarcity(world, worldEid, space);
  const disease = ensureEcology(world, worldEid).disease[space];
  const fertilityReduced = disease?.active === true && disease.kind === "boar";
  let spawned = 0;
  let suppressed = 0;
  let diseaseSuppressed = 0;
  const minimum = boarMinPerDay(space);
  const living = countLivingBoars(world, space);
  if (living < minimum) {
    const floorCount = Math.min(BOAR_DAILY_SPAWN, minimum - living);
    if (floorCount > 0) {
      if (floorAllowed) {
        spawned += spawnDailyBoars(world, day, floorCount, space);
      } else {
        suppressed += floorCount;
      }
    }
  }
  const afterFloor = countLivingBoars(world, space);
  const cap = boarCap(space);
  if (afterFloor < cap) {
    const baseBirths = birthsForSeason(space, seasonForDay(day)).boar;
    const births = fertilityReduced
      ? Math.floor(baseBirths * (1 - ECOLOGY_DISEASE_FERTILITY_REDUCTION))
      : baseBirths;
    const room = Math.min(births, cap - afterFloor);
    const baseRoom = Math.min(baseBirths, cap - afterFloor);
    diseaseSuppressed = Math.max(0, baseRoom - room);
    if (room > 0) {
      if (birthsAllowed) {
        spawned += spawnDailyBoars(world, day, room, space);
      } else {
        suppressed += room;
      }
    }
  }
  recordBirthsSuppressed(world, worldEid, space, suppressed);
  recordDiseaseBirthsSuppressed(world, worldEid, space, diseaseSuppressed);
  return spawned;
}
