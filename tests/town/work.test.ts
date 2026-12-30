import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldServer } from "../../src/server/world-server.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { PROTOCOL_VERSION } from "../../src/protocol/messages.js";
import {
  DEFAULT_TOWN_SEED,
  TOWN_DEFAULT_VIEW_RADIUS,
  TownForage,
  TownEcology,
  TownWork,
  VisitorProfile,
  VisitorIndoor,
  VisitorIntent,
  createTownGame,
  forageBiomeAtTile,
  generateTownMap,
  FISH_GOOD,
  FORAGE_CONSUME_BIOMASS,
  FORAGE_GOOD,
  FORAGE_MIN_BIOMASS,
  WORK_DURATION_TICKS,
  advanceTownWorkOffline,
  findWaterTarget,
} from "../../games/town/index.js";
import { TILE_WATER, TILE_WALKABLE } from "../../games/town/map.js";

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;
  constructor(id: string) {
    this.id = id;
  }
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {
    this.closed = true;
  }
  parsed(): JsonObject[] {
    return this.sent.map((raw) => JSON.parse(raw) as JsonObject);
  }
  events(name: string): JsonObject[] {
    const out: JsonObject[] = [];
    for (const message of this.parsed()) {
      if (!Array.isArray(message.events)) continue;
      for (const event of message.events) {
        if (event?.name === name) out.push(event.payload as JsonObject);
      }
    }
    return out;
  }
}

function makeWorld(seed = DEFAULT_TOWN_SEED) {
  const game = createTownGame({ seed, residentCount: 1, wildlifeCount: 0, domesticCount: 0 });
  const server = new WorldServer({
    game,
    worldId: "town-work-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const map = generateTownMap(seed);
  const worldEid = server.world.findByKind("world")[0]!;
  return { server, world: server.world, worldEid, map };
}

function joinVisitor(
  server: WorldServer,
  key: string,
): { conn: FakeConnection; eid: number } {
  const conn = new FakeConnection(key);
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: key }),
  );
  server.step();
  const welcome = conn.parsed().find((m) => m.type === "welcome");
  expect(welcome?.entityId).toEqual(expect.any(Number));
  return { conn, eid: welcome!.entityId as number };
}

function placeAt(
  ctx: ReturnType<typeof makeWorld>,
  eid: number,
  tile: number,
): void {
  const x = (tile % ctx.map.width) + 0.5;
  const y = Math.floor(tile / ctx.map.width) + 0.5;
  ctx.world.updateTransform(eid, { x, y, space: "default" });
}

function findForageTile(map: ReturnType<typeof generateTownMap>): number {
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    if (map.tiles[tile] !== 1 && map.tiles[tile] !== 12) continue; // grass / meadow
    if (forageBiomeAtTile(map, tile) !== null) return tile;
  }
  throw new Error("no forage tile");
}

function findShoreTile(map: ReturnType<typeof generateTownMap>): number {
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    if (!TILE_WALKABLE[map.tiles[tile] ?? 7]) continue;
    if (map.tiles[tile] === TILE_WATER) continue;
    if (findWaterTarget(map, tile) !== null) return tile;
  }
  throw new Error("no shore tile");
}

function sendWork(server: WorldServer, conn: FakeConnection, action: string): void {
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "command", name: "work", payload: { action }, requestId: `w-${action}-${Math.random()}` }),
  );
}

function runTicks(server: WorldServer, count: number): void {
  for (let i = 0; i < count; i += 1) server.step();
}

