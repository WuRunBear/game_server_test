import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  type WorldSnapshot,
  type WorldStore,
} from "../src/persistence/types.js";
import type { ClientConnection } from "../src/server/connection.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { WorldManager, type ManagedWorldEntry, type WorldManagerOptions } from "../src/server/world-manager.js";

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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const managers: WorldManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try {
      await manager.stop();
    } catch {
      // best effort
    }
  }
});

describe("WorldManager options validation", () => {
  it("rejects invalid options, duplicate ids and missing servers", async () => {
    const validEntry: ManagedWorldEntry = {
      worldId: "alpha",
      server: { game: demoGame },
    };

    await expect(
      WorldManager.create(null as unknown as WorldManagerOptions),
    ).rejects.toThrow(/options/);
    await expect(
      WorldManager.create({ worlds: null as unknown as ManagedWorldEntry[] }),
    ).rejects.toThrow(/worlds/);
    await expect(WorldManager.create({ worlds: [] })).rejects.toThrow(/worlds/);
    await expect(
      WorldManager.create({ worlds: [null as unknown as ManagedWorldEntry] }),
    ).rejects.toThrow(/entry/);
    await expect(
      WorldManager.create({
        worlds: [{ ...validEntry, worldId: "" }],
      }),
    ).rejects.toThrow(/worldId/);
    await expect(
      WorldManager.create({
        worlds: [{ ...validEntry, worldId: 42 as unknown as string }],
      }),
    ).rejects.toThrow(/worldId/);
    await expect(
      WorldManager.create({
        worlds: [validEntry, { ...validEntry }],
      }),
    ).rejects.toThrow(/duplicate.*alpha/i);
    await expect(
      WorldManager.create({
        worlds: [{ ...validEntry, server: null as unknown as ManagedWorldEntry["server"] }],
      }),
    ).rejects.toThrow(/server/);

    expect(managers).toHaveLength(0);
  });
});

