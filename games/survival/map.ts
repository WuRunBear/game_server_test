/**
 * Deterministic island map, tile helpers, collision and spawn planning for the
 * survival validation game.
 *
 * Everything in this module is pure and deterministic: no shared mutable state,
 * no Math.random, no wall-clock time. The map is generated from a fixed seed.
 */
import { tideAtTick } from "./tide.js";
import { PORTAL_SAFE_DISTANCE } from "./portals.js";
import {
  ISLAND_LIFE_CONFIG,
  ISLAND_LIFE_ENABLED,
  ISLAND_TOWN_CONFIG,
  ISLAND_TOWN_ENABLED,
} from "./scenario-config.js";

// ---------------------------------------------------------------------------
// Environment configuration (read once at module load)
// ---------------------------------------------------------------------------

const DEFAULT_MAP_SEED = 0x15a1d0;
const DEFAULT_ISLET_SEED = 0x15a1e7;
const BASE_MAP_SIZE = 64;
const BASE_ISLET_SIZE = 32;
/** Minimum supported `SURVIVAL_WORLD_SCALE` (32x32 island, 16x16 islet). */
export const MIN_WORLD_SCALE = 0.5;
/**
 * Maximum supported `SURVIVAL_WORLD_SCALE` (512x512 island at scale 8,
 * 256x256 islet, ~327k map tiles and ~10k initial entities).
 */
export const MAX_WORLD_SCALE = 8;

function resolveWorldScale(): number {
  const raw = process.env.SURVIVAL_WORLD_SCALE;
  if (raw === undefined) return 1;
  const value = Number(raw);
  if (
    raw.trim() === "" ||
    !Number.isFinite(value) ||
    value < MIN_WORLD_SCALE ||
    value > MAX_WORLD_SCALE
  ) {
    throw new Error(
      `Invalid SURVIVAL_WORLD_SCALE: ${JSON.stringify(raw)} (expected a finite number in ${MIN_WORLD_SCALE}..${MAX_WORLD_SCALE})`,
    );
  }
  return value;
}

function resolveActiveRadius(): number {
  const raw = process.env.SURVIVAL_ACTIVE_RADIUS;
  if (raw === undefined) return Infinity;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid SURVIVAL_ACTIVE_RADIUS: ${JSON.stringify(raw)} (expected a finite number > 0)`,
    );
  }
  return value;
}

function resolveLodSectorSize(): number {
  const raw = process.env.SURVIVAL_LOD_SECTOR;
  if (raw === undefined) return Infinity;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid SURVIVAL_LOD_SECTOR: ${JSON.stringify(raw)} (expected a finite number > 0)`,
    );
  }
  return value;
}

function resolveLodRadius(activeRadius: number): number {
  const raw = process.env.SURVIVAL_LOD_RADIUS;
  if (raw === undefined) return Number.isFinite(activeRadius) ? activeRadius : 64;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid SURVIVAL_LOD_RADIUS: ${JSON.stringify(raw)} (expected a finite number > 0)`,
    );
  }
  return value;
}

function resolveLodLingerTicks(): number {
  const raw = process.env.SURVIVAL_LOD_LINGER_TICKS;
  if (raw === undefined) return 40;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `Invalid SURVIVAL_LOD_LINGER_TICKS: ${JSON.stringify(raw)} (expected a non-negative integer)`,
    );
  }
  return value;
}

function resolveSeed(name: string, raw: string | undefined, defaultValue: number): number {
  if (raw === undefined) return defaultValue;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid ${name}: ${JSON.stringify(raw)} (expected a non-negative safe integer)`,
    );
  }
  return value;
}

/** Uniform linear world scale factor from `SURVIVAL_WORLD_SCALE` (default 1). */
export const WORLD_SCALE = resolveWorldScale();

/**
 * Wildlife active-AI radius from `SURVIVAL_ACTIVE_RADIUS` (default Infinity =
 * disabled, every creature simulated every tick). When finite, a wildlife
 * creature is only simulated on ticks where at least one living player is in
 * the same space within this Euclidean distance.
 */
export const ACTIVE_RADIUS = resolveActiveRadius();

/**
 * Sector edge length for the `ActivityGrid`-based wildlife LOD from
 * `SURVIVAL_LOD_SECTOR` (default Infinity = sector LOD disabled, legacy
 * behavior). When finite, wildlife activity is derived from per-space
 * `ActivityGrid` sectors marked by living players within `LOD_RADIUS` with
 * `LOD_LINGER_TICKS` hysteresis instead of the exact active-radius check.
 */
export const LOD_SECTOR_SIZE = resolveLodSectorSize();
/** Active radius for sector LOD from `SURVIVAL_LOD_RADIUS` (default: ACTIVE_RADIUS when finite, else 64). */
export const LOD_RADIUS = resolveLodRadius(ACTIVE_RADIUS);
/** Hysteresis ticks for sector LOD from `SURVIVAL_LOD_LINGER_TICKS` (default 40). */
export const LOD_LINGER_TICKS = resolveLodLingerTicks();

export const MAP_WIDTH = ISLAND_TOWN_ENABLED
  ? ISLAND_TOWN_CONFIG.mapSize
  : ISLAND_LIFE_ENABLED
    ? ISLAND_LIFE_CONFIG.mapSize
    : Math.max(32, Math.round(BASE_MAP_SIZE * WORLD_SCALE));
export const MAP_HEIGHT = MAP_WIDTH;
export const MAP_SEED = ISLAND_TOWN_ENABLED
  ? ISLAND_TOWN_CONFIG.seed
  : ISLAND_LIFE_ENABLED
    ? ISLAND_LIFE_CONFIG.seed
    : resolveSeed(
        "SURVIVAL_MAP_SEED",
        process.env.SURVIVAL_MAP_SEED,
        DEFAULT_MAP_SEED,
      );

export const ISLET_WIDTH = Math.max(16, Math.round(BASE_ISLET_SIZE * WORLD_SCALE));
export const ISLET_HEIGHT = ISLET_WIDTH;
export const ISLET_SEED = resolveSeed(
  "SURVIVAL_ISLET_SEED",
  process.env.SURVIVAL_ISLET_SEED,
  DEFAULT_ISLET_SEED,
);

/** Area relative to the original 64x64 default island (1 at scale 1). */
export const DEFAULT_AREA_SCALE = (MAP_WIDTH * MAP_HEIGHT) / (BASE_MAP_SIZE * BASE_MAP_SIZE);
/** Area relative to the original 32x32 islet (1 at scale 1). */
export const ISLET_AREA_SCALE = (ISLET_WIDTH * ISLET_HEIGHT) / (BASE_ISLET_SIZE * BASE_ISLET_SIZE);

