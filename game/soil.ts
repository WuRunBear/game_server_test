import { draw } from "./environment.js";
import type { Cell, Terrain } from "./habitat.js";
import { bounded } from "./survival.js";

// One unit of grass binds one unit of plant nutrient. Canopy is a cover index, outside this budget.
export type SoilSave = { nutrients: number[]; litter: number[] };
export type Soil = ReturnType<typeof createSoil>;
// Grass and soluble nutrients share root-zone capacity. Surface litter can
// accumulate independently, including on saturated soil.
export const CAPACITY = 200;
export const MAX_LITTER = 0xffff_ffff;
const MAX_CARRY = 50;
export function soilDiagnostics() {
  return { deposited: 0, leached: 0, decomposed: 0, absorbed: 0, wilted: 0, grazed: 0,
    burntGrass: 0, burntLitter: 0, ash: 0, fireLoss: 0, cleared: 0, gathered: 0, raked: 0,
    rabbitWaste: 0, rabbitCarcasses: 0, preyNutrients: 0, foxWaste: 0, foxCarcasses: 0, overflow: 0,
    litterMoved: 0, litterArrived: 0, litterToSea: 0, litterTrapped: 0, ashLost: 0,
    rabbitIntake: 0, rabbitMaintenance: 0, rabbitBirthCost: 0, rabbitDeathEnergy: 0,
    preyEnergy: 0, foxIntake: 0, foxMaintenance: 0, foxDeathEnergy: 0,
    contested: 0, rabbitDisplaced: 0, voleDisplaced: 0, voleGrazed: 0, rabbitStarved: 0, voleStarved: 0,
    voleWaste: 0, voleCarcasses: 0, voleIntake: 0, voleMaintenance: 0, voleBirthCost: 0, voleDeathEnergy: 0,
    volePreyNutrients: 0, volePreyEnergy: 0, voleFoxIntake: 0, voleOnlyKills: 0, returned: 0, burntStructures: 0 };
}
export type SoilDiagnostics = ReturnType<typeof soilDiagnostics>;

