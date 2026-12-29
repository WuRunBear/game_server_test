import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import type { WorldStore } from "../src/persistence/types.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer, type OpsServerOptions } from "../src/server/ops-server.js";

const hosts: WorldHost[] = [];
const servers: OpsServer[] = [];

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;

  constructor(id = "c1") {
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

async function makeHost(
  options: { store?: WorldStore; saveOnStop?: boolean } = {},
): Promise<WorldHost> {
  const host = await WorldHost.create({
    server: { game: demoGame, worldId: "ops-world", tickRate: 20 },
    ...(options.store !== undefined ? { store: options.store } : {}),
    saveOnStop: options.saveOnStop ?? false,
    logger: silentLogger(),
  });
  hosts.push(host);
  return host;
}

async function startOps(
  host: WorldHost,
  options: { adminToken?: string } = {},
): Promise<{ server: OpsServer; base: string; port: number }> {
  const server = new OpsServer({
    host,
    port: 0,
    ...(options.adminToken !== undefined ? { adminToken: options.adminToken } : {}),
    logger: silentLogger(),
  });
  const addr = await server.start();
  servers.push(server);
  return { server, base: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

function join(host: WorldHost, conn: FakeConnection, participantKey = "alice"): void {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey }),
  );
}

function parseMetrics(text: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const parts = line.split(" ");
    expect(parts).toHaveLength(2);
    const name = parts[0] as string;
    const rawValue = parts[1] as string;
    expect(rawValue).toMatch(/^-?\d+(\.\d+)?$/);
    expect(result.has(name)).toBe(false);
    const value = Number(rawValue);
    expect(Number.isFinite(value)).toBe(true);
    result.set(name, value);
  }
  return result;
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
  for (const host of hosts.splice(0)) {
    try {
      await host.stop();
    } catch {
      // best effort
    }
  }
});

