/**
 * Stability, fuzz, chaos and recovery tests for the persistent world kernel.
 *
 * Everything here is deterministic (seeded PRNG) and in-memory except for the
 * backup/recovery cases that use an isolated temporary directory cleaned up
 * after each test.
 */
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { demoGame, Intent as DemoIntent, Player } from "../games/demo/index.js";
import { defineComponent, type ComponentType } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import { World } from "../src/core/world.js";
import { defineGame, type GameDefinition, type SessionInfo } from "../src/game/definition.js";
import { decodeSnapshotStorage } from "../src/persistence/codec.js";
import { FileWorldStore } from "../src/persistence/file-store.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { restoreWorld, serializeWorld, validateSnapshot } from "../src/persistence/snapshot.js";
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  type WorldSnapshot,
  type WorldStore,
} from "../src/persistence/types.js";
import {
  PROTOCOL_VERSION,
  parseClientMessage,
  type ServerMessage,
} from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { WorldManager } from "../src/server/world-manager.js";
import { WorldServer } from "../src/server/world-server.js";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;

  constructor(id: string) {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }

  parsed(): JsonObject[] {
    return this.sent.map((raw) => JSON.parse(raw) as JsonObject);
  }

  last(): JsonObject | undefined {
    const messages = this.parsed();
    return messages[messages.length - 1];
  }

  messagesOfType(type: string): JsonObject[] {
    return this.parsed().filter((message) => message.type === type);
  }
}

function attachAndHello(
  server: WorldServer,
  conn: FakeConnection,
  participantKey?: string,
): JsonObject {
  server.attachConnection(conn);
  const hello: Record<string, unknown> = { type: "hello", protocol: PROTOCOL_VERSION };
  if (participantKey !== undefined) hello.participantKey = participantKey;
  server.handleRawMessage(conn, JSON.stringify(hello));
  const welcome = conn.last();
  if (welcome === undefined) throw new Error(`no welcome message for ${conn.id}`);
  return welcome;
}

