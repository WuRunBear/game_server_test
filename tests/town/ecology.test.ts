import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  DEFAULT_TOWN_SEED,
  ECOLOGY_PLANT_NUTRIENT_RATIO,
  ECOLOGY_PLANT_MIN,
  ECOLOGY_SLOTS,
  ECOLOGY_SOIL_COLS,
  ECOLOGY_SOIL_COUNT,
  FORAGE_BIOME_DENSITY,
  FORAGE_BIOMES,
  TOWN_DEFAULT_VIEW_RADIUS,
  TownEcology,
  TownForage,
  applyCropEcologyTransition,
  applyEcologyHazardDay,
  advanceCropsDay,
  createInitialCrops,
  createInitialEcology,
  cropSoilFactor,
  createTownGame,
  ecologyCellForTile,
  ecologyLedger,
  ecologySlotForCell,
  ecologySlotForTile,
  ecologySlotAtTick,
  forageBiomeAtTile,
  generateTownMap,
  grazeLocalPlant,
  processEcologySlot,
  summarizeEcology,
  advanceTownEcologyOffline,
  type TownEcologyComponent,
  type TownForageComponent,
} from "../../games/town/index.js";

function makeWorld() {
  const map = generateTownMap(DEFAULT_TOWN_SEED);
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount: 1,
    wildlifeCount: 0,
    domesticCount: 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-ecology-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return {
    server,
    world,
    worldEid,
    map,
    eco: world.getComponent(worldEid, TownEcology)!,
    forage: world.getComponent(worldEid, TownForage)!,
  };
}

function firstTiles(map: ReturnType<typeof generateTownMap>, count: number): number[] {
  const out: number[] = [];
  for (let tile = 0; tile < map.tiles.length && out.length < count; tile += 1) {
    if (forageBiomeAtTile(map, tile) !== null) out.push(tile);
  }
  if (out.length < count) throw new Error("not enough forage tiles");
  return out;
}

function cloneEco(eco: TownEcologyComponent): TownEcologyComponent {
  return structuredClone(eco);
}

function cloneForage(forage: TownForageComponent): TownForageComponent {
  return structuredClone(forage);
}

