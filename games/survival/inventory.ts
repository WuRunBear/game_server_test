/**
 * Pure inventory helpers. Every operation returns a new InventoryComponent
 * (or null when it cannot be performed) and never mutates its input, so callers
 * can atomically validate before writing via world.setComponent.
 *
 * Slot metadata (`durability`, `spoilAtTick`) is optional and preserved across
 * copies, stack merges, transfers and removals. New stacks receive durability
 * from the item's `maxDurability` and `spoilAtTick = currentTick + spoilTicks`.
 */
import type { InventoryComponent, InventorySlot } from "./components.js";
import { getItem, INVENTORY_SLOTS } from "./content.js";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function cloneSlot(slot: InventorySlot): InventorySlot {
  const copy: InventorySlot = { itemId: slot.itemId, count: slot.count };
  if (isFiniteNumber(slot.durability)) copy.durability = slot.durability;
  if (isFiniteNumber(slot.spoilAtTick)) copy.spoilAtTick = slot.spoilAtTick;
  return copy;
}

/**
 * Create a new item stack with default metadata for the item definition:
 * `durability = maxDurability` and `spoilAtTick = currentTick + spoilTicks`.
 */
export function createItemSlot(
  itemId: string,
  count: number,
  currentTick: number = 0,
): InventorySlot {
  const slot: InventorySlot = { itemId, count };
  const def = getItem(itemId);
  const tick = isFiniteNumber(currentTick) ? currentTick : 0;
  if (def?.maxDurability !== undefined) slot.durability = def.maxDurability;
  if (def?.spoilTicks !== undefined) slot.spoilAtTick = tick + def.spoilTicks;
  return slot;
}

/** Merge spoil metadata, keeping the earliest spoil tick when both exist. */
function mergeSpoilAtTick(dst: InventorySlot, incoming: InventorySlot): void {
  const dstTick = dst.spoilAtTick;
  const srcTick = incoming.spoilAtTick;
  const dstOk = isFiniteNumber(dstTick);
  const srcOk = isFiniteNumber(srcTick);
  if (dstOk && srcOk) {
    dst.spoilAtTick = Math.min(dstTick, srcTick);
  } else if (srcOk) {
    dst.spoilAtTick = srcTick;
  } else if (!dstOk && dstTick !== undefined) {
    delete dst.spoilAtTick;
  }
}

function mergeAddedMetadata(
  dst: InventorySlot,
  itemId: string,
  currentTick: number,
): void {
  const def = getItem(itemId);
  if (!def) return;
  if (def.maxDurability !== undefined && !isFiniteNumber(dst.durability)) {
    dst.durability = def.maxDurability;
  }
  if (def.spoilTicks !== undefined) {
    const incoming: InventorySlot = {
      itemId,
      count: 1,
      spoilAtTick: currentTick + def.spoilTicks,
    };
    mergeSpoilAtTick(dst, incoming);
  }
}

export function createEmptyInventory(): InventoryComponent {
  return { slots: new Array<InventorySlot | null>(INVENTORY_SLOTS).fill(null) };
}

export function cloneInventory(inv: InventoryComponent): InventoryComponent {
  return {
    slots: inv.slots.map((slot) => (slot ? cloneSlot(slot) : null)),
  };
}

export function countItem(inv: InventoryComponent, itemId: string): number {
  let total = 0;
  for (const slot of inv.slots) {
    if (slot && slot.itemId === itemId) total += slot.count;
  }
  return total;
}

function isValidChange(itemId: string, count: number): boolean {
  if (typeof itemId !== "string" || !Number.isInteger(count) || count <= 0) return false;
  return getItem(itemId) !== undefined;
}

/**
 * Add `count` items, stacking by maxStack and filling empty slots. Returns a
 * new inventory, or null when the items do not all fit. `currentTick` is used
 * to initialize `spoilAtTick` for new stacks and newly merged perishables.
 */
export function addItem(
  inv: InventoryComponent,
  itemId: string,
  count: number = 1,
  currentTick: number = 0,
): InventoryComponent | null {
  if (!isValidChange(itemId, count)) return null;
  const def = getItem(itemId);
  if (!def) return null;
  const slots = inv.slots.map((slot) => (slot ? cloneSlot(slot) : null));
  let remaining = count;

  // Top up existing stacks first.
  for (const slot of slots) {
    if (remaining <= 0) break;
    if (!slot || slot.itemId !== itemId) continue;
    const room = def.stack - slot.count;
    if (room <= 0) continue;
    const moved = Math.min(room, remaining);
    mergeAddedMetadata(slot, itemId, currentTick);
    slot.count += moved;
    remaining -= moved;
  }

  // Then fill empty slots.
  for (let i = 0; i < slots.length && remaining > 0; i += 1) {
    if (slots[i] !== null) continue;
    const moved = Math.min(def.stack, remaining);
    slots[i] = createItemSlot(itemId, moved, currentTick);
    remaining -= moved;
  }

  if (remaining > 0) return null;
  return { slots };
}

