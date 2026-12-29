import { describe, expect, it } from "vitest";
import {
  BUILDING_SPECS,
  DEFAULT_DOMESTIC_COUNT,
  DEFAULT_RESIDENT_COUNT,
  DEFAULT_TOWN_SEED,
  DEFAULT_WILDLIFE_COUNT,
  FIRST_NAMES,
  HOME_COUNT,
  LAST_NAMES,
  POI_SPECS,
  RESIDENT_ROLES,
  ROLE_TEMPLATE,
  SPECIES_DEFS,
  TILE_BRIDGE,
  TILE_BUILDING,
  TILE_DOOR,
  TILE_FARMLAND,
  TILE_FOREST,
  TILE_GRASS,
  TILE_PLAZA,
  TILE_ROAD,
  TILE_SAND,
  TILE_WATER,
  TILE_LEGEND,
  POND_CENTER,
  TOWN_DEFAULT_VIEW_RADIUS,
  TOWN_MAP_HEIGHT,
  TOWN_MAP_WIDTH,
  TOWN_PLACE_IDS,
  TOWN_SPAWN,
  allocateSpeciesCounts,
  buildTownMapPayload,
  createTownSim,
  generateTownMap,
  isWalkableTile,
  isWalkableTileCode,
  parseTownGameEnv,
  planAnimals,
  planResidents,
  type AnimalSpecies,
  type ResidentRole,
  type TownMap,
} from "../../games/town/index.js";

const seed = DEFAULT_TOWN_SEED;

function setup(map: TownMap = generateTownMap(seed)) {
  const sim = createTownSim(seed, map, {
    residents: DEFAULT_RESIDENT_COUNT,
    wildlife: DEFAULT_WILDLIFE_COUNT,
    domestic: DEFAULT_DOMESTIC_COUNT,
  });
  const residents = planResidents(sim, DEFAULT_RESIDENT_COUNT);
  const animals = planAnimals(sim, residents);
  return { map, sim, residents, animals };
}

