import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { World } from "../../src/core/world.js";
import type { GameDefinition } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  addItem,
  CAMPFIRE_INITIAL_FUEL_TICKS,
  CAMPFIRE_MAX_FUEL_TICKS,
  Campfire,
  CORPSE_TTL_TICKS,
  Corpse,
  COLD_HUNGER_MULTIPLIER,
  countItem,
  createEmptyInventory,
  createSurvivalGame,
  Dead,
  EnemyBrain,
  getEnemyDef,
  Health,
  HuntCycle,
  Inventory,
  isEnemyKind,
  isPositionWalkable,
  Needs,
  RABBIT_COUNT,
  RABBIT_FLEE_RADIUS,
  RABBIT_MIN_PER_DAY,
  RABBIT_MIN_SPAWN_DISTANCE,
  RABBIT_SPEED,
  RABBIT_WANDER_RADIUS,
  RAIN_THIRST_MULTIPLIER,
  spawnCenter,
  spawnEnemy,
  Status,
  STORM_THIRST_MULTIPLIER,
  SURVIVAL_MAP,
  survivalGame,
  TILE_FOREST,
  TILE_GRASS,
  TILE_WATER,
  tileAtPosition,
  tileKeyAtPosition,
  Weather,
  weatherForTick,
  WOOD_FUEL_TICKS,
  WorldClock,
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

async function makeHost(
  options: { store?: MemoryWorldStore; worldId?: string; game?: GameDefinition } = {},
): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  const store = options.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: options.game ?? survivalGame,
      worldId: options.worldId ?? "survival-living-world",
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
): Promise<{ host: WorldHost; conn: FakeConnection; aliceEid: number; store: MemoryWorldStore }> {
  const { host, store } = await makeHost();
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  if (options.clearBoars ?? true) {
    const world = host.server.world;
    for (const eid of [...world.findByKind("boar"), ...world.findByKind("wolf")]) {
      if (world.getTransform(eid)?.space === "default") world.destroyEntity(eid);
    }
  }
  return { host, conn, aliceEid, store };
}

function defaultSpaceEntities(world: World, kind: string): number[] {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === "default");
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

function setInventory(host: WorldHost, eid: number, inventory: InventoryComponent): void {
  host.server.world.setComponent(eid, Inventory, inventory);
}

function findPlaceSpot(host: WorldHost, playerEid: number): { x: number; y: number } {
  const world = host.server.world;
  const transform = world.getTransform(playerEid)!;
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const x = transform.x + dx;
      const y = transform.y + dy;
      if (Math.hypot(x - transform.x, y - transform.y) > 3) continue;
      if (!isPositionWalkable(SURVIVAL_MAP, x, y, 0.1)) continue;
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
  for (let dy = -10; dy <= 10; dy += 1) {
    for (let dx = -10; dx <= 10; dx += 1) {
      const x = Math.floor(fromX) + dx + 0.5;
      const y = Math.floor(fromY) + dy + 0.5;
      const d = Math.hypot(x - fromX, y - fromY);
      if (Math.abs(d - targetDistance) > 0.35) continue;
      if (!isPositionWalkable(SURVIVAL_MAP, x, y, 0.3)) continue;
      if (host.server.world.queryRadius("default", x, y, 0.5).length > 0) continue;
      candidates.push({ x, y, score: Math.abs(d - targetDistance) });
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.y - b.y || a.x - b.x);
  if (candidates.length === 0) throw new Error("no walkable spot at distance");
  const best = candidates[0]!;
  return { x: best.x, y: best.y };
}

describe("survival weather schedule and effects", () => {
  it("weatherForTick is deterministic, clear in the first segment and varies across days", () => {
    for (const tick of [0, 1, 150, 299]) {
      expect(weatherForTick(tick)).toBe("clear");
    }
    for (const tick of [0, 300, 599, 600, 840, 900, 1199, 1200, 1500, 2040, 2399, 2400]) {
      expect(weatherForTick(tick)).toBe(weatherForTick(tick));
    }
    expect(weatherForTick(300)).toBe("rain");
    expect(weatherForTick(1500)).toBe("rain");
    expect(weatherForTick(1800)).toBe("overcast");
    expect(weatherForTick(3000)).toBe("storm");

    const dayOne = new Set([
      weatherForTick(300),
      weatherForTick(600),
      weatherForTick(900),
    ]);
    expect(dayOne.size).toBeGreaterThan(1);

    const kinds = new Set<string>();
    for (let tick = 0; tick < 1200 * 10; tick += 100) {
      kinds.add(weatherForTick(tick));
    }
    expect(kinds.size).toBe(4);
    let laterDayStartVaries = false;
    for (let day = 1; day < 10; day += 1) {
      if (weatherForTick(day * 1200) !== "clear") laterDayStartVaries = true;
    }
    expect(laterDayStartVaries).toBe(true);
  });

  it("updates the Weather component and emits weather only when the kind changes", async () => {
    const { host, conn } = await setupAlice();
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;
    expect(world.getComponent(worldEid, Weather)).toEqual({ kind: "clear" });

    conn.clear();
    host.step(); // tick 1
    expect(world.getComponent(worldEid, Weather)).toEqual({ kind: "clear" });
    expect(conn.events().some((event) => event.name === "weather")).toBe(false);

    world.setTick(299);
    conn.clear();
    host.step(); // tick 300 -> rain
    expect(world.getComponent(worldEid, Weather)).toEqual({ kind: "rain" });
    expect(conn.events()).toContainEqual({
      name: "weather",
      payload: { kind: "rain", day: 1, tick: 300 },
    });

    conn.clear();
    host.step(); // tick 301 -> still rain
    expect(conn.events().some((event) => event.name === "weather")).toBe(false);
  });

  it("applies rain/storm thirst multipliers and cold hunger multiplier without regen", async () => {
    const { host, aliceEid } = await setupAlice();
    const world = host.server.world;

    // Rain: cold -> hunger x1.25; rain -> thirst x0.6; no regen.
    world.setTick(299);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // tick 300
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: true, nearFire: false });
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * COLD_HUNGER_MULTIPLIER * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(60 - 0.45 * RAIN_THIRST_MULTIPLIER * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50, 6);

    // Storm (day 3, summer daytime): cold -> hunger x1.25; storm -> thirst x0.5; no regen.
    world.setTick(2999);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // tick 3000
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: true, nearFire: false });
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * COLD_HUNGER_MULTIPLIER * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(60 - 0.45 * STORM_THIRST_MULTIPLIER * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50, 6);

    // Overcast daytime: no cold, base decay and regeneration allowed.
    world.setTick(1799);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // tick 1800
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: false, nearFire: false });
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(60 - 0.45 * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50 + 0.5 * 0.05, 6);
  });

  it("cold at night multiplies hunger and blocks regen; a lit campfire warms, unlit does not", async () => {
    const { host, aliceEid } = await setupAlice();
    const world = host.server.world;
    // Tick 840 is night on day 1; weather segment 2 is clear.
    world.setTick(839);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // tick 840
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: true, nearFire: false });
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * COLD_HUNGER_MULTIPLIER * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(60 - 0.45 * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50, 6);

    const playerPos = world.getTransform(aliceEid)!;
    const campfireEid = world.createEntity("campfire", {
      transform: { x: playerPos.x + 1.5, y: playerPos.y, space: "default" },
      components: [
        [
          Campfire,
          { fuelTicks: 100, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: true },
        ],
      ],
    });
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // tick 841, near lit campfire
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: false, nearFire: true });
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(60 - 0.45 * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50 + 0.5 * 0.05, 6);
    expect(world.getComponent(campfireEid, Campfire)?.fuelTicks).toBe(99);

    // Unlit campfire near the player does not warm.
    world.setComponent(campfireEid, Campfire, {
      fuelTicks: 100,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // tick 842
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: true, nearFire: false });
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * COLD_HUNGER_MULTIPLIER * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50, 6);
  });
});

