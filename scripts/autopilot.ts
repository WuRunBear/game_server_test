/**
 * Standalone autonomous survival participant bot.
 *
 * Connects to a running world over WebSocket through the generated TypeScript
 * SDK and plays the survival loop autonomously: eat/drink, gather nearby
 * resources, craft/equip basic tools, avoid predators and navigate around
 * water using the map event. Unlike `sim:world` passive bots or the MCP server
 * (which exposes tools to an LLM), this is a real WebSocket participant that
 * sends real commands and visibly changes the live world.
 *
 * Usage:
 *   pnpm agent:auto --url ws://127.0.0.1:3000 --duration 120
 *   pnpm agent:auto -- --url ws://127.0.0.1:3000 --duration 120 --json
 *   pnpm agent:auto --url ws://127.0.0.1:3000 --world-id alpha --participant-key bot-1
 *   WORLD_TOKEN=... pnpm agent:auto --url ws://127.0.0.1:3000
 *   pnpm tsx scripts/autopilot.ts --help
 *
 * Exit codes:
 *   0  joined and ended by duration, decision limit (--ticks) or SIGINT/SIGTERM
 *      (even if the bot died and respawned during the run)
 *   1  connection failure/timeout, join rejected, or unexpected disconnect
 *   2  invalid CLI arguments
 *
 * Security: the hello token (--token / WORLD_TOKEN / AUTH_TOKEN) is never
 * logged and never included in the summary; log/error strings are redacted.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { WorldClient, type WebSocketCtor } from "../sdk/ts/WorldClient.js";
import {
  PARTICIPANT_KEY_MAX,
  PARTICIPANT_KEY_MIN,
  TOKEN_MAX,
  TOKEN_MIN,
  worldUrl,
  type CommandResultMessage,
  type ErrorMessage,
  type RejectMessage,
  type StateMessage,
  type WelcomeMessage,
  type WireEntity,
  type WireEvent,
  type WireTransform,
} from "../sdk/ts/protocol.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_WORLD_URL = "ws://127.0.0.1:3000";
const DEFAULT_DURATION_SEC = 60;
const DEFAULT_DURATION_MS = 60_000;
const DEFAULT_INTERVAL_MS = 250;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const MAX_INTERVAL_MS = 600_000;
const MAX_CONNECT_TIMEOUT_MS = 600_000;
const CLOSE_WAIT_MS = 300;
const WATER_TILE = 0;

/** Client-side margins inside the survival server's command ranges. */
const GATHER_RANGE_CLIENT = 2.0; // server GATHER_RANGE = 2.2
const CLIENT_DRINK_RANGE = 1.8; // server DRINK_RANGE = 2.0

/** Survival-tuned need thresholds. */
const EAT_HUNGER_THRESHOLD = 75;
const EAT_THIRST_THRESHOLD = 45;
const HEAL_HEALTH_THRESHOLD = 45;
const DRINK_THIRST_THRESHOLD = 60;
const PREFER_FOOD_HUNGER_THRESHOLD = 75;

/** Survival command cooldowns (ticks) converted to milliseconds at runtime. */
const GATHER_COOLDOWN_TICKS = 10;
const DRINK_COOLDOWN_TICKS = 20;
const COOLDOWN_MARGIN_MS = 80;
const CRAFT_RETRY_MS = 1000;
const UNREACHABLE_RETRY_MS = 15_000;

/** Predator kinds and the distance at which the bot starts fleeing. */
const THREAT_RADIUS: Readonly<Record<string, number>> = {
  wolf: 6,
  boar: 4.5,
};

/** Neighbor order used by BFS and fleeing (orthogonals first, then diagonals). */
const DIRECTIONS_8: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

const CRAFT_PRIORITY: readonly string[] = ["axe", "pickaxe"];

// ---------------------------------------------------------------------------
// Pure data helpers / catalogs
// ---------------------------------------------------------------------------

export interface InventorySlotLike {
  itemId: string;
  count: number;
  durability?: number;
  spoilAtTick?: number;
}

export interface NeedsLike {
  hunger: number;
  maxHunger?: number;
  thirst: number;
  maxThirst?: number;
}

export interface HealthLike {
  current: number;
  max?: number;
}

export interface EquipmentLike {
  tool: string | null;
  weapon: string | null;
}

export interface ContentItemInfo {
  id?: string;
  kind?: string;
  stack?: number;
  hunger?: number;
  thirst?: number;
  health?: number;
  toolType?: string;
  attack?: number;
  placeKind?: string;
  maxDurability?: number;
}

export type ItemCatalog = Record<string, ContentItemInfo>;

export interface RecipeLike {
  id: string;
  inputs: Record<string, number>;
  station?: string;
}

export interface SimpleMap {
  width: number;
  height: number;
  tiles: ReadonlyArray<number>;
  floodable?: ReadonlyArray<number>;
  space?: string;
}

export interface Position {
  x: number;
  y: number;
}

export interface MoveStep {
  dx: number;
  dy: number;
  arrived: boolean;
  reachable: boolean;
}

export interface WaterTarget extends Position {
  tileX: number;
  tileY: number;
  distance: number;
}

export interface GatherCandidate {
  eid: number;
  kind: string;
  x: number;
  y: number;
  distance: number;
  yields: string;
  requiresTool: string | null;
}

interface ResourceInfo {
  yields: string;
  requiresTool: string | null;
  food: boolean;
}

const RESOURCE_INFO: Readonly<Record<string, ResourceInfo>> = {
  tree: { yields: "wood", requiresTool: "axe", food: false },
  stone: { yields: "stone", requiresTool: null, food: false },
  driftwood: { yields: "wood", requiresTool: null, food: false },
  berry_bush: { yields: "berry", requiresTool: null, food: true },
  iron_rock: { yields: "iron_ore", requiresTool: "pickaxe", food: false },
  herb: { yields: "herb", requiresTool: null, food: true },
};

/** Fallback catalog used before the game's `content` event arrives. */
export const FALLBACK_ITEMS: ItemCatalog = {
  wood: { id: "wood", kind: "material", stack: 20 },
  stone: { id: "stone", kind: "material", stack: 20 },
  berry: { id: "berry", kind: "food", stack: 10, hunger: 12, thirst: 4 },
  raw_meat: { id: "raw_meat", kind: "food", stack: 10, hunger: 18, health: -5 },
  cooked_meat: { id: "cooked_meat", kind: "food", stack: 10, hunger: 40, health: 10 },
  raw_fish: { id: "raw_fish", kind: "food", stack: 10, hunger: 15, health: -3 },
  cooked_fish: { id: "cooked_fish", kind: "food", stack: 10, hunger: 35, health: 8 },
  rotten: { id: "rotten", kind: "food", stack: 10, hunger: 4, health: -10 },
  herb: { id: "herb", kind: "food", stack: 10, health: 25 },
  axe: { id: "axe", kind: "tool", stack: 1, toolType: "axe", maxDurability: 80 },
  pickaxe: { id: "pickaxe", kind: "tool", stack: 1, toolType: "pickaxe", maxDurability: 80 },
  fishing_rod: { id: "fishing_rod", kind: "tool", stack: 1, toolType: "fishing", maxDurability: 40 },
  spear: { id: "spear", kind: "weapon", stack: 1, attack: 12, maxDurability: 50 },
  iron_ore: { id: "iron_ore", kind: "material", stack: 20 },
  iron_ingot: { id: "iron_ingot", kind: "material", stack: 20 },
  iron_axe: { id: "iron_axe", kind: "tool", stack: 1, toolType: "axe", maxDurability: 200 },
  iron_spear: { id: "iron_spear", kind: "weapon", stack: 1, attack: 20, maxDurability: 120 },
  campfire: { id: "campfire", kind: "placeable", stack: 3, placeKind: "campfire" },
  chest: { id: "chest", kind: "placeable", stack: 5, placeKind: "chest" },
  wall: { id: "wall", kind: "placeable", stack: 10, placeKind: "wall" },
  bed: { id: "bed", kind: "placeable", stack: 1, placeKind: "bed" },
};

export const FALLBACK_RECIPES: readonly RecipeLike[] = [
  { id: "axe", inputs: { wood: 2, stone: 1 } },
  { id: "pickaxe", inputs: { wood: 2, stone: 2 } },
];

// ---------------------------------------------------------------------------
// Pure decision helpers (exported for tests)
// ---------------------------------------------------------------------------

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNumber(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function readTransform(raw: unknown): WireTransform | null {
  if (!isPlainRecord(raw)) return null;
  const x = readNumber(raw.x);
  const y = readNumber(raw.y);
  const space = typeof raw.space === "string" && raw.space.length > 0 ? raw.space : null;
  if (x === null || y === null || space === null) return null;
  return { x, y, space };
}

function readHealthComponent(raw: unknown): { current: number; max: number } | null {
  if (!isPlainRecord(raw)) return null;
  const current = readNumber(raw.current);
  const max = readNumber(raw.max);
  if (current === null || max === null) return null;
  return { current, max };
}

function readNeedsComponent(
  raw: unknown,
): { hunger: number; maxHunger: number; thirst: number; maxThirst: number } | null {
  if (!isPlainRecord(raw)) return null;
  const hunger = readNumber(raw.hunger);
  const thirst = readNumber(raw.thirst);
  if (hunger === null || thirst === null) return null;
  return {
    hunger,
    maxHunger: readNumber(raw.maxHunger) ?? 100,
    thirst,
    maxThirst: readNumber(raw.maxThirst) ?? 100,
  };
}

function readInventorySlots(raw: unknown): Array<InventorySlotLike | null> | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.slots)) return null;
  const slots: Array<InventorySlotLike | null> = [];
  for (const entry of raw.slots) {
    if (!isPlainRecord(entry)) {
      slots.push(null);
      continue;
    }
    const itemId = entry.itemId;
    const count = entry.count;
    if (
      typeof itemId !== "string" ||
      itemId.length === 0 ||
      typeof count !== "number" ||
      !Number.isFinite(count) ||
      count <= 0
    ) {
      slots.push(null);
      continue;
    }
    const slot: InventorySlotLike = { itemId, count };
    if (typeof entry.durability === "number" && Number.isFinite(entry.durability)) {
      slot.durability = entry.durability;
    }
    if (typeof entry.spoilAtTick === "number" && Number.isFinite(entry.spoilAtTick)) {
      slot.spoilAtTick = entry.spoilAtTick;
    }
    slots.push(slot);
  }
  return slots;
}

