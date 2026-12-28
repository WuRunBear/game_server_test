import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { demoGame, Orb } from "../games/demo/index.js";
import { silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";

interface AnyMessage {
  type: string;
  [key: string]: any;
}

class TestClient {
  readonly ws: WebSocket;
  readonly messages: AnyMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private readonly opened: Promise<void>;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.opened = new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.ws.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString("utf8")) as AnyMessage);
    });
    this.ws.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
  }

  async open(): Promise<void> {
    await this.opened;
  }

  send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  sendRaw(raw: string): void {
    this.ws.send(raw);
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function waitForMessage(
  client: TestClient,
  predicate: (m: AnyMessage) => boolean,
  label: string,
): Promise<AnyMessage> {
  return waitFor(() => client.messages.find(predicate), label);
}

/** Reconstruct a client's entity view by applying full/delta state messages. */
function viewOf(messages: AnyMessage[]): Map<number, any> {
  const view = new Map<number, any>();
  for (const msg of messages) {
    if (msg.type !== "state") continue;
    if (msg.full === true) view.clear();
    for (const [id, entity] of Object.entries(msg.upsert as Record<string, any>)) {
      view.set(Number(id), entity);
    }
    for (const id of msg.remove as number[]) view.delete(id);
  }
  return view;
}

interface WorldRig {
  host: WorldHost;
  gateway: WsGateway;
  store: MemoryWorldStore;
  url: string;
}

const rigs: WorldRig[] = [];
const clients: TestClient[] = [];

async function startRig(options: {
  store?: MemoryWorldStore;
  worldId?: string;
  tickRate?: number;
  viewRadius?: number;
} = {}): Promise<WorldRig> {
  const store = options.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: demoGame,
      worldId: options.worldId ?? "e2e",
      tickRate: options.tickRate ?? 20,
      viewRadius: options.viewRadius ?? 8,
      logger: silentLogger(),
    },
    store,
    logger: silentLogger(),
  });
  const gateway = new WsGateway({
    server: host.server,
    port: 0,
    host: "127.0.0.1",
    logger: silentLogger(),
  });
  const address = await gateway.start();
  const rig: WorldRig = { host, gateway, store, url: `ws://127.0.0.1:${address.port}` };
  rigs.push(rig);
  return rig;
}

async function connect(url: string): Promise<TestClient> {
  const client = new TestClient(url);
  clients.push(client);
  await client.open();
  return client;
}

async function join(url: string, participantKey?: string): Promise<{ client: TestClient; welcome: AnyMessage }> {
  const client = await connect(url);
  client.send({
    type: "hello",
    protocol: 2,
    ...(participantKey !== undefined ? { participantKey } : {}),
  });
  const welcome = await waitForMessage(client, (m) => m.type === "welcome", "welcome");
  return { client, welcome };
}

async function shutdownRig(rig: WorldRig): Promise<void> {
  await rig.gateway.close();
  await rig.host.stop();
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const rig of rigs.splice(0)) {
    await rig.gateway.close();
    await rig.host.stop();
  }
});

