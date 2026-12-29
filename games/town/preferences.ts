/**
 * Deterministic creature preferences, traits and choice/scoring helpers.
 *
 * Every resident and animal receives persisted, replicated preferences derived
 * from the world seed and stable indices/ids. Preferences are used as decision
 * criteria by the resident behavior tree, the needs/emotion systems and the
 * animal loop (place weighting, meal venue, weather/company/social affinity,
 * biome/rest cover, buddy attraction, predator prey weighting).
 */
import {
  ANIMAL_ACTIVITY_CYCLES,
  MEAL_VENUES,
  PREFERENCE_WEATHER_WEIGHTS,
  RESIDENT_LEISURE_PLACE_POOL,
  RESIDENT_SOCIAL_PLACE_POOL,
  RESIDENT_TRAITS,
  SPECIES_ACTIVITY_CYCLES,
  SPECIES_DEFS,
  SPECIES_PREFERENCE_BIOMES,
  SPECIES_PREFERENCE_RESTS,
  SPECIES_SOCIABILITY_RANGE,
  WEATHER_KINDS,
  isBadWeather,
  type AnimalActivityCycle,
  type AnimalBiomePreference,
  type AnimalRestPreference,
  type AnimalSpecies,
  type EmotionKey,
  type MealVenue,
  type ResidentRole,
  type ResidentTrait,
  type RoleDef,
  type WeatherKind,
} from "./content.js";
import type {
  AnimalPreferencesComponent,
  EmotionsComponent,
  ResidentPreferencesComponent,
} from "./components.js";
import {
  BUILDING_SPECS,
  TILE_DEEP_FOREST,
  TILE_DOOR,
  TILE_FARMLAND,
  TILE_FOREST,
  TILE_GRASS,
  TILE_MEADOW,
  TILE_ORCHARD,
  TILE_PASTURE,
  TILE_PLAZA,
  TILE_ROCK,
  TILE_SAND,
  TILE_WATER,
  TILE_WETLAND,
  YARD_RECT,
  type TownMap,
} from "./map.js";
import { clamp, hash32, hashString } from "./random.js";

export const BUILDING_PLACE_IDS: ReadonlySet<string> = new Set(
  BUILDING_SPECS.map((b) => b.id),
);

export function isIndoorPlaceId(placeId: string): boolean {
  return BUILDING_PLACE_IDS.has(placeId);
}

function speciesCode(species: AnimalSpecies): number {
  return hashString(species) & 0xffff;
}

function pickWeightedWeather(roll: number): WeatherKind {
  let cumulative = 0;
  for (const [kind, weight] of PREFERENCE_WEATHER_WEIGHTS) {
    cumulative += weight;
    if (roll < cumulative) return kind;
  }
  return "clear";
}

function pickMealVenue(roll: number): MealVenue {
  if (roll < 0.45) return "home";
  if (roll < 0.75) return "tavern";
  return "bakery";
}

export function buildResidentPreferences(
  seed: number,
  index: number,
  info: { id: string; household: number },
  allResidents: ReadonlyArray<{ id: string; household: number }>,
): ResidentPreferencesComponent {
  const h = hashString(info.id);
  const favoriteSocialPlace =
    RESIDENT_SOCIAL_PLACE_POOL[hash32(seed, index, h, 201) % RESIDENT_SOCIAL_PLACE_POOL.length]!;
  const favoriteLeisurePlace =
    RESIDENT_LEISURE_PLACE_POOL[hash32(seed, index, h, 202) % RESIDENT_LEISURE_PLACE_POOL.length]!;
  const favoriteMealVenue = pickMealVenue((hash32(seed, index, h, 203) % 100) / 100);
  const favoriteWeather = pickWeightedWeather((hash32(seed, index, h, 204) % 1000) / 1000);
  const trait = RESIDENT_TRAITS[hash32(seed, index, h, 205) % RESIDENT_TRAITS.length]!;
  const emotionalSensitivity = Math.round(
    (0.65 + (hash32(seed, index, h, 206) % 71) / 100) * 100,
  ) / 100;

  // 2-4 directed friends: at least one same-household member when possible,
  // then deterministic stride picks over the other residents.
  const friends: string[] = [];
  const want = Math.min(Math.max(0, allResidents.length - 1), 2 + (hash32(seed, index, h, 207) % 3));
  if (want > 0) {
    const sameHousehold = allResidents.find(
      (r) => r.id !== info.id && r.household === info.household,
    );
    if (sameHousehold !== undefined && hash32(seed, index, h, 208) % 100 < 70) {
      friends.push(sameHousehold.id);
    }
    const start = hash32(seed, index, h, 210) % allResidents.length;
    for (let offset = 0; offset < allResidents.length && friends.length < want; offset += 1) {
      const candidate = allResidents[(start + offset) % allResidents.length]!;
      if (candidate.id === info.id) continue;
      if (friends.includes(candidate.id)) continue;
      friends.push(candidate.id);
    }
  }

  return {
    favoriteSocialPlace,
    favoriteLeisurePlace,
    favoriteMealVenue,
    favoriteWeather,
    trait,
    friends,
    emotionalSensitivity,
  };
}

