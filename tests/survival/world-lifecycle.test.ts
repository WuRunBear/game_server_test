import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { GameDefinition } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  buildContentPayload,
  buildMapPayload,
  createEmptyInventory,
  createSurvivalGame,
  Dead,
  EnemyBrain,
  Equipment,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  playerSpawnPosition,
  RESOURCE_DEFS,
  ResourceNode,
  spawnCenter,
  SURVIVAL_MAP,
  survivalGame,
  Tide,
  tileAtPosition,
  TILE_FOREST,
  TILE_GRASS,
  TILE_ROCK,
  TILE_SAND,
  tileKeyAtPosition,
  TRADER_NAME,
  Trader,
  WorldClock,
  addItem,
} from "../../games/survival/index.js";

interface AnyMessage {
  type: string;
  [key: string]: any;
}

interface AnyEvent {
  name: string;
  payload?: any;
}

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

  clear(): void {
    this.sent = [];
  }

  messages(): AnyMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as AnyMessage);
  }

  states(): AnyMessage[] {
    return this.messages().filter((message) => message.type === "state");
  }

  events(): AnyEvent[] {
    const events: AnyEvent[] = [];
    for (const state of this.states()) {
      if (Array.isArray(state.events)) events.push(...(state.events as AnyEvent[]));
    }
    return events;
  }

  view(): Map<number, any> {
    const view = new Map<number, any>();
    for (const state of this.states()) {
      if (state.full === true) view.clear();
      for (const [id, entity] of Object.entries(state.upsert as Record<string, any>)) {
        view.set(Number(id), entity);
      }
      for (const id of state.remove as number[]) view.delete(id);
    }
    return view;
  }
}

async function makeHost(
  options: { store?: MemoryWorldStore; worldId?: string; game?: GameDefinition } = {},
): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  const store = options.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: options.game ?? survivalGame,
      worldId: options.worldId ?? "survival-lifecycle",
      tickRate: 20,
      viewRadius: 100,
      logger: silentLogger(),
    },
    store,
    logger: silentLogger(),
  });
  return { host, store };
}

function join(host: WorldHost, conn: FakeConnection, participantKey: string): AnyMessage {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey }),
  );
  const welcome = conn.messages().find((message) => message.type === "welcome");
  if (!welcome) throw new Error("no welcome message");
  return welcome;
}

function sendCommand(
  host: WorldHost,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
): void {
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "command", name, ...(payload !== undefined ? { payload } : {}) }),
  );
}

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
}

function findSlot(host: WorldHost, eid: number, itemId: string): number {
  const inv = host.server.world.getComponent(eid, Inventory);
  if (!inv) throw new Error("no inventory");
  return inv.slots.findIndex((slot) => slot?.itemId === itemId);
}

