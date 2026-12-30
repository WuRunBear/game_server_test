/**
 * Deterministic basic-emotion dynamics for residents and animals.
 *
 * Five shared axes (fear, joy, anger, sadness, disgust) are stored as integer
 * 0..100 values in the replicated `Emotions` component. Preferences, needs,
 * activities, weather, company, crowding, predation and rest appraise these
 * emotions every tick; emotions relax toward an individual baseline and in
 * turn drive decision rules in the resident behavior tree and the animal loop.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import { Emotions } from "./components.js";
import type {
  AnimalInfoComponent,
  AnimalMotionComponent,
  AnimalPreferencesComponent,
  AnimalStateComponent,
  EmotionsComponent,
  ResidentInfoComponent,
  ResidentMotionComponent,
  ResidentGenomeComponent,
  ResidentNeedsComponent,
  ResidentPreferencesComponent,
  ResidentStateComponent,
} from "./components.js";
import { expressResidentGenome } from "./genetics.js";
import {
  EMOTION_KEYS,
  HOME_JOY_COMFORT_BONUS,
  PUBLIC_HIGH_COMFORT_JOY,
  PUBLIC_LOW_CLEANLINESS_DISGUST,
  PUBLIC_LOW_CLEANLINESS_THRESHOLD,
  SPECIES_DEFS,
  WEATHER_KINDS,
  isBadWeather,
  townRate,
  type AnimalSpecies,
  type EmotionKey,
  type HazardKind,
  type TemperatureBand,
  type TownPhase,
  type WeatherKind,
} from "./content.js";
import { clamp, hash32, hashString } from "./random.js";

export function zeroEmotionAcc(): EmotionsComponent {
  return { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
}

function emotionClamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function dominantEmotion(emotions: EmotionsComponent): EmotionKey {
  let best: EmotionKey = "fear";
  let bestValue = -1;
  for (const key of EMOTION_KEYS) {
    const value = emotions[key];
    if (value > bestValue) {
      bestValue = value;
      best = key;
    }
  }
  return best;
}

/** Resident baseline temperament derived from traits, prefs and id hash. */
export function residentEmotionBaseline(
  seed: number,
  info: { id: string; ageGroup: string },
  prefs: ResidentPreferencesComponent,
  genome?: ResidentGenomeComponent,
): EmotionsComponent {
  const h = hashString(info.id);
  let joy = 42 + (hash32(seed, h, 401) % 12);
  let fear = 10 + (hash32(seed, h, 402) % 9);
  let anger = 7 + (hash32(seed, h, 403) % 8);
  let sadness = 7 + (hash32(seed, h, 404) % 8);
  let disgust = 6 + (hash32(seed, h, 405) % 7);
  switch (prefs.trait) {
    case "socialite":
      joy += 5;
      sadness -= 1;
      break;
    case "homebody":
      fear -= 2;
      joy += 1;
      break;
    case "outdoorsy":
      joy += 3;
      anger -= 1;
      break;
    case "diligent":
      anger += 1;
      sadness -= 1;
      break;
  }
  if (info.ageGroup === "child") {
    fear += 3;
    joy += 2;
  } else if (info.ageGroup === "elder") {
    fear += 1;
    joy -= 1;
  }
  if (prefs.favoriteWeather === "storm") joy += 1;
  if (prefs.favoriteWeather === "rain") joy += 1;
  if (genome !== undefined) {
    const temperament = expressResidentGenome(genome);
    fear += Math.round((temperament.fearfulness - 0.5) * 10);
    joy += Math.round((temperament.sociability - 0.5) * 4);
    if (temperament.fearfulness > 0.65) {
      // Cautious residents dislike storms/rain a little more.
      joy -= 1;
    }
  }
  return {
    fear: emotionClamp(fear),
    joy: emotionClamp(joy),
    anger: emotionClamp(anger),
    sadness: emotionClamp(sadness),
    disgust: emotionClamp(disgust),
  };
}

export function initialResidentEmotions(
  seed: number,
  info: { id: string; ageGroup: string },
  prefs: ResidentPreferencesComponent,
  genome?: ResidentGenomeComponent,
): EmotionsComponent {
  const base = residentEmotionBaseline(seed, info, prefs, genome);
  const h = hashString(info.id);
  const off = (salt: number): number => (hash32(seed, h, salt) % 11) - 5;
  return {
    fear: emotionClamp(base.fear + off(411)),
    joy: emotionClamp(base.joy + off(412)),
    anger: emotionClamp(base.anger + off(413)),
    sadness: emotionClamp(base.sadness + off(414)),
    disgust: emotionClamp(base.disgust + off(415)),
  };
}

