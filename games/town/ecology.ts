/**
 * Local, conserved ecology for the town.
 *
 * Root cells are 2x2 map tiles (64x64 = 4096 cells). Each cell stores soil
 * water, soil nutrients, litter, decomposer (fungi) biomass and standing-water
 * depth; each map tile stores one rooted plant patch's standing biomass.
 * Growth, senescence, local grazing, seed dispersal only from neighbouring
 * living patches, decomposition and hazard stress all move matter between
 * these stocks. There is no automatic restock of an extinct patch group.
 *
 * Work is driven by deterministic per-item wake slots spread across the game
 * day (`ECOLOGY_SLOTS` slots/day, assigned from seed + tile/cell id). The
 * schedule is derived purely from absolute tick and seed, so restarts never
 * duplicate or lose a wake-up and iteration order never affects results.
 */
import type { World } from "../../src/core/world.js";
import type { GameContext, CommandHandler, SessionInfo } from "../../src/game/definition.js";
import {
  FORAGE_BIOME_DENSITY,
  HAZARD_DEFS,
  SEASON_FORAGE_REGROWTH,
  TOWN_TICKS_PER_DAY,
  roundTownQuantity,
  seasonForDay,
  type ForageBiome,
  type WeatherKind,
} from "./content.js";
import {
  TownClock,
  TownEcology,
  TownForage,
  TownHazards,
  TownWeather,
  TownWorldMeta,
  type ActiveHazard,
  type TownEcologyComponent,
  type TownForageComponent,
} from "./components.js";
import {
  FORAGE_REGROWTH_RATE,
  FORAGE_WEATHER_REGROWTH,
  createInitialForage,
  forageBiomeAtTile,
} from "./lifecycle.js";
import { getWorldEntity } from "./helpers.js";
import { hash32 } from "./random.js";
import type { TownMap } from "./map.js";

export const ECOLOGY_SOIL_COLS = 64;
export const ECOLOGY_SOIL_CELL_SIZE = 2;
export const ECOLOGY_SOIL_COUNT = ECOLOGY_SOIL_COLS * ECOLOGY_SOIL_COLS;
export const ECOLOGY_SLOTS = 240;

/** Standing biomass below this dies and transfers its nutrient content to litter. */
export const ECOLOGY_PLANT_MIN = 0.015;
/** Root/regrowth reserve left by animal grazing (visitor harvest may deplete it). */
export const ECOLOGY_GRAZING_RESERVE = 0.08;
/** Nutrient content per unit of plant biomass (nutrient-index units). */
export const ECOLOGY_PLANT_NUTRIENT_RATIO = 0.4;
/** Fraction of grazed biomass nutrients returned to local litter as dung. */
export const ECOLOGY_DUNG_FRACTION = 0.25;
/** Fraction of decomposed litter entering decomposer biomass (rest -> soil). */
export const ECOLOGY_FUNGI_FRACTION = 0.15;
/** Fraction of fungi turning over to soil nutrients per wake pass. */
export const ECOLOGY_FUNGI_TURNOVER = 0.02;
/** Fraction of plant standing biomass senescing per wake pass (daily). */
export const ECOLOGY_SENESCENCE_RATE = 0.02;
/** Daily establishment chance (%) from a living neighbour when water/nutrients allow. */
export const ECOLOGY_ESTABLISH_CHANCE = 20;

const DEFAULT_WATER = 58;
const DEFAULT_NUTRIENTS = 46;
const DEFAULT_LITTER = 18;
const DEFAULT_FUNGI = 26;

interface EcologySchedule {
  readonly slotByTile: Uint8Array;
  readonly tilesBySlot: number[][];
  readonly slotByCell: Uint8Array;
  readonly cellsBySlot: number[][];
  /** Static baseline standing-water depth per root cell (0..40). */
  readonly baseDepth: Float32Array;
}

const scheduleCache = new WeakMap<TownMap, { seed: number; schedule: EcologySchedule }>();

export function ecologyTileCapacity(map: TownMap, tile: number): number {
  const biome = forageBiomeAtTile(map, tile);
  if (biome === null) return 0;
  return FORAGE_BIOME_DENSITY[biome];
}

