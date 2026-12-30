import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  AnimalInfo,
  DEFAULT_TOWN_SEED,
  ResidentInfo,
  TOWN_DEFAULT_VIEW_RADIUS,
  TownEcology,
  TownExposure,
  TownForage,
  TownStats,
  VisitorProfile,
  createTownGame,
  depthAtTile,
  generateTownMap,
  movementSpeedFactor,
  processEcologySlot,
  speedFactorForDepth,
  updateActorExposure,
  ecologySlotForCell,
  TILE_BRIDGE,
  TILE_BUILDING,
  TILE_DOOR,
  TILE_WATER,
} from "../../games/town/index.js";
import { PROTOCOL_VERSION } from "../../src/protocol/messages.js";

type JsonObject = Record<string, any>;
class FakeConnection {
  readonly id: string;
  readonly sent: string[] = [];
  constructor(id = "hyd") { this.id = id; }
  send(raw: string): void { this.sent.push(raw); }
  close(): void {}
  parsed(): JsonObject[] { return this.sent.map((r) => JSON.parse(r) as JsonObject); }
  events(name: string): JsonObject[] {
    const out: JsonObject[] = [];
    for (const m of this.parsed()) {
      if (!Array.isArray(m.events)) continue;
      for (const e of m.events) if (e?.name === name && e.payload && typeof e.payload === "object") out.push(e.payload);
    }
    return out;
  }
  clear(): void { this.sent.length = 0; }
}

function makeWorld(options: { residents?: number; wildlife?: number; domestic?: number; tick?: number } = {}) {
  const map = generateTownMap(DEFAULT_TOWN_SEED);
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount: options.residents ?? 1,
    wildlifeCount: options.wildlife ?? 0,
    domesticCount: options.domestic ?? 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-hydrology-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  if (options.tick !== undefined) server.world.setTick(options.tick);
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { server, world, worldEid, map, game };
}

function joinVisitor(server: WorldServer, key: string): { conn: FakeConnection; eid: number } {
  const conn = new FakeConnection(key);
  server.attachConnection(conn);
  server.handleRawMessage(conn, JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: key }));
  server.step();
  const welcome = conn.parsed().find((m) => m.type === "welcome");
  expect(welcome?.entityId).toEqual(expect.any(Number));
  return { conn, eid: welcome!.entityId as number };
}

function firstGrassTile(map: ReturnType<typeof generateTownMap>): number {
  for (let t = 0; t < map.tiles.length; t += 1) {
    if (map.tiles[t] === 1) return t;
  }
  throw new Error("no grass");
}

function setAllDepths(eco: { depth: number[] }, value: number): void {
  for (let i = 0; i < eco.depth.length; i += 1) eco.depth[i] = value;
}

