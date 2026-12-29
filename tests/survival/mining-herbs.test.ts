import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { silentLogger } from "../../src/core/logger.js";
import { World } from "../../src/core/world.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  ALL_COMPONENTS,
  buildContentPayload,
  Campfire,
  COMMAND_CATALOG,
  countItem,
  createEmptyInventory,
  createItemSlot,
  DEFAULT_SPACE,
  Equipment,
  findIsletSpawnPoint,
  Health,
  Inventory,
  ISLET_RESOURCE_COUNTS,
  ISLET_RESOURCE_SPAWN_SPECS,
  ISLET_SPACE,
  isPositionSafeFromTide,
  isResourceKind,
  isTileTideFloodedAt,
  isTileWalkable,
  ITEMS,
  Needs,
  PLAYER_RADIUS,
  playerSpawnPosition,
  RECIPES,
  RESOURCE_DEFS,
  RESOURCE_SPAWN_ORDER,
  RESOURCE_SPAWN_SPECS,
  ResourceNode,
  resolveSpaceMap,
  spawnEnemy,
  spoilSlotsAt,
  survivalCommands,
  survivalGame,
  SURVIVAL_MAP,
  TILE_GRASS,
  TILE_ROCK,
  tileAtPosition,
  tileKeyAtPosition,
  toolRequirementLabel,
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
      worldId: `survival-mining-${hostCounter}`,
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

function teleportToEntity(host: WorldHost, playerEid: number, targetEid: number): void {
  const transform = host.server.world.getTransform(targetEid);
  if (!transform) throw new Error("target has no transform");
  host.server.world.updateTransform(playerEid, { x: transform.x, y: transform.y });
}

function resourcesInSpace(
  world: World,
  kind: string,
  space: string = DEFAULT_SPACE,
): number[] {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === space);
}

function findResource(world: World, kind: string, space: string = DEFAULT_SPACE): number {
  const eid = resourcesInSpace(world, kind, space).find(
    (id) => (world.getComponent(id, ResourceNode)?.remaining ?? 0) > 0,
  );
  if (eid === undefined) throw new Error(`no remaining resource ${kind} in ${space}`);
  return eid;
}

function waitGatherReady(host: WorldHost, eid: number): void {
  const ready = host.server.world.getComponent(eid, ActionCooldowns)?.gatherReadyTick ?? 0;
  const steps = ready - host.tick - 1;
  if (steps > 0) step(host, steps);
}

function waitAttackReady(host: WorldHost, eid: number): void {
  const ready = host.server.world.getComponent(eid, ActionCooldowns)?.attackReadyTick ?? 0;
  const steps = ready - host.tick - 1;
  if (steps > 0) step(host, steps);
}

function makeSurvivalWorld(): World {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  survivalGame.onCreate?.(world);
  return world;
}

function advanceOffline(world: World, fromTick: number, toTick: number): void {
  expect(survivalGame.advanceOffline).toBeTypeOf("function");
  world.setTick(toTick);
  const elapsedTicks = toTick - fromTick;
  const appliedMs = elapsedTicks * 50;
  survivalGame.advanceOffline?.(world, {
    fromTick,
    toTick,
    elapsedTicks,
    elapsedMs: appliedMs,
    appliedMs,
    tickRate: 20,
  });
}

function newResourcePositions(world: World): Array<{
  space: string;
  kind: string;
  x: number;
  y: number;
}> {
  const result: Array<{ space: string; kind: string; x: number; y: number }> = [];
  for (const kind of ["iron_rock", "herb"]) {
    for (const eid of world.findByKind(kind)) {
      const transform = world.getTransform(eid)!;
      result.push({ space: transform.space, kind, x: transform.x, y: transform.y });
    }
  }
  result.sort((a, b) => {
    if (a.space !== b.space) return a.space < b.space ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.y - b.y || a.x - b.x;
  });
  return result;
}

// ---------------------------------------------------------------------------
// Content & tuning
// ---------------------------------------------------------------------------