function readEquipmentComponent(raw: unknown): EquipmentLike | null {
  if (!isPlainRecord(raw)) return null;
  const tool = typeof raw.tool === "string" && raw.tool.length > 0 ? raw.tool : null;
  const weapon = typeof raw.weapon === "string" && raw.weapon.length > 0 ? raw.weapon : null;
  return { tool, weapon };
}

function toolTypeOf(itemId: string | null | undefined, items?: ItemCatalog | null): string | null {
  if (typeof itemId !== "string" || itemId.length === 0) return null;
  const def = (items ?? FALLBACK_ITEMS)[itemId] ?? FALLBACK_ITEMS[itemId];
  if (def?.kind !== "tool" && typeof def?.toolType !== "string") return null;
  return typeof def?.toolType === "string" && def.toolType.length > 0 ? def.toolType : itemId;
}

/**
 * Whether `count` more of `itemId` fits in the inventory slots: either an
 * existing stack has room or there are enough empty slots.
 */
export function canAddItemToInventory(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  itemId: string,
  items?: ItemCatalog | null,
  count = 1,
): boolean {
  if (!Array.isArray(slots) || count <= 0) return false;
  const catalog = items ?? FALLBACK_ITEMS;
  const rawStack = catalog[itemId]?.stack;
  const stack = Math.max(1, Math.floor(rawStack !== undefined && Number.isFinite(rawStack) ? rawStack : 1));
  let remaining = count;
  for (const slot of slots) {
    if (!slot || slot.itemId !== itemId) continue;
    const room = stack - slot.count;
    if (room > 0) remaining -= Math.min(room, remaining);
    if (remaining <= 0) return true;
  }
  let emptySlots = 0;
  for (const slot of slots) {
    if (slot === null || slot === undefined) emptySlots += 1;
  }
  return emptySlots * stack >= remaining;
}

/**
 * Choose the best food slot for the current needs/health. Returns null when
 * no threshold is low or no food helps. Harmful food (negative health) is
 * avoided unless the bot is critically hungry/thirsty or healthy enough.
 */
export function chooseFoodSlot(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  needs: NeedsLike | null | undefined,
  health: HealthLike | null | undefined,
  items?: ItemCatalog | null,
): number | null {
  if (!Array.isArray(slots)) return null;
  const catalog = items ?? FALLBACK_ITEMS;
  const hunger = needs !== null && needs !== undefined && Number.isFinite(needs.hunger) ? needs.hunger : undefined;
  const thirst = needs !== null && needs !== undefined && Number.isFinite(needs.thirst) ? needs.thirst : undefined;
  const hp = health !== null && health !== undefined && Number.isFinite(health.current) ? health.current : undefined;
  const maxHunger = needs?.maxHunger ?? 100;
  const maxThirst = needs?.maxThirst ?? 100;
  const wantHunger = hunger !== undefined && hunger <= EAT_HUNGER_THRESHOLD;
  const wantThirst = thirst !== undefined && thirst <= EAT_THIRST_THRESHOLD;
  const wantHealth = hp !== undefined && hp <= HEAL_HEALTH_THRESHOLD;
  if (!wantHunger && !wantThirst && !wantHealth) return null;

  let bestSlot: number | null = null;
  let bestScore = -Infinity;
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (!slot || typeof slot.itemId !== "string" || !(slot.count > 0)) continue;
    const def = catalog[slot.itemId];
    if (!def || def.kind !== "food") continue;
    const hungerGain = Math.max(0, def.hunger ?? 0);
    const thirstGain = Math.max(0, def.thirst ?? 0);
    const healthDelta = def.health ?? 0;
    const effectiveHunger =
      hunger !== undefined ? Math.min(hungerGain, Math.max(0, maxHunger - hunger)) : hungerGain;
    const effectiveThirst =
      thirst !== undefined ? Math.min(thirstGain, Math.max(0, maxThirst - thirst)) : thirstGain;
    const helpsWanted =
      (wantHunger && effectiveHunger > 0) ||
      (wantThirst && effectiveThirst > 0) ||
      (wantHealth && healthDelta > 0);
    if (!helpsWanted) continue;
    const critical =
      (hunger !== undefined && hunger <= 15) || (thirst !== undefined && thirst <= 15);
    if (healthDelta < 0 && hp !== undefined && hp <= 35 && !critical) continue;
    let score = 0;
    if (wantHunger) score += effectiveHunger;
    if (wantThirst) score += effectiveThirst * 1.5;
    if (healthDelta >= 0) {
      score += healthDelta * (wantHealth ? 2.5 : 0.3);
    } else {
      score += healthDelta * 2.0;
    }
    if (critical && healthDelta < 0) score += 5;
    if (score <= 0 && !critical) continue;
    if (bestSlot === null || score > bestScore + 1e-9) {
      bestSlot = index;
      bestScore = score;
    }
  }
  return bestSlot;
}

/** All tool types currently available either equipped or carried in inventory. */
export function collectAvailableToolTypes(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  equipment: { tool?: string | null; weapon?: string | null } | null | undefined,
  items?: ItemCatalog | null,
): Set<string> {
  const catalog = items ?? FALLBACK_ITEMS;
  const types = new Set<string>();
  const addItem = (itemId: string | null | undefined): void => {
    if (typeof itemId !== "string" || itemId.length === 0) return;
    const def = catalog[itemId] ?? FALLBACK_ITEMS[itemId];
    if (def?.kind !== "tool") return;
    const toolType =
      typeof def.toolType === "string" && def.toolType.length > 0 ? def.toolType : itemId;
    types.add(toolType);
  };
  if (Array.isArray(slots)) {
    for (const slot of slots) {
      if (!slot || typeof slot.itemId !== "string" || !(slot.count > 0)) continue;
      addItem(slot.itemId);
    }
  }
  if (equipment !== null && equipment !== undefined) addItem(equipment.tool ?? null);
  return types;
}

export function findToolSlotForType(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  toolType: string,
  items?: ItemCatalog | null,
): number | null {
  if (!Array.isArray(slots)) return null;
  const catalog = items ?? FALLBACK_ITEMS;
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (!slot || typeof slot.itemId !== "string" || !(slot.count > 0)) continue;
    const def = catalog[slot.itemId] ?? FALLBACK_ITEMS[slot.itemId];
    if (def?.kind === "tool" && def.toolType === toolType) return index;
  }
  return null;
}

export function inventoryHasFood(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  items?: ItemCatalog | null,
): boolean {
  if (!Array.isArray(slots)) return false;
  const catalog = items ?? FALLBACK_ITEMS;
  for (const slot of slots) {
    if (!slot || typeof slot.itemId !== "string" || !(slot.count > 0)) continue;
    if (catalog[slot.itemId]?.kind === "food") return true;
  }
  return false;
}

/**
 * Simulate consuming recipe inputs and adding the output; validates both
 * ingredient counts and output inventory space.
 */
export function canCraftWithInventory(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  recipe: RecipeLike | null | undefined,
  items?: ItemCatalog | null,
): boolean {
  if (!Array.isArray(slots) || !recipe || !isPlainRecord(recipe.inputs)) return false;
  const catalog = items ?? FALLBACK_ITEMS;
  const sim: Array<InventorySlotLike | null> = slots.map((slot) =>
    slot && typeof slot.itemId === "string" && slot.count > 0 ? { ...slot } : null,
  );
  for (const [itemId, rawNeeded] of Object.entries(recipe.inputs)) {
    if (
      typeof rawNeeded !== "number" ||
      !Number.isFinite(rawNeeded) ||
      rawNeeded <= 0 ||
      !Number.isInteger(rawNeeded)
    ) {
      return false;
    }
    let remaining = rawNeeded;
    for (let index = 0; index < sim.length && remaining > 0; index += 1) {
      const slot = sim[index];
      if (!slot || slot.itemId !== itemId) continue;
      const take = Math.min(slot.count, remaining);
      slot.count -= take;
      remaining -= take;
      if (slot.count <= 0) sim[index] = null;
    }
    if (remaining > 0) return false;
  }
  return canAddItemToInventory(sim, recipe.id, catalog, 1);
}

/** Next basic tool recipe worth crafting (axe, then pickaxe), or null. */
export function chooseCraftRecipe(
  slots: ReadonlyArray<InventorySlotLike | null | undefined> | null | undefined,
  equipment: { tool?: string | null; weapon?: string | null } | null | undefined,
  items: ItemCatalog | null | undefined,
  recipes: ReadonlyArray<RecipeLike> | null | undefined,
): string | null {
  if (!Array.isArray(slots) || !Array.isArray(recipes)) return null;
  const catalog = items ?? FALLBACK_ITEMS;
  const available = collectAvailableToolTypes(slots, equipment, catalog);
  for (const toolId of CRAFT_PRIORITY) {
    const def = catalog[toolId] ?? FALLBACK_ITEMS[toolId];
    const requiredType = typeof def?.toolType === "string" ? def.toolType : toolId;
    if (available.has(requiredType)) continue;
    const recipe = recipes.find((candidate) => candidate.id === toolId && candidate.station === undefined);
    if (recipe === undefined) continue;
    if (canCraftWithInventory(slots, recipe, catalog)) return recipe.id;
  }
  return null;
}

