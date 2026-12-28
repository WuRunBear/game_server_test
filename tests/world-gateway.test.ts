import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import {
  WorldGateway,
  type WorldGatewayOptions,
} from "../src/server/world-gateway.js";
import { WorldManager } from "../src/server/world-manager.js";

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
      // Observed via open() where relevant.
    });
    this.ws.on("error", () => {
      // Keep errors from becoming unhandled after open.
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

function waitForMessage(
  client: TestClient,
  predicate: (m: AnyMessage) => boolean,
  label: string,
): Promise<AnyMessage> {
  return waitFor(() => client.messages.find(predicate), label);
}

function viewOf(messages: AnyMessage[]): Map<number, any> {
  const view = new Map<number, any>();
  for (const msg of messages) {
    if (msg.type !== "state") continue;
    if (msg.full === true) view.clear();
    for (const [id, entity] of Object.entries(msg.upsert as Record<string, any>)) {
      view.set(Number(id), entity);
    }
    for (const id of msg.remove as number[]) view.delete(id);
  }
  return view;
}

interface RejectedUpgradeResult {
  statusCode?: number;
  body?: string;
  error?: Error;
}

function rejectedUpgrade(url: string, timeoutMs = 2000): Promise<RejectedUpgradeResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;
    let responseReceived = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      reject(new Error(`timeout waiting for rejected upgrade: ${url}`));
    }, timeoutMs);
    timer.unref?.();
    const finish = (value: RejectedUpgradeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      resolve(value);
    };
    ws.on("unexpected-response", (_req, res) => {
      responseReceived = true;
      const statusCode = res.statusCode;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      const done = (error?: Error) => {
        finish({
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(body.length > 0 ? { body } : {}),
          ...(error !== undefined ? { error } : {}),
        });
      };
      res.on("end", () => done());
      res.on("error", (error: Error) => done(error));
      res.resume();
    });
    ws.on("open", () => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      finish({ error: new Error("expected upgrade rejection but connection opened") });
    });
    ws.on("error", (error: Error) => {
      if (!responseReceived) finish({ error });
    });
  });
}

interface GatewayRig {
  manager: WorldManager;
  gateway: WorldGateway;
  port: number;
  base: string;
  httpBase: string;
}

const managers: WorldManager[] = [];
const gateways: WorldGateway[] = [];
const clients: TestClient[] = [];

async function makeManager(): Promise<WorldManager> {
  const manager = await WorldManager.create({
    worlds: [
      {
        worldId: "alpha",
        server: { game: demoGame, viewRadius: 100 },
        store: new MemoryWorldStore(),
        saveOnStop: false,
      },
      {
        worldId: "beta",
        server: { game: demoGame, viewRadius: 100 },
        store: new MemoryWorldStore(),
        saveOnStop: false,
      },
    ],
    logger: silentLogger(),
  });
  managers.push(manager);
  return manager;
}

type GatewayOverrides = Partial<
  Pick<
    WorldGatewayOptions,
    | "maxConnections"
    | "maxConnectionsPerWorld"
    | "heartbeatIntervalMs"
    | "pathPrefix"
    | "defaultWorldId"
    | "maxPayloadBytes"
  >
>;

async function startGatewayRig(overrides: GatewayOverrides = {}): Promise<GatewayRig> {
  const manager = await makeManager();
  const gateway = new WorldGateway({
    worlds: manager,
    port: 0,
    host: "127.0.0.1",
    heartbeatIntervalMs: 0,
    defaultWorldId: "alpha",
    ...overrides,
    logger: silentLogger(),
  });
  gateways.push(gateway);
  const address = await gateway.start();
  return {
    manager,
    gateway,
    port: address.port,
    base: `ws://127.0.0.1:${address.port}`,
    httpBase: `http://127.0.0.1:${address.port}`,
  };
}

function newClient(url: string, options?: WebSocket.ClientOptions): TestClient {
  const client = new TestClient(url, options);
  clients.push(client);
  return client;
}

async function connect(url: string, options?: WebSocket.ClientOptions): Promise<TestClient> {
  const client = newClient(url, options);
  await client.open();
  return client;
}

async function join(client: TestClient, participantKey?: string): Promise<AnyMessage> {
  client.send({
    type: "hello",
    protocol: PROTOCOL_VERSION,
    ...(participantKey !== undefined ? { participantKey } : {}),
  });
  return waitForMessage(client, (m) => m.type === "welcome", "welcome");
}