describe("survival world initialization", () => {
  it("creates the world singleton, deterministic resources and boars", async () => {
    const { host } = await makeHost();
    const world = host.server.world;
    expect(world.tick).toBe(0);

    const worldEntities = world.findByKind("world");
    expect(worldEntities).toHaveLength(1);
    const worldEid = worldEntities[0]!;
    expect(world.getTransform(worldEid)).toBeUndefined();
    expect(world.getOwnerKey(worldEid)).toBeUndefined();
    expect(world.getComponent(worldEid, WorldClock)).toEqual({
      day: 1,
      timeOfDay: 0,
      phase: "day",
    });
    expect(world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 1,
      lastBoarDay: 1,
    });
    expect(world.getComponent(worldEid, Tide)).toEqual({ level: "low", value: 0 });

    const expectedResources: Record<string, { count: number; tiles: number[] }> = {
      tree: { count: 35, tiles: [TILE_FOREST] },
      stone: { count: 12, tiles: [TILE_ROCK] },
      driftwood: { count: 12, tiles: [TILE_SAND] },
      berry_bush: { count: 15, tiles: [TILE_GRASS, TILE_FOREST] },
      iron_rock: { count: 6, tiles: [TILE_ROCK] },
      herb: { count: 10, tiles: [TILE_GRASS] },
    };
    const usedTiles = new Set<string>();
    let resourceTotal = 0;
    for (const [kind, expected] of Object.entries(expectedResources)) {
      const ids = world
        .findByKind(kind)
        .filter((eid) => world.getTransform(eid)?.space === "default");
      expect(ids).toHaveLength(expected.count);
      resourceTotal += ids.length;
      for (const eid of ids) {
        const def = RESOURCE_DEFS[kind as keyof typeof RESOURCE_DEFS];
        expect(world.getComponent(eid, ResourceNode)).toEqual({
          remaining: def.max,
          respawnAtTick: 0,
        });
        expect(world.getOwnerKey(eid)).toBeUndefined();
        const transform = world.getTransform(eid)!;
        expect(transform.space).toBe("default");
        expect(expected.tiles).toContain(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y));
        const key = tileKeyAtPosition(transform.x, transform.y);
        expect(usedTiles.has(key)).toBe(false);
        usedTiles.add(key);
      }
    }
    expect(resourceTotal).toBe(90);
    expect(world.query(ResourceNode)).toHaveLength(137);
    expect(world.findByKind("portal")).toHaveLength(2);
    const traders = world.findByKind("trader");
    expect(traders).toHaveLength(1);
    expect(world.getTransform(traders[0]!)?.space).toBe("default");
    expect(world.getComponent(traders[0]!, Trader)).toEqual({ name: TRADER_NAME });

    const boars = world
      .findByKind("boar")
      .filter((eid) => world.getTransform(eid)?.space === "default");
    expect(boars).toHaveLength(6);
    const spawn = spawnCenter(SURVIVAL_MAP);
    for (const eid of boars) {
      expect(world.getOwnerKey(eid)).toBeUndefined();
      expect(world.getComponent(eid, Health)).toEqual({ current: 40, max: 40 });
      const brain = world.getComponent(eid, EnemyBrain);
      expect(brain).toBeDefined();
      const transform = world.getTransform(eid)!;
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(SURVIVAL_MAP, transform.x, transform.y),
      );
      expect(Math.hypot(transform.x - spawn.x, transform.y - spawn.y)).toBeGreaterThanOrEqual(12);
      expect(brain!.homeX).toBeCloseTo(transform.x, 5);
      expect(brain!.homeY).toBeCloseTo(transform.y, 5);
    }
    expect(world.findByKind("wolf")).toHaveLength(0);
    expect(
      world.findByKind("rabbit").filter((eid) => world.getTransform(eid)?.space === "default"),
    ).toHaveLength(10);
    expect(world.entityCount()).toBe(1 + 2 + 90 + 6 + 10 + 47 + 2 + 4 + 1);
    expect(world.query(PlayerInfo)).toHaveLength(0);
  });

  it("produces identical worlds across independent hosts sharing the game singleton", async () => {
    const { host: hostA } = await makeHost({ worldId: "a" });
    const { host: hostB } = await makeHost({ worldId: "b" });
    const summarize = (host: WorldHost) =>
      host.server.world.entityIds().map((eid) => ({
        id: eid,
        kind: host.server.world.getKind(eid),
        transform: host.server.world.getTransform(eid),
        resource: host.server.world.getComponent(eid, ResourceNode),
        health: host.server.world.getComponent(eid, Health),
      }));
    expect(summarize(hostA)).toEqual(summarize(hostB));
  });
});

