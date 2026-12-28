import assert from "node:assert/strict";
import test from "node:test";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { createFoxes, foxDiagnostics } from "../game/foxes.js";
import { terrainOf, type Cell } from "../game/habitat.js";

function fork({ seek = true, age = 11, energy = 86, far = false, fire = false, sea = false } = {}) {
  // Rabbit-rich ground on the outer edges. A single contested gap between two adults.
  const cells = Array.from({ length: 25 }, (): Cell => [40, 45, 0, 0, 0]);
  for (const i of [10, 14]) cells[i]![3] = 10;
  if (sea) cells[12]![0] = 0;
  const woods = { burnAge: new Uint8Array(25), canopy: new Uint8Array(25) };
  if (fire) woods.burnAge[12] = 1;
  const pack = createFoxes(1, cells, terrainOf(cells, 5), {
    nextFoxId: 3, foxes: [
      { id: 1, age: 15, energy: 86, cell: 11 },
      { id: 2, age, energy, cell: far ? 19 : 13 },
    ],
  }, seek);
  const events = pack.advance(1, woods);
  return { events, foxes: pack.save().foxes };
}

test("fed adults see the same morning ages and pay for one contested step towards each other", () => {
  const { events, foxes } = fork();
  assert.deepEqual(events, { kills: 0, foxBirths: 0, foxDeaths: 0, foxMoves: 1 });
  assert.deepEqual(foxes, [
    { id: 1, age: 16, energy: 76, cell: 12 },
    { id: 2, age: 12, energy: 78, cell: 13 },
  ]);
  assert.deepEqual(fork({ seek: false }).foxes.map(f => f.cell), [10, 14]);
});

test("the search never targets a juvenile, tired or distant fox, crosses water or enters fire", () => {
  for (const options of [{ age: 10 }, { energy: 85 }, { age: 119 }, { far: true }, { sea: true }, { fire: true }]) {
    assert.deepEqual(fork(options), fork({ ...options, seek: false }));
    assert.equal(fork(options).foxes[0]?.cell, 10);
  }
});

test("a common mid-life save separates pairing failures from starvation and replays across a restart", () => {
  const seed = weatherSeed("wilds");
  const control = createEcology(seed, 32, 0, undefined, { seekMates: false });
  control.advanceTo(518);
  const saved = control.save();
  const trial = createEcology(seed, 32, saved.day, saved);
  assert.deepEqual(trial.save(), saved);
  const before = foxDiagnostics(), after = foxDiagnostics();
  control.advanceTo(638, before);
  trial.advanceTo(638, after);
  assert.equal(control.view().foxes, 0);
  assert.equal(before.starved + before.oldAge, saved.foxes.length);
  assert.equal(before.births, 0);
  assert(before.noMate > before.lowPrey + before.noDen);
  assert(after.births > 0 && trial.view().foxes > 0);

  const replay = createEcology(seed, 32, saved.day, saved);
  const stats = foxDiagnostics();
  replay.advanceTo(535, stats);
  const resumed = createEcology(seed, 32, 535, JSON.parse(JSON.stringify(replay.save())));
  for (let day = 536; day <= 638; day++) resumed.advanceTo(day, stats);
  assert.deepEqual(resumed.save(), trial.save());
  assert.deepEqual(stats, after);
  assert(!("noMate" in resumed.view()));
});