export function buildAnimalPreferences(
  seed: number,
  species: AnimalSpecies,
  variant: number,
): AnimalPreferencesComponent {
  const def = SPECIES_DEFS[species];
  const h = hash32(seed, variant, speciesCode(species), 301);
  const biomes = SPECIES_PREFERENCE_BIOMES[species];
  const rests = SPECIES_PREFERENCE_RESTS[species];
  const cycles = SPECIES_ACTIVITY_CYCLES[species];
  const sociabilityRange = SPECIES_SOCIABILITY_RANGE[species];
  const favoriteBiome = biomes[(h >>> 0) % biomes.length]!;
  const favoriteRest = rests[(h >>> 4) % rests.length]!;
  const favoritePrey = def.prey.length > 0 ? def.prey[(h >>> 8) % def.prey.length]! : null;
  const sociability =
    sociabilityRange[0] + ((h >>> 12) % (sociabilityRange[1] - sociabilityRange[0] + 1));
  const buddyGroup = `${species}-${(h >>> 18) % 3}`;
  const favoriteWeather = pickWeightedWeather(((h >>> 20) % 1000) / 1000);
  const activityCycle = cycles[(h >>> 24) % cycles.length]!;
  const emotionalSensitivity = Math.round(
    (0.65 + ((hash32(seed, variant, speciesCode(species), 302) >>> 0) % 71) / 100) * 100,
  ) / 100;
  return {
    favoriteBiome,
    favoriteRest,
    favoritePrey,
    sociability,
    buddyGroup,
    favoriteWeather,
    activityCycle,
    emotionalSensitivity,
  };
}

export interface ResidentPlaceContext {
  kind: "social" | "leisure";
  weather: WeatherKind;
  emotions?: EmotionsComponent | null;
  /** Current place ids of awake friends (used to join friends). */
  friendPlaces?: readonly string[];
  /** Actual building id of the resident's home (maps the "home" favorite alias). */
  homePlaceId?: string;
}

/**
 * Multiplicative preference/trait/weather/emotion weight for a resident place
 * candidate. Exposed for unit tests and used by `chooseResidentPlace`.
 */
export function residentPlaceWeight(
  placeId: string,
  prefs: ResidentPreferencesComponent,
  ctx: ResidentPlaceContext,
): number {
  let weight = 1;
  const indoor = isIndoorPlaceId(placeId);
  const isHome =
    placeId === "home" || (ctx.homePlaceId !== undefined && placeId === ctx.homePlaceId);
  const favoriteRef =
    ctx.kind === "social" ? prefs.favoriteSocialPlace : prefs.favoriteLeisurePlace;
  const favorite = favoriteRef === "home" ? isHome : placeId === favoriteRef;
  if (favorite) weight *= 2.6;
  if (ctx.friendPlaces !== undefined) {
    let count = 0;
    for (const friendPlace of ctx.friendPlaces) {
      if (friendPlace === placeId) count += 1;
    }
    weight += count * 1.4;
  }
  // Trait weights.
  switch (prefs.trait) {
    case "socialite":
      if (ctx.kind === "social") weight *= 1.25;
      if (indoor && (placeId === "tavern" || placeId === "library" || placeId === "market")) {
        weight *= 1.15;
      }
      break;
    case "homebody":
      if (isHome) weight *= 3.0;
      if (indoor) weight *= 1.1;
      break;
    case "outdoorsy":
      if (!indoor) weight *= 1.6;
      if (!isBadWeather(ctx.weather)) weight *= 1.1;
      break;
    case "diligent":
      if (placeId === "library" || isHome) weight *= 1.35;
      break;
  }
  // Weather preference.
  if (ctx.weather === prefs.favoriteWeather) {
    if (!indoor && !isBadWeather(ctx.weather)) weight *= 1.25;
    if (indoor && isBadWeather(ctx.weather)) weight *= 1.15;
  }
  if (isBadWeather(ctx.weather) && !isBadWeather(prefs.favoriteWeather)) {
    if (indoor) weight *= 1.25;
    else weight *= 0.75;
  }
  // Emotional state nudges.
  const emo = ctx.emotions;
  if (emo !== undefined && emo !== null) {
    if (emo.joy >= 65) weight *= favorite ? 1.25 : 1.1;
    if (emo.sadness >= 60) {
      if (favorite) weight *= 1.45;
      if (isHome || placeId === "library") weight *= 1.15;
    }
    if (emo.anger >= 65) {
      if (placeId === "plaza" || placeId === "market" || placeId === "tavern") weight *= 0.45;
      if (isHome || placeId === "pond" || placeId === "library") weight *= 1.25;
    }
    if (emo.fear >= 65) {
      if (indoor) weight *= 1.5;
      if (isHome) weight *= 1.4;
    }
    if (emo.disgust >= 55) {
      if (isHome || placeId === "pond") weight *= 1.25;
    }
  }
  return Math.max(0.05, weight);
}

