/**
 * Code-first progression runtime for Survival Island: quests, achievements and
 * faction reputation. All state lives in persisted, replicated player
 * components (attached to the participant-owned player entity), and all hooks
 * are deterministic and idempotent. Offline evolution uses the *Offline
 * helpers that never emit events.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import {
  Achievements,
  Dead,
  Factions,
  Health,
  Inventory,
  PlayerInfo,
  QuestLog,
  type AchievementsComponent,
  type FactionsComponent,
  type QuestLogComponent,
  type QuestProgressState,
} from "./components.js";
import {
  ACHIEVEMENT_DEFS,
  DAY_LENGTH_TICKS,
  FACTION_PLEDGE_REPUTATION,
  FACTION_REPUTATION_GAINS,
  FACTION_REPUTATION_MAX,
  FACTION_REPUTATION_MIN,
  FACTION_SUPPLY_REPUTATION,
  FACTIONS,
  getFactionDef,
  getQuestDef,
  isAchievementId,
  isFactionId,
  QUESTS,
  type FactionDef,
  type FactionSupplyItem,
  type QuestDef,
  type QuestObjectiveDef,
} from "./content.js";
import { getInventory, isFiniteNumber, isPlainObject } from "./helpers.js";
import { addItem } from "./inventory.js";

// ---------------------------------------------------------------------------
// Initial values and normalization
// ---------------------------------------------------------------------------

export function createInitialQuestLog(): QuestLogComponent {
  return { quests: {} };
}

export function createInitialAchievements(): AchievementsComponent {
  return { unlocked: {} };
}

export function createInitialFactions(): FactionsComponent {
  const reputation: Record<string, number> = {};
  for (const faction of FACTIONS) reputation[faction.id] = 0;
  return { reputation, pledgedFaction: null, lastSupplyDay: 0 };
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeTick(value: unknown): number {
  return isFiniteNumber(value) && value >= 0 ? Math.floor(value) : 0;
}

function cloneQuestState(state: QuestProgressState): QuestProgressState {
  return {
    status: state.status,
    progress: { ...state.progress },
    acceptedAtTick: state.acceptedAtTick,
    updatedAtTick: state.updatedAtTick,
    completedAtTick: state.completedAtTick,
  };
}

function cloneQuestQuests(
  quests: Readonly<Record<string, QuestProgressState>>,
): Record<string, QuestProgressState> {
  const copy: Record<string, QuestProgressState> = {};
  for (const [id, state] of Object.entries(quests)) {
    copy[id] = cloneQuestState(state);
  }
  return copy;
}

/** Normalize persisted/malformed quest log data to known quest definitions. */
export function normalizeQuestLog(raw: unknown): QuestLogComponent {
  const quests: Record<string, QuestProgressState> = {};
  if (!isPlainObject(raw)) return { quests };
  const rawQuests = (raw as { quests?: unknown }).quests;
  if (!isPlainObject(rawQuests)) return { quests };
  for (const def of QUESTS) {
    const value = rawQuests[def.id];
    if (!isPlainObject(value)) continue;
    const rawStatus = (value as { status?: unknown }).status;
    if (rawStatus !== "active" && rawStatus !== "completed") continue;
    const progress: Record<string, number> = {};
    const rawProgress = (value as { progress?: unknown }).progress;
    for (const objective of def.objectives) {
      const rawValue = isPlainObject(rawProgress) ? rawProgress[objective.id] : undefined;
      const parsed = isFiniteNumber(rawValue) && rawValue >= 0 ? Math.floor(rawValue) : 0;
      progress[objective.id] = Math.min(objective.target, parsed);
    }
    const acceptedAtTick = normalizeTick((value as { acceptedAtTick?: unknown }).acceptedAtTick);
    const updatedAtTick = normalizeTick((value as { updatedAtTick?: unknown }).updatedAtTick);
    const rawCompleted = (value as { completedAtTick?: unknown }).completedAtTick;
    const completedAtTick = isFiniteNumber(rawCompleted) && rawCompleted >= 0
      ? Math.floor(rawCompleted)
      : null;
    quests[def.id] = {
      status: rawStatus,
      progress,
      acceptedAtTick,
      updatedAtTick,
      completedAtTick: rawStatus === "completed" ? completedAtTick : null,
    };
  }
  return { quests };
}

