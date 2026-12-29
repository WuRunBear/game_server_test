/**
 * Deterministic resident relationships (roadmap 1.7).
 *
 * `ResidentRelationships` stores a bounded directed map of known residents
 * (max 24 edges) with familiarity/trust/affection/conflict scores in 0..100.
 * Initial edges come from static `ResidentPreferences.friends`, family,
 * housemates and co-workers; encounters, shared meals, co-working, helping,
 * conflicts and life events update them deterministically; daily decay fades
 * idle ties and prunes forgotten acquaintances. Derived classifications
 * (`stranger`/`acquaintance`/`friend`/`close_friend`/`rival`) drive behavior.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import {
  ResidentPreferences,
  ResidentRelationships,
  TownStats,
  type EmotionsComponent,
  type RelationshipEdge,
  type ResidentFamilyComponent,
  type ResidentInfoComponent,
  type ResidentPreferencesComponent,
  type ResidentRelationshipsComponent,
} from "./components.js";
import {
  RELATIONSHIP_KINDS,
  TOWN_TICKS_PER_DAY,
  type RelationshipKind,
  type ResidentRole,
} from "./content.js";
import { isWorkerRole } from "./human-lifecycle.js";
import { getWorldEntity, updateTownStats } from "./helpers.js";
import { clamp, hash32, hashString } from "./random.js";

export const RELATIONSHIP_MAX_EDGES = 24;
export const RELATIONSHIP_FRIEND_AFFECTION = 55;
export const RELATIONSHIP_FRIEND_TRUST = 40;
export const RELATIONSHIP_CLOSE_AFFECTION = 70;
export const RELATIONSHIP_CLOSE_TRUST = 55;
export const RELATIONSHIP_RIVAL_CONFLICT = 35;
export const RELATIONSHIP_ACQUAINTANCE_FAMILIARITY = 15;
export const RELATIONSHIP_DECAY_GRACE_DAYS = 2;
export const RELATIONSHIP_PRUNE_FAMILIARITY = 8;
export const RELATIONSHIP_PRUNE_AFFECTION = 15;
export const RELATIONSHIP_PRUNE_TRUST = 15;
export const RELATIONSHIP_PRUNE_MIN_IDLE_DAYS = 14;
export const RELATIONSHIP_ACQUAINTANCE_IDLE_DAYS = 2;
export const RELATIONSHIP_FRIEND_IDLE_DAYS = 3;
export const RELATIONSHIP_TRUST_IDLE_DAYS = 4;
export const OFFLINE_MAX_RELATIONSHIP_DAYS = 120;

export const INITIAL_FRIEND_STRENGTHS = {
  familiarity: 48,
  trust: 48,
  affection: 60,
  conflict: 0,
} as const;
export const INITIAL_SPOUSE_STRENGTHS = {
  familiarity: 70,
  trust: 65,
  affection: 75,
  conflict: 0,
} as const;
export const INITIAL_FAMILY_STRENGTHS = {
  familiarity: 60,
  trust: 55,
  affection: 65,
  conflict: 0,
} as const;
export const INITIAL_HOUSEMATE_STRENGTHS = {
  familiarity: 32,
  trust: 30,
  affection: 32,
  conflict: 0,
} as const;
export const INITIAL_COLLEAGUE_STRENGTHS = {
  familiarity: 24,
  trust: 24,
  affection: 18,
  conflict: 0,
} as const;
export const NEWBORN_PARENT_STRENGTHS = {
  familiarity: 55,
  trust: 55,
  affection: 70,
  conflict: 0,
} as const;
export const NEWBORN_SIBLING_STRENGTHS = {
  familiarity: 40,
  trust: 40,
  affection: 50,
  conflict: 0,
} as const;
export const NEWBORN_HOUSEMATE_STRENGTHS = {
  familiarity: 25,
  trust: 25,
  affection: 28,
  conflict: 0,
} as const;
export const SPOUSE_BOND_STRENGTHS = {
  familiarity: 75,
  trust: 70,
  affection: 80,
  conflict: 5,
} as const;

export function emptyResidentRelationships(day = 1): ResidentRelationshipsComponent {
  return { edges: [], lastDecayDay: day };
}

function clampScore(value: number): number {
  return clamp(Math.round(value), 0, 100);
}

function normalizeEdgeValues(edge: RelationshipEdge): RelationshipEdge {
  return {
    id: edge.id,
    familiarity: clampScore(edge.familiarity),
    trust: clampScore(edge.trust),
    affection: clampScore(edge.affection),
    conflict: clampScore(edge.conflict),
    lastContactDay: Math.max(0, Math.round(edge.lastContactDay)),
  };
}

export function classifyRelationship(edge: RelationshipEdge): RelationshipKind {
  if (edge.conflict >= RELATIONSHIP_RIVAL_CONFLICT) return "rival";
  if (
    edge.affection >= RELATIONSHIP_CLOSE_AFFECTION &&
    edge.trust >= RELATIONSHIP_CLOSE_TRUST &&
    edge.conflict < 25
  ) {
    return "close_friend";
  }
  if (
    edge.affection >= RELATIONSHIP_FRIEND_AFFECTION &&
    edge.trust >= RELATIONSHIP_FRIEND_TRUST &&
    edge.conflict < RELATIONSHIP_RIVAL_CONFLICT
  ) {
    return "friend";
  }
  if (edge.familiarity >= RELATIONSHIP_ACQUAINTANCE_FAMILIARITY) return "acquaintance";
  return "stranger";
}

export function isFriendKind(kind: RelationshipKind): boolean {
  return kind === "friend" || kind === "close_friend";
}

export function isCloseFriendKind(kind: RelationshipKind): boolean {
  return kind === "close_friend";
}

export function getRelationshipEdge(
  relationships: ResidentRelationshipsComponent | undefined | null,
  otherId: string,
): RelationshipEdge | undefined {
  if (relationships === undefined || relationships === null) return undefined;
  for (const edge of relationships.edges) {
    if (edge.id === otherId) return edge;
  }
  return undefined;
}

function edgeRetentionScore(edge: RelationshipEdge): number {
  return (
    edge.familiarity * 0.3 +
    edge.trust * 0.35 +
    edge.affection * 0.35 -
    edge.conflict * 0.25
  );
}

function trimEdges(
  edges: readonly RelationshipEdge[],
  maxEdges: number,
): { kept: RelationshipEdge[]; evicted: number } {
  if (edges.length <= maxEdges) return { kept: edges.slice(), evicted: 0 };
  const indexed = edges.map((edge, index) => ({ edge, index, score: edgeRetentionScore(edge) }));
  indexed.sort((a, b) => b.score - a.score || b.edge.familiarity - a.edge.familiarity || a.index - b.index);
  const kept = indexed.slice(0, maxEdges).sort((a, b) => a.index - b.index);
  return { kept: kept.map((item) => item.edge), evicted: edges.length - kept.length };
}

/** Merge one edge into a component by taking max scores (except conflict min). */
function mergeStrongest(
  current: RelationshipEdge | undefined,
  id: string,
  strengths: {
    familiarity?: number;
    trust?: number;
    affection?: number;
    conflict?: number;
  },
  day: number,
): RelationshipEdge {
  return normalizeEdgeValues({
    id,
    familiarity: Math.max(current?.familiarity ?? 0, strengths.familiarity ?? 0),
    trust: Math.max(current?.trust ?? 0, strengths.trust ?? 0),
    affection: Math.max(current?.affection ?? 0, strengths.affection ?? 0),
    conflict:
      current === undefined
        ? (strengths.conflict ?? 0)
        : Math.min(current.conflict, strengths.conflict ?? current.conflict),
    lastContactDay: Math.max(current?.lastContactDay ?? day, day),
  });
}