/** Pick from candidates with explicit non-negative weights using roll in [0, 1). */
export function chooseFromWeighted(
  candidates: readonly string[],
  weights: readonly number[],
  roll: number,
): string {
  if (candidates.length === 0) return "plaza";
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) return candidates[0]!;
  let threshold = clamp(roll, 0, 0.999999) * total;
  for (let i = 0; i < candidates.length; i += 1) {
    threshold -= Math.max(0, weights[i] ?? 0);
    if (threshold < 0) return candidates[i]!;
  }
  return candidates[candidates.length - 1]!;
}

/** Deterministically pick from weighted candidates using a roll in [0, 1). */
export function chooseWeightedPlace(
  candidates: readonly string[],
  prefs: ResidentPreferencesComponent,
  ctx: ResidentPlaceContext,
  roll: number,
): string {
  const weights = candidates.map((p) => residentPlaceWeight(p, prefs, ctx));
  return chooseFromWeighted(candidates, weights, roll);
}

/** Favorite-aware dinner venue choice for residents. */
export function chooseDinnerVenue(
  prefs: ResidentPreferencesComponent,
  roleDef: RoleDef,
  roll: number,
): MealVenue {
  let tavernChance = roleDef.tavernDinnerChance;
  if (prefs.favoriteMealVenue === "tavern") {
    tavernChance = Math.min(0.85, tavernChance + 0.35);
  } else if (prefs.favoriteMealVenue === "home") {
    tavernChance *= 0.35;
  } else {
    tavernChance *= 0.5;
  }
  if (roll < tavernChance) return "tavern";
  if (
    prefs.favoriteMealVenue === "bakery" &&
    roleDef.category !== "child" &&
    roll < tavernChance + 0.22
  ) {
    return "bakery";
  }
  return "home";
}

/** Favorite-aware generic lunch venue choice (non-work meals). */
export function chooseGenericLunchVenue(
  prefs: ResidentPreferencesComponent,
  isChild: boolean,
  roll: number,
): MealVenue {
  if (!isChild && prefs.favoriteMealVenue === "tavern" && roll < 0.5) return "tavern";
  if (!isChild && prefs.favoriteMealVenue === "bakery" && roll < 0.35) return "bakery";
  if (!isChild && roll >= 0.85) return "tavern";
  return "home";
}

// ---------------------------------------------------------------------------
// Animal biome/rest preference tile matching & scoring
// ---------------------------------------------------------------------------

function inRect(
  x: number,
  y: number,
  rect: { x0: number; x1: number; y0: number; y1: number },
): boolean {
  return x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;
}

/** True when tile index `tile` satisfies the animal biome preference. */
export function tileMatchesAnimalBiome(
  map: TownMap,
  tile: number,
  biome: AnimalBiomePreference,
): boolean {
  const x = tile % map.width;
  const y = Math.floor(tile / map.width);
  const code = map.tiles[tile];
  if (code === undefined) return false;
  switch (biome) {
    case "forest":
      return code === TILE_FOREST;
    case "deep_forest":
      return code === TILE_DEEP_FOREST;
    case "grass":
      return code === TILE_GRASS;
    case "meadow":
      return code === TILE_MEADOW;
    case "wetland":
      return code === TILE_WETLAND;
    case "rock":
      return code === TILE_ROCK;
    case "farmland":
      return code === TILE_FARMLAND;
    case "orchard":
      return code === TILE_ORCHARD;
    case "pasture":
      return code === TILE_PASTURE;
    case "yard":
      return code !== TILE_WATER && inRect(x, y, YARD_RECT);
    case "home":
      return code === TILE_DOOR;
    case "plaza":
      return code === TILE_PLAZA;
    case "sand":
      return code === TILE_SAND;
  }
}

