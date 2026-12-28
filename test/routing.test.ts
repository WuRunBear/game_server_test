import assert from "node:assert/strict";
import test from "node:test";
import { island } from "../game/island.js";
import { World } from "../src/world.js";

const site = { id: "a", x: 385, y: 356 };
const build = { seq: 1, name: "build", target: "chest" };
const remove = { seq: 2, name: "dismantle", target: "e1" };

function start(tick = 0, saved?: object) {
  return island.create({ tick, playerIds: ["a"], ...(saved && { saved }) });
}

function stocked() {
  const save = start().save();
  save.players[0]!.wood = 2;
  save.players[0]!.berries = 1;
  return start(0, save);
}

function rabbit(game: ReturnType<typeof start>) {
  const row = game.nearby(site, 160).find(e => e.id === "r1");
  assert(row?.kind === "rabbit");
  return row;
}

test("a new chest diverts a moving rabbit without teleporting or changing its feeding time", () => {
  const game = stocked();
  const empty = game.navigation();
  game.advanceEmpty(0, 145);
  let last = rabbit(game);
  assert.equal(game.act(145, site, build), "ok");
  const map = game.navigation();
  assert.notEqual(map, empty);
  assert.deepEqual(rabbit(game), last);
  assert.equal(game.act(145, site, { seq: 2, name: "deposit", target: "e1", item: "berries" }), "ok");
  assert.equal(game.navigation(), map);
  const skipped = start(145, game.save());
  skipped.advanceEmpty(145, 300);
  let restored: ReturnType<typeof start> | undefined;
  for (let tick = 146; tick <= 300; tick++) {
    game.advanceEmpty(tick - 1, tick);
    const next = rabbit(game);
    const { x, y } = next;
    assert(Math.abs(x - site.x) >= 8 || Math.abs(y - site.y) >= 8);
    assert.deepEqual(map.clip(last, next), { x, y });
    assert(Math.hypot(last.x - x, last.y - y) < 1);
    if (tick === 195) restored = start(tick, game.save());
    else restored?.advanceEmpty(tick - 1, tick);
    if (restored) assert.deepEqual(rabbit(restored), next);
    last = next;
  }
  assert.deepEqual([last.x, last.y, last.activity], [345, 342, "eat"]);
  assert.deepEqual(game.save().wildlife.stock, [2, 2, 3]);
  assert(game.save().wildlife.rabbits.every(r => !r.anchor));
  assert.deepEqual(skipped.save(), game.save());
  assert.deepEqual(restored!.save(), game.save());
});

test("construction cannot cover a rabbit and removing a chest reopens the route home", () => {
  const game = stocked();
  game.advanceEmpty(0, 200);
  const before = game.save();
  assert.equal(game.act(200, site, build), "occupied");
  assert.deepEqual(game.save(), before);
  game.advanceEmpty(200, 350);
  assert.equal(game.act(350, site, build), "ok");
  game.advanceEmpty(350, 430);
  const previous = rabbit(game);
  const blocked = start(430, game.save());
  assert.equal(game.act(430, site, remove), "ok");
  assert.deepEqual(rabbit(game), previous);
  const restored = start(430, game.save());
  for (const world of [game, restored, blocked]) world.advanceEmpty(430, 500);
  const { x, y } = rabbit(game);
  assert(Math.abs(x - site.x) < 8 && Math.abs(y - site.y) < 8);
  assert.deepEqual(rabbit(restored), rabbit(game));
  assert.notDeepEqual(rabbit(blocked), rabbit(game));
  game.advanceEmpty(500, 600);
  assert.equal(rabbit(game).activity, "rest");
  assert(game.save().wildlife.rabbits.every(r => !r.anchor));
});