/** Soil cell index for a map tile at 2x2-tile resolution. */
export function ecologyCellForTile(map: TownMap, tile: number): number {
  const tx = tile % map.width;
  const ty = Math.floor(tile / map.width);
  const cx = Math.min(ECOLOGY_SOIL_COLS - 1, Math.floor(tx / ECOLOGY_SOIL_CELL_SIZE));
  const cy = Math.min(ECOLOGY_SOIL_COLS - 1, Math.floor(ty / ECOLOGY_SOIL_CELL_SIZE));
  return cy * ECOLOGY_SOIL_COLS + cx;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function scheduleForMap(map: TownMap, seed: number): EcologySchedule {
  const cached = scheduleCache.get(map);
  if (cached !== undefined && cached.seed === seed) return cached.schedule;
  const slotByTile = new Uint8Array(map.tiles.length);
  const tilesBySlot: number[][] = Array.from({ length: ECOLOGY_SLOTS }, () => []);
  const slotByCell = new Uint8Array(ECOLOGY_SOIL_COUNT);
  const cellsBySlot: number[][] = Array.from({ length: ECOLOGY_SLOTS }, () => []);
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    if (forageBiomeAtTile(map, tile) === null) continue;
    const slot = hash32(seed, tile, 0xec01) % ECOLOGY_SLOTS;
    slotByTile[tile] = slot;
    tilesBySlot[slot]!.push(tile);
  }
  for (let cell = 0; cell < ECOLOGY_SOIL_COUNT; cell += 1) {
    const slot = hash32(seed, cell, 0xec02) % ECOLOGY_SLOTS;
    slotByCell[cell] = slot;
    cellsBySlot[slot]!.push(cell);
  }
  // Static hydrology baseline: water cells hold deep water; wetland cells are
  // shallow; cells touching either bank get a thin film. Bridges/roofs are
  // treated as dry when querying depthAtTile per tile.
  const baseDepth = new Float32Array(ECOLOGY_SOIL_COUNT);
  const cellTileFlood = (cell: number): { water: number; wet: number } => {
    const cx = cell % ECOLOGY_SOIL_COLS;
    const cy = Math.floor(cell / ECOLOGY_SOIL_COLS);
    let water = 0;
    let wet = 0;
    for (let dy = 0; dy < ECOLOGY_SOIL_CELL_SIZE; dy += 1) {
      for (let dx = 0; dx < ECOLOGY_SOIL_CELL_SIZE; dx += 1) {
        const tx = cx * ECOLOGY_SOIL_CELL_SIZE + dx;
        const ty = cy * ECOLOGY_SOIL_CELL_SIZE + dy;
        if (tx >= map.width || ty >= map.height) continue;
        const code = map.tiles[ty * map.width + tx] ?? 7;
        if (code === 0) water += 1;
        else if (code === 13) wet += 1;
      }
    }
    return { water, wet };
  };
  for (let cell = 0; cell < ECOLOGY_SOIL_COUNT; cell += 1) {
    const own = cellTileFlood(cell);
    if (own.water >= 4) {
      // Open water cell: water tiles report deep depth through depthAtTile().
      baseDepth[cell] = 0;
    } else if (own.water > 0) {
      // Mixed bank cell: walkable land beside water gets a shallow edge film.
      baseDepth[cell] = 2 + Math.min(4, own.water * 2) + (hash32(seed, cell, 0xec07) % 2);
    } else if (own.wet > 0) {
      baseDepth[cell] = 5 + Math.min(6, own.wet * 2) + (hash32(seed, cell, 0xec08) % 2);
    } else {
      const cx = cell % ECOLOGY_SOIL_COLS;
      const cy = Math.floor(cell / ECOLOGY_SOIL_COLS);
      let nearWater = false;
      for (let oy = -1; oy <= 1 && !nearWater; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          const nx = cx + ox;
          const ny = cy + oy;
          if (nx < 0 || ny < 0 || nx >= ECOLOGY_SOIL_COLS || ny >= ECOLOGY_SOIL_COLS) continue;
          if (ox === 0 && oy === 0) continue;
          const other = cellTileFlood(ny * ECOLOGY_SOIL_COLS + nx);
          if (other.water > 0 || other.wet > 0) {
            nearWater = true;
            break;
          }
        }
      }
      baseDepth[cell] = nearWater ? 1 + (hash32(seed, cell, 0xec09) % 3) : 0;
    }
  }
  const schedule: EcologySchedule = { slotByTile, tilesBySlot, slotByCell, cellsBySlot, baseDepth };
  scheduleCache.set(map, { seed, schedule });
  return schedule;
}

/** Deterministic wake slot assigned to a rooted tile (0..ECOLOGY_SLOTS-1). */
export function ecologySlotForTile(map: TownMap, seed: number, tile: number): number {
  return scheduleForMap(map, seed).slotByTile[tile] ?? 0;
}

/** Deterministic wake slot assigned to a soil cell (0..ECOLOGY_SLOTS-1). */
export function ecologySlotForCell(seed: number, cell: number): number {
  return hash32(seed, cell, 0xec02) % ECOLOGY_SLOTS;
}

/** Current deterministic ecology wake slot for an absolute world tick. */
export function ecologySlotAtTick(tick: number): number {
  const wrapped = ((tick % TOWN_TICKS_PER_DAY) + TOWN_TICKS_PER_DAY) % TOWN_TICKS_PER_DAY;
  const slot = Math.floor((wrapped * ECOLOGY_SLOTS) / TOWN_TICKS_PER_DAY);
  return Math.min(ECOLOGY_SLOTS - 1, Math.max(0, slot));
}

