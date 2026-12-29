/**
 * Ordered simulation systems for the town game:
 *
 * 1. `clockSystem`      — TownClock / TownWeather / day / phase / weather events
 * 2. `residentSystem`   — needs, behavior tree or AI directive, movement, social
 * 3. `animalSystem`     — wildlife/domestic behavior, hunting/fleeing, restock
 * 4. `visitorSystem`    — participant visitor movement with collision
 *
 * Tick-based determinism: all rates/steps are per logical tick, independent of
 * wall-clock time and `dtMs` (day = 2400 ticks at any tickRate).
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  AnimalInfo,
  AnimalPreferences,
  AnimalState,
  Emotions,
  ResidentDirective,
  ResidentInfo,
  ResidentNeeds,
  ResidentPreferences,
  ResidentState,
  TownClock,
  TownStats,
  TownWeather,
  VisitorIntent,
  type AnimalInfoComponent,
  type AnimalMotionComponent,
  type AnimalPreferencesComponent,
  type AnimalStateComponent,
  type EmotionsComponent,
  type ResidentInfoComponent,
  type ResidentMotionComponent,
  type ResidentNeedsComponent,
  type ResidentPreferencesComponent,
  type ResidentStateComponent,
  type TownRuntimeComponent,
} from "./components.js";
import {
  AGE_SPEED_FACTOR,
  ANIMAL_HIGH_ANGER_THRESHOLD,
  ANIMAL_HIGH_DISGUST_THRESHOLD,
  ANIMAL_HIGH_FEAR_THRESHOLD,
  ANIMAL_HIGH_JOY_THRESHOLD,
  ANIMAL_HIGH_SADNESS_THRESHOLD,
  COLOCATED_SOCIAL_BONUS,
  DOMESTIC_SPECIES,
  FLEE_CHECK_INTERVAL,
  FLEE_DURATION_TICKS,
  HUNT_CHECK_INTERVAL,
  HUNT_EAT_TICKS,
  MAX_TOWN_EVENTS_PER_TICK,
  NEED_RATES,
  RESIDENT_JOY_BOOST_THRESHOLD,
  RESIDENT_STEP,
  RESTING_ENERGY_BONUS,
  RESTOCK_MAX_DOMESTIC_PER_DAY,
  RESTOCK_MAX_WILD_PER_DAY,
  SLEEP_RATES,
  SOCIALIZING_SOCIAL_BONUS,
  SOCIAL_COMPANY_BONUS,
  SOCIAL_COMPANY_RADIUS,
  SOCIAL_ENCOUNTER_BOOST,
  SOCIAL_EVENT_COOLDOWN_TICKS,
  SPECIES_DEFS,
  VISITOR_RADIUS,
  VISITOR_STEP,
  WILDLIFE_SPECIES,
  clockForTick,
  initialAnimalBehavior,
  isBadWeather,
  isSocialVenuePlace,
  weatherForTick,
  type AnimalBehavior,
  type AnimalSpecies,
  type WeatherKind,
} from "./content.js";
import {
  advanceAlongPath,
  canStandAt,
  clearDestination,
  emitTownEvent,
  ensureAiStats,
  ensureAnimalMotion,
  ensureResidentMotion,
  ensureRuntime,
  getSimPlace,
  getWorldEntity,
  isAtDestination,
  patchResidentNeeds,
  patchResidentState,
  setAnimalBehavior,
  setPathDestination,
  spawnAnimal,
  tileOfPosition,
  updateTownStats,
  type AnimalPlan,
  type TownSim,
} from "./helpers.js";
import {
  advanceResident,
  buildRoutine,
  runAiDirective,
  runResidentBehavior,
  type ResidentBrainContext,
} from "./brains.js";
import {
  TILE_PASTURE,
  TOWN_SPACE,
  isWalkableTile,
  nearestWalkableTileIndex,
  placeTargetTile,
  type TownMap,
} from "./map.js";
import { clamp, hash32, roundTo3 } from "./random.js";
import {
  animalCoverScore,
  animalRestChance,
  buildAnimalPreferences,
  buildResidentPreferences,
  isActiveForCycle,
  scoreAnimalDestination,
  selectPreyByPreference,
  tileMatchesAnimalBiome,
  tileMatchesAnimalRest,
  type PreyCandidate,
} from "./preferences.js";
import {
  initialAnimalEmotions,
  initialResidentEmotions,
  nudgeEmotions,
  updateAnimalEmotions,
  updateResidentEmotions,
} from "./emotions.js";

// ---------------------------------------------------------------------------
// 1. Clock / weather
// ---------------------------------------------------------------------------

export function createClockSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const runtime = ensureRuntime(world);
    runtime.eventBudget = MAX_TOWN_EVENTS_PER_TICK;
    ensureAiStats(world);

    const clock = clockForTick(ctx.tick);
    const prevClock = world.getComponent(worldEid, TownClock);
    if (
      prevClock === undefined ||
      prevClock.day !== clock.day ||
      prevClock.minuteOfDay !== clock.minuteOfDay ||
      prevClock.phase !== clock.phase ||
      prevClock.weekday !== clock.weekday
    ) {
      world.setComponent(worldEid, TownClock, clock);
      if (prevClock !== undefined && prevClock.day !== clock.day) {
        ctx.emitAll("town-day", { day: clock.day, weekday: clock.weekday });
      }
      if (prevClock !== undefined && prevClock.phase !== clock.phase) {
        ctx.emitAll("town-phase", {
          phase: clock.phase,
          day: clock.day,
          minuteOfDay: clock.minuteOfDay,
        });
      }
    }

    const weatherKind = weatherForTick(ctx.tick, sim.seed);
    const prevWeather = world.getComponent(worldEid, TownWeather);
    if (prevWeather === undefined || prevWeather.kind !== weatherKind) {
      world.setComponent(worldEid, TownWeather, { kind: weatherKind });
      if (prevWeather !== undefined) {
        ctx.emitAll("town-weather", {
          kind: weatherKind,
          day: clock.day,
          minuteOfDay: clock.minuteOfDay,
        });
      }
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Residents
// ---------------------------------------------------------------------------

function accumulateNeed(current: number, acc: number, delta: number): [number, number] {
  if ((delta > 0 && current >= 100) || (delta < 0 && current <= 0)) return [current, 0];
  let nextAcc = acc + delta;
  const whole = Math.trunc(nextAcc);
  if (whole === 0) return [current, nextAcc];
  const next = clamp(current + whole, 0, 100);
  nextAcc -= whole;
  if (next <= 0 || next >= 100) nextAcc = 0;
  return [next, nextAcc];
}

function updateNeeds(
  world: World,
  eid: EntityId,
  motion: ResidentMotionComponent,
  needs: ResidentNeedsComponent,
  activity: string,
  placeId: string | null,
  indoor: boolean,
  hasCompanions: boolean,
  friendPresent: boolean,
  emotions: EmotionsComponent,
): ResidentNeedsComponent {
  const sleeping = activity === "sleeping";
  const hungerRate = sleeping ? SLEEP_RATES.hunger : NEED_RATES.hunger;
  const thirstRate = sleeping ? SLEEP_RATES.thirst : NEED_RATES.thirst;
  let energyRate = sleeping ? SLEEP_RATES.energy : NEED_RATES.energy;
  const socialRate = sleeping ? SLEEP_RATES.social : NEED_RATES.social;
  const hygieneRate = sleeping ? SLEEP_RATES.hygiene : NEED_RATES.hygiene;
  if (!sleeping && activity === "resting") energyRate += RESTING_ENERGY_BONUS;
  if (!sleeping && emotions.joy >= RESIDENT_JOY_BOOST_THRESHOLD) energyRate += 0.008;
  if (!sleeping && emotions.sadness >= 60) energyRate -= 0.006;
  // Active socializing (or sheltering at an indoor social venue) restores
  // social need, with an extra company bonus when other awake residents share
  // the place. Awake indoor co-location with family/neighbors slows decay.
  const socializingLike =
    activity === "socializing" ||
    (activity === "sheltering" && isSocialVenuePlace(placeId));
  let socialDelta = socialRate;
  if (!sleeping) {
    if (socializingLike) {
      socialDelta += SOCIALIZING_SOCIAL_BONUS + (hasCompanions ? SOCIAL_COMPANY_BONUS : 0);
      if (friendPresent) socialDelta += 0.03;
      if (emotions.joy >= RESIDENT_JOY_BOOST_THRESHOLD) socialDelta += 0.015;
    } else if (
      indoor &&
      hasCompanions &&
      activity !== "working" &&
      activity !== "studying"
    ) {
      // Family meals, evening at home, errands with neighbors: gentle contact
      // that slows social decay (workplaces/school do not count here).
      socialDelta += COLOCATED_SOCIAL_BONUS;
    }
  }

  const [hunger, accHunger] = accumulateNeed(needs.hunger, motion.accHunger, hungerRate);
  const [thirst, accThirst] = accumulateNeed(needs.thirst, motion.accThirst, thirstRate);
  const [energy, accEnergy] = accumulateNeed(needs.energy, motion.accEnergy, energyRate);
  const [social, accSocial] = accumulateNeed(needs.social, motion.accSocial, socialDelta);
  const [hygiene, accHygiene] = accumulateNeed(needs.hygiene, motion.accHygiene, hygieneRate);
  motion.accHunger = accHunger;
  motion.accThirst = accThirst;
  motion.accEnergy = accEnergy;
  motion.accSocial = accSocial;
  motion.accHygiene = accHygiene;
  return patchResidentNeeds(world, eid, needs, { hunger, thirst, energy, social, hygiene });
}

function isSocializingLike(state: ResidentStateComponent): boolean {
  return (
    state.activity === "socializing" ||
    (state.activity === "sheltering" && isSocialVenuePlace(state.placeId))
  );
}

function boostResidentSocial(world: World, eid: EntityId, amount: number): void {
  const needs = world.getComponent(eid, ResidentNeeds);
  if (needs === undefined) return;
  patchResidentNeeds(world, eid, needs, { social: needs.social + amount });
}

function socializeEvent(
  ctx: GameContext,
  sim: TownSim,
  world: World,
  runtime: TownRuntimeComponent,
  eid: EntityId,
  info: ResidentInfoComponent,
  state: ResidentStateComponent,
  motion: ResidentMotionComponent,
): void {
  if (!isSocializingLike(state)) return;
  if (ctx.tick - motion.lastSocialEventTick < SOCIAL_EVENT_COOLDOWN_TICKS) return;
  const transform = world.getTransform(eid);
  if (!transform) return;
  const nearby = world.queryRadius(
    transform.space,
    transform.x,
    transform.y,
    SOCIAL_COMPANY_RADIUS,
  );
  let other: ResidentInfoComponent | null = null;
  let otherEid: EntityId | null = null;
  for (const candidateEid of nearby) {
    if (candidateEid === eid) continue;
    const otherInfo = world.getComponent(candidateEid, ResidentInfo);
    if (otherInfo === undefined) continue;
    other = otherInfo;
    otherEid = candidateEid;
    break;
  }
  if (other === null || otherEid === null) return;
  const place = getSimPlace(sim, state.placeId);
  const placeName = place?.name ?? "town";
  const myPrefs = world.getComponent(eid, ResidentPreferences);
  const otherPrefs = world.getComponent(otherEid, ResidentPreferences);
  const iKnowThem = myPrefs !== undefined && myPrefs.friends.includes(other.id);
  const theyKnowMe = otherPrefs !== undefined && otherPrefs.friends.includes(info.id);
  const emitted = emitTownEvent(
    ctx,
    runtime,
    "social",
    25,
    `${info.name} and ${other.name} chatted at ${placeName}.`,
    {
      residentId: info.id,
      residentName: info.name,
      otherResidentId: other.id,
      otherResidentName: other.name,
      placeId: state.placeId,
      friends: iKnowThem || theyKnowMe,
    },
  );
  if (!emitted) return;
  motion.lastSocialEventTick = ctx.tick;
  // Encounters restore social need for both participants immediately; friends
  // give an extra social boost and a small joy lift.
  boostResidentSocial(world, eid, SOCIAL_ENCOUNTER_BOOST + (iKnowThem ? 3 : 0));
  boostResidentSocial(world, otherEid, SOCIAL_ENCOUNTER_BOOST + (theyKnowMe ? 3 : 0));
  const myEmotions = world.getComponent(eid, Emotions);
  if (myEmotions) nudgeEmotions(world, eid, myEmotions, { joy: iKnowThem ? 4 : 2 });
  const otherEmotions = world.getComponent(otherEid, Emotions);
  if (otherEmotions) nudgeEmotions(world, otherEid, otherEmotions, { joy: theyKnowMe ? 4 : 2 });
  const worldEid = getWorldEntity(world);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats) updateTownStats(world, { socialEncounters: stats.socialEncounters + 1 });
}

export function createResidentSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const runtime = ensureRuntime(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const weatherKind = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";

    // Awake residents sharing a place (home/tavern/library/plaza/etc.):
    // occupancy drives co-location/company bonuses; residentById lets the
    // behavior tree locate friends' current places.
    const residentEids = world.query(ResidentInfo);
    const rosterRefs: Array<{ id: string; household: number }> = [];
    const residentById = new Map<string, EntityId>();
    const placeOccupants = new Map<string, string[]>();
    for (let index = 0; index < residentEids.length; index += 1) {
      const reid = residentEids[index]!;
      const rinfo = world.getComponent(reid, ResidentInfo);
      if (rinfo === undefined) continue;
      rosterRefs.push({ id: rinfo.id, household: rinfo.household });
      residentById.set(rinfo.id, reid);
      const s = world.getComponent(reid, ResidentState);
      if (s === undefined || s.placeId === null) continue;
      if (s.activity === "commuting" || s.activity === "sleeping") continue;
      let list = placeOccupants.get(s.placeId);
      if (list === undefined) {
        list = [];
        placeOccupants.set(s.placeId, list);
      }
      list.push(rinfo.id);
    }

    for (let index = 0; index < residentEids.length; index += 1) {
      const eid = residentEids[index]!;
      const info = world.getComponent(eid, ResidentInfo);
      const stateBase = world.getComponent(eid, ResidentState);
      const needsBase = world.getComponent(eid, ResidentNeeds);
      const transform = world.getTransform(eid);
      if (!info || !stateBase || !needsBase || !transform) continue;
      let prefs = world.getComponent(eid, ResidentPreferences);
      if (prefs === undefined) {
        prefs = buildResidentPreferences(sim.seed, index, info, rosterRefs);
        world.setComponent(eid, ResidentPreferences, prefs);
      }
      let emotions = world.getComponent(eid, Emotions);
      if (emotions === undefined) {
        emotions = initialResidentEmotions(sim.seed, info, prefs);
        world.setComponent(eid, Emotions, emotions);
      }
      const motion = ensureResidentMotion(world, eid, info, sim.seed);

      let state = stateBase;
      let directive = world.getComponent(eid, ResidentDirective) ?? null;
      if (directive !== null && directive.untilTick <= ctx.tick) {
        world.removeComponent(eid, ResidentDirective);
        directive = null;
        motion.busyUntilTick = 0;
        motion.busyAction = null;
        motion.destKey = null;
        state = patchResidentState(world, eid, state, { brain: "bt" });
      }

      // Needs and emotions evolve every tick based on the state held at start.
      const selfCounted =
        state.placeId !== null &&
        state.activity !== "commuting" &&
        state.activity !== "sleeping";
      const occupants =
        state.placeId === null ? undefined : placeOccupants.get(state.placeId);
      const companions =
        occupants === undefined ? 0 : occupants.length - (selfCounted ? 1 : 0);
      const friendPresent =
        occupants !== undefined &&
        occupants.some((id) => id !== info.id && prefs.friends.includes(id));
      let needs = updateNeeds(
        world,
        eid,
        motion,
        needsBase,
        state.activity,
        state.placeId,
        state.indoor,
        companions >= 1,
        friendPresent,
        emotions,
      );
      const favoriteSocial =
        prefs.favoriteSocialPlace === "home" ? info.homeId : prefs.favoriteSocialPlace;
      const favoriteLeisure =
        prefs.favoriteLeisurePlace === "home" ? info.homeId : prefs.favoriteLeisurePlace;
      const atFavoritePlace =
        state.placeId !== null &&
        (state.placeId === favoriteSocial || state.placeId === favoriteLeisure);
      const socializingLikeForEmotion =
        state.activity === "socializing" ||
        (state.activity === "sheltering" && isSocialVenuePlace(state.placeId));
      let nearPredator = false;
      if ((ctx.tick + eid) % 20 === 0 && !state.indoor) {
        const nearbyIds = world.queryRadius(transform.space, transform.x, transform.y, 6);
        for (const otherEid of nearbyIds) {
          if (otherEid === eid) continue;
          const animalInfo = world.getComponent(otherEid, AnimalInfo);
          if (
            animalInfo !== undefined &&
            animalInfo.wild &&
            (animalInfo.species === "fox" || animalInfo.species === "wolf")
          ) {
            nearPredator = true;
            break;
          }
        }
      }
      emotions = updateResidentEmotions({
        world,
        eid,
        seed: sim.seed,
        info,
        prefs,
        state,
        needs,
        motion,
        emotions,
        weather: weatherKind,
        phase: clock.phase,
        companions,
        friendPresent,
        nearPredator,
        atFavoritePlace,
        socializingLike: socializingLikeForEmotion,
      });

      if (motion.busyUntilTick > ctx.tick && motion.busyAction !== null) {
        if (directive !== null && state.brain !== "ai") {
          state = patchResidentState(world, eid, state, { brain: "ai" });
        }
        continue;
      }
      if (motion.busyAction !== null) {
        motion.busyUntilTick = 0;
        motion.busyAction = null;
      }
      if (directive === null && state.brain !== "bt") {
        state = patchResidentState(world, eid, state, { brain: "bt" });
      }

      const routine = buildRoutine(info, motion, clock.day);
      const bctx: ResidentBrainContext = {
        tick: ctx.tick,
        world,
        sim,
        gameCtx: ctx,
        runtime,
        eid,
        info,
        state,
        needs,
        preferences: prefs,
        emotions,
        motion,
        directive,
        residentById,
        day: clock.day,
        minute: clock.minuteOfDay,
        phase: clock.phase,
        weather: weatherKind,
        routine,
      };

      if (directive !== null) {
        runAiDirective(bctx);
      } else {
        runResidentBehavior(bctx);
      }
      state = bctx.state;
      needs = bctx.needs;
      emotions = bctx.emotions;
      if (directive !== null && state.brain !== "ai") {
        state = patchResidentState(world, eid, state, { brain: "ai" });
      }

      const step = RESIDENT_STEP * AGE_SPEED_FACTOR[info.ageGroup];
      advanceResident(bctx, step);

      socializeEvent(ctx, sim, world, runtime, eid, info, state, motion);
      void needs;
    }
  };
}

// ---------------------------------------------------------------------------
// 3. Animals
// ---------------------------------------------------------------------------

const ALL_SPECIES: readonly AnimalSpecies[] = [...WILDLIFE_SPECIES, ...DOMESTIC_SPECIES];

function pickRandomFrom<T>(
  items: readonly T[],
  seed: number,
  a: number,
  b: number,
  c: number,
  d: number,
): T | undefined {
  if (items.length === 0) return undefined;
  const idx = hash32(seed, a, b, c, d) % items.length;
  return items[idx];
}

/** Pick a walkable tile within `radius` of `centerTile` that has tile code `code`. */
function pickNearbyTileOfCode(
  map: TownMap,
  centerTile: number,
  radius: number,
  code: number,
  seed: number,
  a: number,
  b: number,
): number | null {
  const cx = centerTile % map.width;
  const cy = Math.floor(centerTile / map.width);
  const span = radius * 2 + 1;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const h = hash32(seed, a, b, attempt, 0x9a7);
    const dx = (h % span) - radius;
    const dy = (Math.floor(h / 97) % span) - radius;
    const tx = cx + dx;
    const ty = cy + dy;
    if (isWalkableTile(map, tx, ty) && map.tiles[ty * map.width + tx] === code) {
      return ty * map.width + tx;
    }
  }
  return null;
}

