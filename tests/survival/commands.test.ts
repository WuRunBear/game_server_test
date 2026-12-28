import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  CAMPFIRE_INITIAL_FUEL_TICKS,
  CAMPFIRE_MAX_FUEL_TICKS,
  Campfire,
  countItem,
  createEmptyInventory,
  Dead,
  EnemyBrain,
  Equipment,
  GATHER_COOLDOWN_TICKS,
  Health,
  Intent,
  Inventory,
  isPositionWalkable,
  isTileWalkable,
  Needs,
  PlayerInfo,
  RESOURCE_DEFS,
  ResourceNode,
  SURVIVAL_MAP,
  survivalGame,
  TILE_WATER,
  tileAtPosition,
  type InventoryComponent,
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

async function makeHost(): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  const store = new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: survivalGame,
      worldId: "survival-commands",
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
  options: { clearBoars?: boolean } = {},
): Promise<{ host: WorldHost; conn: FakeConnection; aliceEid: number }> {
  const { host } = await makeHost();
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  if (options.clearBoars ?? true) {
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

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
}

function notices(events: AnyEvent[]): AnyEvent[] {
  return events.filter((event) => event.name === "notice");
}

function findResource(
  host: WorldHost,
  kind: string,
  options: { requireRemaining?: boolean } = {},
): number {
  const world = host.server.world;
  const ids = world.findByKind(kind).filter((eid) => {
    if (!(options.requireRemaining ?? true)) return true;
    return (world.getComponent(eid, ResourceNode)?.remaining ?? 0) > 0;
  });
  if (ids.length === 0) throw new Error(`no resource ${kind}`);
  return ids[0]!;
}

function teleportToEntity(host: WorldHost, playerEid: number, targetEid: number): void {
  const transform = host.server.world.getTransform(targetEid)!;
  host.server.world.updateTransform(playerEid, { x: transform.x, y: transform.y });
}

function findSlot(host: WorldHost, eid: number, itemId: string): number {
  const inv = host.server.world.getComponent(eid, Inventory);
  if (!inv) throw new Error("no inventory");
  return inv.slots.findIndex((slot) => slot?.itemId === itemId);
}

function setInventory(host: WorldHost, eid: number, inventory: InventoryComponent): void {
  host.server.world.setComponent(eid, Inventory, inventory);
}

function findShore(): { tx: number; ty: number; wx: number; wy: number } {
  for (let ty = 1; ty < 63; ty += 1) {
    for (let tx = 1; tx < 63; tx += 1) {
      if (!isTileWalkable(SURVIVAL_MAP, tx, ty)) continue;
      const dirs = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [dx, dy] of dirs) {
        if (!isTileWalkable(SURVIVAL_MAP, tx + dx!, ty + dy!)) {
          return { tx, ty, wx: tx + dx!, wy: ty + dy! };
        }
      }
    }
  }
  throw new Error("no shore tile found");
}

