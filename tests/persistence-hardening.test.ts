import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { World } from "../src/core/world.js";
import { defineGame, type GameDefinition } from "../src/game/definition.js";
import {
  decodeSnapshotStorage,
  encodeSnapshotStorage,
  FileWorldStore,
  MemoryWorldStore,
  migrateSnapshotDocument,
  SNAPSHOT_CONTAINER_FORMAT,
  SNAPSHOT_CONTAINER_VERSION,
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotMigrationError,
  SnapshotValidationError,
  SqliteWorldStore,
  validateSnapshot,
  type SnapshotCompression,
  type WorldSnapshot,
  type WorldStore,
} from "../src/persistence/index.js";
import { WorldHost } from "../src/server/host.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-hardening-"));
  tempDirs.push(dir);
  return dir;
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

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  throw new Error("expected function to throw");
}

function makeSnapshot(worldId = "demo", tick = 1, size = 1): WorldSnapshot {
  const entities: WorldSnapshot["entities"] = [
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
      components: { Score: { value: tick * 10 } },
    },
  ];
  if (size > 1) {
    for (let index = 0; index < size; index += 1) {
      entities.push({
        id: 10 + index,
        kind: "filler",
        components: {
          Marker: {
            name: `entity-${index}`,
            description: "repetitive snapshot payload for compression measurement ".repeat(4),
            values: [index, index + 1, index + 2, index + 3],
          },
        },
      });
    }
  }
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId,
    gameId: "demo-game",
    tick,
    nextEntityId: 10 + size + 1,
    savedAt: 1_700_000_000_000 + tick,
    entities,
    gameState: {
      wave: tick,
      flags: ["a", `t${tick}`],
      narrative: "deterministic state ".repeat(size),
    },
  };
}