/** Normalize persisted/malformed achievement data to known achievements. */
export function normalizeAchievements(raw: unknown): AchievementsComponent {
  const unlocked: Record<string, number> = {};
  if (!isPlainObject(raw)) return { unlocked };
  const rawUnlocked = (raw as { unlocked?: unknown }).unlocked;
  if (!isPlainObject(rawUnlocked)) return { unlocked };
  for (const def of ACHIEVEMENT_DEFS) {
    const value = rawUnlocked[def.id];
    if (isFiniteNumber(value) && value >= 0) {
      unlocked[def.id] = Math.floor(value);
    }
  }
  return { unlocked };
}

/** Normalize persisted/malformed faction state to all configured factions. */
export function normalizeFactions(raw: unknown): FactionsComponent {
  const reputation: Record<string, number> = {};
  for (const faction of FACTIONS) reputation[faction.id] = 0;
  let pledgedFaction: string | null = null;
  let lastSupplyDay = 0;
  if (isPlainObject(raw)) {
    const rawReputation = (raw as { reputation?: unknown }).reputation;
    if (isPlainObject(rawReputation)) {
      for (const faction of FACTIONS) {
        const value = rawReputation[faction.id];
        if (isFiniteNumber(value)) {
          reputation[faction.id] = clampNumber(
            Math.round(value),
            FACTION_REPUTATION_MIN,
            FACTION_REPUTATION_MAX,
          );
        }
      }
    }
    const rawPledge = (raw as { pledgedFaction?: unknown }).pledgedFaction;
    if (isFactionId(rawPledge)) pledgedFaction = rawPledge;
    lastSupplyDay = normalizeTick((raw as { lastSupplyDay?: unknown }).lastSupplyDay);
  }
  return { reputation, pledgedFaction, lastSupplyDay };
}

export function getQuestLog(world: World, eid: EntityId): QuestLogComponent {
  return normalizeQuestLog(world.getComponent(eid, QuestLog));
}

export function getAchievements(world: World, eid: EntityId): AchievementsComponent {
  return normalizeAchievements(world.getComponent(eid, Achievements));
}

export function getFactions(world: World, eid: EntityId): FactionsComponent {
  return normalizeFactions(world.getComponent(eid, Factions));
}

function emitToOwner(
  ctx: GameContext,
  eid: EntityId,
  name: string,
  payload: unknown,
): void {
  const session = ctx.listSessions().find((entry) => entry.entityId === eid);
  if (session) ctx.emitTo(session.sessionId, name, payload);
}

// ---------------------------------------------------------------------------
// Gameplay actions
// ---------------------------------------------------------------------------

export type GameplayAction =
  | { type: "gather"; itemId: string; resourceKind: string; count: number }
  | { type: "drink" }
  | { type: "eat"; itemId: string }
  | { type: "craft"; recipeId: string }
  | { type: "place"; itemId: string; placeKind: string }
  | { type: "plant" }
  | { type: "fish"; success: boolean }
  | { type: "travel"; toSpace: string }
  | { type: "defeat"; enemyKind: string }
  | { type: "trade"; offerId: string };

// ---------------------------------------------------------------------------
// Quests
// ---------------------------------------------------------------------------

export type QuestViewStatus = "locked" | "available" | "active" | "completed";

export interface QuestObjectiveView {
  id: string;
  label: string;
  kind: string;
  progress: number;
  target: number;
  done: boolean;
}

