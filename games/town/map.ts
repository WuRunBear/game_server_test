/**
 * Deterministic town map: tiles, buildings, POIs, zones and map payload.
 *
 * The layout is an authored 128x128 town plan (roads, plaza, river, pond,
 * farm, pasture, neighborhoods, east-bank woods/meadows, three extra POIs)
 * with seed-driven terrain variation (forest scatter). Pure functions only:
 * same seed -> identical map.
 */
import { HOME_NAMES } from "./content.js";
import { hash32 } from "./random.js";

export const TOWN_MAP_WIDTH = 128;
export const TOWN_MAP_HEIGHT = 128;
export const TOWN_SPACE = "default";

export const TILE_WATER = 0;
export const TILE_GRASS = 1;
export const TILE_ROAD = 2;
export const TILE_PLAZA = 3;
export const TILE_FOREST = 4;
export const TILE_FARMLAND = 5;
export const TILE_PASTURE = 6;
export const TILE_BUILDING = 7;
export const TILE_DOOR = 8;
export const TILE_SAND = 9;
export const TILE_BRIDGE = 10;

export type TownTile =
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10;

export interface TileLegendEntry {
  name: string;
  walkable: boolean;
  /** Pathfinding cost multiplier (1 = normal, < 1 preferred roads). */
  cost: number;
}

export const TILE_LEGEND: Readonly<Record<string, TileLegendEntry>> = Object.freeze({
  "0": { name: "water", walkable: false, cost: 0 },
  "1": { name: "grass", walkable: true, cost: 1 },
  "2": { name: "road", walkable: true, cost: 0.6 },
  "3": { name: "plaza", walkable: true, cost: 0.6 },
  "4": { name: "forest", walkable: true, cost: 1.5 },
  "5": { name: "farmland", walkable: true, cost: 1.1 },
  "6": { name: "pasture", walkable: true, cost: 0.95 },
  "7": { name: "building", walkable: false, cost: 0 },
  "8": { name: "door", walkable: true, cost: 0.9 },
  "9": { name: "sand", walkable: true, cost: 1.05 },
  "10": { name: "bridge", walkable: true, cost: 0.65 },
});

export const TILE_COST: readonly number[] = [
  0, // 0 water
  1, // 1 grass
  0.6, // 2 road
  0.6, // 3 plaza
  1.5, // 4 forest
  1.1, // 5 farmland
  0.95, // 6 pasture
  0, // 7 building
  0.9, // 8 door
  1.05, // 9 sand
  0.65, // 10 bridge
];

export const TILE_WALKABLE: readonly boolean[] = [
  false, // water
  true, // grass
  true, // road
  true, // plaza
  true, // forest
  true, // farmland
  true, // pasture
  false, // building
  true, // door
  true, // sand
  true, // bridge
];

export function isWalkableTileCode(code: number): boolean {
  return code >= 0 && code < TILE_WALKABLE.length && TILE_WALKABLE[code] === true;
}

export function isWalkableTile(map: TownMap, tx: number, ty: number): boolean {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return isWalkableTileCode(map.tiles[ty * map.width + tx] ?? TILE_BUILDING);
}

export function isBuildingTile(map: TownMap, tx: number, ty: number): boolean {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return map.tiles[ty * map.width + tx] === TILE_BUILDING;
}

export function tileIndexAt(x: number, y: number, width: number = TOWN_MAP_WIDTH): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  return ty * width + tx;
}

export function tileCenter(tile: number, width: number = TOWN_MAP_WIDTH): { x: number; y: number } {
  const tx = tile % width;
  const ty = Math.floor(tile / width);
  return { x: tx + 0.5, y: ty + 0.5 };
}

export interface BuildingDef {
  id: string;
  type: string;
  name: string;
  kind: "building";
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
}

export interface PoiDef {
  id: string;
  type: string;
  name: string;
  kind: "poi";
  x: number;
  y: number;
  door: { x: number; y: number };
}

export type PlaceDef = BuildingDef | PoiDef;

