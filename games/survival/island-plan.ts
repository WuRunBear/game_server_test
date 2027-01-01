/**
 * Planned island-life map: a deterministic, code-first generation pipeline
 * inspired by the reference map system's layered stages (terrain → regions →
 * freshwater → planned structures/sites → validation). It produces a readable
 * island with:
 *  - a shaped coast and beach ring,
 *  - a rocky highland sector with a forest skirt,
 *  - a freshwater lake and stream in the opposite sector,
 *  - planned village sites (cleared, zoned lots, internal lanes and footpaths
 *    connected to the central commons) with deterministic spawn groups,
 *  - region statistics and connectivity validation.
 *
 * Everything is seeded from (seed, size): no wall-clock time, no shared mutable
 * global state beyond the immutable plan cache.
 */
import {
  TIDE_FLOOD_SEED,
  TIDE_FLOODABLE_RATIO,
  TILE_FOREST,
  TILE_GRASS,
  TILE_PATH,
  TILE_ROCK,
  TILE_SAND,
  TILE_WATER,
  hash3,
  hash32,
  mulberry32,
  valueNoise,
  type IslandMap,
  type TileType,
  type Vec2,
} from "./map-core.js";

export const ISLAND_LIFE_LAYOUT_VERSION = 2;

export type IslandLifeRegionName =
  | "ocean"
  | "freshwater"
  | "beach"
  | "meadow"
  | "forest"
  | "highland"
  | "village"
  | "trail";

export const ISLAND_LIFE_REGION_LABELS: Readonly<Record<IslandLifeRegionName, string>> =
  Object.freeze({
    ocean: "海洋",
    freshwater: "淡水",
    beach: "沙滩",
    meadow: "草甸",
    forest: "森林",
    highland: "高地",
    village: "村落",
    trail: "小径",
  });

export interface IslandLifeRegionStats {
  name: IslandLifeRegionName;
  label: string;
  tileCount: number;
  centroid: Vec2;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export type LifeSettlementLotKind =
  | "campfire"
  | "shelter"
  | "storehouse"
  | "workshop"
  | "crop";

export interface LifeSettlementLot {
  id: string;
  kind: LifeSettlementLotKind;
  tx: number;
  ty: number;
  x: number;
  y: number;
}

export interface IslandLifeSettlementSite {
  index: number;
  id: string;
  name: string;
  tx: number;
  ty: number;
  x: number;
  y: number;
  /** Circle cleared to meadow around the site center. */
  radius: number;
  /** Maximum distance from the site center for planned build/crop matching. */
  lookupRadius: number;
  lots: readonly LifeSettlementLot[];
  /** Deterministic open grass tiles around the site suitable for NPC spawns. */
  spawnTiles: readonly Vec2[];
}

export interface IslandLifePlan {
  version: number;
  seed: number;
  size: number;
  map: IslandMap;
  center: Vec2;
  centerRadius: number;
  sites: readonly IslandLifeSettlementSite[];
  regions: readonly IslandLifeRegionStats[];
  /** Row-major tile indices of every path/plaza/lot tile. */
  pathTiles: readonly number[];
  /** Row-major tile indices of carved inland lake/stream tiles. */
  freshwaterTiles: readonly number[];
}

interface IslandLayoutSpec {
  siteCount: number;
  slotMax: number;
  clearingRadius: number;
  roadArm: number;
  centerRadius: number;
}

function layoutSpecForSize(size: number): IslandLayoutSpec {
  if (size >= 112) {
    return {
      siteCount: 4,
      slotMax: 3,
      clearingRadius: 10,
      roadArm: 9,
      centerRadius: 5,
    };
  }
  if (size >= 80) {
    return {
      siteCount: 3,
      slotMax: 2,
      clearingRadius: 8,
      roadArm: 7,
      centerRadius: 4,
    };
  }
  return {
    siteCount: 2,
    slotMax: 2,
    clearingRadius: 6.5,
    roadArm: 5,
    centerRadius: 3,
  };
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function tileCenter(tx: number, ty: number): Vec2 {
  return { x: tx + 0.5, y: ty + 0.5 };
}

function coastEdgeRadiusAt(
  seed: number,
  x: number,
  y: number,
  cx: number,
  cy: number,
  baseRadius: number,
  factor: number,
): number {
  const dx = x - cx;
  const dy = y - cy;
  const dist = Math.hypot(dx, dy);
  const angle = dist < 1e-6 ? 0 : Math.atan2(dy, dx);
  const coastNoise = valueNoise(seed ^ 0x51c0, x, y, 11 * factor);
  const lobes = 1 + 0.14 * Math.cos(2 * angle + 0.7) + 0.07 * Math.sin(3 * angle - 0.4);
  return (baseRadius + (coastNoise - 0.5) * 11 * factor) * lobes;
}

function chooseSiteBaseAngle(
  seed: number,
  size: number,
  cx: number,
  cy: number,
  baseRadius: number,
  factor: number,
  clearingRadius: number,
  siteCount: number,
): number {
  const offset = (hash32(seed, 0x51a7) / 4294967296) * Math.PI * 2;
  const step = (Math.PI * 2) / siteCount;
  let best = offset;
  let bestScore = -Infinity;
  for (let trial = 0; trial < 36; trial += 1) {
    const base = offset + (trial * Math.PI * 2) / 36;
    let score = Infinity;
    for (let k = 0; k < siteCount; k += 1) {
      const angle = base + (k + 0.5) * step;
      const px = cx + Math.cos(angle) * baseRadius * 0.62;
      const py = cy + Math.sin(angle) * baseRadius * 0.62;
      const edge = coastEdgeRadiusAt(seed, px, py, cx, cy, baseRadius, factor);
      score = Math.min(score, edge - clearingRadius);
    }
    if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && base < best)) {
      if (score > bestScore + 1e-9) {
        bestScore = score;
        best = base;
      }
    }
  }
  void size;
  return best;
}