function findPlaceSpot(
  host: WorldHost,
  playerEid: number,
): { x: number; y: number } {
  const world = host.server.world;
  const transform = world.getTransform(playerEid)!;
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const x = transform.x + dx;
      const y = transform.y + dy;
      if (Math.hypot(x - transform.x, y - transform.y) > 3) continue;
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

function findWalkableSpotAtDistance(
  host: WorldHost,
  fromX: number,
  fromY: number,
  targetDistance: number,
): { x: number; y: number } {
  const candidates: Array<{ x: number; y: number; score: number }> = [];
  for (let dy = -5; dy <= 5; dy += 1) {
    for (let dx = -5; dx <= 5; dx += 1) {
      const x = Math.floor(fromX) + dx + 0.5;
      const y = Math.floor(fromY) + dy + 0.5;
      const d = Math.hypot(x - fromX, y - fromY);
      if (Math.abs(d - targetDistance) > 0.45) continue;
      if (!isPositionWalkable(SURVIVAL_MAP, x, y, 0.3)) continue;
      if (host.server.world.queryRadius("default", x, y, 0.5).length > 0) continue;
      candidates.push({ x, y, score: Math.abs(d - targetDistance) });
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.y - b.y || a.x - b.x);
  if (candidates.length === 0) throw new Error("no walkable spot");
  const best = candidates[0]!;
  return { x: best.x, y: best.y };
}

describe("survival movement command", () => {
  it("sets clamped intent and moves at 4.5 tiles/s with collision-safe movement", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const start = world.getTransform(aliceEid)!;

    command(host, conn, "move", { dx: 3, dy: 4 });
    expect(host.tick).toBe(1);
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0.6, dy: 0.8 });
    const after1 = world.getTransform(aliceEid)!;
    expect(after1.x).toBeCloseTo(start.x + 0.6 * 4.5 * 0.05, 6);
    expect(after1.y).toBeCloseTo(start.y + 0.8 * 4.5 * 0.05, 6);

    command(host, conn, "move", { dx: 0, dy: 0 });
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    const stopped = world.getTransform(aliceEid)!;

    // Invalid payloads are ignored without altering intent or position.
    const invalidPayloads: unknown[] = [
      null,
      "move",
      [1, 0],
      {},
      { dx: "1", dy: 0 },
      { dx: 1, dy: null },
      { dx: 1 },
    ];
    for (const payload of invalidPayloads) {
      command(host, conn, "move", payload);
      expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
      expect(world.getTransform(aliceEid)).toEqual(stopped);
    }

    // Non-finite numbers arriving via JSON (1e999 -> Infinity) are ignored.
    conn.clear();
    host.server.handleRawMessage(
      conn,
      '{"type":"command","name":"move","payload":{"dx":1e999,"dy":0}}',
    );
    host.step();
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    expect(world.getTransform(aliceEid)).toEqual(stopped);
  });

  it("blocks movement into water on the real map", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const shore = findShore();
    world.updateTransform(aliceEid, { x: shore.tx + 0.5, y: shore.ty + 0.5 });
    const dirX = Math.sign(shore.wx - shore.tx);
    const dirY = Math.sign(shore.wy - shore.ty);
    command(host, conn, "move", { dx: dirX, dy: dirY });
    for (let i = 0; i < 15; i += 1) {
      host.step();
      const pos = world.getTransform(aliceEid)!;
      expect(tileAtPosition(SURVIVAL_MAP, pos.x, pos.y)).not.toBe(TILE_WATER);
      expect(isPositionWalkable(SURVIVAL_MAP, pos.x, pos.y, 0.3)).toBe(true);
    }
    // Still on the land side of the shore.
    const finalPos = world.getTransform(aliceEid)!;
    expect(Math.floor(finalPos.x)).toBe(shore.tx);
    expect(Math.floor(finalPos.y)).toBe(shore.ty);
  });

  it("clears intent on leave and ignores commands for dead players", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    command(host, conn, "move", { dx: 1, dy: 0 });
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 1, dy: 0 });
    host.server.detachConnection(conn);
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    const stopped = world.getTransform(aliceEid)!;
    step(host, 3);
    expect(world.getTransform(aliceEid)).toEqual(stopped);

    // Mark dead manually: move and gather must be ignored, chat still works.
    world.setComponent(aliceEid, Dead, { respawnAtTick: 9999 });
    // Connection was detached; re-join with same key to bind again.
    const conn2 = new FakeConnection("alice2");
    const eid2 = join(host, conn2, "alice");
    expect(eid2).toBe(aliceEid);
    conn2.clear();
    // Intent starts at zero so any movement attempt would be visible.
    world.setComponent(aliceEid, Intent, { dx: 0, dy: 0 });
    sendCommand(host, conn2, "move", { dx: 1, dy: 0 });
    sendCommand(host, conn2, "gather", {});
    sendCommand(host, conn2, "say", { text: "still here" });
    host.step();
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    expect(world.getTransform(aliceEid)).toEqual(stopped);
    const events = conn2.events();
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(events.some((event) => event.name === "chat")).toBe(true);
  });
});