export const TILE_WATER = 0;
export const TILE_SAND = 1;
export const TILE_GRASS = 2;
export const TILE_FOREST = 3;
export const TILE_ROCK = 4;

export type TileType = 0 | 1 | 2 | 3 | 4;

export const DEFAULT_SPACE = "default";
export const ISLET_SPACE = "islet";
export const SPACE_IDS: readonly string[] = Object.freeze([DEFAULT_SPACE, ISLET_SPACE]);
/** Chinese display name of the main island in the island-town scenario. */
export const ISLAND_TOWN_SPACE_NAME = "希望岛";
/** Chinese display name of the main island in the island-life scenario. */
export const ISLAND_LIFE_SPACE_NAME = "希望岛";
const SCENARIO_MAP_ENABLED = ISLAND_TOWN_ENABLED || ISLAND_LIFE_ENABLED;
/** Chinese display labels for map payloads. */
export const SPACE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  [DEFAULT_SPACE]: SCENARIO_MAP_ENABLED ? ISLAND_TOWN_SPACE_NAME : "主岛",
  [ISLET_SPACE]: "副岛",
});
export const SPACE_LABELS = SPACE_NAMES;
export const PLAYER_RADIUS = 0.3;

export const BIOMES: Readonly<Record<string, string>> = Object.freeze({
  "0": "water",
  "1": "sand",
  "2": "grass",
  "3": "forest",
  "4": "rock",
});

export interface IslandMap {
  readonly width: number;
  readonly height: number;
  /** Row-major tile ids: y * width + x. */
  readonly tiles: TileType[];
}

export type SurvivalMap = IslandMap;

export interface Vec2 {
  x: number;
  y: number;
}

export interface MapPayload {
  space: string;
  name: string;
  width: number;
  height: number;
  tiles: number[];
  biomes: Record<string, string>;
  /** Row-major tile indices of tide-floodable sand tiles (sorted ascending). */
  floodable: number[];
}

/** Fraction of sand tiles selected as tide-floodable by coordinate hash. */
export const TIDE_FLOODABLE_RATIO = 0.42;
const TIDE_FLOOD_SEED = 0x71de;

// ---------------------------------------------------------------------------
// Deterministic PRNG / hash / value noise
// ---------------------------------------------------------------------------

/** Mulberry32 seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 32-bit integer hash of a few inputs, returned as uint32. */
export function hash32(...values: number[]): number {
  let h = 0x9e3779b9;
  for (const value of values) {
    h = (h ^ Math.imul(value | 0, 0x85ebca6b)) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  }
  h ^= h >>> 16;
  return h >>> 0;
}

/** Allocation-free equivalent of hash32(a, b, c). */
function hash3(a: number, b: number, c: number): number {
  let h = 0x9e3779b9;
  h = (h ^ Math.imul(a | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ Math.imul(b | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ Math.imul(c | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function hash2(seed: number, x: number, y: number): number {
  let h = (seed ^ Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function valueNoise(seed: number, x: number, y: number, scale: number): number {
  const gx = x / scale;
  const gy = y / scale;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const tx = smoothstep(gx - x0);
  const ty = smoothstep(gy - y0);
  const v00 = hash2(seed, x0, y0);
  const v10 = hash2(seed, x0 + 1, y0);
  const v01 = hash2(seed, x0, y0 + 1);
  const v11 = hash2(seed, x0 + 1, y0 + 1);
  const top = v00 * (1 - tx) + v10 * tx;
  const bottom = v01 * (1 - tx) + v11 * tx;
  return top * (1 - ty) + bottom * ty;
}

// ---------------------------------------------------------------------------
// Map generation
// ---------------------------------------------------------------------------

/**
 * Generate the deterministic island (64x64 at scale 1): water border, a
 * noise-shaped coastline, a sand beach ring, and grass/forest/rock interior
 * biomes. Geometry scales with the map dimensions.
 */
export function generateMap(seed: number = MAP_SEED): IslandMap {
  if (ISLAND_TOWN_ENABLED) {
    return generateIslandTownMap(seed, ISLAND_TOWN_CONFIG.mapSize);
  }
  if (ISLAND_LIFE_ENABLED) {
    return generateIslandLifeMap(seed, ISLAND_LIFE_CONFIG.mapSize);
  }
  const width = MAP_WIDTH;
  const height = MAP_HEIGHT;
  const factor = Math.min(width, height) / BASE_MAP_SIZE;
  const tiles: TileType[] = new Array(width * height);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let tile: TileType;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        tile = TILE_WATER;
      } else {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        const coastNoise = valueNoise(seed ^ 0x1111, x, y, 13 * factor);
        const shoreNoise = valueNoise(seed ^ 0x2222, x, y, 7 * factor);
        const mountainNoise = valueNoise(seed ^ 0x3333, x, y, 9 * factor);

        const edgeRadius = (25.5 + (coastNoise - 0.5) * 9) * factor;
        const radial = dist / edgeRadius;
        if (radial > 1) {
          tile = TILE_WATER;
        } else if (radial > 0.84 + (shoreNoise - 0.5) * 0.1) {
          tile = TILE_SAND;
        } else {
          const elevation = mountainNoise * 0.85 + (1 - radial) * 0.25;
          const moisture = shoreNoise * 0.65 + coastNoise * 0.35;
          if (elevation > 0.72) {
            tile = TILE_ROCK;
          } else if (moisture > 0.56) {
            tile = TILE_FOREST;
          } else {
            tile = TILE_GRASS;
          }
        }
      }
      tiles[y * width + x] = tile;
    }
  }

  return { width, height, tiles };
}

/**
 * Generate the deterministic island-town scenario island: a square map with a
 * water border, a two-lobed wavy coastline, a small carved bay, a sand beach
 * ring, a guaranteed central grass clearing for the settlement and surrounding
 * grass/forest/rock interior. Uses only the five survival tile ids and is
 * distinct from the original `generateMap` layout.
 */
export function generateIslandTownMap(
  seed: number = MAP_SEED,
  size: number = ISLAND_TOWN_CONFIG.mapSize,
): IslandMap {
  const width = size;
  const height = size;
  const factor = Math.min(width, height) / BASE_MAP_SIZE;
  const tiles: TileType[] = new Array(width * height);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const clearingRadius = 9 * factor;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let tile: TileType;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        tile = TILE_WATER;
      } else {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        const angle = Math.atan2(dy, dx);
        const coastNoise = valueNoise(seed ^ 0x51c0, x, y, 11 * factor);
        const shoreNoise = valueNoise(seed ^ 0x52e1, x, y, 6 * factor);
        const landNoise = valueNoise(seed ^ 0x53a2, x, y, 8 * factor);
        const bayNoise = valueNoise(seed ^ 0x54b3, x, y, 9 * factor);
        const lobes =
          1 + 0.14 * Math.cos(2 * angle + 0.7) + 0.07 * Math.sin(3 * angle - 0.4);
        const edgeRadius = (24.5 + (coastNoise - 0.5) * 11) * factor * lobes;
        const radial = dist / edgeRadius;
        const bay =
          radial > 0.5 && bayNoise > 0.66
            ? Math.min(0.35, (bayNoise - 0.66) * 4 * (radial - 0.5))
            : 0;
        if (radial > 1 - bay) {
          tile = TILE_WATER;
        } else if (dist <= clearingRadius) {
          tile = TILE_GRASS;
        } else if (radial > 0.84 + (shoreNoise - 0.5) * 0.1) {
          tile = TILE_SAND;
        } else {
          const elevation = landNoise * 0.8 + (1 - radial) * 0.3;
          const moisture = shoreNoise * 0.6 + coastNoise * 0.25 + landNoise * 0.15;
          if (elevation > 0.72) {
            tile = TILE_ROCK;
          } else if (moisture > 0.56) {
            tile = TILE_FOREST;
          } else {
            tile = TILE_GRASS;
          }
        }
      }
      tiles[y * width + x] = tile;
    }
  }

  return { width, height, tiles };
}

/**
 * Generate the deterministic island-life scenario map. Shares the clean
 * two-lobed island generator with the island-town scenario so both scenarios
 * use the same named island (`希望岛`) while keeping independent configs.
 */
export function generateIslandLifeMap(
  seed: number = MAP_SEED,
  size: number = ISLAND_LIFE_CONFIG.mapSize,
): IslandMap {
  return generateIslandTownMap(seed, size);
}

/**
 * Generate the deterministic secondary islet (32x32 at scale 1): water border,
 * noise-shaped coastline, sand beach ring and grass/forest/rock interior.
 * Geometry scales with the map dimensions.
 */
export function generateIsletMap(seed: number = ISLET_SEED): IslandMap {
  const width = ISLET_WIDTH;
  const height = ISLET_HEIGHT;
  const factor = Math.min(width, height) / BASE_ISLET_SIZE;
  const tiles: TileType[] = new Array(width * height);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let tile: TileType;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        tile = TILE_WATER;
      } else {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        const coastNoise = valueNoise(seed ^ 0x1111, x, y, 7 * factor);
        const shoreNoise = valueNoise(seed ^ 0x2222, x, y, 4 * factor);
        const mountainNoise = valueNoise(seed ^ 0x3333, x, y, 5 * factor);

        const edgeRadius = (14.0 + (coastNoise - 0.5) * 4.0) * factor;
        const radial = dist / edgeRadius;
        if (radial > 1) {
          tile = TILE_WATER;
        } else if (radial > 0.84 + (shoreNoise - 0.5) * 0.1) {
          tile = TILE_SAND;
        } else {
          const elevation = mountainNoise * 0.85 + (1 - radial) * 0.25;
          const moisture = shoreNoise * 0.65 + coastNoise * 0.35;
          if (elevation > 0.68) {
            tile = TILE_ROCK;
          } else if (moisture > 0.54) {
            tile = TILE_FOREST;
          } else {
            tile = TILE_GRASS;
          }
        }
      }
      tiles[y * width + x] = tile;
    }
  }

  return { width, height, tiles };
}

