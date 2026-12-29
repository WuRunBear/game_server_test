import { describe, expect, it } from "vitest";
import type { ComponentType } from "../../src/core/component.js";
import { silentLogger } from "../../src/core/logger.js";
import { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import { MemoryWorldStore } from "../../src/persistence/memory-store.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldHost } from "../../src/server/host.js";
import {
  ACHIEVEMENT_DEFS,
  Achievements,
  ALL_COMPONENTS,
  ActionCooldowns,
  applyReputationDelta,
  buildContentPayload,
  COMMAND_CATALOG,
  countItem,
  createEmptyInventory,
  createInitialFactions,
  createInitialQuestLog,
  createSurvivalGame,
  DAY_LENGTH_TICKS,
  Dead,
  Equipment,
  Factions,
  FACTIONS,
  FACTION_REPUTATION_MAX,
  FACTION_SUPPLY_REPUTATION,
  fishCatchSucceeds,
  getAchievementDef,
  getFactionDef,
  getQuestDef,
  Health,
  Inventory,
  isFactionId,
  isQuestId,
  normalizeAchievements,
  normalizeFactions,
  normalizeQuestLog,
  PlayerInfo,
  QUESTS,
  QuestLog,
  ResourceNode,
  resolveSpaceMap,
  spawnEnemy,
  survivalCommands,
  survivalGame,
  TILE_WATER,
  isTileWalkableAtTime,
  type InventorySlot,
} from "../../games/survival/index.js";

interface AnyMessage {
  type: string;
  [key: string]: any;
}

interface AnyEvent {
  name: string;
  payload?: any;
}

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
  closed = false;

  constructor(id = "c1") {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.closed = true;
  }

  clear(): void {
    this.sent = [];
  }

  messages(): AnyMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as AnyMessage);
  }

  events(): AnyEvent[] {
    const events: AnyEvent[] = [];
    for (const message of this.messages()) {
      if (message.type === "state" && Array.isArray(message.events)) {
        events.push(...(message.events as AnyEvent[]));
      }
    }
    return events;
  }
}

async function makeHost(
  options: {
    store?: MemoryWorldStore;
    worldId?: string;
    game?: typeof survivalGame;
    offlineProgress?: { now: () => number; maxOfflineMs?: number };
  } = {},
): Promise<{ host: WorldHost; store: MemoryWorldStore }> {
  const store = options.store ?? new MemoryWorldStore();
  const host = await WorldHost.create({
    server: {
      game: options.game ?? survivalGame,
      worldId: options.worldId ?? "survival-progression",
      tickRate: 20,
      viewRadius: 100,
      logger: silentLogger(),
    },
    store,
    logger: silentLogger(),
    ...(options.offlineProgress !== undefined
      ? { offlineProgress: options.offlineProgress }
      : {}),
  });
  return { host, store };
}

function join(host: WorldHost, conn: FakeConnection, participantKey: string): number {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey }),
  );
  const welcome = conn.messages().find((message) => message.type === "welcome");
  if (!welcome) throw new Error("no welcome");
  return welcome.entityId as number;
}

function step(host: WorldHost, count = 1): void {
  for (let i = 0; i < count; i += 1) host.step();
}

function sendCommand(
  host: WorldHost,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
): void {
  host.server.handleRawMessage(
    conn,
    JSON.stringify({ type: "command", name, ...(payload !== undefined ? { payload } : {}) }),
  );
}

function command(
  host: WorldHost,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
): AnyEvent[] {
  conn.clear();
  sendCommand(host, conn, name, payload);
  host.step();
  return conn.events();
}

function notices(events: AnyEvent[]): AnyEvent[] {
  return events.filter((event) => event.name === "notice");
}

function named(events: AnyEvent[], name: string): AnyEvent[] {
  return events.filter((event) => event.name === name);
}

function slots(...entries: Array<InventorySlot | null>): { slots: Array<InventorySlot | null> } {
  const result = new Array<InventorySlot | null>(8).fill(null);
  for (let i = 0; i < entries.length && i < 8; i += 1) {
    result[i] = entries[i] ?? null;
  }
  return { slots: result };
}

function clearHostile(world: World, space = "default"): void {
  for (const kind of ["boar", "wolf"]) {
    for (const eid of world.findByKind(kind)) {
      if (world.getTransform(eid)?.space === space) world.destroyEntity(eid);
    }
  }
}

async function setupAlice(
  options: { store?: MemoryWorldStore; worldId?: string } = {},
): Promise<{ host: WorldHost; store: MemoryWorldStore; conn: FakeConnection; aliceEid: number }> {
  const { host, store } = await makeHost(options);
  const conn = new FakeConnection("alice");
  const aliceEid = join(host, conn, "alice");
  clearHostile(host.server.world);
  return { host, store, conn, aliceEid };
}

function otherEntityNear(
  world: World,
  space: string,
  x: number,
  y: number,
  radius: number,
  excludeEid: number,
): boolean {
  for (const eid of world.queryRadius(space, x, y, radius)) {
    if (eid === excludeEid) continue;
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    if (Math.hypot(transform.x - x, transform.y - y) <= radius) return true;
  }
  return false;
}

function hasPortalNear(world: World, space: string, x: number, y: number, radius: number): boolean {
  for (const eid of world.findByKind("portal")) {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) continue;
    if (Math.hypot(transform.x - x, transform.y - y) <= radius) return true;
  }
  return false;
}

function teleportToOpenArea(world: World, eid: number, space = "default"): { x: number; y: number } {
  const map = resolveSpaceMap(space);
  const tick = world.tick + 1;
  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 1; tx < map.width - 1; tx += 1) {
      if (!isTileWalkableAtTime(map, tx, ty, tick)) continue;
      const x = tx + 0.5;
      const y = ty + 0.5;
      if (otherEntityNear(world, space, x, y, 2.1, eid)) continue;
      if (hasPortalNear(world, space, x, y, 2.1)) continue;
      world.updateTransform(eid, { x, y, space });
      return { x, y };
    }
  }
  throw new Error("no open area found");
}

function findFreeSpotNear(
  world: World,
  playerEid: number,
  minDistance = 1.0,
  maxDistance = 2.4,
): { x: number; y: number } {
  const transform = world.getTransform(playerEid);
  if (!transform) throw new Error("player has no transform");
  const map = resolveSpaceMap(transform.space);
  const tick = world.tick + 1;
  for (let ty = 0; ty < map.height; ty += 1) {
    for (let tx = 0; tx < map.width; tx += 1) {
      const x = tx + 0.5;
      const y = ty + 0.5;
      const distance = Math.hypot(x - transform.x, y - transform.y);
      if (distance < minDistance || distance > maxDistance) continue;
      if (!isTileWalkableAtTime(map, tx, ty, tick)) continue;
      if (otherEntityNear(world, transform.space, x, y, 0.81, playerEid)) continue;
      return { x, y };
    }
  }
  throw new Error("no free spot near player");
}

function teleportToResource(
  world: World,
  playerEid: number,
  kind: string,
  space = "default",
): number {
  const nodeEid = world.findByKind(kind).find((eid) => {
    const transform = world.getTransform(eid);
    if (!transform || transform.space !== space) return false;
    const node = world.getComponent(eid, ResourceNode);
    return node === undefined || node.remaining > 0;
  });
  if (nodeEid === undefined) throw new Error(`no ${kind} resource`);
  const transform = world.getTransform(nodeEid)!;
  world.updateTransform(playerEid, { x: transform.x, y: transform.y, space: transform.space });
  return nodeEid;
}

