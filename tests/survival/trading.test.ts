import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  addItem,
  buildContentPayload,
  countItem,
  createEmptyInventory,
  createSurvivalGame,
  Dead,
  getTradeOffer,
  Inventory,
  isPositionSafeFromTide,
  isPositionWalkable,
  isTileWalkable,
  isTileWalkableAtTime,
  isTradeOfferId,
  PLAYER_RADIUS,
  playerSpawnPosition,
  ResourceNode,
  SURVIVAL_MAP,
  survivalCommands,
  survivalGame,
  TRADE_RANGE,
  TRADER_NAME,
  TRADER_SPAWN,
  TRADES,
  Trader,
  type InventoryComponent,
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
      worldId: options.worldId ?? "survival-trading",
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

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
}

async function setupAlice(
  options: { clearHostile?: boolean } = {},
): Promise<{ host: WorldHost; conn: FakeConnection; aliceEid: number }> {
  const { host } = await makeHost();
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  if (options.clearHostile ?? true) {
    const world = host.server.world;
    for (const eid of [...world.findByKind("boar"), ...world.findByKind("wolf")]) {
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

function notices(events: AnyEvent[]): AnyEvent[] {
  return events.filter((event) => event.name === "notice");
}

function setInventory(host: WorldHost, eid: number, inventory: InventoryComponent): void {
  host.server.world.setComponent(eid, Inventory, inventory);
}

function traderOf(host: WorldHost): { eid: number; x: number; y: number } {
  const world = host.server.world;
  const eid = world.findByKind("trader")[0];
  if (eid === undefined) throw new Error("no trader");
  const transform = world.getTransform(eid);
  if (!transform) throw new Error("trader has no transform");
  return { eid, x: transform.x, y: transform.y };
}

function teleportToTrader(host: WorldHost, playerEid: number): void {
  const trader = traderOf(host);
  host.server.world.updateTransform(playerEid, { x: trader.x, y: trader.y });
}

function slots(...entries: Array<InventorySlot | null>): InventoryComponent {
  const result = new Array<InventorySlot | null>(8).fill(null);
  for (let i = 0; i < entries.length && i < 8; i += 1) {
    result[i] = entries[i] ?? null;
  }
  return { slots: result };
}

describe("survival trading content and trader placement", () => {
  it("exposes exact trade offers, helpers and content payload trades plus trade catalog entry", () => {
    expect(TRADES).toEqual([
      {
        id: "berry_for_wood",
        label: "3 浆果 → 2 木头",
        give: { itemId: "berry", count: 3 },
        get: { itemId: "wood", count: 2 },
      },
      {
        id: "herb_for_stone",
        label: "1 草药 → 2 石头",
        give: { itemId: "herb", count: 1 },
        get: { itemId: "stone", count: 2 },
      },
      {
        id: "fish_for_ingot",
        label: "2 生鱼 → 1 铁锭",
        give: { itemId: "raw_fish", count: 2 },
        get: { itemId: "iron_ingot", count: 1 },
      },
    ]);
    expect(TRADES).toHaveLength(3);
    expect(getTradeOffer("berry_for_wood")).toEqual(TRADES[0]);
    expect(getTradeOffer("herb_for_stone")).toEqual(TRADES[1]);
    expect(getTradeOffer("fish_for_ingot")).toEqual(TRADES[2]);
    expect(getTradeOffer("unknown")).toBeUndefined();
    expect(isTradeOfferId("berry_for_wood")).toBe(true);
    expect(isTradeOfferId("fish_for_ingot")).toBe(true);
    expect(isTradeOfferId("unknown")).toBe(false);
    expect(isTradeOfferId(undefined)).toBe(false);

    expect(TRADE_RANGE).toBe(2.5);
    expect(TRADER_NAME).toBe("流浪商人");
    expect(TRADER_SPAWN).toBeDefined();

    const payload = buildContentPayload();
    expect(payload.trades).toEqual(TRADES);
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);
    expect(payload.commands.trade).toEqual({
      description: "在商人附近按报价以物易物",
      payload: { offerId: "string" },
    });
    expect(payload.commands.trade?.description).toMatch(/[\u4e00-\u9fff]/);
    expect(Object.keys(payload.commands)).toHaveLength(17);
    expect(Object.keys(payload.commands).sort()).toEqual(Object.keys(survivalCommands).sort());
    expect(typeof survivalCommands.trade).toBe("function");

    // Fresh copies: mutating a returned payload never affects future builds or TRADES.
    const mutated = buildContentPayload();
    mutated.trades[0]!.give.count = 99;
    mutated.trades[0]!.get.itemId = "stone";
    mutated.trades[0]!.label = "mutated";
    expect(buildContentPayload().trades[0]).toEqual(TRADES[0]);
    expect(TRADES[0]!.give.count).toBe(3);
  });

  it("creates one deterministic safe trader in default space avoiding all initial entities and none on islet", async () => {
    const { host: hostA } = await makeHost({ worldId: "trader-a" });
    const { host: hostB } = await makeHost({ worldId: "trader-b" });
    const worldA = hostA.server.world;
    const worldB = hostB.server.world;

    const traders = worldA.findByKind("trader");
    expect(traders).toHaveLength(1);
    const traderEid = traders[0]!;
    expect(worldA.getKind(traderEid)).toBe("trader");
    expect(worldA.getOwnerKey(traderEid)).toBeUndefined();
    expect(worldA.getComponent(traderEid, Trader)).toEqual({ name: TRADER_NAME });
    const transform = worldA.getTransform(traderEid)!;
    expect(transform).toEqual({ x: TRADER_SPAWN.x, y: TRADER_SPAWN.y, space: "default" });

    const spawn = playerSpawnPosition(SURVIVAL_MAP, 0);
    expect(Math.hypot(transform.x - spawn.x, transform.y - spawn.y)).toBeGreaterThan(0);
    expect(isPositionWalkable(SURVIVAL_MAP, transform.x, transform.y, PLAYER_RADIUS)).toBe(true);
    expect(isPositionSafeFromTide(SURVIVAL_MAP, transform.x, transform.y, PLAYER_RADIUS)).toBe(
      true,
    );
    const tx = Math.floor(transform.x);
    const ty = Math.floor(transform.y);
    expect(isTileWalkable(SURVIVAL_MAP, tx, ty)).toBe(true);
    expect(isTileWalkableAtTime(SURVIVAL_MAP, tx, ty, 300)).toBe(true);

    // Portals exist but the trader is away from them; no resource/animal overlaps.
    const portals = worldA
      .findByKind("portal")
      .filter((eid) => worldA.getTransform(eid)?.space === "default");
    expect(portals).toHaveLength(1);
    const portalTransform = worldA.getTransform(portals[0]!)!;
    expect(
      Math.hypot(transform.x - portalTransform.x, transform.y - portalTransform.y),
    ).toBeGreaterThan(1.0);
    for (const eid of worldA.entityIds()) {
      if (eid === traderEid) continue;
      const other = worldA.getTransform(eid);
      if (!other || other.space !== "default") continue;
      expect(
        Math.hypot(other.x - transform.x, other.y - transform.y),
        `trader overlaps ${worldA.getKind(eid)} ${eid}`,
      ).toBeGreaterThan(0.8);
    }
    expect(worldA.findByKind("trader").filter((eid) => worldA.getTransform(eid)?.space === "islet"))
      .toHaveLength(0);

    // Initial resources are intact and deterministic across independent hosts.
    expect(worldA.query(ResourceNode)).toHaveLength(137);
    const traderB = worldB.findByKind("trader")[0]!;
    expect(worldB.getTransform(traderB)).toEqual(transform);
    expect(worldB.getComponent(traderB, Trader)).toEqual({ name: TRADER_NAME });
  });

  it("persists the single trader across save/restore and offline advance with no simulated trades", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "trader-persist" });
    const world1 = host1.server.world;
    const conn1 = new FakeConnection("alice");
    const aliceEid = join(host1, conn1, "alice");
    const traderEid = world1.findByKind("trader")[0]!;
    const savedTransform = { ...world1.getTransform(traderEid)! };
    const savedTrader = { ...world1.getComponent(traderEid, Trader)! };

    let inv = createEmptyInventory();
    inv = addItem(inv, "berry", 4, 0)!;
    setInventory(host1, aliceEid, inv);
    step(host1, 1); // tick 1
    await host1.saveNow();

    const snapshot = await store.load("trader-persist");
    expect(snapshot).not.toBeNull();
    snapshot!.savedAt = 1_000_000;
    await store.save(snapshot!);

    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "trader-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
      offlineProgress: { now: () => 1_005_000 }, // 5000ms / 50ms = 100 offline ticks
    });
    expect(host2.tick).toBe(101);
    const world2 = host2.server.world;
    const traders2 = world2.findByKind("trader");
    expect(traders2).toHaveLength(1);
    expect(traders2[0]).toBe(traderEid);
    expect(world2.getTransform(traders2[0]!)).toEqual(savedTransform);
    expect(world2.getComponent(traders2[0]!, Trader)).toEqual(savedTrader);

    // Offline evolution never runs trades: berries stay berries (not spoiled yet), no wood added.
    const restoredInventory = world2.getComponent(aliceEid, Inventory)!;
    expect(countItem(restoredInventory, "berry")).toBe(4);
    expect(countItem(restoredInventory, "wood")).toBe(0);
    expect(buildContentPayload().trades).toEqual(TRADES);
  });
});