function stepBoth(rig: GatewayRig): void {
  rig.manager.require("alpha").step();
  rig.manager.require("beta").step();
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const gateway of gateways.splice(0)) {
    try {
      await gateway.close();
    } catch {
      // best effort
    }
  }
  for (const manager of managers.splice(0)) {
    try {
      await manager.stop();
    } catch {
      // best effort
    }
  }
});

describe("WorldGateway options and lifecycle", () => {
  it("validates options, enforces single start and closes idempotently", async () => {
    const manager = await makeManager();
    const base = { worlds: manager, port: 0, host: "127.0.0.1", logger: silentLogger() };

    expect(() => new WorldGateway(null as unknown as WorldGatewayOptions)).toThrow(/options/);
    expect(() =>
      new WorldGateway({ ...base, worlds: null as unknown as WorldManager }),
    ).toThrow(/worlds/);
    for (const bad of [-1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3000" as unknown as number]) {
      expect(() => new WorldGateway({ ...base, port: bad })).toThrow(/port/);
    }
    for (const bad of ["worlds", "/worlds/", "", "/", 5 as unknown as string]) {
      expect(() => new WorldGateway({ ...base, pathPrefix: bad })).toThrow(/pathPrefix/);
    }
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
      expect(() => new WorldGateway({ ...base, maxConnectionsPerWorld: bad })).toThrow(
        /maxConnectionsPerWorld/,
      );
      expect(() => new WorldGateway({ ...base, maxConnections: bad })).toThrow(/maxConnections/);
      expect(() => new WorldGateway({ ...base, heartbeatIntervalMs: bad })).toThrow(
        /heartbeatIntervalMs/,
      );
    }
    for (const bad of [0, -1, 1.5, Number.NaN, "10" as unknown as number]) {
      expect(() => new WorldGateway({ ...base, maxPayloadBytes: bad })).toThrow(/maxPayloadBytes/);
    }
    expect(() => new WorldGateway({ ...base, defaultWorldId: "" })).toThrow(/defaultWorldId/);
    expect(() => new WorldGateway({ ...base, defaultWorldId: "missing" })).toThrow(
      /defaultWorldId/,
    );
    expect(() => new WorldGateway({ ...base, host: "" })).toThrow(/host/);

    const idle = new WorldGateway({
      worlds: manager,
      port: 0,
      host: "127.0.0.1",
      heartbeatIntervalMs: 0,
      logger: silentLogger(),
    });
    gateways.push(idle);
    expect(idle.address()).toBeNull();
    expect(idle.clientCount).toBe(0);
    await idle.close();
    await idle.close();

    const rig = await startGatewayRig();
    await expect(rig.gateway.start()).rejects.toThrow(/already started/);
    expect(rig.gateway.address()).toEqual({ host: "127.0.0.1", port: rig.port });

    const client = await connect(`${rig.base}/worlds/alpha`);
    await join(client, "closer");
    expect(rig.gateway.clientCount).toBe(1);

    await rig.gateway.close();
    expect(rig.gateway.address()).toBeNull();
    expect(rig.gateway.clientCount).toBe(0);
    expect(rig.manager.require("alpha").server.connectionCount).toBe(0);
    await rig.gateway.close();
    await waitFor(() => client.closed ?? undefined, "client closed with gateway");
    await expect(fetch(`${rig.httpBase}/`)).rejects.toBeInstanceOf(Error);
  });
});

