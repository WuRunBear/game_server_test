import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { silentLogger } from "../../src/core/logger.js";
import { World, type ComponentEntry } from "../../src/core/world.js";
import type { GameDefinition } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  ALL_COMPONENTS,
  buildMapPayload,
  Campfire,
  createEmptyInventory,
  createSurvivalGame,
  Crop,
  Dead,
  Equipment,
  findIsletSpawnPoint,
  generateIsletMap,
  getPortalSpawns,
  getSpaceMap,
  hasWaterWithin,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  isBlockedByWalls,
  ISLET_BOAR_COUNT,
  ISLET_BOAR_MIN_PER_DAY,
  ISLET_HEIGHT,
  ISLET_MAP,
  ISLET_RABBIT_COUNT,
  ISLET_RABBIT_MIN_PER_DAY,
  ISLET_RESOURCE_SPAWN_SPECS,
  ISLET_SEED,
  ISLET_SPACE,
  ISLET_WIDTH,
  isPositionSafeFromTide,
  isPositionWalkable,
  isTileTideFloodedAt,
  isTideFloodableTile,
  MAP_HEIGHT,
  MAP_SEED,
  MAP_WIDTH,
  Needs,
  PLAYER_RADIUS,
  PlayerInfo,
  playerSpawnPosition,
  Portal,
  PORTAL_COOLDOWN_TICKS,
  PORTAL_RADIUS,
  PORTAL_SAFE_DISTANCE,
  RABBIT_COUNT,
  RABBIT_MIN_PER_DAY,
  resolveSpaceMap,
  ResourceNode,
  SpawnPoint,
  SPACE_IDS,
  SPACE_LABELS,
  SPACE_NAMES,
  Status,
  SURVIVAL_MAP,
  survivalGame,
  survivalSystems,
  TILE_FOREST,
  TILE_GRASS,
  TILE_WATER,
  tileAt,
  tileAtPosition,
  tileKeyAtPosition,
  WOLF_MIN_PLAYER_DISTANCE,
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
      worldId: options.worldId ?? "survival-regions",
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

function inSpace(world: World, kind: string, space: string): number[] {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === space);
}

function makeSurvivalWorld(): World {
  const world = new World();
  for (const component of ALL_COMPONENTS) {
    world.registerComponentType(component as ComponentType<unknown>);
  }
  survivalGame.onCreate?.(world);
  return world;
}

interface DirectPlayerOptions {
  space?: string;
  x?: number;
  y?: number;
  deadAtTick?: number;
  spawnPoint?: { x: number; y: number; space: string };
}

function createPlayerDirect(world: World, options: DirectPlayerOptions = {}): number {
  const components: ComponentEntry[] = [
    [PlayerInfo, { name: "tester" }],
    [Health, { current: options.deadAtTick !== undefined ? 0 : 100, max: 100 }],
    [
      Needs,
      {
        hunger: options.deadAtTick !== undefined ? 0 : 70,
        maxHunger: 100,
        thirst: options.deadAtTick !== undefined ? 0 : 70,
        maxThirst: 100,
      },
    ],
    [Inventory, createEmptyInventory()],
    [Equipment, { tool: null, weapon: null }],
    [Status, { cold: false, nearFire: false }],
    [Intent, { dx: 0, dy: 0 }],
    [
      ActionCooldowns,
      {
        attackReadyTick: 0,
        drinkReadyTick: 0,
        gatherReadyTick: 0,
        portalReadyTick: 0,
        fishReadyTick: 0,
      },
    ],
  ];
  if (options.deadAtTick !== undefined) {
    components.push([Dead, { respawnAtTick: options.deadAtTick }]);
  }
  if (options.spawnPoint !== undefined) {
    components.push([SpawnPoint, options.spawnPoint]);
  }
  const space = options.space ?? "default";
  const position =
    options.x !== undefined && options.y !== undefined
      ? { x: options.x, y: options.y }
      : space === ISLET_SPACE
        ? findIsletSpawnPoint()
        : playerSpawnPosition(SURVIVAL_MAP, 0);
  return world.createEntity("player", {
    transform: { x: position.x, y: position.y, space },
    components,
  });
}

function clearHostile(world: World): void {
  for (const eid of [...world.findByKind("boar"), ...world.findByKind("wolf")]) {
    world.destroyEntity(eid);
  }
}

function advanceOfflineWorld(world: World, fromTick: number, toTick: number): void {
  const elapsedTicks = toTick - fromTick;
  world.setTick(toTick);
  survivalGame.advanceOffline?.(world, {
    fromTick,
    toTick,
    elapsedTicks,
    elapsedMs: elapsedTicks * 50,
    appliedMs: elapsedTicks * 50,
    tickRate: 20,
  });
}

function findFreeSpotNear(
  world: World,
  space: string,
  map: IslandMap,
  from: { x: number; y: number },
  options: { eidToIgnore?: number; minEntityDistance?: number; maxRange?: number } = {},
): { x: number; y: number } {
  const minEntityDistance = options.minEntityDistance ?? 0.9;
  const maxRange = options.maxRange ?? 2.6;
  const candidates: Array<{ x: number; y: number; d: number }> = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const x = tx + 0.5;
      const y = ty + 0.5;
      const d = Math.hypot(x - from.x, y - from.y);
      if (d > maxRange) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      if (!isPositionWalkable(map, x, y, PLAYER_RADIUS)) continue;
      const nearby = world.queryRadius(space, x, y, minEntityDistance);
      if (nearby.some((eid) => eid !== options.eidToIgnore)) continue;
      candidates.push({ x, y, d });
    }
  }
  candidates.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
  if (candidates.length === 0) throw new Error("no free spot near position");
  return { x: candidates[0]!.x, y: candidates[0]!.y };
}

