import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers } from "../game/consumers.js";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { createForest, FOREST } from "../game/forest.js";
import { createFoxes } from "../game/foxes.js";
import { suitability, terrainOf, waterDay, type Cell } from "../game/habitat.js";
import { createSoil } from "../game/soil.js";

const grid = (): Cell[] => Array.from({ length: 25 }, () => [40, 55, 75, 0, 0]);
const zeros = () => new Array<number>(25).fill(0);

test("seeds come from adjacent mature trees and seedlings need water and light browsing", () => {
  function day(trees: number, rabbits: number, soil: number, surface: number) {
    const cells = grid();
    cells[13] = [40, soil, 75, rabbits, surface];
    const forest = createForest(59, cells, terrainOf(cells, 5), createSoil(cells, 59), {
      canopy: zeros().with(12, trees), burnAge: zeros(),
    });
    forest.advance(1, 5, new Uint8Array(25), true);
    return forest.save().canopy;
  }
  const colonized = day(FOREST, 0, 55, 0);
  assert(colonized[13]! > 0);
  assert.equal(colonized[14], 0);
  // A tree reaching maturity today cannot scatter seed until tomorrow.
  assert.equal(day(FOREST - 1, 0, 55, 0)[13], 0);
  assert.equal(day(FOREST, 5, 55, 0)[13], 0);
  assert.equal(day(FOREST, 0, 5, 0)[13], 0);
  assert.equal(day(FOREST, 0, 55, 30)[13], 0);
});

test("canopy changes plant uptake and grazing habitat without losing water from the budget", () => {
  function step(trees: number) {
    const cells = grid();
    const result = waterDay(cells, terrainOf(cells, 5), new Int32Array(25), 1, 6, () => 5,
      createSoil(cells, 1), new Uint8Array(25).fill(trees));
    const { rainfall, evaporated, discharged, seepage, uptake } = result;
    assert.equal(55 * cells.length + rainfall,
      cells.reduce((sum, c) => sum + c[1] + c[4], 0) + evaporated + discharged + seepage + uptake);
    return { ...result, grass: cells[0]![2] };
  }
  const meadow = step(0), woodland = step(100);
  assert(woodland.evaporated < meadow.evaporated);
  assert(woodland.uptake > meadow.uptake);
  assert(woodland.grass < meadow.grass);
  const shrub: Cell = [40, 55, 30, 1, 0];
  assert(suitability(shrub, 100, 40) > suitability(shrub, 100, 0));
  assert(suitability(shrub, 100, 40) > suitability(shrub, 100, 100));
  assert.equal(suitability(shrub, 100, 40, 1), 0);
});

test("fire crosses one dry edge per day regardless of iteration order and stops at wet or bare ground", () => {
  function run(reverse: boolean) {
    const cells = grid();
    for (const c of cells) c[1] = 0;
    cells[7]![4] = 2;
    cells[11]![2] = 0;
    const rain = new Uint8Array(25);
    rain[17] = 8;
    const land = terrainOf(cells, 5);
    const forest = createForest(2, cells, reverse ? land.reverse() : land, createSoil(cells, 2), {
      canopy: zeros().fill(95).with(12, 18).with(11, 0), burnAge: zeros().with(12, 1),
    });
    assert.equal(forest.advance(1, 7, rain, true), 0);
    assert.equal(forest.counts().burning, 1);
    assert.equal(forest.burnAge[12], 2);
    assert.equal(forest.burnAge[13], 1);
    assert.equal(forest.burnAge[14], 0);
    assert.equal(cells[13]![2], 0);
    assert(forest.canopy[13]! < FOREST);
    const before = forest.save();
    forest.advance(2, 7, rain, true);
    assert.equal(before.burnAge[13], 1);
    assert.equal(forest.burnAge[13], 2);
    assert.equal(forest.burnAge[14], 1);
    for (let day = 3; day <= 12; day++) forest.advance(day, 7, rain, true);
    assert.equal(forest.burnAge[12], 0);
    assert.equal(forest.burnAge[13], 12);
    return { cells, forest: forest.save() };
  }
  assert.deepEqual(run(true), run(false));
});

