/**
 * Shared animal foraging/activity helpers.
 *
 * Every species executes the same six base behaviors
 * (`rest` / `forage` / `move` / `flee` / `pursue` / `social`); species
 * differences live in `SPECIES_FORAGE_DEFS` and in the heritable foraging
 * strategy derived below from existing genome loci (foraging, metabolism,
 * fearfulness, sociability, speed). No new genome loci or snapshot fields are
 * introduced: the strategy is a deterministic pure function of genome + species.
 */
import {
  FORAGE_BIOME_DENSITY,
  SPECIES_FORAGE_DEFS,
  type AnimalBaseBehavior,
  type AnimalBehavior,
  type AnimalSpecies,
  type ForageBiome,
  type SpeciesActivityWeights,
  type SpeciesForageDef,
} from "./content.js";
import type { AnimalGenomeComponent } from "./components.js";
import { expressAnimalGenome } from "./genetics.js";
import { ECOLOGY_GRAZING_RESERVE } from "./ecology.js";
import { forageBiomeAtTile, speciesCanForageBiome } from "./lifecycle.js";
import { isWalkableTile, type TownMap } from "./map.js";
import { clamp, hash32 } from "./random.js";

// ---------------------------------------------------------------------------
// Base behavior mapping (legacy wire/trace labels stay unchanged)
// ---------------------------------------------------------------------------

export const ANIMAL_ACTIVITY_LABEL_BASE: Readonly<Record<AnimalBehavior, AnimalBaseBehavior>> =
  Object.freeze({
    grazing: "forage",
    pecking: "forage",
    resting: "rest",
    sleeping: "rest",
    wandering: "move",
    patrolling: "move",
    fleeing: "flee",
    hunting: "pursue",
    eating: "forage",
    following: "social",
    herding: "social",
  });

/** Pure mapping from an existing wire label to the shared base behavior. */
export function baseBehaviorForLabel(label: AnimalBehavior): AnimalBaseBehavior {
  return ANIMAL_ACTIVITY_LABEL_BASE[label];
}

/** Pure mapping from a shared base behavior to the species' wire-visible label. */
export function behaviorLabelForBase(
  species: AnimalSpecies,
  base: AnimalBaseBehavior,
  options?: { sleeping?: boolean },
): AnimalBehavior {
  const def = SPECIES_FORAGE_DEFS[species];
  switch (base) {
    case "rest":
      return options?.sleeping === true ? "sleeping" : def.restLabel;
    case "forage":
      return def.forageLabel;
    case "move":
      return def.moveLabel;
    case "flee":
      return "fleeing";
    case "pursue":
      return "hunting";
    case "social":
      return def.socialLabel;
  }
}

// ---------------------------------------------------------------------------
// Heritable foraging strategy
// ---------------------------------------------------------------------------

export interface AnimalForagingPhenotypes {
  foraging: number;
  metabolism: number;
  fearfulness: number;
  sociability: number;
  speed: number;
}

/**
 * Per-individual foraging/activity strategy derived from species parameters
 * plus existing heritable phenotypes (all pure, deterministic, 0..1 inputs).
 *
 * Evolutionary semantics:
 * - higher `foraging`: higher patch-switch threshold (leaves a thinning patch
 *   sooner), wider search radius/exploration, stronger forage bias;
 * - higher `metabolism`: more hunger-driven foraging, less rest, higher hunger
 *   threshold;
 * - higher `fearfulness`: narrower exploration and lower risk tolerance;
 * - higher `sociability`: more social/herding time;
 * - higher `speed`: wider exploration and more move time.
 */
export interface AnimalForagingStrategy {
  species: AnimalSpecies;
  phenotypes: AnimalForagingPhenotypes;
  patchRadius: number;
  depletionThreshold: number;
  searchRadius: number;
  searchStep: number;
  /** Relative exploration scale (~0.5..1.5). */
  exploration: number;
  /** Relative willingness to take risks away from cover (~0.25..1.75). */
  riskTolerance: number;
  forageBias: number;
  restBias: number;
  hungerThreshold: number;
  satietyTarget: number;
  activityWeights: SpeciesActivityWeights;
  boutLegacyTicks: {
    forage: number;
    rest: number;
    move: number;
    social: number;
  };
}

