/**
 * External AI brain bridge for town residents.
 *
 * Residents are driven by the deterministic behavior tree by default. When
 * `TOWN_AI_BASE_URL` is configured, `TownAIService` assigns selected residents
 * (`TOWN_AI_RESIDENTS`) to an OpenAI-compatible chat-completions endpoint:
 *
 * - Requests run asynchronously off the simulation tick with a timeout and
 *   bounded concurrency; invalid/slow/failed responses fall back to the BT.
 * - Accepted decisions become a `ResidentDirective` component with a tick
 *   expiry (`issuedTick`/`untilTick`); the resident system interprets it while
 *   active and resumes the behavior tree afterwards.
 * - The API key is only sent in the Authorization header: it is never logged,
 *   returned in stats or included in error strings.
 *
 * `parseTownAIConfig` reads env; `TownAIService` supports injected fetch/clock/
 * timer functions for tests (no real network needed).
 */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { EntityId } from "../../src/core/types.js";
import type { Logger } from "../../src/core/logger.js";
import { silentLogger } from "../../src/core/logger.js";
import type { World } from "../../src/core/world.js";
import type { CommandHandler, GameContext, SessionInfo, System } from "../../src/game/definition.js";
import {
  Emotions,
  ResidentAIPlan,
  ResidentDirective,
  ResidentFamily,
  ResidentHealth,
  ResidentInfo,
  ResidentLifecycle,
  ResidentGenome,
  ResidentMemory,
  ResidentMotion,
  ResidentNeeds,
  ResidentPreferences,
  ResidentEconomy,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  ResidentVisitorBonds,
  TownAIStats,
  TownClock,
  TownEconomy,
  TownHazards,
  TownInteriors,
  TownSecurity,
  TownWeather,
  type ResidentAIPlanComponent,
  type ResidentAIPlanStepState,
  type ResidentInfoComponent,
  type TownAICircuitState,
  type TownAIStatsComponent,
} from "./components.js";
import { expressResidentGenome } from "./genetics.js";
import {
  AI_ACTIONS,
  INTERIOR_DEFS,
  INTERIOR_DEF_LIST,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  homeTierCapacity,
  isInteriorOpenAt,
  type AiAction,
  type MemoryKind,
  type RelationshipKind,
  type SkillId,
} from "./content.js";
import { TOWN_PLACE_IDS, TOWN_PLACE_ID_LIST } from "./map.js";
import { ensureAiStats, getWorldEntity, patchResidentState } from "./helpers.js";
import { dominantEmotion } from "./emotions.js";
import {
  MEMORY_AI_SUMMARY_LIMIT,
  importantMemories,
  memorySummaryLine,
  recentMemories,
  topMemoriesForRecall,
} from "./memory.js";
import { summarizeRelationships } from "./relationships.js";
import { rolePrimarySkillFor, skillLevel, topSkills } from "./skills.js";
import {
  interiorOccupants,
  interiorServiceCapacity,
  interiorServiceUsage,
} from "./interiors.js";
import { completedHomes, interiorDefForWorld } from "./homes.js";
import { hasLivingDoctor } from "./health.js";
import { guardCoveragePreview } from "./security.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const DEFAULT_TOWN_AI_MODEL = "gpt-4o-mini";
export const DEFAULT_TOWN_AI_INTERVAL_MS = 3000;
export const DEFAULT_TOWN_AI_TIMEOUT_MS = 5000;
export const DEFAULT_TOWN_AI_MAX_CONCURRENCY = 4;
export const DEFAULT_TOWN_AI_TEMPERATURE = 0.2;
export const DEFAULT_TOWN_AI_RESIDENTS = "none";
export const DEFAULT_TOWN_AI_MAX_REQUESTS_PER_DAY = 500;
export const DEFAULT_TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY = 200;
export const DEFAULT_TOWN_AI_MAX_CONSECUTIVE_FAILURES = 5;
export const DEFAULT_TOWN_AI_CIRCUIT_COOLDOWN_MS = 30_000;
export const DEFAULT_TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS = 300_000;
export const DEFAULT_TOWN_AI_SKIP_SLEEPING = false;
export const DEFAULT_TOWN_AI_PLAN_STEP_TICKS = 60;
export const DEFAULT_TOWN_AI_MAX_PLAN_STEPS = 4;
export const DEFAULT_TOWN_AI_MAX_OUTPUT_TOKENS = 120;
export const TOWN_AI_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "max"] as const;
export type TownAIReasoningEffort = (typeof TOWN_AI_REASONING_EFFORTS)[number];
export const USER_AGENT = "persistent-world-server/0.1";
export const MAX_AI_RESPONSE_CHARS = 65536;
export const MAX_AI_TARGET_CHARS = 64;
export const MAX_AI_REASON_CHARS = 160;
export const MAX_AI_GOAL_CHARS = 120;
export const MAX_AI_RESIDENT_NAME_CHARS = 100;
export const MAX_AI_RESIDENT_ENTRIES = 200;
export const MAX_AI_PLAN_STEPS = 4;
export const MAX_AI_PLAN_STEP_TICKS = 600;
export const MAX_AI_OBSERVATION_CHARS = 12_000;

export const TOWN_AI_ENV_KEYS = [
  "TOWN_AI_BASE_URL",
  "TOWN_AI_API_KEY",
  "TOWN_AI_MODEL",
  "TOWN_AI_RESIDENTS",
  "TOWN_AI_INTERVAL_MS",
  "TOWN_AI_TIMEOUT_MS",
  "TOWN_AI_MAX_CONCURRENCY",
  "TOWN_AI_TEMPERATURE",
  "TOWN_AI_REASONING_EFFORT",
  "TOWN_AI_MAX_REQUESTS_PER_DAY",
  "TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY",
  "TOWN_AI_MAX_CONSECUTIVE_FAILURES",
  "TOWN_AI_CIRCUIT_COOLDOWN_MS",
  "TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS",
  "TOWN_AI_SKIP_SLEEPING",
  "TOWN_AI_PLAN_STEP_TICKS",
  "TOWN_AI_MAX_PLAN_STEPS",
  "TOWN_AI_MAX_OUTPUT_TOKENS",
] as const;

export interface TownAIConfig {
  /** True when a base URL is configured and the service should run. */
  enabled: boolean;
  baseUrl: string | null;
  apiKey: string | null;
  model: string;
  /** "none", "all", or comma-separated resident ids/names. */
  residents: string;
  intervalMs: number;
  timeoutMs: number;
  maxConcurrency: number;
  temperature: number;
  /** Optional chat-completions reasoning_effort (null = omit from request body). */
  reasoningEffort: string | null;
  /**
   * Optional cost/control fields added for deeper LLM integration. They are
   * omitted from `parseTownAIConfig({})` for backward-compatible default shape
   * and resolved to their documented defaults by `normalizeTownAIConfig` /
   * `TownAIService` / `describeTownAIConfig`. 0 day caps mean unlimited.
   */
  maxRequestsPerDay?: number;
  maxRequestsPerResidentPerDay?: number;
  maxConsecutiveFailures?: number;
  circuitCooldownMs?: number;
  circuitMaxCooldownMs?: number;
  skipSleeping?: boolean;
  planStepTicks?: number;
  maxPlanSteps?: number;
  maxOutputTokens?: number;
}

export interface ResolvedTownAIConfig
  extends Omit<
    TownAIConfig,
    | "maxRequestsPerDay"
    | "maxRequestsPerResidentPerDay"
    | "maxConsecutiveFailures"
    | "circuitCooldownMs"
    | "circuitMaxCooldownMs"
    | "skipSleeping"
    | "planStepTicks"
    | "maxPlanSteps"
    | "maxOutputTokens"
  > {
  maxRequestsPerDay: number;
  maxRequestsPerResidentPerDay: number;
  maxConsecutiveFailures: number;
  circuitCooldownMs: number;
  circuitMaxCooldownMs: number;
  skipSleeping: boolean;
  planStepTicks: number;
  maxPlanSteps: number;
  maxOutputTokens: number;
}

export const TOWN_AI_RUNTIME_CONFIG_KEYS = [
  "model",
  "residents",
  "intervalMs",
  "timeoutMs",
  "maxConcurrency",
  "temperature",
  "reasoningEffort",
  "maxRequestsPerDay",
  "maxRequestsPerResidentPerDay",
  "maxConsecutiveFailures",
  "circuitCooldownMs",
  "circuitMaxCooldownMs",
  "skipSleeping",
  "planStepTicks",
  "maxPlanSteps",
  "maxOutputTokens",
] as const;

export type TownAIRuntimeConfigKey = (typeof TOWN_AI_RUNTIME_CONFIG_KEYS)[number];
export type TownAIConfigPatch = Partial<
  Pick<
    ResolvedTownAIConfig,
    | "model"
    | "residents"
    | "intervalMs"
    | "timeoutMs"
    | "maxConcurrency"
    | "temperature"
    | "reasoningEffort"
    | "maxRequestsPerDay"
    | "maxRequestsPerResidentPerDay"
    | "maxConsecutiveFailures"
    | "circuitCooldownMs"
    | "circuitMaxCooldownMs"
    | "skipSleeping"
    | "planStepTicks"
    | "maxPlanSteps"
    | "maxOutputTokens"
  >
>;

function envString(env: Record<string, string | undefined>, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseBoundedInt(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: ${JSON.stringify(raw)} (expected an integer in ${min}..${max})`);
  }
  return value;
}

export interface ParsedResidentsSpec {
  mode: "none" | "all" | "list";
  entries: string[];
}

/** Parse `TOWN_AI_RESIDENTS`: "none", "all", or comma-separated ids/names. */
export function parseResidentsSpec(raw: string): ParsedResidentsSpec {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "" || lower === "none") return { mode: "none", entries: [] };
  if (lower === "all") return { mode: "all", entries: [] };
  const entries: string[] = [];
  for (const part of trimmed.split(",")) {
    const entry = part.trim();
    if (entry.length === 0) {
      throw new Error("Invalid TOWN_AI_RESIDENTS: comma-separated entries must be non-empty");
    }
    if (entry.length > MAX_AI_RESIDENT_NAME_CHARS) {
      throw new Error(
        `Invalid TOWN_AI_RESIDENTS: entry exceeds ${MAX_AI_RESIDENT_NAME_CHARS} characters`,
      );
    }
    entries.push(entry);
  }
  if (entries.length > MAX_AI_RESIDENT_ENTRIES) {
    throw new Error(
      `Invalid TOWN_AI_RESIDENTS: too many entries (max ${MAX_AI_RESIDENT_ENTRIES})`,
    );
  }
  return { mode: "list", entries };
}

function parseOptionalBoundedInt(
  name: string,
  raw: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return parseBoundedInt(name, raw, 0, min, max);
}

function parseEnvBoolean(name: string, raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new Error(
    `Invalid ${name}: ${JSON.stringify(raw)} (expected "1", "true", "0" or "false")`,
  );
}

function normalizeBaseUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new Error("Invalid TOWN_AI_BASE_URL: expected a valid http(s) URL");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid TOWN_AI_BASE_URL: expected a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid TOWN_AI_BASE_URL: expected an http(s) URL");
  }
  let normalized = trimmed.replace(/\/+$/, "");
  normalized = normalized.replace(/\/chat\/completions$/, "");
  return normalized;
}

function requireConfigInt(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: ${String(value)} (expected an integer in ${min}..${max})`);
  }
  return value;
}

function normalizeReasoningEffort(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(
      `Invalid TOWN_AI_REASONING_EFFORT: expected one of ${TOWN_AI_REASONING_EFFORTS.join(", ")} or null`,
    );
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "") return null;
  if (!(TOWN_AI_REASONING_EFFORTS as readonly string[]).includes(trimmed)) {
    throw new Error(
      `Invalid TOWN_AI_REASONING_EFFORT: ${JSON.stringify(value)} (expected one of ${TOWN_AI_REASONING_EFFORTS.join(", ")})`,
    );
  }
  return trimmed;
}

/**
 * Resolve defaults and strictly validate any `TownAIConfig` (including manual
 * configs that omit the optional cost/control fields). Throws on invalid
 * values; never includes secrets in error messages.
 */
