import assert from "node:assert/strict";
import test from "node:test";
import { island } from "../game/island.js";
import { createCoast } from "../game/coast.js";
import { tideAt, weatherAt, weatherSeed } from "../game/environment.js";
import { World } from "../src/world.js";
import type { Action, Game, PlayerView } from "../src/contracts.js";

const a = { id: "a", x: 400, y: 400 };
const b = { ...a, id: "b" };
const playerIds = [a.id, b.id];
const legacy = { hunger: 70, thirst: 60, health: 100, berries: 0 };
const initial = { ...legacy, wood: 0, deaths: 0, crab: 0, warmth: 100, terrain: "land" };
const blank = { built: 0, rain: 0, plot: null };
const gather = { seq: 1, name: "gather", target: "bush" };
const eat = { seq: 2, name: "eat" };
const drink = { seq: 3, name: "drink", target: "spring" };
const wood = { ...gather, target: "driftwood" };
const fuel = { seq: 4, name: "fuel", target: "camp" };
const shore = { ...a, y: 450 };
const fire = { ...shore, x: 450 };
const camp = { id: "camp", x: 450, y: 450, litUntil: null, dawns: 0 };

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
    navigation: { chestHalfSize: 8 },
    range: 20,
    weather: weatherAt(weatherSeed("island"), 0),
    tide: tideAt(0),
    crabs: createCoast(0).view(0),
    pot: { stage: "empty", remaining: 0, readyAt: null, expiresAt: null },
    shelter: { id: "shelter", x: 510, y: 425, built: 0, required: 4, water: 0, capacity: 4, radius: 32 },
    garden: { id: "garden", x: 335, y: 425, stage: "empty", sproutAt: null, ripeAt: null, remaining: 0 },
    camp,
    phase: "day",
    nextPhaseAt: 800,
    nodes: [
      { id: "bush", kind: "bush", x: 390, y: 400, remaining: 1, capacity: 1, readyAt: null },
      { id: "spring", kind: "spring", x: 450, y: 400, remaining: 2, capacity: 2, readyAt: null },
      { id: "driftwood", kind: "driftwood", x: 400, y: 450, remaining: 2, capacity: 2, readyAt: null },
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
  assert.deepEqual(game.view().nodes, start().view().nodes);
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
  for (let tick = 1; tick <= 78; tick++) game.step(tick, tick % 2 ? [a] : []);
  assert.deepEqual(game.personal(a.id), initial);
  const saved = game.save();
  const restored = island.create({ tick: 78, playerIds, saved });
  for (const player of saved.players) player.berries = 3;
  for (const node of saved.nodes) node.remaining = 0;
  saved.camp.litUntil = 890;
  const view = game.view();
  view.camp.dawns = 7;
  for (const node of view.nodes) node.x = 0;
  Object.assign(game.personal(a.id), { health: 0 });
  const expected = start();
  expected.advanceEmpty(0, 78);
  assert.deepEqual(game.view(), expected.view());
  assert.deepEqual(game.personal(a.id), initial);
  assert.deepEqual(restored.save(), game.save());
  restored.step(79, [a]);
  assert.deepEqual(restored.personal(a.id), { ...initial, hunger: 69, thirst: 59 });
  assert.deepEqual(restored.personal(b.id), initial);
  assert.deepEqual(game.personal(a.id), initial);
});

test("the server applies the current tide to movement, including a player who returns on a flooded shore", () => {
  const world = new World("coast", undefined, island);
  const { playerId, token } = world.connect();
  const saved = world.save();
  Object.assign(saved.players[0]!, { x: 181, y: 415 });
  const restored = new World("coast", saved, island);
  restored.connect(token);
  const terrain = () => (restored.personal(playerId) as { terrain: string }).terrain;
  assert.equal(terrain(), "shallows");
  restored.move(playerId, { seq: 1, x: 1, y: 0 });
  restored.step();
  assert.equal(restored.snapshot().players[0]?.x, 184.5);
  restored.disconnect(playerId);
  restored.advanceEmpty(299);
  restored.connect(token);
  assert.equal(terrain(), "sea");
  restored.move(playerId, { seq: 1, x: 1, y: 0 });
  restored.step();
  assert.equal(restored.snapshot().players[0]?.x, 186.75);
  const sameTime = new World("coast", restored.save(), island);
  assert.deepEqual(sameTime.snapshot().game, restored.snapshot().game);
  assert.ok(!JSON.stringify(sameTime.snapshot()).includes("terrain"));
});