function waitGatherCooldown(host: WorldHost, eid: number): void {
  const world = host.server.world;
  const cooldowns = world.getComponent(eid, ActionCooldowns);
  if (cooldowns && cooldowns.gatherReadyTick > world.tick) {
    const wait = cooldowns.gatherReadyTick - world.tick;
    step(host, wait);
  }
}

function gatherKind(
  host: WorldHost,
  conn: FakeConnection,
  eid: number,
  kind: string,
): AnyEvent[] {
  waitGatherCooldown(host, eid);
  teleportToResource(host.server.world, eid, kind);
  return command(host, conn, "gather", {});
}

function findWaterAdjacentPoint(space = "default"): { x: number; y: number } {
  const map = resolveSpaceMap(space);
  for (let ty = 1; ty < map.height - 1; ty += 1) {
    for (let tx = 1; tx < map.width - 1; tx += 1) {
      const tile = map.tiles[ty * map.width + tx]!;
      if (tile === TILE_WATER) continue;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nx = tx + dx;
        const ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= map.width || ny >= map.height) continue;
        if (map.tiles[ny * map.width + nx] === TILE_WATER) {
          return { x: tx + 0.5, y: ty + 0.5 };
        }
      }
    }
  }
  throw new Error("no water-adjacent tile");
}

function findFishSuccessTick(world: World, eid: number): number {
  let tick = world.tick + 1;
  for (let i = 0; i < 500; i += 1) {
    if (fishCatchSucceeds(tick, eid)) return tick;
    tick += 1;
  }
  throw new Error("no successful fish tick found");
}

function doSuccessfulFish(
  host: WorldHost,
  conn: FakeConnection,
  eid: number,
): AnyEvent[] {
  const world = host.server.world;
  teleportToOpenArea(world, eid);
  world.setComponent(eid, Inventory, slots({ itemId: "fishing_rod", count: 1 }));
  world.setComponent(eid, Equipment, { tool: "fishing_rod", weapon: null });
  const waterPoint = findWaterAdjacentPoint();
  world.updateTransform(eid, { x: waterPoint.x, y: waterPoint.y, space: "default" });
  const targetTick = findFishSuccessTick(world, eid);
  world.setTick(targetTick - 1);
  return command(host, conn, "fish");
}

function killCreature(
  host: WorldHost,
  conn: FakeConnection,
  eid: number,
  kind: "boar" | "wolf" | "rabbit",
): AnyEvent[] {
  const world = host.server.world;
  const cooldowns = world.getComponent(eid, ActionCooldowns);
  if (cooldowns && cooldowns.attackReadyTick > world.tick) {
    step(host, cooldowns.attackReadyTick - world.tick);
  }
  teleportToOpenArea(world, eid);
  const transform = world.getTransform(eid)!;
  const enemyEid = spawnEnemy(world, kind, transform.x + 1, transform.y, "default");
  world.setComponent(enemyEid, Health, { current: 1, max: 100 });
  world.setComponent(eid, Equipment, { tool: null, weapon: null });
  return command(host, conn, "attack");
}

describe("progression content definitions and components", () => {
  it("exposes quests, achievements, factions and commands in the content payload", () => {
    const payload = buildContentPayload();
    expect(payload.quests.map((quest) => quest.id)).toEqual(QUESTS.map((quest) => quest.id));
    expect(QUESTS.length).toBeGreaterThanOrEqual(4);
    expect(getQuestDef("island_welcome")?.prerequisites).toEqual([]);
    expect(getQuestDef("craft_and_camp")?.prerequisites).toEqual(["island_welcome"]);
    expect(getQuestDef("tide_and_fish")?.prerequisites).toEqual(["craft_and_camp"]);
    expect(getQuestDef("islet_expedition")?.prerequisites).toEqual(["island_welcome"]);
    expect(getQuestDef("night_guardian")?.prerequisites).toEqual(["craft_and_camp"]);
    expect(getQuestDef("missing")).toBeUndefined();
    expect(isQuestId("island_welcome")).toBe(true);
    expect(isQuestId("bogus")).toBe(false);
    expect(isQuestId(undefined)).toBe(false);

    expect(payload.achievements.map((achievement) => achievement.id)).toEqual(
      ACHIEVEMENT_DEFS.map((achievement) => achievement.id),
    );
    for (const id of [
      "first_gather",
      "first_craft",
      "first_fish",
      "first_campfire",
      "first_night_survived",
      "first_hunt",
      "islet_traveler",
    ]) {
      expect(getAchievementDef(id)).toBeDefined();
    }

    expect(payload.factions.map((faction) => faction.id)).toEqual(
      FACTIONS.map((faction) => faction.id),
    );
    expect(payload.factions.map((faction) => faction.id)).toEqual(["settlers", "keepers"]);
    for (const id of ["settlers", "keepers"]) {
      expect(getFactionDef(id)).toBeDefined();
      expect(isFactionId(id)).toBe(true);
      expect(payload.factions.find((faction) => faction.id === id)?.supply.length).toBeGreaterThan(0);
    }
    expect(isFactionId("bogus")).toBe(false);

    expect(payload.commands.quest).toEqual(COMMAND_CATALOG.quest);
    expect(payload.commands.faction).toEqual(COMMAND_CATALOG.faction);
    expect(Object.keys(payload.commands).sort()).toEqual(Object.keys(survivalCommands).sort());
    expect(typeof survivalCommands.quest).toBe("function");
    expect(typeof survivalCommands.faction).toBe("function");
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);

    // Fresh copies: mutating the payload never affects definitions.
    const mutated = buildContentPayload();
    const mutableQuests = mutated.quests as unknown as Array<{
      prerequisites: string[];
      objectives: Array<{ target: number }>;
      reward: { items?: Array<{ count: number }> };
    }>;
    mutableQuests[0]!.prerequisites.push("bogus");
    mutableQuests[0]!.objectives[0]!.target = 999;
    mutableQuests[0]!.reward.items![0]!.count = 999;
    mutated.achievements[0]!.label = "mutated";
    const mutableFactions = mutated.factions as unknown as Array<{
      supply: Array<{ count: number }>;
    }>;
    mutableFactions[0]!.supply[0]!.count = 999;
    expect(buildContentPayload()).toEqual(payload);
  });

  it("spawns players with initial progression components and normalizes legacy data", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    expect(world.getComponent(aliceEid, QuestLog)).toEqual(createInitialQuestLog());
    expect(world.getComponent(aliceEid, Achievements)).toEqual({ unlocked: {} });
    expect(world.getComponent(aliceEid, Factions)).toEqual(createInitialFactions());
    expect(world.getComponent(aliceEid, Factions)).toEqual({
      reputation: { settlers: 0, keepers: 0 },
      pledgedFaction: null,
      lastSupplyDay: 0,
    });

    expect(normalizeQuestLog(null)).toEqual({ quests: {} });
    expect(
      normalizeQuestLog({
        quests: {
          island_welcome: {
            status: "active",
            progress: { berries: 99, wood: -3, water: 1, bogus: 5 },
            acceptedAtTick: 7.9,
            updatedAtTick: -1,
            completedAtTick: "bad",
          },
          bogus: { status: "active", progress: {}, acceptedAtTick: 0, updatedAtTick: 0 },
        },
      }),
    ).toEqual({
      quests: {
        island_welcome: {
          status: "active",
          progress: { berries: 3, wood: 0, water: 1 },
          acceptedAtTick: 7,
          updatedAtTick: 0,
          completedAtTick: null,
        },
      },
    });
    expect(
      normalizeAchievements({
        unlocked: { first_gather: 5.9, first_fish: -1, bogus: 3, first_craft: "x" },
      }),
    ).toEqual({ unlocked: { first_gather: 5 } });
    expect(
      normalizeFactions({
        reputation: { settlers: 999, keepers: -999, bogus: 50 },
        pledgedFaction: "bogus",
        lastSupplyDay: -7,
      }),
    ).toEqual({
      reputation: {
        settlers: FACTION_REPUTATION_MAX,
        keepers: -FACTION_REPUTATION_MAX,
      },
      pledgedFaction: null,
      lastSupplyDay: 0,
    });
    expect(conn.sent.length).toBeGreaterThan(0);
  });

  it("treats missing progression components on legacy players as defaults", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    world.removeComponent(aliceEid, QuestLog);
    world.removeComponent(aliceEid, Achievements);
    world.removeComponent(aliceEid, Factions);

    let events = command(host, conn, "quest", { action: "status" });
    const questEvent = named(events, "quest")[0];
    expect(questEvent?.payload.quests[0]).toMatchObject({
      id: "island_welcome",
      status: "available",
    });
    expect(world.getComponent(aliceEid, QuestLog)).toBeUndefined();

    events = command(host, conn, "faction", { action: "status" });
    expect(named(events, "faction")[0]?.payload.reputation).toEqual({
      settlers: 0,
      keepers: 0,
    });

    // A successful action lazily creates the persisted components.
    events = gatherKind(host, conn, aliceEid, "berry_bush");
    expect(events.some((event) => event.name === "achievement")).toBe(true);
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_gather).toBeDefined();
    expect(world.getComponent(aliceEid, Factions)?.reputation.keepers).toBe(1);
  });
});

