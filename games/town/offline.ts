/**
 * Coarse closed-form offline evolution for the town.
 *
 * Tradeoff (documented in docs/town.md): while offline the clock and weather
 * advance to `toTick`, expired AI directives are removed, and transient motion
 * paths/runtime scratch are dropped so the next tick re-plans cleanly. Resident
 * needs/positions, animal aging/movement/satiety/foraging and biomass regrowth
 * pause (no per-tick replay); pregnancy/cooldown remaining ticks are shifted to
 * the resume tick and TownForage.lastRegrowthDay is moved to the new day so no
 * backlog births/regrowth explode on resume. No events are emitted.
 * Deterministic and stateless apart from the closed-form tick->clock and
 * tick->weather mappings.
 */
import type { World } from "../../src/core/world.js";
import type { OfflineAdvanceContext } from "../../src/game/definition.js";
import {
  AnimalInfo,
  AnimalLifecycle,
  AnimalMotion,
  ResidentDirective,
  ResidentFamily,
  ResidentGenome,
  ResidentInfo,
  ResidentLifecycle,
  ResidentMemory,
  ResidentMotion,
  ResidentPreferences,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownDemography,
  TownEcology,
  TownForage,
  TownRuntime,
  TownWeather,
} from "./components.js";
import {
  HUMAN_LIFECYCLE_MINUTE,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  weatherForTick,
} from "./content.js";
import { getWorldEntity, patchResidentState } from "./helpers.js";
import { OFFLINE_MAX_AGED_DAYS, offlineAgeMemory } from "./memory.js";
import { offlineAgeRelationships } from "./relationships.js";
import { offlineAgeSkills } from "./skills.js";
import { advanceTownEconomyOffline } from "./economy.js";
import { advanceTownInteriorsOffline } from "./interiors.js";
import { advanceTownInteractionOffline } from "./interaction.js";
import { advanceTownWorkOffline } from "./work.js";
import { advanceTownEcologyOffline } from "./ecology.js";
import { advanceTownHazardsOffline } from "./hazards.js";
import { advanceTownHealthOffline } from "./health.js";
import { advanceTownSecurityOffline } from "./security.js";

