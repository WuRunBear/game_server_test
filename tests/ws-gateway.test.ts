import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { WorldServer } from "../src/server/world-server.js";
import { WsGateway, type WsGatewayOptions } from "../src/server/ws-gateway.js";

interface AnyMessage {
  type: string;
  [key: string]: any;
}

class TestClient {
  readonly ws: WebSocket;
  readonly messages: AnyMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private readonly opened: Promise<void>;

  constructor(url: string, options?: WebSocket.ClientOptions) {
    this.ws = new WebSocket(url, options);
    this.opened = new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.opened.catch(() => {
      // Rejections are observed via open() where relevant.
    });
    this.ws.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString("utf8")) as AnyMessage);
    });
    this.ws.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
  }

  async open(): Promise<void> {
    await this.opened;
  }

  send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.terminate();
    }
  }
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface GatewayRig {
  server: WorldServer;
  gateway: WsGateway;
  url: string;
}

const gateways: WsGateway[] = [];
const clients: TestClient[] = [];

async function startRig(
  options: Partial<Pick<WsGatewayOptions, "maxConnections" | "heartbeatIntervalMs">> = {},
): Promise<GatewayRig> {
  const server = new WorldServer({
    game: demoGame,
    worldId: "ws-gateway-test",
    logger: silentLogger(),
  });
  const gateway = new WsGateway({
    server,
    port: 0,
    host: "127.0.0.1",
    logger: silentLogger(),
    ...options,
  });
  const address = await gateway.start();
  gateways.push(gateway);
  return { server, gateway, url: `ws://127.0.0.1:${address.port}` };
}

async function connect(url: string, options?: WebSocket.ClientOptions): Promise<TestClient> {
  const client = new TestClient(url, options);
  clients.push(client);
  await client.open();
  return client;
}

async function join(client: TestClient, participantKey?: string): Promise<AnyMessage> {
  client.send({
    type: "hello",
    protocol: PROTOCOL_VERSION,
    ...(participantKey !== undefined ? { participantKey } : {}),
  });
  return waitFor(() => client.messages.find((m) => m.type === "welcome"), "welcome");
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const gateway of gateways.splice(0)) {
    await gateway.close();
  }
});

describe("WsGateway options", () => {
  it("validates maxConnections and heartbeatIntervalMs and allows 0 values", async () => {
    const server = new WorldServer({
      game: demoGame,
      worldId: "ws-gateway-options",
      logger: silentLogger(),
    });
    const base = { server, port: 0, host: "127.0.0.1", logger: silentLogger() };

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
      expect(() => new WsGateway({ ...base, maxConnections: bad })).toThrow(/maxConnections/);
    }
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "50" as unknown as number]) {
      expect(() => new WsGateway({ ...base, heartbeatIntervalMs: bad })).toThrow(
        /heartbeatIntervalMs/,
      );
    }

    const gateway = new WsGateway({ ...base, maxConnections: 0, heartbeatIntervalMs: 0 });
    expect(gateway.clientCount).toBe(0);
    expect(gateway.address()).toBeNull();
    await gateway.close();
    await gateway.close(); // idempotent no-op when not started
  });

  it("rejects connections beyond maxConnections with 1013 and accepts again after one closes", async () => {
    const rig = await startRig({ maxConnections: 1 });

    const a = await connect(rig.url);
    const welcomeA = await join(a, "alice");
    expect(welcomeA.participantKey).toBe("alice");
    expect(rig.gateway.clientCount).toBe(1);
    expect(rig.server.connectionCount).toBe(1);

    const b = new TestClient(rig.url);
    clients.push(b);
    const closedB = await waitFor(() => b.closed ?? undefined, "rejected client closed");
    expect(closedB.code).toBe(1013);
    expect(closedB.reason).toBe("try again later");
    expect(rig.gateway.clientCount).toBe(1);
    expect(rig.server.connectionCount).toBe(1);

    a.close();
    await waitFor(
      () =>
        rig.server.connectionCount === 0 && rig.gateway.clientCount === 0 ? true : undefined,
      "client A detached",
    );

    const c = await connect(rig.url);
    const welcomeC = await join(c, "carol");
    expect(welcomeC.participantKey).toBe("carol");
    expect(rig.server.connectionCount).toBe(1);
    expect(rig.gateway.clientCount).toBe(1);
  });

  it("treats maxConnections 0 as unlimited", async () => {
    const rig = await startRig({ maxConnections: 0 });
    const a = await connect(rig.url);
    await join(a, "alice");
    const b = await connect(rig.url);
    await join(b, "bob");
    expect(rig.server.connectionCount).toBe(2);
    expect(rig.gateway.clientCount).toBe(2);
  });
});

describe("WsGateway heartbeat", () => {
  it("keeps responsive clients alive across heartbeat intervals", async () => {
    const rig = await startRig({ heartbeatIntervalMs: 50 });
    const client = await connect(rig.url);
    await join(client, "alive");

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(client.ws.readyState).toBe(WebSocket.OPEN);
    expect(client.closed).toBeNull();
    expect(rig.server.connectionCount).toBe(1);
    expect(rig.gateway.clientCount).toBe(1);

    // close() clears the heartbeat interval and is idempotent.
    await rig.gateway.close();
    expect(rig.gateway.address()).toBeNull();
    expect(rig.gateway.clientCount).toBe(0);
    await rig.gateway.close();
  });

  it("terminates unresponsive clients while responsive clients stay alive", async () => {
    const rig = await startRig({ heartbeatIntervalMs: 50 });

    const responsive = await connect(rig.url);
    await join(responsive, "responsive");

    // ws 8.20 supports autoPong: false, so this client never answers pings.
    const dead = await connect(rig.url, { autoPong: false });
    await join(dead, "dead");
    expect(rig.server.connectionCount).toBe(2);
    expect(rig.gateway.clientCount).toBe(2);

    const closed = await waitFor(() => dead.closed ?? undefined, "dead client closed", 1000);
    expect(closed.code).toBe(1006);
    await waitFor(
      () =>
        rig.server.connectionCount === 1 && rig.gateway.clientCount === 1 ? true : undefined,
      "dead client detached",
    );

    expect(responsive.ws.readyState).toBe(WebSocket.OPEN);
    expect(responsive.closed).toBeNull();
    responsive.send({ type: "ping", t: 9 });
    const pong = await waitFor(
      () => responsive.messages.find((m) => m.type === "pong" && m.t === 9),
      "responsive client pong",
    );
    expect(pong.t).toBe(9);
  });

  it("disables heartbeat when heartbeatIntervalMs is 0", async () => {
    const rig = await startRig({ heartbeatIntervalMs: 0 });
    const client = await connect(rig.url, { autoPong: false });
    await join(client, "silent");

    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(client.ws.readyState).toBe(WebSocket.OPEN);
    expect(client.closed).toBeNull();
    expect(rig.server.connectionCount).toBe(1);
    expect(rig.gateway.clientCount).toBe(1);
  });
});