/**
 * Remove `count` items across stacks. Returns a new inventory, or null when
 * there are not enough items.
 */
export function removeItem(
  inv: InventoryComponent,
  itemId: string,
  count: number = 1,
): InventoryComponent | null {
  if (!isValidChange(itemId, count)) return null;
  if (countItem(inv, itemId) < count) return null;
  const slots = inv.slots.map((slot) => (slot ? cloneSlot(slot) : null));
  let remaining = count;
  for (let i = 0; i < slots.length && remaining > 0; i += 1) {
    const slot = slots[i];
    if (!slot || slot.itemId !== itemId) continue;
    const taken = Math.min(slot.count, remaining);
    slot.count -= taken;
    remaining -= taken;
    if (slot.count <= 0) slots[i] = null;
  }
  if (remaining > 0) return null;
  return { slots };
}

export interface TransferResult {
  inventory: InventoryComponent;
  sourceSlots: Array<InventorySlot | null>;
  taken: number;
  remaining: number;
}

function createTransferredSlot(
  src: InventorySlot,
  count: number,
  currentTick: number,
): InventorySlot {
  const def = getItem(src.itemId);
  const dst: InventorySlot = { itemId: src.itemId, count };
  if (isFiniteNumber(src.durability)) {
    dst.durability = src.durability;
  } else if (def?.maxDurability !== undefined) {
    dst.durability = def.maxDurability;
  }
  if (isFiniteNumber(src.spoilAtTick)) {
    // Preserve the original spoil schedule; loot never refreshes it.
    dst.spoilAtTick = src.spoilAtTick;
  } else if (def?.spoilTicks !== undefined) {
    dst.spoilAtTick = currentTick + def.spoilTicks;
  }
  return dst;
}

function mergeTransferredMetadata(
  dst: InventorySlot,
  src: InventorySlot,
  currentTick: number,
): void {
  const def = getItem(src.itemId);
  if (!isFiniteNumber(dst.durability)) {
    if (isFiniteNumber(src.durability)) dst.durability = src.durability;
    else if (def?.maxDurability !== undefined) dst.durability = def.maxDurability;
  }
  const incoming = createTransferredSlot(src, 1, currentTick);
  mergeSpoilAtTick(dst, incoming);
}

/**
 * Transfer as many items as fit from corpse-style source slots into a target
 * inventory. Existing stacks are topped up first, then empty slots are filled;
 * partial stacks may be split and leftovers stay in the source slots. Existing
 * slot metadata (durability/spoilAtTick) is preserved, never refreshed; missing
 * metadata on newly created destination stacks is initialized from item defaults
 * using `currentTick`. Pure: neither input is mutated.
 */
export function transferItemsToInventory(
  target: InventoryComponent,
  sourceSlots: ReadonlyArray<InventorySlot | null>,
  currentTick: number = 0,
): TransferResult {
  const destSlots = target.slots.map((slot) => (slot ? cloneSlot(slot) : null));
  const srcSlots = sourceSlots.map((slot) => (slot ? cloneSlot(slot) : null));
  let taken = 0;

  for (let i = 0; i < srcSlots.length; i += 1) {
    const src = srcSlots[i];
    if (!src || src.count <= 0) continue;
    const def = getItem(src.itemId);
    if (!def) continue;
    let amount = src.count;

    for (let j = 0; j < destSlots.length && amount > 0; j += 1) {
      const dst = destSlots[j];
      if (!dst || dst.itemId !== src.itemId) continue;
      const room = def.stack - dst.count;
      if (room <= 0) continue;
      const moved = Math.min(room, amount);
      mergeTransferredMetadata(dst, src, currentTick);
      dst.count += moved;
      amount -= moved;
      taken += moved;
    }

    for (let j = 0; j < destSlots.length && amount > 0; j += 1) {
      if (destSlots[j] !== null) continue;
      const moved = Math.min(def.stack, amount);
      destSlots[j] = createTransferredSlot(src, moved, currentTick);
      amount -= moved;
      taken += moved;
    }

    if (amount === 0) srcSlots[i] = null;
    else if (amount !== src.count) {
      const leftover = cloneSlot(src);
      leftover.count = amount;
      srcSlots[i] = leftover;
    }
  }

  let remaining = 0;
  for (const slot of srcSlots) {
    if (slot && slot.count > 0) remaining += slot.count;
  }
  return { inventory: { slots: destSlots }, sourceSlots: srcSlots, taken, remaining };
}