/** Old v1 raw document: unsorted entities/components and missing optional fields. */
function makeLegacyV1Snapshot(worldId = "legacy", tick = 4): Record<string, unknown> {
  return {
    format: SNAPSHOT_FORMAT,
    version: 1,
    worldId,
    gameId: "demo-game",
    tick,
    nextEntityId: 5,
    savedAt: 1_700_000_000_000 + tick,
    entities: [
      {
        id: 3,
        kind: "player",
        ownerKey: "bob",
        transform: { x: 2, y: 3, space: "island" },
        components: { Zeta: { z: 1 }, Alpha: { a: 2 } },
      },
      {
        id: 1,
        kind: "global",
        components: { Score: { value: tick } },
      },
    ],
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Compression + versioned storage container
// ---------------------------------------------------------------------------

describe("snapshot container compression", () => {
  it("round-trips gzip and none containers with deterministic payloads and size reduction", async () => {
    const snapshot = makeSnapshot("compress", 7, 120);
    const gzipText = await encodeSnapshotStorage(snapshot, "gzip");
    const gzipAgain = await encodeSnapshotStorage(snapshot, "gzip");
    expect(gzipAgain).toBe(gzipText);

    const noneText = await encodeSnapshotStorage(snapshot, "none");
    expect(Buffer.byteLength(gzipText, "utf8")).toBeLessThan(Buffer.byteLength(noneText, "utf8"));

    const gzipContainer = JSON.parse(gzipText) as Record<string, unknown>;
    expect(gzipContainer).toMatchObject({
      format: SNAPSHOT_CONTAINER_FORMAT,
      version: SNAPSHOT_CONTAINER_VERSION,
      compression: "gzip",
      payloadEncoding: "base64",
      snapshotFormat: SNAPSHOT_FORMAT,
      snapshotVersion: SNAPSHOT_VERSION,
      worldId: "compress",
      gameId: "demo-game",
    });
    expect(typeof gzipContainer.payload).toBe("string");
    // Envelope has no timestamps; deterministic snapshot content lives in payload.
    expect("savedAt" in gzipContainer).toBe(false);

    const noneContainer = JSON.parse(noneText) as Record<string, unknown>;
    expect(noneContainer).toMatchObject({
      format: SNAPSHOT_CONTAINER_FORMAT,
      version: SNAPSHOT_CONTAINER_VERSION,
      compression: "none",
      payloadEncoding: "utf8",
    });

    const decodedGzip = await decodeSnapshotStorage(gzipText);
    const decodedNone = await decodeSnapshotStorage(noneText);
    expect(decodedGzip).toEqual(snapshot);
    expect(decodedNone).toEqual(snapshot);
    expect(JSON.stringify(decodedGzip)).toBe(JSON.stringify(snapshot));
    expect(decodedGzip).not.toBe(snapshot);
  });

  it("supports compression options and SNAPSHOT_COMPRESSION env validation", async () => {
    const dir = await makeTempDir();
    const snapshot = makeSnapshot("env", 1);

    const previous = process.env.SNAPSHOT_COMPRESSION;
    try {
      delete process.env.SNAPSHOT_COMPRESSION;
      const defaultStore = new FileWorldStore(dir);
      await defaultStore.save(snapshot);
      const defaultContainer = JSON.parse(await readFile(join(dir, "env.json"), "utf8"));
      expect(defaultContainer.compression).toBe("gzip");

      process.env.SNAPSHOT_COMPRESSION = "none";
      const noneDir = await makeTempDir();
      const envNone = new FileWorldStore(noneDir);
      await envNone.save(snapshot);
      const noneContainer = JSON.parse(await readFile(join(noneDir, "env.json"), "utf8"));
      expect(noneContainer.compression).toBe("none");
      expect(await envNone.load("env")).toEqual(snapshot);

      // Explicit option wins over env.
      const explicitGzip = new FileWorldStore(noneDir, { backups: 0, compression: "gzip" });
      await explicitGzip.save(makeSnapshot("env", 2));
      expect(
        (JSON.parse(await readFile(join(noneDir, "env.json"), "utf8")) as { compression: string })
          .compression,
      ).toBe("gzip");

      process.env.SNAPSHOT_COMPRESSION = "zstd";
      expect(() => new FileWorldStore(dir)).toThrow(/SNAPSHOT_COMPRESSION/);
      expect(() => new SqliteWorldStore(":memory:")).toThrow(/SNAPSHOT_COMPRESSION/);
      expect(() => new MemoryWorldStore()).toThrow(/SNAPSHOT_COMPRESSION/);
      const sqlite = new SqliteWorldStore(":memory:", { compression: "none" });
      try {
        await sqlite.save(snapshot);
        expect(await sqlite.load("env")).toEqual(snapshot);
      } finally {
        sqlite.close();
      }
    } finally {
      if (previous === undefined) delete process.env.SNAPSHOT_COMPRESSION;
      else process.env.SNAPSHOT_COMPRESSION = previous;
    }

    for (const bad of ["zip", null, 123] as unknown as SnapshotCompression[]) {
      expect(
        () => new FileWorldStore(dir, { compression: bad }),
        `compression=${String(bad)}`,
      ).toThrow(/compression/i);
    }
    // Memory and SQLite round-trip both compressions.
    for (const compression of ["gzip", "none"] as const) {
      const memory = new MemoryWorldStore({ compression });
      await memory.save(snapshot);
      expect(await memory.load("env")).toEqual(snapshot);

      const sqlite = new SqliteWorldStore(":memory:", { compression });
      try {
        await sqlite.save(snapshot);
        expect(await sqlite.load("env")).toEqual(snapshot);
      } finally {
        sqlite.close();
      }
    }
  });

  it("auto-detects legacy raw JSON and fails fast on corrupt gzip/metadata/container data", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 1 });
    const snapshot = makeSnapshot("codec", 2);
    await store.save(snapshot);
    const filePath = join(dir, "codec.json");

    // Legacy raw uncompressed snapshot (v1) is migrated on load.
    const legacy = makeLegacyV1Snapshot("codec", 5);
    const legacyPath = join(dir, "legacy.json");
    await writeFile(legacyPath, JSON.stringify(legacy), "utf8");
    const legacyStore = new FileWorldStore(dir);
    const loadedLegacy = await legacyStore.load("legacy");
    expect(loadedLegacy).not.toBeNull();
    expect(loadedLegacy!.version).toBe(SNAPSHOT_VERSION);
    expect(loadedLegacy!.entities.map((entity) => entity.id)).toEqual([1, 3]);
    expect(Object.keys(loadedLegacy!.entities[1]!.components)).toEqual(["Alpha", "Zeta"]);
    expect(loadedLegacy!.tick).toBe(5);
    // Legacy file itself is not silently overwritten by load.
    expect(JSON.parse(await readFile(legacyPath, "utf8"))).toEqual(legacy);

    const validText = await readFile(filePath, "utf8");
    const validContainer = JSON.parse(validText) as Record<string, unknown>;

    // Corrupt/truncated gzip payload fails fast, includes source, leaves file intact.
    const corruptGzip = JSON.stringify({
      ...validContainer,
      payload: String(validContainer.payload).slice(0, 12),
    });
    await writeFile(filePath, corruptGzip, "utf8");
    const gzipError = await captureAsyncError(() => store.load("codec"));
    expect(gzipError).toBeInstanceOf(SnapshotValidationError);
    expect(gzipError.message).toMatch(/gzip/i);
    expect(gzipError.message).toContain(filePath);
    expect(await readFile(filePath, "utf8")).toBe(corruptGzip);

    // Metadata mismatch between container header and payload fails fast.
    const mismatched = JSON.stringify({ ...validContainer, gameId: "other-game" });
    await writeFile(filePath, mismatched, "utf8");
    const mismatchError = await captureAsyncError(() => store.load("codec"));
    expect(mismatchError).toBeInstanceOf(SnapshotValidationError);
    expect(mismatchError.message).toMatch(/metadata mismatch|gameId/i);
    expect(await readFile(filePath, "utf8")).toBe(mismatched);

    // Unknown container version fails fast with a migration/validation error.
    const newerContainer = JSON.stringify({ ...validContainer, version: 99 });
    await writeFile(filePath, newerContainer, "utf8");
    const versionError = await captureAsyncError(() => store.load("codec"));
    expect(versionError).toBeInstanceOf(SnapshotValidationError);
    expect(versionError.message).toMatch(/container version/i);
    expect(await readFile(filePath, "utf8")).toBe(newerContainer);

    // Corrupt gzip in SQLite also fails fast and leaves the row untouched.
    const dbDir = await makeTempDir();
    const dbPath = join(dbDir, "worlds.sqlite");
    const sqliteStore = new SqliteWorldStore(dbPath);
    await sqliteStore.save(snapshot);
    sqliteStore.close();
    const rawDb = new DatabaseSync(dbPath);
    try {
      const row = rawDb
        .prepare("SELECT snapshot_json FROM world_snapshots WHERE world_id = ?")
        .get("codec") as { snapshot_json: string };
      const rowContainer = JSON.parse(row.snapshot_json) as Record<string, unknown>;
      const corruptRow = JSON.stringify({
        ...rowContainer,
        payload: String(rowContainer.payload).slice(0, 10),
      });
      rawDb
        .prepare("UPDATE world_snapshots SET snapshot_json = ? WHERE world_id = ?")
        .run(corruptRow, "codec");
      const reopened = new SqliteWorldStore(dbPath);
      try {
        const error = await captureAsyncError(() => reopened.load("codec"));
        expect(error).toBeInstanceOf(SnapshotValidationError);
        expect(error.message).toMatch(/gzip/i);
        expect(error.message).toContain(dbPath);
        const after = rawDb
          .prepare("SELECT snapshot_json FROM world_snapshots WHERE world_id = ?")
          .get("codec") as { snapshot_json: string };
        expect(after.snapshot_json).toBe(corruptRow);
      } finally {
        reopened.close();
      }
    } finally {
      rawDb.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Versioned migrations
// ---------------------------------------------------------------------------

describe("snapshot migrations", () => {
  it("applies migrations sequentially and rejects unknown/newer versions", () => {
    const steps: number[] = [];
    const migrations = new Map<number, (document: Record<string, unknown>) => Record<string, unknown>>([
      [
        1,
        (document) => {
          steps.push(1);
          return { ...document, version: 2, first: true };
        },
      ],
      [
        2,
        (document) => {
          steps.push(2);
          return { ...document, version: 3, second: true };
        },
      ],
    ]);
    const result = migrateSnapshotDocument(
      { version: 1, format: SNAPSHOT_FORMAT },
      { targetVersion: 3, migrations },
    ) as Record<string, unknown>;
    expect(steps).toEqual([1, 2]);
    expect(result).toMatchObject({ version: 3, first: true, second: true });

    for (const version of [0, -1, 99, "1", undefined, 1.5]) {
      const error = captureError(() =>
        migrateSnapshotDocument({ version, format: SNAPSHOT_FORMAT }),
      );
      expect(error, `version=${String(version)}`).toBeInstanceOf(SnapshotMigrationError);
      expect(error).toBeInstanceOf(SnapshotValidationError);
      expect(error.message).toMatch(/snapshot\.version/);
    }

    const future = captureError(() =>
      migrateSnapshotDocument({ version: SNAPSHOT_VERSION + 1, format: SNAPSHOT_FORMAT }),
    );
    expect(future).toBeInstanceOf(SnapshotMigrationError);
    expect(future.message).toMatch(/newer than supported/);

    const failed = captureError(() =>
      migrateSnapshotDocument(
        { version: 1, format: SNAPSHOT_FORMAT },
        {
          migrations: new Map([
            [
              1,
              () => {
                throw new Error("boom");
              },
            ],
          ]),
        },
      ),
    );
    expect(failed).toBeInstanceOf(SnapshotMigrationError);
    expect(failed.message).toMatch(/migration from version 1 to 2 failed: boom/);

    const stalled = captureError(() =>
      migrateSnapshotDocument(
        { version: 1, format: SNAPSHOT_FORMAT },
        { migrations: new Map([[1, (doc) => ({ ...doc, version: 1 })]]) },
      ),
    );
    expect(stalled).toBeInstanceOf(SnapshotMigrationError);
    expect(stalled.message).toMatch(/did not advance version/);

    expect(migrateSnapshotDocument(null)).toBeNull();
  });

  it("migrates v1 raw snapshots through File/Sqlite/Memory load and validates after migration", async () => {
    const legacy = makeLegacyV1Snapshot("migrate", 9);
    const legacyJson = JSON.stringify(legacy);

    // File backend: raw legacy JSON -> migrated current snapshot.
    const dir = await makeTempDir();
    await writeFile(join(dir, "migrate.json"), legacyJson, "utf8");
    const fileStore = new FileWorldStore(dir);
    const fromFile = await fileStore.load("migrate");
    expect(fromFile).not.toBeNull();
    expect(fromFile!.version).toBe(SNAPSHOT_VERSION);
    expect(fromFile!.entities.map((entity) => entity.id)).toEqual([1, 3]);
    expect(Object.keys(fromFile!.entities[1]!.components)).toEqual(["Alpha", "Zeta"]);
    expect(fromFile!.tick).toBe(9);
    expect(await readFile(join(dir, "migrate.json"), "utf8")).toBe(legacyJson);

    // Memory backend: raw legacy JSON stored internally.
    const memory = new MemoryWorldStore();
    const internals = memory as unknown as { snapshots: Map<string, string> };
    internals.snapshots.set("migrate", legacyJson);
    const fromMemory = await memory.load("migrate");
    expect(fromMemory).toEqual(fromFile);

    // SQLite backend: raw legacy JSON row.
    const dbDir = await makeTempDir();
    const dbPath = join(dbDir, "worlds.sqlite");
    const createDb = new SqliteWorldStore(dbPath);
    createDb.close();
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(
          "INSERT INTO world_snapshots (world_id, snapshot_json, updated_at) VALUES (?, ?, ?)",
        )
        .run("migrate", legacyJson, 1_700_000_000_000 + 9);
    } finally {
      rawDb.close();
    }
    const sqliteStore = new SqliteWorldStore(dbPath);
    try {
      const fromSqlite = await sqliteStore.load("migrate");
      expect(fromSqlite).toEqual(fromFile);
    } finally {
      sqliteStore.close();
    }

    // Validation runs after migration: bad v1 data still fails with path.
    const invalidLegacy = { ...legacy, tick: -1 };
    await writeFile(join(dir, "bad-tick.json"), JSON.stringify(invalidLegacy), "utf8");
    const badTickError = await captureAsyncError(() => fileStore.load("bad-tick"));
    expect(badTickError).toBeInstanceOf(SnapshotValidationError);
    expect(badTickError.message).toMatch(/snapshot\.tick/);

    // Unknown/newer snapshot versions fail fast with SnapshotMigrationError
    // (a SnapshotValidationError) and leave the stored file untouched.
    const futureJson = JSON.stringify({ ...legacy, version: 99 });
    await writeFile(join(dir, "future.json"), futureJson, "utf8");
    const futureError = await captureAsyncError(() => fileStore.load("future"));
    expect(futureError).toBeInstanceOf(SnapshotMigrationError);
    expect(futureError).toBeInstanceOf(SnapshotValidationError);
    expect(futureError.message).toMatch(/snapshot\.version/);
    expect(futureError.message).toContain(join(dir, "future.json"));
    expect(await readFile(join(dir, "future.json"), "utf8")).toBe(futureJson);
  });
});

// ---------------------------------------------------------------------------
// File atomic swap, backup rotation and crash recovery
// ---------------------------------------------------------------------------

describe("FileWorldStore crash safety", () => {
  it("ignores and cleans stale temp files and recovers primary after interrupted writes", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("crash", 1));
    await store.save(makeSnapshot("crash", 2));
    expect(await store.load("crash")).toEqual(makeSnapshot("crash", 2));
    expect(await store.loadBackup("crash", 1)).toEqual(makeSnapshot("crash", 1));

    // Simulate crash leftovers: current temp, backup staging temp and legacy temp.
    const leftovers = [
      ".crash.tmp.99999.1",
      ".crash.bak.tmp.99999.2",
      ".crash.99999.3.tmp",
    ];
    for (const name of leftovers) {
      await writeFile(join(dir, name), "truncated garbage {", "utf8");
    }

    const restarted = new FileWorldStore(dir, { backups: 2 });
    expect(await restarted.load("crash")).toEqual(makeSnapshot("crash", 2));
    const entries = (await readdir(dir)).sort();
    expect(entries).toEqual(["crash.json", "crash.json.bak.1"]);
    for (const name of leftovers) expect(entries).not.toContain(name);

    // Crash after primary rename but before backup rotation leaves a staging
    // file and the old backups; the new primary remains loadable and the next
    // save cleans the staging file and rotates backups correctly.
    const stagingPath = join(dir, ".crash.bak.tmp.99999.4");
    await writeFile(stagingPath, "old staged primary", "utf8");
    await restarted.save(makeSnapshot("crash", 3));
    expect((await readdir(dir)).sort()).toEqual([
      "crash.json",
      "crash.json.bak.1",
      "crash.json.bak.2",
    ]);
    expect(await restarted.load("crash")).toEqual(makeSnapshot("crash", 3));
    expect(await restarted.loadBackup("crash", 1)).toEqual(makeSnapshot("crash", 2));
    expect(await restarted.loadBackup("crash", 2)).toEqual(makeSnapshot("crash", 1));

    // Interrupted/truncated write to the primary itself fails fast and leaves
    // the corrupt bytes and backups untouched (no auto-fallback/reset).
    const primaryPath = join(dir, "crash.json");
    const container = JSON.parse(await readFile(primaryPath, "utf8")) as Record<string, unknown>;
    const truncated = JSON.stringify({
      ...container,
      payload: String(container.payload).slice(0, 20),
    });
    await writeFile(primaryPath, truncated, "utf8");
    const error = await captureAsyncError(() => restarted.load("crash"));
    expect(error).toBeInstanceOf(SnapshotValidationError);
    expect(error.message).toMatch(/gzip|corrupt/i);
    expect(await readFile(primaryPath, "utf8")).toBe(truncated);
    expect(await restarted.loadBackup("crash", 1)).toEqual(makeSnapshot("crash", 2));
  });

  it("leaves primary and backups intact when the temp write fails before rename", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 1 });
    await store.save(makeSnapshot("fail", 1));
    const primaryPath = join(dir, "fail.json");
    const backupPath = join(dir, "fail.json.bak.1");
    await store.save(makeSnapshot("fail", 2));
    const beforePrimary = await readFile(primaryPath, "utf8");
    const beforeBackup = await readFile(backupPath, "utf8");

    const invalid = makeSnapshot("fail", 3);
    invalid.tick = -1;
    await expect(store.save(invalid)).rejects.toThrow(SnapshotValidationError);
    expect(await readFile(primaryPath, "utf8")).toBe(beforePrimary);
    expect(await readFile(backupPath, "utf8")).toBe(beforeBackup);
    expect((await readdir(dir)).sort()).toEqual(["fail.json", "fail.json.bak.1"]);
  });
});

