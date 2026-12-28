/** The same per-item limits apply to harvesting, picking up and withdrawing. */
export const BAG_LIMITS = Object.freeze({ berries: 3, wood: 3, crab: 1 });
export type Item = keyof typeof BAG_LIMITS;
export type Inventory = Record<Item, number>;
export const ITEMS = Object.freeze(Object.keys(BAG_LIMITS) as Item[]);

export function isItem(value: unknown): value is Item {
  return typeof value === "string" && Object.hasOwn(BAG_LIMITS, value);
}

export function emptyInventory(): Inventory {
  return { berries: 0, wood: 0, crab: 0 };
}

export function quantity(inventory: Inventory): number {
  return ITEMS.reduce((total, item) => total + inventory[item], 0);
}
