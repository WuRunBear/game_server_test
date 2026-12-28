import assert from "node:assert/strict";
import test from "node:test";
import { WORLD_SIZE } from "../src/contracts.js";
import { EntitySpace } from "../src/space.js";

type Entity = { id: string; x: number; y: number; value: number };
const origin = { id: "a", x: 0, y: 0, value: 7 };
const corner = { id: "b", x: WORLD_SIZE, y: WORLD_SIZE, value: 8 };
const ids = (entities: Entity[]) => entities.map(entity => entity.id).sort();

test("independent spaces retain insertion order through movement, removal and reinsertion", () => {
  const first = new EntitySpace<Entity>();
  const second = new EntitySpace<Entity>();
  first.add(origin);
  first.add(corner);
  second.add(origin);
  assert.equal(first.size, 2);
  assert.equal(first.move("missing", corner), false);
  assert.equal(first.remove("missing"), false);
  assert.equal(first.get("missing"), undefined);
  assert.ok(first.move("a", { x: 63.5, y: 20 }));
  assert.ok(first.move("a", corner));
  assert.deepEqual(first.nearby(origin, 0), []);
  assert.deepEqual(ids(first.nearby(corner, 0)), ["a", "b"]);
  assert.deepEqual(first.all().map(e => e.id), ["a", "b"]);
  assert.ok(first.remove("a"));
  assert.deepEqual(first.nearby(corner, 0), [corner]);
  assert.ok(first.remove("b"));
  assert.equal(first.size, 0);
  assert.deepEqual(first.nearby(corner, 0), []);
  first.add(corner);
  first.add(origin);
  assert.deepEqual(first.all(), [corner, origin]);
  assert.deepEqual(second.all(), [origin]);
  assert.deepEqual(second.nearby(origin, 0), [origin]);
});

test("external records and query results cannot corrupt the index or inject fields through move", () => {
  const space = new EntitySpace<Entity>();
  const input = { ...origin };
  space.add(input);
  Object.assign(input, corner);
  assert.deepEqual(space.get("a"), origin);
  const target = { ...corner, tokenHash: "private" };
  assert.ok(space.move("a", target));
  target.x = 0;
  const expected = { ...origin, x: WORLD_SIZE, y: WORLD_SIZE };
  const item = space.get("a");
  assert.ok(item);
  assert.deepEqual(item, expected);
  for (const result of [item, ...space.all(), ...space.nearby(corner, 0)]) {
    Object.assign(result, { ...origin, id: "other", value: 9 });
  }
  assert.deepEqual(space.get("a"), expected);
  assert.deepEqual(space.nearby(corner, 0), [expected]);
  assert.deepEqual(space.nearby(origin, 0), []);
});

test("replacement swaps whole records without reordering them or retaining caller references", () => {
  const space = new EntitySpace<Entity & { note?: string }>();
  assert.equal(space.replace(origin), false);
  assert.equal(space.size, 0);
  space.add({ ...origin, note: "old" });
  space.add(corner);
  const update = space.get("a");
  assert.ok(update);
  update.value++;
  assert.ok(space.replace(update));
  Object.assign(update, corner);
  assert.deepEqual(space.nearby(origin, 0), [{ ...origin, note: "old", value: 8 }]);

  const moved = { ...origin, x: WORLD_SIZE, value: 9 };
  assert.ok(space.replace(moved));
  assert.deepEqual(space.nearby(origin, 0), []);
  assert.deepEqual(space.nearby(moved, 0), [moved]);
  assert.deepEqual(space.all(), [moved, corner]);
});

test("invalid additions, moves, replacements and queries leave both lookup methods unchanged", () => {
  const space = new EntitySpace<Entity>();
  space.add(origin);
  for (const id of ["", "  ", "a"]) assert.throws(() => space.add({ ...corner, id }));
  for (const invalid of [-0.1, WORLD_SIZE + 0.1, NaN, -Infinity, Infinity]) {
    for (const point of [{ ...corner, x: invalid }, { ...corner, y: invalid }]) {
      assert.throws(() => space.add(point), RangeError);
      assert.throws(() => space.move("a", point), RangeError);
      assert.throws(() => space.replace({ ...point, id: "a" }), RangeError);
      assert.throws(() => space.nearby(point, 10), RangeError);
    }
  }
  for (const radius of [-1, NaN, Infinity]) assert.throws(() => space.nearby(origin, radius), RangeError);
  assert.equal(space.size, 1);
  assert.deepEqual(space.get("a"), origin);
  assert.deepEqual(space.nearby(origin, 0), [origin]);
  assert.deepEqual(space.nearby(corner, Number.MAX_VALUE), [origin]);
});

test("circle queries include exact boundaries across cells and exclude box corners", () => {
  const space = new EntitySpace<Entity>();
  const center = { x: 64, y: 64 };
  for (const [id, x, y] of [
    ["nw", 61, 60], ["ne", 68, 61], ["sw", 60, 67], ["se", 67, 68],
    ["middle", 64, 64], ["outside", 68, 68], ["fraction", 64, 69.001],
  ] as const) space.add({ id, x, y, value: 0 });
  assert.deepEqual(ids(space.nearby(center, 5)), ["middle", "ne", "nw", "se", "sw"]);
  assert.deepEqual(ids(space.nearby(center, 0)), ["middle"]);
  assert.deepEqual(ids(space.nearby({ x: 0, y: 64 }, 64)), ["middle", "nw", "sw"]);
});

test("seeded additions, moves, replacements and removals agree with a full scan", () => {
  const space = new EntitySpace<Entity>();
  const model = new Map<string, Entity>();
  let seed = 123456;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const point = () => ({ x: random() * WORLD_SIZE, y: random() * WORLD_SIZE });
  for (let i = 0; i < 2000; i++) {
    const id = String(Math.floor(random() * 120));
    const current = model.get(id);
    if (!current) {
      const entity = { id, ...point(), value: i };
      space.add(entity);
      model.set(id, entity);
    } else if (random() < 0.25) {
      assert.ok(space.remove(id));
      model.delete(id);
    } else if (random() < 0.5) {
      const replacement = { id, ...point(), value: i };
      assert.ok(space.replace(replacement));
      model.set(id, replacement);
    } else {
      const next = point();
      assert.ok(space.move(id, next));
      model.set(id, { ...current, ...next });
    }
    const center = point();
    const radius = random() * WORLD_SIZE / 2;
    const expected = [...model.values()].filter(e => Math.hypot(e.x - center.x, e.y - center.y) <= radius);
    assert.deepEqual(ids(space.nearby(center, radius)), ids(expected));
    assert.equal(space.size, model.size);
  }
  assert.deepEqual(space.all(), [...model.values()]);
});
