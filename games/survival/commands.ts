/**
 * Authoritative player command handlers. Payloads are validated defensively;
 * invalid payloads are ignored (or answered with a notice), and every mutation
 * is validated before anything is written so failures have no side effects.
 */
import type { EntityId } from "../../src/core/types.js";
import type { CommandHandler, GameContext } from "../../src/game/definition.js";
import {
  Campfire,
  Chest,
  Corpse,
  Crop,
  Equipment,
  Health,
  Inventory,
  Needs,
  ResourceNode,
  SpawnPoint,
  type InventorySlot,
} from "./components.js";
import {
  ATTACK_COOLDOWN_TICKS,
  ATTACK_RANGE,
  BED_RANGE,
  CAMPFIRE_INITIAL_FUEL_TICKS,
  CAMPFIRE_MAX_FUEL_TICKS,
  CAMPFIRE_RANGE,
  CHAT_MAX_LENGTH,
  CHEST_RANGE,
  CHEST_SLOTS,
  CHEST_TARGET_RANGE,
  CORPSE_LOOT_RANGE,
  CRAFT_STATION_RANGE,
  CROP_BERRY_YIELD,
  CROP_MIN_ENTITY_DISTANCE,
  DEATH_DROP_COUNT,
  DEATH_DROP_ITEM,
  DRINK_COOLDOWN_TICKS,
  DRINK_RANGE,
  DRINK_THIRST_RESTORE,
  FISH_COOLDOWN_TICKS,
  FISH_WATER_RANGE,
  FIST_DAMAGE,
  GATHER_COOLDOWN_TICKS,
  GATHER_RANGE,
  getFactionDef,
  getItem,
  getQuestDef,
  getRecipe,
  getTradeOffer,
  INVENTORY_SLOTS,
  isResourceKind,
  ITEMS,
  PLACE_MIN_ENTITY_DISTANCE,
  PLACE_RANGE,
  PLANT_RANGE,
  RESOURCE_DEFS,
  STRUCTURE_RANGE,
  toolRequirementLabel,
  TRADE_RANGE,
  WOOD_FUEL_TICKS,
  type ResourceKind,
} from "./content.js";
import {
  emitNotice,
  fishCatchSucceeds,
  getCooldowns,
  getEquipment,
  getInventory,
  getLivingPlayer,
  isFiniteNumber,
  isPlainObject,
  nearestBed,
  nearestCampfire,
  nearestChest,
  nearestCorpse,
  nearestLivingEnemy,
  nearestStructure,
  nearestTrader,
  setCooldowns,
  setIntent,
  type NearbyChest,
} from "./helpers.js";
import {
  addItem,
  cloneSlot,
  consumeInputs,
  countItem,
  hasInputs,
  removeItem,
  transferItemsToInventory,
} from "./inventory.js";
import {
  acceptQuest,
  claimFactionSupply,
  completeQuest,
  emitFactionStatus,
  emitQuestStatus,
  pledgeFaction,
  recordGameplayAction,
} from "./progression.js";
import {
  clamp,
  hasWaterWithin,
  isTileWalkableAtTime,
  resolveSpaceMap,
} from "./map.js";

function asObject(payload: unknown): Record<string, unknown> | null {
  return isPlainObject(payload) ? payload : null;
}

type EquipmentField = "tool" | "weapon";

/**
 * Resolve the equipped tool item id when it satisfies a resource's required
 * toolType. Equipment.tool stores the item id (e.g. "iron_axe"), so match both
 * the id/toolType string and the item's `toolType` (e.g. "axe", "pickaxe").
 */
function equippedToolForRequirement(
  equippedTool: string | null,
  requiredToolType: string,
): string | null {
  if (equippedTool === null) return null;
  if (equippedTool === requiredToolType) return equippedTool;
  const def = getItem(equippedTool);
  if (def?.kind === "tool" && def.toolType === requiredToolType) return def.id;
  return null;
}

/**
 * Decrement the durability of an equipped item stack by 1. Pre-existing stacks
 * without durability metadata initialize to the item's maxDurability first.
 * A stack reaching 0 breaks: the slot is cleared, the matching Equipment field
 * is cleared, an `item-broken` event is broadcast and the actor gets a warning
 * notice. Items without maxDurability are ignored.
 */
function wearEquippedItem(
  ctx: GameContext,
  sessionId: string,
  actorEid: EntityId,
  itemId: string,
  field: EquipmentField,
): void {
  const def = getItem(itemId);
  if (!def || def.maxDurability === undefined) return;
  const inventory = getInventory(ctx.world, actorEid);
  if (!Array.isArray(inventory.slots)) return;
  const slots = inventory.slots.map((slot) => (slot ? cloneSlot(slot) : null));
  let slotIndex = slots.findIndex(
    (slot) => slot?.itemId === itemId && isFiniteNumber(slot.durability),
  );
  if (slotIndex < 0) slotIndex = slots.findIndex((slot) => slot?.itemId === itemId);
  if (slotIndex < 0) return;
  const slot = slots[slotIndex];
  if (!slot) return;
  const current = isFiniteNumber(slot.durability) ? slot.durability : def.maxDurability;
  const next = current - 1;
  if (next <= 0) {
    slots[slotIndex] = null;
    ctx.world.setComponent(actorEid, Inventory, { slots });
    const equipment = getEquipment(ctx.world, actorEid);
    if (equipment[field] === itemId) {
      ctx.world.setComponent(actorEid, Equipment, {
        tool: field === "tool" ? null : equipment.tool,
        weapon: field === "weapon" ? null : equipment.weapon,
      });
    }
    ctx.emitAll("item-broken", { entityId: actorEid, itemId, slot: slotIndex });
    emitNotice(ctx, sessionId, "warn", `${def.label}损坏了`);
  } else {
    slot.durability = next;
    ctx.world.setComponent(actorEid, Inventory, { slots });
  }
}