describe("survival gather command", () => {
  it("gathers driftwood by hand, enforces cooldown and restores depleted nodes", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const node = findResource(host, "driftwood");
    const nodeTransform = world.getTransform(node)!;
    teleportToEntity(host, aliceEid, node);

    let events = command(host, conn, "gather", {});
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "driftwood", itemId: "wood", count: 1 },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(1);
    expect(world.getComponent(node, ResourceNode)).toEqual({
      remaining: 1,
      respawnAtTick: 0,
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick).toBe(
      1 + GATHER_COOLDOWN_TICKS,
    );

    // Cooldown blocks the next attempt with no mutation.
    events = command(host, conn, "gather", {});
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "采集冷却中" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(1);
    expect(world.getComponent(node, ResourceNode)?.remaining).toBe(1);

    // At tick 11 (1 + 10) gather depletes the node.
    step(host, 8); // tick 10
    expect(host.tick).toBe(10);
    teleportToEntity(host, aliceEid, node);
    events = command(host, conn, "gather", {}); // tick 11
    expect(events.some((event) => event.name === "gather")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(2);
    expect(world.getComponent(node, ResourceNode)).toEqual({
      remaining: 0,
      respawnAtTick: 11 + RESOURCE_DEFS.driftwood.respawnTicks,
    });

    // Explicit depleted target is rejected.
    step(host, 9); // tick 20
    events = command(host, conn, "gather", { target: node }); // tick 21
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(2);

    // Resources system restores at the exact due tick (11 + 300 = 311).
    teleportToEntity(host, aliceEid, node);
    const dueTick = 11 + RESOURCE_DEFS.driftwood.respawnTicks;
    step(host, dueTick - 1 - host.tick); // tick 310
    expect(host.tick).toBe(dueTick - 1);
    expect(world.getComponent(node, ResourceNode)?.remaining).toBe(0);
    conn.clear();
    host.step(); // tick 311
    expect(world.getComponent(node, ResourceNode)).toEqual({
      remaining: RESOURCE_DEFS.driftwood.max,
      respawnAtTick: 0,
    });
    expect(conn.events()).toContainEqual({
      name: "resource-respawned",
      payload: { entityId: node, kind: "driftwood" },
    });
    expect(nodeTransform).toBeDefined();
  });

  it("gathers stone and berries; rejects full inventory and invalid targets", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const stone = findResource(host, "stone");
    teleportToEntity(host, aliceEid, stone);
    let events = command(host, conn, "gather", {});
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "stone", itemId: "stone", count: 1 },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "stone")).toBe(1);
    expect(world.getComponent(stone, ResourceNode)?.remaining).toBe(1);

    // Wait out cooldown and gather a berry bush.
    step(host, 9); // tick 10
    const bush = findResource(host, "berry_bush");
    teleportToEntity(host, aliceEid, bush);
    events = command(host, conn, "gather", {}); // tick 11
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "berry_bush", itemId: "berry", count: 1 },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(1);
    expect(world.getComponent(bush, ResourceNode)?.remaining).toBe(2);

    // Explicit target out of range / not a resource is rejected with notice
    // when no other resource or crop is in range (spawn center has none within 2.2).
    step(host, 9); // tick 20
    world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
    const farNode = findResource(host, "driftwood");
    events = command(host, conn, "gather", { target: farNode }); // tick 21
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events).length).toBeGreaterThan(0);
    events = command(host, conn, "gather", { target: aliceEid }); // tick 22
    expect(events.some((event) => event.name === "gather")).toBe(false);

    // Invalid payloads are ignored.
    for (const payload of ["bad", { target: "x" }, { target: -1 }, { target: 1.5 }]) {
      events = command(host, conn, "gather", payload);
      expect(events.some((event) => event.name === "gather")).toBe(false);
    }
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "stone")).toBe(1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(1);
  });

  it("rejects gather with a full inventory without mutating the node", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let full = createEmptyInventory();
    for (let i = 0; i < 8; i += 1) full = addItem(full, "berry", 10)!;
    setInventory(host, aliceEid, full);
    const node = findResource(host, "driftwood");
    teleportToEntity(host, aliceEid, node);
    const beforeNode = world.getComponent(node, ResourceNode);
    const events = command(host, conn, "gather", {});
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(node, ResourceNode)).toEqual(beforeNode);
    expect(world.getComponent(aliceEid, Inventory)).toEqual(full);
  });

  it("requires an axe for trees, then crafts/equips an axe and gathers wood", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const tree = findResource(host, "tree");
    teleportToEntity(host, aliceEid, tree);

    // Without an axe: warn, no node mutation, no cooldown.
    let events = command(host, conn, "gather", { target: tree });
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要斧头" },
    });
    expect(world.getComponent(tree, ResourceNode)?.remaining).toBe(3);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(0);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick ?? 0).toBe(0);

    // Gather 2 wood (driftwood) and 1 stone, then craft and equip an axe.
    const driftA = findResource(host, "driftwood");
    teleportToEntity(host, aliceEid, driftA);
    events = command(host, conn, "gather", {}); // tick 2
    expect(events.some((event) => event.name === "gather")).toBe(true);
    step(host, 9); // tick 11
    const driftB = world
      .findByKind("driftwood")
      .find(
        (eid) =>
          eid !== driftA && (world.getComponent(eid, ResourceNode)?.remaining ?? 0) > 0,
      )!;
    teleportToEntity(host, aliceEid, driftB);
    events = command(host, conn, "gather", {}); // tick 12
    expect(events.some((event) => event.name === "gather")).toBe(true);
    step(host, 9); // tick 21
    const stone = findResource(host, "stone");
    teleportToEntity(host, aliceEid, stone);
    events = command(host, conn, "gather", {}); // tick 22
    expect(events.some((event) => event.name === "gather")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "stone")).toBe(1);

    events = command(host, conn, "craft", { recipeId: "axe" }); // tick 23
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "axe" },
    });
    const axeSlot = findSlot(host, aliceEid, "axe");
    expect(axeSlot).toBeGreaterThanOrEqual(0);
    events = command(host, conn, "use", { slot: axeSlot }); // tick 24
    expect(events.some((event) => event.name === "notice")).toBe(true);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "axe", weapon: null });

    // Gather cooldown from tick 22 is ready at tick 32.
    step(host, 7); // tick 31
    teleportToEntity(host, aliceEid, tree);
    events = command(host, conn, "gather", { target: tree }); // tick 32
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "tree", itemId: "wood", count: 1 },
    });
    expect(world.getComponent(tree, ResourceNode)?.remaining).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(1);
  });
});

