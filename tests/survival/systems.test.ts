import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ActionCooldowns,
  addItem,
  Dead,
  EnemyBrain,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  isPositionWalkable,
  isTileWalkable,
  Needs,
  PlayerInfo,
  playerSpawnPosition,
  ResourceNode,
  spawnEnemy,
  SURVIVAL_MAP,
  survivalGame,
  TILE_FOREST,
  TILE_WATER,
  tileAtPosition,
  WorldClock,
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
      worldId: "survival-systems",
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
  if (options.clearBoars ?? false) {
    const world = host.server.world;
    for (const eid of [...world.findByKind("boar"), ...world.findByKind("wolf")]) {
      if (world.getTransform(eid)?.space === "default") world.destroyEntity(eid);
    }
  }
  return { host, conn, aliceEid };
}

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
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
  throw new Error("no shore tile");
}

describe("survival needs system", () => {
  it("decays needs, regenerates health above the threshold, and starves at zero", async () => {
    const { host, aliceEid } = await setupAlice({ clearBoars: true });
    const world = host.server.world;
    step(host, 1); // tick 1
    expect(host.tick).toBe(1);
    let needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(70 - 0.35 * 0.05, 6);
    expect(needs.thirst).toBeCloseTo(70 - 0.45 * 0.05, 6);
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });

    step(host, 19); // tick 20, exactly 1 second
    needs = world.getComponent(aliceEid, Needs)!;
    expect(needs.hunger).toBeCloseTo(69.65, 6);
    expect(needs.thirst).toBeCloseTo(69.55, 6);
    expect(world.getComponent(aliceEid, Health)?.current).toBe(100);

    // Regeneration when both needs > 40 and health < max.
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 60,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    step(host, 1); // tick 21
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50 + 0.5 * 0.05, 6);

    // At/below 40 (after decay) there is no regeneration.
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 40,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    step(host, 1); // tick 22
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50, 6);

    // One empty need drains health by 2/s.
    world.setComponent(aliceEid, Health, { current: 80, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 60,
      maxThirst: 100,
    });
    step(host, 1); // tick 23
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(80 - 2 * 0.05, 6);

    // Both needs empty drain health by 4/s.
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    step(host, 1); // tick 24
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(50 - 4 * 0.05, 6);
    expect(world.hasComponent(aliceEid, Dead)).toBe(false);
  });
});

