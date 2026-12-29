import type { Action, Point, Scenario } from "../src/contracts.js";
import { CYCLE, weatherSeed } from "./environment.js";
import { createEcology } from "./ecology.js";

export const CELL = 100;

/** Large island. The original survival island keeps its own rules and save. */
export function createWilds(cols = 32) {
  if (!Number.isInteger(cols) || cols < 8 || cols > 128) throw new RangeError("Invalid island grid");
  const size = cols * CELL;
  const column = (n: number) => Math.min(cols - 1, Math.max(0, Math.floor(n / CELL)));
  const index = (p: Point) => column(p.y) * cols + column(p.x);

  return {
    id: "wilds",
    size,
    create({ worldId = "wilds", tick, saved }, options?: Parameters<typeof createEcology>[4]) {
      if (!Number.isSafeInteger(tick) || tick < 0) throw new Error("Invalid island tick");
      const ecology = createEcology(weatherSeed(worldId), cols, Math.floor(tick / CYCLE), saved, options);

      function advanceEmpty(from: number, to: number) {
        if (from !== tick || !Number.isSafeInteger(to) || to < from) throw new Error("Invalid island interval");
        if (Math.floor(from / CYCLE) !== Math.floor(to / CYCLE)) ecology.advanceTo(Math.floor(to / CYCLE));
        tick = to;
      }

      function workSite(p: Point, { target, item }: Action) {
        if (!target || item !== undefined) return "invalid_target";
        const i = index(p);
        if (!ecology.cell(i)[0]) return "not_on_land";
        if (target !== "h" + i) return "too_far";
        if (ecology.woodland(i).burnAge === 1) return "burning";
        return i;
      }

      return {
        viewRadius: 240,
        workSite,
        gather: ecology.gather,
        recycle: ecology.recycle,
        grassAt: (i: number) => ecology.cell(i)[2],
        burning: (i: number) => ecology.woodland(i).burnAge === 1,
        createPlayer() {},
        act(_tick: number, p: Point, action: Action) {
          if (action.name !== "clear" && action.name !== "rake") return "invalid_action";
          const i = workSite(p, action);
          if (typeof i !== "number") return i;
          return action.name === "clear" ? ecology.clear(i) : ecology.rake(i);
        },
        step: (next: number) => advanceEmpty(tick, next),
        advanceEmpty,
        view: () => ({ size, cols, ...ecology.view() }),
        save: ecology.save,
        movementScale: (_tick, p) => ecology.cell(index(p))[0] ? 1 : 0.45,
        personal(_id, p?: Point) {
          const i = p ? index(p) : -1;
          return i >= 0 && ecology.cell(i)[0]
            ? { terrain: "land", cellId: "h" + i }
            : { terrain: "sea", cellId: null };
        },
        nearby(p, radius) {
          const rows = [];
          const right = column(p.x + radius), bottom = column(p.y + radius);
          for (let row = column(p.y - radius); row <= bottom; row++) {
            for (let col = column(p.x - radius); col <= right; col++) {
              const x = (col + 0.5) * CELL, y = (row + 0.5) * CELL;
              if (Math.hypot(x - p.x, y - p.y) > radius) continue;
              const i = row * cols + col;
              const [elevation, moisture, grass, rabbits, surface] = ecology.cell(i);
              if (elevation) rows.push({ id: "h" + i, kind: "habitat", x, y, elevation, moisture, grass, rabbits,
                surface, groundCover: ecology.groundCover(i), suitability: ecology.suitability(i), fox: ecology.fox(i),
                ...ecology.woodland(i), ...ecology.soil(i), ...ecology.flow(i), ...ecology.herd(i) });
            }
          }
          return rows;
        },
      };
    },
  } satisfies Scenario;
}

export const wilds = createWilds();
