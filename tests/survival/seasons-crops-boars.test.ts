import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { silentLogger } from "../../src/core/logger.js";
import { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  ALL_COMPONENTS,
  BOAR_DAILY_SPAWN,
  BOAR_MIN_PER_DAY,
  Campfire,
  CAMPFIRE_MAX_FUEL_TICKS,
  countItem,
  createEmptyInventory,
  createSurvivalGame,
  Crop,
  CROP_BERRY_YIELD,
  CROP_MATURE_GROWTH,
  CROP_MIN_ENTITY_DISTANCE,
  cropsSystem,
  Dead,
  Equipment,
  GATHER_COOLDOWN_TICKS,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  isTileWalkable,
  Needs,
  PlayerInfo,
  PLANT_RANGE,
  ResourceNode,
  Season,
  SEASON_GROWTH_MULTIPLIER,
  SEASON_ORDER,
  seasonForDay,
  seasonForTick,
  Status,
  SURVIVAL_MAP,
  survivalGame,
  survivalSystems,
  TILE_FOREST,
  TILE_GRASS,
  Weather,
  WEATHER_SEGMENT_TICKS,
  WEATHER_WEIGHTS_BY_SEASON,
  weatherForTick,
  WorldClock,
  type InventoryComponent,
  type SeasonName,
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
      worldId: options.worldId ?? "survival-seasons-crops",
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
  options: { clearBoars?: boolean; store?: MemoryWorldStore; worldId?: string } = {},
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

function findFreeTileSpots(
  host: WorldHost,
  playerEid: number,
  maxDistance: number,
  count: number,
): Array<{ x: number; y: number }> {
  const world = host.server.world;
  const player = world.getTransform(playerEid)!;
  const candidates: Array<{ x: number; y: number; distance: number }> = [];
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const x = Math.floor(player.x) + dx + 0.5;
      const y = Math.floor(player.y) + dy + 0.5;
      const distance = Math.hypot(x - player.x, y - player.y);
      if (distance > maxDistance) continue;
      if (!isTileWalkable(SURVIVAL_MAP, Math.floor(x), Math.floor(y))) continue;
      const occupied = world
        .queryRadius(player.space, x, y, CROP_MIN_ENTITY_DISTANCE)
        .some((eid) => eid !== playerEid);
      if (occupied) continue;
      candidates.push({ x, y, distance });
    }
  }
  candidates.sort(
    (a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x,
  );
  if (candidates.length < count) throw new Error("no free planting spots near player");
  return candidates.slice(0, count).map((c) => ({ x: c.x, y: c.y }));
}

function fakeContext(
  world: World,
  options: {
    tick?: number;
    dtMs?: number;
    events?: Array<{ name: string; payload?: unknown }>;
  } = {},
): GameContext {
  const events = options.events ?? [];
  return {
    world,
    tick: options.tick ?? 0,
    dtMs: options.dtMs ?? 50,
    tickRate: 20,
    worldId: "test",
    listSessions: () => [],
    getSession: () => undefined,
    bindEntity: () => {},
    unbindEntity: () => {},
    emitTo: (_sessionId, name, payload) => {
      events.push({ name, payload });
    },
    emitAll: (name, payload) => {
      events.push({ name, payload });
    },
  };
}

function makeCropWorld(season: SeasonName | null = "spring"): {
  world: World;
  cropEid: number;
  worldEid: number;
} {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  const worldEid = world.createEntity("world", {
    components: season === null ? [] : [[Season, { name: season }]],
  });
  const cropEid = world.createEntity("crop", {
    transform: { x: 1, y: 1, space: "default" },
    components: [[Crop, { growth: 0, ready: false }]],
  });
  return { world, cropEid, worldEid };
}

function roundTo3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Seasons, weather weights and winter cold
// ---------------------------------------------------------------------------