describe("survival campfire fuel and refueling", () => {
  it("place creates a lit Campfire with initial fuel; fuel burns down and fire-out emits once", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setInventory(host, aliceEid, addItem(createEmptyInventory(), "campfire", 1)!);
    const spot = findPlaceSpot(host, aliceEid);

    conn.clear();
    sendCommand(host, conn, "place", { slot: 0, x: spot.x, y: spot.y });
    host.step(); // tick 1
    const placed = conn.events().find((event) => event.name === "placed");
    expect(placed).toBeDefined();
    const campfireEid = placed!.payload.entityId as number;
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: CAMPFIRE_INITIAL_FUEL_TICKS - 1,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });

    // Campfire entities without the component are ignored by fireSystem.
    const bareCampfire = world.createEntity("campfire", {
      transform: { x: spot.x + 0.5, y: spot.y, space: "default" },
    });

    world.setComponent(campfireEid, Campfire, {
      fuelTicks: 2,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    conn.clear();
    host.step(); // tick 2: 2 -> 1
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: 1,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    expect(conn.events().some((event) => event.name === "fire-out")).toBe(false);

    host.step(); // tick 3: 1 -> 0, extinguish
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    expect(conn.events()).toContainEqual({
      name: "fire-out",
      payload: { entityId: campfireEid },
    });
    expect(world.hasEntity(campfireEid)).toBe(true);
    expect(world.getComponent(bareCampfire, Campfire)).toBeUndefined();

    // No repeated fire-out on later ticks.
    conn.clear();
    host.step(); // tick 4
    expect(conn.events().some((event) => event.name === "fire-out")).toBe(false);
    expect(world.getComponent(campfireEid, Campfire)?.lit).toBe(false);

    // A zero-fuel fire flagged lit is repaired once, with a single event.
    world.setComponent(campfireEid, Campfire, {
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    conn.clear();
    host.step(); // tick 5
    expect(world.getComponent(campfireEid, Campfire)?.lit).toBe(false);
    expect(conn.events()).toContainEqual({
      name: "fire-out",
      payload: { entityId: campfireEid },
    });
    conn.clear();
    host.step(); // tick 6
    expect(conn.events().some((event) => event.name === "fire-out")).toBe(false);
  });

  it("unlit campfires cannot cook; refuel consumes wood, relights, clamps and fails atomically", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    let inv = createEmptyInventory();
    inv = addItem(inv, "raw_meat", 2)!;
    inv = addItem(inv, "wood", 2)!;
    setInventory(host, aliceEid, inv);
    const campfireEid = world.createEntity("campfire", {
      transform: { x: player.x + 1.5, y: player.y, space: "default" },
      components: [
        [
          Campfire,
          { fuelTicks: 300, maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS, lit: false },
        ],
      ],
    });

    // Unlit campfire cannot be used as a cooking station.
    let events = command(host, conn, "craft", { recipeId: "cooked_meat" }); // tick 1
    expect(events.some((event) => event.name === "craft")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要在点燃的篝火旁" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_meat")).toBe(2);
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: 299,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });

    // Refuel with no payload: consumes 1 wood, adds fuel, relights.
    events = command(host, conn, "refuel"); // tick 2
    expect(events).toContainEqual({
      name: "refueled",
      payload: {
        entityId: campfireEid,
        fuelTicks: 299 + WOOD_FUEL_TICKS,
        by: aliceEid,
      },
    });
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: 299 + WOOD_FUEL_TICKS - 1,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(1);
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);

    // Now lit: cooking works on the next tick.
    events = command(host, conn, "craft", { recipeId: "cooked_meat" }); // tick 3
    expect(events).toContainEqual({
      name: "craft",
      payload: { entityId: aliceEid, recipeId: "cooked_meat" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "cooked_meat")).toBe(1);

    // Clamped to max fuel; extra payload fields are ignored.
    world.setComponent(campfireEid, Campfire, {
      fuelTicks: CAMPFIRE_MAX_FUEL_TICKS - 100,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    events = command(host, conn, "refuel", { ignored: true }); // tick 4
    expect(events).toContainEqual({
      name: "refueled",
      payload: {
        entityId: campfireEid,
        fuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
        by: aliceEid,
      },
    });
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: CAMPFIRE_MAX_FUEL_TICKS - 1,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(0);

    // Failed refuel without wood: atomic, no fire relit, no event.
    world.setComponent(campfireEid, Campfire, {
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });
    events = command(host, conn, "refuel"); // tick 5
    expect(events.some((event) => event.name === "refueled")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "没有木头" },
    });
    expect(world.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: 0,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: false,
    });

    // Failed refuel without a campfire nearby: wood is untouched.
    world.destroyEntity(campfireEid);
    setInventory(host, aliceEid, addItem(createEmptyInventory(), "wood", 1)!);
    events = command(host, conn, "refuel"); // tick 6
    expect(events.some((event) => event.name === "refueled")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有篝火" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(1);
  });
});