describe("survival mining and herb content", () => {
  it("defines mining/smithing items, healing herbs, recipes and resource tuning", () => {
    expect(ITEMS.pickaxe).toMatchObject({
      id: "pickaxe",
      label: "镐",
      stack: 1,
      kind: "tool",
      toolType: "pickaxe",
      maxDurability: 80,
    });
    expect(ITEMS.iron_ore).toMatchObject({
      id: "iron_ore",
      label: "铁矿石",
      stack: 20,
      kind: "material",
    });
    expect(ITEMS.iron_ingot).toMatchObject({
      id: "iron_ingot",
      label: "铁锭",
      stack: 20,
      kind: "material",
    });
    expect(ITEMS.iron_axe).toMatchObject({
      id: "iron_axe",
      label: "铁斧",
      stack: 1,
      kind: "tool",
      toolType: "axe",
      maxDurability: 200,
    });
    expect(ITEMS.iron_spear).toMatchObject({
      id: "iron_spear",
      label: "铁矛",
      stack: 1,
      kind: "weapon",
      attack: 20,
      maxDurability: 120,
    });
    expect(ITEMS.herb).toMatchObject({
      id: "herb",
      label: "草药",
      stack: 10,
      kind: "food",
      health: 25,
    });
    expect(ITEMS.herb?.hunger).toBeUndefined();
    expect(ITEMS.herb?.thirst).toBeUndefined();
    expect(ITEMS.herb?.spoilTicks).toBeUndefined();
    expect(ITEMS.herb?.spoilInto).toBeUndefined();

    expect(RECIPES).toHaveLength(13);
    const recipe = (id: string) => RECIPES.find((entry) => entry.id === id);
    expect(recipe("pickaxe")).toMatchObject({
      label: "镐",
      inputs: { wood: 2, stone: 2 },
    });
    expect(recipe("pickaxe")?.station).toBeUndefined();
    expect(recipe("iron_ingot")).toMatchObject({
      label: "铁锭",
      inputs: { iron_ore: 1, wood: 1 },
      station: "campfire",
    });
    expect(recipe("iron_axe")).toMatchObject({
      label: "铁斧",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(recipe("iron_axe")?.station).toBeUndefined();
    expect(recipe("iron_spear")).toMatchObject({
      label: "铁矛",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(recipe("iron_spear")?.station).toBeUndefined();
    expect(recipe("herb")).toBeUndefined();

    expect(RESOURCE_SPAWN_ORDER).toEqual([
      "tree",
      "driftwood",
      "stone",
      "berry_bush",
      "iron_rock",
      "herb",
    ]);
    expect(RESOURCE_DEFS.iron_rock).toMatchObject({
      kind: "iron_rock",
      label: "铁矿",
      yields: "iron_ore",
      max: 2,
      respawnTicks: 600,
      requiresTool: "pickaxe",
      biomes: [TILE_ROCK],
      count: 6,
    });
    expect(RESOURCE_DEFS.herb).toMatchObject({
      kind: "herb",
      label: "草药",
      yields: "herb",
      max: 2,
      respawnTicks: 400,
      biomes: [TILE_GRASS],
      count: 10,
    });
    expect(RESOURCE_DEFS.herb.requiresTool).toBeUndefined();
    expect(isResourceKind("iron_rock")).toBe(true);
    expect(isResourceKind("herb")).toBe(true);
    expect(isResourceKind("iron_ore")).toBe(false);
    expect(toolRequirementLabel("pickaxe")).toBe("镐");
    expect(toolRequirementLabel("axe")).toBe("斧头");

    expect(RESOURCE_SPAWN_SPECS.find((spec) => spec.kind === "iron_rock")).toEqual({
      kind: "iron_rock",
      count: 6,
      biomes: [TILE_ROCK],
    });
    expect(RESOURCE_SPAWN_SPECS.find((spec) => spec.kind === "herb")).toEqual({
      kind: "herb",
      count: 10,
      biomes: [TILE_GRASS],
    });
    expect(ISLET_RESOURCE_COUNTS).toEqual({
      tree: 18,
      driftwood: 5,
      stone: 8,
      berry_bush: 6,
      iron_rock: 4,
      herb: 6,
    });
    expect(ISLET_RESOURCE_SPAWN_SPECS.find((spec) => spec.kind === "iron_rock")).toEqual({
      kind: "iron_rock",
      count: 4,
      biomes: [TILE_ROCK],
    });
    expect(ISLET_RESOURCE_SPAWN_SPECS.find((spec) => spec.kind === "herb")).toEqual({
      kind: "herb",
      count: 6,
      biomes: [TILE_GRASS],
    });

    // Command catalog includes the new gather/craft/use/trade commands.
    const payload = buildContentPayload();
    expect(Object.keys(COMMAND_CATALOG).sort()).toEqual(Object.keys(survivalCommands).sort());
    expect(Object.keys(payload.commands)).toHaveLength(19);
    expect(payload.commands.gather).toBeDefined();
    expect(payload.commands.craft).toBeDefined();
    expect(payload.commands.use).toBeDefined();
    expect(payload.commands.trade).toBeDefined();
    expect(payload.commands.mine).toBeUndefined();
    expect(payload.commands.smelt).toBeUndefined();
    expect(payload.commands.heal).toBeUndefined();

    expect(payload.items.pickaxe).toMatchObject({
      label: "镐",
      stack: 1,
      kind: "tool",
      toolType: "pickaxe",
      maxDurability: 80,
    });
    expect(payload.items.iron_ore).toMatchObject({
      label: "铁矿石",
      stack: 20,
      kind: "material",
    });
    expect(payload.items.iron_ingot).toMatchObject({
      label: "铁锭",
      stack: 20,
      kind: "material",
    });
    expect(payload.items.iron_axe).toMatchObject({
      label: "铁斧",
      stack: 1,
      kind: "tool",
      toolType: "axe",
      maxDurability: 200,
    });
    expect(payload.items.iron_spear).toMatchObject({
      label: "铁矛",
      stack: 1,
      kind: "weapon",
      attack: 20,
      maxDurability: 120,
    });
    expect(payload.items.herb).toMatchObject({
      label: "草药",
      stack: 10,
      kind: "food",
      health: 25,
    });
    expect(payload.recipes.find((entry) => entry.id === "pickaxe")).toMatchObject({
      label: "镐",
      inputs: { wood: 2, stone: 2 },
    });
    expect(payload.recipes.find((entry) => entry.id === "iron_ingot")).toMatchObject({
      label: "铁锭",
      inputs: { iron_ore: 1, wood: 1 },
      station: "campfire",
    });
    expect(payload.recipes.find((entry) => entry.id === "iron_axe")).toMatchObject({
      label: "铁斧",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(payload.recipes.find((entry) => entry.id === "iron_spear")).toMatchObject({
      label: "铁矛",
      inputs: { iron_ingot: 2, wood: 2 },
    });

    expect(createItemSlot("pickaxe", 1, 5)).toEqual({
      itemId: "pickaxe",
      count: 1,
      durability: 80,
    });
    expect(createItemSlot("iron_axe", 1, 5)).toEqual({
      itemId: "iron_axe",
      count: 1,
      durability: 200,
    });
    expect(createItemSlot("iron_spear", 1, 5)).toEqual({
      itemId: "iron_spear",
      count: 1,
      durability: 120,
    });
    expect(createItemSlot("iron_ore", 3, 5)).toEqual({ itemId: "iron_ore", count: 3 });
    expect(createItemSlot("iron_ingot", 3, 5)).toEqual({ itemId: "iron_ingot", count: 3 });
    expect(createItemSlot("herb", 2, 5)).toEqual({ itemId: "herb", count: 2 });
  });

  it("stacks new materials and herbs without leaking durability/spoil metadata", () => {
    const empty = createEmptyInventory();

    let ores = addItem(empty, "iron_ore", 25, 10)!;
    expect(ores.slots[0]).toEqual({ itemId: "iron_ore", count: 20 });
    expect(ores.slots[1]).toEqual({ itemId: "iron_ore", count: 5 });
    ores = addItem(ores, "iron_ore", 2, 10)!;
    expect(ores.slots[1]).toEqual({ itemId: "iron_ore", count: 7 });

    let ingots = addItem(empty, "iron_ingot", 20, 10)!;
    expect(ingots.slots[0]).toEqual({ itemId: "iron_ingot", count: 20 });
    ingots = addItem(ingots, "iron_ingot", 1, 10)!;
    expect(ingots.slots[1]).toEqual({ itemId: "iron_ingot", count: 1 });

    let herbs = addItem(empty, "herb", 11, 10)!;
    expect(herbs.slots[0]).toEqual({ itemId: "herb", count: 10 });
    expect(herbs.slots[1]).toEqual({ itemId: "herb", count: 1 });
    herbs = addItem(herbs, "herb", 1, 10)!;
    expect(herbs.slots[1]).toEqual({ itemId: "herb", count: 2 });

    const pickaxes = addItem(empty, "pickaxe", 2, 10)!;
    expect(pickaxes.slots[0]).toEqual({ itemId: "pickaxe", count: 1, durability: 80 });
    expect(pickaxes.slots[1]).toEqual({ itemId: "pickaxe", count: 1, durability: 80 });
    const ironAxes = addItem(empty, "iron_axe", 2, 10)!;
    expect(ironAxes.slots[0]).toEqual({ itemId: "iron_axe", count: 1, durability: 200 });
    expect(ironAxes.slots[1]).toEqual({ itemId: "iron_axe", count: 1, durability: 200 });
    const ironSpears = addItem(empty, "iron_spear", 2, 10)!;
    expect(ironSpears.slots[0]).toEqual({ itemId: "iron_spear", count: 1, durability: 120 });
    expect(ironSpears.slots[1]).toEqual({ itemId: "iron_spear", count: 1, durability: 120 });

    // Herbs are non-perishable even if a malformed legacy slot carries spoilAtTick.
    expect(spoilSlotsAt([{ itemId: "herb", count: 2 }], 999999)).toBeNull();
    expect(spoilSlotsAt([{ itemId: "herb", count: 2, spoilAtTick: 1 }], 999999)).toBeNull();
    expect(spoilSlotsAt([{ itemId: "iron_ore", count: 1, spoilAtTick: 1 }], 999999)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// World spawning & offline evolution
// ---------------------------------------------------------------------------

describe("survival mining and herb world generation", () => {
  it("spawns iron_rock and herb nodes deterministically on valid tiles in both spaces", () => {
    const worldA = makeSurvivalWorld();
    const worldB = makeSurvivalWorld();
    expect(newResourcePositions(worldA)).toEqual(newResourcePositions(worldB));

    const expectedCounts: Record<string, Record<string, number>> = {
      [DEFAULT_SPACE]: { iron_rock: 6, herb: 10 },
      [ISLET_SPACE]: { iron_rock: 4, herb: 6 },
    };

    for (const space of [DEFAULT_SPACE, ISLET_SPACE]) {
      const map = resolveSpaceMap(space);
      const spawn =
        space === ISLET_SPACE ? findIsletSpawnPoint() : playerSpawnPosition(SURVIVAL_MAP, 0);
      const portals = worldA
        .findByKind("portal")
        .filter((eid) => worldA.getTransform(eid)?.space === space);

      const occupiedByOthers = new Set<string>();
      for (const eid of worldA.entityIds()) {
        if (worldA.getKind(eid) === "iron_rock" || worldA.getKind(eid) === "herb") continue;
        const transform = worldA.getTransform(eid);
        if (!transform || transform.space !== space) continue;
        occupiedByOthers.add(tileKeyAtPosition(transform.x, transform.y));
      }

      const seenTiles = new Set<string>();
      for (const [kind, expected] of Object.entries(expectedCounts[space]!)) {
        const ids = resourcesInSpace(worldA, kind, space);
        expect(ids).toHaveLength(expected);
        const def = RESOURCE_DEFS[kind as keyof typeof RESOURCE_DEFS];
        for (const eid of ids) {
          expect(worldA.getOwnerKey(eid)).toBeUndefined();
          expect(worldA.getComponent(eid, ResourceNode)).toEqual({
            remaining: def.max,
            respawnAtTick: 0,
          });
          const transform = worldA.getTransform(eid)!;
          expect(transform.space).toBe(space);
          const tx = Math.floor(transform.x);
          const ty = Math.floor(transform.y);
          expect(transform.x).toBe(tx + 0.5);
          expect(transform.y).toBe(ty + 0.5);
          const tile = tileAtPosition(map, transform.x, transform.y);
          expect(tile).toBe(kind === "iron_rock" ? TILE_ROCK : TILE_GRASS);
          expect(isTileWalkable(map, tx, ty)).toBe(true);
          expect(isPositionSafeFromTide(map, transform.x, transform.y, PLAYER_RADIUS)).toBe(true);
          expect(isTileTideFloodedAt(map, tx, ty, 300)).toBe(false);

          // Avoid portals, the spawn area and every other transformed entity tile.
          for (const portalEid of portals) {
            const portal = worldA.getTransform(portalEid)!;
            expect(Math.hypot(transform.x - portal.x, transform.y - portal.y)).toBeGreaterThan(
              1.5,
            );
          }
          expect(Math.hypot(transform.x - spawn.x, transform.y - spawn.y)).toBeGreaterThan(1.5);
          const key = tileKeyAtPosition(transform.x, transform.y);
          expect(seenTiles.has(key)).toBe(false);
          expect(occupiedByOthers.has(key)).toBe(false);
          seenTiles.add(key);
        }
      }
    }
  });

  it("respawns depleted iron_rock/herb nodes offline and keeps herbs unspoiled", () => {
    const world = makeSurvivalWorld();
    const rocks = resourcesInSpace(world, "iron_rock", DEFAULT_SPACE);
    const herbs = resourcesInSpace(world, "herb", DEFAULT_SPACE);
    expect(rocks.length).toBeGreaterThanOrEqual(2);
    expect(herbs.length).toBeGreaterThanOrEqual(2);

    world.setComponent(rocks[0]!, ResourceNode, { remaining: 0, respawnAtTick: 150 });
    world.setComponent(rocks[1]!, ResourceNode, { remaining: 0, respawnAtTick: 500 });
    world.setComponent(herbs[0]!, ResourceNode, { remaining: 0, respawnAtTick: 180 });
    world.setComponent(herbs[1]!, ResourceNode, { remaining: 1, respawnAtTick: 0 });

    const carrier = world.createEntity("player", {
      transform: { x: 32.5, y: 32.5, space: DEFAULT_SPACE },
      components: [
        [
          Inventory,
          {
            slots: [
              { itemId: "herb", count: 2 },
              { itemId: "iron_ore", count: 3 },
              null,
              null,
              null,
              null,
              null,
              null,
            ],
          },
        ],
      ],
    });

    advanceOffline(world, 100, 200);

    expect(world.getComponent(rocks[0]!, ResourceNode)).toEqual({
      remaining: RESOURCE_DEFS.iron_rock.max,
      respawnAtTick: 0,
    });
    expect(world.getComponent(rocks[1]!, ResourceNode)).toEqual({
      remaining: 0,
      respawnAtTick: 500,
    });
    expect(world.getComponent(herbs[0]!, ResourceNode)).toEqual({
      remaining: RESOURCE_DEFS.herb.max,
      respawnAtTick: 0,
    });
    expect(world.getComponent(herbs[1]!, ResourceNode)).toEqual({
      remaining: 1,
      respawnAtTick: 0,
    });
    const inventory = world.getComponent(carrier, Inventory)!;
    expect(inventory.slots[0]).toEqual({ itemId: "herb", count: 2 });
    expect(inventory.slots[1]).toEqual({ itemId: "iron_ore", count: 3 });
  });
});

// ---------------------------------------------------------------------------
// Gathering: herbs & iron rock
// ---------------------------------------------------------------------------

describe("survival herb gathering", () => {
  it("gathers herbs by hand, applies cooldown, depletes and respawns the node", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const node = findResource(world, "herb");
    teleportToEntity(host, aliceEid, node);

    let events = command(host, conn, "gather", {});
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "herb", itemId: "herb", count: 1 },
    });
    const inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "herb")).toBe(1);
    expect(inv.slots[0]).toEqual({ itemId: "herb", count: 1 });
    expect(world.getComponent(node, ResourceNode)).toEqual({ remaining: 1, respawnAtTick: 0 });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick).toBe(1 + 10);

    // Cooldown blocks with no mutation.
    events = command(host, conn, "gather", {});
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "采集冷却中" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(1);
    expect(world.getComponent(node, ResourceNode)?.remaining).toBe(1);

    // Gather at tick 11 depletes the node and schedules respawn at 11 + 400.
    step(host, 8); // tick 10
    expect(host.tick).toBe(10);
    teleportToEntity(host, aliceEid, node);
    events = command(host, conn, "gather", {}); // tick 11
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "herb", itemId: "herb", count: 1 },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(2);
    expect(world.getComponent(node, ResourceNode)).toEqual({
      remaining: 0,
      respawnAtTick: 11 + RESOURCE_DEFS.herb.respawnTicks,
    });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });

    // Explicit depleted target warns without mutation.
    const dueTick = 11 + RESOURCE_DEFS.herb.respawnTicks;
    step(host, 9); // tick 20 (cooldown ready at 21, but depleted check comes after cooldown)
    events = command(host, conn, "gather", { target: node }); // tick 21
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events).some((event) => event.payload?.level === "warn")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(2);

    // Resources system restores at the exact due tick.
    step(host, dueTick - 1 - host.tick); // tick dueTick - 1
    expect(host.tick).toBe(dueTick - 1);
    expect(world.getComponent(node, ResourceNode)?.remaining).toBe(0);
    conn.clear();
    host.step(); // tick dueTick
    expect(world.getComponent(node, ResourceNode)).toEqual({
      remaining: RESOURCE_DEFS.herb.max,
      respawnAtTick: 0,
    });
    expect(conn.events()).toContainEqual({
      name: "resource-respawned",
      payload: { entityId: node, kind: "herb" },
    });
  });
});