function toFloodSet(map: SimpleMap): Set<number> | null {
  if (!Array.isArray(map.floodable) || map.floodable.length === 0) return null;
  return new Set(map.floodable);
}

export function isWalkableTile(
  map: SimpleMap,
  tx: number,
  ty: number,
  options: { highTide?: boolean; floodable?: ReadonlySet<number> | null } = {},
): boolean {
  if (!Number.isInteger(tx) || !Number.isInteger(ty)) return false;
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  const index = ty * map.width + tx;
  if (map.tiles[index] === WATER_TILE) return false;
  if (options.highTide === true && options.floodable !== null && options.floodable !== undefined) {
    if (options.floodable.has(index)) return false;
  }
  return true;
}

function isTileWater(map: SimpleMap, tx: number, ty: number): boolean {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return map.tiles[ty * map.width + tx] === WATER_TILE;
}

/** Euclidean distance from a continuous position to the closest water tile square. */
export function nearestWaterTileDistance(map: SimpleMap, x: number, y: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return Infinity;
  let best = Infinity;
  for (let ty = 0; ty < map.height; ty += 1) {
    const rowOffset = ty * map.width;
    for (let tx = 0; tx < map.width; tx += 1) {
      if (map.tiles[rowOffset + tx] !== WATER_TILE) continue;
      const closestX = Math.min(Math.max(x, tx), tx + 1);
      const closestY = Math.min(Math.max(y, ty), ty + 1);
      const distance = Math.hypot(x - closestX, y - closestY);
      if (distance < best) {
        best = distance;
        if (best === 0) return 0;
      }
    }
  }
  return best;
}

export function isNearWater(
  map: SimpleMap,
  x: number,
  y: number,
  range: number = CLIENT_DRINK_RANGE,
): boolean {
  return nearestWaterTileDistance(map, x, y) <= range;
}

/**
 * Nearest walkable shore tile center that is within `drinkRange` of water.
 * Ties break by tileY then tileX for deterministic navigation.
 */
export function findNearestWaterTarget(
  map: SimpleMap | null | undefined,
  x: number,
  y: number,
  options: {
    drinkRange?: number;
    highTide?: boolean;
    isExcluded?: (tileX: number, tileY: number) => boolean;
  } = {},
): WaterTarget | null {
  if (!map || map.width <= 0 || map.height <= 0) return null;
  const drinkRange = options.drinkRange ?? CLIENT_DRINK_RANGE;
  const highTide = options.highTide === true;
  const floodSet = highTide ? toFloodSet(map) : null;
  let best: WaterTarget | null = null;
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      if (!isWalkableTile(map, tx, ty, { highTide, floodable: floodSet })) continue;
      if (options.isExcluded !== undefined && options.isExcluded(tx, ty)) continue;
      let touchesWater = false;
      for (let oy = -1; oy <= 1 && !touchesWater; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          if (ox === 0 && oy === 0) continue;
          if (isTileWater(map, tx + ox, ty + oy)) {
            touchesWater = true;
            break;
          }
        }
      }
      if (!touchesWater) continue;
      const cx = tx + 0.5;
      const cy = ty + 0.5;
      if (nearestWaterTileDistance(map, cx, cy) > drinkRange) continue;
      const distance = Math.hypot(cx - x, cy - y);
      if (
        best === null ||
        distance < best.distance - 1e-9 ||
        (Math.abs(distance - best.distance) <= 1e-9 &&
          (ty < best.tileY || (ty === best.tileY && tx < best.tileX)))
      ) {
        best = { x: cx, y: cy, tileX: tx, tileY: ty, distance };
      }
    }
  }
  return best;
}

/**
 * One movement step toward `target`. Without a map this is a direct unit
 * vector. With a map it runs 8-neighbor BFS over walkable (non-water, and
 * non-flooded at high tide) tiles with corner checks and steers to the next
 * waypoint tile center (or directly to the target in the final tile).
 */
export function nextStepToward(
  map: SimpleMap | null | undefined,
  from: Position,
  target: Position,
  options: { highTide?: boolean; stopDistance?: number } = {},
): MoveStep {
  const stopDistance = options.stopDistance ?? 0;
  const totalDx = target.x - from.x;
  const totalDy = target.y - from.y;
  const distance = Math.hypot(totalDx, totalDy);
  if (distance <= stopDistance || distance === 0) {
    return { dx: 0, dy: 0, arrived: true, reachable: true };
  }
  if (!map || map.width <= 0 || map.height <= 0 || map.tiles.length < map.width * map.height) {
    return { dx: totalDx / distance, dy: totalDy / distance, arrived: false, reachable: true };
  }
  const highTide = options.highTide === true;
  const floodSet = highTide ? toFloodSet(map) : null;
  const walk = (tx: number, ty: number): boolean =>
    isWalkableTile(map, tx, ty, { highTide, floodable: floodSet });
  const startTx = Math.floor(from.x);
  const startTy = Math.floor(from.y);
  const goalTx = Math.floor(target.x);
  const goalTy = Math.floor(target.y);
  if (!walk(goalTx, goalTy)) return { dx: 0, dy: 0, arrived: false, reachable: false };
  if (startTx === goalTx && startTy === goalTy) {
    return { dx: totalDx / distance, dy: totalDy / distance, arrived: false, reachable: true };
  }
  if (startTx < 0 || startTy < 0 || startTx >= map.width || startTy >= map.height) {
    return { dx: 0, dy: 0, arrived: false, reachable: false };
  }

  const width = map.width;
  const height = map.height;
  const size = width * height;
  const prev = new Int32Array(size);
  prev.fill(-1);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  const startIdx = startTy * width + startTx;
  const goalIdx = goalTy * width + goalTx;
  prev[startIdx] = startIdx;
  queue[tail++] = startIdx;

  let found = false;
  while (head < tail && !found) {
    const idx = queue[head++]!;
    const tx = idx % width;
    const ty = Math.floor(idx / width);
    for (const [ox, oy] of DIRECTIONS_8) {
      const nx = tx + ox;
      const ny = ty + oy;
      if (!walk(nx, ny)) continue;
      if (ox !== 0 && oy !== 0) {
        if (!walk(tx + ox, ty) || !walk(tx, ty + oy)) continue;
      }
      const nextIdx = ny * width + nx;
      if (prev[nextIdx] !== -1) continue;
      prev[nextIdx] = idx;
      queue[tail++] = nextIdx;
      if (nextIdx === goalIdx) {
        found = true;
        break;
      }
    }
  }
  if (!found) return { dx: 0, dy: 0, arrived: false, reachable: false };

  const path: number[] = [];
  let cursor = goalIdx;
  let guard = 0;
  while (cursor !== startIdx && guard <= size) {
    path.push(cursor);
    const parent = prev[cursor];
    if (parent === undefined || parent < 0 || parent === cursor) break;
    cursor = parent;
    guard += 1;
  }
  path.reverse();
  const nextIdx = path[0];
  if (nextIdx === undefined) {
    return { dx: totalDx / distance, dy: totalDy / distance, arrived: false, reachable: true };
  }
  let steerX: number;
  let steerY: number;
  if (nextIdx === goalIdx) {
    steerX = target.x;
    steerY = target.y;
  } else {
    steerX = (nextIdx % width) + 0.5;
    steerY = Math.floor(nextIdx / width) + 0.5;
  }
  const stepDx = steerX - from.x;
  const stepDy = steerY - from.y;
  const stepLength = Math.hypot(stepDx, stepDy);
  if (stepLength <= 1e-6) {
    return { dx: totalDx / distance, dy: totalDy / distance, arrived: false, reachable: true };
  }
  return { dx: stepDx / stepLength, dy: stepDy / stepLength, arrived: false, reachable: true };
}

/** Direction away from the nearest threat, preferring a walkable neighbor tile. */
export function chooseFleeDirection(
  map: SimpleMap | null | undefined,
  from: Position,
  threats: ReadonlyArray<Position>,
  options: { highTide?: boolean } = {},
): { dx: number; dy: number } | null {
  if (!Array.isArray(threats) || threats.length === 0) return null;
  let nearest: Position | null = null;
  let nearestDistance = Infinity;
  for (const threat of threats) {
    if (!Number.isFinite(threat.x) || !Number.isFinite(threat.y)) continue;
    const distance = Math.hypot(from.x - threat.x, from.y - threat.y);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = threat;
    }
  }
  if (nearest === null) return null;
  let awayX = from.x - nearest.x;
  let awayY = from.y - nearest.y;
  let awayLength = Math.hypot(awayX, awayY);
  if (awayLength <= 1e-6) {
    awayX = 1;
    awayY = 0;
    awayLength = 1;
  }
  const away = { dx: awayX / awayLength, dy: awayY / awayLength };
  if (!map || map.width <= 0 || map.height <= 0) return away;

  const highTide = options.highTide === true;
  const floodSet = highTide ? toFloodSet(map) : null;
  const tx = Math.floor(from.x);
  const ty = Math.floor(from.y);
  const walk = (nx: number, ny: number): boolean =>
    isWalkableTile(map, nx, ny, { highTide, floodable: floodSet });
  let best: { x: number; y: number; minDistance: number; alignment: number } | null = null;
  for (const [ox, oy] of DIRECTIONS_8) {
    const nx = tx + ox;
    const ny = ty + oy;
    if (!walk(nx, ny)) continue;
    if (ox !== 0 && oy !== 0) {
      if (!walk(tx + ox, ty) || !walk(tx, ty + oy)) continue;
    }
    const cx = nx + 0.5;
    const cy = ny + 0.5;
    let minDistance = Infinity;
    for (const threat of threats) {
      if (!Number.isFinite(threat.x) || !Number.isFinite(threat.y)) continue;
      minDistance = Math.min(minDistance, Math.hypot(cx - threat.x, cy - threat.y));
    }
    const vx = cx - from.x;
    const vy = cy - from.y;
    const vLength = Math.hypot(vx, vy);
    const alignment = vLength > 0 ? (vx * away.dx + vy * away.dy) / vLength : -Infinity;
    if (
      best === null ||
      minDistance > best.minDistance + 1e-9 ||
      (Math.abs(minDistance - best.minDistance) <= 1e-9 && alignment > best.alignment + 1e-9)
    ) {
      best = { x: cx, y: cy, minDistance, alignment };
    }
  }
  if (best === null) return away;
  const dx = best.x - from.x;
  const dy = best.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length <= 1e-6) return away;
  return { dx: dx / length, dy: dy / length };
}

