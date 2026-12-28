import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { silentLogger } from "../../src/core/logger.js";
import { World, type ComponentEntry } from "../../src/core/world.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  ALL_COMPONENTS,
  BED_RANGE,
  Campfire,
  CAMPFIRE_MAX_FUEL_TICKS,
  Chest,
  CHEST_RANGE,
  CHEST_SLOTS,
  CHEST_TARGET_RANGE,
  cloneSlot,
  countItem,
  createEmptyInventory,
  createSurvivalGame,
  Dead,
  Equipment,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  isBlockedByWalls,
  isPositionWalkable,
  isPositionWalkableAtTime,
  isTileWalkable,
  ITEMS,
  moveWithCollision,
  moveWithEntityCollision,
  Needs,
  PLACE_RANGE,
  PlayerInfo,
  playerSpawnPosition,
  RECIPES,
  SpawnPoint,
  spawnEnemy,
  STRUCTURE_RANGE,
  SURVIVAL_MAP,
  survivalGame,
  tileAtPosition,
  WALL_HALF_EXTENT,
  type InventorySlot,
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

  events(): AnyEvent[] {
    const events: AnyEvent[] = [];
    for (const message of this.messages()) {
      if (message.type === "state" && Array.isArray(message.events)) {
        events.push(...(message.events as AnyEvent[]));
      }
    }
    return events;
  }
}

async function makeHost(
  options: { store?: MemoryWorldStore; worldId?: string } = {},
): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  const store = options.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: survivalGame,
      worldId: options.worldId ?? "survival-building",
      tickRate: 20,
      viewRadius: 100,
      logger: silentLogger(),
    },
    store,
    logger: silentLogger(),
  });
  return { host, store };
}

function join(host: WorldHost, conn: FakeConnection, participantKey: string): number {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey }),
  );
  const welcome = conn.messages().find((message) => message.type === "welcome");
  if (!welcome) throw new Error("no welcome");
  return welcome.entityId as number;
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

async function setupAlice(
  options: { clearWildlife?: boolean; store?: MemoryWorldStore; worldId?: string } = {},
): Promise<{
  host: WorldHost;
  conn: FakeConnection;
  aliceEid: number;
  store: MemoryWorldStore;
}> {
  const { host, store } = await makeHost({
    ...(options.store !== undefined ? { store: options.store } : {}),
    ...(options.worldId !== undefined ? { worldId: options.worldId } : {}),
  });
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  if (options.clearWildlife ?? true) {
    const world = host.server.world;
    for (const eid of [
      ...world.findByKind("boar"),
      ...world.findByKind("wolf"),
      ...world.findByKind("rabbit"),
    ]) {
      world.destroyEntity(eid);
    }
  }
  return { host, conn, aliceEid, store };
}

function command(
  host: WorldHost,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
): AnyEvent[] {
  conn.clear();
  sendCommand(host, conn, name, payload);
  host.step();
  return conn.events();
}

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
}

function notices(events: AnyEvent[]): AnyEvent[] {
  return events.filter((event) => event.name === "notice");
}

function setSlots(host: WorldHost, eid: number, slots: Array<InventorySlot | null>): void {
  host.server.world.setComponent(eid, Inventory, {
    slots: slots.map((slot) => (slot ? cloneSlot(slot) : null)),
  });
}

function chestSlots(length = CHEST_SLOTS): Array<InventorySlot | null> {
  return new Array<InventorySlot | null>(length).fill(null);
}

function createChestAt(
  host: WorldHost,
  x: number,
  y: number,
  options: { space?: string; slots?: Array<InventorySlot | null> } = {},
): number {
  const slots = options.slots
    ? options.slots.map((slot) => (slot ? cloneSlot(slot) : null))
    : chestSlots();
  return host.server.world.createEntity("chest", {
    transform: { x, y, space: options.space ?? "default" },
    components: [[Chest, { slots }]],
  });
}

function createWallAt(
  host: WorldHost,
  x: number,
  y: number,
  space = "default",
): number {
  return host.server.world.createEntity("wall", {
    transform: { x, y, space },
  });
}

function createBedAt(host: WorldHost, x: number, y: number, space = "default"): number {
  return host.server.world.createEntity("bed", {
    transform: { x, y, space },
  });
}

function createCampfireAt(
  host: WorldHost,
  x: number,
  y: number,
  space = "default",
): number {
  return host.server.world.createEntity("campfire", {
    transform: { x, y, space },
    components: [
      [
        Campfire,
        { fuelTicks: 100, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: true },
      ],
    ],
  });
}

function findPlaceSpot(host: WorldHost, playerEid: number): { x: number; y: number } {
  const world = host.server.world;
  const transform = world.getTransform(playerEid)!;
  for (let dy = -3; dy <= 3; dy += 1) {
    for (let dx = -3; dx <= 3; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const x = transform.x + dx;
      const y = transform.y + dy;
      if (Math.hypot(x - transform.x, y - transform.y) > PLACE_RANGE) continue;
      if (!isTileWalkable(SURVIVAL_MAP, Math.floor(x), Math.floor(y))) continue;
      const tooClose = world
        .queryRadius(transform.space, x, y, 0.8)
        .some((eid) => eid !== playerEid);
      if (tooClose) continue;
      return { x, y };
    }
  }
  throw new Error("no free placement spot near player");
}

function findAdjacentPlaceSpots(
  host: WorldHost,
  playerEid: number,
): [{ x: number; y: number }, { x: number; y: number }] {
  const world = host.server.world;
  const player = world.getTransform(playerEid)!;
  const free = (x: number, y: number): boolean => {
    if (!isTileWalkable(SURVIVAL_MAP, Math.floor(x), Math.floor(y))) return false;
    if (Math.hypot(x - player.x, y - player.y) > PLACE_RANGE) return false;
    return !world
      .queryRadius(player.space, x, y, 0.8)
      .some((eid) => eid !== playerEid);
  };
  for (let dy = -3; dy <= 3; dy += 1) {
    for (let dx = -3; dx <= 3; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const x = Math.floor(player.x) + dx + 0.5;
      const y = Math.floor(player.y) + dy + 0.5;
      if (!free(x, y)) continue;
      for (const [ox, oy] of [
        [1, 0],
        [0, 1],
      ] as const) {
        const x2 = x + ox;
        const y2 = y + oy;
        if (Math.hypot(x2 - player.x, y2 - player.y) > PLACE_RANGE) continue;
        if (free(x2, y2)) return [{ x, y }, { x: x2, y: y2 }];
      }
    }
  }
  throw new Error("no free adjacent placement spots near player");
}

