import { describe, expect, it, vi } from "vitest";
import * as town from "../../games/town/index.js";
import { silentLogger } from "../../src/core/logger.js";
import { WorldServer } from "../../src/server/world-server.js";

type TownApi = typeof import("../../games/town/index.js");

function makeServer(
  api: TownApi = town,
  options: { residentCount?: number; wildlifeCount?: number; domesticCount?: number } = {},
) {
  const server = new WorldServer({
    game: api.createTownGame({
      seed: api.DEFAULT_TOWN_SEED,
      residentCount: options.residentCount ?? 1,
      wildlifeCount: options.wildlifeCount ?? 0,
      domesticCount: options.domesticCount ?? 6,
    }),
    worldId: "town-foraging-emergence-test",
    tickRate: 20,
    viewRadius: api.TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  const map = api.generateTownMap(api.DEFAULT_TOWN_SEED);
  return { server, world, worldEid, map };
}

function findAdjacentForagePair(
  map: ReturnType<TownApi["generateTownMap"]>,
  species: town.AnimalSpecies,
): { a: number; b: number } {
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let y = 4; y < map.height - 4; y += 1) {
    for (let x = 4; x < map.width - 4; x += 1) {
      if (!town.isWalkableTile(map, x, y)) continue;
      const a = y * map.width + x;
      const biomeA = town.forageBiomeAtTile(map, a);
      if (biomeA === null || !town.speciesCanForageBiome(species, biomeA)) continue;
      for (const [dx, dy] of dirs) {
        const nx = x + dx;
        const ny = y + dy;
        if (!town.isWalkableTile(map, nx, ny)) continue;
        const b = ny * map.width + nx;
        const biomeB = town.forageBiomeAtTile(map, b);
        if (biomeB === null || !town.speciesCanForageBiome(species, biomeB)) continue;
        return { a, b };
      }
    }
  }
  throw new Error(`no adjacent forage pair for ${species}`);
}

interface ChickenScenario {
  server: WorldServer;
  world: any;
  worldEid: number;
  map: ReturnType<TownApi["generateTownMap"]>;
  chicken: number;
  tileA: number;
  tileB: number;
  startX: number;
  startY: number;
}

function setupChickenScenario(api: TownApi = town): ChickenScenario {
  const { server, world, worldEid, map } = makeServer(api, {
    residentCount: 1,
    wildlifeCount: 0,
    domesticCount: 6,
  });
  const chickens = (world.query(api.AnimalInfo) as number[]).filter(
    (eid) => world.getComponent(eid, api.AnimalInfo)!.species === "chicken",
  );
  expect(chickens.length).toBeGreaterThan(0);
  const chicken = chickens[0]!;
  for (const other of world.query(api.AnimalInfo) as number[]) {
    if (other !== chicken) world.destroyEntity(other);
  }
  const { a: tileA, b: tileB } = findAdjacentForagePair(map, "chicken");

  const eco = structuredClone(world.getComponent(worldEid, api.TownEcology)!);
  const forage = structuredClone(world.getComponent(worldEid, api.TownForage)!);
  const ax = tileA % map.width;
  const ay = Math.floor(tileA / map.width);
  // Clear every chicken-edible tile around A except the single rich tile B so
  // the deterministic live-forage search has exactly one relocation target.
  for (let dy = -8; dy <= 8; dy += 1) {
    for (let dx = -8; dx <= 8; dx += 1) {
      const x = ax + dx;
      const y = ay + dy;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
      const tile = y * map.width + x;
      if (tile === tileB) continue;
      const biome = api.forageBiomeAtTile(map, tile);
      if (biome === null || !api.speciesCanForageBiome("chicken", biome)) continue;
      const before = eco.plantBiomass[tile] ?? 0;
      api.adjustPlantBiomass(eco, forage, map, tile, -before);
    }
  }
  const biomeB = api.forageBiomeAtTile(map, tileB)!;
  const capB = api.FORAGE_BIOME_DENSITY[biomeB];
  api.adjustPlantBiomass(eco, forage, map, tileB, capB - (eco.plantBiomass[tileB] ?? 0));
  world.setComponent(worldEid, api.TownEcology, eco);
  world.setComponent(worldEid, api.TownForage, forage);

  const startX = ax + 0.5;
  const startY = ay + 0.5;
  world.setTransform(chicken, { x: startX, y: startY, space: "default" });
  const life = { ...world.getComponent(chicken, api.AnimalLifecycle)! };
  world.setComponent(chicken, api.AnimalLifecycle, {
    ...life,
    ageTicks: life.maturityTicks + 100,
    lifespanTicks: Math.max(life.lifespanTicks, 100_000),
    satiety: 50,
    starveTicks: 0,
    pregnancy: null,
    reproductionCooldownUntilTick: 1_000_000,
    lastFedDay: 1,
  });
  world.setComponent(chicken, api.AnimalState, { behavior: "pecking" });
  const motion = api.buildAnimalMotion(tileA);
  motion.homeTile = tileA;
  motion.nextDecisionTick = 1_000_000;
  motion.nextFleeCheckTick = 1_000_000;
  motion.nextHuntCheckTick = 1_000_000;
  motion.huntReadyTick = 1_000_000;
  motion.fleeUntilTick = 0;
  motion.busyUntilTick = 0;
  motion.targetEid = null;
  world.setComponent(chicken, api.AnimalMotion, motion);

  return { server, world, worldEid, map, chicken, tileA, tileB, startX, startY };
}

function findThreeByThreeForageCenter(
  map: ReturnType<TownApi["generateTownMap"]>,
  species: town.AnimalSpecies = "deer",
): number {
  for (let y = 2; y < map.height - 2; y += 1) {
    for (let x = 2; x < map.width - 2; x += 1) {
      let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const biome = town.forageBiomeAtTile(map, (y + dy) * map.width + (x + dx));
          if (biome === null || !town.speciesCanForageBiome(species, biome)) {
            ok = false;
            break;
          }
        }
      }
      if (ok) return y * map.width + x;
    }
  }
  throw new Error(`no 3x3 forage patch for ${species}`);
}

