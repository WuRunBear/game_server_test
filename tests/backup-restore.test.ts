import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeSnapshotStorage,
  FileWorldStore,
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  SqliteWorldStore,
  type WorldSnapshot,
} from "../src/persistence/index.js";
import { restoreBackup, runCli } from "../scripts/restore-backup.js";

const BASE_SAVED_AT = 1_700_000_000_000;

function makeSnapshot(worldId = "demo", tick = 1): WorldSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId,
    gameId: "demo-game",
    tick,
    nextEntityId: 2,
    savedAt: BASE_SAVED_AT + tick,
    entities: [
      {
        id: 1,
        kind: "global",
        components: { Score: { value: tick } },
      },
    ],
  };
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

const noop = (): void => {};

const openStores: SqliteWorldStore[] = [];
const tempDirs: string[] = [];

function trackStore(store: SqliteWorldStore): SqliteWorldStore {
  openStores.push(store);
  return store;
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-backup-restore-"));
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
// FileWorldStore backup API
// ---------------------------------------------------------------------------

describe("FileWorldStore backup listing", () => {
  it("lists and loads backups in deterministic stepsBack order", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    expect(await store.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
      { stepsBack: 2, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
    expect(await store.loadBackup("demo")).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 2)).toEqual(makeSnapshot("demo", 1));
    expect(await store.loadBackup("demo", 3)).toBeNull();
    expect(await store.listBackups("other")).toEqual([]);

    // Missing directory behaves like "no backups" and missing files as null.
    const emptyStore = new FileWorldStore(join(dir, "missing-dir"));
    expect(await emptyStore.listBackups("demo")).toEqual([]);
    expect(await emptyStore.loadBackup("demo")).toBeNull();
  });

  it("ignores files that do not exactly match the world's backup pattern", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    for (const name of [
      "demo.json.bak.0",
      "demo.json.bak.01",
      "demo.json.bak.x",
      "demo-extra.json.bak.1",
      "other.json.bak.1",
    ]) {
      await writeFile(join(dir, name), "{ not json", "utf8");
    }

    expect(await store.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
      { stepsBack: 2, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
  });

  it("marks corrupt backups invalid in listBackups while loadBackup throws", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    const bak2Path = join(dir, "demo.json.bak.2");
    await writeFile(bak2Path, "{ broken backup", "utf8");

    const parseError = await captureAsyncError(() => store.loadBackup("demo", 2));
    expect(parseError).toBeInstanceOf(SnapshotValidationError);
    expect(parseError.message).toContain(bak2Path);
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));

    let infos = await store.listBackups("demo");
    expect(infos).toHaveLength(2);
    expect(infos[0]).toEqual({
      stepsBack: 1,
      savedAt: BASE_SAVED_AT + 2,
      tick: 2,
      valid: true,
    });
    expect(infos[1]).toMatchObject({
      stepsBack: 2,
      savedAt: null,
      tick: null,
      valid: false,
    });
    expect(infos[1]!.error).toBeTruthy();
    expect(infos[1]!.error ?? "").not.toMatch(/\n\s+at /);

    const badShape = JSON.stringify({ ...makeSnapshot("demo", 1), version: 99 });
    await writeFile(bak2Path, badShape, "utf8");
    const shapeError = await captureAsyncError(() => store.loadBackup("demo", 2));
    expect(shapeError).toBeInstanceOf(SnapshotValidationError);
    expect(shapeError.message).toMatch(/snapshot\.version/);

    infos = await store.listBackups("demo");
    expect(infos[0]).toEqual({
      stepsBack: 1,
      savedAt: BASE_SAVED_AT + 2,
      tick: 2,
      valid: true,
    });
    expect(infos[1]).toMatchObject({
      stepsBack: 2,
      savedAt: null,
      tick: null,
      valid: false,
    });
    expect(infos[1]!.error).toMatch(/snapshot\.version/);
  });

  it("validates worldId and stepsBack for backup operations", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);

    for (const badId of ["", "..", "../escape", "a/b"]) {
      await expect(store.loadBackup(badId), `loadBackup(${JSON.stringify(badId)})`).rejects.toThrow(
        /invalid worldId/,
      );
      await expect(store.listBackups(badId), `listBackups(${JSON.stringify(badId)})`).rejects.toThrow(
        /invalid worldId/,
      );
    }

    const badSteps: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"];
    for (const stepsBack of badSteps) {
      await expect(
        store.loadBackup("demo", stepsBack as number),
        `stepsBack=${String(stepsBack)}`,
      ).rejects.toThrow(/stepsBack/);
    }
  });
});

// ---------------------------------------------------------------------------
// SqliteWorldStore backup API
// ---------------------------------------------------------------------------