describe("survival craft command", () => {
  it("crafts axe, spear and campfire atomically with events and notices", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 7)!;
    inv = addItem(inv, "stone", 4)!;
    setInventory(host, aliceEid, inv);

    let events = command(host, conn, "craft", { recipeId: "axe" });
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "axe" },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    let current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(5);
    expect(countItem(current, "stone")).toBe(3);
    expect(countItem(current, "axe")).toBe(1);

    events = command(host, conn, "craft", { recipeId: "spear" });
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "spear" },
    });
    current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(3);
    expect(countItem(current, "stone")).toBe(2);
    expect(countItem(current, "spear")).toBe(1);

    events = command(host, conn, "craft", { recipeId: "campfire" });
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "campfire" },
    });
    current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(0);
    expect(countItem(current, "stone")).toBe(0);
    expect(countItem(current, "campfire")).toBe(1);
    expect(countItem(current, "axe")).toBe(1);
    expect(countItem(current, "spear")).toBe(1);
  });

  it("rejects unknown recipes and insufficient materials without side effects", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 1)!;
    inv = addItem(inv, "stone", 1)!;
    setInventory(host, aliceEid, inv);

    let events = command(host, conn, "craft", { recipeId: "axe" });
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "材料不足" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    events = command(host, conn, "craft", { recipeId: "does-not-exist" });
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "未知配方" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);

    for (const payload of [null, "axe", { recipeId: 42 }, {}]) {
      events = command(host, conn, "craft", payload);
      expect(events.some((event) => event.name === "craft")).toBe(false);
    }
    expect(world.getComponent(aliceEid, Inventory)).toEqual(inv);
  });

  it("requires a nearby campfire for cooked_meat", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "raw_meat", 2)!;
    setInventory(host, aliceEid, inv);
    const playerPos = world.getTransform(aliceEid)!;

    let events = command(host, conn, "craft", { recipeId: "cooked_meat" });
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要在点燃的篝火旁" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_meat")).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "cooked_meat")).toBe(0);

    // A campfire farther than 3.0 does not suffice even when lit.
    const farCampfire = world.createEntity("campfire", {
      transform: { x: playerPos.x + 3.5, y: playerPos.y, space: "default" },
      components: [
        [
          Campfire,
          {
            fuelTicks: CAMPFIRE_INITIAL_FUEL_TICKS,
            maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
            lit: true,
          },
        ],
      ],
    });
    events = command(host, conn, "craft", { recipeId: "cooked_meat" });
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(
      notices(events).some((event) => event.payload?.message === "需要在点燃的篝火旁"),
    ).toBe(true);

    // Moving the campfire within 3.0 enables cooking.
    world.updateTransform(farCampfire, { x: playerPos.x + 2.5, y: playerPos.y });
    events = command(host, conn, "craft", { recipeId: "cooked_meat" });
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "cooked_meat" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_meat")).toBe(1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "cooked_meat")).toBe(1);
    expect(world.hasEntity(farCampfire)).toBe(true);
  });

  it("rejects craft when the output does not fit without consuming inputs", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let full = createEmptyInventory();
    full = addItem(full, "wood", 20)!;
    full = addItem(full, "stone", 20)!;
    for (let i = 0; i < 6; i += 1) full = addItem(full, "berry", 10)!;
    setInventory(host, aliceEid, full);
    const before = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    const events = command(host, conn, "craft", { recipeId: "axe" });
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);
  });
});