export interface RelationshipRosterEntry {
  id: string;
  household: number;
  workplaceId: string | null;
  role: ResidentRole;
}

export interface InitialRelationshipParams {
  info: Pick<ResidentInfoComponent, "id" | "workplaceId" | "household" | "role">;
  prefs?: Pick<ResidentPreferencesComponent, "friends"> | null;
  family?: Pick<ResidentFamilyComponent, "spouseId" | "parentIds" | "childrenIds"> | null;
  roster: readonly RelationshipRosterEntry[];
  day?: number;
  maxEdges?: number;
}

/**
 * Build initial bounded relationship edges from static friends, family,
 * housemates and up to 4 co-workers. Deterministic; no self edges.
 */
export function buildInitialRelationships(params: InitialRelationshipParams): ResidentRelationshipsComponent {
  const { info, prefs, family, roster } = params;
  const day = params.day ?? 1;
  const maxEdges = params.maxEdges ?? RELATIONSHIP_MAX_EDGES;
  const byId = new Map<string, RelationshipEdge>();
  const rosterById = new Map<string, RelationshipRosterEntry>();
  for (const entry of roster) rosterById.set(entry.id, entry);
  const merge = (
    targetId: string,
    strengths: { familiarity: number; trust: number; affection: number; conflict: number },
  ): void => {
    if (targetId === info.id || !rosterById.has(targetId)) return;
    byId.set(targetId, mergeStrongest(byId.get(targetId), targetId, strengths, day));
  };
  if (prefs !== undefined && prefs !== null) {
    for (const friendId of prefs.friends) merge(friendId, INITIAL_FRIEND_STRENGTHS);
  }
  if (family !== undefined && family !== null) {
    if (family.spouseId !== null) merge(family.spouseId, INITIAL_SPOUSE_STRENGTHS);
    for (const id of family.parentIds) merge(id, INITIAL_FAMILY_STRENGTHS);
    for (const id of family.childrenIds) merge(id, INITIAL_FAMILY_STRENGTHS);
  }
  const colleagues: string[] = [];
  for (const other of roster) {
    if (other.id === info.id) continue;
    if (other.household === info.household) merge(other.id, INITIAL_HOUSEMATE_STRENGTHS);
    if (
      info.workplaceId !== null &&
      other.workplaceId === info.workplaceId &&
      isWorkerRole(info.role) &&
      isWorkerRole(other.role)
    ) {
      colleagues.push(other.id);
    }
  }
  colleagues.sort();
  for (const colleagueId of colleagues.slice(0, 4)) {
    merge(colleagueId, INITIAL_COLLEAGUE_STRENGTHS);
  }
  const edges = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const trimmed = trimEdges(edges, maxEdges);
  return { edges: trimmed.kept, lastDecayDay: day };
}