function pickNearbyWalkable(
  map: TownMap,
  centerTile: number,
  radius: number,
  seed: number,
  a: number,
  b: number,
): number {
  const cx = centerTile % map.width;
  const cy = Math.floor(centerTile / map.width);
  const span = radius * 2 + 1;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const h = hash32(seed, a, b, attempt);
    const dx = (h % span) - radius;
    const dy = (Math.floor(h / 97) % span) - radius;
    const tx = cx + dx;
    const ty = cy + dy;
    if (isWalkableTile(map, tx, ty)) return ty * map.width + tx;
  }
  return centerTile;
}

function restockSpeciesTile(
  sim: TownSim,
  species: AnimalSpecies,
  day: number,
  k: number,
  prefs: AnimalPreferencesComponent,
): number {
  const map = sim.map;
  const fallback = map.spawn.y * map.width + map.spawn.x;
  const pickFromPool = (pool: readonly number[], salt: number): number => {
    if (pool.length === 0) return fallback;
    let first: number | null = null;
    let restMatch: number | null = null;
    for (let attempt = 0; attempt < 48; attempt += 1) {
      const tile = pool[hash32(sim.seed, day, k, salt, attempt) % pool.length]!;
      if (first === null) first = tile;
      if (tileMatchesAnimalBiome(map, tile, prefs.favoriteBiome)) return tile;
      if (restMatch === null && tileMatchesAnimalRest(map, tile, prefs.favoriteRest)) {
        restMatch = tile;
      }
    }
    return restMatch ?? first ?? fallback;
  };
  switch (species) {
    case "deer":
    case "wolf":
      return pickFromPool(
        map.zones.eastWoodsTiles.length > 0 ? map.zones.eastWoodsTiles : map.zones.grassForestTiles,
        1,
      );
    case "fox": {
      const foxTiles = map.zones.foxHabitatTiles;
      return pickFromPool(
        foxTiles.length > 0 ? foxTiles : map.zones.grassForestTiles,
        2,
      );
    }
    case "rabbit":
      return pickFromPool(map.zones.grassForestTiles.concat(map.zones.farmTiles), 3);
    case "bird":
      return pickFromPool(map.zones.grassForestTiles, 3);
    case "cow":
    case "sheep":
    case "horse":
      return pickFromPool(map.zones.pastureTiles, 4);
    case "chicken":
      return pickFromPool(map.zones.yardTiles, 5);
    case "dog":
    case "cat": {
      const homes = map.buildings.filter((b) => b.type === "home");
      const home = pickRandomFrom(homes, sim.seed, day, k, 6, 0);
      return home ? (placeTargetTile(map, home.id) ?? fallback) : fallback;
    }
  }
}

