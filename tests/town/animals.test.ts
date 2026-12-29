import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  AnimalInfo,
  AnimalState,
  DEFAULT_TOWN_SEED,
  ResidentInfo,
  SPECIES_DEFS,
  TILE_PASTURE,
  TILE_WALKABLE,
  TOWN_MAP_WIDTH,
  TownStats,
  createTownGame,
  generateTownMap,
  type AnimalInfoComponent,
  type TownGameOptions,
} from "../../games/town/index.js";

function makeServer(options: TownGameOptions, join = false) {
  const server = new WorldServer({
    game: createTownGame({
      seed: DEFAULT_TOWN_SEED,
      residentCount: options.residentCount ?? 50,
      wildlifeCount: options.wildlifeCount ?? 100,
      domesticCount: options.domesticCount ?? 60,
    }),
    worldId: "town-animals-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  const events: Array<{ name: string; payload?: any }> = [];
  if (join) {
    const conn = {
      id: "animal-observer",
      send: (raw: string) => {
        const msg = JSON.parse(raw) as { type: string; events?: Array<{ name: string; payload?: any }> };
        if (msg.type === "state" && msg.events) events.push(...msg.events);
      },
      close: () => {},
    };
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "animal-observer" }),
    );
    server.step();
    events.length = 0; // discard join events
  }
  return { server, world, worldEid, events };
}

function speciesCounts(world: any): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const eid of world.query(AnimalInfo)) {
    const info = world.getComponent(eid, AnimalInfo) as AnimalInfoComponent;
    counts[info.species] = (counts[info.species] ?? 0) + 1;
  }
  return counts;
}