describe("town finite local foraging and patch switching", () => {
  it("consumes finite local tile/patch biomass down to the grazing reserve and spills only within the local patch", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const { world, worldEid } = makeServer();
    const eco0 = world.getComponent(worldEid, town.TownEcology)!;
    const forage0 = world.getComponent(worldEid, town.TownForage)!;
    const center = findThreeByThreeForageCenter(map, "deer");
    const biomeCenter = town.forageBiomeAtTile(map, center)!;
    const capCenter = town.FORAGE_BIOME_DENSITY[biomeCenter];
    const cx = center % map.width;
    const cy = Math.floor(center / map.width);
    const neighbor = center + 1;
    const neighborBefore = eco0.plantBiomass[neighbor]!;
    const farTile = (cy + 2) * map.width + cx;
    const farBefore = eco0.plantBiomass[farTile]!;
    const deerCanEat = (biome: town.ForageBiome) =>
      town.speciesCanForageBiome("deer", biome);

    // Radius 0: consumes only the current tile, preserving the root reserve.
    const ecoA = structuredClone(eco0);
    const forageA = structuredClone(forage0);
    const single = town.grazeLocalPatch(
      ecoA,
      forageA,
      map,
      center,
      0,
      deerCanEat,
      capCenter * 2,
    );
    expect(single.changed).toBe(true);
    expect(single.eaten).toBeGreaterThan(0);
    expect(ecoA.plantBiomass[center]!).toBeCloseTo(town.ECOLOGY_GRAZING_RESERVE, 5);
    expect(ecoA.plantBiomass[neighbor]!).toBe(neighborBefore);
    expect(ecoA.plantBiomass[farTile]!).toBe(farBefore);
    const again = town.grazeLocalPatch(
      ecoA,
      forageA,
      map,
      center,
      0,
      deerCanEat,
      capCenter,
    );
    expect(again.eaten).toBe(0);
    expect(town.localForagePatchRatio(map, ecoA, "deer", center, 0)).toBeLessThanOrEqual(
      town.SPECIES_FORAGE_DEFS.deer.depletionThreshold,
    );

    // Radius 1: 3x3 patch drains across local tiles but never the 5x5 ring.
    const ecoB = structuredClone(eco0);
    const forageB = structuredClone(forage0);
    const patchTiles = [];
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        patchTiles.push((cy + dy) * map.width + (cx + dx));
      }
    }
    const patchBefore = patchTiles.reduce((sum, tile) => sum + (ecoB.plantBiomass[tile] ?? 0), 0);
    const spilled = town.grazeLocalPatch(
      ecoB,
      forageB,
      map,
      center,
      1,
      () => true,
      patchBefore * 2,
    );
    expect(spilled.eaten).toBeGreaterThan(patchBefore - 9 * town.ECOLOGY_GRAZING_RESERVE - 0.01);
    for (const tile of patchTiles) {
      expect(ecoB.plantBiomass[tile]!).toBeGreaterThanOrEqual(town.ECOLOGY_GRAZING_RESERVE - 1e-5);
    }
    expect(ecoB.plantBiomass[farTile]!).toBe(farBefore);
    expect(town.localForagePatchRatio(map, ecoB, "deer", center, 1)).toBeLessThanOrEqual(
      town.SPECIES_FORAGE_DEFS.deer.depletionThreshold,
    );
  });

  it("relocates a hungry animal off a depleted patch to a nearby live patch without a long timer, then resumes foraging", () => {
    const scenario = setupChickenScenario();
    const { server, world, worldEid, map, chicken, tileA, tileB, startX, startY } = scenario;
    const beforeMotion = world.getComponent(chicken, town.AnimalMotion)!;
    expect(beforeMotion.nextDecisionTick).toBe(1_000_000);

    server.step();
    const stateAfterOne = world.getComponent(chicken, town.AnimalState)!;
    const motionAfterOne = world.getComponent(chicken, town.AnimalMotion)!;
    expect(stateAfterOne.behavior).toBe("wandering");
    expect(motionAfterOne.destKey?.startsWith("forage:")).toBe(true);
    expect(motionAfterOne.destTile).toBe(tileB);
    const early = world.getTransform(chicken)!;
    expect(Math.hypot(early.x - startX, early.y - startY)).toBeGreaterThan(0);

    let resumed = false;
    let wanderedSeen = true;
    let steps = 0;
    for (let i = 0; i < 120; i += 1) {
      server.step();
      steps += 1;
      const behavior = world.getComponent(chicken, town.AnimalState)!.behavior;
      if (behavior === "wandering") wanderedSeen = true;
      if (behavior === "pecking") {
        resumed = true;
        break;
      }
    }
    expect(wanderedSeen).toBe(true);
    expect(resumed).toBe(true);
    expect(steps).toBeLessThan(120);
    const transform = world.getTransform(chicken)!;
    expect(Math.hypot(transform.x - startX, transform.y - startY)).toBeGreaterThan(0.5);
    const tileNow = town.tileOfPosition(map, transform.x, transform.y);
    expect(tileNow).toBe(tileB);
    const eco = world.getComponent(worldEid, town.TownEcology)!;
    const capB = town.FORAGE_BIOME_DENSITY[town.forageBiomeAtTile(map, tileB)!];
    expect(eco.plantBiomass[tileB]!).toBeLessThan(capB);
    // The original depleted tile was not magically refilled.
    expect(eco.plantBiomass[tileA]!).toBe(0);
  });

  it("keeps a satiated animal resting instead of relocating from a depleted patch", () => {
    const scenario = setupChickenScenario();
    const { server, world, chicken, startX, startY } = scenario;
    const life = { ...world.getComponent(chicken, town.AnimalLifecycle)! };
    world.setComponent(chicken, town.AnimalLifecycle, { ...life, satiety: 98 });
    world.setComponent(chicken, town.AnimalState, { behavior: "resting" });
    for (let i = 0; i < 5; i += 1) server.step();
    const state = world.getComponent(chicken, town.AnimalState)!;
    const transform = world.getTransform(chicken)!;
    expect(state.behavior).toBe("resting");
    expect(Math.hypot(transform.x - startX, transform.y - startY)).toBe(0);
  });

  it("exposes species foraging params, shared base-behavior mapping and payload metadata", () => {
    const speciesList = Object.keys(town.SPECIES_DEFS) as town.AnimalSpecies[];
    expect(speciesList).toHaveLength(11);
    expect(town.ANIMAL_BASE_BEHAVIORS).toEqual([
      "rest",
      "forage",
      "move",
      "flee",
      "pursue",
      "social",
    ]);
    for (const species of speciesList) {
      const def = town.SPECIES_FORAGE_DEFS[species];
      expect(def, species).toBeDefined();
      expect(def.patchRadius, `${species} patchRadius`).toBeGreaterThanOrEqual(0);
      expect(def.patchRadius, `${species} patchRadius`).toBeLessThanOrEqual(2);
      expect(def.depletionThreshold, `${species} threshold`).toBeGreaterThan(0);
      expect(def.depletionThreshold, `${species} threshold`).toBeLessThan(1);
      expect(def.searchRadius, `${species} searchRadius`).toBeGreaterThan(0);
      expect(def.searchStep, `${species} searchStep`).toBeGreaterThanOrEqual(1);
      expect(def.forageBoutLegacyTicks, `${species} forage bout`).toBeGreaterThan(0);
      expect(def.restBoutLegacyTicks, `${species} rest bout`).toBeGreaterThan(0);
      expect(town.ANIMAL_BEHAVIORS).toContain(def.forageLabel);
      expect(town.ANIMAL_BEHAVIORS).toContain(def.moveLabel);
      expect(town.ANIMAL_BEHAVIORS).toContain(def.socialLabel);
      for (const base of town.ANIMAL_BASE_BEHAVIORS) {
        const label = town.behaviorLabelForBase(species, base);
        expect(town.ANIMAL_BEHAVIORS).toContain(label);
        expect(town.baseBehaviorForLabel(label)).toBe(base);
      }
    }
    // Small foragers switch/search in short steps; large grazers roam wider and
    // have longer bouts/patch persistence.
    const chicken = town.SPECIES_FORAGE_DEFS.chicken;
    const deer = town.SPECIES_FORAGE_DEFS.deer;
    const cow = town.SPECIES_FORAGE_DEFS.cow;
    expect(chicken.patchRadius).toBeLessThan(deer.patchRadius);
    expect(chicken.searchRadius).toBeLessThan(deer.searchRadius);
    expect(chicken.forageBoutLegacyTicks).toBeLessThan(deer.forageBoutLegacyTicks);
    expect(chicken.restBoutLegacyTicks).toBeLessThan(cow.restBoutLegacyTicks);
    expect(chicken.depletionThreshold).toBeLessThan(town.FORAGE_START_FRACTION - 0.15);
    expect(cow.intakeScale).toBeGreaterThan(town.SPECIES_FORAGE_DEFS.rabbit.intakeScale);
    expect(town.baseBehaviorForLabel("grazing")).toBe("forage");
    expect(town.baseBehaviorForLabel("pecking")).toBe("forage");
    expect(town.baseBehaviorForLabel("sleeping")).toBe("rest");
    expect(town.baseBehaviorForLabel("patrolling")).toBe("move");
    expect(town.baseBehaviorForLabel("eating")).toBe("forage");
    expect(town.baseBehaviorForLabel("hunting")).toBe("pursue");
    expect(town.baseBehaviorForLabel("herding")).toBe("social");
    expect(town.behaviorLabelForBase("deer", "rest", { sleeping: true })).toBe("sleeping");

    const payload = town.buildTownContentPayload([], [], { wildlife: 0, domestic: 0 });
    expect(payload.animalBaseBehaviors).toEqual([...town.ANIMAL_BASE_BEHAVIORS]);
    const payloadSpecies = payload.animalSpecies as Array<Record<string, any>>;
    expect(payloadSpecies).toHaveLength(11);
    const chickenPayload = payloadSpecies.find((s) => s.id === "chicken")!;
    expect(chickenPayload.forage).toMatchObject({
      patchRadius: chicken.patchRadius,
      depletionThreshold: chicken.depletionThreshold,
      searchRadius: chicken.searchRadius,
      searchStep: chicken.searchStep,
      forageBoutLegacyTicks: chicken.forageBoutLegacyTicks,
      restBoutLegacyTicks: chicken.restBoutLegacyTicks,
      labels: { forage: "pecking", move: "wandering", rest: "resting", social: "herding" },
    });
    expect(chickenPayload.forage.activityWeights).toEqual(chicken.activityWeights);
    expect(() => JSON.stringify(payload)).not.toThrow();
  });

  it("derives deterministic heritable foraging strategy from existing genome loci and inherits it", () => {
    const base = town.founderAnimalGenome(town.DEFAULT_TOWN_SEED, "rabbit", 3);
    const withLoci = (values: Partial<Record<town.AnimalGeneLocus, number>>) => {
      const genome = {
        ...base,
        loci: { ...base.loci },
      };
      for (const locus of town.ANIMAL_GENE_LOCI) {
        const value = values[locus] ?? 500;
        genome.loci[locus] = [value, value];
      }
      return genome;
    };
    const highForaging = withLoci({ foraging: 950 });
    const lowForaging = withLoci({ foraging: 50 });
    const highMetabolism = withLoci({ metabolism: 950 });
    const lowMetabolism = withLoci({ metabolism: 50 });
    const highFear = withLoci({ fearfulness: 950 });
    const lowFear = withLoci({ fearfulness: 50 });
    const highSocial = withLoci({ sociability: 950 });
    const lowSocial = withLoci({ sociability: 50 });

    const hiF = town.deriveAnimalForagingStrategy("rabbit", highForaging);
    const loF = town.deriveAnimalForagingStrategy("rabbit", lowForaging);
    expect(town.deriveAnimalForagingStrategy("rabbit", highForaging)).toEqual(hiF);
    expect(hiF.phenotypes.foraging).toBeCloseTo(0.95, 5);
    expect(hiF.depletionThreshold).toBeGreaterThan(loF.depletionThreshold);
    expect(hiF.searchRadius).toBeGreaterThanOrEqual(loF.searchRadius);
    expect(hiF.exploration).toBeGreaterThan(loF.exploration);
    expect(hiF.forageBias).toBeGreaterThan(loF.forageBias);
    expect(hiF.restBias).toBeLessThan(loF.restBias);
    expect(hiF.activityWeights.forage).toBeGreaterThan(loF.activityWeights.forage);

    const hiM = town.deriveAnimalForagingStrategy("rabbit", highMetabolism);
    const loM = town.deriveAnimalForagingStrategy("rabbit", lowMetabolism);
    expect(hiM.hungerThreshold).toBeGreaterThan(loM.hungerThreshold);
    expect(hiM.forageBias).toBeGreaterThan(loM.forageBias);
    expect(hiM.restBias).toBeLessThan(loM.restBias);
    expect(hiM.satietyTarget).toBeLessThan(loM.satietyTarget);

    const hiFear = town.deriveAnimalForagingStrategy("rabbit", highFear);
    const loFear = town.deriveAnimalForagingStrategy("rabbit", lowFear);
    expect(hiFear.exploration).toBeLessThan(loFear.exploration);
    expect(hiFear.riskTolerance).toBeLessThan(loFear.riskTolerance);
    expect(hiFear.searchRadius).toBeLessThanOrEqual(loFear.searchRadius);

    const hiSoc = town.deriveAnimalForagingStrategy("rabbit", highSocial);
    const loSoc = town.deriveAnimalForagingStrategy("rabbit", lowSocial);
    expect(hiSoc.activityWeights.social).toBeGreaterThan(loSoc.activityWeights.social);

    const inherit = (
      motherGenome: ReturnType<typeof town.founderAnimalGenome>,
      fatherGenome: ReturnType<typeof town.founderAnimalGenome>,
    ) =>
      town.inheritAnimalGenome({
        seed: town.DEFAULT_TOWN_SEED,
        species: "rabbit",
        motherGenome,
        motherId: 10,
        sireLoci: fatherGenome.loci,
        sireId: 20,
        sireGeneration: fatherGenome.generation,
        birthTick: 2400,
        litterIndex: 0,
        offspringIndex: 0,
        mutationRate: 0,
      });
    const highMother = { ...highForaging, generation: 0, parentIds: [null, null] as [null, null] };
    const highFather = { ...highForaging, generation: 0, parentIds: [null, null] as [null, null] };
    const lowMother = { ...lowForaging, generation: 0, parentIds: [null, null] as [null, null] };
    const lowFather = { ...lowForaging, generation: 0, parentIds: [null, null] as [null, null] };
    const highChild = inherit(highMother, highFather);
    const lowChild = inherit(lowMother, lowFather);
    expect(Object.keys(highChild.loci)).toEqual([...town.ANIMAL_GENE_LOCI]);
    const highChildStrategy = town.deriveAnimalForagingStrategy("rabbit", highChild);
    const lowChildStrategy = town.deriveAnimalForagingStrategy("rabbit", lowChild);
    expect(highChildStrategy).toEqual(town.deriveAnimalForagingStrategy("rabbit", highForaging));
    expect(highChildStrategy.depletionThreshold).toBeGreaterThan(lowChildStrategy.depletionThreshold);
    expect(highChildStrategy.searchRadius).toBeGreaterThanOrEqual(lowChildStrategy.searchRadius);
    expect(highChildStrategy.forageBias).toBeGreaterThan(lowChildStrategy.forageBias);
  });

  it("finds the nearest rich live forage tile deterministically within search radius", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const { world, worldEid } = makeServer();
    const eco = structuredClone(world.getComponent(worldEid, town.TownEcology)!);
    const forage = structuredClone(world.getComponent(worldEid, town.TownForage)!);
    const center = findThreeByThreeForageCenter(map, "rabbit");
    const cx = center % map.width;
    const cy = Math.floor(center / map.width);
    // Clear everything in radius 3, then seed one rich tile at distance 2.
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        const tile = (cy + dy) * map.width + (cx + dx);
        if (town.forageBiomeAtTile(map, tile) === null) continue;
        town.adjustPlantBiomass(eco, forage, map, tile, -(eco.plantBiomass[tile] ?? 0));
      }
    }
    const target = (cy + 2) * map.width + cx;
    const targetBiome = town.forageBiomeAtTile(map, target)!;
    const targetCap = town.FORAGE_BIOME_DENSITY[targetBiome];
    town.adjustPlantBiomass(eco, forage, map, target, targetCap);
    const genome = town.founderAnimalGenome(town.DEFAULT_TOWN_SEED, "rabbit", 4);
    const strategy = town.deriveAnimalForagingStrategy("rabbit", genome);
    const found = town.findNearbyLiveForageTile(map, eco, "rabbit", center, strategy, {
      seed: town.DEFAULT_TOWN_SEED,
      eid: 7,
      tick: 123,
    });
    expect(found).not.toBeNull();
    expect(found!.tile).toBe(target);
    expect(found!.ratio).toBeCloseTo(1, 4);
    expect(found!.distance).toBe(2);
    expect(
      town.findNearbyLiveForageTile(map, eco, "rabbit", center, strategy, {
        seed: town.DEFAULT_TOWN_SEED,
        eid: 7,
        tick: 123,
      }),
    ).toEqual(found);
  });

  it("stays deterministic at legacy scale for a live single-forager scenario", () => {
    const run = () => {
      const scenario = setupChickenScenario();
      for (let i = 0; i < 90; i += 1) scenario.server.step();
      const transform = scenario.world.getTransform(scenario.chicken)!;
      const state = scenario.world.getComponent(scenario.chicken, town.AnimalState)!;
      const eco = scenario.world.getComponent(scenario.worldEid, town.TownEcology)!;
      return {
        x: transform.x,
        y: transform.y,
        behavior: state.behavior,
        tileB: eco.plantBiomass[scenario.tileB],
      };
    };
    expect(run()).toEqual(run());
  });

  it("shows short visible foraging/movement in realtime scale within a small tick window", async () => {
    vi.resetModules();
    process.env.TOWN_TICKS_PER_DAY = "1728000";
    try {
      const api = (await import("../../games/town/index.js")) as TownApi;
      const core = await import("../../src/core/logger.js");
      const serverModule = await import("../../src/server/world-server.js");
      const realtimeTown = {
        ...api,
        // WorldServer imported through the fresh module graph uses the same
        // fresh town module's components/map definitions.
      } as TownApi;
      const server = new (serverModule.WorldServer as typeof WorldServer)({
        game: realtimeTown.createTownGame({
          seed: realtimeTown.DEFAULT_TOWN_SEED,
          residentCount: 1,
          wildlifeCount: 0,
          domesticCount: 6,
        }),
        worldId: "town-foraging-realtime-test",
        tickRate: 20,
        viewRadius: realtimeTown.TOWN_DEFAULT_VIEW_RADIUS,
        logger: core.silentLogger(),
      });
      // Reuse the scenario setup with the fresh realtime module instance.
      const scenario = setupChickenScenarioFromServer(realtimeTown, server);
      expect(realtimeTown.townTicks(0.5)).toBe(360);
      expect(realtimeTown.SPECIES_FORAGE_DEFS.chicken.forageBoutLegacyTicks).toBeLessThan(2);

      scenario.server.step();
      const earlyState = scenario.world.getComponent(
        scenario.chicken,
        realtimeTown.AnimalState,
      )!;
      const earlyMotion = scenario.world.getComponent(
        scenario.chicken,
        realtimeTown.AnimalMotion,
      )!;
      expect(earlyState.behavior).toBe("wandering");
      expect(earlyMotion.destKey?.startsWith("forage:")).toBe(true);
      expect(earlyMotion.destTile).toBe(scenario.tileB);

      let resumed = false;
      let steps = 0;
      for (let i = 0; i < 900; i += 1) {
        scenario.server.step();
        steps += 1;
        if (
          scenario.world.getComponent(scenario.chicken, realtimeTown.AnimalState)!.behavior ===
          "pecking"
        ) {
          resumed = true;
          break;
        }
      }
      expect(resumed).toBe(true);
      expect(steps).toBeLessThan(900);
      const transform = scenario.world.getTransform(scenario.chicken)!;
      expect(
        Math.hypot(transform.x - scenario.startX, transform.y - scenario.startY),
      ).toBeGreaterThan(0.5);
    } finally {
      delete process.env.TOWN_TICKS_PER_DAY;
      vi.resetModules();
    }
  });
});

