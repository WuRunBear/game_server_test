/**
 * Town economy (roadmap 2.1): money accounts, wages, household pantries,
 * crop fields, workplace production, retail/wholesale prices and external
 * caravan trade.
 *
 * Determinism: no wall-clock time or Math.random; all randomness is derived
 * from sim.seed + day/tick/ids. Money is strictly conserved between resident
 * wallets, town accounts (treasury, market, workplaces) and the signed
 * external counterparty balance (`totalMoney = townMoney + externalBalance`
 * is constant; only external trade changes the town money supply, bounded per
 * day). All persistent state is plain JSON in replicated components.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  ResidentEconomy,
  ResidentFamily,
  ResidentInfo,
  ResidentLifecycle,
  ResidentMotion,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownCrops,
  TownEconomy,
  TownEcology,
  TownInteriors,
  TownStats,
  TownWeather,
  VisitorProfile,
  type CropPlot,
  type HouseholdPantryState,
  type ResidentEconomyComponent,
  type ResidentFamilyComponent,
  type ResidentInfoComponent,
  type ResidentLifecycleComponent,
  type ResidentMotionComponent,
  type ResidentSkillsComponent,
  type ResidentStateComponent,
  type TownCropsComponent,
  type TownEconomyComponent,
  type TownRuntimeComponent,
  type TownStatsComponent,
  type WorkplaceEconomyState,
} from "./components.js";
import { applyCropEcologyTransition, cropSoilFactor } from "./ecology.js";
import {
  CROP_DEFS,
  FOOD_GOODS,
  GOOD_DEFS,
  GOOD_IDS,
  GROCERY_GOODS,
  HOME_COUNT,
  IMPORTABLE_GOODS,
  MINUTES_PER_DAY,
  ROLE_DAILY_WAGE,
  ROLE_DEFS,
  SEASON_CROP_GROWTH,
  TOWN_TICKS_PER_DAY,
  WORKPLACE_RECIPES,
  chooseFurnitureKind,
  clockForTick,
  computeHomeComfort,
  homeTierCapacity,
  initialResidentWallet,
  isPrivateWorkplace,
  isWeekendDay,
  seasonForDay,
  tickForMinute,
  townTicks,
  weatherForTick,
  type CropKind,
  type GoodId,
  type ResidentRole,
  type WeatherKind,
} from "./content.js";
import {
  defaultTownStats,
  emitTownEvent,
  ensureResidentMotion,
  ensureRuntime,
  getWorldEntity,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import { recordResidentMemory } from "./memory.js";
import { roleSkillLevel } from "./skills.js";
import { TILE_FARMLAND, type TownMap } from "./map.js";
import { clamp, hash32, hashString } from "./random.js";

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

export const INCOME_TAX_RATE = 0.15;
export const BUSINESS_LEVY_RATE = 0.25;
export const WORKPLACE_FLOAT = 50;
export const MARKET_FLOAT = 180;
export const TREASURY_INITIAL = 800;
export const TREASURY_TARGET = 350;
export const TREASURY_MAX_DIVIDEND = 3;
export const MARKET_INITIAL_CASH = 500;
export const SHOP_MARKUP = 1;
export const RELIEF_COST = 1;
export const GROCERY_RESERVE = 2;
export const PROVISION_RESERVE = 2;
export const LUXURY_RESERVE = 3;
export const FURNITURE_RESERVE = 12;
export const BIRTH_GIFT = 2;
export const PENSION_PER_ELDER = 2;
export const CHILD_BENEFIT = 1;
export const DAILY_ALLOWANCE = 1;
export const ALLOWANCE_PARENT_RESERVE = 3;
export const CROP_PLOT_COUNT = 16;
export const CROP_HEALTH_FLOOR = 30;
export const FARM_HARVEST_COST = 0.4;
export const FARM_PLANT_COST = 0.3;
export const EXTERNAL_TRADE_MAX_UNITS_PER_GOOD = 6;
export const EXTERNAL_TRADE_MAX_VALUE_PER_DAY = 80;
export const EXTERNAL_TRADE_MAX_NET_OUTFLOW = 20;
export const OFFLINE_ECONOMY_MAX_DAYS = 3;
export const OFFLINE_PRODUCTION_LABOR_FACTOR = 0.4;
export const MAX_GROCERY_ITEMS_PER_TRIP = 12;

export const CROP_WEATHER_GROWTH: Readonly<Record<WeatherKind, number>> = {
  clear: 1.05,
  overcast: 0.9,
  rain: 1.35,
  storm: 0.6,
};

export const CROP_WEATHER_HEALTH: Readonly<Record<WeatherKind, number>> = {
  clear: 1,
  overcast: 1,
  rain: 2,
  storm: -6,
};

/** Seasonal crop growth factor (spring, summer, autumn, winter). */
export const SEASON_FACTORS: readonly number[] = [
  SEASON_CROP_GROWTH.spring,
  SEASON_CROP_GROWTH.summer,
  SEASON_CROP_GROWTH.autumn,
  SEASON_CROP_GROWTH.winter,
];

export const WORKPLACE_INITIAL_CASH: Readonly<Record<string, number>> = {
  "farm-field": 70,
  stable: 70,
  riverbank: 70,
  bakery: 100,
  tavern: 100,
  shop: 100,
  tailor: 70,
  carpentry: 70,
};

const SHOP_RESTOCK_GOODS: readonly GoodId[] = [
  "bread",
  "vegetables",
  "eggs",
  "milk",
  "fish",
  "grain",
  "furniture",
];

const MARKET_SELLS_TO_MARKET = new Set<string>(["stable", "riverbank", "carpentry"]);

const ZERO_ECONOMY: ResidentEconomyComponent = {
  wallet: 0,
  workTicksToday: 0,
  totalEarned: 0,
  totalSpent: 0,
};

