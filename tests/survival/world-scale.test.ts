import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IslandMap } from "../../games/survival/map.js";
import type { ClientConnection } from "../../src/server/connection.js";

type SurvivalModule = typeof import("../../games/survival/index.js");

const ENV_KEYS = [
  "SURVIVAL_WORLD_SCALE",
  "SURVIVAL_MAP_SEED",
  "SURVIVAL_ISLET_SEED",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];
type EnvOverrides = Partial<Record<EnvKey, string>>;

function clearWorldEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

async function loadSurvival(env: EnvOverrides = {}): Promise<SurvivalModule> {
  vi.resetModules();
  vi.unstubAllEnvs();
  clearWorldEnv();
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) vi.stubEnv(key, value);
  }
  return import("../../games/survival/index.js");
}

function tileCounts(map: IslandMap): [number, number, number, number, number, number] {
  const counts: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
  for (const tile of map.tiles) counts[tile] += 1;
  return counts;
}

function countInSpace(
  world: import("../../src/core/world.js").World,
  kind: string,
  space: string,
): number {
  return world
    .findByKind(kind)
    .filter((eid) => world.getTransform(eid)?.space === space).length;
}

function expectInBounds(map: IslandMap, x: number, y: number): void {
  expect(Number.isFinite(x)).toBe(true);
  expect(Number.isFinite(y)).toBe(true);
  expect(x).toBeGreaterThanOrEqual(0);
  expect(y).toBeGreaterThanOrEqual(0);
  expect(x).toBeLessThanOrEqual(map.width);
  expect(y).toBeLessThanOrEqual(map.height);
}

function expectMapLayout(
  S: SurvivalModule,
  map: IslandMap,
  expectedWidth: number,
  expectedHeight: number,
  minCounts: { water: number; sand: number; grass: number; forest: number; rock: number },
): void {
  expect(map.width).toBe(expectedWidth);
  expect(map.height).toBe(expectedHeight);
  expect(map.tiles).toHaveLength(expectedWidth * expectedHeight);
  const counts = tileCounts(map);
  expect(counts[S.TILE_WATER]).toBeGreaterThan(minCounts.water);
  expect(counts[S.TILE_SAND]).toBeGreaterThan(minCounts.sand);
  expect(counts[S.TILE_GRASS]).toBeGreaterThan(minCounts.grass);
  expect(counts[S.TILE_FOREST]).toBeGreaterThan(minCounts.forest);
  expect(counts[S.TILE_ROCK]).toBeGreaterThan(minCounts.rock);
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(expectedWidth * expectedHeight);
  for (let x = 0; x < expectedWidth; x += 1) {
    expect(S.tileAt(map, x, 0)).toBe(S.TILE_WATER);
    expect(S.tileAt(map, x, expectedHeight - 1)).toBe(S.TILE_WATER);
  }
  for (let y = 0; y < expectedHeight; y += 1) {
    expect(S.tileAt(map, 0, y)).toBe(S.TILE_WATER);
    expect(S.tileAt(map, expectedWidth - 1, y)).toBe(S.TILE_WATER);
  }
  const center = S.spawnCenter(map);
  expect(S.isPositionWalkable(map, center.x, center.y, S.PLAYER_RADIUS)).toBe(true);
  expect(S.isPositionSafeFromTide(map, center.x, center.y, S.PLAYER_RADIUS)).toBe(true);
}