/** Pure strategy derivation from species parameters + existing genome loci. */
export function deriveAnimalForagingStrategy(
  species: AnimalSpecies,
  genome: Pick<AnimalGenomeComponent, "loci">,
): AnimalForagingStrategy {
  const base: SpeciesForageDef = SPECIES_FORAGE_DEFS[species];
  const expressed = expressAnimalGenome(genome as AnimalGenomeComponent);
  const phenotypes: AnimalForagingPhenotypes = {
    foraging: expressed.foraging,
    metabolism: expressed.metabolism,
    fearfulness: expressed.fearfulness,
    sociability: expressed.sociability,
    speed: expressed.speed,
  };
  const F = phenotypes.foraging;
  const M = phenotypes.metabolism;
  const Ff = phenotypes.fearfulness;
  const S = phenotypes.sociability;
  const Sp = phenotypes.speed;

  const exploration = clamp(
    0.95 + 0.55 * (F - 0.5) + 0.25 * (Sp - 0.5) - 0.35 * (Ff - 0.5),
    0.45,
    1.6,
  );
  const depletionThreshold = clamp(base.depletionThreshold + 0.14 * (F - 0.5), 0.05, 0.85);
  const searchRadius = Math.max(1, Math.round(base.searchRadius * exploration));
  const riskTolerance = clamp(
    1.0 - 0.65 * (Ff - 0.5) + 0.25 * (F - 0.5) + 0.15 * (Sp - 0.5),
    0.25,
    1.75,
  );
  const forageBias = clamp(
    1.0 + 0.35 * (F - 0.5) + 0.15 * (M - 0.5) - 0.10 * (Ff - 0.5),
    0.5,
    1.5,
  );
  const restBias = clamp(
    1.0 - 0.30 * (F - 0.5) - 0.20 * (M - 0.5) - 0.20 * (Ff - 0.5) + 0.15 * (S - 0.5),
    0.5,
    1.5,
  );
  const satietyTarget = clamp(base.satietyTarget + 6 * (F - 0.5) - 5 * (M - 0.5), 55, 99);
  const hungerThreshold = clamp(base.hungerThreshold + 4 * (M - 0.5) - 3 * (F - 0.5), 20, 85);

  const activityWeights: SpeciesActivityWeights = {
    forage: Math.max(0.01, base.activityWeights.forage * forageBias),
    rest: Math.max(0.01, base.activityWeights.rest * restBias),
    move:
      Math.max(0.01, base.activityWeights.move) *
      (0.75 + 0.5 * exploration) *
      (0.8 + 0.4 * riskTolerance),
    social:
      Math.max(0.01, base.activityWeights.social) *
      (0.65 + 0.7 * clamp(S, 0, 1)),
  };

  return {
    species,
    phenotypes,
    patchRadius: base.patchRadius,
    depletionThreshold,
    searchRadius,
    searchStep: Math.max(1, Math.floor(base.searchStep)),
    exploration,
    riskTolerance,
    forageBias,
    restBias,
    hungerThreshold,
    satietyTarget,
    activityWeights,
    boutLegacyTicks: {
      forage: Math.max(
        0.05,
        base.forageBoutLegacyTicks * (0.9 + 0.2 * (1 - F) + 0.1 * M),
      ),
      rest: Math.max(0.05, base.restBoutLegacyTicks * (0.8 + 0.4 * (1 - M) + 0.2 * (1 - F))),
      move: Math.max(0.05, base.moveBoutLegacyTicks * (0.8 + 0.4 * exploration)),
      social: Math.max(0.05, base.socialBoutLegacyTicks * (0.8 + 0.4 * S)),
    },
  };
}

// ---------------------------------------------------------------------------
// Local patch biomass + live forage tile search
// ---------------------------------------------------------------------------

