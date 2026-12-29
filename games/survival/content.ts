/**
 * Static content and tuning for the survival island game (code-first, no JSON).
 */
import {
  DEFAULT_AREA_SCALE,
  getTraderSpawn,
  hash32,
  ISLET_AREA_SCALE,
  ISLET_SPACE,
  TILE_FOREST,
  TILE_GRASS,
  TILE_ROCK,
  TILE_SAND,
  WORLD_SCALE,
  type ResourceSpawnSpec,
} from "./map.js";
import type { SeasonName, WeatherKind } from "./components.js";

// ---------------------------------------------------------------------------
// World-scale helpers
// ---------------------------------------------------------------------------

/** Scale a base count by an area factor; zero always stays zero. */
export function scaleCount(base: number, factor: number, min = 1): number {
  return base === 0 ? 0 : Math.max(min, Math.round(base * factor));
}

function scaleDistance(base: number): number {
  return Math.max(base, Math.round(base * WORLD_SCALE));
}

export {
  PORTAL_COOLDOWN_TICKS,
  PORTAL_RADIUS,
  PORTAL_SAFE_DISTANCE,
} from "./portals.js";

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

export type ItemKind = "material" | "food" | "tool" | "weapon" | "placeable";

export interface ItemDef {
  id: string;
  label: string;
  stack: number;
  kind: ItemKind;
  /** Food effects. */
  hunger?: number;
  thirst?: number;
  health?: number;
  /** Tool type (e.g. "axe" required for trees). */
  toolType?: string;
  /** Weapon damage. */
  attack?: number;
  /** Entity kind placed by a placeable item. */
  placeKind?: string;
  /** Durability of durable tools/weapons; new stacks start at this value. */
  maxDurability?: number;
  /** Ticks from creation until a perishable item spoils. */
  spoilTicks?: number;
  /** Item id a perishable item turns into when it spoils. */
  spoilInto?: string;
}

export const ITEMS: Readonly<Record<string, ItemDef>> = {
  wood: { id: "wood", label: "木头", stack: 20, kind: "material" },
  stone: { id: "stone", label: "石头", stack: 20, kind: "material" },
  berry: {
    id: "berry",
    label: "浆果",
    stack: 10,
    kind: "food",
    hunger: 12,
    thirst: 4,
    spoilTicks: 600,
    spoilInto: "rotten",
  },
  raw_meat: {
    id: "raw_meat",
    label: "生肉",
    stack: 10,
    kind: "food",
    hunger: 18,
    health: -5,
    spoilTicks: 600,
    spoilInto: "rotten",
  },
  cooked_meat: {
    id: "cooked_meat",
    label: "熟肉",
    stack: 10,
    kind: "food",
    hunger: 40,
    health: 10,
    spoilTicks: 1200,
    spoilInto: "rotten",
  },
  raw_fish: {
    id: "raw_fish",
    label: "生鱼",
    stack: 10,
    kind: "food",
    hunger: 15,
    health: -3,
    spoilTicks: 600,
    spoilInto: "rotten",
  },
  cooked_fish: {
    id: "cooked_fish",
    label: "烤鱼",
    stack: 10,
    kind: "food",
    hunger: 35,
    health: 8,
    spoilTicks: 1200,
    spoilInto: "rotten",
  },
  rotten: {
    id: "rotten",
    label: "腐肉",
    stack: 10,
    kind: "food",
    hunger: 4,
    health: -10,
  },
  axe: {
    id: "axe",
    label: "斧头",
    stack: 1,
    kind: "tool",
    toolType: "axe",
    maxDurability: 80,
  },
  spear: {
    id: "spear",
    label: "长矛",
    stack: 1,
    kind: "weapon",
    attack: 12,
    maxDurability: 50,
  },
  fishing_rod: {
    id: "fishing_rod",
    label: "鱼竿",
    stack: 1,
    kind: "tool",
    toolType: "fishing",
    maxDurability: 40,
  },
  pickaxe: {
    id: "pickaxe",
    label: "镐",
    stack: 1,
    kind: "tool",
    toolType: "pickaxe",
    maxDurability: 80,
  },
  iron_ore: {
    id: "iron_ore",
    label: "铁矿石",
    stack: 20,
    kind: "material",
  },
  iron_ingot: {
    id: "iron_ingot",
    label: "铁锭",
    stack: 20,
    kind: "material",
  },
  iron_axe: {
    id: "iron_axe",
    label: "铁斧",
    stack: 1,
    kind: "tool",
    toolType: "axe",
    maxDurability: 200,
  },
  iron_spear: {
    id: "iron_spear",
    label: "铁矛",
    stack: 1,
    kind: "weapon",
    attack: 20,
    maxDurability: 120,
  },
  herb: {
    id: "herb",
    label: "草药",
    stack: 10,
    kind: "food",
    health: 25,
  },
  campfire: {
    id: "campfire",
    label: "篝火",
    stack: 3,
    kind: "placeable",
    placeKind: "campfire",
  },
  chest: {
    id: "chest",
    label: "箱子",
    stack: 5,
    kind: "placeable",
    placeKind: "chest",
  },
  wall: {
    id: "wall",
    label: "木墙",
    stack: 10,
    kind: "placeable",
    placeKind: "wall",
  },
  bed: {
    id: "bed",
    label: "简易床",
    stack: 1,
    kind: "placeable",
    placeKind: "bed",
  },
};

export function getItem(itemId: string): ItemDef | undefined {
  return Object.prototype.hasOwnProperty.call(ITEMS, itemId) ? ITEMS[itemId] : undefined;
}

