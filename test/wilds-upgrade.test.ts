import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { terrainOf } from "../game/habitat.js";
import { CELL, createWilds } from "../game/wilds.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

const worldId = "old-wilds";
const scenario = createWilds(8);
const tick = 4 * CYCLE + 73;
const noFoxEvents = { kills: 0, foxBirths: 0, foxDeaths: 0, foxMoves: 0 };
const noVoleEvents = { voleBirths: 0, voleDeaths: 0, voleMoves: 0, voleKills: 0 };
const restore = (saved: object) => scenario.create({ worldId, tick, saved, playerIds: [] });

function noVoles(cells: number[][]) {
  return { voles: cells.map(() => 0), voleNutrients: cells.map(() => 0), voleEnergy: cells.map(() => 0) };
}

function records() {
  const game = scenario.create({ worldId, tick: 0, playerIds: [] });
  const initial = game.save();
  game.advanceEmpty(0, tick);
  const current = game.save();
  const cells = current.cells.map(row => row.slice(0, 4));
  const land = cells.findIndex(row => row[0] !== 0);
  const sea = cells.findIndex(row => row[0] === 0);
  assert(land >= 0 && sea >= 0);
  // A valid old save need not match the newly generated population or water balance.
  cells[land] = [cells[land]![0]!, 100, 0, 100];
  const { seed, cols, day } = current;
  const legacy = { version: 1, seed, cols, day, cells, events: { rain: 17, births: 3, deaths: 2, moves: 8 } };
  const wet = { ...legacy, version: 2, cells: cells.map((row, i) => [...row, row[0] ? 1 + i % 20 : 0]) };
  const tracked = {
    ...wet, version: 3, foxes: [{ id: 27, cell: land, age: 13, energy: 71 }], nextFoxId: 58,
    events: { ...wet.events, ...noFoxEvents, kills: 1, foxMoves: 1 },
  };
  const wooded = {
    ...tracked, version: 4, canopy: initial.canopy.with(land, 7), burnAge: cells.map((_, i) => i === land ? 1 : 0),
    events: { ...tracked.events, ignitions: 1 },
  };
  const soil = { ...wooded, version: 5, nutrients: initial.nutrients.with(land, 0), litter: initial.litter.with(land, 173) };
  const reserves = {
    ...soil, version: 6, rabbitNutrients: cells.map(row => 3 * row[3]!), rabbitEnergy: cells.map(row => 19 * row[3]!),
    foxes: soil.foxes.map(fox => ({ ...fox, nutrients: 5 })),
  };
  const web = {
    ...reserves, version: 7, events: { ...reserves.events, ...noVoleEvents, voleBirths: 1, voleMoves: 2 },
    voles: cells.map((_, i) => i === land ? 2 : 0), voleEnergy: cells.map((_, i) => i === land ? 36 : 0),
    voleNutrients: cells.map((_, i) => i === land ? 7 : 0),
  };
  return { initial, current, legacy, wet, tracked, wooded, soil, reserves, web, land, sea };
}

async function temporaryStore(t: TestContext) {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "wilds-upgrade-"));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), root);
    await rm(dir, { recursive: true, force: true });
  });
  return new FileStore(dir, worldId);
}

