import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineComponent, type ComponentType } from "../src/core/component.js";
import { World } from "../src/core/world.js";
import {
  FileWorldStore,
  MemoryWorldStore,
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  decodeSnapshotStorage,
  restoreWorld,
  serializeWorld,
  validateSnapshot,
  type SerializeWorldOptions,
  type WorldSnapshot,
} from "../src/persistence/index.js";

const Position = defineComponent<{ x: number; y: number }>("Position", { replicated: true });
const Score = defineComponent<{ value: number }>("Score", { replicated: "owner" });
const Secret = defineComponent<{ note: string }>("Secret", { replicated: false });

function newWorld(): World {
  const world = new World();
  world.registerComponentType(Position);
  world.registerComponentType(Score);
  world.registerComponentType(Secret);
  return world;
}

function createSampleWorld(): { world: World; globalId: number; playerId: number } {
  const world = newWorld();

  const globalId = world.createEntity("global", {
    components: [[Secret, { note: "hidden" }]],
  });
  const playerId = world.createEntity("player", {
    ownerKey: "alice",
    transform: { x: 10, y: -5, space: "overworld" },
    // Deliberately inserted out of alphabetical order.
    components: [
      [Score, { value: 7 }],
      [Position, { x: 1, y: 2 }],
    ],
  });

  world.advanceTick();
  world.advanceTick();
  world.advanceTick();

  // Leave a gap between max live id and nextEntityId.
  const removedId = world.createEntity("temp");
  world.destroyEntity(removedId);

  return { world, globalId, playerId };
}

function snapshotFor(world: World, overrides: Partial<SerializeWorldOptions> = {}): WorldSnapshot {
  return serializeWorld(world, {
    worldId: "demo",
    gameId: "demo-game",
    now: 1_700_000_000_000,
    ...overrides,
  });
}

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
        components: { Score: { value: 1 } },
      },
      {
        id: 2,
        kind: "player",
        ownerKey: "alice",
        transform: { x: 1, y: 2, space: "default" },
        components: { Position: { x: 1, y: 2 } },
      },
    ],
    gameState: { wave: 2, flags: ["x"] },
  };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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

