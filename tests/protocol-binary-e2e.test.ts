import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { demoGame } from "../games/demo/index.js";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import {
  defineGame,
  type GameContext,
  type GameDefinition,
  type SessionInfo,
} from "../src/game/definition.js";
import {
  encodeBinaryClientMessage,
  decodeBinaryServerMessage,
} from "../src/protocol/binary.js";
import {
  PROTOCOL_VERSION,
  parseClientMessage,
  type ClientMessage,
  type ServerMessage,
} from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";
import { WorldServer } from "../src/server/world-server.js";
import { WorldClient } from "../sdk/ts/WorldClient.js";
import {
  buildCommand,
  buildHello,
  parseServerMessage,
  type CommandResultMessage,
  type StateMessage,
  type WelcomeMessage,
} from "../sdk/ts/protocol.js";

const Counter = defineComponent<{ value: number }>("Counter", { replicated: true });
const Note = defineComponent<{ text: string; tags: string[] }>("Note", { replicated: true });

function equivalenceGame() {
  return defineGame({
    id: "binary-equivalence",
    components: [Counter, Note],
    systems: [
      function counterSystem(ctx: GameContext): void {
        const eid = ctx.world.query(Counter)[0];
        if (eid === undefined) return;
        const value = ctx.world.getComponent(eid, Counter);
        if (value === undefined) return;
        ctx.world.setComponent(eid, Counter, { value: value.value + 1 });
      },
    ],
    commands: {
      bump(ctx: GameContext, session: SessionInfo, payload: unknown): void {
        const eid = ctx.world.query(Counter)[0];
        if (eid === undefined) return;
        const current = ctx.world.getComponent(eid, Counter);
        if (current === undefined) return;
        const next = current.value + 1;
        ctx.world.setComponent(eid, Counter, { value: next });
        ctx.emitAll("bumped", {
          by: session.participantKey,
          tick: ctx.tick,
          next,
          payload,
        });
      },
    },
    onCreate(world): void {
      world.createEntity("shared", {
        components: [
          [Counter, { value: 0 }],
          [Note, { text: "shared-é-🚀", tags: ["alpha", "beta", "alpha"] }],
        ],
      });
      // Spatial entity is not visible to unbound sessions; keeps state frames
      // session-independent for equivalence assertions.
      world.createEntity("far", {
        transform: { x: 100, y: 100, space: "default" },
        components: [[Counter, { value: 999 }]],
      });
    },
  });
}

interface Rig {
  host: WorldHost;
  gateway: WsGateway;
  url: string;
}

const rigs: Rig[] = [];
const clients: WorldClient[] = [];
const rawClients: RawWsClient[] = [];

async function startRig(
  game: GameDefinition = equivalenceGame(),
  options: { viewRadius?: number } = {},
): Promise<Rig> {
  const host = await WorldHost.create({
    server: {
      game,
      worldId: "binary-e2e",
      tickRate: 20,
      viewRadius: options.viewRadius ?? 8,
      logger: silentLogger(),
    },
    logger: silentLogger(),
    saveOnStop: false,
  });
  const gateway = new WsGateway({
    server: host.server,
    port: 0,
    host: "127.0.0.1",
    heartbeatIntervalMs: 0,
    logger: silentLogger(),
  });
  const address = await gateway.start();
  const rig = { host, gateway, url: `ws://127.0.0.1:${address.port}` };
  rigs.push(rig);
  return rig;
}

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface RawFrame {
  binary: boolean;
  bytes: Uint8Array;
  text: string;
  message: ServerMessage;
}

class RawWsClient {
  readonly frames: RawFrame[] = [];
  closed = false;
  closeCode: number | null = null;
  readonly ws: WebSocket;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      const bytes = Array.isArray(data)
        ? new Uint8Array(Buffer.concat(data))
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (isBinary) {
        const decoded = decodeBinaryServerMessage(bytes);
        if (!decoded.ok) throw new Error(`bad binary server frame: ${decoded.error}`);
        this.frames.push({
          binary: true,
          bytes,
          text: "",
          message: decoded.value,
        });
      } else {
        const text = Buffer.from(bytes).toString("utf8");
        this.frames.push({
          binary: false,
          bytes,
          text,
          message: parseServerMessage(text),
        });
      }
    });
    this.ws.on("close", (code: number) => {
      this.closed = true;
      this.closeCode = code;
    });
    this.ws.on("error", () => {
      // close handler drives assertions
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("raw client open timeout")), 2000);
      this.ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  sendText(message: unknown): void {
    this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
  }

  sendBinary(message: ClientMessage): void {
    this.ws.send(Buffer.from(encodeBinaryClientMessage(message)));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // best effort
    }
  }
}