export function advanceTownOffline(
  world: World,
  context: OfflineAdvanceContext,
  seed: number,
): void {
  const worldEid = getWorldEntity(world);
  const clock = clockForTick(context.toTick);
  world.setComponent(worldEid, TownClock, clock);
  world.setComponent(worldEid, TownWeather, { kind: weatherForTick(context.toTick, seed) });
  // Season/hazard state syncs conservatively to the resume clock (no events,
  // no stats, no crop/forage stress offline); health/security advance bounded.
  advanceTownHazardsOffline(world, seed, context.fromTick, context.toTick);
  advanceTownHealthOffline(world, seed, context.fromTick, context.toTick);
  advanceTownSecurityOffline(world, seed, context.fromTick, context.toTick);
  // Drop transient runtime (event budget/cooldown scratch); no catch-up
  // reproduction or restock runs on resume.
  if (world.hasComponent(worldEid, TownRuntime)) {
    world.removeComponent(worldEid, TownRuntime);
  }
  // Human daily lifecycle pauses offline: keep biological day aligned with the
  // resume clock so the next daily processing happens at the next 06:00
  // boundary (no backlog aging/marriages/births/deaths burst on resume).
  const demography = world.getComponent(worldEid, TownDemography);
  if (demography !== undefined) {
    const resumedDay =
      clock.minuteOfDay >= HUMAN_LIFECYCLE_MINUTE ? clock.day : Math.max(1, clock.day - 1);
    if (resumedDay > demography.lastLifecycleDay) {
      world.setComponent(worldEid, TownDemography, {
        ...demography,
        lastLifecycleDay: resumedDay,
      });
    }
  }
  // Local ecology pauses while offline: freeze soil/plant/litter arrays and
  // align day markers to the resume day (no regrowth/decomposition backlog).
  if (world.hasComponent(worldEid, TownEcology)) {
    advanceTownEcologyOffline(world, clock.day);
  } else {
    const forage = world.getComponent(worldEid, TownForage);
    if (forage !== undefined) {
      const biomes = {} as typeof forage.biomes;
      for (const key of Object.keys(forage.biomes) as Array<keyof typeof forage.biomes>) {
        const pool = forage.biomes[key];
        biomes[key] = { biomass: pool.biomass, capacity: pool.capacity };
      }
      world.setComponent(worldEid, TownForage, { lastRegrowthDay: clock.day, biomes });
    }
  }

  const elapsedDays = Math.max(
    0,
    Math.floor((context.toTick - context.fromTick) / TOWN_TICKS_PER_DAY),
  );
  const socialDays = Math.min(elapsedDays, OFFLINE_MAX_AGED_DAYS);

  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    const directive = world.getComponent(eid, ResidentDirective);
    if (directive !== undefined && directive.untilTick <= context.toTick) {
      world.removeComponent(eid, ResidentDirective);
      const state = world.getComponent(eid, ResidentState);
      if (state && state.brain !== "bt") {
        patchResidentState(world, eid, state, { brain: "bt" });
      }
    }
    if (world.hasComponent(eid, ResidentMotion)) {
      world.removeComponent(eid, ResidentMotion);
    }
    const lifecycle = world.getComponent(eid, ResidentLifecycle);
    if (lifecycle !== undefined) {
      const remainingCooldown = Math.max(
        0,
        lifecycle.reproductionCooldownUntilTick - context.fromTick,
      );
      const nextCooldown = context.toTick + remainingCooldown;
      const pregnancy =
        lifecycle.pregnancy !== null
          ? {
              ...lifecycle.pregnancy,
              dueTick:
                context.toTick +
                Math.max(0, lifecycle.pregnancy.dueTick - context.fromTick),
              conceivedTick:
                context.toTick +
                Math.max(0, lifecycle.pregnancy.conceivedTick - context.fromTick),
            }
          : null;
      if (
        nextCooldown !== lifecycle.reproductionCooldownUntilTick ||
        pregnancy !== lifecycle.pregnancy
      ) {
        world.setComponent(eid, ResidentLifecycle, {
          ...lifecycle,
          reproductionCooldownUntilTick: nextCooldown,
          pregnancy,
        });
      }
    }
    const family = world.getComponent(eid, ResidentFamily);
    if (family !== undefined && family.courtshipStartTick !== null) {
      const elapsedSinceStart = Math.max(0, context.fromTick - family.courtshipStartTick);
      world.setComponent(eid, ResidentFamily, {
        ...family,
        courtshipStartTick: context.toTick - elapsedSinceStart,
      });
    }
    if (socialDays > 0 && info !== undefined) {
      const memory = world.getComponent(eid, ResidentMemory);
      if (memory !== undefined) {
        const aged = offlineAgeMemory(memory, context.toTick, clock.day, socialDays);
        if (aged !== memory) world.setComponent(eid, ResidentMemory, aged);
      }
      const relationships = world.getComponent(eid, ResidentRelationships);
      if (relationships !== undefined) {
        const aged = offlineAgeRelationships(relationships, clock.day, socialDays);
        if (aged.relationships !== relationships) {
          world.setComponent(eid, ResidentRelationships, aged.relationships);
        }
      }
      const skills = world.getComponent(eid, ResidentSkills);
      if (skills !== undefined) {
        const aged = offlineAgeSkills(
          skills,
          {
            info,
            prefs: world.getComponent(eid, ResidentPreferences) ?? null,
            genome: world.getComponent(eid, ResidentGenome) ?? null,
          },
          socialDays,
        );
        if (aged !== skills) world.setComponent(eid, ResidentSkills, aged);
      }
    }
  }
  // Bounded offline economy: capped crops/production/consumption days, no
  // wages/taxes/prices/trade, no events and TownStats unchanged.
  advanceTownEconomyOffline(world, seed, context.fromTick, context.toTick);
  // Bounded offline housing: capped decay/cleaning and at most one
  // treasury-funded overcrowded-home upgrade (conserved, no wallet/stats/events).
  advanceTownInteriorsOffline(world, seed, context.fromTick, context.toTick);
  // Bounded offline visitor interaction: visitor profiles/quests preserved,
  // resident visitor bonds decay a small capped amount, no stats/events.
  advanceTownInteractionOffline(world, { fromTick: context.fromTick, toTick: context.toTick });
  // Timed actions are interrupted by offline skipping (no stale reward).
  advanceTownWorkOffline(world, context.toTick);
  for (const eid of world.query(AnimalInfo)) {
    if (world.hasComponent(eid, AnimalMotion)) {
      world.removeComponent(eid, AnimalMotion);
    }
    const lifecycle = world.getComponent(eid, AnimalLifecycle);
    if (lifecycle !== undefined) {
      // Pause pregnancy/cooldown timers by shifting remaining ticks to toTick.
      const remainingCooldown = Math.max(0, lifecycle.reproductionCooldownUntilTick - context.fromTick);
      const nextCooldown = context.toTick + remainingCooldown;
      const pregnancy =
        lifecycle.pregnancy !== null
          ? {
              ...lifecycle.pregnancy,
              dueTick:
                context.toTick + Math.max(0, lifecycle.pregnancy.dueTick - context.fromTick),
              conceivedTick:
                context.toTick + Math.max(0, lifecycle.pregnancy.conceivedTick - context.fromTick),
            }
          : null;
      if (
        nextCooldown !== lifecycle.reproductionCooldownUntilTick ||
        pregnancy !== lifecycle.pregnancy
      ) {
        world.setComponent(eid, AnimalLifecycle, {
          ...lifecycle,
          reproductionCooldownUntilTick: nextCooldown,
          pregnancy,
        });
      }
    }
  }
}
