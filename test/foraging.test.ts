import assert from "node:assert/strict";
import test from "node:test";
import { createConsumers, plantMeal, preyMeal } from "../game/consumers.js";
import { divideFood, grazing, huntingDiet } from "../game/foraging.js";
import type { Cell } from "../game/habitat.js";
import { createSoil } from "../game/soil.js";

test("an individual can join herd grazing without becoming prey and pay only the outstanding upkeep on a catch", () => {
  const cells: Cell[] = [[50, 60, 3, 1, 0]];
  const soil = createSoil(cells, 1);
  const { rabbits, voles, sources } = createConsumers(cells, soil, undefined, undefined,
    { voles: [2], voleEnergy: [36], voleNutrients: [6] });
  const individual = { energy: 2, nutrients: 3 };
  const capacity = { energy: 100, nutrients: 12, upkeep: 20 };
  let due = 0;
  const feed = grazing([rabbits.grazer, voles.grazer, {
    ration: 1, countAt: () => 1,
    receive(_cell, portion) {
      due = plantMeal(individual, capacity, 1, portion).due;
    },
  }], soil.graze);
  feed(0, 1, 1);
  assert.equal(cells[0]![2], 0);
  assert.equal(rabbits.energy[0], 34);
  assert.equal(voles.energy[0], 40);
  assert.equal(due, 4);
  assert.equal(huntingDiet(sources).food(0), 2);
  const meal = preyMeal(individual, capacity, rabbits.prey.remove(0, 1), due);
  soil.deposit(0, meal.waste);
  assert.equal(meal.spent, 4);
  assert.deepEqual(individual, { energy: 19, nutrients: 6 });
  assert.equal(soil.litterAt(0), 3);
  assert.equal(huntingDiet(sources).food(0), 1);
});

test("three herds share one stock without bias, double spending or feeding an absent herd", () => {
  for (const demands of [[2, 3, 7], [7, 0, 2, 3], [1, 1, 1]]) {
    const claims = demands.map(demand => ({ demand, share: 0 }));
    const total = demands.reduce((a, b) => a + b);
    for (let amount = 0; amount <= total; amount++) {
      const received = demands.map(() => 0);
      for (let roll = 0; roll < total; roll++) {
        divideFood(claims, amount, roll);
        assert.equal(claims.reduce((n, c) => n + c.share, 0), amount);
        for (const [i, { demand, share }] of claims.entries()) {
          assert(Number.isInteger(share) && share >= 0 && share <= demand);
          assert(Math.abs(share - amount * demand / total) < 1);
          received[i]! += share;
        }
      }
      // Across all possible offsets, every herd gets its exact proportion.
      assert.deepEqual(received, demands.map(demand => demand * amount));
    }
  }
});

test("a third prey type can be chosen by expected return while distant food tracks abundance", () => {
  function source(kind: string, weight: number, count: number, energy: number, grassDivisor: number) {
    return {
      traits: { kind, preyWeight: weight, catchBase: 10, catchPerAnimal: 10, grassDivisor },
      countAt: (i: number) => i === 0 ? count : 0, mealEnergy: () => energy,
    };
  }
  const large = source("large", 1, 3, 10, 10);
  const small = source("small", 0.5, 7, 5, 4);
  const hidden = source("hidden", 0.25, 1, 30, 2);
  const { target, food } = huntingDiet([large, small, hidden]);
  assert.equal(food(0), 6.75);
  assert.deepEqual(target(0, 0, 0, 0), { kind: "hidden", chance: 20 });
  assert.deepEqual(target(0, 40, 0, 0), { kind: "large", chance: 36 });
  assert.deepEqual(target(0, 0, 18, 24), { kind: "small", chance: 69 });
  assert.equal(huntingDiet([large, small]).target(0, 0, 0, 0)?.kind, "large");
  assert.equal(food(1), 0);
  assert.equal(target(1, 0, 0, 0), undefined);
});
