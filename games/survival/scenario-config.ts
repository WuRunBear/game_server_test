/**
 * Module-load scenario configuration for the Survival Island game.
 *
 * Default (all env unset) leaves the original survival-island game untouched.
 * `SURVIVAL_SCENARIO=island-town` enables the 300-NPC autonomous town island
 * scenario and its optional tuning env vars.
 * `SURVIVAL_SCENARIO=island-life` enables the ~50-NPC living-island scenario
 * (local ecology, animal food web, GOAP/utility NPC agents and social bonds)
 * and its `SURVIVAL_LIFE_*` tuning env vars.
 */

export const ISLAND_TOWN_SCENARIO = "island-town" as const;
export const ISLAND_LIFE_SCENARIO = "island-life" as const;
export type SurvivalScenario = typeof ISLAND_TOWN_SCENARIO | typeof ISLAND_LIFE_SCENARIO;

export const DEFAULT_ISLAND_TOWN_SEED = 0x70a175;
export const DEFAULT_ISLAND_TOWN_MAP_SIZE = 128;
export const MIN_ISLAND_TOWN_MAP_SIZE = 64;
export const MAX_ISLAND_TOWN_MAP_SIZE = 192;
export const DEFAULT_ISLAND_TOWN_NPC_COUNT = 300;
export const MIN_ISLAND_TOWN_NPC_COUNT = 2;
export const MAX_ISLAND_TOWN_NPC_COUNT = 400;

export const DEFAULT_ISLAND_LIFE_SEED = 0x1f1fe;
export const DEFAULT_ISLAND_LIFE_MAP_SIZE = 128;
export const MIN_ISLAND_LIFE_MAP_SIZE = 64;
export const MAX_ISLAND_LIFE_MAP_SIZE = 192;
export const DEFAULT_ISLAND_LIFE_NPC_COUNT = 50;
export const MIN_ISLAND_LIFE_NPC_COUNT = 2;
export const MAX_ISLAND_LIFE_NPC_COUNT = 200;

export interface IslandTownConfig {
  readonly scenario: typeof ISLAND_TOWN_SCENARIO;
  readonly seed: number;
  readonly mapSize: number;
  readonly npcCount: number;
}

export interface IslandLifeConfig {
  readonly scenario: typeof ISLAND_LIFE_SCENARIO;
  readonly seed: number;
  readonly mapSize: number;
  readonly npcCount: number;
}

function resolveScenario(): SurvivalScenario | null {
  const raw = process.env.SURVIVAL_SCENARIO;
  if (raw === undefined || raw.trim() === "") return null;
  const value = raw.trim();
  if (value === ISLAND_TOWN_SCENARIO) return ISLAND_TOWN_SCENARIO;
  if (value === ISLAND_LIFE_SCENARIO) return ISLAND_LIFE_SCENARIO;
  throw new Error(
    `Invalid SURVIVAL_SCENARIO: ${JSON.stringify(raw)} (expected "island-town", "island-life" or unset/empty)`,
  );
}

function resolveSeedEnv(name: string, raw: string | undefined, defaultValue: number): number {
  if (raw === undefined) return defaultValue;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid ${name}: ${JSON.stringify(raw)} (expected a non-negative safe integer)`,
    );
  }
  return value;
}

function resolveIntEnv(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return defaultValue;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid ${name}: ${JSON.stringify(raw)} (expected an integer in ${min}..${max})`,
    );
  }
  return value;
}

/** Resolved `SURVIVAL_SCENARIO` (`"island-town"`, `"island-life"` or null when unset/empty). */
export const SURVIVAL_SCENARIO: SurvivalScenario | null = resolveScenario();
/** True when the island-town scenario is enabled for this module instance. */
export const ISLAND_TOWN_ENABLED: boolean = SURVIVAL_SCENARIO === ISLAND_TOWN_SCENARIO;
/** True when the island-life scenario is enabled for this module instance. */
export const ISLAND_LIFE_ENABLED: boolean = SURVIVAL_SCENARIO === ISLAND_LIFE_SCENARIO;