// Tide constants and deterministic schedule live in tide.ts to keep map.ts
// free of a circular import; they are re-exported here as part of content.
export { TIDE_HIGH_THRESHOLD, TIDE_PERIOD_TICKS, tideAtTick } from "./tide.js";
export type { TideState } from "./tide.js";

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

export interface RecipeDef {
  id: string;
  label: string;
  inputs: Record<string, number>;
  station?: "campfire";
}

export const RECIPES: readonly RecipeDef[] = [
  { id: "axe", label: "斧头", inputs: { wood: 2, stone: 1 } },
  { id: "spear", label: "长矛", inputs: { wood: 2, stone: 1 } },
  { id: "campfire", label: "篝火", inputs: { wood: 3, stone: 2 } },
  { id: "cooked_meat", label: "熟肉", inputs: { raw_meat: 1 }, station: "campfire" },
  { id: "fishing_rod", label: "鱼竿", inputs: { wood: 3, stone: 1 } },
  { id: "cooked_fish", label: "烤鱼", inputs: { raw_fish: 1 }, station: "campfire" },
  { id: "chest", label: "箱子", inputs: { wood: 4 } },
  { id: "wall", label: "木墙", inputs: { wood: 2 } },
  { id: "bed", label: "简易床", inputs: { wood: 4, berry: 2 } },
  { id: "pickaxe", label: "镐", inputs: { wood: 2, stone: 2 } },
  { id: "iron_ingot", label: "铁锭", inputs: { iron_ore: 1, wood: 1 }, station: "campfire" },
  { id: "iron_axe", label: "铁斧", inputs: { iron_ingot: 2, wood: 2 } },
  { id: "iron_spear", label: "铁矛", inputs: { iron_ingot: 2, wood: 2 } },
];

export function getRecipe(recipeId: string): RecipeDef | undefined {
  return RECIPES.find((recipe) => recipe.id === recipeId);
}

// ---------------------------------------------------------------------------
// Barter trader offers
// ---------------------------------------------------------------------------

export interface TradeOffer {
  id: string;
  label: string;
  give: { itemId: string; count: number };
  get: { itemId: string; count: number };
}

export const TRADES: readonly TradeOffer[] = [
  {
    id: "berry_for_wood",
    label: "3 浆果 → 2 木头",
    give: { itemId: "berry", count: 3 },
    get: { itemId: "wood", count: 2 },
  },
  {
    id: "herb_for_stone",
    label: "1 草药 → 2 石头",
    give: { itemId: "herb", count: 1 },
    get: { itemId: "stone", count: 2 },
  },
  {
    id: "fish_for_ingot",
    label: "2 生鱼 → 1 铁锭",
    give: { itemId: "raw_fish", count: 2 },
    get: { itemId: "iron_ingot", count: 1 },
  },
];

export function getTradeOffer(offerId: string): TradeOffer | undefined {
  return TRADES.find((offer) => offer.id === offerId);
}

export function isTradeOfferId(id: string | undefined): id is string {
  return typeof id === "string" && TRADES.some((offer) => offer.id === id);
}

// ---------------------------------------------------------------------------
// Quests (authored code-first chain)
// ---------------------------------------------------------------------------

export type QuestObjectiveKind =
  | "gather"
  | "drink"
  | "eat"
  | "craft"
  | "place"
  | "fish"
  | "travel"
  | "defeat"
  | "survive_night"
  | "trade"
  | "plant";

export interface QuestObjectiveDef {
  id: string;
  kind: QuestObjectiveKind;
  target: number;
  label: string;
  /** Optional filters for the gameplay action that advances this objective. */
  itemId?: string;
  recipeId?: string;
  placeKind?: string;
  toSpace?: string;
  enemyKinds?: readonly string[];
}

export interface QuestRewardDef {
  items?: readonly { itemId: string; count: number }[];
  heal?: number;
  reputation?: { factionId: string; delta: number };
}

export interface QuestDef {
  id: string;
  label: string;
  description: string;
  prerequisites: readonly string[];
  objectives: readonly QuestObjectiveDef[];
  reward: QuestRewardDef;
}