describe("survival use command", () => {
  it("applies food effects with clamping", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "berry", 2)!;
    inv = addItem(inv, "raw_meat", 1)!;
    inv = addItem(inv, "cooked_meat", 1)!;
    setInventory(host, aliceEid, inv);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 50,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });

    const berrySlot = findSlot(host, aliceEid, "berry");
    let events = command(host, conn, "use", { slot: berrySlot });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Inventory)!.slots[berrySlot]).toEqual({
      itemId: "berry",
      count: 1,
      spoilAtTick: 600,
    });
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(62 - 0.35 * 0.05, 5);
    expect(needs.thirst).toBeCloseTo(54 - 0.45 * 0.05, 5);
    // No food health change, but the needs system regenerates 0.5/s (>40 needs, <max health).
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50 + 0.5 * 0.05, 5);

    // Raw meat: hunger up, health down clamped to minimum 1.
    world.setComponent(aliceEid, Health, { current: 3, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 50,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });
    const rawSlot = findSlot(host, aliceEid, "raw_meat");
    command(host, conn, "use", { slot: rawSlot });
    expect(world.getComponent(aliceEid, Inventory)!.slots[rawSlot]).toBeNull();
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(68 - 0.35 * 0.05, 5);
    expect(needs.thirst).toBeCloseTo(50 - 0.45 * 0.05, 5);
    // Clamped to min 1, then needs regen (+0.025) in the same tick.
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 1.025, max: 100 });

    // Cooked meat: hunger +40 clamped to max, health +10 clamped to max.
    world.setComponent(aliceEid, Health, { current: 95, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 90,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });
    const cookedSlot = findSlot(host, aliceEid, "cooked_meat");
    command(host, conn, "use", { slot: cookedSlot });
    expect(world.getComponent(aliceEid, Inventory)!.slots[cookedSlot]).toBeNull();
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(100 - 0.35 * 0.05, 5);
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
  });

  it("equips tools/weapons and ignores invalid or unusable slots", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "axe", 1)!;
    inv = addItem(inv, "spear", 1)!;
    inv = addItem(inv, "wood", 1)!;
    setInventory(host, aliceEid, inv);
    const axeSlot = findSlot(host, aliceEid, "axe");
    const spearSlot = findSlot(host, aliceEid, "spear");
    const woodSlot = findSlot(host, aliceEid, "wood");

    let events = command(host, conn, "use", { slot: axeSlot });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({
      tool: "axe",
      weapon: null,
    });
    // Equipping does not consume the item.
    expect(world.getComponent(aliceEid, Inventory)!.slots[axeSlot]).toEqual({
      itemId: "axe",
      count: 1,
      durability: 80,
    });

    command(host, conn, "use", { slot: spearSlot });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({
      tool: "axe",
      weapon: "spear",
    });

    // Material item -> notice warning, no change.
    events = command(host, conn, "use", { slot: woodSlot });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "无法使用该物品" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[woodSlot]).toEqual({
      itemId: "wood",
      count: 1,
    });

    // Empty slot and invalid slot payloads are ignored.
    const emptySlot = 7;
    for (const payload of [
      { slot: emptySlot },
      { slot: -1 },
      { slot: 8 },
      { slot: 1.5 },
      { slot: "0" },
      null,
      "slot",
      [0],
    ]) {
      events = command(host, conn, "use", payload);
      expect(events.length).toBe(0);
    }
    expect(world.getComponent(aliceEid, Equipment)).toEqual({
      tool: "axe",
      weapon: "spear",
    });
  });
});

