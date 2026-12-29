import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeSnapshotStorage,
  FileWorldStore,
  MemoryWorldStore,
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  SqliteWorldStore,
  validateSnapshot,
  type WorldSnapshot,
} from "../src/persistence/index.js";

function makeValidSnapshot(): WorldSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId: "demo",
    gameId: "demo-game",
    tick: 5,
    nextEntityId: 10,
    savedAt: 1_700_000_000_000,
    entities: [
      {
        id: 1,
        kind: "global",
        components: {
          Score: { value: 1 },
          Nested: { list: [1, { label: "x" }], active: true },
        },
      },
      {
        id: 2,
        kind: "player",
        ownerKey: "alice",
        transform: { x: 1, y: 2, space: "default" },
        components: { Position: { x: 1, y: 2 } },
      },
    ],
    gameState: { wave: 2, flags: ["x"], nested: { deep: { count: 3 } } },
  };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

async function captureAsyncError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected promise to reject");
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-snapshot-validation-"));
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

describe("validateSnapshot clone:false", () => {
  it("accepts valid snapshots, returns a shallow canonical wrapper and preserves nested references", () => {
    const raw = makeValidSnapshot();
    const shallow = validateSnapshot(raw, { clone: false });

    expect(shallow).toEqual(raw);
    expect(shallow).not.toBe(raw);
    expect(shallow.entities).not.toBe(raw.entities);
    expect(shallow.entities[0]).not.toBe(raw.entities[0]);
    expect(shallow.entities[0]!.components).not.toBe(raw.entities[0]!.components);

    // Deep component values and gameState are shared instead of deep-cloned.
    expect(shallow.entities[0]!.components.Score).toBe(raw.entities[0]!.components.Score);
    expect(shallow.entities[0]!.components.Nested).toBe(raw.entities[0]!.components.Nested);
    expect(shallow.entities[1]!.components.Position).toBe(raw.entities[1]!.components.Position);
    expect(shallow.gameState).toBe(raw.gameState);

    // Options apply identically.
    expect(
      validateSnapshot(raw, { clone: false, worldId: "demo", gameId: "demo-game" }),
    ).toEqual(raw);

    // The default path still returns a fully detached deep clone.
    const detached = validateSnapshot(raw);
    expect(detached).not.toBe(raw);
    expect(detached.entities[0]!.components.Score).not.toBe(raw.entities[0]!.components.Score);
    expect(detached.gameState).not.toBe(raw.gameState);
  });

  it("does not mutate deep-frozen input and drops unknown fields like the cloning path", () => {
    const raw = makeValidSnapshot() as WorldSnapshot & Record<string, unknown>;
    raw.extra = { ignored: true };
    (raw.entities[0] as unknown as Record<string, unknown>).extra = "ignored";
    (raw.entities[1]!.transform as unknown as Record<string, unknown>).extra = "ignored";
    const frozen = deepFreeze(raw);
    const before = JSON.stringify(frozen);

    const shallow = validateSnapshot(frozen, { clone: false });
    expect(JSON.stringify(frozen)).toBe(before);
    expect(shallow).toEqual(validateSnapshot(frozen));
    expect("extra" in shallow).toBe(false);
    expect("extra" in shallow.entities[0]!).toBe(false);
    expect("extra" in shallow.entities[1]!.transform!).toBe(false);
    expect(shallow.entities[0]!.components.Score).toBe(frozen.entities[0]!.components.Score);
    expect(Object.isFrozen(shallow.gameState)).toBe(true);
  });

  it("rejects every invalid category with the same SnapshotValidationError as the default path", () => {
    type InvalidCase = [
      name: string,
      mutate: (snapshot: Record<string, any>) => void,
      pattern: RegExp,
    ];

    const cases: InvalidCase[] = [
      ["wrong format", (s) => { s.format = "other"; }, /snapshot\.format/],
      ["wrong version", (s) => { s.version = 99; }, /snapshot\.version/],
      ["empty worldId", (s) => { s.worldId = ""; }, /snapshot\.worldId/],
      ["empty gameId", (s) => { s.gameId = ""; }, /snapshot\.gameId/],
      ["negative tick", (s) => { s.tick = -1; }, /snapshot\.tick/],
      ["fractional nextEntityId", (s) => { s.nextEntityId = 2.5; }, /snapshot\.nextEntityId/],
      [
        "nextEntityId not greater than max entity id",
        (s) => { s.nextEntityId = 2; },
        /snapshot\.nextEntityId.*greater than max entity id 2/,
      ],
      ["non-finite savedAt", (s) => { s.savedAt = Number.NaN; }, /snapshot\.savedAt/],
      ["entities not an array", (s) => { s.entities = {}; }, /snapshot\.entities/],
      ["non-object entity", (s) => { s.entities.push("oops"); }, /snapshot\.entities\[2\]/],
      ["duplicate entity id", (s) => { s.entities[1].id = 1; }, /snapshot\.entities\[1\]\.id.*duplicate/],
      ["missing kind", (s) => { delete s.entities[0].kind; }, /snapshot\.entities\[0\]\.kind/],
      ["empty ownerKey", (s) => { s.entities[1].ownerKey = ""; }, /snapshot\.entities\[1\]\.ownerKey/],
      [
        "duplicate ownerKey",
        (s) => { s.entities[0].ownerKey = "alice"; },
        /snapshot\.entities\[1\]\.ownerKey.*duplicate ownerKey "alice"/,
      ],
      [
        "transform not an object",
        (s) => { s.entities[1].transform = "here"; },
        /snapshot\.entities\[1\]\.transform/,
      ],
      [
        "transform non-finite x",
        (s) => { s.entities[1].transform.x = Number.POSITIVE_INFINITY; },
        /snapshot\.entities\[1\]\.transform\.x/,
      ],
      [
        "transform empty space",
        (s) => { s.entities[1].transform.space = ""; },
        /snapshot\.entities\[1\]\.transform\.space/,
      ],
      ["components array", (s) => { s.entities[0].components = []; }, /snapshot\.entities\[0\]\.components/],
      [
        "undefined component value",
        (s) => { s.entities[0].components.Score = undefined; },
        /snapshot\.entities\[0\]\.components\["Score"\].*not JSON-serializable/,
      ],
      [
        "cyclic component value",
        (s) => {
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          s.entities[0].components.Score = cyclic;
        },
        /snapshot\.entities\[0\]\.components\["Score"\].*not JSON-serializable/,
      ],
      [
        "function component value",
        (s) => { s.entities[0].components.Score = () => 1; },
        /snapshot\.entities\[0\]\.components\["Score"\].*not JSON-serializable/,
      ],
      [
        "bigint component value",
        (s) => { s.entities[0].components.Score = 10n; },
        /snapshot\.entities\[0\]\.components\["Score"\].*not JSON-serializable/,
      ],
      [
        "cyclic gameState",
        (s) => {
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          s.gameState = cyclic;
        },
        /snapshot\.gameState.*not JSON-serializable/,
      ],
    ];

    for (const [name, mutate, pattern] of cases) {
      const candidate = cloneJson(makeValidSnapshot()) as unknown as Record<string, any>;
      mutate(candidate);
      const defaultError = captureError(() => validateSnapshot(candidate));
      const shallowError = captureError(() => validateSnapshot(candidate, { clone: false }));
      expect(defaultError, name).toBeInstanceOf(SnapshotValidationError);
      expect(shallowError, name).toBeInstanceOf(SnapshotValidationError);
      expect((shallowError as Error).message, name).toBe((defaultError as Error).message);
      expect((shallowError as Error).message, name).toMatch(pattern);
    }

    const raw = makeValidSnapshot();
    for (const options of [{ worldId: "other-world" }, { gameId: "other-game" }]) {
      const defaultError = captureError(() => validateSnapshot(raw, options));
      const shallowError = captureError(() =>
        validateSnapshot(raw, { ...options, clone: false }),
      );
      expect(shallowError).toBeInstanceOf(SnapshotValidationError);
      expect((shallowError as Error).message).toBe((defaultError as Error).message);
    }

    for (const input of [null, undefined, [], "snapshot", 42]) {
      const defaultError = captureError(() => validateSnapshot(input));
      const shallowError = captureError(() => validateSnapshot(input, { clone: false }));
      expect(shallowError).toBeInstanceOf(SnapshotValidationError);
      expect((shallowError as Error).message).toBe((defaultError as Error).message);
      expect((shallowError as Error).message).toMatch(/snapshot: expected an object/);
    }
  });
});