describe("town timed work adjudication", () => {
  it("starts without reserving biomass or granting goods, then settles at completion", () => {
    const ctx = makeWorld();
    const { conn, eid } = joinVisitor(ctx.server, "worker-one");
    const tile = findForageTile(ctx.map);
    placeAt(ctx, eid, tile);
    const biome = forageBiomeAtTile(ctx.map, tile)!;
    const forageBefore = structuredClone(ctx.world.getComponent(ctx.worldEid, TownForage)!);
    const profileBefore = structuredClone(ctx.world.getComponent(eid, VisitorProfile)!);

    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    const work = ctx.world.getComponent(eid, TownWork)!;
    expect(work.working).not.toBeNull();
    expect(work.working!.action).toBe("forage");
    expect(work.working!.targetTile).toBe(tile);
    expect(work.working!.endsTick - work.working!.startedTick).toBe(WORK_DURATION_TICKS.forage);
    expect(work.lastAction).toBeNull();
    expect(work.completed).toBe(0);
    // No reservation and no early reward.
    expect(ctx.world.getComponent(eid, VisitorProfile)).toEqual(profileBefore);
    expect(ctx.world.getComponent(ctx.worldEid, TownForage)).toEqual(forageBefore);
    expect(conn.events("work").some((e) => e.phase === "started")).toBe(true);

    // Mid-action: still untouched.
    runTicks(ctx.server, WORK_DURATION_TICKS.forage - 2);
    expect(ctx.world.getComponent(eid, VisitorProfile)).toEqual(profileBefore);
    expect(ctx.world.getComponent(ctx.worldEid, TownForage)).toEqual(forageBefore);

    // Completion tick settles once.
    runTicks(ctx.server, 2);
    const done = ctx.world.getComponent(eid, TownWork)!;
    expect(done.working).toBeNull();
    expect(done.lastAction).toMatchObject({
      action: "forage",
      code: "ok",
      targetTile: tile,
      goodId: FORAGE_GOOD,
      qty: 1,
    });
    expect(done.completed).toBe(1);
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory[FORAGE_GOOD]).toBe(1);
    const forageAfter = ctx.world.getComponent(ctx.worldEid, TownForage)!;
    expect(forageBefore.biomes[biome]!.biomass - forageAfter.biomes[biome]!.biomass).toBeCloseTo(
      FORAGE_CONSUME_BIOMASS,
      5,
    );
    expect(conn.events("work").some((e) => e.phase === "completed" && e.code === "ok")).toBe(true);

    // Stepping further never grants twice.
    runTicks(ctx.server, 10);
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory[FORAGE_GOOD]).toBe(1);
    expect(ctx.world.getComponent(ctx.worldEid, TownForage)).toEqual(forageAfter);
  });

  it("rejects starts without forage, indoors, or when busy", () => {
    const ctx = makeWorld();
    const { conn, eid } = joinVisitor(ctx.server, "worker-reject");
    // On a plaza tile (no forage biome).
    const plazaTile = ctx.map.spawn.y * ctx.map.width + ctx.map.spawn.x;
    placeAt(ctx, eid, plazaTile);
    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    expect(ctx.world.getComponent(eid, TownWork)?.working ?? null).toBeNull();
    expect(conn.events("work").some((e) => e.phase === "rejected" && e.code === "not_here")).toBe(true);

    // On a forage tile: one action starts, second is busy.
    const tile = findForageTile(ctx.map);
    placeAt(ctx, eid, tile);
    sendWork(ctx.server, conn, "forage");
    sendWork(ctx.server, conn, "fish");
    ctx.server.step();
    expect(ctx.world.getComponent(eid, TownWork)!.working!.action).toBe("forage");
    expect(conn.events("work").some((e) => e.phase === "rejected" && e.code === "busy")).toBe(true);

    // Indoors rejects.
    const ctx2 = makeWorld();
    const v2 = joinVisitor(ctx2.server, "worker-indoor");
    placeAt(ctx2, v2.eid, tile);
    ctx2.world.setComponent(v2.eid, VisitorIndoor, { buildingId: "tavern", enteredTick: 0 });
    sendWork(ctx2.server, v2.conn, "forage");
    ctx2.server.step();
    expect(ctx2.world.getComponent(v2.eid, TownWork)?.working ?? null).toBeNull();
    expect(v2.conn.events("work").some((e) => e.phase === "rejected" && e.code === "unsafe")).toBe(true);
  });

  it("interrupts on movement and explicit cancel with no yield or biomass loss", () => {
    const ctx = makeWorld();
    const { conn, eid } = joinVisitor(ctx.server, "worker-move");
    const tile = findForageTile(ctx.map);
    placeAt(ctx, eid, tile);
    const biome = forageBiomeAtTile(ctx.map, tile)!;
    const before = structuredClone(ctx.world.getComponent(ctx.worldEid, TownForage)!);

    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    ctx.world.setComponent(eid, VisitorIntent, { dx: 1, dy: 0 });
    ctx.server.step();
    const moved = ctx.world.getComponent(eid, TownWork)!;
    expect(moved.working).toBeNull();
    expect(moved.lastAction).toMatchObject({ action: "forage", code: "moved" });
    expect(moved.failed).toBe(1);
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory[FORAGE_GOOD] ?? 0).toBe(0);
    expect(ctx.world.getComponent(ctx.worldEid, TownForage)!.biomes[biome]!.biomass).toBeCloseTo(
      before.biomes[biome]!.biomass,
      6,
    );
    ctx.world.setComponent(eid, VisitorIntent, { dx: 0, dy: 0 });

    // Explicit cancel.
    placeAt(ctx, eid, tile);
    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    expect(ctx.world.getComponent(eid, TownWork)!.working).not.toBeNull();
    sendWork(ctx.server, conn, "cancel");
    ctx.server.step();
    const cancelled = ctx.world.getComponent(eid, TownWork)!;
    expect(cancelled.working).toBeNull();
    expect(cancelled.lastAction).toMatchObject({ action: "forage", code: "cancelled" });
    expect(cancelled.cancelled).toBe(1);
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory[FORAGE_GOOD] ?? 0).toBe(0);
    sendWork(ctx.server, conn, "cancel");
    ctx.server.step();
    expect(conn.events("work").some((e) => e.phase === "rejected" && e.code === "not_working")).toBe(true);

    // Teleport / displacement also interrupts without movement command.
    placeAt(ctx, eid, tile);
    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    placeAt(ctx, eid, tile + 1);
    ctx.server.step();
    expect(ctx.world.getComponent(eid, TownWork)!.lastAction).toMatchObject({ code: "moved" });
  });

  it("resolves same-tick contention deterministically by entity id and never double-spends", () => {
    const ctx = makeWorld();
    const one = joinVisitor(ctx.server, "worker-a");
    const two = joinVisitor(ctx.server, "worker-b");
    const tile = findForageTile(ctx.map);
    placeAt(ctx, one.eid, tile);
    placeAt(ctx, two.eid, tile);
    const biome = forageBiomeAtTile(ctx.map, tile)!;
    const forage = structuredClone(ctx.world.getComponent(ctx.worldEid, TownForage)!);
    // Enough for at most one completed forage (0.28 - 0.25 = 0.03 < MIN 0.04).
    forage.biomes[biome]!.biomass = FORAGE_CONSUME_BIOMASS + FORAGE_MIN_BIOMASS - 0.01;
    ctx.world.setComponent(ctx.worldEid, TownForage, forage);
    const eco = structuredClone(ctx.world.getComponent(ctx.worldEid, TownEcology)!);
    eco.plantBiomass[tile] = FORAGE_CONSUME_BIOMASS + FORAGE_MIN_BIOMASS - 0.01;
    ctx.world.setComponent(ctx.worldEid, TownEcology, eco);

    // Send in reverse id order to prove order is not command/insertion order.
    sendWork(ctx.server, two.conn, "forage");
    sendWork(ctx.server, one.conn, "forage");
    ctx.server.step();
    runTicks(ctx.server, WORK_DURATION_TICKS.forage);
    const lower = ctx.world.getComponent(Math.min(one.eid, two.eid), TownWork)!;
    const higher = ctx.world.getComponent(Math.max(one.eid, two.eid), TownWork)!;
    // The state after both completions is order-independent: lower id wins.
    const winner = one.eid === Math.min(one.eid, two.eid) ? one.eid : two.eid;
    const loser = winner === one.eid ? two.eid : one.eid;
    expect(ctx.world.getComponent(winner, TownWork)!.lastAction).toMatchObject({ code: "ok" });
    expect(ctx.world.getComponent(loser, TownWork)!.lastAction).toMatchObject({ code: "depleted" });
    expect(ctx.world.getComponent(winner, VisitorProfile)!.inventory[FORAGE_GOOD]).toBe(1);
    expect(ctx.world.getComponent(loser, VisitorProfile)!.inventory[FORAGE_GOOD] ?? 0).toBe(0);
    expect(ctx.world.getComponent(ctx.worldEid, TownForage)!.biomes[biome]!.biomass).toBeCloseTo(
      FORAGE_MIN_BIOMASS - 0.01,
      6,
    );
    expect(lower.lastAction?.code).toBe("ok");
    expect(higher.lastAction?.code).toBe("depleted");
  });

  it("revalidates inventory capacity at completion without consuming forage", () => {
    const ctx = makeWorld();
    const { conn, eid } = joinVisitor(ctx.server, "worker-full");
    const tile = findForageTile(ctx.map);
    placeAt(ctx, eid, tile);
    const biome = forageBiomeAtTile(ctx.map, tile)!;
    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    const before = structuredClone(ctx.world.getComponent(ctx.worldEid, TownForage)!);
    const profile = structuredClone(ctx.world.getComponent(eid, VisitorProfile)!);
    profile.inventory = { grain: 24 };
    ctx.world.setComponent(eid, VisitorProfile, profile);
    runTicks(ctx.server, WORK_DURATION_TICKS.forage);
    const done = ctx.world.getComponent(eid, TownWork)!;
    expect(done.lastAction).toMatchObject({ action: "forage", code: "hands_full" });
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory).toEqual({ grain: 24 });
    expect(ctx.world.getComponent(ctx.worldEid, TownForage)!.biomes[biome]!.biomass).toBeCloseTo(
      before.biomes[biome]!.biomass,
      6,
    );
    // Start while full is rejected immediately.
    placeAt(ctx, eid, tile);
    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    expect(conn.events("work").some((e) => e.phase === "rejected" && e.code === "hands_full")).toBe(true);
  });

  it("supports fishing near water and rejects when no water is reachable", () => {
    const ctx = makeWorld();
    const { conn, eid } = joinVisitor(ctx.server, "worker-fish");
    const shore = findShoreTile(ctx.map);
    placeAt(ctx, eid, shore);
    sendWork(ctx.server, conn, "fish");
    ctx.server.step();
    const work = ctx.world.getComponent(eid, TownWork)!;
    expect(work.working?.action).toBe("fish");
    expect(work.working!.endsTick - work.working!.startedTick).toBe(WORK_DURATION_TICKS.fish);
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory[FISH_GOOD] ?? 0).toBe(0);
    runTicks(ctx.server, WORK_DURATION_TICKS.fish);
    const done = ctx.world.getComponent(eid, TownWork)!;
    expect(done.lastAction).toMatchObject({ action: "fish", code: "ok", goodId: FISH_GOOD, qty: 1 });
    expect(ctx.world.getComponent(eid, VisitorProfile)!.inventory[FISH_GOOD]).toBe(1);

    // Far from water: not_here.
    const landlocked = (() => {
      for (let tile = 0; tile < ctx.map.tiles.length; tile += 1) {
        if (TILE_WALKABLE[ctx.map.tiles[tile] ?? 7] && findWaterTarget(ctx.map, tile) === null &&
            ctx.map.tiles[tile] !== TILE_WATER) return tile;
      }
      throw new Error("no land tile");
    })();
    placeAt(ctx, eid, landlocked);
    sendWork(ctx.server, conn, "fish");
    ctx.server.step();
    expect(conn.events("work").some((e) => e.phase === "rejected" && e.code === "not_here" && e.action === "fish")).toBe(true);
  });

  it("persists mid-action and cancels cleanly on offline advance without double rewards", () => {
    const ctx = makeWorld();
    const { conn, eid } = joinVisitor(ctx.server, "worker-persist");
    const tile = findForageTile(ctx.map);
    placeAt(ctx, eid, tile);
    const biome = forageBiomeAtTile(ctx.map, tile)!;
    sendWork(ctx.server, conn, "forage");
    ctx.server.step();
    const snapshot = serializeWorld(ctx.world, { worldId: "town-work-test", gameId: "town", now: 1000 });
    const persistedWork = snapshot.entities.find((e) => e.id === eid)?.components.TownWork as JsonObject;
    expect(persistedWork.working.action).toBe("forage");
    const beforeBiomass = ctx.world.getComponent(ctx.worldEid, TownForage)!.biomes[biome]!.biomass;

    // Restore into a fresh server world: remaining ticks continue and settle once.
    const restoredGame = createTownGame({
      seed: DEFAULT_TOWN_SEED,
      residentCount: 1,
      wildlifeCount: 0,
      domesticCount: 0,
    });
    const restoredServer = new WorldServer({
      game: restoredGame,
      worldId: "town-work-test",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const restored = { server: restoredServer, world: restoredServer.world };
    runTicks(restored.server, WORK_DURATION_TICKS.forage);
    const restoredWork = restored.world.getComponent(eid, TownWork)!;
    expect(restoredWork.working).toBeNull();
    expect(restoredWork.lastAction).toMatchObject({ action: "forage", code: "ok" });
    expect(restored.world.getComponent(eid, VisitorProfile)!.inventory[FORAGE_GOOD]).toBe(1);
    expect(restored.world.getComponent(restored.world.findByKind("world")[0]!, TownForage)!.biomes[biome]!.biomass).toBeCloseTo(
      beforeBiomass - FORAGE_CONSUME_BIOMASS,
      5,
    );

    // Offline advance cancels unfinished work with no yield and no biomass loss.
    const ctx2 = makeWorld();
    const v2 = joinVisitor(ctx2.server, "worker-offline");
    placeAt(ctx2, v2.eid, tile);
    sendWork(ctx2.server, v2.conn, "forage");
    ctx2.server.step();
    const offBefore = structuredClone(ctx2.world.getComponent(ctx2.worldEid, TownForage)!);
    advanceTownWorkOffline(ctx2.world, ctx2.world.tick + 100000);
    const offlineWork = ctx2.world.getComponent(v2.eid, TownWork)!;
    expect(offlineWork.working).toBeNull();
    expect(offlineWork.lastAction).toMatchObject({ action: "forage", code: "offline" });
    expect(ctx2.world.getComponent(v2.eid, VisitorProfile)!.inventory[FORAGE_GOOD] ?? 0).toBe(0);
    expect(ctx2.world.getComponent(ctx2.worldEid, TownForage)!.biomes[biome]!.biomass).toBeCloseTo(
      offBefore.biomes[biome]!.biomass,
      6,
    );
  });
});
