import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { silentLogger } from "../../src/core/logger.js";
import type { World } from "../../src/core/world.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import { WorldHost } from "../../src/server/host.js";
import { WorldServer } from "../../src/server/world-server.js";

type SurvivalModule = typeof import("../../games/survival/index.js");

const ENV_KEYS = [
  "SURVIVAL_SCENARIO",
  "SURVIVAL_TOWN_SEED",
  "SURVIVAL_TOWN_MAP_SIZE",
  "SURVIVAL_TOWN_NPC_COUNT",
  "SURVIVAL_LIFE_SEED",
  "SURVIVAL_LIFE_MAP_SIZE",
  "SURVIVAL_LIFE_NPC_COUNT",
  "SURVIVAL_WORLD_SCALE",
  "SURVIVAL_MAP_SEED",
  "SURVIVAL_ISLET_SEED",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];

function clearEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

async function loadSurvival(env: Partial<Record<EnvKey, string>> = {}): Promise<SurvivalModule> {
  vi.resetModules();
  vi.unstubAllEnvs();
  clearEnv();
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) vi.stubEnv(key, value);
  }
  return import("../../games/survival/index.js");
}

async function loadLife(env: Partial<Record<EnvKey, string>> = {}): Promise<SurvivalModule> {
  return loadSurvival({ SURVIVAL_SCENARIO: "island-life", ...env });
}

beforeEach(() => {
  clearEnv();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  clearEnv();
});

afterAll(() => {
  vi.unstubAllEnvs();
  clearEnv();
});

function makeServer(
  S: SurvivalModule,
  worldId: string,
  onGameEvent?: (event: { name: string; payload?: unknown; tick: number }) => void,
): WorldServer {
  return new WorldServer({
    game: S.survivalGame,
    worldId,
    tickRate: 20,
    viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
    ...(onGameEvent !== undefined ? { onGameEvent } : {}),
  });
}

function worldSummary(world: World): unknown {
  return world.entityIds().map((eid) => ({
    id: eid,
    kind: world.getKind(eid),
    transform: world.getTransform(eid),
    components: world
      .getComponentEntries(eid)
      .map(([type, value]) => [type.name, value] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  }));
}

function lifePersistedSummary(world: World, S: SurvivalModule): unknown {
  const worldEid = world.findByKind("world")[0]!;
  const sorted = (ids: number[]) => ids.slice().sort((a, b) => a - b);
  return {
    lifeEcology: world.getComponent(worldEid, S.LifeEcology),
    lifeSettlements: world.getComponent(worldEid, S.LifeSettlements),
    agents: sorted(world.query(S.LifeAgent)).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
      villager: world.getComponent(eid, S.Villager),
      agent: world.getComponent(eid, S.LifeAgent),
      bonds: world.getComponent(eid, S.LifeBonds),
      inventory: world.getComponent(eid, S.Inventory),
    })),
    creatures: sorted(world.query(S.LifeCreature)).map((eid) => ({
      eid,
      kind: world.getKind(eid),
      transform: world.getTransform(eid),
      health: world.getComponent(eid, S.Health),
      creature: world.getComponent(eid, S.LifeCreature),
    })),
    resources: sorted(world.query(S.ResourceNode)).map((eid) => ({
      eid,
      kind: world.getKind(eid),
      transform: world.getTransform(eid),
      node: world.getComponent(eid, S.ResourceNode),
    })),
    campfires: sorted(world.findByKind("campfire")).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
      campfire: world.getComponent(eid, S.Campfire),
    })),
    shelters: sorted(world.findByKind("shelter")).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
      shelter: world.getComponent(eid, S.LifeShelter),
    })),
    crops: sorted(world.findByKind("crop")).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
      crop: world.getComponent(eid, S.Crop),
    })),
    storehouses: sorted(world.findByKind("storehouse")).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
      storage: world.getComponent(eid, S.LifeStorage),
    })),
    workshops: sorted(world.findByKind("workshop")).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
    })),
  };
}

