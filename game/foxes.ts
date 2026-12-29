import { draw } from "./environment.js";
import { FOUNDER_NUTRIENTS, FOX_CAPACITY, type Consumers, type Prey } from "./consumers.js";
import type { Woodland } from "./forest.js";
import type { Cell, Terrain } from "./habitat.js";
import { bounded, fields } from "./survival.js";

export interface Fox {
  id: number;
  cell: number;
  age: number;
  energy: number;
  nutrients: number;
}

export interface FoxSave {
  foxes: Fox[];
  nextFoxId: number;
}

export function foxDiagnostics() {
  return {
    oldAge: 0, starved: 0, hunts: 0,
    immature: 0, tired: 0, lowNutrients: 0, firebound: 0, skipped: 0, noMate: 0, noDen: 0, lowPrey: 0, births: 0,
  };
}
export type FoxDiagnostics = ReturnType<typeof foxDiagnostics>;

const LIFESPAN = 120;
const MATURE = 12;
const DAILY_COST = 8;
const MOVE_COST = 2;
const BREED_ENERGY = 76;
const CUB_SHARE = 2;

// Set up founders only for new islands and pre-predator saves. An empty pack stays empty.
function founders(seed: number, cells: Cell[], land: Terrain[]): FoxSave {
  const candidates = land.filter(({ i }) => cells[i]![3] > 0 && cells[i]![4] <= 20)
    .map(({ i }) => ({ i, rank: draw(seed ^ 0x43fb, 0, i) }))
    .sort((a, b) => a.rank - b.rank);
  const foxes = candidates.slice(0, Math.ceil(land.length / 24)).map(({ i, rank }, n) => ({
    id: n + 1, cell: i, age: MATURE + rank % 45, energy: 65 + (rank >>> 9) % 26, nutrients: FOUNDER_NUTRIENTS,
  }));
  return { foxes, nextFoxId: foxes.length + 1 };
}

