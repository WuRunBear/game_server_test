import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers } from "../game/consumers.js";
import { createFoxes, foxDiagnostics } from "../game/foxes.js";
import { terrainOf, type Cell } from "../game/habitat.js";
import { createSoil } from "../game/soil.js";

test("hunts include failed rolls, and age takes precedence over starvation", () => {
  // All four cells are occupied. Only the first two foxes can hunt.
  const cells: Cell[] = [
    [40, 55, 0, 8, 0], [40, 55, 100, 1, 100],
    [40, 55, 0, 8, 0], [40, 55, 0, 8, 0],
  ];
  const foxes = [
    { id: 1, cell: 0, age: 20, energy: 1, nutrients: 8 },
    { id: 2, cell: 1, age: 20, energy: 1, nutrients: 8 },
    { id: 3, cell: 2, age: 119, energy: 1, nutrients: 8 },
    { id: 4, cell: 3, age: 5, energy: 100, nutrients: 8 },
  ];
  const soil = createSoil(cells, 1);
  const consumers = createConsumers(cells, soil);
  const pack = createFoxes(1, cells, terrainOf(cells, 2), consumers, { foxes, nextFoxId: 5 });
  const stats = foxDiagnostics();
  assert.deepEqual(pack.advance(1, undefined, stats), { kills: 1, voleKills: 0, foxBirths: 0, foxDeaths: 2, foxMoves: 0 });
  assert.deepEqual(stats, { ...foxDiagnostics(), hunts: 2, oldAge: 1, starved: 1, immature: 1, tired: 1 });
  assert.deepEqual(consumers.save().rabbitNutrients, [28, 4, 32, 32]);
  assert.deepEqual(soil.save().litter, [2, 8, 8, 0]);
});

const pair = [0, 1].map(cell => ({ id: cell + 1, cell, age: 20, energy: 100, nutrients: 8 }));
const meadow = (rabbits = 8, surface = 0) => Array.from({ length: 9 }, (): Cell => [40, 55, 0, rabbits, surface]);

test("each breeding initiator contributes only its first blocker or a birth", () => {
  // With seed 4 both adults pass the daily roll. The second may already have spent energy as a mate.
  function check({ cells = meadow(), foxes = pair, seed = 4, nextFoxId = 3, fire = false } = {}) {
    const consumers = createConsumers(cells, createSoil(cells, seed));
    const pack = createFoxes(seed, cells, terrainOf(cells, 3), consumers, { foxes, nextFoxId });
    const stats = foxDiagnostics();
    const woods = fire ? { canopy: new Uint8Array(9), burnAge: new Uint8Array(9).fill(1) } : undefined;
    pack.advance(1, woods, stats);
    return stats;
  }
  const zero = foxDiagnostics();
  assert.deepEqual(check({ fire: true, foxes: [pair[0]!, { ...pair[1]!, energy: 60 }] }),
    { ...zero, firebound: 1, tired: 1 });
  assert.deepEqual(check({ seed: 1 }), { ...zero, skipped: 2 });
  assert.deepEqual(check({ nextFoxId: Number.MAX_SAFE_INTEGER }), { ...zero, skipped: 2 });
  assert.deepEqual(check({ foxes: pair.slice(0, 1) }), { ...zero, noMate: 1 });
  assert.deepEqual(check({ foxes: [pair[0]!, { ...pair[1]!, nutrients: 2 }] }),
    { ...zero, noMate: 1, lowNutrients: 1 });
  assert.deepEqual(check({ cells: meadow(8, 11) }), { ...zero, noDen: 2 });
  assert.deepEqual(check({ cells: meadow(2) }), { ...zero, lowPrey: 2 });
  assert.deepEqual(check(), { ...zero, births: 1, tired: 1 });
});

test("accumulating diagnostics across days preserves prey, foxes and event history", () => {
  const cells = meadow(), controlCells = meadow();
  const saved = { foxes: pair, nextFoxId: 3 };
  const soil = createSoil(cells, 4), controlSoil = createSoil(controlCells, 4);
  const consumers = createConsumers(cells, soil), controlConsumers = createConsumers(controlCells, controlSoil);
  const pack = createFoxes(4, cells, terrainOf(cells, 3), consumers, saved);
  const control = createFoxes(4, controlCells, terrainOf(controlCells, 3), controlConsumers, saved);
  const stats = foxDiagnostics();
  let checks = 0, births = 0, deaths = 0, kills = 0;
  for (let day = 1; day <= 120; day++) {
    const before = pack.count();
    const events = pack.advance(day, undefined, stats);
    assert.deepEqual(events, control.advance(day));
    assert.deepEqual(cells, controlCells);
    assert.deepEqual(consumers.save(), controlConsumers.save());
    assert.deepEqual(soil.save(), controlSoil.save());
    assert.deepEqual(pack.save(), control.save());
    checks += before - events.foxDeaths;
    births += events.foxBirths;
    deaths += events.foxDeaths;
    kills += events.kills;
  }
  assert.equal(stats.births, births);
  assert.equal(stats.oldAge + stats.starved, deaths);
  assert(stats.hunts >= kills && kills > 0);
  const { immature, tired, firebound, skipped, noMate, noDen, lowPrey } = stats;
  assert.equal(immature + tired + stats.lowNutrients + firebound + skipped + noMate + noDen + lowPrey + births, checks);
});