/** The fixed survival island map (read-only data; never mutated). */
export const SURVIVAL_MAP: IslandMap = generateMap(MAP_SEED);

/** The fixed 32x32 secondary islet map (read-only data; never mutated). */
export const ISLET_MAP: IslandMap = generateIsletMap(ISLET_SEED);

/** Map for a space name; undefined for unknown spaces. */
export function getSpaceMap(space: string): IslandMap | undefined {
  if (space === DEFAULT_SPACE) return SURVIVAL_MAP;
  if (space === ISLET_SPACE) return ISLET_MAP;
  return undefined;
}

/**
 * Resolve the map for a space, falling back to the default island for
 * pre-existing/unknown spaces so old entities keep working.
 */
export function resolveSpaceMap(space: string): IslandMap {
  return getSpaceMap(space) ?? SURVIVAL_MAP;
}

/** Deterministic per-space base seed for planning/spawning. */
export function spaceSeed(space: string): number {
  return space === ISLET_SPACE ? ISLET_SEED : MAP_SEED;
}

interface CachedMapPayloadData {
  readonly tiles: readonly TileType[];
  readonly floodable: readonly number[];
}

const mapPayloadCache = new WeakMap<IslandMap, CachedMapPayloadData>();

function mapPayloadData(map: IslandMap): CachedMapPayloadData {
  const cached = mapPayloadCache.get(map);
  if (cached !== undefined) return cached;
  const floodable: number[] = [];
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (isTideFloodableTile(tx, ty, tile)) floodable.push(ty * map.width + tx);
    }
  }
  const data: CachedMapPayloadData = { tiles: map.tiles, floodable };
  mapPayloadCache.set(map, data);
  return data;
}

/**
 * Build a fresh JSON-ready map event payload. Accepts either a map (with
 * optional space) or a space name; defaults to the default island. The
 * underlying tiles/floodable lists are cached per immutable map object and
 * copied into the returned payload so callers still get fresh arrays.
 */
export function buildMapPayload(
  mapOrSpace?: IslandMap | string,
  space?: string,
): MapPayload {
  let map: IslandMap;
  let resolvedSpace: string;
  if (typeof mapOrSpace === "string") {
    resolvedSpace = mapOrSpace;
    map = resolveSpaceMap(resolvedSpace);
  } else {
    map = mapOrSpace ?? SURVIVAL_MAP;
    if (space !== undefined) {
      resolvedSpace = space;
    } else if (map === ISLET_MAP) {
      resolvedSpace = ISLET_SPACE;
    } else {
      resolvedSpace = DEFAULT_SPACE;
    }
  }
  const data = mapPayloadData(map);
  return {
    space: resolvedSpace,
    name: SPACE_NAMES[resolvedSpace] ?? resolvedSpace,
    width: map.width,
    height: map.height,
    tiles: [...data.tiles],
    biomes: { ...BIOMES },
    floodable: [...data.floodable],
  };
}

// ---------------------------------------------------------------------------
// Tile queries
// ---------------------------------------------------------------------------

export function tileKey(tx: number, ty: number): string {
  return `${tx},${ty}`;
}

export function tileKeyAtPosition(x: number, y: number): string {
  return tileKey(Math.floor(x), Math.floor(y));
}

