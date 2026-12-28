import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { World } from "../src/core/world.js";
import {
  defineGame,
  type GameDefinition,
  type OfflineAdvanceContext,
} from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import type { WorldSnapshot, WorldStore } from "../src/persistence/types.js";
import { WorldHost, type WorldHostOptions } from "../src/server/host.js";
import { WorldManager } from "../src/server/world-manager.js";

const Charge = defineComponent<{ value: number }>("OfflineCharge", { replicated: true });

const SAVED_AT = 1_000_000;
const GAME_ID = "offline-test";
const WORLD_ID = "offline-world";

interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  fields?: Record<string, unknown>;
}

function captureLogger(entries: LogEntry[]): Logger {
  const push =
    (level: LogEntry["level"]) =>
    (message: string, fields?: Record<string, unknown>): void => {
      entries.push(fields === undefined ? { level, message } : { level, message, fields });
    };
  return {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  };
}

function offlineLogs(entries: readonly LogEntry[]): LogEntry[] {
  return entries.filter((entry) => entry.message.startsWith("offline progress"));
}

function buildSnapshot(
  options: {
    tick?: number;
    savedAt?: number;
    value?: number;
    worldId?: string;
    gameId?: string;
  } = {},
): WorldSnapshot {
  const world = new World();
  world.registerComponentType(Charge);
  world.setTick(options.tick ?? 5);
  world.restoreEntity({
    id: 1,
    kind: "cache",
    transform: { x: 3, y: 4, space: "default" },
    components: [[Charge, { value: options.value ?? 42 }]],
  });
  return serializeWorld(world, {
    worldId: options.worldId ?? WORLD_ID,
    gameId: options.gameId ?? GAME_ID,
    now: options.savedAt ?? SAVED_AT,
  });
}

async function storeWith(snapshot: WorldSnapshot): Promise<MemoryWorldStore> {
  const store = new MemoryWorldStore();
  await store.save(snapshot);
  return store;
}

interface RecordedOfflineCall {
  context: OfflineAdvanceContext;
  tickInsideHook: number;
  entityIds: number[];
  chargeValueAtEntry: number | undefined;
}

function makeGame(
  options: {
    calls?: RecordedOfflineCall[];
    withHook?: boolean;
    onOffline?: (
      world: World,
      context: OfflineAdvanceContext,
      calls: RecordedOfflineCall[],
    ) => void;
  } = {},
): GameDefinition {
  const calls = options.calls ?? [];
  const onOffline = options.onOffline;
  return defineGame({
    id: GAME_ID,
    components: [Charge],
    ...(options.withHook === false
      ? {}
      : {
          advanceOffline(world: World, context: OfflineAdvanceContext): void {
            calls.push({
              context,
              tickInsideHook: world.tick,
              entityIds: world.entityIds(),
              chargeValueAtEntry: world.getComponent(1, Charge)?.value,
            });
            onOffline?.(world, context, calls);
          },
        }),
  });
}

class SpyStore implements WorldStore {
  saves = 0;

  constructor(private readonly snapshot: WorldSnapshot | null) {}

  async load(_worldId: string): Promise<WorldSnapshot | null> {
    return this.snapshot;
  }

  async save(_snapshot: WorldSnapshot): Promise<void> {
    this.saves += 1;
  }
}

