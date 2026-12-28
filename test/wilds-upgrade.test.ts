import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { createWilds } from "../game/wilds.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

const worldId = "old-wilds";
const scenario = createWilds(8);
const tick = 4 * CYCLE + 73;
const noFoxEvents = { kills: 0, foxBirths: 0, foxDeaths: 0, foxMoves: 0 };
const restore = (saved: object) => scenario.create({ worldId, tick, saved, playerIds: [] });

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
  return { initial, current, legacy, wet, tracked, land, sea };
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

for (const version of [1, 2, 3]) {
  test(`v${version} preserves history and starts with the day-zero forest and no fire`, async t => {
    const store = await temporaryStore(t);
    const { legacy, wet, tracked, initial } = records();
    const source = version === 1 ? legacy : version === 2 ? wet : tracked;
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
      ...source, version: 4, cells, canopy: initial.canopy, burnAge: cells.map(() => 0),
      events: { ...noFoxEvents, ...source.events, ignitions: 0 },
      ...(version < 3 && { foxes, nextFoxId }),
    });
    assert(foxes.length > 0);
    for (const [i, fox] of foxes.entries()) {
      assert(fox.id > (foxes[i - 1]?.id ?? 0) && fox.id < nextFoxId);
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
    assert.deepEqual(resumed.save(), original.save());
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
  assert.deepEqual(upgraded, { ...empty, version: 4, canopy: initial.canopy,
    burnAge: empty.cells.map(() => 0), events: { ...empty.events, ignitions: 0 } });
  const game = restore(upgraded);
  game.advanceEmpty(tick, tick + 15 * CYCLE);
  const later = game.save();
  assert.deepEqual(later.foxes, []);
  assert.equal(later.nextFoxId, 91);
  assert.equal(later.events.foxBirths, 0);
});

test("wilds rejects mixed row formats, invalid surface water and changes to the event schema", () => {
  const { legacy, wet, tracked, current, land, sea } = records();
  const withWater = (index: number, water: unknown) => ({
    ...current,
    cells: current.cells.map((row, i) => i === index ? [...row.slice(0, 4), water] : row),
  });
  for (const n of [0, 1, 100]) assert.deepEqual(restore(withWater(land, n)).save(), withWater(land, n));
  for (const n of [-1, 101, 1.5, NaN, Infinity, null, "1"]) assert.throws(() => restore(withWater(land, n)));
  assert.throws(() => restore({ ...legacy, cells: legacy.cells.with(land, [...legacy.cells[land]!, 0]) }));
  for (const state of [wet, tracked, current]) {
    assert.throws(() => restore({ ...state, cells: state.cells.map((row, i) => i === sea ? row.slice(0, 4) : row) }));
    assert.throws(() => restore({ ...state, cells: state.cells.map((row, i) => i === sea ? [0, 0, 0, 0, 1] : row) }));
  }
  for (const state of [legacy, wet, tracked, current]) {
    assert.throws(() => restore({ ...state, events: { rain: 0, births: 0, deaths: 0 } }));
    assert.throws(() => restore({ ...state, events: { ...state.events, surface: 0 } }));
  }
});

test("v3 and v4 validate fox identity order, occupancy, lifetime, energy and event totals", () => {
  const { current, tracked, land, sea } = records();
  const other = current.cells.findIndex(([elevation], i) => elevation > 0 && i !== land);
  const first = { id: 2, cell: land, age: 0, energy: 100 };
  const last = { id: 7, cell: other, age: 119, energy: 1 };
  const events = { ...current.events, ...noFoxEvents };
  const valid = { ...current, events, foxes: [first, last], nextFoxId: 9 };
  assert.deepEqual(restore(valid).save(), valid);
  const reject = (patch: object) => {
    for (const state of [tracked, valid]) {
      assert.throws(() => restore({ ...state, foxes: valid.foxes, nextFoxId: valid.nextFoxId, ...patch }));
    }
  };
  for (const nextFoxId of [0, 7, 9.5, Number.MAX_SAFE_INTEGER + 1]) reject({ nextFoxId });
  for (const foxes of [null, [null], [last, first], [first, { ...last, id: first.id }],
    [first, { ...last, cell: first.cell }]]) reject({ foxes });
  for (const patch of [
    { id: 0 }, { id: 1.5 }, { cell: sea }, { cell: -1 }, { cell: current.cells.length }, { cell: land + 0.5 },
    { age: -1 }, { age: 120 }, { age: 0.5 }, { energy: 0 }, { energy: 101 }, { energy: 10.5 }, { extra: 1 },
  ]) reject({ foxes: [{ ...first, ...patch }] });
  for (const state of [tracked, valid]) {
    const invalidEvents = (patch: object) => assert.throws(() => restore({ ...state, events: { ...state.events, ...patch } }));
    for (const key of Object.keys(noFoxEvents)) {
      for (const n of [-1, 0.5]) invalidEvents({ [key]: n });
    }
    invalidEvents({ deaths: 0, kills: 1 });
    invalidEvents({ foxBirths: 3 });
  }
});

test("v4 validates both land layers, ignition counts and version boundaries", () => {
  const { current, legacy, wet, tracked, land, sea } = records();
  const { canopy, burnAge, events, ...base } = current;
  const fire = { ...base, canopy, burnAge: burnAge.map((_, i) => i === land ? 1 : 0), events: { ...events, ignitions: 1 } };
  assert.deepEqual(restore(fire).save(), fire);
  assert.throws(() => restore({ ...base, events, canopy }));
  assert.throws(() => restore({ ...base, events, burnAge }));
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