export interface QuestRewardView {
  items: Array<{ itemId: string; count: number }>;
  heal?: number;
  reputation?: { factionId: string; delta: number };
}

export interface QuestView {
  id: string;
  label: string;
  description: string;
  status: QuestViewStatus;
  prerequisites: string[];
  objectives: QuestObjectiveView[];
  acceptedAtTick: number | null;
  updatedAtTick: number | null;
  completedAtTick: number | null;
  reward: QuestRewardView;
}

export function buildQuestView(log: QuestLogComponent, def: QuestDef): QuestView {
  const state = log.quests[def.id];
  let status: QuestViewStatus;
  if (state) {
    status = state.status;
  } else if (def.prerequisites.every((pre) => log.quests[pre]?.status === "completed")) {
    status = "available";
  } else {
    status = "locked";
  }
  const objectives = def.objectives.map((objective) => {
    const raw = state?.progress[objective.id];
    const progress = state
      ? Math.min(objective.target, Math.max(0, isFiniteNumber(raw) ? raw : 0))
      : 0;
    return {
      id: objective.id,
      label: objective.label,
      kind: objective.kind,
      progress,
      target: objective.target,
      done: progress >= objective.target,
    };
  });
  return {
    id: def.id,
    label: def.label,
    description: def.description,
    status,
    prerequisites: [...def.prerequisites],
    objectives,
    acceptedAtTick: state?.acceptedAtTick ?? null,
    updatedAtTick: state?.updatedAtTick ?? null,
    completedAtTick: state?.completedAtTick ?? null,
    reward: {
      items: (def.reward.items ?? []).map((item) => ({ itemId: item.itemId, count: item.count })),
      ...(def.reward.heal !== undefined ? { heal: def.reward.heal } : {}),
      ...(def.reward.reputation !== undefined
        ? { reputation: { ...def.reward.reputation } }
        : {}),
    },
  };
}

export function buildQuestViews(world: World, eid: EntityId): QuestView[] {
  const log = getQuestLog(world, eid);
  return QUESTS.map((def) => buildQuestView(log, def));
}

export function emitQuestStatus(ctx: GameContext, actorEid: EntityId): QuestView[] {
  const quests = buildQuestViews(ctx.world, actorEid);
  emitToOwner(ctx, actorEid, "quest", {
    action: "status",
    entityId: actorEid,
    quests,
  });
  return quests;
}

export type QuestAcceptFailure =
  | "unknown_quest"
  | "locked"
  | "already_active"
  | "already_completed";

export type QuestAcceptResult = { ok: true } | { ok: false; reason: QuestAcceptFailure };

export function acceptQuest(
  ctx: GameContext,
  actorEid: EntityId,
  questId: string,
): QuestAcceptResult {
  const world = ctx.world;
  if (!world.hasEntity(actorEid)) return { ok: false, reason: "unknown_quest" };
  const def = getQuestDef(questId);
  if (!def) return { ok: false, reason: "unknown_quest" };
  const log = getQuestLog(world, actorEid);
  const existing = log.quests[def.id];
  if (existing?.status === "active") return { ok: false, reason: "already_active" };
  if (existing?.status === "completed") return { ok: false, reason: "already_completed" };
  if (!def.prerequisites.every((pre) => log.quests[pre]?.status === "completed")) {
    return { ok: false, reason: "locked" };
  }
  const progress: Record<string, number> = {};
  for (const objective of def.objectives) progress[objective.id] = 0;
  const nextQuests = cloneQuestQuests(log.quests);
  nextQuests[def.id] = {
    status: "active",
    progress,
    acceptedAtTick: ctx.tick,
    updatedAtTick: ctx.tick,
    completedAtTick: null,
  };
  world.setComponent(actorEid, QuestLog, { quests: nextQuests });
  emitToOwner(ctx, actorEid, "quest", {
    action: "accept",
    entityId: actorEid,
    questId: def.id,
    acceptedAtTick: ctx.tick,
  });
  return { ok: true };
}