type StatsDelta = Partial<Record<keyof TownStatsComponent, number>>;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function stockCount(stock: Partial<Record<GoodId, number>>, good: GoodId): number {
  const value = stock[good];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function addStock(stock: Partial<Record<GoodId, number>>, good: GoodId, qty: number): void {
  if (!Number.isFinite(qty) || qty <= 0) return;
  stock[good] = stockCount(stock, good) + Math.round(qty);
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

function makeStock(entries: Partial<Record<GoodId, number>>): Partial<Record<GoodId, number>> {
  const out: Partial<Record<GoodId, number>> = {};
  for (const good of GOOD_IDS) {
    const qty = entries[good];
    if (typeof qty === "number" && Number.isFinite(qty) && qty > 0) {
      out[good] = Math.round(qty);
    }
  }
  return out;
}

function cloneStock(stock: Partial<Record<GoodId, number>>): Partial<Record<GoodId, number>> {
  return makeStock(stock);
}

export function cloneEconomy(economy: TownEconomyComponent): TownEconomyComponent {
  const workplaces: Record<string, WorkplaceEconomyState> = {};
  for (const id of Object.keys(economy.workplaces).sort()) {
    const wp = economy.workplaces[id]!;
    workplaces[id] = { cash: wp.cash, stock: cloneStock(wp.stock) };
  }
  const households: Record<string, HouseholdPantryState> = {};
  for (const id of Object.keys(economy.households).sort()) {
    households[id] = { stock: cloneStock(economy.households[id]!.stock) };
  }
  const prices = {} as Record<GoodId, number>;
  for (const good of GOOD_IDS) prices[good] = economy.prices[good] ?? GOOD_DEFS[good].basePrice;
  return {
    lastSettledDay: economy.lastSettledDay,
    initialMoney: economy.initialMoney,
    treasury: economy.treasury,
    externalBalance: economy.externalBalance,
    market: { cash: economy.market.cash, stock: cloneStock(economy.market.stock) },
    workplaces,
    households,
    prices,
    populationScale: economy.populationScale,
  };
}

function cloneCrops(crops: TownCropsComponent): TownCropsComponent {
  return {
    lastGrowthDay: crops.lastGrowthDay,
    plots: crops.plots.map((plot) => ({ ...plot })),
  };
}

export function priceBounds(good: GoodId): { min: number; max: number } {
  const base = GOOD_DEFS[good].basePrice;
  const min = Math.max(1, Math.round(base * 0.6));
  const max = Math.max(min + 1, Math.round(base * 1.6));
  return { min, max };
}

export function wholesalePrice(economy: TownEconomyComponent, good: GoodId): number {
  return Math.max(1, economy.prices[good] - 1);
}

export function marketPrice(economy: TownEconomyComponent, good: GoodId): number {
  return Math.max(1, economy.prices[good]);
}

export function retailPrice(
  economy: TownEconomyComponent,
  venueId: string,
  good: GoodId,
): number {
  const base = marketPrice(economy, good);
  if (venueId === "shop") return base + SHOP_MARKUP;
  return base;
}

export function marketStockCap(economy: TownEconomyComponent, good: GoodId): number {
  return Math.max(12, Math.round(GOOD_DEFS[good].targetStock * economy.populationScale * 2.5));
}

export function workplaceStockCap(economy: TownEconomyComponent, good: GoodId): number {
  return Math.max(4, Math.round(GOOD_DEFS[good].targetStock * economy.populationScale * 1.25));
}

/** Wholesale market stock kept for bakeries/taverns/stables/tailors/carpenters. */
const MARKET_PRODUCTION_RESERVE: Partial<Record<GoodId, number>> = {
  grain: 5,
  flour: 2,
  vegetables: 4,
  eggs: 3,
  milk: 2,
  wool: 3,
  timber: 2,
};

export function productionReserve(economy: TownEconomyComponent, good: GoodId): number {
  const base = MARKET_PRODUCTION_RESERVE[good] ?? 0;
  if (base <= 0) return 0;
  return Math.max(1, Math.round(base * Math.min(1.5, Math.max(0.5, economy.populationScale))));
}

// ---------------------------------------------------------------------------
// Account helpers (keys: "treasury" | "market" | "external" | "wp:<id>")
// ---------------------------------------------------------------------------

function workplaceKey(id: string): string {
  return `wp:${id}`;
}

function accountGet(economy: TownEconomyComponent, key: string): number {
  if (key === "treasury") return economy.treasury;
  if (key === "external") return economy.externalBalance;
  if (key === "market") return economy.market.cash;
  if (key.startsWith("wp:")) return economy.workplaces[key.slice(3)]?.cash ?? 0;
  return 0;
}

function accountAdd(economy: TownEconomyComponent, key: string, delta: number): void {
  if (!Number.isFinite(delta) || delta === 0) return;
  if (key === "treasury") {
    economy.treasury = Math.max(0, economy.treasury + Math.round(delta));
    return;
  }
  if (key === "external") {
    economy.externalBalance += Math.round(delta);
    return;
  }
  if (key === "market") {
    economy.market.cash = Math.max(0, economy.market.cash + Math.round(delta));
    return;
  }
  if (key.startsWith("wp:")) {
    const id = key.slice(3);
    let wp = economy.workplaces[id];
    if (wp === undefined) {
      wp = { cash: 0, stock: {} };
      economy.workplaces[id] = wp;
    }
    wp.cash = Math.max(0, wp.cash + Math.round(delta));
  }
}

function ensureWorkplace(economy: TownEconomyComponent, id: string): WorkplaceEconomyState {
  let wp = economy.workplaces[id];
  if (wp === undefined) {
    wp = { cash: 0, stock: {} };
    economy.workplaces[id] = wp;
  }
  return wp;
}

function ensureHousehold(
  economy: TownEconomyComponent,
  homeId: string,
): HouseholdPantryState {
  let pantry = economy.households[homeId];
  if (pantry === undefined) {
    pantry = { stock: {} };
    economy.households[homeId] = pantry;
  }
  return pantry;
}

// ---------------------------------------------------------------------------
// World / component accessors
// ---------------------------------------------------------------------------

export function sumResidentWallets(world: World): number {
  let sum = 0;
  for (const eid of world.query(ResidentEconomy)) {
    const econ = world.getComponent(eid, ResidentEconomy);
    if (econ !== undefined && Number.isFinite(econ.wallet) && econ.wallet > 0) sum += econ.wallet;
  }
  return sum;
}

/** Sum of live visitor wallet balances (persisted VisitorProfile; 0 when no visitors). */
export function sumVisitorWallets(world: World): number {
  let sum = 0;
  for (const eid of world.query(VisitorProfile)) {
    const profile = world.getComponent(eid, VisitorProfile);
    if (profile !== undefined && Number.isFinite(profile.wallet) && profile.wallet > 0) {
      sum += profile.wallet;
    }
  }
  return sum;
}

export function computeMoneySupplyTown(
  economy: TownEconomyComponent,
  residentWallets: number,
  visitorWallets = 0,
): number {
  let total = residentWallets + visitorWallets + economy.treasury + economy.market.cash;
  for (const id of Object.keys(economy.workplaces)) {
    const wp = economy.workplaces[id];
    if (wp !== undefined) total += wp.cash;
  }
  return total;
}

export interface MoneyAudit {
  residents: number;
  /** Sum of persisted visitor wallets (0 when no visitor has joined). */
  visitors: number;
  market: number;
  workplaces: number;
  treasury: number;
  external: number;
  townMoney: number;
  total: number;
  initialMoney: number;
  conserved: boolean;
}

export function auditTownMoney(world: World): MoneyAudit | null {
  const worldEid = getWorldEntity(world);
  const economy = world.getComponent(worldEid, TownEconomy);
  if (economy === undefined) return null;
  const residents = sumResidentWallets(world);
  const visitors = sumVisitorWallets(world);
  let workplaces = 0;
  for (const id of Object.keys(economy.workplaces)) {
    workplaces += economy.workplaces[id]?.cash ?? 0;
  }
  const market = economy.market.cash;
  const treasury = economy.treasury;
  const external = economy.externalBalance;
  const townMoney = residents + visitors + market + workplaces + treasury;
  const total = townMoney + external;
  return {
    residents,
    visitors,
    market,
    workplaces,
    treasury,
    external,
    townMoney,
    total,
    initialMoney: economy.initialMoney,
    conserved: total === economy.initialMoney,
  };
}

export function getResidentEconomy(world: World, eid: EntityId): ResidentEconomyComponent | undefined {
  return world.getComponent(eid, ResidentEconomy);
}

/** Ensure a resident has an economy component (zero wallet fallback; never mints). */
export function ensureResidentEconomy(
  world: World,
  eid: EntityId,
  _info?: ResidentInfoComponent,
): ResidentEconomyComponent {
  let econ = world.getComponent(eid, ResidentEconomy);
  if (econ === undefined) {
    econ = { ...ZERO_ECONOMY };
    world.setComponent(eid, ResidentEconomy, econ);
  }
  return econ;
}

function cloneResidentEconomy(econ: ResidentEconomyComponent): ResidentEconomyComponent {
  return {
    wallet: econ.wallet,
    workTicksToday: econ.workTicksToday,
    totalEarned: econ.totalEarned,
    totalSpent: econ.totalSpent,
  };
}

export function createInitialCrops(map: TownMap, seed: number): TownCropsComponent {
  const farmTiles = map.zones.farmTiles.length > 0
    ? map.zones.farmTiles
    : map.tiles
        .map((code, index) => (code === TILE_FARMLAND ? index : -1))
        .filter((index) => index >= 0);
  const used = new Set<number>();
  const plots: CropPlot[] = [];
  const targets: Array<{ x: number; y: number }> = [];
  for (let gy = 0; gy < 4; gy += 1) {
    for (let gx = 0; gx < 4; gx += 1) {
      targets.push({ x: 13 + gx * 8, y: 108 + gy * 3 });
    }
  }
  for (let i = 0; i < CROP_PLOT_COUNT; i += 1) {
    const target = targets[i]!;
    let bestTile = -1;
    let bestDist = Infinity;
    for (const tile of farmTiles) {
      if (used.has(tile)) continue;
      const tx = tile % map.width;
      const ty = Math.floor(tile / map.width);
      const d = (tx - target.x) * (tx - target.x) + (ty - target.y) * (ty - target.y);
      if (d < bestDist || (d === bestDist && tile < bestTile)) {
        bestDist = d;
        bestTile = tile;
      }
    }
    if (bestTile < 0) {
      const fallback = farmTiles.length > 0 ? farmTiles[i % farmTiles.length]! : map.spawn.y * map.width + map.spawn.x;
      bestTile = fallback;
    }
    used.add(bestTile);
    const x = bestTile % map.width;
    const y = Math.floor(bestTile / map.width);
    const crop: CropKind = (i + x + y) % 2 === 0 ? "wheat" : "vegetables";
    const growth = 30 + (hash32(seed, x, y, 0xc40) % 55);
    plots.push({
      id: i,
      x,
      y,
      crop,
      stage: "growing",
      growth,
      health: 100,
    });
  }
  return { lastGrowthDay: 1, plots };
}

export function createInitialEconomy(
  sim: TownSim,
  residentInfos: readonly Pick<ResidentInfoComponent, "homeId">[],
  residentWalletSum: number,
): TownEconomyComponent {
  const count = residentInfos.length;
  const popScale = clamp(count / 50, 0.25, 4);
  const householdSizes = new Map<string, number>();
  for (const info of residentInfos) {
    householdSizes.set(info.homeId, (householdSizes.get(info.homeId) ?? 0) + 1);
  }
  const prices = {} as Record<GoodId, number>;
  for (const good of GOOD_IDS) prices[good] = GOOD_DEFS[good].basePrice;

  const scaled = (base: number, min = 2): number =>
    Math.max(min, Math.round(base * popScale));

  const marketStock = makeStock({
    grain: scaled(GOOD_DEFS.grain.targetStock * 0.6),
    flour: scaled(GOOD_DEFS.flour.targetStock * 0.5),
    vegetables: scaled(GOOD_DEFS.vegetables.targetStock * 0.6),
    eggs: scaled(GOOD_DEFS.eggs.targetStock * 0.5),
    milk: scaled(GOOD_DEFS.milk.targetStock * 0.5),
    wool: scaled(GOOD_DEFS.wool.targetStock * 0.5),
    fish: scaled(GOOD_DEFS.fish.targetStock * 0.5),
    bread: scaled(GOOD_DEFS.bread.targetStock * 0.5),
    timber: scaled(GOOD_DEFS.timber.targetStock * 0.6),
  });

  const shopStock = makeStock({
    bread: Math.max(2, Math.round(5 * popScale)),
    vegetables: Math.max(2, Math.round(5 * popScale)),
    eggs: Math.max(1, Math.round(4 * popScale)),
    milk: Math.max(1, Math.round(4 * popScale)),
    fish: Math.max(1, Math.round(3 * popScale)),
    grain: Math.max(1, Math.round(4 * popScale)),
  });

  const workplaces: Record<string, WorkplaceEconomyState> = {};
  for (const id of Object.keys(WORKPLACE_INITIAL_CASH)) {
    workplaces[id] = {
      cash: WORKPLACE_INITIAL_CASH[id] ?? 70,
      stock: {},
    };
  }
  workplaces["bakery"] = { cash: WORKPLACE_INITIAL_CASH.bakery!, stock: makeStock({ flour: 4, bread: 6 }) };
  workplaces["tavern"] = { cash: WORKPLACE_INITIAL_CASH.tavern!, stock: makeStock({ meal: 6, ale: 4 }) };
  workplaces["shop"] = { cash: WORKPLACE_INITIAL_CASH.shop!, stock: shopStock };
  workplaces["tailor"] = { cash: WORKPLACE_INITIAL_CASH.tailor!, stock: makeStock({ cloth: 2, clothes: 2 }) };
  workplaces["carpentry"] = { cash: WORKPLACE_INITIAL_CASH.carpentry!, stock: {} };
  workplaces["farm-field"] = { cash: WORKPLACE_INITIAL_CASH["farm-field"]!, stock: {} };
  workplaces["stable"] = { cash: WORKPLACE_INITIAL_CASH.stable!, stock: {} };
  workplaces["riverbank"] = { cash: WORKPLACE_INITIAL_CASH.riverbank!, stock: {} };

  const households: Record<string, HouseholdPantryState> = {};
  for (let h = 1; h <= HOME_COUNT; h += 1) {
    const homeId = `home-${String(h).padStart(2, "0")}`;
    const size = householdSizes.get(homeId) ?? 0;
    households[homeId] =
      size > 0
        ? {
            stock: makeStock({
              bread: 2 + Math.floor(size / 2),
              vegetables: 2 + Math.floor(size / 2),
              eggs: 1 + (size >= 3 ? 1 : 0),
              milk: 1,
              grain: 1,
            }),
          }
        : { stock: {} };
  }

  let accountTotal = MARKET_INITIAL_CASH + TREASURY_INITIAL;
  for (const id of Object.keys(workplaces)) accountTotal += workplaces[id]!.cash;

  return {
    lastSettledDay: 1,
    initialMoney: residentWalletSum + accountTotal,
    treasury: TREASURY_INITIAL,
    externalBalance: 0,
    market: { cash: MARKET_INITIAL_CASH, stock: marketStock },
    workplaces,
    households,
    prices,
    populationScale: popScale,
  };
}

function residentInfoList(world: World): Array<{ eid: EntityId; info: ResidentInfoComponent }> {
  const rows: Array<{ eid: EntityId; info: ResidentInfoComponent }> = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info !== undefined) rows.push({ eid, info });
  }
  rows.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  return rows;
}