export interface TownZones {
  pastureTiles: number[];
  farmTiles: number[];
  eastWoodsTiles: number[];
  grassForestTiles: number[];
  yardTiles: number[];
  orchardTiles: number[];
  /** Walkable tiles on the east bank (x >= 112). */
  eastBankTiles: number[];
  /** Walkable grass/forest tiles of the northern meadow strip (y 4..7). */
  northMeadowTiles: number[];
  /** Walkable grass/forest tiles of the south-east grove (x 96..101, y 106..124). */
  southGroveTiles: number[];
  /** Spring/grass/forest/orchard tiles where foxes roam. */
  foxHabitatTiles: number[];
  /** All walkable tiles. */
  walkableTiles: number[];
}

export interface TownMap {
  width: number;
  height: number;
  seed: number;
  tiles: TownTile[];
  buildings: BuildingDef[];
  pois: PoiDef[];
  places: PlaceDef[];
  zones: TownZones;
  spawn: { x: number; y: number };
  river: { x0: number; x1: number };
  bridge: { x0: number; x1: number; y0: number; y1: number };
}

interface BuildingSpec {
  id: string;
  type: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
}

const PUBLIC_BUILDINGS: readonly BuildingSpec[] = [
  // North-east civic block (town hall / school / library)
  { id: "town-hall", type: "town_hall", name: "Town Hall", x: 68, y: 8, w: 12, h: 8, door: { x: 74, y: 15 } },
  { id: "school", type: "school", name: "Schoolhouse", x: 82, y: 8, w: 10, h: 8, door: { x: 87, y: 15 } },
  { id: "library", type: "library", name: "Town Library", x: 82, y: 19, w: 8, h: 6, door: { x: 86, y: 24 } },
  // West-central tavern block
  { id: "tavern", type: "tavern", name: "The Hearth Tavern", x: 6, y: 36, w: 10, h: 8, door: { x: 10, y: 43 } },
  // Mid-west workshops
  { id: "smithy", type: "smithy", name: "Smithy", x: 32, y: 35, w: 8, h: 6, door: { x: 36, y: 40 } },
  { id: "guard-post", type: "guard_post", name: "Guard Post", x: 41, y: 35, w: 6, h: 5, door: { x: 43, y: 39 } },
  { id: "carpentry", type: "carpentry", name: "Carpentry Workshop", x: 32, y: 45, w: 8, h: 7, door: { x: 36, y: 51 } },
  { id: "tailor", type: "tailor", name: "Tailor Shop", x: 41, y: 45, w: 6, h: 5, door: { x: 43, y: 49 } },
  // East of the plaza: market, shop, bakery
  { id: "market", type: "market", name: "Market Hall", x: 76, y: 36, w: 11, h: 8, door: { x: 81, y: 43 } },
  { id: "shop", type: "shop", name: "General Store", x: 80, y: 46, w: 10, h: 7, door: { x: 85, y: 52 } },
  { id: "bakery", type: "bakery", name: "Bakery", x: 76, y: 78, w: 9, h: 6, door: { x: 80, y: 83 } },
  // South-west clinic by the pond park
  { id: "clinic", type: "clinic", name: "Clinic", x: 8, y: 72, w: 9, h: 7, door: { x: 12, y: 78 } },
  // Southern farm strip above the lane
  { id: "farmhouse", type: "farmhouse", name: "Farmhouse", x: 10, y: 98, w: 8, h: 5, door: { x: 14, y: 102 } },
  { id: "barn", type: "barn", name: "Barn", x: 30, y: 98, w: 10, h: 5, door: { x: 35, y: 102 } },
  { id: "stable", type: "stable", name: "Stable", x: 52, y: 98, w: 9, h: 5, door: { x: 56, y: 102 } },
];