export type QuestCompleteFailure =
  | "unknown_quest"
  | "not_active"
  | "already_completed"
  | "incomplete"
  | "inventory_full";

export type QuestCompleteResult =
  | { ok: true; reward: QuestRewardView }
  | { ok: false; reason: QuestCompleteFailure };

export function completeQuest(
  ctx: GameContext,
  actorEid: EntityId,
  questId: string,
): QuestCompleteResult {
  const world = ctx.world;
  const def = getQuestDef(questId);
  if (!def) return { ok: false, reason: "unknown_quest" };
  if (!world.hasEntity(actorEid)) return { ok: false, reason: "unknown_quest" };
  const log = getQuestLog(world, actorEid);
  const state = log.quests[def.id];
  if (!state) return { ok: false, reason: "not_active" };
  if (state.status === "completed") return { ok: false, reason: "already_completed" };
  for (const objective of def.objectives) {
    if ((state.progress[objective.id] ?? 0) < objective.target) {
      return { ok: false, reason: "incomplete" };
    }
  }

  // Dry-run reward items on a cloned inventory; failure mutates nothing.
  let inventory = getInventory(world, actorEid);
  let inventoryChanged = false;
  const rewardItems = def.reward.items ?? [];
  for (const item of rewardItems) {
    const next = addItem(inventory, item.itemId, item.count, ctx.tick);
    if (next === null) return { ok: false, reason: "inventory_full" };
    inventory = next;
    inventoryChanged = true;
  }

  const nextQuests = cloneQuestQuests(log.quests);
  const nextState = nextQuests[def.id]!;
  nextState.status = "completed";
  nextState.completedAtTick = ctx.tick;
  nextState.updatedAtTick = ctx.tick;
  world.setComponent(actorEid, QuestLog, { quests: nextQuests });
  if (inventoryChanged) {
    world.setComponent(actorEid, Inventory, inventory);
  }
  if (def.reward.heal !== undefined && def.reward.heal > 0) {
    const health = world.getComponent(actorEid, Health);
    if (health) {
      const current = clampNumber(health.current + def.reward.heal, 1, health.max);
      world.setComponent(actorEid, Health, { current, max: health.max });
    }
  }

  const reward: QuestRewardView = {
    items: rewardItems.map((item) => ({ itemId: item.itemId, count: item.count })),
    ...(def.reward.heal !== undefined ? { heal: def.reward.heal } : {}),
    ...(def.reward.reputation !== undefined
      ? { reputation: { ...def.reward.reputation } }
      : {}),
  };
  emitToOwner(ctx, actorEid, "quest-complete", {
    entityId: actorEid,
    questId: def.id,
    completedAtTick: ctx.tick,
    reward,
  });
  if (def.reward.reputation !== undefined) {
    applyReputationDelta(
      ctx,
      actorEid,
      def.reward.reputation.factionId,
      def.reward.reputation.delta,
      "quest",
    );
  }
  unlockAchievement(ctx, actorEid, "first_quest");
  return { ok: true, reward };
}

function objectiveMatchesAction(
  objective: QuestObjectiveDef,
  action: GameplayAction,
): boolean {
  switch (objective.kind) {
    case "gather":
      return (
        action.type === "gather" &&
        (objective.itemId === undefined || action.itemId === objective.itemId)
      );
    case "drink":
      return action.type === "drink";
    case "eat":
      return (
        action.type === "eat" &&
        (objective.itemId === undefined || action.itemId === objective.itemId)
      );
    case "craft":
      return (
        action.type === "craft" &&
        (objective.recipeId === undefined || action.recipeId === objective.recipeId)
      );
    case "place":
      return (
        action.type === "place" &&
        (objective.placeKind === undefined || action.placeKind === objective.placeKind)
      );
    case "fish":
      return action.type === "fish" && action.success;
    case "travel":
      return (
        action.type === "travel" &&
        (objective.toSpace === undefined || action.toSpace === objective.toSpace)
      );
    case "defeat":
      return (
        action.type === "defeat" &&
        (objective.enemyKinds === undefined ||
          objective.enemyKinds.includes(action.enemyKind))
      );
    case "trade":
      return action.type === "trade";
    case "plant":
      return action.type === "plant";
    case "survive_night":
      return false;
  }
}