function withNeeds(changes: Partial<typeof legacy>) {
  const saved = start().save();
  Object.assign(saved.players[0]!, changes);
  return island.create({ tick: 0, playerIds, saved });
}

test("eating after starvation stops further damage while the player stays hydrated", () => {
  const game = withNeeds({ hunger: 1 });
  assert.equal(game.act(0, a, gather), "ok");
  for (let tick = 1; tick <= 40; tick++) game.step(tick, [a]);
  assert.deepEqual(game.personal(a.id), { ...initial, hunger: 0, thirst: 59, health: 95, berries: 1 });
  assert.equal(game.act(40, a, eat), "ok");
  for (let tick = 41; tick <= 80; tick++) game.step(tick, [a]);
  assert.deepEqual(game.personal(a.id), { ...initial, hunger: 29, thirst: 58, health: 95 });
});

test("dehydration damages health until death resets the survivor and empties the bag", () => {
  const game = withNeeds({ thirst: 2, health: 10 });
  assert.equal(game.act(0, a, gather), "ok");
  assert.equal(game.act(0, shore, wood), "ok");
  const carrying = { ...initial, berries: 1, wood: 1 };
  for (let tick = 1; tick < 80; tick++) game.step(tick, [a]);
  assert.deepEqual(game.personal(a.id), { ...carrying, hunger: 69, thirst: 1, health: 10 });
  game.step(80, [a]);
  assert.deepEqual(game.personal(a.id), { ...carrying, hunger: 68, thirst: 0, health: 5 });
  for (let tick = 81; tick <= 120; tick++) game.step(tick, [a]);
  assert.deepEqual(game.personal(a.id), { ...initial, deaths: 1 });
  assert.deepEqual(game.personal(b.id), initial);
  const restored = island.create({ tick: 120, playerIds, saved: game.save() });
  assert.deepEqual(restored.personal(a.id), { ...initial, deaths: 1 });
});

test("players share the fire while wood and failed actions stay private", () => {
  const game = start();
  reject(game, 0, a, wood, "too_far");
  reject(game, 0, shore, { ...drink, target: "driftwood" }, "invalid_target");
  reject(game, 0, fire, { ...fuel, target: "spring" }, "invalid_target");
  reject(game, 0, fire, fuel, "no_wood");
  assert.equal(game.act(0, shore, wood), "ok");
  assert.equal(game.act(0, shore, wood), "ok");
  reject(game, 0, shore, fuel, "too_far");
  game.advanceEmpty(0, 100);
  assert.equal(game.act(100, shore, wood), "ok");
  reject(game, 100, shore, wood, "bag_full");
  assert.equal(game.act(100, { ...shore, id: b.id }, wood), "ok");
  assert.equal(game.act(100, fire, fuel), "ok");
  assert.equal(game.view().camp.litUntil, 900);
  assert.equal(game.act(100, { ...fire, id: b.id }, fuel), "ok");
  assert.equal(game.view().camp.litUntil, 1700);
  game.advanceEmpty(100, 899);
  reject(game, 899, fire, fuel, "fire_full");
  const restored = island.create({ tick: 899, playerIds, saved: game.save() });
  restored.step(900, []);
  assert.equal(restored.act(900, fire, fuel), "ok");
  assert.equal(restored.view().camp.litUntil, 2500);
  assert.deepEqual(restored.personal(a.id), { ...initial, wood: 1 });
  assert.deepEqual(restored.personal(b.id), initial);
});

test("a lit camp heals only nearby survivors whose needs are met", () => {
  const game = withNeeds({ thirst: 1, health: 95 });
  game.act(0, shore, wood);
  game.act(0, fire, fuel);
  for (let tick = 1; tick <= 40; tick++) game.step(tick, [fire]);
  assert.equal(game.personal(a.id).health, 90);
  game.act(40, { ...a, x: 450 }, drink);
  for (let tick = 41; tick <= 80; tick++) game.step(tick, [{ ...fire, x: 429 }]);
  assert.equal(game.personal(a.id).health, 90);
  for (let tick = 81; tick <= 120; tick++) game.step(tick, [{ ...fire, x: 430 }]);
  assert.equal(game.personal(a.id).health, 95);
  for (let tick = 121; tick <= 160; tick++) game.step(tick, [fire]);
  assert.equal(game.personal(a.id).health, 100);
});