export const QUESTS: readonly QuestDef[] = [
  {
    id: "island_welcome",
    label: "初到荒岛",
    description: "采集浆果与木头，并到水边补充水分。",
    prerequisites: [],
    objectives: [
      { id: "berries", kind: "gather", itemId: "berry", target: 3, label: "采集浆果" },
      { id: "wood", kind: "gather", itemId: "wood", target: 4, label: "收集木头" },
      { id: "water", kind: "drink", target: 1, label: "饮水" },
    ],
    reward: {
      items: [
        { itemId: "berry", count: 2 },
        { itemId: "wood", count: 2 },
      ],
      reputation: { factionId: "settlers", delta: 2 },
    },
  },
  {
    id: "craft_and_camp",
    label: "工具与篝火",
    description: "制作斧头和篝火，点燃篝火并吃点东西。",
    prerequisites: ["island_welcome"],
    objectives: [
      { id: "axe", kind: "craft", recipeId: "axe", target: 1, label: "制作斧头" },
      { id: "campfire", kind: "craft", recipeId: "campfire", target: 1, label: "制作篝火" },
      { id: "place_campfire", kind: "place", placeKind: "campfire", target: 1, label: "放置篝火" },
      { id: "meal", kind: "eat", target: 1, label: "进食" },
    ],
    reward: {
      items: [
        { itemId: "stone", count: 2 },
        { itemId: "herb", count: 1 },
      ],
      reputation: { factionId: "settlers", delta: 3 },
    },
  },
  {
    id: "tide_and_fish",
    label: "潮汐渔夫",
    description: "制作鱼竿，钓鱼并在篝火旁烤鱼。",
    prerequisites: ["craft_and_camp"],
    objectives: [
      { id: "rod", kind: "craft", recipeId: "fishing_rod", target: 1, label: "制作鱼竿" },
      { id: "catch", kind: "fish", target: 1, label: "钓到鱼" },
      { id: "cook", kind: "craft", recipeId: "cooked_fish", target: 1, label: "烤鱼" },
    ],
    reward: {
      items: [
        { itemId: "cooked_fish", count: 1 },
        { itemId: "herb", count: 1 },
      ],
      reputation: { factionId: "keepers", delta: 4 },
    },
  },
  {
    id: "islet_expedition",
    label: "副岛探险",
    description: "穿过传送门抵达副岛，采集草药并击退野兽。",
    prerequisites: ["island_welcome"],
    objectives: [
      { id: "travel", kind: "travel", toSpace: "islet", target: 1, label: "抵达副岛" },
      { id: "herb", kind: "gather", itemId: "herb", target: 1, label: "采集草药" },
      {
        id: "predator",
        kind: "defeat",
        enemyKinds: ["boar", "wolf"],
        target: 1,
        label: "击败野猪或狼",
      },
    ],
    reward: {
      items: [
        { itemId: "iron_ingot", count: 1 },
        { itemId: "herb", count: 1 },
      ],
      reputation: { factionId: "keepers", delta: 3 },
    },
  },
  {
    id: "night_guardian",
    label: "守夜人",
    description: "制作长矛，狩猎野兽并度过一个夜晚。",
    prerequisites: ["craft_and_camp"],
    objectives: [
      { id: "spear", kind: "craft", recipeId: "spear", target: 1, label: "制作长矛" },
      {
        id: "hunt",
        kind: "defeat",
        enemyKinds: ["boar", "wolf", "rabbit"],
        target: 1,
        label: "狩猎动物",
      },
      { id: "night", kind: "survive_night", target: 1, label: "度过夜晚" },
    ],
    reward: {
      items: [{ itemId: "raw_meat", count: 1 }],
      heal: 20,
      reputation: { factionId: "settlers", delta: 4 },
    },
  },
];

export function getQuestDef(questId: string): QuestDef | undefined {
  return QUESTS.find((quest) => quest.id === questId);
}

export function isQuestId(id: unknown): id is string {
  return typeof id === "string" && QUESTS.some((quest) => quest.id === id);
}

// ---------------------------------------------------------------------------
// Achievements (milestones unlocked automatically from gameplay)
// ---------------------------------------------------------------------------

export interface AchievementDef {
  id: string;
  label: string;
  description: string;
}

export const ACHIEVEMENT_DEFS: readonly AchievementDef[] = [
  { id: "first_gather", label: "初次采集", description: "首次成功采集资源或作物" },
  { id: "first_craft", label: "初次制作", description: "首次成功制作物品" },
  { id: "first_meal", label: "初次进食", description: "首次使用食物" },
  { id: "first_campfire", label: "初次篝火", description: "首次放置篝火" },
  { id: "first_plant", label: "初次耕种", description: "首次种下作物" },
  { id: "first_fish", label: "初次垂钓", description: "首次成功钓到鱼" },
  { id: "first_trade", label: "初次交易", description: "首次完成以物易物" },
  { id: "first_hunt", label: "初次狩猎", description: "首次击败动物" },
  { id: "first_night_survived", label: "度过第一夜", description: "存活到第二天" },
  { id: "islet_traveler", label: "副岛旅人", description: "首次通过传送门抵达副岛" },
  { id: "first_quest", label: "初次委托", description: "首次完成并交付任务" },
  { id: "first_pledge", label: "阵营宣誓", description: "首次宣誓效忠阵营" },
];

export function getAchievementDef(achievementId: string): AchievementDef | undefined {
  return ACHIEVEMENT_DEFS.find((achievement) => achievement.id === achievementId);
}

export function isAchievementId(id: unknown): id is string {
  return typeof id === "string" && ACHIEVEMENT_DEFS.some((achievement) => achievement.id === id);
}

// ---------------------------------------------------------------------------
// Factions and reputation
// ---------------------------------------------------------------------------

export interface FactionSupplyItem {
  itemId: string;
  count: number;
}

export interface FactionDef {
  id: string;
  name: string;
  description: string;
  /** Small daily supply bundle available to pledged members with enough standing. */
  supply: readonly FactionSupplyItem[];
}

export const FACTIONS: readonly FactionDef[] = [
  {
    id: "settlers",
    name: "岛民互助会",
    description: "重视定居、建造与抵御野兽。",
    supply: [
      { itemId: "wood", count: 2 },
      { itemId: "stone", count: 1 },
    ],
  },
  {
    id: "keepers",
    name: "潮汐守望者",
    description: "重视采集、耕种与自然共生。",
    supply: [
      { itemId: "herb", count: 1 },
      { itemId: "berry", count: 2 },
    ],
  },
];

export function getFactionDef(factionId: string): FactionDef | undefined {
  return FACTIONS.find((faction) => faction.id === factionId);
}

export function isFactionId(id: unknown): id is string {
  return typeof id === "string" && FACTIONS.some((faction) => faction.id === id);
}

export const FACTION_REPUTATION_MIN = -100;
export const FACTION_REPUTATION_MAX = 100;
export const FACTION_PLEDGE_REPUTATION = 10;
export const FACTION_SUPPLY_REPUTATION = 20;