/** Build newborn initial edges from parents/siblings/housemates. */
export function buildNewbornRelationships(params: {
  id: string;
  parentIds: readonly (string | null | undefined)[];
  siblingIds: readonly string[];
  housemateIds: readonly string[];
  day: number;
  maxEdges?: number;
}): ResidentRelationshipsComponent {
  const day = params.day;
  const byId = new Map<string, RelationshipEdge>();
  const merge = (
    targetId: string | null | undefined,
    strengths: { familiarity: number; trust: number; affection: number; conflict: number },
  ): void => {
    if (targetId === null || targetId === undefined || targetId.length === 0 || targetId === params.id) return;
    byId.set(targetId, mergeStrongest(byId.get(targetId), targetId, strengths, day));
  };
  for (const parentId of params.parentIds) merge(parentId, NEWBORN_PARENT_STRENGTHS);
  for (const siblingId of params.siblingIds) merge(siblingId, NEWBORN_SIBLING_STRENGTHS);
  for (const housemateId of params.housemateIds) merge(housemateId, NEWBORN_HOUSEMATE_STRENGTHS);
  const edges = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const trimmed = trimEdges(edges, params.maxEdges ?? RELATIONSHIP_MAX_EDGES);
  return { edges: trimmed.kept, lastDecayDay: day };
}

export interface RelationshipDelta {
  familiarity?: number;
  trust?: number;
  affection?: number;
  conflict?: number;
}

export interface PureEdgeUpdateResult {
  relationships: ResidentRelationshipsComponent;
  previousKind: RelationshipKind;
  newKind: RelationshipKind;
  formed: boolean;
  evicted: number;
  changed: boolean;
}

/**
 * Pure additive edge update (clamped 0..100, lastContactDay = day). Creates an
 * edge when missing and trims over capacity by weakest retention score.
 */
