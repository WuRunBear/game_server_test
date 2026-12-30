/**
 * Visitor interaction layer (roadmap 2.3): visitor wallet/inventory/standing,
 * deterministic contextual dialogue with residents, conserved venue trade and
 * gifts, resident visitor bonds, and a deterministic quest board with
 * progress/turn-in hooks for talk/trade/gift/enter.
 *
 * Determinism: no wall-clock time and no `Math.random`; dialogue variation and
 * quest offers use `hash32`/`mulberry32` derived from the sim seed, ids, day and
 * tick. All persistent state lives in plain JSON replicated/persisted components.
 *
 * Security/bounds: every payload is validated, proximity is authoritative from
 * server state, all responses are scoped to the acting session
 * (`dialogue`/`trade`/`quest` events), inventories/quests/bonds are capped, and
 * money/goods transfers conserve the town ledger (visitor wallets are included
 * in `auditTownMoney`, goods move only between venue stock, visitor inventory
 * and household pantries).
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { CommandHandler, GameContext, SessionInfo } from "../../src/game/definition.js";
import {
  Emotions,
  ResidentEconomy,
  ResidentFamily,
  ResidentInfo,
  ResidentMemory,
  ResidentNeeds,
  ResidentPreferences,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  ResidentVisitorBonds,
  TownClock,
  TownInteriors,
  TownStats,
  TownWeather,
  VisitorIndoor,
  VisitorInfo,
  VisitorInteractionRuntime,
  VisitorProfile,
  VisitorQuests,
  type ActiveVisitorQuest,
  type EmotionsComponent,
  type QuestOffer,
  type ResidentVisitorBondsComponent,
  type VisitorBondEdge,
  type VisitorIndoorComponent,
  type VisitorInteractionRuntimeComponent,
  type VisitorProfileComponent,
  type VisitorQuestsComponent,
  type WorkplaceEconomyState,
} from "./components.js";
import {
  DIALOGUE_MAX_CHARS,
  GOOD_DEFS,
  GOOD_IDS,
  HOME_NAMES,
  HOME_ZH_NAMES,
  INTERACTION_TOPICS,
  INTERACTION_TOPIC_ZH,
  INTERIOR_DEFS,
  QUEST_ACCEPT_RADIUS,
  QUEST_DELIVER_GOODS,
  QUEST_FARMER_GOODS,
  QUEST_MAX_ACTIVE,
  QUEST_OFFER_COUNT,
  QUEST_TEMPLATES,
  QUEST_TURNIN_RADIUS,
  QUEST_VISITOR_COOLDOWN_TICKS,
  ROLE_DEFS,
  ROLE_PRIMARY_SKILL,
  SKILL_META,
  TALK_RADIUS,
  TALK_RESIDENT_COOLDOWN_TICKS,
  TALK_VISITOR_COOLDOWN_TICKS,
  TRADE_DOOR_RADIUS,
  TRADE_MAX_QTY,
  TRADE_VENUE_DEFS,
  TRADE_VISITOR_COOLDOWN_TICKS,
  OFFLINE_BOND_DECAY_PER_DAY,
  OFFLINE_BOND_MAX_DAYS,
  TOWN_TICKS_PER_DAY,
  VISITOR_BOND_MAX_EDGES,
  VISITOR_INITIAL_WALLET,
  VISITOR_INVENTORY_MAX_STACK,
  VISITOR_INVENTORY_MAX_UNITS,
  clockForTick,
  homeHouseholdNumber,
  homeTierDef,
  isInteriorOpenAt,
  tradeVenueDefFor,
  type InteractionTopic,
  type GoodId,
  type ResidentRole,
  type TownPhase,
  type TradeVenueDef,
  type TradeVenueId,
  type WeatherKind,
  type SkillId,
} from "./content.js";
import {
  cloneEconomy,
  ensureEconomy,
  marketStockCap,
  productionReserve,
  retailPrice,
  wholesalePrice,
  workplaceStockCap,
  writeTownEconomy,
} from "./economy.js";
import { getWorldEntity, type TownSim } from "./helpers.js";
import { dominantEmotion, nudgeEmotions } from "./emotions.js";
import { recordResidentMemory } from "./memory.js";
import { dynamicFriendIds, rivalIds } from "./relationships.js";
import { roleSkillLevel, topSkills } from "./skills.js";
import { TILE_PLAZA, findPlace } from "./map.js";
import { hash32, hashString, mulberry32, shuffled } from "./random.js";

// ---------------------------------------------------------------------------
// Static zh labels used only in server-generated dialogue/events
// ---------------------------------------------------------------------------

const ROLE_ZH: Readonly<Record<ResidentRole, string>> = {
  farmer: "农夫",
  baker: "面包师",
  fisher: "渔夫",
  shopkeeper: "店主",
  merchant: "商人",
  tavern_keeper: "酒馆老板",
  guard: "守卫",
  doctor: "医生",
  teacher: "老师",
  carpenter: "木匠",
  smith: "铁匠",
  clerk: "文书",
  tailor: "裁缝",
  stablehand: "马倌",
  student: "学生",
  child: "孩子",
  retiree: "退休老人",
};

const AGE_ZH = {
  child: "孩子",
  teen: "少年",
  adult: "成年人",
  elder: "长者",
} as const;

const EMOTION_ZH = {
  fear: "不安",
  joy: "喜悦",
  anger: "生气",
  sadness: "难过",
  disgust: "厌恶",
} as const;

const WEATHER_ZH: Readonly<Record<WeatherKind, string>> = {
  clear: "晴朗",
  overcast: "多云",
  rain: "下雨",
  storm: "暴风雨",
};

const PHASE_ZH: Readonly<Record<TownPhase, string>> = {
  night: "夜晚",
  dawn: "清晨",
  day: "白天",
  dusk: "黄昏",
};

const ACTIVITY_ZH: Readonly<Record<string, string>> = {
  sleeping: "睡觉",
  eating: "吃饭",
  drinking: "喝东西",
  working: "工作",
  commuting: "赶路",
  shopping: "购物",
  socializing: "和人聊天",
  leisure: "休闲",
  studying: "学习",
  resting: "休息",
  washing: "洗漱",
  sheltering: "避雨",
  walking: "散步",
  idle: "发呆",
};

const NEED_ZH = {
  hunger: "有点饿",
  thirst: "有点渴",
  energy: "有点累",
  social: "想找人聊聊天",
  hygiene: "想先洗漱一下",
} as const;

const TOPIC_ZH_FALLBACK = INTERACTION_TOPIC_ZH;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function isGoodId(value: string): value is GoodId {
  return (GOOD_IDS as readonly string[]).includes(value);
}

function normalizeInventory(
  inventory: Partial<Record<GoodId, number>> | undefined,
): Partial<Record<GoodId, number>> {
  const out: Partial<Record<GoodId, number>> = {};
  if (inventory === undefined) return out;
  for (const good of GOOD_IDS) {
    const value = inventory[good];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      out[good] = Math.floor(value);
    }
  }
  return out;
}

function inventoryUnits(inventory: Partial<Record<GoodId, number>> | undefined): number {
  if (inventory === undefined) return 0;
  let total = 0;
  for (const good of GOOD_IDS) {
    const value = inventory[good];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) total += Math.floor(value);
  }
  return total;
}

function stockOf(stock: Partial<Record<GoodId, number>> | undefined, good: GoodId): number {
  const value = stock?.[good];
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function addStock(stock: Partial<Record<GoodId, number>>, good: GoodId, qty: number): void {
  if (!Number.isFinite(qty) || qty <= 0) return;
  stock[good] = stockOf(stock, good) + Math.floor(qty);
}

function removeStock(stock: Partial<Record<GoodId, number>>, good: GoodId, qty: number): void {
  const left = stockOf(stock, good) - Math.floor(qty);
  if (left > 0) stock[good] = left;
  else delete stock[good];
}

function visitorNameFor(world: World, eid: EntityId, fallback: string): string {
  const raw = world.getComponent(eid, VisitorInfo)?.name ?? fallback;
  return raw.length > 24 ? raw.slice(0, 24) : raw;
}

function pickLine<T>(lines: readonly T[], hash: number, salt = 0): T {
  const index = hash32(hash, salt) % lines.length;
  return lines[index]!;
}

function statsPatch(
  world: World,
  delta: Partial<Record<keyof import("./components.js").TownStatsComponent, number>>,
): Partial<import("./components.js").TownStatsComponent> {
  const worldEid = getWorldEntity(world);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats === undefined) return {};
  const patch: Record<string, number> = {};
  for (const key of Object.keys(delta) as Array<keyof typeof stats>) {
    const inc = delta[key] ?? 0;
    if (typeof inc === "number" && inc !== 0) {
      (patch as Record<string, number>)[key] = (stats[key] as number) + inc;
    }
  }
  return patch as Partial<import("./components.js").TownStatsComponent>;
}

// ---------------------------------------------------------------------------
// Visitor profile / quests / runtime accessors
// ---------------------------------------------------------------------------

import { isTownActorAlive } from "./hydrology.js";

export function ensureVisitorProfile(
  world: World,
  sim: TownSim,
  visitorEid: EntityId,
  _visitorKey: string,
): VisitorProfileComponent {
  let profile = world.getComponent(visitorEid, VisitorProfile);
  if (profile === undefined) {
    const economy = cloneEconomy(ensureEconomy(world, sim));
    const grant = VISITOR_INITIAL_WALLET;
    // Initial visitor wallet is funded by the external counterparty (conserved:
    // externalBalance decreases by exactly the grant, visitor wallet increases).
    economy.externalBalance -= grant;
    profile = {
      wallet: grant,
      inventory: {},
      standing: 0,
      totalEarned: 0,
      totalSpent: 0,
      talks: 0,
      trades: 0,
      gifts: 0,
      questsCompleted: 0,
    };
    world.setComponent(visitorEid, VisitorProfile, profile);
    writeTownEconomy(world, economy);
  }
  if (!world.hasComponent(visitorEid, VisitorQuests)) {
    world.setComponent(visitorEid, VisitorQuests, {
      offersDay: 0,
      offers: [],
      active: [],
      completedCount: 0,
    });
  }
  return profile;
}

function ensureVisitorQuests(world: World, eid: EntityId): VisitorQuestsComponent {
  let quests = world.getComponent(eid, VisitorQuests);
  if (quests === undefined) {
    quests = { offersDay: 0, offers: [], active: [], completedCount: 0 };
    world.setComponent(eid, VisitorQuests, quests);
  }
  return quests;
}

function ensureVisitorRuntime(world: World, eid: EntityId): VisitorInteractionRuntimeComponent {
  let runtime = world.getComponent(eid, VisitorInteractionRuntime);
  if (runtime === undefined) {
    runtime = {
      lastTalkTick: -100000,
      lastTradeTick: -100000,
      lastQuestTick: -100000,
      talkCooldownByResident: {},
    };
    world.setComponent(eid, VisitorInteractionRuntime, runtime);
  }
  return runtime;
}

function ensureResidentBonds(
  world: World,
  residentEid: EntityId,
  day: number,
): ResidentVisitorBondsComponent {
  let bonds = world.getComponent(residentEid, ResidentVisitorBonds);
  if (bonds === undefined) {
    bonds = { edges: [], lastDecayDay: day };
    world.setComponent(residentEid, ResidentVisitorBonds, bonds);
  }
  return bonds;
}

function dayForTick(tick: number): number {
  return Math.floor(Math.max(0, tick) / TOWN_TICKS_PER_DAY) + 1;
}

// ---------------------------------------------------------------------------
// Resident / location helpers
// ---------------------------------------------------------------------------

interface ResidentRow {
  eid: EntityId;
  info: import("./components.js").ResidentInfoComponent;
}

function livingResidentRows(world: World): ResidentRow[] {
  const rows: ResidentRow[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info !== undefined) rows.push({ eid, info });
  }
  rows.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  return rows;
}

interface ResidentTarget {
  eid: EntityId;
  info: import("./components.js").ResidentInfoComponent;
}

function resolveResidentTarget(
  world: World,
  residentId: string | undefined,
  name: string | undefined,
): ResidentTarget | null {
  const rows = livingResidentRows(world);
  if (residentId !== undefined) {
    const match = rows.find((row) => row.info.id === residentId);
    return match ?? null;
  }
  if (name !== undefined) {
    const match = rows.find((row) => row.info.name === name);
    return match ?? null;
  }
  return null;
}

type ReachFailureReason =
  | "unknown_resident"
  | "resident_not_here"
  | "resident_indoors"
  | "too_far"
  | "sleeping"
  | "commuting";

function checkResidentReachability(
  world: World,
  visitorEid: EntityId,
  residentEid: EntityId,
  radius: number,
  rejectSleepingAndCommuting: boolean,
): { ok: true } | { ok: false; reason: ReachFailureReason } {
  const state = world.getComponent(residentEid, ResidentState);
  if (state === undefined) return { ok: false, reason: "unknown_resident" };
  if (rejectSleepingAndCommuting) {
    if (state.activity === "sleeping") return { ok: false, reason: "sleeping" };
    if (state.activity === "commuting") return { ok: false, reason: "commuting" };
  }
  const visitorIndoor = world.getComponent(visitorEid, VisitorIndoor);
  const visitorTransform = world.getTransform(visitorEid);
  const residentTransform = world.getTransform(residentEid);
  if (visitorIndoor !== undefined) {
    // Indoors: only residents inside the same building are reachable.
    if (!state.indoor || state.placeId !== visitorIndoor.buildingId) {
      return { ok: false, reason: "resident_not_here" };
    }
    return { ok: true };
  }
  // Outdoors: residents inside buildings (incl. private homes) require entering
  // an accessible public interior first.
  if (state.indoor) return { ok: false, reason: "resident_indoors" };
  if (visitorTransform === undefined || residentTransform === undefined) {
    return { ok: false, reason: "too_far" };
  }
  const dist = Math.hypot(
    visitorTransform.x - residentTransform.x,
    visitorTransform.y - residentTransform.y,
  );
  if (dist > radius + 1e-9) return { ok: false, reason: "too_far" };
  return { ok: true };
}

function doorCenterFor(sim: TownSim, buildingId: string): { x: number; y: number } | null {
  const place = findPlace(sim.map, buildingId);
  if (place === undefined) return null;
  return { x: place.door.x + 0.5, y: place.door.y + 0.5 };
}

function onPlaza(sim: TownSim, world: World, visitorEid: EntityId): boolean {
  const tr = world.getTransform(visitorEid);
  if (tr === undefined) return false;
  const tx = Math.floor(tr.x);
  const ty = Math.floor(tr.y);
  if (tx < 0 || ty < 0 || tx >= sim.map.width || ty >= sim.map.height) return false;
  return sim.map.tiles[ty * sim.map.width + tx] === TILE_PLAZA;
}

function atQuestBoard(sim: TownSim, world: World, visitorEid: EntityId): boolean {
  const indoor = world.getComponent(visitorEid, VisitorIndoor);
  if (indoor?.buildingId === "town-hall") return true;
  return onPlaza(sim, world, visitorEid);
}

// ---------------------------------------------------------------------------
// Scoped event helpers
// ---------------------------------------------------------------------------

function emitDialogue(ctx: GameContext, session: SessionInfo, payload: Record<string, unknown>): void {
  ctx.emitTo(session.sessionId, "dialogue", payload);
}

function emitTrade(ctx: GameContext, session: SessionInfo, payload: Record<string, unknown>): void {
  ctx.emitTo(session.sessionId, "trade", payload);
}

function emitQuest(ctx: GameContext, session: SessionInfo, payload: Record<string, unknown>): void {
  ctx.emitTo(session.sessionId, "quest", payload);
}

// ---------------------------------------------------------------------------
// Resident visitor bonds (bounded, per-resident)
// ---------------------------------------------------------------------------

function bondScore(edge: VisitorBondEdge): number {
  return edge.familiarity + edge.trust + edge.affection + Math.min(20, edge.talkCount) + edge.gifts * 2;
}

function getVisitorBond(
  bonds: ResidentVisitorBondsComponent | undefined,
  visitorKey: string,
): VisitorBondEdge | undefined {
  return bonds?.edges.find((edge) => edge.visitorKey === visitorKey);
}

function updateVisitorBond(
  world: World,
  residentEid: EntityId,
  visitorKey: string,
  day: number,
  tick: number,
  delta: {
    familiarity?: number;
    trust?: number;
    affection?: number;
    talkCount?: number;
    gifts?: number;
  },
): { bonds: ResidentVisitorBondsComponent; edge: VisitorBondEdge; created: boolean } {
  const current = ensureResidentBonds(world, residentEid, day);
  const existing = current.edges.find((edge) => edge.visitorKey === visitorKey);
  const created = existing === undefined;
  const before: VisitorBondEdge = existing ?? {
    visitorKey,
    familiarity: 0,
    trust: 0,
    affection: 0,
    gifts: 0,
    talkCount: 0,
    lastTick: tick,
  };
  const edge: VisitorBondEdge = {
    visitorKey,
    familiarity: clampInt(before.familiarity + (delta.familiarity ?? 0), 0, 100),
    trust: clampInt(before.trust + (delta.trust ?? 0), 0, 100),
    affection: clampInt(before.affection + (delta.affection ?? 0), 0, 100),
    gifts: Math.max(0, before.gifts + (delta.gifts ?? 0)),
    talkCount: Math.max(0, before.talkCount + (delta.talkCount ?? 0)),
    lastTick: Math.max(before.lastTick, tick),
  };
  let edges = current.edges
    .filter((row) => row.visitorKey !== visitorKey)
    .map((row) => ({ ...row }));
  edges.push(edge);
  if (edges.length > VISITOR_BOND_MAX_EDGES) {
    // Evict the weakest *other* bond so the visitor just interacting is never
    // immediately forgotten when a resident already has many bonds.
    const currentEdge = edges.find((row) => row.visitorKey === visitorKey)!;
    const others = edges.filter((row) => row.visitorKey !== visitorKey);
    others.sort((a, b) => {
      const diff = bondScore(a) - bondScore(b);
      if (diff !== 0) return diff;
      if (a.lastTick !== b.lastTick) return a.lastTick - b.lastTick;
      return a.visitorKey < b.visitorKey ? -1 : a.visitorKey > b.visitorKey ? 1 : 0;
    });
    edges = [...others.slice(others.length - (VISITOR_BOND_MAX_EDGES - 1)), currentEdge];
  }
  edges.sort((a, b) => (a.visitorKey < b.visitorKey ? -1 : a.visitorKey > b.visitorKey ? 1 : 0));
  const bonds: ResidentVisitorBondsComponent = { edges, lastDecayDay: current.lastDecayDay };
  world.setComponent(residentEid, ResidentVisitorBonds, bonds);
  const stored = edges.find((row) => row.visitorKey === visitorKey) ?? edge;
  return { bonds, edge: stored, created };
}

// ---------------------------------------------------------------------------
// Resident dialogue composition (deterministic Chinese, bounded length)
// ---------------------------------------------------------------------------

function residentPlaceZh(world: World, placeId: string | null): string | null {
  if (placeId === null) return null;
  const def = INTERIOR_DEFS[placeId];
  if (def !== undefined) return def.zh;
  if (placeId.startsWith("home-")) {
    const index = homeHouseholdNumber(placeId) - 1;
    return HOME_ZH_NAMES[index] ?? HOME_NAMES[index] ?? placeId;
  }
  if (placeId === "plaza") return "广场";
  if (placeId === "farm-field") return "农田";
  if (placeId === "riverbank") return "河岸";
  if (placeId === "pond") return "池塘";
  if (placeId === "orchard") return "果园";
  if (placeId === "pasture") return "牧场";
  if (placeId === "forest") return "树林";
  return placeId;
}

interface DialogueParams {
  world: World;
  sim: TownSim;
  residentEid: EntityId;
  info: import("./components.js").ResidentInfoComponent;
  state: import("./components.js").ResidentStateComponent;
  needs: import("./components.js").ResidentNeedsComponent | undefined;
  prefs: import("./components.js").ResidentPreferencesComponent | undefined;
  emotions: EmotionsComponent | undefined;
  family: import("./components.js").ResidentFamilyComponent | undefined;
  skills: import("./components.js").ResidentSkillsComponent | undefined;
  memory: import("./components.js").ResidentMemoryComponent | undefined;
  relationships: import("./components.js").ResidentRelationshipsComponent | undefined;
  economy: import("./components.js").ResidentEconomyComponent | undefined;
  homeState: import("./components.js").InteriorStateComponent | undefined;
  visitorName: string;
  standing: number;
  bond: VisitorBondEdge | undefined;
  topic: InteractionTopic;
  tick: number;
  indoorPlaceId: string | null;
  activeQuests: readonly ActiveVisitorQuest[];
}

function nameMapFor(world: World): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of livingResidentRows(world)) map.set(row.info.id, row.info.name);
  return map;
}

function buildDialogueText(params: DialogueParams): string {
  const {
    world,
    sim,
    info,
    state,
    needs,
    prefs,
    emotions,
    family,
    skills,
    memory,
    relationships,
    economy,
    homeState,
    visitorName,
    standing,
    bond,
    topic,
    tick,
    indoorPlaceId,
    activeQuests,
  } = params;
  const worldEid = getWorldEntity(world);
  const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(tick);
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const names = nameMapFor(world);
  const h = hash32(
    sim.seed,
    hashString(info.id),
    hashString(visitorName),
    hashString(topic),
    tick,
  );
  const familiarity = bond?.familiarity ?? 0;
  const openingPool =
    familiarity < 5
      ? ["你好，我是", "幸会，我叫", "您好，我是"]
      : familiarity < 30
        ? ["又见面了，", "你好呀，我是", "很高兴再见到你，"]
        : ["真高兴见到你，", "老朋友，", "见到你真好，"];
  const opening = `${pickLine(openingPool, h, 1)}${info.name}，我是${ROLE_ZH[info.role] ?? info.role}（${AGE_ZH[info.ageGroup]}）。`;
  const segments: string[] = [opening];
  const dominant = emotions !== undefined ? dominantEmotion(emotions) : "joy";
  const dominantValue = emotions !== undefined ? emotions[dominant] : 0;
  const moodZh =
    emotions === undefined
      ? "还算平静"
      : dominantValue >= 65
        ? `很${EMOTION_ZH[dominant]}`
        : dominantValue >= 45
          ? `有些${EMOTION_ZH[dominant]}`
          : "还算平静";
  const needLines: string[] = [];
  if (needs !== undefined) {
    if (needs.hunger <= 30) needLines.push(NEED_ZH.hunger);
    if (needs.thirst <= 30) needLines.push(NEED_ZH.thirst);
    if (needs.energy <= 30) needLines.push(NEED_ZH.energy);
    if (needs.social <= 25) needLines.push(NEED_ZH.social);
    if (needs.hygiene <= 28) needLines.push(NEED_ZH.hygiene);
  }
  const activityZh = ACTIVITY_ZH[state.activity] ?? state.activity;
  const placeZh = residentPlaceZh(world, state.placeId) ?? "镇上";
  const primarySkill = roleSkillLevel(skills, info.role);
  const topSkill = topSkills(skills, 1)[0] ?? null;
  const homeTier = homeTierDef(homeState?.tier ?? 1);
  const homeZh =
    HOME_ZH_NAMES[homeHouseholdNumber(info.homeId) - 1] ??
    HOME_NAMES[homeHouseholdNumber(info.homeId) - 1] ??
    info.homeId;
  const friendIds = dynamicFriendIds(relationships, prefs, 2);
  const rivalId = rivalIds(relationships, 1)[0] ?? null;
  const recentMemory = memory?.memories.slice().sort((a, b) => b.tick - a.tick || b.importance - a.importance)[0];

  if (topic === "greet") {
    segments.push(`现在是${PHASE_ZH[clock.phase] ?? clock.phase}，天气${WEATHER_ZH[weather] ?? weather}，我正${activityZh}。`);
    if (familiarity >= 30) {
      segments.push(`看到你来我很高兴，我们在镇上已经是熟人了。`);
    } else if (state.activity === "working") {
      segments.push(`手头的工作还顺利，${placeZh}今天挺忙的。`);
    } else {
      segments.push(pickLine(["镇上今天挺热闹的。", "欢迎在镇上多逛逛。", "有什么需要就问我。"], h, 2));
    }
  } else if (topic === "work") {
    const roleDef = ROLE_DEFS[info.role];
    if (roleDef.category === "worker" && roleDef.workplaceId !== null) {
      const wpZh = residentPlaceZh(world, roleDef.workplaceId) ?? roleDef.workplaceId;
      segments.push(
        state.activity === "working"
          ? `我在${wpZh}当${ROLE_ZH[info.role]}，现在正忙着${activityZh}。`
          : `我在${wpZh}当${ROLE_ZH[info.role]}，现在${activityZh}。`,
      );
      if (primarySkill > 0) {
        const skillId = ROLE_PRIMARY_SKILL[info.role];
        if (skillId !== null) {
          segments.push(`我的${SKILL_META[skillId].zh}已经练到${primarySkill}级了。`);
        }
      }
      if (economy !== undefined) {
        segments.push(`最近钱包里大概有${economy.wallet}枚硬币。`);
      }
    } else if (topSkill !== null && topSkill.level > 0) {
      segments.push(`我现在是${ROLE_ZH[info.role]}，平时最拿手的是${SKILL_META[topSkill.id].zh}（${topSkill.level}级）。`);
    } else {
      segments.push(`我现在是${ROLE_ZH[info.role]}，平时帮着家里和邻里做点事。`);
    }
  } else if (topic === "family") {
    const spouseName = family?.spouseId ? names.get(family.spouseId) ?? null : null;
    const childCount = family?.childrenIds.length ?? 0;
    const parentCount = family?.parentIds.length ?? 0;
    if (spouseName !== null) {
      segments.push(
        childCount > 0
          ? `我的伴侣是${spouseName}，我们有${childCount}个孩子。`
          : `我的伴侣是${spouseName}，我们两个人住在一起。`,
      );
    } else if (family?.widowed === true) {
      segments.push(`伴侣走后我一直一个人生活${childCount > 0 ? `，孩子们有${childCount}个` : ""}。`);
    } else {
      segments.push(
        childCount > 0
          ? `我现在单身，身边有${childCount}个孩子要照顾。`
          : `我现在还是单身，平时和家里人一起住。`,
      );
    }
    if (parentCount > 0) segments.push(`家里还有${parentCount}位长辈。`);
    segments.push(
      `我住在${homeZh}，${homeTier.zh}的舒适度是${homeState?.comfort ?? 0}。`,
    );
  } else if (topic === "town") {
    segments.push(`现在是${PHASE_ZH[clock.phase] ?? clock.phase}，天气${WEATHER_ZH[weather] ?? weather}。`);
    if (friendIds.length > 0) {
      const friendNames = friendIds.map((id) => names.get(id)).filter((v): v is string => typeof v === "string");
      if (friendNames.length > 0) segments.push(`我常和${friendNames.join("、")}来往。`);
    }
    if (rivalId !== null) {
      const rivalName = names.get(rivalId);
      if (rivalName !== undefined) segments.push(`不过我和${rivalName}不太合得来。`);
    }
    if (prefs !== undefined) {
      const fav = residentPlaceZh(world, prefs.favoriteLeisurePlace);
      if (fav !== null) segments.push(`我最喜欢去${fav}走走。`);
    }
    segments.push(`你作为访客在镇上已经有${standing}点声望了。`);
  } else if (topic === "mood") {
    segments.push(
      emotions !== undefined
        ? `我现在${moodZh}（${EMOTION_ZH[dominant]} ${dominantValue}，喜悦 ${emotions.joy}，生气 ${emotions.anger}）。`
        : `我现在${moodZh}。`,
    );
    if (needLines.length > 0) segments.push(`只是${needLines.join("、")}。`);
    if (recentMemory !== undefined) {
      const memoryText =
        recentMemory.summary ??
        `${recentMemory.kind === "work" ? "工作" : recentMemory.kind === "meal" ? "吃饭" : recentMemory.kind === "social" ? "社交" : "日常"}的片段`;
      segments.push(`最近印象最深的是：${memoryText}。`);
    } else {
      segments.push(`最近日子平平淡淡，没什么特别的事。`);
    }
  } else if (topic === "quest") {
    const mine = activeQuests.find((quest) => quest.giverId === info.id);
    if (mine !== undefined) {
      segments.push(`你正在帮我「${mine.title}」，进度${mine.progress}/${mine.target}。`);
    } else if (activeQuests.length > 0) {
      segments.push(`你手头还有${activeQuests.length}个委托在忙，完成后记得找委托人交付。`);
    } else {
      segments.push(`去广场或市政厅的告示板看看委托吧，也可以向我打听镇上的事。`);
    }
  } else if (topic === "help") {
    segments.push(
      indoorPlaceId !== null
        ? `你现在在${residentPlaceZh(world, indoorPlaceId) ?? indoorPlaceId}里，可以直接和这里的人交谈或交易。`
        : `想买东西可以进入集市、杂货铺、面包房、酒馆或裁缝铺，木工坊在门口交易。`,
    );
    segments.push(`广场和市政厅有委托告示板，也可以找镇民聊天或送礼增进感情。`);
  }

  if (moodZh !== "还算平静" && topic !== "mood") {
    segments.push(`我今天${moodZh}。`);
  }
  if (needLines.length > 0 && topic !== "mood" && h % 3 === 0) {
    segments.push(`说起来我${needLines[0]}。`);
  }
  const closingPool =
    standing >= 30
      ? ["很高兴能帮上你。", "有空常来坐坐。", "希望你在镇上过得愉快。"]
      : ["很高兴认识你。", "欢迎常来镇上。", "有需要随时来找我。"];
  segments.push(pickLine(closingPool, h, 3));
  const text = segments.join("");
  return text.length > DIALOGUE_MAX_CHARS ? text.slice(0, DIALOGUE_MAX_CHARS - 1) + "…" : text;
}

// ---------------------------------------------------------------------------
// Quest offer generation
// ---------------------------------------------------------------------------

export function buildQuestOffers(
  world: World,
  sim: TownSim,
  visitorKey: string,
  day: number,
  standing: number,
): QuestOffer[] {
  const residents = livingResidentRows(world);
  if (residents.length === 0) return [];
  const rng = mulberry32(
    hash32(sim.seed, hashString(visitorKey), day, 0x5157) >>> 0,
  );
  const templates = shuffled(QUEST_TEMPLATES, rng).slice(
    0,
    Math.min(QUEST_OFFER_COUNT, QUEST_TEMPLATES.length),
  );
  const residentOrder = shuffled(residents, rng);
  const usedGivers = new Set<string>();
  const offers: QuestOffer[] = [];
  for (let index = 0; index < templates.length; index += 1) {
    const template = templates[index]!;
    let giver: ResidentRow | undefined;
    if (template.id === "help_farmer") {
      giver = residentOrder.find(
        (row) => row.info.role === "farmer" && !usedGivers.has(row.info.id),
      );
    }
    const fallbackGiver =
      residentOrder.find((row) => !usedGivers.has(row.info.id)) ??
      residentOrder[index % residentOrder.length]!;
    const chosen = giver ?? fallbackGiver;
    usedGivers.add(chosen.info.id);
    const span = template.targetMax - template.targetMin + 1;
    const target =
      template.targetMin +
      (hash32(sim.seed, hashString(visitorKey), day, index, 0x7a2) % Math.max(1, span));
    let goodId: GoodId | undefined;
    if (template.id === "deliver_goods") {
      goodId =
        QUEST_DELIVER_GOODS[
          hash32(sim.seed, hashString(visitorKey), day, index, 0x600d) %
            QUEST_DELIVER_GOODS.length
        ]!;
    }
    const standingBonus = Math.min(4, Math.floor(Math.max(0, standing) / 25));
    const rewardCoins =
      template.rewardCoinsBase + template.rewardCoinsPerTarget * target + standingBonus;
    const giverName = chosen.info.name;
    let title: string;
    let description: string;
    switch (template.id) {
      case "deliver_goods": {
        const goodZh = GOOD_DEFS[goodId!].zh;
        title = `给${giverName}送${goodZh}`;
        description = `用 trade 的 gift 动作把 ${target} 份${goodZh}送给${giverName}。`;
        break;
      }
      case "meet_residents":
        title = `走访${target}位镇民`;
        description = `与镇上 ${target} 位不同的居民交谈（talk）。`;
        break;
      case "visit_places":
        title = `逛逛公共建筑`;
        description = `进入 ${target} 处不同的公共建筑参观（enter）。`;
        break;
      case "market_trade":
        title = `做${target}份买卖`;
        description = `在集市或商铺等交易场所买入/卖出共 ${target} 份货物（trade）。`;
        break;
      case "help_farmer":
        title = `帮农夫卖${target}份收成`;
        description = `在集市卖出 ${target} 份谷物或蔬菜（trade sell）。`;
        break;
      case "gift_resident":
        title = `送出${target}份心意`;
        description = `用 gift 向镇民赠送共 ${target} 份物品。`;
        break;
      case "town_tour":
        title = `小镇深度游（${target}处）`;
        description = `进入 ${target} 处不同的公共建筑参观（enter）。`;
        break;
    }
    offers.push({
      id: `q${day}-${index}-${template.id}`,
      templateId: template.id,
      giverId: chosen.info.id,
      giverName,
      title: title!,
      description: description!,
      target,
      ...(goodId !== undefined ? { goodId } : {}),
      rewardCoins,
      rewardStanding: template.rewardStanding,
      day,
    });
  }
  return offers;
}

function refreshOffersIfNeeded(
  world: World,
  sim: TownSim,
  visitorEid: EntityId,
  visitorKey: string,
  day: number,
  standing: number,
  current: VisitorQuestsComponent,
): VisitorQuestsComponent {
  if (current.offersDay === day) return current;
  const offers = buildQuestOffers(world, sim, visitorKey, day, standing);
  const next: VisitorQuestsComponent = {
    ...current,
    offersDay: day,
    offers,
  };
  world.setComponent(visitorEid, VisitorQuests, next);
  return next;
}

function cloneOffer(offer: QuestOffer): QuestOffer {
  return { ...offer, ...(offer.goodId !== undefined ? { goodId: offer.goodId } : {}) };
}

function cloneActiveQuest(quest: ActiveVisitorQuest): ActiveVisitorQuest {
  return {
    ...quest,
    progressIds: [...quest.progressIds],
    ...(quest.goodId !== undefined ? { goodId: quest.goodId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Quest progress hooks (talk / trade / gift / enter)
// ---------------------------------------------------------------------------

type QuestHookEvent =
  | { kind: "talk"; residentId: string }
  | { kind: "gift"; residentId: string; goodId: GoodId; qty: number }
  | { kind: "enter"; buildingId: string }
  | { kind: "trade"; action: "buy" | "sell"; venueId: string; goodId: GoodId; qty: number };

function advanceQuestProgress(
  world: World,
  ctx: GameContext,
  session: SessionInfo,
  visitorEid: EntityId,
  event: QuestHookEvent,
): void {
  const current = ensureVisitorQuests(world, visitorEid);
  if (current.active.length === 0) return;
  let dirty = false;
  const updated: ActiveVisitorQuest[] = [];
  const changed: ActiveVisitorQuest[] = [];
  for (const quest of current.active) {
    const next = cloneActiveQuest(quest);
    const beforeProgress = next.progress;
    const beforeIds = next.progressIds.length;
    if (event.kind === "talk" && next.templateId === "meet_residents") {
      if (!next.progressIds.includes(event.residentId)) {
        next.progressIds.push(event.residentId);
      }
      next.progress = Math.min(next.target, next.progressIds.length);
    } else if (event.kind === "gift") {
      if (
        next.templateId === "deliver_goods" &&
        next.goodId === event.goodId &&
        next.giverId === event.residentId
      ) {
        next.progress = Math.min(next.target, next.progress + event.qty);
      } else if (next.templateId === "gift_resident") {
        next.progress = Math.min(next.target, next.progress + event.qty);
      }
    } else if (
      event.kind === "enter" &&
      (next.templateId === "visit_places" || next.templateId === "town_tour")
    ) {
      if (!next.progressIds.includes(event.buildingId)) {
        next.progressIds.push(event.buildingId);
      }
      next.progress = Math.min(next.target, next.progressIds.length);
    } else if (event.kind === "trade") {
      if (next.templateId === "market_trade") {
        next.progress = Math.min(next.target, next.progress + event.qty);
      } else if (
        next.templateId === "help_farmer" &&
        event.action === "sell" &&
        event.venueId === "market" &&
        (QUEST_FARMER_GOODS as readonly string[]).includes(event.goodId)
      ) {
        next.progress = Math.min(next.target, next.progress + event.qty);
      }
    }
    const didChange =
      next.progress !== beforeProgress || next.progressIds.length !== beforeIds;
    if (didChange) {
      dirty = true;
      changed.push(next);
      updated.push(next);
    } else {
      updated.push(next);
    }
  }
  if (!dirty) return;
  world.setComponent(visitorEid, VisitorQuests, { ...current, active: updated });
  for (const quest of changed) {
    emitQuest(ctx, session, {
      action: "progress",
      ok: true,
      questId: quest.id,
      templateId: quest.templateId,
      title: quest.title,
      progress: quest.progress,
      target: quest.target,
      ready: quest.progress >= quest.target,
      tick: ctx.tick,
    });
  }
}

/** Hook called by the `enter` command after a successful visitor interior entry. */
export function onVisitorEnteredBuilding(
  ctx: GameContext,
  session: SessionInfo,
  visitorEid: EntityId,
  buildingId: string,
): void {
  if (!ctx.world.hasComponent(visitorEid, VisitorQuests)) return;
  advanceQuestProgress(ctx.world, ctx, session, visitorEid, { kind: "enter", buildingId });
}