interface SiteLotPlan {
  kind: LifeSettlementLotKind;
  sx: number;
  sy: number;
}

function plannedLotSlots(slotMax: number): SiteLotPlan[] {
  const lots: SiteLotPlan[] = [];
  // Central plaza corner fire pits.
  for (const [sx, sy] of [
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ] as const) {
    lots.push({ kind: "campfire", sx, sy });
  }
  // Residential blocks in the north-west and north-east quadrants.
  const shelterSlots: Array<readonly [number, number]> = [
    [-2, -1],
    [-1, -2],
    [-2, -2],
    [2, -1],
    [1, -2],
    [2, -2],
  ];
  if (slotMax >= 3) {
    shelterSlots.push(
      [-3, -2],
      [-2, -3],
      [3, -2],
      [2, -3],
    );
  }
  for (const [sx, sy] of shelterSlots) {
    lots.push({ kind: "shelter", sx, sy });
  }
  // Civic block in the south-west quadrant and farm field in the south-east.
  lots.push({ kind: "storehouse", sx: -2, sy: 1 });
  lots.push({ kind: "workshop", sx: -2, sy: 2 });
  for (let sy = 1; sy <= slotMax; sy += 1) {
    for (let sx = 1; sx <= slotMax; sx += 1) {
      if (sx === 1 && sy === 1) continue; // fire pit slot
      lots.push({ kind: "crop", sx, sy });
    }
  }
  return lots;
}

function siteCenterTile(cx: number, cy: number, angle: number, radius: number): {
  tx: number;
  ty: number;
} {
  return {
    tx: Math.round(cx + Math.cos(angle) * radius),
    ty: Math.round(cy + Math.sin(angle) * radius),
  };
}

function diskTileLimit(radius: number): number {
  return Math.ceil(radius) + 1;
}

function siteDiskTiles(
  width: number,
  height: number,
  tx: number,
  ty: number,
  radius: number,
): number[] {
  const result: number[] = [];
  const limit = diskTileLimit(radius);
  const r2 = radius * radius;
  for (let dy = -limit; dy <= limit; dy += 1) {
    for (let dx = -limit; dx <= limit; dx += 1) {
      const x = tx + dx;
      const y = ty + dy;
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const dxc = x + 0.5 - (tx + 0.5);
      const dyc = y + 0.5 - (ty + 0.5);
      if (dxc * dxc + dyc * dyc <= r2) result.push(y * width + x);
    }
  }
  return result;
}

interface MinHeapEntry {
  index: number;
  priority: number;
  order: number;
}

class MinHeap {
  private readonly items: MinHeapEntry[] = [];

  get size(): number {
    return this.items.length;
  }

  push(entry: MinHeapEntry): void {
    const items = this.items;
    items.push(entry);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareEntries(items[parent]!, items[i]!) <= 0) break;
      const tmp = items[parent]!;
      items[parent] = items[i]!;
      items[i] = tmp;
      i = parent;
    }
  }

  pop(): MinHeapEntry | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length === 0) return top;
    items[0] = last;
    let i = 0;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < items.length && compareEntries(items[left]!, items[smallest]!) < 0) {
        smallest = left;
      }
      if (right < items.length && compareEntries(items[right]!, items[smallest]!) < 0) {
        smallest = right;
      }
      if (smallest === i) break;
      const tmp = items[i]!;
      items[i] = items[smallest]!;
      items[smallest] = tmp;
      i = smallest;
    }
    return top;
  }
}

function compareEntries(a: MinHeapEntry, b: MinHeapEntry): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.order - b.order;
}

const PATH_STEP_COST: Readonly<Record<number, number>> = Object.freeze({
  [TILE_PATH]: 0.6,
  [TILE_GRASS]: 1,
  [TILE_SAND]: 1.8,
  [TILE_FOREST]: 2.2,
  [TILE_ROCK]: 4,
  [TILE_WATER]: 28,
});

/** Deterministic 4-neighbour A* road from a site plaza to the island center. */
function carveTrail(
  tiles: TileType[],
  width: number,
  height: number,
  startIndex: number,
  goalIndex: number,
  forbidden: Uint8Array,
): number[] {
  const total = width * height;
  const gScore = new Float64Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap();
  let order = 0;
  const goalTx = goalIndex % width;
  const goalTy = Math.floor(goalIndex / width);
  const heuristic = (index: number): number => {
    const x = index % width;
    const y = Math.floor(index / width);
    return Math.abs(x - goalTx) + Math.abs(y - goalTy);
  };
  gScore[startIndex] = 0;
  heap.push({ index: startIndex, priority: heuristic(startIndex), order: order++ });
  let found = false;
  while (heap.size > 0) {
    const current = heap.pop()!;
    const index = current.index;
    if (closed[index]) continue;
    closed[index] = 1;
    if (index === goalIndex) {
      found = true;
      break;
    }
    const x = index % width;
    const y = Math.floor(index / width);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (closed[next]) continue;
      if (forbidden[next] && next !== startIndex && next !== goalIndex) continue;
      const tile = tiles[next]!;
      const stepCost = PATH_STEP_COST[tile] ?? 2;
      const tentative = gScore[index]! + stepCost;
      if (tentative + 1e-9 >= gScore[next]!) continue;
      gScore[next] = tentative;
      cameFrom[next] = index;
      heap.push({
        index: next,
        priority: tentative + heuristic(next),
        order: order++,
      });
    }
  }
  if (!found) {
    throw new Error("Island plan: unable to find a trail from settlement site to island center");
  }
  const path: number[] = [];
  let cursor = goalIndex;
  while (cursor !== -1) {
    path.push(cursor);
    if (cursor === startIndex) break;
    cursor = cameFrom[cursor]!;
  }
  path.reverse();
  return path;
}