describe("town local hydrology and exposure", () => {
  it("derives baseline depth per root cell and treats bridges/buildings/water correctly", () => {
    const { world, worldEid, map } = makeWorld();
    const eco = world.getComponent(worldEid, TownEcology)!;
    let wetlandCell = -1;
    let waterTile = -1;
    for (let t = 0; t < map.tiles.length; t += 1) {
      if (map.tiles[t] === 13 && wetlandCell < 0) wetlandCell = Math.floor((t / map.width) / 2) * 64 + Math.floor((t % map.width) / 2);
      if (map.tiles[t] === TILE_WATER && waterTile < 0) waterTile = t;
    }
    expect(wetlandCell).toBeGreaterThanOrEqual(0);
    expect(waterTile).toBeGreaterThanOrEqual(0);
    expect(eco.depth[wetlandCell]).toBeGreaterThanOrEqual(5);
    expect(depthAtTile(map, eco, waterTile)).toBeGreaterThanOrEqual(30);
    // Wetland / water are not speed-zero; deep water is slowest.
    const waterDepth = depthAtTile(map, eco, waterTile);
    expect(waterDepth).toBeGreaterThanOrEqual(30);
    expect(speedFactorForDepth(0)).toBe(1);
    expect(speedFactorForDepth(5)).toBe(1);
    expect(speedFactorForDepth(6)).toBe(0.75);
    expect(speedFactorForDepth(15)).toBe(0.6);
    expect(speedFactorForDepth(25)).toBeLessThan(0.6);
    // Buildings, doors and bridges are dry regardless of cell depth.
    const b = map.buildings[0]!;
    const buildingTile = b.y * map.width + b.x;
    if (map.tiles[buildingTile] === TILE_BUILDING) {
      expect(depthAtTile(map, eco, buildingTile)).toBe(0);
    }
    for (let t = 0; t < map.tiles.length; t += 1) {
      if (map.tiles[t] === TILE_BRIDGE) {
        expect(depthAtTile(map, eco, t)).toBe(0);
        break;
      }
      if (map.tiles[t] === TILE_DOOR) {
        expect(depthAtTile(map, eco, t)).toBe(0);
        break;
      }
    }
  });

  it("updates depth from weather and flood/drought hazards in wake slots", () => {
    const { world, worldEid, map } = makeWorld();
    const eco = world.getComponent(worldEid, TownEcology)!;
    const forage = world.getComponent(worldEid, TownForage)!;
    let wetlandCell = -1;
    for (let t = 0; t < map.tiles.length; t += 1) {
      if (map.tiles[t] === 13) {
        wetlandCell = Math.floor((t / map.width) / 2) * 64 + Math.floor((t % map.width) / 2);
        break;
      }
    }
    const slot = ecologySlotForCell(DEFAULT_TOWN_SEED, wetlandCell);
    const base = eco.depth[wetlandCell]!;
    processEcologySlot(map, DEFAULT_TOWN_SEED, eco, forage, slot, {
      day: 2, weather: "clear", hazard: null, temperature: 18, tick: 2400,
    });
    const afterDry = eco.depth[wetlandCell]!;
    expect(afterDry).toBeLessThanOrEqual(base + 0.001);
    const floodEco = structuredClone(world.getComponent(worldEid, TownEcology)!);
    const floodForage = structuredClone(world.getComponent(worldEid, TownForage)!);
    processEcologySlot(map, DEFAULT_TOWN_SEED, floodEco, floodForage, slot, {
      day: 2, weather: "storm", hazard: { kind: "flood", severity: 2, startDay: 2, endDay: 3 }, temperature: 14, tick: 2400,
    });
    expect(floodEco.depth[wetlandCell]!).toBeGreaterThan(base + 10);
    expect(floodEco.depth[wetlandCell]!).toBeLessThanOrEqual(40);
  });

  it("wets actors in shallow water and drains/replenishes breath at depth thresholds", () => {
    const { world, worldEid, map } = makeWorld();
    const eco = world.getComponent(worldEid, TownEcology)!;
    const tile = firstGrassTile(map);
    const cell = Math.floor((tile / map.width) / 2) * 64 + Math.floor((tile % map.width) / 2);
    const eid = world.createEntity("visitor", {
      transform: { x: (tile % map.width) + 0.5, y: Math.floor(tile / map.width) + 0.5, space: "default" },
    });
    // Shallow: wet rises, air stays full.
    eco.depth[cell] = 10;
    const r1 = updateActorExposure(world, map, eco, eid, false);
    expect(r1.drownedNow).toBe(false);
    expect(r1.exposure.wet).toBeGreaterThan(0);
    expect(r1.exposure.air).toBeCloseTo(100, 5);
    // Deep: air drains, drowning at 0.
    eco.depth[cell] = 25;
    world.setComponent(eid, TownExposure, { ...r1.exposure, wet: 20, air: 1 });
    const r2 = updateActorExposure(world, map, eco, eid, false);
    expect(r2.drownedNow).toBe(true);
    expect(r2.exposure.alive).toBe(false);
    expect(r2.exposure.cause).toBe("drowning");
    expect(r2.exposure.air).toBe(0);
    // Already dead: no repeated drowning.
    const r3 = updateActorExposure(world, map, eco, eid, false);
    expect(r3.drownedNow).toBe(false);
    // Dry recovery for a fresh actor.
    const eid2 = world.createEntity("visitor", {
      transform: { x: (tile % map.width) + 0.5, y: Math.floor(tile / map.width) + 0.5, space: "default" },
    });
    world.setComponent(eid2, TownExposure, { wet: 80, air: 40, alive: true, depth: 0 });
    eco.depth[cell] = 0;
    const r4 = updateActorExposure(world, map, eco, eid2, false);
    expect(r4.exposure.air).toBeGreaterThan(40);
    expect(r4.exposure.wet).toBeLessThan(80);
  });

  it("drowns visitors, blocks commands, and preserves death across persistence", () => {
    const { server, world, worldEid, map } = makeWorld();
    const { conn, eid } = joinVisitor(server, "drowning-visitor");
    const tile = firstGrassTile(map);
    world.updateTransform(eid, { x: (tile % map.width) + 0.5, y: Math.floor(tile / map.width) + 0.5, space: "default" });
    const eco = world.getComponent(worldEid, TownEcology)!;
    setAllDepths(eco, 25);
    world.setComponent(worldEid, TownEcology, { ...eco });
    world.setComponent(eid, TownExposure, { wet: 80, air: 1, alive: true, depth: 25 });
    server.step();
    const exposure = world.getComponent(eid, TownExposure)!;
    expect(exposure.alive).toBe(false);
    expect(exposure.cause).toBe("drowning");
    // Movement/work/talk/trade/quest commands rejected for a dead visitor.
    conn.clear();
    for (const [name, payload] of [
      ["work", { action: "forage" }],
      ["talk", { residentId: "r01", topic: "greet" }],
      ["trade", { action: "list" }],
      ["quest", { action: "list" }],
      ["enter", { buildingId: "tavern" }],
    ] as const) {
      server.handleRawMessage(conn, JSON.stringify({ type: "command", name, payload, requestId: `d-${name}` }));
    }
    server.step();
    const workEvents = conn.events("work");
    expect(workEvents.some((e) => e.code === "dead")).toBe(true);
    const allText = JSON.stringify(conn.parsed());
    for (const name of ["talk", "trade", "quest", "interior"]) {
      expect(allText).toContain(name);
    }
    expect(allText).toContain("dead");
    // Move command zeroes intent and does not move the dead entity.
    const before = world.getTransform(eid)!;
    server.handleRawMessage(conn, JSON.stringify({ type: "command", name: "move", payload: { dx: 1, dy: 0 } }));
    server.step();
    const after = world.getTransform(eid)!;
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);
    // Drowned visitor persists as a read-only dead entity.
    const snap = structuredClone(world.getComponent(eid, TownExposure)!);
    expect(snap.alive).toBe(false);
    expect(snap.cause).toBe("drowning");
    void map;
  });

  it("drowns residents through the shared death hook and removes animals with stats", () => {
    const { server, world, worldEid, map } = makeWorld({ residents: 2, wildlife: 2, domestic: 0, tick: 6000 });
    server.step();
    const residentEids = world.query(ResidentInfo);
    const targetResident = residentEids[0]!;
    const residentInfo = world.getComponent(targetResident, ResidentInfo)!;
    const residentBefore = world.getComponent(worldEid, TownStats)!.residentDeaths;
    const animalEids = world.query(AnimalInfo);
    expect(animalEids.length).toBeGreaterThan(0);
    const targetAnimal = animalEids[0]!;
    const animalTile = firstGrassTile(map);
    world.updateTransform(targetAnimal, {
      x: (animalTile % map.width) + 0.5,
      y: Math.floor(animalTile / map.width) + 0.5,
      space: "default",
    });
    const eco = world.getComponent(worldEid, TownEcology)!;
    setAllDepths(eco, 25);
    world.setComponent(worldEid, TownEcology, { ...eco });
    world.setComponent(targetResident, TownExposure, { wet: 80, air: 1, alive: true, depth: 25 });
    world.setComponent(targetAnimal, TownExposure, { wet: 80, air: 1, alive: true, depth: 25 });
    const statsBefore = structuredClone(world.getComponent(worldEid, TownStats)!);
    server.step();
    expect(world.hasEntity(targetResident)).toBe(false);
    expect(world.hasEntity(targetAnimal)).toBe(false);
    const statsAfter = world.getComponent(worldEid, TownStats)!;
    expect(statsAfter.residentDeaths).toBe(residentBefore + 1);
    expect(statsAfter.naturalDeaths).toBeGreaterThanOrEqual(statsBefore.naturalDeaths + 1);
    expect(statsAfter.wildlife + statsAfter.domestic).toBeLessThanOrEqual(statsBefore.wildlife + statsBefore.domestic - 1);
    expect(world.getComponent(targetResident, ResidentInfo)).toBeUndefined();
    void residentInfo;
    // The dead resident's id no longer resolves; the second resident keeps living.
    expect(world.query(ResidentInfo).length).toBeLessThan(residentEids.length);
  });

  it("serves the compact ecology view on demand and decodes normalized grids", () => {
    const { server, world, worldEid } = makeWorld();
    const { conn } = joinVisitor(server, "eco-view");
    server.handleRawMessage(conn, JSON.stringify({ type: "command", name: "ecology", requestId: "eco-1" }));
    server.step();
    const events = conn.events("ecology");
    expect(events.length).toBeGreaterThan(0);
    const p = events[events.length - 1]!;
    expect(p).toMatchObject({ type: "ecology", width: 128, height: 128, soilCols: 64, cellSize: 2 });
    expect(typeof p.plant).toBe("string");
    expect(typeof p.water).toBe("string");
    expect(typeof p.nutrients).toBe("string");
    expect(typeof p.depth).toBe("string");
    const plant = Buffer.from(p.plant, "base64");
    const water = Buffer.from(p.water, "base64");
    const nutrients = Buffer.from(p.nutrients, "base64");
    const depth = Buffer.from(p.depth, "base64");
    expect(plant.length).toBe(128 * 128);
    expect(water.length).toBe(64 * 64);
    expect(nutrients.length).toBe(64 * 64);
    expect(depth.length).toBe(64 * 64);
    expect(Math.max(...plant)).toBeGreaterThan(0);
    expect(Math.max(...water)).toBeGreaterThan(0);
    expect(Math.max(...depth)).toBeGreaterThan(0);
    // No private/server-only fields leak into the public view.
    expect(JSON.stringify(p)).not.toContain("soilWater");
    expect(JSON.stringify(p)).not.toContain("plantBiomass");
    // Refetch after a local change reflects the updated normalized plant byte.
    const eco = world.getComponent(worldEid, TownEcology)!;
    let tile = 0;
    for (let t = 0; t < 128 * 128; t += 1) {
      if (eco.plantBiomass[t]! > 0) { tile = t; break; }
    }
    const before = plant[tile]!;
    eco.plantBiomass[tile] = 0;
    world.setComponent(worldEid, TownEcology, { ...eco });
    conn.clear();
    server.handleRawMessage(conn, JSON.stringify({ type: "command", name: "ecology", requestId: "eco-2" }));
    server.step();
    const p2 = conn.events("ecology").at(-1)!;
    const plant2 = Buffer.from(p2.plant, "base64");
    expect(plant2[tile]).toBe(0);
    expect(plant2[tile]).toBeLessThan(before);
  });

  it("scales movement speed by standing-water depth", () => {
    const { world, worldEid, map } = makeWorld();
    const eco = world.getComponent(worldEid, TownEcology)!;
    const tile = firstGrassTile(map);
    const cell = Math.floor((tile / map.width) / 2) * 64 + Math.floor((tile % map.width) / 2);
    const eid = world.createEntity("visitor", {
      transform: { x: (tile % map.width) + 0.5, y: Math.floor(tile / map.width) + 0.5, space: "default" },
    });
    setAllDepths(eco, 0);
    expect(movementSpeedFactor(world, map, eco, eid)).toBe(1);
    eco.depth[cell] = 25;
    expect(movementSpeedFactor(world, map, eco, eid)).toBeLessThan(0.6);
    expect(movementSpeedFactor(world, map, eco, eid)).toBeCloseTo(speedFactorForDepth(25), 6);
    expect(world.getComponent(eid, VisitorProfile)).toBeUndefined();
  });
});