/** Initial soil/producer grid consistent with an existing TownForage summary. */
export function createInitialEcology(
  map: TownMap,
  seed: number,
  forage: TownForageComponent,
): TownEcologyComponent {
  const soilWater: number[] = new Array(ECOLOGY_SOIL_COUNT);
  const soilNutrients: number[] = new Array(ECOLOGY_SOIL_COUNT);
  const litter: number[] = new Array(ECOLOGY_SOIL_COUNT);
  const fungi: number[] = new Array(ECOLOGY_SOIL_COUNT);
  const depth: number[] = new Array(ECOLOGY_SOIL_COUNT);
  for (let cell = 0; cell < ECOLOGY_SOIL_COUNT; cell += 1) {
    const cx = cell % ECOLOGY_SOIL_COLS;
    const cy = Math.floor(cell / ECOLOGY_SOIL_COLS);
    // 2x2 tiles sampled for local soil character.
    let forest = 0;
    let wet = 0;
    let farm = 0;
    let water = 0;
    let sample = 0;
    for (let dy = 0; dy < ECOLOGY_SOIL_CELL_SIZE; dy += 1) {
      for (let dx = 0; dx < ECOLOGY_SOIL_CELL_SIZE; dx += 1) {
        const tx = cx * ECOLOGY_SOIL_CELL_SIZE + dx;
        const ty = cy * ECOLOGY_SOIL_CELL_SIZE + dy;
        if (tx >= map.width || ty >= map.height) continue;
        sample += 1;
        const code = map.tiles[ty * map.width + tx] ?? 7;
        if (code === 0) water += 1;
        else if (code === 13) wet += 1;
        else if (code === 4 || code === 11 || code === 15) forest += 1;
        else if (code === 5) farm += 1;
      }
    }
    const jitter = (hash32(seed, cell, 0xec03) % 11) - 5;
    const moistureBias = wet * 9 + water * 6 + forest * 2 - farm * 1;
    const nutrientBias = farm * 8 + forest * 5 + wet * 2 - water * 2;
    soilWater[cell] = round6(clamp(DEFAULT_WATER + moistureBias + jitter, 8, 96));
    soilNutrients[cell] = round6(clamp(DEFAULT_NUTRIENTS + nutrientBias + ((hash32(seed, cell, 0xec04) % 9) - 4), 6, 94));
    litter[cell] = round6(clamp(DEFAULT_LITTER + forest * 5 + wet * 3 + ((hash32(seed, cell, 0xec05) % 7) - 3), 2, 90));
    fungi[cell] = round6(clamp(DEFAULT_FUNGI + forest * 4 + wet * 4 + ((hash32(seed, cell, 0xec06) % 7) - 3), 2, 90));
    // Static baseline standing-water depth (hydrology pass updates it).
    depth[cell] = 0;
    void sample;
  }
  const baseDepth = scheduleForMap(map, seed).baseDepth;
  for (let cell = 0; cell < ECOLOGY_SOIL_COUNT; cell += 1) {
    depth[cell] = round6(baseDepth[cell] ?? 0);
  }
  const plantBiomass: number[] = new Array(map.tiles.length).fill(0);
  const rawCapacity: Record<string, number> = {};
  for (const biome of Object.keys(forage.biomes)) rawCapacity[biome] = 0;
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    const biome = forageBiomeAtTile(map, tile);
    if (biome === null) continue;
    rawCapacity[biome] = (rawCapacity[biome] ?? 0) + FORAGE_BIOME_DENSITY[biome];
  }
  // Match the existing summary totals exactly while distributing locally.
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    const biome = forageBiomeAtTile(map, tile);
    if (biome === null) continue;
    const cap = rawCapacity[biome] ?? 0;
    const pool = forage.biomes[biome];
    const perTile = cap > 0 && pool !== undefined ? (pool.biomass / cap) * FORAGE_BIOME_DENSITY[biome] : 0;
    plantBiomass[tile] = round6(Math.max(0, perTile));
  }
  return {
    lastDay: forage.lastRegrowthDay,
    soilWater,
    soilNutrients,
    litter,
    fungi,
    depth,
    plantBiomass,
    plantBirths: 0,
    plantDeaths: 0,
    decomposed: 0,
    grazed: 0,
  };
}

/**
 * Ensure the world has local ecology matching its TownForage summary (also a
 * lazy migration for snapshots that predate the component).
 */
export function ensureTownEcology(
  world: World,
  map: TownMap,
  seed: number,
): { eco: TownEcologyComponent; forage: TownForageComponent; created: boolean } {
  const worldEid = getWorldEntity(world);
  let forage = world.getComponent(worldEid, TownForage);
  if (forage === undefined) {
    // Caller should have initialized forage in onCreate; lazy fallback keeps
    // direct unit worlds working.
    forage = createInitialForage(map);
    world.setComponent(worldEid, TownForage, forage);
  }
  let eco = world.getComponent(worldEid, TownEcology);
  if (eco === undefined) {
    eco = createInitialEcology(map, seed, forage);
    world.setComponent(worldEid, TownEcology, eco);
    return { eco, forage, created: true };
  }
  return { eco, forage, created: false };
}

/** Adjust one tile's rooted patch and keep the TownForage summary in sync. */
export function adjustPlantBiomass(
  eco: TownEcologyComponent,
  forage: TownForageComponent,
  map: TownMap,
  tile: number,
  delta: number,
): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  if (tile < 0 || tile >= eco.plantBiomass.length) return 0;
  const biome = forageBiomeAtTile(map, tile);
  if (biome === null) return 0;
  const capacity = FORAGE_BIOME_DENSITY[biome];
  const before = eco.plantBiomass[tile] ?? 0;
  const next = clamp(before + delta, 0, capacity);
  const actual = next - before;
  if (actual === 0) return 0;
  eco.plantBiomass[tile] = round6(next);
  const pool = forage.biomes[biome];
  if (pool !== undefined) {
    pool.biomass = round6(clamp(pool.biomass + actual, 0, Math.max(pool.capacity, 0)));
  }
  return actual;
}

/** Standing local biomass on a tile. */
export function plantBiomassAt(eco: TownEcologyComponent, tile: number): number {
  return tile >= 0 && tile < eco.plantBiomass.length ? eco.plantBiomass[tile] ?? 0 : 0;
}

/**
 * Consume local rooted biomass (animal grazing / visitor forage / harvest).
 * Returns the amount actually removed; automatically turns a patch into litter
 * when the remainder drops below ECOLOGY_PLANT_MIN. Nutrients removed from the
 * plant are partly returned as dung litter (ECOLOGY_DUNG_FRACTION), the rest is
 * respired/lost (tracked as grazing loss in the ledger).
 */