async function openRaw(url: string): Promise<RawWsClient> {
  const client = new RawWsClient(url);
  rawClients.push(client);
  await client.open();
  return client;
}

async function waitForFrame(
  client: RawWsClient,
  predicate: (frame: RawFrame) => boolean,
  label: string,
): Promise<RawFrame> {
  return waitFor(() => client.frames.find(predicate), label);
}

afterEach(async () => {
  for (const client of rawClients.splice(0)) client.close();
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

describe("binary WebSocket encoding negotiation", () => {
  it("JSON and binary sessions observe identical state and execute commands alike", async () => {
    const rig = await startRig();
    const json = await openRaw(rig.url);
    const binary = await openRaw(rig.url);

    json.sendText({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "json-user" });
    // Negotiation always starts with a JSON text-frame hello.
    binary.sendText({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "binary-user",
      encoding: "binary",
    });

    const jsonWelcome = await waitForFrame(json, (f) => f.message.type === "welcome", "json welcome");
    const binaryWelcome = await waitForFrame(
      binary,
      (f) => f.message.type === "welcome",
      "binary welcome",
    );
    expect(jsonWelcome.binary).toBe(false);
    expect(binaryWelcome.binary).toBe(true);
    expect((jsonWelcome.message as WelcomeMessage).participantKey).toBe("json-user");
    expect((binaryWelcome.message as WelcomeMessage).participantKey).toBe("binary-user");

    rig.host.step();
    const jsonFull = await waitForFrame(json, (f) => f.message.type === "state", "json full state");
    const binaryFull = await waitForFrame(
      binary,
      (f) => f.message.type === "state",
      "binary full state",
    );
    expect(jsonFull.binary).toBe(false);
    expect(binaryFull.binary).toBe(true);
    expect(binaryFull.message).toEqual(jsonFull.message);
    expect(jsonFull.message.type).toBe("state");
    if (jsonFull.message.type === "state") {
      expect(jsonFull.message.full).toBe(true);
      expect(Object.values(jsonFull.message.upsert).some((e) => e.kind === "shared")).toBe(true);
    }
    // Binary frames are smaller than the equivalent JSON state frame.
    expect(binaryFull.bytes.byteLength).toBeLessThan(jsonFull.bytes.byteLength);

    // Send one command from each connection; both execute in the same tick.
    json.sendText(buildCommand("bump", { mode: "json" }, "j1"));
    binary.sendBinary({
      type: "command",
      name: "bump",
      payload: { mode: "binary", nested: { unicode: "é-🚀" } },
      requestId: "b1",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    rig.host.step();

    const jsonResult = await waitForFrame(
      json,
      (f) => f.message.type === "commandResult" && f.message.requestId === "j1",
      "json commandResult",
    );
    const binaryResult = await waitForFrame(
      binary,
      (f) => f.message.type === "commandResult" && f.message.requestId === "b1",
      "binary commandResult",
    );
    expect(jsonResult.binary).toBe(false);
    expect(binaryResult.binary).toBe(true);
    expect(jsonResult.message).toEqual({
      type: "commandResult",
      requestId: "j1",
      name: "bump",
      ok: true,
      tick: 2,
    });
    expect(binaryResult.message).toEqual({
      type: "commandResult",
      requestId: "b1",
      name: "bump",
      ok: true,
      tick: 2,
    });

    const jsonState2 = await waitForFrame(
      json,
      (f) => f.message.type === "state" && f.message.tick === 2,
      "json tick2 state",
    );
    const binaryState2 = await waitForFrame(
      binary,
      (f) => f.message.type === "state" && f.message.tick === 2,
      "binary tick2 state",
    );
    expect(binaryState2.message).toEqual(jsonState2.message);
    if (binaryState2.message.type === "state") {
      expect(binaryState2.message.events).toHaveLength(2);
      expect(binaryState2.message.events?.map((event) => event.name)).toEqual(["bumped", "bumped"]);
    }

    json.sendText({ type: "ping", t: 123 });
    binary.sendBinary({ type: "ping", t: 456 });
    const jsonPong = await waitForFrame(
      json,
      (f) => f.message.type === "pong",
      "json pong",
    );
    const binaryPong = await waitForFrame(
      binary,
      (f) => f.message.type === "pong",
      "binary pong",
    );
    expect(jsonPong.binary).toBe(false);
    expect(binaryPong.binary).toBe(true);
    expect(jsonPong.message).toMatchObject({ type: "pong", t: 123, tick: 2 });
    expect(binaryPong.message).toMatchObject({ type: "pong", t: 456, tick: 2 });

    // Frame kinds stay separated: JSON connection got only text, binary only binary after hello.
    expect(json.frames.every((frame) => frame.binary === false)).toBe(true);
    expect(binary.frames.length).toBeGreaterThan(0);
    expect(binary.frames.every((frame) => frame.binary === true)).toBe(true);
  });

  it("generated TS WorldClient binary option joins, receives state, sends commands and pings", async () => {
    const rig = await startRig(demoGame);
    const binary = new WorldClient({
      url: rig.url,
      WebSocket,
      participantKey: "alice",
      encoding: "binary",
    });
    clients.push(binary);
    expect(binary.encoding).toBe("binary");
    const welcomes: WelcomeMessage[] = [];
    const states: StateMessage[] = [];
    const results: CommandResultMessage[] = [];
    const pongs: ServerMessage[] = [];
    const errors: Error[] = [];
    binary.on("welcome", (message) => welcomes.push(message));
    binary.on("state", (message) => states.push(message));
    binary.on("commandResult", (message) => results.push(message));
    binary.on("pong", (message) => pongs.push(message));
    binary.on("clientError", (error) => errors.push(error));

    binary.connect();
    const welcome = await waitFor(() => welcomes[0], "binary SDK welcome");
    expect(welcome.participantKey).toBe("alice");
    expect(binary.joined).toBe(true);
    rig.host.step();
    await waitFor(() => states.find((state) => state.full === true), "binary SDK full state");
    expect(binary.entities.size).toBeGreaterThan(0);

    const requestId = binary.sendCommand("move", { dx: 1, dy: 0 });
    expect(requestId).toBe("r1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    rig.host.step();
    const result = await waitFor(
      () => results.find((entry) => entry.requestId === "r1"),
      "binary SDK commandResult",
    );
    expect(result).toEqual({
      type: "commandResult",
      requestId: "r1",
      name: "move",
      ok: true,
      tick: 2,
    });
    await waitFor(
      () => states.find((state) => state.tick === 2 && state.full !== true),
      "binary SDK delta state",
    );
    expect(binary.entities.get(welcome.entityId!)?.transform?.x).toBeCloseTo(-2.7, 5);

    binary.sendPing(987);
    await waitFor(() => pongs.find((entry) => entry.type === "pong" && entry.t === 987), "pong");
    expect(errors).toEqual([]);

    // A legacy JSON client still works in the same world.
    const json = new WorldClient({
      url: rig.url,
      WebSocket,
      participantKey: "bob",
    });
    clients.push(json);
    expect(json.encoding).toBe("json");
    const jsonWelcomes: WelcomeMessage[] = [];
    const jsonErrors: Error[] = [];
    json.on("welcome", (message) => jsonWelcomes.push(message));
    json.on("clientError", (error) => jsonErrors.push(error));
    json.connect();
    const jsonWelcome = await waitFor(() => jsonWelcomes[0], "json SDK welcome");
    expect(jsonWelcome.participantKey).toBe("bob");
    rig.host.step();
    await waitFor(() => json.entities.size > 0, "json SDK state");
    json.sendPing(8080);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(jsonErrors).toEqual([]);
  });

  it("rejects binary frames before negotiation and text frames after binary negotiation", async () => {
    const rig = await startRig(demoGame);
    const client = await openRaw(rig.url);
    // Binary frame before hello/negotiation: JSON error + close.
    client.sendBinary({ type: "ping", t: 1 });
    const errorFrame = await waitForFrame(
      client,
      (f) => f.message.type === "error",
      "pre-negotiation error",
    );
    expect(errorFrame.binary).toBe(false);
    expect(errorFrame.message).toMatchObject({ type: "error", code: "invalid_message" });
    await waitFor(() => client.closed, "pre-negotiation close");

    const binary = await openRaw(rig.url);
    binary.sendText({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "carol",
      encoding: "binary",
    });
    await waitForFrame(binary, (f) => f.message.type === "welcome", "binary welcome");
    // A JSON text frame on a binary connection is rejected with a binary error.
    binary.sendText({ type: "ping", t: 2 });
    const badText = await waitForFrame(
      binary,
      (f) => f.message.type === "error",
      "text frame on binary connection error",
    );
    expect(badText.binary).toBe(true);
    expect(badText.message).toMatchObject({ type: "error", code: "invalid_message" });
    await waitFor(() => binary.closed, "text-on-binary close");
  });
});

class FakeConn implements ClientConnection {
  readonly id: string;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  closeCode: number | undefined;
  constructor(id: string) {
    this.id = id;
  }
  send(raw: string | Uint8Array): void {
    this.sent.push(raw);
  }
  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }
  messages(): ServerMessage[] {
    return this.sent.map((raw) =>
      typeof raw === "string"
        ? parseServerMessage(raw)
        : (() => {
            const decoded = decodeBinaryServerMessage(raw);
            if (!decoded.ok) throw new Error(decoded.error);
            return decoded.value;
          })(),
    );
  }
}

describe("WorldServer binary frame hardening", () => {
  it("handles malformed, truncated and oversized binary frames without crashing or leaking payloads", () => {
    const logs: string[] = [];
    const recorder: Logger = {
      debug: (message, fields) => logs.push(JSON.stringify({ message, fields })),
      info: (message, fields) => logs.push(JSON.stringify({ message, fields })),
      warn: (message, fields) => logs.push(JSON.stringify({ message, fields })),
      error: (message, fields) => logs.push(JSON.stringify({ message, fields })),
    };
    const server = new WorldServer({
      game: demoGame,
      worldId: "binary-hardening",
      maxMessageBytes: 128,
      logger: recorder,
    });
    expect(
      Buffer.byteLength(
        JSON.stringify({ type: "hello", protocol: 2, encoding: "binary" }),
        "utf8",
      ),
    ).toBeLessThan(128);

    const openBinary = (id: string): FakeConn => {
      const conn = new FakeConn(id);
      server.attachConnection(conn);
      server.handleRawMessage(
        conn,
        JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: id, encoding: "binary" }),
      );
      expect(conn.closed).toBe(false);
      const welcome = conn.messages()[0];
      expect(welcome?.type).toBe("welcome");
      expect(typeof conn.sent[0]).not.toBe("string");
      return conn;
    };

    const cases: Array<{ label: string; frame: Uint8Array; closeCode?: number }> = [
      { label: "bad-magic", frame: new Uint8Array([1, 2, 3, 4, 5]) },
      { label: "truncated", frame: new Uint8Array([0x50, 0x57, 0x01, 0x02, 0x01, 0x05]) },
      { label: "garbage-with-secret", frame: Buffer.from("super-secret-token-in-garbage-frame") },
      { label: "oversized", frame: new Uint8Array(129), closeCode: 1009 },
    ];
    for (const testCase of cases) {
      const conn = openBinary(`bad-${testCase.label}`);
      server.handleRawMessage(conn, testCase.frame);
      const messages = conn.messages();
      const last = messages[messages.length - 1];
      expect(last?.type, testCase.label).toBe("error");
      if (last?.type === "error") {
        expect(last.code, testCase.label).toBe(
          testCase.label === "oversized" ? "message_too_large" : "invalid_message",
        );
        expect(last.message).not.toContain("super-secret-token");
      }
      // Error reply on a binary connection is itself binary.
      expect(typeof conn.sent[conn.sent.length - 1]).not.toBe("string");
      expect(conn.closed, testCase.label).toBe(true);
      if (testCase.closeCode !== undefined) expect(conn.closeCode).toBe(testCase.closeCode);
    }

    // A healthy JSON session survives all of the above and keeps stepping.
    const healthy = new FakeConn("healthy");
    server.attachConnection(healthy);
    server.handleRawMessage(
      healthy,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "healthy" }),
    );
    server.step();
    expect(healthy.messages().some((message) => message.type === "state")).toBe(true);
    expect(healthy.closed).toBe(false);

    const serialized = logs.join("\n") + JSON.stringify(server.auditLog.recent());
    expect(serialized).not.toContain("super-secret-token");
    // Malformed binary frames are rejected by the parser without throwing.
    expect(parseClientMessage("not json").ok).toBe(false);
  });
});
