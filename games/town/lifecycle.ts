/**
 * Deterministic animal lifecycle and forage/ecology helpers.
 *
 * Tick scale: configurable `TOWN_TICKS_PER_DAY` (default legacy 2400; realtime
 * lab 1,728,000 at 20 tps). Founders are adults with deterministic
 * sex/age/satiety and generation 0; offspring inherit genomes and mature/grow
 * old according to stored lifecycle timers. Forage biomass is stored in
 * TownForage per biome and regrows once per day with weather.
 */
import type {
  AnimalLifecycleComponent,
  AnimalPregnancyComponent,
  ForagePoolComponent,
  TownForageComponent,
} from "./components.js";
import {
  FORAGE_BIOMES,
  FORAGE_BIOME_DENSITY,
  SPECIES_DEFS,
  SPECIES_FORAGE_DEFS,
  SPECIES_LIFECYCLE,
  TOWN_TICKS_PER_DAY,
  roundTownQuantity,
  townRate,
  townTicks,
  type AnimalAgeClass,
  type AnimalSex,
  type AnimalSpecies,
  type ForageBiome,
  type WeatherKind,
} from "./content.js";
import { animalPhenotype, founderAnimalSex } from "./genetics.js";
import {
  TILE_DEEP_FOREST,
  TILE_FARMLAND,
  TILE_FOREST,
  TILE_GRASS,
  TILE_MEADOW,
  TILE_ORCHARD,
  TILE_PASTURE,
  TILE_WETLAND,
  YARD_RECT,
  type TownMap,
} from "./map.js";
import { clamp, hash32 } from "./random.js";
import type { AnimalGenomeComponent } from "./components.js";

export const ANIMAL_SATIETY_MAX = 100;
/** Base satiety decay per tick for an average metabolism/size animal (scaled to live ticks). */
export const ANIMAL_SATIETY_DECAY_BASE = townRate(0.016);
/** Biomass units consumed per tick by an average-sized herbivore (scaled to live ticks). */
export const FORAGE_INTAKE_PER_TICK = townRate(0.012);
/** Sustained zero-satiety ticks before starvation death (game-time scaled). */
export const STARVATION_DEATH_TICKS = townTicks(360);
export const MATING_SATIETY_MIN = 55;
export const MATING_RADIUS = 16;
/** Periodic mating query interval (scaled; integer live ticks for modulo checks). */
export const MATING_CHECK_INTERVAL = Math.max(1, Math.round(townTicks(60)));
export const PET_DAILY_FEED_SATIETY = 85;
export const DOMESTIC_DAILY_PROVISION_SATIETY = 60;
export const PET_SCAVENGE_SATIETY_THRESHOLD = 20;
export const HUNT_SATIETY_RESTORE = 95;
export const FORAGE_REGROWTH_RATE = 0.35;
export const FORAGE_START_FRACTION = 0.65;

