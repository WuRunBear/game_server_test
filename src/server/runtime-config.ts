/**
 * Hot-reloadable runtime configuration allowlist.
 *
 * Only safe, live-effective simulation/kernel settings are reloadable:
 * slow-tick thresholds/cooldown/top-system count, AOI `viewRadius`, and the
 * per-participant/connection inbound bounds. Structural or security-sensitive
 * startup settings (ports, auth tokens/accounts, persistence, shard registry,
 * tick rate, transfer TTL, gateway socket limits) are deliberately excluded.
 *
 * Validation is fail-fast and atomic: a patch is fully validated before any
 * value is applied, so invalid reloads leave the old configuration untouched.
 */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export interface RuntimeConfig {
  /** Slow-tick warning threshold in ms (finite > 0). */
  slowTickMs: number;
  /** Minimum ms between slow-tick warnings (finite >= 0). */
  slowTickCooldownMs: number;
  /** Max systems attached to a slow-tick warning (integer >= 1). */
  slowTickTopSystems: number;
  /** AOI radius in world units (finite >= 0 or Infinity). */
  viewRadius: number;
  /** Max queued commands per participant between ticks (integer >= 1). */
  maxCommandsPerTick: number;
  /** Max inbound frames per connection between ticks (integer >= 1). */
  maxMessagesPerTick: number;
}

export type RuntimeConfigPatch = Partial<RuntimeConfig>;

export const RUNTIME_CONFIG_KEYS = [
  "slowTickMs",
  "slowTickCooldownMs",
  "slowTickTopSystems",
  "viewRadius",
  "maxCommandsPerTick",
  "maxMessagesPerTick",
] as const;

export const RUNTIME_CONFIG_ENV_KEYS = [
  "SLOW_TICK_MS",
  "SLOW_TICK_COOLDOWN_MS",
  "SLOW_TICK_TOP_SYSTEMS",
  "VIEW_RADIUS",
  "MAX_COMMANDS_PER_TICK",
  "MAX_MESSAGES_PER_TICK",
] as const;

export class RuntimeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeConfigError";
  }
}

function requireFinite(
  label: string,
  value: unknown,
  options: { min?: number; exclusiveMin?: boolean; integer?: boolean } = {},
): number {
  if (typeof value !== "number" || Number.isNaN(value) || !Number.isFinite(value)) {
    // viewRadius accepts +Infinity but not NaN/-Infinity.
    if (label === "viewRadius" && value === Number.POSITIVE_INFINITY) return value;
    throw new RuntimeConfigError(`${label} must be a finite number, got ${String(value)}`);
  }
  if (options.integer === true && !Number.isInteger(value)) {
    throw new RuntimeConfigError(`${label} must be an integer, got ${String(value)}`);
  }
  if (options.exclusiveMin === true && options.min !== undefined && !(value > options.min)) {
    throw new RuntimeConfigError(`${label} must be > ${String(options.min)}, got ${String(value)}`);
  }
  if (options.exclusiveMin !== true && options.min !== undefined && !(value >= options.min)) {
    throw new RuntimeConfigError(`${label} must be >= ${String(options.min)}, got ${String(value)}`);
  }
  return value;
}

/** Validate a partial runtime config patch without mutating anything. */
export function validateRuntimeConfigPatch(raw: unknown): RuntimeConfigPatch {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RuntimeConfigError("runtime config patch must be an object");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(RUNTIME_CONFIG_KEYS as readonly string[]).includes(key)) {
      throw new RuntimeConfigError(`unknown runtime config key "${key}"`);
    }
  }
  const patch: RuntimeConfigPatch = {};
  if (record.slowTickMs !== undefined) {
    patch.slowTickMs = requireFinite("slowTickMs", record.slowTickMs, {
      min: 0,
      exclusiveMin: true,
    });
  }
  if (record.slowTickCooldownMs !== undefined) {
    patch.slowTickCooldownMs = requireFinite("slowTickCooldownMs", record.slowTickCooldownMs, {
      min: 0,
    });
  }
  if (record.slowTickTopSystems !== undefined) {
    patch.slowTickTopSystems = requireFinite("slowTickTopSystems", record.slowTickTopSystems, {
      min: 1,
      integer: true,
    });
  }
  if (record.viewRadius !== undefined) {
    if (record.viewRadius === Number.POSITIVE_INFINITY) {
      patch.viewRadius = Number.POSITIVE_INFINITY;
    } else {
      patch.viewRadius = requireFinite("viewRadius", record.viewRadius, { min: 0 });
    }
  }
  if (record.maxCommandsPerTick !== undefined) {
    patch.maxCommandsPerTick = requireFinite("maxCommandsPerTick", record.maxCommandsPerTick, {
      min: 1,
      integer: true,
    });
  }
  if (record.maxMessagesPerTick !== undefined) {
    patch.maxMessagesPerTick = requireFinite("maxMessagesPerTick", record.maxMessagesPerTick, {
      min: 1,
      integer: true,
    });
  }
  return patch;
}

