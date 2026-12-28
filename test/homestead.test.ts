import assert from "node:assert/strict";
import test from "node:test";
import { island } from "../game/island.js";

const playerIds = ["a", "b"];
const a = { id: "a", x: 400, y: 400 };
const b = { ...a, id: "b" };
const roof = { x: 510, y: 425 };
const plot = { x: 335, y: 425 };
const build = { seq: 1, name: "build", target: "shelter" };
const drink = { ...build, name: "drink" };
const plant = { seq: 1, name: "plant", target: "garden" };
const harvest = { ...plant, name: "gather" };
const start = (tick = 0, saved?: object) =>
  island.create({ tick, playerIds, ...(saved && { saved }) });

function supplied() {
  const save = start().save();
  for (const p of save.players) Object.assign(p, { wood: 3, berries: 1 });
  return start(0, save);
}

function house() {
  const game = supplied();
  for (const player of [a, b, a, b]) assert.equal(game.act(0, { ...player, ...roof }, build), "ok");
  return game;
}

test("v2 saves keep the camp, existing inventories and partial needs interval", () => {
  const { home, players, coast, pot, objects, wildlife, ...original } = supplied().save();
  const previous = {
    ...original, version: 2,
    camp: { litUntil: 1600, dawns: 1 },
    players: players.map(({ warmth, crab, ...p }) => ({ ...p, elapsed: 19, health: 87, deaths: 1 })),
  };
  const migrated = start(1200, previous).save();
  assert.deepEqual(migrated, {
    ...previous, version: 7, home, coast, pot, objects, wildlife,
    players: previous.players.map(p => ({ ...p, warmth: 100, crab: 0 })),
  });
  assert.deepEqual(start(1200, migrated).save(), migrated);
  assert.throws(() => start(1200, { ...previous, home }), /island/);
});

test("building only credits subsequent rain, including the last partial drink across restarts", () => {
  const game = supplied();
  const worker = { ...a, ...roof };
  assert.equal(start().act(0, worker, build), "no_wood");
  assert.equal(game.act(0, a, build), "too_far");
  assert.equal(game.act(0, worker, { ...build, target: "garden" }), "invalid_target");
  for (const player of [a, b, a]) assert.equal(game.act(0, { ...player, ...roof }, build), "ok");
  const rain = game.view().weather.rainAt;
  game.advanceEmpty(0, rain + 99);
  assert.equal(game.save().home.rain, 0);
  assert.equal(game.act(rain + 99, worker, drink), "no_water");
  assert.equal(game.act(rain + 99, worker, build), "ok");
  const before = game.save();
  assert.equal(game.act(rain + 99, { ...b, ...roof }, build), "already_built");
  assert.deepEqual(game.save(), before);
  game.advanceEmpty(rain + 99, rain + 198);
  assert.equal(game.view().shelter.water, 0);
  const restored = start(rain + 198, game.save());
  restored.step(rain + 199, []);
  assert.equal(restored.view().shelter.water, 1);
  assert.equal(restored.act(rain + 199, worker, drink), "ok");
  assert.equal(restored.act(rain + 199, { ...b, ...roof }, drink), "no_water");
  restored.advanceEmpty(rain + 199, 3600);
  assert.equal(restored.view().shelter.water, 4);
  assert.equal(restored.act(3600, worker, drink), "not_thirsty");
  assert.equal(restored.view().shelter.water, 4);
});

test("seeds need three seconds of rain even across two storms, then ripen for other players", () => {
  const game = supplied();
  const gardener = { ...a, ...plot };
  const guest = { ...b, ...plot };
  assert.equal(start().act(0, gardener, plant), "no_seed");
  assert.equal(game.act(0, a, plant), "too_far");
  const end = game.view().weather.rainAt + 300;
  game.advanceEmpty(0, end - 31);
  assert.equal(game.act(end - 31, gardener, plant), "ok");
  assert.equal(game.act(end - 31, guest, plant), "occupied");
  assert.equal(game.personal(b.id).berries, 1);
  game.advanceEmpty(end - 31, end);
  const sprout = game.view().weather.rainAt + 29;
  assert.equal(game.view().garden.sproutAt, sprout);
  game.advanceEmpty(end, sprout - 1);
  assert.equal(game.view().garden.stage, "seed");
  game.step(sprout, []);
  assert.equal(game.view().garden.stage, "growing");
  const ripe = sprout + 300;
  game.advanceEmpty(sprout, ripe - 1);
  assert.equal(game.act(ripe - 1, guest, harvest), "not_ripe");
  const restored = start(ripe - 1, game.save());
  restored.step(ripe, []);
  assert.equal(restored.view().garden.remaining, 3);
  for (let i = 0; i < 2; i++) assert.equal(restored.act(ripe, guest, harvest), "ok");
  assert.equal(restored.act(ripe, guest, harvest), "bag_full");
  assert.equal(restored.act(ripe, gardener, harvest), "ok");
  assert.equal(restored.act(ripe, guest, harvest), "not_ripe");
  assert.equal(restored.view().garden.stage, "empty");
  assert.equal(restored.act(ripe, guest, plant), "ok");
});