describe("survival multi-region maps and portals", () => {
  it("generates a deterministic 32x32 islet map with all biomes", () => {
    const mapA = generateIsletMap(ISLET_SEED);
    const mapB = generateIsletMap(ISLET_SEED);
    expect(mapA).toEqual(mapB);
    expect(mapA).toEqual(ISLET_MAP);
    expect(ISLET_WIDTH).toBe(32);
    expect(ISLET_HEIGHT).toBe(32);
    expect(mapA.width).toBe(32);
    expect(mapA.height).toBe(32);
    expect(mapA.tiles).toHaveLength(32 * 32);
    expect(SURVIVAL_MAP.width).toBe(MAP_WIDTH);
    expect(SURVIVAL_MAP.height).toBe(MAP_HEIGHT);
    expect(MAP_WIDTH).toBe(64);
    expect(MAP_HEIGHT).toBe(64);

    const counts = [0, 0, 0, 0, 0];
    for (const tile of mapA.tiles) counts[tile] = (counts[tile] ?? 0) + 1;
    expect(counts[TILE_WATER]).toBeGreaterThan(200);
    expect(counts[1]).toBeGreaterThan(50); // sand
    expect(counts[TILE_GRASS]).toBeGreaterThan(50);
    expect(counts[TILE_FOREST]).toBeGreaterThan(50);
    expect(counts[4]).toBeGreaterThan(20); // rock
    // Water border.
    for (let i = 0; i < 32; i += 1) {
      expect(tileAt(mapA, i, 0)).toBe(TILE_WATER);
      expect(tileAt(mapA, i, 31)).toBe(TILE_WATER);
      expect(tileAt(mapA, 0, i)).toBe(TILE_WATER);
      expect(tileAt(mapA, 31, i)).toBe(TILE_WATER);
    }

    const spawn = findIsletSpawnPoint();
    expect(spawn).toEqual(playerSpawnPosition(ISLET_MAP, 0));
    expect(isPositionWalkable(ISLET_MAP, spawn.x, spawn.y, PLAYER_RADIUS)).toBe(true);
    expect(isPositionSafeFromTide(ISLET_MAP, spawn.x, spawn.y, PLAYER_RADIUS)).toBe(true);
  });

  it("resolves space maps and labels with default fallback", () => {
    expect(SPACE_IDS).toEqual(["default", "islet"]);
    expect(SPACE_NAMES).toEqual({ default: "主岛", islet: "副岛" });
    expect(SPACE_LABELS).toBe(SPACE_NAMES);
    expect(SPACE_NAMES.default).toBe("主岛");
    expect(SPACE_NAMES.islet).toBe("副岛");
    expect(getSpaceMap("default")).toBe(SURVIVAL_MAP);
    expect(getSpaceMap("islet")).toBe(ISLET_MAP);
    expect(getSpaceMap("unknown")).toBeUndefined();
    expect(resolveSpaceMap("default")).toBe(SURVIVAL_MAP);
    expect(resolveSpaceMap("islet")).toBe(ISLET_MAP);
    expect(resolveSpaceMap("unknown")).toBe(SURVIVAL_MAP);
    expect(Object.prototype.hasOwnProperty.call(SPACE_NAMES, "default")).toBe(true);
    expect(MAP_SEED).toBe(0x15a1d0);
  });

  it("builds map payloads with space, name and per-map floodable sand indices", () => {
    const defaultPayload = buildMapPayload();
    expect(defaultPayload.space).toBe("default");
    expect(defaultPayload.name).toBe("主岛");
    expect(defaultPayload.width).toBe(64);
    expect(defaultPayload.height).toBe(64);
    expect(defaultPayload.tiles).toEqual([...SURVIVAL_MAP.tiles]);
    expect(defaultPayload.biomes["0"]).toBe("water");
    expect(defaultPayload.floodable.length).toBeGreaterThan(0);
    expect([...defaultPayload.floodable].sort((a, b) => a - b)).toEqual(
      defaultPayload.floodable,
    );
    for (const index of defaultPayload.floodable) {
      const tx = index % defaultPayload.width;
      const ty = Math.floor(index / defaultPayload.width);
      expect(isTideFloodableTile(tx, ty, tileAt(SURVIVAL_MAP, tx, ty))).toBe(true);
    }

    const isletFromSpace = buildMapPayload("islet");
    const isletFromMap = buildMapPayload(ISLET_MAP);
    const isletExplicit = buildMapPayload(ISLET_MAP, ISLET_SPACE);
    const isletDefault = buildMapPayload(ISLET_SPACE);
    expect(isletFromSpace).toEqual(isletFromMap);
    expect(isletFromSpace).toEqual(isletExplicit);
    expect(isletFromSpace).toEqual(isletDefault);
    expect(isletFromSpace.space).toBe("islet");
    expect(isletFromSpace.name).toBe("副岛");
    expect(isletFromSpace.width).toBe(32);
    expect(isletFromSpace.height).toBe(32);
    expect(isletFromSpace.tiles).toEqual([...ISLET_MAP.tiles]);
    expect(isletFromSpace.biomes).toEqual(defaultPayload.biomes);
    expect(isletFromSpace.floodable.length).toBeGreaterThan(0);
    expect([...isletFromSpace.floodable].sort((a, b) => a - b)).toEqual(
      isletFromSpace.floodable,
    );
    for (const index of isletFromSpace.floodable) {
      const tx = index % 32;
      const ty = Math.floor(index / 32);
      expect(isTideFloodableTile(tx, ty, tileAt(ISLET_MAP, tx, ty))).toBe(true);
    }
    // Different map -> different floodable layout, fresh arrays.
    expect(isletFromSpace.floodable).not.toEqual(defaultPayload.floodable);
    isletFromSpace.tiles[0] = 999;
    expect(ISLET_MAP.tiles[0]).not.toBe(999);
  });

  it("spawns portals and deterministic per-space ecology avoiding portals and spawns", () => {
    const world = makeSurvivalWorld();
    const portals = world.findByKind("portal");
    expect(portals).toHaveLength(2);
    const portalBySpace = new Map<string, number>();
    for (const eid of portals) {
      expect(world.getOwnerKey(eid)).toBeUndefined();
      const transform = world.getTransform(eid)!;
      const portal = world.getComponent(eid, Portal)!;
      expect(portal).toBeDefined();
      portalBySpace.set(transform.space, eid);
      const map = resolveSpaceMap(transform.space);
      expect(isPositionSafeFromTide(map, transform.x, transform.y, PLAYER_RADIUS)).toBe(true);
      const targetMap = resolveSpaceMap(portal.targetSpace);
      expect(portal.targetSpace).not.toBe(transform.space);
      expect(Number.isFinite(portal.targetX)).toBe(true);
      expect(Number.isFinite(portal.targetY)).toBe(true);
      expect(
        isPositionWalkable(targetMap, portal.targetX, portal.targetY, PLAYER_RADIUS),
      ).toBe(true);
      expect(
        isPositionSafeFromTide(targetMap, portal.targetX, portal.targetY, PLAYER_RADIUS),
      ).toBe(true);
      expect(
        isTileTideFloodedAt(
          targetMap,
          Math.floor(portal.targetX),
          Math.floor(portal.targetY),
          300,
        ),
      ).toBe(false);
      const destPortalEid = portals.find(
        (other) => world.getTransform(other)?.space === portal.targetSpace,
      )!;
      const destTransform = world.getTransform(destPortalEid)!;
      expect(
        Math.hypot(portal.targetX - destTransform.x, portal.targetY - destTransform.y),
      ).toBeGreaterThanOrEqual(PORTAL_SAFE_DISTANCE);
    }
    expect([...portalBySpace.keys()].sort()).toEqual(["default", "islet"]);
    expect(getPortalSpawns()).toHaveLength(2);
    const defaultPortal = world.getTransform(portalBySpace.get("default")!)!;
    const isletPortal = world.getTransform(portalBySpace.get("islet")!)!;
    expect(defaultPortal.space).toBe("default");
    expect(isletPortal.space).toBe("islet");
    expect(PORTAL_RADIUS).toBe(1.0);
    expect(PORTAL_COOLDOWN_TICKS).toBe(20);
    expect(PORTAL_SAFE_DISTANCE).toBe(1.5);

    const expectedIsletResources: Record<string, number> = {};
    for (const spec of ISLET_RESOURCE_SPAWN_SPECS) {
      expectedIsletResources[spec.kind] = spec.count;
    }
    expect(expectedIsletResources).toEqual({
      tree: 18,
      driftwood: 5,
      stone: 8,
      berry_bush: 6,
      iron_rock: 4,
      herb: 6,
    });
    expect(ISLET_BOAR_COUNT).toBe(2);
    expect(ISLET_RABBIT_COUNT).toBe(4);

    const expectedCounts: Record<string, Record<string, number>> = {
      default: {
        tree: 35,
        driftwood: 12,
        stone: 12,
        berry_bush: 15,
        iron_rock: 6,
        herb: 10,
        boar: 6,
        rabbit: 10,
      },
      islet: {
        tree: 18,
        driftwood: 5,
        stone: 8,
        berry_bush: 6,
        iron_rock: 4,
        herb: 6,
        boar: 2,
        rabbit: 4,
      },
    };
    for (const space of SPACE_IDS) {
      const map = resolveSpaceMap(space);
      const portalTransform = world.getTransform(portalBySpace.get(space)!)!;
      const spawn =
        space === ISLET_SPACE
          ? findIsletSpawnPoint()
          : playerSpawnPosition(SURVIVAL_MAP, 0);
      const usedTiles = new Set<string>();
      for (const [kind, expected] of Object.entries(expectedCounts[space]!)) {
        const ids = inSpace(world, kind, space);
        expect(ids).toHaveLength(expected);
        for (const eid of ids) {
          const transform = world.getTransform(eid)!;
          expect(isPositionSafeFromTide(map, transform.x, transform.y, PLAYER_RADIUS)).toBe(true);
          expect(isTileTideFloodedAt(map, Math.floor(transform.x), Math.floor(transform.y), 300))
            .toBe(false);
          // Avoid portal proximity and the player spawn area.
          expect(
            Math.hypot(transform.x - portalTransform.x, transform.y - portalTransform.y),
          ).toBeGreaterThan(1.0);
          expect(Math.hypot(transform.x - spawn.x, transform.y - spawn.y)).toBeGreaterThan(1.0);
          const key = tileKeyAtPosition(transform.x, transform.y);
          expect(usedTiles.has(key)).toBe(false);
          usedTiles.add(key);
        }
      }
    }

    // Fresh world is deterministic across independent worlds.
    const worldB = makeSurvivalWorld();
    const summarize = (w: World) =>
      w.entityIds().map((eid) => ({
        kind: w.getKind(eid),
        transform: w.getTransform(eid),
        portal: w.getComponent(eid, Portal),
      }));
    expect(summarize(world)).toEqual(summarize(worldB));
  });
});

