import { draw } from "./environment.js";

// One prepared portion comes from the same standing plants the herds eat.
export const GREENS = 4;

// Round cumulative shares with one common offset. Each claimant can win the
// last unit, and the final cumulative share is exactly the food withdrawn.
export function divideFood(claims: { demand: number; share: number }[], amount: number, roll: number) {
  let total = 0;
  for (const { demand } of claims) total += demand;
  let remainder = total ? roll % total : 0;
  for (const claim of claims) {
    remainder += claim.demand * amount;
    claim.share = total ? Math.floor(remainder / total) : 0;
    remainder -= claim.share * total;
  }
}

// A grazing capability can represent a herd or a single animal. It does not
// require the consumer to also be prey, or specify how its reserves are stored.
interface Grazer {
  ration: number;
  countAt(i: number): number;
  receive(i: number, portion: number, displaced: number): void;
}

export function grazing(grazers: readonly Grazer[], withdraw: (i: number, demand: number) => number,
                        onContest?: () => void) {
  const claims = grazers.map(grazer => ({ grazer, demand: 0, share: 0 }));
  return function feed(i: number, seed: number, day: number) {
    let demand = 0, hungry = 0;
    for (const claim of claims) {
      const { grazer } = claim;
      claim.demand = Math.ceil(grazer.countAt(i) * grazer.ration);
      claim.share = claim.demand;
      demand += claim.demand;
      if (claim.demand) hungry++;
    }
    if (!demand) return;
    const eaten = withdraw(i, demand);
    if (eaten < demand) {
      divideFood(claims, eaten, draw(seed ^ 0x7a13, day, i));
      if (hungry > 1 && eaten) onContest?.();
    }
    // Even a consumer with a zero ration still owes today's upkeep.
    for (const { grazer, demand: requested, share } of claims) {
      if (requested) grazer.receive(i, share, Math.min(requested, eaten) - share);
    }
  };
}

export interface PreyTraits {
  catchBase: number;
  catchPerAnimal: number;
  grassDivisor: number;
}

export function catchChance(traits: PreyTraits, count: number, grass: number, water: number, canopy: number) {
  const { catchBase, catchPerAnimal, grassDivisor } = traits;
  const cover = Math.floor(water / 2) + Math.floor(canopy / 12);
  return Math.max(0, Math.min(90, catchBase + catchPerAnimal * count) - Math.floor(grass / grassDivisor) - cover);
}

interface FoodSource<K> {
  traits: PreyTraits & { kind: K; preyWeight: number };
  countAt(i: number): number;
  mealEnergy(i: number): number;
}

// Distant hunters see abundance. Up close they can judge the energy available
// per catch. Equal returns preserve the order of preference in the diet.
export function huntingDiet<K extends string>(sources: readonly FoodSource<K>[]) {
  function food(i: number) {
    let total = 0;
    for (const source of sources) total += source.countAt(i) * source.traits.preyWeight;
    return total;
  }

  function target(i: number, grass: number, water: number, canopy: number) {
    let best: { kind: K; chance: number } | undefined;
    let bestReturn = -1;
    for (const source of sources) {
      const count = source.countAt(i);
      if (!count) continue;
      const { kind } = source.traits;
      const chance = catchChance(source.traits, count, grass, water, canopy);
      const expected = chance * source.mealEnergy(i);
      if (expected > bestReturn) {
        best = { kind, chance };
        bestReturn = expected;
      }
    }
    return best;
  }

  return { food, target };
}