// ---------------------------------------------------------------------------
// move { dx, dy }
// ---------------------------------------------------------------------------

export const moveCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const { dx, dy } = data;
  if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  let nx = dx;
  let ny = dy;
  const length = Math.hypot(dx, dy);
  if (length > 1) {
    nx = dx / length;
    ny = dy / length;
  }
  setIntent(ctx.world, actor.eid, nx, ny);
};

// ---------------------------------------------------------------------------
// gather { target? }
// ---------------------------------------------------------------------------

type GatherTarget =
  | { type: "resource"; eid: EntityId; kind: ResourceKind; depleted: boolean }
  | { type: "crop"; eid: EntityId };

function findGatherTarget(
  ctx: GameContext,
  actor: NonNullable<ReturnType<typeof getLivingPlayer>>,
  explicitTarget: EntityId | null,
): GatherTarget | null {
  const world = ctx.world;
  const actorTransform = actor.transform;
  const withinRange = (eid: EntityId): boolean => {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== actorTransform.space) return false;
    const distance = Math.hypot(transform.x - actorTransform.x, transform.y - actorTransform.y);
    return distance <= GATHER_RANGE;
  };
  const asCrop = (eid: EntityId): GatherTarget | null => {
    if (world.getKind(eid) !== "crop") return null;
    if (!world.getComponent(eid, Crop)) return null;
    return { type: "crop", eid };
  };
  const asResource = (eid: EntityId): GatherTarget | null => {
    const kind = world.getKind(eid);
    if (!isResourceKind(kind)) return null;
    const node = world.getComponent(eid, ResourceNode);
    if (!node || node.remaining <= 0) return null;
    return { type: "resource", eid, kind, depleted: false };
  };

  // Explicit target takes precedence when it exists, is in range and is a
  // valid (non-depleted) resource node or a crop.
  if (explicitTarget !== null && world.hasEntity(explicitTarget) && withinRange(explicitTarget)) {
    const cropTarget = asCrop(explicitTarget);
    if (cropTarget) return cropTarget;
    const resourceTarget = asResource(explicitTarget);
    if (resourceTarget) return resourceTarget;
  }

  let best: GatherTarget | null = null;
  let bestDistance = Infinity;
  const consider = (candidate: GatherTarget, distance: number): void => {
    if (
      distance < bestDistance ||
      (distance === bestDistance && best !== null && candidate.eid < best.eid)
    ) {
      best = candidate;
      bestDistance = distance;
    }
  };

  for (const eid of world.query(ResourceNode)) {
    const target = asResource(eid);
    if (!target) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== actorTransform.space) continue;
    const distance = Math.hypot(transform.x - actorTransform.x, transform.y - actorTransform.y);
    if (distance > GATHER_RANGE) continue;
    consider(target, distance);
  }
  for (const eid of world.findByKind("crop")) {
    const target = asCrop(eid);
    if (!target) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== actorTransform.space) continue;
    const distance = Math.hypot(transform.x - actorTransform.x, transform.y - actorTransform.y);
    if (distance > GATHER_RANGE) continue;
    consider(target, distance);
  }
  if (best !== null) return best;

  // Preserve the legacy depleted-resource warning when an explicit depleted
  // target is in range and nothing else can be gathered.
  if (explicitTarget !== null && world.hasEntity(explicitTarget) && withinRange(explicitTarget)) {
    const kind = world.getKind(explicitTarget);
    if (isResourceKind(kind) && world.getComponent(explicitTarget, ResourceNode)) {
      return { type: "resource", eid: explicitTarget, kind, depleted: true };
    }
  }
  return null;
}

