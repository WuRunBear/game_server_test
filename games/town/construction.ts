/**
 * NPC-driven construction pipeline (this pass: `house` / new homes).
 *
 * Deterministic, code-first and game-state driven:
 * - daily housing demand evaluation + deterministic site selection;
 * - map/pathfinding/interior synchronization from baseline + persisted structures;
 * - conserved treasury/market/carpentry accounting;
 * - builder assignment, travel/progress and completion household moves.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  AnimalMotion,
  ResidentFamily,
  ResidentHealth,
  ResidentInfo,
  ResidentLifecycle,
  ResidentMotion,
  ResidentState,
  TownClock,
  TownConstruction,
  TownCrops,
  TownEconomy,
  TownEcology,
  TownForage,
  TownInteriors,
  type AnimalMotionComponent,
  type CompletedStructure,
  type ConstructionSite,
  type ResidentFamilyComponent,
  type ResidentInfoComponent,
  type ResidentLifecycleComponent,
  type ResidentMotionComponent,
  type ResidentStateComponent,
  type TownConstructionComponent,
  type TownEconomyComponent,
} from "./components.js";
import {
  CONSTRUCTION_DEFS,
  FORAGE_BIOME_DENSITY,
  buildInteriorContentEntry,
  dynamicHomeInteriorDef,
  homeHouseholdNumber,
  homeIdForHousehold,
  homeTierCapacity,
  roundTownQuantity,
  townTicks,
  type ConstructionDef,
  type ContentPlace,
  type GoodId,
  type InteriorDef,
} from "./content.js";
import {
  TILE_BUILDING,
  TILE_DOOR,
  TILE_GRASS,
  TILE_MEADOW,
  computeTownZones,
  isWalkableTile,
  type BuildingDef,
  type PoiDef,
  type TownMap,
  type TownTile,
} from "./map.js";
import {
  clearDestination,
  ensureRuntime,
  emitTownEvent,
  getWorldEntity,
  type TownSim,
} from "./helpers.js";
import { allHomeIds } from "./homes.js";
import { ensureInteriors, homeCapacity } from "./interiors.js";
import { adjustPlantBiomass } from "./ecology.js";
import { forageBiomeAtTile } from "./lifecycle.js";
import {
  cloneEconomy,
  ensureEconomy,
  marketPrice,
  productionReserve,
  wholesalePrice,
} from "./economy.js";
import { recordResidentMemory } from "./memory.js";
import { isTownActorAlive } from "./hydrology.js";
import { hash32 } from "./random.js";

// ---------------------------------------------------------------------------
// Initial state / normalization
// ---------------------------------------------------------------------------

export const INITIAL_NEXT_HOME_NUMBER = 19;

export function createInitialConstruction(): TownConstructionComponent {
  return {
    nextHomeNumber: INITIAL_NEXT_HOME_NUMBER,
    lastDemandDay: 0,
    lastStartDay: 0,
    totalStarted: 0,
    totalCompleted: 0,
    sites: [],
    completed: [],
  };
}

function finiteInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : fallback;
}

function normalizeConstruction(raw: Partial<TownConstructionComponent> | undefined): TownConstructionComponent {
  const base = createInitialConstruction();
  if (raw === undefined || raw === null || typeof raw !== "object") return base;
  const completed = Array.isArray(raw.completed)
    ? raw.completed.filter(
        (entry): entry is CompletedStructure =>
          entry !== null &&
          typeof entry === "object" &&
          typeof entry.id === "string" &&
          typeof entry.name === "string" &&
          typeof entry.x === "number" &&
          typeof entry.y === "number" &&
          typeof entry.w === "number" &&
          typeof entry.h === "number" &&
          entry.door !== undefined &&
          typeof entry.door.x === "number" &&
          typeof entry.door.y === "number",
      )
    : [];
  const sites = Array.isArray(raw.sites)
    ? raw.sites.filter(
        (entry): entry is ConstructionSite =>
          entry !== null &&
          typeof entry === "object" &&
          typeof entry.id === "string" &&
          typeof entry.name === "string" &&
          typeof entry.x === "number" &&
          typeof entry.y === "number" &&
          typeof entry.w === "number" &&
          typeof entry.h === "number" &&
          entry.door !== undefined &&
          typeof entry.door.x === "number" &&
          typeof entry.door.y === "number" &&
          Array.isArray(entry.builderIds),
      )
    : [];
  let maxHome = INITIAL_NEXT_HOME_NUMBER - 1;
  for (const entry of [...sites, ...completed]) {
    maxHome = Math.max(maxHome, homeHouseholdNumber(entry.id));
  }
  const nextHomeNumber = Math.max(
    INITIAL_NEXT_HOME_NUMBER,
    maxHome + 1,
    finiteInt(raw.nextHomeNumber, INITIAL_NEXT_HOME_NUMBER),
  );
  return {
    nextHomeNumber,
    lastDemandDay: finiteInt(raw.lastDemandDay, 0),
    lastStartDay: finiteInt(raw.lastStartDay, 0),
    totalStarted: finiteInt(raw.totalStarted, sites.length),
    totalCompleted: finiteInt(raw.totalCompleted, completed.length),
    sites: sites.map((site) => ({
      ...site,
      kind: "house",
      door: { x: site.door.x, y: site.door.y },
      builderIds: [...new Set(site.builderIds.filter((id) => typeof id === "string"))],
      laborRequired: Math.max(1, finiteInt(site.laborRequired, CONSTRUCTION_DEFS.house.laborRequired)),
      laborDone: Math.min(
        Math.max(1, finiteInt(site.laborRequired, CONSTRUCTION_DEFS.house.laborRequired)),
        finiteInt(site.laborDone, 0),
      ),
      startedDay: finiteInt(site.startedDay, 1),
      laborCoins: finiteInt(site.laborCoins, 0),
      materialCoins: finiteInt(site.materialCoins, 0),
      timberCost: finiteInt(site.timberCost, 0),
    })),
    completed: completed.map((entry) => ({
      ...entry,
      kind: "house",
      type: "home",
      door: { x: entry.door.x, y: entry.door.y },
      completedDay: finiteInt(entry.completedDay, 1),
    })),
  };
}

/** Ensure `TownConstruction` exists (legacy snapshots may omit the singleton). */
export function ensureConstruction(world: World): TownConstructionComponent {
  const worldEid = getWorldEntity(world);
  const existing = world.getComponent(worldEid, TownConstruction);
  if (existing !== undefined) {
    // Fast path: persisted component is already complete/valid.
    if (
      Number.isInteger(existing.nextHomeNumber) &&
      Array.isArray(existing.sites) &&
      Array.isArray(existing.completed) &&
      Number.isFinite(existing.lastDemandDay) &&
      Number.isFinite(existing.lastStartDay) &&
      Number.isFinite(existing.totalStarted) &&
      Number.isFinite(existing.totalCompleted)
    ) {
      return existing;
    }
    const normalized = normalizeConstruction(existing);
    world.setComponent(worldEid, TownConstruction, normalized);
    return normalized;
  }
  const created = createInitialConstruction();
  world.setComponent(worldEid, TownConstruction, created);
  return created;
}

// ---------------------------------------------------------------------------
// Demand evaluation
// ---------------------------------------------------------------------------