/** Ensure the world economy singleton exists (fallback for manually built worlds). */
export function ensureEconomy(world: World, sim: TownSim): TownEconomyComponent {
  const worldEid = getWorldEntity(world);
  const existing = world.getComponent(worldEid, TownEconomy);
  if (existing !== undefined) return existing;
  const rows = residentInfoList(world);
  let walletSum = 0;
  for (const row of rows) {
    let econ = world.getComponent(row.eid, ResidentEconomy);
    if (econ === undefined) {
      econ = {
        wallet: initialResidentWallet(sim.seed, row.info),
        workTicksToday: 0,
        totalEarned: 0,
        totalSpent: 0,
      };
      world.setComponent(row.eid, ResidentEconomy, econ);
    }
    walletSum += econ.wallet;
  }
  const economy = createInitialEconomy(sim, rows.map((r) => r.info), walletSum);
  world.setComponent(worldEid, TownEconomy, economy);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats !== undefined) {
    updateTownStats(world, {
      moneySupply: computeMoneySupplyTown(economy, walletSum, sumVisitorWallets(world)),
    });
  }
  return economy;
}

/** Ensure the world crop field component exists (fallback for manually built worlds). */
export function ensureCrops(world: World, sim: TownSim): TownCropsComponent {
  const worldEid = getWorldEntity(world);
  const existing = world.getComponent(worldEid, TownCrops);
  if (existing !== undefined) return existing;
  const crops = createInitialCrops(sim.map, sim.seed);
  world.setComponent(worldEid, TownCrops, crops);
  return crops;
}

function statsDeltaPatch(world: World, delta: StatsDelta): Partial<TownStatsComponent> {
  const worldEid = getWorldEntity(world);
  const current =
    world.getComponent(worldEid, TownStats) ??
    defaultTownStats({ residents: world.query(ResidentInfo).length, wildlife: 0, domestic: 0 });
  const patch: Partial<TownStatsComponent> = {};
  for (const key of Object.keys(delta) as Array<keyof TownStatsComponent>) {
    const inc = delta[key] ?? 0;
    if (inc !== 0) {
      (patch as Record<string, number>)[key] = (current[key] as number) + inc;
    }
  }
  return patch;
}

function writeEconomy(
  world: World,
  economy: TownEconomyComponent,
  statsPatch?: Partial<TownStatsComponent>,
): void {
  const worldEid = getWorldEntity(world);
  world.setComponent(worldEid, TownEconomy, economy);
  const moneySupply = computeMoneySupplyTown(
    economy,
    sumResidentWallets(world),
    sumVisitorWallets(world),
  );
  updateTownStats(world, { ...(statsPatch ?? {}), moneySupply });
}

/** Commit a cloned/mutated TownEconomy (updates moneySupply incl. visitor wallets + stats patch). */
export function writeTownEconomy(
  world: World,
  economy: TownEconomyComponent,
  statsPatch?: Partial<TownStatsComponent>,
): void {
  writeEconomy(world, economy, statsPatch);
}

function addDelta(delta: StatsDelta, key: keyof TownStatsComponent, amount: number): void {
  if (!Number.isFinite(amount) || amount === 0) return;
  delta[key] = (delta[key] ?? 0) + amount;
}

/** Living residents sharing a home (minimum 1). */
export function householdSize(world: World, homeId: string): number {
  let count = 0;
  for (const eid of world.query(ResidentInfo)) {
    if (world.getComponent(eid, ResidentInfo)?.homeId === homeId) count += 1;
  }
  return Math.max(1, count);
}

/** Total food units currently in a household's shared pantry. */
export function householdFoodUnits(world: World, homeId: string): number {
  const worldEid = getWorldEntity(world);
  const economy = world.getComponent(worldEid, TownEconomy);
  if (economy === undefined) return 0;
  const pantry = economy.households[homeId];
  if (pantry === undefined) return 0;
  let total = 0;
  for (const good of FOOD_GOODS) total += stockCount(pantry.stock, good);
  return total;
}

// ---------------------------------------------------------------------------
// Crop helpers (pure)
// ---------------------------------------------------------------------------

export interface CropHarvest {
  plotId: number;
  crop: CropKind;
  good: GoodId;
  qty: number;
}

export interface CropDayResult {
  crops: TownCropsComponent;
  harvests: CropHarvest[];
  planted: number;
}

function cropSeasonFactor(day: number): number {
  return SEASON_CROP_GROWTH[seasonForDay(day)];
}

export function seasonYieldFactor(day: number): number {
  return 0.85 + 0.3 * cropSeasonFactor(day);
}

/** Pure crop growth + harvest/plant pass for one simulated day. */
export function advanceCropsDay(
  current: TownCropsComponent,
  day: number,
  weather: WeatherKind,
  farmLabor: number,
  farmerSkill: number,
  seed: number,
  soilFactor?: (plot: CropPlot) => number,
): CropDayResult {
  const growthWeather = CROP_WEATHER_GROWTH[weather] ?? 1;
  const healthWeather = CROP_WEATHER_HEALTH[weather] ?? 1;
  const season = cropSeasonFactor(day);
  const plots: CropPlot[] = current.plots.map((plot) => {
    if (plot.crop === null) {
      return { ...plot, stage: "fallow" };
    }
    const def = CROP_DEFS[plot.crop];
    const health = Math.round(
      clamp(plot.health + healthWeather, CROP_HEALTH_FLOOR, 100),
    );
    const healthFactor = 0.6 + 0.4 * (health / 100);
    const localFactor =
      soilFactor === undefined ? 1 : Math.max(0.3, Math.min(1.2, soilFactor(plot)));
    const growth = Math.min(
      100,
      Math.round(
        plot.growth + (100 / def.growDays) * growthWeather * season * healthFactor * localFactor,
      ),
    );
    return {
      ...plot,
      health,
      growth,
      stage: growth >= 100 ? "ripe" : "growing",
    };
  });

  const harvests: CropHarvest[] = [];
  const labor = Number.isFinite(farmLabor) && farmLabor > 0 ? farmLabor : 0;
  const fallbackHarvest = labor <= 0 && hash32(seed, day, 0xfa11) % 3 === 0;
  let harvestSlots =
    labor > 0
      ? Math.max(1, Math.floor(labor / FARM_HARVEST_COST))
      : fallbackHarvest
        ? 1
        : 0;
  let planted = 0;
  const fallbackPlant = labor <= 0 && hash32(seed, day, 0x91a7) % 2 === 0;
  let plantSlots =
    labor > 0
      ? Math.max(1, Math.floor(labor / FARM_PLANT_COST))
      : fallbackPlant
        ? 1
        : 0;

  const sortedIndexes = plots
    .map((plot, index) => ({ plot, index }))
    .sort((a, b) => a.plot.id - b.plot.id);
  for (const { plot, index } of sortedIndexes) {
    if (harvestSlots <= 0) break;
    if (plot.crop === null || plot.stage !== "ripe") continue;
    const def = CROP_DEFS[plot.crop];
    const skill = clamp(farmerSkill, 0, 100);
    const yieldFactor =
      (0.7 + 0.6 * (skill / 100)) *
      (0.4 + 0.6 * (plot.health / 100)) *
      seasonYieldFactor(day) *
      (labor > 0 ? 1 : 0.75);
    const qty = Math.max(1, Math.round(def.baseYield * yieldFactor));
    harvests.push({
      plotId: plot.id,
      crop: plot.crop,
      good: def.good,
      qty,
    });
    plots[index] = {
      ...plot,
      crop: null,
      stage: "fallow",
      growth: 0,
      health: 100,
    };
    harvestSlots -= 1;
  }

  for (const { plot, index } of sortedIndexes) {
    if (plantSlots <= 0) break;
    if (plots[index]!.stage !== "fallow") continue;
    const crop: CropKind =
      (plot.id + day) % 2 === 0 ? "wheat" : "vegetables";
    plots[index] = {
      ...plots[index]!,
      crop,
      stage: "growing",
      growth: 0,
      health: 100,
    };
    planted += 1;
    plantSlots -= 1;
  }

  return {
    crops: { lastGrowthDay: day, plots },
    harvests,
    planted,
  };
}

// ---------------------------------------------------------------------------
// Consumption: meals, drinks, shopping
// ---------------------------------------------------------------------------

export interface MealEconomyResult {
  kind: "home" | "tavern" | "bakery" | "relief";
  paid: number;
  good: GoodId | null;
  relief: boolean;
}

function provideRelief(
  economy: TownEconomyComponent,
  venueAccountKey: string,
  _venueStock: Partial<Record<GoodId, number>> | null,
  _reliefGood: GoodId | null,
  delta: StatsDelta,
): void {
  // Last-resort town basic ration: satisfies hunger without consuming venue
  // stock (a prepared meal stays on the counter for paying customers) and
  // without minting money (the town pays the venue a token relief coin only
  // when the treasury can cover it; otherwise the ration is a civic transfer
  // in kind). Goods are not decremented for this ration.
  addDelta(delta, "mealsRelief", 1);
  addDelta(delta, "goodsConsumed", 1);
  if (economy.treasury >= RELIEF_COST) {
    economy.treasury -= RELIEF_COST;
    accountAdd(economy, venueAccountKey, RELIEF_COST);
    addDelta(delta, "reliefSpent", RELIEF_COST);
  }
}

