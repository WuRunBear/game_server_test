import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";
import { silentLogger } from "../../src/core/logger.js";
import type { World } from "../../src/core/world.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import { WorldServer } from "../../src/server/world-server.js";
import type { SettlementComponent as SettlementType } from "../../games/survival/index.js";

type SurvivalModule = typeof import("../../games/survival/index.js");

const ENV_KEYS = [
  "SURVIVAL_SCENARIO",
  "SURVIVAL_TOWN_SEED",
  "SURVIVAL_TOWN_MAP_SIZE",
  "SURVIVAL_TOWN_NPC_COUNT",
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

async function loadScenario(
  env: Partial<Record<EnvKey, string>> = {},
): Promise<SurvivalModule> {
  return loadSurvival({ SURVIVAL_SCENARIO: "island-town", ...env });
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

class CaptureConnection implements ClientConnection {
  readonly id: string;
  closed = false;
  sent: string[] = [];

  constructor(id = "conn") {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.closed = true;
  }

  messages(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }

  states(): Array<Record<string, any>> {
    return this.messages().filter((message) => message.type === "state");
  }

  events(): Array<{ name: string; payload?: any }> {
    const events: Array<{ name: string; payload?: any }> = [];
    for (const state of this.states()) {
      if (Array.isArray(state.events)) events.push(...(state.events as any));
    }
    return events;
  }
}

function joinPlayer(server: WorldServer, conn: CaptureConnection, key: string): number {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey: key }),
  );
  const welcome = conn.messages().find((message) => message.type === "welcome");
  if (!welcome) throw new Error("missing welcome message");
  return welcome.entityId as number;
}