export function createFoxes(seed: number, cells: Cell[], land: Terrain[], consumers: Consumers,
                            saved?: FoxSave, seekMates = true, huntVoles = true) {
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
    if (!fields(f, "id", "age", "energy", "cell", "nutrients") || !bounded(f.nutrients, 1, FOX_CAPACITY) ||
        !bounded(f.id, (foxes.at(-1)?.id ?? 0) + 1, nextFoxId - 1) ||
        !bounded(f.age, 0, LIFESPAN - 1) || !bounded(f.energy, 1, 100) ||
        !bounded(f.cell, 0, cells.length - 1) || !terrain[f.cell] || occupied[f.cell]) {
      throw new Error("Invalid ecology fox");
    }
    const copy = { ...f };
    foxes.push(copy);
    occupied[f.cell] = copy;
  }

  // At a distance use visible abundance. At the hunting site compare expected
  // energy from one attempt, including concealment and local body condition.
  const voleCount = (i: number) => huntVoles ? consumers.voles.countAt(i) : 0;
  const food = (i: number) => cells[i]![3] + voleCount(i) / 2;
  function target(i: number, canopy: number): { kind: Prey; chance: number } {
    const [, , grass, rabbits, water] = cells[i]!;
    const voles = voleCount(i);
    const cover = Math.floor(water / 2) + Math.floor(canopy / 12);
    const rabbitChance = Math.max(0, Math.min(90, 14 + 13 * rabbits) - Math.floor(grass / 6) - cover);
    const voleChance = Math.max(0, Math.min(90, 18 + 10 * voles) - Math.floor(grass / 4) - cover);
    const fromVole = voles && (!rabbits ||
      voleChance * consumers.voles.mealEnergy(i) > rabbitChance * consumers.rabbits.mealEnergy(i));
    return fromVole ? { kind: "vole", chance: voleChance } : { kind: "rabbit", chance: rabbitChance };
  }

  function advance(day: number, woods?: Woodland, stats?: FoxDiagnostics) {
    let kills = 0, voleKills = 0, foxMoves = 0, foxBirths = 0;
    const before = foxes.length;
    // All individuals choose from the same morning map. A tied destination belongs
    // to the fox with the best daily draw. Others stay and hunt at home.
    const claims = new Map<number, { fox: Fox; priority: number }>();
    const burning = (i: number) => woods?.burnAge[i] === 1;
    const score = (i: number) => burning(i) ? -Infinity : 10 * food(i) - cells[i]![4];
    // Update every age before any fox reads its neighbours. Only well-fed adults
    // can afford to walk without hunting and still have enough energy to breed.
    for (const fox of foxes) fox.age++;
    const available = (f: Fox) => f.age >= MATURE && f.age < LIFESPAN &&
      f.energy >= BREED_ENERGY + DAILY_COST + MOVE_COST && f.nutrients > CUB_SHARE && !burning(f.cell);
    const nearMate = (i: number, fox: Fox) => terrain[i]!.neighbours.some(j => {
      const other = occupied[j];
      return other && other !== fox && available(other);
    });
    for (const fox of foxes) {
      if (fox.age >= LIFESPAN) continue;
      const rank = draw(seed ^ 0x573a, day, fox.id);
      const options = terrain[fox.cell]!.neighbours;
      let best = fox.cell;
      const seeking = seekMates && available(fox);
      let besideMate = seeking && nearMate(best, fox);
      for (let n = 0; n < options.length; n++) {
        const i = options[(n + rank) % options.length]!;
        if (occupied[i] || burning(i)) continue;
        const candidate = seeking && nearMate(i, fox);
        if (besideMate && !candidate) continue;
        if (candidate !== besideMate || score(i) > score(best) ||
            (best === fox.cell && !food(best) && score(i) === score(best))) {
          best = i;
          besideMate = candidate;
        }
      }
      if (best !== fox.cell && rank > (claims.get(best)?.priority ?? -1)) {
        claims.set(best, { fox, priority: rank });
      }
    }
    for (const [i, { fox }] of claims) {
      occupied[fox.cell] = undefined;
      fox.cell = i;
      occupied[i] = fox;
      foxMoves++;
    }

    foxes = foxes.filter(fox => {
      const cost = DAILY_COST + (claims.get(fox.cell)?.fox === fox ? MOVE_COST : 0);
      let caught: Prey | undefined;
      if (!burning(fox.cell) && fox.age < LIFESPAN && fox.energy - cost < BREED_ENERGY && food(fox.cell)) {
        if (stats) stats.hunts++;
        const prey = target(fox.cell, woods?.canopy[fox.cell] ?? 0);
        if (draw(seed ^ 0x37ab, day, fox.id) % 100 < prey.chance) {
          caught = prey.kind;
          if (caught === "vole") voleKills++;
          else kills++;
        }
      }
      consumers.feedFox(fox.cell, fox, cost, caught);
      if (fox.energy > 0 && fox.age < LIFESPAN) return true;
      consumers.foxDeath(fox.cell, fox);
      if (stats) stats[fox.age >= LIFESPAN ? "oldAge" : "starved"]++;
      occupied[fox.cell] = undefined;
      return false;
    });
    const foxDeaths = before - foxes.length;

    // A pair transfers energy to one cub on adjacent dry ground. Neither parent
    // can breed twice that day. Newborns first move and feed on the next day.
    const blocked = (f: Fox) => f.age < MATURE ? "immature" : f.energy < BREED_ENERGY ? "tired"
      : f.nutrients <= CUB_SHARE ? "lowNutrients" : burning(f.cell) ? "firebound" : undefined;
    const adults = foxes.length;
    for (let n = 0; n < adults; n++) {
      const fox = foxes[n]!;
      // Count each initiator's turn once. An earlier mate may now be too tired.
      const reason = blocked(fox);
      if (reason) {
        if (stats) stats[reason]++;
        continue;
      }
      if (nextFoxId >= Number.MAX_SAFE_INTEGER || draw(seed ^ 0x8d91, day, fox.id) % 100 >= 25) {
        if (stats) stats.skipped++;
        continue;
      }
      const neighbours = terrain[fox.cell]!.neighbours;
      const mate = neighbours.map(i => occupied[i]).find(f => f && !blocked(f));
      if (!mate) {
        if (stats) stats.noMate++;
        continue;
      }
      let hasSite = false;
      const den = neighbours.find(i => {
        if (occupied[i] || woods?.burnAge[i] || cells[i]![4] > 10 || food(i) < 2) return false;
        hasSite = true;
        let prey = 0, mouths = 1;
        for (const j of territories[i]!) {
          prey += food(j);
          if (occupied[j]) mouths++;
        }
        return prey >= mouths * 7;
      });
      if (den === undefined) {
        if (stats) stats[hasSite ? "lowPrey" : "noDen"]++;
        continue;
      }
      fox.energy -= 25;
      mate.energy -= 25;
      fox.nutrients -= CUB_SHARE;
      mate.nutrients -= CUB_SHARE;
      const cub = { id: nextFoxId++, cell: den, age: 0, energy: 50, nutrients: 2 * CUB_SHARE };
      foxes.push(cub);
      occupied[den] = cub;
      foxBirths++;
    }
    if (stats) stats.births += foxBirths;
    return { kills, voleKills, foxBirths, foxDeaths, foxMoves };
  }

  return {
    advance,
    present: (i: number) => !!occupied[i],
    count: () => foxes.length,
    at(i: number) {
      const f = occupied[i];
      return f ? { id: f.id, age: f.age, energy: f.energy, nutrients: f.nutrients } : null;
    },
    save: (): FoxSave => ({ nextFoxId, foxes: foxes.map(f => ({ ...f })) }),
  };
}