/** Animal baseline temperament derived from species, preferences and seed. */
export function animalEmotionBaseline(
  seed: number,
  species: AnimalSpecies,
  prefs: AnimalPreferencesComponent,
  fearfulness: number = 0.5,
): EmotionsComponent {
  const sp = hashString(species);
  const bg = hashString(prefs.buddyGroup);
  const h = hash32(seed, sp, bg, Math.round(prefs.sociability * 100), 421);
  const def = SPECIES_DEFS[species];
  let joy = 42 + (h % 14);
  let fear = (def.fleeRadius > 0 ? 14 : 9) + ((h >>> 4) % 9);
  let anger = (def.prey.length > 0 ? 10 : 6) + ((h >>> 8) % 7);
  let sadness = 6 + ((h >>> 12) % 8);
  let disgust = 6 + ((h >>> 16) % 7);
  if (prefs.sociability >= 65) joy += 2;
  else if (prefs.sociability <= 30) fear += 2;
  if (isBadWeather(prefs.favoriteWeather)) joy += 1;
  fear += Math.round((fearfulness - 0.5) * 10);
  return {
    fear: emotionClamp(fear),
    joy: emotionClamp(joy),
    anger: emotionClamp(anger),
    sadness: emotionClamp(sadness),
    disgust: emotionClamp(disgust),
  };
}

export function initialAnimalEmotions(
  seed: number,
  species: AnimalSpecies,
  prefs: AnimalPreferencesComponent,
  fearfulness: number = 0.5,
): EmotionsComponent {
  const base = animalEmotionBaseline(seed, species, prefs, fearfulness);
  const h = hash32(
    seed,
    hashString(species),
    hashString(prefs.buddyGroup),
    Math.round(prefs.emotionalSensitivity * 100),
    431,
  );
  const off = (shift: number): number => ((h >>> shift) % 11) - 5;
  return {
    fear: emotionClamp(base.fear + off(0)),
    joy: emotionClamp(base.joy + off(4)),
    anger: emotionClamp(base.anger + off(8)),
    sadness: emotionClamp(base.sadness + off(12)),
    disgust: emotionClamp(base.disgust + off(16)),
  };
}

function accumulateEmotion(current: number, acc: number, delta: number): [number, number] {
  if ((delta > 0 && current >= 100) || (delta < 0 && current <= 0)) return [current, 0];
  let nextAcc = acc + delta;
  const whole = Math.trunc(nextAcc);
  if (whole === 0) return [current, nextAcc];
  const next = clamp(current + whole, 0, 100);
  nextAcc -= whole;
  if (next <= 0 || next >= 100) nextAcc = 0;
  return [next, nextAcc];
}

/**
 * Direct integer emotion nudge for one-off events (favorite meal, wash relief,
 * predator catch, etc.). Writes the component only when a value changes.
 */
export function nudgeEmotions(
  world: World,
  eid: EntityId,
  emotions: EmotionsComponent,
  delta: Partial<EmotionsComponent>,
): EmotionsComponent {
  const next: EmotionsComponent = {
    fear: emotionClamp(emotions.fear + (delta.fear ?? 0)),
    joy: emotionClamp(emotions.joy + (delta.joy ?? 0)),
    anger: emotionClamp(emotions.anger + (delta.anger ?? 0)),
    sadness: emotionClamp(emotions.sadness + (delta.sadness ?? 0)),
    disgust: emotionClamp(emotions.disgust + (delta.disgust ?? 0)),
  };
  if (
    next.fear === emotions.fear &&
    next.joy === emotions.joy &&
    next.anger === emotions.anger &&
    next.sadness === emotions.sadness &&
    next.disgust === emotions.disgust
  ) {
    return emotions;
  }
  world.setComponent(eid, Emotions, next);
  return next;
}

