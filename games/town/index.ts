/**
 * Town — code-first validation game: a realistic small town with 50 residents
 * driven by a deterministic behavior tree (optionally switched per resident to
 * an external OpenAI-compatible model via `TownAIService`), plus wildlife and
 * domesticated animals, schedules, needs, weather, roads/pathfinding and AI
 * bridge hooks.
 *
 * The game definition is a closure over its deterministic simulation
 * configuration (seed, counts, generated map, place registry, pathfinder).
 * `townGame` is the default instance configured from env at module load;
 * `createTownGame(options)` builds isolated instances for tests and the future
 * headless town lab. Snapshots are portable across restarts using the same
 * configuration (seed/counts/env).
 */
import type { World } from "../../src/core/world.js";
import { defineGame } from "../../src/game/definition.js";
import type { GameContext, GameDefinition, OfflineAdvanceContext, SessionInfo } from "../../src/game/definition.js";
import {
  ALL_TOWN_COMPONENTS,
  AnimalInfo,
  ResidentInfo,
  ResidentPreferences,
  TownAIStats,
  TownClock,
  TownConstruction,
  TownCrops,
  TownDemography,
  TownEconomy,
  TownWorldMeta,
  TownForage,
  TownEcology,
  TownHazards,
  TownHealth,
  TownInteriors,
  TownRuntime,
  TownSecurity,
  TownStats,
  TownWeather,
  VisitorInfo,
  VisitorIntent,
} from "./components.js";
import {
  DEFAULT_TOWN_HUMAN_LIFECYCLE,
  MAX_TOWN_EVENTS_PER_TICK,
  buildTownContentPayload,
  clockForTick,
  weatherForTick,
  type ContentPlace,
  type ContentResident,
  type TownHumanLifecycleConfig,
} from "./content.js";
import {
  DEFAULT_DOMESTIC_COUNT,
  DEFAULT_RESIDENT_COUNT,
  DEFAULT_TOWN_SEED,
  DEFAULT_WILDLIFE_COUNT,
  MAX_DOMESTIC_COUNT,
  MAX_RESIDENT_COUNT,
  MAX_WILDLIFE_COUNT,
  TOWN_ENV,
  TOWN_MUTATION_RATE,
} from "./config.js";
import {
  buildTownMapPayload,
  generateTownMap,
  type TownMap,
} from "./map.js";
import { planAnimals, planResidents } from "./planner.js";
import {
  createTownSim,
  defaultTownAIStats,
  defaultTownStats,
  spawnAnimal,
  spawnResident,
  spawnVisitor,
  type AnimalPlan,
  type ResidentPlan,
  type TownSim,
} from "./helpers.js";
import { createTownSystems } from "./systems.js";
import { createTownCommands } from "./commands.js";
import { advanceTownOffline } from "./offline.js";
import { createInitialConstruction, syncConstructionMap } from "./construction.js";
import { dynamicHomeInteriorDefs } from "./homes.js";
import { createInitialForage } from "./lifecycle.js";
import { buildEcologyViewPayload, createInitialEcology } from "./ecology.js";
import { createInitialCrops, createInitialEconomy } from "./economy.js";
import { createInitialInteriors } from "./interiors.js";
import { ensureVisitorProfile } from "./interaction.js";
import { releaseControllerSession } from "./control.js";
import { createInitialHazards } from "./hazards.js";
import { createInitialSecurity } from "./security.js";
import type { System } from "../../src/game/definition.js";

export * from "./random.js";
export * from "./config.js";
export * from "./content.js";
export * from "./components.js";
export * from "./map.js";
export * from "./pathfinding.js";
export * from "./behavior-tree.js";
export * from "./helpers.js";
export * from "./preferences.js";
export * from "./emotions.js";
export * from "./genetics.js";
export * from "./lifecycle.js";
export * from "./ecology.js";
export * from "./foraging.js";
export * from "./homes.js";
export * from "./construction.js";
export * from "./hydrology.js";
export * from "./control.js";
export * from "./human-lifecycle.js";
export * from "./human-system.js";
export * from "./memory.js";
export * from "./relationships.js";
export * from "./skills.js";
export * from "./social-system.js";
export * from "./planner.js";
export * from "./brains.js";
export * from "./systems.js";
export * from "./commands.js";
export * from "./offline.js";
export * from "./economy.js";
export * from "./interiors.js";
export * from "./interaction.js";
export * from "./work.js";
export * from "./hazards.js";
export * from "./health.js";
export * from "./security.js";
export * from "./ai.js";
export * from "./history.js";

