import { describe, expect, it } from "vitest";
import type { World } from "../../src/core/world.js";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  CHILD_BENEFIT,
  CROP_DEFS,
  CROP_HEALTH_FLOOR,
  CROP_KINDS,
  CROP_PLOT_COUNT,
  DAILY_ALLOWANCE,
  DEFAULT_TOWN_SEED,
  GROCERY_GOODS,
  GROCERY_RESERVE,
  GOOD_DEFS,
  GOOD_IDS,
  RELIEF_COST,
  ResidentEconomy,
  ResidentFamily,
  ResidentInfo,
  ResidentSkills,
  ROLE_DEFS,
  TILE_FARMLAND,
  TOWN_TICKS_PER_DAY,
  TownCrops,
  TownEconomy,
  TownStats,
  WORKPLACE_RECIPES,
  adjustPrices,
  advanceCropsDay,
  advanceTownEconomyOffline,
  advanceTownOffline,
  auditTownMoney,
  cloneEconomy,
  conductShopping,
  consumeDrink,
  consumeMeal,
  createInitialEconomy,
  createTownGame,
  createTownSim,
  generateTownMap,
  handleResidentBirthEconomy,
  handleResidentEstate,
  planResidents,
  priceBounds,
  productionReserve,
  resolveTownGameOptions,
  restockShop,
  runExternalTrade,
  runProductionForWorkplace,
  settleTownDay,
  type ResidentEconomyComponent,
  type ResidentInfoComponent,
  type TownCropsComponent,
  type TownEconomyComponent,
  type TownStatsComponent,
} from "../../games/town/index.js";
import { runTownSim } from "../../scripts/town-sim.js";

const SEED = DEFAULT_TOWN_SEED;
const MAP = generateTownMap(SEED);
const noAnimals = { wildlifeCount: 0, domesticCount: 0 };

function makeSim(residents: number) {
  const resolved = resolveTownGameOptions({ seed: SEED, residentCount: residents, ...noAnimals });
  return createTownSim(
    SEED,
    MAP,
    { residents, wildlife: 0, domestic: 0 },
    resolved.mutationRate,
    resolved.human,
  );
}

