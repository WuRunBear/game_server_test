import { describe, expect, it } from "vitest";
import {
  ALL_COMPONENTS,
  Achievements,
  ActionCooldowns,
  BOAR_COUNT,
  buildContentPayload,
  buildMapPayload,
  Campfire,
  Chest,
  Corpse,
  Crop,
  Dead,
  Ecology,
  EnemyBrain,
  Equipment,
  findSpawnTile,
  Factions,
  generateMap,
  getTradeOffer,
  hasWaterWithin,
  Health,
  HuntCycle,
  Intent,
  Inventory,
  isPositionWalkable,
  isTileWalkable,
  isTradeOfferId,
  ITEMS,
  MAP_HEIGHT,
  MAP_SEED,
  MAP_WIDTH,
  moveWithCollision,
  Needs,
  nearestWaterDistance,
  planBoarSpawns,
  planResourceSpawns,
  PLAYER_RADIUS,
  playerSpawnOffset,
  playerSpawnPosition,
  PlayerInfo,
  Portal,
  QuestLog,
  RECIPES,
  RESOURCE_DEFS,
  RESOURCE_SPAWN_SPECS,
  ResourceNode,
  Season,
  SpawnPoint,
  spawnCenter,
  Status,
  SURVIVAL_MAP,
  survivalCommands,
  survivalGame,
  Tide,
  TILE_FOREST,
  TILE_GRASS,
  TILE_ROCK,
  TILE_SAND,
  TILE_WATER,
  tileAt,
  tileAtPosition,
  tileKeyAtPosition,
  TRADE_RANGE,
  TRADER_NAME,
  TRADER_SPAWN,
  TRADES,
  Trader,
  Weather,
  WorldClock,
  type IslandMap,
  type TileType,
} from "../../games/survival/index.js";
import { createEmptyInventory, addItem, consumeInputs, countItem, removeItem } from "../../games/survival/inventory.js";

function fixtureMap(rows: number[][]): IslandMap {
  const width = rows[0]!.length;
  const height = rows.length;
  const tiles: TileType[] = [];
  for (const row of rows) {
    for (const value of row) tiles.push(value as TileType);
  }
  return { width, height, tiles };
}