function findQuarryCenter(
  tiles: readonly TileType[],
  width: number,
  height: number,
  seed: number,
  siteTx: number,
  siteTy: number,
  clearingRadius: number,
  placedSites: ReadonlyArray<{ tx: number; ty: number }>,
  centerRadius: number,
): { tx: number; ty: number } | null {
  const centerX = (width - 1) / 2;
  const centerY = (height - 1) / 2;
  const inwardAngle = Math.atan2(centerY - siteTy, centerX - siteTx);
  const phase = (hash32(seed, 0x71a2, siteTx, siteTy) / 4294967296) * Math.PI * 2;
  const offsets = [
    0,
    phase > Math.PI ? -0.45 : 0.45,
    phase > Math.PI ? 0.45 : -0.45,
    Math.PI / 2,
    -Math.PI / 2,
    Math.PI,
  ];
  const distance = clearingRadius + 3.8;
  for (const offset of offsets) {
    const angle = inwardAngle + offset;
    const qtx = Math.round(siteTx + Math.cos(angle) * distance);
    const qty = Math.round(siteTy + Math.sin(angle) * distance);
    let validTiles = 0;
    let totalTiles = 0;
    let blocked = false;
    for (let dy = -3; dy <= 3 && !blocked; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        if (dx * dx + dy * dy > 5.3) continue;
        totalTiles += 1;
        const x = qtx + dx;
        const y = qty + dy;
        if (x < 1 || y < 1 || x >= width - 1 || y >= height - 1) {
          blocked = true;
          break;
        }
        const idx = y * width + x;
        if (tiles[idx] === TILE_WATER) continue;
        const distSite = Math.hypot(x + 0.5 - (siteTx + 0.5), y + 0.5 - (siteTy + 0.5));
        if (distSite <= clearingRadius + 0.25) {
          blocked = true;
          break;
        }
        if (Math.hypot(x - centerX, y - centerY) <= centerRadius + 1) {
          blocked = true;
          break;
        }
        let overlapsSite = false;
        for (const other of placedSites) {
          if (
            Math.hypot(x + 0.5 - (other.tx + 0.5), y + 0.5 - (other.ty + 0.5)) <=
            clearingRadius + 1
          ) {
            overlapsSite = true;
            break;
          }
        }
        if (overlapsSite) {
          blocked = true;
          break;
        }
        validTiles += 1;
      }
    }
    if (!blocked && validTiles >= totalTiles - 2 && validTiles > 0) {
      return { tx: qtx, ty: qty };
    }
  }
  return null;
}