export interface SpoiledSlotInfo {
  slotIndex: number;
  fromItemId: string;
  toItemId: string;
  fromLabel: string;
  toLabel: string;
  count: number;
}

export interface SpoilSlotsResult {
  slots: Array<InventorySlot | null>;
  spoiled: SpoiledSlotInfo[];
}

/**
 * Pure per-slot spoilage at `tick`: slots whose item has `spoilTicks` and a
 * known `spoilInto` target, with `spoilAtTick <= tick`, become the target item
 * keeping count while dropping `spoilAtTick` and `durability`. Returns null
 * when nothing spoiled. Malformed/null slots are skipped safely.
 */
export function spoilSlotsAt(
  slotsIn: ReadonlyArray<InventorySlot | null>,
  tick: number,
): SpoilSlotsResult | null {
  if (!Array.isArray(slotsIn) || !isFiniteNumber(tick)) return null;
  // Fast path: when no slot is due, the normalized copy would be discarded.
  let anySpoils = false;
  for (let i = 0; i < slotsIn.length; i += 1) {
    const raw = slotsIn[i] as unknown;
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== "object" || Array.isArray(raw)) continue;
    const slot = raw as InventorySlot;
    if (typeof slot.itemId !== "string" || !isFiniteNumber(slot.count)) continue;
    const def = getItem(slot.itemId);
    if (def === undefined || def.spoilTicks === undefined || def.spoilInto === undefined) {
      continue;
    }
    if (!isFiniteNumber(slot.spoilAtTick) || tick < slot.spoilAtTick) continue;
    if (!getItem(def.spoilInto)) continue;
    anySpoils = true;
    break;
  }
  if (!anySpoils) return null;
  const slots: Array<InventorySlot | null> = [];
  const spoiled: SpoiledSlotInfo[] = [];

  for (let i = 0; i < slotsIn.length; i += 1) {
    const raw = slotsIn[i] as unknown;
    if (raw === null || raw === undefined) {
      slots.push(null);
      continue;
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
      slots.push(null);
      continue;
    }
    const slot = raw as InventorySlot;
    if (typeof slot.itemId !== "string" || !isFiniteNumber(slot.count)) {
      slots.push(cloneSlot(slot));
      continue;
    }
    const next = cloneSlot(slot);
    const def = getItem(slot.itemId);
    if (def === undefined || def.spoilTicks === undefined || def.spoilInto === undefined) {
      slots.push(next);
      continue;
    }
    if (!isFiniteNumber(slot.spoilAtTick) || tick < slot.spoilAtTick) {
      slots.push(next);
      continue;
    }
    const spoilDef = getItem(def.spoilInto);
    if (!spoilDef) {
      slots.push(next);
      continue;
    }
    slots.push({ itemId: def.spoilInto, count: slot.count });
    spoiled.push({
      slotIndex: i,
      fromItemId: def.id,
      toItemId: def.spoilInto,
      fromLabel: def.label,
      toLabel: spoilDef.label,
      count: slot.count,
    });
  }

  return spoiled.length > 0 ? { slots, spoiled } : null;
}

export function hasInputs(inv: InventoryComponent, inputs: Record<string, number>): boolean {
  for (const [itemId, required] of Object.entries(inputs)) {
    if (!Number.isInteger(required) || required <= 0) return false;
    if (countItem(inv, itemId) < required) return false;
  }
  return true;
}

/**
 * Atomically consume a recipe's inputs. Returns a new inventory or null when
 * any input is missing (no partial consumption).
 */
export function consumeInputs(
  inv: InventoryComponent,
  inputs: Record<string, number>,
): InventoryComponent | null {
  if (!hasInputs(inv, inputs)) return null;
  let working = cloneInventory(inv);
  for (const [itemId, required] of Object.entries(inputs)) {
    const next = removeItem(working, itemId, required);
    if (next === null) return null;
    working = next;
  }
  return working;
}
