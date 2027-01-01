/**
 * Deterministic animal herd/sounder/warren/pack spawn planner for the
 * living-island scenario. Animals spawn in compact social groups on safe land
 * tiles (grouped around a shared center) instead of uniformly scattered.
 */
import {
  PLAYER_RADIUS,
  TILE_FOREST,
  TILE_GRASS,
  TILE_WATER,
  hash32,
  isPositionSafeFromTide,
  isPositionWalkable,
  isTideFloodableTile,
  mulberry32,
  tileAt,
  type IslandMap,
  type Vec2,
} from "./map.js";

export type HerdSpecies = "rabbit" | "boar" | "wolf";

export interface HerdSpawnMember {
  x: number;
  y: number;
  sex: "m" | "f";
}

export interface AnimalHerdPlan {
  id: string;
  species: HerdSpecies;
  x: number;
  y: number;
  members: HerdSpawnMember[];
}

export interface AnimalHerdPlanOptions {
  seed: number;
  /** Tile keys (e.g. resources, clearings, occupied entity tiles). */
  excludeTiles?: ReadonlySet<string>;
  /** Optional point that herd centers must stay at least `minCenterDistance` away from. */
  minCenterDistanceFrom?: Vec2;
  minCenterDistance?: number;
  /** Optional centers of already placed groups/herds. */
  avoidCenters?: ReadonlyArray<Vec2>;
  avoidDistance?: number;
  /** Preferred minimum distance between groups of this species. */
  minSpacing?: number;
  /** Candidate centers within `nearMaxDistance` of any of these points are preferred. */
  nearAnchors?: ReadonlyArray<Vec2>;
  nearMaxDistance?: number;
  salt?: number;
}

const TARGET_GROUP_SIZE: Readonly<Record<HerdSpecies, number>> = Object.freeze({
  rabbit: 6,
  boar: 5,
  wolf: 4,
});

const MEMBER_SPAWN_RADIUS: Readonly<Record<HerdSpecies, number>> = Object.freeze({
  rabbit: 3.2,
  boar: 3.6,
  wolf: 2.8,
});

const CENTER_SPACING: Readonly<Record<HerdSpecies, number>> = Object.freeze({
  rabbit: 14,
  boar: 16,
  wolf: 12,
});

const SPECIES_BIOMES: Readonly<Record<HerdSpecies, readonly number[]>> = Object.freeze({
  rabbit: [TILE_GRASS, TILE_FOREST],
  boar: [TILE_GRASS, TILE_FOREST],
  wolf: [TILE_FOREST, TILE_GRASS],
});

const SPECIES_SALT: Readonly<Record<HerdSpecies, number>> = Object.freeze({
  rabbit: 0x11,
  boar: 0x22,
  wolf: 0x33,
});

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
}

/** Split `count` into compact group sizes using the species target size. */
export function splitAnimalHerdSizes(species: HerdSpecies, count: number): number[] {
  const total = Math.max(0, Math.floor(count));
  if (total === 0) return [];
  const target = TARGET_GROUP_SIZE[species];
  const groupCount = Math.max(1, Math.ceil(total / target));
  const base = Math.floor(total / groupCount);
  const remainder = total % groupCount;
  const sizes: number[] = [];
  for (let i = 0; i < groupCount; i += 1) {
    sizes.push(base + (i < remainder ? 1 : 0));
  }
  return sizes;
}

function memberTilesAround(
  map: IslandMap,
  centerTx: number,
  centerTy: number,
  radius: number,
  biomes: readonly number[],
  occupied: ReadonlySet<string>,
  seed: number,
): Vec2[] {
  const limit = Math.ceil(radius) + 1;
  const r2 = (radius + 0.35) * (radius + 0.35);
  const candidates: Array<{ x: number; y: number; d2: number; jitter: number }> = [];
  for (let dy = -limit; dy <= limit; dy += 1) {
    for (let dx = -limit; dx <= limit; dx += 1) {
      const tx = centerTx + dx;
      const ty = centerTy + dy;
      if (tx < 1 || ty < 1 || tx >= map.width - 1 || ty >= map.height - 1) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const tile = tileAt(map, tx, ty);
      if (tile === TILE_WATER || !biomes.includes(tile)) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      if (occupied.has(`${tx},${ty}`)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionWalkable(map, x, y, PLAYER_RADIUS)) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      candidates.push({
        x,
        y,
        d2,
        jitter: hash32(seed, tx, ty, 0x5e17) / 4294967296,
      });
    }
  }
  candidates.sort((a, b) => a.d2 - b.d2 || a.jitter - b.jitter || a.y - b.y || a.x - b.x);
  return candidates.map((entry) => ({ x: entry.x, y: entry.y }));
}

/**
 * Plan deterministic animal groups (rabbit warrens, boar sounders, wolf packs)
 * as compact clusters around well-spaced safe centers.
 */
