import { draw } from "./environment.js";
import type { Cell, Terrain } from "./habitat.js";
import type { Soil } from "./soil.js";
import { bounded } from "./survival.js";

export type ForestSave = { canopy: number[]; burnAge: number[] };
export type Woodland = { canopy: Uint8Array; burnAge: Uint8Array };
export const FOREST = 50;
const RECOVERY = 12;

// Exposed beaches, steep flanks and high ridges retain less tree cover.
function capacity(site: Terrain, height: number) {
  return Math.max(0, site.cover - site.slope * 2
    - Math.max(0, 24 - height) * 3 - Math.max(0, height - 65) * 2);
}

export function createForest(seed: number, cells: Cell[], land: readonly Terrain[], soil: Soil, saved?: ForestSave,
                             structureFuel?: (i: number) => number) {
  const canopy = new Uint8Array(cells.length), burnAge = new Uint8Array(cells.length);
  const limit = new Uint8Array(cells.length);
  for (const site of land) limit[site.i] = capacity(site, cells[site.i]![0]);

  if (saved) {
    if (![saved.canopy, saved.burnAge].every(a => Array.isArray(a) && a.length === cells.length)) {
      throw new Error("Invalid ecology forest");
    }
    for (let i = 0; i < cells.length; i++) {
      const terrestrial = cells[i]![0] > 0;
      if (!bounded(saved.canopy[i]!, 0, terrestrial ? 100 : 0) ||
          !bounded(saved.burnAge[i]!, 0, terrestrial ? RECOVERY : 0)) throw new Error("Invalid ecology forest cell");
      canopy[i] = saved.canopy[i]!;
      burnAge[i] = saved.burnAge[i]!;
    }
  } else {
    // Only the terrain and world seed determine the starting groves on older islands.
    for (const { i, neighbours } of land) {
      const roll = draw(seed ^ 0x722f, 0, i);
      if (limit[i]! < FOREST || roll % 16) continue;
      canopy[i] = Math.min(limit[i]!, 65 + (roll >>> 8) % 36);
      for (const j of neighbours) {
        canopy[j] = Math.max(canopy[j]!, Math.min(limit[j]!, 20 + draw(seed ^ 0x124f, 0, j) % 46));
      }
    }
  }
  let forested = canopy.reduce((n, c) => n + Number(c >= FOREST), 0);
  let burning = burnAge.reduce((n, age) => n + Number(age === 1), 0);
  const next = new Uint8Array(cells.length), age = new Uint8Array(cells.length);

  // Both seeds and fire see yesterday's neighbours. A new patch cannot propagate twice in one day.
  function advance(day: number, heat: number, rainfall: Uint8Array, wildfires: boolean) {
    forested = burning = 0;
    let ignitions = 0;
    for (const { i, neighbours } of land) {
      const cell = cells[i]!;
      const [, moisture, grass, rabbits, surface] = cell;
      const trees = canopy[i]!, scar = burnAge[i]!;
      age[i] = scar && scar < RECOVERY ? scar + 1 : 0;
      const structures = structureFuel?.(i) ?? 0;
      const fuel = trees + grass + soil.dryFuel(i) + structures;
      const dry = wildfires && !scar && !surface && moisture <= 24 && rainfall[i]! < 5 && fuel >= 25;
      const spread = dry && neighbours.some(j => burnAge[j] === 1) &&
        draw(seed ^ 0x237e, day, i) % 100 < Math.min(85, 34 + Math.floor(fuel / 3) - moisture);
      const spark = !spread && dry && heat >= 10 && trees >= FOREST && draw(seed ^ 0xad19, day, i) % 540 === 0;
      if (spark || spread) {
        if (spark) ignitions++;
        burning++;
        age[i] = 1;
        soil.burn(i, structures);
        next[i] = Math.floor(trees / 5);
        continue;
      }

      let change = 0;
      if (trees > limit[i]! || surface > 20) change = -3;
      else if (moisture < 10) change = -1;
      else if (trees > 0 && trees < 25 && rabbits >= 5) change = -1;
      else if (!scar && moisture >= 32 && surface <= 10 && trees < limit[i]!) {
        const roll = draw(seed ^ 0x5edd, day, i);
        if (trees) change = 1 + roll % 3;
        else if (rabbits < 4 && grass >= 20) {
          let parents = 0;
          for (const j of neighbours) if (canopy[j]! >= FOREST) parents++;
          if (roll % 100 < 5 * parents) change = 6;
        }
      }
      next[i] = Math.max(0, change > 0 ? Math.min(limit[i]!, trees + change) : trees + change);
      if (next[i]! >= FOREST) forested++;
    }
    canopy.set(next);
    burnAge.set(age);
    return ignitions;
  }

  return {
    canopy, burnAge, advance,
    counts: () => ({ forested, burning }),
    save: (): ForestSave => ({ canopy: Array.from(canopy), burnAge: Array.from(burnAge) }),
  };
}