describe("town map generation", () => {
  it("is deterministic per seed and varies terrain with the seed", () => {
    const a = generateTownMap(seed);
    const b = generateTownMap(seed);
    expect(a.tiles).toEqual(b.tiles);
    expect(a.width).toBe(TOWN_MAP_WIDTH);
    expect(a.height).toBe(TOWN_MAP_HEIGHT);
    expect(a.width).toBe(128);
    expect(a.height).toBe(128);
    expect(a.tiles).toHaveLength(16384);
    // Default AOI radius covers the whole square map from any point.
    expect(TOWN_DEFAULT_VIEW_RADIUS).toBeGreaterThanOrEqual(
      Math.hypot(TOWN_MAP_WIDTH - 1, TOWN_MAP_HEIGHT - 1),
    );
    expect(a.buildings).toEqual(b.buildings);
    expect(a.pois).toEqual(b.pois);

    const c = generateTownMap(seed + 12345);
    expect(c.tiles).not.toEqual(a.tiles);
    expect(c.buildings.map((x) => x.id)).toEqual(a.buildings.map((x) => x.id));
  });

  it("contains water/river, pond, forest, grass, roads, plaza, farm, pasture, sand, bridge and buildings", () => {
    const { map } = setup();
    const counts = new Map<number, number>();
    for (const t of map.tiles) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const code of [
      TILE_WATER,
      TILE_GRASS,
      TILE_ROAD,
      TILE_PLAZA,
      TILE_FOREST,
      TILE_FARMLAND,
      TILE_BRIDGE,
      TILE_BUILDING,
      TILE_DOOR,
      TILE_SAND,
    ]) {
      expect(counts.get(code) ?? 0, `tile code ${code}`).toBeGreaterThan(0);
    }
    // Tile code 6 (pasture) exists.
    expect(counts.get(6) ?? 0).toBeGreaterThan(100);

    // River is at x=67..70, bridge crossing at y=38..39.
    for (let y = 0; y < map.height; y += 1) {
      for (let x = map.river.x0; x <= map.river.x1; x += 1) {
        const code = map.tiles[y * map.width + x]!;
        if (y === map.bridge.y0 || y === map.bridge.y1) {
          expect(code).toBe(TILE_BRIDGE);
        } else {
          expect(code).toBe(TILE_WATER);
        }
      }
    }
    // Bridge tiles are walkable, water is not.
    expect(isWalkableTileCode(TILE_BRIDGE)).toBe(true);
    expect(isWalkableTileCode(TILE_WATER)).toBe(false);
    expect(isWalkableTileCode(TILE_BUILDING)).toBe(false);
    expect(isWalkableTileCode(TILE_DOOR)).toBe(true);
    // Pond water exists west of the center.
    const pondCenterIndex = POND_CENTER.y * map.width + POND_CENTER.x;
    expect(map.tiles[pondCenterIndex]).toBe(TILE_WATER);

    expect(Object.keys(TILE_LEGEND).sort()).toEqual(
      ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"].sort(),
    );
    expect(TOWN_SPAWN).toEqual({ x: 64, y: 64 });
    expect(isWalkableTile(map, TOWN_SPAWN.x, TOWN_SPAWN.y)).toBe(true);
  });

  it("has 33 non-overlapping buildings with walkable door tiles on their footprint", () => {
    const { map } = setup();
    expect(map.buildings).toHaveLength(33);
    expect(map.buildings.filter((b) => b.type === "home")).toHaveLength(HOME_COUNT);
    expect(map.pois).toHaveLength(POI_SPECS.length);
    expect(TOWN_PLACE_IDS.size).toBe(map.places.length);
    expect(BUILDING_SPECS).toHaveLength(33);

    const owner = new Map<number, string>();
    for (const b of map.buildings) {
      let doors = 0;
      for (let y = b.y; y < b.y + b.h; y += 1) {
        for (let x = b.x; x < b.x + b.w; x += 1) {
          const idx = y * map.width + x;
          expect(owner.has(idx), `overlap at ${x},${y} between ${owner.get(idx)} and ${b.id}`).toBe(false);
          owner.set(idx, b.id);
          const code = map.tiles[idx]!;
          if (code === TILE_DOOR) {
            doors += 1;
            expect(x).toBe(b.door.x);
            expect(y).toBe(b.door.y);
          } else {
            expect(code).toBe(TILE_BUILDING);
          }
        }
      }
      expect(doors, `${b.id} has one door`).toBe(1);
      // Door is on the footprint perimeter.
      const onPerimeter =
        b.door.x === b.x ||
        b.door.x === b.x + b.w - 1 ||
        b.door.y === b.y ||
        b.door.y === b.y + b.h - 1;
      expect(onPerimeter, `${b.id} door on perimeter`).toBe(true);
      expect(isWalkableTile(map, b.door.x, b.door.y)).toBe(true);
      // At least one orthogonal neighbor outside the footprint is walkable.
      const neighbors: Array<[number, number]> = [
        [b.door.x + 1, b.door.y],
        [b.door.x - 1, b.door.y],
        [b.door.x, b.door.y + 1],
        [b.door.x, b.door.y - 1],
      ];
      const hasExit = neighbors.some(
        ([nx, ny]) =>
          !(nx >= b.x && nx < b.x + b.w && ny >= b.y && ny < b.y + b.h) &&
          isWalkableTile(map, nx, ny),
      );
      expect(hasExit, `${b.id} door has an exit`).toBe(true);
    }
    // Every POI is on a walkable tile.
    for (const poi of map.pois) {
      expect(isWalkableTile(map, poi.x, poi.y), `poi ${poi.id}`).toBe(true);
    }
  });

  it("pathfinding reaches every place door from the plaza spawn", () => {
    const { map, sim } = setup();
    const start = TOWN_SPAWN.y * map.width + TOWN_SPAWN.x;
    for (const place of map.places) {
      const target = place.door.y * map.width + place.door.x;
      const path = sim.pathfinder.findPath(start, target);
      expect(path, `path to ${place.id}`).not.toBeNull();
      expect(path!.length === 0 || path![path!.length - 1] === target).toBe(true);
      const tiles = [start, ...(path ?? [])];
      for (const tile of tiles) {
        const tx = tile % map.width;
        const ty = Math.floor(tile / map.width);
        expect(isWalkableTile(map, tx, ty), `walkable tile on path to ${place.id}`).toBe(true);
      }
    }
  });

  it("pathfinding avoids water/buildings, prefers roads and crosses the bridge", () => {
    const { map, sim } = setup();
    // Water and building tiles are unreachable goals.
    const waterTile = 10 * map.width + map.river.x0;
    const building = map.buildings[0]!;
    let buildingTile = -1;
    for (let y = building.y; y < building.y + building.h && buildingTile < 0; y += 1) {
      for (let x = building.x; x < building.x + building.w; x += 1) {
        if (map.tiles[y * map.width + x] === TILE_BUILDING) {
          buildingTile = y * map.width + x;
          break;
        }
      }
    }
    expect(map.tiles[buildingTile]).toBe(TILE_BUILDING);
    expect(sim.pathfinder.findPath(TOWN_SPAWN.y * map.width + TOWN_SPAWN.x, waterTile)).toBeNull();
    expect(sim.pathfinder.findPath(TOWN_SPAWN.y * map.width + TOWN_SPAWN.x, buildingTile)).toBeNull();
    expect(sim.pathfinder.findPath(waterTile, waterTile)).toBeNull();
    const start = TOWN_SPAWN.y * map.width + TOWN_SPAWN.x;
    expect(sim.pathfinder.findPath(start, start)).toEqual([]);

    // West (home-01 door) to east bank woods crosses the bridge (tile code 10).
    const home01 = map.buildings.find((b) => b.id === "home-01")!;
    const woods = map.pois.find((p) => p.id === "woods")!;
    const path = sim.pathfinder.findPath(
      home01.door.y * map.width + home01.door.x,
      woods.door.y * map.width + woods.door.x,
    )!;
    expect(path).not.toBeNull();
    const bridgeCount = path.filter((t) => map.tiles[t] === TILE_BRIDGE).length;
    expect(bridgeCount).toBeGreaterThanOrEqual(4);
    // Bridges only exist at the authored bridge rows.
    for (const tile of path) {
      const code = map.tiles[tile]!;
      if (code === TILE_BRIDGE) {
        const ty = Math.floor(tile / map.width);
        expect(ty === map.bridge.y0 || ty === map.bridge.y1).toBe(true);
      }
      expect(isWalkableTileCode(code)).toBe(true);
    }

    // Road preference: home-01 yard to shop is shorter in weighted cost on roads;
    // the chosen path should spend a good share of steps on road/plaza/bridge.
    const shop = map.buildings.find((b) => b.id === "shop")!;
    const roadPath = sim.pathfinder.findPath(
      home01.door.y * map.width + home01.door.x,
      shop.door.y * map.width + shop.door.x,
    )!;
    const roadish = roadPath.filter((t) => {
      const code = map.tiles[t]!;
      return code === TILE_ROAD || code === TILE_PLAZA || code === TILE_BRIDGE;
    }).length;
    expect(roadish).toBeGreaterThan(15);
  });

  it("builds a compact map payload with tiles, legend, buildings, POIs and places", () => {
    const { map } = setup();
    const payload = buildTownMapPayload(map) as Record<string, any>;
    expect(payload.game).toBe("town");
    expect(payload.width).toBe(128);
    expect(payload.height).toBe(128);
    expect(payload.tiles).toHaveLength(16384);
    expect(payload.tiles).not.toBe(map.tiles); // fresh copy
    expect(payload.legend["2"]).toEqual({ name: "road", walkable: true, cost: 0.6 });
    expect(payload.legend["0"].walkable).toBe(false);
    expect(payload.buildings).toHaveLength(33);
    expect(payload.pois).toHaveLength(POI_SPECS.length);
    expect(payload.pois).toHaveLength(13);
    for (const poiId of ["north-meadow", "south-grove", "fishery"]) {
      expect(payload.pois.some((p: { id: string }) => p.id === poiId)).toBe(true);
    }
    expect(payload.buildings[0]).toHaveProperty("door");
    expect(payload.places).toHaveLength(map.places.length);
    expect(payload.places).toHaveLength(46);
    expect(payload.spawn).toEqual({ x: 64, y: 64 });
    const payloadBytes = JSON.stringify(payload).length;
    expect(payloadBytes).toBeLessThan(60000);
  });
});