describe("survival trade command", () => {
  it("completes all three offers near the trader with events, notices and stack metadata", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const connB = new FakeConnection("bob");
    join(host, connB, "bob");
    step(host, 1);
    teleportToTrader(host, aliceEid);

    const cases: Array<{
      offerId: string;
      label: string;
      inventory: InventoryComponent;
      giveItemId: string;
      getItemId: string;
      remainingGive: number;
      expectedGiveSlot?: InventorySlot;
      expectedGetSlot: InventorySlot;
    }> = [
      {
        offerId: "berry_for_wood",
        label: "3 浆果 → 2 木头",
        inventory: slots({ itemId: "berry", count: 4, spoilAtTick: 900 }),
        giveItemId: "berry",
        getItemId: "wood",
        remainingGive: 1,
        expectedGiveSlot: { itemId: "berry", count: 1, spoilAtTick: 900 },
        expectedGetSlot: { itemId: "wood", count: 2 },
      },
      {
        offerId: "herb_for_stone",
        label: "1 草药 → 2 石头",
        inventory: slots({ itemId: "herb", count: 1 }),
        giveItemId: "herb",
        getItemId: "stone",
        remainingGive: 0,
        expectedGetSlot: { itemId: "stone", count: 2 },
      },
      {
        offerId: "fish_for_ingot",
        label: "2 生鱼 → 1 铁锭",
        inventory: slots({ itemId: "raw_fish", count: 3, spoilAtTick: 650 }),
        giveItemId: "raw_fish",
        getItemId: "iron_ingot",
        remainingGive: 1,
        expectedGiveSlot: { itemId: "raw_fish", count: 1, spoilAtTick: 650 },
        expectedGetSlot: { itemId: "iron_ingot", count: 1 },
      },
    ];

    for (const entry of cases) {
      setInventory(host, aliceEid, entry.inventory);
      connB.clear();
      const events = command(host, conn, "trade", { offerId: entry.offerId });
      const expectedTrade = {
        name: "traded",
        payload: {
          entityId: aliceEid,
          offerId: entry.offerId,
          giveItemId: entry.giveItemId,
          giveCount: getTradeOffer(entry.offerId)!.give.count,
          getItemId: entry.getItemId,
          getCount: getTradeOffer(entry.offerId)!.get.count,
        },
      };
      expect(events).toContainEqual(expectedTrade);
      expect(events).toContainEqual({
        name: "notice",
        payload: { level: "info", message: `交易完成：${entry.label}` },
      });
      // Broadcast reaches other participants, notice stays private to the actor.
      expect(connB.events()).toContainEqual(expectedTrade);
      expect(connB.events().some((event) => event.name === "notice")).toBe(false);

      const inv = world.getComponent(aliceEid, Inventory)!;
      expect(countItem(inv, entry.giveItemId)).toBe(entry.remainingGive);
      expect(countItem(inv, entry.getItemId)).toBe(entry.expectedGetSlot.count);
      if (entry.remainingGive > 0) {
        expect(inv.slots.find((slot) => slot?.itemId === entry.giveItemId)).toEqual(
          entry.expectedGiveSlot,
        );
      } else {
        expect(inv.slots.some((slot) => slot?.itemId === entry.giveItemId)).toBe(false);
      }
      // Fresh destination stacks are exact plain data (no leaked durability/spoil fields).
      expect(inv.slots.find((slot) => slot?.itemId === entry.getItemId)).toEqual(
        entry.expectedGetSlot,
      );
    }
  });

  it("consumes berries across multiple stacks while preserving remaining spoil metadata", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    teleportToTrader(host, aliceEid);
    setInventory(
      host,
      aliceEid,
      slots(
        { itemId: "berry", count: 1, spoilAtTick: 500 },
        { itemId: "berry", count: 4, spoilAtTick: 900 },
      ),
    );

    const events = command(host, conn, "trade", { offerId: "berry_for_wood" });
    expect(events).toContainEqual({
      name: "traded",
      payload: {
        entityId: aliceEid,
        offerId: "berry_for_wood",
        giveItemId: "berry",
        giveCount: 3,
        getItemId: "wood",
        getCount: 2,
      },
    });
    const inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "berry")).toBe(2);
    expect(countItem(inv, "wood")).toBe(2);
    expect(inv.slots).toEqual([
      { itemId: "wood", count: 2 },
      { itemId: "berry", count: 2, spoilAtTick: 900 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("allows a trade that frees the last inventory slot", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    teleportToTrader(host, aliceEid);
    let inv = createEmptyInventory();
    for (let i = 0; i < 7; i += 1) inv = addItem(inv, "wood", 20, 0)!;
    inv = addItem(inv, "herb", 1, 0)!; // fills the 8th slot
    expect(inv.slots.filter((slot) => slot !== null)).toHaveLength(8);
    setInventory(host, aliceEid, inv);

    const events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events).toContainEqual({
      name: "traded",
      payload: {
        entityId: aliceEid,
        offerId: "herb_for_stone",
        giveItemId: "herb",
        giveCount: 1,
        getItemId: "stone",
        getCount: 2,
      },
    });
    const after = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(after, "wood")).toBe(140);
    expect(countItem(after, "herb")).toBe(0);
    expect(countItem(after, "stone")).toBe(2);
    expect(after.slots.filter((slot) => slot !== null)).toHaveLength(8);
  });

  it("is atomic on missing materials and full inventory without partial mutation", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    teleportToTrader(host, aliceEid);

    // Not enough give items.
    const tooFew = slots({ itemId: "berry", count: 2, spoilAtTick: 900 });
    setInventory(host, aliceEid, tooFew);
    let events = command(host, conn, "trade", { offerId: "berry_for_wood" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "材料不足" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(tooFew);

    // No give items at all.
    const empty = createEmptyInventory();
    setInventory(host, aliceEid, empty);
    events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "材料不足" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(empty);

    // Full inventory and the give stack is not emptied (no freed slot) -> full.
    let full = createEmptyInventory();
    for (let i = 0; i < 7; i += 1) full = addItem(full, "wood", 20, 0)!;
    full = addItem(full, "herb", 5, 0)!;
    setInventory(host, aliceEid, full);
    const before = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);
  });

  it("rejects unknown offers and malformed payloads without side effects", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    teleportToTrader(host, aliceEid);
    const inv = slots({ itemId: "berry", count: 3, spoilAtTick: 900 });
    setInventory(host, aliceEid, inv);

    let events = command(host, conn, "trade", { offerId: "does_not_exist" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "未知报价" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    const malformed: unknown[] = [
      null,
      "berry_for_wood",
      ["berry_for_wood"],
      {},
      { offerId: 123 },
      { offerId: null },
      { offerId: undefined },
      { other: "berry_for_wood" },
    ];
    for (const payload of malformed) {
      events = command(host, conn, "trade", payload);
      expect(events.some((event) => event.name === "traded"), JSON.stringify(payload)).toBe(false);
      expect(notices(events), JSON.stringify(payload)).toHaveLength(0);
    }
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);
  });

  it("requires a same-space trader within TRADE_RANGE and ignores dead or unbound players", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const trader = traderOf(host);
    const inv = slots({ itemId: "herb", count: 3 });
    setInventory(host, aliceEid, inv);

    // Spawn is > 2.5 tiles from the trader.
    const spawn = world.getTransform(aliceEid)!;
    expect(Math.hypot(spawn.x - trader.x, spawn.y - trader.y)).toBeGreaterThan(TRADE_RANGE);
    let events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有商人" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    // Range boundary: 2.6 fails, exactly 2.5 succeeds.
    world.updateTransform(aliceEid, { x: trader.x + 2.6, y: trader.y, space: "default" });
    events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有商人" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    world.updateTransform(aliceEid, { x: trader.x + TRADE_RANGE, y: trader.y, space: "default" });
    events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "stone")).toBe(2);

    // Wrong space at the same coordinates has no trader.
    setInventory(host, aliceEid, inv);
    world.updateTransform(aliceEid, { x: trader.x, y: trader.y, space: "islet" });
    events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有商人" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    // No trader entity in range at all (destroy it and stand on its old tile).
    world.updateTransform(aliceEid, { x: trader.x, y: trader.y, space: "default" });
    world.destroyEntity(trader.eid);
    events = command(host, conn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有商人" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    // Dead player: ignored without mutation or events.
    const { host: deadHost, conn: deadConn, aliceEid: deadEid } = await setupAlice();
    const deadWorld = deadHost.server.world;
    teleportToTrader(deadHost, deadEid);
    const deadInv = slots({ itemId: "herb", count: 1 });
    setInventory(deadHost, deadEid, deadInv);
    deadWorld.setComponent(deadEid, Dead, { respawnAtTick: 9999 });
    events = command(deadHost, deadConn, "trade", { offerId: "herb_for_stone" });
    expect(events.some((event) => event.name === "traded")).toBe(false);
    expect(notices(events)).toHaveLength(0);
    expect(deadWorld.getComponent(deadEid, Inventory)).toEqual(deadInv);

    // Unbound session whose entity was destroyed: ignored without errors.
    const { host: unboundHost, conn: unboundConn, aliceEid: unboundEid } =
      await setupAlice();
    const unboundWorld = unboundHost.server.world;
    step(unboundHost, 1);
    unboundWorld.destroyEntity(unboundEid);
    unboundConn.clear();
    sendCommand(unboundHost, unboundConn, "trade", { offerId: "herb_for_stone" });
    unboundHost.step();
    expect(unboundConn.events().some((event) => event.name === "traded")).toBe(false);
  });
});
