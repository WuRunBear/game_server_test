import type { Action, EntityView, PlayerView, Scenario } from "../src/contracts.js";
import { createCooperation, type CooperationSave } from "./cooperation.js";
import { MIN_GRASS, type EcologySave } from "./ecology.js";
import { CYCLE } from "./environment.js";
import { bounded, fields } from "./survival.js";
import { CELL, wilds } from "./wilds.js";

const DECIDE = 200, WALK = 40, FINISH = DECIDE + WALK;
const STAMINA = 3;
const results = ["none", "rested", "ok", "depleted", "fled", "trapped"] as const;

interface Ranger {
  cell: number; // Last settled cell. Position en route is derived from the clock.
  energy: number;
  plan: number | "rest" | null;
  last: typeof results[number];
}

interface OriginalSave {
  version: 1;
  ecology: EcologySave;
  ranger: Ranger;
}
export interface OutpostSave extends Omit<OriginalSave, "version"> {
  version: 2;
  cooperation: CooperationSave;
}

const cols = wilds.size / CELL;
function center(i: number): PlayerView {
  return { id: "ranger-1", x: (i % cols + 0.5) * CELL, y: (Math.floor(i / cols) + 0.5) * CELL };
}

function create({ worldId = "outpost", tick, saved, playerIds }: Parameters<Scenario["create"]>[0]) {
  const data = saved as OriginalSave | OutpostSave | undefined;
  if (data !== undefined && (!fields(data, "version", "ecology", "ranger", ...(data?.version === 2 ? ["cooperation"] : [])) ||
      (data.version !== 1 && data.version !== 2) || (data.version === 2 && !data.cooperation) ||
      ![4, 5, 6, 7, 8].includes(data.ecology?.version) || !fields(data.ranger, "cell", "energy", "plan", "last"))) {
    throw new Error("Invalid outpost save");
  }
  const base = wilds.create({ worldId, tick, playerIds, ...(data && { saved: data.ecology }) });
  const ranger: Ranger = data ? { ...data.ranger } : {
    cell: (cols + 1) * Math.floor(cols / 2), energy: STAMINA, plan: null, last: "none",
  };
  const phase = () => tick % CYCLE;
  const day = () => Math.floor(tick / CYCLE);
  const local = () => base.nearby(center(ranger.cell), CELL);
  // Only fire and terrain determine the escape route. Both are fixed until the next dawn.
  function escapeRoute() {
    const area = local();
    if (area.find(h => h.id === "h" + ranger.cell)?.burnAge !== 1) return;
    const safe = area.find(h => h.burnAge !== 1);
    return safe ? Number(safe.id.slice(1)) : ranger.cell;
  }

  const land = (i: number) => bounded(i, 0, cols * cols - 1) && base.personal("ranger-1", center(i)).terrain === "land";
  if (!land(ranger.cell) || !bounded(ranger.energy, 0, STAMINA) || !results.includes(ranger.last)) {
    throw new Error("Invalid ranger");
  }
  let escape = phase() < FINISH ? escapeRoute() : undefined;
  const plan = ranger.plan;
  // The player may have cut the grass after a valid order. Check grass again on arrival.
  if (phase() >= FINISH || escape !== undefined) {
    if (plan !== null) throw new Error("Unexpected ranger plan");
  } else if (plan === null) {
    if (phase() >= DECIDE) throw new Error("Missing ranger plan");
  } else if (plan !== "rest" && (!ranger.energy || !Number.isSafeInteger(plan) ||
      !local().some(h => h.id === "h" + plan && h.burnAge !== 1))) {
    throw new Error("Invalid ranger plan");
  }
  const cooperation = createCooperation(playerIds, day(), land, data?.version === 2 ? data.cooperation : undefined);
  if (cooperation.target !== undefined) {
    // After finishing, the ranger can be one more cell away than when the offer was made.
    const radius = phase() < FINISH ? CELL : 2 * CELL;
    const site = base.nearby(center(ranger.cell), radius).find(h => h.id === "h" + cooperation.target);
    if (!site || site.burnAge === 1 || escape !== undefined || (phase() < FINISH && !ranger.energy) ||
        (data?.version === 2 && data.cooperation.offer?.witnessed && site.grass !== 0)) {
      throw new Error("Invalid cooperation site");
    }
  }

  function choices() {
    if (!ranger.energy) return [];
    return local().filter(h => h.burnAge !== 1 && h.grass >= MIN_GRASS)
      .map(({ id, grass, canopy, moisture, rabbits }) => ({ id, grass, canopy, moisture, rabbits }));
  }

  function observe(onlyOffers = false) {
    if (phase() >= DECIDE || ranger.plan !== null || escape !== undefined) return;
    const offer = cooperation.observation();
    if (onlyOffers && !offer) return;
    const options = choices();
    if (!options.length) return;
    return { day: day(), season: base.view().season, cell: "h" + ranger.cell,
      energy: ranger.energy, last: ranger.last, options, ...(offer && { offer }) };
  }

  function submit(forDay: number, answer: unknown) {
    const view = observe();
    if (!view || forDay !== view.day || !answer || typeof answer !== "object") return false;
    const { action, target } = answer as Record<string, unknown>;
    if (action === "rest" && fields(answer, "action")) ranger.plan = "rest";
    else if (action === "clear" && fields(answer, "action", "target") && typeof target === "string" &&
        view.options.some(h => h.id === target)) ranger.plan = Number(target.slice(1));
    else return false;
    return true;
  }

  function position() {
    const from = center(ranger.cell);
    const target = escape ?? ranger.plan;
    if (typeof target !== "number") return from;
    const to = center(target);
    const t = Math.max(0, Math.min(1, (phase() - (escape === undefined ? DECIDE : 0)) / WALK));
    return { id: from.id, x: from.x + t * (to.x - from.x), y: from.y + t * (to.y - from.y) };
  }

  function act(now: number, player: PlayerView, action: Action) {
    const here = position();
    const visible = Math.hypot(here.x - player.x, here.y - player.y) <= base.viewRadius;
    if (action.name === "offer") {
      if (!action.target || action.item !== undefined) return "invalid_target";
      if (!visible || base.personal(player.id, player).cellId !== action.target) return "too_far";
      if (phase() >= DECIDE || ranger.plan !== null || escape !== undefined) return "busy";
      const options = choices();
      if (options.length < 2 || !options.some(h => h.id === action.target)) return "unavailable";
      return cooperation.propose(player.id, Number(action.target.slice(1)));
    }
    const code = base.act(now, player, action);
    if (action.name === "clear" && code === "ok" && visible && action.target) cooperation.witnessed(player.id, action.target);
    return code;
  }

  const completedPlan = () => ranger.last === "ok" || ranger.last === "depleted" ? ranger.cell : "rest";
  function personal(id: string, player?: PlayerView) {
    const choice = phase() < FINISH ? ranger.plan : completedPlan();
    return { ...base.personal(id, player), ...cooperation.personal(id, day(), choice) };
  }

  function localPlan() {
    const options = choices().sort((a, b) => (b.grass - b.moisture) - (a.grass - a.moisture));
    let best = options[0];
    if (cooperation.target !== undefined) {
      const target = "h" + cooperation.target;
      // Normally leave the promised plot to our partner. An unconfirmed shift changes tomorrow's choice.
      const preferred = cooperation.needsCheck(day())
        ? options.find(h => h.id === target) : options.find(h => h.id !== target);
      best = preferred ?? best;
    }
    return best ? Number(best.id.slice(1)) : "rest";
  }

  function finish() {
    if (escape !== undefined) {
      ranger.last = escape === ranger.cell ? "trapped" : "fled";
      ranger.cell = escape;
      escape = undefined;
    } else if (typeof ranger.plan === "number") {
      const code = base.act(tick, position(), { seq: 1, name: "clear", target: "h" + ranger.plan });
      if (code !== "ok" && code !== "depleted") throw new Error("Unreachable ranger target");
      ranger.cell = ranger.plan;
      ranger.energy--;
      ranger.last = code;
    } else {
      ranger.energy = Math.min(STAMINA, ranger.energy + 1);
      ranger.last = "rested";
    }
    ranger.plan = null;
  }

  // Online stepping and downtime visit exactly the same events. No model call during catch-up.
  function advanceEmpty(from: number, to: number) {
    if (tick !== from || !Number.isSafeInteger(to) || to < from) throw new Error("Invalid outpost interval");
    while (tick < to) {
      const offset = phase();
      const boundary = offset < DECIDE ? DECIDE : offset < FINISH ? FINISH : CYCLE;
      const next = Math.min(to, tick + (boundary - offset));
      base.advanceEmpty(tick, next);
      tick = next;
      if (phase() === 0) {
        cooperation.closeDay(day() - 1, completedPlan());
        escape = escapeRoute();
      }
      if (phase() === DECIDE && escape === undefined && ranger.plan === null) {
        ranger.plan = localPlan();
      }
      if (phase() === FINISH) finish();
    }
  }

  function activity() {
    if (escape === ranger.cell) return "trapped";
    if (escape !== undefined) return phase() < WALK ? "fleeing" : "safe";
    if (phase() < DECIDE) return "watching";
    if (phase() >= FINISH) return "idle";
    if (ranger.plan === "rest") return "resting";
    return ranger.plan === ranger.cell ? "working" : "walking";
  }

  function nearby(observer: PlayerView, radius: number) {
    const rows: EntityView[] = base.nearby(observer, radius);
    const here = position();
    if (Math.hypot(here.x - observer.x, here.y - observer.y) <= radius) {
      const body = { ...here, kind: "ranger", activity: activity(), last: ranger.last };
      rows.push(body);
    }
    return rows;
  }

  return { ...base, act, personal, observe, submit, nearby, step: (next: number) => advanceEmpty(tick, next), advanceEmpty,
    save: (): OutpostSave => ({ version: 2, ecology: base.save(), ranger: { ...ranger }, cooperation: cooperation.save() }) };
}

export const outpost = { id: "outpost", size: wilds.size, create } satisfies Scenario;
