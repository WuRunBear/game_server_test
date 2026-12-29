/**
 * Town world-configuration environment variables, parsed once at module load.
 *
 * `TOWN_SEED`, `TOWN_RESIDENT_COUNT`, `TOWN_WILDLIFE_COUNT` and
 * `TOWN_DOMESTIC_COUNT` configure the default `townGame` singleton. Tests and
 * the future headless town lab can bypass the env with `createTownGame(options)`.
 *
 * AI model configuration lives in `ai.ts` (`parseTownAIConfig`).
 */

export const DEFAULT_TOWN_SEED = 0x70a1d0; // 7377360
export const DEFAULT_RESIDENT_COUNT = 50;
export const DEFAULT_WILDLIFE_COUNT = 100;
export const DEFAULT_DOMESTIC_COUNT = 60;
export const DEFAULT_TOWN_MUTATION_RATE = 0.05;

export const MAX_RESIDENT_COUNT = 200;
export const MAX_WILDLIFE_COUNT = 400;
export const MAX_DOMESTIC_COUNT = 300;

export const DEFAULT_HUMAN_LIFESPAN_DAYS = 60;
export const DEFAULT_HUMAN_GESTATION_DAYS = 4;
export const DEFAULT_HUMAN_CHILD_DAYS = 3;
export const DEFAULT_HUMAN_TEEN_DAYS = 6;
export const DEFAULT_HUMAN_COURTSHIP_DAYS = 2;

export interface TownGameEnv {
  readonly seed: number;
  readonly residentCount: number;
  readonly wildlifeCount: number;
  readonly domesticCount: number;
  readonly mutationRate: number;
  readonly humanLifespanDays: number;
  readonly gestationDays: number;
  readonly humanChildDays: number;
  readonly humanTeenDays: number;
  readonly humanCourtshipDays: number;
}

function parseInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (
    raw.trim() === "" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `Invalid ${name}: ${JSON.stringify(raw)} (expected an integer in ${min}..${max})`,
    );
  }
  return value;
}

function parseMutationRate(env: Record<string, string | undefined>): number {
  const raw = env.TOWN_MUTATION_RATE;
  if (raw === undefined || raw === "") return DEFAULT_TOWN_MUTATION_RATE;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(
      `Invalid TOWN_MUTATION_RATE: ${JSON.stringify(raw)} (expected a number in 0..1)`,
    );
  }
  return value;
}

/**
 * Pure parser for the town game env. Throws descriptive errors on invalid
 * values; never mutates `env`.
 */
export function parseTownGameEnv(env: Record<string, string | undefined>): TownGameEnv {
  let seed = DEFAULT_TOWN_SEED;
  const rawSeed = env.TOWN_SEED;
  if (rawSeed !== undefined && rawSeed !== "") {
    const parsed = Number(rawSeed);
    if (rawSeed.trim() === "" || !Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(
        `Invalid TOWN_SEED: ${JSON.stringify(rawSeed)} (expected a non-negative safe integer)`,
      );
    }
    seed = parsed;
  }
  return {
    seed,
    residentCount: parseInteger(
      "TOWN_RESIDENT_COUNT",
      env.TOWN_RESIDENT_COUNT,
      DEFAULT_RESIDENT_COUNT,
      1,
      MAX_RESIDENT_COUNT,
    ),
    wildlifeCount: parseInteger(
      "TOWN_WILDLIFE_COUNT",
      env.TOWN_WILDLIFE_COUNT,
      DEFAULT_WILDLIFE_COUNT,
      0,
      MAX_WILDLIFE_COUNT,
    ),
    domesticCount: parseInteger(
      "TOWN_DOMESTIC_COUNT",
      env.TOWN_DOMESTIC_COUNT,
      DEFAULT_DOMESTIC_COUNT,
      0,
      MAX_DOMESTIC_COUNT,
    ),
    mutationRate: parseMutationRate(env),
    humanLifespanDays: parseInteger(
      "TOWN_HUMAN_LIFESPAN_DAYS",
      env.TOWN_HUMAN_LIFESPAN_DAYS,
      DEFAULT_HUMAN_LIFESPAN_DAYS,
      10,
      200,
    ),
    gestationDays: parseInteger(
      "TOWN_GESTATION_DAYS",
      env.TOWN_GESTATION_DAYS,
      DEFAULT_HUMAN_GESTATION_DAYS,
      1,
      30,
    ),
    humanChildDays: parseInteger(
      "TOWN_HUMAN_CHILD_DAYS",
      env.TOWN_HUMAN_CHILD_DAYS,
      DEFAULT_HUMAN_CHILD_DAYS,
      1,
      30,
    ),
    humanTeenDays: parseInteger(
      "TOWN_HUMAN_TEEN_DAYS",
      env.TOWN_HUMAN_TEEN_DAYS,
      DEFAULT_HUMAN_TEEN_DAYS,
      1,
      30,
    ),
    humanCourtshipDays: parseInteger(
      "TOWN_HUMAN_COURTSHIP_DAYS",
      env.TOWN_HUMAN_COURTSHIP_DAYS,
      DEFAULT_HUMAN_COURTSHIP_DAYS,
      0,
      30,
    ),
  };
}

/** Process-level defaults used by `townGame`; read once at module load. */
export const TOWN_ENV: TownGameEnv = parseTownGameEnv(process.env);
export const TOWN_SEED = TOWN_ENV.seed;
export const TOWN_RESIDENT_COUNT = TOWN_ENV.residentCount;
export const TOWN_WILDLIFE_COUNT = TOWN_ENV.wildlifeCount;
export const TOWN_DOMESTIC_COUNT = TOWN_ENV.domesticCount;
export const TOWN_MUTATION_RATE = TOWN_ENV.mutationRate;
export const TOWN_HUMAN_LIFESPAN_DAYS = TOWN_ENV.humanLifespanDays;
export const TOWN_GESTATION_DAYS = TOWN_ENV.gestationDays;
export const TOWN_HUMAN_CHILD_DAYS = TOWN_ENV.humanChildDays;
export const TOWN_HUMAN_TEEN_DAYS = TOWN_ENV.humanTeenDays;
export const TOWN_HUMAN_COURTSHIP_DAYS = TOWN_ENV.humanCourtshipDays;