describe("survival portal travel", () => {
  it("teleports onto the destination target, emits travel/map/notice and enforces cooldown", async () => {
    const { host } = await makeHost({ worldId: "portal-travel" });
    const world = host.server.world;
    const conn = new FakeConnection("alice");
    const welcome = join(host, conn, "alice");
    const aliceEid = welcome.entityId as number;
    clearHostile(world);
    step(host, 1); // deliver join events
    conn.clear();

    const portalDefault = inSpace(world, "portal", "default")[0]!;
    const portalIslet = inSpace(world, "portal", "islet")[0]!;
    const defaultTransform = world.getTransform(portalDefault)!;
    const isletTransform = world.getTransform(portalIslet)!;
    const defaultToIslet = world.getComponent(portalDefault, Portal)!;
    const isletToDefault = world.getComponent(portalIslet, Portal)!;

    // Place the player on the default portal and step.
    world.updateTransform(aliceEid, { x: defaultTransform.x, y: defaultTransform.y });
    const firstTick = host.tick + 1;
    host.step();
    expect(host.tick).toBe(firstTick);
    expect(world.getTransform(aliceEid)).toEqual({
      x: defaultToIslet.targetX,
      y: defaultToIslet.targetY,
      space: "islet",
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.portalReadyTick).toBe(
      firstTick + PORTAL_COOLDOWN_TICKS,
    );
    const firstEvents = conn.events();
    expect(firstEvents).toContainEqual({
      name: "travel",
      payload: {
        entityId: aliceEid,
        fromSpace: "default",
        toSpace: "islet",
        x: defaultToIslet.targetX,
        y: defaultToIslet.targetY,
      },
    });
    expect(firstEvents).toContainEqual({
      name: "map",
      payload: buildMapPayload(ISLET_MAP, ISLET_SPACE),
    });
    expect(
      firstEvents.some(
        (event) =>
          event.name === "notice" &&
          event.payload?.level === "info" &&
          String(event.payload?.message).includes("副岛"),
      ),
    ).toBe(true);

    // Move onto the islet portal immediately: cooldown blocks the bounce.
    world.updateTransform(aliceEid, { x: isletTransform.x, y: isletTransform.y });
    conn.clear();
    host.step();
    expect(world.getTransform(aliceEid)).toEqual({
      x: isletTransform.x,
      y: isletTransform.y,
      space: "islet",
    });
    expect(conn.events().some((event) => event.name === "travel")).toBe(false);

    // Wait until one tick before cooldown expiry; still no trigger.
    const readyTick = firstTick + PORTAL_COOLDOWN_TICKS;
    while (host.tick < readyTick - 1) host.step();
    expect(world.getTransform(aliceEid)?.space).toBe("islet");
    conn.clear();
    host.step();
    expect(host.tick).toBe(readyTick);
    expect(world.getTransform(aliceEid)).toEqual({
      x: isletToDefault.targetX,
      y: isletToDefault.targetY,
      space: "default",
    });
    expect(world.getComponent(aliceEid, ActionCooldowns)?.portalReadyTick).toBe(
      readyTick + PORTAL_COOLDOWN_TICKS,
    );
    const returnEvents = conn.events();
    expect(returnEvents).toContainEqual({
      name: "travel",
      payload: {
        entityId: aliceEid,
        fromSpace: "islet",
        toSpace: "default",
        x: isletToDefault.targetX,
        y: isletToDefault.targetY,
      },
    });
    expect(returnEvents).toContainEqual({
      name: "map",
      payload: buildMapPayload(SURVIVAL_MAP, "default"),
    });
  });

  it("ignores players outside radius and dead players", async () => {
    const { host } = await makeHost({ worldId: "portal-ignore" });
    const world = host.server.world;
    const connAlice = new FakeConnection("alice");
    const connBob = new FakeConnection("bob");
    const aliceEid = join(host, connAlice, "alice").entityId as number;
    const bobEid = join(host, connBob, "bob").entityId as number;
    step(host, 1);
    connAlice.clear();
    connBob.clear();

    const portalDefault = inSpace(world, "portal", "default")[0]!;
    const portalTransform = world.getTransform(portalDefault)!;

    // Alice is dead and lies on the portal; Bob is far away.
    world.updateTransform(aliceEid, { x: portalTransform.x, y: portalTransform.y });
    world.setComponent(aliceEid, Dead, { respawnAtTick: host.tick + 10000 });
    const bobFar = playerSpawnPosition(SURVIVAL_MAP, 2);
    world.updateTransform(bobEid, { x: bobFar.x, y: bobFar.y, space: "default" });
    const aliceBefore = world.getTransform(aliceEid)!;
    const bobBefore = world.getTransform(bobEid)!;

    host.step();
    expect(world.getTransform(aliceEid)).toEqual(aliceBefore);
    expect(world.getTransform(bobEid)).toEqual(bobBefore);
    expect(world.getTransform(aliceEid)?.space).toBe("default");
    expect(connAlice.events().some((event) => event.name === "travel")).toBe(false);
    expect(connBob.events().some((event) => event.name === "travel")).toBe(false);
  });

  it("handles two players traveling independently with per-session map events", async () => {
    const { host } = await makeHost({ worldId: "portal-pair" });
    const world = host.server.world;
    const connA = new FakeConnection("alice");
    const connB = new FakeConnection("bob");
    const aEid = join(host, connA, "alice").entityId as number;
    const bEid = join(host, connB, "bob").entityId as number;
    step(host, 1);
    connA.clear();
    connB.clear();

    const portalDefault = inSpace(world, "portal", "default")[0]!;
    const portalIslet = inSpace(world, "portal", "islet")[0]!;
    const defaultTransform = world.getTransform(portalDefault)!;
    const isletTransform = world.getTransform(portalIslet)!;
    const toIslet = world.getComponent(portalDefault, Portal)!;
    const toDefault = world.getComponent(portalIslet, Portal)!;

    world.updateTransform(aEid, { x: defaultTransform.x, y: defaultTransform.y, space: "default" });
    world.updateTransform(bEid, { x: isletTransform.x, y: isletTransform.y, space: "islet" });

    const tick = host.tick + 1;
    host.step();
    expect(world.getTransform(aEid)).toEqual({
      x: toIslet.targetX,
      y: toIslet.targetY,
      space: "islet",
    });
    expect(world.getTransform(bEid)).toEqual({
      x: toDefault.targetX,
      y: toDefault.targetY,
      space: "default",
    });
    expect(world.getComponent(aEid, ActionCooldowns)?.portalReadyTick).toBe(
      tick + PORTAL_COOLDOWN_TICKS,
    );
    expect(world.getComponent(bEid, ActionCooldowns)?.portalReadyTick).toBe(
      tick + PORTAL_COOLDOWN_TICKS,
    );

    const eventsA = connA.events();
    const eventsB = connB.events();
    for (const events of [eventsA, eventsB]) {
      expect(events).toContainEqual({
        name: "travel",
        payload: {
          entityId: aEid,
          fromSpace: "default",
          toSpace: "islet",
          x: toIslet.targetX,
          y: toIslet.targetY,
        },
      });
      expect(events).toContainEqual({
        name: "travel",
        payload: {
          entityId: bEid,
          fromSpace: "islet",
          toSpace: "default",
          x: toDefault.targetX,
          y: toDefault.targetY,
        },
      });
    }
    expect(
      eventsA.filter((event) => event.name === "map").map((event) => event.payload.space),
    ).toEqual(["islet"]);
    expect(
      eventsB.filter((event) => event.name === "map").map((event) => event.payload.space),
    ).toEqual(["default"]);
  });

  it("persists portals across restore and emits the islet map to a resumed islet player", async () => {
    const store = new MemoryWorldStore();
    const { host: host1 } = await makeHost({ store, worldId: "portal-restore" });
    const world1 = host1.server.world;
    const conn1 = new FakeConnection("alice");
    const aliceEid = join(host1, conn1, "alice").entityId as number;
    step(host1, 1);
    conn1.clear();

    const portalDefault = inSpace(world1, "portal", "default")[0]!;
    const portalIslet = inSpace(world1, "portal", "islet")[0]!;
    const defaultPortalTransform = world1.getTransform(portalDefault)!;

    world1.updateTransform(aliceEid, {
      x: defaultPortalTransform.x,
      y: defaultPortalTransform.y,
      space: "default",
    });
    step(host1, 1); // portal teleports alice into islet
    step(host1, 3); // settle at landing target
    expect(world1.getTransform(aliceEid)?.space).toBe("islet");
    const savedTransform = world1.getTransform(aliceEid)!;
    const savedPortals = world1.findByKind("portal").map((eid) => ({
      id: eid,
      transform: world1.getTransform(eid),
      portal: world1.getComponent(eid, Portal),
    }));
    expect(savedPortals).toHaveLength(2);
    await host1.saveNow();

    const { host: host2 } = await makeHost({
      store,
      worldId: "portal-restore",
      game: createSurvivalGame(),
    });
    const world2 = host2.server.world;
    expect(host2.tick).toBe(host1.tick);
    const restoredPortals = world2.findByKind("portal").map((eid) => ({
      id: eid,
      transform: world2.getTransform(eid),
      portal: world2.getComponent(eid, Portal),
    }));
    expect(restoredPortals).toEqual(savedPortals);
    expect(world2.getTransform(aliceEid)).toEqual(savedTransform);
    expect(restoredPortals.map((entry) => entry.transform?.space).sort()).toEqual([
      "default",
      "islet",
    ]);

    const conn2 = new FakeConnection("alice-2");
    const welcome2 = join(host2, conn2, "alice");
    expect(welcome2.entityId).toBe(aliceEid);
    host2.step();
    const fullState = conn2.states().find((state) => state.full === true);
    expect(fullState).toBeDefined();
    const mapEvent = (fullState!.events as AnyEvent[]).find((event) => event.name === "map");
    expect(mapEvent?.payload).toEqual(buildMapPayload(ISLET_MAP, ISLET_SPACE));
    expect(mapEvent?.payload.space).toBe("islet");
    expect(mapEvent?.payload.name).toBe("副岛");
    const view = conn2.view();
    expect(view.has(portalIslet)).toBe(true);
    expect(view.has(portalDefault)).toBe(false);

    // New joiners still spawn on the default island and receive its map.
    const conn3 = new FakeConnection("carol");
    join(host2, conn3, "carol");
    host2.step();
    const carolFull = conn3.states().find((state) => state.full === true);
    const carolMap = (carolFull!.events as AnyEvent[]).find((event) => event.name === "map");
    expect(carolMap?.payload).toEqual(buildMapPayload(SURVIVAL_MAP, "default"));
  });
});

describe("survival space isolation and space-aware gameplay", () => {
  it("isolates visibility, gathering and wall collision between spaces", async () => {
    const { host } = await makeHost({ worldId: "space-isolation" });
    const world = host.server.world;
    const connAlice = new FakeConnection("alice");
    const connBob = new FakeConnection("bob");
    const aliceEid = join(host, connAlice, "alice").entityId as number;
    const bobEid = join(host, connBob, "bob").entityId as number;
    step(host, 1); // initial full sync

    const portalDefault = inSpace(world, "portal", "default")[0]!;
    const portalIslet = inSpace(world, "portal", "islet")[0]!;
    const isletSpawn = findIsletSpawnPoint();
    world.updateTransform(bobEid, { x: isletSpawn.x, y: isletSpawn.y, space: "islet" });
    step(host, 1);

    const viewA = connAlice.view();
    const viewB = connBob.view();
    expect(viewA.has(aliceEid)).toBe(true);
    expect(viewA.has(bobEid)).toBe(false);
    expect(viewB.has(bobEid)).toBe(true);
    expect(viewB.has(aliceEid)).toBe(false);
    expect(viewA.has(portalDefault)).toBe(true);
    expect(viewA.has(portalIslet)).toBe(false);
    expect(viewB.has(portalIslet)).toBe(true);
    expect(viewB.has(portalDefault)).toBe(false);

    // Choose a default driftwood tile far from every islet resource/crop.
    const isletResourcePositions = [
      ...inSpace(world, "tree", "islet"),
      ...inSpace(world, "driftwood", "islet"),
      ...inSpace(world, "stone", "islet"),
      ...inSpace(world, "berry_bush", "islet"),
      ...inSpace(world, "iron_rock", "islet"),
      ...inSpace(world, "herb", "islet"),
    ].map((eid) => world.getTransform(eid)!);
    const driftwood = inSpace(world, "driftwood", "default").find((eid) => {
      const t = world.getTransform(eid)!;
      return isletResourcePositions.every(
        (other) => Math.hypot(t.x - other.x, t.y - other.y) > 4,
      );
    })!;
    expect(driftwood).toBeDefined();
    const nodeTransform = world.getTransform(driftwood)!;
    const nodeBefore = world.getComponent(driftwood, ResourceNode)!;

    // Bob stands at the same coordinates in islet: target is in another space.
    world.updateTransform(bobEid, {
      x: nodeTransform.x,
      y: nodeTransform.y,
      space: "islet",
    });
    world.updateTransform(aliceEid, {
      x: nodeTransform.x,
      y: nodeTransform.y,
      space: "default",
    });
    connBob.clear();
    sendCommand(host, connBob, "gather", { target: driftwood });
    host.step();
    expect(world.getComponent(driftwood, ResourceNode)).toEqual(nodeBefore);
    expect(
      connBob.events().some((event) => event.name === "gather"),
    ).toBe(false);
    expect(
      connBob.events().some(
        (event) =>
          event.name === "notice" &&
          event.payload?.level === "warn" &&
          event.payload?.message === "附近没有可采集的资源",
      ),
    ).toBe(true);

    connAlice.clear();
    sendCommand(host, connAlice, "gather", { target: driftwood });
    host.step();
    expect(world.getComponent(driftwood, ResourceNode)?.remaining).toBe(
      nodeBefore.remaining - 1,
    );

    // Movement uses the islet map, not the default map: find a safe islet tile
    // that is water on the default island map.
    let isletLandDefaultWater: { x: number; y: number } | null = null;
    for (let ty = 1; ty < ISLET_HEIGHT - 1 && isletLandDefaultWater === null; ty += 1) {
      for (let tx = 1; tx < ISLET_WIDTH - 1 && isletLandDefaultWater === null; tx += 1) {
        if (tileAt(ISLET_MAP, tx, ty) === TILE_WATER) continue;
        if (tileAt(SURVIVAL_MAP, tx, ty) !== TILE_WATER) continue;
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (!isPositionSafeFromTide(ISLET_MAP, x, y, PLAYER_RADIUS)) continue;
        isletLandDefaultWater = { x, y };
      }
    }
    expect(isletLandDefaultWater).not.toBeNull();
    const landSpot = isletLandDefaultWater!;
    world.updateTransform(bobEid, { ...landSpot, space: "islet" });

    // A default-space wall at the destination must not block an islet player.
    const wallEid = world.createEntity("wall", {
      transform: { x: landSpot.x + 0.225, y: landSpot.y, space: "default" },
    });
    expect(isBlockedByWalls(world, "default", landSpot.x, landSpot.y, PLAYER_RADIUS)).toBe(true);
    expect(isBlockedByWalls(world, "islet", landSpot.x, landSpot.y, PLAYER_RADIUS)).toBe(false);
    connBob.clear();
    sendCommand(host, connBob, "move", { dx: 1, dy: 0 });
    host.step();
    expect(world.getTransform(bobEid)!.x).toBeGreaterThan(landSpot.x);
    expect(world.getTransform(bobEid)!.space).toBe("islet");
    expect(world.hasEntity(wallEid)).toBe(true);
  });

  it("supports place, plant, drink and sethome in the islet space", async () => {
    const { host } = await makeHost({ worldId: "islet-commands" });
    const world = host.server.world;
    const conn = new FakeConnection("alice");
    const aliceEid = join(host, conn, "alice").entityId as number;
    step(host, 1);
    const spawn = findIsletSpawnPoint();
    world.updateTransform(aliceEid, { x: spawn.x, y: spawn.y, space: "islet" });

    let inv = createEmptyInventory();
    inv = addItem(inv, "campfire", 1)!;
    inv = addItem(inv, "berry", 3)!;
    inv = addItem(inv, "wood", 2)!;
    world.setComponent(aliceEid, Inventory, inv);

    const placeSpot = findFreeSpotNear(world, "islet", ISLET_MAP, spawn, {
      eidToIgnore: aliceEid,
    });
    conn.clear();
    sendCommand(host, conn, "place", { slot: 0, x: placeSpot.x, y: placeSpot.y });
    host.step();
    expect(conn.events()).toContainEqual({
      name: "placed",
      payload: expect.objectContaining({
        itemId: "campfire",
        x: placeSpot.x,
        y: placeSpot.y,
      }),
    });
    const campfires = inSpace(world, "campfire", "islet");
    expect(campfires).toHaveLength(1);
    expect(world.getComponent(campfires[0]!, Campfire)).toBeDefined();

    const plantSpot = findFreeSpotNear(world, "islet", ISLET_MAP, spawn, {
      eidToIgnore: aliceEid,
      maxRange: 2.8,
    });
    inv = world.getComponent(aliceEid, Inventory)!;
    const berrySlot = inv.slots.findIndex((slot) => slot?.itemId === "berry");
    conn.clear();
    sendCommand(host, conn, "plant", { slot: berrySlot, x: plantSpot.x, y: plantSpot.y });
    host.step();
    const crops = inSpace(world, "crop", "islet");
    expect(crops).toHaveLength(1);
    // Commands run before systems, so the crop gets that tick's spring growth.
    const crop = world.getComponent(crops[0]!, Crop)!;
    expect(crop.ready).toBe(false);
    expect(crop.growth).toBeGreaterThan(0);
    expect(world.getTransform(crops[0]!)?.space).toBe("islet");

    // Find an islet shore position with water within drinking range.
    let shore: { x: number; y: number } | null = null;
    for (let ty = 1; ty < ISLET_HEIGHT - 1 && shore === null; ty += 1) {
      for (let tx = 1; tx < ISLET_WIDTH - 1 && shore === null; tx += 1) {
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (!isPositionSafeFromTide(ISLET_MAP, x, y, PLAYER_RADIUS)) continue;
        if (!hasWaterWithin(ISLET_MAP, x, y, 2.0)) continue;
        shore = { x, y };
      }
    }
    expect(shore).not.toBeNull();
    world.updateTransform(aliceEid, { ...shore!, space: "islet" });
    world.setComponent(aliceEid, Needs, {
      hunger: 80,
      maxHunger: 100,
      thirst: 50,
      maxThirst: 100,
    });
    conn.clear();
    sendCommand(host, conn, "drink", {});
    host.step();
    const drinkEvent = conn.events().find((event) => event.name === "drink");
    expect(drinkEvent?.payload).toEqual({ entityId: aliceEid, thirst: 80 });
    expect(world.getComponent(aliceEid, Needs)!.thirst).toBeGreaterThan(79);

    // A bed in islet sets a home respawn point in islet.
    const bedX = shore!.x + 0.5;
    const bedY = shore!.y;
    world.createEntity("bed", {
      transform: { x: bedX, y: bedY, space: "islet" },
    });
    world.updateTransform(aliceEid, { x: shore!.x, y: shore!.y, space: "islet" });
    conn.clear();
    sendCommand(host, conn, "sethome", {});
    host.step();
    expect(world.getComponent(aliceEid, SpawnPoint)).toEqual({
      x: bedX,
      y: bedY,
      space: "islet",
    });
    expect(conn.events()).toContainEqual({
      name: "home-set",
      payload: { entityId: aliceEid, x: bedX, y: bedY },
    });
  });

  it("replenishes daily rabbits and boars per space with per-space events", async () => {
    const { host } = await makeHost({ worldId: "ecology-spaces" });
    const world = host.server.world;
    const conn = new FakeConnection("alice");
    join(host, conn, "alice");
    step(host, 1);

    expect(inSpace(world, "rabbit", "default")).toHaveLength(RABBIT_COUNT);
    expect(inSpace(world, "boar", "default")).toHaveLength(6);
    expect(inSpace(world, "rabbit", "islet")).toHaveLength(ISLET_RABBIT_COUNT);
    expect(inSpace(world, "boar", "islet")).toHaveLength(ISLET_BOAR_COUNT);

    // Deplete only the islet populations.
    for (const eid of [
      ...inSpace(world, "rabbit", "islet"),
      ...inSpace(world, "boar", "islet"),
    ]) {
      world.destroyEntity(eid);
    }
    expect(inSpace(world, "rabbit", "islet")).toHaveLength(0);
    expect(inSpace(world, "boar", "islet")).toHaveLength(0);
    world.setTick(1199);
    conn.clear();
    host.step(); // day 2 at tick 1200 (spring)
    expect(inSpace(world, "rabbit", "default")).toHaveLength(RABBIT_COUNT + 2);
    expect(inSpace(world, "boar", "default")).toHaveLength(6 + 1);
    expect(inSpace(world, "rabbit", "islet")).toHaveLength(ISLET_RABBIT_MIN_PER_DAY + 1);
    expect(inSpace(world, "boar", "islet")).toHaveLength(ISLET_BOAR_MIN_PER_DAY + 1);
    const day2Events = conn.events();
    expect(day2Events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 2, spawned: 2, space: "default" },
    });
    expect(day2Events).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: 1, space: "default" },
    });
    expect(day2Events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 2, spawned: ISLET_RABBIT_MIN_PER_DAY + 1, space: "islet" },
    });
    expect(day2Events).toContainEqual({
      name: "boars-returned",
      payload: { day: 2, spawned: ISLET_BOAR_MIN_PER_DAY + 1, space: "islet" },
    });
    const isletPortal = inSpace(world, "portal", "islet")[0]!;
    const portalPos = world.getTransform(isletPortal)!;
    for (const eid of [
      ...inSpace(world, "rabbit", "islet"),
      ...inSpace(world, "boar", "islet"),
    ]) {
      const transform = world.getTransform(eid)!;
      expect(isPositionSafeFromTide(ISLET_MAP, transform.x, transform.y, PLAYER_RADIUS)).toBe(true);
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(ISLET_MAP, transform.x, transform.y),
      );
      expect(
        Math.hypot(transform.x - portalPos.x, transform.y - portalPos.y),
      ).toBeGreaterThan(1.0);
    }

    // Deplete only default rabbits on day 3 (summer); both spaces get births.
    for (const eid of inSpace(world, "rabbit", "default")) world.destroyEntity(eid);
    world.setTick(2399);
    conn.clear();
    host.step(); // day 3 at tick 2400
    expect(inSpace(world, "rabbit", "default")).toHaveLength(RABBIT_MIN_PER_DAY + 2);
    expect(inSpace(world, "boar", "default")).toHaveLength(8);
    expect(inSpace(world, "rabbit", "islet")).toHaveLength(ISLET_RABBIT_MIN_PER_DAY + 2);
    expect(inSpace(world, "boar", "islet")).toHaveLength(ISLET_BOAR_MIN_PER_DAY + 2);
    const day3Events = conn.events();
    expect(day3Events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: RABBIT_MIN_PER_DAY + 2, space: "default" },
    });
    expect(day3Events).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 1, space: "default" },
    });
    expect(day3Events).toContainEqual({
      name: "rabbits-returned",
      payload: { day: 3, spawned: 1, space: "islet" },
    });
    expect(day3Events).toContainEqual({
      name: "boars-returned",
      payload: { day: 3, spawned: 1, space: "islet" },
    });
  });

  it("spawns night wolves per occupied space and destroys all wolves at day", async () => {
    const { host } = await makeHost({ worldId: "wolves-spaces" });
    const world = host.server.world;
    const connA = new FakeConnection("alice");
    const connB = new FakeConnection("bob");
    const aliceEid = join(host, connA, "alice").entityId as number;
    const bobEid = join(host, connB, "bob").entityId as number;
    step(host, 1);
    const isletSpawn = findIsletSpawnPoint();
    world.updateTransform(bobEid, { x: isletSpawn.x, y: isletSpawn.y, space: "islet" });

    world.setTick(839);
    host.step(); // tick 840: night of day 1
    const wolves = world.findByKind("wolf");
    expect(wolves).toHaveLength(4);
    const defaultWolves = inSpace(world, "wolf", "default");
    const isletWolves = inSpace(world, "wolf", "islet");
    expect(defaultWolves).toHaveLength(2);
    expect(isletWolves).toHaveLength(2);
    const playerPositions = {
      default: world.getTransform(aliceEid)!,
      islet: world.getTransform(bobEid)!,
    };
    for (const eid of defaultWolves) {
      const transform = world.getTransform(eid)!;
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      expect(
        Math.hypot(
          transform.x - playerPositions.default.x,
          transform.y - playerPositions.default.y,
        ),
      ).toBeGreaterThanOrEqual(WOLF_MIN_PLAYER_DISTANCE);
    }
    for (const eid of isletWolves) {
      const transform = world.getTransform(eid)!;
      expect(tileAtPosition(ISLET_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      expect(
        Math.hypot(transform.x - playerPositions.islet.x, transform.y - playerPositions.islet.y),
      ).toBeGreaterThanOrEqual(WOLF_MIN_PLAYER_DISTANCE);
    }
    const worldEid = world.findByKind("world")[0]!;
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(1);

    // Same night does not spawn more.
    step(host, 10);
    expect(inSpace(world, "wolf", "default")).toHaveLength(2);
    expect(inSpace(world, "wolf", "islet")).toHaveLength(2);

    // Day removes wolves from both spaces.
    world.setTick(1199);
    host.step(); // tick 1200: day 2
    expect(world.findByKind("wolf")).toHaveLength(0);
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(1);
  });

  it("spawns wolves only in spaces with living players", async () => {
    // Only one living player in the islet: only islet wolves spawn.
    const { host } = await makeHost({ worldId: "wolves-islet-only" });
    const world = host.server.world;
    const conn = new FakeConnection("bob");
    const bobEid = join(host, conn, "bob").entityId as number;
    step(host, 1);
    const isletSpawn = findIsletSpawnPoint();
    world.updateTransform(bobEid, { x: isletSpawn.x, y: isletSpawn.y, space: "islet" });
    world.setTick(839);
    host.step();
    expect(inSpace(world, "wolf", "default")).toHaveLength(0);
    expect(inSpace(world, "wolf", "islet")).toHaveLength(2);

    // No living players at night -> no wolves.
    const { host: deadHost } = await makeHost({ worldId: "wolves-no-players" });
    const deadWorld = deadHost.server.world;
    const deadConn = new FakeConnection("dead");
    const deadEid = join(deadHost, deadConn, "dead").entityId as number;
    step(deadHost, 1);
    deadWorld.setComponent(deadEid, Dead, { respawnAtTick: deadHost.tick + 100000 });
    for (const eid of deadWorld.findByKind("wolf")) deadWorld.destroyEntity(eid);
    deadWorld.setTick(839);
    deadHost.step();
    expect(deadWorld.findByKind("wolf")).toHaveLength(0);
    expect(deadWorld.getComponent(deadWorld.findByKind("world")[0]!, HuntCycle)?.lastNightDay).toBe(1);
  });

  it("respawns at SpawnPoint space (islet) or default spawn when unset", async () => {
    const { host } = await makeHost({ worldId: "respawn-space" });
    const world = host.server.world;
    const conn = new FakeConnection("alice");
    const aliceEid = join(host, conn, "alice").entityId as number;
    step(host, 1);
    const isletSpawn = findIsletSpawnPoint();
    world.setComponent(aliceEid, SpawnPoint, {
      x: isletSpawn.x,
      y: isletSpawn.y,
      space: "islet",
    });
    world.updateTransform(aliceEid, { x: 10, y: 10, space: "default" });
    world.setComponent(aliceEid, Health, { current: 0, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    host.step();
    expect(world.hasComponent(aliceEid, Dead)).toBe(true);
    step(host, 59);
    expect(host.tick).toBe(61);
    expect(world.hasComponent(aliceEid, Dead)).toBe(true);
    host.step(); // respawn tick 62
    expect(world.hasComponent(aliceEid, Dead)).toBe(false);
    expect(world.getTransform(aliceEid)).toEqual({
      x: isletSpawn.x,
      y: isletSpawn.y,
      space: "islet",
    });

    // Without a SpawnPoint, respawn falls back to the default island spawn ring.
    world.removeComponent(aliceEid, SpawnPoint);
    world.updateTransform(aliceEid, { x: 10, y: 10, space: "islet" });
    world.setComponent(aliceEid, Health, { current: 0, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    host.step();
    expect(world.hasComponent(aliceEid, Dead)).toBe(true);
    step(host, 60);
    expect(world.hasComponent(aliceEid, Dead)).toBe(false);
    const defaultSpawn = playerSpawnPosition(SURVIVAL_MAP, 0);
    expect(world.getTransform(aliceEid)).toEqual({
      x: defaultSpawn.x,
      y: defaultSpawn.y,
      space: "default",
    });
  });
});

describe("survival multi-region offline evolution", () => {
  it("applies per-space day replenishment and final wolves per occupied space", () => {
    const world = makeSurvivalWorld();
    for (const eid of [
      ...inSpace(world, "rabbit", "default"),
      ...inSpace(world, "boar", "default"),
      ...inSpace(world, "rabbit", "islet"),
      ...inSpace(world, "boar", "islet"),
    ]) {
      world.destroyEntity(eid);
    }
    const defaultPlayer = createPlayerDirect(world, { space: "default" });
    const isletPlayer = createPlayerDirect(world, { space: "islet" });

    // Night of day 1: fresh pair in each occupied space.
    advanceOfflineWorld(world, 0, 900);
    expect(inSpace(world, "wolf", "default")).toHaveLength(2);
    expect(inSpace(world, "wolf", "islet")).toHaveLength(2);
    const worldEid = world.findByKind("world")[0]!;
    expect(world.getComponent(worldEid, HuntCycle)?.lastNightDay).toBe(1);
    const defaultPlayerTransform = world.getTransform(defaultPlayer)!;
    const isletPlayerTransform = world.getTransform(isletPlayer)!;
    for (const eid of inSpace(world, "wolf", "default")) {
      const transform = world.getTransform(eid)!;
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      expect(
        Math.hypot(transform.x - defaultPlayerTransform.x, transform.y - defaultPlayerTransform.y),
      ).toBeGreaterThanOrEqual(WOLF_MIN_PLAYER_DISTANCE);
    }
    for (const eid of inSpace(world, "wolf", "islet")) {
      const transform = world.getTransform(eid)!;
      expect(tileAtPosition(ISLET_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      expect(
        Math.hypot(transform.x - isletPlayerTransform.x, transform.y - isletPlayerTransform.y),
      ).toBeGreaterThanOrEqual(WOLF_MIN_PLAYER_DISTANCE);
    }

    // Daytime at tick 1200: per-space replenishment + spring births and all wolves removed.
    advanceOfflineWorld(world, 900, 1200);
    expect(world.findByKind("wolf")).toHaveLength(0);
    expect(inSpace(world, "rabbit", "default")).toHaveLength(RABBIT_MIN_PER_DAY + 2);
    expect(inSpace(world, "boar", "default")).toHaveLength(3);
    expect(inSpace(world, "rabbit", "islet")).toHaveLength(ISLET_RABBIT_MIN_PER_DAY + 1);
    expect(inSpace(world, "boar", "islet")).toHaveLength(ISLET_BOAR_MIN_PER_DAY + 1);
    for (const eid of [
      ...inSpace(world, "rabbit", "default"),
      ...inSpace(world, "boar", "default"),
    ]) {
      const transform = world.getTransform(eid)!;
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(SURVIVAL_MAP, transform.x, transform.y),
      );
    }
    for (const eid of [
      ...inSpace(world, "rabbit", "islet"),
      ...inSpace(world, "boar", "islet"),
    ]) {
      const transform = world.getTransform(eid)!;
      expect([TILE_GRASS, TILE_FOREST]).toContain(
        tileAtPosition(ISLET_MAP, transform.x, transform.y),
      );
    }
    expect(world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 1,
      lastDay: 2,
      lastBoarDay: 2,
    });

    // Multi-day jump (days 3-4, summer) adds births each day, capped per space.
    advanceOfflineWorld(world, 1200, 3600);
    expect(inSpace(world, "rabbit", "default")).toHaveLength(14);
    expect(inSpace(world, "boar", "default")).toHaveLength(7);
    expect(inSpace(world, "rabbit", "islet")).toHaveLength(7);
    expect(inSpace(world, "boar", "islet")).toHaveLength(5);

    // Offline progression never teleports players standing on portals.
    const portalDefault = inSpace(world, "portal", "default")[0]!;
    const portalTransform = world.getTransform(portalDefault)!;
    world.updateTransform(defaultPlayer, {
      x: portalTransform.x,
      y: portalTransform.y,
      space: "default",
    });
    advanceOfflineWorld(world, 3600, 3700);
    expect(world.getTransform(defaultPlayer)).toEqual({
      x: portalTransform.x,
      y: portalTransform.y,
      space: "default",
    });
  });

  it("respawns dead players offline at SpawnPoint space (islet) or default", () => {
    const world = makeSurvivalWorld();
    const isletSpawn = findIsletSpawnPoint();
    const deadAtHome = createPlayerDirect(world, {
      space: "islet",
      x: 10,
      y: 10,
      deadAtTick: 150,
      spawnPoint: { x: isletSpawn.x, y: isletSpawn.y, space: "islet" },
    });
    const deadDefault = createPlayerDirect(world, {
      space: "islet",
      x: 11,
      y: 10,
      deadAtTick: 150,
    });
    advanceOfflineWorld(world, 100, 200);
    expect(world.hasComponent(deadAtHome, Dead)).toBe(false);
    expect(world.getTransform(deadAtHome)).toEqual({
      x: isletSpawn.x,
      y: isletSpawn.y,
      space: "islet",
    });
    expect(world.hasComponent(deadDefault, Dead)).toBe(false);
    const defaultSpawn = playerSpawnPosition(SURVIVAL_MAP, 1);
    expect(world.getTransform(deadDefault)).toEqual({
      x: defaultSpawn.x,
      y: defaultSpawn.y,
      space: "default",
    });
  });
});

describe("survival survival systems list includes portal", () => {
  it("puts portalSystem between movement and resources", () => {
    const names = survivalSystems.map((system) => system.name);
    expect(names).toEqual([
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