describe("WorldGateway routing", () => {
  it("routes /worlds/<id>, ignores query strings, decodes ids and supports defaults", async () => {
    const rig = await startGatewayRig();
    const alphaHost = rig.manager.require("alpha");
    const betaHost = rig.manager.require("beta");

    const direct = await connect(`${rig.base}/worlds/alpha`);
    const welcomeDirect = await join(direct, "alpha-user");
    expect(alphaHost.server.world.findByOwnerKey("alpha-user")).toBe(welcomeDirect.entityId);
    expect(betaHost.server.world.findByOwnerKey("alpha-user")).toBeUndefined();

    const query = await connect(`${rig.base}/worlds/beta?foo=1&bar=two`);
    const welcomeQuery = await join(query, "beta-user");
    expect(betaHost.server.world.findByOwnerKey("beta-user")).toBe(welcomeQuery.entityId);
    expect(alphaHost.server.world.findByOwnerKey("beta-user")).toBeUndefined();

    const encoded = await connect(`${rig.base}/worlds/%61lpha`);
    const welcomeEncoded = await join(encoded, "encoded-user");
    expect(alphaHost.server.world.findByOwnerKey("encoded-user")).toBe(
      welcomeEncoded.entityId,
    );

    const root = await connect(`${rig.base}/`);
    const welcomeRoot = await join(root, "root-user");
    expect(alphaHost.server.world.findByOwnerKey("root-user")).toBe(welcomeRoot.entityId);
    expect(betaHost.server.world.findByOwnerKey("root-user")).toBeUndefined();

    const prefix = await connect(`${rig.base}/worlds`);
    const welcomePrefix = await join(prefix, "prefix-user");
    expect(alphaHost.server.world.findByOwnerKey("prefix-user")).toBe(
      welcomePrefix.entityId,
    );
    expect(betaHost.server.world.findByOwnerKey("prefix-user")).toBeUndefined();
  });

  it("supports a custom path prefix and default world, and rejects non-world paths", async () => {
    const rig = await startGatewayRig({ pathPrefix: "/games", defaultWorldId: "beta" });
    const alphaHost = rig.manager.require("alpha");
    const betaHost = rig.manager.require("beta");

    const custom = await connect(`${rig.base}/games/alpha`);
    const welcomeCustom = await join(custom, "custom-user");
    expect(alphaHost.server.world.findByOwnerKey("custom-user")).toBe(
      welcomeCustom.entityId,
    );

    const prefixDefault = await connect(`${rig.base}/games`);
    const welcomePrefix = await join(prefixDefault, "prefix-default");
    expect(betaHost.server.world.findByOwnerKey("prefix-default")).toBe(
      welcomePrefix.entityId,
    );

    const rootDefault = await connect(`${rig.base}/`);
    const welcomeRoot = await join(rootDefault, "root-default");
    expect(betaHost.server.world.findByOwnerKey("root-default")).toBe(
      welcomeRoot.entityId,
    );

    const oldPrefix = await rejectedUpgrade(`${rig.base}/worlds/alpha`);
    expect(oldPrefix.statusCode).toBe(404);
    expect(JSON.parse(oldPrefix.body ?? "null")).toEqual({ error: "not_found" });
  });

  it("rejects unknown worlds, malformed paths and HTTP requests with 404 JSON", async () => {
    const rig = await startGatewayRig();
    const cases: Array<[string, string]> = [
      ["/worlds/missing", "unknown_world"],
      ["/worlds/alpha/extra", "unknown_world"],
      ["/worlds/alpha/", "unknown_world"],
      ["/worlds//alpha", "unknown_world"],
      ["/worlds/%E0%A4%A", "unknown_world"],
      ["/not-a-world", "not_found"],
      ["/worldsx/alpha", "not_found"],
    ];
    for (const [path, expectedError] of cases) {
      const result = await rejectedUpgrade(`${rig.base}${path}`);
      expect(result.statusCode, path).toBe(404);
      expect(result.body, path).toBeDefined();
      expect(JSON.parse(result.body ?? "null"), path).toEqual({ error: expectedError });
    }

    const httpRoot = await fetch(`${rig.httpBase}/`);
    expect(httpRoot.status).toBe(404);
    expect(httpRoot.headers.get("content-type")).toContain("application/json");
    expect(await httpRoot.json()).toEqual({ error: "not_found" });

    const httpWorldPath = await fetch(`${rig.httpBase}/worlds/alpha`);
    expect(httpWorldPath.status).toBe(404);
    expect(await httpWorldPath.json()).toEqual({ error: "not_found" });
  });

  it("rejects default routes as not_found when no defaultWorldId is configured", async () => {
    const rig = await startGatewayRig({ defaultWorldId: undefined });
    for (const path of ["/", "/worlds"]) {
      const result = await rejectedUpgrade(`${rig.base}${path}`);
      expect(result.statusCode, path).toBe(404);
      expect(JSON.parse(result.body ?? "null"), path).toEqual({ error: "not_found" });
    }
    const direct = await connect(`${rig.base}/worlds/alpha`);
    const welcome = await join(direct, "no-default");
    expect(welcome.participantKey).toBe("no-default");
  });
});