describe("survival corpses and looting", () => {
  it("death with items spawns a corpse copy and clears inventory; empty death spawns none", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 3)!;
    inv = addItem(inv, "berry", 2)!;
    setInventory(host, aliceEid, inv);
    const savedSlots = JSON.parse(
      JSON.stringify(world.getComponent(aliceEid, Inventory)!.slots),
    );
    const deathTransform = world.getTransform(aliceEid)!;

    world.setComponent(aliceEid, Health, { current: 0.05, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    conn.clear();
    host.step(); // tick 1
    const corpses = world.findByKind("corpse");
    expect(corpses).toHaveLength(1);
    const corpseEid = corpses[0]!;
    expect(world.getOwnerKey(corpseEid)).toBeUndefined();
    expect(world.getTransform(corpseEid)).toEqual({ ...deathTransform });
    expect(world.getComponent(corpseEid, Corpse)).toEqual({
      name: "alice",
      items: savedSlots,
      expiresAtTick: 1 + CORPSE_TTL_TICKS,
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(createEmptyInventory());
    expect(world.getComponent(aliceEid, Dead)).toEqual({ respawnAtTick: 1 + 60 });
    expect(conn.events()).toContainEqual({
      name: "corpse-spawned",
      payload: {
        entityId: corpseEid,
        ownerEntityId: aliceEid,
        x: deathTransform.x,
        y: deathTransform.y,
      },
    });
    expect(conn.events()).toContainEqual({
      name: "player-died",
      payload: { entityId: aliceEid },
    });

    // Empty inventory death leaves no corpse and emits no corpse-spawned.
    const empty = await setupAlice();
    const emptyWorld = empty.host.server.world;
    emptyWorld.setComponent(empty.aliceEid, Health, { current: 0.05, max: 100 });
    emptyWorld.setComponent(empty.aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    empty.conn.clear();
    empty.host.step();
    expect(emptyWorld.findByKind("corpse")).toHaveLength(0);
    expect(empty.conn.events().some((event) => event.name === "corpse-spawned")).toBe(false);
    expect(empty.conn.events().some((event) => event.name === "player-died")).toBe(true);
  });

  it("loot transfers all fitting items, splits stacks, leaves remainders and destroys emptied corpses", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    const corpseEid = world.createEntity("corpse", {
      transform: { x: playerPos.x + 1.0, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "bob",
            items: [
              { itemId: "wood", count: 25 },
              { itemId: "berry", count: 2 },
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

    let events = command(host, conn, "loot", {}); // tick 1
    expect(events).toContainEqual({
      name: "looted",
      payload: { entityId: corpseEid, by: aliceEid, taken: 27, remaining: 0 },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    let inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "wood", count: 20 });
    expect(inv.slots[1]).toEqual({ itemId: "wood", count: 5 });
    expect(inv.slots[2]).toEqual({ itemId: "berry", count: 2, spoilAtTick: 601 });
    expect(world.hasEntity(corpseEid)).toBe(false);

    // Partial transfer fills existing stack room, leaves remainder in corpse.
    let full = createEmptyInventory();
    full = addItem(full, "wood", 18)!;
    for (let i = 0; i < 7; i += 1) full = addItem(full, "berry", 10)!;
    setInventory(host, aliceEid, full);
    const corpse2 = world.createEntity("corpse", {
      transform: { x: playerPos.x + 0.5, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "cara",
            items: [
              { itemId: "wood", count: 5 },
              null,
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
    events = command(host, conn, "loot", {}); // tick 2
    expect(events).toContainEqual({
      name: "looted",
      payload: { entityId: corpse2, by: aliceEid, taken: 2, remaining: 3 },
    });
    expect(world.hasEntity(corpse2)).toBe(true);
    expect(world.getComponent(corpse2, Corpse)?.items[0]).toEqual({
      itemId: "wood",
      count: 3,
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[0]).toEqual({ itemId: "wood", count: 20 });
    expect(inv.slots.slice(1).every((slot) => slot?.itemId === "berry" && slot.count === 10)).toBe(
      true,
    );

    // Free a slot and loot the remainder: corpse is destroyed when emptied.
    const freed = JSON.parse(JSON.stringify(inv)) as InventoryComponent;
    freed.slots[1] = null;
    setInventory(host, aliceEid, freed);
    events = command(host, conn, "loot", {}); // tick 3
    expect(events).toContainEqual({
      name: "looted",
      payload: { entityId: corpse2, by: aliceEid, taken: 3, remaining: 0 },
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    expect(inv.slots[1]).toEqual({ itemId: "wood", count: 3 });
    expect(world.hasEntity(corpse2)).toBe(false);
  });

  it("loot with a full inventory leaves the corpse unchanged and sends a notice", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    let full = createEmptyInventory();
    for (let i = 0; i < 8; i += 1) full = addItem(full, "berry", 10)!;
    setInventory(host, aliceEid, full);
    const corpseEid = world.createEntity("corpse", {
      transform: { x: playerPos.x + 0.5, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "bob",
            items: [{ itemId: "wood", count: 5 }, null, null, null, null, null, null, null],
            expiresAtTick: 5000,
          },
        ],
      ],
    });
    const beforeCorpse = JSON.parse(
      JSON.stringify(world.getComponent(corpseEid, Corpse)),
    );
    const events = command(host, conn, "loot", {}); // tick 1
    expect(events.some((event) => event.name === "looted")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(full);
    expect(world.getComponent(corpseEid, Corpse)).toEqual(beforeCorpse);
    expect(world.hasEntity(corpseEid)).toBe(true);
  });

  it("loot enforces range and space checks", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    const farCorpse = world.createEntity("corpse", {
      transform: { x: playerPos.x + 2.0, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "far",
            items: [{ itemId: "wood", count: 1 }, null, null, null, null, null, null, null],
            expiresAtTick: 5000,
          },
        ],
      ],
    });
    let events = command(host, conn, "loot", {}); // tick 1
    expect(events.some((event) => event.name === "looted")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有可搜刮的遗体" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(createEmptyInventory());
    expect(world.hasEntity(farCorpse)).toBe(true);

    const nearCorpse = world.createEntity("corpse", {
      transform: { x: playerPos.x + 1.4, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "near",
            items: [{ itemId: "wood", count: 2 }, null, null, null, null, null, null, null],
            expiresAtTick: 5000,
          },
        ],
      ],
    });
    events = command(host, conn, "loot", {}); // tick 2
    expect(events).toContainEqual({
      name: "looted",
      payload: { entityId: nearCorpse, by: aliceEid, taken: 2, remaining: 0 },
    });
    expect(world.hasEntity(farCorpse)).toBe(true);

    // Corpse in another space at the player's position is ignored.
    const otherSpaceCorpse = world.createEntity("corpse", {
      transform: { x: playerPos.x, y: playerPos.y, space: "other" },
      components: [
        [
          Corpse,
          {
            name: "elsewhere",
            items: [{ itemId: "stone", count: 1 }, null, null, null, null, null, null, null],
            expiresAtTick: 5000,
          },
        ],
      ],
    });
    events = command(host, conn, "loot", {}); // tick 3
    expect(events.some((event) => event.name === "looted")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "附近没有可搜刮的遗体" },
    });
    expect(world.hasEntity(otherSpaceCorpse)).toBe(true);
  });

  it("corpses expire exactly at expiresAtTick with corpse-expired", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const playerPos = world.getTransform(aliceEid)!;
    const corpseEid = world.createEntity("corpse", {
      transform: { x: playerPos.x + 1.0, y: playerPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "timed",
            items: [{ itemId: "wood", count: 1 }, null, null, null, null, null, null, null],
            expiresAtTick: 5,
          },
        ],
      ],
    });
    step(host, 4); // tick 4
    expect(host.tick).toBe(4);
    expect(world.hasEntity(corpseEid)).toBe(true);
    expect(conn.events().some((event) => event.name === "corpse-expired")).toBe(false);

    conn.clear();
    host.step(); // tick 5
    expect(world.hasEntity(corpseEid)).toBe(false);
    expect(conn.events()).toContainEqual({
      name: "corpse-expired",
      payload: { entityId: corpseEid },
    });

    conn.clear();
    host.step(); // tick 6: no repeat event
    expect(conn.events().some((event) => event.name === "corpse-expired")).toBe(false);
  });
});

describe("survival rabbits", () => {
  it("spawns deterministic passive rabbits on grass/forest away from spawn, resources and boars", async () => {
    const { host: hostA } = await makeHost({ worldId: "rabbits-a" });
    const { host: hostB } = await makeHost({ worldId: "rabbits-b" });
    const worldA = hostA.server.world;
    const worldB = hostB.server.world;
    const rabbitIds = defaultSpaceEntities(worldA, "rabbit");
    expect(rabbitIds).toHaveLength(RABBIT_COUNT);
    expect(defaultSpaceEntities(worldA, "boar")).toHaveLength(6);
    expect(worldA.findByKind("wolf")).toHaveLength(0);

    const spawn = spawnCenter(SURVIVAL_MAP);
    const otherTiles = new Set<string>();
    for (const eid of worldA.entityIds()) {
      if (worldA.getKind(eid) === "rabbit") continue;
      const transform = worldA.getTransform(eid);
      if (transform && transform.space === "default") {
        otherTiles.add(tileKeyAtPosition(transform.x, transform.y));
      }
    }
    const rabbitTiles = new Set<string>();
    for (const eid of rabbitIds) {
      expect(worldA.getOwnerKey(eid)).toBeUndefined();
      expect(worldA.getComponent(eid, Health)).toEqual({ current: 10, max: 10 });
      expect(worldA.getComponent(eid, EnemyBrain)).toBeDefined();
      const transform = worldA.getTransform(eid)!;
      expect(transform.space).toBe("default");
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(SURVIVAL_MAP, transform.x, transform.y),
      );
      expect(Math.hypot(transform.x - spawn.x, transform.y - spawn.y)).toBeGreaterThanOrEqual(
        RABBIT_MIN_SPAWN_DISTANCE,
      );
      const key = tileKeyAtPosition(transform.x, transform.y);
      expect(rabbitTiles.has(key)).toBe(false);
      rabbitTiles.add(key);
      expect(otherTiles.has(key)).toBe(false);
      expect(transform).toEqual(worldB.getTransform(eid));
    }
    expect(getEnemyDef("rabbit")).toMatchObject({ kind: "rabbit", health: 10, damage: 0 });
    expect(isEnemyKind("rabbit")).toBe(true);
  });

  it("rabbits flee directly away from nearby players and stay walkable", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const rabbitEid = world.findByKind("rabbit")[0]!;
    const player = world.getTransform(aliceEid)!;
    const spot = findWalkableSpotAtDistance(host, player.x, player.y, 2.0);
    world.updateTransform(rabbitEid, { x: spot.x, y: spot.y });
    world.setComponent(rabbitEid, EnemyBrain, {
      targetEid: null,
      attackReadyTick: 0,
      wanderX: 0,
      wanderY: 0,
      nextWanderTick: 0,
      homeX: spot.x,
      homeY: spot.y,
    });
    const beforeDistance = Math.hypot(spot.x - player.x, spot.y - player.y);

    conn.clear();
    host.step(); // tick 1
    const after = world.getTransform(rabbitEid)!;
    const afterDistance = Math.hypot(after.x - player.x, after.y - player.y);
    expect(world.getComponent(rabbitEid, EnemyBrain)?.targetEid).toBe(aliceEid);
    expect(afterDistance).toBeGreaterThan(beforeDistance);
    expect(afterDistance).toBeLessThanOrEqual(beforeDistance + RABBIT_SPEED * 0.05 + 1e-6);
    expect(tileAtPosition(SURVIVAL_MAP, after.x, after.y)).not.toBe(TILE_WATER);
    expect(isPositionWalkable(SURVIVAL_MAP, after.x, after.y, 0.3)).toBe(true);
    expect(world.getComponent(aliceEid, Health)?.current).toBe(100);
    expect(conn.events().some((event) => event.name === "hit")).toBe(false);

    // Beyond the flee radius the rabbit does not target the player.
    const farSpot = findWalkableSpotAtDistance(host, player.x, player.y, 5.0);
    world.updateTransform(rabbitEid, { x: farSpot.x, y: farSpot.y });
    world.setComponent(rabbitEid, EnemyBrain, {
      targetEid: null,
      attackReadyTick: 0,
      wanderX: 0,
      wanderY: 0,
      nextWanderTick: 999999,
      homeX: farSpot.x,
      homeY: farSpot.y,
    });
    host.step(); // tick 2
    expect(world.getComponent(rabbitEid, EnemyBrain)?.targetEid).toBeNull();
    expect(
      Math.hypot(
        world.getTransform(rabbitEid)!.x - player.x,
        world.getTransform(rabbitEid)!.y - player.y,
      ),
    ).toBeGreaterThan(RABBIT_FLEE_RADIUS);
  });

  it("boars and wolves do not target rabbits", async () => {
    const { host, aliceEid } = await setupAlice({ clearBoars: false });
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;
    world.setTick(850); // night so a test wolf is kept
    world.setComponent(worldEid, HuntCycle, { lastNightDay: 1, lastDay: 1, lastBoarDay: 1 });
    const player = world.getTransform(aliceEid)!;
    const boarEid = world.findByKind("boar")[0]!;
    const boarSpot = findWalkableSpotAtDistance(host, player.x, player.y, 8.0);
    world.updateTransform(boarEid, boarSpot);
    const wolfSpot = findWalkableSpotAtDistance(host, player.x, player.y, 12.0);
    const wolfEid = spawnEnemy(world, "wolf", wolfSpot.x, wolfSpot.y);
    const rabbitEid = world.findByKind("rabbit")[0]!;
    world.updateTransform(rabbitEid, { x: boarSpot.x + 0.1, y: boarSpot.y });

    host.step(); // tick 1
    expect(world.getComponent(boarEid, EnemyBrain)?.targetEid).toBeNull();
    expect(world.getComponent(wolfEid, EnemyBrain)?.targetEid).toBeNull();
    expect(world.hasEntity(rabbitEid)).toBe(true);
    expect(world.getComponent(rabbitEid, Health)?.current).toBe(10);
  });

  it("rabbits wander deterministically within radius of home and stay walkable", async () => {
    const { host: hostA } = await makeHost({ worldId: "wander-a" });
    const { host: hostB } = await makeHost({ worldId: "wander-b" });
    const worldA = hostA.server.world;
    const worldB = hostB.server.world;
    const rabbitIds = defaultSpaceEntities(worldA, "rabbit");
    const initial = rabbitIds.map((eid) => ({ ...worldA.getTransform(eid)! }));
    step(hostA, 200);
    step(hostB, 200);

    let movedAny = false;
    for (let i = 0; i < rabbitIds.length; i += 1) {
      const eid = rabbitIds[i]!;
      const transform = worldA.getTransform(eid)!;
      const brain = worldA.getComponent(eid, EnemyBrain)!;
      expect(brain.homeX).toBeCloseTo(initial[i]!.x, 5);
      expect(brain.homeY).toBeCloseTo(initial[i]!.y, 5);
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).not.toBe(TILE_WATER);
      expect(isPositionWalkable(SURVIVAL_MAP, transform.x, transform.y, 0.3)).toBe(true);
      expect(
        Math.hypot(transform.x - brain.homeX, transform.y - brain.homeY),
      ).toBeLessThanOrEqual(RABBIT_WANDER_RADIUS + 1e-6);
      expect(transform).toEqual(worldB.getTransform(eid));
      if (Math.hypot(transform.x - initial[i]!.x, transform.y - initial[i]!.y) > 0.2) {
        movedAny = true;
      }
    }
    expect(movedAny).toBe(true);
  });

  it("player attack kills rabbits, emits hit/defeated and drops raw_meat", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const rabbitEid = world.findByKind("rabbit")[0]!;
    const player = world.getTransform(aliceEid)!;
    const spot = findWalkableSpotAtDistance(host, player.x, player.y, 1.5);
    world.updateTransform(rabbitEid, { x: spot.x, y: spot.y });
    world.setComponent(rabbitEid, EnemyBrain, {
      targetEid: null,
      attackReadyTick: 0,
      wanderX: 0,
      wanderY: 0,
      nextWanderTick: 999999,
      homeX: spot.x,
      homeY: spot.y,
    });

    let events = command(host, conn, "attack", {}); // tick 1
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: rabbitEid, damage: 3 },
    });
    expect(world.getComponent(rabbitEid, Health)).toEqual({ current: 7, max: 10 });

    // Wait out cooldown, bring the rabbit back in range, finish it.
    world.setComponent(rabbitEid, Health, { current: 3, max: 10 });
    step(host, 9); // tick 10
    world.updateTransform(rabbitEid, { x: spot.x, y: spot.y });
    world.setComponent(rabbitEid, EnemyBrain, {
      targetEid: null,
      attackReadyTick: 0,
      wanderX: 0,
      wanderY: 0,
      nextWanderTick: 999999,
      homeX: spot.x,
      homeY: spot.y,
    });
    events = command(host, conn, "attack", {}); // tick 11
    expect(events).toContainEqual({
      name: "hit",
      payload: { by: aliceEid, target: rabbitEid, damage: 3 },
    });
    expect(events).toContainEqual({
      name: "defeated",
      payload: { by: aliceEid, kind: "rabbit", x: spot.x, y: spot.y },
    });
    expect(world.hasEntity(rabbitEid)).toBe(false);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_meat")).toBe(1);
    expect(defaultSpaceEntities(world, "rabbit")).toHaveLength(RABBIT_COUNT - 1);
  });

  it("replenishes rabbits to the daily minimum with rabbits-returned and deterministic spawns", async () => {
    const setupDay = async (worldId: string) => {
      const { host } = await makeHost({ worldId });
      const conn = new FakeConnection(`conn-${worldId}`);
      const aliceEid = join(host, conn, "alice");
      const world = host.server.world;
      for (const eid of defaultSpaceEntities(world, "boar")) world.destroyEntity(eid);
      const rabbits = defaultSpaceEntities(world, "rabbit");
      const kept = rabbits.slice(0, RABBIT_COUNT - 4);
      for (const eid of rabbits.slice(RABBIT_COUNT - 4)) world.destroyEntity(eid);
      world.setTick(1199);
      return { host, conn, world, aliceEid, kept };
    };
    const a = await setupDay("replenish-a");
    const b = await setupDay("replenish-b");

    a.conn.clear();
    a.host.step(); // tick 1200, day 2
    expect(defaultSpaceEntities(a.world, "rabbit")).toHaveLength(RABBIT_MIN_PER_DAY);
    const worldEid = a.world.findByKind("world")[0]!;
    expect(a.world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    expect(a.conn.events()).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 2, spawned: RABBIT_MIN_PER_DAY - (RABBIT_COUNT - 4), space: "default" },
    });

    b.host.step();
    const idsA = defaultSpaceEntities(a.world, "rabbit");
    const idsB = defaultSpaceEntities(b.world, "rabbit");
    expect(idsA).toEqual(idsB);
    for (const eid of idsA) {
      expect(a.world.getTransform(eid)).toEqual(b.world.getTransform(eid));
    }

    const playerPos = a.world.getTransform(a.aliceEid)!;
    const newIds = idsA.filter((eid) => !a.kept.includes(eid));
    expect(newIds).toHaveLength(RABBIT_MIN_PER_DAY - (RABBIT_COUNT - 4));
    for (const eid of newIds) {
      const transform = a.world.getTransform(eid)!;
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(SURVIVAL_MAP, transform.x, transform.y),
      );
      expect(Math.hypot(transform.x - playerPos.x, transform.y - playerPos.y)).toBeGreaterThanOrEqual(
        8,
      );
    }

    // Same day below minimum does not respawn again.
    for (const eid of defaultSpaceEntities(a.world, "rabbit")) a.world.destroyEntity(eid);
    a.conn.clear();
    a.host.step(); // tick 1201
    expect(defaultSpaceEntities(a.world, "rabbit")).toHaveLength(0);
    expect(a.conn.events().some((event) => event.name === "rabbits-returned")).toBe(false);

    // Next day replenishes again.
    a.world.setTick(2399);
    a.conn.clear();
    a.host.step(); // tick 2400, day 3
    expect(defaultSpaceEntities(a.world, "rabbit")).toHaveLength(RABBIT_MIN_PER_DAY);
    expect(a.conn.events()).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: RABBIT_MIN_PER_DAY, space: "default" },
    });
  });
});