function expectPortalsAndTraderSafe(S: SurvivalModule): void {
  const portals = S.getPortalSpawns();
  expect(portals).toHaveLength(2);
  const maps: Record<string, IslandMap> = {
    [S.DEFAULT_SPACE]: S.SURVIVAL_MAP,
    [S.ISLET_SPACE]: S.ISLET_MAP,
  };
  for (const placement of portals) {
    const sourceMap = maps[placement.sourceSpace]!;
    const targetMap = maps[placement.targetSpace]!;
    expectInBounds(sourceMap, placement.sourceX, placement.sourceY);
    expectInBounds(targetMap, placement.targetX, placement.targetY);
    expect(
      S.isPositionWalkable(sourceMap, placement.sourceX, placement.sourceY, S.PLAYER_RADIUS),
    ).toBe(true);
    expect(
      S.isPositionSafeFromTide(sourceMap, placement.sourceX, placement.sourceY, S.PLAYER_RADIUS),
    ).toBe(true);
    expect(
      S.isPositionWalkableAtTime(
        sourceMap,
        placement.sourceX,
        placement.sourceY,
        S.PLAYER_RADIUS,
        300,
      ),
    ).toBe(true);
    expect(
      S.isPositionWalkable(targetMap, placement.targetX, placement.targetY, S.PLAYER_RADIUS),
    ).toBe(true);
    expect(
      S.isPositionSafeFromTide(targetMap, placement.targetX, placement.targetY, S.PLAYER_RADIUS),
    ).toBe(true);
    expect(
      S.isPositionWalkableAtTime(
        targetMap,
        placement.targetX,
        placement.targetY,
        S.PLAYER_RADIUS,
        300,
      ),
    ).toBe(true);
    const targetPortal = portals.find((other) => other.sourceSpace === placement.targetSpace)!;
    expect(
      Math.hypot(
        placement.targetX - targetPortal.sourceX,
        placement.targetY - targetPortal.sourceY,
      ),
    ).toBeGreaterThanOrEqual(S.PORTAL_SAFE_DISTANCE);
  }

  const trader = S.getTraderSpawn();
  expect(trader).toEqual(S.TRADER_SPAWN);
  expectInBounds(S.SURVIVAL_MAP, trader.x, trader.y);
  expect(S.isPositionWalkable(S.SURVIVAL_MAP, trader.x, trader.y, S.PLAYER_RADIUS)).toBe(true);
  expect(S.isPositionSafeFromTide(S.SURVIVAL_MAP, trader.x, trader.y, S.PLAYER_RADIUS)).toBe(
    true,
  );
  expect(
    S.isPositionWalkableAtTime(S.SURVIVAL_MAP, trader.x, trader.y, S.PLAYER_RADIUS, 300),
  ).toBe(true);
}

class CaptureConnection implements ClientConnection {
  readonly id: string;
  closed = false;
  sent: string[] = [];

  constructor(id: string) {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.closed = true;
  }

  messages(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }

  states(): Array<Record<string, any>> {
    return this.messages().filter((message) => message.type === "state");
  }
}

beforeEach(() => {
  clearWorldEnv();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  clearWorldEnv();
});

