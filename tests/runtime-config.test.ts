import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join as pathJoin, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { TickMetrics } from "../src/core/observability.js";
import { defineGame, type GameContext } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { AccountService } from "../src/server/accounts.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import {
  RuntimeConfigError,
  parseRuntimeConfigEnv,
  reloadRuntimeConfigEnvFile,
  validateRuntimeConfigPatch,
} from "../src/server/runtime-config.js";
import { WorldManager } from "../src/server/world-manager.js";
import { WorldServer } from "../src/server/world-server.js";

const hosts: WorldHost[] = [];
const opsServers: OpsServer[] = [];
const managers: WorldManager[] = [];

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  closeCode: number | undefined;

  constructor(id = "c1") {
    this.id = id;
  }

  send(raw: string | Uint8Array): void {
    this.sent.push(raw);
  }

  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  parsed(): Array<Record<string, any>> {
    return this.sent.map((raw) => {
      if (typeof raw !== "string") throw new Error("expected JSON string frame");
      return JSON.parse(raw) as Record<string, any>;
    });
  }

  last(): Record<string, any> {
    const messages = this.parsed();
    const last = messages[messages.length - 1];
    if (last === undefined) throw new Error("no messages");
    return last;
  }

  clear(): void {
    this.sent.length = 0;
  }
}

function join(server: WorldServer, conn: FakeConnection, participantKey: string): void {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey }),
  );
}

async function makeHost(
  serverOptions: Record<string, unknown> = {},
  store?: MemoryWorldStore,
): Promise<WorldHost> {
  const host = await WorldHost.create({
    server: {
      game: demoGame,
      worldId: "ops-config",
      tickRate: 20,
      logger: silentLogger(),
      ...serverOptions,
    },
    ...(store !== undefined ? { store } : {}),
    saveOnStop: false,
    logger: silentLogger(),
  });
  hosts.push(host);
  return host;
}