export function normalizeTownAIConfig(config: TownAIConfig): ResolvedTownAIConfig {
  if (config === null || typeof config !== "object") {
    throw new Error("Invalid town AI config: expected an object");
  }
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const apiKey = config.apiKey ?? null;
  if (apiKey !== null && typeof apiKey !== "string") {
    throw new Error("Invalid TOWN_AI_API_KEY: expected a string or null");
  }
  if (typeof config.model !== "string") {
    throw new Error("Invalid TOWN_AI_MODEL: expected a string");
  }
  const model = config.model.trim();
  if (model.length === 0 || model.length > 120) {
    throw new Error("Invalid TOWN_AI_MODEL: must be 1..120 characters");
  }
  if (typeof config.residents !== "string") {
    throw new Error("Invalid TOWN_AI_RESIDENTS: expected a string");
  }
  const residents = config.residents.trim() === "" ? DEFAULT_TOWN_AI_RESIDENTS : config.residents.trim();
  parseResidentsSpec(residents);

  const intervalMs = requireConfigInt(
    "TOWN_AI_INTERVAL_MS",
    config.intervalMs,
    10,
    3_600_000,
  );
  const timeoutMs = requireConfigInt(
    "TOWN_AI_TIMEOUT_MS",
    config.timeoutMs,
    10,
    600_000,
  );
  const maxConcurrency = requireConfigInt(
    "TOWN_AI_MAX_CONCURRENCY",
    config.maxConcurrency,
    1,
    64,
  );
  if (
    typeof config.temperature !== "number" ||
    !Number.isFinite(config.temperature) ||
    config.temperature < 0 ||
    config.temperature > 2
  ) {
    throw new Error(
      `Invalid TOWN_AI_TEMPERATURE: ${String(config.temperature)} (expected a finite number in 0..2)`,
    );
  }
  const reasoningEffort = normalizeReasoningEffort(config.reasoningEffort);

  const maxRequestsPerDay = requireConfigInt(
    "TOWN_AI_MAX_REQUESTS_PER_DAY",
    config.maxRequestsPerDay ?? DEFAULT_TOWN_AI_MAX_REQUESTS_PER_DAY,
    0,
    1_000_000,
  );
  const maxRequestsPerResidentPerDay = requireConfigInt(
    "TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY",
    config.maxRequestsPerResidentPerDay ?? DEFAULT_TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY,
    0,
    100_000,
  );
  const maxConsecutiveFailures = requireConfigInt(
    "TOWN_AI_MAX_CONSECUTIVE_FAILURES",
    config.maxConsecutiveFailures ?? DEFAULT_TOWN_AI_MAX_CONSECUTIVE_FAILURES,
    0,
    100,
  );
  const circuitCooldownMs = requireConfigInt(
    "TOWN_AI_CIRCUIT_COOLDOWN_MS",
    config.circuitCooldownMs ?? DEFAULT_TOWN_AI_CIRCUIT_COOLDOWN_MS,
    100,
    3_600_000,
  );
  const circuitMaxCooldownMs = requireConfigInt(
    "TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS",
    config.circuitMaxCooldownMs ?? DEFAULT_TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS,
    100,
    3_600_000,
  );
  if (circuitMaxCooldownMs < circuitCooldownMs) {
    throw new Error(
      "Invalid TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS: must be >= TOWN_AI_CIRCUIT_COOLDOWN_MS",
    );
  }
  const skipSleeping = config.skipSleeping ?? DEFAULT_TOWN_AI_SKIP_SLEEPING;
  if (typeof skipSleeping !== "boolean") {
    throw new Error("Invalid TOWN_AI_SKIP_SLEEPING: expected a boolean");
  }
  const planStepTicks = requireConfigInt(
    "TOWN_AI_PLAN_STEP_TICKS",
    config.planStepTicks ?? DEFAULT_TOWN_AI_PLAN_STEP_TICKS,
    1,
    MAX_AI_PLAN_STEP_TICKS,
  );
  const maxPlanSteps = requireConfigInt(
    "TOWN_AI_MAX_PLAN_STEPS",
    config.maxPlanSteps ?? DEFAULT_TOWN_AI_MAX_PLAN_STEPS,
    1,
    MAX_AI_PLAN_STEPS,
  );
  const maxOutputTokens = requireConfigInt(
    "TOWN_AI_MAX_OUTPUT_TOKENS",
    config.maxOutputTokens ?? DEFAULT_TOWN_AI_MAX_OUTPUT_TOKENS,
    16,
    1024,
  );
  if (config.enabled && baseUrl === null) {
    throw new Error("Invalid town AI config: enabled config requires a baseUrl");
  }
  return {
    enabled: config.enabled,
    baseUrl,
    apiKey,
    model,
    residents,
    intervalMs,
    timeoutMs,
    maxConcurrency,
    temperature: config.temperature,
    reasoningEffort,
    maxRequestsPerDay,
    maxRequestsPerResidentPerDay,
    maxConsecutiveFailures,
    circuitCooldownMs,
    circuitMaxCooldownMs,
    skipSleeping,
    planStepTicks,
    maxPlanSteps,
    maxOutputTokens,
  };
}

/**
 * Pure parser for TOWN_AI_* environment variables. Errors never include the
 * API key or the raw base URL (which may embed credentials). Optional
 * cost/control keys are only present when set in env; consumers resolve
 * defaults with `normalizeTownAIConfig`.
 */
export function parseTownAIConfig(
  env: Record<string, string | undefined>,
): TownAIConfig {
  const baseUrl = normalizeBaseUrl(env.TOWN_AI_BASE_URL);
  const apiKey = envString(env, "TOWN_AI_API_KEY") ?? null;
  const modelRaw = envString(env, "TOWN_AI_MODEL") ?? DEFAULT_TOWN_AI_MODEL;
  if (modelRaw.length > 120) {
    throw new Error("Invalid TOWN_AI_MODEL: must be at most 120 characters");
  }
  const residentsRaw = env.TOWN_AI_RESIDENTS;
  const residents =
    residentsRaw === undefined || residentsRaw.trim() === ""
      ? DEFAULT_TOWN_AI_RESIDENTS
      : residentsRaw.trim();
  // Validate syntax eagerly (does not need a world).
  parseResidentsSpec(residents);

  const intervalMs = parseBoundedInt(
    "TOWN_AI_INTERVAL_MS",
    env.TOWN_AI_INTERVAL_MS,
    DEFAULT_TOWN_AI_INTERVAL_MS,
    10,
    3_600_000,
  );
  const timeoutMs = parseBoundedInt(
    "TOWN_AI_TIMEOUT_MS",
    env.TOWN_AI_TIMEOUT_MS,
    DEFAULT_TOWN_AI_TIMEOUT_MS,
    10,
    600_000,
  );
  const maxConcurrency = parseBoundedInt(
    "TOWN_AI_MAX_CONCURRENCY",
    env.TOWN_AI_MAX_CONCURRENCY,
    DEFAULT_TOWN_AI_MAX_CONCURRENCY,
    1,
    64,
  );
  let temperature = DEFAULT_TOWN_AI_TEMPERATURE;
  const rawTemp = env.TOWN_AI_TEMPERATURE;
  if (rawTemp !== undefined && rawTemp.trim() !== "") {
    const value = Number(rawTemp);
    if (!Number.isFinite(value) || value < 0 || value > 2) {
      throw new Error(
        `Invalid TOWN_AI_TEMPERATURE: ${JSON.stringify(rawTemp)} (expected a finite number in 0..2)`,
      );
    }
    temperature = value;
  }

  let reasoningEffort: string | null = null;
  const rawReasoning = env.TOWN_AI_REASONING_EFFORT;
  if (rawReasoning !== undefined && rawReasoning.trim() !== "") {
    const value = rawReasoning.trim().toLowerCase();
    if (!(TOWN_AI_REASONING_EFFORTS as readonly string[]).includes(value)) {
      throw new Error(
        `Invalid TOWN_AI_REASONING_EFFORT: ${JSON.stringify(rawReasoning)} (expected one of ${TOWN_AI_REASONING_EFFORTS.join(", ")})`,
      );
    }
    reasoningEffort = value;
  }

  const config: TownAIConfig = {
    enabled: baseUrl !== null,
    baseUrl,
    apiKey,
    model: modelRaw,
    residents,
    intervalMs,
    timeoutMs,
    maxConcurrency,
    temperature,
    reasoningEffort,
  };

  const maxRequestsPerDay = parseOptionalBoundedInt(
    "TOWN_AI_MAX_REQUESTS_PER_DAY",
    env.TOWN_AI_MAX_REQUESTS_PER_DAY,
    0,
    1_000_000,
  );
  if (maxRequestsPerDay !== undefined) config.maxRequestsPerDay = maxRequestsPerDay;
  const maxRequestsPerResidentPerDay = parseOptionalBoundedInt(
    "TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY",
    env.TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY,
    0,
    100_000,
  );
  if (maxRequestsPerResidentPerDay !== undefined) {
    config.maxRequestsPerResidentPerDay = maxRequestsPerResidentPerDay;
  }
  const maxConsecutiveFailures = parseOptionalBoundedInt(
    "TOWN_AI_MAX_CONSECUTIVE_FAILURES",
    env.TOWN_AI_MAX_CONSECUTIVE_FAILURES,
    0,
    100,
  );
  if (maxConsecutiveFailures !== undefined) config.maxConsecutiveFailures = maxConsecutiveFailures;
  const circuitCooldownMs = parseOptionalBoundedInt(
    "TOWN_AI_CIRCUIT_COOLDOWN_MS",
    env.TOWN_AI_CIRCUIT_COOLDOWN_MS,
    100,
    3_600_000,
  );
  if (circuitCooldownMs !== undefined) config.circuitCooldownMs = circuitCooldownMs;
  const circuitMaxCooldownMs = parseOptionalBoundedInt(
    "TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS",
    env.TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS,
    100,
    3_600_000,
  );
  if (circuitMaxCooldownMs !== undefined) config.circuitMaxCooldownMs = circuitMaxCooldownMs;
  const effectiveCooldown = config.circuitCooldownMs ?? DEFAULT_TOWN_AI_CIRCUIT_COOLDOWN_MS;
  const effectiveMax =
    config.circuitMaxCooldownMs ?? DEFAULT_TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS;
  if (effectiveMax < effectiveCooldown) {
    throw new Error(
      "Invalid TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS: must be >= TOWN_AI_CIRCUIT_COOLDOWN_MS",
    );
  }
  const skipSleeping = parseEnvBoolean("TOWN_AI_SKIP_SLEEPING", env.TOWN_AI_SKIP_SLEEPING);
  if (skipSleeping !== undefined) config.skipSleeping = skipSleeping;
  const planStepTicks = parseOptionalBoundedInt(
    "TOWN_AI_PLAN_STEP_TICKS",
    env.TOWN_AI_PLAN_STEP_TICKS,
    1,
    MAX_AI_PLAN_STEP_TICKS,
  );
  if (planStepTicks !== undefined) config.planStepTicks = planStepTicks;
  const maxPlanSteps = parseOptionalBoundedInt(
    "TOWN_AI_MAX_PLAN_STEPS",
    env.TOWN_AI_MAX_PLAN_STEPS,
    1,
    MAX_AI_PLAN_STEPS,
  );
  if (maxPlanSteps !== undefined) config.maxPlanSteps = maxPlanSteps;
  const maxOutputTokens = parseOptionalBoundedInt(
    "TOWN_AI_MAX_OUTPUT_TOKENS",
    env.TOWN_AI_MAX_OUTPUT_TOKENS,
    16,
    1024,
  );
  if (maxOutputTokens !== undefined) config.maxOutputTokens = maxOutputTokens;
  return config;
}

/** Validate a partial runtime config patch without mutating the current config. */
export function applyTownAIConfigPatch(
  current: ResolvedTownAIConfig,
  patch: unknown,
): ResolvedTownAIConfig {
  if (!isPlainObject(patch)) {
    throw new Error("Invalid town AI config patch: expected an object");
  }
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!(TOWN_AI_RUNTIME_CONFIG_KEYS as readonly string[]).includes(key)) {
      if (key === "baseUrl" || key === "apiKey" || key === "enabled") {
        throw new Error(`Town AI config key "${key}" is server-side and cannot be changed at runtime`);
      }
      throw new Error(`Unknown town AI config key "${key}"`);
    }
    if (value === undefined) continue;
    if (key === "reasoningEffort") {
      next[key] = value === null ? null : normalizeReasoningEffort(value);
      continue;
    }
    next[key] = value;
  }
  return normalizeTownAIConfig(next as unknown as TownAIConfig);
}

/** Secret-free description suitable for logs. Never includes key or URL. */
export function describeTownAIConfig(config: TownAIConfig): Record<string, unknown> {
  const resolved = normalizeTownAIConfig({ ...config, enabled: false });
  return {
    enabled: config.enabled,
    model: resolved.model,
    residents: resolved.residents,
    intervalMs: resolved.intervalMs,
    timeoutMs: resolved.timeoutMs,
    maxConcurrency: resolved.maxConcurrency,
    temperature: resolved.temperature,
    reasoningEffort: resolved.reasoningEffort,
    maxRequestsPerDay: resolved.maxRequestsPerDay,
    maxRequestsPerResidentPerDay: resolved.maxRequestsPerResidentPerDay,
    maxConsecutiveFailures: resolved.maxConsecutiveFailures,
    circuitCooldownMs: resolved.circuitCooldownMs,
    circuitMaxCooldownMs: resolved.circuitMaxCooldownMs,
    skipSleeping: resolved.skipSleeping,
    planStepTicks: resolved.planStepTicks,
    maxPlanSteps: resolved.maxPlanSteps,
    maxOutputTokens: resolved.maxOutputTokens,
    baseUrlConfigured: resolved.baseUrl !== null,
    apiKeyConfigured: resolved.apiKey !== null,
  };
}

// ---------------------------------------------------------------------------
// Resident selection
// ---------------------------------------------------------------------------

export interface ResidentSelection {
  eids: EntityId[];
  unknown: string[];
}

/** Resolve TOWN_AI_RESIDENTS against live resident entities (case-insensitive id/name). */
export function resolveResidentSelection(world: World, spec: string): ResidentSelection {
  const parsed = parseResidentsSpec(spec);
  const residentEids = world.query(ResidentInfo);
  if (parsed.mode === "none") return { eids: [], unknown: [] };
  if (parsed.mode === "all") return { eids: residentEids, unknown: [] };

  const infos: Array<{ eid: EntityId; info: ResidentInfoComponent; idLower: string; nameLower: string }> = [];
  for (const eid of residentEids) {
    const info = world.getComponent(eid, ResidentInfo);
    if (!info) continue;
    infos.push({
      eid,
      info,
      idLower: info.id.toLowerCase(),
      nameLower: info.name.toLowerCase(),
    });
  }
  const matched = new Set<EntityId>();
  const unknown: string[] = [];
  for (const entry of parsed.entries) {
    const needle = entry.toLowerCase();
    let found = false;
    for (const r of infos) {
      if (r.idLower === needle || r.nameLower === needle) {
        matched.add(r.eid);
        found = true;
      }
    }
    if (!found && !unknown.includes(entry)) unknown.push(entry);
  }
  return { eids: residentEids.filter((eid) => matched.has(eid)), unknown };
}

// ---------------------------------------------------------------------------
// Decision schema / parsing / validation / application
// ---------------------------------------------------------------------------