test("a fox leaves burning prey behind and cannot hunt while trapped by fire", () => {
  for (const trapped of [true, false]) {
    const cells = grid();
    cells[12]![3] = 8;
    const consumers = createConsumers(cells, createSoil(cells, 1));
    const foxes = createFoxes(1, cells, terrainOf(cells, 5), consumers, {
      foxes: [{ id: 1, cell: 12, age: 20, energy: 55, nutrients: 8 }], nextFoxId: 2,
    });
    const burnAge = new Uint8Array(25).fill(1);
    if (!trapped) burnAge[13] = 0;
    const events = foxes.advance(1, { burnAge, canopy: new Uint8Array(25) });
    assert.equal(events.kills, 0);
    assert.equal(events.foxMoves, trapped ? 0 : 1);
    assert.equal(foxes.at(trapped ? 12 : 13)?.id, 1);
    assert.equal(cells[12]![3], 8);
    assert.deepEqual(consumers.at(12), { voles: 0, voleNutrients: 0, voleEnergy: 0, rabbitNutrients: 32, rabbitEnergy: 240 });
  }
});

test("foxes wait until a burnt den has recovered before breeding there", () => {
  for (const age of [0, 1, 2, 12]) {
    const cells = grid();
    for (const c of cells) c[3] = 8;
    const consumers = createConsumers(cells, createSoil(cells, 4));
    const foxes = createFoxes(4, cells, terrainOf(cells, 5), consumers, {
      foxes: [0, 1].map((cell, i) => ({ id: i + 1, cell, age: 20, energy: 100, nutrients: 8 })), nextFoxId: 3,
    });
    const burnAge = new Uint8Array(25).fill(age);
    burnAge[0] = burnAge[1] = 0;
    const events = foxes.advance(1, { burnAge, canopy: new Uint8Array(25) });
    assert.equal(events.foxBirths, age === 0 ? 1 : 0);
  }
});

test("an explicitly treeless island has no seed source or spontaneous fire after reloading", () => {
  const seed = weatherSeed("wilds");
  const initial = createEcology(seed, 32, 0).save();
  initial.canopy.fill(0);
  const island = createEcology(seed, 32, 0, initial);
  initial.canopy.fill(100);
  for (let day = 1; day <= 120; day++) {
    island.advanceTo(day);
    assert.equal(island.view().forested, 0);
    assert.equal(island.view().burning, 0);
  }
  assert(!island.save().canopy.some(Boolean));
});

test("a fire survives a restart, spreads without new ignitions and leaves land that can become forest again", () => {
  const seed = weatherSeed("wilds");
  const island = createEcology(seed, 32, 0);
  const control = createEcology(seed, 32, 0, island.save(), { wildfires: false });
  let previous = island.save();
  let resumed: ReturnType<typeof createEcology> | undefined;
  const lost = new Set<number>();
  let recovered = false;
  for (let day = 1; day <= 160; day++) {
    island.advanceTo(day);
    control.advanceTo(day);
    const current = island.save();
    const { burning, forested, ignitions, rain } = island.view();
    assert.equal(control.view().rain, rain);
    assert.equal(control.view().burning, 0);
    assert.equal(forested, current.canopy.filter(n => n >= FOREST).length);
    assert.equal(burning, current.burnAge.filter(n => n === 1).length);
    assert(ignitions <= burning);
    if (!lost.size && !burning) assert.deepEqual(current, control.save());
    if (!resumed && burning && !ignitions) {
      resumed = createEcology(seed, 32, previous.day, JSON.parse(JSON.stringify(previous)));
      assert(resumed.view().burning > 0);
    }
    if (resumed) {
      resumed.advanceTo(day);
      assert.deepEqual(resumed.save(), current);
    }
    for (let i = 0; i < current.cells.length; i++) {
      if (current.burnAge[i] === 1 && previous.canopy[i]! >= FOREST) {
        assert(current.canopy[i]! < FOREST && current.cells[i]![2] === 0);
        lost.add(i);
      }
      if (lost.has(i) && current.canopy[i]! >= FOREST) recovered = true;
    }
    previous = current;
  }
  assert(resumed && recovered);
  assert(control.view().forested > island.view().forested);
});
