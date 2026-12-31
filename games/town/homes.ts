/**
 * Runtime helpers for dynamic homes created by NPC construction.
 *
 * Static baseline homes (home-01..home-18) remain in content.ts; completed
 * `TownConstruction.completed` structures contribute additional home ids and
 * interior definitions at runtime without mutating frozen baseline tables.
 */
import type { World } from "../../src/core/world.js";
import {
  TownConstruction,
  type CompletedStructure,
  type ConstructionSite,
  type TownConstructionComponent,
} from "./components.js";
import {
  HOME_COUNT,
  HOME_NAMES,
  HOME_ZH_NAMES,
  INTERIOR_DEF_LIST,
  dynamicHomeInteriorDef,
  dynamicHomeNameForNumber,
  dynamicHomeZhNameForNumber,
  homeHouseholdNumber,
  homeIdForHousehold,
  type InteriorDef,
} from "./content.js";
import { getWorldEntity } from "./helpers.js";

export function constructionState(world: World): TownConstructionComponent | undefined {
  const worldEid = getWorldEntity(world);
  return world.getComponent(worldEid, TownConstruction);
}

export function completedHomes(world: World): CompletedStructure[] {
  const state = constructionState(world);
  if (state === undefined) return [];
  return state.completed
    .filter((entry) => entry.kind === "house")
    .slice()
    .sort((a, b) => {
      const diff = homeHouseholdNumber(a.id) - homeHouseholdNumber(b.id);
      return diff !== 0 ? diff : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

export function activeSites(world: World): ConstructionSite[] {
  const state = constructionState(world);
  if (state === undefined) return [];
  return state.sites
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Dynamic interior definitions for all completed homes, in home-number order. */
export function dynamicHomeInteriorDefs(world: World): InteriorDef[] {
  return completedHomes(world).map((structure) => {
    const number = homeHouseholdNumber(structure.id);
    return dynamicHomeInteriorDef(number, structure.name, structure.zh);
  });
}

/** Baseline interiors plus dynamic completed-home interiors. */
export function allHomeInteriorDefs(world: World): InteriorDef[] {
  const defs = [...INTERIOR_DEF_LIST, ...dynamicHomeInteriorDefs(world)];
  return defs.sort((a, b) => {
    if (a.type === "home" && b.type === "home") {
      const diff = homeHouseholdNumber(a.id) - homeHouseholdNumber(b.id);
      if (diff !== 0) return diff;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** All home ids (baseline + completed dynamic homes), baseline first/ascending. */
export function allHomeIds(world: World): string[] {
  const ids: string[] = [];
  for (let index = 1; index <= HOME_COUNT; index += 1) ids.push(homeIdForHousehold(index));
  for (const structure of completedHomes(world)) {
    if (!ids.includes(structure.id)) ids.push(structure.id);
  }
  return ids;
}

/** Resolve a building interior definition, including dynamic constructed homes. */
export function interiorDefForWorld(world: World, buildingId: string): InteriorDef | undefined {
  const baseline = INTERIOR_DEF_LIST.find((def) => def.id === buildingId);
  if (baseline !== undefined) return baseline;
  const structure = completedHomes(world).find((entry) => entry.id === buildingId);
  if (structure === undefined) return undefined;
  return dynamicHomeInteriorDef(
    homeHouseholdNumber(structure.id),
    structure.name,
    structure.zh,
  );
}

export function homeDisplayName(world: World, homeId: string): string {
  const number = homeHouseholdNumber(homeId);
  if (/^home-\d+$/.test(homeId) && number >= 1 && number <= HOME_COUNT) {
    return HOME_NAMES[number - 1] ?? homeId;
  }
  const structure = completedHomes(world).find((entry) => entry.id === homeId);
  if (structure !== undefined) return structure.name;
  return dynamicHomeNameForNumber(number);
}

export function homeDisplayZh(world: World, homeId: string): string {
  const number = homeHouseholdNumber(homeId);
  if (/^home-\d+$/.test(homeId) && number >= 1 && number <= HOME_COUNT) {
    return HOME_ZH_NAMES[number - 1] ?? homeId;
  }
  const structure = completedHomes(world).find((entry) => entry.id === homeId);
  if (structure !== undefined) return structure.zh;
  return dynamicHomeZhNameForNumber(number);
}
