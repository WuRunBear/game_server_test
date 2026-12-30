import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import { defineGame, type GameDefinition } from "../src/game/definition.js";
import {
  decodeBinaryClientMessage,
  decodeBinaryServerMessage,
  encodeBinaryClientMessage,
  encodeBinaryServerMessage,
} from "../src/protocol/binary.js";
import {
  PROTOCOL_VERSION,
  parseClientMessageBinary,
  type ClientMessage,
  type StateMessage,
  type WireEntity,
} from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer, type WorldServerOptions } from "../src/server/world-server.js";
import { WorldClient, type WebSocketLike } from "../sdk/ts/WorldClient.js";
import { buildHello } from "../sdk/ts/protocol.js";

const PublicValue = defineComponent<number>("PublicValue", { replicated: true });
const Stats = defineComponent<{ hp: number; tags: string[] }>("Stats", { replicated: true });
const Note = defineComponent<{ text: string }>("Note", { replicated: true });
const OwnerValue = defineComponent<string>("OwnerValue", { replicated: "owner" });
const ServerOnly = defineComponent<{ hidden: number }>("ServerOnly");
const ALL_COMPONENTS = [PublicValue, Stats, Note, OwnerValue, ServerOnly] as const;

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;

  constructor(id = "conn") {
    this.id = id;
  }

  send(raw: string | Uint8Array): void {
    this.sent.push(typeof raw === "string" ? raw : raw.slice());
  }

  close(): void {
    this.closed = true;
  }

  clear(): void {
    this.sent.length = 0;
  }

  parsed(): JsonObject[] {
    return this.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map((raw) => JSON.parse(raw) as JsonObject);
  }

  states(): StateMessage[] {
    return this.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map((raw) => JSON.parse(raw) as StateMessage)
      .filter((message) => message.type === "state");
  }

  lastState(): StateMessage {
    const states = this.states();
    const state = states[states.length - 1];
    if (state === undefined) throw new Error("expected a state message");
    return state;
  }
}

function makeGame(overrides: Partial<GameDefinition> = {}): GameDefinition {
  return {
    id: "delta-test-game",
    components: ALL_COMPONENTS,
    ...overrides,
  };
}

function makeServer(
  game: GameDefinition = makeGame(),
  options: Partial<WorldServerOptions> = {},
): WorldServer {
  return new WorldServer({
    game,
    worldId: "delta-world",
    logger: silentLogger(),
    ...options,
  });
}

function join(
  server: WorldServer,
  conn: FakeConnection,
  participantKey: string,
  options: { deltaComponents?: boolean; encoding?: "json" | "binary" } = {},
): JsonObject {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey,
      ...(options.deltaComponents === true ? { deltaComponents: true } : {}),
      ...(options.encoding === "binary" ? { encoding: "binary" } : {}),
    }),
  );
  if (options.encoding === "binary") return {};
  const welcome = conn.parsed()[0];
  if (welcome === undefined) throw new Error("expected welcome");
  return welcome;
}

function sortedIds(state: StateMessage): number[] {
  return Object.keys(state.upsert)
    .map(Number)
    .sort((a, b) => a - b);
}

function entityOf(state: StateMessage, eid: number): WireEntity | undefined {
  return state.upsert[String(eid)];
}