export function applyRelationshipDelta(
  current: ResidentRelationshipsComponent,
  otherId: string,
  delta: RelationshipDelta,
  day: number,
  maxEdges = RELATIONSHIP_MAX_EDGES,
): PureEdgeUpdateResult {
  const index = current.edges.findIndex((edge) => edge.id === otherId);
  const existing = index >= 0 ? current.edges[index] : undefined;
  const before: RelationshipEdge = existing ?? {
    id: otherId,
    familiarity: 0,
    trust: 0,
    affection: 0,
    conflict: 0,
    lastContactDay: day,
  };
  const previousKind = classifyRelationship(before);
  const nextEdge = normalizeEdgeValues({
    id: otherId,
    familiarity: before.familiarity + (delta.familiarity ?? 0),
    trust: before.trust + (delta.trust ?? 0),
    affection: before.affection + (delta.affection ?? 0),
    conflict: before.conflict + (delta.conflict ?? 0),
    lastContactDay: Math.max(before.lastContactDay, day),
  });
  const newKind = classifyRelationship(nextEdge);
  const edges = current.edges.map((edge) => ({ ...edge }));
  if (index >= 0) edges[index] = nextEdge;
  else edges.push(nextEdge);
  const trimmed = trimEdges(edges, maxEdges);
  const next: ResidentRelationshipsComponent = {
    edges: trimmed.kept,
    lastDecayDay: current.lastDecayDay,
  };
  return {
    relationships: next,
    previousKind,
    newKind,
    formed: index < 0,
    evicted: trimmed.evicted,
    changed: true,
  };
}

export interface RelationshipUpdateOutcome extends PureEdgeUpdateResult {
  becameFriend: boolean;
  becameRival: boolean;
}

/** World helper: apply additive relationship deltas and update stats. */
export function updateResidentRelationship(
  world: World,
  eid: EntityId,
  otherId: string,
  delta: RelationshipDelta,
  day: number,
  options: { updateStats?: boolean; maxEdges?: number } = {},
): RelationshipUpdateOutcome | null {
  if (!world.hasEntity(eid)) return null;
  const current = world.getComponent(eid, ResidentRelationships);
  if (current === undefined) return null;
  const result = applyRelationshipDelta(
    current,
    otherId,
    delta,
    day,
    options.maxEdges ?? RELATIONSHIP_MAX_EDGES,
  );
  world.setComponent(eid, ResidentRelationships, result.relationships);
  const becameFriend = !isFriendKind(result.previousKind) && isFriendKind(result.newKind);
  const becameRival = result.previousKind !== "rival" && result.newKind === "rival";
  if (options.updateStats !== false) {
    const worldEid = getWorldEntity(world);
    const stats = world.getComponent(worldEid, TownStats);
    if (stats !== undefined) {
      const patch: Partial<typeof stats> = {};
      if (result.formed) patch.relationshipEdgesFormed = stats.relationshipEdgesFormed + 1;
      if (result.evicted > 0) {
        patch.relationshipEdgesPruned = stats.relationshipEdgesPruned + result.evicted;
      }
      if (becameFriend) patch.friendshipsFormed = stats.friendshipsFormed + 1;
      if (Object.keys(patch).length > 0) updateTownStats(world, patch);
    }
  }
  return { ...result, becameFriend, becameRival };
}

/** World helper: raise edge strength to at least the given minima (family/hooks). */
export function raiseResidentRelationship(
  world: World,
  eid: EntityId,
  otherId: string,
  strengths: { familiarity?: number; trust?: number; affection?: number; conflict?: number },
  day: number,
  options: { updateStats?: boolean; maxEdges?: number } = {},
): RelationshipUpdateOutcome | null {
  if (!world.hasEntity(eid)) return null;
  const current = world.getComponent(eid, ResidentRelationships);
  if (current === undefined) return null;
  const existing = getRelationshipEdge(current, otherId);
  const before: RelationshipEdge = existing ?? {
    id: otherId,
    familiarity: 0,
    trust: 0,
    affection: 0,
    conflict: 0,
    lastContactDay: day,
  };
  const target: RelationshipEdge = normalizeEdgeValues({
    id: otherId,
    familiarity: Math.max(before.familiarity, strengths.familiarity ?? before.familiarity),
    trust: Math.max(before.trust, strengths.trust ?? before.trust),
    affection: Math.max(before.affection, strengths.affection ?? before.affection),
    conflict:
      strengths.conflict !== undefined
        ? Math.min(before.conflict, strengths.conflict)
        : before.conflict,
    lastContactDay: Math.max(before.lastContactDay, day),
  });
  const delta: RelationshipDelta = {
    familiarity: target.familiarity - before.familiarity,
    trust: target.trust - before.trust,
    affection: target.affection - before.affection,
    conflict: target.conflict - before.conflict,
  };
  const outcome = updateResidentRelationship(world, eid, otherId, delta, day, options);
  if (outcome === null) return null;
  // Raise is not a social contact if nothing changed; keep kind transition info.
  return outcome;
}

