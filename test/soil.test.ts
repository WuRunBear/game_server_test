import assert from "node:assert/strict";
import test from "node:test";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { terrainOf, waterDay, type Cell } from "../game/habitat.js";
import { createSoil, soilDiagnostics } from "../game/soil.js";

const seed = weatherSeed("wilds");

test("wilting returns actual grass and grazing transfers the rest out of the soil pool", () => {
  const cells: Cell[] = [[45, 30, 14, 8, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, seed, { nutrients: [0], litter: [0] }, stats);
  assert.equal(soil.grow(0, -9, 5), 0);
  assert.deepEqual(soil.at(0), { nutrients: 0, litter: 9 });
  assert.equal(soil.graze(0, 8), 5);
  assert.deepEqual(soil.at(0), { nutrients: 0, litter: 9 });
  cells[0]![1] = 0;
  assert.equal(soil.grow(0, -9, 5), 0);
  assert.deepEqual(soil.at(0), { nutrients: 0, litter: 9 });
  cells[0]![1] = 30;
  assert.equal(soil.grow(0, 10, 5), 1);
  assert.equal(cells[0]![2], 1);
  assert.deepEqual(soil.at(0), { nutrients: 0, litter: 8 });
  assert.deepEqual(stats, { ...soilDiagnostics(), wilted: 9, grazed: 5, decomposed: 1, absorbed: 1 });
});

test("dry soil stops decay, flooding slows it and warmth speeds it up in moist soil", () => {
  function release(moisture: number, surface: number, heat: number) {
    const cells: Cell[] = [[40, moisture, 0, 0, surface]];
    const soil = createSoil(cells, seed, { nutrients: [0], litter: [100] });
    soil.grow(0, 0, heat);
    const { nutrients, litter } = soil.at(0);
    assert.equal(nutrients + litter, 100);
    return nutrients;
  }
  assert.equal(release(9, 0, 10), 0);
  assert(release(15, 0, 5) < release(40, 0, 5));
  assert(release(40, 21, 5) < release(40, 0, 5));
  assert(release(40, 0, 5) < release(40, 0, 7));
});

test("water uptake tracks actual growth, including wet ground with no available nutrients", () => {
  for (const n of [0, 1, 3, 4]) {
    const cells: Cell[] = [[45, 50, 0, 0, 0]];
    const soil = createSoil(cells, seed, { nutrients: [n], litter: [0] });
    const flow = waterDay(cells, terrainOf(cells, 1), new Int32Array(1), 1, 5, () => 0, soil);
    assert.equal(cells[0]![2], n);
    assert.equal(soil.at(0).nutrients, 0);
    assert.equal(flow.uptake, Math.ceil(n / 3));
    assert.equal(50, cells[0]![1] + flow.evaporated + flow.uptake);
  }
});

test("rain can enrich depleted ground, drainage only removes soluble nutrients, capacity cannot overflow", () => {
  const cells: Cell[] = [[45, 40, 80, 0, 0], [20, 30, 0, 0, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, seed, { nutrients: [90, 0], litter: [30, 0] }, stats);
  for (let day = 1; day <= 100; day++) {
    soil.exchange(0, day, 30, 0);
    soil.exchange(1, day, 0, 15);
  }
  assert.deepEqual(stats, soilDiagnostics());
  for (let day = 101; day <= 300; day++) {
    soil.exchange(0, day, 0, 15);
    soil.exchange(1, day, 30, 0);
  }
  assert(stats.deposited > 0 && stats.leached > 0);
  assert.deepEqual(soil.at(0), { nutrients: 90 - stats.leached, litter: 30 });
  assert.deepEqual(soil.at(1), { nutrients: stats.deposited, litter: 0 });
  assert.equal(cells[0]![2], 80);
});

test("fire converts both fuels to ash and losses, while clearing and raking export them separately", () => {
  const cells: Cell[] = [[45, 10, 16, 0, 0], [45, 10, 16, 0, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, seed, { nutrients: [4, 4], litter: [9, 9] }, stats);
  soil.burn(0);
  assert.deepEqual(soil.at(0), { nutrients: 22, litter: 0 });
  assert.equal(cells[0]![2], 0);
  assert.equal(soil.rake(0), "depleted");
  soil.clear(1);
  assert.deepEqual(soil.at(1), { nutrients: 4, litter: 9 });
  assert.equal(soil.rake(1), "ok");
  assert.equal(soil.rake(1), "depleted");
  assert.deepEqual(soil.at(1), { nutrients: 4, litter: 0 });
  assert.deepEqual(stats, { ...soilDiagnostics(), burntGrass: 16, burntLitter: 9,
    ash: 18, fireLoss: 7, cleared: 16, raked: 9 });
});

test("one removal after drought limits regrowth on the same wet coast even after restart", () => {
  const i = 446;
  const retained = createEcology(seed, 32, 0);
  retained.advanceTo(30);
  const initial = retained.save();
  const removed = createEcology(seed, 32, initial.day, initial);
  for (const j of [0, -1, 1.5, NaN, initial.cells.length]) assert.equal(removed.rake(j), "not_on_land");
  assert.deepEqual(removed.save(), initial);
  assert.equal(removed.rake(i), "ok");
  assert.deepEqual(removed.save(), { ...initial, litter: initial.litter.with(i, 0) });
  const resumed = createEcology(seed, 32, initial.day, JSON.parse(JSON.stringify(removed.save())));
  for (let day = 31; day <= 50; day++) {
    retained.advanceTo(day);
    resumed.advanceTo(day);
    assert.equal(retained.view().rain, resumed.view().rain);
  }
  removed.advanceTo(50);
  assert.deepEqual(resumed.save(), removed.save());
  assert.equal(removed.soil(i).nutrients, 0);
  assert(removed.cell(i)[1] >= retained.cell(i)[1]);
  assert(removed.cell(i)[2] < retained.cell(i)[2]);
  assert(retained.soil(i).litter < initial.litter[i]!);
});

test("every island day balances external flows, including a harvest, fire and a restart", () => {
  const stats = soilDiagnostics();
  let island = createEcology(seed, 32, 0, undefined, { soilStats: stats });
  const control = createEcology(seed, 32, 0);
  function stock() {
    const { cells, nutrients, litter, rabbitNutrients, voleNutrients, foxes } = island.save();
    return cells.reduce((sum, cell, i) => sum + cell[2] + nutrients[i]! + litter[i]! + rabbitNutrients[i]! + voleNutrients[i]!, 0)
      + foxes.reduce((sum, fox) => sum + fox.nutrients, 0);
  }
  const initial = stock();
  // The first litter export to sea in this run occurs on day 168.
  for (let day = 1; day <= 180; day++) {
    island.advanceTo(day);
    control.advanceTo(day);
    if (day === 30) {
      for (const world of [island, control]) {
        assert.equal(world.clear(81), "ok");
        assert.equal(world.rake(81), "ok");
      }
    }
    if (day === 37) island = createEcology(seed, 32, day, JSON.parse(JSON.stringify(island.save())), { soilStats: stats });
    const { deposited, leached, fireLoss, cleared, raked, overflow, litterToSea } = stats;
    assert.equal(stock(), initial + deposited - leached - fireLoss - cleared - raked - overflow - litterToSea);
  }
  const { overflow, ashLost, gathered, returned, burntStructures, ...flows } = stats;
  for (const [key, amount] of Object.entries(flows)) assert(amount > 0, key);
  // This island has no camp. Only the outpost stores, returns or burns harvested material.
  assert.deepEqual([overflow, gathered, returned, burntStructures], [0, 0, 0, 0]);
  assert(ashLost >= 0 && ashLost <= stats.fireLoss);
  assert.deepEqual(island.save(), control.save());
});