describe("survival seasons and weather", () => {
  it("maps seasons in order with 2-day seasons and per-season weather weights", () => {
    expect(SEASON_ORDER).toEqual(["spring", "summer", "autumn", "winter"]);
    expect(SEASON_GROWTH_MULTIPLIER).toEqual({
      spring: 1.2,
      summer: 1.0,
      autumn: 0.7,
      winter: 0.25,
    });
    expect(weatherForTick(0)).toBe("clear");
    for (let tick = 0; tick < WEATHER_SEGMENT_TICKS; tick += 37) {
      expect(weatherForTick(tick)).toBe("clear");
    }

    const days = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(days.map((day) => seasonForDay(day))).toEqual([
      "spring",
      "spring",
      "summer",
      "summer",
      "autumn",
      "autumn",
      "winter",
      "winter",
      "spring",
      "spring",
    ]);
    expect(seasonForTick(0)).toBe("spring");
    expect(seasonForTick(2399)).toBe("spring");
    expect(seasonForTick(2400)).toBe("summer");
    expect(seasonForTick(4799)).toBe("summer");
    expect(seasonForTick(4800)).toBe("autumn");
    expect(seasonForTick(7199)).toBe("autumn");
    expect(seasonForTick(7200)).toBe("winter");
    expect(seasonForTick(9599)).toBe("winter");
    expect(seasonForTick(9600)).toBe("spring");

    for (const season of SEASON_ORDER) {
      const weights = WEATHER_WEIGHTS_BY_SEASON[season];
      expect(Object.keys(weights).sort()).toEqual(["clear", "overcast", "rain", "storm"]);
      expect(weights.clear + weights.overcast + weights.rain + weights.storm).toBeCloseTo(1, 10);
    }
    expect(WEATHER_WEIGHTS_BY_SEASON.spring).toEqual({
      clear: 0.45,
      overcast: 0.25,
      rain: 0.2,
      storm: 0.1,
    });
    expect(WEATHER_WEIGHTS_BY_SEASON.winter).toEqual({
      clear: 0.3,
      overcast: 0.28,
      rain: 0.18,
      storm: 0.24,
    });

    // Same tick always yields the same kind and weather varies across segments.
    const kinds = new Set<string>();
    for (let tick = 0; tick < 1200 * 10; tick += 100) {
      const kind = weatherForTick(tick);
      expect(weatherForTick(tick)).toBe(kind);
      kinds.add(kind);
    }
    expect(kinds.size).toBe(4);
    expect(weatherForTick(300)).toBe("rain");
    expect(weatherForTick(1500)).toBe("rain");
    expect(weatherForTick(1800)).toBe("overcast");
    expect(weatherForTick(3000)).toBe("storm");

    // Long-run frequencies per season follow the configured weights.
    const counts: Record<string, Record<string, number>> = {};
    const totals: Record<string, number> = {};
    for (const season of SEASON_ORDER) {
      counts[season] = { clear: 0, overcast: 0, rain: 0, storm: 0 };
      totals[season] = 0;
    }
    const segments = 400 * 32;
    for (let seg = 1; seg <= segments; seg += 1) {
      const tick = seg * WEATHER_SEGMENT_TICKS;
      const season = seasonForTick(tick);
      const kind = weatherForTick(tick);
      counts[season]![kind] = (counts[season]![kind] ?? 0) + 1;
      totals[season] = (totals[season] ?? 0) + 1;
    }
    for (const season of SEASON_ORDER) {
      const weights = WEATHER_WEIGHTS_BY_SEASON[season];
      for (const kind of ["clear", "overcast", "rain", "storm"] as const) {
        const observed = counts[season]![kind]! / totals[season]!;
        expect(Math.abs(observed - weights[kind])).toBeLessThan(0.06);
      }
    }
  });

  it("updates the Season component and emits season only when the name changes", async () => {
    const { host, conn } = await setupAlice();
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;
    expect(world.getComponent(worldEid, Season)).toEqual({ name: "spring" });

    conn.clear();
    host.step(); // tick 1: initial spring, no event
    expect(world.getComponent(worldEid, Season)).toEqual({ name: "spring" });
    expect(conn.events().some((event) => event.name === "season")).toBe(false);

    world.setTick(2399);
    conn.clear();
    host.step(); // tick 2400, day 3 -> summer
    expect(world.getComponent(worldEid, Season)).toEqual({ name: "summer" });
    expect(conn.events()).toContainEqual({
      name: "season",
      payload: { name: "summer", day: 3 },
    });

    conn.clear();
    host.step(); // tick 2401, same season
    expect(conn.events().some((event) => event.name === "season")).toBe(false);

    world.setTick(4799);
    conn.clear();
    host.step(); // tick 4800, day 5 -> autumn
    expect(world.getComponent(worldEid, Season)).toEqual({ name: "autumn" });
    expect(conn.events()).toContainEqual({
      name: "season",
      payload: { name: "autumn", day: 5 },
    });

    world.setTick(7199);
    conn.clear();
    host.step(); // tick 7200, day 7 -> winter
    expect(world.getComponent(worldEid, Season)).toEqual({ name: "winter" });
    expect(conn.events()).toContainEqual({
      name: "season",
      payload: { name: "winter", day: 7 },
    });
  });

  it("restores a persisted midsummer Season without emitting a duplicate event", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await setupAlice({
      store,
      worldId: "season-restore",
      clearBoars: true,
    });
    const world1 = host1.server.world;
    const worldEid1 = world1.findByKind("world")[0]!;
    world1.setTick(2405);
    host1.step(); // tick 2406, day 3 summer
    expect(world1.getComponent(worldEid1, Season)).toEqual({ name: "summer" });
    expect(world1.getComponent(worldEid1, Weather)).toEqual({
      kind: weatherForTick(2406),
    });
    await host1.saveNow();

    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "season-restore",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const conn2 = new FakeConnection("c2");
    join(host2, conn2, "alice");
    const world2 = host2.server.world;
    const worldEid2 = world2.findByKind("world")[0]!;
    expect(world2.getComponent(worldEid2, Season)).toEqual({ name: "summer" });
    conn2.clear();
    host2.step(); // tick 2407, same season/weather segment
    expect(world2.getComponent(worldEid2, Season)).toEqual({ name: "summer" });
    const events = conn2.events();
    expect(events.some((event) => event.name === "season")).toBe(false);
    expect(events.some((event) => event.name === "weather")).toBe(false);
  });

  it("makes daytime winter cold and neutralizes it near a lit campfire", async () => {
    const { host, aliceEid } = await setupAlice();
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;

    let mildWinterTick = -1;
    for (let tick = 7200; tick < 7200 + 840; tick += 1) {
      const kind = weatherForTick(tick);
      if (kind === "clear" || kind === "overcast") {
        mildWinterTick = tick;
        break;
      }
    }
    expect(mildWinterTick).toBeGreaterThanOrEqual(7200);

    world.setTick(mildWinterTick - 1);
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    host.step(); // mildWinterTick
    expect(world.getComponent(worldEid, Season)).toEqual({ name: "winter" });
    expect(["clear", "overcast"]).toContain(world.getComponent(worldEid, Weather)?.kind);
    expect(world.getComponent(worldEid, WorldClock)?.phase).toBe("day");
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: true, nearFire: false });
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * 1.25 * 0.05, 6);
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
    host.step();
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: false, nearFire: true });
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(60 - 0.45 * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50 + 0.5 * 0.05, 6);
    expect(world.getComponent(campfireEid, Campfire)?.fuelTicks).toBe(99);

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
    host.step();
    expect(world.getComponent(aliceEid, Status)).toEqual({ cold: true, nearFire: false });
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(60 - 0.35 * 1.25 * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50, 6);
  });

  it("registers the fixed system order clock -> fire -> crops -> spoil -> needs -> movement -> portal -> resources -> enemies", () => {
    expect(survivalSystems.map((system) => system.name)).toEqual([
      "clockSystem",
      "fireSystem",
      "cropsSystem",
      "spoilSystem",
      "needsSystem",
      "movementSystem",
      "portalSystem",
      "resourcesSystem",
      "enemiesSystem",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Crops: growth system, planting and harvesting
// ---------------------------------------------------------------------------

describe("survival crop growth system", () => {
  it("grows crops at the per-season multiplier, emits crop-ripe once and skips ready crops", () => {
    for (const season of SEASON_ORDER) {
      const { world, cropEid } = makeCropWorld(season);
      const events: Array<{ name: string; payload?: unknown }> = [];
      const ctx = fakeContext(world, { events });
      for (let i = 0; i < 10; i += 1) cropsSystem(ctx);
      expect(world.getComponent(cropEid, Crop)).toEqual({
        growth: roundTo3(10 * SEASON_GROWTH_MULTIPLIER[season]),
        ready: false,
      });
      expect(events).toEqual([]);
    }

    // Spring: 333 ticks -> 399.6, tick 334 reaches maturity with one event.
    const { world, cropEid } = makeCropWorld("spring");
    const events: Array<{ name: string; payload?: unknown }> = [];
    const ctx = fakeContext(world, { events });
    for (let i = 0; i < 333; i += 1) cropsSystem(ctx);
    expect(world.getComponent(cropEid, Crop)).toEqual({ growth: 399.6, ready: false });
    expect(events).toEqual([]);
    cropsSystem(ctx);
    expect(world.getComponent(cropEid, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });
    expect(events).toEqual([{ name: "crop-ripe", payload: { entityId: cropEid } }]);
    cropsSystem(ctx);
    cropsSystem(ctx);
    expect(events).toHaveLength(1);
    expect(world.getComponent(cropEid, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });
  });

  it("rounds partial restored growth and matures on the next tick; ready crops are untouched", () => {
    const { world, cropEid } = makeCropWorld("spring");
    world.setComponent(cropEid, Crop, { growth: 399.5, ready: false });
    const events: Array<{ name: string; payload?: unknown }> = [];
    cropsSystem(fakeContext(world, { events }));
    expect(world.getComponent(cropEid, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });
    expect(events).toEqual([{ name: "crop-ripe", payload: { entityId: cropEid } }]);

    const readyCrop = world.createEntity("crop", {
      transform: { x: 2, y: 2, space: "default" },
      components: [[Crop, { growth: 10, ready: true }]],
    });
    events.length = 0;
    cropsSystem(fakeContext(world, { events }));
    expect(world.getComponent(readyCrop, Crop)).toEqual({ growth: 10, ready: true });
    expect(events).toEqual([]);
  });

  it("falls back to spring when the Season component is missing", () => {
    const { world, cropEid } = makeCropWorld(null);
    cropsSystem(fakeContext(world));
    expect(world.getComponent(cropEid, Crop)).toEqual({ growth: 1.2, ready: false });
  });
});

describe("survival plant command", () => {
  it("plants a crop from a berry slot, consumes one berry and emits planted + notice", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    setInventory(host, aliceEid, addItem(createEmptyInventory(), "berry", 1)!);
    const spot = findFreeTileSpots(host, aliceEid, PLANT_RANGE, 1)[0]!;

    const events = command(host, conn, "plant", {
      slot: findSlot(host, aliceEid, "berry"),
      x: spot.x,
      y: spot.y,
    });
    expect(events).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "种下了浆果" },
    });
    expect(events.some((event) => event.name === "planted")).toBe(true);
    const planted = events.find((event) => event.name === "planted")!;
    const cropEid = planted.payload.entityId as number;
    expect(planted.payload).toEqual({
      entityId: cropEid,
      by: aliceEid,
      x: spot.x,
      y: spot.y,
    });
    expect(world.getKind(cropEid)).toBe("crop");
    expect(world.getOwnerKey(cropEid)).toBeUndefined();
    expect(world.getTransform(cropEid)).toEqual({ x: spot.x, y: spot.y, space: "default" });
    // Command runs before systems in the same tick: cropsSystem adds 1.2 (spring).
    expect(world.getComponent(cropEid, Crop)).toEqual({ growth: 1.2, ready: false });
    expect(world.getComponent(aliceEid, Inventory)!.slots[0]).toBeNull();
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(0);
  });

  it("validates slot/item/range/terrain/overlap atomically without consuming berries", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let inv = createEmptyInventory();
    inv = addItem(inv, "berry", 1)!;
    inv = addItem(inv, "wood", 1)!;
    setInventory(host, aliceEid, inv);
    const beforeInventory = JSON.parse(JSON.stringify(inv));
    const spot = findFreeTileSpots(host, aliceEid, PLANT_RANGE, 1)[0]!;

    const expectNoPlant = (events: AnyEvent[]): void => {
      expect(events.some((event) => event.name === "planted")).toBe(false);
      expect(world.findByKind("crop")).toHaveLength(0);
      expect(world.getComponent(aliceEid, Inventory)).toEqual(beforeInventory);
    };

    // Malformed payloads are ignored silently.
    for (const payload of [
      null,
      "plant",
      [1, 2],
      {},
      { slot: "0", x: spot.x, y: spot.y },
      { slot: -1, x: spot.x, y: spot.y },
      { slot: 8, x: spot.x, y: spot.y },
      { slot: 0, x: "1", y: 2 },
      { slot: 0, x: spot.x, y: spot.y + Number.NaN },
    ]) {
      const events = command(host, conn, "plant", payload);
      expectNoPlant(events);
    }

    // Empty slot and non-berry item warn without mutation.
    let events = command(host, conn, "plant", { slot: 2, x: spot.x, y: spot.y });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要浆果" },
    });
    expectNoPlant(events);
    const woodSlot = findSlot(host, aliceEid, "wood");
    events = command(host, conn, "plant", { slot: woodSlot, x: spot.x, y: spot.y });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "需要浆果" },
    });
    expectNoPlant(events);

    // Out of range.
    const player = world.getTransform(aliceEid)!;
    const berrySlot = findSlot(host, aliceEid, "berry");
    events = command(host, conn, "plant", {
      slot: berrySlot,
      x: player.x + PLANT_RANGE + 1,
      y: player.y,
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "距离太远" },
    });
    expectNoPlant(events);

    // Water tile.
    const shore = findShore();
    world.updateTransform(aliceEid, { x: shore.tx + 0.5, y: shore.ty + 0.5 });
    events = command(host, conn, "plant", {
      slot: berrySlot,
      x: shore.wx + 0.5,
      y: shore.wy + 0.5,
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "这里无法种植" },
    });
    expectNoPlant(events);

    // Overlap with another transformed entity (campfire) in the same space.
    world.updateTransform(aliceEid, {
      x: Math.floor(player.x) + 0.5,
      y: Math.floor(player.y) + 0.5,
    });
    const overlapSpot = findFreeTileSpots(host, aliceEid, PLANT_RANGE, 1)[0]!;
    const blocker = world.createEntity("campfire", {
      transform: { x: overlapSpot.x, y: overlapSpot.y, space: "default" },
    });
    events = command(host, conn, "plant", {
      slot: berrySlot,
      x: overlapSpot.x,
      y: overlapSpot.y,
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "这里无法种植" },
    });
    expectNoPlant(events);
    expect(world.hasEntity(blocker)).toBe(true);
    world.destroyEntity(blocker);

    // Dead players ignore plant commands.
    world.setComponent(aliceEid, Dead, { respawnAtTick: 9999 });
    events = command(host, conn, "plant", {
      slot: berrySlot,
      x: overlapSpot.x,
      y: overlapSpot.y,
    });
    expect(events.some((event) => event.name === "planted")).toBe(false);
    expect(events.some((event) => event.name === "notice")).toBe(false);
    expectNoPlant(events);
    world.removeComponent(aliceEid, Dead);

    // The same inventory still plants successfully afterwards (atomic failures).
    events = command(host, conn, "plant", {
      slot: berrySlot,
      x: overlapSpot.x,
      y: overlapSpot.y,
    });
    expect(events.some((event) => event.name === "planted")).toBe(true);
    expect(world.findByKind("crop")).toHaveLength(1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(0);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(1);
  });

  it("persists partial Crop growth across snapshot save/restore and resumes growth", async () => {
    const store = new MemoryWorldStore();
    const { host: host1, conn: conn1, aliceEid: alice1 } = await setupAlice({
      store,
      worldId: "crop-persist",
    });
    const world1 = host1.server.world;
    setInventory(host1, alice1, addItem(createEmptyInventory(), "berry", 1)!);
    const spot = findFreeTileSpots(host1, alice1, PLANT_RANGE, 1)[0]!;
    command(host1, conn1, "plant", { slot: 0, x: spot.x, y: spot.y }); // tick 1, growth 1.2
    step(host1, 9); // tick 10, growth 12
    const cropEid = world1.findByKind("crop")[0]!;
    expect(world1.getComponent(cropEid, Crop)).toEqual({ growth: 12, ready: false });
    await host1.saveNow();

    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "crop-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world2 = host2.server.world;
    expect(world2.getComponent(cropEid, Crop)).toEqual({ growth: 12, ready: false });
    expect(world2.getTransform(cropEid)).toEqual({ x: spot.x, y: spot.y, space: "default" });
    host2.step(); // tick 11, spring +1.2
    expect(world2.getComponent(cropEid, Crop)).toEqual({ growth: 13.2, ready: false });
  });
});

