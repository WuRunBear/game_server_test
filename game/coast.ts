import type { PlayerView } from "../src/contracts.js";
import { CYCLE, tideAt } from "./environment.js";
import { bounded, fields, near } from "./survival.js";
import { BAG_LIMITS } from "./items.js";

export const SITE = Object.freeze({ id: "crabs", x: 206, y: 415, capacity: 3 });
const TIDE = CYCLE / 2;
const HALF_WINDOW = 120;

// The first window straddles tick zero, so its start is -120.
function windowStart(tick: number): number {
  return Math.floor((tick + HALF_WINDOW) / TIDE) * TIDE - HALF_WINDOW;
}

function animals(tick: number, remaining: number) {
  const phase = 2 * Math.PI * (tick % TIDE) / TIDE;
  const retreat = 34 * tideAt(tick).level ** 2;
  return Array.from({ length: remaining }, (_, i) => ({
    x: SITE.x - retreat + 5 * Math.sin(3 * phase + 2 * i),
    y: SITE.y + 9 * (i - 1) + 2 * Math.cos(2 * phase + 2 * i),
  }));
}

export function createCoast(tick: number, saved?: object) {
  const state = (saved === undefined ? { remaining: SITE.capacity } : saved) as { remaining: number };
  if (!Number.isSafeInteger(tick) || tick < 0 || !fields(state, "remaining") ||
      !bounded(state.remaining, 0, SITE.capacity)) {
    throw new Error("Invalid island crab stock");
  }
  let { remaining } = state;

  return {
    advance(from: number, to: number): void {
      if (to <= from || remaining === SITE.capacity) return;
      const refills = (windowStart(to) - windowStart(from)) / TIDE;
      remaining = Math.min(SITE.capacity, remaining + refills);
    },
    view(now: number) {
      const start = windowStart(now);
      const coveredAt = start + 2 * HALF_WINDOW;
      const exposed = now < coveredAt;
      const refillAt = start + TIDE;
      return {
        ...SITE, remaining, exposed, changesAt: exposed ? coveredAt : refillAt,
        refillAt, animals: animals(now, remaining),
      };
    },
    gather(now: number, player: PlayerView, bag: { crab: number }): string {
      if (!near(player, SITE)) return "too_far";
      if (now >= windowStart(now) + 2 * HALF_WINDOW) return "high_tide";
      if (!remaining) return "depleted";
      if (bag.crab >= BAG_LIMITS.crab) return "bag_full";
      remaining--;
      bag.crab++;
      return "ok";
    },
    save() {
      return { remaining };
    },
  };
}
