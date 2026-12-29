import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { createSyntheticGame } from "../scripts/soak-test.js";
import { silentLogger } from "../src/core/logger.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer } from "../src/server/world-server.js";
import { encodeSnapshotStorage } from "../src/persistence/codec.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;
  constructor(id: string) {
    this.id = id;
  }
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {
    this.closed = true;
  }
  parsed(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }
}

describe("scale benchmark: 10k entities in-memory", () => {
  it("ticks, replicates AOI state and snapshots 10,000 entities deterministically within a generous budget", async () => {
    const ENTITY_COUNT = 10_000;
    const CLIENTS = 16;
    const server = new WorldServer({
      game: createSyntheticGame(ENTITY_COUNT),
      worldId: "scale-10k",
      tickRate: 20,
      viewRadius: 24,
      logger: silentLogger(),
    });
    expect(server.world.entityCount()).toBe(ENTITY_COUNT);

    const connections: FakeConnection[] = [];
    for (let i = 0; i < CLIENTS; i += 1) {
      const conn = new FakeConnection(`cli-${i}`);
      connections.push(conn);
      server.attachConnection(conn);
      server.handleRawMessage(
        conn,
        JSON.stringify({
          type: "hello",
          protocol: PROTOCOL_VERSION,
          participantKey: `scale-${i}`,
        }),
      );
      // One move command per client to exercise the command/movement path.
      server.handleRawMessage(
        conn,
        JSON.stringify({
          type: "command",
          name: "move",
          payload: { dx: 1, dy: 0 },
          requestId: `move-${i}`,
        }),
      );
    }
    expect(server.world.entityCount()).toBe(ENTITY_COUNT + CLIENTS);

    const started = performance.now();
    for (let tick = 0; tick < 3; tick += 1) server.step();
    const tickMs = performance.now() - started;
    expect(server.tick).toBe(3);
    expect(tickMs).toBeLessThan(5000);
    const metrics = server.getMetrics();
    expect(metrics.tickTiming.ticks).toBe(3);
    expect(metrics.tickTiming.maxMs).toBeLessThan(5000);
    expect(metrics.systemTimings.every((row) => row.errors === 0)).toBe(true);

    // AOI: each session's first full state contains only the local neighborhood,
    // not the whole 10k world; subsequent identical ticks send no extra deltas.
    const fullCounts: number[] = [];
    for (const conn of connections) {
      const messages = conn.parsed();
      const states = messages.filter((message) => message.type === "state");
      expect(states.length).toBeGreaterThanOrEqual(1);
      const first = states[0]!;
      expect(first.full).toBe(true);
      const upsert = first.upsert as Record<string, unknown>;
      const count = Object.keys(upsert).length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(600);
      fullCounts.push(count);
      const results = messages.filter((message) => message.type === "commandResult");
      expect(results.some((result) => result.ok === true)).toBe(true);
    }
    expect(Math.max(...fullCounts)).toBeLessThan(600);

    // Snapshot serialization of all 10k+ entities stays deterministic and fast.
    const snapshotStart = performance.now();
    const snapshot = serializeWorld(server.world, {
      worldId: "scale-10k",
      gameId: "synthetic-scale",
      now: 1_700_000_000_000,
    });
    const snapshotMs = performance.now() - snapshotStart;
    expect(snapshot.entities).toHaveLength(ENTITY_COUNT + CLIENTS);
    expect(snapshot.tick).toBe(3);
    expect(snapshotMs).toBeLessThan(5000);

    const rawBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    expect(rawBytes).toBeGreaterThan(100_000);
    const encoded = await encodeSnapshotStorage(snapshot, "gzip");
    const gzipBytes = Buffer.byteLength(encoded, "utf8");
    expect(gzipBytes).toBeGreaterThan(0);
    expect(gzipBytes).toBeLessThan(rawBytes);

    // A second serialization is byte-identical (deterministic entities/components).
    const snapshotAgain = serializeWorld(server.world, {
      worldId: "scale-10k",
      gameId: "synthetic-scale",
      now: 1_700_000_000_000,
    });
    expect(JSON.stringify(snapshotAgain)).toBe(JSON.stringify(snapshot));
  }, 20_000);
});
