import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SPAWN_OFFSET_X, demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { createTokenAuthenticator, type Authenticator } from "../src/server/auth.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";
import {
  PROTOCOL_VERSION,
  buildCommand,
  buildHello,
  buildPing,
  parseServerMessage,
  worldUrl,
  type CommandResultMessage,
  type ErrorMessage,
  type PongMessage,
  type RejectMessage,
  type StateMessage,
  type WelcomeMessage,
} from "../sdk/ts/protocol.js";
import { WorldClient } from "../sdk/ts/WorldClient.js";

interface Rig {
  host: WorldHost;
  gateway: WsGateway;
  url: string;
}

const rigs: Rig[] = [];
const clients: WorldClient[] = [];

async function startRig(
  options: { authenticate?: Authenticator; worldId?: string; viewRadius?: number } = {},
): Promise<Rig> {
  const host = await WorldHost.create({
    server: {
      game: demoGame,
      worldId: options.worldId ?? "sdk-test",
      tickRate: 20,
      viewRadius: options.viewRadius ?? 8,
      logger: silentLogger(),
      ...(options.authenticate !== undefined ? { authenticate: options.authenticate } : {}),
    },
    logger: silentLogger(),
  });
  const gateway = new WsGateway({
    server: host.server,
    port: 0,
    host: "127.0.0.1",
    logger: silentLogger(),
  });
  const address = await gateway.start();
  const rig: Rig = { host, gateway, url: `ws://127.0.0.1:${address.port}` };
  rigs.push(rig);
  return rig;
}

function makeClient(
  rig: Rig,
  options: { participantKey?: string; token?: string; protocolVersion?: number } = {},
): WorldClient {
  const client = new WorldClient({
    url: rig.url,
    WebSocket,
    ...options,
  });
  clients.push(client);
  return client;
}

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  label: string,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      // best effort
    }
  }
  for (const rig of rigs.splice(0)) {
    await rig.gateway.close();
    await rig.host.stop();
  }
});

describe("generated TS protocol helpers", () => {
  it("builds URLs and client messages with optional fields omitted", () => {
    expect(worldUrl("ws://127.0.0.1:3000", "alpha")).toBe("ws://127.0.0.1:3000/worlds/alpha");
    expect(worldUrl("ws://127.0.0.1:3000/", "alpha")).toBe("ws://127.0.0.1:3000/worlds/alpha");
    expect(worldUrl("wss://example.com///", "a b/c")).toBe(
      "wss://example.com/worlds/a%20b%2Fc",
    );

    expect(buildHello()).toEqual({ type: "hello", protocol: PROTOCOL_VERSION });
    const hello = buildHello({ participantKey: "alice", token: "secret" });
    expect(hello).toEqual({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "alice",
      token: "secret",
    });
    expect("participantKey" in buildHello({ participantKey: "" })).toBe(false);
    expect(buildHello({ protocol: 999 })).toEqual({ type: "hello", protocol: 999 });
    expect(buildHello({ participantKey: "alice", transferTicket: "one-time-ticket" })).toEqual({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "alice",
      transferTicket: "one-time-ticket",
    });
    expect("transferTicket" in buildHello({ transferTicket: "" })).toBe(false);

    expect(buildCommand("move", { dx: 1, dy: 0 })).toEqual({
      type: "command",
      name: "move",
      payload: { dx: 1, dy: 0 },
    });
    expect("payload" in buildCommand("noop")).toBe(false);
    expect("requestId" in buildCommand("noop")).toBe(false);
    expect(buildCommand("noop", null)).toEqual({ type: "command", name: "noop", payload: null });
    expect(buildCommand("move", { dx: 1 }, "r9")).toEqual({
      type: "command",
      name: "move",
      payload: { dx: 1 },
      requestId: "r9",
    });

    expect(buildPing()).toEqual({ type: "ping" });
    expect(buildPing(1234)).toEqual({ type: "ping", t: 1234 });
  });

  it("parses valid server messages and rejects malformed ones", () => {
    const welcome = parseServerMessage(
      JSON.stringify({
        type: "welcome",
        protocol: 2,
        sessionId: "s1",
        participantKey: "alice",
        entityId: 6,
        tick: 0,
        tickRate: 20,
        extraField: "tolerated",
      }),
    );
    expect(welcome.type).toBe("welcome");
    expect((welcome as WelcomeMessage).entityId).toBe(6);
    expect(parseServerMessage('{"type":"welcome","protocol":2,"sessionId":"s","participantKey":"g","entityId":null,"tick":0,"tickRate":20}')).toMatchObject({ entityId: null });

    expect(parseServerMessage('{"type":"reject","reason":"unauthorized"}')).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(
      parseServerMessage('{"type":"state","tick":2,"upsert":{},"remove":[],"events":[{"name":"x"}]}'),
    ).toEqual({ type: "state", tick: 2, upsert: {}, remove: [], events: [{ name: "x" }] });
    expect(
      parseServerMessage('{"type":"commandResult","requestId":"r1","name":"move","ok":true,"tick":2}'),
    ).toEqual({ type: "commandResult", requestId: "r1", name: "move", ok: true, tick: 2 });
    expect(parseServerMessage('{"type":"pong","t":123,"tick":7}')).toEqual({
      type: "pong",
      t: 123,
      tick: 7,
    });
    expect(parseServerMessage('{"type":"error","code":"not_joined","message":"Expected hello"}')).toEqual({
      type: "error",
      code: "not_joined",
      message: "Expected hello",
    });

    expect(() => parseServerMessage("not json")).toThrow(/invalid JSON/);
    expect(() => parseServerMessage("[]")).toThrow(/JSON object/);
    expect(() => parseServerMessage("{}")).toThrow(/missing message type/);
    expect(() => parseServerMessage('{"type":"mystery"}')).toThrow(/unknown message type/);
    expect(() =>
      parseServerMessage('{"type":"welcome","protocol":2,"sessionId":"s","tick":0,"tickRate":20}'),
    ).toThrow(/participantKey/);
    expect(() =>
      parseServerMessage('{"type":"state","tick":1,"upsert":[],"remove":[]}'),
    ).toThrow(/upsert/);
    expect(() => parseServerMessage('{"type":"state","tick":1,"upsert":{}}')).toThrow(/remove/);
    expect(() =>
      parseServerMessage('{"type":"state","tick":1,"upsert":{},"remove":[],"full":"yes"}'),
    ).toThrow(/full/);
    expect(() =>
      parseServerMessage('{"type":"commandResult","requestId":"r1","name":"move","ok":"yes","tick":1}'),
    ).toThrow(/ok/);
    expect(() => parseServerMessage('{"type":"reject"}')).toThrow(/reason/);
    expect(() => parseServerMessage('{"type":"error","code":"x"}')).toThrow(/message/);
  });
});