/**
 * Consume one meal at home (household pantry; packed lunch) or at the
 * tavern/bakery (purchase with stock decrement, or bounded relief fallback).
 */
export function consumeMeal(
  world: World,
  sim: TownSim,
  eid: EntityId,
  info: ResidentInfoComponent,
  placeId: string | null,
): MealEconomyResult {
  const economy = cloneEconomy(ensureEconomy(world, sim));
  const econ = cloneResidentEconomy(ensureResidentEconomy(world, eid, info));
  let econDirty = false;
  const delta: StatsDelta = {};

  const venue: "home" | "tavern" | "bakery" =
    placeId === "tavern" ? "tavern" : placeId === "bakery" ? "bakery" : "home";
  let result: MealEconomyResult;

  if (venue === "home") {
    const pantry = ensureHousehold(economy, info.homeId);
    let eaten: GoodId | null = null;
    for (const good of FOOD_GOODS) {
      if (stockCount(pantry.stock, good) > 0) {
        removeStock(pantry.stock, good, 1);
        eaten = good;
        break;
      }
    }
    if (eaten !== null) {
      addDelta(delta, "mealsHome", 1);
      addDelta(delta, "goodsConsumed", 1);
      result = { kind: "home", paid: 0, good: eaten, relief: false };
    } else {
      provideRelief(economy, "market", null, null, delta);
      result = { kind: "relief", paid: 0, good: null, relief: true };
    }
  } else {
    const wp = ensureWorkplace(economy, venue);
    const good: GoodId = venue === "tavern" ? "meal" : "bread";
    const price = retailPrice(economy, venue, good);
    if (stockCount(wp.stock, good) > 0 && econ.wallet >= price) {
      removeStock(wp.stock, good, 1);
      econ.wallet -= price;
      econ.totalSpent += price;
      econDirty = true;
      wp.cash += price;
      addDelta(delta, "mealsPurchased", 1);
      addDelta(delta, "goodsConsumed", 1);
      addDelta(delta, "purchases", 1);
      addDelta(delta, "retailSpent", price);
      result = { kind: venue, paid: price, good, relief: false };
    } else {
      provideRelief(economy, workplaceKey(venue), null, null, delta);
      result = { kind: "relief", paid: 0, good: null, relief: true };
    }
  }

  if (econDirty) world.setComponent(eid, ResidentEconomy, econ);
  writeEconomy(world, economy, statsDeltaPatch(world, delta));
  return result;
}

/** Tavern drink purchase (ale) when a resident takes a drink at the tavern. */
export function consumeDrink(
  world: World,
  sim: TownSim,
  eid: EntityId,
  info: ResidentInfoComponent,
  placeId: string | null,
): { bought: boolean; paid: number } {
  if (placeId !== "tavern") return { bought: false, paid: 0 };
  const economy = cloneEconomy(ensureEconomy(world, sim));
  const econ = cloneResidentEconomy(ensureResidentEconomy(world, eid, info));
  const wp = ensureWorkplace(economy, "tavern");
  const price = retailPrice(economy, "tavern", "ale");
  if (stockCount(wp.stock, "ale") <= 0 || econ.wallet < price) {
    return { bought: false, paid: 0 };
  }
  removeStock(wp.stock, "ale", 1);
  econ.wallet -= price;
  econ.totalSpent += price;
  wp.cash += price;
  world.setComponent(eid, ResidentEconomy, econ);
  const delta: StatsDelta = { purchases: 1, retailSpent: price, goodsConsumed: 1 };
  writeEconomy(world, economy, statsDeltaPatch(world, delta));
  return { bought: true, paid: price };
}

export interface ShoppingOutcome {
  venue: string;
  items: Array<{ good: GoodId; qty: number; cost: number }>;
  totalSpent: number;
  major: "clothes" | "furniture" | null;
}

/** Route a bought furniture good into the household's home furniture/comfort state. */
function addBoughtFurnitureToHome(world: World, homeId: string): void {
  const worldEid = getWorldEntity(world);
  const interiors = world.getComponent(worldEid, TownInteriors);
  if (interiors === undefined) return;
  const current = interiors.buildings[homeId];
  if (current === undefined) return;
  const furniture = current.furniture
    ? { ...current.furniture }
    : { beds: 0, tables: 0, decor: 0 };
  const tier = Math.max(1, current.tier);
  const occupancy = householdSize(world, homeId);
  const kind = chooseFurnitureKind(furniture, tier, homeTierCapacity(tier), occupancy);
  if (kind === null) return;
  if (kind === "bed") furniture.beds += 1;
  else if (kind === "table") furniture.tables += 1;
  else furniture.decor += 1;
  const comfort = computeHomeComfort(
    tier,
    current.cleanliness,
    current.condition,
    furniture,
    occupancy,
  );
  const nextState = { ...current, furniture, comfort };
  world.setComponent(worldEid, TownInteriors, {
    ...interiors,
    buildings: { ...interiors.buildings, [homeId]: nextState },
  });
}

/** Grocery/luxury errand purchase from shop/market/bakery/tailor. */
export function conductShopping(
  world: World,
  sim: TownSim,
  eid: EntityId,
  info: ResidentInfoComponent,
  venueId: string,
  day: number,
): ShoppingOutcome {
  const empty: ShoppingOutcome = { venue: venueId, items: [], totalSpent: 0, major: null };
  const economy = cloneEconomy(ensureEconomy(world, sim));
  const econ = cloneResidentEconomy(ensureResidentEconomy(world, eid, info));
  let econDirty = false;
  const delta: StatsDelta = {};
  const itemsByGood = new Map<GoodId, { qty: number; cost: number }>();
  let totalSpent = 0;
  let major: "clothes" | "furniture" | null = null;

  const buyOne = (
    venueState: { cash: number; stock: Partial<Record<GoodId, number>> },
    good: GoodId,
    price: number,
    pantry: Partial<Record<GoodId, number>> | null,
    reserve: number,
  ): boolean => {
    if (stockCount(venueState.stock, good) <= 0) return false;
    if (econ.wallet < price + reserve) return false;
    removeStock(venueState.stock, good, 1);
    venueState.cash += price;
    econ.wallet -= price;
    econ.totalSpent += price;
    econDirty = true;
    if (pantry !== null) addStock(pantry, good, 1);
    totalSpent += price;
    addDelta(delta, "purchases", 1);
    addDelta(delta, "retailSpent", price);
    const row = itemsByGood.get(good) ?? { qty: 0, cost: 0 };
    row.qty += 1;
    row.cost += price;
    itemsByGood.set(good, row);
    return true;
  };

  if (venueId === "tailor") {
    const tailor = ensureWorkplace(economy, "tailor");
    const price = retailPrice(economy, "tailor", "clothes");
    if (econ.wallet >= price + LUXURY_RESERVE && stockCount(tailor.stock, "clothes") > 0) {
      if (buyOne(tailor, "clothes", price, null, LUXURY_RESERVE)) major = "clothes";
    }
  } else if (venueId === "shop" || venueId === "market" || venueId === "bakery") {
    const venueState = venueId === "market" ? economy.market : ensureWorkplace(economy, venueId);
    const pantry = ensureHousehold(economy, info.homeId);
    const homeRows = residentInfoList(world).filter((row) => row.info.homeId === info.homeId);
    const householdSize = Math.max(1, homeRows.length);
    const perGoodTarget = Math.max(2, Math.round(householdSize * 0.85));
    const basketLimit = Math.min(
      MAX_GROCERY_ITEMS_PER_TRIP,
      Math.max(5, Math.ceil(householdSize * 3.5)),
    );
    const allowedGoods: readonly GoodId[] =
      venueId === "bakery" ? ["bread"] : GROCERY_GOODS;
    let boughtItems = 0;
    while (boughtItems < basketLimit) {
      let bestGood: GoodId | null = null;
      let bestHave = Infinity;
      for (const good of allowedGoods) {
        const availableStock = stockCount(venueState.stock, good);
        if (availableStock <= 0) continue;
        if (
          venueId === "market" &&
          availableStock <= productionReserve(economy, good)
        ) {
          continue;
        }
        const have = stockCount(pantry.stock, good);
        if (have >= perGoodTarget) continue;
        const price = retailPrice(economy, venueId, good);
        if (econ.wallet < price + GROCERY_RESERVE) continue;
        if (have < bestHave) {
          bestHave = have;
          bestGood = good;
        }
      }
      if (bestGood === null) break;
      const price = retailPrice(economy, venueId, bestGood);
      if (!buyOne(venueState, bestGood, price, pantry.stock, GROCERY_RESERVE)) break;
      boughtItems += 1;
    }
    if (venueId === "market" || venueId === "shop") {
      const furniturePrice = retailPrice(economy, venueId, "furniture");
      const roll = hash32(hashString(info.id), day, 0xf00d) % 100;
      if (
        roll < 18 &&
        econ.wallet >= furniturePrice + FURNITURE_RESERVE &&
        stockCount(venueState.stock, "furniture") > 0
      ) {
        if (buyOne(venueState, "furniture", furniturePrice, null, FURNITURE_RESERVE)) {
          major = "furniture";
          addDelta(delta, "furnitureBought", 1);
          addBoughtFurnitureToHome(world, info.homeId);
        }
      }
    }
  } else {
    return empty;
  }

  if (econDirty) world.setComponent(eid, ResidentEconomy, econ);
  writeEconomy(world, economy, statsDeltaPatch(world, delta));
  if (major !== null) {
    recordResidentMemory(world, eid, {
      tick: world.tick,
      kind: "milestone",
      importance: 24,
      valence: 18,
      placeId: venueId,
      summary: major === "clothes" ? "Bought new clothes" : "Bought furniture",
    });
  }
  const items: Array<{ good: GoodId; qty: number; cost: number }> = [];
  for (const good of GOOD_IDS) {
    const row = itemsByGood.get(good);
    if (row !== undefined) items.push({ good, qty: row.qty, cost: row.cost });
  }
  return { venue: venueId, items, totalSpent, major };
}