export interface TownAIPlanStep {
  action: AiAction;
  target: string | null;
  reason: string;
  /** Optional step duration in simulation ticks (1..MAX_AI_PLAN_STEP_TICKS). */
  until?: number;
}

export interface TownAIDecision {
  action: AiAction;
  target: string | null;
  reason: string;
  /** Optional short goal label (<=120 chars) for multi-step plans. */
  goal?: string;
  /** Optional bounded multi-step plan; first step is applied immediately. */
  plan?: TownAIPlanStep[];
}

export type DecisionParseResult =
  | { ok: true; decision: TownAIDecision }
  | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function stripFences(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[A-Za-z0-9_-]*\s*/, "");
    text = text.replace(/```\s*$/, "").trim();
  } else if (!(text.startsWith("{") && text.endsWith("}"))) {
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first >= 0 && last > first) text = text.slice(first, last + 1);
  }
  return text;
}

function parseActionValue(rawAction: unknown): { ok: true; action: AiAction } | { ok: false; error: string } {
  if (typeof rawAction !== "string") return { ok: false, error: "missing_action" };
  const action = rawAction.trim().toLowerCase();
  if (!(AI_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, error: "unknown_action" };
  }
  return { ok: true, action: action as AiAction };
}

function parseTargetValue(
  rawTarget: unknown,
): { ok: true; target: string | null } | { ok: false; error: string } {
  let target: string | null = null;
  if (rawTarget !== undefined && rawTarget !== null) {
    if (typeof rawTarget !== "string") return { ok: false, error: "invalid_target" };
    const trimmed = rawTarget.trim();
    if (trimmed.length > MAX_AI_TARGET_CHARS || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      return { ok: false, error: "invalid_target" };
    }
    target = trimmed.length === 0 ? null : trimmed;
  }
  return { ok: true, target };
}

function parseReasonValue(
  rawReason: unknown,
): { ok: true; reason: string } | { ok: false; error: string } {
  let reason = "";
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== "string") return { ok: false, error: "invalid_reason" };
    reason = rawReason
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, MAX_AI_REASON_CHARS);
  }
  return { ok: true, reason };
}

function parsePlanStepValue(
  raw: unknown,
): { ok: true; step: TownAIPlanStep } | { ok: false; error: string } {
  if (!isPlainObject(raw)) return { ok: false, error: "invalid_plan" };
  const actionRes = parseActionValue(raw.action);
  if (!actionRes.ok) return { ok: false, error: "invalid_plan" };
  const targetRes = parseTargetValue(raw.target);
  if (!targetRes.ok) return { ok: false, error: "invalid_plan" };
  const reasonRes = parseReasonValue(raw.reason);
  if (!reasonRes.ok) return { ok: false, error: "invalid_plan" };
  if (actionRes.action === "go_to" && targetRes.target === null) {
    return { ok: false, error: "invalid_plan" };
  }
  const step: TownAIPlanStep = {
    action: actionRes.action,
    target: targetRes.target,
    reason: reasonRes.reason,
  };
  const rawUntil = raw.until;
  if (rawUntil !== undefined && rawUntil !== null) {
    if (
      typeof rawUntil !== "number" ||
      !Number.isInteger(rawUntil) ||
      rawUntil < 1 ||
      rawUntil > MAX_AI_PLAN_STEP_TICKS
    ) {
      return { ok: false, error: "invalid_plan_until" };
    }
    step.until = rawUntil;
  }
  return { ok: true, step };
}

/**
 * Parse a model response into a strict decision (strips markdown fences).
 * Backward compatible: plain single-action objects stay `{action,target,reason}`.
 * Optional `goal` and `plan` (1..4 steps, first step applied immediately).
 */
export function parseAiDecision(raw: string): DecisionParseResult {
  if (typeof raw !== "string") return { ok: false, error: "not_string" };
  const text = stripFences(raw);
  if (text.length === 0) return { ok: false, error: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "not_object" };

  let plan: TownAIPlanStep[] | undefined;
  const rawPlan = parsed.plan;
  if (rawPlan !== undefined && rawPlan !== null) {
    if (!Array.isArray(rawPlan) || rawPlan.length === 0) {
      return { ok: false, error: "invalid_plan" };
    }
    if (rawPlan.length > MAX_AI_PLAN_STEPS) {
      return { ok: false, error: "plan_too_long" };
    }
    plan = [];
    for (const item of rawPlan) {
      const stepRes = parsePlanStepValue(item);
      if (!stepRes.ok) return stepRes;
      plan.push(stepRes.step);
    }
  }

  const rawAction = parsed.action;
  let topAction: AiAction | undefined;
  if (rawAction !== undefined && rawAction !== null) {
    const actionRes = parseActionValue(rawAction);
    if (!actionRes.ok) {
      return { ok: false, error: plan !== undefined ? "invalid_plan" : actionRes.error };
    }
    topAction = actionRes.action;
  }

  let decision: TownAIDecision;
  if (plan !== undefined) {
    const first = plan[0]!;
    if (topAction !== undefined && topAction !== first.action) {
      return { ok: false, error: "plan_mismatch" };
    }
    decision = { action: first.action, target: first.target, reason: first.reason, plan };
  } else {
    if (topAction === undefined) return { ok: false, error: "missing_action" };
    const targetRes = parseTargetValue(parsed.target);
    if (!targetRes.ok) return targetRes;
    const reasonRes = parseReasonValue(parsed.reason);
    if (!reasonRes.ok) return reasonRes;
    if (topAction === "go_to" && targetRes.target === null) {
      return { ok: false, error: "target_required" };
    }
    decision = { action: topAction, target: targetRes.target, reason: reasonRes.reason };
  }

  if (parsed.goal !== undefined && parsed.goal !== null) {
    if (typeof parsed.goal !== "string") return { ok: false, error: "invalid_goal" };
    const goal = parsed.goal
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, MAX_AI_GOAL_CHARS);
    if (goal.length > 0) decision.goal = goal;
  }
  return { ok: true, decision };
}

function findResidentByNameOrId(world: World, target: string): boolean {
  const needle = target.trim().toLowerCase();
  if (needle.length === 0) return false;
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (!info) continue;
    if (info.id.toLowerCase() === needle || info.name.toLowerCase() === needle) return true;
  }
  return false;
}

/** Validate a parsed decision/step target against places/residents in the world. */
export function validateDecisionTarget(
  world: World,
  decision: { action: AiAction; target: string | null; reason?: string },
): { ok: true } | { ok: false; error: string } {
  if (decision.action === "go_to" && decision.target === null) {
    return { ok: false, error: "target_required" };
  }
  if (decision.target === null) return { ok: true };
  if (
    TOWN_PLACE_IDS.has(decision.target) ||
    interiorDefForWorld(world, decision.target) !== undefined
  ) {
    return { ok: true };
  }
  if (decision.action === "socialize" && findResidentByNameOrId(world, decision.target)) {
    return { ok: true };
  }
  return { ok: false, error: "unknown_target" };
}

/** Validate all steps of a decision plan (size + every step target). */
export function validatePlanDecision(
  world: World,
  decision: TownAIDecision,
  maxPlanSteps: number = MAX_AI_PLAN_STEPS,
): { ok: true } | { ok: false; error: string } {
  if (decision.plan === undefined) return { ok: true };
  if (decision.plan.length === 0) return { ok: false, error: "invalid_plan" };
  if (decision.plan.length > maxPlanSteps) return { ok: false, error: "plan_too_long" };
  for (const step of decision.plan) {
    const check = validateDecisionTarget(world, step);
    if (!check.ok) return { ok: false, error: "invalid_plan_target" };
  }
  return { ok: true };
}

function writeResidentDirective(
  world: World,
  eid: EntityId,
  decision: Pick<TownAIDecision, "action" | "target" | "reason">,
  options: { tick: number; untilTick: number },
): boolean {
  const { tick, untilTick } = options;
  if (!world.hasEntity(eid)) return false;
  const info = world.getComponent(eid, ResidentInfo);
  const state = world.getComponent(eid, ResidentState);
  if (!info || !state) return false;
  const motion = world.getComponent(eid, ResidentMotion);
  if (motion !== undefined) {
    motion.busyUntilTick = 0;
    motion.busyAction = null;
    motion.destKey = null;
    motion.aiAppliedKey = null;
  }
  world.setComponent(eid, ResidentDirective, {
    action: decision.action,
    target: decision.target,
    reason: decision.reason,
    issuedTick: tick,
    untilTick,
  });
  const freshState = world.getComponent(eid, ResidentState) ?? state;
  patchResidentState(world, eid, freshState, { brain: "ai" });
  return true;
}

/**
 * Apply a validated decision to a resident: writes `ResidentDirective` with
 * expiry `tick + ttlTicks`, replaces any active multi-step plan cleanly, tags
 * the resident as AI-driven immediately, and clears transient busy state so
 * the directive takes effect on the next tick.
 */
export function applyAiDecision(
  world: World,
  eid: EntityId,
  decision: TownAIDecision,
  options: { tick: number; ttlTicks: number },
): boolean {
  const { tick, ttlTicks } = options;
  if (!Number.isInteger(tick) || tick < 0) {
    throw new Error(`applyAiDecision: tick must be a non-negative integer, got ${String(tick)}`);
  }
  if (!Number.isInteger(ttlTicks) || ttlTicks < 1) {
    throw new Error(`applyAiDecision: ttlTicks must be an integer >= 1, got ${String(ttlTicks)}`);
  }
  if (!world.hasEntity(eid)) return false;
  const info = world.getComponent(eid, ResidentInfo);
  const state = world.getComponent(eid, ResidentState);
  if (!info || !state) return false;
  const targetCheck = validateDecisionTarget(world, decision);
  if (!targetCheck.ok) return false;
  if (world.hasComponent(eid, ResidentAIPlan)) {
    world.removeComponent(eid, ResidentAIPlan);
  }
  return writeResidentDirective(world, eid, decision, {
    tick,
    untilTick: tick + ttlTicks,
  });
}

/**
 * Apply a multi-step plan: store `ResidentAIPlan` (transient, not persisted)
 * and immediately write the first step as `ResidentDirective`.
 */
export function applyAiPlan(
  world: World,
  eid: EntityId,
  decision: TownAIDecision,
  options: { tick: number; planStepTicks: number },
): boolean {
  const { tick, planStepTicks } = options;
  if (!Number.isInteger(tick) || tick < 0) {
    throw new Error(`applyAiPlan: tick must be a non-negative integer, got ${String(tick)}`);
  }
  if (
    !Number.isInteger(planStepTicks) ||
    planStepTicks < 1 ||
    planStepTicks > MAX_AI_PLAN_STEP_TICKS
  ) {
    throw new Error(
      `applyAiPlan: planStepTicks must be an integer in 1..${MAX_AI_PLAN_STEP_TICKS}, got ${String(planStepTicks)}`,
    );
  }
  if (decision.plan === undefined || decision.plan.length === 0) return false;
  if (!world.hasEntity(eid)) return false;
  const info = world.getComponent(eid, ResidentInfo);
  const state = world.getComponent(eid, ResidentState);
  if (!info || !state) return false;
  const planCheck = validatePlanDecision(world, decision, MAX_AI_PLAN_STEPS);
  if (!planCheck.ok) return false;
  const steps: ResidentAIPlanStepState[] = decision.plan.map((step) => ({
    action: step.action,
    target: step.target,
    reason: step.reason,
    untilTicks: step.until ?? planStepTicks,
  }));
  const first = steps[0]!;
  const goal = (decision.goal ?? first.reason ?? "").trim().slice(0, MAX_AI_GOAL_CHARS) || `plan:${first.action}`;
  world.setComponent(eid, ResidentAIPlan, {
    goal,
    steps,
    index: 0,
    issuedTick: tick,
    stepStartedTick: tick,
    stepUntilTick: tick + first.untilTicks,
    updatedTick: tick,
  });
  const applied = writeResidentDirective(world, eid, first, {
    tick,
    untilTick: tick + first.untilTicks,
  });
  if (!applied) {
    world.removeComponent(eid, ResidentAIPlan);
    return false;
  }
  return true;
}

/** Clear a resident's transient AI plan; optionally clears its directive and returns to BT. */
export function clearResidentAiPlan(
  world: World,
  eid: EntityId,
  options: { removeDirective?: boolean } = {},
): void {
  if (!world.hasEntity(eid)) return;
  if (world.hasComponent(eid, ResidentAIPlan)) world.removeComponent(eid, ResidentAIPlan);
  if (options.removeDirective === false) return;
  const directive = world.getComponent(eid, ResidentDirective);
  if (directive === undefined) return;
  world.removeComponent(eid, ResidentDirective);
  const motion = world.getComponent(eid, ResidentMotion);
  if (motion !== undefined) {
    motion.busyUntilTick = 0;
    motion.busyAction = null;
    motion.destKey = null;
  }
  const state = world.getComponent(eid, ResidentState);
  if (state !== undefined) patchResidentState(world, eid, state, { brain: "bt" });
}

/** Remove AI plan/directive state for a resident returning to the behavior tree. */
export function clearResidentAiState(world: World, eid: EntityId): void {
  if (!world.hasEntity(eid)) return;
  if (world.hasComponent(eid, ResidentAIPlan)) world.removeComponent(eid, ResidentAIPlan);
  if (world.hasComponent(eid, ResidentDirective)) world.removeComponent(eid, ResidentDirective);
  const motion = world.getComponent(eid, ResidentMotion);
  if (motion !== undefined) {
    motion.busyUntilTick = 0;
    motion.busyAction = null;
    motion.destKey = null;
  }
  const state = world.getComponent(eid, ResidentState);
  if (state !== undefined) patchResidentState(world, eid, state, { brain: "bt" });
}

export function recordPlanStep(world: World): void {
  const worldEid = getWorldEntity(world);
  const stats = ensureAiStats(world);
  world.setComponent(worldEid, TownAIStats, { ...stats, planSteps: stats.planSteps + 1 });
}

export function recordPlanCompletion(world: World): void {
  const worldEid = getWorldEntity(world);
  const stats = ensureAiStats(world);
  world.setComponent(worldEid, TownAIStats, {
    ...stats,
    planCompletions: stats.planCompletions + 1,
  });
}

/**
 * System that advances/expires multi-step AI plans in simulation tick time.
 * Runs before the resident system so the next step directive is live on the
 * same tick; invalid targets are skipped; exhausted plans clear back to BT.
 */
export function createAiPlanSystem(): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    for (const eid of world.query(ResidentAIPlan)) {
      const plan = world.getComponent(eid, ResidentAIPlan);
      if (plan === undefined) continue;
      const info = world.getComponent(eid, ResidentInfo);
      const state = world.getComponent(eid, ResidentState);
      if (!info || !state) {
        world.removeComponent(eid, ResidentAIPlan);
        continue;
      }
      const directive = world.getComponent(eid, ResidentDirective);
      const currentStep = plan.steps[plan.index];
      const currentValid =
        currentStep !== undefined && validateDecisionTarget(world, currentStep).ok;
      const directiveMatches =
        directive !== undefined &&
        currentStep !== undefined &&
        directive.action === currentStep.action &&
        directive.target === currentStep.target &&
        directive.issuedTick === plan.stepStartedTick &&
        directive.untilTick === plan.stepUntilTick;
      const stepDue =
        currentStep === undefined ||
        !currentValid ||
        ctx.tick >= plan.stepUntilTick ||
        directive === undefined ||
        ctx.tick >= directive.untilTick ||
        !directiveMatches;
      if (!stepDue) continue;

      let nextIndex = -1;
      for (let index = plan.index + 1; index < plan.steps.length; index += 1) {
        const step = plan.steps[index];
        if (step !== undefined && validateDecisionTarget(world, step).ok) {
          nextIndex = index;
          break;
        }
      }
      if (nextIndex < 0) {
        clearResidentAiPlan(world, eid, { removeDirective: true });
        recordPlanCompletion(world);
        continue;
      }
      const nextStep = plan.steps[nextIndex]!;
      const applied = writeResidentDirective(world, eid, nextStep, {
        tick: ctx.tick,
        untilTick: ctx.tick + nextStep.untilTicks,
      });
      if (!applied) {
        clearResidentAiPlan(world, eid, { removeDirective: true });
        recordPlanCompletion(world);
        continue;
      }
      world.setComponent(eid, ResidentAIPlan, {
        ...plan,
        index: nextIndex,
        stepStartedTick: ctx.tick,
        stepUntilTick: ctx.tick + nextStep.untilTicks,
        updatedTick: ctx.tick,
      });
      recordPlanStep(world);
    }
  };
}

export function hasActiveDirective(world: World, eid: EntityId, tick: number): boolean {
  const directive = world.getComponent(eid, ResidentDirective);
  return directive !== undefined && directive.untilTick > tick;
}

// ---------------------------------------------------------------------------
// Observation / prompt / request/response
// ---------------------------------------------------------------------------

export const TOWN_AI_SYSTEM_PROMPT = [
  "You are the decision brain for one resident of a small simulated town.",
  "Choose the resident's next high-level activity for the next few minutes, or a short multi-step plan.",
  "Reply with ONE strict JSON object and nothing else (no markdown, no prose):",
  '{"action":"<action>","target":<string|null>,"reason":"<short reason>","goal":"<optional short goal>","plan":[{"action":"<action>","target":<string|null>,"reason":"<short reason>","until":<optional integer ticks>}]}',
  "The plain single-action object (action/target/reason only) is also valid; omit goal/plan for a single decision.",
  `Allowed actions: ${AI_ACTIONS.join(", ")}.`,
  "- go_to: travel to a place id (target REQUIRED, must be in validPlaces).",
  "- eat/drink/sleep/work: use target place id or null for the sensible default (home/workplace/nearest food).",
  "- socialize: target may be a resident id/name or a place id, or null to mingle at a social place.",
  "- wander/shelter/wait: target optional (valid place id or null).",
  "Multi-step plan: optional plan is 1..4 steps (first step is applied immediately); each step uses the same action/target rules and optional until (ticks 1..600; default from config). Prefer a short plan when the next activities naturally chain (for example work -> eat -> socialize, or clinic -> rest at home); when the plan finishes the next decision asks again.",
  "Use the resident's life stage (child/teen/adult/elder), family (spouseId, childrenCount, parentIds, pregnant, widowed, courtshipPartnerId), preferences (favoriteSocialPlace, favoriteLeisurePlace, favoriteMealVenue, favoriteWeather, trait, friends), heritable temperament (fearfulness, sociability, diligence, curiosity, metabolism; 0..1), current emotions (fear, joy, anger, sadness, disgust; dominant), memories (memories.top, memories.recent, memories.important), dynamic relationships (relationships.top, friends, closeFriends, rivals, visitorBonds) and skills (skills.top, roleSkill, social, learning) as guidance:",
  "  children/teens attend school and play; adults work, court/marry and raise families; elders are retired and enjoy leisure/social time; pregnant residents should stay near home/comfort and avoid hardship; widowed residents may grieve or value close friends.",
  "  fearful -> seek safety/home/indoor comfort; angry -> avoid crowds/conflict and choose quiet places;",
  "  sad -> seek close friends or favorite comfort places; joyful -> socialize/leisure/favorite places; disgusted -> wash or leave dirty/crowded spots.",
  "  memories/relationships/skills -> prefer places and people with positive memories and trusted friends, avoid rivals and negative-memory places; skilled workers are happier at work and teach/learn faster; visitorBonds show friendly visitors (talkCount/gifts) worth greeting when nearby.",
  "  economy (wallet, householdFood, workplaceStock, prices) -> work shifts to earn wages, buy groceries/meals when affordable, and choose affordable food venues; a town safety net prevents starvation.",
  "  housing/interiors (home tier, comfort, furniture, cleanliness; tavernSeatsFree, clinicBedsFree, schoolDesksFree, shopCountersFree, current indoor cleanliness/occupants; interiors.venues open/capacity, clinicOpen, clinicStaffed) -> comfortable/upgraded homes restore energy and hygiene and lift mood; tavern meals need a free seat and bakery meals a free counter (otherwise choose home); clinic beds aid recovery and treatment needs an open staffed clinic; check open venues before choosing them; avoid dirty/crowded interiors when possible.",
  "  season/hazards (season, dayOfSeason, temperatureBand, temperature, hazard, hazardDaysRemaining) -> during heatwave/drought/coldsnap/flood or extreme temperatures seek indoor shelter (shelter/go_to a building) and avoid prolonged outdoor exposure; hazards last through the end of their window.",
  "  health (health 0..100, immunity, illnessKind, illnessSeverity, treated, symptomatic) -> when symptomatic rest at home or visit the clinic (clinic provides treatment when staffed); avoid work/outdoor exertion while severely ill.",
  "  security (level, activeIncident, incident, guards) -> during an active incident avoid the incident place and stay near home/guard coverage; low security means stay indoors or in populated, well-lit places.",
  "  resident.directive / resident.plan show the currently running AI action and plan step index (if any); stay consistent with your plan unless needs, safety or health require changing it.",
  "Respect the resident's basic needs, schedule, health and bad weather; prefer realistic daily life.",
  "Target must be a place id listed in validPlaces or a resident's id/name; keep reason and goal under 140 characters; plan steps must be valid actions with valid targets.",
].join("\n");

export interface TownAIMemoryRow {
  day: number;
  kind: MemoryKind;
  importance: number;
  valence: number;
  placeId?: string;
  residentIds?: string[];
  summary: string;
}

export interface TownAIObservation {
  tick: number;
  day: number;
  time: string;
  phase: string;
  weather: string;
  weekday: number;
  /** Additive season/extreme-weather context (roadmap 2.4). */
  season: string;
  year: number;
  dayOfSeason: number;
  temperature: number;
  temperatureBand: string;
  hazard: {
    kind: string;
    severity: number;
    startDay: number;
    endDay: number;
  } | null;
  /** Remaining inclusive hazard days (null when no active hazard; additive). */
  hazardDaysRemaining: number | null;
  resident: {
    id: string;
    name: string;
    role: string;
    ageGroup: string;
    activity: string;
    goal: string;
    placeId: string | null;
    indoor: boolean;
    homeId: string;
    workplaceId: string | null;
    /** Human lifecycle summary (additive; derived from ResidentLifecycle/ResidentFamily). */
    sex: string;
    lifeStage: string;
    ageDays: number;
    spouseId: string | null;
    spouseName: string | null;
    childrenCount: number;
    parentIds: string[];
    pregnant: boolean;
    pregnancyDueDay: number | null;
    widowed: boolean;
    courtshipPartnerId: string | null;
    /** Currently running AI directive (if any). */
    directive: {
      action: string;
      target: string | null;
      untilTick: number;
      remainingTicks: number;
    } | null;
    /** Currently running multi-step plan progress (if any). */
    plan: {
      goal: string;
      index: number;
      totalSteps: number;
      remainingSteps: number;
      currentStep: {
        action: string;
        target: string | null;
        reason: string;
        untilTick: number;
        remainingTicks: number;
      };
    } | null;
    needs: {
      hunger: number;
      thirst: number;
      energy: number;
      social: number;
      hygiene: number;
    };
    /** Additive health/illness summary (roadmap 2.4). */
    health: number;
    immunity: number;
    ill: boolean;
    illnessKind: string | null;
    illnessSeverity: number;
    illnessTreated: boolean;
    symptomatic: boolean;
  };
  preferences: {
    favoriteSocialPlace: string;
    favoriteLeisurePlace: string;
    favoriteMealVenue: string;
    favoriteWeather: string;
    trait: string;
    friends: string[];
    emotionalSensitivity: number;
  };
  emotions: {
    fear: number;
    joy: number;
    anger: number;
    sadness: number;
    disgust: number;
    dominant: string;
  };
  temperament: {
    fearfulness: number;
    sociability: number;
    diligence: number;
    curiosity: number;
    metabolism: number;
  };
  position: { x: number; y: number };
  nearbyResidents: Array<{ id: string; name: string; activity: string }>;
  validPlaces: string[];
  memories: {
    count: number;
    top: TownAIMemoryRow[];
    /** Most recent memories (up to 3, additive). */
    recent: TownAIMemoryRow[];
    /** Highest-importance memories (up to 3, additive). */
    important: TownAIMemoryRow[];
  };
  relationships: {
    edges: number;
    friends: string[];
    closeFriends: string[];
    rivals: string[];
    top: Array<{
      id: string;
      kind: RelationshipKind;
      familiarity: number;
      trust: number;
      affection: number;
      conflict: number;
    }>;
    /** Top visitor bonds by recent contact (up to 3, additive). */
    visitorBonds: Array<{
      visitorKey: string;
      familiarity: number;
      trust: number;
      affection: number;
      gifts: number;
      talkCount: number;
      lastDay: number;
    }>;
  };
  skills: {
    top: Array<{ id: SkillId; level: number }>;
    roleSkill: { id: SkillId; level: number } | null;
    social: number;
    learning: number;
  };
  /** Compact economy context (wallet, household food units, workplace stock, key prices). */
  economy: {
    wallet: number;
    householdFood: number;
    workplaceStock: number;
    prices: {
      bread: number;
      meal: number;
      ale: number;
      vegetables: number;
      eggs: number;
      milk: number;
    };
  };
  /** Compact housing/interior summary (additive; homes tiers 1..3, comfort 0..100). */
  home: {
    homeId: string;
    tier: number;
    capacity: number;
    comfort: number;
    cleanliness: number;
    condition: number;
    furniture: { beds: number; tables: number; decor: number };
    householdSize: number;
    overcrowded: boolean;
  };
  interiors: {
    current: {
      buildingId: string;
      type: string;
      access: string;
      cleanliness: number;
      comfort: number;
      occupants: number;
    } | null;
    services: {
      tavernSeatsFree: number;
      clinicBedsFree: number;
      schoolDesksFree: number;
      shopCountersFree: number;
    };
    /** Public venue availability (open/closed + capacity/occupancy, max 9 sorted by id). */
    venues: Array<{
      id: string;
      type: string;
      open: boolean;
      capacity: number;
      occupants: number;
      free: number;
    }>;
    clinicOpen: boolean;
    clinicStaffed: boolean;
  };
  /** Additive town safety context (roadmap 2.4). */
  security: {
    level: number;
    activeIncident: string | null;
    incident: {
      kind: string;
      placeId: string;
      severity: number;
      day: number;
      status: string;
    } | null;
    guards: {
      count: number;
      onDuty: number;
      preventChance: number;
    };
  };
}

function formatClockTime(minuteOfDay: number): string {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Build the compact observation JSON sent as the user message. */
export function buildObservation(world: World, eid: EntityId): TownAIObservation | null {
  const info = world.getComponent(eid, ResidentInfo);
  const state = world.getComponent(eid, ResidentState);
  const needs = world.getComponent(eid, ResidentNeeds);
  const prefs = world.getComponent(eid, ResidentPreferences);
  const emo = world.getComponent(eid, Emotions);
  const genome = world.getComponent(eid, ResidentGenome);
  const lifecycle = world.getComponent(eid, ResidentLifecycle);
  const family = world.getComponent(eid, ResidentFamily);
  const transform = world.getTransform(eid);
  if (!info || !state || !needs || !prefs || !emo || !transform) return null;
  const worldEid = getWorldEntity(world);
  const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(world.tick);
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const hazards = world.getComponent(worldEid, TownHazards);
  const security = world.getComponent(worldEid, TownSecurity);
  const residentHealth = world.getComponent(eid, ResidentHealth);

  const nearby: Array<{ id: string; name: string; activity: string; dist: number }> = [];
  const nearbyIds = world.queryRadius(transform.space, transform.x, transform.y, 6);
  for (const otherEid of nearbyIds) {
    if (otherEid === eid) continue;
    const otherInfo = world.getComponent(otherEid, ResidentInfo);
    const otherState = world.getComponent(otherEid, ResidentState);
    const otherTransform = world.getTransform(otherEid);
    if (!otherInfo || !otherState || !otherTransform) continue;
    nearby.push({
      id: otherInfo.id,
      name: otherInfo.name,
      activity: otherState.activity,
      dist: Math.hypot(otherTransform.x - transform.x, otherTransform.y - transform.y),
    });
  }
  nearby.sort((a, b) => a.dist - b.dist || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let spouseName: string | null = null;
  if (family?.spouseId) {
    for (const otherEid of world.query(ResidentInfo)) {
      const other = world.getComponent(otherEid, ResidentInfo);
      if (other && other.id === family.spouseId) {
        spouseName = other.name;
        break;
      }
    }
  }
  const pregnancy = lifecycle?.pregnancy ?? null;
  const memory = world.getComponent(eid, ResidentMemory);
  const relationships = world.getComponent(eid, ResidentRelationships);
  const visitorBonds = world.getComponent(eid, ResidentVisitorBonds);
  const skills = world.getComponent(eid, ResidentSkills);
  const toMemoryRow = (entry: {
    tick: number;
    kind: MemoryKind;
    importance: number;
    valence: number;
    placeId?: string;
    residentIds?: string[];
    summary?: string;
  }): TownAIMemoryRow => {
    const row: TownAIMemoryRow = {
      day: Math.floor(entry.tick / TOWN_TICKS_PER_DAY) + 1,
      kind: entry.kind,
      importance: entry.importance,
      valence: entry.valence,
      summary: memorySummaryLine(entry as Parameters<typeof memorySummaryLine>[0]),
    };
    if (entry.placeId !== undefined) row.placeId = entry.placeId;
    if (entry.residentIds !== undefined) row.residentIds = [...entry.residentIds];
    return row;
  };
  const recallRows = topMemoriesForRecall(memory, world.tick, MEMORY_AI_SUMMARY_LIMIT).map(
    toMemoryRow,
  );
  const recentRows = recentMemories(memory, 3).map(toMemoryRow);
  const importantRows = importantMemories(memory, 3).map(toMemoryRow);
  const relSummary = summarizeRelationships(relationships, prefs, 5);
  const visitorBondRows = (visitorBonds?.edges ?? [])
    .slice()
    .sort((a, b) => b.lastTick - a.lastTick || (a.visitorKey < b.visitorKey ? -1 : a.visitorKey > b.visitorKey ? 1 : 0))
    .slice(0, 3)
    .map((edge) => ({
      visitorKey: edge.visitorKey,
      familiarity: edge.familiarity,
      trust: edge.trust,
      affection: edge.affection,
      gifts: edge.gifts,
      talkCount: edge.talkCount,
      lastDay: Math.floor(edge.lastTick / TOWN_TICKS_PER_DAY) + 1,
    }));
  const primarySkill = rolePrimarySkillFor(info.role);
  const resEconomy = world.getComponent(eid, ResidentEconomy);
  const townEconomy = world.getComponent(worldEid, TownEconomy);
  const townInteriors = world.getComponent(worldEid, TownInteriors);
  const directive = world.getComponent(eid, ResidentDirective);
  const plan = world.getComponent(eid, ResidentAIPlan);
  const planCurrentStep =
    plan !== undefined && plan.index >= 0 && plan.index < plan.steps.length
      ? plan.steps[plan.index]
      : undefined;
  const directiveObs =
    directive !== undefined
      ? {
          action: directive.action,
          target: directive.target,
          untilTick: directive.untilTick,
          remainingTicks: Math.max(0, directive.untilTick - world.tick),
        }
      : null;
  const planObs =
    plan !== undefined && planCurrentStep !== undefined
      ? {
          goal: plan.goal,
          index: plan.index,
          totalSteps: plan.steps.length,
          remainingSteps: Math.max(0, plan.steps.length - plan.index - 1),
          currentStep: {
            action: planCurrentStep.action,
            target: planCurrentStep.target,
            reason: planCurrentStep.reason,
            untilTick: plan.stepUntilTick,
            remainingTicks: Math.max(0, plan.stepUntilTick - world.tick),
          },
        }
      : null;
  let householdSize = 0;
  for (const otherEid of world.query(ResidentInfo)) {
    const other = world.getComponent(otherEid, ResidentInfo);
    if (other !== undefined && other.homeId === info.homeId) householdSize += 1;
  }
  const homeState = townInteriors?.buildings[info.homeId];
  const homeTier = Math.max(1, Math.min(3, Math.round(homeState?.tier ?? 1)));
  const homeCapacity = homeTierCapacity(homeTier);
  const homeFurniture = homeState?.furniture ?? { beds: 0, tables: 0, decor: 0 };
  const currentDef =
    state.indoor && state.placeId !== null
      ? interiorDefForWorld(world, state.placeId)
      : undefined;
  const currentState =
    currentDef !== undefined && state.placeId !== null
      ? townInteriors?.buildings[state.placeId]
      : undefined;
  const currentUsage =
    currentDef !== undefined && state.placeId !== null
      ? interiorServiceUsage(world, state.placeId)
      : null;
  const freeService = (buildingId: string, kind: "seats" | "beds" | "desks" | "counters"): number => {
    const cap = interiorServiceCapacity(buildingId, kind);
    const used = interiorServiceUsage(world, buildingId).services[kind] ?? 0;
    return Math.max(0, cap - used);
  };
  const venueRows = INTERIOR_DEF_LIST.filter((def) => def.access === "public")
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((def) => {
      const occupants = interiorOccupants(world, def.id);
      const count = occupants.residentIds.length + occupants.visitorEntityIds.length;
      return {
        id: def.id,
        type: def.type,
        open: isInteriorOpenAt(def, clock.minuteOfDay, clock.weekday),
        capacity: def.capacity,
        occupants: count,
        free: Math.max(0, def.capacity - count),
      };
    });
  const clinicDef = INTERIOR_DEFS["clinic"];
  const clinicOpen =
    clinicDef !== undefined && isInteriorOpenAt(clinicDef, clock.minuteOfDay, clock.weekday);
  const clinicStaffed = hasLivingDoctor(world);
  const securityCoverage = guardCoveragePreview(world);
  let householdFood = 0;
  let workplaceStock = 0;
  const prices = { bread: 2, meal: 3, ale: 3, vegetables: 2, eggs: 2, milk: 2 };
  if (townEconomy !== undefined) {
    const pantry = townEconomy.households[info.homeId];
    if (pantry !== undefined) {
      for (const value of Object.values(pantry.stock)) {
        if (typeof value === "number" && value > 0) householdFood += value;
      }
    }
    if (info.workplaceId !== null) {
      const wp =
        info.workplaceId === "market"
          ? townEconomy.market
          : townEconomy.workplaces[info.workplaceId];
      if (wp !== undefined) {
        for (const value of Object.values(wp.stock)) {
          if (typeof value === "number" && value > 0) workplaceStock += value;
        }
      }
    }
    prices.bread = townEconomy.prices.bread;
    prices.meal = townEconomy.prices.meal;
    prices.ale = townEconomy.prices.ale;
    prices.vegetables = townEconomy.prices.vegetables;
    prices.eggs = townEconomy.prices.eggs;
    prices.milk = townEconomy.prices.milk;
  }

  return {
    tick: world.tick,
    day: clock.day,
    time: formatClockTime(clock.minuteOfDay),
    phase: clock.phase,
    weather,
    weekday: clock.weekday,
    season: hazards?.season ?? "spring",
    year: hazards?.year ?? 1,
    dayOfSeason: hazards?.dayOfSeason ?? 1,
    temperature: hazards?.temperature ?? 16,
    temperatureBand: hazards?.temperatureBand ?? "mild",
    hazard:
      hazards?.activeHazard != null
        ? {
            kind: hazards.activeHazard.kind,
            severity: hazards.activeHazard.severity,
            startDay: hazards.activeHazard.startDay,
            endDay: hazards.activeHazard.endDay,
          }
        : null,
    hazardDaysRemaining:
      hazards?.activeHazard != null
        ? Math.max(0, hazards.activeHazard.endDay - clock.day + 1)
        : null,
    resident: {
      id: info.id,
      name: info.name,
      role: info.role,
      ageGroup: info.ageGroup,
      activity: state.activity,
      goal: state.goal,
      placeId: state.placeId,
      indoor: state.indoor,
      homeId: info.homeId,
      workplaceId: info.workplaceId,
      sex: lifecycle?.sex ?? "female",
      lifeStage: lifecycle?.lifeStage ?? info.ageGroup,
      ageDays: lifecycle !== undefined ? Math.floor(lifecycle.ageTicks / TOWN_TICKS_PER_DAY) : 0,
      spouseId: family?.spouseId ?? null,
      spouseName,
      childrenCount: family?.childrenIds.length ?? 0,
      parentIds: family ? [...family.parentIds] : [],
      pregnant: pregnancy !== null,
      pregnancyDueDay:
        pregnancy !== null
          ? Math.floor(pregnancy.dueTick / TOWN_TICKS_PER_DAY) + 1
          : null,
      widowed: family?.widowed ?? false,
      courtshipPartnerId: family?.courtshipPartnerId ?? null,
      directive: directiveObs,
      plan: planObs,
      needs: {
        hunger: needs.hunger,
        thirst: needs.thirst,
        energy: needs.energy,
        social: needs.social,
        hygiene: needs.hygiene,
      },
      health: residentHealth?.health ?? 100,
      immunity: residentHealth?.immunity ?? 45,
      ill: residentHealth?.illness != null,
      illnessKind: residentHealth?.illness?.kind ?? null,
      illnessSeverity: residentHealth?.illness?.severity ?? 0,
      illnessTreated: residentHealth?.illness?.treated ?? false,
      symptomatic:
        residentHealth?.illness != null &&
        clock.day >= residentHealth.illness.symptomDay &&
        clock.day <= residentHealth.illness.endDay,
    },
    preferences: {
      favoriteSocialPlace: prefs.favoriteSocialPlace,
      favoriteLeisurePlace: prefs.favoriteLeisurePlace,
      favoriteMealVenue: prefs.favoriteMealVenue,
      favoriteWeather: prefs.favoriteWeather,
      trait: prefs.trait,
      friends: [...prefs.friends],
      emotionalSensitivity: prefs.emotionalSensitivity,
    },
    emotions: {
      fear: emo.fear,
      joy: emo.joy,
      anger: emo.anger,
      sadness: emo.sadness,
      disgust: emo.disgust,
      dominant: dominantEmotion(emo),
    },
    temperament:
      genome !== undefined
        ? expressResidentGenome(genome)
        : { fearfulness: 0.5, sociability: 0.5, diligence: 0.5, curiosity: 0.5, metabolism: 0.5 },
    position: { x: Math.floor(transform.x), y: Math.floor(transform.y) },
    nearbyResidents: nearby.slice(0, 5).map((n) => ({ id: n.id, name: n.name, activity: n.activity })),
    validPlaces: [
      ...new Set([
        ...TOWN_PLACE_ID_LIST,
        ...completedHomes(world).map((structure) => structure.id),
      ]),
    ].sort(),
    memories: {
      count: memory?.memories.length ?? 0,
      top: recallRows,
      recent: recentRows,
      important: importantRows,
    },
    relationships: {
      edges: relSummary.edges,
      friends: relSummary.friends,
      closeFriends: relSummary.closeFriends,
      rivals: relSummary.rivals,
      top: relSummary.top,
      visitorBonds: visitorBondRows,
    },
    skills: {
      top: topSkills(skills, 4),
      roleSkill: primarySkill !== null ? { id: primarySkill, level: skillLevel(skills, primarySkill) } : null,
      social: skillLevel(skills, "social"),
      learning: skillLevel(skills, "learning"),
    },
    economy: {
      wallet: resEconomy?.wallet ?? 0,
      householdFood,
      workplaceStock,
      prices,
    },
    home: {
      homeId: info.homeId,
      tier: homeTier,
      capacity: homeCapacity,
      comfort: homeState?.comfort ?? 50,
      cleanliness: homeState?.cleanliness ?? 80,
      condition: homeState?.condition ?? 80,
      furniture: {
        beds: homeFurniture.beds,
        tables: homeFurniture.tables,
        decor: homeFurniture.decor,
      },
      householdSize,
      overcrowded: householdSize > homeCapacity,
    },
    interiors: {
      current:
        currentDef !== undefined && state.placeId !== null
          ? {
              buildingId: state.placeId,
              type: currentDef.type,
              access: currentDef.access,
              cleanliness: currentState?.cleanliness ?? 80,
              comfort: currentState?.comfort ?? 50,
              occupants: currentUsage?.occupants ?? 0,
            }
          : null,
      services: {
        tavernSeatsFree: freeService("tavern", "seats"),
        clinicBedsFree: freeService("clinic", "beds"),
        schoolDesksFree: freeService("school", "desks"),
        shopCountersFree: freeService("shop", "counters"),
      },
      venues: venueRows,
      clinicOpen,
      clinicStaffed,
    },
    security: {
      level: security?.securityLevel ?? 70,
      activeIncident: security?.activeIncident?.kind ?? null,
      incident:
        security?.activeIncident != null
          ? {
              kind: security.activeIncident.kind,
              placeId: security.activeIncident.placeId,
              severity: security.activeIncident.severity,
              day: security.activeIncident.day,
              status: security.activeIncident.status,
            }
          : null,
      guards: {
        count: securityCoverage.guardCount,
        onDuty: securityCoverage.onDuty,
        preventChance: securityCoverage.preventChance,
      },
    },
  };
}

export interface TownAIChatRequestBody {
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  temperature: number;
  max_tokens: number;
  stream: false;
  reasoning_effort?: string;
}

export function buildChatRequestBody(
  config: TownAIConfig,
  observation: TownAIObservation,
): TownAIChatRequestBody {
  const body: TownAIChatRequestBody = {
    model: config.model,
    messages: [
      { role: "system", content: TOWN_AI_SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(observation) },
    ],
    temperature: config.temperature,
    max_tokens: config.maxOutputTokens ?? DEFAULT_TOWN_AI_MAX_OUTPUT_TOKENS,
    stream: false,
  };
  if (config.reasoningEffort !== null) {
    body.reasoning_effort = config.reasoningEffort;
  }
  return body;
}

/** Extract assistant text from an OpenAI-compatible chat-completions response. */
export function extractChatContent(body: unknown): string | null {
  if (!isPlainObject(body)) return null;
  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!isPlainObject(first)) return null;
  const message = first.message;
  if (isPlainObject(message)) {
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (!isPlainObject(part)) continue;
        if ((part.type === "text" || part.type === undefined) && typeof part.text === "string") {
          parts.push(part.text);
        }
      }
      return parts.length > 0 ? parts.join("") : null;
    }
  }
  if (typeof first.text === "string") return first.text;
  return null;
}

function sanitizeAiError(err: unknown, apiKey: string | null): string {
  let message = err instanceof Error ? err.message : String(err);
  if (apiKey !== null && apiKey.length > 0) {
    message = message.split(apiKey).join("[redacted]");
  }
  message = message.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  return message.replace(/[\r\n]+/g, " ").slice(0, 160);
}
// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface TownAIServiceOptions {
  config: TownAIConfig;
  world: World;
  worldId?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  logger?: Logger;
  /** Set false to disable the interval timer and drive manually with poll(). */
  autoSchedule?: boolean;
  /** Override directive lifetime in ticks; default = 2 polling intervals at tickRate. */
  directiveTtlTicks?: number;
  tickRate?: number;
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface TownAIServiceStats extends TownAIStatsComponent {
  /** Total completed request latency in ms (before averaging). */
  totalLatencyMs: number;
  completed: number;
}

export interface TownAIStatus {
  running: boolean;
  paused: boolean;
  timerScheduled: boolean;
  inFlight: number;
  assignedEntityIds: string[];
  unknownResidents: string[];
  config: Record<string, unknown>;
  stats: TownAIServiceStats;
  circuit: {
    state: TownAICircuitState;
    consecutiveFailures: number;
    openUntilMs: number | null;
    openCount: number;
  };
  budgets: {
    day: string;
    globalUsed: number;
    globalLimit: number;
    perResidentLimit: number;
  };
}

export interface TownAIReloadOptions {
  /** Source env (default process.env). */
  env?: Record<string, string | undefined>;
  /** Env file path (default env.TOWN_ENV_FILE or ".env"); null disables file loading. */
  envFile?: string | null;
  /** Set false to skip reading an env file (process env only). */
  useEnvFile?: boolean;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
}

export interface TownAIAssignResult {
  assigned: number;
  assignedEntityIds: string[];
  unknown: string[];
}

export interface TownAIUnassignResult extends TownAIAssignResult {
  removed: number;
  removedIds: string[];
}

interface InFlightRequest {
  controller: AbortController;
  promise: Promise<void>;
}

const defaultSetInterval = (cb: () => void, ms: number): unknown => setInterval(cb, ms);
const defaultClearInterval = (handle: unknown): void => {
  clearInterval(handle as ReturnType<typeof setInterval>);
};
const defaultSetTimeout = (cb: () => void, ms: number): unknown => setTimeout(cb, ms);
const defaultClearTimeout = (handle: unknown): void => {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
};

// World -> active runtime service registry (one per town world). Kept in a
// WeakMap so game commands can find the service without kernel coupling.
const townAIServiceByWorld = new WeakMap<World, TownAIService>();

export function getTownAIServiceForWorld(world: World): TownAIService | undefined {
  return townAIServiceByWorld.get(world);
}

export function hasTownAIAdminRole(session: Pick<SessionInfo, "roles">): boolean {
  return session.roles !== undefined && session.roles.includes("admin");
}

export interface AIUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function tokenCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

/** Extract provider usage tokens tolerantly from an OpenAI-compatible envelope. */
export function extractUsage(envelope: unknown): AIUsage {
  if (!isPlainObject(envelope)) return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const usage = envelope.usage;
  if (!isPlainObject(usage)) return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const promptTokens = tokenCount(usage.prompt_tokens) ?? 0;
  const completionTokens = tokenCount(usage.completion_tokens) ?? 0;
  const totalRaw = tokenCount(usage.total_tokens);
  const totalTokens = totalRaw ?? promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

/**
 * Asynchronous external-AI driver bound to one town world. One instance per
 * town world; `start()` begins polling assigned residents and `stop()` (or
 * `dispose()`) aborts in-flight work and invalidates late results. Runtime
 * controls (`updateConfig`, `assignResidents`, `unassignResidents`, `pause`,
 * `resume`, `reloadFromEnv`) apply atomically without a server restart.
 */
export class TownAIService {
  readonly worldId: string;

  private readonly world: World;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly autoSchedule: boolean;
  private readonly tickRate: number;
  private readonly directiveTtlOverride: number | undefined;
  private readonly setIntervalFn: (callback: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;

  private currentConfig: ResolvedTownAIConfig;
  private assignedEids: EntityId[];
  private unknownEntries: string[];
  private readonly inFlight = new Map<EntityId, InFlightRequest>();
  private timerHandle: unknown = undefined;
  private timerIntervalMs: number | undefined = undefined;
  private active = false;
  private pausedFlag = false;
  private disposed = false;
  private generation = 0;
  private cursor = 0;

  private requests = 0;
  private okCount = 0;
  private invalidCount = 0;
  private errorCount = 0;
  private fallbackCount = 0;
  private skippedCount = 0;
  private rateLimitedCount = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalTokens = 0;
  private totalLatencyMs = 0;
  private completed = 0;

  private budgetDayKey = "";
  private globalDayRequests = 0;
  private readonly residentDayRequests = new Map<EntityId, number>();

  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private circuitOpenCount = 0;

  constructor(options: TownAIServiceOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("TownAIService: options are required");
    }
    if (options.config === null || typeof options.config !== "object") {
      throw new Error("TownAIService: config is required");
    }
    if (options.world === null || typeof options.world !== "object") {
      throw new Error("TownAIService: world is required");
    }
    if (options.config.enabled && options.config.baseUrl === null) {
      throw new Error("TownAIService: enabled config requires a baseUrl");
    }
    this.currentConfig = normalizeTownAIConfig(options.config);
    this.world = options.world;
    this.worldId = options.worldId ?? "town";
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => fetch(url, init) as Promise<FetchResponseLike>);
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? silentLogger();
    this.autoSchedule = options.autoSchedule ?? true;
    this.setIntervalFn = options.setIntervalFn ?? defaultSetInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? defaultClearInterval;
    this.setTimeoutFn = options.setTimeoutFn ?? defaultSetTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? defaultClearTimeout;
    this.tickRate = options.tickRate ?? 20;
    if (
      options.directiveTtlTicks !== undefined &&
      (!Number.isInteger(options.directiveTtlTicks) || options.directiveTtlTicks < 1)
    ) {
      throw new Error("TownAIService: directiveTtlTicks must be an integer >= 1");
    }
    this.directiveTtlOverride = options.directiveTtlTicks;
    const selection = resolveResidentSelection(this.world, this.currentConfig.residents);
    this.assignedEids = selection.eids;
    this.unknownEntries = selection.unknown;
    townAIServiceByWorld.set(this.world, this);
  }

  get config(): ResolvedTownAIConfig {
    return this.currentConfig;
  }

  get directiveTtlTicks(): number {
    if (this.directiveTtlOverride !== undefined) return this.directiveTtlOverride;
    return Math.max(
      2,
      Math.round((this.currentConfig.intervalMs / (1000 / this.tickRate)) * 2),
    );
  }

  get assignedEntityIds(): readonly EntityId[] {
    return this.assignedEids.slice();
  }

  get unknownResidents(): readonly string[] {
    return this.unknownEntries.slice();
  }

  get running(): boolean {
    return this.active;
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  private refreshBudgetDay(nowMs: number): void {
    const date = new Date(nowMs);
    const dayKey = Number.isFinite(date.getTime())
      ? date.toISOString().slice(0, 10)
      : "1970-01-01";
    if (dayKey !== this.budgetDayKey) {
      this.budgetDayKey = dayKey;
      this.globalDayRequests = 0;
      this.residentDayRequests.clear();
    }
  }

  private circuitState(nowMs: number = this.now()): TownAICircuitState {
    if (this.currentConfig.maxConsecutiveFailures <= 0) return "closed";
    if (this.circuitOpenUntil <= 0) return "closed";
    return nowMs < this.circuitOpenUntil ? "open" : "half_open";
  }

  private resetCircuit(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.circuitOpenCount = 0;
  }

  private noteProviderHealthy(): void {
    this.resetCircuit();
  }

  private openCircuit(nowMs: number): void {
    this.circuitOpenCount += 1;
    const base = this.currentConfig.circuitCooldownMs;
    const max = this.currentConfig.circuitMaxCooldownMs;
    const exponent = Math.max(0, Math.min(20, this.circuitOpenCount - 1));
    const cooldown = Math.min(max, base * 2 ** exponent);
    this.circuitOpenUntil = nowMs + cooldown;
  }

  private noteFailure(nowMs: number): void {
    this.consecutiveFailures += 1;
    const threshold = this.currentConfig.maxConsecutiveFailures;
    if (threshold <= 0) return;
    const state = this.circuitState(nowMs);
    if (state === "open") return;
    if (state === "half_open" || this.consecutiveFailures >= threshold) {
      this.openCircuit(nowMs);
    }
  }

  private readPlanCounters(): { planSteps: number; planCompletions: number } {
    try {
      const worldEid = getWorldEntity(this.world);
      const stats = this.world.getComponent(worldEid, TownAIStats);
      return {
        planSteps: stats?.planSteps ?? 0,
        planCompletions: stats?.planCompletions ?? 0,
      };
    } catch {
      return { planSteps: 0, planCompletions: 0 };
    }
  }

  getStats(): TownAIServiceStats {
    const plan = this.readPlanCounters();
    return {
      enabled: this.active && this.currentConfig.enabled,
      paused: this.pausedFlag,
      model: this.currentConfig.model,
      assigned: this.assignedEids.length,
      requests: this.requests,
      totalRequests: this.requests,
      ok: this.okCount,
      invalid: this.invalidCount,
      errors: this.errorCount,
      fallbacks: this.fallbackCount,
      skipped: this.skippedCount,
      rateLimited: this.rateLimitedCount,
      planSteps: plan.planSteps,
      planCompletions: plan.planCompletions,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.totalTokens,
      avgLatencyMs: this.completed > 0 ? Math.round(this.totalLatencyMs / this.completed) : 0,
      totalLatencyMs: this.totalLatencyMs,
      completed: this.completed,
      circuitState: this.circuitState(),
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  getStatus(): TownAIStatus {
    const nowMs = this.now();
    this.refreshBudgetDay(nowMs);
    const circuit = this.circuitState(nowMs);
    return {
      running: this.active,
      paused: this.pausedFlag,
      timerScheduled: this.timerHandle !== undefined,
      inFlight: this.inFlight.size,
      assignedEntityIds: this.assignedEids.map(
        (eid) => this.world.getComponent(eid, ResidentInfo)?.id ?? String(eid),
      ),
      unknownResidents: [...this.unknownEntries],
      config: describeTownAIConfig(this.currentConfig),
      stats: this.getStats(),
      circuit: {
        state: circuit,
        consecutiveFailures: this.consecutiveFailures,
        openUntilMs: this.circuitOpenUntil > nowMs ? this.circuitOpenUntil : null,
        openCount: this.circuitOpenCount,
      },
      budgets: {
        day: this.budgetDayKey,
        globalUsed: this.globalDayRequests,
        globalLimit: this.currentConfig.maxRequestsPerDay,
        perResidentLimit: this.currentConfig.maxRequestsPerResidentPerDay,
      },
    };
  }

  auditControl(
    actor: string,
    action: string,
    outcome: "success" | "failure" | "error",
    details: Record<string, unknown> = {},
  ): void {
    const fields = {
      worldId: this.worldId,
      actor,
      action,
      outcome,
      ...details,
    };
    if (outcome === "success") this.logger.info("town AI runtime control", fields);
    else this.logger.warn("town AI runtime control", fields);
  }

  private clearTimer(): void {
    if (this.timerHandle !== undefined) {
      this.clearIntervalFn(this.timerHandle);
      this.timerHandle = undefined;
    }
    this.timerIntervalMs = undefined;
  }

  private syncTimer(): void {
    const shouldRun =
      this.active &&
      !this.disposed &&
      !this.pausedFlag &&
      this.autoSchedule &&
      this.currentConfig.enabled &&
      this.currentConfig.baseUrl !== null &&
      this.assignedEids.length > 0;
    if (!shouldRun) {
      this.clearTimer();
      return;
    }
    if (this.timerHandle !== undefined && this.timerIntervalMs === this.currentConfig.intervalMs) {
      return;
    }
    this.clearTimer();
    const handle = this.setIntervalFn(() => {
      try {
        this.poll();
      } catch (err) {
        this.logger.warn("town AI poll failed", {
          worldId: this.worldId,
          error: sanitizeAiError(err, this.currentConfig.apiKey),
        });
      }
    }, this.currentConfig.intervalMs);
    const unrefable = handle as { unref?: () => void } | null | undefined;
    if (unrefable && typeof unrefable.unref === "function") unrefable.unref();
    this.timerHandle = handle;
    this.timerIntervalMs = this.currentConfig.intervalMs;
  }

  private invalidateInFlight(): void {
    this.generation += 1;
    for (const entry of this.inFlight.values()) {
      entry.controller.abort();
    }
  }

  private clearResidentModes(
    eids: readonly EntityId[],
    mode: "plans" | "all",
  ): void {
    for (const eid of eids) {
      if (!this.world.hasEntity(eid)) continue;
      if (mode === "all") {
        clearResidentAiState(this.world, eid);
      } else if (this.world.hasComponent(eid, ResidentAIPlan)) {
        clearResidentAiPlan(this.world, eid, { removeDirective: true });
      }
    }
  }

  private warnUnknown(entries: readonly string[]): void {
    for (const entry of entries) {
      this.logger.warn("town AI residents entry did not match any resident", {
        worldId: this.worldId,
        entry,
      });
    }
  }

  private refreshAssignmentFromConfig(config: ResolvedTownAIConfig): void {
    const selection = resolveResidentSelection(this.world, config.residents);
    this.assignedEids = selection.eids;
    this.unknownEntries = selection.unknown;
    this.cursor = 0;
  }

  private assignedIds(): string[] {
    return this.assignedEids.map(
      (eid) => this.world.getComponent(eid, ResidentInfo)?.id ?? String(eid),
    );
  }

  /** Start polling; no-op when already running; throws after dispose(). */
  start(): void {
    if (this.disposed) throw new Error("TownAIService: dispose()d service cannot be restarted");
    if (this.active) return;
    this.active = true;
    this.generation += 1;
    this.syncStatsComponent();
    this.logger.info("town AI service started", {
      worldId: this.worldId,
      ...describeTownAIConfig(this.currentConfig),
      assigned: this.assignedEids.length,
      directiveTtlTicks: this.directiveTtlTicks,
      autoSchedule: this.autoSchedule,
    });
    this.warnUnknown(this.unknownEntries);
    if (this.assignedEids.length === 0) {
      this.logger.warn("town AI configured but no residents matched; behavior trees remain active", {
        worldId: this.worldId,
        residents: this.currentConfig.residents,
      });
    }
    this.syncTimer();
  }

  /** Await all currently in-flight requests (useful for tests and shutdown). */
  async whenIdle(): Promise<void> {
    for (;;) {
      const pending = [...this.inFlight.values()];
      if (pending.length === 0) return;
      await Promise.allSettled(pending.map((entry) => entry.promise));
      // Let the .then cleanup run before re-checking.
      await Promise.resolve();
      if (this.inFlight.size === 0) return;
    }
  }

  /** Stop polling, abort in-flight requests and invalidate late results. */
  async stop(): Promise<void> {
    this.active = false;
    this.generation += 1;
    this.clearTimer();
    this.clearResidentModes(this.assignedEids, "plans");
    const pending = [...this.inFlight.values()];
    for (const entry of pending) {
      entry.controller.abort();
    }
    await Promise.allSettled(pending.map((entry) => entry.promise));
    this.inFlight.clear();
    this.syncStatsComponent();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    this.clearTimer();
    if (getTownAIServiceForWorld(this.world) === this) {
      townAIServiceByWorld.delete(this.world);
    }
  }

  /** Validate and apply a runtime config patch atomically; applies immediately. */
  updateConfig(patch: TownAIConfigPatch | unknown): ResolvedTownAIConfig {
    if (this.disposed) throw new Error("TownAIService: dispose()d service cannot be updated");
    const nextConfig = applyTownAIConfigPatch(this.currentConfig, patch);
    const previous = this.currentConfig;
    const residentsChanged = nextConfig.residents !== previous.residents;
    const oldAssigned = this.assignedEids.slice();
    this.currentConfig = nextConfig;
    if (residentsChanged) {
      this.refreshAssignmentFromConfig(nextConfig);
      const keep = new Set(this.assignedEids);
      const removed = oldAssigned.filter((eid) => !keep.has(eid));
      this.clearResidentModes(removed, "all");
      this.warnUnknown(this.unknownEntries);
    }
    if (
      !nextConfig.enabled ||
      nextConfig.baseUrl === null
    ) {
      this.clearResidentModes(this.assignedEids, "plans");
    }
    if (
      nextConfig.maxConsecutiveFailures !== previous.maxConsecutiveFailures ||
      nextConfig.circuitCooldownMs !== previous.circuitCooldownMs ||
      nextConfig.circuitMaxCooldownMs !== previous.circuitMaxCooldownMs
    ) {
      this.resetCircuit();
    }
    this.invalidateInFlight();
    this.syncTimer();
    this.syncStatsComponent();
    this.logger.info("town AI config updated", {
      worldId: this.worldId,
      ...describeTownAIConfig(nextConfig),
      assigned: this.assignedEids.length,
      timerScheduled: this.timerHandle !== undefined,
    });
    return nextConfig;
  }

  /** Set residents assignment spec (`none`, `all`, or comma-separated ids/names). */
  assignResidents(spec: string): TownAIAssignResult {
    if (this.disposed) throw new Error("TownAIService: dispose()d service cannot be updated");
    const nextConfig = normalizeTownAIConfig({ ...this.currentConfig, residents: spec });
    const selection = resolveResidentSelection(this.world, nextConfig.residents);
    const oldAssigned = this.assignedEids.slice();
    this.currentConfig = nextConfig;
    this.assignedEids = selection.eids;
    this.unknownEntries = selection.unknown;
    this.cursor = 0;
    const keep = new Set(this.assignedEids);
    const removed = oldAssigned.filter((eid) => !keep.has(eid));
    this.clearResidentModes(removed, "all");
    this.warnUnknown(this.unknownEntries);
    this.invalidateInFlight();
    this.syncTimer();
    this.syncStatsComponent();
    this.logger.info("town AI residents assigned", {
      worldId: this.worldId,
      residents: nextConfig.residents,
      assigned: this.assignedEids.length,
      unknown: this.unknownEntries.length,
      timerScheduled: this.timerHandle !== undefined,
    });
    return {
      assigned: this.assignedEids.length,
      assignedEntityIds: this.assignedIds(),
      unknown: [...this.unknownEntries],
    };
  }

  /** Remove selected residents from the current assignment (default/all clears all). */
  unassignResidents(spec?: string): TownAIUnassignResult {
    if (this.disposed) throw new Error("TownAIService: dispose()d service cannot be updated");
    const raw = spec ?? "all";
    const parsed = parseResidentsSpec(raw);
    if (parsed.mode === "all" || parsed.mode === "none") {
      if (parsed.mode === "none") {
        return {
          assigned: this.assignedEids.length,
          assignedEntityIds: this.assignedIds(),
          unknown: [],
          removed: 0,
          removedIds: [],
        };
      }
      const oldEids = this.assignedEids.slice();
      const oldIds = this.assignedIds();
      const result = this.assignResidents("none");
      return {
        ...result,
        unknown: [],
        removed: oldEids.length,
        removedIds: oldIds,
      };
    }
    const removedEids: EntityId[] = [];
    const removedIds: string[] = [];
    const unknown: string[] = [];
    for (const entry of parsed.entries) {
      const needle = entry.toLowerCase();
      let matched = false;
      for (const eid of this.assignedEids) {
        const info = this.world.getComponent(eid, ResidentInfo);
        if (info === undefined) continue;
        if (info.id.toLowerCase() === needle || info.name.toLowerCase() === needle) {
          matched = true;
          if (!removedEids.includes(eid)) {
            removedEids.push(eid);
            removedIds.push(info.id);
          }
        }
      }
      if (!matched && !unknown.includes(entry)) unknown.push(entry);
    }
    const removedSet = new Set(removedEids);
    const remainingIds: string[] = [];
    for (const eid of this.assignedEids) {
      if (removedSet.has(eid)) continue;
      const info = this.world.getComponent(eid, ResidentInfo);
      if (info !== undefined) remainingIds.push(info.id);
    }
    const nextSpec = remainingIds.length > 0 ? remainingIds.join(",") : "none";
    const result = this.assignResidents(nextSpec);
    return {
      assigned: result.assigned,
      assignedEntityIds: result.assignedEntityIds,
      unknown: [...new Set([...unknown, ...result.unknown])],
      removed: removedEids.length,
      removedIds,
    };
  }

  /** Pause request scheduling/document actions; clears active multi-step plans. */
  pause(): void {
    if (this.pausedFlag) return;
    this.pausedFlag = true;
    this.invalidateInFlight();
    this.clearResidentModes(this.assignedEids, "plans");
    this.syncTimer();
    this.syncStatsComponent();
    this.logger.info("town AI service paused", { worldId: this.worldId });
  }

  /** Resume scheduling and reset the circuit breaker (manual recovery). */
  resume(): void {
    const wasPaused = this.pausedFlag;
    this.pausedFlag = false;
    this.resetCircuit();
    if (wasPaused) {
      this.syncTimer();
      this.logger.info("town AI service resumed", { worldId: this.worldId });
    }
    this.syncStatsComponent();
  }

  /**
   * Reload allowlisted TOWN_AI_* values from env and an optional env file
   * (default TOWN_ENV_FILE/.env overriding process env keys for those keys).
   * Fully validated before mutation; baseUrl/apiKey may change (server-side).
   */
  reloadFromEnv(options: TownAIReloadOptions = {}): ResolvedTownAIConfig {
    if (this.disposed) throw new Error("TownAIService: dispose()d service cannot be reloaded");
    const baseEnv = options.env ?? process.env;
    const merged: Record<string, string | undefined> = {};
    for (const key of TOWN_AI_ENV_KEYS) merged[key] = baseEnv[key];
    const useEnvFile = options.useEnvFile ?? true;
    let envFile: string | null = null;
    if (options.envFile !== undefined) {
      envFile = options.envFile;
    } else {
      envFile = baseEnv.TOWN_ENV_FILE ?? ".env";
    }
    if (useEnvFile && envFile !== null && envFile.length > 0) {
      const exists = options.exists ?? existsSync;
      const readFile = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
      if (exists(envFile)) {
        const parsed = parseEnv(readFile(envFile)) as Record<string, string | undefined>;
        for (const key of TOWN_AI_ENV_KEYS) {
          if (parsed[key] !== undefined) merged[key] = parsed[key];
        }
      }
    }
    const parsedConfig = parseTownAIConfig(merged);
    const nextConfig = normalizeTownAIConfig(parsedConfig);
    const previous = this.currentConfig;
    const oldAssigned = this.assignedEids.slice();
    this.currentConfig = nextConfig;
    if (nextConfig.residents !== previous.residents) {
      this.refreshAssignmentFromConfig(nextConfig);
      const keep = new Set(this.assignedEids);
      const removed = oldAssigned.filter((eid) => !keep.has(eid));
      this.clearResidentModes(removed, "all");
      this.warnUnknown(this.unknownEntries);
    } else {
      const selection = resolveResidentSelection(this.world, nextConfig.residents);
      this.assignedEids = selection.eids;
      this.unknownEntries = selection.unknown;
    }
    if (!nextConfig.enabled || nextConfig.baseUrl === null) {
      this.clearResidentModes(this.assignedEids, "all");
    }
    if (
      nextConfig.maxConsecutiveFailures !== previous.maxConsecutiveFailures ||
      nextConfig.circuitCooldownMs !== previous.circuitCooldownMs ||
      nextConfig.circuitMaxCooldownMs !== previous.circuitMaxCooldownMs
    ) {
      this.resetCircuit();
    }
    this.invalidateInFlight();
    this.syncTimer();
    this.syncStatsComponent();
    this.logger.info("town AI config reloaded from env", {
      worldId: this.worldId,
      envFile: envFile !== null ? envFile : null,
      ...describeTownAIConfig(nextConfig),
      assigned: this.assignedEids.length,
      timerScheduled: this.timerHandle !== undefined,
    });
    return nextConfig;
  }

  /**
   * Launch requests for assigned residents up to maxConcurrency, round-robin.
   * Called by the interval timer; tests with autoSchedule=false call it manually.
   */
  poll(): void {
    if (!this.active || this.disposed) return;
    if (!this.currentConfig.enabled || this.currentConfig.baseUrl === null) return;
    const nowMs = this.now();
    this.refreshBudgetDay(nowMs);
    // Prune assigned residents that died/disappeared so dead entities are never
    // polled and stats stay accurate; in-flight requests finish safely.
    let pruned = false;
    for (let i = this.assignedEids.length - 1; i >= 0; i -= 1) {
      const assignedEid = this.assignedEids[i]!;
      if (
        !this.world.hasEntity(assignedEid) ||
        !this.world.getComponent(assignedEid, ResidentInfo)
      ) {
        this.assignedEids.splice(i, 1);
        pruned = true;
      }
    }
    if (pruned) {
      this.syncStatsComponent();
      if (this.assignedEids.length === 0) return;
      if (this.cursor >= this.assignedEids.length) this.cursor = 0;
    }
    if (this.assignedEids.length === 0) return;

    if (this.pausedFlag) {
      this.skippedCount += this.assignedEids.length;
      this.syncStatsComponent();
      return;
    }
    const circuit = this.circuitState(nowMs);
    if (circuit === "open") {
      this.skippedCount += this.assignedEids.length;
      this.syncStatsComponent();
      return;
    }
    const halfOpen = circuit === "half_open";
    if (halfOpen && this.inFlight.size > 0) {
      this.skippedCount += this.assignedEids.length;
      this.syncStatsComponent();
      return;
    }

    const maxConcurrency = halfOpen ? 1 : this.currentConfig.maxConcurrency;
    const total = this.assignedEids.length;
    let scanned = 0;
    let skippedThisPoll = 0;
    while (this.inFlight.size < maxConcurrency && scanned < total) {
      if (this.circuitState(this.now()) === "open") {
        skippedThisPoll += Math.max(0, total - scanned);
        break;
      }
      const eid = this.assignedEids[this.cursor % total]!;
      this.cursor = (this.cursor + 1) % total;
      scanned += 1;
      if (this.inFlight.has(eid)) continue;
      if (!this.world.hasEntity(eid)) continue;
      if (!this.world.getComponent(eid, ResidentInfo)) continue;
      if (this.world.hasComponent(eid, ResidentAIPlan)) {
        skippedThisPoll += 1;
        continue;
      }
      if (this.currentConfig.skipSleeping) {
        const residentState = this.world.getComponent(eid, ResidentState);
        if (residentState !== undefined && residentState.activity === "sleeping") {
          skippedThisPoll += 1;
          continue;
        }
      }
      if (!this.canLaunchWithinBudget(eid)) {
        skippedThisPoll += 1;
        continue;
      }
      this.launchRequest(eid);
    }
    if (skippedThisPoll > 0) {
      this.skippedCount += skippedThisPoll;
      this.syncStatsComponent();
    }
  }

  private canLaunchWithinBudget(eid: EntityId): boolean {
    const globalLimit = this.currentConfig.maxRequestsPerDay;
    if (globalLimit > 0 && this.globalDayRequests >= globalLimit) return false;
    const residentLimit = this.currentConfig.maxRequestsPerResidentPerDay;
    if (residentLimit > 0 && (this.residentDayRequests.get(eid) ?? 0) >= residentLimit) {
      return false;
    }
    return true;
  }

  private launchRequest(eid: EntityId): void {
    const observation = buildObservation(this.world, eid);
    if (observation === null) return;
    const generation = this.generation;
    const config = this.currentConfig;
    const controller = new AbortController();
    this.requests += 1;
    this.globalDayRequests += 1;
    this.residentDayRequests.set(eid, (this.residentDayRequests.get(eid) ?? 0) + 1);
    this.syncStatsComponent();
    const promise = this.runRequest(eid, generation, controller, observation, config);
    this.inFlight.set(eid, { controller, promise });
    void promise.then(() => {
      const current = this.inFlight.get(eid);
      if (current !== undefined && current.promise === promise) this.inFlight.delete(eid);
    });
  }

  private async runRequest(
    eid: EntityId,
    generation: number,
    controller: AbortController,
    observation: TownAIObservation,
    config: ResolvedTownAIConfig,
  ): Promise<void> {
    const baseUrl = config.baseUrl;
    if (baseUrl === null) return;
    const startedAt = this.now();
    let timerHandle: unknown = undefined;
    let timedOut = false;
    let abortReject: ((err: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      abortReject = reject;
    });
    abortPromise.catch(() => {});
    const onAbort = (): void => {
      abortReject?.(new Error("aborted"));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timerHandle = this.setTimeoutFn(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("timeout"));
      }, config.timeoutMs);
    });
    timeoutPromise.catch(() => {});

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-opencode-session": `town-${this.worldId || "default"}-${observation.resident.id || eid}`,
      };
      if (config.apiKey !== null) {
        headers.authorization = `Bearer ${config.apiKey}`;
      }
      const body = JSON.stringify(buildChatRequestBody(config, observation));
      const endpoint = `${baseUrl}/chat/completions`;
      const requestPromise = (async (): Promise<string> => {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
        if (!response.ok) {
          const error = new Error(`http_${response.status}`) as Error & { httpStatus?: number };
          error.httpStatus = response.status;
          throw error;
        }
        const text = await response.text();
        if (text.length > MAX_AI_RESPONSE_CHARS) throw new Error("response_too_large");
        return text;
      })();
      // Prevent unhandled rejections when timeout/abort wins the race.
      requestPromise.catch(() => {});

      const text = await Promise.race([requestPromise, timeoutPromise, abortPromise]);
      if (generation !== this.generation || !this.active) return;

      let envelope: unknown;
      try {
        envelope = JSON.parse(text);
      } catch {
        this.recordOutcome(eid, generation, startedAt, "invalid", "bad_response_json");
        return;
      }
      const usage = extractUsage(envelope);
      this.promptTokens += usage.promptTokens;
      this.completionTokens += usage.completionTokens;
      this.totalTokens += usage.totalTokens;
      const content = extractChatContent(envelope);
      if (content === null) {
        this.recordOutcome(eid, generation, startedAt, "invalid", "missing_content");
        return;
      }
      const parsed = parseAiDecision(content);
      if (!parsed.ok) {
        this.recordOutcome(eid, generation, startedAt, "invalid", parsed.error);
        return;
      }
      const residentId = this.world.getComponent(eid, ResidentInfo)?.id ?? String(eid);
      if (parsed.decision.plan !== undefined) {
        if (parsed.decision.plan.length > config.maxPlanSteps) {
          this.recordOutcome(eid, generation, startedAt, "invalid", "plan_too_long");
          return;
        }
        const planCheck = validatePlanDecision(this.world, parsed.decision, config.maxPlanSteps);
        if (!planCheck.ok) {
          this.recordOutcome(eid, generation, startedAt, "invalid", planCheck.error);
          return;
        }
        const applied = applyAiPlan(this.world, eid, parsed.decision, {
          tick: this.world.tick,
          planStepTicks: config.planStepTicks,
        });
        if (!applied) {
          this.recordOutcome(eid, generation, startedAt, "invalid", "apply_failed");
          return;
        }
        recordPlanStep(this.world);
        this.recordOutcome(eid, generation, startedAt, "ok", null, {
          okMeta: { residentId, action: parsed.decision.action },
        });
        return;
      }
      const targetCheck = validateDecisionTarget(this.world, parsed.decision);
      if (!targetCheck.ok) {
        this.recordOutcome(eid, generation, startedAt, "invalid", targetCheck.error);
        return;
      }
      const applied = applyAiDecision(this.world, eid, parsed.decision, {
        tick: this.world.tick,
        ttlTicks: this.directiveTtlTicks,
      });
      if (!applied) {
        this.recordOutcome(eid, generation, startedAt, "invalid", "apply_failed");
        return;
      }
      this.recordOutcome(eid, generation, startedAt, "ok", null, {
        okMeta: { residentId, action: parsed.decision.action },
      });
    } catch (err) {
      if (generation !== this.generation || !this.active) return;
      const status = (err as { httpStatus?: number } | null)?.httpStatus;
      const detail = timedOut ? "timeout" : sanitizeAiError(err, config.apiKey);
      this.recordOutcome(eid, generation, startedAt, "error", detail, {
        rateLimited: status === 429,
      });
    } finally {
      if (timerHandle !== undefined) this.clearTimeoutFn(timerHandle);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  private recordOutcome(
    eid: EntityId,
    generation: number,
    startedAt: number,
    outcome: "ok" | "invalid" | "error",
    errorDetail: string | null,
    extra: {
      okMeta?: { residentId: string; action: string };
      rateLimited?: boolean;
    } = {},
  ): void {
    if (generation !== this.generation || !this.active) return;
    const nowMs = this.now();
    const latencyMs = Math.max(0, Math.round(nowMs - startedAt));
    this.completed += 1;
    this.totalLatencyMs += latencyMs;
    if (outcome === "ok") {
      this.okCount += 1;
      this.noteProviderHealthy();
    } else if (outcome === "invalid") {
      this.invalidCount += 1;
      this.noteProviderHealthy();
      if (!hasActiveDirective(this.world, eid, this.world.tick)) {
        this.fallbackCount += 1;
      }
    } else {
      this.errorCount += 1;
      if (extra.rateLimited === true) this.rateLimitedCount += 1;
      this.noteFailure(nowMs);
      if (!hasActiveDirective(this.world, eid, this.world.tick)) {
        this.fallbackCount += 1;
      }
    }
    this.syncStatsComponent();
    if (outcome === "ok" && extra.okMeta !== undefined) {
      this.logger.debug("town AI decision applied", {
        worldId: this.worldId,
        residentId: extra.okMeta.residentId,
        action: extra.okMeta.action,
        latencyMs,
      });
    } else {
      this.logger.debug("town AI request did not apply", {
        worldId: this.worldId,
        entityId: eid,
        outcome,
        detail: errorDetail,
        latencyMs,
        latencyAvgMs: this.getStats().avgLatencyMs,
      });
    }
  }

  private syncStatsComponent(): void {
    try {
      const worldEid = getWorldEntity(this.world);
      const plan = this.readPlanCounters();
      const stats = this.getStats();
      const value: TownAIStatsComponent = {
        enabled: stats.enabled,
        paused: stats.paused,
        model: stats.model,
        assigned: stats.assigned,
        requests: stats.requests,
        totalRequests: stats.requests,
        ok: stats.ok,
        invalid: stats.invalid,
        errors: stats.errors,
        fallbacks: stats.fallbacks,
        skipped: stats.skipped,
        rateLimited: stats.rateLimited,
        planSteps: plan.planSteps,
        planCompletions: plan.planCompletions,
        promptTokens: stats.promptTokens,
        completionTokens: stats.completionTokens,
        totalTokens: stats.totalTokens,
        avgLatencyMs: stats.avgLatencyMs,
        circuitState: stats.circuitState,
        consecutiveFailures: stats.consecutiveFailures,
      };
      this.world.setComponent(worldEid, TownAIStats, value);
    } catch {
      // World may not have a singleton (defensive; never throw from stats sync).
    }
  }
}

// ---------------------------------------------------------------------------
// Admin runtime control command
// ---------------------------------------------------------------------------

const TOWN_AI_CONTROL_ACTIONS = ["status", "assign", "unassign", "pause", "resume", "set", "reload"] as const;

/**
 * `ai` participant command: admin-only runtime control of the town AI service.
 * Always emits a scoped `ai` event to the requester with the result (no
 * secrets/baseUrl); non-admin sessions get a clear forbidden event. The
 * command is intentionally omitted from the public visitor content catalog.
 */
export const townAiCommand: CommandHandler = (
  ctx: GameContext,
  session: SessionInfo,
  payload: unknown,
): void => {
  const respond = (body: Record<string, unknown>): void => {
    ctx.emitTo(session.sessionId, "ai", { ...body, tick: ctx.tick });
  };
  const action =
    isPlainObject(payload) && typeof payload.action === "string"
      ? payload.action.trim().toLowerCase()
      : "";
  const service = getTownAIServiceForWorld(ctx.world);
  if (!hasTownAIAdminRole(session)) {
    const roles = session.roles !== undefined ? [...session.roles] : [];
    service?.auditControl(session.participantKey, action || "unknown", "failure", {
      reason: "admin_role_required",
      roles,
    });
    respond({
      ok: false,
      action,
      error: "forbidden",
      reason: "admin_role_required",
      roles,
    });
    return;
  }
  if (!isPlainObject(payload)) {
    service?.auditControl(session.participantKey, "unknown", "failure", {
      reason: "invalid_payload",
    });
    respond({ ok: false, action: "", error: "invalid_payload", message: "expected an object payload" });
    return;
  }
  if (!(TOWN_AI_CONTROL_ACTIONS as readonly string[]).includes(action)) {
    service?.auditControl(session.participantKey, action || "unknown", "failure", {
      reason: "unknown_action",
    });
    respond({
      ok: false,
      action,
      error: "unknown_action",
      message: `expected one of ${TOWN_AI_CONTROL_ACTIONS.join(", ")}`,
    });
    return;
  }
  if (service === undefined) {
    respond({
      ok: false,
      action,
      error: "ai_unavailable",
      reason: "no_ai_service",
      message: "town AI service is not configured on this world",
    });
    return;
  }
  try {
    switch (action) {
      case "status": {
        const status = service.getStatus();
        service.auditControl(session.participantKey, action, "success", {
          assigned: status.stats.assigned,
          paused: status.paused,
        });
        respond({ ok: true, action, status });
        return;
      }
      case "assign": {
        if (typeof payload.residents !== "string") {
          throw new Error("assign requires residents string (none, all, or comma-separated ids/names)");
        }
        const result = service.assignResidents(payload.residents);
        service.auditControl(session.participantKey, action, "success", {
          residents: service.config.residents,
          assigned: result.assigned,
          unknown: result.unknown.length,
        });
        respond({ ok: true, action, ...result, status: service.getStatus() });
        return;
      }
      case "unassign": {
        if (payload.residents !== undefined && typeof payload.residents !== "string") {
          throw new Error("unassign residents must be a string when provided");
        }
        const result = service.unassignResidents(
          typeof payload.residents === "string" ? payload.residents : undefined,
        );
        service.auditControl(session.participantKey, action, "success", {
          removed: result.removed,
          assigned: result.assigned,
        });
        respond({ ok: true, action, ...result, status: service.getStatus() });
        return;
      }
      case "pause": {
        service.pause();
        service.auditControl(session.participantKey, action, "success", {});
        respond({ ok: true, action, status: service.getStatus() });
        return;
      }
      case "resume": {
        service.resume();
        service.auditControl(session.participantKey, action, "success", {});
        respond({ ok: true, action, status: service.getStatus() });
        return;
      }
      case "set": {
        if (!isPlainObject(payload.config)) {
          throw new Error("set requires a config object");
        }
        const changedKeys = Object.keys(payload.config).filter((key) => payload.config !== undefined);
        service.updateConfig(payload.config);
        service.auditControl(session.participantKey, action, "success", {
          changedKeys,
        });
        respond({
          ok: true,
          action,
          changedKeys,
          config: describeTownAIConfig(service.config),
          status: service.getStatus(),
        });
        return;
      }
      case "reload": {
        service.reloadFromEnv();
        service.auditControl(session.participantKey, action, "success", {});
        respond({
          ok: true,
          action,
          config: describeTownAIConfig(service.config),
          status: service.getStatus(),
        });
        return;
      }
    }
  } catch (err) {
    const message = sanitizeAiError(err, service.config.apiKey);
    service.auditControl(session.participantKey, action, "failure", {
      reason: "invalid_request",
      message,
    });
    respond({ ok: false, action, error: "invalid_request", message });
  }
};
