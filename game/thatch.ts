import { GREENS } from "./foraging.js";
import { bounded, fields } from "./survival.js";

export const STAMINA = 3;
export const ROOF = 30;
const CARRY = 100, PILE = 200;
type Recycle = (i: number, amount: number) => void;

interface Site {
  cell: number;
  cutGrass: number;
  thatch: number;
}

interface Worker {
  playerId: string;
  carrying: number;
  stamina: number;
  restDay: number | null;
}

export interface CampSave {
  sites: Site[];
  workers: Worker[];
}

export function restedEnergy(energy: number, sheltered: boolean) {
  return sheltered ? STAMINA : Math.min(STAMINA, energy + 1);
}

export function fedEnergy(energy: number) {
  return Math.min(STAMINA, energy + 2);
}

// A unit belongs to exactly one place: ground pile, meal, carrier, roof or the ecology.
export function createCamp() {
  const sites = new Map<number, Site>();
  const workers = new Map<string, Worker>();
  const meals = new Set<number>();

  function restoreGreens(saved: number[], usable: (i: number) => boolean) {
    if (!Array.isArray(saved) || new Set(saved).size !== saved.length) throw new Error("Invalid greens");
    for (const i of saved) {
      if (!Number.isSafeInteger(i) || i < 0 || meals.has(i) || !usable(i)) throw new Error("Invalid greens site");
    }
    for (const i of saved) meals.add(i);
  }

  function restore(saved: CampSave, playerIds: readonly string[], day: number, usable: (i: number) => boolean) {
    const known = new Set(playerIds);
    if (!fields(saved, "sites", "workers") || !Array.isArray(saved.sites) || !Array.isArray(saved.workers) ||
        saved.workers.length > known.size) throw new Error("Invalid camp");
    for (const s of saved.sites) {
      if (!fields(s, "cell", "cutGrass", "thatch") || sites.has(s.cell) || !usable(s.cell) ||
          !bounded(s.cutGrass, 0, PILE) || !bounded(s.thatch, 0, ROOF) || !(s.cutGrass || s.thatch)) {
        throw new Error("Invalid camp site");
      }
      sites.set(s.cell, { ...s });
    }
    for (const w of saved.workers) {
      if (!fields(w, "playerId", "carrying", "stamina", "restDay") || !known.has(w.playerId) ||
          workers.has(w.playerId) || !bounded(w.carrying, 0, CARRY) || !bounded(w.stamina, 0, STAMINA) ||
          (w.restDay !== null && !bounded(w.restDay, 0, day))) throw new Error("Invalid camp worker");
      workers.set(w.playerId, { ...w });
    }
  }

  function worker(playerId: string): Worker {
    return workers.get(playerId) ?? { playerId, carrying: 0, stamina: STAMINA, restDay: null };
  }
  const thatch = (i: number) => sites.get(i)?.thatch ?? 0;
  const pile = (i: number) => sites.get(i)?.cutGrass ?? 0;
  const fits = (i: number, amount: number) => pile(i) + amount <= PILE;

  function add(cell: number, amount: number) {
    const s = sites.get(cell);
    if (s) s.cutGrass += amount;
    else sites.set(cell, { cell, cutGrass: amount, thatch: 0 });
  }

  // The caller checks the work site and performs the same ecology action for both actors.
  function harvest(i: number, amount: number, cut: () => string, playerId?: string) {
    const w = playerId === undefined ? undefined : worker(playerId);
    if (w && !w.stamina) return "exhausted";
    if (!fits(i, amount)) return "pile_full";
    const result = cut();
    if (result !== "ok") return result;
    add(i, amount);
    if (w) {
      w.stamina--;
      workers.set(w.playerId, w);
    }
    return "ok";
  }

  function build(i: number) {
    const s = sites.get(i);
    if (s?.thatch) return "already_built";
    if (!s || s.cutGrass < ROOF) return "not_enough_grass";
    s.cutGrass -= ROOF;
    s.thatch = ROOF;
    return "ok";
  }

  function forage(i: number, playerId: string, gather: () => string) {
    const w = worker(playerId);
    if (!w.stamina) return "exhausted";
    if (meals.has(i)) return "food_waiting";
    const result = gather();
    if (result !== "ok") return result;
    meals.add(i);
    w.stamina--;
    workers.set(playerId, w);
    return "ok";
  }

  // Players and residents consume the same serving. Only energy stays with the eater.
  function consume(i: number, recycle: Recycle) {
    if (!meals.delete(i)) return false;
    recycle(i, GREENS);
    return true;
  }

  function eat(i: number, playerId: string, recycle: Recycle) {
    const w = worker(playerId);
    if (w.stamina === STAMINA) return "not_tired";
    if (!consume(i, recycle)) return "depleted";
    w.stamina = fedEnergy(w.stamina);
    workers.set(playerId, w);
    return "ok";
  }

  function act(day: number, playerId: string, i: number, name: string) {
    const w = worker(playerId);
    switch (name) {
      case "build": return build(i);
      case "take": {
        const s = sites.get(i);
        if (!s?.cutGrass) return "depleted";
        const n = Math.min(s.cutGrass, CARRY - w.carrying);
        if (!n) return "bag_full";
        w.carrying += n;
        s.cutGrass -= n;
        if (!s.cutGrass && !s.thatch) sites.delete(i);
        break;
      }
      case "drop":
        if (!w.carrying) return "empty_hands";
        if (!fits(i, w.carrying)) return "pile_full";
        add(i, w.carrying);
        w.carrying = 0;
        break;
      case "rest":
        if (w.restDay === day) return "already_rested";
        if (w.stamina === STAMINA) return "not_tired";
        w.stamina = restedEnergy(w.stamina, !!thatch(i));
        w.restDay = day;
        break;
      default: return "invalid_action";
    }
    workers.set(playerId, w);
    return "ok";
  }

  return {
    restore, harvest, fits, build, act, thatch, forage, consume, eat, restoreGreens,
    greens: (i: number) => meals.has(i) ? 1 : 0,
    saveGreens: () => [...meals].sort((a, b) => a - b),
    at: (i: number) => ({ cutGrass: pile(i), thatch: thatch(i) }),
    personal(playerId: string, day: number) {
      const { carrying, stamina, restDay } = worker(playerId);
      return { carrying, stamina, rested: restDay === day };
    },
    // Uneaten greens, loose grass and one unit per roof join the next day's litter.
    beforeDawn(recycle: Recycle) {
      for (const i of meals) consume(i, recycle);
      for (const s of sites.values()) {
        recycle(s.cell, s.cutGrass + (s.thatch ? 1 : 0));
        s.cutGrass = 0;
        if (s.thatch) s.thatch--;
        if (!s.thatch) sites.delete(s.cell);
      }
    },
    afterDawn(burning: (i: number) => boolean) {
      // Fire already consumed the remaining thatch and returned ash in the soil budget.
      for (const i of sites.keys()) if (burning(i)) sites.delete(i);
    },
    save: (): CampSave => ({
      sites: Array.from(sites.values(), s => ({ ...s })),
      workers: Array.from(workers.values(), w => ({ ...w })),
    }),
  };
}
