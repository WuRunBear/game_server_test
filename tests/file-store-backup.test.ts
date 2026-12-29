import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeSnapshotStorage,
  FileWorldStore,
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  type WorldSnapshot,
} from "../src/persistence/index.js";

function makeSnapshot(tick: number, worldId = "demo"): WorldSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId,
    gameId: "demo-game",
    tick,
    nextEntityId: 2,
    savedAt: 1_700_000_000_000 + tick,
    entities: [
      {
        id: 1,
        kind: "global",
        components: { Score: { value: tick } },
      },
    ],
  };
}

async function readJson(path: string): Promise<WorldSnapshot> {
  return decodeSnapshotStorage(await readFile(path, "utf8"));
}

async function captureAsyncError(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  throw new Error("expected promise to reject");
}

function callSaveSync(store: FileWorldStore, snapshot: WorldSnapshot): Promise<void> {
  let promise: Promise<void> | undefined;
  expect(() => {
    promise = store.save(snapshot);
  }).not.toThrow();
  if (promise === undefined) {
    throw new Error("save did not return a promise");
  }
  return promise;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-file-store-backup-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("FileWorldStore backups", () => {
  it("first save creates only the primary; default backups=1 keeps the previous snapshot", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);

    await store.save(makeSnapshot(1));
    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(1));

    await store.save(makeSnapshot(2));
    expect((await readdir(dir)).sort()).toEqual(["demo.json", "demo.json.bak.1"]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(2));
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(1));

    // With backups=1 the single backup slot is refreshed on every save.
    await store.save(makeSnapshot(3));
    expect((await readdir(dir)).sort()).toEqual(["demo.json", "demo.json.bak.1"]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(3));
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(2));
  });

  it("rotates and prunes history with backups=2", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });

    await store.save(makeSnapshot(1));
    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);

    await store.save(makeSnapshot(2));
    expect((await readdir(dir)).sort()).toEqual(["demo.json", "demo.json.bak.1"]);
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(1));

    await store.save(makeSnapshot(3));
    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(3));
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(2));
    expect(await readJson(join(dir, "demo.json.bak.2"))).toEqual(makeSnapshot(1));

    // The fourth save prunes the oldest snapshot (tick 1).
    await store.save(makeSnapshot(4));
    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(4));
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(3));
    expect(await readJson(join(dir, "demo.json.bak.2"))).toEqual(makeSnapshot(2));
  });

  it("backups=0 creates no backup files at all", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 0 });

    await store.save(makeSnapshot(1));
    await store.save(makeSnapshot(2));
    await store.save(makeSnapshot(3));

    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(3));
  });

  it("rejects invalid backups values in the constructor", () => {
    const dir = "/tmp/unused-for-constructor-validation";
    const invalidValues: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "1",
      true,
    ];
    for (const backups of invalidValues) {
      expect(
        () => new FileWorldStore(dir, { backups: backups as number }),
        `backups=${String(backups)}`,
      ).toThrow(/backups must be an integer >= 0/);
    }
    expect(() => new FileWorldStore(dir, null as unknown as { backups?: number })).toThrow(
      /options must be an object/,
    );
    expect(() => new FileWorldStore(dir, { backups: 0 })).not.toThrow();
    expect(() => new FileWorldStore(dir, { backups: 3 })).not.toThrow();
    expect(() => new FileWorldStore(dir)).not.toThrow();
  });

  it("serializes concurrent saves in call order and keeps the correct backup history", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });

    const saves: Array<Promise<void>> = [];
    for (let tick = 1; tick <= 6; tick += 1) {
      saves.push(store.save(makeSnapshot(tick)));
    }
    await Promise.all(saves);

    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(6));
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(5));
    expect(await readJson(join(dir, "demo.json.bak.2"))).toEqual(makeSnapshot(4));
  });

  it("failed validation leaves primary and backups untouched and the queue continues", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot(1));
    await store.save(makeSnapshot(2));
    await store.save(makeSnapshot(3));

    const primaryPath = join(dir, "demo.json");
    const bak1Path = join(dir, "demo.json.bak.1");
    const bak2Path = join(dir, "demo.json.bak.2");
    const primaryBytes = await readFile(primaryPath, "utf8");
    const bak1Bytes = await readFile(bak1Path, "utf8");
    const bak2Bytes = await readFile(bak2Path, "utf8");

    const invalid = makeSnapshot(4);
    invalid.tick = -1;
    const invalidPromise = callSaveSync(store, invalid);
    expect(invalidPromise).toBeInstanceOf(Promise);
    await expect(invalidPromise).rejects.toThrow(SnapshotValidationError);

    // Unsafe world ids also reject asynchronously (not a synchronous throw).
    const traversal = makeSnapshot(4, "../escape");
    const traversalPromise = callSaveSync(store, traversal);
    await expect(traversalPromise).rejects.toThrow(/invalid worldId/);

    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readFile(primaryPath, "utf8")).toBe(primaryBytes);
    expect(await readFile(bak1Path, "utf8")).toBe(bak1Bytes);
    expect(await readFile(bak2Path, "utf8")).toBe(bak2Bytes);

    await store.save(makeSnapshot(4));
    expect(await readJson(primaryPath)).toEqual(makeSnapshot(4));
    expect(await readJson(bak1Path)).toEqual(makeSnapshot(3));
    expect(await readJson(bak2Path)).toEqual(makeSnapshot(2));
  });

  it("IO failure during backup rotation preserves primary and backups and the queue continues", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot(1));
    await store.save(makeSnapshot(2));

    const primaryPath = join(dir, "demo.json");
    const bak1Path = join(dir, "demo.json.bak.1");
    const bak2Path = join(dir, "demo.json.bak.2");

    // A directory at the rotation destination makes renaming .bak.1 -> .bak.2 fail.
    // The primary swap already happened atomically before rotation, so the new
    // primary is valid and the old backups remain intact; the save rejects and
    // stresses cleanup of temp files/staging.
    await mkdir(bak2Path);
    const error = await captureAsyncError(() => store.save(makeSnapshot(3)));
    expect(error.message).toMatch(/failed to save world "demo"/);

    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readJson(primaryPath)).toEqual(makeSnapshot(3));
    expect(await readJson(bak1Path)).toEqual(makeSnapshot(1));

    await rm(bak2Path, { recursive: true, force: true });
    await store.save(makeSnapshot(4));
    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readJson(primaryPath)).toEqual(makeSnapshot(4));
    expect(await readJson(bak1Path)).toEqual(makeSnapshot(3));
    expect(await readJson(bak2Path)).toEqual(makeSnapshot(1));
  });

  it("load fails fast on a corrupt primary even when a valid backup exists", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);
    await store.save(makeSnapshot(1));
    await store.save(makeSnapshot(2));

    const primaryPath = join(dir, "demo.json");
    const bak1Path = join(dir, "demo.json.bak.1");
    const validBackupBytes = await readFile(bak1Path, "utf8");

    const corruptJson = "{ this is not json";
    await writeFile(primaryPath, corruptJson, "utf8");
    const parseError = await captureAsyncError(() => store.load("demo"));
    expect(parseError).toBeInstanceOf(SnapshotValidationError);
    expect(parseError.message).toContain(primaryPath);
    expect(await readFile(primaryPath, "utf8")).toBe(corruptJson);
    expect(await readFile(bak1Path, "utf8")).toBe(validBackupBytes);
    expect((await readdir(dir)).sort()).toEqual(["demo.json", "demo.json.bak.1"]);

    const mismatched = JSON.stringify({ ...makeSnapshot(2), version: 99 });
    await writeFile(primaryPath, mismatched, "utf8");
    const shapeError = await captureAsyncError(() => store.load("demo"));
    expect(shapeError).toBeInstanceOf(SnapshotValidationError);
    expect(shapeError.message).toMatch(/snapshot\.version/);
    expect(await readFile(primaryPath, "utf8")).toBe(mismatched);
    expect(await readFile(bak1Path, "utf8")).toBe(validBackupBytes);

    // Missing primary still returns null, even when a backup exists.
    await rm(primaryPath);
    expect(await store.load("demo")).toBeNull();
    expect(await readFile(bak1Path, "utf8")).toBe(validBackupBytes);
  });

  it("backups persist across a new FileWorldStore instance on the same directory", async () => {
    const dir = await makeTempDir();
    const firstStore = new FileWorldStore(dir, { backups: 2 });
    await firstStore.save(makeSnapshot(1));
    await firstStore.save(makeSnapshot(2));
    await firstStore.save(makeSnapshot(3));

    const secondStore = new FileWorldStore(dir, { backups: 2 });
    expect(await secondStore.load("demo")).toEqual(makeSnapshot(3));

    await secondStore.save(makeSnapshot(4));
    expect((await readdir(dir)).sort()).toEqual([
      "demo.json",
      "demo.json.bak.1",
      "demo.json.bak.2",
    ]);
    expect(await readJson(join(dir, "demo.json"))).toEqual(makeSnapshot(4));
    expect(await readJson(join(dir, "demo.json.bak.1"))).toEqual(makeSnapshot(3));
    expect(await readJson(join(dir, "demo.json.bak.2"))).toEqual(makeSnapshot(2));
  });

  it("defers snapshot validation to the queued task instead of running it synchronously", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);

    const snapshot = makeSnapshot(1);
    let worldIdReads = 0;
    Object.defineProperty(snapshot, "worldId", {
      enumerable: true,
      configurable: true,
      get() {
        worldIdReads += 1;
        return "demo";
      },
    });

    const promise = store.save(snapshot);
    expect(worldIdReads).toBe(0);
    await promise;
    expect(worldIdReads).toBeGreaterThan(0);
    expect(await store.load("demo")).toEqual(makeSnapshot(1));
  });
});