describe("survival iron mining", () => {
  it("denies iron_rock without a pickaxe, then crafts/equips pickaxe to gather with wear and break", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const rockA = findResource(world, "iron_rock");
    teleportToEntity(host, aliceEid, rockA);

    // No tool: notice 需要镐, no node/inventory/cooldown mutation.
    let events = command(host, conn, "gather", { target: rockA });
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要镐" },
    });
    expect(world.getComponent(rockA, ResourceNode)?.remaining).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "iron_ore")).toBe(0);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick ?? 0).toBe(0);

    // Wrong tool (axe) is still denied.
    let inv = addItem(createEmptyInventory(), "axe", 1)!;
    setInventory(host, aliceEid, inv.slots);
    events = command(host, conn, "use", { slot: 0 }); // tick 2
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "axe", weapon: null });
    events = command(host, conn, "gather", { target: rockA }); // tick 3
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要镐" },
    });
    expect(world.getComponent(rockA, ResourceNode)?.remaining).toBe(2);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "iron_ore")).toBe(0);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick ?? 0).toBe(0);

    // pickaxe recipe failure is atomic (missing one wood).
    inv = addItem(createEmptyInventory(), "wood", 1)!;
    inv = addItem(inv, "stone", 2)!;
    setInventory(host, aliceEid, inv.slots);
    const beforeFailedCraft = JSON.parse(
      JSON.stringify(world.getComponent(aliceEid, Inventory)),
    );
    events = command(host, conn, "craft", { recipeId: "pickaxe" }); // tick 4
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "材料不足" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeFailedCraft);

    // Craft and equip a pickaxe (80 durability).
    inv = addItem(createEmptyInventory(), "wood", 2)!;
    inv = addItem(inv, "stone", 2)!;
    setInventory(host, aliceEid, inv.slots);
    events = command(host, conn, "craft", { recipeId: "pickaxe" }); // tick 5
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "pickaxe" },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "制作了镐" },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "wood")).toBe(0);
    expect(countItem(inv, "stone")).toBe(0);
    const pickSlot = findSlot(host, aliceEid, "pickaxe");
    expect(pickSlot).toBeGreaterThanOrEqual(0);
    expect(inv.slots[pickSlot]).toEqual({ itemId: "pickaxe", count: 1, durability: 80 });

    events = command(host, conn, "use", { slot: pickSlot }); // tick 6
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "装备了镐" },
    });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "pickaxe", weapon: null });

    // First gather yields iron_ore and wears the pickaxe 80 -> 79.
    teleportToEntity(host, aliceEid, rockA);
    events = command(host, conn, "gather", { target: rockA }); // tick 7
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "iron_rock", itemId: "iron_ore", count: 1 },
    });
    expect(world.getComponent(rockA, ResourceNode)).toEqual({ remaining: 1, respawnAtTick: 0 });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "iron_ore")).toBe(1);
    expect(inv.slots.find((slot) => slot?.itemId === "iron_ore")).toEqual({
      itemId: "iron_ore",
      count: 1,
    });
    expect(inv.slots[pickSlot]).toEqual({ itemId: "pickaxe", count: 1, durability: 79 });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick).toBe(7 + 10);

    // Second gather depletes the node 600 ticks out and wears 79 -> 78.
    waitGatherReady(host, aliceEid);
    expect(host.tick).toBe(16);
    teleportToEntity(host, aliceEid, rockA);
    events = command(host, conn, "gather", { target: rockA }); // tick 17
    expect(events.some((event) => event.name === "gather")).toBe(true);
    expect(world.getComponent(rockA, ResourceNode)).toEqual({
      remaining: 0,
      respawnAtTick: 17 + RESOURCE_DEFS.iron_rock.respawnTicks,
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "iron_ore")).toBe(2);
    expect(inv.slots[pickSlot]).toEqual({ itemId: "pickaxe", count: 1, durability: 78 });

    // Pickaxe at 1 durability breaks after a successful gather.
    const rockB = resourcesInSpace(world, "iron_rock").find(
      (eid) => eid !== rockA && (world.getComponent(eid, ResourceNode)?.remaining ?? 0) > 0,
    )!;
    expect(rockB).toBeDefined();
    setInventory(host, aliceEid, [
      { itemId: "pickaxe", count: 1, durability: 1 },
      { itemId: "iron_ore", count: 2 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    waitGatherReady(host, aliceEid);
    expect(host.tick).toBe(26);
    teleportToEntity(host, aliceEid, rockB);
    events = command(host, conn, "gather", { target: rockB }); // tick 27
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "iron_rock", itemId: "iron_ore", count: 1 },
    });
    expect(events).toContainEqual({
      name: "item-broken",
      payload: { entityId: aliceEid, itemId: "pickaxe", slot: 0 },
    });
    expect(
      notices(events).some(
        (event) =>
          event.payload?.level === "warn" && String(event.payload?.message).includes("镐"),
      ),
    ).toBe(true);
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toBeNull();
    expect(countItem(inv, "iron_ore")).toBe(3);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });
    expect(world.getComponent(rockB, ResourceNode)?.remaining).toBe(1);

    // Legacy pickaxe lacking durability initializes from maxDurability (80 -> 79).
    const rockC = resourcesInSpace(world, "iron_rock").find(
      (eid) => eid !== rockA && eid !== rockB && (world.getComponent(eid, ResourceNode)?.remaining ?? 0) > 0,
    )!;
    expect(rockC).toBeDefined();
    setInventory(host, aliceEid, [
      { itemId: "pickaxe", count: 1 },
      { itemId: "iron_ore", count: 3 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    events = command(host, conn, "use", { slot: 0 }); // tick 28
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "pickaxe", weapon: null });
    waitGatherReady(host, aliceEid);
    expect(host.tick).toBe(36);
    teleportToEntity(host, aliceEid, rockC);
    events = command(host, conn, "gather", { target: rockC }); // tick 37
    expect(events.some((event) => event.name === "gather")).toBe(true);
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "pickaxe", count: 1, durability: 79 });
    expect(countItem(inv, "iron_ore")).toBe(4);
    expect(world.getComponent(rockC, ResourceNode)?.remaining).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Smelting & smithing
