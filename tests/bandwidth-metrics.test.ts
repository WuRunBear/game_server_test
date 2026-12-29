import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { defineComponent } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import { defineGame } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WorldManager } from "../src/server/world-manager.js";
import { WorldServer } from "../src/server/world-server.js";

const hosts: WorldHost[] = [];
const opsServers: OpsServer[] = [];
const managers: WorldManager[] = [];

class MixedConnection implements ClientConnection {
  readonly id: string;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;

  constructor(id: string) {
    this.id = id;
  }

  send(raw: string | Uint8Array): void {
    this.sent.push(typeof raw === "string" ? raw : raw.slice());
  }

  close(): void {
    this.closed = true;
  }

  bytesSent(): number {
    return this.sent.reduce(
      (sum, raw) =>
        sum + (typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength),
      0,
    );
  }
}

const Payload = defineComponent<{
  name: string;
  tags: string[];
  nested: { count: number; active: boolean };
}>("Payload", { replicated: true });
const Label = defineComponent<{ text: string }>("Label", { replicated: true });

function stateGame() {
  return defineGame({
    id: "bandwidth-state",
    components: [Payload, Label],
    onCreate(world): void {
      world.createEntity("shared", {
        components: [
          [
            Payload,
            {
              name: "same-name",
              tags: ["alpha", "beta", "alpha", "beta"],
              nested: { count: 3, active: true },
            },
          ],
          [Label, { text: "shared-label-é" }],
        ],
      });
    },
  });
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

describe("WorldServer bandwidth accounting", () => {
  it("tracks per-session and aggregate outbound bytes/frames/state frames for JSON and binary", () => {
    const server = new WorldServer({
      game: stateGame(),
      worldId: "bw-world",
      tickRate: 20,
      logger: silentLogger(),
    });
    expect(server.getBandwidthStats()).toEqual({
      totals: { bytesSent: 0, frames: 0, stateFrames: 0 },
      sessions: [],
    });

    const json = new MixedConnection("json");
    const binary = new MixedConnection("binary");
    server.attachConnection(json);
    server.attachConnection(binary);
    server.handleRawMessage(
      json,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" }),
    );
    server.handleRawMessage(
      binary,
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        participantKey: "bob",
        encoding: "binary",
      }),
    );
    server.step();

    // JSON connection sent strings; binary connection sent only Uint8Array frames.
    expect(json.sent.length).toBeGreaterThanOrEqual(2);
    expect(json.sent.every((raw) => typeof raw === "string")).toBe(true);
    expect(binary.sent.length).toBeGreaterThanOrEqual(2);
    expect(binary.sent.every((raw) => raw instanceof Uint8Array)).toBe(true);

    const stats = server.getBandwidthStats();
    const expectedTotalBytes = json.bytesSent() + binary.bytesSent();
    const expectedFrames = json.sent.length + binary.sent.length;
    expect(stats.totals).toEqual({
      bytesSent: expectedTotalBytes,
      frames: expectedFrames,
      stateFrames: 2,
    });
    expect(stats.sessions).toEqual([
      {
        sessionId: "s1",
        participantKey: "alice",
        encoding: "json",
        bytesSent: json.bytesSent(),
        frames: json.sent.length,
        stateFrames: 1,
      },
      {
        sessionId: "s2",
        participantKey: "bob",
        encoding: "binary",
        bytesSent: binary.bytesSent(),
        frames: binary.sent.length,
        stateFrames: 1,
      },
    ]);
    expect(server.getMetrics().bandwidth).toEqual(stats.totals);

    // Both sessions received the same full state; binary is meaningfully smaller.
    const jsonState = json.sent.find(
      (raw) => typeof raw === "string" && JSON.parse(raw).type === "state",
    ) as string;
    const binaryState = binary.sent.find(
      (raw) => raw instanceof Uint8Array,
    ) as unknown as Uint8Array;
    let binaryStateFrame: Uint8Array | undefined;
    for (const raw of binary.sent) {
      if (!(raw instanceof Uint8Array)) continue;
      // Type id 0x83 is a state frame.
      if (raw[3] === 0x83) {
        binaryStateFrame = raw;
        break;
      }
    }
    expect(typeof jsonState).toBe("string");
    expect(binaryState).toBeInstanceOf(Uint8Array);
    expect(binaryStateFrame).toBeDefined();
    expect(binaryStateFrame!.byteLength).toBeLessThan(Buffer.byteLength(jsonState, "utf8"));

    // Idle step sends no state frames and leaves counters unchanged.
    const beforeIdle = server.getBandwidthStats();
    server.step();
    expect(server.getBandwidthStats()).toEqual(beforeIdle);

    // Leaving removes the per-session row but totals stay cumulative.
    server.detachConnection(binary);
    const afterLeave = server.getBandwidthStats();
    expect(afterLeave.totals).toEqual(beforeIdle.totals);
    expect(afterLeave.sessions.map((session) => session.sessionId)).toEqual(["s1"]);
  });

  it("exposes bandwidth in Ops /status and /metrics for single-world and multi-world", async () => {
    const host = await WorldHost.create({
      server: { game: demoGame, worldId: "bw-ops", tickRate: 20, logger: silentLogger() },
      store: new MemoryWorldStore(),
      saveOnStop: false,
      logger: silentLogger(),
    });
    hosts.push(host);
    const conn = new MixedConnection("ops-conn");
    host.server.attachConnection(conn);
    host.server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" }),
    );
    host.step();
    const ops = new OpsServer({
      host,
      port: 0,
      adminToken: "tok",
      logger: silentLogger(),
    });
    const address = await ops.start();
    opsServers.push(ops);
    const base = `http://127.0.0.1:${address.port}`;
    const auth = { Authorization: "Bearer tok" };
    const status = (await (await fetch(`${base}/status`, { headers: auth })).json()) as Record<
      string,
      any
    >;
    const stats = host.server.getBandwidthStats();
    expect(status.bandwidth).toEqual(stats);
    expect(status.bandwidth.totals).toEqual(host.getMetrics().bandwidth);
    expect(status.bandwidth.sessions).toEqual([
      expect.objectContaining({
        sessionId: "s1",
        participantKey: "alice",
        encoding: "json",
        bytesSent: conn.bytesSent(),
        frames: conn.sent.length,
        stateFrames: 1,
      }),
    ]);
    expect(status.runtimeConfig).toEqual(host.getRuntimeConfig());

    const metricsText = await (await fetch(`${base}/metrics`)).text();
    expect(metricsText).toContain(
      `pws_traffic_bytes_sent_total ${stats.totals.bytesSent}`,
    );
    expect(metricsText).toContain(`pws_traffic_frames_total ${stats.totals.frames}`);
    expect(metricsText).toContain(
      `pws_traffic_state_frames_total ${stats.totals.stateFrames}`,
    );

    host.reloadConfig({ slowTickMs: 7 });
    const statusAfter = (await (
      await fetch(`${base}/status`, { headers: auth })
    ).json()) as Record<string, any>;
    expect(statusAfter.runtimeConfig.slowTickMs).toBe(7);

    // Multi-world status/metrics include per-world bandwidth.
    const manager = await WorldManager.create({
      worlds: [
        { worldId: "alpha", server: { game: demoGame }, store: new MemoryWorldStore(), saveOnStop: false },
        { worldId: "beta", server: { game: demoGame }, store: new MemoryWorldStore(), saveOnStop: false },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const alpha = manager.require("alpha");
    const beta = manager.require("beta");
    const alphaConn = new MixedConnection("alpha-conn");
    alpha.server.attachConnection(alphaConn);
    alpha.server.handleRawMessage(
      alphaConn,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bob" }),
    );
    alpha.step();
    beta.step();
    const multiOps = new OpsServer({
      manager,
      port: 0,
      adminToken: "mtok",
      logger: silentLogger(),
    });
    const multiAddress = await multiOps.start();
    opsServers.push(multiOps);
    const multiBase = `http://127.0.0.1:${multiAddress.port}`;
    const multiStatus = (await (
      await fetch(`${multiBase}/status`, {
        headers: { Authorization: "Bearer mtok" },
      })
    ).json()) as Record<string, any>;
    expect(multiStatus.bandwidth.alpha.totals).toEqual(alpha.getMetrics().bandwidth);
    expect(multiStatus.bandwidth.beta.totals).toEqual({
      bytesSent: 0,
      frames: 0,
      stateFrames: 0,
    });
    expect(multiStatus.runtimeConfig.alpha.slowTickMs).toBe(50);
    const multiMetrics = await (await fetch(`${multiBase}/metrics`)).text();
    expect(multiMetrics).toContain(
      `pws_traffic_state_frames_total{world_id="alpha"} ${alpha.getMetrics().bandwidth.stateFrames}`,
    );
    expect(multiMetrics).toContain('pws_traffic_frames_total{world_id="beta"} 0');
  });
});