describe("town environment configuration", () => {
  it("parses defaults and overrides, rejects invalid values", () => {
    expect(parseTownGameEnv({})).toEqual({
      seed: DEFAULT_TOWN_SEED,
      residentCount: 50,
      wildlifeCount: 100,
      domesticCount: 60,
    });
    expect(
      parseTownGameEnv({
        TOWN_SEED: "42",
        TOWN_RESIDENT_COUNT: "12",
        TOWN_WILDLIFE_COUNT: "0",
        TOWN_DOMESTIC_COUNT: "0",
      }),
    ).toEqual({ seed: 42, residentCount: 12, wildlifeCount: 0, domesticCount: 0 });
    expect(() => parseTownGameEnv({ TOWN_SEED: "-1" })).toThrow(/Invalid TOWN_SEED/);
    expect(() => parseTownGameEnv({ TOWN_SEED: "1.5" })).toThrow(/Invalid TOWN_SEED/);
    expect(() => parseTownGameEnv({ TOWN_RESIDENT_COUNT: "0" })).toThrow(/Invalid TOWN_RESIDENT_COUNT/);
    expect(() => parseTownGameEnv({ TOWN_RESIDENT_COUNT: "201" })).toThrow(/Invalid TOWN_RESIDENT_COUNT/);
    expect(() => parseTownGameEnv({ TOWN_RESIDENT_COUNT: "abc" })).toThrow(/Invalid TOWN_RESIDENT_COUNT/);
    expect(() => parseTownGameEnv({ TOWN_WILDLIFE_COUNT: "-1" })).toThrow(/Invalid TOWN_WILDLIFE_COUNT/);
    expect(() => parseTownGameEnv({ TOWN_DOMESTIC_COUNT: "301" })).toThrow(/Invalid TOWN_DOMESTIC_COUNT/);
  });
});