// ---------------------------------------------------------------------------

describe("survival smelting and smithing", () => {
  it("smelts iron_ingot only at a lit campfire within range with atomic failures", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = addItem(createEmptyInventory(), "iron_ore", 2)!;
    inv = addItem(inv, "wood", 2)!;
    setInventory(host, aliceEid, inv.slots);
    const snapshot = () =>
      JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));

    // No campfire.
    const before = snapshot();
    let events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 1
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要在点燃的篝火旁" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "iron_ingot")).toBe(0);

    const playerPos = world.getTransform(aliceEid)!;
    const nearCampfire = world.createEntity("campfire", {
      transform: { x: playerPos.x + 1.5, y: playerPos.y, space: DEFAULT_SPACE },
      components: [
        [Campfire, { fuelTicks: 1000, maxFuelTicks: 2400, lit: false }],
      ],
    });
    // Unlit campfire within range is denied.
    events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 2
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要在点燃的篝火旁" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);

    // A lit campfire farther than 3.0 does not help either.
    world.createEntity("campfire", {
      transform: { x: playerPos.x + 3.5, y: playerPos.y, space: DEFAULT_SPACE },
      components: [
        [Campfire, { fuelTicks: 1000, maxFuelTicks: 2400, lit: true }],
      ],
    });
    events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 3
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);

    // Light the nearby campfire: smelting succeeds and consumes 1 ore + 1 wood.
    world.setComponent(nearCampfire, Campfire, {
      fuelTicks: 1000,
      maxFuelTicks: 2400,
      lit: true,
    });
    events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 4
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "iron_ingot" },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "制作了铁锭" },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(inv, "iron_ore")).toBe(1);
    expect(countItem(inv, "wood")).toBe(1);
    expect(countItem(inv, "iron_ingot")).toBe(1);
    expect(inv.slots.find((slot) => slot?.itemId === "iron_ingot")).toEqual({
      itemId: "iron_ingot",
      count: 1,
    });

    // Missing wood: denied atomically.
    setInventory(host, aliceEid, [{ itemId: "iron_ore", count: 1 }, null, null, null, null, null, null, null]);
    let unchanged = snapshot();
    events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 5
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "材料不足" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(unchanged);

    // Missing ore: denied atomically.
    setInventory(host, aliceEid, [{ itemId: "wood", count: 1 }, null, null, null, null, null, null, null]);
    unchanged = snapshot();
    events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 6
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "材料不足" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(unchanged);

    // Full inventory: output cannot fit, inputs are not consumed.
    setInventory(host, aliceEid, [
      { itemId: "iron_ore", count: 1 },
      { itemId: "wood", count: 1 },
      { itemId: "stone", count: 20 },
      { itemId: "stone", count: 20 },
      { itemId: "stone", count: 20 },
      { itemId: "stone", count: 20 },
      { itemId: "stone", count: 20 },
      { itemId: "stone", count: 20 },
    ]);
    unchanged = snapshot();
    events = command(host, conn, "craft", { recipeId: "iron_ingot" }); // tick 7
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(unchanged);
  });

  it("crafts iron_axe and iron_spear with durability and rejects missing inputs atomically", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = addItem(createEmptyInventory(), "iron_ingot", 4)!;
    inv = addItem(inv, "wood", 4)!;
    setInventory(host, aliceEid, inv.slots);

    let events = command(host, conn, "craft", { recipeId: "iron_axe" }); // tick 1
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "iron_axe" },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "制作了铁斧" },
    });
    let current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "iron_ingot")).toBe(2);
    expect(countItem(current, "wood")).toBe(2);
    expect(current.slots.find((slot) => slot?.itemId === "iron_axe")).toEqual({
      itemId: "iron_axe",
      count: 1,
      durability: 200,
    });

    events = command(host, conn, "craft", { recipeId: "iron_spear" }); // tick 2
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "iron_spear" },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "制作了铁矛" },
    });
    current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "iron_ingot")).toBe(0);
    expect(countItem(current, "wood")).toBe(0);
    expect(current.slots.find((slot) => slot?.itemId === "iron_spear")).toEqual({
      itemId: "iron_spear",
      count: 1,
      durability: 120,
    });
    expect(countItem(current, "iron_axe")).toBe(1);

    // Insufficient ingots/wood: atomic failure for both recipes.
    setInventory(host, aliceEid, [
      { itemId: "iron_ingot", count: 1 },
      { itemId: "wood", count: 2 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    const before = JSON.parse(JSON.stringify(world.getComponent(aliceEid, Inventory)));
    for (const recipeId of ["iron_axe", "iron_spear"]) {
      events = command(host, conn, "craft", { recipeId });
      expect(events.some((event) => event.name === "craft")).toBe(false);
      expect(notices(events)).toContainEqual({
        name: "notice",
        payload: { level: "warn", message: "材料不足" },
      });
      expect(world.getComponent(aliceEid, Inventory)).toEqual(before);
    }
  });
});