// ---------------------------------------------------------------------------
// `talk` command
// ---------------------------------------------------------------------------

export function townTalkCommand(sim: TownSim): CommandHandler {
  return (ctx: GameContext, session: SessionInfo, payload: unknown): void => {
    const { world } = ctx;
    if (!isPlainObject(payload)) {
      emitDialogue(ctx, session, {
        action: "talk",
        ok: false,
        reason: "invalid_payload",
        tick: ctx.tick,
      });
      return;
    }
    const rawId = payload.residentId;
    const rawName = payload.name;
    const rawTopic = payload.topic;
    if (rawId !== undefined && (typeof rawId !== "string" || rawId.trim().length > 64)) {
      emitDialogue(ctx, session, { action: "talk", ok: false, reason: "invalid_payload", tick: ctx.tick });
      return;
    }
    if (rawName !== undefined && (typeof rawName !== "string" || rawName.trim().length > 40)) {
      emitDialogue(ctx, session, { action: "talk", ok: false, reason: "invalid_payload", tick: ctx.tick });
      return;
    }
    const residentIdRaw = typeof rawId === "string" ? rawId.trim() : undefined;
    const nameRaw = typeof rawName === "string" ? rawName.trim() : undefined;
    if ((residentIdRaw === undefined || residentIdRaw.length === 0) &&
        (nameRaw === undefined || nameRaw.length === 0)) {
      emitDialogue(ctx, session, { action: "talk", ok: false, reason: "invalid_payload", tick: ctx.tick });
      return;
    }
    let topic: InteractionTopic = "greet";
    if (rawTopic !== undefined && rawTopic !== null && rawTopic !== "") {
      if (typeof rawTopic !== "string" || rawTopic.trim().length > 24) {
        emitDialogue(ctx, session, { action: "talk", ok: false, reason: "invalid_payload", tick: ctx.tick });
        return;
      }
      const normalized = rawTopic.trim().toLowerCase();
      if (!(INTERACTION_TOPICS as readonly string[]).includes(normalized)) {
        emitDialogue(ctx, session, {
          action: "talk",
          ok: false,
          topic: normalized,
          reason: "unknown_topic",
          tick: ctx.tick,
        });
        return;
      }
      topic = normalized as InteractionTopic;
    }
    const eid = session.entityId;
    if (eid === null || !world.hasEntity(eid)) {
      emitDialogue(ctx, session, { action: "talk", ok: false, reason: "no_session_entity", tick: ctx.tick });
      return;
    }
    if (!world.hasComponent(eid, VisitorInfo)) {
      emitDialogue(ctx, session, { action: "talk", ok: false, reason: "not_visitor", tick: ctx.tick });
      return;
    }
    if (!isTownActorAlive(world, eid)) {
      emitDialogue(ctx, session, { action: "talk", ok: false, reason: "dead", tick: ctx.tick });
      return;
    }
    const target = resolveResidentTarget(
      world,
      residentIdRaw !== undefined && residentIdRaw.length > 0 ? residentIdRaw : undefined,
      nameRaw !== undefined && nameRaw.length > 0 ? nameRaw : undefined,
    );
    if (target === null) {
      emitDialogue(ctx, session, {
        action: "talk",
        ok: false,
        topic,
        residentId: residentIdRaw ?? null,
        residentName: nameRaw ?? null,
        reason: "unknown_resident",
        tick: ctx.tick,
      });
      return;
    }
    const reach = checkResidentReachability(world, eid, target.eid, TALK_RADIUS, true);
    if (!reach.ok) {
      emitDialogue(ctx, session, {
        action: "talk",
        ok: false,
        topic,
        residentId: target.info.id,
        residentName: target.info.name,
        reason: reach.reason,
        tick: ctx.tick,
      });
      return;
    }
    const runtime = world.getComponent(eid, VisitorInteractionRuntime);
    const lastTalk = runtime?.lastTalkTick ?? -100000;
    const lastResidentTalk = runtime?.talkCooldownByResident[target.info.id] ?? -100000;
    const visitorWait = TALK_VISITOR_COOLDOWN_TICKS - (ctx.tick - lastTalk);
    const residentWait = TALK_RESIDENT_COOLDOWN_TICKS - (ctx.tick - lastResidentTalk);
    if (visitorWait > 0 || residentWait > 0) {
      emitDialogue(ctx, session, {
        action: "talk",
        ok: false,
        topic,
        residentId: target.info.id,
        residentName: target.info.name,
        reason: "cooldown",
        retryAfterTicks: Math.max(visitorWait, residentWait),
        tick: ctx.tick,
      });
      return;
    }
    const profile = ensureVisitorProfile(world, sim, eid, session.participantKey);
    ensureVisitorQuests(world, eid);
    const visitorKey = visitorNameFor(world, eid, session.participantKey);
    const day = dayForTick(ctx.tick);
    const bondsBefore = world.getComponent(target.eid, ResidentVisitorBonds);
    const bondBefore = getVisitorBond(bondsBefore, visitorKey);
    const state = world.getComponent(target.eid, ResidentState);
    const emotionsBefore = world.getComponent(target.eid, Emotions);
    const needs = world.getComponent(target.eid, ResidentNeeds);
    const prefs = world.getComponent(target.eid, ResidentPreferences);
    const family = world.getComponent(target.eid, ResidentFamily);
    const skills = world.getComponent(target.eid, ResidentSkills);
    const memory = world.getComponent(target.eid, ResidentMemory);
    const relationships = world.getComponent(target.eid, ResidentRelationships);
    const economy = world.getComponent(target.eid, ResidentEconomy);
    const worldEid = getWorldEntity(world);
    const homeState = world.getComponent(worldEid, TownInteriors)?.buildings[target.info.homeId];
    const quests = ensureVisitorQuests(world, eid);
    const visitorIndoor = world.getComponent(eid, VisitorIndoor);
    const indoorPlaceId = visitorIndoor?.buildingId ?? null;

    const text = buildDialogueText({
      world,
      sim,
      residentEid: target.eid,
      info: target.info,
      state: state ?? {
        activity: "leisure",
        goal: "leisure",
        placeId: null,
        brain: "bt",
        indoor: false,
      },
      needs,
      prefs,
      emotions: emotionsBefore,
      family,
      skills,
      memory,
      relationships,
      economy,
      homeState,
      visitorName: visitorKey,
      standing: profile.standing,
      bond: bondBefore,
      topic,
      tick: ctx.tick,
      indoorPlaceId,
      activeQuests: quests.active,
    });

    // Bond growth (bounded, deterministic).
    const existingBond = bondBefore !== undefined;
    const positiveMood = (emotionsBefore?.joy ?? 50) >= 40;
    const socialite = prefs?.trait === "socialite";
    const bondResult = updateVisitorBond(world, target.eid, visitorKey, day, ctx.tick, {
      familiarity: existingBond ? 2 : 3,
      trust: topic === "family" || topic === "quest" || topic === "help" ? 2 : 1,
      affection: positiveMood || socialite ? 2 : 1,
      talkCount: 1,
    });
    const bond = bondResult.edge;

    // Resident small emotion response + memory.
    let mood: string | null = null;
    if (emotionsBefore !== undefined) {
      const delta: Partial<EmotionsComponent> = { joy: 1 };
      const dominant = dominantEmotion(emotionsBefore);
      if (dominant === "anger" && emotionsBefore.anger >= 55 && topic === "mood") {
        delta.anger = -1;
      } else if (dominant === "sadness" && emotionsBefore.sadness >= 50 && (topic === "mood" || topic === "family")) {
        delta.sadness = -1;
        delta.joy = 2;
      } else if (dominant === "fear" && emotionsBefore.fear >= 50 && topic === "greet") {
        delta.fear = -1;
      } else if (dominant === "disgust" && emotionsBefore.disgust >= 50 && topic === "help") {
        delta.disgust = -1;
      }
      const nextEmotions = nudgeEmotions(world, target.eid, emotionsBefore, delta);
      mood = dominantEmotion(nextEmotions);
    }
    const memoryPlace = state?.placeId ?? indoorPlaceId;
    recordResidentMemory(world, target.eid, {
      tick: ctx.tick,
      kind: "social",
      importance: 13 + Math.min(5, Math.floor((bondBefore?.familiarity ?? 0) / 10)) + (topic === "mood" || topic === "family" ? 2 : 0),
      valence: clampInt(
        6 + Math.floor(((emotionsBefore?.joy ?? 50) - 40) / 10) + Math.floor(profile.standing / 25) + (existingBond ? 2 : 0),
        -20,
        30,
      ),
      ...(memoryPlace !== null ? { placeId: memoryPlace } : {}),
      summary: `与访客${visitorKey}聊了${TOPIC_ZH_FALLBACK[topic]}`,
    });

    // Visitor profile/standing/stats.
    const standingGain = bondResult.created ? 1 : 0;
    const nextProfile: VisitorProfileComponent = {
      ...profile,
      standing: clampInt(profile.standing + standingGain, 0, 100),
      talks: profile.talks + 1,
    };
    world.setComponent(eid, VisitorProfile, nextProfile);
    const runtimeNext = ensureVisitorRuntime(world, eid);
    const cooldownMap: Record<string, number> = { ...runtimeNext.talkCooldownByResident, [target.info.id]: ctx.tick };
    const prunedEntries = Object.entries(cooldownMap)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 16);
    world.setComponent(eid, VisitorInteractionRuntime, {
      ...runtimeNext,
      lastTalkTick: ctx.tick,
      talkCooldownByResident: Object.fromEntries(prunedEntries),
    });
    updateTownStatsSafe(world, {
      visitorTalks: 1,
    });

    emitDialogue(ctx, session, {
      action: "talk",
      ok: true,
      residentId: target.info.id,
      residentName: target.info.name,
      topic,
      text,
      affinity: bond.familiarity,
      bond: {
        familiarity: bond.familiarity,
        trust: bond.trust,
        affection: bond.affection,
        talkCount: bond.talkCount,
      },
      standing: nextProfile.standing,
      ...(mood !== null ? { mood } : {}),
      tick: ctx.tick,
    });
    advanceQuestProgress(world, ctx, session, eid, { kind: "talk", residentId: target.info.id });
  };
}