// ---------------------------------------------------------------------------
// Production, shop restock, prices, external trade
// ---------------------------------------------------------------------------

export interface ProductionResult {
  produced: Partial<Record<GoodId, number>>;
}

/**
 * Run all recipes for one workplace (in declaration order) with the given
 * labor (0..~4, attendance*skill weighted) and average skill. Mutates the
 * economy clone; pauses safely when inputs/output room/cash are missing.
 */
export function runProductionForWorkplace(
  economy: TownEconomyComponent,
  workplaceId: string,
  labor: number,
  skill: number,
  populationScale: number = economy.populationScale,
): ProductionResult {
  const recipes = WORKPLACE_RECIPES[workplaceId];
  const produced: Partial<Record<GoodId, number>> = {};
  if (recipes === undefined || labor <= 0) return { produced };
  const wp = ensureWorkplace(economy, workplaceId);
  const sellsToMarket = MARKET_SELLS_TO_MARKET.has(workplaceId);
  const skillFactor = 0.75 + 0.5 * (clamp(skill, 0, 100) / 100);

  for (const recipe of recipes) {
    const maxBatches = Math.min(14, Math.floor(labor * recipe.batchesPerLabor * skillFactor));
    if (maxBatches <= 0) continue;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      // 1) Output room check.
      let roomOk = true;
      for (const good of GOOD_IDS) {
        const qty = recipe.outputs[good] ?? 0;
        if (qty <= 0) continue;
        const current = sellsToMarket
          ? stockCount(economy.market.stock, good)
          : stockCount(wp.stock, good);
        const cap = sellsToMarket
          ? marketStockCap({ ...economy, populationScale } as TownEconomyComponent, good)
          : workplaceStockCap({ ...economy, populationScale } as TownEconomyComponent, good);
        if (current + qty > cap) {
          roomOk = false;
          break;
        }
      }
      if (!roomOk) break;

      // 2) Input availability/cost (own stock first, then market).
      let canRun = true;
      let marketCost = 0;
      const ownUse = new Map<GoodId, number>();
      const marketUse = new Map<GoodId, number>();
      for (const good of GOOD_IDS) {
        const qty = recipe.inputs[good] ?? 0;
        if (qty <= 0) continue;
        let remaining = qty;
        const own = Math.min(stockCount(wp.stock, good), remaining);
        if (own > 0) {
          ownUse.set(good, own);
          remaining -= own;
        }
        if (remaining > 0) {
          if (stockCount(economy.market.stock, good) < remaining) {
            canRun = false;
            break;
          }
          const price = marketPrice(economy, good);
          marketCost += remaining * price;
          marketUse.set(good, remaining);
        }
      }
      if (!canRun || wp.cash < marketCost) break;

      // 3) Pay/consume inputs.
      for (const [good, qty] of ownUse) removeStock(wp.stock, good, qty);
      for (const [good, qty] of marketUse) {
        removeStock(economy.market.stock, good, qty);
        const cost = qty * marketPrice(economy, good);
        wp.cash -= cost;
        economy.market.cash += cost;
      }

      // 4) Produce outputs.
      for (const good of GOOD_IDS) {
        const qty = recipe.outputs[good] ?? 0;
        if (qty <= 0) continue;
        if (sellsToMarket) {
          addStock(economy.market.stock, good, qty);
        } else {
          addStock(wp.stock, good, qty);
        }
        produced[good] = (produced[good] ?? 0) + qty;
      }
      if (sellsToMarket) {
        let wholesaleValue = 0;
        for (const good of GOOD_IDS) {
          const qty = recipe.outputs[good] ?? 0;
          if (qty > 0) wholesaleValue += qty * wholesalePrice(economy, good);
        }
        const paid = Math.min(economy.market.cash, wholesaleValue);
        economy.market.cash -= paid;
        wp.cash += paid;
      }
    }
  }
  return { produced };
}

export function restockShop(economy: TownEconomyComponent): void {
  const shop = economy.workplaces["shop"];
  if (shop === undefined) return;
  for (const good of SHOP_RESTOCK_GOODS) {
    const factor = good === "furniture" ? 0.4 : 0.6;
    const target = Math.max(
      1,
      Math.round(GOOD_DEFS[good].targetStock * economy.populationScale * factor),
    );
    const have = stockCount(shop.stock, good);
    let qty = target - have;
    if (qty <= 0) continue;
    const sellable = Math.max(
      0,
      stockCount(economy.market.stock, good) - productionReserve(economy, good),
    );
    qty = Math.min(qty, sellable);
    const price = marketPrice(economy, good);
    if (qty * price > shop.cash) qty = Math.floor(shop.cash / price);
    if (qty <= 0) continue;
    removeStock(economy.market.stock, good, qty);
    addStock(shop.stock, good, qty);
    shop.cash -= qty * price;
    economy.market.cash += qty * price;
  }
}

export function adjustPrices(economy: TownEconomyComponent): void {
  for (const good of GOOD_IDS) {
    let total = stockCount(economy.market.stock, good);
    for (const id of Object.keys(economy.workplaces)) {
      total += stockCount(economy.workplaces[id]!.stock, good);
    }
    const target = Math.max(2, GOOD_DEFS[good].targetStock * economy.populationScale);
    const bounds = priceBounds(good);
    const current = economy.prices[good] ?? GOOD_DEFS[good].basePrice;
    let next = current;
    if (total < target * 0.55) next = Math.min(bounds.max, current + 1);
    else if (total > target * 0.85) next = Math.max(bounds.min, current - 1);
    if (next !== current) economy.prices[good] = next;
  }
}

export interface TradeSummary {
  imported: Partial<Record<GoodId, number>>;
  exported: Partial<Record<GoodId, number>>;
  importValue: number;
  exportValue: number;
}

export function runExternalTrade(economy: TownEconomyComponent): TradeSummary {
  const imported: Partial<Record<GoodId, number>> = {};
  const exported: Partial<Record<GoodId, number>> = {};
  let importValue = 0;
  let exportValue = 0;
  const importable = new Set<GoodId>(IMPORTABLE_GOODS);
  const totalStock = (good: GoodId): number => {
    let total = stockCount(economy.market.stock, good);
    for (const id of Object.keys(economy.workplaces)) {
      total += stockCount(economy.workplaces[id]!.stock, good);
    }
    return total;
  };
  // Export surplus first to fund same-day imports; trade value is symmetric
  // (wholesale) and total daily net money outflow is capped.
  for (const good of GOOD_IDS) {
    const target = Math.max(2, GOOD_DEFS[good].targetStock * economy.populationScale);
    const marketTarget = Math.max(2, Math.round(target * 0.6));
    const marketStock = stockCount(economy.market.stock, good);
    const townStock = totalStock(good);
    const price = wholesalePrice(economy, good);
    if (
      townStock > target * 1.6 &&
      marketStock > Math.round(marketTarget * 1.3) &&
      exportValue < EXTERNAL_TRADE_MAX_VALUE_PER_DAY
    ) {
      let qty = marketStock - Math.round(marketTarget * 1.3);
      qty = Math.min(qty, EXTERNAL_TRADE_MAX_UNITS_PER_GOOD);
      qty = Math.min(
        qty,
        Math.floor((EXTERNAL_TRADE_MAX_VALUE_PER_DAY - exportValue) / price),
      );
      if (qty > 0) {
        const proceeds = qty * price;
        removeStock(economy.market.stock, good, qty);
        economy.market.cash += proceeds;
        economy.externalBalance -= proceeds;
        exported[good] = qty;
        exportValue += proceeds;
      }
    }
  }
  for (const good of GOOD_IDS) {
    if (!importable.has(good)) continue;
    const target = Math.max(2, GOOD_DEFS[good].targetStock * economy.populationScale);
    const marketTarget = Math.max(2, Math.round(target * 0.6));
    const marketStock = stockCount(economy.market.stock, good);
    const townStock = totalStock(good);
    const price = wholesalePrice(economy, good);
    if (townStock < target * 0.55 && marketStock < marketTarget * 0.8) {
      const netBudget =
        exportValue + EXTERNAL_TRADE_MAX_NET_OUTFLOW - importValue;
      if (netBudget <= 0 || importValue >= EXTERNAL_TRADE_MAX_VALUE_PER_DAY) continue;
      let qty = Math.max(0, Math.round(marketTarget * 0.8) - marketStock);
      qty = Math.min(qty, EXTERNAL_TRADE_MAX_UNITS_PER_GOOD);
      qty = Math.min(
        qty,
        Math.floor(Math.min(netBudget, EXTERNAL_TRADE_MAX_VALUE_PER_DAY - importValue) / price),
        Math.floor(economy.market.cash / price),
      );
      if (qty > 0) {
        const cost = qty * price;
        economy.market.cash -= cost;
        economy.externalBalance += cost;
        addStock(economy.market.stock, good, qty);
        imported[good] = qty;
        importValue += cost;
      }
    }
  }
  return { imported, exported, importValue, exportValue };
}

/**
 * Move surplus bakery bread (above the counter reserve) to the central
 * market at wholesale so shops/market can stock it instead of importing.
 */
function collectBakerySurplus(economy: TownEconomyComponent): void {
  const bakery = economy.workplaces["bakery"];
  if (bakery === undefined) return;
  const reserve = Math.max(6, Math.round(8 * economy.populationScale));
  const have = stockCount(bakery.stock, "bread");
  if (have <= reserve) return;
  const cap = marketStockCap(economy, "bread");
  const room = cap - stockCount(economy.market.stock, "bread");
  let qty = Math.min(have - reserve, room);
  const price = wholesalePrice(economy, "bread");
  if (qty <= 0) return;
  if (economy.market.cash < qty * price) qty = Math.floor(economy.market.cash / price);
  if (qty <= 0) return;
  removeStock(bakery.stock, "bread", qty);
  addStock(economy.market.stock, "bread", qty);
  const paid = qty * price;
  economy.market.cash -= paid;
  bakery.cash += paid;
}