export interface FactionRepChange {
  factionId: string;
  delta: number;
}

/** Deterministic reputation deltas applied by survival gameplay actions. */
export const FACTION_REPUTATION_GAINS: Readonly<Record<string, FactionRepChange>> = {
  defeat_predator: { factionId: "settlers", delta: 6 },
  place_structure: { factionId: "settlers", delta: 2 },
  craft: { factionId: "settlers", delta: 1 },
  trade: { factionId: "settlers", delta: 2 },
  gather_berry: { factionId: "keepers", delta: 1 },
  gather_herb: { factionId: "keepers", delta: 2 },
  gather_crop: { factionId: "keepers", delta: 1 },
  fish: { factionId: "keepers", delta: 2 },
  plant: { factionId: "keepers", delta: 2 },
  defeat_rabbit: { factionId: "keepers", delta: -2 },
};

export interface ContentCommandInfo {
  /** Short Chinese description of the command for clients/AI agents. */
  description: string;
  /** Field name -> type/required hint; omitted for no-payload commands. */
  payload?: Record<string, string>;
}

export interface ContentPayload {
  items: Record<string, ItemDef>;
  recipes: Array<{ id: string; label: string; inputs: Record<string, number>; station?: string }>;
  commands: Record<string, ContentCommandInfo>;
  trades: TradeOffer[];
  quests: QuestDef[];
  achievements: AchievementDef[];
  factions: FactionDef[];
}

/** Machine-readable catalog of every registered survival command. */
export const COMMAND_CATALOG: Readonly<Record<string, ContentCommandInfo>> = {
  move: {
    description: "移动角色（方向向量，长度会被限制为 1）",
    payload: { dx: "number", dy: "number" },
  },
  gather: {
    description: "采集附近的资源节点或成熟作物",
    payload: { target: "number (optional entity id)" },
  },
  use: {
    description: "使用背包中的食物、工具或武器",
    payload: { slot: "number (0-7)" },
  },
  craft: {
    description: "按配方制作物品（部分配方需要点燃的篝火）",
    payload: { recipeId: "string" },
  },
  place: {
    description: "在附近地面放置可放置物品",
    payload: { slot: "number (0-7)", x: "number", y: "number" },
  },
  plant: {
    description: "种下一颗浆果（需要背包中有浆果）",
    payload: { slot: "number (0-7)", x: "number", y: "number" },
  },
  store: {
    description: "将背包物品存入附近的箱子",
    payload: {
      slot: "number (0-7)",
      target: "number (optional chest entity id)",
    },
  },
  take: {
    description: "从附近的箱子取出物品",
    payload: {
      slot: "number (chest slot 0-11)",
      target: "number (optional chest entity id)",
    },
  },
  sethome: {
    description: "在附近的床边设置重生点",
  },
  deconstruct: {
    description: "拆除附近的可拆除建筑（不返还材料）",
  },
  drink: {
    description: "饮用附近淡水以恢复口渴值",
  },
  attack: {
    description: "攻击最近的敌人或可狩猎动物（可使用武器）",
  },
  say: {
    description: "向所有玩家发送聊天消息",
    payload: { text: "string (1-120 chars)" },
  },
  refuel: {
    description: "为附近的篝火添加木头燃料",
  },
  loot: {
    description: "搜刮附近遗体中的物品",
  },
  fish: {
    description: "在附近水域钓鱼（需要装备鱼竿）",
  },
  trade: {
    description: "在商人附近按报价以物易物",
    payload: { offerId: "string" },
  },
  quest: {
    description: "查看、接受或交付生存任务",
    payload: {
      action: "string (list | status | accept | complete)",
      questId: "string (required for accept/complete)",
    },
  },
  faction: {
    description: "查看阵营声望、宣誓效忠或领取阵营补给",
    payload: {
      action: "string (status | pledge | supply)",
      factionId: "string (required for pledge)",
    },
  },
};

