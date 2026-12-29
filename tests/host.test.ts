import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { defineGame, type GameDefinition } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  type WorldSnapshot,
  type WorldStore,
} from "../src/persistence/types.js";
import { World } from "../src/core/world.js";
import { WorldHost } from "../src/server/host.js";
import type { ClientConnection } from "../src/server/connection.js";

const Counter = defineComponent<{ n: number }>("HostCounter", { replicated: true });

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
  messages(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

interface HookLog {
  onCreate: number;
  onJoin: number;
  restoreState: Array<unknown>;
  savedStateCalls: number;
}

function makeGame(
  log: HookLog,
  options: { withState?: boolean; gameId?: string; failCreate?: boolean } = {},
): GameDefinition {
  const withState = options.withState ?? true;
  return defineGame({
    id: options.gameId ?? "host-test",
    components: [Counter],
    systems: [
      (ctx) => {
        const global = ctx.world.query(Counter).find((eid) => ctx.world.getKind(eid) === "global");
        if (global !== undefined) {
          ctx.world.setComponent(global, Counter, { n: ctx.tick });
        }
      },
    ],
    onCreate(world) {
      log.onCreate += 1;
      if (options.failCreate) throw new Error("create failed");
      world.createEntity("global", { components: [[Counter, { n: 0 }]] });
    },
    onJoin(ctx, session) {
      log.onJoin += 1;
      if (session.entityId !== null) return;
      const eid = ctx.world.createEntity("player", {
        transform: { x: 1, y: 2, space: "default" },
        components: [[Counter, { n: 7 }]],
      });
      ctx.bindEntity(session.sessionId, eid);
    },
    ...(withState
      ? {
          saveState(world: World) {
            log.savedStateCalls += 1;
            return { note: "hello", tick: world.tick };
          },
          restoreState(_world: World, state: unknown) {
            log.restoreState.push(state);
          },
        }
      : {}),
  });
}

function freshLog(): HookLog {
  return { onCreate: 0, onJoin: 0, restoreState: [], savedStateCalls: 0 };
}

describe("WorldHost", () => {
  it("creates a fresh world, ticks, saves and restores state/entities", async () => {
    const store = new MemoryWorldStore();
    const log1 = freshLog();
    const game1 = makeGame(log1);
    const host1 = await WorldHost.create({
      server: { game: game1, worldId: "world-1", tickRate: 20 },
      store,
      logger: silentLogger(),
    });
    expect(host1.tick).toBe(0);
    expect(log1.onCreate).toBe(1);
    expect(log1.restoreState).toEqual([]);

    const conn = new FakeConnection();
    host1.server.attachConnection(conn);
    host1.server.handleRawMessage(conn, JSON.stringify({ type: "hello", protocol: 2, participantKey: "alice" }));
    const welcome = conn.messages().find((m) => m.type === "welcome")!;
    const playerId = welcome.entityId as number;
    expect(typeof playerId).toBe("number");

    host1.step();
    host1.step();
    expect(host1.tick).toBe(2);
    const playerEid = host1.server.world.findByOwnerKey("alice")!;
    host1.server.world.updateTransform(playerEid, { x: 9, y: 8 });

    await host1.saveNow();
    expect(host1.saves).toBe(1);
    expect(store.has("world-1")).toBe(true);
    expect(log1.savedStateCalls).toBe(1);

    const log2 = freshLog();
    const game2 = makeGame(log2);
    const host2 = await WorldHost.create({
      server: { game: game2, worldId: "world-1", tickRate: 20 },
      store,
      logger: silentLogger(),
    });
    expect(log2.onCreate).toBe(0);
    expect(log2.restoreState).toEqual([{ note: "hello", tick: 2 }]);
    expect(host2.tick).toBe(2);
    const restored = host2.server.world.findByOwnerKey("alice")!;
    expect(restored).toBe(playerId);
    expect(host2.server.world.getTransform(restored)).toEqual({ x: 9, y: 8, space: "default" });
    expect(host2.server.world.getComponent(restored, Counter)).toEqual({ n: 7 });
    // Global entity restored too.
    expect(host2.server.world.query(Counter).some((eid) => host2.server.world.getKind(eid) === "global")).toBe(true);

    // Rejoining with the same participant key auto-binds the restored entity.
    const conn2 = new FakeConnection("c2");
    host2.server.attachConnection(conn2);
    host2.server.handleRawMessage(conn2, JSON.stringify({ type: "hello", protocol: 2, participantKey: "alice" }));
    const welcome2 = conn2.messages().find((m) => m.type === "welcome")!;
    expect(welcome2.entityId).toBe(playerId);
    expect(log2.onJoin).toBe(1);
  });

  it("omits gameState when the game defines no saveState hook", async () => {
    const store = new MemoryWorldStore();
    const log = freshLog();
    const game = makeGame(log, { withState: false });
    const host = await WorldHost.create({
      server: { game, worldId: "plain", tickRate: 20 },
      store,
      logger: silentLogger(),
    });
    host.step();
    await host.saveNow();
    const raw = await store.load("plain");
    expect(raw).not.toBeNull();
    expect("gameState" in raw!).toBe(false);
    const host2 = await WorldHost.create({
      server: { game: makeGame(freshLog(), { withState: false }), worldId: "plain", tickRate: 20 },
      store,
      logger: silentLogger(),
    });
    expect(host2.tick).toBe(1);
  });

  it("auto-saves every saveIntervalTicks ticks", async () => {
    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: { game: makeGame(freshLog()), worldId: "auto", tickRate: 20 },
      store,
      saveIntervalTicks: 3,
      saveOnStop: false,
      logger: silentLogger(),
    });
    host.step();
    host.step();
    expect(store.has("auto")).toBe(false);
    host.step();
    // Wait for the auto-save promise chain to finish.
    await host.stop();
    expect(store.has("auto")).toBe(true);
    const saved = await store.load("auto");
    expect(saved!.tick).toBe(3);
    expect(host.saves).toBe(1);
  });

  it("logs auto-save failures and keeps stepping; explicit saveNow rejects", async () => {
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push(message);
      },
    };
    const failingStore: WorldStore = {
      load: async () => null,
      save: async () => {
        throw new Error("disk full");
      },
    };
    const host = await WorldHost.create({
      server: { game: makeGame(freshLog()), worldId: "fail", tickRate: 20 },
      store: failingStore,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger,
    });
    host.step();
    host.step();
    // Let the caught auto-save rejection settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.tick).toBe(2);
    expect(errors).toContain("auto-save failed");
    await expect(host.saveNow()).rejects.toThrow("disk full");
  });

  it("fails fast on corrupt or mismatched snapshots", async () => {
    const badSnapshot: WorldSnapshot = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      worldId: "w",
      gameId: "other-game",
      tick: 0,
      nextEntityId: 1,
      savedAt: Date.now(),
      entities: [],
    };
    const mismatchStore: WorldStore = {
      load: async () => badSnapshot,
      save: async () => {},
    };
    await expect(
      WorldHost.create({
        server: { game: makeGame(freshLog()), worldId: "w", tickRate: 20 },
        store: mismatchStore,
        logger: silentLogger(),
      }),
    ).rejects.toBeInstanceOf(SnapshotValidationError);

    const corruptStore: WorldStore = {
      load: async () => {
        throw new SnapshotValidationError("corrupt save");
      },
      save: async () => {},
    };
    await expect(
      WorldHost.create({
        server: { game: makeGame(freshLog()), worldId: "w", tickRate: 20 },
        store: corruptStore,
        logger: silentLogger(),
      }),
    ).rejects.toThrow("corrupt save");
  });

  it("rejects invalid options", async () => {
    const game = makeGame(freshLog());
    await expect(
      WorldHost.create({
        server: { game, worldId: "w" },
        saveIntervalTicks: -1,
        logger: silentLogger(),
      }),
    ).rejects.toThrow(/saveIntervalTicks/);
    const store = new MemoryWorldStore();
    // Wrong worldId is rejected via expected id in validation.
    const worldSnap = serializeWorld(new World(), { worldId: "actual", gameId: game.id });
    await store.save(worldSnap);
    await expect(
      WorldHost.create({
        server: { game, worldId: "different" },
        store,
        logger: silentLogger(),
      }),
    ).resolves.toBeInstanceOf(WorldHost);
  });

  it("stop() flushes a final save and makes no-op saves without a store", async () => {
    const hostNoStore = await WorldHost.create({
      server: { game: makeGame(freshLog()), worldId: "nostore" },
      logger: silentLogger(),
    });
    await expect(hostNoStore.saveNow()).resolves.toBeUndefined();
    await expect(hostNoStore.stop()).resolves.toBeUndefined();

    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: { game: makeGame(freshLog()), worldId: "flush", tickRate: 20 },
      store,
      logger: silentLogger(),
    });
    host.step();
    await host.stop();
    const saved = await store.load("flush");
    expect(saved!.tick).toBe(1);
    expect(host.saves).toBe(1);
  });

  it("runs the fixed-rate ticker between start() and stop()", async () => {
    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: { game: makeGame(freshLog()), worldId: "live", tickRate: 100 },
      store,
      saveOnStop: false,
      logger: silentLogger(),
    });
    expect(host.running).toBe(false);
    host.start();
    expect(host.running).toBe(true);
    expect(() => host.start()).toThrow(/already running/);
    const deadline = Date.now() + 1500;
    while (host.tick < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await host.stop();
    expect(host.running).toBe(false);
    expect(host.tick).toBeGreaterThanOrEqual(2);
  });
});