function setupChickenScenarioFromServer(api: TownApi, server: WorldServer): ChickenScenario {
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  const map = api.generateTownMap(api.DEFAULT_TOWN_SEED);
  const chickens = (world.query(api.AnimalInfo) as number[]).filter(
    (eid) => world.getComponent(eid, api.AnimalInfo)!.species === "chicken",
  );
  expect(chickens.length).toBeGreaterThan(0);
  const chicken = chickens[0]!;
  for (const other of world.query(api.AnimalInfo) as number[]) {
    if (other !== chicken) world.destroyEntity(other);
  }
  const { a: tileA, b: tileB } = findAdjacentForagePair(map, "chicken");
  const eco = structuredClone(world.getComponent(worldEid, api.TownEcology)!);
  const forage = structuredClone(world.getComponent(worldEid, api.TownForage)!);
  const ax = tileA % map.width;
  const ay = Math.floor(tileA / map.width);
  for (let dy = -8; dy <= 8; dy += 1) {
    for (let dx = -8; dx <= 8; dx += 1) {
      const x = ax + dx;
      const y = ay + dy;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
      const tile = y * map.width + x;
      if (tile === tileB) continue;
      const biome = api.forageBiomeAtTile(map, tile);
      if (biome === null || !api.speciesCanForageBiome("chicken", biome)) continue;
      const before = eco.plantBiomass[tile] ?? 0;
      api.adjustPlantBiomass(eco, forage, map, tile, -before);
    }
  }
  const biomeB = api.forageBiomeAtTile(map, tileB)!;
  const capB = api.FORAGE_BIOME_DENSITY[biomeB];
  api.adjustPlantBiomass(eco, forage, map, tileB, capB - (eco.plantBiomass[tileB] ?? 0));
  world.setComponent(worldEid, api.TownEcology, eco);
  world.setComponent(worldEid, api.TownForage, forage);
  const startX = ax + 0.5;
  const startY = ay + 0.5;
  world.setTransform(chicken, { x: startX, y: startY, space: "default" });
  const life = { ...world.getComponent(chicken, api.AnimalLifecycle)! };
  world.setComponent(chicken, api.AnimalLifecycle, {
    ...life,
    ageTicks: life.maturityTicks + 100,
    lifespanTicks: Math.max(life.lifespanTicks, 100_000),
    satiety: 50,
    starveTicks: 0,
    pregnancy: null,
    reproductionCooldownUntilTick: 1_000_000,
    lastFedDay: 1,
  });
  world.setComponent(chicken, api.AnimalState, { behavior: "pecking" });
  const motion = api.buildAnimalMotion(tileA);
  motion.homeTile = tileA;
  motion.nextDecisionTick = 1_000_000;
  motion.nextFleeCheckTick = 1_000_000;
  motion.nextHuntCheckTick = 1_000_000;
  motion.huntReadyTick = 1_000_000;
  motion.fleeUntilTick = 0;
  motion.busyUntilTick = 0;
  motion.targetEid = null;
  world.setComponent(chicken, api.AnimalMotion, motion);
  return { server, world, worldEid, map, chicken, tileA, tileB, startX, startY };
}

