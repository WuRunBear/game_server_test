import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  buildContentPayload,
  buildMapPayload,
  Campfire,
  Corpse,
  countItem,
  createEmptyInventory,
  createItemSlot,
  Equipment,
  Health,
  Inventory,
  isPositionWalkable,
  isPositionWalkableAtTime,
  isTileTideFloodedAt,
  isTideFloodableTile,
  isTileWalkable,
  isWalkableAtTime,
  Needs,
  playerSpawnPosition,
  resolveSpaceMap,
  ResourceNode,
  spawnEnemy,
  SURVIVAL_MAP,
  survivalGame,
  TIDE_HIGH_THRESHOLD,
  TIDE_PERIOD_TICKS,
  Tide,
  TILE_FOREST,
  TILE_GRASS,
  TILE_ROCK,
  TILE_SAND,
  TILE_WATER,
  tideAtTick,
  tileAt,
  transferItemsToInventory,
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

let hostCounter = 0;

async function makeHost(): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  hostCounter += 1;
  const store = new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: survivalGame,
      worldId: `survival-tides-items-${hostCounter}`,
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
  options: { clearWildlife?: boolean } = {},
): Promise<{ host: WorldHost; conn: FakeConnection; aliceEid: number }> {
  const { host } = await makeHost();
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  if (options.clearWildlife ?? true) {
    const world = host.server.world;
    for (const eid of [
      ...world.findByKind("boar"),
      ...world.findByKind("wolf"),
      ...world.findByKind("rabbit"),
    ]) {
      if (world.getTransform(eid)?.space === "default") world.destroyEntity(eid);
    }
  }
  return { host, conn, aliceEid };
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

function setInventory(host: WorldHost, eid: number, slots: Array<InventorySlot | null>): void {
  host.server.world.setComponent(eid, Inventory, { slots });
}

function findSlot(host: WorldHost, eid: number, itemId: string): number {
  const inv = host.server.world.getComponent(eid, Inventory);
  if (!inv) throw new Error("no inventory");
  return inv.slots.findIndex((slot) => slot?.itemId === itemId);
}

function findFloodedPair(): {
  fx: number;
  fy: number;
  dx: number;
  dy: number;
} {
  for (let ty = 2; ty < 62; ty += 1) {
    for (let tx = 2; tx < 62; tx += 1) {
      if (!isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 150)) continue;
      if (!isPositionWalkable(SURVIVAL_MAP, tx + 0.5, ty + 0.5, 0.3)) continue;
      const dirs: Array<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [dx, dy] of dirs) {
        const nx = tx + dx;
        const ny = ty + dy;
        const tile = tileAt(SURVIVAL_MAP, nx, ny);
        if (tile === TILE_WATER) continue;
        if (isTideFloodableTile(nx, ny, tile)) continue;
        if (!isPositionWalkableAtTime(SURVIVAL_MAP, nx + 0.5, ny + 0.5, 0.3, 150)) {
          continue;
        }
        return { fx: tx, fy: ty, dx, dy };
      }
    }
  }
  throw new Error("no flooded sand tile with a safe dry neighbor");
}

// ---------------------------------------------------------------------------
// Tides
// ---------------------------------------------------------------------------

