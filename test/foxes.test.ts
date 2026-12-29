import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers } from "../game/consumers.js";
import { createFoxes, type Fox } from "../game/foxes.js";
import { terrainOf, type Cell } from "../game/habitat.js";
import { createSoil, soilDiagnostics } from "../game/soil.js";

function grid(rabbits = 0, surface = 0) {
  return Array.from({ length: 25 }, (): Cell => [40, 55, 0, rabbits, surface]);
}

test("two foxes claiming the same prey resolve one move, one meal and one energy cost", () => {
  const cells = grid();
  cells[12]![3] = 8;
  const foxes = [11, 13].map((cell, i) => ({ id: i + 1, cell, age: 20, energy: 55, nutrients: 8 }));
  const soil = createSoil(cells, 1);
  const consumers = createConsumers(cells, soil);
  const pack = createFoxes(1, cells, terrainOf(cells, 5), consumers, { foxes, nextFoxId: 3 });
  assert.deepEqual(pack.advance(1), { foxMoves: 1, kills: 1, voleKills: 0, foxDeaths: 0, foxBirths: 0 });
  assert.equal(cells[12]![3], 7);
  assert.deepEqual(consumers.at(12), { voles: 0, voleNutrients: 0, voleEnergy: 0, rabbitEnergy: 7 * 30, rabbitNutrients: 7 * 4 });
  assert.deepEqual(pack.at(12), { id: 1, age: 21, energy: 66, nutrients: 10 });
  assert.deepEqual(pack.at(13), { id: 2, age: 21, energy: 47, nutrients: 8 });
  assert.equal(soil.at(12).litter, 2);
  assert.equal(soil.at(11).litter, 0);
  assert.equal(pack.present(11), false);
  assert.equal(foxes[0]!.cell, 11);
  const copy = pack.save();
  copy.foxes[0]!.energy = 0;
  copy.foxes[0]!.nutrients = 0;
  assert.equal(pack.at(12)?.energy, 66);
  assert.equal(pack.at(12)?.nutrients, 10);
});

test("a hunt takes one whole share of the herd and returns any excess to the hunting ground", () => {
  for (const [nutrients, retained] of [[8, 2], [11, 1], [12, 0]] as const) {
    const cells = grid();
    cells[12]![3] = 8;
    const soil = createSoil(cells, 1);
    // One rabbit carries 5 nutrients and 19 energy. Rounding remainders stay with the herd.
    const consumers = createConsumers(cells, soil, {
      rabbitNutrients: cells.map(c => c[3] ? 45 : 0),
      rabbitEnergy: cells.map(c => c[3] ? 159 : 0),
    });
    const fox = { id: 1, cell: 12, age: 20, energy: 55, nutrients };
    const pack = createFoxes(1, cells, terrainOf(cells, 5), consumers, { foxes: [fox], nextFoxId: 2 });
    assert.equal(pack.advance(1).kills, 1);
    assert.deepEqual(consumers.at(12), { voles: 0, voleNutrients: 0, voleEnergy: 0, rabbitNutrients: 40, rabbitEnergy: 140 });
    assert.equal(pack.at(12)?.energy, 55 - 8 + 13);
    assert.equal(pack.at(12)?.nutrients, nutrients + retained);
    assert.equal(soil.at(12).litter, 5 - retained);
  }
});

test("a successful hunt can still end in starvation without double-counting the prey", () => {
  const cells = grid();
  cells[12]![3] = 8;
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, undefined, stats);
  const consumers = createConsumers(cells, soil, {
    rabbitNutrients: cells.map(c => c[3] * 4),
    rabbitEnergy: cells.map(c => c[3] * 10),
  }, stats);
  const fox = { id: 1, cell: 12, age: 20, energy: 1, nutrients: 8 };
  const pack = createFoxes(1, cells, terrainOf(cells, 5), consumers, { foxes: [fox], nextFoxId: 2 });
  assert.deepEqual(pack.advance(1), { foxMoves: 0, kills: 1, voleKills: 0, foxDeaths: 1, foxBirths: 0 });
  assert.equal(pack.at(12), null);
  assert.deepEqual(consumers.at(12), { voles: 0, voleNutrients: 0, voleEnergy: 0, rabbitNutrients: 28, rabbitEnergy: 70 });
  assert.equal(stats.foxIntake, 7);
  assert.equal(stats.foxMaintenance, 8);
  assert.equal(stats.foxWaste, 2);
  assert.equal(stats.foxCarcasses, 10);
  assert.equal(soil.at(12).litter, 12);
});

