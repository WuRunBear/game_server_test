import { isTownActorAlive } from "./hydrology.js";
/**
 * Building interiors, visitor enter/exit and household housing progression
 * (roadmap 2.2).
 *
 * Static interior schema (rooms, layouts, access, opening hours, capacities,
 * services) lives in `content.ts`; this module owns the compact dynamic state
 * (`TownInteriors` world singleton), derived occupancy/service load, visitor
 * indoor state (`VisitorIndoor`), the daily housing economy pass and the
 * closed-form offline housing pass.
 *
 * Determinism: no wall-clock time or Math.random; daily work is keyed by day,
 * sorted home ids and deterministic hash-based initial condition. All money
 * movements are conserved transfers inside resident wallets / venue accounts /
 * treasury / market accounts.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, SessionInfo, System } from "../../src/game/definition.js";
import {
  ResidentEconomy,
  ResidentInfo,
  ResidentState,
  TownClock,
  TownConstruction,
  TownEconomy,
  TownInteriors,
  TownRuntime,
  TownStats,
  TownWeather,
  VisitorIndoor,
  VisitorInfo,
  VisitorIntent,
  type HomeFurnitureComponentState,
  type InteriorStateComponent,
  type ResidentEconomyComponent,
  type ResidentInfoComponent,
  type ResidentStateComponent,
  type TownInteriorsComponent,
  type TownRuntimeComponent,
  type TownStatsComponent,
} from "./components.js";
import {
  CLINIC_RECOVERY_ENERGY_BONUS,
  CONSTRUCTION_DEFS,
  FURNITURE_DEFS,
  HOME_CLEAN_MIN_DECAY,
  HOME_CLEAN_RESTORE,
  HOME_CLEAN_THRESHOLD,
  HOME_JOY_COMFORT_BONUS,
  HOME_REPAIR_COST,
  HOME_REPAIR_RESTORE,
  HOME_REPAIR_THRESHOLD,
  HOME_REST_ENERGY_COMFORT_BONUS,
  HOME_SLEEP_ENERGY_COMFORT_BONUS,
  HOME_HYGIENE_COMFORT_BONUS,
  HOUSING_FURNITURE_RESERVE,
  HOUSING_UPGRADE_RESERVE,
  HUMAN_HOUSEHOLD_MAX_SIZE,
  INTERIOR_DEFS,
  INTERIOR_DEF_LIST,
  INTERIOR_ENTER_RADIUS,
  INTERIOR_MIN_CONDITION,
  OFFLINE_HOUSING_MAX_DAYS,
  PUBLIC_CLEAN_MIN_DECAY,
  PUBLIC_CLEAN_RESTORE,
  PUBLIC_CLEAN_THRESHOLD,
  PUBLIC_HIGH_COMFORT_JOY,
  PUBLIC_LOW_CLEANLINESS_DISGUST,
  PUBLIC_LOW_CLEANLINESS_THRESHOLD,
  PUBLIC_REPAIR_COST,
  PUBLIC_REPAIR_RESTORE,
  PUBLIC_REPAIR_THRESHOLD,
  TOWN_TICKS_PER_DAY,
  chooseFurnitureKind,
  clockForTick,
  computeHomeComfort,
  computePublicComfort,
  homeIdForHousehold,
  homeTierCapacity,
  homeTierDef,
  isInteriorOpenAt,
  tickForMinute,
  townTicks,
  weatherForTick,
  type FurnitureKind,
  type GoodId,
  type HomeTier,
  type InteriorDef,
  type InteriorServiceKind,
  type TownClockValue,
} from "./content.js";
import {
  TOWN_SPACE,
  findPlace,
  isWalkableTile,
  nearestWalkableTileIndex,
  type TownMap,
  type PlaceDef,
} from "./map.js";
import {
  emitTownEvent,
  ensureRuntime,
  getWorldEntity,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import {
  cloneEconomy,
  computeMoneySupplyTown,
  ensureEconomy,
  marketPrice,
  productionReserve,
  retailPrice,
  sumResidentWallets,
  sumVisitorWallets,
} from "./economy.js";
import { recordResidentMemory } from "./memory.js";
import { onVisitorEnteredBuilding } from "./interaction.js";
import { allHomeIds, allHomeInteriorDefs, completedHomes, interiorDefForWorld } from "./homes.js";
import { clamp, hash32, hashString } from "./random.js";

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function stockCount(
  stock: Partial<Record<GoodId, number>> | undefined,
  good: GoodId,
): number {
  const value = stock?.[good];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function removeStock(stock: Partial<Record<GoodId, number>>, good: GoodId, qty: number): number {
  const have = stockCount(stock, good);
  const take = Math.min(have, Math.max(0, Math.floor(qty)));
  if (take <= 0) return 0;
  const left = have - take;
  if (left > 0) stock[good] = left;
  else delete stock[good];
  return take;
}

// ---------------------------------------------------------------------------
// Initial state / fallback setup
// ---------------------------------------------------------------------------

function initialHomeFurniture(occupancy: number, capacity: number): HomeFurnitureComponentState {
  return {
    beds: clampInt(occupancy, 1, capacity),
    tables: 1,
    decor: 0,
  };
}

/** Build deterministic tier-1 interior state for one home (baseline or constructed). */
export function createHomeInteriorState(
  seed: number,
  homeId: string,
  occupancy: number,
): InteriorStateComponent {
  const h = hashString(homeId);
  const tier = 1;
  const capacity = homeTierCapacity(tier);
  const furniture = initialHomeFurniture(occupancy, capacity);
  const cleanliness = 82 + (hash32(seed, h, 0x1c1e) % 13);
  const condition = 86 + (hash32(seed, h, 0xc0de) % 11);
  const comfort = computeHomeComfort(tier, cleanliness, condition, furniture, occupancy);
  return {
    cleanliness,
    condition,
    comfort,
    tier,
    furniture,
  };
}

/**
 * Build the initial compact dynamic interior state (all 33 buildings). Homes
 * start at tier 1 with founder occupation-based beds/tables and deterministic
 * cleanliness/condition; public/staff buildings start clean and in good repair.
 */
export function createInitialInteriors(
  seed: number,
  residents: readonly Pick<ResidentInfoComponent, "homeId">[],
): TownInteriorsComponent {
  const occupancy = new Map<string, number>();
  for (const info of residents) {
    occupancy.set(info.homeId, (occupancy.get(info.homeId) ?? 0) + 1);
  }
  const buildings: Record<string, InteriorStateComponent> = {};
  for (const def of INTERIOR_DEF_LIST) {
    const h = hashString(def.id);
    if (def.type === "home") {
      const occ = occupancy.get(def.id) ?? 0;
      buildings[def.id] = createHomeInteriorState(seed, def.id, occ);
    } else {
      const cleanliness = 80 + (hash32(seed, h, 0x1c1e) % 15);
      const condition = 85 + (hash32(seed, h, 0xc0de) % 11);
      buildings[def.id] = {
        cleanliness,
        condition,
        comfort: computePublicComfort(cleanliness, condition),
        tier: 0,
      };
    }
  }
  return { lastDailyDay: 1, buildings };
}