/** Small deterministic PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-stability-"));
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
// A. Multi-participant soak
// ---------------------------------------------------------------------------

describe("stability: multi-participant soak", () => {
  it("runs 32 participants through 200 deterministic ticks with reconnects and snapshot roundtrip", () => {
    const TICKS = 200;
    const PARTICIPANTS = 32;
    const rng = mulberry32(0x5eed1234);
    const server = new WorldServer({
      game: demoGame,
      worldId: "soak",
      tickRate: 20,
      viewRadius: 12,
      logger: silentLogger(),
    });

    interface SoakClient {
      key: string;
      guest: boolean;
      conn: FakeConnection;
      entityId: number;
    }

    const active = new Map<number, SoakClient>();
    const entityIdByKey = new Map<string, number>();
    const initialTransforms = new Map<number, { x: number; y: number; space: string }>();
    const guestIndices = new Set([4, 15, 27]);

    for (let i = 0; i < PARTICIPANTS; i += 1) {
      const guest = guestIndices.has(i);
      const conn = new FakeConnection(`soak-${i}`);
      const requestedKey = guest ? undefined : `soak-${i}`;
      const welcome = attachAndHello(server, conn, requestedKey);
      expect(welcome.type).toBe("welcome");
      expect(welcome.protocol).toBe(PROTOCOL_VERSION);
      const key = welcome.participantKey as string;
      if (guest) {
        expect(key).toMatch(/^guest-\d+$/);
      } else {
        expect(key).toBe(requestedKey);
      }
      const entityId = welcome.entityId as number;
      expect(typeof entityId).toBe("number");
      expect(server.world.hasEntity(entityId)).toBe(true);
      expect(server.world.getOwnerKey(entityId)).toBe(key);
      entityIdByKey.set(key, entityId);
      const transform = server.world.getTransform(entityId);
      if (transform !== undefined) initialTransforms.set(entityId, { ...transform });
      active.set(i, { key, guest, conn, entityId });
    }
    expect(server.connectionCount).toBe(PARTICIPANTS);
    expect(server.listSessions()).toHaveLength(PARTICIPANTS);

    const reconnects: Array<{ tick: number; key: string; entityId: number }> = [];
    const reconnectSchedule = new Map<number, number>([
      [40, 1],
      [90, 7],
      [150, 20],
    ]);

    for (let tick = 1; tick <= TICKS; tick += 1) {
      const reconnectIndex = reconnectSchedule.get(tick);
      if (reconnectIndex !== undefined) {
        const current = active.get(reconnectIndex);
        if (current === undefined || current.guest) {
          throw new Error(`invalid reconnect target ${reconnectIndex}`);
        }
        server.detachConnection(current.conn);
        expect(
          server.listSessions().some((session) => session.participantKey === current.key),
        ).toBe(false);
        const newConn = new FakeConnection(`soak-${reconnectIndex}-r${tick}`);
        const welcome = attachAndHello(server, newConn, current.key);
        expect(welcome.type).toBe("welcome");
        expect(welcome.participantKey).toBe(current.key);
        expect(welcome.entityId).toBe(current.entityId);
        current.conn = newConn;
        reconnects.push({ tick, key: current.key, entityId: current.entityId });
      }

      for (const [index, client] of active) {
        expect(client.conn.closed).toBe(false);
        const roll = rng();
        if (roll < 0.62) {
          const dx = Math.round((rng() * 2 - 1) * 100) / 100;
          const dy = Math.round((rng() * 2 - 1) * 100) / 100;
          const message: Record<string, unknown> = {
            type: "command",
            name: "move",
            payload: { dx, dy },
          };
          if (rng() < 0.5) message.requestId = `t${tick}-c${index}`;
          server.handleRawMessage(client.conn, JSON.stringify(message));
        } else if (roll < 0.75) {
          server.handleRawMessage(
            client.conn,
            JSON.stringify({ type: "ping", t: tick + index }),
          );
        } else if (roll < 0.86) {
          server.handleRawMessage(
            client.conn,
            JSON.stringify({
              type: "command",
              name: "no_such_command",
              payload: {},
              requestId: `u${tick}-${index}`,
            }),
          );
        } else if (roll < 0.94) {
          server.handleRawMessage(
            client.conn,
            JSON.stringify({ type: "command", name: "mystery" }),
          );
        }
      }

      server.step();
    }

    expect(server.tick).toBe(TICKS);
    expect(server.connectionCount).toBe(PARTICIPANTS);
    expect(server.listSessions()).toHaveLength(PARTICIPANTS);
    expect(reconnects).toHaveLength(3);
    for (const reconnect of reconnects) {
      expect(reconnect.entityId).toBe(entityIdByKey.get(reconnect.key));
    }

    const sessions = server.listSessions();
    const allowedServerTypes = new Set([
      "welcome",
      "reject",
      "state",
      "pong",
      "error",
      "commandResult",
    ]);
    let movedPlayers = 0;
    for (const client of active.values()) {
      const messages = client.conn.parsed();
      expect(messages.length).toBeGreaterThan(0);
      for (const message of messages) {
        expect(allowedServerTypes.has(message.type)).toBe(true);
      }
      expect(client.conn.closed).toBe(false);
      expect(messages.filter((message) => message.type === "welcome")).toHaveLength(1);
      // No malformed/not-joined frames were sent, so no reject/invalid errors.
      expect(messages.some((message) => message.type === "reject")).toBe(false);
      const errors = messages.filter((message) => message.type === "error");
      for (const error of errors) {
        expect(error.code).toBe("unknown_command");
      }
      const states = messages.filter((message) => message.type === "state");
      expect(states.length).toBeGreaterThanOrEqual(1);
      expect(states[0]!.full).toBe(true);
      expect(typeof states[0]!.upsert).toBe("object");

      const session = sessions.find((item) => item.participantKey === client.key);
      expect(session, `session for ${client.key}`).toBeDefined();
      expect(session!.entityId).toBe(client.entityId);
      expect(server.world.hasEntity(client.entityId)).toBe(true);
      expect(server.world.findByOwnerKey(client.key)).toBe(client.entityId);
      expect(server.world.getOwnerKey(client.entityId)).toBe(client.key);
      if (!client.guest) {
        expect(entityIdByKey.get(client.key)).toBe(client.entityId);
      }

      const initial = initialTransforms.get(client.entityId);
      const current = server.world.getTransform(client.entityId);
      if (initial !== undefined && current !== undefined) {
        if (current.x !== initial.x || current.y !== initial.y) movedPlayers += 1;
      }
    }
    expect(movedPlayers).toBeGreaterThan(0);

    // Snapshot roundtrip: restore into a fresh world and compare deterministically.
    const snapshot = serializeWorld(server.world, {
      worldId: "soak",
      gameId: demoGame.id,
      now: 1_700_000_000_000,
    });
    expect(snapshot.tick).toBe(TICKS);
    expect(snapshot.entities).toHaveLength(server.world.entityCount());

    const restored = new World();
    for (const type of demoGame.components ?? []) {
      restored.registerComponentType(type as ComponentType<any>);
    }
    restoreWorld(restored, snapshot);
    expect(restored.entityCount()).toBe(server.world.entityCount());
    expect(restored.tick).toBe(TICKS);
    expect(restored.getNextEntityId()).toBe(server.world.getNextEntityId());
    for (const eid of server.world.entityIds()) {
      expect(restored.getKind(eid)).toBe(server.world.getKind(eid));
      expect(restored.getOwnerKey(eid)).toBe(server.world.getOwnerKey(eid));
      expect(restored.getTransform(eid)).toEqual(server.world.getTransform(eid));
    }
    expect(
      serializeWorld(restored, { worldId: "soak", gameId: demoGame.id, now: 1_700_000_000_000 }),
    ).toEqual(snapshot);

    // A new server started from the snapshot resumes participants on the same entity id.
    const server2 = new WorldServer({
      game: demoGame,
      worldId: "soak",
      tickRate: 20,
      viewRadius: 12,
      snapshot,
      logger: silentLogger(),
    });
    expect(server2.tick).toBe(TICKS);
    const resumeKey = "soak-3";
    const resumeEntityId = entityIdByKey.get(resumeKey);
    expect(resumeEntityId).toBeDefined();
    const entityCountBefore = server2.world.entityCount();
    const conn = new FakeConnection("soak-resume");
    const welcome = attachAndHello(server2, conn, resumeKey);
    expect(welcome.type).toBe("welcome");
    expect(welcome.entityId).toBe(resumeEntityId);
    expect(server2.world.entityCount()).toBe(entityCountBefore);
    expect(server2.world.findByOwnerKey(resumeKey)).toBe(resumeEntityId);
    server2.step();
    expect(server2.tick).toBe(TICKS + 1);
    const states = conn.messagesOfType("state");
    expect(states).toHaveLength(1);
    expect(states[0]!.full).toBe(true);
    expect(states[0]!.tick).toBe(TICKS + 1);
  });
});

// ---------------------------------------------------------------------------
// B. AOI scale sanity
// ---------------------------------------------------------------------------

const AoiMarker = defineComponent<{ cell: number }>("AoiMarker", { replicated: true });
const AoiGlobal = defineComponent<{ note: string }>("AoiGlobal", { replicated: true });

const AOI_JOIN_POSITIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [10, 10],
  [20, 15],
  [30, 20],
  [40, 25],
  [50, 30],
  [60, 35],
  [70, 40],
  [80, 45],
  [90, 50],
  [100, 55],
  [110, 60],
  [120, 65],
  [130, 70],
  [140, 75],
  [150, 80],
  [160, 85],
  [170, 90],
  [180, 95],
  [190, 100],
];

const aoiGame: GameDefinition = defineGame({
  id: "stability-aoi",
  components: [AoiMarker, AoiGlobal],
  onCreate(world: World): void {
    // 40 x 30 grid at 5-unit spacing = 1200 markers across a 195 x 145 area.
    for (let row = 0; row < 30; row += 1) {
      for (let col = 0; col < 40; col += 1) {
        world.createEntity("node", {
          transform: { x: col * 5, y: row * 5, space: "default" },
          components: [[AoiMarker, { cell: row * 40 + col }]],
        });
      }
    }
    // Dense cluster around (600, 600): 12 x 10 grid at 0.4 spacing = 120 markers.
    for (let row = 0; row < 10; row += 1) {
      for (let col = 0; col < 12; col += 1) {
        world.createEntity("cluster", {
          transform: { x: 600 + col * 0.4, y: 600 + row * 0.4, space: "default" },
          components: [[AoiMarker, { cell: -1 }]],
        });
      }
    }
    world.createEntity("global", { components: [[AoiGlobal, { note: "everywhere" }]] });
  },
  onJoin(ctx, session: SessionInfo): void {
    if (session.entityId !== null) return;
    const index = ctx.world.findByKind("player").length % AOI_JOIN_POSITIONS.length;
    const position = AOI_JOIN_POSITIONS[index] ?? [0, 0];
    const eid = ctx.world.createEntity("player", {
      transform: { x: position[0], y: position[1], space: "default" },
      components: [[AoiMarker, { cell: -2 }]],
    });
    ctx.bindEntity(session.sessionId, eid);
  },
});

describe("stability: AOI scale", () => {
  it("keeps per-session state small with 1200+ entities and grows in a dense region", () => {
    const server = new WorldServer({
      game: aoiGame,
      worldId: "aoi",
      viewRadius: 15,
      logger: silentLogger(),
    });
    const totalEntities = server.world.entityCount();
    expect(totalEntities).toBeGreaterThan(1200);

    const connections: FakeConnection[] = [];
    for (let i = 0; i < 20; i += 1) {
      const conn = new FakeConnection(`aoi-${i}`);
      const welcome = attachAndHello(server, conn, `aoi-${i}`);
      expect(welcome.type).toBe("welcome");
      expect(typeof welcome.entityId).toBe("number");
      connections.push(conn);
    }

    for (let t = 0; t < 5; t += 1) server.step();
    expect(server.tick).toBe(5);

    let sparseIndex = 0;
    let sparseCount = Number.POSITIVE_INFINITY;
    const fullCounts: number[] = [];
    for (let i = 0; i < connections.length; i += 1) {
      const conn = connections[i]!;
      const messages = conn.parsed();
      for (const message of messages) expect(typeof message.type).toBe("string");
      const states = messages.filter((message) => message.type === "state");
      // Nothing changes after the first tick, so no further deltas are sent.
      expect(states).toHaveLength(1);
      const state = states[0]!;
      expect(state.full).toBe(true);
      const upsert = state.upsert as Record<string, unknown>;
      const count = Object.keys(upsert).length;
      expect(count).toBeLessThan(80);
      fullCounts.push(count);
      if (count < sparseCount) {
        sparseCount = count;
        sparseIndex = i;
      }
      const visibleKinds = Object.values(upsert).map((entity) => (entity as JsonObject).kind);
      expect(visibleKinds).toContain("global");
      expect(visibleKinds).toContain("player");
      expect(visibleKinds).not.toContain("cluster");
    }
    expect(Math.max(...fullCounts)).toBeLessThan(80);
    expect(server.world.entityCount()).toBe(totalEntities + connections.length);

    // Move the sparsest session's player into the dense cluster.
    const sparseKey = `aoi-${sparseIndex}`;
    const sparseEntity = server.world.findByOwnerKey(sparseKey);
    expect(sparseEntity).toBeDefined();
    server.world.updateTransform(sparseEntity!, { x: 602, y: 602, space: "default" });
    server.step();
    expect(server.tick).toBe(6);

    const sparseConn = connections[sparseIndex]!;
    const statesAfter = sparseConn.messagesOfType("state");
    expect(statesAfter).toHaveLength(2);
    const delta = statesAfter[1]!;
    expect(delta.full).toBeUndefined();
    const deltaUpsert = delta.upsert as Record<string, unknown>;
    const deltaCount = Object.keys(deltaUpsert).length;
    expect(deltaCount).toBeGreaterThan(sparseCount);
    expect(deltaCount).toBeGreaterThanOrEqual(120);
    const denseKinds = Object.values(deltaUpsert).map((entity) => (entity as JsonObject).kind);
    expect(denseKinds.filter((kind) => kind === "cluster").length).toBe(120);
  });
});

// ---------------------------------------------------------------------------
// C. Protocol fuzz / malformed frames / command flood
// ---------------------------------------------------------------------------

const FUZZ_RAW_CHARS = [
  "a",
  "Z",
  "0",
  " ",
  '"',
  "'",
  "{",
  "}",
  "[",
  "]",
  ":",
  ",",
  "\\",
  "/",
  "n",
  "u",
  "e",
  "-",
  "é",
  "😀",
  "\n",
  "\t",
  "\r",
  "\u0000",
  "\u001f",
  "\u2028",
  "\uD800",
  "_",
  "type",
  "hello",
];

const FUZZ_OBJECT_KEYS = [
  "type",
  "protocol",
  "participantKey",
  "token",
  "name",
  "payload",
  "requestId",
  "t",
  "extra",
  "__proto__",
  "constructor",
  "0",
];

function randomString(rng: () => number, maxLength = 12): string {
  const length = Math.floor(rng() * (maxLength + 1));
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += FUZZ_RAW_CHARS[Math.floor(rng() * FUZZ_RAW_CHARS.length)]!;
  }
  return out;
}

function randomJsonValue(rng: () => number, depth: number): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.35) {
    const pick = rng();
    if (pick < 0.2) return null;
    if (pick < 0.4) return rng() < 0.5;
    if (pick < 0.65) return Math.round((rng() * 2000 - 1000) * 100) / 100;
    return randomString(rng, 16);
  }
  if (roll < 0.7) {
    const length = Math.floor(rng() * 4);
    return Array.from({ length }, () => randomJsonValue(rng, depth - 1));
  }
  const object: Record<string, unknown> = {};
  const count = Math.floor(rng() * 4);
  for (let i = 0; i < count; i += 1) {
    const key = FUZZ_OBJECT_KEYS[Math.floor(rng() * FUZZ_OBJECT_KEYS.length)]!;
    Object.defineProperty(object, key, {
      value: randomJsonValue(rng, depth - 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return object;
}

function buildParseFuzzInputs(): string[] {
  const rng = mulberry32(0x1234abcd);
  const inputs: string[] = [];
  const pushRaw = (raw: string): void => {
    inputs.push(raw);
  };
  const pushJson = (value: unknown): void => {
    inputs.push(JSON.stringify(value));
  };

  pushRaw("");
  pushRaw(" ");
  pushRaw("\n\t\r");
  pushRaw("null");
  pushRaw("true");
  pushRaw("false");
  pushRaw("0");
  pushRaw("-1");
  pushRaw("1.5");
  pushRaw("1e999");
  pushRaw("\"hello\"");
  pushRaw("[]");
  pushRaw("[1,2,3]");
  pushRaw("{}");
  pushRaw("{");
  pushRaw("}");
  pushRaw("[");
  pushRaw("{\"type\":");
  pushRaw("{\"type\":\"hello\",}");
  pushRaw("not json at all");
  pushRaw("\u0000\u0001\u0002");
  pushRaw("💥💥💥");
  pushRaw("\uD800");

  pushJson({ type: "hello", protocol: PROTOCOL_VERSION });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "" });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "a".repeat(129) });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "k".repeat(5000) });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bad\u0000key" });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bad\nkey" });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, token: "" });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, token: "t".repeat(513) });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, token: "t".repeat(5000) });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, token: "ok\nno" });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, extra: true });
  pushJson({ type: "hello", protocol: "2" });
  pushJson({ type: "hello", protocol: 2.5 });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: 42 });
  pushJson({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "ok\uD800" });

  pushJson({ type: "command", name: "move", payload: { dx: 1, dy: 0 } });
  pushJson({ type: "command", name: "move", payload: null, requestId: "r1" });
  pushJson({ type: "command", name: "", payload: {} });
  pushJson({ type: "command", name: "n".repeat(65) });
  pushJson({ type: "command", name: "n".repeat(5000) });
  pushJson({ type: "command", name: "move", requestId: "" });
  pushJson({ type: "command", name: "move", requestId: "r".repeat(65) });
  pushJson({ type: "command", name: "move", requestId: "r".repeat(5000) });
  pushJson({ type: "command", name: "move", requestId: "bad\u0001id" });
  pushJson({ type: "command", name: "move", extra: 1 });
  pushJson({ type: "command", name: "move", payload: "__proto__", requestId: "__proto__" });

  pushJson({ type: "ping" });
  pushJson({ type: "ping", t: 12.5 });
  pushJson({ type: "ping", t: null });
  pushJson({ type: "ping", t: "12" });
  pushJson({ type: "ping", t: 1e999 });
  pushJson({ type: "ping", extra: 1 });

  pushJson({ type: "unknown" });
  pushJson({ type: "HELLO", protocol: PROTOCOL_VERSION });
  pushJson({ type: 42 });
  pushRaw("{\"type\":\"command\",\"name\":\"move\",\"payload\":[[[[[[[[[[1]]]]]]]]]]}");

  let nested: unknown = { leaf: true };
  for (let i = 0; i < 30; i += 1) nested = { child: nested };
  pushJson({ type: "command", name: "move", payload: nested, requestId: "deep-1" });

  while (inputs.length < 300) {
    const mode = rng();
    if (mode < 0.35) {
      let raw = "";
      const length = Math.floor(rng() * 48);
      for (let i = 0; i < length; i += 1) {
        raw += FUZZ_RAW_CHARS[Math.floor(rng() * FUZZ_RAW_CHARS.length)]!;
      }
      pushRaw(raw);
    } else if (mode < 0.75) {
      pushJson(randomJsonValue(rng, 2));
    } else {
      const templateRoll = rng();
      const base: Record<string, unknown> =
        templateRoll < 0.34
          ? { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" }
          : templateRoll < 0.67
            ? { type: "command", name: "move", payload: { dx: 1, dy: 0 }, requestId: "req-1" }
            : { type: "ping", t: 12.5 };
      const mutations = Math.floor(rng() * 3) + 1;
      for (let m = 0; m < mutations; m += 1) {
        const field = FUZZ_OBJECT_KEYS[Math.floor(rng() * FUZZ_OBJECT_KEYS.length)]!;
        if (rng() < 0.2) {
          delete base[field];
        } else if (field === "protocol" && rng() < 0.4) {
          base[field] = PROTOCOL_VERSION + 1;
        } else {
          Object.defineProperty(base, field, {
            value: randomJsonValue(rng, 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      pushJson(base);
    }
  }
  return inputs;
}

function checkParsedShape(value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("ok value is not a plain object");
  }
  const record = value as Record<string, unknown>;
  switch (record.type) {
    case "hello": {
      if (typeof record.protocol !== "number" || !Number.isInteger(record.protocol)) {
        throw new Error("hello.protocol must be an integer");
      }
      if (
        record.participantKey !== undefined &&
        (typeof record.participantKey !== "string" ||
          record.participantKey.length < 1 ||
          record.participantKey.length > 128)
      ) {
        throw new Error("hello.participantKey invalid");
      }
      if (
        record.token !== undefined &&
        (typeof record.token !== "string" || record.token.length < 1 || record.token.length > 512)
      ) {
        throw new Error("hello.token invalid");
      }
      return;
    }
    case "command": {
      if (
        typeof record.name !== "string" ||
        record.name.length < 1 ||
        record.name.length > 64
      ) {
        throw new Error("command.name invalid");
      }
      if (
        record.requestId !== undefined &&
        (typeof record.requestId !== "string" ||
          record.requestId.length < 1 ||
          record.requestId.length > 64)
      ) {
        throw new Error("command.requestId invalid");
      }
      return;
    }
    case "ping": {
      if (
        record.t !== undefined &&
        (typeof record.t !== "number" || !Number.isFinite(record.t))
      ) {
        throw new Error("ping.t invalid");
      }
      return;
    }
    default:
      throw new Error(`unexpected message type ${String(record.type)}`);
  }
}

describe("stability: protocol fuzz and command flood", () => {
  it("parseClientMessage never throws across 300+ fuzz inputs and keeps valid shapes", () => {
    const inputs = buildParseFuzzInputs();
    expect(inputs.length).toBeGreaterThanOrEqual(300);

    let okCount = 0;
    let errorCount = 0;
    const failures: string[] = [];

    for (let i = 0; i < inputs.length; i += 1) {
      const raw = inputs[i]!;
      let result: ReturnType<typeof parseClientMessage>;
      try {
        result = parseClientMessage(raw);
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        failures.push(`input #${i} threw ${detail}`);
        continue;
      }
      if (result.ok) {
        okCount += 1;
        try {
          checkParsedShape(result.value);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          failures.push(
            `input #${i} ok shape invalid (${detail}) raw=${JSON.stringify(raw).slice(0, 80)}`,
          );
        }
      } else {
        errorCount += 1;
        if (typeof result.error !== "string" || result.error.length === 0) {
          failures.push(`input #${i} returned empty error`);
        }
      }
    }

    expect(failures).toEqual([]);
    expect(okCount).toBeGreaterThan(10);
    expect(errorCount).toBeGreaterThan(100);
  });

  it("handleRawMessage survives 100+ malformed frames without corrupting a live session", () => {
    const server = new WorldServer({
      game: demoGame,
      worldId: "fuzz",
      tickRate: 20,
      logger: silentLogger(),
    });
    const survivor = new FakeConnection("survivor");
    const survivorWelcome = attachAndHello(server, survivor, "fuzz-survivor");
    expect(survivorWelcome.type).toBe("welcome");
    const survivorEntityId = survivorWelcome.entityId as number;

    interface MalformedCase {
      label: string;
      raw: unknown;
      expectType: "error" | "reject";
      expectCode?: string;
      expectReason?: string;
      expectCloseCode?: number;
    }

    const cases: MalformedCase[] = [];
    const rawInvalid = [
      "",
      "   ",
      "{",
      "not json",
      "{\"type\":\"hello\",}",
      "[]",
      "null",
      "42",
      "\"hello\"",
      "{\"type\":\"nope\"}",
      "\u0000\u0001\u0002",
      "💥 garbage",
      "\uD800",
    ];
    for (const raw of rawInvalid) {
      cases.push({
        label: `invalid-json:${JSON.stringify(raw).slice(0, 24)}`,
        raw,
        expectType: "error",
        expectCode: "invalid_message",
      });
    }
    const nonStrings: Array<[string, unknown]> = [
      ["buffer", Buffer.from([0, 1, 255])],
      ["uint8", new Uint8Array([1, 2, 3])],
      ["null", null],
      ["undefined", undefined],
      ["number", 123],
      ["object", { type: "hello", protocol: PROTOCOL_VERSION }],
    ];
    for (const [label, raw] of nonStrings) {
      cases.push({
        label: `non-string:${label}`,
        raw,
        expectType: "error",
        expectCode: "invalid_message",
      });
    }
    cases.push({
      label: "oversized-raw",
      raw: "x".repeat(70_000),
      expectType: "error",
      expectCode: "message_too_large",
      expectCloseCode: 1009,
    });
    cases.push({
      label: "oversized-json",
      raw: JSON.stringify({ type: "ping", t: 1, pad: "y".repeat(70_000) }),
      expectType: "error",
      expectCode: "message_too_large",
      expectCloseCode: 1009,
    });
    cases.push({
      label: "command-before-hello",
      raw: JSON.stringify({ type: "command", name: "move", payload: { dx: 1, dy: 0 } }),
      expectType: "error",
      expectCode: "not_joined",
    });
    cases.push({
      label: "hello-wrong-protocol",
      raw: JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION + 1, participantKey: "x" }),
      expectType: "reject",
      expectReason: "protocol_mismatch",
    });
    cases.push({
      label: "hello-wrong-protocol-type",
      raw: JSON.stringify({ type: "hello", protocol: "2" }),
      expectType: "error",
      expectCode: "invalid_message",
    });
    cases.push({
      label: "hello-control-key",
      raw: JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bad\u0000" }),
      expectType: "error",
      expectCode: "invalid_message",
    });
    cases.push({
      label: "hello-duplicate-online-key",
      raw: JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        participantKey: "fuzz-survivor",
      }),
      expectType: "reject",
      expectReason: "participant_online",
    });

    const fuzzInputs = buildParseFuzzInputs();
    let addedRandom = 0;
    for (const raw of fuzzInputs) {
      if (addedRandom >= 75) break;
      if (Buffer.byteLength(raw, "utf8") > 60_000) continue;
      if (parseClientMessage(raw).ok) continue;
      cases.push({
        label: `random-invalid:${addedRandom}`,
        raw,
        expectType: "error",
        expectCode: "invalid_message",
      });
      addedRandom += 1;
    }
    expect(cases.length).toBeGreaterThanOrEqual(100);

    let checked = 0;
    for (const testCase of cases) {
      const conn = new FakeConnection(`bad-${checked}`);
      server.attachConnection(conn);
      const connectionsBefore = server.connectionCount;
      expect(
        () => server.handleRawMessage(conn, testCase.raw as string),
        testCase.label,
      ).not.toThrow();
      const messages = conn.parsed();
      expect(messages.length, `${testCase.label} response count`).toBeGreaterThanOrEqual(1);
      const last = messages[messages.length - 1]!;
      expect(last.type, testCase.label).toBe(testCase.expectType);
      if (testCase.expectType === "error") {
        expect(typeof last.code, testCase.label).toBe("string");
        if (testCase.expectCode !== undefined) {
          expect(last.code, testCase.label).toBe(testCase.expectCode);
        }
        expect(typeof last.message, testCase.label).toBe("string");
      } else {
        expect(typeof last.reason, testCase.label).toBe("string");
        if (testCase.expectReason !== undefined) {
          expect(last.reason, testCase.label).toBe(testCase.expectReason);
        }
      }
      expect(conn.closed, testCase.label).toBe(true);
      if (testCase.expectCloseCode !== undefined) {
        expect(conn.closeCode, testCase.label).toBe(testCase.expectCloseCode);
      }
      server.detachConnection(conn);
      expect(server.connectionCount, testCase.label).toBe(connectionsBefore - 1);
      expect(server.listSessions().length, testCase.label).toBe(1);
      checked += 1;
    }
    expect(checked).toBe(cases.length);

    // ping before hello is explicitly allowed and does not join or close.
    const earlyPing = new FakeConnection("early-ping");
    server.attachConnection(earlyPing);
    server.handleRawMessage(earlyPing, JSON.stringify({ type: "ping", t: 7 }));
    expect(earlyPing.last()).toMatchObject({ type: "pong", t: 7 });
    expect(earlyPing.closed).toBe(false);
    expect(server.listSessions()).toHaveLength(1);
    server.detachConnection(earlyPing);

    // A live session tolerates repeated hello and unknown commands without closing.
    expect(survivor.closed).toBe(false);
    server.handleRawMessage(
      survivor,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "fuzz-survivor" }),
    );
    expect(survivor.last()).toMatchObject({ type: "error", code: "already_joined" });
    expect(survivor.closed).toBe(false);
    server.handleRawMessage(
      survivor,
      JSON.stringify({ type: "command", name: "does-not-exist", requestId: "unk-1" }),
    );
    expect(survivor.closed).toBe(false);
    server.step();
    expect(server.tick).toBe(1);
    expect(
      survivor
        .messagesOfType("commandResult")
        .find((message) => message.requestId === "unk-1"),
    ).toMatchObject({ ok: false, error: "unknown_command", tick: 1 });
    expect(survivor.closed).toBe(false);

    // A malformed frame on another joined session closes only that session.
    const victim = new FakeConnection("victim");
    const victimWelcome = attachAndHello(server, victim, "fuzz-victim");
    expect(victimWelcome.type).toBe("welcome");
    const victimEntityId = victimWelcome.entityId as number;
    const entityCountAfterJoins = server.world.entityCount();
    expect(server.listSessions()).toHaveLength(2);
    server.handleRawMessage(victim, "{broken");
    expect(victim.last()).toMatchObject({ type: "error", code: "invalid_message" });
    expect(victim.closed).toBe(true);
    server.detachConnection(victim);
    expect(server.listSessions()).toHaveLength(1);
    expect(server.connectionCount).toBe(1);
    expect(server.world.hasEntity(victimEntityId)).toBe(true);

    // The surviving session still works after all the fuzzing.
    expect(server.world.hasEntity(survivorEntityId)).toBe(true);
    expect(server.world.getOwnerKey(survivorEntityId)).toBe("fuzz-survivor");
    server.handleRawMessage(survivor, JSON.stringify({ type: "ping", t: 1234 }));
    expect(survivor.last()).toMatchObject({ type: "pong", t: 1234, tick: 1 });
    server.handleRawMessage(
      survivor,
      JSON.stringify({
        type: "command",
        name: "move",
        payload: { dx: 1, dy: 0 },
        requestId: "ok-1",
      }),
    );
    server.step();
    const okResult = survivor
      .messagesOfType("commandResult")
      .find((message) => message.requestId === "ok-1");
    expect(okResult).toMatchObject({ ok: true, name: "move", tick: 2 });
    expect(survivor.closed).toBe(false);
    expect(server.tick).toBe(2);
    expect(server.world.entityCount()).toBe(entityCountAfterJoins);
    const survivorStates = survivor.messagesOfType("state");
    expect(survivorStates.length).toBeGreaterThanOrEqual(1);
    for (const message of survivor.parsed()) {
      expect(typeof (message as ServerMessage).type).toBe("string");
    }
  });

  it("rate limits command floods per participant without starving other sessions", () => {
    const LIMIT = 8;
    const TOTAL = 20;
    const server = new WorldServer({
      game: demoGame,
      worldId: "flood",
      tickRate: 20,
      maxCommandsPerTick: LIMIT,
      logger: silentLogger(),
    });

    const flooder = new FakeConnection("flooder");
    const flooderWelcome = attachAndHello(server, flooder, "flooder");
    const flooderEntityId = flooderWelcome.entityId as number;
    const other = new FakeConnection("other");
    const otherWelcome = attachAndHello(server, other, "other");
    expect(otherWelcome.type).toBe("welcome");

    for (let i = 0; i < TOTAL; i += 1) {
      const message: Record<string, unknown> = {
        type: "command",
        name: "move",
        payload: { dx: 0, dy: (i + 1) / TOTAL },
      };
      if (i % 2 === 0) message.requestId = `flood-${i}`;
      server.handleRawMessage(flooder, JSON.stringify(message));
    }
    server.handleRawMessage(
      other,
      JSON.stringify({
        type: "command",
        name: "move",
        payload: { dx: 1, dy: 0 },
        requestId: "other-1",
      }),
    );

    server.step();
    expect(server.tick).toBe(1);

    const results = flooder.messagesOfType("commandResult");
    const byRequestId = new Map(results.map((result) => [result.requestId as string, result]));
    for (let i = 0; i < TOTAL; i += 2) {
      const result = byRequestId.get(`flood-${i}`);
      expect(result, `result for flood-${i}`).toBeDefined();
      expect(result!.name).toBe("move");
      if (i < LIMIT) {
        expect(result!.ok).toBe(true);
        expect(result!.error).toBeUndefined();
      } else {
        expect(result!.ok).toBe(false);
        expect(result!.error).toBe("rate_limited");
      }
    }
    expect(byRequestId.size).toBe(TOTAL / 2);
    expect(results.filter((result) => result.ok === true)).toHaveLength(4);

    // Only the first LIMIT commands were dispatched; command index 7 wins.
    expect(server.world.getComponent(flooderEntityId, DemoIntent)).toEqual({
      dx: 0,
      dy: 8 / TOTAL,
    });

    const otherResults = other.messagesOfType("commandResult");
    expect(otherResults).toHaveLength(1);
    expect(otherResults[0]).toMatchObject({ requestId: "other-1", ok: true, tick: 1 });

    // The per-tick budget resets on the next tick.
    server.handleRawMessage(
      flooder,
      JSON.stringify({
        type: "command",
        name: "move",
        payload: { dx: 1, dy: 0 },
        requestId: "after-reset",
      }),
    );
    server.step();
    expect(server.tick).toBe(2);
    const afterReset = flooder
      .messagesOfType("commandResult")
      .find((result) => result.requestId === "after-reset");
    expect(afterReset).toMatchObject({ ok: true, tick: 2 });
    expect(flooder.parsed().length).toBeGreaterThan(0);
    expect(other.parsed().length).toBeGreaterThan(0);
    expect(server.listSessions()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// D. Snapshot validation fuzz + file-store corrupt/backup behavior
// ---------------------------------------------------------------------------

const SnapshotPos = defineComponent<{ x: number; y: number }>("StabilityPos", {
  replicated: true,
});
const SnapshotTag = defineComponent<string>("StabilityTag", { replicated: "owner" });

function makeValidSnapshot(worldId: string, tick: number): WorldSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId,
    gameId: "stability-recovery",
    tick,
    nextEntityId: 3,
    savedAt: 1_700_000_000_000 + tick,
    entities: [
      {
        id: 1,
        kind: "global",
        components: { RecoveryCounter: { n: tick } },
      },
      {
        id: 2,
        kind: "player",
        ownerKey: "alice",
        transform: { x: tick, y: tick, space: "default" },
        components: {},
      },
    ],
    gameState: { tick, label: "stable" },
  };
}

describe("stability: snapshot validation and recovery", () => {
  it("validateSnapshot only returns snapshots or throws SnapshotValidationError on fuzz inputs", () => {
    const world = new World();
    world.registerComponentType(SnapshotPos);
    world.registerComponentType(SnapshotTag);
    world.createEntity("global", { components: [[SnapshotTag, "global-tag"]] });
    world.createEntity("player", {
      ownerKey: "alice",
      transform: { x: 1.5, y: -2.5, space: "overworld" },
      components: [
        [SnapshotPos, { x: 1.5, y: -2.5 }],
        [SnapshotTag, "alice-tag"],
      ],
    });
    world.advanceTick();
    world.advanceTick();
    const validSnapshot = serializeWorld(world, {
      worldId: "fuzz-world",
      gameId: "fuzz-game",
      gameState: { wave: 2, nested: { a: [1, 2, 3] } },
      now: 1_700_000_000_000,
    });

    const validatedOriginal = validateSnapshot(cloneJson(validSnapshot));
    expect(validatedOriginal).toEqual(validSnapshot);

    interface Candidate {
      label: string;
      value: unknown;
      options?: { worldId?: string; gameId?: string };
    }
    const candidates: Candidate[] = [];
    const raw = (): Record<string, any> => cloneJson(validSnapshot) as Record<string, any>;
    const push = (
      label: string,
      value: unknown,
      options?: { worldId?: string; gameId?: string },
    ): void => {
      candidates.push({ label, value, ...(options !== undefined ? { options } : {}) });
    };

    push("valid-original", raw());
    push("options-match", raw(), { worldId: "fuzz-world", gameId: "fuzz-game" });
    push("options-world-mismatch", raw(), { worldId: "other-world" });
    push("options-game-mismatch", raw(), { gameId: "other-game" });

    const topLevelValues: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      1,
      -1,
      "snapshot",
      [],
      [validSnapshot],
      () => 1,
    ];
    for (let i = 0; i < topLevelValues.length; i += 1) {
      push(`top-level-${i}`, topLevelValues[i]);
    }

    const fields = [
      "format",
      "version",
      "worldId",
      "gameId",
      "tick",
      "nextEntityId",
      "savedAt",
      "entities",
    ];
    for (const field of fields) {
      const draft = raw();
      delete draft[field];
      push(`missing-${field}`, draft);
    }

    const badFieldValues: Record<string, unknown[]> = {
      format: ["wrong", null, 1, {}],
      version: [0, 2, "1", null],
      worldId: ["", 5, null, {}],
      gameId: ["", null, []],
      tick: [-1, 1.5, "0", null, Number.NaN],
      nextEntityId: [0, 1.5, "3", null, 1],
      savedAt: ["now", null, Number.POSITIVE_INFINITY, Number.NaN],
      entities: [null, {}, "x", 42],
    };
    for (const [field, values] of Object.entries(badFieldValues)) {
      for (let i = 0; i < values.length; i += 1) {
        const draft = raw();
        draft[field] = values[i];
        push(`bad-${field}-${i}`, draft);
      }
    }

    const extra = raw();
    extra.extra = { nested: true };
    push("extra-top-level-field", extra);

    const mutations: Array<[string, () => unknown]> = [
      [
        "entity-id-zero",
        () => {
          const d = raw();
          d.entities[0].id = 0;
          return d;
        },
      ],
      [
        "entity-id-negative",
        () => {
          const d = raw();
          d.entities[0].id = -3;
          return d;
        },
      ],
      [
        "entity-id-float",
        () => {
          const d = raw();
          d.entities[0].id = 1.5;
          return d;
        },
      ],
      [
        "entity-id-string",
        () => {
          const d = raw();
          d.entities[1].id = "2";
          return d;
        },
      ],
      [
        "entity-id-duplicate",
        () => {
          const d = raw();
          d.entities[1].id = d.entities[0].id;
          return d;
        },
      ],
      [
        "entity-id-equals-next",
        () => {
          const d = raw();
          d.entities[1].id = d.nextEntityId;
          return d;
        },
      ],
      [
        "entity-null",
        () => {
          const d = raw();
          d.entities = [null];
          return d;
        },
      ],
      [
        "entity-array",
        () => {
          const d = raw();
          d.entities = [[]];
          return d;
        },
      ],
      [
        "entity-empty-kind",
        () => {
          const d = raw();
          d.entities[0].kind = "";
          return d;
        },
      ],
      [
        "owner-empty",
        () => {
          const d = raw();
          d.entities[0].ownerKey = "";
          return d;
        },
      ],
      [
        "owner-duplicate",
        () => {
          const d = raw();
          d.entities[1].ownerKey = d.entities[0].ownerKey;
          return d;
        },
      ],
      [
        "owner-number",
        () => {
          const d = raw();
          d.entities[0].ownerKey = 7;
          return d;
        },
      ],
      [
        "transform-null",
        () => {
          const d = raw();
          d.entities[1].transform = null;
          return d;
        },
      ],
      [
        "transform-array",
        () => {
          const d = raw();
          d.entities[1].transform = [1, 2, "default"];
          return d;
        },
      ],
      [
        "transform-x-string",
        () => {
          const d = raw();
          d.entities[1].transform = { x: "1", y: 2, space: "default" };
          return d;
        },
      ],
      [
        "transform-x-nan",
        () => {
          const d = raw();
          d.entities[1].transform = { x: Number.NaN, y: 2, space: "default" };
          return d;
        },
      ],
      [
        "transform-x-infinity",
        () => {
          const d = raw();
          d.entities[1].transform = { x: Number.POSITIVE_INFINITY, y: 2, space: "default" };
          return d;
        },
      ],
      [
        "transform-empty-space",
        () => {
          const d = raw();
          d.entities[1].transform = { x: 1, y: 2, space: "" };
          return d;
        },
      ],
      [
        "transform-missing-space",
        () => {
          const d = raw();
          d.entities[1].transform = { x: 1, y: 2 };
          return d;
        },
      ],
      [
        "components-null",
        () => {
          const d = raw();
          d.entities[0].components = null;
          return d;
        },
      ],
      [
        "components-array",
        () => {
          const d = raw();
          d.entities[0].components = [];
          return d;
        },
      ],
      [
        "components-missing",
        () => {
          const d = raw();
          delete d.entities[0].components;
          return d;
        },
      ],
      [
        "component-empty-name",
        () => {
          const d = raw();
          d.entities[0].components = { "": 1 };
          return d;
        },
      ],
      [
        "component-undefined",
        () => {
          const d = raw();
          d.entities[0].components = { StabilityTag: undefined };
          return d;
        },
      ],
      [
        "component-function",
        () => {
          const d = raw();
          d.entities[0].components = { StabilityTag: () => 1 };
          return d;
        },
      ],
      [
        "component-bigint",
        () => {
          const d = raw();
          d.entities[0].components = { StabilityTag: BigInt(10) };
          return d;
        },
      ],
      [
        "component-circular",
        () => {
          const d = raw();
          const circular: Record<string, unknown> = {};
          circular.self = circular;
          d.entities[0].components = { StabilityTag: circular };
          return d;
        },
      ],
      [
        "gameState-deep-valid",
        () => {
          const d = raw();
          let deep: unknown = { leaf: true };
          for (let i = 0; i < 20; i += 1) deep = { n: deep };
          d.gameState = deep;
          return d;
        },
      ],
      [
        "gameState-undefined",
        () => {
          const d = raw();
          d.gameState = undefined;
          return d;
        },
      ],
      [
        "gameState-array-with-nulls",
        () => {
          const d = raw();
          d.gameState = [null, { a: null }, [1, "x"]];
          return d;
        },
      ],
    ];
    for (const [label, build] of mutations) {
      push(label, build());
    }

    const protoPolluted = JSON.parse(
      `{"__proto__":{"polluted":true},"format":"persistent-world-snapshot","version":${SNAPSHOT_VERSION},"worldId":"fuzz-world","gameId":"fuzz-game","tick":2,"nextEntityId":3,"savedAt":1700000000000,"entities":[{"id":1,"kind":"global","components":{"__proto__":{"polluted":true},"StabilityTag":"x"}}],"gameState":{"__proto__":{"polluted":true}}}`,
    ) as unknown;
    push("proto-pollution-keys", protoPolluted);

    const rng = mulberry32(0xc0ffee);
    while (candidates.length < 260) {
      const label = `random-${candidates.length}`;
      const mode = rng();
      if (mode < 0.35) {
        push(label, randomJsonValue(rng, 2));
      } else if (mode < 0.7) {
        const draft = raw();
        const fieldNames = [
          "format",
          "version",
          "worldId",
          "gameId",
          "tick",
          "nextEntityId",
          "savedAt",
          "entities",
          "gameState",
          "extra",
          "__proto__",
        ];
        const field = fieldNames[Math.floor(rng() * fieldNames.length)]!;
        Object.defineProperty(draft, field, {
          value: randomJsonValue(rng, 2),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        push(label, draft);
      } else {
        const draft = raw();
        const entities = draft.entities as Array<Record<string, unknown>>;
        const index = Math.floor(rng() * entities.length);
        const entity = entities[index]!;
        const fieldNames = ["id", "kind", "ownerKey", "transform", "components", "extra"];
        const field = fieldNames[Math.floor(rng() * fieldNames.length)]!;
        entity[field] = randomJsonValue(rng, 2);
        if (rng() < 0.3 && entities.length > 1) {
          entities.push(cloneJson(entities[0]!));
        }
        push(label, draft);
      }
    }
    expect(candidates.length).toBeGreaterThanOrEqual(250);

    let successCount = 0;
    let validationErrorCount = 0;
    const unexpected: string[] = [];
    for (const candidate of candidates) {
      try {
        const result = validateSnapshot(candidate.value, candidate.options);
        successCount += 1;
        if (
          result === null ||
          typeof result !== "object" ||
          result.format !== SNAPSHOT_FORMAT ||
          result.version !== SNAPSHOT_VERSION ||
          !Array.isArray(result.entities)
        ) {
          unexpected.push(`${candidate.label}: returned a malformed snapshot`);
        }
      } catch (error) {
        if (error instanceof SnapshotValidationError) {
          validationErrorCount += 1;
        } else {
          const detail =
            error instanceof Error ? `${error.name}: ${error.message}` : String(error);
          unexpected.push(`${candidate.label}: threw ${detail}`);
        }
      }
    }

    expect(unexpected).toEqual([]);
    expect(validationErrorCount).toBeGreaterThan(100);
    expect(successCount).toBeGreaterThan(0);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
  });

  it("fails fast on a corrupt file-store primary and recovers only via the backup", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 1 });
    const v1 = makeValidSnapshot("backup-world", 1);
    const v2 = makeValidSnapshot("backup-world", 2);

    await store.save(v1);
    await store.save(v2);
    expect(await store.load("backup-world")).toEqual(v2);

    const primaryPath = join(dir, "backup-world.json");
    const backupPath = join(dir, "backup-world.json.bak.1");
    expect(await decodeSnapshotStorage(await readFile(backupPath, "utf8"))).toEqual(v1);

    const garbage = Buffer.from([0x00, 0xff, 0x7b, 0x22, 0x62, 0x61, 0x64, 0x0a]);
    await writeFile(primaryPath, garbage);

    let thrown: unknown;
    try {
      await store.load("backup-world");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SnapshotValidationError);
    expect(thrown instanceof Error ? thrown.message : "").toMatch(/corrupt snapshot JSON/);
    // The corrupt primary stays untouched: no silent fallback or auto-overwrite.
    expect(await readFile(primaryPath)).toEqual(garbage);
    expect(await decodeSnapshotStorage(await readFile(backupPath, "utf8"))).toEqual(v1);

    // Manually promoting the backup restores service.
    await copyFile(backupPath, primaryPath);
    expect(await store.load("backup-world")).toEqual(v1);
  });
});

// ---------------------------------------------------------------------------
// E. Crash/restart recovery with WorldHost + FileWorldStore backups
// ---------------------------------------------------------------------------

const RecoveryCounter = defineComponent<{ n: number }>("RecoveryCounter", { replicated: true });

interface RecoveryLog {
  onCreate: number;
  restoreState: unknown[];
}

function makeRecoveryGame(log: RecoveryLog): GameDefinition {
  return defineGame({
    id: "stability-recovery",
    components: [RecoveryCounter],
    systems: [
      (ctx) => {
        const global = ctx.world
          .query(RecoveryCounter)
          .find((eid) => ctx.world.getKind(eid) === "global");
        if (global !== undefined) {
          ctx.world.setComponent(global, RecoveryCounter, { n: ctx.tick });
        }
      },
    ],
    onCreate(world: World): void {
      log.onCreate += 1;
      world.createEntity("global", { components: [[RecoveryCounter, { n: 0 }]] });
    },
    onJoin(ctx, session: SessionInfo): void {
      if (session.entityId !== null) return;
      const eid = ctx.world.createEntity("player", {
        transform: { x: 1, y: 2, space: "default" },
        components: [[RecoveryCounter, { n: 100 }]],
      });
      ctx.bindEntity(session.sessionId, eid);
    },
    saveState(world: World): unknown {
      return { label: "stable", tick: world.tick };
    },
    restoreState(_world: World, state: unknown): void {
      log.restoreState.push(state);
    },
  });
}

describe("stability: host crash/restart recovery", () => {
  it("refuses a corrupt primary, leaves it intact, and resumes from a promoted backup", async () => {
    const dir = await makeTempDir();
    const store = new FileWorldStore(dir, { backups: 1 });
    const log1: RecoveryLog = { onCreate: 0, restoreState: [] };
    const host1 = await WorldHost.create({
      server: {
        game: makeRecoveryGame(log1),
        worldId: "recovery",
        tickRate: 20,
        logger: silentLogger(),
      },
      store,
      saveIntervalTicks: 0,
      saveOnStop: false,
      logger: silentLogger(),
    });
    expect(log1.onCreate).toBe(1);
    expect(log1.restoreState).toEqual([]);

    const alice = new FakeConnection("alice-1");
    const welcome1 = attachAndHello(host1.server, alice, "alice");
    expect(welcome1.type).toBe("welcome");
    const aliceEntityId = welcome1.entityId as number;
    expect(typeof aliceEntityId).toBe("number");

    for (let i = 0; i < 3; i += 1) host1.step();
    expect(host1.tick).toBe(3);
    host1.server.world.updateTransform(aliceEntityId, { x: 11, y: 22, space: "default" });
    await host1.saveNow();
    expect(host1.saves).toBe(1);

    for (let i = 0; i < 4; i += 1) host1.step();
    expect(host1.tick).toBe(7);
    host1.server.world.updateTransform(aliceEntityId, { x: 99, y: 88, space: "default" });
    await host1.saveNow();
    expect(host1.saves).toBe(2);

    const primaryPath = join(dir, "recovery.json");
    const backupPath = join(dir, "recovery.json.bak.1");
    const savedV2 = await decodeSnapshotStorage(await readFile(primaryPath, "utf8"));
    const savedV1 = await decodeSnapshotStorage(await readFile(backupPath, "utf8"));
    expect(savedV2.tick).toBe(7);
    expect(savedV1.tick).toBe(3);
    expect(savedV1.gameState).toEqual({ label: "stable", tick: 3 });

    // Corrupt the primary: startup must fail fast and never overwrite it.
    const garbage = "{ definitely-not-json";
    await writeFile(primaryPath, garbage, "utf8");
    const logFail: RecoveryLog = { onCreate: 0, restoreState: [] };
    await expect(
      WorldHost.create({
        server: {
          game: makeRecoveryGame(logFail),
          worldId: "recovery",
          tickRate: 20,
          logger: silentLogger(),
        },
        store,
        logger: silentLogger(),
      }),
    ).rejects.toBeInstanceOf(SnapshotValidationError);
    expect(logFail.onCreate).toBe(0);
    expect(logFail.restoreState).toEqual([]);
    expect(await readFile(primaryPath, "utf8")).toBe(garbage);
    expect(await decodeSnapshotStorage(await readFile(backupPath, "utf8"))).toEqual(savedV1);

    // Operator promotes the backup to primary; restart resumes tick/state/entities.
    await copyFile(backupPath, primaryPath);
    const log2: RecoveryLog = { onCreate: 0, restoreState: [] };
    const host2 = await WorldHost.create({
      server: {
        game: makeRecoveryGame(log2),
        worldId: "recovery",
        tickRate: 20,
        logger: silentLogger(),
      },
      store,
      saveIntervalTicks: 0,
      saveOnStop: false,
      logger: silentLogger(),
    });
    expect(log2.onCreate).toBe(0);
    expect(log2.restoreState).toEqual([{ label: "stable", tick: 3 }]);
    expect(host2.tick).toBe(3);
    expect(host2.saves).toBe(0);
    expect(host2.server.world.findByOwnerKey("alice")).toBe(aliceEntityId);
    expect(host2.server.world.getTransform(aliceEntityId)).toEqual({
      x: 11,
      y: 22,
      space: "default",
    });
    expect(host2.server.world.getComponent(aliceEntityId, RecoveryCounter)).toEqual({ n: 100 });

    const alice2 = new FakeConnection("alice-2");
    const welcome2 = attachAndHello(host2.server, alice2, "alice");
    expect(welcome2.type).toBe("welcome");
    expect(welcome2.entityId).toBe(aliceEntityId);
    expect(host2.server.listSessions()).toHaveLength(1);
    expect(host2.server.listSessions()[0]!.entityId).toBe(aliceEntityId);

    host2.step();
    expect(host2.tick).toBe(4);
    const globalEntity = host2.server.world.findByKind("global")[0]!;
    expect(host2.server.world.getComponent(globalEntity, RecoveryCounter)).toEqual({ n: 4 });
    const states = alice2.messagesOfType("state");
    expect(states.length).toBeGreaterThanOrEqual(1);
    expect(states[0]!.full).toBe(true);
    expect(states[0]!.tick).toBe(4);

    await host1.stop();
    await host2.stop();
  });
});

// ---------------------------------------------------------------------------
// F. Multi-world stability
// ---------------------------------------------------------------------------

describe("stability: multi-world isolation", () => {
  it("resumes each managed world independently after save, stop and recreate", async () => {
    const alphaStore = new MemoryWorldStore();
    const betaStore = new MemoryWorldStore();
    const options = {
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame, tickRate: 20, logger: silentLogger() },
          store: alphaStore as WorldStore,
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: demoGame, tickRate: 25, logger: silentLogger() },
          store: betaStore as WorldStore,
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    };

    const manager1 = await WorldManager.create(options);
    const alphaHost = manager1.require("alpha");
    const betaHost = manager1.require("beta");

    const alphaConn = new FakeConnection("alpha-alice");
    const alphaWelcome = attachAndHello(alphaHost.server, alphaConn, "alice");
    const alphaAliceEntity = alphaWelcome.entityId as number;
    const betaConn = new FakeConnection("beta-bob");
    const betaWelcome = attachAndHello(betaHost.server, betaConn, "bob");
    const betaBobEntity = betaWelcome.entityId as number;

    const alphaOnlyEntity = alphaHost.server.world.createEntity("alpha-only", {
      transform: { x: 500, y: 500, space: "alpha-space" },
      components: [[Player, { color: "#ffffff" }]],
    });
    const alphaEntityCount = alphaHost.server.world.entityCount();
    const betaEntityCount = betaHost.server.world.entityCount();

    for (let i = 0; i < 3; i += 1) alphaHost.server.step();
    for (let i = 0; i < 5; i += 1) betaHost.server.step();

    expect(alphaHost.tick).toBe(3);
    expect(betaHost.tick).toBe(5);
    expect(alphaHost.server.world.hasEntity(alphaOnlyEntity)).toBe(true);
    expect(betaHost.server.world.hasEntity(alphaOnlyEntity)).toBe(false);
    expect(betaHost.server.world.findByKind("alpha-only")).toHaveLength(0);
    expect(alphaHost.server.world.findByOwnerKey("bob")).toBeUndefined();
    expect(betaHost.server.world.findByOwnerKey("alice")).toBeUndefined();

    await manager1.saveAll();
    expect(alphaStore.has("alpha")).toBe(true);
    expect(alphaStore.has("beta")).toBe(false);
    expect(betaStore.has("beta")).toBe(true);
    expect(betaStore.has("alpha")).toBe(false);
    expect(manager1.status().map((status) => status.worldId)).toEqual(["alpha", "beta"]);
    expect(manager1.status().map((status) => status.tick)).toEqual([3, 5]);
    expect(manager1.status().map((status) => status.saves)).toEqual([1, 1]);
    await manager1.stop();

    const manager2 = await WorldManager.create(options);
    const alpha2 = manager2.require("alpha");
    const beta2 = manager2.require("beta");

    expect(alpha2.tick).toBe(3);
    expect(beta2.tick).toBe(5);
    expect(alpha2.server.world.entityCount()).toBe(alphaEntityCount);
    expect(beta2.server.world.entityCount()).toBe(betaEntityCount);
    expect(alpha2.server.world.hasEntity(alphaOnlyEntity)).toBe(true);
    expect(beta2.server.world.hasEntity(alphaOnlyEntity)).toBe(false);
    expect(alpha2.server.world.findByOwnerKey("alice")).toBe(alphaAliceEntity);
    expect(beta2.server.world.findByOwnerKey("bob")).toBe(betaBobEntity);
    expect(alpha2.server.world.findByOwnerKey("bob")).toBeUndefined();
    expect(beta2.server.world.findByOwnerKey("alice")).toBeUndefined();

    const statuses = manager2.status();
    expect(statuses).toHaveLength(2);
    expect(statuses.map((status) => status.worldId)).toEqual(["alpha", "beta"]);
    expect(statuses.map((status) => status.tick)).toEqual([3, 5]);
    expect(statuses.map((status) => status.sessions)).toEqual([0, 0]);
    expect(statuses.map((status) => status.connections)).toEqual([0, 0]);
    expect(statuses.map((status) => status.running)).toEqual([false, false]);
    expect(statuses[0]!.entities).toBe(alphaEntityCount);
    expect(statuses[1]!.entities).toBe(betaEntityCount);

    const alphaConn2 = new FakeConnection("alpha-alice-2");
    const alphaWelcome2 = attachAndHello(alpha2.server, alphaConn2, "alice");
    expect(alphaWelcome2.entityId).toBe(alphaAliceEntity);
    expect(alpha2.server.world.entityCount()).toBe(alphaEntityCount);
    const betaConn2 = new FakeConnection("beta-bob-2");
    const betaWelcome2 = attachAndHello(beta2.server, betaConn2, "bob");
    expect(betaWelcome2.entityId).toBe(betaBobEntity);
    expect(beta2.server.world.entityCount()).toBe(betaEntityCount);

    // Stepping one restored world leaves the other untouched.
    alpha2.server.step();
    expect(alpha2.tick).toBe(4);
    expect(beta2.tick).toBe(5);

    await manager2.stop();
  });
});