describe("WorldManager", () => {
  it("creates worlds in insertion order and reports status", async () => {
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

    expect(manager.worldIds).toEqual(["alpha", "beta"]);
    expect(manager.list().map((host) => host.worldId)).toEqual(["alpha", "beta"]);
    expect(manager.get("alpha")).toBe(manager.list()[0]);
    expect(manager.get("missing")).toBeUndefined();
    expect(() => manager.require("missing")).toThrow(/unknown world.*missing/i);
    expect(manager.require("beta")).toBe(manager.get("beta"));

    expect(manager.status()).toEqual([
      {
        worldId: "alpha",
        gameId: "demo",
        tick: 0,
        tickRate: 20,
        running: false,
        sessions: 0,
        connections: 0,
        entities: 5,
        saves: 0,
      },
      {
        worldId: "beta",
        gameId: "demo",
        tick: 0,
        tickRate: 50,
        running: false,
        sessions: 0,
        connections: 0,
        entities: 5,
        saves: 0,
      },
    ]);

    const conn = new FakeConnection();
    const alphaHost = manager.require("alpha");
    alphaHost.server.attachConnection(conn);
    alphaHost.server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" }),
    );
    alphaHost.step();

    const status = manager.status();
    expect(status[0]).toEqual({
      worldId: "alpha",
      gameId: "demo",
      tick: 1,
      tickRate: 20,
      running: false,
      sessions: 1,
      connections: 1,
      entities: 6,
      saves: 0,
    });
    expect(status[1]).toEqual({
      worldId: "beta",
      gameId: "demo",
      tick: 0,
      tickRate: 50,
      running: false,
      sessions: 0,
      connections: 0,
      entities: 5,
      saves: 0,
    });
  });

  it("rejects when a later world fails to load without starting earlier worlds", async () => {
    const alphaStore = new MemoryWorldStore();
    const badSnapshot: WorldSnapshot = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      worldId: "beta",
      gameId: "not-demo",
      tick: 0,
      nextEntityId: 1,
      savedAt: Date.now(),
      entities: [],
    };
    const badStore: WorldStore = {
      load: async () => badSnapshot,
      save: async () => {
        throw new Error("should not save during failed create");
      },
    };

    await expect(
      WorldManager.create({
        worlds: [
          {
            worldId: "alpha",
            server: { game: demoGame },
            store: alphaStore,
            saveIntervalTicks: 1,
            saveOnStop: false,
          },
          { worldId: "beta", server: { game: demoGame }, store: badStore },
        ],
        logger: silentLogger(),
      }),
    ).rejects.toBeInstanceOf(SnapshotValidationError);

    // Nothing was started: alpha's 1-tick auto-save never fires.
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(alphaStore.has("alpha")).toBe(false);

    const throwingStore: WorldStore = {
      load: async () => {
        throw new Error("corrupt snapshot data");
      },
      save: async () => {},
    };
    await expect(
      WorldManager.create({
        worlds: [
          {
            worldId: "alpha",
            server: { game: demoGame },
            store: alphaStore,
            saveIntervalTicks: 1,
            saveOnStop: false,
          },
          { worldId: "beta", server: { game: demoGame }, store: throwingStore },
        ],
        logger: silentLogger(),
      }),
    ).rejects.toThrow("corrupt snapshot data");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alphaStore.has("alpha")).toBe(false);
  });

  it("start() ticks all worlds and stop() halts them", async () => {
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame, tickRate: 100 },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: demoGame, tickRate: 100 },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);

    expect(manager.status().map((entry) => entry.running)).toEqual([false, false]);
    manager.start();
    expect(manager.status().map((entry) => entry.running)).toEqual([true, true]);

    await waitFor(
      () => manager.require("alpha").tick >= 1 && manager.require("beta").tick >= 1,
      "both worlds ticking",
    );

    await manager.stop();
    expect(manager.status().map((entry) => entry.running)).toEqual([false, false]);
    const alphaTick = manager.require("alpha").tick;
    const betaTick = manager.require("beta").tick;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(manager.require("alpha").tick).toBe(alphaTick);
    expect(manager.require("beta").tick).toBe(betaTick);
  });

  it("start() best-effort stops already-started worlds when a later world throws", async () => {
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame, tickRate: 100 },
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: demoGame, tickRate: 100 },
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);

    manager.require("beta").start();
    expect(() => manager.start()).toThrow(/already running/);
    expect(manager.require("alpha").running).toBe(false);
    expect(manager.require("beta").running).toBe(true);
    await manager.require("beta").stop();
  });

  it("saveAll persists snapshots to every store and aggregates failures", async () => {
    const alphaStore = new MemoryWorldStore();
    const betaStore = new MemoryWorldStore();
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame },
          store: alphaStore,
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: demoGame },
          store: betaStore,
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);

    manager.require("alpha").step();
    manager.require("alpha").step();
    manager.require("beta").step();
    await manager.saveAll();

    expect(alphaStore.has("alpha")).toBe(true);
    expect(betaStore.has("beta")).toBe(true);
    expect((await alphaStore.load("alpha"))?.tick).toBe(2);
    expect((await betaStore.load("beta"))?.tick).toBe(1);
    expect(manager.status().map((entry) => entry.saves)).toEqual([1, 1]);

    const failingStore: WorldStore = {
      load: async () => null,
      save: async () => {
        throw new Error("disk full");
      },
    };
    const okStore = new MemoryWorldStore();
    const partialManager = await WorldManager.create({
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
    managers.push(partialManager);

    partialManager.require("broken").step();
    partialManager.require("ok").step();
    await expect(partialManager.saveAll()).rejects.toThrow("disk full");
    expect(okStore.has("ok")).toBe(true);
    expect(partialManager.require("ok").saves).toBe(1);
    expect(partialManager.require("broken").saves).toBe(0);
  });

  it("stop aggregates failures while still stopping all worlds", async () => {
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
          server: { game: demoGame, tickRate: 100 },
          store: failingStore,
          saveOnStop: true,
        },
        {
          worldId: "ok",
          server: { game: demoGame, tickRate: 100 },
          store: okStore,
          saveOnStop: true,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);

    manager.start();
    await waitFor(
      () => manager.require("broken").tick >= 1 && manager.require("ok").tick >= 1,
      "both worlds ticking",
    );
    await expect(manager.stop()).rejects.toThrow("disk full");
    expect(manager.require("broken").running).toBe(false);
    expect(manager.require("ok").running).toBe(false);
    expect(okStore.has("ok")).toBe(true);
    expect(manager.require("ok").saves).toBe(1);
  });
});