/** Home building specs; home-01 .. home-18 spread over four neighborhoods. */
const HOME_SPECS: readonly BuildingSpec[] = [
  // North-west residential corner
  { id: "home-01", type: "home", name: HOME_NAMES[0]!, x: 6, y: 8, w: 6, h: 5, door: { x: 8, y: 12 } },
  { id: "home-02", type: "home", name: HOME_NAMES[1]!, x: 14, y: 8, w: 6, h: 5, door: { x: 16, y: 12 } },
  { id: "home-03", type: "home", name: HOME_NAMES[2]!, x: 6, y: 17, w: 6, h: 5, door: { x: 8, y: 21 } },
  { id: "home-04", type: "home", name: HOME_NAMES[3]!, x: 14, y: 17, w: 6, h: 5, door: { x: 16, y: 21 } },
  { id: "home-05", type: "home", name: HOME_NAMES[4]!, x: 6, y: 24, w: 8, h: 4, door: { x: 10, y: 27 } },
  // North-centre-west residential row
  { id: "home-06", type: "home", name: HOME_NAMES[5]!, x: 32, y: 8, w: 6, h: 5, door: { x: 35, y: 12 } },
  { id: "home-07", type: "home", name: HOME_NAMES[6]!, x: 40, y: 8, w: 6, h: 5, door: { x: 43, y: 12 } },
  // North-centre residential block
  { id: "home-08", type: "home", name: HOME_NAMES[7]!, x: 50, y: 8, w: 6, h: 5, door: { x: 53, y: 12 } },
  { id: "home-09", type: "home", name: HOME_NAMES[8]!, x: 57, y: 8, w: 6, h: 5, door: { x: 60, y: 12 } },
  { id: "home-10", type: "home", name: HOME_NAMES[9]!, x: 51, y: 20, w: 8, h: 5, door: { x: 55, y: 24 } },
  // North-east residential rows beside the civic buildings
  { id: "home-11", type: "home", name: HOME_NAMES[10]!, x: 68, y: 20, w: 7, h: 5, door: { x: 71, y: 24 } },
  { id: "home-12", type: "home", name: HOME_NAMES[11]!, x: 68, y: 26, w: 7, h: 4, door: { x: 71, y: 29 } },
  { id: "home-13", type: "home", name: HOME_NAMES[12]!, x: 82, y: 26, w: 8, h: 4, door: { x: 85, y: 29 } },
  // West-central residential row around the tavern
  { id: "home-14", type: "home", name: HOME_NAMES[13]!, x: 18, y: 36, w: 7, h: 5, door: { x: 21, y: 40 } },
  { id: "home-15", type: "home", name: HOME_NAMES[14]!, x: 18, y: 45, w: 7, h: 5, door: { x: 21, y: 49 } },
  { id: "home-16", type: "home", name: HOME_NAMES[15]!, x: 6, y: 48, w: 8, h: 5, door: { x: 10, y: 52 } },
  { id: "home-17", type: "home", name: HOME_NAMES[16]!, x: 6, y: 55, w: 6, h: 5, door: { x: 9, y: 59 } },
  { id: "home-18", type: "home", name: HOME_NAMES[17]!, x: 16, y: 55, w: 7, h: 5, door: { x: 19, y: 59 } },
];

export const BUILDING_SPECS: readonly BuildingSpec[] = [...HOME_SPECS, ...PUBLIC_BUILDINGS];

interface PoiSpec {
  id: string;
  type: string;
  name: string;
  x: number;
  y: number;
}

export const POI_SPECS: readonly PoiSpec[] = [
  { id: "plaza", type: "plaza", name: "Town Plaza", x: 66, y: 58 },
  { id: "well", type: "well", name: "Town Well", x: 59, y: 60 },
  { id: "pond", type: "pond", name: "Town Pond", x: 46, y: 74 },
  { id: "riverbank", type: "riverbank", name: "Riverbank", x: 102, y: 72 },
  { id: "farm-field", type: "farm_field", name: "Farm Fields", x: 27, y: 115 },
  { id: "pasture", type: "pasture", name: "Pasture", x: 70, y: 115 },
  { id: "farmyard", type: "yard", name: "Farmyard", x: 24, y: 101 },
  { id: "orchard", type: "orchard", name: "Orchard", x: 80, y: 101 },
  { id: "woods", type: "woods", name: "East Woods", x: 120, y: 34 },
  { id: "east-meadow", type: "meadow", name: "East Meadow", x: 120, y: 98 },
  { id: "north-meadow", type: "meadow", name: "North Meadow", x: 36, y: 5 },
  { id: "south-grove", type: "grove", name: "South Grove", x: 98, y: 115 },
  { id: "fishery", type: "fishery", name: "Riverside Fishery", x: 110, y: 80 },
];