async function startOps(
  options: { host?: WorldHost; manager?: WorldManager; adminToken?: string; env?: Record<string, string | undefined>; accounts?: AccountService } = {},
): Promise<{ ops: OpsServer; base: string }> {
  const ops = new OpsServer({
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.manager !== undefined ? { manager: options.manager } : {}),
    port: 0,
    ...(options.adminToken !== undefined ? { adminToken: options.adminToken } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.accounts !== undefined ? { accounts: options.accounts } : {}),
    logger: silentLogger(),
  });
  const address = await ops.start();
  opsServers.push(ops);
  return { ops, base: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  for (const ops of opsServers.splice(0)) {
    try {
      await ops.close();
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
  for (const host of hosts.splice(0)) {
    try {
      await host.stop();
    } catch {
      // best effort
    }
  }
});

describe("TickMetrics live option updates", () => {
  it("updates slow-tick threshold/cooldown live and keeps counters", () => {
    let clock = 0;
    const metrics = new TickMetrics(["s"], {
      now: () => clock,
      slowTickMs: 10,
      slowTickCooldownMs: 100,
    });
    expect(metrics.recordTick(5)).toEqual({ slow: false, warned: false, suppressed: false });
    metrics.updateOptions({ slowTickMs: 2, slowTickCooldownMs: 50 });
    expect(metrics.slowThresholdMs).toBe(2);
    expect(metrics.slowCooldownMs).toBe(50);
    expect(metrics.summary()).toMatchObject({ slowTickMs: 2, slowTickCooldownMs: 50 });
    expect(metrics.recordTick(5)).toEqual({ slow: true, warned: true, suppressed: false });
    expect(metrics.recordTick(5)).toEqual({ slow: true, warned: false, suppressed: true });
    clock = 50;
    expect(metrics.recordTick(5)).toEqual({ slow: true, warned: true, suppressed: false });
    expect(metrics.summary()).toMatchObject({ ticks: 4, slowTicks: 3, suppressedSlowTicks: 1 });

    // Invalid updates throw and leave both values unchanged (atomic).
    expect(() => metrics.updateOptions({ slowTickMs: 0 })).toThrow(/slowTickMs/);
    expect(() => metrics.updateOptions({ slowTickMs: 1, slowTickCooldownMs: -1 })).toThrow(
      /slowTickCooldownMs/,
    );
    expect(metrics.slowThresholdMs).toBe(2);
    expect(metrics.slowCooldownMs).toBe(50);
  });
});

describe("WorldServer.updateRuntimeConfig", () => {
  it("validates patches atomically and exposes the current config", () => {
    const server = new WorldServer({
      game: { id: "cfg-game" },
      worldId: "cfg-world",
      viewRadius: 32,
      logger: silentLogger(),
    });
    expect(server.getRuntimeConfig()).toEqual({
      slowTickMs: 50,
      slowTickCooldownMs: 5000,
      slowTickTopSystems: 5,
      viewRadius: 32,
      maxCommandsPerTick: 8,
      maxMessagesPerTick: 128,
    });
    const updated = server.updateRuntimeConfig({
      slowTickMs: 12.5,
      slowTickCooldownMs: 0,
      slowTickTopSystems: 2,
      viewRadius: 64,
      maxCommandsPerTick: 3,
      maxMessagesPerTick: 16,
    });
    expect(updated).toEqual({
      slowTickMs: 12.5,
      slowTickCooldownMs: 0,
      slowTickTopSystems: 2,
      viewRadius: 64,
      maxCommandsPerTick: 3,
      maxMessagesPerTick: 16,
    });
    expect(server.getRuntimeConfig()).toEqual(updated);
    expect(server.tickTiming.slowTickMs).toBe(12.5);
    expect(server.tickTiming.slowTickCooldownMs).toBe(0);

    const invalidPatches: unknown[] = [
      null,
      [],
      { unknownKey: 1 },
      { slowTickMs: 0 },
      { slowTickMs: Number.NaN },
      { slowTickMs: "10" },
      { slowTickCooldownMs: -1 },
      { slowTickTopSystems: 0 },
      { slowTickTopSystems: 1.5 },
      { viewRadius: -1 },
      { viewRadius: Number.NaN },
      { maxCommandsPerTick: 0 },
      { maxCommandsPerTick: 2.5 },
      { maxMessagesPerTick: 0 },
      { slowTickMs: 999, maxCommandsPerTick: 0 },
    ];
    for (const patch of invalidPatches) {
      expect(() => server.updateRuntimeConfig(patch as never)).toThrow(RuntimeConfigError);
      expect(server.getRuntimeConfig()).toEqual(updated);
      expect(server.tickTiming.slowTickMs).toBe(12.5);
    }
    expect(server.updateRuntimeConfig({ viewRadius: Number.POSITIVE_INFINITY }).viewRadius).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it("has a live effect on slow-tick warnings/metrics and top systems", () => {
    let clock = 0;
    function firstSystem(): void {
      clock += 3;
    }
    function secondSystem(): void {
      clock += 7;
    }
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (message, fields) => warnings.push({ message, ...(fields !== undefined ? { fields } : {}) }),
      error: () => {},
    };
    const server = new WorldServer({
      game: { id: "live-slow", systems: [firstSystem, secondSystem] },
      worldId: "live-slow-world",
      now: () => clock,
      logger,
    });
    server.step();
    expect(warnings).toEqual([]);
    expect(server.tickTiming.slowTicks).toBe(0);

    server.updateRuntimeConfig({ slowTickMs: 5, slowTickCooldownMs: 0, slowTickTopSystems: 1 });
    expect(server.tickTiming.slowTickMs).toBe(5);
    expect(server.tickTiming.slowTickCooldownMs).toBe(0);
    server.step();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      message: "slow tick",
      fields: {
        worldId: "live-slow-world",
        tick: 2,
        totalMs: 10,
        thresholdMs: 5,
        topSystems: [{ name: "secondSystem", ms: 7 }],
      },
    });
    expect(server.tickTiming.slowTicks).toBe(1);

    // Raising the threshold live stops counting slow ticks; lowering cooldown
    // changes warning throttling on the existing metrics object.
    server.updateRuntimeConfig({ slowTickMs: 20 });
    server.step();
    expect(warnings).toHaveLength(1);
    expect(server.tickTiming.slowTicks).toBe(1);
    expect(server.tickTiming.slowTickMs).toBe(20);

    // Invalid patch keeps the previous threshold.
    expect(() => server.updateRuntimeConfig({ slowTickMs: 0 })).toThrow(/slowTickMs/);
    expect(server.getRuntimeConfig().slowTickMs).toBe(20);
    expect(server.getRuntimeConfig().slowTickTopSystems).toBe(1);
  });

  it("applies maxCommandsPerTick, maxMessagesPerTick and viewRadius changes live", () => {
    const actions: unknown[] = [];
    const Value = defineComponent<{ n: number }>("Value", { replicated: true });
    const game = defineGame({
      id: "live-aoi",
      components: [Value],
      commands: {
        act(_ctx: GameContext, _session, payload: unknown): void {
          actions.push(payload);
        },
      },
      onCreate(world): void {
        world.createEntity("near", {
          transform: { x: 1, y: 0, space: "default" },
          components: [[Value, { n: 1 }]],
        });
        world.createEntity("far", {
          transform: { x: 10, y: 0, space: "default" },
          components: [[Value, { n: 2 }]],
        });
      },
      onJoin(ctx, session): void {
        if (session.entityId !== null) return;
        const eid = ctx.world.createEntity("player", {
          ownerKey: session.participantKey,
          transform: { x: 0, y: 0, space: "default" },
          components: [[Value, { n: 0 }]],
        });
        ctx.bindEntity(session.sessionId, eid);
      },
    });
    const server = new WorldServer({
      game,
      worldId: "live-aoi-world",
      viewRadius: 20,
      maxCommandsPerTick: 8,
      maxMessagesPerTick: 100,
      logger: silentLogger(),
    });
    const conn = new FakeConnection("aoi");
    join(server, conn, "alice");
    server.step();
    const full = conn.parsed().find((message) => message.type === "state" && message.full === true);
    expect(full).toBeDefined();
    const farId = server.world.findByOwnerKey("nobody");
    void farId;
    const initialIds = Object.keys(full!.upsert).map(Number);
    expect(initialIds).toHaveLength(3);

    // Shrink AOI radius -> far entity leaves view and appears in remove.
    server.updateRuntimeConfig({ viewRadius: 5 });
    conn.clear();
    server.step();
    const shrink = conn.parsed().find((message) => message.type === "state");
    expect(shrink).toBeDefined();
    expect(shrink!.remove).toHaveLength(1);
    expect(shrink!.upsert).toEqual({});

    // Grow AOI radius -> far entity re-enters view and is upserted.
    server.updateRuntimeConfig({ viewRadius: 20 });
    conn.clear();
    server.step();
    const grow = conn.parsed().find((message) => message.type === "state");
    expect(grow).toBeDefined();
    expect(Object.keys(grow!.upsert)).toHaveLength(1);

    // Lower maxCommandsPerTick live: second command is rate_limited immediately.
    server.updateRuntimeConfig({ maxCommandsPerTick: 1 });
    conn.clear();
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "command", name: "act", payload: { n: 1 }, requestId: "c1" }),
    );
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "command", name: "act", payload: { n: 2 }, requestId: "c2" }),
    );
    const limited = conn
      .parsed()
      .find((message) => message.type === "commandResult" && message.requestId === "c2");
    expect(limited).toMatchObject({ ok: false, error: "rate_limited" });
    server.step();
    expect(actions).toEqual([{ n: 1 }]);

    // Lower maxMessagesPerTick live: frames above the new budget flood-close.
    server.updateRuntimeConfig({ maxMessagesPerTick: 2 });
    const flood = new FakeConnection("flood");
    server.attachConnection(flood);
    server.handleRawMessage(
      flood,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "flood" }),
    );
    server.handleRawMessage(flood, JSON.stringify({ type: "ping", t: 1 }));
    expect(flood.last()).toMatchObject({ type: "pong", t: 1 });
    server.handleRawMessage(flood, JSON.stringify({ type: "ping", t: 2 }));
    expect(flood.last()).toMatchObject({ type: "error", code: "message_flood" });
    expect(flood.closed).toBe(true);
    expect(flood.closeCode).toBe(1008);
  });
});

