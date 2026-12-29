import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  ANIMAL_ACTIVITY_CYCLES,
  AnimalInfo,
  AnimalMotion,
  AnimalPreferences,
  AnimalState,
  type AnimalStateComponent,
  DEFAULT_TOWN_SEED,
  EMOTION_KEYS,
  Emotions,
  MEAL_VENUES,
  RESIDENT_LEISURE_PLACE_POOL,
  RESIDENT_SOCIAL_PLACE_POOL,
  RESIDENT_TRAITS,
  ROLE_DEFS,
  ResidentInfo,
  ResidentMotion,
  ResidentNeeds,
  ResidentPreferences,
  ResidentState,
  SPECIES_ACTIVITY_CYCLES,
  SPECIES_DEFS,
  SPECIES_PREFERENCE_BIOMES,
  SPECIES_PREFERENCE_RESTS,
  TILE_DEEP_FOREST,
  TILE_FOREST,
  TILE_GRASS,
  TILE_MEADOW,
  TILE_ORCHARD,
  TILE_ROCK,
  TILE_WETLAND,
  TOWN_DEFAULT_VIEW_RADIUS,
  TownClock,
  TownWeather,
  WEATHER_KINDS,
  animalRestChance,
  buildAnimalMotion,
  buildAnimalPreferences,
  buildObservation,
  buildResidentPreferences,
  chooseDinnerVenue,
  chooseFromWeighted,
  chooseGenericLunchVenue,
  chooseWeightedPlace,
  createTownGame,
  dominantEmotion,
  ensureAnimalMotion,
  ensureResidentMotion,
  generateTownMap,
  initialAnimalEmotions,
  initialResidentEmotions,
  isActiveForCycle,
  planAnimals,
  planResidents,
  residentPlaceWeight,
  scoreAnimalDestination,
  selectPreyByPreference,
  tileMatchesAnimalBiome,
  tileMatchesAnimalRest,
  TOWN_AI_SYSTEM_PROMPT,
  updateAnimalEmotions,
  updateResidentEmotions,
  type AnimalPreferencesComponent,
  type EmotionsComponent,
  type ResidentNeedsComponent,
  type ResidentPreferencesComponent,
  type ResidentStateComponent,
} from "../../games/town/index.js";
import { createTownSim } from "../../games/town/helpers.js";

function makeWorld(options: { residents?: number; wildlife?: number; domestic?: number } = {}) {
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount: options.residents ?? 12,
    wildlifeCount: options.wildlife ?? 0,
    domesticCount: options.domestic ?? 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-prefs-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  return { game, server, world: server.world };
}

function residentByIndex(world: any, index: number): number {
  return (world.query(ResidentInfo) as number[])[index]!;
}

function animalOfSpecies(world: any, species: string): number {
  for (const eid of world.query(AnimalInfo) as number[]) {
    if (world.getComponent(eid, AnimalInfo)!.species === species) return eid;
  }
  throw new Error(`no animal of species ${species}`);
}

const neutralEmotions = (): EmotionsComponent => ({
  fear: 25,
  joy: 45,
  anger: 20,
  sadness: 20,
  disgust: 15,
});

describe("town preferences planning & content", () => {
  it("plans deterministic, valid, varied preferences for residents and all 11 animal species", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const sim = createTownSim(DEFAULT_TOWN_SEED, map, {
      residents: 50,
      wildlife: 100,
      domestic: 60,
    });
    const residents = planResidents(sim, 50);
    expect(residents).toHaveLength(50);
    const ids = new Set(residents.map((r) => r.info.id));
    const traits = new Set<string>();
    const weathers = new Set<string>();
    const meals = new Set<string>();
    const favSocial = new Set<string>();
    const favLeisure = new Set<string>();

    for (const r of residents) {
      const p = r.preferences;
      expect(RESIDENT_SOCIAL_PLACE_POOL).toContain(p.favoriteSocialPlace);
      expect(RESIDENT_LEISURE_PLACE_POOL).toContain(p.favoriteLeisurePlace);
      expect(MEAL_VENUES).toContain(p.favoriteMealVenue);
      expect(WEATHER_KINDS).toContain(p.favoriteWeather);
      expect(RESIDENT_TRAITS).toContain(p.trait);
      expect(p.emotionalSensitivity).toBeGreaterThanOrEqual(0.65);
      expect(p.emotionalSensitivity).toBeLessThanOrEqual(1.35);
      expect(p.friends.length).toBeGreaterThanOrEqual(2);
      expect(p.friends.length).toBeLessThanOrEqual(4);
      expect(new Set(p.friends).size).toBe(p.friends.length);
      for (const f of p.friends) {
        expect(f).not.toBe(r.info.id);
        expect(ids.has(f)).toBe(true);
      }
      traits.add(p.trait);
      weathers.add(p.favoriteWeather);
      meals.add(p.favoriteMealVenue);
      favSocial.add(p.favoriteSocialPlace);
      favLeisure.add(p.favoriteLeisurePlace);
    }
    expect(traits.size).toBeGreaterThanOrEqual(3);
    expect(weathers.size).toBe(4);
    expect(meals.size).toBe(3);
    expect(favSocial.size).toBeGreaterThanOrEqual(5);
    expect(favLeisure.size).toBeGreaterThanOrEqual(5);

    // Deterministic for the same seed, different for another seed.
    const again = planResidents(sim, 50);
    expect(again.map((r) => r.preferences)).toEqual(residents.map((r) => r.preferences));
    const simOther = createTownSim(DEFAULT_TOWN_SEED + 1, generateTownMap(DEFAULT_TOWN_SEED + 1), {
      residents: 50,
      wildlife: 100,
      domestic: 60,
    });
    const other = planResidents(simOther, 50);
    expect(other.map((r) => JSON.stringify(r.preferences))).not.toEqual(
      residents.map((r) => JSON.stringify(r.preferences)),
    );

    // Small resident counts still yield valid (possibly shorter) friend lists.
    const four = planResidents(sim, 4);
    for (const r of four) {
      expect(r.preferences.friends.length).toBeGreaterThanOrEqual(2);
      expect(r.preferences.friends.length).toBeLessThanOrEqual(3);
    }

    // Every species gets valid deterministic animal preferences.
    const animals = planAnimals(sim, residents);
    const seenSpecies = new Set(animals.map((a) => a.species));
    expect(seenSpecies.size).toBe(11);
    const distinctBiomes = new Map<string, Set<string>>();
    for (const a of animals) {
      const p = a.preferences;
      expect(SPECIES_PREFERENCE_BIOMES[a.species]).toContain(p.favoriteBiome);
      expect(SPECIES_PREFERENCE_RESTS[a.species]).toContain(p.favoriteRest);
      expect(WEATHER_KINDS).toContain(p.favoriteWeather);
      expect(SPECIES_ACTIVITY_CYCLES[a.species]).toContain(p.activityCycle);
      expect(ANIMAL_ACTIVITY_CYCLES).toContain(p.activityCycle);
      expect(p.sociability).toBeGreaterThanOrEqual(0);
      expect(p.sociability).toBeLessThanOrEqual(100);
      expect(p.buddyGroup).toMatch(new RegExp(`^${a.species}-[0-2]$`));
      expect(p.emotionalSensitivity).toBeGreaterThanOrEqual(0.65);
      expect(p.emotionalSensitivity).toBeLessThanOrEqual(1.35);
      const prey = SPECIES_DEFS[a.species].prey;
      if (prey.length > 0) {
        expect(p.favoritePrey).not.toBeNull();
        expect(prey).toContain(p.favoritePrey);
      } else {
        expect(p.favoritePrey).toBeNull();
      }
      let set = distinctBiomes.get(a.species);
      if (!set) {
        set = new Set();
        distinctBiomes.set(a.species, set);
      }
      set.add(`${p.favoriteBiome}/${p.buddyGroup}/${p.favoriteWeather}/${p.activityCycle}`);
    }
    // Even species with a single compatible biome vary through buddy group /
    // weather / cycle / sociability.
    expect(distinctBiomes.get("cow")!.size).toBeGreaterThanOrEqual(2);
    expect(distinctBiomes.get("deer")!.size).toBeGreaterThanOrEqual(2);

    // Enriched biome preference sets cover the new deep forest, meadow, wetland, rock and orchard biomes.
    expect(SPECIES_PREFERENCE_BIOMES.deer).toContain("deep_forest");
    expect(SPECIES_PREFERENCE_BIOMES.wolf).toContain("deep_forest");
    expect(SPECIES_PREFERENCE_BIOMES.fox).toEqual(
      expect.arrayContaining(["orchard", "wetland", "forest", "deep_forest"]),
    );
    expect(SPECIES_PREFERENCE_BIOMES.bird).toEqual(
      expect.arrayContaining(["meadow", "wetland", "forest", "deep_forest", "orchard"]),
    );
    expect(SPECIES_PREFERENCE_BIOMES.rabbit).toEqual(
      expect.arrayContaining(["meadow", "grass", "orchard", "farmland"]),
    );
    expect(SPECIES_PREFERENCE_BIOMES.chicken).toEqual(
      expect.arrayContaining(["yard", "farmland", "meadow"]),
    );
    expect(SPECIES_PREFERENCE_BIOMES.cat).toContain("rock");
    for (const species of Object.keys(SPECIES_PREFERENCE_BIOMES) as Array<keyof typeof SPECIES_PREFERENCE_BIOMES>) {
      expect(SPECIES_PREFERENCE_BIOMES[species].length, `${species} biome options`).toBeGreaterThanOrEqual(1);
      expect(SPECIES_PREFERENCE_RESTS[species].length, `${species} rest options`).toBeGreaterThanOrEqual(1);
    }
    const animalsAgain = planAnimals(sim, residents);
    expect(animalsAgain.map((a) => a.preferences)).toEqual(animals.map((a) => a.preferences));

    const restockedA = buildAnimalPreferences(DEFAULT_TOWN_SEED, "fox", 123);
    const restockedB = buildAnimalPreferences(DEFAULT_TOWN_SEED, "fox", 123);
    expect(restockedA).toEqual(restockedB);
    expect(["rabbit", "chicken"]).toContain(restockedA.favoritePrey);
  });
});