function buildPlan(seed: number, size: number): IslandLifePlan {
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error(`Island plan: invalid seed ${String(seed)}`);
  }
  if (!Number.isSafeInteger(size) || size < 32 || size > 512) {
    throw new Error(`Island plan: invalid size ${String(size)}`);
  }
  const width = size;
  const height = size;
  const factor = size / 64;
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const baseRadius = 24.5 * factor;
  const layout = layoutSpecForSize(size);
  const centerTx = Math.floor(width / 2);
  const centerTy = Math.floor(height / 2);
  const center: Vec2 = tileCenter(centerTx, centerTy);
  const baseAngle = chooseSiteBaseAngle(
    seed,
    size,
    cx,
    cy,
    baseRadius,
    factor,
    layout.clearingRadius,
    layout.siteCount,
  );
  const siteStep = (Math.PI * 2) / layout.siteCount;
  const mountainAngle = baseAngle;
  const lakeGap = Math.floor(layout.siteCount / 2);
  const lakeAngle = baseAngle + lakeGap * siteStep;
  const mountainRadius = baseRadius * 0.5;
  const lakeRadiusFromCenter = baseRadius * 0.47;
  const mountainCenter: Vec2 = {
    x: center.x + Math.cos(mountainAngle) * mountainRadius,
    y: center.y + Math.sin(mountainAngle) * mountainRadius,
  };
  const lakeCenter: Vec2 = {
    x: center.x + Math.cos(lakeAngle) * lakeRadiusFromCenter,
    y: center.y + Math.sin(lakeAngle) * lakeRadiusFromCenter,
  };
  const mountainCore = Math.max(4.2, 4.0 * Math.sqrt(factor));
  const lakeCore = Math.max(3.8, 3.8 * Math.sqrt(factor));

  const tiles: TileType[] = new Array(width * height).fill(TILE_WATER);
  const landMask = new Uint8Array(width * height);
  const freshMarks = new Uint8Array(width * height);

  // Stage 1: coastline, beach ring and interior biome composition.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        tiles[index] = TILE_WATER;
        continue;
      }
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const coastNoise = valueNoise(seed ^ 0x51c0, x, y, 11 * factor);
      const shoreNoise = valueNoise(seed ^ 0x52e1, x, y, 6 * factor);
      const bayNoise = valueNoise(seed ^ 0x54b3, x, y, 9 * factor);
      const lobes =
        1 + 0.14 * Math.cos(2 * angle + 0.7) + 0.07 * Math.sin(3 * angle - 0.4);
      const edgeRadius = (baseRadius + (coastNoise - 0.5) * 11 * factor) * lobes;
      const radial = dist / edgeRadius;
      const bay =
        radial > 0.52 && bayNoise > 0.68
          ? Math.min(0.32, (bayNoise - 0.68) * 4 * (radial - 0.52))
          : 0;
      if (radial > 1 - bay) {
        tiles[index] = TILE_WATER;
        continue;
      }
      landMask[index] = 1;
      if (radial > 0.86 + (shoreNoise - 0.5) * 0.1) {
        tiles[index] = TILE_SAND;
        continue;
      }
      const tx = x + 0.5;
      const ty = y + 0.5;
      const dm = Math.hypot(tx - mountainCenter.x, ty - mountainCenter.y);
      const elevation =
        valueNoise(seed ^ 0x53a2, x, y, 9 * factor) * 0.55 +
        valueNoise(seed ^ 0x53a3, x, y, 4.5 * factor) * 0.3 +
        valueNoise(seed ^ 0x53a4, x, y, 18 * factor) * 0.15;
      const moisture =
        valueNoise(seed ^ 0x52e1, x, y, 7 * factor) * 0.6 +
        valueNoise(seed ^ 0x52e2, x, y, 3.5 * factor) * 0.4;
      const mountainNoise = valueNoise(seed ^ 0x55c1, x, y, 4 * factor);
      const coreRadius = mountainCore * (0.82 + 0.36 * mountainNoise);
      const skirtInfluence = clamp01(1 - dm / (mountainCore * 3.4));
      if (dm <= coreRadius) {
        tiles[index] = TILE_ROCK;
      } else if (elevation > 0.79 && mountainNoise > 0.45) {
        tiles[index] = TILE_ROCK;
      } else if (moisture + skirtInfluence * 0.24 > 0.51) {
        tiles[index] = TILE_FOREST;
      } else {
        tiles[index] = TILE_GRASS;
      }
    }
  }

  // Stage 2: planned freshwater lake and stream in the southern sector.
  const carveWater = (x: number, y: number): void => {
    if (x < 1 || y < 1 || x >= width - 1 || y >= height - 1) return;
    const idx = y * width + x;
    if (!landMask[idx]) return;
    tiles[idx] = TILE_WATER;
    freshMarks[idx] = 1;
  };
  const lakeLimit = Math.ceil(lakeCore * 1.4) + 1;
  for (let dy = -lakeLimit; dy <= lakeLimit; dy += 1) {
    for (let dx = -lakeLimit; dx <= lakeLimit; dx += 1) {
      const tx = Math.floor(lakeCenter.x) + dx;
      const ty = Math.floor(lakeCenter.y) + dy;
      const px = tx + 0.5;
      const py = ty + 0.5;
      const d = Math.hypot(px - lakeCenter.x, py - lakeCenter.y);
      const lakeNoise = valueNoise(seed ^ 0x5a11, tx, ty, 4 * factor);
      const edge = lakeCore * (0.84 + 0.32 * lakeNoise);
      if (d <= edge) carveWater(tx, ty);
    }
  }
  // Outward stream from the lake to the nearest coast in the lake sector.
  const streamDir = lakeAngle;
  const streamPerp = { x: -Math.sin(streamDir), y: Math.cos(streamDir) };
  const streamPhase = (hash32(seed, 0x5a22) / 4294967296) * Math.PI * 2;
  for (let t = lakeCore * 0.6; t < baseRadius * 1.35; t += 0.4) {
    const wiggle = Math.sin(t * 0.42 + streamPhase) * 1.35;
    const px = lakeCenter.x + Math.cos(streamDir) * t + streamPerp.x * wiggle;
    const py = lakeCenter.y + Math.sin(streamDir) * t + streamPerp.y * wiggle;
    const tx = Math.floor(px);
    const ty = Math.floor(py);
    if (tx < 1 || ty < 1 || tx >= width - 1 || ty >= height - 1) break;
    const idx = ty * width + tx;
    if (!landMask[idx]) break;
    carveWater(tx, ty);
  }

  // Stage 3: clear the central commons (spawn / player landmark).
  const centerClearLimit = Math.ceil(layout.centerRadius);
  for (let dy = -centerClearLimit; dy <= centerClearLimit; dy += 1) {
    for (let dx = -centerClearLimit; dx <= centerClearLimit; dx += 1) {
      const tx = centerTx + dx;
      const ty = centerTy + dy;
      if (tx < 1 || ty < 1 || tx >= width - 1 || ty >= height - 1) continue;
      if (Math.hypot(dx, dy) > layout.centerRadius) continue;
      const idx = ty * width + tx;
      if (tiles[idx] === TILE_WATER) continue;
      tiles[idx] = TILE_GRASS;
    }
  }

  // Stage 4: pick and build planned settlement sites around the central ring.
  const siteSpecs: Array<{
    tx: number;
    ty: number;
    angle: number;
    lots: Array<{ kind: LifeSettlementLotKind; tx: number; ty: number }>;
  }> = [];
  const siteAngleAt = (k: number): number => baseAngle + (k + 0.5) * siteStep;
  const radialFractions = [0.64, 0.6, 0.56, 0.52, 0.48, 0.44];
  const angleOffsets = [0, -0.1, 0.1, -0.2, 0.2, -0.3, 0.3];
  for (let k = 0; k < layout.siteCount; k += 1) {
    const targetAngle = siteAngleAt(k);
    let chosen: { tx: number; ty: number } | null = null;
    for (const fraction of radialFractions) {
      if (chosen !== null) break;
      for (const offset of angleOffsets) {
        const angle = targetAngle + offset;
        const { tx, ty } = siteCenterTile(cx, cy, angle, baseRadius * fraction);
        if (
          tx - layout.clearingRadius < 1 ||
          ty - layout.clearingRadius < 1 ||
          tx + layout.clearingRadius >= width - 1 ||
          ty + layout.clearingRadius >= height - 1
        ) {
          continue;
        }
        const siteX = tx + 0.5;
        const siteY = ty + 0.5;
        if (Math.hypot(siteX - center.x, siteY - center.y) <= layout.centerRadius + layout.clearingRadius) {
          continue;
        }
        if (
          Math.hypot(siteX - mountainCenter.x, siteY - mountainCenter.y) <=
          layout.clearingRadius + mountainCore + 1
        ) {
          continue;
        }
        if (
          Math.hypot(siteX - lakeCenter.x, siteY - lakeCenter.y) <=
          layout.clearingRadius + lakeCore + 1
        ) {
          continue;
        }
        let tooClose = false;
        for (const other of siteSpecs) {
          if (
            Math.hypot(siteX - (other.tx + 0.5), siteY - (other.ty + 0.5)) <=
            layout.clearingRadius * 2 + 2
          ) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
        const disk = siteDiskTiles(width, height, tx, ty, layout.clearingRadius + 0.25);
        if (disk.length === 0) continue;
        let hasWater = false;
        for (const tileIndex of disk) {
          if (tiles[tileIndex] === TILE_WATER) {
            hasWater = true;
            break;
          }
        }
        if (hasWater) continue;
        chosen = { tx, ty };
        break;
      }
    }
    if (chosen === null) {
      throw new Error(
        `Island plan: unable to place planned settlement site ${k + 1} on ${size}x${size} island`,
      );
    }
    const tx = chosen.tx;
    const ty = chosen.ty;
    const disk = siteDiskTiles(width, height, tx, ty, layout.clearingRadius + 0.25);
    for (const tileIndex of disk) {
      tiles[tileIndex] = TILE_GRASS;
    }
    // Small planned quarry outcrop just outside the clearing (guarantees a
    // local stone source for the village without disrupting the plaza grid).
    const quarryCenter = findQuarryCenter(
      tiles,
      width,
      height,
      seed,
      tx,
      ty,
      layout.clearingRadius,
      siteSpecs,
      layout.centerRadius,
    );
    if (quarryCenter) {
      const quarryLimit = 3;
      for (let qdy = -quarryLimit; qdy <= quarryLimit; qdy += 1) {
        for (let qdx = -quarryLimit; qdx <= quarryLimit; qdx += 1) {
          if (qdx * qdx + qdy * qdy > 5.3) continue;
          const qx = quarryCenter.tx + qdx;
          const qy = quarryCenter.ty + qdy;
          if (qx < 1 || qy < 1 || qx >= width - 1 || qy >= height - 1) continue;
          const qIndex = qy * width + qx;
          if (tiles[qIndex] === TILE_WATER) continue;
          const qDist = Math.hypot(qx - tx, qy - ty);
          if (qDist <= layout.clearingRadius + 0.25) continue;
          tiles[qIndex] = TILE_ROCK;
        }
      }
    }
    // Internal lanes: 3x3 plaza, cardinal arms and planned lots become paths.
    const plazaArm = layout.roadArm;
    const markPath = (px: number, py: number): void => {
      if (px < 1 || py < 1 || px >= width - 1 || py >= height - 1) return;
      tiles[py * width + px] = TILE_PATH;
    };
    for (let d = -1; d <= 1; d += 1) {
      for (let e = -1; e <= 1; e += 1) markPath(tx + d, ty + e);
    }
    for (let d = -plazaArm; d <= plazaArm; d += 1) {
      markPath(tx + d, ty);
      markPath(tx, ty + d);
    }
    const lots: Array<{ kind: LifeSettlementLotKind; tx: number; ty: number }> = [];
    for (const slot of plannedLotSlots(layout.slotMax)) {
      const ltx = tx + slot.sx * 2;
      const lty = ty + slot.sy * 2;
      markPath(ltx, lty);
      lots.push({ kind: slot.kind, tx: ltx, ty: lty });
    }
    siteSpecs.push({ tx, ty, angle: targetAngle, lots });
  }

  // Central 3x3 plaza (keeps the player spawn tile walkable and planned).
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const px = centerTx + dx;
      const py = centerTy + dy;
      if (px < 1 || py < 1 || px >= width - 1 || py >= height - 1) continue;
      tiles[py * width + px] = TILE_PATH;
    }
  }

  // Stage 5: connect every site to the central commons with planned trails.
  const forbidden = new Uint8Array(width * height);
  for (const site of siteSpecs) {
    for (const lot of site.lots) {
      forbidden[lot.ty * width + lot.tx] = 1;
    }
  }
  const trailTiles = new Set<number>();
  const centerIndex = centerTy * width + centerTx;
  for (const site of siteSpecs) {
    const startIndex = site.ty * width + site.tx;
    const path = carveTrail(tiles, width, height, startIndex, centerIndex, forbidden);
    for (const idx of path) {
      if (tiles[idx] === TILE_WATER) {
        // Narrow fords/bridges across the freshwater stream become paths.
      }
      tiles[idx] = TILE_PATH;
      trailTiles.add(idx);
    }
  }

  // Stage 6: site records with lots, spawn tiles and lookup metadata.
  const sites: IslandLifeSettlementSite[] = siteSpecs.map((site, index) => {
    const siteX = site.tx + 0.5;
    const siteY = site.ty + 0.5;
    const lots: LifeSettlementLot[] = site.lots.map((lot, lotIndex) => {
      const x = lot.tx + 0.5;
      const y = lot.ty + 0.5;
      return {
        id: `${`site-${index + 1}`}-${lot.kind}-${lotIndex + 1}`,
        kind: lot.kind,
        tx: lot.tx,
        ty: lot.ty,
        x,
        y,
      };
    });
    const lotTiles = new Set<number>();
    for (const lot of site.lots) lotTiles.add(lot.ty * width + lot.tx);
    const spawnTiles: Vec2[] = [];
    for (const tileIndex of siteDiskTiles(width, height, site.tx, site.ty, layout.clearingRadius - 0.25)) {
      if (lotTiles.has(tileIndex)) continue;
      if (tiles[tileIndex] !== TILE_GRASS) continue;
      const tx = tileIndex % width;
      const ty = Math.floor(tileIndex / width);
      spawnTiles.push({ x: tx + 0.5, y: ty + 0.5 });
    }
    return {
      index,
      id: `site-${index + 1}`,
      name: `聚落选址-${index + 1}`,
      tx: site.tx,
      ty: site.ty,
      x: siteX,
      y: siteY,
      radius: layout.clearingRadius,
      lookupRadius: layout.clearingRadius,
      lots,
      spawnTiles,
    };
  });

  const map: IslandMap = { width, height, tiles };

  // Stage 7: region statistics over the finished map.
  const villageTiles = new Set<number>();
  for (const site of siteSpecs) {
    for (const tileIndex of siteDiskTiles(width, height, site.tx, site.ty, layout.clearingRadius + 0.25)) {
      villageTiles.add(tileIndex);
    }
  }
  const regionAccumulator = new Map<
    IslandLifeRegionName,
    {
      count: number;
      sumX: number;
      sumY: number;
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    }
  >();
  const addRegion = (name: IslandLifeRegionName, tx: number, ty: number): void => {
    let record = regionAccumulator.get(name);
    if (!record) {
      record = {
        count: 0,
        sumX: 0,
        sumY: 0,
        minX: tx,
        minY: ty,
        maxX: tx,
        maxY: ty,
      };
      regionAccumulator.set(name, record);
    }
    record.count += 1;
    record.sumX += tx + 0.5;
    record.sumY += ty + 0.5;
    if (tx < record.minX) record.minX = tx;
    if (ty < record.minY) record.minY = ty;
    if (tx > record.maxX) record.maxX = tx;
    if (ty > record.maxY) record.maxY = ty;
  };
  const pathTileList: number[] = [];
  const freshTileList: number[] = [];
  for (let ty = 0; ty < height; ty += 1) {
    for (let tx = 0; tx < width; tx += 1) {
      const idx = ty * width + tx;
      const tile = tiles[idx]!;
      if (tile === TILE_PATH) pathTileList.push(idx);
      if (tile === TILE_WATER && freshMarks[idx]) freshTileList.push(idx);
      let region: IslandLifeRegionName;
      if (villageTiles.has(idx)) {
        region = "village";
      } else if (tile === TILE_PATH) {
        region = "trail";
      } else if (tile === TILE_WATER) {
        region = freshMarks[idx] ? "freshwater" : "ocean";
      } else if (tile === TILE_SAND) {
        region = "beach";
      } else if (tile === TILE_FOREST) {
        region = "forest";
      } else if (tile === TILE_ROCK) {
        region = "highland";
      } else {
        region = "meadow";
      }
      addRegion(region, tx, ty);
    }
  }
  const regionOrder: readonly IslandLifeRegionName[] = [
    "ocean",
    "freshwater",
    "beach",
    "meadow",
    "forest",
    "highland",
    "village",
    "trail",
  ];
  const regions: IslandLifeRegionStats[] = regionOrder
    .filter((name) => regionAccumulator.has(name))
    .map((name) => {
      const record = regionAccumulator.get(name)!;
      return {
        name,
        label: ISLAND_LIFE_REGION_LABELS[name],
        tileCount: record.count,
        centroid: {
          x: Math.round((record.sumX / record.count) * 100) / 100,
          y: Math.round((record.sumY / record.count) * 100) / 100,
        },
        bounds: {
          minX: record.minX,
          minY: record.minY,
          maxX: record.maxX,
          maxY: record.maxY,
        },
      };
    });

  const plan: IslandLifePlan = {
    version: ISLAND_LIFE_LAYOUT_VERSION,
    seed,
    size,
    map,
    center,
    centerRadius: layout.centerRadius,
    sites,
    regions,
    pathTiles: pathTileList,
    freshwaterTiles: freshTileList,
  };
  validateIslandLifePlan(plan);
  return plan;
}

