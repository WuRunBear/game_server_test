import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { WORLD_SIZE, type WorldSave } from "../src/contracts.js";
import { assertWorldId, FileStore } from "../src/storage.js";

async function temporaryDirectory(t: TestContext): Promise<string> {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "world-store-"));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), root);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

const player = { id: "one", tokenHash: "a".repeat(64), x: 0, y: WORLD_SIZE };
const sample: WorldSave = { version: 1, worldId: "alpha", tick: 0, players: [player] };

test("only bounded ASCII world IDs can become filenames", () => {
  assertWorldId("A_0-z");
  assertWorldId("x".repeat(64));
  for (const id of ["", "a/b", "..\\x", ".", "a.b", " b", "界", "x".repeat(65)]) {
    assert.throws(() => new FileStore(".", id));
  }
});

test("missing saves return null and worlds reload independently", async (t) => {
  const dir = join(await temporaryDirectory(t), "nested");
  const first = new FileStore(dir, "alpha");
  assert.equal(await first.load(), null);
  await first.save(sample);
  const second = new FileStore(dir, "beta");
  assert.equal(await second.load(), null);
  const other = { ...sample, worldId: "beta", tick: 7, players: [] };
  await second.save(other);
  assert.deepEqual(await new FileStore(dir, "alpha").load(), sample);
  assert.deepEqual(await new FileStore(dir, "beta").load(), other);
  assert.deepEqual((await readdir(dir)).sort(), ["alpha.json", "beta.json"]);
});

test("queued saves capture a snapshot immediately and reads observe call order", async (t) => {
  const store = new FileStore(await temporaryDirectory(t), "alpha");
  const moving = { ...player };
  const current = { ...sample, players: [moving] };
  const first = store.save(current);
  const between = store.load();
  moving.x = 12.5;
  current.tick++;
  await Promise.all([first, store.save(current)]);
  assert.deepEqual(await between, sample);
  assert.deepEqual(await store.load(), current);
});

test("invalid saves cannot overwrite valid data and corrupt files fail to load", async (t) => {
  const dir = await temporaryDirectory(t);
  const path = join(dir, "alpha.json");
  const store = new FileStore(dir, "alpha");
  await store.save(sample);
  const invalid = [
    null, { ...sample, version: 2 }, { ...sample, worldId: "other" },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(tick => ({ ...sample, tick })),
    ...[
      {}, [null], [{ ...player, id: " " }], [{ ...player, tokenHash: "A".repeat(64) }],
      [{ ...player, tokenHash: "a".repeat(63) }], [{ ...player, x: -1 }],
      [{ ...player, y: WORLD_SIZE + 1 }], [{ ...player, y: NaN }],
      [player, { ...player, id: "two" }], [player, { ...player, tokenHash: "b".repeat(64) }],
    ].map(players => ({ ...sample, players })),
  ];
  for (const record of invalid) await assert.rejects(store.save(record as WorldSave));
  assert.deepEqual(await store.load(), sample);
  for (const text of ["{", ...invalid.map(record => JSON.stringify(record))]) {
    await writeFile(path, text);
    await assert.rejects(store.load());
  }
});

test("a failed rename cleans up the temporary file and allows a later save", async (t) => {
  const dir = await temporaryDirectory(t);
  const target = join(dir, "alpha.json");
  const store = new FileStore(dir, "alpha");
  await mkdir(target);
  await assert.rejects(store.load());
  await assert.rejects(store.save(sample));
  assert.deepEqual(await readdir(dir), ["alpha.json"]);
  await rmdir(target);
  await store.save(sample);
  assert.deepEqual(await store.load(), sample);
});
