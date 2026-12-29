import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { World } from "../src/core/world.js";
import { defineGame, type GameDefinition } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import type { WorldSnapshot, WorldStore } from "../src/persistence/types.js";
import { WorldHost } from "../src/server/host.js";

const Marker = defineComponent<{ tick: number }>("HostPersistenceMarker", { replicated: true });

function makeGame(log: { savedStateCalls: number } = { savedStateCalls: 0 }): GameDefinition {
  return defineGame({
    id: "host-persistence-test",
    components: [Marker],
    systems: [
      (ctx) => {
        const global = ctx.world.query(Marker).find((eid) => ctx.world.getKind(eid) === "global");
        if (global !== undefined) {
          ctx.world.setComponent(global, Marker, { tick: ctx.tick });
        }
      },
    ],
    onCreate(world) {
      world.createEntity("global", { components: [[Marker, { tick: 0 }]] });
    },
    saveState(world: World) {
      log.savedStateCalls += 1;
      return { tick: world.tick };
    },
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingWrite {
  snapshot: WorldSnapshot;
  gate: Deferred<void>;
}

/** WorldStore whose writes settle only when the test resolves/rejects them. */
class DeferredWorldStore implements WorldStore {
  readonly writes: PendingWrite[] = [];

  async load(_worldId: string): Promise<WorldSnapshot | null> {
    return null;
  }

  save(snapshot: WorldSnapshot): Promise<void> {
    const gate = deferred<void>();
    this.writes.push({ snapshot, gate });
    return gate.promise;
  }

  resolve(index: number): void {
    const write = this.writes[index];
    if (!write) throw new Error(`DeferredWorldStore: no pending write at index ${index}`);
    write.gate.resolve();
  }

  reject(index: number, error: unknown): void {
    const write = this.writes[index];
    if (!write) throw new Error(`DeferredWorldStore: no pending write at index ${index}`);
    write.gate.reject(error);
  }
}

async function flushMicrotasks(rounds = 16): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

describe("WorldHost persistence coalescing", () => {
  it("coalesces interval triggers into one follow-up snapshot at the latest tick", async () => {
    const store = new DeferredWorldStore();
    const log = { savedStateCalls: 0 };
    const host = await WorldHost.create({
      server: { game: makeGame(log), worldId: "coalesce", tickRate: 20 },
      store,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger: silentLogger(),
    });

    host.step(); // tick 1 starts auto-save #1
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]!.snapshot.tick).toBe(1);
    expect(log.savedStateCalls).toBe(1);

    host.step(); // tick 2 coalesced behind the pending write
    host.step(); // tick 3 also coalesced; no build and no store.save yet
    expect(host.tick).toBe(3);
    expect(store.writes).toHaveLength(1);
    expect(log.savedStateCalls).toBe(1);
    expect(host.saves).toBe(0);

    store.resolve(0);
    await flushMicrotasks();
    expect(store.writes).toHaveLength(2);
    expect(store.writes[1]!.snapshot.tick).toBe(3);
    expect(store.writes[1]!.snapshot.gameState).toEqual({ tick: 3 });
    expect(store.writes[1]!.snapshot.entities[0]!.components).toEqual({
      HostPersistenceMarker: { tick: 3 },
    });
    expect(log.savedStateCalls).toBe(2);
    expect(host.saves).toBe(1);

    store.resolve(1);
    await flushMicrotasks();
    expect(store.writes).toHaveLength(2);
    expect(host.saves).toBe(2);
  });

  it("logs a failed auto-save and still runs the pending coalesced follow-up", async () => {
    const store = new DeferredWorldStore();
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push(message);
      },
    };
    const host = await WorldHost.create({
      server: { game: makeGame(), worldId: "failure", tickRate: 20 },
      store,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger,
    });

    host.step(); // tick 1 starts auto-save #1
    host.step(); // tick 2 sets the pending coalesced flag
    expect(store.writes).toHaveLength(1);

    store.reject(0, new Error("disk full"));
    await flushMicrotasks();
    expect(errors).toContain("auto-save failed");
    expect(store.writes).toHaveLength(2);
    expect(store.writes[1]!.snapshot.tick).toBe(2);
    expect(host.saves).toBe(0);

    store.resolve(1);
    await flushMicrotasks();
    expect(host.saves).toBe(1);
    expect(store.writes).toHaveLength(2);

    // The failed write released the in-flight slot, so a later interval starts normally.
    host.step(); // tick 3 starts auto-save #3
    expect(store.writes).toHaveLength(3);
    expect(store.writes[2]!.snapshot.tick).toBe(3);
    store.resolve(2);
    await flushMicrotasks();
    expect(host.saves).toBe(2);
  });

  it("coalesces explicit saveNow behind an in-flight auto-save without overlapping writes", async () => {
    const store = new DeferredWorldStore();
    const host = await WorldHost.create({
      server: { game: makeGame(), worldId: "explicit", tickRate: 20 },
      store,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger: silentLogger(),
    });

    host.step(); // tick 1 starts auto-save #0
    expect(store.writes).toHaveLength(1);
    expect(host.getSaveStatus()).toMatchObject({ inFlight: true, pending: false });

    const explicit = host.saveNow(); // coalesced behind the in-flight write
    expect(store.writes).toHaveLength(1);
    expect(host.getSaveStatus()).toMatchObject({ inFlight: true, pending: true });

    host.step(); // tick 2 also coalesched into the same single pending follow-up
    expect(store.writes).toHaveLength(1);

    store.resolve(0);
    await flushMicrotasks();
    expect(store.writes).toHaveLength(2);
    expect(store.writes[1]!.snapshot.tick).toBe(2);
    expect(host.saves).toBe(1);
    expect(host.getSaveStatus()).toMatchObject({ inFlight: true, pending: false });

    store.resolve(1);
    await explicit;
    await flushMicrotasks();
    expect(host.saves).toBe(2);
    expect(store.writes).toHaveLength(2);
    expect(host.getSaveStatus()).toMatchObject({
      inFlight: false,
      pending: false,
      saves: 2,
      lastSaveTick: 2,
    });
    expect(host.getSaveStatus().lastSaveDurationMs).toBeGreaterThanOrEqual(0);
  });

  it("stop() waits for an in-flight auto-save and flushes a final snapshot instead of a coalesced follow-up", async () => {
    const store = new DeferredWorldStore();
    const host = await WorldHost.create({
      server: { game: makeGame(), worldId: "stop-flush", tickRate: 20 },
      store,
      saveIntervalTicks: 1,
      logger: silentLogger(),
    });

    host.step(); // tick 1 starts auto-save #0
    host.step(); // tick 2 sets pending coalesced flag
    let stopped = false;
    const stopPromise = host.stop().then(() => {
      stopped = true;
    });
    await flushMicrotasks();
    expect(stopped).toBe(false);
    expect(store.writes).toHaveLength(1);

    store.resolve(0);
    await flushMicrotasks();
    // Pending follow-up is suppressed; stop() proceeds to the final save.
    expect(store.writes).toHaveLength(2);
    expect(store.writes[1]!.snapshot.tick).toBe(2);
    expect(host.saves).toBe(1);

    store.resolve(1);
    await stopPromise;
    expect(stopped).toBe(true);
    expect(host.saves).toBe(2);
    expect(store.writes).toHaveLength(2);

    // No new auto-save starts after stop(), even if the world is stepped.
    host.step(); // tick 3
    await flushMicrotasks();
    expect(store.writes).toHaveLength(2);
    expect(host.saves).toBe(2);
  });

  it("stop() with saveOnStop=false still waits for an in-flight and pending coalesced save", async () => {
    const store = new DeferredWorldStore();
    const host = await WorldHost.create({
      server: { game: makeGame(), worldId: "stop-pending", tickRate: 20 },
      store,
      saveIntervalTicks: 1,
      saveOnStop: false,
      logger: silentLogger(),
    });

    host.step(); // tick 1 starts auto-save #0
    host.step(); // tick 2 sets pending coalesced flag
    let stopped = false;
    const stopPromise = host.stop().then(() => {
      stopped = true;
    });
    await flushMicrotasks();
    expect(stopped).toBe(false);
    expect(store.writes).toHaveLength(1);

    store.resolve(0);
    await flushMicrotasks();
    // Pending coalesced save runs once during stop; stop waits for it.
    expect(stopped).toBe(false);
    expect(store.writes).toHaveLength(2);
    expect(store.writes[1]!.snapshot.tick).toBe(2);
    expect(host.saves).toBe(1);

    store.resolve(1);
    await stopPromise;
    await flushMicrotasks();
    expect(stopped).toBe(true);
    expect(host.tick).toBe(2);
    expect(host.saves).toBe(2);
    expect(store.writes).toHaveLength(2);

    // No new auto-save starts after stop().
    host.step();
    await flushMicrotasks();
    expect(store.writes).toHaveLength(2);
    expect(host.saves).toBe(2);
  });

  it("auto-saves on the normal interval cadence with a fast store", async () => {
    const store = new MemoryWorldStore();
    const log = { savedStateCalls: 0 };
    const host = await WorldHost.create({
      server: { game: makeGame(log), worldId: "cadence", tickRate: 20 },
      store,
      saveIntervalTicks: 2,
      saveOnStop: false,
      logger: silentLogger(),
    });

    host.step(); // tick 1
    expect(store.has("cadence")).toBe(false);
    host.step(); // tick 2 -> save
    await waitFor(() => host.saves === 1);
    expect(host.saves).toBe(1);
    expect((await store.load("cadence"))!.tick).toBe(2);

    host.step(); // tick 3
    host.step(); // tick 4 -> save
    await waitFor(() => host.saves === 2);
    expect(host.saves).toBe(2);
    const saved = await store.load("cadence");
    expect(saved!.tick).toBe(4);
    expect(saved!.gameState).toEqual({ tick: 4 });
    expect(log.savedStateCalls).toBe(2);

    await host.stop();
    expect(host.saves).toBe(2);
  });
});
