import assert from "node:assert/strict";
import test from "node:test";
import { GREENS } from "../game/foraging.js";
import { createCamp, fedEnergy, STAMINA } from "../game/thatch.js";

test("a rejected forage spends neither effort nor plants, and each serving feeds only one eater", () => {
  const camp = createCamp();
  const returns: number[] = [];
  const recycle = (i: number, amount: number) => {
    assert.equal(amount, GREENS);
    returns.push(i);
  };
  assert.equal(camp.forage(9, "a", () => "depleted"), "depleted");
  assert.deepEqual(camp.save().workers, []);
  assert.equal(camp.forage(9, "a", () => "ok"), "ok");
  assert.equal(camp.forage(9, "a", () => assert.fail()), "food_waiting");
  assert.equal(camp.personal("a", 0).stamina, STAMINA - 1);
  assert.equal(camp.eat(9, "b", recycle), "not_tired");
  assert.equal(camp.greens(9), 1);
  assert.equal(camp.eat(9, "a", recycle), "ok");
  assert.equal(camp.personal("a", 0).stamina, STAMINA);
  assert.equal(camp.consume(9, recycle), false);

  for (const i of [11, 10, 8]) assert.equal(camp.forage(i, "a", () => "ok"), "ok");
  assert.equal(camp.forage(7, "a", () => assert.fail()), "exhausted");
  assert.equal(camp.consume(11, recycle), true);
  assert.equal(camp.eat(11, "a", recycle), "depleted");
  assert.equal(camp.eat(10, "a", recycle), "ok");
  assert.equal(camp.personal("a", 0).stamina, fedEnergy(0));
  assert.equal(fedEnergy(0), 2);
  camp.beforeDawn(recycle);
  camp.beforeDawn(recycle);
  assert.deepEqual(returns, [9, 11, 10, 8]);
  assert.deepEqual(camp.saveGreens(), []);
});

test("saved meals are independent, validated before restore and separate from the roof and pile", () => {
  const camp = createCamp();
  for (const bad of [null, {}, [2, 2], [2, "1"], [2, -1], [2, 1.2], [2, 3]]) {
    assert.throws(() => camp.restoreGreens(bad as number[], i => i < 3), /Invalid greens/);
    assert.deepEqual(camp.saveGreens(), []);
  }
  const cells = [11, 2];
  camp.restoreGreens(cells, () => true);
  cells.length = 0;
  camp.saveGreens().pop();
  assert.deepEqual(camp.saveGreens(), [2, 11]);
  assert.equal(createCamp().greens(2), 0);
  camp.harvest(2, 33, () => "ok");
  assert.equal(camp.build(2), "ok");
  const returned = new Map<number, number>();
  camp.beforeDawn((i, n) => returned.set(i, (returned.get(i) ?? 0) + n));
  assert.equal(returned.get(2), GREENS + 3 + 1);
  assert.equal(returned.get(11), GREENS);
  assert.deepEqual(camp.at(2), { cutGrass: 0, thatch: 29 });
});