export interface SelectGatherOptions {
  items?: ItemCatalog | null;
  availableToolTypes?: ReadonlySet<string>;
  equippedTool?: string | null;
  canCarry?: (itemId: string) => boolean;
  preferFood?: boolean;
  maxDistance?: number;
  isExcluded?: (eid: number) => boolean;
}

function toolTypeSetFromEquipped(
  equippedTool: string | null | undefined,
  items: ItemCatalog | null | undefined,
): Set<string> {
  const types = new Set<string>();
  const type = toolTypeOf(equippedTool, items);
  if (type !== null) types.add(type);
  return types;
}

/**
 * Pick the best visible resource node/crop for the bot. Considers resource
 * components (remaining > 0, crop ready), tool requirements, space, carrying
 * capacity, exclusion and (optionally) a bias towards food resources.
 */
export function selectGatherTarget(
  entities: Iterable<WireEntity>,
  self: { entityId: number; x: number; y: number; space: string },
  options: SelectGatherOptions = {},
): GatherCandidate | null {
  const available =
    options.availableToolTypes ?? toolTypeSetFromEquipped(options.equippedTool, options.items);
  let best: GatherCandidate | null = null;
  let bestScore = Infinity;
  let bestDistance = Infinity;
  for (const entity of entities) {
    if (!entity || typeof entity !== "object") continue;
    if (entity.id === self.entityId) continue;
    const kind = entity.kind;
    if (typeof kind !== "string") continue;
    const transform = readTransform(entity.transform);
    if (transform === null || transform.space !== self.space) continue;
    const components = isPlainRecord(entity.components) ? entity.components : {};

    let info: ResourceInfo;
    if (kind === "crop") {
      const crop = components.Crop;
      if (!isPlainRecord(crop) || crop.ready !== true) continue;
      info = { yields: "berry", requiresTool: null, food: true };
    } else {
      const resourceInfo = Object.prototype.hasOwnProperty.call(RESOURCE_INFO, kind)
        ? RESOURCE_INFO[kind]
        : undefined;
      if (resourceInfo === undefined) continue;
      const node = components.ResourceNode;
      if (!isPlainRecord(node)) continue;
      const remaining = readNumber(node.remaining);
      if (remaining === null || remaining <= 0) continue;
      info = resourceInfo;
    }
    if (info.requiresTool !== null && !available.has(info.requiresTool)) continue;
    if (options.canCarry !== undefined && !options.canCarry(info.yields)) continue;
    if (options.isExcluded !== undefined && options.isExcluded(entity.id)) continue;
    const distance = Math.hypot(transform.x - self.x, transform.y - self.y);
    if (options.maxDistance !== undefined && distance > options.maxDistance) continue;
    const score = distance - (options.preferFood === true && info.food ? 4 : 0);
    if (
      best === null ||
      score < bestScore - 1e-9 ||
      (Math.abs(score - bestScore) <= 1e-9 && distance < bestDistance - 1e-9) ||
      (Math.abs(score - bestScore) <= 1e-9 && Math.abs(distance - bestDistance) <= 1e-9 && entity.id < best.eid)
    ) {
      best = {
        eid: entity.id,
        kind,
        x: transform.x,
        y: transform.y,
        distance,
        yields: info.yields,
        requiresTool: info.requiresTool,
      };
      bestScore = score;
      bestDistance = distance;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Runtime helpers
// ---------------------------------------------------------------------------

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function envString(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function defaultParticipantKey(): string {
  return `autopilot-${randomBytes(4).toString("hex")}`;
}

function parseMapPayload(payload: unknown): SimpleMap | null {
  if (!isPlainRecord(payload)) return null;
  const width = payload.width;
  const height = payload.height;
  const tiles = payload.tiles;
  if (typeof width !== "number" || !Number.isInteger(width) || width <= 0) return null;
  if (typeof height !== "number" || !Number.isInteger(height) || height <= 0) return null;
  if (width * height > 1_000_000) return null;
  if (!Array.isArray(tiles) || tiles.length < width * height) return null;
  const copy: number[] = new Array(width * height);
  for (let index = 0; index < copy.length; index += 1) {
    const value = tiles[index];
    copy[index] = typeof value === "number" && Number.isFinite(value) ? value : WATER_TILE;
  }
  let floodable: number[] | undefined;
  if (Array.isArray(payload.floodable)) {
    floodable = [];
    for (const value of payload.floodable) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < copy.length) {
        floodable.push(value);
      }
    }
  }
  const space =
    typeof payload.space === "string" && payload.space.length > 0 ? payload.space : "default";
  return {
    space,
    width,
    height,
    tiles: copy,
    ...(floodable !== undefined ? { floodable } : {}),
  };
}

function parseContentPayload(payload: unknown): { items: ItemCatalog; recipes: RecipeLike[] } {
  const items: ItemCatalog = { ...FALLBACK_ITEMS };
  const recipes: RecipeLike[] = [...FALLBACK_RECIPES];
  if (!isPlainRecord(payload)) return { items, recipes };
  if (isPlainRecord(payload.items)) {
    for (const [id, raw] of Object.entries(payload.items)) {
      if (!isPlainRecord(raw)) continue;
      const def: ContentItemInfo = { id: typeof raw.id === "string" ? raw.id : id };
      if (typeof raw.kind === "string") def.kind = raw.kind;
      if (typeof raw.stack === "number" && Number.isFinite(raw.stack)) def.stack = raw.stack;
      if (typeof raw.hunger === "number" && Number.isFinite(raw.hunger)) def.hunger = raw.hunger;
      if (typeof raw.thirst === "number" && Number.isFinite(raw.thirst)) def.thirst = raw.thirst;
      if (typeof raw.health === "number" && Number.isFinite(raw.health)) def.health = raw.health;
      if (typeof raw.toolType === "string") def.toolType = raw.toolType;
      if (typeof raw.attack === "number" && Number.isFinite(raw.attack)) def.attack = raw.attack;
      if (typeof raw.placeKind === "string") def.placeKind = raw.placeKind;
      if (typeof raw.maxDurability === "number" && Number.isFinite(raw.maxDurability)) {
        def.maxDurability = raw.maxDurability;
      }
      items[id] = def;
    }
  }
  if (Array.isArray(payload.recipes)) {
    const parsed: RecipeLike[] = [];
    for (const raw of payload.recipes) {
      if (!isPlainRecord(raw)) continue;
      const id = raw.id;
      const inputsRaw = raw.inputs;
      if (typeof id !== "string" || id.length === 0 || !isPlainRecord(inputsRaw)) continue;
      const inputs: Record<string, number> = {};
      for (const [key, value] of Object.entries(inputsRaw)) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) inputs[key] = value;
      }
      const recipe: RecipeLike = { id, inputs };
      if (typeof raw.station === "string") recipe.station = raw.station;
      parsed.push(recipe);
    }
    if (parsed.length > 0) {
      recipes.splice(0, recipes.length, ...parsed);
    }
  }
  return { items, recipes };
}

function isHighTide(entities: ReadonlyMap<number, WireEntity>): boolean {
  for (const entity of entities.values()) {
    const tide = entity.components?.Tide;
    if (isPlainRecord(tide) && tide.level === "high") return true;
  }
  return false;
}

interface NearbyThreat extends Position {
  kind: string;
  distance: number;
}

function findNearbyThreats(
  entities: ReadonlyMap<number, WireEntity>,
  selfId: number,
  space: string,
  x: number,
  y: number,
): NearbyThreat[] {
  const threats: NearbyThreat[] = [];
  for (const entity of entities.values()) {
    if (entity.id === selfId) continue;
    const radius = THREAT_RADIUS[entity.kind];
    if (radius === undefined) continue;
    const transform = readTransform(entity.transform);
    if (transform === null || transform.space !== space) continue;
    const health = readHealthComponent(entity.components?.Health);
    if (health !== null && health.current <= 0) continue;
    const distance = Math.hypot(transform.x - x, transform.y - y);
    if (distance <= radius) {
      threats.push({ x: transform.x, y: transform.y, kind: entity.kind, distance });
    }
  }
  threats.sort((left, right) => left.distance - right.distance);
  return threats;
}

// ---------------------------------------------------------------------------
// Clock abstraction
// ---------------------------------------------------------------------------

export interface AutopilotTimerHandle {
  cancel(): void;
}

export interface AutopilotClock {
  now(): number;
  setInterval(callback: () => void, ms: number): AutopilotTimerHandle;
  setTimeout(callback: () => void, ms: number): AutopilotTimerHandle;
}

const REAL_CLOCK: AutopilotClock = {
  now: () => Date.now(),
  setInterval: (callback, ms) => {
    const timer = setInterval(callback, ms);
    if (typeof timer.unref === "function") timer.unref();
    return { cancel: () => clearInterval(timer) };
  },
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    if (typeof timer.unref === "function") timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
};

function normalizePositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// Autopilot handle / runner
// ---------------------------------------------------------------------------

export type AutopilotStopReason =
  | "duration"
  | "ticks"
  | "signal"
  | "disconnect"
  | "reject"
  | "connect_failed"
  | "connect_timeout";