function homeOccupancyMap(world: World): Map<string, number> {
  const occupancy = new Map<string, number>();
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    occupancy.set(info.homeId, (occupancy.get(info.homeId) ?? 0) + 1);
  }
  return occupancy;
}

function applyDynamicHomeStates(
  world: World,
  seed: number,
  current: TownInteriorsComponent,
): TownInteriorsComponent {
  const completed = completedHomes(world);
  if (completed.length === 0) return current;
  const occupancy = homeOccupancyMap(world);
  let buildings: Record<string, InteriorStateComponent> | null = null;
  for (const structure of completed) {
    if (current.buildings[structure.id] !== undefined) continue;
    if (buildings === null) buildings = { ...current.buildings };
    buildings[structure.id] = createHomeInteriorState(
      seed,
      structure.id,
      occupancy.get(structure.id) ?? 0,
    );
  }
  if (buildings === null) return current;
  const next: TownInteriorsComponent = { ...current, buildings };
  world.setComponent(getWorldEntity(world), TownInteriors, next);
  return next;
}

/** Ensure interior state exists for completed dynamic homes (safe for legacy snapshots). */
export function ensureDynamicHomeInteriors(world: World, seed: number): TownInteriorsComponent {
  const worldEid = getWorldEntity(world);
  const current = world.getComponent(worldEid, TownInteriors);
  if (current === undefined) return ensureInteriors(world, seed);
  return applyDynamicHomeStates(world, seed, current);
}

/** Ensure `TownInteriors` exists (fresh worlds get it in onCreate; fallback for manual/legacy worlds). */
export function ensureInteriors(world: World, seed: number): TownInteriorsComponent {
  const worldEid = getWorldEntity(world);
  const existing = world.getComponent(worldEid, TownInteriors);
  if (existing !== undefined) return applyDynamicHomeStates(world, seed, existing);
  const residents: Array<Pick<ResidentInfoComponent, "homeId">> = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info !== undefined) residents.push({ homeId: info.homeId });
  }
  const created = createInitialInteriors(seed, residents);
  const clock = world.getComponent(worldEid, TownClock);
  if (clock !== undefined) created.lastDailyDay = clock.day;
  world.setComponent(worldEid, TownInteriors, created);
  return applyDynamicHomeStates(world, seed, created);
}

/** Home capacity for assignment/birth checks (fallback to legacy max when interiors are absent). */
export function homeCapacity(world: World, homeId: string): number {
  const worldEid = getWorldEntity(world);
  const interiors = world.getComponent(worldEid, TownInteriors);
  if (interiors === undefined) return HUMAN_HOUSEHOLD_MAX_SIZE;
  const state = interiors.buildings[homeId];
  if (state === undefined) return homeTierCapacity(1);
  return homeTierCapacity(state.tier);
}

// ---------------------------------------------------------------------------
// Derived occupancy and service load (no duplicated persisted state)
// ---------------------------------------------------------------------------

export function isResidentInsideBuilding(
  state: ResidentStateComponent | undefined,
  buildingId: string,
): boolean {
  return (
    state !== undefined &&
    state.indoor &&
    state.placeId === buildingId &&
    state.activity !== "commuting"
  );
}

export interface InteriorOccupants {
  buildingId: string;
  residentIds: string[];
  visitorEntityIds: EntityId[];
}

/** Derived current occupants of an interior (resident ids sorted + visitor entity ids sorted). */
export function interiorOccupants(world: World, buildingId: string): InteriorOccupants {
  const residentIds: string[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    const state = world.getComponent(eid, ResidentState);
    if (info !== undefined && isResidentInsideBuilding(state, buildingId)) {
      residentIds.push(info.id);
    }
  }
  residentIds.sort();
  const visitorEntityIds: EntityId[] = [];
  for (const eid of world.query(VisitorIndoor)) {
    const indoor = world.getComponent(eid, VisitorIndoor);
    if (indoor !== undefined && indoor.buildingId === buildingId) visitorEntityIds.push(eid);
  }
  visitorEntityIds.sort((a, b) => a - b);
  return { buildingId, residentIds, visitorEntityIds };
}

export interface InteriorServiceUsage {
  buildingId: string;
  residentCount: number;
  visitorCount: number;
  occupants: number;
  /** Used units keyed by service kind (seats/beds/desks/counters); other kinds omitted/0. */
  services: Partial<Record<InteriorServiceKind, number>>;
}

/** Derived service load for UI/AI/tests: seats/beds/desks/counters in use by current occupants. */
export function interiorServiceUsage(world: World, buildingId: string): InteriorServiceUsage {
  const residentRows: Array<{ info: ResidentInfoComponent; state: ResidentStateComponent }> = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    const state = world.getComponent(eid, ResidentState);
    if (info !== undefined && state !== undefined && isResidentInsideBuilding(state, buildingId)) {
      residentRows.push({ info, state });
    }
  }
  let visitorCount = 0;
  for (const eid of world.query(VisitorIndoor)) {
    const indoor = world.getComponent(eid, VisitorIndoor);
    if (indoor !== undefined && indoor.buildingId === buildingId) visitorCount += 1;
  }
  const services: Partial<Record<InteriorServiceKind, number>> = {};
  if (buildingId === "tavern" || buildingId === "library") {
    let seats = 0;
    for (const row of residentRows) {
      const activity = row.state.activity;
      if (buildingId === "tavern") {
        if (activity === "eating" || activity === "drinking" || activity === "socializing" || activity === "leisure" || activity === "sheltering" || activity === "resting") {
          seats += 1;
        }
      } else if (activity === "studying" || activity === "leisure" || activity === "socializing" || activity === "sheltering" || activity === "resting") {
        seats += 1;
      }
    }
    services.seats = seats;
    if (buildingId === "tavern") services.counters = 0;
  } else if (buildingId === "clinic") {
    let beds = 0;
    let seats = 0;
    for (const row of residentRows) {
      if (row.info.role === "doctor") continue;
      seats += 1;
      const activity = row.state.activity;
      if (activity === "sleeping" || activity === "resting" || activity === "eating") beds += 1;
    }
    services.beds = beds;
    services.seats = seats;
  } else if (buildingId === "school") {
    let desks = 0;
    for (const row of residentRows) {
      if (row.state.activity === "studying" || row.info.role === "student" || row.info.role === "child") {
        desks += 1;
      }
    }
    services.desks = desks;
  } else if (buildingId === "shop" || buildingId === "market" || buildingId === "bakery" || buildingId === "tailor") {
    let counters = 0;
    for (const row of residentRows) {
      const activity = row.state.activity;
      if (activity === "shopping" || activity === "eating" || activity === "drinking") counters += 1;
    }
    services.counters = counters;
  }
  return {
    buildingId,
    residentCount: residentRows.length,
    visitorCount,
    occupants: residentRows.length + visitorCount,
    services,
  };
}