describe("survival death and respawn", () => {
  it("kills at zero health, clears inventory/intent, blocks commands except chat, and respawns after 60 ticks", async () => {
    const { host, conn, aliceEid } = await setupAlice({ clearBoars: true });
    const world = host.server.world;

    let inv = addItem(world.getComponent(aliceEid, Inventory)!, "wood", 3)!;
    inv = addItem(inv, "berry", 1)!;
    world.setComponent(aliceEid, Inventory, inv);
    sendCommand(host, conn, "move", { dx: 1, dy: 0 });
    host.step(); // tick 1
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 1, dy: 0 });
    const movedTransform = world.getTransform(aliceEid)!;
    expect(movedTransform.x).toBeGreaterThan(32.5);

    // Starve to death on tick 2.
    world.setComponent(aliceEid, Health, { current: 0.05, max: 100 });
    world.setComponent(aliceEid, Needs, {
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });
    conn.clear();
    host.step(); // tick 2
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 0, max: 100 });
    expect(world.getComponent(aliceEid, Inventory)).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    expect(world.getComponent(aliceEid, Dead)).toEqual({ respawnAtTick: 2 + 60 });
    expect(conn.events()).toContainEqual({
      name: "player-died",
      payload: { entityId: aliceEid },
    });

    // Dead players skip needs decay and keep Dead state stable.
    step(host, 3); // tick 5
    expect(world.getComponent(aliceEid, Dead)).toEqual({ respawnAtTick: 62 });
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 0, max: 100 });
    expect(world.getComponent(aliceEid, Needs)).toEqual({
      hunger: 0,
      maxHunger: 100,
      thirst: 0,
      maxThirst: 100,
    });

    // Dead players ignore gameplay commands but may chat.
    const driftwood = world.findByKind("driftwood")[0]!;
    const driftTransform = world.getTransform(driftwood)!;
    world.updateTransform(aliceEid, { x: driftTransform.x, y: driftTransform.y });
    const deadPosition = world.getTransform(aliceEid)!;
    const beforeNode = world.getComponent(driftwood, ResourceNode);
    conn.clear();
    sendCommand(host, conn, "move", { dx: 1, dy: 0 });
    sendCommand(host, conn, "gather", { target: driftwood });
    sendCommand(host, conn, "use", { slot: 0 });
    sendCommand(host, conn, "craft", { recipeId: "axe" });
    sendCommand(host, conn, "drink", {});
    sendCommand(host, conn, "attack", {});
    sendCommand(host, conn, "say", { text: "dead chat" });
    host.step(); // tick 6
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 0, dy: 0 });
    expect(world.getTransform(aliceEid)).toEqual(deadPosition);
    expect(world.getComponent(aliceEid, Inventory)).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    expect(world.getComponent(driftwood, ResourceNode)).toEqual(beforeNode);
    const deadEvents = conn.events();
    expect(deadEvents.some((event) => event.name === "gather")).toBe(false);
    expect(deadEvents.some((event) => event.name === "drink")).toBe(false);
    expect(deadEvents.some((event) => event.name === "hit")).toBe(false);
    expect(deadEvents.some((event) => event.name === "craft")).toBe(false);
    expect(deadEvents).toContainEqual({
      name: "chat",
      payload: { from: "alice", text: "dead chat" },
    });

    // Tick 61: still dead; tick 62: respawn at spawn with reset stats.
    conn.clear();
    step(host, 55); // tick 61
    expect(host.tick).toBe(61);
    expect(world.hasComponent(aliceEid, Dead)).toBe(true);
    expect(world.getComponent(aliceEid, Health)?.current).toBe(0);
    expect(conn.events().some((event) => event.name === "player-respawned")).toBe(false);

    conn.clear();
    host.step(); // tick 62
    expect(world.hasComponent(aliceEid, Dead)).toBe(false);
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 100, max: 100 });
    expect(world.getComponent(aliceEid, Needs)).toEqual({
      hunger: 70,
      maxHunger: 100,
      thirst: 70,
      maxThirst: 100,
    });
    const spawnPos = playerSpawnPosition(SURVIVAL_MAP, 0);
    expect(world.getTransform(aliceEid)).toEqual({
      x: spawnPos.x,
      y: spawnPos.y,
      space: "default",
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual({
      slots: [null, null, null, null, null, null, null, null],
    });
    expect(conn.events()).toContainEqual({
      name: "player-respawned",
      payload: { entityId: aliceEid },
    });

    // Respawned player can act again.
    sendCommand(host, conn, "move", { dx: 1, dy: 0 });
    host.step(); // tick 63
    expect(world.getTransform(aliceEid)!.x).toBeGreaterThan(spawnPos.x);
    expect(world.getComponent(aliceEid, Intent)).toEqual({ dx: 1, dy: 0 });
  });
});

