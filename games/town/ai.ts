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
import type { EntityId } from "../../src/core/types.js";
import type { Logger } from "../../src/core/logger.js";
import { silentLogger } from "../../src/core/logger.js";
import type { World } from "../../src/core/world.js";
import {
  Emotions,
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
  TownAIStats,
  TownClock,
  TownEconomy,
  TownHazards,
  TownInteriors,
  TownSecurity,
  TownWeather,
  type ResidentInfoComponent,
  type ResidentStateComponent,
  type TownAIStatsComponent,
} from "./components.js";
import { expressResidentGenome } from "./genetics.js";
import {
  AI_ACTIONS,
  INTERIOR_DEFS,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  homeTierCapacity,
  type AiAction,
  type MemoryKind,
  type RelationshipKind,
  type SkillId,
} from "./content.js";
import { TOWN_PLACE_IDS, TOWN_PLACE_ID_LIST } from "./map.js";
import { getWorldEntity, patchResidentState } from "./helpers.js";
import { dominantEmotion } from "./emotions.js";
import { MEMORY_AI_SUMMARY_LIMIT, memorySummaryLine, topMemoriesForRecall } from "./memory.js";
import { summarizeRelationships } from "./relationships.js";
import { rolePrimarySkillFor, skillLevel, topSkills } from "./skills.js";
import { interiorServiceCapacity, interiorServiceUsage } from "./interiors.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const DEFAULT_TOWN_AI_MODEL = "gpt-4o-mini";
export const DEFAULT_TOWN_AI_INTERVAL_MS = 3000;
export const DEFAULT_TOWN_AI_TIMEOUT_MS = 5000;
export const DEFAULT_TOWN_AI_MAX_CONCURRENCY = 4;
export const DEFAULT_TOWN_AI_TEMPERATURE = 0.2;
export const DEFAULT_TOWN_AI_RESIDENTS = "none";
export const TOWN_AI_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "max"] as const;
export type TownAIReasoningEffort = (typeof TOWN_AI_REASONING_EFFORTS)[number];
export const USER_AGENT = "persistent-world-server/0.1";
export const MAX_AI_RESPONSE_CHARS = 65536;
export const MAX_AI_TARGET_CHARS = 64;
export const MAX_AI_REASON_CHARS = 160;
export const MAX_AI_RESIDENT_NAME_CHARS = 100;
export const MAX_AI_RESIDENT_ENTRIES = 200;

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
}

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

/**
 * Pure parser for TOWN_AI_* environment variables. Errors never include the
 * API key or the raw base URL (which may embed credentials).
 */
export function parseTownAIConfig(
  env: Record<string, string | undefined>,
): TownAIConfig {
  const rawBase = env.TOWN_AI_BASE_URL;
  let baseUrl: string | null = null;
  if (rawBase !== undefined && rawBase.trim() !== "") {
    const trimmed = rawBase.trim();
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
    baseUrl = normalized;
  }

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

  return {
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
}

/** Secret-free description suitable for logs. Never includes key or URL. */
export function describeTownAIConfig(config: TownAIConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    model: config.model,
    residents: config.residents,
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    maxConcurrency: config.maxConcurrency,
    temperature: config.temperature,
    reasoningEffort: config.reasoningEffort,
    baseUrlConfigured: config.baseUrl !== null,
    apiKeyConfigured: config.apiKey !== null,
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

export interface TownAIDecision {
  action: AiAction;
  target: string | null;
  reason: string;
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

/** Parse a model response into a strict decision (strips markdown fences). */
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
  const rawAction = parsed.action;
  if (typeof rawAction !== "string") return { ok: false, error: "missing_action" };
  const action = rawAction.trim().toLowerCase();
  if (!(AI_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, error: "unknown_action" };
  }
  let target: string | null = null;
  const rawTarget = parsed.target;
  if (rawTarget !== undefined && rawTarget !== null) {
    if (typeof rawTarget !== "string") return { ok: false, error: "invalid_target" };
    const trimmed = rawTarget.trim();
    if (trimmed.length > MAX_AI_TARGET_CHARS || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      return { ok: false, error: "invalid_target" };
    }
    target = trimmed.length === 0 ? null : trimmed;
  }
  let reason = "";
  const rawReason = parsed.reason;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== "string") return { ok: false, error: "invalid_reason" };
    reason = rawReason
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, MAX_AI_REASON_CHARS);
  }
  if (action === "go_to" && target === null) {
    return { ok: false, error: "target_required" };
  }
  return { ok: true, decision: { action: action as AiAction, target, reason } };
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

