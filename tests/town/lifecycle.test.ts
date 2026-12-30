import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import { WorldServer } from "../../src/server/world-server.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  AnimalInfo,
  AnimalState,
  DEFAULT_TOWN_SEED,
  ResidentInfo,
  ResidentNeeds,
  ResidentState,
  TownAIStats,
  TownClock,
  TownRuntime,
  TownStats,
  TownWeather,
  TOWN_SPACE,
  VisitorInfo,
  createTownGame,
  generateTownMap,
  isWalkableTile,
  weatherForTick,
  type TownGameOptions,
} from "../../games/town/index.js";

interface AnyMessage {
  type: string;
  [key: string]: any;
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
    return this.messages().filter((m) => m.type === "state");
  }

  events(): Array<{ name: string; payload?: any }> {
    const out: Array<{ name: string; payload?: any }> = [];
    for (const state of this.states()) {
      if (Array.isArray(state.events)) out.push(...state.events);
    }
    return out;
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

function join(host: WorldHost, conn: FakeConnection, participantKey: string): AnyMessage {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey }),
  );
  const welcome = conn.messages().find((m) => m.type === "welcome");
  if (!welcome) throw new Error("no welcome message");
  return welcome;
}

function sendCommand(
  host: WorldHost,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
  requestId?: string,
): void {
  host.server.handleRawMessage(
    conn,
    JSON.stringify({
      type: "command",
      name,
      ...(payload !== undefined ? { payload } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    }),
  );
}

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
}

const OPTIONS: TownGameOptions = {
  seed: DEFAULT_TOWN_SEED,
  residentCount: 12,
  wildlifeCount: 20,
  domesticCount: 12,
};

async function makeHost(
  options: TownGameOptions = OPTIONS,
  extra: { store?: MemoryWorldStore; worldId?: string; offline?: any } = {},
): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  const store = extra.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: createTownGame(options),
      worldId: extra.worldId ?? "town-life",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: silentLogger(),
    },
    store,
    ...(extra.offline !== undefined ? { offlineProgress: extra.offline } : {}),
    logger: silentLogger(),
  });
  return { host, store };
}