describe("quest lifecycle", () => {
  it("supports view, accept, real-gameplay progress, turn-in, rewards and prerequisites", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    let events = command(host, conn, "quest", { action: "status" });
    let statusEvent = named(events, "quest")[0];
    expect(statusEvent?.payload.action).toBe("status");
    expect(statusEvent?.payload.entityId).toBe(aliceEid);
    const byId = (id: string): any =>
      statusEvent!.payload.quests.find((quest: any) => quest.id === id);
    expect(byId("island_welcome")).toMatchObject({
      status: "available",
      acceptedAtTick: null,
      completedAtTick: null,
    });
    expect(byId("craft_and_camp").status).toBe("locked");
    expect(byId("islet_expedition").status).toBe("locked");

    // Locked, unknown and missing quest validation.
    events = command(host, conn, "quest", { action: "accept", questId: "craft_and_camp" });
    expect(named(events, "quest")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "尚未完成前置任务" },
    });
    events = command(host, conn, "quest", { action: "accept", questId: "bogus" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "未知任务" },
    });
    events = command(host, conn, "quest", { action: "accept" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "缺少任务编号" },
    });
    events = command(host, conn, "quest", { action: "dance" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "未知任务操作" },
    });
    expect(world.getComponent(aliceEid, QuestLog)).toEqual(createInitialQuestLog());

    // Accept the first quest.
    events = command(host, conn, "quest", { action: "accept", questId: "island_welcome" });
    const acceptTick = host.tick;
    expect(events).toContainEqual({
      name: "quest",
      payload: {
        action: "accept",
        entityId: aliceEid,
        questId: "island_welcome",
        acceptedAtTick: acceptTick,
      },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "接受了任务：初到荒岛" },
    });
    expect(world.getComponent(aliceEid, QuestLog)?.quests.island_welcome).toEqual({
      status: "active",
      progress: { berries: 0, wood: 0, water: 0 },
      acceptedAtTick: acceptTick,
      updatedAtTick: acceptTick,
      completedAtTick: null,
    });

    // Accepting again is rejected without side effects or events.
    events = command(host, conn, "quest", { action: "accept", questId: "island_welcome" });
    expect(named(events, "quest")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "任务已在进行中" },
    });

    // Progress from real gameplay commands: gather 4 berries (3 count, then
    // clamped), gather 4 wood, drink once.
    const progressEvents: AnyEvent[] = [];
    for (let i = 0; i < 4; i += 1) {
      events = gatherKind(host, conn, aliceEid, "berry_bush");
      progressEvents.push(...named(events, "quest-progress"));
    }
    expect(
      progressEvents
        .filter((event) => event.payload.questId === "island_welcome")
        .map((event) => event.payload.progress),
    ).toEqual([1, 2, 3]);
    for (let i = 0; i < 4; i += 1) {
      events = gatherKind(host, conn, aliceEid, "driftwood");
      progressEvents.push(...named(events, "quest-progress"));
    }
    expect(
      progressEvents
        .filter((event) => event.payload.objectiveId === "wood")
        .map((event) => event.payload.progress),
    ).toEqual([1, 2, 3, 4]);

    const waterPoint = findWaterAdjacentPoint();
    world.updateTransform(aliceEid, { x: waterPoint.x, y: waterPoint.y, space: "default" });
    events = command(host, conn, "drink");
    expect(events).toContainEqual({
      name: "quest-progress",
      payload: {
        entityId: aliceEid,
        questId: "island_welcome",
        objectiveId: "water",
        progress: 1,
        target: 1,
      },
    });

    let state = world.getComponent(aliceEid, QuestLog)?.quests.island_welcome;
    expect(state?.status).toBe("active");
    expect(state?.progress).toEqual({ berries: 3, wood: 4, water: 1 });
    expect(state?.acceptedAtTick).toBe(acceptTick);
    expect(state?.updatedAtTick).toBeGreaterThan(acceptTick);

    // Status now marks objectives done.
    events = command(host, conn, "quest", { action: "status" });
    statusEvent = named(events, "quest")[0];
    const activeView = statusEvent!.payload.quests.find((quest: any) => quest.id === "island_welcome");
    expect(activeView.status).toBe("active");
    expect(activeView.objectives.every((objective: any) => objective.done)).toBe(true);
    expect(activeView.updatedAtTick).toBe(state?.updatedAtTick);

    // Turn in the quest: rewards, reputation and achievement applied atomically.
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(4);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(4);
    events = command(host, conn, "quest", { action: "complete", questId: "island_welcome" });
    const completeTick = host.tick;
    expect(events).toContainEqual({
      name: "quest-complete",
      payload: {
        entityId: aliceEid,
        questId: "island_welcome",
        completedAtTick: completeTick,
        reward: {
          items: [
            { itemId: "berry", count: 2 },
            { itemId: "wood", count: 2 },
          ],
          reputation: { factionId: "settlers", delta: 2 },
        },
      },
    });
    expect(events).toContainEqual({
      name: "achievement",
      payload: {
        entityId: aliceEid,
        achievementId: "first_quest",
        unlockedAtTick: completeTick,
      },
    });
    expect(events).toContainEqual({
      name: "reputation",
      payload: {
        entityId: aliceEid,
        factionId: "settlers",
        delta: 2,
        value: 2,
        reason: "quest",
      },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "完成了任务：初到荒岛" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(6);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "wood")).toBe(6);
    state = world.getComponent(aliceEid, QuestLog)?.quests.island_welcome;
    expect(state).toMatchObject({
      status: "completed",
      progress: { berries: 3, wood: 4, water: 1 },
      acceptedAtTick: acceptTick,
      completedAtTick: completeTick,
      updatedAtTick: completeTick,
    });
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_quest).toBe(completeTick);
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(2);

    // Completing again fails without extra rewards or events.
    events = command(host, conn, "quest", { action: "complete", questId: "island_welcome" });
    expect(named(events, "quest-complete")).toHaveLength(0);
    expect(named(events, "achievement")).toHaveLength(0);
    expect(named(events, "reputation")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "任务已完成" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(6);
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(2);

    // Prerequisites unlock the next quests.
    events = command(host, conn, "quest", { action: "list" });
    statusEvent = named(events, "quest")[0];
    const after = (id: string): any =>
      statusEvent!.payload.quests.find((quest: any) => quest.id === id);
    expect(after("island_welcome").status).toBe("completed");
    expect(after("craft_and_camp").status).toBe("available");
    expect(after("islet_expedition").status).toBe("available");
    expect(after("tide_and_fish").status).toBe("locked");
    expect(after("night_guardian").status).toBe("locked");

    events = command(host, conn, "quest", { action: "accept", questId: "craft_and_camp" });
    expect(named(events, "quest")[0]?.payload).toMatchObject({
      action: "accept",
      questId: "craft_and_camp",
    });
    expect(world.getComponent(aliceEid, QuestLog)?.quests.craft_and_camp?.status).toBe("active");
  });

  it("tracks craft, place, eat, fish, travel, defeat and night objectives from gameplay", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    const quests: Record<string, any> = {};
    for (const questId of [
      "craft_and_camp",
      "tide_and_fish",
      "islet_expedition",
      "night_guardian",
    ]) {
      const def = getQuestDef(questId)!;
      const progress: Record<string, number> = {};
      for (const objective of def.objectives) progress[objective.id] = 0;
      quests[questId] = {
        status: "active",
        progress,
        acceptedAtTick: 0,
        updatedAtTick: 0,
        completedAtTick: null,
      };
    }
    world.setComponent(aliceEid, QuestLog, { quests });

    world.setComponent(
      aliceEid,
      Inventory,
      slots({ itemId: "wood", count: 2 }, { itemId: "stone", count: 1 }),
    );
    command(host, conn, "craft", { recipeId: "axe" });
    world.setComponent(
      aliceEid,
      Inventory,
      slots({ itemId: "wood", count: 3 }, { itemId: "stone", count: 2 }),
    );
    command(host, conn, "craft", { recipeId: "campfire" });
    teleportToOpenArea(world, aliceEid);
    let spot = findFreeSpotNear(world, aliceEid);
    command(host, conn, "place", { slot: 0, x: spot.x, y: spot.y });
    const campfire = world.getTransform(world.findByKind("campfire")[0]!)!;
    world.setComponent(aliceEid, Inventory, slots({ itemId: "berry", count: 1 }));
    command(host, conn, "use", { slot: 0 });

    world.setComponent(
      aliceEid,
      Inventory,
      slots({ itemId: "wood", count: 3 }, { itemId: "stone", count: 1 }),
    );
    command(host, conn, "craft", { recipeId: "fishing_rod" });
    doSuccessfulFish(host, conn, aliceEid);

    // Cook a fish beside the still-lit campfire placed earlier.
    world.updateTransform(aliceEid, {
      x: campfire.x + 1,
      y: campfire.y,
      space: "default",
    });
    world.setComponent(aliceEid, Inventory, slots({ itemId: "raw_fish", count: 1 }));
    command(host, conn, "craft", { recipeId: "cooked_fish" });

    // Portal travel to the islet.
    const defaultPortal = world
      .findByKind("portal")
      .find((eid) => world.getTransform(eid)?.space === "default")!;
    const portalTransform = world.getTransform(defaultPortal)!;
    world.updateTransform(aliceEid, {
      x: portalTransform.x,
      y: portalTransform.y,
      space: "default",
    });
    conn.clear();
    host.step();

    // Gather an herb and defeat a boar.
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    gatherKind(host, conn, aliceEid, "herb");
    killCreature(host, conn, aliceEid, "boar");

    // Craft a spear and survive the night.
    world.setComponent(
      aliceEid,
      Inventory,
      slots({ itemId: "wood", count: 2 }, { itemId: "stone", count: 1 }),
    );
    command(host, conn, "craft", { recipeId: "spear" });
    world.setTick(DAY_LENGTH_TICKS - 1);
    conn.clear();
    host.step(); // day 2 rollover

    const log = world.getComponent(aliceEid, QuestLog)!;
    expect(log.quests.craft_and_camp?.progress).toEqual({
      axe: 1,
      campfire: 1,
      place_campfire: 1,
      meal: 1,
    });
    expect(log.quests.tide_and_fish?.progress).toEqual({ rod: 1, catch: 1, cook: 1 });
    expect(log.quests.islet_expedition?.progress).toEqual({ travel: 1, herb: 1, predator: 1 });
    expect(log.quests.night_guardian?.progress).toEqual({ spear: 1, hunt: 1, night: 1 });
  });

  it("completes a quest atomically, heals, and refuses full inventories", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    world.setComponent(aliceEid, QuestLog, {
      quests: {
        night_guardian: {
          status: "active",
          progress: { spear: 1, hunt: 1, night: 1 },
          acceptedAtTick: 3,
          updatedAtTick: 4,
          completedAtTick: null,
        },
      },
    });
    world.setComponent(aliceEid, Health, { current: 50, max: 100 });
    const fullInventory = slots(
      ...new Array(8).fill({ itemId: "stone", count: 20 }),
    );
    world.setComponent(aliceEid, Inventory, fullInventory);

    let events = command(host, conn, "quest", { action: "complete", questId: "night_guardian" });
    expect(named(events, "quest-complete")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    // Needs regeneration still ticks (+0.025/tick), but no +20 quest heal and
    // no reward/status mutation occurred.
    const healthAfterMiss = world.getComponent(aliceEid, Health)!.current;
    expect(healthAfterMiss).toBeLessThan(51);
    expect(world.getComponent(aliceEid, QuestLog)?.quests.night_guardian?.status).toBe("active");
    expect(world.getComponent(aliceEid, Inventory)).toEqual(fullInventory);
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(0);
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_quest).toBeUndefined();

    // Free one slot: the turn-in succeeds with item metadata, heal and rep.
    world.setComponent(
      aliceEid,
      Inventory,
      slots(...new Array(7).fill({ itemId: "stone", count: 20 })),
    );
    events = command(host, conn, "quest", { action: "turnin", questId: "night_guardian" });
    const tick = host.tick;
    const completeEvent = named(events, "quest-complete")[0];
    expect(completeEvent?.payload).toMatchObject({
      entityId: aliceEid,
      questId: "night_guardian",
      completedAtTick: tick,
      reward: {
        items: [{ itemId: "raw_meat", count: 1 }],
        heal: 20,
        reputation: { factionId: "settlers", delta: 4 },
      },
    });
    const inv = world.getComponent(aliceEid, Inventory)!;
    const meatSlot = inv.slots.find((slot) => slot?.itemId === "raw_meat");
    expect(meatSlot).toEqual({
      itemId: "raw_meat",
      count: 1,
      spoilAtTick: tick + 600,
    });
    expect(world.getComponent(aliceEid, Health)?.current).toBeCloseTo(
      healthAfterMiss + 20 + 0.025,
      5,
    );
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(4);
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_quest).toBe(tick);
    expect(world.getComponent(aliceEid, QuestLog)?.quests.night_guardian).toMatchObject({
      status: "completed",
      completedAtTick: tick,
      updatedAtTick: tick,
    });

    // Repeat turn-in is rejected and cannot double-apply rewards.
    const healthAfterTurnIn = world.getComponent(aliceEid, Health)!.current;
    events = command(host, conn, "quest", { action: "complete", questId: "night_guardian" });
    expect(named(events, "quest-complete")).toHaveLength(0);
    expect(world.getComponent(aliceEid, Health)!.current).toBeLessThan(healthAfterTurnIn + 1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "raw_meat")).toBe(1);
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(4);

    // Healing clamps at max health.
    world.setComponent(aliceEid, Health, { current: 95, max: 100 });
    world.setComponent(aliceEid, QuestLog, {
      quests: {
        night_guardian: {
          status: "active",
          progress: { spear: 1, hunt: 1, night: 1 },
          acceptedAtTick: 3,
          updatedAtTick: 4,
          completedAtTick: null,
        },
      },
    });
    events = command(host, conn, "quest", { action: "complete", questId: "night_guardian" });
    expect(named(events, "quest-complete")).toHaveLength(1);
    expect(world.getComponent(aliceEid, Health)?.current).toBe(100);
  });

  it("rejects incomplete turn-ins without side effects", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;
    let events = command(host, conn, "quest", { action: "complete", questId: "island_welcome" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "任务未接受" },
    });
    events = command(host, conn, "quest", { action: "accept", questId: "island_welcome" });
    expect(named(events, "quest")).toHaveLength(1);
    events = command(host, conn, "quest", { action: "complete", questId: "island_welcome" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "任务目标尚未完成" },
    });
    expect(world.getComponent(aliceEid, QuestLog)?.quests.island_welcome?.status).toBe("active");
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_quest).toBeUndefined();
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(0);
  });
});