describe("survival day/night cycle and wolves", () => {
  it("updates WorldClock, spawns two wolves once per night and removes them at day", async () => {
    const { host, aliceEid } = await setupAlice({ clearBoars: true });
    const world = host.server.world;
    const worldEid = world.findByKind("world")[0]!;

    step(host, 600); // tick 600
    expect(world.getComponent(worldEid, WorldClock)).toEqual({
      day: 1,
      timeOfDay: 0.5,
      phase: "day",
    });
    step(host, 239); // tick 839
    expect(world.getComponent(worldEid, WorldClock)).toEqual({
      day: 1,
      timeOfDay: 839 / 1200,
      phase: "day",
    });
    expect(world.findByKind("wolf")).toHaveLength(0);

    step(host, 1); // tick 840 -> night
    expect(world.getComponent(worldEid, WorldClock)).toEqual({
      day: 1,
      timeOfDay: 0.7,
      phase: "night",
    });
    expect(world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 1,
      lastDay: 1,
      lastBoarDay: 1,
    });
    const wolves1 = world.findByKind("wolf");
    expect(wolves1).toHaveLength(2);
    const playerTransform = world.getTransform(aliceEid)!;
    const wolfTiles = new Set<string>();
    for (const wolfEid of wolves1) {
      expect(world.getComponent(wolfEid, Health)).toEqual({ current: 30, max: 30 });
      expect(world.getComponent(wolfEid, EnemyBrain)).toBeDefined();
      expect(world.getOwnerKey(wolfEid)).toBeUndefined();
      const transform = world.getTransform(wolfEid)!;
      expect(transform.space).toBe("default");
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      expect(
        Math.hypot(transform.x - playerTransform.x, transform.y - playerTransform.y),
      ).toBeGreaterThanOrEqual(10);
      const key = `${transform.x},${transform.y}`;
      expect(wolfTiles.has(key)).toBe(false);
      wolfTiles.add(key);
    }

    // Same night does not spawn again.
    step(host, 10); // tick 850
    expect(world.findByKind("wolf")).toHaveLength(2);
    expect(world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 1,
      lastDay: 1,
      lastBoarDay: 1,
    });

    // Day 2 at tick 1200 removes remaining wolves.
    step(host, 1199 - host.tick); // tick 1199
    expect(world.getComponent(worldEid, WorldClock)?.phase).toBe("night");
    expect(world.findByKind("wolf")).toHaveLength(2);
    step(host, 1); // tick 1200
    expect(world.getComponent(worldEid, WorldClock)).toEqual({
      day: 2,
      timeOfDay: 0,
      phase: "day",
    });
    expect(world.findByKind("wolf")).toHaveLength(0);

    // Day 2 night at tick 2040 spawns a fresh pair once.
    step(host, 2039 - host.tick); // tick 2039
    expect(world.getComponent(worldEid, WorldClock)?.phase).toBe("day");
    expect(world.findByKind("wolf")).toHaveLength(0);
    step(host, 1); // tick 2040
    expect(world.getComponent(worldEid, WorldClock)).toEqual({
      day: 2,
      timeOfDay: 0.7,
      phase: "night",
    });
    expect(world.getComponent(worldEid, HuntCycle)).toEqual({
      lastNightDay: 2,
      lastDay: 2,
      lastBoarDay: 2,
    });
    const wolves2 = world.findByKind("wolf");
    expect(wolves2).toHaveLength(2);
    const livingPlayerTransforms = world
      .query(PlayerInfo)
      .filter((eid) => !world.hasComponent(eid, Dead))
      .map((eid) => world.getTransform(eid)!);
    for (const wolfEid of wolves2) {
      expect(world.getComponent(wolfEid, Health)).toEqual({ current: 30, max: 30 });
      const transform = world.getTransform(wolfEid)!;
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).toBe(TILE_FOREST);
      for (const player of livingPlayerTransforms) {
        expect(Math.hypot(transform.x - player.x, transform.y - player.y)).toBeGreaterThanOrEqual(
          10,
        );
      }
    }
  });
});