export const gatherCommand: CommandHandler = (ctx, session, payload) => {
  let data: Record<string, unknown> | null = null;
  if (payload !== undefined && payload !== null) {
    data = asObject(payload);
    if (!data) return;
  }
  let explicitTarget: EntityId | null = null;
  if (data && "target" in data && data.target !== undefined) {
    const target = data.target;
    if (!Number.isInteger(target) || (target as number) <= 0) return;
    explicitTarget = target as number;
  }

  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;

  const cooldowns = getCooldowns(ctx.world, actor.eid);
  if (ctx.tick < cooldowns.gatherReadyTick) {
    emitNotice(ctx, session.sessionId, "warn", "采集冷却中");
    return;
  }

  const found = findGatherTarget(ctx, actor, explicitTarget);
  if (!found) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有可采集的资源");
    return;
  }

  if (found.type === "crop") {
    const crop = ctx.world.getComponent(found.eid, Crop);
    if (!crop) return;
    if (!crop.ready) {
      emitNotice(ctx, session.sessionId, "warn", "作物尚未成熟");
      return;
    }
    const newInventory = addItem(actor.inventory, "berry", CROP_BERRY_YIELD, ctx.tick);
    if (newInventory === null) {
      emitNotice(ctx, session.sessionId, "warn", "背包已满");
      return;
    }
    ctx.world.setComponent(actor.eid, Inventory, newInventory);
    ctx.world.setComponent(found.eid, Crop, { growth: 0, ready: false });
    setCooldowns(ctx.world, actor.eid, { gatherReadyTick: ctx.tick + GATHER_COOLDOWN_TICKS });
    ctx.emitAll("gather", {
      entityId: actor.eid,
      kind: "crop",
      itemId: "berry",
      count: CROP_BERRY_YIELD,
    });
    emitNotice(ctx, session.sessionId, "info", "收获了浆果");
    recordGameplayAction(ctx, actor.eid, {
      type: "gather",
      itemId: "berry",
      resourceKind: "crop",
      count: CROP_BERRY_YIELD,
    });
    return;
  }

  if (found.depleted) {
    emitNotice(ctx, session.sessionId, "warn", "资源已耗尽");
    return;
  }

  const def = RESOURCE_DEFS[found.kind];
  const requiredToolId =
    def.requiresTool !== undefined
      ? equippedToolForRequirement(actor.equipment.tool, def.requiresTool)
      : null;
  if (def.requiresTool !== undefined && requiredToolId === null) {
    emitNotice(
      ctx,
      session.sessionId,
      "warn",
      `需要${toolRequirementLabel(def.requiresTool)}`,
    );
    return;
  }

  const newInventory = addItem(actor.inventory, def.yields, 1, ctx.tick);
  if (newInventory === null) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }

  const node = ctx.world.getComponent(found.eid, ResourceNode);
  if (!node) return;
  const remaining = node.remaining - 1;
  const respawnAtTick = remaining <= 0 ? ctx.tick + def.respawnTicks : 0;
  ctx.world.setComponent(found.eid, ResourceNode, { remaining, respawnAtTick });
  ctx.world.setComponent(actor.eid, Inventory, newInventory);
  setCooldowns(ctx.world, actor.eid, { gatherReadyTick: ctx.tick + GATHER_COOLDOWN_TICKS });
  ctx.emitAll("gather", {
    entityId: actor.eid,
    kind: found.kind,
    itemId: def.yields,
    count: 1,
  });

  // Successful tool-required gathers (trees with an axe, iron rock with a
  // pickaxe) wear the equipped tool after the yield is secured; breaking never
  // fails the gather.
  if (requiredToolId !== null) {
    wearEquippedItem(ctx, session.sessionId, actor.eid, requiredToolId, "tool");
  }
  recordGameplayAction(ctx, actor.eid, {
    type: "gather",
    itemId: def.yields,
    resourceKind: found.kind,
    count: 1,
  });
};

// ---------------------------------------------------------------------------
// use { slot }
// ---------------------------------------------------------------------------

export const useCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const rawSlot = data.slot;
  if (!Number.isInteger(rawSlot) || (rawSlot as number) < 0 || (rawSlot as number) >= INVENTORY_SLOTS) {
    return;
  }
  const slotIndex = rawSlot as number;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const slot = actor.inventory.slots[slotIndex];
  if (!slot) return;
  const def = getItem(slot.itemId);
  if (!def) return;

  if (def.kind === "food") {
    const newInventory = removeItem(actor.inventory, slot.itemId, 1);
    if (!newInventory) return;
    const needs = actor.needs;
    const hunger = clamp(needs.hunger + (def.hunger ?? 0), 0, needs.maxHunger);
    const thirst = clamp(needs.thirst + (def.thirst ?? 0), 0, needs.maxThirst);
    ctx.world.setComponent(actor.eid, Needs, {
      hunger,
      maxHunger: needs.maxHunger,
      thirst,
      maxThirst: needs.maxThirst,
    });
    if (def.health !== undefined) {
      const health = actor.health;
      const current = clamp(health.current + def.health, 1, health.max);
      ctx.world.setComponent(actor.eid, Health, { current, max: health.max });
    }
    ctx.world.setComponent(actor.eid, Inventory, newInventory);
    emitNotice(ctx, session.sessionId, "info", `使用了${def.label}`);
    recordGameplayAction(ctx, actor.eid, { type: "eat", itemId: def.id });
    return;
  }

  if (def.kind === "tool") {
    const equipment = actor.equipment;
    // Equipment.tool stores the equipped tool's item id (e.g. "axe",
    // "fishing_rod"), matching gather/fish tool checks and durability wear.
    ctx.world.setComponent(actor.eid, Equipment, {
      tool: def.id,
      weapon: equipment.weapon,
    });
    emitNotice(ctx, session.sessionId, "info", `装备了${def.label}`);
    return;
  }

  if (def.kind === "weapon") {
    const equipment = actor.equipment;
    ctx.world.setComponent(actor.eid, Equipment, {
      tool: equipment.tool,
      weapon: def.id,
    });
    emitNotice(ctx, session.sessionId, "info", `装备了${def.label}`);
    return;
  }

  emitNotice(ctx, session.sessionId, "warn", "无法使用该物品");
};

// ---------------------------------------------------------------------------
// craft { recipeId }
// ---------------------------------------------------------------------------

export const craftCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const recipeId = data.recipeId;
  if (typeof recipeId !== "string") return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const recipe = getRecipe(recipeId);
  if (!recipe) {
    emitNotice(ctx, session.sessionId, "warn", "未知配方");
    return;
  }
  if (!hasInputs(actor.inventory, recipe.inputs)) {
    emitNotice(ctx, session.sessionId, "warn", "材料不足");
    return;
  }
  if (recipe.station === "campfire") {
    const campfire = nearestCampfire(
      ctx.world,
      actor.transform.space,
      actor.transform.x,
      actor.transform.y,
      CRAFT_STATION_RANGE,
    );
    if (!campfire || campfire.campfire.lit !== true) {
      emitNotice(ctx, session.sessionId, "warn", "需要在点燃的篝火旁");
      return;
    }
  }

  // Validate output space before consuming any inputs (dry-run add).
  if (addItem(actor.inventory, recipe.id, 1, ctx.tick) === null) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }
  const afterInputs = consumeInputs(actor.inventory, recipe.inputs);
  if (afterInputs === null) {
    emitNotice(ctx, session.sessionId, "warn", "材料不足");
    return;
  }
  const withOutput = addItem(afterInputs, recipe.id, 1, ctx.tick);
  if (withOutput === null) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }
  ctx.world.setComponent(actor.eid, Inventory, withOutput);
  ctx.emitAll("craft", { entityId: actor.eid, recipeId });
  emitNotice(ctx, session.sessionId, "info", `制作了${recipe.label}`);
  recordGameplayAction(ctx, actor.eid, { type: "craft", recipeId: recipe.id });
};