describe("generated TS WorldClient", () => {
  it("joins, receives full state, applies delta state and command results", async () => {
    const rig = await startRig();
    const client = makeClient(rig, { participantKey: "alice" });

    const welcomes: WelcomeMessage[] = [];
    const states: StateMessage[] = [];
    const results: CommandResultMessage[] = [];
    const pongs: PongMessage[] = [];
    const clientErrors: Error[] = [];
    client.on("welcome", (message) => welcomes.push(message));
    client.on("state", (message) => states.push(message));
    client.on("commandResult", (message) => results.push(message));
    client.on("pong", (message) => pongs.push(message));
    client.on("clientError", (error) => clientErrors.push(error));

    expect(client.joined).toBe(false);
    expect(() => client.sendCommand("move")).toThrow(/not open/);

    client.connect();
    const welcome = await waitFor(() => welcomes[0], "welcome");
    expect(welcome).toEqual({
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: expect.any(String),
      participantKey: "alice",
      entityId: expect.any(Number),
      tick: 0,
      tickRate: 20,
    });
    expect(client.joined).toBe(true);
    expect(client.isOpen).toBe(true);
    expect(client.sessionId).toBe(welcome.sessionId);
    expect(client.entityId).toBe(welcome.entityId);
    expect(client.tickRate).toBe(20);

    rig.host.step();
    const full = await waitFor(() => states.find((state) => state.full === true), "full state");
    expect(full.tick).toBe(1);
    expect(full.remove).toEqual([]);
    expect(client.tick).toBe(1);
    expect(client.entities.has(welcome.entityId!)).toBe(true);
    const orbs = [...client.entities.values()].filter((entity) => entity.kind === "orb");
    expect(orbs.length).toBeGreaterThan(0);
    expect(orbs.every((entity) => typeof entity.components === "object")).toBe(true);

    const requestId = client.sendCommand("move", { dx: 1, dy: 0 });
    expect(requestId).toBe("r1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    rig.host.step();

    const result = await waitFor(
      () => results.find((entry) => entry.requestId === requestId),
      "move commandResult",
    );
    expect(result).toEqual({
      type: "commandResult",
      requestId: "r1",
      name: "move",
      ok: true,
      tick: 2,
    });

    const delta = await waitFor(
      () => states.find((state) => state.tick === 2 && state.full !== true),
      "delta state",
    );
    expect(delta.upsert[String(welcome.entityId)]).toBeDefined();
    const moved = client.entities.get(welcome.entityId!);
    expect(moved?.transform?.x).toBeCloseTo(SPAWN_OFFSET_X + 0.3, 5);

    client.sendPing(4242);
    const pong = await waitFor(() => pongs.find((entry) => entry.t === 4242), "pong");
    expect(pong.tick).toBeGreaterThanOrEqual(2);
    expect(clientErrors).toEqual([]);
  });

  it("reports unknown_command while keeping the connection open, then closes cleanly", async () => {
    const rig = await startRig();
    const client = makeClient(rig, { participantKey: "bob" });

    const results: CommandResultMessage[] = [];
    const errors: ErrorMessage[] = [];
    const pongs: PongMessage[] = [];
    const closes: Array<{ code: number; reason: string }> = [];
    client.on("commandResult", (message) => results.push(message));
    client.on("error", (message) => errors.push(message));
    client.on("pong", (message) => pongs.push(message));
    client.on("close", (event) => closes.push(event));

    client.connect();
    await waitFor(() => client.joined, "joined");

    const requestId = client.sendCommand("does_not_exist");
    expect(requestId).toBe("r1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    rig.host.step();

    const result = await waitFor(
      () => results.find((entry) => entry.requestId === requestId),
      "unknown_command commandResult",
    );
    expect(result).toEqual({
      type: "commandResult",
      requestId: "r1",
      name: "does_not_exist",
      ok: false,
      error: "unknown_command",
      tick: 1,
    });
    expect(errors).toEqual([]);
    expect(client.joined).toBe(true);

    const customId = client.sendCommand("move", { dx: 0, dy: 1 }, "custom-1");
    expect(customId).toBe("custom-1");

    client.sendPing(77);
    await waitFor(() => pongs.find((entry) => entry.t === 77), "pong");
    expect(client.joined).toBe(true);

    const extraPongs: number[] = [];
    const unsubscribe = client.on("pong", (message) => extraPongs.push(message.tick));
    unsubscribe();
    client.sendPing(78);
    await waitFor(() => pongs.find((entry) => entry.t === 78), "pong after unsubscribe");
    expect(extraPongs).toEqual([]);

    client.close();
    const closeEvent = await waitFor(() => closes[0], "close event");
    expect(closeEvent.code).toBe(1000);
    expect(closeEvent.reason).toBe("");
    expect(client.joined).toBe(false);
    expect(client.isOpen).toBe(false);
    expect(() => client.sendCommand("move")).toThrow(/not open/);
  });

  it("handles authentication rejects and token joins", async () => {
    const rig = await startRig({ authenticate: createTokenAuthenticator("secret") });

    const wrongClient = makeClient(rig, { participantKey: "eve", token: "wrong" });
    const wrongRejects: RejectMessage[] = [];
    wrongClient.on("reject", (message) => wrongRejects.push(message));
    wrongClient.connect();
    const wrongReject = await waitFor(() => wrongRejects[0], "wrong token reject");
    expect(wrongReject).toEqual({ type: "reject", reason: "unauthorized" });
    expect(wrongClient.joined).toBe(false);

    const missingClient = makeClient(rig, { participantKey: "mallory" });
    const missingRejects: RejectMessage[] = [];
    missingClient.on("reject", (message) => missingRejects.push(message));
    missingClient.connect();
    const missingReject = await waitFor(() => missingRejects[0], "missing token reject");
    expect(missingReject.reason).toBe("unauthorized");

    const badProtocol = makeClient(rig, {
      participantKey: "legacy",
      token: "secret",
      protocolVersion: 999,
    });
    const protocolRejects: RejectMessage[] = [];
    badProtocol.on("reject", (message) => protocolRejects.push(message));
    badProtocol.connect();
    const protocolReject = await waitFor(() => protocolRejects[0], "protocol mismatch reject");
    expect(protocolReject.reason).toBe("protocol_mismatch");

    const goodClient = makeClient(rig, { participantKey: "alice", token: "secret" });
    const welcomes: WelcomeMessage[] = [];
    goodClient.on("welcome", (message) => welcomes.push(message));
    goodClient.connect();
    const welcome = await waitFor(() => welcomes[0], "authenticated welcome");
    expect(welcome.participantKey).toBe("alice");
    expect(goodClient.joined).toBe(true);
    expect(typeof welcome.entityId).toBe("number");
  });
});