for (const version of [1, 2, 3, 4, 5, 6, 7]) {
  test(`v${version} preserves history and initializes missing stocks once without inventing runoff`, async t => {
    const store = await temporaryStore(t);
    const { legacy, wet, tracked, wooded, soil, reserves, web, initial } = records();
    const source = ([legacy, wet, tracked, wooded, soil, reserves, web] as const)[version - 1]!;
    await store.save({ worldId, tick, version: 2, players: [], game: { id: scenario.id, state: source } });
    const input = await store.load();
    assert(input?.version === 2);
    const original = new World(worldId, input, scenario);
    const upgraded = original.save();
    assert(upgraded.version === 2 && upgraded.tick === tick);
    assert.deepEqual(input.game.state, source);
    const { foxes, nextFoxId } = upgraded.game.state as EcologySave;
    const cells = version === 1 ? source.cells.map(row => [...row, 0]) : source.cells;
    assert.deepEqual(upgraded.game.state, {
      canopy: initial.canopy, burnAge: cells.map(() => 0), nutrients: initial.nutrients, litter: initial.litter,
      rabbitNutrients: cells.map(row => 4 * row[3]!), rabbitEnergy: cells.map(row => 30 * row[3]!),
      ...noVoles(cells), ...source, version: 8, cells, litterOut: cells.map(() => 0),
      events: { ...noFoxEvents, ignitions: 0, ...noVoleEvents, ...source.events },
      ...("foxes" in source ? { foxes: source.foxes.map(f => ({ nutrients: 8, ...f })) } : { foxes, nextFoxId }),
    });
    assert(foxes.length > 0);
    for (const [i, fox] of foxes.entries()) {
      assert(fox.id > (foxes[i - 1]?.id ?? 0) && fox.id < nextFoxId);
      assert.equal(fox.nutrients, version >= 6 ? 5 : 8);
      assert(cells[fox.cell]![0] && cells[fox.cell]![4]! <= 20);
    }
    assert.equal(new Set(foxes.map(f => f.cell)).size, foxes.length);
    assert.deepEqual(restore(source).save(), upgraded.game.state);

    await store.save(upgraded);
    const reloaded = await store.load();
    assert(reloaded);
    const resumed = new World(worldId, reloaded, scenario);
    assert.deepEqual(resumed.save(), upgraded);
    original.advanceEmpty(2 * CYCLE);
    resumed.advanceEmpty(2 * CYCLE);
    const later = resumed.save();
    assert.deepEqual(later, original.save());
    assert(later.version === 2);
    const state = later.game.state as EcologySave;
    assert.notDeepEqual(state.nutrients, initial.nutrients);
    if (version < 7) {
      assert(state.voles.every(n => n === 0));
      assert.equal(state.events.voleBirths, 0);
    }
    assert.deepEqual(new World(worldId, later, scenario).save(), later);
  });
}

test("founders need prey and unflooded land, and an empty v3 population stays extinct", async t => {
  const { initial, legacy, wet, tracked } = records();
  for (const source of [legacy, wet]) {
    const cells = source.cells.map(row => row.with(3, 0));
    assert.deepEqual(restore({ ...source, cells }).save().foxes, []);
  }
  const flooded = wet.cells.map(row => row[0] ? row.with(4, 21) : row);
  assert.deepEqual(restore({ ...wet, cells: flooded }).save().foxes, []);
  const store = await temporaryStore(t);
  const empty = { ...tracked, foxes: [], nextFoxId: 91, events: { ...tracked.events, ...noFoxEvents } };
  await store.save({ worldId, tick, version: 2, players: [], game: { id: scenario.id, state: empty } });
  const record = await store.load();
  assert(record?.version === 2);
  const upgraded = restore(record.game.state).save();
  assert.deepEqual(upgraded, { ...empty, version: 8, canopy: initial.canopy, ...noVoles(empty.cells),
    litterOut: empty.cells.map(() => 0),
    nutrients: initial.nutrients, litter: initial.litter,
    rabbitNutrients: empty.cells.map(row => 4 * row[3]!), rabbitEnergy: empty.cells.map(row => 30 * row[3]!),
    burnAge: empty.cells.map(() => 0), events: { ...empty.events, ignitions: 0, ...noVoleEvents } });
  const game = restore(upgraded);
  game.advanceEmpty(tick, tick + 15 * CYCLE);
  const later = game.save();
  assert.deepEqual(later.foxes, []);
  assert.equal(later.nextFoxId, 91);
  assert.equal(later.events.foxBirths, 0);
});

test("v5 through v7 cap total surface stocks while v8 separates litter from the grass and nutrient budget", () => {
  const { initial, current, legacy, wet, tracked, wooded, soil, reserves, web, land, sea } = records();
  const { nutrients, litter } = current;
  assert.deepEqual(initial.nutrients, initial.cells.map(([height]) => height ? 80 : 0));
  assert.deepEqual(initial.litter, initial.cells.map(() => 0));
  for (const old of [legacy, wet, tracked, wooded]) {
    for (const extra of [{ nutrients }, { litter }, { nutrients, litter }]) {
      assert.throws(() => restore({ ...old, ...extra }));
    }
  }
  for (const state of [soil, reserves, web, current]) {
    const { nutrients, litter, ...base } = state;
    for (const missing of [base, { ...base, litter }, { ...base, nutrients }]) assert.throws(() => restore(missing));
    const available = 200 - state.cells[land]![2]!;
    for (const key of ["nutrients", "litter"] as const) {
      const layer = state[key];
      const other = key === "nutrients" ? "litter" : "nutrients";
      const record = (n: unknown) => ({ ...state,
        [key]: layer.map((v, i) => i === land ? n : v), [other]: state[other].with(land, 13),
      });
      const max = state.version < 8 ? available - 13 : key === "litter" ? 0xffff_ffff : available;
      for (const n of [0, max]) assert.deepEqual(restore(record(n)).save()[key], layer.with(land, n));
      for (const n of [-1, max + 1, 0.5, NaN, Infinity, "1", null]) assert.throws(() => restore(record(n)));
      for (const bad of [null, layer.slice(1), [...layer, 0], layer.with(sea, 1)]) {
        assert.throws(() => restore({ ...state, [key]: bad }));
      }
    }
  }
});