function updateTownStatsSafe(
  world: World,
  delta: Partial<Record<keyof import("./components.js").TownStatsComponent, number>>,
): void {
  const patch = statsPatch(world, delta);
  if (Object.keys(patch).length === 0) return;
  const worldEid = getWorldEntity(world);
  const current = world.getComponent(worldEid, TownStats);
  if (current === undefined) return;
  world.setComponent(worldEid, TownStats, { ...current, ...patch });
}

// ---------------------------------------------------------------------------
// Trade / gift helpers
// ---------------------------------------------------------------------------

type TradeFailureReason =
  | "invalid_payload"
  | "no_session_entity"
  | "not_visitor"
  | "unknown_action"
  | "unknown_good"
  | "invalid_qty"
  | "unknown_venue"
  | "not_at_venue"
  | "not_inside"
  | "too_far"
  | "closed"
  | "unknown_resident"
  | "resident_not_here"
  | "resident_indoors"
  | "sleeping"
  | "commuting"
  | "cooldown"
  | "insufficient_funds"
  | "insufficient_stock"
  | "inventory_full"
  | "inventory_stack_full"
  | "insufficient_items"
  | "venue_does_not_buy"
  | "venue_stock_full"
  | "venue_cash_low";

type VenueAccess =
  | { ok: true; venue: TradeVenueDef }
  | { ok: false; reason: TradeFailureReason };