/** Remove one edge (death cleanup). */
export function removeRelationshipEdge(
  current: ResidentRelationshipsComponent,
  otherId: string,
): { relationships: ResidentRelationshipsComponent; removed: boolean } {
  const nextEdges = current.edges.filter((edge) => edge.id !== otherId);
  if (nextEdges.length === current.edges.length) {
    return { relationships: current, removed: false };
  }
  return {
    relationships: { edges: nextEdges, lastDecayDay: current.lastDecayDay },
    removed: true,
  };
}

/** World helper: prune an edge to a dead resident and count it as pruned. */
export function removeDeadRelationship(
  world: World,
  eid: EntityId,
  deadId: string,
  options: { updateStats?: boolean } = {},
): boolean {
  const current = world.getComponent(eid, ResidentRelationships);
  if (current === undefined) return false;
  const result = removeRelationshipEdge(current, deadId);
  if (!result.removed) return false;
  world.setComponent(eid, ResidentRelationships, result.relationships);
  if (options.updateStats !== false) {
    const worldEid = getWorldEntity(world);
    const stats = world.getComponent(worldEid, TownStats);
    if (stats !== undefined) {
      updateTownStats(world, {
        relationshipEdgesPruned: stats.relationshipEdgesPruned + 1,
      });
    }
  }
  return true;
}

export interface DecayRelationshipsResult {
  relationships: ResidentRelationshipsComponent;
  pruned: number;
  changed: boolean;
}

/**
 * Daily decay for one resident: conflict fades 1/day; idle familiarity/
 * affection/trust decay 1/day after their grace windows; weak long-idle
 * acquaintances are pruned. Deterministic day-based arithmetic.
 */
export function decayRelationshipsComponent(
  current: ResidentRelationshipsComponent,
  day: number,
): DecayRelationshipsResult {
  if (day <= current.lastDecayDay) {
    return { relationships: current, pruned: 0, changed: false };
  }
  const kept: RelationshipEdge[] = [];
  let pruned = 0;
  let changed = false;
  for (const edge of current.edges) {
    const idleDays = Math.max(0, day - edge.lastContactDay);
    let familiarity = edge.familiarity;
    let trust = edge.trust;
    let affection = edge.affection;
    let conflict = edge.conflict;
    if (conflict > 0 && idleDays % 2 === 0) conflict -= 1;
    if (
      idleDays >= RELATIONSHIP_DECAY_GRACE_DAYS &&
      (idleDays - RELATIONSHIP_DECAY_GRACE_DAYS) % 2 === 0
    ) {
      familiarity -= 1;
    }
    if (
      idleDays >= RELATIONSHIP_FRIEND_IDLE_DAYS &&
      (idleDays - RELATIONSHIP_FRIEND_IDLE_DAYS) % 3 === 0
    ) {
      affection -= 1;
    }
    if (
      idleDays >= RELATIONSHIP_TRUST_IDLE_DAYS &&
      (idleDays - RELATIONSHIP_TRUST_IDLE_DAYS) % 4 === 0
    ) {
      trust -= 1;
    }
    familiarity = Math.max(0, familiarity);
    trust = Math.max(0, trust);
    affection = Math.max(0, affection);
    conflict = Math.max(0, conflict);
    const shouldPrune =
      conflict === 0 &&
      ((idleDays >= RELATIONSHIP_PRUNE_MIN_IDLE_DAYS &&
        familiarity <= RELATIONSHIP_PRUNE_FAMILIARITY &&
        affection <= RELATIONSHIP_PRUNE_AFFECTION &&
        trust <= RELATIONSHIP_PRUNE_TRUST) ||
        (familiarity <= 1 && affection <= 5 && trust <= 5));
    if (shouldPrune) {
      pruned += 1;
      changed = true;
      continue;
    }
    if (
      familiarity !== edge.familiarity ||
      trust !== edge.trust ||
      affection !== edge.affection ||
      conflict !== edge.conflict
    ) {
      changed = true;
      kept.push({
        id: edge.id,
        familiarity,
        trust,
        affection,
        conflict,
        lastContactDay: edge.lastContactDay,
      });
    } else {
      kept.push(edge);
    }
  }
  return {
    relationships: { edges: kept, lastDecayDay: day },
    pruned,
    changed: true,
  };
}