export function inBounds(map: IslandMap, tx: number, ty: number): boolean {
  return tx >= 0 && ty >= 0 && tx < map.width && ty < map.height;
}

/** Tile at integer tile coordinates; out of bounds reads as water. */
export function tileAt(map: IslandMap, tx: number, ty: number): TileType {
  if (!inBounds(map, tx, ty)) return TILE_WATER;
  return map.tiles[ty * map.width + tx] as TileType;
}

/** Tile containing continuous coordinates (x, y); out of bounds reads as water. */
export function tileAtPosition(map: IslandMap, x: number, y: number): TileType {
  return tileAt(map, Math.floor(x), Math.floor(y));
}

export function isTileWalkable(map: IslandMap, tx: number, ty: number): boolean {
  return inBounds(map, tx, ty) && tileAt(map, tx, ty) !== TILE_WATER;
}

/**
 * Whether tile (tx, ty) is a sand tile that floods during high tide. The
 * selection is a fixed-seed deterministic coordinate hash independent of the
 * concrete map (only sand tiles can ever be floodable).
 */
export function isTideFloodableTile(tx: number, ty: number, tile: number): boolean {
  if (tile !== TILE_SAND) return false;
  return hash3(tx, ty, TIDE_FLOOD_SEED) / 4294967296 < TIDE_FLOODABLE_RATIO;
}

function isTileTideFloodedWithHigh(
  map: IslandMap,
  tx: number,
  ty: number,
  highTide: boolean,
): boolean {
  if (!highTide) return false;
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  const tile = map.tiles[ty * map.width + tx] as TileType;
  if (tile !== TILE_SAND) return false;
  return hash3(tx, ty, TIDE_FLOOD_SEED) / 4294967296 < TIDE_FLOODABLE_RATIO;
}

/** Whether tile (tx, ty) is flooded by the tide at `tick`. */
export function isTileTideFloodedAt(
  map: IslandMap,
  tx: number,
  ty: number,
  tick: number,
): boolean {
  return isTileTideFloodedWithHigh(map, tx, ty, tideAtTick(tick).level === "high");
}

/** Tile walkability including water, bounds and high-tide flooding at `tick`. */
export function isTileWalkableAtTime(
  map: IslandMap,
  tx: number,
  ty: number,
  tick: number,
): boolean {
  if (!isTileWalkable(map, tx, ty)) return false;
  if (tideAtTick(tick).level !== "high") return true;
  return !isTileTideFloodedWithHigh(map, tx, ty, true);
}

// Unit sample directions matching the original 9-point circle offsets, in the
// same order: center, ±x, ±y, then the four diagonals.
const SAMPLE_DX: readonly number[] = [
  0,
  1,
  -1,
  0,
  0,
  Math.SQRT1_2,
  -Math.SQRT1_2,
  Math.SQRT1_2,
  -Math.SQRT1_2,
];
const SAMPLE_DY: readonly number[] = [
  0,
  0,
  0,
  1,
  -1,
  Math.SQRT1_2,
  Math.SQRT1_2,
  -Math.SQRT1_2,
  -Math.SQRT1_2,
];

function isPositionWaterFree(
  map: IslandMap,
  x: number,
  y: number,
  radius: number,
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x - radius < 0 || y - radius < 0 || x + radius > map.width || y + radius > map.height) {
    return false;
  }
  if (radius <= 0) return tileAtPosition(map, x, y) !== TILE_WATER;
  for (let i = 0; i < 9; i += 1) {
    const ox = radius * (SAMPLE_DX[i] as number);
    const oy = radius * (SAMPLE_DY[i] as number);
    if (tileAtPosition(map, x + ox, y + oy) === TILE_WATER) return false;
  }
  return true;
}

/**
 * Whether an entity of `radius` can occupy continuous position (x, y): inside
 * map bounds and all sampled points of its circle on non-water tiles.
 */
export function isPositionWalkable(
  map: IslandMap,
  x: number,
  y: number,
  radius: number = PLAYER_RADIUS,
): boolean {
  return isPositionWaterFree(map, x, y, radius);
}

/**
 * Position walkability including high-tide flooding: sampled points must be
 * non-water and not tide-flooded at `tick`. `isWalkableAtTime` is the
 * position-based alias used by commands/movement.
 */
function isPositionTideSafeWithHigh(
  map: IslandMap,
  x: number,
  y: number,
  radius: number,
  highTide: boolean,
): boolean {
  if (!highTide) return true;
  if (radius <= 0) {
    return !isTileTideFloodedWithHigh(map, Math.floor(x), Math.floor(y), true);
  }
  for (let i = 0; i < 9; i += 1) {
    const tx = Math.floor(x + radius * (SAMPLE_DX[i] as number));
    const ty = Math.floor(y + radius * (SAMPLE_DY[i] as number));
    if (isTileTideFloodedWithHigh(map, tx, ty, true)) return false;
  }
  return true;
}

export function isPositionWalkableAtTime(
  map: IslandMap,
  x: number,
  y: number,
  radius: number = PLAYER_RADIUS,
  tick: number = 0,
): boolean {
  if (!isPositionWaterFree(map, x, y, radius)) return false;
  return isPositionTideSafeWithHigh(map, x, y, radius, tideAtTick(tick).level === "high");
}

/** Entity-position walkability check at a given tick (water + tide). */
export function isWalkableAtTime(
  map: IslandMap,
  x: number,
  y: number,
  tick: number,
  radius: number = PLAYER_RADIUS,
): boolean {
  return isPositionWalkableAtTime(map, x, y, radius, tick);
}

