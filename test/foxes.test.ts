import assert from "node:assert/strict";
import test from "node:test";
import { createFoxes, type Fox } from "../game/foxes.js";
import { terrainOf, type Cell } from "../game/habitat.js";

function grid(rabbits = 0, surface = 0) {
  return Array.from({ length: 25 }, (): Cell => [40, 55, 0, rabbits, surface]);
}

test("two foxes claiming the same prey resolve one move, one meal and one energy cost", () => {
  const cells = grid();
  cells[12]![3] = 8;
  const foxes = [11, 13].map((cell, i) => ({ id: i + 1, cell, age: 20, energy: 55 }));
  const pack = createFoxes(1, cells, terrainOf(cells, 5), { foxes, nextFoxId: 3 });
  assert.deepEqual(pack.advance(1), { foxMoves: 1, kills: 1, foxDeaths: 0, foxBirths: 0 });
  assert.equal(cells[12]![3], 7);
  assert.deepEqual(pack.at(12), { id: 1, age: 21, energy: 73 });
  assert.deepEqual(pack.at(13), { id: 2, age: 21, energy: 47 });
  assert.equal(pack.present(11), false);
  assert.equal(foxes[0]!.cell, 11);
  const copy = pack.save();
  copy.foxes[0]!.energy = 0;
  assert.equal(pack.at(12)?.energy, 73);
});

test("breeding requires local food, a dry den and two mature parents, who each feed the cub once", () => {
  const parents = [0, 1].map((cell, i) => ({ id: i + 1, cell, age: 20, energy: 100 }));
  function breed(cells: Cell[], foxes: Fox[] = parents) {
    const pack = createFoxes(4, cells, terrainOf(cells, 5), { foxes, nextFoxId: 7 });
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
  const family = breed(grid(8, 10));
  assert.equal(family.nextFoxId, 8);
  assert.deepEqual(family.foxes, [
    { id: 1, cell: 0, age: 21, energy: 67 },
    { id: 2, cell: 1, age: 21, energy: 67 },
    { id: 7, cell: 5, age: 0, energy: 50 },
  ]);
});

test("old age precedes hunting and a starving population cannot be restored by adding prey", () => {
  const cells = grid();
  cells[0]![3] = 8;
  const pack = createFoxes(1, cells, terrainOf(cells, 5), {
    foxes: [{ id: 1, cell: 0, age: 119, energy: 10 }, { id: 2, cell: 24, age: 4, energy: 100 }],
    nextFoxId: 3,
  });
  const first = pack.advance(1);
  assert.equal(first.foxDeaths, 1);
  assert.equal(first.kills, 0);
  assert.equal(cells[0]![3], 8);
  cells[0]![3] = 0;
  for (let day = 2; day <= 13; day++) pack.advance(day);
  assert.equal(pack.count(), 0);
  for (const cell of cells) cell[3] = 8;
  pack.advance(14);
  assert.deepEqual(pack.save(), { foxes: [], nextFoxId: 3 });
});