function venueAccount(economy: import("./components.js").TownEconomyComponent, venueId: TradeVenueId): WorkplaceEconomyState {
  if (venueId === "market") return economy.market;
  let wp = economy.workplaces[venueId];
  if (wp === undefined) {
    wp = { cash: 0, stock: {} };
    economy.workplaces[venueId] = wp;
  }
  return wp;
}

function venueBuyStockCap(
  economy: import("./components.js").TownEconomyComponent,
  venueId: TradeVenueId,
  good: GoodId,
): number {
  if (venueId === "market") return marketStockCap(economy, good);
  if (venueId === "shop") {
    const factor = good === "furniture" ? 0.4 : 0.6;
    return Math.max(1, Math.round(GOOD_DEFS[good].targetStock * economy.populationScale * factor));
  }
  return workplaceStockCap(economy, good);
}

function venueBuyAvailable(
  economy: import("./components.js").TownEconomyComponent,
  venueId: TradeVenueId,
  good: GoodId,
): number {
  const account = venueAccount(economy, venueId);
  const stock = stockOf(account.stock, good);
  if (venueId === "market") {
    return Math.max(0, stock - productionReserve(economy, good));
  }
  return stock;
}

function resolveVenueAccess(
  world: World,
  sim: TownSim,
  visitorEid: EntityId,
  tick: number,
  requestedBuildingId: string | undefined,
): VenueAccess {
  const clock = clockForTick(tick);
  const indoor = world.getComponent(visitorEid, VisitorIndoor);
  const transform = world.getTransform(visitorEid);
  const isOpen = (venue: TradeVenueDef): boolean => {
    const def = INTERIOR_DEFS[venue.buildingId];
    if (def === undefined) return false;
    return isInteriorOpenAt(def, clock.minuteOfDay, clock.weekday);
  };
  const doorDistance = (venue: TradeVenueDef): number => {
    const door = doorCenterFor(sim, venue.buildingId);
    if (door === null || transform === undefined) return Infinity;
    return Math.hypot(transform.x - door.x, transform.y - door.y);
  };

  if (requestedBuildingId !== undefined) {
    const venue = tradeVenueDefFor(requestedBuildingId);
    if (venue === undefined) return { ok: false, reason: "unknown_venue" };
    if (!isOpen(venue)) return { ok: false, reason: "closed" };
    if (venue.requiresInside) {
      if (indoor !== undefined) {
        if (indoor.buildingId === venue.buildingId) return { ok: true, venue };
        return { ok: false, reason: "not_at_venue" };
      }
      if (doorDistance(venue) > TRADE_DOOR_RADIUS + 1e-9) {
        return { ok: false, reason: "too_far" };
      }
      return { ok: false, reason: "not_inside" };
    }
    // Door-trade workshop (carpentry, staff-only interior).
    if (indoor !== undefined) return { ok: false, reason: "not_inside" };
    if (doorDistance(venue) > TRADE_DOOR_RADIUS + 1e-9) {
      return { ok: false, reason: "too_far" };
    }
    return { ok: true, venue };
  }

  // Infer venue from current location.
  if (indoor !== undefined) {
    const venue = tradeVenueDefFor(indoor.buildingId);
    if (venue === undefined || !venue.requiresInside) {
      return { ok: false, reason: "not_at_venue" };
    }
    if (!isOpen(venue)) return { ok: false, reason: "closed" };
    return { ok: true, venue };
  }
  if (transform === undefined) return { ok: false, reason: "too_far" };
  for (const venue of TRADE_VENUE_DEFS) {
    if (venue.requiresInside) continue;
    if (doorDistance(venue) <= TRADE_DOOR_RADIUS + 1e-9) {
      if (!isOpen(venue)) return { ok: false, reason: "closed" };
      return { ok: true, venue };
    }
  }
  for (const venue of TRADE_VENUE_DEFS) {
    if (!venue.requiresInside) continue;
    if (doorDistance(venue) <= TRADE_DOOR_RADIUS + 1e-9) {
      if (!isOpen(venue)) return { ok: false, reason: "closed" };
      return { ok: false, reason: "not_inside" };
    }
  }
  return { ok: false, reason: "too_far" };
}