describe("negotiated component delta replication", () => {
  it("sends a complete initial full state, then partial transform-only upserts, while legacy sessions stay complete", () => {
    const server = makeServer();
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [
        [PublicValue, 1],
        [Stats, { hp: 10, tags: ["a"] }],
        [ServerOnly, { hidden: 7 }],
      ],
    });
    const npc = world.createEntity("npc", {
      transform: { x: 3, y: 0, space: "map" },
      components: [
        [PublicValue, 2],
        [Stats, { hp: 20, tags: ["b"] }],
        [Note, { text: "hello" }],
      ],
    });

    const legacyAvatar = world.createEntity("legacy-hero", {
      ownerKey: "alice2",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 100]],
    });
    const delta = new FakeConnection("delta");
    const legacy = new FakeConnection("legacy");
    join(server, delta, "alice", { deltaComponents: true });
    join(server, legacy, "alice2", { deltaComponents: false });
    server.step();

    const deltaFull = delta.lastState();
    const legacyFull = legacy.lastState();
    expect(deltaFull.full).toBe(true);
    expect(legacyFull.full).toBe(true);
    expect(sortedIds(deltaFull)).toEqual([avatar, npc, legacyAvatar]);
    expect(deltaFull.upsert[String(avatar)]).toEqual({
      id: avatar,
      kind: "hero",
      transform: { x: 0, y: 0, space: "map" },
      components: {
        PublicValue: 1,
        Stats: { hp: 10, tags: ["a"] },
      },
    });
    expect(deltaFull.upsert[String(npc)]).toEqual(legacyFull.upsert[String(npc)]);
    delta.clear();
    legacy.clear();

    // Transform-only change: partial upsert carries transform and an empty
    // components patch; legacy still receives all replicated components.
    world.updateTransform(npc, { x: 4 });
    server.step();
    const deltaMove = delta.lastState();
    expect(deltaMove.full).toBeUndefined();
    expect(deltaMove.upsert).toEqual({
      [String(npc)]: {
        id: npc,
        kind: "npc",
        transform: { x: 4, y: 0, space: "map" },
        components: {},
      },
    });
    expect(deltaMove.remove).toEqual([]);

    const legacyMove = legacy.lastState();
    expect(legacyMove.upsert[String(npc)]).toEqual({
      id: npc,
      kind: "npc",
      transform: { x: 4, y: 0, space: "map" },
      components: {
        PublicValue: 2,
        Stats: { hp: 20, tags: ["b"] },
        Note: { text: "hello" },
      },
    });
    delta.clear();
    legacy.clear();

    // Component change only: no transform in partial upsert, only changed comp.
    world.setComponent(npc, Stats, { hp: 5, tags: ["c"] });
    server.step();
    const deltaComp = delta.lastState();
    expect(deltaComp.upsert).toEqual({
      [String(npc)]: {
        id: npc,
        kind: "npc",
        components: { Stats: { hp: 5, tags: ["c"] } },
      },
    });
    expect(entityOf(deltaComp, npc)).not.toHaveProperty("transform");
    const legacyComp = legacy.lastState();
    expect(legacyComp.upsert[String(npc)]).toEqual({
      id: npc,
      kind: "npc",
      transform: { x: 4, y: 0, space: "map" },
      components: {
        PublicValue: 2,
        Stats: { hp: 5, tags: ["c"] },
        Note: { text: "hello" },
      },
    });
    delta.clear();
    legacy.clear();

    // In-place mutation of a replicated component object is detected and only
    // that component is sent.
    const stats = world.getComponent(npc, Stats)!;
    stats.hp = 1;
    server.step();
    expect(delta.lastState().upsert).toEqual({
      [String(npc)]: {
        id: npc,
        kind: "npc",
        components: { Stats: { hp: 1, tags: ["c"] } },
      },
    });
    delta.clear();
    legacy.clear();

    // Mutating a server-only component produces no state at all.
    world.getComponent(avatar, ServerOnly)!.hidden = 8;
    server.step();
    expect(delta.sent).toEqual([]);
    expect(legacy.sent).toEqual([]);
  });

  it("batches multiple component changes and reports removed components", () => {
    const server = makeServer();
    const world = server.world;
    const eid = world.createEntity("prop", {
      components: [
        [PublicValue, 1],
        [Stats, { hp: 2, tags: [] }],
        [Note, { text: "n" }],
      ],
    });
    const conn = new FakeConnection();
    join(server, conn, "alice", { deltaComponents: true });
    server.step();
    expect(sortedIds(conn.lastState())).toEqual([eid]);
    conn.clear();

    world.setComponent(eid, PublicValue, 9);
    world.setComponent(eid, Stats, { hp: 8, tags: ["x"] });
    server.step();
    expect(conn.lastState().upsert[String(eid)]).toEqual({
      id: eid,
      kind: "prop",
      components: {
        PublicValue: 9,
        Stats: { hp: 8, tags: ["x"] },
      },
    });
    conn.clear();

    world.removeComponent(eid, Stats);
    server.step();
    const removed = conn.lastState().upsert[String(eid)];
    expect(removed).toEqual({
      id: eid,
      kind: "prop",
      components: {},
      removedComponents: ["Stats"],
    });
    expect(removed).not.toHaveProperty("transform");
    conn.clear();

    // Re-adding a removed component sends it as a changed/added component.
    world.setComponent(eid, Stats, { hp: 4, tags: ["y"] });
    server.step();
    expect(conn.lastState().upsert[String(eid)]).toEqual({
      id: eid,
      kind: "prop",
      components: { Stats: { hp: 4, tags: ["y"] } },
    });
    conn.clear();

    // Idle tick after changes sends nothing.
    server.step();
    expect(conn.sent).toEqual([]);
  });

  it("newly visible and AOI re-entering entities always receive complete entities", () => {
    const server = makeServer(makeGame(), { viewRadius: 5 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const target = world.createEntity("target", {
      transform: { x: 20, y: 0, space: "map" },
      components: [
        [PublicValue, 2],
        [Stats, { hp: 3, tags: ["t"] }],
        [Note, { text: "far" }],
      ],
    });
    const conn = new FakeConnection();
    join(server, conn, "alice", { deltaComponents: true });
    server.step();
    expect(sortedIds(conn.lastState())).toEqual([avatar]);
    conn.clear();

    // Enter AOI: complete entity with transform and all components.
    world.updateTransform(target, { x: 4, y: 0 });
    server.step();
    expect(conn.lastState().upsert[String(target)]).toEqual({
      id: target,
      kind: "target",
      transform: { x: 4, y: 0, space: "map" },
      components: {
        PublicValue: 2,
        Stats: { hp: 3, tags: ["t"] },
        Note: { text: "far" },
      },
    });
    conn.clear();

    // Leave AOI: remove.
    world.updateTransform(target, { x: 50, y: 0 });
    server.step();
    expect(conn.lastState().remove).toEqual([target]);
    expect(conn.lastState().upsert).toEqual({});
    conn.clear();

    // Re-enter AOI (component values unchanged): still complete, not partial.
    world.updateTransform(target, { x: 5, y: 0 });
    server.step();
    expect(conn.lastState().upsert[String(target)]).toEqual({
      id: target,
      kind: "target",
      transform: { x: 5, y: 0, space: "map" },
      components: {
        PublicValue: 2,
        Stats: { hp: 3, tags: ["t"] },
        Note: { text: "far" },
      },
    });
    conn.clear();

    // Newly created visible entity is complete too.
    const created = world.createEntity("fresh", {
      transform: { x: 1, y: 0, space: "map" },
      components: [
        [PublicValue, 7],
        [Note, { text: "new" }],
      ],
    });
    server.step();
    expect(conn.lastState().upsert[String(created)]).toEqual({
      id: created,
      kind: "fresh",
      transform: { x: 1, y: 0, space: "map" },
      components: { PublicValue: 7, Note: { text: "new" } },
    });
  });

  it("handles owner-only component visibility and ownership transfers in delta mode", () => {
    const server = makeServer();
    const world = server.world;
    const token = world.createEntity("token", {
      ownerKey: "alice",
      components: [
        [PublicValue, 1],
        [OwnerValue, "secret"],
      ],
    });
    const alice = new FakeConnection("alice");
    const bob = new FakeConnection("bob");
    join(server, alice, "alice", { deltaComponents: true });
    join(server, bob, "bob", { deltaComponents: true });
    server.step();
    expect(alice.lastState().upsert[String(token)]).toEqual({
      id: token,
      kind: "token",
      components: { PublicValue: 1, OwnerValue: "secret" },
    });
    expect(bob.lastState().upsert[String(token)]).toEqual({
      id: token,
      kind: "token",
      components: { PublicValue: 1 },
    });
    alice.clear();
    bob.clear();

    // Owner-only component value changes: only owner gets it.
    world.setComponent(token, OwnerValue, "secret2");
    server.step();
    expect(alice.lastState().upsert[String(token)]).toEqual({
      id: token,
      kind: "token",
      components: { OwnerValue: "secret2" },
    });
    expect(bob.sent).toEqual([]);
    alice.clear();
    bob.clear();

    // Ownership transfer: alice loses the owner component (removedComponents),
    // bob gains it as a newly visible component; neither resends PublicValue.
    world.setOwnerKey(token, "bob");
    server.step();
    expect(alice.lastState().upsert[String(token)]).toEqual({
      id: token,
      kind: "token",
      components: {},
      removedComponents: ["OwnerValue"],
    });
    expect(bob.lastState().upsert[String(token)]).toEqual({
      id: token,
      kind: "token",
      components: { OwnerValue: "secret2" },
    });
    alice.clear();
    bob.clear();

    // Global owner-only entity: hidden from non-owner, appears complete when
    // ownership moves to that participant and is removed from the old owner.
    world.setOwnerKey(token, undefined);
    alice.clear();
    bob.clear();
    const globalToken = world.createEntity("global-token", {
      ownerKey: "alice",
      components: [[OwnerValue, "only-alice"]],
    });
    server.step();
    // alice now owns both token (public) and globalToken; bob sees token only.
    expect(alice.lastState().upsert[String(globalToken)]).toEqual({
      id: globalToken,
      kind: "global-token",
      components: { OwnerValue: "only-alice" },
    });
    expect(bob.lastState().upsert[String(globalToken)]).toBeUndefined();
    alice.clear();
    bob.clear();

    world.setOwnerKey(globalToken, "bob");
    server.step();
    expect(alice.lastState().remove).toEqual([globalToken]);
    expect(alice.lastState().upsert).toEqual({});
    expect(bob.lastState().upsert[String(globalToken)]).toEqual({
      id: globalToken,
      kind: "global-token",
      components: { OwnerValue: "only-alice" },
    });
    expect(bob.lastState().remove).toEqual([]);
  });

  it("signals transform removal with removedTransform and keeps the rest of the entity", () => {
    const server = makeServer();
    const world = server.world;
    world.createEntity("viewer", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
    });
    const eid = world.createEntity("drifter", {
      transform: { x: 2, y: 2, space: "map" },
      components: [
        [PublicValue, 1],
        [Note, { text: "x" }],
      ],
    });
    const conn = new FakeConnection();
    join(server, conn, "alice", { deltaComponents: true });
    server.step();
    expect(conn.lastState().upsert[String(eid)]?.transform).toEqual({ x: 2, y: 2, space: "map" });
    conn.clear();

    world.removeTransform(eid);
    server.step();
    expect(conn.lastState().upsert[String(eid)]).toEqual({
      id: eid,
      kind: "drifter",
      components: {},
      removedTransform: true,
    });
    conn.clear();

    world.setTransform(eid, { x: 3, y: 4, space: "map" });
    server.step();
    expect(conn.lastState().upsert[String(eid)]).toEqual({
      id: eid,
      kind: "drifter",
      transform: { x: 3, y: 4, space: "map" },
      components: {},
    });
  });

  it("handles same-tick create/destroy, mid-life joins and component-only visibility changes", () => {
    const server = makeServer();
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [[PublicValue, 1]],
    });
    const conn = new FakeConnection();
    join(server, conn, "alice", { deltaComponents: true });
    server.step();
    expect(sortedIds(conn.lastState())).toEqual([avatar]);
    conn.clear();

    // Created and destroyed before sync: never visible.
    const ephemeral = world.createEntity("ephemeral", {
      transform: { x: 1, y: 0, space: "map" },
      components: [[PublicValue, 2]],
    });
    world.destroyEntity(ephemeral);
    const kept = world.createEntity("kept", {
      transform: { x: 2, y: 0, space: "map" },
      components: [
        [PublicValue, 3],
        [Note, { text: "k" }],
      ],
    });
    server.step();
    expect(sortedIds(conn.lastState())).toEqual([kept]);
    expect(conn.lastState().upsert[String(kept)]).toEqual({
      id: kept,
      kind: "kept",
      transform: { x: 2, y: 0, space: "map" },
      components: { PublicValue: 3, Note: { text: "k" } },
    });
    conn.clear();

    // Destroy -> remove.
    world.destroyEntity(kept);
    server.step();
    expect(conn.lastState().remove).toEqual([kept]);
    expect(conn.lastState().upsert).toEqual({});
    conn.clear();

    // A session joining mid-life receives the complete current state.
    world.setComponent(avatar, PublicValue, 42);
    world.setComponent(avatar, Note, { text: "mid" });
    world.createEntity("late-viewer", {
      ownerKey: "late-user",
      transform: { x: 0, y: 0, space: "map" },
    });
    const late = new FakeConnection("late");
    join(server, late, "late-user", { deltaComponents: true });
    server.step();
    const lateFull = late.lastState();
    expect(lateFull.full).toBe(true);
    expect(lateFull.upsert[String(avatar)]).toEqual({
      id: avatar,
      kind: "hero",
      transform: { x: 0, y: 0, space: "map" },
      components: { PublicValue: 42, Note: { text: "mid" } },
    });
  });

  it("works over the binary frame encoding with delta negotiation", () => {
    const server = makeServer();
    const world = server.world;
    world.createEntity("viewer", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
    });
    const eid = world.createEntity("prop", {
      transform: { x: 1, y: 2, space: "map" },
      components: [
        [PublicValue, 1],
        [Stats, { hp: 3, tags: ["z"] }],
      ],
    });
    const conn = new FakeConnection("binary");
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        participantKey: "alice",
        encoding: "binary",
        deltaComponents: true,
      }),
    );
    expect(conn.sent[0]).toBeInstanceOf(Uint8Array);
    server.step();
    const frames = conn.sent.filter((raw): raw is Uint8Array => raw instanceof Uint8Array);
    expect(frames.length).toBeGreaterThanOrEqual(2);
    const decoded = frames.map((frame) => {
      const result = decodeBinaryServerMessage(frame);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    });
    const full = decoded.find(
      (message): message is StateMessage => message.type === "state" && message.full === true,
    );
    expect(full?.upsert[String(eid)]).toEqual({
      id: eid,
      kind: "prop",
      transform: { x: 1, y: 2, space: "map" },
      components: {
        PublicValue: 1,
        Stats: { hp: 3, tags: ["z"] },
      },
    });
    conn.clear();

    world.updateTransform(eid, { x: 5 });
    world.removeComponent(eid, Stats);
    server.step();
    const deltaFrame = conn.sent.find((raw): raw is Uint8Array => raw instanceof Uint8Array);
    expect(deltaFrame).toBeDefined();
    const deltaDecoded = decodeBinaryServerMessage(deltaFrame!);
    if (!deltaDecoded.ok) throw new Error(deltaDecoded.error);
    expect(deltaDecoded.value.type).toBe("state");
    if (deltaDecoded.value.type === "state") {
      expect(deltaDecoded.value.upsert[String(eid)]).toEqual({
        id: eid,
        kind: "prop",
        transform: { x: 5, y: 2, space: "map" },
        components: {},
        removedComponents: ["Stats"],
      });
    }

    // Binary codec round-trips hello.deltaComponents true/false/omitted and
    // removedTransform; parseClientMessageBinary validates the same schema.
    const hellos: ClientMessage[] = [
      { type: "hello", protocol: PROTOCOL_VERSION, deltaComponents: true },
      { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "x", deltaComponents: false },
      { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "y" },
    ];
    for (const message of hellos) {
      const encoded = encodeBinaryClientMessage(message);
      const decodedClient = decodeBinaryClientMessage(encoded);
      expect(decodedClient.ok).toBe(true);
      if (!decodedClient.ok) throw new Error(decodedClient.error);
      expect(decodedClient.value).toEqual(message);
      const parsed = parseClientMessageBinary(encoded);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toEqual(message);
    }
    expect(decodeBinaryClientMessage(encodeBinaryClientMessage(hellos[0]!)).ok).toBe(true);

    const wire = {
      type: "state" as const,
      tick: 1,
      upsert: {
        "1": {
          id: 1,
          kind: "x",
          components: {},
          removedTransform: true,
          removedComponents: ["A", "B"],
        },
      },
      remove: [],
    };
    const binaryWire = encodeBinaryServerMessage(wire);
    const roundtrip = decodeBinaryServerMessage(binaryWire);
    expect(roundtrip.ok).toBe(true);
    if (roundtrip.ok) expect(roundtrip.value).toEqual(wire);
  });
});