export interface ResidentEmotionParams {
  world: World;
  eid: EntityId;
  seed: number;
  info: ResidentInfoComponent;
  prefs: ResidentPreferencesComponent;
  state: ResidentStateComponent;
  needs: ResidentNeedsComponent;
  motion: ResidentMotionComponent;
  emotions: EmotionsComponent;
  weather: WeatherKind;
  phase: TownPhase;
  /** Number of other awake residents sharing the same place. */
  companions: number;
  friendPresent: boolean;
  /** True when a predator (wild fox/wolf) is close during a periodic check. */
  nearPredator: boolean;
  atFavoritePlace: boolean;
  socializingLike: boolean;
  /** Optional heritable temperament genome (affects baseline fear/joy). */
  genome?: ResidentGenomeComponent | null;
  /** Optional role primary skill level 0..100 while working (joy/anger effect). */
  workSkill?: number;
  /** Optional learning skill level 0..100 while studying. */
  studySkill?: number;
  /** True when a rival is among co-located awake residents. */
  rivalPresent?: boolean;
  /** Optional interior comfort/cleanliness context when indoors at a building interior. */
  interior?: {
    atHome: boolean;
    homeComfort: number;
    publicComfort: number;
    publicCleanliness: number;
    clinic: boolean;
  } | null;
  /** Optional seasonal/extreme-weather and illness appraisal inputs (roadmap 2.4). */
  temperatureBand?: TemperatureBand;
  hazardKind?: HazardKind | null;
  illnessSeverity?: number;
  illnessTreated?: boolean;
}