describe("WorldGateway multi-world isolation", () => {
  it("isolates state, joins and commands per world", async () => {
    const rig = await startGatewayRig();
    const alphaHost = rig.manager.require("alpha");
    const betaHost = rig.manager.require("beta");

    const alpha = await connect(`${rig.base}/worlds/alpha`);
    const beta = await connect(`${rig.base}/worlds/beta`);
    const welcomeAlpha = await join(alpha, "alice");
    const welcomeBeta = await join(beta, "bob");
    expect(welcomeAlpha.participantKey).toBe("alice");
    expect(welcomeBeta.participantKey).toBe("bob");
    const aliceId = welcomeAlpha.entityId as number;
    const bobId = welcomeBeta.entityId as number;
    expect(typeof aliceId).toBe("number");
    expect(typeof bobId).toBe("number");

    stepBoth(rig);
    const alphaFirst = await waitForMessage(
      alpha,
      (m) => m.type === "state" && m.tick === 1,
      "alpha first state",
    );
    const betaFirst = await waitForMessage(
      beta,
      (m) => m.type === "state" && m.tick === 1,
      "beta first state",
    );
    expect(alphaFirst.full).toBe(true);
    expect(betaFirst.full).toBe(true);
    const alphaView = viewOf([alphaFirst]);
    const betaView = viewOf([betaFirst]);
    expect(alphaView.size).toBe(6);
    expect(betaView.size).toBe(6);
    expect([...alphaView.values()].filter((entity) => entity.kind === "orb")).toHaveLength(5);
    expect([...betaView.values()].filter((entity) => entity.kind === "orb")).toHaveLength(5);
    expect(alphaView.get(aliceId)?.kind).toBe("player");
    expect(betaView.get(bobId)?.kind).toBe("player");

    // Mutating alpha must not deliver anything to beta.
    const markerId = alphaHost.server.world.createEntity("alpha-only", {
      transform: { x: 0, y: 0, space: "default" },
    });
    expect(betaHost.server.world.hasEntity(markerId)).toBe(false);
    stepBoth(rig);
    const alphaDelta = await waitForMessage(
      alpha,
      (m) => m.type === "state" && m.tick === 2,
      "alpha marker delta",
    );
    expect(alphaDelta.full).toBeUndefined();
    expect(alphaDelta.upsert[String(markerId)]?.kind).toBe("alpha-only");

    beta.send({ type: "ping", t: 101 });
    const barrier = await waitForMessage(
      beta,
      (m) => m.type === "pong" && m.t === 101,
      "beta pong barrier",
    );
    expect(barrier.tick).toBe(2);
    for (const msg of beta.messages) {
      if (msg.type !== "state") continue;
      expect(msg.upsert[String(markerId)]).toBeUndefined();
    }
    expect(viewOf(beta.messages).has(markerId)).toBe(false);

    // A second alpha client sees the same alpha world.
    const carol = await connect(`${rig.base}/worlds/alpha`);
    const welcomeCarol = await join(carol, "carol");
    const carolId = welcomeCarol.entityId as number;
    alphaHost.step(); // tick 3
    const carolFirst = await waitForMessage(
      carol,
      (m) => m.type === "state" && m.tick === 3,
      "carol first state",
    );
    expect(carolFirst.full).toBe(true);
    const carolView = viewOf([carolFirst]);
    expect(carolView.has(aliceId)).toBe(true);
    expect(carolView.has(carolId)).toBe(true);
    expect(carolView.has(markerId)).toBe(true);

    const aliceSeesCarol = await waitForMessage(
      alpha,
      (m) => m.type === "state" && m.tick === 3 && m.upsert?.[String(carolId)] !== undefined,
      "alice sees carol",
    );
    expect(aliceSeesCarol.upsert[String(carolId)].kind).toBe("player");
    expect(viewOf(beta.messages).has(carolId)).toBe(false);

    // Commands in alpha only affect alpha.
    alpha.send({ type: "command", name: "move", payload: { dx: 1, dy: 0 } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    alphaHost.step(); // tick 4
    const moveState = await waitForMessage(
      alpha,
      (m) =>
        m.type === "state" &&
        m.upsert?.[String(aliceId)]?.transform !== undefined &&
        Math.abs(m.upsert[String(aliceId)].transform.x + 2.7) < 1e-6,
      "alice moved state",
    );
    expect(moveState.tick).toBe(4);
    expect(alphaHost.server.world.getTransform(aliceId)!.x).toBeCloseTo(-2.7, 5);
    expect(betaHost.server.world.getTransform(bobId)!.x).toBe(-3);
    expect(viewOf(beta.messages).get(bobId)?.transform.x).toBe(-3);
  });
});

describe("WorldGateway connection caps and heartbeat", () => {
  it("enforces maxConnectionsPerWorld with 1013 and allows reconnecting after close", async () => {
    const rig = await startGatewayRig({ maxConnectionsPerWorld: 1 });
    const alphaHost = rig.manager.require("alpha");
    const betaHost = rig.manager.require("beta");

    const first = await connect(`${rig.base}/worlds/alpha`);
    await join(first, "alice");
    expect(rig.gateway.clientCount).toBe(1);
    expect(alphaHost.server.connectionCount).toBe(1);

    const rejected = newClient(`${rig.base}/worlds/alpha`);
    const closedRejected = await waitFor(
      () => rejected.closed ?? undefined,
      "second alpha client closed",
    );
    expect(closedRejected.code).toBe(1013);
    expect(closedRejected.reason).toBe("try again later");
    expect(rig.gateway.clientCount).toBe(1);
    expect(alphaHost.server.connectionCount).toBe(1);

    const beta = await connect(`${rig.base}/worlds/beta`);
    const welcomeBeta = await join(beta, "bob");
    expect(welcomeBeta.participantKey).toBe("bob");
    expect(rig.gateway.clientCount).toBe(2);
    expect(betaHost.server.connectionCount).toBe(1);

    first.close();
    await waitFor(
      () =>
        alphaHost.server.connectionCount === 0 && rig.gateway.clientCount === 1
          ? true
          : undefined,
      "alpha client detached",
    );

    const third = await connect(`${rig.base}/worlds/alpha`);
    const welcomeThird = await join(third, "carol");
    expect(welcomeThird.participantKey).toBe("carol");
    expect(rig.gateway.clientCount).toBe(2);
    expect(alphaHost.server.connectionCount).toBe(1);
  });

  it("enforces total maxConnections across worlds", async () => {
    const rig = await startGatewayRig({ maxConnections: 1 });
    const alphaHost = rig.manager.require("alpha");
    const betaHost = rig.manager.require("beta");

    const first = await connect(`${rig.base}/worlds/alpha`);
    await join(first, "alice");

    const rejectedBeta = newClient(`${rig.base}/worlds/beta`);
    const closedBeta = await waitFor(
      () => rejectedBeta.closed ?? undefined,
      "second connection rejected",
    );
    expect(closedBeta.code).toBe(1013);
    expect(closedBeta.reason).toBe("try again later");
    expect(rig.gateway.clientCount).toBe(1);
    expect(alphaHost.server.connectionCount).toBe(1);
    expect(betaHost.server.connectionCount).toBe(0);

    first.close();
    await waitFor(
      () =>
        rig.gateway.clientCount === 0 && alphaHost.server.connectionCount === 0
          ? true
          : undefined,
      "first connection detached",
    );

    const beta = await connect(`${rig.base}/worlds/beta`);
    const welcome = await join(beta, "bob");
    expect(welcome.participantKey).toBe("bob");
    expect(rig.gateway.clientCount).toBe(1);
    expect(betaHost.server.connectionCount).toBe(1);
  });

  it("keeps responsive clients alive across heartbeat intervals and drops unresponsive ones", async () => {
    const rig = await startGatewayRig({ heartbeatIntervalMs: 50 });
    const alive = await connect(`${rig.base}/worlds/alpha`);
    await join(alive, "alive");
    const dead = await connect(`${rig.base}/worlds/beta`, { autoPong: false });
    await join(dead, "dead");
    expect(rig.gateway.clientCount).toBe(2);

    const closed = await waitFor(() => dead.closed ?? undefined, "dead client closed", 1500);
    expect(closed.code).toBe(1006);
    await waitFor(
      () =>
        rig.gateway.clientCount === 1 &&
        rig.manager.require("beta").server.connectionCount === 0
          ? true
          : undefined,
      "dead client detached",
    );

    expect(alive.ws.readyState).toBe(WebSocket.OPEN);
    expect(alive.closed).toBeNull();
    expect(rig.manager.require("alpha").server.connectionCount).toBe(1);
    alive.send({ type: "ping", t: 7 });
    const pong = await waitForMessage(
      alive,
      (m) => m.type === "pong" && m.t === 7,
      "alive client pong",
    );
    expect(pong.t).toBe(7);
  });
});