export const FORAGE_WEATHER_REGROWTH: Readonly<Record<WeatherKind, number>> = {
  clear: 1.05,
  overcast: 0.95,
  rain: 1.25,
  storm: 0.8,
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function effectiveLifespan(species: AnimalSpecies, genome: AnimalGenomeComponent): number {
  const base = SPECIES_LIFECYCLE[species].lifespanTicks;
  const longevity = animalPhenotype(genome, "longevity");
  return Math.max(townTicks(600), Math.round(base * (0.8 + 0.45 * longevity)));
}

/** Build the persisted lifecycle for a founder animal. */
export function founderAnimalLifecycle(
  seed: number,
  species: AnimalSpecies,
  variant: number,
  genome: AnimalGenomeComponent,
): AnimalLifecycleComponent {
  const def = SPECIES_LIFECYCLE[species];
  const maturityTicks = def.maturityTicks;
  const lifespanTicks = effectiveLifespan(species, genome);
  const maximumFounderAge = Math.max(1, Math.floor((lifespanTicks - maturityTicks) * 0.08));
  const ageTicks =
    maturityTicks + (hash32(seed, variant, species.length, 0xa9e) % maximumFounderAge);
  const satiety =
    65 + (hash32(seed, variant, species.length, 0x5a7) % 26);
  return {
    sex: founderAnimalSex(variant),
    ageTicks,
    maturityTicks,
    lifespanTicks,
    satiety,
    reproductionCooldownUntilTick: 0,
    pregnancy: null,
    starveTicks: 0,
    lastFedDay: 1,
  };
}

/** Build lifecycle for a newborn animal. */
export function newbornAnimalLifecycle(
  species: AnimalSpecies,
  genome: AnimalGenomeComponent,
  birthTick: number,
  sex: AnimalSex,
  day: number,
  satiety = 58,
): AnimalLifecycleComponent {
  const def = SPECIES_LIFECYCLE[species];
  return {
    sex,
    ageTicks: 0,
    maturityTicks: def.maturityTicks,
    lifespanTicks: effectiveLifespan(species, genome),
    satiety: clamp(satiety, 0, ANIMAL_SATIETY_MAX),
    reproductionCooldownUntilTick: birthTick + def.maturityTicks,
    pregnancy: null,
    starveTicks: 0,
    lastFedDay: day,
  };
}

export function ageClassFor(lifecycle: AnimalLifecycleComponent): AnimalAgeClass {
  if (lifecycle.ageTicks < lifecycle.maturityTicks) return "juvenile";
  if (lifecycle.ageTicks >= lifecycle.lifespanTicks * 0.8) return "elder";
  return "adult";
}

/** Speed multiplier from age class and speed gene (juvenile/elder slower). */
export function ageSpeedFactor(lifecycle: AnimalLifecycleComponent): number {
  const age = ageClassFor(lifecycle);
  if (age === "juvenile") return 0.65;
  if (age === "elder") return 0.75;
  return 1;
}

export function isMature(lifecycle: AnimalLifecycleComponent): boolean {
  return lifecycle.ageTicks >= lifecycle.maturityTicks;
}

export function isElder(lifecycle: AnimalLifecycleComponent): boolean {
  return lifecycle.ageTicks >= lifecycle.lifespanTicks * 0.8;
}

/** Satiety decay per tick from metabolism and size phenotypes. */
export function satietyDecayPerTick(genome: AnimalGenomeComponent): number {
  const metabolism = animalPhenotype(genome, "metabolism");
  const size = animalPhenotype(genome, "size");
  return ANIMAL_SATIETY_DECAY_BASE * (0.7 + 0.6 * metabolism) * (0.8 + 0.35 * size);
}

/** Biomass consumption / satiety gain for a herbivore on a forage tile. */
export function forageIntakePerTick(
  species: AnimalSpecies,
  genome: AnimalGenomeComponent,
  petScavenging = false,
): { biomass: number; satiety: number } {
  const foraging = animalPhenotype(genome, "foraging");
  const metabolism = animalPhenotype(genome, "metabolism");
  const size = animalPhenotype(genome, "size");
  const sizeFactor = 0.8 + 0.4 * size;
  const petFactor = petScavenging ? 0.5 : 1;
  // Large grazers process more plant matter per tick than small foragers;
  // rabbits use 1x so existing selection/energetics calibrations hold.
  const speciesScale = SPECIES_FORAGE_DEFS[species].intakeScale;
  const biomass = FORAGE_INTAKE_PER_TICK * sizeFactor * petFactor * speciesScale;
  // Steeper foraging-locus response keeps low-foraging phenotypes selected
  // against under finite patches while high-foraging phenotypes can sustain
  // active patch switching; rabbits/birds use species intakeScale to offset
  // local-patch travel overhead.
  const satiety =
    biomass * (0.45 + 1.15 * foraging) * (1.1 - 0.25 * metabolism) * 1.35;
  return { biomass, satiety };
}

/** Effective >1 multiplier from fearfulness locus for flee radius/reactivity. */
export function fearfulnessFactor(genome: AnimalGenomeComponent): number {
  return 0.8 + 0.4 * animalPhenotype(genome, "fearfulness");
}

/** Effective speed multiplier from speed locus (0.75..1.25). */
export function speedGeneFactor(genome: AnimalGenomeComponent): number {
  return 0.75 + 0.5 * animalPhenotype(genome, "speed");
}

export function sizePhenotype(genome: AnimalGenomeComponent): number {
  return animalPhenotype(genome, "size");
}

/** True if this species can forage at all (herbivores + scavenging pets). */
export function isForagingSpecies(species: AnimalSpecies): boolean {
  return SPECIES_LIFECYCLE[species].forageBiomes.length > 0;
}

export function isPredatorSpecies(species: AnimalSpecies): boolean {
  return SPECIES_DEFS[species].prey.length > 0;
}

export function isPetSpecies(species: AnimalSpecies): boolean {
  return SPECIES_LIFECYCLE[species].pet;
}

export function speciesForageBiomes(species: AnimalSpecies): readonly ForageBiome[] {
  return SPECIES_LIFECYCLE[species].forageBiomes;
}

export function speciesCanForageBiome(species: AnimalSpecies, biome: ForageBiome): boolean {
  return SPECIES_LIFECYCLE[species].forageBiomes.includes(biome);
}

/** Forage biome represented by a map tile, or null for non-forage tiles. */
export function forageBiomeAtTile(map: TownMap, tile: number): ForageBiome | null {
  const x = tile % map.width;
  const y = Math.floor(tile / map.width);
  const code = map.tiles[tile];
  if (code === undefined) return null;
  if (
    code === TILE_GRASS &&
    x >= YARD_RECT.x0 &&
    x <= YARD_RECT.x1 &&
    y >= YARD_RECT.y0 &&
    y <= YARD_RECT.y1
  ) {
    return "yard";
  }
  switch (code) {
    case TILE_GRASS:
      return "grass";
    case TILE_MEADOW:
      return "meadow";
    case TILE_FOREST:
      return "forest";
    case TILE_DEEP_FOREST:
      return "deep_forest";
    case TILE_WETLAND:
      return "wetland";
    case TILE_ORCHARD:
      return "orchard";
    case TILE_FARMLAND:
      return "farmland";
    case TILE_PASTURE:
      return "pasture";
    default:
      return null;
  }
}

/** Count forage-biome tiles on the map and build initial TownForage pools. */
export function createInitialForage(map: TownMap): TownForageComponent {
  const counts: Record<ForageBiome, number> = {
    grass: 0,
    meadow: 0,
    forest: 0,
    deep_forest: 0,
    wetland: 0,
    orchard: 0,
    farmland: 0,
    pasture: 0,
    yard: 0,
  };
  for (let tile = 0; tile < map.tiles.length; tile += 1) {
    const biome = forageBiomeAtTile(map, tile);
    if (biome !== null) counts[biome] += 1;
  }
  const biomes = {} as Record<ForageBiome, ForagePoolComponent>;
  for (const biome of FORAGE_BIOMES) {
    const capacity = round1(counts[biome] * FORAGE_BIOME_DENSITY[biome]);
    biomes[biome] = {
      capacity,
      biomass: round1(capacity * FORAGE_START_FRACTION),
    };
  }
  return { lastRegrowthDay: 1, biomes };
}

export function cloneForage(forage: TownForageComponent): TownForageComponent {
  const biomes = {} as Record<ForageBiome, ForagePoolComponent>;
  for (const biome of FORAGE_BIOMES) {
    const pool = forage.biomes[biome];
    biomes[biome] = { biomass: pool.biomass, capacity: pool.capacity };
  }
  return { lastRegrowthDay: forage.lastRegrowthDay, biomes };
}

/** Daily deterministic regrowth with weather + seasonal/hazard influence; clamped to capacity. */
export function regrowForageForDay(
  forage: TownForageComponent,
  day: number,
  weather: WeatherKind,
  seasonFactor = 1,
  hazardFactor = 1,
): TownForageComponent {
  const next = cloneForage(forage);
  const weatherFactor = FORAGE_WEATHER_REGROWTH[weather] ?? 1;
  const combined = weatherFactor * Math.max(0, seasonFactor) * Math.max(0, hazardFactor);
  for (const biome of FORAGE_BIOMES) {
    const pool = next.biomes[biome];
    const growth = pool.capacity * FORAGE_REGROWTH_RATE * combined;
    pool.biomass = roundTownQuantity(Math.min(pool.capacity, pool.biomass + growth));
  }
  next.lastRegrowthDay = day;
  return next;
}

/** Consume up to `amount` biomass from one biome pool; returns actually eaten. */
export function consumeForage(
  forage: TownForageComponent,
  biome: ForageBiome,
  amount: number,
): { eaten: number; changed: boolean } {
  const pool = forage.biomes[biome];
  const wanted = Math.max(0, amount);
  const eaten = Math.min(pool.biomass, wanted);
  if (eaten <= 0) return { eaten: 0, changed: false };
  pool.biomass = roundTownQuantity(Math.max(0, pool.biomass - eaten));
  return { eaten, changed: true };
}

/** Total standing biomass across all forage pools. */
export function totalForageBiomass(forage: TownForageComponent): number {
  let total = 0;
  for (const biome of FORAGE_BIOMES) total += forage.biomes[biome].biomass;
  return roundTownQuantity(total);
}

/**
 * Mating/pregnancy timing helper: due tick for a conception at `tick`.
 * Fertility slightly shortens gestation (1.1..0.9x base) and cooldown.
 */
export function gestationTicksFor(
  species: AnimalSpecies,
  fertilityPhenotype: number,
): number {
  const base = SPECIES_LIFECYCLE[species].gestationTicks;
  return Math.max(townTicks(120), Math.round(base * (1.1 - 0.2 * clamp(fertilityPhenotype, 0, 1))));
}

export function matingCooldownTicksFor(
  species: AnimalSpecies,
  fertilityPhenotype: number,
): number {
  const base = SPECIES_LIFECYCLE[species].matingCooldownTicks;
  return Math.max(townTicks(240), Math.round(base * (1.25 - 0.5 * clamp(fertilityPhenotype, 0, 1))));
}

export function makePregnancy(params: {
  dueTick: number;
  conceivedTick: number;
  sireId: number | null;
  sireGeneration: number;
  sireLoci: AnimalPregnancyComponent["sireLoci"];
  litterSize: number;
}): AnimalPregnancyComponent {
  return {
    dueTick: params.dueTick,
    conceivedTick: params.conceivedTick,
    sireId: params.sireId,
    sireGeneration: params.sireGeneration,
    sireLoci: params.sireLoci,
    litterSize: params.litterSize,
  };
}

export function dayOfTick(tick: number): number {
  return Math.floor(tick / TOWN_TICKS_PER_DAY) + 1;
}