describe("WebSocket end-to-end", () => {
  it("two participants join, see each other, move, collect an orb and persist across restart", async () => {
    const rig = await startRig({ worldId: "e2e" });
    const a = await join(rig.url, "alice");
    const b = await join(rig.url, "bob");
    const aId = a.welcome.entityId as number;
    const bId = b.welcome.entityId as number;
    expect(typeof aId).toBe("number");
    expect(typeof bId).toBe("number");
    expect(aId).not.toBe(bId);

    rig.host.step(); // tick 1
    const firstA = await waitForMessage(a.client, (m) => m.type === "state" && m.tick === 1, "A first state");
    const firstB = await waitForMessage(b.client, (m) => m.type === "state" && m.tick === 1, "B first state");
    expect(firstA.full).toBe(true);
    expect(firstB.full).toBe(true);

    const viewA = viewOf([firstA]);
    expect(viewA.has(aId)).toBe(true);
    expect(viewA.has(bId)).toBe(true);
    // Spawned at (-3,0) and (-1,0): only the two close orbs are in radius 8.
    const visibleOrbs = [...viewA.values()].filter((e) => e.kind === "orb");
    expect(visibleOrbs).toHaveLength(2);
    const farOrbIds = rig.host.server.world
      .query(Orb)
      .filter((eid) => {
        const t = rig.host.server.world.getTransform(eid)!;
        return Math.abs(t.x) > 20;
      });
    expect(farOrbIds.length).toBeGreaterThan(0);
    for (const eid of farOrbIds) expect(viewA.has(eid)).toBe(false);

    // Alice moves right; after enough ticks she reaches the orb at (3,0).
    a.client.send({ type: "command", name: "move", payload: { dx: 1, dy: 0 } });
    // Let the WebSocket frame reach the server before stepping the simulation.
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let i = 0; i < 19; i += 1) rig.host.step();
    await waitFor(
      () => {
        const msg = a.client.messages.find(
          (m) =>
            m.type === "state" &&
            Array.isArray(m.events) &&
            (m.events as any[]).some((e) => e.name === "collected" && e.payload?.value === 1),
        );
        return msg;
      },
      "collected event for A",
    );
    // emitAll delivers the event to the other participant too.
    await waitFor(
      () =>
        b.client.messages.find(
          (m) =>
            m.type === "state" &&
            Array.isArray(m.events) &&
            (m.events as any[]).some((e) => e.name === "collected" && e.payload?.entityId === aId),
        ),
      "collected event for B",
    );

    await waitFor(
      () => {
        const view = viewOf(a.client.messages);
        const viewB = viewOf(b.client.messages);
        const entA = view.get(aId);
        const entB = viewB.get(aId);
        return entA?.components?.Score?.value === 1 && entB?.components?.Score?.value === 1
          ? true
          : undefined;
      },
      "score propagated to both clients",
    );
    // The consumed orb is removed from both views; only 1 near orb remains.
    const finalA = viewOf(a.client.messages);
    const finalB = viewOf(b.client.messages);
    expect([...finalA.values()].filter((e) => e.kind === "orb")).toHaveLength(1);
    expect([...finalB.values()].filter((e) => e.kind === "orb")).toHaveLength(1);

    const savedX = rig.host.server.world.getTransform(aId)!.x;
    expect(savedX).toBeGreaterThan(0);
    await rig.host.saveNow();

    // Restart: same store, same world id.
    a.client.close();
    b.client.close();
    await shutdownRig(rig);
    rigs.pop();

    const rig2 = await startRig({ store: rig.store, worldId: "e2e" });
    expect(rig2.host.tick).toBe(20);
    const again = await join(rig2.url, "alice");
    expect(again.welcome.entityId).toBe(aId); // auto-rebound persisted entity
    rig2.host.step();
    const state = await waitForMessage(
      again.client,
      (m) => m.type === "state" && m.tick === 21,
      "restored state",
    );
    expect(state.full).toBe(true);
    const view = viewOf([state]);
    const restoredA = view.get(aId);
    expect(restoredA.components.Score.value).toBe(1);
    expect(restoredA.transform.x).toBeCloseTo(savedX, 5);
    expect(view.has(bId)).toBe(true);
    expect([...view.values()].filter((e) => e.kind === "orb")).toHaveLength(1);
  });

  it("updates interest as the viewer moves: new entity enters, old entities leave", async () => {
    const rig = await startRig({ viewRadius: 8 });
    const a = await join(rig.url, "alice");
    const aId = a.welcome.entityId as number;
    rig.host.step();
    const first = await waitForMessage(a.client, (m) => m.type === "state" && m.tick === 1, "first state");
    const view = viewOf([first]);
    const farOrb = rig.host.server.world
      .query(Orb)
      .find((eid) => rig.host.server.world.getTransform(eid)!.x === 25)!;
    expect(farOrb).toBeDefined();
    expect(view.has(farOrb)).toBe(false);
    const nearOrb = rig.host.server.world
      .query(Orb)
      .find((eid) => rig.host.server.world.getTransform(eid)!.x === 3)!;
    expect(view.has(nearOrb)).toBe(true);

    // Teleport Alice within interest radius of the far orb but outside the
    // demo game's collect radius (1.0), so the orb becomes visible instead of
    // being destroyed in the same tick.
    rig.host.server.world.updateTransform(aId, { x: 19, y: 0 });
    rig.host.step();
    const delta = await waitForMessage(a.client, (m) => m.type === "state" && m.tick === 2, "delta state");
    expect(delta.full).toBeUndefined();
    expect(delta.upsert[String(farOrb)]).toBeDefined();
    expect(delta.remove).toContain(nearOrb);
    const view2 = viewOf([first, delta]);
    expect(view2.has(farOrb)).toBe(true);
    expect(view2.has(nearOrb)).toBe(false);
  });

  it("handles protocol errors, duplicate participant keys and ping/pong", async () => {
    const rig = await startRig();
    const a = await join(rig.url, "alice");

    // ping before hello is allowed too.
    const raw = await connect(rig.url);
    raw.send({ type: "ping", t: 42 });
    const pong = await waitForMessage(raw, (m) => m.type === "pong", "pong");
    expect(pong.t).toBe(42);
    expect(pong.tick).toBe(0);

    // Malformed JSON -> error frame then close.
    raw.sendRaw("not json");
    const err = await waitForMessage(raw, (m) => m.type === "error", "invalid_message error");
    expect(err.code).toBe("invalid_message");
    await waitFor(() => (raw.closed ? true : undefined), "raw client closed");

    // Duplicate online participant key is rejected.
    const dup = await connect(rig.url);
    dup.send({ type: "hello", protocol: 2, participantKey: "alice" });
    const reject = await waitForMessage(dup, (m) => m.type === "reject", "duplicate reject");
    expect(reject.reason).toBe("participant_online");
    await waitFor(() => (dup.closed ? true : undefined), "duplicate client closed");

    // Original session still works and gets pong.
    a.client.send({ type: "ping", t: 7 });
    const pongA = await waitForMessage(a.client, (m) => m.type === "pong" && m.t === 7, "pong A");
    expect(pongA.tick).toBe(0);

    // Wrong protocol version.
    const old = await connect(rig.url);
    old.send({ type: "hello", protocol: 999 });
    const mismatch = await waitForMessage(old, (m) => m.type === "reject", "protocol reject");
    expect(mismatch.reason).toBe("protocol_mismatch");
    await waitFor(() => (old.closed ? true : undefined), "old client closed");
  });

  it("runs the live ticker while connected and flushes a save on stop", async () => {
    const store = new MemoryWorldStore();
    const rig = await startRig({ store, worldId: "live", tickRate: 50, viewRadius: 8 });
    const { client } = await join(rig.url, "runner");
    rig.host.start();
    // First tick always emits a full state; later idle ticks are silent by design.
    await waitForMessage(client, (m) => m.type === "state" && m.tick >= 1, "live state");
    await waitFor(() => (rig.host.tick >= 2 ? true : undefined), "ticker advancing");
    await rig.host.stop(); // default saveOnStop: true
    expect(rig.host.running).toBe(false);
    const saved = await store.load("live");
    expect(saved).not.toBeNull();
    expect(saved!.tick).toBeGreaterThanOrEqual(2);
    await rig.gateway.close();
    rigs.pop();
  });
});
