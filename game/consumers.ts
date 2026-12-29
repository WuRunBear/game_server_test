import type { Cell } from "./habitat.js";
import { draw } from "./environment.js";
import { grazing } from "./foraging.js";
import type { Soil, SoilDiagnostics } from "./soil.js";
import { bounded } from "./survival.js";

export type HerdSave = { rabbitNutrients: number[]; rabbitEnergy: number[] };
export type VoleSave = { voles: number[]; voleNutrients: number[]; voleEnergy: number[] };
export type Prey = typeof rabbit.kind | typeof vole.kind;
export type Consumers = ReturnType<typeof createConsumers>;
type Body = { nutrients: number; energy: number };

const rabbit = {
  kind: "rabbit", nutrients: 6, energy: 40, upkeep: 10, birthCost: 8, nursery: 12,
  grassRation: 1, preyWeight: 1, catchBase: 14, catchPerAnimal: 13, grassDivisor: 6,
  risk: 3, crowding: 5, grass: 36, moisture: 25, birthDenominator: 4, seedOffset: 0,
} as const;
const vole = {
  kind: "vole", nutrients: 4, energy: 24, upkeep: 5, birthCost: 5, nursery: 7,
  grassRation: 0.5, preyWeight: 0.5, catchBase: 18, catchPerAnimal: 10, grassDivisor: 4,
  risk: 4, crowding: 3, grass: 40, moisture: 30, birthDenominator: 3, seedOffset: 0x8be1,
} as const;
export const FOX_CAPACITY = 12;
export const FOUNDER_NUTRIENTS = 8;
export const digestibleEnergy = (energy: number) => Math.floor(energy * 7 / 10);

// Both herds and individual hunters can meet today's costs from today's meal.
// Unabsorbed nutrients stay at the feeding site. Unused energy cannot become soil fertility.
function digest(body: Body, meal: Body, capacity: Body, cost: number, nutrientFraction = 1) {
  const gain = Math.min(meal.energy, capacity.energy + cost - body.energy);
  const spent = Math.min(cost, body.energy + gain);
  const kept = Math.min(capacity.nutrients - body.nutrients, Math.floor(meal.nutrients * nutrientFraction));
  body.energy += gain - spent;
  body.nutrients += kept;
  return { gain, spent, waste: meal.nutrients - kept, due: cost - spent };
}

// Pay upkeep once. An omnivore can carry just the unpaid part into a hunt.
export function plantMeal(body: Body, perHead: Body & { upkeep: number }, count: number, grass: number) {
  return digest(body, { nutrients: grass, energy: grass * 14 },
    { nutrients: perHead.nutrients * count, energy: perHead.energy * count }, perHead.upkeep * count);
}

export function preyMeal(body: Body, capacity: Body, prey: Body, due: number) {
  return digest(body, { nutrients: prey.nutrients, energy: digestibleEnergy(prey.energy) }, capacity, due, 0.5);
}

// A moving or dying subgroup takes its share once. Integer remainders stay with the source.
function share(stock: number, count: number, leaving: number) {
  return Math.floor(stock * leaving / count);
}

// Only new islands receive founders. A missing layer on a pre-v7 island means no voles.
export function voleFounders(cells: Cell[], seed: number): VoleSave {
  const voles = cells.map(([height, moisture, grass], i) => {
    const roll = draw(seed ^ 0x5f71, 0, i);
    return height && moisture >= 30 && grass >= 35 && roll % 4 === 0 ? 3 + (roll >>> 8) % 6 : 0;
  });
  return { voles, voleNutrients: voles.map(n => 3 * n), voleEnergy: voles.map(n => 18 * n) };
}