// ---------------------------------------------------------------------------
// `trade` command (buy / sell / gift / list)
// ---------------------------------------------------------------------------

export function townTradeCommand(sim: TownSim): CommandHandler {
  return (ctx: GameContext, session: SessionInfo, payload: unknown): void => {
    const { world } = ctx;
    if (!isPlainObject(payload) || typeof payload.action !== "string") {
      emitTrade(ctx, session, { action: "trade", ok: false, reason: "invalid_payload", tick: ctx.tick });
      return;
    }
    const action = payload.action.trim().toLowerCase();
    if (action !== "buy" && action !== "sell" && action !== "gift" && action !== "list") {
      emitTrade(ctx, session, {
        action: "trade",
        ok: false,
        requestedAction: action.slice(0, 24),
        reason: "unknown_action",
        tick: ctx.tick,
      });
      return;
    }
    const eid = session.entityId;
    if (eid === null || !world.hasEntity(eid)) {
      emitTrade(ctx, session, { action, ok: false, reason: "no_session_entity", tick: ctx.tick });
      return;
    }
    if (!world.hasComponent(eid, VisitorInfo)) {
      emitTrade(ctx, session, { action, ok: false, reason: "not_visitor", tick: ctx.tick });
      return;
    }
    if (!isTownActorAlive(world, eid)) {
      emitTrade(ctx, session, { action, ok: false, reason: "dead", tick: ctx.tick });
      return;
    }
    // Optional shared payload fields.
    let buildingIdRaw: string | undefined;
    if (payload.buildingId !== undefined) {
      if (typeof payload.buildingId !== "string" || payload.buildingId.trim().length > 64) {
        emitTrade(ctx, session, { action, ok: false, reason: "invalid_payload", tick: ctx.tick });
        return;
      }
      buildingIdRaw = payload.buildingId.trim();
    }
    const rawQty = payload.qty;
    let qty = 1;
    if (rawQty !== undefined) {
      if (
        typeof rawQty !== "number" ||
        !Number.isInteger(rawQty) ||
        rawQty < 1 ||
        rawQty > TRADE_MAX_QTY
      ) {
        emitTrade(ctx, session, { action, ok: false, reason: "invalid_qty", tick: ctx.tick });
        return;
      }
      qty = rawQty;
    }
    if (action === "list") {
      const profile = ensureVisitorProfile(world, sim, eid, session.participantKey);
      const economy = ensureEconomy(world, sim);
      const clock = clockForTick(ctx.tick);
      const inventory = normalizeInventory(profile.inventory);
      const indoor = world.getComponent(eid, VisitorIndoor);
      const accessibleVenueId =
        indoor !== undefined && tradeVenueDefFor(indoor.buildingId)?.requiresInside
          ? tradeVenueDefFor(indoor.buildingId)!.id
          : null;
      const venues = TRADE_VENUE_DEFS.map((venue) => {
        const def = INTERIOR_DEFS[venue.buildingId];
        const open = def !== undefined && isInteriorOpenAt(def, clock.minuteOfDay, clock.weekday);
        const account = venueAccount(economy, venue.id);
        const sells: Array<{ goodId: GoodId; price: number; stock: number }> = [];
        for (const good of GOOD_IDS) {
          const stock = venueBuyAvailable(economy, venue.id, good);
          if (stock <= 0) continue;
          sells.push({
            goodId: good,
            price: retailPrice(economy, venue.id, good),
            stock,
          });
        }
        const buys = venue.buys.map((good) => ({
          goodId: good,
          price: wholesalePrice(economy, good),
          stock: stockOf(account.stock, good),
          cap: venueBuyStockCap(economy, venue.id, good),
        }));
        return {
          id: venue.id,
          buildingId: venue.buildingId,
          name: venue.name,
          zh: venue.zh,
          requiresInside: venue.requiresInside,
          open,
          sells,
          buys,
        };
      });
      emitTrade(ctx, session, {
        action: "list",
        ok: true,
        wallet: profile.wallet,
        inventory,
        inventoryUnits: inventoryUnits(inventory),
        maxUnits: VISITOR_INVENTORY_MAX_UNITS,
        maxStack: VISITOR_INVENTORY_MAX_STACK,
        standing: profile.standing,
        accessibleVenueId,
        venues,
        tick: ctx.tick,
      });
      return;
    }

    const runtime = world.getComponent(eid, VisitorInteractionRuntime);
    const lastTrade = runtime?.lastTradeTick ?? -100000;
    const wait = TRADE_VISITOR_COOLDOWN_TICKS - (ctx.tick - lastTrade);
    if (wait > 0) {
      emitTrade(ctx, session, {
        action,
        ok: false,
        reason: "cooldown",
        retryAfterTicks: wait,
        tick: ctx.tick,
      });
      return;
    }

    if (typeof payload.goodId !== "string" || payload.goodId.trim().length === 0) {
      emitTrade(ctx, session, { action, ok: false, reason: "invalid_payload", tick: ctx.tick });
      return;
    }
    const goodRaw = payload.goodId.trim();
    if (goodRaw.length > 32) {
      emitTrade(ctx, session, { action, ok: false, reason: "unknown_good", tick: ctx.tick });
      return;
    }
    if (!isGoodId(goodRaw)) {
      emitTrade(ctx, session, { action, ok: false, reason: "unknown_good", tick: ctx.tick });
      return;
    }
    const good = goodRaw;

    if (action === "gift") {
      const rawResidentId = payload.residentId;
      const rawName = payload.name;
      if (rawResidentId !== undefined && (typeof rawResidentId !== "string" || rawResidentId.trim().length > 64)) {
        emitTrade(ctx, session, { action: "gift", ok: false, reason: "invalid_payload", tick: ctx.tick });
        return;
      }
      if (rawName !== undefined && (typeof rawName !== "string" || rawName.trim().length > 40)) {
        emitTrade(ctx, session, { action: "gift", ok: false, reason: "invalid_payload", tick: ctx.tick });
        return;
      }
      const residentIdRaw = typeof rawResidentId === "string" ? rawResidentId.trim() : undefined;
      const nameRaw = typeof rawName === "string" ? rawName.trim() : undefined;
      if ((residentIdRaw === undefined || residentIdRaw.length === 0) &&
          (nameRaw === undefined || nameRaw.length === 0)) {
        emitTrade(ctx, session, { action: "gift", ok: false, reason: "invalid_payload", tick: ctx.tick });
        return;
      }
      const target = resolveResidentTarget(
        world,
        residentIdRaw !== undefined && residentIdRaw.length > 0 ? residentIdRaw : undefined,
        nameRaw !== undefined && nameRaw.length > 0 ? nameRaw : undefined,
      );
      if (target === null) {
        emitTrade(ctx, session, { action: "gift", ok: false, goodId: good, qty, reason: "unknown_resident", tick: ctx.tick });
        return;
      }
      const reach = checkResidentReachability(world, eid, target.eid, TALK_RADIUS, true);
      if (!reach.ok) {
        emitTrade(ctx, session, {
          action: "gift",
          ok: false,
          goodId: good,
          qty,
          residentId: target.info.id,
          residentName: target.info.name,
          reason: reach.reason,
          tick: ctx.tick,
        });
        return;
      }
      const profile = ensureVisitorProfile(world, sim, eid, session.participantKey);
      const inventory = normalizeInventory(profile.inventory);
      if (stockOf(inventory, good) < qty) {
        emitTrade(ctx, session, {
          action: "gift",
          ok: false,
          goodId: good,
          qty,
          residentId: target.info.id,
          residentName: target.info.name,
          reason: "insufficient_items",
          available: stockOf(inventory, good),
          tick: ctx.tick,
        });
        return;
      }
      const visitorKey = visitorNameFor(world, eid, session.participantKey);
      const day = dayForTick(ctx.tick);
      removeStock(inventory, good, qty);
      const economy = cloneEconomy(ensureEconomy(world, sim));
      let pantry = economy.households[target.info.homeId];
      if (pantry === undefined) {
        pantry = { stock: {} };
        economy.households[target.info.homeId] = pantry;
      }
      addStock(pantry.stock, good, qty);
      const bondResult = updateVisitorBond(world, target.eid, visitorKey, day, ctx.tick, {
        familiarity: 2,
        trust: 1 + Math.min(3, qty),
        affection: 2 + Math.min(2, qty),
        gifts: 1,
      });
      const bond = bondResult.edge;
      const nextStanding = clampInt(profile.standing + 1, 0, 100);
      const nextProfile: VisitorProfileComponent = {
        ...profile,
        inventory,
        standing: nextStanding,
        gifts: profile.gifts + 1,
      };
      world.setComponent(eid, VisitorProfile, nextProfile);
      const emotions = world.getComponent(target.eid, Emotions);
      if (emotions !== undefined) {
        const delta: Partial<EmotionsComponent> = { joy: 2 + Math.min(3, qty) };
        if (emotions.sadness >= 45) delta.sadness = -1;
        nudgeEmotions(world, target.eid, emotions, delta);
      }
      const state = world.getComponent(target.eid, ResidentState);
      const placeId = state?.placeId ?? null;
      recordResidentMemory(world, target.eid, {
        tick: ctx.tick,
        kind: "help",
        importance: 20 + Math.min(4, qty),
        valence: 18,
        ...(placeId !== null ? { placeId } : {}),
        summary: `收到访客${visitorKey}赠送的${GOOD_DEFS[good].zh}x${qty}`,
      });
      const patch = statsPatch(world, { visitorGifts: 1 });
      writeTownEconomy(world, economy, patch);
      const runtimeNext = ensureVisitorRuntime(world, eid);
      world.setComponent(eid, VisitorInteractionRuntime, {
        ...runtimeNext,
        lastTradeTick: ctx.tick,
      });
      const thankHash = hash32(
        sim.seed,
        hashString(visitorKey),
        hashString(target.info.id),
        hashString(good),
        ctx.tick,
      );
      const thanks = pickLine(
        [
          `谢谢你的${GOOD_DEFS[good].zh}，${visitorKey}！`,
          `${GOOD_DEFS[good].zh}真不错，太感谢了，${visitorKey}。`,
          `这份${GOOD_DEFS[good].zh}我收下了，谢谢你，${visitorKey}。`,
        ],
        thankHash,
      );
      emitTrade(ctx, session, {
        action: "gift",
        ok: true,
        goodId: good,
        qty,
        residentId: target.info.id,
        residentName: target.info.name,
        text: thanks,
        bond: {
          familiarity: bond.familiarity,
          trust: bond.trust,
          affection: bond.affection,
          gifts: bond.gifts,
        },
        standing: nextStanding,
        inventory,
        tick: ctx.tick,
      });
      advanceQuestProgress(world, ctx, session, eid, {
        kind: "gift",
        residentId: target.info.id,
        goodId: good,
        qty,
      });
      return;
    }

    // buy / sell: resolve venue access.
    const access = resolveVenueAccess(world, sim, eid, ctx.tick, buildingIdRaw);
    if (!access.ok) {
      emitTrade(ctx, session, {
        action,
        ok: false,
        goodId: good,
        qty,
        ...(buildingIdRaw !== undefined ? { buildingId: buildingIdRaw } : {}),
        reason: access.reason,
        tick: ctx.tick,
      });
      return;
    }
    const venue = access.venue;
    const profile = ensureVisitorProfile(world, sim, eid, session.participantKey);
    const inventory = normalizeInventory(profile.inventory);
    const economy = cloneEconomy(ensureEconomy(world, sim));
    const account = venueAccount(economy, venue.id);

    if (action === "buy") {
      const available = venueBuyAvailable(economy, venue.id, good);
      if (available < qty) {
        emitTrade(ctx, session, {
          action: "buy",
          ok: false,
          venueId: venue.id,
          goodId: good,
          qty,
          available,
          reason: "insufficient_stock",
          tick: ctx.tick,
        });
        return;
      }
      const unitPrice = retailPrice(economy, venue.id, good);
      const total = unitPrice * qty;
      if (profile.wallet < total) {
        emitTrade(ctx, session, {
          action: "buy",
          ok: false,
          venueId: venue.id,
          goodId: good,
          qty,
          unitPrice,
          total,
          wallet: profile.wallet,
          reason: "insufficient_funds",
          tick: ctx.tick,
        });
        return;
      }
      if (stockOf(inventory, good) + qty > VISITOR_INVENTORY_MAX_STACK) {
        emitTrade(ctx, session, {
          action: "buy",
          ok: false,
          venueId: venue.id,
          goodId: good,
          qty,
          reason: "inventory_stack_full",
          maxStack: VISITOR_INVENTORY_MAX_STACK,
          tick: ctx.tick,
        });
        return;
      }
      if (inventoryUnits(inventory) + qty > VISITOR_INVENTORY_MAX_UNITS) {
        emitTrade(ctx, session, {
          action: "buy",
          ok: false,
          venueId: venue.id,
          goodId: good,
          qty,
          reason: "inventory_full",
          maxUnits: VISITOR_INVENTORY_MAX_UNITS,
          tick: ctx.tick,
        });
        return;
      }
      removeStock(account.stock, good, qty);
      account.cash += total;
      addStock(inventory, good, qty);
      const nextProfile: VisitorProfileComponent = {
        ...profile,
        wallet: profile.wallet - total,
        inventory,
        totalSpent: profile.totalSpent + total,
        trades: profile.trades + 1,
      };
      world.setComponent(eid, VisitorProfile, nextProfile);
      const patch = statsPatch(world, {
        visitorTrades: 1,
        visitorCoinsSpent: total,
      });
      writeTownEconomy(world, economy, patch);
      const runtimeNext = ensureVisitorRuntime(world, eid);
      world.setComponent(eid, VisitorInteractionRuntime, {
        ...runtimeNext,
        lastTradeTick: ctx.tick,
      });
      emitTrade(ctx, session, {
        action: "buy",
        ok: true,
        venueId: venue.id,
        buildingId: venue.buildingId,
        goodId: good,
        qty,
        unitPrice,
        total,
        wallet: nextProfile.wallet,
        inventory,
        inventoryUnits: inventoryUnits(inventory),
        stock: stockOf(account.stock, good),
        tick: ctx.tick,
      });
      advanceQuestProgress(world, ctx, session, eid, {
        kind: "trade",
        action: "buy",
        venueId: venue.id,
        goodId: good,
        qty,
      });
      return;
    }

    // sell
    if (!venue.buys.includes(good)) {
      emitTrade(ctx, session, {
        action: "sell",
        ok: false,
        venueId: venue.id,
        goodId: good,
        qty,
        reason: "venue_does_not_buy",
        tick: ctx.tick,
      });
      return;
    }
    const have = stockOf(inventory, good);
    if (have < qty) {
      emitTrade(ctx, session, {
        action: "sell",
        ok: false,
        venueId: venue.id,
        goodId: good,
        qty,
        available: have,
        reason: "insufficient_items",
        tick: ctx.tick,
      });
      return;
    }
    const cap = venueBuyStockCap(economy, venue.id, good);
    const currentStock = stockOf(account.stock, good);
    if (currentStock + qty > cap) {
      emitTrade(ctx, session, {
        action: "sell",
        ok: false,
        venueId: venue.id,
        goodId: good,
        qty,
        capacity: cap,
        stock: currentStock,
        reason: "venue_stock_full",
        tick: ctx.tick,
      });
      return;
    }
    const unitPrice = wholesalePrice(economy, good);
    const total = unitPrice * qty;
    if (account.cash < total) {
      emitTrade(ctx, session, {
        action: "sell",
        ok: false,
        venueId: venue.id,
        goodId: good,
        qty,
        unitPrice,
        total,
        availableCash: account.cash,
        reason: "venue_cash_low",
        tick: ctx.tick,
      });
      return;
    }
    removeStock(inventory, good, qty);
    addStock(account.stock, good, qty);
    account.cash -= total;
    const nextProfile: VisitorProfileComponent = {
      ...profile,
      wallet: profile.wallet + total,
      inventory,
      totalEarned: profile.totalEarned + total,
      trades: profile.trades + 1,
    };
    world.setComponent(eid, VisitorProfile, nextProfile);
    const patch = statsPatch(world, {
      visitorTrades: 1,
      visitorCoinsEarned: total,
    });
    writeTownEconomy(world, economy, patch);
    const runtimeNext = ensureVisitorRuntime(world, eid);
    world.setComponent(eid, VisitorInteractionRuntime, {
      ...runtimeNext,
      lastTradeTick: ctx.tick,
    });
    emitTrade(ctx, session, {
      action: "sell",
      ok: true,
      venueId: venue.id,
      buildingId: venue.buildingId,
      goodId: good,
      qty,
      unitPrice,
      total,
      wallet: nextProfile.wallet,
      inventory,
      inventoryUnits: inventoryUnits(inventory),
      stock: stockOf(account.stock, good),
      tick: ctx.tick,
    });
    advanceQuestProgress(world, ctx, session, eid, {
      kind: "trade",
      action: "sell",
      venueId: venue.id,
      goodId: good,
      qty,
    });
  };
}