function restockAnimals(
  ctx: GameContext,
  sim: TownSim,
  world: World,
  runtime: TownRuntimeComponent,
  day: number,
): void {
  const counts: Record<string, number> = {};
  for (const eid of world.query(AnimalInfo)) {
    const info = world.getComponent(eid, AnimalInfo);
    if (!info) continue;
    counts[info.species] = (counts[info.species] ?? 0) + 1;
  }
  const residents = world.query(ResidentInfo);
  let spawned = 0;
  let k = 0;
  for (const species of ALL_SPECIES) {
    const def = SPECIES_DEFS[species];
    const base = def.wild
      ? (sim.baseWildlifeCounts[species] ?? 0)
      : (sim.baseDomesticCounts[species] ?? 0);
    if (base <= 0) continue;
    const have = counts[species] ?? 0;
    const deficit = base - have;
    if (deficit <= 0) continue;
    const maxSpawn = def.wild ? RESTOCK_MAX_WILD_PER_DAY : RESTOCK_MAX_DOMESTIC_PER_DAY;
    const n = Math.min(deficit, maxSpawn);
    for (let i = 0; i < n; i += 1) {
      k += 1;
      const variant = hash32(sim.seed, day, k, 0x9a1) >>> 0;
      const preferences = buildAnimalPreferences(sim.seed, species, variant);
      let tile = restockSpeciesTile(sim, species, day, k, preferences);
      let homeId = "meadow";
      let ownerResidentId: string | null = null;
      if (species === "dog") {
        const ownerEid =
          residents.length > 0
            ? residents[hash32(sim.seed, day, k, 7) % residents.length]
            : undefined;
        const ownerInfo =
          ownerEid !== undefined ? world.getComponent(ownerEid, ResidentInfo) : undefined;
        if (ownerInfo) {
          homeId = ownerInfo.homeId;
          ownerResidentId = ownerInfo.id;
          tile = placeTargetTile(sim.map, homeId) ?? tile;
        } else {
          homeId = "plaza";
        }
      } else if (species === "cat") {
        const homes = sim.map.buildings.filter((b) => b.type === "home");
        const home = pickRandomFrom(homes, sim.seed, day, k, 8, 0);
        homeId = home?.id ?? "plaza";
        tile = placeTargetTile(sim.map, homeId) ?? tile;
      } else if (species === "chicken") {
        homeId = "farmyard";
      } else if (species === "cow" || species === "sheep") {
        homeId = "pasture";
      } else if (species === "horse") {
        homeId = "stable";
      }
      const plan: AnimalPlan = {
        info: { species, wild: def.wild, homeId, ownerResidentId },
        preferences,
        species,
        tile,
        behavior: initialAnimalBehavior(species),
      };
      spawnAnimal(world, sim, plan);
      counts[species] = have + i + 1;
      spawned += 1;
    }
  }
  if (spawned > 0) {
    emitTownEvent(
      ctx,
      runtime,
      "restock",
      0,
      `${spawned} animal${spawned === 1 ? "" : "s"} returned to the town wilds and farms.`,
      { count: spawned },
    );
  }
}