const ALL_PLACE_IDS: string[] = [
  ...BUILDING_SPECS.map((b) => b.id),
  ...POI_SPECS.map((p) => p.id),
];
/** Static set of every valid place id (buildings + POIs); layout is seed-independent. */
export const TOWN_PLACE_IDS: ReadonlySet<string> = new Set(ALL_PLACE_IDS);
/** Sorted place ids for content/prompt payloads. */
export const TOWN_PLACE_ID_LIST: readonly string[] = ALL_PLACE_IDS.slice().sort();

/** Fixed spawn point on the town plaza. */
export const TOWN_SPAWN = { x: 64, y: 64 } as const;

export const RIVER_X0 = 104;
export const RIVER_X1 = 109;
export const BRIDGE_X0 = 104;
export const BRIDGE_X1 = 109;
export const BRIDGE_Y0 = 62;
export const BRIDGE_Y1 = 63;
export const POND_CENTER = { x: 46, y: 82 } as const;

/** Authoring rectangles exported for biome-preference checks and docs. */
export const YARD_RECT = { x0: 18, x1: 29, y0: 96, y1: 103 } as const;
export const ORCHARD_RECT = { x0: 68, x1: 90, y0: 96, y1: 103 } as const;
export const NORTH_MEADOW_RECT = { x0: 3, x1: 101, y0: 4, y1: 7 } as const;
export const SOUTH_GROVE_RECT = { x0: 96, x1: 101, y0: 106, y1: 124 } as const;
export const EAST_BANK_X0 = 112;
export const EAST_WOODS_X0 = 113;
export const PLAZA_RECT = { x0: 56, x1: 72, y0: 54, y1: 73 } as const;
export const FARM_RECT = { x0: 10, x1: 44, y0: 106, y1: 124 } as const;
export const PASTURE_RECT = { x0: 50, x1: 92, y0: 106, y1: 124 } as const;

function fillRect(
  tiles: TownTile[],
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  code: TownTile,
): void {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (x >= 0 && y >= 0 && x < width && y < tiles.length / width) {
        tiles[y * width + x] = code;
      }
    }
  }
}

function fillHLine(
  tiles: TownTile[],
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  code: TownTile,
  bridge = false,
): void {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (bridge && x >= BRIDGE_X0 && x <= BRIDGE_X1) {
        tiles[y * width + x] = TILE_BRIDGE;
      } else {
        tiles[y * width + x] = code;
      }
    }
  }
}

function fillVLine(
  tiles: TownTile[],
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  code: TownTile,
): void {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      tiles[y * width + x] = code;
    }
  }
}

/**
 * Generate the deterministic 128x128 town map for `seed`. Pure: identical
 * seed and dimensions always yield a byte-identical tile array.
 */