test("a fire expiring exactly at dawn does not score", () => {
  const game = start();
  game.advanceEmpty(0, 400);
  game.act(400, shore, wood);
  game.act(400, fire, fuel);
  game.advanceEmpty(400, 799);
  assert.equal(game.view().phase, "day");
  game.step(800, []);
  assert.equal(game.view().phase, "night");
  assert.equal(game.view().nextPhaseAt, 1200);
  game.advanceEmpty(800, 1199);
  assert.equal(game.view().camp.litUntil, 1200);
  game.step(1200, []);
  assert.equal(game.view().phase, "day");
  assert.equal(game.view().nextPhaseAt, 2000);
  assert.deepEqual(game.view().camp, camp);
});

test("empty jumps match individual ticks across two dawns, including a reload at dawn", () => {
  const game = start();
  game.advanceEmpty(0, 900);
  for (let i = 0; i < 2; i++) {
    game.act(900, shore, wood);
    game.act(900, fire, fuel);
  }
  game.step(901, [a]);
  const saved = game.save();
  const running = island.create({ tick: 901, playerIds, saved });
  const split = island.create({ tick: 901, playerIds, saved });
  split.advanceEmpty(901, 1200);
  assert.equal(split.view().camp.dawns, 1);
  const restored = island.create({ tick: 1200, playerIds, saved: split.save() });
  restored.advanceEmpty(1200, 2400);
  game.advanceEmpty(901, 2400);
  for (let tick = 902; tick <= 2400; tick++) running.step(tick, []);
  assert.deepEqual(game.view().camp, { ...camp, dawns: 2, litUntil: 2500 });
  assert.deepEqual(game.view().nodes, start().view().nodes);
  assert.deepEqual(game.save().players, saved.players);
  for (const other of [running, restored]) {
    assert.deepEqual(other.view(), game.view());
    assert.deepEqual(other.save(), game.save());
  }
  game.advanceEmpty(2400, 1_200_000_000);
  assert.deepEqual(game.view().camp, { ...camp, dawns: 2 });
  assert.equal(game.view().nextPhaseAt, 1_200_000_800);
});

test("v1 saves migrate without losing supplies, partial intervals or resource timers", () => {
  const p = { id: a.id, ...legacy, berries: 1, thirst: 40, health: 80, elapsed: 19 };
  const q = { ...p, id: b.id };
  const bush = { id: "bush", remaining: 0, readyAt: 200 };
  const spring = { id: "spring", remaining: 1, readyAt: null };
  const saved = { version: 1, players: [p, q], nodes: [bush, spring] };
  const restore = (state: object) => island.create({ tick: 100, playerIds, saved: state });
  const upgraded = restore(saved).save();
  assert.deepEqual(upgraded, {
    version: 7, wildlife: island.create({ tick: 100, playerIds }).save().wildlife,
    objects: { nextId: 1, entries: [] }, home: blank, camp: { litUntil: null, dawns: 0 },
    coast: { remaining: 3 }, pot: { readyAt: null, remaining: 0 },
    players: [p, q].map(player => ({ ...player, wood: 0, deaths: 0, warmth: 100, crab: 0 })),
    nodes: [bush, spring, { id: "driftwood", remaining: 2, readyAt: null }],
  });
  assert.deepEqual(restore(upgraded).save(), upgraded);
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

test("invalid camp clocks, scores, wood, warmth, death counts and missing resources fail closed", () => {
  const saved = start().save();
  const restore = (state: object) => island.create({ tick: 1200, playerIds, saved: state });
  for (const invalid of [
    { ...saved, version: 8 }, { ...saved, nodes: saved.nodes.slice(0, 2) }, { ...saved, camp: {} },
    ...[null, { dawns: -1 }, { dawns: 2 }, { dawns: 0.5 }, { litUntil: 1200 },
      { litUntil: 1201.5 }, { litUntil: 2801 }, { x: 450 },
    ].map(change => ({ ...saved, camp: change && { ...saved.camp, ...change } })),
    ...[{ wood: 4 }, { wood: -1 }, { deaths: -1 }, { deaths: 0.5 }, { deaths: 61 },
      { warmth: -1 }, { warmth: 101 }, { warmth: null }, { elapsed: 40 },
    ].map(change => ({ ...saved, players: saved.players.map(p => ({ ...p, ...change })) })),
  ]) assert.throws(() => restore(invalid), /island/);
});