const gameSimRegistry = new WeakMap<GameDefinition, TownSim>();

export interface TownGameOptions {
  seed?: number;
  residentCount?: number;
  wildlifeCount?: number;
  domesticCount?: number;
  /** Per-allele mutation probability 0..1 (defaults to TOWN_MUTATION_RATE/0.05). */
  mutationRate?: number;
  /** Human lifecycle timing overrides (default from TOWN_ENV). */
  human?: Partial<TownHumanLifecycleConfig>;
}

export interface ResolvedTownGameOptions {
  seed: number;
  residentCount: number;
  wildlifeCount: number;
  domesticCount: number;
  mutationRate: number;
  human: TownHumanLifecycleConfig;
}

function validateCount(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid town ${name}: ${String(value)} (expected an integer in ${min}..${max})`);
  }
  return value;
}

function validateMutationRate(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid town mutationRate: ${String(value)} (expected a number in 0..1)`);
  }
  return value;
}

export function resolveTownGameOptions(options: TownGameOptions = {}): ResolvedTownGameOptions {
  const seed = options.seed ?? TOWN_ENV.seed;
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error(`Invalid town seed: ${String(seed)} (expected a non-negative safe integer)`);
  }
  return {
    seed,
    residentCount: validateCount(
      "residentCount",
      options.residentCount ?? TOWN_ENV.residentCount,
      1,
      MAX_RESIDENT_COUNT,
    ),
    wildlifeCount: validateCount(
      "wildlifeCount",
      options.wildlifeCount ?? TOWN_ENV.wildlifeCount,
      0,
      MAX_WILDLIFE_COUNT,
    ),
    domesticCount: validateCount(
      "domesticCount",
      options.domesticCount ?? TOWN_ENV.domesticCount,
      0,
      MAX_DOMESTIC_COUNT,
    ),
    mutationRate: validateMutationRate(options.mutationRate ?? TOWN_ENV.mutationRate),
    human: {
      lifespanDays: validateHumanDays(
        "lifespanDays",
        options.human?.lifespanDays ?? TOWN_ENV.humanLifespanDays,
        10,
        200,
      ),
      gestationDays: validateHumanDays(
        "gestationDays",
        options.human?.gestationDays ?? TOWN_ENV.gestationDays,
        1,
        30,
      ),
      childDays: validateHumanDays(
        "childDays",
        options.human?.childDays ?? TOWN_ENV.humanChildDays,
        1,
        30,
      ),
      teenDays: validateHumanDays(
        "teenDays",
        options.human?.teenDays ?? TOWN_ENV.humanTeenDays,
        1,
        30,
      ),
      courtshipDays: validateHumanDays(
        "courtshipDays",
        options.human?.courtshipDays ?? TOWN_ENV.humanCourtshipDays,
        0,
        30,
      ),
    },
  };
}