describe("quest persistence, reconnect and determinism", () => {
  it("persists progress through snapshot restore and reconnect and continues incrementing", async () => {
    const store = new MemoryWorldStore();
    const { host: host1, conn: conn1, aliceEid } = await setupAlice({
      store,
      worldId: "survival-prog-persist",
    });
    const world1 = host1.server.world;
    command(host1, conn1, "quest", { action: "accept", questId: "island_welcome" });
    gatherKind(host1, conn1, aliceEid, "berry_bush");
    const savedQuestLog = world1.getComponent(aliceEid, QuestLog);
    const savedAchievements = world1.getComponent(aliceEid, Achievements);
    const savedFactions = world1.getComponent(aliceEid, Factions);
    expect(savedQuestLog?.quests.island_welcome?.progress.berries).toBe(1);
    expect(savedAchievements?.unlocked.first_gather).toBeDefined();
    expect(savedFactions?.reputation.keepers).toBe(1);
    const savedTick = host1.tick;

    await host1.saveNow();
    const { host: host2 } = await makeHost({
      store,
      worldId: "survival-prog-persist",
      game: createSurvivalGame(),
    });
    expect(host2.tick).toBe(savedTick);
    const world2 = host2.server.world;
    expect(world2.getComponent(aliceEid, QuestLog)).toEqual(savedQuestLog);
    expect(world2.getComponent(aliceEid, Achievements)).toEqual(savedAchievements);
    expect(world2.getComponent(aliceEid, Factions)).toEqual(savedFactions);

    const conn2 = new FakeConnection("alice-2");
    const rejoinedEid = join(host2, conn2, "alice");
    expect(rejoinedEid).toBe(aliceEid);
    expect(world2.query(PlayerInfo)).toHaveLength(1);

    let events = command(host2, conn2, "quest", { action: "status" });
    const questStatus = named(events, "quest")[0];
    expect(questStatus?.payload.quests.find((q: any) => q.id === "island_welcome")).toMatchObject({
      status: "active",
      objectives: [
        expect.objectContaining({ id: "berries", progress: 1, target: 3 }),
        expect.objectContaining({ id: "wood", progress: 0, target: 4 }),
        expect.objectContaining({ id: "water", progress: 0, target: 1 }),
      ],
    });

    // Continuing gameplay after restore increments the persisted progress and
    // does not re-unlock the first_gather achievement.
    events = gatherKind(host2, conn2, aliceEid, "berry_bush");
    expect(named(events, "achievement")).toHaveLength(0);
    expect(
      named(events, "quest-progress").find((event) => event.payload.objectiveId === "berries")
        ?.payload.progress,
    ).toBe(2);
    expect(world2.getComponent(aliceEid, Achievements)).toEqual(savedAchievements);
    expect(world2.getComponent(aliceEid, QuestLog)?.quests.island_welcome?.progress.berries).toBe(2);
  });

  it("is deterministic across identical worlds executing identical actions", async () => {
    const run = async (worldId: string): Promise<{
      questLog: unknown;
      achievements: unknown;
      factions: unknown;
      events: unknown[];
    }> => {
      const { host, conn, aliceEid } = await setupAlice({ worldId });
      const progressionEvents: AnyEvent[] = [];
      for (const payload of [
        { action: "accept", questId: "island_welcome" },
      ]) {
        progressionEvents.push(...command(host, conn, "quest", payload));
      }
      const gatherEvents = gatherKind(host, conn, aliceEid, "berry_bush");
      progressionEvents.push(...gatherEvents);
      const waterPoint = findWaterAdjacentPoint();
      host.server.world.updateTransform(aliceEid, {
        x: waterPoint.x,
        y: waterPoint.y,
        space: "default",
      });
      progressionEvents.push(...command(host, conn, "drink"));
      const world = host.server.world;
      const filtered = progressionEvents
        .filter((event) =>
          ["quest", "quest-progress", "quest-complete", "achievement", "reputation"].includes(
            event.name,
          ),
        )
        .map((event) => ({ name: event.name, payload: event.payload }));
      return {
        questLog: world.getComponent(aliceEid, QuestLog),
        achievements: world.getComponent(aliceEid, Achievements),
        factions: world.getComponent(aliceEid, Factions),
        events: filtered,
      };
    };
    const a = await run("survival-prog-determinism-a");
    const b = await run("survival-prog-determinism-b");
    expect(a).toEqual(b);
    expect((a.questLog as any).quests.island_welcome.progress).toEqual({
      berries: 1,
      wood: 0,
      water: 1,
    });
  });
});