// ---------------------------------------------------------------------------
// trade { offerId }
// ---------------------------------------------------------------------------

export const tradeCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const offerId = data.offerId;
  if (typeof offerId !== "string") return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;

  const offer = getTradeOffer(offerId);
  if (!offer) {
    emitNotice(ctx, session.sessionId, "warn", "未知报价");
    return;
  }
  const trader = nearestTrader(
    ctx.world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    TRADE_RANGE,
  );
  if (!trader) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有商人");
    return;
  }
  if (countItem(actor.inventory, offer.give.itemId) < offer.give.count) {
    emitNotice(ctx, session.sessionId, "warn", "材料不足");
    return;
  }

  // Dry-run on cloned inventory: consume the give items first so a stack that
  // is emptied frees a slot for the received items. Failure mutates nothing.
  const afterGive = removeItem(actor.inventory, offer.give.itemId, offer.give.count);
  if (afterGive === null) {
    emitNotice(ctx, session.sessionId, "warn", "材料不足");
    return;
  }
  const nextInventory = addItem(afterGive, offer.get.itemId, offer.get.count, ctx.tick);
  if (nextInventory === null) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }

  ctx.world.setComponent(actor.eid, Inventory, nextInventory);
  ctx.emitAll("traded", {
    entityId: actor.eid,
    offerId: offer.id,
    giveItemId: offer.give.itemId,
    giveCount: offer.give.count,
    getItemId: offer.get.itemId,
    getCount: offer.get.count,
  });
  emitNotice(ctx, session.sessionId, "info", `交易完成：${offer.label}`);
  recordGameplayAction(ctx, actor.eid, { type: "trade", offerId: offer.id });
};

// ---------------------------------------------------------------------------
// place { slot, x, y }
// ---------------------------------------------------------------------------

export const placeCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const rawSlot = data.slot;
  const x = data.x;
  const y = data.y;
  if (!Number.isInteger(rawSlot) || (rawSlot as number) < 0 || (rawSlot as number) >= INVENTORY_SLOTS) {
    return;
  }
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const slot = actor.inventory.slots[rawSlot as number];
  if (!slot) return;
  const def = getItem(slot.itemId);
  if (!def || def.kind !== "placeable" || def.placeKind === undefined) {
    emitNotice(ctx, session.sessionId, "warn", "该物品无法放置");
    return;
  }
  if (Math.hypot(x - actor.transform.x, y - actor.transform.y) > PLACE_RANGE) {
    emitNotice(ctx, session.sessionId, "warn", "距离太远");
    return;
  }
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (!isTileWalkableAtTime(resolveSpaceMap(actor.transform.space), tx, ty, ctx.tick)) {
    emitNotice(ctx, session.sessionId, "warn", "这里无法放置");
    return;
  }
  const nearby = ctx.world.queryRadius(
    actor.transform.space,
    x,
    y,
    PLACE_MIN_ENTITY_DISTANCE,
  );
  for (const eid of nearby) {
    if (eid === actor.eid) continue;
    const transform = ctx.world.getTransform(eid);
    if (!transform || transform.space !== actor.transform.space) continue;
    emitNotice(ctx, session.sessionId, "warn", "这里无法放置");
    return;
  }
  const newInventory = removeItem(actor.inventory, slot.itemId, 1);
  if (newInventory === null) return;
  ctx.world.setComponent(actor.eid, Inventory, newInventory);
  const components: Array<readonly [typeof Campfire, unknown] | readonly [typeof Chest, unknown]> = [];
  if (def.placeKind === "campfire") {
    components.push([
      Campfire,
      {
        fuelTicks: CAMPFIRE_INITIAL_FUEL_TICKS,
        maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
        lit: true,
      },
    ]);
  } else if (def.placeKind === "chest") {
    components.push([
      Chest,
      { slots: new Array<InventorySlot | null>(CHEST_SLOTS).fill(null) },
    ]);
  }
  const placedEid = ctx.world.createEntity(def.placeKind, {
    transform: { x, y, space: actor.transform.space },
    ...(components.length > 0 ? { components } : {}),
  });
  ctx.emitAll("placed", { entityId: placedEid, itemId: slot.itemId, x, y });
  recordGameplayAction(ctx, actor.eid, {
    type: "place",
    itemId: slot.itemId,
    placeKind: def.placeKind,
  });
};

// ---------------------------------------------------------------------------
// store { slot, target? } / take { slot, target? }
// ---------------------------------------------------------------------------

function parseExplicitTarget(
  data: Record<string, unknown>,
): { valid: boolean; target: EntityId | null } {
  if (!("target" in data) || data.target === undefined) {
    return { valid: true, target: null };
  }
  const target = data.target;
  if (!Number.isInteger(target) || (target as number) <= 0) {
    return { valid: false, target: null };
  }
  return { valid: true, target: target as EntityId };
}