async function captureAsyncError(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  throw new Error("expected promise to reject");
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-persistence-"));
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

// ---------------------------------------------------------------------------
// serializeWorld
// ---------------------------------------------------------------------------

describe("serializeWorld", () => {
  it("produces a deterministic snapshot with sorted entities and component keys", () => {
    const { world } = createSampleWorld();
    const snapshot = snapshotFor(world, { gameState: { weather: "clear" } });

    expect(snapshot).toEqual({
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      worldId: "demo",
      gameId: "demo-game",
      tick: 3,
      nextEntityId: 4,
      savedAt: 1_700_000_000_000,
      entities: [
        {
          id: 1,
          kind: "global",
          components: { Secret: { note: "hidden" } },
        },
        {
          id: 2,
          kind: "player",
          ownerKey: "alice",
          transform: { x: 10, y: -5, space: "overworld" },
          components: { Position: { x: 1, y: 2 }, Score: { value: 7 } },
        },
      ],
      gameState: { weather: "clear" },
    });

    expect(Object.keys(snapshot.entities[0]!)).toEqual(["id", "kind", "components"]);
    expect(Object.keys(snapshot.entities[1]!)).toEqual([
      "id",
      "kind",
      "ownerKey",
      "transform",
      "components",
    ]);
    expect(Object.keys(snapshot.entities[0]!.components)).toEqual(["Secret"]);
    expect(Object.keys(snapshot.entities[1]!.components)).toEqual(["Position", "Score"]);
    expect("ownerKey" in snapshot.entities[0]!).toBe(false);
    expect("transform" in snapshot.entities[0]!).toBe(false);
    expect("transform" in snapshot.entities[1]!.components).toBe(false);
  });

  it("omits gameState when undefined and defaults savedAt to Date.now()", () => {
    const { world } = createSampleWorld();
    const before = Date.now();
    const snapshot = serializeWorld(world, { worldId: "demo", gameId: "demo-game" });
    const after = Date.now();

    expect("gameState" in snapshot).toBe(false);
    expect(snapshot.savedAt).toBeGreaterThanOrEqual(before);
    expect(snapshot.savedAt).toBeLessThanOrEqual(after);

    const explicit = snapshotFor(world);
    expect("gameState" in explicit).toBe(false);
    expect(explicit.savedAt).toBe(1_700_000_000_000);
  });

  it("sorts entities by id and component names consistently regardless of insertion order", () => {
    const build = (reversed: boolean): WorldSnapshot => {
      const world = newWorld();
      const makeComponents = (score: number, x: number, y: number): Array<[ComponentType<any>, unknown]> => {
        const pairs: Array<[ComponentType<any>, unknown]> = [
          [Score, { value: score }],
          [Position, { x, y }],
        ];
        return reversed ? pairs.reverse() : pairs;
      };
      world.restoreEntity({ id: 9, kind: "second", components: makeComponents(2, 3, 4) });
      world.restoreEntity({ id: 2, kind: "first", components: makeComponents(1, 1, 1) });
      return snapshotFor(world);
    };

    const forward = build(false);
    const reversed = build(true);

    expect(forward.entities.map((entity) => entity.id)).toEqual([2, 9]);
    expect(Object.keys(forward.entities[0]!.components)).toEqual(["Position", "Score"]);
    expect(Object.keys(reversed.entities[0]!.components)).toEqual(["Position", "Score"]);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
  });

  it("deep-clones components, transforms and gameState away from the world", () => {
    const { world, playerId, globalId } = createSampleWorld();
    const gameState = { inventory: { gold: 10 }, flags: ["a"] };
    const snapshot = snapshotFor(world, { gameState });

    expect(snapshot.gameState).not.toBe(gameState);
    expect((snapshot.gameState as { inventory: { gold: number } }).inventory).not.toBe(
      gameState.inventory,
    );

    world.updateTransform(playerId, { x: 99, y: 99 });
    world.setComponent(playerId, Score, { value: 100 });
    world.setComponent(globalId, Secret, { note: "changed" });
    gameState.inventory.gold = 999;
    gameState.flags.push("b");

    expect(snapshot.entities[1]!.transform).toEqual({ x: 10, y: -5, space: "overworld" });
    expect(snapshot.entities[1]!.components.Score).toEqual({ value: 7 });
    expect(snapshot.entities[0]!.components.Secret).toEqual({ note: "hidden" });
    expect(snapshot.gameState).toEqual({ inventory: { gold: 10 }, flags: ["a"] });
  });

  it("validates worldId, gameId and now options", () => {
    const { world } = createSampleWorld();
    expect(() => snapshotFor(world, { worldId: "" })).toThrow(/worldId/);
    expect(() => snapshotFor(world, { worldId: 5 as unknown as string })).toThrow(/worldId/);
    expect(() => snapshotFor(world, { gameId: "" })).toThrow(/gameId/);
    expect(() => snapshotFor(world, { now: Number.NaN })).toThrow(/now/);
    expect(() => snapshotFor(world, { now: Number.POSITIVE_INFINITY })).toThrow(/now/);
  });

  it("throws descriptive errors naming the entity and component for non-JSON values", () => {
    const BadState = defineComponent<any>("BadState");
    const world = newWorld();
    const eid = world.createEntity("broken");

    world.setComponent(eid, BadState, undefined);
    const undefinedError = captureError(() => snapshotFor(world));
    expect(undefinedError.message).toContain(`entity ${eid}`);
    expect(undefinedError.message).toContain("BadState");
    expect(undefinedError.message).toMatch(/not JSON-serializable/);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    world.setComponent(eid, BadState, cyclic);
    const cyclicError = captureError(() => snapshotFor(world));
    expect(cyclicError.message).toContain(`entity ${eid}`);
    expect(cyclicError.message).toContain("BadState");
    expect(cyclicError.message).toMatch(/not JSON-serializable/);

    world.setComponent(eid, BadState, 10n);
    const bigintError = captureError(() => snapshotFor(world));
    expect(bigintError.message).toContain(`entity ${eid}`);
    expect(bigintError.message).toContain("BadState");
    expect(bigintError.message).toMatch(/not JSON-serializable/);

    const cleanWorld = newWorld();
    cleanWorld.createEntity("ok");
    const badGameState: Record<string, unknown> = {};
    badGameState.self = badGameState;
    const gameStateError = captureError(() => snapshotFor(cleanWorld, { gameState: badGameState }));
    expect(gameStateError.message).toContain("gameState");
    expect(gameStateError.message).toMatch(/not JSON-serializable/);
  });
});

// ---------------------------------------------------------------------------
// validateSnapshot
// ---------------------------------------------------------------------------

describe("validateSnapshot", () => {
  it("rejects non-object inputs", () => {
    const inputs: Array<[string, unknown]> = [
      ["null", null],
      ["undefined", undefined],
      ["array", []],
      ["string", "snapshot"],
      ["number", 42],
    ];
    for (const [name, input] of inputs) {
      const error = captureError(() => validateSnapshot(input));
      expect(error, `case ${name}`).toBeInstanceOf(SnapshotValidationError);
      expect(error.message).toMatch(/snapshot: expected an object/);
    }
  });

  type InvalidCase = [name: string, mutate: (snapshot: Record<string, any>) => void, pattern: RegExp];

  function expectInvalidCase(name: string, mutate: (snapshot: Record<string, any>) => void, pattern: RegExp): void {
    const snapshot = cloneJson(makeValidSnapshot()) as Record<string, any>;
    mutate(snapshot);
    let caught: unknown;
    try {
      validateSnapshot(snapshot);
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof SnapshotValidationError)) {
      throw new Error(`case "${name}": expected SnapshotValidationError, got ${String(caught)}`);
    }
    if (!pattern.test(caught.message)) {
      throw new Error(`case "${name}": message ${JSON.stringify(caught.message)} did not match ${pattern}`);
    }
  }

  function runInvalidCases(cases: InvalidCase[]): void {
    for (const [name, mutate, pattern] of cases) {
      expectInvalidCase(name, mutate, pattern);
    }
  }

  it("rejects invalid envelope and scalar fields", () => {
    runInvalidCases([
      ["wrong format", (s) => { s.format = "other"; }, /snapshot\.format/],
      ["wrong version", (s) => { s.version = 99; }, /snapshot\.version/],
      ["missing worldId", (s) => { delete s.worldId; }, /snapshot\.worldId/],
      ["empty worldId", (s) => { s.worldId = ""; }, /snapshot\.worldId/],
      ["non-string worldId", (s) => { s.worldId = 5; }, /snapshot\.worldId/],
      ["missing gameId", (s) => { delete s.gameId; }, /snapshot\.gameId/],
      ["empty gameId", (s) => { s.gameId = ""; }, /snapshot\.gameId/],
      ["negative tick", (s) => { s.tick = -1; }, /snapshot\.tick/],
      ["fractional tick", (s) => { s.tick = 1.5; }, /snapshot\.tick/],
      ["non-number tick", (s) => { s.tick = "3"; }, /snapshot\.tick/],
      ["nextEntityId below 1", (s) => { s.nextEntityId = 0; }, /snapshot\.nextEntityId/],
      ["fractional nextEntityId", (s) => { s.nextEntityId = 2.5; }, /snapshot\.nextEntityId/],
      [
        "nextEntityId not greater than max entity id",
        (s) => { s.nextEntityId = 2; },
        /snapshot\.nextEntityId.*greater than max entity id 2/,
      ],
      ["non-finite savedAt (NaN)", (s) => { s.savedAt = Number.NaN; }, /snapshot\.savedAt/],
      ["non-finite savedAt (Infinity)", (s) => { s.savedAt = Number.POSITIVE_INFINITY; }, /snapshot\.savedAt/],
      ["non-number savedAt", (s) => { s.savedAt = "now"; }, /snapshot\.savedAt/],
      ["entities not an array", (s) => { s.entities = {}; }, /snapshot\.entities/],
      ["non-object entity entry", (s) => { s.entities.push("oops"); }, /snapshot\.entities\[2\]/],
    ]);
  });

  it("rejects invalid entities, owner keys and transforms", () => {
    runInvalidCases([
      ["duplicate entity id", (s) => { s.entities[1].id = 1; }, /snapshot\.entities\[1\]\.id.*duplicate/],
      ["entity id below 1", (s) => { s.entities[0].id = 0; }, /snapshot\.entities\[0\]\.id/],
      ["fractional entity id", (s) => { s.entities[0].id = 1.5; }, /snapshot\.entities\[0\]\.id/],
      ["non-number entity id", (s) => { s.entities[0].id = "1"; }, /snapshot\.entities\[0\]\.id/],
      ["empty entity kind", (s) => { s.entities[0].kind = ""; }, /snapshot\.entities\[0\]\.kind/],
      ["missing entity kind", (s) => { delete s.entities[0].kind; }, /snapshot\.entities\[0\]\.kind/],
      ["empty ownerKey", (s) => { s.entities[1].ownerKey = ""; }, /snapshot\.entities\[1\]\.ownerKey/],
      ["non-string ownerKey", (s) => { s.entities[1].ownerKey = 7; }, /snapshot\.entities\[1\]\.ownerKey/],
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
        "transform non-finite y",
        (s) => { s.entities[1].transform.y = Number.NaN; },
        /snapshot\.entities\[1\]\.transform\.y/,
      ],
      [
        "transform empty space",
        (s) => { s.entities[1].transform.space = ""; },
        /snapshot\.entities\[1\]\.transform\.space/,
      ],
    ]);
  });

  it("rejects invalid components and non-JSON gameState", () => {
    runInvalidCases([
      ["components array", (s) => { s.entities[0].components = []; }, /snapshot\.entities\[0\]\.components/],
      ["components null", (s) => { s.entities[0].components = null; }, /snapshot\.entities\[0\]\.components/],
      ["components missing", (s) => { delete s.entities[0].components; }, /snapshot\.entities\[0\]\.components/],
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
        "cyclic gameState",
        (s) => {
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          s.gameState = cyclic;
        },
        /snapshot\.gameState.*not JSON-serializable/,
      ],
    ]);
  });

  it("returns a detached deep-cloned validated snapshot", () => {
    const raw = makeValidSnapshot();
    const validated = validateSnapshot(raw);

    expect(validated).toEqual(raw);
    expect(validated).not.toBe(raw);
    expect(validated.entities).not.toBe(raw.entities);
    expect(validated.entities[0]).not.toBe(raw.entities[0]);
    expect(validated.entities[0]!.components).not.toBe(raw.entities[0]!.components);
    expect(validated.entities[0]!.components.Score).not.toBe(raw.entities[0]!.components.Score);
    expect(validated.entities[1]!.transform).not.toBe(raw.entities[1]!.transform);
    expect(validated.gameState).not.toBe(raw.gameState);

    raw.entities[0]!.components.Score = { value: 999 };
    raw.entities[1]!.transform!.x = 50;
    (raw.gameState as { wave: number }).wave = 99;

    expect(validated.entities[0]!.components.Score).toEqual({ value: 1 });
    expect(validated.entities[1]!.transform).toEqual({ x: 1, y: 2, space: "default" });
    expect(validated.gameState).toEqual({ wave: 2, flags: ["x"] });

    validated.entities[1]!.components.Position = { x: 8, y: 9 };
    expect(raw.entities[1]!.components.Position).toEqual({ x: 1, y: 2 });
  });

  it("checks expected worldId and gameId with expected/actual values in errors", () => {
    const raw = makeValidSnapshot();
    expect(validateSnapshot(raw, { worldId: "demo", gameId: "demo-game" })).toEqual(raw);

    const worldError = captureError(() => validateSnapshot(raw, { worldId: "other-world" }));
    expect(worldError).toBeInstanceOf(SnapshotValidationError);
    expect(worldError.message).toContain("snapshot.worldId");
    expect(worldError.message).toContain('expected "other-world"');
    expect(worldError.message).toContain('got "demo"');

    const gameError = captureError(() => validateSnapshot(raw, { gameId: "other-game" }));
    expect(gameError).toBeInstanceOf(SnapshotValidationError);
    expect(gameError.message).toContain("snapshot.gameId");
    expect(gameError.message).toContain('expected "other-game"');
    expect(gameError.message).toContain('got "demo-game"');
  });
});

