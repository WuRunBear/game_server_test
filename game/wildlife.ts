import type { Action, Located } from "../src/contracts.js";
import { CYCLE, rainEnd } from "./environment.js";
import { BAG_LIMITS, type Inventory } from "./items.js";
import { bounded, fields, near, type Point } from "./survival.js";

const DEPART = 100, ARRIVE = 300, RETURN = 400, HOME = 600;
const MATURE = 2, LIFESPAN = 12, POPULATION_LIMIT = 6;
const WARREN = Object.freeze({ kind: "warren", id: "warren", x: 414, y: 369, capacity: 6 });
const PATCHES = [
  { id: "patch1", x: 335, y: 342 }, { id: "patch2", x: 407, y: 329 }, { id: "patch3", x: 492, y: 340 },
].map(site => Object.freeze({ ...site, kind: "thicket" as const, capacity: 3 }));
export const WILDLIFE_SITES = Object.freeze([WARREN, ...PATCHES]);

interface Rabbit {
  serial: number;
  age: number;
  hungry: boolean;
  target: number | null;
  ate: boolean;
}

interface Habitat {
  stock: number[];
  reserve: number;
  rabbits: Rabbit[];
}

interface RabbitView extends Located {
  kind: "rabbit";
  young: boolean;
  hungry: boolean;
  activity: "rest" | "forage" | "eat" | "return";
}

export type WildlifeView = RabbitView | (typeof PATCHES[number] & { remaining: number }) |
  (typeof WARREN & { remaining: number; population: number; young: number });

function rabbit(serial: number, age: number): Rabbit {
  return { serial, age, hungry: false, target: null, ate: false };
}

function copy(state: Habitat): Habitat {
  return { stock: state.stock.slice(), reserve: state.reserve, rabbits: state.rabbits.map(r => ({ ...r })) };
}

function restore(saved: object, tick: number): Habitat {
  const state = saved as Habitat;
  if (!fields(state, "stock", "reserve", "rabbits") || !bounded(state.reserve, 0, WARREN.capacity) ||
      !Array.isArray(state.stock) || state.stock.length !== PATCHES.length ||
      !PATCHES.every((site, i) => bounded(state.stock[i]!, 0, site.capacity)) ||
      !Array.isArray(state.rabbits) || state.rabbits.length > POPULATION_LIMIT) {
    throw new Error("Invalid island habitat");
  }
  const phase = tick % CYCLE;
  const away = phase >= DEPART && phase < HOME;
  const maxSerial = 2 + Math.floor(tick / CYCLE) + Number(phase >= HOME);
  let previous = 0;
  for (const r of state.rabbits) {
    if (!fields(r, "serial", "age", "hungry", "target", "ate") ||
        !bounded(r.serial, previous + 1, maxSerial) || !bounded(r.age, 0, LIFESPAN - 1) ||
        typeof r.hungry !== "boolean" || typeof r.ate !== "boolean" ||
        (away ? r.target === null || !bounded(r.target, 0, PATCHES.length - 1) : r.target !== null) ||
        (r.ate && (!away || phase < ARRIVE))) throw new Error("Invalid island rabbit");
    previous = r.serial;
  }
  return copy(state);
}

function depart(state: Habitat, day: number) {
  // Choose routes using expected food, but do not reserve it against a player's harvest.
  const available = state.stock.slice();
  for (const r of state.rabbits) {
    let best = (day + r.serial - 1) % PATCHES.length;
    for (let i = 0; i < PATCHES.length; i++) if (available[i]! > available[best]!) best = i;
    r.target = best;
    available[best] = available[best]! - 1;
  }
}

function eat(state: Habitat) {
  for (const r of state.rabbits) {
    const patch = r.target!;
    const remaining = state.stock[patch]!;
    if (remaining > 0) {
      state.stock[patch] = remaining - 1;
      r.ate = true;
    }
  }
}

function settle(state: Habitat, day: number) {
  state.rabbits = state.rabbits.filter(r => {
    if (++r.age >= LIFESPAN) return false;
    if (!r.ate && state.reserve) { state.reserve--; r.ate = true; }
    if (!r.ate && r.hungry) return false;
    r.hungry = !r.ate;
    r.target = null;
    r.ate = false;
    return true;
  });
  const rabbits = state.rabbits;
  const surplus = state.stock.reduce((sum, n) => sum + n, 0);
  // At most one new arrival per island day. Day-derived IDs cannot be reused after a death.
  const serial = day + 3;
  if (rabbits.length < 2 && surplus >= 3) {
    rabbits.push(rabbit(serial, MATURE));
  } else if (rabbits.length < POPULATION_LIMIT && (state.reserve || surplus >= 6) &&
             rabbits.filter(r => r.age >= MATURE && !r.hungry).length >= 2) {
    if (state.reserve) state.reserve--;
    rabbits.push(rabbit(serial, 0));
  }
}