function findFloodedPair(): {
  fx: number;
  fy: number;
  dx: number;
  dy: number;
} {
  for (let ty = 2; ty < 62; ty += 1) {
    for (let tx = 2; tx < 62; tx += 1) {
      // Target must be flooded at tick 150 but water-free at low tide.
      if (!isPositionWalkable(SURVIVAL_MAP, tx + 0.5, ty + 0.5, 0.3)) continue;
      if (isPositionWalkableAtTime(SURVIVAL_MAP, tx + 0.5, ty + 0.5, 0.3, 150)) continue;
      const dirs: Array<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [dx, dy] of dirs) {
        const nx = tx + dx;
        const ny = ty + dy;
        if (!isTileWalkable(SURVIVAL_MAP, nx, ny)) continue;
        if (!isPositionWalkableAtTime(SURVIVAL_MAP, nx + 0.5, ny + 0.5, 0.3, 150)) {
          continue;
        }
        if (!isPositionWalkableAtTime(SURVIVAL_MAP, nx + 0.5, ny + 0.5, 0.3, 0)) continue;
        return { fx: tx, fy: ty, dx, dy };
      }
    }
  }
  throw new Error("no flooded sand tile with a safe dry neighbor");
}

function makeBuildingWorld(): {
  world: World;
  createPlayer: (options?: {
    x?: number;
    y?: number;
    deadAtTick?: number;
    spawnPoint?: { x: number; y: number; space: string };
  }) => number;
} {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  survivalGame.onCreate?.(world);
  const createPlayer = (options: {
    x?: number;
    y?: number;
    deadAtTick?: number;
    spawnPoint?: { x: number; y: number; space: string };
  } = {}): number => {
    const components: ComponentEntry[] = [
      [PlayerInfo, { name: "tester" }],
      [Health, { current: 100, max: 100 }],
      [
        Needs,
        { hunger: 70, maxHunger: 100, thirst: 70, maxThirst: 100 },
      ],
      [Inventory, createEmptyInventory()],
      [Equipment, { tool: null, weapon: null }],
      [Intent, { dx: 0, dy: 0 }],
      [
        ActionCooldowns,
        { attackReadyTick: 0, drinkReadyTick: 0, gatherReadyTick: 0, fishReadyTick: 0 },
      ],
    ];
    if (options.deadAtTick !== undefined) {
      components.push([Dead, { respawnAtTick: options.deadAtTick }]);
    }
    if (options.spawnPoint !== undefined) {
      components.push([SpawnPoint, { ...options.spawnPoint }]);
    }
    return world.createEntity("player", {
      transform: { x: options.x ?? 32.5, y: options.y ?? 32.5, space: "default" },
      components,
    });
  };
  return { world, createPlayer };
}

// ---------------------------------------------------------------------------
// Content, crafting and placement
// ---------------------------------------------------------------------------