// ---------------------------------------------------------------------------
// restoreWorld
// ---------------------------------------------------------------------------

describe("restoreWorld", () => {
  it("restores entities, owners, transforms, components, tick and nextEntityId", () => {
    const { world: source } = createSampleWorld();
    const snapshot = snapshotFor(source, { gameState: { wave: 2 } });

    const target = newWorld();
    restoreWorld(target, snapshot);

    expect(target.tick).toBe(3);
    expect(target.getNextEntityId()).toBe(4);
    expect(target.entityIds()).toEqual([1, 2]);

    expect(target.getKind(1)).toBe("global");
    expect(target.getOwnerKey(1)).toBeUndefined();
    expect(target.getTransform(1)).toBeUndefined();
    expect(target.getComponent(1, Secret)).toEqual({ note: "hidden" });
    expect(target.getComponent(1, Score)).toBeUndefined();

    expect(target.getKind(2)).toBe("player");
    expect(target.getOwnerKey(2)).toBe("alice");
    expect(target.findByOwnerKey("alice")).toBe(2);
    expect(target.getTransform(2)).toEqual({ x: 10, y: -5, space: "overworld" });
    expect(target.queryRadius("overworld", 0, 0, 50)).toEqual([2]);
    expect(target.getComponent(2, Score)).toEqual({ value: 7 });
    expect(target.getComponent(2, Position)).toEqual({ x: 1, y: 2 });

    // Re-serializing the restored world reproduces the snapshot.
    const reserialized = serializeWorld(target, {
      worldId: "demo",
      gameId: "demo-game",
      gameState: { wave: 2 },
      now: snapshot.savedAt,
    });
    expect(reserialized).toEqual(snapshot);

    // Restored values are detached from the snapshot.
    target.getComponent(2, Score)!.value = 42;
    expect(snapshot.entities[1]!.components.Score).toEqual({ value: 7 });

    // Future ids start at the persisted nextEntityId.
    expect(target.createEntity("later")).toBe(4);
  });

  it("rejects a target world that is not fresh and empty", () => {
    const snapshot = makeValidSnapshot();

    const nonEmpty = newWorld();
    nonEmpty.createEntity("existing");
    const nonEmptyError = captureError(() => restoreWorld(nonEmpty, snapshot));
    expect(nonEmptyError.message).toMatch(/restoreWorld:.*empty/);
    expect(nonEmpty.entityCount()).toBe(1);

    const ticked = newWorld();
    ticked.advanceTick();
    const tickError = captureError(() => restoreWorld(ticked, snapshot));
    expect(tickError.message).toMatch(/restoreWorld:.*tick.*0/);
    expect(ticked.tick).toBe(1);

    const usedIds = newWorld();
    const id = usedIds.createEntity("gone");
    usedIds.destroyEntity(id);
    expect(usedIds.entityCount()).toBe(0);
    const nextIdError = captureError(() => restoreWorld(usedIds, snapshot));
    expect(nextIdError.message).toMatch(/restoreWorld:.*nextEntityId.*1/);
    expect(usedIds.entityCount()).toBe(0);
    expect(usedIds.getNextEntityId()).toBe(2);
  });

  it("pre-resolves component types so an unknown component leaves the world empty", () => {
    const snapshot = makeValidSnapshot();
    const target = new World();
    target.registerComponentType(Score); // Position (used by entity 2) is not registered.

    const error = captureError(() => restoreWorld(target, snapshot));
    expect(error.message).toContain("Position");
    expect(error.message).toContain("entity 2");
    expect(error.message).toMatch(/not registered/);

    expect(target.entityCount()).toBe(0);
    expect(target.entityIds()).toEqual([]);
    expect(target.tick).toBe(0);
    expect(target.getNextEntityId()).toBe(1);
  });

  it("validates the snapshot before mutating the world", () => {
    const target = newWorld();
    const invalid = cloneJson(makeValidSnapshot());
    invalid.nextEntityId = 2; // max entity id is 2

    const error = captureError(() => restoreWorld(target, invalid));
    expect(error).toBeInstanceOf(SnapshotValidationError);
    expect(error.message).toMatch(/snapshot\.nextEntityId/);

    expect(target.entityCount()).toBe(0);
    expect(target.tick).toBe(0);
    expect(target.getNextEntityId()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// MemoryWorldStore
// ---------------------------------------------------------------------------

describe("MemoryWorldStore", () => {
  it("returns null for missing worlds and round-trips detached snapshots", async () => {
    const store = new MemoryWorldStore();
    expect(store.size).toBe(0);
    expect(store.has("demo")).toBe(false);
    expect(await store.load("demo")).toBeNull();

    const snapshot = makeValidSnapshot();
    await store.save(snapshot);
    expect(store.has("demo")).toBe(true);
    expect(store.size).toBe(1);

    // Mutating the saved object does not affect the stored JSON.
    snapshot.tick = 999;
    snapshot.entities[0]!.components.Score = { value: 123 };

    const loaded = await store.load("demo");
    expect(loaded).toEqual(makeValidSnapshot());
    expect(loaded).not.toBe(snapshot);

    loaded!.tick = 777;
    loaded!.entities[0]!.components.Score = { value: 55 };
    expect(await store.load("demo")).toEqual(makeValidSnapshot());
  });

  it("validates before saving and supports multiple worlds, has/size/clear", async () => {
    const store = new MemoryWorldStore();
    const invalid = makeValidSnapshot();
    invalid.tick = -1;
    await expect(store.save(invalid)).rejects.toThrow(SnapshotValidationError);
    expect(store.size).toBe(0);
    expect(store.has("demo")).toBe(false);

    await store.save(makeValidSnapshot());
    const other = makeValidSnapshot();
    other.worldId = "other";
    other.gameId = "other-game";
    await store.save(other);

    expect(store.size).toBe(2);
    expect(store.has("demo")).toBe(true);
    expect(store.has("other")).toBe(true);
    expect(await store.load("other")).toEqual(other);

    store.clear();
    expect(store.size).toBe(0);
    expect(store.has("demo")).toBe(false);
    expect(await store.load("demo")).toBeNull();
  });

  it("throws SnapshotValidationError for corrupt stored data without dropping it", async () => {
    const store = new MemoryWorldStore();
    const internals = store as unknown as { snapshots: Map<string, string> };
    internals.snapshots.set("broken-json", "{not valid json");
    internals.snapshots.set("broken-shape", JSON.stringify({ format: "wrong" }));

    const parseError = await captureAsyncError(() => store.load("broken-json"));
    expect(parseError).toBeInstanceOf(SnapshotValidationError);
    expect(parseError.message).toContain("broken-json");

    const shapeError = await captureAsyncError(() => store.load("broken-shape"));
    expect(shapeError).toBeInstanceOf(SnapshotValidationError);

    expect(store.has("broken-json")).toBe(true);
    expect(store.has("broken-shape")).toBe(true);
    expect(store.size).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// FileWorldStore
// ---------------------------------------------------------------------------

describe("FileWorldStore", () => {
  it("saves, loads and overwrites snapshots without leftover temp files", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);
    const snapshot = makeValidSnapshot();

    await store.save(snapshot);
    const filePath = join(dir, "demo.json");
    const onDisk = await decodeSnapshotStorage(await readFile(filePath, "utf8"));
    expect(onDisk).toEqual(snapshot);

    const loaded = await store.load("demo");
    expect(loaded).toEqual(snapshot);
    expect(loaded).not.toBe(snapshot);

    loaded!.entities[0]!.components.Score = { value: 777 };
    expect(await store.load("demo")).toEqual(snapshot);

    const updated = makeValidSnapshot();
    updated.tick = 42;
    updated.entities[0]!.components.Score = { value: 99 };
    await store.save(updated);
    expect(await store.load("demo")).toEqual(updated);

    // Default backups=1: the overwritten snapshot is kept as .bak.1.
    expect((await readdir(dir)).sort()).toEqual(["demo.json", "demo.json.bak.1"]);
    expect(
      await decodeSnapshotStorage(await readFile(join(dir, "demo.json.bak.1"), "utf8")),
    ).toEqual(snapshot);
  });

  it("returns null only when the file is missing and creates the directory on save", async () => {
    const root = await makeTempDir();
    const dir = join(root, "nested", "worlds");
    const store = new FileWorldStore(dir);

    expect(await store.load("demo")).toBeNull();

    const snapshot = makeValidSnapshot();
    await store.save(snapshot);
    expect(await store.load("demo")).toEqual(snapshot);
    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);
  });

  it("serializes concurrent saves in call order so the last call wins", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);

    const saves: Array<Promise<void>> = [];
    for (let tick = 1; tick <= 8; tick += 1) {
      const snapshot = makeValidSnapshot();
      snapshot.tick = tick;
      snapshot.entities[0]!.components.Score = { value: tick };
      saves.push(store.save(snapshot));
    }
    await Promise.all(saves);

    const loaded = await store.load("demo");
    expect(loaded).not.toBeNull();
    expect(loaded!.tick).toBe(8);
    expect(loaded!.entities[0]!.components.Score).toEqual({ value: 8 });
    expect((await readdir(dir)).sort()).toEqual(["demo.json", "demo.json.bak.1"]);
    const backup = await decodeSnapshotStorage(
      await readFile(join(dir, "demo.json.bak.1"), "utf8"),
    );
    expect(backup.tick).toBe(7);
    expect(backup.entities[0]!.components.Score).toEqual({ value: 7 });
  });

  it("rejects invalid snapshots and unsafe world ids, accepting valid edge ids", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);

    const invalid = makeValidSnapshot();
    invalid.tick = -1;
    await expect(store.save(invalid)).rejects.toThrow(SnapshotValidationError);
    expect(await readdir(dir)).toEqual([]);

    const traversal = makeValidSnapshot();
    traversal.worldId = "../escape";
    await expect(store.save(traversal)).rejects.toThrow(/invalid worldId/);
    expect(await readdir(dir)).toEqual([]);

    for (const badId of ["", ".", "..", "../escape", "a/b", "a\\b", "-bad", "has space", "x".repeat(65), "é"]) {
      await expect(store.load(badId)).rejects.toThrow(/invalid worldId/);
    }

    for (const goodId of ["a.b-c_1", "A1", "Z".repeat(64)]) {
      const snapshot = makeValidSnapshot();
      snapshot.worldId = goodId;
      await store.save(snapshot);
      expect(await store.load(goodId)).toEqual(snapshot);
    }
    expect((await readdir(dir)).sort()).toEqual(["A1.json", "Z".repeat(64) + ".json", "a.b-c_1.json"].sort());
  });

  it("keeps the write queue alive after a failed write and cleans up temp files", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);
    const targetPath = join(dir, "demo.json");
    await mkdir(targetPath); // A directory at the target path makes rename fail.

    const first = makeValidSnapshot();
    const firstError = await captureAsyncError(() => store.save(first));
    expect(firstError.message).toMatch(/failed to save world "demo"/);
    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);

    await rm(targetPath, { recursive: true, force: true });

    const second = makeValidSnapshot();
    second.tick = 9;
    await store.save(second);
    const loaded = await store.load("demo");
    expect(loaded!.tick).toBe(9);
    expect((await readdir(dir)).sort()).toEqual(["demo.json"]);

    // A rejected validation also does not prevent later saves.
    const invalid = makeValidSnapshot();
    invalid.tick = -1;
    await expect(store.save(invalid)).rejects.toThrow(SnapshotValidationError);
    const third = makeValidSnapshot();
    third.tick = 10;
    await store.save(third);
    expect((await store.load("demo"))!.tick).toBe(10);
  });

  it("throws SnapshotValidationError for corrupt files, includes the path and leaves them untouched", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);
    const filePath = join(dir, "demo.json");

    const corruptJson = "{ this is not json";
    await writeFile(filePath, corruptJson, "utf8");
    const parseError = await captureAsyncError(() => store.load("demo"));
    expect(parseError).toBeInstanceOf(SnapshotValidationError);
    expect(parseError.message).toContain(filePath);
    expect(await readFile(filePath, "utf8")).toBe(corruptJson);

    const invalidShape = JSON.stringify({ ...makeValidSnapshot(), version: 99 });
    await writeFile(filePath, invalidShape, "utf8");
    const shapeError = await captureAsyncError(() => store.load("demo"));
    expect(shapeError).toBeInstanceOf(SnapshotValidationError);
    expect(shapeError.message).toMatch(/snapshot\.version/);
    expect(await readFile(filePath, "utf8")).toBe(invalidShape);
  });

  it("throws for non-ENOENT read errors instead of treating them as missing", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir);
    await mkdir(join(dir, "demo.json")); // Reading a directory fails with EISDIR.

    const error = await captureAsyncError(() => store.load("demo"));
    expect(error).not.toBeInstanceOf(SnapshotValidationError);
    expect(error.message).toMatch(/failed to read snapshot file/);
    expect(error.message).toContain(join(dir, "demo.json"));
  });
});