test("heat, night, rain and sea affect only exposed players; shelter and fire restore warmth", () => {
  const game = house();
  const protectedB = { ...b, x: roof.x + 32, y: roof.y };
  function interval(from: number, location = a) {
    for (let i = 1; i <= 40; i++) game.step(from + i, [location, protectedB]);
  }
  game.advanceEmpty(0, 160);
  interval(160);
  assert.equal(game.view().weather.kind, "heat");
  assert.equal(game.personal(a.id).thirst, 58);
  assert.equal(game.personal(b.id).thirst, 59);
  game.advanceEmpty(200, 240);
  interval(240);
  assert.equal(game.view().weather.kind, "rain");
  assert.equal(game.personal(a.id).warmth, 94);
  assert.equal(game.personal(b.id).warmth, 100);
  game.advanceEmpty(280, 760);
  interval(760);
  assert.equal(game.personal(a.id).warmth, 89);
  interval(800, { ...a, x: 50 });
  assert.equal(game.personal(a.id).warmth, 70);
  assert.equal(game.personal(a.id).thirst, 54);
  const fire = { ...a, x: 450, y: 450 };
  assert.equal(game.act(840, fire, { seq: 1, name: "fuel", target: "camp" }), "ok");
  interval(840, fire);
  assert.equal(game.personal(a.id).warmth, 86);
  interval(880, { ...a, ...roof });
  assert.equal(game.personal(a.id).warmth, 94);
  const before = game.personal(a.id);
  game.advanceEmpty(920, 1_728_920);
  assert.deepEqual(game.personal(a.id), before);
});

test("cold water damages a fed and hydrated swimmer without affecting anyone else", () => {
  const game = start();
  for (let i = 1; i <= 320; i++) game.step(i, [{ ...a, x: 10, y: 10 }]);
  const swimmer = game.personal(a.id);
  assert.equal(swimmer.warmth, 0);
  assert(swimmer.health < 100 && swimmer.thirst > 0 && swimmer.hunger > 0);
  assert.deepEqual(game.personal(b.id), start().personal(b.id));
});

test("fast-forward, single steps and multiple saves agree on rain collection and fruit", () => {
  const game = house();
  game.act(0, { ...a, ...plot }, plant);
  const saved = game.save();
  let slow = start(0, saved);
  saved.home.plot!.unpicked = 0;
  saved.home.built = 0;
  game.view().shelter.built = 0;
  for (let i = 1; i <= 4800; i++) {
    slow.step(i, []);
    if (i % 113 === 0) slow = start(i, slow.save());
  }
  game.advanceEmpty(0, 4800);
  assert.deepEqual(game.save(), slow.save());
  assert.deepEqual(game.view(), slow.view());
  assert.equal(game.view().garden.remaining, 3);
  assert.equal(game.view().shelter.water, 4);
});

test("malformed structures, impossible rain and early harvests are rejected", () => {
  const saved = house().save();
  for (const home of [null, [], {}, { ...saved.home, extra: 0 }, { ...saved.home, built: 5 },
    { ...saved.home, built: 3, rain: 1 }, { ...saved.home, rain: -1 }, { ...saved.home, rain: 401 },
    { ...saved.home, rain: 1 }, ...[
      null, { plantedAt: -1, unpicked: 1 }, { plantedAt: 2, unpicked: 3 },
      { plantedAt: 0, unpicked: 2 }, { plantedAt: 0, unpicked: 4 },
    ].map(plot => ({ ...saved.home, plot: plot ?? {} })),
  ]) assert.throws(() => start(0, { ...saved, home }), /island/);
});
