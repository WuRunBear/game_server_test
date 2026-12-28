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
  type EcologyComponent,
  type SeasonName,
  type SpaceEcologyState,
} from "./components.js";
import {
  birthsForSeason,
  BOAR_DAILY_SPAWN,
  boarCap,
  boarMinPerDay,
  ECOLOGY_BIRTH_SCARCITY_RATIO,
  ECOLOGY_BOAR_GRAZE,
  ECOLOGY_CAPACITY_PER_AREA,
  ECOLOGY_FLOOR_SCARCITY_RATIO,
  ECOLOGY_INITIAL_VEGETATION_RATIO,
  ECOLOGY_MAX_STARVATION_PER_DAY,
  ECOLOGY_RABBIT_GRAZE,
  ECOLOGY_SEASON_GROWTH_RATIO,
  rabbitCap,
  rabbitMinPerDay,
  scaleCount,
  seasonForDay,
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
}

export interface VegetationStepResult {
  capacity: number;
  /** Vegetation after seasonal regrowth, clamped to 0..capacity. */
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

/** Fresh-world Ecology component covering every known space. */
export function initialEcology(): EcologyComponent {
  const spaces: Record<string, SpaceEcologyState> = {};
  for (const space of SPACE_IDS) {
    spaces[space] = {
      vegetation: ecologyInitialVegetation(space),
      starvationDeaths: 0,
      birthsSuppressed: 0,
    };
  }
  return { spaces };
}

function nonNegativeCounter(value: unknown): number {
  if (!isFiniteNumber(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Normalize persisted/legacy Ecology data: missing spaces get fresh defaults,
 * non-finite vegetation clamps to 0..capacity and counters default to 0.
 */
export function normalizeEcology(raw: unknown): EcologyComponent {
  const rawSpaces =
    isPlainObject(raw) && isPlainObject(raw.spaces) ? raw.spaces : undefined;
  const spaces: Record<string, SpaceEcologyState> = {};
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
  }
  return { spaces };
}

function ecologyMatches(raw: unknown, normalized: EcologyComponent): boolean {
  if (!isPlainObject(raw) || !isPlainObject(raw.spaces)) return false;
  const rawSpaces = raw.spaces as Record<string, unknown>;
  if (Object.keys(rawSpaces).length !== SPACE_IDS.length) return false;
  for (const space of SPACE_IDS) {
    const value = rawSpaces[space];
    if (!isPlainObject(value)) return false;
    const expected = normalized.spaces[space]!;
    if (
      value.vegetation !== expected.vegetation ||
      value.starvationDeaths !== expected.starvationDeaths ||
      value.birthsSuppressed !== expected.birthsSuppressed ||
      Object.keys(value).length !== 3
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Read and normalize `Ecology` from the world singleton; writes a default/fixed
 * component when missing or malformed (old snapshots) so callers never throw.
 */
export function ensureEcology(world: World, worldEid: EntityId): EcologyComponent {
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

/** Seasonal vegetation regrowth (negative in winter) for a space. */
export function seasonalVegetationGrowth(space: string, season: SeasonName): number {
  const ratio = ECOLOGY_SEASON_GROWTH_RATIO[season] ?? 0;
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
  const rabbits = isFiniteNumber(input.rabbits)
    ? Math.max(0, Math.floor(input.rabbits))
    : 0;
  const boars = isFiniteNumber(input.boars)
    ? Math.max(0, Math.floor(input.boars))
    : 0;
  const current = isFiniteNumber(input.vegetation)
    ? Math.min(capacity, Math.max(0, input.vegetation))
    : 0;
  const growth = seasonalVegetationGrowth(input.space, input.season);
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
  };
}

function destroyStarvingSpecies(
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
): StarvationEventPayload[] {
  const ecology = ensureEcology(world, worldEid);
  const season = seasonForDay(day);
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
  let spawned = 0;
  let suppressed = 0;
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
    const births = birthsForSeason(space, seasonForDay(day)).rabbit;
    const room = Math.min(births, cap - afterFloor);
    if (room > 0) {
      if (birthsAllowed) {
        spawned += spawnDailyRabbits(world, day, room, space);
      } else {
        suppressed += room;
      }
    }
  }
  recordBirthsSuppressed(world, worldEid, space, suppressed);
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
  let spawned = 0;
  let suppressed = 0;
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
    const births = birthsForSeason(space, seasonForDay(day)).boar;
    const room = Math.min(births, cap - afterFloor);
    if (room > 0) {
      if (birthsAllowed) {
        spawned += spawnDailyBoars(world, day, room, space);
      } else {
        suppressed += room;
      }
    }
  }
  recordBirthsSuppressed(world, worldEid, space, suppressed);
  return spawned;
}
