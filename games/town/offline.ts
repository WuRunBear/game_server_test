/**
 * Coarse closed-form offline evolution for the town.
 *
 * Tradeoff (documented in docs/town.md): while offline the clock and weather
 * advance to `toTick`, expired AI directives are removed, and transient motion
 * paths/runtime scratch are dropped so the next tick re-plans cleanly. Resident
 * needs/positions and animal movement pause (no per-tick replay). No events are
 * emitted. Deterministic and stateless apart from the closed-form tick->clock
 * and tick->weather mappings.
 */
import type { World } from "../../src/core/world.js";
import type { OfflineAdvanceContext } from "../../src/game/definition.js";
import {
  AnimalInfo,
  AnimalMotion,
  ResidentDirective,
  ResidentInfo,
  ResidentMotion,
  ResidentState,
  TownClock,
  TownRuntime,
  TownWeather,
} from "./components.js";
import { clockForTick, weatherForTick } from "./content.js";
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
  // Drop transient runtime so the next online tick initializes lastRestockDay
  // to the current day (no catch-up restock burst after offline restores).
  if (world.hasComponent(worldEid, TownRuntime)) {
    world.removeComponent(worldEid, TownRuntime);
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
  }
  for (const eid of world.query(AnimalInfo)) {
    if (world.hasComponent(eid, AnimalMotion)) {
      world.removeComponent(eid, AnimalMotion);
    }
  }
}
