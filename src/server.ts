import { TICK_MS, type Scenario, type Store } from "./contracts.js";
import type { Control } from "./control.js";
import { listen } from "./transport.js";
import { World } from "./world.js";

const MAX_OFFLINE_TICKS = 24 * 60 * 60 * 1000 / TICK_MS;
const CONTROL_POLL_TICKS = 5;

interface ServerOptions {
  worldId: string;
  store: Store;
  scenario?: Scenario;
  control?: Control;
  host?: string;
  port?: number;
  saveEveryTicks?: number;
  now?: () => number;
}

/** One running world owns its clock and its save. Connections never drive the clock. */
export async function startServer(options: ServerOptions) {
  const release = await options.store.acquire?.();
  try {
    const running = await runWorld(options);
    let closing: Promise<void> | undefined;
    return {
      ...running,
      close: () => closing ??= running.close().finally(release),
    };
  } catch (error) {
    await release?.();
    throw error;
  }
}

async function runWorld({
  worldId, store, scenario, control, host = "127.0.0.1", port = 3000, saveEveryTicks = 100,
  now = Date.now,
}: ServerOptions) {
  if (!Number.isSafeInteger(saveEveryTicks) || saveEveryTicks < 1) {
    throw new Error("saveEveryTicks must be a positive integer");
  }
  const saved = await store.load();
  const world = new World(worldId, saved ?? undefined, scenario);
  let lastSavedAt = saved?.version === 2 ? saved.savedAtMs : undefined;
  if (lastSavedAt !== undefined) {
    const elapsed = Math.max(0, now() - lastSavedAt);
    world.advanceEmpty(Math.min(MAX_OFFLINE_TICKS, Math.floor(elapsed / TICK_MS)));
  }
  const transport = await listen(world, { host, port }, control && { worldId, control });
  let pending: Promise<void> | undefined;

  async function checkpoint(): Promise<void> {
    const record = world.save();
    if (record.version === 2) {
      // A backward clock adjustment must not credit the same downtime twice.
      lastSavedAt = Math.max(lastSavedAt ?? 0, now());
      record.savedAtMs = lastSavedAt;
    }
    await store.save(record);
  }

  const clock = setInterval(() => {
    const tick = world.step();
    if (control && tick % CONTROL_POLL_TICKS === 0) transport.pollControl();
    if (transport.hasSubscribers) transport.publish(world.snapshot());

    // At most one checkpoint in flight. A slow disk must not build up an unbounded queue.
    if (tick % saveEveryTicks === 0 && !pending) {
      pending = checkpoint()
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
      await checkpoint();
    }
  }

  return {
    port: transport.port,
    snapshot: () => world.snapshot(),
    close: shutdown,
  };
}