describe("survival join lifecycle", () => {
  it("spawns a player with spec components and sends map/content events", async () => {
    const { host } = await makeHost();
    const conn = new FakeConnection("alice-conn");
    const welcome = join(host, conn, "alice");
    expect(welcome.entityId).toEqual(expect.any(Number));
    const aliceEid = welcome.entityId as number;
    expect(welcome.participantKey).toBe("alice");
    expect(welcome.tick).toBe(0);

    const world = host.server.world;
    expect(world.getKind(aliceEid)).toBe("player");
    expect(world.getOwnerKey(aliceEid)).toBe("alice");
    expect(world.getTransform(aliceEid)).toEqual({
      x: playerSpawnPosition(SURVIVAL_MAP, 0).x,
      y: playerSpawnPosition(SURVIVAL_MAP, 0).y,
      space: "default",
    });
    expect(world.getComponent(aliceEid, PlayerInfo)).toEqual({ name: "alice" });
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
    expect(world.getComponent(aliceEid, Needs)).toEqual({
      hunger: 70,
      maxHunger: 100,
      thirst: 70,
      maxThirst: 100,
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    expect(world.getComponent(aliceEid, ActionCooldowns)).toEqual({
      attackReadyTick: 0,
      drinkReadyTick: 0,
      gatherReadyTick: 0,
      portalReadyTick: 0,
      fishReadyTick: 0,
    });
    expect(world.hasComponent(aliceEid, Dead)).toBe(false);

    // Events are attached to the next state sync.
    step(host, 1);
    const state = conn.states().find((message) => message.tick === 1);
    expect(state).toBeDefined();
    expect(state!.full).toBe(true);
    const events = state!.events as AnyEvent[];
    const mapEvent = events.find((event) => event.name === "map");
    const contentEvent = events.find((event) => event.name === "content");
    expect(mapEvent?.payload).toEqual(buildMapPayload());
    expect(contentEvent?.payload).toEqual(buildContentPayload());
  });

  it("spawns multiple participants at different offsets and keeps inventory owner-only", async () => {
    const { host } = await makeHost();
    const connA = new FakeConnection("ca");
    const connB = new FakeConnection("cb");
    const welcomeA = join(host, connA, "alice");
    const welcomeB = join(host, connB, "bob");
    const aliceEid = welcomeA.entityId as number;
    const bobEid = welcomeB.entityId as number;
    expect(aliceEid).not.toBe(bobEid);

    const world = host.server.world;
    const alicePos = world.getTransform(aliceEid)!;
    const bobPos = world.getTransform(bobEid)!;
    expect({ x: bobPos.x, y: bobPos.y }).toEqual(playerSpawnPosition(SURVIVAL_MAP, 1));
    expect(alicePos.x === bobPos.x && alicePos.y === bobPos.y).toBe(false);
    expect(world.getComponent(bobEid, PlayerInfo)).toEqual({ name: "bob" });
    expect(world.query(PlayerInfo)).toHaveLength(2);

    step(host, 1);
    const viewA = connA.view();
    const viewB = connB.view();
    expect(viewA.has(aliceEid)).toBe(true);
    expect(viewA.has(bobEid)).toBe(true);
    expect(viewB.has(aliceEid)).toBe(true);
    expect(viewB.has(bobEid)).toBe(true);

    const aliceSeenByA = viewA.get(aliceEid);
    const bobSeenByA = viewA.get(bobEid);
    const aliceSeenByB = viewB.get(aliceEid);
    const bobSeenByB = viewB.get(bobEid);

    expect(aliceSeenByA.components.Inventory).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    expect(bobSeenByB.components.Inventory).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    expect("Inventory" in bobSeenByA.components).toBe(false);
    expect("Inventory" in aliceSeenByB.components).toBe(false);
    // Public components are visible to both viewers.
    expect(aliceSeenByB.components.PlayerInfo).toEqual({ name: "alice" });
    expect(aliceSeenByB.components.Equipment).toEqual({ tool: null, weapon: null });
    expect(aliceSeenByB.components.Health).toEqual({ current: 100, max: 100 });
    expect(bobSeenByA.components.PlayerInfo).toEqual({ name: "bob" });

    // Each session received map/content only for itself.
    for (const conn of [connA, connB]) {
      const names = conn.states()[0]!.events.map((event: AnyEvent) => event.name);
      expect(names).toContain("map");
      expect(names).toContain("content");
    }
  });

  it("clears intent on leave, keeps the entity, and resumes the same entity on rejoin", async () => {
    const { host } = await makeHost();
    const connA = new FakeConnection("ca");
    const welcomeA = join(host, connA, "alice");
    const aliceEid = welcomeA.entityId as number;
    step(host, 1);

    // Give alice an item to verify resume preserves state.
    const world = host.server.world;
    const withWood = addItem(world.getComponent(aliceEid, Inventory)!, "wood", 3)!;
    world.setComponent(aliceEid, Inventory, withWood);

    sendCommand(host, connA, "move", { dx: 1, dy: 0 });
    step(host, 1);
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 1, dy: 0 });
    const movedX = world.getTransform(aliceEid)!.x;
    expect(movedX).toBeGreaterThan(32.5);

    // Disconnect: onLeave zeroes Intent but keeps the entity and owner.
    host.server.detachConnection(connA);
    expect(world.hasEntity(aliceEid)).toBe(true);
    expect(world.getOwnerKey(aliceEid)).toBe("alice");
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    step(host, 3);
    expect(world.getTransform(aliceEid)!.x).toBe(movedX);

    // Rejoin with the same key: same entity, state preserved, map/content re-sent.
    const connB = new FakeConnection("cb");
    const welcomeB = join(host, connB, "alice");
    expect(welcomeB.entityId).toBe(aliceEid);
    expect(world.query(PlayerInfo)).toHaveLength(1);
    expect(world.getComponent(aliceEid, Inventory)).toEqual(withWood);
    step(host, 1);
    const state = connB.states().find((message) => message.type === "state" && message.full);
    expect(state).toBeDefined();
    const eventNames = state!.events.map((event: AnyEvent) => event.name);
    expect(eventNames).toContain("map");
    expect(eventNames).toContain("content");
    const restoredView = connB.view().get(aliceEid);
    expect(restoredView.components.Inventory).toEqual(withWood);
  });
});

