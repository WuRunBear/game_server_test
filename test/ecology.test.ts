import assert from "node:assert/strict";
import test from "node:test";
import type { EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { createWilds, wilds } from "../game/wilds.js";
import { World } from "../src/world.js";

const start = (worldId = "wilds", tick = 0, saved?: object) =>
  wilds.create({ worldId, tick, playerIds: [], ...(saved && { saved }) });

function sum(state: EcologySave, field: 1 | 2 | 3) {
  return state.cells.reduce((total, cell) => total + cell[field], 0);
}

test("a full climate cycle of individual ticks matches arbitrary jumps and restarts", () => {
  const world = new World("isle", undefined, wilds);
  const stopped = new World("isle", undefined, wilds);
  const target = 40 * CYCLE + 39;
  const initial = world.save();
  for (let tick = 1; tick <= target; tick++) {
    world.step();
    if (tick === CYCLE - 1) assert.deepEqual(world.save().game, initial.game);
    if (tick === CYCLE) assert.notDeepEqual(world.save().game, initial.game);
  }
  stopped.advanceEmpty(target);
  assert.deepEqual(stopped.save(), world.save());
  let split = new World("isle", initial, wilds);
  for (const length of [CYCLE - 1, 1, CYCLE, 5 * CYCLE + 77, target - 7 * CYCLE - 77]) {
    split.advanceEmpty(length);
    split = new World("isle", JSON.parse(JSON.stringify(split.save())), wilds);
  }
  assert.deepEqual(split.save(), world.save());
  assert.deepEqual(initial, new World("isle", undefined, wilds).save());
});

test("repeated observations and player presence cannot change a habitat or another world", () => {
  const id = "watch";
  const observer = new World(id, undefined, wilds);
  const quiet = new World(id, undefined, wilds);
  const { playerId } = observer.connect();
  assert.equal(observer.act(playerId, { seq: 1, name: "gather" }).code, "invalid_action");
  for (let i = 0; i < 3 * CYCLE; i++) {
    observer.step();
    if (i % 79) continue;
    const view = observer.project(playerId, observer.snapshot());
    for (const key of ["cells", "nutrients", "litter", "litterOut", "rabbitEnergy", "rabbitNutrients", "voleNutrients", "voleEnergy", "voles"]) assert(!(key in view.game!.state));
    assert(view.entities!.length > 0 && view.entities!.length < 25);
    Object.assign(view.entities![0]!, { rabbits: 1e6, nutrients: 1e6, litter: 1e6, x: 0 });
  }
  quiet.advanceEmpty(3 * CYCLE);
  assert.deepEqual(observer.save().game, quiet.save().game);
  assert.notDeepEqual(start("other").save().cells, start(id).save().cells);
});

test("drought, recovery and grazing have distinct effects in paired islands with identical rain", () => {
  const island = start();
  const clear = island.save();
  for (const cell of clear.cells) cell[3] = 0;
  clear.rabbitEnergy.fill(0);
  clear.rabbitNutrients.fill(0);
  const control = start("wilds", 0, clear);
  const samples = [island.save()];
  let totalMoves = 0;
  for (let day = 1; day <= 120; day++) {
    island.advanceEmpty((day - 1) * CYCLE, day * CYCLE);
    control.advanceEmpty((day - 1) * CYCLE, day * CYCLE);
    const state = island.save();
    const ungrazed = control.save();
    const { births, deaths, rain, moves } = state.events;
    assert.equal(sum(state, 3), sum(samples.at(-1)!, 3) + births - deaths);
    assert.equal(rain, ungrazed.events.rain);
    assert.equal(sum(ungrazed, 3), 0, "extinct rabbits cannot reappear without founders");
    totalMoves += moves;
    if (day === 75) assert(sum(state, 2) < sum(ungrazed, 2));
    for (const [z, water, grass, rabbits] of state.cells) {
      for (const n of [water, grass, rabbits]) assert(Number.isInteger(n) && n >= 0 && n <= (z ? 100 : 0));
    }
    samples.push(state);
  }
  assert(totalMoves > 0);
  assert(sum(samples[70]!, 1) < sum(samples[60]!, 1));
  assert(sum(samples[70]!, 2) < sum(samples[60]!, 2));
  assert(sum(samples[81]!, 3) < sum(samples[68]!, 3));
  assert(sum(samples[90]!, 2) > sum(samples[75]!, 2));
  assert(sum(samples[90]!, 3) > sum(samples[81]!, 3));
});

test("day-by-day predator and prey changes account for births, deaths and individual movements", () => {
  const island = start();
  let previous = island.save();
  const voles = (s: EcologySave) => s.voles.reduce((n, c) => n + c, 0);
  let totalKills = 0, totalVoleKills = 0;
  for (let day = 1; day <= 160; day++) {
    island.advanceEmpty((day - 1) * CYCLE, day * CYCLE);
    const state = island.save();
    const { kills, births, deaths, foxBirths, foxDeaths, voleKills, voleDeaths, voleBirths } = state.events;
    totalKills += kills;
    totalVoleKills += voleKills;
    assert(kills <= deaths && voleKills <= voleDeaths && kills + voleKills <= previous.foxes.length);
    assert.equal(voles(state), voles(previous) + voleBirths - voleDeaths);
    assert.equal(sum(state, 3), sum(previous, 3) + births - deaths);
    assert.equal(state.foxes.length, previous.foxes.length + foxBirths - foxDeaths);
    assert.equal(state.nextFoxId, previous.nextFoxId + foxBirths);
    assert.equal(new Set(state.foxes.map(f => f.cell)).size, state.foxes.length);
    const last = new Map(previous.foxes.map(f => [f.id, f]));
    for (const fox of state.foxes) {
      assert(fox.age < 120);
      const from = last.get(fox.id);
      if (!from) {
        assert(fox.id >= previous.nextFoxId && fox.id < state.nextFoxId);
        assert.equal(fox.age, 0);
        continue;
      }
      assert.equal(fox.age, from.age + 1);
      const dx = Math.abs(fox.cell % state.cols - from.cell % state.cols);
      const dy = Math.abs(Math.floor(fox.cell / state.cols) - Math.floor(from.cell / state.cols));
      assert(dx + dy <= 1);
    }
    previous = state;
  }
  assert(totalKills > 0 && totalVoleKills > 0);
});

test("a founding group can disperse at most one land cell on a single day", () => {
  const saved = start().save();
  saved.foxes = [];
  for (const cell of saved.cells) {
    cell[3] = 0;
    if (cell[0]) cell[2] = 80;
  }
  const origin = 16 * 32 + 16;
  saved.cells[origin]![2] = 1;
  saved.cells[origin]![3] = 9;
  saved.rabbitEnergy = saved.cells.map(c => c[3] * 30);
  saved.rabbitNutrients = saved.cells.map(c => c[3] * 4);
  const game = start("wilds", 0, saved);
  game.advanceEmpty(0, CYCLE);
  const moved = game.save();
  const adjacent = [origin - 1, origin + 1, origin + 32, origin - 32];
  assert(moved.events.moves > 0);
  assert.equal(moved.events.moves, adjacent.reduce((sum, i) => sum + moved.cells[i]![3], 0));
  assert.equal(sum(moved, 3), moved.events.moves + moved.cells[origin]![3]);
});

test("terrain, seed, clock, event totals and cell domains are validated on load", () => {
  const record = start().save();
  const reload = (saved: object) => start("wilds", 0, saved);
  const original = reload(record);
  for (const change of [
    { version: 9 }, { cols: 16 }, { seed: -1 }, { day: 2 }, { cells: [] }, { extra: 0 },
    { events: null }, { events: { ...record.events, deaths: -1 } },
  ]) assert.throws(() => reload({ ...record, ...change }), /ecology/);
  for (const bad of [[0, 0, 0, 1], [1, 1, 1, 1], null, [0, NaN, 0, 0], [0, 0, 0]]) {
    assert.throws(() => reload({ ...record, cells: [bad, ...record.cells.slice(1)] }), /cell/);
  }
  record.cells[500]![1] = 999;
  record.events.moves = -10;
  record.nutrients.fill(0);
  record.litter.fill(99);
  const detached = original.save();
  detached.nutrients.fill(0);
  detached.litter.fill(99);
  assert.deepEqual(original.save(), start().save());
  assert.throws(() => original.advanceEmpty(1, 2), /interval/);
  assert.throws(() => original.advanceEmpty(0, -1), /interval/);
  assert.throws(() => createWilds(8.5), /grid/);
});
