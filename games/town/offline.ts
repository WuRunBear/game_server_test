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
  ResidentInfo,
  ResidentLifecycle,
  ResidentMotion,
  ResidentState,
  TownClock,
  TownDemography,
  TownForage,
  TownRuntime,
  TownWeather,
} from "./components.js";
import { HUMAN_LIFECYCLE_MINUTE, clockForTick, weatherForTick } from "./content.js";
import { getWorldEntity, patchResidentState } from "./helpers.js";

export function advanceTownOffline(
  world: World,
  context: OfflineAdvanceContext,
  seed: number,
): void {
  const worldEid = getWorldEntity(world);
  const clock = clockForTick(context.toTick);
  world.setComponent(worldEid, TownClock, clock);
  world.setComponent(worldEid, TownWeather, { kind: weatherForTick(context.toTick, seed) });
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
  // Forage biomass and lifecycle processes pause while offline: freeze current
  // biomass and move lastRegrowthDay to the new day (no regrowth backlog).
  const forage = world.getComponent(worldEid, TownForage);
  if (forage !== undefined) {
    const biomes = {} as typeof forage.biomes;
    for (const key of Object.keys(forage.biomes) as Array<keyof typeof forage.biomes>) {
      const pool = forage.biomes[key];
      biomes[key] = { biomass: pool.biomass, capacity: pool.capacity };
    }
    world.setComponent(worldEid, TownForage, { lastRegrowthDay: clock.day, biomes });
  }

  for (const eid of world.query(ResidentInfo)) {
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
  }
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