function roleShiftTicks(role: ResidentRole, day: number): number {
  const def = ROLE_DEFS[role];
  if (def.category !== "worker") return 0;
  const raw = isWeekendDay(day) ? def.weekendShift : def.shift;
  const shift = raw ?? def.shift;
  if (shift === null || shift.endMin <= shift.startMin) return 0;
  return Math.max(
    1,
    Math.round(((shift.endMin - shift.startMin) * TOWN_TICKS_PER_DAY) / MINUTES_PER_DAY),
  );
}

// ---------------------------------------------------------------------------
// Daily settlement: taxes, wages, allowances, production, crops, trade
// ---------------------------------------------------------------------------

export interface TownDayEconomySummary {
  settledDay: number;
  nextDay: number;
  workersPaid: number;
  wagesPaid: number;
  taxWithheld: number;
  businessLevy: number;
  subsidies: number;
  dividends: number;
  harvests: { units: number; byCrop: Partial<Record<CropKind, number>>; byGood: Partial<Record<GoodId, number>> };
  produced: Partial<Record<GoodId, number>>;
  planted: number;
  trade: TradeSummary;
}

export interface SettleDayOptions {
  ctx?: GameContext;
  runtime?: TownRuntimeComponent;
  tick?: number;
}

/**
 * Run one daily settlement for `settledDay` (called at the day rollover with
 * `nextDay = current clock.day`). Deterministic, bounded, all money transfers
 * conserve the total ledger.
 */
export function settleTownDay(
  world: World,
  sim: TownSim,
  settledDay: number,
  nextDay: number,
  weather: WeatherKind,
  options: SettleDayOptions = {},
): TownDayEconomySummary {
  const worldEid = getWorldEntity(world);
  const economy = cloneEconomy(ensureEconomy(world, sim));
  let crops = cloneCrops(ensureCrops(world, sim));
  const delta: StatsDelta = {};

  interface ResidentRow {
    eid: EntityId;
    info: ResidentInfoComponent;
    family: ResidentFamilyComponent | null;
    skills: ResidentSkillsComponent | null;
    motion: ResidentMotionComponent | null;
    econ: ResidentEconomyComponent;
    workTicks: number;
    econDirty: boolean;
  }
  const rows: ResidentRow[] = [];
  for (const { eid, info } of residentInfoList(world)) {
    const econRaw = ensureResidentEconomy(world, eid, info);
    const econ = cloneResidentEconomy(econRaw);
    const motion = world.getComponent(eid, ResidentMotion) ?? null;
    let workTicks = econ.workTicksToday;
    if (motion !== null) {
      workTicks += motion.economyWorkAcc;
      motion.economyWorkAcc = 0;
    }
    let econDirty = false;
    if (econ.workTicksToday !== 0) {
      econ.workTicksToday = 0;
      econDirty = true;
    }
    rows.push({
      eid,
      info,
      family: world.getComponent(eid, ResidentFamily) ?? null,
      skills: world.getComponent(eid, ResidentSkills) ?? null,
      motion,
      econ,
      workTicks,
      econDirty,
    });
  }
  economy.populationScale = clamp(rows.length / 50, 0.25, 4);

  // Workplace labor from actual work ticks/skill (adults in worker roles).
  const workplaceLabor = new Map<string, { labor: number; skillWeighted: number }>();
  for (const row of rows) {
    if (row.workTicks <= 0) continue;
    const def = ROLE_DEFS[row.info.role];
    if (def.category !== "worker" || row.info.ageGroup !== "adult") continue;
    if (row.info.workplaceId === null) continue;
    const expected = roleShiftTicks(row.info.role, settledDay);
    if (expected <= 0) continue;
    const attendance = clamp(row.workTicks / expected, 0, 1.1);
    const skill = roleSkillLevel(row.skills, row.info.role);
    const factor = attendance * (0.6 + 0.8 * (skill / 100));
    if (factor <= 0) continue;
    const entry = workplaceLabor.get(row.info.workplaceId) ?? { labor: 0, skillWeighted: 0 };
    entry.labor += factor;
    entry.skillWeighted += factor * skill;
    workplaceLabor.set(row.info.workplaceId, entry);
  }
  const farmEntry = workplaceLabor.get("farm-field");
  const farmLabor = farmEntry?.labor ?? 0;
  const farmerSkill =
    farmEntry !== undefined && farmEntry.labor > 0
      ? farmEntry.skillWeighted / farmEntry.labor
      : 0;

  // 1) Crop growth/harvest/planting (weather at 09:00 of the settled day).
  const cropsWeather = weatherForTick(
    tickForMinute(Math.max(1, settledDay), 6 * 60),
    sim.seed,
  );
  const cropEco = world.getComponent(worldEid, TownEcology);
  const cropPlotsBefore = crops.plots;
  const cropResult = advanceCropsDay(
    crops,
    settledDay,
    cropsWeather ?? weather,
    farmLabor,
    farmerSkill,
    sim.seed,
    cropEco === undefined ? undefined : (plot) => cropSoilFactor(cropEco, plot),
  );
  if (cropEco !== undefined && applyCropEcologyTransition(cropEco, cropPlotsBefore, cropResult.crops.plots)) {
    world.setComponent(worldEid, TownEcology, { ...cropEco });
  }
  crops = cropResult.crops;
  const farm = ensureWorkplace(economy, "farm-field");
  const harvestedByCrop: Partial<Record<CropKind, number>> = {};
  const harvestedByGood: Partial<Record<GoodId, number>> = {};
  let harvestUnits = 0;
  for (const harvest of cropResult.harvests) {
    harvestUnits += harvest.qty;
    harvestedByCrop[harvest.crop] = (harvestedByCrop[harvest.crop] ?? 0) + harvest.qty;
    harvestedByGood[harvest.good] = (harvestedByGood[harvest.good] ?? 0) + harvest.qty;
    addStock(economy.market.stock, harvest.good, harvest.qty);
    const value = harvest.qty * wholesalePrice(economy, harvest.good);
    const paid = Math.min(economy.market.cash, value);
    economy.market.cash -= paid;
    farm.cash += paid;
  }
  addDelta(delta, "cropsHarvested", harvestUnits);

  // 2) Workplace production (inputs from own stock/market paid to market,
  //    outputs to workplace stock or market wholesale).
  const producedTotals: Partial<Record<GoodId, number>> = {};
  let producedUnits = 0;
  for (const workplaceId of Object.keys(WORKPLACE_RECIPES).sort()) {
    const entry = workplaceLabor.get(workplaceId);
    if (entry === undefined || entry.labor <= 0) continue;
    const skill = entry.skillWeighted / entry.labor;
    const result = runProductionForWorkplace(
      economy,
      workplaceId,
      entry.labor,
      skill,
      economy.populationScale,
    );
    for (const good of GOOD_IDS) {
      const qty = result.produced[good] ?? 0;
      if (qty <= 0) continue;
      producedTotals[good] = (producedTotals[good] ?? 0) + qty;
      producedUnits += qty;
    }
  }
  addDelta(delta, "goodsProduced", producedUnits);
  collectBakerySurplus(economy);



  // 3) Shop restock from market (shop pays market for wholesale goods).
  restockShop(economy);

  // 4) Price adjustment + external caravan trade (bounded imports/exports).
  adjustPrices(economy);
  const trade = runExternalTrade(economy);
  let importUnits = 0;
  let exportUnits = 0;
  for (const good of GOOD_IDS) {
    importUnits += trade.imported[good] ?? 0;
    exportUnits += trade.exported[good] ?? 0;
  }
  addDelta(delta, "tradeImports", importUnits);
  addDelta(delta, "tradeExports", exportUnits);

  // 5) Gross wages for actual work ticks, employer-funded with treasury
  //    subsidy shortfall; income tax withheld to the treasury.
  let wagesTotal = 0;
  let taxTotal = 0;
  let subsidiesTotal = 0;
  let workersPaid = 0;
  const tickForMemory = options.tick ?? world.tick;
  for (const row of rows) {
    const def = ROLE_DEFS[row.info.role];
    if (def.category !== "worker" || row.info.ageGroup !== "adult") continue;
    if (row.workTicks <= 0) continue;
    const baseWage = ROLE_DAILY_WAGE[row.info.role] ?? 0;
    if (baseWage <= 0) continue;
    const expected = roleShiftTicks(row.info.role, settledDay);
    if (expected <= 0) continue;
    const attendance = clamp(row.workTicks / expected, 0, 1);
    const skill = roleSkillLevel(row.skills, row.info.role);
    const skillFactor = 0.7 + 0.6 * (skill / 100);
    const gross = Math.round(baseWage * attendance * skillFactor);
    if (gross <= 0) continue;
    const isPrivate = isPrivateWorkplace(row.info.workplaceId);
    let paid = 0;
    let tax = 0;
    let subsidy = 0;
    if (!isPrivate) {
      if (economy.treasury > 0) {
        paid = Math.min(economy.treasury, gross);
        tax = Math.floor(paid * INCOME_TAX_RATE);
        const net = paid - tax;
        economy.treasury -= net;
        row.econ.wallet += net;
        row.econ.totalEarned += net;
        row.econDirty = true;
      }
    } else {
      const key = workplaceKey(row.info.workplaceId!);
      let balance = accountGet(economy, key);
      if (balance < gross && economy.treasury > 0) {
        subsidy = Math.min(gross - balance, economy.treasury);
        economy.treasury -= subsidy;
        accountAdd(economy, key, subsidy);
        balance += subsidy;
        subsidiesTotal += subsidy;
      }
      paid = Math.min(balance, gross);
      if (paid > 0) {
        tax = Math.floor(paid * INCOME_TAX_RATE);
        const net = paid - tax;
        accountAdd(economy, key, -paid);
        row.econ.wallet += net;
        row.econ.totalEarned += net;
        row.econDirty = true;
        economy.treasury += tax;
      }
    }
    if (paid <= 0) continue;
    const firstWage = row.econ.totalEarned - (paid - tax) <= 0;
    wagesTotal += paid;
    taxTotal += tax;
    workersPaid += 1;
    if (subsidy > 0) addDelta(delta, "subsidiesPaid", subsidy);
    if (firstWage) {
      recordResidentMemory(world, row.eid, {
        tick: tickForMemory,
        kind: "milestone",
        importance: 32,
        valence: 24,
        ...(row.info.workplaceId !== null ? { placeId: row.info.workplaceId } : {}),
        summary: "Earned first wage",
      });
    }
  }
  addDelta(delta, "wagesPaid", wagesTotal);
  addDelta(delta, "taxesCollected", taxTotal);

  // 5b) Civic social transfers from the treasury: elder pension + child
  //     benefit (bounded by available treasury cash; transfers only).
  for (const row of rows) {
    const isElder = row.info.role === "retiree" || row.info.ageGroup === "elder";
    const isChild = row.info.ageGroup === "child" || row.info.ageGroup === "teen";
    const amount = isElder ? PENSION_PER_ELDER : isChild ? CHILD_BENEFIT : 0;
    if (amount <= 0) continue;
    const paid = Math.min(amount, economy.treasury);
    if (paid <= 0) continue;
    economy.treasury -= paid;
    row.econ.wallet += paid;
    row.econDirty = true;
  }

  // 6) Small daily allowance from a co-resident parent to children/teens.
  const rowById = new Map<string, ResidentRow>();
  for (const row of rows) rowById.set(row.info.id, row);
  for (const row of rows) {
    if (row.info.ageGroup !== "child" && row.info.ageGroup !== "teen") continue;
    const parentIds = row.family !== null ? [...row.family.parentIds].sort() : [];
    for (const parentId of parentIds) {
      const parent = rowById.get(parentId);
      if (parent === undefined) continue;
      if (parent.info.homeId !== row.info.homeId) continue;
      if (parent.econ.wallet <= ALLOWANCE_PARENT_RESERVE + DAILY_ALLOWANCE) continue;
      parent.econ.wallet -= DAILY_ALLOWANCE;
      parent.econDirty = true;
      row.econ.wallet += DAILY_ALLOWANCE;
      row.econDirty = true;
      break;
    }
  }

  // 6b) Household staple provisioning: when a pantry is still low after the
  // day's errands, the household tops up groceries from the shop/market using
  // a member's wallet (bounded per household/day; no free goods).
  const provisionByHome = new Map<string, ResidentRow[]>();
  for (const row of rows) {
    const list = provisionByHome.get(row.info.homeId) ?? [];
    list.push(row);
    provisionByHome.set(row.info.homeId, list);
  }
  for (const homeId of [...provisionByHome.keys()].sort()) {
    const members = provisionByHome.get(homeId)!;
    const size = members.length;
    const pantry = ensureHousehold(economy, homeId);
    const foodNow = () => {
      let total = 0;
      for (const good of FOOD_GOODS) total += stockCount(pantry.stock, good);
      return total;
    };
    if (foodNow() >= size * 4) continue;
    const sortedMembers = members
      .slice()
      .sort((a, b) => b.econ.wallet - a.econ.wallet || (a.info.id < b.info.id ? -1 : 1));
    const payer = sortedMembers[0];
    if (payer === undefined) continue;
    let bought = 0;
    while (foodNow() < size * 4 && bought < 10) {
      let best: { good: GoodId; venue: "shop" | "market"; state: WorkplaceEconomyState; price: number } | null = null;
      let bestHave = Infinity;
      for (const good of GROCERY_GOODS) {
        const shop = economy.workplaces["shop"];
        const hasShop = shop !== undefined && stockCount(shop.stock, good) > 0;
        const hasMarket =
          stockCount(economy.market.stock, good) > productionReserve(economy, good);
        let venue: "shop" | "market" | null = null;
        let state: WorkplaceEconomyState | null = null;
        if (hasShop) {
          venue = "shop";
          state = shop;
        } else if (hasMarket) {
          venue = "market";
          state = economy.market;
        }
        if (venue === null || state === null) continue;
        const price = retailPrice(economy, venue, good);
        if (payer.econ.wallet < price + PROVISION_RESERVE) continue;
        const have = stockCount(pantry.stock, good);
        if (
          have < bestHave ||
          (have === bestHave && best !== null && GROCERY_GOODS.indexOf(good) < GROCERY_GOODS.indexOf(best.good))
        ) {
          bestHave = have;
          best = { good, venue, state, price };
        }
      }
      if (best === null) break;
      removeStock(best.state.stock, best.good, 1);
      addStock(pantry.stock, best.good, 1);
      best.state.cash += best.price;
      payer.econ.wallet -= best.price;
      payer.econ.totalSpent += best.price;
      payer.econDirty = true;
      addDelta(delta, "purchases", 1);
      addDelta(delta, "retailSpent", best.price);
      bought += 1;
    }
  }

  // 7) Business levy on end-of-day private cash above the operating float.
  const privateAccountKeys = ["market", ...Object.keys(economy.workplaces).sort()];
  let businessLevy = 0;
  for (const key of privateAccountKeys) {
    const accountKey = key === "market" ? "market" : workplaceKey(key);
    const float = key === "market" ? MARKET_FLOAT : WORKPLACE_FLOAT;
    const balance = accountGet(economy, accountKey);
    if (balance > float) {
      const levy = Math.floor((balance - float) * BUSINESS_LEVY_RATE);
      if (levy > 0) {
        accountAdd(economy, accountKey, -levy);
        economy.treasury += levy;
        businessLevy += levy;
      }
    }
  }
  addDelta(delta, "taxesCollected", businessLevy);

  // 8) Surplus treasury rebate to residents (keeps money circulating/bounded).
  let dividends = 0;
  const living = rows.length;
  if (living > 0 && economy.treasury > TREASURY_TARGET + living) {
    const perResident = Math.min(
      TREASURY_MAX_DIVIDEND,
      Math.floor((economy.treasury - TREASURY_TARGET) / living),
    );
    if (perResident > 0) {
      for (const row of rows) {
        row.econ.wallet += perResident;
        row.econDirty = true;
      }
      const totalDividend = perResident * living;
      economy.treasury -= totalDividend;
      dividends = totalDividend;
    }
  }

  // Commit resident wallets/dirty components before computing moneySupply.
  for (const row of rows) {
    if (row.econDirty) world.setComponent(row.eid, ResidentEconomy, row.econ);
  }
  economy.lastSettledDay = nextDay;
  world.setComponent(worldEid, TownCrops, crops);
  writeEconomy(world, economy, statsDeltaPatch(world, delta));

  // 8) Bounded summary events (shared budget/cooldowns via emitTownEvent).
  if (options.ctx !== undefined) {
    const ctx = options.ctx;
    const runtime = options.runtime ?? ensureRuntime(world);
    if (workersPaid > 0 && wagesTotal > 0) {
      emitTownEvent(
        ctx,
        runtime,
        "wage",
        townTicks(1200),
        `Payday: ${workersPaid} workers earned ${wagesTotal} coins.`,
        {
          day: settledDay,
          workers: workersPaid,
          paid: wagesTotal,
          tax: taxTotal,
          subsidies: subsidiesTotal,
        },
      );
    }
    if (harvestUnits > 0) {
      emitTownEvent(
        ctx,
        runtime,
        "harvest",
        townTicks(300),
        `Farmers harvested ${harvestUnits} crops from the fields.`,
        { day: settledDay, crops: harvestedByCrop, goods: harvestedByGood },
      );
    }
    if (producedUnits > 0) {
      emitTownEvent(
        ctx,
        runtime,
        "production",
        townTicks(220),
        `Town workshops produced ${producedUnits} goods.`,
        { day: settledDay, produced: producedTotals },
      );
    }
    if (importUnits > 0 || exportUnits > 0) {
      emitTownEvent(
        ctx,
        runtime,
        "trade",
        townTicks(400),
        `Market caravans imported ${importUnits} and exported ${exportUnits} goods.`,
        {
          day: settledDay,
          imports: trade.imported,
          exports: trade.exported,
          importValue: trade.importValue,
          exportValue: trade.exportValue,
        },
      );
    }
  }

  return {
    settledDay,
    nextDay,
    workersPaid,
    wagesPaid: wagesTotal,
    taxWithheld: taxTotal,
    businessLevy,
    subsidies: subsidiesTotal,
    dividends,
    harvests: { units: harvestUnits, byCrop: harvestedByCrop, byGood: harvestedByGood },
    produced: producedTotals,
    planted: cropResult.planted,
    trade,
  };
}