function validateHumanDays(name: string, value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid town human.${name}: ${String(value)} (expected ${min}..${max})`);
  }
  return value;
}

/**
 * Build a fresh town GameDefinition for the given configuration. All state is
 * per-world; the closure holds only immutable plans/map/pathfinder scratch.
 */
export function createTownGame(options: TownGameOptions = {}): GameDefinition {
  const resolved = resolveTownGameOptions(options);
  const map: TownMap = generateTownMap(resolved.seed);
  const sim = createTownSim(
    resolved.seed,
    map,
    {
      residents: resolved.residentCount,
      wildlife: resolved.wildlifeCount,
      domestic: resolved.domesticCount,
    },
    resolved.mutationRate,
    resolved.human,
  );
  const residentPlans: ResidentPlan[] = planResidents(sim, resolved.residentCount);
  const animalPlans: AnimalPlan[] = planAnimals(sim, residentPlans);
  const initialStats = defaultTownStats({
    residents: residentPlans.length,
    wildlife: animalPlans.filter((a) => a.info.wild).length,
    domestic: animalPlans.filter((a) => !a.info.wild).length,
  });
  const initialResidentMoney = residentPlans.reduce(
    (sum, plan) => sum + (plan.economy?.wallet ?? 0),
    0,
  );
  const initialEconomy = createInitialEconomy(
    sim,
    residentPlans.map((plan) => plan.info),
    initialResidentMoney,
  );
  const initialCrops = createInitialCrops(map, resolved.seed);
  initialStats.moneySupply = initialEconomy.initialMoney;

  const contentResidents: ContentResident[] = residentPlans.map((plan) => ({
    id: plan.info.id,
    name: plan.info.name,
    role: plan.info.role,
    ageGroup: plan.info.ageGroup,
    homeId: plan.info.homeId,
    workplaceId: plan.info.workplaceId,
    household: plan.info.household,
    favoriteSocialPlace: plan.preferences.favoriteSocialPlace,
    favoriteLeisurePlace: plan.preferences.favoriteLeisurePlace,
    favoriteMealVenue: plan.preferences.favoriteMealVenue,
    favoriteWeather: plan.preferences.favoriteWeather,
    trait: plan.preferences.trait,
    friends: [...plan.preferences.friends],
    emotionalSensitivity: plan.preferences.emotionalSensitivity,
  }));

  const systems: readonly System[] = createTownSystems(sim);
  const commands = createTownCommands(sim);
  const initialForage = createInitialForage(sim.map);

  const game = defineGame({
    id: "town",
    components: ALL_TOWN_COMPONENTS,
    systems,
    commands,
    controllerCommands: ["control"],

    onCreate(world: World): void {
      world.createEntity("world", {
        components: [
          [TownClock, clockForTick(0)],
          [TownWeather, { kind: weatherForTick(0, sim.seed) }],
          [TownHazards, createInitialHazards(sim.seed)],
          [TownHealth, { lastDailyDay: 1, lastOnsetDay: 0 }],
          [TownSecurity, createInitialSecurity(1)],
          [TownWorldMeta, { seed: sim.seed }],
          [TownForage, initialForage],
          [TownEcology, createInitialEcology(sim.map, sim.seed, initialForage)],
          [TownEconomy, initialEconomy],
          [TownConstruction, createInitialConstruction()],
          [TownCrops, initialCrops],
          [
            TownInteriors,
            createInitialInteriors(
              sim.seed,
              residentPlans.map((plan) => plan.info),
            ),
          ],
          [TownStats, { ...initialStats }],
          [
            TownDemography,
            {
              nextResidentNumber: residentPlans.length + 1,
              lastLifecycleDay: 1,
            },
          ],
          [TownAIStats, defaultTownAIStats()],
          [
            TownRuntime,
            {
              eventBudget: MAX_TOWN_EVENTS_PER_TICK,
              lastEventTick: {},
            },
          ],
        ],
      });
      for (const plan of residentPlans) {
        spawnResident(world, sim, plan);
      }
      for (const plan of animalPlans) {
        spawnAnimal(world, sim, plan);
      }
    },

    onJoin(ctx: GameContext, session: SessionInfo): void {
      // Re-apply persisted construction state before sending map/content.
      syncConstructionMap(ctx.world, sim);
      const livePlaces: ContentPlace[] = sim.map.places.map((p) => ({
        id: p.id,
        kind: p.kind,
        type: p.type,
        name: p.name,
        door: { x: p.door.x, y: p.door.y },
      }));
      ctx.emitTo(session.sessionId, "map", buildTownMapPayload(sim.map));
      // Content reflects the current living roster (births/deaths are dynamic),
      // falling back to the planned founders if components are still missing.
      const liveResidents: ContentResident[] = [];
      for (const eid of ctx.world.query(ResidentInfo)) {
        const info = ctx.world.getComponent(eid, ResidentInfo);
        const prefs = ctx.world.getComponent(eid, ResidentPreferences);
        if (!info || !prefs) continue;
        liveResidents.push({
          id: info.id,
          name: info.name,
          role: info.role,
          ageGroup: info.ageGroup,
          homeId: info.homeId,
          workplaceId: info.workplaceId,
          household: info.household,
          favoriteSocialPlace: prefs.favoriteSocialPlace,
          favoriteLeisurePlace: prefs.favoriteLeisurePlace,
          favoriteMealVenue: prefs.favoriteMealVenue,
          favoriteWeather: prefs.favoriteWeather,
          trait: prefs.trait,
          friends: [...prefs.friends],
          emotionalSensitivity: prefs.emotionalSensitivity,
        });
      }
      let liveWildlife = 0;
      let liveDomestic = 0;
      for (const eid of ctx.world.query(AnimalInfo)) {
        const animal = ctx.world.getComponent(eid, AnimalInfo);
        if (!animal) continue;
        if (animal.wild) liveWildlife += 1;
        else liveDomestic += 1;
      }
      ctx.emitTo(
        session.sessionId,
        "content",
        buildTownContentPayload(
          livePlaces,
          liveResidents.length > 0 || contentResidents.length === 0
            ? liveResidents
            : contentResidents,
          { wildlife: liveWildlife, domestic: liveDomestic },
          { extraInteriors: dynamicHomeInteriorDefs(ctx.world) },
        ),
      );
      // Read-only observers receive public map/content/ecology views and never
      // spawn or bind a visitor.
      if (session.observer === true) {
        ctx.emitTo(
          session.sessionId,
          "ecology",
          buildEcologyViewPayload(ctx.world, sim.map, sim.seed, ctx.tick),
        );
        return;
      }
      // Controller-only sessions drive residents through the `control` channel
      // and must not create a visitor entity.
      if (
        session.controller === true &&
        !(session.roles ?? []).some((role) => role === "player" || role === "admin")
      ) {
        return;
      }
      let eid = session.entityId;
      if (eid === null) {
        eid = spawnVisitor(
          ctx.world,
          sim.map,
          session.participantKey,
          countVisitors(ctx.world),
        );
        ctx.bindEntity(session.sessionId, eid);
      }
      if (ctx.world.hasComponent(eid, VisitorInfo)) {
        // First join funds the visitor wallet from the external counterparty
        // (conserved); reconnects/restores keep the existing profile untouched.
        ensureVisitorProfile(ctx.world, sim, eid, session.participantKey);
      }
    },

    onLeave(ctx: GameContext, session: SessionInfo): void {
      releaseControllerSession(ctx.world, session.sessionId);
      if (session.entityId === null) return;
      const eid = session.entityId;
      if (!ctx.world.hasEntity(eid)) return;
      if (!ctx.world.hasComponent(eid, VisitorIntent)) return;
      // Stop moving while offline; the visitor entity persists for reconnect.
      ctx.world.setComponent(eid, VisitorIntent, { dx: 0, dy: 0 });
    },

    advanceOffline(world: World, context: OfflineAdvanceContext): void {
      advanceTownOffline(world, context, sim.seed);
    },
  });
  gameSimRegistry.set(game, sim);
  return game;
}

/** Runtime TownSim closure for a game created by `createTownGame` (tests/tools). */
export function getTownSim(game: GameDefinition): TownSim | undefined {
  return gameSimRegistry.get(game);
}

function countVisitors(world: World): number {
  let count = 0;
  for (const eid of world.entityIds()) {
    if (world.getKind(eid) === "visitor") count += 1;
  }
  return count;
}

/** Default town game singleton configured from TOWN_* env at module load. */
export const townGame: GameDefinition = createTownGame();

export const TOWN_DEFAULTS = {
  seed: DEFAULT_TOWN_SEED,
  residentCount: DEFAULT_RESIDENT_COUNT,
  wildlifeCount: DEFAULT_WILDLIFE_COUNT,
  domesticCount: DEFAULT_DOMESTIC_COUNT,
  mutationRate: TOWN_MUTATION_RATE,
  human: DEFAULT_TOWN_HUMAN_LIFECYCLE,
} as const;

/** Default area-of-interest radius for town (covers the whole 128x128 map from any point; max distance < 180). */
export const TOWN_DEFAULT_VIEW_RADIUS = 192;