/** Validate a parsed decision's target against places/residents in the world. */
export function validateDecisionTarget(
  world: World,
  decision: TownAIDecision,
): { ok: true } | { ok: false; error: string } {
  if (decision.action === "go_to" && decision.target === null) {
    return { ok: false, error: "target_required" };
  }
  if (decision.target === null) return { ok: true };
  if (TOWN_PLACE_IDS.has(decision.target)) return { ok: true };
  if (decision.action === "socialize" && findResidentByNameOrId(world, decision.target)) {
    return { ok: true };
  }
  return { ok: false, error: "unknown_target" };
}

/**
 * Apply a validated decision to a resident: writes `ResidentDirective` with
 * expiry `tick + ttlTicks`, tags the resident as AI-driven immediately, and
 * clears transient busy state so the directive takes effect on the next tick.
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
  world.setComponent(eid, ResidentDirective, {
    action: decision.action,
    target: decision.target,
    reason: decision.reason,
    issuedTick: tick,
    untilTick: tick + ttlTicks,
  });
  const motion = world.getComponent(eid, ResidentMotion);
  if (motion !== undefined) {
    motion.busyUntilTick = 0;
    motion.busyAction = null;
    motion.destKey = null;
    motion.aiAppliedKey = null;
  }
  patchResidentState(world, eid, state, { brain: "ai" });
  return true;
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
  "Choose the resident's next high-level activity for the next few minutes.",
  "Reply with ONE strict JSON object and nothing else (no markdown, no prose):",
  '{"action":"<action>","target":<string|null>,"reason":"<short reason>"}',
  `Allowed actions: ${AI_ACTIONS.join(", ")}.`,
  "- go_to: travel to a place id (target REQUIRED, must be in validPlaces).",
  "- eat/drink/sleep/work: use target place id or null for the sensible default (home/workplace/nearest food).",
  "- socialize: target may be a resident id/name or a place id, or null to mingle at a social place.",
  "- wander/shelter/wait: target optional (valid place id or null).",
  "Use the resident's life stage (child/teen/adult/elder), family (spouseId, childrenCount, parentIds, pregnant), preferences (favoriteSocialPlace, favoriteLeisurePlace, favoriteMealVenue, favoriteWeather, trait, friends), heritable temperament (fearfulness, sociability, diligence, curiosity, metabolism; 0..1), current emotions (fear, joy, anger, sadness, disgust; dominant), recent memories (memories.top), dynamic relationships (relationships.top, friends, closeFriends, rivals) and skills (skills.top, roleSkill, social, learning) as guidance:",
  "  children/teens attend school and play; adults work, court/marry and raise families; elders are retired and enjoy leisure/social time; pregnant residents should stay near home/comfort and avoid hardship.",
  "  fearful -> seek safety/home/indoor comfort; angry -> avoid crowds/conflict and choose quiet places;",
  "  sad -> seek close friends or favorite comfort places; joyful -> socialize/leisure/favorite places; disgusted -> wash or leave dirty/crowded spots.",
  "  memories/relationships/skills -> prefer places and people with positive memories and trusted friends, avoid rivals and negative-memory places; skilled workers are happier at work and teach/learn faster.",
  "  economy (wallet, householdFood, workplaceStock, prices) -> work shifts to earn wages, buy groceries/meals when affordable, and choose affordable food venues; a town safety net prevents starvation.",
  "  housing/interiors (home tier, comfort, furniture, cleanliness; tavernSeatsFree, clinicBedsFree, schoolDesksFree, shopCountersFree, current indoor cleanliness/occupants) -> comfortable/upgraded homes restore energy and hygiene and lift mood; tavern meals need a free seat and bakery meals a free counter (otherwise choose home); clinic beds aid recovery; avoid dirty/crowded interiors when possible.",
  "  season/hazards (season, temperatureBand, hazard) -> during heatwave/drought/coldsnap/flood or extreme temperatures seek indoor shelter (shelter/go_to a building) and avoid prolonged outdoor exposure.",
  "  health (health 0..100, immunity, illnessKind, illnessSeverity, treated, symptomatic) -> when symptomatic rest at home or visit the clinic (clinic provides treatment when staffed); avoid work/outdoor exertion while severely ill.",
  "Respect the resident's basic needs, schedule, health and bad weather; prefer realistic daily life.",
  "Target must be a place id listed in validPlaces or a resident's id/name; keep reason under 140 characters.",
].join("\n");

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
    top: Array<{
      day: number;
      kind: MemoryKind;
      importance: number;
      valence: number;
      placeId?: string;
      residentIds?: string[];
      summary: string;
    }>;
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
  };
  /** Additive town safety context (roadmap 2.4). */
  security: {
    level: number;
    activeIncident: string | null;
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
  const skills = world.getComponent(eid, ResidentSkills);
  const recallRows = topMemoriesForRecall(memory, world.tick, MEMORY_AI_SUMMARY_LIMIT).map(
    (entry) => {
      const row: {
        day: number;
        kind: MemoryKind;
        importance: number;
        valence: number;
        placeId?: string;
        residentIds?: string[];
        summary: string;
      } = {
        day: Math.floor(entry.tick / TOWN_TICKS_PER_DAY) + 1,
        kind: entry.kind,
        importance: entry.importance,
        valence: entry.valence,
        summary: memorySummaryLine(entry),
      };
      if (entry.placeId !== undefined) row.placeId = entry.placeId;
      if (entry.residentIds !== undefined) row.residentIds = [...entry.residentIds];
      return row;
    },
  );
  const relSummary = summarizeRelationships(relationships, prefs, 5);
  const primarySkill = rolePrimarySkillFor(info.role);
  const resEconomy = world.getComponent(eid, ResidentEconomy);
  const townEconomy = world.getComponent(worldEid, TownEconomy);
  const townInteriors = world.getComponent(worldEid, TownInteriors);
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
    state.indoor && state.placeId !== null ? INTERIOR_DEFS[state.placeId] : undefined;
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
    validPlaces: [...TOWN_PLACE_ID_LIST],
    memories: {
      count: memory?.memories.length ?? 0,
      top: recallRows,
    },
    relationships: {
      edges: relSummary.edges,
      friends: relSummary.friends,
      closeFriends: relSummary.closeFriends,
      rivals: relSummary.rivals,
      top: relSummary.top,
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
    },
    security: {
      level: security?.securityLevel ?? 70,
      activeIncident: security?.activeIncident?.kind ?? null,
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
    max_tokens: 120,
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
  /** Directive lifetime in ticks; default = 2 polling intervals at tickRate. */
  directiveTtlTicks?: number;
  tickRate?: number;
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

interface InFlightRequest {
  controller: AbortController;
  promise: Promise<void>;
}

export interface TownAIServiceStats extends TownAIStatsComponent {
  /** Total completed request latency in ms (before averaging). */
  totalLatencyMs: number;
  completed: number;
}

const defaultSetInterval = (cb: () => void, ms: number): unknown => setInterval(cb, ms);
const defaultClearInterval = (handle: unknown): void => {
  clearInterval(handle as ReturnType<typeof setInterval>);
};
const defaultSetTimeout = (cb: () => void, ms: number): unknown => setTimeout(cb, ms);
const defaultClearTimeout = (handle: unknown): void => {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
};

/**
 * Asynchronous external-AI driver bound to one town world. One instance per
 * town world; `start()` begins polling assigned residents and `stop()` (or
 * `dispose()`) aborts in-flight work and invalidates late results.
 */
export class TownAIService {
  readonly worldId: string;
  readonly config: TownAIConfig;
  readonly directiveTtlTicks: number;

  private readonly world: World;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly autoSchedule: boolean;
  private readonly setIntervalFn: (callback: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;

  private readonly assignedEids: EntityId[];
  private readonly unknownEntries: string[];
  private readonly inFlight = new Map<EntityId, InFlightRequest>();
  private timerHandle: unknown = undefined;
  private active = false;
  private disposed = false;
  private generation = 0;
  private cursor = 0;

  private requests = 0;
  private okCount = 0;
  private invalidCount = 0;
  private errorCount = 0;
  private fallbackCount = 0;
  private totalLatencyMs = 0;
  private completed = 0;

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
    this.config = options.config;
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
    const tickRate = options.tickRate ?? 20;
    const computedTtl =
      Math.max(2, Math.round((this.config.intervalMs / (1000 / tickRate)) * 2));
    this.directiveTtlTicks = options.directiveTtlTicks ?? computedTtl;
    if (!Number.isInteger(this.directiveTtlTicks) || this.directiveTtlTicks < 1) {
      throw new Error("TownAIService: directiveTtlTicks must be an integer >= 1");
    }
    const selection = resolveResidentSelection(this.world, this.config.residents);
    this.assignedEids = selection.eids;
    this.unknownEntries = selection.unknown;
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

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  getStats(): TownAIServiceStats {
    return {
      enabled: this.active,
      assigned: this.assignedEids.length,
      requests: this.requests,
      ok: this.okCount,
      invalid: this.invalidCount,
      errors: this.errorCount,
      fallbacks: this.fallbackCount,
      avgLatencyMs: this.completed > 0 ? Math.round(this.totalLatencyMs / this.completed) : 0,
      totalLatencyMs: this.totalLatencyMs,
      completed: this.completed,
    };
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
      ...describeTownAIConfig(this.config),
      assigned: this.assignedEids.length,
      directiveTtlTicks: this.directiveTtlTicks,
      autoSchedule: this.autoSchedule,
    });
    for (const unknown of this.unknownEntries) {
      this.logger.warn("town AI residents entry did not match any resident", {
        worldId: this.worldId,
        entry: unknown,
      });
    }
    if (this.assignedEids.length === 0) {
      this.logger.warn("town AI configured but no residents matched; behavior trees remain active", {
        worldId: this.worldId,
        residents: this.config.residents,
      });
      return;
    }
    if (this.autoSchedule) {
      const handle = this.setIntervalFn(() => {
        try {
          this.poll();
        } catch (err) {
          this.logger.warn("town AI poll failed", {
            worldId: this.worldId,
            error: sanitizeAiError(err, this.config.apiKey),
          });
        }
      }, this.config.intervalMs);
      const unrefable = handle as { unref?: () => void } | null | undefined;
      if (unrefable && typeof unrefable.unref === "function") unrefable.unref();
      this.timerHandle = handle;
    }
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
    const wasRunning = this.active;
    this.active = false;
    this.generation += 1;
    if (this.timerHandle !== undefined) {
      this.clearIntervalFn(this.timerHandle);
      this.timerHandle = undefined;
    }
    const pending = [...this.inFlight.values()];
    for (const entry of pending) {
      entry.controller.abort();
    }
    await Promise.allSettled(pending.map((entry) => entry.promise));
    this.inFlight.clear();
    if (wasRunning) this.syncStatsComponent();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  /**
   * Launch requests for assigned residents up to maxConcurrency, round-robin.
   * Called by the interval timer; tests with autoSchedule=false call it manually.
   */
  poll(): void {
    if (!this.active) return;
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
    const total = this.assignedEids.length;
    let scanned = 0;
    while (this.inFlight.size < this.config.maxConcurrency && scanned < total) {
      const eid = this.assignedEids[this.cursor % total]!;
      this.cursor = (this.cursor + 1) % total;
      scanned += 1;
      if (this.inFlight.has(eid)) continue;
      if (!this.world.hasEntity(eid)) continue;
      if (!this.world.getComponent(eid, ResidentInfo)) continue;
      this.launchRequest(eid);
    }
  }

  private launchRequest(eid: EntityId): void {
    const observation = buildObservation(this.world, eid);
    if (observation === null) return;
    const generation = this.generation;
    const controller = new AbortController();
    this.requests += 1;
    this.syncStatsComponent();
    const promise = this.runRequest(eid, generation, controller, observation);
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
  ): Promise<void> {
    const baseUrl = this.config.baseUrl;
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
      }, this.config.timeoutMs);
    });
    timeoutPromise.catch(() => {});

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-opencode-session": `town-${this.worldId || "default"}-${observation.resident.id || eid}`,
      };
      if (this.config.apiKey !== null) {
        headers.authorization = `Bearer ${this.config.apiKey}`;
      }
      const body = JSON.stringify(buildChatRequestBody(this.config, observation));
      const endpoint = `${baseUrl}/chat/completions`;
      const requestPromise = (async (): Promise<string> => {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`http_${response.status}`);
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
      const residentId = this.world.getComponent(eid, ResidentInfo)?.id ?? String(eid);
      this.recordOutcome(eid, generation, startedAt, "ok", null, {
        residentId,
        action: parsed.decision.action,
      });
    } catch (err) {
      if (generation !== this.generation || !this.active) return;
      const detail = timedOut ? "timeout" : sanitizeAiError(err, this.config.apiKey);
      this.recordOutcome(eid, generation, startedAt, "error", detail);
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
    okMeta?: { residentId: string; action: string },
  ): void {
    if (generation !== this.generation || !this.active) return;
    const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
    this.completed += 1;
    this.totalLatencyMs += latencyMs;
    if (outcome === "ok") {
      this.okCount += 1;
    } else {
      if (outcome === "invalid") this.invalidCount += 1;
      else this.errorCount += 1;
      if (!hasActiveDirective(this.world, eid, this.world.tick)) {
        this.fallbackCount += 1;
      }
    }
    this.syncStatsComponent();
    if (outcome === "ok" && okMeta !== undefined) {
      this.logger.debug("town AI decision applied", {
        worldId: this.worldId,
        residentId: okMeta.residentId,
        action: okMeta.action,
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
      const stats = this.getStats();
      const value: TownAIStatsComponent = {
        enabled: stats.enabled,
        assigned: stats.assigned,
        requests: stats.requests,
        ok: stats.ok,
        invalid: stats.invalid,
        errors: stats.errors,
        fallbacks: stats.fallbacks,
        avgLatencyMs: stats.avgLatencyMs,
      };
      this.world.setComponent(worldEid, TownAIStats, value);
    } catch {
      // World may not have a singleton (defensive; never throw from stats sync).
    }
  }
}
