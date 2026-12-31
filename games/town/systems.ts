/**
 * Ordered simulation systems for the town game:
 *
 * 1. `clockSystem`      — TownClock / TownWeather / day / phase / weather events
 * 2. `residentSystem`   — needs, behavior tree or AI directive, movement, social
 * 3. `animalSystem`     — wildlife/domestic behavior, hunting/fleeing, lifecycle, forage regrowth
 * 4. `visitorSystem`    — participant visitor movement with collision
 *
 * Tick-based determinism: all rates/steps are per logical tick, independent of
 * wall-clock time and `dtMs`. Game time is decoupled from tick rate through
 * `TOWN_TICKS_PER_DAY` (default legacy 2400; realtime 1,728,000 at 20 tps);
 * game-time durations/rates scale via `townTicks`/`townRate`.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  AnimalInfo,
  AnimalPreferences,
  AnimalGenome,
  AnimalLifecycle,
  AnimalState,
  Emotions,
  ResidentDirective,
  ResidentGenome,
  ResidentHealth,
  ResidentInfo,
  ResidentMemory,
  ResidentNeeds,
  ResidentPreferences,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownConstruction,
  TownEcology,
  TownForage,
  TownHazards,
  TownInteriors,
  TownStats,
  TownWeather,
  VisitorIndoor,
  VisitorIntent,
  type AnimalGenomeComponent,
  type AnimalInfoComponent,
  type ActiveHazard,
  type AnimalLifecycleComponent,
  type AnimalMotionComponent,
  type AnimalPreferencesComponent,
  type AnimalStateComponent,
  type EmotionsComponent,
  type ResidentHealthComponent,
  type ResidentInfoComponent,
  type ResidentMemoryComponent,
  type ResidentMotionComponent,
  type ResidentNeedsComponent,
  type ResidentPreferencesComponent,
  type ResidentRelationshipsComponent,
  type ResidentSkillsComponent,
  type ResidentStateComponent,
  type TownForageComponent,
  type TownRuntimeComponent,
} from "./components.js";
import {
  AGE_SPEED_FACTOR,
  ANIMAL_HIGH_ANGER_THRESHOLD,
  ANIMAL_HIGH_FEAR_THRESHOLD,
  CLINIC_RECOVERY_ENERGY_BONUS,
  COLOCATED_SOCIAL_BONUS,
  DOMESTIC_SPECIES,
  FLEE_CHECK_INTERVAL,
  FORAGE_BIOMES,
  FORAGE_BIOME_DENSITY,
  HOME_HYGIENE_COMFORT_BONUS,
  HOME_REST_ENERGY_COMFORT_BONUS,
  HOME_SLEEP_ENERGY_COMFORT_BONUS,
  PUBLIC_CLEAN_HYGIENE_BONUS,
  FLEE_DURATION_TICKS,
  HAZARD_DEFS,
  HUNT_CHECK_INTERVAL,
  HUNT_EAT_TICKS,
  MAX_TOWN_EVENTS_PER_TICK,
  NEED_RATES,
  RESIDENT_JOY_BOOST_THRESHOLD,
  RESIDENT_RUN_STEP,
  RESIDENT_STEP,
  RESTING_ENERGY_BONUS,
  SEASON_FORAGE_REGROWTH,
  SLEEP_RATES,
  SOCIALIZING_SOCIAL_BONUS,
  SOCIAL_COMPANY_BONUS,
  SOCIAL_COMPANY_RADIUS,
  SOCIAL_ENCOUNTER_BOOST,
  SOCIAL_EVENT_COOLDOWN_TICKS,
  SPECIES_DEFS,
  SPECIES_FORAGE_DEFS,
  TOWN_TICKS_PER_DAY,
  TOWN_TIME_SCALE,
  VISITOR_RADIUS,
  VISITOR_RUN_STEP,
  VISITOR_WALK_STEP,
  WILDLIFE_SPECIES,
  clockForTick,
  roundTownQuantity,
  townRate,
  townTicks,
  initialAnimalBehavior,
  isBadWeather,
  isSocialVenuePlace,
  seasonForDay,
  weatherForTick,
  type AnimalBehavior,
  type AnimalSpecies,
  type ForageBiome,
  type HazardKind,
  type TemperatureBand,
  type WeatherKind,
} from "./content.js";
import {
  advanceAlongPath,
  canStandAt,
  clearDestination,
  emitTownEvent,
  ensureAiStats,
  ensureAnimalGenome,
  ensureAnimalLifecycle,
  ensureAnimalMotion,
  ensureResidentGenome,
  ensureResidentMotion,
  ensureRuntime,
  getSimPlace,
  getWorldEntity,
  isAtDestination,
  patchResidentNeeds,
  patchResidentState,
  roundTownCoord,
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
  residentTravelGait,
  runAiDirective,
  runResidentBehavior,
  type ResidentBrainContext,
} from "./brains.js";
import { createAiPlanSystem } from "./ai.js";
import {
  TILE_PASTURE,
  TOWN_SPACE,
  isWalkableTile,
  nearestWalkableTileIndex,
  placeTargetTile,
  type TownMap,
} from "./map.js";
import { clamp, hash32 } from "./random.js";
import {
  animalPhenotype,
  cloneAnimalLoci,
  conceiveLitterSize,
  expressAnimalGenome,
  expressResidentGenome,
  inheritAnimalGenome,
  sexForBirth,
} from "./genetics.js";
import {
  ANIMAL_SATIETY_MAX,
  HUNT_SATIETY_RESTORE,
  MATING_CHECK_INTERVAL,
  MATING_RADIUS,
  MATING_SATIETY_MIN,
  PET_DAILY_FEED_SATIETY,
  PET_SCAVENGE_SATIETY_THRESHOLD,
  DOMESTIC_DAILY_PROVISION_SATIETY,
  STARVATION_DEATH_TICKS,
  ageClassFor,
  ageSpeedFactor,
  cloneForage,
  consumeForage,
  createInitialForage,
  forageBiomeAtTile,
  forageIntakePerTick,
  gestationTicksFor,
  isForagingSpecies,
  isPetSpecies,
  makePregnancy,
  matingCooldownTicksFor,
  newbornAnimalLifecycle,
  regrowForageForDay,
  satietyDecayPerTick,
  speciesCanForageBiome,
} from "./lifecycle.js";
import {
  behaviorLabelForBase,
  deriveAnimalForagingStrategy,
  findNearbyLiveForageTile,
  localForagePatchRatio,
} from "./foraging.js";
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
import { memoryPersonBias } from "./memory.js";
import {
  evaluateSocialEncounter,
  getRelationshipEdge,
  isDynamicFriendOf,
  isRivalOf,
  updateResidentRelationship,
} from "./relationships.js";
import { roleSkillLevel, skillLevel } from "./skills.js";
import {
  createSocietySystem,
  practiceEncounterSocialSkill,
  recordEncounterMemory,
} from "./social-system.js";
import { createHumanLifecycleSystem } from "./human-system.js";
import { createEconomySystem } from "./economy.js";
import { createInteriorsSystem, type ResidentInteriorContext } from "./interiors.js";
import { createHazardsSystem } from "./hazards.js";
import { createHealthSystem, hasLivingDoctor, isSymptomatic } from "./health.js";
import { createSecuritySystem } from "./security.js";
import { createWorkSystem } from "./work.js";
import { ECOLOGY_GRAZING_RESERVE, createLocalEcologySystem, ensureTownEcology, grazeLocalPatch } from "./ecology.js";
import { createExposureSystem, movementSpeedFactor } from "./hydrology.js";
import { createConstructionMapSyncSystem, createConstructionSystem } from "./construction.js";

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
// 1b. Ecology (daily forage regrowth)
// ---------------------------------------------------------------------------

export function createEcologySystem(sim: TownSim): System {
  // Local, conserved ecology (rooted patches + soil/decomposers, wake slots).
  return createLocalEcologySystem(sim);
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
  metabolismPhenotype: number = 0.5,
  interior: ResidentInteriorContext | null = null,
  environment: {
    temperatureBand?: TemperatureBand;
    hazardKind?: HazardKind | null;
    illnessSeverity?: number;
    illnessTreated?: boolean;
  } | null = null,
): ResidentNeedsComponent {
  const sleeping = activity === "sleeping";
  const metabolismScale = 0.9 + 0.2 * clamp(metabolismPhenotype, 0, 1);
  const hungerRate = (sleeping ? SLEEP_RATES.hunger : NEED_RATES.hunger) * metabolismScale;
  let thirstRate = (sleeping ? SLEEP_RATES.thirst : NEED_RATES.thirst) * metabolismScale;
  let energyRate = (sleeping ? SLEEP_RATES.energy : NEED_RATES.energy) * metabolismScale;
  const socialRate = sleeping ? SLEEP_RATES.social : NEED_RATES.social;
  let hygieneRate = sleeping ? SLEEP_RATES.hygiene : NEED_RATES.hygiene;
  if (!sleeping && activity === "resting") energyRate += RESTING_ENERGY_BONUS;
  if (!sleeping && emotions.joy >= RESIDENT_JOY_BOOST_THRESHOLD) energyRate += townRate(0.008);
  if (!sleeping && emotions.sadness >= 60) energyRate -= townRate(0.006);
  // Seasonal temperature and extreme-weather exposure (home/public comfort
  // and insulation mitigate indoor penalties; outdoors is harsher).
  const band = environment?.temperatureBand ?? "mild";
  const hazardKind = environment?.hazardKind ?? null;
  const effectiveIndoor = indoor;
  const atHome = interior !== null && interior.atHome;
  const comfortMitigation =
    interior === null ? 0 : atHome ? clamp(interior.homeComfort, 0, 100) / 100 : 0.35;
  const coldOutdoor = band === "freezing" ? 1 : band === "cold" ? 0.5 : 0;
  if (coldOutdoor > 0) {
    const exposure = effectiveIndoor ? 1 - 0.65 * comfortMitigation : 1;
    if (!sleeping) energyRate -= townRate(0.05) * coldOutdoor * exposure;
    if (hazardKind === "coldsnap") {
      energyRate -= townRate(sleeping ? 0.008 : 0.02) * exposure;
      hygieneRate -= townRate(0.002) * exposure;
    }
  }
  const heat = band === "scorching" ? 1 : band === "hot" ? 0.5 : band === "warm" ? 0.2 : 0;
  if (heat > 0) {
    const exposure = effectiveIndoor ? 1 - 0.5 * comfortMitigation : 1;
    thirstRate -= townRate(0.035) * heat * exposure;
    if (!sleeping) energyRate -= townRate(0.01) * heat * exposure;
  }
  if (hazardKind === "heatwave" || hazardKind === "drought") {
    const exposure = effectiveIndoor ? 0.5 - 0.25 * comfortMitigation : 1;
    thirstRate -= townRate(0.02) * exposure;
    if (!sleeping) energyRate -= townRate(0.004) * exposure;
  }
  if (hazardKind === "flood") {
    hygieneRate -= townRate(effectiveIndoor ? 0.001 : 0.006);
  }
  // Illness symptoms deplete energy and slow overnight recovery.
  const illnessSeverity = Math.max(0, environment?.illnessSeverity ?? 0);
  if (illnessSeverity > 0) {
    const treatedFactor = environment?.illnessTreated === true ? 0.5 : 1;
    energyRate -= townRate(sleeping ? 0.015 : 0.008) * illnessSeverity * treatedFactor;
    if (!sleeping) hygieneRate -= townRate(0.003) * illnessSeverity;
  }
  // Interior comfort: homes boost sleep/rest energy recovery and slow hygiene
  // decay; public interiors give minor cleanliness hygiene comfort, and the
  // clinic supports recovery while resting/sleeping.
  if (interior !== null && indoor) {
    if (interior.atHome) {
      const comfort = clamp(interior.homeComfort, 0, 100) / 100;
      if (sleeping) {
        energyRate += HOME_SLEEP_ENERGY_COMFORT_BONUS * comfort;
        hygieneRate += HOME_HYGIENE_COMFORT_BONUS * comfort;
      } else if (activity === "resting") {
        energyRate += HOME_REST_ENERGY_COMFORT_BONUS * comfort;
        hygieneRate += HOME_HYGIENE_COMFORT_BONUS * comfort;
      } else {
        hygieneRate += HOME_HYGIENE_COMFORT_BONUS * 0.5 * comfort;
      }
    } else {
      hygieneRate +=
        PUBLIC_CLEAN_HYGIENE_BONUS * (clamp(interior.publicCleanliness, 0, 100) / 100);
      if (interior.clinic && (activity === "resting" || activity === "sleeping")) {
        energyRate += CLINIC_RECOVERY_ENERGY_BONUS;
      }
    }
  }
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
      if (friendPresent) socialDelta += townRate(0.03);
      if (emotions.joy >= RESIDENT_JOY_BOOST_THRESHOLD) socialDelta += townRate(0.015);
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
  memories: ResidentMemoryComponent | null,
  relationships: ResidentRelationshipsComponent | null,
  skills: ResidentSkillsComponent | null,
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
  const iKnowThem = isDynamicFriendOf(relationships, myPrefs, other.id);
  const otherRelationships = world.getComponent(otherEid, ResidentRelationships) ?? null;
  const theyKnowMe = isDynamicFriendOf(otherRelationships, otherPrefs, info.id);
  const emitted = emitTownEvent(
    ctx,
    runtime,
    "social",
    townTicks(25),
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

  const day = Math.floor(ctx.tick / TOWN_TICKS_PER_DAY) + 1;
  const myEmotions = world.getComponent(eid, Emotions);
  const otherEmotions = world.getComponent(otherEid, Emotions);
  const myMemory = memories ?? world.getComponent(eid, ResidentMemory) ?? null;
  const otherMemory = world.getComponent(otherEid, ResidentMemory) ?? null;
  const otherSkills = world.getComponent(otherEid, ResidentSkills) ?? null;
  const myGenome = world.getComponent(eid, ResidentGenome);
  const otherGenome = world.getComponent(otherEid, ResidentGenome);
  const mySociability = myGenome
    ? expressResidentGenome(myGenome).sociability
    : 0.5;
  const otherSociability = otherGenome
    ? expressResidentGenome(otherGenome).sociability
    : 0.5;
  const mySocialSkill = skillLevel(skills, "social");
  const otherSocialSkill = skillLevel(otherSkills, "social");
  const myCareSkill = skillLevel(skills, "care");
  const otherCareSkill = skillLevel(otherSkills, "care");
  const outcome = evaluateSocialEncounter({
    seed: sim.seed,
    tick: ctx.tick,
    a: {
      id: info.id,
      trait: myPrefs?.trait ?? "homebody",
      sociability: mySociability,
      socialSkill: mySocialSkill,
      careSkill: myCareSkill,
      emotions:
        myEmotions ?? { fear: 0, joy: 50, anger: 0, sadness: 0, disgust: 0 },
      memoryPersonBias: memoryPersonBias(myMemory, other.id, ctx.tick),
    },
    b: {
      id: other.id,
      trait: otherPrefs?.trait ?? "homebody",
      sociability: otherSociability,
      socialSkill: otherSocialSkill,
      careSkill: otherCareSkill,
      emotions:
        otherEmotions ?? { fear: 0, joy: 50, anger: 0, sadness: 0, disgust: 0 },
      memoryPersonBias: memoryPersonBias(otherMemory, info.id, ctx.tick),
    },
    edgeAtoB: getRelationshipEdge(relationships, other.id),
    edgeBtoA: getRelationshipEdge(otherRelationships, info.id),
  });

  const relOutcomeA = relationships
    ? updateResidentRelationship(world, eid, other.id, outcome.deltas, day)
    : null;
  const relOutcomeB = otherRelationships
    ? updateResidentRelationship(world, otherEid, info.id, outcome.deltas, day)
    : null;

  recordEncounterMemory({
    world,
    eid,
    otherId: other.id,
    placeId: state.placeId,
    tick: ctx.tick,
    kind: outcome.memoryKind,
    importance: outcome.importance,
    valence: outcome.valence,
  });
  recordEncounterMemory({
    world,
    eid: otherEid,
    otherId: info.id,
    placeId: state.placeId,
    tick: ctx.tick,
    kind: outcome.memoryKind,
    importance: outcome.importance,
    valence: outcome.valence,
  });

  let levelUps = 0;
  levelUps += practiceEncounterSocialSkill(world, eid, outcome.quality);
  levelUps += practiceEncounterSocialSkill(world, otherEid, outcome.quality);
  if (levelUps > 0) {
    const currentStats = world.getComponent(getWorldEntity(world), TownStats);
    if (currentStats !== undefined) {
      updateTownStats(world, { skillLevelUps: currentStats.skillLevelUps + levelUps });
    }
  }

  if (outcome.conflict) {
    boostResidentSocial(world, eid, 1);
    boostResidentSocial(world, otherEid, 1);
    if (myEmotions) nudgeEmotions(world, eid, myEmotions, { anger: 8, joy: -4, sadness: 3 });
    if (otherEmotions) {
      nudgeEmotions(world, otherEid, otherEmotions, { anger: 8, joy: -4, sadness: 3 });
    }
  } else if (outcome.help) {
    boostResidentSocial(world, eid, SOCIAL_ENCOUNTER_BOOST + (iKnowThem ? 3 : 0) + 1);
    boostResidentSocial(world, otherEid, SOCIAL_ENCOUNTER_BOOST + (theyKnowMe ? 3 : 0) + 1);
    if (myEmotions) nudgeEmotions(world, eid, myEmotions, { joy: 4, anger: -2 });
    if (otherEmotions) {
      nudgeEmotions(world, otherEid, otherEmotions, { joy: 6, sadness: -4, fear: -2 });
    }
  } else if (outcome.quality > 0.02) {
    const bonusA = Math.min(2, Math.round((mySocialSkill + otherSocialSkill) / 200));
    boostResidentSocial(world, eid, SOCIAL_ENCOUNTER_BOOST + (iKnowThem ? 3 : 0) + bonusA);
    boostResidentSocial(world, otherEid, SOCIAL_ENCOUNTER_BOOST + (theyKnowMe ? 3 : 0) + bonusA);
    if (myEmotions) nudgeEmotions(world, eid, myEmotions, { joy: iKnowThem ? 4 : 2 });
    if (otherEmotions) {
      nudgeEmotions(world, otherEid, otherEmotions, { joy: theyKnowMe ? 4 : 2 });
    }
  } else {
    boostResidentSocial(world, eid, 2);
    boostResidentSocial(world, otherEid, 2);
    if (myEmotions) nudgeEmotions(world, eid, myEmotions, { joy: -1, sadness: 1 });
    if (otherEmotions) {
      nudgeEmotions(world, otherEid, otherEmotions, { joy: -1, sadness: 1 });
    }
  }

  const worldEid = getWorldEntity(world);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats) {
    updateTownStats(world, {
      socialEncounters: stats.socialEncounters + 1,
      ...(outcome.conflict ? { conflicts: stats.conflicts + 1 } : {}),
    });
  }

  const notableA =
    relOutcomeA !== null &&
    (relOutcomeA.becameFriend || relOutcomeA.becameRival || outcome.conflict);
  const notableB =
    relOutcomeB !== null &&
    (relOutcomeB.becameFriend || relOutcomeB.becameRival || outcome.conflict);
  if (notableA || notableB) {
    const change = outcome.conflict
      ? "conflict"
      : (relOutcomeA?.becameRival ?? relOutcomeB?.becameRival)
        ? "rival"
        : (relOutcomeA?.newKind === "close_friend" || relOutcomeB?.newKind === "close_friend")
          ? "close_friend"
          : "friend";
    emitTownEvent(
      ctx,
      runtime,
      "relationship",
      townTicks(80),
      outcome.conflict
        ? `${info.name} and ${other.name} had a falling out at ${placeName}.`
        : `${info.name} and ${other.name} grew closer at ${placeName}.`,
      {
        residentId: info.id,
        otherResidentId: other.id,
        change,
        placeId: state.placeId,
      },
    );
  }
}

export function createResidentSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const runtime = ensureRuntime(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const weatherKind = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
    const hydroEco = world.getComponent(worldEid, TownEcology);
    const hazardsComponent = world.getComponent(worldEid, TownHazards);
    const activeHazard: ActiveHazard | null = hazardsComponent?.activeHazard ?? null;
    const temperatureBand: TemperatureBand = hazardsComponent?.temperatureBand ?? "mild";
    const clinicAvailable = hasLivingDoctor(world);

    // Awake residents sharing a place (home/tavern/library/plaza/etc.):
    // occupancy drives co-location/company bonuses; residentById lets the
    // behavior tree locate friends' current places.
    const residentEids = world.query(ResidentInfo);
    const interiors = world.getComponent(worldEid, TownInteriors);
    const construction = world.getComponent(worldEid, TownConstruction);
    const activeConstructionSiteIds = (construction?.sites ?? []).map((site) => site.id);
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
      const genome = ensureResidentGenome(world, eid, sim.seed, index, info);
      let prefs = world.getComponent(eid, ResidentPreferences);
      if (prefs === undefined) {
        prefs = buildResidentPreferences(sim.seed, index, info, rosterRefs, genome);
        world.setComponent(eid, ResidentPreferences, prefs);
      }
      let emotions = world.getComponent(eid, Emotions);
      if (emotions === undefined) {
        emotions = initialResidentEmotions(sim.seed, info, prefs, genome);
        world.setComponent(eid, Emotions, emotions);
      }
      const temperament = expressResidentGenome(genome);
      const motion = ensureResidentMotion(world, eid, info, sim.seed);
      const memory = world.getComponent(eid, ResidentMemory) ?? null;
      const relationships = world.getComponent(eid, ResidentRelationships) ?? null;
      const skills = world.getComponent(eid, ResidentSkills) ?? null;
      const health: ResidentHealthComponent | null = world.getComponent(eid, ResidentHealth) ?? null;
      const symptomatic = isSymptomatic(health, clock.day);
      const sickSeverity = symptomatic && health?.illness !== null && health?.illness !== undefined
        ? health.illness.severity
        : 0;
      const sickTreated = health?.illness?.treated === true;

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
        occupants.some((id) => id !== info.id && isDynamicFriendOf(relationships, prefs, id));
      const rivalPresent =
        occupants !== undefined &&
        occupants.some((id) => id !== info.id && isRivalOf(relationships, id));
      let interiorContext: ResidentInteriorContext | null = null;
      if (state.indoor && state.placeId !== null && interiors !== undefined) {
        const interiorState = interiors.buildings[state.placeId];
        if (interiorState !== undefined) {
          const atHome = state.placeId === info.homeId;
          interiorContext = {
            atHome,
            homeComfort: atHome
              ? interiorState.comfort
              : (interiors.buildings[info.homeId]?.comfort ?? 50),
            publicComfort: interiorState.comfort,
            publicCleanliness: interiorState.cleanliness,
            clinic: state.placeId === "clinic",
          };
        }
      }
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
        temperament.metabolism,
        interiorContext,
        {
          temperatureBand,
          hazardKind: activeHazard?.kind ?? null,
          illnessSeverity: sickSeverity,
          illnessTreated: sickTreated,
        },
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
      const nearPredatorInterval = Math.max(1, Math.round(townTicks(20)));
      if (
        (ctx.tick + Math.round(eid * TOWN_TIME_SCALE)) % nearPredatorInterval === 0 &&
        !state.indoor
      ) {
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
      const workSkill =
        state.activity === "working" &&
        info.workplaceId !== null &&
        state.placeId === info.workplaceId
          ? roleSkillLevel(skills, info.role)
          : undefined;
      const studySkill =
        state.activity === "studying" && state.placeId === "school"
          ? skillLevel(skills, "learning")
          : undefined;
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
        genome,
        workSkill,
        studySkill,
        rivalPresent,
        interior: interiorContext,
        temperatureBand,
        hazardKind: activeHazard?.kind ?? null,
        illnessSeverity: sickSeverity,
        illnessTreated: sickTreated,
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
      let constructionSiteId: string | null = null;
      if (construction !== undefined) {
        const site = construction.sites.find((entry) => entry.builderIds.includes(info.id));
        if (site !== undefined) constructionSiteId = site.id;
      }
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
        memories: memory,
        relationships,
        skills,
        residentById,
        day: clock.day,
        minute: clock.minuteOfDay,
        phase: clock.phase,
        weather: weatherKind,
        hazard: activeHazard,
        temperatureBand,
        health,
        clinicAvailable,
        routine,
        constructionSiteId,
        activeConstructionSiteIds,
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

      const hydroFactor = movementSpeedFactor(world, sim.map, hydroEco, eid);
      const gait = residentTravelGait(bctx);
      motion.gait = gait;
      const baseStep = gait === "run" ? RESIDENT_RUN_STEP : RESIDENT_STEP;
      const step = baseStep * AGE_SPEED_FACTOR[info.ageGroup] * hydroFactor;
      advanceResident(bctx, step);

      socializeEvent(
        ctx,
        sim,
        world,
        runtime,
        eid,
        info,
        state,
        motion,
        memory,
        relationships,
        skills,
      );
      void needs;
    }
  };
}

// ---------------------------------------------------------------------------
// 3. Animals
// ---------------------------------------------------------------------------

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
  anchorTile: number,
  currentTile: number,
  tick: number,
  seed: number,
  eco?: { plantBiomass: number[] },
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
        anchorTile,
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
        anchorTile,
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
        anchorTile,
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
        anchorTile,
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
        anchorTile,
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
  // Local ecology: actively look for nearby rooted patches this species can
  // graze, instead of only sampling home-range/wander tiles. This lets hungry
  // animals find live local plants when their current tile is depleted.
  if (eco !== undefined) {
    const grazeRadius =
      species === "deer" ? 14 : species === "bird" ? 12 : species === "horse" ? 7 : species === "wolf" ? 10 : 8;
    const liveForage = collectNearbyCandidates(
      map,
      currentTile,
      grazeRadius,
      (_tx, _ty, tile) => {
        const biome = forageBiomeAtTile(map, tile);
        return (
          biome !== null &&
          speciesCanForageBiome(species, biome) &&
          (eco.plantBiomass[tile] ?? 0) >= ECOLOGY_GRAZING_RESERVE + 0.02
        );
      },
      seed,
      eid,
      tick,
      14,
      0xee1,
    );
    for (const tile of liveForage) if (!candidates.includes(tile)) candidates.push(tile);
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
  foraging?: {
    species: AnimalSpecies;
    genome: AnimalGenomeComponent;
    lifecycle: AnimalLifecycleComponent;
    eco: { plantBiomass: number[] };
  },
): number {
  let bestTile = candidates[0] ?? context.currentTile;
  let bestScore = -Infinity;
  for (const tile of candidates) {
    const jitter = (hash32(seed, eid, tick, tile, 0x5c0) % 100) / 100;
    let score = scoreAnimalDestination(map, tile, prefs, emotions, {
      ...context,
      jitter,
      genome: foraging?.genome,
    });
    if (foraging !== undefined && foraging.lifecycle.satiety < 65) {
      const biome = forageBiomeAtTile(map, tile);
      const localBiomass = Math.max(0, (foraging.eco.plantBiomass[tile] ?? 0) - ECOLOGY_GRAZING_RESERVE);
      if (
        biome !== null &&
        speciesCanForageBiome(foraging.species, biome) &&
        localBiomass > 0
      ) {
        const capacity = Math.max(0.2, FORAGE_BIOME_DENSITY[biome]);
        let bonus = 22 + Math.min(18, (localBiomass / capacity) * 18);
        if (biome === prefs.favoriteBiome) bonus += 4;
        const hunger = 1 - foraging.lifecycle.satiety / 65;
        score += bonus * hunger * (foraging.lifecycle.satiety < 45 ? 1.8 : 1);
      }
    }
    if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && tile < bestTile)) {
      bestScore = score;
      bestTile = tile;
    }
  }
  return bestTile;
}

function findBirthTile(
  map: TownMap,
  centerTile: number,
  seed: number,
  tick: number,
  motherId: number,
  offspringIndex: number,
): number {
  const cx = centerTile % map.width;
  const cy = Math.floor(centerTile / map.width);
  const offsets: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
    [2, 0],
    [-2, 0],
    [0, 2],
    [0, -2],
  ];
  const start = hash32(seed, tick, motherId, offspringIndex, 0x61a7) % offsets.length;
  for (let i = 0; i < offsets.length; i += 1) {
    const [dx, dy] = offsets[(start + i) % offsets.length]!;
    const tx = cx + dx;
    const ty = cy + dy;
    if (isWalkableTile(map, tx, ty)) return ty * map.width + tx;
  }
  return centerTile;
}

/** Convert a bout duration expressed in legacy 2400-ticks/day units to live ticks. */
function liveAnimalBoutTicks(legacyTicks: number): number {
  return Math.max(1, Math.round(townTicks(legacyTicks)));
}