describe("survival tides", () => {
  it("defines a deterministic 600-tick cycle with low/high levels and cosine values", () => {
    expect(TIDE_PERIOD_TICKS).toBe(600);
    expect(TIDE_HIGH_THRESHOLD).toBe(0.5);
    expect(tideAtTick(0)).toEqual({ level: "low", value: 0 });
    expect(tideAtTick(150)).toEqual({ level: "high", value: 0.5 });
    expect(tideAtTick(300)).toEqual({ level: "high", value: 1 });
    expect(tideAtTick(450)).toEqual({ level: "high", value: 0.5 });
    expect(tideAtTick(600)).toEqual({ level: "low", value: 0 });
    expect(tideAtTick(749)).toEqual(tideAtTick(149));
    expect(tideAtTick(750)).toEqual({ level: "high", value: 0.5 });

    let low = 0;
    let high = 0;
    for (let tick = 0; tick < TIDE_PERIOD_TICKS; tick += 1) {
      const state = tideAtTick(tick);
      expect(state.value).toBeGreaterThanOrEqual(0);
      expect(state.value).toBeLessThanOrEqual(1);
      expect(state.value).toBe(Math.round(state.value * 1000) / 1000);
      expect(state.level).toBe(state.value >= TIDE_HIGH_THRESHOLD ? "high" : "low");
      if (state.level === "high") high += 1;
      else low += 1;
      expect(tideAtTick(tick + TIDE_PERIOD_TICKS)).toEqual(state);
      expect(tideAtTick(tick + TIDE_PERIOD_TICKS * 3)).toEqual(state);
    }
    expect(high).toBeGreaterThanOrEqual(290);
    expect(low).toBeGreaterThanOrEqual(290);
    expect(high + low).toBe(TIDE_PERIOD_TICKS);
    expect(tideAtTick(Number.NaN)).toEqual({ level: "low", value: 0 });
  });

  it("selects a non-empty deterministic subset of sand tiles as floodable", () => {
    const payloadA = buildMapPayload();
    const payloadB = buildMapPayload();
    expect(payloadA.floodable).toEqual(payloadB.floodable);
    expect(payloadA.floodable.length).toBeGreaterThan(0);
    expect(payloadA.floodable.length).toBeLessThan(
      SURVIVAL_MAP.tiles.filter((tile) => tile === TILE_SAND).length,
    );

    const expected: number[] = [];
    for (let ty = 0; ty < SURVIVAL_MAP.height; ty += 1) {
      for (let tx = 0; tx < SURVIVAL_MAP.width; tx += 1) {
        const tile = tileAt(SURVIVAL_MAP, tx, ty);
        if (isTideFloodableTile(tx, ty, tile)) expected.push(ty * SURVIVAL_MAP.width + tx);
      }
    }
    expect(payloadA.floodable).toEqual(expected);
    expect([...payloadA.floodable].sort((a, b) => a - b)).toEqual(payloadA.floodable);
    expect(new Set(payloadA.floodable).size).toBe(payloadA.floodable.length);

    let nonFloodableSand: { tx: number; ty: number } | null = null;
    for (const index of payloadA.floodable) {
      const tx = index % SURVIVAL_MAP.width;
      const ty = Math.floor(index / SURVIVAL_MAP.width);
      const tile = tileAt(SURVIVAL_MAP, tx, ty);
      expect(tile).toBe(TILE_SAND);
      expect(isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 300)).toBe(true);
      expect(isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 150)).toBe(true);
      expect(isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 0)).toBe(false);
      expect(isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 149)).toBe(false);
      expect(isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 599)).toBe(false);
    }
    for (let ty = 0; ty < SURVIVAL_MAP.height && !nonFloodableSand; ty += 1) {
      for (let tx = 0; tx < SURVIVAL_MAP.width && !nonFloodableSand; tx += 1) {
        const tile = tileAt(SURVIVAL_MAP, tx, ty);
        if (tile === TILE_SAND && !isTideFloodableTile(tx, ty, tile)) {
          nonFloodableSand = { tx, ty };
        }
      }
    }
    expect(nonFloodableSand).not.toBeNull();
    expect(
      isTileTideFloodedAt(
        SURVIVAL_MAP,
        nonFloodableSand!.tx,
        nonFloodableSand!.ty,
        300,
      ),
    ).toBe(false);
    // Non-sand tiles are never floodable/flooded.
    expect(isTideFloodableTile(1, 1, TILE_WATER)).toBe(false);
    expect(isTideFloodableTile(1, 1, TILE_GRASS)).toBe(false);
    expect(isTideFloodableTile(1, 1, TILE_FOREST)).toBe(false);
    expect(isTideFloodableTile(1, 1, TILE_ROCK)).toBe(false);
    expect(isTileTideFloodedAt(SURVIVAL_MAP, 32, 32, 300)).toBe(false);
    expect(isTileWalkable(SURVIVAL_MAP, 32, 32)).toBe(true);

    // The payload array is a fresh copy.
    payloadA.floodable.push(123456);
    expect(buildMapPayload().floodable).not.toContain(123456);
  });

  it("places initial resources, wildlife and player spawns off floodable sand", async () => {
    const { host } = await setupAlice({ clearWildlife: false });
    const world = host.server.world;
    for (const kind of [
      "tree",
      "stone",
      "driftwood",
      "berry_bush",
      "iron_rock",
      "herb",
      "boar",
      "rabbit",
    ]) {
      for (const eid of world.findByKind(kind)) {
        const transform = world.getTransform(eid)!;
        const map = resolveSpaceMap(transform.space);
        const tx = Math.floor(transform.x);
        const ty = Math.floor(transform.y);
        const tile = tileAt(map, tx, ty);
        expect(isTideFloodableTile(tx, ty, tile)).toBe(false);
        expect(isTileTideFloodedAt(map, tx, ty, 300)).toBe(false);
        if (kind === "driftwood") expect(tile).toBe(TILE_SAND);
      }
    }
    expect(
      world
        .findByKind("driftwood")
        .filter((eid) => world.getTransform(eid)?.space === "default"),
    ).toHaveLength(12);

    for (let index = 0; index < 16; index += 1) {
      const pos = playerSpawnPosition(SURVIVAL_MAP, index);
      const tx = Math.floor(pos.x);
      const ty = Math.floor(pos.y);
      const tile = tileAt(SURVIVAL_MAP, tx, ty);
      expect(isTideFloodableTile(tx, ty, tile)).toBe(false);
      expect(isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 300)).toBe(false);
      expect(isWalkableAtTime(SURVIVAL_MAP, pos.x, pos.y, 300, 0.3)).toBe(true);
    }
  });

  it("updates the Tide component and emits tide only when the level changes", async () => {
    const { host, conn } = await setupAlice();
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;
    expect(world.getComponent(worldEid, Tide)).toEqual({ level: "low", value: 0 });

    conn.clear();
    host.step(); // tick 1
    expect(world.getComponent(worldEid, Tide)).toEqual(tideAtTick(1));
    expect(conn.events().some((event) => event.name === "tide")).toBe(false);

    world.setTick(149);
    conn.clear();
    host.step(); // tick 150 -> high
    expect(world.getComponent(worldEid, Tide)).toEqual({ level: "high", value: 0.5 });
    expect(conn.events()).toContainEqual({
      name: "tide",
      payload: { level: "high", value: 0.5 },
    });
    expect(conn.events().filter((event) => event.name === "tide")).toHaveLength(1);

    conn.clear();
    host.step(); // tick 151 -> still high, value updates
    expect(world.getComponent(worldEid, Tide)).toEqual(tideAtTick(151));
    expect(conn.events().some((event) => event.name === "tide")).toBe(false);

    world.setTick(450);
    conn.clear();
    host.step(); // tick 451 -> low
    expect(world.getComponent(worldEid, Tide)).toEqual({ level: "low", value: 0.495 });
    expect(conn.events()).toContainEqual({
      name: "tide",
      payload: { level: "low", value: 0.495 },
    });

    world.setTick(749);
    conn.clear();
    host.step(); // tick 750 -> high
    expect(world.getComponent(worldEid, Tide)).toEqual(tideAtTick(750));
    expect(conn.events()).toContainEqual({
      name: "tide",
      payload: { level: "high", value: 0.5 },
    });
  });

  it("blocks walking into flooded sand at high tide, allows it at low tide and lets trapped entities escape", async () => {
    const pair = findFloodedPair();
    const floodCenter = { x: pair.fx + 0.5, y: pair.fy + 0.5 };
    const dryCenter = { x: pair.fx + pair.dx + 0.5, y: pair.fy + pair.dy + 0.5 };
    expect(isWalkableAtTime(SURVIVAL_MAP, floodCenter.x, floodCenter.y, 150)).toBe(false);
    expect(isWalkableAtTime(SURVIVAL_MAP, floodCenter.x, floodCenter.y, 0)).toBe(true);

    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    // High tide: walking from dry land toward the flooded tile stays out of it.
    world.updateTransform(aliceEid, dryCenter);
    world.setTick(149);
    conn.clear();
    sendCommand(host, conn, "move", { dx: -pair.dx, dy: -pair.dy });
    host.step(); // tick 150, high tide
    for (let i = 0; i < 15; i += 1) {
      host.step();
      const pos = world.getTransform(aliceEid)!;
      expect(isTileTideFloodedAt(SURVIVAL_MAP, Math.floor(pos.x), Math.floor(pos.y), 150)).toBe(
        false,
      );
    }

    // Low tide: the same input crosses into the sand tile.
    world.updateTransform(aliceEid, dryCenter);
    world.setTick(0);
    conn.clear();
    sendCommand(host, conn, "move", { dx: -pair.dx, dy: -pair.dy });
    host.step(); // tick 1, low tide
    let enteredFloodTile = false;
    for (let i = 0; i < 12; i += 1) {
      host.step();
      const pos = world.getTransform(aliceEid)!;
      if (Math.floor(pos.x) === pair.fx && Math.floor(pos.y) === pair.fy) {
        enteredFloodTile = true;
      }
    }
    expect(enteredFloodTile).toBe(true);

    // Heavy escape: tide rises under a player standing on the sand tile.
    world.updateTransform(aliceEid, floodCenter);
    world.setTick(149);
    conn.clear();
    sendCommand(host, conn, "move", { dx: pair.dx, dy: pair.dy });
    host.step(); // tick 150, high tide under the player
    let escapedPos = world.getTransform(aliceEid)!;
    for (let i = 0; i < 25; i += 1) {
      host.step();
      const pos = world.getTransform(aliceEid)!;
      if (isWalkableAtTime(SURVIVAL_MAP, pos.x, pos.y, host.tick, 0.3)) {
        escapedPos = pos;
        break;
      }
    }
    expect(
      Math.abs(Math.floor(escapedPos.x) - (pair.fx + pair.dx)) +
        Math.abs(Math.floor(escapedPos.y) - (pair.fy + pair.dy)),
    ).toBeLessThanOrEqual(3);
    expect(
      isWalkableAtTime(
        SURVIVAL_MAP,
        escapedPos.x,
        escapedPos.y,
        host.tick,
        0.3,
      ),
    ).toBe(true);
    expect(isPositionWalkableAtTime(SURVIVAL_MAP, floodCenter.x, floodCenter.y, 0.3, host.tick)).toBe(
      false,
    );
  });

  it("rejects place and plant on flooded targets at high tide and allows them at low tide", async () => {
    const pair = findFloodedPair();
    const target = { x: pair.fx + 0.5, y: pair.fy + 0.5 };
    const dryCenter = { x: pair.fx + pair.dx + 0.5, y: pair.fy + pair.dy + 0.5 };
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    world.updateTransform(aliceEid, dryCenter);
    let inv = createEmptyInventory();
    inv = addItem(inv, "campfire", 1, 0)!;
    inv = addItem(inv, "berry", 1, 0)!;
    setInventory(host, aliceEid, inv.slots);
    const berrySlot = findSlot(host, aliceEid, "berry");

    world.setTick(299);
    conn.clear();
    sendCommand(host, conn, "place", { slot: 0, x: target.x, y: target.y });
    host.step(); // tick 300 high tide
    expect(conn.events().some((event) => event.name === "placed")).toBe(false);
    expect(notices(conn.events())).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "这里无法放置" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]?.itemId).toBe("campfire");
    expect(world.findByKind("campfire")).toHaveLength(0);

    conn.clear();
    sendCommand(host, conn, "plant", { slot: berrySlot, x: target.x, y: target.y });
    host.step(); // tick 301 high tide
    expect(conn.events().some((event) => event.name === "planted")).toBe(false);
    expect(notices(conn.events())).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "这里无法种植" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(1);
    expect(world.findByKind("crop")).toHaveLength(0);

    // Low tide: both succeed on the same sand tile.
    world.setTick(0);
    conn.clear();
    sendCommand(host, conn, "place", { slot: 0, x: target.x, y: target.y });
    host.step(); // tick 1 low tide
    const placed = conn.events().find((event) => event.name === "placed");
    expect(placed).toBeDefined();
    const campfireEid = placed!.payload.entityId as number;
    expect(world.getTransform(campfireEid)).toEqual({ x: target.x, y: target.y, space: "default" });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();

    world.destroyEntity(campfireEid);
    conn.clear();
    sendCommand(host, conn, "plant", { slot: berrySlot, x: target.x, y: target.y });
    host.step(); // tick 2 low tide
    const planted = conn.events().find((event) => event.name === "planted");
    expect(planted).toBeDefined();
    expect(world.getComponent(aliceEid, Inventory)!.slots[berrySlot]).toBeNull();
    expect(world.findByKind("crop")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Item durability & metadata
// ---------------------------------------------------------------------------

describe("survival item metadata and durability", () => {
  it("creates stacks with durability/spoil metadata and merges earliest spoil ticks", () => {
    const empty = createEmptyInventory();
    expect(createItemSlot("axe", 1, 5)).toEqual({ itemId: "axe", count: 1, durability: 80 });
    expect(createItemSlot("spear", 1, 5)).toEqual({ itemId: "spear", count: 1, durability: 50 });
    expect(createItemSlot("berry", 2, 10)).toEqual({
      itemId: "berry",
      count: 2,
      spoilAtTick: 610,
    });
    expect(createItemSlot("raw_meat", 1, 10)).toEqual({
      itemId: "raw_meat",
      count: 1,
      spoilAtTick: 610,
    });
    expect(createItemSlot("cooked_meat", 1, 10)).toEqual({
      itemId: "cooked_meat",
      count: 1,
      spoilAtTick: 1210,
    });
    expect(createItemSlot("wood", 3, 10)).toEqual({ itemId: "wood", count: 3 });

    const axe = addItem(empty, "axe", 1, 7)!;
    expect(axe.slots[0]).toEqual({ itemId: "axe", count: 1, durability: 80 });
    const spear = addItem(empty, "spear", 1, 7)!;
    expect(spear.slots[0]).toEqual({ itemId: "spear", count: 1, durability: 50 });
    const berry = addItem(empty, "berry", 2, 10)!;
    expect(berry.slots[0]).toEqual({ itemId: "berry", count: 2, spoilAtTick: 610 });
    const meat = addItem(empty, "raw_meat", 1, 10)!;
    expect(meat.slots[0]).toEqual({ itemId: "raw_meat", count: 1, spoilAtTick: 610 });
    const cooked = addItem(empty, "cooked_meat", 1, 10)!;
    expect(cooked.slots[0]).toEqual({ itemId: "cooked_meat", count: 1, spoilAtTick: 1210 });

    // Stacking merges the earliest spoil tick in either direction.
    let merged = addItem(empty, "berry", 3, 100)!;
    expect(merged.slots[0]).toEqual({ itemId: "berry", count: 3, spoilAtTick: 700 });
    merged = addItem(merged, "berry", 4, 500)!;
    expect(merged.slots[0]).toEqual({ itemId: "berry", count: 7, spoilAtTick: 700 });
    merged = addItem(merged, "berry", 2, 50)!;
    expect(merged.slots[0]).toEqual({ itemId: "berry", count: 9, spoilAtTick: 650 });
    // Legacy slot without metadata gets metadata when a fresh stack merges in.
    merged = addItem(merged, "berry", 1, 80)!;
    expect(merged.slots[0]).toEqual({ itemId: "berry", count: 10, spoilAtTick: 650 });
    // Overflow into a new slot uses the new creation tick.
    merged = addItem(merged, "berry", 1, 80)!;
    expect(merged.slots[1]).toEqual({ itemId: "berry", count: 1, spoilAtTick: 680 });

    const legacy = addItem(
      { slots: [{ itemId: "berry", count: 5 }, null, null, null, null, null, null, null] },
      "berry",
      1,
      40,
    )!;
    expect(legacy.slots[0]).toEqual({ itemId: "berry", count: 6, spoilAtTick: 640 });

    const payload = buildContentPayload();
    expect(payload.items.axe?.maxDurability).toBe(80);
    expect(payload.items.spear?.maxDurability).toBe(50);
    expect(payload.items.berry?.spoilTicks).toBe(600);
    expect(payload.items.berry?.spoilInto).toBe("rotten");
    expect(payload.items.cooked_meat?.spoilTicks).toBe(1200);
    expect(payload.items.rotten).toMatchObject({
      label: "腐肉",
      stack: 10,
      kind: "food",
      hunger: 4,
      health: -10,
    });
  });

  it("gather/craft/drop additions set metadata using the current tick", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    // Gather berry bush at tick 1 -> spoilAtTick 601.
    const bush = world.findByKind("berry_bush")[0]!;
    const bushTransform = world.getTransform(bush)!;
    world.updateTransform(aliceEid, { x: bushTransform.x, y: bushTransform.y });
    let events = command(host, conn, "gather", {}); // tick 1
    expect(events.some((event) => event.name === "gather")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "berry",
      count: 1,
      spoilAtTick: 601,
    });

    // Craft axe at a later tick -> durability 80.
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 2, 0)!;
    inv = addItem(inv, "stone", 1, 0)!;
    setInventory(host, aliceEid, inv.slots);
    events = command(host, conn, "craft", { recipeId: "axe" }); // tick 2
    expect(events.some((event) => event.name === "craft")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots.some(
      (slot) => slot?.itemId === "axe" && slot.durability === 80,
    )).toBe(true);

    // Cooked meat crafted at tick 3 -> spoilAtTick 1203.
    const playerPos = world.getTransform(aliceEid)!;
    world.createEntity("campfire", {
      transform: { x: playerPos.x + 1.2, y: playerPos.y, space: "default" },
      components: [[Campfire, { fuelTicks: 100, maxFuelTicks: 100, lit: true }]],
    });
    inv = createEmptyInventory();
    inv = addItem(inv, "raw_meat", 1, 0)!;
    setInventory(host, aliceEid, inv.slots);
    events = command(host, conn, "craft", { recipeId: "cooked_meat" }); // tick 3
    expect(events.some((event) => event.name === "craft")).toBe(true);
    const cooked = world
      .getComponent(aliceEid, Inventory)!
      .slots.find((slot) => slot?.itemId === "cooked_meat");
    expect(cooked).toEqual({ itemId: "cooked_meat", count: 1, spoilAtTick: 1203 });

    // Killing a rabbit drops raw_meat with spoilAtTick = tick + 600.
    const rabbit = spawnEnemy(world, "rabbit", playerPos.x + 1.5, playerPos.y);
    world.setComponent(rabbit, Health, { current: 3, max: 10 });
    events = command(host, conn, "attack", {}); // tick 4
    expect(events.some((event) => event.name === "defeated")).toBe(true);
    const raw = world
      .getComponent(aliceEid, Inventory)!
      .slots.find((slot) => slot?.itemId === "raw_meat" && slot.spoilAtTick === 604);
    expect(raw).toEqual({ itemId: "raw_meat", count: 1, spoilAtTick: 604 });
  });

  it("wears and breaks an axe on tree gathers, initializes legacy durability, and ignores other resources", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    // Legacy axe without durability: gathering driftwood does not wear or
    // initialize durability; gathering a tree initializes to 80 then wears to 79.
    let inv = createEmptyInventory();
    inv.slots[0] = { itemId: "axe", count: 1 };
    setInventory(host, aliceEid, inv.slots);
    let events = command(host, conn, "use", { slot: 0 }); // tick 1
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "axe", weapon: null });

    const driftwood = world.findByKind("driftwood")[0]!;
    const driftTransform = world.getTransform(driftwood)!;
    world.updateTransform(aliceEid, { x: driftTransform.x, y: driftTransform.y });
    events = command(host, conn, "gather", {}); // tick 2
    expect(events.some((event) => event.name === "gather")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "axe",
      count: 1,
    });

    const tree = world.findByKind("tree")[0]!;
    const treeTransform = world.getTransform(tree)!;
    const ready = world.getComponent(aliceEid, ActionCooldowns)!.gatherReadyTick;
    step(host, ready - host.tick - 1);
    world.updateTransform(aliceEid, { x: treeTransform.x, y: treeTransform.y });
    conn.clear();
    sendCommand(host, conn, "gather", { target: tree }); // tick 12 (ready)
    host.step();
    expect(conn.events().some((event) => event.name === "gather")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "axe",
      count: 1,
      durability: 79,
    });
    expect(world.getComponent(tree, ResourceNode)?.remaining).toBe(2);

    // Set durability to 1, wait out cooldown, gather another tree: breaks after yield.
    const treeSlot = 0;
    world.setComponent(aliceEid, Inventory, {
      slots: [
        { itemId: "axe", count: 1, durability: 1 },
        { itemId: "wood", count: 1 },
        null,
        null,
        null,
        null,
        null,
        null,
      ],
    });
    const ready2 = world.getComponent(aliceEid, ActionCooldowns)!.gatherReadyTick;
    step(host, ready2 - host.tick - 1);
    conn.clear();
    sendCommand(host, conn, "gather", { target: tree });
    host.step();
    const breakEvents = conn.events();
    expect(breakEvents).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "tree", itemId: "wood", count: 1 },
    });
    expect(breakEvents).toContainEqual({
      name: "item-broken",
      payload: { entityId: aliceEid, itemId: "axe", slot: treeSlot },
    });
    expect(
      notices(breakEvents).some(
        (event) => event.payload?.level === "warn" && String(event.payload?.message).includes("斧头"),
      ),
    ).toBe(true);
    const afterBreak = world.getComponent(aliceEid, Inventory)!;
    expect(afterBreak.slots[0]).toBeNull();
    expect(countItem(afterBreak, "wood")).toBe(2);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });
    expect(world.getComponent(tree, ResourceNode)?.remaining).toBe(1);
  });

  it("wears and breaks a spear on attacks (damage still applied) and ignores unarmed hits", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    const boar = spawnEnemy(world, "boar", playerPos.x + 1.5, playerPos.y);
    // Give the boar survivable health for two hits.
    world.setComponent(boar, Health, { current: 100, max: 100 });
    const spot = { x: playerPos.x + 1.5, y: playerPos.y };

    setInventory(host, aliceEid, [
      { itemId: "spear", count: 1, durability: 2 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    command(host, conn, "use", { slot: 0 }); // tick 1
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: "spear" });

    world.updateTransform(boar, spot);
    let events = command(host, conn, "attack", {}); // tick 2
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: boar, damage: 12 },
    });
    expect(world.getComponent(boar, Health)?.current).toBe(88);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "spear",
      count: 1,
      durability: 1,
    });
    expect(events.some((event) => event.name === "item-broken")).toBe(false);

    // Cooldown ready at tick 12; keep the boar in striking range.
    step(host, 9);
    world.updateTransform(boar, spot);
    world.setComponent(boar, Health, { current: 88, max: 100 });
    events = command(host, conn, "attack", {}); // tick 12
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: boar, damage: 12 },
    });
    expect(events).toContainEqual({
      name: "item-broken",
      payload: { entityId: aliceEid, itemId: "spear", slot: 0 },
    });
    expect(
      notices(events).some(
        (event) => event.payload?.level === "warn" && String(event.payload?.message).includes("长矛"),
      ),
    ).toBe(true);
    expect(world.getComponent(boar, Health)?.current).toBe(76);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });

    // Unarmed hit applies fist damage with no weapon durability side effects.
    world.destroyEntity(boar);
    const rabbit = spawnEnemy(world, "rabbit", spot.x, spot.y);
    world.setComponent(rabbit, Health, { current: 10, max: 10 });
    step(host, 9);
    world.updateTransform(rabbit, spot);
    events = command(host, conn, "attack", {}); // tick 22
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: rabbit, damage: 3 },
    });
    expect(events.some((event) => event.name === "item-broken")).toBe(false);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });
  });

  it("initializes legacy weapon durability before decrementing", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    const rabbit = spawnEnemy(world, "rabbit", playerPos.x + 1.5, playerPos.y);
    world.setComponent(rabbit, Health, { current: 50, max: 50 });
    setInventory(host, aliceEid, [
      { itemId: "spear", count: 1 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    command(host, conn, "use", { slot: 0 }); // tick 1
    world.updateTransform(rabbit, { x: playerPos.x + 1.5, y: playerPos.y });
    command(host, conn, "attack", {}); // tick 2
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "spear",
      count: 1,
      durability: 49,
    });
    expect(world.getComponent(rabbit, Health)?.current).toBe(38);
  });
});