describe("SqliteWorldStore backup listing", () => {
  it("lists history rows newest-first and matches loadBackup semantics", async () => {
    const store = trackStore(new SqliteWorldStore(":memory:", { history: 2 }));
    expect(await store.listBackups("missing")).toEqual([]);

    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    expect(await store.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
      { stepsBack: 2, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
    expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
    expect(await store.loadBackup("demo", 2)).toEqual(makeSnapshot("demo", 1));
    expect(await store.loadBackup("demo", 3)).toBeNull();
    expect(await store.listBackups("other")).toEqual([]);

    await store.save(makeSnapshot("demo", 4));
    expect(await store.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 3, tick: 3, valid: true },
      { stepsBack: 2, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
    ]);

    for (const badId of ["", "..", "../escape", "a/b"]) {
      await expect(store.listBackups(badId)).rejects.toThrow(/invalid worldId/);
    }

    store.close();
    await expect(store.listBackups("demo")).rejects.toThrow(/SqliteWorldStore is closed/);
    await expect(store.loadBackup("demo", 1)).rejects.toThrow(/SqliteWorldStore is closed/);
  });

  it("respects history depth for listing", async () => {
    const disabled = trackStore(new SqliteWorldStore(":memory:", { history: 0 }));
    await disabled.save(makeSnapshot("demo", 1));
    await disabled.save(makeSnapshot("demo", 2));
    expect(await disabled.listBackups("demo")).toEqual([]);

    const single = trackStore(new SqliteWorldStore(":memory:", { history: 1 }));
    await single.save(makeSnapshot("demo", 1));
    await single.save(makeSnapshot("demo", 2));
    expect(await single.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
  });

  it("marks corrupt history rows invalid without throwing", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "worlds.sqlite");
    const store = trackStore(new SqliteWorldStore(dbPath, { history: 2 }));
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    await store.save(makeSnapshot("demo", 3));

    const raw = new DatabaseSync(dbPath);
    try {
      // Corrupt the older row (stepsBack=2); the newer row stays valid.
      raw
        .prepare(
          `UPDATE world_snapshot_history SET snapshot_json = ?
           WHERE id = (
             SELECT MIN(id) FROM world_snapshot_history WHERE world_id = ?
           )`,
        )
        .run("{ broken backup", "demo");

      let infos = await store.listBackups("demo");
      expect(infos).toEqual([
        { stepsBack: 1, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
        {
          stepsBack: 2,
          savedAt: BASE_SAVED_AT + 1,
          tick: null,
          valid: false,
          error: expect.any(String),
        },
      ]);

      const parseError = await captureAsyncError(() => store.loadBackup("demo", 2));
      expect(parseError).toBeInstanceOf(SnapshotValidationError);
      expect(parseError.message).toMatch(/backup/i);
      expect(parseError.message).toContain("demo");
      expect(await store.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
      expect(await store.load("demo")).toEqual(makeSnapshot("demo", 3));

      // Corrupt the newer row too, and make saved_at non-numeric for fallback.
      const badShape = JSON.stringify({ ...makeSnapshot("demo", 2), version: 99 });
      raw
        .prepare(
          `UPDATE world_snapshot_history SET snapshot_json = ?, saved_at = 'bad'
           WHERE id = (
             SELECT MAX(id) FROM world_snapshot_history WHERE world_id = ?
           )`,
        )
        .run(badShape, "demo");

      infos = await store.listBackups("demo");
      expect(infos).toHaveLength(2);
      expect(infos[0]).toMatchObject({
        stepsBack: 1,
        savedAt: null,
        tick: null,
        valid: false,
      });
      expect(infos[0]!.error).toMatch(/snapshot\.version/);
      expect(infos[1]).toMatchObject({
        stepsBack: 2,
        savedAt: BASE_SAVED_AT + 1,
        tick: null,
        valid: false,
      });

      const shapeError = await captureAsyncError(() => store.loadBackup("demo", 1));
      expect(shapeError).toBeInstanceOf(SnapshotValidationError);
      expect(shapeError.message).toMatch(/snapshot\.version/);
      expect(await store.load("demo")).toEqual(makeSnapshot("demo", 3));
    } finally {
      raw.close();
    }
  });
});

// ---------------------------------------------------------------------------
// restoreBackup utility
// ---------------------------------------------------------------------------

describe("restoreBackup (file backend)", () => {
  it("dry-run writes nothing and apply restores the chosen backup", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));

    const primaryPath = join(dir, "demo.json");
    const beforeBytes = await readFile(primaryPath, "utf8");
    const beforeFiles = (await readdir(dir)).sort();

    const lines: string[] = [];
    const dry = await restoreBackup({
      backend: "file",
      dataDir: dir,
      worldId: "demo",
      stepsBack: 1,
      apply: false,
      out: (line) => lines.push(line),
    });
    expect(dry).toEqual({
      worldId: "demo",
      backend: "file",
      stepsBack: 1,
      applied: false,
      backup: {
        tick: 1,
        savedAt: BASE_SAVED_AT + 1,
        gameId: "demo-game",
        entities: 1,
      },
      backupsAvailable: 1,
    });
    expect(await readFile(primaryPath, "utf8")).toBe(beforeBytes);
    expect((await readdir(dir)).sort()).toEqual(beforeFiles);

    const dryText = lines.join("\n");
    expect(dryText).toContain("demo");
    expect(dryText).toContain("dry-run");
    expect(dryText).toContain("tick=1");
    expect(dryText).toContain(`savedAt=${BASE_SAVED_AT + 1}`);
    expect(dryText).toContain("gameId=demo-game");
    expect(dryText).toContain("entities=1");
    expect(dryText).toContain("backupsAvailable=1");

    lines.length = 0;
    const applied = await restoreBackup({
      backend: "file",
      dataDir: dir,
      worldId: "demo",
      stepsBack: 1,
      apply: true,
      expectGameId: "demo-game",
      backups: 2,
      out: (line) => lines.push(line),
    });
    expect(applied).toEqual({
      worldId: "demo",
      backend: "file",
      stepsBack: 1,
      applied: true,
      backup: {
        tick: 1,
        savedAt: BASE_SAVED_AT + 1,
        gameId: "demo-game",
        entities: 1,
      },
      backupsAvailable: 1,
    });
    expect(lines.join("\n")).toContain("applied");
    expect(await store.load("demo")).toEqual(makeSnapshot("demo", 1));
    expect(await decodeSnapshotStorage(await readFile(primaryPath, "utf8"))).toEqual(
      makeSnapshot("demo", 1),
    );

    // Saving the restored backup retained the previous primary as .bak.1.
    expect(await store.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
      { stepsBack: 2, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
    const reopened = new FileWorldStore(dir, { backups: 2 });
    expect(await reopened.load("demo")).toEqual(makeSnapshot("demo", 1));
  });

  it("rejects gameId mismatches, out-of-range steps and missing backups", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));

    const primaryPath = join(dir, "demo.json");
    const beforeBytes = await readFile(primaryPath, "utf8");
    const beforeEntries = (await readdir(dir)).sort();

    const mismatchError = await captureAsyncError(() =>
      restoreBackup({
        backend: "file",
        dataDir: dir,
        worldId: "demo",
        stepsBack: 1,
        apply: true,
        expectGameId: "other-game",
        out: noop,
      }),
    );
    expect(mismatchError).toBeInstanceOf(SnapshotValidationError);
    expect(mismatchError.message).toMatch(/snapshot\.gameId/);
    expect(await readFile(primaryPath, "utf8")).toBe(beforeBytes);
    expect((await readdir(dir)).sort()).toEqual(beforeEntries);

    await expect(
      restoreBackup({
        backend: "file",
        dataDir: dir,
        worldId: "demo",
        stepsBack: 2,
        apply: true,
        out: noop,
      }),
    ).rejects.toThrow(/not found/);
    expect(await readFile(primaryPath, "utf8")).toBe(beforeBytes);
    expect((await readdir(dir)).sort()).toEqual(beforeEntries);

    await expect(
      restoreBackup({
        backend: "file",
        dataDir: dir,
        worldId: "demo",
        stepsBack: 0,
        out: noop,
      }),
    ).rejects.toThrow(/stepsBack/);

    await expect(
      restoreBackup({
        backend: "file",
        dataDir: join(dir, "empty"),
        worldId: "demo",
        out: noop,
      }),
    ).rejects.toThrow(/no backups/);

    await expect(
      restoreBackup({
        backend: "bogus" as unknown as "file",
        dataDir: dir,
        worldId: "demo",
        out: noop,
      }),
    ).rejects.toThrow(/backend/);

    await expect(
      restoreBackup({
        backend: "file",
        dataDir: dir,
        worldId: "",
        out: noop,
      }),
    ).rejects.toThrow(/worldId/);
  });
});