describe("survival enemy AI", () => {
  it("boar chases and attacks a living player with cooldown and ignores dead players outside aggro", async () => {
    const { host, conn, aliceEid } = await setupAlice({ clearBoars: false });
    const world = host.server.world;
    const player = world.getTransform(aliceEid)!;
    const boarEid = world.findByKind("boar")[0]!;
    const spot4 = findWalkableSpotAtDistance(host, player.x, player.y, 4.0);
    world.updateTransform(boarEid, { x: spot4.x, y: spot4.y });

    conn.clear();
    host.step(); // tick 1: target acquired and chase starts
    let brain = world.getComponent(boarEid, EnemyBrain)!;
    expect(brain.targetEid).toBe(aliceEid);
    const afterChase = world.getTransform(boarEid)!;
    const chaseDistance = Math.hypot(afterChase.x - player.x, afterChase.y - player.y);
    expect(chaseDistance).toBeCloseTo(4.0 - 2.6 * 0.05, 5);
    expect(world.getComponent(aliceEid, Health)?.current).toBe(100);

    // Step until the boar reaches range and attacks.
    let hit: AnyEvent | undefined;
    let hitTick = 0;
    for (let i = 0; i < 60 && hit === undefined; i += 1) {
      host.step();
      hit = conn
        .events()
        .find((event) => event.name === "hit" && event.payload?.by === boarEid);
      if (hit) hitTick = host.tick;
    }
    expect(hit).toBeDefined();
    expect(hit!.payload).toEqual({ by: boarEid, target: aliceEid, damage: 6 });
    expect(world.getComponent(aliceEid, Health)?.current).toBe(94);
    brain = world.getComponent(boarEid, EnemyBrain)!;
    expect(brain.attackReadyTick).toBe(hitTick + 10);

    // Cooldown: no damage for 9 ticks, then another hit on the 10th.
    conn.clear();
    step(host, 9);
    expect(conn.events().some((event) => event.name === "hit")).toBe(false);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(94 + 9 * 0.025, 5);
    step(host, 1);
    const secondHit = conn.events().find((event) => event.name === "hit");
    expect(secondHit?.payload).toEqual({ by: boarEid, target: aliceEid, damage: 6 });
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(
      94 + 10 * 0.025 - 6,
      5,
    );

    // Outside boar aggro radius (6): target cleared, no hit.
    const spot7 = findWalkableSpotAtDistance(host, player.x, player.y, 7.0);
    world.updateTransform(boarEid, { x: spot7.x, y: spot7.y });
    conn.clear();
    host.step();
    expect(world.getComponent(boarEid, EnemyBrain)?.targetEid).toBeNull();
    expect(conn.events().some((event) => event.name === "hit")).toBe(false);

    // Dead players are not valid targets.
    const spot2 = findWalkableSpotAtDistance(host, player.x, player.y, 2.0);
    world.updateTransform(boarEid, { x: spot2.x, y: spot2.y });
    world.setComponent(aliceEid, Dead, { respawnAtTick: host.tick + 10000 });
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    conn.clear();
    host.step();
    expect(world.getComponent(boarEid, EnemyBrain)?.targetEid).toBeNull();
    expect(conn.events().some((event) => event.name === "hit")).toBe(false);
    expect(world.getComponent(aliceEid, Health)).toEqual({ current: 50, max: 100 });
  });

  it("wolf has larger aggro radius, chases at its speed and deals 8 damage with cooldown", async () => {
    const { host, conn, aliceEid } = await setupAlice({ clearBoars: true });
    const world = host.server.world;
    // Run in the night phase so day cleanup does not remove our test wolf.
    world.setTick(850);
    const worldEid = world.findByKind("world")[0]!;
    world.setComponent(worldEid, HuntCycle, { lastNightDay: 1, lastDay: 1, lastBoarDay: 1 });
    const player = world.getTransform(aliceEid)!;
    const spotBoar = findWalkableSpotAtDistance(host, player.x, player.y, 8.0);
    const boarEid = spawnEnemy(world, "boar", spotBoar.x, spotBoar.y);
    const spotWolf = findWalkableSpotAtDistance(host, player.x, player.y, 8.0);
    const wolfEid = spawnEnemy(world, "wolf", spotWolf.x, spotWolf.y);
    expect(world.getComponent(wolfEid, Health)).toEqual({ current: 30, max: 30 });
    expect(world.getComponent(boarEid, Health)).toEqual({ current: 40, max: 40 });

    conn.clear();
    host.step(); // tick 1
    expect(world.getComponent(wolfEid, EnemyBrain)?.targetEid).toBe(aliceEid);
    expect(world.getComponent(boarEid, EnemyBrain)?.targetEid).toBeNull();
    const wolfPos = world.getTransform(wolfEid)!;
    expect(Math.hypot(wolfPos.x - player.x, wolfPos.y - player.y)).toBeCloseTo(
      8.0 - 3.8 * 0.05,
      5,
    );

    let hit: AnyEvent | undefined;
    let hitTick = 0;
    for (let i = 0; i < 80 && hit === undefined; i += 1) {
      host.step();
      hit = conn
        .events()
        .find((event) => event.name === "hit" && event.payload?.by === wolfEid);
      if (hit) hitTick = host.tick;
    }
    expect(hit).toBeDefined();
    expect(hit!.payload).toEqual({ by: wolfEid, target: aliceEid, damage: 8 });
    expect(world.getComponent(aliceEid, Health)?.current).toBe(92);
    expect(world.getComponent(wolfEid, EnemyBrain)?.attackReadyTick).toBe(hitTick + 10);

    // It is night, so the player is cold: no health regeneration while waiting.
    conn.clear();
    step(host, 9);
    expect(conn.events().some((event) => event.name === "hit")).toBe(false);
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(92, 5);
    step(host, 1);
    const secondHit = conn.events().find((event) => event.name === "hit");
    expect(secondHit?.payload).toEqual({ by: wolfEid, target: aliceEid, damage: 8 });
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(92 - 8, 5);
  });

  it("wanders deterministically within 6 tiles of home and never enters water", async () => {
    const { host: hostA } = await makeHost();
    const { host: hostB } = await makeHost();
    const worldA = hostA.server.world;
    const worldB = hostB.server.world;
    const boars = worldA
      .findByKind("boar")
      .filter((eid) => worldA.getTransform(eid)?.space === "default");
    expect(boars).toHaveLength(6);
    const initial = boars.map((eid) => ({ ...worldA.getTransform(eid)! }));
    step(hostA, 200);
    step(hostB, 200);

    let movedAny = false;
    for (let i = 0; i < boars.length; i += 1) {
      const eid = boars[i]!;
      const transform = worldA.getTransform(eid)!;
      const brain = worldA.getComponent(eid, EnemyBrain)!;
      expect(brain.homeX).toBeCloseTo(initial[i]!.x, 5);
      expect(brain.homeY).toBeCloseTo(initial[i]!.y, 5);
      expect(tileAtPosition(SURVIVAL_MAP, transform.x, transform.y)).not.toBe(TILE_WATER);
      expect(isPositionWalkable(SURVIVAL_MAP, transform.x, transform.y, 0.3)).toBe(true);
      expect(
        Math.hypot(transform.x - brain.homeX, transform.y - brain.homeY),
      ).toBeLessThanOrEqual(6 + 1e-6);
      if (Math.hypot(transform.x - initial[i]!.x, transform.y - initial[i]!.y) > 0.2) {
        movedAny = true;
      }
      // Deterministic across independent hosts.
      expect(transform).toEqual(worldB.getTransform(eid));
    }
    expect(movedAny).toBe(true);

    // Missing EnemyBrain (as after snapshot restore) is re-initialized safely.
    const boarEid = boars[0]!;
    const before = worldA.getTransform(boarEid)!;
    worldA.removeComponent(boarEid, EnemyBrain);
    step(hostA, 1);
    const rebuilt = worldA.getComponent(boarEid, EnemyBrain);
    expect(rebuilt).toBeDefined();
    expect(rebuilt!.homeX).toBeCloseTo(before.x, 5);
    expect(rebuilt!.homeY).toBeCloseTo(before.y, 5);
    expect(rebuilt!.targetEid).toBeNull();

    // Enemies pushing into water are blocked by grid collision.
    const shore = findShore();
    const dirX = Math.sign(shore.wx - shore.tx);
    const dirY = Math.sign(shore.wy - shore.ty);
    for (const kind of ["boar", "wolf"] as const) {
      const { host } = await makeHost();
      const world = host.server.world;
      // Night phase with hunt already recorded, so day cleanup keeps the wolf.
      world.setTick(850);
      const worldEid = world.findByKind("world")[0]!;
      world.setComponent(worldEid, HuntCycle, { lastNightDay: 1, lastDay: 1, lastBoarDay: 1 });
      // Clear nearby wildlife so wolves have no prey and just wander.
      for (const eid of [
        ...world.findByKind("rabbit"),
        ...world.findByKind("boar"),
        ...world.findByKind("wolf"),
      ]) {
        if (world.getTransform(eid)?.space === "default") world.destroyEntity(eid);
      }
      const eid = spawnEnemy(world, kind, shore.tx + 0.5, shore.ty + 0.5);
      world.setComponent(eid, EnemyBrain, {
        targetEid: null,
        attackReadyTick: 0,
        wanderX: dirX,
        wanderY: dirY,
        nextWanderTick: 999999,
        homeX: shore.tx + 0.5,
        homeY: shore.ty + 0.5,
      });
      for (let i = 0; i < 30; i += 1) {
        host.step();
        const pos = world.getTransform(eid)!;
        expect(tileAtPosition(SURVIVAL_MAP, pos.x, pos.y)).not.toBe(TILE_WATER);
        expect(isPositionWalkable(SURVIVAL_MAP, pos.x, pos.y, 0.3)).toBe(true);
        expect(Math.floor(pos.x)).toBe(shore.tx);
        expect(Math.floor(pos.y)).toBe(shore.ty);
      }
    }
  });
});