describe("survival place and drink commands", () => {
  it("places a campfire and validates item, range, terrain and overlap", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "campfire", 2)!;
    inv = addItem(inv, "wood", 1)!;
    setInventory(host, aliceEid, inv);
    const player = world.getTransform(aliceEid)!;
    const spot = findPlaceSpot(host, aliceEid);

    let events = command(host, conn, "place", { slot: 0, x: spot.x, y: spot.y });
    const placedEvent = events.find((event) => event.name === "placed");
    expect(placedEvent).toBeDefined();
    const campfireEid = placedEvent!.payload.entityId as number;
    expect(placedEvent!.payload).toEqual({
      entityId: campfireEid,
      itemId: "campfire",
      x: spot.x,
      y: spot.y,
    });
    expect(world.getKind(campfireEid)).toBe("campfire");
    expect(world.getTransform(campfireEid)).toEqual({
      x: spot.x,
      y: spot.y,
      space: "default",
    });
    expect(world.getOwnerKey(campfireEid)).toBeUndefined();
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "campfire",
      count: 1,
    });

    // Overlap with the placed campfire is rejected without consuming.
    events = command(host, conn, "place", { slot: 0, x: spot.x, y: spot.y });
    expect(events.some((event) => event.name === "placed")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "这里无法放置" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "campfire",
      count: 1,
    });

    // Out of range.
    events = command(host, conn, "place", {
      slot: 0,
      x: player.x + 5,
      y: player.y,
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "距离太远" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "campfire",
      count: 1,
    });

    // Water target: move player to a shore tile and target adjacent water.
    const shore = findShore();
    world.updateTransform(aliceEid, { x: shore.tx + 0.5, y: shore.ty + 0.5 });
    events = command(host, conn, "place", {
      slot: 0,
      x: shore.wx + 0.5,
      y: shore.wy + 0.5,
    });
    expect(events.some((event) => event.name === "placed")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "这里无法放置" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "campfire",
      count: 1,
    });

    // Non-placeable item.
    events = command(host, conn, "place", { slot: 1, x: shore.tx + 0.5, y: shore.ty + 0.5 });
    expect(events.some((event) => event.name === "placed")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "该物品无法放置" },
    });
    expect(world.getComponent(aliceEid, Inventory)!.slots[1]).toEqual({
      itemId: "wood",
      count: 1,
    });

    // Invalid payloads ignored.
    for (const payload of [
      null,
      "x",
      { slot: "0", x: spot.x, y: spot.y },
      { slot: 8, x: spot.x, y: spot.y },
      { slot: 0, x: "1", y: 2 },
      { slot: 0, x: 1, y: 2.5 + Number.NaN },
      { slot: 7, x: player.x + 1, y: player.y },
    ]) {
      events = command(host, conn, "place", payload);
      expect(events.some((event) => event.name === "placed")).toBe(false);
    }
    expect(world.findByKind("campfire")).toEqual([campfireEid]);
  });

  it("drinks near water with cooldown and fails away from water", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    // Spawn center is guaranteed far from water (> 2 tiles).
    world.updateTransform(aliceEid, { x: 32.5, y: 32.5 });
    world.setComponent(aliceEid, Needs, {
      hunger: 70,
      maxHunger: 100,
      thirst: 40,
      maxThirst: 100,
    });

    let events = command(host, conn, "drink", {}); // tick 1, far from water
    expect(events.some((event) => event.name === "drink")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有水源" },
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.drinkReadyTick ?? 0).toBe(0);

    // Move to shore: drink succeeds and sets a 20 tick cooldown.
    const shore = findShore();
    world.updateTransform(aliceEid, { x: shore.tx + 0.5, y: shore.ty + 0.5 });
    world.setComponent(aliceEid, Needs, {
      hunger: 70,
      maxHunger: 100,
      thirst: 40,
      maxThirst: 100,
    });
    events = command(host, conn, "drink", {}); // tick 2
    expect(events).toContainEqual({
      name: "drink",
      payload: { entityId: aliceEid, thirst: 70 },
    });
    const needsAfterDrink = world.getComponent(aliceEid, Needs)!;
    expect(needsAfterDrink.thirst).toBeCloseTo(70 - 0.45 * 0.05, 5);
    expect(needsAfterDrink.hunger).toBeCloseTo(70 - 0.35 * 0.05, 5);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.drinkReadyTick).toBe(2 + 20);

    // Cooldown blocks immediate second drink.
    events = command(host, conn, "drink", {}); // tick 3
    expect(events.some((event) => event.name === "drink")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "饮水冷却中" },
    });

    // Due at tick 22; thirst clamps at 100.
    step(host, 18); // tick 21
    expect(host.tick).toBe(21);
    world.setComponent(aliceEid, Needs, {
      hunger: 70,
      maxHunger: 100,
      thirst: 90,
      maxThirst: 100,
    });
    events = command(host, conn, "drink", {}); // tick 22
    expect(events).toContainEqual({
      name: "drink",
      payload: { entityId: aliceEid, thirst: 100 },
    });
    expect(world.getComponent(aliceEid, Needs)!.thirst).toBeCloseTo(100 - 0.45 * 0.05, 5);
  });
});