describe("WorldHost offline progress", () => {
  it("applies default-enabled offline progress after restore and persists hook mutations", async () => {
    const calls: RecordedOfflineCall[] = [];
    const logs: LogEntry[] = [];
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT, value: 42 }));
    const game = makeGame({
      calls,
      onOffline(world, context) {
        const current = world.getComponent(1, Charge)?.value ?? 0;
        world.setComponent(1, Charge, { value: current + context.elapsedTicks });
        world.createEntity("spawned", {
          components: [[Charge, { value: context.toTick }]],
        });
      },
    });

    const host = await WorldHost.create({
      server: { game, worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(logs),
      offlineProgress: { now: () => SAVED_AT + 3_000 },
    });

    expect(host.tick).toBe(65);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.context).toEqual({
      fromTick: 5,
      toTick: 65,
      elapsedTicks: 60,
      elapsedMs: 3_000,
      appliedMs: 3_000,
      tickRate: 20,
    });
    expect(calls[0]!.tickInsideHook).toBe(65);
    expect(calls[0]!.entityIds).toEqual([1]);
    expect(calls[0]!.chargeValueAtEntry).toBe(42);
    expect(host.server.world.getComponent(1, Charge)).toEqual({ value: 102 });

    const spawned = host.server.world.query(Charge).filter((eid) => eid !== 1);
    expect(spawned).toHaveLength(1);
    expect(host.server.world.getKind(spawned[0]!)).toBe("spawned");
    expect(host.server.world.getComponent(spawned[0]!, Charge)).toEqual({ value: 65 });

    expect(offlineLogs(logs)).toEqual([
      {
        level: "info",
        message: "offline progress applied",
        fields: {
          worldId: WORLD_ID,
          fromTick: 5,
          toTick: 65,
          elapsedTicks: 60,
          elapsedMs: 3_000,
          appliedMs: 3_000,
        },
      },
    ]);

    await host.saveNow();
    const restoredCalls: RecordedOfflineCall[] = [];
    const host2 = await WorldHost.create({
      server: { game: makeGame({ calls: restoredCalls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: silentLogger(),
      offlineProgress: false,
    });
    expect(host2.tick).toBe(65);
    expect(restoredCalls).toEqual([]);
    expect(host2.server.world.getComponent(1, Charge)).toEqual({ value: 102 });
    expect(host2.server.world.getComponent(2, Charge)).toEqual({ value: 65 });
    expect(host2.server.world.getKind(2)).toBe("spawned");
  });

  it("caps applied offline progress and logs a warning with capped elapsed details", async () => {
    const calls: RecordedOfflineCall[] = [];
    const logs: LogEntry[] = [];
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));

    const host = await WorldHost.create({
      server: { game: makeGame({ calls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(logs),
      offlineProgress: { now: () => SAVED_AT + 100_000, maxOfflineMs: 10_000 },
    });

    expect(host.tick).toBe(205);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.context).toEqual({
      fromTick: 5,
      toTick: 205,
      elapsedTicks: 200,
      elapsedMs: 100_000,
      appliedMs: 10_000,
      tickRate: 20,
    });
    expect(calls[0]!.tickInsideHook).toBe(205);
    expect(offlineLogs(logs)).toEqual([
      {
        level: "warn",
        message: "offline progress capped",
        fields: {
          worldId: WORLD_ID,
          fromTick: 5,
          toTick: 205,
          elapsedTicks: 200,
          elapsedMs: 100_000,
          appliedMs: 10_000,
          maxOfflineMs: 10_000,
        },
      },
    ]);
  });

  it("caps at 24 hours by default", async () => {
    const calls: RecordedOfflineCall[] = [];
    const logs: LogEntry[] = [];
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const thirtyHoursMs = 30 * 60 * 60 * 1000;
    const defaultMaxMs = 24 * 60 * 60 * 1000;

    const host = await WorldHost.create({
      server: { game: makeGame({ calls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(logs),
      offlineProgress: { now: () => SAVED_AT + thirtyHoursMs },
    });

    expect(host.tick).toBe(5 + defaultMaxMs / 50);
    expect(calls[0]!.context).toMatchObject({
      elapsedMs: thirtyHoursMs,
      appliedMs: defaultMaxMs,
      elapsedTicks: defaultMaxMs / 50,
      tickRate: 20,
    });
    expect(offlineLogs(logs)).toEqual([
      {
        level: "warn",
        message: "offline progress capped",
        fields: {
          worldId: WORLD_ID,
          fromTick: 5,
          toTick: 5 + defaultMaxMs / 50,
          elapsedTicks: defaultMaxMs / 50,
          elapsedMs: thirtyHoursMs,
          appliedMs: defaultMaxMs,
          maxOfflineMs: defaultMaxMs,
        },
      },
    ]);
  });

  it("does not advance for sub-tick elapsed time and advances on the exact tick boundary", async () => {
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));

    const subTickCalls: RecordedOfflineCall[] = [];
    const subTickLogs: LogEntry[] = [];
    const subTickHost = await WorldHost.create({
      server: { game: makeGame({ calls: subTickCalls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(subTickLogs),
      offlineProgress: { now: () => SAVED_AT + 49 },
    });
    expect(subTickHost.tick).toBe(5);
    expect(subTickCalls).toEqual([]);
    expect(offlineLogs(subTickLogs)).toEqual([]);

    const boundaryCalls: RecordedOfflineCall[] = [];
    const boundaryHost = await WorldHost.create({
      server: { game: makeGame({ calls: boundaryCalls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: silentLogger(),
      offlineProgress: { now: () => SAVED_AT + 50 },
    });
    expect(boundaryHost.tick).toBe(6);
    expect(boundaryCalls).toHaveLength(1);
    expect(boundaryCalls[0]!.context).toEqual({
      fromTick: 5,
      toTick: 6,
      elapsedTicks: 1,
      elapsedMs: 50,
      appliedMs: 50,
      tickRate: 20,
    });
  });

  it("treats backwards clocks as zero elapsed and handles negative savedAt timestamps", async () => {
    const backwardsStore = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const backwardsCalls: RecordedOfflineCall[] = [];
    const backwardsLogs: LogEntry[] = [];
    const backwardsHost = await WorldHost.create({
      server: { game: makeGame({ calls: backwardsCalls }), worldId: WORLD_ID, tickRate: 20 },
      store: backwardsStore,
      logger: captureLogger(backwardsLogs),
      offlineProgress: { now: () => SAVED_AT - 5_000 },
    });
    expect(backwardsHost.tick).toBe(5);
    expect(backwardsCalls).toEqual([]);
    expect(offlineLogs(backwardsLogs)).toEqual([]);

    const negativeStore = await storeWith(buildSnapshot({ tick: 5, savedAt: -500 }));
    const negativeCalls: RecordedOfflineCall[] = [];
    const negativeHost = await WorldHost.create({
      server: { game: makeGame({ calls: negativeCalls }), worldId: WORLD_ID, tickRate: 20 },
      store: negativeStore,
      logger: silentLogger(),
      offlineProgress: { now: () => 1_500 },
    });
    expect(negativeHost.tick).toBe(45);
    expect(negativeCalls).toHaveLength(1);
    expect(negativeCalls[0]!.context).toEqual({
      fromTick: 5,
      toTick: 45,
      elapsedTicks: 40,
      elapsedMs: 2_000,
      appliedMs: 2_000,
      tickRate: 20,
    });
  });

  it("does not apply offline progress when omitted, false or disabled", async () => {
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const cases: Array<{
      name: string;
      offlineProgress?: WorldHostOptions["offlineProgress"];
    }> = [
      { name: "omitted" },
      { name: "false", offlineProgress: false },
      {
        name: "enabled false",
        offlineProgress: { enabled: false, now: () => SAVED_AT + 10_000_000 },
      },
    ];

    for (const testCase of cases) {
      const calls: RecordedOfflineCall[] = [];
      const logs: LogEntry[] = [];
      const host = await WorldHost.create({
        server: { game: makeGame({ calls }), worldId: WORLD_ID, tickRate: 20 },
        store,
        logger: captureLogger(logs),
        ...(testCase.offlineProgress !== undefined
          ? { offlineProgress: testCase.offlineProgress }
          : {}),
      });
      expect(host.tick, testCase.name).toBe(5);
      expect(calls, testCase.name).toEqual([]);
      expect(offlineLogs(logs), testCase.name).toEqual([]);
    }
  });

  it("still advances the tick when the game has no advanceOffline hook", async () => {
    const logs: LogEntry[] = [];
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const host = await WorldHost.create({
      server: { game: makeGame({ withHook: false }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(logs),
      offlineProgress: { now: () => SAVED_AT + 3_000 },
    });

    expect(host.tick).toBe(65);
    expect(host.server.world.getComponent(1, Charge)).toEqual({ value: 42 });
    expect(offlineLogs(logs)).toEqual([
      {
        level: "info",
        message: "offline progress applied",
        fields: {
          worldId: WORLD_ID,
          fromTick: 5,
          toTick: 65,
          elapsedTicks: 60,
          elapsedMs: 3_000,
          appliedMs: 3_000,
        },
      },
    ]);
  });

  it("propagates hook errors from create and does not save", async () => {
    const error = new Error("offline hook boom");
    const store = new SpyStore(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const logs: LogEntry[] = [];

    await expect(
      WorldHost.create({
        server: {
          game: makeGame({
            onOffline() {
              throw error;
            },
          }),
          worldId: WORLD_ID,
          tickRate: 20,
        },
        store,
        logger: captureLogger(logs),
        offlineProgress: { now: () => SAVED_AT + 3_000 },
      }),
    ).rejects.toBe(error);
    expect(store.saves).toBe(0);
    expect(offlineLogs(logs)).toEqual([]);
  });

  it("does not advance when maxOfflineMs is 0", async () => {
    const calls: RecordedOfflineCall[] = [];
    const logs: LogEntry[] = [];
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const host = await WorldHost.create({
      server: { game: makeGame({ calls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(logs),
      offlineProgress: { maxOfflineMs: 0, now: () => SAVED_AT + 100_000 },
    });

    expect(host.tick).toBe(5);
    expect(calls).toEqual([]);
    expect(offlineLogs(logs)).toEqual([]);
  });

  it("rejects invalid offlineProgress options and non-finite clock values", async () => {
    const store = await storeWith(buildSnapshot({ tick: 5, savedAt: SAVED_AT }));
    const game = makeGame();
    const createWith = (offlineProgress: unknown): Promise<WorldHost> =>
      WorldHost.create({
        server: { game, worldId: WORLD_ID, tickRate: 20 },
        store,
        logger: silentLogger(),
        offlineProgress: offlineProgress as WorldHostOptions["offlineProgress"],
      });

    await expect(createWith({ maxOfflineMs: -1 })).rejects.toThrow(/maxOfflineMs/);
    await expect(createWith({ maxOfflineMs: Number.POSITIVE_INFINITY })).rejects.toThrow(
      /maxOfflineMs/,
    );
    await expect(createWith({ maxOfflineMs: Number.NaN })).rejects.toThrow(/maxOfflineMs/);
    await expect(createWith({ enabled: "yes" })).rejects.toThrow(/enabled/);
    await expect(createWith({ now: "not-a-function" })).rejects.toThrow(/now must be a function/);
    await expect(createWith(true)).rejects.toThrow(/offlineProgress must be false or an object/);
    await expect(createWith(null)).rejects.toThrow(/offlineProgress must be false or an object/);
    await expect(createWith({ enabled: false, maxOfflineMs: -1 })).rejects.toThrow(/maxOfflineMs/);
    await expect(createWith({ now: () => Number.NaN })).rejects.toThrow(
      /offlineProgress\.now\(\) must return a finite number/,
    );
    await expect(createWith({ now: () => Number.POSITIVE_INFINITY })).rejects.toThrow(
      /offlineProgress\.now\(\) must return a finite number/,
    );
  });

  it("does not run offline progress for a fresh world without a snapshot", async () => {
    const calls: RecordedOfflineCall[] = [];
    const logs: LogEntry[] = [];
    const store = new MemoryWorldStore();

    const host = await WorldHost.create({
      server: { game: makeGame({ calls }), worldId: WORLD_ID, tickRate: 20 },
      store,
      logger: captureLogger(logs),
      offlineProgress: {
        now: () => {
          throw new Error("now must not be read without a snapshot");
        },
      },
    });
    expect(host.tick).toBe(0);
    expect(calls).toEqual([]);
    expect(logs).toEqual([]);

    const noStoreHost = await WorldHost.create({
      server: { game: makeGame({ calls }), worldId: WORLD_ID, tickRate: 20 },
      logger: silentLogger(),
      offlineProgress: {
        now: () => {
          throw new Error("now must not be read without a snapshot");
        },
      },
    });
    expect(noStoreHost.tick).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("WorldManager offline progress pass-through", () => {
  it("passes offlineProgress to managed hosts", async () => {
    const enabledCalls: RecordedOfflineCall[] = [];
    const disabledCalls: RecordedOfflineCall[] = [];
    const logs: LogEntry[] = [];
    const enabledStore = await storeWith(
      buildSnapshot({ worldId: "managed-enabled", tick: 5, savedAt: SAVED_AT }),
    );
    const disabledStore = await storeWith(
      buildSnapshot({ worldId: "managed-disabled", tick: 5, savedAt: SAVED_AT }),
    );

    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "managed-enabled",
          server: { game: makeGame({ calls: enabledCalls }), tickRate: 20 },
          store: enabledStore,
          saveOnStop: false,
          offlineProgress: { now: () => SAVED_AT + 3_000 },
        },
        {
          worldId: "managed-disabled",
          server: { game: makeGame({ calls: disabledCalls }), tickRate: 20 },
          store: disabledStore,
          saveOnStop: false,
          offlineProgress: false,
        },
      ],
      logger: captureLogger(logs),
    });

    try {
      const enabledHost = manager.require("managed-enabled");
      expect(enabledHost.tick).toBe(65);
      expect(enabledCalls).toHaveLength(1);
      expect(enabledCalls[0]!.context).toEqual({
        fromTick: 5,
        toTick: 65,
        elapsedTicks: 60,
        elapsedMs: 3_000,
        appliedMs: 3_000,
        tickRate: 20,
      });
      expect(manager.status()[0]!.tick).toBe(65);

      const disabledHost = manager.require("managed-disabled");
      expect(disabledHost.tick).toBe(5);
      expect(disabledCalls).toEqual([]);
      expect(offlineLogs(logs)).toHaveLength(1);
      expect(offlineLogs(logs)[0]!.fields).toMatchObject({ worldId: "managed-enabled" });
    } finally {
      await manager.stop();
    }
  });
});