describe("survival building content and placement", () => {
  it("exports building items, recipes, components and tuning constants", () => {
    expect(ITEMS.chest).toMatchObject({
      label: "箱子",
      stack: 5,
      kind: "placeable",
      placeKind: "chest",
    });
    expect(ITEMS.wall).toMatchObject({
      label: "木墙",
      stack: 10,
      kind: "placeable",
      placeKind: "wall",
    });
    expect(ITEMS.bed).toMatchObject({
      label: "简易床",
      stack: 1,
      kind: "placeable",
      placeKind: "bed",
    });
    const recipe = (id: string) => RECIPES.find((entry) => entry.id === id);
    expect(recipe("chest")).toMatchObject({ label: "箱子", inputs: { wood: 4 } });
    expect(recipe("wall")).toMatchObject({ label: "木墙", inputs: { wood: 2 } });
    expect(recipe("bed")).toMatchObject({
      label: "简易床",
      inputs: { wood: 4, berry: 2 },
    });
    expect(CHEST_SLOTS).toBe(12);
    expect(CHEST_RANGE).toBe(2.0);
    expect(CHEST_TARGET_RANGE).toBe(2.5);
    expect(BED_RANGE).toBe(2.0);
    expect(STRUCTURE_RANGE).toBe(2.0);
    expect(WALL_HALF_EXTENT).toBe(0.45);
    expect(ALL_COMPONENTS.some((component) => component.name === "Chest")).toBe(true);
    expect(ALL_COMPONENTS.some((component) => component.name === "SpawnPoint")).toBe(true);
  });

  it("crafts chest/wall/bed consuming inputs and places proper entities", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 10)!;
    inv = addItem(inv, "berry", 2)!;
    setSlots(host, aliceEid, inv.slots);

    let events = command(host, conn, "craft", { recipeId: "chest" });
    expect(events.some((event) => event.name === "craft")).toBe(true);
    let current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(6);
    expect(countItem(current, "chest")).toBe(1);

    events = command(host, conn, "craft", { recipeId: "wall" });
    expect(events.some((event) => event.name === "craft")).toBe(true);
    current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(4);
    expect(countItem(current, "wall")).toBe(1);

    events = command(host, conn, "craft", { recipeId: "bed" });
    expect(events.some((event) => event.name === "craft")).toBe(true);
    current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(0);
    expect(countItem(current, "berry")).toBe(0);
    expect(countItem(current, "bed")).toBe(1);
    expect(countItem(current, "chest")).toBe(1);
    expect(countItem(current, "wall")).toBe(1);

    const placeOne = (itemId: string): { entityId: number; x: number; y: number } => {
      const slot = world
        .getComponent(aliceEid, Inventory)!
        .slots.findIndex((entry) => entry?.itemId === itemId);
      const spot = findPlaceSpot(host, aliceEid);
      const placedEvents = command(host, conn, "place", {
        slot,
        x: spot.x,
        y: spot.y,
      });
      const placed = placedEvents.find((event) => event.name === "placed");
      expect(placed).toBeDefined();
      expect(placed!.payload).toEqual({
        entityId: placed!.payload.entityId,
        itemId,
        x: spot.x,
        y: spot.y,
      });
      return { entityId: placed!.payload.entityId as number, ...spot };
    };

    const chest = placeOne("chest");
    expect(world.getKind(chest.entityId)).toBe("chest");
    expect(world.getTransform(chest.entityId)).toEqual({
      x: chest.x,
      y: chest.y,
      space: "default",
    });
    expect(world.getOwnerKey(chest.entityId)).toBeUndefined();
    expect(world.getComponent(chest.entityId, Chest)).toEqual({
      slots: new Array(CHEST_SLOTS).fill(null),
    });
    expect(world.getComponent(chest.entityId, Health)).toBeUndefined();

    const wall = placeOne("wall");
    expect(world.getKind(wall.entityId)).toBe("wall");
    expect(world.getTransform(wall.entityId)).toEqual({
      x: wall.x,
      y: wall.y,
      space: "default",
    });
    expect(world.getOwnerKey(wall.entityId)).toBeUndefined();
    expect(world.getComponent(wall.entityId, Chest)).toBeUndefined();
    expect(world.getComponent(wall.entityId, Health)).toBeUndefined();

    const bed = placeOne("bed");
    expect(world.getKind(bed.entityId)).toBe("bed");
    expect(world.getTransform(bed.entityId)).toEqual({
      x: bed.x,
      y: bed.y,
      space: "default",
    });
    expect(world.getOwnerKey(bed.entityId)).toBeUndefined();
    expect(world.getComponent(bed.entityId, Chest)).toBeUndefined();
  });

  it("allows placing adjacent walls at 1.0 distance (overlap threshold 0.8)", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setSlots(host, aliceEid, addItem(createEmptyInventory(), "wall", 2)!.slots);
    const [spotA, spotB] = findAdjacentPlaceSpots(host, aliceEid);

    let events = command(host, conn, "place", { slot: 0, x: spotA.x, y: spotA.y });
    expect(events.some((event) => event.name === "placed")).toBe(true);
    events = command(host, conn, "place", { slot: 0, x: spotB.x, y: spotB.y });
    expect(events.some((event) => event.name === "placed")).toBe(true);
    expect(world.findByKind("wall")).toHaveLength(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wall")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Chests: store / take
// ---------------------------------------------------------------------------

describe("survival chest storage", () => {
  it("stores and takes items with events, notices and metadata preservation", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const chestEid = createChestAt(host, player.x + 0.5, player.y);
    setSlots(host, aliceEid, [
      { itemId: "wood", count: 20 },
      { itemId: "axe", count: 1, durability: 37 },
      { itemId: "berry", count: 2, spoilAtTick: 123 },
      null,
      null,
      null,
      null,
      null,
    ]);

    let events = command(host, conn, "store", { slot: 0 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: chestEid, itemId: "wood", count: 20 },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    let inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toBeNull();
    let chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots).toHaveLength(CHEST_SLOTS);
    expect(chest.slots[0]).toEqual({ itemId: "wood", count: 20 });

    events = command(host, conn, "store", { slot: 1 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: chestEid, itemId: "axe", count: 1 },
    });
    events = command(host, conn, "store", { slot: 2 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: chestEid, itemId: "berry", count: 2 },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots.slice(0, 3)).toEqual([null, null, null]);
    chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[1]).toEqual({ itemId: "axe", count: 1, durability: 37 });
    expect(chest.slots[2]).toEqual({
      itemId: "berry",
      count: 2,
      spoilAtTick: 123,
    });

    // Take back: metadata is preserved, never refreshed.
    events = command(host, conn, "take", { slot: 1 });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: chestEid, itemId: "axe", count: 1 },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "axe", count: 1, durability: 37 });
    chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[1]).toBeNull();

    events = command(host, conn, "take", { slot: 2 });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: chestEid, itemId: "berry", count: 2 },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[1]).toEqual({ itemId: "berry", count: 2, spoilAtTick: 123 });

    events = command(host, conn, "take", { slot: 0 });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: chestEid, itemId: "wood", count: 20 },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "wood")).toBe(20);
    expect(world.getComponent(chestEid, Chest)?.slots.every((slot) => slot === null)).toBe(
      true,
    );

    // Empty and invalid indices warn without mutation/events.
    const beforeInv = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    const beforeChest = JSON.parse(JSON.stringify(world.getComponent(chestEid, Chest)));
    events = command(host, conn, "take", { slot: 5 });
    expect(events.some((event) => event.name === "took")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    events = command(host, conn, "take", { slot: 12 });
    expect(events.some((event) => event.name === "took")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    events = command(host, conn, "take", { slot: -1 });
    expect(events.some((event) => event.name === "took")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    events = command(host, conn, "take", { slot: 1.5 });
    expect(events.some((event) => event.name === "took")).toBe(false);

    // Empty inventory slot store warns without mutation/events.
    events = command(host, conn, "store", { slot: 7 });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    for (const payload of [null, "x", {}, { slot: "0" }, { slot: -1 }, { slot: 8 }]) {
      events = command(host, conn, "store", payload);
      expect(events.some((event) => event.name === "store")).toBe(false);
      expect(events.some((event) => event.name === "stored")).toBe(false);
    }
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeInv);
    expect(world.getComponent(chestEid, Chest)).toEqual(beforeChest);
  });

  it("merges stacks with earliest spoil tick and preserves durable stacks separately", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const chestEid = createChestAt(host, player.x + 0.5, player.y);
    world.setComponent(chestEid, Chest, {
      slots: [
        { itemId: "berry", count: 8, spoilAtTick: 200 },
        { itemId: "axe", count: 1, durability: 10 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 2).fill(null),
      ],
    });
    setSlots(host, aliceEid, [
      { itemId: "berry", count: 2, spoilAtTick: 100 },
      { itemId: "axe", count: 1, durability: 50 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);

    // Store berry stack merges into chest stack keeping earliest spoil tick.
    let events = command(host, conn, "store", { slot: 0 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: chestEid, itemId: "berry", count: 2 },
    });
    let chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[0]).toEqual({
      itemId: "berry",
      count: 10,
      spoilAtTick: 100,
    });

    // Durable stack-1 axe never merges; stored into the next empty chest slot.
    events = command(host, conn, "store", { slot: 1 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: chestEid, itemId: "axe", count: 1 },
    });
    chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[1]).toEqual({ itemId: "axe", count: 1, durability: 10 });
    expect(chest.slots[2]).toEqual({ itemId: "axe", count: 1, durability: 50 });

    // Take merges into an existing player stack with earliest spoil tick.
    setSlots(host, aliceEid, [
      { itemId: "berry", count: 9, spoilAtTick: 300 },
      ...new Array<InventorySlot | null>(7).fill(null),
    ]);
    world.setComponent(chestEid, Chest, {
      slots: [
        { itemId: "berry", count: 3, spoilAtTick: 150 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 1).fill(null),
      ],
    });
    events = command(host, conn, "take", { slot: 0 });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: chestEid, itemId: "berry", count: 3 },
    });
    let inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({
      itemId: "berry",
      count: 10,
      spoilAtTick: 150,
    });
    expect(inv.slots[1]).toEqual({
      itemId: "berry",
      count: 2,
      spoilAtTick: 150,
    });
    chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[0]).toBeNull();

    // Take durable axe into a separate slot (never merges).
    world.setComponent(chestEid, Chest, {
      slots: [
        { itemId: "axe", count: 1, durability: 7 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 1).fill(null),
      ],
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    const withAxe = addItem(inv, "axe", 1, 0)!;
    world.setComponent(aliceEid, Inventory, withAxe);
    events = command(host, conn, "take", { slot: 0 });
    expect(events.some((event) => event.name === "took")).toBe(true);
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({
      itemId: "berry",
      count: 10,
      spoilAtTick: 150,
    });
    expect(
      inv.slots.filter((slot) => slot?.itemId === "axe").map((slot) => slot?.durability),
    ).toEqual([80, 7]);
    expect(world.getComponent(chestEid, Chest)?.slots[0]).toBeNull();
  });

  it("supports partial store/take and rejects full chest/inventory atomically", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const chestEid = createChestAt(host, player.x + 0.5, player.y);
    // Chest has 11 full wood stacks and one with room for 3 (total room 3).
    const fullSlots: Array<InventorySlot | null> = [];
    for (let i = 0; i < 11; i += 1) fullSlots.push({ itemId: "wood", count: 20 });
    fullSlots.push({ itemId: "wood", count: 17 });
    world.setComponent(chestEid, Chest, { slots: fullSlots });
    setSlots(host, aliceEid, [
      { itemId: "wood", count: 10 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);

    let events = command(host, conn, "store", { slot: 0 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: chestEid, itemId: "wood", count: 3 },
    });
    let inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "wood", count: 7 });
    let chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[11]).toEqual({ itemId: "wood", count: 20 });

    // Chest completely full: store fails with 箱子已满, no mutation/event.
    let filled: Array<InventorySlot | null> = [];
    for (let i = 0; i < CHEST_SLOTS; i += 1) filled.push({ itemId: "wood", count: 20 });
    world.setComponent(chestEid, Chest, { slots: filled });
    setSlots(host, aliceEid, [
      { itemId: "stone", count: 5 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    const beforeInv = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    const beforeChest = JSON.parse(JSON.stringify(world.getComponent(chestEid, Chest)));
    events = command(host, conn, "store", { slot: 0 });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "箱子已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeInv);
    expect(world.getComponent(chestEid, Chest)).toEqual(beforeChest);

    // Partial take: only 2 wood fit into player's slot 0 (18/20).
    world.setComponent(chestEid, Chest, {
      slots: [
        { itemId: "wood", count: 20 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 1).fill(null),
      ],
    });
    const playerSlots: Array<InventorySlot | null> = [
      { itemId: "wood", count: 18 },
    ];
    for (let i = 0; i < 7; i += 1) playerSlots.push({ itemId: "berry", count: 10 });
    setSlots(host, aliceEid, playerSlots);
    events = command(host, conn, "take", { slot: 0 });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: chestEid, itemId: "wood", count: 2 },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "wood", count: 20 });
    chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[0]).toEqual({ itemId: "wood", count: 18 });

    // Full inventory: take fails with 背包已满, no mutation/event.
    let fullPlayer = createEmptyInventory();
    for (let i = 0; i < 8; i += 1) fullPlayer = addItem(fullPlayer, "berry", 10)!;
    world.setComponent(aliceEid, Inventory, fullPlayer);
    world.setComponent(chestEid, Chest, {
      slots: [
        { itemId: "wood", count: 5 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 1).fill(null),
      ],
    });
    const beforeFullInv = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    const beforeTakeChest = JSON.parse(JSON.stringify(world.getComponent(chestEid, Chest)));
    events = command(host, conn, "take", { slot: 0 });
    expect(events.some((event) => event.name === "took")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeFullInv);
    expect(world.getComponent(chestEid, Chest)).toEqual(beforeTakeChest);
  });

  it("selects nearest chest or explicit target and enforces ranges/space/wrong kind", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;

    const near1 = createChestAt(host, player.x + 1.0, player.y);
    const near2 = createChestAt(host, player.x + 1.5, player.y);
    const far = createChestAt(host, player.x + 2.2, player.y);
    const otherSpace = createChestAt(host, player.x + 0.5, player.y, { space: "other" });
    const wall = createWallAt(host, player.x + 0.6, player.y + 0.5);
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 5)!;
    inv = addItem(inv, "stone", 5)!;
    setSlots(host, aliceEid, inv.slots);

    // No target: nearest within CHEST_RANGE (2.0) wins, other space ignored.
    let events = command(host, conn, "store", { slot: 0 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: near1, itemId: "wood", count: 5 },
    });
    expect(world.getComponent(near1, Chest)?.slots[0]).toEqual({ itemId: "wood", count: 5 });
    expect(world.getComponent(near2, Chest)?.slots[0]).toBeNull();
    expect(world.getComponent(otherSpace, Chest)?.slots[0]).toBeNull();

    // Take back from near1, then destroy it so near2 becomes nearest.
    events = command(host, conn, "take", { slot: 0 });
    expect(events.some((event) => event.name === "took")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(5);
    world.destroyEntity(near1);
    events = command(host, conn, "store", { slot: 0 });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: near2, itemId: "wood", count: 5 },
    });
    events = command(host, conn, "take", { slot: 0 });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: near2, itemId: "wood", count: 5 },
    });
    world.destroyEntity(near2);

    // Far chest at 2.2 is outside CHEST_RANGE 2.0 but within explicit 2.5.
    events = command(host, conn, "store", { slot: 0 });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(5);

    events = command(host, conn, "store", { slot: 0, target: far });
    expect(events).toContainEqual({
      name: "stored",
      payload: { by: aliceEid, entityId: far, itemId: "wood", count: 5 },
    });
    events = command(host, conn, "take", { slot: 0, target: far });
    expect(events).toContainEqual({
      name: "took",
      payload: { by: aliceEid, entityId: far, itemId: "wood", count: 5 },
    });

    // Wrong-kind target is rejected even though valid chests are nearby.
    events = command(host, conn, "store", { slot: 0, target: wall });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    events = command(host, conn, "store", { slot: 0, target: 999999 });
    expect(events.some((event) => event.name === "stored")).toBe(false);

    // Explicit target in another space is rejected.
    events = command(host, conn, "store", { slot: 0, target: otherSpace });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    expect(world.getComponent(otherSpace, Chest)?.slots[0]).toBeNull();

    // Explicit target beyond CHEST_TARGET_RANGE 2.5 is rejected.
    world.destroyEntity(far);
    const tooFar = createChestAt(host, player.x + 2.6, player.y);
    events = command(host, conn, "store", { slot: 0, target: tooFar });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    expect(world.getComponent(tooFar, Chest)?.slots[0]).toBeNull();
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(5);

    // No chest at all: take/store warn without mutation.
    world.destroyEntity(tooFar);
    events = command(host, conn, "store", { slot: 0 });
    expect(events.some((event) => event.name === "stored")).toBe(false);
    events = command(host, conn, "take", { slot: 0 });
    expect(events.some((event) => event.name === "took")).toBe(false);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Chest spoilage and offline
