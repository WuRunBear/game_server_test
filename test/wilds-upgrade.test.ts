import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { CYCLE } from "../game/environment.js";
import { createWilds } from "../game/wilds.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

const worldId = "old-wilds";
const scenario = createWilds(8);
const tick = 4 * CYCLE + 73;

function records() {
  const game = scenario.create({ worldId, tick: 0, playerIds: [] });
  game.advanceEmpty(0, tick);
  const current = game.save();
  const cells = current.cells.map(row => row.slice(0, 4));
  const land = cells.findIndex(row => row[0] !== 0);
  const sea = cells.findIndex(row => row[0] === 0);
  assert(land >= 0 && sea >= 0);
  // A valid old save need not match the newly generated population or water balance.
  cells[land] = [cells[land]![0]!, 100, 0, 100];
  const legacy = { ...current, version: 1, cells, events: { rain: 17, births: 3, deaths: 2, moves: 8 } };
  return { current, legacy, land, sea };
}

test("a v1 wilds save upgrades in place without advancing time or changing historical cells", async t => {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "wilds-upgrade-"));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), root);
    await rm(dir, { recursive: true, force: true });
  });
  const store = new FileStore(dir, worldId);
  const { legacy } = records();
  await store.save({ worldId, tick, version: 2, players: [], game: { id: scenario.id, state: legacy } });
  const input = await store.load();
  assert(input?.version === 2);
  const original = new World(worldId, input, scenario);
  const upgraded = original.save();
  assert.equal(upgraded.tick, tick);
  assert.deepEqual(input.game.state, legacy);
  assert.deepEqual(upgraded.game?.state, {
    ...legacy, version: 2, cells: legacy.cells.map(row => [...row, 0]),
  });

  await store.save(upgraded);
  const reloaded = await new FileStore(dir, worldId).load();
  assert(reloaded);
  const resumed = new World(worldId, reloaded, scenario);
  assert.deepEqual(resumed.save(), upgraded);
  original.advanceEmpty(2 * CYCLE);
  resumed.advanceEmpty(2 * CYCLE);
  assert.deepEqual(resumed.save(), original.save());
});

test("wilds rejects mixed row formats, invalid surface water and changes to the event schema", () => {
  const { legacy, current, land, sea } = records();
  const restore = (saved: object) => scenario.create({ worldId, tick, saved, playerIds: [] });
  const withWater = (index: number, water: unknown) => ({
    ...current,
    cells: current.cells.map((row, i) => i === index ? [...row.slice(0, 4), water] : row),
  });
  for (const n of [0, 1, 100]) assert.deepEqual(restore(withWater(land, n)).save(), withWater(land, n));
  for (const n of [-1, 101, 1.5, NaN, Infinity, null, "1"]) assert.throws(() => restore(withWater(land, n)));
  assert.throws(() => restore(withWater(sea, 1)));
  assert.throws(() => restore({ ...legacy, cells: legacy.cells.with(land, [...legacy.cells[land]!, 0]) }));
  assert.throws(() => restore({ ...current, cells: current.cells.map((row, i) => i === sea ? row.slice(0, 4) : row) }));
  for (const state of [legacy, current]) {
    assert.throws(() => restore({ ...state, events: { rain: 0, births: 0, deaths: 0 } }));
    assert.throws(() => restore({ ...state, events: { ...state.events, surface: 0 } }));
  }
});