/** Species-specific live-forage destination filter (pasture is a preference, not a hard lock). */
function animalForageTileAllowed(
  _map: TownMap,
  species: AnimalSpecies,
): (tile: number, biome: ForageBiome) => boolean {
  return (_tile, biome) => speciesCanForageBiome(species, biome);
}

/** Deterministic nearby walkable destination used when a move bout has no scored target. */
function pickNearbyWalkableMoveTile(
  map: TownMap,
  fromTile: number,
  seed: number,
  eid: EntityId,
  tick: number,
  anchorTile: number,
  maxHomeDistance: number,
  tileAllowed?: (tile: number) => boolean,
): number | null {
  const candidates = collectNearbyCandidates(
    map,
    fromTile,
    2,
    (tx, ty) => isWalkableTile(map, tx, ty),
    seed,
    eid,
    tick,
    8,
    0x77a7,
  );
  const ax = anchorTile % map.width;
  const ay = Math.floor(anchorTile / map.width);
  for (const tile of candidates) {
    if (tile === fromTile) continue;
    if (tileAllowed !== undefined && !tileAllowed(tile)) continue;
    if (maxHomeDistance > 0) {
      const tx = tile % map.width;
      const ty = Math.floor(tile / map.width);
      if (Math.max(Math.abs(tx - ax), Math.abs(ty - ay)) > maxHomeDistance) continue;
    }
    return tile;
  }
  return null;
}

