/**
 * Pure inventory helpers. Every operation returns a new InventoryComponent
 * (or null when it cannot be performed) and never mutates its input, so callers
 * can atomically validate before writing via world.setComponent.
 */
import type { InventoryComponent, InventorySlot } from "./components.js";
import { getItem, INVENTORY_SLOTS } from "./content.js";

export function createEmptyInventory(): InventoryComponent {
  return { slots: new Array<InventorySlot | null>(INVENTORY_SLOTS).fill(null) };
}

export function cloneInventory(inv: InventoryComponent): InventoryComponent {
  return {
    slots: inv.slots.map((slot) => (slot ? { itemId: slot.itemId, count: slot.count } : null)),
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
 * new inventory, or null when the items do not all fit.
 */
export function addItem(
  inv: InventoryComponent,
  itemId: string,
  count: number = 1,
): InventoryComponent | null {
  if (!isValidChange(itemId, count)) return null;
  const def = getItem(itemId);
  if (!def) return null;
  const slots = inv.slots.map((slot) =>
    slot ? { itemId: slot.itemId, count: slot.count } : null,
  );
  let remaining = count;

  // Top up existing stacks first.
  for (const slot of slots) {
    if (remaining <= 0) break;
    if (!slot || slot.itemId !== itemId) continue;
    const room = def.stack - slot.count;
    if (room <= 0) continue;
    const moved = Math.min(room, remaining);
    slot.count += moved;
    remaining -= moved;
  }

  // Then fill empty slots.
  for (let i = 0; i < slots.length && remaining > 0; i += 1) {
    if (slots[i] !== null) continue;
    const moved = Math.min(def.stack, remaining);
    slots[i] = { itemId, count: moved };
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
  const slots = inv.slots.map((slot) =>
    slot ? { itemId: slot.itemId, count: slot.count } : null,
  );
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
