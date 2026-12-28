import assert from "node:assert/strict";
import test from "node:test";
import { island } from "../game/island.js";

const a = { id: "a", x: 450, y: 450 };
const b = { ...a, id: "b" };
const playerIds = [a.id, b.id];
const cook = { seq: 1, name: "cook", target: "camp" };
const serve = { ...cook, name: "serve" };
const fuel = { ...cook, name: "fuel" };
const gather = { ...cook, name: "gather", target: "crabs" };
const start = (tick = 0, saved?: object) => island.create({ tick, playerIds, ...(saved && { saved }) });

function prepared() {
  const game = start();
  for (const p of [a, b]) {
    assert.equal(game.act(0, { ...p, x: 206, y: 415 }, gather), "ok");
  }
  assert.equal(game.act(0, { ...a, x: 400 }, { ...gather, target: "driftwood" }), "ok");
  return game;
}

test("a catch survives reloading; cooking verifies fuel, range and occupancy before spending it", () => {
  const game = start(0, prepared().save());
  assert.equal(game.view().crabs.remaining, 1);
  const before = game.save();
  assert.equal(game.act(0, { ...a, x: 471 }, cook), "too_far");
  assert.equal(game.act(0, a, { ...cook, target: "spring" }), "invalid_target");
  assert.equal(game.act(0, a, cook), "fire_out");
  assert.equal(game.act(0, a, serve), "not_ready");
  assert.deepEqual(game.save(), before);
  game.act(0, a, fuel);
  game.advanceEmpty(0, 640);
  const late = start(640, game.save());
  late.step(641, []);
  assert.equal(late.act(641, a, cook), "low_fire");
  assert.equal(late.personal(a.id).crab, 1);
  assert.equal(game.act(640, a, cook), "ok");
  assert.equal(game.personal(a.id).crab, 0);
  assert.equal(game.act(640, b, cook), "pot_busy");
  assert.equal(game.personal(b.id).crab, 1);
  assert.deepEqual(game.view().pot, { stage: "cooking", readyAt: 800, expiresAt: 2000, remaining: 0 });
  const resumed = start(640, game.save());
  resumed.advanceEmpty(640, 799);
  assert.equal(resumed.act(799, b, serve), "not_ready");
  resumed.step(800, []);
  assert.equal(resumed.view().camp.litUntil, null);
  assert.equal(resumed.view().pot.remaining, 2);
  assert.equal(resumed.act(800, b, serve), "ok");
  assert.deepEqual(resumed.personal(b.id), { ...game.personal(b.id), hunger: 100, thirst: 75 });
  assert.equal(resumed.act(800, b, serve), "not_hungry");
  assert.equal(resumed.view().pot.remaining, 1);
  const shared = start(800, resumed.save());
  assert.equal(shared.act(800, a, serve), "ok");
  assert.equal(shared.act(800, b, serve), "not_ready");
  assert.equal(shared.view().pot.stage, "empty");
  assert.equal(shared.act(800, a, cook), "no_crab");
});

test("food spoils at its exact deadline online, offline and across restarts", () => {
  const game = prepared();
  game.act(0, a, fuel);
  game.act(0, a, cook);
  const slow = start(0, game.save());
  game.advanceEmpty(0, 1359);
  assert.equal(game.view().pot.stage, "ready");
  const back = start(1359, game.save());
  back.advanceEmpty(1359, 1360);
  for (let tick = 1; tick <= 1360; tick++) slow.step(tick, []);
  assert.deepEqual(back.save(), slow.save());
  assert.equal(back.act(1360, b, serve), "not_ready");
  assert.equal(back.view().pot.stage, "empty");
});

test("v3 keeps plants and water while v4 rejects invalid inventory, extra portions or stale meals", () => {
  const { coast, pot, players, objects, wildlife, ...original } = start().save();
  const old = {
    ...original, version: 3,
    players: players.map(({ crab, ...p }) => p),
    home: { built: 4, rain: 145, plot: { plantedAt: 0, unpicked: 2 } },
  };
  const valid = start(1500, old).save();
  assert.deepEqual(valid, { ...old, version: 7, coast, pot, players, objects, wildlife: start(1500).save().wildlife });
  for (const invalid of [
    { ...valid, coast: null }, { ...valid, coast: { remaining: 4 } },
    { ...valid, players: players.map(p => ({ ...p, crab: 2 })) },
    ...[null, {}, { readyAt: 300, remaining: 1 }, { readyAt: 1501, remaining: 2 },
      { readyAt: null, remaining: 1 }, { readyAt: 1500, remaining: 3 }, { readyAt: 1499, remaining: 0 },
    ].map(pot => ({ ...valid, pot })),
  ]) assert.throws(() => start(1500, invalid), /island/);
});