describe("survival world scaling configuration", () => {
  it("keeps the default world byte-identical when env vars are unset", async () => {
    const S = await loadSurvival();
    expect(S.WORLD_SCALE).toBe(1);
    expect(S.MAP_WIDTH).toBe(64);
    expect(S.MAP_HEIGHT).toBe(64);
    expect(S.ISLET_WIDTH).toBe(32);
    expect(S.ISLET_HEIGHT).toBe(32);
    expect(S.DEFAULT_AREA_SCALE).toBe(1);
    expect(S.ISLET_AREA_SCALE).toBe(1);
    expect(S.MAP_SEED).toBe(0x15a1d0);
    expect(S.ISLET_SEED).toBe(0x15a1e7);
    expect(S.MAX_WORLD_SCALE).toBe(8);
    expect(S.MIN_WORLD_SCALE).toBe(0.5);
    expect(S.ACTIVE_RADIUS).toBe(Infinity);
    expect(S.LOD_SECTOR_SIZE).toBe(Infinity);
    expect(S.LOD_RADIUS).toBe(64);
    expect(S.LOD_LINGER_TICKS).toBe(40);
    expect(S.SURVIVAL_LOD_ENABLED).toBe(false);

    expect(S.generateMap(S.MAP_SEED)).toEqual(S.SURVIVAL_MAP);
    expect(S.generateIsletMap(S.ISLET_SEED)).toEqual(S.ISLET_MAP);

    expect(S.RESOURCE_SPAWN_SPECS.map((spec) => [spec.kind, spec.count])).toEqual([
      ["tree", 35],
      ["driftwood", 12],
      ["stone", 12],
      ["berry_bush", 15],
      ["iron_rock", 6],
      ["herb", 10],
    ]);
    expect(S.ISLET_RESOURCE_COUNTS).toEqual({
      tree: 18,
      driftwood: 5,
      stone: 8,
      berry_bush: 6,
      iron_rock: 4,
      herb: 6,
    });
    expect(S.RABBIT_COUNT).toBe(10);
    expect(S.RABBIT_MIN_PER_DAY).toBe(8);
    expect(S.BOAR_COUNT).toBe(6);
    expect(S.BOAR_MIN_PER_DAY).toBe(5);
    expect(S.BOAR_DAILY_SPAWN).toBe(2);
    expect(S.ISLET_RABBIT_COUNT).toBe(4);
    expect(S.ISLET_RABBIT_MIN_PER_DAY).toBe(4);
    expect(S.ISLET_BOAR_COUNT).toBe(2);
    expect(S.ISLET_BOAR_MIN_PER_DAY).toBe(2);
    expect(S.RABBIT_CAP_DEFAULT).toBe(18);
    expect(S.BOAR_CAP_DEFAULT).toBe(10);
    expect(S.ISLET_RABBIT_CAP).toBe(9);
    expect(S.ISLET_BOAR_CAP).toBe(5);
    expect(S.WOLF_SPAWN_COUNT).toBe(2);
    expect(S.SEASON_FAUNA_BIRTHS).toEqual({
      spring: { rabbit: 2, boar: 1 },
      summer: { rabbit: 2, boar: 1 },
      autumn: { rabbit: 1, boar: 0 },
      winter: { rabbit: 0, boar: 0 },
    });
    expect(S.ISLET_SEASON_FAUNA_BIRTHS).toEqual({
      spring: { rabbit: 1, boar: 1 },
      summer: { rabbit: 1, boar: 1 },
      autumn: { rabbit: 1, boar: 0 },
      winter: { rabbit: 0, boar: 0 },
    });
    expect(S.BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(12);
    expect(S.ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(6);
    expect(S.RABBIT_MIN_SPAWN_DISTANCE).toBe(5);
    expect(S.ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN).toBe(4);
    expect(S.BOAR_MIN_PLAYER_DISTANCE).toBe(8);
    expect(S.RABBIT_MIN_PLAYER_DISTANCE).toBe(8);
    expect(S.WOLF_MIN_PLAYER_DISTANCE).toBe(10);
    expect(S.scaleCount(0, 4)).toBe(0);
    expect(S.scaleCount(5, 4)).toBe(20);

    // Default portal/trader coordinates are unchanged.
    expect(S.getPortalSpawns()).toEqual([
      {
        sourceSpace: "default",
        sourceX: 38.5,
        sourceY: 32.5,
        targetSpace: "islet",
        targetX: 16.5,
        targetY: 16.5,
      },
      {
        sourceSpace: "islet",
        sourceX: 19.5,
        sourceY: 16.5,
        targetSpace: "default",
        targetX: 32.5,
        targetY: 32.5,
      },
    ]);
    expect(S.TRADER_SPAWN).toEqual({ x: 32.5, y: 28.5 });
  });

  it("rejects invalid scale and seed env values at module load", async () => {
    for (const bad of ["abc", "", " ", "-1", "0", "0.49", "8.01", "NaN", "Infinity", "1.5x"]) {
      vi.resetModules();
      vi.unstubAllEnvs();
      clearWorldEnv();
      vi.stubEnv("SURVIVAL_WORLD_SCALE", bad);
      await expect(
        import("../../games/survival/map.js"),
        `scale ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_WORLD_SCALE/);
    }

    for (const name of ["SURVIVAL_MAP_SEED", "SURVIVAL_ISLET_SEED"] as const) {
      for (const bad of ["abc", "", " ", "-1", "1.5", "NaN", "Infinity", "1e21", "9007199254740992"]) {
        vi.resetModules();
        vi.unstubAllEnvs();
        clearWorldEnv();
        vi.stubEnv(name, bad);
        await expect(
          import("../../games/survival/map.js"),
          `${name} ${JSON.stringify(bad)}`,
        ).rejects.toThrow(new RegExp(`Invalid ${name}`));
      }
    }
  });

  it("scales a 2x world configuration, content, maps, portals and trader", async () => {
    const S = await loadSurvival({ SURVIVAL_WORLD_SCALE: "2" });
    expect(S.WORLD_SCALE).toBe(2);
    expect(S.MAP_WIDTH).toBe(128);
    expect(S.MAP_HEIGHT).toBe(128);
    expect(S.ISLET_WIDTH).toBe(64);
    expect(S.ISLET_HEIGHT).toBe(64);
    expect(S.MAP_SEED).toBe(0x15a1d0);
    expect(S.ISLET_SEED).toBe(0x15a1e7);
    expect(S.DEFAULT_AREA_SCALE).toBe(4);
    expect(S.ISLET_AREA_SCALE).toBe(4);

    expect(S.RESOURCE_DEFS.tree.count).toBe(140);
    expect(S.RESOURCE_DEFS.stone.count).toBe(48);
    expect(S.RESOURCE_DEFS.driftwood.count).toBe(48);
    expect(S.RESOURCE_DEFS.berry_bush.count).toBe(60);
    expect(S.RESOURCE_DEFS.iron_rock.count).toBe(24);
    expect(S.RESOURCE_DEFS.herb.count).toBe(40);
    expect(S.ISLET_RESOURCE_COUNTS).toEqual({
      tree: 72,
      driftwood: 20,
      stone: 32,
      berry_bush: 24,
      iron_rock: 16,
      herb: 24,
    });
    expect(S.RABBIT_COUNT).toBe(40);
    expect(S.RABBIT_MIN_PER_DAY).toBe(32);
    expect(S.BOAR_COUNT).toBe(24);
    expect(S.BOAR_MIN_PER_DAY).toBe(20);
    expect(S.BOAR_DAILY_SPAWN).toBe(8);
    expect(S.ISLET_RABBIT_COUNT).toBe(16);
    expect(S.ISLET_RABBIT_MIN_PER_DAY).toBe(16);
    expect(S.ISLET_BOAR_COUNT).toBe(8);
    expect(S.ISLET_BOAR_MIN_PER_DAY).toBe(8);
    expect(S.RABBIT_CAP_DEFAULT).toBe(72);
    expect(S.BOAR_CAP_DEFAULT).toBe(40);
    expect(S.ISLET_RABBIT_CAP).toBe(36);
    expect(S.ISLET_BOAR_CAP).toBe(20);
    expect(S.WOLF_SPAWN_COUNT).toBe(4);
    expect(S.SEASON_FAUNA_BIRTHS).toEqual({
      spring: { rabbit: 8, boar: 4 },
      summer: { rabbit: 8, boar: 4 },
      autumn: { rabbit: 4, boar: 0 },
      winter: { rabbit: 0, boar: 0 },
    });
    expect(S.ISLET_SEASON_FAUNA_BIRTHS).toEqual({
      spring: { rabbit: 4, boar: 4 },
      summer: { rabbit: 4, boar: 4 },
      autumn: { rabbit: 4, boar: 0 },
      winter: { rabbit: 0, boar: 0 },
    });
    expect(S.birthsForSeason(S.DEFAULT_SPACE, "spring")).toEqual({ rabbit: 8, boar: 4 });
    expect(S.birthsForSeason(S.ISLET_SPACE, "summer")).toEqual({ rabbit: 4, boar: 4 });
    expect(S.rabbitCap(S.DEFAULT_SPACE)).toBe(72);
    expect(S.boarCap(S.DEFAULT_SPACE)).toBe(40);
    expect(S.rabbitCap(S.ISLET_SPACE)).toBe(36);
    expect(S.boarCap(S.ISLET_SPACE)).toBe(20);
    expect(S.rabbitMinPerDay(S.DEFAULT_SPACE)).toBe(32);
    expect(S.boarMinPerDay(S.DEFAULT_SPACE)).toBe(20);
    expect(S.rabbitMinPerDay(S.ISLET_SPACE)).toBe(16);
    expect(S.boarMinPerDay(S.ISLET_SPACE)).toBe(8);

    expect(S.BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(24);
    expect(S.ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(12);
    expect(S.RABBIT_MIN_SPAWN_DISTANCE).toBe(10);
    expect(S.ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN).toBe(8);
    expect(S.BOAR_MIN_PLAYER_DISTANCE).toBe(16);
    expect(S.RABBIT_MIN_PLAYER_DISTANCE).toBe(16);
    expect(S.WOLF_MIN_PLAYER_DISTANCE).toBe(20);

    expectMapLayout(S, S.SURVIVAL_MAP, 128, 128, {
      water: 4000,
      sand: 800,
      grass: 700,
      forest: 1400,
      rock: 400,
    });
    expectMapLayout(S, S.ISLET_MAP, 64, 64, {
      water: 800,
      sand: 300,
      grass: 400,
      forest: 150,
      rock: 80,
    });
    expect(S.SURVIVAL_MAP).toEqual(S.generateMap(S.MAP_SEED));
    expect(S.ISLET_MAP).toEqual(S.generateIsletMap(S.ISLET_SEED));
    expect(S.spawnCenter(S.SURVIVAL_MAP)).toEqual({ x: 64.5, y: 64.5 });
    expect(S.findIsletSpawnPoint()).toEqual({ x: 32.5, y: 32.5 });

    expectPortalsAndTraderSafe(S);
    expect(S.buildMapPayload(S.DEFAULT_SPACE)).toMatchObject({ width: 128, height: 128 });
    expect(S.buildMapPayload(S.ISLET_SPACE)).toMatchObject({ width: 64, height: 64 });
  });

  it("uses env-resolved map seeds deterministically", async () => {
    const base = await loadSurvival();
    const baseDefaultTiles = [...base.SURVIVAL_MAP.tiles];
    const baseIsletTiles = [...base.ISLET_MAP.tiles];

    const seeded = await loadSurvival({
      SURVIVAL_MAP_SEED: "12345",
      SURVIVAL_ISLET_SEED: "67890",
    });
    expect(seeded.MAP_SEED).toBe(12345);
    expect(seeded.ISLET_SEED).toBe(67890);
    expect(seeded.spaceSeed(seeded.DEFAULT_SPACE)).toBe(12345);
    expect(seeded.spaceSeed(seeded.ISLET_SPACE)).toBe(67890);
    expect(seeded.generateMap(12345)).toEqual(seeded.SURVIVAL_MAP);
    expect(seeded.generateIsletMap(67890)).toEqual(seeded.ISLET_MAP);
    expect(seeded.SURVIVAL_MAP.tiles).not.toEqual(baseDefaultTiles);
    expect(seeded.ISLET_MAP.tiles).not.toEqual(baseIsletTiles);

    const seededAgain = await loadSurvival({
      SURVIVAL_MAP_SEED: "12345",
      SURVIVAL_ISLET_SEED: "67890",
    });
    expect(seededAgain.SURVIVAL_MAP.tiles).toEqual(seeded.SURVIVAL_MAP.tiles);
    expect(seededAgain.ISLET_MAP.tiles).toEqual(seeded.ISLET_MAP.tiles);

    const defaultSeedChanged = await loadSurvival({
      SURVIVAL_MAP_SEED: "54321",
      SURVIVAL_ISLET_SEED: "67890",
    });
    expect(defaultSeedChanged.SURVIVAL_MAP.tiles).not.toEqual(seeded.SURVIVAL_MAP.tiles);
    expect(defaultSeedChanged.ISLET_MAP.tiles).toEqual(seeded.ISLET_MAP.tiles);
    expect(defaultSeedChanged.generateMap(defaultSeedChanged.MAP_SEED)).toEqual(
      defaultSeedChanged.SURVIVAL_MAP,
    );

    const zeroSeeds = await loadSurvival({
      SURVIVAL_MAP_SEED: "0",
      SURVIVAL_ISLET_SEED: "0",
    });
    expect(zeroSeeds.MAP_SEED).toBe(0);
    expect(zeroSeeds.ISLET_SEED).toBe(0);
    expect(zeroSeeds.generateMap(0)).toEqual(zeroSeeds.SURVIVAL_MAP);
    expect(zeroSeeds.generateIsletMap(0)).toEqual(zeroSeeds.ISLET_MAP);
  });

  it("spawns scaled ecology and sends scaled map payloads on join at scale 2", async () => {
    const S = await loadSurvival({ SURVIVAL_WORLD_SCALE: "2" });
    const [{ WorldServer }, { silentLogger }] = await Promise.all([
      import("../../src/server/world-server.js"),
      import("../../src/core/logger.js"),
    ]);
    const server = new WorldServer({
      game: S.survivalGame,
      worldId: "world-scale-test",
      tickRate: 20,
      viewRadius: 100,
      logger: silentLogger(),
    });
    try {
      const world = server.world;
      expect(world.findByKind("world")).toHaveLength(1);
      expect(world.findByKind("portal")).toHaveLength(2);
      expect(world.findByKind("trader")).toHaveLength(1);
      expect(countInSpace(world, "trader", S.DEFAULT_SPACE)).toBe(1);
      expect(countInSpace(world, "trader", S.ISLET_SPACE)).toBe(0);

      let defaultResourceTotal = 0;
      let isletResourceTotal = 0;
      for (const kind of S.RESOURCE_SPAWN_ORDER) {
        expect(countInSpace(world, kind, S.DEFAULT_SPACE)).toBe(S.RESOURCE_DEFS[kind].count);
        expect(countInSpace(world, kind, S.ISLET_SPACE)).toBe(S.ISLET_RESOURCE_COUNTS[kind]);
        defaultResourceTotal += S.RESOURCE_DEFS[kind].count;
        isletResourceTotal += S.ISLET_RESOURCE_COUNTS[kind];
      }
      expect(defaultResourceTotal).toBe(360);
      expect(isletResourceTotal).toBe(188);
      expect(countInSpace(world, "boar", S.DEFAULT_SPACE)).toBe(S.BOAR_COUNT);
      expect(countInSpace(world, "boar", S.ISLET_SPACE)).toBe(S.ISLET_BOAR_COUNT);
      expect(countInSpace(world, "rabbit", S.DEFAULT_SPACE)).toBe(S.RABBIT_COUNT);
      expect(countInSpace(world, "rabbit", S.ISLET_SPACE)).toBe(S.ISLET_RABBIT_COUNT);
      expect(countInSpace(world, "wolf", S.DEFAULT_SPACE)).toBe(0);

      for (const kind of [
        ...S.RESOURCE_SPAWN_ORDER,
        "boar",
        "rabbit",
        "portal",
        "trader",
      ]) {
        for (const eid of world.findByKind(kind)) {
          const transform = world.getTransform(eid)!;
          const map = S.getSpaceMap(transform.space)!;
          expectInBounds(map, transform.x, transform.y);
          expect(
            S.isPositionWalkable(map, transform.x, transform.y, S.PLAYER_RADIUS),
            `${kind}@${transform.x},${transform.y}`,
          ).toBe(true);
          expect(
            S.isPositionSafeFromTide(map, transform.x, transform.y, S.PLAYER_RADIUS),
            `${kind}@${transform.x},${transform.y}`,
          ).toBe(true);
        }
      }

      const conn = new CaptureConnection("scale-player-conn");
      server.attachConnection(conn);
      server.handleRawMessage(
        conn,
        JSON.stringify({ type: "hello", protocol: 2, participantKey: "scale-player" }),
      );
      server.step();
      const state = conn.states().find((message) => message.tick === 1);
      expect(state).toBeDefined();
      const events = (state!.events ?? []) as Array<{ name: string; payload?: any }>;
      const mapEvent = events.find((event) => event.name === "map");
      expect(mapEvent?.payload.width).toBe(128);
      expect(mapEvent?.payload.height).toBe(128);
      expect(mapEvent?.payload.space).toBe(S.DEFAULT_SPACE);
      expect(mapEvent?.payload.tiles).toHaveLength(128 * 128);
      expect(mapEvent?.payload.floodable.length).toBeGreaterThan(0);
      expect(mapEvent?.payload).toEqual(S.buildMapPayload(S.DEFAULT_SPACE));
      const contentEvent = events.find((event) => event.name === "content");
      expect(contentEvent?.payload).toEqual(S.buildContentPayload());
      server.detachConnection(conn);
    } finally {
      // No host/store resources besides the server instance.
    }
  });

  it("scales a 3x world configuration, maps and planning", async () => {
    const S = await loadSurvival({ SURVIVAL_WORLD_SCALE: "3" });
    expect(S.WORLD_SCALE).toBe(3);
    expect(S.MAP_WIDTH).toBe(192);
    expect(S.MAP_HEIGHT).toBe(192);
    expect(S.ISLET_WIDTH).toBe(96);
    expect(S.ISLET_HEIGHT).toBe(96);
    expect(S.DEFAULT_AREA_SCALE).toBe(9);
    expect(S.ISLET_AREA_SCALE).toBe(9);
    expect(S.RESOURCE_DEFS.tree.count).toBe(315);
    expect(S.RESOURCE_DEFS.stone.count).toBe(108);
    expect(S.RESOURCE_DEFS.driftwood.count).toBe(108);
    expect(S.RESOURCE_DEFS.berry_bush.count).toBe(135);
    expect(S.RESOURCE_DEFS.iron_rock.count).toBe(54);
    expect(S.RESOURCE_DEFS.herb.count).toBe(90);
    expect(S.RABBIT_COUNT).toBe(90);
    expect(S.RABBIT_MIN_PER_DAY).toBe(72);
    expect(S.BOAR_COUNT).toBe(54);
    expect(S.BOAR_MIN_PER_DAY).toBe(45);
    expect(S.BOAR_DAILY_SPAWN).toBe(18);
    expect(S.ISLET_RABBIT_COUNT).toBe(36);
    expect(S.ISLET_RABBIT_MIN_PER_DAY).toBe(36);
    expect(S.ISLET_BOAR_COUNT).toBe(18);
    expect(S.ISLET_BOAR_MIN_PER_DAY).toBe(18);
    expect(S.RABBIT_CAP_DEFAULT).toBe(162);
    expect(S.BOAR_CAP_DEFAULT).toBe(90);
    expect(S.ISLET_RABBIT_CAP).toBe(81);
    expect(S.ISLET_BOAR_CAP).toBe(45);
    expect(S.WOLF_SPAWN_COUNT).toBe(6);
    expect(S.SEASON_FAUNA_BIRTHS.spring).toEqual({ rabbit: 18, boar: 9 });
    expect(S.SEASON_FAUNA_BIRTHS.winter).toEqual({ rabbit: 0, boar: 0 });
    expect(S.BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(36);
    expect(S.ISLET_BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(18);
    expect(S.RABBIT_MIN_SPAWN_DISTANCE).toBe(15);
    expect(S.ISLET_RABBIT_MIN_DISTANCE_FROM_SPAWN).toBe(12);
    expect(S.BOAR_MIN_PLAYER_DISTANCE).toBe(24);
    expect(S.RABBIT_MIN_PLAYER_DISTANCE).toBe(24);
    expect(S.WOLF_MIN_PLAYER_DISTANCE).toBe(30);

    expectMapLayout(S, S.SURVIVAL_MAP, 192, 192, {
      water: 9000,
      sand: 1800,
      grass: 1500,
      forest: 3200,
      rock: 900,
    });
    expectMapLayout(S, S.ISLET_MAP, 96, 96, {
      water: 1800,
      sand: 700,
      grass: 900,
      forest: 350,
      rock: 200,
    });
    expectPortalsAndTraderSafe(S);

    const resourceSpawns = S.planResourceSpawns(S.SURVIVAL_MAP, S.RESOURCE_SPAWN_SPECS);
    const expectedResourceTotal = S.RESOURCE_SPAWN_SPECS.reduce(
      (sum, spec) => sum + spec.count,
      0,
    );
    expect(resourceSpawns).toHaveLength(expectedResourceTotal);
    expect(resourceSpawns).toEqual(
      S.planResourceSpawns(S.SURVIVAL_MAP, S.RESOURCE_SPAWN_SPECS),
    );
    for (const spawn of resourceSpawns) {
      expect(S.isTileWalkable(S.SURVIVAL_MAP, Math.floor(spawn.x), Math.floor(spawn.y))).toBe(
        true,
      );
    }

    const boars = S.planBoarSpawns(S.SURVIVAL_MAP, S.BOAR_COUNT, {
      minDistanceFromSpawn: S.BOAR_MIN_DISTANCE_FROM_SPAWN,
    });
    expect(boars).toHaveLength(S.BOAR_COUNT);
    const rabbits = S.planRabbitSpawns(S.SURVIVAL_MAP, S.RABBIT_COUNT, {
      minDistanceFromSpawn: S.RABBIT_MIN_SPAWN_DISTANCE,
    });
    expect(rabbits).toHaveLength(S.RABBIT_COUNT);
    const center = S.spawnCenter(S.SURVIVAL_MAP);
    const wolves = S.planWolfSpawns(S.SURVIVAL_MAP, [center], S.WOLF_SPAWN_COUNT, 424242, {
      minPlayerDistance: S.WOLF_MIN_PLAYER_DISTANCE,
    });
    expect(wolves).toHaveLength(S.WOLF_SPAWN_COUNT);
    for (const wolf of wolves) {
      expect(S.tileAtPosition(S.SURVIVAL_MAP, wolf.x, wolf.y)).toBe(S.TILE_FOREST);
      expect(Math.hypot(wolf.x - center.x, wolf.y - center.y)).toBeGreaterThanOrEqual(
        S.WOLF_MIN_PLAYER_DISTANCE,
      );
    }
  });

  it("supports the max scale 8 with ~10k entities and 512x512/256x256 maps", async () => {
    const S = await loadSurvival({ SURVIVAL_WORLD_SCALE: "8" });
    expect(S.WORLD_SCALE).toBe(8);
    expect(S.MAP_WIDTH).toBe(512);
    expect(S.MAP_HEIGHT).toBe(512);
    expect(S.ISLET_WIDTH).toBe(256);
    expect(S.ISLET_HEIGHT).toBe(256);
    expect(S.DEFAULT_AREA_SCALE).toBe(64);
    expect(S.ISLET_AREA_SCALE).toBe(64);
    expect(S.RESOURCE_DEFS.tree.count).toBe(2240);
    expect(S.RESOURCE_DEFS.stone.count).toBe(768);
    expect(S.RESOURCE_DEFS.driftwood.count).toBe(768);
    expect(S.RESOURCE_DEFS.berry_bush.count).toBe(960);
    expect(S.RESOURCE_DEFS.iron_rock.count).toBe(384);
    expect(S.RESOURCE_DEFS.herb.count).toBe(640);
    expect(S.ISLET_RESOURCE_COUNTS).toEqual({
      tree: 1152,
      driftwood: 320,
      stone: 512,
      berry_bush: 384,
      iron_rock: 256,
      herb: 384,
    });
    expect(S.RABBIT_COUNT).toBe(640);
    expect(S.BOAR_COUNT).toBe(384);
    expect(S.ISLET_RABBIT_COUNT).toBe(256);
    expect(S.ISLET_BOAR_COUNT).toBe(128);
    expect(S.WOLF_SPAWN_COUNT).toBe(16);
    expect(S.RABBIT_CAP_DEFAULT).toBe(1152);
    expect(S.BOAR_CAP_DEFAULT).toBe(640);
    expect(S.SURVIVAL_MAP.width).toBe(512);
    expect(S.SURVIVAL_MAP.tiles).toHaveLength(512 * 512);
    expect(S.ISLET_MAP.width).toBe(256);
    expect(S.ISLET_MAP.tiles).toHaveLength(256 * 256);
    expectPortalsAndTraderSafe(S);

    const payload = S.buildMapPayload(S.DEFAULT_SPACE);
    expect(payload.tiles).toHaveLength(512 * 512);
    expect(payload.floodable.length).toBeGreaterThan(0);
    // Fresh arrays per call (cache must not leak mutable references).
    payload.floodable.push(-1);
    expect(S.buildMapPayload(S.DEFAULT_SPACE).floodable).not.toContain(-1);

    const [{ WorldServer }, { silentLogger }] = await Promise.all([
      import("../../src/server/world-server.js"),
      import("../../src/core/logger.js"),
    ]);
    const server = new WorldServer({
      game: S.survivalGame,
      worldId: "world-scale-8",
      tickRate: 20,
      viewRadius: 24,
      logger: silentLogger(),
    });
    const world = server.world;
    expect(world.entityCount()).toBeGreaterThanOrEqual(10000);
    expect(world.entityCount()).toBeLessThan(11000);
    expect(countInSpace(world, "tree", S.DEFAULT_SPACE)).toBe(S.RESOURCE_DEFS.tree.count);
    expect(countInSpace(world, "tree", S.ISLET_SPACE)).toBe(S.ISLET_RESOURCE_COUNTS.tree);
    expect(countInSpace(world, "rabbit", S.DEFAULT_SPACE)).toBe(S.RABBIT_COUNT);
    expect(countInSpace(world, "boar", S.ISLET_SPACE)).toBe(S.ISLET_BOAR_COUNT);
    for (let i = 0; i < 3; i += 1) server.step();
    expect(server.tick).toBe(3);
    expect(world.entityCount()).toBeGreaterThanOrEqual(10000);
  });

  it("supports the lower scale bound 0.5 with safe portals, trader and scaled counts", async () => {
    const S = await loadSurvival({ SURVIVAL_WORLD_SCALE: "0.5" });
    expect(S.WORLD_SCALE).toBe(0.5);
    expect(S.MAP_WIDTH).toBe(32);
    expect(S.MAP_HEIGHT).toBe(32);
    expect(S.ISLET_WIDTH).toBe(16);
    expect(S.ISLET_HEIGHT).toBe(16);
    expect(S.DEFAULT_AREA_SCALE).toBe(0.25);
    expect(S.ISLET_AREA_SCALE).toBe(0.25);
    expect(S.RESOURCE_DEFS.tree.count).toBe(9);
    expect(S.RESOURCE_DEFS.stone.count).toBe(3);
    expect(S.RESOURCE_DEFS.driftwood.count).toBe(3);
    expect(S.RESOURCE_DEFS.berry_bush.count).toBe(4);
    expect(S.RESOURCE_DEFS.iron_rock.count).toBe(2);
    expect(S.RESOURCE_DEFS.herb.count).toBe(3);
    expect(S.ISLET_RESOURCE_COUNTS).toEqual({
      tree: 5,
      driftwood: 1,
      stone: 2,
      berry_bush: 2,
      iron_rock: 1,
      herb: 2,
    });
    expect(S.WOLF_SPAWN_COUNT).toBe(2);
    expect(S.BOAR_MIN_DISTANCE_FROM_SPAWN).toBe(12);
    expectMapLayout(S, S.SURVIVAL_MAP, 32, 32, {
      water: 200,
      sand: 60,
      grass: 50,
      forest: 100,
      rock: 30,
    });
    expectMapLayout(S, S.ISLET_MAP, 16, 16, {
      water: 60,
      sand: 15,
      grass: 30,
      forest: 10,
      rock: 4,
    });
    expectPortalsAndTraderSafe(S);
  });
});
