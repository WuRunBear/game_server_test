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
  initialResidentWallet,
  type AnimalSpecies,
  type ResidentRole,
} from "./content.js";
import type { AnimalInfoComponent, ResidentInfoComponent } from "./components.js";
import { placeTargetTile, type TownMap } from "./map.js";
import { hashString, mulberry32, shuffled } from "./random.js";
import type { AnimalPlan, ResidentPlan, TownSim } from "./helpers.js";
import {
  buildAnimalPreferences,
  buildResidentPreferences,
  tileMatchesAnimalBiome,
} from "./preferences.js";
import { founderAnimalGenome, founderResidentGenome } from "./genetics.js";
import { founderAnimalLifecycle } from "./lifecycle.js";
import { founderResidentFamily, founderResidentLifecycle } from "./human-lifecycle.js";
import { emptyResidentMemory } from "./memory.js";
import { buildInitialRelationships, type RelationshipRosterEntry } from "./relationships.js";
import { founderResidentSkills } from "./skills.js";

function planAnimalParts(species: AnimalSpecies, index: number, seed: number) {
  const genome = founderAnimalGenome(seed, species, index);
  return {
    preferences: buildAnimalPreferences(seed, species, index),
    genome,
    lifecycle: founderAnimalLifecycle(seed, species, index, genome),
  };
}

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

  // Distinct deterministic Chinese full names (surname + given name) from the fixed pool.
  const namePool: string[] = [];
  for (const surname of LAST_NAMES) {
    for (const given of FIRST_NAMES) {
      namePool.push(`${surname}${given}`);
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
  const relationshipRoster: RelationshipRosterEntry[] = infos.map((info) => ({
    id: info.id,
    household: info.household,
    workplaceId: info.workplaceId,
    role: info.role,
  }));
  const plans: ResidentPlan[] = [];
  for (let i = 0; i < count; i += 1) {
    const info = infos[i]!;
    const genome = founderResidentGenome(sim.seed, i, info);
    const preferences = buildResidentPreferences(sim.seed, i, info, rosterRefs, genome);
    const lifecycle = founderResidentLifecycle(sim.seed, i, info, genome, sim.human);
    const family = founderResidentFamily(info);
    const skills = founderResidentSkills(sim.seed, i, info, genome, preferences);
    const memory = emptyResidentMemory(1);
    const relationships = buildInitialRelationships({
      info,
      prefs: preferences,
      family,
      roster: relationshipRoster,
      day: 1,
    });
    plans.push({
      info,
      preferences,
      genome,
      lifecycle,
      family,
      skills,
      memory,
      relationships,
      economy: {
        wallet: initialResidentWallet(sim.seed, info),
        workTicksToday: 0,
        totalEarned: 0,
        totalSpent: 0,
      },
      homeTile: homeTiles[i]!,
    });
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

interface PreferenceSpawnSpec {
  map: TownMap;
  species: AnimalSpecies;
  count: number;
  pool: readonly number[];
  seed: number;
  salt: number;
  homeId: string;
}

/**
 * Build wildlife plans choosing each spawn tile from the subset of `pool`
 * matching the animal's deterministic favorite biome (falling back to the
 * whole pool when no matching tile exists). Deterministic per seed/index.
 */
function planPrefSpecies(spec: PreferenceSpawnSpec): AnimalPlan[] {
  const { map, species, count, pool, seed, salt, homeId } = spec;
  if (count <= 0) return [];
  const shuffleSalt = (seed ^ salt ^ hashString(species)) >>> 0;
  const biomeOrders = new Map<string, number[]>();
  const biomeCursor = new Map<string, number>();
  const fallbackOrder =
    pool.length > 0 ? shuffled(pool, mulberry32((shuffleSalt ^ 0x51a7) >>> 0)) : [];
  let fallbackCursor = 0;
  const plans: AnimalPlan[] = [];
  for (let i = 0; i < count; i += 1) {
    const parts = planAnimalParts(species, i, seed);
    const preferences = parts.preferences;
    let order = biomeOrders.get(preferences.favoriteBiome);
    if (order === undefined) {
      const matching = pool.filter((tile) =>
        tileMatchesAnimalBiome(map, tile, preferences.favoriteBiome),
      );
      if (matching.length > 0) {
        order = shuffled(matching, mulberry32((shuffleSalt ^ hashString(preferences.favoriteBiome)) >>> 0));
      } else {
        order = [];
      }
      biomeOrders.set(preferences.favoriteBiome, order);
      biomeCursor.set(preferences.favoriteBiome, 0);
    }
    let tile: number;
    if (order.length > 0) {
      const cursor = biomeCursor.get(preferences.favoriteBiome) ?? 0;
      tile = order[cursor % order.length]!;
      biomeCursor.set(preferences.favoriteBiome, cursor + 1);
    } else if (fallbackOrder.length > 0) {
      tile = fallbackOrder[fallbackCursor % fallbackOrder.length]!;
      fallbackCursor += 1;
    } else {
      tile = map.spawn.y * map.width + map.spawn.x;
    }
    plans.push({
      info: { species, wild: true, homeId, ownerResidentId: null },
      ...parts,
      species,
      tile,
      behavior: initialAnimalBehavior(species),
    });
  }
  return plans;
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
    const basePool = zones.eastWoodsTiles.length > 0 ? zones.eastWoodsTiles : zones.grassForestTiles;
    plans.push(...planPrefSpecies({
      map,
      species,
      count: wildlifeCounts[species] ?? 0,
      pool: basePool,
      seed,
      salt: 0xdee,
      homeId: "woods",
    }));
  }
  {
    const species: AnimalSpecies = "rabbit";
    const openPool = zones.meadowTiles.concat(
      zones.grassTiles,
      zones.forestTiles,
      zones.orchardTiles,
      zones.farmTiles,
    );
    const pool = openPool.length > 0 ? openPool : zones.grassForestTiles;
    plans.push(...planPrefSpecies({
      map,
      species,
      count: wildlifeCounts[species] ?? 0,
      pool,
      seed,
      salt: 0xab1,
      homeId: "meadow",
    }));
  }
  {
    const species: AnimalSpecies = "fox";
    const pool = zones.foxHabitatTiles.length > 0 ? zones.foxHabitatTiles : zones.grassForestTiles;
    plans.push(...planPrefSpecies({
      map,
      species,
      count: wildlifeCounts[species] ?? 0,
      pool,
      seed,
      salt: 0xf0e,
      homeId: "orchard",
    }));
  }
  {
    const species: AnimalSpecies = "wolf";
    const basePool = zones.eastWoodsTiles.length > 0 ? zones.eastWoodsTiles : zones.grassForestTiles;
    plans.push(...planPrefSpecies({
      map,
      species,
      count: wildlifeCounts[species] ?? 0,
      pool: basePool,
      seed,
      salt: 0x301f,
      homeId: "woods",
    }));
  }
  {
    const species: AnimalSpecies = "bird";
    const habitatPool = zones.meadowTiles.concat(
      zones.wetlandTiles,
      zones.forestTiles,
      zones.deepForestTiles,
      zones.orchardTiles,
      zones.grassTiles,
    );
    const pool = habitatPool.length > 0 ? habitatPool : zones.grassForestTiles;
    plans.push(...planPrefSpecies({
      map,
      species,
      count: wildlifeCounts[species] ?? 0,
      pool,
      seed,
      salt: 0xb1d,
      homeId: "meadow",
    }));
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
        ...planAnimalParts(species, i, seed),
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
        ...planAnimalParts(species, i, seed),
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
        ...planAnimalParts(species, i, seed),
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
        ...planAnimalParts(species, i, seed),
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
        ...planAnimalParts(species, i, seed),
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
        ...planAnimalParts(species, i, seed),
        species,
        tile: tiles[i]!,
        behavior: initialAnimalBehavior(species),
      });
    }
  }

  return plans;
}