function makeScenarioServer(S: SurvivalModule, worldId = "island-town-test"): WorldServer {
  return new WorldServer({
    game: S.survivalGame,
    worldId,
    tickRate: 20,
    viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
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

function villagersSummary(world: World, S: SurvivalModule): unknown {
  return world.query(S.Villager).map((eid) => ({
    eid,
    transform: world.getTransform(eid),
    villager: world.getComponent(eid, S.Villager),
  }));
}

function persistedScenarioSummary(world: World, S: SurvivalModule): unknown {
  const worldEid = world.findByKind("world")[0]!;
  const sites = world.findByKind("construction-site").map((eid) => ({
    eid,
    transform: world.getTransform(eid),
    component: world.getComponent(eid, S.ConstructionSite),
  }));
  const buildings: Record<string, unknown[]> = {};
  for (const kind of S.ISLAND_TOWN_BUILDING_KINDS) {
    buildings[kind] = world.findByKind(kind).map((eid) => ({
      eid,
      transform: world.getTransform(eid),
    }));
  }
  return {
    villagers: villagersSummary(world, S),
    settlement: world.getComponent(worldEid, S.Settlement),
    sites,
    buildings,
  };
}

describe("island-town scenario activation and configuration", () => {
  it("keeps default survival unchanged when the scenario env is unset", async () => {
    const S = await loadSurvival();
    expect(S.SURVIVAL_SCENARIO).toBeNull();
    expect(S.ISLAND_TOWN_ENABLED).toBe(false);
    expect(S.survivalGame.id).toBe("survival-island");
    expect(S.SURVIVAL_DEFAULT_VIEW_RADIUS).toBe(24);
    expect(S.ALL_COMPONENTS).toHaveLength(27);
    expect(S.ALL_COMPONENTS.map((component) => component.name)).not.toContain("Villager");
    expect(S.ALL_COMPONENTS.map((component) => component.name)).not.toContain("Settlement");
    expect(S.ALL_COMPONENTS.map((component) => component.name)).not.toContain(
      "ConstructionSite",
    );
    expect(S.ISLAND_TOWN_COMPONENTS).toHaveLength(3);
    expect(S.MAP_WIDTH).toBe(64);
    expect(S.MAP_HEIGHT).toBe(64);
    expect(S.MAP_SEED).toBe(0x15a1d0);
    expect(S.SPACE_NAMES.default).toBe("主岛");
    expect("saveState" in S.survivalGame).toBe(false);
    expect("restoreState" in S.survivalGame).toBe(false);
    expect("gameState" in S.survivalGame).toBe(false);
    expect(S.generateMap(S.MAP_SEED)).toEqual(S.SURVIVAL_MAP);
  });

  it("enables the scenario with a distinct game id, components and snapshot hooks", async () => {
    const S = await loadScenario();
    expect(S.SURVIVAL_SCENARIO).toBe("island-town");
    expect(S.ISLAND_TOWN_ENABLED).toBe(true);
    expect(S.ISLAND_TOWN_CONFIG).toEqual({
      scenario: "island-town",
      seed: 0x70a175,
      mapSize: 128,
      npcCount: 300,
    });
    expect(S.survivalGame.id).toBe("survival-island-town");
    expect(S.survivalGame.saveState).toBeTypeOf("function");
    expect(S.survivalGame.restoreState).toBeTypeOf("function");
    expect(S.SURVIVAL_DEFAULT_VIEW_RADIUS).toBe(192);
    expect(S.ALL_COMPONENTS).toHaveLength(27);
    expect(S.survivalGame.components).toHaveLength(30);
    expect(S.survivalGame.components).toEqual([
      ...S.ALL_COMPONENTS,
      ...S.ISLAND_TOWN_COMPONENTS,
    ]);
    expect(S.survivalGame.systems).toHaveLength(S.survivalSystems.length + 1);
    expect(S.Villager).toMatchObject({ replicated: true, persist: true });
    expect(S.Villager.replicateEveryTicks).toBeGreaterThan(1);
    expect(S.Settlement).toMatchObject({ replicated: true, persist: true });
    expect(S.Settlement.replicateEveryTicks).toBeGreaterThan(1);
    expect(S.ConstructionSite).toMatchObject({ replicated: true, persist: true });
    expect(S.ConstructionSite.replicateEveryTicks).toBeGreaterThan(1);
    // Default factory stays the default game id even when scenario is loaded.
    const defaultGame = S.createSurvivalGame();
    expect(defaultGame.id).toBe("survival-island");
    expect("saveState" in defaultGame).toBe(false);
    expect("restoreState" in defaultGame).toBe(false);
  });

  it("rejects invalid scenario and town env values at module load", async () => {
    for (const bad of ["town", "island", "bogus"]) {
      await expect(
        loadSurvival({ SURVIVAL_SCENARIO: bad }),
        `scenario ${bad}`,
      ).rejects.toThrow(/Invalid SURVIVAL_SCENARIO/);
    }
    // Empty scenario string falls back to default survival.
    const emptyScenario = await loadSurvival({ SURVIVAL_SCENARIO: "" });
    expect(emptyScenario.survivalGame.id).toBe("survival-island");
    // Scenario tuning env is validated even while the scenario is disabled.
    await expect(loadSurvival({ SURVIVAL_TOWN_SEED: "bad" })).rejects.toThrow(
      /Invalid SURVIVAL_TOWN_SEED/,
    );
    const validTownEnvDefault = await loadSurvival({
      SURVIVAL_TOWN_SEED: "123",
      SURVIVAL_TOWN_MAP_SIZE: "96",
      SURVIVAL_TOWN_NPC_COUNT: "40",
    });
    expect(validTownEnvDefault.survivalGame.id).toBe("survival-island");
    expect(validTownEnvDefault.MAP_WIDTH).toBe(64);
    expect(validTownEnvDefault.ISLAND_TOWN_CONFIG).toEqual({
      scenario: "island-town",
      seed: 0x70a175,
      mapSize: 128,
      npcCount: 300,
    });

    for (const bad of ["abc", "", " ", "-1", "1.5", "NaN", "9007199254740992"]) {
      await expect(
        loadScenario({ SURVIVAL_TOWN_SEED: bad }),
        `seed ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_TOWN_SEED/);
    }
    for (const bad of ["abc", "", "63", "193", "1.5", "128.5"]) {
      await expect(
        loadScenario({ SURVIVAL_TOWN_MAP_SIZE: bad }),
        `mapSize ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_TOWN_MAP_SIZE/);
    }
    for (const bad of ["abc", "", "0", "1", "401", "1.5", "-3"]) {
      await expect(
        loadScenario({ SURVIVAL_TOWN_NPC_COUNT: bad }),
        `npcCount ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/Invalid SURVIVAL_TOWN_NPC_COUNT/);
    }
  });

  it("applies custom seed, map size and NPC count env values", async () => {
    const S = await loadScenario({
      SURVIVAL_TOWN_SEED: "12345",
      SURVIVAL_TOWN_MAP_SIZE: "96",
      SURVIVAL_TOWN_NPC_COUNT: "32",
    });
    expect(S.ISLAND_TOWN_CONFIG).toEqual({
      scenario: "island-town",
      seed: 12345,
      mapSize: 96,
      npcCount: 32,
    });
    expect(S.MAP_WIDTH).toBe(96);
    expect(S.MAP_HEIGHT).toBe(96);
    expect(S.MAP_SEED).toBe(12345);
    expect(S.SURVIVAL_MAP.width).toBe(96);
    expect(S.SURVIVAL_MAP.tiles).toHaveLength(96 * 96);
    const payload = S.buildMapPayload(S.DEFAULT_SPACE);
    expect(payload).toMatchObject({ space: "default", name: "希望岛", width: 96, height: 96 });
    expect(S.computeIslandTownTargets(32)).toEqual({
      campfire: 1,
      shelter: 4,
      storehouse: 1,
      workshop: 0,
      total: 6,
    });
  });

  it("builds the scenario content payload additively without changing default content", async () => {
    const defaultS = await loadSurvival();
    const defaultContent = defaultS.buildContentPayload();
    expect("buildings" in defaultContent).toBe(false);
    expect("scenario" in defaultContent).toBe(false);

    const S = await loadScenario();
    const payload = S.buildIslandTownContentPayload();
    expect(payload.scenario).toEqual({
      id: "island-town",
      seed: 0x70a175,
      mapSize: 128,
      npcCount: 300,
      targets: { campfire: 5, shelter: 30, storehouse: 3, workshop: 4, total: 42 },
    });
    expect(payload.buildings.map((def) => def.kind)).toEqual([
      "campfire",
      "shelter",
      "storehouse",
      "workshop",
    ]);
    expect(payload.buildings.find((def) => def.kind === "campfire")).toMatchObject({
      label: "篝火",
      cost: { wood: 3, stone: 2 },
      workTicks: 120,
    });
    expect(payload.buildings.find((def) => def.kind === "shelter")).toMatchObject({
      cost: { wood: 5, stone: 1 },
      workTicks: 220,
      capacity: 10,
    });
    expect(payload.buildings.find((def) => def.kind === "storehouse")).toMatchObject({
      cost: { wood: 8, stone: 3 },
      workTicks: 300,
    });
    expect(payload.buildings.find((def) => def.kind === "workshop")).toMatchObject({
      cost: { wood: 10, stone: 4 },
      workTicks: 380,
    });
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);
  });
});

describe("island-town island map", () => {
  it("generates a deterministic 128x128 island with all biomes and a distinct layout", async () => {
    const S = await loadScenario();
    expect(S.MAP_WIDTH).toBe(128);
    expect(S.MAP_HEIGHT).toBe(128);
    expect(S.DEFAULT_AREA_SCALE).toBe(4);
    expect(S.SURVIVAL_MAP.width).toBe(128);
    expect(S.SURVIVAL_MAP.height).toBe(128);
    expect(S.SURVIVAL_MAP.tiles).toHaveLength(128 * 128);
    expect(S.SURVIVAL_MAP).toEqual(S.generateIslandTownMap(S.MAP_SEED, 128));
    expect(S.generateMap(S.MAP_SEED)).toEqual(S.SURVIVAL_MAP);

    const counts = [0, 0, 0, 0, 0];
    for (const tile of S.SURVIVAL_MAP.tiles) counts[tile] = (counts[tile] ?? 0) + 1;
    expect(counts[S.TILE_WATER]).toBeGreaterThan(4000);
    expect(counts[S.TILE_SAND]).toBeGreaterThan(500);
    expect(counts[S.TILE_GRASS]).toBeGreaterThan(500);
    expect(counts[S.TILE_FOREST]).toBeGreaterThan(500);
    expect(counts[S.TILE_ROCK]).toBeGreaterThan(200);
    for (let i = 0; i < 128; i += 1) {
      expect(S.tileAt(S.SURVIVAL_MAP, i, 0)).toBe(S.TILE_WATER);
      expect(S.tileAt(S.SURVIVAL_MAP, i, 127)).toBe(S.TILE_WATER);
      expect(S.tileAt(S.SURVIVAL_MAP, 0, i)).toBe(S.TILE_WATER);
      expect(S.tileAt(S.SURVIVAL_MAP, 127, i)).toBe(S.TILE_WATER);
    }
    // Central clearing is guaranteed grass land.
    expect(S.tileAt(S.SURVIVAL_MAP, 63, 63)).toBe(S.TILE_GRASS);
    expect(S.tileAt(S.SURVIVAL_MAP, 64, 64)).toBe(S.TILE_GRASS);

    const payload = S.buildMapPayload(S.DEFAULT_SPACE);
    expect(payload.name).toBe("希望岛");
    expect(payload.width).toBe(128);
    expect(payload.tiles).toHaveLength(128 * 128);
    expect(payload.floodable.length).toBeGreaterThan(0);
    expect(S.SURVIVAL_MAP.tiles).not.toEqual(S.generateIsletMap(S.ISLET_SEED).tiles);

    // Resource content scales with the 128x128 area (4x).
    expect(S.RESOURCE_DEFS.tree.count).toBe(140);
    expect(S.RESOURCE_DEFS.stone.count).toBe(48);
    expect(S.RESOURCE_DEFS.driftwood.count).toBe(48);
    expect(S.RESOURCE_DEFS.berry_bush.count).toBe(60);
    expect(S.RESOURCE_DEFS.iron_rock.count).toBe(24);
    expect(S.RESOURCE_DEFS.herb.count).toBe(40);
    expect(S.RESOURCE_SPAWN_SPECS.map((spec) => [spec.kind, spec.count])).toEqual([
      ["tree", 140],
      ["driftwood", 48],
      ["stone", 48],
      ["berry_bush", 60],
      ["iron_rock", 24],
      ["herb", 40],
    ]);

    // Portals, trader and spawn remain safe on the new map.
    const portals = S.getPortalSpawns();
    expect(portals).toHaveLength(2);
    for (const portal of portals) {
      const map = S.getSpaceMap(portal.sourceSpace)!;
      expect(
        S.isPositionSafeFromTide(map, portal.sourceX, portal.sourceY, S.PLAYER_RADIUS),
      ).toBe(true);
    }
    const trader = S.getTraderSpawn();
    expect(
      S.isPositionSafeFromTide(S.SURVIVAL_MAP, trader.x, trader.y, S.PLAYER_RADIUS),
    ).toBe(true);

    // Distinct from the original layout at the same seed and dimension.
    const legacy = await loadSurvival({
      SURVIVAL_WORLD_SCALE: "2",
      SURVIVAL_MAP_SEED: String(0x70a175),
    });
    expect(legacy.MAP_WIDTH).toBe(128);
    expect(legacy.SURVIVAL_MAP.tiles).not.toEqual(S.SURVIVAL_MAP.tiles);
  });

  it("spawns 300 deterministic spread villagers with roles and safe settlement", async () => {
    const S = await loadScenario();
    const serverA = makeScenarioServer(S, "spawn-a");
    const worldA = serverA.world;
    const worldEid = worldA.findByKind("world")[0]!;
    const settlement = worldA.getComponent(worldEid, S.Settlement)!;
    expect(settlement).toMatchObject({
      stock: { wood: 0, stone: 0 },
      buildings: { campfire: 0, shelter: 0, storehouse: 0, workshop: 0 },
      lastPlanTick: 0,
      startedTotal: 0,
      completedTotal: 0,
      founded: false,
    });
    expect(S.isPositionSafeFromTide(S.SURVIVAL_MAP, settlement.center.x, settlement.center.y)).toBe(
      true,
    );
    const spawn = S.playerSpawnPosition(S.SURVIVAL_MAP, 0);
    expect(
      Math.hypot(settlement.center.x - spawn.x, settlement.center.y - spawn.y),
    ).toBeGreaterThan(4);
    const traderEid = worldA.findByKind("trader")[0]!;
    const traderTransform = worldA.getTransform(traderEid)!;
    expect(
      Math.hypot(settlement.center.x - traderTransform.x, settlement.center.y - traderTransform.y),
    ).toBeGreaterThan(2.5);
    for (const portalEid of worldA.findByKind("portal")) {
      const portalTransform = worldA.getTransform(portalEid)!;
      if (portalTransform.space !== S.DEFAULT_SPACE) continue;
      expect(
        Math.hypot(
          settlement.center.x - portalTransform.x,
          settlement.center.y - portalTransform.y,
        ),
      ).toBeGreaterThan(2.5);
    }

    const villagerEids = worldA.query(S.Villager);
    expect(villagerEids).toHaveLength(300);
    const roles = { gatherer: 0, builder: 0, settler: 0 };
    const tiles = new Set<string>();
    const names = new Set<string>();
    const ids = new Set<string>();
    let maxCenterDistance = 0;
    const excluded = new Set<string>();
    excluded.add(S.tileKeyAtPosition(settlement.center.x, settlement.center.y));
    for (const eid of [...worldA.findByKind("trader"), ...worldA.findByKind("portal")]) {
      const t = worldA.getTransform(eid)!;
      if (t.space === S.DEFAULT_SPACE) excluded.add(S.tileKeyAtPosition(t.x, t.y));
    }
    for (const resourceEid of worldA.query(S.ResourceNode)) {
      const t = worldA.getTransform(resourceEid)!;
      if (t.space === S.DEFAULT_SPACE) excluded.add(S.tileKeyAtPosition(t.x, t.y));
    }
    for (const eid of villagerEids) {
      expect(worldA.getKind(eid)).toBe("villager");
      const transform = worldA.getTransform(eid)!;
      expect(transform.space).toBe(S.DEFAULT_SPACE);
      expect(S.isPositionSafeFromTide(S.SURVIVAL_MAP, transform.x, transform.y, S.PLAYER_RADIUS)).toBe(
        true,
      );
      expect(S.tileAtPosition(S.SURVIVAL_MAP, transform.x, transform.y)).not.toBe(S.TILE_WATER);
      const key = S.tileKeyAtPosition(transform.x, transform.y);
      expect(tiles.has(key)).toBe(false);
      tiles.add(key);
      expect(excluded.has(key)).toBe(false);
      maxCenterDistance = Math.max(
        maxCenterDistance,
        Math.hypot(transform.x - settlement.center.x, transform.y - settlement.center.y),
      );
      const villager = worldA.getComponent(eid, S.Villager)!;
      expect(villager.name).toMatch(/^岛民-\d{3}$/);
      expect(villager.id).toMatch(/^villager-\d{3}$/);
      expect(["gatherer", "builder", "settler"]).toContain(villager.role);
      expect(names.has(villager.name)).toBe(false);
      expect(ids.has(villager.id)).toBe(false);
      names.add(villager.name);
      ids.add(villager.id);
      roles[villager.role] += 1;
      // Scenario NPCs are pure town villagers: no player/survival components.
      expect(worldA.hasComponent(eid, S.PlayerInfo)).toBe(false);
      expect(worldA.hasComponent(eid, S.Inventory)).toBe(false);
      expect(worldA.hasComponent(eid, S.Needs)).toBe(false);
      expect(worldA.hasComponent(eid, S.Health)).toBe(false);
    }
    expect(roles).toEqual({ gatherer: 30, builder: 15, settler: 255 });
    // 300 random spawns span the whole island rather than clustering at center.
    expect(maxCenterDistance).toBeGreaterThan(25);

    // Deterministic across two fresh worlds, both at tick 0 and after stepping.
    const serverB = makeScenarioServer(S, "spawn-b");
    const worldB = serverB.world;
    expect(persistedScenarioSummary(worldB, S)).toEqual(persistedScenarioSummary(worldA, S));
    expect(worldB.entityCount()).toBe(worldA.entityCount());
    expect(worldSummary(worldB)).toEqual(worldSummary(worldA));

    for (let i = 0; i < 120; i += 1) serverA.step();
    for (let i = 0; i < 120; i += 1) serverB.step();
    expect(worldSummary(worldB)).toEqual(worldSummary(worldA));
    // Town already has activity but stays bounded.
    const stats = S.getIslandTownStats(worldA);
    expect(stats.stock.wood).toBeGreaterThanOrEqual(0);
    expect(stats.stock.stone).toBeGreaterThanOrEqual(0);
    expect(stats.startedTotal).toBeLessThanOrEqual(42);
  });

  it("runs 300 villagers comfortably under the per-tick budget", async () => {
    const S = await loadScenario();
    const server = makeScenarioServer(S, "perf");
    expect(server.world.query(S.Villager)).toHaveLength(300);
    const warmup = 20;
    for (let i = 0; i < warmup; i += 1) server.step();
    const measuredTicks = 200;
    const started = performance.now();
    for (let i = 0; i < measuredTicks; i += 1) server.step();
    const elapsedMs = performance.now() - started;
    const msPerTick = elapsedMs / measuredTicks;
    expect(Number.isFinite(msPerTick)).toBe(true);
    expect(msPerTick, `measured ${msPerTick.toFixed(3)} ms/tick`).toBeLessThan(10);
  });
});

describe("island-town NPC behavior and construction", () => {
  it("gathers materials, builds every target building and emits sparse events", async () => {
    const S = await loadScenario({
      SURVIVAL_TOWN_SEED: "24680",
      SURVIVAL_TOWN_MAP_SIZE: "64",
      SURVIVAL_TOWN_NPC_COUNT: "24",
    });
    const server = makeScenarioServer(S, "behavior");
    const conn = new CaptureConnection("behavior-player");
    const playerEid = joinPlayer(server, conn, "builder-observer");
    const world = server.world;
    const worldEid = world.findByKind("world")[0]!;
    const settlement0 = world.getComponent(worldEid, S.Settlement)!;
    const targets = S.computeIslandTownTargets(24);
    expect(targets).toEqual({
      campfire: 1,
      shelter: 3,
      storehouse: 1,
      workshop: 0,
      total: 5,
    });
    expect(settlement0.buildings).toEqual({
      campfire: 0,
      shelter: 0,
      storehouse: 0,
      workshop: 0,
    });

    const builderEids = world
      .query(S.Villager)
      .filter((eid) => world.getComponent(eid, S.Villager)!.role === "builder");
    const builderStart = builderEids.map((eid) => world.getTransform(eid)!);
    let sawGatherIncrease = false;
    let sawMaterialDeduction = false;
    let sawSiteProgress = false;
    let sawBuilderMove = false;
    let sawActiveSite = false;
    let sawDepletedNodeRespawnScheduled = false;
    let maxStarted = 0;
    let maxActive = 0;
    let completeTick = -1;
    let previousStock = { ...settlement0.stock };
    const trackedResourceNodes = world
      .query(S.ResourceNode)
      .filter((eid) => world.getTransform(eid)?.space === S.DEFAULT_SPACE);
    const previousNodeState = new Map<number, { remaining: number; respawnAtTick: number }>();
    for (const eid of trackedResourceNodes) {
      const node = world.getComponent(eid, S.ResourceNode)!;
      previousNodeState.set(eid, { remaining: node.remaining, respawnAtTick: node.respawnAtTick });
    }
    for (let tick = 1; tick <= 2600; tick += 1) {
      server.step();
      const settlement = world.getComponent(worldEid, S.Settlement)!;
      expect(settlement.stock.wood).toBeGreaterThanOrEqual(0);
      expect(settlement.stock.stone).toBeGreaterThanOrEqual(0);
      expect(settlement.startedTotal).toBeLessThanOrEqual(targets.total);
      if (
        settlement.stock.wood > previousStock.wood ||
        settlement.stock.stone > previousStock.stone
      ) {
        sawGatherIncrease = true;
      }
      if (
        settlement.stock.wood < previousStock.wood ||
        settlement.stock.stone < previousStock.stone
      ) {
        sawMaterialDeduction = true;
      }
      previousStock = { ...settlement.stock };
      maxStarted = Math.max(maxStarted, settlement.startedTotal);
      const siteEids = world.findByKind("construction-site");
      maxActive = Math.max(maxActive, siteEids.length);
      if (siteEids.length > 0) {
        sawActiveSite = true;
        expect(siteEids.length).toBeLessThanOrEqual(2);
        for (const siteEid of siteEids) {
          const site = world.getComponent(siteEid, S.ConstructionSite)!;
          expect(site.progress).toBeGreaterThanOrEqual(0);
          expect(site.progress).toBeLessThanOrEqual(site.required);
          if (site.progress > 0) sawSiteProgress = true;
          expect(site.id).toMatch(/^site-\d{3}$/);
        }
      }
      if (!sawBuilderMove) {
        for (let i = 0; i < builderEids.length; i += 1) {
          const t = world.getTransform(builderEids[i]!)!;
          if (Math.hypot(t.x - builderStart[i]!.x, t.y - builderStart[i]!.y) > 1) {
            sawBuilderMove = true;
            break;
          }
        }
      }
      for (const eid of trackedResourceNodes) {
        const node = world.getComponent(eid, S.ResourceNode);
        if (!node) continue;
        const previous = previousNodeState.get(eid);
        if (previous && node.remaining < previous.remaining) {
          if (node.remaining === 0) {
            const kind = world.getKind(eid) as keyof typeof S.RESOURCE_DEFS;
            expect(node.respawnAtTick).toBe(tick + S.RESOURCE_DEFS[kind].respawnTicks);
            sawDepletedNodeRespawnScheduled = true;
          } else {
            expect(node.respawnAtTick).toBe(0);
          }
        }
        previousNodeState.set(eid, {
          remaining: node.remaining,
          respawnAtTick: node.respawnAtTick,
        });
      }
      if (settlement.completedTotal >= targets.total) {
        completeTick = tick;
        break;
      }
    }
    expect(sawDepletedNodeRespawnScheduled).toBe(true);

    expect(completeTick).toBeGreaterThan(0);
    expect(sawGatherIncrease).toBe(true);
    expect(sawMaterialDeduction).toBe(true);
    expect(sawSiteProgress).toBe(true);
    expect(sawActiveSite).toBe(true);
    expect(sawBuilderMove).toBe(true);
    expect(maxStarted).toBe(targets.total);
    expect(maxActive).toBeLessThanOrEqual(2);

    const stats = S.getIslandTownStats(world);
    expect(stats.townComplete).toBe(true);
    expect(stats.buildings).toEqual({
      campfire: 1,
      shelter: 3,
      storehouse: 1,
      workshop: 0,
    });
    expect(stats.startedTotal).toBe(targets.total);
    expect(stats.completedTotal).toBe(targets.total);
    expect(stats.activeSites).toBe(0);
    expect(stats.stock.wood).toBeGreaterThanOrEqual(0);
    expect(stats.stock.stone).toBeGreaterThanOrEqual(0);
    expect(world.findByKind("construction-site")).toHaveLength(0);
    expect(world.findByKind("campfire")).toHaveLength(1);
    expect(world.findByKind("shelter")).toHaveLength(3);
    expect(world.findByKind("storehouse")).toHaveLength(1);
    expect(world.findByKind("workshop")).toHaveLength(0);

    // Completed buildings are real transformed entities on safe land.
    for (const kind of ["campfire", "shelter", "storehouse"] as const) {
      for (const eid of world.findByKind(kind)) {
        const transform = world.getTransform(eid)!;
        expect(transform.space).toBe(S.DEFAULT_SPACE);
        expect(
          S.isPositionSafeFromTide(S.SURVIVAL_MAP, transform.x, transform.y, S.PLAYER_RADIUS),
        ).toBe(true);
      }
    }

    // NPC campfire is lit and warms the player through existing needsSystem.
    const campfireEid = world.findByKind("campfire")[0]!;
    const campfire = world.getComponent(campfireEid, S.Campfire);
    expect(campfire).toBeDefined();
    expect(campfire!.lit).toBe(true);
    expect(campfire!.fuelTicks).toBeGreaterThan(0);
    const campfireTransform = world.getTransform(campfireEid)!;
    world.updateTransform(playerEid, { x: campfireTransform.x, y: campfireTransform.y });
    server.step();
    expect(world.getComponent(playerEid, S.Status)?.nearFire).toBe(true);

    // Post-completion: settlement stays bounded, no further sites/buildings.
    const entitiesAfterComplete = world.entityCount();
    const buildingsAfterComplete = stats.buildings;
    for (let i = 0; i < 120; i += 1) server.step();
    const after = S.getIslandTownStats(world);
    expect(after.buildings).toEqual(buildingsAfterComplete);
    expect(after.startedTotal).toBe(targets.total);
    expect(after.activeSites).toBe(0);
    expect(after.stock.wood).toBeGreaterThanOrEqual(0);
    expect(after.stock.stone).toBeGreaterThanOrEqual(0);
    expect(world.findByKind("construction-site")).toHaveLength(0);
    // Only wildlife count may drift after completion; no building spam.
    expect(world.entityCount()).toBeLessThanOrEqual(entitiesAfterComplete + 4);
    expect(world.query(S.Villager)).toHaveLength(24);

    // Events: plain JSON payloads, sparse and exactly once per site transition.
    const events = conn.events();
    const founded = events.filter((event) => event.name === "settlement-founded");
    expect(founded).toHaveLength(1);
    expect(founded[0]!.payload).toMatchObject({
      x: settlement0.center.x,
      y: settlement0.center.y,
      npcCount: 24,
    });
    expect(founded[0]!.payload.targets).toEqual({
      campfire: 1,
      shelter: 3,
      storehouse: 1,
      workshop: 0,
    });
    const startedEvents = events.filter((event) => event.name === "construction-started");
    const completedEvents = events.filter((event) => event.name === "construction-completed");
    expect(startedEvents).toHaveLength(targets.total);
    expect(completedEvents).toHaveLength(targets.total);
    for (const event of startedEvents) {
      expect(event.payload).toMatchObject({
        entityId: expect.any(Number),
        id: expect.stringMatching(/^site-\d{3}$/),
        kind: expect.any(String),
        x: expect.any(Number),
        y: expect.any(Number),
        required: expect.any(Number),
        startedTick: expect.any(Number),
      });
      expect(JSON.parse(JSON.stringify(event.payload))).toEqual(event.payload);
    }
    for (const event of completedEvents) {
      expect(event.payload).toMatchObject({
        entityId: expect.any(Number),
        siteEntityId: expect.any(Number),
        siteId: expect.stringMatching(/^site-\d{3}$/),
        kind: expect.any(String),
        x: expect.any(Number),
        y: expect.any(Number),
      });
      expect(JSON.parse(JSON.stringify(event.payload))).toEqual(event.payload);
      // Final building entity sits at the same transform as the old site.
      expect(world.hasEntity(event.payload.entityId)).toBe(true);
      expect(world.getKind(event.payload.entityId)).toBe(event.payload.kind);
      expect(world.getTransform(event.payload.entityId)).toEqual({
        x: event.payload.x,
        y: event.payload.y,
        space: S.DEFAULT_SPACE,
      });
    }
    // Join events carry the scenario map and additive building content.
    const mapEvent = events.find((event) => event.name === "map");
    expect(mapEvent?.payload).toMatchObject({
      space: S.DEFAULT_SPACE,
      name: "希望岛",
      width: 64,
      height: 64,
    });
    const contentEvent = events.find((event) => event.name === "content");
    expect(contentEvent?.payload?.scenario?.id).toBe("island-town");
    expect(contentEvent?.payload?.buildings).toHaveLength(4);
    // No gather event spam from NPCs.
    expect(events.some((event) => event.name === "gather")).toBe(false);
  });

  it("completes the default 300-NPC town within 2 game days with deterministic continuation", async () => {
    const S = await loadScenario();
    const server = makeScenarioServer(S, "default-300");
    const world = server.world;
    const worldEid = world.findByKind("world")[0]!;
    const worldIdsA = world.entityIds();
    expect(worldIdsA.length).toBeGreaterThan(700);
    let completeTick = -1;
    for (let tick = 1; tick <= 2400; tick += 1) {
      server.step();
      const settlement = world.getComponent(worldEid, S.Settlement)!;
      if (settlement.completedTotal >= 42) {
        completeTick = tick;
        break;
      }
    }
    expect(completeTick).toBeGreaterThan(0);
    expect(completeTick).toBeLessThanOrEqual(2400);
    const stats = S.getIslandTownStats(world);
    expect(stats.townComplete).toBe(true);
    expect(stats.buildings).toEqual({
      campfire: 5,
      shelter: 30,
      storehouse: 3,
      workshop: 4,
    });
    expect(stats.stock.wood).toBeGreaterThanOrEqual(0);
    expect(stats.stock.stone).toBeGreaterThanOrEqual(0);
    // Settlers gathered into the town rings and nobody stands in water.
    const center = world.getComponent(worldEid, S.Settlement)!.center;
    let outsideTownRing = 0;
    for (const eid of world.query(S.Villager)) {
      const transform = world.getTransform(eid)!;
      expect(
        S.isPositionWalkable(S.SURVIVAL_MAP, transform.x, transform.y, S.PLAYER_RADIUS),
      ).toBe(true);
      expect(
        S.isPositionSafeFromTide(S.SURVIVAL_MAP, transform.x, transform.y, S.PLAYER_RADIUS),
      ).toBe(true);
      const villager = world.getComponent(eid, S.Villager)!;
      if (villager.role === "settler") {
        const distance = Math.hypot(transform.x - center.x, transform.y - center.y);
        if (distance > 28) outsideTownRing += 1;
      }
    }
    expect(outsideTownRing).toBe(0);
  });
});

describe("island-town snapshot, restore and offline", () => {
  it("saves scenario metadata, restores deterministically, continues building and freezes offline", async () => {
    const S = await loadScenario({
      SURVIVAL_TOWN_SEED: "13579",
      SURVIVAL_TOWN_MAP_SIZE: "64",
      SURVIVAL_TOWN_NPC_COUNT: "24",
    });
    const store = new MemoryWorldStore();
    const host1 = await WorldHost.create({
      server: {
        game: S.survivalGame,
        worldId: "island-town-snap",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    const world1 = host1.server.world;
    const worldEid1 = world1.findByKind("world")[0]!;
    // Step until mid-build: at least 2 completed buildings (including an
    // empty-component storehouse/shelter), an active site with progress, and
    // at least one started site pending.
    let midTick = 0;
    for (let tick = 1; tick <= 1400; tick += 1) {
      host1.step();
      const settlement = world1.getComponent(worldEid1, S.Settlement)!;
      const active = world1.findByKind("construction-site");
      const hasProgress = active.some(
        (eid) => (world1.getComponent(eid, S.ConstructionSite)?.progress ?? 0) > 0,
      );
      if (settlement.completedTotal >= 2 && settlement.startedTotal >= 3 && hasProgress) {
        midTick = tick;
        break;
      }
    }
    expect(midTick).toBeGreaterThan(0);
    const savedTick = host1.tick;
    const savedSummary = persistedScenarioSummary(world1, S);
    const savedSettlement = JSON.parse(
      JSON.stringify(world1.getComponent(worldEid1, S.Settlement)),
    );
    const savedSiteProgress = new Map(
      world1
        .findByKind("construction-site")
        .map((eid) => [eid, world1.getComponent(eid, S.ConstructionSite)?.progress ?? 0]),
    );
    await host1.saveNow();

    const snapshot = await store.load("island-town-snap");
    expect(snapshot).not.toBeNull();
    expect(snapshot!.gameId).toBe("survival-island-town");
    expect(snapshot!.gameState).toEqual({
      scenario: "island-town",
      seed: 13579,
      mapSize: 64,
      npcCount: 24,
      worldScale: S.WORLD_SCALE,
      isletSeed: S.ISLET_SEED,
      isletWidth: S.ISLET_WIDTH,
      isletHeight: S.ISLET_HEIGHT,
    });
    expect(snapshot!.entities.length).toBe(world1.entityIds().length);

    // Same-config restore on a fresh host/game instance preserves every
    // persisted villager, settlement, site and building.
    const store2 = new MemoryWorldStore();
    await store2.save(snapshot!);
    const host2 = await WorldHost.create({
      server: {
        game: S.createIslandTownGame(),
        worldId: "island-town-snap",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store: store2,
      logger: silentLogger(),
    });
    expect(host2.tick).toBe(savedTick);
    const world2 = host2.server.world;
    expect(persistedScenarioSummary(world2, S)).toEqual(savedSummary);
    expect(world2.getComponent(world2.findByKind("world")[0]!, S.Settlement)).toEqual(
      savedSettlement,
    );
    expect(world2.query(S.Villager)).toHaveLength(24);
    // Non-campfire (component-less) building entities survive the snapshot.
    expect(world2.findByKind("storehouse").length + world2.findByKind("shelter").length).toBeGreaterThanOrEqual(
      1,
    );
    expect(world2.findByKind("campfire").length).toBeGreaterThanOrEqual(1);

    // Two independent restores continue deterministically from the snapshot.
    const store3 = new MemoryWorldStore();
    await store3.save(snapshot!);
    const host3 = await WorldHost.create({
      server: {
        game: S.createIslandTownGame(),
        worldId: "island-town-snap",
        tickRate: 20,
        viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
        logger: silentLogger(),
      },
      store: store3,
      logger: silentLogger(),
    });
    for (let i = 0; i < 350; i += 1) host3.step();
    for (let i = 0; i < 350; i += 1) host2.step();
    expect(worldSummary(host2.server.world)).toEqual(worldSummary(host3.server.world));
    const restoredStats = S.getIslandTownStats(world2);
    const savedCompleted =
      (savedSettlement as SettlementType | undefined)?.completedTotal ?? 0;
    // Town continues to progress after restore (and eventually completes).
    expect(
      restoredStats.completedTotal > savedCompleted ||
        restoredStats.startedTotal > savedSettlement.startedTotal,
    ).toBe(true);
    for (let i = 0; i < 2200 && !S.getIslandTownStats(world2).townComplete; i += 1) {
      host2.step();
    }
    expect(S.getIslandTownStats(world2).townComplete).toBe(true);

    // Offline restore freezes scenario construction/villagers/stock while base
    // survival systems (clock, resources, ecology) still advance. No events.
    const storeOffline = new MemoryWorldStore();
    const offlineSnapshot = JSON.parse(JSON.stringify(snapshot));
    offlineSnapshot.savedAt = 1_000_000;
    await storeOffline.save(offlineSnapshot);
    const makeOfflineHost = async () =>
      WorldHost.create({
        server: {
          game: S.createIslandTownGame(),
          worldId: "island-town-snap",
          tickRate: 20,
          viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
          logger: silentLogger(),
        },
        store: storeOffline,
        logger: silentLogger(),
        offlineProgress: { now: () => 1_020_000, maxOfflineMs: 60_000 },
      });
    const offlineHostA = await makeOfflineHost();
    const offlineHostB = await makeOfflineHost();
    // 20_000 ms / 50 ms per tick = 400 offline ticks.
    expect(offlineHostA.tick).toBe(savedTick + 400);
    expect(offlineHostB.tick).toBe(savedTick + 400);
    const offlineWorldA = offlineHostA.server.world;
    const offlineWorldB = offlineHostB.server.world;
    const offlineSettlementA = offlineWorldA.getComponent(
      offlineWorldA.findByKind("world")[0]!,
      S.Settlement,
    );
    expect(offlineSettlementA).toEqual(savedSettlement);
    const offlineSummary = persistedScenarioSummary(offlineWorldA, S);
    expect(offlineSummary).toEqual(savedSummary);
    expect(persistedScenarioSummary(offlineWorldB, S)).toEqual(offlineSummary);
    // Base clock advanced offline.
    const clock = offlineWorldA.getComponent(
      offlineWorldA.findByKind("world")[0]!,
      S.WorldClock,
    );
    expect(clock?.day).toBe(Math.floor((savedTick + 400) / S.DAY_LENGTH_TICKS) + 1);
    // Town resumes after the offline jump (active site progress advances).
    for (let i = 0; i < 120; i += 1) offlineHostA.step();
    for (let i = 0; i < 120; i += 1) offlineHostB.step();
    expect(worldSummary(offlineWorldB)).toEqual(worldSummary(offlineWorldA));
    const resumed = S.getIslandTownStats(offlineWorldA);
    let advanced = false;
    for (const [eid, progress] of savedSiteProgress) {
      if (!offlineWorldA.hasEntity(eid)) {
        // A site may have completed during the resumed ticks.
        advanced = true;
        break;
      }
      const now = offlineWorldA.getComponent(eid, S.ConstructionSite)?.progress ?? 0;
      if (now > progress) advanced = true;
    }
    expect(
      advanced ||
        resumed.completedTotal > savedSettlement.completedTotal ||
        resumed.startedTotal > savedSettlement.startedTotal,
    ).toBe(true);
  });

  it("rejects snapshot state with mismatched scenario config or shape", async () => {
    const S = await loadScenario({
      SURVIVAL_TOWN_SEED: "555",
      SURVIVAL_TOWN_MAP_SIZE: "64",
      SURVIVAL_TOWN_NPC_COUNT: "16",
    });
    const server = makeScenarioServer(S, "restore-fail");
    const world = server.world;
    const game = S.survivalGame;
    expect(game.saveState?.(world)).toEqual({
      scenario: "island-town",
      seed: 555,
      mapSize: 64,
      npcCount: 16,
      worldScale: S.WORLD_SCALE,
      isletSeed: S.ISLET_SEED,
      isletWidth: S.ISLET_WIDTH,
      isletHeight: S.ISLET_HEIGHT,
    });
    const baseState = game.saveState?.(world) as Record<string, unknown>;
    for (const bad of [
      { scenario: "island-town", seed: 556, mapSize: 64, npcCount: 16 },
      { scenario: "island-town", seed: 555, mapSize: 96, npcCount: 16 },
      { scenario: "island-town", seed: 555, mapSize: 64, npcCount: 17 },
      { scenario: "other", seed: 555, mapSize: 64, npcCount: 16 },
      { ...baseState, worldScale: Number(baseState.worldScale) + 1 },
      { ...baseState, isletSeed: Number(baseState.isletSeed) + 1 },
      { ...baseState, isletWidth: Number(baseState.isletWidth) + 2 },
      { ...baseState, isletHeight: Number(baseState.isletHeight) + 2 },
      null,
      "bad",
      {},
    ]) {
      expect(() => game.restoreState?.(world, bad)).toThrow();
    }

    // End-to-end: snapshot saved under one config fails to load under another
    // even though the scenario game id matches.
    const store = new MemoryWorldStore();
    const host = await WorldHost.create({
      server: {
        game: S.survivalGame,
        worldId: "island-town-mismatch",
        tickRate: 20,
        viewRadius: 192,
        logger: silentLogger(),
      },
      store,
      logger: silentLogger(),
    });
    host.step();
    await host.saveNow();
    const snapshot = await store.load("island-town-mismatch");
    expect(snapshot?.gameState).toEqual({
      scenario: "island-town",
      seed: 555,
      mapSize: 64,
      npcCount: 16,
      worldScale: S.WORLD_SCALE,
      isletSeed: S.ISLET_SEED,
      isletWidth: S.ISLET_WIDTH,
      isletHeight: S.ISLET_HEIGHT,
    });

    const mismatched = await loadScenario({
      SURVIVAL_TOWN_SEED: "556",
      SURVIVAL_TOWN_MAP_SIZE: "64",
      SURVIVAL_TOWN_NPC_COUNT: "16",
    });
    await expect(
      WorldHost.create({
        server: {
          game: mismatched.survivalGame,
          worldId: "island-town-mismatch",
          tickRate: 20,
          viewRadius: 192,
          logger: silentLogger(),
        },
        store,
        logger: silentLogger(),
      }),
    ).rejects.toThrow(/config mismatch/);

    const mismatchedSize = await loadScenario({
      SURVIVAL_TOWN_SEED: "555",
      SURVIVAL_TOWN_MAP_SIZE: "96",
      SURVIVAL_TOWN_NPC_COUNT: "16",
    });
    await expect(
      WorldHost.create({
        server: {
          game: mismatchedSize.survivalGame,
          worldId: "island-town-mismatch",
          tickRate: 20,
          viewRadius: 192,
          logger: silentLogger(),
        },
        store,
        logger: silentLogger(),
      }),
    ).rejects.toThrow(/config mismatch/);

    const mismatchedNpcs = await loadScenario({
      SURVIVAL_TOWN_SEED: "555",
      SURVIVAL_TOWN_MAP_SIZE: "64",
      SURVIVAL_TOWN_NPC_COUNT: "17",
    });
    await expect(
      WorldHost.create({
        server: {
          game: mismatchedNpcs.survivalGame,
          worldId: "island-town-mismatch",
          tickRate: 20,
          viewRadius: 192,
          logger: silentLogger(),
        },
        store,
        logger: silentLogger(),
      }),
    ).rejects.toThrow(/config mismatch/);
  });
});