export function planAnimalHerds(
  map: IslandMap,
  species: HerdSpecies,
  count: number,
  options: AnimalHerdPlanOptions,
): AnimalHerdPlan[] {
  const sizes = splitAnimalHerdSizes(species, count);
  if (sizes.length === 0) return [];
  const seed = options.seed >>> 0;
  const salt = options.salt ?? 0;
  const speciesSalt = SPECIES_SALT[species];
  const biomes = SPECIES_BIOMES[species];
  const skipBiome = species === "wolf" ? TILE_GRASS : -1;
  const occupied = new Set<string>(options.excludeTiles ?? []);
  const centers: Array<{ tx: number; ty: number; x: number; y: number }> = [];
  const primaryTiles: Array<{ tx: number; ty: number }> = [];
  const fallbackTiles: Array<{ tx: number; ty: number }> = [];
  const minDistance = options.minCenterDistance ?? 0;
  const minFrom = options.minCenterDistanceFrom;
  const avoidCenters = options.avoidCenters ?? [];
  const avoidDistance = options.avoidDistance ?? 0;

  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 1; tx < map.width - 1; tx += 1) {
      const tile = tileAt(map, tx, ty);
      if (tile === TILE_WATER || !biomes.includes(tile)) continue;
      if (isTideFloodableTile(tx, ty, tile)) continue;
      const key = `${tx},${ty}`;
      if (occupied.has(key)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (!isPositionWalkable(map, x, y, PLAYER_RADIUS)) continue;
      if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
      if (minFrom && minDistance > 0 && Math.hypot(x - minFrom.x, y - minFrom.y) < minDistance) {
        continue;
      }
      let tooCloseToAvoid = false;
      if (avoidDistance > 0) {
        for (const avoid of avoidCenters) {
          if (Math.hypot(x - avoid.x, y - avoid.y) < avoidDistance) {
            tooCloseToAvoid = true;
            break;
          }
        }
      }
      if (tooCloseToAvoid) continue;
      centers.push({ tx, ty, x, y });
    }
  }
  // For wolves prefer forest tiles; add grass fallback candidates only if
  // forest candidates cannot satisfy the requested packs.
  if (species === "wolf") {
    const forestOnly: typeof centers = [];
    const grassOnly: typeof centers = [];
    for (const center of centers) {
      if (tileAt(map, center.tx, center.ty) === TILE_FOREST) forestOnly.push(center);
      else grassOnly.push(center);
    }
    centers.length = 0;
    centers.push(...forestOnly, ...grassOnly);
  }
  const rng = mulberry32(hash32(seed, salt, speciesSalt, 0x4e57));
  shuffleInPlace(centers, rng);
  const nearAnchors = options.nearAnchors ?? [];
  const nearMaxDistance = options.nearMaxDistance ?? 0;
  if (nearAnchors.length > 0 && nearMaxDistance > 0) {
    const near: typeof centers = [];
    const far: typeof centers = [];
    for (const center of centers) {
      let isNear = false;
      for (const anchor of nearAnchors) {
        if (Math.hypot(center.x - anchor.x, center.y - anchor.y) <= nearMaxDistance) {
          isNear = true;
          break;
        }
      }
      if (isNear) near.push(center);
      else far.push(center);
    }
    centers.length = 0;
    centers.push(...near, ...far);
  }
  // Deterministic spatial fallback order is preserved if spacing relaxes.
  const spacingBase = options.minSpacing ?? CENTER_SPACING[species];
  const plans: AnimalHerdPlan[] = [];
  const memberSeedBase = hash32(seed, salt, speciesSalt, 0x4d42);
  for (let groupIndex = 0; groupIndex < sizes.length; groupIndex += 1) {
    const size = sizes[groupIndex]!;
    let chosen: { tx: number; ty: number; x: number; y: number; tiles: Vec2[] } | null = null;
    for (let spacingScale = 1; spacingScale >= 0 && chosen === null; spacingScale -= 1) {
      const minSpacing = spacingBase * spacingScale;
      for (const candidate of centers) {
        if (minSpacing > 0) {
          let crowded = false;
          for (const existing of plans) {
            if (Math.hypot(candidate.x - existing.x, candidate.y - existing.y) < minSpacing) {
              crowded = true;
              break;
            }
          }
          if (crowded) continue;
        }
        const tiles = memberTilesAround(
          map,
          candidate.tx,
          candidate.ty,
          MEMBER_SPAWN_RADIUS[species],
          biomes,
          occupied,
          memberSeedBase + groupIndex * 131,
        );
        if (tiles.length < size) continue;
        chosen = { ...candidate, tiles: tiles.slice(0, size) };
        break;
      }
    }
    if (chosen === null) {
      throw new Error(
        `planAnimalHerds: unable to place ${species} herd ${groupIndex + 1} (${size} members)`,
      );
    }
    const id = `${species}-${groupIndex + 1}`;
    const members: HerdSpawnMember[] = chosen.tiles.map((tile, index) => ({
      x: tile.x,
      y: tile.y,
      sex: index % 2 === 0 ? "m" : "f",
    }));
    for (const member of members) {
      occupied.add(`${Math.floor(member.x)},${Math.floor(member.y)}`);
    }
    occupied.add(`${chosen.tx},${chosen.ty}`);
    plans.push({
      id,
      species,
      x: chosen.x,
      y: chosen.y,
      members,
    });
  }
  return plans;
}