/** True when the interior's service `kind` has room for `extra` more users (missing service = unlimited). */
export function hasInteriorServiceCapacity(
  world: World,
  buildingId: string,
  kind: InteriorServiceKind,
  extra: number = 1,
): boolean {
  const def = interiorDefForWorld(world, buildingId);
  if (def === undefined) return true;
  const service = def.services.find((s) => s.kind === kind);
  if (service === undefined) return true;
  const usage = interiorServiceUsage(world, buildingId);
  const used = usage.services[kind] ?? 0;
  return used + extra <= service.capacity;
}

/** Service capacity from the static schema (0 when the interior has no such service). */
export function interiorServiceCapacity(buildingId: string, kind: InteriorServiceKind): number {
  const def = INTERIOR_DEFS[buildingId];
  if (def === undefined) return 0;
  return def.services.find((s) => s.kind === kind)?.capacity ?? 0;
}

// ---------------------------------------------------------------------------
// Visitor enter/exit commands
// ---------------------------------------------------------------------------

export type InteriorCommandAction = "enter" | "exit";

export type InteriorCommandFailureReason =
  | "invalid_payload"
  | "no_session_entity"
  | "not_visitor"
  | "dead"
  | "unknown_building"
  | "already_inside"
  | "not_inside"
  | "too_far"
  | "private"
  | "staff_only"
  | "closed"
  | "full";