test("v8 requires a complete outflow layer confined to land with an outlet", () => {
  const { initial, current, legacy, wet, tracked, wooded, soil, reserves, web, sea } = records();
  const { litterOut, ...missing } = current;
  const land = terrainOf(current.cells, current.cols);
  const basin = land.find(site => site.i === site.drain);
  const source = land.find(site => site.i !== site.drain && current.cells[site.drain]![0]);
  assert(basin && source);
  assert.deepEqual(initial.litterOut, initial.cells.map(() => 0));
  assert.throws(() => restore(missing));
  for (const old of [legacy, wet, tracked, wooded, soil, reserves, web]) {
    assert.throws(() => restore({ ...old, litterOut }));
  }
  for (const invalid of [null, litterOut.slice(1), [...litterOut, 0], litterOut.with(sea, 1), litterOut.with(basin.i, 1)]) {
    assert.throws(() => restore({ ...current, litterOut: invalid }));
  }
  for (const n of [-1, 0.5, 51, 256, NaN, Infinity, "1", null]) {
    assert.throws(() => restore({ ...current, litterOut: litterOut.map((v, i) => i === source.i ? n : v) }));
  }
  const largest = { ...current, litterOut: litterOut.with(source.i, 50) };
  assert.deepEqual(restore(largest).save(), largest);
});

test("a restored outflow is visible history and never a second deposit or withdrawal", () => {
  const { current } = records();
  const land = terrainOf(current.cells, current.cols);
  const inland = land.find(t => t.i !== t.drain && current.cells[t.drain]![0]);
  const coast = land.find(t => !current.cells[t.drain]![0]);
  assert(inland && coast);
  const blank = { ...current, litterOut: current.cells.map(() => 0) };
  const saved = { ...current, litterOut: blank.litterOut.with(inland.i, 17).with(coast.i, 4) };
  const expected = structuredClone(saved);
  const game = restore(saved), control = restore(blank);
  saved.litterOut.fill(0);
  game.save().litterOut.fill(0);
  const point = { id: "observer", x: 0, y: 0 };
  const view = game.nearby(point, scenario.size * 2);
  assert.equal(game.view().litterMoved, 21);
  assert.equal(game.view().litterToSea, 4);
  assert.equal(view.find(cell => cell.id === "h" + inland.i)!.litterOut, 17);
  assert.equal(view.find(cell => cell.id === "h" + inland.drain)!.litterIn, 17);
  assert.equal(view.reduce((sum, cell) => sum + cell.litterIn, 0), 17);
  assert.deepEqual(game.save(), expected);
  for (const island of [game, control]) island.advanceEmpty(tick, tick + CYCLE);
  assert.deepEqual(game.save(), control.save());
  assert.deepEqual(game.view(), control.view());
  assert.deepEqual(game.nearby(point, scenario.size * 2), control.nearby(point, scenario.size * 2));
});

