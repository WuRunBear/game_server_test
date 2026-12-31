/**
 * Deterministic town map: tiles, buildings, POIs, named regions, zones and map payload.
 *
 * The layout is an authored 128x128 town plan with distinct ecological and
 * land-use regions: North Great Woods, East Great Woods (with Hilltop Ridge and
 * East Meadow), Old Oak Woods, South Grove, North/Wildflower/East/South
 * Meadows, the enlarged Pond Park lake with wetland rim, Reed Marsh, the River
 * Valley, Orchard, Farmlands, Pasture and the town core. Seed-driven scatter
 * varies woodland/meadow/wetland textures. Pure functions only: same seed ->
 * identical map.
 */
import { HOME_NAMES, TOWN_BIOME_LABELS } from "./content.js";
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
export const TILE_DEEP_FOREST = 11;
export const TILE_MEADOW = 12;
export const TILE_WETLAND = 13;
export const TILE_ROCK = 14;
export const TILE_ORCHARD = 15;
export const TILE_TRAIL = 16;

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
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16;

export interface TileLegendEntry {
  name: string;
  label: string;
  zh: string;
  walkable: boolean;
  /** Pathfinding cost multiplier (1 = normal, < 1 preferred roads/trails). */
  cost: number;
}

function legendEntry(code: string, walkable: boolean, cost: number): TileLegendEntry {
  const meta = TOWN_BIOME_LABELS[code];
  if (!meta) throw new Error(`town map: missing biome label for tile code ${code}`);
  return { ...meta, walkable, cost };
}