export function createSoil(cells: Cell[], seed: number, saved?: SoilSave, stats?: SoilDiagnostics,
                           { transportLitter = true, legacy = false } = {}) {
  const nutrients = new Uint8Array(cells.length), litter = new Uint32Array(cells.length);
  if (saved && ![saved.nutrients, saved.litter].every(a => Array.isArray(a) && a.length === cells.length)) {
    throw new Error("Invalid ecology soil");
  }
  for (let i = 0; i < cells.length; i++) {
    const [height, , grass] = cells[i]!;
    const available = saved ? saved.nutrients[i]! : height ? 80 : 0;
    const debris = saved ? saved.litter[i]! : 0;
    const capacity = height ? CAPACITY - grass : 0;
    const limit = legacy ? capacity - available : height ? MAX_LITTER : 0;
    if (!bounded(available, 0, capacity) || !bounded(debris, 0, limit)) {
      throw new Error("Invalid ecology soil cell");
    }
    nutrients[i] = available;
    litter[i] = debris;
  }

  function deposit(i: number, amount: number) {
    const accepted = Math.min(amount, MAX_LITTER - litter[i]!);
    litter[i]! += accepted;
    if (stats) stats.overflow += amount - accepted;
  }

  // Record each outlet once. Incoming material is not available for a second
  // downstream step or for decomposition until tomorrow.
  const outgoing = new Uint8Array(cells.length), incoming = new Uint16Array(cells.length);
  let litterMoved = 0, litterToSea = 0;
  function beginRunoff() {
    outgoing.fill(0);
    incoming.fill(0);
    litterMoved = litterToSea = 0;
  }
  function route({ i, drain }: Terrain, amount: number) {
    outgoing[i] = amount;
    litterMoved += amount;
    if (cells[drain]![0]) incoming[drain]! += amount;
    else litterToSea += amount;
  }
  function wash(site: Terrain, flow: number, day: number, filter: boolean) {
    if (!transportLitter || flow < 4 || !litter[site.i]) return;
    const movable = Math.min(litter[site.i]!, Math.floor(flow / 4), MAX_CARRY);
    // Living stems retain a share even at the same discharge. Round separately
    // for each plot and day so even a one-unit pulse can be trapped.
    const grass = cells[site.i]![2];
    const trapped = filter && grass ? Math.floor((movable * grass + draw(seed ^ 0x262f, day, site.i) % 160) / 160) : 0;
    const amount = movable - trapped;
    litter[site.i]! -= amount;
    route(site, amount);
    if (stats) {
      stats.litterTrapped += trapped;
      stats.litterMoved += amount;
      if (!cells[site.drain]![0]) stats.litterToSea += amount;
    }
  }
  function settle(i: number) {
    if (!incoming[i]) return;
    deposit(i, incoming[i]!);
    if (stats) stats.litterArrived += incoming[i]!;
  }
  function restoreRunoff(land: readonly Terrain[], history: number[]) {
    // The saved stocks already include the transfer. Rebuild observations only.
    if (!Array.isArray(history) || history.length !== cells.length) throw new Error("Invalid ecology litter runoff");
    for (let i = 0; i < cells.length; i++) {
      if (!bounded(history[i]!, 0, cells[i]![0] ? MAX_CARRY : 0)) throw new Error("Invalid ecology litter runoff");
    }
    for (const site of land) {
      const n = history[site.i]!;
      if (n && site.i === site.drain) throw new Error("Invalid ecology litter outlet");
      if (n) route(site, n);
    }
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
      const room = CAPACITY - nutrients[i]! - cell[2];
      const released = Math.min(room, Math.ceil(litter[i]! * heat / (slow ? 200 : 50)));
      litter[i]! -= released;
      nutrients[i]! += released;
      if (stats) stats.decomposed += released;
    }
    if (potential < 0) {
      const wilted = Math.min(cell[2], -potential);
      cell[2] -= wilted;
      deposit(i, wilted);
      if (stats) stats.wilted += wilted;
      return 0;
    }
    const growth = Math.min(potential, nutrients[i]!);
    nutrients[i]! -= growth;
    cell[2] += growth;
    if (stats) stats.absorbed += growth;
    return growth;
  }

  // All live plant withdrawals share one stock. Herds can split a short
  // ration, while gathering a meal requires a complete portion.
  function withdraw(i: number, demand: number, use: "grazed" | "cleared" | "gathered") {
    if (!Number.isSafeInteger(demand) || demand < 0) throw new Error("Invalid plant demand");
    const cell = cells[i]!;
    if (use === "gathered" && cell[2] < demand) return 0;
    const taken = Math.min(cell[2], demand);
    cell[2] -= taken;
    if (stats) stats[use] += taken;
    return taken;
  }

  function burn(i: number, structures = 0) {
    const fuel = cells[i]![2] + litter[i]! + structures;
    const residue = fuel - Math.ceil(fuel / 4);
    const retained = Math.min(CAPACITY - nutrients[i]!, residue);
    if (stats) {
      stats.burntGrass += cells[i]![2];
      stats.burntLitter += litter[i]!;
      stats.burntStructures += structures;
      stats.ash += retained;
      stats.ashLost += residue - retained;
      stats.fireLoss += fuel - retained;
    }
    cells[i]![2] = litter[i] = 0;
    nutrients[i]! += retained;
  }

  return {
    exchange, grow, deposit, burn, beginRunoff, wash, settle, restoreRunoff,
    graze: (i: number, demand: number) => withdraw(i, demand, "grazed"),
    gather: (i: number, amount: number) => withdraw(i, amount, "gathered"),
    runoff: () => ({ litterMoved, litterToSea }),
    litterAt: (i: number) => litter[i]!,
    recycle(i: number, amount: number) {
      if (!cells[i]?.[0] || !bounded(amount, 1, MAX_LITTER)) throw new Error("Invalid returned material");
      deposit(i, amount);
      if (stats) stats.returned += amount;
    },
    flowAt: (i: number) => ({ litterIn: incoming[i]!, litterOut: outgoing[i]! }),
    dryFuel: (i: number) => Math.floor(litter[i]! / 2),
    clear(i: number) {
      withdraw(i, cells[i]![2], "cleared");
    },
    rake(i: number) {
      if (!litter[i]) return "depleted";
      if (stats) stats.raked += litter[i]!;
      litter[i] = 0;
      return "ok";
    },
    at: (i: number) => ({ nutrients: nutrients[i]!, litter: litter[i]! }),
    save: () => ({ nutrients: Array.from(nutrients), litter: Array.from(litter), litterOut: Array.from(outgoing) }),
  };
}
