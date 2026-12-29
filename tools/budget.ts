import assert from "node:assert/strict";
import type { EcologySave } from "../game/ecology.js";
import { CAPACITY, MAX_LITTER, type SoilDiagnostics } from "../game/soil.js";

export const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);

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
  const { deposited, leached, decomposed, absorbed, wilted, grazed, burntGrass, burntLitter,
    ash, fireLoss, cleared, raked, overflow, litterMoved, litterArrived, litterToSea,
    rabbitWaste, rabbitCarcasses, preyNutrients, foxWaste, foxCarcasses,
    rabbitIntake, rabbitMaintenance, rabbitBirthCost, rabbitDeathEnergy, preyEnergy,
    voleGrazed, voleWaste, voleCarcasses, volePreyNutrients, volePreyEnergy, voleFoxIntake,
    voleIntake, voleMaintenance, voleBirthCost, voleDeathEnergy,
    foxIntake, foxMaintenance, foxDeathEnergy } = stats;
  assert.equal(now.grass, initial.grass + absorbed - wilted - grazed - burntGrass - cleared);
  const residues = rabbitWaste + rabbitCarcasses + voleWaste + voleCarcasses + foxWaste + foxCarcasses;
  assert.equal(litterMoved, litterArrived + litterToSea);
  assert.equal(now.debris, initial.debris + wilted + residues - overflow - decomposed - burntLitter - raked
    - litterMoved + litterArrived);
  assert.equal(now.available, initial.available + deposited - leached + decomposed - absorbed + ash);
  const rabbitGrazed = grazed - voleGrazed;
  assert.equal(now.rabbits, initial.rabbits + rabbitGrazed - rabbitWaste - rabbitCarcasses - (preyNutrients - volePreyNutrients));
  assert.equal(now.rodents, initial.rodents + voleGrazed - voleWaste - voleCarcasses - volePreyNutrients);
  assert.equal(now.predators, initial.predators + preyNutrients - foxWaste - foxCarcasses);
  assert.equal(ash + fireLoss, burntGrass + burntLitter);
  assert.equal(now.total, initial.total + deposited - leached - fireLoss - cleared - raked - overflow - litterToSea);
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
