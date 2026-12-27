import type { Action, PlayerView } from "../src/contracts.js";
import { CYCLE } from "./environment.js";
import { CAMP, bounded, fields, near, type Survivor } from "./survival.js";

const BURN = 800;
const COOK = 160;
const SERVINGS = 2;

interface Fire {
  litUntil: number | null;
  dawns: number;
}

interface Pot {
  readyAt: number | null;
  remaining: number;
}

function restoreFire(tick: number, saved: object): Fire {
  const fire = saved as Fire;
  if (!fields(fire, "litUntil", "dawns") || !bounded(fire.dawns, 0, Math.floor(tick / CYCLE)) ||
      (fire.litUntil !== null && !bounded(fire.litUntil, Math.max(BURN, tick + 1), tick + 2 * BURN))) {
    throw new Error("Invalid island camp");
  }
  return { ...fire };
}

function restorePot(tick: number, fire: Fire, saved: object): Pot {
  if (!fields(saved, "readyAt", "remaining")) throw new Error("Invalid island pot");
  const { readyAt, remaining } = saved as Pot;
  if (readyAt === null ? remaining !== 0 :
    !bounded(readyAt, Math.max(COOK, tick - CYCLE + 1), tick + COOK) ||
    !bounded(remaining, 1, SERVINGS) ||
    (readyAt > tick && (remaining !== SERVINGS || (fire.litUntil ?? 0) < readyAt))) {
    throw new Error("Invalid island cooking time or portions");
  }
  return { readyAt, remaining };
}

function empty(): Pot {
  return { readyAt: null, remaining: 0 };
}

export function createCamp(tick: number, savedFire?: object, savedPot?: object) {
  const fire: Fire = savedFire === undefined ? { litUntil: null, dawns: 0 } : restoreFire(tick, savedFire);
  let pot = savedPot === undefined ? empty() : restorePot(tick, fire, savedPot);

  return {
    lit: () => fire.litUntil !== null,
    advance(from: number, to: number) {
      if (fire.litUntil !== null) {
        // Count dawns in (from, to] strictly before the fire expires.
        const lastLit = Math.min(to, fire.litUntil - 1);
        fire.dawns += Math.floor(lastLit / CYCLE) - Math.floor(from / CYCLE);
        if (to >= fire.litUntil) fire.litUntil = null;
      }
      if (pot.readyAt !== null && to >= pot.readyAt + CYCLE) pot = empty();
    },
    act(now: number, player: PlayerView, { name, target }: Action, p: Survivor) {
      if (name !== "fuel" && name !== "cook" && name !== "serve") return undefined;
      if (target !== CAMP.id) return "invalid_target";
      if (!near(player, CAMP)) return "too_far";
      if (name === "fuel") {
        if (!p.wood) return "no_wood";
        const extended = (fire.litUntil ?? now) + BURN;
        if (extended - now > 2 * BURN) return "fire_full";
        p.wood--;
        fire.litUntil = extended;
      } else if (name === "cook") {
        if (pot.readyAt !== null) return "pot_busy";
        if (!p.crab) return "no_crab";
        if (fire.litUntil === null) return "fire_out";
        // No one can extinguish the fire, so the whole cooking interval is guaranteed.
        if (fire.litUntil < now + COOK) return "low_fire";
        p.crab--;
        pot = { readyAt: now + COOK, remaining: SERVINGS };
      } else {
        if (pot.readyAt === null || now < pot.readyAt) return "not_ready";
        if (p.hunger === 100) return "not_hungry";
        p.hunger = Math.min(100, p.hunger + 45);
        p.thirst = Math.min(100, p.thirst + 15);
        p.warmth = Math.min(100, p.warmth + 20);
        if (--pot.remaining === 0) pot = empty();
      }
      return "ok";
    },
    view(now: number) {
      const { readyAt } = pot;
      const stage = readyAt === null ? "empty" : now < readyAt ? "cooking" : "ready";
      return {
        camp: { ...CAMP, ...fire },
        pot: {
          stage, remaining: stage === "ready" ? pot.remaining : 0, readyAt,
          expiresAt: readyAt === null ? null : readyAt + CYCLE,
        },
      };
    },
    save() {
      return { camp: { ...fire }, pot: { ...pot } };
    },
  };
}