interface SingleForagerScenario {
  server: WorldServer;
  world: any;
  worldEid: number;
  map: ReturnType<TownApi["generateTownMap"]>;
  animal: number;
  species: town.AnimalSpecies;
  tileA: number;
  tileB: number;
  startX: number;
  startY: number;
}

function setupSingleForagerScenario(
  api: TownApi,
  species: town.AnimalSpecies,
  options: {
    wild: boolean;
    tileA: number;
    tileB: number;
    homeTile?: number;
    clearRadius?: number;
    satiety?: number;
  },
): SingleForagerScenario {
  const { server, world, worldEid, map } = makeServer(api, {
    residentCount: 1,
    wildlifeCount: options.wild ? 20 : 0,
    domesticCount: options.wild ? 0 : 6,
  });
  const animals = (world.query(api.AnimalInfo) as number[]).filter(
    (eid) => world.getComponent(eid, api.AnimalInfo)!.species === species,
  );
  expect(animals.length, `${species} present`).toBeGreaterThan(0);
  const animal = animals[0]!;
  for (const other of world.query(api.AnimalInfo) as number[]) {
    if (other !== animal) world.destroyEntity(other);
  }
  const { tileA, tileB } = options;
  const eco = structuredClone(world.getComponent(worldEid, api.TownEcology)!);
  const forage = structuredClone(world.getComponent(worldEid, api.TownForage)!);
  const ax = tileA % map.width;
  const ay = Math.floor(tileA / map.width);
  const clearRadius = options.clearRadius ?? 8;
  for (let dy = -clearRadius; dy <= clearRadius; dy += 1) {
    for (let dx = -clearRadius; dx <= clearRadius; dx += 1) {
      const x = ax + dx;
      const y = ay + dy;
      if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
      const tile = y * map.width + x;
      if (tile === tileB) continue;
      const biome = api.forageBiomeAtTile(map, tile);
      if (biome === null || !api.speciesCanForageBiome(species, biome)) continue;
      const before = eco.plantBiomass[tile] ?? 0;
      api.adjustPlantBiomass(eco, forage, map, tile, -before);
    }
  }
  const biomeB = api.forageBiomeAtTile(map, tileB)!;
  const capB = api.FORAGE_BIOME_DENSITY[biomeB];
  api.adjustPlantBiomass(eco, forage, map, tileB, capB - (eco.plantBiomass[tileB] ?? 0));
  world.setComponent(worldEid, api.TownEcology, eco);
  world.setComponent(worldEid, api.TownForage, forage);
  const startX = ax + 0.5;
  const startY = ay + 0.5;
  world.setTransform(animal, { x: startX, y: startY, space: "default" });
  const life = { ...world.getComponent(animal, api.AnimalLifecycle)! };
  world.setComponent(animal, api.AnimalLifecycle, {
    ...life,
    ageTicks: life.maturityTicks + 100,
    lifespanTicks: Math.max(life.lifespanTicks, 100_000),
    satiety: options.satiety ?? 50,
    starveTicks: 0,
    pregnancy: null,
    reproductionCooldownUntilTick: 1_000_000,
    lastFedDay: 1,
  });
  world.setComponent(animal, api.AnimalState, {
    behavior: api.behaviorLabelForBase(species, "forage"),
  });
  const motion = api.buildAnimalMotion(tileA);
  motion.homeTile = options.homeTile ?? tileA;
  motion.nextDecisionTick = 1_000_000;
  motion.nextFleeCheckTick = 1_000_000;
  motion.nextHuntCheckTick = 1_000_000;
  motion.huntReadyTick = 1_000_000;
  motion.fleeUntilTick = 0;
  motion.busyUntilTick = 0;
  motion.targetEid = null;
  motion.nextForageSearchTick = 0;
  world.setComponent(animal, api.AnimalMotion, motion);
  return {
    server,
    world,
    worldEid,
    map,
    animal,
    species,
    tileA,
    tileB,
    startX,
    startY,
  };
}

