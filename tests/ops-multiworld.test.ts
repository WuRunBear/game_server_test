import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import type { WorldStore } from "../src/persistence/types.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WorldManager } from "../src/server/world-manager.js";

const managers: WorldManager[] = [];
const servers: OpsServer[] = [];

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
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
}

interface MultiFixture {
  manager: WorldManager;
  alpha: ReturnType<WorldManager["require"]>;
  beta: ReturnType<WorldManager["require"]>;
  alphaStore: MemoryWorldStore;
  betaStore: MemoryWorldStore;
}

async function makeManager(): Promise<MultiFixture> {
  const alphaStore = new MemoryWorldStore();
  const betaStore = new MemoryWorldStore();
  const manager = await WorldManager.create({
    worlds: [
      {
        worldId: "alpha",
        server: { game: demoGame, tickRate: 20 },
        store: alphaStore,
        saveOnStop: false,
      },
      {
        worldId: "beta",
        server: { game: demoGame, tickRate: 50 },
        store: betaStore,
        saveOnStop: false,
      },
    ],
    logger: silentLogger(),
  });
  managers.push(manager);
  return {
    manager,
    alpha: manager.require("alpha"),
    beta: manager.require("beta"),
    alphaStore,
    betaStore,
  };
}

async function startOps(
  manager: WorldManager,
  adminToken?: string,
): Promise<{ server: OpsServer; base: string; port: number }> {
  const server = new OpsServer({
    manager,
    port: 0,
    ...(adminToken !== undefined ? { adminToken } : {}),
    logger: silentLogger(),
  });
  const addr = await server.start();
  servers.push(server);
  return { server, base: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

function join(
  host: ReturnType<WorldManager["require"]>,
  conn: FakeConnection,
  participantKey: string,
): Record<string, any> {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey }),
  );
  const messages = conn.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  const last = messages[messages.length - 1];
  if (last === undefined) throw new Error("expected a welcome message");
  return last;
}

async function jsonBody<T = Record<string, any>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.close();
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

