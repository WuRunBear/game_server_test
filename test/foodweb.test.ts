import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers } from "../game/consumers.js";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { createFoxes, foxDiagnostics } from "../game/foxes.js";
import { terrainOf, type Cell } from "../game/habitat.js";
import { createSoil, soilDiagnostics } from "../game/soil.js";
import { audit, stores } from "../tools/budget.js";

function pasture(grass: number, rabbits: number, voles: number, rabbitEnergy = 30) {
  const cells: Cell[] = [[40, 50, grass, rabbits, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, undefined, stats);
  const consumers = createConsumers(cells, soil, {
    rabbitEnergy: [rabbitEnergy * rabbits], rabbitNutrients: [4 * rabbits],
  }, stats, { voles: [voles], voleEnergy: [18 * voles], voleNutrients: [3 * voles] });
  return { cells, consumers, stats, soil };
}

test("two grazers split scarce grass once, even when the last unit cannot be divided", () => {
  for (let grass = 0; grass <= 8; grass++) {
    const { cells, consumers, stats } = pasture(grass, 4, 5);
    consumers.feed(0, 1, 1);
    const eaten = Math.min(grass, 7);
    const b = stats.voleGrazed, a = eaten - b;
    assert.equal(cells[0]![2], grass - eaten);
    assert.equal(stats.grazed, eaten);
    assert(a >= 0 && a <= 4 && b >= 0 && b <= 3);
    assert(Math.abs(a - eaten * 4 / 7) < 1);
    assert.equal(stats.rabbitDisplaced, Math.min(4, grass) - a);
    assert.equal(stats.voleDisplaced, Math.min(3, grass) - b);
    assert.equal(stats.contested, Number(grass > 0 && grass < 7));
    assert.deepEqual(consumers.at(0), {
      rabbitNutrients: 16 + a, rabbitEnergy: 80 + a * 14,
      voles: 5, voleNutrients: 15 + b, voleEnergy: 65 + b * 14,
    });
  }
  function winners() {
    return Array.from({ length: 20 }, (_, day) => {
      const { consumers, stats } = pasture(1, 1, 2);
      consumers.feed(0, 1, day);
      return stats.voleGrazed;
    });
  }
  assert.deepEqual(new Set(winners()), new Set([0, 1]));
  assert.deepEqual(winners(), winners());
});

test("vole births, migration, starvation and predation draw only from the vole layer", () => {
  const cells: Cell[] = [[40, 50, 0, 1, 0], [40, 50, 0, 1, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, undefined, stats);
  const animals = createConsumers(cells, soil, undefined, stats,
    { voles: [3, 0], voleNutrients: [9, 0], voleEnergy: [33, 0] });
  const { voles } = animals;
  assert(voles.breed(0));
  assert.equal(stats.voleBirthCost, 5);
  assert(!voles.breed(0));
  assert.equal(voles.migrate(0, 1, 2), 2);
  voles.settle(0);
  voles.settle(1);
  assert.deepEqual(animals.save(), { rabbitNutrients: [4, 4], rabbitEnergy: [30, 30],
    voles: [2, 2], voleNutrients: [5, 4], voleEnergy: [14, 14] });
  const fox = { energy: 30, nutrients: 6 };
  animals.feedFox(1, fox, 8, "vole");
  assert.deepEqual(fox, { energy: 26, nutrients: 7 });
  assert.equal(stats.voleFoxIntake, 4);
  assert.equal(soil.at(1).litter, 1);
  for (const day of [1, 2]) {
    animals.feed(1, 1, day);
    assert.equal(voles.mortality(1, 0), day - 1);
  }
  assert.equal(soil.at(1).litter, 3);
  assert.equal(stats.voleCarcasses, 2);
  assert.equal(animals.at(1).voles, 0);
  assert.equal(cells[1]![3], 1);
  assert.throws(() => animals.feedFox(1, fox, 8, "vole"), /Missing prey/);
});

function hunt(rabbits: number, rabbitEnergy: number, huntVoles = true, flooded = false) {
  const { cells, consumers, stats } = pasture(flooded ? 100 : 0, rabbits, flooded ? 1 : 8, rabbitEnergy);
  if (flooded) cells[0]![4] = 100;
  const foxes = [{ id: 1, cell: 0, age: 20, energy: 55, nutrients: 8 }];
  const pack = createFoxes(1, cells, terrainOf(cells, 1), consumers, { foxes, nextFoxId: 2 }, true, huntVoles);
  const diagnostic = foxDiagnostics();
  const result = pack.advance(1, undefined, diagnostic);
  return { result, stats, diagnostic, fox: pack.at(0), left: [cells[0]![3], consumers.at(0).voles] };
}

test("a hunter changes targets with prey condition or absence, with only one attempt per day", () => {
  const rich = hunt(8, 30), lean = hunt(8, 10), alone = hunt(0, 0);
  for (const trial of [rich, lean, alone]) {
    assert.equal(trial.diagnostic.hunts, 1);
    assert.equal(trial.result.kills + trial.result.voleKills, 1);
  }
  assert.deepEqual(rich.left, [7, 8]);
  assert.deepEqual(lean.left, [8, 7]);
  assert.deepEqual(alone.left, [0, 7]);
  assert.equal(rich.fox!.energy, 68);
  assert.equal(lean.fox!.energy, 59);
  assert.equal(lean.stats.voleOnlyKills, 0);
  assert.equal(alone.stats.voleOnlyKills, 1);
  assert.deepEqual(hunt(8, 10, false).left, [7, 8]);
  assert.equal(hunt(0, 0, false).diagnostic.hunts, 0);
  const hidden = hunt(1, 30, true, true);
  assert.equal(hidden.diagnostic.hunts, 1);
  assert.deepEqual(hidden.left, [1, 1]);
  assert.equal(hidden.fox!.energy, 47);
});

test("vole territory matters for movement and raising a cub only when voles are edible", () => {
  function simulate(huntVoles: boolean, patch: boolean) {
    const cells = Array.from({ length: 25 }, (): Cell => [40, 55, 0, 0, 0]);
    const voles = cells.map((_, i) => !patch || i === 12 ? 8 : 0);
    const animals = createConsumers(cells, createSoil(cells, 4), undefined, undefined, {
      voles, voleNutrients: voles.map(n => 3 * n), voleEnergy: voles.map(n => 18 * n),
    });
    const foxes = (patch ? [11] : [0, 1]).map((cell, i) => ({ id: i + 1, age: 20, energy: 100, nutrients: 8, cell }));
    const pack = createFoxes(4, cells, terrainOf(cells, 5), animals, { foxes, nextFoxId: 3 }, true, huntVoles);
    const events = pack.advance(1);
    return { events, foxes: pack.save().foxes };
  }
  assert.equal(simulate(true, true).foxes[0]!.cell, 12);
  assert.equal(simulate(false, false).events.foxBirths, 0);
  assert.equal(simulate(true, false).events.foxBirths, 1);
});

test("the same founders support separate competition and hunting trials with auditable reloads", () => {
  const seed = weatherSeed("wilds");
  const founders = createEcology(seed, 32, 0).save();
  const weather: number[] = [];
  for (const huntVoles of [false, true]) {
    const stats = soilDiagnostics();
    const initial = stores(founders);
    const options = { huntVoles, soilStats: stats };
    let island = createEcology(seed, 32, 0, founders, options);
    let kills = 0;
    for (let day = 1; day <= 40; day++) {
      island.advanceTo(day);
      const saved = island.save();
      if (huntVoles) assert.equal(saved.events.rain, weather[day]);
      else weather[day] = saved.events.rain;
      kills += saved.events.voleKills;
      audit(initial, saved, stats);
      if (day === 28) island = createEcology(seed, 32, day, JSON.parse(JSON.stringify(saved)), options);
    }
    assert(stats.contested > 0 && stats.rabbitDisplaced > 0 && stats.voleDisplaced > 0);
    assert.equal(kills > 0, huntVoles);
    assert.equal(stats.voleFoxIntake > 0, huntVoles);
    const unobserved = createEcology(seed, 32, 0, founders, { huntVoles });
    unobserved.advanceTo(40);
    assert.deepEqual(island.save(), unobserved.save());
  }
});