export interface AutopilotReadyResult {
  joined: boolean;
  rejected?: string;
  error?: { code: string; message: string };
}

export interface AutopilotOptions {
  url: string;
  worldId?: string;
  participantKey?: string;
  token?: string;
  /** Total run duration in ms; 0 = until signal/close (default 60000). */
  durationMs?: number;
  /** Optional maximum number of decision steps (in addition to duration). */
  ticks?: number;
  /** Decision interval in ms (default 250). */
  intervalMs?: number;
  /** Wait for welcome/reject before giving up (default 5000). */
  connectTimeoutMs?: number;
  quiet?: boolean;
  log?: (line: string) => void;
  WebSocket?: WebSocketCtor;
  signal?: AbortSignal;
  clock?: AutopilotClock;
}

export interface AutopilotInventoryEntry {
  slot: number;
  itemId: string;
  count: number;
  durability?: number;
}

export interface AutopilotSummary {
  joined: boolean;
  participantKey: string;
  worldId: string | null;
  url: string;
  sessionId: string | null;
  entityId: number | null;
  stopReason: AutopilotStopReason | null;
  exitCode: 0 | 1;
  durationMs: number;
  decisions: number;
  tick: number;
  tickRate: number | null;
  commandsSent: number;
  commandsOk: number;
  commandsErrors: number;
  commandsPending: number;
  commandsByName: Record<string, number>;
  actions: Record<string, number>;
  resourcesGathered: Record<string, number>;
  deaths: number;
  respawns: number;
  noticesReceived: number;
  lastNotice: string | null;
  lastCommandError: string | null;
  lastReject: string | null;
  lastError: { code: string; message: string } | null;
  contentReceived: boolean;
  mapsReceived: string[];
  final: {
    alive: boolean;
    dead: boolean;
    space: string | null;
    position: { x: number; y: number } | null;
    health: { current: number; max: number } | null;
    needs: { hunger: number; maxHunger: number; thirst: number; maxThirst: number } | null;
    equipment: { tool: string | null; weapon: string | null } | null;
    inventory: AutopilotInventoryEntry[];
  };
}

export interface AutopilotHandle {
  readonly client: WorldClient;
  readonly ready: Promise<AutopilotReadyResult>;
  readonly closed: Promise<void>;
  readonly decisions: number;
  /** Perform one decision step immediately (manual driving for tests). */
  step(): void;
  getSummary(): AutopilotSummary;
  /** Close the socket cleanly; idempotent. */
  close(reason?: AutopilotStopReason): Promise<void>;
}

export function autopilotExitCode(
  summary: Pick<AutopilotSummary, "joined" | "stopReason">,
): 0 | 1 {
  if (!summary.joined) return 1;
  if (
    summary.stopReason === null ||
    summary.stopReason === "duration" ||
    summary.stopReason === "ticks" ||
    summary.stopReason === "signal"
  ) {
    return 0;
  }
  return 1;
}