export interface HousingDemand {
  residents: number;
  homes: number;
  capacity: number;
  headroom: number;
  overcrowded: number;
  full: number;
  /** True when residents > densityLimit (real dwelling-growth pressure). */
  density: boolean;
  /** residents threshold implied by `homes * densityResidentsPerHome`. */
  densityLimit: number;
  densityResidentsPerHome: number;
}

function homeOccupancy(world: World): Map<string, number> {
  const occupancy = new Map<string, number>();
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    occupancy.set(info.homeId, (occupancy.get(info.homeId) ?? 0) + 1);
  }
  return occupancy;
}

/** Deterministic housing pressure snapshot across baseline + completed homes. */
export function evaluateHousingDemand(world: World): HousingDemand {
  const occupancy = homeOccupancy(world);
  const homeIds = allHomeIds(world);
  let residents = 0;
  for (const count of occupancy.values()) residents += count;
  let capacity = 0;
  let headroom = 0;
  let overcrowded = 0;
  let full = 0;
  for (const homeId of homeIds) {
    // Lazy fallback capacity via interiors state; dynamic states are ensured by map sync.
    const state = world.getComponent(getWorldEntity(world), TownInteriors)?.buildings[homeId];
    const tier =
      state !== undefined && Number.isFinite(state.tier) && state.tier >= 1
        ? Math.max(1, Math.min(3, Math.round(state.tier)))
        : 1;
    const cap = homeTierCapacity(tier);
    const occ = occupancy.get(homeId) ?? 0;
    capacity += cap;
    headroom += cap - occ;
    if (occ > cap) overcrowded += 1;
    if (occ >= cap) full += 1;
  }
  const densityResidentsPerHome = CONSTRUCTION_DEFS.house.demand.densityResidentsPerHome;
  const densityLimit = homeIds.length * densityResidentsPerHome;
  return {
    residents,
    homes: homeIds.length,
    capacity,
    headroom,
    overcrowded,
    full,
    density: residents > densityLimit,
    densityLimit,
    densityResidentsPerHome,
  };
}

// ---------------------------------------------------------------------------
// Costs / conserved payments
// ---------------------------------------------------------------------------

export interface HouseConstructionCost {
  timberCost: number;
  materialCoins: number;
  laborCoins: number;
  totalCoins: number;
}