test("animal stocks match the local population and old saves cannot contain partial v6 data", () => {
  const { initial, legacy, wet, tracked, wooded, soil, reserves, land, sea } = records();
  assert.deepEqual(initial.rabbitNutrients, initial.cells.map(row => 4 * row[3]));
  assert.deepEqual(initial.rabbitEnergy, initial.cells.map(row => 30 * row[3]));
  assert(initial.foxes.length > 0 && initial.foxes.every(f => f.nutrients === 8));
  const saved = restore(soil).save();
  const { rabbitNutrients, rabbitEnergy } = saved;
  for (const old of [legacy, wet, tracked, wooded, soil]) {
    for (const extra of [{ rabbitNutrients }, { rabbitEnergy }, { rabbitNutrients, rabbitEnergy }]) {
      assert.throws(() => restore({ ...old, ...extra }));
    }
    if ("foxes" in old) assert.throws(() => restore({ ...old, foxes: saved.foxes }));
  }
  for (const state of [reserves, saved]) {
    const { rabbitNutrients, rabbitEnergy, ...base } = state;
    for (const missing of [base, { ...base, rabbitNutrients }, { ...base, rabbitEnergy }, { ...state, foxes: soil.foxes }]) {
      assert.throws(() => restore(missing));
    }
  }
  const n = saved.cells[land]![3];
  assert.equal(n, 100);
  const empty = saved.cells.findIndex(row => row[0] && !row[3]);
  assert(empty >= 0);
  for (const [key, max] of [["rabbitNutrients", 6], ["rabbitEnergy", 40]] as const) {
    const layer = saved[key];
    for (const value of [n, n * max]) {
      const record: EcologySave = { ...saved, [key]: layer.with(land, value) };
      assert.deepEqual(restore(record).save(), record);
    }
    for (const bad of [null, layer.slice(1), [...layer, 0], layer.with(sea, 1), layer.with(empty, 1)]) {
      assert.throws(() => restore({ ...saved, [key]: bad }));
    }
    for (const value of [-1, n - 1, n * max + 1, n + 0.5, NaN, Infinity, String(n), null]) {
      assert.throws(() => restore({ ...saved, [key]: layer.map((v, i) => i === land ? value : v) }));
    }
  }
  for (const nutrients of [0, 13, 1.5, NaN, Infinity, "8", null]) {
    assert.throws(() => restore({ ...saved, foxes: [{ ...saved.foxes[0], nutrients }] }));
  }
});

test("vole populations require complete land-bound stocks with matching nutrients and energy", () => {
  const { legacy, wet, tracked, wooded, soil, reserves, land, sea } = records();
  const saved = restore(reserves).save();
  const { voles, voleEnergy, voleNutrients } = saved;
  for (const old of [legacy, wet, tracked, wooded, soil, reserves]) {
    for (const extra of [{ voles }, { voleEnergy }, { voleNutrients }, { voles, voleEnergy, voleNutrients }]) {
      assert.throws(() => restore({ ...old, ...extra }));
    }
    assert.throws(() => restore({ ...old, events: { ...old.events, ...noVoleEvents } }));
  }
  for (const key of ["voles", "voleEnergy", "voleNutrients"] as const) {
    const { [key]: layer, ...missing } = saved;
    assert.throws(() => restore(missing));
    for (const bad of [null, layer.slice(1), [...layer, 0], layer.with(land, 1)]) {
      assert.throws(() => restore({ ...saved, [key]: bad }));
    }
  }
  const populated = (i: number, count: number) => ({
    ...saved, voles: voles.with(i, count), voleEnergy: voleEnergy.with(i, count), voleNutrients: voleNutrients.with(i, count),
  });
  assert.throws(() => restore(populated(sea, 1)));
  assert.throws(() => restore(populated(land, 101)));
  const full = populated(land, 100);
  assert.deepEqual(restore(full).save(), full);
  for (const value of [-1, 99.5, NaN, Infinity, "100", null]) {
    assert.throws(() => restore({ ...full, voles: voles.map((n, i) => i === land ? value : n) }));
  }
  for (const [key, max] of [["voleNutrients", 400], ["voleEnergy", 2400]] as const) {
    const layer = full[key];
    const upper = { ...full, [key]: layer.with(land, max) };
    assert.deepEqual(restore(upper).save(), upper);
    for (const value of [-1, 99, max + 1, 100.5, NaN, Infinity, "100", null]) {
      assert.throws(() => restore({ ...full, [key]: layer.map((n, i) => i === land ? value : n) }));
    }
  }
});