test("breeding requires local food, a dry den and two mature parents, who each feed the cub once", () => {
  const parents = [0, 1].map((cell, i) => ({ id: i + 1, cell, age: 20, energy: 100, nutrients: 8 }));
  function breed(cells: Cell[], foxes: Fox[] = parents) {
    const consumers = createConsumers(cells, createSoil(cells, 4));
    const pack = createFoxes(4, cells, terrainOf(cells, 5), consumers, { foxes, nextFoxId: 7 });
    pack.advance(1);
    return pack.save();
  }
  // Both adults can propose on this day. Every adjacent den has prey, but
  // ten rabbits shared by the entire territory cannot support three foxes.
  const scarce = grid();
  for (const i of [0, 1, 2, 5, 6]) scarce[i]![3] = 2;
  assert.equal(breed(scarce).foxes.length, 2);
  assert.equal(breed(grid(8, 11)).foxes.length, 2);
  assert.equal(breed(grid(8), [parents[0]!, { ...parents[1]!, age: 10 }]).foxes.length, 2);
  for (const index of [0, 1]) {
    const lean = parents.with(index, { ...parents[index]!, nutrients: 2 });
    const blocked = breed(grid(8), lean);
    assert.equal(blocked.nextFoxId, 7);
    assert.deepEqual(blocked.foxes.map(f => f.nutrients), lean.map(f => f.nutrients));
  }
  const minimum = breed(grid(8), parents.map(f => ({ ...f, nutrients: 3 })));
  assert.deepEqual(minimum.foxes.map(f => f.nutrients), [1, 1, 4]);
  const family = breed(grid(8, 10));
  assert.equal(family.nextFoxId, 8);
  assert.deepEqual(family.foxes, [
    { id: 1, cell: 0, age: 21, energy: 67, nutrients: 6 },
    { id: 2, cell: 1, age: 21, energy: 67, nutrients: 6 },
    { id: 7, cell: 5, age: 0, energy: 50, nutrients: 4 },
  ]);
});

test("old age precedes hunting and a starving population cannot be restored by adding prey", () => {
  const cells = grid();
  cells[0]![3] = 8;
  // Keep the second fox isolated from prey, leaving the first fox's meal untouched.
  cells[19] = [0, 0, 0, 0, 0];
  cells[23] = [0, 0, 0, 0, 0];
  const soil = createSoil(cells, 1);
  const pack = createFoxes(1, cells, terrainOf(cells, 5), createConsumers(cells, soil), {
    foxes: [{ id: 1, cell: 0, age: 119, energy: 10, nutrients: 11 },
      { id: 2, cell: 24, age: 4, energy: 100, nutrients: 6 }],
    nextFoxId: 3,
  });
  const first = pack.advance(1);
  assert.equal(first.foxDeaths, 1);
  assert.equal(first.kills, 0);
  assert.equal(cells[0]![3], 8);
  assert.equal(soil.at(0).litter, 11);
  for (let day = 2; day <= 13; day++) pack.advance(day);
  assert.equal(pack.count(), 0);
  assert.equal(soil.at(0).litter, 11);
  assert.equal(soil.at(24).litter, 6);
  const stocked = grid(8);
  const consumers = createConsumers(stocked, createSoil(stocked, 1));
  const restored = createFoxes(1, stocked, terrainOf(stocked, 5), consumers, pack.save());
  restored.advance(14);
  assert.deepEqual(restored.save(), { foxes: [], nextFoxId: 3 });
});