describe("survival attack command", () => {
  it("hits the nearest enemy, respects cooldown, uses weapon damage and drops raw_meat", async () => {
    const { host, conn, aliceEid } = await setupAlice({ clearBoars: false });
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const boars = world.findByKind("boar");
    expect(boars.length).toBeGreaterThanOrEqual(2);
    const boar = boars[0]!;
    const spot = findWalkableSpotAtDistance(host, player.x, player.y, 2.0);
    world.updateTransform(boar, { x: spot.x, y: spot.y });

    let events = command(host, conn, "attack", {}); // tick 1, fists
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: boar, damage: 3 },
    });
    expect(world.getComponent(boar, Health)).toEqual({ current: 37, max: 40 });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.attackReadyTick).toBe(11);

    // Cooldown blocks immediate follow-up.
    events = command(host, conn, "attack", {}); // tick 2
    expect(events.some((event) => event.name === "hit" && event.payload.by === aliceEid)).toBe(
      false,
    );
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "攻击冷却中" },
    });
    expect(world.getComponent(boar, Health)?.current).toBe(37);

    // Equip spear and wait for cooldown (ready tick 11).
    let inv = createEmptyInventory();
    inv = addItem(inv, "spear", 1)!;
    setInventory(host, aliceEid, inv);
    command(host, conn, "use", { slot: findSlot(host, aliceEid, "spear") }); // tick 3
    expect(world.getComponent(aliceEid, Equipment)?.weapon).toBe("spear");
    // Keep the boar at striking distance while cooldown passes.
    world.updateTransform(boar, { x: spot.x, y: spot.y });
    step(host, 7); // tick 10
    world.updateTransform(boar, { x: spot.x, y: spot.y });
    events = command(host, conn, "attack", {}); // tick 11
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: boar, damage: 12 },
    });
    expect(world.getComponent(boar, Health)).toEqual({ current: 25, max: 40 });

    // Kill: set low health, wait active cooldown (11 + 10 = 21), attack.
    world.setComponent(boar, Health, { current: 5, max: 40 });
    step(host, 9); // tick 20
    world.updateTransform(boar, { x: spot.x, y: spot.y });
    const boarTransform = world.getTransform(boar)!;
    events = command(host, conn, "attack", {}); // tick 21
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: boar, damage: 12 },
    });
    expect(events).toContainEqual({
      name: "defeated",
      payload: { by: aliceEid, kind: "boar", x: boarTransform.x, y: boarTransform.y },
    });
    expect(world.hasEntity(boar)).toBe(false);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_meat")).toBe(1);
    expect(
      world.findByKind("boar").filter((eid) => world.getTransform(eid)?.space === "default"),
    ).toHaveLength(5);
  });

  it("targets the nearest enemy among several and reports full inventory on kill", async () => {
    const { host, conn, aliceEid } = await setupAlice({ clearBoars: false });
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const [boarNear, boarFar] = world.findByKind("boar");
    expect(boarFar).toBeDefined();
    const farBoarOriginal = world.getTransform(boarFar!)!;
    const nearSpot = findWalkableSpotAtDistance(host, player.x, player.y, 1.5);
    const farSpot = findWalkableSpotAtDistance(host, player.x, player.y, 2.3);
    world.updateTransform(boarNear!, { x: nearSpot.x, y: nearSpot.y });
    world.updateTransform(boarFar!, { x: farSpot.x, y: farSpot.y });

    let events = command(host, conn, "attack", {});
    const playerHit = events.find(
      (event) => event.name === "hit" && event.payload.by === aliceEid,
    );
    expect(playerHit?.payload).toEqual({
      by: aliceEid,
      target: boarNear,
      damage: 3,
    });
    expect(world.getComponent(boarNear!, Health)?.current).toBe(37);
    expect(world.getComponent(boarFar!, Health)?.current).toBe(40);

    // Kill with a full inventory: no raw_meat, notice, defeated still emitted.
    let full = createEmptyInventory();
    for (let i = 0; i < 8; i += 1) full = addItem(full, "berry", 10)!;
    setInventory(host, aliceEid, full);
    world.setComponent(boarNear!, Health, { current: 1, max: 40 });
    // Move the other boar out of attack range so boarNear is the target.
    world.updateTransform(boarFar!, { x: farBoarOriginal.x, y: farBoarOriginal.y });
    step(host, 9); // tick 11 (cooldown ready)
    world.updateTransform(boarNear!, { x: nearSpot.x, y: nearSpot.y });
    events = command(host, conn, "attack", {});
    expect(events.some((event) => event.name === "defeated")).toBe(true);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(full);
    expect(world.hasEntity(boarNear!)).toBe(false);
    expect(events.some((event) => event.name === "hit" && event.payload.by === aliceEid)).toBe(
      true,
    );
    // Unused enemy variables still intact.
    expect(world.hasEntity(boarFar!)).toBe(true);
  });

  it("ignores attack when no enemy is in range", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const events = command(host, conn, "attack", {});
    expect(events.some((event) => event.name === "hit")).toBe(false);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.attackReadyTick ?? 0).toBe(0);
  });
});