function positionTouchesFloodWithHigh(
  map: IslandMap,
  x: number,
  y: number,
  radius: number,
  highTide: boolean,
): boolean {
  if (!highTide) return false;
  if (radius <= 0) {
    return isTileTideFloodedWithHigh(map, Math.floor(x), Math.floor(y), true);
  }
  for (let i = 0; i < 9; i += 1) {
    const tx = Math.floor(x + radius * (SAMPLE_DX[i] as number));
    const ty = Math.floor(y + radius * (SAMPLE_DY[i] as number));
    if (isTileTideFloodedWithHigh(map, tx, ty, true)) return true;
  }
  return false;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function scaledDistance(base: number): number {
  return Math.max(base, Math.round(base * WORLD_SCALE));
}

/** Clamp a starting position inside the map bounds for an entity of `radius`. */
export function clampToMap(
  map: IslandMap,
  x: number,
  y: number,
  radius: number = PLAYER_RADIUS,
): Vec2 {
  const safeX = clamp(Number.isFinite(x) ? x : 0, radius, map.width - radius);
  const safeY = clamp(Number.isFinite(y) ? y : 0, radius, map.height - radius);
  return { x: safeX, y: safeY };
}

/**
 * Whether a single step from (fromX, fromY) to (toX, toY) is allowed by the
 * map/tide collision rules (water, bounds, high-tide flooding with the flood
 * escape rule for an entity already standing in shallow flood).
 */
export function canStepOnto(
  map: IslandMap,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  radius: number = PLAYER_RADIUS,
  tick: number = 0,
): boolean {
  const highTide = tideAtTick(tick).level === "high";
  if (
    isPositionWaterFree(map, toX, toY, radius) &&
    isPositionTideSafeWithHigh(map, toX, toY, radius, highTide)
  ) {
    return true;
  }
  const start = clampToMap(map, fromX, fromY, radius);
  const startWaterFree = isPositionWaterFree(map, start.x, start.y, radius);
  const escapingFlood =
    highTide &&
    !(startWaterFree && isPositionTideSafeWithHigh(map, start.x, start.y, radius, highTide)) &&
    startWaterFree &&
    positionTouchesFloodWithHigh(map, start.x, start.y, radius, highTide);
  if (escapingFlood) return isPositionWaterFree(map, toX, toY, radius);
  return false;
}

/**
 * Move a point by (dx, dy) with grid collision: try the full step; when blocked
 * try X-only then Y-only sliding; otherwise stay. Positions are clamped inside
 * the map bounds.
 *
 * From `tick` (default 0, low tide) onward, high-tide flooded sand tiles are
 * blocked like water for entities on dry land. Escape rule: an entity whose
 * current circle already touches a flooded tile (e.g. the tide rose under it)
 * may keep moving as long as the destination stays inside bounds and off deep
 * water, so it can walk out instead of being trapped. It can never walk from
 * dry land into a flooded tile.
 */
export function moveWithCollision(
  map: IslandMap,
  x: number,
  y: number,
  dx: number,
  dy: number,
  radius: number = PLAYER_RADIUS,
  tick: number = 0,
): Vec2 {
  const start = clampToMap(map, x, y, radius);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return start;
  if (dx === 0 && dy === 0) return start;

  const { x: safeX, y: safeY } = start;
  const canOccupy = (nx: number, ny: number): boolean =>
    canStepOnto(map, safeX, safeY, nx, ny, radius, tick);

  const targetX = safeX + dx;
  const targetY = safeY + dy;
  if (canOccupy(targetX, targetY)) {
    return { x: targetX, y: targetY };
  }
  if (dx !== 0 && canOccupy(targetX, safeY)) {
    return { x: targetX, y: safeY };
  }
  if (dy !== 0 && canOccupy(safeX, targetY)) {
    return { x: safeX, y: targetY };
  }
  return start;
}

// ---------------------------------------------------------------------------
// Water lookup
// ---------------------------------------------------------------------------

/**
 * Euclidean distance from (x, y) to the closest water tile square. Returns
 * Infinity when the map has no water.
 */
export function nearestWaterDistance(map: IslandMap, x: number, y: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return Infinity;
  let best = Infinity;
  for (let ty = 0; ty < map.height; ty += 1) {
    const rowOffset = ty * map.width;
    for (let tx = 0; tx < map.width; tx += 1) {
      if (map.tiles[rowOffset + tx] !== TILE_WATER) continue;
      const closestX = Math.min(Math.max(x, tx), tx + 1);
      const closestY = Math.min(Math.max(y, ty), ty + 1);
      const dx = x - closestX;
      const dy = y - closestY;
      const d = Math.hypot(dx, dy);
      if (d < best) best = d;
    }
  }
  return best;
}

export function hasWaterWithin(
  map: IslandMap,
  x: number,
  y: number,
  radius: number,
): boolean {
  return nearestWaterDistance(map, x, y) <= radius;
}

// ---------------------------------------------------------------------------
// Spawn points
// ---------------------------------------------------------------------------

/** Nearest walkable tile to (targetTx, targetTy), deterministic tie-break. */
export function findSpawnTile(
  map: IslandMap,
  targetTx: number = Math.floor(map.width / 2),
  targetTy: number = Math.floor(map.height / 2),
): { tx: number; ty: number } {
  let bestTx = -1;
  let bestTy = -1;
  let bestDistance = Infinity;
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      if (!isTileWalkable(map, tx, ty)) continue;
      const dx = tx - targetTx;
      const dy = ty - targetTy;
      const d = dx * dx + dy * dy;
      if (
        d < bestDistance ||
        (d === bestDistance && (ty < bestTy || (ty === bestTy && tx < bestTx)))
      ) {
        bestDistance = d;
        bestTx = tx;
        bestTy = ty;
      }
    }
  }
  if (bestTx < 0) throw new Error("findSpawnTile: map has no walkable tiles");
  return { tx: bestTx, ty: bestTy };
}

const spawnCenterCache = new WeakMap<IslandMap, Vec2>();

/** Center of the island spawn tile in continuous tile coordinates. */
export function spawnCenter(map: IslandMap = SURVIVAL_MAP): Vec2 {
  const cached = spawnCenterCache.get(map);
  if (cached !== undefined) return { x: cached.x, y: cached.y };
  const tile = findSpawnTile(map);
  const center = { x: tile.tx + 0.5, y: tile.ty + 0.5 };
  spawnCenterCache.set(map, center);
  return { x: center.x, y: center.y };
}

/**
 * Deterministic ring/spiral offset for player index N (integer tile offset).
 * Index 0 is the center, index 1..8 the first ring, etc.
 */
export function playerSpawnOffset(index: number): Vec2 {
  if (!Number.isInteger(index) || index <= 0) return { x: 0, y: 0 };
  let remaining = index - 1;
  let ring = 1;
  while (remaining >= 8 * ring) {
    remaining -= 8 * ring;
    ring += 1;
  }
  const sideLength = 2 * ring;
  const side = Math.floor(remaining / sideLength);
  const k = remaining % sideLength;
  if (side === 0) return { x: -ring + k, y: -ring };
  if (side === 1) return { x: ring, y: -ring + k };
  if (side === 2) return { x: ring - k, y: ring };
  return { x: -ring, y: ring - k };
}

function nearestWalkableCenter(map: IslandMap, x: number, y: number): Vec2 {
  let best: Vec2 = { x: 0.5, y: 0.5 };
  let bestDistance = Infinity;
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      if (!isTileWalkable(map, tx, ty)) continue;
      if (isTideFloodableTile(tx, ty, tileAt(map, tx, ty))) continue;
      const cx = tx + 0.5;
      const cy = ty + 0.5;
      const d = (cx - x) * (cx - x) + (cy - y) * (cy - y);
      if (d < bestDistance) {
        bestDistance = d;
        best = { x: cx, y: cy };
      }
    }
  }
  return best;
}

