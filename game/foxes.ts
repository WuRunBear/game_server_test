import { draw } from "./environment.js";
import type { Woodland } from "./forest.js";
import type { Cell, Terrain } from "./habitat.js";
import { bounded, fields } from "./survival.js";

export interface Fox {
  id: number;
  cell: number;
  age: number;
  energy: number;
}

export interface FoxSave {
  foxes: Fox[];
  nextFoxId: number;
}

const LIFESPAN = 120;
const MATURE = 12;

// Set up founders only for new islands and pre-predator saves. An empty pack stays empty.
function founders(seed: number, cells: Cell[], land: Terrain[]): FoxSave {
  const candidates = land.filter(({ i }) => cells[i]![3] > 0 && cells[i]![4] <= 20)
    .map(({ i }) => ({ i, rank: draw(seed ^ 0x43fb, 0, i) }))
    .sort((a, b) => a.rank - b.rank);
  const foxes = candidates.slice(0, Math.ceil(land.length / 24)).map(({ i, rank }, n) => ({
    id: n + 1, cell: i, age: MATURE + rank % 45, energy: 65 + (rank >>> 9) % 26,
  }));
  return { foxes, nextFoxId: foxes.length + 1 };
}

export function createFoxes(seed: number, cells: Cell[], land: Terrain[], saved?: FoxSave) {
  const terrain: Terrain[] = [];
  for (const site of land) terrain[site.i] = site;
  // Food within two land steps supports a family even when prey leave the den.
  const territories = terrain.map(({ i, neighbours }) =>
    [...new Set([i, ...neighbours, ...neighbours.flatMap(j => terrain[j]!.neighbours)])]);
  const occupied: (Fox | undefined)[] = new Array(cells.length);
  const state = saved ?? founders(seed, cells, land);
  let nextFoxId = state.nextFoxId;
  if (!bounded(nextFoxId, 1, Number.MAX_SAFE_INTEGER) || !Array.isArray(state.foxes) ||
      state.foxes.length > land.length) throw new Error("Invalid ecology foxes");
  let foxes: Fox[] = [];
  for (const f of state.foxes) {
    if (!fields(f, "id", "age", "energy", "cell") ||
        !bounded(f.id, (foxes.at(-1)?.id ?? 0) + 1, nextFoxId - 1) ||
        !bounded(f.age, 0, LIFESPAN - 1) || !bounded(f.energy, 1, 100) ||
        !bounded(f.cell, 0, cells.length - 1) || !terrain[f.cell] || occupied[f.cell]) {
      throw new Error("Invalid ecology fox");
    }
    const copy = { ...f };
    foxes.push(copy);
    occupied[f.cell] = copy;
  }

  function advance(day: number, woods?: Woodland) {
    let kills = 0, foxMoves = 0, foxBirths = 0;
    const before = foxes.length;
    // All individuals choose from the same morning map. A tied destination belongs
    // to the fox with the best daily draw. Others stay and hunt at home.
    const claims = new Map<number, { fox: Fox; priority: number }>();
    const burning = (i: number) => woods?.burnAge[i] === 1;
    const score = (i: number) => burning(i) ? -Infinity : 10 * cells[i]![3] - cells[i]![4];
    for (const fox of foxes) {
      if (++fox.age >= LIFESPAN) continue;
      const rank = draw(seed ^ 0x573a, day, fox.id);
      const options = terrain[fox.cell]!.neighbours;
      let best = fox.cell;
      for (let n = 0; n < options.length; n++) {
        const i = options[(n + rank) % options.length]!;
        if (occupied[i] || burning(i)) continue;
        if (score(i) > score(best) || (best === fox.cell && !cells[best]![3] && score(i) === score(best))) best = i;
      }
      if (best !== fox.cell && rank > (claims.get(best)?.priority ?? -1)) {
        claims.set(best, { fox, priority: rank });
      }
    }
    for (const [i, { fox }] of claims) {
      occupied[fox.cell] = undefined;
      fox.cell = i;
      occupied[i] = fox;
      fox.energy -= 2;
      foxMoves++;
    }

    foxes = foxes.filter(fox => {
      const cell = cells[fox.cell]!;
      fox.energy -= 8;
      // Dense cover shelters prey. A single successful hunt removes exactly one rabbit.
      const chance = Math.min(90, 14 + 13 * cell[3]) - Math.floor(cell[2] / 6) - Math.floor(cell[4] / 2)
        - Math.floor((woods?.canopy[fox.cell] ?? 0) / 12);
      if (!burning(fox.cell) && fox.age < LIFESPAN && fox.energy <= 75 && cell[3] &&
          draw(seed ^ 0x37ab, day, fox.id) % 100 < chance) {
        cell[3]--;
        fox.energy = Math.min(100, fox.energy + 28);
        kills++;
      }
      if (fox.energy > 0 && fox.age < LIFESPAN) return true;
      occupied[fox.cell] = undefined;
      return false;
    });
    const foxDeaths = before - foxes.length;

    // A pair transfers energy to one cub on adjacent dry ground. Neither parent
    // can breed twice that day. Newborns first move and feed on the next day.
    const ready = (f: Fox) => f.age >= MATURE && f.energy >= 76 && !burning(f.cell);
    const adults = foxes.length;
    for (let n = 0; n < adults; n++) {
      const fox = foxes[n]!;
      if (!ready(fox) || nextFoxId >= Number.MAX_SAFE_INTEGER ||
          draw(seed ^ 0x8d91, day, fox.id) % 100 >= 25) continue;
      const neighbours = terrain[fox.cell]!.neighbours;
      const mate = neighbours.map(i => occupied[i]).find(f => f && ready(f));
      if (!mate) continue;
      const den = neighbours.find(i => {
        if (occupied[i] || woods?.burnAge[i] || cells[i]![4] > 10 || cells[i]![3] < 2) return false;
        let prey = 0, mouths = 1;
        for (const j of territories[i]!) {
          prey += cells[j]![3];
          if (occupied[j]) mouths++;
        }
        return prey >= mouths * 7;
      });
      if (den === undefined) continue;
      fox.energy -= 25;
      mate.energy -= 25;
      const cub = { id: nextFoxId++, cell: den, age: 0, energy: 50 };
      foxes.push(cub);
      occupied[den] = cub;
      foxBirths++;
    }
    return { kills, foxBirths, foxDeaths, foxMoves };
  }

  return {
    advance,
    present: (i: number) => !!occupied[i],
    count: () => foxes.length,
    at(i: number) {
      const f = occupied[i];
      return f ? { id: f.id, age: f.age, energy: f.energy } : null;
    },
    save: (): FoxSave => ({ nextFoxId, foxes: foxes.map(f => ({ ...f })) }),
  };
}