describe("survival map", () => {
  it("is deterministic and has the expected dimensions and biomes", () => {
    const mapA = generateMap(MAP_SEED);
    const mapB = generateMap(MAP_SEED);
    expect(mapA.width).toBe(64);
    expect(mapA.height).toBe(64);
    expect(mapA.tiles).toHaveLength(64 * 64);
    expect(mapA.tiles).toEqual(mapB.tiles);
    expect(mapA).toEqual(SURVIVAL_MAP);

    const payloadA = buildMapPayload();
    const payloadB = buildMapPayload();
    expect(payloadA).toEqual(payloadB);
    expect(payloadA.width).toBe(MAP_WIDTH);
    expect(payloadA.height).toBe(MAP_HEIGHT);
    expect(payloadA.tiles).toHaveLength(MAP_WIDTH * MAP_HEIGHT);
    expect(payloadA.biomes).toEqual({
      "0": "water",
      "1": "sand",
      "2": "grass",
      "3": "forest",
      "4": "rock",
    });
    // Payload arrays are fresh copies, not shared mutable references.
    payloadA.tiles[0] = 999;
    expect(payloadA.tiles[0]).not.toBe(SURVIVAL_MAP.tiles[0]);
  });

  it("has a sensible island layout with water border and all biomes", () => {
    const counts = [0, 0, 0, 0, 0];
    for (const tile of SURVIVAL_MAP.tiles) counts[tile] = (counts[tile] ?? 0) + 1;
    expect(counts[TILE_WATER]).toBeGreaterThan(1000);
    expect(counts[TILE_SAND]).toBeGreaterThan(200);
    expect(counts[TILE_GRASS]).toBeGreaterThan(200);
    expect(counts[TILE_FOREST]).toBeGreaterThan(300);
    expect(counts[TILE_ROCK]).toBeGreaterThan(100);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(64 * 64);

    // Entire outer border is water.
    for (let i = 0; i < 64; i += 1) {
      expect(tileAt(SURVIVAL_MAP, i, 0)).toBe(TILE_WATER);
      expect(tileAt(SURVIVAL_MAP, i, 63)).toBe(TILE_WATER);
      expect(tileAt(SURVIVAL_MAP, 0, i)).toBe(TILE_WATER);
      expect(tileAt(SURVIVAL_MAP, 63, i)).toBe(TILE_WATER);
    }
    expect(tileAt(SURVIVAL_MAP, -1, 10)).toBe(TILE_WATER);
    expect(tileAt(SURVIVAL_MAP, 64, 10)).toBe(TILE_WATER);
  });

  it("spawns on walkable land near the center with distinct walkable player offsets", () => {
    const spawnTile = findSpawnTile(SURVIVAL_MAP, 32, 32);
    expect(spawnTile).toEqual({ tx: 32, ty: 32 });
    expect(isTileWalkable(SURVIVAL_MAP, spawnTile.tx, spawnTile.ty)).toBe(true);
    const center = spawnCenter(SURVIVAL_MAP);
    expect(center).toEqual({ x: 32.5, y: 32.5 });

    const seen = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const offset = playerSpawnOffset(i);
      expect(Number.isInteger(offset.x)).toBe(true);
      expect(Number.isInteger(offset.y)).toBe(true);
      const pos = playerSpawnPosition(SURVIVAL_MAP, i);
      expect(isPositionWalkable(SURVIVAL_MAP, pos.x, pos.y, PLAYER_RADIUS)).toBe(true);
      expect(tileAtPosition(SURVIVAL_MAP, pos.x, pos.y)).not.toBe(TILE_WATER);
      const key = `${pos.x},${pos.y}`;
      if (i < 9) expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
    expect(playerSpawnPosition(SURVIVAL_MAP, 0)).not.toEqual(
      playerSpawnPosition(SURVIVAL_MAP, 1),
    );
  });

  it("plans deterministic resources on matching biome tiles without duplicates", () => {
    const spawns = planResourceSpawns(SURVIVAL_MAP, RESOURCE_SPAWN_SPECS);
    const again = planResourceSpawns(SURVIVAL_MAP, RESOURCE_SPAWN_SPECS);
    expect(spawns).toEqual(again);

    const byKind: Record<string, number> = {};
    const tiles = new Set<string>();
    for (const spawn of spawns) {
      byKind[spawn.kind] = (byKind[spawn.kind] ?? 0) + 1;
      const tx = Math.floor(spawn.x);
      const ty = Math.floor(spawn.y);
      const key = tileKeyAtPosition(spawn.x, spawn.y);
      expect(tiles.has(key)).toBe(false);
      tiles.add(key);
      expect(isTileWalkable(SURVIVAL_MAP, tx, ty)).toBe(true);
      const tile = tileAt(SURVIVAL_MAP, tx, ty);
      if (spawn.kind === "tree") {
        expect(tile).toBe(TILE_FOREST);
      } else if (spawn.kind === "stone") {
        expect(tile).toBe(TILE_ROCK);
      } else if (spawn.kind === "driftwood") {
        expect(tile).toBe(TILE_SAND);
      } else if (spawn.kind === "berry_bush") {
        expect([TILE_GRASS, TILE_FOREST]).toContain(tile);
      } else if (spawn.kind === "iron_rock") {
        expect(tile).toBe(TILE_ROCK);
      } else if (spawn.kind === "herb") {
        expect(tile).toBe(TILE_GRASS);
      } else {
        throw new Error(`unexpected resource kind ${spawn.kind}`);
      }
      // Placed at a tile center.
      expect(spawn.x).toBe(tx + 0.5);
      expect(spawn.y).toBe(ty + 0.5);
    }
    expect(byKind).toEqual({
      tree: 35,
      driftwood: 12,
      stone: 12,
      berry_bush: 15,
      iron_rock: 6,
      herb: 10,
    });
  });

  it("plans boars deterministically on grass/forest away from spawn", () => {
    const spawns = planBoarSpawns(SURVIVAL_MAP, BOAR_COUNT);
    expect(spawns).toEqual(planBoarSpawns(SURVIVAL_MAP, BOAR_COUNT));
    expect(spawns).toHaveLength(6);
    const center = spawnCenter(SURVIVAL_MAP);
    const tiles = new Set<string>();
    for (const spawn of spawns) {
      const tile = tileAtPosition(SURVIVAL_MAP, spawn.x, spawn.y);
      expect([TILE_GRASS, TILE_FOREST]).toContain(tile);
      expect(isTileWalkable(SURVIVAL_MAP, Math.floor(spawn.x), Math.floor(spawn.y))).toBe(true);
      expect(Math.hypot(spawn.x - center.x, spawn.y - center.y)).toBeGreaterThanOrEqual(12);
      const key = tileKeyAtPosition(spawn.x, spawn.y);
      expect(tiles.has(key)).toBe(false);
      tiles.add(key);
    }
  });

  it("handles grid collision, sliding and bounds clamping", () => {
    // 5x5 island with a single water hole at (2,2).
    const holeMap = fixtureMap([
      [0, 0, 0, 0, 0],
      [0, 2, 2, 2, 0],
      [0, 2, 0, 2, 0],
      [0, 2, 2, 2, 0],
      [0, 0, 0, 0, 0],
    ]);
    expect(isPositionWalkable(holeMap, 1.5, 2.5, 0.3)).toBe(true);
    expect(isPositionWalkable(holeMap, 2.5, 2.5, 0.3)).toBe(false);

    // Moving straight into water stays put.
    const blocked = moveWithCollision(holeMap, 1.5, 2.5, 0.6, 0, 0.3);
    expect(blocked).toEqual({ x: 1.5, y: 2.5 });

    // Diagonal into the water corner slides along X first.
    const slideX = moveWithCollision(holeMap, 1.5, 1.5, 0.5, 0.5, 0.3);
    expect(slideX.x).toBeCloseTo(2.0, 5);
    expect(slideX.y).toBeCloseTo(1.5, 5);
    expect(isPositionWalkable(holeMap, slideX.x, slideX.y, 0.3)).toBe(true);

    // Fixture where X-only is blocked but Y-only is free.
    const yMap = fixtureMap([
      [0, 0, 0, 0, 0],
      [0, 2, 0, 2, 0],
      [0, 2, 2, 2, 0],
      [0, 2, 2, 2, 0],
      [0, 0, 0, 0, 0],
    ]);
    const slideY = moveWithCollision(yMap, 1.5, 1.5, 0.5, 0.5, 0.3);
    expect(slideY.x).toBeCloseTo(1.5, 5);
    expect(slideY.y).toBeCloseTo(2.0, 5);

    // Bounds clamp on the real map.
    const clamped = moveWithCollision(SURVIVAL_MAP, 100, 100, 0, 0, PLAYER_RADIUS);
    expect(clamped.x).toBeLessThanOrEqual(MAP_WIDTH);
    expect(clamped.y).toBeLessThanOrEqual(MAP_HEIGHT);
    expect(clamped.x).toBeGreaterThanOrEqual(0);
    expect(clamped.y).toBeGreaterThanOrEqual(0);
  });

  it("never walks into water on the real map and finds water distance", () => {
    // Find a land tile adjacent to water.
    let shore: { tx: number; ty: number; wx: number; wy: number } | null = null;
    for (let ty = 1; ty < 63 && shore === null; ty += 1) {
      for (let tx = 1; tx < 63 && shore === null; tx += 1) {
        if (!isTileWalkable(SURVIVAL_MAP, tx, ty)) continue;
        const dirs = [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ];
        for (const [dx, dy] of dirs) {
          if (!isTileWalkable(SURVIVAL_MAP, tx + dx!, ty + dy!)) {
            shore = { tx, ty, wx: tx + dx!, wy: ty + dy! };
            break;
          }
        }
      }
    }
    expect(shore).not.toBeNull();
    const s = shore!;
    const start = { x: s.tx + 0.5, y: s.ty + 0.5 };
    const dirX = Math.sign(s.wx - s.tx);
    const dirY = Math.sign(s.wy - s.ty);
    let pos = { ...start };
    for (let i = 0; i < 30; i += 1) {
      pos = moveWithCollision(SURVIVAL_MAP, pos.x, pos.y, dirX * 0.225, dirY * 0.225, 0.3);
      expect(tileAtPosition(SURVIVAL_MAP, pos.x, pos.y)).not.toBe(TILE_WATER);
      expect(isPositionWalkable(SURVIVAL_MAP, pos.x, pos.y, 0.3)).toBe(true);
    }
    // Cannot reach the water tile center.
    expect(tileAtPosition(SURVIVAL_MAP, pos.x, pos.y)).not.toBe(TILE_WATER);

    // Water lookup: deep center is far from water; shore tile is within 2.0.
    const center = spawnCenter(SURVIVAL_MAP);
    expect(nearestWaterDistance(SURVIVAL_MAP, center.x, center.y)).toBeGreaterThan(2);
    expect(hasWaterWithin(SURVIVAL_MAP, center.x, center.y, 2)).toBe(false);
    expect(hasWaterWithin(SURVIVAL_MAP, s.tx + 0.5, s.ty + 0.5, 2.0)).toBe(true);
    expect(hasWaterWithin(SURVIVAL_MAP, s.wx + 0.5, s.wy + 0.5, 2.0)).toBe(true);
  });
});