function applyQuestProgressForAction(
  ctx: GameContext,
  actorEid: EntityId,
  action: GameplayAction,
): void {
  const world = ctx.world;
  const log = getQuestLog(world, actorEid);
  const hasActive = QUESTS.some((def) => log.quests[def.id]?.status === "active");
  if (!hasActive) return;
  const nextQuests = cloneQuestQuests(log.quests);
  let changed = false;
  const events: Array<{
    questId: string;
    objectiveId: string;
    progress: number;
    target: number;
  }> = [];
  const amount =
    action.type === "gather" && isFiniteNumber(action.count)
      ? Math.max(1, Math.floor(action.count))
      : 1;
  for (const def of QUESTS) {
    const state = nextQuests[def.id];
    if (!state || state.status !== "active") continue;
    for (const objective of def.objectives) {
      if (!objectiveMatchesAction(objective, action)) continue;
      const current = state.progress[objective.id] ?? 0;
      if (current >= objective.target) continue;
      const nextProgress = Math.min(objective.target, current + amount);
      if (nextProgress === current) continue;
      state.progress[objective.id] = nextProgress;
      state.updatedAtTick = ctx.tick;
      changed = true;
      events.push({
        questId: def.id,
        objectiveId: objective.id,
        progress: nextProgress,
        target: objective.target,
      });
    }
  }
  if (!changed) return;
  world.setComponent(actorEid, QuestLog, { quests: nextQuests });
  for (const event of events) {
    emitToOwner(ctx, actorEid, "quest-progress", {
      entityId: actorEid,
      ...event,
    });
  }
}

// ---------------------------------------------------------------------------
// Achievements
// ---------------------------------------------------------------------------

export function unlockAchievement(
  ctx: GameContext,
  actorEid: EntityId,
  achievementId: string,
): boolean {
  const world = ctx.world;
  if (!world.hasEntity(actorEid)) return false;
  if (!isAchievementId(achievementId)) return false;
  const state = getAchievements(world, actorEid);
  if (state.unlocked[achievementId] !== undefined) return false;
  state.unlocked[achievementId] = ctx.tick;
  world.setComponent(actorEid, Achievements, state);
  emitToOwner(ctx, actorEid, "achievement", {
    entityId: actorEid,
    achievementId,
    unlockedAtTick: ctx.tick,
  });
  return true;
}

/** Offline variant: unlock silently without emitting events. */
export function unlockAchievementOffline(
  world: World,
  actorEid: EntityId,
  achievementId: string,
  tick: number,
): boolean {
  if (!world.hasEntity(actorEid)) return false;
  if (!isAchievementId(achievementId)) return false;
  const state = getAchievements(world, actorEid);
  if (state.unlocked[achievementId] !== undefined) return false;
  const safeTick = isFiniteNumber(tick) && tick >= 0 ? Math.floor(tick) : 0;
  state.unlocked[achievementId] = safeTick;
  world.setComponent(actorEid, Achievements, state);
  return true;
}

