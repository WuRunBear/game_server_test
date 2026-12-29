import type { FeedingSave } from "./animals.js";

// A single last bite, one rabbit and an unfamiliar animal. The two compete
// for grass before the second feeding opportunity. Only its diet changes.
export function clearing(): FeedingSave {
  return {
    seed: 1, day: 0, sites: [{ grass: 1, litter: 0, water: 0, canopy: 0 }],
    animals: [
      { id: 1, label: "boar", cell: 0, count: 1, energy: 20, nutrients: 6,
        body: { energy: 100, nutrients: 12, upkeep: 8 }, graze: 1, hunt: 76 },
      { id: 2, label: "rabbit", cell: 0, count: 1, energy: 30, nutrients: 4,
        body: { energy: 40, nutrients: 6, upkeep: 10 }, graze: 1,
        prey: { catchBase: 14, catchPerAnimal: 13, grassDivisor: 6 } },
    ],
  };
}

export function nutrients({ sites, animals }: FeedingSave) {
  return sites.reduce((n, s) => n + s.grass + s.litter, 0) + animals.reduce((n, a) => n + a.nutrients, 0);
}