describe("survival snapshot persistence", () => {
  it("saves and restores world, resources, players, equipment and clock without duplicates", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "survival-persist" });
    const conn1 = new FakeConnection("c1");
    const welcome1 = join(host1, conn1, "alice");
    const aliceEid = welcome1.entityId as number;
    step(host1, 1);

    const world1 = host1.server.world;
    const spawnPos = playerSpawnPosition(SURVIVAL_MAP, 0);
    const driftwoodIds = world1.findByKind("driftwood");
    const stoneIds = world1.findByKind("stone");
    expect(driftwoodIds.length).toBeGreaterThanOrEqual(5);
    expect(stoneIds.length).toBeGreaterThanOrEqual(2);

    const gatherNode = (nodeEid: number) => {
      const nodeTransform = world1.getTransform(nodeEid)!;
      world1.updateTransform(aliceEid, { x: nodeTransform.x, y: nodeTransform.y });
      sendCommand(host1, conn1, "gather", {});
      host1.step();
      world1.updateTransform(aliceEid, { x: spawnPos.x, y: spawnPos.y });
    };
    const waitCooldown = () => step(host1, 9);

    // 3 wood from three driftwood nodes, then 3 stone (stone A twice, stone B once).
    gatherNode(driftwoodIds[0]!); // tick 2
    waitCooldown(); // tick 11
    gatherNode(driftwoodIds[1]!); // tick 12
    waitCooldown(); // tick 21
    gatherNode(driftwoodIds[2]!); // tick 22
    waitCooldown(); // tick 31
    gatherNode(stoneIds[0]!); // tick 32
    const stoneAFirstRespawn = world1.getComponent(stoneIds[0]!, ResourceNode)!;
    expect(stoneAFirstRespawn.remaining).toBe(1);
    waitCooldown(); // tick 41
    gatherNode(stoneIds[0]!); // tick 42 -> stone A depleted
    const stoneADepleted = world1.getComponent(stoneIds[0]!, ResourceNode)!;
    expect(stoneADepleted.remaining).toBe(0);
    expect(stoneADepleted.respawnAtTick).toBeGreaterThan(42);
    waitCooldown(); // tick 51
    gatherNode(stoneIds[1]!); // tick 52

    // Craft axe, equip it.
    sendCommand(host1, conn1, "craft", { recipeId: "axe" });
    host1.step(); // tick 53
    let inv = world1.getComponent(aliceEid, Inventory)!;
    expect(inv.slots.filter((slot) => slot?.itemId === "wood").reduce((n, s) => n + (s?.count ?? 0), 0)).toBe(1);
    expect(inv.slots.filter((slot) => slot?.itemId === "stone").reduce((n, s) => n + (s?.count ?? 0), 0)).toBe(2);
    const axeSlot = findSlot(host1, aliceEid, "axe");
    expect(axeSlot).toBeGreaterThanOrEqual(0);
    sendCommand(host1, conn1, "use", { slot: axeSlot });
    host1.step(); // tick 54
    expect(world1.getComponent(aliceEid, Equipment)).toEqual({ tool: "axe", weapon: null });

    // Wait until gather cooldown is ready, gather two more wood, craft campfire.
    step(host1, 6); // tick 60 (gather ready at 62? last gather tick 52 -> ready 62)
    step(host1, 1); // tick 61
    gatherNode(driftwoodIds[3]!); // tick 62
    waitCooldown(); // tick 71
    gatherNode(driftwoodIds[4]!); // tick 72
    sendCommand(host1, conn1, "craft", { recipeId: "campfire" });
    host1.step(); // tick 73
    const campfireSlot = findSlot(host1, aliceEid, "campfire");
    expect(campfireSlot).toBeGreaterThanOrEqual(0);

    // Place campfire on a free walkable tile near spawn.
    const center = spawnCenter(SURVIVAL_MAP);
    let placeX = 0;
    let placeY = 0;
    let foundSpot = false;
    for (let dy = -2; dy <= 2 && !foundSpot; dy += 1) {
      for (let dx = -2; dx <= 2 && !foundSpot; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const x = center.x + dx;
        const y = center.y + dy;
        const tile = tileAtPosition(SURVIVAL_MAP, x, y);
        if (tile === 0) continue;
        if (world1.queryRadius("default", x, y, 0.8).length > 0) continue;
        if (Math.hypot(x - center.x, y - center.y) > 3) continue;
        placeX = x;
        placeY = y;
        foundSpot = true;
      }
    }
    expect(foundSpot).toBe(true);
    sendCommand(host1, conn1, "place", { slot: campfireSlot, x: placeX, y: placeY });
    host1.step(); // tick 74
    const campfires = world1.findByKind("campfire");
    expect(campfires).toHaveLength(1);
    const campfireEid = campfires[0]!;
    expect(world1.getTransform(campfireEid)).toEqual({
      x: placeX,
      y: placeY,
      space: "default",
    });

    // Move so an Intent is present (persist: false, must not restore).
    world1.updateTransform(aliceEid, { x: spawnPos.x, y: spawnPos.y });
    sendCommand(host1, conn1, "move", { dx: 1, dy: 0 });
    host1.step(); // tick 75
    const savedTransform = world1.getTransform(aliceEid)!;
    expect(savedTransform.x).toBeGreaterThan(spawnPos.x);
    expect(world1.getComponent(aliceEid, Intent)).toEqual({ dx: 1, dy: 0 });
    expect(world1.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick).toBeGreaterThan(0);

    const savedTick = host1.tick;
    // Keep health below max so the post-restore regeneration tick is observable
    // regardless of initial wildlife positions.
    world1.setComponent(aliceEid, Health, { current: 80, max: 100 });
    const savedClock = world1.getComponent(world1.findByKind("world")[0]!, WorldClock);
    const savedInventory = world1.getComponent(aliceEid, Inventory);
    const savedEquipment = world1.getComponent(aliceEid, Equipment);
    const savedHealth = world1.getComponent(aliceEid, Health);
    const savedNeeds = world1.getComponent(aliceEid, Needs);
    const savedResourceIds = world1.query(ResourceNode);
    const savedBoarIds = world1.findByKind("boar");
    const savedBoarPositions = savedBoarIds.map((eid) => world1.getTransform(eid));
    expect(savedTick).toBe(75);

    await host1.saveNow();
    const rawSnapshot = await store.load("survival-persist");
    expect(rawSnapshot).not.toBeNull();
    expect("gameState" in rawSnapshot!).toBe(false);

    // Restore into a fresh host using a new definition instance from the factory.
    const { host: host2 } = await makeHost({
      store,
      worldId: "survival-persist",
      game: createSurvivalGame(),
    });
    expect(host2.tick).toBe(savedTick);
    const world2 = host2.server.world;
    expect(world2.findByKind("world")).toHaveLength(1);
    expect(world2.findByKind("world")[0]).toBe(world1.findByKind("world")[0]);
    expect(world2.getComponent(world2.findByKind("world")[0]!, WorldClock)).toEqual(savedClock);
    expect(world2.findByKind("campfire")).toEqual([campfireEid]);
    expect(world2.getTransform(campfireEid)).toEqual(world1.getTransform(campfireEid));

    // Same resources and boars, no duplicates.
    expect(world2.query(ResourceNode)).toEqual(savedResourceIds);
    expect(world2.query(ResourceNode)).toHaveLength(137);
    expect(world2.findByKind("boar")).toEqual(savedBoarIds);
    expect(savedBoarIds.map((eid) => world2.getTransform(eid))).toEqual(savedBoarPositions);
    expect(world2.getComponent(stoneIds[0]!, ResourceNode)).toEqual(stoneADepleted);

    // Player state preserved; transient components not restored.
    expect(world2.getTransform(aliceEid)).toEqual(savedTransform);
    expect(world2.getComponent(aliceEid, Inventory)).toEqual(savedInventory);
    expect(world2.getComponent(aliceEid, Equipment)).toEqual(savedEquipment);
    expect(world2.getComponent(aliceEid, Health)).toEqual(savedHealth);
    expect(world2.getComponent(aliceEid, Needs)).toEqual(savedNeeds);
    expect(world2.getComponent(aliceEid, PlayerInfo)).toEqual({ name: "alice" });
    expect(world2.getComponent(aliceEid, Intent)).toBeUndefined();
    expect(world2.getComponent(aliceEid, ActionCooldowns)).toBeUndefined();
    for (const boarEid of savedBoarIds) {
      expect(world2.getComponent(boarEid, EnemyBrain)).toBeUndefined();
    }

    // Rejoining with the same participant key auto-binds the restored entity.
    const conn2 = new FakeConnection("c2");
    const welcome2 = join(host2, conn2, "alice");
    expect(welcome2.entityId).toBe(aliceEid);
    expect(world2.query(PlayerInfo)).toHaveLength(1);
    expect(world2.query(ResourceNode)).toHaveLength(137);
    expect(world2.findByKind("boar")).toHaveLength(8);

    const savedXAfterMove = savedTransform.x;
    host2.step(); // tick 76
    const restoredState = conn2.states().find((state) => state.full === true);
    expect(restoredState).toBeDefined();
    const restoredEvents = restoredState!.events as AnyEvent[];
    expect(restoredEvents.some((event) => event.name === "map")).toBe(true);
    expect(restoredEvents.some((event) => event.name === "content")).toBe(true);
    const restoredAlice = conn2.view().get(aliceEid);
    expect(restoredAlice.components.Inventory).toEqual(savedInventory);
    // Restored full state includes alice's owner-only inventory with metadata.
    expect(restoredAlice.components.Equipment).toEqual(savedEquipment);
    // One tick of regeneration happened after the restore (health < max, needs > 40).
    expect(restoredAlice.components.Health.current).toBeCloseTo(savedHealth!.current + 0.025, 5);
    // Persisted Intent was not restored: the entity didn't keep drifting.
    expect(world2.getTransform(aliceEid)!.x).toBeCloseTo(savedXAfterMove, 5);
    expect(world2.getComponent(world2.findByKind("world")[0]!, WorldClock)?.timeOfDay).toBeCloseTo(
      76 / 1200,
      8,
    );
    // Restored boars got fresh brains anchored at their restored positions.
    for (let i = 0; i < savedBoarIds.length; i += 1) {
      const boarEid = savedBoarIds[i]!;
      const savedPos = savedBoarPositions[i]!;
      const brain = world2.getComponent(boarEid, EnemyBrain);
      expect(brain).toBeDefined();
      expect(brain!.homeX).toBeCloseTo(savedPos!.x, 5);
      expect(brain!.homeY).toBeCloseTo(savedPos!.y, 5);
    }

    // Continuing gameplay works: move and gather after restore.
    sendCommand(host2, conn2, "move", { dx: 1, dy: 0 });
    host2.step(); // tick 77
    expect(world2.getTransform(aliceEid)!.x).toBeGreaterThan(savedXAfterMove);

    const remainingDriftwood = world2
      .findByKind("driftwood")
      .find((eid) => (world2.getComponent(eid, ResourceNode)?.remaining ?? 0) > 0)!;
    const nodeTransform = world2.getTransform(remainingDriftwood)!;
    world2.updateTransform(aliceEid, { x: nodeTransform.x, y: nodeTransform.y });
    sendCommand(host2, conn2, "gather", {});
    host2.step(); // tick 78
    const afterGather = world2.getComponent(aliceEid, Inventory)!;
    expect(afterGather.slots.some((slot) => slot?.itemId === "wood")).toBe(true);
    expect(world2.query(ResourceNode)).toHaveLength(137);
    expect(world2.findByKind("boar")).toHaveLength(8);
  });

  it("restores Dead state and continues to respawn at the scheduled tick", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "survival-dead" });
    const conn1 = new FakeConnection("c1");
    const welcome = join(host1, conn1, "alice");
    const aliceEid = welcome.entityId as number;
    step(host1, 1); // tick 1

    const world1 = host1.server.world;
    world1.setComponent(aliceEid, Inventory, addItem(createEmptyInventory(), "wood", 2)!);
    sendCommand(host1, conn1, "move", { dx: 0, dy: 1 });
    step(host1, 1); // tick 2: sets intent and moves a bit
    world1.setComponent(aliceEid, Health, { current: 0.05, max: 100 });
    world1.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    step(host1, 1); // tick 3: starvation kills alice
    const dead = world1.getComponent(aliceEid, Dead);
    expect(dead).toEqual({ respawnAtTick: 3 + 60 });
    expect(world1.getComponent(aliceEid, Health)).toEqual({ current: 0, max: 100 });
    expect(world1.getComponent(aliceEid, Inventory)).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    const deathEvents = conn1.events().filter((event) => event.name === "player-died");
    expect(deathEvents).toEqual([{ name: "player-died", payload: { entityId: aliceEid } }]);

    step(host1, 4); // tick 7
    expect(host1.tick).toBe(7);
    await host1.saveNow();

    const { host: host2 } = await makeHost({ store, worldId: "survival-dead" });
    expect(host2.tick).toBe(7);
    const world2 = host2.server.world;
    expect(world2.getComponent(aliceEid, Dead)).toEqual({ respawnAtTick: 63 });
    expect(world2.getComponent(aliceEid, Inventory)).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });

    const conn2 = new FakeConnection("c2");
    const welcome2 = join(host2, conn2, "alice");
    expect(welcome2.entityId).toBe(aliceEid);

    // Advance to one tick before respawn: still dead.
    step(host2, 55); // tick 62
    expect(host2.tick).toBe(62);
    expect(world2.hasComponent(aliceEid, Dead)).toBe(true);
    expect(conn2.events().some((event) => event.name === "player-respawned")).toBe(false);

    // Respawn tick: state reset and event emitted.
    step(host2, 1); // tick 63
    expect(world2.hasComponent(aliceEid, Dead)).toBe(false);
    expect(world2.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
    expect(world2.getComponent(aliceEid, Needs)).toEqual({
      hunger: 70,
      maxHunger: 100,
      thirst: 70,
      maxThirst: 100,
    });
    const respawnPos = playerSpawnPosition(SURVIVAL_MAP, 0);
    expect(world2.getTransform(aliceEid)).toEqual({
      x: respawnPos.x,
      y: respawnPos.y,
      space: "default",
    });
    const respawnEvents = conn2.events().filter((event) => event.name === "player-respawned");
    expect(respawnEvents).toEqual([{ name: "player-respawned", payload: { entityId: aliceEid } }]);
  });
});