export interface InteriorNoticePayload {
  action: InteriorCommandAction;
  ok: boolean;
  buildingId: string | null;
  interiorId?: string;
  type?: string;
  name?: string;
  reason?: InteriorCommandFailureReason;
  tick: number;
  occupants?: number;
  capacity?: number;
  /** Aggregate resident indoor count for HUD/debug (no private data). */
  residentOccupants?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function emitInteriorNotice(
  ctx: GameContext,
  session: SessionInfo,
  payload: InteriorNoticePayload,
): void {
  ctx.emitTo(session.sessionId, "interior", payload);
}

function failInterior(
  ctx: GameContext,
  session: SessionInfo,
  action: InteriorCommandAction,
  buildingId: string | null,
  reason: InteriorCommandFailureReason,
): void {
  emitInteriorNotice(ctx, session, {
    action,
    ok: false,
    buildingId,
    reason,
    tick: ctx.tick,
  });
}

function clockOf(_world: World, tick: number): TownClockValue {
  // Derive from the logical tick (same pure mapping as clockSystem) so commands
  // running before clockSystem in a tick see exact opening-hour boundaries.
  return clockForTick(tick);
}

function doorCenter(place: PlaceDef): { x: number; y: number } {
  return { x: place.door.x + 0.5, y: place.door.y + 0.5 };
}

/** `enter { buildingId }` handler: server-validated proximity/access/hours/capacity. */
export function townEnterInteriorCommand(sim: TownSim) {
  return (ctx: GameContext, session: SessionInfo, payload: unknown): void => {
    const { world } = ctx;
    if (!isPlainObject(payload) || typeof payload.buildingId !== "string") {
      failInterior(ctx, session, "enter", null, "invalid_payload");
      return;
    }
    const buildingId = payload.buildingId.trim();
    if (buildingId.length === 0 || buildingId.length > 64) {
      failInterior(ctx, session, "enter", null, "invalid_payload");
      return;
    }
    const eid = session.entityId;
    if (eid === null || !world.hasEntity(eid)) {
      failInterior(ctx, session, "enter", buildingId, "no_session_entity");
      return;
    }
    if (!world.hasComponent(eid, VisitorInfo)) {
      failInterior(ctx, session, "enter", buildingId, "not_visitor");
      return;
    }
    if (!isTownActorAlive(world, eid)) {
      failInterior(ctx, session, "enter", buildingId, "dead");
      return;
    }
    if (world.hasComponent(eid, VisitorIndoor)) {
      failInterior(ctx, session, "enter", buildingId, "already_inside");
      return;
    }
    const def = interiorDefForWorld(world, buildingId);
    const place = findPlace(sim.map, buildingId);
    if (def === undefined || place === undefined || place.kind !== "building") {
      failInterior(ctx, session, "enter", buildingId, "unknown_building");
      return;
    }
    const transform = world.getTransform(eid);
    const door = doorCenter(place);
    if (transform === undefined) {
      failInterior(ctx, session, "enter", buildingId, "no_session_entity");
      return;
    }
    const distance = Math.hypot(transform.x - door.x, transform.y - door.y);
    if (distance > INTERIOR_ENTER_RADIUS + 1e-9) {
      failInterior(ctx, session, "enter", buildingId, "too_far");
      return;
    }
    if (def.access === "private") {
      failInterior(ctx, session, "enter", buildingId, "private");
      return;
    }
    if (def.access === "staff") {
      failInterior(ctx, session, "enter", buildingId, "staff_only");
      return;
    }
    const clock = clockOf(world, ctx.tick);
    if (!isInteriorOpenAt(def, clock.minuteOfDay, clock.weekday)) {
      failInterior(ctx, session, "enter", buildingId, "closed");
      return;
    }
    const occupants = interiorOccupants(world, buildingId);
    const totalOccupants = occupants.residentIds.length + occupants.visitorEntityIds.length;
    const capacity = def.type === "home" ? homeTierCapacity(1) : def.capacity;
    if (totalOccupants >= capacity) {
      failInterior(ctx, session, "enter", buildingId, "full");
      return;
    }
    // Enter: stop moving, stand at the door, mark indoors (persisted + replicated).
    world.setComponent(eid, VisitorIntent, { dx: 0, dy: 0 });
    world.updateTransform(eid, { x: door.x, y: door.y, space: TOWN_SPACE });
    world.setComponent(eid, VisitorIndoor, { buildingId, enteredTick: ctx.tick });
    const worldEid = getWorldEntity(world);
    const stats = world.getComponent(worldEid, TownStats);
    if (stats !== undefined) {
      updateTownStats(world, { interiorVisits: stats.interiorVisits + 1 });
    }
    emitInteriorNotice(ctx, session, {
      action: "enter",
      ok: true,
      buildingId,
      interiorId: def.id,
      type: def.type,
      name: def.name,
      tick: ctx.tick,
      occupants: totalOccupants + 1,
      capacity,
      residentOccupants: occupants.residentIds.length,
    });
    onVisitorEnteredBuilding(ctx, session, eid, buildingId);
  };
}

/** `exit` handler: returns the visitor to the stored interior's door tile (walkable). */
export function townExitInteriorCommand(sim: TownSim) {
  return (ctx: GameContext, session: SessionInfo, _payload: unknown): void => {
    const { world } = ctx;
    const eid = session.entityId;
    if (eid === null || !world.hasEntity(eid)) {
      failInterior(ctx, session, "exit", null, "no_session_entity");
      return;
    }
    if (!world.hasComponent(eid, VisitorInfo)) {
      failInterior(ctx, session, "exit", null, "not_visitor");
      return;
    }
    const indoor = world.getComponent(eid, VisitorIndoor);
    if (indoor === undefined) {
      failInterior(ctx, session, "exit", null, "not_inside");
      return;
    }
    const buildingId = indoor.buildingId;
    const place = findPlace(sim.map, buildingId);
    let dest = place !== undefined
      ? doorCenter(place)
      : { x: sim.map.spawn.x + 0.5, y: sim.map.spawn.y + 0.5 };
    if (!isWalkableAt(sim.map, dest.x, dest.y)) {
      const tile = nearestWalkableTileIndex(sim.map, Math.floor(dest.x), Math.floor(dest.y), 8);
      if (tile >= 0) {
        dest = {
          x: (tile % sim.map.width) + 0.5,
          y: Math.floor(tile / sim.map.width) + 0.5,
        };
      }
    }
    world.updateTransform(eid, { x: dest.x, y: dest.y, space: TOWN_SPACE });
    world.setComponent(eid, VisitorIntent, { dx: 0, dy: 0 });
    world.removeComponent(eid, VisitorIndoor);
    emitInteriorNotice(ctx, session, {
      action: "exit",
      ok: true,
      buildingId,
      interiorId: buildingId,
      tick: ctx.tick,
    });
  };
}

function isWalkableAt(map: TownMap, x: number, y: number): boolean {
  return isWalkableTile(map, Math.floor(x), Math.floor(y));
}

/** True when the visitor can currently enter `buildingId` (used by tests/AI/HUD). */
export function canVisitorEnterInterior(
  world: World,
  map: TownMap,
  buildingId: string,
  transform: { x: number; y: number } | undefined,
  tick: number,
): { ok: true } | { ok: false; reason: InteriorCommandFailureReason } {
  const def = interiorDefForWorld(world, buildingId);
  const place = findPlace(map, buildingId);
  if (def === undefined || place === undefined || place.kind !== "building") {
    return { ok: false, reason: "unknown_building" };
  }
  if (transform === undefined) return { ok: false, reason: "no_session_entity" };
  const door = doorCenter(place);
  if (Math.hypot(transform.x - door.x, transform.y - door.y) > INTERIOR_ENTER_RADIUS + 1e-9) {
    return { ok: false, reason: "too_far" };
  }
  if (def.access === "private") return { ok: false, reason: "private" };
  if (def.access === "staff") return { ok: false, reason: "staff_only" };
  const clock = clockOf(world, tick);
  if (!isInteriorOpenAt(def, clock.minuteOfDay, clock.weekday)) {
    return { ok: false, reason: "closed" };
  }
  const occupants = interiorOccupants(world, buildingId);
  if (occupants.residentIds.length + occupants.visitorEntityIds.length >= def.capacity) {
    return { ok: false, reason: "full" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Daily housing/interior pass (online)
// ---------------------------------------------------------------------------

export interface HousingDaySummary {
  day: number;
  cleanings: number;
  repairs: number;
  publicCleanings: number;
  publicRepairs: number;
  upgrades: number;
  furnitureBought: number;
  furnitureSpent: number;
  upgradeSpent: number;
}

function cloneInteriorState(state: InteriorStateComponent): InteriorStateComponent {
  return {
    cleanliness: state.cleanliness,
    condition: state.condition,
    comfort: state.comfort,
    tier: state.tier,
    ...(state.furniture !== undefined ? { furniture: { ...state.furniture } } : {}),
    ...(state.lastUpgradeDay !== undefined ? { lastUpgradeDay: state.lastUpgradeDay } : {}),
    ...(state.lastCleanDay !== undefined ? { lastCleanDay: state.lastCleanDay } : {}),
    ...(state.lastRepairDay !== undefined ? { lastRepairDay: state.lastRepairDay } : {}),
  };
}

interface ResidentHousingRow {
  eid: EntityId;
  info: ResidentInfoComponent;
  econ: ResidentEconomyComponent;
  econDirty: boolean;
}

function residentHousingRows(world: World): ResidentHousingRow[] {
  const rows: ResidentHousingRow[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    const raw = world.getComponent(eid, ResidentEconomy);
    const econ: ResidentEconomyComponent =
      raw !== undefined
        ? { ...raw }
        : { wallet: 0, workTicksToday: 0, totalEarned: 0, totalSpent: 0 };
    rows.push({ eid, info, econ, econDirty: false });
  }
  rows.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  return rows;
}

function payerForHome(
  rows: readonly ResidentHousingRow[],
  homeId: string,
): ResidentHousingRow | undefined {
  const members = rows.filter((row) => row.info.homeId === homeId);
  members.sort(
    (a, b) =>
      b.econ.wallet - a.econ.wallet ||
      (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0),
  );
  return members[0];
}

function creditWorkplaceOrTreasury(
  economy: ReturnType<typeof cloneEconomy>,
  workplaceId: string,
  amount: number,
): void {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const wp = economy.workplaces[workplaceId];
  if (wp !== undefined) wp.cash += amount;
  else economy.treasury += amount;
}

/**
 * Daily housing/interior pass (runs once per simulated day after the economy
 * settlement): decay cleanliness/condition, household cleaning/repairs, home
 * upgrades (coins + market timber, conserved transfers), furniture purchases
 * (furniture/cloth venue stock + coin transfer), public staff maintenance and
 * comfort recomputation. Emits bounded `housing` events for upgrades only.
 */
function constructionTimberHoldback(
  world: World,
  interiorDefs: ReadonlyArray<{ id: string; type: string }>,
  buildings: Readonly<Record<string, InteriorStateComponent>>,
  byHome: ReadonlyMap<string, readonly unknown[]>,
): number {
  const def = CONSTRUCTION_DEFS.house;
  const homeDefs = interiorDefs.filter((entry) => entry.type === "home");
  let residents = 0;
  let capacity = 0;
  let overcrowded = false;
  for (const homeDef of homeDefs) {
    const occ = (byHome.get(homeDef.id) ?? []).length;
    residents += occ;
    const tier = Math.max(1, Math.round(buildings[homeDef.id]?.tier ?? 1));
    const cap = homeTierCapacity(tier);
    capacity += cap;
    if (occ > cap) overcrowded = true;
  }
  const density = residents > homeDefs.length * def.demand.densityResidentsPerHome;
  const headroom = capacity - residents;
  const construction = world.getComponent(getWorldEntity(world), TownConstruction);
  const activeSite = (construction?.sites.length ?? 0) > 0;
  const needTimber =
    activeSite ||
    (def.demand.overcrowdedTriggers && overcrowded) ||
    density ||
    headroom <= def.demand.headroomThreshold;
  return needTimber ? def.timberCost : 0;
}

export function runDailyInteriorsPass(
  world: World,
  sim: TownSim,
  day: number,
  ctx?: GameContext,
  runtime?: TownRuntimeComponent,
): HousingDaySummary {
  const worldEid = getWorldEntity(world);
  const current = ensureInteriors(world, sim.seed);
  const buildings: Record<string, InteriorStateComponent> = {};
  for (const id of Object.keys(current.buildings)) {
    buildings[id] = cloneInteriorState(current.buildings[id]!);
  }
  const interiorDefs = allHomeInteriorDefs(world);
  // Ensure every interior (baseline + completed dynamic homes) exists.
  for (const def of interiorDefs) {
    if (buildings[def.id] === undefined) {
      buildings[def.id] =
        def.type === "home"
          ? createHomeInteriorState(sim.seed, def.id, 0)
          : createInitialInteriors(sim.seed, []).buildings[def.id]!;
    }
  }
  const rows = residentHousingRows(world);
  const byHome = new Map<string, ResidentHousingRow[]>();
  for (const row of rows) {
    const list = byHome.get(row.info.homeId) ?? [];
    list.push(row);
    byHome.set(row.info.homeId, list);
  }
  const economy = cloneEconomy(ensureEconomy(world, sim));
  const timberHoldback = constructionTimberHoldback(
    world,
    interiorDefs,
    buildings,
    byHome,
  );
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const stormDay = weather === "storm";
  const upgradeEvents: Array<{
    homeId: string;
    tier: number;
    residentId: string;
    residentName: string;
    cost: number;
    materials: { timber: number };
  }> = [];
  const summary: HousingDaySummary = {
    day,
    cleanings: 0,
    repairs: 0,
    publicCleanings: 0,
    publicRepairs: 0,
    upgrades: 0,
    furnitureBought: 0,
    furnitureSpent: 0,
    upgradeSpent: 0,
  };

  for (const def of interiorDefs) {
    const state = buildings[def.id]!;
    if (def.type === "home") {
      const members = byHome.get(def.id) ?? [];
      const occupancy = members.length;
      const tier = Number.isFinite(state.tier) ? state.tier : 1;
      const tierDef = homeTierDef(tier);
      const furniture = state.furniture ?? { beds: 0, tables: 0, decor: 0 };
      const cleanDecay =
        Math.max(HOME_CLEAN_MIN_DECAY, 2 - (Math.max(1, tier) - 1)) + (occupancy >= 4 ? 1 : 0);
      state.cleanliness = clampInt(state.cleanliness - cleanDecay, 0, 100);
      state.condition = clampInt(
        state.condition - (1 + (stormDay ? 1 : 0)),
        INTERIOR_MIN_CONDITION,
        100,
      );
      if (occupancy > 0 && state.cleanliness < HOME_CLEAN_THRESHOLD) {
        state.cleanliness = clampInt(
          state.cleanliness + HOME_CLEAN_RESTORE + (Math.max(1, tier) - 1) * 2,
          0,
          100,
        );
        state.lastCleanDay = day;
        summary.cleanings += 1;
      }
      if (occupancy > 0 && state.condition < HOME_REPAIR_THRESHOLD) {
        const payer = payerForHome(rows, def.id);
        if (payer !== undefined && payer.econ.wallet >= HOME_REPAIR_COST + 2) {
          payer.econ.wallet -= HOME_REPAIR_COST;
          payer.econ.totalSpent += HOME_REPAIR_COST;
          payer.econDirty = true;
          creditWorkplaceOrTreasury(economy, "carpentry", HOME_REPAIR_COST);
          state.condition = clampInt(state.condition + HOME_REPAIR_RESTORE, 0, 100);
          state.lastRepairDay = day;
          summary.repairs += 1;
        }
      }
      // Upgrade when the home is nearly full (capacity - 1) and the household
      // can pay the coin cost + market timber material cost.
      if (tier >= 1 && tier < 3 && occupancy >= tierDef.capacity - 1) {
        const nextTier = homeTierDef(tier + 1);
        const timber = nextTier.upgradeTimber;
        const timberPrice = marketPrice(economy, "timber");
        const materialCoins = timber * timberPrice;
        const totalCoins = nextTier.upgradeCoins + materialCoins;
        const marketTimber = stockCount(economy.market.stock, "timber");
        // Hold back one new-house kit of timber so upgrades/furniture do not
        // starve NPC construction demand; normal housing growth still upgrades
        // whenever market stock exceeds the production + construction reserve.
        const timberReserve = productionReserve(economy, "timber") + timberHoldback;
        const payer = payerForHome(rows, def.id);
        if (
          payer !== undefined &&
          marketTimber - timber >= timberReserve &&
          payer.econ.wallet >= totalCoins + HOUSING_UPGRADE_RESERVE
        ) {
          removeStock(economy.market.stock, "timber", timber);
          payer.econ.wallet -= totalCoins;
          payer.econ.totalSpent += totalCoins;
          payer.econDirty = true;
          const labor = Math.round(nextTier.upgradeCoins * 0.7);
          const permit = nextTier.upgradeCoins - labor;
          economy.treasury += permit;
          creditWorkplaceOrTreasury(economy, "carpentry", labor);
          economy.market.cash += materialCoins;
          state.tier = nextTier.tier;
          state.lastUpgradeDay = day;
          summary.upgrades += 1;
          summary.upgradeSpent += totalCoins;
          recordResidentMemory(world, payer.eid, {
            tick: world.tick,
            kind: "milestone",
            importance: 36,
            valence: 26,
            placeId: def.id,
            summary: `Upgraded home to ${nextTier.label}`,
          });
          upgradeEvents.push({
            homeId: def.id,
            tier: nextTier.tier,
            residentId: payer.info.id,
            residentName: payer.info.name,
            cost: totalCoins,
            materials: { timber },
          });
        }
      }
      // Buy one useful furniture/decor item per home per day if affordable and
      // the corresponding venue holds the consumed good in stock.
      const capacity = homeTierCapacity(state.tier);
      const kind = chooseFurnitureKind(furniture, state.tier, capacity, occupancy);
      if (kind !== null) {
        const fdef = FURNITURE_DEFS[kind];
        let venueId: string | null = null;
        let price = 0;
        for (const candidate of fdef.venues) {
          if (candidate === "market") {
            const have = stockCount(economy.market.stock, fdef.good);
            const reserve = productionReserve(economy, fdef.good);
            if (have - 1 < reserve) continue;
            venueId = "market";
            price = retailPrice(economy, "market", fdef.good);
            break;
          }
          const wp = economy.workplaces[candidate];
          if (wp !== undefined && stockCount(wp.stock, fdef.good) > 0) {
            venueId = candidate;
            price = retailPrice(economy, candidate, fdef.good);
            break;
          }
        }
        const payer = payerForHome(rows, def.id);
        if (
          venueId !== null &&
          payer !== undefined &&
          price > 0 &&
          payer.econ.wallet >= price + HOUSING_FURNITURE_RESERVE
        ) {
          if (venueId === "market") {
            removeStock(economy.market.stock, fdef.good, 1);
            economy.market.cash += price;
          } else {
            removeStock(economy.workplaces[venueId]!.stock, fdef.good, 1);
            economy.workplaces[venueId]!.cash += price;
          }
          payer.econ.wallet -= price;
          payer.econ.totalSpent += price;
          payer.econDirty = true;
          if (kind === "bed") furniture.beds += 1;
          else if (kind === "table") furniture.tables += 1;
          else furniture.decor += 1;
          state.furniture = furniture;
          summary.furnitureBought += 1;
          summary.furnitureSpent += price;
        }
      }
      state.comfort = computeHomeComfort(
        Math.max(1, state.tier),
        state.cleanliness,
        state.condition,
        state.furniture ?? furniture,
        occupancy,
      );
    } else {
      state.cleanliness = clampInt(
        state.cleanliness - (PUBLIC_CLEAN_MIN_DECAY + (stormDay ? 1 : 0)),
        0,
        100,
      );
      state.condition = clampInt(
        state.condition - 1,
        INTERIOR_MIN_CONDITION,
        100,
      );
      const staffed = rows.some((row) => row.info.workplaceId === def.id);
      if (staffed && state.cleanliness < PUBLIC_CLEAN_THRESHOLD) {
        state.cleanliness = clampInt(state.cleanliness + PUBLIC_CLEAN_RESTORE, 0, 100);
        summary.publicCleanings += 1;
      }
      if (
        staffed &&
        state.condition < PUBLIC_REPAIR_THRESHOLD &&
        economy.treasury >= PUBLIC_REPAIR_COST
      ) {
        economy.treasury -= PUBLIC_REPAIR_COST;
        creditWorkplaceOrTreasury(economy, "carpentry", PUBLIC_REPAIR_COST);
        state.condition = clampInt(state.condition + PUBLIC_REPAIR_RESTORE, 0, 100);
        summary.publicRepairs += 1;
      }
      state.comfort = computePublicComfort(state.cleanliness, state.condition);
    }
  }

  // Commit resident wallets, economy and interiors once (bounded writes).
  for (const row of rows) {
    if (row.econDirty) world.setComponent(row.eid, ResidentEconomy, row.econ);
  }
  world.setComponent(worldEid, TownEconomy, economy);
  world.setComponent(worldEid, TownInteriors, {
    lastDailyDay: day,
    buildings,
  });
  const stats = world.getComponent(worldEid, TownStats);
  const wallets = sumResidentWallets(world);
  const patch: Partial<TownStatsComponent> = {
    moneySupply: computeMoneySupplyTown(economy, wallets, sumVisitorWallets(world)),
  };
  if (stats !== undefined) {
    if (summary.cleanings > 0) patch.homeCleanings = stats.homeCleanings + summary.cleanings;
    if (summary.repairs > 0) patch.homeRepairs = stats.homeRepairs + summary.repairs;
    if (summary.upgrades > 0) patch.homeUpgrades = stats.homeUpgrades + summary.upgrades;
    if (summary.furnitureBought > 0) {
      patch.furnitureBought = stats.furnitureBought + summary.furnitureBought;
      patch.purchases = stats.purchases + summary.furnitureBought;
      patch.retailSpent = stats.retailSpent + summary.furnitureSpent;
    }
  }
  updateTownStats(world, patch);
  if (ctx !== undefined && upgradeEvents.length > 0) {
    const dayRuntime = runtime ?? ensureRuntime(world);
    const count = upgradeEvents.length;
    const text =
      count === 1
        ? `${upgradeEvents[0]!.residentName} upgraded a home to tier ${upgradeEvents[0]!.tier}.`
        : `${count} households upgraded their homes (day ${day}).`;
    const extra = { day, count, upgrades: upgradeEvents };
    const emitted = emitTownEvent(ctx, dayRuntime, "housing", townTicks(300), text, extra);
    if (!emitted) {
      // Day-boundary settlement may have used all 4 event slots; defer one
      // compact summary to the next tick (flushed by createInteriorsSystem).
      dayRuntime.pendingHousingEvent = { text, extra, queuedTick: ctx.tick };
    }
  }
  return summary;
}

export function createInteriorsSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    let interiors = world.getComponent(worldEid, TownInteriors);
    if (interiors === undefined) interiors = ensureInteriors(world, sim.seed);
    const runtime = world.getComponent(worldEid, TownRuntime) ?? ensureRuntime(world);
    if (clock.day > interiors.lastDailyDay) {
      runDailyInteriorsPass(world, sim, clock.day, ctx, runtime);
    }
    const pending = runtime.pendingHousingEvent;
    if (pending !== undefined) {
      // 8-tick flush delay is an operational next-few-ticks retry, not game time.
      if (ctx.tick - pending.queuedTick > 8) {
        delete runtime.pendingHousingEvent;
      } else {
        const emitted = emitTownEvent(ctx, runtime, "housing", townTicks(300), pending.text, pending.extra);
        if (emitted) delete runtime.pendingHousingEvent;
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Offline housing evolution (closed form, capped, no events, no TownStats)
// ---------------------------------------------------------------------------

export interface OfflineInteriorsSummary {
  daysApplied: number;
  cleanings: number;
  publicCleanings: number;
  upgrades: number;
}

/**
 * Bounded offline housing evolution: for at most OFFLINE_HOUSING_MAX_DAYS
 * elapsed whole days, deterministic cleanliness/condition decay, household
 * cleaning and public staff maintenance run without events or TownStats
 * changes. At most one overcrowded-home upgrade per offline advance is funded
 * from the treasury (permit + carpentry labor) and market timber (material
 * cost credited to market) — all conserved transfers, never touching resident
 * wallets, so offline wallet invariants stay intact.
 */
export function advanceTownInteriorsOffline(
  world: World,
  seed: number,
  fromTick: number,
  toTick: number,
): OfflineInteriorsSummary {
  const worldEid = getWorldEntity(world);
  const current = ensureInteriors(world, seed);
  const buildings: Record<string, InteriorStateComponent> = {};
  for (const id of Object.keys(current.buildings)) {
    buildings[id] = cloneInteriorState(current.buildings[id]!);
  }
  const interiorDefs = allHomeInteriorDefs(world);
  for (const def of interiorDefs) {
    if (buildings[def.id] === undefined) {
      buildings[def.id] =
        def.type === "home"
          ? createHomeInteriorState(seed, def.id, 0)
          : createInitialInteriors(seed, []).buildings[def.id]!;
    }
  }
  const elapsedDays = Math.max(0, Math.floor((toTick - fromTick) / TOWN_TICKS_PER_DAY));
  const daysApplied = Math.min(elapsedDays, OFFLINE_HOUSING_MAX_DAYS);
  const result: OfflineInteriorsSummary = {
    daysApplied,
    cleanings: 0,
    publicCleanings: 0,
    upgrades: 0,
  };
  if (daysApplied <= 0) return result;

  const rows = residentHousingRows(world);
  const byHome = new Map<string, ResidentHousingRow[]>();
  for (const row of rows) {
    const list = byHome.get(row.info.homeId) ?? [];
    list.push(row);
    byHome.set(row.info.homeId, list);
  }
  const fromDay = Math.floor(fromTick / TOWN_TICKS_PER_DAY) + 1;
  for (let i = 0; i < daysApplied; i += 1) {
    const day = fromDay + i;
    const weather = weatherForTick(tickForMinute(Math.max(1, day), 12 * 60), seed);
    const stormDay = weather === "storm";
    for (const def of interiorDefs) {
      const state = buildings[def.id]!;
      if (def.type === "home") {
        const occupancy = (byHome.get(def.id) ?? []).length;
        state.cleanliness = clampInt(state.cleanliness - (1 + (stormDay ? 1 : 0)), 0, 100);
        state.condition = clampInt(
          state.condition - 1,
          INTERIOR_MIN_CONDITION,
          100,
        );
        if (occupancy > 0 && state.cleanliness < 75) {
          state.cleanliness = clampInt(state.cleanliness + 12, 0, 100);
          state.lastCleanDay = day;
          result.cleanings += 1;
        }
        state.comfort = computeHomeComfort(
          Math.max(1, state.tier),
          state.cleanliness,
          state.condition,
          state.furniture ?? { beds: 0, tables: 0, decor: 0 },
          occupancy,
        );
      } else {
        state.cleanliness = clampInt(state.cleanliness - 1, 0, 100);
        state.condition = clampInt(state.condition - 1, INTERIOR_MIN_CONDITION, 100);
        const staffed = rows.some((row) => row.info.workplaceId === def.id);
        if (staffed && state.cleanliness < PUBLIC_CLEAN_THRESHOLD) {
          state.cleanliness = clampInt(state.cleanliness + 8, 0, 100);
          result.publicCleanings += 1;
        }
        state.comfort = computePublicComfort(state.cleanliness, state.condition);
      }
    }
  }

  // Upgrade progression: at most one overcrowded home per offline advance,
  // treasury-funded (conserved transfers; resident wallets untouched).
  let economyDirty = false;
  const economyRaw = world.getComponent(worldEid, TownEconomy);
  if (economyRaw === undefined) {
    world.setComponent(worldEid, TownInteriors, {
      lastDailyDay: Math.max(current.lastDailyDay, Math.floor(toTick / TOWN_TICKS_PER_DAY) + 1),
      buildings,
    });
    return result;
  }
  const economy = cloneEconomy(economyRaw);
  const timberHoldback = constructionTimberHoldback(
    world,
    interiorDefs,
    buildings,
    byHome,
  );
  for (const def of interiorDefs) {
    if (def.type !== "home") continue;
    const state = buildings[def.id]!;
    const occupancy = (byHome.get(def.id) ?? []).length;
    const tier = Math.max(1, state.tier);
    if (tier >= 3 || occupancy <= homeTierCapacity(tier)) continue;
    const nextTier = homeTierDef(tier + 1);
    const timber = nextTier.upgradeTimber;
    const materialCoins = timber * marketPrice(economy, "timber");
    const totalCoins = nextTier.upgradeCoins + materialCoins;
    if (economy.treasury < totalCoins) continue;
    if (
      stockCount(economy.market.stock, "timber") - timber <
      productionReserve(economy, "timber") + timberHoldback
    ) {
      continue;
    }
    economy.treasury -= totalCoins;
    creditWorkplaceOrTreasury(economy, "carpentry", nextTier.upgradeCoins);
    economy.market.cash += materialCoins;
    removeStock(economy.market.stock, "timber", timber);
    state.tier = nextTier.tier;
    state.lastUpgradeDay = Math.floor(toTick / TOWN_TICKS_PER_DAY) + 1;
    state.comfort = computeHomeComfort(
      nextTier.tier,
      state.cleanliness,
      state.condition,
      state.furniture ?? { beds: 0, tables: 0, decor: 0 },
      occupancy,
    );
    result.upgrades += 1;
    economyDirty = true;
    break;
  }
  world.setComponent(worldEid, TownInteriors, {
    lastDailyDay: Math.max(current.lastDailyDay, Math.floor(toTick / TOWN_TICKS_PER_DAY) + 1),
    buildings,
  });
  if (economyDirty) world.setComponent(worldEid, TownEconomy, economy);
  return result;
}

// ---------------------------------------------------------------------------
// Summary (lab/AI/UI helpers)
// ---------------------------------------------------------------------------

export interface TownInteriorServiceLoadSummary {
  tavernSeats: number;
  tavernSeatCapacity: number;
  clinicBeds: number;
  clinicBedCapacity: number;
  schoolDesks: number;
  schoolDeskCapacity: number;
  shopCounters: number;
  shopCounterCapacity: number;
}

export interface TownInteriorSummary {
  buildings: number;
  homes: number;
  publicBuildings: number;
  residentsIndoor: number;
  visitorsIndoor: number;
  residentsAtHome: number;
  residentsInPublic: number;
  visitorsAtHome: number;
  visitorsInPublic: number;
  occupiedHomes: number;
  overcrowdedHomes: number;
  avgTier: number;
  tiers: Record<string, number>;
  avgHomeComfort: number;
  avgHomeCleanliness: number;
  avgHomeCondition: number;
  avgPublicComfort: number;
  avgPublicCleanliness: number;
  avgPublicCondition: number;
  furniture: { beds: number; tables: number; decor: number };
  serviceUsage: TownInteriorServiceLoadSummary;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Aggregate interior/housing metrics used by the lab, AI and UI tests (null if component missing). */
export function summarizeTownInteriors(world: World): TownInteriorSummary | null {
  const worldEid = getWorldEntity(world);
  const interiors = world.getComponent(worldEid, TownInteriors);
  if (interiors === undefined) return null;
  const occupancy = new Map<string, number>();
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info !== undefined) {
      occupancy.set(info.homeId, (occupancy.get(info.homeId) ?? 0) + 1);
    }
  }
  let homes = 0;
  let publicBuildings = 0;
  let avgTierSum = 0;
  const tiers: Record<string, number> = { "1": 0, "2": 0, "3": 0 };
  let homeComfortSum = 0;
  let homeCleanSum = 0;
  let homeCondSum = 0;
  let pubComfortSum = 0;
  let pubCleanSum = 0;
  let pubCondSum = 0;
  let occupiedHomes = 0;
  let overcrowdedHomes = 0;
  const furniture = { beds: 0, tables: 0, decor: 0 };
  for (const def of allHomeInteriorDefs(world)) {
    const state = interiors.buildings[def.id];
    if (state === undefined) continue;
    if (def.type === "home") {
      homes += 1;
      const occ = occupancy.get(def.id) ?? 0;
      const tier = clampInt(state.tier, 1, 3);
      avgTierSum += tier;
      tiers[String(tier)] = (tiers[String(tier)] ?? 0) + 1;
      homeComfortSum += state.comfort;
      homeCleanSum += state.cleanliness;
      homeCondSum += state.condition;
      if (occ > 0) occupiedHomes += 1;
      if (occ > homeTierCapacity(tier)) overcrowdedHomes += 1;
      if (state.furniture !== undefined) {
        furniture.beds += state.furniture.beds;
        furniture.tables += state.furniture.tables;
        furniture.decor += state.furniture.decor;
      }
    } else {
      publicBuildings += 1;
      pubComfortSum += state.comfort;
      pubCleanSum += state.cleanliness;
      pubCondSum += state.condition;
    }
  }
  let residentsIndoor = 0;
  let residentsAtHome = 0;
  let residentsInPublic = 0;
  for (const eid of world.query(ResidentInfo)) {
    const state = world.getComponent(eid, ResidentState);
    if (state === undefined || !state.indoor || state.placeId === null) continue;
    const def = interiorDefForWorld(world, state.placeId);
    if (def === undefined) continue;
    residentsIndoor += 1;
    if (def.access === "private") residentsAtHome += 1;
    else residentsInPublic += 1;
  }
  let visitorsIndoor = 0;
  let visitorsAtHome = 0;
  let visitorsInPublic = 0;
  for (const eid of world.query(VisitorIndoor)) {
    const indoor = world.getComponent(eid, VisitorIndoor);
    if (indoor === undefined) continue;
    const def = interiorDefForWorld(world, indoor.buildingId);
    if (def === undefined) continue;
    visitorsIndoor += 1;
    if (def.access === "private") visitorsAtHome += 1;
    else visitorsInPublic += 1;
  }
  const tavernUsage = interiorServiceUsage(world, "tavern");
  const clinicUsage = interiorServiceUsage(world, "clinic");
  const schoolUsage = interiorServiceUsage(world, "school");
  const shopUsage = interiorServiceUsage(world, "shop");
  return {
    buildings: homes + publicBuildings,
    homes,
    publicBuildings,
    residentsIndoor,
    visitorsIndoor,
    residentsAtHome,
    residentsInPublic,
    visitorsAtHome,
    visitorsInPublic,
    occupiedHomes,
    overcrowdedHomes,
    avgTier: homes > 0 ? round2(avgTierSum / homes) : 0,
    tiers,
    avgHomeComfort: homes > 0 ? round2(homeComfortSum / homes) : 0,
    avgHomeCleanliness: homes > 0 ? round2(homeCleanSum / homes) : 0,
    avgHomeCondition: homes > 0 ? round2(homeCondSum / homes) : 0,
    avgPublicComfort: publicBuildings > 0 ? round2(pubComfortSum / publicBuildings) : 0,
    avgPublicCleanliness: publicBuildings > 0 ? round2(pubCleanSum / publicBuildings) : 0,
    avgPublicCondition: publicBuildings > 0 ? round2(pubCondSum / publicBuildings) : 0,
    furniture,
    serviceUsage: {
      tavernSeats: tavernUsage.services.seats ?? 0,
      tavernSeatCapacity: interiorServiceCapacity("tavern", "seats"),
      clinicBeds: clinicUsage.services.beds ?? 0,
      clinicBedCapacity: interiorServiceCapacity("clinic", "beds"),
      schoolDesks: schoolUsage.services.desks ?? 0,
      schoolDeskCapacity: interiorServiceCapacity("school", "desks"),
      shopCounters: shopUsage.services.counters ?? 0,
      shopCounterCapacity: interiorServiceCapacity("shop", "counters"),
    },
  };
}

/** Read a resident's home interior state (helper for AI/needs/emotions). */
export function homeInteriorState(
  world: World,
  homeId: string,
): InteriorStateComponent | undefined {
  const worldEid = getWorldEntity(world);
  return world.getComponent(worldEid, TownInteriors)?.buildings[homeId];
}

export function publicInteriorState(
  world: World,
  buildingId: string,
): InteriorStateComponent | undefined {
  return homeInteriorState(world, buildingId);
}

export function homeIdList(world?: World): string[] {
  if (world !== undefined) return allHomeIds(world);
  return Array.from({ length: 18 }, (_, index) => homeIdForHousehold(index + 1));
}

/** Optional interior/comfort input carried into resident needs/emotion appraisal. */
export interface ResidentInteriorContext {
  atHome: boolean;
  homeComfort: number;
  publicComfort: number;
  publicCleanliness: number;
  clinic: boolean;
}

export {
  CLINIC_RECOVERY_ENERGY_BONUS,
  HOME_HYGIENE_COMFORT_BONUS,
  HOME_JOY_COMFORT_BONUS,
  HOME_REST_ENERGY_COMFORT_BONUS,
  HOME_SLEEP_ENERGY_COMFORT_BONUS,
  PUBLIC_HIGH_COMFORT_JOY,
  PUBLIC_LOW_CLEANLINESS_DISGUST,
  PUBLIC_LOW_CLEANLINESS_THRESHOLD,
};