export function createAutopilot(options: AutopilotOptions): AutopilotHandle {
  if (
    options === null ||
    typeof options !== "object" ||
    typeof options.url !== "string" ||
    options.url.length === 0
  ) {
    throw new Error("createAutopilot: options.url must be a non-empty string");
  }
  const clock = options.clock ?? REAL_CLOCK;
  const worldId =
    options.worldId !== undefined && options.worldId.length > 0 ? options.worldId : undefined;
  const effectiveUrl = worldId !== undefined ? worldUrl(options.url, worldId) : options.url;
  const participantKey =
    options.participantKey !== undefined && options.participantKey.length > 0
      ? options.participantKey
      : defaultParticipantKey();
  const token = options.token;
  const quiet = options.quiet === true;
  const connectTimeoutMs = normalizePositiveInt(
    options.connectTimeoutMs,
    DEFAULT_CONNECT_TIMEOUT_MS,
    1,
    MAX_CONNECT_TIMEOUT_MS,
  );
  const logSink: (line: string) => void =
    options.log ??
    ((line: string) => {
      try {
        process.stderr.write(line + "\n");
      } catch {
        // Ignore broken stderr.
      }
    });
  const redact = (text: string): string =>
    typeof token === "string" && token.length > 0 ? text.split(token).join("[redacted]") : text;
  const safeLog = (line: string): void => {
    if (quiet) return;
    try {
      logSink(redact(line));
    } catch {
      // A broken diagnostic logger must never crash the bot.
    }
  };

  const wsCtor = options.WebSocket ?? (WebSocket as unknown as WebSocketCtor);
  const client = new WorldClient({
    url: effectiveUrl,
    participantKey,
    ...(token !== undefined ? { token } : {}),
    WebSocket: wsCtor,
  });

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  let joinedEver = false;
  let welcome: WelcomeMessage | null = null;
  let lastReject: string | null = null;
  let lastError: { code: string; message: string } | null = null;
  let stopReason: AutopilotStopReason | null = null;
  let closing = false;
  let finalized = false;
  let socketClosed = false;
  let closePromise: Promise<void> | null = null;
  let readySettled = false;
  let resolveReady!: (value: AutopilotReadyResult) => void;
  const ready = new Promise<AutopilotReadyResult>((resolvePromise) => {
    resolveReady = resolvePromise;
  });
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });
  const closeWaiters: Array<() => void> = [];
  let connectTimer: AutopilotTimerHandle | null = null;
  const startedAt = clock.now();

  const maps = new Map<string, SimpleMap>();
  let itemsCatalog: ItemCatalog = { ...FALLBACK_ITEMS };
  let recipes: RecipeLike[] = [...FALLBACK_RECIPES];
  let contentReceived = false;

  interface PendingCommand {
    name: string;
  }
  const pendingCommands = new Map<string, PendingCommand>();

  const counters = {
    decisions: 0,
    commandsSent: 0,
    commandsOk: 0,
    commandsErrors: 0,
    deaths: 0,
    respawns: 0,
    noticesReceived: 0,
    sendFailures: 0,
  };
  const commandsByName: Record<string, number> = {};
  const actions: Record<string, number> = {
    move: 0,
    gather: 0,
    eat: 0,
    drink: 0,
    craft: 0,
    equip: 0,
    flee: 0,
    waitDead: 0,
  };
  const resourcesGathered: Record<string, number> = {};
  let lastCommandError: string | null = null;
  let lastNotice: string | null = null;
  let lastMove = { dx: 0, dy: 0 };
  let lastGatherAt = -Infinity;
  let lastDrinkAt = -Infinity;
  let lastCraftAt = -Infinity;
  let wasDead = false;
  const unreachableUntil = new Map<number, number>();
  const unreachableWaterUntil = new Map<string, number>();

  function incrementAction(key: string): void {
    actions[key] = (actions[key] ?? 0) + 1;
  }

  function setStopReason(reason: AutopilotStopReason): void {
    if (stopReason === null) stopReason = reason;
  }

  function settleReady(value: AutopilotReadyResult): void {
    if (readySettled) return;
    readySettled = true;
    if (connectTimer !== null) {
      connectTimer.cancel();
      connectTimer = null;
    }
    resolveReady(value);
  }

  function finalizeClosed(): void {
    if (finalized) return;
    finalized = true;
    if (connectTimer !== null) {
      connectTimer.cancel();
      connectTimer = null;
    }
    for (const waiter of closeWaiters.splice(0)) {
      try {
        waiter();
      } catch {
        // Ignore waiter errors.
      }
    }
    resolveClosed();
  }

  // -------------------------------------------------------------------------
  // Client event handling
  // -------------------------------------------------------------------------

  function handleStateEvents(message: StateMessage): void {
    const events = message.events;
    if (!Array.isArray(events)) return;
    const selfId = client.entityId;
    for (const raw of events) {
      if (typeof raw !== "object" || raw === null) continue;
      const event = raw as WireEvent;
      if (typeof event.name !== "string") continue;
      const payload = event.payload;
      if (event.name === "map") {
        const parsed = parseMapPayload(payload);
        if (parsed !== null) {
          maps.set(parsed.space ?? "default", parsed);
        }
        continue;
      }
      if (event.name === "content") {
        const parsed = parseContentPayload(payload);
        itemsCatalog = parsed.items;
        recipes = parsed.recipes;
        contentReceived = true;
        continue;
      }
      if (!isPlainRecord(payload)) continue;
      if (event.name === "gather") {
        if (selfId !== null && payload.entityId === selfId && typeof payload.itemId === "string") {
          const rawCount = payload.count;
          const count =
            typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0
              ? rawCount
              : 1;
          resourcesGathered[payload.itemId] = (resourcesGathered[payload.itemId] ?? 0) + count;
          const kind = typeof payload.kind === "string" ? payload.kind : "resource";
          safeLog(`gathered ${kind} -> ${payload.itemId} x${count}`);
        }
        continue;
      }
      if (event.name === "notice") {
        counters.noticesReceived += 1;
        const level = typeof payload.level === "string" ? payload.level : "info";
        const text = typeof payload.message === "string" ? payload.message : "";
        lastNotice = redact(`${level}: ${text}`);
        if (text.length > 0) safeLog(`notice(${level}): ${text}`);
        continue;
      }
      if (event.name === "player-died") {
        if (selfId !== null && payload.entityId === selfId) {
          counters.deaths += 1;
          wasDead = true;
          safeLog("died; waiting for respawn");
        }
        continue;
      }
      if (event.name === "player-respawned") {
        if (selfId !== null && payload.entityId === selfId) {
          counters.respawns += 1;
          wasDead = false;
          lastMove = { dx: 0, dy: 0 };
          safeLog("respawned");
        }
      }
    }
  }

  client.on("welcome", (message: WelcomeMessage) => {
    joinedEver = true;
    welcome = message;
    lastReject = null;
    safeLog(
      `joined world as ${message.participantKey} (session ${message.sessionId}, entity ${
        message.entityId === null ? "none" : String(message.entityId)
      })`,
    );
    settleReady({ joined: true });
  });

  client.on("reject", (message: RejectMessage) => {
    lastReject = message.reason;
    setStopReason("reject");
    safeLog(`join rejected: ${message.reason}`);
    settleReady({ joined: false, rejected: message.reason });
  });

  client.on("state", (message: StateMessage) => {
    handleStateEvents(message);
  });

  client.on("commandResult", (message: CommandResultMessage) => {
    const pending = pendingCommands.get(message.requestId);
    if (pending === undefined) return;
    pendingCommands.delete(message.requestId);
    if (message.ok) {
      counters.commandsOk += 1;
      return;
    }
    counters.commandsErrors += 1;
    lastCommandError = redact(
      `${message.name}${message.error !== undefined ? `: ${message.error}` : ": error"}`,
    );
    safeLog(`command ${message.name} failed: ${message.error ?? "error"}`);
  });

  client.on("error", (message: ErrorMessage) => {
    lastError = { code: message.code, message: redact(message.message) };
    safeLog(`server error ${message.code}: ${message.message}`);
  });

  client.on("clientError", (error: Error) => {
    lastError = { code: "client_error", message: redact(error.message) };
    safeLog(`connection error: ${error.message}`);
  });

  client.on("close", (event: { code: number; reason: string }) => {
    socketClosed = true;
    if (stopReason === null) {
      setStopReason(lastReject !== null ? "reject" : joinedEver ? "disconnect" : "connect_failed");
    }
    if (!readySettled) {
      settleReady({
        joined: false,
        ...(lastReject !== null ? { rejected: lastReject } : {}),
        ...(lastError !== null ? { error: lastError } : {}),
      });
    }
    safeLog(
      `connection closed (code ${event.code}${event.reason.length > 0 ? `: ${event.reason}` : ""})`,
    );
    finalizeClosed();
  });

  // -------------------------------------------------------------------------
  // Command sending
  // -------------------------------------------------------------------------

  function sendGameCommand(name: string, payload: unknown, actionKey?: string): boolean {
    if (finalized || closing || !client.isOpen || !client.joined) return false;
    let requestId: string;
    try {
      requestId = client.sendCommand(name, payload);
    } catch (error) {
      counters.sendFailures += 1;
      lastError = { code: "send_failed", message: redact(describeError(error)) };
      safeLog(`failed to send ${name}: ${describeError(error)}`);
      return false;
    }
    pendingCommands.set(requestId, { name });
    counters.commandsSent += 1;
    commandsByName[name] = (commandsByName[name] ?? 0) + 1;
    if (actionKey !== undefined) incrementAction(actionKey);
    return true;
  }

  function sendMove(dx: number, dy: number, reason?: string): void {
    const length = Math.hypot(dx, dy);
    if (!Number.isFinite(length) || length <= 1e-6) return;
    const nx = dx / length;
    const ny = dy / length;
    if (Math.abs(nx - lastMove.dx) <= 0.02 && Math.abs(ny - lastMove.dy) <= 0.02) return;
    if (sendGameCommand("move", { dx: nx, dy: ny }, "move")) {
      lastMove = { dx: nx, dy: ny };
      safeLog(`move (${nx.toFixed(2)}, ${ny.toFixed(2)})${reason ? ` toward ${reason}` : ""}`);
    }
  }

  function stopMoving(): void {
    if (lastMove.dx === 0 && lastMove.dy === 0) return;
    if (sendGameCommand("move", { dx: 0, dy: 0 })) {
      lastMove = { dx: 0, dy: 0 };
      safeLog("stop moving");
    }
  }

  // -------------------------------------------------------------------------
  // Decision step
  // -------------------------------------------------------------------------

  function step(): void {
    if (finalized || closing || !client.isOpen || !client.joined) return;
    const selfId = client.entityId;
    if (selfId === null) return;
    const self = client.entities.get(selfId);
    if (self === undefined) return;
    const now = clock.now();
    counters.decisions += 1;

    const components = isPlainRecord(self.components) ? self.components : {};
    const health = readHealthComponent(components.Health);
    const needs = readNeedsComponent(components.Needs);
    const slots = readInventorySlots(components.Inventory);
    const equipment = readEquipmentComponent(components.Equipment);
    const dead = components.Dead !== undefined || (health !== null && health.current <= 0);

    if (dead) {
      if (!wasDead) {
        wasDead = true;
        safeLog("died; waiting for respawn");
      }
      stopMoving();
      incrementAction("waitDead");
      return;
    }
    wasDead = false;

    const transform = readTransform(self.transform);
    const space = transform?.space ?? null;
    const map = space !== null ? maps.get(space) ?? null : null;
    const highTide = isHighTide(client.entities);
    const tickRate = client.tickRate !== null && client.tickRate > 0 ? client.tickRate : 20;
    const gatherCooldownMs = Math.ceil((GATHER_COOLDOWN_TICKS * 1000) / tickRate) + COOLDOWN_MARGIN_MS;
    const drinkCooldownMs = Math.ceil((DRINK_COOLDOWN_TICKS * 1000) / tickRate) + COOLDOWN_MARGIN_MS;

    // 1. Drink at the shore or navigate to the nearest safe shore tile. Water
    // is free and reliable, so it comes before eating thirst-restoring food.
    if (
      transform !== null &&
      map !== null &&
      needs !== null &&
      needs.thirst <= DRINK_THIRST_THRESHOLD
    ) {
      if (isNearWater(map, transform.x, transform.y, CLIENT_DRINK_RANGE)) {
        stopMoving();
        if (now - lastDrinkAt >= drinkCooldownMs) {
          if (sendGameCommand("drink", {}, "drink")) {
            lastDrinkAt = now;
            safeLog("drink");
          }
        }
        return;
      }
      const waterTarget = findNearestWaterTarget(map, transform.x, transform.y, {
        drinkRange: CLIENT_DRINK_RANGE,
        highTide,
        isExcluded: (tileX, tileY) =>
          (unreachableWaterUntil.get(`${tileX},${tileY}`) ?? 0) > now,
      });
      if (waterTarget !== null) {
        const stepInfo = nextStepToward(map, transform, waterTarget, {
          highTide,
          stopDistance: 0.15,
        });
        if (stepInfo.reachable && !stepInfo.arrived) {
          sendMove(stepInfo.dx, stepInfo.dy, "water");
        } else {
          if (!stepInfo.reachable) {
            unreachableWaterUntil.set(
              `${waterTarget.tileX},${waterTarget.tileY}`,
              now + UNREACHABLE_RETRY_MS,
            );
          }
          stopMoving();
        }
        return;
      }
    }

    // 2. Eat/drink from inventory when a need/health threshold is low.
    const foodSlot = chooseFoodSlot(slots, needs, health, itemsCatalog);
    if (foodSlot !== null) {
      const itemId = slots?.[foodSlot]?.itemId ?? "food";
      stopMoving();
      if (sendGameCommand("use", { slot: foodSlot }, "eat")) {
        safeLog(`eat ${itemId} (slot ${foodSlot})`);
      }
      return;
    }

    if (transform === null || space === null) return;

    // 3. Flee predators (never fight for this simple bot).
    const threats = findNearbyThreats(client.entities, selfId, space, transform.x, transform.y);
    if (threats.length > 0) {
      const flee = chooseFleeDirection(map, transform, threats, { highTide });
      if (flee !== null) {
        incrementAction("flee");
        sendMove(flee.dx, flee.dy, "threat");
        return;
      }
    }

    // 4. Craft a basic tool (axe/pickaxe) when materials and inventory room exist.
    if (now - lastCraftAt >= CRAFT_RETRY_MS) {
      const recipeId = chooseCraftRecipe(slots, equipment, itemsCatalog, recipes);
      if (recipeId !== null) {
        stopMoving();
        if (sendGameCommand("craft", { recipeId }, "craft")) {
          lastCraftAt = now;
          safeLog(`craft ${recipeId}`);
        }
        return;
      }
    }

    // 5. Pick a useful nearby resource node/crop and gather it.
    const availableToolTypes = collectAvailableToolTypes(slots, equipment, itemsCatalog);
    const preferFood =
      (needs !== null && needs.hunger <= PREFER_FOOD_HUNGER_THRESHOLD) ||
      !inventoryHasFood(slots, itemsCatalog);
    const target = selectGatherTarget(
      client.entities.values(),
      { entityId: selfId, x: transform.x, y: transform.y, space },
      {
        items: itemsCatalog,
        availableToolTypes,
        canCarry: (itemId) => canAddItemToInventory(slots, itemId, itemsCatalog, 1),
        preferFood,
        isExcluded: (eid) => (unreachableUntil.get(eid) ?? 0) > now,
      },
    );
    if (target !== null) {
      if (target.requiresTool !== null) {
        const equippedType = toolTypeOf(equipment?.tool ?? null, itemsCatalog);
        if (equippedType !== target.requiresTool) {
          const toolSlot = findToolSlotForType(slots, target.requiresTool, itemsCatalog);
          if (toolSlot !== null) {
            const itemId = slots?.[toolSlot]?.itemId ?? target.requiresTool;
            stopMoving();
            if (sendGameCommand("use", { slot: toolSlot }, "equip")) {
              safeLog(`equip ${itemId} (slot ${toolSlot})`);
            }
            return;
          }
        }
      }
      if (target.distance <= GATHER_RANGE_CLIENT) {
        stopMoving();
        if (now - lastGatherAt >= gatherCooldownMs) {
          if (sendGameCommand("gather", { target: target.eid }, "gather")) {
            lastGatherAt = now;
            safeLog(`gather ${target.kind}#${target.eid}`);
          }
        }
        return;
      }
      const stepInfo = nextStepToward(
        map,
        transform,
        { x: target.x, y: target.y },
        { highTide },
      );
      if (!stepInfo.reachable) {
        unreachableUntil.set(target.eid, now + UNREACHABLE_RETRY_MS);
        stopMoving();
        return;
      }
      if (stepInfo.arrived) {
        stopMoving();
        return;
      }
      sendMove(stepInfo.dx, stepInfo.dy, `${target.kind}#${target.eid}`);
      return;
    }

    // 6. Nothing useful nearby: clear intent and wait for respawns/new state.
    stopMoving();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  function close(reason?: AutopilotStopReason): Promise<void> {
    if (reason !== undefined) setStopReason(reason);
    closing = true;
    if (!readySettled) {
      settleReady({
        joined: false,
        ...(lastReject !== null ? { rejected: lastReject } : {}),
        ...(lastError !== null ? { error: lastError } : {}),
      });
    }
    if (closePromise !== null) return closePromise;
    closePromise = new Promise<void>((resolveClose) => {
      if (socketClosed || finalized) {
        finalizeClosed();
        resolveClose();
        return;
      }
      let settled = false;
      let fallbackTimer: AutopilotTimerHandle | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) {
          fallbackTimer.cancel();
          fallbackTimer = null;
        }
        finalizeClosed();
        resolveClose();
      };
      closeWaiters.push(done);
      fallbackTimer = clock.setTimeout(() => {
        finalizeClosed();
      }, CLOSE_WAIT_MS);
      try {
        client.close(1000, "autopilot done");
      } catch (error) {
        lastError = { code: "close_failed", message: redact(describeError(error)) };
        safeLog(`failed to close connection: ${describeError(error)}`);
        finalizeClosed();
      }
    });
    return closePromise;
  }

  // Connect timeout timer (unref'd by the real clock implementation).
  if (!readySettled) {
    connectTimer = clock.setTimeout(() => {
      if (readySettled) return;
      lastError = {
        code: "connect_timeout",
        message: `no welcome or reject within ${connectTimeoutMs}ms`,
      };
      setStopReason("connect_timeout");
      safeLog(`connect timeout after ${connectTimeoutMs}ms`);
      void close("connect_timeout");
    }, connectTimeoutMs);
  }

  try {
    client.connect();
  } catch (error) {
    lastError = { code: "connect_failed", message: redact(describeError(error)) };
    setStopReason("connect_failed");
    safeLog(`connect failed: ${describeError(error)}`);
    socketClosed = true;
    settleReady({ joined: false, error: lastError });
    finalizeClosed();
  }

  function getSummary(): AutopilotSummary {
    const selfId = client.entityId;
    const self = selfId !== null ? client.entities.get(selfId) ?? null : null;
    const components = self !== null && isPlainRecord(self.components) ? self.components : {};
    const health = self !== null ? readHealthComponent(components.Health) : null;
    const needs = self !== null ? readNeedsComponent(components.Needs) : null;
    const equipment = self !== null ? readEquipmentComponent(components.Equipment) : null;
    const slots = self !== null ? readInventorySlots(components.Inventory) : null;
    const transform = self !== null ? readTransform(self.transform) : null;
    const dead =
      self !== null && (components.Dead !== undefined || (health !== null && health.current <= 0));
    const inventory: AutopilotInventoryEntry[] = [];
    if (slots !== null) {
      for (let index = 0; index < slots.length; index += 1) {
        const slot = slots[index];
        if (slot === null || slot === undefined) continue;
        inventory.push({
          slot: index,
          itemId: slot.itemId,
          count: slot.count,
          ...(slot.durability !== undefined ? { durability: slot.durability } : {}),
        });
      }
    }
    const summary: AutopilotSummary = {
      joined: joinedEver,
      participantKey: welcome?.participantKey ?? participantKey,
      worldId: worldId ?? null,
      url: effectiveUrl,
      sessionId: client.sessionId ?? welcome?.sessionId ?? null,
      entityId: selfId ?? welcome?.entityId ?? null,
      stopReason,
      exitCode: 0,
      durationMs: Math.max(0, clock.now() - startedAt),
      decisions: counters.decisions,
      tick: client.tick,
      tickRate: client.tickRate,
      commandsSent: counters.commandsSent,
      commandsOk: counters.commandsOk,
      commandsErrors: counters.commandsErrors,
      commandsPending: pendingCommands.size,
      commandsByName: { ...commandsByName },
      actions: { ...actions },
      resourcesGathered: { ...resourcesGathered },
      deaths: counters.deaths,
      respawns: counters.respawns,
      noticesReceived: counters.noticesReceived,
      lastNotice,
      lastCommandError,
      lastReject,
      lastError: lastError !== null ? { ...lastError } : null,
      contentReceived,
      mapsReceived: [...maps.keys()].sort(),
      final: {
        alive: self !== null && !dead,
        dead,
        space: transform?.space ?? null,
        position: transform !== null ? { x: transform.x, y: transform.y } : null,
        health: health !== null ? { ...health } : null,
        needs: needs !== null ? { ...needs } : null,
        equipment: equipment !== null ? { ...equipment } : null,
        inventory,
      },
    };
    summary.exitCode = autopilotExitCode(summary);
    return summary;
  }

  return {
    client,
    ready,
    closed,
    get decisions(): number {
      return counters.decisions;
    },
    step,
    getSummary,
    close,
  };
}