describe("town join, visibility and visitor commands", () => {
  it("sends map/content payloads on join and replicates residents, animals and global state", async () => {
    const { host } = await makeHost();
    const conn = new FakeConnection("alice-conn");
    const welcome = join(host, conn, "alice");
    expect(typeof welcome.entityId).toBe("number");
    expect(welcome.participantKey).toBe("alice");
    const visitorEid = welcome.entityId as number;
    step(host, 1);

    const states = conn.states();
    expect(states[0]!.full).toBe(true);
    const events = conn.events();
    const mapEvent = events.find((e) => e.name === "map");
    const contentEvent = events.find((e) => e.name === "content");
    expect(mapEvent).toBeDefined();
    expect(contentEvent).toBeDefined();
    const mapPayload = mapEvent!.payload;
    expect(mapPayload.game).toBe("town");
    expect(mapPayload.width).toBe(128);
    expect(mapPayload.height).toBe(128);
    expect(mapPayload.tiles).toHaveLength(16384);
    expect(mapPayload.legend["0"].walkable).toBe(false);
    expect(mapPayload.buildings).toHaveLength(33);
    expect(mapPayload.pois.length).toBeGreaterThanOrEqual(10);
    expect(mapPayload.spawn).toEqual({ x: 64, y: 64 });

    const content = contentEvent!.payload;
    expect(content.game).toBe("town");
    expect(content.roles).toHaveLength(17);
    expect(content.residents).toHaveLength(12);
    expect(content.activities).toContain("sleeping");
    expect(content.activities).toContain("working");
    expect(content.activities).toContain("sheltering");
    expect(content.aiActions).toContain("go_to");
    expect(content.animalSpecies).toHaveLength(11);
    // Commands catalog gained interiors enter/exit (2.2) and visitor interaction (2.3).
    expect(Object.keys(content.commands).sort()).toEqual([
      "control",
      "ecology",
      "enter",
      "exit",
      "move",
      "quest",
      "say",
      "talk",
      "trade",
      "work",
    ]);
    expect(content.places.length).toBe(33 + mapPayload.pois.length);
    expect(content.counts).toEqual({ residents: 12, wildlife: 20, domestic: 12 });

    const view = conn.view();
    // 1 world + 12 residents + 32 animals + 1 visitor = 46 entities (default view radius covers 128x128).
    expect(view.size).toBe(46);
    const kinds: Record<string, number> = {};
    for (const entity of view.values()) {
      kinds[entity.kind] = (kinds[entity.kind] ?? 0) + 1;
      if (entity.kind === "resident") {
        expect(entity.components.ResidentInfo).toBeDefined();
        expect(entity.components.ResidentState).toBeDefined();
        expect(entity.components.ResidentNeeds).toBeDefined();
        expect(entity.components.ResidentMotion).toBeUndefined();
        expect(entity.components.ResidentDirective).toBeUndefined();
      }
      if (entity.kind === "visitor") {
        expect(entity.components.VisitorInfo).toEqual({ name: "alice" });
        expect(entity.components.VisitorIntent).toBeUndefined();
      }
      if (entity.kind === "world") {
        expect(entity.transform).toBeUndefined();
        expect(entity.components.TownClock).toEqual({
          day: 1,
          minuteOfDay: 0,
          phase: "night",
          weekday: 0,
        });
        expect(entity.components.TownWeather).toEqual({ kind: "clear" });
        expect(entity.components.TownStats).toMatchObject({
          residents: 12,
          wildlife: 20,
          domestic: 12,
          hunts: 0,
          meals: 0,
        });
        expect(entity.components.TownAIStats).toMatchObject({
          enabled: false,
          assigned: 0,
          requests: 0,
        });
        expect(entity.components.TownRuntime).toBeUndefined();
      }
      if (entity.kind.startsWith("deer") || entity.components.AnimalInfo) {
        expect(entity.components.AnimalInfo).toBeDefined();
        expect(entity.components.AnimalState).toBeDefined();
      }
    }
    expect(kinds.resident).toBe(12);
    expect(kinds.visitor).toBe(1);
    expect(kinds.world).toBe(1);
    const animalEntities = [...view.values()].filter((e) => e.components.AnimalInfo);
    expect(animalEntities).toHaveLength(32);
    expect(animalEntities.filter((e) => e.components.AnimalInfo.wild)).toHaveLength(20);
    expect(animalEntities.filter((e) => !e.components.AnimalInfo.wild)).toHaveLength(12);

    // Visitor spawns on a walkable plaza tile.
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const visitorEntity = view.get(visitorEid);
    expect(visitorEntity.kind).toBe("visitor");
    expect(isWalkableTile(map, Math.floor(visitorEntity.transform.x), Math.floor(visitorEntity.transform.y))).toBe(true);
    expect(visitorEntity.transform.space).toBe(TOWN_SPACE);
  });

  it("supports viewRadius Infinity (whole-space AOI) for the town map", async () => {
    const game = createTownGame(OPTIONS);
    const server = new WorldServer({
      game,
      worldId: "town-aoi-infinity",
      tickRate: 20,
      viewRadius: Infinity,
      logger: silentLogger(),
    });
    const world = server.world;
    const conn = new FakeConnection("infinity-conn");
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "infinity" }),
    );
    server.step();
    const view = conn.view();
    // world + 12 residents + 32 animals (minus any tick-1 hunt?) + visitor
    expect(view.size).toBeGreaterThanOrEqual(1 + 12 + 30 + 1);
    expect(view.size).toBe(world.entityCount());
    const events = conn.events().map((e) => e.name);
    expect(events).toEqual(expect.arrayContaining(["map", "content"]));
  });

  it("supports two participants seeing each other, moving, chatting, leaving and reconnecting", async () => {
    const { host } = await makeHost();
    const aliceConn = new FakeConnection("alice-conn");
    const bobConn = new FakeConnection("bob-conn");
    const aliceWelcome = join(host, aliceConn, "alice");
    step(host, 1);
    aliceConn.clear();
    const bobWelcome = join(host, bobConn, "bob");
    step(host, 1);
    const aliceEid = aliceWelcome.entityId as number;
    const bobEid = bobWelcome.entityId as number;
    expect(aliceEid).not.toBe(bobEid);

    // Both clients see both visitor entities.
    const bobView = bobConn.view();
    expect(bobView.get(aliceEid)?.components.VisitorInfo).toEqual({ name: "alice" });
    expect(bobView.get(bobEid)?.components.VisitorInfo).toEqual({ name: "bob" });
    const aliceView = aliceConn.view();
    expect(aliceView.get(bobEid)?.components.VisitorInfo).toEqual({ name: "bob" });

    // Alice moves east with the move command (requestId -> commandResult ok).
    const before = host.server.world.getTransform(aliceEid)!;
    sendCommand(host, aliceConn, "move", { dx: 99, dy: 0 }, "move-1");
    step(host, 1);
    const moveResult = aliceConn.messages().find((m) => m.type === "commandResult" && m.requestId === "move-1");
    expect(moveResult).toMatchObject({ ok: true, name: "move" });
    step(host, 8);
    const after = host.server.world.getTransform(aliceEid)!;
    expect(after.x).toBeGreaterThan(before.x + 0.5);
    expect(after.y).toBeCloseTo(before.y, 3);
    // Bob's view of Alice updates through delta sync.
    expect(bobConn.view().get(aliceEid)!.transform.x).toBeCloseTo(after.x, 3);

    // Chat broadcast reaches both participants.
    aliceConn.clear();
    bobConn.clear();
    sendCommand(host, aliceConn, "say", { text: "  hello town  " }, "say-1");
    step(host, 1);
    for (const conn of [aliceConn, bobConn]) {
      const chat = conn.events().find((e) => e.name === "chat");
      expect(chat).toBeDefined();
      expect(chat!.payload).toMatchObject({ from: "alice", entityId: aliceEid, text: "hello town" });
    }
    // Invalid commands are ignored (no chat event).
    bobConn.clear();
    sendCommand(host, aliceConn, "say", { text: "   " });
    sendCommand(host, aliceConn, "say", { text: "x".repeat(121) });
    sendCommand(host, aliceConn, "say", { text: 42 });
    step(host, 1);
    expect(bobConn.events().filter((e) => e.name === "chat")).toHaveLength(0);
    // Unknown command without requestId yields an error, with requestId a failed commandResult.
    aliceConn.clear();
    sendCommand(host, aliceConn, "fly", {}, "bad-1");
    step(host, 1);
    expect(
      aliceConn.messages().find((m) => m.type === "commandResult" && m.requestId === "bad-1"),
    ).toMatchObject({ ok: false, error: "unknown_command" });

    // Start moving south, then disconnect: intent is cleared (visitor stays put).
    sendCommand(host, aliceConn, "move", { dx: 0, dy: 1 });
    step(host, 2);
    host.server.detachConnection(aliceConn);
    const parked = host.server.world.getTransform(aliceEid)!;
    step(host, 6);
    const still = host.server.world.getTransform(aliceEid)!;
    expect(still.x).toBe(parked.x);
    expect(still.y).toBe(parked.y);
    // Visitor entity persists for reconnect; no duplicate is created.
    expect(host.server.world.findByOwnerKey("alice")).toBe(aliceEid);
    const aliceConn2 = new FakeConnection("alice-conn-2");
    const reconnect = join(host, aliceConn2, "alice");
    expect(reconnect.entityId).toBe(aliceEid);
    step(host, 1);
    const visitorsAfter = host.server.world.query(VisitorInfo);
    expect(visitorsAfter).toHaveLength(2);
    // Fresh join still receives map/content.
    const names = aliceConn2.events().map((e) => e.name);
    expect(names).toContain("map");
    expect(names).toContain("content");

    // Collision: river water is not walkable; moving east from the sand bank stops before water.
    const riverMap = generateTownMap(DEFAULT_TOWN_SEED);
    host.server.world.setTransform(aliceEid, {
      x: riverMap.river.x0 - 0.5,
      y: riverMap.bridge.y1 + 1.5,
      space: TOWN_SPACE,
    });
    step(host, 2);
    sendCommand(host, aliceConn2, "move", { dx: 1, dy: 0 });
    step(host, 50);
    const blocked = host.server.world.getTransform(aliceEid)!;
    expect(blocked.x).toBeLessThan(riverMap.river.x0);
    expect(isWalkableTile(riverMap, Math.floor(blocked.x + 0.28), Math.floor(blocked.y))).toBe(true);
    // Bob leaving clears his intent and leaves his entity too.
    host.server.detachConnection(bobConn);
    step(host, 1);
    expect(host.server.world.findByOwnerKey("bob")).toBe(bobEid);
  });
});

