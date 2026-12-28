import assert from "node:assert/strict";
import test from "node:test";
import { island } from "../game/island.js";
import { CYCLE } from "../game/environment.js";

const playerIds = ["a", "b"];
const nest = { id: "a", x: 414, y: 369 };
const patch = { id: "a", x: 335, y: 342 };
const gather = { seq: 1, name: "gather", target: "patch1" };
const feed = { seq: 1, name: "feed", target: "warren" };
const start = (tick = 0, saved?: object) => island.create({ tick, playerIds, ...(saved && { saved }) });
const rabbits = (game: ReturnType<typeof start>) => game.nearby(nest, 160).filter(e => e.kind === "rabbit");

test("observers cannot change each other's views and same-tick actions refresh food immediately", () => {
  const game = start();
  const before = game.nearby(nest, 160);
  const rabbit = before.find(e => e.kind === "rabbit")!;
  const original = { ...rabbit };
  rabbit.x = 0;
  assert.equal(game.act(0, patch, gather), "ok");
  assert.equal(game.act(0, nest, feed), "ok");
  const after = game.nearby({ ...nest, id: "b" }, 160);
  assert.deepEqual(after.find(e => e.id === original.id), original);
  const stock = (rows: typeof after) => rows.flatMap(e =>
    e.kind === "warren" || e.kind === "thicket" ? [e.remaining] : []);
  assert.deepEqual(stock(before), [0, 3, 3, 3]);
  assert.deepEqual(stock(after), [1, 2, 3, 3]);
});

test("players can harvest before arrival, and a donated berry feeds the unlucky rabbit before breeding", () => {
  const game = start();
  game.advanceEmpty(0, 100);
  assert.equal(game.act(100, nest, gather), "too_far");
  assert.equal(game.act(100, nest, feed), "no_food");
  for (let i = 0; i < 3; i++) assert.equal(game.act(100, patch, gather), "ok");
  assert.equal(game.act(100, { ...patch, id: "b" }, gather), "depleted");
  assert.equal(game.act(100, nest, { ...feed, item: "wood" }), "invalid_item");
  assert.equal(game.act(100, nest, { ...feed, target: "r1" }), "invalid_target");
  assert.equal(game.personal("a").berries, 3);
  const onRoute = game.save();
  const restored = start(100, onRoute);
  game.advanceEmpty(100, 300);
  restored.advanceEmpty(100, 300);
  assert.deepEqual(game.save(), restored.save());
  assert.deepEqual(rabbits(game).map(r => r.hungry), [true, false]);
  assert.deepEqual(game.save().wildlife.stock, [0, 2, 3]);
  assert.equal(game.act(300, nest, feed), "ok");
  assert.equal(game.personal("a").berries, 2);
  const back = start(300, game.save());
  back.advanceEmpty(300, 600);
  assert.equal(back.save().wildlife.reserve, 0);
  assert(rabbits(back).every(r => !r.hungry));
  restored.advanceEmpty(300, 600);
  assert.equal(rabbits(restored).filter(r => r.hungry).length, 1);
  assert.equal(restored.personal("a").berries, 3);
});

test("a full warren or a full bag rejects an exchange without losing food", () => {
  const game = start();
  for (const target of ["patch1", "patch2"]) {
    const site = game.nearby(nest, 160).find(e => e.id === target)!;
    for (let i = 0; i < 3; i++) assert.equal(game.act(0, { ...site, id: "a" }, { ...gather, target }), "ok");
    for (let i = 0; i < 3; i++) assert.equal(game.act(0, nest, feed), "ok");
  }
  const site = { id: "a", x: 492, y: 340 };
  const pick = { ...gather, target: "patch3" };
  assert.equal(game.act(0, { id: "a", x: 390, y: 400 }, { ...gather, target: "bush" }), "ok");
  assert.equal(game.act(0, site, pick), "ok");
  assert.equal(game.act(0, site, pick), "ok");
  const before = game.save();
  assert.equal(before.wildlife.reserve, 6);
  assert.equal(game.act(0, nest, feed), "nest_full");
  assert.equal(game.act(0, site, pick), "bag_full");
  assert.deepEqual(game.save(), before);
});

