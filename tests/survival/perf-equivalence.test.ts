import { describe, expect, it } from "vitest";
import { World } from "../../src/core/world.js";
import {
  buildTargetCandidateIndex,
  collectWallsBySpace,
  Dead,
  Health,
  isTideFloodableTile,
  moveWithCollision,
  moveWithEntityCollision,
  mulberry32,
  nearestLivingTarget,
  nearestLivingTargetFromIndex,
  planAnimalSpawns,
  PLAYER_RADIUS,
  PlayerInfo,
  resolveSpaceMap,
  spawnCenter,
  TILE_FOREST,
  TILE_GRASS,
  TILE_WATER,
  tileKey,
  type IslandMap,
  type Vec2,
} from "../../games/survival/index.js";

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i] as T;
    items[i] = items[j] as T;
    items[j] = tmp;
  }
}

function referencePlanAnimalSpawns(
  map: IslandMap,
  count: number,
  options: {
    seed: number;
    biomes?: readonly number[];
    minDistanceFromSpawn?: number;
    playerPositions?: ReadonlyArray<Vec2>;
    minPlayerDistance?: number;
    excludeTiles?: ReadonlySet<string>;
    entityPositions?: ReadonlyArray<Vec2>;
    minEntityDistance?: number;
  },
): Vec2[] {
  const rng = mulberry32(options.seed >>> 0);
  const center = spawnCenter(map);
  const biomes = options.biomes ?? [TILE_GRASS, TILE_FOREST];
  const minSpawn = options.minDistanceFromSpawn ?? 0;
  const minPlayer = options.minPlayerDistance ?? 0;
  const players = options.playerPositions ?? [];
  const excluded = options.excludeTiles;
  const entities = options.entityPositions ?? [];
  const minEntity = options.minEntityDistance ?? 0;
  const candidates: Vec2[] = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = map.tiles[ty * map.width + tx]!;
      if (!biomes.includes(tile)) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      if (excluded?.has(tileKey(tx, ty))) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (Math.hypot(x - center.x, y - center.y) < minSpawn) continue;
      let farFromPlayers = true;
      for (const player of players) {
        if (Math.hypot(x - player.x, y - player.y) < minPlayer) {
          farFromPlayers = false;
          break;
        }
      }
      if (!farFromPlayers) continue;
      if (minEntity > 0) {
        let farFromEntities = true;
        for (const entity of entities) {
          if (Math.hypot(x - entity.x, y - entity.y) < minEntity) {
            farFromEntities = false;
            break;
          }
        }
        if (!farFromEntities) continue;
      }
      candidates.push({ x, y });
    }
  }
  shuffleInPlace(candidates, rng);
  return candidates.slice(0, Math.max(0, count));
}

