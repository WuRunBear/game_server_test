import assert from "node:assert/strict";
import test from "node:test";
import { createCoast } from "../game/coast.js";
import { terrainAt } from "../game/environment.js";

const player = { id: "a", x: 206, y: 415 };

test("the flat stays exposed across low tide and refills only when it emerges", () => {
  const coast = createCoast(0, { remaining: 0 });
  let from = 0;
  for (const [tick, exposed, changesAt, refillAt, remaining] of [
    [0, true, 120, 480, 0], [119, true, 120, 480, 0],
    [120, false, 480, 480, 0], [479, false, 480, 480, 0],
    [480, true, 720, 1080, 1], [600, true, 720, 1080, 1],
    [719, true, 720, 1080, 1], [720, false, 1080, 1080, 1],
    [1080, true, 1320, 1680, 2],
  ] as const) {
    coast.advance(from, tick);
    const { animals, ...view } = coast.view(tick);
    assert.deepEqual(view, { id: "crabs", x: 206, y: 415, capacity: 3, remaining, exposed, changesAt, refillAt });
    assert.equal(animals.length, remaining);
    from = tick;
  }
});

test("crabs forage continuously within reach and retreat west into the sea", () => {
  const coast = createCoast(0);
  let previous = coast.view(0).animals;
  assert.equal(previous.length, 3);
  for (let tick = 1; tick <= 1200; tick++) {
    const { exposed, animals } = coast.view(tick);
    assert.equal(animals.length, 3);
    for (const [i, crab] of animals.entries()) {
      const last = previous[i];
      assert.ok(last);
      assert.ok(Math.hypot(crab.x - last.x, crab.y - last.y) < 0.6);
      if (exposed) assert.ok(Math.hypot(crab.x - player.x, crab.y - player.y) <= 20);
      if (tick % 600 === 300) {
        assert.ok(crab.x < player.x);
        assert.equal(terrainAt(crab, tick), "sea");
      }
    }
    previous = animals;
  }
  assert.notDeepEqual(coast.view(0).animals, coast.view(40).animals);
  assert.deepEqual(coast.view(0).animals, previous);
});

test("the last crab goes to one player and rejected attempts change neither bag nor stock", () => {
  const coast = createCoast(119, { remaining: 1 });
  const edge = { ...player, x: 226 };
  const a = { crab: 0 }, b = { crab: 1 };
  assert.equal(coast.gather(119, { ...edge, y: 416 }, a), "too_far");
  assert.equal(coast.gather(119, edge, b), "bag_full");
  assert.equal(coast.gather(119, edge, a), "ok");
  const other = { crab: 0 };
  assert.equal(coast.gather(119, { ...player, id: "b" }, other), "depleted");
  assert.deepEqual([a, b, other], [{ crab: 1 }, { crab: 1 }, { crab: 0 }]);
  assert.deepEqual(coast.view(119).animals, []);
  coast.advance(119, 480);
  assert.equal(coast.gather(480, player, other), "ok");
  assert.equal(other.crab, 1);
  const covered = createCoast(120);
  const empty = { crab: 0 };
  assert.equal(covered.gather(120, player, empty), "high_tide");
  assert.equal(empty.crab, 0);
  assert.equal(covered.save().remaining, 3);
});

test("offline jumps match individual ticks, including a restart at the refill boundary", () => {
  const running = createCoast(0, { remaining: 0 });
  for (let tick = 1; tick <= 1080; tick++) running.advance(tick - 1, tick);
  const skipped = createCoast(0, { remaining: 0 });
  skipped.advance(0, 1080);
  assert.deepEqual(skipped.view(1080), running.view(1080));
  const saved = skipped.save();
  assert.deepEqual(saved, { remaining: 2 });
  const restored = createCoast(1080, saved);
  saved.remaining = 0;
  const view = skipped.view(1080);
  for (const crab of view.animals) crab.x = 0;
  assert.deepEqual(restored.view(1080), running.view(1080));
  assert.deepEqual(skipped.view(1080), running.view(1080));
  restored.advance(1080, 1679);
  assert.equal(restored.save().remaining, 2);
  restored.advance(1679, 1_200_000_000);
  assert.equal(restored.save().remaining, 3);
});

test("malformed or extended coast records fail to load", () => {
  for (const saved of [
    {}, [], { remaining: 0, animals: [] },
    ...[-1, 4, NaN, 1.5, null, "1"].map(remaining => ({ remaining })),
  ]) assert.throws(() => createCoast(0, saved), /island/);
});
