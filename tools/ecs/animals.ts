import { digest, digestibleEnergy } from "../../game/consumers.js";
import { draw } from "../../game/environment.js";
import { catchChance, divideFood } from "../../game/foraging.js";
import { MAX_LITTER } from "../../game/soil.js";
import { bounded, fields } from "../../game/survival.js";
import { population, type Animal, type Backend } from "./population.js";

export type { Animal, Backend } from "./population.js";
export interface FeedingSave {
  seed: number;
  day: number;
  sites: { grass: number; litter: number; water: number; canopy: number }[];
  animals: Animal[];
}

const totals = () => ({ grazed: 0, spent: 0, kills: 0, starved: 0, overflow: 0 });
type Totals = ReturnType<typeof totals>;

export function createFeeding(input: FeedingSave, backend: Backend = "ecs") {
  const state = structuredClone(input);
  if (!fields(state, "seed", "day", "sites", "animals") || !bounded(state.seed, 0, 0xffff_ffff) ||
      !bounded(state.day, 0, Number.MAX_SAFE_INTEGER) || !Array.isArray(state.sites) ||
      !Array.isArray(state.animals)) throw new Error("Invalid feeding snapshot");
  const { seed, sites } = state;
  let day = state.day;
  for (const site of sites) {
    if (!fields(site, "grass", "litter", "water", "canopy") || !bounded(site.grass, 0, 100) ||
        !bounded(site.litter, 0, MAX_LITTER) || !bounded(site.water, 0, 100) ||
        !bounded(site.canopy, 0, 100)) throw new Error("Invalid site");
  }
  const animals = population(state.animals, sites.length, backend);
  const { bodies, grazers, prey, hunters, select } = animals;
  const byId = (a: number, b: number) => bodies[a]!.id - bodies[b]!.id;

  // Only local competitors need ordering. Never use entity allocation order
  // for a lottery, a food preference tie, or first access to prey.
  function bySite(component: unknown[]) {
    const groups = new Map<number, number[]>();
    for (const eid of select(component)) {
      const { cell, count } = bodies[eid]!;
      if (!count) continue;
      const group = groups.get(cell);
      if (group) group.push(eid);
      else groups.set(cell, [eid]);
    }
    for (const group of groups.values()) if (group.length > 1) group.sort(byId);
    return groups;
  }

  function deposit(cell: number, amount: number, stats: Totals) {
    const site = sites[cell]!;
    const put = Math.min(MAX_LITTER - site.litter, amount);
    site.litter += put;
    stats.overflow += amount - put;
  }

  function starve(eid: number, stats: Totals) {
    const a = bodies[eid]!;
    if (a.energy >= a.count) return;
    const lost = a.count - a.energy, tissue = Math.floor(a.nutrients * lost / a.count);
    stats.starved += lost;
    a.count -= lost;
    a.nutrients -= tissue;
    deposit(a.cell, tissue, stats);
  }

  function graze(stats: Totals) {
    const rations: number[] = [];
    for (const [cell, group] of bySite(grazers)) {
      let total = 0;
      const claims = group.map(eid => {
        const demand = Math.ceil(grazers[eid]! * bodies[eid]!.count);
        total += demand;
        return { eid, demand, share: demand };
      });
      const site = sites[cell]!, eaten = Math.min(total, site.grass);
      site.grass -= eaten;
      stats.grazed += eaten;
      if (eaten < total) divideFood(claims, eaten, draw(seed ^ 0x7a13, day, cell));
      for (const { eid, share } of claims) rations[eid] = share;
    }
    return rations;
  }

  // One daily bill per body. A hunter with no energy left may still pay
  // the shortfall from today's catch. All other starvation settles now.
  function metabolize(rations: number[], stats: Totals) {
    const due: number[] = [];
    for (const eid of select()) {
      const a = bodies[eid]!, { count, body } = a;
      const cost = count * body.upkeep, grass = rations[eid] ?? 0;
      const meal = digest(a, { energy: grass * 14, nutrients: grass },
        { energy: count * body.energy, nutrients: count * body.nutrients }, cost);
      deposit(a.cell, meal.waste, stats);
      stats.spent += meal.spent;
      if (hunters[eid] !== undefined) due[eid] = cost - meal.spent;
      else starve(eid, stats);
    }
    return due;
  }

  function hunt(due: number[], stats: Totals) {
    const targets = bySite(prey);
    for (const eid of Array.from(select(hunters)).sort(byId)) {
      const a = bodies[eid]!;
      if (!a.count || a.energy >= hunters[eid]!) continue;
      const { grass, water, canopy } = sites[a.cell]!;
      let best = -1, target: number | undefined, chance = 0;
      for (const other of targets.get(a.cell) ?? []) {
        const v = bodies[other]!;
        if (eid === other || !v.count || !v.energy) continue;
        const odds = catchChance(prey[other]!, v.count, grass, water, canopy);
        const expected = odds * digestibleEnergy(Math.floor(v.energy / v.count));
        if (expected > best) {
          best = expected;
          target = other;
          chance = odds;
        }
      }
      if (target !== undefined && draw(seed ^ 0x37ab, day, a.id) % 100 < chance) {
        const v = bodies[target]!;
        const energy = Math.floor(v.energy / v.count), nutrients = Math.floor(v.nutrients / v.count);
        v.count--;
        v.energy -= energy;
        v.nutrients -= nutrients;
        const meal = digest(a, { energy: digestibleEnergy(energy), nutrients }, a.body, due[eid]!, 0.5);
        deposit(a.cell, meal.waste, stats);
        stats.spent += meal.spent;
        stats.kills++;
      }
      starve(eid, stats);
    }
  }

  function step() {
    if (day === Number.MAX_SAFE_INTEGER) throw new Error("Day limit reached");
    day++;
    const stats = totals();
    const rations = graze(stats);
    const due = metabolize(rations, stats);
    hunt(due, stats);

    // Defer structural changes until no system is iterating a live query.
    const dead: number[] = [];
    for (const eid of select()) if (!bodies[eid]!.count) dead.push(eid);
    for (const eid of dead) animals.remove(eid);
    return stats;
  }

  function save(): FeedingSave {
    return structuredClone({ seed, day, sites, animals: animals.save() });
  }
  return { step, save, setDiet: animals.setDiet, runtimeId: animals.runtimeId };
}
