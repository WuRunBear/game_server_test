import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import {
  DEFAULT_SLOW_TICK_COOLDOWN_MS,
  DEFAULT_SLOW_TICK_MS,
  DEFAULT_SLOW_TICK_TOP_SYSTEMS,
  TickMetrics,
  resolveSlowTickOptions,
} from "../src/core/observability.js";
import { defineGame, type System } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WorldServer } from "../src/server/world-server.js";

const hosts: WorldHost[] = [];
const opsServers: OpsServer[] = [];

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
  closed = false;

  constructor(id = "c1") {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.closed = true;
  }
}

function join(host: WorldHost, conn: FakeConnection, participantKey: string): void {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey }),
  );
}

interface RecordedLog {
  message: string;
  fields?: Record<string, unknown>;
}

function recordingLogger(): { logger: Logger; warns: RecordedLog[]; errors: RecordedLog[] } {
  const warns: RecordedLog[] = [];
  const errors: RecordedLog[] = [];
  return {
    logger: {
      debug: () => {},
      info: () => {},
      warn: (message, fields) => {
        warns.push({ message, fields });
      },
      error: (message, fields) => {
        errors.push({ message, fields });
      },
    },
    warns,
    errors,
  };
}

afterEach(async () => {
  for (const server of opsServers.splice(0)) {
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

describe("TickMetrics", () => {
  it("accumulates bounded per-system last/EMA/max/total metrics", () => {
    let clock = 0;
    const metrics = new TickMetrics(["alpha", "beta"], {
      now: () => clock,
      slowTickMs: 10,
      slowTickCooldownMs: 100,
    });

    metrics.recordSystem(0, 4);
    metrics.recordSystem(0, 8);
    metrics.recordSystem(1, 2, true);
    metrics.recordSystemByName("alpha", 0);

    let snapshot = metrics.snapshot();
    expect(snapshot.systems).toEqual([
      {
        name: "alpha",
        lastMs: 0,
        emaMs: 3.84,
        maxMs: 8,
        totalMs: 12,
        samples: 3,
        errors: 0,
      },
      {
        name: "beta",
        lastMs: 2,
        emaMs: 2,
        maxMs: 2,
        totalMs: 2,
        samples: 1,
        errors: 1,
      },
    ]);

    // Tick EMA: first sample seeds EMA, then alpha=0.2.
    expect(metrics.recordTick(10)).toEqual({ slow: false, warned: false, suppressed: false });
    expect(metrics.recordTick(20)).toEqual({ slow: true, warned: true, suppressed: false });
    expect(metrics.recordTick(5)).toEqual({ slow: false, warned: false, suppressed: false });
    snapshot = metrics.snapshot();
    expect(snapshot.ticks).toBe(3);
    expect(snapshot.lastMs).toBe(5);
    expect(snapshot.emaMs).toBeCloseTo(10 + 0.2 * (20 - 10) + 0.2 * (5 - (10 + 0.2 * 10)), 10);
    expect(snapshot.maxMs).toBe(20);
    expect(snapshot.slowTicks).toBe(1);
    expect(snapshot.suppressedSlowTicks).toBe(0);
    expect(snapshot.slowTickMs).toBe(10);
    expect(snapshot.slowTickCooldownMs).toBe(100);
    expect(Object.keys(snapshot).sort()).toEqual(
      [
        "emaMs",
        "lastMs",
        "maxMs",
        "slowTickCooldownMs",
        "slowTickMs",
        "slowTicks",
        "suppressedSlowTicks",
        "systems",
        "ticks",
      ].sort(),
    );

    // Bounded: thousands of ticks add no history entries and only update scalars.
    for (let index = 0; index < 5000; index += 1) {
      clock = index;
      metrics.recordSystem(0, index % 7);
      metrics.recordTick(index % 13);
    }
    const finalSnapshot = metrics.snapshot();
    expect(finalSnapshot.ticks).toBe(5003);
    expect(finalSnapshot.systems).toHaveLength(2);
    expect(Number.isFinite(finalSnapshot.emaMs)).toBe(true);
    expect(Object.keys(finalSnapshot).sort()).toEqual(
      [
        "emaMs",
        "lastMs",
        "maxMs",
        "slowTickCooldownMs",
        "slowTickMs",
        "slowTicks",
        "suppressedSlowTicks",
        "systems",
        "ticks",
      ].sort(),
    );
  });

  it("throttles slow-tick warnings with an injected clock and counts suppressed ticks", () => {
    let clock = 1000;
    const metrics = new TickMetrics(["s"], {
      now: () => clock,
      slowTickMs: 10,
      slowTickCooldownMs: 100,
    });

    expect(metrics.recordTick(10)).toEqual({ slow: false, warned: false, suppressed: false });
    expect(metrics.recordTick(11)).toEqual({ slow: true, warned: true, suppressed: false });
    expect(metrics.recordTick(20)).toEqual({ slow: true, warned: false, suppressed: true });
    clock += 99;
    expect(metrics.recordTick(20)).toEqual({ slow: true, warned: false, suppressed: true });
    clock += 1;
    expect(metrics.recordTick(20)).toEqual({ slow: true, warned: true, suppressed: false });
    expect(metrics.recordTick(0)).toEqual({ slow: false, warned: false, suppressed: false });

    const snapshot = metrics.snapshot();
    expect(snapshot.slowTicks).toBe(4);
    expect(snapshot.suppressedSlowTicks).toBe(2);
    expect(snapshot.lastMs).toBe(0);
    expect(snapshot.maxMs).toBe(20);
  });

  it("resolves slow-tick options from options/env with validation", () => {
    expect(resolveSlowTickOptions({}, {})).toEqual({
      slowTickMs: DEFAULT_SLOW_TICK_MS,
      slowTickCooldownMs: DEFAULT_SLOW_TICK_COOLDOWN_MS,
      slowTickTopSystems: DEFAULT_SLOW_TICK_TOP_SYSTEMS,
    });
    expect(
      resolveSlowTickOptions(
        {},
        {
          SLOW_TICK_MS: "12.5",
          SLOW_TICK_COOLDOWN_MS: "250",
          SLOW_TICK_TOP_SYSTEMS: "3",
        },
      ),
    ).toEqual({ slowTickMs: 12.5, slowTickCooldownMs: 250, slowTickTopSystems: 3 });
    expect(
      resolveSlowTickOptions(
        { slowTickMs: 4, slowTickCooldownMs: 0, slowTickTopSystems: 1 },
        { SLOW_TICK_MS: "99", SLOW_TICK_COOLDOWN_MS: "99", SLOW_TICK_TOP_SYSTEMS: "99" },
      ),
    ).toEqual({ slowTickMs: 4, slowTickCooldownMs: 0, slowTickTopSystems: 1 });

    for (const bad of ["0", "-1", "abc", "NaN", "Infinity"]) {
      expect(() => resolveSlowTickOptions({}, { SLOW_TICK_MS: bad })).toThrow(/SLOW_TICK_MS/);
    }
    for (const bad of ["-1", "abc", "Infinity"]) {
      expect(() => resolveSlowTickOptions({}, { SLOW_TICK_COOLDOWN_MS: bad })).toThrow(
        /SLOW_TICK_COOLDOWN_MS/,
      );
    }
    for (const bad of ["0", "-1", "1.5", "abc"]) {
      expect(() => resolveSlowTickOptions({}, { SLOW_TICK_TOP_SYSTEMS: bad })).toThrow(
        /SLOW_TICK_TOP_SYSTEMS/,
      );
    }
    expect(() => resolveSlowTickOptions({ slowTickMs: 0 })).toThrow(/slowTickMs/);
    expect(() => resolveSlowTickOptions({ slowTickCooldownMs: -1 })).toThrow(
      /slowTickCooldownMs/,
    );
    expect(() => resolveSlowTickOptions({ slowTickTopSystems: 1.5 })).toThrow(
      /slowTickTopSystems/,
    );
    expect(() => new TickMetrics(["x"], { now: "bad" as unknown as () => number })).toThrow(/now/);
  });
});

describe("WorldServer tick instrumentation", () => {
  it("measures each system, logs a top-systems slow tick warning and enforces cooldown", () => {
    let clock = 0;
    function firstSystem(): void {
      clock += 3;
    }
    function secondSystem(): void {
      clock += 7;
    }
    const { logger, warns, errors } = recordingLogger();
    const server = new WorldServer({
      game: { id: "obs-game", systems: [firstSystem, secondSystem] },
      worldId: "obs-world",
      logger,
      now: () => clock,
      slowTickMs: 5,
      slowTickCooldownMs: 100,
      slowTickTopSystems: 2,
    });

    server.step();
    expect(errors).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      message: "slow tick",
      fields: {
        worldId: "obs-world",
        tick: 1,
        totalMs: 10,
        thresholdMs: 5,
        slowTicks: 1,
        topSystems: [
          { name: "secondSystem", ms: 7 },
          { name: "firstSystem", ms: 3 },
        ],
      },
    });
    expect(server.getTickTiming().systems).toEqual([
      {
        name: "firstSystem",
        lastMs: 3,
        emaMs: 3,
        maxMs: 3,
        totalMs: 3,
        samples: 1,
        errors: 0,
      },
      {
        name: "secondSystem",
        lastMs: 7,
        emaMs: 7,
        maxMs: 7,
        totalMs: 7,
        samples: 1,
        errors: 0,
      },
    ]);

    server.step();
    expect(warns).toHaveLength(1);
    expect(server.getTickTiming().slowTicks).toBe(2);
    expect(server.getTickTiming().suppressedSlowTicks).toBe(1);

    clock += 100;
    server.step();
    expect(warns).toHaveLength(2);
    expect(warns[1]?.fields).toMatchObject({ tick: 3, totalMs: 10, slowTicks: 3 });
    const snapshot = server.getTickTiming();
    expect(snapshot.ticks).toBe(3);
    expect(snapshot.lastMs).toBe(10);
    expect(snapshot.maxMs).toBe(10);
    expect(snapshot.emaMs).toBe(10);
    expect(snapshot.slowTicks).toBe(3);
    expect(snapshot.suppressedSlowTicks).toBe(1);
    expect(snapshot.systems[0]).toMatchObject({
      name: "firstSystem",
      lastMs: 3,
      emaMs: 3,
      maxMs: 3,
      totalMs: 9,
      samples: 3,
    });
    expect(server.systemTimings.map((system) => system.name)).toEqual([
      "firstSystem",
      "secondSystem",
    ]);
    expect(server.tickTiming.lastMs).toBe(10);
    expect(server.getMetrics()).toMatchObject({
      tick: 3,
      tickRate: 20,
      tickTiming: { ticks: 3, lastMs: 10, slowTicks: 3 },
    });
  });

  it("counts throwing systems without breaking other systems or timing", () => {
    function brokenSystem(): void {
      throw new Error("boom");
    }
    function healthySystem(): void {}
    const { logger } = recordingLogger();
    const server = new WorldServer({
      game: { id: "sys-err", systems: [brokenSystem, healthySystem] },
      worldId: "sys-err-world",
      logger,
    });
    expect(() => server.step()).not.toThrow();
    const systems = server.getTickTiming().systems;
    expect(systems.map((system) => system.name)).toEqual(["brokenSystem", "healthySystem"]);
    expect(systems[0]).toMatchObject({ samples: 1, errors: 1 });
    expect(systems[1]).toMatchObject({ samples: 1, errors: 0 });
  });

  it("names anonymous systems deterministically and exposes host metrics", async () => {
    let clock = 0;
    const game = defineGame({
      id: "anon-systems",
      systems: [
        (() => {
          clock += 2;
        }) as System,
        (() => {
          clock += 4;
        }) as System,
      ],
    });
    const host = await WorldHost.create({
      server: {
        game,
        worldId: "anon-world",
        now: () => clock,
        slowTickMs: 5,
        slowTickCooldownMs: 100,
      },
      logger: silentLogger(),
      saveOnStop: false,
    });
    hosts.push(host);
    host.step();
    const metrics = host.getMetrics();
    expect(metrics.worldId).toBe("anon-world");
    expect(metrics.systemTimings.map((system) => system.name)).toEqual(["system-0", "system-1"]);
    expect(metrics.systemTimings.map((system) => system.lastMs)).toEqual([2, 4]);
    expect(metrics.tickTiming).toMatchObject({
      ticks: 1,
      lastMs: 6,
      slowTicks: 1,
      suppressedSlowTicks: 0,
      slowTickMs: 5,
    });
    expect(host.metrics).toEqual(metrics);
    expect(host.systemTimings).toEqual(metrics.systemTimings);
    expect(host.tickTiming).toEqual(metrics.tickTiming);
    expect(host.server.getMetrics().systemTimings).toEqual(metrics.systemTimings);
  });
});

describe("OpsServer observability endpoints", () => {
  it("exposes timing metrics and /status timings from the host", async () => {
    let clock = 0;
    const game = defineGame({
      id: "metrics-game",
      systems: [
        function alphaSystem(): void {
          clock += 4;
        },
        function betaSystem(): void {
          clock += 6;
        },
      ],
    });
    const host = await WorldHost.create({
      server: {
        game,
        worldId: "metrics-world",
        tickRate: 20,
        now: () => clock,
        slowTickMs: 5,
        slowTickCooldownMs: 1000,
      },
      store: new MemoryWorldStore(),
      logger: silentLogger(),
      saveOnStop: false,
    });
    hosts.push(host);
    join(host, new FakeConnection(), "alice");
    host.step();
    host.step();

    const ops = new OpsServer({
      host,
      port: 0,
      adminToken: "admin-secret-token",
      logger: silentLogger(),
    });
    const address = await ops.start();
    opsServers.push(ops);
    const base = `http://127.0.0.1:${address.port}`;

    const metricsRes = await fetch(`${base}/metrics`);
    expect(metricsRes.status).toBe(200);
    const text = await metricsRes.text();
    for (const expected of [
      "pws_ticks_total 2",
      "pws_tick_ms 10",
      "pws_tick_ema_ms 10",
      "pws_tick_max_ms 10",
      "pws_slow_ticks_total 2",
      "pws_slow_ticks_suppressed_total 1",
      "pws_slow_tick_threshold_ms 5",
      'pws_system_last_ms{system="alphaSystem"} 4',
      'pws_system_ema_ms{system="alphaSystem"} 4',
      'pws_system_max_ms{system="alphaSystem"} 4',
      'pws_system_total_ms{system="alphaSystem"} 8',
      'pws_system_last_ms{system="betaSystem"} 6',
      'pws_system_ema_ms{system="betaSystem"} 6',
      'pws_system_max_ms{system="betaSystem"} 6',
      'pws_system_total_ms{system="betaSystem"} 12',
    ]) {
      expect(text.split("\n")).toContain(expected);
    }

    const statusRes = await fetch(`${base}/status`, {
      headers: { Authorization: "Bearer admin-secret-token" },
    });
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as Record<string, any>;
    expect(status.tickTiming).toEqual({
      ticks: 2,
      lastMs: 10,
      emaMs: 10,
      maxMs: 10,
      slowTicks: 2,
      suppressedSlowTicks: 1,
      slowTickMs: 5,
      slowTickCooldownMs: 1000,
    });
    expect(status.systemTimings).toEqual([
      {
        name: "alphaSystem",
        lastMs: 4,
        emaMs: 4,
        maxMs: 4,
        totalMs: 8,
        samples: 2,
        errors: 0,
      },
      {
        name: "betaSystem",
        lastMs: 6,
        emaMs: 6,
        maxMs: 6,
        totalMs: 12,
        samples: 2,
        errors: 0,
      },
    ]);
  });

  it("serves /status timings for multi-world OpsServer without changing existing fields", async () => {
    const { WorldManager } = await import("../src/server/world-manager.js");
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame, tickRate: 20 },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    try {
      const alpha = manager.require("alpha");
      alpha.step();
      const ops = new OpsServer({
        manager,
        port: 0,
        adminToken: "tok",
        logger: silentLogger(),
      });
      const address = await ops.start();
      opsServers.push(ops);
      const base = `http://127.0.0.1:${address.port}`;
      const metrics = await (await fetch(`${base}/metrics`)).text();
      expect(metrics).toContain('pws_tick_ms{world_id="alpha"} ');
      expect(metrics).toContain('pws_system_last_ms{world_id="alpha",system="movementSystem"} ');
      expect(metrics).toContain('pws_system_last_ms{world_id="alpha",system="collectSystem"} ');
      const statusRes = await fetch(`${base}/status`, {
        headers: { Authorization: "Bearer tok" },
      });
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as Record<string, any>;
      expect(status.worlds).toEqual([
        {
          worldId: "alpha",
          gameId: "demo",
          tick: 1,
          tickRate: 20,
          running: false,
          saves: 0,
          entities: 5,
          connections: 0,
          sessions: [],
        },
      ]);
      expect(status.timings.alpha.tickTiming.ticks).toBe(1);
      expect(status.timings.alpha.systemTimings.map((system: any) => system.name)).toEqual([
        "movementSystem",
        "collectSystem",
      ]);
    } finally {
      await manager.stop();
    }
  });
});
