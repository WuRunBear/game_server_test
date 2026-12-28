import type { Action, PlayerView } from "../src/contracts.js";
import { afterRain, rainTicks } from "./environment.js";
import { bounded, fields, near } from "./survival.js";
import { BAG_LIMITS } from "./items.js";

export const SHELTER = Object.freeze({ id: "shelter", x: 510, y: 425, required: 4, capacity: 4, radius: 32 });
export const GARDEN = Object.freeze({ id: "garden", x: 335, y: 425 });
const RAIN_PER_DRINK = 100;
const MAX_RAIN = SHELTER.capacity * RAIN_PER_DRINK;
const YIELD = 3;
const GERMINATION_RAIN = 60;
const GROWTH = 300;

interface Plot {
  plantedAt: number;
  unpicked: number;
}

interface Homestead {
  built: number;
  rain: number;
  plot: Plot | null;
}

function restore(saved: object, tick: number, seed: number): Homestead {
  if (!saved) throw new Error("Invalid island homestead");
  const { built, rain, plot } = saved as Homestead;
  if (!fields(saved, "built", "rain", "plot") || !bounded(built, 0, SHELTER.required) ||
      !bounded(rain, 0, MAX_RAIN) || (built < SHELTER.required && rain !== 0) ||
      rain > rainTicks(seed, 0, tick)) {
    throw new Error("Invalid island shelter");
  }
  if (plot !== null && (!fields(plot, "plantedAt", "unpicked") ||
      !bounded(plot.plantedAt, 0, tick) || !bounded(plot.unpicked, 1, YIELD) ||
      (plot.unpicked < YIELD && tick < sproutAt(seed, plot) + GROWTH))) {
    throw new Error("Invalid island garden");
  }
  return { built, rain, plot: plot && { ...plot } };
}

function sproutAt(seed: number, plot: Plot) {
  return afterRain(seed, plot.plantedAt, GERMINATION_RAIN);
}

/** Each world owns one communal roof, rain barrel and berry plot. */
export function createHomestead(seed: number, tick: number, saved?: object) {
  const state: Homestead = saved === undefined
    ? { built: 0, rain: 0, plot: null } : restore(saved, tick, seed);
  const complete = () => state.built === SHELTER.required;
  const water = () => Math.floor(state.rain / RAIN_PER_DRINK);

  function garden(now: number) {
    const plot = state.plot;
    const sprout = plot && sproutAt(seed, plot);
    const ripe = sprout === null ? null : sprout + GROWTH;
    const stage = sprout === null || ripe === null ? "empty" : now < sprout ? "seed" :
      now < ripe ? "growing" : "ripe";
    return { ...GARDEN, stage, sproutAt: sprout, ripeAt: ripe, remaining: plot && stage === "ripe" ? plot.unpicked : 0 };
  }

  return {
    sheltered(player: PlayerView) {
      return complete() && near(player, SHELTER, SHELTER.radius);
    },
    advance(from: number, to: number) {
      if (complete() && state.rain < MAX_RAIN) {
        state.rain = Math.min(MAX_RAIN, state.rain + rainTicks(seed, from, to));
      }
    },
    act(now: number, player: PlayerView, { name, target }: Action, bag: { wood: number; berries: number; thirst: number }) {
      if (name === "build") {
        if (target !== SHELTER.id) return "invalid_target";
        if (!near(player, SHELTER)) return "too_far";
        if (complete()) return "already_built";
        if (!bag.wood) return "no_wood";
        bag.wood--;
        state.built++;
        return "ok";
      }
      if (name === "drink" && target === SHELTER.id) {
        if (!near(player, SHELTER)) return "too_far";
        if (!water()) return "no_water";
        if (bag.thirst === 100) return "not_thirsty";
        state.rain -= RAIN_PER_DRINK;
        bag.thirst = Math.min(100, bag.thirst + 40);
        return "ok";
      }
      if (name === "plant") {
        if (target !== GARDEN.id) return "invalid_target";
        if (!near(player, GARDEN)) return "too_far";
        if (state.plot) return "occupied";
        if (!bag.berries) return "no_seed";
        bag.berries--;
        state.plot = { plantedAt: now, unpicked: YIELD };
        return "ok";
      }
      if (name === "gather" && target === GARDEN.id) {
        if (!near(player, GARDEN)) return "too_far";
        if (!state.plot || garden(now).stage !== "ripe") return "not_ripe";
        if (bag.berries >= BAG_LIMITS.berries) return "bag_full";
        bag.berries++;
        if (--state.plot.unpicked === 0) state.plot = null;
        return "ok";
      }
      return undefined;
    },
    view(now: number) {
      return {
        shelter: { ...SHELTER, built: state.built, water: water() },
        garden: garden(now),
      };
    },
    save(): Homestead {
      return { ...state, plot: state.plot && { ...state.plot } };
    },
  };
}
