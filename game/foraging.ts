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

interface FoodSource<K> {
  traits: { kind: K; preyWeight: number; catchBase: number; catchPerAnimal: number; grassDivisor: number };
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
    const cover = Math.floor(water / 2) + Math.floor(canopy / 12);
    let best: { kind: K; chance: number } | undefined;
    let bestReturn = -1;
    for (const source of sources) {
      const count = source.countAt(i);
      if (!count) continue;
      const { kind, catchBase, catchPerAnimal, grassDivisor } = source.traits;
      const chance = Math.max(0, Math.min(90, catchBase + catchPerAnimal * count) - Math.floor(grass / grassDivisor) - cover);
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