function findPastureEdgePair(
  map: ReturnType<TownApi["generateTownMap"]>,
  species: town.AnimalSpecies,
): { a: number; b: number } {
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let y = 3; y < map.height - 3; y += 1) {
    for (let x = 3; x < map.width - 3; x += 1) {
      const a = y * map.width + x;
      if (map.tiles[a] !== town.TILE_PASTURE) continue;
      if (!town.isWalkableTile(map, x, y)) continue;
      for (const [dx, dy] of dirs) {
        const nx = x + dx;
        const ny = y + dy;
        const b = ny * map.width + nx;
        if (map.tiles[b] === town.TILE_PASTURE) continue;
        if (!town.isWalkableTile(map, nx, ny)) continue;
        const biome = town.forageBiomeAtTile(map, b);
        if (biome === null || !town.speciesCanForageBiome(species, biome)) continue;
        return { a, b };
      }
    }
  }
  throw new Error(`no pasture edge pair for ${species}`);
}

function findSearchStepLayout(
  map: ReturnType<TownApi["generateTownMap"]>,
): { center: number; ring2: number; ring3: number } {
  for (let y = 4; y < map.height - 5; y += 1) {
    for (let x = 4; x < map.width - 5; x += 1) {
      const center = y * map.width + x;
      const ring2 = (y + 2) * map.width + x;
      const ring3 = (y + 3) * map.width + x;
      const entries: Array<[number, number]> = [
        [x, y],
        [x, y + 2],
        [x, y + 3],
      ];
      let ok = true;
      for (const [tx, ty] of entries) {
        if (!town.isWalkableTile(map, tx, ty)) {
          ok = false;
          break;
        }
        const biome = town.forageBiomeAtTile(map, ty * map.width + tx);
        if (biome === null || !town.speciesCanForageBiome("deer", biome)) {
          ok = false;
          break;
        }
      }
      if (ok) return { center, ring2, ring3 };
    }
  }
  throw new Error("no ring layout for searchStep test");
}