describe("achievements", () => {
  it("unlocks gameplay milestones once, idempotently and with unlock ticks", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    // First gather, then a repeat gather does not re-unlock or change the tick.
    let events = gatherKind(host, conn, aliceEid, "berry_bush");
    const gatherTick = host.tick;
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_gather", unlockedAtTick: gatherTick },
    });
    const unlockedAfterFirst = { ...world.getComponent(aliceEid, Achievements)!.unlocked };
    events = gatherKind(host, conn, aliceEid, "berry_bush");
    expect(named(events, "achievement").map((event) => event.payload.achievementId)).not.toContain(
      "first_gather",
    );
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_gather).toBe(gatherTick);
    expect(world.getComponent(aliceEid, Achievements)?.unlocked).toEqual(unlockedAfterFirst);

    // First craft (and repeat craft does not re-unlock).
    world.setComponent(aliceEid, Inventory, slots({ itemId: "wood", count: 2 }, { itemId: "stone", count: 1 }));
    events = command(host, conn, "craft", { recipeId: "axe" });
    const craftTick = host.tick;
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_craft", unlockedAtTick: craftTick },
    });
    world.setComponent(aliceEid, Inventory, slots({ itemId: "wood", count: 2 }, { itemId: "stone", count: 1 }));
    events = command(host, conn, "craft", { recipeId: "axe" });
    expect(named(events, "achievement")).toHaveLength(0);
    expect(world.getComponent(aliceEid, Achievements)?.unlocked.first_craft).toBe(craftTick);

    // First meal.
    world.setComponent(aliceEid, Inventory, slots({ itemId: "berry", count: 1 }));
    events = command(host, conn, "use", { slot: 0 });
    const mealTick = host.tick;
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_meal", unlockedAtTick: mealTick },
    });

    // First campfire placed.
    teleportToOpenArea(world, aliceEid);
    world.setComponent(aliceEid, Inventory, slots({ itemId: "campfire", count: 1 }));
    let spot = findFreeSpotNear(world, aliceEid);
    events = command(host, conn, "place", { slot: 0, x: spot.x, y: spot.y });
    const campfireTick = host.tick;
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_campfire", unlockedAtTick: campfireTick },
    });

    // First plant.
    teleportToOpenArea(world, aliceEid);
    world.setComponent(aliceEid, Inventory, slots({ itemId: "berry", count: 1 }));
    spot = findFreeSpotNear(world, aliceEid);
    events = command(host, conn, "plant", { slot: 0, x: spot.x, y: spot.y });
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_plant", unlockedAtTick: host.tick },
    });

    // First fish.
    events = doSuccessfulFish(host, conn, aliceEid);
    expect(events).toContainEqual({
      name: "fish",
      payload: { entityId: aliceEid, success: true, itemId: "raw_fish", count: 1 },
    });
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_fish", unlockedAtTick: host.tick },
    });

    // First trade.
    teleportToOpenArea(world, aliceEid);
    const traderEid = world.findByKind("trader")[0]!;
    const trader = world.getTransform(traderEid)!;
    world.updateTransform(aliceEid, { x: trader.x, y: trader.y, space: "default" });
    world.setComponent(aliceEid, Inventory, slots({ itemId: "berry", count: 3 }));
    events = command(host, conn, "trade", { offerId: "berry_for_wood" });
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_trade", unlockedAtTick: host.tick },
    });

    // First hunt (kill a rabbit).
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    events = killCreature(host, conn, aliceEid, "rabbit");
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_hunt", unlockedAtTick: host.tick },
    });

    // Islet traveler via the default portal.
    const defaultPortal = world
      .findByKind("portal")
      .find((eid) => world.getTransform(eid)?.space === "default")!;
    const portalTransform = world.getTransform(defaultPortal)!;
    world.updateTransform(aliceEid, {
      x: portalTransform.x,
      y: portalTransform.y,
      space: "default",
    });
    conn.clear();
    host.step();
    events = conn.events();
    expect(events.some((event) => event.name === "travel")).toBe(true);
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "islet_traveler", unlockedAtTick: host.tick },
    });
    expect(world.getTransform(aliceEid)?.space).toBe("islet");

    // First night survived at day rollover.
    world.setTick(DAY_LENGTH_TICKS - 1);
    conn.clear();
    host.step(); // day 2 starts at tick 1200
    events = conn.events();
    expect(events).toContainEqual({
      name: "achievement",
      payload: {
        entityId: aliceEid,
        achievementId: "first_night_survived",
        unlockedAtTick: DAY_LENGTH_TICKS,
      },
    });
    expect(
      world.getComponent(aliceEid, Achievements)?.unlocked.first_night_survived,
    ).toBe(DAY_LENGTH_TICKS);

    // Collect unlocked ids and ensure they are unique and known.
    const unlocked = world.getComponent(aliceEid, Achievements)!.unlocked;
    for (const id of Object.keys(unlocked)) {
      expect(getAchievementDef(id)).toBeDefined();
    }
    expect(Object.keys(unlocked).sort()).toEqual(
      [
        "first_campfire",
        "first_craft",
        "first_fish",
        "first_gather",
        "first_hunt",
        "first_meal",
        "first_night_survived",
        "first_plant",
        "first_trade",
        "islet_traveler",
      ].sort(),
    );
  });
});