test("non-default animal reserves survive restart and stay isolated from save and view mutations", () => {
  const { soil, land } = records();
  const saved = restore(soil).save();
  saved.rabbitNutrients[land] = 365;
  saved.rabbitEnergy[land] = 3701;
  saved.voles[land] = 7;
  saved.voleNutrients[land] = 19;
  saved.voleEnergy[land] = 81;
  saved.foxes[0]!.nutrients = 3;
  const expected = structuredClone(saved);
  const game = restore(saved);
  for (const copy of [saved, game.save()]) {
    copy.rabbitNutrients.fill(0);
    copy.rabbitEnergy.fill(0);
    copy.voles.fill(0);
    copy.voleNutrients.fill(0);
    copy.voleEnergy.fill(0);
    copy.foxes[0]!.nutrients = 11;
  }
  const point = { id: "visitor", x: (land % saved.cols + 0.5) * CELL, y: (Math.floor(land / saved.cols) + 0.5) * CELL };
  const cell = game.nearby(point, 1)[0]!;
  assert.equal(cell.rabbitNutrients, 365);
  assert.equal(cell.rabbitEnergy, 3701);
  assert.equal(cell.voles, 7);
  assert.equal(cell.voleNutrients, 19);
  assert.equal(cell.voleEnergy, 81);
  assert.equal(cell.fox?.nutrients, 3);
  Object.assign(cell, { rabbitNutrients: 0, rabbitEnergy: 0, voles: 0, voleNutrients: 0, voleEnergy: 0 });
  cell.fox!.nutrients = 1;
  assert.deepEqual(game.save(), expected);
  const replay = restore(JSON.parse(JSON.stringify(expected)));
  assert.deepEqual(replay.save(), expected);
  replay.advanceEmpty(tick, tick + 5 * CYCLE);
  game.advanceEmpty(tick, tick + 5 * CYCLE);
  assert.deepEqual(replay.save(), game.save());
});

test("wilds rejects mixed row formats, invalid surface water and changes to the event schema", () => {
  const { legacy, wet, tracked, wooded, soil, reserves, current, land, sea } = records();
  const withWater = (index: number, water: unknown) => ({
    ...current,
    cells: current.cells.map((row, i) => i === index ? [...row.slice(0, 4), water] : row),
  });
  for (const n of [0, 1, 100]) assert.deepEqual(restore(withWater(land, n)).save(), withWater(land, n));
  for (const n of [-1, 101, 1.5, NaN, Infinity, null, "1"]) assert.throws(() => restore(withWater(land, n)));
  assert.throws(() => restore({ ...legacy, cells: legacy.cells.with(land, [...legacy.cells[land]!, 0]) }));
  for (const state of [wet, tracked, wooded, soil, reserves, current]) {
    assert.throws(() => restore({ ...state, cells: state.cells.map((row, i) => i === sea ? row.slice(0, 4) : row) }));
    assert.throws(() => restore({ ...state, cells: state.cells.map((row, i) => i === sea ? [0, 0, 0, 0, 1] : row) }));
  }
  for (const state of [legacy, wet, tracked, wooded, soil, reserves, current]) {
    assert.throws(() => restore({ ...state, events: { rain: 0, births: 0, deaths: 0 } }));
    assert.throws(() => restore({ ...state, events: { ...state.events, surface: 0 } }));
  }
});

test("v3 through v8 validate fox identity order, occupancy, lifetime, energy and event totals", () => {
  const { current, tracked, wooded, soil, reserves, web, land, sea } = records();
  const other = current.cells.findIndex(([elevation], i) => elevation > 0 && i !== land);
  for (const source of [tracked, wooded, soil, reserves, web, current]) {
    const first = { id: 2, cell: land, age: 0, energy: 100, ...(source.version >= 6 && { nutrients: 1 }) };
    const last = { id: 7, cell: other, age: 119, energy: 1, ...(source.version >= 6 && { nutrients: 12 }) };
    const events = { ...source.events, ...noFoxEvents, ...(source.version >= 7 && { voleKills: 0 }) };
    const state = { ...source, events, foxes: [first, last], nextFoxId: 9 };
    const restored = restore(state).save();
    assert.deepEqual(restored.foxes, state.foxes.map(f => ({ nutrients: 8, ...f })));
    if (source.version === 8) assert.deepEqual(restored, state);
    const reject = (patch: object) => assert.throws(() => restore({ ...state, ...patch }));
    for (const nextFoxId of [0, 7, 9.5, Number.MAX_SAFE_INTEGER + 1]) reject({ nextFoxId });
    for (const foxes of [null, [null], [last, first], [first, { ...last, id: first.id }],
      [first, { ...last, cell: first.cell }]]) reject({ foxes });
    for (const patch of [
      { id: 0 }, { id: 1.5 }, { cell: sea }, { cell: -1 }, { cell: current.cells.length }, { cell: land + 0.5 },
      { age: -1 }, { age: 120 }, { age: 0.5 }, { energy: 0 }, { energy: 101 }, { energy: 10.5 }, { extra: 1 },
    ]) reject({ foxes: [{ ...first, ...patch }] });
    const invalidEvents = (patch: object) => assert.throws(() => restore({ ...state, events: { ...state.events, ...patch } }));
    for (const key of Object.keys(noFoxEvents)) {
      for (const n of [-1, 0.5]) invalidEvents({ [key]: n });
    }
    invalidEvents({ deaths: 0, kills: 1 });
    invalidEvents({ foxBirths: 3 });
  }
});