describe("WorldClient merge semantics and delta negotiation", () => {
  class LoopbackSocket implements WebSocketLike {
    static last: LoopbackSocket | null = null;
    readyState = 1;
    sent: Array<string | Uint8Array> = [];
    onopen: ((event: any) => void) | null = null;
    onmessage: ((event: any) => void) | null = null;
    onclose: ((event: any) => void) | null = null;
    onerror: ((event: any) => void) | null = null;

    constructor(_url: string) {
      LoopbackSocket.last = this;
    }

    send(data: string | Uint8Array): void {
      this.sent.push(data);
    }

    close(code = 1000, reason = ""): void {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }

    deliver(raw: string | Uint8Array): void {
      this.onmessage?.({ data: raw });
    }
  }

  function makeMockClient(options: { deltaComponents?: boolean } = {}): {
    client: WorldClient;
    socket: LoopbackSocket;
  } {
    const client = new WorldClient({
      url: "ws://loopback.test",
      WebSocket: LoopbackSocket,
      participantKey: "alice",
      ...(options.deltaComponents !== undefined
        ? { deltaComponents: options.deltaComponents }
        : {}),
    });
    client.connect();
    const socket = LoopbackSocket.last!;
    socket.onopen?.({});
    return { client, socket };
  }

  it("sends deltaComponents: true by default and can opt out for legacy servers", () => {
    const first = makeMockClient();
    expect(first.client.deltaComponents).toBe(true);
    const hello = JSON.parse(first.socket.sent[0] as string);
    expect(hello).toMatchObject({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "alice",
      deltaComponents: true,
    });

    const legacy = makeMockClient({ deltaComponents: false });
    expect(legacy.client.deltaComponents).toBe(false);
    const legacyHello = JSON.parse(legacy.socket.sent[0] as string);
    expect(legacyHello).not.toHaveProperty("deltaComponents");

    expect(buildHello({ deltaComponents: true })).toEqual({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      deltaComponents: true,
    });
    expect("deltaComponents" in buildHello()).toBe(false);
  });

  it("merges partial upserts so cached entities equal a fresh full state", () => {
    const server = makeServer(makeGame(), { viewRadius: 10 });
    const world = server.world;
    const avatar = world.createEntity("hero", {
      ownerKey: "alice",
      transform: { x: 0, y: 0, space: "map" },
      components: [
        [PublicValue, 1],
        [Stats, { hp: 10, tags: ["a", "b"] }],
        [Note, { text: "keep" }],
        [OwnerValue, "avatar-owner-secret"],
      ],
    });
    const npc = world.createEntity("npc", {
      ownerKey: "bob",
      transform: { x: 3, y: 0, space: "map" },
      components: [
        [PublicValue, 2],
        [Stats, { hp: 20, tags: ["n"] }],
        [OwnerValue, "npc-owner-secret"],
      ],
    });
    const deltaConn = new FakeConnection("delta");
    join(server, deltaConn, "alice", { deltaComponents: true });
    server.step();
    const frames: string[] = [];
    for (const raw of deltaConn.sent) {
      if (typeof raw === "string" && JSON.parse(raw).type === "state") frames.push(raw);
    }
    deltaConn.clear();

    // Several ticks exercising transform-only, component addition/removal,
    // in-place mutation, owner component visibility and transform removal.
    world.updateTransform(npc, { x: 4 });
    server.step();

    world.setComponent(avatar, PublicValue, 99);
    world.setComponent(avatar, Note, { text: "changed" });
    server.step();

    world.removeComponent(npc, Stats);
    server.step();

    const stats = world.getComponent(avatar, Stats)!;
    stats.hp = 3;
    server.step();

    // Owner-only component removal then re-addition for the bound owner.
    world.setOwnerKey(avatar, undefined);
    server.step();
    world.setOwnerKey(avatar, "alice");
    server.step();

    world.setComponent(npc, Stats, { hp: 7, tags: ["back"] });
    world.removeTransform(npc);
    server.step();

    for (const raw of deltaConn.sent) {
      if (typeof raw === "string" && JSON.parse(raw).type === "state") frames.push(raw);
    }
    deltaConn.clear();

    const created = world.createEntity("later", {
      transform: { x: -2, y: 1, space: "map" },
      components: [
        [PublicValue, 5],
        [Note, { text: "new" }],
      ],
    });
    server.step();
    for (const raw of deltaConn.sent) {
      if (typeof raw === "string" && JSON.parse(raw).type === "state") frames.push(raw);
    }

    // Feed captured wire frames into the generated SDK client.
    const { client, socket } = makeMockClient();
    for (const frame of frames) socket.deliver(frame);
    expect(client.entities.size).toBe(3);

    // Compare against a fresh session's complete full state on the same world.
    server.detachConnection(deltaConn);
    const freshConn = new FakeConnection("fresh");
    join(server, freshConn, "alice", { deltaComponents: false });
    server.step();
    const freshFull = freshConn.lastState();
    expect(freshFull.full).toBe(true);
    expect(sortedIds(freshFull)).toEqual([avatar, npc, created]);
    const cached = Object.fromEntries(
      [...client.entities.entries()]
        .sort(([a], [b]) => a - b)
        .map(([id, entity]) => [String(id), entity]),
    );
    expect(cached).toEqual(freshFull.upsert);
    const mergedNpc = client.entities.get(npc)!;
    expect(mergedNpc).not.toHaveProperty("transform");
    expect(mergedNpc.components).toEqual({
      PublicValue: 2,
      Stats: { hp: 7, tags: ["back"] },
    });
    const mergedAvatar = client.entities.get(avatar)!;
    expect(mergedAvatar.transform).toEqual({ x: 0, y: 0, space: "map" });
    expect(mergedAvatar.components).toEqual({
      PublicValue: 99,
      Stats: { hp: 3, tags: ["a", "b"] },
      Note: { text: "changed" },
      OwnerValue: "avatar-owner-secret",
    });
  });

  it("handles removedComponents and full-state resets in the SDK cache", () => {
    const { client, socket } = makeMockClient();
    const welcome = {
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: "s1",
      participantKey: "alice",
      entityId: 1,
      tick: 0,
      tickRate: 20,
    };
    socket.deliver(JSON.stringify(welcome));
    socket.deliver(
      JSON.stringify({
        type: "state",
        tick: 1,
        full: true,
        upsert: {
          "1": {
            id: 1,
            kind: "hero",
            transform: { x: 0, y: 0, space: "map" },
            components: { A: 1, B: 2, C: 3 },
          },
        },
        remove: [],
      }),
    );
    socket.deliver(
      JSON.stringify({
        type: "state",
        tick: 2,
        upsert: {
          "1": {
            id: 1,
            kind: "hero",
            components: { B: 20, D: 4 },
            removedComponents: ["A", "C"],
          },
        },
        remove: [],
      }),
    );
    expect(client.entities.get(1)).toEqual({
      id: 1,
      kind: "hero",
      transform: { x: 0, y: 0, space: "map" },
      components: { B: 20, D: 4 },
    });

    // Full state replaces the entire cache.
    socket.deliver(
      JSON.stringify({
        type: "state",
        tick: 3,
        full: true,
        upsert: {
          "2": {
            id: 2,
            kind: "other",
            components: { Z: 1 },
          },
        },
        remove: [],
      }),
    );
    expect(client.entities.has(1)).toBe(false);
    expect(client.entities.get(2)).toEqual({
      id: 2,
      kind: "other",
      components: { Z: 1 },
    });
    client.close();
  });
});