// ---------------------------------------------------------------------------
// Iron tools & weapons in use
// ---------------------------------------------------------------------------

describe("survival iron tools and weapons", () => {
  it("iron_axe works on trees with 200 durability, wears to break and initializes legacy durability", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const inv = addItem(createEmptyInventory(), "iron_axe", 1)!;
    setInventory(host, aliceEid, inv.slots);
    let events = command(host, conn, "use", { slot: 0 }); // tick 1
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "装备了铁斧" },
    });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "iron_axe", weapon: null });

    const treeA = findResource(world, "tree");
    teleportToEntity(host, aliceEid, treeA);
    events = command(host, conn, "gather", { target: treeA }); // tick 2
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "tree", itemId: "wood", count: 1 },
    });
    expect(world.getComponent(treeA, ResourceNode)?.remaining).toBe(2);
    let current = world.getComponent(aliceEid, Inventory)!;
    expect(countItem(current, "wood")).toBe(1);
    expect(current.slots[0]).toEqual({ itemId: "iron_axe", count: 1, durability: 199 });

    // Iron axe at 1 durability breaks after a successful tree gather.
    setInventory(host, aliceEid, [
      { itemId: "iron_axe", count: 1, durability: 1 },
      { itemId: "wood", count: 1 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    waitGatherReady(host, aliceEid);
    expect(host.tick).toBe(11);
    teleportToEntity(host, aliceEid, treeA);
    events = command(host, conn, "gather", { target: treeA }); // tick 12
    expect(events).toContainEqual({
      name: "gather",
      payload: { entityId: aliceEid, kind: "tree", itemId: "wood", count: 1 },
    });
    expect(events).toContainEqual({
      name: "item-broken",
      payload: { entityId: aliceEid, itemId: "iron_axe", slot: 0 },
    });
    expect(
      notices(events).some(
        (event) =>
          event.payload?.level === "warn" && String(event.payload?.message).includes("铁斧"),
      ),
    ).toBe(true);
    current = world.getComponent(aliceEid, Inventory)!;
    expect(current.slots[0]).toBeNull();
    expect(countItem(current, "wood")).toBe(2);
    expect(world.getComponent(treeA, ResourceNode)?.remaining).toBe(1);
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });

    // Legacy iron_axe without durability initializes from 200 -> 199.
    const treeB = resourcesInSpace(world, "tree").find(
      (eid) => eid !== treeA && (world.getComponent(eid, ResourceNode)?.remaining ?? 0) > 0,
    )!;
    expect(treeB).toBeDefined();
    setInventory(host, aliceEid, [
      { itemId: "iron_axe", count: 1 },
      { itemId: "wood", count: 2 },
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    events = command(host, conn, "use", { slot: 0 }); // tick 13
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: "iron_axe", weapon: null });
    waitGatherReady(host, aliceEid);
    expect(host.tick).toBe(21);
    teleportToEntity(host, aliceEid, treeB);
    events = command(host, conn, "gather", { target: treeB }); // tick 22
    expect(events.some((event) => event.name === "gather")).toBe(true);
    current = world.getComponent(aliceEid, Inventory)!;
    expect(current.slots[0]).toEqual({ itemId: "iron_axe", count: 1, durability: 199 });
    expect(countItem(current, "wood")).toBe(3);
    expect(world.getComponent(treeB, ResourceNode)?.remaining).toBe(2);
  });

  it("iron_spear deals 20 damage with 120 durability, wears to break and initializes legacy durability", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const inv = addItem(createEmptyInventory(), "iron_spear", 1)!;
    setInventory(host, aliceEid, inv.slots);
    let events = command(host, conn, "use", { slot: 0 }); // tick 1
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "装备了铁矛" },
    });
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: "iron_spear" });

    const playerPos = world.getTransform(aliceEid)!;
    const spot = { x: playerPos.x + 1.5, y: playerPos.y };
    const rabbit = spawnEnemy(world, "rabbit", spot.x, spot.y);
    world.setComponent(rabbit, Health, { current: 100, max: 100 });

    events = command(host, conn, "attack", {}); // tick 2
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: rabbit, damage: 20 },
    });
    expect(world.getComponent(rabbit, Health)?.current).toBe(80);
    let current = world.getComponent(aliceEid, Inventory)!;
    expect(current.slots[0]).toEqual({ itemId: "iron_spear", count: 1, durability: 119 });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.attackReadyTick).toBe(2 + 10);

    // Spear at 1 durability breaks after still applying 20 damage.
    setInventory(host, aliceEid, [
      { itemId: "iron_spear", count: 1, durability: 1 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    waitAttackReady(host, aliceEid);
    expect(host.tick).toBe(11);
    world.updateTransform(rabbit, spot);
    world.setComponent(rabbit, Health, { current: 80, max: 100 });
    events = command(host, conn, "attack", {}); // tick 12
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: rabbit, damage: 20 },
    });
    expect(events).toContainEqual({
      name: "item-broken",
      payload: { entityId: aliceEid, itemId: "iron_spear", slot: 0 },
    });
    expect(
      notices(events).some(
        (event) =>
          event.payload?.level === "warn" && String(event.payload?.message).includes("铁矛"),
      ),
    ).toBe(true);
    expect(world.getComponent(rabbit, Health)?.current).toBe(60);
    current = world.getComponent(aliceEid, Inventory)!;
    expect(current.slots[0]).toBeNull();
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: null });

    // Legacy iron_spear without durability initializes from 120 -> 119.
    setInventory(host, aliceEid, [
      { itemId: "iron_spear", count: 1 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    events = command(host, conn, "use", { slot: 0 }); // tick 13
    expect(world.getComponent(aliceEid, Equipment)).toEqual({ tool: null, weapon: "iron_spear" });
    waitAttackReady(host, aliceEid);
    expect(host.tick).toBe(21);
    world.updateTransform(rabbit, spot);
    world.setComponent(rabbit, Health, { current: 60, max: 100 });
    events = command(host, conn, "attack", {}); // tick 22
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: rabbit, damage: 20 },
    });
    expect(world.getComponent(rabbit, Health)?.current).toBe(40);
    current = world.getComponent(aliceEid, Inventory)!;
    expect(current.slots[0]).toEqual({ itemId: "iron_spear", count: 1, durability: 119 });
  });
});

// ---------------------------------------------------------------------------
// Healing herbs
// ---------------------------------------------------------------------------

describe("survival healing herbs", () => {
  it("use consumes one herb, heals health +25 clamped to max and leaves needs unchanged", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setInventory(host, aliceEid, [
      { itemId: "herb", count: 3 },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    world.setComponent(aliceEid, Health, { current: 40, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 20,
      maxHunger: 100,
      thirst: 15,
      maxThirst: 100,
    });

    let events = command(host, conn, "use", { slot: 0 }); // tick 1
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "使用了草药" },
    });
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 65, max: 100 });
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(20 - 0.35 * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(15 - 0.45 * 0.05, 6);
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "herb",
      count: 2,
    });

    events = command(host, conn, "use", { slot: 0 }); // tick 2
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "使用了草药" },
    });
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 90, max: 100 });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toEqual({
      itemId: "herb",
      count: 1,
    });

    // Third use would heal 115 but clamps to max 100 and empties the stack.
    events = command(host, conn, "use", { slot: 0 }); // tick 3
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "使用了草药" },
    });
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(0);
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeLessThan(20);
    expect(needs.thirst).toBeLessThan(15);
  });
});
