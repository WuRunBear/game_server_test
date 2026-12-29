import type { Soil } from "./soil.js";

export type Cell = [elevation: number, moisture: number, grass: number, rabbits: number, surface: number];

export interface Terrain {
  i: number;
  x: number;
  y: number;
  drain: number;
  neighbours: number[];
  slope: number;
  cover: number;
}

export function terrainOf(cells: readonly Cell[], cols: number) {
  const land: Terrain[] = [];
  for (let i = 0; i < cells.length; i++) {
    const elevation = cells[i]![0];
    if (!elevation) continue;
    const x = i % cols, y = Math.floor(i / cols);
    const adjacent = [];
    if (x > 0) adjacent.push(i - 1);
    if (x + 1 < cols) adjacent.push(i + 1);
    if (y > 0) adjacent.push(i - cols);
    if (y + 1 < cols) adjacent.push(i + cols);
    const drain = adjacent.reduce((low, j) => cells[j]![0] < cells[low]![0] ? j : low, i);
    // Normalize elevation differences across the resolution of the generated island.
    const slope = Math.min(20, Math.round((elevation - cells[drain]![0]) * cols / 32));
    // Rocky summits, exposed beaches and steep slopes offer less cover and pasture.
    const cover = Math.max(25, 100 - 3 * Math.max(0, elevation - 76)
      - 5 * Math.max(0, 12 - elevation) - 4 * Math.max(0, slope - 9));
    land.push({ i, x, y, drain, slope, cover, neighbours: adjacent.filter(j => cells[j]![0] > 0) });
  }
  return land;
}

export function suitability([, moisture, grass, , surface]: Cell, cover: number, canopy = 0, burnAge = 0) {
  if (burnAge === 1) return 0;
  const shelter = Math.round(cover * (40 + Math.min(60, grass)) / 100);
  // Sparse woodland provides shelter. A closed canopy leaves less open space to graze.
  const edge = Math.min(8, Math.floor(canopy / 5)) - Math.floor(Math.max(0, canopy - 60) / 2);
  return Math.max(0, Math.min(100, shelter + edge) - 2 * Math.max(0, surface - 10)
    - Math.max(0, 20 - moisture) - (burnAge ? 13 - burnAge : 0));
}

// Voles need dense grass for shelter. Dry patches and shallow flooding are riskier for them.
export function voleSuitability([, moisture, grass, , surface]: Cell, cover: number, burnAge: number) {
  if (burnAge === 1) return 0;
  const shelter = Math.round(cover * (20 + Math.min(80, grass)) / 100);
  return Math.max(0, shelter - 3 * Math.max(0, surface - 5)
    - 2 * Math.max(0, 30 - moisture) - (burnAge ? 13 - burnAge : 0));
}

/** Reservoirs are soil and surface water. Only yesterday's inflow can leave a cell today. */
export function waterDay(cells: Cell[], land: readonly Terrain[], runoff: Int32Array,
                         day: number, heat: number, rainAt: (site: Terrain) => number, soil: Soil, canopy?: Uint8Array) {
  let rainfall = 0, evaporated = 0, discharged = 0, seepage = 0, uptake = 0;
  runoff.fill(0);
  soil.beginRunoff();
  for (const site of land) {
    const { i, slope, drain } = site;
    const cell = cells[i]!;
    const rain = rainAt(site);
    rainfall += rain;
    let surface = cell[4] + rain;
    const shade = Math.floor((canopy?.[i] ?? 0) / 45);
    const evaporation = Math.min(cell[1] + surface, Math.max(0, heat - Math.floor(cell[0] / 25) - shade));
    evaporated += evaporation;
    cell[1] -= Math.max(0, evaporation - surface);
    surface = Math.max(0, surface - evaporation);

    const absorbed = Math.min(surface, 100 - cell[1], 24 - Math.floor(slope / 2));
    cell[1] += absorbed;
    surface -= absorbed;
    // Above field capacity some water drains below the roots, even on a dry day.
    const drainage = Math.floor(Math.max(0, cell[1] - 52) * (18 + slope) / 100);
    seepage += drainage;
    cell[1] -= drainage;
    soil.exchange(i, day, rain, drainage);
    const flow = drain === i ? 0 : Math.floor(surface * (60 + slope * 2) / 100);
    soil.wash(site, flow);
    cell[4] = surface - flow;
    if (cells[drain]![0]) runoff[drain]! += flow;
    else discharged += flow;
  }

  for (const { i, cover } of land) {
    const cell = cells[i]!;
    const surface = cell[4] + runoff[i]!;
    // Excess beyond the surface reservoir percolates out of the simulated root zone.
    seepage += Math.max(0, surface - 100);
    cell[4] = Math.min(100, surface);
    const trees = canopy?.[i] ?? 0;
    const transpiration = Math.min(cell[1], Math.floor((trees + 25) / 50));
    uptake += transpiration;
    cell[1] -= transpiration;
    const limit = Math.max(0, cover - Math.floor(trees / 3) - 2 * Math.max(0, cell[4] - 20));
    const potential = cell[1] < 20 ? -Math.ceil((20 - cell[1]) / 3)
      : cell[2] > limit ? -Math.ceil((cell[2] - limit) / 4)
      : Math.ceil((limit - cell[2]) * cell[1] / 550);
    const used = Math.ceil(soil.grow(i, potential, heat) / 3);
    soil.settle(i);
    cell[1] -= used;
    uptake += used;
  }
  return { rainfall, evaporated, discharged, seepage, uptake };
}