describe("survival content", () => {
  it("defines all items, recipes and resource tuning per spec", () => {
    expect(ITEMS.wood).toMatchObject({ label: "木头", stack: 20, kind: "material" });
    expect(ITEMS.stone).toMatchObject({ label: "石头", stack: 20, kind: "material" });
    expect(ITEMS.berry).toMatchObject({
      label: "浆果",
      stack: 10,
      kind: "food",
      hunger: 12,
      thirst: 4,
      spoilTicks: 600,
      spoilInto: "rotten",
    });
    expect(ITEMS.raw_meat).toMatchObject({
      label: "生肉",
      stack: 10,
      kind: "food",
      hunger: 18,
      health: -5,
      spoilTicks: 600,
      spoilInto: "rotten",
    });
    expect(ITEMS.cooked_meat).toMatchObject({
      label: "熟肉",
      stack: 10,
      kind: "food",
      hunger: 40,
      health: 10,
      spoilTicks: 1200,
      spoilInto: "rotten",
    });
    expect(ITEMS.rotten).toMatchObject({
      label: "腐肉",
      stack: 10,
      kind: "food",
      hunger: 4,
      health: -10,
    });
    expect(ITEMS.axe).toMatchObject({
      label: "斧头",
      stack: 1,
      kind: "tool",
      toolType: "axe",
      maxDurability: 80,
    });
    expect(ITEMS.spear).toMatchObject({
      label: "长矛",
      stack: 1,
      kind: "weapon",
      attack: 12,
      maxDurability: 50,
    });
    expect(ITEMS.raw_fish).toMatchObject({
      label: "生鱼",
      stack: 10,
      kind: "food",
      hunger: 15,
      health: -3,
      spoilTicks: 600,
      spoilInto: "rotten",
    });
    expect(ITEMS.cooked_fish).toMatchObject({
      label: "烤鱼",
      stack: 10,
      kind: "food",
      hunger: 35,
      health: 8,
      spoilTicks: 1200,
      spoilInto: "rotten",
    });
    expect(ITEMS.fishing_rod).toMatchObject({
      label: "鱼竿",
      stack: 1,
      kind: "tool",
      toolType: "fishing",
      maxDurability: 40,
    });
    expect(ITEMS.campfire).toMatchObject({
      label: "篝火",
      stack: 3,
      kind: "placeable",
      placeKind: "campfire",
    });
    expect(ITEMS.chest).toMatchObject({
      label: "箱子",
      stack: 5,
      kind: "placeable",
      placeKind: "chest",
    });
    expect(ITEMS.wall).toMatchObject({
      label: "木墙",
      stack: 10,
      kind: "placeable",
      placeKind: "wall",
    });
    expect(ITEMS.bed).toMatchObject({
      label: "简易床",
      stack: 1,
      kind: "placeable",
      placeKind: "bed",
    });
    expect(ITEMS.pickaxe).toMatchObject({
      label: "镐",
      stack: 1,
      kind: "tool",
      toolType: "pickaxe",
      maxDurability: 80,
    });
    expect(ITEMS.iron_ore).toMatchObject({
      label: "铁矿石",
      stack: 20,
      kind: "material",
    });
    expect(ITEMS.iron_ingot).toMatchObject({
      label: "铁锭",
      stack: 20,
      kind: "material",
    });
    expect(ITEMS.iron_axe).toMatchObject({
      label: "铁斧",
      stack: 1,
      kind: "tool",
      toolType: "axe",
      maxDurability: 200,
    });
    expect(ITEMS.iron_spear).toMatchObject({
      label: "铁矛",
      stack: 1,
      kind: "weapon",
      attack: 20,
      maxDurability: 120,
    });
    expect(ITEMS.herb).toMatchObject({
      label: "草药",
      stack: 10,
      kind: "food",
      health: 25,
    });
    expect(ITEMS.herb?.hunger).toBeUndefined();
    expect(ITEMS.herb?.thirst).toBeUndefined();
    expect(ITEMS.herb?.spoilTicks).toBeUndefined();
    expect(ITEMS.herb?.spoilInto).toBeUndefined();

    expect(RECIPES).toHaveLength(13);
    const recipe = (id: string) => RECIPES.find((r) => r.id === id);
    expect(recipe("axe")?.inputs).toEqual({ wood: 2, stone: 1 });
    expect(recipe("spear")?.inputs).toEqual({ wood: 2, stone: 1 });
    expect(recipe("campfire")?.inputs).toEqual({ wood: 3, stone: 2 });
    expect(recipe("cooked_meat")?.inputs).toEqual({ raw_meat: 1 });
    expect(recipe("cooked_meat")?.station).toBe("campfire");
    expect(recipe("fishing_rod")?.label).toBe("鱼竿");
    expect(recipe("fishing_rod")?.inputs).toEqual({ wood: 3, stone: 1 });
    expect(recipe("fishing_rod")?.station).toBeUndefined();
    expect(recipe("cooked_fish")?.label).toBe("烤鱼");
    expect(recipe("cooked_fish")?.inputs).toEqual({ raw_fish: 1 });
    expect(recipe("cooked_fish")?.station).toBe("campfire");
    expect(recipe("chest")?.label).toBe("箱子");
    expect(recipe("chest")?.inputs).toEqual({ wood: 4 });
    expect(recipe("wall")?.label).toBe("木墙");
    expect(recipe("wall")?.inputs).toEqual({ wood: 2 });
    expect(recipe("bed")?.label).toBe("简易床");
    expect(recipe("bed")?.inputs).toEqual({ wood: 4, berry: 2 });
    expect(recipe("axe")?.station).toBeUndefined();
    expect(recipe("axe")?.label).toBe("斧头");
    expect(recipe("pickaxe")).toMatchObject({
      label: "镐",
      inputs: { wood: 2, stone: 2 },
    });
    expect(recipe("pickaxe")?.station).toBeUndefined();
    expect(recipe("iron_ingot")).toMatchObject({
      label: "铁锭",
      inputs: { iron_ore: 1, wood: 1 },
      station: "campfire",
    });
    expect(recipe("iron_axe")).toMatchObject({
      label: "铁斧",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(recipe("iron_axe")?.station).toBeUndefined();
    expect(recipe("iron_spear")).toMatchObject({
      label: "铁矛",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(recipe("iron_spear")?.station).toBeUndefined();
    expect(recipe("herb")).toBeUndefined();

    expect(RESOURCE_DEFS.tree).toMatchObject({
      yields: "wood",
      max: 3,
      respawnTicks: 600,
      requiresTool: "axe",
    });
    expect(RESOURCE_DEFS.stone).toMatchObject({ yields: "stone", max: 2, respawnTicks: 400 });
    expect(RESOURCE_DEFS.driftwood).toMatchObject({
      yields: "wood",
      max: 2,
      respawnTicks: 300,
    });
    expect(RESOURCE_DEFS.berry_bush).toMatchObject({
      yields: "berry",
      max: 3,
      respawnTicks: 240,
    });
    expect(RESOURCE_DEFS.iron_rock).toMatchObject({
      label: "铁矿",
      yields: "iron_ore",
      max: 2,
      respawnTicks: 600,
      requiresTool: "pickaxe",
      biomes: [TILE_ROCK],
      count: 6,
    });
    expect(RESOURCE_DEFS.herb).toMatchObject({
      label: "草药",
      yields: "herb",
      max: 2,
      respawnTicks: 400,
      biomes: [TILE_GRASS],
      count: 10,
    });
    expect(RESOURCE_DEFS.herb.requiresTool).toBeUndefined();

    const payload = buildContentPayload();
    expect(payload.items.wood?.label).toBe("木头");
    expect(payload.items.cooked_meat?.label).toBe("熟肉");
    expect(payload.items.cooked_meat?.spoilTicks).toBe(1200);
    expect(payload.items.rotten).toMatchObject({ label: "腐肉", stack: 10, kind: "food" });
    expect(payload.items.axe?.maxDurability).toBe(80);
    expect(payload.items.spear?.maxDurability).toBe(50);
    expect(payload.items.fishing_rod).toMatchObject({
      label: "鱼竿",
      stack: 1,
      kind: "tool",
      toolType: "fishing",
      maxDurability: 40,
    });
    expect(payload.items.raw_fish).toMatchObject({
      label: "生鱼",
      stack: 10,
      kind: "food",
      hunger: 15,
      health: -3,
      spoilTicks: 600,
      spoilInto: "rotten",
    });
    expect(payload.items.cooked_fish).toMatchObject({
      label: "烤鱼",
      stack: 10,
      kind: "food",
      hunger: 35,
      health: 8,
      spoilTicks: 1200,
      spoilInto: "rotten",
    });
    expect(payload.items.chest).toMatchObject({
      label: "箱子",
      stack: 5,
      kind: "placeable",
      placeKind: "chest",
    });
    expect(payload.items.wall).toMatchObject({
      label: "木墙",
      stack: 10,
      kind: "placeable",
      placeKind: "wall",
    });
    expect(payload.items.bed).toMatchObject({
      label: "简易床",
      stack: 1,
      kind: "placeable",
      placeKind: "bed",
    });
    expect(payload.recipes.find((r) => r.id === "chest")?.inputs).toEqual({ wood: 4 });
    expect(payload.recipes.find((r) => r.id === "wall")?.inputs).toEqual({ wood: 2 });
    expect(payload.recipes.find((r) => r.id === "bed")?.inputs).toEqual({
      wood: 4,
      berry: 2,
    });
    expect(payload.recipes.find((r) => r.id === "cooked_meat")?.station).toBe("campfire");
    expect(payload.recipes.find((r) => r.id === "fishing_rod")?.inputs).toEqual({
      wood: 3,
      stone: 1,
    });
    expect(payload.recipes.find((r) => r.id === "fishing_rod")?.station).toBeUndefined();
    expect(payload.recipes.find((r) => r.id === "cooked_fish")?.inputs).toEqual({
      raw_fish: 1,
    });
    expect(payload.recipes.find((r) => r.id === "cooked_fish")?.station).toBe("campfire");
    expect(payload.items.pickaxe).toMatchObject({
      label: "镐",
      stack: 1,
      kind: "tool",
      toolType: "pickaxe",
      maxDurability: 80,
    });
    expect(payload.items.iron_ore).toMatchObject({
      label: "铁矿石",
      stack: 20,
      kind: "material",
    });
    expect(payload.items.iron_ingot).toMatchObject({
      label: "铁锭",
      stack: 20,
      kind: "material",
    });
    expect(payload.items.iron_axe).toMatchObject({
      label: "铁斧",
      stack: 1,
      kind: "tool",
      toolType: "axe",
      maxDurability: 200,
    });
    expect(payload.items.iron_spear).toMatchObject({
      label: "铁矛",
      stack: 1,
      kind: "weapon",
      attack: 20,
      maxDurability: 120,
    });
    expect(payload.items.herb).toMatchObject({
      label: "草药",
      stack: 10,
      kind: "food",
      health: 25,
    });
    expect(payload.recipes.find((r) => r.id === "pickaxe")).toMatchObject({
      label: "镐",
      inputs: { wood: 2, stone: 2 },
    });
    expect(payload.recipes.find((r) => r.id === "pickaxe")?.station).toBeUndefined();
    expect(payload.recipes.find((r) => r.id === "iron_ingot")).toMatchObject({
      label: "铁锭",
      inputs: { iron_ore: 1, wood: 1 },
      station: "campfire",
    });
    expect(payload.recipes.find((r) => r.id === "iron_axe")).toMatchObject({
      label: "铁斧",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(payload.recipes.find((r) => r.id === "iron_spear")).toMatchObject({
      label: "铁矛",
      inputs: { iron_ingot: 2, wood: 2 },
    });
    expect(payload.trades).toEqual([
      {
        id: "berry_for_wood",
        label: "3 浆果 → 2 木头",
        give: { itemId: "berry", count: 3 },
        get: { itemId: "wood", count: 2 },
      },
      {
        id: "herb_for_stone",
        label: "1 草药 → 2 石头",
        give: { itemId: "herb", count: 1 },
        get: { itemId: "stone", count: 2 },
      },
      {
        id: "fish_for_ingot",
        label: "2 生鱼 → 1 铁锭",
        give: { itemId: "raw_fish", count: 2 },
        get: { itemId: "iron_ingot", count: 1 },
      },
    ]);
    expect(TRADES).toEqual(payload.trades);
    expect(getTradeOffer("berry_for_wood")).toEqual(TRADES[0]);
    expect(getTradeOffer("herb_for_stone")).toEqual(TRADES[1]);
    expect(getTradeOffer("fish_for_ingot")).toEqual(TRADES[2]);
    expect(getTradeOffer("unknown")).toBeUndefined();
    expect(isTradeOfferId("berry_for_wood")).toBe(true);
    expect(isTradeOfferId("unknown")).toBe(false);
    expect(isTradeOfferId(undefined)).toBe(false);
    expect(TRADE_RANGE).toBe(2.5);
    expect(TRADER_NAME).toBe("流浪商人");
    expect(TRADER_SPAWN).toBeDefined();
    // Content trade payloads are fresh copies every call.
    const payloadAgain = buildContentPayload();
    expect(payloadAgain.trades).toEqual(payload.trades);
    payloadAgain.trades[0]!.give.count = 999;
    payloadAgain.trades[0]!.label = "mutated";
    expect(buildContentPayload().trades[0]).toEqual(TRADES[0]);
    expect(payload.trades[0]!.give.count).toBe(3);
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);
  });

  it("exposes a machine-readable command catalog for every survival command", () => {
    const payload = buildContentPayload();
    expect(Object.keys(payload.commands).sort()).toEqual(
      Object.keys(survivalCommands).sort(),
    );
    expect(Object.keys(payload.commands)).toHaveLength(19);
    for (const [name, entry] of Object.entries(payload.commands)) {
      expect(typeof entry.description, `${name} description`).toBe("string");
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.description).toMatch(/[\u4e00-\u9fff]/);
      if (entry.payload !== undefined) {
        expect(Object.keys(entry.payload).length).toBeGreaterThan(0);
        for (const hint of Object.values(entry.payload)) {
          expect(typeof hint).toBe("string");
          expect(hint.length).toBeGreaterThan(0);
        }
      }
    }
    expect(Object.keys(payload.commands.move!.payload ?? {}).sort()).toEqual(["dx", "dy"]);
    expect(Object.keys(payload.commands.gather!.payload ?? {})).toEqual(["target"]);
    expect(Object.keys(payload.commands.plant!.payload ?? {}).sort()).toEqual([
      "slot",
      "x",
      "y",
    ]);
    expect(Object.keys(payload.commands.store!.payload ?? {}).sort()).toEqual([
      "slot",
      "target",
    ]);
    expect(payload.commands.fish?.description).toMatch(/[\u4e00-\u9fff]/);
    expect(payload.commands.fish?.payload).toBeUndefined();
    expect(payload.commands.trade).toEqual({
      description: "在商人附近按报价以物易物",
      payload: { offerId: "string" },
    });
    expect(payload.commands.trade?.description).toMatch(/[\u4e00-\u9fff]/);
    expect(Object.keys(payload.commands.trade?.payload ?? {})).toEqual(["offerId"]);
    for (const name of [
      "sethome",
      "deconstruct",
      "drink",
      "attack",
      "refuel",
      "loot",
      "fish",
    ]) {
      expect(payload.commands[name]?.payload, `${name} has no payload hints`).toBeUndefined();
    }
    // Commands are fresh copies on every build.
    const again = buildContentPayload();
    expect(again.commands).toEqual(payload.commands);
    payload.commands.move!.payload!.dx = "mutated";
    expect(buildContentPayload().commands.move?.payload?.dx).toBe("number");
  });

  it("registers all components with the exact replication/persistence policies", () => {
    const policy = (name: string) => {
      const found = ALL_COMPONENTS.find((c) => c.name === name);
      expect(found, `component ${name} registered`).toBeDefined();
      return found!;
    };
    expect(policy("PlayerInfo")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Health")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Needs")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Inventory")).toMatchObject({ replicated: "owner", persist: true });
    expect(policy("Equipment")).toMatchObject({ replicated: true, persist: true });
    expect(policy("ResourceNode")).toMatchObject({ replicated: true, persist: true });
    expect(policy("WorldClock")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Weather")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Season")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Tide")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Crop")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Status")).toMatchObject({ replicated: true, persist: false });
    expect(policy("Campfire")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Corpse")).toMatchObject({ replicated: true, persist: true });
    expect(policy("HuntCycle")).toMatchObject({ replicated: false, persist: true });
    expect(policy("Ecology")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Intent")).toMatchObject({ replicated: false, persist: false });
    expect(policy("Dead")).toMatchObject({ replicated: false, persist: true });
    expect(policy("ActionCooldowns")).toMatchObject({ replicated: false, persist: false });
    expect(policy("EnemyBrain")).toMatchObject({ replicated: false, persist: false });
    expect(policy("Chest")).toMatchObject({ replicated: true, persist: true });
    expect(policy("SpawnPoint")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Portal")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Trader")).toMatchObject({ replicated: true, persist: true });
    expect(policy("QuestLog")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Achievements")).toMatchObject({ replicated: true, persist: true });
    expect(policy("Factions")).toMatchObject({ replicated: true, persist: true });
    expect(ALL_COMPONENTS).toHaveLength(27);
    expect(survivalGame.components).toEqual([...ALL_COMPONENTS]);
    expect([
      PlayerInfo,
      Health,
      Needs,
      Inventory,
      Equipment,
      ResourceNode,
      WorldClock,
      Weather,
      Season,
      Tide,
      Crop,
      Status,
      Campfire,
      Corpse,
      HuntCycle,
      Ecology,
      Intent,
      Dead,
      ActionCooldowns,
      EnemyBrain,
      Chest,
      SpawnPoint,
      Portal,
      Trader,
      QuestLog,
      Achievements,
      Factions,
    ]).toEqual([...ALL_COMPONENTS]);
  });
});

describe("inventory helpers", () => {
  it("stacks by maxStack and validates capacity atomically", () => {
    const empty = createEmptyInventory();
    expect(empty.slots).toHaveLength(8);
    expect(empty.slots.every((slot) => slot === null)).toBe(true);

    const wood25 = addItem(empty, "wood", 25);
    expect(wood25).not.toBeNull();
    expect(wood25!.slots[0]).toEqual({ itemId: "wood", count: 20 });
    expect(wood25!.slots[1]).toEqual({ itemId: "wood", count: 5 });
    expect(countItem(wood25!, "wood")).toBe(25);
    // Input not mutated.
    expect(empty.slots.every((slot) => slot === null)).toBe(true);

    // Max-stack-1 durable items take one slot each with full durability.
    const twoAxes = addItem(empty, "axe", 2);
    expect(twoAxes).not.toBeNull();
    expect(twoAxes!.slots[0]).toEqual({ itemId: "axe", count: 1, durability: 80 });
    expect(twoAxes!.slots[1]).toEqual({ itemId: "axe", count: 1, durability: 80 });

    // Filling all 8 slots with full wood stacks rejects an extra wood.
    let full = empty;
    for (let i = 0; i < 8; i += 1) {
      const next = addItem(full, "wood", 20);
      expect(next).not.toBeNull();
      full = next!;
    }
    expect(addItem(full, "wood", 1)).toBeNull();
    expect(countItem(full, "wood")).toBe(160);

    // Partial stack room still accepts up to capacity, then rejects.
    let nearlyFull = empty;
    for (let i = 0; i < 7; i += 1) {
      nearlyFull = addItem(nearlyFull, "wood", 20)!;
    }
    nearlyFull = addItem(nearlyFull, "wood", 19)!;
    const lastWood = addItem(nearlyFull, "wood", 1);
    expect(lastWood).not.toBeNull();
    expect(addItem(lastWood!, "wood", 1)).toBeNull();
  });

  it("removes items and consumes recipe inputs without partial mutation", () => {
    let inv = createEmptyInventory();
    inv = addItem(inv, "wood", 25)!;
    inv = addItem(inv, "stone", 3)!;

    const removed = removeItem(inv, "wood", 22);
    expect(removed).not.toBeNull();
    expect(countItem(removed!, "wood")).toBe(3);
    expect(countItem(removed!, "stone")).toBe(3);
    expect(countItem(inv, "wood")).toBe(25);

    expect(removeItem(inv, "wood", 26)).toBeNull();
    expect(removeItem(inv, "berry", 1)).toBeNull();

    const consumed = consumeInputs(inv, { wood: 2, stone: 1 });
    expect(consumed).not.toBeNull();
    expect(countItem(consumed!, "wood")).toBe(23);
    expect(countItem(consumed!, "stone")).toBe(2);
    expect(countItem(inv, "wood")).toBe(25);

    // Missing one input -> null and original untouched.
    const failed = consumeInputs(inv, { wood: 2, stone: 10 });
    expect(failed).toBeNull();
    expect(countItem(inv, "wood")).toBe(25);
    expect(countItem(inv, "stone")).toBe(3);
  });
});