describe("factions and reputation", () => {
  it("changes reputation from survival actions with actor-scoped events and status queries", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    // Query status with empty payload / missing action.
    let events = command(host, conn, "faction");
    let factionEvent = named(events, "faction")[0];
    expect(factionEvent?.payload).toMatchObject({
      action: "status",
      entityId: aliceEid,
      pledgedFaction: null,
      reputation: { settlers: 0, keepers: 0 },
      day: host.tick >= 0 ? Math.floor(host.tick / DAY_LENGTH_TICKS) + 1 : 1,
    });
    expect(factionEvent?.payload.factions).toEqual([
      expect.objectContaining({
        id: "settlers",
        name: "岛民互助会",
        reputation: 0,
        pledged: false,
        supplyReady: false,
      }),
      expect.objectContaining({
        id: "keepers",
        name: "潮汐守望者",
        reputation: 0,
        pledged: false,
        supplyReady: false,
      }),
    ]);
    events = command(host, conn, "faction", { action: "dance" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "未知阵营操作" },
    });

    // Pledge.
    events = command(host, conn, "faction", { action: "pledge", factionId: "bogus" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "未知阵营" },
    });
    events = command(host, conn, "faction", { action: "pledge", factionId: "keepers" });
    const pledgeTick = host.tick;
    expect(events).toContainEqual({
      name: "reputation",
      payload: {
        entityId: aliceEid,
        factionId: "keepers",
        delta: 10,
        value: 10,
        reason: "pledge",
      },
    });
    expect(events).toContainEqual({
      name: "faction",
      payload: {
        action: "pledge",
        entityId: aliceEid,
        factionId: "keepers",
        pledgedFaction: "keepers",
        reputation: 10,
      },
    });
    expect(events).toContainEqual({
      name: "achievement",
      payload: { entityId: aliceEid, achievementId: "first_pledge", unlockedAtTick: pledgeTick },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "已效忠潮汐守望者" },
    });

    // Same pledge / other faction are rejected idempotently.
    events = command(host, conn, "faction", { action: "pledge", factionId: "keepers" });
    expect(named(events, "reputation")).toHaveLength(0);
    expect(named(events, "faction")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "已经效忠该阵营" },
    });
    events = command(host, conn, "faction", { action: "pledge", factionId: "settlers" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "已效忠其他阵营" },
    });
    expect(world.getComponent(aliceEid, Factions)?.pledgedFaction).toBe("keepers");
    expect(world.getComponent(aliceEid, Factions)?.reputation.keepers).toBe(10);

    // Keepers favour gathering, planting, fishing and sustainable living;
    // hunting a rabbit slightly lowers keepers standing.
    const repEvents: AnyEvent[] = [];
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    repEvents.push(...gatherKind(host, conn, aliceEid, "herb"));
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    repEvents.push(...gatherKind(host, conn, aliceEid, "berry_bush"));
    teleportToOpenArea(world, aliceEid);
    world.setComponent(aliceEid, Inventory, slots({ itemId: "berry", count: 1 }));
    let spot = findFreeSpotNear(world, aliceEid);
    repEvents.push(...command(host, conn, "plant", { slot: 0, x: spot.x, y: spot.y }));
    repEvents.push(...doSuccessfulFish(host, conn, aliceEid));
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    repEvents.push(...killCreature(host, conn, aliceEid, "rabbit"));
    const keepersSequence = named(repEvents, "reputation")
      .filter((event) => event.payload.factionId === "keepers")
      .map((event) => ({
        delta: event.payload.delta,
        value: event.payload.value,
        reason: event.payload.reason,
      }));
    expect(keepersSequence).toEqual([
      { delta: 2, value: 12, reason: "gather_herb" },
      { delta: 1, value: 13, reason: "gather_berry" },
      { delta: 2, value: 15, reason: "plant" },
      { delta: 2, value: 17, reason: "fish" },
      { delta: -2, value: 15, reason: "defeat_rabbit" },
    ]);
    expect(world.getComponent(aliceEid, Factions)?.reputation.keepers).toBe(15);

    // Settlers favour crafting/building, trade and defeating predators.
    const settlerEvents: AnyEvent[] = [];
    world.setComponent(
      aliceEid,
      Inventory,
      slots({ itemId: "wood", count: 3 }, { itemId: "stone", count: 2 }),
    );
    settlerEvents.push(...command(host, conn, "craft", { recipeId: "campfire" }));
    teleportToOpenArea(world, aliceEid);
    spot = findFreeSpotNear(world, aliceEid);
    settlerEvents.push(...command(host, conn, "place", { slot: 0, x: spot.x, y: spot.y }));
    teleportToOpenArea(world, aliceEid);
    const traderEid = world.findByKind("trader")[0]!;
    const trader = world.getTransform(traderEid)!;
    world.updateTransform(aliceEid, { x: trader.x, y: trader.y, space: "default" });
    world.setComponent(aliceEid, Inventory, slots({ itemId: "berry", count: 3 }));
    settlerEvents.push(...command(host, conn, "trade", { offerId: "berry_for_wood" }));
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    settlerEvents.push(...killCreature(host, conn, aliceEid, "boar"));
    const settlerSequence = named(settlerEvents, "reputation")
      .filter((event) => event.payload.factionId === "settlers")
      .map((event) => ({
        delta: event.payload.delta,
        value: event.payload.value,
        reason: event.payload.reason,
      }));
    expect(settlerSequence).toEqual([
      { delta: 1, value: 1, reason: "craft" },
      { delta: 2, value: 3, reason: "place_structure" },
      { delta: 2, value: 5, reason: "trade" },
      { delta: 6, value: 11, reason: "defeat_predator" },
    ]);
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(11);

    // Another participant's state and events are independent.
    const bobConn = new FakeConnection("bob");
    const bobEid = join(host, bobConn, "bob");
    expect(world.getComponent(bobEid, Factions)).toEqual(createInitialFactions());
    expect(world.getComponent(bobEid, Achievements)).toEqual({ unlocked: {} });
    step(host, 1);
    expect(
      bobConn
        .events()
        .filter((event) =>
          ["achievement", "reputation", "quest", "quest-progress", "quest-complete"].includes(
            event.name,
          ),
        ),
    ).toHaveLength(0);
  });

  it("unlocks a daily faction supply perk for pledged members with enough standing", async () => {
    const { host, conn, aliceEid } = await setupAlice();
    const world = host.server.world;

    let events = command(host, conn, "faction", { action: "supply" });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "尚未宣誓效忠阵营" },
    });

    // Pledge to keepers (10 rep) then raise standing via herb gathering.
    command(host, conn, "faction", { action: "pledge", factionId: "keepers" });
    for (let i = 0; i < 5; i += 1) gatherKind(host, conn, aliceEid, "herb");
    // 10 + 5 * 2 = 20 -> exactly at the supply threshold.
    expect(world.getComponent(aliceEid, Factions)?.reputation.keepers).toBe(
      FACTION_SUPPLY_REPUTATION,
    );

    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    events = command(host, conn, "faction", { action: "supply" });
    const day = Math.floor(host.tick / DAY_LENGTH_TICKS) + 1;
    expect(events).toContainEqual({
      name: "faction",
      payload: {
        action: "supply",
        entityId: aliceEid,
        factionId: "keepers",
        day,
        items: [
          { itemId: "herb", count: 1 },
          { itemId: "berry", count: 2 },
        ],
      },
    });
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "info", message: "领取了潮汐守望者补给" },
    });
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "berry")).toBe(2);
    expect(world.getComponent(aliceEid, Factions)?.lastSupplyDay).toBe(day);

    // Same-day repeat blocked without mutation/events.
    const before = world.getComponent(aliceEid, Inventory)!;
    events = command(host, conn, "faction", { action: "supply" });
    expect(named(events, "faction")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "今日已领取补给" },
    });
    expect(world.getComponent(aliceEid, Inventory)).toEqual(before);

    // Next day: full inventory fails atomically and keeps lastSupplyDay.
    world.setTick(day * DAY_LENGTH_TICKS + 10);
    world.setComponent(
      aliceEid,
      Inventory,
      slots(...new Array(8).fill({ itemId: "stone", count: 20 })),
    );
    events = command(host, conn, "faction", { action: "supply" });
    expect(named(events, "faction")).toHaveLength(0);
    expect(notices(events)).toContainEqual({
      name: "notice",
      payload: { level: "warn", message: "背包已满" },
    });
    expect(world.getComponent(aliceEid, Factions)?.lastSupplyDay).toBe(day);
    expect(world.getComponent(aliceEid, Inventory)?.slots[0]?.itemId).toBe("stone");

    // Free a slot and claim on the new day.
    world.setComponent(aliceEid, Inventory, createEmptyInventory());
    events = command(host, conn, "faction", { action: "supply" });
    expect(named(events, "faction")[0]?.payload).toMatchObject({
      action: "supply",
      factionId: "keepers",
      day: day + 1,
    });
    expect(world.getComponent(aliceEid, Factions)?.lastSupplyDay).toBe(day + 1);
    expect(countItem(world.getComponent(aliceEid, Inventory)!, "herb")).toBe(1);
  });

  it("clamps reputation to configured bounds and persists faction state", async () => {
    const { host, conn, aliceEid, store } = await setupAlice({
      worldId: "survival-prog-faction-persist",
    });
    const world = host.server.world;
    command(host, conn, "faction", { action: "pledge", factionId: "settlers" });
    const events: Array<{ name: string; payload?: unknown }> = [];
    const fakeCtx: GameContext = {
      world,
      tick: world.tick,
      dtMs: 50,
      tickRate: 20,
      worldId: "survival-prog-faction-persist",
      listSessions: () => [
        {
          sessionId: "fake-session",
          participantKey: "alice",
          entityId: aliceEid,
          connectedAtTick: 0,
        },
      ],
      getSession: () => undefined,
      bindEntity: () => undefined,
      unbindEntity: () => undefined,
      emitTo: (_sessionId, name, payload) => {
        events.push({ name, payload });
      },
      emitAll: (name, payload) => {
        events.push({ name, payload });
      },
    };
    expect(applyReputationDelta(fakeCtx, aliceEid, "settlers", 500, "test")).toBe(true);
    expect(world.getComponent(aliceEid, Factions)?.reputation.settlers).toBe(
      FACTION_REPUTATION_MAX,
    );
    expect(applyReputationDelta(fakeCtx, aliceEid, "settlers", 1, "test")).toBe(false);
    expect(applyReputationDelta(fakeCtx, aliceEid, "keepers", -500, "test")).toBe(true);
    expect(world.getComponent(aliceEid, Factions)?.reputation.keepers).toBe(
      -FACTION_REPUTATION_MAX,
    );
    expect(applyReputationDelta(fakeCtx, aliceEid, "keepers", -1, "test")).toBe(false);
    expect(applyReputationDelta(fakeCtx, aliceEid, "bogus", 5, "test")).toBe(false);
    expect(events).toHaveLength(2);
    const savedFactions = world.getComponent(aliceEid, Factions);
    const savedAchievements = world.getComponent(aliceEid, Achievements);

    await host.saveNow();
    const { host: restored } = await makeHost({
      store,
      worldId: "survival-prog-faction-persist",
      game: createSurvivalGame(),
    });
    const world2 = restored.server.world;
    expect(world2.getComponent(aliceEid, Factions)).toEqual(savedFactions);
    expect(world2.getComponent(aliceEid, Achievements)).toEqual(savedAchievements);
    const conn2 = new FakeConnection("alice-restored");
    expect(join(restored, conn2, "alice")).toBe(aliceEid);
    const status = command(restored, conn2, "faction", { action: "status" });
    expect(named(status, "faction")[0]?.payload.pledgedFaction).toBe("settlers");
    expect(named(status, "faction")[0]?.payload.reputation).toEqual({
      settlers: FACTION_REPUTATION_MAX,
      keepers: -FACTION_REPUTATION_MAX,
    });
  });
});

