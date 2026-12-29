import assert from "node:assert/strict";
import type { EcologySave } from "../game/ecology.js";
import type { waterDiagnostics } from "../game/habitat.js";
import { CAPACITY, MAX_LITTER, type SoilDiagnostics } from "../game/soil.js";

export const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);

export function waterStores({ cells }: EcologySave) {
  let soil = 0, surface = 0;
  for (const [z, moisture, , , pond] of cells) {
    for (const n of [moisture, pond]) assert(Number.isInteger(n) && n >= 0 && n <= (z ? 100 : 0));
    soil += moisture;
    surface += pond;
  }
  return { soil, surface };
}

export function auditWater(initial: ReturnType<typeof waterStores>, saved: EcologySave,
                           water: ReturnType<typeof waterDiagnostics>, stats: SoilDiagnostics) {
  const now = waterStores(saved);
  const { rainfall, evaporated, surfaceEvaporation, infiltrated, surfaceFlow, discharged,
    seepage, surfaceOverflow, uptake } = water;
  // Inland transfers cancel. Infiltration leaves one reservoir and enters the other.
  assert.equal(now.surface, initial.surface + rainfall - surfaceEvaporation - infiltrated - discharged - surfaceOverflow);
  assert.equal(now.soil, initial.soil + infiltrated - (evaporated - surfaceEvaporation) - (seepage - surfaceOverflow) - uptake);
  assert(surfaceFlow >= discharged && evaporated >= surfaceEvaporation && seepage >= surfaceOverflow);
  assert.equal(uptake, water.grassUptake + water.treeUptake);
  // Each plot rounds the water cost of growing up to three units of grass upward.
  assert(water.grassUptake <= stats.absorbed && stats.absorbed <= 3 * water.grassUptake);
  assert(4 * (stats.litterMoved + stats.litterTrapped) <= surfaceFlow);
  assert(4 * stats.litterToSea <= discharged);
  return now;
}

export function stores({ cells, nutrients, litter, rabbitNutrients, rabbitEnergy, voles, voleNutrients, voleEnergy, foxes }: EcologySave) {
  let available = 0, debris = 0, grass = 0, empty = 0;
  for (const [i, cell] of cells.entries()) {
    const local = nutrients[i]! + litter[i]! + cell[2];
    assert(nutrients[i]! >= 0 && nutrients[i]! + cell[2] <= (cell[0] ? CAPACITY : 0));
    assert(litter[i]! >= 0 && litter[i]! <= (cell[0] ? MAX_LITTER : 0));
    assert(rabbitNutrients[i]! >= cell[3] && rabbitNutrients[i]! <= 6 * cell[3]);
    assert(rabbitEnergy[i]! >= cell[3] && rabbitEnergy[i]! <= 40 * cell[3]);
    assert(voles[i]! >= 0 && voles[i]! <= (cell[0] ? 100 : 0));
    assert(voleNutrients[i]! >= voles[i]! && voleNutrients[i]! <= 4 * voles[i]!);
    assert(voleEnergy[i]! >= voles[i]! && voleEnergy[i]! <= 24 * voles[i]!);
    if (cell[0] && !local) empty++;
    available += nutrients[i]!;
    debris += litter[i]!;
    grass += cell[2];
  }
  const rabbits = sum(rabbitNutrients), rodents = sum(voleNutrients), predators = sum(foxes.map(f => f.nutrients));
  return { available, debris, grass, empty, rabbits, rodents, predators,
    rabbitEnergy: sum(rabbitEnergy), voleEnergy: sum(voleEnergy), foxEnergy: sum(foxes.map(f => f.energy)),
    total: available + debris + grass + rabbits + rodents + predators };
}

// Audit each pool independently so an accidental transfer cannot hide behind a balanced island total.
export function audit(initial: ReturnType<typeof stores>, saved: EcologySave, stats: SoilDiagnostics) {
  const now = stores(saved);
  const { deposited, leached, decomposed, absorbed, wilted, grazed, gathered, burntGrass, burntLitter,
    ash, fireLoss, cleared, raked, overflow, litterMoved, litterArrived, litterToSea,
    rabbitWaste, rabbitCarcasses, preyNutrients, foxWaste, foxCarcasses,
    rabbitIntake, rabbitMaintenance, rabbitBirthCost, rabbitDeathEnergy, preyEnergy,
    voleGrazed, voleWaste, voleCarcasses, volePreyNutrients, volePreyEnergy, voleFoxIntake,
    voleIntake, voleMaintenance, voleBirthCost, voleDeathEnergy,
    foxIntake, foxMaintenance, foxDeathEnergy } = stats;
  assert.equal(now.grass, initial.grass + absorbed - wilted - grazed - burntGrass - cleared - gathered);
  const residues = rabbitWaste + rabbitCarcasses + voleWaste + voleCarcasses + foxWaste + foxCarcasses;
  assert.equal(litterMoved, litterArrived + litterToSea);
  assert.equal(now.debris, initial.debris + wilted + residues + stats.returned - overflow - decomposed - burntLitter - raked
    - litterMoved + litterArrived);
  assert.equal(now.available, initial.available + deposited - leached + decomposed - absorbed + ash);
  const rabbitGrazed = grazed - voleGrazed;
  assert.equal(now.rabbits, initial.rabbits + rabbitGrazed - rabbitWaste - rabbitCarcasses - (preyNutrients - volePreyNutrients));
  assert.equal(now.rodents, initial.rodents + voleGrazed - voleWaste - voleCarcasses - volePreyNutrients);
  assert.equal(now.predators, initial.predators + preyNutrients - foxWaste - foxCarcasses);
  assert.equal(ash + fireLoss, burntGrass + burntLitter + stats.burntStructures);
  const fromCamp = stats.returned + stats.burntStructures;
  assert.equal(now.total, initial.total + deposited - leached - fireLoss - cleared - gathered - raked - overflow - litterToSea + fromCamp);
  assert(rabbitIntake <= 14 * rabbitGrazed && voleIntake <= 14 * voleGrazed);
  assert(voleFoxIntake * 10 <= 7 * volePreyEnergy);
  assert((foxIntake - voleFoxIntake) * 10 <= 7 * (preyEnergy - volePreyEnergy));
  assert.equal(now.rabbitEnergy, initial.rabbitEnergy + rabbitIntake - rabbitMaintenance -
    rabbitBirthCost - rabbitDeathEnergy - (preyEnergy - volePreyEnergy));
  assert.equal(now.voleEnergy, initial.voleEnergy + voleIntake - voleMaintenance -
    voleBirthCost - voleDeathEnergy - volePreyEnergy);
  assert.equal(now.foxEnergy, initial.foxEnergy + foxIntake - foxMaintenance - foxDeathEnergy);
  return now;
}
