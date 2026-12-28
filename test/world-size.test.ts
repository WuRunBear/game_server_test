import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { WORLD_SIZE, type EntityView, type Scenario, type WorldSave } from "../src/contracts.js";
import { SquareObstacles } from "../src/navigation.js";
import { EntitySpace } from "../src/space.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

const large = 3200;

function scenario(size?: number): Scenario {
  return {
    id: "test-map",
    ...(size !== undefined && { size }),
    create() {
      const map = new SquareObstacles([], 8, size);
      const markers = new EntitySpace<EntityView>(size);
      if (size === large) markers.add({ id: "east", kind: "marker", x: 1765, y: 1600 });
      return {
        viewRadius: 160,
        nearby: (point, radius) => markers.nearby(point, radius),
        navigation: () => map,
        createPlayer() {}, step() {}, act: () => "invalid_action",
        view: () => ({}), personal: () => ({}), save: () => ({}),
      };
    },
  };
}

test("spawn, movement and observer views use each world's own bounds", () => {
  const wide = new World("same", undefined, scenario(large));
  const normal = new World("same", undefined, scenario());
  const { playerId: id } = wide.connect();
  wide.connect();
  const other = normal.connect();
  const view = () => wide.project(id, wide.snapshot());
  assert.deepEqual(wide.snapshot().players[0], { id, x: 1600, y: 1600 });
  assert.deepEqual(normal.snapshot().players[0], { id: other.playerId, x: 400, y: 400 });
  assert.equal(normal.move(other.playerId, { seq: 1, toward: true, x: 1600, y: 400 }), false);
  assert.deepEqual(view().entities, []);
  assert.ok(wide.move(id, { seq: 1, x: 1, y: 0 }));
  wide.step();
  assert.equal(view().entities?.[0]?.id, "east");
  assert.equal(wide.move(id, { seq: 2, toward: true, x: 3200.1, y: 1600 }), false);
  for (let seq = 2; seq <= 320; seq++) {
    assert.ok(wide.move(id, { seq, toward: true, x: large, y: 1600 }));
    wide.step();
    if (seq === 32) assert.equal(view().players.length, 2);
    if (seq === 33) assert.equal(view().players.length, 1);
  }
  assert.ok(wide.move(id, { seq: 321, x: 1, y: 0 }));
  wide.step();
  assert.deepEqual(view().players, [{ id, x: large, y: 1600 }]);
  assert.equal(view().onlineCount, 2);
  assert.deepEqual(view().entities, []);
  assert.ok(!("size" in view()));
});

test("navigation and sparse cells include the larger map's last coordinate", () => {
  const corner = { x: large, y: large };
  const space = new EntitySpace(large);
  space.add({ id: "last", ...corner });
  assert.deepEqual(space.nearby(corner, 0), [{ id: "last", ...corner }]);
  assert.throws(() => space.move("last", { x: large, y: large + 1 }));
  assert.throws(() => new EntitySpace().add({ id: "last", ...corner }));
  const nav = new SquareObstacles([{ x: 3100, y: 3100 }], 8, large);
  const start = { x: 3000, y: 3100 }, end = { x: 3200, y: 3100 };
  assert.deepEqual(nav.clip(start, end), { x: 3092, y: 3100 });
  assert.deepEqual(nav.clip(end, { x: 3201, y: 3100 }), end);
  const path = nav.route(start, end);
  assert.ok(path.length > 1);
  assert.deepEqual(path.at(-1), end);
  assert.deepEqual(nav.route(end, { x: 3201, y: 3100 }), []);
});

test("legacy worlds omit size and the same scenario ID cannot bypass a size mismatch", () => {
  const legacy = new World("same").save();
  const normal = new World("same", undefined, scenario(WORLD_SIZE)).save();
  const wide = new World("same", undefined, scenario(large)).save();
  assert.ok(!("size" in legacy) && !("size" in normal));
  assert.equal(wide.size, large);
  assert.deepEqual(new World("same", legacy).save(), legacy);
  assert.deepEqual(new World("same", normal, scenario()).save(), normal);
  assert.throws(() => new World("same", wide, scenario()), /Incompatible/);
  assert.throws(() => new World("same", normal, scenario(large)), /Incompatible/);
  for (const invalid of [0, -1, 3.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => new World("same", undefined, scenario(invalid)), RangeError);
    assert.throws(() => new EntitySpace(invalid), RangeError);
    assert.throws(() => new SquareObstacles([], 8, invalid), RangeError);
  }
});

test("file saves validate coordinates against their declared size and preserve reconnects", async t => {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "world-size-"));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), root);
    await rm(dir, { recursive: true, force: true });
  });
  const store = new FileStore(dir, "wide");
  const normal = new World("wide", undefined, scenario()).save();
  assert.ok(normal.version === 2);
  await store.save({ ...normal, size: WORLD_SIZE });
  assert.deepEqual(await store.load(), normal);

  const world = new World("wide", undefined, scenario(large));
  const login = world.connect();
  const record = world.save();
  assert.ok(record.version === 2);
  const [player] = record.players;
  assert.ok(player);
  player.x = large;
  player.y = large - 0.25;
  await store.save(record);
  const loaded = await store.load();
  assert.deepEqual(loaded, record);
  const restored = new World("wide", loaded, scenario(large));
  assert.deepEqual(restored.connect(login.token), login);
  assert.deepEqual(restored.snapshot().players, [{ id: login.playerId, x: large, y: large - 0.25 }]);

  const invalid = [
    { version: 1, worldId: "wide", tick: 0, players: [], size: WORLD_SIZE },
    { ...record, players: [{ ...player, x: large + 0.01 }] },
    ...[undefined, null, -1, 0, 1.5, Number.MAX_SAFE_INTEGER, WORLD_SIZE].map(size => ({ ...record, size })),
  ];
  for (const data of invalid) await assert.rejects(store.save(data as WorldSave));
  assert.deepEqual(await store.load(), record);
  for (const data of invalid) {
    await writeFile(join(dir, "wide.json"), JSON.stringify(data));
    await assert.rejects(store.load());
  }
});