describe("restoreBackup (sqlite backend)", () => {
  it("dry-run and apply restore history via sqlite and close the store", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "worlds.sqlite");
    const setup = new SqliteWorldStore(dbPath, { history: 2 });
    await setup.save(makeSnapshot("demo", 1));
    await setup.save(makeSnapshot("demo", 2));
    setup.close();

    const lines: string[] = [];
    const dry = await restoreBackup({
      backend: "sqlite",
      dataDir: dir, // dbPath defaults to join(dataDir, "worlds.sqlite")
      worldId: "demo",
      stepsBack: 1,
      apply: false,
      out: (line) => lines.push(line),
    });
    expect(dry).toEqual({
      worldId: "demo",
      backend: "sqlite",
      stepsBack: 1,
      applied: false,
      backup: {
        tick: 1,
        savedAt: BASE_SAVED_AT + 1,
        gameId: "demo-game",
        entities: 1,
      },
      backupsAvailable: 1,
    });
    expect(lines.join("\n")).toContain("dry-run");
    expect(lines.join("\n")).toContain("backend=sqlite");

    let check = trackStore(new SqliteWorldStore(dbPath, { history: 2 }));
    expect(await check.load("demo")).toEqual(makeSnapshot("demo", 2));
    expect(await check.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
    check.close();

    lines.length = 0;
    const applied = await restoreBackup({
      backend: "sqlite",
      dbPath,
      worldId: "demo",
      stepsBack: 1,
      apply: true,
      expectGameId: "demo-game",
      backups: 2,
      out: (line) => lines.push(line),
    });
    expect(applied.applied).toBe(true);
    expect(applied.backup).toEqual({
      tick: 1,
      savedAt: BASE_SAVED_AT + 1,
      gameId: "demo-game",
      entities: 1,
    });
    expect(applied.backupsAvailable).toBe(1);
    expect(lines.join("\n")).toContain("applied");
    expect(lines.join("\n")).not.toContain("dry-run");

    check = trackStore(new SqliteWorldStore(dbPath, { history: 2 }));
    expect(await check.load("demo")).toEqual(makeSnapshot("demo", 1));
    expect(await check.loadBackup("demo", 1)).toEqual(makeSnapshot("demo", 2));
    expect(await check.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 2, tick: 2, valid: true },
      { stepsBack: 2, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
  });

  it("rejects mismatches and missing backups while closing sqlite handles", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "worlds.sqlite");
    const setup = new SqliteWorldStore(dbPath, { history: 2 });
    await setup.save(makeSnapshot("demo", 1));
    await setup.save(makeSnapshot("demo", 2));
    setup.close();

    const mismatch = await captureAsyncError(() =>
      restoreBackup({
        backend: "sqlite",
        dbPath,
        worldId: "demo",
        stepsBack: 1,
        apply: true,
        expectGameId: "other-game",
        out: noop,
      }),
    );
    expect(mismatch).toBeInstanceOf(SnapshotValidationError);
    expect(mismatch.message).toMatch(/snapshot\.gameId/);

    await expect(
      restoreBackup({
        backend: "sqlite",
        dbPath,
        worldId: "missing",
        out: noop,
      }),
    ).rejects.toThrow(/no backups/);

    const check = trackStore(new SqliteWorldStore(dbPath, { history: 2 }));
    expect(await check.load("demo")).toEqual(makeSnapshot("demo", 2));
    expect(await check.listBackups("demo")).toEqual([
      { stepsBack: 1, savedAt: BASE_SAVED_AT + 1, tick: 1, valid: true },
    ]);
  });
});