test("two failed meals cause starvation, then fresh growth attracts new arrivals with different IDs", () => {
  const game = start();
  for (let day = 0; day < 2; day++) {
    const now = day * CYCLE + 100;
    game.advanceEmpty(day === 0 ? 0 : (day - 1) * CYCLE + 600, now);
    for (const site of game.nearby(nest, 160)) {
      if (site.kind !== "thicket") continue;
      const player = { ...site, id: "a" };
      for (let i = 0; i < site.remaining; i++) {
        assert.equal(game.act(now, player, { ...gather, target: site.id }), "ok");
        assert.equal(game.act(now, player, { seq: 2, name: "drop", item: "berries" }), "ok");
      }
    }
    game.advanceEmpty(now, now + 500);
    if (!day) assert.deepEqual(rabbits(game).map(r => r.hungry), [true, true]);
  }
  assert(rabbits(game).every(r => r.id !== "r1" && r.id !== "r2"));
  const recovered = start(CYCLE + 600, game.save());
  recovered.advanceEmpty(CYCLE + 600, 6 * CYCLE);
  assert(rabbits(recovered).length >= 2);
  assert(rabbits(recovered).every(r => r.id !== "r1" && r.id !== "r2"));
});

test("v5 chests survive new habitat sites while new construction must respect them", () => {
  const { wildlife, ...v5 } = start().save();
  v5.version = 5;
  v5.objects = { nextId: 2, entries: [
    { id: "e1", kind: "chest", x: nest.x, y: nest.y, wood: 0, crab: 0, berries: 1 },
  ] };
  const upgraded = start(350, v5);
  assert.deepEqual(upgraded.save().objects, v5.objects);
  assert.equal(upgraded.save().version, 6);
  assert.deepEqual(start(350, upgraded.save()).save(), upgraded.save());
  assert.equal(upgraded.act(350, nest, { seq: 1, name: "withdraw", target: "e1", item: "berries" }), "ok");
  const prepared = start().save();
  prepared.players[0]!.wood = 2;
  const fresh = start(0, prepared);
  for (const site of [patch, nest]) {
    assert.equal(fresh.act(0, site, { seq: 2, name: "build", target: "chest" }), "occupied");
  }
  assert.equal(fresh.personal("a").wood, 2);
});

test("rabbit identities, route phases, food and clocks are validated and detached on load", () => {
  const source = start();
  source.advanceEmpty(0, 250);
  const saved = source.save();
  const { wildlife, ...rest } = saved;
  const [a, b] = wildlife.rabbits;
  assert(a && b);
  assert.throws(() => start(250, rest), /island/);
  assert.throws(() => start(250, { ...saved, version: 5 }), /island/);
  for (const change of [
    null, {}, { ...wildlife, unknown: 1 }, { ...wildlife, rabbits: null }, { ...wildlife, reserve: -1 },
    { ...wildlife, reserve: 7 }, { ...wildlife, stock: [2, 2] }, { ...wildlife, stock: [2, 1, 4] },
    { ...wildlife, rabbits: [a, a] }, { ...wildlife, rabbits: [a, null] },
    ...[{ serial: 3 }, { serial: -1 }, { age: 12 }, { age: 1.5 }, { target: 3 }, { target: null },
      { hungry: 0 }, { ate: true }, { owner: "a" }].map(change => ({ ...wildlife, rabbits: [{ ...a, ...change }, b] })),
  ]) assert.throws(() => start(250, { ...rest, wildlife: change }), /island/);
  assert.throws(() => start(700, saved), /island/);
  const back = start(250, saved);
  a.age = 11;
  wildlife.stock[0] = 0;
  rabbits(back)[0]!.x = 0;
  assert.deepEqual(back.save(), source.save());
  assert.deepEqual(rabbits(back), rabbits(source));
});
