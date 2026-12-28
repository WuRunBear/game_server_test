import assert from "node:assert/strict";
import { test } from "node:test";
import { island } from "../game/island.js";
import { World } from "../src/world.js";

const a = { id: "a", x: 400, y: 400 };
const b = { id: "b", x: 412, y: 416 };
const playerIds = [a.id, b.id];
const start = (saved?: object, tick = 0) => island.create({ playerIds, tick, ...(saved && { saved }) });

test("every carried item can be left for someone else, and rejected actions conserve supplies", () => {
  const saved = start().save();
  Object.assign(saved.players[0]!, { berries: 1, wood: 1, crab: 1 });
  Object.assign(saved.players[1]!, { berries: 3, wood: 3, crab: 1 });
  const game = start(saved);
  for (const item of ["berries", "wood", "crab"] as const) {
    const drop = { seq: 1, name: "drop", item };
    assert.equal(game.act(0, { ...a, x: 0 }, drop), "not_on_land");
    assert.equal(game.act(0, a, { ...drop, target: "b" }), "invalid_target");
    assert.equal(game.act(0, a, drop), "ok");
    assert.equal(game.act(0, a, drop), "no_item");
    const target = game.nearby(a, 0).find(obj => obj.item === item)!.id;
    const pickup = { seq: 2, name: "pickup", target };
    const before = game.save();
    assert.equal(game.act(0, { ...b, x: 580 }, pickup), "not_found");
    assert.equal(game.act(0, { ...b, x: 413 }, pickup), "too_far");
    assert.equal(game.act(0, b, pickup), "bag_full");
    assert.deepEqual(game.save(), before);
    assert.equal(game.act(0, b, drop), "ok");
    assert.equal(game.act(0, b, pickup), "ok");
    assert.equal(game.act(0, a, pickup), "not_found");
    assert.equal(game.personal(b.id)[item], saved.players[1]![item]);
    assert.equal(game.personal(a.id)[item], 0);
  }
  for (const item of ["__proto__", "tokenHash", "health", "id", "toString"]) {
    assert.equal(game.act(0, a, { seq: 1, name: "drop", item }), "invalid_item");
    assert.equal(game.act(0, a, { seq: 1, name: "eat", item }), "invalid_item");
  }
  assert.equal(game.act(0, a, { seq: 1, name: "pickup" }), "invalid_target");
  assert.equal(game.save().objects.entries.length, 3);
});

test("a tidal beach drop persists at high tide, IDs survive deletion and saved copies stay detached", () => {
  const game = start();
  const beach = { ...a, x: 206, y: 415 };
  const drop = { seq: 2, name: "drop", item: "berries" };
  assert.equal(game.act(0, a, { seq: 1, name: "gather", target: "bush" }), "ok");
  assert.equal(game.act(0, beach, drop), "ok");
  game.advanceEmpty(0, 300);
  const expected = { id: "e1", kind: "drop", x: 206, y: 415, item: "berries" };
  const saved = game.save();
  const restored = start(saved, 300);
  saved.objects.entries[0]!.x = 0;
  restored.nearby(beach, 0)[0]!.x = 1;
  assert.deepEqual(game.nearby(beach, 0), [expected]);
  assert.deepEqual(restored.nearby(beach, 0), [expected]);
  assert.equal(restored.act(300, beach, { seq: 3, name: "pickup", target: "e1" }), "ok");
  const again = start(restored.save(), 300);
  assert.equal(again.act(300, beach, drop), "not_on_land");
  assert.equal(again.act(300, a, drop), "ok");
  assert.equal(again.nearby(a, 0)[0]!.id, "e2");
  assert.deepEqual(start().nearby(a, 800), []);
});

test("v4 imports an empty object index and v5 refuses corrupt IDs, items or coordinates", () => {
  const current = start().save();
  const { objects, ...legacy } = current;
  assert.deepEqual(start({ ...legacy, version: 4 }).save(), current);
  assert.throws(() => start(legacy), /island/);
  assert.throws(() => start({ ...current, version: 4 }), /island/);
  const entry = { kind: "drop", id: "e1", item: "wood", x: 400, y: 400 };
  const valid = { nextId: 2, entries: [entry] };
  for (const invalid of [
    null, {}, [], { ...objects, extra: true }, { ...valid, entries: {} },
    ...[0, 1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(nextId => ({ ...valid, nextId })),
    { ...valid, entries: [entry, entry] }, { ...valid, entries: [null] },
    ...[{ id: "e0" }, { id: "e01" }, { id: "a" }, { id: 1 }, { kind: "other" },
      { item: "health" }, { x: Infinity }, { y: -1 }, { x: 0 }, { x: "400" }, { extra: 1 },
    ].map(change => ({ ...valid, entries: [{ ...entry, ...change }] })),
  ]) assert.throws(() => start({ ...current, objects: invalid }), /island/);
});

test("a crowded area never consumes a refused drop", () => {
  const game = start();
  for (let i = 0; i <= 32; i++) {
    const tick = i * 100;
    game.advanceEmpty(Math.max(0, tick - 100), tick);
    assert.equal(game.act(tick, a, { seq: 1, name: "gather", target: "bush" }), "ok");
    assert.equal(game.act(tick, a, { seq: 2, name: "drop", item: "berries" }), i < 32 ? "ok" : "ground_full");
  }
  assert.equal(game.personal(a.id).berries, 1);
  assert.equal(game.save().objects.nextId, 33);
});

test("world projections respect the session lifecycle and never return saved player secrets", () => {
  const world = new World("island", undefined, island);
  const first = world.connect(), second = world.connect();
  const view = () => world.project(first.playerId, world.snapshot());
  assert.equal(view().onlineCount, 2);
  assert.deepEqual(Object.keys(view().players[0]!).sort(), ["id", "x", "y"]);
  world.disconnect(second.playerId);
  assert.deepEqual(view().players.map(p => p.id), [first.playerId]);
  assert.throws(() => world.project(second.playerId, world.snapshot()), /disconnected/);
  world.connect(second.token);
  assert.equal(view().onlineCount, 2);
  assert.throws(() => new World("bad", undefined, {
    id: "bad", create: () => ({ ...start(), viewRadius: NaN }),
  }), /radius/);
});
