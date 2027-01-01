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
    expect(S.ISLAND_LIFE_COMPONENTS).toHaveLength(6);
    expect(S.MAP_WIDTH).toBe(64);
    expect(S.MAP_SEED).toBe(0x15a1d0);
    expect(S.SPACE_NAMES.default).toBe("主岛");
    expect("saveState" in S.survivalGame).toBe(false);
    expect("restoreState" in S.survivalGame).toBe(false);
    // Scenario components exist as tokens but are not registered by default.
    expect(S.LifeAgent).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeEcology).toMatchObject({ replicated: false, persist: true });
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
    expect(S.survivalGame.components).toHaveLength(27 + 6);
    expect(S.survivalGame.components).toEqual([
      ...S.ALL_COMPONENTS,
      ...S.ISLAND_LIFE_COMPONENTS,
    ]);
    expect(S.survivalGame.systems).toHaveLength(S.survivalSystems.length + 3);
    expect(S.LifeAgent).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeCreature).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeEcology).toMatchObject({ replicated: false, persist: true });
    expect(S.LifeBonds).toMatchObject({ replicated: false, persist: true });
    expect(S.LifeShelter).toMatchObject({ replicated: true, persist: true });
    expect(S.LifeAgent.replicateEveryTicks).toBe(4);
    expect(S.LifeCreature.replicateEveryTicks).toBe(4);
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
    expect(S.SURVIVAL_MAP).toEqual(S.generateIslandTownMap(12345, 96));
    const payload = S.buildMapPayload(S.DEFAULT_SPACE);
    expect(payload).toMatchObject({ space: "default", name: "希望岛", width: 96, height: 96 });
    expect(S.SURVIVAL_MAP.tiles).toHaveLength(96 * 96);

    const content = S.buildIslandLifeContentPayload();
    expect(content.scenario).toEqual({
      id: "island-life",
      seed: 12345,
      mapSize: 96,
      npcCount: 12,
      ecologyGrid: 64,
      ecologyStepTicks: 30,
    });
    expect(content.life.goals).toContain("eat");
    expect(content.life.goals).toContain("shelter");
    expect(content.life.actions).toContain("hunting");
    expect(content.life.buildings.campfire.cost).toEqual({ wood: 3, stone: 2 });
    expect(content.life.buildings.shelter).toMatchObject({
      cost: { wood: 5, stone: 1 },
      capacity: 6,
    });
    expect(JSON.parse(JSON.stringify(content))).toEqual(content);
    const defaultContent = S.buildContentPayload();
    expect("scenario" in defaultContent).toBe(false);
    expect("life" in defaultContent).toBe(false);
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
    // Random spawns are spread across the island, not clustered at a town center.
    expect(maxCenterDistance).toBeGreaterThan(30);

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
    expect(woodEffect).toEqual({ add: 1, min: 0, max: 5 });
    expect(stoneEffect).toEqual({ add: 1, min: 0, max: 3 });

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
    expect(result.events.speech).toBeGreaterThan(0);
    expect(result.events.lifeEvents).toBeGreaterThan(0);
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
    const server = makeServer(S, "life-long-10d");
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
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  }, 60000);
});