export function grazeLocalPlant(
  eco: TownEcologyComponent,
  forage: TownForageComponent,
  map: TownMap,
  tile: number,
  biome: ForageBiome,
  amount: number,
  preserveRoot = true,
): { eaten: number; changed: boolean } {
  if (!Number.isFinite(amount) || amount <= 0) return { eaten: 0, changed: false };
  if (forageBiomeAtTile(map, tile) !== biome) return { eaten: 0, changed: false };
  const before = plantBiomassAt(eco, tile);
  if (before <= 0) return { eaten: 0, changed: false };
  const cell = ecologyCellForTile(map, tile);
  if (preserveRoot) {
    const grazeable = Math.max(0, before - ECOLOGY_GRAZING_RESERVE);
    const taken = Math.min(grazeable, amount);
    if (taken <= 0) return { eaten: 0, changed: false };
    const applied = adjustPlantBiomass(eco, forage, map, tile, -taken);
    const actual = Math.max(0, -applied);
    if (actual <= 0) return { eaten: 0, changed: false };
    eco.grazed = round6(eco.grazed + actual);
    eco.litter[cell] = clamp(
      eco.litter[cell]! + actual * ECOLOGY_PLANT_NUTRIENT_RATIO * ECOLOGY_DUNG_FRACTION,
      0,
      100,
    );
    return { eaten: actual, changed: true };
  }
  let eaten = Math.min(before, amount);
  const leftover = before - eaten;
  if (leftover < ECOLOGY_PLANT_MIN && leftover > 0) {
    eaten += leftover;
  }
  // Remove `eaten` from the plant; clamp to available biomass.
  const applied = adjustPlantBiomass(eco, forage, map, tile, -eaten);
  const actual = Math.max(0, -applied);
  if (actual <= 0) return { eaten: 0, changed: false };
  if (leftover < ECOLOGY_PLANT_MIN) {
    // The remaining sliver died; move its nutrient content to litter (tiny).
    const dead = Math.max(0, leftover);
    if (dead > 0) {
      adjustPlantBiomass(eco, forage, map, tile, -dead);
      eco.litter[cell] = clamp(eco.litter[cell]! + dead * ECOLOGY_PLANT_NUTRIENT_RATIO, 0, 100);
    }
    eco.plantDeaths += 1;
  }
  eco.grazed = round6(eco.grazed + actual);
  // Dung returns a fraction of consumed nutrient content locally.
  eco.litter[cell] = clamp(
    eco.litter[cell]! + actual * ECOLOGY_PLANT_NUTRIENT_RATIO * ECOLOGY_DUNG_FRACTION,
    0,
    100,
  );
  return { eaten: actual, changed: true };
}

/**
 * Graze from the local rooted patch around a tile: current tile first, then
 * expanding Chebyshev rings up to `radius` (0 = current tile only, 1 = 3x3).
 * Tiles are ordered by squared distance and tile index; remaining intake spills
 * to the next closest live tile only after closer stock is exhausted. Because
 * per-tile stock is finite and preserves `ECOLOGY_GRAZING_RESERVE`, a local
 * patch eventually depletes and the animal must relocate to keep eating.
 */
export function grazeLocalPatch(
  eco: TownEcologyComponent,
  forage: TownForageComponent,
  map: TownMap,
  centerTile: number,
  radius: number,
  canEatBiome: (biome: ForageBiome) => boolean,
  amount: number,
): { eaten: number; changed: boolean } {
  if (!Number.isFinite(amount) || amount <= 0) return { eaten: 0, changed: false };
  const r = Math.max(0, Math.floor(radius));
  const cx = centerTile % map.width;
  const cy = Math.floor(centerTile / map.width);
  const options: Array<{ tile: number; biome: ForageBiome; dist: number }> = [];
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
      const tile = y * map.width + x;
      const biome = forageBiomeAtTile(map, tile);
      if (biome === null || !canEatBiome(biome)) continue;
      if ((eco.plantBiomass[tile] ?? 0) <= 0) continue;
      options.push({ tile, biome, dist: dx * dx + dy * dy });
    }
  }
  options.sort((a, b) => a.dist - b.dist || a.tile - b.tile);
  let remaining = amount;
  let eaten = 0;
  let changed = false;
  for (const option of options) {
    if (remaining <= 1e-9) break;
    const result = grazeLocalPlant(eco, forage, map, option.tile, option.biome, remaining);
    if (result.eaten > 0) {
      eaten += result.eaten;
      remaining -= result.eaten;
      changed = true;
    }
  }
  return { eaten: round6(eaten), changed };
}

/**
 * Legacy 5x5 helper (kept for callers that want a wider reach). New animal
 * behavior uses the species-sized `grazeLocalPatch`.
 */
export function grazeNearbyForage(
  eco: TownEcologyComponent,
  forage: TownForageComponent,
  map: TownMap,
  centerTile: number,
  canEatBiome: (biome: ForageBiome) => boolean,
  amount: number,
): { eaten: number; changed: boolean } {
  return grazeLocalPatch(eco, forage, map, centerTile, 2, canEatBiome, amount);
}

