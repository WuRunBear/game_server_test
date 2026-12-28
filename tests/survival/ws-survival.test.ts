import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { silentLogger } from "../../src/core/logger.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import { WorldHost } from "../../src/server/host.js";
import { WsGateway } from "../../src/server/ws-gateway.js";
import {
  buildContentPayload,
  buildMapPayload,
  Intent,
  Inventory,
  ResourceNode,
  spawnCenter,
  SURVIVAL_MAP,
  survivalGame,
} from "../../games/survival/index.js";

interface AnyMessage {
  type: string;
  [key: string]: any;
}

interface AnyEvent {
  name: string;
  payload?: any;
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

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }

  events(): AnyEvent[] {
    const events: AnyEvent[] = [];
    for (const message of this.messages) {
      if (message.type === "state" && Array.isArray(message.events)) {
        events.push(...(message.events as AnyEvent[]));
      }
    }
    return events;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await delay(5);
  }
}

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
  viewRadius?: number;
} = {}): Promise<WorldRig> {
  const store = options.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: survivalGame,
      worldId: options.worldId ?? "survival-e2e",
      tickRate: 20,
      viewRadius: options.viewRadius ?? 16,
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

async function join(
  url: string,
  participantKey: string,
): Promise<{ client: TestClient; welcome: AnyMessage }> {
  const client = await connect(url);
  client.send({ type: "hello", protocol: 2, participantKey });
  const welcome = await waitFor(
    () => client.messages.find((message) => message.type === "welcome"),
    "welcome",
  );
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

describe("survival WebSocket end-to-end", () => {
  it("join, map/content, owner-only inventory, chat, gather/craft, save and resume", async () => {
    const rig = await startRig({ worldId: "survival-e2e", viewRadius: 16 });
    const a = await join(rig.url, "alice");
    const b = await join(rig.url, "bob");
    const aId = a.welcome.entityId as number;
    const bId = b.welcome.entityId as number;
    expect(typeof aId).toBe("number");
    expect(typeof bId).toBe("number");
    expect(aId).not.toBe(bId);

    rig.host.step(); // tick 1
    const firstA = await waitFor(
      () => a.client.messages.find((m) => m.type === "state" && m.tick === 1),
      "A state tick 1",
    );
    const firstB = await waitFor(
      () => b.client.messages.find((m) => m.type === "state" && m.tick === 1),
      "B state tick 1",
    );
    expect(firstA.full).toBe(true);
    expect(firstB.full).toBe(true);

    // map/content events on join.
    for (const first of [firstA, firstB]) {
      const events = first.events as AnyEvent[];
      const mapEvent = events.find((event) => event.name === "map");
      const contentEvent = events.find((event) => event.name === "content");
      expect(mapEvent?.payload).toEqual(buildMapPayload());
      expect(contentEvent?.payload).toEqual(buildContentPayload());
      const mapPayload = mapEvent!.payload;
      expect(mapPayload.space).toBe("default");
      expect(mapPayload.name).toBe("主岛");
      expect(mapPayload.width).toBe(64);
      expect(mapPayload.height).toBe(64);
      expect(mapPayload.tiles).toHaveLength(64 * 64);
      expect(mapPayload.biomes["0"]).toBe("water");
      const contentPayload = contentEvent!.payload;
      expect(contentPayload.items.wood.label).toBe("木头");
      expect(contentPayload.recipes.find((r: any) => r.id === "cooked_meat").station).toBe(
        "campfire",
      );
    }

    // Both players see each other, but inventories are owner-only.
    const initialViewA = viewOf(a.client.messages);
    const initialViewB = viewOf(b.client.messages);
    expect(initialViewA.has(aId)).toBe(true);
    expect(initialViewA.has(bId)).toBe(true);
    expect(initialViewA.get(aId).components.Inventory).toBeDefined();
    expect(initialViewB.get(bId).components.Inventory).toBeDefined();
    expect("Inventory" in initialViewB.get(aId).components).toBe(false);
    expect("Inventory" in initialViewA.get(bId).components).toBe(false);
    expect(initialViewB.get(aId).components.PlayerInfo).toEqual({ name: "alice" });

    // AOI visibility: a far-away entity is not in the initial view.
    const world = rig.host.server.world;
    const center = spawnCenter(SURVIVAL_MAP);
    const farEntity = world
      .entityIds()
      .find((eid) => {
        const transform = world.getTransform(eid);
        if (!transform) return false;
        return Math.hypot(transform.x - center.x, transform.y - center.y) > 16;
      });
    expect(farEntity).toBeDefined();
    expect(initialViewA.has(farEntity!)).toBe(false);

    // Chat: alice -> both clients.
    a.client.send({ type: "command", name: "say", payload: { text: "hello island" } });
    await delay(25);
    rig.host.step(); // tick 2
    const expectedChat = { name: "chat", payload: { from: "alice", text: "hello island" } };
    await waitFor(
      () => a.client.events().find((event) => event.name === "chat" && event.payload?.text === "hello island"),
      "chat for A",
    );
    await waitFor(
      () => b.client.events().find((event) => event.name === "chat" && event.payload?.text === "hello island"),
      "chat for B",
    );
    expect(a.client.events()).toContainEqual(expectedChat);
    expect(b.client.events()).toContainEqual(expectedChat);

    // Gather two driftwood and one stone by teleporting between known nodes.
    const nodeTransform = (eid: number) => world.getTransform(eid)!;
    const driftwoodIds = world
      .findByKind("driftwood")
      .filter((eid) => world.getComponent(eid, ResourceNode)!.remaining > 0);
    const stoneIds = world
      .findByKind("stone")
      .filter((eid) => world.getComponent(eid, ResourceNode)!.remaining > 0);
    expect(driftwoodIds.length).toBeGreaterThanOrEqual(2);
    expect(stoneIds.length).toBeGreaterThanOrEqual(1);

    const gatherAt = async (nodeEid: number) => {
      const nodePos = nodeTransform(nodeEid);
      world.updateTransform(aId, { x: nodePos.x, y: nodePos.y });
      a.client.send({
        type: "command",
        name: "gather",
        payload: { target: nodeEid },
      });
      await delay(25);
      rig.host.step();
      world.updateTransform(aId, { x: center.x, y: center.y });
    };

    await gatherAt(driftwoodIds[0]!); // tick 3
    await waitFor(
      () =>
        a.client
          .events()
          .find(
            (event) =>
              event.name === "gather" &&
              event.payload?.entityId === aId &&
              event.payload?.kind === "driftwood",
          ),
      "first driftwood gather event",
    );
    // Cooldown is 10 ticks: wait 9 ticks so the next gather executes at +10.
    for (let i = 0; i < 9; i += 1) rig.host.step(); // tick 12
    await gatherAt(driftwoodIds[1]!); // tick 13
    for (let i = 0; i < 9; i += 1) rig.host.step(); // tick 22
    await gatherAt(stoneIds[0]!); // tick 23
    await waitFor(
      () =>
        a.client
          .events()
          .find(
            (event) =>
              event.name === "gather" &&
              event.payload?.entityId === aId &&
              event.payload?.kind === "stone",
          ),
      "stone gather event",
    );
    let inv = world.getComponent(aId, Inventory)!;
    expect(inv.slots.filter((slot) => slot?.itemId === "wood").reduce((sum, s) => sum + (s?.count ?? 0), 0)).toBe(2);
    expect(inv.slots.filter((slot) => slot?.itemId === "stone").reduce((sum, s) => sum + (s?.count ?? 0), 0)).toBe(1);

    // Craft an axe and equip it via commands.
    a.client.send({ type: "command", name: "craft", payload: { recipeId: "axe" } });
    await delay(25);
    rig.host.step(); // tick 24
    await waitFor(
      () =>
        a.client
          .events()
          .find(
            (event) => event.name === "craft" && event.payload?.recipeId === "axe",
          ),
      "craft axe event for A",
    );
    await waitFor(
      () =>
        b.client
          .events()
          .find(
            (event) => event.name === "craft" && event.payload?.recipeId === "axe",
          ),
      "craft axe event for B",
    );
    await waitFor(() => {
      const view = viewOf(a.client.messages);
      const entity = view.get(aId);
      const inventory = entity?.components?.Inventory;
      return inventory?.slots?.some((slot: any) => slot?.itemId === "axe")
        ? true
        : undefined;
    }, "axe visible in alice inventory");
    inv = world.getComponent(aId, Inventory)!;
    const axeSlot = inv.slots.findIndex((slot) => slot?.itemId === "axe");
    expect(axeSlot).toBeGreaterThanOrEqual(0);

    a.client.send({ type: "command", name: "use", payload: { slot: axeSlot } });
    await delay(25);
    rig.host.step(); // tick 25
    await waitFor(() => {
      const view = viewOf(a.client.messages);
      return view.get(aId)?.components?.Equipment?.tool === "axe" ? true : undefined;
    }, "equipped axe visible to A");
    await waitFor(() => {
      const view = viewOf(b.client.messages);
      return view.get(aId)?.components?.Equipment?.tool === "axe" ? true : undefined;
    }, "equipped axe visible to B");
    // B still sees public Equipment but never alice's owner-only Inventory.
    const viewBAfterCraft = viewOf(b.client.messages);
    expect(viewBAfterCraft.get(aId).components.Equipment).toEqual({
      tool: "axe",
      weapon: null,
    });
    expect("Inventory" in viewBAfterCraft.get(aId).components).toBe(false);

    // Save and restart host + gateway with the same store.
    const savedTick = rig.host.tick;
    expect(savedTick).toBe(25);
    const savedInv = world.getComponent(aId, Inventory);
    await rig.host.saveNow();
    a.client.close();
    b.client.close();
    await delay(20);
    await shutdownRig(rig);
    rigs.pop();

    const rig2 = await startRig({
      store: rig.store,
      worldId: "survival-e2e",
      viewRadius: 16,
    });
    expect(rig2.host.tick).toBe(savedTick);
    const world2 = rig2.host.server.world;
    expect(world2.query(ResourceNode)).toHaveLength(111);
    expect(world2.findByKind("boar")).toHaveLength(8);

    const a2 = await join(rig2.url, "alice");
    const b2 = await join(rig2.url, "bob");
    expect(a2.welcome.entityId).toBe(aId);
    expect(b2.welcome.entityId).toBe(bId);

    rig2.host.step(); // tick 26
    const fullA2 = await waitFor(
      () =>
        a2.client.messages.find(
          (m) => m.type === "state" && m.full === true && m.tick === savedTick + 1,
        ),
      "restored full state for A",
    );
    const fullB2 = await waitFor(
      () =>
        b2.client.messages.find(
          (m) => m.type === "state" && m.full === true && m.tick === savedTick + 1,
        ),
      "restored full state for B",
    );
    for (const fullState of [fullA2, fullB2]) {
      const eventNames = (fullState.events as AnyEvent[]).map((event) => event.name);
      expect(eventNames).toContain("map");
      expect(eventNames).toContain("content");
    }
    const restoredViewA = viewOf(a2.client.messages);
    const restoredViewB = viewOf(b2.client.messages);
    const restoredAlice = restoredViewA.get(aId);
    expect(restoredAlice.components.Inventory).toEqual(savedInv);
    expect(restoredAlice.components.Equipment).toEqual({ tool: "axe", weapon: null });
    expect(restoredAlice.components.PlayerInfo).toEqual({ name: "alice" });
    expect(restoredAlice.components.Health).toBeDefined();
    expect(restoredAlice.components.Needs).toBeDefined();
    expect("Inventory" in restoredViewB.get(aId).components).toBe(false);
    expect(restoredViewB.get(aId).components.Equipment).toEqual({
      tool: "axe",
      weapon: null,
    });
    expect(restoredViewA.get(bId).components.PlayerInfo).toEqual({ name: "bob" });
    expect(restoredAlice.transform).toEqual(
      expect.objectContaining({ x: center.x, y: center.y, space: "default" }),
    );

    // Continuing ticks evolve: move after restore.
    const beforeMove = world2.getTransform(aId)!;
    a2.client.send({ type: "command", name: "move", payload: { dx: 1, dy: 0 } });
    await delay(25);
    rig2.host.step(); // tick 27
    expect(world2.getTransform(aId)!.x).toBeCloseTo(beforeMove.x + 4.5 * 0.05, 5);
    expect(world2.getComponent(aId, Intent)).toEqual({ dx: 1, dy: 0 });
    await waitFor(() => {
      const view = viewOf(a2.client.messages);
      return view.get(aId)?.transform?.x > beforeMove.x ? true : undefined;
    }, "moved transform visible after restore");
  });
});
