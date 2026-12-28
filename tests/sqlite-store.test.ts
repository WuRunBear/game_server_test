import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { World } from "../src/core/world.js";
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  SqliteWorldStore,
  restoreWorld,
  serializeWorld,
  type WorldSnapshot,
} from "../src/persistence/index.js";

const Position = defineComponent<{ x: number; y: number }>("Position", { replicated: true });
const Score = defineComponent<{ value: number }>("Score", { replicated: "owner" });

const BASE_SAVED_AT = 1_700_000_000_000;

function makeSnapshot(
  worldId = "demo",
  tick = 1,
  savedAt = BASE_SAVED_AT + tick,
): WorldSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId,
    gameId: "demo-game",
    tick,
    nextEntityId: 3,
    savedAt,
    entities: [
      {
        id: 1,
        kind: "global",
        components: { Score: { value: tick } },
      },
      {
        id: 2,
        kind: "player",
        ownerKey: "alice",
        transform: { x: tick, y: -tick, space: "overworld" },
        components: { Position: { x: tick, y: -tick }, Score: { value: tick * 10 } },
      },
    ],
    gameState: { wave: tick, flags: ["a", `t${tick}`] },
  };
}

function snapshotFromWorld(worldId = "roundtrip"): WorldSnapshot {
  const world = new World();
  world.registerComponentType(Position);
  world.registerComponentType(Score);
  world.createEntity("global", {
    components: [[Score, { value: 3 }]],
  });
  world.createEntity("player", {
    ownerKey: "alice",
    transform: { x: 10, y: -5, space: "island" },
    components: [
      [Score, { value: 7 }],
      [Position, { x: 1, y: 2 }],
    ],
  });
  world.advanceTick();
  world.advanceTick();
  world.advanceTick();
  return serializeWorld(world, {
    worldId,
    gameId: "demo-game",
    gameState: { weather: "clear", nested: { list: [1, 2, 3] } },
    now: 1_700_000_000_123,
  });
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

const openStores: SqliteWorldStore[] = [];
const tempDirs: string[] = [];

function trackStore(store: SqliteWorldStore): SqliteWorldStore {
  openStores.push(store);
  return store;
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-sqlite-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openStores.length > 0) {
    const store = openStores.pop();
    if (store !== undefined) {
      try {
        store.close();
      } catch {
        // Store may already be closed by the test.
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Constructor and options validation
// ---------------------------------------------------------------------------

describe("SqliteWorldStore construction", () => {
  it("validates dbPath and history options", async () => {
    expect(() => new SqliteWorldStore("")).toThrow(/dbPath/);
    expect(() => new SqliteWorldStore(5 as unknown as string)).toThrow(/dbPath/);

    const badHistories: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2",
      null,
    ];
    for (const history of badHistories) {
      expect(
        () => new SqliteWorldStore(":memory:", { history: history as number }),
        `history=${String(history)}`,
      ).toThrow(/history/);
    }

    expect(
      () => new SqliteWorldStore(":memory:", null as unknown as { history?: number }),
    ).toThrow(/options/);

    const root = await makeTempDir();
    const dbPath = join(root, "nested", "unused.sqlite");
    expect(() => new SqliteWorldStore(dbPath, { history: -1 })).toThrow(/history/);
    expect(existsSync(join(root, "nested"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Round-trip, isolation, overwrite
// ---------------------------------------------------------------------------

describe("SqliteWorldStore primary snapshots", () => {
  it("round-trips World snapshots and returns detached validated copies", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:"));
    expect(await store.load("missing")).toBeNull();

    const source = snapshotFromWorld();
    await store.save(source);

    const loaded = await store.load("roundtrip");
    expect(loaded).toEqual(source);
    expect(loaded).not.toBe(source);
    expect(loaded!.entities).not.toBe(source.entities);
    expect(loaded!.gameState).not.toBe(source.gameState);

    // Mutating the caller's snapshot after save does not affect stored data.
    source.tick = 999;
    source.entities[0]!.components.Score = { value: 123 };
    (source.gameState as { weather: string }).weather = "storm";
    expect(await store.load("roundtrip")).toEqual(snapshotFromWorld());

    // Mutating a loaded copy does not affect stored data.
    loaded!.tick = 777;
    loaded!.entities[1]!.components.Position = { x: 50, y: 60 };
    (loaded!.gameState as { weather: string }).weather = "fog";
    const reloaded = await store.load("roundtrip");
    expect(reloaded).toEqual(snapshotFromWorld());

    // Restoring the loaded snapshot reproduces the world state.
    const target = new World();
    target.registerComponentType(Position);
    target.registerComponentType(Score);
    restoreWorld(target, reloaded!);
    expect(target.tick).toBe(3);
    expect(target.getNextEntityId()).toBe(3);
    expect(target.getKind(1)).toBe("global");
    expect(target.getTransform(2)).toEqual({ x: 10, y: -5, space: "island" });
    expect(target.getComponent(2, Score)).toEqual({ value: 7 });
    expect(target.getComponent(2, Position)).toEqual({ x: 1, y: 2 });
  });

  it("isolates worlds and overwrites only the target world", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:"));

    await store.save(makeSnapshot("alpha", 1));
    await store.save(makeSnapshot("beta", 2));
    expect(await store.load("alpha")).toEqual(makeSnapshot("alpha", 1));
    expect(await store.load("beta")).toEqual(makeSnapshot("beta", 2));

    await store.save(makeSnapshot("alpha", 3));
    expect(await store.load("alpha")).toEqual(makeSnapshot("alpha", 3));
    expect(await store.load("beta")).toEqual(makeSnapshot("beta", 2));

    expect(await store.loadBackup("alpha", 1)).toEqual(makeSnapshot("alpha", 1));
    expect(await store.loadBackup("beta", 1)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// History retention
// ---------------------------------------------------------------------------

describe("SqliteWorldStore history", () => {
  it("keeps the two previous snapshots by default and prunes older ones", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:"));

    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    expect(await store.load("demo")).toEqual(makeSnapshot("demo", 3));
    expect(await store.loadBackup("demo")).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 2)).toEqual(makeSnapshot("demo", 1));
    expect(await store.loadBackup("demo", 3)).toBeNull();

    await store.save(makeSnapshot("demo", 4));
    expect(await store.load("demo")).toEqual(makeSnapshot("demo", 4));
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 3));
    expect(await store.loadBackup("demo", 2)).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 3)).toBeNull();
  });

  it("supports history=0 and custom history depths", async () => {
    const disabled = trackStore(new SqliteWorldStore(":memory:", { history: 0 }));
    await disabled.save(makeSnapshot("demo", 1));
    await disabled.save(makeSnapshot("demo", 2));
    expect(await disabled.load("demo")).toEqual(makeSnapshot("demo", 2));
    expect(await disabled.loadBackup("demo", 1)).toBeNull();
    expect(await disabled.loadBackup("demo", 2)).toBeNull();

    const single = trackStore(new SqliteWorldStore(":memory:", { history: 1 }));
    await single.save(makeSnapshot("demo", 1));
    await single.save(makeSnapshot("demo", 2));
    expect(await single.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 1));
    expect(await single.loadBackup("demo", 2)).toBeNull();

    await single.save(makeSnapshot("demo", 3));
    expect(await single.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
    expect(await single.loadBackup("demo", 2)).toBeNull();
  });

  it("rejects invalid stepsBack values", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:"));
    await store.save(makeSnapshot("demo", 1));

    const badSteps: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"];
    for (const stepsBack of badSteps) {
      const error = await captureAsyncError(() =>
        store.loadBackup("demo", stepsBack as number),
      );
      expect(error.message, `stepsBack=${String(stepsBack)}`).toMatch(/stepsBack/);
    }
  });
});

// ---------------------------------------------------------------------------
// Corruption handling
// ---------------------------------------------------------------------------

describe("SqliteWorldStore corruption", () => {
  it("throws SnapshotValidationError for corrupt primary rows and leaves them unchanged", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "worlds.sqlite");
    const store = trackStore(new SqliteWorldStore(dbPath));
    await store.save(makeSnapshot("bad-json", 1));
    await store.save(makeSnapshot("bad-shape", 1));

    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare("UPDATE world_snapshots SET snapshot_json = ? WHERE world_id = ?")
        .run("{ not valid json", "bad-json");
      const corruptShape = JSON.stringify({
        ...makeSnapshot("bad-shape", 1),
        version: 99,
      });
      raw
        .prepare("UPDATE world_snapshots SET snapshot_json = ? WHERE world_id = ?")
        .run(corruptShape, "bad-shape");

      const parseError = await captureAsyncError(() => store.load("bad-json"));
      expect(parseError).toBeInstanceOf(SnapshotValidationError);
      expect(parseError.message).toContain(dbPath);
      expect(parseError.message).toContain("bad-json");

      const shapeError = await captureAsyncError(() => store.load("bad-shape"));
      expect(shapeError).toBeInstanceOf(SnapshotValidationError);
      expect(shapeError.message).toMatch(/snapshot\.version/);

      const jsonRow = raw
        .prepare("SELECT snapshot_json FROM world_snapshots WHERE world_id = ?")
        .get("bad-json") as { snapshot_json: string } | undefined;
      expect(jsonRow?.snapshot_json).toBe("{ not valid json");
      const shapeRow = raw
        .prepare("SELECT snapshot_json FROM world_snapshots WHERE world_id = ?")
        .get("bad-shape") as { snapshot_json: string } | undefined;
      expect(shapeRow?.snapshot_json).toBe(corruptShape);
    } finally {
      raw.close();
    }
  });

  it("throws SnapshotValidationError for corrupt backup rows and leaves them unchanged", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "worlds.sqlite");
    const store = trackStore(new SqliteWorldStore(dbPath));
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));

    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare("UPDATE world_snapshot_history SET snapshot_json = ? WHERE world_id = ?")
        .run("{ broken backup", "demo");

      const parseError = await captureAsyncError(() => store.loadBackup("demo", 1));
      expect(parseError).toBeInstanceOf(SnapshotValidationError);
      expect(parseError.message).toContain(dbPath);
      expect(parseError.message).toContain("demo");
      expect(parseError.message).toMatch(/backup/i);

      const corruptShape = JSON.stringify({ ...makeSnapshot("demo", 1), version: 7 });
      raw
        .prepare("UPDATE world_snapshot_history SET snapshot_json = ? WHERE world_id = ?")
        .run(corruptShape, "demo");
      const shapeError = await captureAsyncError(() => store.loadBackup("demo", 1));
      expect(shapeError).toBeInstanceOf(SnapshotValidationError);
      expect(shapeError.message).toMatch(/snapshot\.version/);

      const backupRow = raw
        .prepare("SELECT snapshot_json FROM world_snapshot_history WHERE world_id = ?")
        .get("demo") as { snapshot_json: string } | undefined;
      expect(backupRow?.snapshot_json).toBe(corruptShape);

      // Primary snapshot remains loadable and untouched.
      expect(await store.load("demo")).toEqual(makeSnapshot("demo", 2));
    } finally {
      raw.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Input validation and atomicity
// ---------------------------------------------------------------------------

describe("SqliteWorldStore validation and atomicity", () => {
  it("rejects invalid world ids and snapshots without modifying stored data", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:"));
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));

    const invalidTick = makeSnapshot("demo", 3);
    invalidTick.tick = -1;
    await expect(store.save(invalidTick)).rejects.toThrow(SnapshotValidationError);

    const wrongVersion = {
      ...makeSnapshot("demo", 3),
      version: 2,
    } as unknown as WorldSnapshot;
    await expect(store.save(wrongVersion)).rejects.toThrow(SnapshotValidationError);

    const traversal = makeSnapshot("../escape", 3);
    await expect(store.save(traversal)).rejects.toThrow(/invalid worldId/);

    // Existing primary and history are unchanged.
    expect(await store.load("demo")).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 1));
    expect(await store.loadBackup("demo", 2)).toBeNull();

    const badIds = [
      "",
      ".",
      "..",
      "../escape",
      "a/b",
      "a\\b",
      "-bad",
      "has space",
      "x".repeat(65),
      "é",
    ];
    for (const badId of badIds) {
      await expect(store.load(badId)).rejects.toThrow(/invalid worldId/);
      await expect(store.loadBackup(badId)).rejects.toThrow(/invalid worldId/);
    }

    for (const goodId of ["a.b-c_1", "A1", "Z".repeat(64)]) {
      const snapshot = makeSnapshot(goodId, 5);
      await store.save(snapshot);
      expect(await store.load(goodId)).toEqual(snapshot);
    }
  });
});