/**
 * Connect, run the decision loop on the configured interval, and stop on
 * duration, decision limit (--ticks), signal, reject or disconnect.
 */
export async function runAutopilot(options: AutopilotOptions): Promise<AutopilotSummary> {
  const clock = options.clock ?? REAL_CLOCK;
  const intervalMs = normalizePositiveInt(options.intervalMs, DEFAULT_INTERVAL_MS, 1, MAX_INTERVAL_MS);
  const durationMs =
    options.durationMs === undefined
      ? DEFAULT_DURATION_MS
      : typeof options.durationMs === "number" &&
          Number.isFinite(options.durationMs) &&
          options.durationMs > 0
        ? Math.floor(options.durationMs)
        : 0;
  const tickLimit =
    typeof options.ticks === "number" && Number.isFinite(options.ticks) && options.ticks >= 1
      ? Math.floor(options.ticks)
      : undefined;

  const handle = createAutopilot(options);
  let intervalTimer: AutopilotTimerHandle | null = null;
  let durationTimer: AutopilotTimerHandle | null = null;
  const onAbort = (): void => {
    void handle.close("signal");
  };
  const cleanup = (): void => {
    if (intervalTimer !== null) {
      intervalTimer.cancel();
      intervalTimer = null;
    }
    if (durationTimer !== null) {
      durationTimer.cancel();
      durationTimer = null;
    }
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", onAbort);
    }
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  const readyResult = await handle.ready;
  if (!readyResult.joined) {
    await handle.close(readyResult.rejected !== undefined ? "reject" : "connect_failed");
    cleanup();
    return handle.getSummary();
  }

  intervalTimer = clock.setInterval(() => {
    handle.step();
    if (tickLimit !== undefined && handle.decisions >= tickLimit) {
      void handle.close("ticks");
    }
  }, intervalMs);
  if (durationMs > 0) {
    durationTimer = clock.setTimeout(() => {
      void handle.close("duration");
    }, durationMs);
  }

  await handle.closed;
  cleanup();
  return handle.getSummary();
}

// ---------------------------------------------------------------------------
// CLI argument parsing / formatting
// ---------------------------------------------------------------------------

export interface AutopilotCliOptions {
  help: boolean;
  url: string;
  worldId?: string;
  participantKey: string;
  token?: string;
  durationSec: number;
  durationMs: number;
  ticks?: number;
  intervalMs: number;
  json: boolean;
  quiet: boolean;
}

export type ParseAutopilotArgsResult =
  | { ok: true; value: AutopilotCliOptions }
  | { ok: false; error: string };

const USAGE = `Usage: pnpm agent:auto [options]
       tsx scripts/autopilot.ts [options]

Autonomous survival participant bot. Connects to a running world over WebSocket
via the generated TS SDK and plays the gather/eat/drink/survive loop.

Options:
  --url <ws-url>            World WebSocket URL (env WORLD_URL, default ${DEFAULT_WORLD_URL})
  --world-id <id>           Multi-world id; connects to <url>/worlds/<id> (env WORLD_ID)
  --participant-key <key>   Participant key (env PARTICIPANT_KEY, default autopilot-<random>)
  --token <token>           Optional hello token (env WORLD_TOKEN or AUTH_TOKEN; never logged)
  --duration <seconds>      Run duration in seconds; 0 = until SIGINT/SIGTERM (default ${DEFAULT_DURATION_SEC})
  --ticks <n>               Stop after n decision steps (optional; combines with duration)
  --interval-ms <ms>        Decision interval in milliseconds (default ${DEFAULT_INTERVAL_MS})
  --json                    Print the final summary as JSON on stdout
  --quiet                   Suppress progress/action logs (summary still printed)
  -h, --help                Show this help and exit

Exit codes: 0 = joined and ended by duration/ticks/signal; 1 = connect failure,
timeout, reject or unexpected disconnect; 2 = invalid arguments.`;

export function formatAutopilotUsage(): string {
  return USAGE;
}

const VALUE_FLAGS = new Set([
  "--url",
  "--world-id",
  "--participant-key",
  "--token",
  "--duration",
  "--ticks",
  "--interval-ms",
]);

function makeHelpConfig(): AutopilotCliOptions {
  return {
    help: true,
    url: DEFAULT_WORLD_URL,
    participantKey: defaultParticipantKey(),
    durationSec: DEFAULT_DURATION_SEC,
    durationMs: DEFAULT_DURATION_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
    json: false,
    quiet: false,
  };
}

function validateWsUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "--url must be a valid ws:// or wss:// URL";
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return "--url must use ws:// or wss://";
  }
  return null;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f]/.test(value);
}