describe("OpsServer", () => {
  it("validates options, starts on an ephemeral port, rejects double start and closes idempotently", async () => {
    const host = await makeHost();

    expect(() => new OpsServer(null as unknown as OpsServerOptions)).toThrow(/options/);
    expect(() => new OpsServer({ host: null as unknown as WorldHost, port: 0 })).toThrow(/host/);
    for (const port of [-1, 65536, 1.5, Number.NaN]) {
      expect(() => new OpsServer({ host, port })).toThrow(/port/);
    }
    expect(() => new OpsServer({ host, port: 0, bindHost: "" })).toThrow(/bindHost/);
    expect(() =>
      new OpsServer({ host, port: 0, adminToken: 123 as unknown as string }),
    ).toThrow(/adminToken/);

    const server = new OpsServer({ host, port: 0, logger: silentLogger() });
    servers.push(server);
    expect(server.address()).toBeNull();

    const addr = await server.start();
    expect(addr.host).toBe("127.0.0.1");
    expect(addr.port).toBeGreaterThan(0);
    expect(server.address()).toEqual(addr);

    await expect(server.start()).rejects.toThrow(/already started/);

    const base = `http://127.0.0.1:${addr.port}`;
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);

    await server.close();
    expect(server.address()).toBeNull();
    await expect(server.close()).resolves.toBeUndefined();
    await expect(server.close()).resolves.toBeUndefined();
    await expect(fetch(`${base}/health`)).rejects.toBeInstanceOf(Error);
  });

  it("serves /health reflecting host state and changes after joins and steps", async () => {
    const store = new MemoryWorldStore();
    const host = await makeHost({ store });
    const { base } = await startOps(host);

    const initialRes = await fetch(`${base}/health`);
    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(initialRes.headers.get("cache-control")).toBe("no-store");
    const initial = await jsonBody(initialRes);
    expect(initial).toEqual({
      ok: true,
      status: "ok",
      worldId: "ops-world",
      gameId: "demo",
      tick: 0,
      tickRate: 20,
      running: false,
      sessions: 0,
      connections: 0,
      saves: 0,
    });
    expect(host.server.world.entityCount()).toBe(5);
    expect(initial.entities).toBeUndefined();

    const conn = new FakeConnection();
    join(host, conn, "alice");
    const healthAfterJoin = await jsonBody(await fetch(`${base}/health`));
    expect(healthAfterJoin.connections).toBe(1);
    expect(healthAfterJoin.sessions).toBe(1);
    expect(healthAfterJoin.tick).toBe(0);

    host.step();
    host.step();
    await host.saveNow();

    const after = await jsonBody(await fetch(`${base}/health`));
    expect(after.ok).toBe(true);
    expect(after.status).toBe("ok");
    expect(after.worldId).toBe("ops-world");
    expect(after.gameId).toBe("demo");
    expect(after.tick).toBe(2);
    expect(after.tickRate).toBe(20);
    expect(after.running).toBe(false);
    expect(after.sessions).toBe(1);
    expect(after.connections).toBe(1);
    expect(after.saves).toBe(1);
  });

  it("serves Prometheus metrics with numeric values for all required metrics", async () => {
    const store = new MemoryWorldStore();
    const host = await makeHost({ store });
    const { base } = await startOps(host);

    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text.endsWith("\n")).toBe(true);

    const metrics = parseMetrics(text);
    expect(new Set(metrics.keys())).toEqual(
      new Set([
        "pws_tick",
        "pws_tick_rate",
        "pws_entities",
        "pws_sessions",
        "pws_connections",
        "pws_saves_total",
        "pws_saves_failed_total",
        "pws_save_in_flight",
        "pws_save_pending",
        "pws_last_save_tick",
        "pws_last_save_duration_ms",
        "pws_running",
        "pws_uptime_seconds",
        "pws_ticks_total",
        "pws_tick_ms",
        "pws_tick_ema_ms",
        "pws_tick_max_ms",
        "pws_slow_ticks_total",
        "pws_slow_ticks_suppressed_total",
        "pws_slow_tick_threshold_ms",
        "pws_traffic_bytes_sent_total",
        "pws_traffic_frames_total",
        "pws_traffic_state_frames_total",
        'pws_system_last_ms{system="movementSystem"}',
        'pws_system_ema_ms{system="movementSystem"}',
        'pws_system_max_ms{system="movementSystem"}',
        'pws_system_total_ms{system="movementSystem"}',
        'pws_system_last_ms{system="collectSystem"}',
        'pws_system_ema_ms{system="collectSystem"}',
        'pws_system_max_ms{system="collectSystem"}',
        'pws_system_total_ms{system="collectSystem"}',
      ]),
    );
    expect(metrics.get("pws_tick")).toBe(0);
    expect(metrics.get("pws_tick_rate")).toBe(20);
    expect(metrics.get("pws_entities")).toBe(host.server.world.entityCount());
    expect(metrics.get("pws_sessions")).toBe(0);
    expect(metrics.get("pws_connections")).toBe(0);
    expect(metrics.get("pws_saves_total")).toBe(0);
    expect(metrics.get("pws_saves_failed_total")).toBe(0);
    expect(metrics.get("pws_save_in_flight")).toBe(0);
    expect(metrics.get("pws_save_pending")).toBe(0);
    expect(metrics.get("pws_last_save_tick")).toBe(0);
    expect(metrics.get("pws_last_save_duration_ms")).toBe(0);
    expect(metrics.get("pws_running")).toBe(0);
    expect(metrics.get("pws_ticks_total")).toBe(0);
    expect(metrics.get("pws_tick_ms")).toBe(0);
    expect(metrics.get("pws_slow_tick_threshold_ms")).toBe(50);
    expect(metrics.get('pws_system_last_ms{system="movementSystem"}')).toBe(0);
    const uptime = metrics.get("pws_uptime_seconds");
    expect(uptime).toBeDefined();
    expect(Number.isInteger(uptime)).toBe(true);
    expect(uptime as number).toBeGreaterThanOrEqual(0);

    host.step();
    join(host, new FakeConnection(), "bob");
    await host.saveNow();

    const updated = parseMetrics(await (await fetch(`${base}/metrics`)).text());
    expect(updated.get("pws_tick")).toBe(1);
    expect(updated.get("pws_sessions")).toBe(1);
    expect(updated.get("pws_connections")).toBe(1);
    expect(updated.get("pws_saves_total")).toBe(1);
    expect(updated.get("pws_saves_failed_total")).toBe(0);
    expect(updated.get("pws_save_in_flight")).toBe(0);
    expect(updated.get("pws_save_pending")).toBe(0);
    expect(updated.get("pws_last_save_tick")).toBe(1);
    expect(updated.get("pws_last_save_duration_ms")).toBeGreaterThanOrEqual(0);
    expect(updated.get("pws_ticks_total")).toBe(1);
    expect(updated.get("pws_entities")).toBe(host.server.world.entityCount());
    expect(updated.get('pws_system_last_ms{system="movementSystem"}')).toBeGreaterThanOrEqual(0);

    host.start();
    const running = parseMetrics(await (await fetch(`${base}/metrics`)).text());
    expect(running.get("pws_running")).toBe(1);
    await host.stop();
    const stopped = parseMetrics(await (await fetch(`${base}/metrics`)).text());
    expect(stopped.get("pws_running")).toBe(0);
  });

  it("disables admin endpoints when adminToken is absent or empty", async () => {
    const host = await makeHost();
    for (const adminToken of [undefined, ""] as const) {
      const server = new OpsServer({
        host,
        port: 0,
        ...(adminToken !== undefined ? { adminToken } : {}),
        logger: silentLogger(),
      });
      const addr = await server.start();
      servers.push(server);
      const base = `http://127.0.0.1:${addr.port}`;

      const statusRes = await fetch(`${base}/status`);
      expect(statusRes.status).toBe(503);
      expect(await jsonBody(statusRes)).toEqual({ error: "admin_disabled" });

      const saveRes = await fetch(`${base}/admin/save`, { method: "POST" });
      expect(saveRes.status).toBe(503);
      expect(await jsonBody(saveRes)).toEqual({ error: "admin_disabled" });

      const worldStatusRes = await fetch(`${base}/worlds/ops-world/status`);
      expect(worldStatusRes.status).toBe(503);
      expect(await jsonBody(worldStatusRes)).toEqual({ error: "admin_disabled" });

      const kickRes = await fetch(`${base}/admin/kick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participantKey: "alice" }),
      });
      expect(kickRes.status).toBe(503);
      expect(await jsonBody(kickRes)).toEqual({ error: "admin_disabled" });

      await server.close();
    }
  });

  it("enforces bearer auth and serves /status and /admin/save", async () => {
    const store = new MemoryWorldStore();
    const host = await makeHost({ store });
    const conn = new FakeConnection();
    join(host, conn, "alice");
    host.step();
    const { base } = await startOps(host, { adminToken: "top-secret-token" });
    const before = Date.now();

    const badHeaders: Array<Record<string, string>> = [
      {},
      { Authorization: "Bearer wrong" },
      { Authorization: "Basic top-secret-token" },
      { Authorization: "Bearer " },
      { Authorization: "top-secret-token" },
    ];
    for (const headers of badHeaders) {
      const res = await fetch(`${base}/status`, { headers });
      expect(res.status).toBe(401);
      expect(await jsonBody(res)).toEqual({ error: "unauthorized" });
    }

    const statusRes = await fetch(`${base}/status`, {
      headers: { Authorization: "Bearer top-secret-token" },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(statusRes.headers.get("cache-control")).toBe("no-store");
    const status = await jsonBody(statusRes);
    expect(status).toMatchObject({
      worldId: "ops-world",
      gameId: "demo",
      tick: 1,
      tickRate: 20,
      running: false,
      saves: 0,
      entities: host.server.world.entityCount(),
      connections: 1,
      saveStatus: {
        lastSaveTick: null,
        lastSaveDurationMs: null,
        inFlight: false,
        pending: false,
        saves: 0,
        failedSaves: 0,
        lastError: null,
      },
    });
    expect(typeof status.uptimeMs).toBe("number");
    expect(status.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(typeof status.startedAt).toBe("number");
    expect(status.startedAt).toBeLessThanOrEqual(before);
    expect(status.sessions).toEqual([
      {
        sessionId: "s1",
        participantKey: "alice",
        entityId: host.server.world.findByOwnerKey("alice"),
        connectedAtTick: 0,
      },
    ]);

    const wrongSave = await fetch(`${base}/admin/save`, {
      method: "POST",
      headers: { Authorization: "Bearer nope" },
    });
    expect(wrongSave.status).toBe(401);
    expect(await jsonBody(wrongSave)).toEqual({ error: "unauthorized" });
    expect(store.has("ops-world")).toBe(false);

    const saveRes = await fetch(`${base}/admin/save`, {
      method: "POST",
      headers: { Authorization: "Bearer top-secret-token" },
    });
    expect(saveRes.status).toBe(200);
    expect(await jsonBody(saveRes)).toEqual({
      ok: true,
      persisted: true,
      tick: 1,
      saves: 1,
    });
    expect(store.has("ops-world")).toBe(true);
    expect(host.saves).toBe(1);

    const secondSave = await fetch(`${base}/admin/save`, {
      method: "POST",
      headers: { Authorization: "Bearer top-secret-token" },
    });
    expect(secondSave.status).toBe(200);
    expect(await jsonBody(secondSave)).toEqual({
      ok: true,
      persisted: true,
      tick: 1,
      saves: 2,
    });
    expect(host.saves).toBe(2);

    for (const [path, method, headers] of [
      ["/health", "POST", {}],
      ["/metrics", "POST", {}],
      ["/status", "POST", { Authorization: "Bearer top-secret-token" }],
      ["/admin/save", "GET", { Authorization: "Bearer top-secret-token" }],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers });
      expect(res.status).toBe(405);
      expect(await jsonBody(res)).toEqual({ error: "method_not_allowed" });
    }

    for (const path of ["/unknown", "/status/extra", "/admin/save/extra"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
      expect(await jsonBody(res)).toEqual({ error: "not_found" });
    }

    // Public endpoints ignore admin auth requirements entirely.
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    const metrics = await fetch(`${base}/metrics`, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("content-type")).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    );
  });

  it("reports save failures without breaking the host, and no-store saves are no-ops", async () => {
    const failingStore: WorldStore = {
      load: async () => null,
      save: async () => {
        throw new Error("disk full");
      },
    };
    const host = await makeHost({ store: failingStore, saveOnStop: false });
    const { base } = await startOps(host, { adminToken: "tok" });

    const saveRes = await fetch(`${base}/admin/save`, {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
    });
    expect(saveRes.status).toBe(500);
    expect(await jsonBody(saveRes)).toEqual({
      ok: false,
      error: "save_failed",
      message: "disk full",
    });
    expect(host.saves).toBe(0);

    host.step();
    const health = await jsonBody(await fetch(`${base}/health`));
    expect(health.ok).toBe(true);
    expect(health.tick).toBe(1);
    expect(health.saves).toBe(0);

    const retry = await fetch(`${base}/admin/save`, {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
    });
    expect(retry.status).toBe(500);
    expect(await jsonBody(retry)).toEqual({
      ok: false,
      error: "save_failed",
      message: "disk full",
    });

    const noStoreHost = await makeHost();
    const second = await startOps(noStoreHost, { adminToken: "tok" });
    const noStoreRes = await fetch(`${second.base}/admin/save`, {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
    });
    expect(noStoreRes.status).toBe(200);
    expect(await jsonBody(noStoreRes)).toEqual({
      ok: true,
      persisted: false,
      tick: 0,
      saves: 0,
    });
  });

  it("rejects oversized request bodies safely and keeps serving", async () => {
    const store = new MemoryWorldStore();
    const host = await makeHost({ store });
    const { base } = await startOps(host, { adminToken: "tok" });

    const res = await fetch(`${base}/admin/save`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok",
        "Content-Type": "text/plain",
      },
      body: "x".repeat(70 * 1024),
    });
    expect(res.status).toBe(413);
    expect(await jsonBody(res)).toEqual({ error: "payload_too_large" });
    expect(store.has("ops-world")).toBe(false);

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
  });

  it("validates exactly one of host or manager is provided", async () => {
    const host = await makeHost();
    expect(() => new OpsServer({ port: 0 })).toThrow(/host|manager/);
    expect(
      () => new OpsServer({ host, port: 0, manager: {} as never }),
    ).toThrow(/host|manager/);
    expect(() => new OpsServer({ host, port: 0, startedAt: Number.NaN })).toThrow(/startedAt/);
  });

  it("serves /worlds list, per-world health/status, per-world save and kick in single-world mode", async () => {
    const store = new MemoryWorldStore();
    const host = await makeHost({ store });
    const alice = new FakeConnection("alice");
    join(host, alice, "alice");
    host.step();
    const entityId = host.server.world.findByOwnerKey("alice");
    expect(entityId).toBeDefined();
    const { base } = await startOps(host, { adminToken: "tok" });
    const auth = { Authorization: "Bearer tok" };

    const worldsRes = await fetch(`${base}/worlds`);
    expect(worldsRes.status).toBe(200);
    expect(await jsonBody(worldsRes)).toEqual({
      worlds: [
        {
          worldId: "ops-world",
          gameId: "demo",
          running: false,
          tick: 1,
          tickRate: 20,
          sessions: 1,
          connections: 1,
          saves: 0,
        },
      ],
    });

    const worldHealthRes = await fetch(`${base}/worlds/ops-world/health`);
    expect(worldHealthRes.status).toBe(200);
    expect(worldHealthRes.headers.get("cache-control")).toBe("no-store");
    expect(await jsonBody(worldHealthRes)).toEqual({
      ok: true,
      status: "ok",
      worldId: "ops-world",
      gameId: "demo",
      running: false,
      tick: 1,
      tickRate: 20,
      sessions: 1,
      connections: 1,
      saves: 0,
    });
    const unknownHealth = await fetch(`${base}/worlds/other/health`);
    expect(unknownHealth.status).toBe(404);
    expect(await jsonBody(unknownHealth)).toEqual({ error: "unknown_world" });

    const unauthStatus = await fetch(`${base}/worlds/ops-world/status`);
    expect(unauthStatus.status).toBe(401);
    expect(await jsonBody(unauthStatus)).toEqual({ error: "unauthorized" });
    const worldStatusRes = await fetch(`${base}/worlds/ops-world/status`, { headers: auth });
    expect(worldStatusRes.status).toBe(200);
    expect(await jsonBody(worldStatusRes)).toEqual({
      worldId: "ops-world",
      gameId: "demo",
      tick: 1,
      tickRate: 20,
      running: false,
      saves: 0,
      entities: host.server.world.entityCount(),
      connections: 1,
      sessions: [
        {
          sessionId: "s1",
          participantKey: "alice",
          entityId,
          connectedAtTick: 0,
        },
      ],
    });
    const unknownStatus = await fetch(`${base}/worlds/other/status`, { headers: auth });
    expect(unknownStatus.status).toBe(404);
    expect(await jsonBody(unknownStatus)).toEqual({ error: "unknown_world" });

    const worldSave = await fetch(`${base}/worlds/ops-world/admin/save`, {
      method: "POST",
      headers: auth,
    });
    expect(worldSave.status).toBe(200);
    expect(await jsonBody(worldSave)).toEqual({
      ok: true,
      persisted: true,
      tick: 1,
      saves: 1,
    });
    expect(store.has("ops-world")).toBe(true);
    const unknownSave = await fetch(`${base}/worlds/other/admin/save`, {
      method: "POST",
      headers: auth,
    });
    expect(unknownSave.status).toBe(404);
    expect(await jsonBody(unknownSave)).toEqual({ error: "unknown_world" });

    // /admin/save-all works in single-world mode and reports the single world.
    const saveAll = await fetch(`${base}/admin/save-all`, { method: "POST", headers: auth });
    expect(saveAll.status).toBe(200);
    expect(await jsonBody(saveAll)).toEqual({
      ok: true,
      multiWorld: false,
      worlds: [{ worldId: "ops-world", tick: 1, saves: 2 }],
    });
    expect(host.saves).toBe(2);

    // Method checks precede auth and work for per-world routes too.
    for (const [path, method, headers] of [
      ["/worlds", "POST", {}],
      ["/worlds/ops-world/health", "POST", {}],
      ["/worlds/ops-world/status", "POST", {}],
      ["/worlds/ops-world/admin/save", "GET", auth],
      ["/worlds/ops-world/admin/kick", "GET", auth],
      ["/admin/kick", "GET", auth],
      ["/admin/save-all", "GET", auth],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers });
      expect(res.status).toBe(405);
      expect(await jsonBody(res)).toEqual({ error: "method_not_allowed" });
    }

    for (const path of [
      "/worlds/",
      "/worlds/ops-world",
      "/worlds/ops-world/health/extra",
      "/worlds/ops-world/admin/save/extra",
      "/worlds/%E0%A4%A/health",
      "/worlds/a%2Fb/health",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
      expect(await jsonBody(res)).toEqual({ error: "not_found" });
    }

    // Kick validation and behavior in single-world mode.
    const kickCases: Array<{ body: string; status: number; error: string }> = [
      { body: "{bad", status: 400, error: "invalid_json" },
      { body: "null", status: 400, error: "invalid_json" },
      { body: "{}", status: 400, error: "invalid_request" },
      { body: JSON.stringify({ sessionId: "" }), status: 400, error: "invalid_request" },
      { body: JSON.stringify({ sessionId: 42 }), status: 400, error: "invalid_request" },
      { body: JSON.stringify({ sessionId: "s1", reason: 5 }), status: 400, error: "invalid_request" },
      {
        body: JSON.stringify({ sessionId: "s1", reason: "x".repeat(201) }),
        status: 400,
        error: "invalid_request",
      },
      {
        body: JSON.stringify({ sessionId: "s1", worldId: "other" }),
        status: 404,
        error: "unknown_world",
      },
      {
        body: JSON.stringify({ sessionId: "missing" }),
        status: 404,
        error: "session_not_found",
      },
    ];
    for (const testCase of kickCases) {
      const res = await fetch(`${base}/admin/kick`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: testCase.body,
      });
      expect(res.status).toBe(testCase.status);
      expect(await jsonBody(res)).toEqual({ error: testCase.error });
    }
    expect(alice.closed).toBe(false);

    const noAuthKick = await fetch(`${base}/admin/kick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ participantKey: "alice" }),
    });
    expect(noAuthKick.status).toBe(401);

    const oversizedKick = await fetch(`${base}/admin/kick`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: "x".repeat(70 * 1024),
    });
    expect(oversizedKick.status).toBe(413);
    expect(await jsonBody(oversizedKick)).toEqual({ error: "payload_too_large" });

    const kickRes = await fetch(`${base}/admin/kick`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ participantKey: "alice", reason: "bye" }),
    });
    expect(kickRes.status).toBe(200);
    expect(await jsonBody(kickRes)).toEqual({
      ok: true,
      worldId: "ops-world",
      sessionId: "s1",
      participantKey: "alice",
      reason: "bye",
    });
    expect(alice.closed).toBe(true);
    expect(alice.closeCode).toBe(4001);
    expect(alice.closeReason).toBe("bye");
    expect(host.server.listSessions()).toEqual([]);
    expect(host.server.world.hasEntity(entityId!)).toBe(true);
    expect(host.server.world.getOwnerKey(entityId!)).toBe("alice");

    const rejoined = new FakeConnection("alice-2");
    join(host, rejoined, "alice");
    expect(host.server.listSessions()).toHaveLength(1);
    const sessionId = host.server.listSessions()[0]!.sessionId;

    const unknownWorldKick = await fetch(`${base}/worlds/other/admin/kick`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    expect(unknownWorldKick.status).toBe(404);
    expect(await jsonBody(unknownWorldKick)).toEqual({ error: "unknown_world" });

    const pathKick = await fetch(`${base}/worlds/ops-world/admin/kick`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, reason: "path-kick" }),
    });
    expect(pathKick.status).toBe(200);
    expect(await jsonBody(pathKick)).toEqual({
      ok: true,
      worldId: "ops-world",
      sessionId,
      participantKey: "alice",
      reason: "path-kick",
    });
    expect(rejoined.closed).toBe(true);
    expect(rejoined.closeCode).toBe(4001);
    expect(rejoined.closeReason).toBe("path-kick");
    expect(host.server.listSessions()).toEqual([]);
  });
});
