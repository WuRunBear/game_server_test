import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import {
  connect as netConnect,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket as NetSocket,
} from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { buildShardSupervisorOptions, parseWorldsSpec } from "../scripts/serve-shards.js";
import { demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { FileWorldStore } from "../src/persistence/file-store.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { WorldHost } from "../src/server/host.js";
import { ShardRouter, type ShardRouterOptions } from "../src/server/shard-router.js";
import { WsGateway } from "../src/server/ws-gateway.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSX_CLI = resolve(REPO_ROOT, "node_modules/tsx/dist/cli.mjs");
const SERVE_SHARDS_SCRIPT = resolve(REPO_ROOT, "scripts/serve-shards.ts");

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
    this.opened = new Promise<void>((resolveOpen, reject) => {
      this.ws.once("open", () => resolveOpen());
      this.ws.once("error", reject);
    });
    this.opened.catch(() => {
      // Observed via open() where relevant.
    });
    this.ws.on("error", () => {});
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

async function waitFor<T>(
  fn: () => T | undefined,
  label: string,
  timeoutMs = 3000,
  intervalMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolveSleep) => setTimeout(resolveSleep, intervalMs));
  }
}

async function waitForMessage(
  client: TestClient,
  predicate: (message: AnyMessage) => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<AnyMessage> {
  return waitFor(() => client.messages.find(predicate), label, timeoutMs);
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
  return new Promise((resolveResult, reject) => {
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
      resolveResult(value);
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

// ---------------------------------------------------------------------------
// Cleanup tracking
// ---------------------------------------------------------------------------

const routers: ShardRouter[] = [];
const gateways: WsGateway[] = [];
const hosts: WorldHost[] = [];
const clients: TestClient[] = [];
const echoServers: WebSocketServer[] = [];
const supervisors: SupervisorHandle[] = [];
const tempDirs: string[] = [];

interface SupervisorHandle {
  child: ChildProcess;
  output: string;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exited: boolean;
  knownWorkerPids: Set<number>;
  getOutput(): string;
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const supervisor of supervisors.splice(0)) {
    if (!supervisor.exited) {
      try {
        supervisor.child.kill("SIGTERM");
      } catch {
        // best effort
      }
      await Promise.race([
        supervisor.closed,
        new Promise((resolveSleep) => setTimeout(resolveSleep, 5000)),
      ]);
      if (!supervisor.exited) {
        try {
          supervisor.child.kill("SIGKILL");
        } catch {
          // best effort
        }
      }
    }
    for (const pid of supervisor.knownWorkerPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  for (const echo of echoServers.splice(0)) {
    try {
      await new Promise<void>((resolveClose) => echo.close(() => resolveClose()));
    } catch {
      // best effort
    }
  }
  for (const router of routers.splice(0)) {
    try {
      await router.close();
    } catch {
      // best effort
    }
  }
  for (const gateway of gateways.splice(0)) {
    try {
      await gateway.close();
    } catch {
      // best effort
    }
  }
  for (const host of hosts.splice(0)) {
    try {
      await host.stop();
    } catch {
      // best effort
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ---------------------------------------------------------------------------
// In-process ShardRouter tests
// ---------------------------------------------------------------------------

async function startSingleWorldUpstream(worldId: string): Promise<{ host: WorldHost; port: number }> {
  const host = await WorldHost.create({
    server: {
      game: demoGame,
      worldId,
      tickRate: 20,
      viewRadius: 100,
      logger: silentLogger(),
    },
    store: new MemoryWorldStore(),
    saveOnStop: false,
    logger: silentLogger(),
  });
  hosts.push(host);
  const gateway = new WsGateway({
    server: host.server,
    port: 0,
    host: "127.0.0.1",
    heartbeatIntervalMs: 0,
    logger: silentLogger(),
  });
  gateways.push(gateway);
  const addr = await gateway.start();
  return { host, port: addr.port };
}

async function startRouter(options: Partial<ShardRouterOptions> & Pick<ShardRouterOptions, "shards">): Promise<{ router: ShardRouter; port: number; base: string }> {
  const router = new ShardRouter({
    port: 0,
    host: "127.0.0.1",
    logger: silentLogger(),
    ...options,
  });
  routers.push(router);
  const addr = await router.start();
  return { router, port: addr.port, base: `ws://127.0.0.1:${addr.port}` };
}

function newClient(url: string): TestClient {
  const client = new TestClient(url);
  clients.push(client);
  return client;
}

async function connectWs(url: string): Promise<TestClient> {
  const client = newClient(url);
  await client.open();
  return client;
}

describe("ShardRouter", () => {
  it("routes worlds to registered shards, defaults /, proxies frames and close codes, and rejects unknown worlds", async () => {
    const alpha = await startSingleWorldUpstream("alpha");
    const beta = await startSingleWorldUpstream("beta");
    const { router, base, port } = await startRouter({
      shards: [
        { shardId: "s0", host: "127.0.0.1", port: alpha.port, worlds: ["alpha"] },
        { shardId: "s1", host: "127.0.0.1", port: beta.port, worlds: ["beta"] },
      ],
      defaultWorldId: "alpha",
    });

    const alphaClient = await connectWs(`${base}/worlds/alpha`);
    alphaClient.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" });
    const alphaWelcome = await waitForMessage(alphaClient, (m) => m.type === "welcome", "alpha welcome");
    expect(alpha.host.server.world.findByOwnerKey("alice")).toBe(alphaWelcome.entityId);
    expect(beta.host.server.world.findByOwnerKey("alice")).toBeUndefined();

    const betaClient = await connectWs(`${base}/worlds/beta?x=1`);
    betaClient.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bob" });
    const betaWelcome = await waitForMessage(betaClient, (m) => m.type === "welcome", "beta welcome");
    expect(beta.host.server.world.findByOwnerKey("bob")).toBe(betaWelcome.entityId);
    expect(alpha.host.server.world.findByOwnerKey("bob")).toBeUndefined();

    const rootClient = await connectWs(`${base}/`);
    rootClient.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "root" });
    const rootWelcome = await waitForMessage(rootClient, (m) => m.type === "welcome", "root welcome");
    expect(alpha.host.server.world.findByOwnerKey("root")).toBe(rootWelcome.entityId);

    const encodedClient = await connectWs(`${base}/worlds/%61lpha`);
    encodedClient.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "encoded" });
    const encodedWelcome = await waitForMessage(encodedClient, (m) => m.type === "welcome", "encoded welcome");
    expect(alpha.host.server.world.findByOwnerKey("encoded")).toBe(encodedWelcome.entityId);

    // Delta state frames flow through the tunnel.
    alpha.host.step();
    const firstState = await waitForMessage(
      alphaClient,
      (m) => m.type === "state" && m.full === true,
      "alpha full state",
    );
    expect(firstState.full).toBe(true);
    alphaClient.send({ type: "ping", t: 7 });
    const pong = await waitForMessage(alphaClient, (m) => m.type === "pong" && m.t === 7, "pong via router");
    expect(pong.tick).toBeGreaterThanOrEqual(1);

    // Close codes from upstream pass through unchanged (kick -> 4001).
    expect(alpha.host.server.kickParticipant("alice", "bye")).toBe(true);
    const alphaClosed = await waitFor(
      () => alphaClient.closed ?? undefined,
      "alpha kicked through router",
    );
    expect(alphaClosed).toEqual({ code: 4001, reason: "bye" });

    // Introspection: status() and GET /health list shards/worlds/connections.
    const status = router.status();
    expect(status.defaultWorldId).toBe("alpha");
    expect(status.worlds.map((route) => route.worldId).sort()).toEqual(["alpha", "beta"]);
    expect(status.shards).toHaveLength(2);
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, any>;
    expect(health.ok).toBe(true);
    expect(health.defaultWorldId).toBe("alpha");
    expect(health.worlds).toHaveLength(2);
    expect(health.shards.map((s: any) => s.shardId)).toEqual(["s0", "s1"]);
    expect(health.totalConnections).toBeGreaterThanOrEqual(4);

    // Unknown worlds, malformed world paths and non-router HTTP paths.
    const rejectedCases: Array<[string, string]> = [
      ["/worlds/missing", "unknown_world"],
      ["/worlds/alpha/extra", "unknown_world"],
      ["/worlds/alpha/", "unknown_world"],
      ["/not-a-world", "not_found"],
    ];
    for (const [path, expectedError] of rejectedCases) {
      const result = await rejectedUpgrade(`${base}${path}`);
      expect(result.statusCode, path).toBe(404);
      expect(JSON.parse(result.body ?? "null"), path).toEqual({ error: expectedError });
    }
    const httpOther = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(httpOther.status).toBe(404);
    expect(await httpOther.json()).toEqual({ error: "not_found" });

    // Upstream unavailable returns HTTP 502 before upgrade; other shards keep working.
    await gateways[1]!.close();
    const unavailable = await rejectedUpgrade(`${base}/worlds/beta`);
    expect(unavailable.statusCode).toBe(502);
    expect(JSON.parse(unavailable.body ?? "null")).toEqual({ error: "upstream_unavailable" });
    expect(router.status().shards.find((s) => s.shardId === "s1")?.lastError).toBeTruthy();
    const stillAlive = await connectWs(`${base}/worlds/alpha`);
    stillAlive.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "survivor" });
    expect((await waitForMessage(stillAlive, (m) => m.type === "welcome", "alpha after beta failure")).type).toBe(
      "welcome",
    );
  });

  it("validates options and defaults / to not_found when no default is configured", async () => {
    const alpha = await startSingleWorldUpstream("alpha");
    expect(() => new ShardRouter(null as unknown as ShardRouterOptions)).toThrow(/options/);
    expect(() => new ShardRouter({ shards: [], port: 0 })).toThrow(/shards/);
    expect(() =>
      new ShardRouter({ shards: [{ shardId: "s", port: alpha.port, worlds: ["a"] }], port: -1 }),
    ).toThrow(/port/);
    expect(() =>
      new ShardRouter({ shards: [{ shardId: "s", port: alpha.port, worlds: ["a"] }], port: 0, defaultWorldId: "missing" }),
    ).toThrow(/defaultWorldId/);
    expect(() =>
      new ShardRouter({
        shards: [
          { shardId: "s", port: alpha.port, worlds: ["a"] },
          { shardId: "s", port: alpha.port, worlds: ["b"] },
        ],
        port: 0,
      }),
    ).toThrow(/duplicate shardId/);
    expect(() =>
      new ShardRouter({
        shards: [
          { shardId: "s1", port: alpha.port, worlds: ["a"] },
          { shardId: "s2", port: alpha.port, worlds: ["a"] },
        ],
        port: 0,
      }),
    ).toThrow(/duplicate world route/);

    const { base } = await startRouter({
      shards: [{ shardId: "s0", host: "127.0.0.1", port: alpha.port, worlds: ["alpha"] }],
    });
    const root = await rejectedUpgrade(`${base}/`);
    expect(root.statusCode).toBe(404);
    expect(JSON.parse(root.body ?? "null")).toEqual({ error: "not_found" });
  });

  it("streams large WebSocket frames through a raw tunnel", async () => {
    const echo = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    echoServers.push(echo);
    await new Promise<void>((resolveListen) => echo.once("listening", () => resolveListen()));
    const addr = echo.address();
    if (addr === null || typeof addr === "string") throw new Error("no echo address");
    echo.on("connection", (ws) => {
      ws.on("message", (data) => {
        ws.send(data);
      });
    });
    const { base } = await startRouter({
      shards: [{ shardId: "echo", host: "127.0.0.1", port: addr.port, worlds: ["echo"] }],
      maxBufferedBytes: 4 * 1024 * 1024,
    });
    const client = await connectWs(`${base}/worlds/echo`);
    const payload = "x".repeat(256 * 1024);
    client.send({ payload });
    const echoed = await waitForMessage(
      client,
      (message) => message.payload === payload,
      "large echo frame",
      5000,
    );
    expect((echoed.payload as string).length).toBe(payload.length);
  });

  it("terminates a slow tunnel when buffered outbound bytes exceed maxBufferedBytes", async () => {
    const upstreamSockets = new Set<NetSocket>();
    const upstream = createNetServer((socket) => {
      upstreamSockets.add(socket);
      socket.on("close", () => upstreamSockets.delete(socket));
      let buffer = "";
      let responded = false;
      socket.on("data", (chunk) => {
        if (responded) return;
        buffer += chunk.toString("latin1");
        if (!buffer.includes("\r\n\r\n")) return;
        responded = true;
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
        const payload = Buffer.alloc(64 * 1024, 0x61);
        const timer = setInterval(() => {
          if (socket.destroyed) return;
          socket.write(payload);
        }, 2);
        timer.unref?.();
        socket.once("close", () => clearInterval(timer));
      });
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", () => resolveListen()));
    const upstreamAddress = upstream.address();
    if (upstreamAddress === null || typeof upstreamAddress === "string") {
      throw new Error("no upstream address");
    }
    const warnings: string[] = [];
    const captureLogger = {
      debug: () => {},
      info: () => {},
      warn: (message: string) => {
        warnings.push(message);
      },
      error: () => {},
    };
    let belowRouter: ShardRouter | undefined;
    let client: NetSocket | undefined;
    try {
      const started = await startRouter({
        shards: [
          {
            shardId: "slow",
            host: "127.0.0.1",
            port: upstreamAddress.port,
            worlds: ["slow"],
          },
        ],
        maxBufferedBytes: 16 * 1024,
        logger: captureLogger,
      });
      belowRouter = started.router;
      client = netConnect({ host: "127.0.0.1", port: started.port });
      const closed = new Promise<void>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error("timeout waiting for backpressure teardown")),
          3000,
        );
        timer.unref?.();
        let header = "";
        let paused = false;
        client!.on("data", (chunk) => {
          if (paused) return;
          header += chunk.toString("latin1");
          if (header.includes("\r\n\r\n")) {
            paused = true;
            client!.pause();
            setTimeout(() => {
              try {
                client!.resume();
              } catch {
                // already closed
              }
            }, 120).unref?.();
          }
        });
        client!.once("error", () => {
          // Expected when the tunnel is destroyed.
        });
        client!.once("close", () => {
          clearTimeout(timer);
          resolveClose();
        });
      });
      client.write(
        "GET /worlds/slow HTTP/1.1\r\n" +
          "Host: 127.0.0.1\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      await closed;
      await waitFor(
        () =>
          warnings.includes("shard tunnel backpressure limit exceeded; closing connection")
            ? true
            : undefined,
        "backpressure warning",
        1000,
      );
      expect(belowRouter.status().activeConnections).toBe(0);
      expect(belowRouter.status().shards[0]!.totalConnections).toBe(1);
    } finally {
      try {
        client?.destroy();
      } catch {
        // best effort
      }
      for (const socket of upstreamSockets) {
        try {
          socket.destroy();
        } catch {
          // best effort
        }
      }
      await new Promise<void>((resolveClose) => upstream.close(() => resolveClose()));
    }
  });
});

// ---------------------------------------------------------------------------
// Supervisor config parsing tests
// ---------------------------------------------------------------------------

describe("serve-shards config", () => {
  it("partitions WORLDS round-robin, maps ops/transfer env, and validates collisions", () => {
    const options = buildShardSupervisorOptions(
      {
        WORLDS: "alpha:demo,beta:survival,gamma:town",
        SHARD_COUNT: "2",
        SHARD_PORTS: "41001,41002",
        PORT: "41000",
        HOST: "127.0.0.1",
        WORLD_DATA_DIR: "/tmp/world-data",
        SHARD_DATA_MODE: "per-shard",
        SHARD_OPS_PORT_BASE: "42000",
        SHARD_TRANSFER_SECRET: "shared-secret",
        SHARD_WORKER_COMMAND: "/bin/echo",
        SHARD_WORKER_ARGS: '["hello","world"]',
      },
      REPO_ROOT,
    );
    expect(options.shards).toHaveLength(2);
    expect(options.shards[0]!.shardId).toBe("shard-0");
    expect(options.shards[0]!.worlds).toEqual(["alpha", "gamma"]);
    expect(options.shards[0]!.port).toBe(41001);
    expect(options.shards[0]!.opsPort).toBe(42000);
    expect(options.shards[1]!.worlds).toEqual(["beta"]);
    expect(options.shards[1]!.opsPort).toBe(42001);
    expect(options.shards[0]!.env.WORLDS).toBe("alpha:demo,gamma:town");
    expect(options.shards[1]!.env.WORLDS).toBe("beta:survival");
    expect(options.shards[0]!.env.WORLD_DATA_DIR).toBe("/tmp/world-data/shard-0");
    expect(options.shards[0]!.env.WORLD_DB_PATH).toBe("/tmp/world-data/shard-0/worlds.sqlite");
    expect(options.shards[0]!.env.OPS_PORT).toBe("42000");
    expect(options.shards[0]!.env.SHARD_TRANSFER_SECRET).toBe("shared-secret");
    const endpoints = JSON.parse(options.shards[0]!.env.SHARD_TRANSFER_ENDPOINTS!) as Record<
      string,
      string
    >;
    expect(endpoints).toEqual({
      alpha: "http://127.0.0.1:42000",
      gamma: "http://127.0.0.1:42000",
      beta: "http://127.0.0.1:42001",
    });
    expect(options.public.defaultWorldId).toBe("alpha");
    expect(options.worker.command).toBe("/bin/echo");
    expect(options.worker.args).toEqual(["hello", "world"]);

    expect(() => parseWorldsSpec("")).toThrow(/WORLDS/);
    expect(() => parseWorldsSpec("a:demo,a:demo")).toThrow(/Duplicate/);
    expect(() => parseWorldsSpec("bad")).toThrow(/expected/);
    expect(() =>
      buildShardSupervisorOptions({ WORLDS: "alpha:demo", SHARD_PORTS: "41001", SHARD_BASE_PORT: "41000" }, REPO_ROOT),
    ).toThrow(/not both/);
    expect(() =>
      buildShardSupervisorOptions({ WORLDS: "alpha:demo", SHARD_COUNT: "2" }, REPO_ROOT),
    ).toThrow(/Invalid SHARD_COUNT/);
    expect(() =>
      buildShardSupervisorOptions(
        { WORLDS: "alpha:demo", SHARD_PORTS: "41001", PORT: "41001" },
        REPO_ROOT,
      ),
    ).toThrow(/Port collision/);
    expect(() =>
      buildShardSupervisorOptions(
        { WORLDS: "alpha:demo", SHARD_DATA_MODE: "weird" },
        REPO_ROOT,
      ),
    ).toThrow(/SHARD_DATA_MODE/);
  });
});

// ---------------------------------------------------------------------------
// Multi-process supervisor integration tests
// ---------------------------------------------------------------------------

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createNetServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address !== null && typeof address === "object" ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function getConsecutiveFreePorts(count: number): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const base = 20_000 + Math.floor(Math.random() * 30_000);
    if (base + count - 1 > 65_535) continue;
    const servers: NetServer[] = [];
    let ok = true;
    for (let index = 0; index < count; index += 1) {
      try {
        const server = createNetServer();
        await new Promise<void>((resolveListen, reject) => {
          server.once("error", reject);
          server.listen(base + index, "127.0.0.1", () => resolveListen());
        });
        servers.push(server);
      } catch {
        ok = false;
        break;
      }
    }
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      ),
    );
    if (ok) return base;
  }
  throw new Error("could not find consecutive free ports");
}

function cleanTestEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const keys = [
    "WORLDS",
    "GAME",
    "WORLD_ID",
    "PORT",
    "HOST",
    "OPS_PORT",
    "OPS_HOST",
    "ADMIN_TOKEN",
    "AUTH_TOKEN",
    "ACCOUNTS_FILE",
    "WORLD_DATA_DIR",
    "WORLD_DB_PATH",
    "WORLD_STORE",
    "SHARD_COUNT",
    "SHARD_PORTS",
    "SHARD_BASE_PORT",
    "SHARD_OPS_PORT_BASE",
    "SHARD_DATA_MODE",
    "SHARD_HOST",
    "SHARD_TRANSFER_SECRET",
    "SHARD_TRANSFER_ENDPOINTS",
    "SHARD_WORKER_COMMAND",
    "SHARD_WORKER_ARGS",
    "SHARD_READY_TIMEOUT_MS",
    "SHARD_SHUTDOWN_GRACE_MS",
    "SHARD_RESTART_INITIAL_MS",
    "SHARD_RESTART_MAX_DELAY_MS",
    "SHARD_MAX_RESTARTS",
    "SHARD_RESTART_RESET_MS",
    "TRACE_RECORD_PATH",
    "TRANSFER_TICKET_TTL_TICKS",
    "TOWN_AI_BASE_URL",
  ];
  for (const key of keys) delete env[key];
  env.TOWN_ENV_FILE = "/nonexistent/opencode-test-env";
  env.LOG_LEVEL = "info";
  return env;
}

