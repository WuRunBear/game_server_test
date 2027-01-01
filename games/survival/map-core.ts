/**
 * Pure map primitives shared by the survival map generator, the planned
 * island-life layout generator and the tile query helpers. Kept dependency-free
 * (no scenario config, no runtime state) so both generators can import it
 * without a module cycle.
 */

export const TILE_WATER = 0;
export const TILE_SAND = 1;
export const TILE_GRASS = 2;
export const TILE_FOREST = 3;
export const TILE_ROCK = 4;
/** Packed-earth village lanes, courtyards and planned building/farm lots. */
export const TILE_PATH = 5;

export type TileType = 0 | 1 | 2 | 3 | 4 | 5;

export const PLAYER_RADIUS = 0.3;

/** Semantic names keyed by tile id for map payloads and client rendering. */
export const BIOMES: Readonly<Record<string, string>> = Object.freeze({
  "0": "water",
  "1": "sand",
  "2": "grass",
  "3": "forest",
  "4": "rock",
  "5": "path",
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
export const TIDE_FLOOD_SEED = 0x71de;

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
export function hash3(a: number, b: number, c: number): number {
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

export function hash2(seed: number, x: number, y: number): number {
  let h = (seed ^ Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/** Bilinear smoothed value noise in [0, 1]. */
export function valueNoise(seed: number, x: number, y: number, scale: number): number {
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
