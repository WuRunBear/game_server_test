/**
 * Deterministic resident and animal planning (spawn rosters) for the town.
 *
 * Plans depend only on the sim seed, counts, map and (for domestic animals)
 * the resident roster. Pure and side-effect free so tests can inspect them
 * without creating a world.
 */
import {
  FIRST_NAMES,
  HOME_COUNT,
  LAST_NAMES,
  ROLE_DEFS,
  ROLE_TEMPLATE,
  ageGroupForRole,
  allocateSpeciesCounts,
  initialAnimalBehavior,
  type AnimalSpecies,
  type ResidentRole,
} from "./content.js";
import type { AnimalInfoComponent, ResidentInfoComponent } from "./components.js";
import { placeTargetTile, type TownMap } from "./map.js";
import { mulberry32, shuffled } from "./random.js";
import type { AnimalPlan, ResidentPlan, TownSim } from "./helpers.js";
import { buildAnimalPreferences, buildResidentPreferences } from "./preferences.js";

function homeBuildingIds(map: TownMap): string[] {
  const homes = map.buildings.filter((b) => b.type === "home").map((b) => b.id);
  homes.sort();
  return homes;
}

/** Deterministic resident roster for `count` residents on `sim`. */
export function planResidents(sim: TownSim, count: number): ResidentPlan[] {
  const map = sim.map;
  const homes = homeBuildingIds(map);
  if (homes.length !== HOME_COUNT) {
    throw new Error(`town: expected ${HOME_COUNT} homes, found ${homes.length}`);
  }

  // Distinct deterministic full names from the fixed pool.
  const namePool: string[] = [];
  for (const first of FIRST_NAMES) {
    for (const last of LAST_NAMES) {
      namePool.push(`${first} ${last}`);
    }
  }
  const rng = mulberry32((sim.seed ^ 0x9a11f00d) >>> 0);
  const names = shuffled(namePool, rng).slice(0, count);
  if (names.length < count) {
    throw new Error(`town: name pool exhausted for ${count} residents`);
  }

  // Household distribution: homes 0..rem-1 get base+1 residents, rest base.
  const base = Math.floor(count / homes.length);
  const rem = count % homes.length;
  const homeForIndex: number[] = [];
  for (let h = 0; h < homes.length; h += 1) {
    const size = base + (h < rem ? 1 : 0);
    for (let k = 0; k < size; k += 1) homeForIndex.push(h);
  }

  const infos: ResidentInfoComponent[] = [];
  const homeTiles: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const role: ResidentRole = ROLE_TEMPLATE[i % ROLE_TEMPLATE.length]!;
    const def = ROLE_DEFS[role];
    const homeIndex = homeForIndex[i] ?? 0;
    const homeId = homes[homeIndex]!;
    const homeTile = placeTargetTile(map, homeId);
    if (homeTile === null) throw new Error(`town: home "${homeId}" has no target tile`);
    if (def.workplaceId !== null && !sim.places.has(def.workplaceId)) {
      throw new Error(`town: role ${role} workplace "${def.workplaceId}" missing from map`);
    }
    infos.push({
      id: `r${String(i + 1).padStart(2, "0")}`,
      name: names[i]!,
      role,
      ageGroup: ageGroupForRole(role),
      homeId,
      workplaceId: def.workplaceId,
      household: homeIndex + 1,
    });
    homeTiles.push(homeTile);
  }
  const rosterRefs = infos.map((info) => ({ id: info.id, household: info.household }));
  const plans: ResidentPlan[] = [];
  for (let i = 0; i < count; i += 1) {
    const info = infos[i]!;
    const preferences = buildResidentPreferences(sim.seed, i, info, rosterRefs);
    plans.push({ info, preferences, homeTile: homeTiles[i]! });
  }
  return plans;
}

function pickTiles(
  map: TownMap,
  pool: readonly number[],
  count: number,
  seed: number,
  salt: number,
): number[] {
  if (count <= 0) return [];
  if (pool.length === 0) {
    return new Array<number>(count).fill(map.spawn.y * map.width + map.spawn.x);
  }
  const rng = mulberry32((seed ^ salt) >>> 0);
  const order = shuffled(pool, rng);
  const result: number[] = [];
  for (let i = 0; i < count; i += 1) {
    result.push(order[i % order.length]!);
  }
  return result;
}