/** Apply hazard stress to local plants/soil (returns lost plant biomass). */
export function applyEcologyHazardDay(
  eco: TownEcologyComponent,
  forage: TownForageComponent,
  hazard: ActiveHazard,
  map?: TownMap,
): number {
  const def = HAZARD_DEFS[hazard.kind];
  const lossFraction = clamp(def.forageLossPerSeverity * hazard.severity, 0, 1);
  let lostTotal = 0;
  if (lossFraction > 0) {
    if (map !== undefined) {
      for (let tile = 0; tile < eco.plantBiomass.length; tile += 1) {
        const before = eco.plantBiomass[tile] ?? 0;
        if (before <= 0) continue;
        const loss = before * lossFraction;
        const applied = adjustPlantBiomass(eco, forage, map, tile, -loss);
        const actual = Math.max(0, -applied);
        lostTotal += actual;
        const cell = ecologyCellForTile(map, tile);
        eco.litter[cell] = clamp(
          eco.litter[cell]! + actual * ECOLOGY_PLANT_NUTRIENT_RATIO * 0.5,
          0,
          100,
        );
        const left = eco.plantBiomass[tile] ?? 0;
        if (left > 0 && left < ECOLOGY_PLANT_MIN) {
          adjustPlantBiomass(eco, forage, map, tile, -left);
          eco.litter[cell] = clamp(
            eco.litter[cell]! + left * ECOLOGY_PLANT_NUTRIENT_RATIO * 0.5,
            0,
            100,
          );
          eco.plantDeaths += 1;
        }
      }
    } else {
      // Map-free fallback (used by direct unit calls): scale every stock and
      // the matching summary pools by the same fraction so they stay aligned.
      const factor = 1 - lossFraction;
      const width = Math.max(1, Math.round(Math.sqrt(eco.plantBiomass.length)));
      for (let tile = 0; tile < eco.plantBiomass.length; tile += 1) {
        const before = eco.plantBiomass[tile] ?? 0;
        if (before <= 0) continue;
        const after = before * factor;
        lostTotal += before - after;
        eco.plantBiomass[tile] = round6(after);
        if (after < ECOLOGY_PLANT_MIN && after > 0) {
          eco.plantBiomass[tile] = 0;
          eco.plantDeaths += 1;
          const tx = tile % width;
          const ty = Math.floor(tile / width);
          const cx = Math.min(ECOLOGY_SOIL_COLS - 1, Math.floor(tx / ECOLOGY_SOIL_CELL_SIZE));
          const cy = Math.min(ECOLOGY_SOIL_COLS - 1, Math.floor(ty / ECOLOGY_SOIL_CELL_SIZE));
          const cell = cy * ECOLOGY_SOIL_COLS + cx;
          eco.litter[cell] = clamp(
            eco.litter[cell]! + after * ECOLOGY_PLANT_NUTRIENT_RATIO * 0.5,
            0,
            100,
          );
        }
      }
      for (const key of Object.keys(forage.biomes) as ForageBiome[]) {
        const pool = forage.biomes[key];
        if (pool === undefined) continue;
        pool.biomass = round6(clamp(pool.biomass * factor, 0, pool.capacity));
      }
    }
  }
  // Hazard soil-moisture shift (local drought/heat/flood/cold effects).
  let waterDelta = 0;
  if (hazard.kind === "drought") waterDelta = -12 * hazard.severity;
  else if (hazard.kind === "heatwave") waterDelta = -6 * hazard.severity;
  else if (hazard.kind === "coldsnap") waterDelta = -2 * hazard.severity;
  else if (hazard.kind === "flood") waterDelta = 16 * hazard.severity;
  if (waterDelta !== 0) {
    for (let cell = 0; cell < eco.soilWater.length; cell += 1) {
      eco.soilWater[cell] = round6(clamp((eco.soilWater[cell] ?? 0) + waterDelta, 0, 100));
    }
  }
  return round6(lostTotal);
}

function soilWeatherDelta(weather: WeatherKind, season: string, hazard: ActiveHazard | null): number {
  const base =
    weather === "storm"
      ? 20
      : weather === "rain"
        ? 11
        : weather === "overcast"
          ? 1
          : -6;
  const evap = season === "summer" ? 1.35 : season === "winter" ? 0.55 : 1;
  let delta = base - 4 * evap;
  if (hazard !== null) {
    if (hazard.kind === "heatwave") delta -= 4 * hazard.severity;
    else if (hazard.kind === "drought") delta -= 8 * hazard.severity;
    else if (hazard.kind === "coldsnap") delta -= 1.5 * hazard.severity;
    else if (hazard.kind === "flood") delta += 12 * hazard.severity;
  }
  return delta;
}

function temperatureFactor(tempC: number, hazard: ActiveHazard | null): number {
  let factor = clamp((tempC + 8) / 28, 0.25, 1.2);
  if (hazard?.kind === "coldsnap") factor *= clamp(1 - 0.15 * hazard.severity, 0.35, 1);
  return factor;
}

export interface EcologySlotResult {
  ecoChanged: boolean;
  forageChanged: boolean;
  cellsProcessed: number;
  tilesProcessed: number;
}

