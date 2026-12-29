/**
 * Daily wildlife dynamics layered on the closed-loop vegetation ecology:
 * deterministic resource-triggered herd migration between spaces and a
 * population-level wildlife disease/epidemic model.
 *
 * All transitions are synchronous, deterministic and shared verbatim by
 * online `clockSystem` day rollovers and offline `advanceSurvivalOffline`
 * (offline ignores returned events). No wall clock, no Math.random.
 */
import type { Vec2 } from "./map.js";
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import {
  Ecology,
  EnemyBrain,
  Health,
  type DiseaseOutbreakState,
  type EcologyMigrationState,
  type NormalizedEcologyComponent,
  type SeasonName,
} from "./components.js";
import {
  boarCap,
  boarMinPerDay,
  ECOLOGY_DISEASE_AUTUMN_OUTBREAK_BONUS,
  ECOLOGY_DISEASE_BASE_OUTBREAK_CHANCE,
  ECOLOGY_DISEASE_IMMUNITY_DAYS,
  ECOLOGY_DISEASE_INITIAL_PREVALENCE,
  ECOLOGY_DISEASE_MAX_DEATHS_PER_DAY,
  ECOLOGY_DISEASE_MAX_DURATION_DAYS,
  ECOLOGY_DISEASE_MIN_POPULATION,
  ECOLOGY_DISEASE_MIN_SPECIES_FLOOR,
  ECOLOGY_DISEASE_MORTALITY_RATE,
  ECOLOGY_DISEASE_OUTBREAK_SEED,
  ECOLOGY_DISEASE_RAIN_OUTBREAK_BONUS,
  ECOLOGY_DISEASE_RECOVERY_RATE,
  ECOLOGY_DISEASE_SPECIES_SEED,
  ECOLOGY_DISEASE_STORM_OUTBREAK_BONUS,
  ECOLOGY_DISEASE_TRANSMISSION_RATE,
  ECOLOGY_DISEASE_WINTER_OUTBREAK_BONUS,
  ECOLOGY_MIGRATION_DEST_RATIO,
  ECOLOGY_MIGRATION_LANDING_RADIUS,
  ECOLOGY_MIGRATION_MAX_PER_DAY,
  ECOLOGY_MIGRATION_MIN_GRADIENT,
  ECOLOGY_MIGRATION_OVER_CAP_RATIO,
  ECOLOGY_MIGRATION_SOURCE_RATIO,
  rabbitCap,
  rabbitMinPerDay,
  scaleCount,
  seasonForDay,
} from "./content.js";
import {
  ecologyAreaScale,
  ecologyCapacity,
  ecologyWeatherForDay,
  ensureEcology,
  removeWeakestLivingSpecies,
  vegetationRatio,
} from "./ecology.js";
import {
  countLivingBoars,
  countLivingRabbits,
  makeEnemyBrain,
  roundTo3,
} from "./helpers.js";
import {
  DEFAULT_SPACE,
  hash32,
  ISLET_SPACE,
  isPositionSafeFromTide,
  isTideFloodableTile,
  isTileWalkable,
  PLAYER_RADIUS,
  resolveSpaceMap,
  SPACE_IDS,
  spawnCenter,
  TILE_FOREST,
  TILE_GRASS,
  tileAt,
  WORLD_SCALE,
} from "./map.js";

export interface MigrationEventPayload {
  day: number;
  season: SeasonName;
  kind: "rabbit" | "boar";
  count: number;
  fromSpace: string;
  toSpace: string;
  reason: "scarcity";
}

export type DiseaseEventPhase = "outbreak" | "recovered" | "ended";

export interface DiseaseEventPayload {
  day: number;
  space: string;
  phase: DiseaseEventPhase;
  kind: "rabbit" | "boar";
  infected: number;
  prevalence: number;
  population?: number;
  count?: number;
  deaths?: number;
  recovered?: number;
  durationDays?: number;
}

export interface WildlifeDynamicsResult {
  migration: MigrationEventPayload[];
  disease: DiseaseEventPayload[];
}