/** Offline bounded relationship aging: loops at most 120 simulated days. */
export function offlineAgeRelationships(
  current: ResidentRelationshipsComponent,
  toDay: number,
  elapsedDays: number,
): { relationships: ResidentRelationshipsComponent; pruned: number } {
  const days = Math.max(0, Math.min(OFFLINE_MAX_RELATIONSHIP_DAYS, Math.floor(elapsedDays)));
  if (days <= 0) return { relationships: current, pruned: 0 };
  let rel = current;
  let pruned = 0;
  const startDay = current.lastDecayDay + 1;
  for (let i = 0; i < days; i += 1) {
    const day = startDay + i;
    const result = decayRelationshipsComponent(rel, day);
    rel = result.relationships;
    pruned += result.pruned;
    if (rel.edges.length === 0 && i < days - 1) {
      rel = { edges: rel.edges, lastDecayDay: toDay };
      break;
    }
  }
  if (rel.lastDecayDay !== toDay) rel = { edges: rel.edges, lastDecayDay: toDay };
  return { relationships: rel, pruned };
}

/** Remove edges whose resident id is no longer alive (safety sweep). */
export function cleanupDeadEdges(
  current: ResidentRelationshipsComponent,
  livingIds: ReadonlySet<string>,
): { relationships: ResidentRelationshipsComponent; pruned: number } {
  const kept: RelationshipEdge[] = [];
  let pruned = 0;
  for (const edge of current.edges) {
    if (livingIds.has(edge.id)) kept.push(edge);
    else pruned += 1;
  }
  if (pruned === 0) return { relationships: current, pruned: 0 };
  return { relationships: { edges: kept, lastDecayDay: current.lastDecayDay }, pruned };
}

// ---------------------------------------------------------------------------
// Dynamic friend/rival helpers
// ---------------------------------------------------------------------------

function friendScore(edge: RelationshipEdge): number {
  return edge.affection * 0.5 + edge.trust * 0.3 + edge.familiarity * 0.2 - edge.conflict * 0.6;
}