describe("town animals", () => {
  it("spawns default wildlife (100) and domesticated (60) animals with the expected species mix", () => {
    const { world } = makeServer({});
    const counts = speciesCounts(world);
    expect(counts).toEqual({
      deer: 22,
      rabbit: 34,
      fox: 10,
      wolf: 6,
      bird: 28,
      dog: 10,
      cat: 14,
      cow: 8,
      sheep: 12,
      chicken: 12,
      horse: 4,
    });
    expect(world.query(AnimalInfo)).toHaveLength(160);
    expect(world.query(ResidentInfo)).toHaveLength(50);
    const wild = world
      .query(AnimalInfo)
      .filter((eid: number) => world.getComponent(eid, AnimalInfo)!.wild);
    expect(wild).toHaveLength(100);
    // Counts are configurable.
    const small = makeServer({ residentCount: 3, wildlifeCount: 0, domesticCount: 0 });
    expect(small.world.query(AnimalInfo)).toHaveLength(0);
    expect(small.world.query(ResidentInfo)).toHaveLength(3);
    const mid = makeServer({ residentCount: 3, wildlifeCount: 10, domesticCount: 9 });
    expect(mid.world.query(AnimalInfo)).toHaveLength(19);
  });

  it("moves, changes behaviors, stays on walkable tiles and keeps domestic animals in their zones", () => {
    const { server, world, worldEid } = makeServer({});
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const animalIds = world.query(AnimalInfo) as number[];
    const start = new Map<number, { x: number; y: number }>();
    const seenBehaviors = new Set<string>();
    for (const eid of animalIds) {
      const tr = world.getTransform(eid)!;
      start.set(eid, { x: tr.x, y: tr.y });
      seenBehaviors.add(world.getComponent(eid, AnimalState)!.behavior);
    }
    let unwalkable = 0;
    for (let t = 1; t <= 600; t += 1) {
      server.step();
      if (t % 50 === 0) {
        for (const eid of world.query(AnimalInfo) as number[]) {
          const info = world.getComponent(eid, AnimalInfo)!;
          const tr = world.getTransform(eid)!;
          seenBehaviors.add(world.getComponent(eid, AnimalState)!.behavior);
          const tx = Math.floor(tr.x);
          const ty = Math.floor(tr.y);
          if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) unwalkable += 1;
          else if (!TILE_WALKABLE[map.tiles[ty * map.width + tx]!]) unwalkable += 1;
        }
      }
    }
    let moved = 0;
    for (const eid of animalIds) {
      if (!world.hasEntity(eid)) continue;
      const tr = world.getTransform(eid)!;
      const s = start.get(eid)!;
      if (Math.hypot(tr.x - s.x, tr.y - s.y) > 0.5) moved += 1;
    }
    expect(moved).toBeGreaterThanOrEqual(110);
    expect(seenBehaviors.size).toBeGreaterThanOrEqual(5);
    expect(seenBehaviors.has("grazing")).toBe(true);
    expect(seenBehaviors.has("wandering")).toBe(true);
    expect(seenBehaviors.has("pecking")).toBe(true);
    expect(unwalkable).toBe(0);

    for (const eid of world.query(AnimalInfo) as number[]) {
      const info = world.getComponent(eid, AnimalInfo)!;
      const tr = world.getTransform(eid)!;
      const tx = Math.floor(tr.x);
      const ty = Math.floor(tr.y);
      const tile = map.tiles[ty * map.width + tx]!;
      expect(TILE_WALKABLE[tile], `${info.species} on walkable tile`).toBe(true);
      if (info.species === "cow" || info.species === "sheep") {
        expect(tile, `${info.species} grazing on pasture`).toBe(TILE_PASTURE);
      }
      if (info.species === "chicken") {
        const yard = map.pois.find((p) => p.id === "farmyard")!;
        expect(Math.hypot(tx - yard.x, ty - yard.y)).toBeLessThanOrEqual(14);
      }
      if (info.species === "cat") {
        const homeDoor = map.buildings.find((b) => b.id === info.homeId)!.door;
        expect(Math.hypot(tx - homeDoor.x, ty - homeDoor.y)).toBeLessThanOrEqual(10);
      }
      if (info.species === "dog") {
        expect(info.ownerResidentId).not.toBeNull();
      }
    }
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.wildlife + stats.domestic).toBeLessThanOrEqual(160);
    expect(stats.wildlife).toBeGreaterThan(70);
    expect(stats.domestic).toBeGreaterThan(50);
  });

  it("hunts prey with fox/wolf events, updates stats and keeps population stable over two days", () => {
    const { server, world, worldEid, events } = makeServer(
      { residentCount: 2, wildlifeCount: 100, domesticCount: 60 },
      true,
    );
    const initialTotal = (world.query(AnimalInfo) as number[]).length;
    expect(initialTotal).toBe(160);
    for (let t = 1; t <= 100; t += 1) server.step();
    const huntEvents = events.filter((e) => e.name === "town-event" && e.payload?.kind === "hunt");
    expect(huntEvents.length).toBeGreaterThanOrEqual(2);
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.hunts).toBeGreaterThanOrEqual(huntEvents.length);
    for (const ev of huntEvents) {
      expect(["fox", "wolf"]).toContain(ev.payload.predator);
      expect(SPECIES_DEFS[ev.payload.prey as keyof typeof SPECIES_DEFS]).toBeDefined();
      expect(SPECIES_DEFS[ev.payload.predator as keyof typeof SPECIES_DEFS].prey).toContain(ev.payload.prey);
      expect(ev.payload.text).toContain("caught");
    }
    const liveAfter = (world.query(AnimalInfo) as number[]).length;
    expect(liveAfter).toBe(initialTotal - stats.hunts);

    // Continue through day 1 into day 2: restocking keeps species from vanishing.
    for (let t = 101; t <= 2400 * 2 + 5; t += 1) server.step();
    const counts = speciesCounts(world);
    let total = 0;
    for (const species of Object.keys(SPECIES_DEFS)) {
      const base = SPECIES_DEFS[species as keyof typeof SPECIES_DEFS].baseCount;
      expect(counts[species] ?? 0, `${species} population`).toBeGreaterThanOrEqual(
        Math.floor(base * 0.5),
      );
      total += counts[species] ?? 0;
    }
    expect(total).toBeGreaterThanOrEqual(135);
    const statsEnd = world.getComponent(worldEid, TownStats)!;
    expect(statsEnd.wildlife + statsEnd.domestic).toBe(total);
    server.step();
    // No runaway growth: one more day never exceeds base totals by much.
    expect(total).toBeLessThanOrEqual(165);
  });

  it("restocks missing animals once per day up to the base counts and emits a bounded event", () => {
    const { server, world, worldEid, events } = makeServer(
      { residentCount: 4, wildlifeCount: 100, domesticCount: 60 },
      true,
    );
    const rabbits: number[] = [];
    const chickens: number[] = [];
    for (const eid of world.query(AnimalInfo) as number[]) {
      const info = world.getComponent(eid, AnimalInfo)!;
      if (info.species === "rabbit") rabbits.push(eid);
      if (info.species === "chicken") chickens.push(eid);
    }
    for (const eid of rabbits.slice(0, 3)) world.destroyEntity(eid);
    for (const eid of chickens.slice(0, 2)) world.destroyEntity(eid);
    // Advance into day 2 (tick 2400 boundary); runtime lastRestockDay = 1.
    world.setTick(2399);
    server.step(); // tick 2400 -> day 2, restock happens in animalSystem
    server.step(); // tick 2401
    const counts = speciesCounts(world);
    expect(counts.rabbit).toBe(34 - 3 + 2); // capped at 2 wild/day
    expect(counts.chicken).toBe(12); // 10 + 2 (capped at base)
    const restockEvents = events.filter((e) => e.name === "town-event" && e.payload?.kind === "restock");
    expect(restockEvents).toHaveLength(1);
    expect(restockEvents[0]!.payload.count).toBe(4);
    // Step further on the same day: no extra restock burst (hunts may still reduce counts).
    for (let i = 0; i < 30; i += 1) server.step();
    expect(speciesCounts(world).chicken).toBeLessThanOrEqual(12);
    expect(speciesCounts(world).rabbit).toBeLessThanOrEqual(33);
    expect(events.filter((e) => e.name === "town-event" && e.payload?.kind === "restock")).toHaveLength(1);
    // Stats reflect actual live counts after restock.
    const stats = world.getComponent(worldEid, TownStats)!;
    let wild = 0;
    let domestic = 0;
    for (const eid of world.query(AnimalInfo) as number[]) {
      const info = world.getComponent(eid, AnimalInfo)!;
      if (info.wild) wild += 1;
      else domestic += 1;
    }
    expect(stats.wildlife).toBe(wild);
    expect(stats.domestic).toBe(domestic);
  });
});