export function generateTownMap(seed: number): TownMap {
  const width = TOWN_MAP_WIDTH;
  const height = TOWN_MAP_HEIGHT;
  const tiles: TownTile[] = new Array<TownTile>(width * height).fill(TILE_GRASS);
  const inBounds = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < width && y < height;
  const at = (x: number, y: number): TownTile => tiles[y * width + x] ?? TILE_GRASS;
  const set = (x: number, y: number, code: TownTile): void => {
    if (inBounds(x, y)) tiles[y * width + x] = code;
  };
  const hash = (x: number, y: number, salt: number): number =>
    hash32(seed, x, y, salt) / 4294967296;

  // 1. Border woods (north strip, west edge, south edge west of the river).
  fillRect(tiles, width, 0, 0, 101, 3, TILE_FOREST);
  fillRect(tiles, width, 0, 0, 2, height - 1, TILE_FOREST);
  fillRect(tiles, width, 0, height - 3, 101, height - 1, TILE_FOREST);

  // 2. East-bank woods across the river (seed-driven clearings; riverside grass strip).
  for (let y = 0; y < height; y += 1) {
    for (let x = EAST_BANK_X0; x < width; x += 1) {
      if (x >= 114 && hash(x, y, 11) < 0.58) set(x, y, TILE_FOREST);
    }
  }

  // 3. Soft green spaces and park scatter.
  // North meadow strip (y 4..7) and northern blocks.
  for (let y = 4; y <= 7; y += 1) {
    for (let x = 3; x <= 101; x += 1) {
      if (hash(x, y, 20) < 0.34) set(x, y, TILE_FOREST);
    }
  }
  for (let y = 8; y <= 29; y += 1) {
    for (let x = 3; x <= 101; x += 1) {
      if (hash(x, y, 25) < 0.07) set(x, y, TILE_FOREST);
    }
  }
  // Orchard patch (south-east strip above the lane).
  for (let y = ORCHARD_RECT.y0; y <= ORCHARD_RECT.y1; y += 1) {
    for (let x = ORCHARD_RECT.x0; x <= ORCHARD_RECT.x1; x += 1) {
      if (hash(x, y, 21) < 0.35) set(x, y, TILE_FOREST);
    }
  }
  // Pond park (central-west), west-south clinic block, east blocks.
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 30; x <= 62; x += 1) {
      if (hash(x, y, 24) < 0.16) set(x, y, TILE_FOREST);
    }
  }
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 3; x <= 27; x += 1) {
      if (hash(x, y, 23) < 0.2) set(x, y, TILE_FOREST);
    }
  }
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 66; x <= 101; x += 1) {
      if (hash(x, y, 26) < 0.12) set(x, y, TILE_FOREST);
    }
  }
  for (let y = 33; y <= 60; y += 1) {
    for (let x = 3; x <= 101; x += 1) {
      if (hash(x, y, 27) < 0.09) set(x, y, TILE_FOREST);
    }
  }
  // South-east grove strip between pasture and the river sand.
  for (let y = SOUTH_GROVE_RECT.y0; y <= SOUTH_GROVE_RECT.y1; y += 1) {
    for (let x = SOUTH_GROVE_RECT.x0; x <= SOUTH_GROVE_RECT.x1; x += 1) {
      if (hash(x, y, 28) < 0.36) set(x, y, TILE_FOREST);
    }
  }

  // 4. Farmland and pasture south of the farm lane.
  fillRect(tiles, width, FARM_RECT.x0, FARM_RECT.y0, FARM_RECT.x1, FARM_RECT.y1, TILE_FARMLAND);
  fillRect(tiles, width, PASTURE_RECT.x0, PASTURE_RECT.y0, PASTURE_RECT.x1, PASTURE_RECT.y1, TILE_PASTURE);

  // 5. Pond in the central-west park block (large water ellipse + sand rim).
  {
    const { x: cx, y: cy } = POND_CENTER;
    const rx = 7.8;
    const ry = 5.3;
    for (let y = cy - 8; y <= cy + 8; y += 1) {
      for (let x = cx - 11; x <= cx + 11; x += 1) {
        const d = ((x - cx) * (x - cx)) / (rx * rx) + ((y - cy) * (y - cy)) / (ry * ry);
        if (d <= 1) set(x, y, TILE_WATER);
        else if (d <= 1.6) set(x, y, TILE_SAND);
      }
    }
  }

  // 6. River (north-south) + sand banks.
  fillRect(tiles, width, RIVER_X0, 0, RIVER_X1, height - 1, TILE_WATER);
  fillRect(tiles, width, RIVER_X0 - 2, 0, RIVER_X0 - 1, height - 1, TILE_SAND);
  fillRect(tiles, width, RIVER_X1 + 1, 0, RIVER_X1 + 2, height - 1, TILE_SAND);

  // 7. Roads.
  fillHLine(tiles, width, 14, 101, 30, 31, TILE_ROAD); // north road
  fillHLine(tiles, width, 8, 124, 62, 63, TILE_ROAD, true); // main road + bridge
  fillHLine(tiles, width, 14, 101, 94, 95, TILE_ROAD); // south road
  fillHLine(tiles, width, 8, 101, 104, 105, TILE_ROAD); // farm lane
  fillVLine(tiles, width, 28, 29, 30, 105, TILE_ROAD); // west road
  fillVLine(tiles, width, 63, 64, 6, 105, TILE_ROAD); // center road
  fillVLine(tiles, width, 94, 95, 30, 105, TILE_ROAD); // east road
  fillVLine(tiles, width, 47, 48, 14, 62, TILE_ROAD); // north-west connector

  // 8. Central plaza (overrides road tiles visually; still walkable).
  fillRect(tiles, width, PLAZA_RECT.x0, PLAZA_RECT.y0, PLAZA_RECT.x1, PLAZA_RECT.y1, TILE_PLAZA);

  // 9. Buildings: solid footprints with one walkable door tile.
  const buildings: BuildingDef[] = [];
  for (const spec of BUILDING_SPECS) {
    for (let yy = spec.y; yy < spec.y + spec.h; yy += 1) {
      for (let xx = spec.x; xx < spec.x + spec.w; xx += 1) {
        set(xx, yy, TILE_BUILDING);
      }
    }
    set(spec.door.x, spec.door.y, TILE_DOOR);
    buildings.push({
      id: spec.id,
      type: spec.type,
      name: spec.name,
      kind: "building",
      x: spec.x,
      y: spec.y,
      w: spec.w,
      h: spec.h,
      door: { x: spec.door.x, y: spec.door.y },
    });
  }

  // 10. POI clearings (ensure the POI tile itself and a small ring are walkable).
  const pois: PoiDef[] = [];
  for (const spec of POI_SPECS) {
    if (
      spec.id === "woods" ||
      spec.id === "east-meadow" ||
      spec.id === "orchard" ||
      spec.id === "north-meadow" ||
      spec.id === "south-grove"
    ) {
      const radius = spec.id === "orchard" ? 1 : 1;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const x = spec.x + dx;
          const y = spec.y + dy;
          const code = at(x, y);
          if (code === TILE_FOREST && inBounds(x, y)) set(x, y, TILE_GRASS);
        }
      }
    }
    if (!isWalkableTileCode(at(spec.x, spec.y))) {
      // Authoring guard: POI must be on a walkable tile.
      throw new Error(`town map: POI "${spec.id}" at (${spec.x},${spec.y}) is not walkable`);
    }
    pois.push({
      id: spec.id,
      type: spec.type,
      name: spec.name,
      kind: "poi",
      x: spec.x,
      y: spec.y,
      door: { x: spec.x, y: spec.y },
    });
  }

  // 11. Zones for animal/spawn planning, biome preferences and content.
  const zones: TownZones = {
    pastureTiles: [],
    farmTiles: [],
    eastWoodsTiles: [],
    grassForestTiles: [],
    yardTiles: [],
    orchardTiles: [],
    eastBankTiles: [],
    northMeadowTiles: [],
    southGroveTiles: [],
    foxHabitatTiles: [],
    walkableTiles: [],
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const code = at(x, y);
      const idx = y * width + x;
      if (isWalkableTileCode(code)) zones.walkableTiles.push(idx);
      if (code === TILE_PASTURE) zones.pastureTiles.push(idx);
      if (code === TILE_FARMLAND) zones.farmTiles.push(idx);
      if ((code === TILE_GRASS || code === TILE_FOREST) && x >= EAST_WOODS_X0) {
        zones.eastWoodsTiles.push(idx);
      }
      if (code === TILE_GRASS || code === TILE_FOREST) {
        zones.grassForestTiles.push(idx);
        if (x >= NORTH_MEADOW_RECT.x0 && x <= NORTH_MEADOW_RECT.x1 && y >= NORTH_MEADOW_RECT.y0 && y <= NORTH_MEADOW_RECT.y1) {
          zones.northMeadowTiles.push(idx);
        }
        if (x >= SOUTH_GROVE_RECT.x0 && x <= SOUTH_GROVE_RECT.x1 && y >= SOUTH_GROVE_RECT.y0 && y <= SOUTH_GROVE_RECT.y1) {
          zones.southGroveTiles.push(idx);
        }
        const foxEdge =
          (y >= 96 && y <= 105 && x >= 3 && x <= 101) ||
          (x >= 3 && x <= 5 && y >= 33) ||
          (x >= ORCHARD_RECT.x0 && x <= ORCHARD_RECT.x1 && y >= ORCHARD_RECT.y0 && y <= ORCHARD_RECT.y1);
        if (foxEdge) zones.foxHabitatTiles.push(idx);
      }
      if (x >= YARD_RECT.x0 && x <= YARD_RECT.x1 && y >= YARD_RECT.y0 && y <= YARD_RECT.y1 && isWalkableTileCode(code)) {
        zones.yardTiles.push(idx);
      }
      if (x >= ORCHARD_RECT.x0 && x <= ORCHARD_RECT.x1 && y >= ORCHARD_RECT.y0 && y <= ORCHARD_RECT.y1 && isWalkableTileCode(code)) {
        zones.orchardTiles.push(idx);
      }
      if (x >= EAST_BANK_X0 && isWalkableTileCode(code)) zones.eastBankTiles.push(idx);
    }
  }

  const places: PlaceDef[] = [...buildings, ...pois];

  return {
    width,
    height,
    seed,
    tiles,
    buildings,
    pois,
    places,
    zones,
    spawn: { x: TOWN_SPAWN.x, y: TOWN_SPAWN.y },
    river: { x0: RIVER_X0, x1: RIVER_X1 },
    bridge: { x0: BRIDGE_X0, x1: BRIDGE_X1, y0: BRIDGE_Y0, y1: BRIDGE_Y1 },
  };
}

