import { describe, expect, it, vi } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { World } from "../src/core/world.js";
import type { GameContext, GameDefinition, SessionInfo } from "../src/game/definition.js";
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  type WorldSnapshot,
} from "../src/persistence/types.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer, type WorldServerOptions } from "../src/server/world-server.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const PublicValue = defineComponent<number>("PublicValue", { replicated: true });
const Stats = defineComponent<{ hp: number }>("Stats", { replicated: true });
const OwnerValue = defineComponent<string>("OwnerValue", { replicated: "owner" });
const ServerOnly = defineComponent<{ note: string }>("ServerOnly");
const ALL_COMPONENTS = [PublicValue, Stats, OwnerValue, ServerOnly] as const;

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;
  failSend: Error | null = null;

  constructor(id = "conn-1") {
    this.id = id;
  }

  send(raw: string): void {
    if (this.failSend !== null) throw this.failSend;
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

  last(): JsonObject {
    const messages = this.parsed();
    const message = messages[messages.length - 1];
    if (message === undefined) throw new Error("expected at least one sent message");
    return message;
  }

  clear(): void {
    this.sent.length = 0;
  }
}

interface RecordedLog {
  message: string;
  fields?: Record<string, unknown>;
}

function recordingLogger(): {
  logger: Logger;
  errors: RecordedLog[];
  warns: RecordedLog[];
  debugs: RecordedLog[];
} {
  const errors: RecordedLog[] = [];
  const warns: RecordedLog[] = [];
  const debugs: RecordedLog[] = [];
  const logger: Logger = {
    debug: (message, fields) => {
      debugs.push({ message, fields });
    },
    info: () => {},
    warn: (message, fields) => {
      warns.push({ message, fields });
    },
    error: (message, fields) => {
      errors.push({ message, fields });
    },
  };
  return { logger, errors, warns, debugs };
}

function makeGame(overrides: Partial<GameDefinition> = {}): GameDefinition {
  return {
    id: "test-game",
    components: ALL_COMPONENTS,
    ...overrides,
  };
}

type ServerOverrides = Omit<Partial<WorldServerOptions>, "game" | "worldId"> & {
  worldId?: string;
};

function makeServer(game: GameDefinition = makeGame(), options: ServerOverrides = {}): WorldServer {
  const { worldId, logger, ...rest } = options;
  return new WorldServer({
    game,
    worldId: worldId ?? "world-1",
    logger: logger ?? silentLogger(),
    ...rest,
  });
}

function makeSnapshot(overrides: Partial<WorldSnapshot> = {}): WorldSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId: "world-1",
    gameId: "test-game",
    tick: 0,
    nextEntityId: 1,
    savedAt: 1_000,
    entities: [],
    ...overrides,
  };
}

function clientSend(server: WorldServer, conn: FakeConnection, message: unknown): void {
  server.handleRawMessage(conn, typeof message === "string" ? message : JSON.stringify(message));
}

function join(server: WorldServer, conn: FakeConnection, participantKey?: string): JsonObject {
  server.attachConnection(conn);
  clientSend(server, conn, {
    type: "hello",
    protocol: PROTOCOL_VERSION,
    ...(participantKey !== undefined ? { participantKey } : {}),
  });
  return conn.last();
}

function sendCommand(
  server: WorldServer,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
): void {
  clientSend(server, conn, {
    type: "command",
    name,
    ...(payload !== undefined ? { payload } : {}),
  });
}

function lastState(conn: FakeConnection): JsonObject {
  const states = conn.parsed().filter((message) => message.type === "state");
  const state = states[states.length - 1];
  if (state === undefined) throw new Error("expected a state message");
  return state;
}