/** Process one deterministic wake slot (soil cells + rooted plant patches). */
export function processEcologySlot(
  map: TownMap,
  seed: number,
  eco: TownEcologyComponent,
  forage: TownForageComponent,
  slot: number,
  context: {
    day: number;
    weather: WeatherKind;
    hazard: ActiveHazard | null;
    temperature: number;
    tick: number;
  },
): EcologySlotResult {
  const schedule = scheduleForMap(map, seed);
  const season = seasonForDay(context.day);
  const waterDelta = soilWeatherDelta(context.weather, season, context.hazard);
  const tempFactor = temperatureFactor(context.temperature, context.hazard);
  let ecoChanged = false;
  let forageChanged = false;

  // 1) Soil water recharge/evaporation + decomposer/litter turnover.
  const cells = schedule.cellsBySlot[slot] ?? [];
  for (const cell of cells) {
    let water = clamp((eco.soilWater[cell] ?? 0) + waterDelta, 0, 100);
    let nutrients = clamp(eco.soilNutrients[cell] ?? 0, 0, 100);
    let litter = clamp(eco.litter[cell] ?? 0, 0, 100);
    let fungi = clamp(eco.fungi[cell] ?? 0, 0, 100);
    const activity = clamp(water / 60, 0.1, 1.1) * tempFactor;
    if (litter > 0) {
      const decomposed = Math.min(
        litter,
        litter * 0.15 * activity + Math.min(litter, 0.01 * activity),
      );
      if (decomposed > 0) {
        litter -= decomposed;
        const toFungi = decomposed * ECOLOGY_FUNGI_FRACTION;
        const toSoil = decomposed - toFungi;
        fungi += toFungi;
        nutrients += toSoil;
        eco.decomposed = round6(eco.decomposed + decomposed);
      }
    }
    if (fungi > 0) {
      const turnover = fungi * ECOLOGY_FUNGI_TURNOVER * clamp(activity, 0.25, 1.2);
      fungi -= turnover;
      nutrients += turnover;
    }
    // Keep the local ledger closed if a cap would overflow: park excess in litter.
    if (nutrients > 100) {
      litter = clamp(litter + (nutrients - 100), 0, 100);
      nutrients = 100;
    }
    if (fungi > 100) {
      const excess = fungi - 100;
      fungi = 100;
      litter = clamp(litter + excess, 0, 100);
    }
    if (litter > 100) litter = 100;
    eco.soilWater[cell] = round6(water);
    eco.soilNutrients[cell] = round6(nutrients);
    eco.litter[cell] = round6(litter);
    eco.fungi[cell] = round6(fungi);
    // Standing-water depth: baseline + weather film + hazard surge/drawdown.
    const baseDepth = schedule.baseDepth[cell] ?? 0;
    let depth = baseDepth;
    if (baseDepth > 0) {
      if (context.weather === "storm") depth += 3;
      else if (context.weather === "rain") depth += 1;
      if (context.hazard !== null) {
        if (context.hazard.kind === "flood") depth += 6 * context.hazard.severity;
        else if (context.hazard.kind === "drought") depth -= 2 * context.hazard.severity;
        else if (context.hazard.kind === "heatwave") depth -= context.hazard.severity;
      }
      depth = clamp(depth, 0, 40);
    }
    eco.depth[cell] = round6(depth);
    ecoChanged = true;
  }

  // 2) Rooted plant patches waking in this slot.
  const weatherRegrowth = FORAGE_WEATHER_REGROWTH[context.weather] ?? 0.35;
  const seasonRegrowth = SEASON_FORAGE_REGROWTH[season];
  const hazardRegrowth = context.hazard !== null ? HAZARD_DEFS[context.hazard.kind].forageRegrowthFactor : 1;
  const tiles = schedule.tilesBySlot[slot] ?? [];
  for (const tile of tiles) {
    const biome = forageBiomeAtTile(map, tile);
    if (biome === null) continue;
    const capacity = FORAGE_BIOME_DENSITY[biome];
    const cell = ecologyCellForTile(map, tile);
    let water = eco.soilWater[cell] ?? 0;
    let nutrients = eco.soilNutrients[cell] ?? 0;
    const plant = eco.plantBiomass[tile] ?? 0;
    if (plant > 0) {
      const waterFactor = clamp(water / 45, 0, 1.15);
      const nutrientFactor = clamp(nutrients / 32, 0, 1.1);
      const localFactor = Math.min(1, waterFactor, nutrientFactor);
      const potential = capacity * FORAGE_REGROWTH_RATE * weatherRegrowth * seasonRegrowth * hazardRegrowth;
      let growth = Math.max(0, potential * localFactor);
      growth = Math.min(growth, Math.max(0, capacity - plant));
      if (growth > 0) {
        // Consume local soil resources; availability already bounded by localFactor.
        water = clamp(water - growth * 6, 0, 100);
        nutrients = clamp(nutrients - growth * ECOLOGY_PLANT_NUTRIENT_RATIO, 0, 100);
        const afterGrowth = Math.min(capacity, plant + growth);
        const senescence = afterGrowth * ECOLOGY_SENESCENCE_RATE;
        let next = afterGrowth - senescence;
        // Senesced tissue enters litter in nutrient units (closed transfer).
        const cellLitter = clamp((eco.litter[cell] ?? 0) + senescence * ECOLOGY_PLANT_NUTRIENT_RATIO, 0, 100);
        eco.litter[cell] = round6(cellLitter);
        eco.soilWater[cell] = round6(water);
        eco.soilNutrients[cell] = round6(nutrients);
        if (next < ECOLOGY_PLANT_MIN) {
          const dead = next;
          next = 0;
          eco.litter[cell] = round6(clamp((eco.litter[cell] ?? 0) + dead * ECOLOGY_PLANT_NUTRIENT_RATIO, 0, 100));
          eco.plantDeaths += 1;
        }
        const applied = adjustPlantBiomass(eco, forage, map, tile, next - plant);
        if (Math.abs(applied) > 1e-9) forageChanged = true;
        ecoChanged = true;
      } else {
        // No growth: still senesce a small fraction if water/nutrients limit growth.
        const senescence = plant * ECOLOGY_SENESCENCE_RATE * 0.5;
        let next = plant - senescence;
        eco.litter[cell] = round6(clamp((eco.litter[cell] ?? 0) + senescence * ECOLOGY_PLANT_NUTRIENT_RATIO, 0, 100));
        if (next < ECOLOGY_PLANT_MIN) {
          eco.litter[cell] = round6(clamp((eco.litter[cell] ?? 0) + next * ECOLOGY_PLANT_NUTRIENT_RATIO, 0, 100));
          next = 0;
          eco.plantDeaths += 1;
        }
        const applied = adjustPlantBiomass(eco, forage, map, tile, next - plant);
        if (Math.abs(applied) > 1e-9) forageChanged = true;
        ecoChanged = true;
      }
    } else {
      // Empty patch: establishment only from a living neighbouring patch (no restock).
      let hasSource = false;
      const tx = tile % map.width;
      const ty = Math.floor(tile / map.width);
      for (let dy = -1; dy <= 1 && !hasSource; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = tx + dx;
          const ny = ty + dy;
          if (nx < 0 || ny < 0 || nx >= map.width || ny >= map.height) continue;
          const nt = ny * map.width + nx;
          if ((eco.plantBiomass[nt] ?? 0) >= 0.12) {
            hasSource = true;
            break;
          }
        }
      }
      if (!hasSource) continue;
      if (water < 18 || nutrients < 10) continue;
      const roll = hash32(seed, tile, context.day * 131 + slot) % 100;
      if (roll >= ECOLOGY_ESTABLISH_CHANCE) continue;
      const establish = Math.min(capacity * 0.08, 0.08);
      const needWater = establish * 6;
      const needNutrients = establish * ECOLOGY_PLANT_NUTRIENT_RATIO;
      if (water < needWater || nutrients < needNutrients) continue;
      eco.soilWater[cell] = round6(water - needWater);
      eco.soilNutrients[cell] = round6(nutrients - needNutrients);
      const applied = adjustPlantBiomass(eco, forage, map, tile, establish);
      if (applied > 0) {
        eco.plantBirths += 1;
        ecoChanged = true;
        forageChanged = true;
      }
    }
  }
  return {
    ecoChanged,
    forageChanged,
    cellsProcessed: cells.length,
    tilesProcessed: tiles.length,
  };
}