describe("survival gather crops", () => {
  it("rejects immature crops, harvests ready crops for 2 berries, resets growth and applies cooldown", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const spot = findFreeTileSpots(host, aliceEid, 2.0, 1)[0]!;
    const cropEid = world.createEntity("crop", {
      transform: { x: spot.x, y: spot.y, space: "default" },
      components: [[Crop, { growth: 100, ready: false }]],
    });

    // Immature crop: warning, no cooldown, no harvest, no reset.
    let events = command(host, conn, "gather", { target: cropEid });
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "作物尚未成熟" },
    });
    expect(world.getComponent(cropEid, Crop)).toEqual({ growth: 101.2, ready: false });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick ?? 0).toBe(0);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(0);

    // Ready crop: yields CROP_BERRY_YIELD berries, resets Crop (then cropsSystem
    // adds this tick's 1.2 growth), sets cooldown and emits gather + notice.
    world.setComponent(cropEid, Crop, { growth: CROP_MATURE_GROWTH, ready: true });
    events = command(host, conn, "gather", {});
    expect(events).toContainEqual({
      name: "gather",
      payload: {
        entityId: aliceEid,
        kind: "crop",
        itemId: "berry",
        count: CROP_BERRY_YIELD,
      },
    });
    expect(notices(events).some((event) => event.payload?.level === "info")).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(CROP_BERRY_YIELD);
    expect(world.getComponent(cropEid, Crop)).toEqual({ growth: 1.2, ready: false });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick).toBe(
      host.tick + GATHER_COOLDOWN_TICKS,
    );

    // Cooldown blocks a second harvest attempt even on a ready crop.
    world.setComponent(cropEid, Crop, { growth: CROP_MATURE_GROWTH, ready: true });
    events = command(host, conn, "gather", {});
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "采集冷却中" },
    });
    expect(world.getComponent(cropEid, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(CROP_BERRY_YIELD);

    // After cooldown, gathering works again.
    const readyTick = world.getComponent(aliceEid, ActionCooldowns)!.gatherReadyTick;
    step(host, readyTick - host.tick);
    expect(host.tick).toBe(readyTick);
    events = command(host, conn, "gather", {});
    expect(events.some(
      (event) =>
        event.name === "gather" &&
        event.payload?.kind === "crop" &&
        event.payload?.count === CROP_BERRY_YIELD,
    )).toBe(true);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(
      CROP_BERRY_YIELD * 2,
    );
  });

  it("rejects crop harvest with full inventory without mutation or cooldown", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const spot = findFreeTileSpots(host, aliceEid, 2.0, 1)[0]!;
    const cropEid = world.createEntity("crop", {
      transform: { x: spot.x, y: spot.y, space: "default" },
      components: [[Crop, { growth: CROP_MATURE_GROWTH, ready: true }]],
    });
    let full = createEmptyInventory();
    for (let i = 0; i < 8; i += 1) full = addItem(full, "berry", 10)!;
    setInventory(host, aliceEid, full);

    const events = command(host, conn, "gather", {});
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(cropEid, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(full);
    expect(world.getComponent(aliceEid, ActionCooldowns)?.gatherReadyTick ?? 0).toBe(0);
  });

  it("prefers nearest crop/crop-vs-resource candidate and honors an explicit crop target", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const spots = findFreeTileSpots(host, aliceEid, 2.0, 2);
    // First spot is nearest; create it as immature, second as ready.
    const immature = world.createEntity("crop", {
      transform: { x: spots[0]!.x, y: spots[0]!.y, space: "default" },
      components: [[Crop, { growth: 10, ready: false }]],
    });
    const ready = world.createEntity("crop", {
      transform: { x: spots[1]!.x, y: spots[1]!.y, space: "default" },
      components: [[Crop, { growth: CROP_MATURE_GROWTH, ready: true }]],
    });

    let events = command(host, conn, "gather", {});
    expect(events.some((event) => event.name === "gather")).toBe(false);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "作物尚未成熟" },
    });
    expect(world.getComponent(immature, Crop)?.ready).toBe(false);
    expect(world.getComponent(ready, Crop)).toEqual({
      growth: CROP_MATURE_GROWTH,
      ready: true,
    });

    // Explicit target picks the ready crop even though the immature one is nearer.
    events = command(host, conn, "gather", { target: ready });
    expect(events).toContainEqual({
      name: "gather",
      payload: {
        entityId: aliceEid,
        kind: "crop",
        itemId: "berry",
        count: CROP_BERRY_YIELD,
      },
    });
    expect(world.getComponent(ready, Crop)?.ready).toBe(false);
    expect(world.getComponent(immature, Crop)?.ready).toBe(false);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(
      CROP_BERRY_YIELD,
    );
  });
});