function floodFillLand(
  tiles: readonly TileType[],
  width: number,
  height: number,
  startIndex: number,
): Uint8Array {
  const visited = new Uint8Array(width * height);
  const stack: number[] = [startIndex];
  visited[startIndex] = 1;
  while (stack.length > 0) {
    const index = stack.pop()!;
    const x = index % width;
    const y = Math.floor(index / width);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (visited[next]) continue;
      if (tiles[next] === TILE_WATER) continue;
      visited[next] = 1;
      stack.push(next);
    }
  }
  return visited;
}

/** Validate the generated plan; throws descriptive errors on invariant breaks. */
export function validateIslandLifePlan(plan: IslandLifePlan): void {
  const { map } = plan;
  const { width, height, tiles } = map;
  if (width !== plan.size || height !== plan.size) {
    throw new Error("Island plan validation: map dimensions do not match plan size");
  }
  if (plan.sites.length === 0) {
    throw new Error("Island plan validation: no settlement sites");
  }
  const siteCenters = new Set<number>();
  for (const site of plan.sites) {
    if (site.tx < 1 || site.ty < 1 || site.tx >= width - 1 || site.ty >= height - 1) {
      throw new Error(`Island plan validation: site ${site.id} out of bounds`);
    }
    const centerTile = tiles[site.ty * width + site.tx];
    if (centerTile !== TILE_PATH) {
      throw new Error(`Island plan validation: site ${site.id} center is not a plaza/path tile`);
    }
    if (siteCenters.has(site.ty * width + site.tx)) {
      throw new Error(`Island plan validation: site ${site.id} overlaps another site center`);
    }
    siteCenters.add(site.ty * width + site.tx);
    const lotKeys = new Set<number>();
    for (const lot of site.lots) {
      const idx = lot.ty * width + lot.tx;
      if (lot.tx < 1 || lot.ty < 1 || lot.tx >= width - 1 || lot.ty >= height - 1) {
        throw new Error(`Island plan validation: lot ${lot.id} out of bounds`);
      }
      if (lotKeys.has(idx)) {
        throw new Error(`Island plan validation: duplicate lot tile at ${lot.tx},${lot.ty}`);
      }
      lotKeys.add(idx);
      if (tiles[idx] === TILE_WATER) {
        throw new Error(`Island plan validation: lot ${lot.id} is on water`);
      }
      if (tiles[idx] !== TILE_PATH) {
        throw new Error(`Island plan validation: lot ${lot.id} is not a cleared path tile`);
      }
    }
    if (site.spawnTiles.length === 0) {
      throw new Error(`Island plan validation: site ${site.id} has no spawn tiles`);
    }
    for (const spawn of site.spawnTiles) {
      const tile = tiles[Math.floor(spawn.y) * width + Math.floor(spawn.x)];
      if (tile !== TILE_GRASS) {
        throw new Error(`Island plan validation: site ${site.id} spawn tile is not grass`);
      }
    }
  }
  for (let i = 0; i < plan.sites.length; i += 1) {
    for (let j = i + 1; j < plan.sites.length; j += 1) {
      const a = plan.sites[i]!;
      const b = plan.sites[j]!;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist <= a.radius + b.radius) {
        throw new Error("Island plan validation: settlement clearings overlap");
      }
    }
  }
  // Land connectivity: the main walkable component must hold at least 98% of
  // all non-water tiles (the carved lake/stream must not split the island).
  let firstLand = -1;
  let landCount = 0;
  for (let i = 0; i < tiles.length; i += 1) {
    if (tiles[i] === TILE_WATER) continue;
    landCount += 1;
    if (firstLand < 0) firstLand = i;
  }
  if (firstLand < 0) throw new Error("Island plan validation: no land tiles");
  const reachable = floodFillLand(tiles, width, height, firstLand);
  let mainCount = 0;
  for (let i = 0; i < reachable.length; i += 1) {
    if (reachable[i]) mainCount += 1;
  }
  if (mainCount / Math.max(1, landCount) < 0.98) {
    throw new Error(
      `Island plan validation: fragmented land (${mainCount}/${landCount} walkable tiles connected)`,
    );
  }
  // Every site must be reachable from the island center via walkable tiles.
  const centerTx = Math.floor(width / 2);
  const centerTy = Math.floor(height / 2);
  const centerIndex = centerTy * width + centerTx;
  if (!reachable[centerIndex]) {
    throw new Error("Island plan validation: island center is not walkable");
  }
  for (const site of plan.sites) {
    if (!reachable[site.ty * width + site.tx]) {
      throw new Error(`Island plan validation: site ${site.id} is unreachable from center`);
    }
  }
}