// ---------------------------------------------------------------------------
// Async host saves, failure handling and crash/restart via WorldHost
// ---------------------------------------------------------------------------

const HardMarker = defineComponent<{ tick: number }>("HardeningMarker", { replicated: true });

interface HardGameLog {
  onCreate: number;
  savedStateCalls: number;
  restoreState: unknown[];
}

function makeHardGame(log: HardGameLog): GameDefinition {
  return defineGame({
    id: "hardening-game",
    components: [HardMarker],
    systems: [
      (ctx) => {
        const global = ctx.world
          .query(HardMarker)
          .find((eid) => ctx.world.getKind(eid) === "global");
        if (global !== undefined) {
          ctx.world.setComponent(global, HardMarker, { tick: ctx.tick });
        }
      },
    ],
    onCreate(world) {
      log.onCreate += 1;
      world.createEntity("global", { components: [[HardMarker, { tick: 0 }]] });
    },
    saveState(world: World) {
      log.savedStateCalls += 1;
      return { tick: world.tick };
    },
    restoreState(_world: World, state: unknown) {
      log.restoreState.push(state);
    },
  });
}

function freshHardLog(): HardGameLog {
  return { onCreate: 0, savedStateCalls: 0, restoreState: [] };
}

interface PendingWrite {
  snapshot: WorldSnapshot;
  resolve(): void;
  reject(error: unknown): void;
}