const MIGRATION_AVOID_DISTANCE = 1.0;
const OTHER_SPACE: Readonly<Record<string, string>> = Object.freeze({
  [DEFAULT_SPACE]: ISLET_SPACE,
  [ISLET_SPACE]: DEFAULT_SPACE,
});

/** Deterministic daily outbreak probability from day weather and season. */
export function diseaseOutbreakProbability(day: number): number {
  const weather = ecologyWeatherForDay(day);
  const season = seasonForDay(day);
  let probability = ECOLOGY_DISEASE_BASE_OUTBREAK_CHANCE;
  if (weather === "rain") probability += ECOLOGY_DISEASE_RAIN_OUTBREAK_BONUS;
  else if (weather === "storm") probability += ECOLOGY_DISEASE_STORM_OUTBREAK_BONUS;
  if (season === "autumn") probability += ECOLOGY_DISEASE_AUTUMN_OUTBREAK_BONUS;
  else if (season === "winter") probability += ECOLOGY_DISEASE_WINTER_OUTBREAK_BONUS;
  return Math.min(0.5, probability);
}

/** Deterministic [0,1) outbreak roll for a day and space. */
export function diseaseOutbreakRoll(day: number, space: string): number {
  const spaceIndex = Math.max(0, SPACE_IDS.indexOf(space));
  const normalizedDay = Number.isFinite(day) ? Math.max(1, Math.floor(day)) : 1;
  return hash32(normalizedDay, spaceIndex, ECOLOGY_DISEASE_OUTBREAK_SEED) / 4294967296;
}

function planLandingPositions(
  world: World,
  space: string,
  count: number,
): Vec2[] {
  if (count <= 0) return [];
  const map = resolveSpaceMap(space);
  const anchor = (() => {
    for (const portalEid of world.findByKind("portal")) {
      const transform = world.getTransform(portalEid);
      if (transform && transform.space === space) {
        return { x: transform.x, y: transform.y };
      }
    }
    return spawnCenter(map);
  })();
  const avoid: Vec2[] = [];
  for (const eid of world.entityIds()) {
    const transform = world.getTransform(eid);
    if (transform && transform.space === space) {
      avoid.push({ x: transform.x, y: transform.y });
    }
  }
  const clash = (x: number, y: number): boolean => {
    for (const point of avoid) {
      if (Math.hypot(x - point.x, y - point.y) < MIGRATION_AVOID_DISTANCE) return true;
    }
    return false;
  };
  const collect = (maxRadius: number): Vec2[] => {
    const candidates: Array<{ x: number; y: number; d: number }> = [];
    const minTx = Number.isFinite(maxRadius)
      ? Math.max(0, Math.floor(anchor.x - maxRadius))
      : 0;
    const maxTx = Number.isFinite(maxRadius)
      ? Math.min(map.width - 1, Math.floor(anchor.x + maxRadius))
      : map.width - 1;
    const minTy = Number.isFinite(maxRadius)
      ? Math.max(0, Math.floor(anchor.y - maxRadius))
      : 0;
    const maxTy = Number.isFinite(maxRadius)
      ? Math.min(map.height - 1, Math.floor(anchor.y + maxRadius))
      : map.height - 1;
    const radiusSq = Number.isFinite(maxRadius) ? maxRadius * maxRadius : Infinity;
    for (let ty = minTy; ty <= maxTy; ty += 1) {
      for (let tx = minTx; tx <= maxTx; tx += 1) {
        const tile = tileAt(map, tx, ty);
        if (tile !== TILE_GRASS && tile !== TILE_FOREST) continue;
        if (isTideFloodableTile(tx, ty, tile)) continue;
        if (!isTileWalkable(map, tx, ty)) continue;
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (!isPositionSafeFromTide(map, x, y, PLAYER_RADIUS)) continue;
        const d = (x - anchor.x) * (x - anchor.x) + (y - anchor.y) * (y - anchor.y);
        if (d > radiusSq) continue;
        if (clash(x, y)) continue;
        candidates.push({ x, y, d });
      }
    }
    candidates.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
    const chosen: Vec2[] = [];
    for (const candidate of candidates) {
      if (chosen.length >= count) break;
      if (clash(candidate.x, candidate.y)) continue;
      const pos = { x: candidate.x, y: candidate.y };
      chosen.push(pos);
      avoid.push(pos);
    }
    return chosen;
  };
  const radius = Math.max(6, Math.round(ECOLOGY_MIGRATION_LANDING_RADIUS * WORLD_SCALE));
  const near = collect(radius);
  if (near.length >= count) return near.slice(0, count);
  const rest = collect(Infinity);
  return [...near, ...rest].slice(0, count);
}