describe("offline evolution and progression", () => {
  it("preserves progression across snapshot restore and offline day crossings without events", async () => {
    const store = new MemoryWorldStore();
    const { host: host1, conn: conn1, aliceEid } = await setupAlice({
      store,
      worldId: "survival-prog-offline",
    });
    const world1 = host1.server.world;
    command(host1, conn1, "quest", { action: "accept", questId: "island_welcome" });
    gatherKind(host1, conn1, aliceEid, "berry_bush");
    // Also put the player on the night_guardian quest with two objectives done.
    world1.setComponent(aliceEid, QuestLog, {
      quests: {
        ...world1.getComponent(aliceEid, QuestLog)!.quests,
        night_guardian: {
          status: "active",
          progress: { spear: 1, hunt: 1, night: 0 },
          acceptedAtTick: 5,
          updatedAtTick: 5,
          completedAtTick: null,
        },
      },
    });
    world1.setTick(DAY_LENGTH_TICKS - 1);
    const savedAchievements = world1.getComponent(aliceEid, Achievements);

    await host1.saveNow();
    const snapshot = await store.load("survival-prog-offline");
    expect(snapshot).not.toBeNull();
    snapshot!.savedAt = 1_000_000;
    await store.save(snapshot!);

    const { host: host2 } = await makeHost({
      store,
      worldId: "survival-prog-offline",
      game: createSurvivalGame(),
      offlineProgress: { now: () => 1_000_000 + 50 },
    });
    expect(host2.tick).toBe(DAY_LENGTH_TICKS);
    const world2 = host2.server.world;
    const restoredLog = world2.getComponent(aliceEid, QuestLog)!;
    // Existing progress is untouched; the offline night advances only the
    // survive_night objective.
    expect(restoredLog.quests.island_welcome).toMatchObject({
      status: "active",
      progress: { berries: 1, wood: 0, water: 0 },
    });
    expect(restoredLog.quests.night_guardian).toMatchObject({
      status: "active",
      progress: { spear: 1, hunt: 1, night: 1 },
      acceptedAtTick: 5,
      completedAtTick: null,
    });
    expect(restoredLog.quests.night_guardian?.updatedAtTick).toBe(DAY_LENGTH_TICKS);
    const restoredAchievements = world2.getComponent(aliceEid, Achievements)!;
    expect(restoredAchievements.unlocked.first_gather).toBe(
      savedAchievements?.unlocked.first_gather,
    );
    expect(restoredAchievements.unlocked.first_night_survived).toBe(DAY_LENGTH_TICKS);
    expect(world2.getComponent(aliceEid, Factions)?.reputation.keepers).toBe(1);
    expect(world2.getComponent(aliceEid, Factions)?.pledgedFaction).toBeNull();

    // Offline notifications never fire; on reconnect the state is available.
    const conn2 = new FakeConnection("alice-offline");
    expect(join(host2, conn2, "alice")).toBe(aliceEid);
    conn2.clear();
    step(host2, 1);
    const reconnectEvents = conn2.events();
    expect(
      reconnectEvents.filter((event) =>
        ["quest", "quest-progress", "quest-complete", "achievement", "reputation"].includes(
          event.name,
        ),
      ),
    ).toHaveLength(0);
    const status = command(host2, conn2, "quest", { action: "status" });
    const nightView = named(status, "quest")[0]?.payload.quests.find(
      (quest: any) => quest.id === "night_guardian",
    );
    expect(nightView.status).toBe("active");
    expect(nightView.objectives.find((o: any) => o.id === "night")).toMatchObject({
      progress: 1,
      target: 1,
      done: true,
    });
  });

  it("offline night survival skips dead players and normalizes missing components", () => {
    const world = new World();
    for (const component of ALL_COMPONENTS) {
      world.registerComponentType(component as ComponentType<unknown>);
    }
    const alive = world.createEntity("player", {
      transform: { x: 10, y: 10, space: "default" },
      components: [
        [PlayerInfo, { name: "alive" }],
        [
          QuestLog,
          {
            quests: {
              night_guardian: {
                status: "active",
                progress: { spear: 1, hunt: 1, night: 0 },
                acceptedAtTick: 1,
                updatedAtTick: 1,
                completedAtTick: null,
              },
            },
          },
        ],
      ],
    });
    const dead = world.createEntity("player", {
      transform: { x: 12, y: 10, space: "default" },
      components: [
        [PlayerInfo, { name: "dead" }],
        [Dead, { respawnAtTick: 9999 }],
      ],
    });
    const noComponents = world.createEntity("player", {
      transform: { x: 14, y: 10, space: "default" },
      components: [[PlayerInfo, { name: "legacy" }]],
    });

    survivalGame.advanceOffline?.(world, {
      fromTick: 0,
      toTick: DAY_LENGTH_TICKS,
      elapsedTicks: DAY_LENGTH_TICKS,
      elapsedMs: DAY_LENGTH_TICKS * 50,
      appliedMs: DAY_LENGTH_TICKS * 50,
      tickRate: 20,
    });
    expect(world.getComponent(alive, QuestLog)?.quests.night_guardian?.progress.night).toBe(1);
    expect(world.getComponent(alive, Achievements)?.unlocked.first_night_survived).toBe(
      DAY_LENGTH_TICKS,
    );
    expect(world.getComponent(dead, Achievements)).toBeUndefined();
    expect(world.hasComponent(dead, QuestLog)).toBe(false);
    expect(world.getComponent(noComponents, Achievements)?.unlocked.first_night_survived).toBe(
      DAY_LENGTH_TICKS,
    );
  });
});
