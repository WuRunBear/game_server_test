import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers } from "../game/consumers.js";
import type { Cell } from "../game/habitat.js";
import { createSoil, soilDiagnostics } from "../game/soil.js";

test("a grazed nutrient travels with the herd, passes to a predator and feeds new grass after death", () => {
  const cells: Cell[] = [[40, 35, 0, 1, 0], [40, 35, 0, 0, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, { nutrients: [1, 0], litter: [0, 0] }, stats);
  const animals = createConsumers(cells, soil, { rabbitNutrients: [1, 0], rabbitEnergy: [30, 0] }, stats);
  assert.equal(soil.grow(0, 1, 5), 1);
  animals.feed(0);
  assert.equal(animals.mortality(0, 0), 0);
  assert.deepEqual(animals.at(0), { rabbitNutrients: 2, rabbitEnergy: 34 });
  assert.deepEqual(soil.at(0), { nutrients: 0, litter: 0 });
  assert.equal(animals.migrate(0, 1, 1), 1);
  animals.settle(0);
  animals.settle(1);
  assert.deepEqual(animals.at(0), { rabbitNutrients: 0, rabbitEnergy: 0 });
  assert.deepEqual(animals.at(1), { rabbitNutrients: 2, rabbitEnergy: 34 });

  const fox = { nutrients: 1, energy: 20 };
  animals.feedFox(1, fox, 8, true);
  assert.deepEqual(fox, { nutrients: 2, energy: 35 });
  assert.deepEqual(animals.at(1), { rabbitNutrients: 0, rabbitEnergy: 0 });
  assert.equal(cells[1]![3], 0);
  assert.deepEqual(soil.at(1), { nutrients: 0, litter: 1 });
  animals.foxDeath(1, fox);
  assert.deepEqual(soil.at(1), { nutrients: 0, litter: 3 });
  assert.equal(soil.grow(1, 3, 5), 1);
  assert.deepEqual(soil.at(1), { nutrients: 0, litter: 2 });
  assert.equal(cells[1]![2], 1);
  assert.equal(stats.preyEnergy, 34);
  assert.equal(stats.foxIntake, 23);
  assert.equal(stats.foxDeathEnergy, 35);
});

test("incoming rabbits do not move twice or mix their reserves into a departing group", () => {
  const cells: Cell[] = [[40, 35, 0, 3, 0], [40, 35, 0, 2, 0], [40, 35, 0, 99, 0]];
  const original = { rabbitNutrients: [10, 7, 99], rabbitEnergy: [80, 23, 99] };
  const animals = createConsumers(cells, createSoil(cells, 1), original);
  assert.equal(animals.migrate(0, 1, 2), 2);
  assert.equal(animals.migrate(1, 2, 2), 1);
  assert.deepEqual(animals.save(), original);
  for (const i of [2, 1, 0]) animals.settle(i);
  assert.deepEqual(cells.map(c => c[3]), [1, 3, 100]);
  assert.deepEqual(animals.save(), { rabbitNutrients: [4, 10, 102], rabbitEnergy: [27, 65, 110] });
});

test("a newborn shares tissue and energy only if the herd can afford it", () => {
  for (const [n, e, ok] of [[6, 44, true], [5, 44, false], [6, 43, false]] as const) {
    const cells: Cell[] = [[40, 35, 0, 2, 0]];
    const stats = soilDiagnostics();
    const animals = createConsumers(cells, createSoil(cells, 1), { rabbitNutrients: [n], rabbitEnergy: [e] }, stats);
    assert.equal(animals.breed(0), ok);
    assert.equal(cells[0]![3], ok ? 3 : 2);
    assert.deepEqual(animals.at(0), { rabbitNutrients: n, rabbitEnergy: ok ? 36 : e });
    assert.equal(stats.rabbitBirthCost, ok ? 8 : 0);
  }
});

test("food shortage consumes reserves first, then leaves the dead herd's nutrients at the site", () => {
  const cells: Cell[] = [[40, 35, 0, 3, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, undefined, stats);
  const animals = createConsumers(cells, soil, { rabbitNutrients: [11], rabbitEnergy: [62] }, stats);
  for (const lost of [0, 1, 2]) {
    animals.feed(0);
    assert.equal(animals.mortality(0, 0), lost);
    assert.equal(soil.at(0).litter + animals.at(0).rabbitNutrients, 11);
    if (lost === 1) assert.deepEqual(animals.at(0), { rabbitNutrients: 8, rabbitEnergy: 2 });
  }
  assert.equal(cells[0]![3], 0);
  assert.deepEqual(animals.at(0), { rabbitNutrients: 0, rabbitEnergy: 0 });
  assert.equal(stats.rabbitMaintenance, 62);
  assert.equal(stats.rabbitCarcasses, 11);
});

test("saturated ground cannot swallow unrecorded waste or carcasses", () => {
  const cells: Cell[] = [[40, 35, 1, 1, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, { nutrients: [100], litter: [99] }, stats);
  const animals = createConsumers(cells, soil, { rabbitNutrients: [6], rabbitEnergy: [40] }, stats);
  animals.feed(0);
  assert.equal(stats.rabbitWaste, 1);
  assert.equal(stats.rabbitIntake, 10);
  assert.equal(animals.mortality(0, 1), 1);
  assert.equal(stats.rabbitCarcasses, 6);
  assert.equal(stats.overflow, 6);
  assert.deepEqual(soil.at(0), { nutrients: 100, litter: 100 });
  assert.equal(stats.rabbitDeathEnergy, 40);
});
