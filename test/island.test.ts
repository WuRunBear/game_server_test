import assert from "node:assert/strict";
import test from "node:test";
import { island } from "../game/island.js";
import type { Action, Game, PlayerView } from "../src/contracts.js";

const a = { id: "a", x: 400, y: 400 };
const b = { ...a, id: "b" };
const playerIds = [a.id, b.id];
const initial = { hunger: 70, thirst: 60, health: 100, berries: 0 };
const gather = { seq: 1, name: "gather", target: "bush" };
const eat = { seq: 2, name: "eat" };
const drink = { seq: 3, name: "drink", target: "spring" };

function start() {
  const game = island.create({ tick: 0, playerIds: [] });
  game.createPlayer(a.id);
  game.createPlayer(b.id);
  return game;
}

function reject(game: Game, tick: number, player: PlayerView, action: Action, code: string) {
  const before = game.save();
  assert.equal(game.act(tick, player, action), code);
  assert.deepEqual(game.save(), before);
}

test("island actions validate their target and distance before consuming a resource", () => {
  const game = start();
  assert.deepEqual(game.personal(a.id), initial);
  assert.deepEqual(game.view(), {
    range: 20,
    nodes: [
      { id: "bush", kind: "bush", x: 390, y: 400, remaining: 1, capacity: 1, readyAt: null },
      { id: "spring", kind: "spring", x: 450, y: 400, remaining: 2, capacity: 2, readyAt: null },
    ],
  });
  reject(game, 0, a, { ...gather, name: "mine" }, "invalid_action");
  reject(game, 0, a, { seq: 1, name: "gather" }, "invalid_target");
  reject(game, 0, a, { ...gather, target: "spring" }, "invalid_target");
  reject(game, 0, a, { ...drink, target: "bush" }, "invalid_target");
  reject(game, 0, a, { ...eat, target: "bush" }, "invalid_target");
  reject(game, 0, a, eat, "no_food");
  reject(game, 0, a, drink, "too_far");
  const edge = { ...a, x: 430 };
  reject(game, 0, { ...edge, y: 401 }, drink, "too_far");
  assert.equal(game.act(0, edge, drink), "ok");
  assert.deepEqual(game.personal(a.id), { ...initial, thirst: 100 });
  reject(game, 0, edge, drink, "not_thirsty");
  assert.equal(game.act(0, { ...b, x: 450 }, drink), "ok");
  game.step(100, []);
  assert.deepEqual(game.view(), start().view());
});

test("only one player gets the berry and the bush regrows after 100 ticks even when empty", () => {
  const game = start();
  assert.equal(game.act(7, a, gather), "ok");
  reject(game, 7, b, gather, "depleted");
  assert.deepEqual(game.personal(b.id), initial);
  assert.deepEqual(game.personal(a.id), { ...initial, berries: 1 });
  for (let tick = 8; tick < 107; tick++) game.step(tick, []);
  const restored = island.create({ tick: 106, playerIds, saved: game.save() });
  reject(restored, 106, b, gather, "depleted");
  restored.step(107, []);
  assert.equal(restored.act(107, b, gather), "ok");
  assert.equal(restored.act(107, a, eat), "ok");
  assert.deepEqual(restored.personal(a.id), { ...initial, hunger: 100 });
  assert.deepEqual(restored.personal(b.id), { ...initial, berries: 1 });
});

test("full bags and full stomachs do not waste berries", () => {
  const game = start();
  for (const tick of [0, 100, 200]) {
    assert.equal(game.act(tick, a, gather), "ok");
    game.step(tick + 100, []);
  }
  reject(game, 300, a, gather, "bag_full");
  assert.equal(game.act(300, a, eat), "ok");
  reject(game, 300, a, eat, "not_hungry");
  assert.deepEqual(game.personal(a.id), { ...initial, hunger: 100, berries: 2 });
  assert.equal(game.act(300, b, gather), "ok");
});