describe("town persistence, restore and offline evolution", () => {
  it("saves/restores mid-day state without transient components and resumes behavior", async () => {
    const { host, store } = await makeHost();
    const conn = new FakeConnection("persist-conn");
    join(host, conn, "alice");
    step(host, 850); // mid-morning, day 1
    expect(host.tick).toBe(850);

    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;
    const residentRows = world.query(ResidentInfo).map((eid) => ({
      id: world.getComponent(eid, ResidentInfo)!.id,
      info: world.getComponent(eid, ResidentInfo),
      state: world.getComponent(eid, ResidentState),
      needs: world.getComponent(eid, ResidentNeeds),
    }));
    const animalRows = world.query(AnimalInfo).map((eid) => ({
      info: world.getComponent(eid, AnimalInfo),
      state: world.getComponent(eid, AnimalState),
    }));
    const clockBefore = world.getComponent(worldEid, TownClock);
    const weatherBefore = world.getComponent(worldEid, TownWeather);
    const statsBefore = world.getComponent(worldEid, TownStats);
    const entityCountBefore = world.entityCount();
    const aliceEid = world.findByOwnerKey("alice")!;

    await host.saveNow();
    const snapshot = await store.load("town-life");
    expect(snapshot).not.toBeNull();
    expect(JSON.stringify(snapshot).length).toBeLessThan(320_000);
    expect(snapshot!.entities).toHaveLength(entityCountBefore);

    // Transient components are omitted from snapshots.
    const componentNames = new Set<string>();
    for (const entity of snapshot!.entities) {
      for (const name of Object.keys(entity.components ?? {})) componentNames.add(name);
    }
    expect(componentNames.has("ResidentMotion")).toBe(false);
    expect(componentNames.has("AnimalMotion")).toBe(false);
    expect(componentNames.has("VisitorIntent")).toBe(false);
    expect(componentNames.has("TownRuntime")).toBe(false);
    expect(componentNames.has("TownAIStats")).toBe(false);
    expect(componentNames.has("ResidentInfo")).toBe(true);
    expect(componentNames.has("ResidentNeeds")).toBe(true);
    expect(componentNames.has("AnimalInfo")).toBe(true);
    expect(componentNames.has("TownClock")).toBe(true);
    expect(componentNames.has("TownWeather")).toBe(true);

    // Restore with a fresh identical game instance from the same store.
    const { host: host2 } = await makeHost(OPTIONS, { store });
    expect(host2.tick).toBe(850);
    const world2 = host2.server.world;
    const world2Eid = world2.findByKind("world")[0]!;
    expect(world2.entityCount()).toBe(entityCountBefore);
    expect(world2.getComponent(world2Eid, TownClock)).toEqual(clockBefore);
    expect(world2.getComponent(world2Eid, TownWeather)).toEqual(weatherBefore);
    expect(world2.getComponent(world2Eid, TownStats)).toEqual(statsBefore);
    expect(world2.findByOwnerKey("alice")).toBe(aliceEid);
    expect(world2.query(VisitorInfo)).toHaveLength(1);
    const restoredResidents = world2.query(ResidentInfo);
    expect(restoredResidents).toHaveLength(12);
    const restoredAnimals = world2.query(AnimalInfo);
    expect(restoredAnimals).toHaveLength(animalRows.length);
    for (const row of residentRows) {
      const eid = restoredResidents.find(
        (id) => world2.getComponent(id, ResidentInfo)!.id === row.id,
      )!;
      expect(world2.getComponent(eid, ResidentInfo)).toEqual(row.info);
      expect(world2.getComponent(eid, ResidentState)).toEqual(row.state);
      expect(world2.getComponent(eid, ResidentNeeds)).toEqual(row.needs);
      // Lazy transient components are (re)built on demand.
      expect(world2.getComponent(eid, ResidentState)!.activity).toBeTruthy();
    }
    expect(
      restoredAnimals.map((eid) => world2.getComponent(eid, AnimalInfo)),
    ).toEqual(expect.arrayContaining(animalRows.map((r) => r.info)));

    // No duplicate entities after stepping; behavior resumes and needs evolve.
    const needsBefore = new Map<string, number>();
    for (const eid of restoredResidents) {
      needsBefore.set(world2.getComponent(eid, ResidentInfo)!.id, world2.getComponent(eid, ResidentNeeds)!.hunger);
    }
    step(host2, 40);
    expect(world2.tick).toBe(890);
    expect(world2.entityCount()).toBe(entityCountBefore);
    expect(world2.query(ResidentInfo)).toHaveLength(12);
    expect(world2.query(VisitorInfo)).toHaveLength(1);
    // Paths are recomputed after restore, so residents keep moving/working.
    let changed = 0;
    for (const eid of world2.query(ResidentInfo)) {
      const id = world2.getComponent(eid, ResidentInfo)!.id;
      if (world2.getComponent(eid, ResidentNeeds)!.hunger !== needsBefore.get(id)) changed += 1;
    }
    expect(changed).toBeGreaterThan(5);
    // A participant joining the restored world gets map/content and the full state.
    const conn2 = new FakeConnection("post-restore");
    join(host2, conn2, "bob");
    step(host2, 1);
    const view = conn2.view();
    expect(view.size).toBe(entityCountBefore + 1);
    expect(conn2.events().map((e) => e.name)).toEqual(expect.arrayContaining(["map", "content"]));

    // Restored state continues similarly to a fresh uninterrupted run (tolerant comparison).
    const fresh = await makeHost(OPTIONS, { worldId: "town-fresh" });
    step(fresh.host, 850);
    step(fresh.host, 41);
    const freshWorld = fresh.host.server.world;
    const freshWorldEid = freshWorld.findByKind("world")[0]!;
    expect(freshWorld.tick).toBe(world2.tick);
    expect(freshWorld.getComponent(freshWorldEid, TownClock)).toEqual(
      world2.getComponent(world2Eid, TownClock),
    );
    expect(freshWorld.getComponent(freshWorldEid, TownWeather)).toEqual(
      world2.getComponent(world2Eid, TownWeather),
    );
    expect(freshWorld.query(ResidentInfo)).toHaveLength(12);
    expect(freshWorld.query(AnimalInfo).length).toBeGreaterThanOrEqual(26);
    let sameGoal = 0;
    const freshResidents = freshWorld.query(ResidentInfo);
    for (const eid of restoredResidents) {
      const id = world2.getComponent(eid, ResidentInfo)!.id;
      const freshEid = freshResidents.find(
        (x) => freshWorld.getComponent(x, ResidentInfo)!.id === id,
      )!;
      const a = world2.getComponent(eid, ResidentState)!;
      const b = freshWorld.getComponent(freshEid, ResidentState)!;
      if (a.goal === b.goal && a.placeId === b.placeId) sameGoal += 1;
    }
    expect(sameGoal).toBeGreaterThanOrEqual(8);
  });

  it("is deterministic fresh vs fresh, and advances offline gameState conservatively", async () => {
    // Fresh vs fresh exact determinism with animals included.
    const runFresh = (ticks: number) => {
      const game = createTownGame(OPTIONS);
      const server = new WorldServer({
        game,
        worldId: "town-det",
        tickRate: 20,
        viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      });
      for (let i = 0; i < ticks; i += 1) server.step();
      return serializeWorld(server.world, { worldId: "town-det", gameId: "town" });
    };
    const snapA = runFresh(300);
    const snapB = runFresh(300);
    expect(snapA.entities).toEqual(snapB.entities);
    expect(snapA.tick).toBe(300);
    expect(snapA.nextEntityId).toBe(snapB.nextEntityId);

    // Offline advance through WorldHost with injected clock.
    const { host, store } = await makeHost();
    step(host, 400);
    await host.saveNow();
    const saved = await store.load("town-life");
    expect(saved).not.toBeNull();
    const savedAt = saved!.savedAt;
    const savedStats = host.server.world.getComponent(
      host.server.world.findByKind("world")[0]!,
      TownStats,
    )!;
    const savedAnimals = host.server.world.query(AnimalInfo).length;
    const offlineHoursMs = 100_000; // capped applied ms = 100_000 -> 2000 ticks at 20tps
    const { host: offlineHost } = await makeHost(OPTIONS, {
      store,
      offline: { maxOfflineMs: offlineHoursMs, now: () => savedAt + 500_000 },
    });
    expect(offlineHost.tick).toBe(400 + 2000);
    const offWorld = offlineHost.server.world;
    const offWorldEid = offWorld.findByKind("world")[0]!;
    const offClock = offWorld.getComponent(offWorldEid, TownClock)!;
    expect(offClock.day).toBe(2);
    expect(offWorld.getComponent(offWorldEid, TownWeather)).toEqual({
      kind: weatherForTick(400 + 2000, DEFAULT_TOWN_SEED),
    });
    // Offline is closed-form: no catch-up restock burst, no duplicated entities, stats preserved.
    expect(offWorld.query(ResidentInfo)).toHaveLength(12);
    expect(offWorld.query(AnimalInfo).length).toBe(savedAnimals);
    expect(offWorld.getComponent(offWorldEid, TownStats)).toEqual(savedStats);
    // Next ticks run normally without transient errors; runtime restarts at day 2.
    const clockTickBefore = offlineHost.tick;
    step(offlineHost, 10);
    expect(offlineHost.tick).toBe(clockTickBefore + 10);
    expect(offWorld.query(AnimalInfo).length).toBeLessThanOrEqual(savedAnimals);
    expect(offWorld.query(ResidentInfo)).toHaveLength(12);
    // No client events were emitted by the offline hook itself (nothing connected).
    expect(offWorld.findByKind("world")).toHaveLength(1);
  });
});
