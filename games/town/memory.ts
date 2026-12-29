/**
 * Deterministic long-term episodic memory for residents (roadmap 1.7).
 *
 * Each resident keeps a bounded plain-JSON list of episodic memories (max 24)
 * recorded from real simulation events (social encounters/conflicts, work,
 * study, meals, favourite places, weather shelter, weddings, births, deaths).
 * Importance decays daily and old low-importance memories are forgotten;
 * repeated similar events consolidate into one entry. Memories feed back into
 * destination scoring, social appraisal and a small daily emotion recall tint.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import {
  ResidentMemory,
  TownStats,
  type EmotionsComponent,
  type MemoryRecord,
  type ResidentMemoryComponent,
} from "./components.js";
import {
  MEMORY_KINDS,
  TOWN_TICKS_PER_DAY,
  type MemoryKind,
} from "./content.js";
import { getWorldEntity, updateTownStats } from "./helpers.js";
import { clamp, hash32, hashString } from "./random.js";

export const MEMORY_MAX_ENTRIES = 24;
export const MEMORY_SUMMARY_MAX_CHARS = 80;
export const MEMORY_DAILY_IMPORTANCE_DECAY = 1;
/** Importance starts decaying once a memory is older than this many days. */
export const MEMORY_DECAY_GRACE_DAYS = 2;
/** Maximum age at which a low-importance memory is dropped outright. */
export const MEMORY_MAX_AGE_DAYS = 45;
export const MEMORY_LOW_IMPORTANCE = 10;
/** Similar events within this window merge into one memory entry. */
export const MEMORY_CONSOLIDATION_TICKS = 2 * TOWN_TICKS_PER_DAY;
export const MEMORY_RECALL_BIAS_DAYS = 30;
export const MEMORY_AI_SUMMARY_LIMIT = 5;
/** Offline social aging is capped to avoid unbounded loops/extrapolation. */
export const OFFLINE_MAX_AGED_DAYS = 120;

const CONSOLIDATABLE_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>([
  "social",
  "conflict",
  "help",
  "work",
  "study",
  "meal",
  "leisure",
  "shelter",
]);

export function emptyResidentMemory(day = 1): ResidentMemoryComponent {
  return { memories: [], lastDecayDay: day };
}

function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);
}

function clampImportance(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return clamp(Math.round(value), 1, 100);
}

function clampValence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clamp(Math.round(value), -100, 100);
}

function normalizeSummary(summary: string | undefined): string | undefined {
  if (summary === undefined) return undefined;
  const cleaned = summary.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.slice(0, MEMORY_SUMMARY_MAX_CHARS);
}

function normalizeIds(ids: readonly string[] | undefined): string[] | undefined {
  if (ids === undefined) return undefined;
  const unique: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0 || id.length > 32) continue;
    if (!unique.includes(id)) unique.push(id);
  }
  if (unique.length === 0) return undefined;
  unique.sort();
  return unique;
}

export interface MemoryInput {
  tick?: number;
  kind: MemoryKind;
  importance: number;
  valence: number;
  placeId?: string;
  residentIds?: readonly string[];
  summary?: string;
}

export function normalizeMemoryRecord(input: MemoryInput, fallbackTick: number): MemoryRecord {
  const record: MemoryRecord = {
    tick: Number.isFinite(input.tick) ? Math.max(0, Math.round(input.tick!)) : Math.max(0, Math.round(fallbackTick)),
    kind: isMemoryKind(input.kind) ? input.kind : "milestone",
    importance: clampImportance(input.importance),
    valence: clampValence(input.valence),
  };
  if (input.placeId !== undefined && input.placeId.length > 0 && input.placeId.length <= 40) {
    record.placeId = input.placeId;
  }
  const ids = normalizeIds(input.residentIds);
  if (ids !== undefined) record.residentIds = ids;
  const summary = normalizeSummary(input.summary);
  if (summary !== undefined) record.summary = summary;
  return record;
}

export function memoryAgeDays(tick: number, nowTick: number): number {
  return Math.max(0, Math.floor((nowTick - tick) / TOWN_TICKS_PER_DAY));
}

function recencyFactor(entry: MemoryRecord, nowTick: number): number {
  const windowTicks = MEMORY_RECALL_BIAS_DAYS * TOWN_TICKS_PER_DAY;
  if (windowTicks <= 0) return 0;
  return clamp(1 - Math.max(0, nowTick - entry.tick) / windowTicks, 0, 1);
}