test("interrupted online intervals survive reload and snapshots cannot mutate either instance", () => {
  const game = start();
  for (let tick = 1; tick <= 38; tick++) game.step(tick, tick % 2 ? [a] : []);
  assert.deepEqual(game.personal(a.id), initial);
  const saved = game.save() as { players: { berries: number }[]; nodes: { remaining: number }[] };
  const restored = island.create({ tick: 38, playerIds, saved });
  for (const player of saved.players) player.berries = 3;
  for (const node of saved.nodes) node.remaining = 0;
  const view = game.view() as { nodes: { x: number }[] };
  for (const node of view.nodes) node.x = 0;
  Object.assign(game.personal(a.id), { health: 0 });
  assert.deepEqual(game.view(), start().view());
  assert.deepEqual(game.personal(a.id), initial);
  assert.deepEqual(restored.save(), game.save());
  restored.step(39, [a]);
  assert.deepEqual(restored.personal(a.id), { ...initial, hunger: 69, thirst: 58 });
  assert.deepEqual(restored.personal(b.id), initial);
  assert.deepEqual(game.personal(a.id), initial);
});

test("eating after starvation stops further damage while the player stays hydrated", () => {
  const game = start();
  assert.equal(game.act(0, a, gather), "ok");
  const edge = { ...a, x: 430 };
  for (let tick = 1; tick <= 1400; tick++) {
    game.step(tick, [edge]);
    if (tick % 400 === 0) assert.equal(game.act(tick, edge, drink), "ok");
  }
  assert.deepEqual(game.personal(a.id), { hunger: 0, thirst: 40, health: 90, berries: 1 });
  assert.equal(game.act(1400, edge, eat), "ok");
  for (let tick = 1401; tick <= 1420; tick++) game.step(tick, [edge]);
  assert.deepEqual(game.personal(a.id), { hunger: 29, thirst: 38, health: 90, berries: 0 });
});

test("dehydration damages health until death resets the survivor and empties the bag", () => {
  const game = start();
  assert.equal(game.act(0, a, gather), "ok");
  for (let tick = 1; tick < 600; tick++) game.step(tick, [a]);
  assert.deepEqual(game.personal(a.id), { hunger: 41, thirst: 2, health: 100, berries: 1 });
  game.step(600, [a]);
  assert.deepEqual(game.personal(a.id), { hunger: 40, thirst: 0, health: 90, berries: 1 });
  for (let tick = 601; tick < 780; tick++) game.step(tick, [a]);
  assert.deepEqual(game.personal(a.id), { hunger: 32, thirst: 0, health: 10, berries: 1 });
  game.step(780, [a]);
  assert.deepEqual(game.personal(a.id), initial);
  assert.deepEqual(game.personal(b.id), initial);
});

test("restore rejects incompatible, incomplete or impossible island state", () => {
  const p = { id: a.id, ...initial, elapsed: 1 };
  const q = { ...p, id: b.id };
  const bush = { id: "bush", remaining: 0, readyAt: 200 };
  const spring = { id: "spring", remaining: 1, readyAt: null };
  const saved = { version: 1, players: [p, q], nodes: [bush, spring] };
  const restore = (state: object) => island.create({ tick: 100, playerIds, saved: state });
  assert.deepEqual(restore(saved).save(), saved);
  for (const invalid of [
    {}, { ...saved, version: 2 }, { ...saved, extra: true },
    ...[[], [null, q], [p, p], [p, { ...q, id: "c" }]].map(players => ({ ...saved, players })),
    ...[
      { hunger: -1 }, { hunger: 1.5 }, { thirst: 101 }, { health: 0 }, { berries: 4 },
      { berries: NaN }, { elapsed: -1 }, { elapsed: 20 }, { elapsed: "0" },
    ].map(change => ({ ...saved, players: [{ ...p, ...change }, q] })),
    ...[[bush], [bush, bush], [null, spring]].map(nodes => ({ ...saved, nodes })),
    ...[
      { id: "other" }, { remaining: -1 }, { remaining: 2, readyAt: null }, { remaining: 1 },
      { readyAt: null }, { readyAt: 100 }, { readyAt: 201 }, { readyAt: 101.5 },
    ].map(change => ({ ...saved, nodes: [{ ...bush, ...change }, spring] })),
  ]) assert.throws(() => restore(invalid), /island/);
});
