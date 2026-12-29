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
  AnimalState,
  ResidentDirective,
  ResidentInfo,
  ResidentNeeds,
  ResidentState,
  TownClock,
  TownStats,
  TownWeather,
  VisitorIntent,
  type ResidentInfoComponent,
  type ResidentMotionComponent,
  type ResidentNeedsComponent,
  type ResidentStateComponent,
  type TownRuntimeComponent,
} from "./components.js";
import {
  AGE_SPEED_FACTOR,
  COLOCATED_SOCIAL_BONUS,
  DOMESTIC_SPECIES,
  FLEE_CHECK_INTERVAL,
  FLEE_DURATION_TICKS,
  HUNT_CHECK_INTERVAL,
  HUNT_EAT_TICKS,
  MAX_TOWN_EVENTS_PER_TICK,
  NEED_RATES,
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
  isSocialVenuePlace,
  weatherForTick,
  type AnimalBehavior,
  type AnimalSpecies,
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
): ResidentNeedsComponent {
  const sleeping = activity === "sleeping";
  const hungerRate = sleeping ? SLEEP_RATES.hunger : NEED_RATES.hunger;
  const thirstRate = sleeping ? SLEEP_RATES.thirst : NEED_RATES.thirst;
  let energyRate = sleeping ? SLEEP_RATES.energy : NEED_RATES.energy;
  const socialRate = sleeping ? SLEEP_RATES.social : NEED_RATES.social;
  const hygieneRate = sleeping ? SLEEP_RATES.hygiene : NEED_RATES.hygiene;
  if (!sleeping && activity === "resting") energyRate += RESTING_ENERGY_BONUS;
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
    },
  );
  if (!emitted) return;
  motion.lastSocialEventTick = ctx.tick;
  // Encounters restore social need for both participants immediately.
  boostResidentSocial(world, eid, SOCIAL_ENCOUNTER_BOOST);
  boostResidentSocial(world, otherEid, SOCIAL_ENCOUNTER_BOOST);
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
    // counts drive the co-location and company social bonuses in updateNeeds.
    const residentEids = world.query(ResidentInfo);
    const placeOccupancy = new Map<string, number>();
    for (const reid of residentEids) {
      const s = world.getComponent(reid, ResidentState);
      if (s === undefined || s.placeId === null) continue;
      if (s.activity === "commuting" || s.activity === "sleeping") continue;
      placeOccupancy.set(s.placeId, (placeOccupancy.get(s.placeId) ?? 0) + 1);
    }

    for (const eid of residentEids) {
      const info = world.getComponent(eid, ResidentInfo);
      const stateBase = world.getComponent(eid, ResidentState);
      const needsBase = world.getComponent(eid, ResidentNeeds);
      const transform = world.getTransform(eid);
      if (!info || !stateBase || !needsBase || !transform) continue;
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

      // Needs evolve every tick based on the activity held at the start.
      const selfCounted =
        state.placeId !== null &&
        state.activity !== "commuting" &&
        state.activity !== "sleeping";
      const companions =
        state.placeId === null
          ? 0
          : (placeOccupancy.get(state.placeId) ?? 0) - (selfCounted ? 1 : 0);
      let needs = updateNeeds(
        world,
        eid,
        motion,
        needsBase,
        state.activity,
        state.placeId,
        state.indoor,
        companions >= 1,
      );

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
        motion,
        directive,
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
): number {
  const map = sim.map;
  const h = hash32(sim.seed, day, k, species.length, 0x5a0);
  const fallback = map.spawn.y * map.width + map.spawn.x;
  switch (species) {
    case "deer":
    case "wolf":
      return pickRandomFrom(map.zones.eastWoodsTiles, sim.seed, day, k, h, 1) ?? fallback;
    case "fox": {
      const orchard = map.zones.orchardTiles;
      return (
        pickRandomFrom(
          orchard.length > 0 ? orchard : map.zones.grassForestTiles,
          sim.seed,
          day,
          k,
          h,
          2,
        ) ?? fallback
      );
    }
    case "rabbit":
    case "bird":
      return pickRandomFrom(map.zones.grassForestTiles, sim.seed, day, k, h, 3) ?? fallback;
    case "cow":
    case "sheep":
    case "horse":
      return pickRandomFrom(map.zones.pastureTiles, sim.seed, day, k, h, 4) ?? fallback;
    case "chicken":
      return pickRandomFrom(map.zones.yardTiles, sim.seed, day, k, h, 5) ?? fallback;
    case "dog":
    case "cat": {
      const homes = map.buildings.filter((b) => b.type === "home");
      const home = pickRandomFrom(homes, sim.seed, day, k, h, 6);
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
      let tile = restockSpeciesTile(sim, species, day, k);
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
): EntityId | null {
  const nearby = world.queryRadius(transform.space, transform.x, transform.y, radius);
  let best: EntityId | null = null;
  let bestDist = Infinity;
  for (const other of nearby) {
    if (other === eid) continue;
    const info = world.getComponent(other, AnimalInfo);
    if (!info || !prey.includes(info.species)) continue;
    const otherTransform = world.getTransform(other);
    if (!otherTransform) continue;
    const dist = Math.hypot(otherTransform.x - transform.x, otherTransform.y - transform.y);
    if (dist < bestDist) {
      bestDist = dist;
      best = other;
    }
  }
  return best;
}

export function createAnimalSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const runtime = ensureRuntime(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const map = sim.map;

    let populationDirty = false;
    // --- Daily restocking (once per in-game day) ---
    if (clock.day > runtime.lastRestockDay) {
      runtime.lastRestockDay = clock.day;
      restockAnimals(ctx, sim, world, runtime, clock.day);
      populationDirty = true;
    }

    const minute = clock.minuteOfDay;
    const huntingTime = minute >= 19 * 60 || minute < 6 * 60;

    // Resident lookup for dog owner following.
    const residentById = new Map<string, { eid: EntityId; x: number; y: number }>();
    for (const reid of world.query(ResidentInfo)) {
      const info = world.getComponent(reid, ResidentInfo);
      const tr = world.getTransform(reid);
      if (info && tr) residentById.set(info.id, { eid: reid, x: tr.x, y: tr.y });
    }

    for (const eid of world.query(AnimalInfo)) {
      const info = world.getComponent(eid, AnimalInfo);
      let state = world.getComponent(eid, AnimalState);
      const transform = world.getTransform(eid);
      if (!info || !transform) continue;
      if (!state) {
        state = { behavior: initialAnimalBehavior(info.species) };
        world.setComponent(eid, AnimalState, state);
      }
      const def = SPECIES_DEFS[info.species];
      const motion = ensureAnimalMotion(world, eid, info, map);
      const tile = tileOfPosition(map, transform.x, transform.y);

      // Busy (eating after a hunt) — stand still.
      if (motion.busyUntilTick > ctx.tick) continue;
      if (motion.busyUntilTick !== 0) {
        motion.busyUntilTick = 0;
        motion.nextDecisionTick = 0;
        state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(info.species));
      }

      // --- Prey flee check ---
      if (def.fleeRadius > 0 && ctx.tick >= motion.nextFleeCheckTick && motion.targetEid === null) {
        motion.nextFleeCheckTick = ctx.tick + FLEE_CHECK_INTERVAL + (eid % 7);
        if (ctx.tick >= motion.fleeUntilTick) {
          const threat = findThreat(
            world,
            eid,
            transform,
            def.fleeRadius,
            def.fleesPeople || info.species === "chicken",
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
                motion.fleeUntilTick = ctx.tick + FLEE_DURATION_TICKS;
                motion.nextDecisionTick = motion.fleeUntilTick + 1;
                motion.targetEid = null;
                motion.targetTile = null;
                state = setAnimalBehavior(world, eid, state, "fleeing");
              }
            }
          }
        }
      }
      const isFleeing = motion.fleeUntilTick > ctx.tick && state.behavior === "fleeing";
      if (isFleeing) {
        advanceAlongPath(world, eid, motion, def.fleeSpeed, map);
        continue;
      }
      if (state.behavior === "fleeing" && ctx.tick >= motion.fleeUntilTick) {
        motion.fleeUntilTick = 0;
        motion.nextDecisionTick = Math.min(motion.nextDecisionTick, ctx.tick);
        state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(info.species));
      }

      // --- Predator chase / hunting ---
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
              motion.huntReadyTick = ctx.tick + def.huntCooldownTicks;
              motion.busyUntilTick = ctx.tick + HUNT_EAT_TICKS;
              clearDestination(motion);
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
                advanceAlongPath(world, eid, motion, def.speed * 1.15, map);
                continue;
              }
            }
          }
          if (giveUp) {
            motion.targetEid = null;
            motion.targetTile = null;
            motion.nextDecisionTick = ctx.tick;
            clearDestination(motion);
            state = setAnimalBehavior(world, eid, state, initialAnimalBehavior(info.species));
          }
        } else if (
          ctx.tick >= motion.nextHuntCheckTick &&
          ctx.tick >= motion.huntReadyTick &&
          motion.lastHuntDay !== clock.day &&
          (!def.nocturnalHunter || huntingTime)
        ) {
          motion.nextHuntCheckTick = ctx.tick + HUNT_CHECK_INTERVAL + (eid % 19);
          const willing = hash32(sim.seed, eid, clock.day, 733) % 100 < 35;
          if (willing) {
            const prey = findPrey(world, eid, transform, def.prey, def.huntRadius);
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

      // --- Normal decision (wander / graze / rest / follow owner) ---
      if (ctx.tick >= motion.nextDecisionTick) {
        const span = Math.max(1, def.decisionMax - def.decisionMin + 1);
        motion.nextDecisionTick =
          ctx.tick + def.decisionMin + (hash32(sim.seed, eid, ctx.tick, 404) % span);
        const roll = hash32(sim.seed, eid, ctx.tick, 405) % 100;
        let dest: number | null = null;
        let behavior: AnimalBehavior = state.behavior;
        let clear = false;

        if (info.species === "dog") {
          const owner =
            info.ownerResidentId !== null ? residentById.get(info.ownerResidentId) : undefined;
          const night = minute >= 21 * 60 || minute < 6 * 60;
          if (owner && !night) {
            const dist = Math.hypot(owner.x - transform.x, owner.y - transform.y);
            if (dist > 2.2) {
              dest = tileOfPosition(map, owner.x, owner.y);
              behavior = "following";
            } else {
              behavior = "patrolling";
              if (roll < 35) clear = true;
              else dest = pickNearbyWalkable(map, motion.homeTile, 4, sim.seed, eid, ctx.tick);
            }
          } else {
            behavior = "resting";
            if (roll < 55) clear = true;
            else dest = pickNearbyWalkable(map, motion.homeTile, 3, sim.seed, eid, ctx.tick);
          }
        } else if (info.species === "cat") {
          const night = minute >= 22 * 60 || minute < 6 * 60;
          if (roll < (night ? 70 : 40)) {
            behavior = night ? "sleeping" : "resting";
            clear = true;
          } else {
            dest = pickNearbyWalkable(map, motion.homeTile, 4, sim.seed, eid, ctx.tick);
            behavior = "wandering";
          }
        } else if (info.species === "cow" || info.species === "sheep") {
          if (roll < 35) {
            behavior = "resting";
            clear = true;
          } else {
            dest = pickNearbyTileOfCode(map, tile, 4, TILE_PASTURE, sim.seed, eid, ctx.tick);
            behavior = roll < 80 ? "grazing" : "wandering";
          }
        } else if (info.species === "horse") {
          if (roll < 30) {
            behavior = "resting";
            clear = true;
          } else {
            dest = pickNearbyTileOfCode(map, tile, 5, TILE_PASTURE, sim.seed, eid, ctx.tick);
            behavior = roll < 80 ? "grazing" : "wandering";
          }
        } else if (info.species === "chicken") {
          if (roll < 25) {
            behavior = "resting";
            clear = true;
          } else {
            dest = pickNearbyWalkable(map, motion.homeTile, 3, sim.seed, eid, ctx.tick);
            behavior = "pecking";
          }
        } else if (info.species === "deer") {
          const east = map.zones.eastWoodsTiles;
          if (roll < 25 && motion.destTile !== null && isAtDestination(motion)) {
            behavior = "resting";
            clear = true;
          } else {
            dest =
              pickRandomFrom(
                east.length > 0 ? east : map.zones.grassForestTiles,
                sim.seed,
                eid,
                ctx.tick,
                5,
                6,
              ) ?? null;
            behavior = roll < 78 ? "grazing" : "wandering";
          }
        } else if (info.species === "rabbit") {
          if (roll < 25) {
            behavior = "resting";
            clear = true;
          } else {
            dest = pickNearbyWalkable(map, motion.homeTile, 5, sim.seed, eid, ctx.tick);
            behavior = "wandering";
          }
        } else if (info.species === "bird") {
          const night = minute >= 20 * 60 || minute < 5 * 60;
          if (night && roll < 55) {
            behavior = "resting";
            clear = true;
          } else {
            dest = pickNearbyWalkable(map, motion.homeTile, 9, sim.seed, eid, ctx.tick);
            behavior = "wandering";
          }
        } else if (info.species === "fox") {
          if (roll < 30) {
            behavior = "resting";
            clear = true;
          } else {
            dest = pickNearbyWalkable(map, motion.homeTile, 8, sim.seed, eid, ctx.tick);
            behavior = "wandering";
          }
        } else if (info.species === "wolf") {
          if (!huntingTime && roll < 40) {
            behavior = "resting";
            clear = true;
          } else {
            dest =
              pickRandomFrom(map.zones.eastWoodsTiles, sim.seed, eid, ctx.tick, 7, 8) ?? null;
            behavior = "wandering";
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
