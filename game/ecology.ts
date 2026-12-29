import { bounded, fields } from "./survival.js";
import { groundCover, suitability, terrainOf, voleSuitability, waterDay, type Cell, type WaterOptions } from "./habitat.js";
import { draw } from "./environment.js";
import { createFoxes, type FoxDiagnostics, type FoxSave } from "./foxes.js";
import { createForest, type ForestSave } from "./forest.js";
import { GREENS } from "./foraging.js";
import { createSoil, type SoilDiagnostics, type SoilSave } from "./soil.js";
import { createConsumers, voleFounders, FOUNDER_NUTRIENTS, type HerdSave, type VoleSave } from "./consumers.js";

export type { Cell } from "./habitat.js";
export const MIN_GRASS = 15;

type RabbitEvents = { rain: number; births: number; deaths: number; moves: number };
const initialHunt = Object.freeze({ kills: 0, foxBirths: 0, foxDeaths: 0, foxMoves: 0 });
type HuntEvents = RabbitEvents & Record<keyof typeof initialHunt, number>;
type Events = HuntEvents & { ignitions: number };
const initialVoles = Object.freeze({ voleBirths: 0, voleDeaths: 0, voleMoves: 0, voleKills: 0 });
export interface EcologySave extends FoxSave, ForestSave, SoilSave, HerdSave, VoleSave {
  version: 8;
  litterOut: number[];
  seed: number;
  cols: number;
  day: number;
  events: Events & Record<keyof typeof initialVoles, number>;
  cells: Cell[];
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
  if (height <= 0) return [0, 0, 0, 0, 0];
  const n = draw(seed, 0, i);
  const grass = 22 + n % 45;
  return [Math.min(100, height), 24 + (n >>> 8) % 33, grass, n % 5 === 0 ? 2 + (n >>> 16) % 5 : 0, 0];
}

function restore(value: object, seed: number, cols: number, day: number, initial: Cell[]) {
  type Header = Pick<EcologySave, "seed" | "cols" | "day">;
  type Legacy = Header & {
    version: 1 | 2; cells: ([number, number, number, number] | Cell)[]; events: RabbitEvents;
  };
  type Previous = Header & { cells: Cell[]; nextFoxId: number; foxes: Omit<FoxSave["foxes"][number], "nutrients">[] };
  type PredatorSave = Previous & { version: 3; events: HuntEvents };
  type WoodlandSave = Previous & ForestSave & { version: 4; events: Events };
  type GroundSave = Previous & ForestSave & SoilSave & { version: 5; events: Events };
  type Reserves = Header & FoxSave & ForestSave & SoilSave & HerdSave & { version: 6; cells: Cell[]; events: Events };
  type WebSave = Omit<EcologySave, "version" | "litterOut"> & { version: 7 };
  const saved = value as Legacy | PredatorSave | WoodlandSave | GroundSave | Reserves | WebSave | EcologySave;
  const transport = saved?.version === 8;
  const web = saved?.version === 7 || saved?.version === 8;
  const consumers = saved?.version === 6 || web;
  const soil = saved?.version === 5 || consumers;
  const woodland = saved?.version === 4 || soil;
  const predators = saved?.version === 3 || woodland;
  if (!fields(saved, "version", "seed", "cols", "day", "events", "cells", ...(predators ? ["foxes", "nextFoxId"] : []),
        ...(woodland ? ["canopy", "burnAge"] : []), ...(soil ? ["nutrients", "litter"] : []),
        ...(consumers ? ["rabbitNutrients", "rabbitEnergy"] : []),
        ...(web ? ["voles", "voleNutrients", "voleEnergy"] : []), ...(transport ? ["litterOut"] : [])) ||
      (saved.version !== 1 && saved.version !== 2 && !predators) ||
      saved.seed !== seed || saved.cols !== cols || saved.day !== day ||
      !Array.isArray(saved.cells) || saved.cells.length !== initial.length ||
      !fields(saved.events, "rain", "births", "deaths", "moves", ...(predators ? Object.keys(initialHunt) : []),
        ...(woodland ? ["ignitions"] : []), ...(web ? Object.keys(initialVoles) : [])) ||
      !bounded(saved.events.rain, 0, 100) || !bounded(saved.events.births, 0, initial.length) ||
      !bounded(saved.events.deaths, 0, initial.length * 100) || !bounded(saved.events.moves, 0, initial.length * 100)) {
    throw new Error("Invalid ecology save");
  }
  if (web && (!bounded(saved.events.voleBirths, 0, initial.length) ||
      !bounded(saved.events.voleDeaths, 0, initial.length * 100) ||
      !bounded(saved.events.voleMoves, 0, initial.length * 100) ||
      !bounded(saved.events.voleKills, 0, saved.events.voleDeaths))) throw new Error("Invalid ecology vole events");
  // Since v6 the hunter might die on the day it catches its only prey.
  if (predators && (!Array.isArray(saved.foxes) || !bounded(saved.events.foxBirths, 0, saved.foxes.length) ||
      !bounded(saved.events.foxDeaths, 0, initial.length) || !bounded(saved.events.foxMoves, 0, initial.length) ||
      !bounded(saved.events.kills, 0, saved.events.deaths) ||
      saved.events.kills + (web ? saved.events.voleKills : 0) > Math.min(initial.length,
        saved.foxes.length - saved.events.foxBirths + (consumers ? saved.events.foxDeaths : 0)))) {
    throw new Error("Invalid ecology hunt");
  }
  for (let i = 0; i < initial.length; i++) {
    const row = saved.cells[i];
    if (!Array.isArray(row) || row.length !== (saved.version === 1 ? 4 : 5) || row[0] !== initial[i]![0] ||
        !bounded(row[1], 0, row[0] ? 100 : 0) || !bounded(row[2], 0, row[0] ? 100 : 0) ||
        !bounded(row[3], 0, row[0] ? 100 : 0) ||
        (row.length === 5 && !bounded(row[4], 0, row[0] ? 100 : 0))) throw new Error("Invalid ecology cell");
    initial[i] = [row[0], row[1], row[2], row[3], row.length === 5 ? row[4] : 0];
  }
  const events = predators ? saved.events : { ...saved.events, ...initialHunt };
  const pack = !predators ? undefined : consumers ? saved : {
    nextFoxId: saved.nextFoxId,
    foxes: saved.foxes.map(fox => {
      if (!fields(fox, "id", "age", "energy", "cell")) throw new Error("Invalid ecology fox");
      return { ...fox, nutrients: FOUNDER_NUTRIENTS };
    }),
  };
  return { events: { ...initialVoles, ...events, ignitions: woodland ? saved.events.ignitions : 0 },
    pack, forest: woodland ? saved : undefined, soil: soil ? saved : undefined, herds: consumers ? saved : undefined,
    rodents: web ? saved : undefined, transport: transport ? saved : undefined };
}