/** Deterministic animal roster (wildlife + domestic) for `sim`. */
export function planAnimals(
  sim: TownSim,
  residentPlans: readonly ResidentPlan[],
): AnimalPlan[] {
  const map = sim.map;
  const seed = sim.seed;
  const zones = map.zones;
  const plans: AnimalPlan[] = [];

  const wildlifeCounts = allocateSpeciesCounts(sim.counts.wildlife, [
    "deer",
    "rabbit",
    "fox",
    "wolf",
    "bird",
  ]);
  const domesticCounts = allocateSpeciesCounts(sim.counts.domestic, [
    "dog",
    "cat",
    "cow",
    "sheep",
    "chicken",
    "horse",
  ]);

  // --- Wildlife ---
  {
    const species: AnimalSpecies = "deer";
    const count = wildlifeCounts[species] ?? 0;
    const pool = zones.eastWoodsTiles.length > 0 ? zones.eastWoodsTiles : zones.grassForestTiles;
    const tiles = pickTiles(map, pool, count, seed, 0xdee);
    for (let i = 0; i < tiles.length; i += 1) {
      const tile = tiles[i]!;
      const info: AnimalInfoComponent = {
        species,
        wild: true,
        homeId: "woods",
        ownerResidentId: null,
      };
      plans.push({
        info,
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "rabbit";
    const count = wildlifeCounts[species] ?? 0;
    const pool = zones.grassForestTiles;
    const tiles = pickTiles(map, pool, count, seed, 0xab1);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: true, homeId: "meadow", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "fox";
    const count = wildlifeCounts[species] ?? 0;
    // Foxes roam the south fringe / orchard / farm edge / west edge.
    const pool = zones.foxHabitatTiles;
    const tiles = pickTiles(map, pool.length > 0 ? pool : zones.grassForestTiles, count, seed, 0xf0e);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: true, homeId: "orchard", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "wolf";
    const count = wildlifeCounts[species] ?? 0;
    const pool = zones.eastWoodsTiles.length > 0 ? zones.eastWoodsTiles : zones.grassForestTiles;
    const tiles = pickTiles(map, pool, count, seed, 0x301f);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: true, homeId: "woods", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "bird";
    const count = wildlifeCounts[species] ?? 0;
    const tiles = pickTiles(map, zones.grassForestTiles, count, seed, 0xb1d);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: true, homeId: "meadow", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }

  // --- Domestic ---
  const homes = homeBuildingIds(map);
  const homeTiles = homes.map((id) => placeTargetTile(map, id) ?? 0);
  const owners = residentPlans
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => p.info.role !== "child");
  {
    const species: AnimalSpecies = "dog";
    const count = domesticCounts[species] ?? 0;
    for (let i = 0; i < count; i += 1) {
      const ownerEntry =
        owners.length > 0
          ? owners[(i * 7 + 3) % owners.length]!
          : residentPlans.length > 0
            ? { p: residentPlans[i % residentPlans.length]!, index: i }
            : undefined;
      const info: AnimalInfoComponent = {
        species,
        wild: false,
        homeId: ownerEntry?.p.info.homeId ?? "plaza",
        ownerResidentId: ownerEntry?.p.info.id ?? null,
      };
      const tile = ownerEntry?.p.homeTile ?? placeTargetTile(map, "plaza") ?? 0;
      plans.push({
        info,
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "cat";
    const count = domesticCounts[species] ?? 0;
    for (let i = 0; i < count; i += 1) {
      const homeIndex = i % homes.length;
      plans.push({
        info: { species, wild: false, homeId: homes[homeIndex]!, ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: homeTiles[homeIndex]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "cow";
    const count = domesticCounts[species] ?? 0;
    const tiles = pickTiles(map, zones.pastureTiles, count, seed, 0xc0e);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: false, homeId: "pasture", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "sheep";
    const count = domesticCounts[species] ?? 0;
    // Offset the shuffle salt so sheep start on different tiles than cows.
    const tiles = pickTiles(map, zones.pastureTiles, count, seed, 0x5ee9);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: false, homeId: "pasture", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "chicken";
    const count = domesticCounts[species] ?? 0;
    const tiles = pickTiles(map, zones.yardTiles, count, seed, 0xc41c);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: false, homeId: "farmyard", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }
  {
    const species: AnimalSpecies = "horse";
    const count = domesticCounts[species] ?? 0;
    const stableDoor = placeTargetTile(map, "stable") ?? 0;
    const sx = stableDoor % map.width;
    const sy = Math.floor(stableDoor / map.width);
    const paddock = zones.pastureTiles.filter((idx) => {
      const x = idx % map.width;
      const y = Math.floor(idx / map.width);
      return Math.abs(x - sx) <= 6 && Math.abs(y - sy) <= 9;
    });
    const tiles = pickTiles(map, paddock.length > 0 ? paddock : zones.pastureTiles, count, seed, 0x40e5);
    for (let i = 0; i < tiles.length; i += 1) {
      plans.push({
        info: { species, wild: false, homeId: "stable", ownerResidentId: null },
        preferences: buildAnimalPreferences(seed, species, i),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }

  return plans;
}