// ---------------------------------------------------------------------------
// `quest` command (list / accept / abandon / turnin)
// ---------------------------------------------------------------------------

export function townQuestCommand(sim: TownSim): CommandHandler {
  return (ctx: GameContext, session: SessionInfo, payload: unknown): void => {
    const { world } = ctx;
    if (!isPlainObject(payload) || typeof payload.action !== "string") {
      emitQuest(ctx, session, { action: "quest", ok: false, reason: "invalid_payload", tick: ctx.tick });
      return;
    }
    const action = payload.action.trim().toLowerCase();
    if (action !== "list" && action !== "accept" && action !== "abandon" && action !== "turnin") {
      emitQuest(ctx, session, {
        action: "quest",
        ok: false,
        requestedAction: action.slice(0, 24),
        reason: "unknown_action",
        tick: ctx.tick,
      });
      return;
    }
    let questId: string | undefined;
    if (action !== "list") {
      if (
        typeof payload.questId !== "string" ||
        payload.questId.trim().length === 0 ||
        payload.questId.trim().length > 80
      ) {
        emitQuest(ctx, session, { action, ok: false, reason: "invalid_payload", tick: ctx.tick });
        return;
      }
      questId = payload.questId.trim();
    }
    const eid = session.entityId;
    if (eid === null || !world.hasEntity(eid)) {
      emitQuest(ctx, session, { action, ok: false, reason: "no_session_entity", tick: ctx.tick });
      return;
    }
    if (!world.hasComponent(eid, VisitorInfo)) {
      emitQuest(ctx, session, { action, ok: false, reason: "not_visitor", tick: ctx.tick });
      return;
    }
    if (!isTownActorAlive(world, eid)) {
      emitQuest(ctx, session, { action, ok: false, reason: "dead", tick: ctx.tick });
      return;
    }
    const runtime = world.getComponent(eid, VisitorInteractionRuntime);
    const lastQuest = runtime?.lastQuestTick ?? -100000;
    const wait = QUEST_VISITOR_COOLDOWN_TICKS - (ctx.tick - lastQuest);
    if (wait > 0) {
      emitQuest(ctx, session, {
        action,
        ok: false,
        ...(questId !== undefined ? { questId } : {}),
        reason: "cooldown",
        retryAfterTicks: wait,
        tick: ctx.tick,
      });
      return;
    }
    const profile = ensureVisitorProfile(world, sim, eid, session.participantKey);
    const visitorKey = visitorNameFor(world, eid, session.participantKey);
    const day = dayForTick(ctx.tick);
    const currentQuestsRaw = ensureVisitorQuests(world, eid);
    const currentQuests = refreshOffersIfNeeded(
      world,
      sim,
      eid,
      visitorKey,
      day,
      profile.standing,
      currentQuestsRaw,
    );

    if (action === "list") {
      emitQuest(ctx, session, {
        action: "list",
        ok: true,
        offers: currentQuests.offers.map(cloneOffer),
        active: currentQuests.active.map(cloneActiveQuest),
        completedCount: currentQuests.completedCount,
        standing: profile.standing,
        tick: ctx.tick,
      });
      return;
    }

    const runtimeNext = ensureVisitorRuntime(world, eid);
    const markQuestAction = (): void => {
      world.setComponent(eid, VisitorInteractionRuntime, {
        ...runtimeNext,
        lastQuestTick: ctx.tick,
      });
    };

    if (action === "accept") {
      const offer = currentQuests.offers.find((row) => row.id === questId);
      if (offer === undefined) {
        const already = currentQuests.active.some((row) => row.id === questId);
        emitQuest(ctx, session, {
          action: "accept",
          ok: false,
          questId,
          reason: already ? "already_active" : "unknown_offer",
          tick: ctx.tick,
        });
        return;
      }
      if (currentQuests.active.some((row) => row.id === offer.id)) {
        emitQuest(ctx, session, {
          action: "accept",
          ok: false,
          questId: offer.id,
          reason: "already_active",
          tick: ctx.tick,
        });
        return;
      }
      if (currentQuests.active.length >= QUEST_MAX_ACTIVE) {
        emitQuest(ctx, session, {
          action: "accept",
          ok: false,
          questId: offer.id,
          reason: "too_many_active",
          maxActive: QUEST_MAX_ACTIVE,
          tick: ctx.tick,
        });
        return;
      }
      const giver = resolveResidentTarget(world, offer.giverId, undefined);
      let canAccept = atQuestBoard(sim, world, eid);
      if (!canAccept && giver !== null) {
        const near = checkResidentReachability(world, eid, giver.eid, QUEST_ACCEPT_RADIUS, false);
        canAccept = near.ok;
      }
      if (!canAccept) {
        emitQuest(ctx, session, {
          action: "accept",
          ok: false,
          questId: offer.id,
          reason: "too_far",
          tick: ctx.tick,
        });
        return;
      }
      const activeQuest: ActiveVisitorQuest = {
        ...cloneOffer(offer),
        progress: 0,
        progressIds: [],
        acceptedDay: day,
        acceptedTick: ctx.tick,
      };
      const nextQuests: VisitorQuestsComponent = {
        ...currentQuests,
        offers: currentQuests.offers.filter((row) => row.id !== offer.id).map(cloneOffer),
        active: [...currentQuests.active.map(cloneActiveQuest), activeQuest],
      };
      world.setComponent(eid, VisitorQuests, nextQuests);
      markQuestAction();
      updateTownStatsSafe(world, { visitorQuestsAccepted: 1 });
      emitQuest(ctx, session, {
        action: "accept",
        ok: true,
        quest: cloneActiveQuest(activeQuest),
        activeCount: nextQuests.active.length,
        tick: ctx.tick,
      });
      return;
    }

    if (action === "abandon") {
      const index = currentQuests.active.findIndex((row) => row.id === questId);
      if (index < 0) {
        emitQuest(ctx, session, {
          action: "abandon",
          ok: false,
          questId,
          reason: "not_active",
          tick: ctx.tick,
        });
        return;
      }
      const active = currentQuests.active.map(cloneActiveQuest);
      active.splice(index, 1);
      world.setComponent(eid, VisitorQuests, { ...currentQuests, active });
      markQuestAction();
      emitQuest(ctx, session, {
        action: "abandon",
        ok: true,
        questId,
        activeCount: active.length,
        tick: ctx.tick,
      });
      return;
    }

    // turnin
    const index = currentQuests.active.findIndex((row) => row.id === questId);
    if (index < 0) {
      emitQuest(ctx, session, {
        action: "turnin",
        ok: false,
        questId,
        reason: "not_active",
        tick: ctx.tick,
      });
      return;
    }
    const quest = cloneActiveQuest(currentQuests.active[index]!);
    if (quest.progress < quest.target) {
      emitQuest(ctx, session, {
        action: "turnin",
        ok: false,
        questId,
        reason: "not_complete",
        progress: quest.progress,
        target: quest.target,
        tick: ctx.tick,
      });
      return;
    }
    const giver = resolveResidentTarget(world, quest.giverId, undefined);
    if (giver === null) {
      emitQuest(ctx, session, {
        action: "turnin",
        ok: false,
        questId,
        reason: "giver_unavailable",
        tick: ctx.tick,
      });
      return;
    }
    const reach = checkResidentReachability(world, eid, giver.eid, QUEST_TURNIN_RADIUS, true);
    if (!reach.ok) {
      emitQuest(ctx, session, {
        action: "turnin",
        ok: false,
        questId,
        reason: reach.reason,
        tick: ctx.tick,
      });
      return;
    }
    const economy = cloneEconomy(ensureEconomy(world, sim));
    const giverEconomy = world.getComponent(giver.eid, ResidentEconomy);
    let giverPay = 0;
    if (giverEconomy !== undefined) {
      giverPay = Math.min(quest.rewardCoins, Math.max(0, giverEconomy.wallet));
      if (giverPay > 0) {
        world.setComponent(giver.eid, ResidentEconomy, {
          ...giverEconomy,
          wallet: giverEconomy.wallet - giverPay,
        });
      }
    }
    const treasuryPay = Math.min(quest.rewardCoins - giverPay, Math.max(0, economy.treasury));
    economy.treasury -= treasuryPay;
    const totalPaid = giverPay + treasuryPay;
    const nextStanding = clampInt(profile.standing + quest.rewardStanding, 0, 100);
    const nextProfile: VisitorProfileComponent = {
      ...profile,
      wallet: profile.wallet + totalPaid,
      standing: nextStanding,
      totalEarned: profile.totalEarned + totalPaid,
      questsCompleted: profile.questsCompleted + 1,
    };
    world.setComponent(eid, VisitorProfile, nextProfile);
    const active = currentQuests.active.filter((row) => row.id !== quest.id).map(cloneActiveQuest);
    const nextQuests: VisitorQuestsComponent = {
      ...currentQuests,
      active,
      completedCount: currentQuests.completedCount + 1,
    };
    world.setComponent(eid, VisitorQuests, nextQuests);
    const bondResult = updateVisitorBond(world, giver.eid, visitorKey, day, ctx.tick, {
      familiarity: 4,
      trust: 4,
      affection: 4,
    });
    const emotions = world.getComponent(giver.eid, Emotions);
    if (emotions !== undefined) {
      nudgeEmotions(world, giver.eid, emotions, { joy: 4 });
    }
    const giverState = world.getComponent(giver.eid, ResidentState);
    const placeId = giverState?.placeId ?? null;
    recordResidentMemory(world, giver.eid, {
      tick: ctx.tick,
      kind: "help",
      importance: 26,
      valence: 22,
      ...(placeId !== null ? { placeId } : {}),
      summary: `访客${visitorKey}完成了委托「${quest.title}」`,
    });
    const patch = statsPatch(world, {
      visitorQuestsCompleted: 1,
      visitorCoinsEarned: totalPaid,
    });
    writeTownEconomy(world, economy, patch);
    markQuestAction();
    emitQuest(ctx, session, {
      action: "turnin",
      ok: true,
      quest,
      paidCoins: totalPaid,
      paidByGiver: giverPay,
      paidByTreasury: treasuryPay,
      rewardStanding: quest.rewardStanding,
      standing: nextStanding,
      wallet: nextProfile.wallet,
      activeCount: active.length,
      completedCount: nextQuests.completedCount,
      bond: {
        familiarity: bondResult.edge.familiarity,
        trust: bondResult.edge.trust,
        affection: bondResult.edge.affection,
      },
      tick: ctx.tick,
    });
  };
}