/** Dynamic friend ids (friend/close_friend), ranked; falls back to prefs.friends. */
export function dynamicFriendIds(
  relationships: ResidentRelationshipsComponent | undefined | null,
  prefs: Pick<ResidentPreferencesComponent, "friends"> | undefined | null,
  limit = 4,
): string[] {
  const out: string[] = [];
  if (relationships !== undefined && relationships !== null && relationships.edges.length > 0) {
    const friends = relationships.edges.filter((edge) => isFriendKind(classifyRelationship(edge)));
    friends.sort((a, b) => friendScore(b) - friendScore(a) || (a.id < b.id ? -1 : 1));
    for (const edge of friends) {
      if (out.length >= limit) break;
      out.push(edge.id);
    }
  }
  if (out.length === 0 && prefs !== undefined && prefs !== null) {
    for (const id of prefs.friends) {
      if (out.length >= limit) break;
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

export function closeFriendIds(
  relationships: ResidentRelationshipsComponent | undefined | null,
  limit = 4,
): string[] {
  if (relationships === undefined || relationships === null) return [];
  const friends = relationships.edges.filter((edge) => classifyRelationship(edge) === "close_friend");
  friends.sort((a, b) => friendScore(b) - friendScore(a) || (a.id < b.id ? -1 : 1));
  return friends.slice(0, Math.max(0, limit)).map((edge) => edge.id);
}

export function rivalIds(
  relationships: ResidentRelationshipsComponent | undefined | null,
  limit = 4,
): string[] {
  if (relationships === undefined || relationships === null) return [];
  const rivals = relationships.edges.filter((edge) => classifyRelationship(edge) === "rival");
  rivals.sort((a, b) => b.conflict - a.conflict || (a.id < b.id ? -1 : 1));
  return rivals.slice(0, Math.max(0, limit)).map((edge) => edge.id);
}

export function isDynamicFriendOf(
  relationships: ResidentRelationshipsComponent | undefined | null,
  prefs: Pick<ResidentPreferencesComponent, "friends"> | undefined | null,
  otherId: string,
): boolean {
  if (relationships !== undefined && relationships !== null && relationships.edges.length > 0) {
    const edge = getRelationshipEdge(relationships, otherId);
    if (edge !== undefined) return isFriendKind(classifyRelationship(edge));
    return false;
  }
  return prefs?.friends.includes(otherId) ?? false;
}

export function isRivalOf(
  relationships: ResidentRelationshipsComponent | undefined | null,
  otherId: string,
): boolean {
  const edge = getRelationshipEdge(relationships, otherId);
  return edge !== undefined && classifyRelationship(edge) === "rival";
}

export interface RelationshipSummaryRow {
  id: string;
  kind: RelationshipKind;
  familiarity: number;
  trust: number;
  affection: number;
  conflict: number;
}

export interface RelationshipSummary {
  edges: number;
  friends: string[];
  closeFriends: string[];
  rivals: string[];
  top: RelationshipSummaryRow[];
}

export function summarizeRelationships(
  relationships: ResidentRelationshipsComponent | undefined | null,
  prefs?: Pick<ResidentPreferencesComponent, "friends"> | undefined | null,
  limit = 5,
): RelationshipSummary {
  if (relationships === undefined || relationships === null) {
    const friends = prefs !== undefined && prefs !== null ? prefs.friends.slice(0, limit) : [];
    return { edges: 0, friends, closeFriends: [], rivals: [], top: [] };
  }
  const sorted = relationships.edges.slice().sort((a, b) => {
    const kindRank = (kind: RelationshipKind): number =>
      kind === "close_friend" ? 4 : kind === "friend" ? 3 : kind === "acquaintance" ? 2 : kind === "rival" ? 1 : 0;
    const diff = friendScore(b) - friendScore(a);
    if (Math.abs(diff) > 1e-9) return diff;
    return kindRank(classifyRelationship(b)) - kindRank(classifyRelationship(a)) || (a.id < b.id ? -1 : 1);
  });
  return {
    edges: relationships.edges.length,
    friends: dynamicFriendIds(relationships, prefs, limit),
    closeFriends: closeFriendIds(relationships, limit),
    rivals: rivalIds(relationships, limit),
    top: sorted.slice(0, Math.max(0, limit)).map((edge) => ({
      id: edge.id,
      kind: classifyRelationship(edge),
      familiarity: edge.familiarity,
      trust: edge.trust,
      affection: edge.affection,
      conflict: edge.conflict,
    })),
  };
}

// ---------------------------------------------------------------------------
// Deterministic social encounter appraisal
// ---------------------------------------------------------------------------

export interface SocialEncounterActor {
  id: string;
  trait: string;
  sociability: number;
  socialSkill: number;
  careSkill: number;
  emotions: EmotionsComponent;
  memoryPersonBias: number;
}

export interface SocialEncounterInput {
  seed: number;
  tick: number;
  a: SocialEncounterActor;
  b: SocialEncounterActor;
  edgeAtoB?: RelationshipEdge;
  edgeBtoA?: RelationshipEdge;
}

export interface SocialEncounterOutcome {
  quality: number;
  conflict: boolean;
  help: boolean;
  memoryKind: "social" | "conflict" | "help";
  valence: number;
  importance: number;
  deltas: {
    familiarity: number;
    trust: number;
    affection: number;
    conflict: number;
  };
}

function edgeBias(edge: RelationshipEdge | undefined): number {
  if (edge === undefined) return 0;
  return (
    ((edge.affection - 35) / 65) * 0.25 +
    ((edge.trust - 30) / 70) * 0.15 -
    (edge.conflict / 100) * 0.9 +
    ((edge.familiarity - 40) / 60) * 0.05
  );
}

function moodScore(emotions: EmotionsComponent): number {
  return (
    (emotions.joy * 0.7 -
      emotions.anger * 0.85 -
      emotions.sadness * 0.5 -
      emotions.fear * 0.25 -
      emotions.disgust * 0.35) /
    100
  );
}

/**
 * Deterministic social encounter appraisal: relationship affinity (both
 * directions), social skill, mood, trait/sociability compatibility, memory of
 * the partner and hash jitter produce a quality in [-1, 1] plus conflict/help
 * classification and relationship deltas/memory parameters.
 */
export function evaluateSocialEncounter(input: SocialEncounterInput): SocialEncounterOutcome {
  const { a, b, seed, tick } = input;
  const jitter =
    ((hash32(seed, tick, hashString(a.id), hashString(b.id), 0x50c) % 1000) / 1000) * 0.24 - 0.12;
  const affinity = (edgeBias(input.edgeAtoB) + edgeBias(input.edgeBtoA)) / 2;
  const skill = ((a.socialSkill + b.socialSkill) / 200) * 0.35;
  const mood = ((moodScore(a.emotions) + moodScore(b.emotions)) / 2) * 0.25;
  let compatibility = 0;
  if (a.trait === b.trait) compatibility += 0.05;
  compatibility -= Math.abs(a.sociability - b.sociability) * 0.06;
  const memory = ((a.memoryPersonBias + b.memoryPersonBias) / 2) * 0.25;
  const quality = clamp(0.14 + affinity + skill + mood + compatibility + memory + jitter, -1, 1);
  const conflict = quality <= -0.22;
  const distressB =
    b.emotions.sadness >= 40 ||
    b.emotions.fear >= 50 ||
    b.emotions.anger >= 45 ||
    b.emotions.disgust >= 45;
  const canHelp = a.careSkill >= 40 || a.socialSkill >= 50;
  const help = !conflict && quality >= 0.42 && distressB && canHelp;
  const severity = clamp(-quality, 0, 1);
  if (conflict) {
    return {
      quality,
      conflict: true,
      help: false,
      memoryKind: "conflict",
      valence: clamp(Math.round(quality * 70), -80, -20),
      importance: clamp(40 + Math.round(severity * 20), 40, 70),
      deltas: {
        familiarity: 4,
        trust: -(8 + Math.round(6 * severity)),
        affection: -(10 + Math.round(10 * severity)),
        conflict: 12 + Math.round(10 * severity),
      },
    };
  }
  if (help) {
    return {
      quality,
      conflict: false,
      help: true,
      memoryKind: "help",
      valence: clamp(roundTo(20 + quality * 35), 30, 60),
      importance: 34,
      deltas: {
        familiarity: 8,
        trust: 9,
        affection: 7,
        conflict: -6,
      },
    };
  }
  const friendshipBonus = quality >= 0.15 ? 4 : 0;
  if (quality <= 0.02) {
    return {
      quality,
      conflict: false,
      help: false,
      memoryKind: "social",
      valence: clamp(Math.round(quality * 45), -30, 0),
      importance: 18,
      deltas: {
        familiarity: 3,
        trust: -2,
        affection: -3,
        conflict: 4,
      },
    };
  }
  return {
    quality,
    conflict: false,
    help: false,
    memoryKind: "social",
    valence: clamp(Math.round(15 + quality * 45), 10, 60),
    importance: clamp(18 + Math.round(quality * 14) + friendshipBonus, 18, 40),
    deltas: {
      familiarity: 7,
      trust: 3 + Math.round(quality * 4),
      affection: 4 + Math.round(quality * 5),
      conflict: -2,
    },
  };
}

function roundTo(value: number): number {
  return Math.round(value);
}

/** Small deterministic deltas for daily co-working contact. */
export function coworkContactDelta(day: number, existing: RelationshipEdge | undefined): RelationshipDelta {
  const conflict = existing?.conflict ?? 0;
  const delta: RelationshipDelta = { familiarity: 1 };
  if (conflict <= 10) {
    if (day % 2 === 0) delta.trust = 1;
    if (day % 3 === 0) delta.affection = 1;
    if (conflict > 0) delta.conflict = -1;
  }
  return delta;
}

/** Relationship kinds exported for UI/content/tests. */
export const RELATIONSHIP_KIND_LIST: readonly RelationshipKind[] = RELATIONSHIP_KINDS;

/** Deterministic day helper for relationship decay tests/hooks. */
export function relationshipDayForTick(tick: number): number {
  return Math.floor(tick / TOWN_TICKS_PER_DAY) + 1;
}