function timberStock(economy: TownEconomyComponent): number {
  const value = economy.market.stock.timber;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function removeTimberStock(stock: Partial<Record<"timber", number>>, qty: number): number {
  const have = stock.timber;
  const available = typeof have === "number" && Number.isFinite(have) && have > 0 ? have : 0;
  const take = Math.min(available, Math.max(0, Math.floor(qty)));
  if (take <= 0) return 0;
  const left = available - take;
  if (left > 0) stock.timber = left;
  else delete stock.timber;
  return take;
}

export function houseConstructionCost(
  economy: TownEconomyComponent,
  def: ConstructionDef = CONSTRUCTION_DEFS.house,
): HouseConstructionCost {
  const materialCoins = def.timberCost * marketPrice(economy, "timber");
  return {
    timberCost: def.timberCost,
    materialCoins,
    laborCoins: def.laborCoins,
    totalCoins: materialCoins + def.laborCoins,
  };
}

export function canAffordHouseConstruction(
  economy: TownEconomyComponent,
  def: ConstructionDef = CONSTRUCTION_DEFS.house,
): boolean {
  const cost = houseConstructionCost(economy, def);
  const reserve = productionReserve(economy, "timber");
  return (
    timberStock(economy) - def.timberCost >= reserve &&
    economy.treasury >= cost.totalCoins
  );
}

// ---------------------------------------------------------------------------
// Map baseline cache + sync
// ---------------------------------------------------------------------------

interface BaselineMap {
  tiles: TownTile[];
  buildings: BuildingDef[];
  pois: PoiDef[];
  signature: string | null;
}

const baselineCache = new WeakMap<TownMap, BaselineMap>();

function baselineFor(map: TownMap): BaselineMap {
  let baseline = baselineCache.get(map);
  if (baseline === undefined) {
    baseline = {
      tiles: map.tiles.slice(),
      buildings: map.buildings.map((b) => ({ ...b, door: { ...b.door } })),
      pois: map.pois.map((p) => ({ ...p })),
      signature: null,
    };
    baselineCache.set(map, baseline);
  }
  return baseline;
}

function constructionMapSignature(construction: TownConstructionComponent): string {
  return JSON.stringify({
    completed: construction.completed.map((entry) => [
      entry.id,
      entry.name,
      entry.zh,
      entry.x,
      entry.y,
      entry.w,
      entry.h,
      entry.door.x,
      entry.door.y,
    ]),
    sites: construction.sites.map((entry) => [
      entry.id,
      entry.name,
      entry.zh,
      entry.x,
      entry.y,
      entry.w,
      entry.h,
      entry.door.x,
      entry.door.y,
    ]),
  });
}

function stampStructure(
  map: TownMap,
  structure: {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    door: { x: number; y: number };
  },
  type: string,
  name: string,
  buildings: BuildingDef[],
): void {
  for (let yy = structure.y; yy < structure.y + structure.h; yy += 1) {
    for (let xx = structure.x; xx < structure.x + structure.w; xx += 1) {
      if (xx >= 0 && yy >= 0 && xx < map.width && yy < map.height) {
        map.tiles[yy * map.width + xx] = TILE_BUILDING;
      }
    }
  }
  if (
    structure.door.x >= 0 &&
    structure.door.y >= 0 &&
    structure.door.x < map.width &&
    structure.door.y < map.height
  ) {
    map.tiles[structure.door.y * map.width + structure.door.x] = TILE_DOOR;
  }
  const building: BuildingDef = {
    id: structure.id,
    type,
    name,
    kind: "building",
    x: structure.x,
    y: structure.y,
    w: structure.w,
    h: structure.h,
    door: { x: structure.door.x, y: structure.door.y },
  };
  const existing = buildings.findIndex((entry) => entry.id === structure.id);
  if (existing >= 0) buildings[existing] = building;
  else buildings.push(building);
}

/**
 * Apply persisted `TownConstruction` completed structures + active sites onto
 * a pristine map copy (deduplicated by id, recomputes places/zones). Used by
 * history/sim copies that cannot access the live TownSim map.
 */
export function applyConstructionToMap(
  map: TownMap,
  construction: Pick<TownConstructionComponent, "completed" | "sites">,
): void {
  for (const structure of construction.completed) {
    stampStructure(
      map,
      structure,
      structure.type || CONSTRUCTION_DEFS.house.mapType,
      structure.name,
      map.buildings,
    );
  }
  const completedIds = new Set(construction.completed.map((entry) => entry.id));
  for (const site of construction.sites) {
    if (completedIds.has(site.id)) continue;
    stampStructure(map, site, "construction", site.name, map.buildings);
  }
  map.places = [
    ...map.buildings.map((building) => ({ ...building, door: { ...building.door } })),
    ...map.pois.map((poi) => ({ ...poi, door: { ...poi.door } })),
  ];
  map.zones = computeTownZones(map.tiles, map.width, map.height);
}

/**
 * Idempotently rebuild `sim.map` from the pristine baseline + persisted
 * completed structures + active sites. Cheap on unchanged state via signature.
 */
export function syncConstructionMap(world: World, sim: TownSim): boolean {
  const construction = ensureConstruction(world);
  const map = sim.map;
  const baseline = baselineFor(map);
  const signature = constructionMapSignature(construction);
  if (baseline.signature === signature) return false;

  for (let i = 0; i < baseline.tiles.length; i += 1) {
    map.tiles[i] = baseline.tiles[i]!;
  }
  map.buildings = baseline.buildings.map((b) => ({ ...b, door: { ...b.door } }));
  map.pois = baseline.pois.map((p) => ({ ...p }));
  const buildings = map.buildings;
  for (const structure of construction.completed) {
    stampStructure(
      map,
      structure,
      CONSTRUCTION_DEFS.house.mapType,
      structure.name,
      buildings,
    );
  }
  for (const site of construction.sites) {
    stampStructure(map, site, "construction", site.name, buildings);
  }
  map.places = [
    ...buildings,
    ...baseline.pois.map((p): PoiDef => ({ ...p, door: { ...p.door } })),
  ];
  map.zones = computeTownZones(map.tiles, map.width, map.height);
  sim.pathfinder.rebuild(map);
  sim.places = new Map(map.places.map((place) => [place.id, place]));
  baseline.signature = signature;
  // Ensure completed dynamic home interior states exist (e.g. legacy restore).
  ensureInteriors(world, sim.seed);
  return true;
}

// ---------------------------------------------------------------------------
// Site planning
// ---------------------------------------------------------------------------

interface SiteCandidate {
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
  approach: { x: number; y: number };
  score: number;
}

function rectOverlaps(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function doorCandidates(
  map: TownMap,
  x: number,
  y: number,
  w: number,
  h: number,
  occupied: ReadonlySet<number>,
  seed: number,
  day: number,
  nextHomeNumber: number,
): Array<{ door: { x: number; y: number }; approach: { x: number; y: number } }> {
  const perimeter: Array<readonly [number, number]> = [];
  for (let xx = x; xx < x + w; xx += 1) {
    perimeter.push([xx, y]);
    perimeter.push([xx, y + h - 1]);
  }
  for (let yy = y + 1; yy < y + h - 1; yy += 1) {
    perimeter.push([x, yy]);
    perimeter.push([x + w - 1, yy]);
  }
  const inside = (tx: number, ty: number): boolean =>
    tx >= x && tx < x + w && ty >= y && ty < y + h;
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [0, 1],
    [1, 0],
    [-1, 0],
    [0, -1],
  ];
  const results: Array<{
    door: { x: number; y: number };
    approach: { x: number; y: number };
    score: number;
  }> = [];
  for (const [tx, ty] of perimeter) {
    for (let d = 0; d < dirs.length; d += 1) {
      const [dx, dy] = dirs[d]!;
      const nx = tx + dx;
      const ny = ty + dy;
      if (inside(nx, ny)) continue;
      if (!isWalkableTile(map, nx, ny)) continue;
      const approachTile = ny * map.width + nx;
      if (occupied.has(approachTile)) continue;
      const doorHash = hash32(seed, day, nextHomeNumber, tx, ty, d, 0xd00a) >>> 0;
      const dist = Math.hypot(nx + 0.5 - (map.spawn.x + 0.5), ny + 0.5 - (map.spawn.y + 0.5));
      results.push({
        door: { x: tx, y: ty },
        approach: { x: nx, y: ny },
        score: dist + (doorHash % 1000) / 1000 * 0.05,
      });
    }
  }
  results.sort((a, b) => a.score - b.score);
  return results.map((entry) => ({ door: entry.door, approach: entry.approach }));
}

export interface SiteSelection {
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
  approach: { x: number; y: number };
}

/**
 * Deterministic site search over clear grass/meadow footprints near town,
 * avoiding buildings/POIs/crops/spawn/entities and validating reachability
 * against a temporary rebuilt pathfinder (reverts invalid candidates).
 */
export function findHouseSite(
  world: World,
  sim: TownSim,
  construction: TownConstructionComponent,
  day: number,
): SiteSelection | null {
  const def = CONSTRUCTION_DEFS.house;
  const map = sim.map;
  const width = def.footprint.w;
  const height = def.footprint.h;
  const worldEid = getWorldEntity(world);
  const occupied = new Set<number>();
  for (const eid of world.entityIds()) {
    const tr = world.getTransform(eid);
    if (tr === undefined) continue;
    const tx = Math.floor(tr.x);
    const ty = Math.floor(tr.y);
    if (tx >= 0 && ty >= 0 && tx < map.width && ty < map.height) {
      occupied.add(ty * map.width + tx);
    }
  }
  const poiTiles = new Set(map.pois.map((poi) => poi.y * map.width + poi.x));
  const cropTiles = new Set<number>();
  const crops = world.getComponent(worldEid, TownCrops);
  if (crops !== undefined) {
    for (const plot of crops.plots) cropTiles.add(plot.y * map.width + plot.x);
  }
  const blockedTiles = new Set<number>();
  for (const building of map.buildings) {
    for (let yy = building.y; yy < building.y + building.h; yy += 1) {
      for (let xx = building.x; xx < building.x + building.w; xx += 1) {
        blockedTiles.add(yy * map.width + xx);
      }
    }
    blockedTiles.add(building.door.y * map.width + building.door.x);
  }
  const spawnTile = map.spawn.y * map.width + map.spawn.x;
  const margin = 2;
  const candidates: SiteCandidate[] = [];
  for (let y = margin; y <= map.height - height - margin; y += 1) {
    for (let x = margin; x <= map.width - width - margin; x += 1) {
      let valid = true;
      for (let yy = y; yy < y + height && valid; yy += 1) {
        for (let xx = x; xx < x + width; xx += 1) {
          const tile = yy * map.width + xx;
          const code = map.tiles[tile];
          if (code !== TILE_GRASS && code !== TILE_MEADOW) {
            valid = false;
            break;
          }
          if (
            tile === spawnTile ||
            blockedTiles.has(tile) ||
            poiTiles.has(tile) ||
            cropTiles.has(tile) ||
            occupied.has(tile)
          ) {
            valid = false;
            break;
          }
        }
      }
      if (!valid) continue;
      const doors = doorCandidates(
        map,
        x,
        y,
        width,
        height,
        occupied,
        sim.seed,
        day,
        construction.nextHomeNumber,
      );
      if (doors.length === 0) continue;
      const door = doors[0]!;
      const centerX = x + (width - 1) / 2;
      const centerY = y + (height - 1) / 2;
      const dist = Math.hypot(centerX - map.spawn.x, centerY - map.spawn.y);
      const jitter =
        ((hash32(sim.seed, day, construction.nextHomeNumber, x, y, 0x51e) >>> 0) % 1000) /
        1000 *
        0.75;
      candidates.push({
        x,
        y,
        w: width,
        h: height,
        door: door.door,
        approach: door.approach,
        score: dist + jitter,
      });
    }
  }
  candidates.sort(
    (a, b) =>
      a.score - b.score ||
      a.y - b.y ||
      a.x - b.x ||
      a.door.y - b.door.y ||
      a.door.x - b.door.x,
  );
  if (candidates.length === 0) return null;
  const spawnTileForPath = map.spawn.y * map.width + map.spawn.x;
  const maxTrials = Math.min(candidates.length, 24);
  for (let trial = 0; trial < maxTrials; trial += 1) {
    const candidate = candidates[trial]!;
    const original: Array<{ tile: number; code: TownTile }> = [];
    for (let yy = candidate.y; yy < candidate.y + candidate.h; yy += 1) {
      for (let xx = candidate.x; xx < candidate.x + candidate.w; xx += 1) {
        const tile = yy * map.width + xx;
        original.push({ tile, code: map.tiles[tile]! });
        map.tiles[tile] = TILE_BUILDING;
      }
    }
    const doorTile = candidate.door.y * map.width + candidate.door.x;
    map.tiles[doorTile] = TILE_DOOR;
    sim.pathfinder.rebuild(map);
    let reachable =
      sim.pathfinder.findPath(spawnTileForPath, doorTile) !== null &&
      sim.pathfinder.findPath(
        spawnTileForPath,
        candidate.approach.y * map.width + candidate.approach.x,
      ) !== null;
    if (reachable) {
      for (const building of map.buildings) {
        if (
          sim.pathfinder.findPath(
            spawnTileForPath,
            building.door.y * map.width + building.door.x,
          ) === null
        ) {
          reachable = false;
          break;
        }
      }
    }
    if (reachable) {
      for (const poi of map.pois) {
        if (sim.pathfinder.findPath(spawnTileForPath, poi.y * map.width + poi.x) === null) {
          reachable = false;
          break;
        }
      }
    }
    for (const entry of original) map.tiles[entry.tile] = entry.code;
    sim.pathfinder.rebuild(map);
    if (reachable) {
      return {
        x: candidate.x,
        y: candidate.y,
        w: candidate.w,
        h: candidate.h,
        door: { ...candidate.door },
        approach: { ...candidate.approach },
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

interface ResidentRow {
  eid: EntityId;
  info: ResidentInfoComponent;
  state: ResidentStateComponent | undefined;
  family: ResidentFamilyComponent | undefined;
  lifecycle: ResidentLifecycleComponent | undefined;
}

function livingResidentRows(world: World): ResidentRow[] {
  const rows: ResidentRow[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    if (!world.hasEntity(eid) || !isTownActorAlive(world, eid)) continue;
    const health = world.getComponent(eid, ResidentHealth);
    if (health !== undefined && health.health <= 0) continue;
    rows.push({
      eid,
      info,
      state: world.getComponent(eid, ResidentState),
      family: world.getComponent(eid, ResidentFamily),
      lifecycle: world.getComponent(eid, ResidentLifecycle),
    });
  }
  rows.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  return rows;
}

function isFallbackBuilder(info: ResidentInfoComponent): boolean {
  return info.ageGroup === "adult" || info.ageGroup === "elder";
}

function pickBuilders(
  rows: readonly ResidentRow[],
  maxBuilders: number,
  excludedIds: ReadonlySet<string>,
): string[] {
  const picked: string[] = [];
  const carpenters = rows.filter(
    (row) => row.info.role === "carpenter" && !excludedIds.has(row.info.id),
  );
  for (const row of carpenters) {
    if (picked.length >= maxBuilders) break;
    if (!picked.includes(row.info.id)) picked.push(row.info.id);
  }
  if (picked.length < maxBuilders) {
    const fallback = rows.filter(
      (row) =>
        isFallbackBuilder(row.info) &&
        !excludedIds.has(row.info.id) &&
        !picked.includes(row.info.id),
    );
    for (const row of fallback) {
      if (picked.length >= maxBuilders) break;
      picked.push(row.info.id);
    }
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Conserved start / payment + map deltas
// ---------------------------------------------------------------------------

export interface MapDeltaBuildingPayload {
  id: string;
  type: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
}

export interface MapDeltaPayload {
  tiles: Array<{ x: number; y: number; code: number }>;
  buildings: MapDeltaBuildingPayload[];
  places: ContentPlace[];
  interiors: Array<Record<string, unknown>>;
}

function mapBuildingPayload(building: BuildingDef): MapDeltaBuildingPayload {
  return {
    id: building.id,
    type: building.type,
    name: building.name,
    x: building.x,
    y: building.y,
    w: building.w,
    h: building.h,
    door: { x: building.door.x, y: building.door.y },
  };
}

function placePayload(place: {
  id: string;
  kind: "building" | "poi";
  type: string;
  name: string;
  door: { x: number; y: number };
}): ContentPlace {
  return {
    id: place.id,
    kind: place.kind,
    type: place.type,
    name: place.name,
    door: { x: place.door.x, y: place.door.y },
    tileX: place.door.x,
    tileY: place.door.y,
  };
}

function structureFootprintTiles(
  sim: TownSim,
  structure: { x: number; y: number; w: number; h: number },
): Array<{ x: number; y: number; code: number }> {
  const map = sim.map;
  const tiles: Array<{ x: number; y: number; code: number }> = [];
  for (let yy = structure.y; yy < structure.y + structure.h; yy += 1) {
    for (let xx = structure.x; xx < structure.x + structure.w; xx += 1) {
      if (xx < 0 || yy < 0 || xx >= map.width || yy >= map.height) continue;
      tiles.push({ x: xx, y: yy, code: map.tiles[yy * map.width + xx] ?? TILE_BUILDING });
    }
  }
  return tiles;
}

export function buildConstructionStartDelta(
  sim: TownSim,
  site: ConstructionSite,
): MapDeltaPayload {
  const map = sim.map;
  const tiles = structureFootprintTiles(sim, site);
  const building = map.buildings.find((entry) => entry.id === site.id);
  const place = map.places.find((entry) => entry.id === site.id);
  return {
    tiles,
    buildings: building !== undefined ? [mapBuildingPayload(building)] : [],
    places: place !== undefined ? [placePayload(place)] : [],
    interiors: [],
  };
}

export function buildConstructionCompleteDelta(
  sim: TownSim,
  structure: CompletedStructure,
  interiorDef: InteriorDef = dynamicHomeInteriorDefsForStructure(structure),
): MapDeltaPayload {
  const map = sim.map;
  const building = map.buildings.find((entry) => entry.id === structure.id);
  const place = map.places.find((entry) => entry.id === structure.id);
  return {
    // Include the completed footprint so a map copy that missed the start delta
    // still gets building/door tiles idempotently.
    tiles: structureFootprintTiles(sim, structure),
    buildings: building !== undefined ? [mapBuildingPayload(building)] : [],
    places: place !== undefined ? [placePayload(place)] : [],
    interiors: [buildInteriorContentEntry(interiorDef, structure.door)],
  };
}

function dynamicHomeInteriorDefsForStructure(structure: CompletedStructure): InteriorDef {
  return dynamicHomeInteriorDef(
    homeHouseholdNumber(structure.id),
    structure.name,
    structure.zh,
  );
}

function clearForageOnTiles(world: World, sim: TownSim, tiles: readonly number[]): void {
  const worldEid = getWorldEntity(world);
  const eco = world.getComponent(worldEid, TownEcology);
  const forage = world.getComponent(worldEid, TownForage);
  if (eco === undefined || forage === undefined) return;
  const nextEco = structuredClone(eco);
  const nextForage = structuredClone(forage);
  let changed = false;
  const consumedByBiome = new Map<keyof typeof nextForage.biomes, number>();
  for (const tile of tiles) {
    const biome = forageBiomeAtTile(sim.map, tile);
    if (biome === null) continue;
    const before = nextEco.plantBiomass[tile] ?? 0;
    if (before > 0) {
      const moved = adjustPlantBiomass(nextEco, nextForage, sim.map, tile, -before);
      if (moved !== 0) changed = true;
    }
    if (nextEco.plantBiomass[tile] !== 0) {
      nextEco.plantBiomass[tile] = 0;
      changed = true;
    }
    consumedByBiome.set(biome, (consumedByBiome.get(biome) ?? 0) + 1);
  }
  // Construction consumes each footprint tile's forage capacity once, even if
  // the rooted patch had zero standing biomass.
  for (const [biome, count] of consumedByBiome) {
    const pool = nextForage.biomes[biome];
    if (pool === undefined) continue;
    const nextCapacity = Math.max(
      0,
      roundTownQuantity(pool.capacity - count * FORAGE_BIOME_DENSITY[biome]),
    );
    if (nextCapacity !== pool.capacity) {
      pool.capacity = nextCapacity;
      changed = true;
    }
    if (pool.biomass > pool.capacity) {
      pool.biomass = pool.capacity;
      changed = true;
    }
  }
  if (changed) {
    world.setComponent(worldEid, TownEcology, nextEco);
    world.setComponent(worldEid, TownForage, nextForage);
  }
}

function clearAffectedPaths(world: World, blockedTiles: ReadonlySet<number>): void {
  const pathUsesBlocked = (path: readonly number[], destTile: number | null): boolean => {
    if (destTile !== null && blockedTiles.has(destTile)) return true;
    for (const tile of path) {
      if (blockedTiles.has(tile)) return true;
    }
    return false;
  };
  for (const eid of world.query(ResidentMotion)) {
    const motion = world.getComponent(eid, ResidentMotion);
    if (motion === undefined) continue;
    if (pathUsesBlocked(motion.path, motion.destTile)) {
      clearDestination(motion);
    }
  }
  for (const eid of world.query(AnimalMotion)) {
    const motion = world.getComponent(eid, AnimalMotion);
    if (motion === undefined) continue;
    if (pathUsesBlocked(motion.path, motion.destTile)) {
      clearDestination(motion);
    }
  }
}

export interface ConstructionDemandResult {
  day: number;
  demand: HousingDemand;
  started: boolean;
  site: ConstructionSite | null;
  reason:
    | "started"
    | "already_evaluated"
    | "site_active"
    | "already_started_today"
    | "no_need"
    | "insufficient_resources"
    | "no_site";
}

/**
 * Daily construction demand evaluation. Deterministically starts at most one
 * house when overcrowded, headroom <= threshold, or resident density exceeds
 * `homes * densityResidentsPerHome`; resources + a valid site are also
 * required. Returns a structured reason; no events when skipped.
 */
export function evaluateConstructionDemand(
  world: World,
  sim: TownSim,
  day: number,
  ctx?: GameContext,
): ConstructionDemandResult {
  syncConstructionMap(world, sim);
  let construction = ensureConstruction(world);
  const demand = evaluateHousingDemand(world);
  if (construction.lastDemandDay >= day) {
    return { day, demand, started: false, site: null, reason: "already_evaluated" };
  }
  construction = { ...construction, lastDemandDay: day };
  world.setComponent(getWorldEntity(world), TownConstruction, construction);
  const def = CONSTRUCTION_DEFS.house;
  if (construction.sites.length >= def.demand.maxConcurrentSites) {
    return { day, demand, started: false, site: null, reason: "site_active" };
  }
  if (construction.lastStartDay === day) {
    return { day, demand, started: false, site: null, reason: "already_started_today" };
  }
  const needHouse =
    (def.demand.overcrowdedTriggers && demand.overcrowded > 0) ||
    demand.headroom <= def.demand.headroomThreshold ||
    demand.density;
  if (!needHouse) {
    return { day, demand, started: false, site: null, reason: "no_need" };
  }
  const economy = ensureEconomy(world, sim);
  const cost = houseConstructionCost(economy, def);
  const timberReserve = productionReserve(economy, "timber");
  const stockBefore = timberStock(economy);
  const timberShort = Math.max(0, timberReserve + def.timberCost - stockBefore);
  // Under real dwelling-density pressure the town may import the missing timber
  // kit from external traders (treasury pays external; all accounts conserved).
  // Manual overcrowding-only starts still require local stock above reserve.
  const importTimber = demand.density ? timberShort : 0;
  const importCoins = importTimber * wholesalePrice(economy, "timber");
  const timberOk = stockBefore - def.timberCost >= timberReserve;
  if ((!timberOk && importTimber <= 0) || economy.treasury < cost.totalCoins + importCoins) {
    return { day, demand, started: false, site: null, reason: "insufficient_resources" };
  }
  syncConstructionMap(world, sim);
  const selection = findHouseSite(world, sim, construction, day);
  if (selection === null) {
    return { day, demand, started: false, site: null, reason: "no_site" };
  }
  let homeNumber = construction.nextHomeNumber;
  const existingIds = new Set<string>([
    ...sim.map.buildings.map((b) => b.id),
    ...construction.completed.map((c) => c.id),
    ...construction.sites.map((s) => s.id),
  ]);
  let siteId = homeIdForHousehold(homeNumber);
  while (existingIds.has(siteId)) {
    homeNumber += 1;
    siteId = homeIdForHousehold(homeNumber);
  }
  const name = `${def.namePrefix} ${homeNumber}`;
  const zh = `${def.zhNamePrefix} ${homeNumber}`;
  const rows = livingResidentRows(world);
  const assignedElsewhere = new Set<string>();
  for (const site of construction.sites) {
    for (const id of site.builderIds) assignedElsewhere.add(id);
  }
  const builderIds = pickBuilders(rows, def.maxBuilders, assignedElsewhere);
  const site: ConstructionSite = {
    id: siteId,
    kind: "house",
    name,
    zh,
    x: selection.x,
    y: selection.y,
    w: selection.w,
    h: selection.h,
    door: { ...selection.door },
    startedDay: day,
    laborRequired: def.laborRequired,
    laborDone: 0,
    builderIds,
    laborCoins: cost.laborCoins,
    materialCoins: cost.materialCoins,
    timberCost: cost.timberCost,
  };

  // Conserved payment: treasury -> market (materials) + carpentry (labor),
  // plus external counterparty for any imported timber kit.
  const nextEconomy = cloneEconomy(economy);
  if (importTimber > 0) {
    const remainingTimber = stockBefore + importTimber - def.timberCost;
    if (remainingTimber > 0) nextEconomy.market.stock.timber = remainingTimber;
    else delete nextEconomy.market.stock.timber;
    nextEconomy.externalBalance += importCoins;
  } else {
    removeTimberStock(nextEconomy.market.stock, def.timberCost);
  }
  nextEconomy.treasury -= cost.totalCoins + importCoins;
  nextEconomy.market.cash += cost.materialCoins;
  let carpentry = nextEconomy.workplaces["carpentry"];
  if (carpentry === undefined) {
    carpentry = { cash: 0, stock: {} };
    nextEconomy.workplaces["carpentry"] = carpentry;
  }
  carpentry.cash += cost.laborCoins;

  // Clear local forage on footprint tiles before map tiles change.
  const footprintTiles: number[] = [];
  for (let yy = site.y; yy < site.y + site.h; yy += 1) {
    for (let xx = site.x; xx < site.x + site.w; xx += 1) {
      footprintTiles.push(yy * sim.map.width + xx);
    }
  }
  clearForageOnTiles(world, sim, footprintTiles);

  construction = {
    ...construction,
    nextHomeNumber: homeNumber + 1,
    lastDemandDay: day,
    lastStartDay: day,
    totalStarted: construction.totalStarted + 1,
    sites: [...construction.sites, site],
  };
  world.setComponent(getWorldEntity(world), TownEconomy, nextEconomy);
  world.setComponent(getWorldEntity(world), TownConstruction, construction);
  syncConstructionMap(world, sim);
  clearAffectedPaths(world, new Set(footprintTiles));

  if (ctx !== undefined) {
    const runtime = ensureRuntime(world);
    const builderNames = builderIds
      .map((id) => rows.find((row) => row.info.id === id)?.info.name ?? id)
      .filter((nameValue) => nameValue.length > 0);
    const doorTile = site.door.y * sim.map.width + site.door.x;
    const who = builderNames.length > 0 ? builderNames.join(" and ") : "Townsfolk";
    emitTownEvent(
      ctx,
      runtime,
      "construction",
      townTicks(5),
      `${who} started building ${site.name}.`,
      {
        phase: "started",
        id: site.id,
        homeId: site.id,
        name: site.name,
        zh: site.zh,
        structureKind: site.kind,
        tile: doorTile,
        x: site.x,
        y: site.y,
        w: site.w,
        h: site.h,
        door: { ...site.door },
        laborRequired: site.laborRequired,
        builderIds: [...site.builderIds],
        builderNames: [...builderNames],
        laborCoins: site.laborCoins,
        materialCoins: site.materialCoins,
        timberCost: site.timberCost,
        startedDay: day,
      },
    );
    ctx.emitAll("mapDelta", buildConstructionStartDelta(sim, site));
  }
  return { day, demand, started: true, site, reason: "started" };
}

// ---------------------------------------------------------------------------
// Completion: household move + dynamic home/interior/map
// ---------------------------------------------------------------------------

interface HouseholdMoveResult {
  fromHomeId: string | null;
  residentIds: string[];
  residentNames: string[];
}

interface HomeMoveContext {
  byId: Map<string, ResidentRow>;
  occupants: ResidentRow[];
  spousePairs: Array<[string, string]>;
  courtshipPairs: Array<[string, string]>;
  parentsOf: Map<string, Set<string>>;
}

function residentIsMinor(row: ResidentRow): boolean {
  const stage = row.lifecycle?.lifeStage ?? row.info.ageGroup;
  return stage === "child" || stage === "teen";
}

function buildHomeMoveContext(occupants: readonly ResidentRow[]): HomeMoveContext {
  const byId = new Map<string, ResidentRow>();
  const spouseAdj = new Map<string, Set<string>>();
  const courtshipAdj = new Map<string, Set<string>>();
  const parentsOf = new Map<string, Set<string>>();
  for (const row of occupants) {
    byId.set(row.info.id, row);
    spouseAdj.set(row.info.id, new Set());
    courtshipAdj.set(row.info.id, new Set());
    parentsOf.set(row.info.id, new Set());
  }
  const linkPair = (adj: Map<string, Set<string>>, a: string, b: string): void => {
    if (a === b || !byId.has(a) || !byId.has(b)) return;
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  for (const row of occupants) {
    const family = row.family;
    if (family === undefined) continue;
    if (family.spouseId !== null) linkPair(spouseAdj, row.info.id, family.spouseId);
    if (family.courtshipPartnerId !== null) {
      linkPair(courtshipAdj, row.info.id, family.courtshipPartnerId);
    }
    for (const parentId of family.parentIds) {
      if (byId.has(parentId)) parentsOf.get(row.info.id)!.add(parentId);
    }
    for (const childId of family.childrenIds) {
      if (byId.has(childId)) parentsOf.get(childId)!.add(row.info.id);
    }
  }
  const pairsFromAdj = (adj: Map<string, Set<string>>): Array<[string, string]> => {
    const pairs: Array<[string, string]> = [];
    const seen = new Set<string>();
    for (const [a, partners] of adj) {
      for (const b of partners) {
        const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push(a < b ? [a, b] : [b, a]);
      }
    }
    pairs.sort((x, y) =>
      x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0,
    );
    return pairs;
  };
  return {
    byId,
    occupants: [...occupants],
    spousePairs: pairsFromAdj(spouseAdj),
    courtshipPairs: pairsFromAdj(courtshipAdj),
    parentsOf,
  };
}

interface MoverCandidate {
  rows: ResidentRow[];
  total: number;
  key: string;
  strict: boolean;
  oldSafe: boolean;
  meetsMin: boolean;
  movedSafe: boolean;
  spouseSplit: number;
  courtshipSplit: number;
  preference: number;
}

/**
 * Score one deterministic subset of residents from a home.
 *
 * Hardest constraints first: old-home minors keep at least one parent when one
 * exists; relieve the old home when possible; keep intact pairs when possible.
 * When a family exceeds new-home capacity the subset search naturally finds a
 * partial move (e.g. one parent + all children, or a sibling cohort).
 */
function scoreMoverCandidate(
  ctx: HomeMoveContext,
  movedRows: readonly ResidentRow[],
  oldCapacity: number,
): MoverCandidate {
  const ids = new Set(movedRows.map((row) => row.info.id));
  const total = movedRows.length;
  const minMove = Math.max(0, ctx.occupants.length - oldCapacity);
  let spouseIntact = 0;
  let spouseSplit = 0;
  for (const [a, b] of ctx.spousePairs) {
    const ma = ids.has(a);
    const mb = ids.has(b);
    if (ma && mb) spouseIntact += 1;
    else if (ma !== mb) spouseSplit += 1;
  }
  let courtshipIntact = 0;
  let courtshipSplit = 0;
  for (const [a, b] of ctx.courtshipPairs) {
    const ma = ids.has(a);
    const mb = ids.has(b);
    if (ma && mb) courtshipIntact += 1;
    else if (ma !== mb) courtshipSplit += 1;
  }
  let minors = 0;
  let adults = 0;
  let movedParented = 0;
  let movedUnparented = 0;
  let orphanMoved = 0;
  let oldUnsafe = 0;
  for (const row of ctx.occupants) {
    const minor = residentIsMinor(row);
    const moving = ids.has(row.info.id);
    if (moving) {
      if (minor) minors += 1;
      else adults += 1;
    }
    const parents = [...(ctx.parentsOf.get(row.info.id) ?? [])];
    if (!minor) continue;
    if (moving) {
      if (parents.length === 0) orphanMoved += 1;
      else if (parents.some((parentId) => ids.has(parentId))) movedParented += 1;
      else movedUnparented += 1;
    } else if (parents.length > 0 && !parents.some((parentId) => !ids.has(parentId))) {
      // All in-home parents moved while this minor stayed behind.
      oldUnsafe += 1;
    }
  }
  const strict =
    spouseSplit === 0 &&
    courtshipSplit === 0 &&
    movedUnparented === 0 &&
    oldUnsafe === 0;
  let preference = 0;
  if (spouseIntact > 0 && movedParented > 0) preference += 100_000;
  else if (movedParented > 0) preference += 60_000;
  if (orphanMoved > 0) preference += 25_000;
  if (spouseIntact > 0) preference += 10_000;
  if (courtshipIntact > 0) preference += 5_000;
  preference +=
    spouseIntact * 1_000 +
    movedParented * 500 +
    orphanMoved * 200 +
    minors * 50 +
    adults * 10 +
    total * 20 -
    movedUnparented * 20;
  return {
    rows: [...movedRows].sort((a, b) =>
      a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0,
    ),
    total,
    key: [...ids].sort().join(","),
    strict,
    oldSafe: oldUnsafe === 0,
    meetsMin: total >= minMove,
    movedSafe: movedUnparented === 0,
    spouseSplit,
    courtshipSplit,
    preference,
  };
}

function compareMoverCandidates(a: MoverCandidate, b: MoverCandidate): number {
  if (a.oldSafe !== b.oldSafe) return a.oldSafe ? -1 : 1;
  if (a.meetsMin !== b.meetsMin) return a.meetsMin ? -1 : 1;
  if (a.strict !== b.strict) return a.strict ? -1 : 1;
  if (a.movedSafe !== b.movedSafe) return a.movedSafe ? -1 : 1;
  if (a.spouseSplit !== b.spouseSplit) return a.spouseSplit - b.spouseSplit;
  if (a.courtshipSplit !== b.courtshipSplit) return a.courtshipSplit - b.courtshipSplit;
  if (a.preference !== b.preference) return b.preference - a.preference;
  if (a.total !== b.total) return b.total - a.total;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function selectCohesiveMovers(
  world: World,
  occupants: readonly ResidentRow[],
  oldHomeId: string,
  newCapacity: number,
): ResidentRow[] {
  const sorted = [...occupants].sort((a, b) =>
    a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0,
  );
  if (sorted.length <= newCapacity) return sorted;
  const ctx = buildHomeMoveContext(sorted);
  const oldCapacity = homeCapacity(world, oldHomeId);
  const maxMovers = Math.min(newCapacity, sorted.length);
  let best: MoverCandidate | null = null;
  const chosen: ResidentRow[] = [];

  const consider = (): void => {
    if (chosen.length === 0) return;
    const candidate = scoreMoverCandidate(ctx, chosen, oldCapacity);
    if (best === null || compareMoverCandidates(candidate, best) < 0) best = candidate;
  };

  const search = (startIndex: number, remaining: number): void => {
    if (chosen.length > 0) consider();
    if (remaining <= 0) return;
    for (let index = startIndex; index < sorted.length; index += 1) {
      chosen.push(sorted[index]!);
      search(index + 1, remaining - 1);
      chosen.pop();
    }
  };
  search(0, maxMovers);
  // Deterministic fallback: always take up to newCapacity from this chosen
  // home (prefer the best-scored subset above) so overcrowded homes are never
  // bypassed when no perfectly intact group fits.
  if (best !== null) return (best as MoverCandidate).rows;
  return sorted.slice(0, maxMovers);
}

function splitPantryStock(
  stock: Partial<Record<GoodId, number>>,
  movers: number,
  totalOccupants: number,
): {
  moved: Partial<Record<GoodId, number>>;
  stayed: Partial<Record<GoodId, number>>;
} {
  const moved: Partial<Record<GoodId, number>> = {};
  const stayed: Partial<Record<GoodId, number>> = {};
  if (movers <= 0 || totalOccupants <= 0) return { moved, stayed: { ...stock } };
  if (movers >= totalOccupants) return { moved: { ...stock }, stayed };
  for (const good of Object.keys(stock).sort()) {
    const key = good as GoodId;
    const qty = stock[key];
    if (typeof qty !== "number" || !Number.isFinite(qty) || qty <= 0) continue;
    const movedQty = Math.max(0, Math.floor((qty * movers) / totalOccupants));
    const stayedQty = qty - movedQty;
    if (movedQty > 0) moved[key] = movedQty;
    if (stayedQty > 0) stayed[key] = stayedQty;
  }
  return { moved, stayed };
}

function moveHouseholdToNewHome(
  world: World,
  sim: TownSim,
  structure: CompletedStructure,
  day: number,
): HouseholdMoveResult {
  void day;
  const worldEid = getWorldEntity(world);
  const rows = livingResidentRows(world);
  const byHome = new Map<string, ResidentRow[]>();
  for (const row of rows) {
    const list = byHome.get(row.info.homeId) ?? [];
    list.push(row);
    byHome.set(row.info.homeId, list);
  }
  for (const list of byHome.values()) {
    list.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  }
  const newCapacity = CONSTRUCTION_DEFS.house.capacity;
  const oldHomeIds = [...byHome.keys()]
    .filter((id) => id !== structure.id && (byHome.get(id)?.length ?? 0) > 0)
    .sort();
  let selectedHome: string | null = null;
  let movers: ResidentRow[] = [];
  if (oldHomeIds.length > 0) {
    const stats = oldHomeIds.map((id) => {
      const occ = byHome.get(id)?.length ?? 0;
      const cap = homeCapacity(world, id);
      return {
        id,
        occ,
        cap,
        overcrowded: occ > cap,
        full: occ >= cap,
      };
    });
    stats.sort((a, b) => {
      const over = Number(b.overcrowded) - Number(a.overcrowded);
      if (over !== 0) return over;
      const full = Number(b.full) - Number(a.full);
      if (full !== 0) return full;
      if (b.occ !== a.occ) return b.occ - a.occ;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    for (const candidate of stats) {
      const occupants = byHome.get(candidate.id)!;
      movers = selectCohesiveMovers(world, occupants, candidate.id, newCapacity);
      if (movers.length > 0) {
        selectedHome = candidate.id;
        break;
      }
    }
  }
  if (selectedHome === null || movers.length === 0) {
    return { fromHomeId: null, residentIds: [], residentNames: [] };
  }
  const householdNumber = homeHouseholdNumber(structure.id);
  for (const row of movers) {
    const nextInfo: ResidentInfoComponent = {
      ...row.info,
      homeId: structure.id,
      household: householdNumber,
    };
    world.setComponent(row.eid, ResidentInfo, nextInfo);
    const family = row.family ?? world.getComponent(row.eid, ResidentFamily);
    if (family !== undefined) {
      const nextFamily: ResidentFamilyComponent = { ...family, homeId: structure.id };
      world.setComponent(row.eid, ResidentFamily, nextFamily);
    }
    recordResidentMemory(world, row.eid, {
      tick: world.tick,
      kind: "milestone",
      importance: 30,
      valence: 12,
      placeId: structure.id,
      summary: `Moved into ${structure.name}`,
    });
  }

  // Pantry: whole move when the old home empties; otherwise split existing
  // stock proportionally with exact integer conservation, always defining the
  // new home's pantry entry.
  const totalOldOccupants = byHome.get(selectedHome)?.length ?? movers.length;
  const remainingOld = movers.length < totalOldOccupants;
  const economy = ensureEconomy(world, sim);
  const nextEconomy = cloneEconomy(economy);
  const oldPantry = nextEconomy.households[selectedHome];
  if (!remainingOld) {
    if (oldPantry !== undefined) {
      nextEconomy.households[structure.id] = oldPantry;
      delete nextEconomy.households[selectedHome];
    } else {
      nextEconomy.households[structure.id] = { stock: {} };
    }
  } else {
    const split = splitPantryStock(
      oldPantry?.stock ?? {},
      movers.length,
      totalOldOccupants,
    );
    nextEconomy.households[structure.id] = { stock: split.moved };
    if (oldPantry !== undefined) {
      nextEconomy.households[selectedHome] = { stock: split.stayed };
    }
  }
  world.setComponent(worldEid, TownEconomy, nextEconomy);

  return {
    fromHomeId: selectedHome,
    residentIds: movers.map((row) => row.info.id),
    residentNames: movers.map((row) => row.info.name),
  };
}

// ---------------------------------------------------------------------------
// Tick progress / completion
// ---------------------------------------------------------------------------

function siteDoorTile(sim: TownSim, site: { door: { x: number; y: number } }): number {
  return site.door.y * sim.map.width + site.door.x;
}

export function advanceConstruction(world: World, sim: TownSim, ctx?: GameContext): void {
  const worldEid = getWorldEntity(world);
  let construction = ensureConstruction(world);
  if (construction.sites.length === 0) return;
  const def = CONSTRUCTION_DEFS.house;
  const clock = world.getComponent(worldEid, TownClock);
  const minute = clock?.minuteOfDay ?? 0;
  const day = clock?.day ?? 1;
  const inWorkWindow = minute >= def.workStartMinute && minute < def.workEndMinute;
  const rows = livingResidentRows(world);
  const rowById = new Map(rows.map((row) => [row.info.id, row]));
  const nextSites: ConstructionSite[] = [];
  const completedNow: CompletedStructure[] = [];
  const halfway: Array<{ site: ConstructionSite; laborDone: number }> = [];
  let changed = false;
  const currentTick = ctx?.tick ?? world.tick;

  for (const site of construction.sites) {
    let builderIds = site.builderIds.filter((id, index, list) => {
      return list.indexOf(id) === index && rowById.has(id);
    });
    const localAssigned = new Set<string>();
    for (const other of construction.sites) {
      if (other.id === site.id) continue;
      for (const id of other.builderIds) {
        if (rowById.has(id)) localAssigned.add(id);
      }
    }
    if (builderIds.length < def.maxBuilders) {
      const exclude = new Set<string>([...localAssigned, ...builderIds]);
      const added = pickBuilders(rows, def.maxBuilders - builderIds.length, exclude);
      builderIds = [...builderIds, ...added];
    }
    if (
      builderIds.length !== site.builderIds.length ||
      builderIds.some((id, index) => id !== site.builderIds[index])
    ) {
      changed = true;
    }
    let activeBuilders = 0;
    if (inWorkWindow) {
      for (const id of builderIds) {
        const row = rowById.get(id);
        if (row === undefined) continue;
        const state = world.getComponent(row.eid, ResidentState);
        if (state === undefined) continue;
        if (state.activity !== "building" || state.goal !== "build") continue;
        if (state.indoor) continue;
        const motion = world.getComponent(row.eid, ResidentMotion);
        if (motion !== undefined && motion.busyUntilTick > currentTick) continue;
        const tr = world.getTransform(row.eid);
        if (tr === undefined) continue;
        const nearDoor =
          Math.hypot(tr.x - (site.door.x + 0.5), tr.y - (site.door.y + 0.5)) <= 2.25;
        if (state.placeId !== site.id && !nearDoor) continue;
        activeBuilders += 1;
      }
    }
    let laborDone = site.laborDone;
    if (activeBuilders > 0 && laborDone < site.laborRequired) {
      laborDone = Math.min(site.laborRequired, laborDone + activeBuilders);
      if (laborDone !== site.laborDone) changed = true;
    }
    const updatedSite: ConstructionSite = {
      ...site,
      builderIds,
      laborDone,
    };
    if (laborDone >= site.laborRequired) {
      completedNow.push({
        id: site.id,
        kind: site.kind,
        type: "home",
        name: site.name,
        zh: site.zh,
        x: site.x,
        y: site.y,
        w: site.w,
        h: site.h,
        door: { ...site.door },
        completedDay: day,
      });
      changed = true;
    } else {
      nextSites.push(updatedSite);
      const half = site.laborRequired / 2;
      if (site.laborDone < half && laborDone >= half) {
        halfway.push({ site: updatedSite, laborDone });
      }
    }
  }

  if (!changed) return;
  construction = {
    ...construction,
    sites: nextSites,
    completed:
      completedNow.length > 0
        ? [...construction.completed, ...completedNow]
        : construction.completed,
    totalCompleted: construction.totalCompleted + completedNow.length,
  };
  world.setComponent(worldEid, TownConstruction, construction);

  const moves: Array<{ structure: CompletedStructure; move: HouseholdMoveResult }> = [];
  if (completedNow.length > 0) {
    for (const structure of completedNow) {
      moves.push({
        structure,
        move: moveHouseholdToNewHome(world, sim, structure, day),
      });
    }
    ensureInteriors(world, sim.seed);
    syncConstructionMap(world, sim);
  }

  if (ctx !== undefined) {
    const runtime = ensureRuntime(world);
    for (const entry of halfway) {
      emitTownEvent(
        ctx,
        runtime,
        "construction",
        townTicks(5),
        `${entry.site.name} construction reached halfway.`,
        {
          phase: "halfway",
          id: entry.site.id,
          homeId: entry.site.id,
          name: entry.site.name,
          zh: entry.site.zh,
          structureKind: entry.site.kind,
          tile: siteDoorTile(sim, entry.site),
          laborDone: entry.laborDone,
          laborRequired: entry.site.laborRequired,
          builderIds: [...entry.site.builderIds],
        },
      );
    }
    for (const { structure, move } of moves) {
      emitTownEvent(
        ctx,
        runtime,
        "construction",
        townTicks(5),
        `${structure.name} was completed.`,
        {
          phase: "completed",
          id: structure.id,
          homeId: structure.id,
          name: structure.name,
          zh: structure.zh,
          structureKind: structure.kind,
          tile: siteDoorTile(sim, structure),
          x: structure.x,
          y: structure.y,
          w: structure.w,
          h: structure.h,
          door: { ...structure.door },
          completedDay: structure.completedDay,
        },
      );
      if (move.residentIds.length > 0) {
        emitTownEvent(
          ctx,
          runtime,
          "housing",
          townTicks(5),
          `${move.residentNames[0]}${move.residentNames.length > 1 ? ` and ${move.residentNames.length - 1} others` : ""} moved into ${structure.name}.`,
          {
            phase: "move",
            homeId: structure.id,
            fromHomeId: move.fromHomeId,
            residentIds: [...move.residentIds],
            day,
          },
        );
      }
      const interiorDef = dynamicHomeInteriorDefsForStructure(structure);
      ctx.emitAll(
        "mapDelta",
        buildConstructionCompleteDelta(sim, structure, interiorDef),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Systems
// ---------------------------------------------------------------------------

/** Runs FIRST each tick: ensure component + apply restored structures to map. */
export function createConstructionMapSyncSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    ensureConstruction(ctx.world);
    syncConstructionMap(ctx.world, sim);
  };
}

/** Daily demand evaluation (once/day after services) + per-tick site progress. */
export function createConstructionSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    let construction = ensureConstruction(world);
    const clock = world.getComponent(worldEid, TownClock);
    const day = clock?.day ?? 1;
    const minute = clock?.minuteOfDay ?? 0;
    const def = CONSTRUCTION_DEFS.house;
    if (day > construction.lastDemandDay && minute >= def.demandCheckMinute) {
      evaluateConstructionDemand(world, sim, day, ctx);
      construction = ensureConstruction(world);
    }
    advanceConstruction(world, sim, ctx);
    void construction;
  };
}