function runMigration(
  world: World,
  ecology: NormalizedEcologyComponent,
  day: number,
  migrationEvents: MigrationEventPayload[],
): void {
  const migration: EcologyMigrationState = ecology.migration;
  const season = seasonForDay(day);
  for (const fromSpace of SPACE_IDS) {
    const toSpace = OTHER_SPACE[fromSpace];
    if (toSpace === undefined) continue;
    const sourceCapacity = ecologyCapacity(fromSpace);
    const destCapacity = ecologyCapacity(toSpace);
    const sourceState = ecology.spaces[fromSpace];
    const destState = ecology.spaces[toSpace];
    const sourceRatio = vegetationRatio(
      sourceState?.vegetation ?? 0,
      sourceCapacity,
    );
    const destRatio = vegetationRatio(destState?.vegetation ?? 0, destCapacity);
    if (
      sourceRatio > ECOLOGY_MIGRATION_SOURCE_RATIO ||
      destRatio < ECOLOGY_MIGRATION_DEST_RATIO ||
      destRatio - sourceRatio < ECOLOGY_MIGRATION_MIN_GRADIENT
    ) {
      continue;
    }
    const maxPerSpecies = Math.max(
      1,
      scaleCount(ECOLOGY_MIGRATION_MAX_PER_DAY, ecologyAreaScale(fromSpace)),
    );
    for (const kind of ["rabbit", "boar"] as const) {
      const living =
        kind === "rabbit"
          ? countLivingRabbits(world, fromSpace)
          : countLivingBoars(world, fromSpace);
      const sourceFloor = kind === "rabbit" ? rabbitMinPerDay(fromSpace) : boarMinPerDay(fromSpace);
      const surplus = living - sourceFloor;
      if (surplus <= 0) continue;
      const destLiving =
        kind === "rabbit"
          ? countLivingRabbits(world, toSpace)
          : countLivingBoars(world, toSpace);
      const destCapKind = kind === "rabbit" ? rabbitCap(toSpace) : boarCap(toSpace);
      const destCeiling =
        destCapKind + Math.max(1, Math.round(destCapKind * ECOLOGY_MIGRATION_OVER_CAP_RATIO));
      const destinationRoom = destCeiling - destLiving;
      if (destinationRoom <= 0) continue;
      const wanted = Math.min(maxPerSpecies, surplus, destinationRoom);
      if (wanted <= 0) continue;
      const landed = planLandingPositions(world, toSpace, wanted);
      if (landed.length === 0) continue;
      // Pick deterministic living source entities (lowest entity id first).
      const sourceEntities: EntityId[] = [];
      for (const eid of world.findByKind(kind)) {
        const transform = world.getTransform(eid);
        if (!transform || transform.space !== fromSpace) continue;
        const health = world.getComponent(eid, Health);
        if (!health || typeof health.current !== "number" || health.current <= 0) continue;
        sourceEntities.push(eid);
      }
      sourceEntities.sort((a, b) => a - b);
      const moved = Math.min(sourceEntities.length, landed.length);
      for (let i = 0; i < moved; i += 1) {
        const eid = sourceEntities[i]!;
        const pos = landed[i]!;
        world.updateTransform(eid, { x: pos.x, y: pos.y, space: toSpace });
        world.setComponent(eid, EnemyBrain, makeEnemyBrain(pos.x, pos.y));
      }
      if (moved <= 0) continue;
      migration.totalOut += moved;
      migration.totalIn += moved;
      migration.events += 1;
      migration.lastSeason = season;
      const fromStats = migration.bySpace[fromSpace];
      if (fromStats) {
        migration.bySpace[fromSpace] = {
          in: fromStats.in,
          out: fromStats.out + moved,
          lastSeason: season,
        };
      }
      const toStats = migration.bySpace[toSpace];
      if (toStats) {
        migration.bySpace[toSpace] = {
          in: toStats.in + moved,
          out: toStats.out,
          lastSeason: season,
        };
      }
      migration.last = {
        day,
        season,
        kind,
        count: moved,
        fromSpace,
        toSpace,
        reason: "scarcity",
      };
      migrationEvents.push({
        day,
        season,
        kind,
        count: moved,
        fromSpace,
        toSpace,
        reason: "scarcity",
      });
    }
  }
  migration.lastDay = day;
}