// ---------------------------------------------------------------------------
// Offline aging / summary helpers
// ---------------------------------------------------------------------------

/**
 * Bounded offline interaction aging: visitor profiles/quests are preserved
 * untouched, resident visitor bonds decay a small amount per simulated day
 * (capped at OFFLINE_BOND_MAX_DAYS), no events/TownStats changes.
 */
export function advanceTownInteractionOffline(
  world: World,
  context: { fromTick: number; toTick: number },
): void {
  const elapsedDays = Math.max(
    0,
    Math.floor((context.toTick - context.fromTick) / TOWN_TICKS_PER_DAY),
  );
  const days = Math.min(elapsedDays, OFFLINE_BOND_MAX_DAYS);
  if (days <= 0) return;
  const decay = days * OFFLINE_BOND_DECAY_PER_DAY;
  const day = dayForTick(context.toTick);
  for (const eid of world.query(ResidentVisitorBonds)) {
    const current = world.getComponent(eid, ResidentVisitorBonds);
    if (current === undefined) continue;
    if (current.edges.length === 0) {
      if (current.lastDecayDay !== day) {
        world.setComponent(eid, ResidentVisitorBonds, { edges: [], lastDecayDay: day });
      }
      continue;
    }
    const edges = current.edges
      .map((edge) => ({
        ...edge,
        familiarity: Math.max(0, edge.familiarity - decay),
        trust: Math.max(0, edge.trust - decay),
        affection: Math.max(0, edge.affection - decay),
      }))
      .sort((a, b) => (a.visitorKey < b.visitorKey ? -1 : a.visitorKey > b.visitorKey ? 1 : 0));
    world.setComponent(eid, ResidentVisitorBonds, {
      edges,
      lastDecayDay: day,
    });
  }
}