function findThreat(
  world: World,
  eid: EntityId,
  transform: { x: number; y: number; space: string },
  radius: number,
  fleesPeople: boolean,
): EntityId | null {
  const nearby = world.queryRadius(transform.space, transform.x, transform.y, radius);
  for (const other of nearby) {
    if (other === eid) continue;
    const animal = world.getComponent(other, AnimalInfo);
    if (animal) {
      if (animal.species === "fox" || animal.species === "wolf") return other;
      continue;
    }
    if (fleesPeople) {
      const kind = world.getKind(other);
      if (kind === "resident" || kind === "visitor") return other;
    }
  }
  return null;
}

function findPrey(
  world: World,
  eid: EntityId,
  transform: { x: number; y: number; space: string },
  prey: readonly AnimalSpecies[],
  radius: number,
  prefs: AnimalPreferencesComponent,
  emotions: EmotionsComponent,
): EntityId | null {
  const nearby = world.queryRadius(transform.space, transform.x, transform.y, radius);
  const candidates: PreyCandidate[] = [];
  for (const other of nearby) {
    if (other === eid) continue;
    const info = world.getComponent(other, AnimalInfo);
    if (!info || !prey.includes(info.species)) continue;
    const otherTransform = world.getTransform(other);
    if (!otherTransform) continue;
    candidates.push({
      eid: other,
      species: info.species,
      dist: Math.hypot(otherTransform.x - transform.x, otherTransform.y - transform.y),
    });
  }
  return selectPreyByPreference(candidates, prefs, emotions)?.eid ?? null;
}