/**
 * Resolve the chest for store/take. An explicit target is validated strictly
 * (existing chest entity with Chest in the same space within CHEST_TARGET_RANGE);
 * without a target the nearest chest within CHEST_RANGE is used.
 */
function resolveChest(
  ctx: GameContext,
  actor: NonNullable<ReturnType<typeof getLivingPlayer>>,
  explicitTarget: EntityId | null,
): NearbyChest | null {
  const world = ctx.world;
  if (explicitTarget !== null) {
    if (!world.hasEntity(explicitTarget)) return null;
    if (world.getKind(explicitTarget) !== "chest") return null;
    const chest = world.getComponent(explicitTarget, Chest);
    if (!chest) return null;
    const transform = world.getTransform(explicitTarget);
    if (!transform || transform.space !== actor.transform.space) return null;
    const distance = Math.hypot(
      transform.x - actor.transform.x,
      transform.y - actor.transform.y,
    );
    if (distance > CHEST_TARGET_RANGE) return null;
    return {
      eid: explicitTarget,
      chest: {
        slots: Array.isArray(chest.slots)
          ? chest.slots.map((slot) => (slot ? cloneSlot(slot) : null))
          : [],
      },
      transform: { ...transform },
      distance,
    };
  }
  return nearestChest(
    world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    CHEST_RANGE,
  );
}

export const storeCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const rawSlot = data.slot;
  if (!Number.isInteger(rawSlot) || (rawSlot as number) < 0 || (rawSlot as number) >= INVENTORY_SLOTS) {
    return;
  }
  const parsedTarget = parseExplicitTarget(data);
  if (!parsedTarget.valid) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const chestRef = resolveChest(ctx, actor, parsedTarget.target);
  if (!chestRef) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有箱子");
    return;
  }
  const slotIndex = rawSlot as number;
  const sourceSlot = actor.inventory.slots[slotIndex] ?? null;
  if (!sourceSlot || sourceSlot.count <= 0) {
    emitNotice(ctx, session.sessionId, "warn", "背包格为空");
    return;
  }
  const def = getItem(sourceSlot.itemId);
  if (!def) {
    emitNotice(ctx, session.sessionId, "warn", "物品不存在");
    return;
  }
  const chestSlots = Array.isArray(chestRef.chest.slots)
    ? chestRef.chest.slots
    : new Array<InventorySlot | null>(CHEST_SLOTS).fill(null);
  const result = transferItemsToInventory({ slots: chestSlots }, [sourceSlot], ctx.tick);
  if (result.taken === 0) {
    emitNotice(ctx, session.sessionId, "warn", "箱子已满");
    return;
  }
  const playerSlots = actor.inventory.slots.map((slot) => (slot ? cloneSlot(slot) : null));
  playerSlots[slotIndex] = result.sourceSlots[0] ?? null;
  ctx.world.setComponent(actor.eid, Inventory, { slots: playerSlots });
  ctx.world.setComponent(chestRef.eid, Chest, { slots: result.inventory.slots });
  ctx.emitAll("stored", {
    by: actor.eid,
    entityId: chestRef.eid,
    itemId: sourceSlot.itemId,
    count: result.taken,
  });
  emitNotice(ctx, session.sessionId, "info", `存入了 ${result.taken} 个${def.label}`);
};

export const takeCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const rawSlot = data.slot;
  if (!Number.isInteger(rawSlot)) return;
  const parsedTarget = parseExplicitTarget(data);
  if (!parsedTarget.valid) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const chestRef = resolveChest(ctx, actor, parsedTarget.target);
  if (!chestRef) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有箱子");
    return;
  }
  const chestSlots = Array.isArray(chestRef.chest.slots) ? chestRef.chest.slots : [];
  const slotIndex = rawSlot as number;
  if (slotIndex < 0 || slotIndex >= CHEST_SLOTS || slotIndex >= chestSlots.length) {
    emitNotice(ctx, session.sessionId, "warn", "无效的箱子格子");
    return;
  }
  const chestSlot = chestSlots[slotIndex] ?? null;
  if (!chestSlot || chestSlot.count <= 0) {
    emitNotice(ctx, session.sessionId, "warn", "箱子格子为空");
    return;
  }
  const def = getItem(chestSlot.itemId);
  if (!def) {
    emitNotice(ctx, session.sessionId, "warn", "物品不存在");
    return;
  }
  const result = transferItemsToInventory(actor.inventory, [chestSlot], ctx.tick);
  if (result.taken === 0) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }
  const nextChestSlots = chestSlots.map((slot) => (slot ? cloneSlot(slot) : null));
  nextChestSlots[slotIndex] = result.sourceSlots[0] ?? null;
  ctx.world.setComponent(actor.eid, Inventory, result.inventory);
  ctx.world.setComponent(chestRef.eid, Chest, { slots: nextChestSlots });
  ctx.emitAll("took", {
    by: actor.eid,
    entityId: chestRef.eid,
    itemId: chestSlot.itemId,
    count: result.taken,
  });
  emitNotice(ctx, session.sessionId, "info", `取出了 ${result.taken} 个${def.label}`);
};

// ---------------------------------------------------------------------------
// sethome {}
// ---------------------------------------------------------------------------

export const sethomeCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const bed = nearestBed(
    ctx.world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    BED_RANGE,
  );
  if (!bed) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有床");
    return;
  }
  const spawnPoint = {
    x: bed.transform.x,
    y: bed.transform.y,
    space: bed.transform.space,
  };
  ctx.world.setComponent(actor.eid, SpawnPoint, spawnPoint);
  emitNotice(ctx, session.sessionId, "info", "已设置重生点");
  ctx.emitAll("home-set", {
    entityId: actor.eid,
    x: spawnPoint.x,
    y: spawnPoint.y,
  });
};