/** Biomass ratio (standing / capacity) of the local forage patch around a tile. */
export function localForagePatchRatio(
  map: TownMap,
  eco: { plantBiomass: readonly number[] },
  species: AnimalSpecies,
  centerTile: number,
  radius: number,
): number {
  const r = Math.max(0, Math.floor(radius));
  const cx = centerTile % map.width;
  const cy = Math.floor(centerTile / map.width);
  let biomass = 0;
  let capacity = 0;
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
      const tile = y * map.width + x;
      const biome = forageBiomeAtTile(map, tile);
      if (biome === null || !speciesCanForageBiome(species, biome)) continue;
      const cap = FORAGE_BIOME_DENSITY[biome];
      capacity += cap;
      biomass += Math.min(cap, Math.max(0, eco.plantBiomass[tile] ?? 0));
    }
  }
  return capacity > 0 ? clamp(biomass / capacity, 0, 1) : 0;
}

/** True when the local forage patch around the animal is below its switch threshold. */
export function isLocalForagePatchDepleted(
  map: TownMap,
  eco: { plantBiomass: readonly number[] },
  species: AnimalSpecies,
  centerTile: number,
  strategy: Pick<AnimalForagingStrategy, "patchRadius" | "depletionThreshold">,
): boolean {
  return (
    localForagePatchRatio(map, eco, species, centerTile, strategy.patchRadius) <=
    strategy.depletionThreshold
  );
}

export interface ForageTileSearchOptions {
  /** Anchor tile for species home-range limits (e.g. farmyard/stable/pasture). */
  homeTile?: number;
  /** Max distance from homeTile when > 0. */
  homeRangeRadius?: number;
  /** Extra species-specific filter (e.g. livestock restricted to pasture). */
  allowed?: (tile: number, biome: ForageBiome) => boolean;
  /** Preferred biome gets a small score bonus (e.g. favoriteBiome). */
  preferredBiome?: ForageBiome | null;
  /** If true, only fall back to other biomes when no preferred-biome candidate exists. */
  strictPreferredBiome?: boolean;
  /** Current local patch ratio; used to require a meaningful improvement. */
  currentRatio?: number;
  /** Minimum ratio improvement over the current patch (default 0.06). */
  minImprovement?: number;
  seed?: number;
  eid?: number;
  tick?: number;
}

export interface ForageTileCandidate {
  tile: number;
  /** Standing biomass ratio 0..1 of tile capacity. */
  ratio: number;
  /** Chebyshev distance from the origin tile. */
  distance: number;
}

/**
 * Deterministic search for a nearby live forage tile meaningfully richer than
 * the current depleted patch. Scans every Chebyshev ring around `fromTile`
 * outward (searchStep only batches early-stop checks; all rings are covered so
 * `searchStep > 1` never skips even rings), skips unreachable/non-walkable
 * tiles, respects optional domestic home range and species filters, and scores
 * by biomass quality minus travel distance with heritable richness weights.
 * Returns null if no tile improves on the current patch by the required
 * margin, preventing equal-quality churn on uniformly depleted ground.
 */