function samplePoolCandidates(
  pool: readonly number[],
  maxCandidates: number,
  seed: number,
  eid: EntityId,
  tick: number,
  salt: number,
): number[] {
  const result: number[] = [];
  if (pool.length === 0) return result;
  for (let attempt = 0; attempt < maxCandidates * 3 && result.length < maxCandidates; attempt += 1) {
    const tile = pool[hash32(seed, eid, tick, salt, attempt) % pool.length]!;
    if (!result.includes(tile)) result.push(tile);
  }
  return result;
}

function collectNearbyCandidates(
  map: TownMap,
  centerTile: number,
  radius: number,
  predicate: (tx: number, ty: number, tile: number) => boolean,
  seed: number,
  eid: EntityId,
  tick: number,
  maxCandidates: number,
  salt: number,
): number[] {
  const result: number[] = [];
  const cx = centerTile % map.width;
  const cy = Math.floor(centerTile / map.width);
  const span = radius * 2 + 1;
  for (let attempt = 0; attempt < maxCandidates * 4 && result.length < maxCandidates; attempt += 1) {
    const h = hash32(seed, eid, tick, salt, attempt);
    const dx = (h % span) - radius;
    const dy = (Math.floor(h / 97) % span) - radius;
    const tx = cx + dx;
    const ty = cy + dy;
    if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) continue;
    const tile = ty * map.width + tx;
    if (!predicate(tx, ty, tile)) continue;
    if (!result.includes(tile)) result.push(tile);
  }
  return result;
}

function candidateTilesForAnimal(
  map: TownMap,
  species: AnimalSpecies,
  eid: EntityId,
  prefs: AnimalPreferencesComponent,
  emotions: EmotionsComponent,
  motion: AnimalMotionComponent,
  currentTile: number,
  tick: number,
  seed: number,
): number[] {
  const exploreBonus = emotions.fear < 25 ? 2 : 0;
  let candidates: number[];
  switch (species) {
    case "deer":
    case "wolf": {
      const pool =
        map.zones.eastWoodsTiles.length > 0 ? map.zones.eastWoodsTiles : map.zones.grassForestTiles;
      candidates = samplePoolCandidates(pool, 12, seed, eid, tick, 0xd1);
      break;
    }
    case "fox": {
      const pool =
        map.zones.foxHabitatTiles.length > 0
          ? map.zones.foxHabitatTiles
          : map.zones.grassForestTiles;
      candidates = samplePoolCandidates(pool, 10, seed, eid, tick, 0xf0);
      const near = collectNearbyCandidates(
        map,
        motion.homeTile,
        6,
        (tx, ty) => isWalkableTile(map, tx, ty),
        seed,
        eid,
        tick,
        4,
        0xf1,
      );
      for (const tile of near) if (!candidates.includes(tile)) candidates.push(tile);
      break;
    }
    case "rabbit": {
      const radius = 5 + exploreBonus;
      candidates = collectNearbyCandidates(
        map,
        motion.homeTile,
        radius,
        (tx, ty) => isWalkableTile(map, tx, ty),
        seed,
        eid,
        tick,
        10,
        0xab,
      );
      break;
    }
    case "bird": {
      const radius = 9 + exploreBonus;
      candidates = collectNearbyCandidates(
        map,
        motion.homeTile,
        radius,
        (tx, ty) => isWalkableTile(map, tx, ty),
        seed,
        eid,
        tick,
        12,
        0xb1,
      );
      break;
    }
    case "dog":
    case "cat": {
      const radius = (species === "dog" ? 5 : 4) + exploreBonus;
      candidates = collectNearbyCandidates(
        map,
        motion.homeTile,
        radius,
        (tx, ty) => isWalkableTile(map, tx, ty),
        seed,
        eid,
        tick,
        10,
        species === "dog" ? 0xd0 : 0xca,
      );
      break;
    }
    case "chicken": {
      candidates = collectNearbyCandidates(
        map,
        motion.homeTile,
        3 + exploreBonus,
        (tx, ty) => isWalkableTile(map, tx, ty),
        seed,
        eid,
        tick,
        8,
        0xc4,
      );
      break;
    }
    case "cow":
    case "sheep":
    case "horse": {
      const radius = species === "horse" ? 5 : 4;
      candidates = collectNearbyCandidates(
        map,
        currentTile,
        radius,
        (_tx, _ty, tile) => map.tiles[tile] === TILE_PASTURE,
        seed,
        eid,
        tick,
        8,
        0x9a,
      );
      break;
    }
  }
  if (!candidates.includes(currentTile)) candidates.push(currentTile);
  return candidates;
}

function selectBestAnimalCandidate(
  map: TownMap,
  candidates: readonly number[],
  prefs: AnimalPreferencesComponent,
  emotions: EmotionsComponent,
  context: {
    currentTile: number;
    homeTile: number;
    weather: WeatherKind;
    cycleActive: boolean;
    sameSpecies: ReadonlyArray<{ x: number; y: number; sameBuddy: boolean }>;
  },
  seed: number,
  eid: EntityId,
  tick: number,
): number {
  let bestTile = candidates[0] ?? context.currentTile;
  let bestScore = -Infinity;
  for (const tile of candidates) {
    const jitter = (hash32(seed, eid, tick, tile, 0x5c0) % 100) / 100;
    const score = scoreAnimalDestination(map, tile, prefs, emotions, {
      ...context,
      jitter,
    });
    if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && tile < bestTile)) {
      bestScore = score;
      bestTile = tile;
    }
  }
  return bestTile;
}

function defaultWanderBehavior(species: AnimalSpecies): AnimalBehavior {
  switch (species) {
    case "deer":
    case "cow":
    case "sheep":
    case "horse":
      return "grazing";
    case "chicken":
      return "pecking";
    case "dog":
      return "patrolling";
    default:
      return "wandering";
  }
}