const planCache = new Map<string, IslandLifePlan>();

export function getIslandLifePlan(seed: number, size: number): IslandLifePlan {
  const key = `${seed}:${size}`;
  let plan = planCache.get(key);
  if (!plan) {
    plan = buildPlan(seed, size);
    planCache.set(key, plan);
  }
  return plan;
}

/** Cached plan for a specific map object, or null when the map is not planned. */
export function islandLifePlanForMap(seed: number, map: IslandMap): IslandLifePlan | null {
  const plan = getIslandLifePlan(seed, map.width);
  return plan.map === map ? plan : null;
}

/** Generate the planned island-life map (same deterministic plan cache). */
export function generateIslandLifeMap(seed: number, size: number): IslandMap {
  return getIslandLifePlan(seed, size).map;
}

/** Nearest planned site within `maxDistance` (continuous tile coordinates). */
export function settlementSiteForPoint(
  plan: IslandLifePlan,
  x: number,
  y: number,
  maxDistance: number,
): IslandLifeSettlementSite | null {
  let best: IslandLifeSettlementSite | null = null;
  let bestDist = Infinity;
  for (const site of plan.sites) {
    const dist = Math.hypot(x - site.x, y - site.y);
    if (dist > maxDistance + 1e-9) continue;
    if (dist < bestDist - 1e-9 || (Math.abs(dist - bestDist) <= 1e-9 && (best === null || site.index < best.index))) {
      best = site;
      bestDist = dist;
    }
  }
  return best;
}