// ---------------------------------------------------------------------------
// Food spoilage
// ---------------------------------------------------------------------------

describe("survival food spoilage", () => {
  it("spoilSystem converts perishables in inventories and corpses at threshold with notices", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setInventory(host, aliceEid, [
      { itemId: "berry", count: 2, spoilAtTick: 10 },
      { itemId: "raw_meat", count: 1, spoilAtTick: 10 },
      { itemId: "cooked_meat", count: 1, spoilAtTick: 15 },
      { itemId: "wood", count: 5 },
      { itemId: "unknown_item", count: 1, spoilAtTick: 10 },
      null,
      null,
      null,
    ]);
    const corpse = world.createEntity("corpse", {
      transform: { x: 40, y: 40, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "bob",
            items: [
              { itemId: "berry", count: 3, spoilAtTick: 10 },
              { itemId: "raw_meat", count: 1, spoilAtTick: 20 },
              null,
              null,
              null,
              null,
              null,
              null,
            ],
            expiresAtTick: 500,
          },
        ],
      ],
    });

    world.setTick(9);
    conn.clear();
    host.step(); // tick 10
    let events = conn.events();
    expect(world.getComponent(aliceEid, Inventory)).toEqual({
      slots: [
        { itemId: "rotten", count: 2 },
        { itemId: "rotten", count: 1 },
        { itemId: "cooked_meat", count: 1, spoilAtTick: 15 },
        { itemId: "wood", count: 5 },
        { itemId: "unknown_item", count: 1, spoilAtTick: 10 },
        null,
        null,
        null,
      ],
    });
    expect(world.getComponent(corpse, Corpse)?.items.slice(0, 2)).toEqual([
      { itemId: "rotten", count: 3 },
      { itemId: "raw_meat", count: 1, spoilAtTick: 20 },
    ]);
    expect(notices(events)).toEqual([
      { name: "notice", payload: { level: "warn", message: "物品腐坏了：浆果 → 腐肉" } },
      { name: "notice", payload: { level: "warn", message: "物品腐坏了：生肉 → 腐肉" } },
    ]);

    world.setTick(14);
    conn.clear();
    host.step(); // tick 15
    events = conn.events();
    expect(world.getComponent(aliceEid, Inventory)!.slots[2]).toEqual({
      itemId: "rotten",
      count: 1,
    });
    expect(notices(events)).toEqual([
      { name: "notice", payload: { level: "warn", message: "物品腐坏了：熟肉 → 腐肉" } },
    ]);

    world.setTick(19);
    conn.clear();
    host.step(); // tick 20
    events = conn.events();
    expect(world.getComponent(corpse, Corpse)?.items[1]).toEqual({
      itemId: "rotten",
      count: 1,
    });
    expect(notices(events)).toEqual([]);
  });

  it("applies rotten food effects with clamping and consumes the item", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setInventory(host, aliceEid, [
      { itemId: "rotten", count: 2, spoilAtTick: 999 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 50,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });

    let events = command(host, conn, "use", { slot: 0 }); // tick 1
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "rotten",
      count: 1,
      spoilAtTick: 999,
    });
    const needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(54 - 0.35 * 0.05, 5);
    expect(needs.thirst).toBeCloseTo(50 - 0.45 * 0.05, 5);
    // 50 - 10 health, then regen (+0.025) because needs > 40.
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(40 + 0.5 * 0.05, 5);

    // Clamp at minimum 1 like raw meat, then same-tick regeneration.
    world.setComponent(aliceEid, Health, { current: 5, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 50,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });
    command(host, conn, "use", { slot: 0 }); // tick 2
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 1.025, max: 100 });
  });

  it("loot and corpse copies preserve metadata; early spoil merge keeps earliest tick", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    const corpse = world.createEntity("corpse", {
      transform: { x: playerPos.x + 0.5, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "bob",
            items: [
              { itemId: "axe", count: 1, durability: 7 },
              { itemId: "berry", count: 2, spoilAtTick: 123 },
              { itemId: "raw_meat", count: 1 },
              { itemId: "cooked_meat", count: 1, spoilAtTick: 456 },
              null,
              null,
              null,
              null,
            ],
            expiresAtTick: 500,
          },
        ],
      ],
    });

    world.setTick(50);
    let events = command(host, conn, "loot", {}); // tick 51
    expect(events).toContainEqual({
      name: "looted",
      payload: { entityId: corpse, by: aliceEid, taken: 5, remaining: 0 },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual({
      slots: [
        { itemId: "axe", count: 1, durability: 7 },
        { itemId: "berry", count: 2, spoilAtTick: 123 },
        { itemId: "raw_meat", count: 1, spoilAtTick: 651 },
        { itemId: "cooked_meat", count: 1, spoilAtTick: 456 },
        null,
        null,
        null,
        null,
      ],
    });

    // Pure transfer: topping up an existing stack merges earliest spoil and
    // leaves the split remainder's metadata intact.
    const mergeResult = transferItemsToInventory(
      {
        slots: [
          { itemId: "berry", count: 9, spoilAtTick: 200 },
          { itemId: "wood", count: 20 },
          { itemId: "wood", count: 20 },
          { itemId: "wood", count: 20 },
          { itemId: "wood", count: 20 },
          { itemId: "wood", count: 20 },
          { itemId: "wood", count: 20 },
          { itemId: "wood", count: 20 },
        ],
      },
      [
        { itemId: "berry", count: 3, spoilAtTick: 150 },
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ],
      50,
    );
    expect(mergeResult.taken).toBe(1);
    expect(mergeResult.remaining).toBe(2);
    expect(mergeResult.inventory.slots[0]).toEqual({
      itemId: "berry",
      count: 10,
      spoilAtTick: 150,
    });
    expect(mergeResult.sourceSlots[0]).toEqual({
      itemId: "berry",
      count: 2,
      spoilAtTick: 150,
    });

    // Death corpse copy preserves custom durability/spoil metadata.
    setInventory(host, aliceEid, [
      { itemId: "axe", count: 1, durability: 7 },
      { itemId: "berry", count: 2, spoilAtTick: 900 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    world.setComponent(aliceEid, Health, { current: 0.05, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    conn.clear();
    host.step(); // tick 52: alice dies
    const deathCorpse = world.findByKind("corpse")[0]!;
    expect(world.getComponent(deathCorpse, Corpse)?.items.slice(0, 2)).toEqual([
      { itemId: "axe", count: 1, durability: 7 },
      { itemId: "berry", count: 2, spoilAtTick: 900 },
    ]);
  });
});