/** Retention score used for trimming: importance weighted mildly by recency. */
export function memoryRetentionScore(entry: MemoryRecord, nowTick: number): number {
  const recency = 1 - clamp(Math.max(0, nowTick - entry.tick) / (MEMORY_MAX_AGE_DAYS * TOWN_TICKS_PER_DAY), 0, 1);
  return entry.importance * (0.55 + 0.45 * recency);
}

function memoryRecallScore(entry: MemoryRecord, nowTick: number): number {
  return entry.importance * 0.7 + recencyFactor(entry, nowTick) * 30;
}

function sameIdSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || a.length === 0) return b === undefined || b.length === 0;
  if (b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function canConsolidate(a: MemoryRecord, b: MemoryRecord, nowTick: number): boolean {
  if (!CONSOLIDATABLE_KINDS.has(a.kind) || a.kind !== b.kind) return false;
  if (Math.abs(a.tick - b.tick) > MEMORY_CONSOLIDATION_TICKS) return false;
  if ((a.placeId ?? "") !== (b.placeId ?? "")) return false;
  if (!sameIdSet(a.residentIds, b.residentIds)) return false;
  // Never merge a fresh event into a memory that is itself already very old.
  return memoryAgeDays(a.tick, nowTick) <= Math.ceil(MEMORY_CONSOLIDATION_TICKS / TOWN_TICKS_PER_DAY);
}

function mergeMemoryRecords(old: MemoryRecord, incoming: MemoryRecord): MemoryRecord {
  const merged: MemoryRecord = {
    tick: Math.max(old.tick, incoming.tick),
    kind: old.kind,
    importance: clampImportance(Math.min(100, Math.max(old.importance, incoming.importance) + 2)),
    valence: clampValence(Math.round(old.valence * 0.4 + incoming.valence * 0.6)),
  };
  const placeId = incoming.placeId ?? old.placeId;
  if (placeId !== undefined) merged.placeId = placeId;
  const ids = incoming.residentIds ?? old.residentIds;
  if (ids !== undefined) merged.residentIds = ids;
  const summary = incoming.summary ?? old.summary;
  if (summary !== undefined) merged.summary = summary;
  return merged;
}

function trimMemories(
  memories: readonly MemoryRecord[],
  nowTick: number,
  maxEntries: number,
): { kept: MemoryRecord[]; forgotten: number } {
  if (memories.length <= maxEntries) return { kept: memories.slice(), forgotten: 0 };
  const indexed = memories.map((entry, index) => ({ entry, index }));
  indexed.sort((a, b) => {
    const diff = memoryRetentionScore(b.entry, nowTick) - memoryRetentionScore(a.entry, nowTick);
    if (Math.abs(diff) > 1e-9) return diff;
    if (b.entry.tick !== a.entry.tick) return b.entry.tick - a.entry.tick;
    return a.index - b.index;
  });
  const chosen = indexed.slice(0, maxEntries).sort((a, b) => a.index - b.index);
  return {
    kept: chosen.map((item) => item.entry),
    forgotten: memories.length - chosen.length,
  };
}

export interface AddMemoryResult {
  memory: ResidentMemoryComponent;
  changed: boolean;
  added: boolean;
  consolidated: boolean;
  forgotten: number;
}

/**
 * Pure bounded memory insertion: consolidates similar recent events, then
 * evicts the lowest retention-score memories over `maxEntries`.
 */
export function addMemoryToComponent(
  current: ResidentMemoryComponent,
  input: MemoryInput,
  nowTick: number,
  options: { maxEntries?: number; consolidate?: boolean } = {},
): AddMemoryResult {
  const maxEntries = Math.max(1, options.maxEntries ?? MEMORY_MAX_ENTRIES);
  const allowConsolidate = options.consolidate ?? true;
  const incoming = normalizeMemoryRecord(input, nowTick);
  let memories = current.memories.map((entry) => ({ ...entry }));
  let consolidated = false;
  let added = true;
  if (allowConsolidate) {
    for (let i = memories.length - 1; i >= 0; i -= 1) {
      const existing = memories[i]!;
      if (!canConsolidate(existing, incoming, nowTick)) continue;
      memories[i] = mergeMemoryRecords(existing, incoming);
      consolidated = true;
      added = false;
      break;
    }
  }
  if (added) memories.push(incoming);
  let forgotten = 0;
  if (memories.length > maxEntries) {
    const trimmed = trimMemories(memories, nowTick, maxEntries);
    memories = trimmed.kept;
    forgotten = trimmed.forgotten;
  }
  const next: ResidentMemoryComponent = {
    memories,
    lastDecayDay: current.lastDecayDay,
  };
  const changed = added || consolidated;
  return { memory: next, changed, added, consolidated, forgotten };
}

export interface RecordMemoryResult {
  memory: ResidentMemoryComponent;
  added: boolean;
  consolidated: boolean;
  forgotten: number;
}

/**
 * World helper used by simulation hooks to record one episodic memory on a
 * resident entity and update cumulative stats. No-op when the entity/component
 * is missing or the resident is dead.
 */
export function recordResidentMemory(
  world: World,
  eid: EntityId,
  input: MemoryInput,
  options: { maxEntries?: number; consolidate?: boolean; updateStats?: boolean } = {},
): RecordMemoryResult | null {
  if (!world.hasEntity(eid)) return null;
  const current = world.getComponent(eid, ResidentMemory);
  if (current === undefined) return null;
  const result = addMemoryToComponent(current, input, world.tick, options);
  if (result.changed) {
    world.setComponent(eid, ResidentMemory, result.memory);
    if (options.updateStats !== false) {
      const worldEid = getWorldEntity(world);
      const stats = world.getComponent(worldEid, TownStats);
      if (stats !== undefined) {
        updateTownStats(world, {
          memoriesRecorded: stats.memoriesRecorded + 1,
          memoriesForgotten: stats.memoriesForgotten + result.forgotten,
        });
      }
    }
  }
  return {
    memory: result.memory,
    added: result.added,
    consolidated: result.consolidated,
    forgotten: result.forgotten,
  };
}

export interface DecayMemoryResult {
  memory: ResidentMemoryComponent;
  forgotten: number;
  changed: boolean;
}

/**
 * Daily forgetting/consolidation pass for one resident: importance and valence
 * fade with age (after a 2-day grace window), zero-importance/very old
 * low-importance memories drop, and capacity is enforced.
 */
export function decayMemoryComponent(
  current: ResidentMemoryComponent,
  day: number,
  nowTick: number,
): DecayMemoryResult {
  if (day <= current.lastDecayDay) {
    return { memory: current, forgotten: 0, changed: false };
  }
  const kept: MemoryRecord[] = [];
  let forgotten = 0;
  let changed = false;
  const daysPassed = Math.max(1, day - current.lastDecayDay);
  for (const entry of current.memories) {
    const ageDays = memoryAgeDays(entry.tick, nowTick);
    let importance = entry.importance;
    let valence = entry.valence;
    if (ageDays > MEMORY_DECAY_GRACE_DAYS) {
      importance -= MEMORY_DAILY_IMPORTANCE_DECAY * daysPassed;
      if (valence > 0) valence = Math.max(0, valence - daysPassed);
      else if (valence < 0) valence = Math.min(0, valence + daysPassed);
      changed = true;
    }
    if (importance <= 0 || (ageDays >= MEMORY_MAX_AGE_DAYS && importance <= MEMORY_LOW_IMPORTANCE)) {
      forgotten += 1;
      changed = true;
      continue;
    }
    if (importance !== entry.importance || valence !== entry.valence) {
      const { summary: _summary, ...rest } = entry;
      const next: MemoryRecord = { ...rest, importance, valence };
      if (_summary !== undefined) next.summary = _summary;
      kept.push(next);
    } else {
      kept.push(entry);
    }
  }
  let memories = kept;
  if (memories.length > MEMORY_MAX_ENTRIES) {
    const trimmed = trimMemories(memories, nowTick, MEMORY_MAX_ENTRIES);
    memories = trimmed.kept;
    forgotten += trimmed.forgotten;
    changed = true;
  }
  if (!changed && current.lastDecayDay === day) {
    return { memory: current, forgotten: 0, changed: false };
  }
  const memory: ResidentMemoryComponent = { memories, lastDecayDay: day };
  return { memory, forgotten, changed: true };
}

// ---------------------------------------------------------------------------
// Retrieval helpers
// ---------------------------------------------------------------------------

function sortByScore(
  memories: readonly MemoryRecord[],
  score: (entry: MemoryRecord) => number,
): MemoryRecord[] {
  const indexed = memories.map((entry, index) => ({ entry, index, score: score(entry) }));
  indexed.sort((a, b) => b.score - a.score || b.entry.tick - a.entry.tick || a.index - b.index);
  return indexed.map((item) => item.entry);
}

export function recentMemories(
  memory: ResidentMemoryComponent | undefined | null,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  const indexed = memory.memories.map((entry, index) => ({ entry, index }));
  indexed.sort((a, b) => b.entry.tick - a.entry.tick || b.entry.importance - a.entry.importance || a.index - b.index);
  return indexed.slice(0, Math.max(0, limit)).map((item) => item.entry);
}

export function importantMemories(
  memory: ResidentMemoryComponent | undefined | null,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  return sortByScore(memory.memories, (entry) => entry.importance).slice(0, Math.max(0, limit));
}

export function topMemoriesForRecall(
  memory: ResidentMemoryComponent | undefined | null,
  nowTick: number,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  return sortByScore(memory.memories, (entry) => memoryRecallScore(entry, nowTick)).slice(
    0,
    Math.max(0, limit),
  );
}

export function positiveMemories(
  memory: ResidentMemoryComponent | undefined | null,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  return sortByScore(
    memory.memories.filter((entry) => entry.valence > 0),
    (entry) => entry.valence * entry.importance,
  ).slice(0, Math.max(0, limit));
}

export function negativeMemories(
  memory: ResidentMemoryComponent | undefined | null,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  return sortByScore(
    memory.memories.filter((entry) => entry.valence < 0),
    (entry) => -entry.valence * entry.importance,
  ).slice(0, Math.max(0, limit));
}

export function memoriesAboutPlace(
  memory: ResidentMemoryComponent | undefined | null,
  placeId: string,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  return sortByScore(
    memory.memories.filter((entry) => entry.placeId === placeId),
    (entry) => entry.importance,
  ).slice(0, Math.max(0, limit));
}

export function memoriesAboutResident(
  memory: ResidentMemoryComponent | undefined | null,
  residentId: string,
  limit = MEMORY_AI_SUMMARY_LIMIT,
): MemoryRecord[] {
  if (memory === undefined || memory === null) return [];
  return sortByScore(
    memory.memories.filter((entry) => entry.residentIds?.includes(residentId) === true),
    (entry) => entry.importance,
  ).slice(0, Math.max(0, limit));
}

/** Weighted valence bias for a place in [-1, 1] (drives destination scoring). */
export function memoryPlaceBias(
  memory: ResidentMemoryComponent | undefined | null,
  placeId: string,
  nowTick: number,
): number {
  if (memory === undefined || memory === null) return 0;
  let sum = 0;
  for (const entry of memory.memories) {
    if (entry.placeId !== placeId) continue;
    const recency = recencyFactor(entry, nowTick);
    const weight = (entry.importance / 100) * (0.35 + 0.65 * recency);
    sum += (entry.valence / 100) * weight;
  }
  return clamp(sum * 1.6, -1, 1);
}

export function memoryPlaceBiasMap(
  memory: ResidentMemoryComponent | undefined | null,
  nowTick: number,
): Map<string, number> {
  const map = new Map<string, number>();
  if (memory === undefined || memory === null) return map;
  for (const entry of memory.memories) {
    if (entry.placeId === undefined) continue;
    const recency = recencyFactor(entry, nowTick);
    const weight = (entry.importance / 100) * (0.35 + 0.65 * recency);
    map.set(entry.placeId, (map.get(entry.placeId) ?? 0) + (entry.valence / 100) * weight);
  }
  for (const [placeId, value] of map) map.set(placeId, clamp(value * 1.6, -1, 1));
  return map;
}

/** Weighted valence bias for another resident in [-1, 1] (social appraisal). */
export function memoryPersonBias(
  memory: ResidentMemoryComponent | undefined | null,
  residentId: string,
  nowTick: number,
): number {
  if (memory === undefined || memory === null) return 0;
  let sum = 0;
  for (const entry of memory.memories) {
    if (entry.residentIds?.includes(residentId) !== true) continue;
    const recency = recencyFactor(entry, nowTick);
    const weight = (entry.importance / 100) * (0.35 + 0.65 * recency);
    sum += (entry.valence / 100) * weight;
  }
  return clamp(sum * 1.6, -1, 1);
}

/**
 * Small daily emotional after-effect of recalling salient memories.
 * Bounded to +/-2 per axis; major recent losses/conflicts also add a little.
 */
export function memoryEmotionDelta(
  memory: ResidentMemoryComponent | undefined | null,
  nowTick: number,
): Partial<EmotionsComponent> {
  if (memory === undefined || memory === null || memory.memories.length === 0) return {};
  const top = topMemoriesForRecall(memory, nowTick, 3);
  let weighted = 0;
  let hasRecentConflict = false;
  let hasRecentDeath = false;
  for (const entry of top) {
    const weight = (entry.importance / 100) * (0.5 + 0.5 * recencyFactor(entry, nowTick));
    weighted += (entry.valence / 100) * weight;
    const ageDays = memoryAgeDays(entry.tick, nowTick);
    if (ageDays <= 2 && entry.kind === "conflict") hasRecentConflict = true;
    if (ageDays <= 2 && entry.kind === "death") hasRecentDeath = true;
  }
  const delta: Partial<EmotionsComponent> = {};
  if (weighted >= 0.25) delta.joy = clamp(Math.round(weighted * 3), 1, 2);
  else if (weighted <= -0.25) delta.sadness = clamp(Math.round(-weighted * 3), 1, 2);
  if (hasRecentConflict) delta.anger = clamp((delta.anger ?? 0) + 1, 0, 2);
  if (hasRecentDeath) delta.sadness = clamp((delta.sadness ?? 0) + 1, 0, 2);
  return delta;
}

/** Compact one-line summary for AI observations / traces / future dashboard. */
export function memorySummaryLine(entry: MemoryRecord): string {
  const day = Math.floor(entry.tick / TOWN_TICKS_PER_DAY) + 1;
  const bits: string[] = [`d${day}`, entry.kind];
  if (entry.placeId !== undefined) bits.push(`@${entry.placeId}`);
  if (entry.residentIds !== undefined && entry.residentIds.length > 0) {
    bits.push(`with ${entry.residentIds.join(",")}`);
  }
  bits.push(`(imp ${entry.importance}, ${entry.valence >= 0 ? "+" : ""}${entry.valence})`);
  if (entry.summary !== undefined) bits.push(entry.summary);
  const line = bits.join(" ");
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

// ---------------------------------------------------------------------------
// Offline aging (deterministic, bounded, no events/stats)
// ---------------------------------------------------------------------------

export function offlineAgeMemory(
  current: ResidentMemoryComponent,
  toTick: number,
  day: number,
  elapsedDays: number,
): ResidentMemoryComponent {
  const days = Math.max(0, Math.min(OFFLINE_MAX_AGED_DAYS, Math.floor(elapsedDays)));
  if (days <= 0) return current;
  const kept: MemoryRecord[] = [];
  for (const entry of current.memories) {
    const ageDays = memoryAgeDays(entry.tick, toTick);
    const decayDays = Math.max(0, Math.min(days, ageDays - MEMORY_DECAY_GRACE_DAYS));
    if (decayDays <= 0) {
      kept.push(entry);
      continue;
    }
    let importance = entry.importance - decayDays * MEMORY_DAILY_IMPORTANCE_DECAY;
    let valence = entry.valence;
    if (valence > 0) valence = Math.max(0, valence - decayDays);
    else if (valence < 0) valence = Math.min(0, valence + decayDays);
    if (importance <= 0 || (ageDays >= MEMORY_MAX_AGE_DAYS && importance <= MEMORY_LOW_IMPORTANCE)) {
      continue;
    }
    const { summary: _summary, ...rest } = entry;
    const next: MemoryRecord = { ...rest, importance, valence };
    if (_summary !== undefined) next.summary = _summary;
    kept.push(next);
  }
  const trimmed = trimMemories(kept, toTick, MEMORY_MAX_ENTRIES);
  let memories = trimmed.kept;
  // One compact offline reflection memory keeps continuity without replaying
  // per-day events; repeated offline jumps consolidate it.
  const reflection: MemoryInput = {
    tick: toTick,
    kind: "milestone",
    importance: 12,
    valence: 0,
    summary: `resumed after ${days} day${days === 1 ? "" : "s"} away`,
  };
  const added = addMemoryToComponent(
    { memories, lastDecayDay: day },
    reflection,
    toTick,
    { consolidate: false },
  );
  memories = added.memory.memories;
  return { memories, lastDecayDay: day };
}

/** Deterministic jitter helper shared by memory/social event hooks if needed. */
export function memoryJitter(seed: number, tick: number, a: string, b: string, salt: number): number {
  return hash32(seed, tick, hashString(a), hashString(b), salt) / 4294967296;
}
