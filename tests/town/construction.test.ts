import { afterEach, describe, expect, it, vi } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import * as town from "../../games/town/index.js";

const SEED = town.DEFAULT_TOWN_SEED;
const NO_ANIMALS = { wildlifeCount: 0, domesticCount: 0 };

function makeServer(options: { residents?: number; worldId?: string; snapshot?: any } = {}) {
  const game = town.createTownGame({
    seed: SEED,
    residentCount: options.residents ?? 50,
    ...NO_ANIMALS,
  });
  const sim = town.getTownSim(game)!;
  const events: Array<{
    name: string;
    payload?: any;
    scope?: string;
    tick: number;
  }> = [];
  const server = new WorldServer({
    game,
    worldId: options.worldId ?? "town-construction-test",
    tickRate: 20,
    viewRadius: town.TOWN_DEFAULT_VIEW_RADIUS,
    ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
    logger: silentLogger(),
    onGameEvent: (event) => {
      events.push({
        name: event.name,
        payload: event.payload,
        scope: event.scope,
        tick: event.tick,
      });
    },
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { game, sim, server, world, worldEid, events };
}

function residentRows(world: any) {
  const rows: Array<{ eid: number; info: town.ResidentInfoComponent }> = [];
  for (const eid of world.query(town.ResidentInfo) as number[]) {
    const info = world.getComponent(eid, town.ResidentInfo);
    if (info !== undefined) rows.push({ eid, info });
  }
  rows.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  return rows;
}

function setResidentHome(world: any, eid: number, homeId: string) {
  const info = world.getComponent(eid, town.ResidentInfo)!;
  const household = town.homeHouseholdNumber(homeId);
  world.setComponent(eid, town.ResidentInfo, { ...info, homeId, household });
  const family = world.getComponent(eid, town.ResidentFamily);
  if (family !== undefined) {
    world.setComponent(eid, town.ResidentFamily, { ...family, homeId });
  }
}

function overcrowd(world: any, count = 5) {
  const rows = residentRows(world);
  for (const row of rows.slice(0, count)) setResidentHome(world, row.eid, "home-01");
}

function constructionOf(world: any, worldEid: number): town.TownConstructionComponent {
  return world.getComponent(worldEid, town.TownConstruction)!;
}

function setSiteNearlyComplete(world: any, worldEid: number) {
  const construction = constructionOf(world, worldEid);
  const site = construction.sites[0]!;
  const sites = [
    {
      ...site,
      laborDone: Math.max(0, site.laborRequired - 1),
      builderIds: site.builderIds.slice(0, 1),
    },
    ...construction.sites.slice(1),
  ];
  world.setComponent(worldEid, town.TownConstruction, { ...construction, sites });
  return sites[0]!;
}

function forceBuilderPresent(
  world: any,
  worldEid: number,
  site: town.ConstructionSite,
  activity: "building" | "sleeping" = "building",
) {
  const rows = residentRows(world);
  const builder = rows.find((row) => row.info.id === site.builderIds[0])!;
  const tx = site.door.x + 0.5;
  const ty = site.door.y + 0.5;
  world.setTransform(builder.eid, { x: tx, y: ty, space: town.TOWN_SPACE });
  world.setComponent(builder.eid, town.ResidentState, {
    activity,
    goal: activity === "building" ? "build" : "sleep",
    placeId: site.id,
    brain: "bt",
    indoor: false,
  });
  return builder;
}

function completeHouseDirect(scenario: ReturnType<typeof makeServer>, day = 1) {
  const { sim, world, worldEid } = scenario;
  let result = town.evaluateConstructionDemand(world, sim, day);
  if (!result.started) throw new Error(`house did not start: ${result.reason}`);
  const site = setSiteNearlyComplete(world, worldEid);
  forceBuilderPresent(world, worldEid, site);
  const clock = town.clockForTick(town.tickForMinute(day, 430));
  world.setTick(town.tickForMinute(day, 430));
  world.setComponent(worldEid, town.TownClock, clock);
  town.advanceConstruction(world, sim);
  return { site, result };
}

function setScenarioFamily(
  world: any,
  row: { eid: number; info: town.ResidentInfoComponent },
  patch: {
    spouseId?: string | null;
    courtshipPartnerId?: string | null;
    parentIds?: string[];
    childrenIds?: string[];
    minor?: boolean;
  },
) {
  const info = world.getComponent(row.eid, town.ResidentInfo)!;
  world.setComponent(row.eid, town.ResidentInfo, {
    ...info,
    ageGroup: patch.minor ? "child" : "adult",
  });
  world.setComponent(row.eid, town.ResidentFamily, {
    spouseId: patch.spouseId ?? null,
    marriageTick: null,
    widowed: false,
    courtshipPartnerId: patch.courtshipPartnerId ?? null,
    courtshipStartTick: null,
    parentIds: patch.parentIds ?? [],
    childrenIds: patch.childrenIds ?? [],
    homeId: info.homeId,
  });
  const lifecycle = world.getComponent(row.eid, town.ResidentLifecycle);
  if (lifecycle !== undefined) {
    world.setComponent(row.eid, town.ResidentLifecycle, {
      ...lifecycle,
      lifeStage: patch.minor ? "child" : "adult",
    });
  }
}

function runMoverScenario(
  suffix: string,
  count: number,
  setup: (
    scenario: ReturnType<typeof makeServer>,
    occupants: ReturnType<typeof residentRows>,
    allRows: ReturnType<typeof residentRows>,
  ) => void,
) {
  const scenario = makeServer({ residents: 50, worldId: `town-construction-edge-${suffix}` });
  const { world } = scenario;
  const rows = residentRows(world);
  const occupants = rows.slice(0, count);
  const occupantIds = new Set(occupants.map((row) => row.info.id));
  for (const row of rows) {
    if (!occupantIds.has(row.info.id) && row.info.homeId === "home-01") {
      setResidentHome(world, row.eid, "home-02");
    }
  }
  for (const row of occupants) setResidentHome(world, row.eid, "home-01");
  for (const row of occupants) setScenarioFamily(world, row, {});
  setup(scenario, occupants, rows);
  // Ensure every occupant family homeId reflects any setup-time moves.
  for (const row of occupants) {
    const info = world.getComponent(row.eid, town.ResidentInfo)!;
    const family = world.getComponent(row.eid, town.ResidentFamily);
    if (family !== undefined && family.homeId !== info.homeId) {
      world.setComponent(row.eid, town.ResidentFamily, { ...family, homeId: info.homeId });
    }
  }
  const beforeRows = residentRows(world);
  const beforeById = new Map(beforeRows.map((row) => [row.info.id, row.info.homeId]));
  completeHouseDirect(scenario);
  const afterRows = residentRows(world);
  const movers = afterRows.filter((row) => row.info.homeId === "home-19");
  const old = afterRows.filter((row) => row.info.homeId === "home-01");
  return { scenario, beforeRows, beforeById, afterRows, movers, old };
}

function worldStage(world: any, eid: number): string {
  const lifecycle = world.getComponent(eid, town.ResidentLifecycle);
  if (lifecycle !== undefined) return lifecycle.lifeStage;
  return world.getComponent(eid, town.ResidentInfo)?.ageGroup ?? "adult";
}

function pantryGoodsTotal(economy: town.TownEconomyComponent): number {
  let total = 0;
  for (const pantry of Object.values(economy.households)) {
    for (const qty of Object.values(pantry.stock)) {
      if (typeof qty === "number" && Number.isFinite(qty)) total += qty;
    }
  }
  return total;
}

afterEach(() => {
  delete process.env.TOWN_TICKS_PER_DAY;
  vi.resetModules();
});

describe("town NPC construction pipeline (house)", () => {
  it("does not start construction when housing demand is low", () => {
    const { server, world, worldEid, sim, events } = makeServer({ residents: 12 });
    for (let i = 0; i < 760; i += 1) server.step();
    const construction = constructionOf(world, worldEid);
    expect(construction.lastDemandDay).toBe(1);
    expect(construction.sites).toHaveLength(0);
    expect(construction.totalStarted).toBe(0);
    expect(sim.map.buildings).toHaveLength(33);
    expect(town.summarizeTownInteriors(world)!.homes).toBe(18);
    expect(events.filter((e) => e.name === "mapDelta")).toHaveLength(0);
    expect(
      events.filter(
        (e) => e.name === "town-event" && e.payload?.kind === "construction",
      ),
    ).toHaveLength(0);
  });

  it("starts on low bed headroom even without overcrowding and upgrades legacy snapshots missing TownConstruction", () => {
    const headroom = makeServer({ residents: 72, worldId: "town-construction-headroom" });
    const demand = town.evaluateHousingDemand(headroom.world);
    expect(demand.overcrowded).toBe(0);
    expect(demand.full).toBe(18);
    expect(demand.headroom).toBeLessThanOrEqual(
      town.CONSTRUCTION_DEFS.house.demand.headroomThreshold,
    );
    const result = town.evaluateConstructionDemand(headroom.world, headroom.sim, 1);
    expect(result.started).toBe(true);
    expect(result.site!.id).toBe("home-19");

    const source = makeServer({ residents: 12, worldId: "town-construction-legacy" });
    const snapshot = JSON.parse(
      JSON.stringify(
        serializeWorld(source.world, {
          worldId: "town-construction-legacy-snapshot",
          gameId: "town",
        }),
      ),
    );
    const worldSnapshot = snapshot.entities.find((entity: any) => entity.kind === "world");
    delete worldSnapshot.components.TownConstruction;
    const restored = makeServer({
      residents: 12,
      worldId: "town-construction-legacy-snapshot",
      snapshot,
    });
    restored.server.step();
    expect(constructionOf(restored.world, restored.worldEid)).toEqual({
      nextHomeNumber: 19,
      lastDemandDay: 0,
      lastStartDay: 0,
      totalStarted: 0,
      totalCompleted: 0,
      sites: [],
      completed: [],
    });
    expect(restored.sim.map.buildings).toHaveLength(33);
  });

  it("starts one valid reachable house site at 07:00 when overcrowded, clears forage, emits delta and prefers carpenters", () => {
    const { server, world, worldEid, sim, events } = makeServer({ residents: 50 });
    const baseline = town.generateTownMap(SEED);
    overcrowd(world, 5);
    let started = false;
    for (let i = 0; i < 820 && !started; i += 1) {
      server.step();
      started = constructionOf(world, worldEid).sites.length > 0;
    }
    expect(started).toBe(true);
    const construction = constructionOf(world, worldEid);
    expect(construction.totalStarted).toBe(1);
    expect(construction.lastStartDay).toBe(1);
    expect(construction.sites).toHaveLength(1);
    const site = construction.sites[0]!;
    expect(site.id).toBe("home-19");
    expect(site.kind).toBe("house");
    expect(site.name).toBe("New Home 19");
    expect(site.zh).toBe("新居 19");
    expect(site.w).toBe(town.CONSTRUCTION_DEFS.house.footprint.w);
    expect(site.h).toBe(town.CONSTRUCTION_DEFS.house.footprint.h);
    expect(site.laborRequired).toBe(town.CONSTRUCTION_DEFS.house.laborRequired);
    expect(site.laborDone).toBe(0);
    expect(site.laborCoins).toBe(town.CONSTRUCTION_DEFS.house.laborCoins);
    expect(site.timberCost).toBe(town.CONSTRUCTION_DEFS.house.timberCost);
    expect(site.materialCoins).toBe(
      site.timberCost * town.marketPrice(world.getComponent(worldEid, town.TownEconomy)!, "timber"),
    );

    // Footprint was clear grass/meadow, avoids baseline buildings/POIs/crops/spawn.
    const baselineBlocked = new Set<number>();
    for (const building of baseline.buildings) {
      for (let yy = building.y; yy < building.y + building.h; yy += 1) {
        for (let xx = building.x; xx < building.x + building.w; xx += 1) {
          baselineBlocked.add(yy * baseline.width + xx);
        }
      }
      baselineBlocked.add(building.door.y * baseline.width + building.door.x);
    }
    for (const poi of baseline.pois) baselineBlocked.add(poi.y * baseline.width + poi.x);
    const crops = world.getComponent(worldEid, town.TownCrops)!;
    for (const plot of crops.plots) baselineBlocked.add(plot.y * baseline.width + plot.x);
    baselineBlocked.add(baseline.spawn.y * baseline.width + baseline.spawn.x);
    let doorInside = false;
    let approach: { x: number; y: number } | null = null;
    const eco = world.getComponent(worldEid, town.TownEcology)!;
    for (let yy = site.y; yy < site.y + site.h; yy += 1) {
      for (let xx = site.x; xx < site.x + site.w; xx += 1) {
        const tile = yy * baseline.width + xx;
        const baseCode = baseline.tiles[tile]!;
        expect([town.TILE_GRASS, town.TILE_MEADOW]).toContain(baseCode);
        expect(baselineBlocked.has(tile)).toBe(false);
        expect(eco.plantBiomass[tile]).toBe(0);
        if (xx === site.door.x && yy === site.door.y) {
          doorInside = true;
          expect(sim.map.tiles[tile]).toBe(town.TILE_DOOR);
        } else {
          expect(sim.map.tiles[tile]).toBe(town.TILE_BUILDING);
        }
      }
    }
    expect(doorInside).toBe(true);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = site.door.x + dx;
      const ny = site.door.y + dy;
      const inFootprint =
        nx >= site.x && nx < site.x + site.w && ny >= site.y && ny < site.y + site.h;
      if (!inFootprint && town.isWalkableTile(sim.map, nx, ny)) {
        approach = { x: nx, y: ny };
        break;
      }
    }
    expect(approach).not.toBeNull();
    const spawnTile = sim.map.spawn.y * sim.map.width + sim.map.spawn.x;
    const doorTile = site.door.y * sim.map.width + site.door.x;
    expect(sim.pathfinder.findPath(spawnTile, doorTile)).not.toBeNull();
    const interiorTile = (site.y + 1) * sim.map.width + (site.x + 1);
    expect(sim.pathfinder.findPath(spawnTile, interiorTile)).toBeNull();

    // Map building/place are construction type with stable id.
    const mapBuilding = sim.map.buildings.find((b) => b.id === site.id)!;
    expect(mapBuilding.type).toBe("construction");
    expect(mapBuilding.name).toBe("New Home 19");
    expect(mapBuilding.door).toEqual(site.door);
    const place = sim.places.get(site.id)!;
    expect(place.kind).toBe("building");
    expect(place.type).toBe("construction");

    // Builders: carpenters preferred, deterministic living assignment.
    expect(site.builderIds.length).toBeGreaterThanOrEqual(1);
    expect(site.builderIds.length).toBeLessThanOrEqual(town.CONSTRUCTION_DEFS.house.maxBuilders);
    const rows = residentRows(world);
    const builders = site.builderIds.map((id) => rows.find((row) => row.info.id === id)!);
    expect(builders.every((row) => row !== undefined)).toBe(true);
    expect(builders.every((row) => row.info.role === "carpenter")).toBe(true);

    // Event + mapDelta contract.
    const startEvent = events.find(
      (e) =>
        e.name === "town-event" &&
        e.payload?.kind === "construction" &&
        e.payload?.phase === "started",
    );
    expect(startEvent).toBeDefined();
    expect(startEvent!.payload).toMatchObject({
      phase: "started",
      id: "home-19",
      homeId: "home-19",
      structureKind: "house",
      laborRequired: site.laborRequired,
      builderIds: site.builderIds,
    });
    expect(startEvent!.payload.builderNames).toHaveLength(site.builderIds.length);
    expect(startEvent!.payload.tile).toBe(doorTile);
    const startDelta = events.find((e) => e.name === "mapDelta")!.payload;
    expect(startDelta.tiles).toHaveLength(site.w * site.h);
    expect(startDelta.buildings).toHaveLength(1);
    expect(startDelta.buildings[0]).toMatchObject({
      id: "home-19",
      type: "construction",
      name: "New Home 19",
      x: site.x,
      y: site.y,
      w: site.w,
      h: site.h,
      door: site.door,
    });
    expect(startDelta.places).toHaveLength(1);
    expect(startDelta.places[0]).toMatchObject({
      id: "home-19",
      kind: "building",
      type: "construction",
      name: "New Home 19",
    });
    expect(startDelta.interiors).toEqual([]);
    expect(town.auditTownMoney(world)!.conserved).toBe(true);

    // No duplicate start on the same day.
    for (let i = 0; i < 80; i += 1) server.step();
    expect(constructionOf(world, worldEid).totalStarted).toBe(1);
  });

  it("pays house costs with conserved treasury -> market/carpentry transfers and blocks when resources are insufficient", () => {
    const scenario = makeServer({ residents: 50 });
    const { sim, world, worldEid, events } = scenario;
    overcrowd(world, 5);
    const economyBefore = structuredClone(world.getComponent(worldEid, town.TownEconomy)!);
    const auditBefore = town.auditTownMoney(world)!;
    const result = town.evaluateConstructionDemand(world, sim, 1);
    expect(result.started).toBe(true);
    const site = result.site!;
    const economyAfter = world.getComponent(worldEid, town.TownEconomy)!;
    const auditAfter = town.auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);
    expect(auditAfter.townMoney).toBe(auditBefore.townMoney);
    expect(economyAfter.market.stock.timber).toBe(
      economyBefore.market.stock.timber! - site.timberCost,
    );
    expect(economyAfter.treasury).toBe(economyBefore.treasury - site.laborCoins - site.materialCoins);
    expect(economyAfter.market.cash).toBe(economyBefore.market.cash + site.materialCoins);
    expect(economyAfter.workplaces["carpentry"]!.cash).toBe(
      economyBefore.workplaces["carpentry"]!.cash + site.laborCoins,
    );
    for (const id of Object.keys(economyBefore.workplaces)) {
      if (id === "carpentry") continue;
      expect(economyAfter.workplaces[id]!.cash).toBe(economyBefore.workplaces[id]!.cash);
    }
    expect(pantryGoodsTotal(economyAfter)).toBe(pantryGoodsTotal(economyBefore));
    expect(events.filter((e) => e.name === "mapDelta")).toHaveLength(0);

    // Same-day repeated evaluation is a no-op.
    expect(town.evaluateConstructionDemand(world, sim, 1).reason).toBe("already_evaluated");
    // Active site blocks a concurrent second start.
    expect(town.evaluateConstructionDemand(world, sim, 2).reason).toBe("site_active");

    // Insufficient treasury: no start, no event, day recorded.
    const poor = makeServer({ residents: 50, worldId: "town-construction-poor" });
    overcrowd(poor.world, 5);
    const poorEconomy = structuredClone(poor.world.getComponent(poor.worldEid, town.TownEconomy)!);
    const removed = poorEconomy.treasury;
    poorEconomy.treasury = 0;
    poorEconomy.externalBalance += removed;
    poor.world.setComponent(poor.worldEid, town.TownEconomy, poorEconomy);
    const poorResult = town.evaluateConstructionDemand(poor.world, poor.sim, 1);
    expect(poorResult.started).toBe(false);
    expect(poorResult.reason).toBe("insufficient_resources");
    expect(constructionOf(poor.world, poor.worldEid).sites).toHaveLength(0);
    expect(constructionOf(poor.world, poor.worldEid).lastDemandDay).toBe(1);
    expect(poor.events.filter((e) => e.name === "mapDelta")).toHaveLength(0);
    expect(town.auditTownMoney(poor.world)!.conserved).toBe(true);
    // Restoring treasury allows start on the next day evaluation.
    const richEconomy = structuredClone(poor.world.getComponent(poor.worldEid, town.TownEconomy)!);
    richEconomy.externalBalance -= 800;
    richEconomy.treasury = 800;
    poor.world.setComponent(poor.worldEid, town.TownEconomy, richEconomy);
    expect(town.evaluateConstructionDemand(poor.world, poor.sim, 2).started).toBe(true);

    // Insufficient timber above production reserve: blocked until reserve+cost available.
    const timberPoor = makeServer({ residents: 50, worldId: "town-construction-timber" });
    overcrowd(timberPoor.world, 5);
    const tpEconomy = structuredClone(
      timberPoor.world.getComponent(timberPoor.worldEid, town.TownEconomy)!,
    );
    const reserve = town.productionReserve(tpEconomy, "timber");
    const need = town.CONSTRUCTION_DEFS.house.timberCost + reserve;
    tpEconomy.market.stock.timber = need - 1;
    timberPoor.world.setComponent(timberPoor.worldEid, town.TownEconomy, tpEconomy);
    expect(town.evaluateConstructionDemand(timberPoor.world, timberPoor.sim, 1).reason).toBe(
      "insufficient_resources",
    );
    const tpReady = structuredClone(
      timberPoor.world.getComponent(timberPoor.worldEid, town.TownEconomy)!,
    );
    tpReady.market.stock.timber = need;
    timberPoor.world.setComponent(timberPoor.worldEid, town.TownEconomy, tpReady);
    const timberStart = town.evaluateConstructionDemand(timberPoor.world, timberPoor.sim, 2);
    expect(timberStart.started).toBe(true);
    expect(
      timberPoor.world.getComponent(timberPoor.worldEid, town.TownEconomy)!.market.stock.timber,
    ).toBe(reserve);
  });

  it("moves builders physically to the site, pauses outside work hours or without builders, and completes with household move/interior/delta", () => {
    const { server, world, worldEid, sim, events } = makeServer({ residents: 50 });
    overcrowd(world, 5);
    let started = false;
    for (let i = 0; i < 820 && !started; i += 1) {
      server.step();
      started = constructionOf(world, worldEid).sites.length > 0;
    }
    expect(started).toBe(true);
    const site = constructionOf(world, worldEid).sites[0]!;
    let sawBuildActivity = false;
    let sawBuilderAwayFromSite = false;
    let completed = false;
    let beforeFinal: { homes: Map<string, string>; economy: town.TownEconomyComponent } | null = null;
    for (let i = 0; i < 1600 && !completed; i += 1) {
      const constructionNow = constructionOf(world, worldEid);
      const activeSite = constructionNow.sites[0];
      if (activeSite !== undefined && activeSite.laborDone >= activeSite.laborRequired - 2) {
        beforeFinal = {
          homes: new Map(
            residentRows(world).map((row) => [row.info.id, row.info.homeId]),
          ),
          economy: structuredClone(world.getComponent(worldEid, town.TownEconomy)!),
        };
      }
      server.step();
      for (const builderId of site.builderIds) {
        const row = residentRows(world).find((entry) => entry.info.id === builderId);
        if (!row) continue;
        const state = world.getComponent(row.eid, town.ResidentState)!;
        if (state.activity === "building") {
          sawBuildActivity = true;
          expect(state.goal).toBe("build");
          expect(state.placeId).toBe(site.id);
          expect(state.indoor).toBe(false);
        } else if (state.goal === "build" && state.activity === "commuting") {
          sawBuilderAwayFromSite = true;
        }
      }
      completed = constructionOf(world, worldEid).completed.length > 0;
    }
    expect(sawBuildActivity).toBe(true);
    expect(sawBuilderAwayFromSite || completed).toBe(true);
    expect(completed).toBe(true);
    const constructionAfter = constructionOf(world, worldEid);
    expect(constructionAfter.sites).toHaveLength(0);
    expect(constructionAfter.completed).toHaveLength(1);
    expect(constructionAfter.totalCompleted).toBe(1);
    expect(constructionAfter.nextHomeNumber).toBe(20);
    const completedHouse = constructionAfter.completed[0]!;
    expect(completedHouse).toMatchObject({
      id: "home-19",
      kind: "house",
      type: "home",
      name: "New Home 19",
      zh: "新居 19",
    });
    const mapHome = sim.map.buildings.find((b) => b.id === "home-19")!;
    expect(mapHome.type).toBe("home");
    expect(sim.places.get("home-19")!.type).toBe("home");
    expect(world.hasComponent(worldEid, town.TownInteriors)).toBe(true);
    const interiors = world.getComponent(worldEid, town.TownInteriors)!;
    expect(interiors.buildings["home-19"]).toBeDefined();
    expect(interiors.buildings["home-19"]!.tier).toBe(1);
    expect(town.homeCapacity(world, "home-19")).toBe(4);
    expect(town.interiorDefForWorld(world, "home-19")).toMatchObject({
      id: "home-19",
      type: "home",
      name: "New Home 19",
      zh: "新居 19",
      access: "private",
      capacity: 4,
      layoutId: "home-tier-1",
    });
    const summary = town.summarizeTownInteriors(world)!;
    expect(summary.buildings).toBe(34);
    expect(summary.homes).toBe(19);
    expect(town.allHomeIds(world)).toContain("home-19");

    // Household move: whole household if it fits, all update info/family/household.
    const afterRows = residentRows(world);
    const movers = afterRows.filter((row) => row.info.homeId === "home-19");
    expect(movers.length).toBeGreaterThan(0);
    expect(movers.length).toBeLessThanOrEqual(4);
    const oldHomes = new Set(
      movers.map((row) =>
        beforeFinal !== null ? beforeFinal.homes.get(row.info.id) ?? "": row.info.homeId,
      ),
    );
    expect(oldHomes.size).toBe(1);
    const oldHomeId = [...oldHomes][0]!;
    if (beforeFinal !== null) {
      const oldOccupants = [...beforeFinal.homes.entries()]
        .filter(([, homeId]) => homeId === oldHomeId)
        .map(([id]) => id);
      if (oldOccupants.length <= 4) {
        expect(movers.map((row) => row.info.id).sort()).toEqual(oldOccupants.sort());
        expect(afterRows.some((row) => row.info.homeId === oldHomeId)).toBe(false);
      }
    }
    for (const mover of movers) {
      expect(mover.info.household).toBe(19);
      const family = world.getComponent(mover.eid, town.ResidentFamily)!;
      expect(family.homeId).toBe("home-19");
      const memory = world.getComponent(mover.eid, town.ResidentMemory);
      expect(
        memory?.memories.some((entry) => entry.summary === "Moved into New Home 19"),
      ).toBe(true);
    }
    expect(beforeFinal).not.toBeNull();
    expect(pantryGoodsTotal(world.getComponent(worldEid, town.TownEconomy)!)).toBe(
      pantryGoodsTotal(beforeFinal!.economy),
    );
    expect(town.auditTownMoney(world)!.conserved).toBe(true);

    // Completion events + mapDelta payload.
    const constructionEvents = events.filter(
      (e) => e.name === "town-event" && e.payload?.kind === "construction",
    );
    expect(constructionEvents.map((e) => e.payload.phase)).toEqual(
      expect.arrayContaining(["started", "halfway", "completed"]),
    );
    const completedEvent = constructionEvents.find((e) => e.payload?.phase === "completed")!;
    expect(completedEvent.payload).toMatchObject({
      id: "home-19",
      homeId: "home-19",
      structureKind: "house",
      tile: site.door.y * sim.map.width + site.door.x,
      completedDay: 1,
    });
    const housingMoveEvent = events.find(
      (e) =>
        e.name === "town-event" &&
        e.payload?.kind === "housing" &&
        e.payload?.homeId === "home-19",
    );
    expect(housingMoveEvent).toBeDefined();
    const deltas = events.filter((e) => e.name === "mapDelta");
    const completeDelta = deltas.at(-1)!.payload;
    expect(completeDelta.tiles).toHaveLength(site.w * site.h);
    expect(
      completeDelta.tiles.find((tile: any) => tile.x === site.door.x && tile.y === site.door.y),
    ).toMatchObject({ code: town.TILE_DOOR });
    expect(
      completeDelta.tiles.filter((tile: any) => tile.code === town.TILE_BUILDING),
    ).toHaveLength(site.w * site.h - 1);
    expect(completeDelta.buildings[0]).toMatchObject({ id: "home-19", type: "home" });
    expect(completeDelta.places[0]).toMatchObject({
      id: "home-19",
      kind: "building",
      type: "home",
      name: "New Home 19",
      door: site.door,
      tileX: site.door.x,
      tileY: site.door.y,
    });
    expect(completeDelta.interiors).toHaveLength(1);
    expect(completeDelta.interiors[0]).toMatchObject({
      id: "home-19",
      buildingId: "home-19",
      type: "home",
      name: "New Home 19",
      zh: "新居 19",
      access: "private",
      capacity: 4,
      layout: "home-tier-1",
      door: site.door,
    });
    expect(completeDelta.interiors[0].tierLayouts).toEqual([
      "home-tier-1",
      "home-tier-2",
      "home-tier-3",
    ]);

    // Pause semantics are enforced even if a builder state is forced.
    const pauseScenario = makeServer({ residents: 50, worldId: "town-construction-pause" });
    overcrowd(pauseScenario.world, 5);
    const start = town.evaluateConstructionDemand(
      pauseScenario.world,
      pauseScenario.sim,
      1,
    );
    expect(start.started).toBe(true);
    const pauseSite = start.site!;
    forceBuilderPresent(pauseScenario.world, pauseScenario.worldEid, pauseSite);
    const clockDay = town.clockForTick(town.tickForMinute(1, 430));
    pauseScenario.world.setTick(town.tickForMinute(1, 430));
    pauseScenario.world.setComponent(pauseScenario.worldEid, town.TownClock, clockDay);
    town.advanceConstruction(pauseScenario.world, pauseScenario.sim);
    const progressed = constructionOf(pauseScenario.world, pauseScenario.worldEid).sites[0]!;
    expect(progressed.laborDone).toBeGreaterThan(0);
    // Night: no progress.
    pauseScenario.world.setComponent(
      pauseScenario.worldEid,
      town.TownClock,
      town.clockForTick(town.tickForMinute(1, 22 * 60)),
    );
    town.advanceConstruction(pauseScenario.world, pauseScenario.sim);
    expect(constructionOf(pauseScenario.world, pauseScenario.worldEid).sites[0]!.laborDone).toBe(
      progressed.laborDone,
    );
    // Daytime but sleeping builder: no progress.
    pauseScenario.world.setComponent(pauseScenario.worldEid, town.TownClock, clockDay);
    const currentSite = constructionOf(pauseScenario.world, pauseScenario.worldEid).sites[0]!;
    forceBuilderPresent(pauseScenario.world, pauseScenario.worldEid, currentSite, "sleeping");
    town.advanceConstruction(pauseScenario.world, pauseScenario.sim);
    expect(constructionOf(pauseScenario.world, pauseScenario.worldEid).sites[0]!.laborDone).toBe(
      progressed.laborDone,
    );
  }, 30000);

  it("completes a house with exact pantry transfer, records movers, and starts the next house as home-20", () => {
    const scenario = makeServer({ residents: 50, worldId: "town-construction-pantry" });
    const { sim, world, worldEid } = scenario;
    overcrowd(world, 5);
    const start = town.evaluateConstructionDemand(world, sim, 1);
    expect(start.started).toBe(true);
    const site = start.site!;
    setSiteNearlyComplete(world, worldEid);
    forceBuilderPresent(world, worldEid, constructionOf(world, worldEid).sites[0]!);
    world.setTick(town.tickForMinute(1, 430));
    world.setComponent(worldEid, town.TownClock, town.clockForTick(town.tickForMinute(1, 430)));
    const beforeRows = residentRows(world);
    const beforeEconomy = structuredClone(world.getComponent(worldEid, town.TownEconomy)!);
    town.advanceConstruction(world, sim);
    expect(constructionOf(world, worldEid).completed).toHaveLength(1);
    const afterRows = residentRows(world);
    const movers = afterRows.filter((row) => row.info.homeId === "home-19");
    expect(movers.length).toBeGreaterThan(0);
    expect(movers.length).toBeLessThanOrEqual(4);
    const oldHome = beforeRows.find((row) => row.info.id === movers[0]!.info.id)!.info.homeId;
    expect(oldHome).not.toBe("home-19");
    const oldTotalOccupants = beforeRows.filter((row) => row.info.homeId === oldHome).length;
    const oldPantryBefore = beforeEconomy.households[oldHome];
    const afterEconomy = world.getComponent(worldEid, town.TownEconomy)!;
    if (oldTotalOccupants <= 4) {
      expect(oldPantryBefore).toBeDefined();
      expect(afterEconomy.households[oldHome]).toBeUndefined();
      expect(afterEconomy.households["home-19"]).toEqual(oldPantryBefore);
    }
    expect(pantryGoodsTotal(afterEconomy)).toBe(pantryGoodsTotal(beforeEconomy));
    expect(town.auditTownMoney(world)!.conserved).toBe(true);

    // Second house needs demand + timber/resources again and gets next stable id.
    const eco2 = structuredClone(world.getComponent(worldEid, town.TownEconomy)!);
    eco2.market.stock.timber = (eco2.market.stock.timber ?? 0) + 8;
    world.setComponent(worldEid, town.TownEconomy, eco2);
    for (const row of afterRows.slice(0, 5)) setResidentHome(world, row.eid, "home-02");
    const second = town.evaluateConstructionDemand(world, sim, 2);
    expect(second.started).toBe(true);
    expect(second.site!.id).toBe("home-20");
    expect(second.site!.name).toBe("New Home 20");
    expect(second.site!.zh).toBe("新居 20");
    expect(constructionOf(world, worldEid).nextHomeNumber).toBe(21);
    expect(sim.map.buildings.some((b) => b.id === "home-19" && b.type === "home")).toBe(true);
    expect(sim.map.buildings.some((b) => b.id === "home-20" && b.type === "construction")).toBe(
      true,
    );
  });

  it("restores active-site and completed-house snapshots, syncs map/interiors/content, freezes sites offline, and stays deterministic", () => {
    const active = makeServer({ residents: 50, worldId: "town-construction-active" });
    overcrowd(active.world, 5);
    let started = false;
    for (let i = 0; i < 820 && !started; i += 1) {
      active.server.step();
      started = constructionOf(active.world, active.worldEid).sites.length > 0;
    }
    expect(started).toBe(true);
    for (let i = 0; i < 12; i += 1) active.server.step();
    const activeSnapshot = JSON.parse(
      JSON.stringify(
        serializeWorld(active.world, { worldId: "town-construction-restored", gameId: "town" }),
      ),
    );
    const worldEntitySnap = activeSnapshot.entities.find((e: any) => e.kind === "world");
    expect(worldEntitySnap.components.TownConstruction).toBeDefined();
    expect(activeSnapshot.entities.some((e: any) => e.components?.TownConstruction !== undefined)).toBe(
      true,
    );

    const restoreA = makeServer({
      residents: 50,
      worldId: "town-construction-restored",
      snapshot: JSON.parse(JSON.stringify(activeSnapshot)),
    });
    const restoreB = makeServer({
      residents: 50,
      worldId: "town-construction-restored",
      snapshot: JSON.parse(JSON.stringify(activeSnapshot)),
    });
    const restoreOffline = makeServer({
      residents: 50,
      worldId: "town-construction-restored",
      snapshot: JSON.parse(JSON.stringify(activeSnapshot)),
    });
    // Offline freezes an active site exactly (no labor/completion/payment/stats/events).
    const offlineFrom = restoreOffline.world.tick;
    const offlineTo = offlineFrom + 5 * town.TOWN_TICKS_PER_DAY;
    const constructionBeforeOffline = structuredClone(
      constructionOf(restoreOffline.world, restoreOffline.worldEid),
    );
    const statsBeforeOffline = structuredClone(
      restoreOffline.world.getComponent(restoreOffline.worldEid, town.TownStats),
    );
    const auditBeforeOffline = town.auditTownMoney(restoreOffline.world)!;
    restoreOffline.world.setTick(offlineTo);
    town.advanceTownOffline(
      restoreOffline.world,
      {
        fromTick: offlineFrom,
        toTick: offlineTo,
        elapsedTicks: offlineTo - offlineFrom,
        elapsedMs: (offlineTo - offlineFrom) * 50,
        appliedMs: (offlineTo - offlineFrom) * 50,
        tickRate: 20,
      },
      SEED,
    );
    expect(constructionOf(restoreOffline.world, restoreOffline.worldEid)).toEqual(
      constructionBeforeOffline,
    );
    expect(constructionOf(restoreOffline.world, restoreOffline.worldEid).sites).toHaveLength(1);
    expect(constructionOf(restoreOffline.world, restoreOffline.worldEid).sites[0]!.laborDone).toBe(
      constructionBeforeOffline.sites[0]!.laborDone,
    );
    expect(constructionOf(restoreOffline.world, restoreOffline.worldEid).completed).toEqual([]);
    expect(restoreOffline.world.getComponent(restoreOffline.worldEid, town.TownStats)).toEqual(
      statsBeforeOffline,
    );
    expect(town.auditTownMoney(restoreOffline.world)!.conserved).toBe(true);
    expect(town.auditTownMoney(restoreOffline.world)!.total).toBe(auditBeforeOffline.total);
    expect(restoreOffline.events).toHaveLength(0);
    // Next online tick reapplies restored site to the fresh map closure.
    restoreOffline.server.step();
    expect(restoreOffline.sim.map.buildings.find((b) => b.id === "home-19")!.type).toBe(
      "construction",
    );
    expect(restoreOffline.sim.places.get("home-19")!.type).toBe("construction");

    // Twin restored worlds evolve deterministically to completion and sync maps.
    restoreA.server.step();
    restoreB.server.step();
    expect(restoreA.sim.map.buildings.find((b) => b.id === "home-19")!.type).toBe("construction");
    expect(restoreA.sim.places.get("home-19")!.type).toBe("construction");
    restoreA.sim.map.buildings.find((b) => b.id === "home-19");
    let restoredCompleted = false;
    for (let i = 0; i < 260 && !restoredCompleted; i += 1) {
      restoreA.server.step();
      restoreB.server.step();
      restoredCompleted = constructionOf(restoreA.world, restoreA.worldEid).completed.length > 0;
    }
    expect(restoredCompleted).toBe(true);
    expect(constructionOf(restoreA.world, restoreA.worldEid)).toEqual(
      constructionOf(restoreB.world, restoreB.worldEid),
    );
    expect(restoreA.sim.map.buildings.map((b) => [b.id, b.type, b.name])).toEqual(
      restoreB.sim.map.buildings.map((b) => [b.id, b.type, b.name]),
    );

    // Completed-house snapshot restore: map/interiors/content restored on join + first tick.
    const completedSnapshot = JSON.parse(
      JSON.stringify(
        serializeWorld(restoreA.world, {
          worldId: "town-construction-completed",
          gameId: "town",
        }),
      ),
    );
    const restoredHouse = makeServer({
      residents: 50,
      worldId: "town-construction-completed",
      snapshot: completedSnapshot,
    });
    const conn = {
      id: "construction-observer",
      sent: [] as string[],
      send(raw: string) {
        this.sent.push(raw);
      },
      close() {},
    };
    restoredHouse.server.attachConnection(conn);
    restoredHouse.server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "construction-observer" }),
    );
    restoredHouse.server.step();
    const messages = conn.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
    const events = messages.flatMap((m) => (m.type === "state" && Array.isArray(m.events) ? m.events : []));
    const mapEvent = events.find((e) => e.name === "map");
    const contentEvent = events.find((e) => e.name === "content");
    expect(mapEvent).toBeDefined();
    expect(contentEvent).toBeDefined();
    expect(
      mapEvent.payload.buildings.find((b: any) => b.id === "home-19"),
    ).toMatchObject({ id: "home-19", type: "home", name: "New Home 19" });
    expect(
      contentEvent.payload.places.find((p: any) => p.id === "home-19"),
    ).toMatchObject({ id: "home-19", kind: "building", type: "home" });
    expect(
      contentEvent.payload.interiors.find((i: any) => i.id === "home-19"),
    ).toMatchObject({
      id: "home-19",
      buildingId: "home-19",
      type: "home",
      name: "New Home 19",
      zh: "新居 19",
      access: "private",
      capacity: 4,
      layout: "home-tier-1",
    });
    expect(contentEvent.payload.constructionDefs).toHaveLength(1);
    expect(contentEvent.payload.constructionDefs[0]).toMatchObject({
      id: "house",
      kind: "house",
      timberCost: town.CONSTRUCTION_DEFS.house.timberCost,
      laborCoins: town.CONSTRUCTION_DEFS.house.laborCoins,
      laborRequired: town.CONSTRUCTION_DEFS.house.laborRequired,
      maxBuilders: town.CONSTRUCTION_DEFS.house.maxBuilders,
      footprint: { w: 5, h: 4 },
      demand: town.CONSTRUCTION_DEFS.house.demand,
    });
    const restoredWorldEid = restoredHouse.world.findByKind("world")[0]!;
    expect(restoredHouse.sim.map.buildings.find((b) => b.id === "home-19")!.type).toBe("home");
    expect(restoredHouse.world.getComponent(restoredWorldEid, town.TownConstruction)!.completed).toHaveLength(1);
    expect(
      restoredHouse.world.getComponent(restoredWorldEid, town.TownInteriors)!.buildings["home-19"],
    ).toBeDefined();
    expect(restoredHouse.world.getComponent(restoredWorldEid, town.TownConstruction)!.sites).toHaveLength(0);
  }, 30000);

  it("applies mapDelta to map copies and categorizes construction history events", () => {
    const source = makeServer({ residents: 50, worldId: "town-construction-delta" });
    overcrowd(source.world, 5);
    const start = town.evaluateConstructionDemand(source.world, source.sim, 1);
    expect(start.started).toBe(true);
    const startDelta = town.buildConstructionStartDelta(source.sim, start.site!);
    const copy = town.generateTownMap(SEED);
    const originalBuildings = copy.buildings.length;
    town.applyTownMapDelta(copy, startDelta);
    expect(copy.buildings).toHaveLength(originalBuildings + 1);
    expect(copy.buildings.find((b) => b.id === "home-19")!.type).toBe("construction");
    expect(copy.places.some((p) => p.id === "home-19" && p.type === "construction")).toBe(true);
    expect(
      copy.tiles[start.site!.door.y * copy.width + start.site!.door.x],
    ).toBe(town.TILE_DOOR);
    expect(town.categorizeTownHistoryEvent("town-event", "construction")).toBe(
      "construction",
    );
    expect(startDelta.places[0]).toMatchObject({
      tileX: start.site!.door.x,
      tileY: start.site!.door.y,
    });
    const deltaNotification = {
      name: "mapDelta",
      scope: "broadcast" as const,
      tick: 1,
      payload: startDelta,
    };
    const historyEvent = town.buildTownHistoryEvent(
      deltaNotification,
      town.TOWN_TICKS_PER_DAY,
    );
    expect(historyEvent).toMatchObject({
      type: "event",
      tick: 1,
      name: "mapDelta",
      kind: "construction",
      category: "construction",
      text: "地图更新",
    });
    expect(historyEvent!.data).toEqual(startDelta);
    const completedStructure: town.CompletedStructure = {
      id: "home-19",
      kind: "house",
      type: "home",
      name: "New Home 19",
      zh: "新居 19",
      x: start.site!.x,
      y: start.site!.y,
      w: start.site!.w,
      h: start.site!.h,
      door: { ...start.site!.door },
      completedDay: 1,
    };
    const sourceConstruction = constructionOf(source.world, source.worldEid);
    source.world.setComponent(source.worldEid, town.TownConstruction, {
      ...sourceConstruction,
      sites: [],
      completed: [completedStructure],
    });
    town.syncConstructionMap(source.world, source.sim);
    const completeDelta = town.buildConstructionCompleteDelta(
      source.sim,
      completedStructure,
    );
    // Complete delta carries footprint tiles and is idempotent even without start delta.
    expect(completeDelta.tiles).toHaveLength(start.site!.w * start.site!.h);
    const completeOnly = town.generateTownMap(SEED);
    town.applyTownMapDelta(completeOnly, completeDelta);
    town.applyTownMapDelta(completeOnly, completeDelta);
    expect(completeOnly.buildings.filter((b) => b.id === "home-19")).toHaveLength(1);
    expect(completeOnly.buildings.find((b) => b.id === "home-19")!.type).toBe("home");
    expect(completeOnly.places.filter((p) => p.id === "home-19")).toHaveLength(1);
    const doorTile = start.site!.door.y * completeOnly.width + start.site!.door.x;
    expect(completeOnly.tiles[doorTile]).toBe(town.TILE_DOOR);
  });

  it("prioritizes overcrowded homes, moves one cohesive family, splits pantry stock conservatively and creates home-19 pantry", () => {
    const scenario = makeServer({ residents: 50, worldId: "town-construction-cohesion" });
    const { sim, world, worldEid } = scenario;
    const rows = residentRows(world);
    const familyIds = rows.slice(0, 8);
    const ids = familyIds.map((row) => row.info.id);
    for (const row of rows) {
      if (row.info.homeId === "home-01" && !ids.includes(row.info.id)) {
        setResidentHome(world, row.eid, "home-02");
      }
    }
    for (const row of familyIds) setResidentHome(world, row.eid, "home-01");
    const [a0, a1, c0, c1, b0, b1, d0, d1] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const writeFamily = (
      id: string,
      patch: {
        spouseId: string | null;
        parentIds: string[];
        childrenIds: string[];
        minor: boolean;
      },
    ) => {
      const row = familyIds.find((entry) => entry.info.id === id)!;
      const currentInfo = world.getComponent(row.eid, town.ResidentInfo)!;
      world.setComponent(row.eid, town.ResidentInfo, {
        ...currentInfo,
        ageGroup: patch.minor ? "child" : "adult",
      });
      world.setComponent(row.eid, town.ResidentFamily, {
        spouseId: patch.spouseId,
        marriageTick: null,
        widowed: false,
        courtshipPartnerId: null,
        courtshipStartTick: null,
        parentIds: patch.parentIds,
        childrenIds: patch.childrenIds,
        homeId: "home-01",
      });
      const lifecycle = world.getComponent(row.eid, town.ResidentLifecycle);
      if (lifecycle !== undefined) {
        world.setComponent(row.eid, town.ResidentLifecycle, {
          ...lifecycle,
          lifeStage: patch.minor ? "child" : "adult",
        });
      }
    };
    writeFamily(a0, { spouseId: a1, parentIds: [], childrenIds: [c0, c1], minor: false });
    writeFamily(a1, { spouseId: a0, parentIds: [], childrenIds: [c0, c1], minor: false });
    writeFamily(c0, { spouseId: null, parentIds: [a0, a1], childrenIds: [], minor: true });
    writeFamily(c1, { spouseId: null, parentIds: [a0, a1], childrenIds: [], minor: true });
    writeFamily(b0, { spouseId: b1, parentIds: [], childrenIds: [d0, d1], minor: false });
    writeFamily(b1, { spouseId: b0, parentIds: [], childrenIds: [d0, d1], minor: false });
    writeFamily(d0, { spouseId: null, parentIds: [b0, b1], childrenIds: [], minor: true });
    writeFamily(d1, { spouseId: null, parentIds: [b0, b1], childrenIds: [], minor: true });

    const economy = structuredClone(world.getComponent(worldEid, town.TownEconomy)!);
    economy.households["home-01"] = { stock: { bread: 7, eggs: 3, grain: 1 } };
    world.setComponent(worldEid, town.TownEconomy, economy);
    const goodsBefore = pantryGoodsTotal(economy);
    const auditBefore = town.auditTownMoney(world)!;

    const start = town.evaluateConstructionDemand(world, sim, 1);
    expect(start.reason).toBe("started");
    expect(start.started).toBe(true);
    setSiteNearlyComplete(world, worldEid);
    const site = constructionOf(world, worldEid).sites[0]!;
    forceBuilderPresent(world, worldEid, site);
    world.setTick(town.tickForMinute(1, 430));
    world.setComponent(worldEid, town.TownClock, town.clockForTick(town.tickForMinute(1, 430)));
    town.advanceConstruction(world, sim);

    expect(constructionOf(world, worldEid).completed).toHaveLength(1);
    const after = residentRows(world);
    const movers = after.filter((row) => row.info.homeId === "home-19");
    expect(movers).toHaveLength(4);
    const moverIds = new Set(movers.map((row) => row.info.id));
    const movedFamilyA = [a0, a1, c0, c1].every((id) => moverIds.has(id));
    const movedFamilyB = [b0, b1, d0, d1].every((id) => moverIds.has(id));
    expect(movedFamilyA || movedFamilyB).toBe(true);
    expect(after.filter((row) => row.info.homeId === "home-01")).toHaveLength(4);
    expect(after.filter((row) => row.info.homeId === "home-01").length).toBeLessThanOrEqual(
      town.homeCapacity(world, "home-01"),
    );
    for (const row of after) {
      const family = world.getComponent(row.eid, town.ResidentFamily)!;
      expect(family.homeId).toBe(row.info.homeId);
      if (family.spouseId !== null) {
        const spouse = after.find((entry) => entry.info.id === family.spouseId);
        if (spouse !== undefined) expect(spouse.info.homeId).toBe(row.info.homeId);
      }
      const stage = world.getComponent(row.eid, town.ResidentLifecycle)?.lifeStage ?? row.info.ageGroup;
      if (
        (row.info.homeId === "home-01" || row.info.homeId === "home-19") &&
        (stage === "child" || stage === "teen")
      ) {
        const parents = family.parentIds
          .map((id) => after.find((entry) => entry.info.id === id))
          .filter((entry): entry is { eid: number; info: town.ResidentInfoComponent } => entry !== undefined);
        expect(parents.some((parent) => parent.info.homeId === row.info.homeId)).toBe(true);
      }
    }
    for (const mover of movers) {
      expect(mover.info.household).toBe(19);
      const memory = world.getComponent(mover.eid, town.ResidentMemory);
      expect(memory?.memories.some((entry) => entry.summary === "Moved into New Home 19")).toBe(
        true,
      );
    }
    const economyAfter = world.getComponent(worldEid, town.TownEconomy)!;
    expect(economyAfter.households["home-19"]).toBeDefined();
    expect(economyAfter.households["home-01"]).toBeDefined();
    expect(economyAfter.households["home-19"]!.stock).toEqual({ bread: 3, eggs: 1 });
    expect(economyAfter.households["home-01"]!.stock).toEqual({ bread: 4, eggs: 2, grain: 1 });
    expect(pantryGoodsTotal(economyAfter)).toBe(goodsBefore);
    const auditAfter = town.auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);
  });

  it("triggers on density above 3 residents per home, is bounded after a new home, and clears footprint forage capacity", () => {
    const baselineForage = makeServer({ residents: 50, worldId: "town-construction-forage" });
    const beforeForage = structuredClone(
      baselineForage.world.getComponent(baselineForage.worldEid, town.TownForage)!,
    );
    const baselineMap = town.generateTownMap(SEED);
    overcrowd(baselineForage.world, 5);
    const started = town.evaluateConstructionDemand(
      baselineForage.world,
      baselineForage.sim,
      1,
    );
    expect(started.started).toBe(true);
    const site = started.site!;
    const footprintTiles: number[] = [];
    for (let yy = site.y; yy < site.y + site.h; yy += 1) {
      for (let xx = site.x; xx < site.x + site.w; xx += 1) {
        footprintTiles.push(yy * baselineMap.width + xx);
      }
    }
    const biomeCounts = new Map<town.ForageBiome, number>();
    for (const tile of footprintTiles) {
      const biome = town.forageBiomeAtTile(baselineMap, tile);
      expect(biome).not.toBeNull();
      biomeCounts.set(biome!, (biomeCounts.get(biome!) ?? 0) + 1);
    }
    const afterForage = baselineForage.world.getComponent(
      baselineForage.worldEid,
      town.TownForage,
    )!;
    const afterEco = baselineForage.world.getComponent(
      baselineForage.worldEid,
      town.TownEcology,
    )!;
    for (const [biome, count] of biomeCounts) {
      expect(afterForage.biomes[biome]!.capacity).toBe(
        Math.max(
          0,
          town.roundTownQuantity(
            beforeForage.biomes[biome]!.capacity - count * town.FORAGE_BIOME_DENSITY[biome],
          ),
        ),
      );
      expect(afterForage.biomes[biome]!.biomass).toBeLessThanOrEqual(
        afterForage.biomes[biome]!.capacity,
      );
    }
    for (const tile of footprintTiles) expect(afterEco.plantBiomass[tile]).toBe(0);
    // Repeated map sync must not double-decrement forage capacity.
    town.syncConstructionMap(baselineForage.world, baselineForage.sim);
    town.syncConstructionMap(baselineForage.world, baselineForage.sim);
    expect(
      baselineForage.world.getComponent(baselineForage.worldEid, town.TownForage),
    ).toEqual(afterForage);

    const d54 = makeServer({ residents: 54, worldId: "town-construction-density-54" });
    const demand54 = town.evaluateHousingDemand(d54.world);
    expect(demand54.density).toBe(false);
    expect(demand54.densityLimit).toBe(54);
    expect(town.evaluateConstructionDemand(d54.world, d54.sim, 1).reason).toBe("no_need");

    const d55 = makeServer({ residents: 55, worldId: "town-construction-density-55" });
    const demand55 = town.evaluateHousingDemand(d55.world);
    expect(demand55.density).toBe(true);
    expect(demand55.headroom).toBeGreaterThan(0);
    expect(demand55.overcrowded).toBe(0);
    const start55 = town.evaluateConstructionDemand(d55.world, d55.sim, 1);
    expect(start55.started).toBe(true);
    expect(start55.site!.id).toBe("home-19");
    // Complete it, then density threshold rises to 57 and demand clears.
    const d55Site = constructionOf(d55.world, d55.worldEid).sites[0]!;
    d55.world.setComponent(d55.worldEid, town.TownConstruction, {
      ...constructionOf(d55.world, d55.worldEid),
      sites: [{ ...d55Site, laborRequired: 1, laborDone: 0, builderIds: [d55Site.builderIds[0]!] }],
    });
    const builder = residentRows(d55.world).find(
      (row) => row.info.id === d55Site.builderIds[0],
    )!;
    d55.world.setTransform(builder.eid, {
      x: d55Site.door.x + 0.5,
      y: d55Site.door.y + 0.5,
      space: town.TOWN_SPACE,
    });
    d55.world.setComponent(builder.eid, town.ResidentState, {
      activity: "building",
      goal: "build",
      placeId: d55Site.id,
      brain: "bt",
      indoor: false,
    });
    d55.world.setTick(town.tickForMinute(1, 430));
    d55.world.setComponent(
      d55.worldEid,
      town.TownClock,
      town.clockForTick(town.tickForMinute(1, 430)),
    );
    town.advanceConstruction(d55.world, d55.sim);
    expect(constructionOf(d55.world, d55.worldEid).completed).toHaveLength(1);
    const demandAfter = town.evaluateHousingDemand(d55.world);
    expect(demandAfter.homes).toBe(19);
    expect(demandAfter.density).toBe(false);
    expect(demandAfter.densityLimit).toBe(57);
    expect(town.evaluateConstructionDemand(d55.world, d55.sim, 2).reason).toBe("no_need");
  });

  it("imports the missing timber kit only under density pressure when treasury can pay, conserving money, and still blocks without funds", () => {
    const scenario = makeServer({ residents: 55, worldId: "town-construction-import" });
    const { sim, world, worldEid } = scenario;
    const before = structuredClone(world.getComponent(worldEid, town.TownEconomy)!);
    before.market.stock.timber = 0;
    world.setComponent(worldEid, town.TownEconomy, before);
    const auditBefore = town.auditTownMoney(world)!;
    const reserve = town.productionReserve(before, "timber");
    const importTimber = reserve + town.CONSTRUCTION_DEFS.house.timberCost;
    const importCoins = importTimber * town.wholesalePrice(before, "timber");
    const result = town.evaluateConstructionDemand(world, sim, 1);
    expect(result.started).toBe(true);
    const site = result.site!;
    const after = world.getComponent(worldEid, town.TownEconomy)!;
    expect(after.market.stock.timber).toBe(reserve);
    expect(after.treasury).toBe(
      before.treasury - site.laborCoins - site.materialCoins - importCoins,
    );
    expect(after.market.cash).toBe(before.market.cash + site.materialCoins);
    expect(after.workplaces["carpentry"]!.cash).toBe(
      before.workplaces["carpentry"]!.cash + site.laborCoins,
    );
    expect(after.externalBalance).toBe(before.externalBalance + importCoins);
    const auditAfter = town.auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);

    const poor = makeServer({ residents: 55, worldId: "town-construction-import-poor" });
    const poorEconomy = structuredClone(
      poor.world.getComponent(poor.worldEid, town.TownEconomy)!,
    );
    poorEconomy.market.stock.timber = 0;
    const removed = poorEconomy.treasury;
    poorEconomy.treasury = 0;
    poorEconomy.externalBalance += removed;
    poor.world.setComponent(poor.worldEid, town.TownEconomy, poorEconomy);
    const poorResult = town.evaluateConstructionDemand(poor.world, poor.sim, 1);
    expect(poorResult.started).toBe(false);
    expect(poorResult.reason).toBe("insufficient_resources");
    expect(constructionOf(poor.world, poor.worldEid).sites).toHaveLength(0);
    expect(poor.events.filter((e) => e.name === "mapDelta")).toHaveLength(0);
    expect(town.auditTownMoney(poor.world)!.conserved).toBe(true);
  });

  it("accepts completed dynamic homes in AI/controller validation, observations and preference weighting, but rejects active sites", () => {
    const scenario = makeServer({ residents: 12, worldId: "town-construction-ai" });
    const { world, sim, worldEid } = scenario;
    const completed: town.CompletedStructure = {
      id: "home-19",
      kind: "house",
      type: "home",
      name: "New Home 19",
      zh: "新居 19",
      x: 73,
      y: 64,
      w: 5,
      h: 4,
      door: { x: 73, y: 64 },
      completedDay: 1,
    };
    const active: town.ConstructionSite = {
      id: "home-20",
      kind: "house",
      name: "New Home 20",
      zh: "新居 20",
      x: 80,
      y: 64,
      w: 5,
      h: 4,
      door: { x: 80, y: 64 },
      startedDay: 2,
      laborRequired: town.CONSTRUCTION_DEFS.house.laborRequired,
      laborDone: 0,
      builderIds: [],
      laborCoins: 20,
      materialCoins: 8,
      timberCost: 4,
    };
    world.setComponent(worldEid, town.TownConstruction, {
      ...constructionOf(world, worldEid),
      nextHomeNumber: 21,
      completed: [completed],
      sites: [active],
    });
    town.syncConstructionMap(world, sim);
    const row = residentRows(world)[0]!;
    setResidentHome(world, row.eid, "home-19");
    world.setComponent(row.eid, town.ResidentState, {
      activity: "resting",
      goal: "rest",
      placeId: "home-19",
      brain: "ai",
      indoor: true,
    });
    expect(town.homeCapacity(world, "home-19")).toBe(4);
    expect(town.homeIdList()).toHaveLength(18);
    expect(town.homeIdList(world)).toContain("home-19");
    expect(town.homeIdList(world)).not.toContain("home-20");
    expect(town.interiorDefForWorld(world, "home-19")?.type).toBe("home");
    expect(town.interiorDefForWorld(world, "home-20")).toBeUndefined();

    expect(town.validateDecisionTarget(world, { action: "go_to", target: "home-19" })).toEqual({
      ok: true,
    });
    expect(town.validateDecisionTarget(world, { action: "go_to", target: "home-20" })).toEqual({
      ok: false,
      error: "unknown_target",
    });
    expect(
      town.applyAiDecision(
        world,
        row.eid,
        { action: "go_to", target: "home-19", reason: "rest" },
        { tick: world.tick, ttlTicks: 100 },
      ),
    ).toBe(true);
    expect(
      town.applyAiDecision(
        world,
        row.eid,
        { action: "go_to", target: "home-20", reason: "visit site" },
        { tick: world.tick, ttlTicks: 100 },
      ),
    ).toBe(false);

    const observation = town.buildObservation(world, row.eid)!;
    expect(observation.validPlaces).toContain("home-19");
    expect(observation.validPlaces).not.toContain("home-20");
    expect(observation.interiors.current).toMatchObject({
      buildingId: "home-19",
      type: "home",
      access: "private",
    });

    const prefs = world.getComponent(row.eid, town.ResidentPreferences)!;
    const homebody = { ...prefs, trait: "homebody" as const };
    expect(town.isIndoorPlaceId("home-19")).toBe(true);
    expect(town.isIndoorPlaceId("home-20", { constructionSiteIds: ["home-20"] })).toBe(false);
    const completedHomeWeight = town.residentPlaceWeight("home-19", homebody, {
      kind: "leisure",
      weather: "clear",
      homePlaceId: "home-19",
    });
    const pondWeight = town.residentPlaceWeight("pond", homebody, {
      kind: "leisure",
      weather: "clear",
      homePlaceId: "home-19",
    });
    expect(completedHomeWeight).toBeGreaterThan(pondWeight);
    const outdoorsy = { ...prefs, trait: "outdoorsy" as const };
    const siteOutdoorWeight = town.residentPlaceWeight("home-20", outdoorsy, {
      kind: "leisure",
      weather: "clear",
      homePlaceId: "home-19",
      constructionSiteIds: ["home-20"],
    });
    const siteIndoorWeight = town.residentPlaceWeight("home-20", outdoorsy, {
      kind: "leisure",
      weather: "clear",
      homePlaceId: "home-19",
    });
    expect(siteOutdoorWeight).toBeGreaterThan(siteIndoorWeight);
  });

  it("handles nuclear5, single-parent+4, orphan5 and two-nuclear5 overcrowded homes without bypassing home-01", () => {
    // 1) Nuclear family of 5 (2 parents + 3 minor children): one parent + all 3 children move.
    const nuclear = runMoverScenario("nuclear5", 5, (scenario, occupants) => {
      const ids = occupants.map((row) => row.info.id);
      const [p1, p2, c1, c2, c3] = ids as [string, string, string, string, string];
      const { world } = scenario;
      setScenarioFamily(world, occupants[0]!, { spouseId: p2, childrenIds: [c1, c2, c3] });
      setScenarioFamily(world, occupants[1]!, { spouseId: p1, childrenIds: [c1, c2, c3] });
      for (const index of [2, 3, 4]) {
        setScenarioFamily(world, occupants[index]!, { parentIds: [p1, p2], minor: true });
      }
    });
    expect(nuclear.movers).toHaveLength(4);
    expect(nuclear.old).toHaveLength(1);
    expect(nuclear.old.length).toBeLessThanOrEqual(4);
    expect(nuclear.movers.every((row) => nuclear.beforeById.get(row.info.id) === "home-01")).toBe(
      true,
    );
    // One parent moved with all 3 children; every moved minor has a moved parent.
    const moverIds = new Set(nuclear.movers.map((row) => row.info.id));
    const movedChildren = nuclear.movers.filter(
      (row) => worldStage(nuclear.scenario.world, row.eid) !== "adult",
    );
    expect(movedChildren).toHaveLength(3);
    for (const child of movedChildren) {
      const family = nuclear.scenario.world.getComponent(child.eid, town.ResidentFamily)!;
      expect(family.parentIds.some((id) => moverIds.has(id))).toBe(true);
    }
    expect(nuclear.old.some((row) => moverIds.has(row.info.id))).toBe(false);
    expect(worldStage(nuclear.scenario.world, nuclear.old[0]!.eid)).toBe("adult");
    // Mover family links updated consistently.
    for (const mover of nuclear.movers) {
      expect(mover.info.household).toBe(19);
      expect(nuclear.scenario.world.getComponent(mover.eid, town.ResidentFamily)!.homeId).toBe(
        "home-19",
      );
    }

    // 2) Single parent + 4 minor children (> capacity): deterministic sibling cohort fallback,
    // old home stays safe and relieved (parent remains, no minor left without a parent).
    const single = runMoverScenario("single-parent4", 5, (scenario, occupants) => {
      const ids = occupants.map((row) => row.info.id);
      const parent = ids[0]!;
      const children = ids.slice(1);
      const { world } = scenario;
      setScenarioFamily(world, occupants[0]!, { childrenIds: children });
      for (let index = 1; index < 5; index += 1) {
        setScenarioFamily(world, occupants[index]!, { parentIds: [parent], minor: true });
      }
    });
    expect(single.movers.length).toBeGreaterThan(0);
    expect(single.movers.length).toBeLessThanOrEqual(4);
    expect(single.old.length).toBeLessThanOrEqual(4);
    expect(single.movers.every((row) => single.beforeById.get(row.info.id) === "home-01")).toBe(
      true,
    );
    expect(single.old).toHaveLength(1);
    expect(worldStage(single.scenario.world, single.old[0]!.eid)).toBe("adult");

    // 3) Five orphan minors (no in-home parents): up to 4 minor cohort moves from home-01.
    const orphans = runMoverScenario("orphans5", 5, (scenario, occupants) => {
      for (const row of occupants) {
        setScenarioFamily(scenario.world, row, { minor: true });
      }
    });
    expect(orphans.movers).toHaveLength(4);
    expect(orphans.old).toHaveLength(1);
    expect(orphans.movers.every((row) => orphans.beforeById.get(row.info.id) === "home-01")).toBe(
      true,
    );

    // 4) Two nuclear families of 5 in one home (10 residents): moves 4 from one family,
    // reducing old occupancy by the maximum possible capacity; every remaining minor is safe.
    const twoFamiliesSetup = (
      scenario: ReturnType<typeof makeServer>,
      occupants: ReturnType<typeof residentRows>,
    ) => {
      const ids = occupants.map((row) => row.info.id);
      const { world } = scenario;
      for (const offset of [0, 5]) {
        const p1 = ids[offset]!;
        const p2 = ids[offset + 1]!;
        const children = [ids[offset + 2]!, ids[offset + 3]!, ids[offset + 4]!];
        setScenarioFamily(world, occupants[offset]!, { spouseId: p2, childrenIds: children });
        setScenarioFamily(world, occupants[offset + 1]!, { spouseId: p1, childrenIds: children });
        for (const childOffset of [offset + 2, offset + 3, offset + 4]) {
          setScenarioFamily(world, occupants[childOffset]!, {
            parentIds: [p1, p2],
            minor: true,
          });
        }
      }
    };
    const twoFamiliesA = runMoverScenario("two-nuclear5-a", 10, twoFamiliesSetup);
    const twoFamiliesB = runMoverScenario("two-nuclear5-b", 10, twoFamiliesSetup);
    expect(twoFamiliesA.movers).toHaveLength(4);
    expect(twoFamiliesA.old).toHaveLength(6);
    expect(twoFamiliesA.beforeRows.filter((row) => row.info.homeId === "home-01")).toHaveLength(
      10,
    );
    expect(twoFamiliesA.movers.every((row) => twoFamiliesA.beforeById.get(row.info.id) === "home-01")).toBe(
      true,
    );
    expect(twoFamiliesA.movers.map((row) => row.info.id)).toEqual(
      twoFamiliesB.movers.map((row) => row.info.id),
    );
    expect(twoFamiliesA.old.map((row) => row.info.id)).toEqual(
      twoFamiliesB.old.map((row) => row.info.id),
    );
    for (const minor of twoFamiliesA.old.filter(
      (row) => worldStage(twoFamiliesA.scenario.world, row.eid) !== "adult",
    )) {
      const beforeFamily = twoFamiliesA.scenario.world.getComponent(minor.eid, town.ResidentFamily)!;
      const remainingIds = new Set(twoFamiliesA.old.map((row) => row.info.id));
      expect(beforeFamily.parentIds.some((id) => remainingIds.has(id))).toBe(true);
    }
  });

  it("keeps spouse/courtship pairs intact when capacity permits and prioritizes home-01 over home-04", () => {
    // Spouse pair + courtship pair + 3 singles in one overcrowded home.
    const pairs = runMoverScenario("pairs", 7, (scenario, occupants) => {
      const ids = occupants.map((row) => row.info.id);
      const [s1, s2, c1, c2] = ids as [string, string, string, string];
      const { world } = scenario;
      setScenarioFamily(world, occupants[0]!, { spouseId: s2 });
      setScenarioFamily(world, occupants[1]!, { spouseId: s1 });
      setScenarioFamily(world, occupants[2]!, { courtshipPartnerId: c2 });
      setScenarioFamily(world, occupants[3]!, { courtshipPartnerId: c1 });
    });
    const moverIds = new Set(pairs.movers.map((row) => row.info.id));
    const oldIds = new Set(pairs.old.map((row) => row.info.id));
    const ids = pairs.beforeRows.slice(0, 7).map((row) => row.info.id);
    expect(pairs.movers).toHaveLength(4);
    expect(pairs.old.length).toBeLessThanOrEqual(4);
    expect(moverIds.has(ids[0]!) && moverIds.has(ids[1]!)).toBe(true);
    expect(moverIds.has(ids[0]!) === moverIds.has(ids[1]!)).toBe(true);
    expect(moverIds.has(ids[2]!) === moverIds.has(ids[3]!)).toBe(true);
    expect(oldIds.has(ids[0]!) === oldIds.has(ids[1]!)).toBe(true);
    expect(oldIds.has(ids[2]!) === oldIds.has(ids[3]!)).toBe(true);

    // Two overcrowded homes (home-01 and home-04, both nuclear5): choose home-01 deterministically.
    const twoHomes = runMoverScenario("two-homes", 5, (scenario, occupants, allRows) => {
      const { world } = scenario;
      const occupantIds = new Set(occupants.map((row) => row.info.id));
      const extra = allRows
        .filter((row) => !occupantIds.has(row.info.id))
        .slice(0, 5);
      const extraIds = new Set(extra.map((row) => row.info.id));
      for (const row of allRows) {
        if (
          !occupantIds.has(row.info.id) &&
          !extraIds.has(row.info.id) &&
          row.info.homeId === "home-04"
        ) {
          setResidentHome(world, row.eid, "home-02");
        }
      }
      for (const row of extra) setResidentHome(world, row.eid, "home-04");
      const setupNuclear = (
        rows: ReturnType<typeof residentRows>,
        homeId: string,
      ) => {
        const ids = rows.map((row) => row.info.id);
        const [p1, p2, c1, c2, c3] = ids as [string, string, string, string, string];
        setScenarioFamily(world, rows[0]!, { spouseId: p2, childrenIds: [c1, c2, c3] });
        setScenarioFamily(world, rows[1]!, { spouseId: p1, childrenIds: [c1, c2, c3] });
        for (const index of [2, 3, 4]) {
          setScenarioFamily(world, rows[index]!, { parentIds: [p1, p2], minor: true });
        }
        for (const row of rows) {
          const info = world.getComponent(row.eid, town.ResidentInfo)!;
          const family = world.getComponent(row.eid, town.ResidentFamily)!;
          world.setComponent(row.eid, town.ResidentFamily, { ...family, homeId });
          void info;
        }
      };
      setupNuclear(occupants, "home-01");
      setupNuclear(extra, "home-04");
    });
    expect(twoHomes.movers).toHaveLength(4);
    expect(twoHomes.movers.every((row) => twoHomes.beforeById.get(row.info.id) === "home-01")).toBe(
      true,
    );
    expect(twoHomes.old).toHaveLength(1);
    expect(twoHomes.old.length).toBeLessThanOrEqual(4);
    const home04Occupants = twoHomes.afterRows.filter((row) => row.info.homeId === "home-04");
    expect(home04Occupants).toHaveLength(5);
  });

  it("excludes active construction sites from non-builder brain destination selection while keeping builder branch", () => {
    const scenario = makeServer({ residents: 50, worldId: "town-construction-brain" });
    const { sim, world, worldEid } = scenario;
    overcrowd(world, 5);
    const start = town.evaluateConstructionDemand(world, sim, 1);
    expect(start.started).toBe(true);
    const site = start.site!;
    expect(site.id).toBe("home-19");
    const rows = residentRows(world);
    const builders = new Set(site.builderIds);
    const nonBuilders = rows.filter((row) => !builders.has(row.info.id));
    const target = nonBuilders[0]!;
    const friend = nonBuilders[1]!;
    const friendState = world.getComponent(friend.eid, town.ResidentState)!;
    world.setComponent(friend.eid, town.ResidentState, {
      ...friendState,
      activity: "leisure",
      goal: "leisure",
      placeId: "home-19",
      indoor: false,
    });
    const originalPrefs = world.getComponent(target.eid, town.ResidentPreferences)!;
    world.setComponent(target.eid, town.ResidentPreferences, {
      ...originalPrefs,
      favoriteLeisurePlace: "home-19",
      favoriteSocialPlace: "home-19",
      friends: [friend.info.id],
    });
    const residentById = new Map(residentRows(world).map((row) => [row.info.id, row.eid]));
    const worldComp = world.getComponent(target.eid, town.ResidentInfo)!;
    const routine = {
      roleDef: town.ROLE_DEFS[worldComp.role],
      wakeMin: 0,
      bedMin: 1440,
      breakfastStartMin: 0,
      breakfastEndMin: 0,
      shift: null,
      school: null,
      lunchStartMin: null,
      lunchEndMin: null,
      dinnerStartMin: 0,
      dinnerEndMin: 0,
      socialWindows: [],
      shopStartMin: null,
      shopEndMin: null,
      isWeekend: false,
    };
    const runBehavior = (
      row: { eid: number; info: town.ResidentInfoComponent },
      options: { minute: number; social: boolean; constructionSiteId?: string | null },
    ) => {
      const info = world.getComponent(row.eid, town.ResidentInfo)!;
      const motion = town.ensureResidentMotion(world, row.eid, info, SEED);
      world.setComponent(row.eid, town.ResidentState, {
        activity: "wandering",
        goal: "wander",
        placeId: "plaza",
        brain: "bt",
        indoor: false,
      });
      world.setComponent(row.eid, town.ResidentNeeds, {
        hunger: 100,
        thirst: 100,
        energy: 100,
        hygiene: 100,
        social: options.social ? 10 : 100,
      });
      world.setComponent(row.eid, town.Emotions, {
        fear: 0,
        joy: 50,
        anger: 0,
        sadness: 0,
        disgust: 0,
      });
      world.setComponent(row.eid, town.ResidentMotion, {
        ...motion,
        path: [],
        pathPos: 0,
        destTile: null,
        destKey: null,
        busyUntilTick: 0,
        busyAction: null,
      });
      const ctx = {
        tick: world.tick,
        world,
        sim,
        gameCtx: { emitTo() {}, emitAll() {} },
        runtime: town.ensureRuntime(world),
        eid: row.eid,
        info,
        state: world.getComponent(row.eid, town.ResidentState)!,
        needs: world.getComponent(row.eid, town.ResidentNeeds)!,
        preferences: world.getComponent(row.eid, town.ResidentPreferences)!,
        emotions: world.getComponent(row.eid, town.Emotions)!,
        motion: world.getComponent(row.eid, town.ResidentMotion)!,
        directive: null,
        residentById,
        day: 1,
        minute: options.minute,
        phase: "day" as const,
        weather: "clear" as const,
        routine: {
          ...routine,
          roleDef: town.ROLE_DEFS[info.role],
        },
        constructionSiteId: options.constructionSiteId ?? null,
      } as unknown as town.ResidentBrainContext;
      town.runResidentBehavior(ctx);
      return world.getComponent(row.eid, town.ResidentState)!;
    };

    for (const row of nonBuilders.slice(0, 4)) {
      const prefs = world.getComponent(row.eid, town.ResidentPreferences)!;
      world.setComponent(row.eid, town.ResidentPreferences, {
        ...prefs,
        favoriteLeisurePlace: "home-19",
        favoriteSocialPlace: "home-19",
        friends: [friend.info.id],
      });
      for (const minute of [60, 300, 500, 800, 1000, 1200]) {
        const leisureState = runBehavior(row, { minute, social: false });
        expect(leisureState.goal).toBe("leisure");
        expect(leisureState.placeId).not.toBe("home-19");
        const socialState = runBehavior(row, { minute, social: true });
        expect(socialState.goal).toBe("socialize");
        expect(socialState.placeId).not.toBe("home-19");
      }
    }

    // Preference weighting treats active site ids as excluded/outdoor.
    const outdoorsy = { ...world.getComponent(target.eid, town.ResidentPreferences)!, trait: "outdoorsy" as const };
    const baseCtx = { kind: "leisure" as const, weather: "clear" as const, homePlaceId: target.info.homeId };
    const excludedWeight = town.residentPlaceWeight("home-19", outdoorsy, {
      ...baseCtx,
      constructionSiteIds: ["home-19"],
    });
    const includedWeight = town.residentPlaceWeight("home-19", outdoorsy, baseCtx);
    expect(excludedWeight).toBeGreaterThan(includedWeight);

    // Builder dedicated branch still drives the selected builder to the active site.
    const builderRow = rows.find((row) => row.info.id === site.builderIds[0])!;
    const builderState = runBehavior(builderRow, {
      minute: 600,
      social: false,
      constructionSiteId: site.id,
    });
    expect(builderState.goal).toBe("build");
    expect(builderState.placeId).toBe("home-19");
    expect(["commuting", "building"]).toContain(builderState.activity);
    expect(builderState.indoor).toBe(false);
    // Force day2/time so unused worldEid warning doesn't occur; construction setup stayed intact.
    expect(worldEid).toBeDefined();
    expect(constructionOf(world, worldEid).sites).toHaveLength(1);
  });

  it("scales construction labor requirements with townTicks at realtime scale", async () => {
    vi.resetModules();
    process.env.TOWN_TICKS_PER_DAY = "1728000";
    try {
      const content = (await import("../../games/town/content.js")) as typeof import("../../games/town/content.js");
      expect(content.TOWN_TIME_SCALE).toBe(720);
      expect(content.CONSTRUCTION_DEFS.house.laborRequired).toBe(
        town.CONSTRUCTION_DEFS.house.laborRequired * 720,
      );
      expect(content.CONSTRUCTION_DEFS.house.laborRequired).toBe(60 * 720);
      expect(content.CONSTRUCTION_DEFS.house.demandCheckMinute).toBe(420);
      expect(content.CONSTRUCTION_DEFS.house.workStartMinute).toBe(420);
      expect(content.CONSTRUCTION_DEFS.house.workEndMinute).toBe(1140);
      const payload = content.buildTownContentPayload([], [], { wildlife: 0, domestic: 0 });
      const defs = payload.constructionDefs as Array<Record<string, unknown>>;
      expect(defs[0]).toMatchObject({ id: "house", laborRequired: 60 * 720 });
    } finally {
      delete process.env.TOWN_TICKS_PER_DAY;
      vi.resetModules();
    }
  });
});