function applyAchievementForAction(
  ctx: GameContext,
  actorEid: EntityId,
  action: GameplayAction,
): void {
  switch (action.type) {
    case "gather":
      unlockAchievement(ctx, actorEid, "first_gather");
      break;
    case "craft":
      unlockAchievement(ctx, actorEid, "first_craft");
      break;
    case "eat":
      unlockAchievement(ctx, actorEid, "first_meal");
      break;
    case "place":
      if (action.placeKind === "campfire") {
        unlockAchievement(ctx, actorEid, "first_campfire");
      }
      break;
    case "plant":
      unlockAchievement(ctx, actorEid, "first_plant");
      break;
    case "fish":
      if (action.success) unlockAchievement(ctx, actorEid, "first_fish");
      break;
    case "trade":
      unlockAchievement(ctx, actorEid, "first_trade");
      break;
    case "defeat":
      unlockAchievement(ctx, actorEid, "first_hunt");
      break;
    case "travel":
      if (action.toSpace === "islet") {
        unlockAchievement(ctx, actorEid, "islet_traveler");
      }
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Factions and reputation
// ---------------------------------------------------------------------------

export function currentGameDay(tick: number): number {
  if (!isFiniteNumber(tick) || tick < 0) return 1;
  return Math.floor(tick / DAY_LENGTH_TICKS) + 1;
}

export interface FactionView {
  id: string;
  name: string;
  description: string;
  reputation: number;
  pledged: boolean;
  supplyReady: boolean;
  supply: FactionSupplyItem[];
}

export function buildFactionViews(
  world: World,
  eid: EntityId,
  tick: number,
): FactionView[] {
  const state = getFactions(world, eid);
  const day = currentGameDay(tick);
  return FACTIONS.map((faction) => {
    const reputation = state.reputation[faction.id] ?? 0;
    return {
      id: faction.id,
      name: faction.name,
      description: faction.description,
      reputation,
      pledged: state.pledgedFaction === faction.id,
      supplyReady:
        state.pledgedFaction === faction.id &&
        reputation >= FACTION_SUPPLY_REPUTATION &&
        state.lastSupplyDay < day,
      supply: faction.supply.map((item) => ({ ...item })),
    };
  });
}

export function emitFactionStatus(ctx: GameContext, actorEid: EntityId): FactionView[] {
  const state = getFactions(ctx.world, actorEid);
  const factions = buildFactionViews(ctx.world, actorEid, ctx.tick);
  emitToOwner(ctx, actorEid, "faction", {
    action: "status",
    entityId: actorEid,
    pledgedFaction: state.pledgedFaction,
    reputation: { ...state.reputation },
    day: currentGameDay(ctx.tick),
    factions,
  });
  return factions;
}

export function applyReputationDelta(
  ctx: GameContext,
  actorEid: EntityId,
  factionId: string,
  delta: number,
  reason: string,
): boolean {
  const world = ctx.world;
  if (!world.hasEntity(actorEid)) return false;
  if (!isFactionId(factionId)) return false;
  if (!isFiniteNumber(delta) || delta === 0) return false;
  const state = getFactions(world, actorEid);
  const oldValue = state.reputation[factionId] ?? 0;
  const nextValue = clampNumber(
    oldValue + delta,
    FACTION_REPUTATION_MIN,
    FACTION_REPUTATION_MAX,
  );
  const actualDelta = nextValue - oldValue;
  if (actualDelta === 0) return false;
  state.reputation[factionId] = nextValue;
  world.setComponent(actorEid, Factions, state);
  emitToOwner(ctx, actorEid, "reputation", {
    entityId: actorEid,
    factionId,
    delta: actualDelta,
    value: nextValue,
    reason,
  });
  return true;
}

function applyReputationForReason(
  ctx: GameContext,
  actorEid: EntityId,
  reason: string,
): void {
  const gain = FACTION_REPUTATION_GAINS[reason];
  if (!gain) return;
  applyReputationDelta(ctx, actorEid, gain.factionId, gain.delta, reason);
}

function applyFactionForAction(
  ctx: GameContext,
  actorEid: EntityId,
  action: GameplayAction,
): void {
  switch (action.type) {
    case "gather":
      if (action.itemId === "herb") {
        applyReputationForReason(ctx, actorEid, "gather_herb");
      } else if (action.itemId === "berry") {
        applyReputationForReason(
          ctx,
          actorEid,
          action.resourceKind === "crop" ? "gather_crop" : "gather_berry",
        );
      }
      break;
    case "craft":
      applyReputationForReason(ctx, actorEid, "craft");
      break;
    case "place":
      applyReputationForReason(ctx, actorEid, "place_structure");
      break;
    case "trade":
      applyReputationForReason(ctx, actorEid, "trade");
      break;
    case "fish":
      if (action.success) applyReputationForReason(ctx, actorEid, "fish");
      break;
    case "plant":
      applyReputationForReason(ctx, actorEid, "plant");
      break;
    case "defeat":
      if (action.enemyKind === "boar" || action.enemyKind === "wolf") {
        applyReputationForReason(ctx, actorEid, "defeat_predator");
      } else if (action.enemyKind === "rabbit") {
        applyReputationForReason(ctx, actorEid, "defeat_rabbit");
      }
      break;
    default:
      break;
  }
}

export type FactionPledgeFailure =
  | "unknown_faction"
  | "already_pledged_same"
  | "already_pledged_other";

export type FactionPledgeResult =
  | { ok: true }
  | { ok: false; reason: FactionPledgeFailure };

export function pledgeFaction(
  ctx: GameContext,
  actorEid: EntityId,
  factionId: string,
): FactionPledgeResult {
  const world = ctx.world;
  if (!world.hasEntity(actorEid)) return { ok: false, reason: "unknown_faction" };
  if (!isFactionId(factionId)) return { ok: false, reason: "unknown_faction" };
  const state = getFactions(world, actorEid);
  if (state.pledgedFaction === factionId) {
    return { ok: false, reason: "already_pledged_same" };
  }
  if (state.pledgedFaction !== null) {
    return { ok: false, reason: "already_pledged_other" };
  }
  state.pledgedFaction = factionId;
  world.setComponent(actorEid, Factions, state);
  applyReputationDelta(ctx, actorEid, factionId, FACTION_PLEDGE_REPUTATION, "pledge");
  const updated = getFactions(world, actorEid);
  emitToOwner(ctx, actorEid, "faction", {
    action: "pledge",
    entityId: actorEid,
    factionId,
    pledgedFaction: factionId,
    reputation: updated.reputation[factionId] ?? 0,
  });
  unlockAchievement(ctx, actorEid, "first_pledge");
  return { ok: true };
}

export type FactionSupplyFailure =
  | "not_pledged"
  | "not_enough_reputation"
  | "already_claimed"
  | "inventory_full";

export type FactionSupplyResult =
  | {
      ok: true;
      factionId: string;
      day: number;
      items: Array<{ itemId: string; count: number }>;
    }
  | { ok: false; reason: FactionSupplyFailure };

export function claimFactionSupply(
  ctx: GameContext,
  actorEid: EntityId,
): FactionSupplyResult {
  const world = ctx.world;
  if (!world.hasEntity(actorEid)) return { ok: false, reason: "not_pledged" };
  const state = getFactions(world, actorEid);
  if (state.pledgedFaction === null) return { ok: false, reason: "not_pledged" };
  const faction: FactionDef | undefined = getFactionDef(state.pledgedFaction);
  if (!faction) return { ok: false, reason: "not_pledged" };
  const reputation = state.reputation[faction.id] ?? 0;
  if (reputation < FACTION_SUPPLY_REPUTATION) {
    return { ok: false, reason: "not_enough_reputation" };
  }
  const day = currentGameDay(ctx.tick);
  if (state.lastSupplyDay >= day) return { ok: false, reason: "already_claimed" };

  let inventory = getInventory(world, actorEid);
  for (const item of faction.supply) {
    const next = addItem(inventory, item.itemId, item.count, ctx.tick);
    if (next === null) return { ok: false, reason: "inventory_full" };
    inventory = next;
  }
  state.lastSupplyDay = day;
  world.setComponent(actorEid, Inventory, inventory);
  world.setComponent(actorEid, Factions, state);
  const items = faction.supply.map((item) => ({
    itemId: item.itemId,
    count: item.count,
  }));
  emitToOwner(ctx, actorEid, "faction", {
    action: "supply",
    entityId: actorEid,
    factionId: faction.id,
    day,
    items,
  });
  return { ok: true, factionId: faction.id, day, items };
}

// ---------------------------------------------------------------------------
// Gameplay action entry point
// ---------------------------------------------------------------------------

/** Record one successful authoritative gameplay action for progression. */
export function recordGameplayAction(
  ctx: GameContext,
  actorEid: EntityId,
  action: GameplayAction,
): void {
  if (!ctx.world.hasEntity(actorEid)) return;
  applyQuestProgressForAction(ctx, actorEid, action);
  applyAchievementForAction(ctx, actorEid, action);
  applyFactionForAction(ctx, actorEid, action);
}

// ---------------------------------------------------------------------------
// Night survival (online day rollover + offline counterpart)
// ---------------------------------------------------------------------------

/** Record one survived night for every living player at a day rollover. */
export function recordNightSurvival(ctx: GameContext, day: number): void {
  if (!isFiniteNumber(day) || day < 2) return;
  const world = ctx.world;
  for (const eid of world.query(PlayerInfo)) {
    if (world.hasComponent(eid, Dead)) continue;
    const log = getQuestLog(world, eid);
    const nextQuests = cloneQuestQuests(log.quests);
    let changed = false;
    const events: Array<{
      questId: string;
      objectiveId: string;
      progress: number;
      target: number;
    }> = [];
    for (const def of QUESTS) {
      const state = nextQuests[def.id];
      if (!state || state.status !== "active") continue;
      for (const objective of def.objectives) {
        if (objective.kind !== "survive_night") continue;
        const current = state.progress[objective.id] ?? 0;
        if (current >= objective.target) continue;
        const nextProgress = Math.min(objective.target, current + 1);
        state.progress[objective.id] = nextProgress;
        state.updatedAtTick = ctx.tick;
        changed = true;
        events.push({
          questId: def.id,
          objectiveId: objective.id,
          progress: nextProgress,
          target: objective.target,
        });
      }
    }
    if (changed) world.setComponent(eid, QuestLog, { quests: nextQuests });
    for (const event of events) {
      emitToOwner(ctx, eid, "quest-progress", {
        entityId: eid,
        ...event,
      });
    }
    unlockAchievement(ctx, eid, "first_night_survived");
  }
}

/**
 * Offline mirror of night survival: living players (not Dead) who were
 * offline across crossed day boundaries advance survive_night objectives and
 * unlock first_night_survived silently (no events).
 */
export function applyOfflineNightSurvival(
  world: World,
  crossedNights: number,
  toTick: number,
): void {
  if (!Number.isInteger(crossedNights) || crossedNights <= 0) return;
  const tick = isFiniteNumber(toTick) && toTick >= 0 ? Math.floor(toTick) : 0;
  for (const eid of world.query(PlayerInfo)) {
    if (world.hasComponent(eid, Dead)) continue;
    const log = getQuestLog(world, eid);
    const nextQuests = cloneQuestQuests(log.quests);
    let changed = false;
    for (const def of QUESTS) {
      const state = nextQuests[def.id];
      if (!state || state.status !== "active") continue;
      for (const objective of def.objectives) {
        if (objective.kind !== "survive_night") continue;
        const current = state.progress[objective.id] ?? 0;
        if (current >= objective.target) continue;
        state.progress[objective.id] = Math.min(
          objective.target,
          current + crossedNights,
        );
        state.updatedAtTick = tick;
        changed = true;
      }
    }
    if (changed) world.setComponent(eid, QuestLog, { quests: nextQuests });
    unlockAchievementOffline(world, eid, "first_night_survived", tick);
  }
}