describe("survival chat and command validation", () => {
  it("sanitizes chat, broadcasts to all and rejects empty/invalid/long messages", async () => {
    const { host, conn: connA, aliceEid } = await setupAlice();
    const connB = new FakeConnection("bob");
    const bobEid = join(host, connB, "bob");
    expect(bobEid).not.toBe(aliceEid);
    step(host, 1); // initial sync

    connA.clear();
    connB.clear();
    sendCommand(host, connA, "say", { text: "  hello\u0000\u0007 world \n" });
    host.step();
    const expected = { name: "chat", payload: { from: "alice", text: "hello world" } };
    expect(connA.events()).toContainEqual(expected);
    expect(connB.events()).toContainEqual(expected);

    // 120 chars is allowed; invalid payloads are silently ignored.
    const validLong = "x".repeat(120);
    connA.clear();
    connB.clear();
    sendCommand(host, connA, "say", { text: validLong });
    host.step();
    expect(connA.events()).toContainEqual({
      name: "chat",
      payload: { from: "alice", text: validLong },
    });
    expect(connB.events()).toContainEqual({
      name: "chat",
      payload: { from: "alice", text: validLong },
    });

    const invalidPayloads: unknown[] = [
      { text: "" },
      { text: "   " },
      { text: "\u0000\n\t" },
      { text: "x".repeat(121) },
      { text: 42 },
      null,
      "hello",
      [1],
    ];
    for (const payload of invalidPayloads) {
      connA.clear();
      connB.clear();
      sendCommand(host, connA, "say", payload);
      host.step();
      expect(connA.events().some((event) => event.name === "chat")).toBe(false);
      expect(connB.events().some((event) => event.name === "chat")).toBe(false);
    }
  });

  it("survives malformed payloads for every command without mutating state", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    step(host, 1);
    const beforeInventory = world.getComponent(aliceEid, Inventory);
    const beforeEquipment = world.getComponent(aliceEid, Equipment);
    const beforeTransform = world.getTransform(aliceEid);
    const beforeResourceCount = world.query(ResourceNode).length;

    const payloads: Array<[string, unknown]> = [
      ["move", null],
      ["move", "nope"],
      ["move", [1, 0]],
      ["move", {}],
      ["move", { dx: "1", dy: 0 }],
      ["gather", null],
      ["gather", "target"],
      ["gather", { target: "x" }],
      ["gather", { target: -5 }],
      ["gather", { target: 999999 }],
      ["use", null],
      ["use", "slot"],
      ["use", { slot: "0" }],
      ["use", { slot: -1 }],
      ["use", { slot: 8 }],
      ["use", { slot: 1.5 }],
      ["craft", null],
      ["craft", { recipeId: 123 }],
      ["place", null],
      ["place", { slot: 0, x: "1", y: 2 }],
      ["place", { slot: 0, x: 1, y: null }],
      ["drink", "bad"],
      ["drink", []],
      ["refuel", "bad"],
      ["refuel", []],
      ["refuel", 42],
      ["loot", "bad"],
      ["loot", []],
      ["loot", 42],
      ["attack", "bad"],
      ["say", { text: 123 }],
    ];
    for (const [name, payload] of payloads) {
      const events = command(host, conn, name, payload);
      expect(events.some((event) => event.name === "gather")).toBe(false);
      expect(events.some((event) => event.name === "craft")).toBe(false);
      expect(events.some((event) => event.name === "placed")).toBe(false);
      expect(events.some((event) => event.name === "hit")).toBe(false);
      expect(events.some((event) => event.name === "refueled")).toBe(false);
      expect(events.some((event) => event.name === "looted")).toBe(false);
    }
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeInventory);
    expect(world.getComponent(aliceEid, Equipment)).toEqual(beforeEquipment);
    expect(world.getTransform(aliceEid)).toEqual(beforeTransform);
    expect(world.query(ResourceNode).length).toBe(beforeResourceCount);
    expect(world.findByKind("campfire")).toHaveLength(0);

    // Non-finite place coordinates sent over raw JSON are ignored.
    conn.clear();
    host.server.handleRawMessage(
      conn,
      '{"type":"command","name":"place","payload":{"slot":0,"x":1e999,"y":2}}',
    );
    host.step();
    expect(world.findByKind("campfire")).toHaveLength(0);
  });

  it("ignores commands for an unbound session", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    step(host, 1);
    world.destroyEntity(aliceEid);
    conn.clear();
    const playerCount = world.query(PlayerInfo).length;
    sendCommand(host, conn, "move", { dx: 1, dy: 0 });
    sendCommand(host, conn, "gather", {});
    sendCommand(host, conn, "drink", {});
    sendCommand(host, conn, "refuel", {});
    sendCommand(host, conn, "loot", {});
    sendCommand(host, conn, "attack", {});
    host.step();
    expect(world.query(PlayerInfo).length).toBe(playerCount);
    expect(conn.events().some((event) => event.name === "gather")).toBe(false);
    expect(conn.events().some((event) => event.name === "drink")).toBe(false);
    expect(conn.events().some((event) => event.name === "refueled")).toBe(false);
    expect(conn.events().some((event) => event.name === "looted")).toBe(false);
  });
});