function outbreakPrevalence(infected: number, population: number): number {
  if (!(population > 0) || infected <= 0) return 0;
  return roundTo3(Math.min(1, infected / population));
}

function endOutbreak(
  state: DiseaseOutbreakState,
  day: number,
  kind: "rabbit" | "boar",
  space: string,
  diseaseEvents: DiseaseEventPayload[],
): void {
  const leftover = state.infected;
  if (leftover > 0) state.recovered += leftover;
  state.active = false;
  state.infected = 0;
  state.endedDay = day;
  state.immunityDays = ECOLOGY_DISEASE_IMMUNITY_DAYS;
  diseaseEvents.push({
    day,
    space,
    phase: "ended",
    kind,
    infected: 0,
    prevalence: 0,
    population: state.population,
    deaths: state.deaths,
    recovered: state.recovered,
    durationDays: Math.max(1, day - state.startedDay + 1),
  });
}

function runDiseaseForSpace(
  world: World,
  ecology: NormalizedEcologyComponent,
  day: number,
  space: string,
  diseaseEvents: DiseaseEventPayload[],
): void {
  const current = ecology.disease[space];
  if (!current || current.lastDay === day) return;
  const state: DiseaseOutbreakState = { ...current };
  state.lastDay = day;
  const maxDeathsPerDay = Math.max(
    1,
    scaleCount(ECOLOGY_DISEASE_MAX_DEATHS_PER_DAY, ecologyAreaScale(space)),
  );
  if (!state.active) {
    if (state.immunityDays > 0) {
      state.immunityDays = Math.max(0, state.immunityDays - 1);
    }
    if (state.immunityDays === 0) {
      const rabbits = countLivingRabbits(world, space);
      const boars = countLivingBoars(world, space);
      const candidates: Array<{ kind: "rabbit" | "boar"; living: number }> = [];
      if (rabbits >= ECOLOGY_DISEASE_MIN_POPULATION) candidates.push({ kind: "rabbit", living: rabbits });
      if (boars >= ECOLOGY_DISEASE_MIN_POPULATION) candidates.push({ kind: "boar", living: boars });
      if (candidates.length > 0) {
        const probability = diseaseOutbreakProbability(day);
        const roll = diseaseOutbreakRoll(day, space);
        if (roll < probability) {
          let chosen = candidates[0]!;
          if (candidates.length > 1) {
            const spaceIndex = Math.max(0, SPACE_IDS.indexOf(space));
            const speciesRoll =
              hash32(day, spaceIndex, ECOLOGY_DISEASE_SPECIES_SEED) / 4294967296;
            chosen = speciesRoll < 0.5 ? candidates[0]! : candidates[1]!;
          }
          const maxInitial = Math.max(
            0,
            chosen.living - ECOLOGY_DISEASE_MIN_SPECIES_FLOOR,
          );
          const initial = Math.max(
            1,
            Math.min(maxInitial, Math.round(chosen.living * ECOLOGY_DISEASE_INITIAL_PREVALENCE)),
          );
          if (initial > 0 && maxInitial > 0) {
            state.active = true;
            state.kind = chosen.kind;
            state.infected = initial;
            state.peakInfected = initial;
            state.population = chosen.living;
            state.startedDay = day;
            state.endedDay = 0;
            state.outbreaks += 1;
            state.immunityDays = 0;
            diseaseEvents.push({
              day,
              space,
              phase: "outbreak",
              kind: chosen.kind,
              infected: initial,
              prevalence: outbreakPrevalence(initial, chosen.living),
              population: chosen.living,
            });
          }
        }
      }
    }
  } else if (state.kind !== null) {
    const kind = state.kind;
    const living = kind === "rabbit" ? countLivingRabbits(world, space) : countLivingBoars(world, space);
    state.population = living;
    let infected = Math.min(state.infected, living);
    if (infected <= 0 || living <= ECOLOGY_DISEASE_MIN_SPECIES_FLOOR) {
      state.infected = infected;
      endOutbreak(state, day, kind, space, diseaseEvents);
    } else {
      const newInfections = Math.min(
        Math.max(0, living - infected),
        Math.ceil(infected * ECOLOGY_DISEASE_TRANSMISSION_RATE),
      );
      infected += newInfections;
      const deathRoom = Math.max(0, living - ECOLOGY_DISEASE_MIN_SPECIES_FLOOR);
      const rawDeaths = Math.ceil(infected * ECOLOGY_DISEASE_MORTALITY_RATE);
      const deathsWanted = Math.min(rawDeaths, maxDeathsPerDay, deathRoom, infected);
      const deathsActual =
        deathsWanted > 0
          ? removeWeakestLivingSpecies(world, kind, space, deathsWanted)
          : 0;
      state.deaths += deathsActual;
      const livingAfter = Math.max(0, living - deathsActual);
      const remainingInfected = Math.max(0, infected - deathsActual);
      const recoveredToday =
        remainingInfected > 0
          ? Math.min(
              remainingInfected,
              Math.max(1, Math.ceil(remainingInfected * ECOLOGY_DISEASE_RECOVERY_RATE)),
            )
          : 0;
      state.recovered += recoveredToday;
      const infectedNext = Math.max(0, remainingInfected - recoveredToday);
      state.infected = infectedNext;
      state.population = livingAfter;
      state.peakInfected = Math.max(state.peakInfected, infected);
      if (recoveredToday > 0) {
        diseaseEvents.push({
          day,
          space,
          phase: "recovered",
          kind,
          infected: infectedNext,
          prevalence: outbreakPrevalence(infectedNext, livingAfter),
          population: livingAfter,
          count: recoveredToday,
        });
      }
      const durationDays = day - state.startedDay + 1;
      if (
        infectedNext <= 0 ||
        livingAfter <= ECOLOGY_DISEASE_MIN_SPECIES_FLOOR ||
        durationDays >= ECOLOGY_DISEASE_MAX_DURATION_DAYS
      ) {
        endOutbreak(state, day, kind, space, diseaseEvents);
      }
    }
  }
  ecology.disease[space] = state;
}

/**
 * Run one day's migration + disease phase for all spaces exactly once per day.
 * Online callers emit returned events; offline ignores them. The daily
 * scheduler marker lives in persisted `Ecology.migration.lastDay` and each
 * space's `Ecology.disease[space].lastDay`, so restoring a snapshot never
 * repeats or skips a day's transition.
 */
export function applyDailyWildlifeDynamics(
  world: World,
  worldEid: EntityId,
  day: number,
): WildlifeDynamicsResult {
  const ecology = ensureEcology(world, worldEid);
  const result: WildlifeDynamicsResult = { migration: [], disease: [] };
  let changed = false;
  if (ecology.migration.lastDay !== day) {
    runMigration(world, ecology, day, result.migration);
    changed = true;
  }
  for (const space of SPACE_IDS) {
    const state = ecology.disease[space];
    if (!state || state.lastDay === day) continue;
    runDiseaseForSpace(world, ecology, day, space, result.disease);
    changed = true;
  }
  if (changed) {
    world.setComponent(worldEid, Ecology, ecology);
  }
  return result;
}