// ---------------------------------------------------------------------------
// Lifecycle hooks: birth gift / estate inheritance
// ---------------------------------------------------------------------------

/** Parents give a small birth gift (conserved transfer) and the child starts at 0. */
export function handleResidentBirthEconomy(
  world: World,
  motherEid: EntityId | null,
  fatherEid: EntityId | null,
  childEid: EntityId,
): void {
  if (!world.hasEntity(childEid)) return;
  let childEcon = world.getComponent(childEid, ResidentEconomy);
  if (childEcon === undefined) {
    childEcon = { ...ZERO_ECONOMY };
    world.setComponent(childEid, ResidentEconomy, childEcon);
  }
  const childNext = cloneResidentEconomy(childEcon);
  for (const parentEid of [motherEid, fatherEid]) {
    if (parentEid === null || parentEid === childEid || !world.hasEntity(parentEid)) continue;
    const parentEconRaw = world.getComponent(parentEid, ResidentEconomy);
    if (parentEconRaw === undefined) continue;
    const parentNext = cloneResidentEconomy(parentEconRaw);
    const gift = Math.min(BIRTH_GIFT, parentNext.wallet);
    if (gift <= 0) continue;
    parentNext.wallet -= gift;
    childNext.wallet += gift;
    world.setComponent(parentEid, ResidentEconomy, parentNext);
  }
  world.setComponent(childEid, ResidentEconomy, childNext);
}

/**
 * Distribute a deceased resident's wallet: spouse first, else living children
 * equally (remainder to lowest id), else the town treasury. Conserves money.
 */
