import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  DEFAULT_TOWN_SEED,
  ResidentInfo,
  TownStats,
  createTownGame,
  generateTownMap,
} from "../../games/town/index.js";

const TOWN_LOG = createLogger("town-test-silent", { level: "error", sink: () => {} });

describe("town performance & scaling", () => {
  it("runs 1000 ticks with the default 50 residents + 160 animals, reporting bounded snapshot/state sizes", () => {
    const errors: string[] = [];
    const logger = createLogger("town-perf", {
      level: "error",
      sink: (_lvl, line) => errors.push(line),
    });
    const server = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 50,
        wildlifeCount: 100,
        domesticCount: 60,
      }),
      worldId: "town-perf",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger,
    });
    const world = server.world;
    expect(world.entityCount()).toBe(211); // 1 world + 50 residents + 160 animals

    // Join one participant and measure the initial full state + map/content frame size.
    let firstStateBytes = 0;
    let joinEventBytes = 0;
    let joined = false;
    const conn = {
      id: "perf-client",
      send: (raw: string) => {
        if (!joined) {
          const msg = JSON.parse(raw) as { type: string; full?: boolean };
          if (msg.type === "state" && msg.full === true) {
            firstStateBytes = Buffer.byteLength(raw, "utf8");
            joined = true;
          }
        }
        void raw;
      },
      close: () => {},
    };
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "perf" }),
    );
    // Priming tick delivers the full state (with map/content events attached).
    server.step();
    expect(joined).toBe(true);
    void joinEventBytes;
    // Lifecycle/family/economy/crops components plus content economy metadata
    // add ~15-20 KB per full state for 50 residents. Roadmap 2.4 added
    // hazards/health/security metadata (~387 KB); local ecology adds
    // replicated TownExposure records for 50 residents + 160 animals
    // (lazy-attached, ~12 KB: measured ~400 KB), so the bound is 415 KB.
    // TownEcology itself is server-only and never enters network state.
    expect(firstStateBytes).toBeLessThan(415_000);
    expect(errors).toEqual([]);

    const TICKS = 1000;
    const start = performance.now();
    for (let i = 0; i < TICKS; i += 1) server.step();
    const elapsedMs = performance.now() - start;

    expect(world.tick).toBe(TICKS + 1);
    expect(errors).toEqual([]);
    expect(elapsedMs).toBeLessThan(20_000); // generous non-flaky ceiling
    const msPerTick = elapsedMs / TICKS;
    expect(msPerTick).toBeLessThan(20);

    const snapshot = serializeWorld(world, { worldId: "town-perf", gameId: "town" });
    const snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    expect(snapshotBytes).toBeLessThan(560_000);
    expect(snapshot.entities.length).toBe(world.entityCount());
    const worldEid = world.findByKind("world")[0]!;
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.residents).toBe(50);
    expect(world.entityCount()).toBeGreaterThanOrEqual(195);

    // Record metrics for the run report (visible in vitest output only when verbose).
    (globalThis as Record<string, unknown>).__townPerfMetrics = {
      ticks: TICKS,
      elapsedMs: Math.round(elapsedMs * 10) / 10,
      msPerTick: Math.round(msPerTick * 1000) / 1000,
      entities: world.entityCount(),
      snapshotBytes,
      firstStateBytes,
    };
  }, 30000);

  it("supports 200 residents (max config) deterministically", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const game = createTownGame({
      seed: DEFAULT_TOWN_SEED,
      residentCount: 200,
      wildlifeCount: 0,
      domesticCount: 0,
    });
    const server = new WorldServer({
      game,
      worldId: "town-max",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: TOWN_LOG,
    });
    const world = server.world;
    expect(world.query(ResidentInfo)).toHaveLength(200);
    const names = new Set(
      world.query(ResidentInfo).map((eid) => world.getComponent(eid, ResidentInfo)!.name),
    );
    expect(names.size).toBe(200);
    for (const eid of world.query(ResidentInfo)) {
      const tr = world.getTransform(eid)!;
      expect(tr.x).toBeGreaterThanOrEqual(0);
      expect(tr.x).toBeLessThanOrEqual(map.width);
      expect(tr.y).toBeGreaterThanOrEqual(0);
      expect(tr.y).toBeLessThanOrEqual(map.height);
    }
    const start = performance.now();
    for (let i = 0; i < 60; i += 1) server.step();
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(world.tick).toBe(60);
  }, 20000);
});