function spawnShards(env: NodeJS.ProcessEnv): SupervisorHandle {
  const child = spawn(process.execPath, [TSX_CLI, SERVE_SHARDS_SCRIPT], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const handle: SupervisorHandle = {
    child,
    output: "",
    exited: false,
    knownWorkerPids: new Set<number>(),
    getOutput: () => handle.output,
    closed: Promise.resolve({ code: null, signal: null }),
  };
  handle.closed = new Promise((resolveClose) => {
    child.once("close", (code, signal) => {
      handle.exited = true;
      resolveClose({ code, signal });
    });
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    handle.output += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    handle.output += chunk;
  });
  supervisors.push(handle);
  return handle;
}

async function waitForHealth(
  port: number,
  predicate: (body: Record<string, any>) => boolean,
  label: string,
  supervisor?: SupervisorHandle,
  timeoutMs = 15_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    if (supervisor?.exited) {
      throw new Error(
        `supervisor exited before ${label} (output: ${supervisor.getOutput().slice(-2000)})`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) {
        const body = (await response.json()) as Record<string, any>;
        if (Array.isArray(body.supervisor?.shards)) {
          for (const shard of body.supervisor.shards) {
            if (typeof shard.pid === "number" && shard.pid > 0) {
              supervisor?.knownWorkerPids.add(shard.pid);
            }
          }
        }
        if (predicate(body)) return body;
      }
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for ${label}: ${lastError instanceof Error ? lastError.message : String(lastError ?? "predicate false")}\n${supervisor?.getOutput().slice(-2000) ?? ""}`,
      );
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
  }
}

async function stopSupervisor(
  handle: SupervisorHandle,
  signal: NodeJS.Signals = "SIGTERM",
  timeoutMs = 10_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (!handle.exited) handle.child.kill(signal);
  const result = await Promise.race([
    handle.closed,
    new Promise<null>((resolveTimeout) => setTimeout(() => resolveTimeout(null), timeoutMs)),
  ]);
  if (result === null) {
    try {
      handle.child.kill("SIGKILL");
    } catch {
      // best effort
    }
    throw new Error(`supervisor did not exit within ${timeoutMs}ms: ${handle.getOutput().slice(-2000)}`);
  }
  return result;
}

describe("multi-process shard supervisor", () => {
  it("handles cross-shard participant transfer through gateway/workers with ticket handoff and redacted logs", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "shards-transfer-"));
    tempDirs.push(dataDir);
    const publicPort = await getFreePort();
    const shardPorts = [await getFreePort(), await getFreePort()];
    const opsBase = await getConsecutiveFreePorts(2);
    const adminToken = "admin-secret-shards-test";
    const env = cleanTestEnv();
    Object.assign(env, {
      WORLDS: "alpha:demo,beta:demo",
      SHARD_COUNT: "2",
      SHARD_PORTS: shardPorts.join(","),
      SHARD_OPS_PORT_BASE: String(opsBase),
      PORT: String(publicPort),
      HOST: "127.0.0.1",
      WORLD_DATA_DIR: dataDir,
      ADMIN_TOKEN: adminToken,
      SHARD_READY_TIMEOUT_MS: "15000",
      SHARD_SHUTDOWN_GRACE_MS: "5000",
      SHARD_RESTART_INITIAL_MS: "100",
      SHARD_RESTART_MAX_DELAY_MS: "500",
    });
    const supervisor = spawnShards(env);
    const startedAt = Date.now();
    const health = await waitForHealth(
      publicPort,
      (body) =>
        body.ok === true &&
        body.supervisor?.ready === true &&
        Array.isArray(body.supervisor.shards) &&
        body.supervisor.shards.every((shard: any) => shard.state === "ready"),
      "supervisor ready",
      supervisor,
    );
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(health.shards).toHaveLength(2);
    expect(health.worlds.find((route: any) => route.worldId === "alpha").shardId).toBe("shard-0");
    expect(health.worlds.find((route: any) => route.worldId === "beta").shardId).toBe("shard-1");

    const sourceClient = await connectWs(`ws://127.0.0.1:${publicPort}/worlds/alpha`);
    sourceClient.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" });
    const welcome = await waitForMessage(sourceClient, (m) => m.type === "welcome", "source welcome", 5000);
    const sourceEntityId = welcome.entityId as number;
    await waitForMessage(
      sourceClient,
      (m) => m.type === "state" && m.full === true,
      "source full state",
      5000,
    );
    sourceClient.send({
      type: "command",
      name: "move",
      payload: { dx: 1, dy: 0 },
      requestId: "move-1",
    });
    await waitForMessage(
      sourceClient,
      (m) =>
        m.type === "state" &&
        m.upsert?.[String(sourceEntityId)]?.transform !== undefined &&
        m.upsert[String(sourceEntityId)].transform.x > -2.95,
      "source moved",
      5000,
    );
    sourceClient.send({
      type: "command",
      name: "move",
      payload: { dx: 0, dy: 0 },
      requestId: "stop-1",
    });
    await waitForMessage(
      sourceClient,
      (m) => m.type === "commandResult" && m.requestId === "stop-1" && m.ok === true,
      "stop ack",
      5000,
    );
    sourceClient.send({ type: "ping", t: 1234 });
    await waitForMessage(sourceClient, (m) => m.type === "pong" && m.t === 1234, "ping barrier", 5000);
    const sourceView = viewOf(sourceClient.messages);
    const sourceX = sourceView.get(sourceEntityId)?.transform?.x as number;
    expect(typeof sourceX).toBe("number");

    const transferRes = await fetch(
      `http://127.0.0.1:${opsBase}/worlds/alpha/admin/transfer`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ participantKey: "alice", targetWorldId: "beta" }),
      },
    );
    const transferText = await transferRes.text();
    expect(transferRes.status, transferText).toBe(200);
    const transferBody = JSON.parse(transferText) as Record<string, any>;
    expect(transferBody.ok).toBe(true);
    expect(transferBody.sourceWorldId).toBe("alpha");
    expect(transferBody.targetWorldId).toBe("beta");
    expect(transferBody.delivered).toBe(true);
    expect(transferBody.entityTransferred).toBe(true);
    expect(transferBody.ticket).toBeUndefined();
    expect(typeof transferBody.ticketFingerprint).toBe("string");

    const transferState = await waitForMessage(
      sourceClient,
      (m) =>
        m.type === "state" &&
        Array.isArray(m.events) &&
        m.events.some((event: any) => event.name === "transfer"),
      "transfer event",
      5000,
    );
    const transferEvent = (transferState.events as any[]).find(
      (event) => event.name === "transfer",
    );
    const ticket = transferEvent?.payload?.ticket as string;
    expect(transferEvent?.payload?.targetWorldId).toBe("beta");
    expect(typeof ticket).toBe("string");
    expect(ticket.length).toBeGreaterThanOrEqual(32);
    expect(typeof transferEvent?.payload?.expiresAtTick).toBe("number");
    expect(transferText).not.toContain(ticket);

    const sourceClosed = await waitFor(() => sourceClient.closed ?? undefined, "source closed", 5000);
    expect(sourceClosed).toEqual({ code: 4002, reason: "transferred" });

    const destClient = await connectWs(`ws://127.0.0.1:${publicPort}/worlds/beta`);
    destClient.send({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "alice",
      transferTicket: ticket,
    });
    const destWelcome = await waitForMessage(destClient, (m) => m.type === "welcome", "dest welcome", 5000);
    expect(typeof destWelcome.entityId).toBe("number");
    const destState = await waitForMessage(
      destClient,
      (m) => m.type === "state" && m.full === true,
      "dest full state",
      5000,
    );
    const destEntity = destState.upsert[String(destWelcome.entityId)];
    expect(destEntity?.kind).toBe("player");
    expect(destEntity?.components?.Player).toEqual({ color: "#4ade80" });
    expect(destEntity?.components?.Intent).toBeUndefined();
    expect(destEntity?.transform?.x).toBeCloseTo(sourceX, 3);

    // Ticket replay is rejected even though it was already consumed.
    const replayClient = await connectWs(`ws://127.0.0.1:${publicPort}/worlds/beta`);
    replayClient.send({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "alice",
      transferTicket: ticket,
    });
    const replayReject = await waitForMessage(replayClient, (m) => m.type === "reject", "replay reject", 5000);
    expect(replayReject.reason).toBe("transfer_invalid");

    // Neither supervisor/worker logs nor admin audit responses contain the raw ticket.
    expect(supervisor.getOutput()).not.toContain(ticket);
    for (const opsPort of [opsBase, opsBase + 1]) {
      const auditRes = await fetch(`http://127.0.0.1:${opsPort}/admin/audit?limit=200`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(auditRes.status).toBe(200);
      const auditText = await auditRes.text();
      expect(auditText).not.toContain(ticket);
      expect(auditText).toContain("transfer");
    }

    const exit = await stopSupervisor(supervisor, "SIGTERM", 10_000);
    expect(exit.code).toBe(0);
    // Graceful SIGTERM flushed final snapshots; the transferred entity is in beta.
    const store = new FileWorldStore(dataDir);
    const alphaSnapshot = await store.load("alpha");
    const betaSnapshot = await store.load("beta");
    expect(alphaSnapshot).not.toBeNull();
    expect(betaSnapshot).not.toBeNull();
    expect(alphaSnapshot!.entities.some((entity) => entity.ownerKey === "alice")).toBe(false);
    expect(betaSnapshot!.entities.some((entity) => entity.ownerKey === "alice")).toBe(true);
    for (const pid of supervisor.knownWorkerPids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  }, 30_000);

  it("partitions worlds across shards, restarts a killed worker, and shuts down gracefully", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "shards-restart-"));
    tempDirs.push(dataDir);
    const publicPort = await getFreePort();
    const shardPorts = [await getFreePort(), await getFreePort()];
    const env = cleanTestEnv();
    Object.assign(env, {
      WORLDS: "alpha:demo,beta:demo",
      SHARD_COUNT: "2",
      SHARD_PORTS: shardPorts.join(","),
      PORT: String(publicPort),
      HOST: "127.0.0.1",
      WORLD_DATA_DIR: dataDir,
      SHARD_READY_TIMEOUT_MS: "15000",
      SHARD_SHUTDOWN_GRACE_MS: "5000",
      SHARD_RESTART_INITIAL_MS: "100",
      SHARD_RESTART_MAX_DELAY_MS: "500",
      SHARD_MAX_RESTARTS: "3",
      SHARD_RESTART_RESET_MS: "5000",
    });
    const supervisor = spawnShards(env);
    const health = await waitForHealth(
      publicPort,
      (body) =>
        body.ok === true &&
        body.supervisor?.ready === true &&
        body.supervisor.shards.every((shard: any) => shard.state === "ready"),
      "supervisor ready (ops disabled)",
      supervisor,
    );
    const alphaShard = health.supervisor.shards.find((shard: any) => shard.shardId === "shard-0");
    const betaShard = health.supervisor.shards.find((shard: any) => shard.shardId === "shard-1");
    expect(alphaShard.opsPort).toBeNull();
    expect(alphaShard.worlds).toEqual(["alpha"]);
    expect(betaShard.worlds).toEqual(["beta"]);
    const oldAlphaPid = alphaShard.pid as number;
    expect(typeof oldAlphaPid).toBe("number");

    const alphaClient = await connectWs(`ws://127.0.0.1:${publicPort}/worlds/alpha`);
    alphaClient.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" });
    const welcome = await waitForMessage(alphaClient, (m) => m.type === "welcome", "alpha welcome", 5000);
    expect(welcome.participantKey).toBe("alice");
    await waitForMessage(
      alphaClient,
      (m) => m.type === "state" && m.full === true,
      "alpha full state",
      5000,
    );

    const restartStartedAt = Date.now();
    process.kill(oldAlphaPid, "SIGKILL");
    const healthAfterRestart = await waitForHealth(
      publicPort,
      (body) => {
        const shard = Array.isArray(body.supervisor?.shards)
          ? body.supervisor.shards.find((entry: any) => entry.shardId === "shard-0")
          : undefined;
        return (
          shard !== undefined &&
          shard.state === "ready" &&
          typeof shard.pid === "number" &&
          shard.pid !== oldAlphaPid &&
          shard.restarts >= 1
        );
      },
      "shard-0 restarted and ready",
      supervisor,
      15_000,
    );
    const restartMs = Date.now() - restartStartedAt;
    expect(restartMs).toBeLessThan(15_000);
    const restartedAlpha = healthAfterRestart.supervisor.shards.find(
      (shard: any) => shard.shardId === "shard-0",
    );
    const restartedBeta = healthAfterRestart.supervisor.shards.find(
      (shard: any) => shard.shardId === "shard-1",
    );
    expect(restartedAlpha.pid).not.toBe(oldAlphaPid);
    expect(restartedBeta.pid).toBe(betaShard.pid);
    expect(restartedBeta.state).toBe("ready");

    // Old client connection was dropped by the worker crash.
    const closed = await waitFor(() => alphaClient.closed ?? undefined, "old alpha client closed", 3000);
    expect(typeof closed.code).toBe("number");

    // Reconnect through the still-running gateway after restart.
    const reconnected = await connectWs(`ws://127.0.0.1:${publicPort}/worlds/alpha`);
    reconnected.send({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bob" });
    const bobWelcome = await waitForMessage(reconnected, (m) => m.type === "welcome", "post-restart welcome", 5000);
    expect(bobWelcome.participantKey).toBe("bob");
    await waitForMessage(
      reconnected,
      (m) => m.type === "state" && m.full === true,
      "post-restart full state",
      5000,
    );

    const exit = await stopSupervisor(supervisor, "SIGTERM", 10_000);
    expect(exit.code).toBe(0);
    expect(existsSync(join(dataDir, "alpha.json"))).toBe(true);
    expect(existsSync(join(dataDir, "beta.json"))).toBe(true);
    const store = new FileWorldStore(dataDir);
    expect((await store.load("alpha"))?.entities.some((entity) => entity.ownerKey === "bob")).toBe(
      true,
    );
    expect(await store.load("beta")).not.toBeNull();
  }, 30_000);
});