function position(r: Rabbit, phase: number, index: number): RabbitView {
  const patch = r.target === null ? WARREN : PATCHES[r.target]!;
  const travel = phase < DEPART || phase >= HOME ? 0 : phase < ARRIVE ? (phase - DEPART) / (ARRIVE - DEPART)
    : phase < RETURN ? 1 : (HOME - phase) / (HOME - RETURN);
  const angle = index * Math.PI / 3;
  return {
    kind: "rabbit", id: "r" + r.serial, young: r.age < MATURE,
    hungry: phase >= ARRIVE && phase < HOME ? !r.ate : r.hungry,
    activity: r.target === null ? "rest" : phase >= RETURN ? "return" : r.ate ? "eat" : "forage",
    x: WARREN.x + (patch.x - WARREN.x) * travel + 10 * Math.cos(angle),
    y: WARREN.y + (patch.y - WARREN.y) * travel + 10 * Math.sin(angle),
  };
}

export function createWildlife(seed: number, tick: number, saved?: object) {
  const state: Habitat = saved === undefined
    ? { reserve: 0, stock: PATCHES.map(p => p.capacity), rabbits: [rabbit(1, 3), rabbit(2, 2)] }
    : restore(saved, tick);

  // Process only decision points in (from, to]. Movement between them is derived from time.
  function advance(from: number, to: number) {
    for (let day = Math.floor(from / CYCLE); day <= Math.floor(to / CYCLE); day++) {
      const start = day * CYCLE;
      const a = from - start, b = to - start;
      if (a < DEPART && b >= DEPART) depart(state, day);
      if (a < ARRIVE && b >= ARRIVE) eat(state);
      const rain = rainEnd(seed, day) - start;
      const grows = a < rain && b >= rain;
      if (grows && rain <= HOME) regrow();
      if (a < HOME && b >= HOME) settle(state, day);
      if (grows && rain > HOME) regrow();
    }
  }

  function regrow() {
    PATCHES.forEach((site, i) => {
      state.stock[i] = Math.min(site.capacity, state.stock[i]! + 1);
    });
  }

  // A legacy world starts with a new habitat on the morning of the day it was saved.
  if (saved === undefined) advance(tick - tick % CYCLE, tick);

  function act(player: Point, { name, target }: Action, bag: Inventory) {
    if (name === "feed") {
      if (target !== WARREN.id) return "invalid_target";
      if (!near(player, WARREN)) return "too_far";
      if (!bag.berries) return "no_food";
      if (state.reserve >= WARREN.capacity) return "nest_full";
      state.reserve++;
      bag.berries--;
      return "ok";
    }
    if (name !== "gather") return undefined;
    const index = PATCHES.findIndex(p => p.id === target);
    if (index < 0) return undefined;
    if (!near(player, PATCHES[index]!)) return "too_far";
    if (!state.stock[index]) return "depleted";
    if (bag.berries >= BAG_LIMITS.berries) return "bag_full";
    state.stock[index]--;
    bag.berries++;
    return "ok";
  }

  // Each client gets its own rows. Positions are identical for all observers in one frame.
  // Keep food outside this cache because actions can change it between steps.
  let locatedAt = -1;
  let locations: RabbitView[] = [];
  function nearby(now: number, observer: Point, radius: number): WildlifeView[] {
    if (locatedAt !== now) {
      locations = state.rabbits.map((r, i) => position(r, now % CYCLE, i));
      locatedAt = now;
    }
    const entries: WildlifeView[] = [];
    if (near(observer, WARREN, radius)) {
      entries.push({ ...WARREN, remaining: state.reserve, population: state.rabbits.length,
        young: state.rabbits.filter(r => r.age < MATURE).length });
    }
    PATCHES.forEach((site, i) => {
      if (near(observer, site, radius)) entries.push({ ...site, remaining: state.stock[i]! });
    });
    for (const view of locations) {
      if (near(observer, view, radius)) entries.push({ ...view });
    }
    return entries;
  }

  return { act, advance, nearby, save: () => copy(state) };
}