function resolveIslandTownConfig(): IslandTownConfig {
  // Validate scenario tuning env whenever present (fail-fast), even if the
  // scenario itself is disabled; values only affect the scenario game.
  const seed = resolveSeedEnv(
    "SURVIVAL_TOWN_SEED",
    process.env.SURVIVAL_TOWN_SEED,
    DEFAULT_ISLAND_TOWN_SEED,
  );
  const mapSize = resolveIntEnv(
    "SURVIVAL_TOWN_MAP_SIZE",
    process.env.SURVIVAL_TOWN_MAP_SIZE,
    DEFAULT_ISLAND_TOWN_MAP_SIZE,
    MIN_ISLAND_TOWN_MAP_SIZE,
    MAX_ISLAND_TOWN_MAP_SIZE,
  );
  const npcCount = resolveIntEnv(
    "SURVIVAL_TOWN_NPC_COUNT",
    process.env.SURVIVAL_TOWN_NPC_COUNT,
    DEFAULT_ISLAND_TOWN_NPC_COUNT,
    MIN_ISLAND_TOWN_NPC_COUNT,
    MAX_ISLAND_TOWN_NPC_COUNT,
  );
  if (!ISLAND_TOWN_ENABLED) {
    return Object.freeze({
      scenario: ISLAND_TOWN_SCENARIO,
      seed: DEFAULT_ISLAND_TOWN_SEED,
      mapSize: DEFAULT_ISLAND_TOWN_MAP_SIZE,
      npcCount: DEFAULT_ISLAND_TOWN_NPC_COUNT,
    });
  }
  return Object.freeze({
    scenario: ISLAND_TOWN_SCENARIO,
    seed,
    mapSize,
    npcCount,
  });
}

function resolveIslandLifeConfig(): IslandLifeConfig {
  // Validate scenario tuning env whenever present (fail-fast), even if the
  // scenario itself is disabled; values only affect the scenario game.
  const seed = resolveSeedEnv(
    "SURVIVAL_LIFE_SEED",
    process.env.SURVIVAL_LIFE_SEED,
    DEFAULT_ISLAND_LIFE_SEED,
  );
  const mapSize = resolveIntEnv(
    "SURVIVAL_LIFE_MAP_SIZE",
    process.env.SURVIVAL_LIFE_MAP_SIZE,
    DEFAULT_ISLAND_LIFE_MAP_SIZE,
    MIN_ISLAND_LIFE_MAP_SIZE,
    MAX_ISLAND_LIFE_MAP_SIZE,
  );
  const npcCount = resolveIntEnv(
    "SURVIVAL_LIFE_NPC_COUNT",
    process.env.SURVIVAL_LIFE_NPC_COUNT,
    DEFAULT_ISLAND_LIFE_NPC_COUNT,
    MIN_ISLAND_LIFE_NPC_COUNT,
    MAX_ISLAND_LIFE_NPC_COUNT,
  );
  if (!ISLAND_LIFE_ENABLED) {
    return Object.freeze({
      scenario: ISLAND_LIFE_SCENARIO,
      seed: DEFAULT_ISLAND_LIFE_SEED,
      mapSize: DEFAULT_ISLAND_LIFE_MAP_SIZE,
      npcCount: DEFAULT_ISLAND_LIFE_NPC_COUNT,
    });
  }
  return Object.freeze({
    scenario: ISLAND_LIFE_SCENARIO,
    seed,
    mapSize,
    npcCount,
  });
}

/** Resolved island-town scenario config (defaults when scenario is disabled). */
export const ISLAND_TOWN_CONFIG: IslandTownConfig = resolveIslandTownConfig();
/** Resolved island-life scenario config (defaults when scenario is disabled). */
export const ISLAND_LIFE_CONFIG: IslandLifeConfig = resolveIslandLifeConfig();
