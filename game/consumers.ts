import type { Cell } from "./habitat.js";
import type { Soil, SoilDiagnostics } from "./soil.js";
import { bounded } from "./survival.js";

export type HerdSave = { rabbitNutrients: number[]; rabbitEnergy: number[] };
export type Consumers = ReturnType<typeof createConsumers>;
type Body = { nutrients: number; energy: number };

const RABBIT_CAPACITY = 6;
const RABBIT_ENERGY = 40;
const RABBIT_UPKEEP = 10;
const BIRTH_COST = 8;
export const FOX_CAPACITY = 12;
export const FOUNDER_NUTRIENTS = 8;

// Both herds and individual hunters can meet today's costs from today's meal.
// Unabsorbed nutrients stay at the feeding site. Unused energy cannot become soil fertility.
function digest(body: Body, meal: Body, capacity: Body, cost: number, nutrientFraction = 1) {
  const gain = Math.min(meal.energy, capacity.energy + cost - body.energy);
  const spent = Math.min(cost, body.energy + gain);
  const kept = Math.min(capacity.nutrients - body.nutrients, Math.floor(meal.nutrients * nutrientFraction));
  body.energy += gain - spent;
  body.nutrients += kept;
  return { gain, spent, waste: meal.nutrients - kept };
}

// A moving or dying subgroup takes its share once. Integer remainders stay with the source.
function share(stock: number, count: number, leaving: number) {
  return Math.floor(stock * leaving / count);
}

export function createConsumers(cells: Cell[], soil: Soil, saved?: HerdSave, stats?: SoilDiagnostics) {
  const size = cells.length;
  const tissue = new Uint16Array(size), energy = new Uint16Array(size);
  if (saved && ![saved.rabbitNutrients, saved.rabbitEnergy].every(a => Array.isArray(a) && a.length === size)) {
    throw new Error("Invalid ecology rabbit reserves");
  }
  for (let i = 0; i < size; i++) {
    const count = cells[i]![3];
    const body = saved ? saved.rabbitNutrients[i]! : 4 * count;
    const reserve = saved ? saved.rabbitEnergy[i]! : 30 * count;
    if (!bounded(body, count, RABBIT_CAPACITY * count) || !bounded(reserve, count, RABBIT_ENERGY * count)) {
      throw new Error("Invalid ecology rabbit reserves");
    }
    tissue[i] = body;
    energy[i] = reserve;
  }

  function feed(i: number) {
    const count = cells[i]![3];
    if (!count) return;
    const eaten = soil.graze(i, count);
    const herd = { nutrients: tissue[i]!, energy: energy[i]! };
    const { gain, spent, waste } = digest(herd, { nutrients: eaten, energy: 14 * eaten },
      { nutrients: RABBIT_CAPACITY * count, energy: RABBIT_ENERGY * count }, RABBIT_UPKEEP * count);
    tissue[i] = herd.nutrients;
    energy[i] = herd.energy;
    soil.deposit(i, waste);
    if (stats) {
      stats.rabbitWaste += waste;
      stats.rabbitIntake += gain;
      stats.rabbitMaintenance += spent;
    }
  }

  function remove(i: number, n: number): Body {
    const count = cells[i]![3];
    if (n > count) throw new Error("Missing prey");
    const nutrients = share(tissue[i]!, count, n);
    // When a herd is starving, leave at least one energy unit for each remaining animal.
    const reserve = Math.min(share(energy[i]!, count, n), energy[i]! - (count - n));
    tissue[i]! -= nutrients;
    energy[i]! -= reserve;
    cells[i]![3] -= n;
    return { nutrients, energy: reserve };
  }

  function mortality(i: number, exposed: number) {
    const count = cells[i]![3];
    const lost = Math.min(count, Math.max(exposed, count - energy[i]!));
    if (!lost) return 0;
    const bodies = remove(i, lost);
    soil.deposit(i, bodies.nutrients);
    if (stats) {
      stats.rabbitCarcasses += bodies.nutrients;
      stats.rabbitDeathEnergy += bodies.energy;
    }
    return lost;
  }

  function breed(i: number) {
    const count = cells[i]![3];
    // A newborn shares the herd's existing reserves. Reproduction also dissipates energy.
    if (count < 2 || count >= 100 || tissue[i]! < 2 * (count + 1) ||
        energy[i]! < BIRTH_COST + 12 * (count + 1)) return false;
    energy[i]! -= BIRTH_COST;
    cells[i]![3]++;
    if (stats) stats.rabbitBirthCost += BIRTH_COST;
    return true;
  }

  const numbers = new Int16Array(size), bodies = new Int16Array(size), reserves = new Int16Array(size);
  function migrate(i: number, to: number, requested: number) {
    const count = cells[i]![3];
    const n = Math.min(count, requested, 100 - cells[to]![3] - numbers[to]!);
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
    cells[i]![3] += numbers[i]!;
    tissue[i]! += bodies[i]!;
    energy[i]! += reserves[i]!;
    numbers[i] = bodies[i] = reserves[i] = 0;
  }

  function feedFox(i: number, fox: Body, cost: number, caught: boolean) {
    const prey = caught ? remove(i, 1) : { nutrients: 0, energy: 0 };
    const { gain, spent, waste } = digest(fox, { nutrients: prey.nutrients, energy: Math.floor(prey.energy * 7 / 10) },
      { nutrients: FOX_CAPACITY, energy: 100 }, cost, 0.5);
    soil.deposit(i, waste);
    if (stats) {
      stats.preyNutrients += prey.nutrients;
      stats.foxWaste += waste;
      stats.preyEnergy += prey.energy;
      stats.foxIntake += gain;
      stats.foxMaintenance += spent;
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
    feed, mortality, breed, migrate, settle, feedFox, foxDeath,
    at: (i: number) => ({ rabbitNutrients: tissue[i]!, rabbitEnergy: energy[i]! }),
    save: (): HerdSave => ({ rabbitNutrients: Array.from(tissue), rabbitEnergy: Array.from(energy) }),
  };
}