export function handleResidentEstate(
  world: World,
  deceasedEid: EntityId,
  info: ResidentInfoComponent,
  family: ResidentFamilyComponent | null,
): number {
  const deceasedRaw = world.getComponent(deceasedEid, ResidentEconomy);
  if (deceasedRaw === undefined || deceasedRaw.wallet <= 0) return 0;
  const amount = Math.floor(deceasedRaw.wallet);
  if (amount <= 0) return 0;
  const living = new Map<string, EntityId>();
  for (const eid of world.query(ResidentInfo)) {
    if (eid === deceasedEid) continue;
    const other = world.getComponent(eid, ResidentInfo);
    if (other !== undefined) living.set(other.id, eid);
  }
  const deceasedNext = cloneResidentEconomy(deceasedRaw);
  deceasedNext.wallet = 0;

  const spouseEid = family?.spouseId != null ? living.get(family.spouseId) ?? null : null;
  if (spouseEid !== null) {
    const spouseEconRaw = world.getComponent(spouseEid, ResidentEconomy);
    if (spouseEconRaw !== undefined) {
      const spouseNext = cloneResidentEconomy(spouseEconRaw);
      spouseNext.wallet += amount;
      world.setComponent(spouseEid, ResidentEconomy, spouseNext);
      world.setComponent(deceasedEid, ResidentEconomy, deceasedNext);
      return amount;
    }
  }
  const childIds = (family?.childrenIds ?? [])
    .filter((id) => living.has(id))
    .slice()
    .sort();
  if (childIds.length > 0) {
    const share = Math.floor(amount / childIds.length);
    let remainder = amount - share * childIds.length;
    let distributed = 0;
    for (const childId of childIds) {
      const childEid = living.get(childId)!;
      const childRaw = world.getComponent(childEid, ResidentEconomy);
      if (childRaw === undefined) continue;
      let part = share;
      if (remainder > 0) {
        part += 1;
        remainder -= 1;
      }
      if (part <= 0) continue;
      const childNext = cloneResidentEconomy(childRaw);
      childNext.wallet += part;
      world.setComponent(childEid, ResidentEconomy, childNext);
      distributed += part;
    }
    deceasedNext.wallet = amount - distributed;
    world.setComponent(deceasedEid, ResidentEconomy, deceasedNext);
    if (distributed > 0 && deceasedNext.wallet === 0) return distributed;
    // Fall through with any undistributed remainder to the treasury.
    const remainderAmount = deceasedNext.wallet;
    if (remainderAmount > 0) {
      const economy = world.getComponent(getWorldEntity(world), TownEconomy);
      if (economy !== undefined) {
        const nextEconomy = cloneEconomy(economy);
        nextEconomy.treasury += remainderAmount;
        deceasedNext.wallet = 0;
        world.setComponent(deceasedEid, ResidentEconomy, deceasedNext);
        writeEconomy(world, nextEconomy);
        return distributed + remainderAmount;
      }
    }
    return distributed;
  }
  // No living spouse/children: estate goes to the town treasury.
  const economy = world.getComponent(getWorldEntity(world), TownEconomy);
  world.setComponent(deceasedEid, ResidentEconomy, deceasedNext);
  if (economy !== undefined) {
    const nextEconomy = cloneEconomy(economy);
    nextEconomy.treasury += amount;
    writeEconomy(world, nextEconomy);
  }
  return amount;
}

// ---------------------------------------------------------------------------
// Economy system (per-tick work accrual + daily settlement)
// ---------------------------------------------------------------------------

export function createEconomySystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    ensureEconomy(world, sim);
    ensureCrops(world, sim);

    // Ensure resident economy components (zero-wallet fallback; never mints).
    for (const eid of world.query(ResidentInfo)) {
      const info = world.getComponent(eid, ResidentInfo);
      if (info !== undefined) ensureResidentEconomy(world, eid, info);
    }

    const economy = world.getComponent(worldEid, TownEconomy)!;
    if (clock.day > economy.lastSettledDay) {
      const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
      settleTownDay(world, sim, economy.lastSettledDay, clock.day, weather, {
        ctx,
        runtime: ensureRuntime(world),
        tick: ctx.tick,
      });
    }

    // Accrue work ticks for residents actively working at their workplace;
    // flush into persisted ResidentEconomy every 20 ticks (operational write
    // cadence, not game time; both work and expected shift ticks use live
    // ticks so attendance/wages stay per-game-time invariant).
    const flushNow = ctx.tick % 20 === 0;
    for (const eid of world.query(ResidentInfo)) {
      const info = world.getComponent(eid, ResidentInfo);
      const state = world.getComponent(eid, ResidentState);
      if (info === undefined || state === undefined) continue;
      const def = ROLE_DEFS[info.role];
      if (def.category !== "worker" || info.ageGroup !== "adult") continue;
      if (
        state.activity !== "working" ||
        info.workplaceId === null ||
        state.placeId !== info.workplaceId
      ) {
        continue;
      }
      const motion = ensureResidentMotion(world, eid, info, sim.seed);
      motion.economyWorkAcc += 1;
      if (flushNow && motion.economyWorkAcc > 0) {
        const econ = cloneResidentEconomy(ensureResidentEconomy(world, eid, info));
        econ.workTicksToday += motion.economyWorkAcc;
        motion.economyWorkAcc = 0;
        world.setComponent(eid, ResidentEconomy, econ);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Offline (closed-form, capped, no events, TownStats unchanged)
// ---------------------------------------------------------------------------

export interface OfflineEconomySummary {
  daysApplied: number;
  harvests: number;
  produced: number;
  consumed: number;
}

/**
 * Bounded offline economy: for at most OFFLINE_ECONOMY_MAX_DAYS whole days,
 * crops grow with deterministic weather and are partially harvested/planted,
 * workplaces run simplified production at reduced labor, and households
 * consume up to one pantry unit per resident/day. Wages/taxes/prices/trade and
 * TownStats are frozen (needs/lifecycle freeze offline too); no events.
 */
export function advanceTownEconomyOffline(
  world: World,
  seed: number,
  fromTick: number,
  toTick: number,
): OfflineEconomySummary {
  const worldEid = getWorldEntity(world);
  const economyRaw = world.getComponent(worldEid, TownEconomy);
  const cropsRaw = world.getComponent(worldEid, TownCrops);
  if (economyRaw === undefined || cropsRaw === undefined) {
    return { daysApplied: 0, harvests: 0, produced: 0, consumed: 0 };
  }
  const elapsedDays = Math.max(0, Math.floor((toTick - fromTick) / TOWN_TICKS_PER_DAY));
  const daysApplied = Math.min(elapsedDays, OFFLINE_ECONOMY_MAX_DAYS);
  if (daysApplied <= 0) return { daysApplied: 0, harvests: 0, produced: 0, consumed: 0 };

  const economy = cloneEconomy(economyRaw);
  let crops = cloneCrops(cropsRaw);
  const farmWorkers: Array<{ skill: number }> = [];
  const workersByWorkplace = new Map<string, { count: number; skillSum: number }>();
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    const def = ROLE_DEFS[info.role];
    if (def.category !== "worker") continue;
    if (info.workplaceId === null) continue;
    const skill = roleSkillLevel(world.getComponent(eid, ResidentSkills) ?? null, info.role);
    const entry = workersByWorkplace.get(info.workplaceId) ?? { count: 0, skillSum: 0 };
    entry.count += 1;
    entry.skillSum += skill;
    workersByWorkplace.set(info.workplaceId, entry);
    if (info.workplaceId === "farm-field") farmWorkers.push({ skill });
  }
  const avgFarmerSkill =
    farmWorkers.length > 0
      ? farmWorkers.reduce((sum, row) => sum + row.skill, 0) / farmWorkers.length
      : 0;
  const fromDay = Math.floor(fromTick / TOWN_TICKS_PER_DAY) + 1;
  let harvests = 0;
  let produced = 0;
  let consumed = 0;

  for (let i = 0; i < daysApplied; i += 1) {
    const day = fromDay + i;
    const weather = weatherForTick(
      tickForMinute(Math.max(1, day), 6 * 60),
      seed,
    );
    const farm = ensureWorkplace(economy, "farm-field");
    const offlineEco = world.getComponent(worldEid, TownEcology);
    const offlinePlotsBefore = crops.plots;
    const cropResult = advanceCropsDay(
      crops,
      day,
      weather,
      farmWorkers.length > 0 ? 0.5 : 0,
      avgFarmerSkill,
      seed,
      offlineEco === undefined ? undefined : (plot) => cropSoilFactor(offlineEco, plot),
    );
    if (
      offlineEco !== undefined &&
      applyCropEcologyTransition(offlineEco, offlinePlotsBefore, cropResult.crops.plots)
    ) {
      world.setComponent(worldEid, TownEcology, { ...offlineEco });
    }
    crops = cropResult.crops;
    for (const harvest of cropResult.harvests) {
      harvests += harvest.qty;
      addStock(economy.market.stock, harvest.good, harvest.qty);
      const value = harvest.qty * wholesalePrice(economy, harvest.good);
      const paid = Math.min(economy.market.cash, value);
      economy.market.cash -= paid;
      farm.cash += paid;
    }
    for (const workplaceId of Object.keys(WORKPLACE_RECIPES).sort()) {
      const entry = workersByWorkplace.get(workplaceId);
      if (entry === undefined || entry.count <= 0) continue;
      const labor = entry.count * OFFLINE_PRODUCTION_LABOR_FACTOR;
      const skill = entry.count > 0 ? entry.skillSum / entry.count : 0;
      const result = runProductionForWorkplace(
        economy,
        workplaceId,
        labor,
        skill,
        economy.populationScale,
      );
      for (const good of GOOD_IDS) {
        produced += result.produced[good] ?? 0;
      }
    }
    // Simplified household consumption: one pantry unit per resident per day.
    for (const { info } of residentInfoList(world)) {
      const pantry = ensureHousehold(economy, info.homeId);
      for (const good of FOOD_GOODS) {
        if (stockCount(pantry.stock, good) > 0) {
          removeStock(pantry.stock, good, 1);
          consumed += 1;
          break;
        }
      }
    }
  }

  const resumedDay = Math.floor(toTick / TOWN_TICKS_PER_DAY) + 1;
  economy.lastSettledDay = Math.max(economy.lastSettledDay, resumedDay);
  crops.lastGrowthDay = Math.max(crops.lastGrowthDay, resumedDay);
  world.setComponent(worldEid, TownEconomy, economy);
  world.setComponent(worldEid, TownCrops, crops);
  return { daysApplied, harvests, produced, consumed };
}