/** Sum total plant nutrient-equivalent + soil + litter + fungi (for conservation checks). */
export interface EcologyLedger {
  plantBiomass: number;
  plantNutrients: number;
  soilWater: number;
  soilNutrients: number;
  litter: number;
  fungi: number;
  depth: number;
}

export function ecologyLedger(map: TownMap, eco: TownEcologyComponent): EcologyLedger {
  let plantBiomass = 0;
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    if (forageBiomeAtTile(map, tile) !== null) plantBiomass += eco.plantBiomass[tile] ?? 0;
  }
  const sum = (values: readonly number[]): number => {
    let total = 0;
    for (const value of values) total += value;
    return total;
  };
  return {
    plantBiomass: round6(plantBiomass),
    plantNutrients: round6(plantBiomass * ECOLOGY_PLANT_NUTRIENT_RATIO),
    soilWater: round6(sum(eco.soilWater)),
    soilNutrients: round6(sum(eco.soilNutrients)),
    litter: round6(sum(eco.litter)),
    fungi: round6(sum(eco.fungi)),
    depth: round6(sum(eco.depth)),
  };
}

/** Offline behavior: freeze local ecology and align day markers (no backlog growth). */
export function advanceTownEcologyOffline(
  world: World,
  resumedDay: number,
): void {
  const worldEid = getWorldEntity(world);
  const eco = world.getComponent(worldEid, TownEcology);
  if (eco !== undefined && eco.lastDay < resumedDay) {
    world.setComponent(worldEid, TownEcology, { ...eco, lastDay: resumedDay });
  }
  const forage = world.getComponent(worldEid, TownForage);
  if (forage !== undefined && forage.lastRegrowthDay < resumedDay) {
    world.setComponent(worldEid, TownForage, { ...forage, lastRegrowthDay: resumedDay });
  }
}

/** Local soil/water multiplier for a farmland crop plot (0.45..1.08). */
export function cropSoilFactor(
  eco: Pick<TownEcologyComponent, "soilWater" | "depth">,
  plot: { x: number; y: number },
): number {
  const cx = Math.min(ECOLOGY_SOIL_COLS - 1, Math.max(0, Math.floor(plot.x / ECOLOGY_SOIL_CELL_SIZE)));
  const cy = Math.min(ECOLOGY_SOIL_COLS - 1, Math.max(0, Math.floor(plot.y / ECOLOGY_SOIL_CELL_SIZE)));
  const cell = cy * ECOLOGY_SOIL_COLS + cx;
  const water = eco.soilWater[cell] ?? 50;
  const depth = eco.depth[cell] ?? 0;
  let factor = 0.55 + 0.45 * clamp(water / 55, 0, 1.2);
  if (depth > 18) factor *= 0.75;
  else if (depth > 8) factor *= 0.9;
  return clamp(factor, 0.45, 1.08);
}

/**
 * Move crop harvest/planting residue and water/nutrient use into local soil
 * (called after advanceCropsDay with its before/after plot lists).
 */
export function applyCropEcologyTransition(
  eco: TownEcologyComponent,
  before: ReadonlyArray<{ x: number; y: number; crop: string | null }>,
  after: ReadonlyArray<{ x: number; y: number; crop: string | null }>,
): boolean {
  let changed = false;
  for (let i = 0; i < after.length; i += 1) {
    const prev = before[i];
    const next = after[i];
    if (prev === undefined || next === undefined) continue;
    const cx = Math.min(ECOLOGY_SOIL_COLS - 1, Math.max(0, Math.floor(next.x / ECOLOGY_SOIL_CELL_SIZE)));
    const cy = Math.min(ECOLOGY_SOIL_COLS - 1, Math.max(0, Math.floor(next.y / ECOLOGY_SOIL_CELL_SIZE)));
    const cell = cy * ECOLOGY_SOIL_COLS + cx;
    if (prev.crop !== null && next.crop === null) {
      // Harvest: crop residue enters litter; some soil water/nutrients exported.
      eco.litter[cell] = round6(clamp((eco.litter[cell] ?? 0) + 0.35, 0, 100));
      eco.soilWater[cell] = round6(clamp((eco.soilWater[cell] ?? 0) - 2, 0, 100));
      eco.soilNutrients[cell] = round6(clamp((eco.soilNutrients[cell] ?? 0) - 0.2, 0, 100));
      changed = true;
    } else if (prev.crop === null && next.crop !== null) {
      // Planting: seeds/soil preparation draw a little local water/nutrient.
      eco.soilWater[cell] = round6(clamp((eco.soilWater[cell] ?? 0) - 1.5, 0, 100));
      eco.soilNutrients[cell] = round6(clamp((eco.soilNutrients[cell] ?? 0) - 0.1, 0, 100));
      changed = true;
    }
  }
  return changed;
}

/** Compact summary counters for lab/trace output. */
export function summarizeEcology(eco: TownEcologyComponent): {
  plantBiomass: number;
  plantPatches: number;
  soilWaterMean: number;
  soilNutrientsMean: number;
  litter: number;
  fungi: number;
  plantBirths: number;
  plantDeaths: number;
  decomposed: number;
  grazed: number;
} {
  let plantBiomass = 0;
  let patches = 0;
  let water = 0;
  let nutrients = 0;
  let litter = 0;
  let fungi = 0;
  const cells = eco.soilWater.length || 1;
  for (let cell = 0; cell < cells; cell += 1) {
    water += eco.soilWater[cell] ?? 0;
    nutrients += eco.soilNutrients[cell] ?? 0;
    litter += eco.litter[cell] ?? 0;
    fungi += eco.fungi[cell] ?? 0;
  }
  for (const biomass of eco.plantBiomass) {
    plantBiomass += biomass;
    if (biomass > 0) patches += 1;
  }
  return {
    plantBiomass: roundTownQuantity(plantBiomass),
    plantPatches: patches,
    soilWaterMean: Math.round((water / cells) * 100) / 100,
    soilNutrientsMean: Math.round((nutrients / cells) * 100) / 100,
    litter: roundTownQuantity(litter),
    fungi: roundTownQuantity(fungi),
    plantBirths: eco.plantBirths,
    plantDeaths: eco.plantDeaths,
    decomposed: eco.decomposed,
    grazed: eco.grazed,
  };
}