/** Walkable deterministic spawn position for the Nth player (never a floodable tile). */
export function playerSpawnPosition(map: IslandMap, index: number): Vec2 {
  const base = spawnCenter(map);
  const offset = playerSpawnOffset(index);
  const desired = { x: base.x + offset.x, y: base.y + offset.y };
  const desiredTile = tileAtPosition(map, desired.x, desired.y);
  if (
    isPositionWalkable(map, desired.x, desired.y, PLAYER_RADIUS) &&
    !isTideFloodableTile(Math.floor(desired.x), Math.floor(desired.y), desiredTile)
  ) {
    return desired;
  }
  return nearestWalkableCenter(map, desired.x, desired.y);
}

/** Deterministic islet spawn position (walkable, non-floodable, near center). */
export function findIsletSpawnPoint(): Vec2 {
  return playerSpawnPosition(ISLET_MAP, 0);
}

/**
 * Whether a position circle is on land and does not touch any tide-floodable
 * sand tile (safe at high tide as well as low tide).
 */
export function isPositionSafeFromTide(
  map: IslandMap,
  x: number,
  y: number,
  radius: number = PLAYER_RADIUS,
): boolean {
  if (!isPositionWaterFree(map, x, y, radius)) return false;
  if (radius <= 0) {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    return !isTideFloodableTile(tx, ty, tileAt(map, tx, ty));
  }
  for (let i = 0; i < 9; i += 1) {
    const tx = Math.floor(x + radius * (SAMPLE_DX[i] as number));
    const ty = Math.floor(y + radius * (SAMPLE_DY[i] as number));
    if (isTideFloodableTile(tx, ty, tileAt(map, tx, ty))) return false;
  }
  return true;
}

export interface SafeTileOptions {
  /** Points that the tile center must stay at least minDistance away from. */
  avoid?: ReadonlyArray<{ x: number; y: number; minDistance: number }>;
  excludeTiles?: ReadonlySet<string>;
  maxDistance?: number;
}

type AvoidPoint = { x: number; y: number; minDistance: number };

/**
 * Build a uniform-grid checker for `avoid` points so large avoid lists (up to
 * ~10k entities during large-world spawn placement) stay O(1) per candidate.
 * Small lists use the simple loop (same `Math.hypot < minDistance` semantics).
 */