// Store only daily state. Reconstruct the drainage graph and other scratch space on load.
export function createEcology(seed: number, cols: number, day: number, saved?: object,
                              { wildfires = true, seekMates = true, huntVoles = true, transportLitter = true,
                                soilStats, structureFuel, ...water }:
                              WaterOptions & { wildfires?: boolean; seekMates?: boolean; huntVoles?: boolean;
                                structureFuel?: (i: number) => number;
                                transportLitter?: boolean; soilStats?: SoilDiagnostics } = {}) {
  const cells = Array.from({ length: cols * cols }, (_, i) => initial(seed, cols, i));
  const loaded = saved === undefined ? undefined : restore(saved, seed, cols, day, cells);
  let events: EcologySave["events"] = loaded?.events ??
    { rain: 0, births: 0, deaths: 0, moves: 0, ...initialHunt, ignitions: 0, ...initialVoles };
  const land = terrainOf(cells, cols);
  const soil = createSoil(cells, seed, loaded?.soil, soilStats, { transportLitter, legacy: !!loaded && !loaded.transport });
  if (loaded?.transport) soil.restoreRunoff(land, loaded.transport.litterOut);
  const forest = createForest(seed, cells, land, soil, loaded?.forest, structureFuel);
  if (!bounded(events.ignitions, 0, forest.counts().burning)) throw new Error("Invalid ecology ignitions");
  const consumers = createConsumers(cells, soil, loaded?.herds, soilStats, loaded ? loaded.rodents : voleFounders(cells, seed));
  const foxes = createFoxes(seed, cells, land, consumers, loaded?.pack, seekMates, huntVoles);
  const ratings = new Uint8Array(cells.length);
  const voleRatings = new Uint8Array(cells.length);
  const cover = new Uint8Array(cells.length);
  const outlets: (string | null)[] = [];
  const rate = (i: number) => suitability(cells[i]!, cover[i]!, forest.canopy[i], forest.burnAge[i]);
  for (const site of land) {
    cover[site.i] = site.cover;
    outlets[site.i] = site.drain === site.i ? null : cells[site.drain]![0] ? "h" + site.drain : "sea";
    ratings[site.i] = rate(site.i);
  }
  const runoff = new Int32Array(cells.length);
  const localRain = new Uint8Array(cells.length);

  // Both herds see the same vegetation after grazing. Only their own population
  // changes here, and arrivals cannot take part in a second move on the same day.
  function advanceHerd(herd: typeof consumers.rabbits, habitat: Uint8Array) {
    let births = 0, deaths = 0, moves = 0;
    const t = herd.traits;
    for (const { i } of land) {
      const count = herd.countAt(i);
      if (!count) continue;
      const rating = habitat[i]!;
      const roll = draw(seed ^ t.seedOffset, day, i);
      const risk = t.risk + Math.floor(Math.max(0, 30 - rating) / 3);
      deaths += herd.mortality(i, Math.floor((count * risk + roll % 100) / 100));
      const cell = cells[i]!;
      if (herd.countAt(i) * 2 * t.crowding < rating && rating >= 50 &&
          cell[2] >= t.grass && cell[1] >= t.moisture && (roll >>> 10) % t.birthDenominator === 0 &&
          herd.breed(i)) births++;
    }
    const score = (j: number) => forest.burnAge[j] === 1 ? -Infinity
      : habitat[j]! - t.crowding * herd.countAt(j) - (foxes.present(j) ? 16 : 0);
    for (const { i, neighbours } of land) {
      const count = herd.countAt(i);
      if (!count) continue;
      const best = neighbours.reduce((a, b) => score(b) > score(a) ? b : a, i);
      if (best === i || score(best) - score(i) < 16) continue;
      const group = forest.burnAge[i] === 1 ? count : Math.ceil(count / 3);
      moves += herd.migrate(i, best, group);
    }
    for (const { i } of land) herd.settle(i);
    return { births, deaths, moves };
  }

  function advanceDay(diagnostics?: FoxDiagnostics) {
    day++;
    const { rain, heat } = climate(day);
    const front = draw(seed, day, -1);
    const center = front % cols;

    const { rainfall } = waterDay(cells, land, runoff, day, heat, ({ i, x, y }) => {
      const distance = Math.abs((front & 256 ? x : y) - center) / cols;
      localRain[i] = Math.round(rain * (1.2 - distance + cells[i]![0] / 250) * (0.6 + (front >>> 16) % 9 / 10));
      return localRain[i]!;
    }, soil, forest.canopy, water);
    const ignitions = forest.advance(day, heat, localRain, wildfires);

    for (const { i, cover } of land) {
      consumers.feed(i, seed, day);
      ratings[i] = rate(i);
      voleRatings[i] = voleSuitability(cells[i]!, cover, forest.burnAge[i]!);
    }
    const rabbits = advanceHerd(consumers.rabbits, ratings);
    const voles = advanceHerd(consumers.voles, voleRatings);
    const hunt = foxes.advance(day, forest, diagnostics);
    events = { rain: Math.round(rainfall / land.length), ...rabbits, deaths: rabbits.deaths + hunt.kills,
      voleBirths: voles.births, voleMoves: voles.moves, voleDeaths: voles.deaths + hunt.voleKills, ...hunt, ignitions };
  }

  function ground(i: number) {
    if (!bounded(i, 0, cells.length - 1) || !cells[i]![0]) return "not_on_land";
    if (forest.burnAge[i] === 1) return "burning";
  }

  return {
    gather(i: number) {
      const error = ground(i);
      if (error) return error;
      if (!soil.gather(i, GREENS)) return "depleted";
      ratings[i] = rate(i);
      return "ok";
    },
    clear(i: number) {
      const error = ground(i);
      if (error) return error;
      if (cells[i]![2] < MIN_GRASS) return "depleted";
      soil.clear(i);
      ratings[i] = rate(i);
      return "ok";
    },
    rake: (i: number) => ground(i) ?? soil.rake(i),
    recycle: soil.recycle,
    soil: soil.at,
    groundCover: (i: number) => groundCover(cells[i]![2], soil.litterAt(i)),
    flow: (i: number) => ({ ...soil.flowAt(i), drainTo: outlets[i]! }),
    herd: consumers.at,
    advanceTo(target: number, diagnostics?: FoxDiagnostics) {
      if (!Number.isSafeInteger(target) || target < day) throw new Error("Invalid ecology day");
      while (day < target) advanceDay(diagnostics);
    },
    view: () => ({ day, season: climate(day).name, ...events, foxes: foxes.count(), ...forest.counts(), ...soil.runoff() }),
    fox: foxes.at,
    woodland: (i: number) => ({ canopy: forest.canopy[i]!, burnAge: forest.burnAge[i]! }),
    cell: (i: number): Readonly<Cell> => cells[i]!,
    suitability: (i: number) => ratings[i]!,
    save: (): EcologySave => ({ version: 8, seed, cols, day, events: { ...events },
      cells: cells.map(c => [...c]), ...foxes.save(), ...forest.save(), ...soil.save(), ...consumers.save() }),
  };
}
