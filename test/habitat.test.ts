import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE } from "../game/environment.js";
import { suitability, terrainOf, waterDay, type Cell } from "../game/habitat.js";
import { wilds } from "../game/wilds.js";
import { createSoil } from "../game/soil.js";

function water(cells: Cell[]) {
  return cells.reduce((sum, c) => sum + c[1] + c[4], 0);
}

test("water budget balances every day including drainage, saturation, plant uptake and flow into the sea", () => {
  const { cols, cells } = wilds.create({ tick: 0, playerIds: [] }).save();
  const land = terrainOf(cells, cols);
  const runoff = new Int32Array(cells.length);
  const reverse = structuredClone(cells);
  const soil = createSoil(cells, 1), other = createSoil(reverse, 1);
  const upstream = land.slice().reverse();
  let lostAtSea = 0, lostBelowRoots = 0, grown = 0;
  for (let day = 0; day < 40; day++) {
    const before = water(cells);
    const rain = ({ x }: { x: number }) => day < 12 ? (x + day) % 35 + 12 : 0;
    const result = waterDay(cells, land, runoff, day, 7, rain, soil);
    const { rainfall, evaporated, discharged, seepage, uptake } = result;
    assert.equal(before + rainfall, water(cells) + evaporated + discharged + seepage + uptake);
    assert.deepEqual(waterDay(reverse, upstream, runoff, day, 7, rain, other), result);
    assert.deepEqual(other.save(), soil.save());
    assert.deepEqual(reverse, cells);
    lostAtSea += discharged;
    lostBelowRoots += seepage;
    grown += uptake;
    for (const [height, soil, grass, , surface] of cells) {
      for (const n of [soil, grass, surface]) assert(Number.isInteger(n) && n >= 0 && n <= (height ? 100 : 0));
    }
  }
  assert(lostAtSea > 0 && lostBelowRoots > 0 && grown > 0);
});

test("downhill runoff travels a single cell per day, then replenishes drier soil", () => {
  const cells: Cell[] = [[50, 100, 80, 0, 90], [34, 40, 80, 0, 0], [20, 40, 80, 0, 0]];
  cells.push(...structuredClone(cells), ...structuredClone(cells));
  const land = terrainOf(cells, 3);
  const runoff = new Int32Array(cells.length);
  const soil = createSoil(cells, 1);
  let day = 0;
  const step = () => waterDay(cells, land, runoff, ++day, 5, () => 0, soil);
  step();
  assert(cells[1]![4] > 0);
  assert.equal(cells[2]![4], 0);
  const before = cells[1]![1];
  step();
  assert(cells[1]![1] > before && cells[2]![4] > 0);
  for (let i = 0; i < 30; i++) step();
  assert(cells.every(c => c[4] === 0));
});

test("a low point holds water and loses cover while flooding lowers the local rating", () => {
  const cells: Cell[] = [[40, 100, 90, 0, 0], [30, 100, 90, 0, 0], [50, 100, 90, 0, 0]];
  cells.push(...structuredClone(cells), ...structuredClone(cells));
  const land = terrainOf(cells, 3);
  const budget = waterDay(cells, land, new Int32Array(cells.length), 1, 6, () => 55, createSoil(cells, 1));
  assert.equal(budget.discharged, 0);
  const [west, basin] = cells;
  assert(basin && west && basin[4] > west[4]);
  assert(basin[2] < west[2]);
  const drained: Cell = [...basin];
  drained[4] = 0;
  assert(suitability(basin, 100) < suitability(drained, 100));
  assert(suitability(drained, 100) > suitability(drained, 30));
});

test("standing water alone can change grazing and migration with identical weather and founders", () => {
  const seed = wilds.create({ tick: 0, playerIds: [] }).save();
  seed.foxes = [];
  const land = terrainOf(seed.cells, seed.cols);
  const sheltered = new Set(land.filter(site => site.cover === 100).map(site => site.i));
  const home = land.find(site => sheltered.has(site.i) && site.slope <= 6 &&
    site.neighbours.filter(i => sheltered.has(i)).length >= 2);
  assert(home);
  const center = home.i;
  for (const cell of seed.cells) {
    if (!cell[0]) continue;
    cell[1] = 100;
    cell[2] = 90;
    cell[3] = 0;
  }
  // A single pair can stay without crowding pressure in the control.
  seed.cells[center]![3] = 2;
  seed.rabbitEnergy = seed.cells.map(c => c[3] * 30);
  seed.rabbitNutrients = seed.cells.map(c => c[3] * 4);
  function run(depth: number) {
    seed.cells[center]![4] = depth;
    const game = wilds.create({ tick: 0, playerIds: [], saved: seed });
    game.advanceEmpty(0, CYCLE);
    return game.save();
  }
  const dry = run(0), wet = run(100);
  assert.equal(dry.events.rain, wet.events.rain);
  assert(wet.cells[center]![4] > dry.cells[center]![4]);
  assert(wet.cells[center]![2] < dry.cells[center]![2]);
  assert.equal(dry.events.moves, 0);
  assert(wet.events.moves > dry.events.moves);
});