describe("resident preferences and emotions in choices", () => {
  const prefs = (overrides: Partial<ResidentPreferencesComponent> = {}): ResidentPreferencesComponent => ({
    favoriteSocialPlace: "pond",
    favoriteLeisurePlace: "orchard",
    favoriteMealVenue: "tavern",
    favoriteWeather: "clear",
    trait: "socialite",
    friends: ["r02"],
    emotionalSensitivity: 1,
    ...overrides,
  });

  it("weights favorite places, friends, traits, weather and emotions deterministically", () => {
    const p = prefs();
    const baseCtx = {
      kind: "social" as const,
      weather: "clear" as const,
      friendPlaces: [] as string[],
      homePlaceId: "home-01",
    };
    const favWeight = residentPlaceWeight("pond", p, baseCtx);
    const otherWeight = residentPlaceWeight("plaza", p, baseCtx);
    expect(favWeight).toBeGreaterThan(otherWeight * 2);
    expect(residentPlaceWeight("library", p, { ...baseCtx, friendPlaces: ["library"] })).toBeGreaterThan(
      residentPlaceWeight("library", p, baseCtx),
    );
    // Weighted choice follows favorite & roll deterministically.
    expect(chooseWeightedPlace(["plaza", "pond"], p, baseCtx, 0.5)).toBe("pond");
    expect(
      chooseWeightedPlace(["plaza", "pond"], prefs({ favoriteSocialPlace: "plaza" }), baseCtx, 0.5),
    ).toBe("plaza");
    expect(chooseFromWeighted(["a", "b"], [1, 3], 0.24)).toBe("a");
    expect(chooseFromWeighted(["a", "b"], [1, 3], 0.26)).toBe("b");

    // Trait weights: homebody prefers home, outdoorsy prefers outdoor places.
    const homebody = prefs({ trait: "homebody", favoriteSocialPlace: "pond", favoriteLeisurePlace: "orchard" });
    expect(residentPlaceWeight("home-01", homebody, baseCtx)).toBeGreaterThan(
      residentPlaceWeight("pond", homebody, baseCtx),
    );
    const outdoorsy = prefs({ trait: "outdoorsy", favoriteSocialPlace: "pond", favoriteLeisurePlace: "orchard" });
    expect(residentPlaceWeight("pond", outdoorsy, baseCtx)).toBeGreaterThan(
      residentPlaceWeight("tavern", outdoorsy, baseCtx),
    );
    // Weather preference: outdoor favorite place more attractive in liked clear weather.
    const clearLover = prefs({ favoriteWeather: "clear", trait: "diligent", favoriteSocialPlace: "plaza" });
    expect(
      residentPlaceWeight("orchard", clearLover, { kind: "leisure", weather: "clear", homePlaceId: "home-01" }),
    ).toBeGreaterThan(
      residentPlaceWeight("orchard", clearLover, { kind: "leisure", weather: "rain", homePlaceId: "home-01" }),
    );
    // Emotions: anger avoids crowd venues, fear prefers home/indoor.
    const angry = { ...neutralEmotions(), anger: 80 };
    expect(residentPlaceWeight("plaza", p, { ...baseCtx, emotions: angry })).toBeLessThan(
      residentPlaceWeight("pond", p, { ...baseCtx, emotions: angry }),
    );
    const afraid = { ...neutralEmotions(), fear: 80 };
    expect(residentPlaceWeight("home-01", p, { ...baseCtx, emotions: afraid })).toBeGreaterThan(
      residentPlaceWeight("home-01", p, baseCtx),
    );
    // Home alias resolves for favorite checks.
    const homeLover = prefs({ favoriteSocialPlace: "home", trait: "homebody", favoriteLeisurePlace: "home" });
    expect(
      residentPlaceWeight("home-01", homeLover, { ...baseCtx, kind: "leisure", homePlaceId: "home-01" }),
    ).toBeGreaterThan(
      residentPlaceWeight("home-02", homeLover, { ...baseCtx, kind: "leisure", homePlaceId: "home-01" }),
    );
  });

  it("chooses meal venues and generic lunches from favorite meal preferences", () => {
    const baseRole = { ...ROLE_DEFS.shopkeeper, tavernDinnerChance: 0.1 };
    expect(chooseDinnerVenue(prefs({ favoriteMealVenue: "tavern" }), baseRole, 0.3)).toBe("tavern");
    expect(chooseDinnerVenue(prefs({ favoriteMealVenue: "home" }), baseRole, 0.3)).toBe("home");
    expect(chooseDinnerVenue(prefs({ favoriteMealVenue: "home" }), baseRole, 0.02)).toBe("tavern");
    expect(chooseDinnerVenue(prefs({ favoriteMealVenue: "bakery" }), baseRole, 0.15)).toBe("bakery");
    expect(chooseGenericLunchVenue(prefs({ favoriteMealVenue: "tavern" }), false, 0.4)).toBe("tavern");
    expect(chooseGenericLunchVenue(prefs({ favoriteMealVenue: "bakery" }), false, 0.3)).toBe("bakery");
    expect(chooseGenericLunchVenue(prefs({ favoriteMealVenue: "bakery" }), false, 0.6)).toBe("home");
    expect(chooseGenericLunchVenue(prefs({ favoriteMealVenue: "tavern" }), true, 0.2)).toBe("home");
  });

  it("applies favorite/friend/emotion appraisal to resident emotions deterministically", () => {
    const { world } = makeWorld({ residents: 12 });
    const eid = residentByIndex(world, 0);
    const info = world.getComponent(eid, ResidentInfo)!;
    const basePrefs = world.getComponent(eid, ResidentPreferences)!;
    const motion = ensureResidentMotion(world, eid, info, DEFAULT_TOWN_SEED);
    const state = world.getComponent(eid, ResidentState)!;
    const needs = world.getComponent(eid, ResidentNeeds)!;
    const goodNeeds: ResidentNeedsComponent = { hunger: 85, thirst: 85, energy: 85, social: 85, hygiene: 85 };
    const lowNeeds: ResidentNeedsComponent = { hunger: 5, thirst: 5, energy: 8, social: 5, hygiene: 5 };
    const ensureMotion = (): void => {
      if (world.getComponent(eid, ResidentMotion) === undefined) {
        world.setComponent(eid, ResidentMotion, motion);
      }
    };
    const run = (
      p: ResidentPreferencesComponent,
      overrides: Partial<Parameters<typeof updateResidentEmotions>[0]> = {},
      ticks = 80,
    ): EmotionsComponent => {
      ensureMotion();
      motion.emotionAcc = { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
      let emo: EmotionsComponent = { ...neutralEmotions() };
      const baseParams = {
        world,
        eid,
        seed: DEFAULT_TOWN_SEED,
        info,
        prefs: p,
        state: { ...state, activity: "leisure", goal: "leisure", placeId: info.homeId, indoor: true } as ResidentStateComponent,
        needs: goodNeeds,
        motion,
        emotions: emo,
        weather: "clear" as const,
        phase: "day" as const,
        companions: 0,
        friendPresent: false,
        nearPredator: false,
        atFavoritePlace: false,
        socializingLike: false,
        ...overrides,
      };
      for (let i = 0; i < ticks; i += 1) {
        emo = updateResidentEmotions({ ...baseParams, emotions: emo });
      }
      return emo;
    };

    const calm = run(basePrefs);
    const hungry = run(basePrefs, { needs: lowNeeds });
    expect(hungry.anger).toBeGreaterThan(calm.anger + 2);
    expect(hungry.disgust).toBeGreaterThan(calm.disgust + 2);
    expect(hungry.sadness).toBeGreaterThan(calm.sadness + 1);
    expect(hungry.joy).toBeLessThan(calm.joy);

    const clearLover = { ...basePrefs, favoriteWeather: "clear" as const };
    const lakeLover = { ...basePrefs, favoriteWeather: "storm" as const };
    const clearOutdoor = run(clearLover, {
      state: { ...state, activity: "leisure", goal: "leisure", placeId: "pond", indoor: false },
      weather: "clear",
    });
    const rainyOutdoor = run(clearLover, {
      state: { ...state, activity: "leisure", goal: "leisure", placeId: "pond", indoor: false },
      weather: "storm",
      phase: "day",
    });
    expect(clearOutdoor.joy).toBeGreaterThan(rainyOutdoor.joy);
    expect(rainyOutdoor.fear).toBeGreaterThan(clearOutdoor.fear + 2);
    expect(rainyOutdoor.sadness).toBeGreaterThanOrEqual(clearOutdoor.sadness);
    const rainLoverStorm = run(lakeLover, {
      state: { ...state, activity: "leisure", goal: "leisure", placeId: "pond", indoor: false },
      weather: "storm",
    });
    expect(rainLoverStorm.joy).toBeGreaterThan(rainyOutdoor.joy);

    const socialFav = { ...basePrefs, favoriteSocialPlace: "tavern" };
    const lonely = run(socialFav, {
      state: { ...state, activity: "socializing", goal: "socialize", placeId: "tavern", indoor: true },
      socializingLike: true,
      atFavoritePlace: true,
    });
    const withFriend = run(socialFav, {
      state: { ...state, activity: "socializing", goal: "socialize", placeId: "tavern", indoor: true },
      socializingLike: true,
      atFavoritePlace: true,
      companions: 2,
      friendPresent: true,
    });
    expect(withFriend.joy).toBeGreaterThan(lonely.joy + 2);
    expect(withFriend.sadness).toBeLessThan(lonely.sadness - 1);

    const crowded = run(basePrefs, { companions: 7 });
    const uncrowded = run(basePrefs, { companions: 0 });
    expect(crowded.anger).toBeGreaterThan(uncrowded.anger + 1);
    expect(crowded.disgust).toBeGreaterThan(uncrowded.disgust + 1);

    const predator = run(basePrefs, { nearPredator: true }, 1);
    expect(predator.fear).toBeGreaterThan(30);

    const comfortMeal = run(basePrefs, {
      state: { ...state, activity: "eating", goal: "dinner", placeId: "tavern", indoor: true },
      prefs: { ...basePrefs, favoriteMealVenue: "tavern" },
    });
    const ordinaryMeal = run(basePrefs, {
      state: { ...state, activity: "eating", goal: "dinner", placeId: "home-01", indoor: true },
      prefs: { ...basePrefs, favoriteMealVenue: "home" },
    });
    expect(comfortMeal.joy).toBeGreaterThan(ordinaryMeal.joy);

    const washing = run(basePrefs, {
      state: { ...state, activity: "washing", goal: "wash", placeId: info.homeId, indoor: true },
      emotions: { ...neutralEmotions(), disgust: 80 },
    });
    expect(washing.disgust).toBeLessThan(40);

    // Sensitivity scales appraisal strength (fear near predator).
    const sensitive = run({ ...basePrefs, emotionalSensitivity: 1.3 }, { nearPredator: true }, 1);
    const calmPerson = run({ ...basePrefs, emotionalSensitivity: 0.7 }, { nearPredator: true }, 1);
    expect(sensitive.fear).toBeGreaterThan(calmPerson.fear);
  });

  it("lets fear, anger, sadness and disgust override resident behavior in the live tree", () => {
    // High fear -> calm at home instead of work.
    {
      const { server, world } = makeWorld({ residents: 12 });
      world.setTick(599);
      const eid = residentByIndex(world, 0);
      world.setComponent(eid, Emotions, { ...neutralEmotions(), fear: 85, joy: 40 });
      server.step();
      const info = world.getComponent(eid, ResidentInfo)!;
      const state = world.getComponent(eid, ResidentState)!;
      expect(state.goal).toBe("leisure");
      expect(state.placeId).toBe(info.homeId);
    }
    // High disgust -> wash even though hygiene need is fine.
    {
      const { server, world } = makeWorld({ residents: 12 });
      world.setTick(799);
      const eid = residentByIndex(world, 1);
      const needs = world.getComponent(eid, ResidentNeeds)!;
      world.setComponent(eid, ResidentNeeds, { ...needs, hygiene: 85 });
      world.setComponent(eid, Emotions, { ...neutralEmotions(), disgust: 85 });
      server.step();
      const state = world.getComponent(eid, ResidentState)!;
      expect(state.goal).toBe("wash");
      expect(state.activity).toBe("washing");
      expect(world.getComponent(eid, Emotions)!.disgust).toBeLessThan(80);
      expect(world.getComponent(eid, ResidentNeeds)!.hygiene).toBeGreaterThan(90);
    }
    // High anger -> avoids socializing at the evening social window; control socializes.
    {
      const control = makeWorld({ residents: 12 });
      const angry = makeWorld({ residents: 12 });
      for (const rig of [control, angry]) {
        rig.world.setTick(1999);
      }
      const eidC = residentByIndex(control.world, 2);
      const eidA = residentByIndex(angry.world, 2);
      for (const rig of [control, angry]) {
        const eid = rig === control ? eidC : eidA;
        rig.world.setComponent(eid, ResidentNeeds, {
          hunger: 95,
          thirst: 95,
          energy: 95,
          social: 70,
          hygiene: 95,
        });
      }
      control.world.setComponent(eidC, Emotions, { ...neutralEmotions(), anger: 10, joy: 50 });
      angry.world.setComponent(eidA, Emotions, { ...neutralEmotions(), anger: 80, joy: 50 });
      control.server.step();
      angry.server.step();
      expect(control.world.getComponent(eidC, ResidentState)!.goal).toBe("socialize");
      const infoA = angry.world.getComponent(eidA, ResidentInfo)!;
      const stateA = angry.world.getComponent(eidA, ResidentState)!;
      expect(stateA.goal).toBe("leisure");
      expect([infoA.homeId, "library", "pond"]).toContain(stateA.placeId);
    }
    // High sadness -> comfort leisure at favorite place (friends asleep at this hour).
    {
      const { server, world } = makeWorld({ residents: 12 });
      world.setTick(1799);
      const eid = residentByIndex(world, 3);
      const info = world.getComponent(eid, ResidentInfo)!;
      const prefs = world.getComponent(eid, ResidentPreferences)!;
      world.setComponent(eid, ResidentNeeds, {
        hunger: 95,
        thirst: 95,
        energy: 95,
        social: 70,
        hygiene: 95,
      });
      world.setComponent(eid, Emotions, { ...neutralEmotions(), anger: 10, sadness: 85, joy: 40 });
      server.step();
      const state = world.getComponent(eid, ResidentState)!;
      const expectedPlace =
        prefs.favoriteLeisurePlace === "home" ? info.homeId : prefs.favoriteLeisurePlace;
      expect(state.goal).toBe("leisure");
      expect(state.placeId).toBe(expectedPlace);
    }
  });
});

describe("animal preferences and emotions", () => {
  const basePrefs = (overrides: Partial<AnimalPreferencesComponent> = {}): AnimalPreferencesComponent => ({
    favoriteBiome: "forest",
    favoriteRest: "forest",
    favoritePrey: "rabbit",
    sociability: 80,
    buddyGroup: "deer-0",
    favoriteWeather: "clear",
    activityCycle: "diurnal",
    emotionalSensitivity: 1,
    ...overrides,
  });

  it("matches biome/rest tiles, cycles and rest chance from preferences and emotions", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    let forestTile = -1;
    let grassTile = -1;
    for (let i = 0; i < map.tiles.length; i += 1) {
      if (map.tiles[i] === TILE_FOREST && forestTile < 0) forestTile = i;
      if (map.tiles[i] === TILE_GRASS && grassTile < 0) grassTile = i;
      if (forestTile >= 0 && grassTile >= 0) break;
    }
    expect(forestTile).toBeGreaterThanOrEqual(0);
    expect(grassTile).toBeGreaterThanOrEqual(0);
    expect(tileMatchesAnimalBiome(map, forestTile, "forest")).toBe(true);
    expect(tileMatchesAnimalBiome(map, grassTile, "forest")).toBe(false);
    expect(tileMatchesAnimalBiome(map, grassTile, "grass")).toBe(true);
    expect(tileMatchesAnimalRest(map, forestTile, "forest")).toBe(true);
    const yard = map.pois.find((p) => p.id === "farmyard")!;
    const yardTile = yard.y * map.width + yard.x;
    expect(tileMatchesAnimalBiome(map, yardTile, "yard")).toBe(true);

    expect(isActiveForCycle("diurnal", 12 * 60)).toBe(true);
    expect(isActiveForCycle("diurnal", 2 * 60)).toBe(false);
    expect(isActiveForCycle("nocturnal", 2 * 60)).toBe(true);
    expect(isActiveForCycle("crepuscular", 6 * 60)).toBe(true);
    expect(isActiveForCycle("crepuscular", 12 * 60)).toBe(false);

    const prefs = basePrefs();
    const neutral: EmotionsComponent = { fear: 20, joy: 40, anger: 15, sadness: 15, disgust: 10 };
    const diurnalDay = animalRestChance("deer", prefs, neutral, true, "clear");
    const diurnalNight = animalRestChance("deer", prefs, neutral, false, "clear");
    expect(diurnalNight).toBeGreaterThan(diurnalDay);
    expect(
      animalRestChance("deer", prefs, { ...neutral, sadness: 80 }, true, "clear"),
    ).toBeGreaterThan(diurnalDay);
    expect(
      animalRestChance("deer", prefs, { ...neutral, joy: 80 }, true, "clear"),
    ).toBeLessThan(diurnalDay);
    expect(
      animalRestChance("deer", prefs, neutral, true, "rain"),
    ).toBeGreaterThan(diurnalDay);
  });

  it("matches new biome tiles and spawns wildlife in favorite biomes across the enriched regions", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const firstOf = (code: number): number => {
      const idx = map.tiles.findIndex((c) => c === code);
      expect(idx, `tile code ${code}`).toBeGreaterThanOrEqual(0);
      return idx;
    };
    const deepTile = firstOf(TILE_DEEP_FOREST);
    const forestTile = firstOf(TILE_FOREST);
    const meadowTile = firstOf(TILE_MEADOW);
    const wetlandTile = firstOf(TILE_WETLAND);
    const rockTile = firstOf(TILE_ROCK);
    const orchardTile = firstOf(TILE_ORCHARD);
    expect(tileMatchesAnimalBiome(map, deepTile, "deep_forest")).toBe(true);
    expect(tileMatchesAnimalBiome(map, forestTile, "deep_forest")).toBe(false);
    expect(tileMatchesAnimalBiome(map, meadowTile, "meadow")).toBe(true);
    expect(tileMatchesAnimalBiome(map, wetlandTile, "wetland")).toBe(true);
    expect(tileMatchesAnimalBiome(map, rockTile, "rock")).toBe(true);
    expect(tileMatchesAnimalBiome(map, orchardTile, "orchard")).toBe(true);
    expect(tileMatchesAnimalRest(map, deepTile, "deep_forest")).toBe(true);
    expect(tileMatchesAnimalRest(map, wetlandTile, "wetland")).toBe(true);
    expect(tileMatchesAnimalRest(map, orchardTile, "orchard")).toBe(true);
    expect(tileMatchesAnimalBiome(map, deepTile, "meadow")).toBe(false);
    expect(tileMatchesAnimalBiome(map, rockTile, "wetland")).toBe(false);

    const sim = createTownSim(DEFAULT_TOWN_SEED, map, {
      residents: 50,
      wildlife: 100,
      domestic: 60,
    });
    const residents = planResidents(sim, 50);
    const animals = planAnimals(sim, residents);
    const wild = animals.filter((a) => a.info.wild);
    expect(wild).toHaveLength(100);
    const spawnBiomes = new Set<string>();
    for (const animal of wild) {
      const code = map.tiles[animal.tile]!;
      const biome = tileMatchesAnimalBiome(map, animal.tile, animal.preferences.favoriteBiome);
      expect(
        biome,
        `${animal.species} at tile code ${code} should spawn in favorite biome ${animal.preferences.favoriteBiome}`,
      ).toBe(true);
      spawnBiomes.add(animal.preferences.favoriteBiome);
    }
    // Wildlife occupies the new/enriched biomes, not just legacy grass/forest.
    expect([...spawnBiomes]).toEqual(
      expect.arrayContaining(["deep_forest", "meadow", "wetland", "orchard"]),
    );
    for (const species of ["deer", "wolf", "fox", "rabbit", "bird"] as const) {
      const ofSpecies = wild.filter((a) => a.species === species);
      expect(ofSpecies.length, `${species} present`).toBeGreaterThan(0);
      for (const animal of ofSpecies) {
        expect(animal.preferences.favoriteBiome).toBeTruthy();
        expect(SPECIES_PREFERENCE_BIOMES[species]).toContain(animal.preferences.favoriteBiome);
      }
    }
    // Deterministic planning keeps the spawn-biome distribution stable.
    const again = planAnimals(sim, residents);
    expect(again.map((a) => [a.species, a.tile, a.preferences.favoriteBiome])).toEqual(
      animals.map((a) => [a.species, a.tile, a.preferences.favoriteBiome]),
    );
  });

  it("scores destinations from favorite biome/rest, buddies, weather and emotions", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    // Adjacent grass/forest horizontal or vertical pair.
    let pair: { forest: number; grass: number } | null = null;
    for (let y = 0; y < map.height && pair === null; y += 1) {
      for (let x = 0; x < map.width - 1; x += 1) {
        const a = y * map.width + x;
        const b = a + 1;
        if (map.tiles[a] === TILE_FOREST && map.tiles[b] === TILE_GRASS) {
          pair = { forest: a, grass: b };
          break;
        }
      }
    }
    expect(pair).not.toBeNull();
    const forestTile = pair!.forest;
    const grassTile = pair!.grass;
    const neutral: EmotionsComponent = { fear: 20, joy: 45, anger: 15, sadness: 15, disgust: 10 };
    const ctxBase = {
      currentTile: forestTile,
      homeTile: forestTile,
      weather: "clear" as const,
      cycleActive: true,
      sameSpecies: [] as Array<{ x: number; y: number; sameBuddy: boolean }>,
    };
    const forestLover = basePrefs({ favoriteBiome: "forest", favoriteRest: "forest", sociability: 0 });
    const grassLover = basePrefs({ favoriteBiome: "grass", favoriteRest: "grass", sociability: 0 });
    expect(
      scoreAnimalDestination(map, forestTile, forestLover, neutral, ctxBase),
    ).toBeGreaterThan(scoreAnimalDestination(map, grassTile, forestLover, neutral, ctxBase));
    expect(
      scoreAnimalDestination(map, grassTile, grassLover, neutral, ctxBase),
    ).toBeGreaterThan(scoreAnimalDestination(map, forestTile, grassLover, neutral, ctxBase));

    // Weather-sensitive cover bonus on forest tile in the rain.
    const clearLover = basePrefs({ favoriteWeather: "clear", sociability: 0 });
    const rainLover = basePrefs({ favoriteWeather: "rain", sociability: 0 });
    const forestInClear = scoreAnimalDestination(map, forestTile, clearLover, neutral, ctxBase);
    const forestInRain = scoreAnimalDestination(map, forestTile, clearLover, neutral, {
      ...ctxBase,
      weather: "rain",
    });
    expect(forestInRain).toBeGreaterThan(forestInClear + 15);
    const rainLoverClear = scoreAnimalDestination(map, forestTile, rainLover, neutral, ctxBase);
    const rainLoverRain = scoreAnimalDestination(map, forestTile, rainLover, neutral, {
      ...ctxBase,
      weather: "rain",
    });
    expect(rainLoverRain).toBeGreaterThan(rainLoverClear);

    // High fear seeks cover; high anger/disgust avoid crowded candidates.
    const forestPoint = { x: forestTile % map.width, y: Math.floor(forestTile / map.width) };
    const afraid: EmotionsComponent = { ...neutral, fear: 90 };
    const calm: EmotionsComponent = { ...neutral, fear: 10 };
    const socialPrefs = basePrefs({ sociability: 80, favoriteBiome: "grass", favoriteRest: "grass" });
    expect(
      scoreAnimalDestination(map, forestTile, socialPrefs, afraid, ctxBase),
    ).toBeGreaterThan(scoreAnimalDestination(map, forestTile, socialPrefs, calm, ctxBase));

    const nearBuddy = [
      { ...forestPoint, sameBuddy: true },
      { ...forestPoint, sameBuddy: true },
    ];
    expect(
      scoreAnimalDestination(map, grassTile, socialPrefs, neutral, { ...ctxBase, sameSpecies: nearBuddy }),
    ).toBeGreaterThan(
      scoreAnimalDestination(map, grassTile, socialPrefs, neutral, { ...ctxBase, sameSpecies: [] }),
    );
    const crowdPoints = [0, 0, 0, 0, 0, 0].map(() => ({
      x: grassTile % map.width,
      y: Math.floor(grassTile / map.width),
      sameBuddy: false,
    }));
    const angry: EmotionsComponent = { ...neutral, anger: 90, disgust: 90 };
    expect(
      scoreAnimalDestination(map, grassTile, socialPrefs, angry, { ...ctxBase, sameSpecies: crowdPoints }),
    ).toBeLessThan(
      scoreAnimalDestination(map, grassTile, socialPrefs, angry, { ...ctxBase, sameSpecies: [] }),
    );

    // Rest preference gives a bonus on matching tiles.
    const restLover = basePrefs({ favoriteBiome: "grass", favoriteRest: "grass", sociability: 0 });
    const restHater = basePrefs({ favoriteBiome: "grass", favoriteRest: "forest", sociability: 0 });
    expect(
      scoreAnimalDestination(map, grassTile, restLover, neutral, ctxBase),
    ).toBeGreaterThan(scoreAnimalDestination(map, grassTile, restHater, neutral, ctxBase));

    // New biomes (deep forest, wetland, orchard, rock) participate in destination scoring.
    const firstOf = (code: number): number => map.tiles.findIndex((c) => c === code);
    const newBiomeTiles: Array<[string, number]> = [
      ["deep_forest", firstOf(TILE_DEEP_FOREST)],
      ["wetland", firstOf(TILE_WETLAND)],
      ["orchard", firstOf(TILE_ORCHARD)],
      ["rock", firstOf(TILE_ROCK)],
      ["meadow", firstOf(TILE_MEADOW)],
    ];
    for (const [biome, tile] of newBiomeTiles) {
      expect(tile).toBeGreaterThanOrEqual(0);
      const tileCtx = {
        ...ctxBase,
        currentTile: tile,
        homeTile: tile,
        sameSpecies: [],
      };
      const lover = basePrefs({
        favoriteBiome: biome as any,
        favoriteRest: biome as any,
        sociability: 0,
      });
      const nonLover = basePrefs({
        favoriteBiome: "grass",
        favoriteRest: "grass",
        sociability: 0,
      });
      expect(
        scoreAnimalDestination(map, tile, lover, neutral, tileCtx),
        `${biome} favorite scoring`,
      ).toBeGreaterThan(scoreAnimalDestination(map, tile, nonLover, neutral, tileCtx));
    }
  });

  it("weights predator prey choice by favoritePrey and anger", () => {
    const fox = basePrefs({ favoritePrey: "chicken" });
    const candidates = [
      { eid: 1, species: "rabbit" as const, dist: 3 },
      { eid: 2, species: "chicken" as const, dist: 4 },
    ];
    const neutral: EmotionsComponent = { fear: 10, joy: 40, anger: 20, sadness: 10, disgust: 10 };
    expect(selectPreyByPreference(candidates, fox, neutral)!.species).toBe("chicken");
    const rabbitLover = basePrefs({ favoritePrey: "rabbit" });
    expect(selectPreyByPreference(candidates, rabbitLover, neutral)!.species).toBe("rabbit");
    const farChicken = [
      { eid: 1, species: "rabbit" as const, dist: 3 },
      { eid: 2, species: "chicken" as const, dist: 5 },
    ];
    // Neutral favourite factor 0.58: 5 * 0.58 = 2.9 < 3 -> still favorite; 7*0.58 > 3 -> nearest.
    expect(selectPreyByPreference(farChicken, fox, neutral)!.species).toBe("chicken");
    const veryFarChicken = [
      { eid: 1, species: "rabbit" as const, dist: 3 },
      { eid: 2, species: "chicken" as const, dist: 7 },
    ];
    expect(selectPreyByPreference(veryFarChicken, fox, neutral)!.species).toBe("rabbit");
    const angry = { ...neutral, anger: 85 };
    expect(selectPreyByPreference(veryFarChicken, fox, angry)!.species).toBe("chicken");
    expect(selectPreyByPreference([], fox, neutral)).toBeNull();
  });

  it("appraises animal emotions from threats, weather, favorites, buddies, crowding and rest", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const { world } = makeWorld({ residents: 4, wildlife: 100, domestic: 60 });
    const eid = animalOfSpecies(world, "rabbit");
    const info = world.getComponent(eid, AnimalInfo)!;
    const prefs = buildAnimalPreferences(DEFAULT_TOWN_SEED, "rabbit", 7);
    const baseState: AnimalStateComponent = { behavior: "wandering" };
    const makeMotion = () => {
      const m = buildAnimalMotion(10);
      return m;
    };
    const run = (
      overrides: Partial<Parameters<typeof updateAnimalEmotions>[0]> = {},
      ticks = 50,
    ): EmotionsComponent => {
      const motion = makeMotion();
      world.setComponent(eid, AnimalMotion, motion);
      let emo: EmotionsComponent = overrides.emotions
        ? { ...overrides.emotions }
        : { ...neutralEmotions(), fear: 15, joy: 40 };
      const baseParams = {
        world,
        eid,
        seed: DEFAULT_TOWN_SEED,
        info,
        prefs: { ...prefs, favoriteWeather: "clear" as const, sociability: 80, activityCycle: "diurnal" as const },
        state: baseState,
        motion,
        emotions: emo,
        weather: "clear" as const,
        minuteOfDay: 12 * 60,
        phase: "day" as const,
        tick: 100,
        cycleActive: true,
        nearestPredatorDist: null as number | null,
        nearestHumanDist: null as number | null,
        nearestBuddyDist: null as number | null,
        sameSpeciesNearby: 0,
        atFavoriteBiome: false,
        atFavoriteRest: false,
        atCover: false,
        ...overrides,
      };
      for (let i = 0; i < ticks; i += 1) {
        emo = updateAnimalEmotions({ ...baseParams, emotions: emo });
      }
      return emo;
    };

    const calm = run();
    const predatorNear = run({ nearestPredatorDist: 2 });
    expect(predatorNear.fear).toBeGreaterThan(calm.fear + 3);
    const humanNear = run({ nearestHumanDist: 1 });
    expect(humanNear.fear).toBeGreaterThan(calm.fear + 1);
    const stormExposed = run({ weather: "storm", atCover: false });
    expect(stormExposed.fear).toBeGreaterThan(calm.fear + 2);
    expect(stormExposed.disgust).toBeGreaterThan(calm.disgust);
    const stormCovered = run({ weather: "storm", atCover: true });
    expect(stormCovered.disgust).toBeLessThan(stormExposed.disgust);
    const stormExposedLong = run({ weather: "storm", atCover: false }, 120);
    const likedStorm = run(
      { prefs: { ...prefs, favoriteWeather: "storm" }, weather: "storm" },
      120,
    );
    expect(likedStorm.joy).toBeGreaterThan(stormExposedLong.joy);
    expect(likedStorm.fear).toBeLessThan(stormExposedLong.fear);

    const cozy = run({
      atFavoriteBiome: true,
      atFavoriteRest: true,
      nearestBuddyDist: 1,
      state: { behavior: "grazing" },
    });
    expect(cozy.joy).toBeGreaterThan(calm.joy + 2);
    expect(cozy.sadness).toBeLessThan(calm.sadness);

    const lonely = run({ nearestBuddyDist: null });
    expect(lonely.sadness).toBeGreaterThan(cozy.sadness + 1);
    const crowded = run({ sameSpeciesNearby: 9 });
    expect(crowded.anger).toBeGreaterThan(calm.anger + 1);
    expect(crowded.disgust).toBeGreaterThan(calm.disgust + 1);
    const foxEid = animalOfSpecies(world, "fox");
    const foxInfo = world.getComponent(foxEid, AnimalInfo)!;
    const foxPrefs = buildAnimalPreferences(DEFAULT_TOWN_SEED, "fox", 7);
    const foxIdle = run({ info: foxInfo, prefs: foxPrefs, state: { behavior: "wandering" } });
    const hunting = run({ info: foxInfo, prefs: foxPrefs, state: { behavior: "hunting" } });
    expect(hunting.anger).toBeGreaterThan(foxIdle.anger + 1);
    const eating = run({ state: { behavior: "eating" } });
    expect(eating.joy).toBeGreaterThan(calm.joy + 1);
    const resting = run(
      {
        state: { behavior: "resting" },
        emotions: { ...neutralEmotions(), fear: 30, joy: 55, anger: 10, sadness: 20, disgust: 10 },
      },
      150,
    );
    expect(resting.fear).toBeLessThan(30);
    expect(resting.sadness).toBeLessThan(20);
  });

  it("makes a high-fear rabbit flee from a fox at a distance where a calm rabbit stays", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const { server, world } = makeWorld({ residents: 1, wildlife: 10, domestic: 0 });
    // Run one tick so transient motions exist, then isolate one rabbit + fox.
    server.step();
    const rabbit = animalOfSpecies(world, "rabbit");
    const fox = animalOfSpecies(world, "fox");
    const wolf = animalOfSpecies(world, "wolf");
    // Find a quiet grass tile away from homes/forest edges for the encounter.
    const home = map.buildings.find((b) => b.id === "home-01")!;
    let encounterTile = -1;
    let foxTile = -1;
    for (let y = 8; y < 60 && encounterTile < 0; y += 1) {
      for (let x = 8; x < 60; x += 1) {
        const tile = y * map.width + x;
        if (map.tiles[tile] !== TILE_GRASS) continue;
        if (Math.hypot(x - home.door.x, y - home.door.y) < 16) continue;
        if (map.tiles[tile + 5] !== TILE_GRASS) continue;
        // Avoid forest/door/yard cover so the calm rabbit does not retreat.
        let coverNear = false;
        for (let dy = -2; dy <= 2 && !coverNear; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) {
            const c = map.tiles[(y + dy) * map.width + (x + dx)];
            if (c === TILE_FOREST || c === 8) {
              coverNear = true;
              break;
            }
          }
        }
        if (coverNear) continue;
        encounterTile = tile;
        foxTile = tile + 5; // 5 tiles east: inside high-fear radius (~6.4), outside calm radius (~4.2)
        break;
      }
    }
    expect(encounterTile).toBeGreaterThanOrEqual(0);
    const rabbitPos = { x: (encounterTile % map.width) + 0.5, y: Math.floor(encounterTile / map.width) + 0.5 };
    const foxPos = { x: (foxTile % map.width) + 0.5, y: Math.floor(foxTile / map.width) + 0.5 };
    // Park the wolf far away and freeze it; freeze the fox so it does not move.
    const farTile = map.river.x0 - 1 + 2 * map.width; // sand bank far from encounter
    world.setTransform(wolf, {
      x: (farTile % map.width) + 0.5,
      y: Math.floor(farTile / map.width) + 0.5,
      space: "default",
    });
    const freeze = (eid: number, tile: number): void => {
      const m = buildAnimalMotion(tile);
      m.nextDecisionTick = 1_000_000;
      m.nextFleeCheckTick = 1_000_000;
      m.nextHuntCheckTick = 1_000_000;
      m.huntReadyTick = 1_000_000;
      m.fleeUntilTick = 0;
      world.setComponent(eid, AnimalMotion, m);
    };
    freeze(wolf, farTile);
    world.setTransform(fox, { ...foxPos, space: "default" });
    freeze(fox, foxTile);
    const setRabbit = (fear: number): void => {
      world.setTransform(rabbit, { ...rabbitPos, space: "default" });
      const m = buildAnimalMotion(encounterTile);
      m.nextFleeCheckTick = 0;
      world.setComponent(rabbit, AnimalMotion, m);
      world.setComponent(rabbit, Emotions, { ...neutralEmotions(), fear, joy: 40 });
      world.setComponent(rabbit, AnimalState, { behavior: "wandering" });
    };

    setRabbit(5);
    server.step();
    // Calm rabbit at 5 tiles is outside its effective flee radius and has no cover nearby.
    expect((world.getComponent(rabbit, AnimalState) as AnimalStateComponent).behavior).not.toBe(
      "fleeing",
    );

    setRabbit(95);
    server.step();
    const state = world.getComponent(rabbit, AnimalState) as AnimalStateComponent;
    expect(state.behavior).toBe("fleeing");
  });

  it("resolves dominant emotions and keeps all animal species' preference checks valid in a live world", () => {
    const { server, world } = makeWorld({ residents: 12, wildlife: 100, domestic: 60 });
    server.step();
    for (const eid of world.query(AnimalInfo) as number[]) {
      const info = world.getComponent(eid, AnimalInfo)!;
      const prefs = world.getComponent(eid, AnimalPreferences)!;
      const emo = world.getComponent(eid, Emotions)!;
      expect(prefs).toBeDefined();
      expect(emo).toBeDefined();
      for (const key of EMOTION_KEYS) {
        expect(Number.isInteger(emo[key])).toBe(true);
        expect(emo[key]).toBeGreaterThanOrEqual(0);
        expect(emo[key]).toBeLessThanOrEqual(100);
      }
      expect(emo).toEqual(world.getComponent(eid, Emotions));
      expect(dominantEmotion(emo)).toBe(
        EMOTION_KEYS.reduce((best, key) => (emo[key] > emo[best] ? key : best), EMOTION_KEYS[0]!),
      );
      expect(SPECIES_PREFERENCE_BIOMES[info.species]).toContain(prefs.favoriteBiome);
      expect(ensureAnimalMotion(world, eid, info, generateTownMap(DEFAULT_TOWN_SEED)).homeTile).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("preferences & emotions persistence, replication and AI observation", () => {
  it("replicates, persists and restores ResidentPreferences/AnimalPreferences/Emotions", () => {
    const { game, server, world } = makeWorld({ residents: 12, wildlife: 20, domestic: 12 });
    const sent: any[] = [];
    const conn = {
      id: "pref-conn",
      send: (raw: string) => sent.push(JSON.parse(raw)),
      close: () => {},
    };
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "pref-observer" }),
    );
    server.step();
    const joinState = sent.find((m) => m.type === "state" && m.full === true);
    expect(joinState).toBeDefined();
    const view = Object.values(joinState.upsert as Record<string, any>);
    const residentViews = view.filter((e) => e.kind === "resident");
    expect(residentViews.length).toBe(12);
    for (const r of residentViews) {
      expect(r.components.ResidentPreferences).toBeDefined();
      expect(typeof r.components.ResidentPreferences.favoriteSocialPlace).toBe("string");
      expect(Array.isArray(r.components.ResidentPreferences.friends)).toBe(true);
      expect(r.components.Emotions).toBeDefined();
      for (const key of EMOTION_KEYS) expect(typeof r.components.Emotions[key]).toBe("number");
    }
    const animalViews = view.filter((e) => e.components.AnimalInfo !== undefined);
    expect(animalViews.length).toBe(32);
    for (const a of animalViews) {
      expect(a.components.AnimalPreferences).toBeDefined();
      expect(a.components.Emotions).toBeDefined();
      expect(typeof a.components.AnimalPreferences.favoriteBiome).toBe("string");
    }
    // Content event exposes preference legends, resident preferences and emotion keys.
    const content = sent
      .flatMap((m) => (m.type === "state" ? (m.events ?? []) : []))
      .find((e: any) => e.name === "content")?.payload;
    expect(content).toBeDefined();
    expect(content.emotionKeys).toEqual([...EMOTION_KEYS]);
    expect(content.residentTraits).toEqual([...RESIDENT_TRAITS]);
    expect(content.animalPreferenceBiomes.length).toBeGreaterThan(5);
    expect(content.animalPreferenceBiomes).toEqual(
      expect.arrayContaining(["deep_forest", "meadow", "wetland", "rock", "orchard"]),
    );
    expect(content.biomeLabels["11"]).toEqual({
      name: "deep_forest",
      label: "Deep Forest",
      zh: "深林",
    });
    expect(content.biomeLabels["13"].zh).toBe("湿地");
    expect(content.residents[0].favoriteSocialPlace).toBeTruthy();
    expect(content.residents[0].favoriteMealVenue).toBeTruthy();
    expect(content.residents[0].trait).toBeTruthy();
    expect(Array.isArray(content.residents[0].friends)).toBe(true);
    expect(content.animalSpecies.find((s: any) => s.id === "fox").prey).toEqual(["rabbit", "chicken"]);

    // Advance a bit so emotions change, then snapshot.
    for (let i = 0; i < 120; i += 1) server.step();
    const residentEids = world.query(ResidentInfo) as number[];
    const animalEids = world.query(AnimalInfo) as number[];
    const beforeResident = residentEids.map((eid) => ({
      info: world.getComponent(eid, ResidentInfo),
      prefs: world.getComponent(eid, ResidentPreferences),
      emotions: world.getComponent(eid, Emotions),
    }));
    const beforeAnimal = animalEids.map((eid) => ({
      info: world.getComponent(eid, AnimalInfo),
      prefs: world.getComponent(eid, AnimalPreferences),
      emotions: world.getComponent(eid, Emotions),
    }));
    const snapshot = serializeWorld(world, { worldId: "pref-snap", gameId: "town" });
    const componentNames = new Set<string>();
    for (const entity of snapshot.entities) {
      for (const name of Object.keys(entity.components ?? {})) componentNames.add(name);
    }
    expect(componentNames.has("ResidentPreferences")).toBe(true);
    expect(componentNames.has("AnimalPreferences")).toBe(true);
    expect(componentNames.has("Emotions")).toBe(true);
    expect(componentNames.has("ResidentMotion")).toBe(false);
    expect(componentNames.has("AnimalMotion")).toBe(false);

    const restored = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 12,
        wildlifeCount: 20,
        domesticCount: 12,
      }),
      worldId: "pref-snap",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const rworld = restored.world;
    const rResidents = rworld.query(ResidentInfo) as number[];
    const rAnimals = rworld.query(AnimalInfo) as number[];
    expect(rResidents).toHaveLength(beforeResident.length);
    expect(rAnimals).toHaveLength(beforeAnimal.length);
    for (let i = 0; i < rResidents.length; i += 1) {
      const eid = rResidents[i]!;
      expect(rworld.getComponent(eid, ResidentPreferences)).toEqual(beforeResident[i]!.prefs);
      expect(rworld.getComponent(eid, Emotions)).toEqual(beforeResident[i]!.emotions);
    }
    for (let i = 0; i < rAnimals.length; i += 1) {
      const eid = rAnimals[i]!;
      expect(rworld.getComponent(eid, AnimalPreferences)).toEqual(beforeAnimal[i]!.prefs);
      expect(rworld.getComponent(eid, Emotions)).toEqual(beforeAnimal[i]!.emotions);
    }
    // Continued simulation after restore keeps emotions dynamic and bounded.
    const beforeEmotions = rResidents.map((eid) => ({ ...rworld.getComponent(eid, Emotions)! }));
    for (let i = 0; i < 60; i += 1) restored.step();
    let changed = 0;
    for (let i = 0; i < rResidents.length; i += 1) {
      const emo = rworld.getComponent(rResidents[i]!, Emotions)!;
      for (const key of EMOTION_KEYS) {
        expect(emo[key]).toBeGreaterThanOrEqual(0);
        expect(emo[key]).toBeLessThanOrEqual(100);
      }
      if (EMOTION_KEYS.some((key) => emo[key] !== beforeEmotions[i]![key])) changed += 1;
    }
    expect(changed).toBeGreaterThan(0);
    expect(rworld.query(ResidentInfo)).toHaveLength(12);
  });

  it("includes preferences and emotions in the AI observation and prompt", () => {
    const { world } = makeWorld({ residents: 12 });
    const eid = residentByIndex(world, 0);
    const obs = buildObservation(world, eid)!;
    expect(obs).not.toBeNull();
    const prefs = world.getComponent(eid, ResidentPreferences)!;
    const emo = world.getComponent(eid, Emotions)!;
    expect(obs.preferences).toEqual({
      favoriteSocialPlace: prefs.favoriteSocialPlace,
      favoriteLeisurePlace: prefs.favoriteLeisurePlace,
      favoriteMealVenue: prefs.favoriteMealVenue,
      favoriteWeather: prefs.favoriteWeather,
      trait: prefs.trait,
      friends: [...prefs.friends],
      emotionalSensitivity: prefs.emotionalSensitivity,
    });
    expect(obs.emotions).toEqual({
      fear: emo.fear,
      joy: emo.joy,
      anger: emo.anger,
      sadness: emo.sadness,
      disgust: emo.disgust,
      dominant: dominantEmotion(emo),
    });
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("preferences");
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("emotions");
    expect(TOWN_AI_SYSTEM_PROMPT.toLowerCase()).toContain("fearful");
    expect(TOWN_AI_SYSTEM_PROMPT.toLowerCase()).toContain("angry");
    expect(TOWN_AI_SYSTEM_PROMPT.toLowerCase()).toContain("sad");
    expect(TOWN_AI_SYSTEM_PROMPT.toLowerCase()).toContain("joyful");
    expect(TOWN_AI_SYSTEM_PROMPT.toLowerCase()).toContain("disgusted");
  });
});