export const TILE_LEGEND: Readonly<Record<string, TileLegendEntry>> = Object.freeze({
  "0": legendEntry("0", false, 0),
  "1": legendEntry("1", true, 1),
  "2": legendEntry("2", true, 0.6),
  "3": legendEntry("3", true, 0.6),
  "4": legendEntry("4", true, 1.5),
  "5": legendEntry("5", true, 1.1),
  "6": legendEntry("6", true, 0.95),
  "7": legendEntry("7", false, 0),
  "8": legendEntry("8", true, 0.9),
  "9": legendEntry("9", true, 1.05),
  "10": legendEntry("10", true, 0.65),
  "11": legendEntry("11", true, 1.8),
  "12": legendEntry("12", true, 0.95),
  "13": legendEntry("13", true, 1.75),
  "14": legendEntry("14", true, 1.8),
  "15": legendEntry("15", true, 1),
  "16": legendEntry("16", true, 0.75),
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
  1.8, // 11 deep forest
  0.95, // 12 meadow
  1.75, // 13 wetland
  1.8, // 14 rock
  1, // 15 orchard
  0.75, // 16 trail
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
  true, // deep forest
  true, // meadow
  true, // wetland
  true, // rock
  true, // orchard
  true, // trail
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

export interface TownRegion {
  id: string;
  name: string;
  zh: string;
  type: string;
  /** Inclusive tile bounds. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface TownZones {
  pastureTiles: number[];
  farmTiles: number[];
  grassTiles: number[];
  forestTiles: number[];
  deepForestTiles: number[];
  meadowTiles: number[];
  wetlandTiles: number[];
  rockTiles: number[];
  orchardTiles: number[];
  trailTiles: number[];
  /** Walkable natural tiles of the East Great Woods (x >= 104). */
  eastWoodsTiles: number[];
  /** Walkable natural tiles (grass/meadow/forest/deep/wetland/orchard) for fallback wildlife pools. */
  grassForestTiles: number[];
  yardTiles: number[];
  /** Walkable tiles of the north meadow strip (including its trail). */
  northMeadowTiles: number[];
  /** Walkable tiles of the south grove belt. */
  southGroveTiles: number[];
  /** Forest/orchard/marsh/meadow habitat tiles where foxes roam. */
  foxHabitatTiles: number[];
  /** Walkable tiles on the east bank (x >= 103). */
  eastBankTiles: number[];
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
  regions: TownRegion[];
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
  // South meadow edge south of the plaza, toward Reed Marsh (relocated from the old oak woods block)
  { id: "clinic", type: "clinic", name: "Clinic", x: 66, y: 75, w: 9, h: 7, door: { x: 70, y: 81 } },
  // Southern farm strip above the lane
  { id: "farmhouse", type: "farmhouse", name: "Farmhouse", x: 10, y: 98, w: 8, h: 5, door: { x: 14, y: 102 } },
  { id: "barn", type: "barn", name: "Barn", x: 30, y: 98, w: 10, h: 5, door: { x: 35, y: 102 } },
  { id: "stable", type: "stable", name: "Stable", x: 52, y: 98, w: 9, h: 5, door: { x: 56, y: 102 } },
];

/** Home building specs; home-01 .. home-18 spread over north-west/north-east/town/south districts. */
const HOME_SPECS: readonly BuildingSpec[] = [
  // North-centre rows (the old north-west corner is now North Great Woods)
  { id: "home-01", type: "home", name: HOME_NAMES[0]!, x: 49, y: 14, w: 6, h: 5, door: { x: 51, y: 18 } },
  { id: "home-02", type: "home", name: HOME_NAMES[1]!, x: 56, y: 14, w: 6, h: 5, door: { x: 58, y: 18 } },
  { id: "home-03", type: "home", name: HOME_NAMES[2]!, x: 76, y: 16, w: 6, h: 5, door: { x: 78, y: 20 } },
  { id: "home-04", type: "home", name: HOME_NAMES[3]!, x: 76, y: 22, w: 6, h: 5, door: { x: 78, y: 26 } },
  { id: "home-05", type: "home", name: HOME_NAMES[4]!, x: 49, y: 25, w: 6, h: 5, door: { x: 51, y: 29 } },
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
  { id: "riverbank", type: "riverbank", name: "Riverbank", x: 97, y: 72 },
  { id: "farm-field", type: "farm_field", name: "Farm Fields", x: 27, y: 115 },
  { id: "pasture", type: "pasture", name: "Pasture", x: 70, y: 115 },
  { id: "farmyard", type: "yard", name: "Farmyard", x: 24, y: 101 },
  { id: "orchard", type: "orchard", name: "Orchard", x: 80, y: 101 },
  { id: "woods", type: "woods", name: "East Woods", x: 120, y: 34 },
  { id: "east-meadow", type: "meadow", name: "East Meadow", x: 118, y: 98 },
  { id: "north-meadow", type: "meadow", name: "North Meadow", x: 36, y: 5 },
  { id: "south-grove", type: "grove", name: "South Grove", x: 48, y: 124 },
  { id: "fishery", type: "fishery", name: "Riverside Fishery", x: 104, y: 80 },
  { id: "great-woods", type: "woods", name: "Great Woods", x: 112, y: 40 },
  { id: "old-oak", type: "landmark", name: "The Old Oak", x: 14, y: 78 },
  { id: "marsh", type: "wetland", name: "Reed Marsh", x: 94, y: 84 },
  { id: "wildflower-meadow", type: "meadow", name: "Wildflower Meadow", x: 55, y: 46 },
  { id: "hilltop", type: "rock", name: "Hilltop Rocks", x: 121, y: 12 },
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

export const RIVER_X0 = 99;
export const RIVER_X1 = 102;
export const BRIDGE_X0 = 99;
export const BRIDGE_X1 = 102;
export const BRIDGE_Y0 = 62;
export const BRIDGE_Y1 = 63;
export const POND_CENTER = { x: 46, y: 82 } as const;

/** Authoring rectangles exported for biome-preference checks, tests and docs (inclusive). */
export const NORTH_WOODS_RECT = { x0: 0, x1: 29, y0: 0, y1: 29 } as const;
export const NORTH_MEADOW_RECT = { x0: 30, x1: 95, y0: 0, y1: 7 } as const;
export const OLD_OAK_WOODS_RECT = { x0: 0, x1: 27, y0: 64, y1: 93 } as const;
export const WILDFLOWER_MEADOW_RECT = { x0: 49, x1: 62, y0: 32, y1: 53 } as const;
export const POND_PARK_RECT = { x0: 30, x1: 62, y0: 64, y1: 93 } as const;
export const SOUTH_MEADOW_RECT = { x0: 66, x1: 89, y0: 74, y1: 93 } as const;
export const REED_MARSH_RECT = { x0: 90, x1: 98, y0: 66, y1: 103 } as const;
export const EAST_BANK_X0 = 103;
export const EAST_WOODS_X0 = 104;
export const EAST_WOODS_RECT = { x0: 104, x1: 127, y0: 0, y1: 127 } as const;
export const EAST_MEADOW_RECT = { x0: 112, x1: 127, y0: 88, y1: 105 } as const;
export const ROCKY_RIDGE_RECT = { x0: 115, x1: 127, y0: 4, y1: 22 } as const;
export const SOUTH_GROVE_RECT = { x0: 0, x1: 95, y0: 122, y1: 127 } as const;
export const YARD_RECT = { x0: 18, x1: 29, y0: 96, y1: 103 } as const;
export const ORCHARD_RECT = { x0: 66, x1: 89, y0: 96, y1: 103 } as const;
export const PLAZA_RECT = { x0: 56, x1: 72, y0: 54, y1: 73 } as const;
export const FARM_RECT = { x0: 10, x1: 44, y0: 106, y1: 121 } as const;
export const PASTURE_RECT = { x0: 50, x1: 92, y0: 106, y1: 121 } as const;

/** Named map regions exposed in the `map` payload for dashboards/labels. */
export const TOWN_REGIONS: readonly TownRegion[] = Object.freeze([
  { id: "north-great-woods", name: "North Great Woods", zh: "北林海", type: "woods", x0: 0, y0: 0, x1: 29, y1: 29 },
  { id: "north-meadow", name: "North Meadow", zh: "北草甸", type: "meadow", x0: 30, y0: 0, x1: 95, y1: 7 },
  { id: "wildflower-meadow", name: "Wildflower Meadow", zh: "野花草甸", type: "meadow", x0: 49, y0: 32, x1: 62, y1: 53 },
  { id: "town-center", name: "Town Center & Plaza", zh: "城镇中心广场", type: "town", x0: 56, y0: 54, x1: 72, y1: 73 },
  { id: "east-great-woods", name: "East Great Woods", zh: "东大林", type: "woods", x0: 104, y0: 0, x1: 127, y1: 127 },
  { id: "rocky-ridge", name: "Hilltop Ridge", zh: "岩丘山脊", type: "rock", x0: 115, y0: 4, x1: 127, y1: 22 },
  { id: "east-meadow", name: "East Meadow", zh: "东草甸", type: "meadow", x0: 112, y0: 88, x1: 127, y1: 105 },
  { id: "old-oak-woods", name: "Old Oak Woods", zh: "老橡树林", type: "woods", x0: 0, y0: 64, x1: 27, y1: 93 },
  { id: "pond-park", name: "Pond Park & Lake", zh: "湖滨公园", type: "park", x0: 30, y0: 64, x1: 62, y1: 93 },
  { id: "south-meadow", name: "South Meadow", zh: "南草甸", type: "meadow", x0: 66, y0: 74, x1: 89, y1: 93 },
  { id: "reed-marsh", name: "Reed Marsh", zh: "芦苇湿地", type: "wetland", x0: 90, y0: 66, x1: 98, y1: 103 },
  { id: "orchard", name: "Orchard", zh: "果园", type: "orchard", x0: 66, y0: 96, x1: 89, y1: 103 },
  { id: "farmyard", name: "Farmyard", zh: "农家院", type: "yard", x0: 18, y0: 96, x1: 29, y1: 103 },
  { id: "farmlands", name: "Farmlands", zh: "农田", type: "farmland", x0: 10, y0: 106, x1: 44, y1: 121 },
  { id: "pasture", name: "Pasture", zh: "牧场", type: "pasture", x0: 50, y0: 106, x1: 92, y1: 121 },
  { id: "south-grove", name: "South Grove", zh: "南林", type: "grove", x0: 0, y0: 122, x1: 95, y1: 127 },
  { id: "river-valley", name: "River Valley", zh: "河谷", type: "river", x0: 96, y0: 0, x1: 103, y1: 127 },
]);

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

function inRect(
  x: number,
  y: number,
  rect: { x0: number; x1: number; y0: number; y1: number },
): boolean {
  return x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;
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

  // 1. North Great Woods (30x30 wooded block, deep-forest core with trails).
  fillRect(tiles, width, 0, 0, 29, 29, TILE_FOREST);
  for (let y = 0; y <= 29; y += 1) {
    for (let x = 0; x <= 29; x += 1) {
      const dx = (x - 14.5) / 14.8;
      const dy = (y - 14.5) / 14.8;
      const d = dx * dx + dy * dy;
      const jitter = (hash(x, y, 11) - 0.5) * 0.16;
      if (d < 0.72 + jitter) set(x, y, TILE_DEEP_FOREST);
    }
  }
  // West border woodland strip between North Great Woods and Old Oak Woods.
  for (let y = 30; y <= 63; y += 1) {
    for (let x = 0; x <= 2; x += 1) {
      set(x, y, hash(x, y, 12) < 0.4 ? TILE_DEEP_FOREST : TILE_FOREST);
    }
  }

  // 2. North Meadow meadow band (y 0..7), varied with light grass patches.
  fillRect(tiles, width, 30, 0, 95, 7, TILE_MEADOW);
  for (let y = 0; y <= 7; y += 1) {
    for (let x = 30; x <= 95; x += 1) {
      if (hash(x, y, 20) < 0.1) set(x, y, TILE_GRASS);
    }
  }

  // 3. East Great Woods across the widened east bank (x 104..127).
  fillRect(tiles, width, 104, 0, 127, 127, TILE_FOREST);
  fillRect(tiles, width, 111, 0, 127, 61, TILE_DEEP_FOREST);
  fillRect(tiles, width, 112, 64, 127, 87, TILE_DEEP_FOREST);
  fillRect(tiles, width, 108, 88, 111, 127, TILE_DEEP_FOREST);
  fillRect(tiles, width, 112, 106, 127, 127, TILE_DEEP_FOREST);
  for (let y = 0; y <= 127; y += 1) {
    for (let x = 104; x <= 127; x += 1) {
      if (at(x, y) === TILE_FOREST && hash(x, y, 41) < 0.12) {
        set(x, y, TILE_DEEP_FOREST);
      }
    }
  }
  // Hilltop Ridge (rocky outcrop inside the northern East Great Woods).
  fillRect(tiles, width, ROCKY_RIDGE_RECT.x0, ROCKY_RIDGE_RECT.y0, ROCKY_RIDGE_RECT.x1, ROCKY_RIDGE_RECT.y1, TILE_ROCK);
  for (let y = ROCKY_RIDGE_RECT.y0; y <= ROCKY_RIDGE_RECT.y1; y += 1) {
    for (let x = ROCKY_RIDGE_RECT.x0; x <= ROCKY_RIDGE_RECT.x1; x += 1) {
      const h = hash(x, y, 29);
      if (h < 0.16) set(x, y, TILE_FOREST);
      else if (h < 0.24) set(x, y, TILE_DEEP_FOREST);
    }
  }
  // East Meadow opening in the south-east woods.
  fillRect(tiles, width, EAST_MEADOW_RECT.x0, EAST_MEADOW_RECT.y0, EAST_MEADOW_RECT.x1, EAST_MEADOW_RECT.y1, TILE_MEADOW);
  for (let y = EAST_MEADOW_RECT.y0; y <= EAST_MEADOW_RECT.y1; y += 1) {
    for (let x = EAST_MEADOW_RECT.x0; x <= EAST_MEADOW_RECT.x1; x += 1) {
      if (hash(x, y, 30) < 0.12) set(x, y, TILE_GRASS);
    }
  }

  // 4. Old Oak Woods (south-west wooded block, deep core + meadow glade).
  fillRect(tiles, width, 0, 64, 27, 93, TILE_FOREST);
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 0; x <= 27; x += 1) {
      const dx = (x - 14) / 14.5;
      const dy = (y - 78) / 15.5;
      const d = dx * dx + dy * dy;
      const jitter = (hash(x, y, 14) - 0.5) * 0.16;
      if (d < 0.68 + jitter) set(x, y, TILE_DEEP_FOREST);
    }
  }
  for (let y = 72; y <= 84; y += 1) {
    for (let x = 7; x <= 21; x += 1) {
      const dx = (x - 14) / 5.6;
      const dy = (y - 78) / 4.4;
      if (dx * dx + dy * dy <= 1) set(x, y, TILE_MEADOW);
    }
  }

  // 5. Pond Park & Lake (enlarged lake, wetland rim, meadow/wood corners).
  fillRect(tiles, width, POND_PARK_RECT.x0, POND_PARK_RECT.y0, POND_PARK_RECT.x1, POND_PARK_RECT.y1, TILE_GRASS);
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 30; x <= 62; x += 1) {
      const dx = (x - POND_CENTER.x) / 9.8;
      const dy = (y - POND_CENTER.y) / 6.8;
      const d = dx * dx + dy * dy;
      if (d <= 1) set(x, y, TILE_WATER);
      else if (d <= 1.42) set(x, y, TILE_WETLAND);
    }
  }
  for (let y = 64; y <= 71; y += 1) {
    for (let x = 30; x <= 37; x += 1) {
      if (at(x, y) === TILE_GRASS) set(x, y, TILE_FOREST);
    }
    for (let x = 54; x <= 62; x += 1) {
      if (at(x, y) === TILE_GRASS) set(x, y, TILE_FOREST);
    }
  }
  for (let y = 88; y <= 93; y += 1) {
    for (let x = 30; x <= 36; x += 1) {
      if (at(x, y) === TILE_GRASS) set(x, y, TILE_FOREST);
    }
    for (let x = 57; x <= 62; x += 1) {
      if (at(x, y) === TILE_GRASS) set(x, y, TILE_FOREST);
    }
  }
  for (let y = 65; y <= 70; y += 1) {
    for (let x = 32; x <= 35; x += 1) {
      if (at(x, y) === TILE_FOREST) set(x, y, TILE_DEEP_FOREST);
    }
    for (let x = 56; x <= 60; x += 1) {
      if (at(x, y) === TILE_FOREST) set(x, y, TILE_DEEP_FOREST);
    }
  }
  for (let y = 89; y <= 92; y += 1) {
    for (let x = 32; x <= 35; x += 1) {
      if (at(x, y) === TILE_FOREST) set(x, y, TILE_DEEP_FOREST);
    }
    for (let x = 58; x <= 61; x += 1) {
      if (at(x, y) === TILE_FOREST) set(x, y, TILE_DEEP_FOREST);
    }
  }
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 30; x <= 62; x += 1) {
      if (at(x, y) !== TILE_GRASS) continue;
      const h = hash(x, y, 24);
      if (h < 0.32) set(x, y, TILE_MEADOW);
      else if (h < 0.38) set(x, y, TILE_FOREST);
    }
  }

  // 6. Wildflower Meadow (central meadow between the north connector and center road).
  fillRect(tiles, width, WILDFLOWER_MEADOW_RECT.x0, WILDFLOWER_MEADOW_RECT.y0, WILDFLOWER_MEADOW_RECT.x1, WILDFLOWER_MEADOW_RECT.y1, TILE_MEADOW);
  for (let y = WILDFLOWER_MEADOW_RECT.y0; y <= WILDFLOWER_MEADOW_RECT.y1; y += 1) {
    for (let x = WILDFLOWER_MEADOW_RECT.x0; x <= WILDFLOWER_MEADOW_RECT.x1; x += 1) {
      if (hash(x, y, 22) < 0.12) set(x, y, TILE_GRASS);
    }
  }

  // 7. South Meadow with bakery/clinic and woodland edges (plaza overrides the NW corner later).
  fillRect(tiles, width, 66, 64, 89, 93, TILE_MEADOW);
  for (let y = 64; y <= 93; y += 1) {
    for (let x = 66; x <= 89; x += 1) {
      if (hash(x, y, 26) < 0.28) set(x, y, TILE_GRASS);
    }
  }
  for (let y = 64; y <= 92; y += 1) {
    for (let x = 85; x <= 89; x += 1) set(x, y, TILE_FOREST);
  }
  for (let y = 66; y <= 90; y += 1) {
    for (let x = 86; x <= 88; x += 1) set(x, y, TILE_DEEP_FOREST);
  }
  for (let y = 84; y <= 92; y += 1) {
    for (let x = 66; x <= 72; x += 1) set(x, y, TILE_FOREST);
  }
  for (let y = 86; y <= 91; y += 1) {
    for (let x = 67; x <= 71; x += 1) set(x, y, TILE_DEEP_FOREST);
  }

  // 8. Reed Marsh (read-rich wetland with pools and reed islands).
  fillRect(tiles, width, REED_MARSH_RECT.x0, REED_MARSH_RECT.y0, REED_MARSH_RECT.x1, REED_MARSH_RECT.y1, TILE_WETLAND);
  for (let y = REED_MARSH_RECT.y0; y <= REED_MARSH_RECT.y1; y += 1) {
    for (let x = REED_MARSH_RECT.x0; x <= REED_MARSH_RECT.x1; x += 1) {
      const h = hash(x, y, 31);
      if (h < 0.2) set(x, y, TILE_GRASS);
      else if (h < 0.29) set(x, y, TILE_WATER);
      else if (h < 0.34) set(x, y, TILE_MEADOW);
    }
  }

  // 9. Orchard, Farmlands, Pasture, southern buffers and South Grove.
  fillRect(tiles, width, ORCHARD_RECT.x0, ORCHARD_RECT.y0, ORCHARD_RECT.x1, ORCHARD_RECT.y1, TILE_ORCHARD);
  fillRect(tiles, width, FARM_RECT.x0, FARM_RECT.y0, FARM_RECT.x1, FARM_RECT.y1, TILE_FARMLAND);
  fillRect(tiles, width, PASTURE_RECT.x0, PASTURE_RECT.y0, PASTURE_RECT.x1, PASTURE_RECT.y1, TILE_PASTURE);
  // West meadow fringe beside the farmlands.
  fillRect(tiles, width, 0, 106, 9, 121, TILE_MEADOW);
  for (let y = 106; y <= 121; y += 1) {
    for (let x = 0; x <= 2; x += 1) set(x, y, hash(x, y, 15) < 0.4 ? TILE_DEEP_FOREST : TILE_FOREST);
  }
  // Central strip and river buffer beside the pasture/farmland.
  fillRect(tiles, width, 45, 106, 49, 121, TILE_GRASS);
  fillRect(tiles, width, 93, 106, 98, 121, TILE_WETLAND);
  for (let y = 106; y <= 121; y += 1) {
    for (let x = 93; x <= 98; x += 1) {
      if (hash(x, y, 32) < 0.16) set(x, y, TILE_GRASS);
    }
  }
  // South Grove forest belt below the farmlands/pasture.
  fillRect(tiles, width, SOUTH_GROVE_RECT.x0, SOUTH_GROVE_RECT.y0, SOUTH_GROVE_RECT.x1, SOUTH_GROVE_RECT.y1, TILE_FOREST);
  fillRect(tiles, width, 8, 123, 43, 127, TILE_DEEP_FOREST);
  fillRect(tiles, width, 52, 123, 88, 127, TILE_DEEP_FOREST);
  for (let y = 122; y <= 127; y += 1) {
    for (let x = 0; x <= 95; x += 1) {
      if (at(x, y) === TILE_FOREST && hash(x, y, 28) < 0.08) set(x, y, TILE_MEADOW);
      else if (at(x, y) === TILE_DEEP_FOREST && hash(x, y, 28) < 0.05) set(x, y, TILE_FOREST);
    }
  }

  // 10. River Valley: river water, wetland banks and sand bridge approaches.
  fillRect(tiles, width, RIVER_X0, 0, RIVER_X1, height - 1, TILE_WATER);
  fillRect(tiles, width, 96, 0, 98, height - 1, TILE_WETLAND);
  fillRect(tiles, width, 103, 0, 103, height - 1, TILE_WETLAND);
  fillRect(tiles, width, 97, 58, 98, 67, TILE_SAND);

  // 11. Trails through the woods, meadows, marsh and orchard.
  for (let y = 0; y <= 29; y += 1) set(14, y, TILE_TRAIL);
  for (let x = 4; x <= 25; x += 1) set(x, 14, TILE_TRAIL);
  for (let x = 36; x <= 62; x += 1) set(x, 5, TILE_TRAIL);
  for (let y = 64; y <= 93; y += 1) set(14, y, TILE_TRAIL);
  for (let x = 4; x <= 23; x += 1) set(x, 78, TILE_TRAIL);
  for (let y = 64; y <= 74; y += 1) set(46, y, TILE_TRAIL);
  for (let x = 32; x <= 60; x += 1) set(x, 74, TILE_TRAIL);
  for (let y = 32; y <= 53; y += 1) set(55, y, TILE_TRAIL);
  for (let x = 49; x <= 62; x += 1) set(x, 46, TILE_TRAIL);
  for (let y = 96; y <= 103; y += 1) set(76, y, TILE_TRAIL);
  for (let x = 66; x <= 89; x += 1) set(x, 100, TILE_TRAIL);
  for (let y = 64; y <= 103; y += 1) set(94, y, TILE_TRAIL);
  for (let y = 106; y <= 127; y += 1) {
    set(47, y, TILE_TRAIL);
    set(48, y, TILE_TRAIL);
  }
  for (let y = 0; y <= 61; y += 1) set(120, y, TILE_TRAIL);
  for (let y = 64; y <= 105; y += 1) set(120, y, TILE_TRAIL);
  for (let x = 104; x <= 120; x += 1) {
    set(x, 40, TILE_TRAIL);
    set(x, 80, TILE_TRAIL);
  }

  // 12. Roads, bridge and central plaza.
  fillHLine(tiles, width, 8, 95, 30, 31, TILE_ROAD); // north road
  fillHLine(tiles, width, 8, 127, 62, 63, TILE_ROAD, true); // main road + bridge
  for (let y = 62; y <= 63; y += 1) {
    for (let x = 103; x <= 127; x += 1) set(x, y, TILE_TRAIL); // main east-west woods trail
  }
  fillHLine(tiles, width, 14, 89, 94, 95, TILE_ROAD); // south road (stops before Reed Marsh)
  fillHLine(tiles, width, 8, 98, 104, 105, TILE_ROAD); // farm lane
  fillVLine(tiles, width, 28, 29, 30, 105, TILE_ROAD); // west road
  fillVLine(tiles, width, 63, 64, 0, 105, TILE_ROAD); // center road (reaches North Meadow)
  fillVLine(tiles, width, 94, 95, 30, 62, TILE_ROAD); // east road (spine to main road)
  fillVLine(tiles, width, 47, 48, 8, 62, TILE_ROAD); // north-west connector
  fillRect(tiles, width, PLAZA_RECT.x0, PLAZA_RECT.y0, PLAZA_RECT.x1, PLAZA_RECT.y1, TILE_PLAZA);

  // 13. Buildings: solid footprints with one walkable door tile.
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

  // 14. Small natural POI clearings (sand landings, rock hilltop) then validation.
  for (let y = 71; y <= 73; y += 1) {
    for (let x = 96; x <= 98; x += 1) set(x, y, TILE_SAND);
  }
  for (let y = 79; y <= 81; y += 1) {
    for (let x = 103; x <= 105; x += 1) set(x, y, TILE_SAND);
  }
  set(121, 12, TILE_ROCK);
  // Keep POI clearings natural but do not cover river water.
  for (let y = 4; y <= 6; y += 1) {
    for (let x = 35; x <= 37; x += 1) {
      if (at(35, 5) !== TILE_WATER) set(x, y, at(x, y) === TILE_TRAIL ? TILE_TRAIL : TILE_MEADOW);
    }
  }

  const pois: PoiDef[] = [];
  for (const spec of POI_SPECS) {
    if (!isWalkableTileCode(at(spec.x, spec.y))) {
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

  // 15. Zones for animal/spawn planning, biome preferences and content.
  const zones = computeTownZones(tiles, width, height);

  const places: PlaceDef[] = [...buildings, ...pois];

  return {
    width,
    height,
    seed,
    tiles,
    buildings,
    pois,
    places,
    regions: TOWN_REGIONS.map((r) => ({ ...r })),
    zones,
    spawn: { x: TOWN_SPAWN.x, y: TOWN_SPAWN.y },
    river: { x0: RIVER_X0, x1: RIVER_X1 },
    bridge: { x0: BRIDGE_X0, x1: BRIDGE_X1, y0: BRIDGE_Y0, y1: BRIDGE_Y1 },
  };
}

/** Recompute derived tile zones from a tile grid (used for dynamic map sync). */
export function computeTownZones(
  tiles: readonly TownTile[],
  width: number,
  height: number,
): TownZones {
  const zones: TownZones = {
    pastureTiles: [],
    farmTiles: [],
    grassTiles: [],
    forestTiles: [],
    deepForestTiles: [],
    meadowTiles: [],
    wetlandTiles: [],
    rockTiles: [],
    orchardTiles: [],
    trailTiles: [],
    eastWoodsTiles: [],
    grassForestTiles: [],
    yardTiles: [],
    northMeadowTiles: [],
    southGroveTiles: [],
    foxHabitatTiles: [],
    eastBankTiles: [],
    walkableTiles: [],
  };
  const at = (x: number, y: number): TownTile => tiles[y * width + x] ?? TILE_GRASS;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const code = at(x, y);
      const idx = y * width + x;
      const walkable = isWalkableTileCode(code);
      if (walkable) zones.walkableTiles.push(idx);
      switch (code) {
        case TILE_PASTURE:
          zones.pastureTiles.push(idx);
          break;
        case TILE_FARMLAND:
          zones.farmTiles.push(idx);
          break;
        case TILE_GRASS:
          zones.grassTiles.push(idx);
          break;
        case TILE_FOREST:
          zones.forestTiles.push(idx);
          break;
        case TILE_DEEP_FOREST:
          zones.deepForestTiles.push(idx);
          break;
        case TILE_MEADOW:
          zones.meadowTiles.push(idx);
          break;
        case TILE_WETLAND:
          zones.wetlandTiles.push(idx);
          break;
        case TILE_ROCK:
          zones.rockTiles.push(idx);
          break;
        case TILE_ORCHARD:
          zones.orchardTiles.push(idx);
          break;
        case TILE_TRAIL:
          zones.trailTiles.push(idx);
          break;
      }
      const natural =
        code === TILE_GRASS ||
        code === TILE_FOREST ||
        code === TILE_DEEP_FOREST ||
        code === TILE_MEADOW ||
        code === TILE_WETLAND ||
        code === TILE_ORCHARD;
      if (natural) zones.grassForestTiles.push(idx);
      if (
        x >= EAST_WOODS_X0 &&
        (code === TILE_FOREST ||
          code === TILE_DEEP_FOREST ||
          code === TILE_MEADOW ||
          code === TILE_GRASS)
      ) {
        zones.eastWoodsTiles.push(idx);
      }
      if (inRect(x, y, YARD_RECT) && walkable && code !== TILE_ROAD) zones.yardTiles.push(idx);
      if (inRect(x, y, NORTH_MEADOW_RECT) && walkable) zones.northMeadowTiles.push(idx);
      if (inRect(x, y, SOUTH_GROVE_RECT) && walkable) zones.southGroveTiles.push(idx);
      if (x >= EAST_BANK_X0 && walkable) zones.eastBankTiles.push(idx);
      if (natural) {
        const foxZone =
          inRect(x, y, ORCHARD_RECT) ||
          inRect(x, y, REED_MARSH_RECT) ||
          inRect(x, y, EAST_WOODS_RECT) ||
          inRect(x, y, OLD_OAK_WOODS_RECT) ||
          inRect(x, y, SOUTH_GROVE_RECT) ||
          inRect(x, y, NORTH_WOODS_RECT) ||
          (y >= 96 && y <= 105 && x >= 3 && x <= 92) ||
          (x >= 93 && x <= 98);
        if (foxZone) zones.foxHabitatTiles.push(idx);
      }
    }
  }
  return zones;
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

