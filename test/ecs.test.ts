import assert from "node:assert/strict";
import test from "node:test";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { MAX_LITTER } from "../game/soil.js";
import { createFeeding, type FeedingSave } from "../tools/ecs/animals.js";
import { clearing, nutrients } from "../tools/ecs/example.js";
import { fromIsland, referenceDay } from "../tools/ecs/reference.js";

test("feeding by capabilities matches island herds and foxes across seasons without changing the source", () => {
  let kills = 0, starved = 0;
  for (const name of ["wilds", "survey-4"]) {
    const island = createEcology(weatherSeed(name), 32, 0);
    for (const day of [0, 10, 30, 65, 130, 240]) {
      island.advanceTo(day);
      const source = island.save();
      const input = fromIsland(source), expected = referenceDay(source);
      assert.deepEqual(source, island.save());
      for (const backend of ["ecs", "scan"] as const) {
        const world = createFeeding(input, backend);
        const stats = world.step();
        const result = world.save();
        assert.deepEqual(result, expected);
        assert.equal(nutrients(input), nutrients(result) + stats.overflow);
        kills += stats.kills;
        starved += stats.starved;
      }
    }
  }
  assert(kills > 0 && starved > 0);
});

test("diet alone changes the result, even with identical labels and a single shared ration", () => {
  for (const [diet, energy, kills, litter] of [
    [{}, 12, 0, 0], [{ graze: 1 }, 26, 0, 0], [{ hunt: 76 }, 35, 1, 3], [{ graze: 1, hunt: 76 }, 40, 1, 2],
  ] as const) {
    const input = clearing();
    for (const animal of input.animals) animal.label = "unknown";
    const world = createFeeding(input);
    world.setDiet(1, diet);
    assert.deepEqual(world.step(), { grazed: 1, spent: 18, kills, starved: 0, overflow: 0 });
    const result = world.save();
    assert.equal(result.animals[0]!.energy, energy);
    assert.equal(result.sites[0]!.litter, litter);
    assert.equal(nutrients(result), nutrients(input));
  }
});

test("a full omnivore skips the hunt and a hunted omnivore loses its turn", () => {
  const input = clearing();
  const boar = input.animals[0]!;
  boar.energy = 70;
  const fed = createFeeding(input);
  assert.equal(fed.step().kills, 0);
  assert.equal(fed.save().animals[0]!.energy, 76);

  // Both hunters could catch the rabbit. The first prefers the much larger
  // omnivore, which must then disappear from the hunting order.
  input.sites[0]!.grass = 0;
  boar.id = 3;
  boar.prey = { catchBase: 90, catchPerAnimal: 0, grassDivisor: 1 };
  input.animals[1]!.prey = { ...boar.prey };
  input.animals.push({ id: 1, label: "other", cell: 0, energy: 20, nutrients: 4, count: 1,
    body: boar.body, hunt: 76 });
  const hunted = createFeeding(input);
  assert.equal(hunted.step().kills, 1);
  const result = hunted.save();
  assert.deepEqual(result.animals.map(a => a.id), [1, 2]);
  assert.equal(nutrients(result), nutrients(input));
});

test("changing live components updates cached queries and leaves another world alone", () => {
  const source = clearing();
  source.sites[0]!.grass = 8;
  const a = createFeeding(source), b = createFeeding(source);
  const id = a.runtimeId(1);
  a.setDiet(1, { graze: 1 });
  assert.equal(a.step().kills, 0);
  a.setDiet(1, { hunt: 76 });
  assert.deepEqual(a.step(), { grazed: 1, spent: 18, kills: 1, starved: 0, overflow: 0 });
  assert.equal(a.save().animals[0]!.energy, 44);
  assert.equal(a.runtimeId(2), undefined);
  assert.throws(() => a.setDiet(2, {}), /Unknown/);
  a.setDiet(1, { graze: 1 });
  assert.equal(a.step().grazed, 1);
  assert.equal(a.runtimeId(1), id);
  assert.equal(a.save().animals[0]!.energy, 50);
  assert.deepEqual(b.save(), source);
  assert.equal(b.step().kills, 1);
  assert.equal(source.sites[0]!.grass, 8);
});

test("reassigning runtime IDs on load preserves lotteries, deaths, orders and nutrient budgets", () => {
  const island = createEcology(weatherSeed("wilds"), 32, 0);
  island.advanceTo(30);
  const world = createFeeding(fromIsland(island.save()));
  world.step();
  const checkpoint = world.save();
  const shuffled: FeedingSave = JSON.parse(JSON.stringify(checkpoint));
  shuffled.animals.reverse();
  const restored = createFeeding(shuffled), scan = createFeeding(shuffled, "scan");
  const id = checkpoint.animals[0]!.id;
  assert.notEqual(world.runtimeId(id), restored.runtimeId(id));
  assert.deepEqual(restored.save(), checkpoint);
  for (let day = 0; day < 10; day++) {
    const stats = world.step();
    assert.deepEqual(restored.step(), stats);
    assert.deepEqual(scan.step(), stats);
    const result = world.save();
    assert.deepEqual(restored.save(), result);
    assert.deepEqual(scan.save(), result);
    assert.equal(nutrients(result), nutrients(checkpoint));
  }
});

test("two hungry hunters cannot consume the same prey or themselves, and the catch pays today's debt", () => {
  const input = clearing();
  const hunter = input.animals[0]!, rabbit = input.animals[1]!;
  input.sites[0]!.grass = 0;
  hunter.energy = 2;
  input.animals.unshift({ ...hunter, id: 3, label: "other" });
  rabbit.prey = { catchBase: 90, catchPerAnimal: 0, grassDivisor: 1 };
  const world = createFeeding(input);
  assert.deepEqual(world.step(), { grazed: 0, spent: 20, kills: 1, starved: 1, overflow: 0 });
  const result = world.save();
  assert.deepEqual(result.animals.map(a => [a.id, a.energy]), [[1, 8]]);
  assert.equal(nutrients(result), nutrients(input));
  assert.equal(world.step().kills, 0);
  assert.deepEqual(world.save().animals, []);

  input.animals = [{ ...hunter, energy: 20, prey: rabbit.prey }];
  const alone = createFeeding(input);
  assert.equal(alone.step().kills, 0);
  assert.equal(alone.save().animals[0]!.energy, 12);
});

test("partial herd losses and saturated litter account for all nutrients", () => {
  const input = clearing();
  input.animals.shift();
  const herd = input.animals[0]!;
  herd.count = 3;
  herd.energy = 31;
  herd.nutrients = 11;
  input.sites[0]!.grass = 0;
  input.sites[0]!.litter = MAX_LITTER - 1;
  const world = createFeeding(input);
  const { starved, overflow } = world.step();
  assert.equal(starved, 2);
  assert.equal(overflow, 6);
  assert.equal(world.save().animals[0]!.nutrients, 4);
  assert.equal(nutrients(input), nutrients(world.save()) + overflow);
});

test("reject malformed saves and impossible diet changes before touching live components", () => {
  const input = clearing();
  const world = createFeeding(input);
  assert.throws(() => world.setDiet(1, { graze: 2, hunt: -1 }), /diet/);
  assert.deepEqual(world.save(), input);
  for (const damage of [{ id: 2 }, { cell: 1 }, { energy: 101 }, { count: 2 }, { graze: -1 },
    { prey: { catchBase: 10, catchPerAnimal: 2, grassDivisor: 0 } }]) {
    const bad = world.save();
    Object.assign(bad.animals[0]!, damage);
    assert.throws(() => createFeeding(bad), /Invalid/);
  }
  assert.deepEqual(world.save(), input);
});