const ENV_TO_KEY: Readonly<Record<(typeof RUNTIME_CONFIG_ENV_KEYS)[number], keyof RuntimeConfig>> =
  {
    SLOW_TICK_MS: "slowTickMs",
    SLOW_TICK_COOLDOWN_MS: "slowTickCooldownMs",
    SLOW_TICK_TOP_SYSTEMS: "slowTickTopSystems",
    VIEW_RADIUS: "viewRadius",
    MAX_COMMANDS_PER_TICK: "maxCommandsPerTick",
    MAX_MESSAGES_PER_TICK: "maxMessagesPerTick",
  };

/**
 * Parse allowlisted runtime config overrides from environment variables.
 * Missing/blank keys are omitted from the returned patch (they leave the
 * current host value unchanged). Invalid values throw RuntimeConfigError.
 */
export function parseRuntimeConfigEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): RuntimeConfigPatch {
  const candidate: Record<string, number> = {};
  for (const envName of RUNTIME_CONFIG_ENV_KEYS) {
    const raw = env[envName];
    if (raw === undefined || raw.trim() === "") continue;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      if (envName === "VIEW_RADIUS" && raw.trim() === "Infinity") {
        candidate[ENV_TO_KEY[envName]] = Number.POSITIVE_INFINITY;
        continue;
      }
      throw new RuntimeConfigError(`Invalid ${envName}: ${JSON.stringify(raw)} (expected a number)`);
    }
    candidate[ENV_TO_KEY[envName]] = parsed;
  }
  try {
    return validateRuntimeConfigPatch(candidate);
  } catch (error) {
    if (error instanceof RuntimeConfigError) {
      throw new RuntimeConfigError(`Invalid runtime config env: ${error.message}`);
    }
    throw error;
  }
}

export interface RuntimeEnvReloadOptions {
  /** Env file to read; defaults to TOWN_ENV_FILE or ".env". */
  envFile?: string;
  /** Environment object updated for allowlisted keys (default process.env). */
  env?: Record<string, string | undefined>;
  /** Injectable filesystem helpers (testing). */
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
}

export interface RuntimeEnvReloadResult {
  envFile: string;
  fileLoaded: boolean;
  patch: RuntimeConfigPatch;
}

/**
 * SIGHUP-style reload: read the env file (if present), copy only allowlisted
 * runtime config keys from it into `env` (overriding previous values so live
 * edits take effect), then parse the allowlisted keys from `env`. No other
 * environment variables are touched. Invalid values throw and do not modify
 * any hosts; only allowlisted env keys already copied from the file remain in
 * `env` (callers apply the validated patch atomically).
 */
export function reloadRuntimeConfigEnvFile(
  options: RuntimeEnvReloadOptions = {},
): RuntimeEnvReloadResult {
  const env = options.env ?? process.env;
  const envFile = options.envFile ?? env.TOWN_ENV_FILE ?? ".env";
  const exists = options.exists ?? existsSync;
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  let fileLoaded = false;
  if (exists(envFile)) {
    const content = readFile(envFile);
    const parsed = parseEnv(content);
    for (const key of RUNTIME_CONFIG_ENV_KEYS) {
      const value = parsed[key];
      if (value !== undefined) env[key] = value;
    }
    fileLoaded = true;
  }
  const patch = parseRuntimeConfigEnv(env);
  return { envFile, fileLoaded, patch };
}