// ---------------------------------------------------------------------------
// deconstruct {}
// ---------------------------------------------------------------------------

export const deconstructCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const structure = nearestStructure(
    ctx.world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    STRUCTURE_RANGE,
  );
  if (!structure) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有可拆除的建筑");
    return;
  }
  if (structure.kind === "chest") {
    const chest = ctx.world.getComponent(structure.eid, Chest);
    if (
      chest &&
      Array.isArray(chest.slots) &&
      chest.slots.some((slot) => slot !== null && slot !== undefined)
    ) {
      emitNotice(ctx, session.sessionId, "warn", "箱子不是空的");
      return;
    }
  }
  const kind = structure.kind;
  ctx.world.destroyEntity(structure.eid);
  ctx.emitAll("deconstructed", {
    entityId: structure.eid,
    by: actor.eid,
    kind,
  });
  emitNotice(ctx, session.sessionId, "info", "拆除了建筑");
};

// ---------------------------------------------------------------------------
// plant { slot, x, y }
// ---------------------------------------------------------------------------

export const plantCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const rawSlot = data.slot;
  const x = data.x;
  const y = data.y;
  if (
    !Number.isInteger(rawSlot) ||
    (rawSlot as number) < 0 ||
    (rawSlot as number) >= INVENTORY_SLOTS
  ) {
    return;
  }
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const slotIndex = rawSlot as number;
  const slot = actor.inventory.slots[slotIndex];
  if (!slot || slot.itemId !== "berry" || slot.count < 1) {
    emitNotice(ctx, session.sessionId, "warn", "需要浆果");
    return;
  }
  if (Math.hypot(x - actor.transform.x, y - actor.transform.y) > PLANT_RANGE) {
    emitNotice(ctx, session.sessionId, "warn", "距离太远");
    return;
  }
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (!isTileWalkableAtTime(resolveSpaceMap(actor.transform.space), tx, ty, ctx.tick)) {
    emitNotice(ctx, session.sessionId, "warn", "这里无法种植");
    return;
  }
  const space = actor.transform.space;
  const nearby = ctx.world.queryRadius(space, x, y, CROP_MIN_ENTITY_DISTANCE);
  for (const eid of nearby) {
    if (eid === actor.eid) continue;
    const transform = ctx.world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    if (Math.hypot(transform.x - x, transform.y - y) <= CROP_MIN_ENTITY_DISTANCE) {
      emitNotice(ctx, session.sessionId, "warn", "这里无法种植");
      return;
    }
  }

  // All checks passed: consume one berry from the chosen slot and create crop.
  const slots = actor.inventory.slots.map((entry) => (entry ? cloneSlot(entry) : null));
  const chosen = slots[slotIndex];
  if (!chosen) return;
  chosen.count -= 1;
  if (chosen.count <= 0) slots[slotIndex] = null;
  ctx.world.setComponent(actor.eid, Inventory, { slots });
  const cropEid = ctx.world.createEntity("crop", {
    transform: { x, y, space },
    components: [[Crop, { growth: 0, ready: false }]],
  });
  ctx.emitAll("planted", { entityId: cropEid, by: actor.eid, x, y });
  emitNotice(ctx, session.sessionId, "info", "种下了浆果");
  recordGameplayAction(ctx, actor.eid, { type: "plant" });
};

// ---------------------------------------------------------------------------
// refuel {}
// ---------------------------------------------------------------------------

export const refuelCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const nearby = nearestCampfire(
    ctx.world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    CAMPFIRE_RANGE,
  );
  if (!nearby) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有篝火");
    return;
  }
  const newInventory = removeItem(actor.inventory, "wood", 1);
  if (newInventory === null) {
    emitNotice(ctx, session.sessionId, "warn", "没有木头");
    return;
  }
  const fuelTicks = Math.min(
    nearby.campfire.maxFuelTicks,
    nearby.campfire.fuelTicks + WOOD_FUEL_TICKS,
  );
  ctx.world.setComponent(actor.eid, Inventory, newInventory);
  ctx.world.setComponent(nearby.eid, Campfire, {
    ...nearby.campfire,
    fuelTicks,
    lit: true,
  });
  ctx.emitAll("refueled", {
    entityId: nearby.eid,
    fuelTicks,
    by: actor.eid,
  });
  emitNotice(ctx, session.sessionId, "info", `添柴成功，燃料 ${fuelTicks}`);
};

// ---------------------------------------------------------------------------
// loot {}
// ---------------------------------------------------------------------------

export const lootCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const nearby = nearestCorpse(
    ctx.world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    CORPSE_LOOT_RANGE,
  );
  if (!nearby) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有可搜刮的遗体");
    return;
  }
  const result = transferItemsToInventory(actor.inventory, nearby.corpse.items, ctx.tick);
  if (result.taken === 0) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }
  ctx.world.setComponent(actor.eid, Inventory, result.inventory);
  if (result.remaining <= 0) {
    ctx.world.destroyEntity(nearby.eid);
  } else {
    ctx.world.setComponent(nearby.eid, Corpse, {
      ...nearby.corpse,
      items: result.sourceSlots,
    });
  }
  ctx.emitAll("looted", {
    entityId: nearby.eid,
    by: actor.eid,
    taken: result.taken,
    remaining: result.remaining,
  });
  emitNotice(ctx, session.sessionId, "info", `搜刮了 ${result.taken} 件物品`);
};