describe("town foraging fixes: wild range, threshold margin, livestock, backoff and balance", () => {
  it("relocates a hungry wild animal to adjacent live forage even when far from its spawn anchor", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const pair = findAdjacentForagePair(map, "bird");
    const ax = pair.a % map.width;
    const ay = Math.floor(pair.a / map.width);
    const farTile =
      (ay > map.height / 2 ? 1 : map.height - 2) * map.width +
      (ax > map.width / 2 ? 1 : map.width - 2);
    const scenario = setupSingleForagerScenario(town, "bird", {
      wild: true,
      tileA: pair.a,
      tileB: pair.b,
      homeTile: farTile,
      clearRadius: 14,
    });
    expect(town.SPECIES_FORAGE_DEFS.bird.homeRangeRadius).toBe(0);
    scenario.server.step();
    const state = scenario.world.getComponent(scenario.animal, town.AnimalState)!;
    const motion = scenario.world.getComponent(scenario.animal, town.AnimalMotion)!;
    expect(state.behavior).toBe("wandering");
    expect(motion.destKey?.startsWith("forage:")).toBe(true);
    expect(motion.destTile).toBe(pair.b);
  });

  it("keeps high-foraging thresholds safely below the initial standing fraction", () => {
    const initialRatio = town.FORAGE_START_FRACTION;
    expect(initialRatio).toBeCloseTo(0.65, 6);
    for (const species of Object.keys(town.SPECIES_DEFS) as town.AnimalSpecies[]) {
      const base = town.founderAnimalGenome(town.DEFAULT_TOWN_SEED, species, 5);
      const high = {
        ...base,
        loci: { ...base.loci, foraging: [1000, 1000] as [number, number] },
      };
      const strategy = town.deriveAnimalForagingStrategy(species, high);
      expect(
        strategy.depletionThreshold,
        `${species} high-foraging threshold`,
      ).toBeLessThan(initialRatio - 0.05);
    }
    for (const species of ["chicken", "bird", "rabbit"] as const) {
      const base = town.founderAnimalGenome(town.DEFAULT_TOWN_SEED, species, 5);
      const high = {
        ...base,
        loci: { ...base.loci, foraging: [1000, 1000] as [number, number] },
      };
      expect(
        town.deriveAnimalForagingStrategy(species, high).depletionThreshold,
      ).toBeLessThan(initialRatio - 0.15);
    }
  });

  it("rejects equal-ratio relocation targets and backs off instead of churning", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const pair = findAdjacentForagePair(map, "chicken");
    const scenario = setupSingleForagerScenario(town, "chicken", {
      wild: false,
      tileA: pair.a,
      tileB: pair.b,
      clearRadius: 8,
    });
    const { world, worldEid, animal, tileA } = scenario;
    const eco = structuredClone(world.getComponent(worldEid, town.TownEcology)!);
    const forage = structuredClone(world.getComponent(worldEid, town.TownForage)!);
    const ax = tileA % map.width;
    const ay = Math.floor(tileA / map.width);
    for (let dy = -8; dy <= 8; dy += 1) {
      for (let dx = -8; dx <= 8; dx += 1) {
        const x = ax + dx;
        const y = ay + dy;
        if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
        const tile = y * map.width + x;
        const biome = town.forageBiomeAtTile(map, tile);
        if (biome === null || !town.speciesCanForageBiome("chicken", biome)) continue;
        const target = town.FORAGE_BIOME_DENSITY[biome] * 0.3;
        const before = eco.plantBiomass[tile] ?? 0;
        town.adjustPlantBiomass(eco, forage, map, tile, target - before);
      }
    }
    world.setComponent(worldEid, town.TownEcology, eco);
    world.setComponent(worldEid, town.TownForage, forage);
    const genome = world.getComponent(animal, town.AnimalGenome)!;
    const strategy = town.deriveAnimalForagingStrategy("chicken", genome);
    expect(
      town.findNearbyLiveForageTile(map, eco, "chicken", tileA, strategy, {
        currentRatio: town.localForagePatchRatio(map, eco, "chicken", tileA, strategy.patchRadius),
        seed: town.DEFAULT_TOWN_SEED,
        eid: animal,
        tick: 1,
      }),
    ).toBeNull();
    const before = world.getTransform(animal)!;
    scenario.server.step();
    const state = world.getComponent(animal, town.AnimalState)!;
    const motion = world.getComponent(animal, town.AnimalMotion)!;
    const after = world.getTransform(animal)!;
    expect(state.behavior).toBe("pecking");
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);
    expect(motion.destTile).toBeNull();
    expect(motion.nextForageSearchTick ?? 0).toBeGreaterThan(world.tick);
  });

  it("covers every ring with searchStep > 1 so an even-ring rich patch beats a farther decoy", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const { world, worldEid } = makeServer();
    const eco = structuredClone(world.getComponent(worldEid, town.TownEcology)!);
    const forage = structuredClone(world.getComponent(worldEid, town.TownForage)!);
    const layout = findSearchStepLayout(map);
    const cx = layout.center % map.width;
    const cy = Math.floor(layout.center / map.width);
    for (let dy = -6; dy <= 6; dy += 1) {
      for (let dx = -6; dx <= 6; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= map.width || y >= map.height) continue;
        const tile = y * map.width + x;
        if (tile === layout.ring2 || tile === layout.ring3) continue;
        const biome = town.forageBiomeAtTile(map, tile);
        if (biome === null || !town.speciesCanForageBiome("deer", biome)) continue;
        town.adjustPlantBiomass(eco, forage, map, tile, -(eco.plantBiomass[tile] ?? 0));
      }
    }
    const cap2 = town.FORAGE_BIOME_DENSITY[town.forageBiomeAtTile(map, layout.ring2)!];
    town.adjustPlantBiomass(eco, forage, map, layout.ring2, cap2 - eco.plantBiomass[layout.ring2]!);
    const cap3 = town.FORAGE_BIOME_DENSITY[town.forageBiomeAtTile(map, layout.ring3)!];
    town.adjustPlantBiomass(
      eco,
      forage,
      map,
      layout.ring3,
      cap3 * 0.65 - eco.plantBiomass[layout.ring3]!,
    );
    const genome = town.founderAnimalGenome(town.DEFAULT_TOWN_SEED, "deer", 1);
    const strategy = { ...town.deriveAnimalForagingStrategy("deer", genome), searchStep: 2 };
    const found = town.findNearbyLiveForageTile(map, eco, "deer", layout.center, strategy, {
      seed: town.DEFAULT_TOWN_SEED,
      eid: 3,
      tick: 11,
    });
    expect(found).not.toBeNull();
    expect(found!.tile).toBe(layout.ring2);
    expect(found!.distance).toBe(2);
  });

  it("lets livestock feed on grass/meadow when nearby pasture is depleted and still provisions daily", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const pair = findPastureEdgePair(map, "cow");
    const scenario = setupSingleForagerScenario(town, "cow", {
      wild: false,
      tileA: pair.a,
      tileB: pair.b,
      clearRadius: 16,
      satiety: 40,
    });
    const { server, world, worldEid, animal, map: scenarioMap } = scenario;
    expect(scenarioMap.tiles[pair.a]).toBe(town.TILE_PASTURE);
    expect(scenarioMap.tiles[pair.b]).not.toBe(town.TILE_PASTURE);
    server.step();
    const earlyState = world.getComponent(animal, town.AnimalState)!;
    const earlyMotion = world.getComponent(animal, town.AnimalMotion)!;
    expect(earlyState.behavior).toBe("wandering");
    expect(earlyMotion.destTile).toBe(pair.b);
    let arrived = false;
    for (let i = 0; i < 180; i += 1) {
      server.step();
      if (world.getComponent(animal, town.AnimalState)!.behavior === "grazing") {
        arrived = true;
        break;
      }
    }
    expect(arrived).toBe(true);
    const tr = world.getTransform(animal)!;
    expect(town.tileOfPosition(scenarioMap, tr.x, tr.y)).toBe(pair.b);
    const eco = world.getComponent(worldEid, town.TownEcology)!;
    const capB = town.FORAGE_BIOME_DENSITY[town.forageBiomeAtTile(scenarioMap, pair.b)!];
    expect(eco.plantBiomass[pair.b]!).toBeLessThan(capB);
    const life = { ...world.getComponent(animal, town.AnimalLifecycle)! };
    world.setComponent(animal, town.AnimalLifecycle, {
      ...life,
      satiety: 10,
      lastFedDay: 0,
    });
    server.step();
    const fed = world.getComponent(animal, town.AnimalLifecycle)!;
    expect(fed.satiety).toBeGreaterThanOrEqual(59.5);
    expect(fed.lastFedDay).toBe(1);
  });

  it("bounds failed forage searches under continuous depletion via transient backoff", () => {
    const { server, world, worldEid, map } = makeServer(town, {
      residentCount: 1,
      wildlifeCount: 40,
      domesticCount: 0,
    });
    const birds = (world.query(town.AnimalInfo) as number[]).filter(
      (eid) => world.getComponent(eid, town.AnimalInfo)!.species === "bird",
    );
    expect(birds.length).toBeGreaterThan(2);
    for (const other of world.query(town.AnimalInfo) as number[]) {
      if (!birds.includes(other)) world.destroyEntity(other);
    }
    const eco = structuredClone(world.getComponent(worldEid, town.TownEcology)!);
    eco.plantBiomass = eco.plantBiomass.map(() => 0);
    world.setComponent(worldEid, town.TownEcology, eco);
    const forage = structuredClone(world.getComponent(worldEid, town.TownForage)!);
    for (const key of Object.keys(forage.biomes) as town.ForageBiome[]) {
      forage.biomes[key].biomass = 0;
    }
    world.setComponent(worldEid, town.TownForage, forage);
    for (const eid of birds) {
      const life = { ...world.getComponent(eid, town.AnimalLifecycle)! };
      world.setComponent(eid, town.AnimalLifecycle, {
        ...life,
        ageTicks: life.maturityTicks + 100,
        satiety: 40,
        starveTicks: 0,
      });
      world.setComponent(eid, town.AnimalState, { behavior: "pecking" });
      const motion = town.buildAnimalMotion(
        town.tileOfPosition(map, world.getTransform(eid)!.x, world.getTransform(eid)!.y),
      );
      motion.nextDecisionTick = 1_000_000;
      motion.nextFleeCheckTick = 1_000_000;
      motion.nextHuntCheckTick = 1_000_000;
      motion.nextForageSearchTick = 0;
      world.setComponent(eid, town.AnimalMotion, motion);
    }
    const last = new Map<number, number>(
      birds.map((eid) => [eid, world.getComponent(eid, town.AnimalMotion)!.nextForageSearchTick ?? 0]),
    );
    const searchAttempts = new Map<number, number>(birds.map((eid) => [eid, 0]));
    const ticks = 80;
    for (let t = 0; t < ticks; t += 1) {
      server.step();
      for (const eid of birds) {
        const next = world.getComponent(eid, town.AnimalMotion)!.nextForageSearchTick ?? 0;
        if (next > (last.get(eid) ?? 0)) {
          searchAttempts.set(eid, (searchAttempts.get(eid) ?? 0) + 1);
        }
        last.set(eid, next);
      }
    }
    for (const eid of birds) {
      const attempts = searchAttempts.get(eid) ?? 0;
      expect(attempts, `bird ${eid} attempts`).toBeGreaterThanOrEqual(1);
      expect(attempts, `bird ${eid} attempts`).toBeLessThanOrEqual(Math.ceil(ticks / 8) + 1);
    }
  });

  it("never leaves a forced move decision standing still with no destination", () => {
    const map = town.generateTownMap(town.DEFAULT_TOWN_SEED);
    const pair = findAdjacentForagePair(map, "bird");
    const scenario = setupSingleForagerScenario(town, "bird", {
      wild: true,
      tileA: pair.a,
      tileB: pair.b,
      clearRadius: 4,
      satiety: 60,
    });
    const { server, world, animal } = scenario;
    let sawWandering = false;
    let previousX = world.getTransform(animal)!.x;
    let previousY = world.getTransform(animal)!.y;
    let staticWanderingTicks = 0;
    for (let i = 0; i < 120; i += 1) {
      const motion = world.getComponent(animal, town.AnimalMotion)!;
      motion.nextDecisionTick = 0;
      motion.nextFleeCheckTick = 1_000_000;
      motion.nextHuntCheckTick = 1_000_000;
      server.step();
      const state = world.getComponent(animal, town.AnimalState)!;
      const afterMotion = world.getComponent(animal, town.AnimalMotion)!;
      const tr = world.getTransform(animal)!;
      const moved = Math.hypot(tr.x - previousX, tr.y - previousY) > 1e-9;
      if (state.behavior === "wandering") {
        sawWandering = true;
        const inactive = afterMotion.destTile === null || town.isAtDestination(afterMotion);
        if (!moved && inactive) staticWanderingTicks += 1;
        else staticWanderingTicks = 0;
        expect(staticWanderingTicks, `tick ${i}`).toBeLessThanOrEqual(1);
        if (!inactive) {
          expect(afterMotion.destTile).not.toBeNull();
          expect(afterMotion.destKey).not.toBeNull();
        }
      } else {
        staticWanderingTicks = 0;
      }
      previousX = tr.x;
      previousY = tr.y;
    }
    expect(sawWandering).toBe(true);
  });

  it("sustains wild rabbit and bird populations over five days with bounded starvation and decent satiety", () => {
    const { server, world, worldEid } = makeServer(town, {
      residentCount: 1,
      wildlifeCount: 40,
      domesticCount: 0,
    });
    for (let i = 0; i < 5 * 2400; i += 1) server.step();
    const stats = world.getComponent(worldEid, town.TownStats)!;
    expect(stats.starvationDeaths).toBeLessThanOrEqual(1);
    const sums: Record<string, { count: number; total: number }> = {
      rabbit: { count: 0, total: 0 },
      bird: { count: 0, total: 0 },
    };
    for (const eid of world.query(town.AnimalInfo) as number[]) {
      const info = world.getComponent(eid, town.AnimalInfo)!;
      if (info.species !== "rabbit" && info.species !== "bird") continue;
      const life = world.getComponent(eid, town.AnimalLifecycle)!;
      sums[info.species]!.count += 1;
      sums[info.species]!.total += life.satiety;
    }
    expect(sums.rabbit!.count).toBeGreaterThan(0);
    expect(sums.bird!.count).toBeGreaterThan(0);
    expect(sums.rabbit!.total / sums.rabbit!.count).toBeGreaterThanOrEqual(60);
    expect(sums.bird!.total / sums.bird!.count).toBeGreaterThanOrEqual(60);
  }, 30000);
});
