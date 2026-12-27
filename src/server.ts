import { TICK_MS, type Scenario, type Store } from "./contracts.js";
import { listen } from "./transport.js";
import { World } from "./world.js";

interface ServerOptions {
  worldId: string;
  store: Store;
  scenario?: Scenario;
  host?: string;
  port?: number;
  saveEveryTicks?: number;
}

/** One running world owns its clock and its save. Connections never drive the clock. */
export async function startServer({
  worldId, store, scenario, host = "127.0.0.1", port = 3000, saveEveryTicks = 100,
}: ServerOptions) {
  if (!Number.isSafeInteger(saveEveryTicks) || saveEveryTicks < 1) {
    throw new Error("saveEveryTicks must be a positive integer");
  }
  const saved = await store.load();
  const world = new World(worldId, saved ?? undefined, scenario);
  const transport = await listen(world, { host, port });
  let pending: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  const clock = setInterval(() => {
    world.step();
    const snapshot = world.snapshot();
    transport.publish(snapshot);

    // At most one checkpoint in flight. A slow disk must not build up an unbounded queue.
    if (snapshot.tick % saveEveryTicks === 0 && !pending) {
      pending = store.save(world.save())
        .catch((error: unknown) => console.error("Checkpoint failed", error))
        .finally(() => { pending = undefined; });
    }
  }, TICK_MS);

  async function shutdown(): Promise<void> {
    clearInterval(clock);
    try {
      await transport.close();
    } finally {
      await pending;
      await store.save(world.save());
    }
  }

  return {
    port: transport.port,
    snapshot: () => world.snapshot(),
    close: () => closing ??= shutdown(),
  };
}