const exclusionCache = new WeakMap<IslandLifePlan, ReadonlySet<string>>();

/**
 * Tile keys kept clear of initial resources/wildlife: planned village
 * clearings and the central commons. Path tiles themselves are already not
 * resource biomes but are included for callers that exclude animal spawns.
 */
export function islandLifeExclusionTiles(plan: IslandLifePlan): ReadonlySet<string> {
  const cached = exclusionCache.get(plan);
  if (cached) return cached;
  const excluded = new Set<string>();
  for (const site of plan.sites) {
    const limit = diskTileLimit(site.radius + 0.25);
    for (let dy = -limit; dy <= limit; dy += 1) {
      for (let dx = -limit; dx <= limit; dx += 1) {
        const tx = site.tx + dx;
        const ty = site.ty + dy;
        if (tx < 0 || ty < 0 || tx >= plan.size || ty >= plan.size) continue;
        if (Math.hypot(tx - site.tx, ty - site.ty) > site.radius + 0.25) continue;
        excluded.add(`${tx},${ty}`);
      }
    }
  }
  const centerTx = Math.floor(plan.size / 2);
  const centerTy = Math.floor(plan.size / 2);
  const centerLimit = Math.ceil(plan.centerRadius);
  for (let dy = -centerLimit; dy <= centerLimit; dy += 1) {
    for (let dx = -centerLimit; dx <= centerLimit; dx += 1) {
      if (Math.hypot(dx, dy) > plan.centerRadius) continue;
      excluded.add(`${centerTx + dx},${centerTy + dy}`);
    }
  }
  exclusionCache.set(plan, excluded);
  return excluded;
}