export interface EcologyViewPayload {
  type: "ecology";
  tick: number;
  day: number;
  width: number;
  height: number;
  soilCols: number;
  cellSize: number;
  /** Base64 unsigned bytes (0..255) normalized: plant/tile ratio, water/nutrients 0..100, depth 0..40. */
  plant: string;
  water: string;
  nutrients: string;
  depth: string;
}

/**
 * Compact public ecology snapshot for map overlays and local soil probes.
 * Plant richness is normalized per tile (biomass / tile capacity); water and
 * nutrients are normalized 0..100 -> 0..255; depth is 0..40 -> 0..255. No
 * private state is included. Refreshed on demand via the `ecology` command
 * (and pushed on observer join).
 */
export function buildEcologyViewPayload(
  world: World,
  map: TownMap,
  seed: number,
  tick: number,
): EcologyViewPayload {
  const { eco } = ensureTownEcology(world, map, seed);
  const plant = new Uint8Array(map.tiles.length);
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    const capacity = ecologyTileCapacity(map, tile);
    if (capacity <= 0) continue;
    const ratio = Math.max(0, Math.min(1, (eco.plantBiomass[tile] ?? 0) / capacity));
    plant[tile] = Math.round(ratio * 255);
  }
  const water = new Uint8Array(ecoTargetLength(eco, "soilWater"));
  const nutrients = new Uint8Array(ecoTargetLength(eco, "soilNutrients"));
  const depth = new Uint8Array(ecoTargetLength(eco, "depth"));
  for (let cell = 0; cell < water.length; cell += 1) {
    water[cell] = Math.round(Math.max(0, Math.min(1, (eco.soilWater[cell] ?? 0) / 100)) * 255);
    nutrients[cell] = Math.round(Math.max(0, Math.min(1, (eco.soilNutrients[cell] ?? 0) / 100)) * 255);
    depth[cell] = Math.round(Math.max(0, Math.min(1, (eco.depth[cell] ?? 0) / 40)) * 255);
  }
  return {
    type: "ecology",
    tick,
    day: eco.lastDay,
    width: map.width,
    height: map.height,
    soilCols: ECOLOGY_SOIL_COLS,
    cellSize: ECOLOGY_SOIL_CELL_SIZE,
    plant: Buffer.from(plant).toString("base64"),
    water: Buffer.from(water).toString("base64"),
    nutrients: Buffer.from(nutrients).toString("base64"),
    depth: Buffer.from(depth).toString("base64"),
  };
}

function ecoTargetLength(eco: TownEcologyComponent, key: "soilWater" | "soilNutrients" | "depth"): number {
  return eco[key]?.length ?? ECOLOGY_SOIL_COUNT;
}

/** `ecology`: reply with the compact current ecology view to the requesting session. */
export function townEcologyViewCommand(sim: { map: TownMap; seed: number }): CommandHandler {
  return (ctx: GameContext, session: SessionInfo): void => {
    ensureTownEcology(ctx.world, sim.map, sim.seed);
    ctx.emitTo(session.sessionId, "ecology", buildEcologyViewPayload(ctx.world, sim.map, sim.seed, ctx.tick));
  };
}

/** System: ensure local ecology exists and process due wake slots. */
export function createLocalEcologySystem(
  sim: { map: TownMap; seed: number },
): (ctx: GameContext) => void {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    if (world.getComponent(worldEid, TownWorldMeta) === undefined) {
      world.setComponent(worldEid, TownWorldMeta, { seed: sim.seed });
    }
    const ensured = ensureTownEcology(world, sim.map, sim.seed);
    const eco = ensured.eco;
    let forage = ensured.forage;
    const clock = world.getComponent(worldEid, TownClock);
    const day = clock?.day ?? Math.floor(ctx.tick / TOWN_TICKS_PER_DAY) + 1;
    const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
    const hazards = world.getComponent(worldEid, TownHazards);
    const hazard = hazards?.activeHazard ?? null;
    const temperature =
      hazards?.temperature ??
      (day > 0 ? (seasonForDay(day) === "summer" ? 28 : seasonForDay(day) === "winter" ? 2 : 15) : 15);
    let ecoDirty = false;
    let forageDirty = false;
    if (eco.lastDay < day) {
      eco.lastDay = day;
      ecoDirty = true;
    }
    if (forage.lastRegrowthDay < day) {
      forage = { ...forage, lastRegrowthDay: day };
      forageDirty = true;
    }
    const slotNow = ecologySlotAtTick(ctx.tick);
    const slotPrev = ecologySlotAtTick(ctx.tick - 1);
    if (slotNow !== slotPrev) {
      const result = processEcologySlot(sim.map, sim.seed, eco, forage, slotNow, {
        day,
        weather,
        hazard,
        temperature,
        tick: ctx.tick,
      });
      ecoDirty = ecoDirty || result.ecoChanged;
      forageDirty = forageDirty || result.forageChanged;
    }
    if (ecoDirty) world.setComponent(worldEid, TownEcology, { ...eco });
    if (forageDirty) world.setComponent(worldEid, TownForage, forage);
  };
}