describe("island-life activation, configuration and components", () => {
  it("keeps default survival unchanged when no scenario env is set", async () => {
    const S = await loadSurvival();
    expect(S.SURVIVAL_SCENARIO).toBeNull();
    expect(S.ISLAND_LIFE_ENABLED).toBe(false);
    expect(S.ISLAND_TOWN_ENABLED).toBe(false);
    expect(S.survivalGame.id).toBe("survival-island");
    expect(S.SURVIVAL_DEFAULT_VIEW_RADIUS).toBe(24);
    expect(S.ALL_COMPONENTS).toHaveLength(27);
    expect(S.ALL_COMPONENTS.map((component) => component.name)).not.toContain("LifeAgent");
    expect(S.ALL_COMPONENTS.map((component) => component.name)).not.toContain("LifeEcology");
    expect(S.ALL_COMPONENTS.map((component) => component.name)).not.toContain("LifeSettlements");
    expect(S.ISLAND_LIFE_COMPONENTS).toHaveLength(9);
    expect(S.MAP_WIDTH).toBe(64);
    expect(S.MAP_SEED).toBe(0x15a1d0);
    expect(S.SPACE_NAMES.default).toBe("主岛");
    expect("saveState" in S.survivalGame).toBe(false);
    expect("restoreState" in S.survivalGame).toBe(false);
    // Scenario components exist as tokens but are not registered by default.
    expect(S.LifeAgent).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeEcology).toMatchObject({ replicated: false, persist: true });
    expect(S.LifeSettlements).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeStorage).toMatchObject({ replicated: true, persist: true });
  });

  it("enables island-life with the scenario game id, components and snapshot hooks", async () => {
    const S = await loadLife();
    expect(S.SURVIVAL_SCENARIO).toBe("island-life");
    expect(S.ISLAND_LIFE_ENABLED).toBe(true);
    expect(S.ISLAND_TOWN_ENABLED).toBe(false);
    expect(S.ISLAND_LIFE_CONFIG).toEqual({
      scenario: "island-life",
      seed: 0x1f1fe,
      mapSize: 128,
      npcCount: 50,
    });
    expect(S.survivalGame.id).toBe("survival-island-life");
    expect(S.survivalGame.saveState).toBeTypeOf("function");
    expect(S.survivalGame.restoreState).toBeTypeOf("function");
    expect(S.SURVIVAL_DEFAULT_VIEW_RADIUS).toBe(192);
    expect(S.ALL_COMPONENTS).toHaveLength(27);
    expect(S.survivalGame.components).toHaveLength(27 + 9);
    expect(S.survivalGame.components).toEqual([
      ...S.ALL_COMPONENTS,
      ...S.ISLAND_LIFE_COMPONENTS,
    ]);
    expect(S.survivalGame.systems).toHaveLength(S.survivalSystems.length + 4);
    expect(S.LifeAgent).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeCreature).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeEcology).toMatchObject({ replicated: false, persist: true });
    expect(S.LifeBonds).toMatchObject({ replicated: false, persist: true });
    expect(S.LifeShelter).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeSettlements).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeStorage).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeStorage.replicateEveryTicks).toBe(8);
    expect(S.LifeTasks).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeTasks.replicateEveryTicks).toBe(10);
    expect(S.LifeAgent.replicateEveryTicks).toBe(4);
    expect(S.LifeCreature.replicateEveryTicks).toBe(4);
    expect(S.LifeSettlements.replicateEveryTicks).toBe(10);
    expect(S.Villager).toMatchObject({ replicated: true, persist: true });
    // Default factory stays the default game id even when a scenario is loaded.
    const defaultGame = S.createSurvivalGame();
    expect(defaultGame.id).toBe("survival-island");
    expect("saveState" in defaultGame).toBe(false);
    const lifeFactory = S.createIslandLifeGame();
    expect(lifeFactory.id).toBe("survival-island-life");
  });

  it("applies custom life env values and shares the named 希望岛 map", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "12345",
      SURVIVAL_LIFE_MAP_SIZE: "96",
      SURVIVAL_LIFE_NPC_COUNT: "12",
      SURVIVAL_MAP_SEED: "not-a-number-ignored",
    });
    expect(S.ISLAND_LIFE_CONFIG).toEqual({
      scenario: "island-life",
      seed: 12345,
      mapSize: 96,
      npcCount: 12,
    });
    expect(S.MAP_WIDTH).toBe(96);
    expect(S.MAP_HEIGHT).toBe(96);
    expect(S.MAP_SEED).toBe(12345);
    expect(S.SURVIVAL_MAP).toEqual(S.generateIslandLifeMap(12345, 96));
    expect(S.SURVIVAL_MAP).not.toEqual(S.generateIslandTownMap(12345, 96));
    const payload = S.buildMapPayload(S.DEFAULT_SPACE);
    expect(payload).toMatchObject({ space: "default", name: "希望岛", width: 96, height: 96 });
    expect(payload.biomes["5"]).toBe("path");
    expect(S.SURVIVAL_MAP.tiles).toHaveLength(96 * 96);

    const content = S.buildIslandLifeContentPayload();
    expect(content.scenario).toEqual({
      id: "island-life",
      seed: 12345,
      mapSize: 96,
      npcCount: 12,
      ecologyGrid: 64,
      ecologyStepTicks: 30,
      stages: {
        order: ["survival", "camp", "village", "town"],
        labels: { survival: "求生", camp: "营地", village: "村落", town: "城镇" },
        thresholds: {
          camp: { ...S.LIFE_STAGE_THRESHOLDS.camp },
          village: { ...S.LIFE_STAGE_THRESHOLDS.village },
          town: { ...S.LIFE_STAGE_THRESHOLDS.town },
        },
        regressTicks: { ...S.LIFE_STAGE_REGRESS_TICKS },
      },
    });
    expect(content.life.goals).toContain("eat");
    expect(content.life.goals).toContain("shelter");
    expect(content.life.goals).toContain("leisure");
    expect(content.life.goals).toContain("build_storehouse");
    expect(content.life.goals).toContain("build_workshop");
    expect(content.life.goals).toContain("farm");
    expect(content.life.goals).toContain("stockpile");
    expect(content.life.goals).toContain("task_food");
    expect(content.life.goals).toContain("task_harvest");
    expect(content.life.goals).toContain("task_tool");
    expect(content.life.actions).toContain("hunting");
    expect(content.life.actions).toContain("relaxing");
    expect(content.life.actions).toContain("farming");
    expect(content.life.actions).toContain("storing");
    expect(content.life.buildings.campfire.cost).toEqual({ wood: 3, stone: 2 });
    expect(content.life.buildings.shelter).toMatchObject({
      cost: { wood: 5, stone: 1 },
      capacity: 6,
    });
    expect(content.life.buildings.storehouse).toMatchObject({
      cost: { wood: 6, stone: 2 },
      workTicks: 90,
      capacity: 60,
    });
    expect(content.life.buildings.workshop).toMatchObject({
      cost: { wood: 6, stone: 3 },
      workTicks: 100,
    });
    expect(JSON.parse(JSON.stringify(content))).toEqual(content);
    const defaultContent = S.buildContentPayload();
    expect("scenario" in defaultContent).toBe(false);
    expect("life" in defaultContent).toBe(false);
  });

  it("generates a deterministic planned island with regions, freshwater, trails and zoned village sites", async () => {
    const S = await loadLife();
    const plan = S.getIslandLifePlan(S.ISLAND_LIFE_CONFIG.seed, S.ISLAND_LIFE_CONFIG.mapSize);
    expect(plan.version).toBe(S.ISLAND_LIFE_LAYOUT_VERSION);
    expect(plan.map).toBe(S.SURVIVAL_MAP);
    expect(plan.sites).toHaveLength(4);
    expect(plan.pathTiles.length).toBeGreaterThan(150);
    const regions = new Map(plan.regions.map((region) => [region.name, region]));
    expect(regions.get("freshwater")?.tileCount).toBeGreaterThan(40);
    expect(regions.get("freshwater")?.label).toBe("淡水");
    expect(regions.get("beach")?.tileCount).toBeGreaterThan(500);
    expect(regions.get("forest")?.tileCount).toBeGreaterThan(500);
    expect(regions.get("highland")?.tileCount).toBeGreaterThan(80);
    expect(regions.get("village")?.tileCount).toBeGreaterThan(800);
    expect(regions.get("trail")?.tileCount).toBeGreaterThan(20);
    for (const region of plan.regions) {
      expect(region.tileCount).toBeGreaterThan(0);
      expect(region.centroid.x).toBeGreaterThanOrEqual(0);
      expect(region.centroid.y).toBeGreaterThanOrEqual(0);
      expect(region.bounds.maxX).toBeGreaterThanOrEqual(region.bounds.minX);
      expect(region.bounds.maxY).toBeGreaterThanOrEqual(region.bounds.minY);
    }
    const width = plan.size;
    const kindCounts = new Map<string, number>();
    const allLotTiles = new Set<number>();
    for (const site of plan.sites) {
      const center = S.tileAt(plan.map, site.tx, site.ty);
      expect(center).toBe(S.TILE_PATH);
      expect(site.spawnTiles.length).toBeGreaterThan(40);
      let siteLots = 0;
      for (const lot of site.lots) {
        siteLots += 1;
        expect(S.tileAt(plan.map, lot.tx, lot.ty)).toBe(S.TILE_PATH);
        expect(S.isPositionSafeFromTide(plan.map, lot.x, lot.y, S.PLAYER_RADIUS)).toBe(true);
        expect(Math.hypot(lot.x - site.x, lot.y - site.y)).toBeLessThanOrEqual(site.radius);
        const idx = lot.ty * width + lot.tx;
        expect(allLotTiles.has(idx)).toBe(false);
        allLotTiles.add(idx);
        kindCounts.set(site.id + ":" + lot.kind, (kindCounts.get(site.id + ":" + lot.kind) ?? 0) + 1);
      }
      expect(siteLots).toBe(24);
      expect(kindCounts.get(site.id + ":campfire")).toBe(4);
      expect(kindCounts.get(site.id + ":storehouse")).toBe(1);
      expect(kindCounts.get(site.id + ":workshop")).toBe(1);
      expect(kindCounts.get(site.id + ":shelter")).toBeGreaterThanOrEqual(6);
      expect(kindCounts.get(site.id + ":crop")).toBeGreaterThanOrEqual(3);
      for (const spawn of site.spawnTiles) {
        const tx = Math.floor(spawn.x);
        const ty = Math.floor(spawn.y);
        expect(S.tileAt(plan.map, tx, ty)).toBe(S.TILE_GRASS);
        expect(S.isPositionSafeFromTide(plan.map, spawn.x, spawn.y, S.PLAYER_RADIUS)).toBe(true);
      }
    }
    for (let i = 0; i < plan.sites.length; i += 1) {
      for (let j = i + 1; j < plan.sites.length; j += 1) {
        const a = plan.sites[i]!;
        const b = plan.sites[j]!;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.radius + b.radius);
      }
    }
    // Every site's plaza is connected to the central plaza through path tiles.
    const pathSet = new Set(plan.pathTiles);
    const centerIdx = Math.floor(plan.size / 2) * width + Math.floor(plan.size / 2);
    expect(pathSet.has(centerIdx)).toBe(true);
    const seen = new Set<number>([centerIdx]);
    const queue = [centerIdx];
    for (let head = 0; head < queue.length; head += 1) {
      const idx = queue[head]!;
      const tx = idx % width;
      const ty = Math.floor(idx / width);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = tx + dx;
        const ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= plan.size) continue;
        const next = ny * width + nx;
        if (seen.has(next) || !pathSet.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    for (const site of plan.sites) {
      expect(seen.has(site.ty * width + site.tx)).toBe(true);
    }
    // Same seed/size reproduces identical geometry and metadata.
    const again = S.getIslandLifePlan(S.ISLAND_LIFE_CONFIG.seed, S.ISLAND_LIFE_CONFIG.mapSize);
    expect(again.sites).toEqual(plan.sites);
    expect(again.regions).toEqual(plan.regions);
    expect(again.map.tiles).toEqual(plan.map.tiles);
    // Initial resources include planned local quotas near every village.
    const world = makeServer(S, "life-plan-resources").world;
    for (const site of plan.sites) {
      const near: Record<string, number> = {};
      for (const eid of world.query(S.ResourceNode)) {
        const t = world.getTransform(eid)!;
        if (Math.hypot(t.x - site.x, t.y - site.y) <= site.radius + 12) {
          const kind = world.getKind(eid)!;
          near[kind] = (near[kind] ?? 0) + 1;
        }
      }
      expect(near.stone ?? 0).toBeGreaterThanOrEqual(1);
      expect(near.tree ?? 0).toBeGreaterThanOrEqual(1);
      expect(near.berry_bush ?? 0).toBeGreaterThanOrEqual(1);
    }
  });

  it("keeps island-town working and rejects invalid scenario/life env values", async () => {
    const town = await loadSurvival({ SURVIVAL_SCENARIO: "island-town" });
    expect(town.survivalGame.id).toBe("survival-island-town");
    expect(town.ISLAND_LIFE_ENABLED).toBe(false);
    expect(town.ISLAND_TOWN_ENABLED).toBe(true);
    // Valid life env is validated at load even when island-town/default runs.
    const defaultWithLifeEnv = await loadSurvival({
      SURVIVAL_LIFE_SEED: "42",
      SURVIVAL_LIFE_MAP_SIZE: "96",
      SURVIVAL_LIFE_NPC_COUNT: "8",
    });
    expect(defaultWithLifeEnv.survivalGame.id).toBe("survival-island");
    expect(defaultWithLifeEnv.ISLAND_LIFE_CONFIG).toEqual({
      scenario: "island-life",
      seed: 0x1f1fe,
      mapSize: 128,
      npcCount: 50,
    });
    expect(defaultWithLifeEnv.MAP_WIDTH).toBe(64);

    for (const bad of ["city", "island", "bogus"]) {
      await expect(
        loadSurvival({ SURVIVAL_SCENARIO: bad }),
        `scenario ${bad}`,
      ).rejects.toThrow(/Invalid SURVIVAL_SCENARIO/);
    }
    const empty = await loadSurvival({ SURVIVAL_SCENARIO: "" });
    expect(empty.survivalGame.id).toBe("survival-island");

    for (const bad of ["abc", "", " ", "-1", "1.5", "NaN", "9007199254740992"]) {
      await expect(
        loadSurvival({ SURVIVAL_LIFE_SEED: bad }),
        `seed ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_LIFE_SEED/);
    }
    for (const bad of ["abc", "", "63", "193", "1.5", "128.5"]) {
      await expect(
        loadLife({ SURVIVAL_LIFE_MAP_SIZE: bad }),
        `mapSize ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_LIFE_MAP_SIZE/);
    }
    for (const bad of ["abc", "", "1", "201", "1.5", "-3"]) {
      await expect(
        loadLife({ SURVIVAL_LIFE_NPC_COUNT: bad }),
        `npcCount ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_LIFE_NPC_COUNT/);
    }
  });
});

describe("island-life world spawn and local ecology initialization", () => {
  it("spawns 50 deterministic islanders with safe random positions, components and bounded ecology", async () => {
    const S = await loadLife();
    const serverA = makeServer(S, "life-spawn-a");
    const serverB = makeServer(S, "life-spawn-b");
    const worldA = serverA.world;
    const worldB = serverB.world;
    const worldEid = worldA.findByKind("world")[0]!;
    expect(worldA.hasComponent(worldEid, S.LifeEcology)).toBe(true);
    expect(worldA.hasComponent(worldEid, S.LifeSettlements)).toBe(true);
    expect(worldA.getComponent(worldEid, S.LifeSettlements)).toEqual({
      settlements: [],
      nextId: 1,
    });
    const ecology = worldA.getComponent(worldEid, S.LifeEcology)!;
    expect(ecology.width).toBe(S.LIFE_ECOLOGY_SIZE);
    expect(ecology.height).toBe(S.LIFE_ECOLOGY_SIZE);
    expect(ecology.grass).toHaveLength(4096);
    expect(ecology.moisture).toHaveLength(4096);
    expect(ecology.fish).toHaveLength(4096);
    let grassTotal = 0;
    let fishTotal = 0;
    let moistureTotal = 0;
    for (let i = 0; i < 4096; i += 1) {
      const grass = ecology.grass[i]!;
      const moisture = ecology.moisture[i]!;
      const fish = ecology.fish[i]!;
      expect(Number.isFinite(grass)).toBe(true);
      expect(Number.isFinite(moisture)).toBe(true);
      expect(Number.isFinite(fish)).toBe(true);
      expect(grass).toBeGreaterThanOrEqual(0);
      expect(grass).toBeLessThanOrEqual(100);
      expect(moisture).toBeGreaterThanOrEqual(0);
      expect(moisture).toBeLessThanOrEqual(100);
      expect(fish).toBeGreaterThanOrEqual(0);
      expect(fish).toBeLessThanOrEqual(100);
      // A cell is either a land cell (grass, fish==0) or contains water
      // (grass==0, fish>0).
      expect(grass > 0 && fish > 0).toBe(false);
      grassTotal += grass;
      fishTotal += fish;
      moistureTotal += moisture;
    }
    expect(grassTotal).toBeGreaterThan(1000);
    expect(fishTotal).toBeGreaterThan(1000);
    expect(moistureTotal / 4096).toBeGreaterThan(30);

    // Verify the water/land invariant directly against map tiles.
    const map = S.SURVIVAL_MAP;
    const waterCells = new Set<number>();
    for (let ty = 0; ty < map.height; ty += 1) {
      for (let tx = 0; tx < map.width; tx += 1) {
        if (S.tileAt(map, tx, ty) !== S.TILE_WATER) continue;
        const cx = Math.min(63, Math.floor((tx / map.width) * 64));
        const cy = Math.min(63, Math.floor((ty / map.height) * 64));
        waterCells.add(cy * 64 + cx);
      }
    }
    for (let cell = 0; cell < 4096; cell += 1) {
      if (waterCells.has(cell)) {
        expect(ecology.grass[cell]).toBe(0);
        expect(ecology.fish[cell]).toBeGreaterThan(0);
        expect(ecology.moisture[cell]).toBe(100);
      } else {
        expect(ecology.fish[cell]).toBe(0);
      }
    }

    const agentEids = worldA.query(S.LifeAgent);
    expect(agentEids).toHaveLength(50);
    const tiles = new Set<string>();
    const ids = new Set<string>();
    const names = new Set<string>();
    let maxCenterDistance = 0;
    const center = { x: S.MAP_WIDTH / 2, y: S.MAP_HEIGHT / 2 };
    for (const eid of agentEids) {
      expect(worldA.getKind(eid)).toBe("villager");
      const transform = worldA.getTransform(eid)!;
      expect(transform.space).toBe(S.DEFAULT_SPACE);
      const tile = S.tileAtPosition(S.SURVIVAL_MAP, transform.x, transform.y);
      expect(tile).not.toBe(S.TILE_WATER);
      expect(tile).not.toBe(S.TILE_SAND);
      expect(S.isPositionSafeFromTide(S.SURVIVAL_MAP, transform.x, transform.y, S.PLAYER_RADIUS)).toBe(
        true,
      );
      const key = S.tileKeyAtPosition(transform.x, transform.y);
      expect(tiles.has(key)).toBe(false);
      tiles.add(key);
      maxCenterDistance = Math.max(
        maxCenterDistance,
        Math.hypot(transform.x - center.x, transform.y - center.y),
      );
      const villager = worldA.getComponent(eid, S.Villager)!;
      const agent = worldA.getComponent(eid, S.LifeAgent)!;
      const inventory = worldA.getComponent(eid, S.Inventory)!;
      const bonds = worldA.getComponent(eid, S.LifeBonds)!;
      expect(villager.id).toMatch(/^islander-\d{3}$/);
      expect(villager.name).toMatch(/^岛民-\d{3}$/);
      expect(villager.role).toBe("settler");
      expect(agent.id).toBe(villager.id);
      expect(agent.name).toBe(villager.name);
      expect(agent.goal).toBe("idle");
      expect(agent.action).toBe("idle");
      expect(agent.settlementId).toBeNull();
      expect(agent.stage).toBe("survival");
      for (const keyName of [
        "hunger",
        "thirst",
        "energy",
        "warmth",
        "social",
        "health",
      ] as const) {
        expect(agent[keyName]).toBeGreaterThanOrEqual(0);
        expect(agent[keyName]).toBeLessThanOrEqual(100);
      }
      expect(inventory.slots).toHaveLength(8);
      expect(inventory.slots.every((slot) => slot === null)).toBe(true);
      expect(bonds).toEqual({ bonds: [] });
      expect(worldA.hasComponent(eid, S.PlayerInfo)).toBe(false);
      expect(ids.has(agent.id)).toBe(false);
      expect(names.has(agent.name)).toBe(false);
      ids.add(agent.id);
      names.add(agent.name);
    }
    // Planned spawns are spread across the island's villages, not clustered
    // at a single town center.
    expect(maxCenterDistance).toBeGreaterThan(30);
    const plan = S.getIslandLifePlan(S.ISLAND_LIFE_CONFIG.seed, S.ISLAND_LIFE_CONFIG.mapSize);
    expect(
      plan.sites.map((site) =>
        worldA.query(S.LifeAgent).filter((eid) => {
          const t = worldA.getTransform(eid)!;
          return Math.hypot(t.x - site.x, t.y - site.y) <= site.radius;
        }).length,
      ),
    ).toEqual([18, 12, 10, 10]);

    // Initial resources and animals.
    const resourceCounts: Record<string, number> = {};
    for (const eid of worldA.query(S.ResourceNode)) {
      if (worldA.getTransform(eid)?.space !== S.DEFAULT_SPACE) continue;
      const kind = worldA.getKind(eid)!;
      resourceCounts[kind] = (resourceCounts[kind] ?? 0) + 1;
      expect(worldA.getComponent(eid, S.ResourceNode)!.remaining).toBeGreaterThan(0);
    }
    expect(resourceCounts).toEqual({
      tree: S.RESOURCE_DEFS.tree.count,
      driftwood: S.RESOURCE_DEFS.driftwood.count,
      stone: S.RESOURCE_DEFS.stone.count,
      berry_bush: S.RESOURCE_DEFS.berry_bush.count,
      iron_rock: S.RESOURCE_DEFS.iron_rock.count,
      herb: S.RESOURCE_DEFS.herb.count,
    });
    let rabbits = 0;
    let boars = 0;
    let wolves = 0;
    for (const eid of worldA.findByKind("rabbit")) {
      if (worldA.getTransform(eid)?.space !== S.DEFAULT_SPACE) continue;
      rabbits += 1;
      const creature = worldA.getComponent(eid, S.LifeCreature)!;
      expect(creature.species).toBe("rabbit");
      expect(["m", "f"]).toContain(creature.sex);
      expect(worldA.getComponent(eid, S.Health)?.current).toBeGreaterThan(0);
    }
    for (const eid of worldA.findByKind("boar")) {
      if (worldA.getTransform(eid)?.space !== S.DEFAULT_SPACE) continue;
      boars += 1;
      expect(worldA.getComponent(eid, S.LifeCreature)?.species).toBe("boar");
    }
    for (const eid of worldA.findByKind("wolf")) {
      if (worldA.getTransform(eid)?.space !== S.DEFAULT_SPACE) continue;
      wolves += 1;
      expect(worldA.getComponent(eid, S.LifeCreature)?.species).toBe("wolf");
      expect(worldA.getComponent(eid, S.Health)?.current).toBeGreaterThan(0);
    }
    expect(rabbits).toBe(S.RABBIT_COUNT);
    expect(boars).toBe(S.BOAR_COUNT);
    expect(wolves).toBe(S.ISLAND_LIFE_WOLF_COUNT);

    // Every initial rabbit/boar (including the secondary islet) gets LifeCreature.
    for (const kind of ["rabbit", "boar"] as const) {
      for (const eid of worldA.findByKind(kind)) {
        expect(worldA.getComponent(eid, S.LifeCreature)).toBeDefined();
      }
    }

    // Determinism across independently created fresh worlds.
    expect(worldSummary(worldB)).toEqual(worldSummary(worldA));
  });

  it("spawns animals in compact herds, keeps them cohesive while roaming, and passes herd ids to offspring", async () => {
    const S = await loadLife();
    const server = makeServer(S, "life-herds");
    const world = server.world;
    const step = () => server.step();
    const mainAnimals = () =>
      world
        .query(S.LifeCreature)
        .slice()
        .sort((a, b) => a - b)
        .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE)
        .map((eid) => {
          const creature = world.getComponent(eid, S.LifeCreature)!;
          const transform = world.getTransform(eid)!;
          return { eid, creature, x: transform.x, y: transform.y };
        });
    const groupStats = () => {
      const byKey = new Map<string, Array<{ eid: number; x: number; y: number; sex: string }>>();
      for (const animal of mainAnimals()) {
        const key = `${animal.creature.species}:${animal.creature.herdId}`;
        const list = byKey.get(key) ?? [];
        list.push({ eid: animal.eid, x: animal.x, y: animal.y, sex: animal.creature.sex });
        byKey.set(key, list);
      }
      const result: Array<{
        key: string;
        species: string;
        herdId: string;
        members: Array<{ eid: number; x: number; y: number; sex: string }>;
        x: number;
        y: number;
        maxRadius: number;
        avgRadius: number;
      }> = [];
      for (const [key, members] of byKey) {
        let sx = 0;
        let sy = 0;
        for (const member of members) {
          sx += member.x;
          sy += member.y;
        }
        const x = sx / members.length;
        const y = sy / members.length;
        let maxRadius = 0;
        let sumRadius = 0;
        for (const member of members) {
          const d = Math.hypot(member.x - x, member.y - y);
          maxRadius = Math.max(maxRadius, d);
          sumRadius += d;
        }
        const species = key.slice(0, key.indexOf(":"));
        result.push({
          key,
          species,
          herdId: key.slice(key.indexOf(":") + 1),
          members,
          x,
          y,
          maxRadius,
          avgRadius: sumRadius / members.length,
        });
      }
      return result;
    };

    const initialAnimals = mainAnimals();
    expect(initialAnimals).toHaveLength(
      S.RABBIT_COUNT + S.BOAR_COUNT + S.ISLAND_LIFE_WOLF_COUNT,
    );
    for (const animal of initialAnimals) {
      expect(animal.creature.herdId).toMatch(/^(rabbit|boar|wolf)-[1-9]\d*$/);
      expect(animal.creature.herdId.startsWith(animal.creature.species + "-")).toBe(true);
    }
    const initialStats = S.getIslandLifeStats(world);
    expect(initialStats.animals.herds.bySpecies).toEqual({
      rabbit: Math.ceil(S.RABBIT_COUNT / 6),
      boar: Math.ceil(S.BOAR_COUNT / 5),
      wolf: 1,
    });
    expect(initialStats.animals.herds.count).toBe(13);
    const initialGroups = groupStats();
    const initialCenters = new Map(initialGroups.map((group) => [group.herdId, { x: group.x, y: group.y }]));
    const initialHerdIds = new Set(initialGroups.map((group) => `${group.species}:${group.herdId}`));
    for (const group of initialGroups) {
      expect(group.members.length).toBeGreaterThanOrEqual(2);
      expect(group.members.some((member) => member.sex === "m")).toBe(true);
      expect(group.members.some((member) => member.sex === "f")).toBe(true);
      // Compact initial warren/sounder/pack, not scattered across the island.
      expect(group.maxRadius).toBeLessThanOrEqual(5.5);
    }
    // Different groups start well apart from each other.
    for (let i = 0; i < initialGroups.length; i += 1) {
      for (let j = i + 1; j < initialGroups.length; j += 1) {
        const a = initialGroups[i]!;
        const b = initialGroups[j]!;
        if (a.species !== b.species) continue;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(10);
      }
    }

    for (let i = 0; i < 600; i += 1) step();
    const midStats = S.getIslandLifeStats(world);
    expect(midStats.animals.births.rabbit + midStats.animals.births.boar).toBeGreaterThan(0);
    expect(midStats.animals.herds.bySpecies.rabbit).toBeGreaterThanOrEqual(5);
    expect(midStats.animals.herds.bySpecies.boar).toBeGreaterThanOrEqual(3);
    expect(midStats.animals.herds.bySpecies.wolf).toBe(1);
    expect(midStats.animals.herds.count).toBeGreaterThanOrEqual(10);
    const midGroups = groupStats();
    const herbivoreGroups = midGroups.filter((group) => group.species !== "wolf" && group.members.length >= 2);
    expect(herbivoreGroups.length).toBeGreaterThanOrEqual(8);
    let avgRadiusSum = 0;
    let cohesiveGroups = 0;
    for (const group of herbivoreGroups) {
      expect(group.avgRadius).toBeLessThan(14);
      expect(group.maxRadius).toBeLessThan(24);
      if (group.avgRadius < 8) cohesiveGroups += 1;
      avgRadiusSum += group.avgRadius;
      const initialCenter = initialCenters.get(group.herdId);
      expect(initialCenter).toBeDefined();
      expect(Math.hypot(group.x - initialCenter!.x, group.y - initialCenter!.y)).toBeLessThan(24);
      // Births inherit an existing herd id of the same species.
      expect(initialHerdIds.has(`${group.species}:${group.herdId}`)).toBe(true);
      expect(group.members.length).toBeLessThanOrEqual(group.species === "rabbit" ? 26 : 18);
    }
    expect(cohesiveGroups / herbivoreGroups.length).toBeGreaterThanOrEqual(0.7);
    expect(avgRadiusSum / herbivoreGroups.length).toBeLessThan(6.5);
    for (const animal of mainAnimals()) {
      expect(initialHerdIds.has(`${animal.creature.species}:${animal.creature.herdId}`)).toBe(true);
    }
    const wolfGroup = midGroups.find((group) => group.species === "wolf");
    expect(wolfGroup).toBeDefined();
    expect(wolfGroup!.members.length).toBeGreaterThanOrEqual(2);
    expect(wolfGroup!.members.length).toBeLessThanOrEqual(8);
    expect(wolfGroup!.avgRadius).toBeLessThan(10);

  });
});

describe("island-life GOAP planner", () => {
  it("plans the full fishing -> cooking -> eating chain when berries are absent", async () => {
    const S = await loadLife();
    const initial = S.initialLifePlannerState({
      berriesAvailable: false,
      herbAvailable: false,
      gameAvailable: false,
      fishAvailable: true,
      fireLit: true,
      wood: 0,
      stone: 0,
    });
    const result = S.planLifeActions("eat", initial, { maxExpanded: 3000, maxCost: 250 });
    expect(result).not.toBeNull();
    const ids = result!.ids;
    expect(ids).toContain("craft_fishing_rod");
    expect(ids).toContain("fish");
    expect(ids).toContain("cook");
    expect(ids).toContain("eat");
    expect(ids).not.toContain("gather_berries");
    expect(ids).not.toContain("hunt");
    expect(ids.indexOf("craft_fishing_rod")).toBeLessThan(ids.indexOf("fish"));
    expect(ids.indexOf("fish")).toBeLessThan(ids.indexOf("cook"));
    expect(ids.indexOf("cook")).toBeLessThan(ids.indexOf("eat"));
    expect(ids.indexOf("gather_wood")).toBeLessThan(ids.indexOf("craft_fishing_rod"));
    expect(ids.indexOf("gather_stone")).toBeLessThan(ids.indexOf("craft_fishing_rod"));
    expect(ids.filter((id) => id === "gather_wood")).toHaveLength(3);
    expect(ids.filter((id) => id === "gather_stone")).toHaveLength(1);
    expect(result!.cost).toBeGreaterThan(0);
    let state = initial;
    for (const action of result!.actions) state = S.applyLifeGoapAction(state, action);
    expect(S.lifeStateSatisfiesConditions(state, S.LIFE_GOAP_GOALS.eat)).toBe(true);
    expect(state.fed).toBe(true);
  });

  it("aligns planner yields with handlers and plans refueling existing campfires", async () => {
    const S = await loadLife();
    const woodEffect = S.LIFE_GOAP_ACTION_BY_ID.gather_wood!.effects.wood;
    const stoneEffect = S.LIFE_GOAP_ACTION_BY_ID.gather_stone!.effects.stone;
    expect(woodEffect).toEqual({ add: 1, min: 0, max: 9 });
    expect(stoneEffect).toEqual({ add: 1, min: 0, max: 5 });

    // Shelter from an empty inventory: 5 single-yield wood gathers + 1 stone.
    const shelterInitial = S.initialLifePlannerState({
      shelterBuilt: false,
      wood: 0,
      stone: 0,
    });
    const shelterPlan = S.planLifeActions("shelter", shelterInitial)!;
    expect(shelterPlan).not.toBeNull();
    expect(shelterPlan.ids.filter((id) => id === "gather_wood")).toHaveLength(5);
    expect(shelterPlan.ids.filter((id) => id === "gather_stone")).toHaveLength(1);
    let shelterState = shelterInitial;
    for (const action of shelterPlan.actions) {
      shelterState = S.applyLifeGoapAction(shelterState, action);
    }
    expect(shelterState.shelterBuilt).toBe(true);
    expect(shelterState.wood).toBe(0);
    expect(shelterState.stone).toBe(0);

    // Campfire from empty inventory still gathers 3 wood + 2 stone and builds.
    const warmInitial = S.initialLifePlannerState({
      warm: false,
      fireNearby: false,
      fireLit: false,
      wood: 0,
      stone: 0,
    });
    const warmPlan = S.planLifeActions("warm", warmInitial)!;
    expect(warmPlan.ids.filter((id) => id === "gather_wood")).toHaveLength(3);
    expect(warmPlan.ids.filter((id) => id === "gather_stone")).toHaveLength(2);
    expect(warmPlan.ids).toContain("build_campfire");
    expect(warmPlan.ids).not.toContain("refuel_fire");

    // Existing unlit/low fire: one wood refuels/relights it instead of building.
    const refuelPlan = S.planLifeActions(
      "warm",
      S.initialLifePlannerState({
        warm: false,
        fireNearby: true,
        fireLit: false,
        wood: 1,
        stone: 0,
      }),
    )!;
    expect(refuelPlan.ids).toEqual(["refuel_fire", "warm_up"]);
    const refuelFromZero = S.planLifeActions(
      "warm",
      S.initialLifePlannerState({
        warm: false,
        fireNearby: true,
        fireLit: false,
        wood: 0,
        stone: 0,
      }),
    )!;
    expect(refuelFromZero.ids).toEqual(["gather_wood", "refuel_fire", "warm_up"]);

    // Raw food + nearby unlit fire plans refuel -> cook -> eat, not building.
    const cookPlan = S.planLifeActions(
      "eat",
      S.initialLifePlannerState({
        hasRaw: true,
        hasFood: true,
        fireNearby: true,
        fireLit: false,
        wood: 1,
        stone: 0,
        berriesAvailable: false,
        fishAvailable: false,
        gameAvailable: false,
      }),
    )!;
    expect(cookPlan.ids).toEqual(["refuel_fire", "cook", "eat"]);

    // Raw food + no fire builds a campfire from empty inventory then cooks.
    const buildCookInitial = S.initialLifePlannerState({
      hasRaw: true,
      hasFood: true,
      fireNearby: false,
      fireLit: false,
      wood: 0,
      stone: 0,
      berriesAvailable: false,
      fishAvailable: false,
      gameAvailable: false,
    });
    const buildCookPlan = S.planLifeActions("eat", buildCookInitial)!;
    expect(buildCookPlan.ids.filter((id) => id === "gather_wood")).toHaveLength(3);
    expect(buildCookPlan.ids.filter((id) => id === "gather_stone")).toHaveLength(2);
    expect(buildCookPlan.ids).toContain("build_campfire");
    expect(buildCookPlan.ids).toContain("cook");
    let buildCookState = buildCookInitial;
    for (const action of buildCookPlan.actions) {
      buildCookState = S.applyLifeGoapAction(buildCookState, action);
    }
    expect(buildCookState.fed).toBe(true);

    // Hunt and fish chains from zero inventory (with a ready fire).
    const huntInitial = S.initialLifePlannerState({
      fireLit: true,
      berriesAvailable: false,
      fishAvailable: false,
      gameAvailable: true,
      wood: 0,
      stone: 0,
    });
    const huntPlan = S.planLifeActions("eat", huntInitial)!;
    expect(huntPlan.ids).toContain("craft_spear");
    expect(huntPlan.ids).toContain("hunt");
    expect(huntPlan.ids).toContain("cook");
    expect(huntPlan.ids.filter((id) => id === "gather_wood")).toHaveLength(2);
    expect(huntPlan.ids.filter((id) => id === "gather_stone")).toHaveLength(1);
    let huntState = huntInitial;
    for (const action of huntPlan.actions) huntState = S.applyLifeGoapAction(huntState, action);
    expect(huntState.fed).toBe(true);

    const fishInitial = S.initialLifePlannerState({
      fireLit: true,
      berriesAvailable: false,
      fishAvailable: true,
      gameAvailable: false,
      wood: 0,
      stone: 0,
    });
    const fishPlan = S.planLifeActions("eat", fishInitial)!;
    expect(fishPlan.ids).toContain("craft_fishing_rod");
    expect(fishPlan.ids).toContain("fish");
    expect(fishPlan.ids).toContain("cook");
    expect(fishPlan.ids.filter((id) => id === "gather_wood")).toHaveLength(3);
    expect(fishPlan.ids.filter((id) => id === "gather_stone")).toHaveLength(1);
    let fishState = fishInitial;
    for (const action of fishPlan.actions) fishState = S.applyLifeGoapAction(fishState, action);
    expect(fishState.fed).toBe(true);
  });

  it("plans cold -> gather wood/stone -> build campfire -> warm up", async () => {
    const S = await loadLife();
    const initial = S.initialLifePlannerState({
      warm: false,
      fireLit: false,
      shelterBuilt: false,
      wood: 0,
      stone: 0,
    });
    const result = S.planLifeActions("warm", initial);
    expect(result).not.toBeNull();
    const ids = result!.ids;
    expect(ids).toContain("gather_wood");
    expect(ids).toContain("gather_stone");
    expect(ids).toContain("build_campfire");
    expect(ids[ids.length - 1]).toBe("warm_up");
    expect(ids.indexOf("build_campfire")).toBeLessThan(ids.indexOf("warm_up"));
    expect(ids.indexOf("gather_wood")).toBeLessThan(ids.indexOf("build_campfire"));
    expect(ids.indexOf("gather_stone")).toBeLessThan(ids.indexOf("build_campfire"));
    expect(ids).not.toContain("eat");
    expect(ids).not.toContain("socialize");
    let state = initial;
    for (const action of result!.actions) state = S.applyLifeGoapAction(state, action);
    expect(S.lifeStateSatisfiesConditions(state, S.LIFE_GOAP_GOALS.warm)).toBe(true);
    expect(state.warm).toBe(true);
    expect(state.fireLit).toBe(true);
  });

  it("plans shelter materials -> build shelter and honors preconditions/effects/costs", async () => {
    const S = await loadLife();
    const initial = S.initialLifePlannerState({ shelterBuilt: false, wood: 0, stone: 0 });
    const result = S.planLifeActions("shelter", initial);
    expect(result).not.toBeNull();
    const ids = result!.ids;
    expect(ids.filter((id) => id === "gather_wood").length).toBeGreaterThanOrEqual(3);
    expect(ids).toContain("gather_stone");
    expect(ids[ids.length - 1]).toBe("build_shelter");
    expect(ids.indexOf("gather_wood")).toBeLessThan(ids.indexOf("build_shelter"));
    expect(ids.indexOf("gather_stone")).toBeLessThan(ids.indexOf("build_shelter"));
    let state = initial;
    for (const action of result!.actions) state = S.applyLifeGoapAction(state, action);
    expect(state.shelterBuilt).toBe(true);
    expect(S.lifeStateSatisfiesConditions(state, S.LIFE_GOAP_GOALS.shelter)).toBe(true);
    // Clamped numeric effects and cost sum.
    expect(state.wood).toBeGreaterThanOrEqual(0);
    expect(state.stone).toBeGreaterThanOrEqual(0);
    const expectedCost = result!.actions.reduce((sum, action) => sum + action.cost, 0);
    expect(result!.cost).toBe(expectedCost);

    // Already satisfied goals return an empty plan, and impossible goals fail
    // gracefully within the expansion bound.
    const alreadyWarm = S.planLifeActions("warm", S.initialLifePlannerState({ warm: true }));
    expect(alreadyWarm).toMatchObject({ ids: [], cost: 0 });
    const impossible = S.initialLifePlannerState({
      berriesAvailable: false,
      fishAvailable: false,
      gameAvailable: false,
      woodAvailable: false,
      stoneAvailable: false,
    });
    expect(S.planLifeActions("eat", impossible, { maxExpanded: 200 })).toBeNull();
    expect(
      S.planLifeGoap(
        { fed: true, hydrated: true },
        S.initialLifePlannerState({
          berriesAvailable: false,
          fishAvailable: false,
          gameAvailable: false,
        }),
        { maxExpanded: 25 },
      ),
    ).toBeNull();
    // Action cost overrides steer planning away from cheap berries.
    const berryAvailable = S.initialLifePlannerState({
      berriesAvailable: true,
      gameAvailable: true,
      fishAvailable: true,
      fireLit: true,
    });
    const defaultPlan = S.planLifeActions("eat", berryAvailable)!;
    expect(defaultPlan.ids).toEqual(["gather_berries", "eat_berries"]);
    const fishPlan = S.planLifeActions("eat", berryAvailable, {
      costOverrides: {
        gather_berries: 8,
        eat_berries: 6,
        fish: 1,
        craft_fishing_rod: 0.5,
        cook: 0.5,
        hunt: 4,
      },
    })!;
    expect(fishPlan.ids).toContain("fish");
    expect(fishPlan.ids).toContain("cook");
    expect(fishPlan.ids).not.toContain("gather_berries");
    expect(fishPlan.ids).not.toContain("hunt");
  });
});

describe("island-life simulation behavior", () => {
  it("islanders eat, drink, rest, warm, cook, fish, hunt, craft, build, talk and share over one day", async () => {
    const S = await loadLife();
    const eventCounts: Record<string, number> = {};
    const lifeEventKinds: Record<string, number> = {};
    const lifeEventSamples: Record<string, Record<string, unknown>> = {};
    let speechSample: Record<string, unknown> | undefined;
    let shareSample: Record<string, unknown> | undefined;
    const server = makeServer(S, "life-behavior", (event) => {
      eventCounts[event.name] = (eventCounts[event.name] ?? 0) + 1;
      if (event.name === "speech" && speechSample === undefined) {
        speechSample = event.payload as Record<string, unknown>;
      }
      if (event.name === "life-event") {
        const payload = event.payload as { kind?: string } | undefined;
        const kind = payload?.kind;
        if (kind) {
          lifeEventKinds[kind] = (lifeEventKinds[kind] ?? 0) + 1;
          if (lifeEventSamples[kind] === undefined) {
            lifeEventSamples[kind] = payload as Record<string, unknown>;
          }
        }
        if (kind === "share" && shareSample === undefined) {
          shareSample = payload as Record<string, unknown>;
        }
      }
    });
    for (let i = 0; i < S.DAY_LENGTH_TICKS; i += 1) server.step();
    const stats = S.getIslandLifeStats(server.world);
    expect(stats.survivors).toBeGreaterThanOrEqual(45);
    expect(stats.deaths).toBeLessThanOrEqual(5);
    expect(stats.avgNeeds.health).toBeGreaterThan(70);
    for (const key of ["hunger", "thirst", "energy", "warmth", "social"] as const) {
      expect(stats.avgNeeds[key]).toBeGreaterThan(15);
      expect(stats.avgNeeds[key]).toBeLessThanOrEqual(100);
    }
    expect(stats.actionTotals.eats).toBeGreaterThan(0);
    expect(stats.actionTotals.drinks).toBeGreaterThan(0);
    expect(stats.actionTotals.cooks).toBeGreaterThan(0);
    expect(stats.actionTotals.fish).toBeGreaterThan(0);
    expect(stats.actionTotals.hunts).toBeGreaterThan(0);
    expect(stats.actionTotals.crafts).toBeGreaterThan(0);
    expect(stats.actionTotals.builds).toBeGreaterThan(0);
    expect(stats.actionTotals.shelters).toBeGreaterThan(0);
    expect(stats.actionTotals.rests).toBeGreaterThan(0);
    expect(stats.actionTotals.warms).toBeGreaterThan(0);
    expect(stats.actionTotals.gathers).toBeGreaterThan(0);
    expect(stats.social.talks).toBeGreaterThan(0);
    expect(stats.social.speeches).toBeGreaterThan(0);
    expect(stats.social.shares).toBeGreaterThan(0);
    expect(stats.social.bondEntries).toBeGreaterThan(0);
    expect(stats.social.bondedPairs).toBeGreaterThan(0);
    expect(stats.structures.campfires).toBeGreaterThan(0);
    expect(stats.structures.litCampfires).toBeGreaterThan(0);
    expect(stats.structures.shelters).toBeGreaterThan(0);
    // Structured broadcast events are sparse, plain JSON and carry all kinds.
    expect(eventCounts.speech ?? 0).toBeGreaterThan(0);
    expect(eventCounts["life-event"] ?? 0).toBeGreaterThan(0);
    expect(speechSample).toBeDefined();
    expect(typeof speechSample!.fromId).toBe("string");
    expect(typeof speechSample!.fromName).toBe("string");
    expect(typeof speechSample!.toId).toBe("string");
    expect(typeof speechSample!.toName).toBe("string");
    expect(typeof speechSample!.text).toBe("string");
    expect((speechSample!.text as string).length).toBeGreaterThan(0);
    expect(typeof speechSample!.x).toBe("number");
    expect(typeof speechSample!.y).toBe("number");
    expect(typeof speechSample!.tick).toBe("number");
    expect(JSON.parse(JSON.stringify(speechSample))).toEqual(speechSample);
    expect(shareSample).toBeDefined();
    expect(typeof shareSample!.fromId).toBe("string");
    expect(typeof shareSample!.toName).toBe("string");
    expect(typeof shareSample!.item).toBe("string");
    expect(typeof shareSample!.text).toBe("string");
    expect(JSON.parse(JSON.stringify(shareSample))).toEqual(shareSample);
    expect(lifeEventKinds.birth ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.craft ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.cook ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.hunt ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.build ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.shelter ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.share ?? 0).toBeGreaterThan(0);
    expect(lifeEventKinds.predation ?? 0).toBeGreaterThan(0);
    // Bonds are bounded and persisted per islander.
    for (const eid of server.world.query(S.LifeBonds)) {
      const bonds = server.world.getComponent(eid, S.LifeBonds)!;
      expect(bonds.bonds.length).toBeLessThanOrEqual(S.ISLAND_LIFE_MAX_BONDS);
      for (const bond of bonds.bonds) {
        expect(bond.familiarity).toBeGreaterThanOrEqual(0);
        expect(bond.familiarity).toBeLessThanOrEqual(100);
        expect(bond.trust).toBeGreaterThanOrEqual(0);
        expect(bond.trust).toBeLessThanOrEqual(100);
        expect(bond.talks).toBeGreaterThan(0);
      }
    }
    // Animal food web and ecology actually changed state.
    expect(stats.animals.counts.rabbit).toBeGreaterThan(0);
    expect(stats.animals.counts.boar).toBeGreaterThan(0);
    expect(stats.animals.counts.wolf).toBeGreaterThan(0);
    expect(stats.animals.births.rabbit + stats.animals.births.boar).toBeGreaterThan(0);
    expect(stats.animals.deaths.rabbit + stats.animals.deaths.boar).toBeGreaterThan(0);
    expect(stats.animals.grazes).toBeGreaterThan(0);
    expect(stats.animals.predation).toBeGreaterThan(0);
    expect(stats.animals.hunts).toBeGreaterThan(0);
    expect(stats.animals.animalHunts).toBeGreaterThan(0);
    expect(stats.animals.animalDrinks).toBeGreaterThan(0);
    expect(stats.deathsByCause.dehydration ?? 0).toBe(0);
    expect(stats.actionFailures.drink ?? 0).toBe(0);
    // Material craft/build actions must succeed from the initial empty inventory.
    expect(stats.actionFailures.craft_spear ?? 0).toBe(0);
    expect(stats.actionFailures.craft_fishing_rod ?? 0).toBe(0);
    expect(stats.actionFailures.build_campfire ?? 0).toBe(0);
    expect(stats.actionFailures.build_shelter ?? 0).toBe(0);
    expect(stats.ecology.grassTotal).toBeGreaterThan(0);
    expect(stats.ecology.fishTotal).toBeGreaterThan(0);
    expect(stats.resources.depleted).toBeGreaterThan(0);
    const recoveredTotal = Object.values(stats.resources.recovered).reduce(
      (sum, value) => sum + value,
      0,
    );
    expect(recoveredTotal).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
    // Actor ids stay stable strings, with Chinese display names for clients.
    for (const kind of ["build", "craft", "cook", "hunt", "shelter"] as const) {
      const sample = lifeEventSamples[kind];
      expect(sample, `sample ${kind}`).toBeDefined();
      expect(typeof sample!.by).toBe("string");
      expect(String(sample!.by)).toMatch(/^islander-\d{3}$/);
      expect(typeof sample!.byName).toBe("string");
      expect(String(sample!.byName)).toMatch(/^岛民-/);
      expect(typeof sample!.text).toBe("string");
      expect(JSON.parse(JSON.stringify(sample))).toEqual(sample);
    }
    const predationSample = lifeEventSamples.predation;
    expect(predationSample).toBeDefined();
    expect(predationSample!.byName).toBe("狼");
    expect(typeof predationSample!.text).toBe("string");
    expect(String(predationSample!.text)).toContain("狼");
    expect(JSON.parse(JSON.stringify(predationSample))).toEqual(predationSample);
    const birthSample = lifeEventSamples.birth;
    expect(birthSample).toBeDefined();
    expect(typeof birthSample!.species).toBe("string");
    expect(JSON.parse(JSON.stringify(birthSample))).toEqual(birthSample);
  });

  it("does not magic-restock wildlife or timer-respawn finite/seedless resources", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "2468",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const events: string[] = [];
    const server = makeServer(S, "life-no-magic", (event) => {
      events.push(event.name);
    });
    const world = server.world;
    // Remove all initial rabbits/boars and one wolf before the first tick.
    for (const kind of ["rabbit", "boar"] as const) {
      for (const eid of world.findByKind(kind)) {
        if (world.getTransform(eid)?.space === S.DEFAULT_SPACE) world.destroyEntity(eid);
      }
    }
    const wolvesBefore = world
      .findByKind("wolf")
      .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    expect(wolvesBefore.length).toBe(S.ISLAND_LIFE_WOLF_COUNT);
    world.destroyEntity(wolvesBefore[0]!);
    const wolfCountAfterKill = wolvesBefore.length - 1;

    // Prepare resource recovery / finite timer tests before the runtime builds:
    const berryNodes = world
      .query(S.ResourceNode)
      .filter(
        (eid) =>
          world.getKind(eid) === "berry_bush" &&
          world.getTransform(eid)?.space === S.DEFAULT_SPACE,
      )
      .sort((a, b) => a - b);
    expect(berryNodes.length).toBeGreaterThan(2);
    const recoverTarget = berryNodes[0]!;
    const targetTransform = world.getTransform(recoverTarget)!;
    // Add living same-kind neighbors near the target so it has a local seed source.
    const map = S.SURVIVAL_MAP;
    for (const [dx, dy] of [
      [1.5, 0.5],
      [-1.5, 0.5],
      [0.5, 1.5],
    ] as const) {
      const tx = targetTransform.x + dx;
      const ty = targetTransform.y + dy;
      if (!S.isPositionWalkable(map, tx, ty, S.PLAYER_RADIUS)) continue;
      world.createEntity("berry_bush", {
        transform: { x: tx, y: ty, space: S.DEFAULT_SPACE },
        components: [[S.ResourceNode, { remaining: 3, respawnAtTick: 0 }]],
      });
    }
    world.setComponent(recoverTarget, S.ResourceNode, { remaining: 0, respawnAtTick: 100 });
    const targetCell = S.lifeCellIndexForPosition(map, targetTransform.x, targetTransform.y);
    const worldEid = world.findByKind("world")[0]!;
    const ecology0 = world.getComponent(worldEid, S.LifeEcology)!;
    ecology0.grass[targetCell] = 90;
    ecology0.moisture[targetCell] = 90;
    world.setComponent(worldEid, S.LifeEcology, { ...ecology0 });

    const stoneNode = world
      .query(S.ResourceNode)
      .find(
        (eid) =>
          world.getKind(eid) === "stone" &&
          world.getTransform(eid)?.space === S.DEFAULT_SPACE,
      )!;
    world.setComponent(stoneNode, S.ResourceNode, { remaining: 0, respawnAtTick: 120 });

    // Cross a full day + recovery cadence window: no magic restock, no timer respawns.
    for (let i = 0; i < S.DAY_LENGTH_TICKS + 60; i += 1) server.step();
    const defaultRabbits = world
      .findByKind("rabbit")
      .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    const defaultBoars = world
      .findByKind("boar")
      .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    const defaultWolves = world
      .findByKind("wolf")
      .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    expect(defaultRabbits).toHaveLength(0);
    expect(defaultBoars).toHaveLength(0);
    expect(defaultWolves.length).toBeLessThanOrEqual(wolfCountAfterKill);
    expect(events).not.toContain("rabbits-returned");
    expect(events).not.toContain("boars-returned");
    expect(events).not.toContain("migration");
    expect(events).not.toContain("disease");
    expect(events).not.toContain("resource-respawned");
    const stoneAfter = world.getComponent(stoneNode, S.ResourceNode)!;
    expect(stoneAfter.remaining).toBe(0);
    // The berry target recovered locally via ecology (seed neighbor + grass/moisture).
    const recoveredNode = world.getComponent(recoverTarget, S.ResourceNode)!;
    expect(recoveredNode.respawnAtTick).toBe(0);
    const stats = S.getIslandLifeStats(world);
    expect(stats.resources.recovered.berry_bush ?? 0).toBeGreaterThan(0);

    // Now remove every living berry bush seed except one and deplete it. With
    // a healthy local cell, the deterministic soil seed-bank fallback still
    // recovers it slowly (no timer respawn, no instant refill to max).
    const lone = berryNodes[1]!;
    for (const eid of world
      .query(S.ResourceNode)
      .filter((id) => world.getKind(id) === "berry_bush")) {
      if (eid !== lone && world.hasEntity(eid)) world.destroyEntity(eid);
    }
    world.setComponent(lone, S.ResourceNode, { remaining: 0, respawnAtTick: 10 });
    const loneTransform = world.getTransform(lone)!;
    const loneCell = S.lifeCellIndexForPosition(map, loneTransform.x, loneTransform.y);
    const eco = world.getComponent(worldEid, S.LifeEcology)!;
    eco.grass[loneCell] = 90;
    eco.moisture[loneCell] = 90;
    world.setComponent(worldEid, S.LifeEcology, { ...eco });
    const recoveredBefore = S.getIslandLifeStats(world).resources.recovered.berry_bush ?? 0;
    for (let i = 0; i < 30 * 60 + 30; i += 1) server.step();
    const loneRemaining = world.getComponent(lone, S.ResourceNode)?.remaining ?? 0;
    expect(world.hasEntity(lone)).toBe(true);
    expect(loneRemaining).toBeGreaterThanOrEqual(0);
    expect(loneRemaining).toBeLessThanOrEqual(S.RESOURCE_DEFS.berry_bush.max);
    const recoveredAfter = S.getIslandLifeStats(world).resources.recovered.berry_bush ?? 0;
    expect(recoveredAfter).toBeGreaterThan(recoveredBefore);
    expect(events).not.toContain("resource-respawned");
  });

  it("keeps stone recoverable from rocky scree slowly and berry bushes recover after island-wide depletion", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "9753",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const server = makeServer(S, "life-ecology-sustainability");
    const world = server.world;
    const map = S.SURVIVAL_MAP;
    const worldEid = world.findByKind("world")[0]!;
    const berryNodes = world
      .query(S.ResourceNode)
      .filter(
        (eid) =>
          world.getKind(eid) === "berry_bush" &&
          world.getTransform(eid)?.space === S.DEFAULT_SPACE,
      );
    expect(berryNodes.length).toBeGreaterThan(0);
    const eco = world.getComponent(worldEid, S.LifeEcology)!;
    for (const eid of berryNodes) {
      world.setComponent(eid, S.ResourceNode, { remaining: 0, respawnAtTick: 1 });
      const t = world.getTransform(eid)!;
      const cell = S.lifeCellIndexForPosition(map, t.x, t.y);
      eco.grass[cell] = 90;
      eco.moisture[cell] = 90;
    }
    for (const eid of world
      .query(S.ResourceNode)
      .filter(
        (id) =>
          world.getKind(id) === "stone" &&
          world.getTransform(id)?.space === S.DEFAULT_SPACE,
      )) {
      world.setComponent(eid, S.ResourceNode, { remaining: 0, respawnAtTick: 999 });
    }
    world.setComponent(worldEid, S.LifeEcology, {
      ...eco,
      grass: [...eco.grass],
      moisture: [...eco.moisture],
    });

    // After one day stone has not recovered yet (slow scree weathering).
    for (let i = 0; i < S.DAY_LENGTH_TICKS; i += 1) server.step();
    const day1 = S.getIslandLifeStats(world);
    expect(day1.resources.recovered.stone ?? 0).toBe(0);
    expect(day1.resources.byKind.stone?.remaining ?? 0).toBe(0);

    // Seed-bank berry recovery starts already; stone needs its longer cadence.
    for (let i = 0; i < 30 * 170 - S.DAY_LENGTH_TICKS; i += 1) server.step();
    const stats = S.getIslandLifeStats(world);
    expect(stats.resources.recovered.berry_bush ?? 0).toBeGreaterThan(0);
    expect(stats.resources.recovered.stone ?? 0).toBeGreaterThan(0);
    expect(stats.resources.byKind.berry_bush?.remaining ?? 0).toBeGreaterThan(0);
    expect(stats.resources.byKind.stone?.remaining ?? 0).toBeGreaterThan(0);
  });

  it("removes an NPC at health 0 and emits a plain-JSON death life-event with cause", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "1357",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const deaths: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-death", (event) => {
      if (event.name === "life-event") {
        const payload = event.payload as Record<string, unknown>;
        if (payload.kind === "death") deaths.push(payload);
      }
    });
    const world = server.world;
    const eids = world.query(S.LifeAgent);
    expect(eids).toHaveLength(2);
    const victim = eids[0]!;
    const name = world.getComponent(victim, S.LifeAgent)!.name;
    const agent = world.getComponent(victim, S.LifeAgent)!;
    world.setComponent(victim, S.LifeAgent, { ...agent, health: 0, hunger: 0 });
    for (let i = 0; i < 5 && world.hasEntity(victim); i += 1) server.step();
    expect(world.hasEntity(victim)).toBe(false);
    expect(deaths).toHaveLength(1);
    expect(deaths[0]).toMatchObject({
      kind: "death",
      entityId: victim,
      name,
      cause: "starvation",
    });
    expect(typeof deaths[0]!.x).toBe("number");
    expect(typeof deaths[0]!.y).toBe("number");
    expect(deaths[0]!.text).toBe(`${name}倒下了`);
    // No raw English cause suffix: the web client appends the localized cause.
    expect(String(deaths[0]!.text)).not.toContain("starvation");
    expect(JSON.parse(JSON.stringify(deaths[0]))).toEqual(deaths[0]);
    const stats = S.getIslandLifeStats(world);
    expect(stats.survivors).toBe(1);
    expect(stats.deaths).toBe(1);
    expect(stats.deathsByCause.starvation).toBe(1);
  });

  it("keeps fresh runs and restored runs deterministic and freezes life state offline", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "777",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "12",
    });
    // Fresh-run determinism.
    const serverA = makeServer(S, "life-determinism-a");
    const serverB = makeServer(S, "life-determinism-b");
    for (let i = 0; i < 180; i += 1) serverA.step();
    for (let i = 0; i < 180; i += 1) serverB.step();
    expect(worldSummary(serverB.world)).toEqual(worldSummary(serverA.world));
    expect(S.getIslandLifeStats(serverB.world)).toEqual(S.getIslandLifeStats(serverA.world));

    // Snapshot save/restore metadata and config mismatch.
    const game = S.survivalGame;
    const baseState = game.saveState?.(serverA.world) as Record<string, unknown>;
    expect(baseState).toEqual({
      scenario: "island-life",
      layoutVersion: S.ISLAND_LIFE_LAYOUT_VERSION,
      seed: 777,
      mapSize: 64,
      npcCount: 12,
      worldScale: S.WORLD_SCALE,
      isletSeed: S.ISLET_SEED,
      isletWidth: S.ISLET_WIDTH,
      isletHeight: S.ISLET_HEIGHT,
    });
    for (const bad of [
      { ...baseState, scenario: "island-town" },
      { ...baseState, layoutVersion: S.ISLAND_LIFE_LAYOUT_VERSION - 1 },
      { ...baseState, seed: 778 },
      { ...baseState, mapSize: 96 },
      { ...baseState, npcCount: 13 },
      { ...baseState, worldScale: Number(baseState.worldScale) + 1 },
      { ...baseState, isletSeed: Number(baseState.isletSeed) + 1 },
      { ...baseState, isletWidth: Number(baseState.isletWidth) + 2 },
      { ...baseState, isletHeight: Number(baseState.isletHeight) + 2 },
      null,
      "bad",
      {},
    ]) {
      expect(() => game.restoreState?.(serverA.world, bad)).toThrow();
    }

    const store = new MemoryWorldStore();
    const host1 = await WorldHost.create({
      server: {
        game: S.survivalGame,
        worldId: "life-snap",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world1 = host1.server.world;
    // Add a crop and a lit campfire so offline base-survival progression is observable.
    const cropEid = world1.createEntity("crop", {
      transform: { x: S.playerSpawnPosition(S.SURVIVAL_MAP, 0).x, y: S.playerSpawnPosition(S.SURVIVAL_MAP, 0).y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: 0, ready: false }]],
    });
    const fireEid = world1.createEntity("campfire", {
      transform: { x: S.playerSpawnPosition(S.SURVIVAL_MAP, 0).x + 1, y: S.playerSpawnPosition(S.SURVIVAL_MAP, 0).y, space: S.DEFAULT_SPACE },
      components: [[S.Campfire, { fuelTicks: 2400, maxFuelTicks: 2400, lit: true }]],
    });
    for (let i = 0; i < 220; i += 1) host1.step();
    const fuelBeforeOffline = world1.getComponent(fireEid, S.Campfire)!.fuelTicks;
    await host1.saveNow();
    const snapshot = await store.load("life-snap");
    expect(snapshot).not.toBeNull();
    expect(snapshot!.gameId).toBe("survival-island-life");
    expect(snapshot!.gameState).toEqual(baseState);
    const savedTick = host1.tick;
    const savedSummary = lifePersistedSummary(world1, S);
    const savedStats = S.getIslandLifeStats(world1);
    expect(savedStats.actionTotals.eats).toBeGreaterThan(0);
    expect(savedStats.ecology.cells).toBe(4096);
    const savedAgentSummary = (lifePersistedSummary(world1, S) as {
      agents: unknown[];
    }).agents;
    const savedCreatureSummary = (lifePersistedSummary(world1, S) as {
      creatures: unknown[];
    }).creatures;
    const savedEcology = world1.getComponent(world1.findByKind("world")[0]!, S.LifeEcology);

    const store2 = new MemoryWorldStore();
    await store2.save(snapshot!);
    const host2 = await WorldHost.create({
      server: {
        game: S.createIslandLifeGame(),
        worldId: "life-snap",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store: store2,
      logger: silentLogger(),
    });
    expect(host2.tick).toBe(savedTick);
    const world2 = host2.server.world;
    expect(lifePersistedSummary(world2, S)).toEqual(savedSummary);
    // Cumulative counters are persisted in LifeEcology and survive restore.
    expect(S.getIslandLifeStats(world2)).toEqual(savedStats);
    expect(world2.query(S.LifeAgent)).toHaveLength(12);

    const store3 = new MemoryWorldStore();
    await store3.save(snapshot!);
    const host3 = await WorldHost.create({
      server: {
        game: S.createIslandLifeGame(),
        worldId: "life-snap",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store: store3,
      logger: silentLogger(),
    });
    for (let i = 0; i < 150; i += 1) host3.step();
    for (let i = 0; i < 150; i += 1) {
      host2.step();
      // Observation calls on one twin must not perturb its schedule.
      if (i % 25 === 0) S.getIslandLifeStats(host2.server.world);
    }
    expect(worldSummary(host2.server.world)).toEqual(worldSummary(host3.server.world));
    const resumedStats = S.getIslandLifeStats(host2.server.world);
    expect(resumedStats.survivors).toBeGreaterThan(0);
    expect(resumedStats.actionTotals.eats).toBeGreaterThanOrEqual(savedStats.actionTotals.eats);

    // Offline restore freezes NPC/animal/ecology state, advances base survival
    // systems (clock, crops, campfires) and emits no events.
    let offlineEvents = 0;
    const storeOffline = new MemoryWorldStore();
    const offlineSnapshot = JSON.parse(JSON.stringify(snapshot));
    offlineSnapshot.savedAt = 1_000_000;
    await storeOffline.save(offlineSnapshot);
    const makeOfflineHost = async () =>
      WorldHost.create({
        server: {
          game: S.createIslandLifeGame(),
          worldId: "life-snap",
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
          onGameEvent: () => {
            offlineEvents += 1;
          },
        },
        store: storeOffline,
        logger: silentLogger(),
        offlineProgress: { now: () => 1_015_000, maxOfflineMs: 60_000 },
      });
    const offlineA = await makeOfflineHost();
    const offlineB = await makeOfflineHost();
    expect(offlineA.tick).toBe(savedTick + 300);
    expect(offlineEvents).toBe(0);
    const offlineWorldA = offlineA.server.world;
    const offlineSummary = lifePersistedSummary(offlineWorldA, S);
    const agentSummaryA = (offlineSummary as { agents: unknown[] }).agents;
    const creatureSummaryA = (offlineSummary as { creatures: unknown[] }).creatures;
    expect(agentSummaryA).toEqual(savedAgentSummary);
    expect(creatureSummaryA).toEqual(savedCreatureSummary);
    expect(offlineWorldA.getComponent(offlineWorldA.findByKind("world")[0]!, S.LifeEcology)).toEqual(
      savedEcology,
    );
    expect(lifePersistedSummary(offlineB.server.world, S)).toEqual(offlineSummary);
    // Offline freeze keeps cumulative counters frozen and non-reset.
    const offlineStats = S.getIslandLifeStats(offlineWorldA);
    expect(offlineStats.actionTotals).toEqual(savedStats.actionTotals);
    expect(offlineStats.deaths).toBe(savedStats.deaths);
    expect(offlineStats.animals.births).toEqual(savedStats.animals.births);
    const clock = offlineWorldA.getComponent(
      offlineWorldA.findByKind("world")[0]!,
      S.WorldClock,
    );
    expect(clock?.day).toBe(Math.floor((savedTick + 300) / S.DAY_LENGTH_TICKS) + 1);
    const crop = offlineWorldA.getComponent(cropEid, S.Crop);
    expect(crop?.growth).toBeGreaterThan(0);
    const fire = offlineWorldA.getComponent(fireEid, S.Campfire);
    expect(fire?.fuelTicks).toBe(fuelBeforeOffline - 300);
    // Resumed worlds stay deterministic.
    for (let i = 0; i < 80; i += 1) offlineA.step();
    for (let i = 0; i < 80; i += 1) offlineB.step();
    expect(worldSummary(offlineB.server.world)).toEqual(worldSummary(offlineA.server.world));

    // End-to-end snapshot saved under one config fails under another.
    const storeMismatch = new MemoryWorldStore();
    const mismatchHost = await WorldHost.create({
      server: {
        game: S.survivalGame,
        worldId: "life-mismatch",
        tickRate: 20,
        viewRadius: 192,
        logger: silentLogger(),
      },
      store: storeMismatch,
      logger: silentLogger(),
    });
    for (let i = 0; i < 5; i += 1) mismatchHost.step();
    await mismatchHost.saveNow();
    const mismatchSnap = await storeMismatch.load("life-mismatch");
    expect(mismatchSnap?.gameState).toEqual(baseState);
    const mismatched = await loadLife({
      SURVIVAL_LIFE_SEED: "778",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "12",
    });
    await expect(
      WorldHost.create({
        server: {
          game: mismatched.survivalGame,
          worldId: "life-mismatch",
          tickRate: 20,
          viewRadius: 192,
          logger: silentLogger(),
        },
        store: storeMismatch,
        logger: silentLogger(),
      }),
    ).rejects.toThrow(/config mismatch/);
  });

  it("runs 50 islanders at a comfortable per-tick budget", async () => {
    const S = await loadLife();
    const server = makeServer(S, "life-perf");
    expect(server.world.query(S.LifeAgent)).toHaveLength(50);
    for (let i = 0; i < 20; i += 1) server.step();
    const measuredTicks = 300;
    const started = performance.now();
    for (let i = 0; i < measuredTicks; i += 1) server.step();
    const elapsedMs = performance.now() - started;
    const msPerTick = elapsedMs / measuredTicks;
    expect(Number.isFinite(msPerTick)).toBe(true);
    expect(msPerTick, `measured ${msPerTick.toFixed(3)} ms/tick`).toBeLessThan(8);
  });

  it("runs the headless island-life sim default two-day scenario and trace recording", async () => {
    vi.resetModules();
    clearEnv();
    const script = await import("../../scripts/island-life-sim.js");
    expect(script.parseArgs(["--days", "0"])).toMatch(/Invalid --days/);
    expect(script.parseArgs(["--unknown"])).toMatch(/Unknown argument/);
    expect(script.parseArgs(["--map-size", "63"])).toMatch(/Invalid --map-size/);
    expect(script.parseArgs(["--npc-count", "201"])).toMatch(/Invalid --npc-count/);
    const defaultOptions = script.parseArgs([]);
    expect(typeof defaultOptions).toBe("object");
    const options = defaultOptions as import("../../scripts/island-life-sim.js").SimOptions;
    expect(options.days).toBe(2);
    expect(options.seed).toBe(0x1f1fe);
    expect(options.mapSize).toBe(128);
    expect(options.npcCount).toBe(50);
    const result = await script.runIslandLifeSim(options);
    expect(result.scenario).toBe("island-life");
    expect(result.gameId).toBe("survival-island-life");
    expect(result.days).toBe(2);
    expect(result.ticks).toBe(2400);
    expect(result.survivors).toBeGreaterThan(0);
    expect(result.msPerTick).toBeLessThan(8);
    expect(result.actionTotals.eats).toBeGreaterThan(0);
    expect(result.actionTotals.drinks).toBeGreaterThan(0);
    expect(result.actionTotals.cooks).toBeGreaterThan(0);
    expect(result.actionTotals.fish).toBeGreaterThan(0);
    expect(result.actionTotals.hunts).toBeGreaterThan(0);
    expect(result.actionTotals.crafts).toBeGreaterThan(0);
    expect(result.actionTotals.builds).toBeGreaterThan(0);
    expect(result.actionTotals.shelters).toBeGreaterThan(0);
    expect(result.social.talks).toBeGreaterThan(0);
    expect(result.social.shares).toBeGreaterThan(0);
    expect(result.animals.counts.rabbit).toBeGreaterThan(0);
    expect(result.animals.counts.boar).toBeGreaterThan(0);
    expect(result.animals.counts.wolf).toBeGreaterThan(0);
    expect(result.animals.births.rabbit + result.animals.births.boar).toBeGreaterThan(0);
    expect(result.animals.predation).toBeGreaterThan(0);
    expect(result.animals.hunts).toBeGreaterThan(0);
    expect(result.animals.animalHunts).toBeGreaterThan(0);
    expect(result.animals.animalDrinks).toBeGreaterThan(0);
    expect(result.deathsByCause.dehydration ?? 0).toBe(0);
    expect(result.actionFailures.drink ?? 0).toBe(0);
    expect(result.actionFailures.craft_spear ?? 0).toBe(0);
    expect(result.actionFailures.craft_fishing_rod ?? 0).toBe(0);
    expect(result.actionFailures.build_campfire ?? 0).toBe(0);
    expect(result.actionFailures.build_shelter ?? 0).toBe(0);
    expect(result.ecology.grassTotal).toBeGreaterThan(0);
    expect(result.ecology.fishTotal).toBeGreaterThan(0);
    expect(result.structures.campfires).toBeGreaterThan(0);
    expect(result.structures.shelters).toBeGreaterThan(0);
    expect(typeof result.structures.storehouses).toBe("number");
    expect(typeof result.structures.workshops).toBe("number");
    expect(result.storage).toMatchObject({
      storehouses: expect.any(Number),
      capacity: expect.any(Number),
      total: expect.any(Number),
      food: expect.any(Number),
      wood: expect.any(Number),
      stone: expect.any(Number),
      deposits: expect.any(Number),
      withdrawals: expect.any(Number),
      depositedUnits: expect.any(Number),
      withdrawnUnits: expect.any(Number),
    });
    expect(result.cropPlanted).toBeGreaterThanOrEqual(0);
    expect(result.cropHarvested).toBeGreaterThanOrEqual(0);
    expect(result.cropsPlanted).toBeGreaterThanOrEqual(0);
    expect(result.cropsReady).toBeGreaterThanOrEqual(0);
    for (const key of [
      "deposit",
      "withdraw",
      "eat_from_storage",
      "plant",
      "harvest",
      "build_storehouse",
      "build_workshop",
    ] as const) {
      expect(typeof result.actionTotals[key]).toBe("number");
    }
    expect(result.events.speech).toBeGreaterThan(0);
    expect(result.events.lifeEvents).toBeGreaterThan(0);
    expect(result.settlements.count).toBeGreaterThanOrEqual(1);
    expect(result.settlements.count).toBeLessThanOrEqual(4);
    expect(
      (result.settlements.byStage.camp ?? 0) +
        (result.settlements.byStage.village ?? 0) +
        (result.settlements.byStage.town ?? 0),
    ).toBeGreaterThanOrEqual(1);
    expect(result.settlements.transitions.founded).toBeGreaterThanOrEqual(
      result.settlements.count,
    );
    expect(result.settlements.transitions.advanced).toBeGreaterThanOrEqual(1);
    expect(result.settlements.transitions.dissolved).toBeGreaterThanOrEqual(0);
    expect(result.settlements.list[0]!.id).toMatch(/^settlement-\d+$/);
    expect(result.actionTotals.leisure).toBeGreaterThanOrEqual(0);
    expect(result.events.lifeEventKinds.settlement ?? 0).toBeGreaterThan(0);
    expect(result.events.lifeEventKinds.stage ?? 0).toBeGreaterThan(0);
    expect(Object.values(result.resources.recovered).some((value) => value > 0)).toBe(true);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);

    // --record writes a real survival JSONL trace.
    const dir = mkdtempSync(join(tmpdir(), "island-life-sim-"));
    try {
      const tracePath = join(dir, "trace.jsonl");
      vi.resetModules();
      const recorded = await script.runIslandLifeSim({
        ...options,
        days: 1,
        npcCount: 12,
        mapSize: 64,
        recordPath: tracePath,
      });
      expect(recorded.tracePath).toBe(tracePath);
      const lines = readFileSync(tracePath, "utf8").trim().split("\n");
      expect(lines.length).toBeGreaterThan(2);
      const meta = JSON.parse(lines[0]!) as { type: string; gameId: string };
      expect(meta.type).toBe("meta");
      expect(meta.gameId).toBe("survival-island-life");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    clearEnv();
    vi.resetModules();
  });
});

describe("island-life regression: water targets, animals, fires, persistence and long run", () => {
  it("guarantees a valid water-access target for every land cell whose arrival is in drinking range", async () => {
    const S = await loadLife();
    const map = S.SURVIVAL_MAP;
    const size = S.LIFE_ECOLOGY_SIZE;
    for (let cy = 0; cy < size; cy += 1) {
      for (let cx = 0; cx < size; cx += 1) {
        const x = (cx + 0.5) * (map.width / size);
        const y = (cy + 0.5) * (map.height / size);
        const target = S.lifeWaterAccessTarget(map, x, y);
        expect(Number.isFinite(target.x)).toBe(true);
        expect(Number.isFinite(target.y)).toBe(true);
        expect(
          S.isNearWaterLocal(
            map,
            target.x,
            target.y,
            S.ISLAND_LIFE_WATER_TARGET_RANGE,
          ),
        ).toBe(true);
        expect(
          S.isNearWaterAtTick(
            map,
            target.x,
            target.y,
            S.ISLAND_LIFE_WATER_ACCESS_RANGE,
            0,
          ),
        ).toBe(true);
        expect(S.isPositionWalkable(map, target.x, target.y, S.PLAYER_RADIUS)).toBe(true);
        expect(S.isPositionSafeFromTide(map, target.x, target.y, S.PLAYER_RADIUS)).toBe(true);
        // Any arrival within stopRange of the target must pass the same check
        // the drink handler uses (both tick 0 and high-tide geometry).
        for (let k = 0; k < 8; k += 1) {
          const angle = (k * Math.PI) / 4;
          const ax = target.x + Math.cos(angle) * S.ISLAND_LIFE_WATER_STOP_RANGE;
          const ay = target.y + Math.sin(angle) * S.ISLAND_LIFE_WATER_STOP_RANGE;
          expect(
            S.isNearWaterAtTick(map, ax, ay, S.ISLAND_LIFE_WATER_ACCESS_RANGE, 0),
          ).toBe(true);
        }
      }
    }
  });

  it("persists fractional animal energy/water decay and lets animals drink", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "4321",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const server = makeServer(S, "life-animal-needs");
    const world = server.world;
    const map = S.SURVIVAL_MAP;
    const rabbit = world
      .findByKind("rabbit")
      .find((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    expect(rabbit).toBeDefined();
    const r0 = world.getComponent(rabbit!, S.LifeCreature)!;
    world.setComponent(rabbit!, S.LifeCreature, { ...r0, energy: 95, water: 95 });
    for (let i = 0; i < 10; i += 1) server.step();
    const r1 = world.getComponent(rabbit!, S.LifeCreature)!;
    expect(r1.energy).toBeLessThan(95);
    expect(r1.water).toBeLessThan(95);
    // Not quantised back to 0.1: slow per-tick decay actually accumulates.
    expect(Math.abs(r1.energy * 10 - Math.round(r1.energy * 10))).toBeGreaterThan(1e-4);
    expect(r1.energy).toBeGreaterThan(94.5);
    expect(r1.energy).toBeLessThan(94.85);
    expect(r1.water).toBeGreaterThan(94.3);
    expect(r1.water).toBeLessThan(94.75);

    // Move a boar onto its precomputed shore target with low water: it drinks.
    const boar = world
      .findByKind("boar")
      .find((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    expect(boar).toBeDefined();
    const b0 = world.getComponent(boar!, S.LifeCreature)!;
    const bTransform = world.getTransform(boar!)!;
    const target = S.lifeWaterAccessTarget(map, bTransform.x, bTransform.y);
    world.setComponent(boar!, S.LifeCreature, { ...b0, energy: 80, water: 10 });
    world.updateTransform(boar!, { x: target.x, y: target.y });
    for (let i = 0; i < 20; i += 1) server.step();
    const b1 = world.getComponent(boar!, S.LifeCreature)!;
    expect(b1.water).toBeGreaterThan(95);
    expect(S.getIslandLifeStats(world).animals.animalDrinks).toBeGreaterThan(0);
  });

  it("kills animals by dehydration/starvation and lets wolves hunt and gain energy", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "5551",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const deathEvents: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-animal-death", (event) => {
      if (event.name === "life-event") {
        const payload = event.payload as Record<string, unknown>;
        if (payload.kind === "death") deathEvents.push(payload);
      }
    });
    const world = server.world;
    const rabbits = world
      .findByKind("rabbit")
      .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE)
      .sort((a, b) => a - b);
    expect(rabbits.length).toBeGreaterThanOrEqual(2);
    const dehydrate = rabbits[0]!;
    const starve = rabbits[1]!;
    const c0 = world.getComponent(dehydrate, S.LifeCreature)!;
    const c1 = world.getComponent(starve, S.LifeCreature)!;
    world.setComponent(dehydrate, S.Health, { current: 0.02, max: 10 });
    world.setComponent(dehydrate, S.LifeCreature, { ...c0, energy: 50, water: 0 });
    world.setComponent(starve, S.Health, { current: 0.02, max: 10 });
    world.setComponent(starve, S.LifeCreature, { ...c1, energy: 0, water: 100 });
    for (let i = 0; i < 5; i += 1) server.step();
    expect(world.hasEntity(dehydrate)).toBe(false);
    expect(world.hasEntity(starve)).toBe(false);
    const animalDeaths = S.getIslandLifeStats(world).animals.deaths;
    expect(animalDeaths.rabbit).toBeGreaterThanOrEqual(2);
    const causes = deathEvents.map((event) => event.cause);
    expect(causes).toContain("dehydration");
    expect(causes).toContain("starvation");
    for (const event of deathEvents) {
      expect(event.text).toBe("野兔倒下了");
      expect(String(event.text)).not.toMatch(/dehydration|starvation/);
      expect(JSON.parse(JSON.stringify(event))).toEqual(event);
    }

    const predationEvents: Array<Record<string, unknown>> = [];
    const predatorServer = makeServer(S, "life-wolf-hunt", (event) => {
      if (event.name === "life-event") {
        const payload = event.payload as Record<string, unknown>;
        if (payload.kind === "predation") predationEvents.push(payload);
      }
    });
    const predatorWorld = predatorServer.world;
    const wolf = predatorWorld
      .findByKind("wolf")
      .find((eid) => predatorWorld.getTransform(eid)?.space === S.DEFAULT_SPACE)!;
    const prey = predatorWorld
      .findByKind("rabbit")
      .find((eid) => predatorWorld.getTransform(eid)?.space === S.DEFAULT_SPACE)!;
    const preyTransform = predatorWorld.getTransform(prey)!;
    const wolfComp = predatorWorld.getComponent(wolf, S.LifeCreature)!;
    const preyComp = predatorWorld.getComponent(prey, S.LifeCreature)!;
    predatorWorld.updateTransform(wolf, { x: preyTransform.x, y: preyTransform.y });
    predatorWorld.setComponent(wolf, S.LifeCreature, { ...wolfComp, energy: 30, water: 90 });
    predatorWorld.setComponent(prey, S.LifeCreature, { ...preyComp, energy: 80, water: 80 });
    predatorWorld.setComponent(prey, S.Health, { current: 8, max: 10 });
    for (let i = 0; i < 120; i += 1) predatorServer.step();
    const predatorStats = S.getIslandLifeStats(predatorWorld);
    expect(predatorStats.animals.predation).toBeGreaterThan(0);
    expect(predatorStats.animals.deaths.rabbit).toBeGreaterThan(0);
    const wolfAfter = predatorWorld.getComponent(wolf, S.LifeCreature);
    expect(wolfAfter).toBeDefined();
    expect(wolfAfter!.energy).toBeGreaterThan(45);
    expect(predationEvents.length).toBeGreaterThan(0);
    expect(predationEvents[0]!.byName).toBe("狼");
    expect(String(predationEvents[0]!.text)).toContain("狼");
    expect(JSON.parse(JSON.stringify(predationEvents[0]))).toEqual(predationEvents[0]);
  });

  it("applies exhaustion damage at energy 0 and reports the death cause", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "1357",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const deaths: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-exhaustion", (event) => {
      if (event.name === "life-event") {
        const payload = event.payload as Record<string, unknown>;
        if (payload.kind === "death") deaths.push(payload);
      }
    });
    const world = server.world;
    const victim = world.query(S.LifeAgent)[0]!;
    const name = world.getComponent(victim, S.LifeAgent)!.name;
    world.setComponent(victim, S.LifeAgent, {
      ...world.getComponent(victim, S.LifeAgent)!,
      hunger: 50,
      thirst: 50,
      energy: 0,
      warmth: 80,
      social: 80,
      health: 0.01,
    });
    for (let i = 0; i < 3 && world.hasEntity(victim); i += 1) server.step();
    expect(world.hasEntity(victim)).toBe(false);
    expect(deaths).toHaveLength(1);
    expect(deaths[0]).toMatchObject({ cause: "exhaustion", name, text: `${name}倒下了` });
    expect(S.getIslandLifeStats(world).deathsByCause.exhaustion).toBe(1);
  });

  it("refuels/relights an existing unlit campfire with wood and warms up", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "2468",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const server = makeServer(S, "life-refuel");
    const world = server.world;
    const npcEid = world.query(S.LifeAgent)[0]!;
    const npcTransform = world.getTransform(npcEid)!;
    world.setComponent(npcEid, S.LifeAgent, {
      ...world.getComponent(npcEid, S.LifeAgent)!,
      hunger: 90,
      thirst: 90,
      energy: 90,
      warmth: 20,
      social: 90,
      health: 100,
    });
    const inv = S.createEmptyInventory();
    inv.slots[0] = { itemId: "wood", count: 1 };
    world.setComponent(npcEid, S.Inventory, inv);
    const fireEid = world.createEntity("campfire", {
      transform: { x: npcTransform.x, y: npcTransform.y, space: S.DEFAULT_SPACE },
      components: [
        [S.Campfire, { fuelTicks: 0, maxFuelTicks: S.CAMPFIRE_MAX_FUEL_TICKS, lit: false }],
      ],
    });
    for (let i = 0; i < 90; i += 1) server.step();
    const fire = world.getComponent(fireEid, S.Campfire)!;
    expect(fire.lit).toBe(true);
    expect(fire.fuelTicks).toBeGreaterThan(0);
    expect(S.countItem(world.getComponent(npcEid, S.Inventory)!, "wood")).toBe(0);
    const stats = S.getIslandLifeStats(world);
    expect(stats.actionTotals.refuels).toBeGreaterThan(0);
    expect(stats.actionTotals.warms).toBeGreaterThan(0);
  });

  it("preserves spoil metadata and counts when sharing food", async () => {
    const S = await loadLife({ SURVIVAL_LIFE_MAP_SIZE: "64", SURVIVAL_LIFE_NPC_COUNT: "2" });
    const giver = S.createEmptyInventory();
    giver.slots[0] = { itemId: "berry", count: 2, spoilAtTick: 500 };
    const receiver = S.createEmptyInventory();
    receiver.slots[0] = { itemId: "berry", count: 1, spoilAtTick: 300 };
    const result = S.transferSharedItemPreservingMetadata(giver, receiver, "berry", 900);
    expect(result).not.toBeNull();
    expect(S.countItem(giver, "berry")).toBe(2); // pure input
    expect(S.countItem(result!.giver, "berry")).toBe(1);
    expect(S.countItem(result!.receiver, "berry")).toBe(2);
    expect(result!.giver.slots[0]!.spoilAtTick).toBe(500);
    // Merge keeps the earliest spoiled tick and never refreshes to now+spoil.
    expect(result!.receiver.slots[0]!.spoilAtTick).toBe(300);

    const giver2 = S.createEmptyInventory();
    giver2.slots[0] = { itemId: "raw_fish", count: 1, spoilAtTick: 1234 };
    const receiver2 = S.createEmptyInventory();
    const result2 = S.transferSharedItemPreservingMetadata(giver2, receiver2, "raw_fish", 2000);
    expect(result2).not.toBeNull();
    expect(result2!.receiver.slots[0]).toEqual({
      itemId: "raw_fish",
      count: 1,
      spoilAtTick: 1234,
    });
    expect(result2!.giver.slots.every((slot) => slot === null)).toBe(true);
  });

  it("getIslandLifeStats is observation-only and keeps fresh/restored twins deterministic", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "13579",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "12",
    });
    const serverA = makeServer(S, "life-stats-pure-a");
    const serverB = makeServer(S, "life-stats-pure-b");
    // Fresh-world observation must not create/seed the transient runtime.
    const fresh = S.getIslandLifeStats(serverA.world);
    expect(fresh.survivors).toBe(12);
    expect(fresh.actionTotals.eats).toBe(0);
    S.getIslandLifeStats(serverA.world);
    for (let i = 0; i < 360; i += 1) {
      serverA.step();
      if (i % 30 === 0) S.getIslandLifeStats(serverA.world);
    }
    for (let i = 0; i < 360; i += 1) serverB.step();
    expect(worldSummary(serverA.world)).toEqual(worldSummary(serverB.world));
    expect(S.getIslandLifeStats(serverA.world)).toEqual(S.getIslandLifeStats(serverB.world));
  });

  it("detects stalled movement by net progress even while jittering", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "4321",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const nav = S.createLifeMoveNavState();
    // First call initialises the goal; then alternate between 5.0 and 4.7 so
    // the entity keeps moving but never beats its best distance.
    expect(S.advanceLifeMoveProgress(nav, 10, 10, 5.0)).toBe(false);
    expect(S.advanceLifeMoveProgress(nav, 10, 10, 4.7)).toBe(false);
    let stuckAt = -1;
    for (let i = 0; i < 80; i += 1) {
      const dist = i % 2 === 0 ? 5.0 : 4.7;
      if (S.advanceLifeMoveProgress(nav, 10, 10, dist)) {
        stuckAt = i;
        break;
      }
    }
    expect(stuckAt).toBeGreaterThanOrEqual(S.ISLAND_LIFE_MOVE_STUCK_TICKS - 2);
    expect(stuckAt).toBeLessThanOrEqual(S.ISLAND_LIFE_MOVE_STUCK_TICKS + 3);
    // Meaningful net progress resets the stall counter.
    expect(S.advanceLifeMoveProgress(nav, 10, 10, 3.2)).toBe(false);
    expect(nav.noProgressTicks).toBe(0);
  });

  it("pathfinds a tide-safe land route around water and off floodable shore", async () => {
    const S = await loadLife();
    const map = S.SURVIVAL_MAP;
    // West and east sides of the inlet near y=30 on the default 128 map are
    // separated by water; a safe route must detour around the shore.
    const path = S.findLifeTilePath(map, 43.5, 30.5, 50.5, 30.5);
    expect(path).not.toBeNull();
    expect(path!.length).toBeGreaterThan(6);
    for (const wp of path!) {
      expect(S.isPositionWalkable(map, wp.x, wp.y, S.PLAYER_RADIUS)).toBe(true);
      expect(S.isPositionSafeFromTide(map, wp.x, wp.y, S.PLAYER_RADIUS)).toBe(true);
      expect(S.isPositionWalkableAtTime(map, wp.x, wp.y, S.PLAYER_RADIUS, 600)).toBe(true);
    }
    // Starting on low-tide floodable sand still snaps to a safe tile and
    // escapes toward the same land route.
    expect(
      S.isPositionWalkable(map, 44.4, 30.5, S.PLAYER_RADIUS),
    ).toBe(true);
    expect(
      S.isPositionSafeFromTide(map, 44.4, 30.5, S.PLAYER_RADIUS),
    ).toBe(false);
    const escape = S.findLifeTilePath(map, 44.4, 30.5, 50.5, 30.5);
    expect(escape).not.toBeNull();
    expect(escape!.length).toBeGreaterThan(6);
    for (const wp of escape!) {
      expect(S.isPositionSafeFromTide(map, wp.x, wp.y, S.PLAYER_RADIUS)).toBe(true);
    }
  });

  it("emergency eats carried raw food at critical hunger and survives the shore trap", async () => {
    const S = await loadLife();
    const server = makeServer(S, "life-emergency-eat");
    const world = server.world;
    const npcEid = world.query(S.LifeAgent)[0]!;
    // Known shore trap coordinate from the regression scenario: walkable
    // low-tide sand, not safe from high tide, where steering used to oscillate.
    world.updateTransform(npcEid, { x: 44.4, y: 30.5 });
    world.setComponent(npcEid, S.LifeAgent, {
      ...world.getComponent(npcEid, S.LifeAgent)!,
      hunger: 15,
      thirst: 95,
      energy: 95,
      warmth: 95,
      social: 95,
      health: 100,
      goal: "idle",
      action: "idle",
    });
    const inv = S.createEmptyInventory();
    inv.slots[0] = { itemId: "raw_meat", count: 2 };
    world.setComponent(npcEid, S.Inventory, inv);
    expect(S.countItem(world.getComponent(npcEid, S.Inventory)!, "raw_meat")).toBe(2);
    for (let i = 0; i < 30; i += 1) server.step();
    expect(world.hasEntity(npcEid)).toBe(true);
    const after = world.getComponent(npcEid, S.LifeAgent)!;
    expect(after.hunger).toBeGreaterThan(15);
    expect(S.countItem(world.getComponent(npcEid, S.Inventory)!, "raw_meat")).toBeLessThan(2);
    expect(S.getIslandLifeStats(world).actionTotals.eats).toBeGreaterThan(0);
    expect(S.getIslandLifeStats(world).deathsByCause.starvation ?? 0).toBe(0);
  });

  it("only relights/refuels a stale campfire after walking into proximity", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_SEED: "2468",
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
    });
    const makeFarFire = (
      server: ReturnType<typeof makeServer>,
      npcEid: number,
    ): { fireEid: number; npcEid: number } => {
      const world = server.world;
      for (const eid of world.findByKind("campfire")) world.destroyEntity(eid);
      const t = world.getTransform(npcEid)!;
      const map = S.SURVIVAL_MAP;
      const mx = map.width / 2;
      const my = map.height / 2;
      const len = Math.max(1, Math.hypot(mx - t.x, my - t.y));
      const fx = t.x + ((mx - t.x) / len) * 12;
      const fy = t.y + ((my - t.y) / len) * 12;
      const fireEid = world.createEntity("campfire", {
        transform: { x: fx, y: fy, space: S.DEFAULT_SPACE },
        components: [
          [S.Campfire, { fuelTicks: 5000, maxFuelTicks: S.CAMPFIRE_MAX_FUEL_TICKS, lit: true }],
        ],
      });
      return { fireEid, npcEid };
    };

    // Cook fallback: plan reaches a lit fire, the fire goes out en route; the
    // old fallback consumed wood remotely, the fix walks to the fire first.
    const cookServer = makeServer(S, "life-cook-proximity");
    const cookWorld = cookServer.world;
    const cookNpc = cookWorld.query(S.LifeAgent)[0]!;
    const cookCtx = makeFarFire(cookServer, cookNpc);
    const cookInv = S.createEmptyInventory();
    cookInv.slots[0] = { itemId: "raw_fish", count: 1 };
    cookInv.slots[1] = { itemId: "wood", count: 1 };
    cookWorld.setComponent(cookNpc, S.Inventory, cookInv);
    cookWorld.setComponent(cookNpc, S.LifeAgent, {
      ...cookWorld.getComponent(cookNpc, S.LifeAgent)!,
      hunger: 65,
      thirst: 95,
      energy: 95,
      warmth: 95,
      social: 95,
      health: 100,
    });
    for (let i = 0; i < 80; i += 1) {
      cookServer.step();
      if (cookWorld.getComponent(cookNpc, S.LifeAgent)?.action === "moving") break;
    }
    expect(cookWorld.getComponent(cookNpc, S.LifeAgent)?.goal).toBe("eat");
    expect(cookWorld.getComponent(cookNpc, S.LifeAgent)?.action).toBe("moving");
    cookWorld.setComponent(cookCtx.fireEid, S.Campfire, {
      ...cookWorld.getComponent(cookCtx.fireEid, S.Campfire)!,
      lit: false,
      fuelTicks: 0,
    });
    for (let i = 0; i < 3; i += 1) cookServer.step();
    expect(
      S.countItem(cookWorld.getComponent(cookNpc, S.Inventory)!, "wood"),
    ).toBe(1);
    expect(cookWorld.getComponent(cookCtx.fireEid, S.Campfire)?.lit).toBe(false);

    // Warm fallback: same stale-target path for warm_up must not consume wood
    // from across the island.
    const warmServer = makeServer(S, "life-warm-proximity");
    const warmWorld = warmServer.world;
    const warmNpc = warmWorld.query(S.LifeAgent)[0]!;
    const warmCtx = makeFarFire(warmServer, warmNpc);
    const warmInv = S.createEmptyInventory();
    warmInv.slots[0] = { itemId: "wood", count: 1 };
    warmWorld.setComponent(warmNpc, S.Inventory, warmInv);
    warmWorld.setComponent(warmNpc, S.LifeAgent, {
      ...warmWorld.getComponent(warmNpc, S.LifeAgent)!,
      hunger: 95,
      thirst: 95,
      energy: 95,
      warmth: 20,
      social: 95,
      health: 100,
    });
    for (let i = 0; i < 80; i += 1) {
      warmServer.step();
      if (warmWorld.getComponent(warmNpc, S.LifeAgent)?.action === "moving") break;
    }
    expect(warmWorld.getComponent(warmNpc, S.LifeAgent)?.goal).toBe("warm");
    expect(warmWorld.getComponent(warmNpc, S.LifeAgent)?.action).toBe("moving");
    warmWorld.setComponent(warmCtx.fireEid, S.Campfire, {
      ...warmWorld.getComponent(warmCtx.fireEid, S.Campfire)!,
      lit: false,
      fuelTicks: 0,
    });
    for (let i = 0; i < 3; i += 1) warmServer.step();
    expect(
      S.countItem(warmWorld.getComponent(warmNpc, S.Inventory)!, "wood"),
    ).toBe(1);
    expect(warmWorld.getComponent(warmCtx.fireEid, S.Campfire)?.lit).toBe(false);
  });

  it("keeps the default 50-islander world viable over 10 days", async () => {
    const S = await loadLife();
    const lifeEvents: Array<{ tick: number; payload: Record<string, unknown> }> = [];
    const server = makeServer(S, "life-long-10d", (event) => {
      if (event.name === "life-event") {
        lifeEvents.push({ tick: event.tick, payload: event.payload as Record<string, unknown> });
      }
    });
    for (let i = 0; i < 5 * S.DAY_LENGTH_TICKS; i += 1) server.step();
    const day5 = S.getIslandLifeStats(server.world);
    expect(day5.deathsByCause.starvation ?? 0).toBe(0);
    expect(day5.survivors).toBeGreaterThanOrEqual(48);
    for (let i = 5 * S.DAY_LENGTH_TICKS; i < 10 * S.DAY_LENGTH_TICKS; i += 1) {
      server.step();
    }
    const stats = S.getIslandLifeStats(server.world);
    expect(stats.survivors).toBeGreaterThanOrEqual(47);
    expect(stats.deathsByCause.dehydration ?? 0).toBe(0);
    expect(stats.deathsByCause.starvation ?? 0).toBe(0);
    expect(stats.animals.counts.rabbit).toBeGreaterThan(0);
    expect(stats.animals.counts.boar).toBeGreaterThan(0);
    expect(stats.animals.counts.wolf).toBeGreaterThan(0);
    expect(stats.animals.births.rabbit + stats.animals.births.boar).toBeGreaterThan(0);
    expect(stats.animals.predation).toBeGreaterThan(1);
    expect(stats.animals.animalDrinks).toBeGreaterThan(0);
    expect(stats.structures.campfires).toBeGreaterThan(0);
    expect(stats.structures.litCampfires).toBeGreaterThan(0);
    expect(stats.structures.shelters).toBeGreaterThan(0);
    expect(stats.actionTotals.refuels).toBeGreaterThan(0);
    expect(stats.actionTotals.cooks).toBeGreaterThan(0);
    expect(stats.resources.recovered.berry_bush ?? 0).toBeGreaterThan(0);
    expect(stats.resources.recovered.tree ?? 0).toBeGreaterThan(0);
    expect(stats.resources.recovered.stone ?? 0).toBeGreaterThan(0);
    expect(stats.resources.byKind.berry_bush?.remaining ?? 0).toBeGreaterThan(0);
    expect(stats.resources.byKind.stone?.remaining ?? 0).toBeGreaterThan(0);
    expect(stats.resources.byKind.tree?.remaining ?? 0).toBeGreaterThan(0);
    expect(stats.ecology.grassTotal).toBeGreaterThan(0);
    expect(stats.ecology.fishTotal).toBeGreaterThan(0);
    expect(stats.actionFailures.drink ?? 0).toBe(0);
    expect(stats.actionFailures.craft_spear ?? 0).toBe(0);
    expect(stats.actionFailures.craft_fishing_rod ?? 0).toBe(0);
    expect(stats.actionFailures.build_campfire ?? 0).toBe(0);
    expect(stats.actionFailures.build_shelter ?? 0).toBe(0);
    // Settlements aggregate 1-3 meaningful camps, advance stages and unlock
    // leisure. Membership is spatially bounded now (no island-wide ghosts), so
    // a few far-roaming islanders may stay unaffiliated survival.
    expect(stats.settlements.count).toBeGreaterThanOrEqual(1);
    expect(stats.settlements.count).toBeLessThanOrEqual(4);
    expect(stats.settlements.totalMembers + stats.settlements.unaffiliated).toBe(
      stats.survivors,
    );
    expect(stats.settlements.totalMembers).toBeGreaterThanOrEqual(stats.survivors - 8);
    expect(
      stats.settlements.byStage.survival +
        stats.settlements.byStage.camp +
        stats.settlements.byStage.village +
        stats.settlements.byStage.town,
    ).toBe(stats.settlements.count);
    expect(stats.settlements.transitions.founded).toBeGreaterThanOrEqual(
      stats.settlements.count,
    );
    expect(stats.settlements.transitions.advanced).toBeGreaterThanOrEqual(3);
    expect(stats.settlements.transitions.regressed).toBeLessThanOrEqual(6);
    expect(stats.actionTotals.leisure).toBeGreaterThan(0);
    for (const settlement of stats.settlements.list) {
      expect(Object.keys(settlement).sort()).toEqual(
        [
          "campfires",
          "foundedTick",
          "foodUnits",
          "id",
          "litCampfires",
          "members",
          "shelterCapacity",
          "shelters",
          "stableTicks",
          "stage",
          "stageSinceTick",
          "storehouses",
          "storageCapacity",
          "storageFood",
          "storageStone",
          "storageWood",
          "tools",
          "workshops",
          "crops",
          "x",
          "y",
        ].sort(),
      );
      if (settlement.stage === "village" || settlement.stage === "town") {
        expect(settlement.litCampfires).toBeGreaterThanOrEqual(1);
      }
    }
    const settlementById = new Map(
      stats.settlements.list.map((settlement) => [settlement.id, settlement]),
    );
    for (const eid of server.world.query(S.LifeAgent)) {
      const agent = server.world.getComponent(eid, S.LifeAgent)!;
      if (agent.settlementId === null) continue;
      const settlement = settlementById.get(agent.settlementId);
      expect(settlement).toBeDefined();
      const transform = server.world.getTransform(eid)!;
      const dist = Math.hypot(transform.x - settlement!.x, transform.y - settlement!.y);
      // One tick of post-cadence movement can exceed the assignment boundary
      // slightly; membership itself is enforced within STAY_RADIUS per cadence.
      expect(dist).toBeLessThanOrEqual(S.LIFE_SETTLEMENT_STAY_RADIUS + 0.5);
    }
    const stageEvents = lifeEvents.filter((event) => event.payload.kind === "stage");
    expect(stageEvents.length).toBeGreaterThanOrEqual(3);
    for (const event of stageEvents) {
      expect(Object.keys(event.payload).sort()).toEqual(
        [
          "fromStage",
          "kind",
          "members",
          "phase",
          "settlementId",
          "text",
          "toStage",
          "x",
          "y",
        ].sort(),
      );
      expect(JSON.parse(JSON.stringify(event.payload))).toEqual(event.payload);
    }
    // Stage changes are hysteresis-spaced, never per-tick flicker.
    const stageTicksBySettlement = new Map<string, number[]>();
    for (const event of stageEvents) {
      const id = String(event.payload.settlementId);
      const ticks = stageTicksBySettlement.get(id) ?? [];
      ticks.push(event.tick);
      stageTicksBySettlement.set(id, ticks);
    }
    for (const ticks of stageTicksBySettlement.values()) {
      for (let i = 1; i < ticks.length; i += 1) {
        expect(ticks[i]! - ticks[i - 1]!).toBeGreaterThanOrEqual(90);
      }
    }
    const leisureEvents = lifeEvents.filter((event) => event.payload.kind === "leisure");
    expect(leisureEvents.length).toBeGreaterThan(0);
    const leisureSample = leisureEvents[0]!.payload;
    expect(Object.keys(leisureSample).sort()).toEqual(
      ["entityId", "kind", "name", "text", "x", "y"].sort(),
    );
    expect(typeof leisureSample.entityId).toBe("number");
    expect(typeof leisureSample.name).toBe("string");
    expect(typeof leisureSample.text).toBe("string");
    expect(JSON.parse(JSON.stringify(leisureSample))).toEqual(leisureSample);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  }, 60000);

  it("progresses all default settlements with facilities, crops, tasks and goals by 20 days", async () => {
    const S = await loadLife();
    const server = makeServer(S, "life-long-20d");
    for (let i = 0; i < 20 * S.DAY_LENGTH_TICKS; i += 1) server.step();
    const stats = S.getIslandLifeStats(server.world);
    expect(stats.survivors).toBe(50);
    expect(stats.deaths).toBe(0);
    expect(stats.deathsByCause.starvation ?? 0).toBe(0);
    expect(stats.deathsByCause.dehydration ?? 0).toBe(0);
    expect(stats.settlements.count).toBeGreaterThanOrEqual(4);
    expect(stats.settlements.byStage.survival).toBe(0);
    expect(stats.structures.workshops).toBeGreaterThanOrEqual(4);
    expect(stats.actionTotals.build_workshop).toBeGreaterThanOrEqual(4);
    expect(stats.actionTotals.plant).toBeGreaterThanOrEqual(4);
    expect(stats.actionTotals.harvest).toBeGreaterThan(0);
    expect(stats.tasks.created).toBeGreaterThan(0);
    expect(stats.tasks.completed).toBeGreaterThan(0);
    expect(stats.tasks.completedByKind.build_storehouse).toBeGreaterThanOrEqual(1);
    expect(stats.tasks.goals).toHaveLength(stats.settlements.count);
    for (const settlement of stats.settlements.list) {
      expect(settlement.stage).not.toBe("survival");
      expect(settlement.storehouses).toBeGreaterThanOrEqual(1);
      expect(settlement.workshops).toBeGreaterThanOrEqual(1);
      expect(settlement.crops).toBeGreaterThanOrEqual(1);
      const goal = stats.tasks.goals.find((entry) => entry.settlementId === settlement.id);
      expect(goal).toBeDefined();
      expect(goal!.stage).toBe(settlement.stage);
      const stageIndex = S.LIFE_STAGE_ORDER.indexOf(settlement.stage);
      const expectedTarget = settlement.stage === "town"
        ? "town"
        : S.LIFE_STAGE_ORDER[stageIndex + 1];
      expect(goal!.targetStage).toBe(expectedTarget);
    }
    const fourth = stats.settlements.list.find((entry) => entry.id === "settlement-4");
    expect(fourth).toBeDefined();
    expect(fourth!.stage).not.toBe("survival");
    expect(fourth!.workshops).toBeGreaterThanOrEqual(1);
    expect(fourth!.crops).toBeGreaterThanOrEqual(1);
    expect(stats.settlements.list.some((entry) => entry.stage === "town")).toBe(true);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  }, 90000);
});

describe("island-life stages, settlement aggregation and stage gating", () => {
  function makeStageMetrics(
    overrides: Partial<import("../../games/survival/island-life.js").LifeSettlementMetrics> = {},
  ): import("../../games/survival/island-life.js").LifeSettlementMetrics {
    return {
      members: 10,
      campfires: 2,
      litCampfires: 2,
      shelters: 3,
      shelterCapacity: 18,
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 0,
      storageWood: 0,
      storageStone: 0,
      workshops: 1,
      crops: 2,
      tools: 5,
      foodUnits: 10,
      foodDays: 0.5,
      avgHunger: 80,
      avgThirst: 80,
      avgWarmth: 80,
      avgHealth: 90,
      criticalNeeds: 0,
      structures: 7,
      ...overrides,
    };
  }

  function safeSpots(S: SurvivalModule): Array<{ x: number; y: number }> {
    const map = S.SURVIVAL_MAP;
    const out: Array<{ x: number; y: number }> = [];
    for (let ty = 4; ty < map.height - 4; ty += 2) {
      for (let tx = 4; tx < map.width - 4; tx += 2) {
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (S.tileAt(map, tx, ty) === S.TILE_WATER) continue;
        if (!S.isPositionWalkable(map, x, y, S.PLAYER_RADIUS)) continue;
        if (!S.isPositionSafeFromTide(map, x, y, S.PLAYER_RADIUS)) continue;
        out.push({ x, y });
      }
    }
    return out;
  }

  function findSpotPair(
    spots: Array<{ x: number; y: number }>,
    minDist: number,
    maxDist: number,
  ): { a: { x: number; y: number }; b: { x: number; y: number } } {
    for (const a of spots) {
      for (const b of spots) {
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist >= minDist && dist <= maxDist) return { a, b };
      }
    }
    throw new Error(`No safe spot pair in ${minDist}..${maxDist}`);
  }

  function findFarSpot(
    spots: Array<{ x: number; y: number }>,
    from: { x: number; y: number },
    minDist: number,
  ): { x: number; y: number } {
    for (const spot of spots) {
      if (Math.hypot(spot.x - from.x, spot.y - from.y) >= minDist) return spot;
    }
    throw new Error(`No safe spot at least ${minDist} away`);
  }

  function setAgentNeeds(
    S: SurvivalModule,
    world: World,
    eid: number,
    overrides: Partial<import("../../games/survival/island-life.js").LifeAgentComponent> = {},
  ): void {
    const agent = world.getComponent(eid, S.LifeAgent)!;
    world.setComponent(eid, S.LifeAgent, {
      ...agent,
      hunger: 95,
      thirst: 95,
      energy: 95,
      warmth: 95,
      social: 95,
      health: 100,
      ...overrides,
    });
  }

  function createFire(
    S: SurvivalModule,
    world: World,
    x: number,
    y: number,
  ): number {
    return world.createEntity("campfire", {
      transform: { x, y, space: S.DEFAULT_SPACE },
      components: [
        [
          S.Campfire,
          {
            fuelTicks: S.CAMPFIRE_MAX_FUEL_TICKS,
            maxFuelTicks: S.CAMPFIRE_MAX_FUEL_TICKS,
            lit: true,
          },
        ],
      ],
    });
  }

  function createShelter(
    S: SurvivalModule,
    world: World,
    x: number,
    y: number,
    ownerId: string,
  ): number {
    return world.createEntity("shelter", {
      transform: { x, y, space: S.DEFAULT_SPACE },
      components: [[S.LifeShelter, { ownerId, capacity: S.LIFE_SHELTER_CAPACITY }]],
    });
  }

  it("evaluates stage thresholds, stableTicks accumulation and regression hysteresis purely", async () => {
    const S = await loadLife();
    const campMetrics = makeStageMetrics({
      members: 3,
      campfires: 1,
      litCampfires: 1,
      shelters: 0,
      shelterCapacity: 0,
      storehouses: 0,
      storageCapacity: 0,
      workshops: 0,
      crops: 0,
      tools: 0,
      foodUnits: 0,
      foodDays: 0,
      structures: 1,
    });
    const villageMetrics = makeStageMetrics({
      members: 8,
      campfires: 1,
      litCampfires: 1,
      shelters: 1,
      shelterCapacity: 6,
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 0,
      workshops: 0,
      crops: 0,
      tools: 2,
      foodUnits: 2,
      foodDays: 0.13,
      structures: 3,
    });
    const townMetrics = makeStageMetrics({
      members: 15,
      campfires: 2,
      litCampfires: 2,
      shelters: 3,
      shelterCapacity: 18,
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 0,
      workshops: 1,
      crops: 0,
      tools: 4,
      foodUnits: 6,
      foodDays: 0.2,
      structures: 7,
    });

    // Survival -> camp only after sustained stability (90 ticks at 30-tick steps).
    let result = S.evaluateLifeSettlementStage({
      currentStage: "survival",
      metrics: campMetrics,
      stableTicks: 0,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({
      stage: "survival",
      advanced: false,
      regressed: false,
      stable: true,
      stableTicks: 30,
    });
    result = S.evaluateLifeSettlementStage({
      currentStage: "survival",
      metrics: campMetrics,
      stableTicks: 60,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({
      stage: "camp",
      advanced: true,
      stableTicks: 0,
      regressTicks: 0,
    });
    // Unstable needs reset stableTicks instead of accumulating.
    result = S.evaluateLifeSettlementStage({
      currentStage: "survival",
      metrics: { ...campMetrics, criticalNeeds: 1 },
      stableTicks: 60,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({
      stage: "survival",
      advanced: false,
      stable: false,
      stableTicks: 0,
    });
    // One stage per evaluation even when metrics already satisfy town.
    result = S.evaluateLifeSettlementStage({
      currentStage: "survival",
      metrics: townMetrics,
      stableTicks: 60,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({ stage: "camp", advanced: true });

    // Village requirements check tools/shelter-capacity/food; stableTicks still accrues.
    result = S.evaluateLifeSettlementStage({
      currentStage: "camp",
      metrics: { ...villageMetrics, tools: 1 },
      stableTicks: 180,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result.stage).toBe("camp");
    expect(result.advanced).toBe(false);
    expect(result.stableTicks).toBe(210);
    result = S.evaluateLifeSettlementStage({
      currentStage: "camp",
      metrics: { ...villageMetrics, shelterCapacity: 3 },
      stableTicks: 180,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result.stage).toBe("camp");
    result = S.evaluateLifeSettlementStage({
      currentStage: "camp",
      metrics: villageMetrics,
      stableTicks: 180,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({ stage: "village", advanced: true });

    // Town requires members>=15, shelters>=3 with capacity>=members, campfires>=2, tools>=4.
    result = S.evaluateLifeSettlementStage({
      currentStage: "village",
      metrics: { ...townMetrics, shelters: 2, shelterCapacity: 12 },
      stableTicks: 330,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result.stage).toBe("village");
    result = S.evaluateLifeSettlementStage({
      currentStage: "village",
      metrics: townMetrics,
      stableTicks: 330,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({ stage: "town", advanced: true });

    // Sustained regression hysteresis: village with members<6 holds for 210 ticks,
    // then drops exactly one stage at 240 total regression ticks.
    const regressing = { ...villageMetrics, members: 5 };
    let regressTicks = 0;
    for (let i = 0; i < 7; i += 1) {
      const step = S.evaluateLifeSettlementStage({
        currentStage: "village",
        metrics: regressing,
        stableTicks: 0,
        regressTicks,
        stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
      });
      expect(step.stage).toBe("village");
      expect(step.regressed).toBe(false);
      regressTicks = step.regressTicks;
    }
    expect(regressTicks).toBe(210);
    const regressed = S.evaluateLifeSettlementStage({
      currentStage: "village",
      metrics: regressing,
      stableTicks: 0,
      regressTicks,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(regressed).toMatchObject({
      stage: "camp",
      advanced: false,
      regressed: true,
      stableTicks: 0,
      regressTicks: 0,
    });
    // Recovering metrics clear regression pressure without flicker.
    const pressure = S.evaluateLifeSettlementStage({
      currentStage: "village",
      metrics: regressing,
      stableTicks: 0,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(pressure.regressTicks).toBe(30);
    const recovered = S.evaluateLifeSettlementStage({
      currentStage: "village",
      metrics: villageMetrics,
      stableTicks: 0,
      regressTicks: pressure.regressTicks,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(recovered).toMatchObject({ stage: "village", regressed: false, regressTicks: 0 });
    // Crisis/fire/shelter/member loss conditions.
    expect(S.lifeStageRegressionCondition("survival", makeStageMetrics())).toBe(false);
    expect(
      S.lifeStageRegressionCondition("camp", {
        ...campMetrics,
        campfires: 0,
        shelters: 0,
        structures: 0,
      }),
    ).toBe(true);
    expect(S.lifeStageRegressionCondition("village", { ...villageMetrics, campfires: 0 })).toBe(true);
    expect(S.lifeStageRegressionCondition("town", { ...townMetrics, shelters: 1 })).toBe(true);
    expect(
      S.lifeStageRegressionCondition("village", {
        ...villageMetrics,
        criticalNeeds: Math.ceil(villageMetrics.members * 0.3),
      }),
    ).toBe(true);
    // Village/town require a lit campfire both for advancement and to avoid
    // sustained regression; camp still allows an unlit hearth.
    expect(S.LIFE_STAGE_THRESHOLDS.village.minLitCampfires).toBeGreaterThanOrEqual(1);
    expect(S.LIFE_STAGE_THRESHOLDS.town.minLitCampfires).toBeGreaterThanOrEqual(1);
    expect(S.meetsLifeStageThresholds("village", villageMetrics)).toBe(true);
    expect(S.meetsLifeStageThresholds("village", { ...villageMetrics, litCampfires: 0 })).toBe(
      false,
    );
    expect(S.meetsLifeStageThresholds("town", townMetrics)).toBe(true);
    expect(S.meetsLifeStageThresholds("town", { ...townMetrics, litCampfires: 0 })).toBe(false);
    expect(S.lifeStageRegressionCondition("village", { ...villageMetrics, litCampfires: 0 })).toBe(
      true,
    );
    expect(S.lifeStageRegressionCondition("town", { ...townMetrics, litCampfires: 0 })).toBe(true);
    expect(S.lifeSettlementCampfireTarget("survival")).toBe(0);
    expect(S.lifeSettlementCampfireTarget("camp")).toBe(1);
    expect(S.lifeSettlementCampfireTarget("village")).toBe(2);
    expect(S.lifeSettlementCampfireTarget("town")).toBe(2);
    expect(S.lifeSettlementLitCampfireTarget("survival")).toBe(0);
    expect(S.lifeSettlementLitCampfireTarget("camp")).toBe(1);
    expect(S.lifeSettlementLitCampfireTarget("village")).toBe(1);
    expect(S.lifeSettlementLitCampfireTarget("town")).toBe(1);
    expect(S.LIFE_STAGE_REGRESS_TICKS.village).toBe(240);
  });

  it("gates utility, GOAP leisure, sharing and dialogue by stage", async () => {
    const S = await loadLife();
    const baseAgent = {
      hunger: 90,
      thirst: 90,
      energy: 90,
      warmth: 90,
      social: 70,
      health: 100,
      stage: "survival" as const,
    };
    const traits = {
      sociability: 0.5,
      diligence: 0.5,
      altruism: 0.5,
      foodPreference: "any" as const,
      homestead: true,
    };
    const env = {
      phase: "day" as const,
      weather: "clear" as const,
      season: "spring" as const,
      coldRisk: false,
    };
    const base = {
      agent: baseAgent,
      traits,
      env,
      tick: 100,
      lastTalkTick: 0,
      hasFood: false,
      hasCooked: false,
      hasHerb: false,
      shelterNear: false,
      shelterNeeded: false,
      shelterCount: 0,
      fireNeeded: false,
      leisureReady: true,
      settlementCriticalNeeds: 0,
    };
    // Survival: normal social suppressed, no leisure, no homestead shelter bonus.
    let scores = S.computeLifeGoalScores(base);
    expect(scores.find((entry) => entry.goal === "socialize")).toBeUndefined();
    expect(scores.find((entry) => entry.goal === "leisure")).toBeUndefined();
    expect(scores.find((entry) => entry.goal === "shelter")).toBeUndefined();
    // Critical social still allowed in survival.
    scores = S.computeLifeGoalScores({
      ...base,
      agent: { ...baseAgent, social: 20 },
    });
    expect(scores.find((entry) => entry.goal === "socialize")).toBeDefined();
    // Immediate help/share social only when baseline needs are safe.
    scores = S.computeLifeGoalScores({
      ...base,
      agent: { ...baseAgent, social: 40, hunger: 65 },
      hasFood: true,
    });
    expect(scores.find((entry) => entry.goal === "socialize")).toBeDefined();
    scores = S.computeLifeGoalScores({
      ...base,
      agent: { ...baseAgent, social: 40, hunger: 30 },
      hasFood: true,
    });
    expect(scores.find((entry) => entry.goal === "socialize")).toBeUndefined();
    // Survival shelter only when cold/rain/storm/warmth<55 (homestead ignored).
    scores = S.computeLifeGoalScores({ ...base, env: { ...env, weather: "rain" } });
    expect(scores.find((entry) => entry.goal === "shelter")).toBeDefined();
    scores = S.computeLifeGoalScores({
      ...base,
      agent: { ...baseAgent, warmth: 40 },
    });
    expect(scores.find((entry) => entry.goal === "shelter")).toBeDefined();
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: { ...baseAgent, stage: "camp" },
        env: { ...env, weather: "rain" },
        shelterNear: true,
      }).find((entry) => entry.goal === "shelter"),
    ).toBeUndefined();

    // Camp: moderated socializing, coverage building, no leisure.
    const campAgent = { ...baseAgent, stage: "camp" as const };
    const campScores = S.computeLifeGoalScores({ ...base, agent: campAgent });
    const campSocial = campScores.find((entry) => entry.goal === "socialize");
    expect(campSocial).toBeDefined();
    expect(campSocial!.score).toBeLessThan((100 - 70) * 0.95 + 6 + 0.5 * 12);
    expect(campScores.find((entry) => entry.goal === "leisure")).toBeUndefined();
    const campCoverage = S.computeLifeGoalScores({
      ...base,
      agent: campAgent,
      shelterNeeded: true,
      shelterCount: 0,
    });
    expect(campCoverage.find((entry) => entry.goal === "shelter")!.score).toBeGreaterThan(35);
    expect(
      S.computeLifeGoalScores({ ...base, agent: campAgent, fireNeeded: true }).find(
        (entry) => entry.goal === "warm",
      ),
    ).toBeDefined();

    // Village/town: full social score, leisure when safe/ready/not crisis, gone under pressure.
    const villageAgent = { ...baseAgent, stage: "village" as const };
    const villageScores = S.computeLifeGoalScores({ ...base, agent: villageAgent });
    expect(villageScores.find((entry) => entry.goal === "leisure")).toBeDefined();
    expect(villageScores.find((entry) => entry.goal === "socialize")!.score).toBeGreaterThan(
      campSocial!.score,
    );
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: { ...baseAgent, stage: "town" as const },
      }).find((entry) => entry.goal === "leisure"),
    ).toBeDefined();
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: villageAgent,
        settlementCriticalNeeds: 1,
      }).find((entry) => entry.goal === "leisure"),
    ).toBeUndefined();
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: villageAgent,
        leisureReady: false,
      }).find((entry) => entry.goal === "leisure"),
    ).toBeUndefined();
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: { ...villageAgent, hunger: 30 },
      }).find((entry) => entry.goal === "leisure"),
    ).toBeUndefined();
    // Regression to survival/camp removes leisure.
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: { ...baseAgent, stage: "survival" as const },
      }).find((entry) => entry.goal === "leisure"),
    ).toBeUndefined();
    expect(
      S.computeLifeGoalScores({
        ...base,
        agent: { ...baseAgent, stage: "camp" as const },
      }).find((entry) => entry.goal === "leisure"),
    ).toBeUndefined();

    // GOAP: 33 actions including stage-gated leisure/facilities/farming/tasks.
    expect(S.LIFE_GOAP_ACTIONS).toHaveLength(33);
    expect(S.LIFE_GOAP_ACTION_BY_ID.leisure?.preconditions).toEqual({
      canLeisure: true,
      relaxed: false,
    });
    expect(
      S.planLifeActions("leisure", S.initialLifePlannerState({ canLeisure: false, relaxed: false })),
    ).toBeNull();
    const leisurePlan = S.planLifeActions(
      "leisure",
      S.initialLifePlannerState({ canLeisure: true, relaxed: false }),
    );
    expect(leisurePlan?.ids).toEqual(["leisure"]);
    const relaxedState = S.applyLifeGoapAction(
      S.initialLifePlannerState({ canLeisure: true, relaxed: false }),
      S.LIFE_GOAP_ACTION_BY_ID.leisure!,
    );
    expect(S.lifeStateSatisfiesConditions(relaxedState, S.LIFE_GOAP_GOALS.leisure)).toBe(true);

    // Stage-aware dialogue templates differ between survival and settled stages.
    expect(S.lifeStageDialogueLines("survival").join("")).toMatch(/水|狼|小心/);
    expect(S.lifeStageDialogueLines("camp").join("")).toMatch(/营地|火|棚子/);
    expect(S.lifeStageDialogueLines("village").join("")).toMatch(/村|邻里|歇/);
  });

  it("clusters structures, assigns members with unaffiliated survivors, advances stages and dissolves", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "4242",
    });
    const events: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-settlement-cluster", (event) => {
      if (event.name === "life-event") {
        events.push(event.payload as Record<string, unknown>);
      }
    });
    const world = server.world;
    const spots = safeSpots(S);
    const { a, b: far } = findSpotPair(spots, 36, 60);
    const npcs = world.query(S.LifeAgent).slice().sort((x, y) => x - y);
    expect(npcs).toHaveLength(4);
    for (const eid of npcs) setAgentNeeds(S, world, eid);
    world.updateTransform(npcs[0]!, { x: a.x + 0.3, y: a.y });
    world.updateTransform(npcs[1]!, { x: a.x - 0.3, y: a.y });
    world.updateTransform(npcs[2]!, { x: a.x, y: a.y + 0.3 });
    world.updateTransform(npcs[3]!, { x: far.x, y: far.y });
    const fireEid = createFire(S, world, a.x, a.y);
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    let settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.nextId).toBe(2);
    expect(settlements.settlements).toHaveLength(1);
    let settlement = settlements.settlements[0]!;
    expect(settlement.id).toBe("settlement-1");
    expect(settlement.members).toBe(3);
    expect(settlement.campfires).toBe(1);
    expect(settlement.litCampfires).toBe(1);
    expect(settlement.shelters).toBe(0);
    expect(settlement.foundedTick).toBe(30);
    expect(settlement.stage).toBe("survival");
    expect(Object.keys(settlement).sort()).toEqual(
      [
        "campfires",
        "foundedTick",
        "foodUnits",
        "id",
        "litCampfires",
        "members",
        "shelterCapacity",
        "shelters",
        "stableTicks",
        "stage",
        "stageSinceTick",
        "storehouses",
        "storageCapacity",
        "storageFood",
        "storageStone",
        "storageWood",
        "tools",
        "workshops",
        "crops",
        "x",
        "y",
      ].sort(),
    );
    expect(JSON.parse(JSON.stringify(settlement))).toEqual(settlement);
    let agents = npcs.map((eid) => world.getComponent(eid, S.LifeAgent)!);
    expect(agents[0]!.settlementId).toBe("settlement-1");
    expect(agents[1]!.settlementId).toBe("settlement-1");
    expect(agents[2]!.settlementId).toBe("settlement-1");
    expect(agents[0]!.stage).toBe("survival");
    expect(agents[3]!.settlementId).toBeNull();
    expect(agents[3]!.stage).toBe("survival");
    const founded = events.filter(
      (payload) => payload.kind === "settlement" && payload.phase === "founded",
    );
    expect(founded).toHaveLength(1);
    expect(Object.keys(founded[0]!).sort()).toEqual(
      ["kind", "members", "phase", "settlementId", "stage", "text", "x", "y"].sort(),
    );
    expect(founded[0]).toMatchObject({
      kind: "settlement",
      phase: "founded",
      settlementId: "settlement-1",
      members: 3,
      stage: "survival",
    });
    expect(typeof founded[0]!.text).toBe("string");
    expect(JSON.parse(JSON.stringify(founded[0]))).toEqual(founded[0]);

    // After 90 stable ticks the settlement advances to camp and members update.
    for (let i = 0; i < 60; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    settlement = settlements.settlements[0]!;
    expect(settlement.stage).toBe("camp");
    agents = npcs.map((eid) => world.getComponent(eid, S.LifeAgent)!);
    expect(agents[0]!.stage).toBe("camp");
    expect(agents[1]!.stage).toBe("camp");
    expect(agents[2]!.stage).toBe("camp");
    expect(agents[3]!.stage).toBe("survival");
    const stageEvents = events.filter((payload) => payload.kind === "stage");
    expect(stageEvents).toHaveLength(1);
    expect(Object.keys(stageEvents[0]!).sort()).toEqual(
      [
        "fromStage",
        "kind",
        "members",
        "phase",
        "settlementId",
        "text",
        "toStage",
        "x",
        "y",
      ].sort(),
    );
    expect(stageEvents[0]).toMatchObject({
      kind: "stage",
      phase: "advanced",
      settlementId: "settlement-1",
      fromStage: "survival",
      toStage: "camp",
    });
    expect(JSON.parse(JSON.stringify(stageEvents[0]))).toEqual(stageEvents[0]);

    // Destroying the last structure no longer deletes the settlement at once:
    // it stays as a zero-structure camp regressing through hysteresis, then
    // dissolves with a settlement `dissolved` event and unaffiliates members.
    world.destroyEntity(fireEid);
    for (const eid of [...world.findByKind("campfire"), ...world.findByKind("shelter")]) {
      if (world.hasEntity(eid)) world.destroyEntity(eid);
    }
    for (let i = 0; i < 30; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    settlement = settlements.settlements[0]!;
    expect(settlement.id).toBe("settlement-1");
    expect(settlement.stage).toBe("camp");
    expect(settlement.campfires).toBe(0);
    expect(settlement.shelters).toBe(0);
    expect(
      events.filter((payload) => payload.kind === "stage" && payload.phase === "regressed"),
    ).toHaveLength(0);
    expect(
      events.filter((payload) => payload.kind === "settlement" && payload.phase === "dissolved"),
    ).toHaveLength(0);
    // Camp needs 180 sustained regression ticks at 30-tick cadence (6 updates);
    // the first update already accrued 30, so 150 more steps cross survival.
    for (let i = 0; i < 150; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toEqual([]);
    expect(settlements.nextId).toBe(2);
    agents = npcs.map((eid) => world.getComponent(eid, S.LifeAgent)!);
    for (const agent of agents) {
      expect(agent.settlementId).toBeNull();
      expect(agent.stage).toBe("survival");
    }
    const regressed = events.filter(
      (payload) => payload.kind === "stage" && payload.phase === "regressed",
    );
    expect(regressed).toHaveLength(1);
    expect(regressed[0]).toMatchObject({
      kind: "stage",
      phase: "regressed",
      settlementId: "settlement-1",
      fromStage: "camp",
      toStage: "survival",
    });
    const dissolved = events.filter(
      (payload) => payload.kind === "settlement" && payload.phase === "dissolved",
    );
    expect(dissolved).toHaveLength(1);
    expect(Object.keys(dissolved[0]!).sort()).toEqual(
      ["kind", "members", "phase", "settlementId", "text", "x", "y"].sort(),
    );
    expect(dissolved[0]).toMatchObject({
      kind: "settlement",
      phase: "dissolved",
      settlementId: "settlement-1",
    });
    expect(typeof dissolved[0]!.members).toBe("number");
    expect(typeof dissolved[0]!.text).toBe("string");
    expect(JSON.parse(JSON.stringify(dissolved[0]))).toEqual(dissolved[0]);
  });

  it("merges nearby settlements keeping the min id and broadcasts a merged event", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "5151",
    });
    const events: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-settlement-merge", (event) => {
      if (event.name === "life-event") {
        events.push(event.payload as Record<string, unknown>);
      }
    });
    const world = server.world;
    const spots = safeSpots(S);
    const { a, b } = findSpotPair(spots, 18, 22);
    const npcs = world.query(S.LifeAgent).slice().sort((x, y) => x - y);
    expect(npcs).toHaveLength(4);
    for (const eid of npcs) setAgentNeeds(S, world, eid);
    world.updateTransform(npcs[0]!, { x: a.x + 0.3, y: a.y });
    world.updateTransform(npcs[1]!, { x: a.x - 0.3, y: a.y });
    world.updateTransform(npcs[2]!, { x: b.x + 0.3, y: b.y });
    world.updateTransform(npcs[3]!, { x: b.x - 0.3, y: b.y });
    const fireAEid = createFire(S, world, a.x, a.y);
    const fireBEid = createFire(S, world, b.x, b.y);
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    let settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements.map((entry) => entry.id)).toEqual([
      "settlement-1",
      "settlement-2",
    ]);
    expect(settlements.settlements.map((entry) => entry.members)).toEqual([2, 2]);
    expect(settlements.nextId).toBe(3);
    let agents = npcs.map((eid) => world.getComponent(eid, S.LifeAgent)!);
    expect(agents[0]!.settlementId).toBe("settlement-1");
    expect(agents[2]!.settlementId).toBe("settlement-2");

    // Bridge fire within LINK/MERGE range collapses both clusters into min id.
    const bridgeFireEid = createFire(S, world, (a.x + b.x) / 2, (a.y + b.y) / 2);
    for (let i = 0; i < 30; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    const merged = settlements.settlements[0]!;
    expect(merged.id).toBe("settlement-1");
    expect(merged.members).toBe(4);
    expect(merged.campfires).toBe(3);
    expect(settlements.nextId).toBe(3);
    agents = npcs.map((eid) => world.getComponent(eid, S.LifeAgent)!);
    for (const agent of agents) expect(agent.settlementId).toBe("settlement-1");
    const mergedEvents = events.filter(
      (payload) => payload.kind === "settlement" && payload.phase === "merged",
    );
    expect(mergedEvents).toHaveLength(1);
    expect(Object.keys(mergedEvents[0]!).sort()).toEqual(
      [
        "absorbedId",
        "kind",
        "members",
        "phase",
        "settlementId",
        "stage",
        "text",
        "x",
        "y",
      ].sort(),
    );
    expect(mergedEvents[0]).toMatchObject({
      kind: "settlement",
      phase: "merged",
      settlementId: "settlement-1",
      absorbedId: "settlement-2",
      members: 4,
    });
    expect(JSON.parse(JSON.stringify(mergedEvents[0]))).toEqual(mergedEvents[0]);

    // Removing the bridge splits the merged cluster again: the old id stays
    // with one side (structure overlap tie -> lower min eid), the other side
    // becomes a fresh settlement id, and nearby residents follow their local
    // structures instead of ghosting to the old settlement.
    world.destroyEntity(bridgeFireEid);
    for (let i = 0; i < 30; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.nextId).toBe(4);
    expect(settlements.settlements.map((entry) => entry.id)).toEqual([
      "settlement-1",
      "settlement-3",
    ]);
    expect(settlements.settlements.map((entry) => entry.members)).toEqual([2, 2]);
    expect(settlements.settlements.map((entry) => entry.campfires)).toEqual([1, 1]);
    agents = npcs.map((eid) => world.getComponent(eid, S.LifeAgent)!);
    expect(agents[0]!.settlementId).toBe("settlement-1");
    expect(agents[1]!.settlementId).toBe("settlement-1");
    expect(agents[2]!.settlementId).toBe("settlement-3");
    expect(agents[3]!.settlementId).toBe("settlement-3");
    for (const [index, eid] of npcs.entries()) {
      const transform = world.getTransform(eid)!;
      const agent = agents[index]!;
      const settlement = settlements.settlements.find((entry) => entry.id === agent.settlementId)!;
      expect(Math.hypot(transform.x - settlement.x, transform.y - settlement.y)).toBeLessThanOrEqual(
        S.LIFE_SETTLEMENT_STAY_RADIUS,
      );
    }
    expect([fireAEid, fireBEid].every((eid) => world.hasEntity(eid))).toBe(true);
  });

  it("regresses a village to camp with hysteresis after sustained member loss", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "3",
      SURVIVAL_LIFE_SEED: "6262",
    });
    const events: Array<{ tick: number; payload: Record<string, unknown> }> = [];
    const server = makeServer(S, "life-stage-regress", (event) => {
      if (event.name === "life-event") {
        events.push({ tick: event.tick, payload: event.payload as Record<string, unknown> });
      }
    });
    const world = server.world;
    const spot = safeSpots(S)[0]!;
    const npcs = world.query(S.LifeAgent).slice().sort((x, y) => x - y);
    expect(npcs).toHaveLength(3);
    for (let i = 0; i < npcs.length; i += 1) {
      const eid = npcs[i]!;
      setAgentNeeds(S, world, eid, { stage: "village", settlementId: "settlement-1" });
      world.updateTransform(eid, {
        x: spot.x + (i - 1) * 0.4,
        y: spot.y,
      });
    }
    createFire(S, world, spot.x + 1.5, spot.y);
    createFire(S, world, spot.x - 1.5, spot.y);
    createShelter(S, world, spot.x, spot.y + 1.5, "islander-001");
    createShelter(S, world, spot.x, spot.y - 1.5, "islander-002");
    const worldEid = world.findByKind("world")[0]!;
    world.setComponent(worldEid, S.LifeSettlements, {
      settlements: [
        {
          id: "settlement-1",
          x: spot.x,
          y: spot.y,
          stage: "village",
          members: 3,
          campfires: 2,
          litCampfires: 2,
          shelters: 2,
          shelterCapacity: 12,
          storehouses: 1,
          storageCapacity: 60,
          storageFood: 0,
          storageWood: 0,
          storageStone: 0,
          workshops: 0,
          crops: 0,
          tools: 0,
          foodUnits: 0,
          stableTicks: 0,
          foundedTick: 0,
          stageSinceTick: 0,
        },
      ],
      nextId: 2,
    });

    // 210 ticks of regression pressure (< 240) keeps the village stage.
    for (let i = 0; i < 210; i += 1) server.step();
    let settlement = world.getComponent(worldEid, S.LifeSettlements)!.settlements[0]!;
    expect(settlement.stage).toBe("village");
    expect(events.filter((event) => event.payload.kind === "stage")).toHaveLength(0);
    // 240 ticks crosses the hysteresis threshold: one-step regression to camp.
    for (let i = 0; i < 30; i += 1) server.step();
    settlement = world.getComponent(worldEid, S.LifeSettlements)!.settlements[0]!;
    expect(settlement.id).toBe("settlement-1");
    expect(settlement.stage).toBe("camp");
    expect(settlement.stableTicks).toBe(0);
    expect(settlement.stageSinceTick).toBe(240);
    for (const eid of npcs) {
      expect(world.getComponent(eid, S.LifeAgent)!.stage).toBe("camp");
    }
    const regressed = events.filter((event) => event.payload.kind === "stage");
    expect(regressed).toHaveLength(1);
    expect(regressed[0]!.tick).toBe(240);
    expect(regressed[0]!.payload).toMatchObject({
      kind: "stage",
      phase: "regressed",
      settlementId: "settlement-1",
      fromStage: "village",
      toStage: "camp",
    });
    expect(JSON.parse(JSON.stringify(regressed[0]!.payload))).toEqual(regressed[0]!.payload);
  });

  it("bounds membership stickiness by STAY_RADIUS and drops far ghosts", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "7373",
    });
    const server = makeServer(S, "life-stay-radius");
    const world = server.world;
    const spots = safeSpots(S);
    const spot = spots[0]!;
    const midSpot = spots.find((candidate) => {
      const dist = Math.hypot(candidate.x - spot.x, candidate.y - spot.y);
      return dist >= 29 && dist <= 34;
    });
    const farSpot = spots.find(
      (candidate) => Math.hypot(candidate.x - spot.x, candidate.y - spot.y) >= 45,
    );
    expect(midSpot).toBeDefined();
    expect(farSpot).toBeDefined();
    const npcs = world.query(S.LifeAgent).slice().sort((a, b) => a - b);
    expect(npcs).toHaveLength(4);
    for (const eid of npcs) setAgentNeeds(S, world, eid);
    world.updateTransform(npcs[0]!, { x: spot.x + 0.2, y: spot.y });
    world.updateTransform(npcs[1]!, { x: spot.x - 0.2, y: spot.y });
    world.updateTransform(npcs[2]!, { x: spot.x, y: spot.y + 0.2 });
    world.updateTransform(npcs[3]!, { x: farSpot!.x, y: farSpot!.y });
    createFire(S, world, spot.x, spot.y);
    const worldEid = world.findByKind("world")[0]!;
    for (let i = 0; i < 30; i += 1) server.step();
    let settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    expect(settlements.settlements[0]!.members).toBe(3);
    expect(world.getComponent(npcs[0]!, S.LifeAgent)!.settlementId).toBe("settlement-1");
    expect(world.getComponent(npcs[3]!, S.LifeAgent)!.settlementId).toBeNull();

    // Existing member at 29..34 (>JOIN 26, <=STAY 38) keeps membership while
    // its settlement is still the nearest candidate.
    world.updateTransform(npcs[0]!, { x: midSpot!.x, y: midSpot!.y });
    for (let i = 0; i < 30; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(world.getComponent(npcs[0]!, S.LifeAgent)!.settlementId).toBe("settlement-1");
    expect(settlements.settlements[0]!.members).toBe(3);
    const settlement0 = settlements.settlements[0]!;
    expect(
      Math.hypot(midSpot!.x - settlement0.x, midSpot!.y - settlement0.y),
    ).toBeLessThanOrEqual(S.LIFE_SETTLEMENT_STAY_RADIUS);

    // Further than STAY_RADIUS: no ghost membership across the map.
    world.updateTransform(npcs[0]!, { x: farSpot!.x, y: farSpot!.y });
    for (let i = 0; i < 30; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(world.getComponent(npcs[0]!, S.LifeAgent)!.settlementId).toBeNull();
    expect(world.getComponent(npcs[0]!, S.LifeAgent)!.stage).toBe("survival");
    expect(settlements.settlements[0]!.members).toBe(2);
    const settlement = settlements.settlements[0]!;
    for (const eid of world.query(S.LifeAgent)) {
      const agent = world.getComponent(eid, S.LifeAgent)!;
      if (agent.settlementId === null) continue;
      const transform = world.getTransform(eid)!;
      expect(
        Math.hypot(transform.x - settlement.x, transform.y - settlement.y),
      ).toBeLessThanOrEqual(S.LIFE_SETTLEMENT_STAY_RADIUS + 0.5);
    }
  });

  it("restricts talk recruitment to bounded, non-stealing eligibility and defers mutation to cadence", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
      SURVIVAL_LIFE_SEED: "7474",
    });
    const server = makeServer(S, "life-recruit");
    const world = server.world;
    const spots = safeSpots(S);
    const { a, b } = findSpotPair(spots, 30, 45);
    const worldEid = world.findByKind("world")[0]!;
    const makeSettlement = (
      id: string,
      x: number,
      y: number,
    ): import("../../games/survival/island-life.js").LifeSettlement => ({
      id,
      x,
      y,
      stage: "camp",
      members: 4,
      campfires: 1,
      litCampfires: 1,
      shelters: 1,
      shelterCapacity: 6,
      storehouses: 0,
      storageCapacity: 0,
      storageFood: 0,
      storageWood: 0,
      storageStone: 0,
      workshops: 0,
      crops: 0,
      tools: 0,
      foodUnits: 0,
      stableTicks: 0,
      foundedTick: 0,
      stageSinceTick: 0,
    });
    world.setComponent(worldEid, S.LifeSettlements, {
      settlements: [makeSettlement("settlement-1", a.x, a.y), makeSettlement("settlement-2", b.x, b.y)],
      nextId: 3,
    });
    const listenerEid = world.query(S.LifeAgent).slice().sort((x, y) => x - y)[0]!;
    const setListener = (overrides: Partial<import("../../games/survival/island-life.js").LifeAgentComponent>) => {
      const current = world.getComponent(listenerEid, S.LifeAgent)!;
      world.setComponent(listenerEid, S.LifeAgent, {
        ...current,
        settlementId: null,
        stage: "survival",
        ...overrides,
      });
    };
    const place = (x: number, y: number) => world.updateTransform(listenerEid, { x, y });

    setListener({});
    place(a.x + 4, a.y);
    expect(S.lifeSettlementRecruitEligible(world, "settlement-1", listenerEid)).toBe(true);
    // Eligibility check itself must not mutate membership; next cadence does.
    expect(world.getComponent(listenerEid, S.LifeAgent)!.settlementId).toBeNull();

    place(a.x + S.LIFE_SETTLEMENT_JOIN_RADIUS + 4, a.y);
    expect(S.lifeSettlementRecruitEligible(world, "settlement-1", listenerEid)).toBe(false);

    // A listener already in another established settlement cannot be stolen.
    place(a.x + 4, a.y);
    setListener({ settlementId: "settlement-2", stage: "camp" });
    expect(S.lifeSettlementRecruitEligible(world, "settlement-1", listenerEid)).toBe(false);

    // A survival-stage listener in settlement-2 is only eligible when the
    // target is clearly closer (>=2 units) and still nearest.
    setListener({ settlementId: "settlement-2", stage: "survival" });
    const between = (fraction: number) => ({
      x: a.x + (b.x - a.x) * fraction,
      y: a.y + (b.y - a.y) * fraction,
    });
    const nearA = between(0.15);
    place(nearA.x, nearA.y);
    expect(S.lifeSettlementRecruitEligible(world, "settlement-1", listenerEid)).toBe(true);
    const nearMiddle = between(0.48);
    place(nearMiddle.x, nearMiddle.y);
    expect(S.lifeSettlementRecruitEligible(world, "settlement-1", listenerEid)).toBe(false);

    // Unaffiliated near settlement-2 is not eligible for settlement-1 even if
    // within JOIN of both when settlement-2 is closer.
    setListener({});
    place(b.x + 4, b.y);
    expect(S.lifeSettlementRecruitEligible(world, "settlement-1", listenerEid)).toBe(false);
  });

  it("regresses a village with zero structures through hysteresis and emits dissolved", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "8484",
    });
    const events: Array<{ tick: number; payload: Record<string, unknown> }> = [];
    const server = makeServer(S, "life-zero-structures", (event) => {
      if (event.name === "life-event") {
        events.push({ tick: event.tick, payload: event.payload as Record<string, unknown> });
      }
    });
    const world = server.world;
    const spot = safeSpots(S)[0]!;
    const npcs = world.query(S.LifeAgent).slice().sort((a, b) => a - b);
    expect(npcs).toHaveLength(6);
    for (let i = 0; i < npcs.length; i += 1) {
      const eid = npcs[i]!;
      setAgentNeeds(S, world, eid, { stage: "village", settlementId: "settlement-1" });
      world.updateTransform(eid, {
        x: spot.x + ((i % 3) - 1) * 0.4,
        y: spot.y + (Math.floor(i / 3) - 0.5) * 0.4,
      });
    }
    const fireA = createFire(S, world, spot.x + 1.5, spot.y);
    const fireB = createFire(S, world, spot.x - 1.5, spot.y);
    const shelterA = createShelter(S, world, spot.x, spot.y + 1.5, "islander-001");
    const shelterB = createShelter(S, world, spot.x, spot.y - 1.5, "islander-002");
    const storehouseEid = world.createEntity("storehouse", {
      transform: { x: spot.x + 2.5, y: spot.y, space: S.DEFAULT_SPACE },
      components: [[S.LifeStorage, S.createLifeStorage(S.LIFE_STORAGE_CAPACITY)]],
    });
    const worldEid = world.findByKind("world")[0]!;
    world.setComponent(worldEid, S.LifeSettlements, {
      settlements: [
        {
          id: "settlement-1",
          x: spot.x,
          y: spot.y,
          stage: "village",
          members: 6,
          campfires: 2,
          litCampfires: 2,
          shelters: 2,
          shelterCapacity: 12,
          storehouses: 1,
          storageCapacity: 60,
          storageFood: 0,
          storageWood: 0,
          storageStone: 0,
          workshops: 0,
          crops: 0,
          tools: 0,
          foodUnits: 0,
          stableTicks: 0,
          foundedTick: 0,
          stageSinceTick: 0,
        },
      ],
      nextId: 2,
    });
    // Deplete wood/stone so the dislodged villagers cannot rebuild structures
    // during the hysteresis window (this test isolates dissolve semantics).
    for (const eid of world.query(S.ResourceNode)) {
      const kind = world.getKind(eid);
      if (kind !== "tree" && kind !== "driftwood" && kind !== "stone") continue;
      const node = world.getComponent(eid, S.ResourceNode);
      if (!node || node.remaining <= 0) continue;
      world.setComponent(eid, S.ResourceNode, { ...node, remaining: 0 });
    }
    for (let i = 0; i < 30; i += 1) server.step();
    let settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    expect(settlements.settlements[0]!.stage).toBe("village");

    for (const eid of [fireA, fireB, shelterA, shelterB, storehouseEid]) world.destroyEntity(eid);
    for (let i = 0; i < 30; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    expect(settlements.settlements[0]!.id).toBe("settlement-1");
    expect(settlements.settlements[0]!.stage).toBe("village");
    expect(settlements.settlements[0]!.campfires).toBe(0);
    expect(settlements.settlements[0]!.shelters).toBe(0);
    expect(
      events.filter(
        (event) => event.payload.kind === "stage" && event.payload.phase === "regressed",
      ),
    ).toHaveLength(0);

    // 240 ticks of regression pressure (village hysteresis): one-step drop to camp.
    for (let i = 0; i < 210; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    expect(settlements.settlements[0]!.stage).toBe("camp");
    let regressed = events.filter(
      (event) => event.payload.kind === "stage" && event.payload.phase === "regressed",
    );
    expect(regressed).toHaveLength(1);
    expect(regressed[0]!.payload).toMatchObject({
      kind: "stage",
      phase: "regressed",
      settlementId: "settlement-1",
      fromStage: "village",
      toStage: "camp",
    });
    expect(regressed[0]!.tick).toBe(270);

    // Camp hysteresis (180) then survival + zero structures dissolves.
    for (let i = 0; i < 180; i += 1) server.step();
    settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toEqual([]);
    expect(settlements.nextId).toBe(2);
    regressed = events.filter(
      (event) => event.payload.kind === "stage" && event.payload.phase === "regressed",
    );
    expect(regressed).toHaveLength(2);
    expect(regressed[1]!.tick).toBe(450);
    expect(regressed[1]!.payload).toMatchObject({
      kind: "stage",
      phase: "regressed",
      settlementId: "settlement-1",
      fromStage: "camp",
      toStage: "survival",
    });
    const dissolved = events.filter(
      (event) =>
        event.payload.kind === "settlement" && event.payload.phase === "dissolved",
    );
    expect(dissolved).toHaveLength(1);
    expect(dissolved[0]!.tick).toBe(450);
    expect(Object.keys(dissolved[0]!.payload).sort()).toEqual(
      ["kind", "members", "phase", "settlementId", "text", "x", "y"].sort(),
    );
    expect(dissolved[0]!.payload).toMatchObject({
      kind: "settlement",
      phase: "dissolved",
      settlementId: "settlement-1",
    });
    expect(JSON.parse(JSON.stringify(dissolved[0]!.payload))).toEqual(dissolved[0]!.payload);
    for (const eid of npcs) {
      if (!world.hasEntity(eid)) continue;
      const agent = world.getComponent(eid, S.LifeAgent)!;
      expect(agent.settlementId).toBeNull();
      expect(agent.stage).toBe("survival");
    }
    const stats = S.getIslandLifeStats(world);
    expect(stats.settlements.transitions.dissolved).toBe(1);
  });

  it("rejects corrupt LifeSettlements and LifeAgent snapshot state fail-fast", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "4242",
    });
    const server = makeServer(S, "life-corrupt-snapshot");
    const world = server.world;
    const spot = safeSpots(S)[0]!;
    const npcs = world.query(S.LifeAgent).slice().sort((a, b) => a - b);
    for (const eid of npcs) setAgentNeeds(S, world, eid);
    world.updateTransform(npcs[0]!, { x: spot.x + 0.3, y: spot.y });
    world.updateTransform(npcs[1]!, { x: spot.x - 0.3, y: spot.y });
    world.updateTransform(npcs[2]!, { x: spot.x, y: spot.y + 0.3 });
    createFire(S, world, spot.x, spot.y);
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const validState = S.saveIslandLifeState();
    const originalSettlements = JSON.parse(
      JSON.stringify(world.getComponent(worldEid, S.LifeSettlements)),
    ) as import("../../games/survival/island-life.js").LifeSettlementsComponent;
    expect(originalSettlements.settlements.length).toBeGreaterThanOrEqual(1);
    const agentEid = npcs[0]!;
    const originalAgent = JSON.parse(
      JSON.stringify(world.getComponent(agentEid, S.LifeAgent)),
    ) as import("../../games/survival/island-life.js").LifeAgentComponent;
    const resetSettlements = () => {
      world.setComponent(
        worldEid,
        S.LifeSettlements,
        JSON.parse(JSON.stringify(originalSettlements)),
      );
    };
    const resetAgent = () => {
      world.setComponent(agentEid, S.LifeAgent, JSON.parse(JSON.stringify(originalAgent)));
    };
    resetSettlements();
    resetAgent();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();

    const cloneSettlements = () =>
      JSON.parse(JSON.stringify(originalSettlements)) as import("../../games/survival/island-life.js").LifeSettlementsComponent;
    const settlementMutations: Array<
      (component: import("../../games/survival/island-life.js").LifeSettlementsComponent) => void
    > = [
      (component) => {
        delete (component.settlements[0] as unknown as Record<string, unknown>).stableTicks;
      },
      (component) => {
        (component.settlements[0] as unknown as Record<string, unknown>).members = "3";
      },
      (component) => {
        (component.settlements[0] as unknown as Record<string, unknown>).stableTicks = -1;
      },
      (component) => {
        (component.settlements[0] as unknown as Record<string, unknown>).campfires = 1.5;
      },
      (component) => {
        (component.settlements[0] as unknown as Record<string, unknown>).x = Number.NaN;
      },
      (component) => {
        (component.settlements[0] as unknown as Record<string, unknown>).litCampfires =
          component.settlements[0]!.campfires + 1;
      },
      (component) => {
        (component.settlements[0] as unknown as Record<string, unknown>).id = "bad-id";
      },
      (component) => {
        component.settlements = [
          JSON.parse(JSON.stringify(component.settlements[0])),
          JSON.parse(JSON.stringify(component.settlements[0])),
        ];
      },
      (component) => {
        component.nextId = 1;
      },
      (component) => {
        (component as unknown as Record<string, unknown>).settlements = "nope";
      },
    ];
    for (const mutate of settlementMutations) {
      resetSettlements();
      resetAgent();
      const tampered = cloneSettlements();
      mutate(tampered);
      world.setComponent(worldEid, S.LifeSettlements, tampered);
      expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    }

    const agentMutations: Array<
      (agent: import("../../games/survival/island-life.js").LifeAgentComponent) => void
    > = [
      (agent) => {
        (agent as unknown as Record<string, unknown>).stage = "city";
      },
      (agent) => {
        delete (agent as unknown as Record<string, unknown>).stage;
      },
      (agent) => {
        (agent as unknown as Record<string, unknown>).settlementId = 123;
      },
      (agent) => {
        delete (agent as unknown as Record<string, unknown>).settlementId;
      },
      (agent) => {
        agent.settlementId = "settlement-999";
      },
      (agent) => {
        agent.settlementId = null;
        agent.stage = "camp";
      },
    ];
    for (const mutate of agentMutations) {
      resetSettlements();
      resetAgent();
      const tamperedAgent = JSON.parse(JSON.stringify(originalAgent)) as Record<string, unknown>;
      mutate(tamperedAgent as unknown as import("../../games/survival/island-life.js").LifeAgentComponent);
      world.setComponent(
        agentEid,
        S.LifeAgent,
        tamperedAgent as unknown as import("../../games/survival/island-life.js").LifeAgentComponent,
      );
      expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    }
    resetSettlements();
    resetAgent();

    const creatureEid = world
      .findByKind("rabbit")
      .find((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE)!;
    const originalCreature = JSON.parse(
      JSON.stringify(world.getComponent(creatureEid, S.LifeCreature)),
    ) as import("../../games/survival/island-life.js").LifeCreatureComponent;
    const resetCreature = () => {
      world.setComponent(
        creatureEid,
        S.LifeCreature,
        JSON.parse(JSON.stringify(originalCreature)) as import("../../games/survival/island-life.js").LifeCreatureComponent,
      );
    };
    resetCreature();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();
    const creatureMutations: Array<(creature: Record<string, unknown>) => void> = [
      (creature) => {
        delete creature.herdId;
      },
      (creature) => {
        creature.herdId = "";
      },
      (creature) => {
        creature.species = "dragon";
      },
      (creature) => {
        creature.energy = -1;
      },
      (creature) => {
        creature.energy = 120;
      },
      (creature) => {
        creature.water = "full";
      },
      (creature) => {
        creature.sex = "x";
      },
      (creature) => {
        creature.ageTicks = -1;
      },
      (creature) => {
        creature.cooldownUntilTick = 1.5;
      },
    ];
    for (const mutate of creatureMutations) {
      resetSettlements();
      resetAgent();
      resetCreature();
      const tamperedCreature = JSON.parse(JSON.stringify(originalCreature)) as Record<string, unknown>;
      mutate(tamperedCreature);
      world.setComponent(
        creatureEid,
        S.LifeCreature,
        tamperedCreature as unknown as import("../../games/survival/island-life.js").LifeCreatureComponent,
      );
      expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    }
    resetSettlements();
    resetAgent();
    resetCreature();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();
  });

  it("persists settlements and stages across snapshot restore and freezes them offline", async () => {
    const S = await loadLife();
    const store = new MemoryWorldStore();
    const makeHost = async (worldId: string, targetStore: MemoryWorldStore, onEvent?: () => void) =>
      WorldHost.create({
        server: {
          game: S.createIslandLifeGame(),
          worldId,
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
          ...(onEvent !== undefined ? { onGameEvent: onEvent } : {}),
        },
        store: targetStore,
        logger: silentLogger(),
      });
    const hostA = await makeHost("life-stage-a", store);
    const hostB = await makeHost("life-stage-b", new MemoryWorldStore());
    for (let i = 0; i < 700; i += 1) hostA.step();
    for (let i = 0; i < 700; i += 1) hostB.step();
    expect(worldSummary(hostB.server.world)).toEqual(worldSummary(hostA.server.world));
    const world1 = hostA.server.world;
    const worldEid = world1.findByKind("world")[0]!;
    const savedSettlements = JSON.parse(
      JSON.stringify(world1.getComponent(worldEid, S.LifeSettlements)),
    ) as import("../../games/survival/island-life.js").LifeSettlementsComponent;
    expect(savedSettlements.settlements.length).toBeGreaterThanOrEqual(1);
    expect(
      savedSettlements.settlements.some((settlement) => settlement.stage !== "survival"),
    ).toBe(true);
    const savedAgentFields = world1
      .query(S.LifeAgent)
      .slice()
      .sort((a, b) => a - b)
      .map((eid) => {
        const agent = world1.getComponent(eid, S.LifeAgent)!;
        return { eid, settlementId: agent.settlementId, stage: agent.stage };
      });
    const savedTick = hostA.tick;
    await hostA.saveNow();
    const snapshot = await store.load("life-stage-a");
    expect(snapshot).not.toBeNull();
    expect(snapshot!.gameState).toEqual(S.survivalGame.saveState?.(world1));
    // Restore two twins: runtime rebuild is deterministic, stages/membership preserved.
    const storeR1 = new MemoryWorldStore();
    const storeR2 = new MemoryWorldStore();
    await storeR1.save(snapshot!);
    await storeR2.save(snapshot!);
    const hostR1 = await makeHost("life-stage-a", storeR1);
    const hostR2 = await makeHost("life-stage-a", storeR2);
    expect(hostR1.tick).toBe(savedTick);
    const restoredSettlements = JSON.parse(
      JSON.stringify(
        hostR1.server.world.getComponent(
          hostR1.server.world.findByKind("world")[0]!,
          S.LifeSettlements,
        ),
      ),
    ) as typeof savedSettlements;
    // Restore preserves membership/stage/facility identity fields while
    // recomputing carried+stored foodUnits from the actual restored world.
    const stableSettlementFields = (list: typeof savedSettlements.settlements) =>
      list.map((settlement) => ({
        id: settlement.id,
        x: settlement.x,
        y: settlement.y,
        stage: settlement.stage,
        members: settlement.members,
        campfires: settlement.campfires,
        litCampfires: settlement.litCampfires,
        shelters: settlement.shelters,
        shelterCapacity: settlement.shelterCapacity,
        storehouses: settlement.storehouses,
        storageCapacity: settlement.storageCapacity,
        storageFood: settlement.storageFood,
        storageWood: settlement.storageWood,
        storageStone: settlement.storageStone,
        workshops: settlement.workshops,
        crops: settlement.crops,
        stableTicks: settlement.stableTicks,
        foundedTick: settlement.foundedTick,
        stageSinceTick: settlement.stageSinceTick,
      }));
    expect(stableSettlementFields(restoredSettlements.settlements)).toEqual(
      stableSettlementFields(savedSettlements.settlements),
    );
    const carriedFoodFor = (world: World, settlementId: string): number => {
      let total = 0;
      for (const eid of world.query(S.LifeAgent)) {
        const agent = world.getComponent(eid, S.LifeAgent);
        if (!agent || agent.settlementId !== settlementId) continue;
        const inv = world.getComponent(eid, S.Inventory);
        if (!inv) continue;
        for (const slot of inv.slots) {
          if (!slot || slot.count <= 0) continue;
          if (
            slot.itemId === "berry" ||
            slot.itemId === "raw_fish" ||
            slot.itemId === "raw_meat" ||
            slot.itemId === "cooked_fish" ||
            slot.itemId === "cooked_meat"
          ) {
            total += slot.count;
          }
        }
      }
      return total;
    };
    for (const settlement of restoredSettlements.settlements) {
      expect(settlement.foodUnits).toBe(
        carriedFoodFor(hostR1.server.world, settlement.id) + settlement.storageFood,
      );
    }
    const restoredAgentFields = (world: World) =>
      world
        .query(S.LifeAgent)
        .slice()
        .sort((a, b) => a - b)
        .map((eid) => {
          const agent = world.getComponent(eid, S.LifeAgent)!;
          return { eid, settlementId: agent.settlementId, stage: agent.stage };
        });
    expect(restoredAgentFields(hostR1.server.world)).toEqual(savedAgentFields);
    for (let i = 0; i < 150; i += 1) {
      hostR1.step();
      hostR2.step();
    }
    expect(worldSummary(hostR2.server.world)).toEqual(worldSummary(hostR1.server.world));
    // Offline advance freezes settlements/stages and emits no events.
    const storeOffline = new MemoryWorldStore();
    const offlineSnapshot = JSON.parse(JSON.stringify(snapshot));
    offlineSnapshot.savedAt = 1_000_000;
    await storeOffline.save(offlineSnapshot);
    let offlineEvents = 0;
    const hostOffline = await WorldHost.create({
      server: {
        game: S.createIslandLifeGame(),
        worldId: "life-stage-a",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
        onGameEvent: () => {
          offlineEvents += 1;
        },
      },
      store: storeOffline,
      logger: silentLogger(),
      offlineProgress: { now: () => 1_015_000, maxOfflineMs: 60_000 },
    });
    expect(offlineEvents).toBe(0);
    const offlineWorld = hostOffline.server.world;
    expect(
      JSON.parse(
        JSON.stringify(
          offlineWorld.getComponent(offlineWorld.findByKind("world")[0]!, S.LifeSettlements),
        ),
      ),
    ).toEqual(restoredSettlements);
    expect(restoredAgentFields(offlineWorld)).toEqual(savedAgentFields);
  });
});

describe("island-life village facilities, shared storage and farming", () => {
  function safeSpots(S: SurvivalModule): Array<{ x: number; y: number }> {
    const map = S.SURVIVAL_MAP;
    const out: Array<{ x: number; y: number }> = [];
    for (let ty = 4; ty < map.height - 4; ty += 2) {
      for (let tx = 4; tx < map.width - 4; tx += 2) {
        const x = tx + 0.5;
        const y = ty + 0.5;
        if (S.tileAt(map, tx, ty) === S.TILE_WATER) continue;
        if (!S.isPositionWalkable(map, x, y, S.PLAYER_RADIUS)) continue;
        if (!S.isPositionSafeFromTide(map, x, y, S.PLAYER_RADIUS)) continue;
        out.push({ x, y });
      }
    }
    return out;
  }

  function interiorSpot(S: SurvivalModule): { x: number; y: number } {
    const spots = safeSpots(S);
    const cx = S.MAP_WIDTH / 2;
    const cy = S.MAP_HEIGHT / 2;
    return spots
      .slice()
      .sort(
        (a, b) =>
          Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy),
      )[0]!;
  }

  function findSpotPair(
    S: SurvivalModule,
    targetDistance = 18,
  ): { a: { x: number; y: number }; b: { x: number; y: number } } {
    const spots = safeSpots(S);
    for (const a of spots) {
      for (const b of spots) {
        if (b.x <= a.x) continue;
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        if (Math.abs(dist - targetDistance) <= 0.05) return { a, b };
      }
    }
    throw new Error(`No safe spot pair at distance ${targetDistance}`);
  }

  function setNeeds(
    S: SurvivalModule,
    world: World,
    eid: number,
    overrides: Partial<import("../../games/survival/island-life.js").LifeAgentComponent> = {},
  ): void {
    const agent = world.getComponent(eid, S.LifeAgent)!;
    world.setComponent(eid, S.LifeAgent, {
      ...agent,
      hunger: 95,
      thirst: 95,
      energy: 95,
      warmth: 95,
      social: 95,
      health: 100,
      ...overrides,
    });
  }

  function createFire(S: SurvivalModule, world: World, x: number, y: number): number {
    return world.createEntity("campfire", {
      transform: { x, y, space: S.DEFAULT_SPACE },
      components: [
        [
          S.Campfire,
          {
            fuelTicks: S.CAMPFIRE_MAX_FUEL_TICKS,
            maxFuelTicks: S.CAMPFIRE_MAX_FUEL_TICKS,
            lit: true,
          },
        ],
      ],
    });
  }

  function createShelter(
    S: SurvivalModule,
    world: World,
    x: number,
    y: number,
    capacity: number = S.LIFE_SHELTER_CAPACITY,
    ownerId = "islander-001",
  ): number {
    return world.createEntity("shelter", {
      transform: { x, y, space: S.DEFAULT_SPACE },
      components: [[S.LifeShelter, { ownerId, capacity }]],
    });
  }

  function createWorkshop(S: SurvivalModule, world: World, x: number, y: number): number {
    return world.createEntity("workshop", {
      transform: { x, y, space: S.DEFAULT_SPACE },
      components: [],
    });
  }

  function createStorehouse(
    S: SurvivalModule,
    world: World,
    x: number,
    y: number,
    options: {
      capacity?: number;
      stock?: Partial<import("../../games/survival/island-life.js").LifeStorageStock>;
    } = {},
  ): number {
    const stock = S.createEmptyLifeStorageStock();
    for (const itemId of S.LIFE_STORAGE_ITEM_IDS) {
      const value = options.stock?.[itemId];
      if (value !== undefined) stock[itemId] = value;
    }
    const storage: import("../../games/survival/island-life.js").LifeStorageComponent = {
      capacity: options.capacity ?? S.LIFE_STORAGE_CAPACITY,
      stock,
    };
    return world.createEntity("storehouse", {
      transform: { x, y, space: S.DEFAULT_SPACE },
      components: [[S.LifeStorage, storage]],
    });
  }

  function makeSettlement(
    S: SurvivalModule,
    id: string,
    x: number,
    y: number,
    overrides: Partial<import("../../games/survival/island-life.js").LifeSettlement> = {},
  ): import("../../games/survival/island-life.js").LifeSettlement {
    return {
      id,
      x,
      y,
      stage: "camp",
      members: 4,
      campfires: 1,
      litCampfires: 1,
      shelters: 1,
      shelterCapacity: 12,
      storehouses: 0,
      storageCapacity: 0,
      storageFood: 0,
      storageWood: 0,
      storageStone: 0,
      workshops: 0,
      crops: 0,
      tools: 0,
      foodUnits: 0,
      stableTicks: 0,
      foundedTick: 0,
      stageSinceTick: 0,
      ...overrides,
    };
  }

  function setSettlements(
    S: SurvivalModule,
    world: World,
    settlements: import("../../games/survival/island-life.js").LifeSettlement[],
  ): void {
    const worldEid = world.findByKind("world")[0]!;
    world.setComponent(worldEid, S.LifeSettlements, {
      settlements,
      nextId: settlements.length + 1,
    });
  }

  function depleteNodes(S: SurvivalModule, world: World, kinds: readonly string[]): void {
    for (const eid of world.query(S.ResourceNode)) {
      const kind = world.getKind(eid);
      if (kind === undefined || !kinds.includes(kind)) continue;
      const node = world.getComponent(eid, S.ResourceNode);
      if (!node || node.remaining <= 0) continue;
      world.setComponent(eid, S.ResourceNode, { ...node, remaining: 0 });
    }
  }

  function placeNpcsNear(
    S: SurvivalModule,
    world: World,
    spot: { x: number; y: number },
  ): number[] {
    const npcs = world.query(S.LifeAgent).slice().sort((a, b) => a - b);
    for (let i = 0; i < npcs.length; i += 1) {
      world.updateTransform(npcs[i]!, {
        x: spot.x + ((i % 3) - 1) * 0.35,
        y: spot.y + (Math.floor(i / 3) - 0.5) * 0.35,
      });
      setNeeds(S, world, npcs[i]!);
    }
    return npcs;
  }

  function assignSettlement(
    S: SurvivalModule,
    world: World,
    npcEids: readonly number[],
    settlementId: string,
    stage: import("../../games/survival/island-life.js").LifeStage,
  ): void {
    for (const eid of npcEids) {
      const agent = world.getComponent(eid, S.LifeAgent)!;
      world.setComponent(eid, S.LifeAgent, { ...agent, settlementId, stage });
    }
  }

  function makeStageMetrics(
    S: SurvivalModule,
    overrides: Partial<import("../../games/survival/island-life.js").LifeSettlementMetrics> = {},
  ): import("../../games/survival/island-life.js").LifeSettlementMetrics {
    return {
      members: 10,
      campfires: 2,
      litCampfires: 2,
      shelters: 3,
      shelterCapacity: 18,
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 0,
      storageWood: 0,
      storageStone: 0,
      workshops: 1,
      crops: 2,
      tools: 5,
      foodUnits: 10,
      foodDays: 0.5,
      avgHunger: 80,
      avgThirst: 80,
      avgWarmth: 80,
      avgHealth: 90,
      criticalNeeds: 0,
      structures: 7,
      ...overrides,
    };
  }

  it("conserves shared storage counts, capacity, best-food order and fresh withdraw metadata", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
      SURVIVAL_LIFE_SEED: "6161",
    });
    expect(S.LIFE_STORAGE_CAPACITY).toBe(60);
    expect(S.LIFE_STORAGE_ITEM_IDS).toEqual([
      "berry",
      "raw_fish",
      "raw_meat",
      "cooked_fish",
      "cooked_meat",
      "wood",
      "stone",
    ]);
    expect(S.createLifeStorage(60)).toEqual({
      capacity: 60,
      stock: S.createEmptyLifeStorageStock(),
    });
    // Pure helpers are immutable, enforce capacity and reject invalid inputs.
    const base = S.createLifeStorage(3);
    expect(S.lifeStorageAddItem(base, "berry", 2)).toMatchObject({
      stock: { berry: 2 },
    });
    expect(base.stock.berry).toBe(0);
    let storage = S.lifeStorageAddItem(base, "berry", 2)!;
    storage = S.lifeStorageAddItem(storage, "wood", 1)!;
    expect(S.lifeStorageTotal(storage)).toBe(3);
    expect(S.lifeStorageFoodTotal(storage)).toBe(2);
    expect(S.lifeStorageAddItem(storage, "stone", 1)).toBeNull();
    expect(S.lifeStorageAddItem(storage, "berry", 0)).toBeNull();
    expect(S.lifeStorageAddItem(storage, "berry", 1.5)).toBeNull();
    expect(
      S.lifeStorageAddItem(storage, "iron_ore" as import("../../games/survival/island-life.js").LifeStorageItemId, 1),
    ).toBeNull();
    expect(S.lifeStorageRemoveItem(storage, "berry", 3)).toBeNull();
    expect(S.lifeStorageRemoveItem(storage, "berry", 1)).toMatchObject({
      stock: { berry: 1, wood: 1 },
    });
    expect(S.lifeStorageRemoveItem(storage, "wood", 1.5)).toBeNull();
    expect(S.lifeStorageBestFoodItem(S.createLifeStorage(60))).toBeNull();
    let foodStore = S.lifeStorageAddItem(S.createLifeStorage(60), "berry", 2)!;
    foodStore = S.lifeStorageAddItem(foodStore, "raw_fish", 1)!;
    expect(S.lifeStorageBestFoodItem(foodStore)).toBe("raw_fish");
    foodStore = S.lifeStorageAddItem(foodStore, "raw_meat", 1)!;
    expect(S.lifeStorageBestFoodItem(foodStore)).toBe("raw_meat");
    foodStore = S.lifeStorageAddItem(foodStore, "cooked_fish", 1)!;
    expect(S.lifeStorageBestFoodItem(foodStore)).toBe("cooked_fish");
    foodStore = S.lifeStorageAddItem(foodStore, "cooked_meat", 1)!;
    expect(S.lifeStorageBestFoodItem(foodStore)).toBe("cooked_meat");

    // Withdraw/deposit against real inventory helpers: fresh spoil metadata on
    // withdraw, count conservation and no partial mutation on failure.
    const server = makeServer(S, "life-storage-helpers");
    const world = server.world;
    const spot = interiorSpot(S);
    const storehouseEid = createStorehouse(S, world, spot.x, spot.y, {
      capacity: 3,
      stock: { raw_fish: 1, cooked_meat: 1, berry: 1 },
    });
    const npcEid = world.query(S.LifeAgent).slice().sort((a, b) => a - b)[0]!;
    expect(
      S.withdrawStorageItemToInventory(world, npcEid, storehouseEid, "raw_fish", 1, 100),
    ).toBe(true);
    let inv = world.getComponent(npcEid, S.Inventory)!;
    const fishSlot = inv.slots.find((slot) => slot?.itemId === "raw_fish");
    expect(fishSlot).toMatchObject({ itemId: "raw_fish", count: 1 });
    expect(fishSlot!.spoilAtTick).toBe(100 + S.ITEMS.raw_fish!.spoilTicks!);
    let stored = world.getComponent(storehouseEid, S.LifeStorage)!;
    expect(stored.stock).toMatchObject({ raw_fish: 0, cooked_meat: 1, berry: 1 });
    expect(S.lifeStorageTotal(stored)).toBe(2);
    // Insufficient stock fails without changing inventory or storage.
    expect(
      S.withdrawStorageItemToInventory(world, npcEid, storehouseEid, "cooked_meat", 2, 100),
    ).toBe(false);
    expect(S.lifeStorageTotal(world.getComponent(storehouseEid, S.LifeStorage)!)).toBe(2);
    inv = S.addItem(world.getComponent(npcEid, S.Inventory)!, "wood", 2, 100)!;
    world.setComponent(npcEid, S.Inventory, inv);
    expect(S.depositInventoryItemToStorage(world, npcEid, storehouseEid, "wood", 1)).toBe(true);
    stored = world.getComponent(storehouseEid, S.LifeStorage)!;
    expect(stored.stock.wood).toBe(1);
    expect(S.countItem(world.getComponent(npcEid, S.Inventory)!, "wood")).toBe(1);
    expect(S.lifeStorageTotal(stored)).toBe(3);
    // Storage full: deposit is rejected with inventory untouched.
    expect(S.depositInventoryItemToStorage(world, npcEid, storehouseEid, "wood", 1)).toBe(false);
    expect(S.countItem(world.getComponent(npcEid, S.Inventory)!, "wood")).toBe(1);
    // Withdrawn cooked_meat gets its own fresh spoil window and type metadata.
    expect(
      S.withdrawStorageItemToInventory(world, npcEid, storehouseEid, "cooked_meat", 1, 250),
    ).toBe(true);
    const meatSlot = world
      .getComponent(npcEid, S.Inventory)!
      .slots.find((slot) => slot?.itemId === "cooked_meat");
    expect(meatSlot).toMatchObject({ itemId: "cooked_meat", count: 1 });
    expect(meatSlot!.spoilAtTick).toBe(250 + S.ITEMS.cooked_meat!.spoilTicks!);
  });

  it("plans storage/facility/farm GOAP actions and stage-gates utility goals", async () => {
    const S = await loadLife();
    // Eat from settlement storage when no carried food is available.
    const eatStoragePlan = S.planLifeActions(
      "eat",
      S.initialLifePlannerState({
        berriesAvailable: false,
        fishAvailable: false,
        gameAvailable: false,
        storageFoodAvailable: true,
      }),
    )!;
    expect(eatStoragePlan.ids).toEqual(["eat_from_storage"]);
    expect(eatStoragePlan.cost).toBe(3);
    expect(
      S.planLifeActions(
        "eat",
        S.initialLifePlannerState({
          berriesAvailable: false,
          fishAvailable: false,
          gameAvailable: false,
          storageFoodAvailable: false,
        }),
      ),
    ).toBeNull();

    // Storehouse from zero: storage withdrawals cost 1 vs gather cost 2.
    expect(S.LIFE_GOAP_ACTION_BY_ID.withdraw_wood!.cost).toBe(1);
    expect(S.LIFE_GOAP_ACTION_BY_ID.gather_wood!.cost).toBe(2);
    const storePlan = S.planLifeActions(
      "build_storehouse",
      S.initialLifePlannerState({
        storehouseBuilt: false,
        wood: 0,
        stone: 0,
        woodAvailable: false,
        stoneAvailable: false,
        storageWoodAvailable: true,
        storageStoneAvailable: true,
      }),
    )!;
    expect(storePlan.ids.filter((id) => id === "withdraw_wood")).toHaveLength(6);
    expect(storePlan.ids.filter((id) => id === "withdraw_stone")).toHaveLength(2);
    expect(storePlan.ids[storePlan.ids.length - 1]).toBe("build_storehouse");
    expect(storePlan.cost).toBe(6 + 2 + 2);
    let state = S.initialLifePlannerState({
      storehouseBuilt: false,
      wood: 0,
      stone: 0,
      woodAvailable: false,
      stoneAvailable: false,
      storageWoodAvailable: true,
      storageStoneAvailable: true,
    });
    for (const action of storePlan.actions) state = S.applyLifeGoapAction(state, action);
    expect(state.storehouseBuilt).toBe(true);
    expect(state.wood).toBe(0);
    expect(state.stone).toBe(0);
    const gatherStorePlan = S.planLifeActions(
      "build_storehouse",
      S.initialLifePlannerState({
        storehouseBuilt: false,
        wood: 0,
        stone: 0,
        storageWoodAvailable: false,
        storageStoneAvailable: false,
      }),
    )!;
    expect(gatherStorePlan.ids.filter((id) => id === "gather_wood")).toHaveLength(6);
    expect(gatherStorePlan.ids.filter((id) => id === "gather_stone")).toHaveLength(2);
    expect(gatherStorePlan.cost).toBe(6 * 2 + 2 * 2 + 2);

    // Workshop from zero (6 wood + 3 stone), cheaper with shared storage.
    const workshopPlan = S.planLifeActions(
      "build_workshop",
      S.initialLifePlannerState({
        workshopBuilt: false,
        wood: 0,
        stone: 0,
        woodAvailable: false,
        stoneAvailable: false,
        storageWoodAvailable: true,
        storageStoneAvailable: true,
      }),
    )!;
    expect(workshopPlan.ids.filter((id) => id === "withdraw_wood")).toHaveLength(6);
    expect(workshopPlan.ids.filter((id) => id === "withdraw_stone")).toHaveLength(3);
    expect(workshopPlan.ids[workshopPlan.ids.length - 1]).toBe("build_workshop");
    expect(workshopPlan.cost).toBe(6 + 3 + 2);
    let workshopState = state;
    for (const action of workshopPlan.actions) {
      workshopState = S.applyLifeGoapAction(
        S.initialLifePlannerState({
          workshopBuilt: false,
          wood: 0,
          stone: 0,
          woodAvailable: false,
          stoneAvailable: false,
          storageWoodAvailable: true,
          storageStoneAvailable: true,
        }),
        action,
      );
    }
    // Re-apply sequentially on a fresh state to check exact consumption.
    workshopState = S.initialLifePlannerState({
      workshopBuilt: false,
      wood: 0,
      stone: 0,
      woodAvailable: false,
      stoneAvailable: false,
      storageWoodAvailable: true,
      storageStoneAvailable: true,
    });
    for (const action of workshopPlan.actions) {
      workshopState = S.applyLifeGoapAction(workshopState, action);
    }
    expect(workshopState.workshopBuilt).toBe(true);
    expect(workshopState.wood).toBe(0);
    expect(workshopState.stone).toBe(0);

    // Stockpile / farming / harvest actions.
    const stockpilePlan = S.planLifeActions(
      "stockpile",
      S.initialLifePlannerState({ canStockpile: true }),
    )!;
    expect(stockpilePlan.ids).toEqual(["deposit_surplus"]);
    expect(
      S.planLifeActions("stockpile", S.initialLifePlannerState({ canStockpile: false })),
    ).toBeNull();
    const plantPlan = S.planLifeActions(
      "farm",
      S.initialLifePlannerState({
        canFarm: true,
        cropNeeded: true,
        plantReady: true,
        cropPlanted: false,
      }),
    )!;
    expect(plantPlan.ids).toEqual(["plant_crop"]);
    expect(
      S.planLifeActions(
        "farm",
        S.initialLifePlannerState({
          canFarm: false,
          cropNeeded: true,
          plantReady: true,
        }),
      ),
    ).toBeNull();
    expect(
      S.planLifeActions(
        "farm",
        S.initialLifePlannerState({
          canFarm: true,
          cropNeeded: false,
          plantReady: true,
        }),
      ),
    ).toBeNull();
    const harvestPlan = S.planLifeActions(
      "eat",
      S.initialLifePlannerState({
        berriesAvailable: false,
        fishAvailable: false,
        gameAvailable: false,
        canFarm: true,
        cropReady: true,
      }),
    )!;
    expect(harvestPlan.ids).toEqual(["harvest_crop", "eat_berries"]);
    expect(S.LIFE_GOAP_ACTION_BY_ID.harvest_crop!.cost).toBe(1);
    expect(
      S.planLifeActions(
        "eat",
        S.initialLifePlannerState({
          berriesAvailable: false,
          fishAvailable: false,
          gameAvailable: false,
          canFarm: false,
          cropReady: true,
        }),
      ),
    ).toBeNull();

    // Facility/crop targets.
    expect(S.lifeSettlementStorehouseTarget("survival")).toBe(0);
    expect(S.lifeSettlementStorehouseTarget("camp")).toBe(1);
    expect(S.lifeSettlementStorehouseTarget("village")).toBe(1);
    expect(S.lifeSettlementWorkshopTarget("camp")).toBe(0);
    expect(S.lifeSettlementWorkshopTarget("village")).toBe(1);
    expect(S.lifeSettlementWorkshopTarget("town")).toBe(1);
    expect(S.lifeSettlementCropTarget("survival", 30)).toBe(0);
    expect(S.lifeSettlementCropTarget("camp", 30)).toBe(0);
    expect(S.lifeSettlementCropTarget("village", 6)).toBe(1);
    expect(S.lifeSettlementCropTarget("village", 9)).toBe(2);
    expect(S.lifeSettlementCropTarget("town", 50)).toBe(9);

    // Pure stage-gated utility.
    type LifeStage = import("../../games/survival/island-life.js").LifeStage;
    const baseAgent: {
      hunger: number;
      thirst: number;
      energy: number;
      warmth: number;
      social: number;
      health: number;
      stage: LifeStage;
    } = {
      hunger: 90,
      thirst: 90,
      energy: 90,
      warmth: 90,
      social: 70,
      health: 100,
      stage: "survival",
    };
    const traits = {
      sociability: 0.5,
      diligence: 0.5,
      altruism: 0.5,
      foodPreference: "any" as const,
      homestead: false,
    };
    const env = {
      phase: "day" as const,
      weather: "clear" as const,
      season: "spring" as const,
      coldRisk: false,
    };
    const base: import("../../games/survival/island-life.js").LifeUtilityContext = {
      agent: baseAgent,
      traits,
      env,
      tick: 100,
      lastTalkTick: 0,
      hasFood: false,
      hasCooked: false,
      hasHerb: false,
      shelterNear: false,
      shelterNeeded: false,
      shelterCount: 0,
      fireNeeded: false,
      leisureReady: true,
      settlementCriticalNeeds: 0,
      storehouseNeeded: true,
      workshopNeeded: true,
      farmNeeded: true,
      stockpileReady: true,
    };
    const goalsOf = (ctx: typeof base) =>
      S.computeLifeGoalScores(ctx).map((entry) => entry.goal);
    let goals = goalsOf({ ...base, agent: { ...baseAgent, stage: "survival" } });
    expect(goals).not.toContain("build_storehouse");
    expect(goals).not.toContain("build_workshop");
    expect(goals).not.toContain("farm");
    expect(goals).not.toContain("stockpile");
    goals = goalsOf({ ...base, agent: { ...baseAgent, stage: "camp" } });
    expect(goals).toContain("build_storehouse");
    expect(goals).toContain("stockpile");
    expect(goals).not.toContain("build_workshop");
    expect(goals).not.toContain("farm");
    goals = goalsOf({
      ...base,
      agent: { ...baseAgent, stage: "village" },
      storehouseNeeded: false,
    });
    expect(goals).toContain("build_workshop");
    expect(goals).toContain("farm");
    expect(goals).toContain("stockpile");
    expect(goals).not.toContain("build_storehouse");
    goals = goalsOf({
      ...base,
      agent: { ...baseAgent, stage: "town" },
      storehouseNeeded: false,
    });
    expect(goals).toContain("build_workshop");
    expect(goals).toContain("farm");
    // Unsafe needs suppress facility/farm/stockpile duties.
    goals = goalsOf({
      ...base,
      agent: { ...baseAgent, stage: "village", hunger: 30 },
      storehouseNeeded: false,
    });
    expect(goals).not.toContain("build_workshop");
    expect(goals).not.toContain("farm");
    expect(goals).not.toContain("stockpile");
  });

  it("builds a storehouse from zero at camp stage with a build event and LifeStorage", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "5151",
    });
    const events: Array<{ tick: number; payload: Record<string, unknown> }> = [];
    const server = makeServer(S, "life-storehouse-build", (event) => {
      if (event.name === "life-event") {
        events.push({ tick: event.tick, payload: event.payload as Record<string, unknown> });
      }
    });
    const world = server.world;
    const spot = interiorSpot(S);
    placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x + 1.2, spot.y);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    for (let i = 0; i < 60; i += 1) server.step();
    // Still survival: facility goal is gated off until camp.
    expect(world.findByKind("storehouse")).toHaveLength(0);
    let steps = 0;
    while (world.findByKind("storehouse").length === 0 && steps < 1600) {
      server.step();
      steps += 1;
    }
    expect(world.findByKind("storehouse")).toHaveLength(1);
    const storeEid = world.findByKind("storehouse")[0]!;
    expect(world.getComponent(storeEid, S.LifeStorage)).toEqual({
      capacity: 60,
      stock: S.createEmptyLifeStorageStock(),
    });
    for (let i = 0; i < 30; i += 1) server.step();
    expect(world.findByKind("storehouse")).toHaveLength(1);
    const worldEid = world.findByKind("world")[0]!;
    const settlement = world.getComponent(worldEid, S.LifeSettlements)!.settlements[0]!;
    expect(settlement.stage).toBe("camp");
    expect(settlement.storehouses).toBe(1);
    expect(settlement.storageCapacity).toBe(60);
    expect(settlement.storageFood).toBe(0);
    expect(settlement.storageWood).toBe(0);
    expect(settlement.storageStone).toBe(0);
    const storeTransform = world.getTransform(storeEid)!;
    expect(
      Math.hypot(storeTransform.x - settlement.x, storeTransform.y - settlement.y),
    ).toBeLessThanOrEqual(S.LIFE_SETTLEMENT_BUILD_RING_MAX + 1.2);
    const storageAfter = world.getComponent(storeEid, S.LifeStorage)!;
    expect(storageAfter.capacity).toBe(60);
    let stockTotal = 0;
    for (const itemId of S.LIFE_STORAGE_ITEM_IDS) {
      const count = storageAfter.stock[itemId];
      expect(Number.isInteger(count)).toBe(true);
      expect(count).toBeGreaterThanOrEqual(0);
      stockTotal += count;
    }
    expect(stockTotal).toBeLessThanOrEqual(60);
    const buildEvents = events.filter(
      (event) =>
        event.payload.kind === "build" && event.payload.buildingKind === "storehouse",
    );
    expect(buildEvents).toHaveLength(1);
    const sample = buildEvents[0]!.payload;
    expect(sample).toMatchObject({
      kind: "build",
      buildingKind: "storehouse",
      entityId: storeEid,
    });
    expect(typeof sample.name).toBe("string");
    expect(typeof sample.by).toBe("string");
    expect(String(sample.by)).toMatch(/^islander-\d{3}$/);
    expect(typeof sample.byName).toBe("string");
    expect(typeof sample.text).toBe("string");
    expect(String(sample.text)).toContain("仓库");
    expect(typeof sample.x).toBe("number");
    expect(typeof sample.y).toBe("number");
    expect(JSON.parse(JSON.stringify(sample))).toEqual(sample);
    const stats = S.getIslandLifeStats(world);
    expect(stats.actionTotals.build_storehouse).toBe(1);
    expect(stats.actionTotals.build_workshop).toBe(0);
    expect(stats.storage).toMatchObject({
      storehouses: 1,
      capacity: 60,
      total: stockTotal,
      wood: storageAfter.stock.wood,
      stone: storageAfter.stock.stone,
    });
    expect(stats.structures.storehouses).toBe(1);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });

  it("places planned workshop and crop builds on the village site's zoned lots", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "6060",
    });
    const plan = S.getIslandLifePlan(S.ISLAND_LIFE_CONFIG.seed, S.ISLAND_LIFE_CONFIG.mapSize);
    const site = plan.sites[0]!;
    const spot = { x: site.x, y: site.y };
    const server = makeServer(S, "life-planned-lots");
    const world = server.world;
    const npcs = placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x + 1.2, spot.y);
    createFire(S, world, spot.x, spot.y + 2.4);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y - 2.2);
    const bush = world
      .query(S.ResourceNode)
      .find((eid) => world.getKind(eid) === "berry_bush")!;
    world.updateTransform(bush, { x: spot.x + 0.8, y: spot.y - 0.8 });
    world.setComponent(bush, S.ResourceNode, { remaining: 5, respawnAtTick: 0 });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "village",
        members: 6,
        campfires: 2,
        litCampfires: 2,
        storehouses: 1,
        storageCapacity: 60,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "village");
    let steps = 0;
    while (
      (world.findByKind("workshop").length === 0 || world.findByKind("crop").length === 0) &&
      steps < 4000
    ) {
      server.step();
      steps += 1;
    }
    expect(world.findByKind("workshop")).toHaveLength(1);
    expect(world.findByKind("crop").length).toBeGreaterThanOrEqual(1);
    const workshopLot = site.lots.find((lot) => lot.kind === "workshop")!;
    const workshopTransform = world.getTransform(world.findByKind("workshop")[0]!)!;
    expect(workshopTransform.x).toBeCloseTo(workshopLot.x, 5);
    expect(workshopTransform.y).toBeCloseTo(workshopLot.y, 5);
    const cropLots = new Set(
      site.lots.filter((lot) => lot.kind === "crop").map((lot) => `${lot.x},${lot.y}`),
    );
    for (const cropEid of world.findByKind("crop")) {
      const transform = world.getTransform(cropEid)!;
      expect(cropLots.has(`${transform.x},${transform.y}`)).toBe(true);
    }
  });

  it("gates workshops/farms to village+ and builds workshop + plants crops from zero", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "6060",
    });
    const spot = interiorSpot(S);
    // Camp stage: storehouse/stockpile allowed, but no workshop or farming.
    const campEvents: Array<{ payload: Record<string, unknown> }> = [];
    const campServer = makeServer(S, "life-camp-gating", (event) => {
      if (event.name === "life-event") {
        campEvents.push({ payload: event.payload as Record<string, unknown> });
      }
    });
    const campWorld = campServer.world;
    placeNpcsNear(S, campWorld, spot);
    createFire(S, campWorld, spot.x + 1.2, spot.y);
    createShelter(S, campWorld, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, campWorld, spot.x, spot.y + 1.2);
    const bushEid = campWorld
      .query(S.ResourceNode)
      .find((eid) => campWorld.getKind(eid) === "berry_bush")!;
    campWorld.updateTransform(bushEid, { x: spot.x + 0.8, y: spot.y - 0.8 });
    campWorld.setComponent(bushEid, S.ResourceNode, { remaining: 5, respawnAtTick: 0 });
    for (let i = 0; i < 300; i += 1) campServer.step();
    expect(campWorld.findByKind("workshop")).toHaveLength(0);
    expect(campWorld.findByKind("crop")).toHaveLength(0);
    const campStats = S.getIslandLifeStats(campWorld);
    expect(campStats.actionTotals.build_workshop).toBe(0);
    expect(campStats.actionTotals.plant).toBe(0);
    expect(campServer.world.findByKind("storehouse")).toHaveLength(1);

    // Village stage: workshop build and crop planting both run from zero.
    const events: Array<{ tick: number; payload: Record<string, unknown> }> = [];
    const server = makeServer(S, "life-village-build", (event) => {
      if (event.name === "life-event") {
        events.push({ tick: event.tick, payload: event.payload as Record<string, unknown> });
      }
    });
    const world = server.world;
    const npcs = placeNpcsNear(S, world, spot);
    expect(npcs).toHaveLength(6);
    createFire(S, world, spot.x + 1.2, spot.y);
    createFire(S, world, spot.x, spot.y + 2.4);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y - 2.2);
    const villageBush = world
      .query(S.ResourceNode)
      .find((eid) => world.getKind(eid) === "berry_bush")!;
    world.updateTransform(villageBush, { x: spot.x + 0.8, y: spot.y - 0.8 });
    world.setComponent(villageBush, S.ResourceNode, { remaining: 5, respawnAtTick: 0 });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "village",
        members: 6,
        campfires: 2,
        litCampfires: 2,
        storehouses: 1,
        storageCapacity: 60,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "village");
    let steps = 0;
    while (
      (world.findByKind("workshop").length === 0 || world.findByKind("crop").length === 0) &&
      steps < 4000
    ) {
      server.step();
      steps += 1;
    }
    expect(world.findByKind("workshop")).toHaveLength(1);
    expect(world.findByKind("crop")).toHaveLength(1);
    expect(world.getComponent(world.findByKind("world")[0]!, S.LifeSettlements)!.settlements[0]!.stage).toBe("village");
    const buildWorkshop = events.filter(
      (event) =>
        event.payload.kind === "build" && event.payload.buildingKind === "workshop",
    );
    expect(buildWorkshop).toHaveLength(1);
    expect(buildWorkshop[0]!.payload).toMatchObject({
      kind: "build",
      buildingKind: "workshop",
      entityId: world.findByKind("workshop")[0]!,
    });
    expect(String(buildWorkshop[0]!.payload.text)).toContain("工坊");
    expect(JSON.parse(JSON.stringify(buildWorkshop[0]!.payload))).toEqual(
      buildWorkshop[0]!.payload,
    );
    const plantEvents = events.filter((event) => event.payload.kind === "plant");
    expect(plantEvents).toHaveLength(1);
    const plantSample = plantEvents[0]!.payload;
    expect(plantSample).toMatchObject({
      kind: "plant",
      item: "berry",
      entityId: world.findByKind("crop")[0]!,
    });
    expect(typeof plantSample.name).toBe("string");
    expect(typeof plantSample.by).toBe("string");
    expect(typeof plantSample.byName).toBe("string");
    expect(String(plantSample.text)).toContain("浆果");
    expect(JSON.parse(JSON.stringify(plantSample))).toEqual(plantSample);
    // The planted crop is a real Crop entity that grows to maturity.
    const cropEid = world.findByKind("crop")[0]!;
    const cropTransform = world.getTransform(cropEid)!;
    const settlement = world.getComponent(world.findByKind("world")[0]!, S.LifeSettlements)!.settlements[0]!;
    expect(
      Math.hypot(cropTransform.x - settlement.x, cropTransform.y - settlement.y),
    ).toBeLessThanOrEqual(S.LIFE_SETTLEMENT_CROP_RADIUS);
    let growSteps = 0;
    while (world.getComponent(cropEid, S.Crop)?.ready !== true && growSteps < 700) {
      server.step();
      growSteps += 1;
    }
    expect(world.getComponent(cropEid, S.Crop)?.ready).toBe(true);
    expect(world.getComponent(cropEid, S.Crop)?.growth).toBe(S.CROP_MATURE_GROWTH);
    // Facility/workshop metrics and telemetry update on cadence.
    for (let i = 0; i < 30; i += 1) server.step();
    const stats = S.getIslandLifeStats(world);
    expect(stats.actionTotals.build_workshop).toBe(1);
    expect(stats.actionTotals.plant).toBe(1);
    expect(stats.cropPlanted).toBe(1);
    expect(stats.cropsPlanted).toBe(1);
    expect(stats.cropsReady).toBe(1);
    expect(stats.storage.storehouses).toBe(1);
    expect(stats.actionFailures.build_workshop ?? 0).toBeLessThanOrEqual(1);
    const updated = world.getComponent(world.findByKind("world")[0]!, S.LifeSettlements)!.settlements[0]!;
    expect(updated.workshops).toBe(1);
    expect(updated.crops).toBe(1);
    expect(updated.storehouses).toBe(1);
  });

  it("eats the best stored food when carrying nothing, conserving stock and nutrition", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "7171",
    });
    const server = makeServer(S, "life-eat-storage");
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x + 1.2, spot.y);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y + 1.2, {
      stock: { cooked_meat: 1, cooked_fish: 1, raw_meat: 1, berry: 2 },
    });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: 4,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 5,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    // No carried food; only stored food is reachable.
    for (const eid of npcs) {
      const inv = S.createEmptyInventory();
      world.setComponent(eid, S.Inventory, inv);
    }
    depleteNodes(S, world, ["berry_bush"]);
    const targetEid = npcs[0]!;
    const otherIds = npcs.slice(1);
    for (const eid of otherIds) setNeeds(S, world, eid);
    setNeeds(S, world, targetEid, { hunger: 75, health: 80, social: 95 });
    let steps = 0;
    while (S.getIslandLifeStats(world).actionTotals.eat_from_storage === 0 && steps < 400) {
      server.step();
      steps += 1;
    }
    const stats = S.getIslandLifeStats(world);
    expect(stats.actionTotals.eat_from_storage).toBe(1);
    expect(stats.storage.food).toBe(4);
    expect(stats.storage.deposits).toBe(0);
    const storeEid = world.findByKind("storehouse")[0]!;
    const storage = world.getComponent(storeEid, S.LifeStorage)!;
    expect(storage.stock).toEqual({
      berry: 2,
      raw_fish: 0,
      raw_meat: 1,
      cooked_fish: 1,
      cooked_meat: 0,
      wood: 0,
      stone: 0,
    });
    const target = world.getComponent(targetEid, S.LifeAgent)!;
    expect(target.hunger).toBeGreaterThan(95);
    expect(target.health).toBeGreaterThan(80);
    const targetInv = world.getComponent(targetEid, S.Inventory)!;
    expect(
      S.countItem(targetInv, "cooked_meat") +
        S.countItem(targetInv, "cooked_fish") +
        S.countItem(targetInv, "raw_meat") +
        S.countItem(targetInv, "berry"),
    ).toBe(0);
    // Total conserved: 5 stored initially -> 4 stored + 1 eaten.
    expect(S.lifeStorageFoodTotal(storage)).toBe(4);
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const settlement = world.getComponent(worldEid, S.LifeSettlements)!.settlements[0]!;
    expect(settlement.storageFood).toBe(S.lifeStorageFoodTotal(storage));
    expect(settlement.storageCapacity).toBe(60);
    expect(settlement.storehouses).toBe(1);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });

  it("withdraws shared wood/stone for a campfire build and conserves materials", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "8181",
    });
    const server = makeServer(S, "life-withdraw-build");
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, world, spot.x + 1.2, spot.y, { stock: { wood: 3, stone: 2 } });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: 4,
        campfires: 0,
        litCampfires: 0,
        storehouses: 1,
        storageCapacity: 60,
        storageWood: 3,
        storageStone: 2,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    depleteNodes(S, world, ["tree", "driftwood", "stone"]);
    // Keep the other three islanders busy socializing so one builder performs
    // the full withdraw -> build chain deterministically.
    const builderEid = npcs[0]!;
    setNeeds(S, world, builderEid, { social: 95 });
    for (const eid of npcs.slice(1)) {
      setNeeds(S, world, eid, { social: 0 });
    }
    let steps = 0;
    while (world.findByKind("campfire").length === 0 && steps < 400) {
      server.step();
      steps += 1;
    }
    expect(world.findByKind("campfire")).toHaveLength(1);
    const stats = S.getIslandLifeStats(world);
    expect(stats.actionTotals.withdraw).toBe(5);
    expect(stats.storage.withdrawals).toBe(5);
    expect(stats.storage.withdrawnUnits).toBe(5);
    expect(stats.storage.wood).toBe(0);
    expect(stats.storage.stone).toBe(0);
    const storage = world.getComponent(
      world.findByKind("storehouse")[0]!,
      S.LifeStorage,
    )!;
    expect(storage.stock.wood).toBe(0);
    expect(storage.stock.stone).toBe(0);
    // All withdrawn materials were consumed by the build (no duplication).
    for (const eid of npcs) {
      if (!world.hasEntity(eid)) continue;
      const inv = world.getComponent(eid, S.Inventory)!;
      expect(S.countItem(inv, "wood")).toBe(0);
      expect(S.countItem(inv, "stone")).toBe(0);
    }
    // 5 stored units -> 3 wood + 2 stone campfire; exact conservation.
    expect(world.findByKind("campfire")).toHaveLength(1);
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const settlement = world.getComponent(worldEid, S.LifeSettlements)!.settlements[0]!;
    expect(settlement.storageWood).toBe(0);
    expect(settlement.storageStone).toBe(0);
    expect(settlement.campfires).toBe(1);
  });

  it("stockpiles carried surplus above personal reserves up to storage capacity", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "2",
      SURVIVAL_LIFE_SEED: "9191",
    });
    const server = makeServer(S, "life-stockpile-unit");
    const world = server.world;
    const spot = interiorSpot(S);
    const npcEid = world.query(S.LifeAgent).slice().sort((a, b) => a - b)[0]!;
    const storeEid = createStorehouse(S, world, spot.x, spot.y);
    let inv = S.createEmptyInventory();
    inv = S.addItem(inv, "raw_meat", 2, 0)!;
    inv = S.addItem(inv, "cooked_meat", 2, 0)!;
    inv = S.addItem(inv, "wood", 4, 0)!;
    inv = S.addItem(inv, "stone", 4, 0)!;
    world.setComponent(npcEid, S.Inventory, inv);
    expect(S.depositCarriedSurplus(world, npcEid, storeEid)).toBe(7);
    let stored = world.getComponent(storeEid, S.LifeStorage)!;
    let carried = world.getComponent(npcEid, S.Inventory)!;
    expect(stored.stock).toMatchObject({
      berry: 0,
      raw_meat: 2,
      cooked_meat: 1,
      wood: 2,
      stone: 2,
    });
    expect(S.lifeStorageTotal(stored)).toBe(7);
    expect(S.countItem(carried, "raw_meat")).toBe(0);
    expect(S.countItem(carried, "cooked_meat")).toBe(1);
    expect(S.countItem(carried, "wood")).toBe(2);
    expect(S.countItem(carried, "stone")).toBe(2);
    // Conservation: 12 carried -> 7 stored + 5 carried; no spoil in storage.
    expect(S.lifeStorageTotal(stored) + S.lifeStorageFoodTotal(stored) * 0).toBe(7);
    const invTotal = (inventory: typeof carried): number =>
      S.countItem(inventory, "raw_meat") +
      S.countItem(inventory, "cooked_meat") +
      S.countItem(inventory, "wood") +
      S.countItem(inventory, "stone");
    expect(invTotal(carried) + S.lifeStorageTotal(stored)).toBe(12);
    expect(S.depositCarriedSurplus(world, npcEid, storeEid)).toBe(0);

    // Capacity boundary: only available room is filled, rest stays carried.
    const fullStoreEid = createStorehouse(S, world, spot.x + 1.2, spot.y, {
      capacity: 4,
      stock: { stone: 3 },
    });
    let inv2 = S.createEmptyInventory();
    inv2 = S.addItem(inv2, "berry", 4, 0)!;
    inv2 = S.addItem(inv2, "wood", 4, 0)!;
    inv2 = S.addItem(inv2, "stone", 4, 0)!;
    world.setComponent(npcEid, S.Inventory, inv2);
    expect(S.depositCarriedSurplus(world, npcEid, fullStoreEid)).toBe(1);
    const fullStored = world.getComponent(fullStoreEid, S.LifeStorage)!;
    const remaining = world.getComponent(npcEid, S.Inventory)!;
    expect(fullStored.stock).toMatchObject({ berry: 1, wood: 0, stone: 3 });
    expect(S.lifeStorageTotal(fullStored)).toBe(4);
    expect(S.countItem(remaining, "berry")).toBe(3);
    expect(S.countItem(remaining, "wood")).toBe(4);
    expect(S.countItem(remaining, "stone")).toBe(4);
    expect(
      S.lifeStorageTotal(fullStored) +
        S.countItem(remaining, "berry") +
        S.countItem(remaining, "wood") +
        S.countItem(remaining, "stone"),
    ).toBe(3 + 12);

    // Integration: NPC chooses stockpile at camp stage with a storehouse.
    const server2 = makeServer(S, "life-stockpile-npc");
    const world2 = server2.world;
    const npcs2 = placeNpcsNear(S, world2, spot);
    createFire(S, world2, spot.x + 1.2, spot.y);
    createShelter(S, world2, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, world2, spot.x, spot.y + 1.2);
    setSettlements(S, world2, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: npcs2.length,
        storehouses: 1,
        storageCapacity: 60,
      }),
    ]);
    assignSettlement(S, world2, npcs2, "settlement-1", "camp");
    const carrierEid = npcs2[0]!;
    let carrierInv = S.createEmptyInventory();
    carrierInv = S.addItem(carrierInv, "berry", 3, 0)!;
    carrierInv = S.addItem(carrierInv, "wood", 3, 0)!;
    carrierInv = S.addItem(carrierInv, "stone", 3, 0)!;
    world2.setComponent(carrierEid, S.Inventory, carrierInv);
    let steps = 0;
    while (S.getIslandLifeStats(world2).actionTotals.deposit === 0 && steps < 200) {
      server2.step();
      steps += 1;
    }
    const stats = S.getIslandLifeStats(world2);
    expect(stats.actionTotals.deposit).toBe(1);
    expect(stats.storage.deposits).toBe(1);
    expect(stats.storage.depositedUnits).toBe(4);
    expect(stats.storage.total).toBe(4);
    expect(stats.storage.food).toBe(2);
    expect(stats.storage.wood).toBe(1);
    expect(stats.storage.stone).toBe(1);
    const finalInv = world2.getComponent(carrierEid, S.Inventory)!;
    expect(S.countItem(finalInv, "berry")).toBe(1);
    expect(S.countItem(finalInv, "wood")).toBe(2);
    expect(S.countItem(finalInv, "stone")).toBe(2);
    // No deposit event spam: deposits are telemetry-only.
    expect(stats.actionTotals.deposit).toBe(1);
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });

  it("harvests a mature village crop for +2 berries, resets it and lets the NPC eat", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "7272",
    });
    const events: Array<{ tick: number; payload: Record<string, unknown> }> = [];
    const server = makeServer(S, "life-harvest", (event) => {
      if (event.name === "life-event") {
        events.push({ tick: event.tick, payload: event.payload as Record<string, unknown> });
      }
    });
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x + 1.2, spot.y);
    createFire(S, world, spot.x, spot.y + 2.4);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y - 2.2);
    createWorkshop(S, world, spot.x - 2.2, spot.y + 0.5);
    const cropEid = world.createEntity("crop", {
      transform: { x: spot.x + 0.8, y: spot.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: S.CROP_MATURE_GROWTH, ready: true }]],
    });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "village",
        members: 6,
        campfires: 2,
        litCampfires: 2,
        storehouses: 1,
        storageCapacity: 60,
        workshops: 1,
        crops: 1,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "village");
    depleteNodes(S, world, ["berry_bush"]);
    for (const eid of npcs) world.setComponent(eid, S.Inventory, S.createEmptyInventory());
    const targetEid = npcs[0]!;
    setNeeds(S, world, targetEid, { hunger: 75, social: 95 });
    for (const eid of npcs.slice(1)) setNeeds(S, world, eid);
    let steps = 0;
    while (S.getIslandLifeStats(world).cropHarvested === 0 && steps < 300) {
      server.step();
      steps += 1;
    }
    const stats = S.getIslandLifeStats(world);
    expect(stats.cropHarvested).toBe(1);
    expect(stats.actionTotals.harvest).toBe(1);
    expect(stats.cropsPlanted).toBe(1);
    expect(stats.cropsReady).toBe(0);
    const crop = world.getComponent(cropEid, S.Crop)!;
    expect(crop).toEqual({ growth: 0, ready: false });
    const targetInvAfterHarvest = world.getComponent(targetEid, S.Inventory)!;
    expect(S.countItem(targetInvAfterHarvest, "berry")).toBe(S.CROP_BERRY_YIELD);
    const harvestEvents = events.filter((event) => event.payload.kind === "harvest");
    expect(harvestEvents).toHaveLength(1);
    const harvestSample = harvestEvents[0]!.payload;
    expect(harvestSample).toMatchObject({
      kind: "harvest",
      entityId: cropEid,
      item: "berry",
      count: S.CROP_BERRY_YIELD,
    });
    expect(typeof harvestSample.name).toBe("string");
    expect(typeof harvestSample.by).toBe("string");
    expect(typeof harvestSample.byName).toBe("string");
    expect(String(harvestSample.text)).toContain("浆果");
    expect(JSON.parse(JSON.stringify(harvestSample))).toEqual(harvestSample);
    const hungerBefore = world.getComponent(targetEid, S.LifeAgent)!.hunger;
    let eatSteps = 0;
    while (S.getIslandLifeStats(world).actionTotals.eats === 0 && eatSteps < 100) {
      server.step();
      eatSteps += 1;
    }
    expect(S.getIslandLifeStats(world).actionTotals.eats).toBeGreaterThanOrEqual(1);
    expect(world.getComponent(targetEid, S.LifeAgent)!.hunger).toBeGreaterThan(hungerBefore);
    // Crop entity remains as a replantable plot (cycle continues).
    expect(world.hasEntity(cropEid)).toBe(true);
    const finalCrop = world.getComponent(cropEid, S.Crop)!;
    expect(finalCrop.ready).toBe(false);
    expect(finalCrop.growth).toBeLessThan(S.CROP_MATURE_GROWTH);
  });

  it("requires storehouses/workshops for village/town thresholds and regresses on facility loss", async () => {
    const S = await loadLife();
    const villageMetrics = makeStageMetrics(S, {
      members: 8,
      campfires: 1,
      litCampfires: 1,
      shelters: 1,
      shelterCapacity: 6,
      storehouses: 1,
      storageCapacity: 60,
      workshops: 0,
      crops: 1,
      tools: 2,
      foodUnits: 2,
      foodDays: 0.13,
      structures: 3,
    });
    const townMetrics = makeStageMetrics(S, {
      members: 15,
      campfires: 2,
      litCampfires: 2,
      shelters: 3,
      shelterCapacity: 18,
      storehouses: 1,
      storageCapacity: 60,
      workshops: 1,
      crops: 3,
      tools: 4,
      foodUnits: 6,
      foodDays: 0.2,
      structures: 7,
    });
    expect(S.LIFE_STAGE_THRESHOLDS.camp.minStorehouses).toBe(0);
    expect(S.LIFE_STAGE_THRESHOLDS.camp.minWorkshops).toBe(0);
    expect(S.LIFE_STAGE_THRESHOLDS.village.minStorehouses).toBe(1);
    expect(S.LIFE_STAGE_THRESHOLDS.village.minWorkshops).toBe(0);
    expect(S.LIFE_STAGE_THRESHOLDS.town.minStorehouses).toBe(1);
    expect(S.LIFE_STAGE_THRESHOLDS.town.minWorkshops).toBe(1);
    expect(S.meetsLifeStageThresholds("village", villageMetrics)).toBe(true);
    expect(S.meetsLifeStageThresholds("village", { ...villageMetrics, storehouses: 0 })).toBe(
      false,
    );
    expect(S.meetsLifeStageThresholds("town", townMetrics)).toBe(true);
    expect(S.meetsLifeStageThresholds("town", { ...townMetrics, storehouses: 0 })).toBe(
      false,
    );
    expect(S.meetsLifeStageThresholds("town", { ...townMetrics, workshops: 0 })).toBe(false);
    expect(S.lifeStageRegressionCondition("village", villageMetrics)).toBe(false);
    expect(
      S.lifeStageRegressionCondition("village", { ...villageMetrics, storehouses: 0 }),
    ).toBe(true);
    expect(S.lifeStageRegressionCondition("town", townMetrics)).toBe(false);
    expect(S.lifeStageRegressionCondition("town", { ...townMetrics, storehouses: 0 })).toBe(
      true,
    );
    expect(S.lifeStageRegressionCondition("town", { ...townMetrics, workshops: 0 })).toBe(true);
    // Facility loss uses the full hysteresis window: village -> camp at 240 ticks.
    let regressTicks = 0;
    const losingStorehouse = { ...villageMetrics, storehouses: 0, storageCapacity: 0 };
    let result = S.evaluateLifeSettlementStage({
      currentStage: "village",
      metrics: losingStorehouse,
      stableTicks: 0,
      regressTicks: 0,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(result).toMatchObject({ stage: "village", regressed: false });
    for (let i = 0; i < 7; i += 1) {
      regressTicks = result.regressTicks;
      expect(regressTicks).toBeLessThan(S.LIFE_STAGE_REGRESS_TICKS.village);
      result = S.evaluateLifeSettlementStage({
        currentStage: "village",
        metrics: losingStorehouse,
        stableTicks: 0,
        regressTicks,
        stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
      });
    }
    expect(result).toMatchObject({ stage: "camp", regressed: true, regressTicks: 0 });
    // Recovering the storehouse clears regression pressure without flicker.
    const losingWorkshop = { ...townMetrics, workshops: 0 };
    let townRegress = 0;
    for (let i = 0; i < 9; i += 1) {
      const step = S.evaluateLifeSettlementStage({
        currentStage: "town",
        metrics: losingWorkshop,
        stableTicks: 0,
        regressTicks: townRegress,
        stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
      });
      expect(step.stage).toBe("town");
      townRegress = step.regressTicks;
    }
    expect(townRegress).toBe(270);
    const recovered = S.evaluateLifeSettlementStage({
      currentStage: "town",
      metrics: townMetrics,
      stableTicks: 0,
      regressTicks: townRegress,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(recovered).toMatchObject({ stage: "town", regressed: false, regressTicks: 0 });
    const townRegressed = S.evaluateLifeSettlementStage({
      currentStage: "town",
      metrics: losingWorkshop,
      stableTicks: 0,
      regressTicks: townRegress,
      stepTicks: S.LIFE_SETTLEMENT_STEP_TICKS,
    });
    expect(townRegressed).toMatchObject({
      stage: "village",
      regressed: true,
      regressTicks: 0,
    });
    // Saved-metrics roundtrip mirrors the new fields.
    const saved = makeSettlement(S, "settlement-9", 10, 20, {
      stage: "town",
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 4,
      storageWood: 3,
      storageStone: 2,
      workshops: 1,
      crops: 2,
      campfires: 2,
      litCampfires: 2,
      shelters: 3,
      shelterCapacity: 18,
      members: 15,
      tools: 4,
      foodUnits: 7,
    });
    const fromSaved = S.lifeSettlementMetricsFromSaved(saved);
    expect(fromSaved).toMatchObject({
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 4,
      storageWood: 3,
      storageStone: 2,
      workshops: 1,
      crops: 2,
      structures: 7,
    });
  });

  it("clusters storehouses/workshops as structures and counts storage food and nearby crops", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "7373",
    });
    const server = makeServer(S, "life-cluster-facilities");
    const world = server.world;
    const spot = interiorSpot(S);
    placeNpcsNear(S, world, spot);
    createStorehouse(S, world, spot.x, spot.y, {
      stock: { berry: 2, wood: 3, stone: 1 },
    });
    createWorkshop(S, world, spot.x + 1.5, spot.y);
    const insideCrop = world.createEntity("crop", {
      transform: { x: spot.x + 3, y: spot.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: S.CROP_MATURE_GROWTH, ready: true }]],
    });
    const outsideCrop = world.createEntity("crop", {
      transform: { x: spot.x + S.LIFE_SETTLEMENT_CROP_RADIUS + 4, y: spot.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: 100, ready: false }]],
    });
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const component = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(component.settlements).toHaveLength(1);
    const settlement = component.settlements[0]!;
    expect(settlement.stage).toBe("survival");
    expect(settlement.members).toBe(4);
    // Storehouse + workshop anchor the cluster even without fires/shelters.
    expect(settlement.storehouses).toBe(1);
    expect(settlement.storageCapacity).toBe(60);
    expect(settlement.storageFood).toBe(2);
    expect(settlement.storageWood).toBe(3);
    expect(settlement.storageStone).toBe(1);
    expect(settlement.workshops).toBe(1);
    expect(settlement.crops).toBe(1);
    expect(settlement.campfires).toBe(0);
    expect(settlement.shelters).toBe(0);
    expect(settlement.foodUnits).toBe(2);
    expect(S.lifeSettlementMetricsFromSaved(settlement).foodDays).toBe(0.25);
    expect(
      world.getComponent(worldEid, S.LifeSettlements)!.settlements[0]!.stage,
    ).toBe("survival");
    expect(world.hasEntity(insideCrop)).toBe(true);
    expect(world.hasEntity(outsideCrop)).toBe(true);
    const stats = S.getIslandLifeStats(world);
    expect(stats.storage).toMatchObject({
      storehouses: 1,
      capacity: 60,
      total: 6,
      food: 2,
      wood: 3,
      stone: 1,
    });
    expect(stats.cropsPlanted).toBe(2);
    expect(stats.cropsReady).toBe(1);
    expect(stats.cropPlanted).toBe(0);
    expect(stats.cropHarvested).toBe(0);
    expect(stats.structures).toMatchObject({ storehouses: 1, workshops: 1 });
    expect(stats.settlements.list[0]).toMatchObject({
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 2,
      storageWood: 3,
      storageStone: 1,
      workshops: 1,
      crops: 1,
      foodUnits: 2,
    });
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });

  it("rejects corrupt LifeStorage and settlement facility state and freezes storage offline", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "8484",
    });
    const server = makeServer(S, "life-storage-corrupt");
    const world = server.world;
    const spot = interiorSpot(S);
    placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x + 1.2, spot.y);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    const storeEid = createStorehouse(S, world, spot.x, spot.y + 1.2, {
      stock: { berry: 2, wood: 3 },
    });
    createWorkshop(S, world, spot.x, spot.y - 1.8);
    const cropEid = world.createEntity("crop", {
      transform: { x: spot.x + 2.5, y: spot.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: 10, ready: false }]],
    });
    for (let i = 0; i < 120; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const validState = S.saveIslandLifeState();
    const originalSettlements = JSON.parse(
      JSON.stringify(world.getComponent(worldEid, S.LifeSettlements)),
    ) as import("../../games/survival/island-life.js").LifeSettlementsComponent;
    const originalStorage = JSON.parse(
      JSON.stringify(world.getComponent(storeEid, S.LifeStorage)),
    ) as import("../../games/survival/island-life.js").LifeStorageComponent;
    expect(originalSettlements.settlements.length).toBeGreaterThanOrEqual(1);
    expect(originalSettlements.settlements[0]!.storehouses).toBe(1);
    expect(originalSettlements.settlements[0]!.workshops).toBe(1);
    expect(originalSettlements.settlements[0]!.crops).toBe(1);
    expect(originalStorage.stock).toMatchObject({ berry: 2, wood: 3 });
    const reset = () => {
      world.setComponent(
        worldEid,
        S.LifeSettlements,
        JSON.parse(JSON.stringify(originalSettlements)),
      );
      world.setComponent(storeEid, S.LifeStorage, JSON.parse(JSON.stringify(originalStorage)));
    };
    reset();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();

    const cloneSettlements = () =>
      JSON.parse(JSON.stringify(originalSettlements)) as import("../../games/survival/island-life.js").LifeSettlementsComponent;
    const settlementMutations: Array<
      (component: import("../../games/survival/island-life.js").LifeSettlementsComponent, entry: Record<string, unknown>) => void
    > = [
      (_component, entry) => {
        delete entry.storehouses;
      },
      (_component, entry) => {
        entry.storehouses = "1";
      },
      (_component, entry) => {
        entry.storageCapacity = -1;
      },
      (_component, entry) => {
        entry.storageFood = 1.5;
      },
      (_component, entry) => {
        entry.storageFood = 61;
      },
      (_component, entry) => {
        entry.storehouses = 0;
        entry.storageCapacity = 60;
        entry.storageFood = 0;
        entry.storageWood = 0;
        entry.storageStone = 0;
      },
      (_component, entry) => {
        entry.storehouses = 1;
        entry.storageCapacity = 0;
        entry.storageFood = 0;
        entry.storageWood = 0;
        entry.storageStone = 0;
      },
      (_component, entry) => {
        entry.workshops = -1;
      },
      (_component, entry) => {
        entry.crops = "2";
      },
    ];
    for (const mutate of settlementMutations) {
      reset();
      const tampered = cloneSettlements();
      mutate(tampered, tampered.settlements[0] as unknown as Record<string, unknown>);
      world.setComponent(worldEid, S.LifeSettlements, tampered);
      expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    }

    const storageMutations: Array<
      (component: Record<string, unknown>, stock: Record<string, unknown>) => void
    > = [
      (component) => {
        delete component.capacity;
      },
      (component) => {
        component.capacity = 0;
      },
      (component) => {
        component.capacity = -1;
      },
      (component) => {
        component.capacity = 1.5;
      },
      (component) => {
        component.capacity = 2;
      }, // total stock 5 > capacity 2
      (component, stock) => {
        stock.berry = -1;
      },
      (component, stock) => {
        stock.berry = 1.5;
      },
      (component, stock) => {
        stock.berry = "2";
      },
      (component, stock) => {
        delete stock.berry;
      },
      (component, stock) => {
        stock.iron_ore = 1;
      },
      (component) => {
        component.stock = [];
      },
    ];
    for (const mutate of storageMutations) {
      reset();
      const tampered = JSON.parse(JSON.stringify(originalStorage)) as Record<string, unknown>;
      const stock = tampered.stock as Record<string, unknown>;
      mutate(tampered, stock);
      world.setComponent(
        storeEid,
        S.LifeStorage,
        tampered as unknown as import("../../games/survival/island-life.js").LifeStorageComponent,
      );
      expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    }
    reset();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();

    // Snapshot persistence and offline freeze of storage/facility state.
    const store = new MemoryWorldStore();
    const makeHost = async (worldId: string, targetStore: MemoryWorldStore, offline = false) =>
      WorldHost.create({
        server: {
          game: S.createIslandLifeGame(),
          worldId,
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
        },
        store: targetStore,
        logger: silentLogger(),
        ...(offline
          ? { offlineProgress: { now: () => 1_015_000, maxOfflineMs: 60_000 } }
          : {}),
      });
    const host = await makeHost("life-storage-persist", store);
    const hostWorld = host.server.world;
    const hostSpot = safeSpots(S)[0]!;
    placeNpcsNear(S, hostWorld, hostSpot);
    createFire(S, hostWorld, hostSpot.x + 1.2, hostSpot.y);
    createShelter(S, hostWorld, hostSpot.x - 1.2, hostSpot.y, 12);
    const hostStoreEid = createStorehouse(S, hostWorld, hostSpot.x, hostSpot.y + 1.2, {
      stock: { berry: 2, wood: 3, stone: 1 },
    });
    createWorkshop(S, hostWorld, hostSpot.x, hostSpot.y - 1.8);
    hostWorld.createEntity("crop", {
      transform: { x: hostSpot.x + 2.5, y: hostSpot.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: 20, ready: false }]],
    });
    for (let i = 0; i < 120; i += 1) host.step();
    await host.saveNow();
    const snapshot = await store.load("life-storage-persist");
    expect(snapshot).not.toBeNull();
    const savedStorage = hostWorld.getComponent(hostStoreEid, S.LifeStorage);
    const savedSettlements = JSON.parse(
      JSON.stringify(
        hostWorld.getComponent(hostWorld.findByKind("world")[0]!, S.LifeSettlements),
      ),
    );
    const savedTick = host.tick;
    const storeR = new MemoryWorldStore();
    await storeR.save(snapshot!);
    const hostR = await makeHost("life-storage-persist", storeR);
    expect(hostR.tick).toBe(savedTick);
    const restoredStoreEid = hostR.server.world.findByKind("storehouse")[0]!;
    expect(hostR.server.world.getComponent(restoredStoreEid, S.LifeStorage)).toEqual(
      savedStorage,
    );
    expect(
      JSON.parse(
        JSON.stringify(
          hostR.server.world.getComponent(
            hostR.server.world.findByKind("world")[0]!,
            S.LifeSettlements,
          ),
        ),
      ),
    ).toEqual(savedSettlements);
    const storeOffline = new MemoryWorldStore();
    const offlineSnapshot = JSON.parse(JSON.stringify(snapshot));
    offlineSnapshot.savedAt = 1_000_000;
    await storeOffline.save(offlineSnapshot);
    const hostOffline = await makeHost("life-storage-persist", storeOffline, true);
    expect(hostOffline.tick).toBe(savedTick + 300);
    const offlineWorld = hostOffline.server.world;
    expect(
      offlineWorld.getComponent(offlineWorld.findByKind("storehouse")[0]!, S.LifeStorage),
    ).toEqual(savedStorage);
    expect(
      JSON.parse(
        JSON.stringify(
          offlineWorld.getComponent(offlineWorld.findByKind("world")[0]!, S.LifeSettlements),
        ),
      ),
    ).toEqual(savedSettlements);
    // Base survival crops grow offline while stored stock stays frozen.
    const offlineCrop = offlineWorld
      .findByKind("crop")
      .map((eid) => offlineWorld.getComponent(eid, S.Crop))
      .find((crop) => crop !== undefined);
    expect(offlineCrop?.growth ?? 0).toBeGreaterThan(0);
    expect(offlineWorld.findByKind("workshop")).toHaveLength(1);
    expect(cropEid).toBeGreaterThan(0);
  });

  it("restores a facility-only settlement without rekeying or dissolving", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "9393",
    });
    const store = new MemoryWorldStore();
    const makeHost = (targetStore: MemoryWorldStore) =>
      WorldHost.create({
        server: {
          game: S.createIslandLifeGame(),
          worldId: "life-facility-only",
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
        },
        store: targetStore,
        logger: silentLogger(),
      });
    const host = await makeHost(store);
    const world = host.server.world;
    const spot = interiorSpot(S);
    placeNpcsNear(S, world, spot);
    createStorehouse(S, world, spot.x + 0.4, spot.y, { stock: { berry: 1 } });
    createWorkshop(S, world, spot.x - 0.4, spot.y);
    for (let i = 0; i < 60; i += 1) host.step();
    const worldEid = world.findByKind("world")[0]!;
    const before = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(before.settlements).toHaveLength(1);
    expect(before.settlements[0]).toMatchObject({
      id: "settlement-1",
      campfires: 0,
      litCampfires: 0,
      shelters: 0,
      storehouses: 1,
      workshops: 1,
      crops: 0,
    });
    await host.saveNow();
    const snapshot = await store.load("life-facility-only");
    expect(snapshot).not.toBeNull();
    const storeR = new MemoryWorldStore();
    await storeR.save(snapshot!);
    const hostR = await makeHost(storeR);
    const worldR = hostR.server.world;
    const restoredWorldEid = worldR.findByKind("world")[0]!;
    // Pre-cadence restore reconciles facility ownership/metrics in place.
    expect(
      worldR.getComponent(restoredWorldEid, S.LifeSettlements)!.settlements[0],
    ).toMatchObject({
      id: "settlement-1",
      storehouses: 1,
      workshops: 1,
      storageFood: 1,
    });
    for (let i = 0; i < 30; i += 1) hostR.step();
    const after = worldR.getComponent(restoredWorldEid, S.LifeSettlements)!;
    expect(after.settlements).toHaveLength(1);
    expect(after.settlements[0]).toMatchObject({
      id: "settlement-1",
      campfires: 0,
      litCampfires: 0,
      shelters: 0,
      storehouses: 1,
      workshops: 1,
      storageCapacity: 60,
      storageFood: 1,
    });
    const stats = S.getIslandLifeStats(worldR);
    expect(stats.settlements.list).toHaveLength(1);
    expect(stats.settlements.list[0]).toMatchObject({
      id: "settlement-1",
      storehouses: 1,
      workshops: 1,
    });
  });

  it("restores a pending merge snapshot and emits the normal merged event on the next cadence", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "5151",
    });
    const events: Array<Record<string, unknown>> = [];
    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: {
        game: S.createIslandLifeGame(),
        worldId: "life-pending-merge",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world = host.server.world;
    const { a, b } = findSpotPair(S, 18);
    const npcs = world.query(S.LifeAgent).slice().sort((x, y) => x - y);
    expect(npcs).toHaveLength(4);
    for (const eid of npcs) setNeeds(S, world, eid);
    world.updateTransform(npcs[0]!, { x: a.x + 0.3, y: a.y });
    world.updateTransform(npcs[1]!, { x: a.x - 0.3, y: a.y });
    world.updateTransform(npcs[2]!, { x: b.x + 0.3, y: b.y });
    world.updateTransform(npcs[3]!, { x: b.x - 0.3, y: b.y });
    createFire(S, world, a.x, a.y);
    createFire(S, world, b.x, b.y);
    for (let i = 0; i < 30; i += 1) host.step();
    const worldEid = world.findByKind("world")[0]!;
    const before = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(before.settlements.map((entry) => entry.id)).toEqual([
      "settlement-1",
      "settlement-2",
    ]);
    expect(before.settlements.map((entry) => entry.campfires)).toEqual([1, 1]);
    // Bridge fire merges the physical cluster, but save before the next cadence.
    createFire(S, world, (a.x + b.x) / 2, (a.y + b.y) / 2);
    await host.saveNow();
    const snapshot = await store.load("life-pending-merge");
    expect(snapshot).not.toBeNull();
    const storeR = new MemoryWorldStore();
    await storeR.save(snapshot!);
    const hostR = await WorldHost.create({
      server: {
        game: S.createIslandLifeGame(),
        worldId: "life-pending-merge",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
        onGameEvent: (event) => {
          if (event.name === "life-event") {
            events.push(event.payload as Record<string, unknown>);
          }
        },
      },
      store: storeR,
      logger: silentLogger(),
    });
    const worldR = hostR.server.world;
    const restoredWorldEid = worldR.findByKind("world")[0]!;
    const restored = worldR.getComponent(restoredWorldEid, S.LifeSettlements)!;
    // Pre-cadence reconciliation keeps both saved ids attached to their own
    // nearest structures rather than collapsing one to zero structures.
    expect(restored.settlements.map((entry) => entry.id)).toEqual([
      "settlement-1",
      "settlement-2",
    ]);
    expect(restored.settlements.map((entry) => entry.campfires)).toEqual([2, 1]);
    for (let i = 0; i < 30; i += 1) hostR.step();
    const after = worldR.getComponent(restoredWorldEid, S.LifeSettlements)!;
    expect(after.settlements).toHaveLength(1);
    expect(after.settlements[0]).toMatchObject({
      id: "settlement-1",
      members: 4,
      campfires: 3,
    });
    expect(after.settlements.some((entry) => entry.id === "settlement-2")).toBe(false);
    const merged = events.filter(
      (payload) => payload.kind === "settlement" && payload.phase === "merged",
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      settlementId: "settlement-1",
      absorbedId: "settlement-2",
      members: 4,
    });
    expect(
      events.some((payload) => payload.kind === "settlement" && payload.phase === "dissolved"),
    ).toBe(false);
  });

  it("rejects invalid storehouse LifeStorage and reconciles stale settlement storage on restore", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "8585",
    });
    const server = makeServer(S, "life-storage-reconcile");
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x + 1.2, spot.y);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    const storeEid = createStorehouse(S, world, spot.x, spot.y + 1.2, {
      stock: { berry: 2, wood: 3, stone: 1 },
    });
    createWorkshop(S, world, spot.x, spot.y - 1.8);
    world.createEntity("crop", {
      transform: { x: spot.x + 2.5, y: spot.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: 10, ready: false }]],
    });
    for (let i = 0; i < 120; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const validState = S.saveIslandLifeState();
    const originalSettlements = JSON.parse(
      JSON.stringify(world.getComponent(worldEid, S.LifeSettlements)),
    ) as import("../../games/survival/island-life.js").LifeSettlementsComponent;
    const originalStorage = JSON.parse(
      JSON.stringify(world.getComponent(storeEid, S.LifeStorage)),
    ) as import("../../games/survival/island-life.js").LifeStorageComponent;
    expect(originalSettlements.settlements[0]).toMatchObject({
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 2,
      storageWood: 3,
      storageStone: 1,
      workshops: 1,
      crops: 1,
    });
    const reset = () => {
      world.setComponent(
        worldEid,
        S.LifeSettlements,
        JSON.parse(JSON.stringify(originalSettlements)),
      );
      world.setComponent(storeEid, S.LifeStorage, JSON.parse(JSON.stringify(originalStorage)));
    };
    reset();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();

    // LifeStorage capacity must be positive.
    const zeroCapacity = JSON.parse(JSON.stringify(originalStorage)) as Record<string, unknown>;
    zeroCapacity.capacity = 0;
    world.setComponent(
      storeEid,
      S.LifeStorage,
      zeroCapacity as unknown as import("../../games/survival/island-life.js").LifeStorageComponent,
    );
    expect(() => S.restoreIslandLifeState(world, validState)).toThrow();

    // A storehouse entity must carry LifeStorage.
    reset();
    world.removeComponent(storeEid, S.LifeStorage);
    expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    reset();

    // LifeStorage is invalid on any non-storehouse entity (e.g. a villager).
    const npcEid = npcs[0]!;
    world.setComponent(npcEid, S.LifeStorage, S.createLifeStorage(60));
    expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    world.removeComponent(npcEid, S.LifeStorage);
    reset();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();

    // Internally valid but stale settlement storage/facility/crop aggregates
    // are recomputed from the actual restored storehouse/crops/workshop.
    const stale = JSON.parse(JSON.stringify(originalSettlements)) as Record<string, unknown>;
    const staleSettlements = stale.settlements as Array<Record<string, unknown>>;
    Object.assign(staleSettlements[0]!, {
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 0,
      storageWood: 0,
      storageStone: 0,
      workshops: 0,
      crops: 0,
      foodUnits: 0,
    });
    world.setComponent(
      worldEid,
      S.LifeSettlements,
      stale as unknown as import("../../games/survival/island-life.js").LifeSettlementsComponent,
    );
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();
    const reconciled = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(reconciled.settlements[0]).toMatchObject({
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 2,
      storageWood: 3,
      storageStone: 1,
      workshops: 1,
      crops: 1,
    });
    let carriedFood = 0;
    for (const eid of world.query(S.LifeAgent)) {
      const agent = world.getComponent(eid, S.LifeAgent);
      if (!agent || agent.settlementId !== reconciled.settlements[0]!.id) continue;
      const inv = world.getComponent(eid, S.Inventory);
      if (!inv) continue;
      for (const slot of inv.slots) {
        if (!slot || slot.count <= 0) continue;
        if (
          slot.itemId === "berry" ||
          slot.itemId === "raw_fish" ||
          slot.itemId === "raw_meat" ||
          slot.itemId === "cooked_fish" ||
          slot.itemId === "cooked_meat"
        ) {
          carriedFood += slot.count;
        }
      }
    }
    expect(reconciled.settlements[0]!.foodUnits).toBe(carriedFood + 2);
    const stats = S.getIslandLifeStats(world);
    expect(stats.settlements.list[0]).toMatchObject({
      storehouses: 1,
      storageCapacity: 60,
      storageFood: 2,
      storageWood: 3,
      storageStone: 1,
      workshops: 1,
      crops: 1,
    });
  });

  it("isolates nearby settlement metrics, crops and planted plot ownership", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "9601",
    });
    const server = makeServer(S, "life-isolation-metrics");
    const world = server.world;
    const { a, b } = findSpotPair(S, 18);
    const npcs = placeNpcsNear(S, world, a);
    createFire(S, world, a.x, a.y);
    createShelter(S, world, a.x, a.y, 12);
    createStorehouse(S, world, a.x, a.y, { stock: { wood: 1, stone: 1 } });
    createFire(S, world, b.x, b.y);
    createShelter(S, world, b.x, b.y, 12);
    createStorehouse(S, world, b.x, b.y, { stock: { berry: 3, wood: 4, stone: 2 } });
    createWorkshop(S, world, b.x, b.y);
    const bCrop = world.createEntity("crop", {
      transform: { x: b.x - 1, y: b.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: S.CROP_MATURE_GROWTH, ready: true }]],
    });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", a.x, a.y, {
        stage: "village",
        members: npcs.length,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        storageWood: 1,
        storageStone: 1,
      }),
      makeSettlement(S, "settlement-2", b.x, b.y, {
        stage: "village",
        members: 0,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 3,
        storageWood: 4,
        storageStone: 2,
        workshops: 1,
        crops: 1,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "village");
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const component = world.getComponent(worldEid, S.LifeSettlements)!;
    const s1 = component.settlements.find((entry) => entry.id === "settlement-1")!;
    const s2 = component.settlements.find((entry) => entry.id === "settlement-2")!;
    // A only counts its own storehouse; B's ready crop 17 units away belongs
    // to B (strict nearest center) and is excluded from A's metrics.
    expect(s1).toMatchObject({
      storehouses: 1,
      storageFood: 0,
      storageWood: 1,
      storageStone: 1,
      workshops: 0,
      crops: 0,
    });
    expect(s2).toMatchObject({
      storehouses: 1,
      storageFood: 3,
      storageWood: 4,
      storageStone: 2,
      workshops: 1,
      crops: 1,
    });
    // Continue until A plants its own crop; every A-owned plot must be closer
    // to A's center than B's (never in another settlement's nearest area).
    let steps = 0;
    while (
      world.findByKind("crop").filter((eid) => eid !== bCrop).length === 0 &&
      steps < 4000
    ) {
      server.step();
      steps += 1;
    }
    const newCrops = world.findByKind("crop").filter((eid) => eid !== bCrop);
    expect(newCrops.length).toBeGreaterThanOrEqual(1);
    const updated = world.getComponent(worldEid, S.LifeSettlements)!;
    const u1 = updated.settlements.find((entry) => entry.id === "settlement-1")!;
    const u2 = updated.settlements.find((entry) => entry.id === "settlement-2")!;
    for (const cropEid of newCrops) {
      const t = world.getTransform(cropEid)!;
      const distA = Math.hypot(t.x - u1.x, t.y - u1.y);
      const distB = Math.hypot(t.x - u2.x, t.y - u2.y);
      expect(distA).toBeLessThan(distB);
      expect(distA).toBeLessThanOrEqual(S.LIFE_SETTLEMENT_CROP_RADIUS);
    }
  });

  it("keeps neighbor crops, workshops and storehouses isolated across 18-unit settlements", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "8",
      SURVIVAL_LIFE_SEED: "9602",
    });
    // A nearby (18-unit) B settlement with a mature crop: an A member must
    // neither count nor harvest it, even while hungry and standing next to it.
    const harvestServer = makeServer(S, "life-isolation-harvest");
    const harvestWorld = harvestServer.world;
    const pair = findSpotPair(S, 18);
    const npcs = harvestWorld.query(S.LifeAgent).slice().sort((x, y) => x - y);
    const target = npcs
      .slice()
      .sort(
        (x, y) =>
          (S.hash32(x, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) -
            (S.hash32(y, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) || x - y,
      )[0]!;
    for (const eid of npcs) {
      if (eid === target) continue;
      harvestWorld.updateTransform(eid, { x: pair.a.x, y: pair.a.y });
      setNeeds(S, harvestWorld, eid);
    }
    harvestWorld.updateTransform(target, { x: pair.b.x - 1, y: pair.b.y });
    setNeeds(S, harvestWorld, target, { hunger: 20, health: 80, social: 95 });
    harvestWorld.setComponent(target, S.Inventory, S.createEmptyInventory());
    createFire(S, harvestWorld, pair.a.x, pair.a.y);
    createShelter(S, harvestWorld, pair.a.x, pair.a.y, 12);
    createStorehouse(S, harvestWorld, pair.a.x, pair.a.y);
    createFire(S, harvestWorld, pair.b.x, pair.b.y);
    createShelter(S, harvestWorld, pair.b.x, pair.b.y, 12);
    createStorehouse(S, harvestWorld, pair.b.x, pair.b.y, { stock: { berry: 2 } });
    const bCrop = harvestWorld.createEntity("crop", {
      transform: { x: pair.b.x - 1, y: pair.b.y, space: S.DEFAULT_SPACE },
      components: [[S.Crop, { growth: S.CROP_MATURE_GROWTH, ready: true }]],
    });
    setSettlements(S, harvestWorld, [
      makeSettlement(S, "settlement-1", pair.a.x, pair.a.y, {
        stage: "village",
        members: npcs.length - 1,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
      }),
      makeSettlement(S, "settlement-2", pair.b.x, pair.b.y, {
        stage: "village",
        members: 1,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 6,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 2,
        crops: 1,
      }),
    ]);
    for (const eid of npcs) {
      const agent = harvestWorld.getComponent(eid, S.LifeAgent)!;
      harvestWorld.setComponent(eid, S.LifeAgent, {
        ...agent,
        settlementId: "settlement-1",
        stage: "village",
      });
    }
    depleteNodes(S, harvestWorld, ["berry_bush"]);
    for (let i = 0; i < 25; i += 1) harvestServer.step();
    expect(S.getIslandLifeStats(harvestWorld).cropHarvested).toBe(0);
    expect(harvestWorld.getComponent(bCrop, S.Crop)?.ready).toBe(true);

    // Workshop craft bonus comes only from an own-settlement workshop: B's
    // workshop 18 units away must not halve A's 30-tick crafting time.
    const craftServer = makeServer(S, "life-isolation-craft");
    const craftWorld = craftServer.world;
    const craftPair = findSpotPair(S, 18);
    const craftNpcs = craftWorld.query(S.LifeAgent).slice().sort((x, y) => x - y);
    for (const eid of craftNpcs) {
      craftWorld.updateTransform(eid, { x: craftPair.a.x, y: craftPair.a.y });
      setNeeds(S, craftWorld, eid);
    }
    createFire(S, craftWorld, craftPair.a.x, craftPair.a.y);
    createShelter(S, craftWorld, craftPair.a.x, craftPair.a.y, 12);
    createStorehouse(S, craftWorld, craftPair.a.x, craftPair.a.y);
    createFire(S, craftWorld, craftPair.b.x, craftPair.b.y);
    createShelter(S, craftWorld, craftPair.b.x, craftPair.b.y, 12);
    createStorehouse(S, craftWorld, craftPair.b.x, craftPair.b.y);
    createWorkshop(S, craftWorld, craftPair.b.x, craftPair.b.y);
    setSettlements(S, craftWorld, [
      makeSettlement(S, "settlement-1", craftPair.a.x, craftPair.a.y, {
        stage: "camp",
        members: craftNpcs.length,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
      }),
      makeSettlement(S, "settlement-2", craftPair.b.x, craftPair.b.y, {
        stage: "village",
        members: 0,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        workshops: 1,
      }),
    ]);
    assignSettlement(S, craftWorld, craftNpcs, "settlement-1", "camp");
    const crafter = craftNpcs
      .slice()
      .sort(
        (x, y) =>
          (S.hash32(x, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) -
            (S.hash32(y, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) || x - y,
      )[0]!;
    for (const eid of craftNpcs) {
      craftWorld.setComponent(eid, S.Inventory, S.createEmptyInventory());
    }
    let crafterInv = S.createEmptyInventory();
    crafterInv = S.addItem(crafterInv, "wood", 3, 0)!;
    crafterInv = S.addItem(crafterInv, "stone", 1, 0)!;
    craftWorld.setComponent(crafter, S.Inventory, crafterInv);
    setNeeds(S, craftWorld, crafter, { hunger: 60, social: 95 });
    depleteNodes(S, craftWorld, ["berry_bush"]);
    let craftingTicks = 0;
    let craftSteps = 0;
    while (S.getIslandLifeStats(craftWorld).actionTotals.crafts === 0 && craftSteps < 200) {
      craftServer.step();
      craftSteps += 1;
      const agent = craftWorld.getComponent(crafter, S.LifeAgent);
      if (agent?.action === "crafting") craftingTicks += 1;
    }
    expect(S.getIslandLifeStats(craftWorld).actionTotals.crafts).toBeGreaterThanOrEqual(1);
    expect(craftingTicks).toBe(S.ISLAND_LIFE_CRAFT_TICKS);
  });

  it("resolves shared storage only among own settlement storehouses before and after restore", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "8",
      SURVIVAL_LIFE_SEED: "9701",
    });
    // Live world: A has an empty near storehouse and a farther stocked own
    // storehouse; B's storehouse is closest to A's agent but must be ignored,
    // with nearest-first selection skipping the empty own storehouse.
    const server = makeServer(S, "life-isolation-store-multi");
    const world = server.world;
    const { a, b } = findSpotPair(S, 18);
    const npcs = world.query(S.LifeAgent).slice().sort((x, y) => x - y);
    const target = npcs
      .slice()
      .sort(
        (x, y) =>
          (S.hash32(x, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) -
            (S.hash32(y, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) || x - y,
      )[0]!;
    for (const eid of npcs) {
      if (eid === target) continue;
      world.updateTransform(eid, { x: a.x - 2, y: a.y });
      setNeeds(S, world, eid);
    }
    world.updateTransform(target, { x: a.x + 8, y: a.y });
    setNeeds(S, world, target, { hunger: 25, health: 80, social: 95 });
    world.setComponent(target, S.Inventory, S.createEmptyInventory());
    createFire(S, world, a.x, a.y);
    createShelter(S, world, a.x, a.y, 12);
    createStorehouse(S, world, a.x, a.y);
    const ownFoodStore = createStorehouse(S, world, a.x - 1, a.y, {
      stock: { cooked_meat: 1 },
    });
    createFire(S, world, b.x, b.y);
    createShelter(S, world, b.x, b.y, 12);
    const neighborStore = createStorehouse(S, world, b.x - 5, b.y, {
      stock: { cooked_meat: 1 },
    });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", a.x, a.y, {
        stage: "camp",
        members: npcs.length,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 2,
        storageCapacity: 120,
        storageFood: 1,
      }),
      makeSettlement(S, "settlement-2", b.x, b.y, {
        stage: "camp",
        members: 0,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 6,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 1,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    depleteNodes(S, world, ["berry_bush"]);
    let steps = 0;
    while (S.getIslandLifeStats(world).actionTotals.eat_from_storage === 0 && steps < 400) {
      server.step();
      steps += 1;
    }
    expect(S.getIslandLifeStats(world).actionTotals.eat_from_storage).toBeGreaterThanOrEqual(1);
    expect(world.getComponent(ownFoodStore, S.LifeStorage)!.stock.cooked_meat).toBe(0);
    expect(world.getComponent(neighborStore, S.LifeStorage)!.stock.cooked_meat).toBe(1);

    // Restored pre-cadence world: A has no own storehouse; B's storehouse
    // within A's old 20-unit radius must never be used by A's hungry member.
    const store = new MemoryWorldStore();
    const makeHost = (targetStore: MemoryWorldStore) =>
      WorldHost.create({
        server: {
          game: S.createIslandLifeGame(),
          worldId: "life-isolation-store-restore",
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
        },
        store: targetStore,
        logger: silentLogger(),
      });
    const host = await makeHost(store);
    const hostWorld = host.server.world;
    const restorePair = findSpotPair(S, 18);
    const hostNpcs = hostWorld.query(S.LifeAgent).slice().sort((x, y) => x - y);
    const hungry = hostNpcs
      .slice()
      .sort(
        (x, y) =>
          (S.hash32(x, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) -
            (S.hash32(y, S.ISLAND_LIFE_CONFIG.seed, 0x91) % 30) || x - y,
      )[0]!;
    for (const eid of hostNpcs) {
      hostWorld.updateTransform(eid, { x: restorePair.a.x, y: restorePair.a.y });
      setNeeds(S, hostWorld, eid);
    }
    createFire(S, hostWorld, restorePair.a.x, restorePair.a.y);
    createShelter(S, hostWorld, restorePair.a.x, restorePair.a.y, 12);
    createFire(S, hostWorld, restorePair.b.x, restorePair.b.y);
    createShelter(S, hostWorld, restorePair.b.x, restorePair.b.y, 12);
    createStorehouse(S, hostWorld, restorePair.b.x, restorePair.b.y, {
      stock: { cooked_meat: 1, wood: 2, stone: 2 },
    });
    setSettlements(S, hostWorld, [
      makeSettlement(S, "settlement-1", restorePair.a.x, restorePair.a.y, {
        stage: "camp",
        members: hostNpcs.length,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
      }),
      makeSettlement(S, "settlement-2", restorePair.b.x, restorePair.b.y, {
        stage: "camp",
        members: 0,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 6,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 1,
        storageWood: 2,
        storageStone: 2,
      }),
    ]);
    assignSettlement(S, hostWorld, hostNpcs, "settlement-1", "camp");
    for (let i = 0; i < 30; i += 1) host.step();
    hostWorld.updateTransform(hungry, {
      x: restorePair.b.x,
      y: restorePair.b.y,
    });
    setNeeds(S, hostWorld, hungry, { hunger: 25, health: 80, social: 95 });
    hostWorld.setComponent(hungry, S.Inventory, S.createEmptyInventory());
    depleteNodes(S, hostWorld, ["berry_bush"]);
    await host.saveNow();
    const snapshot = await store.load("life-isolation-store-restore");
    expect(snapshot).not.toBeNull();
    const storeR = new MemoryWorldStore();
    await storeR.save(snapshot!);
    const hostR = await makeHost(storeR);
    const restoredWorld = hostR.server.world;
    const restoredStore = restoredWorld.findByKind("storehouse")[0]!;
    expect(restoredWorld.getComponent(restoredStore, S.LifeStorage)!.stock.cooked_meat).toBe(1);
    for (let i = 0; i < 29; i += 1) hostR.step();
    expect(S.getIslandLifeStats(restoredWorld).actionTotals.eat_from_storage).toBe(0);
    expect(S.getIslandLifeStats(restoredWorld).actionTotals.deposit).toBe(0);
    expect(
      restoredWorld.getComponent(restoredStore, S.LifeStorage)!.stock,
    ).toMatchObject({ cooked_meat: 1, wood: 2, stone: 2 });
  });

  it("computes stage-based long-term goals and task targets purely", async () => {
    const S = await loadLife();
    const campSettlement = makeSettlement(S, "settlement-1", 10, 10, {
      stage: "camp",
      members: 10,
      stableTicks: 250,
    });
    const metrics = makeStageMetrics(S);
    const campGoal = S.computeLifeSettlementGoal(campSettlement, metrics, 90);
    expect(campGoal).toMatchObject({
      settlementId: "settlement-1",
      stage: "camp",
      targetStage: "village",
      maintain: false,
      metCount: 11,
      totalCount: 11,
      updatedTick: 90,
    });
    expect(campGoal.requirements.map((requirement) => requirement.key)).toEqual([
      "members",
      "structures",
      "campfires",
      "litCampfires",
      "shelters",
      "shelterCapacity",
      "storehouses",
      "tools",
      "foodDays",
      "stable",
      "stableTicks",
    ]);
    const partial = S.computeLifeSettlementGoal(
      campSettlement,
      { ...metrics, members: 6, tools: 1, storehouses: 0, avgHunger: 40 },
      120,
    );
    expect(partial.metCount).toBeLessThan(partial.totalCount);
    expect(partial.requirements.find((entry) => entry.key === "members")).toMatchObject({
      current: 6,
      target: 8,
      met: false,
    });
    expect(partial.requirements.find((entry) => entry.key === "storehouses")).toMatchObject({
      current: 0,
      target: 1,
      met: false,
    });
    expect(partial.requirements.find((entry) => entry.key === "tools")).toMatchObject({
      current: 1,
      target: 2,
      met: false,
    });
    expect(partial.requirements.find((entry) => entry.key === "stable")).toMatchObject({
      met: false,
    });
    expect(partial.requirements.find((entry) => entry.key === "stableTicks")).toMatchObject({
      current: 210,
      target: 210,
      met: false,
    });

    const villageSettlement = makeSettlement(S, "settlement-2", 20, 20, {
      stage: "village",
      members: 16,
      stableTicks: 400,
    });
    const townMetrics = makeStageMetrics(S, {
      members: 16,
      structures: 10,
      tools: 5,
      foodDays: 0.5,
    });
    const villageGoal = S.computeLifeSettlementGoal(villageSettlement, townMetrics, 200);
    expect(villageGoal.targetStage).toBe("town");
    expect(villageGoal.maintain).toBe(false);
    expect(villageGoal.requirements.some((entry) => entry.key === "workshops")).toBe(true);
    expect(villageGoal.metCount).toBe(villageGoal.totalCount);

    const townSettlement = makeSettlement(S, "settlement-3", 30, 30, {
      stage: "town",
      members: 16,
      stableTicks: 400,
    });
    const townGoal = S.computeLifeSettlementGoal(townSettlement, townMetrics, 200);
    expect(townGoal.targetStage).toBe("town");
    expect(townGoal.maintain).toBe(true);
    expect(townGoal.metCount).toBe(townGoal.totalCount);

    const survivalSettlement = makeSettlement(S, "settlement-4", 40, 40, {
      stage: "survival",
      members: 4,
      campfires: 1,
      litCampfires: 1,
      shelters: 0,
      shelterCapacity: 0,
      stableTicks: 7,
    });
    const survivalGoal = S.computeLifeSettlementGoal(
      survivalSettlement,
      makeStageMetrics(S, {
        members: 4,
        structures: 1,
        campfires: 1,
        litCampfires: 1,
        shelters: 0,
        shelterCapacity: 0,
        storehouses: 0,
        storageCapacity: 0,
        storageFood: 0,
        storageWood: 0,
        storageStone: 0,
        workshops: 0,
        tools: 0,
        foodDays: 0,
      }),
      0,
    );
    expect(survivalGoal.targetStage).toBe("camp");
    expect(survivalGoal.requirements.map((entry) => entry.key)).toEqual([
      "members",
      "structures",
      "stable",
      "stableTicks",
    ]);
    expect(survivalGoal.metCount).toBe(3);
    expect(survivalGoal.totalCount).toBe(4);

    expect(S.lifeTaskToolTarget("survival")).toBe(0);
    expect(S.lifeTaskToolTarget("camp")).toBe(2);
    expect(S.lifeTaskToolTarget("village")).toBe(4);
    expect(S.lifeTaskToolTarget("town")).toBe(4);
    expect(S.lifeTaskStorageFoodTarget("survival")).toBe(0);
    expect(S.lifeTaskStorageFoodTarget("camp")).toBe(2);
    expect(S.lifeTaskStorageFoodTarget("village")).toBe(3);
    expect(S.lifeTaskStorageFoodTarget("town")).toBe(4);
    expect(S.lifeSettlementTaskCapacity(0)).toBe(0);
    expect(S.lifeSettlementTaskCapacity(2)).toBe(1);
    expect(S.lifeSettlementTaskCapacity(5)).toBe(1);
    expect(S.lifeSettlementTaskCapacity(6)).toBe(2);
    expect(S.lifeSettlementTaskCapacity(9)).toBe(3);
    expect(S.lifeSettlementTaskCapacity(50)).toBe(3);
  });

  it("plans task GOAP goals and applies guided utility only when provided", async () => {
    const S = await loadLife();
    const foodPlan = S.planLifeActions(
      "task_food",
      S.initialLifePlannerState({
        canTaskStockpile: true,
        berriesAvailable: true,
        taskFoodReady: false,
      }),
    );
    expect(foodPlan?.ids).toEqual(["gather_task_berries", "deposit_task_food"]);
    const readyFoodPlan = S.planLifeActions(
      "task_food",
      S.initialLifePlannerState({
        canTaskStockpile: true,
        berriesAvailable: true,
        taskFoodReady: true,
      }),
    );
    expect(readyFoodPlan?.ids).toEqual(["deposit_task_food"]);
    expect(
      S.planLifeActions(
        "task_food",
        S.initialLifePlannerState({
          canTaskStockpile: false,
          berriesAvailable: true,
          taskFoodReady: false,
        }),
      ),
    ).toBeNull();
    const harvestPlan = S.planLifeActions(
      "task_harvest",
      S.initialLifePlannerState({ canTaskHarvest: true, cropReady: true }),
    );
    expect(harvestPlan?.ids).toEqual(["harvest_task_crop"]);
    expect(
      S.planLifeActions(
        "task_harvest",
        S.initialLifePlannerState({ canTaskHarvest: true, cropReady: false }),
      ),
    ).toBeNull();
    const toolPlan = S.planLifeActions(
      "task_tool",
      S.initialLifePlannerState({ wood: 2, stone: 1, hasSpear: false }),
    );
    expect(toolPlan?.ids).toEqual(["craft_spear"]);

    const baseAgent = {
      hunger: 95,
      thirst: 95,
      energy: 95,
      warmth: 95,
      social: 95,
      health: 100,
      stage: "camp" as const,
    };
    const base = {
      agent: baseAgent,
      traits: {
        sociability: 0.5,
        diligence: 0.5,
        altruism: 0.5,
        foodPreference: "any" as const,
        homestead: true,
      },
      env: {
        phase: "day" as const,
        weather: "clear" as const,
        season: "spring" as const,
        coldRisk: false,
      },
      tick: 100,
      lastTalkTick: 0,
      hasFood: false,
      hasCooked: false,
      hasHerb: false,
      shelterNear: true,
      shelterNeeded: false,
      shelterCount: 1,
      fireNeeded: false,
      leisureReady: false,
      settlementCriticalNeeds: 0,
    };
    expect(
      S.computeLifeGoalScores(base).find((entry) => entry.goal === "task_food"),
    ).toBeUndefined();
    const guidedFood = S.computeLifeGoalScores({
      ...base,
      guidedGoal: "task_food",
      guidedScore: 41,
    });
    expect(guidedFood.filter((entry) => entry.goal === "task_food")).toHaveLength(1);
    expect(guidedFood.find((entry) => entry.goal === "task_food")!.score).toBe(41);
    const guidedBuild = S.computeLifeGoalScores({
      ...base,
      guidedGoal: "build_storehouse",
      guidedScore: 55,
    });
    expect(guidedBuild.filter((entry) => entry.goal === "build_storehouse")).toHaveLength(1);
    expect(
      guidedBuild.find((entry) => entry.goal === "build_storehouse")!.score,
    ).toBeGreaterThanOrEqual(55);
  });

  it("publishes, assigns and completes a build_storehouse task and updates its stage goal", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "8181",
    });
    const events: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-task-build", (event) => {
      if (event.name === "life-event") events.push(event.payload as Record<string, unknown>);
    });
    const world = server.world;
    const spot = interiorSpot(S);
    placeNpcsNear(S, world, spot);
    depleteNodes(S, world, ["tree", "driftwood"]);
    createFire(S, world, spot.x + 1.2, spot.y);
    createShelter(S, world, spot.x - 1.2, spot.y, 12);
    for (let i = 0; i < 120; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const settlements = world.getComponent(worldEid, S.LifeSettlements)!;
    expect(settlements.settlements).toHaveLength(1);
    expect(settlements.settlements[0]!.stage).toBe("camp");
    expect(settlements.settlements[0]!.storehouses).toBe(0);
    const stats = S.getIslandLifeStats(world);
    const buildTask = stats.tasks.list.find((task) => task.kind === "build_storehouse");
    expect(buildTask).toBeDefined();
    expect(buildTask!.progress).toBe(0);
    expect(buildTask!.target).toBe(1);
    expect(buildTask!.assigneeId).toMatch(/^islander-\d+$/);
    expect(buildTask!.expiresTick).toBeGreaterThan(buildTask!.createdTick);
    const createdEvents = events.filter(
      (event) =>
        event.kind === "task" &&
        event.phase === "created" &&
        event.taskKind === "build_storehouse",
    );
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0]).toMatchObject({
      kind: "task",
      phase: "created",
      taskId: buildTask!.id,
      settlementId: buildTask!.settlementId,
      taskKind: "build_storehouse",
      title: "建造仓库",
      progress: 0,
      target: 1,
    });
    expect(createdEvents[0]!.text).toContain("建造仓库");
    expect(JSON.parse(JSON.stringify(createdEvents[0]))).toEqual(createdEvents[0]);
    const goalBefore = stats.tasks.goals.find(
      (goal) => goal.settlementId === buildTask!.settlementId,
    )!;
    expect(goalBefore.stage).toBe("camp");
    expect(goalBefore.targetStage).toBe("village");
    expect(goalBefore.requirements.find((entry) => entry.key === "storehouses")).toMatchObject({
      current: 0,
      target: 1,
      met: false,
    });

    createStorehouse(S, world, spot.x, spot.y + 1.2);
    for (let i = 0; i < 30; i += 1) server.step();
    const after = S.getIslandLifeStats(world);
    expect(after.tasks.list.find((task) => task.id === buildTask!.id)).toBeUndefined();
    expect(after.tasks.completedByKind.build_storehouse).toBe(1);
    expect(after.tasks.completed).toBeGreaterThanOrEqual(1);
    const completedEvents = events.filter(
      (event) =>
        event.kind === "task" &&
        event.phase === "completed" &&
        event.taskKind === "build_storehouse",
    );
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0]).toMatchObject({
      taskId: buildTask!.id,
      settlementId: buildTask!.settlementId,
      taskKind: "build_storehouse",
      progress: 1,
      target: 1,
    });
    const goalAfter = after.tasks.goals.find(
      (goal) => goal.settlementId === buildTask!.settlementId,
    )!;
    expect(goalAfter.requirements.find((entry) => entry.key === "storehouses")).toMatchObject({
      current: 1,
      target: 1,
      met: true,
    });
  });

  it("guides an assigned islander to gather and deposit food for a stockpile_food task", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "9191",
    });
    const events: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-task-food", (event) => {
      if (event.name === "life-event") events.push(event.payload as Record<string, unknown>);
    });
    const world = server.world;
    const center = interiorSpot(S);
    const bushes = world
      .findByKind("berry_bush")
      .map((eid) => ({ eid, tr: world.getTransform(eid)! }))
      .sort(
        (a, b) =>
          Math.hypot(a.tr.x - center.x, a.tr.y - center.y) -
            Math.hypot(b.tr.x - center.x, b.tr.y - center.y) || a.eid - b.eid,
      );
    expect(bushes.length).toBeGreaterThan(0);
    const bush = bushes[0]!;
    const spot = safeSpots(S)
      .slice()
      .sort(
        (a, b) =>
          Math.hypot(a.x - bush.tr.x, a.y - bush.tr.y) -
            Math.hypot(b.x - bush.tr.x, b.y - bush.tr.y) ||
          a.y - b.y ||
          a.x - b.x,
      )[0]!;
    const npcs = placeNpcsNear(S, world, spot);
    for (let i = 0; i < 2; i += 1) {
      const inv = S.addItem(S.createEmptyInventory(), "spear", 1, 0)!;
      world.setComponent(npcs[i]!, S.Inventory, inv);
    }
    createFire(S, world, spot.x - 0.9, spot.y);
    createShelter(S, world, spot.x + 0.9, spot.y, 12);
    const storeEid = createStorehouse(S, world, spot.x, spot.y + 1.1);
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: 6,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        tools: 2,
        foodUnits: 2,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    for (let i = 0; i < 30; i += 1) server.step();
    let stats = S.getIslandLifeStats(world);
    const task = stats.tasks.list.find((entry) => entry.kind === "stockpile_food");
    expect(task).toBeDefined();
    expect(task!.progress).toBe(0);
    expect(task!.target).toBe(2);
    expect(task!.assigneeId).toMatch(/^islander-\d+$/);
    let steps = 0;
    while (
      S.getIslandLifeStats(world).tasks.completedByKind.stockpile_food === 0 &&
      steps < 1800
    ) {
      server.step();
      steps += 1;
    }
    stats = S.getIslandLifeStats(world);
    expect(stats.tasks.completedByKind.stockpile_food).toBe(1);
    expect(stats.tasks.list.find((entry) => entry.id === task!.id)).toBeUndefined();
    expect(world.getComponent(storeEid, S.LifeStorage)!.stock.berry).toBeGreaterThanOrEqual(2);
    expect(stats.storage.food).toBeGreaterThanOrEqual(2);
    expect(stats.actionTotals.deposit).toBeGreaterThanOrEqual(1);
    const completed = events.filter(
      (event) =>
        event.kind === "task" &&
        event.phase === "completed" &&
        event.taskKind === "stockpile_food",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      taskId: task!.id,
      taskKind: "stockpile_food",
      target: 2,
    });
    expect(completed[0]!.text).toContain("储备食物");
  });

  it("guides a village harvester to reap mature crops for a harvest_crops task", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "6",
      SURVIVAL_LIFE_SEED: "9292",
    });
    const events: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-task-harvest", (event) => {
      if (event.name === "life-event") events.push(event.payload as Record<string, unknown>);
    });
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    for (let i = 0; i < 4; i += 1) {
      const inv = S.addItem(S.createEmptyInventory(), "spear", 1, 0)!;
      world.setComponent(npcs[i]!, S.Inventory, inv);
    }
    createFire(S, world, spot.x - 0.9, spot.y);
    createShelter(S, world, spot.x + 0.9, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y + 1.1, { stock: { berry: 3 } });
    createWorkshop(S, world, spot.x, spot.y - 1.2);
    const nearSpots = safeSpots(S)
      .filter((candidate) => {
        const d = Math.hypot(candidate.x - spot.x, candidate.y - spot.y);
        return d >= 2 && d <= 6;
      })
      .sort(
        (a, b) =>
          Math.hypot(a.x - spot.x, a.y - spot.y) -
            Math.hypot(b.x - spot.x, b.y - spot.y) ||
          a.y - b.y ||
          a.x - b.x,
      )
      .slice(0, 2);
    expect(nearSpots).toHaveLength(2);
    const cropEids = nearSpots.map((cropSpot) =>
      world.createEntity("crop", {
        transform: { x: cropSpot.x, y: cropSpot.y, space: S.DEFAULT_SPACE },
        components: [[S.Crop, { growth: S.CROP_MATURE_GROWTH, ready: true }]],
      }),
    );
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "village",
        members: 6,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 3,
        workshops: 1,
        crops: 2,
        tools: 4,
        foodUnits: 3,
        stableTicks: 300,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "village");
    for (let i = 0; i < 30; i += 1) server.step();
    let stats = S.getIslandLifeStats(world);
    const task = stats.tasks.list.find((entry) => entry.kind === "harvest_crops");
    expect(task).toBeDefined();
    expect(task!.progress).toBe(0);
    expect(task!.target).toBe(2);
    expect(task!.assigneeId).toMatch(/^islander-\d+$/);
    let steps = 0;
    while (
      S.getIslandLifeStats(world).tasks.completedByKind.harvest_crops === 0 &&
      steps < 600
    ) {
      server.step();
      steps += 1;
    }
    stats = S.getIslandLifeStats(world);
    expect(stats.tasks.completedByKind.harvest_crops).toBe(1);
    expect(stats.tasks.list.find((entry) => entry.id === task!.id)).toBeUndefined();
    for (const cropEid of cropEids) {
      expect(world.getComponent(cropEid, S.Crop)?.ready).toBe(false);
    }
    const harvestEvents = events.filter((event) => event.kind === "harvest");
    expect(harvestEvents).toHaveLength(2);
    const completed = events.filter(
      (event) =>
        event.kind === "task" &&
        event.phase === "completed" &&
        event.taskKind === "harvest_crops",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!.text).toContain("收获作物");
  });

  it("guides an islander to craft a spear for a craft_tool task", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "9393",
    });
    const events: Array<Record<string, unknown>> = [];
    const server = makeServer(S, "life-task-craft", (event) => {
      if (event.name === "life-event") events.push(event.payload as Record<string, unknown>);
    });
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    for (const eid of npcs) world.setComponent(eid, S.Inventory, S.createEmptyInventory());
    createFire(S, world, spot.x - 0.9, spot.y);
    createShelter(S, world, spot.x + 0.9, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y + 1.1, { stock: { berry: 2 } });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: 4,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 2,
        tools: 0,
        foodUnits: 2,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    for (let i = 0; i < 30; i += 1) server.step();
    let stats = S.getIslandLifeStats(world);
    const task = stats.tasks.list.find((entry) => entry.kind === "craft_tool");
    expect(task).toBeDefined();
    expect(task!.progress).toBe(0);
    expect(task!.assigneeId).toMatch(/^islander-\d+$/);
    const assignee = npcs.find(
      (eid) => world.getComponent(eid, S.LifeAgent)?.id === task!.assigneeId,
    );
    expect(assignee).toBeDefined();
    let inv = S.createEmptyInventory();
    inv = S.addItem(inv, "wood", 2, 0)!;
    inv = S.addItem(inv, "stone", 1, 0)!;
    world.setComponent(assignee!, S.Inventory, inv);
    let steps = 0;
    while (
      S.getIslandLifeStats(world).tasks.completedByKind.craft_tool === 0 &&
      steps < 300
    ) {
      server.step();
      steps += 1;
    }
    stats = S.getIslandLifeStats(world);
    expect(stats.tasks.completedByKind.craft_tool).toBe(1);
    expect(stats.tasks.list.find((entry) => entry.id === task!.id)).toBeUndefined();
    const finalInv = world.getComponent(assignee!, S.Inventory)!;
    expect(finalInv.slots.reduce((sum, slot) => sum + (slot?.itemId === "spear" ? slot.count : 0), 0)).toBe(1);
    const completed = events.filter(
      (event) =>
        event.kind === "task" &&
        event.phase === "completed" &&
        event.taskKind === "craft_tool",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!.text).toContain("制作工具");
  });

  it("rejects corrupt LifeTasks snapshot state fail-fast", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "8383",
    });
    const server = makeServer(S, "life-task-corrupt");
    const world = server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    createFire(S, world, spot.x - 0.9, spot.y);
    createShelter(S, world, spot.x + 0.9, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y + 1.1, { stock: { berry: 2 } });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: 4,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 2,
        tools: 0,
        foodUnits: 2,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    for (let i = 0; i < 30; i += 1) server.step();
    const worldEid = world.findByKind("world")[0]!;
    const validState = S.saveIslandLifeState();
    const originalTasks = JSON.parse(
      JSON.stringify(world.getComponent(worldEid, S.LifeTasks)),
    ) as import("../../games/survival/island-life.js").LifeTasksComponent;
    expect(originalTasks.tasks.length).toBeGreaterThan(0);
    expect(originalTasks.goals).toHaveLength(1);
    const reset = () => {
      world.setComponent(worldEid, S.LifeTasks, JSON.parse(JSON.stringify(originalTasks)));
    };
    reset();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();

    const cloneTasks = () =>
      JSON.parse(JSON.stringify(originalTasks)) as import("../../games/survival/island-life.js").LifeTasksComponent;
    const mutations: Array<
      (component: import("../../games/survival/island-life.js").LifeTasksComponent) => void
    > = [
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).id = "bad-id";
      },
      (component) => {
        component.tasks.push(JSON.parse(JSON.stringify(component.tasks[0])));
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).settlementId = "settlement-9";
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).kind = "unknown";
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).progress =
          component.tasks[0]!.target;
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).target = 0;
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).assigneeId = 42;
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).createdTick = -1;
      },
      (component) => {
        (component.tasks[0] as unknown as Record<string, unknown>).expiresTick =
          component.tasks[0]!.createdTick;
      },
      (component) => {
        component.nextId = 1;
      },
      (component) => {
        const goal = component.goals[0] as unknown as Record<string, unknown>;
        goal.settlementId = "settlement-9";
      },
      (component) => {
        component.goals.push(JSON.parse(JSON.stringify(component.goals[0])));
      },
      (component) => {
        const requirement = component.goals[0]!.requirements[0] as unknown as Record<string, unknown>;
        requirement.key = "bad-key";
      },
      (component) => {
        component.goals[0]!.metCount = 999;
      },
      (component) => {
        (component.goals[0] as unknown as Record<string, unknown>).maintain = "yes";
      },
      (component) => {
        const duplicateKind = JSON.parse(JSON.stringify(component.tasks[0]));
        duplicateKind.id = "task-99";
        duplicateKind.assigneeId = null;
        component.tasks.push(duplicateKind);
        component.nextId = 100;
      },
      (component) => {
        const duplicateAssignee = JSON.parse(JSON.stringify(component.tasks[0]));
        duplicateAssignee.id = "task-99";
        duplicateAssignee.kind = component.tasks[0]!.kind === "build_storehouse"
          ? "stockpile_food"
          : "build_storehouse";
        duplicateAssignee.assigneeId = "islander-001";
        component.tasks[0]!.assigneeId = "islander-001";
        component.tasks.push(duplicateAssignee);
        component.nextId = 100;
      },
      (component) => {
        component.goals[0]!.requirements.push(
          JSON.parse(JSON.stringify(component.goals[0]!.requirements[0])),
        );
        component.goals[0]!.totalCount = component.goals[0]!.requirements.length;
      },
      (component) => {
        (component.goals[0] as unknown as Record<string, unknown>).stage = "village";
      },
      (component) => {
        (component.goals[0] as unknown as Record<string, unknown>).maintain = true;
      },
      (component) => {
        component.goals = [];
      },
    ];
    for (const mutate of mutations) {
      reset();
      const tampered = cloneTasks();
      mutate(tampered);
      world.setComponent(worldEid, S.LifeTasks, tampered);
      expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    }
    reset();
    world.removeComponent(worldEid, S.LifeTasks);
    expect(() => S.restoreIslandLifeState(world, validState)).toThrow();
    reset();
    expect(() => S.restoreIslandLifeState(world, validState)).not.toThrow();
  });

  it("persists LifeTasks across snapshot restore and freezes tasks/goals offline", async () => {
    const S = await loadLife({
      SURVIVAL_LIFE_MAP_SIZE: "64",
      SURVIVAL_LIFE_NPC_COUNT: "4",
      SURVIVAL_LIFE_SEED: "8484",
    });
    const store = new MemoryWorldStore();
    const makeHost = async (worldId: string, targetStore: MemoryWorldStore, offline = false, onEvent?: () => void) =>
      WorldHost.create({
        server: {
          game: S.createIslandLifeGame(),
          worldId,
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
          ...(onEvent !== undefined ? { onGameEvent: onEvent } : {}),
        },
        store: targetStore,
        logger: silentLogger(),
        ...(offline
          ? { offlineProgress: { now: () => 1_015_000, maxOfflineMs: 60_000 } }
          : {}),
      });
    const host = await makeHost("life-task-snap", store);
    const world = host.server.world;
    const spot = interiorSpot(S);
    const npcs = placeNpcsNear(S, world, spot);
    for (const eid of npcs) world.setComponent(eid, S.Inventory, S.createEmptyInventory());
    createFire(S, world, spot.x - 0.9, spot.y);
    createShelter(S, world, spot.x + 0.9, spot.y, 12);
    createStorehouse(S, world, spot.x, spot.y + 1.1, { stock: { berry: 2 } });
    setSettlements(S, world, [
      makeSettlement(S, "settlement-1", spot.x, spot.y, {
        stage: "camp",
        members: 4,
        campfires: 1,
        litCampfires: 1,
        shelters: 1,
        shelterCapacity: 12,
        storehouses: 1,
        storageCapacity: 60,
        storageFood: 2,
        tools: 0,
        foodUnits: 2,
      }),
    ]);
    assignSettlement(S, world, npcs, "settlement-1", "camp");
    for (let i = 0; i < 30; i += 1) host.step();
    const worldEid = world.findByKind("world")[0]!;
    const savedTasks = JSON.parse(
      JSON.stringify(world.getComponent(worldEid, S.LifeTasks)),
    ) as import("../../games/survival/island-life.js").LifeTasksComponent;
    expect(savedTasks.tasks.length).toBeGreaterThan(0);
    expect(savedTasks.goals).toHaveLength(1);
    const savedStats = S.getIslandLifeStats(world);
    await host.saveNow();
    const snapshot = await store.load("life-task-snap");
    expect(snapshot).not.toBeNull();
    const storeR = new MemoryWorldStore();
    await storeR.save(snapshot!);
    const hostR = await makeHost("life-task-snap", storeR);
    const worldR = hostR.server.world;
    const restoredWorldEid = worldR.findByKind("world")[0]!;
    expect(
      JSON.parse(JSON.stringify(worldR.getComponent(restoredWorldEid, S.LifeTasks))),
    ).toEqual(savedTasks);
    expect(S.getIslandLifeStats(worldR).tasks).toEqual(savedStats.tasks);

    const offlineEvents: Array<unknown> = [];
    const offlineSnapshot = JSON.parse(JSON.stringify(snapshot));
    offlineSnapshot.savedAt = 1_000_000;
    const storeOffline = new MemoryWorldStore();
    await storeOffline.save(offlineSnapshot);
    const hostOffline = await makeHost("life-task-snap", storeOffline, true, () => {
      offlineEvents.push(1);
    });
    expect(offlineEvents).toHaveLength(0);
    const offlineWorld = hostOffline.server.world;
    const offlineEid = offlineWorld.findByKind("world")[0]!;
    expect(
      JSON.parse(JSON.stringify(offlineWorld.getComponent(offlineEid, S.LifeTasks))),
    ).toEqual(savedTasks);
  });

});