// ---------------------------------------------------------------------------

describe("survival chest spoilage and offline building state", () => {
  it("spoilSystem converts expired chest items silently on the spoilage tick", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const chestEid = createChestAt(host, player.x + 0.5, player.y, {
      slots: [
        { itemId: "berry", count: 2, spoilAtTick: 10 },
        { itemId: "raw_meat", count: 1, spoilAtTick: 10 },
        { itemId: "cooked_meat", count: 1, spoilAtTick: 15 },
        { itemId: "wood", count: 5 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 4).fill(null),
      ],
    });

    world.setTick(9);
    conn.clear();
    host.step(); // tick 10
    let chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[0]).toEqual({ itemId: "rotten", count: 2 });
    expect(chest.slots[1]).toEqual({ itemId: "rotten", count: 1 });
    expect(chest.slots[2]).toEqual({
      itemId: "cooked_meat",
      count: 1,
      spoilAtTick: 15,
    });
    expect(chest.slots[3]).toEqual({ itemId: "wood", count: 5 });
    expect(notices(conn.events())).toEqual([]);

    world.setTick(14);
    conn.clear();
    host.step(); // tick 15
    chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[2]).toEqual({ itemId: "rotten", count: 1 });
    expect(notices(conn.events())).toEqual([]);
  });

  it("offline evolution spoils chest items, respawns at SpawnPoint and keeps structures", () => {
    const { world, createPlayer } = makeBuildingWorld();
    const living = createPlayer({
      x: 20,
      y: 20,
      spawnPoint: { x: 12, y: 13, space: "default" },
    });
    const dead = createPlayer({
      x: 30,
      y: 30,
      deadAtTick: 150,
      spawnPoint: { x: 15, y: 16, space: "default" },
    });
    const chestEid = world.createEntity("chest", {
      transform: { x: 25, y: 25, space: "default" },
      components: [
        [
          Chest,
          {
            slots: [
              { itemId: "berry", count: 3, spoilAtTick: 150 },
              { itemId: "raw_meat", count: 1, spoilAtTick: 250 },
              { itemId: "wood", count: 4 },
              ...new Array<InventorySlot | null>(CHEST_SLOTS - 3).fill(null),
            ],
          },
        ],
      ],
    });
    const wallEid = world.createEntity("wall", {
      transform: { x: 26, y: 25, space: "default" },
    });
    const bedEid = world.createEntity("bed", {
      transform: { x: 27, y: 25, space: "default" },
    });

    world.setTick(200);
    survivalGame.advanceOffline?.(world, {
      fromTick: 0,
      toTick: 200,
      elapsedTicks: 200,
      elapsedMs: 10_000,
      appliedMs: 10_000,
      tickRate: 20,
    });

    const chest = world.getComponent(chestEid, Chest)!;
    expect(chest.slots[0]).toEqual({ itemId: "rotten", count: 3 });
    expect(chest.slots[1]).toEqual({ itemId: "raw_meat", count: 1, spoilAtTick: 250 });
    expect(chest.slots[2]).toEqual({ itemId: "wood", count: 4 });
    expect(world.hasEntity(wallEid)).toBe(true);
    expect(world.hasEntity(bedEid)).toBe(true);
    expect(world.getTransform(wallEid)).toEqual({ x: 26, y: 25, space: "default" });
    expect(world.getTransform(bedEid)).toEqual({ x: 27, y: 25, space: "default" });
    expect(world.hasComponent(dead, Dead)).toBe(false);
    expect(world.getTransform(dead)).toEqual({ x: 15, y: 16, space: "default" });
    expect(world.getComponent(dead, SpawnPoint)).toEqual({
      x: 15,
      y: 16,
      space: "default",
    });
    expect(world.getTransform(living)).toEqual({ x: 20, y: 20, space: "default" });
    expect(world.getComponent(living, SpawnPoint)).toEqual({
      x: 12,
      y: 13,
      space: "default",
    });
  });

  it("persists chests, walls, beds and SpawnPoint across snapshot save/restore", async () => {
    const store = new MemoryWorldStore();
    const { host: host1, conn: conn1, aliceEid } = await setupAlice({
      store,
      worldId: "building-persist",
    });
    const world1 = host1.server.world;
    const player = world1.getTransform(aliceEid)!;
    const chestEid = createChestAt(host1, player.x + 0.5, player.y);
    const wallEid = createWallAt(host1, player.x + 1.0, player.y);
    const bedEid = createBedAt(host1, player.x + 0.8, player.y + 0.8);
    setSlots(host1, aliceEid, [
      { itemId: "berry", count: 2, spoilAtTick: 900 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    let events = command(host1, conn1, "store", { slot: 0 });
    expect(events.some((event) => event.name === "stored")).toBe(true);
    events = command(host1, conn1, "sethome", {});
    expect(events.some((event) => event.name === "home-set")).toBe(true);
    const savedChest = world1.getComponent(chestEid, Chest);
    const savedSpawn = world1.getComponent(aliceEid, SpawnPoint);
    await host1.saveNow();

    // Fresh game definition instance restores the persisted building state.
    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "building-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world2 = host2.server.world;
    expect(world2.getComponent(chestEid, Chest)).toEqual(savedChest);
    expect(world2.getTransform(wallEid)).toEqual(world1.getTransform(wallEid));
    expect(world2.getTransform(bedEid)).toEqual(world1.getTransform(bedEid));
    expect(world2.getComponent(aliceEid, SpawnPoint)).toEqual(savedSpawn);
    expect(world2.findByKind("chest")).toEqual([chestEid]);
    expect(world2.findByKind("wall")).toEqual([wallEid]);
    expect(world2.findByKind("bed")).toEqual([bedEid]);
  });
});

// ---------------------------------------------------------------------------
// Beds, sethome and respawn
// ---------------------------------------------------------------------------

describe("survival bed and home respawn", () => {
  it("sethome requires a bed within BED_RANGE and sets SpawnPoint + event", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;

    let events = command(host, conn, "sethome", {});
    expect(events.some((event) => event.name === "home-set")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    expect(world.hasComponent(aliceEid, SpawnPoint)).toBe(false);

    const farBed = createBedAt(host, player.x + BED_RANGE + 0.1, player.y);
    events = command(host, conn, "sethome", {});
    expect(events.some((event) => event.name === "home-set")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    expect(world.hasComponent(aliceEid, SpawnPoint)).toBe(false);

    const otherSpaceBed = createBedAt(host, player.x + 0.5, player.y, "other");
    events = command(host, conn, "sethome", {});
    expect(events.some((event) => event.name === "home-set")).toBe(false);
    expect(world.hasComponent(aliceEid, SpawnPoint)).toBe(false);
    void farBed;
    void otherSpaceBed;

    const nearBed = createBedAt(host, player.x + 1.2, player.y + 0.8);
    events = command(host, conn, "sethome", {});
    expect(events).toContainEqual({
      name: "home-set",
      payload: {
        entityId: aliceEid,
        x: player.x + 1.2,
        y: player.y + 0.8,
      },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    const bedTransform = world.getTransform(nearBed)!;
    expect(world.getComponent(aliceEid, SpawnPoint)).toEqual({
      x: bedTransform.x,
      y: bedTransform.y,
      space: "default",
    });

    // Multiple beds: nearest is selected.
    const nearerBed = createBedAt(host, player.x + 0.2, player.y);
    events = command(host, conn, "sethome", {});
    expect(events).toContainEqual({
      name: "home-set",
      payload: {
        entityId: aliceEid,
        x: player.x + 0.2,
        y: player.y,
      },
    });
    expect(world.getComponent(aliceEid, SpawnPoint)).toEqual({
      x: player.x + 0.2,
      y: player.y,
      space: "default",
    });
    void nearBed;
  });

  it("online death respawn uses SpawnPoint and keeps it intact", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const bedX = player.x + 1.4;
    const bedY = player.y - 1.1;
    createBedAt(host, bedX, bedY);
    let events = command(host, conn, "sethome", {});
    expect(events.some((event) => event.name === "home-set")).toBe(true);
    const spawnPoint = world.getComponent(aliceEid, SpawnPoint);
    expect(spawnPoint).toEqual({ x: bedX, y: bedY, space: "default" });

    world.setComponent(aliceEid, Health, { current: 0.05, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    conn.clear();
    host.step(); // dies
    const dead = world.getComponent(aliceEid, Dead);
    expect(dead).toBeDefined();
    expect(world.getComponent(aliceEid, SpawnPoint)).toEqual(spawnPoint);
    const respawnTick = dead!.respawnAtTick;
    step(host, respawnTick - host.tick - 1);
    expect(world.hasComponent(aliceEid, Dead)).toBe(true);
    conn.clear();
    host.step(); // respawn tick
    expect(world.hasComponent(aliceEid, Dead)).toBe(false);
    expect(world.getTransform(aliceEid)).toEqual({
      x: bedX,
      y: bedY,
      space: "default",
    });
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
    expect(world.getComponent(aliceEid, SpawnPoint)).toEqual(spawnPoint);
    expect(conn.events()).toContainEqual({
      name: "player-respawned",
      payload: { entityId: aliceEid },
    });
    // Default spawn ring is not used when a SpawnPoint is present.
    const defaultPos = playerSpawnPosition(SURVIVAL_MAP, 0);
    expect(
      Math.hypot(defaultPos.x - bedX, defaultPos.y - bedY),
    ).toBeGreaterThan(0.5);
  });
});

// ---------------------------------------------------------------------------
// Deconstruct
// ---------------------------------------------------------------------------

describe("survival deconstruct command", () => {
  it("deconstructs nearest structure, emits event/notice and refunds nothing", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;

    let events = command(host, conn, "deconstruct", {});
    expect(events.some((event) => event.name === "deconstructed")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);

    // Out of range structure is ignored.
    const farWall = createWallAt(host, player.x + STRUCTURE_RANGE + 0.1, player.y);
    events = command(host, conn, "deconstruct", {});
    expect(events.some((event) => event.name === "deconstructed")).toBe(false);
    expect(world.hasEntity(farWall)).toBe(true);
    // Other space structure is ignored.
    const otherSpaceWall = createWallAt(host, player.x + 0.5, player.y, "other");
    events = command(host, conn, "deconstruct", {});
    expect(events.some((event) => event.name === "deconstructed")).toBe(false);
    expect(world.hasEntity(otherSpaceWall)).toBe(true);
    world.destroyEntity(farWall);
    world.destroyEntity(otherSpaceWall);

    // Inventory contents must not be refunded or changed by deconstruct.
    setSlots(host, aliceEid, [{ itemId: "wood", count: 3 }, null, null, null, null, null, null, null]);
    const beforeInventory = JSON.parse(
      JSON.stringify(world.getComponent(aliceEid, Inventory)),
    );

    const wall = createWallAt(host, player.x + 1.0, player.y);
    events = command(host, conn, "deconstruct", {});
    expect(events).toContainEqual({
      name: "deconstructed",
      payload: { entityId: wall, by: aliceEid, kind: "wall" },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.hasEntity(wall)).toBe(false);
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeInventory);

    const bed = createBedAt(host, player.x + 1.1, player.y);
    events = command(host, conn, "deconstruct", {});
    expect(events).toContainEqual({
      name: "deconstructed",
      payload: { entityId: bed, by: aliceEid, kind: "bed" },
    });
    expect(world.hasEntity(bed)).toBe(false);
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeInventory);

    const campfire = createCampfireAt(host, player.x + 1.2, player.y);
    events = command(host, conn, "deconstruct", {});
    expect(events).toContainEqual({
      name: "deconstructed",
      payload: { entityId: campfire, by: aliceEid, kind: "campfire" },
    });
    expect(world.hasEntity(campfire)).toBe(false);

    const emptyChest = createChestAt(host, player.x + 1.3, player.y);
    events = command(host, conn, "deconstruct", {});
    expect(events).toContainEqual({
      name: "deconstructed",
      payload: { entityId: emptyChest, by: aliceEid, kind: "chest" },
    });
    expect(world.hasEntity(emptyChest)).toBe(false);
  });

  it("blocks deconstructing non-empty chests with 箱子不是空的", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const chestEid = createChestAt(host, player.x + 1.0, player.y, {
      slots: [
        { itemId: "wood", count: 2 },
        ...new Array<InventorySlot | null>(CHEST_SLOTS - 1).fill(null),
      ],
    });
    const beforeChest = JSON.parse(JSON.stringify(world.getComponent(chestEid, Chest)));
    const events = command(host, conn, "deconstruct", {});
    expect(events.some((event) => event.name === "deconstructed")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "箱子不是空的" },
    });
    expect(world.hasEntity(chestEid)).toBe(true);
    expect(world.getComponent(chestEid, Chest)).toEqual(beforeChest);
  });

  it("picks nearest structure with ascending entity id tie-break", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const fartherWall = createWallAt(host, player.x + 1.6, player.y);
    const nearerBed = createBedAt(host, player.x + 0.8, player.y);
    let events = command(host, conn, "deconstruct", {});
    expect(events).toContainEqual({
      name: "deconstructed",
      payload: { entityId: nearerBed, by: aliceEid, kind: "bed" },
    });
    expect(world.hasEntity(fartherWall)).toBe(true);
    world.destroyEntity(fartherWall);

    // Same distance: lower (earlier-created) entity id wins.
    const wallLow = createWallAt(host, player.x + 1.0, player.y);
    const wallHigh = createWallAt(host, player.x - 1.0, player.y);
    expect(wallLow).toBeLessThan(wallHigh);
    events = command(host, conn, "deconstruct", {});
    expect(events).toContainEqual({
      name: "deconstructed",
      payload: { entityId: wallLow, by: aliceEid, kind: "wall" },
    });
    expect(world.hasEntity(wallLow)).toBe(false);
    expect(world.hasEntity(wallHigh)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Wall collision
// ---------------------------------------------------------------------------

describe("survival wall collision", () => {
  it("isBlockedByWalls checks wall AABB footprints in the same space", async () => {
    const { host } = await setupAlice();
    const world = host.server.world;
    const wall = createWallAt(host, 10, 10);
    createWallAt(host, 20, 20, "other");

    expect(isBlockedByWalls(world, "default", 10.5, 10.5, 0.3)).toBe(true);
    expect(isBlockedByWalls(world, "default", 10 + WALL_HALF_EXTENT + 0.3, 10, 0.3)).toBe(
      true,
    );
    expect(
      isBlockedByWalls(world, "default", 10 + WALL_HALF_EXTENT + 0.3 + 0.01, 10, 0.3),
    ).toBe(false);
    expect(isBlockedByWalls(world, "default", 10, 10, 0.3, wall)).toBe(false);
    expect(isBlockedByWalls(world, "default", 20.5, 20.5, 0.3)).toBe(false);
    expect(isBlockedByWalls(world, "other", 20.5, 20.5, 0.3)).toBe(true);
  });

  it("blocks a player walking into a wall, allows sliding and parallel movement", async () => {
    // Straight into wall: blocked at the wall face.
    {
      const { host, conn, aliceEid } = await setupAlice();
      const world = host.server.world;
      world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
      createWallAt(host, 33.5, 32.5);
      sendCommand(host, conn, "move", { dx: 1, dy: 0 });
      for (let i = 0; i < 12; i += 1) {
        host.step();
        const pos = world.getTransform(aliceEid)!;
        expect(pos.x).toBeLessThan(32.75 + 1e-6);
        expect(pos.x).toBeLessThan(33.5);
      }
      expect(world.getTransform(aliceEid)!.x).toBeCloseTo(32.725, 5);
    }

    // Diagonal into wall slides along Y while X stays blocked.
    {
      const { host, conn, aliceEid } = await setupAlice();
      const world = host.server.world;
      world.updateTransform(aliceEid, { x: 32.74, y: 32.5 });
      createWallAt(host, 33.5, 32.5);
      sendCommand(host, conn, "move", { dx: 1, dy: 1 });
      step(host, 3);
      const pos = world.getTransform(aliceEid)!;
      expect(pos.x).toBeCloseTo(32.74, 5);
      expect(pos.y).toBeGreaterThan(32.5);
    }

    // Parallel movement along the wall is unaffected.
    {
      const { host, conn, aliceEid } = await setupAlice();
      const world = host.server.world;
      world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
      createWallAt(host, 33.5, 32.5);
      sendCommand(host, conn, "move", { dx: 0, dy: 1 });
      step(host, 4);
      const pos = world.getTransform(aliceEid)!;
      expect(pos.x).toBeCloseTo(32.5, 5);
      expect(pos.y).toBeGreaterThan(33.0);
    }
  });

  it("walls in other space do not block; multiple walls block; walls persist", async () => {
    {
      const { host, conn, aliceEid } = await setupAlice();
      const world = host.server.world;
      world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
      createWallAt(host, 33.5, 32.5, "other");
      sendCommand(host, conn, "move", { dx: 1, dy: 0 });
      step(host, 5);
      expect(world.getTransform(aliceEid)!.x).toBeCloseTo(32.5 + 5 * 0.225, 5);
    }

    {
      const { host, conn, aliceEid } = await setupAlice();
      const world = host.server.world;
      world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
      const wall1 = createWallAt(host, 33.5, 32.5);
      const wall2 = createWallAt(host, 34.5, 32.5);
      // No walls case unchanged: compare with pure grid movement.
      const freeWorld = host.server.world;
      expect(
        moveWithEntityCollision(
          freeWorld,
          aliceEid,
          "default",
          SURVIVAL_MAP,
          30.5,
          30.5,
          0.225,
          0,
          0.3,
          0,
        ),
      ).toEqual(moveWithCollision(SURVIVAL_MAP, 30.5, 30.5, 0.225, 0, 0.3, 0));

      sendCommand(host, conn, "move", { dx: 1, dy: 0 });
      step(host, 15);
      const pos = world.getTransform(aliceEid)!;
      expect(pos.x).toBeLessThan(32.75 + 1e-6);
      expect(world.hasEntity(wall1)).toBe(true);
      expect(world.hasEntity(wall2)).toBe(true);
    }
  });

  it("blocks chasing boars and wolves from crossing a wall", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    world.setTick(850); // night so the test wolf is kept
    const worldEid = world.findByKind("world")[0]!;
    world.setComponent(worldEid, HuntCycle, {
      lastNightDay: 1,
      lastDay: 1,
      lastBoarDay: 1,
    });
    world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
    createWallAt(host, 33.5, 32.5);
    const boar = spawnEnemy(world, "boar", 34.5, 32.3, "default");
    const wolf = spawnEnemy(world, "wolf", 34.5, 32.7, "default");
    conn.clear();
    step(host, 25);
    const boarPos = world.getTransform(boar)!;
    const wolfPos = world.getTransform(wolf)!;
    expect(boarPos.x).toBeGreaterThan(33.5);
    expect(wolfPos.x).toBeGreaterThan(33.5);
    expect(world.getComponent(aliceEid, Health)?.current).toBe(100);
    // The boar may hit its wolf threat, but nothing may hit the player across the wall.
    expect(
      conn.events().some((event) => event.name === "hit" && event.payload?.target === aliceEid),
    ).toBe(false);
  });

  it("still applies tide flood collision with wall-aware movement", async () => {
    const pair = findFloodedPair();
    const floodCenter = { x: pair.fx + 0.5, y: pair.fy + 0.5 };
    const dryCenter = { x: pair.fx + pair.dx + 0.5, y: pair.fy + pair.dy + 0.5 };
    const { host, aliceEid } = await setupAlice();
    const world = host.server.world;
    expect(isPositionWalkableAtTime(SURVIVAL_MAP, floodCenter.x, floodCenter.y, 0.3, 150)).toBe(
      false,
    );
    const dx = -pair.dx * 0.225;
    const dy = -pair.dy * 0.225;
    const withEntity = moveWithEntityCollision(
      world,
      aliceEid,
      "default",
      SURVIVAL_MAP,
      dryCenter.x,
      dryCenter.y,
      dx,
      dy,
      0.3,
      150,
    );
    const legacy = moveWithCollision(
      SURVIVAL_MAP,
      dryCenter.x,
      dryCenter.y,
      dx,
      dy,
      0.3,
      150,
    );
    expect(withEntity).toEqual(legacy);
    expect(
      Math.floor(withEntity.x) === pair.fx && Math.floor(withEntity.y) === pair.fy,
    ).toBe(false);
  });
});
