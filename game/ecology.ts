import { bounded, fields } from "./survival.js";

export type Cell = [elevation: number, moisture: number, grass: number, rabbits: number];
type Events = { rain: number; births: number; deaths: number; moves: number };
export interface EcologySave {
  version: 1;
  seed: number;
  cols: number;
  day: number;
  events: Events;
  cells: Cell[];
}

// Each draw belongs to a particular place and day. Observers never consume randomness.
function draw(seed: number, day: number, index: number) {
  let n = seed ^ Math.imul(day, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca77);
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}

const seasons = [
  { name: "雨季", rain: 17, heat: 5 },
  { name: "暖季", rain: 10, heat: 7 },
  { name: "旱季", rain: 2, heat: 10 },
  { name: "回雨季", rain: 12, heat: 6 },
].map(s => Object.freeze(s));

export function climate(day: number) {
  // Day zero is the initial survey. Day one records the first full day of rain.
  return seasons[Math.floor(Math.max(0, day - 1) / 10) % seasons.length]!;
}

function initial(seed: number, cols: number, i: number): Cell {
  const x = ((i % cols) + 0.5) / cols * 2 - 1;
  const y = (Math.floor(i / cols) + 0.5) / cols * 2 - 1;
  const phase = seed % 100 / 16;
  const ridge = 12 * Math.sin(6 * x + 3 * y + phase) + 9 * Math.cos(10 * y - 2 * x - phase);
  const height = Math.round(86 - 105 * (x * x + 1.15 * y * y) + ridge);
  if (height <= 0) return [0, 0, 0, 0];
  const n = draw(seed, 0, i);
  const grass = 22 + n % 45;
  return [Math.min(100, height), 24 + (n >>> 8) % 33, grass, n % 5 === 0 ? 2 + (n >>> 16) % 5 : 0];
}

function check(saved: EcologySave, seed: number, cols: number, day: number, initial: Cell[]) {
  if (!fields(saved, "version", "seed", "cols", "day", "events", "cells") || saved.version !== 1 ||
      saved.seed !== seed || saved.cols !== cols || saved.day !== day ||
      !Array.isArray(saved.cells) || saved.cells.length !== initial.length ||
      !fields(saved.events, "rain", "births", "deaths", "moves") ||
      !bounded(saved.events.rain, 0, 100) || !bounded(saved.events.births, 0, initial.length) ||
      !bounded(saved.events.deaths, 0, initial.length * 100) || !bounded(saved.events.moves, 0, initial.length * 100)) {
    throw new Error("Invalid ecology save");
  }
  for (let i = 0; i < initial.length; i++) {
    const row = saved.cells[i];
    if (!Array.isArray(row) || row.length !== 4 || row[0] !== initial[i]![0] ||
        !bounded(row[1], 0, row[0] ? 100 : 0) || !bounded(row[2], 0, row[0] ? 100 : 0) ||
        !bounded(row[3], 0, row[0] ? 100 : 0)) throw new Error("Invalid ecology cell");
  }
}

// Store only daily state. Reconstruct the drainage graph and other scratch space on load.
export function createEcology(seed: number, cols: number, day: number, saved?: object) {
  const cells = Array.from({ length: cols * cols }, (_, i) => initial(seed, cols, i));
  let events: Events = { rain: 0, births: 0, deaths: 0, moves: 0 };
  if (saved !== undefined) {
    const state = saved as EcologySave;
    check(state, seed, cols, day, cells);
    events = { ...state.events };
    for (let i = 0; i < cells.length; i++) cells[i] = [...state.cells[i]!];
  }

  const land: { i: number; x: number; y: number; drain: number; neighbours: number[] }[] = [];
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i]![0]) continue;
    const x = i % cols, y = Math.floor(i / cols);
    const adjacent = [];
    if (x > 0) adjacent.push(i - 1);
    if (x + 1 < cols) adjacent.push(i + 1);
    if (y > 0) adjacent.push(i - cols);
    if (y + 1 < cols) adjacent.push(i + cols);
    const drain = adjacent.reduce((low, j) => cells[j]![0] < cells[low]![0] ? j : low, i);
    land.push({ i, x, y, drain, neighbours: adjacent.filter(j => cells[j]![0] > 0) });
  }
  const runoff = new Int32Array(cells.length);
  const migration = new Int32Array(cells.length);

  function advanceDay() {
    day++;
    const { rain, heat } = climate(day);
    const front = draw(seed, day, -1);
    const center = front % cols;
    let rainfall = 0, births = 0, deaths = 0, moves = 0;
    runoff.fill(0);
    migration.fill(0);

    // Rain crosses the island in bands. Water travels at most one slope per day.
    for (const { i, x, y, drain } of land) {
      const cell = cells[i]!;
      const distance = Math.abs((front & 256 ? x : y) - center) / cols;
      const local = Math.round(rain * (1.2 - distance + cell[0] / 250) * (0.6 + (front >>> 16) % 9 / 10));
      rainfall += local;
      const water = Math.max(0, cell[1] + local - heat + Math.floor(cell[0] / 25));
      const flow = drain === i ? 0 : Math.floor(Math.max(0, water - 55) / 3);
      cell[1] = water - flow;
      if (cells[drain]![0]) runoff[drain]! += flow;
    }

    // Growth uses soil water. Each animal needs one unit of grass per day.
    for (const { i } of land) {
      const cell = cells[i]!;
      const water = Math.min(100, cell[1] + runoff[i]!);
      const growth = water < 20 ? -Math.ceil((20 - water) / 3) : Math.ceil((100 - cell[2]) * water / 550);
      cell[1] = Math.max(0, water - Math.ceil(Math.max(0, growth) / 3));
      const available = Math.max(0, cell[2] + growth);
      const hungry = Math.max(0, cell[3] - available);
      cell[2] = Math.max(0, available - cell[3]);
      const roll = draw(seed, day, i);
      const lost = Math.min(cell[3], Math.floor((hungry * 24 + cell[3] * 3 + roll % 100) / 100));
      cell[3] -= lost;
      deaths += lost;
      if (cell[3] >= 2 && cell[3] < 12 && cell[2] > 35 && water >= 25 && (roll >>> 10) % 4 === 0) {
        cell[3]++;
        births++;
      }
    }

    // Decide against the same post-feeding state, then transfer each group once.
    const score = (j: number) => cells[j]![2] - 4 * cells[j]![3];
    for (const { i, neighbours } of land) {
      const count = cells[i]![3];
      if (!count) continue;
      const best = neighbours.reduce((a, b) => score(b) > score(a) ? b : a, i);
      if (score(best) - score(i) < 16) continue;
      const leaving = Math.min(Math.ceil(count / 3), 100 - cells[best]![3] - migration[best]!);
      migration[i]! -= leaving;
      migration[best]! += leaving;
      moves += leaving;
    }
    for (const { i } of land) cells[i]![3] += migration[i]!;
    events = { rain: Math.round(rainfall / land.length), births, deaths, moves };
  }

  return {
    advanceTo(target: number) {
      if (!Number.isSafeInteger(target) || target < day) throw new Error("Invalid ecology day");
      while (day < target) advanceDay();
    },
    view: () => ({ day, season: climate(day).name, ...events }),
    cell: (i: number): Readonly<Cell> => cells[i]!,
    save: (): EcologySave => ({ version: 1, seed, cols, day, events: { ...events }, cells: cells.map(c => [...c]) }),
  };
}