function sortedUpsertIds(state: JsonObject): number[] {
  return Object.keys(state.upsert)
    .map(Number)
    .sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Constructor and snapshot lifecycle
// ---------------------------------------------------------------------------

describe("WorldServer constructor", () => {
  it("applies defaults and exposes live tick/time accessors", () => {
    const server = makeServer();
    expect(server.world).toBeInstanceOf(World);
    expect(server.game.id).toBe("test-game");
    expect(server.worldId).toBe("world-1");
    expect(server.tick).toBe(0);
    expect(server.tickRate).toBe(20);
    expect(server.dtMs).toBe(50);
    expect(server.connectionCount).toBe(0);
    expect(server.listSessions()).toEqual([]);

    server.world.advanceTick();
    expect(server.tick).toBe(1);

    const custom = makeServer(makeGame(), {
      worldId: "world-2",
      tickRate: 50,
      viewRadius: 0,
      maxCommandsPerTick: 2,
      maxMessageBytes: 128,
      cellSize: 8,
    });
    expect(custom.worldId).toBe("world-2");
    expect(custom.tickRate).toBe(50);
    expect(custom.dtMs).toBe(20);
    expect(custom.worldId).toBe("world-2");

    const infinite = makeServer(makeGame(), { viewRadius: Infinity });
    expect(infinite.worldId).toBe("world-1");
    expect(infinite.dtMs).toBe(50);
  });

  it("rejects invalid options with descriptive errors", () => {
    expect(() => new WorldServer({ game: null as unknown as GameDefinition, worldId: "w" })).toThrow(
      /game/,
    );
    expect(() => new WorldServer({ game: { id: "" }, worldId: "w" })).toThrow(/game/);
    expect(() => new WorldServer({ game: makeGame(), worldId: "" })).toThrow(/worldId/);
    expect(
      () => new WorldServer({ game: makeGame(), worldId: 42 as unknown as string }),
    ).toThrow(/worldId/);

    for (const tickRate of [0, -5, Number.NaN, Infinity, -Infinity, "20"]) {
      expect(() => makeServer(makeGame(), { tickRate: tickRate as number })).toThrow(/tickRate/);
    }
    for (const viewRadius of [-1, -0.001, Number.NaN, -Infinity, "10"]) {
      expect(() => makeServer(makeGame(), { viewRadius: viewRadius as number })).toThrow(
        /viewRadius/,
      );
    }
    for (const maxCommandsPerTick of [0, -1, 1.5, Number.NaN, Infinity, "8"]) {
      expect(() =>
        makeServer(makeGame(), { maxCommandsPerTick: maxCommandsPerTick as number }),
      ).toThrow(/maxCommandsPerTick/);
    }
    for (const maxMessagesPerTick of [0, -1, 1.5, Number.NaN, Infinity, "8"]) {
      expect(() =>
        makeServer(makeGame(), { maxMessagesPerTick: maxMessagesPerTick as number }),
      ).toThrow(/maxMessagesPerTick/);
    }
    for (const maxMessageBytes of [0, -1, 1.5, Number.NaN, Infinity, "8"]) {
      expect(() => makeServer(makeGame(), { maxMessageBytes: maxMessageBytes as number })).toThrow(
        /maxMessageBytes/,
      );
    }
    expect(() => makeServer(makeGame(), { tickRate: null as unknown as number })).toThrow(/tickRate/);
    expect(() => makeServer(makeGame(), { viewRadius: null as unknown as number })).toThrow(
      /viewRadius/,
    );
    expect(() =>
      makeServer(makeGame(), { maxCommandsPerTick: null as unknown as number }),
    ).toThrow(/maxCommandsPerTick/);
    expect(() =>
      makeServer(makeGame(), { maxMessagesPerTick: null as unknown as number }),
    ).toThrow(/maxMessagesPerTick/);
    expect(() => makeServer(makeGame(), { maxMessageBytes: null as unknown as number })).toThrow(
      /maxMessageBytes/,
    );
    expect(() => makeServer(makeGame(), { cellSize: 0 })).toThrow(/cellSize/);
    expect(() => makeServer(makeGame(), { cellSize: -4 })).toThrow(/cellSize/);
  });

  it("calls game.onCreate once for a fresh world and registers game components", () => {
    let onCreateCalls = 0;
    let restoreStateCalls = 0;
    let createdWorld: World | undefined;
    const game = makeGame({
      onCreate(world) {
        onCreateCalls += 1;
        createdWorld = world;
        world.createEntity("seed", { components: [[PublicValue, 7]] });
      },
      restoreState() {
        restoreStateCalls += 1;
      },
    });

    const server = makeServer(game);
    expect(onCreateCalls).toBe(1);
    expect(restoreStateCalls).toBe(0);
    expect(createdWorld).toBe(server.world);
    expect(server.world.entityCount()).toBe(1);
    expect(server.world.getComponent(1, PublicValue)).toBe(7);
    expect(server.world.getComponentType("PublicValue")).toBe(PublicValue);
    expect(server.world.getComponentType("Stats")).toBe(Stats);
    expect(server.world.getComponentType("OwnerValue")).toBe(OwnerValue);
    expect(server.world.getComponentType("ServerOnly")).toBe(ServerOnly);
  });

  it("restores a snapshot without onCreate and auto-binds existing owner entities", () => {
    let restoreCall: { world: World; state: unknown } | undefined;
    const game = makeGame({
      onCreate() {
        throw new Error("onCreate must not run for a snapshot");
      },
      restoreState(world, state) {
        restoreCall = { world, state };
      },
    });
    const snapshot = makeSnapshot({
      tick: 7,
      nextEntityId: 6,
      entities: [
        {
          id: 2,
          kind: "hero",
          ownerKey: "alice",
          transform: { x: 1, y: 2, space: "map" },
          components: {
            PublicValue: 10,
            OwnerValue: "alice-secret",
            ServerOnly: { note: "kept" },
          },
        },
        { id: 4, kind: "orb", components: { Stats: { hp: 5 } } },
      ],
      gameState: { round: 3 },
    });

    const server = makeServer(game, { snapshot });
    expect(restoreCall).toBeDefined();
    expect(restoreCall?.world).toBe(server.world);
    expect(restoreCall?.state).toEqual({ round: 3 });
    expect(server.tick).toBe(7);
    expect(server.world.entityIds()).toEqual([2, 4]);
    expect(server.world.getKind(2)).toBe("hero");
    expect(server.world.getOwnerKey(2)).toBe("alice");
    expect(server.world.getTransform(2)).toEqual({ x: 1, y: 2, space: "map" });
    expect(server.world.getComponent(2, PublicValue)).toBe(10);
    expect(server.world.getComponent(2, OwnerValue)).toBe("alice-secret");
    expect(server.world.getComponent(2, ServerOnly)).toEqual({ note: "kept" });
    expect(server.world.getComponent(4, Stats)).toEqual({ hp: 5 });
    expect(server.world.getNextEntityId()).toBe(6);

    const conn = new FakeConnection();
    const welcome = join(server, conn, "alice");
    expect(welcome).toEqual({
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: "s1",
      participantKey: "alice",
      entityId: 2,
      tick: 7,
      tickRate: 20,
    });
    expect(server.listSessions()[0]?.connectedAtTick).toBe(7);
  });

  it("skips restoreState when snapshot has no gameState and requires it when gameState exists", () => {
    let restoreCalls = 0;
    const game = makeGame({
      onCreate() {
        throw new Error("onCreate must not run for a snapshot");
      },
      restoreState() {
        restoreCalls += 1;
      },
    });
    const server = makeServer(game, { snapshot: makeSnapshot({ tick: 2 }) });
    expect(restoreCalls).toBe(0);
    expect(server.tick).toBe(2);

    const gameWithoutRestore = makeGame({
      onCreate() {
        throw new Error("onCreate must not run for a snapshot");
      },
    });
    expect(() =>
      makeServer(gameWithoutRestore, { snapshot: makeSnapshot({ gameState: { x: 1 } }) }),
    ).toThrow(/restoreState/);

    let onCreateCalls = 0;
    const freshGame = makeGame({
      onCreate() {
        onCreateCalls += 1;
      },
    });
    const fresh = makeServer(freshGame, { snapshot: null });
    expect(onCreateCalls).toBe(1);
    expect(fresh.tick).toBe(0);
  });

  it("rejects mismatched or invalid snapshots before calling game hooks", () => {
    const game = makeGame({
      onCreate() {
        throw new Error("must not run onCreate");
      },
    });
    expect(() => makeServer(game, { snapshot: makeSnapshot({ worldId: "other" }) })).toThrow(
      /worldId/,
    );
    expect(() => makeServer(game, { snapshot: makeSnapshot({ gameId: "other" }) })).toThrow(
      /gameId/,
    );
    expect(() =>
      makeServer(game, {
        snapshot: { ...makeSnapshot(), format: "bad" } as unknown as WorldSnapshot,
      }),
    ).toThrow();
    expect(() =>
      makeServer(game, {
        snapshot: makeSnapshot({ version: 99 as unknown as typeof SNAPSHOT_VERSION }),
      }),
    ).toThrow();

    const unknownComponentSnapshot = makeSnapshot({
      entities: [{ id: 1, kind: "x", components: { NotRegistered: 1 } }],
      nextEntityId: 2,
    });
    expect(() => makeServer(game, { snapshot: unknownComponentSnapshot })).toThrow(
      /not registered/,
    );
  });
});

// ---------------------------------------------------------------------------
// Connections and protocol
// ---------------------------------------------------------------------------

describe("connections and protocol", () => {
  it("attaches pending connections, rejects duplicates, and ignores unattached connections", () => {
    const logs = recordingLogger();
    const server = makeServer(makeGame(), { logger: logs.logger });
    const conn = new FakeConnection("c1");

    server.attachConnection(conn);
    expect(server.connectionCount).toBe(1);
    expect(() => server.attachConnection(conn)).toThrow(/already attached/);
    expect(server.connectionCount).toBe(1);

    const stray = new FakeConnection("stray");
    clientSend(server, stray, { type: "ping" });
    expect(stray.sent).toEqual([]);
    expect(stray.closed).toBe(false);
    expect(logs.warns).toHaveLength(1);

    server.detachConnection(conn);
    expect(server.connectionCount).toBe(0);
    server.detachConnection(conn);
    expect(server.connectionCount).toBe(0);

    clientSend(server, conn, { type: "ping" });
    expect(conn.sent).toEqual([]);
    expect(logs.warns).toHaveLength(2);
  });

  it("generates monotonic guest keys and skips keys that are online", () => {
    const server = makeServer(makeGame());
    const c1 = new FakeConnection("c1");
    const w1 = join(server, c1);
    expect(w1).toEqual({
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: "s1",
      participantKey: "guest-1",
      entityId: null,
      tick: 0,
      tickRate: 20,
    });
    expect(Object.keys(w1).sort()).toEqual([
      "entityId",
      "participantKey",
      "protocol",
      "sessionId",
      "tick",
      "tickRate",
      "type",
    ]);
    expect(server.connectionCount).toBe(1);
    expect(server.listSessions()).toEqual([
      {
        sessionId: "s1",
        participantKey: "guest-1",
        entityId: null,
        connectedAtTick: 0,
      },
    ]);

    const c2 = new FakeConnection("c2");
    const w2 = join(server, c2);
    expect(w2.sessionId).toBe("s2");
    expect(w2.participantKey).toBe("guest-2");

    // Reserve guest-3 explicitly while the generated counter is about to reach 3.
    const c3 = new FakeConnection("c3");
    const w3 = join(server, c3, "guest-3");
    expect(w3.participantKey).toBe("guest-3");

    const c4 = new FakeConnection("c4");
    const w4 = join(server, c4);
    expect(w4.participantKey).toBe("guest-4");

    // Generated keys are not reused after the guest leaves.
    server.detachConnection(c1);
    const c5 = new FakeConnection("c5");
    const w5 = join(server, c5);
    expect(w5.participantKey).toBe("guest-5");
  });

  it("skips guest keys already owned by a world entity", () => {
    const game = makeGame({
      onCreate(world) {
        world.createEntity("saved", { ownerKey: "guest-1" });
      },
    });
    const server = makeServer(game);
    const conn = new FakeConnection();
    const welcome = join(server, conn);
    expect(welcome.participantKey).toBe("guest-2");
    expect(welcome.entityId).toBeNull();
    expect(server.world.findByOwnerKey("guest-1")).toBe(1);

    // The pre-existing entity still auto-binds when its actual key joins.
    const ownerConn = new FakeConnection("owner");
    const ownerWelcome = join(server, ownerConn, "guest-1");
    expect(ownerWelcome.entityId).toBe(1);
  });

  it("uses a provided participant key and rejects duplicates while online", () => {
    const server = makeServer(makeGame());
    const c1 = new FakeConnection("c1");
    const w1 = join(server, c1, "alice");
    expect(w1.participantKey).toBe("alice");
    expect(w1.entityId).toBeNull();

    const c2 = new FakeConnection("c2");
    const w2 = join(server, c2, "alice");
    expect(w2).toEqual({ type: "reject", reason: "participant_online" });
    expect(c2.closed).toBe(true);
    expect(server.listSessions()).toHaveLength(1);
    expect(server.listSessions()[0]?.participantKey).toBe("alice");

    // The rejected join did not consume a session id.
    const c3 = new FakeConnection("c3");
    const w3 = join(server, c3, "bob");
    expect(w3.sessionId).toBe("s2");
  });

  it("rejects protocol mismatches with close and no session", () => {
    const server = makeServer(makeGame());
    const c1 = new FakeConnection("c1");
    server.attachConnection(c1);
    clientSend(server, c1, { type: "hello", protocol: PROTOCOL_VERSION + 1 });
    expect(c1.last()).toEqual({ type: "reject", reason: "protocol_mismatch" });
    expect(c1.closed).toBe(true);
    expect(server.listSessions()).toEqual([]);

    // Protocol is validated before duplicate participant keys.
    const c2 = new FakeConnection("c2");
    join(server, c2, "alice");
    const c3 = new FakeConnection("c3");
    server.attachConnection(c3);
    clientSend(server, c3, { type: "hello", protocol: 999, participantKey: "alice" });
    expect(c3.last()).toEqual({ type: "reject", reason: "protocol_mismatch" });
    expect(c3.closed).toBe(true);
    expect(server.listSessions()).toHaveLength(1);
  });

  it("enforces maxMessageBytes using UTF-8 byte length and closes with 1009", () => {
    const server = makeServer(makeGame(), { maxMessageBytes: 32 });
    const conn = new FakeConnection();
    server.attachConnection(conn);
    const oversized = JSON.stringify({ type: "ping", t: 1 }).padEnd(33, " ");
    clientSend(server, conn, oversized);
    expect(conn.last()).toMatchObject({ type: "error", code: "message_too_large" });
    expect(typeof conn.last().message).toBe("string");
    expect(conn.closed).toBe(true);
    expect(conn.closeCode).toBe(1009);

    // UTF-8 byte length, not JavaScript string length: 15 ASCII + 1 CJK char = 18 bytes.
    const server2 = makeServer(makeGame(), { maxMessageBytes: 16 });
    const conn2 = new FakeConnection("c2");
    server2.attachConnection(conn2);
    clientSend(server2, conn2, '{"type":"ping"}' + "中");
    expect(conn2.last()).toMatchObject({ type: "error", code: "message_too_large" });
    expect(conn2.closed).toBe(true);
    expect(conn2.closeCode).toBe(1009);

    // Exactly at the byte limit is accepted.
    const rawPing = JSON.stringify({ type: "ping", t: 5 });
    const server3 = makeServer(makeGame(), {
      maxMessageBytes: Buffer.byteLength(rawPing, "utf8"),
    });
    const conn3 = new FakeConnection("c3");
    server3.attachConnection(conn3);
    clientSend(server3, conn3, rawPing);
    expect(conn3.last()).toEqual({ type: "pong", tick: 0, t: 5 });
    expect(conn3.closed).toBe(false);
  });

  it("reports invalid JSON and schema violations as invalid_message and closes", () => {
    const server = makeServer(makeGame());
    const badFrames = [
      "{not json",
      JSON.stringify({ type: "hello", protocol: "1" }),
      JSON.stringify({ type: "ping", extra: true }),
      JSON.stringify({ type: "wave" }),
      JSON.stringify({ type: "command", name: "" }),
    ];
    for (let index = 0; index < badFrames.length; index += 1) {
      const conn = new FakeConnection(`c${index}`);
      server.attachConnection(conn);
      clientSend(server, conn, badFrames[index]!);
      const reply = conn.last();
      expect(reply.type).toBe("error");
      expect(reply.code).toBe("invalid_message");
      expect(typeof reply.message).toBe("string");
      expect(reply.message.length).toBeGreaterThan(0);
      expect(conn.closed).toBe(true);
    }
    const jsonConn = new FakeConnection("json");
    server.attachConnection(jsonConn);
    clientSend(server, jsonConn, "{not json");
    expect(jsonConn.last()).toEqual({
      type: "error",
      code: "invalid_message",
      message: "invalid_json",
    });
    expect(server.listSessions()).toEqual([]);
  });

  it("rejects commands before hello but allows ping before and after join", () => {
    const server = makeServer(makeGame(), { tickRate: 25 });
    const earlyCommand = new FakeConnection("early");
    server.attachConnection(earlyCommand);
    clientSend(server, earlyCommand, { type: "command", name: "move" });
    expect(earlyCommand.last()).toMatchObject({ type: "error", code: "not_joined" });
    expect(earlyCommand.closed).toBe(true);
    expect(server.listSessions()).toEqual([]);

    const conn = new FakeConnection("ping");
    server.attachConnection(conn);
    clientSend(server, conn, { type: "ping" });
    expect(conn.last()).toEqual({ type: "pong", tick: 0 });
    expect("t" in conn.last()).toBe(false);
    expect(conn.closed).toBe(false);

    clientSend(server, conn, { type: "ping", t: 0 });
    expect(conn.last()).toEqual({ type: "pong", tick: 0, t: 0 });
    clientSend(server, conn, { type: "ping", t: -3.5 });
    expect(conn.last()).toEqual({ type: "pong", tick: 0, t: -3.5 });

    clientSend(server, conn, {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "alice",
    });
    expect(conn.last()).toMatchObject({ type: "welcome", tick: 0, tickRate: 25 });

    server.step();
    expect(server.tick).toBe(1);
    conn.clear();
    clientSend(server, conn, { type: "ping", t: 42 });
    expect(conn.last()).toEqual({ type: "pong", tick: 1, t: 42 });
    expect(conn.closed).toBe(false);
  });

  it("returns already_joined for a second hello and keeps the connection open", () => {
    const server = makeServer(makeGame());
    const conn = new FakeConnection();
    const welcome = join(server, conn, "alice");
    expect(welcome.type).toBe("welcome");
    conn.clear();

    clientSend(server, conn, {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "bob",
    });
    expect(conn.last()).toMatchObject({ type: "error", code: "already_joined" });
    expect(conn.closed).toBe(false);
    expect(server.listSessions()).toHaveLength(1);
    expect(server.listSessions()[0]?.participantKey).toBe("alice");

    conn.clear();
    clientSend(server, conn, { type: "ping", t: 2 });
    expect(conn.last()).toEqual({ type: "pong", tick: 0, t: 2 });
    expect(conn.closed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Inbound message flood limit
// ---------------------------------------------------------------------------

describe("inbound message flood limit", () => {
  it("counts hello, pings and commands and resets counters after each step", () => {
    const actions: unknown[] = [];
    const server = makeServer(
      makeGame({
        commands: {
          act: (_ctx, _session, payload) => {
            actions.push(payload);
          },
        },
      }),
      { maxMessagesPerTick: 3 },
    );
    const conn = new FakeConnection();
    server.attachConnection(conn);

    // hello (1), ping (2), command (3): exactly the budget.
    clientSend(server, conn, { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" });
    expect(conn.last()).toMatchObject({ type: "welcome" });
    clientSend(server, conn, { type: "ping", t: 1 });
    expect(conn.last()).toEqual({ type: "pong", tick: 0, t: 1 });
    sendCommand(server, conn, "act", "first");
    expect(conn.closed).toBe(false);

    server.step();
    expect(actions).toEqual(["first"]);
    conn.clear();

    for (let t = 10; t <= 12; t += 1) {
      clientSend(server, conn, { type: "ping", t });
    }
    expect(conn.parsed()).toEqual([
      { type: "pong", tick: 1, t: 10 },
      { type: "pong", tick: 1, t: 11 },
      { type: "pong", tick: 1, t: 12 },
    ]);
    expect(conn.closed).toBe(false);

    // The counter resets at the end of step(), so another full burst is allowed.
    server.step();
    conn.clear();
    for (let t = 20; t <= 22; t += 1) {
      clientSend(server, conn, { type: "ping", t });
    }
    expect(conn.parsed().map((message) => message.type)).toEqual(["pong", "pong", "pong"]);
    expect(conn.closed).toBe(false);
  });

  it("closes on limit+1 with message_flood, cleans up the session, ignores later frames and isolates other connections", () => {
    const leaves: string[] = [];
    const actions: string[] = [];
    const server = makeServer(
      makeGame({
        onJoin(ctx, session) {
          const eid = ctx.world.createEntity("avatar");
          ctx.bindEntity(session.sessionId, eid);
        },
        onLeave(_ctx, session) {
          leaves.push(session.sessionId);
        },
        commands: {
          act: (_ctx, session, payload) => {
            actions.push(`${session.participantKey}:${String(payload)}`);
          },
        },
      }),
      { maxMessagesPerTick: 2 },
    );
    const alice = new FakeConnection("alice");
    const bob = new FakeConnection("bob");
    join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    alice.clear();
    bob.clear();

    sendCommand(server, alice, "act", "queued"); // count 1
    clientSend(server, alice, { type: "ping", t: 1 }); // count 2
    clientSend(server, alice, { type: "ping", t: 2 }); // count 3 -> flood

    expect(alice.last()).toEqual({
      type: "error",
      code: "message_flood",
      message: "Too many messages in one tick",
    });
    expect(alice.closed).toBe(true);
    expect(alice.closeCode).toBe(1008);
    expect(alice.closeReason).toBe("message flood");
    expect(alice.parsed().filter((message) => message.type === "pong")).toHaveLength(1);
    expect(alice.parsed().filter((message) => message.type === "error")).toHaveLength(1);
    expect(leaves).toEqual(["s1"]);
    expect(server.listSessions().map((session) => session.participantKey)).toEqual(["bob"]);

    // Further frames from the flooded connection are ignored with no duplicate error.
    const sentBefore = alice.sent.length;
    clientSend(server, alice, { type: "ping", t: 3 });
    clientSend(server, alice, { type: "command", name: "act", payload: "late" });
    expect(alice.sent.length).toBe(sentBefore);
    expect(alice.parsed().filter((message) => message.type === "error")).toHaveLength(1);

    // The other connection's budget is unaffected.
    clientSend(server, bob, { type: "ping", t: 7 });
    clientSend(server, bob, { type: "ping", t: 8 });
    expect(bob.parsed().filter((message) => message.type === "pong")).toHaveLength(2);
    expect(bob.closed).toBe(false);

    // The flooded session's queued command was dropped during cleanup.
    server.step();
    expect(actions).toEqual([]);
    expect(server.listSessions().map((session) => session.participantKey)).toEqual(["bob"]);

    // A late transport detach is harmless and does not run onLeave twice.
    server.detachConnection(alice);
    expect(leaves).toEqual(["s1"]);
    expect(server.connectionCount).toBe(1);
  });

  it("enforces maxMessagesPerTick=1 and counts hello toward the budget", () => {
    const server = makeServer(makeGame(), { maxMessagesPerTick: 1 });
    const c1 = new FakeConnection("c1");
    server.attachConnection(c1);
    clientSend(server, c1, { type: "ping", t: 1 });
    expect(c1.last()).toEqual({ type: "pong", tick: 0, t: 1 });
    clientSend(server, c1, { type: "ping", t: 2 });
    expect(c1.last()).toEqual({
      type: "error",
      code: "message_flood",
      message: "Too many messages in one tick",
    });
    expect(c1.closed).toBe(true);
    expect(c1.closeCode).toBe(1008);
    expect(c1.closeReason).toBe("message flood");
    expect(c1.parsed().filter((message) => message.type === "pong")).toHaveLength(1);

    const c2 = new FakeConnection("c2");
    server.attachConnection(c2);
    clientSend(server, c2, { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" });
    expect(c2.last()).toMatchObject({ type: "welcome" });
    clientSend(server, c2, { type: "ping", t: 3 });
    expect(c2.last().code).toBe("message_flood");
    expect(c2.closed).toBe(true);
    expect(c2.closeCode).toBe(1008);
    expect(server.listSessions()).toEqual([]);
  });

  it("defaults to 128 messages per tick", () => {
    const server = makeServer(makeGame());
    const conn = new FakeConnection();
    server.attachConnection(conn);
    for (let t = 0; t < 128; t += 1) {
      clientSend(server, conn, { type: "ping", t });
    }
    expect(conn.parsed()).toHaveLength(128);
    expect(conn.closed).toBe(false);
    clientSend(server, conn, { type: "ping", t: 128 });
    expect(conn.last()).toEqual({
      type: "error",
      code: "message_flood",
      message: "Too many messages in one tick",
    });
    expect(conn.closed).toBe(true);
    expect(conn.closeCode).toBe(1008);
  });

  it("still closes and cleans up when sending the flood error fails", () => {
    const logs = recordingLogger();
    const leaves: string[] = [];
    const server = makeServer(
      makeGame({
        onLeave(_ctx, session) {
          leaves.push(session.sessionId);
        },
      }),
      { maxMessagesPerTick: 1, logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.step();
    conn.failSend = new Error("socket gone");

    clientSend(server, conn, { type: "ping", t: 1 });
    clientSend(server, conn, { type: "ping", t: 2 });
    expect(conn.closed).toBe(true);
    expect(conn.closeCode).toBe(1008);
    expect(conn.closeReason).toBe("message flood");
    expect(leaves).toEqual(["s1"]);
    expect(server.listSessions()).toEqual([]);
    expect(logs.errors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Join / bind / leave lifecycle
// ---------------------------------------------------------------------------

describe("join, bind and leave lifecycle", () => {
  it("runs onJoin with a live session view and lets it bind an entity", () => {
    let capturedCtx: GameContext | undefined;
    let joinSession: SessionInfo | undefined;
    let entityAtBind: number | null | undefined;
    const game = makeGame({
      onJoin(ctx, session) {
        capturedCtx = ctx;
        joinSession = session;
        const eid = ctx.world.createEntity("avatar", {
          transform: { x: 2, y: 3, space: "map" },
        });
        ctx.bindEntity(session.sessionId, eid);
        expect(ctx.getSession(session.sessionId)).toBe(session);
        entityAtBind = session.entityId;
      },
    });
    const server = makeServer(game);
    const conn = new FakeConnection();
    const welcome = join(server, conn, "alice");

    expect(welcome.type).toBe("welcome");
    expect(welcome.entityId).toBe(1);
    expect(entityAtBind).toBe(1);
    expect(server.world.getOwnerKey(1)).toBe("alice");
    expect(joinSession?.entityId).toBe(1);
    expect(server.listSessions()).toHaveLength(1);
    expect(server.listSessions()[0]).toBe(joinSession);
    expect(server.listSessions()[0]).toMatchObject({
      sessionId: "s1",
      participantKey: "alice",
      entityId: 1,
      connectedAtTick: 0,
    });

    expect(capturedCtx).toBeDefined();
    expect(capturedCtx?.world).toBe(server.world);
    expect(capturedCtx?.worldId).toBe("world-1");
    expect(capturedCtx?.tick).toBe(0);
    expect(capturedCtx?.tickRate).toBe(20);
    expect(capturedCtx?.dtMs).toBe(50);
    expect(capturedCtx?.listSessions()).toEqual([joinSession]);
    expect(capturedCtx?.getSession("missing")).toBeUndefined();

    // The view is live across unbind/bind.
    capturedCtx?.unbindEntity("s1");
    expect(joinSession?.entityId).toBeNull();
    expect(server.listSessions()[0]?.entityId).toBeNull();
    expect(server.world.getOwnerKey(1)).toBe("alice");

    capturedCtx?.bindEntity("s1", 1);
    expect(joinSession?.entityId).toBe(1);
    expect(server.listSessions()[0]?.entityId).toBe(1);
  });

  it("validates bindEntity targets and sets ownerKey on unowned entities", () => {
    let ctxRef: GameContext | undefined;
    const server = makeServer(
      makeGame({
        onJoin(ctx, session) {
          ctxRef = ctx;
          const eid = ctx.world.createEntity("avatar");
          ctx.bindEntity(session.sessionId, eid);
        },
      }),
    );
    join(server, new FakeConnection("c1"), "alice");
    const ctx = ctxRef!;
    const bobEntity = server.world.createEntity("other", { ownerKey: "bob" });
    const freeEntity = server.world.createEntity("free");

    expect(() => ctx.bindEntity("unknown", freeEntity)).toThrow(/unknown session/);
    expect(() => ctx.bindEntity("s1", 999)).toThrow(/unknown entity/);
    expect(() => ctx.bindEntity("s1", bobEntity)).toThrow(/owned by "bob"/);
    expect(server.world.getOwnerKey(bobEntity)).toBe("bob");
    expect(server.listSessions()[0]?.entityId).toBe(1);
    expect(() => ctx.unbindEntity("unknown")).toThrow(/unknown session/);

    // Binding an entity already owned by the same participant is allowed.
    ctx.unbindEntity("s1");
    ctx.bindEntity("s1", 1);
    expect(server.listSessions()[0]?.entityId).toBe(1);

    // Another entity cannot take a key that is already bound to a live entity.
    expect(() => ctx.bindEntity("s1", freeEntity)).toThrow(/already bound/);
    expect(server.world.getOwnerKey(freeEntity)).toBeUndefined();
    expect(server.listSessions()[0]?.entityId).toBe(1);

    // A participant with no owned entity gets ownerKey assigned on bind.
    let ctx2: GameContext | undefined;
    const server2 = makeServer(
      makeGame({
        onJoin(ctx) {
          ctx2 = ctx;
        },
      }),
    );
    join(server2, new FakeConnection("d1"), "dave");
    const free2 = server2.world.createEntity("free");
    ctx2?.bindEntity("s1", free2);
    expect(server2.world.getOwnerKey(free2)).toBe("dave");
    expect(server2.listSessions()[0]?.entityId).toBe(free2);
  });

  it("calls onLeave on detach, keeps the entity, and auto-binds it on reconnect", () => {
    const lifecycle: string[] = [];
    let leaveSession: SessionInfo | undefined;
    const game = makeGame({
      onJoin(ctx, session) {
        lifecycle.push(`join:${session.sessionId}:${String(session.entityId)}`);
        if (session.entityId === null) {
          const eid = ctx.world.createEntity("avatar", {
            transform: { x: 0, y: 0, space: "map" },
          });
          ctx.bindEntity(session.sessionId, eid);
        }
      },
      onLeave(_ctx, session) {
        leaveSession = session;
        lifecycle.push(`leave:${session.sessionId}:${String(session.entityId)}`);
      },
    });
    const server = makeServer(game);
    const c1 = new FakeConnection("c1");
    const w1 = join(server, c1, "alice");
    expect(w1.entityId).toBe(1);
    expect(lifecycle).toEqual(["join:s1:null"]);

    server.step();
    expect(server.tick).toBe(1);

    server.detachConnection(c1);
    expect(lifecycle).toEqual(["join:s1:null", "leave:s1:1"]);
    expect(leaveSession?.entityId).toBe(1);
    expect(leaveSession?.participantKey).toBe("alice");
    expect(server.listSessions()).toEqual([]);
    expect(server.connectionCount).toBe(0);
    expect(server.world.hasEntity(1)).toBe(true);
    expect(server.world.getOwnerKey(1)).toBe("alice");

    const c2 = new FakeConnection("c2");
    const w2 = join(server, c2, "alice");
    expect(w2.sessionId).toBe("s2");
    expect(w2.entityId).toBe(1);
    expect(w2.tick).toBe(1);
    expect(lifecycle).toEqual(["join:s1:null", "leave:s1:1", "join:s2:1"]);
    expect(server.world.entityIds()).toEqual([1]);
    expect(server.listSessions()[0]?.connectedAtTick).toBe(1);
  });

  it("logs onLeave failures and still removes the session and attachment", () => {
    const logs = recordingLogger();
    const server = makeServer(
      makeGame({
        onLeave() {
          throw new Error("leave boom");
        },
      }),
      { logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.detachConnection(conn);
    expect(logs.errors).toHaveLength(1);
    expect(logs.errors[0]?.message).toMatch(/onLeave/);
    expect(server.listSessions()).toEqual([]);
    expect(server.connectionCount).toBe(0);
  });

  it("rolls back a failed onJoin and logs the error", () => {
    const logs = recordingLogger();
    let attempts = 0;
    const game = makeGame({
      onJoin(ctx, session) {
        attempts += 1;
        if (attempts === 1) {
          ctx.emitTo(session.sessionId, "before-failure");
          throw new Error("join boom");
        }
        const eid = ctx.world.createEntity("avatar");
        ctx.bindEntity(session.sessionId, eid);
      },
    });
    const server = makeServer(game, { logger: logs.logger });
    const c1 = new FakeConnection("c1");
    const w1 = join(server, c1, "alice");
    expect(w1).toEqual({ type: "reject", reason: "join_failed" });
    expect(c1.closed).toBe(true);
    expect(logs.errors).toHaveLength(1);
    expect(logs.errors[0]?.message).toMatch(/onJoin/);
    expect(server.listSessions()).toEqual([]);
    expect(server.connectionCount).toBe(1);

    const c2 = new FakeConnection("c2");
    const w2 = join(server, c2, "alice");
    expect(w2.type).toBe("welcome");
    expect(w2.sessionId).toBe("s2");
    expect(w2.entityId).toBe(1);
    server.step();
    const state = lastState(c2);
    expect(state.full).toBe(true);
    expect(state.events).toBeUndefined();
    expect(server.world.getOwnerKey(1)).toBe("alice");
  });

  it("drops queued commands and clears queued events when a session detaches", () => {
    const seen: string[] = [];
    const eventsQueuedFromLeave: string[] = [];
    let joins = 0;
    const server = makeServer(
      makeGame({
        onJoin(ctx, session) {
          joins += 1;
          if (joins > 1) {
            const eid = ctx.world.createEntity("avatar", {
              components: [[PublicValue, 1]],
            });
            ctx.bindEntity(session.sessionId, eid);
          }
        },
        onLeave(ctx, session) {
          eventsQueuedFromLeave.push(session.sessionId);
          ctx.emitTo(session.sessionId, "ghost");
        },
        commands: {
          act: () => {
            seen.push("acted");
          },
        },
      }),
    );
    const c1 = new FakeConnection("c1");
    join(server, c1, "alice");
    sendCommand(server, c1, "act");
    server.detachConnection(c1);
    expect(eventsQueuedFromLeave).toEqual(["s1"]);
    server.step();
    expect(seen).toEqual([]);
    expect(server.listSessions()).toEqual([]);

    const c2 = new FakeConnection("c2");
    join(server, c2, "alice");
    server.step();
    const state = lastState(c2);
    expect(state.full).toBe(true);
    expect(state.events).toBeUndefined();
    expect(sortedUpsertIds(state)).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// Session kick APIs
// ---------------------------------------------------------------------------

describe("session kick APIs", () => {
  it("kickSession runs onLeave once, cleans up, closes 4001 and preserves the owned entity", () => {
    const leaveSessions: SessionInfo[] = [];
    const commandCalls: string[] = [];
    const game = makeGame({
      onJoin(ctx, session) {
        if (session.entityId === null) {
          const eid = ctx.world.createEntity("avatar", {
            transform: { x: 0, y: 0, space: "map" },
          });
          ctx.bindEntity(session.sessionId, eid);
        }
      },
      onLeave(_ctx, session) {
        leaveSessions.push(session);
      },
      commands: {
        act: (_ctx, session) => {
          commandCalls.push(session.participantKey);
        },
      },
    });
    const server = makeServer(game);
    const conn = new FakeConnection("c1");
    const welcome = join(server, conn, "alice");
    expect(welcome.entityId).toBe(1);
    expect(server.listSessions()).toHaveLength(1);

    sendCommand(server, conn, "act");
    expect(server.kickSession("missing")).toBe(false);
    expect(server.kickSession("")).toBe(false);
    expect(leaveSessions).toEqual([]);

    expect(server.kickSession("s1", "spam")).toBe(true);
    expect(leaveSessions).toHaveLength(1);
    expect(leaveSessions[0]).toMatchObject({
      sessionId: "s1",
      participantKey: "alice",
      entityId: 1,
    });
    expect(conn.closed).toBe(true);
    expect(conn.closeCode).toBe(4001);
    expect(conn.closeReason).toBe("spam");
    expect(server.listSessions()).toEqual([]);
    expect(server.connectionCount).toBe(0);

    // Duplicate cleanup and late cleanup are harmless and never double onLeave.
    expect(server.kickSession("s1")).toBe(false);
    server.detachConnection(conn);
    expect(leaveSessions).toHaveLength(1);
    expect(server.connectionCount).toBe(0);

    // The detached connection is ignored like any other unattached connection.
    const sentBefore = conn.sent.length;
    clientSend(server, conn, { type: "ping", t: 1 });
    expect(conn.sent.length).toBe(sentBefore);

    // Queued commands from the kicked session are dropped on the next step.
    server.step();
    expect(commandCalls).toEqual([]);

    // The entity is not destroyed; the same key rejoins and auto-binds it.
    expect(server.world.hasEntity(1)).toBe(true);
    expect(server.world.getOwnerKey(1)).toBe("alice");
    const rejoined = new FakeConnection("c2");
    const welcome2 = join(server, rejoined, "alice");
    expect(welcome2.sessionId).toBe("s2");
    expect(welcome2.entityId).toBe(1);
    expect(server.world.entityIds()).toEqual([1]);
  });

  it("kickParticipant uses the default kicked reason and leaves other sessions untouched", () => {
    const leaveSessions: SessionInfo[] = [];
    const game = makeGame({
      onJoin(ctx, session) {
        if (session.entityId !== null) return;
        const eid = ctx.world.createEntity("avatar");
        ctx.bindEntity(session.sessionId, eid);
      },
      onLeave(_ctx, session) {
        leaveSessions.push(session);
      },
    });
    const server = makeServer(game);
    const alice = new FakeConnection("alice");
    const bob = new FakeConnection("bob");
    const aliceWelcome = join(server, alice, "alice");
    const bobWelcome = join(server, bob, "bob");
    expect(server.listSessions()).toHaveLength(2);

    expect(server.kickParticipant("nobody")).toBe(false);
    expect(leaveSessions).toEqual([]);
    expect(server.listSessions()).toHaveLength(2);

    expect(server.kickParticipant("alice")).toBe(true);
    expect(leaveSessions).toHaveLength(1);
    expect(leaveSessions[0]?.participantKey).toBe("alice");
    expect(alice.closed).toBe(true);
    expect(alice.closeCode).toBe(4001);
    expect(alice.closeReason).toBe("kicked");
    expect(bob.closed).toBe(false);
    expect(server.listSessions()).toEqual([
      expect.objectContaining({
        sessionId: bobWelcome.sessionId,
        participantKey: "bob",
        entityId: bobWelcome.entityId,
      }),
    ]);
    expect(server.world.hasEntity(aliceWelcome.entityId!)).toBe(true);
    expect(server.world.getOwnerKey(aliceWelcome.entityId!)).toBe("alice");

    // The kicked participant key is available immediately and keeps its entity.
    const aliceAgain = new FakeConnection("alice-again");
    const rejoinWelcome = join(server, aliceAgain, "alice");
    expect(rejoinWelcome.type).toBe("welcome");
    expect(rejoinWelcome.entityId).toBe(aliceWelcome.entityId);
    expect(server.kickParticipant("bob", "removed")).toBe(true);
    expect(bob.closed).toBe(true);
    expect(bob.closeCode).toBe(4001);
    expect(bob.closeReason).toBe("removed");
    expect(server.listSessions().map((session) => session.participantKey)).toEqual(["alice"]);
  });

  it("logs onLeave failures and still finishes the kick cleanup and close", () => {
    const logs = recordingLogger();
    const server = makeServer(
      makeGame({
        onLeave() {
          throw new Error("leave boom");
        },
      }),
      { logger: logs.logger },
    );
    const conn = new FakeConnection("boom");
    join(server, conn, "alice");
    expect(server.kickSession("s1")).toBe(true);
    expect(logs.errors).toHaveLength(1);
    expect(logs.errors[0]?.message).toMatch(/onLeave/);
    expect(conn.closed).toBe(true);
    expect(conn.closeCode).toBe(4001);
    expect(server.listSessions()).toEqual([]);
    expect(server.connectionCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

describe("commands", () => {
  it("queues commands until the next step and invokes handlers in FIFO order", () => {
    interface Call {
      name: string;
      payload: unknown;
      tick: number;
      entityId: number | null;
      participantKey: string;
      dtMs: number;
      tickRate: number;
      worldId: string;
    }
    const calls: Call[] = [];
    const game = makeGame({
      onJoin(ctx, session) {
        const eid = ctx.world.createEntity("avatar");
        ctx.bindEntity(session.sessionId, eid);
      },
      commands: {
        first(ctx, session, payload) {
          calls.push({
            name: "first",
            payload,
            tick: ctx.tick,
            entityId: session.entityId,
            participantKey: session.participantKey,
            dtMs: ctx.dtMs,
            tickRate: ctx.tickRate,
            worldId: ctx.worldId,
          });
        },
        second(ctx, session, payload) {
          calls.push({
            name: "second",
            payload,
            tick: ctx.tick,
            entityId: session.entityId,
            participantKey: session.participantKey,
            dtMs: ctx.dtMs,
            tickRate: ctx.tickRate,
            worldId: ctx.worldId,
          });
        },
      },
    });
    const server = makeServer(game, { tickRate: 25 });
    const c1 = new FakeConnection("c1");
    join(server, c1, "alice");
    const c2 = new FakeConnection("c2");
    join(server, c2, "bob");

    sendCommand(server, c1, "first", { n: 1 });
    sendCommand(server, c2, "second", { n: 2 });
    sendCommand(server, c1, "second");
    expect(calls).toEqual([]);
    expect(server.tick).toBe(0);

    server.step();
    expect(server.tick).toBe(1);
    expect(calls).toEqual([
      {
        name: "first",
        payload: { n: 1 },
        tick: 1,
        entityId: 1,
        participantKey: "alice",
        dtMs: 40,
        tickRate: 25,
        worldId: "world-1",
      },
      {
        name: "second",
        payload: { n: 2 },
        tick: 1,
        entityId: 2,
        participantKey: "bob",
        dtMs: 40,
        tickRate: 25,
        worldId: "world-1",
      },
      {
        name: "second",
        payload: undefined,
        tick: 1,
        entityId: 1,
        participantKey: "alice",
        dtMs: 40,
        tickRate: 25,
        worldId: "world-1",
      },
    ]);

    server.step();
    expect(server.tick).toBe(2);
    expect(calls).toHaveLength(3);
    c1.clear();
    c2.clear();
    sendCommand(server, c1, "first", null);
    expect(calls).toHaveLength(3);
    server.step();
    expect(server.tick).toBe(3);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toMatchObject({ name: "first", payload: null, tick: 3 });
  });

  it("sends unknown_command errors, including for prototype property names", () => {
    const seen: string[] = [];
    const server = makeServer(
      makeGame({
        commands: {
          known: (_ctx, session) => {
            seen.push(session.participantKey);
          },
        },
      }),
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();
    sendCommand(server, conn, "missing", { a: 1 });
    sendCommand(server, conn, "toString");
    sendCommand(server, conn, "__proto__");
    sendCommand(server, conn, "known");
    server.step();

    expect(seen).toEqual(["alice"]);
    const errors = conn.parsed().filter((message) => message.type === "error");
    expect(errors).toEqual([
      { type: "error", code: "unknown_command", message: 'Unknown command "missing"' },
      { type: "error", code: "unknown_command", message: 'Unknown command "toString"' },
      { type: "error", code: "unknown_command", message: 'Unknown command "__proto__"' },
    ]);
    expect(conn.closed).toBe(false);
    expect(lastState(conn).full).toBe(true);
  });

  it("rate-limits queued commands per session and resets counters after each step", () => {
    const calls: string[] = [];
    const logs = recordingLogger();
    const server = makeServer(
      makeGame({
        commands: {
          act: (_ctx, session, payload) => {
            calls.push(`${session.participantKey}:${String(payload)}`);
          },
        },
      }),
      { maxCommandsPerTick: 2, logger: logs.logger },
    );
    const c1 = new FakeConnection("c1");
    join(server, c1, "alice");
    const c2 = new FakeConnection("c2");
    join(server, c2, "bob");

    sendCommand(server, c1, "act", 1);
    sendCommand(server, c1, "act", 2);
    sendCommand(server, c1, "act", 3);
    sendCommand(server, c1, "act", 4);
    sendCommand(server, c2, "act", "a");
    sendCommand(server, c2, "act", "b");
    expect(calls).toEqual([]);

    server.step();
    expect(calls).toEqual(["alice:1", "alice:2", "bob:a", "bob:b"]);
    expect(logs.debugs.filter((entry) => entry.fields?.sessionId === "s1")).toHaveLength(2);
    expect(logs.debugs.some((entry) => entry.fields?.sessionId === "s2")).toBe(false);

    server.step();
    expect(calls).toHaveLength(4);

    sendCommand(server, c1, "act", 5);
    sendCommand(server, c1, "act", 6);
    sendCommand(server, c1, "act", 7);
    server.step();
    expect(calls).toEqual(["alice:1", "alice:2", "bob:a", "bob:b", "alice:5", "alice:6"]);
  });

  it("logs throwing command handlers and continues the tick", () => {
    const logs = recordingLogger();
    const order: string[] = [];
    const server = makeServer(
      makeGame({
        commands: {
          bad: () => {
            order.push("bad");
            throw new Error("handler boom");
          },
          good: (ctx) => {
            order.push(`good:${ctx.tick}`);
          },
        },
        systems: [
          () => {
            order.push("system");
          },
        ],
      }),
      { logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();
    sendCommand(server, conn, "bad");
    sendCommand(server, conn, "good");
    server.step();

    expect(order).toEqual(["bad", "good:1", "system"]);
    expect(logs.errors).toHaveLength(1);
    expect(logs.errors[0]?.message).toMatch(/command/);
    expect(logs.errors[0]?.fields?.command).toBe("bad");
    expect(String(logs.errors[0]?.fields?.error)).toContain("handler boom");
    expect(server.tick).toBe(1);
    expect(lastState(conn).full).toBe(true);
    expect(conn.closed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Command results
// ---------------------------------------------------------------------------

describe("command results", () => {
  it("returns commandResult ok=true with id, name and processed tick on handler success", () => {
    const seenTicks: number[] = [];
    const server = makeServer(
      makeGame({
        commands: {
          move: (ctx) => {
            seenTicks.push(ctx.tick);
          },
        },
      }),
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.step();
    conn.clear();

    clientSend(server, conn, {
      type: "command",
      name: "move",
      payload: { dx: 1 },
      requestId: "req-1",
    });
    server.step();

    expect(seenTicks).toEqual([2]);
    const results = conn.parsed().filter((message) => message.type === "commandResult");
    expect(results).toEqual([
      {
        type: "commandResult",
        requestId: "req-1",
        name: "move",
        ok: true,
        tick: 2,
      },
    ]);
    expect("error" in results[0]!).toBe(false);
    expect(conn.parsed().some((message) => message.type === "error")).toBe(false);
  });

  it("returns unknown_command commandResult instead of legacy error for requestId commands", () => {
    const server = makeServer(makeGame());
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();

    sendCommand(server, conn, "legacy_missing");
    clientSend(server, conn, {
      type: "command",
      name: "missing",
      requestId: "req-unknown",
    });
    server.step();

    const parsed = conn.parsed();
    expect(parsed.filter((message) => message.type === "error")).toEqual([
      {
        type: "error",
        code: "unknown_command",
        message: 'Unknown command "legacy_missing"',
      },
    ]);
    expect(parsed.filter((message) => message.type === "commandResult")).toEqual([
      {
        type: "commandResult",
        requestId: "req-unknown",
        name: "missing",
        ok: false,
        error: "unknown_command",
        tick: 1,
      },
    ]);
  });

  it("returns handler_error commandResult when a handler throws", () => {
    const logs = recordingLogger();
    const server = makeServer(
      makeGame({
        commands: {
          boom: () => {
            throw new Error("handler boom");
          },
        },
      }),
      { logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();

    clientSend(server, conn, { type: "command", name: "boom", requestId: "req-boom" });
    server.step();

    expect(logs.errors).toHaveLength(1);
    expect(String(logs.errors[0]?.fields?.error)).toContain("handler boom");
    expect(conn.parsed().filter((message) => message.type === "error")).toEqual([]);
    expect(conn.parsed().filter((message) => message.type === "commandResult")).toEqual([
      {
        type: "commandResult",
        requestId: "req-boom",
        name: "boom",
        ok: false,
        error: "handler_error",
        tick: 1,
      },
    ]);
    expect(conn.closed).toBe(false);
    expect(lastState(conn).full).toBe(true);
  });

  it("returns immediate rate_limited commandResult and does not queue the dropped command", () => {
    const calls: number[] = [];
    const logs = recordingLogger();
    const server = makeServer(
      makeGame({
        commands: {
          act: (_ctx, _session, payload) => {
            calls.push(payload as number);
          },
        },
      }),
      { maxCommandsPerTick: 1, logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();

    clientSend(server, conn, { type: "command", name: "act", payload: 1, requestId: "r1" });
    clientSend(server, conn, { type: "command", name: "act", payload: 2, requestId: "r2" });
    expect(calls).toEqual([]);

    // The rate_limited result is sent at receipt time, before the tick advances.
    expect(conn.parsed()).toEqual([
      {
        type: "commandResult",
        requestId: "r2",
        name: "act",
        ok: false,
        error: "rate_limited",
        tick: 0,
      },
    ]);

    server.step();
    expect(calls).toEqual([1]);
    const results = conn.parsed().filter((message) => message.type === "commandResult");
    expect(results).toEqual([
      {
        type: "commandResult",
        requestId: "r2",
        name: "act",
        ok: false,
        error: "rate_limited",
        tick: 0,
      },
      {
        type: "commandResult",
        requestId: "r1",
        name: "act",
        ok: true,
        tick: 1,
      },
    ]);
    expect(logs.debugs).toHaveLength(1);
  });

  it("silently drops over-limit commands without requestId", () => {
    const calls: number[] = [];
    const server = makeServer(
      makeGame({
        commands: {
          act: (_ctx, _session, payload) => {
            calls.push(payload as number);
          },
        },
      }),
      { maxCommandsPerTick: 1 },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();

    sendCommand(server, conn, "act", 1);
    sendCommand(server, conn, "act", 2);
    expect(conn.sent).toEqual([]);

    server.step();
    expect(calls).toEqual([1]);
    expect(conn.parsed().filter((message) => message.type === "commandResult")).toEqual([]);
    expect(conn.parsed().filter((message) => message.type === "error")).toEqual([]);
  });

  it("sends no commandResult for commands without requestId", () => {
    const server = makeServer(
      makeGame({
        commands: {
          ok: () => {},
          bad: () => {
            throw new Error("boom");
          },
        },
      }),
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();

    sendCommand(server, conn, "ok");
    sendCommand(server, conn, "unknown");
    sendCommand(server, conn, "bad");
    server.step();

    const parsed = conn.parsed();
    expect(parsed.filter((message) => message.type === "commandResult")).toEqual([]);
    expect(parsed.filter((message) => message.type === "error")).toEqual([
      {
        type: "error",
        code: "unknown_command",
        message: 'Unknown command "unknown"',
      },
    ]);
  });

  it("preserves FIFO order and matches each result to its requestId", () => {
    const order: number[] = [];
    const server = makeServer(
      makeGame({
        commands: {
          first: (_ctx, _session, payload) => {
            order.push(payload as number);
          },
          second: (_ctx, _session, payload) => {
            order.push(payload as number);
          },
        },
      }),
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.clear();

    clientSend(server, conn, {
      type: "command",
      name: "first",
      payload: 1,
      requestId: "req-a",
    });
    clientSend(server, conn, {
      type: "command",
      name: "second",
      payload: 2,
      requestId: "req-b",
    });
    clientSend(server, conn, { type: "command", name: "first", payload: 3 });
    clientSend(server, conn, {
      type: "command",
      name: "second",
      payload: 4,
      requestId: "req-c",
    });
    server.step();

    expect(order).toEqual([1, 2, 3, 4]);
    const results = conn.parsed().filter((message) => message.type === "commandResult");
    expect(results).toEqual([
      {
        type: "commandResult",
        requestId: "req-a",
        name: "first",
        ok: true,
        tick: 1,
      },
      {
        type: "commandResult",
        requestId: "req-b",
        name: "second",
        ok: true,
        tick: 1,
      },
      {
        type: "commandResult",
        requestId: "req-c",
        name: "second",
        ok: true,
        tick: 1,
      },
    ]);
  });

  it("sends each commandResult only to the originating connection", () => {
    const server = makeServer(
      makeGame({
        commands: {
          act: () => {},
        },
      }),
    );
    const alice = new FakeConnection("alice");
    join(server, alice, "alice");
    const bob = new FakeConnection("bob");
    join(server, bob, "bob");
    alice.clear();
    bob.clear();

    clientSend(server, alice, { type: "command", name: "act", requestId: "alice-req" });
    clientSend(server, bob, { type: "command", name: "act", requestId: "bob-req" });
    server.step();

    expect(
      alice.parsed().filter((message) => message.type === "commandResult"),
    ).toEqual([
      {
        type: "commandResult",
        requestId: "alice-req",
        name: "act",
        ok: true,
        tick: 1,
      },
    ]);
    expect(bob.parsed().filter((message) => message.type === "commandResult")).toEqual([
      {
        type: "commandResult",
        requestId: "bob-req",
        name: "act",
        ok: true,
        tick: 1,
      },
    ]);
  });

  it("does not crash a step when sending a commandResult fails", () => {
    const logs = recordingLogger();
    const server = makeServer(
      makeGame({
        commands: {
          act: () => {},
        },
      }),
      { logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    conn.failSend = new Error("socket gone");
    clientSend(server, conn, { type: "command", name: "act", requestId: "req-fail" });

    expect(() => server.step()).not.toThrow();
    expect(server.tick).toBe(1);
    expect(logs.errors.length).toBeGreaterThan(0);
    expect(logs.errors.every((entry) => entry.fields?.connectionId === "conn-1")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Systems, tick and context
// ---------------------------------------------------------------------------

describe("systems, tick and context", () => {
  it("runs systems in declared order after commands on the advanced tick", () => {
    const order: string[] = [];
    let ctxRef: GameContext | undefined;
    let systemWorld: World | undefined;
    const server = makeServer(
      makeGame({
        onJoin(ctx) {
          ctxRef = ctx;
        },
        commands: {
          c: (ctx) => {
            order.push(`cmd@${ctx.tick}`);
          },
        },
        systems: [
          (ctx) => {
            order.push(`sys1@${ctx.tick}`);
          },
          (ctx) => {
            order.push(`sys2@${ctx.tick}`);
            systemWorld = ctx.world;
            expect(ctx.dtMs).toBe(50);
            expect(ctx.tickRate).toBe(20);
            expect(ctx.worldId).toBe("world-1");
          },
        ],
      }),
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    sendCommand(server, conn, "c");
    server.step();

    expect(order).toEqual(["cmd@1", "sys1@1", "sys2@1"]);
    expect(systemWorld).toBe(server.world);
    expect(ctxRef?.tick).toBe(1);

    server.step();
    expect(order).toEqual(["cmd@1", "sys1@1", "sys2@1", "sys1@2", "sys2@2"]);
    expect(ctxRef?.tick).toBe(2);
  });

  it("logs throwing systems and keeps running the rest and the sync phase", () => {
    const logs = recordingLogger();
    const order: string[] = [];
    const server = makeServer(
      makeGame({
        onJoin(ctx, session) {
          const eid = ctx.world.createEntity("avatar", {
            transform: { x: 0, y: 0, space: "map" },
          });
          ctx.bindEntity(session.sessionId, eid);
        },
        systems: [
          () => {
            order.push("first");
            throw new Error("system boom");
          },
          (ctx) => {
            order.push(`second:${ctx.tick}`);
            ctx.world.createEntity("spawned", {
              transform: { x: 1, y: 0, space: "map" },
            });
          },
          () => {
            order.push("third");
          },
        ],
      }),
      { logger: logs.logger },
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.step();

    expect(order).toEqual(["first", "second:1", "third"]);
    expect(logs.errors).toHaveLength(1);
    expect(String(logs.errors[0]?.fields?.error)).toContain("system boom");
    const state = lastState(conn);
    expect(state.full).toBe(true);
    expect(sortedUpsertIds(state)).toEqual([1, 2]);
    expect(state.upsert["2"]).toMatchObject({
      id: 2,
      kind: "spawned",
      transform: { x: 1, y: 0, space: "map" },
    });
  });

  it("unbinds a session whose entity vanished and syncs the removal before rebinding", () => {
    let ctxRef: GameContext | undefined;
    const server = makeServer(
      makeGame({
        onJoin(ctx, session) {
          ctxRef = ctx;
          const eid = ctx.world.createEntity("avatar", {
            transform: { x: 0, y: 0, space: "map" },
            components: [[PublicValue, 1]],
          });
          ctx.bindEntity(session.sessionId, eid);
        },
      }),
    );
    const conn = new FakeConnection();
    const welcome = join(server, conn, "alice");
    expect(welcome.entityId).toBe(1);
    server.step();
    expect(conn.parsed().map((message) => message.type)).toEqual(["welcome", "state"]);
    conn.clear();

    server.world.destroyEntity(1);
    expect(ctxRef?.getSession("s1")?.entityId).toBe(1);
    server.step();
    expect(ctxRef?.getSession("s1")?.entityId).toBeNull();
    expect(server.listSessions()[0]?.entityId).toBeNull();
    const state = lastState(conn);
    expect(state.full).toBeUndefined();
    expect(state.upsert).toEqual({});
    expect(state.remove).toEqual([1]);

    const replacement = server.world.createEntity("avatar", {
      transform: { x: 0, y: 0, space: "map" },
    });
    ctxRef?.bindEntity("s1", replacement);
    conn.clear();
    server.step();
    const state2 = lastState(conn);
    expect(Object.keys(state2.upsert)).toEqual([String(replacement)]);
    expect(state2.remove).toEqual([]);
  });

  it("returns live, sorted session views and live context getters", () => {
    let ctxRef: GameContext | undefined;
    const views: SessionInfo[] = [];
    const server = makeServer(
      makeGame({
        onJoin(ctx, session) {
          ctxRef = ctx;
          views.push(session);
        },
      }),
    );
    const c1 = new FakeConnection("c1");
    const w1 = join(server, c1, "alice");
    const c2 = new FakeConnection("c2");
    const w2 = join(server, c2, "bob");
    const c3 = new FakeConnection("c3");
    const w3 = join(server, c3, "carol");
    expect([w1.sessionId, w2.sessionId, w3.sessionId]).toEqual(["s1", "s2", "s3"]);

    const listed = ctxRef!.listSessions();
    expect(listed.map((session) => session.sessionId)).toEqual(["s1", "s2", "s3"]);
    expect(listed[0]).toBe(views[0]);
    expect(listed[1]).toBe(views[1]);
    expect(listed[2]).toBe(views[2]);
    listed.reverse();
    expect(ctxRef!.listSessions().map((session) => session.sessionId)).toEqual(["s1", "s2", "s3"]);
    expect(ctxRef!.getSession("s2")).toBe(views[1]);
    expect(ctxRef!.getSession("nope")).toBeUndefined();

    const eid = server.world.createEntity("avatar");
    ctxRef!.bindEntity("s2", eid);
    expect(views[1]?.entityId).toBe(eid);
    expect(ctxRef!.getSession("s2")?.entityId).toBe(eid);
    expect(ctxRef!.listSessions()[1]?.entityId).toBe(eid);

    server.detachConnection(c2);
    expect(ctxRef!.listSessions().map((session) => session.sessionId)).toEqual(["s1", "s3"]);
    expect(ctxRef!.getSession("s2")).toBeUndefined();

    expect(ctxRef!.tick).toBe(0);
    server.step();
    expect(ctxRef!.tick).toBe(1);

    const c4 = new FakeConnection("c4");
    const w4 = join(server, c4, "dave");
    expect(w4.tick).toBe(1);
    expect(ctxRef!.getSession("s4")?.connectedAtTick).toBe(1);
  });

  it("queues events with emitTo/emitAll, attaches them to state, and clears them", () => {
    let ctxRef: GameContext | undefined;
    const server = makeServer(
      makeGame({
        onJoin(ctx) {
          ctxRef = ctx;
        },
      }),
    );
    const c1 = new FakeConnection("c1");
    join(server, c1, "alice");
    const c2 = new FakeConnection("c2");
    join(server, c2, "bob");
    server.step();
    expect(lastState(c1).full).toBe(true);
    expect(lastState(c1).events).toBeUndefined();
    expect(lastState(c2).events).toBeUndefined();
    c1.clear();
    c2.clear();

    ctxRef!.emitTo("s1", "notice", { text: "hi" });
    ctxRef!.emitTo("s1", "flag");
    ctxRef!.emitTo("missing", "ignored", 1);
    server.step();

    expect(c2.sent).toEqual([]);
    const eventState = lastState(c1);
    expect(eventState.tick).toBe(2);
    expect(eventState.full).toBeUndefined();
    expect(eventState.upsert).toEqual({});
    expect(eventState.remove).toEqual([]);
    expect(eventState.events).toEqual([{ name: "notice", payload: { text: "hi" } }, { name: "flag" }]);
    expect(eventState.events[1]).not.toHaveProperty("payload");

    c1.clear();
    server.step();
    expect(c1.sent).toEqual([]);

    ctxRef!.emitAll("broadcast", 0);
    ctxRef!.emitAll("no-payload");
    server.step();
    for (const conn of [c1, c2]) {
      const state = lastState(conn);
      expect(state.full).toBeUndefined();
      expect(state.upsert).toEqual({});
      expect(state.remove).toEqual([]);
      expect(state.events).toEqual([
        { name: "broadcast", payload: 0 },
        { name: "no-payload" },
      ]);
    }
    c1.clear();
    c2.clear();
    server.step();
    expect(c1.sent).toEqual([]);
    expect(c2.sent).toEqual([]);

    // Events queued before the first step are attached to the full state.
    const c3 = new FakeConnection("c3");
    join(server, c3, "carol");
    ctxRef!.emitTo("s3", "on-join-event", null);
    server.step();
    const firstState = lastState(c3);
    expect(firstState.full).toBe(true);
    expect(firstState.upsert).toEqual({});
    expect(firstState.remove).toEqual([]);
    expect(firstState.events).toEqual([{ name: "on-join-event", payload: null }]);
  });

  it("validates event names on emitTo and emitAll", () => {
    let ctxRef: GameContext | undefined;
    const server = makeServer(
      makeGame({
        onJoin(ctx) {
          ctxRef = ctx;
        },
      }),
    );
    const conn = new FakeConnection();
    join(server, conn, "alice");

    expect(() => ctxRef!.emitTo("s1", "")).toThrow(/event name/);
    expect(() => ctxRef!.emitTo("s1", 5 as unknown as string)).toThrow(/event name/);
    expect(() => ctxRef!.emitTo("missing", "")).toThrow(/event name/);
    expect(() => ctxRef!.emitAll("")).toThrow(/event name/);
    expect(() => ctxRef!.emitAll(null as unknown as string)).toThrow(/event name/);

    server.step();
    expect(lastState(conn).events).toBeUndefined();
  });

  it("delivers events emitted inside command handlers in the same tick's state", () => {
    const server = makeServer(
      makeGame({
        commands: {
          shout: (ctx, session, payload) => {
            ctx.emitTo(session.sessionId, "echo", payload);
            ctx.emitAll("everyone", payload);
          },
        },
      }),
    );
    const alice = new FakeConnection("alice");
    join(server, alice, "alice");
    const bob = new FakeConnection("bob");
    join(server, bob, "bob");
    server.step();
    alice.clear();
    bob.clear();

    sendCommand(server, alice, "shout", 7);
    server.step();
    const aliceState = lastState(alice);
    expect(aliceState.upsert).toEqual({});
    expect(aliceState.remove).toEqual([]);
    expect(aliceState.events).toEqual([
      { name: "echo", payload: 7 },
      { name: "everyone", payload: 7 },
    ]);
    const bobState = lastState(bob);
    expect(bobState.upsert).toEqual({});
    expect(bobState.remove).toEqual([]);
    expect(bobState.events).toEqual([{ name: "everyone", payload: 7 }]);
  });
});

// ---------------------------------------------------------------------------
// Visibility and state sync
// ---------------------------------------------------------------------------

describe("visibility and state sync", () => {
  it("sends a full initial state filtered by area of interest, globals, and replication policy", () => {
    const server = makeServer(makeGame(), { viewRadius: 10 });
    const world = server.world;
    const aliceEntity = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [
        [PublicValue, 1],
        [OwnerValue, "alice-secret"],
        [ServerOnly, { note: "hidden" }],
      ],
    });
    const bobEntity = world.createEntity("hero", {
      ownerKey: "bob",
      transform: { x: 5, y: 0, space: "map" },
      components: [
        [PublicValue, 2],
        [OwnerValue, "bob-secret"],
      ],
    });
    const near = world.createEntity("prop", {
      transform: { x: 3, y: 4, space: "map" },
      components: [
        [PublicValue, 3],
        [Stats, { hp: 9 }],
      ],
    });
    const boundary = world.createEntity("prop", {
      transform: { x: 6, y: 8, space: "map" },
      components: [[PublicValue, 4]],
    });
    const far = world.createEntity("prop", {
      transform: { x: 40, y: 0, space: "map" },
      components: [[PublicValue, 5]],
    });
    const otherSpace = world.createEntity("prop", {
      transform: { x: 1, y: 0, space: "other" },
      components: [[PublicValue, 6]],
    });
    const globalPublic = world.createEntity("sign", {
      components: [[PublicValue, 7]],
    });
    const globalOwnedByOffline = world.createEntity("sign", {
      ownerKey: "carol",
      components: [
        [PublicValue, 8],
        [OwnerValue, "carol-sign"],
      ],
    });
    const globalOwnerOnly = world.createEntity("token", {
      ownerKey: "dave",
      components: [[OwnerValue, "only-dave"]],
    });
    const globalEmpty = world.createEntity("marker", {
      components: [[ServerOnly, { note: "nope" }]],
    });
    const spatialNoReplicated = world.createEntity("anchor", {
      transform: { x: 1, y: 1, space: "map" },
      components: [[ServerOnly, { note: "kv" }]],
    });

    const aliceConn = new FakeConnection("alice");
    const aliceWelcome = join(server, aliceConn, "alice");
    expect(aliceWelcome.entityId).toBe(aliceEntity);
    const bobConn = new FakeConnection("bob");
    const bobWelcome = join(server, bobConn, "bob");
    expect(bobWelcome.entityId).toBe(bobEntity);

    server.step();
    const aliceState = lastState(aliceConn);
    const bobState = lastState(bobConn);
    expect(aliceState).toMatchObject({ type: "state", tick: 1, full: true, remove: [] });
    expect(bobState).toMatchObject({ type: "state", tick: 1, full: true, remove: [] });

    // Alice at (0,0): self, bob, near, boundary (inclusive), globals with
    // replicated data, and the transformed entity with no replicated components.
    expect(sortedUpsertIds(aliceState)).toEqual(
      [
        aliceEntity,
        bobEntity,
        near,
        boundary,
        globalPublic,
        globalOwnedByOffline,
        spatialNoReplicated,
      ].sort((a, b) => a - b),
    );
    expect(aliceState.upsert[String(far)]).toBeUndefined();
    expect(aliceState.upsert[String(otherSpace)]).toBeUndefined();
    expect(aliceState.upsert[String(globalEmpty)]).toBeUndefined();
    expect(aliceState.upsert[String(globalOwnerOnly)]).toBeUndefined();

    // Bob at (5,0): sees Alice, near, boundary, globals with public data, and the
    // transformed no-component entity; owner-only data is hidden from him.
    expect(sortedUpsertIds(bobState)).toEqual(
      [
        aliceEntity,
        bobEntity,
        near,
        boundary,
        globalPublic,
        globalOwnedByOffline,
        spatialNoReplicated,
      ].sort((a, b) => a - b),
    );
    expect(bobState.upsert[String(far)]).toBeUndefined();
    expect(bobState.upsert[String(otherSpace)]).toBeUndefined();
    expect(bobState.upsert[String(globalOwnerOnly)]).toBeUndefined();
    expect(bobState.upsert[String(globalEmpty)]).toBeUndefined();

    // Self sees its own owner-only component; non-owners do not.
    expect(aliceState.upsert[String(aliceEntity)]).toEqual({
      id: aliceEntity,
      kind: "hero",
      transform: { x: 0, y: 0, space: "map" },
      components: { PublicValue: 1, OwnerValue: "alice-secret" },
    });
    expect(bobState.upsert[String(aliceEntity)]).toEqual({
      id: aliceEntity,
      kind: "hero",
      transform: { x: 0, y: 0, space: "map" },
      components: { PublicValue: 1 },
    });
    expect(aliceState.upsert[String(bobEntity)]).toEqual({
      id: bobEntity,
      kind: "hero",
      transform: { x: 5, y: 0, space: "map" },
      components: { PublicValue: 2 },
    });
    expect(bobState.upsert[String(bobEntity)]).toEqual({
      id: bobEntity,
      kind: "hero",
      transform: { x: 5, y: 0, space: "map" },
      components: { PublicValue: 2, OwnerValue: "bob-secret" },
    });

    // Owner-only components on a global entity are hidden from non-owners, and
    // an entity with only excluded components is omitted entirely; global wire
    // entities carry no transform key.
    expect(aliceState.upsert[String(globalOwnedByOffline)]).toEqual({
      id: globalOwnedByOffline,
      kind: "sign",
      components: { PublicValue: 8 },
    });
    expect(bobState.upsert[String(globalOwnedByOffline)]).toEqual({
      id: globalOwnedByOffline,
      kind: "sign",
      components: { PublicValue: 8 },
    });
    expect(aliceState.upsert[String(globalOwnedByOffline)]).not.toHaveProperty("transform");

    // Server-only data is never sent; spatial entities with no replicated
    // components still send their transform.
    expect(aliceState.upsert[String(aliceEntity)]).not.toHaveProperty("ownerKey");
    expect(aliceState.upsert[String(aliceEntity)].components).not.toHaveProperty("ServerOnly");
    expect(aliceState.upsert[String(spatialNoReplicated)]).toEqual({
      id: spatialNoReplicated,
      kind: "anchor",
      transform: { x: 1, y: 1, space: "map" },
      components: {},
    });
    expect(aliceState.upsert[String(near)]).toEqual({
      id: near,
      kind: "prop",
      transform: { x: 3, y: 4, space: "map" },
      components: { PublicValue: 3, Stats: { hp: 9 } },
    });
  });

  it("shows only globals and the own entity when the session has no bound transform", () => {
    let ctxRef: GameContext | undefined;
    const server = makeServer(
      makeGame({
        onJoin(ctx) {
          ctxRef = ctx;
        },
      }),
      { viewRadius: 100 },
    );
    const world = server.world;
    const spatial = world.createEntity("prop", {
      transform: { x: 1, y: 1, space: "map" },
      components: [[PublicValue, 1]],
    });
    const global = world.createEntity("sign", {
      components: [[PublicValue, 2]],
    });
    const ownerGlobal = world.createEntity("token", {
      components: [[OwnerValue, "mine"]],
    });

    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.step();
    let state = lastState(conn);
    expect(state.full).toBe(true);
    expect(sortedUpsertIds(state)).toEqual([global]);
    expect(state.upsert[String(spatial)]).toBeUndefined();
    expect(state.upsert[String(ownerGlobal)]).toBeUndefined();

    // Binding a global entity makes it the own entity (owner-only data now shown)
    // but still does not enable spatial visibility because it has no transform.
    ctxRef!.bindEntity("s1", ownerGlobal);
    conn.clear();
    server.step();
    state = lastState(conn);
    expect(state.remove).toEqual([]);
    expect(state.upsert[String(ownerGlobal)]).toEqual({
      id: ownerGlobal,
      kind: "token",
      components: { OwnerValue: "mine" },
    });
    expect(state.upsert[String(spatial)]).toBeUndefined();
    expect(state.upsert[String(global)]).toBeUndefined();
  });

  it("sends deltas only for changed entities and ignores steps with no changes", () => {
    let ctxRef: GameContext | undefined;
    const game = makeGame({
      onJoin(ctx) {
        ctxRef = ctx;
      },
    });
    const server = makeServer(game, { viewRadius: 20 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [
        [PublicValue, 1],
        [Stats, { hp: 10 }],
        [ServerOnly, { note: "v1" }],
      ],
    });
    const mover = world.createEntity("npc", {
      transform: { x: 2, y: 0, space: "map" },
      components: [[PublicValue, 2]],
    });
    const conn = new FakeConnection();
    const welcome = join(server, conn, "alice");
    expect(welcome.entityId).toBe(avatar);

    server.step();
    const full = lastState(conn);
    expect(full.full).toBe(true);
    expect(sortedUpsertIds(full)).toEqual([avatar, mover]);
    conn.clear();

    server.step();
    expect(conn.sent).toEqual([]);

    // Transform change: only the moved entity is sent.
    world.updateTransform(mover, { x: 3 });
    server.step();
    let delta = lastState(conn);
    expect(delta.full).toBeUndefined();
    expect(delta).toMatchObject({ type: "state", tick: 3, remove: [] });
    expect(Object.keys(delta.upsert)).toEqual([String(mover)]);
    expect(delta.upsert[String(mover)]).toEqual({
      id: mover,
      kind: "npc",
      transform: { x: 3, y: 0, space: "map" },
      components: { PublicValue: 2 },
    });
    conn.clear();

    // In-place mutation of a replicated component object is detected.
    const stats = world.getComponent(avatar, Stats)!;
    stats.hp = 4;
    server.step();
    delta = lastState(conn);
    expect(Object.keys(delta.upsert)).toEqual([String(avatar)]);
    expect(delta.upsert[String(avatar)]).toMatchObject({
      id: avatar,
      components: { PublicValue: 1, Stats: { hp: 4 } },
    });
    conn.clear();

    // Mutating a server-only component does not change the wire state.
    world.getComponent(avatar, ServerOnly)!.note = "v2";
    server.step();
    expect(conn.sent).toEqual([]);

    world.setComponent(mover, PublicValue, 9);
    server.step();
    delta = lastState(conn);
    expect(delta.tick).toBe(6);
    expect(Object.keys(delta.upsert)).toEqual([String(mover)]);
    expect(delta.upsert[String(mover)].components).toEqual({ PublicValue: 9 });
    expect(ctxRef?.getSession("s1")?.entityId).toBe(avatar);
  });

  it("removes entities that leave view, change space, or are destroyed, and re-adds them on return", () => {
    const server = makeServer(makeGame(), { viewRadius: 5 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const target = world.createEntity("target", {
      transform: { x: 4, y: 0, space: "map" },
      components: [[PublicValue, 2]],
    });
    world.createEntity("other", {
      transform: { x: 0, y: 0, space: "other" },
      components: [[PublicValue, 3]],
    });
    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.step();
    let state = lastState(conn);
    expect(sortedUpsertIds(state)).toEqual([avatar, target]);
    conn.clear();

    world.updateTransform(target, { x: 6, y: 0 });
    server.step();
    state = lastState(conn);
    expect(state.upsert).toEqual({});
    expect(state.remove).toEqual([target]);
    conn.clear();

    server.step();
    expect(conn.sent).toEqual([]);

    world.updateTransform(target, { x: 4, y: 0 });
    server.step();
    state = lastState(conn);
    expect(state.remove).toEqual([]);
    expect(Object.keys(state.upsert)).toEqual([String(target)]);
    conn.clear();

    world.setTransform(target, { x: 0, y: 0, space: "other" });
    server.step();
    state = lastState(conn);
    expect(state.upsert).toEqual({});
    expect(state.remove).toEqual([target]);
    conn.clear();

    world.destroyEntity(target);
    server.step();
    expect(conn.sent).toEqual([]);

    const prop = world.createEntity("prop", {
      transform: { x: 1, y: 0, space: "map" },
      components: [[PublicValue, 4]],
    });
    server.step();
    state = lastState(conn);
    expect(Object.keys(state.upsert)).toEqual([String(prop)]);
    conn.clear();

    world.destroyEntity(prop);
    server.step();
    state = lastState(conn);
    expect(state.remove).toEqual([prop]);
    expect(state.upsert).toEqual({});
  });

  it("handles ownership transfer and owner-only components becoming excluded", () => {
    const server = makeServer(makeGame());
    const world = server.world;
    const token = world.createEntity("token", {
      ownerKey: "alice",
      components: [[OwnerValue, "secret"]],
    });
    const alice = new FakeConnection("alice");
    join(server, alice, "alice");
    const bob = new FakeConnection("bob");
    join(server, bob, "bob");
    server.step();
    expect(sortedUpsertIds(lastState(alice))).toEqual([token]);
    expect(sortedUpsertIds(lastState(bob))).toEqual([]);
    alice.clear();
    bob.clear();

    world.setOwnerKey(token, "bob");
    server.step();
    let aliceState = lastState(alice);
    expect(aliceState.remove).toEqual([token]);
    expect(aliceState.upsert).toEqual({});
    let bobState = lastState(bob);
    expect(Object.keys(bobState.upsert)).toEqual([String(token)]);
    expect(bobState.upsert[String(token)]).toEqual({
      id: token,
      kind: "token",
      components: { OwnerValue: "secret" },
    });
    expect(bobState.remove).toEqual([]);
    alice.clear();
    bob.clear();

    world.removeComponent(token, OwnerValue);
    server.step();
    bobState = lastState(bob);
    expect(bobState.remove).toEqual([token]);
    expect(bobState.upsert).toEqual({});
    expect(alice.sent).toEqual([]);
  });

  it("supports radius Infinity within the same space and inclusive finite boundaries", () => {
    const server = makeServer(makeGame(), { viewRadius: Infinity });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const farSameSpace = world.createEntity("far", {
      transform: { x: 100_000, y: -50_000, space: "map" },
      components: [[PublicValue, 2]],
    });
    const otherSpace = world.createEntity("elsewhere", {
      transform: { x: 0, y: 0, space: "other" },
      components: [[PublicValue, 3]],
    });
    const conn = new FakeConnection();
    join(server, conn, "alice");
    server.step();
    const state = lastState(conn);
    expect(sortedUpsertIds(state)).toEqual([avatar, farSameSpace]);
    expect(state.upsert[String(otherSpace)]).toBeUndefined();

    const server2 = makeServer(makeGame(), { viewRadius: 5 });
    const world2 = server2.world;
    const avatar2 = world2.createEntity("hero", {
      ownerKey: "bob",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const onBoundary = world2.createEntity("edge", {
      transform: { x: 3, y: 4, space: "map" },
      components: [[PublicValue, 2]],
    });
    const justOutside = world2.createEntity("out", {
      transform: { x: 5.0001, y: 0, space: "map" },
      components: [[PublicValue, 3]],
    });
    const conn2 = new FakeConnection("c2");
    join(server2, conn2, "bob");
    server2.step();
    const state2 = lastState(conn2);
    expect(sortedUpsertIds(state2)).toEqual([avatar2, onBoundary]);
    expect(state2.upsert[String(justOutside)]).toBeUndefined();
  });

  it("logs send failures without crashing step or starving other sessions", () => {
    const logs = recordingLogger();
    const server = makeServer(makeGame(), { logger: logs.logger });
    const bad = new FakeConnection("bad");
    const good = new FakeConnection("good");
    join(server, bad, "alice");
    join(server, good, "bob");
    bad.failSend = new Error("socket closed");

    expect(() => server.step()).not.toThrow();
    expect(logs.errors.length).toBeGreaterThanOrEqual(1);
    expect(good.parsed().some((message) => message.type === "state" && message.full === true)).toBe(
      true,
    );
    expect(bad.closed).toBe(false);
  });

  it("logs an unexpected sync-phase exception without crashing step or losing sessions", () => {
    const logs = recordingLogger();
    const server = makeServer(makeGame(), { logger: logs.logger });
    const conn = new FakeConnection();
    join(server, conn, "alice");
    const spy = vi.spyOn(server.world, "entityIds").mockImplementationOnce(() => {
      throw new Error("sync boom");
    });

    expect(() => server.step()).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(server.tick).toBe(1);
    expect(logs.errors).toHaveLength(1);
    expect(String(logs.errors[0]?.fields?.error)).toContain("sync boom");
    spy.mockRestore();

    server.step();
    expect(lastState(conn).full).toBe(true);
    expect(lastState(conn).tick).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Spatial-index area of interest
// ---------------------------------------------------------------------------

describe("spatial-index area of interest", () => {
  it("isolates spaces via the spatial index while still sending globals and self", () => {
    const server = makeServer(makeGame(), { viewRadius: 10 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "space-a" },
      components: [[PublicValue, 1]],
    });
    const nearbyA = world.createEntity("prop", {
      transform: { x: 3, y: 4, space: "space-a" },
      components: [[PublicValue, 2]],
    });
    const farA = world.createEntity("prop", {
      transform: { x: 11, y: 0, space: "space-a" },
      components: [[PublicValue, 3]],
    });
    const sameCoordsB = world.createEntity("prop", {
      transform: { x: 0, y: 0, space: "space-b" },
      components: [[PublicValue, 4]],
    });
    const closeB = world.createEntity("prop", {
      transform: { x: 1, y: 0, space: "space-b" },
      components: [[PublicValue, 5]],
    });
    const globalSign = world.createEntity("sign", {
      components: [[PublicValue, 6]],
    });

    const conn = new FakeConnection("alice");
    const welcome = join(server, conn, "alice");
    expect(welcome.entityId).toBe(avatar);
    server.step();
    const state = lastState(conn);
    expect(state.full).toBe(true);
    expect(sortedUpsertIds(state)).toEqual([avatar, nearbyA, globalSign].sort((a, b) => a - b));
    expect(state.upsert[String(farA)]).toBeUndefined();
    expect(state.upsert[String(sameCoordsB)]).toBeUndefined();
    expect(state.upsert[String(closeB)]).toBeUndefined();
  });

  it("shows only globals and self without a viewer transform, then picks up and drops targets", () => {
    const server = makeServer(makeGame(), { viewRadius: 5 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      components: [[PublicValue, 1]],
    });
    const target = world.createEntity("target", {
      transform: { x: 4, y: 0, space: "map" },
      components: [[PublicValue, 2]],
    });
    const global = world.createEntity("sign", {
      components: [[PublicValue, 3]],
    });
    const otherSpace = world.createEntity("other", {
      transform: { x: 1, y: 0, space: "other" },
      components: [[PublicValue, 4]],
    });

    const conn = new FakeConnection("alice");
    expect(join(server, conn, "alice").entityId).toBe(avatar);
    server.step();
    let state = lastState(conn);
    expect(state.full).toBe(true);
    expect(sortedUpsertIds(state)).toEqual([avatar, global].sort((a, b) => a - b));
    expect(state.upsert[String(target)]).toBeUndefined();
    expect(state.upsert[String(otherSpace)]).toBeUndefined();
    conn.clear();

    // The viewer gains a transform: its own wire changes and target enters view.
    world.setTransform(avatar, { x: 0, y: 0, space: "map" });
    server.step();
    state = lastState(conn);
    expect(state.full).toBeUndefined();
    expect(state.remove).toEqual([]);
    expect(sortedUpsertIds(state)).toEqual([avatar, target].sort((a, b) => a - b));
    expect(state.upsert[String(target)].transform).toEqual({ x: 4, y: 0, space: "map" });
    conn.clear();

    // Target leaves the radius: delta remove.
    world.updateTransform(target, { x: 6, y: 0 });
    server.step();
    state = lastState(conn);
    expect(state.upsert).toEqual({});
    expect(state.remove).toEqual([target]);
    conn.clear();

    // Target returns to the inclusive boundary: delta upsert.
    world.updateTransform(target, { x: 5, y: 0 });
    server.step();
    state = lastState(conn);
    expect(state.remove).toEqual([]);
    expect(Object.keys(state.upsert)).toEqual([String(target)]);
  });

  it("excludes entities outside radius and keeps the boundary inclusive", () => {
    const server = makeServer(makeGame(), { viewRadius: 5 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const onBoundary = world.createEntity("edge", {
      transform: { x: 3, y: 4, space: "map" },
      components: [[PublicValue, 2]],
    });
    const negativeBoundary = world.createEntity("edge-neg", {
      transform: { x: 0, y: -5, space: "map" },
      components: [[PublicValue, 3]],
    });
    const justOutside = world.createEntity("out", {
      transform: { x: 5.0001, y: 0, space: "map" },
      components: [[PublicValue, 4]],
    });
    const diagonalOutside = world.createEntity("out-diag", {
      transform: { x: 4, y: 4, space: "map" },
      components: [[PublicValue, 5]],
    });

    const conn = new FakeConnection("alice");
    join(server, conn, "alice");
    server.step();
    const state = lastState(conn);
    expect(sortedUpsertIds(state)).toEqual(
      [avatar, onBoundary, negativeBoundary].sort((a, b) => a - b),
    );
    expect(state.upsert[String(justOutside)]).toBeUndefined();
    expect(state.upsert[String(diagonalOutside)]).toBeUndefined();
  });

  it("queries the world spatial index per session and skips queries without a viewer transform", () => {
    const server = makeServer(makeGame(), { viewRadius: 10 });
    const world = server.world;
    world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 2, y: 3, space: "map" },
      components: [[PublicValue, 1]],
    });
    world.createEntity("far", {
      transform: { x: 100, y: 100, space: "other" },
      components: [[PublicValue, 2]],
    });
    const querySpy = vi.spyOn(world, "queryRadius");
    const spaceSpy = vi.spyOn(world, "entitiesInSpace");
    const conn = new FakeConnection("alice");
    join(server, conn, "alice");
    server.step();
    expect(querySpy.mock.calls.length).toBeGreaterThan(0);
    expect(querySpy).toHaveBeenCalledWith("map", 2, 3, 10);
    expect(spaceSpy).not.toHaveBeenCalled();
    querySpy.mockRestore();
    spaceSpy.mockRestore();

    const infinite = makeServer(makeGame(), { viewRadius: Infinity });
    const infiniteWorld = infinite.world;
    infiniteWorld.createEntity("hero", {
      ownerKey: "bob",
      transform: { x: 4, y: 5, space: "arena" },
      components: [[PublicValue, 1]],
    });
    const infiniteQuerySpy = vi.spyOn(infiniteWorld, "queryRadius");
    const entitiesInSpaceSpy = vi.spyOn(infiniteWorld, "entitiesInSpace");
    join(infinite, new FakeConnection("bob"), "bob");
    infinite.step();
    expect(entitiesInSpaceSpy.mock.calls.length).toBeGreaterThan(0);
    expect(entitiesInSpaceSpy).toHaveBeenCalledWith("arena");
    expect(infiniteQuerySpy).not.toHaveBeenCalled();
    infiniteQuerySpy.mockRestore();
    entitiesInSpaceSpy.mockRestore();

    const withoutViewer = makeServer(makeGame(), { viewRadius: 10 });
    withoutViewer.world.createEntity("sign", { components: [[PublicValue, 1]] });
    const noQuerySpy = vi.spyOn(withoutViewer.world, "queryRadius");
    const noSpaceSpy = vi.spyOn(withoutViewer.world, "entitiesInSpace");
    join(withoutViewer, new FakeConnection("carol"), "carol");
    withoutViewer.step();
    expect(noQuerySpy).not.toHaveBeenCalled();
    expect(noSpaceSpy).not.toHaveBeenCalled();
    noQuerySpy.mockRestore();
    noSpaceSpy.mockRestore();
  });

  it("matches brute-force visibility across many entities and spaces while diffing deltas", () => {
    const RADIUS = 12;
    const server = makeServer(makeGame(), { viewRadius: RADIUS, cellSize: 8 });
    const world = server.world;
    const spaces = ["alpha", "beta", "gamma"] as const;
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 48271) % 2147483647;
      return seed;
    };

    const owners = ["alice", "bob", "carol"] as const;
    const viewerSpecs: Array<{ x: number; y: number; space: string }> = [
      { x: 0, y: 0, space: "alpha" },
      { x: 40, y: 10, space: "beta" },
      { x: -30, y: 25, space: "alpha" },
    ];
    const viewerIds = owners.map((owner, index) => {
      const spec = viewerSpecs[index]!;
      return world.createEntity("hero", {
        ownerKey: owner,
        transform: spec,
        components: [[PublicValue, 100 + index]],
      });
    });
    for (let index = 0; index < 5; index += 1) {
      world.createEntity("sign", { components: [[PublicValue, 1000 + index]] });
    }
    const spatialIds: number[] = [];
    for (let index = 0; index < 200; index += 1) {
      const space = spaces[next() % spaces.length]!;
      const x = (next() % 200) - 100;
      const y = (next() % 200) - 100;
      spatialIds.push(
        world.createEntity("prop", {
          transform: { x, y, space },
          components: [[PublicValue, index]],
        }),
      );
    }

    const conns = owners.map((owner, index) => {
      const conn = new FakeConnection(`stress-${index}`);
      expect(join(server, conn, owner).entityId).toBe(viewerIds[index]);
      return conn;
    });

    const bruteVisible = (viewerEntityId: number): number[] => {
      const viewer = world.getTransform(viewerEntityId);
      const result: number[] = [];
      for (const eid of world.entityIds()) {
        if (eid === viewerEntityId) {
          result.push(eid);
          continue;
        }
        const transform = world.getTransform(eid);
        if (transform === undefined) {
          result.push(eid);
          continue;
        }
        if (viewer === undefined || transform.space !== viewer.space) continue;
        const dx = transform.x - viewer.x;
        const dy = transform.y - viewer.y;
        if (dx * dx + dy * dy <= RADIUS * RADIUS) result.push(eid);
      }
      return result.sort((a, b) => a - b);
    };

    const previousVisible = new Map<number, Set<number>>();
    server.step();
    conns.forEach((conn, sessionIndex) => {
      const expected = bruteVisible(viewerIds[sessionIndex]!);
      const state = lastState(conn);
      expect(state.full).toBe(true);
      expect(sortedUpsertIds(state)).toEqual(expected);
      previousVisible.set(sessionIndex, new Set(expected));
      conn.clear();
    });

    for (let tickIndex = 0; tickIndex < 2; tickIndex += 1) {
      const changed = new Set<number>();
      for (let moveIndex = 0; moveIndex < 15; moveIndex += 1) {
        const eid = spatialIds[(tickIndex * 15 + moveIndex * 7) % spatialIds.length]!;
        if (!world.hasEntity(eid)) continue;
        const space = spaces[next() % spaces.length]!;
        const x = (next() % 220) - 110;
        const y = (next() % 220) - 110;
        world.updateTransform(eid, { x, y, space });
        changed.add(eid);
      }
      const created = world.createEntity("prop", {
        transform: { x: tickIndex, y: tickIndex, space: "alpha" },
        components: [[PublicValue, 900 + tickIndex]],
      });
      changed.add(created);
      const destroyed = spatialIds.pop();
      if (destroyed !== undefined && world.hasEntity(destroyed)) {
        world.destroyEntity(destroyed);
      }

      server.step();
      conns.forEach((conn, sessionIndex) => {
        const expected = bruteVisible(viewerIds[sessionIndex]!);
        const expectedSet = new Set(expected);
        const previous = previousVisible.get(sessionIndex)!;
        const expectedRemove = [...previous]
          .filter((eid) => !expectedSet.has(eid))
          .sort((a, b) => a - b);
        const expectedUpsert = expected
          .filter((eid) => !previous.has(eid) || changed.has(eid))
          .sort((a, b) => a - b);
        if (expectedRemove.length === 0 && expectedUpsert.length === 0) {
          expect(conn.parsed().filter((message) => message.type === "state")).toEqual([]);
        } else {
          const state = lastState(conn);
          expect(state.full).toBeUndefined();
          expect(state.remove).toEqual(expectedRemove);
          expect(sortedUpsertIds(state)).toEqual(expectedUpsert);
        }
        previousVisible.set(sessionIndex, expectedSet);
        conn.clear();
      });
    }
  });

  it("treats removeTransform as global visibility and hides transforms added far away", () => {
    const server = makeServer(makeGame(), { viewRadius: 5 });
    const world = server.world;
    const alice = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const bob = world.createEntity("hero", {
      ownerKey: "bob",
      transform: { x: 100, y: 0, space: "map" },
      components: [[PublicValue, 2]],
    });
    const drifter = world.createEntity("drifter", {
      transform: { x: 3, y: 0, space: "map" },
      components: [[PublicValue, 3]],
    });
    const aliceConn = new FakeConnection("alice");
    const bobConn = new FakeConnection("bob");
    join(server, aliceConn, "alice");
    join(server, bobConn, "bob");
    server.step();
    expect(sortedUpsertIds(lastState(aliceConn))).toEqual([alice, drifter]);
    expect(sortedUpsertIds(lastState(bobConn))).toEqual([bob]);
    aliceConn.clear();
    bobConn.clear();

    // Removing the transform makes the entity global and visible to everyone.
    expect(world.removeTransform(drifter)).toBe(true);
    server.step();
    const aliceState = lastState(aliceConn);
    expect(aliceState.remove).toEqual([]);
    expect(Object.keys(aliceState.upsert)).toEqual([String(drifter)]);
    expect(aliceState.upsert[String(drifter)]).toEqual({
      id: drifter,
      kind: "drifter",
      components: { PublicValue: 3 },
    });
    const bobState = lastState(bobConn);
    expect(bobState.remove).toEqual([]);
    expect(Object.keys(bobState.upsert)).toEqual([String(drifter)]);
    expect(bobState.upsert[String(drifter)]).not.toHaveProperty("transform");
    aliceConn.clear();
    bobConn.clear();

    // Adding a far transform removes it from both sessions' views.
    world.setTransform(drifter, { x: 50, y: 50, space: "elsewhere" });
    server.step();
    expect(lastState(aliceConn).upsert).toEqual({});
    expect(lastState(aliceConn).remove).toEqual([drifter]);
    expect(lastState(bobConn).upsert).toEqual({});
    expect(lastState(bobConn).remove).toEqual([drifter]);
    aliceConn.clear();
    bobConn.clear();

    // Moving it near Alice makes it visible only to Alice via a delta upsert.
    world.setTransform(drifter, { x: 4, y: 0, space: "map" });
    server.step();
    expect(lastState(aliceConn).remove).toEqual([]);
    expect(Object.keys(lastState(aliceConn).upsert)).toEqual([String(drifter)]);
    expect(bobConn.sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Canonical change detection regressions
// ---------------------------------------------------------------------------

describe("canonical change detection for replicated state", () => {
  const Detail = defineComponent<{
    nested: { a: number; b: number[] };
    flag?: boolean;
  }>("CanonicalDetail", { replicated: true });
  const Owned = defineComponent<{ secret: number }>("CanonicalOwned", {
    replicated: "owner",
  });

  function setup(): {
    server: WorldServer;
    world: World;
    avatar: number;
    alice: FakeConnection;
    bob: FakeConnection;
  } {
    const server = makeServer(
      makeGame({ components: [...ALL_COMPONENTS, Detail, Owned] }),
      { viewRadius: 20 },
    );
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [
        [PublicValue, 1],
        [Detail, { nested: { a: 1, b: [1, 2] }, flag: true }],
        [Owned, { secret: 1 }],
      ],
    });
    world.createEntity("watcher", {
      ownerKey: "bob",
      transform: { x: 1, y: 0, space: "map" },
      components: [[PublicValue, 99]],
    });
    const alice = new FakeConnection("alice");
    const bob = new FakeConnection("bob");
    join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    expect(lastState(alice).full).toBe(true);
    expect(lastState(bob).full).toBe(true);
    alice.clear();
    bob.clear();
    return { server, world, avatar, alice, bob };
  }

  it("does not bump versions for canonically equal replacements and detects nested/in-place changes", () => {
    const { server, world, avatar, alice, bob } = setup();

    // New object, reordered nested keys and an omitted optional key -> same canonical state.
    world.setComponent(avatar, Detail, {
      flag: true,
      nested: { b: [1, 2], a: 1 },
      ignored: undefined,
    } as unknown as { nested: { a: number; b: number[] }; flag?: boolean });
    server.step();
    expect(alice.sent).toEqual([]);
    expect(bob.sent).toEqual([]);

    // In-place nested mutation is detected and only the changed entity is upserted.
    const detail = world.getComponent(avatar, Detail)!;
    detail.nested.b.push(3);
    server.step();
    expect(Object.keys(lastState(alice).upsert)).toEqual([String(avatar)]);
    expect(lastState(alice).upsert[String(avatar)].components).toEqual({
      CanonicalDetail: { nested: { a: 1, b: [1, 2, 3] }, flag: true },
      CanonicalOwned: { secret: 1 },
      PublicValue: 1,
    });
    expect(Object.keys(lastState(bob).upsert)).toEqual([String(avatar)]);
    expect(lastState(bob).upsert[String(avatar)].components).toEqual({
      CanonicalDetail: { nested: { a: 1, b: [1, 2, 3] }, flag: true },
      PublicValue: 1,
    });
    alice.clear();
    bob.clear();

    // Unchanged entity keeps its version across repeated ticks (no deltas).
    server.step();
    server.step();
    expect(alice.sent).toEqual([]);
    expect(bob.sent).toEqual([]);
  });

  it("bumps versions for transform-only, owner-component and component-removal changes", () => {
    const { server, world, avatar, alice, bob } = setup();

    world.updateTransform(avatar, { x: 5 });
    server.step();
    expect(Object.keys(lastState(alice).upsert)).toEqual([String(avatar)]);
    expect(lastState(alice).upsert[String(avatar)].transform).toEqual({
      x: 5,
      y: 0,
      space: "map",
    });
    alice.clear();
    bob.clear();

    // Owner-only component value changes bump the shared entity version; the
    // non-owner still receives an upsert but never sees the owner component.
    world.setComponent(avatar, Owned, { secret: 2 });
    server.step();
    expect(lastState(alice).upsert[String(avatar)].components.CanonicalOwned).toEqual({
      secret: 2,
    });
    expect(Object.keys(lastState(bob).upsert)).toEqual([String(avatar)]);
    expect(lastState(bob).upsert[String(avatar)].components).not.toHaveProperty(
      "CanonicalOwned",
    );
    alice.clear();
    bob.clear();

    expect(world.removeComponent(avatar, Owned)).toBe(true);
    server.step();
    expect(lastState(alice).upsert[String(avatar)].components).not.toHaveProperty(
      "CanonicalOwned",
    );
    expect(Object.keys(lastState(bob).upsert)).toEqual([String(avatar)]);
    alice.clear();
    bob.clear();

    expect(world.removeComponent(avatar, Detail)).toBe(true);
    server.step();
    expect(lastState(alice).upsert[String(avatar)].components).toEqual({ PublicValue: 1 });
    expect(lastState(bob).upsert[String(avatar)].components).toEqual({ PublicValue: 1 });
  });
});