describe("survival living-world persistence", () => {
  it("restores Weather, Campfire, rabbits and recomputes Status without a duplicate weather event", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "living-persist" });
    const conn1 = new FakeConnection("c1");
    const aliceEid = join(host1, conn1, "alice");
    const world1 = host1.server.world;
    const worldEid1 = world1.findByKind("world")[0]!;
    for (const eid of [...world1.findByKind("boar"), ...world1.findByKind("wolf")]) {
      world1.destroyEntity(eid);
    }

    world1.setComponent(
      aliceEid,
      Inventory,
      addItem(createEmptyInventory(), "campfire", 1)!,
    );
    const spot = findPlaceSpot(host1, aliceEid);
    world1.setTick(299);
    conn1.clear();
    sendCommand(host1, conn1, "place", { slot: 0, x: spot.x, y: spot.y });
    host1.step(); // tick 300: place, weather turns rain, fire burns to 1199
    step(host1, 5); // tick 305
    const campfireEid = world1.findByKind("campfire")[0]!;
    const savedFire = world1.getComponent(campfireEid, Campfire)!;
    const savedHunt = world1.getComponent(worldEid1, HuntCycle);
    const savedRabbits = defaultSpaceEntities(world1, "rabbit").map((eid) => ({
      id: eid,
      transform: { ...world1.getTransform(eid)! },
    }));
    expect(world1.getComponent(worldEid1, Weather)).toEqual({ kind: "rain" });
    expect(savedFire).toEqual({
      fuelTicks: CAMPFIRE_INITIAL_FUEL_TICKS - 1 - 5,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    expect(savedHunt).toEqual({ lastNightDay: 0, lastDay: 1, lastBoarDay: 1 });
    expect(savedRabbits).toHaveLength(RABBIT_COUNT);
    expect(world1.getComponent(aliceEid, Status)).toEqual({ cold: false, nearFire: true });

    await host1.saveNow();
    const raw = await store.load("living-persist");
    expect(raw).not.toBeNull();
    const rawEntities = raw!.entities as Array<Record<string, any>>;
    const rawPlayer = rawEntities.find((entity) => entity.id === aliceEid)!;
    expect(rawPlayer.components).not.toHaveProperty("Status");
    expect(rawPlayer.components).not.toHaveProperty("ActionCooldowns");
    expect(rawPlayer.components).toHaveProperty("Inventory");
    const rawCampfire = rawEntities.find((entity) => entity.id === campfireEid)!;
    expect(rawCampfire.components.Campfire).toEqual(savedFire);
    const rawWorld = rawEntities.find((entity) => entity.kind === "world")!;
    expect(rawWorld.components.Weather).toEqual({ kind: "rain" });
    expect(rawWorld.components.HuntCycle).toEqual(savedHunt);
    expect(
      rawEntities.filter(
        (entity) => entity.kind === "rabbit" && entity.transform?.space === "default",
      ),
    ).toHaveLength(RABBIT_COUNT);

    const { host: host2 } = await makeHost({
      store,
      worldId: "living-persist",
      game: createSurvivalGame(),
    });
    expect(host2.tick).toBe(305);
    const world2 = host2.server.world;
    const worldEid2 = world2.findByKind("world")[0]!;
    expect(world2.getComponent(worldEid2, Weather)).toEqual({ kind: "rain" });
    expect(world2.getComponent(campfireEid, Campfire)).toEqual(savedFire);
    expect(world2.getComponent(worldEid2, HuntCycle)).toEqual(savedHunt);
    expect(world2.getComponent(aliceEid, Status)).toBeUndefined();
    for (const rabbit of savedRabbits) {
      expect(world2.getTransform(rabbit.id)).toEqual(rabbit.transform);
      expect(world2.getComponent(rabbit.id, Health)).toEqual({ current: 10, max: 10 });
      expect(world2.getComponent(rabbit.id, EnemyBrain)).toBeUndefined();
    }

    const conn2 = new FakeConnection("c2");
    join(host2, conn2, "alice");
    conn2.clear();
    host2.step(); // tick 306
    expect(world2.getComponent(campfireEid, Campfire)).toEqual({
      fuelTicks: savedFire.fuelTicks - 1,
      maxFuelTicks: CAMPFIRE_MAX_FUEL_TICKS,
      lit: true,
    });
    expect(world2.getComponent(aliceEid, Status)).toEqual({ cold: false, nearFire: true });
    expect(conn2.events().some((event) => event.name === "weather")).toBe(false);
    expect(conn2.events().some((event) => event.name === "map")).toBe(true);
    for (const rabbit of savedRabbits) {
      const brain = world2.getComponent(rabbit.id, EnemyBrain);
      expect(brain).toBeDefined();
      expect(brain!.homeX).toBeCloseTo(rabbit.transform.x, 5);
      expect(brain!.homeY).toBeCloseTo(rabbit.transform.y, 5);
    }
  });

  it("restores HuntCycle.lastDay and does not duplicate same-day rabbit replenishment", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "rabbit-persist" });
    const conn1 = new FakeConnection("c1");
    join(host1, conn1, "alice");
    const world1 = host1.server.world;
    const worldEid1 = world1.findByKind("world")[0]!;
    for (const eid of defaultSpaceEntities(world1, "boar")) world1.destroyEntity(eid);
    for (const eid of defaultSpaceEntities(world1, "rabbit")) world1.destroyEntity(eid);
    world1.setTick(1199);
    host1.step(); // tick 1200, day 2 -> spawns 8
    expect(defaultSpaceEntities(world1, "rabbit")).toHaveLength(RABBIT_MIN_PER_DAY);
    expect(world1.getComponent(worldEid1, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    for (const eid of defaultSpaceEntities(world1, "rabbit")) world1.destroyEntity(eid);
    await host1.saveNow();

    const { host: host2 } = await makeHost({
      store,
      worldId: "rabbit-persist",
      game: createSurvivalGame(),
    });
    expect(host2.tick).toBe(1200);
    const world2 = host2.server.world;
    const worldEid2 = world2.findByKind("world")[0]!;
    expect(world2.getComponent(worldEid2, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    const conn2 = new FakeConnection("c2");
    join(host2, conn2, "alice");
    conn2.clear();
    host2.step(); // tick 1201, same day: no replenish
    expect(defaultSpaceEntities(world2, "rabbit")).toHaveLength(0);
    expect(conn2.events().some((event) => event.name === "rabbits-returned")).toBe(false);

    world2.setTick(2399);
    conn2.clear();
    host2.step(); // tick 2400, day 3
    expect(defaultSpaceEntities(world2, "rabbit")).toHaveLength(RABBIT_MIN_PER_DAY);
    expect(conn2.events()).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: RABBIT_MIN_PER_DAY, space: "default" },
    });
  });

  it("restores corpses with items and expiry; restored corpses can be looted and still expire", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "corpse-persist" });
    const conn1 = new FakeConnection("c1");
    const aliceEid = join(host1, conn1, "alice");
    const world1 = host1.server.world;
    for (const eid of [...world1.findByKind("boar"), ...world1.findByKind("wolf")]) {
      world1.destroyEntity(eid);
    }
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 3)!;
    inv = addItem(inv, "berry", 1)!;
    world1.setComponent(aliceEid, Inventory, inv);
    const deathPos = world1.getTransform(aliceEid)!;
    world1.setComponent(aliceEid, Health, { current: 0.05, max: 100 });
    world1.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    host1.step(); // tick 1: alice dies, corpse expires at 1201
    const corpseEid = world1.findByKind("corpse")[0]!;
    const savedCorpse = world1.getComponent(corpseEid, Corpse)!;
    expect(savedCorpse.expiresAtTick).toBe(1 + CORPSE_TTL_TICKS);
    const shortCorpseEid = world1.createEntity("corpse", {
      transform: { x: deathPos.x + 10, y: deathPos.y, space: "default" },
      components: [
        [
          Corpse,
          {
            name: "far",
            items: [{ itemId: "stone", count: 1 }, null, null, null, null, null, null, null],
            expiresAtTick: 8,
          },
        ],
      ],
    });
    step(host1, 4); // tick 5
    await host1.saveNow();

    const { host: host2 } = await makeHost({
      store,
      worldId: "corpse-persist",
      game: createSurvivalGame(),
    });
    expect(host2.tick).toBe(5);
    const world2 = host2.server.world;
    expect(world2.getComponent(corpseEid, Corpse)).toEqual(savedCorpse);
    expect(world2.getComponent(shortCorpseEid, Corpse)?.expiresAtTick).toBe(8);
    expect(world2.getComponent(aliceEid, Dead)).toEqual({ respawnAtTick: 61 });

    const conn2 = new FakeConnection("bob");
    const bobEid = join(host2, conn2, "bob");
    world2.updateTransform(bobEid, { x: deathPos.x, y: deathPos.y });
    conn2.clear();
    sendCommand(host2, conn2, "loot", {});
    host2.step(); // tick 6: loot restored corpse
    expect(world2.hasEntity(corpseEid)).toBe(false);
    expect(countItem(world2.getComponent(bobEid, Inventory)!, "wood")).toBe(3);
    expect(countItem(world2.getComponent(bobEid, Inventory)!, "berry")).toBe(1);
    expect(conn2.events()).toContainEqual({
      name: "looted",
      payload: { entityId: corpseEid, by: bobEid, taken: 4, remaining: 0 },
    });

    // Restored short-TTL corpse expires exactly at its restored tick.
    expect(world2.hasEntity(shortCorpseEid)).toBe(true);
    host2.step(); // tick 7
    expect(world2.hasEntity(shortCorpseEid)).toBe(true);
    expect(conn2.events().some((event) => event.name === "corpse-expired")).toBe(false);
    host2.step(); // tick 8
    expect(world2.hasEntity(shortCorpseEid)).toBe(false);
    expect(conn2.events()).toContainEqual({
      name: "corpse-expired",
      payload: { entityId: shortCorpseEid },
    });
  });
});