// ---------------------------------------------------------------------------
// Boar population replenishment
// ---------------------------------------------------------------------------

describe("survival boar replenishment", () => {
  it("replenishes boars toward the minimum plus seasonal births and is deterministic", async () => {
    const setup = async (worldId: string) => {
      const { host } = await makeHost({ worldId });
      const conn = new FakeConnection(`conn-${worldId}`);
      const aliceEid = join(host, conn, "alice");
      const world = host.server.world;
      for (const eid of defaultSpaceEntities(world, "boar")) world.destroyEntity(eid);
      world.setTick(1199);
      return { host, conn, world, aliceEid };
    };
    const a = await setup("boar-replenish-a");
    const b = await setup("boar-replenish-b");

    a.conn.clear();
    a.host.step(); // tick 1200, day 2 (spring): floor 2 + birth 1 = 3
    b.host.step();
    const worldEidA = a.world.findByKind("world")[0]!;
    expect(defaultSpaceEntities(a.world, "boar")).toHaveLength(3);
    expect(a.world.getComponent(worldEidA, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    expect(a.conn.events()).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: 3, space: "default" },
    });
    const boarIdsA = defaultSpaceEntities(a.world, "boar");
    const boarIdsB = defaultSpaceEntities(b.world, "boar");
    expect(boarIdsA).toEqual(boarIdsB);
    for (const eid of boarIdsA) {
      expect(a.world.getTransform(eid)).toEqual(b.world.getTransform(eid));
    }

    // Day 3 (summer): 3 -> floor 5 -> birth 6 (spawn 3).
    // Day 4 (summer): 6 -> birth 7 (spawn 1).
    // Day 5 (autumn): 7 at/above minimum, autumn births 0 -> no event.
    a.world.setTick(2399);
    a.conn.clear();
    a.host.step(); // tick 2400, day 3
    expect(defaultSpaceEntities(a.world, "boar")).toHaveLength(6);
    expect(a.conn.events()).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 3, space: "default" },
    });

    a.world.setTick(3599);
    a.conn.clear();
    a.host.step(); // tick 3600, day 4
    expect(defaultSpaceEntities(a.world, "boar")).toHaveLength(7);
    expect(a.conn.events()).toContainEqual({
      name: "boars-returned",
      payload: { day: 4, spawned: 1, space: "default" },
    });
    expect(a.world.getComponent(worldEidA, HuntCycle)?.lastBoarDay).toBe(4);

    const snapshotPositions = defaultSpaceEntities(a.world, "boar").map((eid) => ({
      ...a.world.getTransform(eid)!,
    }));
    a.conn.clear();
    a.world.setTick(4799);
    a.host.step(); // tick 4800, day 5
    expect(defaultSpaceEntities(a.world, "boar")).toHaveLength(7);
    expect(a.conn.events().some((event) => event.name === "boars-returned")).toBe(false);
    expect(a.world.getComponent(worldEidA, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 5,
      lastBoarDay: 5,
    });

    // Spawned boars are on grass/forest, >= 8 tiles from the living player and
    // not within 0.8 of existing transformed entities at spawn time.
    const playerPos = a.world.getTransform(a.aliceEid)!;
    for (const saved of snapshotPositions) {
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        (SURVIVAL_MAP.tiles[Math.floor(saved.y) * SURVIVAL_MAP.width + Math.floor(saved.x)]),
      );
      expect(Math.hypot(saved.x - playerPos.x, saved.y - playerPos.y)).toBeGreaterThanOrEqual(8);
    }
    void BOAR_DAILY_SPAWN;
  });

  it("adds seasonal births even at or above the daily minimum and replenishes only the deficit", async () => {
    const { host, conn } = await setupAlice({ clearBoars: false });
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;
    expect(defaultSpaceEntities(world, "boar")).toHaveLength(6);
    world.setTick(1199);
    conn.clear();
    host.step(); // tick 1200, day 2 (spring): 6 >= 5 floor, +1 birth = 7
    expect(defaultSpaceEntities(world, "boar")).toHaveLength(7);
    expect(conn.events()).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: 1, space: "default" },
    });
    expect(world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });

    // Kill 2 default boars -> count 5 (at minimum); day 3 adds one summer birth.
    const boars = defaultSpaceEntities(world, "boar");
    world.destroyEntity(boars[0]!);
    world.destroyEntity(boars[1]!);
    world.setTick(2399);
    conn.clear();
    host.step(); // tick 2400, day 3
    expect(defaultSpaceEntities(world, "boar")).toHaveLength(6);
    expect(conn.events()).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 1, space: "default" },
    });

    // Same day does not spawn again even if count drops below minimum.
    for (const eid of defaultSpaceEntities(world, "boar")) world.destroyEntity(eid);
    conn.clear();
    host.step(); // tick 2401, same day
    expect(defaultSpaceEntities(world, "boar")).toHaveLength(0);
    expect(conn.events().some((event) => event.name === "boars-returned")).toBe(false);
  });

  it("persists HuntCycle.lastBoarDay across restore and avoids same-day duplicate spawns", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await setupAlice({ store, worldId: "boar-persist" });
    const world1 = host1.server.world;
    const worldEid1 = world1.findByKind("world")[0]!;
    for (const eid of defaultSpaceEntities(world1, "boar")) world1.destroyEntity(eid);
    world1.setTick(1199);
    host1.step(); // tick 1200, day 2 -> floor 2 + spring birth 1 = 3
    expect(defaultSpaceEntities(world1, "boar")).toHaveLength(3);
    expect(world1.getComponent(worldEid1, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    await host1.saveNow();

    const host2 = await WorldHost.create({
      server: {
        game: createSurvivalGame(),
        worldId: "boar-persist",
        tickRate: 20,
        viewRadius: 100,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world2 = host2.server.world;
    const worldEid2 = world2.findByKind("world")[0]!;
    expect(defaultSpaceEntities(world2, "boar")).toHaveLength(3);
    expect(world2.getComponent(worldEid2, HuntCycle)).toEqual({
      lastNightDay: 0,
      lastDay: 2,
      lastBoarDay: 2,
    });
    const conn2 = new FakeConnection("c2");
    join(host2, conn2, "alice");
    conn2.clear();
    host2.step(); // tick 1201, same day: no duplicate spawn
    expect(defaultSpaceEntities(world2, "boar")).toHaveLength(3);
    expect(conn2.events().some((event) => event.name === "boars-returned")).toBe(false);

    world2.setTick(2399);
    conn2.clear();
    host2.step(); // tick 2400, day 3: 3 -> floor 5 -> birth 6 (spawn 3)
    expect(defaultSpaceEntities(world2, "boar")).toHaveLength(6);
    expect(conn2.events()).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 3, space: "default" },
    });
    expect(world2.getComponent(worldEid2, HuntCycle)?.lastBoarDay).toBe(3);
  });
});