// ---------------------------------------------------------------------------
// Concurrency and failure recovery
// ---------------------------------------------------------------------------

describe("SqliteWorldStore concurrency", () => {
  it("serializes concurrent saves in call order", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:", { history: 2 }));

    const saves: Array<Promise<void>> = [];
    for (let tick = 1; tick <= 6; tick += 1) {
      saves.push(store.save(makeSnapshot("demo", tick)));
    }
    await Promise.all(saves);

    expect(await store.load("demo")).toEqual(makeSnapshot("demo", 6));
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 5));
    expect(await store.loadBackup("demo", 2)).toEqual(makeSnapshot("demo", 4));
    expect(await store.loadBackup("demo", 3)).toBeNull();
  });

  it("rolls back a failed queued save and keeps the queue usable", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "worlds.sqlite");
    const store = trackStore(new SqliteWorldStore(dbPath, { history: 2 }));
    await store.save(makeSnapshot("demo", 1));

    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TRIGGER fail_save BEFORE INSERT ON world_snapshots
        WHEN NEW.world_id = 'demo' AND NEW.snapshot_json LIKE '%"tick":999%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated save failure');
        END;
      `);

      // Fire the failing save and the next save back-to-back: the queue must
      // roll back the failed transaction and still run the later save.
      const failing = store.save(makeSnapshot("demo", 999));
      const next = store.save(makeSnapshot("demo", 2));

      const failingError = await captureAsyncError(() => failing);
      expect(failingError).not.toBeInstanceOf(SnapshotValidationError);
      expect(failingError.message).toMatch(/failed to save world "demo"/);
      expect(failingError.message).toContain("simulated save failure");

      await expect(next).resolves.toBeUndefined();
      expect(await store.load("demo")).toEqual(makeSnapshot("demo", 2));
      expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 1));
      expect(await store.loadBackup("demo", 2)).toBeNull();

      raw.exec("DROP TRIGGER fail_save");
    } finally {
      raw.close();
    }

    // A validation failure does not poison subsequent saves either.
    const invalid = makeSnapshot("demo", 3);
    invalid.tick = -1;
    await expect(store.save(invalid)).rejects.toThrow(SnapshotValidationError);
    await store.save(makeSnapshot("demo", 3));
    expect(await store.load("demo")).toEqual(makeSnapshot("demo", 3));
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
  });
});

// ---------------------------------------------------------------------------
// File-backed lifecycle
// ---------------------------------------------------------------------------

describe("SqliteWorldStore file lifecycle", () => {
  it("creates parent directories, closes idempotently and preserves data across reopen", async () => {
    const root = await makeTempDir();
    const dbPath = join(root, "nested", "deep", "worlds.sqlite");
    const store = new SqliteWorldStore(dbPath, { history: 2 });
    expect(existsSync(join(root, "nested", "deep"))).toBe(true);
    expect(existsSync(dbPath)).toBe(true);

    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    const raw = new DatabaseSync(dbPath);
    try {
      const journal = raw.prepare("PRAGMA journal_mode").get() as
        | { journal_mode: string }
        | undefined;
      expect(journal?.journal_mode).toBe("wal");
    } finally {
      raw.close();
    }

    store.close();
    expect(() => store.close()).not.toThrow();

    const loadPromise = store.load("demo");
    expect(loadPromise).toBeInstanceOf(Promise);
    await expect(loadPromise).rejects.toThrow(/SqliteWorldStore is closed/);
    await expect(store.save(makeSnapshot("demo", 4))).rejects.toThrow(
      /SqliteWorldStore is closed/,
    );
    await expect(store.loadBackup("demo", 1)).rejects.toThrow(/SqliteWorldStore is closed/);

    const reopened = trackStore(new SqliteWorldStore(dbPath));
    expect(await reopened.load("demo")).toEqual(makeSnapshot("demo", 3));
    expect(await reopened.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
    expect(await reopened.loadBackup("demo", 2)).toEqual(makeSnapshot("demo", 1));
    expect(await reopened.loadBackup("demo", 3)).toBeNull();
    reopened.close();

    // Reopening with history disabled clears stale backups on the next save.
    const noHistory = trackStore(new SqliteWorldStore(dbPath, { history: 0 }));
    await noHistory.save(makeSnapshot("demo", 4));
    expect(await noHistory.load("demo")).toEqual(makeSnapshot("demo", 4));
    expect(await noHistory.loadBackup("demo", 1)).toBeNull();
    expect(await noHistory.loadBackup("demo", 2)).toBeNull();
  });

  it("keeps the history queue intact when reopening and saving concurrently", async () => {
    const root = await makeTempDir();
    const dbPath = join(root, "concurrent.sqlite");
    const store = trackStore(new SqliteWorldStore(dbPath, { history: 2 }));
    await Promise.all([
      store.save(makeSnapshot("a", 1)),
      store.save(makeSnapshot("b", 10)),
      store.save(makeSnapshot("a", 2)),
      store.save(makeSnapshot("b", 20)),
      store.save(makeSnapshot("a", 3)),
    ]);

    expect(await store.load("a")).toEqual(makeSnapshot("a", 3));
    expect(await store.load("b")).toEqual(makeSnapshot("b", 20));
    expect(await store.loadBackup("a", 1)).toEqual(makeSnapshot("a", 2));
    expect(await store.loadBackup("a", 2)).toEqual(makeSnapshot("a", 1));
    expect(await store.loadBackup("b", 1)).toEqual(makeSnapshot("b", 10));
    expect(await store.loadBackup("b", 2)).toBeNull();
  });
});
