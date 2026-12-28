import type { Action, Located, PlayerView } from "../src/contracts.js";
import { EntitySpace } from "../src/space.js";
import { terrainAt } from "./environment.js";
import { BAG_SIZE, RANGE, bounded, fields, near, type Survivor } from "./survival.js";

export const VIEW_RADIUS = 160;
const LOCAL_LIMIT = 32;
const OBJECT_LIMIT = 4096;

type Item = "berries" | "wood" | "crab";
interface Drop extends Located {
  kind: "drop";
  item: Item;
}

function isItem(value: unknown): value is Item {
  return value === "berries" || value === "wood" || value === "crab";
}

function restore(space: EntitySpace<Drop>, saved: object): number {
  const { nextId, entries } = saved as { nextId: number; entries: Drop[] };
  if (!fields(saved, "nextId", "entries") || !bounded(nextId, 1, Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(entries) || entries.length > OBJECT_LIMIT) throw new Error("Invalid island objects");
  for (const entry of entries) {
    if (!fields(entry, "id", "x", "y", "kind", "item") || entry.kind !== "drop" || !isItem(entry.item) ||
        typeof entry.id !== "string" || !/^e[1-9]\d*$/.test(entry.id) ||
        !bounded(Number(entry.id.slice(1)), 1, nextId - 1) ||
        !Number.isFinite(entry.x) || !Number.isFinite(entry.y) || terrainAt(entry, 0) !== "land") {
      throw new Error("Invalid island object");
    }
    try {
      space.add(entry);
    } catch (cause) {
      throw new Error("Invalid island object index", { cause });
    }
  }
  return nextId;
}

export function createObjects(saved?: object) {
  const space = new EntitySpace<Drop>();
  let nextId = saved === undefined ? 1 : restore(space, saved);

  function act(tick: number, player: PlayerView, { name, item, target }: Action, p: Survivor) {
    if (name === "drop") {
      if (target !== undefined) return "invalid_target";
      if (!isItem(item)) return "invalid_item";
      if (!p[item]) return "no_item";
      if (terrainAt(player, tick) !== "land") return "not_on_land";
      if (nextId >= Number.MAX_SAFE_INTEGER || space.size >= OBJECT_LIMIT ||
          space.nearby(player, RANGE).length >= LOCAL_LIMIT) return "ground_full";
      space.add({ id: "e" + nextId, x: player.x, y: player.y, kind: "drop", item });
      nextId++;
      p[item]--;
      return "ok";
    }
    if (item !== undefined) return "invalid_item";
    if (name !== "pickup") return undefined;
    if (!target) return "invalid_target";
    const entity = space.get(target);
    if (!entity || !near(player, entity, VIEW_RADIUS)) return "not_found";
    if (!near(player, entity)) return "too_far";
    const key = entity.item;
    if (p[key] >= (key === "crab" ? 1 : BAG_SIZE)) return "bag_full";
    space.remove(entity.id);
    p[key]++;
    return "ok";
  }

  return {
    act,
    nearby: (observer: PlayerView, radius: number) => space.nearby(observer, radius),
    save: () => ({ nextId, entries: space.all() }),
  };
}
