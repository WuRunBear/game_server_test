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
  Campfire,
  COMMAND_CATALOG,
  countItem,
  createEmptyInventory,
  createItemSlot,
  Dead,
  Equipment,
  FISH_CATCH_CHANCE,
  FISH_COOLDOWN_TICKS,
  FISH_WATER_RANGE,
  fishCatchSucceeds,
  hasWaterWithin,
  Health,
  Inventory,
  ISLET_MAP,
  isTileTideFloodedAt,
  ITEMS,
  Needs,
  playerSpawnPosition,
  PlayerInfo,
  RECIPES,
  survivalCommands,
  survivalGame,
  SURVIVAL_MAP,
  TILE_WATER,
  tideAtTick,
  tileAt,
  type InventorySlot,
  type IslandMap,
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
      worldId: `survival-fishing-${hostCounter}`,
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

async function setupAlice(): Promise<{ host: WorldHost; conn: FakeConnection; aliceEid: number }> {
  const { host } = await makeHost();
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  const world = host.server.world;
  for (const eid of [
    ...world.findByKind("boar"),
    ...world.findByKind("wolf"),
    ...world.findByKind("rabbit"),
  ]) {
    world.destroyEntity(eid);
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

function stepToTick(host: WorldHost, targetTick: number): void {
  if (targetTick < host.tick) throw new Error("cannot step backwards");
  if (host.tick < targetTick) step(host, targetTick - host.tick);
}

/** Position host just before `targetTick` so the next command runs at it. */
function prepareCommandTick(host: WorldHost, targetTick: number): void {
  if (targetTick <= host.tick) throw new Error("target tick must be in the future");
  stepToTick(host, targetTick - 1);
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

function resetCooldowns(host: WorldHost, eid: number): void {
  host.server.world.setComponent(eid, ActionCooldowns, {
    attackReadyTick: 0,
    drinkReadyTick: 0,
    gatherReadyTick: 0,
    portalReadyTick: 0,
    fishReadyTick: 0,
  });
}

function findShorePosition(map: IslandMap): { x: number; y: number } {
  const dirs: Array<[number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      if (tileAt(map, tx, ty) === TILE_WATER) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!hasWaterWithin(map, x, y, FISH_WATER_RANGE)) continue;
      for (const [dx, dy] of dirs) {
        if (tileAt(map, tx + dx, ty + dy) === TILE_WATER) return { x, y };
      }
    }
  }
  throw new Error("no shore position found");
}

function findTickWithRoll(
  startTick: number,
  entityId: number,
  wantSuccess: boolean,
): number {
  for (let tick = Math.max(1, startTick); tick < startTick + 10000; tick += 1) {
    if (fishCatchSucceeds(tick, entityId) === wantSuccess) return tick;
  }
  throw new Error("no fishing roll tick found");
}

function giveRod(
  host: WorldHost,
  eid: number,
  options: { durability?: number; equip?: boolean } = {},
): void {
  const slot: InventorySlot = { itemId: "fishing_rod", count: 1 };
  if (options.durability !== undefined) slot.durability = options.durability;
  setInventory(host, eid, [slot, null, null, null, null, null, null, null]);
  if (options.equip ?? true) {
    host.server.world.setComponent(eid, Equipment, { tool: "fishing_rod", weapon: null });
  }
}

function emptySlots(): Array<InventorySlot | null> {
  return new Array<InventorySlot | null>(8).fill(null);
}

// ---------------------------------------------------------------------------
// Content & constants
// ---------------------------------------------------------------------------

describe("survival fishing content", () => {
  it("defines fishing items, recipes, command catalog entry and constants", () => {
    expect(ITEMS.fishing_rod).toMatchObject({
      id: "fishing_rod",
      label: "鱼竿",
      stack: 1,
      kind: "tool",
      toolType: "fishing",
      maxDurability: 40,
    });
    expect(ITEMS.raw_fish).toMatchObject({
      id: "raw_fish",
      label: "生鱼",
      stack: 10,
      kind: "food",
      hunger: 15,
      health: -3,
      spoilTicks: 600,
      spoilInto: "rotten",
    });
    expect(ITEMS.cooked_fish).toMatchObject({
      id: "cooked_fish",
      label: "烤鱼",
      stack: 10,
      kind: "food",
      hunger: 35,
      health: 8,
      spoilTicks: 1200,
      spoilInto: "rotten",
    });

    const recipe = (id: string) => RECIPES.find((entry) => entry.id === id);
    expect(recipe("fishing_rod")).toMatchObject({
      label: "鱼竿",
      inputs: { wood: 3, stone: 1 },
    });
    expect(recipe("fishing_rod")?.station).toBeUndefined();
    expect(recipe("cooked_fish")).toMatchObject({
      label: "烤鱼",
      inputs: { raw_fish: 1 },
      station: "campfire",
    });

    expect(FISH_WATER_RANGE).toBe(3.0);
    expect(FISH_COOLDOWN_TICKS).toBe(80);
    expect(FISH_CATCH_CHANCE).toBe(0.65);

    expect(COMMAND_CATALOG.fish?.description).toMatch(/[\u4e00-\u9fff]/);
    expect(COMMAND_CATALOG.fish?.payload).toBeUndefined();
    expect(typeof survivalCommands.fish).toBe("function");

    expect(createItemSlot("fishing_rod", 1, 5)).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });
    expect(createItemSlot("raw_fish", 1, 10)).toEqual({
      itemId: "raw_fish",
      count: 1,
      spoilAtTick: 610,
    });
    expect(createItemSlot("cooked_fish", 1, 10)).toEqual({
      itemId: "cooked_fish",
      count: 1,
      spoilAtTick: 1210,
    });
  });

  it("rolls catch success deterministically from tick and entity id", () => {
    const outcomes = new Set<boolean>();
    for (let tick = 0; tick < 200; tick += 1) {
      const first = fishCatchSucceeds(tick, 42);
      expect(fishCatchSucceeds(tick, 42)).toBe(first);
      outcomes.add(first);
    }
    expect(outcomes.has(true)).toBe(true);
    expect(outcomes.has(false)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Command behavior
// ---------------------------------------------------------------------------

describe("survival fishing command", () => {
  it("crafts and equips a fishing rod, then catches raw fish near water", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 3, 0)!;
    inv = addItem(inv, "stone", 1, 0)!;
    setInventory(host, aliceEid, inv.slots);
    let events = command(host, conn, "craft", { recipeId: "fishing_rod" }); // tick 1
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "fishing_rod" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(0);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "stone")).toBe(0);
    const rodSlot = findSlot(host, aliceEid, "fishing_rod");
    expect(rodSlot).toBeGreaterThanOrEqual(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[rodSlot]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });

    events = command(host, conn, "use", { slot: rodSlot }); // tick 2
    expect(world.getComponent(aliceEid, Equipment)).toEqual({
      tool: "fishing_rod",
      weapon: null,
    });
    expect(
      notices(events).some(
        (event) =>
          event.payload?.level === "info" && event.payload?.message === "装备了鱼竿",
      ),
    ).toBe(true);

    const shore = findShorePosition(SURVIVAL_MAP);
    world.updateTransform(aliceEid, { x: shore.x, y: shore.y });
    expect(hasWaterWithin(SURVIVAL_MAP, shore.x, shore.y, FISH_WATER_RANGE)).toBe(true);

    const targetTick = findTickWithRoll(host.tick + 1, aliceEid, true);
    prepareCommandTick(host, targetTick);
    events = command(host, conn, "fish", {});
    expect(host.tick).toBe(targetTick);
    expect(events).toContainEqual({
      name: "fish",
      payload: { entityId: aliceEid, success: true, itemId: "raw_fish", count: 1 },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "钓到了 生鱼！" },
    });

    const invAfter = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(invAfter, "raw_fish")).toBe(1);
    expect(countItem(invAfter, "fishing_rod")).toBe(1);
    expect(invAfter.slots[rodSlot]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 39,
    });
    const fishSlot = invAfter.slots.find((slot) => slot?.itemId === "raw_fish");
    expect(fishSlot).toEqual({
      itemId: "raw_fish",
      count: 1,
      spoilAtTick: targetTick + 600,
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick).toBe(
      targetTick + FISH_COOLDOWN_TICKS,
    );
  });

  it("handles failed casts with cooldown/wear, initializes legacy durability and blocks during cooldown", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const shore = findShorePosition(SURVIVAL_MAP);
    world.updateTransform(aliceEid, { x: shore.x, y: shore.y });
    giveRod(host, aliceEid, { durability: undefined }); // legacy slot without durability

    const targetTick = findTickWithRoll(1, aliceEid, false);
    prepareCommandTick(host, targetTick);
    let events = command(host, conn, "fish", { ignored: true });
    expect(host.tick).toBe(targetTick);
    expect(events).toContainEqual({
      name: "fish",
      payload: { entityId: aliceEid, success: false },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "没有鱼儿上钩" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_fish")).toBe(0);
    // Missing durability initialized to max (40) then worn to 39.
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 39,
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick).toBe(
      targetTick + FISH_COOLDOWN_TICKS,
    );

    // Immediate second attempt is blocked without wear or new event.
    events = command(host, conn, "fish", {}); // tick targetTick + 1
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "还在等待鱼儿上钩" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 39,
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick).toBe(
      targetTick + FISH_COOLDOWN_TICKS,
    );

    // Exactly at fishReadyTick the next cast is allowed.
    const readyTick = targetTick + FISH_COOLDOWN_TICKS;
    prepareCommandTick(host, readyTick);
    events = command(host, conn, "fish", {});
    expect(host.tick).toBe(readyTick);
    expect(events.some((event) => event.name === "fish")).toBe(true);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick).toBe(
      readyTick + FISH_COOLDOWN_TICKS,
    );
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 38,
    });
  });

  it("validates rod, cooldown, water and inventory before any side effects", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const shore = findShorePosition(SURVIVAL_MAP);
    world.updateTransform(aliceEid, { x: shore.x, y: shore.y });

    // No tool equipped even though a rod is in the bag.
    giveRod(host, aliceEid, { durability: 40, equip: false });
    resetCooldowns(host, aliceEid);
    let events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要装备鱼竿" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });

    // Equipment says fishing_rod but the rod item is missing.
    setInventory(host, aliceEid, emptySlots());
    world.setComponent(aliceEid, Equipment, { tool: "fishing_rod", weapon: null });
    resetCooldowns(host, aliceEid);
    events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要装备鱼竿" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);

    // Wrong tool equipped (axe) with rod in the bag.
    setInventory(host, aliceEid, [
      { itemId: "axe", count: 1, durability: 80 },
      { itemId: "fishing_rod", count: 1, durability: 40 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    world.setComponent(aliceEid, Equipment, { tool: "axe", weapon: null });
    resetCooldowns(host, aliceEid);
    events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要装备鱼竿" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[1]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });

    // No fresh water nearby (spawn center is far from the coast).
    const spawn = playerSpawnPosition(SURVIVAL_MAP, 0);
    world.updateTransform(aliceEid, { x: spawn.x, y: spawn.y });
    expect(hasWaterWithin(SURVIVAL_MAP, spawn.x, spawn.y, FISH_WATER_RANGE)).toBe(false);
    giveRod(host, aliceEid, { durability: 40 });
    resetCooldowns(host, aliceEid);
    events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有可钓鱼的水域" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });

    // Full inventory cannot fit a raw fish: no cooldown or wear.
    world.updateTransform(aliceEid, { x: shore.x, y: shore.y });
    const fullSlots: Array<InventorySlot | null> = [
      { itemId: "fishing_rod", count: 1, durability: 40 },
    ];
    for (let i = 0; i < 7; i += 1) fullSlots.push({ itemId: "wood", count: 20 });
    setInventory(host, aliceEid, fullSlots);
    world.setComponent(aliceEid, Equipment, { tool: "fishing_rod", weapon: null });
    resetCooldowns(host, aliceEid);
    const before = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);

    // Dead players are ignored without side effects.
    giveRod(host, aliceEid, { durability: 40 });
    resetCooldowns(host, aliceEid);
    world.setComponent(aliceEid, Dead, { respawnAtTick: host.tick + 1000 });
    events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(events.some((event) => event.name === "notice")).toBe(false);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });
  });

  it("breaks the rod on a cast but still catches fish, emits item-broken before fish", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const shore = findShorePosition(SURVIVAL_MAP);
    world.updateTransform(aliceEid, { x: shore.x, y: shore.y });
    giveRod(host, aliceEid, { durability: 1 });

    const targetTick = findTickWithRoll(1, aliceEid, true);
    prepareCommandTick(host, targetTick);
    const events = command(host, conn, "fish", {});
    expect(events).toContainEqual({
      name: "item-broken",
      payload: { entityId: aliceEid, itemId: "fishing_rod", slot: 0 },
    });
    expect(events).toContainEqual({
      name: "fish",
      payload: { entityId: aliceEid, success: true, itemId: "raw_fish", count: 1 },
    });
    const names = events.map((event) => event.name);
    expect(names.indexOf("item-broken")).toBeLessThan(names.indexOf("fish"));
    expect(
      notices(events).some(
        (event) =>
          event.payload?.level === "warn" &&
          String(event.payload?.message).includes("鱼竿损坏了"),
      ),
    ).toBe(true);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "钓到了 生鱼！" },
    });

    const inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "fishing_rod")).toBe(0);
    expect(countItem(inv, "raw_fish")).toBe(1);
    expect(inv.slots.find((slot) => slot?.itemId === "raw_fish")).toEqual({
      itemId: "raw_fish",
      count: 1,
      spoilAtTick: targetTick + 600,
    });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick).toBe(
      targetTick + FISH_COOLDOWN_TICKS,
    );
  });

  it("uses the islet map for water proximity in islet space", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    // (14, 30) is near islet water but far from default-map water.
    const x = 14.5;
    const y = 30.5;
    world.updateTransform(aliceEid, { x, y, space: "islet" });
    expect(hasWaterWithin(ISLET_MAP, x, y, FISH_WATER_RANGE)).toBe(true);
    expect(hasWaterWithin(SURVIVAL_MAP, x, y, FISH_WATER_RANGE)).toBe(false);
    giveRod(host, aliceEid, { durability: 40 });

    const targetTick = findTickWithRoll(1, aliceEid, true);
    prepareCommandTick(host, targetTick);
    let events = command(host, conn, "fish", {});
    expect(events).toContainEqual({
      name: "fish",
      payload: { entityId: aliceEid, success: true, itemId: "raw_fish", count: 1 },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_fish")).toBe(1);

    // The same coordinates in default space resolve the default map (no water).
    world.updateTransform(aliceEid, { x, y, space: "default" });
    resetCooldowns(host, aliceEid);
    const durabilityBefore = world.getComponent(aliceEid, Inventory)!.slots[0]?.durability;
    events = command(host, conn, "fish", {});
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有可钓鱼的水域" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]?.durability).toBe(
      durabilityBefore,
    );
  });

  it("does not count tide-flooded sand as fishing water", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const x = 35.5;
    const y = 53.5;
    world.updateTransform(aliceEid, { x, y, space: "default" });
    giveRod(host, aliceEid, { durability: 40 });

    // No fresh water within range, but a floodable sand tile nearby is
    // flooded at high tide (tick 150).
    expect(hasWaterWithin(SURVIVAL_MAP, x, y, FISH_WATER_RANGE)).toBe(false);
    expect(tideAtTick(150).level).toBe("high");
    let floodedNear = false;
    for (let ty = Math.max(0, Math.floor(y) - 3); ty <= Math.min(SURVIVAL_MAP.height - 1, Math.floor(y) + 3); ty += 1) {
      for (let tx = Math.max(0, Math.floor(x) - 3); tx <= Math.min(SURVIVAL_MAP.width - 1, Math.floor(x) + 3); tx += 1) {
        if (!isTileTideFloodedAt(SURVIVAL_MAP, tx, ty, 150)) continue;
        const closestX = Math.min(Math.max(x, tx), tx + 1);
        const closestY = Math.min(Math.max(y, ty), ty + 1);
        if (Math.hypot(x - closestX, y - closestY) <= FISH_WATER_RANGE) {
          floodedNear = true;
        }
      }
    }
    expect(floodedNear).toBe(true);

    stepToTick(host, 149);
    const events = command(host, conn, "fish", {}); // tick 150, high tide
    expect(host.tick).toBe(150);
    expect(events.some((event) => event.name === "fish")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有可钓鱼的水域" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.fishReadyTick ?? 0).toBe(0);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "fishing_rod",
      count: 1,
      durability: 40,
    });
  });
});

