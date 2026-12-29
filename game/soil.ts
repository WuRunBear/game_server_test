import { draw } from "./environment.js";
import type { Cell } from "./habitat.js";
import { bounded } from "./survival.js";

// One unit of grass binds one unit of plant nutrient. Canopy is a cover index, outside this budget.
export type SoilSave = { nutrients: number[]; litter: number[] };
export type Soil = ReturnType<typeof createSoil>;
const CAPACITY = 200;
export function soilDiagnostics() {
  return { deposited: 0, leached: 0, decomposed: 0, absorbed: 0, wilted: 0, grazed: 0,
    burntGrass: 0, burntLitter: 0, ash: 0, fireLoss: 0, cleared: 0, raked: 0,
    rabbitWaste: 0, rabbitCarcasses: 0, preyNutrients: 0, foxWaste: 0, foxCarcasses: 0, overflow: 0,
    rabbitIntake: 0, rabbitMaintenance: 0, rabbitBirthCost: 0, rabbitDeathEnergy: 0,
    preyEnergy: 0, foxIntake: 0, foxMaintenance: 0, foxDeathEnergy: 0,
    contested: 0, rabbitDisplaced: 0, voleDisplaced: 0, voleGrazed: 0, rabbitStarved: 0, voleStarved: 0,
    voleWaste: 0, voleCarcasses: 0, voleIntake: 0, voleMaintenance: 0, voleBirthCost: 0, voleDeathEnergy: 0,
    volePreyNutrients: 0, volePreyEnergy: 0, voleFoxIntake: 0, voleOnlyKills: 0 };
}
export type SoilDiagnostics = ReturnType<typeof soilDiagnostics>;

export function createSoil(cells: Cell[], seed: number, saved?: SoilSave, stats?: SoilDiagnostics) {
  const nutrients = new Uint8Array(cells.length), litter = new Uint8Array(cells.length);
  if (saved && ![saved.nutrients, saved.litter].every(a => Array.isArray(a) && a.length === cells.length)) {
    throw new Error("Invalid ecology soil");
  }
  for (let i = 0; i < cells.length; i++) {
    const [height, , grass] = cells[i]!;
    const available = saved ? saved.nutrients[i]! : height ? 80 : 0;
    const debris = saved ? saved.litter[i]! : 0;
    const capacity = height ? CAPACITY - grass : 0;
    if (!bounded(available, 0, capacity) || !bounded(debris, 0, capacity - available)) {
      throw new Error("Invalid ecology soil cell");
    }
    nutrients[i] = available;
    litter[i] = debris;
  }

  function exchange(i: number, day: number, rain: number, drainage: number) {
    // Both flows are smaller than a whole nutrient unit per day. Use separate halves of the
    // same keyed draw for stochastic rounding, with no fractional state to lose at restart.
    const roll = draw(seed ^ 0x31ba, day, i);
    if ((roll & 0xffff) / 65536 < rain / 200 && nutrients[i]! + litter[i]! + cells[i]![2] < CAPACITY) {
      nutrients[i]! += 1;
      if (stats) stats.deposited++;
    }
    if ((roll >>> 16) / 65536 < drainage * nutrients[i]! / 12000) {
      nutrients[i]! -= 1;
      if (stats) stats.leached++;
    }
  }

  function grow(i: number, potential: number, heat: number) {
    const cell = cells[i]!;
    // Only yesterday's residue can decompose. Dry soil stalls decay, flooding reduces it.
    if (litter[i] && cell[1] >= 10) {
      const slow = cell[1] < 20 || cell[4] > 20;
      const released = Math.ceil(litter[i]! * heat / (slow ? 200 : 50));
      litter[i]! -= released;
      nutrients[i]! += released;
      if (stats) stats.decomposed += released;
    }
    if (potential < 0) {
      const wilted = Math.min(cell[2], -potential);
      cell[2] -= wilted;
      litter[i]! += wilted;
      if (stats) stats.wilted += wilted;
      return 0;
    }
    const growth = Math.min(potential, nutrients[i]!);
    nutrients[i]! -= growth;
    cell[2] += growth;
    if (stats) stats.absorbed += growth;
    return growth;
  }

  function graze(i: number, demand: number) {
    const cell = cells[i]!;
    const eaten = Math.min(cell[2], demand);
    cell[2] -= eaten;
    if (stats) stats.grazed += eaten;
    return eaten;
  }

  function deposit(i: number, amount: number) {
    // Animals may bring material to a full plot. Account for residue outside the surface reservoir.
    const room = CAPACITY - cells[i]![2] - nutrients[i]! - litter[i]!;
    litter[i]! += Math.min(room, amount);
    if (stats) stats.overflow += Math.max(0, amount - room);
  }

  function burn(i: number) {
    const fuel = cells[i]![2] + litter[i]!;
    const lost = Math.ceil(fuel / 4);
    if (stats) {
      stats.burntGrass += cells[i]![2];
      stats.burntLitter += litter[i]!;
      stats.ash += fuel - lost;
      stats.fireLoss += lost;
    }
    cells[i]![2] = litter[i] = 0;
    nutrients[i]! += fuel - lost;
  }

  return {
    exchange, grow, graze, deposit, burn,
    dryFuel: (i: number) => Math.floor(litter[i]! / 2),
    clear(i: number) {
      if (stats) stats.cleared += cells[i]![2];
      cells[i]![2] = 0;
    },
    rake(i: number) {
      if (!litter[i]) return "depleted";
      if (stats) stats.raked += litter[i]!;
      litter[i] = 0;
      return "ok";
    },
    at: (i: number) => ({ nutrients: nutrients[i]!, litter: litter[i]! }),
    save: (): SoilSave => ({ nutrients: Array.from(nutrients), litter: Array.from(litter) }),
  };
}