function buildAvoidChecker(avoid: readonly AvoidPoint[] | undefined): ((x: number, y: number) => boolean) | null {
  if (avoid === undefined || avoid.length === 0) return null;
  if (avoid.length <= 8) {
    return (x: number, y: number): boolean => {
      for (const point of avoid) {
        if (Math.hypot(x - point.x, y - point.y) < point.minDistance) return true;
      }
      return false;
    };
  }
  let maxMinDistance = 0;
  for (const point of avoid) {
    if (point.minDistance > maxMinDistance) maxMinDistance = point.minDistance;
  }
  if (!(maxMinDistance > 0)) return () => false;
  const cellSize = maxMinDistance;
  const cells = new Map<string, AvoidPoint[]>();
  for (const point of avoid) {
    const key = `${Math.floor(point.x / cellSize)},${Math.floor(point.y / cellSize)}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = [];
      cells.set(key, cell);
    }
    cell.push(point);
  }
  return (x: number, y: number): boolean => {
    const cx = Math.floor(x / cellSize);
    const cy = Math.floor(y / cellSize);
    for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
      for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
        const cell = cells.get(`${gx},${gy}`);
        if (cell === undefined) continue;
        for (const point of cell) {
          if (Math.hypot(x - point.x, y - point.y) < point.minDistance) return true;
        }
      }
    }
    return false;
  };
}

/**
 * Deterministic nearest walkable, non-floodable tile center to (nearX, nearY)
 * where a player-sized circle is safe from tide flooding. Tie-breaks row-major.
 */
export function findSafeTileCenter(
  map: IslandMap,
  nearX: number,
  nearY: number,
  options: SafeTileOptions = {},
): Vec2 {
  let best: Vec2 | null = null;
  let bestDistance = Infinity;
  const maxDistance = options.maxDistance;
  if (maxDistance !== undefined && maxDistance < 0) {
    throw new Error("findSafeTileCenter: no safe tile found");
  }
  // Candidate centers outside maxDistance can never win; bounding the scan
  // preserves row-major tie-breaking because the visit order is unchanged.
  let minTx = 0;
  let maxTx = map.width - 1;
  let minTy = 0;
  let maxTy = map.height - 1;
  if (maxDistance !== undefined) {
    minTx = Math.max(0, Math.floor(nearX - maxDistance - 2));
    maxTx = Math.min(map.width - 1, Math.ceil(nearX + maxDistance + 2));
    minTy = Math.max(0, Math.floor(nearY - maxDistance - 2));
    maxTy = Math.min(map.height - 1, Math.ceil(nearY + maxDistance + 2));
  }
  const excludeTiles = options.excludeTiles;
  const avoidBlocked = buildAvoidChecker(options.avoid);
  for (let ty = minTy; ty <= maxTy; ty += 1) {
    const rowOffset = ty * map.width;
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      const tile = map.tiles[rowOffset + tx] as TileType;
      if (tile === TILE_WATER) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      if (excludeTiles?.has(tileKey(tx, ty))) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      const dx = x - nearX;
      const dy = y - nearY;
      const d = dx * dx + dy * dy;
      if (!(d < bestDistance)) continue;
      if (maxDistance !== undefined && Math.sqrt(d) > maxDistance) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      if (avoidBlocked !== null && avoidBlocked(x, y)) continue;
      bestDistance = d;
      best = { x, y };
    }
  }
  if (!best) throw new Error("findSafeTileCenter: no safe tile found");
  return best;
}

export interface PortalPlacement {
  sourceSpace: string;
  sourceX: number;
  sourceY: number;
  targetSpace: string;
  targetX: number;
  targetY: number;
}

let portalSpawnCache: readonly PortalPlacement[] | null = null;

/**
 * Deterministic portal placements for a fresh world: one portal in each space,
 * with landing targets walkable and non-floodable at least PORTAL_SAFE_DISTANCE
 * from the destination portal. The placements are pure per module config and
 * memoized so large maps do not rescan them at module load and world creation.
 */
export function getPortalSpawns(): PortalPlacement[] {
  if (portalSpawnCache !== null) {
    return portalSpawnCache.map((placement) => ({ ...placement }));
  }
  const linear = WORLD_SCALE;
  const defaultSpawn = playerSpawnPosition(SURVIVAL_MAP, 0);
  const isletSpawn = findIsletSpawnPoint();
  const defaultPortal = findSafeTileCenter(
    SURVIVAL_MAP,
    defaultSpawn.x + 6 * linear,
    defaultSpawn.y,
    { avoid: [{ x: defaultSpawn.x, y: defaultSpawn.y, minDistance: 4 * linear }] },
  );
  const isletPortal = findSafeTileCenter(
    ISLET_MAP,
    isletSpawn.x + 3 * linear,
    isletSpawn.y,
    { avoid: [{ x: isletSpawn.x, y: isletSpawn.y, minDistance: PORTAL_SAFE_DISTANCE }] },
  );
  const isletLanding = findSafeTileCenter(
    ISLET_MAP,
    isletSpawn.x,
    isletSpawn.y,
    {
      avoid: [{
        x: isletPortal.x,
        y: isletPortal.y,
        minDistance: PORTAL_SAFE_DISTANCE,
      }],
    },
  );
  const defaultLanding = findSafeTileCenter(
    SURVIVAL_MAP,
    defaultSpawn.x,
    defaultSpawn.y,
    {
      avoid: [{
        x: defaultPortal.x,
        y: defaultPortal.y,
        minDistance: PORTAL_SAFE_DISTANCE,
      }],
    },
  );
  const placements: PortalPlacement[] = [
    {
      sourceSpace: DEFAULT_SPACE,
      sourceX: defaultPortal.x,
      sourceY: defaultPortal.y,
      targetSpace: ISLET_SPACE,
      targetX: isletLanding.x,
      targetY: isletLanding.y,
    },
    {
      sourceSpace: ISLET_SPACE,
      sourceX: isletPortal.x,
      sourceY: isletPortal.y,
      targetSpace: DEFAULT_SPACE,
      targetX: defaultLanding.x,
      targetY: defaultLanding.y,
    },
  ];
  portalSpawnCache = placements;
  return placements.map((placement) => ({ ...placement }));
}

/**
 * Deterministic trader spawn for the default space: a walkable, non-floodable
 * tile center near the default spawn but away from the spawn tile itself and
 * the default portal. Kept separate from initial resources/wildlife so those
 * planners stay unchanged; `onCreate` additionally checks existing entities.
 */
export function getTraderSpawn(): Vec2 {
  const linear = WORLD_SCALE;
  const defaultSpawn = playerSpawnPosition(SURVIVAL_MAP, 0);
  const defaultPortal = getPortalSpawns()[0]!;
  return findSafeTileCenter(SURVIVAL_MAP, defaultSpawn.x, defaultSpawn.y - 4 * linear, {
    avoid: [
      { x: defaultSpawn.x, y: defaultSpawn.y, minDistance: 2.5 * linear },
      {
        x: defaultPortal.sourceX,
        y: defaultPortal.sourceY,
        minDistance: PORTAL_SAFE_DISTANCE,
      },
    ],
    maxDistance: 5 * linear,
  });
}

/**
 * Tile keys whose centers lie within `radius` of any of `positions`. Used to
 * keep resource/wildlife spawns away from portals.
 */
export function tilesNearPositions(
  map: IslandMap,
  positions: ReadonlyArray<Vec2>,
  radius: number,
): Set<string> {
  const result = new Set<string>();
  if (positions.length === 0) return result;
  for (const pos of positions) {
    const minTx = Math.max(0, Math.floor(pos.x - radius - 1));
    const maxTx = Math.min(map.width - 1, Math.floor(pos.x + radius + 1));
    const minTy = Math.max(0, Math.floor(pos.y - radius - 1));
    const maxTy = Math.min(map.height - 1, Math.floor(pos.y + radius + 1));
    for (let ty = minTy; ty <= maxTy; ty += 1) {
      for (let tx = minTx; tx <= maxTx; tx += 1) {
        const cx = tx + 0.5;
        const cy = ty + 0.5;
        if (Math.hypot(cx - pos.x, cy - pos.y) <= radius) {
          result.add(tileKey(tx, ty));
        }
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Deterministic spawn planning (resources, boars, wolves)
// ---------------------------------------------------------------------------

export interface ResourceSpawnSpec {
  kind: string;
  count: number;
  biomes: readonly number[];
}

export interface ResourceSpawn {
  kind: string;
  x: number;
  y: number;
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i] as T;
    items[i] = items[j] as T;
    items[j] = tmp;
  }
}

export interface ResourcePlanOptions {
  seed?: number;
  excludeTiles?: ReadonlySet<string>;
}

/** Deterministically place resources on matching walkable tiles (all distinct). */
export function planResourceSpawns(
  map: IslandMap,
  specs: readonly ResourceSpawnSpec[],
  options: ResourcePlanOptions = {},
): ResourceSpawn[] {
  const seed =
    options.seed ??
    (((map === ISLET_MAP ? ISLET_SEED : MAP_SEED) ^ 0x51a7e5) >>> 0);
  const rng = mulberry32(seed);
  const used = new Set<string>();
  const result: ResourceSpawn[] = [];

  for (const spec of specs) {
    if (spec.count <= 0) continue;
    const candidates: Vec2[] = [];
    for (let ty = 0; ty < map.height; ty += 1) {
      for (let tx = 0; tx < map.width; tx += 1) {
        const tile = tileAt(map, tx, ty);
        if (!spec.biomes.includes(tile)) continue;
        if (isTideFloodableTile(tx, ty, tile)) continue;
        const key = tileKey(tx, ty);
        if (used.has(key)) continue;
        if (options.excludeTiles?.has(key)) continue;
        candidates.push({ x: tx + 0.5, y: ty + 0.5 });
      }
    }
    shuffleInPlace(candidates, rng);
    const take = Math.min(spec.count, candidates.length);
    for (let i = 0; i < take; i += 1) {
      const pos = candidates[i] as Vec2;
      used.add(tileKeyAtPosition(pos.x, pos.y));
      result.push({ kind: spec.kind, x: pos.x, y: pos.y });
    }
  }
  return result;
}

export interface BoarPlanOptions {
  /** Minimum distance from the island spawn center (default 12 * scale). */
  minDistanceFromSpawn?: number;
  /** Tile keys that should not be used (e.g. resource tiles). */
  excludeTiles?: ReadonlySet<string>;
  /** PRNG seed (defaults to a fixed per-map seed). */
  seed?: number;
}

/** Deterministic boar spawn positions on grass/forest tiles. */
export function planBoarSpawns(
  map: IslandMap,
  count: number,
  options: BoarPlanOptions = {},
): Vec2[] {
  const rng = mulberry32(
    options.seed ??
      (((map === ISLET_MAP ? ISLET_SEED : MAP_SEED) ^ 0xb0a2) >>> 0),
  );
  const center = spawnCenter(map);
  const minDistance = options.minDistanceFromSpawn ?? scaledDistance(12);
  const excluded = options.excludeTiles;
  const candidates: Vec2[] = [];

  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile !== TILE_GRASS && tile !== TILE_FOREST) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      if (excluded?.has(tileKey(tx, ty))) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (Math.hypot(x - center.x, y - center.y) < minDistance) continue;
      candidates.push({ x, y });
    }
  }
  shuffleInPlace(candidates, rng);
  return candidates.slice(0, Math.max(0, count));
}

export interface RabbitPlanOptions {
  /** PRNG seed (defaults to a fixed rabbit seed). */
  seed?: number;
  /** Minimum distance from the island spawn center (default 0). */
  minDistanceFromSpawn?: number;
  /** Living player positions that spawns should stay away from. */
  playerPositions?: ReadonlyArray<Vec2>;
  /** Minimum distance from every player position (default 8 * scale). */
  minPlayerDistance?: number;
  /** Tile keys that should not be used (e.g. resources/creatures). */
  excludeTiles?: ReadonlySet<string>;
}

export interface AnimalPlanOptions {
  /** PRNG seed (defaults to a fixed rabbit seed). */
  seed?: number;
  /** Allowed tile types (defaults to grass and forest). */
  biomes?: readonly number[];
  /** Minimum distance from the island spawn center (default 0). */
  minDistanceFromSpawn?: number;
  /** Player positions that spawns should stay away from. */
  playerPositions?: ReadonlyArray<Vec2>;
  /** Minimum distance from every player position (default 8 * scale). */
  minPlayerDistance?: number;
  /** Tile keys that should not be used (e.g. resources/creatures). */
  excludeTiles?: ReadonlySet<string>;
  /** Existing entity positions that spawns should stay away from. */
  entityPositions?: ReadonlyArray<Vec2>;
  /** Minimum distance from every existing entity position (default 0). */
  minEntityDistance?: number;
}

/**
 * Deterministically place animals on free walkable tiles of the allowed biomes
 * (grass/forest by default), honoring spawn/player/entity distance constraints.
 */
export function planAnimalSpawns(
  map: IslandMap,
  count: number,
  options: AnimalPlanOptions = {},
): Vec2[] {
  if (count <= 0) return [];
  const defaultSeed = (map === ISLET_MAP ? ISLET_SEED : MAP_SEED) ^ 0x7abb17;
  const rng = mulberry32((options.seed ?? defaultSeed) >>> 0);
  const center = spawnCenter(map);
  const biomes = options.biomes ?? [TILE_GRASS, TILE_FOREST];
  const minSpawn = options.minDistanceFromSpawn ?? 0;
  const minPlayer = options.minPlayerDistance ?? scaledDistance(8);
  const players = options.playerPositions ?? [];
  const excluded = options.excludeTiles;
  const entities = options.entityPositions ?? [];
  const minEntity = options.minEntityDistance ?? 0;
  const candidates: Vec2[] = [];

  // Spatial grid over existing entity positions so the per-tile exclusion
  // check stays local on large maps. The exact Math.hypot comparison is kept,
  // and grid cell size >= minEntity guarantees all candidates within range are
  // visited in the 3x3 neighborhood.
  let entityGrid: Map<number, Map<number, Vec2[]>> | undefined;
  let entityCellSize = 1;
  if (minEntity > 0 && entities.length > 0) {
    entityCellSize = Math.max(minEntity, 1);
    entityGrid = new Map();
    for (const entity of entities) {
      const gx = Math.floor(entity.x / entityCellSize);
      const gy = Math.floor(entity.y / entityCellSize);
      let row = entityGrid.get(gx);
      if (!row) {
        row = new Map();
        entityGrid.set(gx, row);
      }
      let bucket = row.get(gy);
      if (!bucket) {
        bucket = [];
        row.set(gy, bucket);
      }
      bucket.push(entity);
    }
  }

  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const tile = tileAt(map, tx, ty);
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
        if (entityGrid !== undefined) {
          const cellX = Math.floor(x / entityCellSize);
          const cellY = Math.floor(y / entityCellSize);
          search: for (let gx = cellX - 1; gx <= cellX + 1; gx += 1) {
            const row = entityGrid.get(gx);
            if (!row) continue;
            for (let gy = cellY - 1; gy <= cellY + 1; gy += 1) {
              const bucket = row.get(gy);
              if (!bucket) continue;
              for (const entity of bucket) {
                if (Math.hypot(x - entity.x, y - entity.y) < minEntity) {
                  farFromEntities = false;
                  break search;
                }
              }
            }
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

/** Deterministically place rabbits on free grass/forest tiles. */
export function planRabbitSpawns(
  map: IslandMap,
  count: number,
  options: RabbitPlanOptions = {},
): Vec2[] {
  return planAnimalSpawns(map, count, {
    seed: options.seed,
    minDistanceFromSpawn: options.minDistanceFromSpawn ?? 0,
    playerPositions: options.playerPositions,
    minPlayerDistance: options.minPlayerDistance ?? scaledDistance(8),
    excludeTiles: options.excludeTiles,
  });
}

/**
 * Deterministically pick wolf spawn positions: forest tiles at least
 * `minPlayerDistance` from every player position. Prefers tiles not occupied
 * (excluded); falls back to occupied forest tiles that still satisfy range.
 */
export function planWolfSpawns(
  map: IslandMap,
  playerPositions: ReadonlyArray<Vec2>,
  count: number,
  seed: number,
  options: {
    minPlayerDistance: number;
    excludeTiles?: ReadonlySet<string>;
  },
): Vec2[] {
  const rng = mulberry32(seed >>> 0);
  const excluded = options.excludeTiles;
  const free: Vec2[] = [];
  const occupied: Vec2[] = [];

  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      if (tileAt(map, tx, ty) !== TILE_FOREST) continue;
      if (isTideFloodableTile(tx, ty, TILE_FOREST)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      let farEnough = true;
      for (const player of playerPositions) {
        if (Math.hypot(x - player.x, y - player.y) < options.minPlayerDistance) {
          farEnough = false;
          break;
        }
      }
      if (!farEnough) continue;
      if (excluded?.has(tileKey(tx, ty))) occupied.push({ x, y });
      else free.push({ x, y });
    }
  }

  shuffleInPlace(free, rng);
  shuffleInPlace(occupied, rng);
  const result = free.slice(0, Math.max(0, count));
  if (result.length < count) {
    result.push(...occupied.slice(0, count - result.length));
  }
  return result;
}