describe("delta replication bandwidth", () => {
  const Memory = defineComponent<{
    entries: Array<{ kind: string; text: string; weight: number }>;
  }>("Memory", { replicated: true });
  const Relationships = defineComponent<{
    edges: Array<{ id: number; familiarity: number; trust: number; affection: number }>;
  }>("Relationships", { replicated: true });
  const Skills = defineComponent<{ values: Record<string, number> }>("Skills", {
    replicated: true,
  });
  const Lifecycle = defineComponent<{ stage: string; ageDays: number }>("Lifecycle", {
    replicated: true,
  });
  const Needs = defineComponent<{ hunger: number; energy: number }>("Needs", {
    replicated: true,
  });

  it("reduces per-tick state bytes drastically for large-component moving entities", () => {
    const bigEntries = Array.from({ length: 18 }, (_, index) => ({
      kind: "event",
      text: `resident memory entry ${index} `.repeat(4),
      weight: index / 10,
    }));
    const bigEdges = Array.from({ length: 16 }, (_, index) => ({
      id: index + 1,
      familiarity: index / 16,
      trust: 0.5,
      affection: 0.25,
    }));
    const bigSkills = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`skill-${index}`, index / 12]),
    );
    const game = defineGame({
      id: "town-like-bandwidth",
      components: [Memory, Relationships, Skills, Lifecycle, Needs],
      onCreate(world): void {
        for (let index = 0; index < 40; index += 1) {
          world.createEntity("resident", {
            transform: { x: index, y: 0, space: "map" },
            components: [
              [Memory, { entries: bigEntries }],
              [Relationships, { edges: bigEdges }],
              [Skills, { values: bigSkills }],
              [Lifecycle, { stage: "adult", ageDays: 100 + index }],
              [Needs, { hunger: 0.5, energy: 0.5 }],
            ],
          });
        }
      },
    });
    const server = new WorldServer({
      game,
      worldId: "bandwidth-world",
      tickRate: 20,
      viewRadius: 1000,
      logger: silentLogger(),
    });
    const world = server.world;
    const residents = world.query(Needs);
    world.createEntity("viewer", {
      ownerKey: "alice",
      transform: { x: 20, y: 0, space: "map" },
      components: [[Needs, { hunger: 1, energy: 1 }]],
    });
    world.createEntity("legacy-viewer", {
      ownerKey: "legacy-viewer",
      transform: { x: 20, y: 0, space: "map" },
      components: [[Needs, { hunger: 1, energy: 1 }]],
    });
    const delta = new FakeConnection("delta");
    const legacy = new FakeConnection("legacy");
    join(server, delta, "alice", { deltaComponents: true });
    join(server, legacy, "legacy-viewer", { deltaComponents: false });
    server.step();
    expect(delta.lastState().full).toBe(true);
    expect(legacy.lastState().full).toBe(true);
    delta.clear();
    legacy.clear();

    const TICKS = 10;
    let legacyBytes = 0;
    let deltaBytes = 0;
    for (let tick = 0; tick < TICKS; tick += 1) {
      for (let index = 0; index < residents.length; index += 1) {
        const eid = residents[index]!;
        const transform = world.getTransform(eid)!;
        world.updateTransform(eid, { x: transform.x + 0.25, y: transform.y });
        // Each resident's needs also changes a little every tick.
        const needs = world.getComponent(eid, Needs)!;
        world.setComponent(eid, Needs, {
          hunger: Math.max(0, needs.hunger - 0.001),
          energy: Math.max(0, needs.energy - 0.001),
        });
      }
      server.step();
      for (const raw of legacy.sent) {
        if (typeof raw === "string") legacyBytes += Buffer.byteLength(raw, "utf8");
      }
      for (const raw of delta.sent) {
        if (typeof raw === "string") deltaBytes += Buffer.byteLength(raw, "utf8");
      }
      legacy.clear();
      delta.clear();
    }

    const legacyPerTick = legacyBytes / TICKS;
    const deltaPerTick = deltaBytes / TICKS;
    expect(legacyPerTick).toBeGreaterThan(100_000);
    expect(deltaPerTick).toBeLessThan(legacyPerTick * 0.15);
  });
});