// ---------------------------------------------------------------------------
// Cooking, eating and spoilage
// ---------------------------------------------------------------------------

describe("survival fish cooking and food", () => {
  it("requires a lit campfire to cook cooked_fish and consumes raw_fish", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "raw_fish", 2, 0)!;
    setInventory(host, aliceEid, inv.slots);

    let events = command(host, conn, "craft", { recipeId: "cooked_fish" }); // tick 1
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要在点燃的篝火旁" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_fish")).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "cooked_fish")).toBe(0);

    const playerPos = world.getTransform(aliceEid)!;
    const campfire = world.createEntity("campfire", {
      transform: { x: playerPos.x + 1.5, y: playerPos.y, space: "default" },
      components: [[Campfire, { fuelTicks: 100, maxFuelTicks: 100, lit: false }]],
    });
    events = command(host, conn, "craft", { recipeId: "cooked_fish" }); // tick 2
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要在点燃的篝火旁" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_fish")).toBe(2);

    world.setComponent(campfire, Campfire, { fuelTicks: 100, maxFuelTicks: 100, lit: true });
    conn.clear();
    sendCommand(host, conn, "craft", { recipeId: "cooked_fish" });
    host.step(); // tick 3
    events = conn.events();
    const craftTick = host.tick;
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "cooked_fish" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_fish")).toBe(1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "cooked_fish")).toBe(1);
    expect(
      world
        .getComponent(aliceEid, Inventory)!
        .slots.find((slot) => slot?.itemId === "cooked_fish"),
    ).toEqual({
      itemId: "cooked_fish",
      count: 1,
      spoilAtTick: craftTick + 1200,
    });
  });

  it("applies raw and cooked fish food effects with existing clamping", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    // Raw fish: hunger +15, health -3 (clamped to min 1).
    setInventory(host, aliceEid, [
      { itemId: "raw_fish", count: 1, spoilAtTick: 999 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    world.setComponent(aliceEid, Health, { current: 2, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 50,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });
    let events = command(host, conn, "use", { slot: 0 }); // tick 1
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(65 - 0.35 * 0.05, 5);
    expect(needs.thirst).toBeCloseTo(50 - 0.45 * 0.05, 5);
    // Clamped to min 1, then needs regen (+0.025) in the same tick.
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 1.025, max: 100 });

    // Cooked fish: hunger +35 (clamped to max), health +8 (clamped to max).
    setInventory(host, aliceEid, [
      { itemId: "cooked_fish", count: 1, spoilAtTick: 999 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    world.setComponent(aliceEid, Health, { current: 95, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 90,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });
    events = command(host, conn, "use", { slot: 0 }); // tick 2
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(100 - 0.35 * 0.05, 5);
    expect(needs.thirst).toBeCloseTo(50 - 0.45 * 0.05, 5);
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
  });

  it("spoils raw_fish and cooked_fish into rotten online and offline", async () => {
    // Online spoilage with notices.
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setInventory(host, aliceEid, [
      { itemId: "raw_fish", count: 1, spoilAtTick: 3 },
      { itemId: "cooked_fish", count: 2, spoilAtTick: 5 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    conn.clear();
    step(host, 3); // tick 3
    let events = conn.events();
    expect(world.getComponent(aliceEid, Inventory)!.slots.slice(0, 2)).toEqual([
      { itemId: "rotten", count: 1 },
      { itemId: "cooked_fish", count: 2, spoilAtTick: 5 },
    ]);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "物品腐坏了：生鱼 → 腐肉" },
    });

    conn.clear();
    step(host, 2); // tick 5
    events = conn.events();
    expect(world.getComponent(aliceEid, Inventory)!.slots.slice(0, 2)).toEqual([
      { itemId: "rotten", count: 1 },
      { itemId: "rotten", count: 2 },
    ]);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "物品腐坏了：烤鱼 → 腐肉" },
    });

    // Offline closed-form spoilage at toTick (no events).
    const offlineWorld = new World();
    for (const component of ALL_COMPONENTS) {
      offlineWorld.registerComponentType(component as ComponentType<unknown>);
    }
    survivalGame.onCreate?.(offlineWorld);
    const components: ComponentEntry[] = [
      [PlayerInfo, { name: "tester" }],
      [Health, { current: 100, max: 100 }],
      [Needs, { hunger: 70, maxHunger: 100, thirst: 70, maxThirst: 100 }],
      [
        Inventory,
        {
          slots: [
            { itemId: "raw_fish", count: 2, spoilAtTick: 100 },
            { itemId: "cooked_fish", count: 1, spoilAtTick: 150 },
            null,
            null,
            null,
            null,
            null,
            null,
          ],
        },
      ],
      [Equipment, { tool: null, weapon: null }],
    ];
    const player = offlineWorld.createEntity("player", {
      transform: { x: 32.5, y: 32.5, space: "default" },
      components,
    });
    const advance = (fromTick: number, toTick: number): void => {
      offlineWorld.setTick(toTick);
      survivalGame.advanceOffline?.(offlineWorld, {
        fromTick,
        toTick,
        elapsedTicks: toTick - fromTick,
        elapsedMs: (toTick - fromTick) * 50,
        appliedMs: (toTick - fromTick) * 50,
        tickRate: 20,
      });
    };
    advance(0, 120);
    expect(offlineWorld.getComponent(player, Inventory)!.slots.slice(0, 2)).toEqual([
      { itemId: "rotten", count: 2 },
      { itemId: "cooked_fish", count: 1, spoilAtTick: 150 },
    ]);
    advance(120, 200);
    expect(offlineWorld.getComponent(player, Inventory)!.slots.slice(0, 2)).toEqual([
      { itemId: "rotten", count: 2 },
      { itemId: "rotten", count: 1 },
    ]);
  });
});