// ---------------------------------------------------------------------------
// drink {}
// ---------------------------------------------------------------------------

export const drinkCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const cooldowns = getCooldowns(ctx.world, actor.eid);
  if (ctx.tick < cooldowns.drinkReadyTick) {
    emitNotice(ctx, session.sessionId, "warn", "饮水冷却中");
    return;
  }
  if (
    !hasWaterWithin(
      resolveSpaceMap(actor.transform.space),
      actor.transform.x,
      actor.transform.y,
      DRINK_RANGE,
    )
  ) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有水源");
    return;
  }
  const needs = actor.needs;
  const thirst = Math.min(needs.maxThirst, needs.thirst + DRINK_THIRST_RESTORE);
  ctx.world.setComponent(actor.eid, Needs, { ...needs, thirst });
  setCooldowns(ctx.world, actor.eid, {
    drinkReadyTick: ctx.tick + DRINK_COOLDOWN_TICKS,
  });
  ctx.emitAll("drink", { entityId: actor.eid, thirst });
  recordGameplayAction(ctx, actor.eid, { type: "drink" });
};

// ---------------------------------------------------------------------------
// fish {}
// ---------------------------------------------------------------------------

export const fishCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;

  const hasRod = actor.inventory.slots.some((slot) => slot?.itemId === "fishing_rod");
  if (actor.equipment.tool !== "fishing_rod" || !hasRod) {
    emitNotice(ctx, session.sessionId, "warn", "需要装备鱼竿");
    return;
  }

  const cooldowns = getCooldowns(ctx.world, actor.eid);
  if (ctx.tick < cooldowns.fishReadyTick) {
    emitNotice(ctx, session.sessionId, "warn", "还在等待鱼儿上钩");
    return;
  }

  const map = resolveSpaceMap(actor.transform.space);
  if (!hasWaterWithin(map, actor.transform.x, actor.transform.y, FISH_WATER_RANGE)) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有可钓鱼的水域");
    return;
  }

  // Dry-run inventory capacity before consuming cooldown or durability.
  if (addItem(actor.inventory, "raw_fish", 1, ctx.tick) === null) {
    emitNotice(ctx, session.sessionId, "warn", "背包已满");
    return;
  }

  // Cooldown and rod wear apply to both successful and failed casts.
  setCooldowns(ctx.world, actor.eid, {
    fishReadyTick: ctx.tick + FISH_COOLDOWN_TICKS,
  });
  wearEquippedItem(ctx, session.sessionId, actor.eid, "fishing_rod", "tool");

  if (fishCatchSucceeds(ctx.tick, actor.eid)) {
    const inventory = getInventory(ctx.world, actor.eid);
    const withFish = addItem(inventory, "raw_fish", 1, ctx.tick);
    if (withFish !== null) {
      ctx.world.setComponent(actor.eid, Inventory, withFish);
    }
    emitNotice(ctx, session.sessionId, "info", "钓到了 生鱼！");
    ctx.emitAll("fish", {
      entityId: actor.eid,
      success: true,
      itemId: "raw_fish",
      count: 1,
    });
    recordGameplayAction(ctx, actor.eid, { type: "fish", success: true });
  } else {
    emitNotice(ctx, session.sessionId, "info", "没有鱼儿上钩");
    ctx.emitAll("fish", { entityId: actor.eid, success: false });
  }
};

// ---------------------------------------------------------------------------
// attack {}
// ---------------------------------------------------------------------------

export const attackCommand: CommandHandler = (ctx, session, payload) => {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) return;
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  const cooldowns = getCooldowns(ctx.world, actor.eid);
  if (ctx.tick < cooldowns.attackReadyTick) {
    emitNotice(ctx, session.sessionId, "warn", "攻击冷却中");
    return;
  }
  const enemy = nearestLivingEnemy(
    ctx.world,
    actor.transform.space,
    actor.transform.x,
    actor.transform.y,
    ATTACK_RANGE,
  );
  if (!enemy) {
    emitNotice(ctx, session.sessionId, "warn", "附近没有敌人");
    return;
  }
  const weaponId = actor.equipment.weapon;
  const weaponDef = weaponId !== null ? ITEMS[weaponId] : undefined;
  const damage =
    weaponDef && typeof weaponDef.attack === "number" ? weaponDef.attack : FIST_DAMAGE;
  const newCurrent = Math.max(0, enemy.health.current - damage);
  ctx.world.setComponent(enemy.eid, Health, { current: newCurrent, max: enemy.health.max });
  setCooldowns(ctx.world, actor.eid, {
    attackReadyTick: ctx.tick + ATTACK_COOLDOWN_TICKS,
  });
  ctx.emitAll("hit", { by: actor.eid, target: enemy.eid, damage });

  // Successful weapon hits wear the equipped weapon; breaking still applies the
  // hit (and clears Equipment.weapon with an item-broken event + notice).
  if (weaponId !== null && weaponDef && typeof weaponDef.attack === "number") {
    wearEquippedItem(ctx, session.sessionId, actor.eid, weaponId, "weapon");
  }

  if (newCurrent <= 0) {
    const transform = ctx.world.getTransform(enemy.eid);
    const kind = ctx.world.getKind(enemy.eid) ?? enemy.kind;
    const x = transform?.x ?? enemy.transform.x;
    const y = transform?.y ?? enemy.transform.y;
    ctx.world.destroyEntity(enemy.eid);
    const inventory = getInventory(ctx.world, actor.eid);
    const withMeat = addItem(inventory, DEATH_DROP_ITEM, DEATH_DROP_COUNT, ctx.tick);
    if (withMeat !== null) {
      ctx.world.setComponent(actor.eid, Inventory, withMeat);
    } else {
      emitNotice(ctx, session.sessionId, "warn", "背包已满");
    }
    ctx.emitAll("defeated", { by: actor.eid, kind, x, y });
    recordGameplayAction(ctx, actor.eid, { type: "defeat", enemyKind: kind });
  }
};