export function createAnimalSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const runtime = ensureRuntime(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const weatherKind: WeatherKind = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
    const map = sim.map;

    let populationDirty = false;
    // --- Daily restocking (once per in-game day) ---
    if (clock.day > runtime.lastRestockDay) {
      runtime.lastRestockDay = clock.day;
      restockAnimals(ctx, sim, world, runtime, clock.day);
      populationDirty = true;
    }

    const minute = clock.minuteOfDay;
    const phase = clock.phase;
    const huntingTime = minute >= 19 * 60 || minute < 6 * 60;

    // Resident lookup for dog owners and human-fear appraisal.
    const residentById = new Map<string, { eid: EntityId; x: number; y: number }>();
    const humanPositions: Array<{ x: number; y: number }> = [];
    for (const reid of world.query(ResidentInfo)) {
      const info = world.getComponent(reid, ResidentInfo);
      const tr = world.getTransform(reid);
      if (info && tr) {
        residentById.set(info.id, { eid: reid, x: tr.x, y: tr.y });
        humanPositions.push({ x: tr.x, y: tr.y });
      }
    }

    // First pass: ensure preference/emotion components and collect positions.
    interface AnimalEntry {
      eid: EntityId;
      species: AnimalSpecies;
      x: number;
      y: number;
      buddyGroup: string;
    }
    const entries: AnimalEntry[] = [];
    for (const eid of world.query(AnimalInfo)) {
      const info = world.getComponent(eid, AnimalInfo);
      const transform = world.getTransform(eid);
      if (!info || !transform) continue;
      let prefs = world.getComponent(eid, AnimalPreferences);
      if (prefs === undefined) {
        prefs = buildAnimalPreferences(sim.seed, info.species, (eid * 131 + 17) >>> 0);
        world.setComponent(eid, AnimalPreferences, prefs);
      }
      if (world.getComponent(eid, Emotions) === undefined) {
        world.setComponent(eid, Emotions, initialAnimalEmotions(sim.seed, info.species, prefs));
      }
      entries.push({
        eid,
        species: info.species,
        x: transform.x,
        y: transform.y,
        buddyGroup: prefs.buddyGroup,
      });
    }
    const positionsBySpecies = new Map<AnimalSpecies, AnimalEntry[]>();
    const predatorPositions: AnimalEntry[] = [];
    for (const entry of entries) {
      let list = positionsBySpecies.get(entry.species);
      if (list === undefined) {
        list = [];
        positionsBySpecies.set(entry.species, list);
      }
      list.push(entry);
      if (entry.species === "fox" || entry.species === "wolf") predatorPositions.push(entry);
    }

    for (const entry of entries) {
      const eid = entry.eid;
      const info = world.getComponent(eid, AnimalInfo);
      let state = world.getComponent(eid, AnimalState);
      const transform = world.getTransform(eid);
      if (!info || !transform) continue;
      if (!state) {
        state = { behavior: initialAnimalBehavior(info.species) };
        world.setComponent(eid, AnimalState, state);
      }
      const species = info.species;
      const def = SPECIES_DEFS[species];
      const prefs = world.getComponent(eid, AnimalPreferences)!;
      let emotions = world.getComponent(eid, Emotions)!;
      const motion = ensureAnimalMotion(world, eid, info, map);
      const tile = tileOfPosition(map, transform.x, transform.y);

      // --- Per-tick emotion appraisal inputs ---
      const group = positionsBySpecies.get(species) ?? [];
      let nearestBuddySq = Infinity;
      let sameSpeciesNearby = 0;
      const sameSpeciesPoints: Array<{ x: number; y: number; sameBuddy: boolean }> = [];
      const tx = transform.x;
      const ty = transform.y;
      for (const other of group) {
        if (other.eid === eid) continue;
        const dx = other.x - tx;
        const dy = other.y - ty;
        const dSq = dx * dx + dy * dy;
        sameSpeciesPoints.push({ x: other.x, y: other.y, sameBuddy: other.buddyGroup === prefs.buddyGroup });
        if (dSq <= 9) sameSpeciesNearby += 1;
        if (other.buddyGroup === prefs.buddyGroup && dSq < nearestBuddySq) nearestBuddySq = dSq;
      }
      const nearestBuddyDist = nearestBuddySq === Infinity ? null : Math.sqrt(nearestBuddySq);
      let nearestPredatorSq = Infinity;
      for (const predator of predatorPositions) {
        if (predator.eid === eid) continue;
        const dx = predator.x - tx;
        const dy = predator.y - ty;
        const dSq = dx * dx + dy * dy;
        if (dSq < nearestPredatorSq) nearestPredatorSq = dSq;
      }
      const nearestPredatorDist = nearestPredatorSq === Infinity ? null : Math.sqrt(nearestPredatorSq);
      const fleeCapable = def.fleeRadius > 0 || species === "chicken";
      const baseFleeRadius = def.fleeRadius > 0 ? def.fleeRadius : 3;
      let nearestHumanDist: number | null = null;
      if (fleeCapable) {
        let nearestHumanSq = Infinity;
        for (const human of humanPositions) {
          const dx = human.x - tx;
          const dy = human.y - ty;
          const dSq = dx * dx + dy * dy;
          if (dSq < nearestHumanSq) nearestHumanSq = dSq;
        }
        if (nearestHumanSq !== Infinity) nearestHumanDist = Math.sqrt(nearestHumanSq);
      }
      const cycleActive = isActiveForCycle(prefs.activityCycle, minute);
      const atFavoriteBiome = tileMatchesAnimalBiome(map, tile, prefs.favoriteBiome);
      const atFavoriteRest = tileMatchesAnimalRest(map, tile, prefs.favoriteRest);
      const atCover = animalCoverScore(map, tile, prefs) >= 0.6;
      const badWeather = isBadWeather(weatherKind);
      emotions = updateAnimalEmotions({
        world,
        eid,
        seed: sim.seed,
        info,
        prefs,
        state,
        motion,
        emotions,
        weather: weatherKind,
        minuteOfDay: minute,
        phase,
        tick: ctx.tick,
        cycleActive,
        nearestPredatorDist,
        nearestHumanDist,
        nearestBuddyDist,
        sameSpeciesNearby,
        atFavoriteBiome,
        atFavoriteRest,
        atCover,
      });

      // Busy (eating after a hunt) — stand still.
      if (motion.busyUntilTick > ctx.tick) continue;
      if (motion.busyUntilTick !== 0) {
        motion.busyUntilTick = 0;
        motion.nextDecisionTick = 0;
        state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(species));
      }

      // --- Prey flee check (fear widens radius / lengthens and speeds fleeing) ---
      const effectiveFleeRadius = baseFleeRadius * (1 + emotions.fear / 150);
      if (fleeCapable && ctx.tick >= motion.nextFleeCheckTick && motion.targetEid === null) {
        motion.nextFleeCheckTick = ctx.tick + FLEE_CHECK_INTERVAL + (eid % 7);
        if (ctx.tick >= motion.fleeUntilTick) {
          const threat = findThreat(
            world,
            eid,
            transform,
            effectiveFleeRadius,
            def.fleesPeople || species === "chicken",
          );
          if (threat !== null) {
            const threatTransform = world.getTransform(threat);
            if (threatTransform) {
              const awayAngle = Math.atan2(
                transform.y - threatTransform.y,
                transform.x - threatTransform.x,
              );
              const hash = hash32(sim.seed, eid, ctx.tick, 0xf1ee);
              const angle = awayAngle + (((hash % 120) - 60) / 180) * Math.PI;
              const dist = 4 + ((hash >> 8) % 5) * 1.5;
              const tx = Math.floor(transform.x + Math.cos(angle) * dist);
              const ty = Math.floor(transform.y + Math.sin(angle) * dist);
              const dest = nearestWalkableTileIndex(map, tx, ty, 4);
              if (dest >= 0 && setPathDestination(sim, motion, tile, dest, `flee:${ctx.tick}`)) {
                motion.fleeUntilTick =
                  ctx.tick + FLEE_DURATION_TICKS + Math.round(emotions.fear * 0.2);
                motion.nextDecisionTick = motion.fleeUntilTick + 1;
                motion.targetEid = null;
                motion.targetTile = null;
                emotions = nudgeEmotions(world, eid, emotions, { fear: 6 });
                state = setAnimalBehavior(world, eid, state, "fleeing");
              }
            }
          } else if (
            emotions.fear >= ANIMAL_HIGH_FEAR_THRESHOLD &&
            ctx.tick >= motion.fleeUntilTick &&
            !atCover
          ) {
            // High fear without an immediate threat: retreat toward cover.
            const candidates = candidateTilesForAnimal(
              map,
              species,
              eid,
              prefs,
              emotions,
              motion,
              tile,
              ctx.tick,
              sim.seed,
            );
            const best = selectBestAnimalCandidate(
              map,
              candidates,
              prefs,
              emotions,
              {
                currentTile: tile,
                homeTile: motion.homeTile,
                weather: weatherKind,
                cycleActive,
                sameSpecies: sameSpeciesPoints,
              },
              sim.seed,
              eid,
              ctx.tick,
            );
            if (
              best !== tile &&
              animalCoverScore(map, best, prefs) > animalCoverScore(map, tile, prefs) + 0.1 &&
              setPathDestination(sim, motion, tile, best, `flee:${ctx.tick}`)
            ) {
              motion.fleeUntilTick = ctx.tick + 25;
              motion.nextDecisionTick = motion.fleeUntilTick + 1;
              state = setAnimalBehavior(world, eid, state, "fleeing");
            }
          }
        }
      }
      const isFleeing = motion.fleeUntilTick > ctx.tick && state.behavior === "fleeing";
      if (isFleeing) {
        advanceAlongPath(world, eid, motion, def.fleeSpeed * (1 + emotions.fear / 300), map);
        continue;
      }
      if (state.behavior === "fleeing" && ctx.tick >= motion.fleeUntilTick) {
        motion.fleeUntilTick = 0;
        motion.nextDecisionTick = Math.min(motion.nextDecisionTick, ctx.tick);
        state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(species));
      }

      // --- Predator chase / hunting (emotions modulate eagerness, prey choice, cooldown) ---
      if (def.prey.length > 0) {
        if (motion.targetEid !== null) {
          const target = motion.targetEid;
          const targetInfo = world.hasEntity(target)
            ? world.getComponent(target, AnimalInfo)
            : undefined;
          const targetTransform = world.hasEntity(target) ? world.getTransform(target) : undefined;
          let giveUp =
            targetInfo === undefined ||
            targetTransform === undefined ||
            !def.prey.includes(targetInfo.species) ||
            (def.nocturnalHunter && !huntingTime);
          if (!giveUp && targetInfo !== undefined && targetTransform !== undefined) {
            const dist = Math.hypot(targetTransform.x - transform.x, targetTransform.y - transform.y);
            if (dist > 18) giveUp = true;
            if (dist <= 1.15) {
              // Catch: prey is consumed and removed from the world.
              world.destroyEntity(target);
              populationDirty = true;
              motion.targetEid = null;
              motion.targetTile = null;
              motion.lastHuntDay = clock.day;
              const cooldownFactor =
                emotions.anger >= ANIMAL_HIGH_ANGER_THRESHOLD ? 0.6 : 1;
              motion.huntReadyTick = ctx.tick + Math.round(def.huntCooldownTicks * cooldownFactor);
              motion.busyUntilTick = ctx.tick + HUNT_EAT_TICKS;
              clearDestination(motion);
              emotions = nudgeEmotions(world, eid, emotions, { joy: 12, anger: -8, fear: -5 });
              state = setAnimalBehavior(world, eid, state, "eating");
              const stats = world.getComponent(worldEid, TownStats);
              if (stats) updateTownStats(world, { hunts: stats.hunts + 1 });
              emitTownEvent(
                ctx,
                runtime,
                "hunt",
                0,
                `A ${def.label.toLowerCase()} caught a ${SPECIES_DEFS[targetInfo.species].label.toLowerCase()}.`,
                {
                  predator: def.species,
                  prey: targetInfo.species,
                  predatorEntityId: eid,
                  preyEntityId: target,
                },
              );
              continue;
            }
            if (!giveUp) {
              const targetTile = tileOfPosition(map, targetTransform.x, targetTransform.y);
              const moved = targetTile !== motion.targetTile;
              if (moved || ctx.tick >= motion.repathTick) {
                motion.targetTile = targetTile;
                motion.repathTick = ctx.tick + 10;
                if (!setPathDestination(sim, motion, tile, targetTile, `prey:${target}`)) {
                  giveUp = true;
                }
              }
              if (!giveUp) {
                state = setAnimalBehavior(world, eid, state, "hunting");
                const aggression = emotions.anger >= ANIMAL_HIGH_ANGER_THRESHOLD ? 1.1 : 1;
                advanceAlongPath(world, eid, motion, def.speed * 1.15 * aggression, map);
                continue;
              }
            }
          }
          if (giveUp) {
            motion.targetEid = null;
            motion.targetTile = null;
            motion.nextDecisionTick = ctx.tick;
            clearDestination(motion);
            state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(species));
          }
        } else if (
          ctx.tick >= motion.nextHuntCheckTick &&
          ctx.tick >= motion.huntReadyTick &&
          motion.lastHuntDay !== clock.day &&
          (!def.nocturnalHunter || huntingTime)
        ) {
          motion.nextHuntCheckTick = ctx.tick + HUNT_CHECK_INTERVAL + (eid % 19);
          const willingThreshold =
            emotions.anger >= ANIMAL_HIGH_ANGER_THRESHOLD ? 70 : 35;
          const willing = hash32(sim.seed, eid, clock.day, 733) % 100 < willingThreshold;
          if (willing) {
            const prey = findPrey(world, eid, transform, def.prey, def.huntRadius, prefs, emotions);
            if (prey !== null) {
              const preyTransform = world.getTransform(prey);
              if (preyTransform) {
                const preyTile = tileOfPosition(map, preyTransform.x, preyTransform.y);
                if (setPathDestination(sim, motion, tile, preyTile, `prey:${prey}`)) {
                  motion.targetEid = prey;
                  motion.targetTile = preyTile;
                  motion.repathTick = ctx.tick + 10;
                  state = setAnimalBehavior(world, eid, state, "hunting");
                  advanceAlongPath(world, eid, motion, def.speed * 1.15, map);
                  continue;
                }
              }
            }
          }
        }
      }

      // --- Normal decision (preference/emotion-scored destination or rest) ---
      if (ctx.tick >= motion.nextDecisionTick) {
        const span = Math.max(1, def.decisionMax - def.decisionMin + 1);
        let interval = def.decisionMin + (hash32(sim.seed, eid, ctx.tick, 404) % span);
        if (emotions.joy >= ANIMAL_HIGH_JOY_THRESHOLD) {
          interval = Math.round(interval * 1.25);
        }
        if (emotions.fear >= ANIMAL_HIGH_FEAR_THRESHOLD) {
          interval = Math.round(interval * 0.75);
        }
        motion.nextDecisionTick = ctx.tick + Math.max(12, interval);
        const roll = hash32(sim.seed, eid, ctx.tick, 405) % 100;
        let dest: number | null = null;
        let behavior: AnimalBehavior = state.behavior;
        let clear = false;
        let handled = false;

        if (species === "dog") {
          const owner =
            info.ownerResidentId !== null ? residentById.get(info.ownerResidentId) : undefined;
          const night = !cycleActive;
          if (owner && !night) {
            const dist = Math.hypot(owner.x - transform.x, owner.y - transform.y);
            if (dist > 2.2) {
              dest = tileOfPosition(map, owner.x, owner.y);
              behavior = "following";
              handled = true;
            }
          }
        }

        if (!handled) {
          const restChance = animalRestChance(
            species,
            prefs,
            emotions,
            cycleActive,
            weatherKind,
          );
          const wantsCover =
            badWeather && !isBadWeather(prefs.favoriteWeather) && !atCover;
          const restBehavior: AnimalBehavior =
            !cycleActive && (species === "cat" || species === "bird" || species === "dog")
              ? "sleeping"
              : "resting";
          if (roll < restChance) {
            if (wantsCover) {
              const candidates = candidateTilesForAnimal(
                map,
                species,
                eid,
                prefs,
                emotions,
                motion,
                tile,
                ctx.tick,
                sim.seed,
              );
              const best = selectBestAnimalCandidate(
                map,
                candidates,
                prefs,
                emotions,
                {
                  currentTile: tile,
                  homeTile: motion.homeTile,
                  weather: weatherKind,
                  cycleActive,
                  sameSpecies: sameSpeciesPoints,
                },
                sim.seed,
                eid,
                ctx.tick,
              );
              if (best !== tile && animalCoverScore(map, best, prefs) > animalCoverScore(map, tile, prefs)) {
                dest = best;
                behavior = restBehavior;
              } else {
                clear = true;
                behavior = restBehavior;
              }
            } else {
              clear = true;
              behavior = restBehavior;
            }
          } else {
            const candidates = candidateTilesForAnimal(
              map,
              species,
              eid,
              prefs,
              emotions,
              motion,
              tile,
              ctx.tick,
              sim.seed,
            );
            const best = selectBestAnimalCandidate(
              map,
              candidates,
              prefs,
              emotions,
              {
                currentTile: tile,
                homeTile: motion.homeTile,
                weather: weatherKind,
                cycleActive,
                sameSpecies: sameSpeciesPoints,
              },
              sim.seed,
              eid,
              ctx.tick,
            );
            if (best !== tile) dest = best;
            else clear = true;
            behavior = defaultWanderBehavior(species);
            if (behavior === "patrolling" && species === "cat") behavior = "wandering";
          }
        }

        if (clear) {
          clearDestination(motion);
        } else if (dest !== null && dest !== tile) {
          setPathDestination(sim, motion, tile, dest, `wander:${eid}:${ctx.tick}`);
        } else if (dest !== null && dest === tile) {
          clearDestination(motion);
        }
        state = setAnimalBehavior(world, eid, state, behavior);
      }

      advanceAlongPath(world, eid, motion, def.speed, map);
    }

    if (populationDirty) {
      let wildlife = 0;
      let domestic = 0;
      for (const eid of world.query(AnimalInfo)) {
        const info = world.getComponent(eid, AnimalInfo);
        if (!info) continue;
        if (info.wild) wildlife += 1;
        else domestic += 1;
      }
      updateTownStats(world, { wildlife, domestic });
    }
  };
}