export function tileMatchesAnimalRest(
  map: TownMap,
  tile: number,
  rest: AnimalRestPreference,
): boolean {
  return tileMatchesAnimalBiome(map, tile, rest as AnimalBiomePreference);
}

/** Cover quality 0..1 for fear/bad-weather destination bias. */
export function animalCoverScore(
  map: TownMap,
  tile: number,
  prefs: AnimalPreferencesComponent,
): number {
  const x = tile % map.width;
  const y = Math.floor(tile / map.width);
  const code = map.tiles[tile];
  if (code === undefined) return 0;
  if (code === TILE_DEEP_FOREST) return 1;
  if (code === TILE_FOREST) return 0.9;
  if (code === TILE_DOOR) return 1;
  if (code === TILE_ORCHARD) return 0.7;
  if (code === TILE_WETLAND) return 0.6;
  if (inRect(x, y, YARD_RECT)) return 0.85;
  if (code === TILE_PASTURE) {
    // Pasture edge counts as light cover for grazing livestock.
    if (
      x > 0 &&
      y > 0 &&
      x < map.width - 1 &&
      y < map.height - 1 &&
      (map.tiles[tile - 1] !== TILE_PASTURE ||
        map.tiles[tile + 1] !== TILE_PASTURE ||
        map.tiles[tile - map.width] !== TILE_PASTURE ||
        map.tiles[tile + map.width] !== TILE_PASTURE)
    ) {
      return 0.65;
    }
    return 0.3;
  }
  if (code === TILE_ROCK) return 0.3;
  if (tileMatchesAnimalRest(map, tile, prefs.favoriteRest)) return 0.5;
  return 0;
}

export interface AnimalPoint {
  x: number;
  y: number;
}

export interface AnimalScoreContext {
  currentTile: number;
  homeTile: number;
  weather: WeatherKind;
  cycleActive: boolean;
  /** Same-species animals with their buddy-group match (excluding self). */
  sameSpecies: ReadonlyArray<{ x: number; y: number; sameBuddy: boolean }>;
  /** Small deterministic tie-breaking jitter in [0, 2). */
  jitter?: number;
}

function tilePoint(map: TownMap, tile: number): { x: number; y: number } {
  const x = tile % map.width;
  const y = Math.floor(tile / map.width);
  return { x, y };
}

/**
 * Score an animal destination candidate from preferences, emotions, weather,
 * activity cycle, home anchor, buddy attraction and crowding.
 */
export function scoreAnimalDestination(
  map: TownMap,
  tile: number,
  prefs: AnimalPreferencesComponent,
  emotions: EmotionsComponent,
  ctx: AnimalScoreContext,
): number {
  const p = tilePoint(map, tile);
  const current = tilePoint(map, ctx.currentTile);
  const home = tilePoint(map, ctx.homeTile);
  let score = ctx.jitter ?? 0;

  const favBiome = tileMatchesAnimalBiome(map, tile, prefs.favoriteBiome);
  const favRest = tileMatchesAnimalRest(map, tile, prefs.favoriteRest);
  if (favBiome) score += 34;
  if (favRest) score += 9;

  // Home anchor + short-hop preference.
  score -= 0.42 * Math.hypot(p.x - home.x, p.y - home.y);
  score -= 0.22 * Math.hypot(p.x - current.x, p.y - current.y);

  // Nearest companions and crowding.
  let nearestBuddySq = Infinity;
  let nearestSameSq = Infinity;
  let crowdWithin3 = 0;
  for (const other of ctx.sameSpecies) {
    const dx = other.x - p.x;
    const dy = other.y - p.y;
    const dSq = dx * dx + dy * dy;
    if (dSq < nearestSameSq) nearestSameSq = dSq;
    if (other.sameBuddy && dSq < nearestBuddySq) nearestBuddySq = dSq;
    if (dSq <= 9) crowdWithin3 += 1;
  }
  let nearestBuddy = nearestBuddySq === Infinity ? Infinity : Math.sqrt(nearestBuddySq);
  const nearestSame = nearestSameSq === Infinity ? Infinity : Math.sqrt(nearestSameSq);
  if (nearestBuddy === Infinity) nearestBuddy = nearestSame;
  const sociability = prefs.sociability;
  if (sociability >= 50 && Number.isFinite(nearestBuddy)) {
    const groupBonus = (sociability / 100) * Math.max(0, 26 - nearestBuddy * 2.2);
    score += groupBonus;
    if (emotions.joy >= 50) score += groupBonus * 0.25;
    if (emotions.sadness >= 60) score += groupBonus * 0.7;
  } else if (sociability < 50 && Number.isFinite(nearestSame)) {
    score -= ((50 - sociability) / 50) * Math.max(0, 18 - nearestSame * 2.2);
  }

  const bad = isBadWeather(ctx.weather);
  const likesWeather = prefs.favoriteWeather === ctx.weather;
  const weatherSensitive = bad && !isBadWeather(prefs.favoriteWeather);
  const cover = animalCoverScore(map, tile, prefs);
  if (weatherSensitive) score += cover * 26;
  if (likesWeather) score += favBiome ? 6 : 2;
  if (!ctx.cycleActive && favRest) score += 6;

  // Emotional state biases.
  if (emotions.fear >= 50) {
    score += cover * (emotions.fear / 100) * 30;
    score -= 0.12 * (emotions.fear / 100) * Math.hypot(p.x - home.x, p.y - home.y);
  }
  if (emotions.joy >= 50) {
    if (favBiome) score += (emotions.joy / 100) * 10;
  }
  if (emotions.anger >= 60) {
    score -= crowdWithin3 * (emotions.anger / 100) * 7;
  }
  if (emotions.disgust >= 50) {
    score -= crowdWithin3 * (emotions.disgust / 100) * 6;
    score += cover * (emotions.disgust / 100) * 5;
  }
  if (emotions.sadness >= 60) {
    if (favRest) score += (emotions.sadness / 100) * 6;
    if (prefs.sociability < 40) score += cover * 4;
  }
  return score;
}