export function findNearbyLiveForageTile(
  map: TownMap,
  eco: { plantBiomass: readonly number[] },
  species: AnimalSpecies,
  fromTile: number,
  strategy: Pick<
    AnimalForagingStrategy,
    "searchRadius" | "searchStep" | "depletionThreshold" | "exploration" | "riskTolerance" | "phenotypes" | "patchRadius"
  >,
  options: ForageTileSearchOptions = {},
): ForageTileCandidate | null {
  const radius = Math.max(1, Math.round(strategy.searchRadius));
  const ringBatch = Math.max(1, Math.floor(strategy.searchStep));
  const cx = fromTile % map.width;
  const cy = Math.floor(fromTile / map.width);
  const homeX = options.homeTile !== undefined ? options.homeTile % map.width : 0;
  const homeY =
    options.homeTile !== undefined ? Math.floor(options.homeTile / map.width) : 0;
  const homeRange = Math.max(0, options.homeRangeRadius ?? 0);
  const allowed =
    options.allowed ?? ((_tile: number, biome: ForageBiome) => speciesCanForageBiome(species, biome));
  const currentRatio =
    options.currentRatio ??
    localForagePatchRatio(map, eco, species, fromTile, strategy.patchRadius ?? 0);
  const minImprovement = Math.max(0, options.minImprovement ?? 0.06);
  const minimumRatio = currentRatio + minImprovement;
  if (minimumRatio >= 1) return null;
  const strictFloor = Math.max(minimumRatio, strategy.depletionThreshold);
  const earlyStopRatio = clamp(Math.max(strictFloor + 0.1, minimumRatio + 0.15), 0, 1);
  const richnessWeight =
    12 + 14 * strategy.phenotypes.foraging + 6 * (strategy.exploration - 0.5);
  const travelCost = 2.0 / Math.max(0.5, strategy.exploration);

  const consider = (
    dx: number,
    dy: number,
    floorRatio: number,
    preferredOnly: boolean,
  ): { tile: number; ratio: number; distance: number; score: number } | null => {
    const tx = cx + dx;
    const ty = cy + dy;
    if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return null;
    const tile = ty * map.width + tx;
    if (tile === fromTile || !isWalkableTile(map, tx, ty)) return null;
    if (homeRange > 0 && options.homeTile !== undefined) {
      if (Math.max(Math.abs(tx - homeX), Math.abs(ty - homeY)) > homeRange) return null;
    }
    const biome = forageBiomeAtTile(map, tile);
    if (biome === null || !allowed(tile, biome)) return null;
    if (preferredOnly && options.preferredBiome != null && biome !== options.preferredBiome) {
      return null;
    }
    const capacity = FORAGE_BIOME_DENSITY[biome];
    const biomass = Math.max(0, eco.plantBiomass[tile] ?? 0);
    if (biomass <= ECOLOGY_GRAZING_RESERVE + 0.01) return null;
    const ratio = clamp(biomass / capacity, 0, 1);
    if (ratio < floorRatio) return null;
    const distance = Math.max(Math.abs(dx), Math.abs(dy));
    let score =
      ratio * richnessWeight -
      distance * travelCost +
      (options.preferredBiome === biome ? 2.5 : 0);
    if (options.seed !== undefined) {
      score +=
        ((hash32(options.seed, options.eid ?? 0, options.tick ?? 0, tile, 0xfa4) >>> 0) /
          4294967296) *
        1.25;
    }
    return { tile, ratio, distance, score };
  };

  const scan = (
    floorRatio: number,
    earlyStop: boolean,
    preferredOnly: boolean,
  ): ForageTileCandidate | null => {
    let best: ForageTileCandidate | null = null;
    let bestScore = -Infinity;
    for (let ring = 1; ring <= radius; ring += 1) {
      const ringTiles: Array<readonly [number, number]> = [];
      for (let dx = -ring; dx <= ring; dx += 1) {
        ringTiles.push([dx, -ring]);
        if (ring > 0) ringTiles.push([dx, ring]);
      }
      for (let dy = -ring + 1; dy <= ring - 1; dy += 1) {
        ringTiles.push([-ring, dy]);
        ringTiles.push([ring, dy]);
      }
      for (const [dx, dy] of ringTiles) {
        const candidate = consider(dx, dy, floorRatio, preferredOnly);
        if (candidate === null) continue;
        if (
          candidate.score > bestScore + 1e-9 ||
          (Math.abs(candidate.score - bestScore) <= 1e-9 &&
            best !== null &&
            candidate.tile < best.tile)
        ) {
          bestScore = candidate.score;
          best = { tile: candidate.tile, ratio: candidate.ratio, distance: candidate.distance };
        }
      }
      if (
        earlyStop &&
        best !== null &&
        best.ratio >= earlyStopRatio &&
        (ring === radius || ring % ringBatch === 0 || ringBatch > radius)
      ) {
        break;
      }
    }
    return best;
  };

  const scanWithPreference = (floorRatio: number): ForageTileCandidate | null => {
    if (options.strictPreferredBiome === true && options.preferredBiome != null) {
      const preferred = scan(floorRatio, true, true);
      if (preferred !== null) return preferred;
    }
    return scan(floorRatio, true, false);
  };

  return scanWithPreference(strictFloor) ?? (minimumRatio < strictFloor ? scanWithPreference(minimumRatio) : null);
}

/** Species anchor radius for live-forage search (0 = free roaming). */
export function speciesForageDef(species: AnimalSpecies): SpeciesForageDef {
  return SPECIES_FORAGE_DEFS[species];
}