function makeServer(residents: number, options: { worldId?: string } = {}) {
  const game = createTownGame({ seed: SEED, residentCount: residents, ...noAnimals });
  const server = new WorldServer({
    game,
    worldId: options.worldId ?? "town-econ",
    tickRate: 20,
    viewRadius: 0,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { server, world, worldEid, sim: makeSim(residents) };
}

interface TestResidentRow {
  eid: number;
  info: ResidentInfoComponent;
  econ: ResidentEconomyComponent | undefined;
}

function getEconomy(world: World, worldEid: number): TownEconomyComponent {
  return world.getComponent(worldEid, TownEconomy)!;
}

function updateEconomy(
  world: World,
  worldEid: number,
  mutator: (economy: TownEconomyComponent) => void,
): void {
  const next = cloneEconomy(getEconomy(world, worldEid));
  mutator(next);
  world.setComponent(worldEid, TownEconomy, next);
}

function getCrops(world: World, worldEid: number): TownCropsComponent {
  return world.getComponent(worldEid, TownCrops)!;
}

function setCrops(world: World, worldEid: number, crops: TownCropsComponent): void {
  world.setComponent(worldEid, TownCrops, crops);
}

function statsOf(world: World, worldEid: number): TownStatsComponent {
  return world.getComponent(worldEid, TownStats)!;
}

function residentRows(world: World): TestResidentRow[] {
  return world.query(ResidentInfo).map((eid) => ({
    eid,
    info: world.getComponent(eid, ResidentInfo)!,
    econ: world.getComponent(eid, ResidentEconomy),
  }));
}

function setWallet(world: World, eid: number, _info: ResidentInfoComponent, wallet: number): void {
  const current =
    world.getComponent(eid, ResidentEconomy) ?? {
      wallet: 0,
      workTicksToday: 0,
      totalEarned: 0,
      totalSpent: 0,
    };
  world.setComponent(eid, ResidentEconomy, { ...current, wallet });
}

function setWorkTicks(world: World, eid: number, ticks: number): void {
  const current = world.getComponent(eid, ResidentEconomy)!;
  world.setComponent(eid, ResidentEconomy, { ...current, workTicksToday: ticks });
}

function setSkill(world: World, eid: number, skill: string, level: number): void {
  const current = world.getComponent(eid, ResidentSkills);
  const next = current
    ? {
        levels: { ...current.levels, [skill]: level },
        progress: { ...current.progress },
      }
    : { levels: { [skill]: level }, progress: {} };
  world.setComponent(eid, ResidentSkills, next);
}

function fillPantries(world: World, worldEid: number): void {
  updateEconomy(world, worldEid, (eco) => {
    for (const homeId of Object.keys(eco.households)) {
      eco.households[homeId] = { stock: { bread: 100, vegetables: 100, eggs: 100, milk: 100 } };
    }
  });
}

describe("town economy: accounts, wages and lifecycle", () => {
  it("initializes deterministic wallets, accounts, prices and crop plots with conserved money", () => {
    const { world, worldEid } = makeServer(12);
    const economy = getEconomy(world, worldEid);
    const rows = residentRows(world);
    expect(rows).toHaveLength(12);
    for (const row of rows) {
      expect(row.econ).toBeDefined();
      expect(Number.isInteger(row.econ!.wallet)).toBe(true);
      expect(row.econ!.wallet).toBeGreaterThanOrEqual(0);
    }
    const audit = auditTownMoney(world)!;
    expect(audit.conserved).toBe(true);
    expect(audit.total).toBe(economy.initialMoney);
    expect(audit.treasury).toBe(economy.treasury);
    expect(statsOf(world, worldEid).moneySupply).toBe(audit.townMoney);
    for (const good of GOOD_IDS) {
      const bounds = priceBounds(good);
      expect(economy.prices[good]).toBe(GOOD_DEFS[good].basePrice);
      expect(economy.prices[good]).toBeGreaterThanOrEqual(bounds.min);
      expect(economy.prices[good]).toBeLessThanOrEqual(bounds.max);
    }
    const crops = getCrops(world, worldEid);
    expect(crops.plots).toHaveLength(CROP_PLOT_COUNT);
    for (const plot of crops.plots) {
      expect(MAP.tiles[plot.y * MAP.width + plot.x]).toBe(TILE_FARMLAND);
      expect(plot.crop === null || CROP_KINDS.includes(plot.crop)).toBe(true);
      expect(plot.growth).toBeGreaterThanOrEqual(0);
      expect(plot.growth).toBeLessThanOrEqual(100);
      expect(plot.health).toBeGreaterThanOrEqual(0);
      expect(plot.health).toBeLessThanOrEqual(100);
    }

    // Two identical fresh worlds initialize identical economy/crops/wallets.
    const twin = makeServer(12);
    expect(getEconomy(twin.world, twin.worldEid)).toEqual(economy);
    expect(getCrops(twin.world, twin.worldEid).plots).toEqual(crops.plots);
    const twinWallets = Object.fromEntries(
      residentRows(twin.world).map((row) => [row.info.id, row.econ!.wallet]),
    );
    const wallets = Object.fromEntries(rows.map((row) => [row.info.id, row.econ!.wallet]));
    expect(twinWallets).toEqual(wallets);
  });

  it("pays wages only for actual work ticks, scales with skill, and pays no wages to children/students", () => {
    const { world, worldEid, sim } = makeServer(24);
    fillPantries(world, worldEid);
    updateEconomy(world, worldEid, (eco) => {
      eco.treasury = 0; // no dividends / subsidies for a clean wage comparison
    });
    const rows = residentRows(world);
    const bakers = rows.filter((row) => row.info.role === "baker");
    expect(bakers.length).toBeGreaterThanOrEqual(2);
    const lowBaker = bakers[0]!;
    const highBaker = bakers[1]!;
    const student = rows.find((row) => row.info.role === "student")!;
    const child = rows.find((row) => row.info.role === "child")!;
    const idleWorker = rows.find((row) => row.info.role === "farmer")!;
    const expectedShiftTicks = Math.round(
      ((ROLE_DEFS.baker.shift!.endMin - ROLE_DEFS.baker.shift!.startMin) * TOWN_TICKS_PER_DAY) / 1440,
    );
    for (const row of rows) {
      if (row.econ!.workTicksToday !== 0) setWorkTicks(world, row.eid, 0);
    }
    setWorkTicks(world, lowBaker.eid, expectedShiftTicks);
    setWorkTicks(world, highBaker.eid, expectedShiftTicks);
    setWorkTicks(world, student.eid, expectedShiftTicks);
    setWorkTicks(world, child.eid, expectedShiftTicks);
    setSkill(world, lowBaker.eid, "cooking", 5);
    setSkill(world, highBaker.eid, "cooking", 90);

    const before = new Map(rows.map((row) => [row.info.id, row.econ!.wallet]));
    const bakeryCashBefore = getEconomy(world, worldEid).workplaces.bakery!.cash;
    const statsBefore = { ...statsOf(world, worldEid) };
    const summary = settleTownDay(world, sim, 1, 2, "clear", { tick: 2400 });

    const walletOf = (id: string) => {
      const row = residentRows(world).find((r) => r.info.id === id)!;
      return row.econ!.wallet;
    };
    const lowGain = walletOf(lowBaker.info.id) - before.get(lowBaker.info.id)!;
    const highGain = walletOf(highBaker.info.id) - before.get(highBaker.info.id)!;
    expect(lowGain).toBeGreaterThan(0);
    expect(highGain).toBeGreaterThan(lowGain);
    // Students/children receive no wage (only the small civic child benefit
    // funded by withheld income tax); an idle worker gets nothing.
    expect(walletOf(student.info.id) - before.get(student.info.id)!).toBe(CHILD_BENEFIT);
    expect(walletOf(child.info.id) - before.get(child.info.id)!).toBe(CHILD_BENEFIT);
    expect(walletOf(idleWorker.info.id)).toBe(before.get(idleWorker.info.id));
    expect(summary.workersPaid).toBe(2);
    expect(summary.wagesPaid).toBeGreaterThan(0);
    const statsAfter = statsOf(world, worldEid);
    expect(statsAfter.wagesPaid - statsBefore.wagesPaid).toBe(summary.wagesPaid);
    expect(statsAfter.taxesCollected - statsBefore.taxesCollected).toBeGreaterThanOrEqual(
      summary.taxWithheld,
    );
    // Employer account paid the wages (with treasury subsidy/levy transfers).
    expect(getEconomy(world, worldEid).workplaces.bakery!.cash).not.toBe(bakeryCashBefore);
    for (const row of residentRows(world)) {
      expect(row.econ!.wallet).toBeGreaterThanOrEqual(0);
    }
  });

  it("estate inheritance goes spouse -> children -> treasury; birth gifts are conserved transfers", () => {
    const { world, worldEid } = makeServer(6);
    const rows = residentRows(world);
    const dead = rows[0]!;
    const spouse = rows[1]!;
    const childA = rows.find((row) => row.info.role === "child") ?? rows[2]!;
    const childB = rows[3]!;
    const totalWallets = () =>
      residentRows(world).reduce((sum, row) => sum + row.econ!.wallet, 0);

    // Spouse inherits the whole wallet.
    setWallet(world, dead.eid, dead.info, 30);
    setWallet(world, spouse.eid, spouse.info, 5);
    const familySpouse = {
      spouseId: spouse.info.id,
      marriageTick: 0,
      widowed: false,
      courtshipPartnerId: null,
      courtshipStartTick: null,
      parentIds: [],
      childrenIds: [childA.info.id],
      homeId: dead.info.homeId,
    };
    const distributed = handleResidentEstate(world, dead.eid, dead.info, familySpouse);
    expect(distributed).toBe(30);
    expect(walletOfEid(world, dead.eid)).toBe(0);
    expect(walletOfEid(world, spouse.eid)).toBe(35);

    // No spouse: living children split evenly (remainder to the first id).
    setWallet(world, dead.eid, dead.info, 21);
    setWallet(world, childA.eid, childA.info, 0);
    setWallet(world, childB.eid, childB.info, 0);
    const familyChildren = {
      ...familySpouse,
      spouseId: null,
      widowed: true,
      childrenIds: [childA.info.id, childB.info.id],
    };
    const totalBeforeChildren = totalWallets();
    const distChildren = handleResidentEstate(world, dead.eid, dead.info, familyChildren);
    expect(distChildren).toBe(21);
    expect(walletOfEid(world, dead.eid)).toBe(0);
    const childIdsSorted = [childA.info.id, childB.info.id].sort();
    const shares = childIdsSorted.map((id) => {
      const row = residentRows(world).find((r) => r.info.id === id)!;
      return row.econ!.wallet;
    });
    expect(shares.slice().sort((a, b) => a - b)).toEqual([10, 11]);
    expect(totalWallets()).toBe(totalBeforeChildren);

    // No living heirs: estate goes to the treasury; total town money unchanged.
    const treasuryBefore = getEconomy(world, worldEid).treasury;
    setWallet(world, dead.eid, dead.info, 7);
    const townMoneyBefore = auditTownMoney(world)!.townMoney;
    const familyNone = { ...familySpouse, spouseId: null, childrenIds: [] };
    handleResidentEstate(world, dead.eid, dead.info, familyNone);
    expect(walletOfEid(world, dead.eid)).toBe(0);
    expect(getEconomy(world, worldEid).treasury).toBe(treasuryBefore + 7);
    expect(auditTownMoney(world)!.townMoney).toBe(townMoneyBefore);

    // Birth gift: parents transfer up to BIRTH_GIFT each to a new child.
    const childEcon = { wallet: 0, workTicksToday: 0, totalEarned: 0, totalSpent: 0 };
    const newChild = world.createEntity("resident", {
      components: [[ResidentEconomy, childEcon]],
    });
    setWallet(world, spouse.eid, spouse.info, 5);
    setWallet(world, rows[2]!.eid, rows[2]!.info, 1);
    const sumBeforeBirth = totalWallets();
    handleResidentBirthEconomy(world, spouse.eid, rows[2]!.eid, newChild);
    expect(walletOfEid(world, newChild)).toBe(3); // 2 from mother + 1 (all father had)
    expect(walletOfEid(world, spouse.eid)).toBe(3);
    expect(walletOfEid(world, rows[2]!.eid)).toBe(0);
    expect(totalWallets() + walletOfEid(world, newChild)).toBe(sumBeforeBirth);
  });

  it("pays a bounded parent allowance to children/teens and civic social transfers from the treasury", () => {
    const { world, worldEid, sim } = makeServer(12);
    fillPantries(world, worldEid);
    updateEconomy(world, worldEid, (eco) => {
      eco.treasury = 50;
    });
    const rows = residentRows(world);
    const student = rows.find((row) => row.info.role === "student")!;
    const parent = rows.find(
      (row) =>
        row.info.role === "farmer" &&
        row.info.homeId === student.info.homeId &&
        row.info.id !== student.info.id,
    ) ?? rows.find((row) => row.info.role === "farmer")!;
    const family = world.getComponent(student.eid, ResidentFamily) ?? {
      spouseId: null,
      marriageTick: null,
      widowed: false,
      courtshipPartnerId: null,
      courtshipStartTick: null,
      parentIds: [],
      childrenIds: [],
      homeId: student.info.homeId,
    };
    world.setComponent(student.eid, ResidentFamily, {
      ...family,
      homeId: parent.info.homeId,
      parentIds: [parent.info.id],
    });
    const studentInfo = world.getComponent(student.eid, ResidentInfo)!;
    world.setComponent(student.eid, ResidentInfo, {
      ...studentInfo,
      homeId: parent.info.homeId,
      household: parent.info.household,
    });
    // Move student's state so they remain co-resident for the parent allowance.
    for (const row of rows) setWorkTicks(world, row.eid, 0);
    setWallet(world, parent.eid, parent.info, 20);
    setWallet(world, student.eid, student.info, 0);
    const elders = rows.filter((row) => row.info.ageGroup === "elder" || row.info.role === "retiree");
    for (const elder of elders) setWallet(world, elder.eid, elder.info, 0);
    const treasuryBefore = getEconomy(world, worldEid).treasury;
    settleTownDay(world, sim, 1, 2, "clear", { tick: 2400 });
    expect(walletOfEid(world, parent.eid)).toBe(20 - DAILY_ALLOWANCE);
    // Student receives parent allowance + child benefit (treasury funded).
    expect(walletOfEid(world, student.eid)).toBe(DAILY_ALLOWANCE + CHILD_BENEFIT);
    for (const elder of elders) {
      expect(walletOfEid(world, elder.eid)).toBeGreaterThanOrEqual(2);
    }
    expect(getEconomy(world, worldEid).treasury).toBeGreaterThanOrEqual(0);
  });
});

function walletOfEid(world: World, eid: number): number {
  return world.getComponent(eid, ResidentEconomy)!.wallet;
}

describe("town economy: meals, shopping, crops, production, market", () => {
  it("handles household pantry meals, tavern/bakery purchases, relief safety net and drinks", () => {
    const { world, worldEid, sim } = makeServer(6);
    const row = residentRows(world)[0]!;
    setWallet(world, row.eid, row.info, 50);
    updateEconomy(world, worldEid, (eco) => {
      eco.treasury = 10;
      eco.households[row.info.homeId] = { stock: { bread: 2 } };
      eco.workplaces.tavern = { cash: 20, stock: { meal: 3, ale: 2 } };
      eco.workplaces.bakery = { cash: 20, stock: { bread: 2 } };
    });
    const statsBefore = { ...statsOf(world, worldEid) };

    // Home meal consumes household pantry stock, no wallet change.
    const home = consumeMeal(world, sim, row.eid, row.info, row.info.homeId);
    expect(home).toMatchObject({ kind: "home", good: "bread", paid: 0, relief: false });
    expect(getEconomy(world, worldEid).households[row.info.homeId]!.stock.bread).toBe(1);
    expect(walletOfEid(world, row.eid)).toBe(50);

    // Tavern meal purchase pays the venue and decrements its stock.
    const mealPrice = getEconomy(world, worldEid).prices.meal;
    const tavern = consumeMeal(world, sim, row.eid, row.info, "tavern");
    expect(tavern).toMatchObject({ kind: "tavern", paid: mealPrice, relief: false });
    expect(walletOfEid(world, row.eid)).toBe(50 - mealPrice);
    expect(getEconomy(world, worldEid).workplaces.tavern!.stock.meal).toBe(2);
    expect(getEconomy(world, worldEid).workplaces.tavern!.cash).toBe(20 + mealPrice);

    // Bakery meal purchase.
    const breadPrice = getEconomy(world, worldEid).prices.bread;
    const bakery = consumeMeal(world, sim, row.eid, row.info, "bakery");
    expect(bakery).toMatchObject({ kind: "bakery", paid: breadPrice, relief: false });
    expect(walletOfEid(world, row.eid)).toBe(50 - mealPrice - breadPrice);
    expect(getEconomy(world, worldEid).workplaces.bakery!.stock.bread).toBe(1);

    // Out-of-stock venue falls back to the relief ration without draining stock.
    updateEconomy(world, worldEid, (eco) => {
      eco.workplaces.tavern = { cash: 20, stock: { ale: 2 } };
      eco.treasury = 5;
    });
    const empty = consumeMeal(world, sim, row.eid, row.info, "tavern");
    expect(empty).toMatchObject({ kind: "relief", paid: 0, relief: true });
    expect(getEconomy(world, worldEid).workplaces.tavern!.stock.meal).toBeUndefined();

    // Poverty safety net: zero wallet + empty pantry still eats; wallet stays 0.
    setWallet(world, row.eid, row.info, 0);
    updateEconomy(world, worldEid, (eco) => {
      eco.households[row.info.homeId] = { stock: {} };
    });
    const relief = consumeMeal(world, sim, row.eid, row.info, row.info.homeId);
    expect(relief).toMatchObject({ kind: "relief", relief: true, paid: 0 });
    expect(walletOfEid(world, row.eid)).toBe(0);
    expect(getEconomy(world, worldEid).treasury).toBe(5 - 2 * RELIEF_COST);

    // Ale purchase at the tavern.
    setWallet(world, row.eid, row.info, 10);
    const alePrice = getEconomy(world, worldEid).prices.ale;
    const drink = consumeDrink(world, sim, row.eid, row.info, "tavern");
    expect(drink).toEqual({ bought: true, paid: alePrice });
    expect(getEconomy(world, worldEid).workplaces.tavern!.stock.ale).toBe(1);
    expect(consumeDrink(world, sim, row.eid, row.info, "well")).toEqual({
      bought: false,
      paid: 0,
    });

    const statsAfter = statsOf(world, worldEid);
    expect(statsAfter.mealsHome - statsBefore.mealsHome).toBe(1);
    expect(statsAfter.mealsPurchased - statsBefore.mealsPurchased).toBe(2);
    expect(statsAfter.mealsRelief - statsBefore.mealsRelief).toBe(2);
    expect(statsAfter.purchases - statsBefore.purchases).toBe(3);
    expect(statsAfter.retailSpent - statsBefore.retailSpent).toBe(
      mealPrice + breadPrice + alePrice,
    );
    expect(statsAfter.goodsConsumed - statsBefore.goodsConsumed).toBe(6); // 5 meals + 1 ale
    for (const row of residentRows(world)) {
      expect(row.econ!.wallet).toBeGreaterThanOrEqual(0);
    }
  });

  it("buys groceries on shopping errands, respects stock/wallet reserves, and buys luxury goods", () => {
    const { world, worldEid, sim } = makeServer(6);
    const row = residentRows(world)[0]!;
    setWallet(world, row.eid, row.info, 40);
    updateEconomy(world, worldEid, (eco) => {
      eco.households[row.info.homeId] = { stock: {} };
      eco.workplaces.shop = {
        cash: 10,
        stock: { bread: 5, vegetables: 5, eggs: 5, milk: 5 },
      };
      eco.market.stock = {};
      eco.workplaces.tailor = { cash: 5, stock: { clothes: 2 } };
      eco.market.stock.furniture = 2;
      eco.prices.clothes = 6;
      eco.prices.furniture = 8;
    });
    const before = { ...statsOf(world, worldEid) };
    const outcome = conductShopping(world, sim, row.eid, row.info, "shop", 1);
    expect(outcome.items.length).toBeGreaterThan(0);
    expect(outcome.totalSpent).toBeGreaterThan(0);
    expect(walletOfEid(world, row.eid)).toBeGreaterThanOrEqual(GROCERY_RESERVE);
    expect(walletOfEid(world, row.eid)).toBe(40 - outcome.totalSpent);
    expect(getEconomy(world, worldEid).workplaces.shop!.cash).toBe(10 + outcome.totalSpent);
    const pantryStock = getEconomy(world, worldEid).households[row.info.homeId]!.stock;
    for (const item of outcome.items) {
      expect(GROCERY_GOODS).toContain(item.good);
      expect(pantryStock[item.good]).toBe(item.qty);
    }
    const after = statsOf(world, worldEid);
    expect(after.purchases - before.purchases).toBe(
      outcome.items.reduce((sum, item) => sum + item.qty, 0),
    );
    expect(after.retailSpent - before.retailSpent).toBe(outcome.totalSpent);

    // Luxury clothes purchase at the tailor when the wallet can cover price+reserve.
    setWallet(world, row.eid, row.info, 30);
    const clothes = conductShopping(world, sim, row.eid, row.info, "tailor", 1);
    expect(clothes.major).toBe("clothes");
    expect(clothes.totalSpent).toBe(6);
    expect(getEconomy(world, worldEid).workplaces.tailor!.stock.clothes).toBe(1);
    expect(walletOfEid(world, row.eid)).toBe(24);

    // Broke resident buys nothing (no negative wallet).
    setWallet(world, row.eid, row.info, 0);
    const broke = conductShopping(world, sim, row.eid, row.info, "market", 1);
    expect(broke.items).toEqual([]);
    expect(broke.totalSpent).toBe(0);
    expect(walletOfEid(world, row.eid)).toBe(0);
  });

  it("grows crops by weather/season, harvests by labor/skill, pauses with missing inputs, and scales production", () => {
    const baseCrops: TownCropsComponent = {
      lastGrowthDay: 1,
      plots: [
        { id: 0, x: 14, y: 108, crop: "wheat", stage: "growing", growth: 55, health: 100 },
        { id: 1, x: 20, y: 108, crop: "vegetables", stage: "growing", growth: 55, health: 100 },
      ],
    };
    const clear = advanceCropsDay(baseCrops, 2, "clear", 0, 50, SEED);
    const rain = advanceCropsDay(baseCrops, 2, "rain", 0, 50, SEED);
    const storm = advanceCropsDay(baseCrops, 2, "storm", 0, 50, SEED);
    expect(rain.crops.plots[0]!.growth).toBeGreaterThan(clear.crops.plots[0]!.growth);
    expect(clear.crops.plots[0]!.growth).toBeGreaterThan(storm.crops.plots[0]!.growth);
    expect(storm.crops.plots[0]!.health).toBeLessThan(100);
    expect(storm.crops.plots[0]!.health).toBeGreaterThanOrEqual(CROP_HEALTH_FLOOR);
    // Deterministic pure result.
    expect(advanceCropsDay(baseCrops, 2, "rain", 0, 50, SEED)).toEqual(rain);

    const ripeCrops: TownCropsComponent = {
      lastGrowthDay: 1,
      plots: [
        { id: 0, x: 14, y: 108, crop: "wheat", stage: "ripe", growth: 100, health: 100 },
        { id: 1, x: 20, y: 108, crop: "vegetables", stage: "ripe", growth: 100, health: 100 },
      ],
    };
    const lowSkill = advanceCropsDay(ripeCrops, 3, "clear", 1.0, 10, SEED);
    const highSkill = advanceCropsDay(ripeCrops, 3, "clear", 1.0, 90, SEED);
    expect(lowSkill.harvests.length).toBeGreaterThan(0);
    expect(highSkill.harvests.length).toBeGreaterThan(0);
    expect(highSkill.harvests[0]!.qty).toBeGreaterThan(lowSkill.harvests[0]!.qty);
    expect(lowSkill.harvests[0]!.good).toBe("grain");
    expect(lowSkill.crops.plots.some((plot) => plot.stage === "growing")).toBe(true);

    // No-farmer fallback is bounded and deterministic (at most one plot/day).
    let fallbackCrops = ripeCrops;
    let fallbackTotal = 0;
    for (let day = 3; day <= 30; day += 1) {
      const result = advanceCropsDay(fallbackCrops, day, "clear", 0, 0, SEED);
      expect(result.harvests.length).toBeLessThanOrEqual(1);
      fallbackTotal += result.harvests.length;
      fallbackCrops = result.crops;
    }
    expect(fallbackTotal).toBeLessThanOrEqual(28);
    expect(advanceCropsDay(ripeCrops, 3, "clear", 0, 0, SEED)).toEqual(
      advanceCropsDay(ripeCrops, 3, "clear", 0, 0, SEED),
    );
    // Growth stays bounded over a long run.
    let longCrops: TownCropsComponent = {
      lastGrowthDay: 1,
      plots: [{ id: 0, x: 14, y: 108, crop: "wheat", stage: "growing", growth: 0, health: 80 }],
    };
    for (let day = 2; day <= 40; day += 1) {
      longCrops = advanceCropsDay(longCrops, day, day % 3 === 0 ? "storm" : "rain", 0, 50, SEED).crops;
      for (const plot of longCrops.plots) {
        expect(plot.growth).toBeGreaterThanOrEqual(0);
        expect(plot.growth).toBeLessThanOrEqual(100);
        expect(plot.health).toBeGreaterThanOrEqual(CROP_HEALTH_FLOOR);
        expect(plot.health).toBeLessThanOrEqual(100);
      }
    }

    // Production: bakery input -> flour -> bread, missing input pauses safely.
    const { world, worldEid } = makeServer(6);
    const bakeryEcon = cloneEconomy(getEconomy(world, worldEid));
    bakeryEcon.workplaces.bakery = { cash: 100, stock: { bread: 0 } };
    bakeryEcon.market.stock = {};
    bakeryEcon.market.stock.grain = 10;
    const bakeryResult = runProductionForWorkplace(bakeryEcon, "bakery", 2, 50, 1);
    expect((bakeryResult.produced.bread ?? 0)).toBeGreaterThan(0);
    expect((bakeryResult.produced.flour ?? 0)).toBeGreaterThan(0);
    expect(bakeryEcon.market.stock.grain ?? 0).toBeLessThan(10);
    expect(bakeryEcon.workplaces.bakery!.stock.bread ?? 0).toBeGreaterThan(0);

    const missingInput = cloneEconomy(bakeryEcon);
    missingInput.workplaces.bakery = { cash: 100, stock: {} };
    missingInput.market.stock = {};
    const paused = runProductionForWorkplace(missingInput, "bakery", 2, 50, 1);
    expect(paused.produced).toEqual({});

    // Tavern meal recipe pauses when eggs are missing, then runs when stocked.
    const tavernEcon = cloneEconomy(getEconomy(world, worldEid));
    tavernEcon.workplaces.tavern = { cash: 100, stock: {} };
    tavernEcon.market.stock = { vegetables: 10, grain: 10 };
    const noEggs = runProductionForWorkplace(tavernEcon, "tavern", 1.5, 40, 1);
    expect(noEggs.produced.meal ?? 0).toBe(0);
    tavernEcon.market.stock.eggs = 10;
    const withEggs = runProductionForWorkplace(tavernEcon, "tavern", 1.5, 40, 1);
    expect(withEggs.produced.meal ?? 0).toBeGreaterThan(0);

    // Skill scales output for a no-input recipe (fishing).
    const fishEcon = cloneEconomy(getEconomy(world, worldEid));
    fishEcon.market.stock = {};
    fishEcon.workplaces.riverbank = { cash: 100, stock: {} };
    const lowFish = runProductionForWorkplace(cloneEconomy(fishEcon), "riverbank", 1.0, 10, 1);
    const highFish = runProductionForWorkplace(cloneEconomy(fishEcon), "riverbank", 1.0, 90, 1);
    expect(highFish.produced.fish ?? 0).toBeGreaterThan(lowFish.produced.fish ?? 0);
    expect(lowFish.produced.fish ?? 0).toBeGreaterThan(0);

    // Stable (raw producer) consumes grain and delivers eggs/milk/wool to market.
    const stableEcon = cloneEconomy(fishEcon);
    stableEcon.workplaces.stable = { cash: 100, stock: {} };
    stableEcon.market.stock = { grain: 10 };
    const stableResult = runProductionForWorkplace(stableEcon, "stable", 1.5, 50, 1);
    expect(stableResult.produced.eggs ?? 0).toBeGreaterThan(0);
    expect(stableResult.produced.milk ?? 0).toBeGreaterThan(0);
    expect(stableResult.produced.wool ?? 0).toBeGreaterThan(0);
    expect(stableEcon.market.stock.eggs ?? 0).toBeGreaterThan(0);
    expect(stableEcon.market.stock.grain ?? 0).toBeLessThan(10);

    // Recipes only exist for configured workplaces.
    expect(WORKPLACE_RECIPES["farm-field"]).toBeUndefined();
    expect(Object.keys(WORKPLACE_RECIPES)).toContain("bakery");
    expect(CROP_DEFS.wheat.good).toBe("grain");
  });

  it("restocks shops, keeps prices inside bounds, and balances bounded external trade", () => {
    const { world, worldEid } = makeServer(12);
    const base = cloneEconomy(getEconomy(world, worldEid));

    // Price adjustment: shortage raises by 1/day clamped to max; surplus lowers to min.
    const priceEcon = cloneEconomy(base);
    priceEcon.prices.grain = GOOD_DEFS.grain.basePrice;
    priceEcon.market.stock = {};
    for (const id of Object.keys(priceEcon.workplaces)) priceEcon.workplaces[id]!.stock = {};
    for (let i = 0; i < 12; i += 1) adjustPrices(priceEcon);
    const bounds = priceBounds("grain");
    expect(priceEcon.prices.grain).toBe(bounds.max);
    priceEcon.market.stock.grain = 500;
    for (let i = 0; i < 12; i += 1) adjustPrices(priceEcon);
    expect(priceEcon.prices.grain).toBe(bounds.min);
    for (const good of GOOD_IDS) {
      const b = priceBounds(good);
      expect(priceEcon.prices[good]).toBeGreaterThanOrEqual(b.min);
      expect(priceEcon.prices[good]).toBeLessThanOrEqual(b.max);
    }

    // Shop restock buys from market above the producer reserve and transfers money.
    const shopEcon = cloneEconomy(base);
    shopEcon.workplaces.shop = { cash: 100, stock: {} };
    shopEcon.market.stock = {};
    shopEcon.market.stock.vegetables = 4 + 20;
    shopEcon.market.stock.bread = 5;
    const reserveVeg = productionReserve(shopEcon, "vegetables");
    expect(reserveVeg).toBeGreaterThan(0);
    const marketCashBefore = shopEcon.market.cash;
    restockShop(shopEcon);
    expect(shopEcon.market.stock.vegetables!).toBeGreaterThanOrEqual(reserveVeg);
    expect(shopEcon.workplaces.shop!.stock.vegetables ?? 0).toBeGreaterThan(0);
    expect(shopEcon.workplaces.shop!.cash).toBeLessThan(100);
    expect(shopEcon.market.cash).toBeGreaterThan(marketCashBefore);

    // External trade: exports surplus first (funds imports), imports shortages, bounded.
    const tradeEcon = cloneEconomy(base);
    tradeEcon.treasury = 0; // isolate trade accounts
    tradeEcon.market.cash = 200;
    tradeEcon.externalBalance = 0;
    for (const id of Object.keys(tradeEcon.workplaces)) tradeEcon.workplaces[id]!.stock = {};
    tradeEcon.market.stock = {};
    tradeEcon.market.stock.grain = 120;
    const accountsBefore =
      tradeEcon.market.cash +
      tradeEcon.treasury +
      Object.values(tradeEcon.workplaces).reduce((sum, wp) => sum + wp.cash, 0) +
      tradeEcon.externalBalance;
    const trade = runExternalTrade(tradeEcon);
    expect(trade.exported.grain ?? 0).toBeGreaterThan(0);
    expect(trade.exported.grain ?? 0).toBeLessThanOrEqual(6);
    expect(tradeEcon.externalBalance).toBe(trade.importValue - trade.exportValue);
    expect(trade.importValue - trade.exportValue).toBeLessThanOrEqual(20);
    const accountsAfter =
      tradeEcon.market.cash +
      tradeEcon.treasury +
      Object.values(tradeEcon.workplaces).reduce((sum, wp) => sum + wp.cash, 0) +
      tradeEcon.externalBalance;
    expect(accountsAfter).toBe(accountsBefore);
    // Conservation including resident wallets (untouched by trade).
    expect(auditTownMoney(world)!.conserved).toBe(true);
    // Net outflow cap: trade never drains more than the configured per-day net budget.
    expect(trade.importValue - trade.exportValue).toBeLessThanOrEqual(20);
    // Imports respect per-good unit cap.
    for (const good of GOOD_IDS) {
      expect(trade.imported[good] ?? 0).toBeLessThanOrEqual(6);
      expect(trade.exported[good] ?? 0).toBeLessThanOrEqual(6);
    }

    // Shortage import when all staple stocks are empty and market has cash.
    const importEcon = cloneEconomy(base);
    importEcon.treasury = 0;
    importEcon.market.cash = 200;
    importEcon.externalBalance = 0;
    for (const id of Object.keys(importEcon.workplaces)) importEcon.workplaces[id]!.stock = {};
    importEcon.market.stock = {};
    for (const good of GOOD_IDS) importEcon.prices[good] = GOOD_DEFS[good].basePrice;
    const importResult = runExternalTrade(importEcon);
    const totalImported = Object.values(importResult.imported).reduce(
      (sum, qty) => sum + (qty ?? 0),
      0,
    );
    expect(totalImported).toBeGreaterThan(0);
    expect(importEcon.externalBalance).toBeGreaterThan(0);
    expect(importResult.importValue - importResult.exportValue).toBeLessThanOrEqual(20);
    expect(importEcon.market.cash).toBeGreaterThanOrEqual(0);
  });

  it("conserves money across a direct daily settlement with crops, production, trade and provision", () => {
    const { world, worldEid, sim } = makeServer(20);
    const initial = auditTownMoney(world)!;
    expect(initial.conserved).toBe(true);
    const statsBefore = { ...statsOf(world, worldEid) };
    // Simulate work ticks for one day for every worker role by stepping a day
    // quickly in a separate fresh world would be slower; instead run one full
    // day on this small town and verify settlement invariants.
    for (const row of residentRows(world)) {
      if (ROLE_DEFS[row.info.role].category === "worker") {
        const shift = ROLE_DEFS[row.info.role].shift;
        if (shift !== null) {
          setWorkTicks(
            world,
            row.eid,
            Math.round(((shift.endMin - shift.startMin) * TOWN_TICKS_PER_DAY) / 1440),
          );
        }
      }
    }
    const summary = settleTownDay(world, sim, 1, 2, "clear", { tick: 2400 });
    const auditAfter = auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(initial.total);
    expect(summary.wagesPaid).toBeGreaterThan(0);
    expect(summary.produced).toBeDefined();
    expect(summary.harvests.units).toBeGreaterThanOrEqual(0);
    expect(statsOf(world, worldEid).moneySupply).toBe(auditAfter.townMoney);
    const statsAfter = statsOf(world, worldEid);
    expect(statsAfter.wagesPaid - statsBefore.wagesPaid).toBe(summary.wagesPaid);
    expect(statsAfter.cropsHarvested - statsBefore.cropsHarvested).toBe(summary.harvests.units);
    expect(statsAfter.tradeImports - statsBefore.tradeImports).toBeGreaterThanOrEqual(0);
    expect(statsAfter.tradeExports - statsBefore.tradeExports).toBeGreaterThanOrEqual(0);
    expect(getEconomy(world, worldEid).lastSettledDay).toBe(2);
    for (const row of residentRows(world)) {
      expect(row.econ!.wallet).toBeGreaterThanOrEqual(0);
      expect(row.econ!.workTicksToday).toBe(0);
    }
  });

  it("snapshots and restores mid-day economy/crop/production state and continues deterministically", () => {
    const residents = 12;
    const first = makeServer(residents, { worldId: "town-econ-restore" });
    // Snapshot shortly before the day boundary so the restored continuation
    // crosses a daily settlement (crops + production + wages/trade).
    for (let i = 0; i < 2300; i += 1) first.server.step();
    // Put a field plot in a distinctive mid-growth/ripe state and a stock buffer.
    const crops = JSON.parse(JSON.stringify(getCrops(first.world, first.worldEid))) as TownCropsComponent;
    crops.plots[0] = {
      ...crops.plots[0]!,
      crop: "wheat",
      stage: "ripe",
      growth: 100,
      health: 77,
    };
    setCrops(first.world, first.worldEid, crops);
    updateEconomy(first.world, first.worldEid, (eco) => {
      // Keep all cash unchanged so the money ledger stays conserved.
      eco.workplaces.bakery!.stock = { flour: 3, bread: 5 };
      eco.workplaces.tavern!.stock = { meal: 4, ale: 2 };
      eco.market.stock.grain = (eco.market.stock.grain ?? 0) + 17;
    });
    const economyBefore = cloneEconomy(getEconomy(first.world, first.worldEid));
    const cropsBefore = JSON.parse(JSON.stringify(getCrops(first.world, first.worldEid)));
    const walletsBefore = Object.fromEntries(
      residentRows(first.world).map((row) => [row.info.id, row.econ!.wallet]),
    );
    const auditBefore = auditTownMoney(first.world)!;
    const snapshot = serializeWorld(first.world, {
      worldId: "town-econ-restore",
      gameId: "town",
    });

    const restore = () => {
      const server = new WorldServer({
        game: createTownGame({ seed: SEED, residentCount: residents, ...noAnimals }),
        worldId: "town-econ-restore",
        tickRate: 20,
        viewRadius: 0,
        snapshot: JSON.parse(JSON.stringify(snapshot)),
        logger: silentLogger(),
      });
      return { server, world: server.world, worldEid: server.world.findByKind("world")[0]! };
    };
    const restoredA = restore();
    const restoredB = restore();
    expect(cloneEconomy(getEconomy(restoredA.world, restoredA.worldEid))).toEqual(economyBefore);
    expect(getCrops(restoredA.world, restoredA.worldEid)).toEqual(cropsBefore);
    expect(auditTownMoney(restoredA.world)).toEqual(auditBefore);
    const walletsAfter = Object.fromEntries(
      residentRows(restoredA.world).map((row) => [row.info.id, row.econ!.wallet]),
    );
    expect(walletsAfter).toEqual(walletsBefore);
    // Step the restored worlds past a day boundary (settlement) and through
    // crop growth/production; both copies must remain identical and conserved.
    for (let i = 0; i < 200; i += 1) {
      restoredA.server.step();
      restoredB.server.step();
    }
    const snapA = serializeWorld(restoredA.world, { worldId: "town-econ-restore", gameId: "town" });
    const snapB = serializeWorld(restoredB.world, { worldId: "town-econ-restore", gameId: "town" });
    expect(snapA.entities).toEqual(snapB.entities);
    expect(auditTownMoney(restoredA.world)!.conserved).toBe(true);
    expect(statsOf(restoredA.world, restoredA.worldEid).moneySupply).toBe(
      auditTownMoney(restoredA.world)!.townMoney,
    );
  });

  it("identical fresh runs produce byte-identical economy/crop state", () => {
    const run = () => {
      const game = createTownGame({ seed: SEED, residentCount: 12, ...noAnimals });
      const server = new WorldServer({
        game,
        worldId: "town-econ-det",
        tickRate: 20,
        viewRadius: 0,
        logger: silentLogger(),
      });
      for (let i = 0; i < 300; i += 1) server.step();
      return serializeWorld(server.world, { worldId: "town-econ-det", gameId: "town" });
    };
    const a = run();
    const b = run();
    expect(a.entities).toEqual(b.entities);
    const worldStats = (snap: ReturnType<typeof serializeWorld>) =>
      snap.entities.find((entity) => entity.kind === "world")!.components.TownStats;
    expect(worldStats(a)).toEqual(worldStats(b));
  });

  it("offline advance is capped, deterministic, leaves TownStats unchanged, and keeps crops/money valid", () => {
    const residents = 12;
    const build = () => {
      const { world, worldEid, server } = makeServer(residents, { worldId: "town-econ-offline" });
      for (let i = 0; i < 200; i += 1) server.step();
      return { world, worldEid };
    };
    const a = build();
    const b = build();
    const statsBefore = JSON.stringify(statsOf(a.world, a.worldEid));
    const walletsBefore = residentRows(a.world).map((row) => row.econ!.wallet);
    const auditBefore = auditTownMoney(a.world)!;
    const fromTick = a.world.tick;
    const runOffline = (ctx: { world: any }, days: number) => {
      const toTick = fromTick + days * TOWN_TICKS_PER_DAY;
      ctx.world.setTick(toTick);
      advanceTownOffline(
        ctx.world,
        {
          fromTick,
          toTick,
          elapsedTicks: toTick - fromTick,
          elapsedMs: (toTick - fromTick) * 50,
          appliedMs: (toTick - fromTick) * 50,
          tickRate: 20,
        },
        SEED,
      );
    };
    runOffline(a, 100);
    runOffline(b, 100);
    expect(statsOf(a.world, a.worldEid)).toEqual(JSON.parse(statsBefore));
    expect(getCrops(a.world, a.worldEid).plots).toEqual(getCrops(b.world, b.worldEid).plots);
    expect(cloneEconomy(getEconomy(a.world, a.worldEid))).toEqual(
      cloneEconomy(getEconomy(b.world, b.worldEid)),
    );
    for (const plot of getCrops(a.world, a.worldEid).plots) {
      expect(plot.growth).toBeGreaterThanOrEqual(0);
      expect(plot.growth).toBeLessThanOrEqual(100);
      expect(plot.health).toBeGreaterThanOrEqual(CROP_HEALTH_FLOOR);
      expect(plot.health).toBeLessThanOrEqual(100);
    }
    expect(auditTownMoney(a.world)!.conserved).toBe(true);
    expect(auditTownMoney(a.world)!.townMoney).toBe(auditBefore.townMoney);
    expect(residentRows(a.world).map((row) => row.econ!.wallet)).toEqual(walletsBefore);
    // 0-day offline does not change crops/economy markers.
    const d = build();
    const cropsBeforeD = JSON.parse(
      JSON.stringify(getCrops(d.world, d.worldEid)),
    ) as TownCropsComponent;
    d.world.setTick(fromTick);
    advanceTownOffline(
      d.world,
      {
        fromTick,
        toTick: fromTick,
        elapsedTicks: 0,
        elapsedMs: 0,
        appliedMs: 0,
        tickRate: 20,
      },
      SEED,
    );
    expect(getCrops(d.world, d.worldEid).plots).toEqual(cropsBeforeD.plots);

    // Direct economy offline cap: 100 days applies exactly the same 3-day cap
    // as a 3-day jump (when skills/biological aging are held fixed).
    const econA = build();
    const econC = build();
    const capStart = econA.world.tick;
    const resA = advanceTownEconomyOffline(econA.world, SEED, capStart, capStart + 300 * TOWN_TICKS_PER_DAY);
    const resC = advanceTownEconomyOffline(econC.world, SEED, capStart, capStart + 3 * TOWN_TICKS_PER_DAY);
    expect(resA.daysApplied).toBe(3);
    expect(resC.daysApplied).toBe(3);
    expect(resA.harvests).toBe(resC.harvests);
    expect(resA.produced).toBe(resC.produced);
    expect(resA.consumed).toBe(resC.consumed);
    expect(getCrops(econA.world, econA.worldEid).plots).toEqual(
      getCrops(econC.world, econC.worldEid).plots,
    );
    const econStockA = cloneEconomy(getEconomy(econA.world, econA.worldEid));
    const econStockC = cloneEconomy(getEconomy(econC.world, econC.worldEid));
    expect(econStockA.market.stock).toEqual(econStockC.market.stock);
    expect(econStockA.households).toEqual(econStockC.households);
    expect(econStockA.externalBalance).toBe(econStockC.externalBalance);
    expect(econStockA.market.cash).toBe(econStockC.market.cash);
    expect(econStockA.treasury).toBe(econStockC.treasury);
    expect(econStockA.workplaces).toEqual(econStockC.workplaces);
    expect(auditTownMoney(econA.world)!.conserved).toBe(true);
  });

  it("stays healthy and bounded over a 30-day small-town lab run", () => {
    const result = runTownSim({
      days: 30,
      residents: 12,
      wildlife: 0,
      domestic: 0,
      seed: SEED,
      sampleEvery: TOWN_TICKS_PER_DAY,
    });
    const summary = result.summary;
    expect(summary.invariants.ok).toBe(true);
    expect(summary.invariants.invalidEconomy).toBe(0);
    expect(summary.invariants.invalidCrops).toBe(0);
    expect(summary.economy.conserved).toBe(true);
    expect(summary.economy.moneySupply).toBeGreaterThan(0);
    expect(summary.economy.moneySupply).toBeLessThanOrEqual(summary.economy.initialMoney * 1.5);
    expect(summary.economy.accounts.external).toBeLessThan(summary.economy.initialMoney);
    expect(summary.economy.wallets.min).toBeGreaterThanOrEqual(0);
    expect(summary.economy.priceIndex).toBeGreaterThanOrEqual(0.5);
    expect(summary.economy.priceIndex).toBeLessThanOrEqual(1.6);
    for (const good of GOOD_IDS) {
      const bounds = priceBounds(good);
      expect(summary.economy.prices[good]).toBeGreaterThanOrEqual(bounds.min);
      expect(summary.economy.prices[good]).toBeLessThanOrEqual(bounds.max);
      expect(Number.isFinite(summary.economy.stocks[good])).toBe(true);
      expect(summary.economy.stocks[good]).toBeGreaterThanOrEqual(0);
    }
    const s = summary.stats;
    expect(s.wagesPaid).toBeGreaterThan(0);
    expect(s.goodsProduced).toBeGreaterThan(0);
    expect(s.cropsHarvested).toBeGreaterThan(0);
    expect(s.mealsHome).toBeGreaterThan(0);
    expect(s.goodsConsumed).toBeGreaterThan(0);
    expect(s.mealsRelief).toBeLessThan(s.goodsConsumed * 0.6);
    expect(s.tradeImports + s.tradeExports).toBeGreaterThan(0);
    const eco = summary.economy;
    expect(eco.crops.plots).toBe(CROP_PLOT_COUNT);
    expect(eco.crops.growing + eco.crops.ripe + eco.crops.fallow).toBe(CROP_PLOT_COUNT);
    expect(summary.needs.avg.hunger).toBeGreaterThan(30);
    expect(summary.emotions.avg.joy).toBeGreaterThan(25);
    expect(summary.residentLifecycle.missingWorkerRoles).toEqual([]);
    expect(summary.snapshotBytes).toBeGreaterThan(0);
    expect(summary.snapshotBytes).toBeLessThan(350_000);
    expect(summary.msPerTick).toBeLessThan(10);
  }, 90_000);
});