export function findPlace(map: TownMap, id: string): PlaceDef | undefined {
  for (const place of map.places) {
    if (place.id === id) return place;
  }
  return undefined;
}

export function placeTargetTile(map: TownMap, id: string): number | null {
  const place = findPlace(map, id);
  if (!place) return null;
  return place.door.y * map.width + place.door.x;
}

export function placeTargetPoint(map: TownMap, id: string): { x: number; y: number } | null {
  const place = findPlace(map, id);
  if (!place) return null;
  return { x: place.door.x + 0.5, y: place.door.y + 0.5 };
}

export function isBuildingPlace(place: PlaceDef | undefined): boolean {
  return place !== undefined && place.kind === "building";
}

/**
 * Find the nearest walkable tile to (tx, ty) within maxRadius using expanding
 * square rings and deterministic row-major order. Returns -1 if none.
 */
export function nearestWalkableTileIndex(
  map: TownMap,
  tx: number,
  ty: number,
  maxRadius: number = 8,
): number {
  for (let r = 0; r <= maxRadius; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = tx + dx;
        const y = ty + dy;
        if (isWalkableTile(map, x, y)) return y * map.width + x;
      }
    }
  }
  return -1;
}

/** Compact `map` event payload sent to clients on join. */
export function buildTownMapPayload(map: TownMap): Record<string, unknown> {
  const legend: Record<string, { name: string; walkable: boolean; cost: number }> = {};
  for (const [code, entry] of Object.entries(TILE_LEGEND)) {
    legend[code] = { name: entry.name, walkable: entry.walkable, cost: entry.cost };
  }
  return {
    game: "town",
    space: TOWN_SPACE,
    width: map.width,
    height: map.height,
    seed: map.seed,
    tiles: map.tiles.slice(),
    biomes: Object.fromEntries(
      Object.entries(TILE_LEGEND).map(([code, entry]) => [code, entry.name]),
    ),
    legend,
    buildings: map.buildings.map((b) => ({
      id: b.id,
      type: b.type,
      name: b.name,
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      door: { x: b.door.x, y: b.door.y },
    })),
    pois: map.pois.map((p) => ({
      id: p.id,
      type: p.type,
      name: p.name,
      x: p.x,
      y: p.y,
    })),
    places: map.places.map((p) => ({
      id: p.id,
      kind: p.kind,
      type: p.type,
      name: p.name,
      tileX: p.door.x,
      tileY: p.door.y,
    })),
    spawn: { x: map.spawn.x, y: map.spawn.y },
    river: { x0: map.river.x0, x1: map.river.x1 },
    bridge: { ...map.bridge },
  };
}