describe("snapshot JSON normalization edge cases", () => {
  it("serializeWorld and validateSnapshot match JSON round-trip semantics for non-finite and -0 numbers", () => {
    const NumberValue = defineComponent<number>("NumberValue");
    const world = newWorld();
    world.registerComponentType(NumberValue);
    const eid = world.createEntity("numbers", {
      components: [
        [NumberValue, Number.NaN],
        [Secret, { note: "x" }],
      ],
    });
    const snapshot = snapshotFor(world);
    expect(snapshot.entities[0]!.components.NumberValue).toBeNull();

    world.setComponent(eid, NumberValue, Number.POSITIVE_INFINITY);
    expect(snapshotFor(world).entities[0]!.components.NumberValue).toBeNull();
    world.setComponent(eid, NumberValue, -0);
    expect(Object.is(snapshotFor(world).entities[0]!.components.NumberValue, 0)).toBe(true);

    const raw: WorldSnapshot = {
      ...snapshotFor(world),
      entities: [
        {
          id: eid,
          kind: "numbers",
          components: { NumberValue: Number.NaN, Other: Number.NEGATIVE_INFINITY },
        },
      ],
    };
    const shallow = validateSnapshot(raw, { clone: false });
    expect(Number.isNaN(shallow.entities[0]!.components.NumberValue as number)).toBe(true);
    expect(shallow.entities[0]!.components.Other).toBe(Number.NEGATIVE_INFINITY);
    const cloned = validateSnapshot(raw);
    expect(cloned.entities[0]!.components.NumberValue).toBeNull();
    expect(cloned.entities[0]!.components.Other).toBeNull();

    const negativeZero: WorldSnapshot = {
      ...snapshotFor(world),
      entities: [
        {
          id: eid,
          kind: "numbers",
          components: { NumberValue: -0 },
        },
      ],
    };
    expect(
      Object.is(validateSnapshot(negativeZero).entities[0]!.components.NumberValue, 0),
    ).toBe(true);
    expect(
      Object.is(validateSnapshot(negativeZero, { clone: false }).entities[0]!.components.NumberValue, -0),
    ).toBe(true);
  });
});