describe("town resident & animal planning", () => {
  it("plans 50 distinct named residents with consistent roles, homes and workplaces", () => {
    const { map, sim, residents } = setup();
    expect(residents).toHaveLength(50);
    const ids = new Set(residents.map((r) => r.info.id));
    const names = new Set(residents.map((r) => r.info.name));
    expect(ids.size).toBe(50);
    expect(names.size).toBe(50);
    expect(FIRST_NAMES.length * LAST_NAMES.length).toBeGreaterThanOrEqual(200);

    const roleCounts: Record<string, number> = {};
    const roleExpected: Record<string, number> = {};
    for (const role of ROLE_TEMPLATE) roleExpected[role] = (roleExpected[role] ?? 0) + 1;
    const homes = map.buildings.filter((b) => b.type === "home");

    for (const plan of residents) {
      const info = plan.info;
      expect(info.id).toMatch(/^r\d{2,}$/);
      expect(RESIDENT_ROLES).toContain(info.role);
      roleCounts[info.role] = (roleCounts[info.role] ?? 0) + 1;
      const home = homes.find((h) => h.id === info.homeId);
      expect(home, `home exists for ${info.id}`).toBeDefined();
      expect(plan.homeTile).toBe(home!.door.y * map.width + home!.door.x);
      expect(info.household).toBeGreaterThanOrEqual(1);
      expect(info.household).toBeLessThanOrEqual(HOME_COUNT);
      if (info.workplaceId !== null) {
        expect(TOWN_PLACE_IDS.has(info.workplaceId), `workplace ${info.workplaceId}`).toBe(true);
      }
      if (["child", "retiree"].includes(info.role)) {
        expect(info.workplaceId).toBeNull();
      } else {
        expect(info.workplaceId).not.toBeNull();
      }
      if (info.role === "child") expect(info.ageGroup).toBe("child");
      else if (info.role === "student") expect(info.ageGroup).toBe("teen");
      else if (info.role === "retiree") expect(info.ageGroup).toBe("elder");
      else expect(info.ageGroup).toBe("adult");
      expect(sim.places.has(info.homeId)).toBe(true);
      expect(isWalkableTile(map, plan.homeTile % map.width, Math.floor(plan.homeTile / map.width))).toBe(true);
    }
    expect(roleCounts).toEqual(roleExpected);
    expect(roleCounts.farmer).toBe(8);
    expect(roleCounts.student).toBe(6);
    expect(roleCounts.child).toBe(5);
    expect(roleCounts.retiree).toBe(6);

    // Household distribution for 50 residents: 14 homes with 3, 4 homes with 2.
    const homeSizes = new Map<string, number>();
    for (const r of residents) {
      homeSizes.set(r.info.homeId, (homeSizes.get(r.info.homeId) ?? 0) + 1);
    }
    expect(homeSizes.size).toBe(HOME_COUNT);
    const sizes = [...homeSizes.values()].sort((a, b) => a - b);
    expect(sizes.filter((s) => s === 2)).toHaveLength(4);
    expect(sizes.filter((s) => s === 3)).toHaveLength(14);

    // Deterministic planning.
    const again = planResidents(sim, 50);
    expect(again.map((r) => r.info)).toEqual(residents.map((r) => r.info));

    // Configurable counts.
    const one = planResidents(sim, 1);
    expect(one).toHaveLength(1);
    const twelve = planResidents(sim, 12);
    expect(twelve).toHaveLength(12);
    expect(new Set(twelve.map((r) => r.info.role)).size).toBeGreaterThanOrEqual(8);
    const max = planResidents(sim, 200);
    expect(max).toHaveLength(200);
    expect(new Set(max.map((r) => r.info.name)).size).toBe(200);
  });

  it("meets the default wildlife/domestic species mix and deterministic spawn constraints", () => {
    const { map, sim, residents, animals } = setup();
    const counts: Record<string, number> = {};
    for (const a of animals) counts[a.species] = (counts[a.species] ?? 0) + 1;
    expect(animals).toHaveLength(160);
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
    expect(animals.filter((a) => a.info.wild)).toHaveLength(100);
    expect(animals.filter((a) => !a.info.wild)).toHaveLength(60);

    for (const a of animals) {
      const tx = a.tile % map.width;
      const ty = Math.floor(a.tile / map.width);
      expect(isWalkableTile(map, tx, ty), `walkable spawn for ${a.species}`).toBe(true);
      expect(a.info.wild).toBe(SPECIES_DEFS[a.species].wild);
      expect(a.behavior).toBeTruthy();
      if (a.species === "dog") {
        expect(a.info.ownerResidentId).not.toBeNull();
        const owner = residents.find((r) => r.info.id === a.info.ownerResidentId)!;
        expect(owner).toBeDefined();
        expect(a.info.homeId).toBe(owner.info.homeId);
        expect(a.tile).toBe(owner.homeTile);
      } else {
        expect(a.info.ownerResidentId).toBeNull();
      }
      if (a.species === "chicken") expect(a.info.homeId).toBe("farmyard");
      if (a.species === "horse") expect(a.info.homeId).toBe("stable");
      if (a.species === "cow" || a.species === "sheep") expect(a.info.homeId).toBe("pasture");
      if (a.species === "deer" || a.species === "wolf") {
        expect(tx).toBeGreaterThanOrEqual(73);
      }
    }
    // Animal roster is deterministic.
    const again = planAnimals(sim, residents);
    expect(again.map((a) => [a.species, a.tile, a.info.homeId, a.info.ownerResidentId])).toEqual(
      animals.map((a) => [a.species, a.tile, a.info.homeId, a.info.ownerResidentId]),
    );

    // Configurable counts + allocation helper.
    const smallSim = createTownSim(seed, map, { residents: 4, wildlife: 10, domestic: 8 });
    const smallResidents = planResidents(smallSim, 4);
    const smallAnimals = planAnimals(smallSim, smallResidents);
    expect(smallAnimals.filter((a) => a.info.wild)).toHaveLength(10);
    expect(smallAnimals.filter((a) => !a.info.wild)).toHaveLength(8);
    const zeroSim = createTownSim(seed, map, { residents: 1, wildlife: 0, domestic: 0 });
    expect(planAnimals(zeroSim, planResidents(zeroSim, 1))).toHaveLength(0);

    const wild = allocateSpeciesCounts(10, ["deer", "rabbit", "fox", "wolf", "bird"]);
    expect(Object.values(wild).reduce((s, v) => s + v, 0)).toBe(10);
    expect(wild).toEqual({ deer: 2, rabbit: 3, fox: 1, wolf: 1, bird: 3 });
    const domestic = allocateSpeciesCounts(60, ["dog", "cat", "cow", "sheep", "chicken", "horse"]);
    expect(domestic).toEqual({ dog: 10, cat: 14, cow: 8, sheep: 12, chicken: 12, horse: 4 });
    expect(Object.keys(domestic)).toHaveLength(6);
    const speciesSet: AnimalSpecies[] = Object.keys(SPECIES_DEFS) as AnimalSpecies[];
    expect(speciesSet).toHaveLength(11);
    const roles: ResidentRole[] = [...RESIDENT_ROLES];
    expect(roles).toHaveLength(17);
  });
});
