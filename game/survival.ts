import type { PlayerView } from "../src/contracts.js";
import { CYCLE, DAY, terrainAt, weatherAt } from "./environment.js";
import { emptyInventory } from "./items.js";

export const RANGE = 20;
export const INTERVAL = 40;
export const CAMP = Object.freeze({ id: "camp", x: 450, y: 450 });

export function survivor(id: string, deaths = 0) {
  return { id, hunger: 70, thirst: 60, health: 100, warmth: 100, ...emptyInventory(), deaths, elapsed: 0 };
}

export type Survivor = ReturnType<typeof survivor>;
export type Point = { x: number; y: number };

export function near(player: Point, target: Point, radius = RANGE): boolean {
  return Math.hypot(player.x - target.x, player.y - target.y) <= radius;
}

export function bounded(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function fields(record: object, ...keys: string[]): boolean {
  return !!record && typeof record === "object" && !Array.isArray(record) &&
    Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

/** One interval of exposure, evaluated only for online players at their actual positions. */
export function live(p: Survivor, player: PlayerView, tick: number, seed: number, sheltered: boolean, lit: boolean) {
  const terrain = terrainAt(player, tick);
  const weather = weatherAt(seed, tick).kind;
  const byFire = lit && near(player, CAMP);
  const exposure = (tick % CYCLE >= DAY ? 5 : 0) + (weather === "rain" ? 6 : 0)
    + (terrain === "sea" ? 14 : terrain === "shallows" ? 3 : 0);
  const delta = byFire ? 16 : sheltered ? 8 : exposure > 0 ? -exposure : 4;
  p.warmth = Math.max(0, Math.min(100, p.warmth + delta));
  p.hunger = Math.max(0, p.hunger - 1);
  const extra = (!sheltered && weather === "heat" || terrain === "sea") ? 1 : 0;
  p.thirst = Math.max(0, p.thirst - 1 - extra);
  if (!p.hunger || !p.thirst || !p.warmth) {
    p.health = Math.max(0, p.health - 5);
  } else if (byFire) {
    p.health = Math.min(100, p.health + 5);
  }
}