/** Transient failed-search backoff: avoid per-tick search/pathfinding churn on barren ground. */
function animalForageSearchBackoffTicks(strategy: {
  boutLegacyTicks: { move: number };
}): number {
  return liveAnimalBoutTicks(Math.max(8, Math.ceil(strategy.boutLegacyTicks.move * 4)));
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
    const minute = clock.minuteOfDay;
    const phase = clock.phase;
    const huntingTime = minute >= 19 * 60 || minute < 6 * 60;

    const ecologyState = ensureTownEcology(world, map, sim.seed);
    const eco = ecologyState.eco;
    const forage: TownForageComponent = ecologyState.forage;
    let forageDirty = ecologyState.created;
    let ecoDirty = false;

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

    // First pass: ensure preference/genome/lifecycle/emotion components and collect positions.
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
      const genome = ensureAnimalGenome(world, eid, sim.seed, info);
      ensureAnimalLifecycle(world, eid, sim.seed, info, genome);
      if (world.getComponent(eid, Emotions) === undefined) {
        world.setComponent(
          eid,
          Emotions,
          initialAnimalEmotions(sim.seed, info.species, prefs, animalPhenotype(genome, "fearfulness")),
        );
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

    const recordNaturalDeath = (
      eid: EntityId,
      species: AnimalSpecies,
      cause: "starvation" | "old_age",
      generation: number,
    ): void => {
      world.destroyEntity(eid);
      populationDirty = true;
      const current = world.getComponent(worldEid, TownStats);
      if (current !== undefined) {
        updateTownStats(world, {
          naturalDeaths: current.naturalDeaths + 1,
          ...(cause === "starvation"
            ? { starvationDeaths: current.starvationDeaths + 1 }
            : { oldAgeDeaths: current.oldAgeDeaths + 1 }),
        });
      }
      const label = SPECIES_DEFS[species].label.toLowerCase();
      const text =
        cause === "starvation"
          ? `A ${label} starved.`
          : `A ${label} died of old age.`;
      emitTownEvent(ctx, runtime, "death", townTicks(20), text, {
        species,
        animalEntityId: eid,
        cause,
        generation,
      });
    };

    const giveBirth = (
      motherEid: EntityId,
      info: AnimalInfoComponent,
      genome: AnimalGenomeComponent,
      lifecycle: AnimalLifecycleComponent,
      motherTile: number,
    ): { born: number; maxGeneration: number } => {
      const pregnancy = lifecycle.pregnancy;
      if (pregnancy === null) return { born: 0, maxGeneration: 0 };
      const species = info.species;
      let born = 0;
      let maxGeneration = 0;
      let liveCount = world.query(AnimalInfo).length;
      const cap = sim.animalCap;
      let speciesCount = 0;
      for (const eid of world.query(AnimalInfo)) {
        if (world.getComponent(eid, AnimalInfo)?.species === species) speciesCount += 1;
      }
      const baseSpeciesCount = info.wild
        ? (sim.baseWildlifeCounts[species] ?? 0)
        : (sim.baseDomesticCounts[species] ?? 0);
      const speciesCap = Math.max(2, Math.ceil(baseSpeciesCount * 1.35));
      for (let i = 0; i < pregnancy.litterSize; i += 1) {
        if (cap > 0 && liveCount + born >= cap) break;
        if (speciesCount + born >= speciesCap) break;
        const offspringGenome = inheritAnimalGenome({
          seed: sim.seed,
          species,
          motherGenome: genome,
          motherId: motherEid,
          sireLoci: pregnancy.sireLoci,
          sireId: pregnancy.sireId,
          sireGeneration: pregnancy.sireGeneration,
          birthTick: ctx.tick,
          litterIndex: 0,
          offspringIndex: i,
          mutationRate: sim.mutationRate,
        });
        const sex = sexForBirth(sim.seed, ctx.tick, motherEid, i);
        const offspringLifecycle = newbornAnimalLifecycle(
          species,
          offspringGenome,
          ctx.tick,
          sex,
          clock.day,
        );
        const variant = hash32(sim.seed, ctx.tick, motherEid, i, 0x0b1) >>> 0;
        const preferences = buildAnimalPreferences(sim.seed, species, variant);
        const tile = findBirthTile(map, motherTile, sim.seed, ctx.tick, motherEid, i);
        const plan: AnimalPlan = {
          info: {
            species,
            wild: info.wild,
            homeId: info.homeId,
            ownerResidentId: info.ownerResidentId,
          },
          preferences,
          genome: offspringGenome,
          lifecycle: offspringLifecycle,
          species,
          tile,
          behavior: initialAnimalBehavior(species),
        };
        spawnAnimal(world, sim, plan);
        born += 1;
        if (offspringGenome.generation > maxGeneration) maxGeneration = offspringGenome.generation;
      }
      if (born > 0) {
        populationDirty = true;
        const current = world.getComponent(worldEid, TownStats);
        if (current !== undefined) {
          updateTownStats(world, {
            births: current.births + born,
            maxGeneration: Math.max(current.maxGeneration, maxGeneration),
          });
        }
        const label = SPECIES_DEFS[species].label.toLowerCase();
        emitTownEvent(
          ctx,
          runtime,
          "birth",
          townTicks(20),
          `A ${label} gave birth to ${born} ${label}${born === 1 ? "" : "s"}.`,
          {
            species,
            motherId: motherEid,
            fatherId: pregnancy.sireId,
            count: born,
            generation: maxGeneration,
            litterSize: pregnancy.litterSize,
          },
        );
      }
      return { born, maxGeneration };
    };

    for (const entry of entries) {
      const eid = entry.eid;
      if (!world.hasEntity(eid)) continue;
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
      const prefs = world.getComponent(eid, AnimalPreferences);
      if (prefs === undefined) continue;
      let emotions = world.getComponent(eid, Emotions);
      if (emotions === undefined) continue;
      const motion = ensureAnimalMotion(world, eid, info, map);
      const genome = ensureAnimalGenome(world, eid, sim.seed, info);
      let lifecycle = ensureAnimalLifecycle(world, eid, sim.seed, info, genome);
      const phenotypes = expressAnimalGenome(genome);
      const strategy = deriveAnimalForagingStrategy(species, genome);
      const tile = tileOfPosition(map, transform.x, transform.y);
      // Wild animals anchor local wandering around their current tile (stable
      // across snapshot restore); domestic animals keep their home/yard anchor.
      const anchorTile = info.wild ? tile : motion.homeTile;

      // --- Lifecycle: aging, old age, satiety/forage/pet feeding, starvation ---
      lifecycle = { ...lifecycle, ageTicks: lifecycle.ageTicks + 1 };
      if (lifecycle.ageTicks >= lifecycle.lifespanTicks) {
        recordNaturalDeath(eid, species, "old_age", genome.generation);
        continue;
      }
      const predatorDecayFactor = def.prey.length > 0 ? 0.08 : 1;
      let satiety = lifecycle.satiety;
      if (clock.day > lifecycle.lastFedDay) {
        if (isPetSpecies(species)) {
          satiety = Math.max(satiety, PET_DAILY_FEED_SATIETY);
          lifecycle = { ...lifecycle, lastFedDay: clock.day };
        } else if (!info.wild) {
          // Households/farms provision domestic livestock and poultry once a day.
          satiety = Math.max(satiety, DOMESTIC_DAILY_PROVISION_SATIETY);
          lifecycle = { ...lifecycle, lastFedDay: clock.day };
        }
      }
      if (
        state.behavior !== "fleeing" &&
        state.behavior !== "hunting" &&
        satiety < ANIMAL_SATIETY_MAX - 5
      ) {
        const pet = isPetSpecies(species);
        const scavenging = pet && satiety < PET_SCAVENGE_SATIETY_THRESHOLD;
        if (!pet || scavenging) {
          const intake = forageIntakePerTick(species, genome, scavenging);
          const result = grazeLocalPatch(
            eco,
            forage,
            map,
            tile,
            strategy.patchRadius,
            (biome) => speciesCanForageBiome(species, biome),
            intake.biomass,
          );
          if (result.eaten > 0) {
            satiety = Math.min(
              ANIMAL_SATIETY_MAX,
              satiety + result.eaten * (intake.satiety / intake.biomass),
            );
            forageDirty = true;
            ecoDirty = true;
          }
        }
      }
      const satietyDecay =
        satietyDecayPerTick(genome) *
        predatorDecayFactor *
        (state.behavior === "sleeping" ? 0.6 : 1);
      satiety = Math.max(0, satiety - satietyDecay);
      lifecycle = {
        ...lifecycle,
        satiety: roundTownQuantity(clamp(satiety, 0, ANIMAL_SATIETY_MAX)),
      };
      if (lifecycle.satiety <= 0) {
        lifecycle = { ...lifecycle, starveTicks: lifecycle.starveTicks + 1 };
      } else if (lifecycle.starveTicks !== 0) {
        lifecycle = { ...lifecycle, starveTicks: 0 };
      }
      if (lifecycle.starveTicks >= STARVATION_DEATH_TICKS) {
        recordNaturalDeath(eid, species, "starvation", genome.generation);
        continue;
      }

      // --- Birth at due tick (pregnancy stored on mother, sire loci persisted) ---
      if (lifecycle.pregnancy !== null && ctx.tick >= lifecycle.pregnancy.dueTick) {
        giveBirth(eid, info, genome, lifecycle, tile);
        lifecycle = {
          ...lifecycle,
          pregnancy: null,
          reproductionCooldownUntilTick: Math.max(
            lifecycle.reproductionCooldownUntilTick,
            ctx.tick + matingCooldownTicksFor(species, phenotypes.fertility),
          ),
        };
      }

      // --- Mating (spatial query; opposite sex, mature, fed, cooldown ready) ---
      if (
        (ctx.tick + Math.round(eid * TOWN_TIME_SCALE)) % MATING_CHECK_INTERVAL === 0 &&
        lifecycle.pregnancy === null &&
        ctx.tick >= lifecycle.reproductionCooldownUntilTick &&
        lifecycle.satiety >= MATING_SATIETY_MIN &&
        lifecycle.ageTicks >= lifecycle.maturityTicks &&
        state.behavior !== "fleeing" &&
        state.behavior !== "hunting"
      ) {
        const nearby = world.queryRadius(transform.space, transform.x, transform.y, MATING_RADIUS);
        let mateEid: EntityId | null = null;
        let bestDist = Infinity;
        for (const otherEid of nearby) {
          if (otherEid === eid || !world.hasEntity(otherEid)) continue;
          const otherInfo = world.getComponent(otherEid, AnimalInfo);
          if (otherInfo === undefined || otherInfo.species !== species) continue;
          const otherLife = world.getComponent(otherEid, AnimalLifecycle);
          if (
            otherLife === undefined ||
            otherLife.sex === lifecycle.sex ||
            otherLife.pregnancy !== null ||
            otherLife.ageTicks < otherLife.maturityTicks ||
            ctx.tick < otherLife.reproductionCooldownUntilTick ||
            otherLife.satiety < MATING_SATIETY_MIN
          ) {
            continue;
          }
          const otherTr = world.getTransform(otherEid);
          if (!otherTr) continue;
          const dist = Math.hypot(otherTr.x - transform.x, otherTr.y - transform.y);
          if (dist > MATING_RADIUS) continue;
          if (dist < bestDist - 1e-9 || (Math.abs(dist - bestDist) <= 1e-9 && (mateEid === null || otherEid < mateEid))) {
            bestDist = dist;
            mateEid = otherEid;
          }
        }
        if (mateEid !== null) {
          const mateInfo = world.getComponent(mateEid, AnimalInfo);
          if (mateInfo !== undefined) {
            const mateGenome = ensureAnimalGenome(world, mateEid, sim.seed, mateInfo);
            const mateRawLife = ensureAnimalLifecycle(world, mateEid, sim.seed, mateInfo, mateGenome);
            const currentIsFemale = lifecycle.sex === "female";
            const motherId = currentIsFemale ? eid : mateEid;
            const fatherId = currentIsFemale ? mateEid : eid;
            const motherGenome = currentIsFemale ? genome : mateGenome;
            const fatherGenome = currentIsFemale ? mateGenome : genome;
            let motherLife = currentIsFemale ? lifecycle : mateRawLife;
            let fatherLife = currentIsFemale ? mateRawLife : lifecycle;
            const motherFert = animalPhenotype(motherGenome, "fertility");
            const fatherFert = animalPhenotype(fatherGenome, "fertility");
            const motherElderFactor = ageClassFor(motherLife) === "elder" ? 0.5 : 1;
            const fatherElderFactor = ageClassFor(fatherLife) === "elder" ? 0.5 : 1;
            const avgFert = clamp(
              (motherFert * motherElderFactor + fatherFert * fatherElderFactor) / 2,
              0,
              1,
            );
            const minSatiety = Math.min(motherLife.satiety, fatherLife.satiety);
            const satietyFactor =
              0.5 +
              0.5 *
                clamp(
                  (minSatiety - MATING_SATIETY_MIN) /
                    (ANIMAL_SATIETY_MAX - MATING_SATIETY_MIN),
                  0,
                  1,
                );
            const chance = clamp((0.18 + 0.45 * avgFert) * satietyFactor, 0.06, 0.75);
            const roll =
              (hash32(sim.seed, ctx.tick, motherId, fatherId, 0x0c0) >>> 0) / 4294967296;
            const motherCooldown = matingCooldownTicksFor(species, motherFert);
            const fatherCooldown = matingCooldownTicksFor(species, fatherFert);
            if (roll < chance) {
              const gestation = gestationTicksFor(species, avgFert);
              const litterSize = conceiveLitterSize(
                sim.seed,
                species,
                avgFert,
                ctx.tick,
                motherId,
                fatherId,
              );
              motherLife = {
                ...motherLife,
                pregnancy: makePregnancy({
                  dueTick: ctx.tick + gestation,
                  conceivedTick: ctx.tick,
                  sireId: fatherId,
                  sireGeneration: fatherGenome.generation,
                  sireLoci: cloneAnimalLoci(fatherGenome.loci),
                  litterSize,
                }),
                reproductionCooldownUntilTick: ctx.tick + gestation + motherCooldown,
              };
              fatherLife = {
                ...fatherLife,
                reproductionCooldownUntilTick: ctx.tick + fatherCooldown,
              };
            } else {
              motherLife = {
                ...motherLife,
                reproductionCooldownUntilTick: Math.max(
                  motherLife.reproductionCooldownUntilTick,
                  ctx.tick + townTicks(600),
                ),
              };
              fatherLife = {
                ...fatherLife,
                reproductionCooldownUntilTick: Math.max(
                  fatherLife.reproductionCooldownUntilTick,
                  ctx.tick + townTicks(600),
                ),
              };
            }
            if (currentIsFemale) {
              lifecycle = motherLife;
              world.setComponent(fatherId, AnimalLifecycle, fatherLife);
            } else {
              lifecycle = fatherLife;
              world.setComponent(motherId, AnimalLifecycle, motherLife);
            }
          }
        }
      }
      world.setComponent(eid, AnimalLifecycle, lifecycle);

      // --- Per-tick emotion appraisal inputs ---
      const group = positionsBySpecies.get(species) ?? [];
      let nearestBuddySq = Infinity;
      let sameSpeciesNearby = 0;
      const sameSpeciesPoints: Array<{ x: number; y: number; sameBuddy: boolean }> = [];
      const tx = transform.x;
      const ty = transform.y;
      for (const other of group) {
        if (other.eid === eid || !world.hasEntity(other.eid)) continue;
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
        if (predator.eid === eid || !world.hasEntity(predator.eid)) continue;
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
        fearfulness: phenotypes.fearfulness,
      });

      const hydroFactor = movementSpeedFactor(world, map, eco, eid);
      const speedFactor =
        (0.75 + 0.5 * phenotypes.speed) *
        ageSpeedFactor(lifecycle) *
        (lifecycle.satiety < 15 ? 0.8 : 1) *
        hydroFactor;
      const foragingContext = { species, genome, lifecycle, eco };

      // Busy (eating after a hunt) — stand still.
      if (motion.busyUntilTick > ctx.tick) continue;
      if (motion.busyUntilTick !== 0) {
        motion.busyUntilTick = 0;
        motion.nextDecisionTick = 0;
        state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(species));
      }

      // --- Prey flee check (fear widens radius / lengthens and speeds fleeing) ---
      const fleeRadiusFactor = 0.8 + 0.4 * phenotypes.fearfulness;
      const effectiveFleeRadius =
        baseFleeRadius * fleeRadiusFactor * (1 + emotions.fear / 150);
      if (fleeCapable && ctx.tick >= motion.nextFleeCheckTick && motion.targetEid === null) {
        motion.nextFleeCheckTick = ctx.tick + FLEE_CHECK_INTERVAL + townTicks(eid % 7);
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
                  ctx.tick + FLEE_DURATION_TICKS + townTicks(Math.round(emotions.fear * 0.2));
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
              anchorTile,
              tile,
              ctx.tick,
              sim.seed,
              eco,
            )
            const best = selectBestAnimalCandidate(
              map,
              candidates,
              prefs,
              emotions,
              {
                currentTile: tile,
                homeTile: anchorTile,
                weather: weatherKind,
                cycleActive,
                sameSpecies: sameSpeciesPoints,
              },
              sim.seed,
              eid,
              ctx.tick,
              foragingContext,
            );
            if (
              best !== tile &&
              animalCoverScore(map, best, prefs) > animalCoverScore(map, tile, prefs) + 0.1 &&
              setPathDestination(sim, motion, tile, best, `flee:${ctx.tick}`)
            ) {
              motion.fleeUntilTick = ctx.tick + townTicks(25);
              motion.nextDecisionTick = motion.fleeUntilTick + 1;
              state = setAnimalBehavior(world, eid, state, "fleeing");
            }
          }
        }
      }
      const isFleeing = motion.fleeUntilTick > ctx.tick && state.behavior === "fleeing";
      if (isFleeing) {
        advanceAlongPath(
          world,
          eid,
          motion,
          def.runSpeed * (1 + emotions.fear / 300) * speedFactor,
          map,
        );
        continue;
      }
      if (state.behavior === "fleeing" && ctx.tick >= motion.fleeUntilTick) {
        motion.fleeUntilTick = 0;
        motion.nextDecisionTick = Math.min(motion.nextDecisionTick, ctx.tick);
        state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(species));
      }

      // --- Predator chase / hunting (emotions/genes modulate eagerness, prey choice, capture, cooldown) ---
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
            const preyGenome = world.hasEntity(target)
              ? world.getComponent(target, AnimalGenome)
              : undefined;
            const preySize =
              preyGenome !== undefined ? animalPhenotype(preyGenome, "size") : 0.5;
            const captureRadius = clamp(
              1.15 + 0.35 * (phenotypes.size - 0.5) - 0.25 * (preySize - 0.5),
              0.75,
              1.75,
            );
            if (dist <= captureRadius) {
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
              const satietyGain = HUNT_SATIETY_RESTORE * (0.7 + 0.6 * preySize);
              lifecycle = {
                ...lifecycle,
                satiety: Math.min(ANIMAL_SATIETY_MAX, lifecycle.satiety + satietyGain),
                starveTicks: 0,
              };
              world.setComponent(eid, AnimalLifecycle, lifecycle);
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
                motion.repathTick = ctx.tick + townTicks(10);
                if (!setPathDestination(sim, motion, tile, targetTile, `prey:${target}`)) {
                  giveUp = true;
                }
              }
              if (!giveUp) {
                state = setAnimalBehavior(world, eid, state, "hunting");
                const aggression = emotions.anger >= ANIMAL_HIGH_ANGER_THRESHOLD ? 1.1 : 1;
                advanceAlongPath(world, eid, motion, def.runSpeed * aggression * speedFactor, map);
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
          lifecycle.satiety < 80 &&
          (motion.lastHuntDay !== clock.day || lifecycle.satiety < 30) &&
          (!def.nocturnalHunter || huntingTime)
        ) {
          motion.nextHuntCheckTick = ctx.tick + HUNT_CHECK_INTERVAL + townTicks(eid % 19);
          const hungry = lifecycle.satiety < 55;
          const willingThreshold =
            emotions.anger >= ANIMAL_HIGH_ANGER_THRESHOLD || hungry ? 65 : 30;
          const willing =
            hash32(sim.seed, eid, clock.day, ctx.tick, 733) % 100 < willingThreshold;
          if (willing) {
            const huntRadius = def.huntRadius + (hungry ? 4 : 0);
            const prey = findPrey(world, eid, transform, def.prey, huntRadius, prefs, emotions);
            if (prey !== null) {
              const preyTransform = world.getTransform(prey);
              if (preyTransform) {
                const preyTile = tileOfPosition(map, preyTransform.x, preyTransform.y);
                if (setPathDestination(sim, motion, tile, preyTile, `prey:${prey}`)) {
                  motion.targetEid = prey;
                  motion.targetTile = preyTile;
                  motion.repathTick = ctx.tick + townTicks(10);
                  state = setAnimalBehavior(world, eid, state, "hunting");
                  advanceAlongPath(world, eid, motion, def.runSpeed * speedFactor, map);
                  continue;
                }
              }
            }
          }
        }
      }

      // --- Shared base behavior: patch arrival, depletion-triggered switch, bouts ---
      const moveLabel = behaviorLabelForBase(species, "move");
      const forageLabel = behaviorLabelForBase(species, "forage");
      const pet = isPetSpecies(species);
      const scavenging = pet && lifecycle.satiety < PET_SCAVENGE_SATIETY_THRESHOLD;
      const activelyForages = isForagingSpecies(species) && (!pet || scavenging);
      const preferredForageBiome = (FORAGE_BIOMES as readonly string[]).includes(prefs.favoriteBiome)
        ? (prefs.favoriteBiome as ForageBiome)
        : null;
      const livestockPasturePreference =
        species === "cow" || species === "sheep" || species === "horse";

      let movingToForage =
        motion.destKey !== null && motion.destKey.startsWith("forage:") && motion.destTile !== null;
      if (movingToForage) {
        const arrived = motion.destTile === tile || isAtDestination(motion);
        if (arrived) {
          clearDestination(motion);
          movingToForage = false;
          motion.nextForageSearchTick = 0;
          motion.nextDecisionTick = Math.max(
            motion.nextDecisionTick,
            ctx.tick + liveAnimalBoutTicks(strategy.boutLegacyTicks.forage),
          );
          state = setAnimalBehavior(world, eid, state, forageLabel);
        }
      }

      // Depletion-triggered patch switch: a hungry forager on a local patch
      // below its species+heritable threshold immediately paths to a nearby
      // live richer tile (after a failed-search backoff); on arrival it resumes
      // its species forage label.
      if (
        !movingToForage &&
        activelyForages &&
        state.behavior !== "sleeping" &&
        state.behavior !== "fleeing" &&
        state.behavior !== "hunting" &&
        ctx.tick >= (motion.nextForageSearchTick ?? 0)
      ) {
        const patchRatio = localForagePatchRatio(map, eco, species, tile, strategy.patchRadius);
        if (
          patchRatio <= strategy.depletionThreshold &&
          lifecycle.satiety < strategy.satietyTarget
        ) {
          const candidate = findNearbyLiveForageTile(map, eco, species, tile, strategy, {
            homeTile: anchorTile,
            homeRangeRadius: info.wild ? 0 : SPECIES_FORAGE_DEFS[species].homeRangeRadius,
            allowed: animalForageTileAllowed(map, species),
            preferredBiome: preferredForageBiome,
            strictPreferredBiome: livestockPasturePreference,
            currentRatio: patchRatio,
            seed: sim.seed,
            eid,
            tick: ctx.tick,
          });
          let routed = false;
          if (
            candidate !== null &&
            candidate.tile !== tile &&
            setPathDestination(sim, motion, tile, candidate.tile, `forage:${eid}:${ctx.tick}`)
          ) {
            routed = true;
            movingToForage = true;
            motion.nextForageSearchTick = 0;
            motion.nextDecisionTick = ctx.tick + liveAnimalBoutTicks(strategy.boutLegacyTicks.move);
            state = setAnimalBehavior(world, eid, state, moveLabel);
          }
          if (!routed) {
            motion.nextForageSearchTick =
              ctx.tick + animalForageSearchBackoffTicks(strategy);
          }
        }
      }

      // --- Normal decision on bout expiry (shared weighted activity budget) ---
      const arrivedAtDestination =
        motion.destTile !== null && !movingToForage && isAtDestination(motion);
      if (arrivedAtDestination) {
        // Don't keep a "moving" label standing still after arrival; decide the
        // next action immediately (move fallback / rest / forage).
        motion.nextDecisionTick = Math.min(motion.nextDecisionTick, ctx.tick);
      }
      const activePath = motion.destTile !== null && !isAtDestination(motion);
      if (ctx.tick >= motion.nextDecisionTick) {
        if (movingToForage || activePath) {
          // Keep walking to the chosen destination; do not re-roll mid-path.
          motion.nextDecisionTick = ctx.tick + liveAnimalBoutTicks(strategy.boutLegacyTicks.move);
        } else {
          if (motion.destTile !== null) clearDestination(motion);
          let dest: number | null = null;
          let behavior: AnimalBehavior = state.behavior;
          let clear = false;
          let handled = false;
          let nextLegacyBout = strategy.boutLegacyTicks.move;
          let pathKind: "forage" | "social" | "wander" | null = null;
          const restBehavior: AnimalBehavior =
            !cycleActive && (species === "cat" || species === "bird" || species === "dog")
              ? "sleeping"
              : behaviorLabelForBase(species, "rest");

          if (species === "dog") {
            const owner =
              info.ownerResidentId !== null ? residentById.get(info.ownerResidentId) : undefined;
            const night = !cycleActive;
            if (owner && !night) {
              const dist = Math.hypot(owner.x - transform.x, owner.y - transform.y);
              if (dist > 2.2) {
                dest = tileOfPosition(map, owner.x, owner.y);
                behavior = "following";
                nextLegacyBout = strategy.boutLegacyTicks.social;
                pathKind = "social";
                handled = true;
              }
            }
          }

          if (!handled && lifecycle.ageTicks < lifecycle.maturityTicks) {
            const motherId = genome.parentIds[0];
            if (motherId !== null && world.hasEntity(motherId)) {
              const motherTr = world.getTransform(motherId);
              if (motherTr) {
                const dist = Math.hypot(motherTr.x - transform.x, motherTr.y - transform.y);
                if (dist > 2.2) {
                  dest = tileOfPosition(map, motherTr.x, motherTr.y);
                  behavior = "following";
                  nextLegacyBout = strategy.boutLegacyTicks.social;
                  pathKind = "social";
                  handled = true;
                }
              }
            }
          }

          // Hungry predators roam toward the nearest available prey (then hunt
          // once it enters huntRadius / a chase trigger fires).
          if (!handled && def.prey.length > 0 && lifecycle.satiety < 65) {
            let nearestPreyEid: EntityId | null = null;
            let nearestPreyDist = Infinity;
            let nearestPreyTile: number | null = null;
            for (const otherEid of world.query(AnimalInfo)) {
              if (otherEid === eid) continue;
              const otherInfo = world.getComponent(otherEid, AnimalInfo);
              if (otherInfo === undefined || !def.prey.includes(otherInfo.species)) continue;
              const otherTr = world.getTransform(otherEid);
              if (!otherTr) continue;
              const d = Math.hypot(otherTr.x - transform.x, otherTr.y - transform.y);
              if (
                d < nearestPreyDist - 1e-9 ||
                (Math.abs(d - nearestPreyDist) <= 1e-9 &&
                  (nearestPreyEid === null || otherEid < nearestPreyEid))
              ) {
                nearestPreyDist = d;
                nearestPreyEid = otherEid;
                nearestPreyTile = tileOfPosition(map, otherTr.x, otherTr.y);
              }
            }
            if (nearestPreyTile !== null && nearestPreyDist > 1.5) {
              dest = nearestPreyTile;
              behavior = moveLabel;
              nextLegacyBout = strategy.boutLegacyTicks.move;
              pathKind = "wander";
              handled = true;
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
            const weightForage = activelyForages
              ? strategy.activityWeights.forage *
                (lifecycle.satiety < strategy.hungerThreshold
                  ? 2.4
                  : lifecycle.satiety >= strategy.satietyTarget
                    ? 0.15
                    : 1)
              : 0;
            const weightRest =
              strategy.activityWeights.rest *
              (lifecycle.satiety >= strategy.satietyTarget
                ? 1.7
                : lifecycle.satiety < strategy.hungerThreshold
                  ? 0.5
                  : 1) *
              (0.6 + restChance / 120);
            const weightMove = strategy.activityWeights.move * (cycleActive ? 1 : 0.7);
            const weightSocial =
              strategy.activityWeights.social *
              (0.7 + 0.6 * (clamp(prefs.sociability, 0, 100) / 100));
            const totalWeight = weightForage + weightRest + weightMove + weightSocial;
            const roll =
              totalWeight > 0
                ? ((hash32(sim.seed, eid, ctx.tick, 406) >>> 0) / 4294967296) * totalWeight
                : 0;
            let chosen: "forage" | "rest" | "move" | "social" = "move";
            if (roll < weightForage) chosen = "forage";
            else if (roll < weightForage + weightRest) chosen = "rest";
            else if (roll < weightForage + weightRest + weightMove) chosen = "move";
            else if (totalWeight > 0) chosen = "social";

            if (chosen === "rest") {
              behavior = restBehavior;
              nextLegacyBout = strategy.boutLegacyTicks.rest;
              const wantsCover =
                badWeather && !isBadWeather(prefs.favoriteWeather) && !atCover;
              if (wantsCover) {
                const candidates = candidateTilesForAnimal(
                  map,
                  species,
                  eid,
                  prefs,
                  emotions,
                  anchorTile,
                  tile,
                  ctx.tick,
                  sim.seed,
                  eco,
                );
                const best = selectBestAnimalCandidate(
                  map,
                  candidates,
                  prefs,
                  emotions,
                  {
                    currentTile: tile,
                    homeTile: anchorTile,
                    weather: weatherKind,
                    cycleActive,
                    sameSpecies: sameSpeciesPoints,
                  },
                  sim.seed,
                  eid,
                  ctx.tick,
                  foragingContext,
                );
                if (
                  best !== tile &&
                  animalCoverScore(map, best, prefs) > animalCoverScore(map, tile, prefs)
                ) {
                  dest = best;
                } else {
                  clear = true;
                }
              } else {
                clear = true;
              }
            } else if (chosen === "forage") {
              behavior = forageLabel;
              nextLegacyBout = strategy.boutLegacyTicks.forage;
              const patchRatio = localForagePatchRatio(map, eco, species, tile, strategy.patchRadius);
              if (
                patchRatio <= strategy.depletionThreshold &&
                lifecycle.satiety < strategy.satietyTarget
              ) {
                if (ctx.tick >= (motion.nextForageSearchTick ?? 0)) {
                  const candidate = findNearbyLiveForageTile(map, eco, species, tile, strategy, {
                    homeTile: anchorTile,
                    homeRangeRadius: info.wild ? 0 : SPECIES_FORAGE_DEFS[species].homeRangeRadius,
                    allowed: animalForageTileAllowed(map, species),
                    preferredBiome: preferredForageBiome,
                    strictPreferredBiome: livestockPasturePreference,
                    currentRatio: patchRatio,
                    seed: sim.seed,
                    eid,
                    tick: ctx.tick,
                  });
                  if (candidate !== null && candidate.tile !== tile) {
                    dest = candidate.tile;
                    behavior = moveLabel;
                    nextLegacyBout = strategy.boutLegacyTicks.move;
                    pathKind = "forage";
                  } else {
                    clear = true;
                    motion.nextForageSearchTick =
                      ctx.tick + animalForageSearchBackoffTicks(strategy);
                  }
                } else {
                  clear = true;
                }
              } else {
                clear = true;
              }
            } else if (chosen === "social") {
              const candidates = candidateTilesForAnimal(
                map,
                species,
                eid,
                prefs,
                emotions,
                anchorTile,
                tile,
                ctx.tick,
                sim.seed,
                eco,
              );
              const best = selectBestAnimalCandidate(
                map,
                candidates,
                prefs,
                emotions,
                {
                  currentTile: tile,
                  homeTile: anchorTile,
                  weather: weatherKind,
                  cycleActive,
                  sameSpecies: sameSpeciesPoints,
                },
                sim.seed,
                eid,
                ctx.tick,
                foragingContext,
              );
              if (best !== tile) {
                dest = best;
                pathKind = "social";
              } else {
                clear = true;
              }
              behavior = behaviorLabelForBase(species, "social");
              nextLegacyBout = strategy.boutLegacyTicks.social;
            } else {
              const candidates = candidateTilesForAnimal(
                map,
                species,
                eid,
                prefs,
                emotions,
                anchorTile,
                tile,
                ctx.tick,
                sim.seed,
                eco,
              );
              const best = selectBestAnimalCandidate(
                map,
                candidates,
                prefs,
                emotions,
                {
                  currentTile: tile,
                  homeTile: anchorTile,
                  weather: weatherKind,
                  cycleActive,
                  sameSpecies: sameSpeciesPoints,
                },
                sim.seed,
                eid,
                ctx.tick,
                foragingContext,
              );
              if (best !== tile) {
                dest = best;
                pathKind = "wander";
                behavior = moveLabel;
                nextLegacyBout = strategy.boutLegacyTicks.move;
              } else {
                const walkTile = pickNearbyWalkableMoveTile(
                  map,
                  tile,
                  sim.seed,
                  eid,
                  ctx.tick,
                  anchorTile,
                  info.wild ? 0 : SPECIES_FORAGE_DEFS[species].homeRangeRadius,
                  livestockPasturePreference
                    ? (candidateTile) =>
                        !info.wild && map.tiles[candidateTile] === TILE_PASTURE
                    : undefined,
                );
                if (walkTile !== null) {
                  dest = walkTile;
                  pathKind = "wander";
                  behavior = moveLabel;
                  nextLegacyBout = strategy.boutLegacyTicks.move;
                } else if (activelyForages && lifecycle.satiety < strategy.satietyTarget) {
                  clear = true;
                  behavior = forageLabel;
                  nextLegacyBout = strategy.boutLegacyTicks.forage;
                } else {
                  clear = true;
                  behavior = restBehavior;
                  nextLegacyBout = strategy.boutLegacyTicks.rest;
                }
              }
            }
          }

          if (clear) {
            clearDestination(motion);
          } else if (dest !== null && dest !== tile) {
            const prefix = pathKind ?? (behavior === "following" ? "social" : "wander");
            const pathSet = setPathDestination(sim, motion, tile, dest, `${prefix}:${eid}:${ctx.tick}`);
            if (!pathSet) {
              clearDestination(motion);
              if (pathKind === "forage") {
                motion.nextForageSearchTick =
                  ctx.tick + animalForageSearchBackoffTicks(strategy);
              }
              if (behavior === moveLabel) {
                if (activelyForages && lifecycle.satiety < strategy.satietyTarget) {
                  behavior = forageLabel;
                  nextLegacyBout = strategy.boutLegacyTicks.forage;
                } else {
                  behavior = restBehavior;
                  nextLegacyBout = strategy.boutLegacyTicks.rest;
                }
              } else if (
                behavior === behaviorLabelForBase(species, "social") &&
                species !== "dog" &&
                species !== "cat"
              ) {
                behavior = restBehavior;
                nextLegacyBout = strategy.boutLegacyTicks.rest;
              }
            }
          } else if (dest !== null && dest === tile) {
            clearDestination(motion);
          }
          state = setAnimalBehavior(world, eid, state, behavior);
          motion.nextDecisionTick = ctx.tick + liveAnimalBoutTicks(nextLegacyBout);
        }
      }

      advanceAlongPath(world, eid, motion, def.walkSpeed * speedFactor, map);
    }

    if (forageDirty) {
      world.setComponent(worldEid, TownForage, { ...forage });
    }
    if (ecoDirty) {
      world.setComponent(worldEid, TownEcology, { ...eco });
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
      if (world.hasComponent(eid, VisitorIndoor)) continue;
      const intent = world.getComponent(eid, VisitorIntent);
      const transform = world.getTransform(eid);
      if (!intent || !transform) continue;
      const length = Math.hypot(intent.dx, intent.dy);
      if (length < 1e-6) continue;
      const scale = Math.min(1, length);
      const vWorldEid = getWorldEntity(world);
      const vHydroEco = world.getComponent(vWorldEid, TownEcology);
      const hydroFactor = movementSpeedFactor(world, sim.map, vHydroEco, eid);
      const step = (intent.run === true ? VISITOR_RUN_STEP : VISITOR_WALK_STEP) * scale * hydroFactor;
      const dx = (intent.dx / length) * step;
      const dy = (intent.dy / length) * step;
      if (canStandAt(sim.map, transform.x + dx, transform.y + dy, VISITOR_RADIUS)) {
        world.updateTransform(eid, {
          x: roundTownCoord(transform.x + dx),
          y: roundTownCoord(transform.y + dy),
          space: TOWN_SPACE,
        });
      } else if (canStandAt(sim.map, transform.x + dx, transform.y, VISITOR_RADIUS)) {
        world.updateTransform(eid, {
          x: roundTownCoord(transform.x + dx),
          y: roundTownCoord(transform.y),
          space: TOWN_SPACE,
        });
      } else if (canStandAt(sim.map, transform.x, transform.y + dy, VISITOR_RADIUS)) {
        world.updateTransform(eid, {
          x: roundTownCoord(transform.x),
          y: roundTownCoord(transform.y + dy),
          space: TOWN_SPACE,
        });
      }
    }
  };
}

/** Build the ordered town system list for a simulation configuration. */
export function createTownSystems(sim: TownSim): readonly System[] {
  return [
    createConstructionMapSyncSystem(sim),
    createClockSystem(sim),
    createHazardsSystem(sim),
    createEcologySystem(sim),
    createHumanLifecycleSystem(sim),
    createHealthSystem(sim),
    createSocietySystem(sim),
    createSecuritySystem(sim),
    createAiPlanSystem(),
    createResidentSystem(sim),
    createEconomySystem(sim),
    createInteriorsSystem(sim),
    createConstructionSystem(sim),
    createAnimalSystem(sim),
    createVisitorSystem(sim),
    createWorkSystem(sim),
    createExposureSystem(sim),
  ];
}