export function parseAutopilotArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParseAutopilotArgsResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { ok: true, value: makeHelpConfig() };
  }

  const flags: Record<string, string> = {};
  let json = false;
  let quiet = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === "--json" || argument === "--quiet") {
      if (argument === "--json") json = true;
      else quiet = true;
      continue;
    }
    if (!argument.startsWith("-")) {
      return { ok: false, error: `unexpected argument: ${argument}` };
    }
    let flag = argument;
    let inlineValue: string | undefined;
    const equalsIndex = argument.indexOf("=");
    if (equalsIndex > 0) {
      flag = argument.slice(0, equalsIndex);
      inlineValue = argument.slice(equalsIndex + 1);
    }
    if (flag === "--json" || flag === "--quiet") {
      return { ok: false, error: `${flag} does not take a value` };
    }
    if (!VALUE_FLAGS.has(flag)) {
      return { ok: false, error: `unknown argument: ${flag}` };
    }
    let value: string | undefined = inlineValue;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined) {
        return { ok: false, error: `missing value for ${flag}` };
      }
      index += 1;
      value = next;
    }
    flags[flag] = value;
  }

  const urlFlag = flags["--url"];
  if (urlFlag !== undefined && urlFlag.length === 0) {
    return { ok: false, error: "--url must not be empty" };
  }
  const url = urlFlag ?? envString(env, "WORLD_URL") ?? DEFAULT_WORLD_URL;
  const urlError = validateWsUrl(url);
  if (urlError !== null) return { ok: false, error: urlError };

  const worldIdFlag = flags["--world-id"];
  if (worldIdFlag !== undefined && worldIdFlag.length === 0) {
    return { ok: false, error: "--world-id must not be empty" };
  }
  const worldId = worldIdFlag ?? envString(env, "WORLD_ID");
  if (worldId !== undefined) {
    if (worldId.length > 128 || hasControlChars(worldId)) {
      return { ok: false, error: "--world-id must be 1..128 characters without control characters" };
    }
  }

  const participantKeyFlag = flags["--participant-key"];
  if (participantKeyFlag !== undefined && participantKeyFlag.length === 0) {
    return { ok: false, error: "--participant-key must not be empty" };
  }
  const rawParticipantKey = participantKeyFlag ?? envString(env, "PARTICIPANT_KEY");
  const participantKey =
    rawParticipantKey !== undefined && rawParticipantKey.length > 0
      ? rawParticipantKey
      : defaultParticipantKey();
  if (
    participantKey.length < PARTICIPANT_KEY_MIN ||
    participantKey.length > PARTICIPANT_KEY_MAX ||
    hasControlChars(participantKey)
  ) {
    return {
      ok: false,
      error: `--participant-key must be ${PARTICIPANT_KEY_MIN}..${PARTICIPANT_KEY_MAX} characters without control characters`,
    };
  }

  const tokenFlag = flags["--token"];
  if (tokenFlag !== undefined && tokenFlag.length === 0) {
    return { ok: false, error: "--token must not be empty" };
  }
  const envToken = envString(env, "WORLD_TOKEN") ?? envString(env, "AUTH_TOKEN");
  const token = tokenFlag ?? envToken;
  if (token !== undefined) {
    if (token.length < TOKEN_MIN) {
      return { ok: false, error: "--token must not be empty" };
    }
    if (token.length > TOKEN_MAX) {
      return { ok: false, error: `token must be at most ${TOKEN_MAX} characters` };
    }
    if (hasControlChars(token)) {
      return { ok: false, error: "token must not contain control characters" };
    }
  }

  let durationSec = DEFAULT_DURATION_SEC;
  const rawDuration = flags["--duration"];
  if (rawDuration !== undefined) {
    const trimmed = rawDuration.trim();
    const value = Number(trimmed);
    if (trimmed.length === 0 || !Number.isFinite(value) || value < 0) {
      return {
        ok: false,
        error: `--duration must be a finite number >= 0 (seconds), got ${JSON.stringify(rawDuration)}`,
      };
    }
    durationSec = value;
  }
  const durationMs = durationSec === 0 ? 0 : Math.max(1, Math.round(durationSec * 1000));

  let ticks: number | undefined;
  const rawTicks = flags["--ticks"];
  if (rawTicks !== undefined) {
    const trimmed = rawTicks.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, error: `--ticks must be a positive integer, got ${JSON.stringify(rawTicks)}` };
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < 1) {
      return { ok: false, error: `--ticks must be a positive integer, got ${JSON.stringify(rawTicks)}` };
    }
    ticks = value;
  }

  let intervalMs = DEFAULT_INTERVAL_MS;
  const rawInterval = flags["--interval-ms"];
  if (rawInterval !== undefined) {
    const trimmed = rawInterval.trim();
    if (!/^\d+$/.test(trimmed)) {
      return {
        ok: false,
        error: `--interval-ms must be an integer in [1, ${MAX_INTERVAL_MS}], got ${JSON.stringify(rawInterval)}`,
      };
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INTERVAL_MS) {
      return {
        ok: false,
        error: `--interval-ms must be an integer in [1, ${MAX_INTERVAL_MS}], got ${JSON.stringify(rawInterval)}`,
      };
    }
    intervalMs = value;
  }

  return {
    ok: true,
    value: {
      help: false,
      url,
      ...(worldId !== undefined ? { worldId } : {}),
      participantKey,
      ...(token !== undefined ? { token } : {}),
      durationSec,
      durationMs,
      ...(ticks !== undefined ? { ticks } : {}),
      intervalMs,
      json,
      quiet,
    },
  };
}

export function formatAutopilotSummary(summary: AutopilotSummary): string {
  const lines: string[] = [
    "autopilot summary",
    `  participant: ${summary.participantKey}${
      summary.entityId !== null ? ` (entity ${summary.entityId})` : ""
    }`,
    `  world: ${summary.worldId ?? "-"} ${summary.url}`,
    `  stopReason: ${summary.stopReason ?? "running"} (exit ${summary.exitCode})`,
    `  duration: ${(summary.durationMs / 1000).toFixed(2)}s decisions=${summary.decisions} tick=${summary.tick}`,
    `  commands: sent=${summary.commandsSent} ok=${summary.commandsOk} errors=${summary.commandsErrors} pending=${summary.commandsPending}`,
    `  actions: ${Object.entries(summary.actions)
      .map(([name, count]) => `${name}=${count}`)
      .join(" ")}`,
  ];
  const gathered = Object.entries(summary.resourcesGathered);
  lines.push(
    `  gathered: ${gathered.length > 0 ? gathered.map(([item, count]) => `${item}=${count}`).join(" ") : "-"}`,
  );
  const healthText =
    summary.final.health !== null
      ? `${summary.final.health.current.toFixed(1)}/${summary.final.health.max}`
      : "-";
  const needsText =
    summary.final.needs !== null
      ? `hunger=${summary.final.needs.hunger.toFixed(1)} thirst=${summary.final.needs.thirst.toFixed(1)}`
      : "hunger=- thirst=-";
  lines.push(
    `  final: alive=${summary.final.alive} health=${healthText} ${needsText} space=${summary.final.space ?? "-"}`,
  );
  const inventoryText = summary.final.inventory
    .map((entry) => `${entry.itemId}x${entry.count}`)
    .join(", ");
  lines.push(`  inventory: ${inventoryText.length > 0 ? inventoryText : "-"}`);
  if (summary.lastReject !== null) lines.push(`  lastReject: ${summary.lastReject}`);
  if (summary.lastError !== null) {
    lines.push(`  lastError: ${summary.lastError.code}: ${summary.lastError.message}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return resolve(invoked) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const parsed = parseAutopilotArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    process.stderr.write(`autopilot: ${parsed.error}\n`);
    process.stderr.write("autopilot: try --help for usage\n");
    process.exitCode = 2;
    return;
  }
  const config = parsed.value;
  if (config.help) {
    process.stdout.write(USAGE + "\n");
    return;
  }
  const token = config.token;
  const writeLog = (line: string): void => {
    const safe =
      token !== undefined && token.length > 0 ? line.split(token).join("[redacted]") : line;
    process.stderr.write(safe + "\n");
  };
  const controller = new AbortController();
  const onSigint = (): void => {
    if (!config.quiet) writeLog("received SIGINT, shutting down");
    controller.abort();
  };
  const onSigterm = (): void => {
    if (!config.quiet) writeLog("received SIGTERM, shutting down");
    controller.abort();
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  let summary: AutopilotSummary;
  try {
    summary = await runAutopilot({
      url: config.url,
      ...(config.worldId !== undefined ? { worldId: config.worldId } : {}),
      participantKey: config.participantKey,
      ...(token !== undefined ? { token } : {}),
      durationMs: config.durationMs,
      ...(config.ticks !== undefined ? { ticks: config.ticks } : {}),
      intervalMs: config.intervalMs,
      quiet: config.quiet,
      log: writeLog,
      WebSocket: WebSocket as unknown as WebSocketCtor,
      signal: controller.signal,
    });
  } catch (error) {
    const rawMessage = describeError(error);
    const safe =
      token !== undefined && token.length > 0
        ? rawMessage.split(token).join("[redacted]")
        : rawMessage;
    process.stderr.write(`autopilot: fatal: ${safe}\n`);
    process.exitCode = 1;
    return;
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
  if (config.json) {
    process.stdout.write(JSON.stringify(summary) + "\n");
  } else {
    process.stdout.write(formatAutopilotSummary(summary) + "\n");
  }
  process.exitCode = summary.exitCode;
}

if (isDirectRun()) {
  void runCli().catch((error: unknown) => {
    process.stderr.write(`autopilot: fatal: ${describeError(error)}\n`);
    process.exitCode = 1;
  });
}