function createHerd(cells: Cell[], soil: Soil, traits: typeof rabbit | typeof vole,
                    counts: Uint8Array | undefined, saved: { nutrients: number[]; energy: number[] } | undefined,
                    stats?: SoilDiagnostics) {
  const size = cells.length;
  const { kind } = traits;
  // Rabbits already occupy a column of the terrain. Voles have their own population layer.
  const countAt = (i: number) => counts ? counts[i]! : cells[i]![3];
  function change(i: number, delta: number) {
    if (counts) counts[i]! += delta;
    else cells[i]![3] += delta;
  }
  const tissue = new Uint16Array(size), energy = new Uint16Array(size);
  if (saved && ![saved.nutrients, saved.energy].every(a => Array.isArray(a) && a.length === size)) {
    throw new Error(`Invalid ecology ${kind} reserves`);
  }
  for (let i = 0; i < size; i++) {
    const count = countAt(i);
    const body = saved ? saved.nutrients[i]! : 4 * count;
    const reserve = saved ? saved.energy[i]! : 30 * count;
    if (!bounded(body, count, traits.nutrients * count) || !bounded(reserve, count, traits.energy * count)) {
      throw new Error(`Invalid ecology ${kind} reserves`);
    }
    tissue[i] = body;
    energy[i] = reserve;
  }

  function receive(i: number, eaten: number, displaced: number) {
    const count = countAt(i);
    if (!count) return;
    const herd = { nutrients: tissue[i]!, energy: energy[i]! };
    const { gain, spent, waste } = plantMeal(herd, traits, count, eaten);
    tissue[i] = herd.nutrients;
    energy[i] = herd.energy;
    soil.deposit(i, waste);
    if (stats) {
      stats[`${kind}Displaced`] += displaced;
      if (kind === "vole") stats.voleGrazed += eaten;
      stats[`${kind}Waste`] += waste;
      stats[`${kind}Intake`] += gain;
      stats[`${kind}Maintenance`] += spent;
    }
  }

  function remove(i: number, n: number): Body {
    const count = countAt(i);
    if (n > count) throw new Error("Missing prey");
    const nutrients = share(tissue[i]!, count, n);
    // When a herd is starving, leave at least one energy unit for each remaining animal.
    const reserve = Math.min(share(energy[i]!, count, n), energy[i]! - (count - n));
    tissue[i]! -= nutrients;
    energy[i]! -= reserve;
    change(i, -n);
    return { nutrients, energy: reserve };
  }

  function mortality(i: number, exposed: number) {
    const count = countAt(i);
    // Attribute the minimum unavoidable loss to energy deficit first, then
    // count only the additional deaths from exposure and ordinary mortality.
    const starved = Math.max(0, count - energy[i]!);
    const lost = Math.min(count, Math.max(exposed, starved));
    if (!lost) return 0;
    const bodies = remove(i, lost);
    soil.deposit(i, bodies.nutrients);
    if (stats) {
      stats[`${kind}Starved`] += starved;
      stats[`${kind}Carcasses`] += bodies.nutrients;
      stats[`${kind}DeathEnergy`] += bodies.energy;
    }
    return lost;
  }

  function breed(i: number) {
    const count = countAt(i);
    // A newborn shares the herd's existing reserves. Reproduction also dissipates energy.
    if (count < 2 || count >= 100 || tissue[i]! < 2 * (count + 1) ||
        energy[i]! < traits.birthCost + traits.nursery * (count + 1)) return false;
    energy[i]! -= traits.birthCost;
    change(i, 1);
    if (stats) stats[`${kind}BirthCost`] += traits.birthCost;
    return true;
  }

  const numbers = new Int16Array(size), bodies = new Int16Array(size), reserves = new Int16Array(size);
  function migrate(i: number, to: number, requested: number) {
    const count = countAt(i);
    const n = Math.min(count, requested, 100 - countAt(to) - numbers[to]!);
    if (!n) return 0;
    const food = share(tissue[i]!, count, n), reserve = share(energy[i]!, count, n);
    numbers[i]! -= n;
    bodies[i]! -= food;
    reserves[i]! -= reserve;
    numbers[to]! += n;
    bodies[to]! += food;
    reserves[to]! += reserve;
    return n;
  }

  function settle(i: number) {
    change(i, numbers[i]!);
    tissue[i]! += bodies[i]!;
    energy[i]! += reserves[i]!;
    numbers[i] = bodies[i] = reserves[i] = 0;
  }

  const grazer = { ration: traits.grassRation, countAt, receive };
  const prey = { traits, countAt, remove,
    mealEnergy: (i: number) => countAt(i) ? digestibleEnergy(Math.floor(energy[i]! / countAt(i))) : 0 };
  return { traits, countAt, grazer, prey, mortality, breed, migrate, settle, energy, tissue };
}

export function createConsumers(cells: Cell[], soil: Soil, saved?: HerdSave, stats?: SoilDiagnostics,
                                rodents?: VoleSave) {
  const counts = new Uint8Array(cells.length);
  if (rodents) {
    if (!Array.isArray(rodents.voles) || rodents.voles.length !== cells.length) throw new Error("Invalid ecology voles");
    for (let i = 0; i < cells.length; i++) {
      const n = rodents.voles[i]!;
      if (!bounded(n, 0, cells[i]![0] ? 100 : 0)) throw new Error("Invalid ecology vole count");
      counts[i] = n;
    }
  }
  const rabbits = createHerd(cells, soil, rabbit, undefined,
    saved && { nutrients: saved.rabbitNutrients, energy: saved.rabbitEnergy }, stats);
  const voles = createHerd(cells, soil, vole, counts,
    rodents && { nutrients: rodents.voleNutrients, energy: rodents.voleEnergy }, stats);

  const herds = [rabbits, voles] as const;
  const sources = [rabbits.prey, voles.prey] as const;
  const feed = grazing([rabbits.grazer, voles.grazer], soil.graze, stats && (() => stats.contested++));

  function feedFox(i: number, fox: Body, cost: number, caught?: Prey) {
    const prey = caught ? sources.find(source => source.traits.kind === caught)!.remove(i, 1) : { nutrients: 0, energy: 0 };
    const { gain, spent, waste } = preyMeal(fox, { nutrients: FOX_CAPACITY, energy: 100 }, prey, cost);
    soil.deposit(i, waste);
    if (stats) {
      stats.preyNutrients += prey.nutrients;
      stats.foxWaste += waste;
      stats.preyEnergy += prey.energy;
      stats.foxIntake += gain;
      stats.foxMaintenance += spent;
      if (caught === "vole") {
        stats.volePreyNutrients += prey.nutrients;
        stats.volePreyEnergy += prey.energy;
        stats.voleFoxIntake += gain;
        if (!rabbits.countAt(i)) stats.voleOnlyKills++;
      }
    }
  }

  function foxDeath(i: number, fox: Body) {
    soil.deposit(i, fox.nutrients);
    if (stats) {
      stats.foxCarcasses += fox.nutrients;
      stats.foxDeathEnergy += fox.energy;
    }
  }

  return {
    feed, rabbits, voles, herds, sources, feedFox, foxDeath,
    at: (i: number) => ({ rabbitNutrients: rabbits.tissue[i]!, rabbitEnergy: rabbits.energy[i]!,
      voles: counts[i]!, voleNutrients: voles.tissue[i]!, voleEnergy: voles.energy[i]! }),
    save: (): HerdSave & VoleSave => ({ rabbitNutrients: Array.from(rabbits.tissue), rabbitEnergy: Array.from(rabbits.energy),
      voles: Array.from(counts), voleNutrients: Array.from(voles.tissue), voleEnergy: Array.from(voles.energy) }),
  };
}