describe("performance optimizations preserve behavior", () => {
  it("indexed AI target selection matches the full-scan helper", () => {
    const world = new World();
    const addPlayer = (
      x: number,
      y: number,
      space: string,
      current: number,
      dead = false,
    ): number =>
      world.createEntity("player", {
        transform: { x, y, space },
        components: [
          [PlayerInfo, { name: "p" }],
          [Health, { current, max: 100 }],
          ...(dead ? ([[Dead, { respawnAtTick: 999 }]] as const) : []),
        ],
      });
    const addEnemy = (
      kind: string,
      x: number,
      y: number,
      space: string,
      current: number,
    ): number =>
      world.createEntity(kind, {
        transform: { x, y, space },
        components: [[Health, { current, max: current }]],
      });

    const p1 = addPlayer(5, 5, "default", 100);
    addPlayer(5, 5, "default", 100, true);
    addPlayer(5, 5, "islet", 100);
    const rabbit = addEnemy("rabbit", 5, 5, "default", 10);
    addEnemy("boar", 5, 5, "default", 40);
    const wolf = addEnemy("wolf", 5, 5, "default", 30);
    const p4 = addPlayer(4, 5, "default", 100);

    const index = buildTargetCandidateIndex(world);
    const expectMatch = (
      space: string,
      x: number,
      y: number,
      maxDistance: number,
      kinds: readonly string[],
      excludeEid?: number,
    ): void => {
      expect(
        nearestLivingTargetFromIndex(
          index,
          world,
          space,
          x,
          y,
          maxDistance,
          kinds,
          excludeEid,
        ),
      ).toEqual(nearestLivingTarget(world, space, x, y, maxDistance, kinds, excludeEid));
    };

    // Distance ties break by ascending entity id; dead players are skipped.
    expect(nearestLivingTarget(world, "default", 5, 5, 6, ["player"])?.eid).toBe(p1);
    expect(nearestLivingTarget(world, "default", 5, 5, 6, ["rabbit", "boar"])?.eid).toBe(rabbit);
    expectMatch("default", 5, 5, 6, ["player"]);
    expectMatch("default", 5, 5, 6, ["rabbit", "boar"]);
    expectMatch("default", 5, 5, 6, ["player", "wolf"]);
    expectMatch("default", 5, 5, 6, ["player"], p1);
    expectMatch("default", 5, 5, 6, ["wolf"], wolf);
    expectMatch("islet", 5, 5, 6, ["player"]);
    expectMatch("default", 5, 5, 0.5, ["player"]);
    expectMatch("default", 5, 5, 6, ["wolf"]);

    // Mid-tick state changes (death, damage, movement, destruction) are read
    // live even though candidate ids come from the per-tick index.
    world.setComponent(wolf, Health, { current: 0, max: 30 });
    world.updateTransform(wolf, { x: 3, y: 5 });
    world.destroyEntity(rabbit);
    expectMatch("default", 5, 5, 6, ["wolf"]);
    expectMatch("default", 5, 5, 6, ["rabbit", "boar"]);
    expectMatch("default", 5, 5, 6, ["player"]);
    expectMatch("default", 4, 5, 6, ["player"]);
    expect(p4).toBeGreaterThan(0);
  });

  it("precomputed wall colliders match the fallback collision path", () => {
    const world = new World();
    const mover = world.createEntity("player", {
      transform: { x: 10.5, y: 10.5, space: "default" },
    });
    world.createEntity("wall", { transform: { x: 10.5, y: 10.5, space: "default" } });
    world.createEntity("wall", { transform: { x: 12.5, y: 10.5, space: "default" } });
    world.createEntity("wall", { transform: { x: 10.5, y: 10.5, space: "islet" } });
    const wallsBySpace = collectWallsBySpace(world);
    const cases: Array<[string, number, number, number, number, number]> = [
      ["default", 10.0, 10.5, 0.225, 0, 0],
      ["default", 10.5, 10.5, 0.225, 0.1, 0],
      ["default", 11.0, 10.5, 0.5, 0.5, 0],
      ["default", 12.0, 10.5, -0.5, 0, 150],
      ["default", 32.5, 32.5, 0.225, 0.225, 0],
      ["default", 32.5, 32.5, 0.225, 0, 150],
      ["islet", 10.0, 10.5, 0.225, 0, 0],
      ["other", 10.0, 10.5, 0.225, 0, 0],
    ];
    for (const [space, x, y, dx, dy, tick] of cases) {
      const map = resolveSpaceMap(space);
      const fallback = moveWithEntityCollision(
        world,
        mover,
        space,
        map,
        x,
        y,
        dx,
        dy,
        PLAYER_RADIUS,
        tick,
      );
      const precomputed = moveWithEntityCollision(
        world,
        mover,
        space,
        map,
        x,
        y,
        dx,
        dy,
        PLAYER_RADIUS,
        tick,
        wallsBySpace.get(space) ?? [],
      );
      expect(precomputed).toEqual(fallback);
      if ((wallsBySpace.get(space) ?? []).length === 0) {
        expect(precomputed).toEqual(
          moveWithCollision(map, x, y, dx, dy, PLAYER_RADIUS, tick),
        );
      }
    }
  });

  it("spatial-grid animal planner matches brute-force candidate ordering", () => {
    const width = 12;
    const height = 12;
    const tiles: IslandMap["tiles"] = [];
    for (let ty = 0; ty < height; ty += 1) {
      for (let tx = 0; tx < width; tx += 1) {
        if (tx === 0 || ty === 0 || tx === width - 1 || ty === height - 1) {
          tiles.push(tx === 0 ? TILE_WATER : tx === 6 && ty === 3 ? TILE_WATER : TILE_GRASS);
        } else if (tx >= 8 && ty >= 8) {
          tiles.push(TILE_FOREST);
        } else {
          tiles.push(TILE_GRASS);
        }
      }
    }
    const map: IslandMap = { width, height, tiles };
    const options = {
      seed: 98765,
      biomes: [TILE_GRASS, TILE_FOREST] as const,
      minDistanceFromSpawn: 0.5,
      playerPositions: [
        { x: 1.5, y: 1.5 },
        { x: 9.5, y: 2.5 },
      ],
      minPlayerDistance: 2.2,
      excludeTiles: new Set(["2,10", "10,10"]),
      entityPositions: [
        { x: 2.5, y: 2.5 },
        { x: 3.2, y: 2.5 },
        { x: 5.9, y: 5.1 },
        { x: 7.5, y: 7.5 },
        { x: 0.1, y: 9.9 },
      ],
      minEntityDistance: 1.3,
    };
    expect(planAnimalSpawns(map, 20, options)).toEqual(
      referencePlanAnimalSpawns(map, 20, options),
    );
  });
});