export function updateResidentEmotions(params: ResidentEmotionParams): EmotionsComponent {
  const {
    world,
    eid,
    seed,
    info,
    prefs,
    state,
    needs,
    motion,
    emotions,
    weather,
    phase,
    companions,
    friendPresent,
    nearPredator,
    atFavoritePlace,
    socializingLike,
    genome,
  } = params;
  const base = residentEmotionBaseline(seed, info, prefs, genome ?? undefined);
  const relax = townRate(0.0016);
  let dFear = (base.fear - emotions.fear) * relax;
  let dJoy = (base.joy - emotions.joy) * relax;
  let dAnger = (base.anger - emotions.anger) * relax;
  let dSadness = (base.sadness - emotions.sadness) * relax;
  let dDisgust = (base.disgust - emotions.disgust) * relax;

  const a = { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
  const activity = state.activity;
  const indoor = state.indoor;
  const placeId = state.placeId;

  // Weather preferences.
  if (weather === prefs.favoriteWeather) {
    a.joy += townRate(isBadWeather(weather) ? 0.04 : 0.03);
  } else if (isBadWeather(weather) && !isBadWeather(prefs.favoriteWeather)) {
    a.sadness += townRate(0.012);
    if (weather === "storm" && !indoor) a.fear += townRate(0.05);
    else if (weather === "rain" && !indoor) a.fear += townRate(0.015);
  }
  // Darkness outdoors while awake is unnerving.
  if (phase === "night" && !indoor && activity !== "sleeping" && !atFavoritePlace) {
    a.fear += townRate(0.02);
  }
  // Nearby predator spike (checked periodically by the resident system).
  if (nearPredator) a.fear += 12;

  // Unmet needs appraisal.
  if (needs.hunger <= 22) {
    a.anger += townRate(0.035);
    a.sadness += townRate(0.015);
    a.joy -= townRate(0.015);
    if (needs.hunger <= 10) a.anger += townRate(0.03);
  }
  if (needs.thirst <= 22) {
    a.anger += townRate(0.03);
    a.disgust += townRate(0.01);
    a.joy -= townRate(0.015);
  }
  if (needs.energy <= 20) {
    a.sadness += townRate(0.025);
    a.anger += townRate(0.008);
    a.joy -= townRate(0.01);
  }
  if (needs.hygiene <= 28) {
    a.disgust += townRate(0.045);
    a.sadness += townRate(0.008);
    a.joy -= townRate(0.01);
  }
  if (needs.social <= 25) {
    a.sadness += townRate(0.03);
    a.joy -= townRate(0.02);
  }

  // Activities, favorites and social contact.
  if (socializingLike) {
    if (companions >= 1) {
      a.joy += townRate(0.03);
      a.sadness -= townRate(0.03);
      a.fear -= townRate(0.012);
      if (friendPresent) {
        a.joy += townRate(prefs.trait === "socialite" ? 0.045 : 0.03);
        a.sadness -= townRate(0.01);
      }
    } else {
      a.joy += townRate(0.008);
    }
  }
  if (atFavoritePlace) {
    a.joy += townRate(0.04);
    a.sadness -= townRate(0.02);
  }
  if (activity === "eating") {
    const favoriteMeal = placeId === prefs.favoriteMealVenue;
    a.joy += townRate(0.025 + (favoriteMeal ? 0.05 : 0));
    a.anger -= townRate(0.015);
    if (favoriteMeal) a.sadness -= townRate(0.015);
  }
  if (activity === "washing") {
    a.disgust -= townRate(0.16);
    a.sadness -= townRate(0.01);
    a.joy += townRate(0.01);
  }
  if ((activity === "resting" || activity === "leisure") && indoor) {
    a.fear -= townRate(0.03);
    a.sadness -= townRate(0.015);
    a.joy += townRate(0.01);
    if (prefs.trait === "homebody" && placeId === info.homeId) a.joy += townRate(0.015);
  }
  if (activity === "sleeping") {
    a.fear -= townRate(0.02);
    a.sadness -= townRate(0.01);
  }
  if (indoor && placeId === info.homeId) a.fear -= townRate(0.04);
  // Home comfort (joy) and public interior cleanliness/comfort (minor effects).
  const interior = params.interior ?? null;
  if (interior !== null && indoor) {
    if (interior.atHome) {
      const comfort = (clamp(interior.homeComfort, 0, 100) - 50) / 100;
      a.joy += comfort * HOME_JOY_COMFORT_BONUS;
    } else if (interior.publicCleanliness < PUBLIC_LOW_CLEANLINESS_THRESHOLD) {
      a.disgust += PUBLIC_LOW_CLEANLINESS_DISGUST;
      a.joy -= townRate(0.005);
    } else if (interior.publicComfort >= 70) {
      a.joy += PUBLIC_HIGH_COMFORT_JOY;
    }
  }

  // Seasonal temperature extremes, hazard exposure and illness discomfort.
  const temperatureBand = params.temperatureBand ?? "mild";
  const hazardKind = params.hazardKind ?? null;
  if (temperatureBand === "freezing" || temperatureBand === "cold") {
    if (!indoor) {
      const cold = townRate(temperatureBand === "freezing" ? 0.018 : 0.008);
      a.sadness += cold;
      a.fear += cold * 0.4;
    }
  } else if (temperatureBand === "scorching" || temperatureBand === "hot") {
    if (!indoor) {
      const heat = townRate(temperatureBand === "scorching" ? 0.016 : 0.007);
      a.anger += heat;
      a.fear += heat * 0.3;
      a.joy -= heat * 0.7;
    }
  }
  if (hazardKind !== null) {
    if (!indoor) {
      a.fear += townRate(0.015);
      a.sadness += townRate(0.01);
    } else if (interior !== null && interior.atHome && interior.homeComfort >= 65) {
      a.fear -= townRate(0.006);
      a.sadness -= townRate(0.004);
    }
  }
  const illnessSeverity = Math.max(0, params.illnessSeverity ?? 0);
  if (illnessSeverity > 0) {
    const factor = (params.illnessTreated === true ? 0.5 : 1) * illnessSeverity;
    const resting = activity === "resting" || activity === "sleeping";
    a.sadness += townRate((resting ? 0.006 : 0.012) * factor);
    a.joy -= townRate(0.012 * factor);
    a.fear += townRate(0.005 * factor);
    a.anger += townRate(0.004 * factor);
  }

  // Crowding.
  if (companions >= 4) {
    const excess = companions - 3;
    a.anger += townRate(excess * 0.025);
    a.disgust += townRate(excess * 0.018);
  }
  // Trait colouring.
  if (prefs.trait === "outdoorsy" && !indoor && !isBadWeather(weather)) a.joy += townRate(0.015);
  if (prefs.trait === "diligent" && (activity === "working" || activity === "studying")) {
    a.joy += townRate(0.01);
  }
  if (prefs.trait === "socialite" && socializingLike && companions >= 1) a.joy += townRate(0.01);
  // Skill-driven work/study satisfaction and stress relief.
  if (activity === "working" && params.workSkill !== undefined) {
    const s = clamp(params.workSkill, 0, 100) / 100;
    a.joy += townRate(0.02 * s);
    a.anger -= townRate(0.008 * s);
    if (info.role === "guard") a.fear -= townRate(0.006 * s);
  }
  if (activity === "studying" && params.studySkill !== undefined) {
    const s = clamp(params.studySkill, 0, 100) / 100;
    a.joy += townRate(0.02 * s);
    a.anger -= townRate(0.006 * s);
  }
  if (params.rivalPresent === true) {
    a.anger += townRate(0.025);
    a.joy -= townRate(0.012);
    a.fear += townRate(0.006);
  }

  const sens = prefs.emotionalSensitivity;
  dFear += a.fear * sens;
  dJoy += a.joy * sens;
  dAnger += a.anger * sens;
  dSadness += a.sadness * sens;
  dDisgust += a.disgust * sens;

  const acc = motion.emotionAcc ?? zeroEmotionAcc();
  motion.emotionAcc = acc;
  let next = emotions;
  const [fear, accFear] = accumulateEmotion(emotions.fear, acc.fear, dFear);
  const [joy, accJoy] = accumulateEmotion(emotions.joy, acc.joy, dJoy);
  const [anger, accAnger] = accumulateEmotion(emotions.anger, acc.anger, dAnger);
  const [sadness, accSadness] = accumulateEmotion(emotions.sadness, acc.sadness, dSadness);
  const [disgust, accDisgust] = accumulateEmotion(emotions.disgust, acc.disgust, dDisgust);
  acc.fear = accFear;
  acc.joy = accJoy;
  acc.anger = accAnger;
  acc.sadness = accSadness;
  acc.disgust = accDisgust;
  if (
    fear !== emotions.fear ||
    joy !== emotions.joy ||
    anger !== emotions.anger ||
    sadness !== emotions.sadness ||
    disgust !== emotions.disgust
  ) {
    next = { fear, joy, anger, sadness, disgust };
    world.setComponent(eid, Emotions, next);
  }
  return next;
}

export interface AnimalEmotionParams {
  world: World;
  eid: EntityId;
  seed: number;
  info: AnimalInfoComponent;
  prefs: AnimalPreferencesComponent;
  state: AnimalStateComponent;
  motion: AnimalMotionComponent;
  emotions: EmotionsComponent;
  weather: WeatherKind;
  minuteOfDay: number;
  phase: TownPhase;
  tick: number;
  cycleActive: boolean;
  nearestPredatorDist: number | null;
  nearestHumanDist: number | null;
  nearestBuddyDist: number | null;
  sameSpeciesNearby: number;
  atFavoriteBiome: boolean;
  atFavoriteRest: boolean;
  atCover: boolean;
  /** Optional fearfulness phenotype 0..1 (default neutral 0.5). */
  fearfulness?: number;
}

export function updateAnimalEmotions(params: AnimalEmotionParams): EmotionsComponent {
  const {
    world,
    eid,
    seed,
    info,
    prefs,
    state,
    motion,
    emotions,
    weather,
    cycleActive,
    nearestPredatorDist,
    nearestHumanDist,
    nearestBuddyDist,
    sameSpeciesNearby,
    atFavoriteBiome,
    atFavoriteRest,
    atCover,
    fearfulness = 0.5,
  } = params;
  const def = SPECIES_DEFS[info.species];
  const base = animalEmotionBaseline(seed, info.species, prefs, fearfulness);
  const relax = townRate(0.0016);
  let dFear = (base.fear - emotions.fear) * relax;
  let dJoy = (base.joy - emotions.joy) * relax;
  let dAnger = (base.anger - emotions.anger) * relax;
  let dSadness = (base.sadness - emotions.sadness) * relax;
  let dDisgust = (base.disgust - emotions.disgust) * relax;

  const a = { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
  const behavior = state.behavior;
  const badWeather = isBadWeather(weather);
  const likesWeather = prefs.favoriteWeather === weather;

  // Fear: predators, humans, bad weather/night for prey, active fleeing.
  if (def.fleeRadius > 0 && nearestPredatorDist !== null) {
    const radius = def.fleeRadius + 5;
    if (nearestPredatorDist < radius) {
      a.fear += townRate((1 - nearestPredatorDist / radius) * 0.26);
    }
  }
  if (
    nearestHumanDist !== null &&
    (def.fleeRadius > 0 || info.species === "chicken") &&
    nearestHumanDist < def.fleeRadius + 4
  ) {
    const radius = def.fleeRadius + 4;
    a.fear += townRate((1 - nearestHumanDist / radius) * (def.fleeRadius > 0 ? 0.12 : 0.06));
  }
  if (badWeather && !isBadWeather(prefs.favoriteWeather)) {
    a.fear += townRate(weather === "storm" ? 0.09 : 0.04);
  }
  if (params.phase === "night" && prefs.activityCycle === "diurnal" && def.fleeRadius > 0) {
    a.fear += townRate(0.015);
  }
  if (behavior === "fleeing") a.fear += townRate(0.1);

  // Joy: favorite biome/rest/weather, buddies, eating/grazing.
  if (atFavoriteBiome) a.joy += townRate(0.022);
  if (atFavoriteRest && (behavior === "resting" || behavior === "grazing" || behavior === "sleeping")) {
    a.joy += townRate(0.02);
  }
  if (likesWeather) a.joy += townRate(0.028);
  if (
    prefs.sociability >= 50 &&
    nearestBuddyDist !== null &&
    nearestBuddyDist <= 3
  ) {
    a.joy += townRate(0.03 * (prefs.sociability / 100));
  }
  if (behavior === "eating") a.joy += townRate(0.06);
  if ((behavior === "grazing" || behavior === "pecking") && emotions.fear < 40) a.joy += townRate(0.015);
  if (cycleActive && emotions.fear < 25) a.joy += townRate(0.008);

  // Anger: predator hunting drive/aggression + crowding.
  if (def.prey.length > 0) {
    if (behavior === "hunting") a.anger += townRate(0.12);
    else if (cycleActive && motion.huntReadyTick <= params.tick) a.anger += townRate(0.008);
    // Hunger-like hunting drive returns as the cooldown elapses.
    else if (cycleActive) a.anger += townRate(0.004);
  }
  const crowdThreshold = prefs.sociability >= 50 ? 5 : prefs.sociability >= 30 ? 3 : 2;
  if (sameSpeciesNearby > crowdThreshold) {
    const excess = sameSpeciesNearby - crowdThreshold;
    a.anger += townRate(excess * 0.035);
    a.disgust += townRate(excess * 0.025);
  }

  // Sadness: separation from buddy / bad weather / resting calm.
  if (prefs.sociability >= 50 && (nearestBuddyDist === null || nearestBuddyDist > 10)) {
    a.sadness += townRate(0.04);
  }
  if (nearestBuddyDist !== null && nearestBuddyDist <= 3) {
    a.sadness -= townRate(0.025);
    a.fear -= townRate(0.02);
  }
  if (badWeather && !isBadWeather(prefs.favoriteWeather)) a.sadness += townRate(0.01);
  if ((behavior === "resting" || behavior === "sleeping") && emotions.fear < 40) {
    a.sadness -= townRate(0.04);
    a.fear -= townRate(0.05);
    a.anger -= townRate(0.03);
  }
  if ((behavior === "grazing" || behavior === "pecking") && cycleActive) a.sadness -= townRate(0.008);

  // Disgust: crowding + rain/mud when weather-sensitive and exposed.
  if (badWeather && !isBadWeather(prefs.favoriteWeather) && !atCover) a.disgust += townRate(0.05);

  const sens = prefs.emotionalSensitivity;
  const fearScale = a.fear > 0 ? 0.75 + 0.5 * fearfulness : 1;
  dFear += a.fear * sens * fearScale;
  dJoy += a.joy * sens;
  dAnger += a.anger * sens;
  dSadness += a.sadness * sens;
  dDisgust += a.disgust * sens;

  const acc = motion.emotionAcc ?? zeroEmotionAcc();
  motion.emotionAcc = acc;
  let next = emotions;
  const [fear, accFear] = accumulateEmotion(emotions.fear, acc.fear, dFear);
  const [joy, accJoy] = accumulateEmotion(emotions.joy, acc.joy, dJoy);
  const [anger, accAnger] = accumulateEmotion(emotions.anger, acc.anger, dAnger);
  const [sadness, accSadness] = accumulateEmotion(emotions.sadness, acc.sadness, dSadness);
  const [disgust, accDisgust] = accumulateEmotion(emotions.disgust, acc.disgust, dDisgust);
  acc.fear = accFear;
  acc.joy = accJoy;
  acc.anger = accAnger;
  acc.sadness = accSadness;
  acc.disgust = accDisgust;
  if (
    fear !== emotions.fear ||
    joy !== emotions.joy ||
    anger !== emotions.anger ||
    sadness !== emotions.sadness ||
    disgust !== emotions.disgust
  ) {
    next = { fear, joy, anger, sadness, disgust };
    world.setComponent(eid, Emotions, next);
  }
  return next;
}
