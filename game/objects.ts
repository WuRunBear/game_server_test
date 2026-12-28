import type { Action, Located, PlayerView, Point } from "../src/contracts.js";
import { EntitySpace } from "../src/space.js";
import { SquareObstacles } from "../src/navigation.js";
import { permanentLand, terrainAt } from "./environment.js";
import { BAG_LIMITS, ITEMS, emptyInventory, isItem, quantity, type Inventory, type Item } from "./items.js";
import { RANGE, bounded, fields, near } from "./survival.js";

export const VIEW_RADIUS = 160;
const LOCAL_LIMIT = 32;
const OBJECT_LIMIT = 4096;
const CLEARANCE = 24;
const CHEST_COST = 2;
const CHEST_CAPACITY = 8;
export const CHEST_HALF_SIZE = 8;

interface Drop extends Located {
  kind: "drop";
  item: Item;
}

interface Chest extends Located, Inventory {
  kind: "chest";
}

type WorldObject = Drop | Chest;
interface ChestView extends Located {
  kind: "chest";
  capacity: number;
  used: number;
  contents?: { item: Item; count: number }[];
}
export type IslandEntity = Drop | ChestView;

function visible(observer: Point, entity: WorldObject): IslandEntity {
  if (entity.kind === "drop") return entity;
  const { id, kind, x, y } = entity;
  const view: ChestView = { id, kind, x, y, capacity: CHEST_CAPACITY, used: quantity(entity) };
  if (near(observer, entity)) {
    view.contents = ITEMS.filter(item => entity[item] > 0).map(item => ({ item, count: entity[item] }));
  }
  return view;
}

function validEntry(entry: WorldObject, nextId: number): boolean {
  if (!entry || typeof entry.id !== "string" || !/^e[1-9]\d*$/.test(entry.id) ||
      !bounded(Number(entry.id.slice(1)), 1, nextId - 1) ||
      !Number.isFinite(entry.x) || !Number.isFinite(entry.y)) return false;
  const keys = ["id", "kind", "x", "y"];
  if (entry.kind === "drop") {
    // The lowest tide admits all positions at which a drop could have been created.
    return fields(entry, ...keys, "item") && isItem(entry.item) && terrainAt(entry, 0) === "land";
  }
  return entry.kind === "chest" && fields(entry, ...keys, ...ITEMS) && permanentLand(entry) &&
    ITEMS.every(item => bounded(entry[item], 0, CHEST_CAPACITY)) && quantity(entry) <= CHEST_CAPACITY;
}

export function createObjects(fixed: readonly Point[], saved?: object, reserved: readonly Point[] = []) {
  const space = new EntitySpace<WorldObject>();
  let nextId = 1;
  let layout: SquareObstacles | undefined;

  function navigation() {
    if (!layout) {
      const boxes = space.all().filter(e => e.kind === "chest").map(({ x, y }) => ({ x, y }));
      layout = new SquareObstacles(boxes, CHEST_HALF_SIZE);
    }
    return layout;
  }

  function occupied(at: Point): boolean {
    return fixed.some(site => near(at, site, CLEARANCE)) ||
      space.nearby(at, CLEARANCE).some(entity => entity.kind === "chest");
  }

  function full(at: Point): boolean {
    return space.size >= OBJECT_LIMIT || space.nearby(at, RANGE).length >= LOCAL_LIMIT;
  }

  if (saved !== undefined) {
    const state = saved as { nextId: number; entries: WorldObject[] };
    if (!fields(state, "nextId", "entries") || !bounded(state.nextId, 1, Number.MAX_SAFE_INTEGER) ||
        !Array.isArray(state.entries) || state.entries.length > OBJECT_LIMIT) throw new Error("Invalid island objects");
    nextId = state.nextId;
    // all() preserves creation order, so the placement limits can be checked again on load.
    for (const entry of state.entries) {
      if (!validEntry(entry, nextId) || space.get(entry.id) || full(entry) ||
          (entry.kind === "chest" && occupied(entry))) throw new Error("Invalid island object");
      space.add(entry);
    }
  }

  function place(tick: number, player: Point, action: Action, bag: Inventory) {
    const { x, y } = player;
    const id = "e" + nextId;
    let entry: WorldObject;
    if (action.name === "drop") {
      if (action.target !== undefined) return "invalid_target";
      if (!isItem(action.item)) return "invalid_item";
      if (!bag[action.item]) return "no_item";
      if (terrainAt(player, tick) !== "land") return "not_on_land";
      entry = { id, x, y, kind: "drop", item: action.item };
    } else {
      if (bag.wood < CHEST_COST) return "no_wood";
      if (!permanentLand(player)) return "not_on_land";
      // New protected sites constrain construction without invalidating pre-existing chests.
      if (occupied(player) || reserved.some(site => near(player, site, CLEARANCE))) return "occupied";
      entry = { id, x, y, kind: "chest", ...emptyInventory() };
    }
    if (nextId >= Number.MAX_SAFE_INTEGER || full(player)) return "ground_full";
    space.add(entry);
    nextId++;
    if (entry.kind === "drop") bag[entry.item]--;
    else {
      bag.wood -= CHEST_COST;
      layout = undefined;
    }
    return "ok";
  }

  function transfer(chest: Chest, bag: Inventory, item: Item, deposit: boolean) {
    if (deposit) {
      if (!bag[item]) return "no_item";
      if (quantity(chest) >= CHEST_CAPACITY) return "chest_full";
    } else {
      if (!chest[item]) return "no_item";
      if (bag[item] >= BAG_LIMITS[item]) return "bag_full";
    }
    const amount = deposit ? 1 : -1;
    chest[item] += amount;
    if (!space.replace(chest)) return "not_found";
    bag[item] -= amount;
    return "ok";
  }

  function act(tick: number, player: PlayerView, action: Action, bag: Inventory) {
    const { name, item, target } = action;
    const exchange = name === "deposit" || name === "withdraw";
    if (name !== "drop" && !exchange && item !== undefined) return "invalid_item";
    if (name === "drop" || (name === "build" && target === "chest")) return place(tick, player, action, bag);
    if (name !== "pickup" && name !== "dismantle" && !exchange) return undefined;
    if (!target) return "invalid_target";
    const entity = space.get(target);
    if (!entity || !near(player, entity, VIEW_RADIUS)) return "not_found";
    if (!near(player, entity)) return "too_far";
    if (name === "pickup") {
      if (entity.kind !== "drop") return "invalid_target";
      if (bag[entity.item] >= BAG_LIMITS[entity.item]) return "bag_full";
      space.remove(entity.id);
      bag[entity.item]++;
      return "ok";
    }
    if (entity.kind !== "chest") return "invalid_target";
    if (exchange) return isItem(item) ? transfer(entity, bag, item, name === "deposit") : "invalid_item";
    if (quantity(entity)) return "not_empty";
    if (bag.wood + CHEST_COST > BAG_LIMITS.wood) return "bag_full";
    space.remove(entity.id);
    bag.wood += CHEST_COST;
    layout = undefined;
    return "ok";
  }

  return {
    act,
    navigation,
    nearby: (observer: PlayerView, radius: number) => space.nearby(observer, radius).map(e => visible(observer, e)),
    save: () => ({ nextId, entries: space.all() }),
  };
}
