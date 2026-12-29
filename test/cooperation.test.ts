import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE } from "../game/environment.js";
import { outpost } from "../game/outpost.js";
import { World } from "../src/world.js";

const playerIds = ["alice", "bob"];
const alice = { id: "alice", x: 1650, y: 1650 };
const bob = { ...alice, id: "bob" };
const offer = { seq: 1, name: "offer", target: "h528" };
const clear = { seq: 2, name: "clear", target: "h528" };
const east = { action: "clear", target: "h529" };
const start = (tick = 0, saved?: object) =>
  outpost.create({ tick, playerIds, ...(saved && { saved }) });

test("only reachable, worthwhile proposals open an event decision, visible to the partner alone", () => {
  const game = start();
  assert(!game.observe(true));
  assert(game.observe());
  const before = game.save();
  assert.equal(game.act(0, alice, { seq: 1, name: "offer" }), "invalid_target");
  assert.equal(game.act(0, alice, { ...offer, item: "wood" }), "invalid_target");
  assert.equal(game.act(0, alice, { ...offer, target: "h529" }), "too_far");
  assert.equal(game.act(0, { ...alice, x: 1950 }, { ...offer, target: "h531" }), "too_far");
  assert.equal(game.act(0, { ...alice, x: 1750, y: 1750 }, { ...offer, target: "h561" }), "unavailable");
  const empty = structuredClone(before);
  empty.ranger.energy = 0;
  assert.equal(start(0, empty).act(0, alice, offer), "unavailable");
  assert.deepEqual(game.save(), before);
  assert.equal(game.act(0, alice, offer), "ok");
  assert.equal(game.act(0, bob, offer), "busy");
  assert.equal(game.personal("alice", alice).cooperation?.status, "pending");
  assert.equal(game.personal("bob", bob).cooperation, null);
  const view = game.observe(true)!;
  assert.deepEqual(view.offer, { target: "h528", previous: null });
  assert(!JSON.stringify(view).includes("alice"));
  view.offer!.target = "h530";
  assert.equal(game.observe(true)?.offer?.target, "h528");
  assert(game.submit(0, { action: "rest" }));
  assert.equal(game.personal("alice", alice).cooperation?.status, "declined");
  assert(!game.observe(true));
  game.advanceEmpty(0, CYCLE);
  assert.equal(game.personal("alice", alice).lastCooperation, null);
  game.advanceEmpty(CYCLE, CYCLE + 200);
  assert.equal(game.act(CYCLE + 200, alice, offer), "busy");
});

test("with the same grass and weather, only a witnessed contribution affects the next split", () => {
  function firstDay(who: typeof alice) {
    const game = start();
    assert.equal(game.act(0, alice, offer), "ok");
    assert(game.submit(0, east));
    assert.equal(game.personal("alice", alice).cooperation?.status, "accepted");
    assert.equal(game.act(0, who, clear), "ok");
    assert.equal(game.act(0, alice, clear), "depleted");
    game.advanceEmpty(0, CYCLE);
    return game.save();
  }
  const cooperation = firstDay(alice), other = firstDay(bob);
  assert.deepEqual(cooperation.ecology, other.ecology);
  assert.deepEqual(cooperation.ranger, other.ranger);
  for (const [saved, result] of [[cooperation, "kept"], [other, "unconfirmed"]] as const) {
    const game = start(CYCLE, JSON.parse(JSON.stringify(saved)));
    assert.deepEqual(game.personal("alice").lastCooperation, { day: 0, target: "h528", result });
    assert.equal(game.personal("bob").lastCooperation, null);
    assert.equal(game.act(CYCLE, { ...alice, x: 1850 }, { ...offer, target: "h530" }), "ok");
    assert.deepEqual(game.observe(true)?.offer, { target: "h530", previous: result });
    game.advanceEmpty(CYCLE, CYCLE + 200);
    const split = game.personal("alice").cooperation!;
    assert.equal(split.status, result === "kept" ? "accepted" : "declined");
    assert.equal(split.rangerTarget, result === "kept" ? "h497" : "h530");
  }
});

test("a partner leaving before the shift stays unconfirmed through offline catch-up and restarts", () => {
  const world = new World("outpost", undefined, outpost);
  const { playerId, token } = world.connect();
  assert.equal(world.act(playerId, offer).code, "ok");
  world.disconnect(playerId);
  const seed = world.save();
  const fast = new World("outpost", seed, outpost);
  fast.advanceEmpty(CYCLE);
  for (let i = 0; i < CYCLE; i++) world.step();
  assert.deepEqual(world.save(), fast.save());
  let replay = new World("outpost", seed, outpost);
  for (const tick of [199, 200, 220, 240, CYCLE - 1, CYCLE]) {
    replay.advanceEmpty(tick - replay.snapshot().tick);
    replay = new World("outpost", JSON.parse(JSON.stringify(replay.save())), outpost);
  }
  assert.deepEqual(world.save(), replay.save());
  assert.equal(replay.connect(token).playerId, playerId);
  assert.deepEqual(replay.personal(playerId), {
    terrain: "land", cellId: "h528", cooperation: null, stamina: 3, carrying: 0, rested: false,
    lastCooperation: { day: 0, target: "h528", result: "unconfirmed" },
  });
});

test("a successful cut outside the ranger's sight never becomes first-hand evidence", () => {
  const game = start();
  const west = { ...alice, x: 1550 };
  assert.equal(game.act(0, west, { ...offer, target: "h527" }), "ok");
  assert(game.submit(0, east));
  game.advanceEmpty(0, 240);
  assert.equal(game.act(240, { ...west, x: 1501 }, { ...clear, target: "h527" }), "ok");
  game.advanceEmpty(240, CYCLE);
  assert.equal(game.personal("alice").lastCooperation?.result, "unconfirmed");
});

test("patrol plans migrate without inventing partners, corrupt cooperation is rejected", () => {
  const game = start();
  assert(game.submit(0, east));
  game.advanceEmpty(0, 211);
  const saved = game.save();
  const old = { version: 1, ecology: saved.ecology, ranger: saved.ranger };
  assert.deepEqual(start(211, old).save(), saved);
  assert.deepEqual(start(211, { ...old, version: 2, cooperation: saved.cooperation }).save(), saved);
  assert.throws(() => start(211, { ...old, version: 2 }));
  assert.throws(() => start(211, { ...saved, version: 1 }));
  const row = { playerId: "alice", target: 528, witnessed: false };
  const memory = { playerId: "alice", day: 0, target: 528, result: "kept" };
  for (const bad of [{}, { ...row, playerId: "missing" }, { ...row, target: 0 },
    { ...row, target: 700 }, { ...row, witnessed: true }, { ...row, extra: 1 }]) {
    assert.throws(() => start(211, { ...saved, cooperation: { offer: bad, memories: [] } }));
  }
  game.advanceEmpty(211, CYCLE);
  const next = game.save();
  for (const memories of [[memory, memory], [{ ...memory, day: 1 }], [{ ...memory, playerId: "missing" }],
    [{ ...memory, target: 0 }], [{ ...memory, result: "broken" }]]) {
    assert.throws(() => start(CYCLE, { ...next, cooperation: { offer: null, memories } }));
  }
});