/** WorldStore whose writes stay in flight until the test settles them. */
class ControlledStore implements WorldStore {
  readonly writes: PendingWrite[] = [];
  activeWrites = 0;
  maxActiveWrites = 0;

  async load(_worldId: string): Promise<WorldSnapshot | null> {
    return null;
  }

  save(snapshot: WorldSnapshot): Promise<void> {
    this.activeWrites += 1;
    this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      this.writes.push({
        snapshot,
        resolve: () => {
          if (settled) return;
          settled = true;
          this.activeWrites -= 1;
          resolve();
        },
        reject: (error: unknown) => {
          if (settled) return;
          settled = true;
          this.activeWrites -= 1;
          reject(error);
        },
      });
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

describe("WorldHost async save coordination", () => {
  it("never overlaps saves, coalesces triggers and keeps ticking while a save is in flight", async () => {
    const store = new ControlledStore();
    const host = await WorldHost.create({
      server: {
        game: makeHardGame(freshHardLog()),
        worldId: "async-world",
        tickRate: 20,
        logger: silentLogger(),
      },
      store,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger: silentLogger(),
    });

    for (let i = 0; i < 4; i += 1) host.step();
    expect(host.tick).toBe(4); // tick loop kept running during the write
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]!.snapshot.tick).toBe(1);
    expect(host.getSaveStatus()).toMatchObject({
      inFlight: true,
      pending: true,
      saves: 0,
      failedSaves: 0,
      lastSaveTick: null,
      lastSaveDurationMs: null,
      lastError: null,
    });

    const explicitA = host.saveNow();
    const explicitB = host.saveNow();
    expect(store.writes).toHaveLength(1); // explicit saves also coalesce
    expect(host.getSaveStatus().pending).toBe(true);

    store.writes[0]!.resolve();
    await waitFor(() => store.writes.length === 2);
    expect(store.maxActiveWrites).toBe(1);
    expect(store.writes[1]!.snapshot.tick).toBe(4);
    expect(store.writes[1]!.snapshot.gameState).toEqual({ tick: 4 });
    expect(host.getSaveStatus()).toMatchObject({
      inFlight: true,
      pending: false,
      saves: 1,
      lastSaveTick: 1,
    });
    expect(host.getSaveStatus().lastSaveDurationMs).toBeGreaterThanOrEqual(0);

    store.writes[1]!.resolve();
    await Promise.all([explicitA, explicitB]);
    await waitFor(() => !host.getSaveStatus().inFlight);
    expect(host.saves).toBe(2);
    expect(store.writes).toHaveLength(2);
    expect(store.maxActiveWrites).toBe(1);
    expect(host.getSaveStatus()).toMatchObject({
      inFlight: false,
      pending: false,
      saves: 2,
      failedSaves: 0,
      lastSaveTick: 4,
      lastError: null,
    });
    const metrics = host.getMetrics();
    expect(metrics.saveStatus).toEqual(host.getSaveStatus());
  });

  it("records bounded failures, logs auto-save errors, keeps stepping and retries cleanly", async () => {
    const store = new ControlledStore();
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push(message);
      },
    };
    const host = await WorldHost.create({
      server: {
        game: makeHardGame(freshHardLog()),
        worldId: "retry-world",
        tickRate: 20,
        logger: silentLogger(),
      },
      store,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger,
    });

    host.step(); // tick 1 auto-save #0
    host.step(); // tick 2 coalesced pending
    expect(store.writes).toHaveLength(1);
    store.writes[0]!.reject(new Error("disk full".repeat(100)));
    await waitFor(() => store.writes.length === 2);
    expect(errors).toContain("auto-save failed");
    expect(host.tick).toBe(2);
    const failedStatus = host.getSaveStatus();
    expect(failedStatus).toMatchObject({
      saves: 0,
      failedSaves: 1,
      inFlight: true,
      pending: false,
    });
    expect(failedStatus.lastError).toContain("disk full");
    expect(failedStatus.lastError!.length).toBeLessThanOrEqual(303);

    store.writes[1]!.resolve();
    await waitFor(() => host.saves === 1);
    expect(host.getSaveStatus()).toMatchObject({
      saves: 1,
      failedSaves: 1,
      inFlight: false,
      pending: false,
      lastSaveTick: 2,
      lastError: null,
    });

    const explicit = host.saveNow();
    expect(store.writes).toHaveLength(3);
    store.writes[2]!.reject(new Error("quota exceeded"));
    await expect(explicit).rejects.toThrow("quota exceeded");
    expect(host.getSaveStatus()).toMatchObject({
      saves: 1,
      failedSaves: 2,
      inFlight: false,
      lastError: "quota exceeded",
    });

    const retry = host.saveNow();
    expect(store.writes).toHaveLength(4);
    expect(store.writes[3]!.snapshot.tick).toBe(2);
    store.writes[3]!.resolve();
    await retry;
    expect(host.getSaveStatus()).toMatchObject({
      saves: 2,
      failedSaves: 2,
      inFlight: false,
      lastError: null,
      lastSaveTick: 2,
    });
  });

  it("waits for in-flight and pending saves on stop and flushes one final snapshot", async () => {
    const store = new ControlledStore();
    const host = await WorldHost.create({
      server: {
        game: makeHardGame(freshHardLog()),
        worldId: "stop-flush",
        tickRate: 20,
        logger: silentLogger(),
      },
      store,
      saveIntervalTicks: 1,
      logger: silentLogger(),
    });

    host.step(); // tick 1 starts save
    host.step(); // tick 2 coalesced pending
    let stopped = false;
    const stopPromise = host.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    expect(stopped).toBe(false);
    expect(store.writes).toHaveLength(1);

    store.writes[0]!.resolve();
    await waitFor(() => store.writes.length === 2);
    expect(stopped).toBe(false);
    expect(store.writes[1]!.snapshot.tick).toBe(2); // final flush supersedes pending
    expect(store.maxActiveWrites).toBe(1);

    store.writes[1]!.resolve();
    await stopPromise;
    expect(stopped).toBe(true);
    expect(host.saves).toBe(2);
    expect(store.writes).toHaveLength(2);
    expect(host.getSaveStatus()).toMatchObject({ inFlight: false, pending: false });
  });

  it("stop() rejects when the final flush fails and records the failure", async () => {
    const store = new ControlledStore();
    const host = await WorldHost.create({
      server: {
        game: makeHardGame(freshHardLog()),
        worldId: "stop-fail",
        tickRate: 20,
        logger: silentLogger(),
      },
      store,
      saveOnStop: true,
      logger: silentLogger(),
    });
    const stopPromise = host.stop();
    await waitFor(() => store.writes.length === 1);
    store.writes[0]!.reject(new Error("disk full on stop"));
    await expect(stopPromise).rejects.toThrow("disk full on stop");
    expect(host.getSaveStatus()).toMatchObject({
      saves: 0,
      failedSaves: 1,
      inFlight: false,
      lastError: "disk full on stop",
    });
  });

  it("recovers tick/state from a real FileWorldStore after simulated crash and cleans temps", async () => {
    const dir = await makeTempDir();
    const store1 = new FileWorldStore(dir, { backups: 2 });
    const log1 = freshHardLog();
    const host1 = await WorldHost.create({
      server: {
        game: makeHardGame(log1),
        worldId: "crash-world",
        tickRate: 20,
        logger: silentLogger(),
      },
      store: store1,
      saveIntervalTicks: 0,
      saveOnStop: false,
      logger: silentLogger(),
    });
    for (let i = 0; i < 3; i += 1) host1.step();
    await host1.saveNow();
    expect(host1.saves).toBe(1);
    host1.step(); // unsaved tick 4, simulating kill before next save

    // Crash leftovers from an interrupted save.
    await writeFile(join(dir, ".crash-world.tmp.99999.1"), "{partial", "utf8");
    await writeFile(join(dir, ".crash-world.bak.tmp.99999.2"), "partial old", "utf8");

    const store2 = new FileWorldStore(dir, { backups: 2 });
    const log2 = freshHardLog();
    const host2 = await WorldHost.create({
      server: {
        game: makeHardGame(log2),
        worldId: "crash-world",
        tickRate: 20,
        logger: silentLogger(),
      },
      store: store2,
      saveIntervalTicks: 0,
      saveOnStop: false,
      logger: silentLogger(),
    });
    expect(log2.onCreate).toBe(0);
    expect(log2.restoreState).toEqual([{ tick: 3 }]);
    expect(host2.tick).toBe(3);
    const globalId = host2.server.world
      .query(HardMarker)
      .find((eid) => host2.server.world.getKind(eid) === "global")!;
    expect(host2.server.world.getComponent(globalId, HardMarker)).toEqual({ tick: 3 });
    expect((await readdir(dir)).sort()).toEqual(["crash-world.json"]);

    host2.step();
    host2.step();
    await host2.saveNow();
    expect(host2.tick).toBe(5);
    expect(await store2.load("crash-world")).toEqual(
      expect.objectContaining({ tick: 5, version: SNAPSHOT_VERSION }),
    );
    const backup = await store2.loadBackup("crash-world", 1);
    expect(backup).not.toBeNull();
    expect(backup!.tick).toBe(3);

    // A truncated gzip primary makes startup fail fast without creating a fresh
    // world or overwriting the corrupt primary.
    const primaryPath = join(dir, "crash-world.json");
    const container = JSON.parse(await readFile(primaryPath, "utf8")) as Record<string, unknown>;
    const corrupt = JSON.stringify({ ...container, payload: "AAAA" });
    await writeFile(primaryPath, corrupt, "utf8");
    const log3 = freshHardLog();
    const failedStore = new FileWorldStore(dir, { backups: 2 });
    await expect(
      WorldHost.create({
        server: {
          game: makeHardGame(log3),
          worldId: "crash-world",
          tickRate: 20,
          logger: silentLogger(),
        },
        store: failedStore,
        logger: silentLogger(),
      }),
    ).rejects.toBeInstanceOf(SnapshotValidationError);
    expect(log3.onCreate).toBe(0);
    expect(log3.restoreState).toEqual([]);
    expect(await readFile(primaryPath, "utf8")).toBe(corrupt);
  });
});
