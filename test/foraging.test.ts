import assert from "node:assert/strict";
import test from "node:test";
import { divideFood, huntingDiet } from "../game/foraging.js";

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