// ---------------------------------------------------------------------------
// 4. Visitors
// ---------------------------------------------------------------------------

export function createVisitorSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    for (const eid of world.query(VisitorIntent)) {
      const intent = world.getComponent(eid, VisitorIntent);
      const transform = world.getTransform(eid);
      if (!intent || !transform) continue;
      const length = Math.hypot(intent.dx, intent.dy);
      if (length < 1e-6) continue;
      const scale = Math.min(1, length);
      const step = VISITOR_STEP * scale;
      const dx = (intent.dx / length) * step;
      const dy = (intent.dy / length) * step;
      if (canStandAt(sim.map, transform.x + dx, transform.y + dy, VISITOR_RADIUS)) {
        world.updateTransform(eid, {
          x: roundTo3(transform.x + dx),
          y: roundTo3(transform.y + dy),
          space: TOWN_SPACE,
        });
      } else if (canStandAt(sim.map, transform.x + dx, transform.y, VISITOR_RADIUS)) {
        world.updateTransform(eid, {
          x: roundTo3(transform.x + dx),
          y: roundTo3(transform.y),
          space: TOWN_SPACE,
        });
      } else if (canStandAt(sim.map, transform.x, transform.y + dy, VISITOR_RADIUS)) {
        world.updateTransform(eid, {
          x: roundTo3(transform.x),
          y: roundTo3(transform.y + dy),
          space: TOWN_SPACE,
        });
      }
    }
  };
}

/** Build the ordered town system list for a simulation configuration. */
export function createTownSystems(sim: TownSim): readonly System[] {
  return [
    createClockSystem(sim),
    createResidentSystem(sim),
    createAnimalSystem(sim),
    createVisitorSystem(sim),
  ];
}