export interface TownMapDeltaPlace {
  id: string;
  kind: "building" | "poi";
  type: string;
  name: string;
  door: { x: number; y: number };
}

export interface TownMapDeltaPatch {
  tiles?: ReadonlyArray<{ x: number; y: number; code: number }>;
  buildings?: ReadonlyArray<{
    id: string;
    type: string;
    name: string;
    x: number;
    y: number;
    w: number;
    h: number;
    door: { x: number; y: number };
  }>;
  places?: ReadonlyArray<TownMapDeltaPlace>;
}

/**
 * Apply a broadcast `mapDelta` payload to a local/derived map copy (used by
 * history recorder/scripts; the authoritative live map is rebuilt by
 * `syncConstructionMap`).
 */
export function applyTownMapDelta(map: TownMap, patch: TownMapDeltaPatch): void {
  for (const patchTile of patch.tiles ?? []) {
    if (
      patchTile.x < 0 ||
      patchTile.y < 0 ||
      patchTile.x >= map.width ||
      patchTile.y >= map.height
    ) {
      continue;
    }
    map.tiles[patchTile.y * map.width + patchTile.x] = patchTile.code as TownTile;
  }
  for (const building of patch.buildings ?? []) {
    const index = map.buildings.findIndex((entry) => entry.id === building.id);
    const nextBuilding: BuildingDef = {
      id: building.id,
      type: building.type,
      name: building.name,
      kind: "building",
      x: building.x,
      y: building.y,
      w: building.w,
      h: building.h,
      door: { x: building.door.x, y: building.door.y },
    };
    if (index >= 0) map.buildings[index] = nextBuilding;
    else map.buildings.push(nextBuilding);
  }
  const placeOverrides = new Map<string, TownMapDeltaPlace>();
  for (const place of patch.places ?? []) placeOverrides.set(place.id, place);
  const buildings: PlaceDef[] = map.buildings.map((building) => ({
    ...building,
    door: { ...building.door },
  }));
  const pois: PlaceDef[] = map.pois.map((poi) => ({
    ...poi,
    door: { ...poi.door },
  }));
  const merged: PlaceDef[] = [];
  for (const place of [...buildings, ...pois]) {
    const override = placeOverrides.get(place.id);
    if (override !== undefined) {
      merged.push({
        ...place,
        type: override.type,
        name: override.name,
        door: { ...override.door },
      });
    } else {
      merged.push(place);
    }
  }
  for (const override of placeOverrides.values()) {
    if (!merged.some((entry) => entry.id === override.id)) {
      const building = map.buildings.find((entry) => entry.id === override.id);
      if (building !== undefined) {
        merged.push({
          ...building,
          kind: "building",
          type: override.type,
          name: override.name,
          door: { ...override.door },
        });
      }
    }
  }
  map.places = merged;
  map.zones = computeTownZones(map.tiles, map.width, map.height);
}

/** Compact `map` event payload sent to clients on join. */
export function buildTownMapPayload(map: TownMap): Record<string, unknown> {
  const legend: Record<string, { name: string; label: string; zh: string; walkable: boolean; cost: number }> = {};
  for (const [code, entry] of Object.entries(TILE_LEGEND)) {
    legend[code] = {
      name: entry.name,
      label: entry.label,
      zh: entry.zh,
      walkable: entry.walkable,
      cost: entry.cost,
    };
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
    regions: map.regions.map((r) => ({ ...r })),
    river: { x0: map.river.x0, x1: map.river.x1 },
    bridge: { ...map.bridge },
  };
}