describe("OpsServer multi-world", () => {
  it("serves public /health, /worlds, per-world health and labeled Prometheus metrics", async () => {
    const fixture = await makeManager();
    const { manager, alpha, beta } = fixture;
    join(alpha, new FakeConnection("alpha-alice"), "alice");
    join(beta, new FakeConnection("beta-bob"), "bob");
    alpha.step();
    alpha.step();
    beta.step();
    const { base } = await startOps(manager, "secret");

    const expectedAlpha = {
      worldId: "alpha",
      gameId: "demo",
      running: false,
      tick: 2,
      tickRate: 20,
      sessions: 1,
      connections: 1,
      saves: 0,
    };
    const expectedBeta = {
      worldId: "beta",
      gameId: "demo",
      running: false,
      tick: 1,
      tickRate: 50,
      sessions: 1,
      connections: 1,
      saves: 0,
    };

    const healthRes = await fetch(`${base}/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    expect(await jsonBody(healthRes)).toEqual({
      ok: true,
      status: "ok",
      multiWorld: true,
      worlds: [expectedAlpha, expectedBeta],
      totals: {
        worlds: 2,
        sessions: 2,
        connections: 2,
        saves: 0,
      },
    });

    const worldsRes = await fetch(`${base}/worlds`);
    expect(worldsRes.status).toBe(200);
    expect(await jsonBody(worldsRes)).toEqual({
      worlds: [expectedAlpha, expectedBeta],
    });

    const alphaHealth = await fetch(`${base}/worlds/alpha/health`);
    expect(alphaHealth.status).toBe(200);
    expect(await jsonBody(alphaHealth)).toEqual({
      ok: true,
      status: "ok",
      ...expectedAlpha,
    });
    const unknownHealth = await fetch(`${base}/worlds/missing/health`);
    expect(unknownHealth.status).toBe(404);
    expect(await jsonBody(unknownHealth)).toEqual({ error: "unknown_world" });

    const metricsRes = await fetch(`${base}/metrics`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("content-type")).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    );
    expect(metricsRes.headers.get("cache-control")).toBe("no-store");
    const text = await metricsRes.text();
    expect(text.endsWith("\n")).toBe(true);
    const lines = new Set(text.split("\n"));
    for (const expectedLine of [
      "# TYPE pws_world_info gauge",
      'pws_world_info{world_id="alpha",game_id="demo"} 1',
      'pws_world_info{world_id="beta",game_id="demo"} 1',
      'pws_tick{world_id="alpha"} 2',
      'pws_tick{world_id="beta"} 1',
      'pws_tick_rate{world_id="alpha"} 20',
      'pws_tick_rate{world_id="beta"} 50',
      'pws_entities{world_id="alpha"} 6',
      'pws_entities{world_id="beta"} 6',
      'pws_sessions{world_id="alpha"} 1',
      'pws_sessions{world_id="beta"} 1',
      'pws_connections{world_id="alpha"} 1',
      'pws_connections{world_id="beta"} 1',
      'pws_saves_total{world_id="alpha"} 0',
      'pws_saves_total{world_id="beta"} 0',
      'pws_running{world_id="alpha"} 0',
      'pws_running{world_id="beta"} 0',
      "pws_worlds_total 2",
    ]) {
      expect(lines.has(expectedLine)).toBe(true);
    }
    expect(text).toMatch(/^pws_uptime_seconds \d+$/m);
    expect(lines.has("pws_tick 2")).toBe(false);

    // Public endpoints ignore admin auth requirements.
    for (const path of ["/health", "/worlds", "/worlds/alpha/health", "/metrics"]) {
      const res = await fetch(`${base}${path}`, {
        headers: { Authorization: "Bearer wrong" },
      });
      expect(res.status).toBe(200);
    }
  });

  it("escapes backslash, quotes and newlines in Prometheus label values", async () => {
    const worldId = 'odd"world\\slash\nline';
    const store = new MemoryWorldStore();
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId,
          server: { game: demoGame },
          store,
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const { base } = await startOps(manager);

    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain(
      'pws_world_info{world_id="odd\\"world\\\\slash\\nline",game_id="demo"} 1',
    );
    expect(text).toContain('pws_world_info{world_id="odd\\"world\\\\slash\\nline",game_id="demo"} 1\n');
  });

  it("serves admin /status, /admin/save, /admin/save-all and per-world status/save", async () => {
    const { manager, alpha, beta, alphaStore, betaStore } = await makeManager();
    const aliceConn = new FakeConnection("alpha-alice");
    const aliceWelcome = join(alpha, aliceConn, "alice");
    alpha.step();
    alpha.step();
    beta.step();
    const beforeStart = Date.now();
    const { base } = await startOps(manager, "secret");
    const auth = { Authorization: "Bearer secret" };

    const unauthorized = await fetch(`${base}/status`);
    expect(unauthorized.status).toBe(401);
    expect(await jsonBody(unauthorized)).toEqual({ error: "unauthorized" });
    const wrongToken = await fetch(`${base}/status`, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(wrongToken.status).toBe(401);
    const wrongSave = await fetch(`${base}/admin/save`, { method: "POST" });
    expect(wrongSave.status).toBe(401);
    expect(alphaStore.has("alpha")).toBe(false);

    const statusRes = await fetch(`${base}/status`, { headers: auth });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("cache-control")).toBe("no-store");
    const status = await jsonBody(statusRes);
    expect(status.multiWorld).toBe(true);
    expect(typeof status.startedAt).toBe("number");
    expect(status.startedAt).toBeGreaterThanOrEqual(beforeStart);
    expect(status.startedAt).toBeLessThanOrEqual(Date.now());
    expect(typeof status.uptimeMs).toBe("number");
    expect(status.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(status.worlds).toEqual([
      {
        worldId: "alpha",
        gameId: "demo",
        tick: 2,
        tickRate: 20,
        running: false,
        saves: 0,
        entities: 6,
        connections: 1,
        sessions: [
          {
            sessionId: aliceWelcome.sessionId,
            participantKey: "alice",
            entityId: alpha.server.world.findByOwnerKey("alice"),
            connectedAtTick: 0,
          },
        ],
      },
      {
        worldId: "beta",
        gameId: "demo",
        tick: 1,
        tickRate: 50,
        running: false,
        saves: 0,
        entities: 5,
        connections: 0,
        sessions: [],
      },
    ]);

    const betaStatusRes = await fetch(`${base}/worlds/beta/status`, { headers: auth });
    expect(betaStatusRes.status).toBe(200);
    expect(await jsonBody(betaStatusRes)).toEqual({
      worldId: "beta",
      gameId: "demo",
      tick: 1,
      tickRate: 50,
      running: false,
      saves: 0,
      entities: 5,
      connections: 0,
      sessions: [],
    });
    const unknownStatus = await fetch(`${base}/worlds/missing/status`, { headers: auth });
    expect(unknownStatus.status).toBe(404);
    expect(await jsonBody(unknownStatus)).toEqual({ error: "unknown_world" });
    const unauthWorldStatus = await fetch(`${base}/worlds/alpha/status`);
    expect(unauthWorldStatus.status).toBe(401);

    const saveRes = await fetch(`${base}/admin/save`, { method: "POST", headers: auth });
    expect(saveRes.status).toBe(200);
    expect(await jsonBody(saveRes)).toEqual({
      ok: true,
      multiWorld: true,
      worlds: [
        { worldId: "alpha", tick: 2, saves: 1 },
        { worldId: "beta", tick: 1, saves: 1 },
      ],
    });
    expect(alphaStore.has("alpha")).toBe(true);
    expect(betaStore.has("beta")).toBe(true);
    expect((await alphaStore.load("alpha"))?.tick).toBe(2);
    expect((await betaStore.load("beta"))?.tick).toBe(1);

    const saveAllRes = await fetch(`${base}/admin/save-all`, { method: "POST", headers: auth });
    expect(saveAllRes.status).toBe(200);
    expect(await jsonBody(saveAllRes)).toEqual({
      ok: true,
      multiWorld: true,
      worlds: [
        { worldId: "alpha", tick: 2, saves: 2 },
        { worldId: "beta", tick: 1, saves: 2 },
      ],
    });
    expect(alpha.saves).toBe(2);
    expect(beta.saves).toBe(2);

    const alphaSaveRes = await fetch(`${base}/worlds/alpha/admin/save`, {
      method: "POST",
      headers: auth,
    });
    expect(alphaSaveRes.status).toBe(200);
    expect(await jsonBody(alphaSaveRes)).toEqual({
      ok: true,
      persisted: true,
      tick: 2,
      saves: 3,
    });
    expect(alpha.saves).toBe(3);
    expect(beta.saves).toBe(2);
    expect((await betaStore.load("beta"))?.tick).toBe(1);

    const unknownSave = await fetch(`${base}/worlds/missing/admin/save`, {
      method: "POST",
      headers: auth,
    });
    expect(unknownSave.status).toBe(404);
    expect(await jsonBody(unknownSave)).toEqual({ error: "unknown_world" });

    const saveStatus = await jsonBody(await fetch(`${base}/status`, { headers: auth }));
    expect(
      (saveStatus.worlds as Array<Record<string, any>>).map((entry) => ({
        worldId: entry.worldId,
        saves: entry.saves,
      })),
    ).toEqual([
      { worldId: "alpha", saves: 3 },
      { worldId: "beta", saves: 2 },
    ]);
  });

  it("reports multi-world save failures with save_failed without breaking health", async () => {
    const failingStore: WorldStore = {
      load: async () => null,
      save: async () => {
        throw new Error("disk full");
      },
    };
    const okStore = new MemoryWorldStore();
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "broken",
          server: { game: demoGame },
          store: failingStore,
          saveOnStop: false,
        },
        {
          worldId: "ok",
          server: { game: demoGame },
          store: okStore,
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const { base } = await startOps(manager, "tok");
    const auth = { Authorization: "Bearer tok" };

    for (const [path, method] of [
      ["/admin/save", "POST"],
      ["/admin/save-all", "POST"],
      ["/worlds/broken/admin/save", "POST"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers: auth });
      expect(res.status).toBe(500);
      expect(await jsonBody(res)).toEqual({
        ok: false,
        error: "save_failed",
        message: "disk full",
      });
    }

    const okSave = await fetch(`${base}/worlds/ok/admin/save`, {
      method: "POST",
      headers: auth,
    });
    expect(okSave.status).toBe(200);
    expect(await jsonBody(okSave)).toEqual({
      ok: true,
      persisted: true,
      tick: 0,
      // Prior save / save-all calls each persisted the healthy world too.
      saves: 3,
    });
    expect(okStore.has("ok")).toBe(true);

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    const body = await jsonBody(health);
    expect(body.ok).toBe(true);
    expect(body.multiWorld).toBe(true);
    expect(body.totals.worlds).toBe(2);
  });

  it("kicks participants and sessions in multi-world mode and preserves owned entities", async () => {
    const { manager, alpha, beta } = await makeManager();
    const aliceConn = new FakeConnection("alpha-alice");
    const aliceWelcome = join(alpha, aliceConn, "alice");
    const bobConn = new FakeConnection("beta-bob");
    const bobWelcome = join(beta, bobConn, "bob");
    const aliceEntity = alpha.server.world.findByOwnerKey("alice");
    const bobEntity = beta.server.world.findByOwnerKey("bob");
    expect(aliceEntity).toBeDefined();
    expect(bobEntity).toBeDefined();

    const { base } = await startOps(manager, "secret");
    const auth = { Authorization: "Bearer secret" };
    const postKick = (
      path: string,
      body: string | Record<string, unknown>,
      headers: Record<string, string> = auth,
    ) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    const invalidCases: Array<{
      path: string;
      body: string | Record<string, unknown>;
      status: number;
      error: string;
    }> = [
      { path: "/admin/kick", body: "{bad", status: 400, error: "invalid_json" },
      { path: "/admin/kick", body: "[]", status: 400, error: "invalid_json" },
      {
        path: "/admin/kick",
        body: { participantKey: "alice" },
        status: 400,
        error: "unknown_world",
      },
      {
        path: "/admin/kick",
        body: { worldId: 42, participantKey: "alice" },
        status: 400,
        error: "unknown_world",
      },
      {
        path: "/admin/kick",
        body: { worldId: "alpha" },
        status: 400,
        error: "invalid_request",
      },
      {
        path: "/admin/kick",
        body: { worldId: "alpha", sessionId: "" },
        status: 400,
        error: "invalid_request",
      },
      {
        path: "/admin/kick",
        body: { worldId: "alpha", sessionId: "s1", reason: "x".repeat(201) },
        status: 400,
        error: "invalid_request",
      },
      {
        path: "/admin/kick",
        body: { worldId: "missing", participantKey: "alice" },
        status: 404,
        error: "unknown_world",
      },
      {
        path: "/admin/kick",
        body: { worldId: "alpha", sessionId: "missing" },
        status: 404,
        error: "session_not_found",
      },
      {
        path: "/worlds/missing/admin/kick",
        body: { participantKey: "alice" },
        status: 404,
        error: "unknown_world",
      },
      {
        path: "/worlds/alpha/admin/kick",
        body: "{bad",
        status: 400,
        error: "invalid_json",
      },
    ];
    for (const testCase of invalidCases) {
      const res = await postKick(testCase.path, testCase.body);
      expect(res.status).toBe(testCase.status);
      expect(await jsonBody(res)).toEqual({ error: testCase.error });
    }
    expect(aliceConn.closed).toBe(false);
    expect(bobConn.closed).toBe(false);
    expect(alpha.server.listSessions()).toHaveLength(1);
    expect(beta.server.listSessions()).toHaveLength(1);

    const unauthKick = await postKick(
      "/admin/kick",
      { worldId: "alpha", participantKey: "alice" },
      {},
    );
    expect(unauthKick.status).toBe(401);
    const oversizedKick = await postKick("/admin/kick", "x".repeat(70 * 1024));
    expect(oversizedKick.status).toBe(413);
    expect(await jsonBody(oversizedKick)).toEqual({ error: "payload_too_large" });

    const kickByKey = await postKick("/admin/kick", {
      worldId: "alpha",
      participantKey: "alice",
      reason: "spam",
    });
    expect(kickByKey.status).toBe(200);
    expect(await jsonBody(kickByKey)).toEqual({
      ok: true,
      worldId: "alpha",
      sessionId: aliceWelcome.sessionId,
      participantKey: "alice",
      reason: "spam",
    });
    expect(aliceConn.closed).toBe(true);
    expect(aliceConn.closeCode).toBe(4001);
    expect(aliceConn.closeReason).toBe("spam");
    expect(alpha.server.listSessions()).toEqual([]);
    expect(alpha.server.connectionCount).toBe(0);
    expect(alpha.server.world.hasEntity(aliceEntity!)).toBe(true);
    expect(alpha.server.world.getOwnerKey(aliceEntity!)).toBe("alice");
    expect(beta.server.listSessions()).toHaveLength(1);
    expect(bobConn.closed).toBe(false);

    // Same participant key rejoins immediately and auto-binds the preserved entity.
    const aliceAgain = new FakeConnection("alpha-alice-2");
    const rejoinWelcome = join(alpha, aliceAgain, "alice");
    expect(rejoinWelcome.type).toBe("welcome");
    expect(rejoinWelcome.entityId).toBe(aliceEntity);
    expect(rejoinWelcome.sessionId).not.toBe(aliceWelcome.sessionId);

    const kickBySessionId = await postKick("/admin/kick", {
      worldId: "alpha",
      sessionId: rejoinWelcome.sessionId,
    });
    expect(kickBySessionId.status).toBe(200);
    const kickSessionBody = await jsonBody(kickBySessionId);
    expect(kickSessionBody).toEqual({
      ok: true,
      worldId: "alpha",
      sessionId: rejoinWelcome.sessionId,
      participantKey: "alice",
    });
    expect("reason" in kickSessionBody).toBe(false);
    expect(aliceAgain.closed).toBe(true);
    expect(aliceAgain.closeCode).toBe(4001);
    expect(aliceAgain.closeReason).toBe("kicked");
    expect(alpha.server.listSessions()).toEqual([]);

    const pathKick = await postKick("/worlds/beta/admin/kick", {
      sessionId: bobWelcome.sessionId,
      reason: "path-kick",
    });
    expect(pathKick.status).toBe(200);
    expect(await jsonBody(pathKick)).toEqual({
      ok: true,
      worldId: "beta",
      sessionId: bobWelcome.sessionId,
      participantKey: "bob",
      reason: "path-kick",
    });
    expect(bobConn.closed).toBe(true);
    expect(bobConn.closeCode).toBe(4001);
    expect(bobConn.closeReason).toBe("path-kick");
    expect(beta.server.listSessions()).toEqual([]);
    expect(beta.server.connectionCount).toBe(0);
    expect(beta.server.world.hasEntity(bobEntity!)).toBe(true);
    expect(beta.server.world.getOwnerKey(bobEntity!)).toBe("bob");
  });

  it("disables admin endpoints when no token is configured, while keeping public routes and method checks", async () => {
    const { manager } = await makeManager();
    const { base } = await startOps(manager);

    for (const path of [
      "/health",
      "/worlds",
      "/worlds/alpha/health",
      "/metrics",
      "/worlds/missing/health",
    ]) {
      const res = await fetch(`${base}${path}`, {
        headers: { Authorization: "Bearer wrong" },
      });
      expect(res.status).toBe(path === "/worlds/missing/health" ? 404 : 200);
    }

    const adminRequests: Array<[string, string, string?]> = [
      ["/status", "GET"],
      ["/admin/save", "POST"],
      ["/admin/save-all", "POST"],
      ["/admin/kick", "POST", JSON.stringify({ participantKey: "alice" })],
      ["/worlds/alpha/status", "GET"],
      ["/worlds/alpha/admin/save", "POST"],
      ["/worlds/alpha/admin/kick", "POST", JSON.stringify({ participantKey: "alice" })],
    ];
    for (const [path, method, body] of adminRequests) {
      const res = await fetch(`${base}${path}`, {
        method,
        ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body } : {}),
      });
      expect(res.status).toBe(503);
      expect(await jsonBody(res)).toEqual({ error: "admin_disabled" });
    }

    for (const [path, method] of [
      ["/health", "POST"],
      ["/metrics", "POST"],
      ["/worlds", "POST"],
      ["/worlds/alpha/health", "POST"],
      ["/status", "POST"],
      ["/admin/save", "GET"],
      ["/admin/save-all", "GET"],
      ["/admin/kick", "GET"],
      ["/worlds/alpha/status", "POST"],
      ["/worlds/alpha/admin/save", "GET"],
      ["/worlds/alpha/admin/kick", "GET"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method });
      expect(res.status).toBe(405);
      expect(await jsonBody(res)).toEqual({ error: "method_not_allowed" });
    }

    for (const path of [
      "/unknown",
      "/worlds/alpha",
      "/worlds/alpha/extra",
      "/worlds/alpha/admin/save/extra",
      "/worlds/%E0%A4%A/health",
      "/worlds/a%2Fb/health",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
      expect(await jsonBody(res)).toEqual({ error: "not_found" });
    }
  });
});