describe("WorldHost.reloadConfig", () => {
  it("delegates to the server and reflects config in metrics", async () => {
    let clock = 0;
    const game = defineGame({
      id: "host-config-game",
      systems: [
        function slowSystem(): void {
          clock += 10;
        },
      ],
    });
    const host = await WorldHost.create({
      server: { game, worldId: "host-config", now: () => clock, slowTickMs: 100 },
      logger: silentLogger(),
      saveOnStop: false,
    });
    hosts.push(host);
    expect(host.getRuntimeConfig().slowTickMs).toBe(100);
    const updated = host.reloadConfig({ slowTickMs: 2, slowTickCooldownMs: 0 });
    expect(updated.slowTickMs).toBe(2);
    expect(host.getMetrics().runtimeConfig.slowTickMs).toBe(2);
    host.step();
    expect(host.getMetrics().tickTiming.slowTicks).toBe(1);
    expect(() => host.reloadConfig({ viewRadius: -5 })).toThrow(RuntimeConfigError);
    expect(host.getRuntimeConfig().slowTickMs).toBe(2);
  });
});

describe("POST /admin/config/reload", () => {
  it("enforces admin auth, validates fail-fast, applies live and audits without secrets", async () => {
    const host = await makeHost();
    const { base } = await startOps({
      host,
      adminToken: "admin-secret-token",
      env: { SLOW_TICK_MS: "17", SLOW_TICK_COOLDOWN_MS: "250" },
    });
    const auth = { Authorization: "Bearer admin-secret-token" };

    // Auth and method checks.
    const noAuth = await fetch(`${base}/admin/config/reload`, { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    const wrongAuth = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
      body: "{}",
    });
    expect(wrongAuth.status).toBe(401);
    const wrongMethod = await fetch(`${base}/admin/config/reload`, { headers: auth });
    expect(wrongMethod.status).toBe(405);
    expect(await wrongMethod.json()).toEqual({ error: "method_not_allowed" });

    // Invalid requests leave the old config untouched and audit failures.
    const invalidJson = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: auth,
      body: "{bad",
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: "invalid_json" });

    for (const body of [
      { slowTickMs: 0 },
      { viewRadius: -1 },
      { maxCommandsPerTick: 0 },
      { slowTickTopSystems: 1.5 },
      { unknownField: 1 },
      { slowTickMs: 5, maxMessagesPerTick: 0 },
    ]) {
      const res = await fetch(`${base}/admin/config/reload`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      const payload = (await res.json()) as Record<string, unknown>;
      expect(payload.error).toBe("invalid_request");
      expect(host.getRuntimeConfig().slowTickMs).toBe(50);
    }

    // Partial overrides apply atomically.
    const applied = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ slowTickMs: 12.5, maxMessagesPerTick: 64, viewRadius: 40 }),
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({
      ok: true,
      worldId: "ops-config",
      config: {
        slowTickMs: 12.5,
        slowTickCooldownMs: 5000,
        slowTickTopSystems: 5,
        viewRadius: 40,
        maxCommandsPerTick: 8,
        maxMessagesPerTick: 64,
      },
    });
    expect(host.getRuntimeConfig()).toMatchObject({
      slowTickMs: 12.5,
      viewRadius: 40,
      maxMessagesPerTick: 64,
    });
    expect(host.getMetrics().runtimeConfig.slowTickMs).toBe(12.5);

    // fromEnv applies injected env values; explicit overrides win.
    const fromEnv = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ fromEnv: true }),
    });
    expect(fromEnv.status).toBe(200);
    const fromEnvBody = (await fromEnv.json()) as { config: Record<string, unknown> };
    expect(fromEnvBody.config.slowTickMs).toBe(17);
    expect(fromEnvBody.config.slowTickCooldownMs).toBe(250);

    const merged = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ fromEnv: true, slowTickMs: 3 }),
    });
    expect(merged.status).toBe(200);
    expect(((await merged.json()) as { config: Record<string, unknown> }).config).toMatchObject({
      slowTickMs: 3,
      slowTickCooldownMs: 250,
    });

    // Empty body reloads from env (same endpoint, optional body).
    const emptyBody = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: auth,
    });
    expect(emptyBody.status).toBe(200);
    expect(((await emptyBody.json()) as { config: Record<string, unknown> }).config.slowTickMs).toBe(
      17,
    );

    // Invalid env value fails fast and keeps the previous config.
    const previous = host.getRuntimeConfig();
    const badEnvOps = new OpsServer({
      host,
      port: 0,
      adminToken: "tok",
      env: { SLOW_TICK_MS: "not-a-number" },
      logger: silentLogger(),
    });
    const badEnvAddress = await badEnvOps.start();
    opsServers.push(badEnvOps);
    const badEnvRes = await fetch(`http://127.0.0.1:${badEnvAddress.port}/admin/config/reload`, {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
      body: JSON.stringify({ fromEnv: true }),
    });
    expect(badEnvRes.status).toBe(400);
    expect(host.getRuntimeConfig()).toEqual(previous);

    // Audit trail: success/failure actions, no secrets.
    const audit = host.auditLog.recent(50);
    const reloadEntries = audit.filter((entry) => entry.action === "admin.config.reload");
    expect(reloadEntries.some((entry) => entry.outcome === "success")).toBe(true);
    expect(reloadEntries.some((entry) => entry.outcome === "failure")).toBe(true);
    const overridesSuccess = reloadEntries.find(
      (entry) => entry.outcome === "success" && entry.details?.fromEnv === false,
    );
    expect(overridesSuccess?.details).toMatchObject({
      worldIds: ["ops-config"],
      fromEnv: false,
      changed: expect.arrayContaining(["slowTickMs", "maxMessagesPerTick", "viewRadius"]),
    });
    expect(JSON.stringify(audit)).not.toContain("admin-secret-token");
  });

  it("supports account RBAC, multi-world, and per-world config reload routes", async () => {
    const accounts = await AccountService.open();
    const adminAccount = await accounts.createAccount("ops-admin", ["admin"]);
    const playerAccount = await accounts.createAccount("ops-player", ["player"]);
    const host = await makeHost();
    const { base } = await startOps({
      host,
      adminToken: "admin-token",
      accounts,
      env: { SLOW_TICK_MS: "22" },
    });
    const playerRes = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${playerAccount.token}` },
      body: "{}",
    });
    expect(playerRes.status).toBe(403);
    expect(await playerRes.json()).toEqual({ error: "forbidden" });
    const adminRes = await fetch(`${base}/admin/config/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminAccount.token}` },
      body: JSON.stringify({ slowTickTopSystems: 3 }),
    });
    expect(adminRes.status).toBe(200);
    expect(host.getRuntimeConfig().slowTickTopSystems).toBe(3);
    expect(host.getRuntimeConfig().slowTickMs).toBe(50);

    // Admin disabled when no ADMIN_TOKEN even with accounts.
    const disabledHost = await makeHost({ worldId: "disabled-config" });
    const disabled = await startOps({
      host: disabledHost,
      accounts,
      env: { SLOW_TICK_MS: "9" },
    });
    const disabledRes = await fetch(`${disabled.base}/admin/config/reload`, {
      method: "POST",
      body: "{}",
    });
    expect(disabledRes.status).toBe(503);
    expect(await disabledRes.json()).toEqual({ error: "admin_disabled" });

    // Multi-world: all worlds, targeted worldId, per-world route, unknown world.
    const manager = await WorldManager.create({
      worlds: [
        { worldId: "alpha", server: { game: demoGame }, store: new MemoryWorldStore(), saveOnStop: false },
        { worldId: "beta", server: { game: demoGame }, store: new MemoryWorldStore(), saveOnStop: false },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const multi = await startOps({
      manager,
      adminToken: "multi-token",
      env: { SLOW_TICK_MS: "7" },
    });
    const multiAuth = { Authorization: "Bearer multi-token" };
    const all = await fetch(`${multi.base}/admin/config/reload`, {
      method: "POST",
      headers: { ...multiAuth, "Content-Type": "application/json" },
      body: JSON.stringify({ slowTickMs: 9 }),
    });
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({
      ok: true,
      multiWorld: true,
      worlds: [
        {
          worldId: "alpha",
          config: {
            slowTickMs: 9,
            slowTickCooldownMs: 5000,
            slowTickTopSystems: 5,
            viewRadius: 32,
            maxCommandsPerTick: 8,
            maxMessagesPerTick: 128,
          },
        },
        {
          worldId: "beta",
          config: {
            slowTickMs: 9,
            slowTickCooldownMs: 5000,
            slowTickTopSystems: 5,
            viewRadius: 32,
            maxCommandsPerTick: 8,
            maxMessagesPerTick: 128,
          },
        },
      ],
    });
    expect(manager.require("alpha").getRuntimeConfig().slowTickMs).toBe(9);
    expect(manager.require("beta").getRuntimeConfig().slowTickMs).toBe(9);

    const targeted = await fetch(`${multi.base}/admin/config/reload`, {
      method: "POST",
      headers: { ...multiAuth, "Content-Type": "application/json" },
      body: JSON.stringify({ worldId: "beta", slowTickMs: 4 }),
    });
    expect(targeted.status).toBe(200);
    expect(await targeted.json()).toEqual({
      ok: true,
      worldId: "beta",
      config: expect.objectContaining({ slowTickMs: 4 }),
    });
    expect(manager.require("alpha").getRuntimeConfig().slowTickMs).toBe(9);
    expect(manager.require("beta").getRuntimeConfig().slowTickMs).toBe(4);

    const perWorld = await fetch(`${multi.base}/worlds/alpha/admin/config/reload`, {
      method: "POST",
      headers: multiAuth,
      body: JSON.stringify({ fromEnv: true }),
    });
    expect(perWorld.status).toBe(200);
    expect(await perWorld.json()).toEqual({
      ok: true,
      worldId: "alpha",
      config: expect.objectContaining({ slowTickMs: 7 }),
    });
    expect(manager.require("beta").getRuntimeConfig().slowTickMs).toBe(4);

    const mismatch = await fetch(`${multi.base}/worlds/alpha/admin/config/reload`, {
      method: "POST",
      headers: { ...multiAuth, "Content-Type": "application/json" },
      body: JSON.stringify({ worldId: "beta", slowTickMs: 1 }),
    });
    expect(mismatch.status).toBe(404);
    expect(await mismatch.json()).toEqual({ error: "unknown_world" });

    const unknown = await fetch(`${multi.base}/worlds/missing/admin/config/reload`, {
      method: "POST",
      headers: { ...multiAuth, "Content-Type": "application/json" },
      body: JSON.stringify({ slowTickMs: 1 }),
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "unknown_world" });
  });
});

describe("runtime config env / SIGHUP helpers", () => {
  it("parses allowlisted env values with validation and skips blank/missing keys", () => {
    expect(parseRuntimeConfigEnv({})).toEqual({});
    expect(
      parseRuntimeConfigEnv({
        SLOW_TICK_MS: "12.5",
        SLOW_TICK_COOLDOWN_MS: "0",
        SLOW_TICK_TOP_SYSTEMS: "3",
        VIEW_RADIUS: "Infinity",
        MAX_COMMANDS_PER_TICK: "4",
        MAX_MESSAGES_PER_TICK: "64",
        AUTH_TOKEN: "ignored",
      }),
    ).toEqual({
      slowTickMs: 12.5,
      slowTickCooldownMs: 0,
      slowTickTopSystems: 3,
      viewRadius: Number.POSITIVE_INFINITY,
      maxCommandsPerTick: 4,
      maxMessagesPerTick: 64,
    });
    expect(parseRuntimeConfigEnv({ SLOW_TICK_MS: "  ", VIEW_RADIUS: "" })).toEqual({});
    for (const env of [
      { SLOW_TICK_MS: "0" },
      { SLOW_TICK_MS: "abc" },
      { MAX_MESSAGES_PER_TICK: "1.5" },
      { VIEW_RADIUS: "-Infinity" },
      { SLOW_TICK_TOP_SYSTEMS: "0" },
    ]) {
      expect(() => parseRuntimeConfigEnv(env)).toThrow(RuntimeConfigError);
    }
    expect(() => validateRuntimeConfigPatch({ viewRadius: Number.NEGATIVE_INFINITY })).toThrow(
      /viewRadius/,
    );
  });

  it("reloads only allowlisted keys from a .env file and keeps non-allowlisted env untouched", () => {
    const dir = mkdtempSync(pathJoin(tmpdir(), "runtime-config-env-"));
    try {
      const envFile = pathJoin(dir, ".env");
      writeFileSync(
        envFile,
        [
          "SLOW_TICK_MS=12",
          "SLOW_TICK_COOLDOWN_MS=250",
          "SLOW_TICK_TOP_SYSTEMS=3",
          "VIEW_RADIUS=40",
          "MAX_COMMANDS_PER_TICK=4",
          "MAX_MESSAGES_PER_TICK=64",
          "AUTH_TOKEN=file-secret-do-not-copy",
          "UNRELATED=file-value",
        ].join("\n") + "\n",
        "utf8",
      );
      const env: Record<string, string | undefined> = {
        AUTH_TOKEN: "original-secret",
        UNRELATED: "original",
      };
      const result = reloadRuntimeConfigEnvFile({ envFile, env });
      expect(result.fileLoaded).toBe(true);
      expect(result.patch).toEqual({
        slowTickMs: 12,
        slowTickCooldownMs: 250,
        slowTickTopSystems: 3,
        viewRadius: 40,
        maxCommandsPerTick: 4,
        maxMessagesPerTick: 64,
      });
      expect(env.AUTH_TOKEN).toBe("original-secret");
      expect(env.UNRELATED).toBe("original");
      expect(env.SLOW_TICK_MS).toBe("12");

      // Live edit is picked up on the next reload.
      writeFileSync(envFile, "SLOW_TICK_MS=2\n", "utf8");
      const second = reloadRuntimeConfigEnvFile({ envFile, env });
      expect(second.patch).toEqual({
        slowTickMs: 2,
        slowTickCooldownMs: 250,
        slowTickTopSystems: 3,
        viewRadius: 40,
        maxCommandsPerTick: 4,
        maxMessagesPerTick: 64,
      });
      expect(env.SLOW_TICK_MS).toBe("2");

      // Invalid file value throws and never touches non-allowlisted keys.
      writeFileSync(envFile, "SLOW_TICK_MS=0\nAUTH_TOKEN=file-secret\n", "utf8");
      expect(() => reloadRuntimeConfigEnvFile({ envFile, env })).toThrow(RuntimeConfigError);
      expect(env.AUTH_TOKEN).toBe("original-secret");

      // Missing file falls back to process env parsing only.
      const missing = reloadRuntimeConfigEnvFile({
        envFile: pathJoin(dir, "missing.env"),
        env: { SLOW_TICK_MS: "5" },
      });
      expect(missing.fileLoaded).toBe(false);
      expect(missing.patch).toEqual({ slowTickMs: 5 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies SIGHUP .env reloads live in a real server process and keeps old config on invalid values", async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const dir = mkdtempSync(pathJoin(tmpdir(), "sighup-config-"));
    const envFile = pathJoin(dir, ".env");
    const dataDir = pathJoin(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(envFile, "SLOW_TICK_MS=50\n", "utf8");
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GAME: "demo",
        PORT: "0",
        OPS_PORT: "0",
        OPS_HOST: "127.0.0.1",
        ADMIN_TOKEN: "sighup-admin-token",
        TOWN_ENV_FILE: envFile,
        WORLD_DATA_DIR: dataDir,
        SAVE_INTERVAL_TICKS: "0",
        OFFLINE_CATCHUP: "0",
        SLOW_TICK_MS: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const logs = (): Array<Record<string, any>> =>
      output
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, any>;
          } catch {
            return {};
          }
        });
    const waitUntil = async <T>(
      fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
      label: string,
      timeoutMs = 8000,
    ): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = await fn();
        if (value !== undefined && value !== null && value !== false) return value;
        if (Date.now() > deadline) {
          throw new Error(`timeout waiting for ${label}; output:\n${output}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    try {
      const opsPort = await waitUntil(() => {
        const entry = logs().find((line) => line.message === "ops server listening");
        return typeof entry?.port === "number" ? (entry.port as number) : null;
      }, "ops server listening");
      const status = async () => {
        const res = await fetch(`http://127.0.0.1:${opsPort}/status`, {
          headers: { Authorization: "Bearer sighup-admin-token" },
        });
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, any>;
      };
      const initial = await status();
      expect(initial.runtimeConfig.slowTickMs).toBe(50);
      expect(initial.tickTiming.slowTickMs).toBe(50);

      writeFileSync(envFile, "SLOW_TICK_MS=1\nSLOW_TICK_COOLDOWN_MS=0\n", "utf8");
      child.kill("SIGHUP");
      await waitUntil(async () => {
        const current = await status();
        return current.runtimeConfig.slowTickMs === 1 &&
          current.runtimeConfig.slowTickCooldownMs === 0 &&
          current.tickTiming.slowTickMs === 1
          ? true
          : null;
      }, "SIGHUP applied config");

      writeFileSync(envFile, "SLOW_TICK_MS=0\n", "utf8");
      child.kill("SIGHUP");
      await waitUntil(
        () => logs().some((line) => line.message === "runtime config reload failed"),
        "SIGHUP invalid reload log",
      );
      const afterInvalid = await status();
      expect(afterInvalid.runtimeConfig.slowTickMs).toBe(1);
      expect(afterInvalid.tickTiming.slowTickMs).toBe(1);
      // Non-allowlisted env values never come from .env reloads.
      expect(output).not.toContain("sighup-admin-token");

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
        child.kill("SIGTERM");
      });
      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