export interface IslandLifeResourceSpec {
  kind: string;
  count: number;
  biomes: readonly number[];
}

export interface IslandLifeResourceSpawn {
  kind: string;
  x: number;
  y: number;
}

const LOCAL_RESOURCE_QUOTAS: Readonly<Record<string, number>> = Object.freeze({
  tree: 3,
  stone: 2,
  berry_bush: 2,
  herb: 1,
  iron_rock: 1,
  driftwood: 1,
});

function isFloodableSandTile(tx: number, ty: number, tile: TileType): boolean {
  if (tile !== TILE_SAND) return false;
  return hash3(tx, ty, TIDE_FLOOD_SEED) / 4294967296 < TIDE_FLOODABLE_RATIO;
}

/**
 * Plan-aware initial resource placement: a deterministic local quota of key
 * resources is placed near every planned village (like region-based decor in
 * the reference pipeline), then the rest of each spec is filled island-wide.
 * Total counts always match the requested specs.
 */
export function planIslandLifeResourceSpawns(
  plan: IslandLifePlan,
  specs: readonly IslandLifeResourceSpec[],
  options: { seed?: number; excludeTiles?: ReadonlySet<string> } = {},
): IslandLifeResourceSpawn[] {
  const seed = options.seed ?? (plan.seed ^ 0x51a7e5) >>> 0;
  const excluded = options.excludeTiles;
  const { map, sites } = plan;
  const width = map.width;
  const height = map.height;
  const tiles = map.tiles;
  const used = new Set<number>();
  const isExcludedTile = (idx: number): boolean => {
    if (used.has(idx)) return true;
    if (!excluded) return false;
    const tx = idx % width;
    const ty = Math.floor(idx / width);
    return excluded.has(`${tx},${ty}`);
  };
  const result: IslandLifeResourceSpawn[] = [];
  const localCandidates = new Map<string, number[]>();
  const localRadius = (site: IslandLifeSettlementSite): number => site.radius + 10;
  const collectCandidates = (biomes: readonly number[]): number[] => {
    const out: number[] = [];
    for (let ty = 0; ty < height; ty += 1) {
      for (let tx = 0; tx < width; tx += 1) {
        const idx = ty * width + tx;
        const tile = tiles[idx]!;
        if (!biomes.includes(tile)) continue;
        if (isFloodableSandTile(tx, ty, tile)) continue;
        if (isExcludedTile(idx)) continue;
        out.push(idx);
      }
    }
    return out;
  };
  const shuffle = <T>(items: T[], rng: () => number): void => {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = items[i]!;
      items[i] = items[j]!;
      items[j] = tmp;
    }
  };
  for (let specIndex = 0; specIndex < specs.length; specIndex += 1) {
    const spec = specs[specIndex]!;
    if (spec.count <= 0) continue;
    const localQuota = Math.min(
      LOCAL_RESOURCE_QUOTAS[spec.kind] ?? 0,
      Math.max(0, Math.floor(spec.count / Math.max(1, sites.length))),
    );
    let placed = 0;
    if (localQuota > 0) {
      for (const site of sites) {
        const key = `${specIndex}:${site.index}`;
        let candidates = localCandidates.get(key);
        if (!candidates) {
          const pool: number[] = [];
          const maxDist = localRadius(site);
          for (let ty = 0; ty < height; ty += 1) {
            for (let tx = 0; tx < width; tx += 1) {
              const idx = ty * width + tx;
              const tile = tiles[idx]!;
              if (!spec.biomes.includes(tile)) continue;
              if (isFloodableSandTile(tx, ty, tile)) continue;
              if (isExcludedTile(idx)) continue;
              const dist = Math.hypot(tx + 0.5 - site.x, ty + 0.5 - site.y);
              if (dist > maxDist) continue;
              if (dist <= site.radius) continue;
              pool.push(idx);
            }
          }
          const rng = mulberry32(hash32(seed, 0x9e11, specIndex, site.index));
          shuffle(pool, rng);
          localCandidates.set(key, pool);
          candidates = pool;
        }
        let taken = 0;
        for (let i = 0; i < candidates.length && taken < localQuota; i += 1) {
          const idx = candidates[i]!;
          if (used.has(idx)) continue;
          const tx = idx % width;
          const ty = Math.floor(idx / width);
          if (excluded?.has(`${tx},${ty}`)) continue;
          used.add(idx);
          result.push({ kind: spec.kind, x: tx + 0.5, y: ty + 0.5 });
          taken += 1;
          placed += 1;
        }
      }
    }
    let remaining = spec.count - placed;
    if (remaining <= 0) continue;
    const pool = collectCandidates(spec.biomes);
    const rng = mulberry32(hash32(seed, 0x9e12, specIndex));
    shuffle(pool, rng);
    for (const idx of pool) {
      if (remaining <= 0) break;
      if (used.has(idx)) continue;
      const tx = idx % width;
      const ty = Math.floor(idx / width);
      if (excluded?.has(`${tx},${ty}`)) continue;
      used.add(idx);
      result.push({ kind: spec.kind, x: tx + 0.5, y: ty + 0.5 });
      remaining -= 1;
    }
  }
  return result;
}