// ---------------------------------------------------------------------------
// say { text }
// ---------------------------------------------------------------------------

export const sayCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const raw = data.text;
  if (typeof raw !== "string") return;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (cleaned.length === 0 || cleaned.length > CHAT_MAX_LENGTH) return;
  ctx.emitAll("chat", { from: session.participantKey, text: cleaned });
};

// ---------------------------------------------------------------------------
// quest { action, questId? }
// ---------------------------------------------------------------------------

export const questCommand: CommandHandler = (ctx, session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const rawAction = data.action ?? "status";
  if (
    typeof rawAction !== "string" ||
    !["list", "status", "accept", "complete", "turnin"].includes(rawAction)
  ) {
    emitNotice(ctx, session.sessionId, "warn", "未知任务操作");
    return;
  }
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  if (rawAction === "list" || rawAction === "status") {
    emitQuestStatus(ctx, actor.eid);
    return;
  }
  const questId = data.questId;
  if (typeof questId !== "string" || questId.length === 0) {
    emitNotice(ctx, session.sessionId, "warn", "缺少任务编号");
    return;
  }
  if (rawAction === "accept") {
    const result = acceptQuest(ctx, actor.eid, questId);
    if (!result.ok) {
      const message =
        result.reason === "unknown_quest"
          ? "未知任务"
          : result.reason === "locked"
            ? "尚未完成前置任务"
            : result.reason === "already_active"
              ? "任务已在进行中"
              : "任务已完成";
      emitNotice(ctx, session.sessionId, "warn", message);
      return;
    }
    const def = getQuestDef(questId);
    emitNotice(ctx, session.sessionId, "info", `接受了任务：${def?.label ?? questId}`);
    return;
  }
  const result = completeQuest(ctx, actor.eid, questId);
  if (!result.ok) {
    const message =
      result.reason === "unknown_quest"
        ? "未知任务"
        : result.reason === "not_active"
          ? "任务未接受"
          : result.reason === "already_completed"
            ? "任务已完成"
            : result.reason === "incomplete"
              ? "任务目标尚未完成"
              : "背包已满";
    emitNotice(ctx, session.sessionId, "warn", message);
    return;
  }
  const def = getQuestDef(questId);
  emitNotice(ctx, session.sessionId, "info", `完成了任务：${def?.label ?? questId}`);
};

// ---------------------------------------------------------------------------
// faction { action?, factionId? }
// ---------------------------------------------------------------------------

export const factionCommand: CommandHandler = (ctx, session, payload) => {
  let data: Record<string, unknown>;
  if (payload === undefined || payload === null) {
    data = {};
  } else {
    const parsed = asObject(payload);
    if (!parsed) return;
    data = parsed;
  }
  const rawAction = data.action ?? "status";
  if (
    typeof rawAction !== "string" ||
    !["status", "list", "pledge", "supply"].includes(rawAction)
  ) {
    emitNotice(ctx, session.sessionId, "warn", "未知阵营操作");
    return;
  }
  const actor = getLivingPlayer(ctx.world, session.entityId);
  if (!actor) return;
  if (rawAction === "status" || rawAction === "list") {
    emitFactionStatus(ctx, actor.eid);
    return;
  }
  if (rawAction === "pledge") {
    const factionId = data.factionId;
    if (typeof factionId !== "string" || factionId.length === 0) {
      emitNotice(ctx, session.sessionId, "warn", "未知阵营");
      return;
    }
    const result = pledgeFaction(ctx, actor.eid, factionId);
    if (!result.ok) {
      const message =
        result.reason === "unknown_faction"
          ? "未知阵营"
          : result.reason === "already_pledged_same"
            ? "已经效忠该阵营"
            : "已效忠其他阵营";
      emitNotice(ctx, session.sessionId, "warn", message);
      return;
    }
    const def = getFactionDef(factionId);
    emitNotice(ctx, session.sessionId, "info", `已效忠${def?.name ?? factionId}`);
    return;
  }
  const result = claimFactionSupply(ctx, actor.eid);
  if (!result.ok) {
    const message =
      result.reason === "not_pledged"
        ? "尚未宣誓效忠阵营"
        : result.reason === "not_enough_reputation"
          ? "阵营声望不足"
          : result.reason === "already_claimed"
            ? "今日已领取补给"
            : "背包已满";
    emitNotice(ctx, session.sessionId, "warn", message);
    return;
  }
  const def = getFactionDef(result.factionId);
  emitNotice(ctx, session.sessionId, "info", `领取了${def?.name ?? result.factionId}补给`);
};

export const survivalCommands: Readonly<Record<string, CommandHandler>> = {
  move: moveCommand,
  gather: gatherCommand,
  use: useCommand,
  craft: craftCommand,
  place: placeCommand,
  plant: plantCommand,
  store: storeCommand,
  take: takeCommand,
  sethome: sethomeCommand,
  deconstruct: deconstructCommand,
  drink: drinkCommand,
  refuel: refuelCommand,
  loot: lootCommand,
  attack: attackCommand,
  fish: fishCommand,
  say: sayCommand,
  trade: tradeCommand,
  quest: questCommand,
  faction: factionCommand,
};