test("v6 through v8 can record the last hunter dying after a kill", () => {
  const { soil, reserves } = records();
  const events = { ...soil.events, kills: 1, foxDeaths: 1 };
  assert.throws(() => restore({ ...soil, foxes: [], events }));
  const old = { ...reserves, foxes: [], events };
  const web = { ...old, version: 7, ...noVoles(old.cells), events: { ...events, ...noVoleEvents } };
  const saved = { ...web, version: 8, litterOut: old.cells.map(() => 0) };
  assert.deepEqual(restore(old).save(), saved);
  assert.deepEqual(restore(web).save(), saved);
  assert.deepEqual(restore(saved).save(), saved);
  for (const state of [old, web, saved]) {
    assert.throws(() => restore({ ...state, events: { ...state.events, kills: 2 } }));
    assert.throws(() => restore({ ...state, events: { ...state.events, foxDeaths: 0 } }));
  }
});

test("kills count per prey species but only allow one kill per hunter in total", () => {
  const { reserves } = records();
  const saved = restore(reserves).save();
  const events = { ...saved.events, kills: 0, voleKills: 1, voleDeaths: 1 };
  const record = (patch: object) => ({ ...saved, events: { ...events, ...patch } });
  const both = record({ kills: 1, foxDeaths: 1 });
  assert.deepEqual(restore(both).save(), both);
  const last = { ...record({ foxDeaths: 1 }), foxes: [] };
  assert.deepEqual(restore(last).save(), last);
  for (const patch of [{ kills: 1 }, { voleDeaths: 0 }, { foxBirths: 1 }, { voleKills: 2, voleDeaths: 2 }]) {
    assert.throws(() => restore(record(patch)));
  }
  for (const key of Object.keys(noVoleEvents) as (keyof typeof noVoleEvents)[]) {
    const { [key]: value, ...missing } = events;
    assert.throws(() => restore({ ...saved, events: missing }));
    for (const n of [-1, 0.5, NaN, Infinity, String(value), null, saved.cells.length * 100 + 1]) {
      assert.throws(() => restore(record({ [key]: n })));
    }
  }
});

test("v4 through v8 validate both forest layers, ignition counts and version boundaries", () => {
  const { current, legacy, wet, tracked, wooded, soil, reserves, web, land, sea } = records();
  const { canopy, burnAge, events, ...base } = current;
  const fire = { ...base, canopy, burnAge: burnAge.map((_, i) => i === land ? 1 : 0), events: { ...events, ignitions: 1 } };
  assert.deepEqual(restore(fire).save(), fire);
  assert.throws(() => restore({ ...base, events, canopy }));
  assert.throws(() => restore({ ...base, events, burnAge }));
  for (const old of [wooded, soil, reserves, web]) {
    assert.throws(() => restore({ ...old, canopy: null }));
    assert.throws(() => restore({ ...old, burnAge: canopy.map(() => 0) }));
  }
  for (const [key, max] of [["canopy", 100], ["burnAge", 12]] as const) {
    const values = current[key].map(() => 0);
    const record = (layer: unknown) => ({ ...current, [key]: layer, events: { ...events, ignitions: 0 } });
    for (const n of [0, max]) assert.deepEqual(restore(record(values.with(land, n))).save()[key], values.with(land, n));
    for (const invalid of [null, values.slice(1), [...values, 0], values.with(sea, 1)]) {
      assert.throws(() => restore(record(invalid)));
    }
    for (const n of [-1, max + 1, 0.5, NaN, Infinity, "1", null]) {
      assert.throws(() => restore(record(values.map((v, i) => i === land ? n : v))));
    }
  }
  for (const ignitions of [-1, 0.5, 2]) {
    assert.throws(() => restore({ ...fire, events: { ...events, ignitions } }));
  }
  assert.throws(() => restore({ ...current, events: tracked.events }));
  for (const old of [legacy, wet, tracked]) {
    assert.throws(() => restore({ ...old, canopy }));
    assert.throws(() => restore({ ...old, burnAge }));
    assert.throws(() => restore({ ...old, events: { ...old.events, ignitions: 0 } }));
  }
});