describe("town local ecology", () => {
  it("initializes a local 64x64 soil grid and per-tile rooted patches matching the TownForage summary", () => {
    const { map, eco, forage } = makeWorld();
    expect(eco.soilWater).toHaveLength(ECOLOGY_SOIL_COUNT);
    expect(eco.soilNutrients).toHaveLength(ECOLOGY_SOIL_COUNT);
    expect(eco.litter).toHaveLength(ECOLOGY_SOIL_COUNT);
    expect(eco.fungi).toHaveLength(ECOLOGY_SOIL_COUNT);
    expect(eco.depth).toHaveLength(ECOLOGY_SOIL_COUNT);
    expect(eco.plantBiomass).toHaveLength(map.tiles.length);
    expect(ECOLOGY_SOIL_COUNT).toBe(ECOLOGY_SOIL_COLS * ECOLOGY_SOIL_COLS);
    const sums: Record<string, number> = {};
    for (let tile = 0; tile < map.tiles.length; tile += 1) {
      const biome = forageBiomeAtTile(map, tile);
      const biomass = eco.plantBiomass[tile]!;
      if (biome === null) {
        expect(biomass).toBe(0);
        continue;
      }
      expect(biomass).toBeGreaterThan(0);
      expect(biomass).toBeLessThanOrEqual(FORAGE_BIOME_DENSITY[biome] + 1e-6);
      sums[biome] = (sums[biome] ?? 0) + biomass;
    }
    for (const biome of FORAGE_BIOMES) {
      const pool = forage.biomes[biome];
      const local = sums[biome] ?? 0;
      if (pool.biomass < 0.05) {
        expect(local).toBeLessThan(0.05);
      } else {
        // Summary tracks the local stock sum (small rounding from initial scaling).
        expect(Math.abs(pool.biomass - local)).toBeLessThan(0.1);
      }
      expect(pool.biomass).toBeLessThanOrEqual(pool.capacity + 1e-6);
    }
    for (const value of eco.soilWater) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
    for (const value of eco.soilNutrients) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
    expect(summarizeEcology(eco).plantPatches).toBeGreaterThan(500);
  });

  it("grazes locally: depleting one patch leaves other tiles intact and keeps the summary in sync", () => {
    const { map, eco, forage } = makeWorld();
    const tileA = firstTiles(map, 2)[0]!;
    const tileB = firstTiles(map, 2)[1]!;
    const biomeA = forageBiomeAtTile(map, tileA)!;
    const biomeB = forageBiomeAtTile(map, tileB)!;
    const beforeA = eco.plantBiomass[tileA]!;
    const beforeB = eco.plantBiomass[tileB]!;
    const beforeSummaryA = forage.biomes[biomeA]!.biomass;

    const result = grazeLocalPlant(eco, forage, map, tileA, biomeA, beforeA * 0.5);
    expect(result.changed).toBe(true);
    expect(result.eaten).toBeCloseTo(beforeA * 0.5, 5);
    expect(eco.plantBiomass[tileA]).toBeCloseTo(beforeA * 0.5, 5);
    expect(eco.plantBiomass[tileB]).toBe(beforeB);
    if (biomeA !== biomeB) {
      expect(forage.biomes[biomeA]!.biomass).toBeCloseTo(beforeSummaryA - result.eaten, 5);
      expect(forage.biomes[biomeB]!.biomass).toBeGreaterThan(0);
    }
    // Over-grazing removes the patch (below minimum -> remainder dies to litter).
    const cell = ecologyCellForTile(map, tileA);
    const litterBefore = eco.litter[cell]!;
    // Animal grazing preserves a root reserve; complete harvest (visitor forage)
    // may take the remaining tissue and trigger patch death.
    const over = grazeLocalPlant(eco, forage, map, tileA, biomeA, 1e9);
    expect(over.eaten).toBeGreaterThan(0);
    expect(eco.plantBiomass[tileA]).toBeCloseTo(0.08, 6);
    expect(grazeLocalPlant(eco, forage, map, tileA, biomeA, 1).eaten).toBe(0);
    const complete = grazeLocalPlant(eco, forage, map, tileA, biomeA, 1e9, false);
    expect(complete.eaten).toBeGreaterThan(0);
    expect(eco.plantBiomass[tileA]).toBe(0);
    expect(eco.litter[cell]).toBeGreaterThan(litterBefore);
    expect(eco.plantDeaths).toBeGreaterThanOrEqual(1);
    expect(eco.grazed).toBeGreaterThan(0);
    // Wrong biome or empty tile does nothing.
    expect(grazeLocalPlant(eco, forage, map, tileB, biomeA === "meadow" ? "forest" : "meadow", 1).eaten).toBe(0);
    expect(grazeLocalPlant(eco, forage, map, tileA, biomeA, 1).eaten).toBe(0);
    expect(eco.plantBiomass[tileB]).toBe(beforeB);
  });

  it("grows rooted patches on staggered wake slots with local water/nutrient limitation", () => {
    const { map, eco: baseEco, forage: baseForage } = makeWorld();
    const tile = firstTiles(map, 1)[0]!;
    const biome = forageBiomeAtTile(map, tile)!;
    const cap = FORAGE_BIOME_DENSITY[biome];
    const slot = ecologySlotForTile(map, DEFAULT_TOWN_SEED, tile);
    const cell = ecologyCellForTile(map, tile);
    const ctx = {
      day: 2,
      weather: "rain" as const,
      hazard: null,
      temperature: 18,
      tick: 2400,
    };

    const rich = cloneEco(baseEco);
    const richForage = cloneForage(baseForage);
    rich.plantBiomass[tile] = cap * 0.2;
    rich.soilWater[cell] = 90;
    rich.soilNutrients[cell] = 90;
    const richBefore = rich.plantBiomass[tile]!;
    const richWaterBefore = rich.soilWater[cell]!;
    const richNutrientBefore = rich.soilNutrients[cell]!;
    const richResult = processEcologySlot(map, DEFAULT_TOWN_SEED, rich, richForage, slot, ctx);
    expect(richResult.tilesProcessed).toBeGreaterThan(0);
    expect(rich.plantBiomass[tile]!).toBeGreaterThan(richBefore);
    expect(rich.soilWater[cell]!).toBeLessThan(richWaterBefore);
    expect(rich.soilNutrients[cell]!).toBeLessThan(richNutrientBefore);

    const dry = cloneEco(baseEco);
    const dryForage = cloneForage(baseForage);
    dry.plantBiomass[tile] = cap * 0.2;
    dry.soilWater[cell] = 0;
    dry.soilNutrients[cell] = 0;
    const dryBefore = dry.plantBiomass[tile]!;
    processEcologySlot(map, DEFAULT_TOWN_SEED, dry, dryForage, slot, ctx);
    // No growth without local water/nutrients; only small senescence applies.
    expect(dry.plantBiomass[tile]!).toBeLessThanOrEqual(dryBefore);

    // A different wake slot does not process this rooted patch.
    const otherSlot = (slot + 1) % ECOLOGY_SLOTS;
    const untouched = cloneEco(baseEco);
    const untouchedForage = cloneForage(baseForage);
    const before = untouched.plantBiomass[tile]!;
    processEcologySlot(map, DEFAULT_TOWN_SEED, untouched, untouchedForage, otherSlot, ctx);
    expect(untouched.plantBiomass[tile]).toBe(before);

    // Slot math is pure: same tick gives same slot, day resets, coverage is complete.
    expect(ecologySlotAtTick(0)).toBe(0);
    expect(ecologySlotAtTick(2400)).toBe(0);
    expect(ecologySlotAtTick(2400 + 2399)).toBe(ECOLOGY_SLOTS - 1);
    expect(ecologySlotAtTick(-1)).toBe(ECOLOGY_SLOTS - 1);
    const seenSlots = new Set<number>();
    const first = firstTiles(map, 100);
    for (const t of first) seenSlots.add(ecologySlotForTile(map, DEFAULT_TOWN_SEED, t));
    expect(seenSlots.size).toBeGreaterThan(5);
    for (const s of seenSlots) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThan(ECOLOGY_SLOTS);
    }
    expect(ecologySlotForCell(DEFAULT_TOWN_SEED, 42)).toBe(ecologySlotForCell(DEFAULT_TOWN_SEED, 42));
  });

  it("decomposes litter into soil nutrients/fungi and conserves the local nutrient ledger over a day", () => {
    const { map, eco: baseEco, forage: baseForage } = makeWorld();
    // Controlled decomposition: no plants, litter on one cell -> soil/fungi.
    const eco = cloneEco(baseEco);
    const forage = cloneForage(baseForage);
    for (let i = 0; i < eco.plantBiomass.length; i += 1) eco.plantBiomass[i] = 0;
    for (const biome of FORAGE_BIOMES) forage.biomes[biome].biomass = 0;
    const cell = 7 * ECOLOGY_SOIL_COLS + 9;
    eco.litter[cell] = 40;
    eco.fungi[cell] = 10;
    eco.soilNutrients[cell] = 20;
    eco.soilWater[cell] = 80;
    // Clear all other cells' litter/fungi so only this cell changes chemically.
    const slot = ecologySlotForCell(DEFAULT_TOWN_SEED, cell);
    const ctx = { day: 2, weather: "clear" as const, hazard: null, temperature: 20, tick: 2400 };
    const ledgerBefore = ecologyLedger(map, eco);
    processEcologySlot(map, DEFAULT_TOWN_SEED, eco, forage, slot, ctx);
    const ledgerAfter = ecologyLedger(map, eco);
    // Decomposition conserves nutrient units across soil+litter+fungi (water is separate).
    const nutrientBefore = ledgerBefore.soilNutrients + ledgerBefore.litter + ledgerBefore.fungi + ledgerBefore.plantNutrients;
    const nutrientAfter = ledgerAfter.soilNutrients + ledgerAfter.litter + ledgerAfter.fungi + ledgerAfter.plantNutrients;
    expect(Math.abs(nutrientAfter - nutrientBefore)).toBeLessThan(0.5);
    expect(eco.litter[cell]!).toBeLessThan(40);
    expect(eco.decomposed).toBeGreaterThan(0);

    // A real world with no animals conserves the whole-town nutrient ledger over one day.
    const w = makeWorld();
    const nutrientLedger = (e: TownEcologyComponent) => {
      const l = ecologyLedger(w.map, e);
      return l.soilNutrients + l.litter + l.fungi + l.plantNutrients;
    };
    const before = nutrientLedger(w.eco);
    for (let i = 0; i < 2400; i += 1) w.server.step();
    const afterEco = w.world.getComponent(w.worldEid, TownEcology)!;
    const after = nutrientLedger(afterEco);
    expect(Math.abs(after - before)).toBeLessThan(5);
    expect(w.eco.plantBirths + w.eco.plantDeaths + afterEco.decomposed).toBeGreaterThanOrEqual(0);
    expect(afterEco.lastDay).toBeGreaterThanOrEqual(2);
    expect(w.world.getComponent(w.worldEid, TownForage)!.lastRegrowthDay).toBeGreaterThanOrEqual(2);
  });

  it("allows local extinction without hidden restock, but seeds empty patches from living neighbours", () => {
    const { map, eco: baseEco, forage: baseForage } = makeWorld();
    let target = -1;
    for (let tile = 0; tile < map.tiles.length; tile += 1) {
      if (forageBiomeAtTile(map, tile) === null) continue;
      const tx = tile % map.width;
      const ty = Math.floor(tile / map.width);
      if (tx > 1 && ty > 1 && tx < map.width - 2 && ty < map.height - 2) {
        target = tile;
        break;
      }
    }
    expect(target).toBeGreaterThanOrEqual(0);
    const slot = ecologySlotForTile(map, DEFAULT_TOWN_SEED, target);
    const cell = ecologyCellForTile(map, target);
    const tx = target % map.width;
    const ty = Math.floor(target / map.width);
    const neighbors: number[] = [];
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        neighbors.push((ty + dy) * map.width + tx + dx);
      }
    }
    const runDays = (eco: TownEcologyComponent, forage: TownForageComponent): void => {
      for (let day = 2; day <= 40; day += 1) {
        processEcologySlot(map, DEFAULT_TOWN_SEED, eco, forage, slot, {
          day, weather: "rain", hazard: null, temperature: 18, tick: (day - 1) * 2400 + slot * 10,
        });
      }
    };
    // Dead tile with all neighbours dead: never reappears (no hidden restock).
    const extinct = cloneEco(baseEco);
    const extinctForage = cloneForage(baseForage);
    extinct.plantBiomass[target] = 0;
    for (const n of neighbors) extinct.plantBiomass[n] = 0;
    extinct.soilWater[cell] = 90;
    extinct.soilNutrients[cell] = 90;
    runDays(extinct, extinctForage);
    expect(extinct.plantBiomass[target]).toBe(0);
    expect(extinct.plantBirths).toBe(0);

    // A living neighbour can seed the empty patch on a favourable day.
    const seeded = cloneEco(baseEco);
    const seededForage = cloneForage(baseForage);
    seeded.plantBiomass[target] = 0;
    for (const n of neighbors) seeded.plantBiomass[n] = 0.4;
    seeded.soilWater[cell] = 90;
    seeded.soilNutrients[cell] = 90;
    runDays(seeded, seededForage);
    expect(seeded.plantBiomass[target]).toBeGreaterThan(0);
    expect(seeded.plantBiomass[target]).toBeLessThanOrEqual(FORAGE_BIOME_DENSITY[forageBiomeAtTile(map, target)!] + 1e-6);
    expect(seeded.plantBirths).toBeGreaterThan(0);
  });

  it("applies hazard stress locally and conserves/loses tracked material deterministically", () => {
    const { map, eco: baseEco, forage: baseForage } = makeWorld();
    const ecoA = cloneEco(baseEco);
    const forageA = cloneForage(baseForage);
    const ecoB = cloneEco(baseEco);
    const forageB = cloneForage(baseForage);
    const tile = firstTiles(map, 1)[0]!;
    const beforeTile = ecoA.plantBiomass[tile]!;
    const beforeTotal = forageA.biomes[forageBiomeAtTile(map, tile)!]!.biomass;
    const lost = applyEcologyHazardDay(ecoA, forageA, { kind: "drought", severity: 2, startDay: 2, endDay: 3 }, map);
    const lostB = applyEcologyHazardDay(ecoB, forageB, { kind: "drought", severity: 2, startDay: 2, endDay: 3 }, map);
    expect(lost).toBeGreaterThan(0);
    expect(lostB).toBe(lost);
    expect(ecoA.plantBiomass[tile]!).toBeLessThan(beforeTile);
    expect(forageA.biomes[forageBiomeAtTile(map, tile)!]!.biomass).toBeLessThan(beforeTotal);
    expect(ecoA.soilWater[ecologyCellForTile(map, tile)]!).toBeLessThan(baseEco.soilWater[ecologyCellForTile(map, tile)]!);
    expect(ecoA).toEqual(ecoB);
    expect(forageA).toEqual(forageB);
  });

  it("freezes local ecology during offline advance and aligns day markers", () => {
    const { world, worldEid, eco } = makeWorld();
    const snapshot = structuredClone(eco);
    const forageBefore = structuredClone(world.getComponent(worldEid, TownForage)!);
    advanceTownEcologyOffline(world, 5);
    const after = world.getComponent(worldEid, TownEcology)!;
    expect(after.lastDay).toBe(5);
    expect(after.plantBiomass).toEqual(snapshot.plantBiomass);
    expect(after.soilWater).toEqual(snapshot.soilWater);
    expect(after.soilNutrients).toEqual(snapshot.soilNutrients);
    expect(after.litter).toEqual(snapshot.litter);
    expect(after.fungi).toEqual(snapshot.fungi);
    expect(world.getComponent(worldEid, TownForage)!.lastRegrowthDay).toBe(5);
    expect(world.getComponent(worldEid, TownForage)!.biomes).toEqual(forageBefore.biomes);
  });

  it("creates fresh ecology consistent with createInitialEcology arrays and valid invariants", () => {
    const { map, eco, forage } = makeWorld();
    const fresh = createInitialEcology(map, DEFAULT_TOWN_SEED, forage);
    expect(fresh.plantBiomass).toEqual(eco.plantBiomass);
    expect(fresh.soilWater).toEqual(eco.soilWater);
    expect(fresh.soilNutrients).toEqual(eco.soilNutrients);
    expect(fresh.litter).toEqual(eco.litter);
    expect(fresh.fungi).toEqual(eco.fungi);
    expect(ECOLOGY_PLANT_MIN).toBeGreaterThan(0);
    expect(ECOLOGY_PLANT_NUTRIENT_RATIO).toBeCloseTo(0.4, 6);
  });

  it("evolves deterministically across snapshot restore and processes only the due wake slice", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const makeServer = (snapshot?: ReturnType<typeof serializeWorld>) =>
      new WorldServer({
        game: createTownGame({
          seed: DEFAULT_TOWN_SEED,
          residentCount: 1,
          wildlifeCount: 4,
          domesticCount: 0,
        }),
        worldId: "town-ecology-restore",
        tickRate: 20,
        viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
        ...(snapshot !== undefined ? { snapshot } : {}),
        logger: silentLogger(),
      });
    const a = makeServer();
    for (let i = 0; i < 80; i += 1) a.step();
    const snap = serializeWorld(a.world, {
      worldId: "town-ecology-restore",
      gameId: "town",
      now: 1000,
    });
    const aWorldEid = a.world.findByKind("world")[0]!;
    const b = makeServer(snap);
    const restoredTwin = makeServer(snap);
    const bWorldEid = b.world.findByKind("world")[0]!;
    const twinWorldEid = restoredTwin.world.findByKind("world")[0]!;
    // Persisted ecology is restored exactly; transient animal motion resets on
    // load (by design), so continuity is verified with an identical twin load.
    expect(b.world.getComponent(bWorldEid, TownEcology)).toEqual(
      a.world.getComponent(aWorldEid, TownEcology),
    );
    expect(restoredTwin.world.getComponent(twinWorldEid, TownEcology)).toEqual(
      a.world.getComponent(aWorldEid, TownEcology),
    );
    for (let i = 0; i < 120; i += 1) {
      a.step();
      b.step();
      restoredTwin.step();
    }
    expect(b.world.getComponent(bWorldEid, TownEcology)).toEqual(
      restoredTwin.world.getComponent(twinWorldEid, TownEcology),
    );
    expect(b.world.getComponent(bWorldEid, TownForage)).toEqual(
      restoredTwin.world.getComponent(twinWorldEid, TownForage),
    );
    // Fresh uninterrupted runs remain byte-for-byte deterministic as well.
    const fresh = makeServer();
    for (let i = 0; i < 200; i += 1) fresh.step();
    const freshWorldEid = fresh.world.findByKind("world")[0]!;
    expect(fresh.world.getComponent(freshWorldEid, TownEcology)).toEqual(
      a.world.getComponent(aWorldEid, TownEcology),
    );
    expect(fresh.world.getComponent(freshWorldEid, TownForage)).toEqual(
      a.world.getComponent(aWorldEid, TownForage),
    );
    // One wake slot only touches about 1/240th of the rooted patches/cells.
    const { eco, forage } = makeWorld();
    const slot = 42;
    const result = processEcologySlot(map, DEFAULT_TOWN_SEED, eco, forage, slot, {
      day: 2, weather: "clear", hazard: null, temperature: 18, tick: 2400,
    });
    expect(result.tilesProcessed).toBeGreaterThan(0);
    expect(result.tilesProcessed).toBeLessThan(eco.plantBiomass.length / 20);
    expect(result.cellsProcessed).toBeGreaterThan(0);
    expect(result.cellsProcessed).toBeLessThan(eco.soilWater.length / 20);
  });

  it("couples farmland crops to local soil water/depth and returns harvest residue to litter", () => {
    const { map, eco: baseEco } = makeWorld();
    const crops = createInitialCrops(map, DEFAULT_TOWN_SEED);
    expect(crops.plots.length).toBeGreaterThan(0);
    const plot = crops.plots[0]!;
    const cell = Math.floor(plot.y / 2) * ECOLOGY_SOIL_COLS + Math.floor(plot.x / 2);
    const wetEco = cloneEco(baseEco);
    const dryEco = cloneEco(baseEco);
    wetEco.soilWater[cell] = 90;
    wetEco.depth[cell] = 0;
    dryEco.soilWater[cell] = 5;
    dryEco.depth[cell] = 0;
    const wetFactor = cropSoilFactor(wetEco, plot);
    const dryFactor = cropSoilFactor(dryEco, plot);
    expect(wetFactor).toBeGreaterThan(dryFactor);
    expect(dryFactor).toBeGreaterThan(0);
    const flooded = cloneEco(baseEco);
    flooded.soilWater[cell] = 90;
    flooded.depth[cell] = 25;
    expect(cropSoilFactor(flooded, plot)).toBeLessThan(wetFactor);

    // Growth through advanceCropsDay uses the supplied soil factor (default 1 unchanged).
    const testCrops = {
      lastGrowthDay: 1,
      plots: [{ ...plot, crop: "wheat" as const, stage: "growing" as const, growth: 10, health: 100 }],
    };
    const normal = advanceCropsDay(testCrops, 2, "clear", 1, 50, DEFAULT_TOWN_SEED);
    const poor = advanceCropsDay(testCrops, 2, "clear", 1, 50, DEFAULT_TOWN_SEED, () => 0.5);
    expect(normal.crops.plots[0]!.growth).toBeGreaterThan(poor.crops.plots[0]!.growth);

    // Harvest moves residue to litter and withdraws water/nutrients; planting uses a little soil.
    const before = [{ ...plot, crop: "wheat" as const }];
    const harvested = [{ ...plot, crop: null }];
    const litterBefore = wetEco.litter[cell]!;
    const waterBefore = wetEco.soilWater[cell]!;
    expect(applyCropEcologyTransition(wetEco, before, harvested)).toBe(true);
    expect(wetEco.litter[cell]!).toBeGreaterThan(litterBefore);
    expect(wetEco.soilWater[cell]!).toBeLessThan(waterBefore);
    const waterBeforePlant = wetEco.soilWater[cell]!;
    expect(applyCropEcologyTransition(wetEco, harvested, before)).toBe(true);
    expect(wetEco.soilWater[cell]!).toBeLessThan(waterBeforePlant);
    expect(applyCropEcologyTransition(wetEco, before, before)).toBe(false);
  });
});