// ---------------------------------------------------------------------------
// CLI wrapper
// ---------------------------------------------------------------------------

describe("restore-backup CLI", () => {
  it("prints help with exit 0 and rejects invalid arguments with exit 2", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };

    expect(await runCli(["--help"], io)).toBe(0);
    expect(stdout.join("\n")).toContain("Usage:");
    expect(stderr).toEqual([]);

    const invalidInvocations: string[][] = [
      [],
      ["--world", "demo", "--steps", "0"],
      ["--world", "demo", "--steps", "abc"],
      ["--world", "demo", "--backups", "-1"],
      ["--world", "demo", "--backend", "bogus"],
      ["--world", "demo", "--unknown"],
      ["--world"],
    ];
    for (const argv of invalidInvocations) {
      stdout.length = 0;
      stderr.length = 0;
      expect(await runCli(argv, io), JSON.stringify(argv)).toBe(2);
      expect(stderr.length, JSON.stringify(argv)).toBeGreaterThan(0);
    }
  });

  it("runs a dry-run via CLI and reports operational errors with exit 1", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 2 });
    await store.save(makeSnapshot("demo", 1));
    await store.save(makeSnapshot("demo", 2));
    const primaryBefore = await readFile(join(dir, "demo.json"), "utf8");

    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    };

    expect(
      await runCli(
        ["--backend", "file", "--data-dir", dir, "--world", "demo", "--steps", "1"],
        io,
      ),
    ).toBe(0);
    expect(stdout.join("\n")).toContain("dry-run");
    expect(stdout.join("\n")).toContain("tick=1");
    expect(stderr).toEqual([]);
    expect(await readFile(join(dir, "demo.json"), "utf8")).toBe(primaryBefore);

    stdout.length = 0;
    stderr.length = 0;
    expect(
      await runCli(["--backend", "file", "--data-dir", dir, "--world", "missing"], io),
    ).toBe(1);
    expect(stderr.join("\n")).toMatch(/no backups/);
    expect(stdout).toEqual([]);
  });
});
