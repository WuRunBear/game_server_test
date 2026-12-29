import { createConsumers, FOX_CAPACITY } from "../../game/consumers.js";
import type { EcologySave } from "../../game/ecology.js";
import { draw } from "../../game/environment.js";
import { huntingDiet } from "../../game/foraging.js";
import { createSoil } from "../../game/soil.js";
import type { FeedingSave, Animal } from "./animals.js";

export function fromIsland(save: EcologySave): FeedingSave {
  return project(save, false);
}

// Hold terrain and populations in place. Only feeding, starvation and predation run.
export function referenceDay(save: EcologySave): FeedingSave {
  return project(save, true);
}

function project(save: EcologySave, advance: boolean): FeedingSave {
  const { seed, canopy } = save;
  const day = advance ? save.day + 1 : save.day;
  const cells = advance ? structuredClone(save.cells) : save.cells;
  const soil = createSoil(cells, seed, save);
  const consumers = createConsumers(cells, soil, save, undefined, save);
  if (advance) {
    for (let i = 0; i < cells.length; i++) {
      if (!cells[i]![0]) continue;
      consumers.feed(i, seed, day);
      for (const herd of consumers.grazers) herd.mortality(i, 0);
    }
  }

  const { target } = huntingDiet(consumers.grazers);
  const hunters: Animal[] = [];
  for (const fox of save.foxes) {
    const { cell: i, id } = fox;
    const hunter = { id, label: "fox", cell: i, count: 1, energy: fox.energy, nutrients: fox.nutrients,
      body: { energy: 100, nutrients: FOX_CAPACITY, upkeep: 8 }, hunt: 76 } satisfies Animal;
    if (advance) {
      const cell = cells[i]!;
      const prey = hunter.energy - hunter.body.upkeep < hunter.hunt ? target(i, cell[2], cell[4], canopy[i]!) : undefined;
      const caught = prey && draw(seed ^ 0x37ab, day, id) % 100 < prey.chance ? prey.kind : undefined;
      consumers.feedFox(i, hunter, hunter.body.upkeep, caught);
      if (!hunter.energy) {
        consumers.foxDeath(i, hunter);
        continue;
      }
    }
    hunters.push(hunter);
  }

  // Negative IDs identify a herd's cell and preserve diet tie order. Foxes
  // keep their positive island IDs, so their random draws remain unchanged.
  const animals: Animal[] = [];
  const sites = cells.map((cell, i) => {
    for (const herd of consumers.grazers) {
      const count = herd.countAt(i);
      if (!count) continue;
      const { kind, energy, nutrients, upkeep, grassRation, catchBase, catchPerAnimal, grassDivisor } = herd.traits;
      animals.push({ id: (i - cells.length) * 2 + (kind === "rabbit" ? 0 : 1), label: kind, cell: i, count,
        energy: herd.energy[i]!, nutrients: herd.tissue[i]!, body: { energy, nutrients, upkeep },
        graze: grassRation, prey: { catchBase, catchPerAnimal, grassDivisor } });
    }
    return { grass: cell[2], litter: soil.litterAt(i), water: cell[4], canopy: canopy[i]! };
  });
  return { seed, day, sites, animals: animals.concat(hunters) };
}
