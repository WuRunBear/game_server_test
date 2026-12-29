import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers } from "../game/consumers.js";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { createFoxes, foxDiagnostics } from "../game/foxes.js";
import { terrainOf, type Cell } from "../game/habitat.js";
import { createSoil } from "../game/soil.js";

function fork({ seek = true, age = 11, energy = 86, nutrients = 8, far = false, fire = false, sea = false } = {}) {
  // Rabbit-rich ground on the outer edges. A single contested gap between two adults.
  const cells = Array.from({ length: 25 }, (): Cell => [40, 45, 0, 0, 0]);
  for (const i of [10, 14]) cells[i]![3] = 10;
  if (sea) cells[12]![0] = 0;
  const woods = { burnAge: new Uint8Array(25), canopy: new Uint8Array(25) };
  if (fire) woods.burnAge[12] = 1;
  const consumers = createConsumers(cells, createSoil(cells, 1));
  const pack = createFoxes(1, cells, terrainOf(cells, 5), consumers, {
    nextFoxId: 3, foxes: [
      { id: 1, age: 15, energy: 86, cell: 11, nutrients: 8 },
      { id: 2, age, energy, cell: far ? 19 : 13, nutrients },
    ],
  }, seek);
  const events = pack.advance(1, woods);
  return { events, foxes: pack.save().foxes };
}

test("fed adults see the same morning ages and pay for one contested step towards each other", () => {
  const { events, foxes } = fork();
  assert.deepEqual(events, { kills: 0, voleKills: 0, foxBirths: 0, foxDeaths: 0, foxMoves: 1 });
  assert.deepEqual(foxes, [
    { id: 1, age: 16, energy: 76, cell: 12, nutrients: 8 },
    { id: 2, age: 12, energy: 78, cell: 13, nutrients: 8 },
  ]);
  assert.deepEqual(fork({ seek: false }).foxes.map(f => f.cell), [10, 14]);
});

test("the search never targets an ineligible or distant fox, crosses water or enters fire", () => {
  for (const options of [{ age: 10 }, { energy: 85 }, { nutrients: 2 }, { age: 119 },
    { far: true }, { sea: true }, { fire: true }]) {
    assert.deepEqual(fork(options), fork({ ...options, seek: false }));
    assert.equal(fork(options).foxes[0]?.cell, 10);
  }
});

test("a pair with one breeding day left can miss each other despite abundant prey", () => {
  const seed = weatherSeed("wilds");
  // Hold food and both adults fixed so this test does not depend on a particular island's extinction date.
  const saved = createEcology(seed, 32, 1).save();
  saved.foxes = [527, 529].map((cell, index) => ({ id: index + 1, cell, energy: 100, age: 118, nutrients: 8 }));
  saved.nextFoxId = 3;
  for (const [i, cell] of saved.cells.entries()) {
    if (!cell[0]) continue;
    cell[1] = 60;
    cell[2] = 70;
    cell[3] = i === 526 || i === 530 ? 10 : 5;
    saved.rabbitNutrients[i] = cell[3] * 4;
    saved.rabbitEnergy[i] = cell[3] * 30;
  }
  const control = createEcology(seed, 32, saved.day, saved, { seekMates: false });
  const trial = createEcology(seed, 32, saved.day, saved);
  assert.deepEqual(trial.save(), saved);
  const before = foxDiagnostics(), after = foxDiagnostics();
  control.advanceTo(3, before);
  trial.advanceTo(3, after);
  assert.equal(control.view().foxes, 0);
  assert.equal(before.oldAge, 2);
  assert.equal(before.starved, 0);
  assert.equal(before.births, 0);
  assert.equal(before.noMate, 1);
  assert.equal(after.births, 1);
  assert.equal(trial.view().foxes, 1);

  const replay = createEcology(seed, 32, saved.day, saved);
  const stats = foxDiagnostics();
  replay.advanceTo(2, stats);
  const resumed = createEcology(seed, 32, 2, JSON.parse(JSON.stringify(replay.save())));
  resumed.advanceTo(3, stats);
  assert.deepEqual(resumed.save(), trial.save());
  assert.deepEqual(stats, after);
  assert(!("noMate" in resumed.view()));
});