describe("store save paths with clone:false validation", () => {
  it("saves deep-frozen snapshots through Memory, File and Sqlite stores without mutating them", async () => {
    const dir = await makeTempDir();
    const snapshot = deepFreeze(makeValidSnapshot());
    const before = JSON.stringify(snapshot);

    const memory = new MemoryWorldStore();
    await memory.save(snapshot);
    expect(await memory.load("demo")).toEqual(makeValidSnapshot());

    const file = new FileWorldStore(dir);
    await file.save(snapshot);
    const onDisk = await decodeSnapshotStorage(await readFile(join(dir, "demo.json"), "utf8"));
    expect(onDisk).toEqual(makeValidSnapshot());
    expect(await file.load("demo")).toEqual(makeValidSnapshot());

    const sqlite = new SqliteWorldStore(":memory:");
    try {
      await sqlite.save(snapshot);
      expect(await sqlite.load("demo")).toEqual(makeValidSnapshot());
    } finally {
      sqlite.close();
    }

    expect(JSON.stringify(snapshot)).toBe(before);
    expect(Object.isFrozen(snapshot.entities[0]!.components.Score)).toBe(true);
    expect(Object.isFrozen(snapshot.gameState)).toBe(true);
  });

  it("rejects invalid snapshots in all stores without writing or corrupting existing data", async () => {
    const dir = await makeTempDir();
    const valid = makeValidSnapshot();
    const invalid = cloneJson(valid);
    invalid.tick = -1;

    const memory = new MemoryWorldStore();
    await memory.save(valid);
    const memoryError = await captureAsyncError(() => memory.save(invalid));
    expect(memoryError).toBeInstanceOf(SnapshotValidationError);
    expect((memoryError as Error).message).toMatch(/snapshot\.tick/);
    expect(await memory.load("demo")).toEqual(valid);

    const file = new FileWorldStore(dir);
    await file.save(valid);
    const fileError = await captureAsyncError(() => file.save(invalid));
    expect(fileError).toBeInstanceOf(SnapshotValidationError);
    expect((fileError as Error).message).toMatch(/snapshot\.tick/);
    expect(await file.load("demo")).toEqual(valid);
    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);

    const sqlite = new SqliteWorldStore(":memory:");
    try {
      await sqlite.save(valid);
      const sqliteError = await captureAsyncError(() => sqlite.save(invalid));
      expect(sqliteError).toBeInstanceOf(SnapshotValidationError);
      expect((sqliteError as Error).message).toMatch(/snapshot\.tick/);
      expect(await sqlite.load("demo")).toEqual(valid);
      expect(await sqlite.loadBackup("demo", 1)).toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