export interface TownInteractionSummary {
  visitors: number;
  visitorWallets: number;
  inventoryUnits: number;
  bonds: number;
  activeQuests: number;
  offers: number;
}

export function summarizeTownInteraction(world: World): TownInteractionSummary {
  let visitors = 0;
  let visitorWallets = 0;
  let inventoryUnits = 0;
  let activeQuests = 0;
  let offers = 0;
  for (const eid of world.query(VisitorProfile)) {
    const profile = world.getComponent(eid, VisitorProfile);
    if (profile === undefined) continue;
    visitors += 1;
    visitorWallets += Number.isFinite(profile.wallet) && profile.wallet > 0 ? profile.wallet : 0;
    inventoryUnits += inventoryUnitsOf(profile.inventory);
  }
  for (const eid of world.query(VisitorQuests)) {
    const quests = world.getComponent(eid, VisitorQuests);
    if (quests === undefined) continue;
    activeQuests += quests.active.length;
    offers += quests.offers.length;
  }
  let bonds = 0;
  for (const eid of world.query(ResidentVisitorBonds)) {
    const component = world.getComponent(eid, ResidentVisitorBonds);
    if (component !== undefined) bonds += component.edges.length;
  }
  return { visitors, visitorWallets, inventoryUnits, bonds, activeQuests, offers };
}

function inventoryUnitsOf(inventory: Partial<Record<GoodId, number>> | undefined): number {
  return inventoryUnits(inventory);
}