export interface PreyCandidate {
  eid: number;
  species: AnimalSpecies;
  dist: number;
}

/**
 * Predator prey selection: nearest prey, weighted toward `favoritePrey` and
 * (when angry/aggressive) further favoring the preferred prey.
 */
export function selectPreyByPreference(
  candidates: readonly PreyCandidate[],
  prefs: AnimalPreferencesComponent,
  emotions?: EmotionsComponent | null,
): PreyCandidate | null {
  if (candidates.length === 0) return null;
  const favoriteFactor = emotions !== null && emotions !== undefined && emotions.anger >= 60 ? 0.42 : 0.58;
  let best: PreyCandidate | null = null;
  let bestScore = Infinity;
  for (const candidate of candidates) {
    const pref = candidate.species === prefs.favoritePrey ? favoriteFactor : 1;
    const joyFactor =
      prefs.favoritePrey === candidate.species &&
      emotions !== null &&
      emotions !== undefined &&
      emotions.joy >= 60
        ? 0.95
        : 1;
    const score = candidate.dist * pref * joyFactor;
    if (
      score < bestScore - 1e-9 ||
      (Math.abs(score - bestScore) <= 1e-9 &&
        best !== null &&
        (candidate.dist < best.dist || (candidate.dist === best.dist && candidate.eid < best.eid)))
    ) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

const ANIMAL_BASE_REST_CHANCE: Readonly<Record<AnimalSpecies, number>> = {
  deer: 25,
  rabbit: 25,
  fox: 30,
  wolf: 30,
  bird: 35,
  dog: 35,
  cat: 40,
  cow: 35,
  sheep: 35,
  chicken: 25,
  horse: 30,
};

/** True when the given minute-of-day falls in the animal's active cycle. */
export function isActiveForCycle(cycle: AnimalActivityCycle, minuteOfDay: number): boolean {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  switch (cycle) {
    case "diurnal":
      return m >= 6 * 60 && m < 20 * 60;
    case "nocturnal":
      return m >= 20 * 60 || m < 6 * 60;
    case "crepuscular":
      return (m >= 5 * 60 && m < 9 * 60) || (m >= 17 * 60 && m < 21 * 60);
  }
}

/** Rest probability per decision (0..90) from species, prefs, emotions, weather. */
export function animalRestChance(
  species: AnimalSpecies,
  prefs: AnimalPreferencesComponent,
  emotions: EmotionsComponent,
  cycleActive: boolean,
  weather: WeatherKind,
): number {
  let chance = ANIMAL_BASE_REST_CHANCE[species];
  chance += cycleActive ? -10 : 30;
  if (emotions.sadness >= 60) chance += 18;
  if (emotions.joy >= 60) chance -= 10;
  if (emotions.fear >= 60 && cycleActive) chance -= 5;
  if (isBadWeather(weather) && !isBadWeather(prefs.favoriteWeather)) chance += 12;
  return clamp(Math.round(chance), 5, 90);
}

/** Deterministic pick from a list using a uint hash. */
export function pickArrayIndex(length: number, hash: number): number {
  if (length <= 0) return 0;
  return (hash >>> 0) % length;
}
