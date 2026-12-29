import assert from "node:assert/strict";
import test from "node:test";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { terrainOf, waterDay, type Cell } from "../game/habitat.js";
import { createSoil, MAX_LITTER, soilDiagnostics } from "../game/soil.js";

test("a pulse crosses one slope per day, then leaves at the coast without cascading through wet cells", () => {
  function basin(reverse: boolean) {
    const cells = Array.from({ length: 16 }, (_, i): Cell => {
      const z = [90, 60, 30, 0][i % 4]!;
      return z ? [z, 100, 0, 0, 90] : [0, 0, 0, 0, 0];
    });
    const terrain = terrainOf(cells, 4);
    if (reverse) terrain.reverse();
    const stats = soilDiagnostics();
    const soil = createSoil(cells, 1, undefined, stats);
    soil.deposit(0, 6);
    const runoff = new Int32Array(cells.length);
    return { cells, stats, soil, step(day: number) {
      return waterDay(cells, terrain, runoff, day, 5, () => 45, soil);
    } };
  }
  const a = basin(false), b = basin(true);
  for (let day = 1; day <= 4; day++) {
    assert.deepEqual(a.step(day), b.step(day));
    assert.deepEqual(a.cells, b.cells);
    assert.deepEqual(a.soil.save(), b.soil.save());
    assert.deepEqual(a.stats, b.stats);
    assert.deepEqual(a.soil.save().litter, a.cells.map((_, i) => day < 3 && day === i ? 6 : 0));
    assert.deepEqual(a.soil.save().litterOut, a.cells.map((_, i) => day <= 3 && i === day - 1 ? 6 : 0));
    assert.deepEqual(a.soil.runoff(), { litterMoved: day <= 3 ? 6 : 0, litterToSea: day === 3 ? 6 : 0 });
  }
  assert.equal(a.stats.litterMoved, 18);
  assert.equal(a.stats.litterArrived, 12);
  assert.equal(a.stats.litterToSea, 6);
  assert.equal(a.stats.decomposed, 0);
});

test("four tributaries converge on a saturated hollow and the material remains available to rake", () => {
  const cells = Array.from({ length: 9 }, (_, i): Cell => [i === 4 ? 10 : 75, 100, 0, 0, 100]);
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, { nutrients: cells.map(() => 200), litter: cells.map(() => 0) }, stats);
  for (const i of [1, 3, 5, 7]) soil.deposit(i, 4);
  waterDay(cells, terrainOf(cells, 3), new Int32Array(9), 1, 5, () => 40, soil);
  assert.deepEqual(soil.flowAt(4), { litterIn: 16, litterOut: 0 });
  assert.equal(soil.at(4).litter, 16);
  assert.equal(stats.decomposed, 0);
  assert.equal(stats.overflow, 0);
  assert.equal(soil.rake(4), "ok");
  assert.equal(soil.rake(4), "depleted");
  assert.equal(stats.raked, 16);
  assert.equal(soil.flowAt(4).litterIn, 16);
  assert.equal(soil.at(4).litter, 0);
});

test("only actual runoff can carry litter and its carrying capacity is bounded by the water flux", () => {
  const cells: Cell[] = [[50, 100, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0]];
  const land = terrainOf(cells, 2);
  for (const transportLitter of [false, true]) {
    for (const water of [0, 3, 8, 60, 100]) {
      cells[0] = [50, 100, 0, 0, water];
      const soil = createSoil(cells, 1, undefined, undefined, { transportLitter });
      soil.deposit(0, 10);
      const { discharged } = waterDay(cells, land, new Int32Array(4), 1, 0, () => 0, soil);
      const moved = transportLitter ? Math.min(10, Math.floor(discharged / 4)) : 0;
      assert.equal(soil.at(0).litter, 10 - moved);
      assert.equal(soil.runoff().litterToSea, moved);
      assert.equal(soil.flowAt(0).litterOut, moved);
    }
  }
});

test("full roots delay decay, and growth cannot free the same capacity twice", () => {
  const cells: Cell[] = [[70, 50, 20, 0, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, { nutrients: [180], litter: [300] }, stats);
  soil.grow(0, 5, 10);
  assert.deepEqual(soil.at(0), { nutrients: 175, litter: 300 });
  assert.equal(soil.graze(0, 9), 9);
  soil.grow(0, 0, 10);
  assert.deepEqual(soil.at(0), { nutrients: 184, litter: 291 });
  assert.equal(stats.decomposed, 9);
  assert.equal(stats.overflow, 0);
});

test("fire accounts for unretained ash and extreme litter inputs cannot wrap the surface stock", () => {
  const cells: Cell[] = [[70, 10, 2, 0, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, { nutrients: [198], litter: [300] }, stats);
  soil.burn(0);
  assert.deepEqual(soil.at(0), { nutrients: 200, litter: 0 });
  assert.equal(stats.ash, 2);
  assert.equal(stats.ashLost, 224);
  assert.equal(stats.fireLoss, 300);
  assert.equal(stats.fireLoss + stats.ash, stats.burntGrass + stats.burntLitter);
  soil.deposit(0, MAX_LITTER);
  soil.deposit(0, 6);
  assert.equal(soil.at(0).litter, MAX_LITTER);
  assert.equal(stats.overflow, 6);
});

test("an upstream rake changes downstream regrowth through runoff and survives a mid-storm restart", () => {
  const seed = weatherSeed("wilds");
  const origin = createEcology(seed, 32, 0);
  origin.advanceTo(129);
  const saved = origin.save();
  function compare(transportLitter: boolean, rake: boolean) {
    const start = createEcology(seed, 32, saved.day, saved, { transportLitter });
    if (rake) assert.equal(start.rake(371), "ok");
    start.advanceTo(130);
    const before = start.flow(372);
    assert.equal(before.litterIn, transportLitter && !rake ? 6 : 0);
    assert.equal(start.flow(371).litterOut, before.litterIn);
    assert.equal(before.litterOut, transportLitter ? 7 : 0);
    const resumed = createEcology(seed, 32, 130, JSON.parse(JSON.stringify(start.save())), { transportLitter });
    assert.deepEqual(resumed.flow(372), before);
    const history = [];
    for (let day = 130; day <= 137; day++) {
      resumed.advanceTo(day);
      const [, moisture, grass, , surface] = resumed.cell(372);
      history.push({ ...resumed.soil(372), moisture, surface, grass });
    }
    start.advanceTo(137);
    assert.deepEqual(resumed.save(), start.save());
    return history;
  }
  // With the same water feedback but no litter movement, even the water stocks match here.
  assert.deepEqual(compare(false, false), compare(false, true));
  const kept = compare(true, false), cleared = compare(true, true);
  assert.deepEqual(kept[0], { ...cleared[0], litter: cleared[0]!.litter + 6 });
  assert(kept[1]!.nutrients > cleared[1]!.nutrients);
  assert(kept.at(-1)!.grass > cleared.at(-1)!.grass);
});