export function buildContentPayload(): ContentPayload {
  const items: Record<string, ItemDef> = {};
  for (const [id, def] of Object.entries(ITEMS)) {
    items[id] = { ...def };
  }
  const recipes = RECIPES.map((recipe) => ({
    id: recipe.id,
    label: recipe.label,
    inputs: { ...recipe.inputs },
    ...(recipe.station !== undefined ? { station: recipe.station } : {}),
  }));
  const commands: Record<string, ContentCommandInfo> = {};
  for (const [name, def] of Object.entries(COMMAND_CATALOG)) {
    commands[name] = {
      description: def.description,
      ...(def.payload !== undefined ? { payload: { ...def.payload } } : {}),
    };
  }
  const trades = TRADES.map((offer) => ({
    id: offer.id,
    label: offer.label,
    give: { ...offer.give },
    get: { ...offer.get },
  }));
  const quests = QUESTS.map((quest) => ({
    id: quest.id,
    label: quest.label,
    description: quest.description,
    prerequisites: [...quest.prerequisites],
    objectives: quest.objectives.map((objective) => ({
      ...objective,
      ...(objective.enemyKinds !== undefined
        ? { enemyKinds: [...objective.enemyKinds] }
        : {}),
    })),
    reward: {
      ...(quest.reward.items !== undefined
        ? { items: quest.reward.items.map((item) => ({ ...item })) }
        : {}),
      ...(quest.reward.heal !== undefined ? { heal: quest.reward.heal } : {}),
      ...(quest.reward.reputation !== undefined
        ? { reputation: { ...quest.reward.reputation } }
        : {}),
    },
  }));
  const achievements = ACHIEVEMENT_DEFS.map((achievement) => ({ ...achievement }));
  const factions = FACTIONS.map((faction) => ({
    id: faction.id,
    name: faction.name,
    description: faction.description,
    supply: faction.supply.map((item) => ({ ...item })),
  }));
  return { items, recipes, commands, trades, quests, achievements, factions };
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

export type ResourceKind =
  | "tree"
  | "stone"
  | "driftwood"
  | "berry_bush"
  | "iron_rock"
  | "herb";

export interface ResourceDef {
  kind: ResourceKind;
  label: string;
  yields: string;
  max: number;
  respawnTicks: number;
  requiresTool?: string;
  biomes: readonly number[];
  count: number;
}

export const RESOURCE_DEFS: Readonly<Record<ResourceKind, ResourceDef>> = {
  tree: {
    kind: "tree",
    label: "树",
    yields: "wood",
    max: 3,
    respawnTicks: 600,
    requiresTool: "axe",
    biomes: [TILE_FOREST],
    count: scaleCount(35, DEFAULT_AREA_SCALE),
  },
  stone: {
    kind: "stone",
    label: "石头",
    yields: "stone",
    max: 2,
    respawnTicks: 400,
    biomes: [TILE_ROCK],
    count: scaleCount(12, DEFAULT_AREA_SCALE),
  },
  driftwood: {
    kind: "driftwood",
    label: "浮木",
    yields: "wood",
    max: 2,
    respawnTicks: 300,
    biomes: [TILE_SAND],
    count: scaleCount(12, DEFAULT_AREA_SCALE),
  },
  berry_bush: {
    kind: "berry_bush",
    label: "浆果丛",
    yields: "berry",
    max: 3,
    respawnTicks: 240,
    biomes: [TILE_GRASS, TILE_FOREST],
    count: scaleCount(15, DEFAULT_AREA_SCALE),
  },
  iron_rock: {
    kind: "iron_rock",
    label: "铁矿",
    yields: "iron_ore",
    max: 2,
    respawnTicks: 600,
    requiresTool: "pickaxe",
    biomes: [TILE_ROCK],
    count: scaleCount(6, DEFAULT_AREA_SCALE),
  },
  herb: {
    kind: "herb",
    label: "草药",
    yields: "herb",
    max: 2,
    respawnTicks: 400,
    biomes: [TILE_GRASS],
    count: scaleCount(10, DEFAULT_AREA_SCALE),
  },
};

export function isResourceKind(kind: string | undefined): kind is ResourceKind {
  return kind !== undefined && Object.prototype.hasOwnProperty.call(RESOURCE_DEFS, kind);
}

/** Chinese labels for tool-gated resources (`需要<label>` notices). */
export const TOOL_REQUIREMENT_LABELS: Readonly<Record<string, string>> = {
  axe: "斧头",
  pickaxe: "镐",
  fishing: "鱼竿",
};

export function toolRequirementLabel(toolType: string): string {
  return TOOL_REQUIREMENT_LABELS[toolType] ?? toolType;
}

export const RESOURCE_SPAWN_ORDER: readonly ResourceKind[] = [
  "tree",
  "driftwood",
  "stone",
  "berry_bush",
  "iron_rock",
  "herb",
];

export const RESOURCE_SPAWN_SPECS: readonly ResourceSpawnSpec[] = RESOURCE_SPAWN_ORDER.map(
  (kind) => {
    const def = RESOURCE_DEFS[kind];
    return { kind: def.kind, count: def.count, biomes: def.biomes };
  },
);

/** Smaller deterministic resource counts for the secondary islet. */
export const ISLET_RESOURCE_COUNTS: Readonly<Record<ResourceKind, number>> = {
  tree: scaleCount(18, ISLET_AREA_SCALE),
  driftwood: scaleCount(5, ISLET_AREA_SCALE),
  stone: scaleCount(8, ISLET_AREA_SCALE),
  berry_bush: scaleCount(6, ISLET_AREA_SCALE),
  iron_rock: scaleCount(4, ISLET_AREA_SCALE),
  herb: scaleCount(6, ISLET_AREA_SCALE),
};

export const ISLET_RESOURCE_SPAWN_SPECS: readonly ResourceSpawnSpec[] =
  RESOURCE_SPAWN_ORDER.map((kind) => ({
    kind,
    count: ISLET_RESOURCE_COUNTS[kind],
    biomes: RESOURCE_DEFS[kind].biomes,
  }));

// ---------------------------------------------------------------------------
// Enemies & wildlife
// ---------------------------------------------------------------------------

export type EnemyKind = "boar" | "wolf" | "rabbit";

export interface EnemyDef {
  kind: EnemyKind;
  label: string;
  health: number;
  damage: number;
  attackCooldownTicks: number;
  attackRange: number;
  aggroRadius: number;
  speed: number;
  wanderSpeed: number;
  wanderRadius: number;
  wanderIntervalTicks: number;
}

export const RABBIT_COUNT = scaleCount(10, DEFAULT_AREA_SCALE);
export const RABBIT_MIN_PER_DAY = scaleCount(8, DEFAULT_AREA_SCALE);
export const ISLET_RABBIT_COUNT = scaleCount(4, ISLET_AREA_SCALE);
export const ISLET_RABBIT_MIN_PER_DAY = scaleCount(4, ISLET_AREA_SCALE);
export const ISLET_BOAR_COUNT = scaleCount(2, ISLET_AREA_SCALE);
export const ISLET_BOAR_MIN_PER_DAY = scaleCount(2, ISLET_AREA_SCALE);
export const ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN = scaleDistance(6);
export const ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN = scaleDistance(4);
export const RABBIT_FLEE_RADIUS = 4;
export const RABBIT_SPEED = 3.2;
export const RABBIT_WANDER_SPEED = 1.4;
export const RABBIT_WANDER_RADIUS = 4;
export const RABBIT_WANDER_INTERVAL_TICKS = 50;
export const RABBIT_MIN_PLAYER_DISTANCE = scaleDistance(8);
export const RABBIT_MIN_SPAWN_DISTANCE = scaleDistance(5);

/** Predator/prey tuning: wolves hunt prey within this radius without a player target. */
export const WOLF_HUNT_RADIUS = 7;
/** Kinds that make a rabbit flee (living players and wolves). */
export const RABBIT_FLEE_THREAT_KINDS: readonly string[] = Object.freeze(["player", "wolf"]);
/** Kinds a boar treats as threats (living players and wolves). */
export const BOAR_THREAT_KINDS: readonly string[] = Object.freeze(["player", "wolf"]);

/** Per-space per-day seasonal birth caps (newborn animals on top of floor refill). */
export interface SeasonFaunaBirths {
  rabbit: number;
  boar: number;
}

export const SEASON_FAUNA_BIRTHS: Readonly<Record<SeasonName, SeasonFaunaBirths>> = {
  spring: {
    rabbit: scaleCount(2, DEFAULT_AREA_SCALE),
    boar: scaleCount(1, DEFAULT_AREA_SCALE),
  },
  summer: {
    rabbit: scaleCount(2, DEFAULT_AREA_SCALE),
    boar: scaleCount(1, DEFAULT_AREA_SCALE),
  },
  autumn: {
    rabbit: scaleCount(1, DEFAULT_AREA_SCALE),
    boar: scaleCount(0, DEFAULT_AREA_SCALE),
  },
  winter: {
    rabbit: scaleCount(0, DEFAULT_AREA_SCALE),
    boar: scaleCount(0, DEFAULT_AREA_SCALE),
  },
};

export const ISLET_SEASON_FAUNA_BIRTHS: Readonly<Record<SeasonName, SeasonFaunaBirths>> = {
  spring: {
    rabbit: scaleCount(1, ISLET_AREA_SCALE),
    boar: scaleCount(1, ISLET_AREA_SCALE),
  },
  summer: {
    rabbit: scaleCount(1, ISLET_AREA_SCALE),
    boar: scaleCount(1, ISLET_AREA_SCALE),
  },
  autumn: {
    rabbit: scaleCount(1, ISLET_AREA_SCALE),
    boar: scaleCount(0, ISLET_AREA_SCALE),
  },
  winter: {
    rabbit: scaleCount(0, ISLET_AREA_SCALE),
    boar: scaleCount(0, ISLET_AREA_SCALE),
  },
};

export const RABBIT_CAP_DEFAULT = scaleCount(18, DEFAULT_AREA_SCALE);
export const BOAR_CAP_DEFAULT = scaleCount(10, DEFAULT_AREA_SCALE);
export const ISLET_RABBIT_CAP = scaleCount(9, ISLET_AREA_SCALE);
export const ISLET_BOAR_CAP = scaleCount(5, ISLET_AREA_SCALE);

// Closed-loop vegetation ecology tuning. Capacity/regrowth scale with each
// space's area; herbivore demand comes from live counts (already area-scaled),
// so demand/capacity ratios stay invariant across world scales. Weather adds a
// deterministic additive fraction of capacity on top of the seasonal growth
// ratio (clear = neutral, overcast = slight shade stress, rain/storm = moisture
// bonus that also softens winter decline).
export const ECOLOGY_CAPACITY_PER_AREA = 100;
export const ECOLOGY_INITIAL_VEGETATION_RATIO = 0.85;
export const ECOLOGY_SEASON_GROWTH_RATIO: Readonly<Record<SeasonName, number>> = {
  spring: 0.2,
  summer: 0.14,
  autumn: 0.04,
  winter: -0.04,
};
/** Additive daily vegetation growth-ratio modifier by weather kind. */
export const ECOLOGY_WEATHER_GROWTH_RATIO: Readonly<Record<WeatherKind, number>> = {
  clear: 0,
  overcast: -0.01,
  rain: 0.04,
  storm: 0.07,
};
export const ECOLOGY_RABBIT_GRAZE = 0.25;
export const ECOLOGY_BOAR_GRAZE = 0.9;
/** Daily seasonal births are suppressed while vegetation/capacity is below this ratio. */
export const ECOLOGY_BIRTH_SCARCITY_RATIO = 0.3;
/** Daily minimum-floor refill is also suppressed below this severe-scarcity ratio. */
export const ECOLOGY_FLOOR_SCARCITY_RATIO = 0.15;
/** Base per-day starvation cap per space (scaled by area, minimum 1). */
export const ECOLOGY_MAX_STARVATION_PER_DAY = 2;

// Resource-triggered herd migration between spaces (bounded per trigger/day).
export const ECOLOGY_MIGRATION_SOURCE_RATIO = 0.35;
export const ECOLOGY_MIGRATION_DEST_RATIO = 0.55;
export const ECOLOGY_MIGRATION_MIN_GRADIENT = 0.2;
/** Base per-day per-species migration cap (scaled by area, minimum 1). */
export const ECOLOGY_MIGRATION_MAX_PER_DAY = 2;
/** Destination herd ceiling above the birth cap as a fraction of that cap. */
export const ECOLOGY_MIGRATION_OVER_CAP_RATIO = 0.2;
/** Base landing search radius around the destination portal/spawn (scaled). */
export const ECOLOGY_MIGRATION_LANDING_RADIUS = 8;

// Deterministic population-level wildlife disease / epidemic tuning.
export const ECOLOGY_DISEASE_BASE_OUTBREAK_CHANCE = 0.08;
export const ECOLOGY_DISEASE_RAIN_OUTBREAK_BONUS = 0.06;
export const ECOLOGY_DISEASE_STORM_OUTBREAK_BONUS = 0.1;
export const ECOLOGY_DISEASE_AUTUMN_OUTBREAK_BONUS = 0.03;
export const ECOLOGY_DISEASE_WINTER_OUTBREAK_BONUS = 0.05;
/** Fixed hash seed chosen so no outbreak rolls trigger on days 2..12. */
export const ECOLOGY_DISEASE_OUTBREAK_SEED = 143;
export const ECOLOGY_DISEASE_SPECIES_SEED = 0x5f356495;
export const ECOLOGY_DISEASE_INITIAL_PREVALENCE = 0.25;
export const ECOLOGY_DISEASE_TRANSMISSION_RATE = 0.3;
export const ECOLOGY_DISEASE_RECOVERY_RATE = 0.28;
export const ECOLOGY_DISEASE_MORTALITY_RATE = 0.1;
/** Base per-day disease death cap per space (scaled by area, minimum 1). */
export const ECOLOGY_DISEASE_MAX_DEATHS_PER_DAY = 2;
export const ECOLOGY_DISEASE_MIN_SPECIES_FLOOR = 2;
export const ECOLOGY_DISEASE_MIN_POPULATION = 3;
export const ECOLOGY_DISEASE_MAX_DURATION_DAYS = 8;
export const ECOLOGY_DISEASE_IMMUNITY_DAYS = 6;
/** Fraction of seasonal births suppressed while the species has an active outbreak. */
export const ECOLOGY_DISEASE_FERTILITY_REDUCTION = 0.5;

export const ENEMY_DEFS: Readonly<Record<EnemyKind, EnemyDef>> = {
  boar: {
    kind: "boar",
    label: "野猪",
    health: 40,
    damage: 6,
    attackCooldownTicks: 10,
    attackRange: 1.3,
    aggroRadius: 6,
    speed: 2.6,
    wanderSpeed: 1.2,
    wanderRadius: 6,
    wanderIntervalTicks: 80,
  },
  wolf: {
    kind: "wolf",
    label: "狼",
    health: 30,
    damage: 8,
    attackCooldownTicks: 10,
    attackRange: 1.3,
    aggroRadius: 11,
    speed: 3.8,
    wanderSpeed: 1.2,
    wanderRadius: 6,
    wanderIntervalTicks: 80,
  },
  rabbit: {
    kind: "rabbit",
    label: "兔子",
    health: 10,
    damage: 0,
    attackCooldownTicks: 0,
    attackRange: 0,
    aggroRadius: RABBIT_FLEE_RADIUS,
    speed: RABBIT_SPEED,
    wanderSpeed: RABBIT_WANDER_SPEED,
    wanderRadius: RABBIT_WANDER_RADIUS,
    wanderIntervalTicks: RABBIT_WANDER_INTERVAL_TICKS,
  },
};

export const BOAR_COUNT = scaleCount(6, DEFAULT_AREA_SCALE);
export const BOAR_MIN_PER_DAY = scaleCount(5, DEFAULT_AREA_SCALE);
export const BOAR_DAILY_SPAWN = scaleCount(2, DEFAULT_AREA_SCALE);
export const BOAR_MIN_DISTANCE_FROM_SPAWN = scaleDistance(12);
export const BOAR_MIN_PLAYER_DISTANCE = scaleDistance(8);
export const BOAR_MIN_ENTITY_DISTANCE = 0.8;
export const WOLF_SPAWN_COUNT = Math.max(2, Math.round(2 * WORLD_SCALE));
export const WOLF_MIN_PLAYER_DISTANCE = scaleDistance(10);

export function rabbitMinPerDay(space: string): number {
  return space === ISLET_SPACE ? ISLET_RABBIT_MIN_PER_DAY : RABBIT_MIN_PER_DAY;
}

export function boarMinPerDay(space: string): number {
  return space === ISLET_SPACE ? ISLET_BOAR_MIN_PER_DAY : BOAR_MIN_PER_DAY;
}

export function rabbitCap(space: string): number {
  return space === ISLET_SPACE ? ISLET_RABBIT_CAP : RABBIT_CAP_DEFAULT;
}

export function boarCap(space: string): number {
  return space === ISLET_SPACE ? ISLET_BOAR_CAP : BOAR_CAP_DEFAULT;
}

/** Seasonal newborn counts for a space and season. */
export function birthsForSeason(space: string, season: SeasonName): SeasonFaunaBirths {
  const table = space === ISLET_SPACE ? ISLET_SEASON_FAUNA_BIRTHS : SEASON_FAUNA_BIRTHS;
  const entry = table[season] ?? SEASON_FAUNA_BIRTHS.spring;
  return { rabbit: entry.rabbit, boar: entry.boar };
}

export function isEnemyKind(kind: string | undefined): kind is EnemyKind {
  return kind === "boar" || kind === "wolf" || kind === "rabbit";
}

export function getEnemyDef(kind: string | undefined): EnemyDef | undefined {
  return isEnemyKind(kind) ? ENEMY_DEFS[kind] : undefined;
}

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

export const INVENTORY_SLOTS = 8;

export const PLAYER_MAX_HEALTH = 100;
export const PLAYER_START_HUNGER = 70;
export const PLAYER_START_THIRST = 70;
export const PLAYER_MAX_HUNGER = 100;
export const PLAYER_MAX_THIRST = 100;

export const MOVE_SPEED = 4.5;

export const HUNGER_DECAY_PER_SEC = 0.35;
export const THIRST_DECAY_PER_SEC = 0.45;
export const STARVATION_DAMAGE_PER_SEC = 2;
export const REGEN_THRESHOLD = 40;
export const REGEN_PER_SEC = 0.5;

export const DAY_LENGTH_TICKS = 1200;
export const NIGHT_START_TIME_OF_DAY = 0.7;

export const SEASON_ORDER = ["spring", "summer", "autumn", "winter"] as const;
export const SEASON_DAYS = 2;

/** Season for a 1-based in-game day; every season lasts SEASON_DAYS days. */
export function seasonForDay(day: number): SeasonName {
  const normalized = Number.isFinite(day) ? Math.max(1, day) : 1;
  const index = Math.floor((normalized - 1) / SEASON_DAYS) % SEASON_ORDER.length;
  return SEASON_ORDER[index]!;
}

/** Season active at a given world tick (uses the tick's clock day). */
export function seasonForTick(tick: number): SeasonName {
  if (!Number.isFinite(tick) || tick < 0) return "spring";
  const day = Math.floor(tick / DAY_LENGTH_TICKS) + 1;
  return seasonForDay(day);
}

export const CROP_MATURE_GROWTH = 400;
export const SEASON_GROWTH_MULTIPLIER: Readonly<Record<SeasonName, number>> = {
  spring: 1.2,
  summer: 1.0,
  autumn: 0.7,
  winter: 0.25,
};
export const PLANT_RANGE = 3.0;
export const CROP_MIN_ENTITY_DISTANCE = 0.8;
export const CROP_BERRY_YIELD = 2;

export const PLAYER_RESPAWN_TICKS = 60;

export const GATHER_RANGE = 2.2;
export const GATHER_COOLDOWN_TICKS = 10;

export const CRAFT_STATION_RANGE = 3.0;

export const PLACE_RANGE = 3.0;
export const PLACE_MIN_ENTITY_DISTANCE = 0.8;

export const CHEST_SLOTS = 12;
export const CHEST_RANGE = 2.0;
export const CHEST_TARGET_RANGE = 2.5;
export const BED_RANGE = 2.0;
export const STRUCTURE_RANGE = 2.0;
export const WALL_HALF_EXTENT = 0.45;

export const DRINK_RANGE = 2.0;
export const DRINK_COOLDOWN_TICKS = 20;
export const DRINK_THIRST_RESTORE = 30;

export const ATTACK_RANGE = 2.5;
export const ATTACK_COOLDOWN_TICKS = 10;
export const FIST_DAMAGE = 3;

export const FISH_WATER_RANGE = 3.0;
export const FISH_COOLDOWN_TICKS = 80;
export const FISH_CATCH_CHANCE = 0.65;

export const CHAT_MAX_LENGTH = 120;

export const TRADE_RANGE = 2.5;
export const TRADER_NAME = "流浪商人";
export const TRADER_SPAWN: Readonly<{ x: number; y: number }> = Object.freeze(
  getTraderSpawn(),
);

export const DEATH_DROP_ITEM = "raw_meat";
export const DEATH_DROP_COUNT = 1;

export const WEATHER_SEGMENT_TICKS = 300;
const WEATHER_SEED = 0x15a1d0;

export type WeatherWeights = Readonly<Record<WeatherKind, number>>;

export const WEATHER_WEIGHTS_BY_SEASON: Readonly<Record<SeasonName, WeatherWeights>> = {
  spring: { clear: 0.45, overcast: 0.25, rain: 0.2, storm: 0.1 },
  summer: { clear: 0.55, overcast: 0.2, rain: 0.15, storm: 0.1 },
  autumn: { clear: 0.35, overcast: 0.3, rain: 0.22, storm: 0.13 },
  winter: { clear: 0.3, overcast: 0.28, rain: 0.18, storm: 0.24 },
};

/**
 * Deterministic weather schedule. The opening segment of day 1 is always
 * clear; afterwards each 300-tick segment picks a kind by weighted hash using
 * the weights of the season that contains the tick.
 */
export function weatherForTick(tick: number): WeatherKind {
  if (!Number.isFinite(tick) || tick < WEATHER_SEGMENT_TICKS) return "clear";
  const seg = Math.floor(tick / WEATHER_SEGMENT_TICKS);
  const roll = hash32(seg, WEATHER_SEED) / 4294967296;
  const weights =
    WEATHER_WEIGHTS_BY_SEASON[seasonForTick(tick)] ?? WEATHER_WEIGHTS_BY_SEASON.spring;
  let threshold = weights.clear;
  if (roll < threshold) return "clear";
  threshold += weights.overcast;
  if (roll < threshold) return "overcast";
  threshold += weights.rain;
  if (roll < threshold) return "rain";
  return "storm";
}

export const CAMPFIRE_INITIAL_FUEL_TICKS = 1200;
export const CAMPFIRE_MAX_FUEL_TICKS = 2400;
export const WOOD_FUEL_TICKS = 600;
export const CAMPFIRE_RANGE = 3.0;

export const CORPSE_TTL_TICKS = 1200;
export const CORPSE_LOOT_RANGE = 1.5;

export const COLD_HUNGER_MULTIPLIER = 1.25;
export const RAIN_THIRST_MULTIPLIER = 0.6;
export const STORM_THIRST_MULTIPLIER = 0.5;
