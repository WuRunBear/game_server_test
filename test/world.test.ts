import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { SPEED, TICK_MS, WORLD_SIZE, type WorldSave } from "../src/contracts.js";
import { World } from "../src/world.js";

const center = WORLD_SIZE / 2;
const distance = (SPEED * TICK_MS) / 1000;

function onlyPlayer(world: World) {
  const { players } = world.snapshot();
  assert.equal(players.length, 1);
  const [player] = players;
  assert.ok(player);
  return player;
}

test("empty worlds tick independently and reject incompatible saves", () => {
  const first = new World("first");
  const second = new World("second");
  first.step();
  assert.deepEqual(first.snapshot(), { worldId: "first", tick: 1, players: [] });
  assert.deepEqual(second.save(), { version: 1, worldId: "second", tick: 0, players: [] });
  assert.throws(() => new World("first", second.save()));
  const future = { ...first.save(), version: 2 };
  assert.throws(() => new World("first", future as WorldSave));
});

test("only the token holder can resume an offline player, with no public credentials", () => {
  const world = new World("one");
  const login = world.connect();
  const { playerId: id, token } = login;
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(token, /^[0-9a-f]{64}$/);
  const view = { id, x: center, y: center };
  const tokenHash = createHash("sha256").update(token).digest("hex");
  assert.deepEqual(world.snapshot().players, [view]);
  assert.deepEqual(world.save().players, [{ ...view, tokenHash }]);
  assert.throws(() => world.connect(token));
  assert.throws(() => new World("two").connect(token));

  world.disconnect(id);
  assert.deepEqual(world.snapshot().players, []);
  assert.equal(world.move(id, { seq: 1, x: 1, y: 1 }), false);
  assert.throws(() => world.connect(""));
  const unknown = (token[0] === "0" ? "1" : "0") + token.slice(1);
  assert.throws(() => world.connect(unknown));
  assert.deepEqual(world.connect(token), login);
  assert.deepEqual(world.save().players, [{ ...view, tokenHash }]);
});

test("each tick consumes only the latest valid input and preserves its sequence", () => {
  const world = new World("one");
  const { playerId: id } = world.connect();
  for (const seq of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(world.move(id, { seq, x: 1, y: 0 }), false);
  }
  assert.equal(world.move(id, { seq: 1, x: 1, y: 0 }), true);
  const latest = { seq: 3, x: 0, y: -0.5 };
  assert.equal(world.move(id, latest), true);
  latest.x = 1;
  for (const value of [-1.1, 1.1, Infinity, NaN]) {
    assert.equal(world.move(id, { seq: 4, x: value, y: 0 }), false);
    assert.equal(world.move(id, { seq: 4, x: 0, y: value }), false);
  }
  assert.equal(world.move(id, { seq: 2, x: 1, y: 1 }), false);
  assert.deepEqual(onlyPlayer(world), { id, x: center, y: center });
  world.step();
  assert.equal(world.move(id, latest), false);
  world.step();
  assert.deepEqual(onlyPlayer(world), { id, x: center, y: center - distance / 2 });
  assert.equal(world.move(id, { seq: 4, x: 0, y: 0 }), true);
});

test("diagonal motion respects the speed limit and clamps to both world edges", () => {
  const world = new World("one");
  const { playerId: id } = world.connect();
  let seq = 0;
  function advance(x: number, y: number) {
    assert.ok(world.move(id, { seq: ++seq, x, y }));
    world.step();
  }
  advance(1, -1);
  const { x, y } = onlyPlayer(world);
  assert.ok(Math.abs(x - center - distance / Math.SQRT2) < 1e-10);
  assert.ok(Math.abs(y - center + distance / Math.SQRT2) < 1e-10);
  const steps = Math.ceil((WORLD_SIZE * Math.SQRT2) / distance);
  for (let i = 0; i < steps; i++) advance(1, -1);
  assert.deepEqual(onlyPlayer(world), { id, x: WORLD_SIZE, y: 0 });
  for (let i = 0; i < steps; i++) advance(-1, 1);
  assert.deepEqual(onlyPlayer(world), { id, x: 0, y: WORLD_SIZE });
});

test("saves retain all positions while disconnect and restore discard session state", () => {
  const world = new World("one");
  const alice = world.connect();
  const bob = world.connect();
  world.move(alice.playerId, { seq: 10, x: 1, y: 0 });
  world.step();
  world.move(alice.playerId, { seq: 11, x: 0, y: -1 });
  world.move(bob.playerId, { seq: 5, x: 1, y: 1 });
  world.disconnect(bob.playerId);
  const saved = world.save();
  assert.equal(saved.players.length, 2);
  const restored = new World("one", saved);
  assert.deepEqual(restored.snapshot(), { worldId: "one", tick: 1, players: [] });
  assert.deepEqual(restored.connect(alice.token), alice);
  const position = { id: alice.playerId, x: center + distance, y: center };
  onlyPlayer(world).y = 0;
  for (const record of saved.players) record.x = 0;
  assert.deepEqual(onlyPlayer(world), position);
  restored.step();
  assert.deepEqual(onlyPlayer(restored), position);
  assert.ok(restored.move(alice.playerId, { seq: 1, x: 0, y: 1 }));
  restored.step();
  assert.deepEqual(onlyPlayer(world), position);
  assert.deepEqual(restored.connect(bob.token), bob);

  world.disconnect(alice.playerId);
  world.connect(bob.token);
  world.step();
  assert.deepEqual(onlyPlayer(world), { id: bob.playerId, x: center, y: center });
  assert.ok(world.move(bob.playerId, { seq: 1, x: 0, y: 1 }));
});