test("v6 upgrades keep progress on the old straight line, moving an overlap only to the box edge", () => {
  const game = stocked();
  game.advanceEmpty(0, 145);
  for (const [tick, next] of [[145, 200], [200, 255], [255, 470], [470, 600]] as const) {
    const old = { ...game.save(), version: 6 };
    old.objects = { nextId: 2, entries: [
      { ...site, id: "e1", kind: "chest", wood: 0, crab: 0, berries: 0 },
    ] };
    const migrated = start(tick, old);
    const expected = rabbit(game);
    if (tick === 200) expected.x = 377;
    assert.deepEqual(rabbit(migrated), expected);
    const reloaded = start(tick, migrated.save());
    assert.deepEqual(rabbit(reloaded), expected);
    game.advanceEmpty(tick, next);
    migrated.advanceEmpty(tick, next);
    reloaded.advanceEmpty(tick, next);
    assert.deepEqual(rabbit(migrated), rabbit(reloaded));
  }
});

test("v6 travel without obstacles needs no new origin and v7 validates detached trip origins", () => {
  const game = stocked();
  game.advanceEmpty(0, 145);
  const old = { ...game.save(), version: 6 };
  const upgraded = start(145, old);
  assert.deepEqual(upgraded.save(), game.save());
  assert.deepEqual(rabbit(upgraded), rabbit(game));
  assert.equal(game.act(145, site, build), "ok");
  const saved = game.save();
  const restored = start(145, saved);
  assert.throws(() => start(145, { ...saved, version: 6 }), /rabbit/);
  const anchor = saved.wildlife.rabbits[0]!.anchor!;
  for (const bad of [{ at: 99 }, { at: 146 }, { x: NaN }, { y: 0 }, { z: 1 }]) {
    saved.wildlife.rabbits[0]!.anchor = { ...anchor, ...bad };
    assert.throws(() => start(145, saved), /rabbit route/);
  }
  assert.throws(() => start(350, game.save()), /rabbit route/);
  anchor.x = 0;
  assert.deepEqual(restored.save(), game.save());
});

test("a player replans on the step a pending route changes, and a manual override wins", () => {
  const initial = new World("route", undefined, island);
  const a = initial.connect(), b = initial.connect();
  const save = initial.save();
  const state = save.game!.state as ReturnType<ReturnType<typeof start>["save"]>;
  state.players[0]!.wood = 2;
  save.players[0]!.y = 485;
  save.players[1]!.y = 450;
  const world = new World("route", save, island);
  world.connect(a.token);
  world.connect(b.token);
  const request = (seq: number) => assert(world.move(b.playerId, { seq, x: 400, y: 500, toward: true }));
  const position = () => world.snapshot().players.find(p => p.id === b.playerId)!;
  request(1);
  world.step();
  assert.equal(position().x, 400);
  request(2);
  assert.equal(world.act(a.playerId, build).code, "ok");
  world.step();
  const offset = Math.abs(position().x - 400);
  assert(offset > 0);
  request(3);
  assert.equal(world.act(a.playerId, remove).code, "ok");
  world.step();
  const last = position();
  assert(Math.abs(last.x - 400) < offset);
  request(4);
  assert(world.move(b.playerId, { seq: 5, x: 1, y: 0 }));
  world.step();
  assert.deepEqual(position(), { ...last, x: last.x + 5 });
  request(6);
  world.disconnect(b.playerId);
  world.connect(b.token);
  world.step();
  assert.deepEqual(position(), { ...last, x: last.x + 5 });
});

test("toward respects terrain on every step and never overshoots a fractional destination", () => {
  for (const [x, budget] of [[10, 2.25], [181, 3.5], [400, 5]] as const) {
    const initial = new World("shore", undefined, island);
    const { token, playerId } = initial.connect();
    const save = initial.save();
    Object.assign(save.players[0]!, { x, y: 415 });
    const world = new World("shore", save, island);
    world.connect(token);
    const goal = x + budget + 0.125;
    for (const [seq, expected] of [[1, x + budget], [2, goal], [3, goal]] as const) {
      assert(world.move(playerId, { seq, x: goal, y: 415, toward: true }));
      world.step();
      assert.equal(world.snapshot().players[0]!.x, expected);
    }
  }
});
