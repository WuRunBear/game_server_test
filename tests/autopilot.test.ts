import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildMapPayload,
  Intent,
  Inventory,
  Needs,
  PlayerInfo,
  survivalGame,
  SURVIVAL_MAP,
} from "../games/survival/index.js";
import {
  autopilotExitCode,
  canAddItemToInventory,
  canCraftWithInventory,
  chooseCraftRecipe,
  chooseFleeDirection,
  chooseFoodSlot,
  collectAvailableToolTypes,
  createAutopilot,
  FALLBACK_ITEMS,
  FALLBACK_RECIPES,
  findNearestWaterTarget,
  findToolSlotForType,
  formatAutopilotUsage,
  isNearWater,
  nextStepToward,
  parseAutopilotArgs,
  runAutopilot,
  selectGatherTarget,
  type AutopilotClock,
  type AutopilotHandle,
  type AutopilotSummary,
  type SimpleMap,
} from "../scripts/autopilot.js";
import { silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { createTokenAuthenticator } from "../src/server/auth.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";
import type { WireEntity } from "../sdk/ts/protocol.js";

const SECRET = "autopilot-test-secret-token";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  label: string,
  timeoutMs = 1500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

interface Rig {
  host: WorldHost;
  gateway: WsGateway;
  url: string;
}

const rigs: Rig[] = [];
const handles: AutopilotHandle[] = [];

async function startRig(
  options: {
    tickRate?: number;
    authenticate?: ReturnType<typeof createTokenAuthenticator>;
    start?: boolean;
  } = {},
): Promise<Rig> {
  const host = await WorldHost.create({
    server: {
      game: survivalGame,
      worldId: "autopilot-test",
      tickRate: options.tickRate ?? 20,
      viewRadius: 64,
      logger: silentLogger(),
      ...(options.authenticate !== undefined ? { authenticate: options.authenticate } : {}),
    },
    store: new MemoryWorldStore(),
    logger: silentLogger(),
  });
  const gateway = new WsGateway({
    server: host.server,
    port: 0,
    host: "127.0.0.1",
    logger: silentLogger(),
    heartbeatIntervalMs: 0,
  });
  const address = await gateway.start();
  if (options.start !== false) host.start();
  const rig = { host, gateway, url: `ws://127.0.0.1:${address.port}` };
  rigs.push(rig);
  return rig;
}

function makeManualClock(): { clock: AutopilotClock; advance(ms: number): void } {
  let now = 0;
  return {
    clock: {
      now: () => now,
      setInterval: () => ({ cancel: () => {} }),
      setTimeout: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        if (typeof timer.unref === "function") timer.unref();
        return { cancel: () => clearTimeout(timer) };
      },
    },
    advance(ms: number): void {
      now += ms;
    },
  };
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    try {
      await handle.close("signal");
    } catch {
      // best effort
    }
  }
  for (const rig of rigs.splice(0)) {
    try {
      await rig.gateway.close();
    } catch {
      // best effort
    }
    try {
      await rig.host.stop();
    } catch {
      // best effort
    }
  }
});

// ---------------------------------------------------------------------------
// Pure decision helpers
// ---------------------------------------------------------------------------

describe("autopilot helpers", () => {
  it("chooses the best food slot for needs and health", () => {
    const slots = [
      null,
      { itemId: "wood", count: 5 },
      { itemId: "raw_meat", count: 2 },
      { itemId: "berry", count: 3 },
      { itemId: "herb", count: 1 },
    ];
    // Healthy: no threshold reached -> no eating.
    expect(
      chooseFoodSlot(
        slots,
        { hunger: 90, maxHunger: 100, thirst: 90, maxThirst: 100 },
        { current: 100, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBeNull();
    // Hungry but healthy: berry beats raw meat (negative health penalty).
    expect(
      chooseFoodSlot(
        slots,
        { hunger: 50, maxHunger: 100, thirst: 80, maxThirst: 100 },
        { current: 100, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBe(3);
    // Cooked meat beats raw meat when hungry.
    const withCooked = [
      { itemId: "raw_meat", count: 1 },
      { itemId: "cooked_meat", count: 1 },
    ];
    expect(
      chooseFoodSlot(
        withCooked,
        { hunger: 40, maxHunger: 100, thirst: 90, maxThirst: 100 },
        { current: 90, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBe(1);
    // Low health: herb heals when hunger/thirst are fine.
    expect(
      chooseFoodSlot(
        slots,
        { hunger: 90, maxHunger: 100, thirst: 90, maxThirst: 100 },
        { current: 30, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBe(4);
    // Low health avoids harmful raw meat when there is no safe food.
    expect(
      chooseFoodSlot(
        [{ itemId: "raw_meat", count: 1 }],
        { hunger: 50, maxHunger: 100, thirst: 90, maxThirst: 100 },
        { current: 30, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBeNull();
    // Critically starving: even rotten food is better than starving.
    expect(
      chooseFoodSlot(
        [{ itemId: "rotten", count: 1 }],
        { hunger: 10, maxHunger: 100, thirst: 90, maxThirst: 100 },
        { current: 80, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBe(0);
    // Only thirst is low: thirst-restoring food is chosen, non-food ignored.
    expect(
      chooseFoodSlot(
        [
          { itemId: "raw_meat", count: 1 },
          { itemId: "berry", count: 1 },
        ],
        { hunger: 90, maxHunger: 100, thirst: 40, maxThirst: 100 },
        { current: 100, max: 100 },
        FALLBACK_ITEMS,
      ),
    ).toBe(1);
    expect(chooseFoodSlot([], { hunger: 0, thirst: 0 }, { current: 0 }, FALLBACK_ITEMS)).toBeNull();
  });

  it("checks inventory capacity, tools, crafting and food presence", () => {
    expect(
      canAddItemToInventory([{ itemId: "berry", count: 9 }], "berry", FALLBACK_ITEMS, 1),
    ).toBe(true);
    expect(
      canAddItemToInventory([{ itemId: "berry", count: 10 }], "berry", FALLBACK_ITEMS, 1),
    ).toBe(false);
    expect(
      canAddItemToInventory(
        [{ itemId: "berr", count: 1 }, { itemId: "berry", count: 10 }],
        "berry",
        FALLBACK_ITEMS,
        1,
      ),
    ).toBe(false);
    expect(
      canAddItemToInventory([{ itemId: "berry", count: 10 }, null], "berry", FALLBACK_ITEMS, 1),
    ).toBe(true);
    expect(canAddItemToInventory([{ itemId: "berry", count: 1 }], "stone", FALLBACK_ITEMS, 1)).toBe(
      false,
    );

    const slots = [
      null,
      { itemId: "wood", count: 2 },
      { itemId: "stone", count: 1 },
      { itemId: "axe", count: 1 },
    ];
    const carried = collectAvailableToolTypes(slots, { tool: null, weapon: null }, FALLBACK_ITEMS);
    expect([...carried]).toEqual(["axe"]);
    expect(
      [...collectAvailableToolTypes(slots, { tool: "pickaxe", weapon: null }, FALLBACK_ITEMS)].sort(),
    ).toEqual(["axe", "pickaxe"]);
    expect(findToolSlotForType(slots, "axe", FALLBACK_ITEMS)).toBe(3);
    expect(findToolSlotForType(slots, "pickaxe", FALLBACK_ITEMS)).toBeNull();

    // Materials for axe but an axe is already carried -> no craft.
    expect(
      chooseCraftRecipe(
        slots,
        { tool: null, weapon: null },
        FALLBACK_ITEMS,
        FALLBACK_RECIPES,
      ),
    ).toBeNull();
    const noTool = [
      null,
      { itemId: "wood", count: 2 },
      { itemId: "stone", count: 1 },
      null,
    ];
    expect(
      chooseCraftRecipe(noTool, { tool: null, weapon: null }, FALLBACK_ITEMS, FALLBACK_RECIPES),
    ).toBe("axe");
    expect(
      chooseCraftRecipe(
        noTool,
        { tool: "axe", weapon: null },
        FALLBACK_ITEMS,
        FALLBACK_RECIPES,
      ),
    ).toBeNull();
    const moreStone = [
      null,
      { itemId: "wood", count: 2 },
      { itemId: "stone", count: 2 },
      null,
    ];
    expect(
      chooseCraftRecipe(
        moreStone,
        { tool: "axe", weapon: null },
        FALLBACK_ITEMS,
        FALLBACK_RECIPES,
      ),
    ).toBe("pickaxe");

    // Crafting consumes inputs, freeing slots in a full inventory for the output.
    const spear = { itemId: "spear", count: 1 };
    const full = [
      { itemId: "wood", count: 2 },
      { itemId: "stone", count: 1 },
      spear,
      spear,
      spear,
      spear,
      spear,
      spear,
    ];
    expect(
      canCraftWithInventory(
        full,
        { id: "axe", inputs: { wood: 2, stone: 1 } },
        FALLBACK_ITEMS,
      ),
    ).toBe(true);
    expect(
      canCraftWithInventory(
        [{ itemId: "wood", count: 1 }],
        { id: "axe", inputs: { wood: 2, stone: 1 } },
        FALLBACK_ITEMS,
      ),
    ).toBe(false);
  });

  it("finds water targets and paths around water / high-tide flooding", () => {
    const islandMap: SimpleMap = {
      width: 7,
      height: 7,
      tiles: [
        0, 0, 0, 0, 0, 0, 0,
        0, 2, 2, 2, 2, 2, 0,
        0, 2, 2, 2, 2, 2, 0,
        0, 2, 2, 2, 2, 2, 0,
        0, 2, 2, 2, 2, 2, 0,
        0, 2, 2, 2, 2, 2, 0,
        0, 0, 0, 0, 0, 0, 0,
      ],
    };
    expect(isNearWater(islandMap, 3.5, 3.5, 1.8)).toBe(false);
    expect(isNearWater(islandMap, 1.5, 3.5, 1.8)).toBe(true);
    const target = findNearestWaterTarget(islandMap, 3.5, 3.5, { drinkRange: 1.8 });
    expect(target).toEqual({ x: 3.5, y: 1.5, tileX: 3, tileY: 1, distance: 2 });
    expect(isNearWater(islandMap, target!.x, target!.y, 1.8)).toBe(true);
    expect(findNearestWaterTarget(islandMap, 3.5, 3.5, { drinkRange: 0.4 })).toBeNull();
    expect(findNearestWaterTarget(null, 0, 0)).toBeNull();

    // Direct vector without a map.
    const direct = nextStepToward(null, { x: 0, y: 0 }, { x: 3, y: 4 });
    expect(direct.reachable).toBe(true);
    expect(direct.arrived).toBe(false);
    expect(direct.dx).toBeCloseTo(0.6, 6);
    expect(direct.dy).toBeCloseTo(0.8, 6);
    const arrived = nextStepToward(null, { x: 1, y: 1 }, { x: 1.2, y: 1 }, { stopDistance: 0.3 });
    expect(arrived.arrived).toBe(true);
    expect(arrived.dx).toBe(0);
    expect(arrived.dy).toBe(0);

    // Water column splits the map; BFS must detour through the bottom row.
    const walled: SimpleMap = {
      width: 7,
      height: 5,
      tiles: [
        2, 2, 2, 0, 2, 2, 2,
        2, 2, 2, 0, 2, 2, 2,
        2, 2, 2, 0, 2, 2, 2,
        2, 2, 2, 0, 2, 2, 2,
        2, 2, 2, 2, 2, 2, 2,
      ],
    };
    let position = { x: 1.5, y: 2.5 };
    const destination = { x: 5.5, y: 2.5 };
    let reached = false;
    for (let index = 0; index < 80; index += 1) {
      const step = nextStepToward(walled, position, destination, { stopDistance: 0.3 });
      expect(step.reachable).toBe(true);
      if (step.arrived) {
        reached = true;
        break;
      }
      position = { x: position.x + step.dx * 0.45, y: position.y + step.dy * 0.45 };
      const tileX = Math.floor(position.x);
      const tileY = Math.floor(position.y);
      expect(walled.tiles[tileY * walled.width + tileX]).not.toBe(0);
    }
    expect(reached).toBe(true);

    // Blocked goal / unreachable island.
    const split: SimpleMap = {
      width: 5,
      height: 3,
      tiles: [2, 2, 0, 2, 2, 2, 2, 0, 2, 2, 2, 2, 0, 2, 2],
    };
    const unreachable = nextStepToward(split, { x: 0.5, y: 1.5 }, { x: 4.5, y: 1.5 });
    expect(unreachable.reachable).toBe(false);
    expect(nextStepToward(walled, { x: 1.5, y: 1.5 }, { x: 3.5, y: 1.5 }).reachable).toBe(false);

    // High tide blocks the floodable center tile; bot detours around it.
    const flat: SimpleMap = {
      width: 3,
      height: 3,
      tiles: [2, 2, 2, 2, 2, 2, 2, 2, 2],
      floodable: [4],
    };
    const low = nextStepToward(flat, { x: 0.5, y: 1.5 }, { x: 2.5, y: 1.5 });
    expect(low.dx).toBeCloseTo(1, 6);
    expect(low.dy).toBeCloseTo(0, 6);
    const high = nextStepToward(flat, { x: 0.5, y: 1.5 }, { x: 2.5, y: 1.5 }, { highTide: true });
    expect(high.reachable).toBe(true);
    expect(high.dx).toBeCloseTo(0, 6);
    expect(Math.abs(high.dy)).toBeCloseTo(1, 6);
  });

  it("selects resource targets by distance, food preference, tools, capacity and crop state", () => {
    const self = { entityId: 1, x: 2, y: 2, space: "default" };
    const entity = (
      id: number,
      kind: string,
      x: number,
      y: number,
      components: Record<string, unknown>,
      space = "default",
    ): WireEntity => ({
      id,
      kind,
      components,
      transform: { x, y, space },
    });
    const entities: WireEntity[] = [
      entity(1, "player", 2, 2, {}),
      entity(10, "berry_bush", 4, 2, { ResourceNode: { remaining: 3, respawnAtTick: 0 } }),
      entity(11, "stone", 3, 2, { ResourceNode: { remaining: 2, respawnAtTick: 0 } }),
      entity(12, "tree", 1.5, 2, { ResourceNode: { remaining: 3, respawnAtTick: 0 } }),
      entity(13, "berry_bush", 2.5, 2, { ResourceNode: { remaining: 0, respawnAtTick: 100 } }),
      entity(14, "crop", 2, 3, { Crop: { growth: 400, ready: true } }),
      entity(15, "crop", 2.1, 2, { Crop: { growth: 10, ready: false } }),
      entity(16, "iron_rock", 2, 1, { ResourceNode: { remaining: 2, respawnAtTick: 0 } }),
      entity(
        17,
        "berry_bush",
        2,
        2,
        { ResourceNode: { remaining: 3, respawnAtTick: 0 } },
        "islet",
      ),
      entity(18, "herb", 5, 2, { ResourceNode: { remaining: 2, respawnAtTick: 0 } }),
      entity(19, "mystery", 2.2, 2, { ResourceNode: { remaining: 1, respawnAtTick: 0 } }),
    ];

    // No tools, no food preference: closest is stone.
    const nearest = selectGatherTarget(entities, self, { items: FALLBACK_ITEMS });
    expect(nearest?.kind).toBe("stone");
    expect(nearest?.eid).toBe(11);

    // Food preference beats a closer stone; ready crop yields berry, unready skipped.
    const food = selectGatherTarget(entities, self, {
      items: FALLBACK_ITEMS,
      preferFood: true,
    });
    expect(food?.eid).toBe(14);
    expect(food?.kind).toBe("crop");
    expect(food?.yields).toBe("berry");

    // Tool available: trees are eligible when an axe is carried/equipped.
    const withAxe = selectGatherTarget(entities, self, {
      items: FALLBACK_ITEMS,
      availableToolTypes: new Set(["axe"]),
    });
    expect(withAxe?.eid).toBe(12);
    expect(withAxe?.requiresTool).toBe("axe");
    expect(withAxe?.yields).toBe("wood");

    const withPickaxe = selectGatherTarget(
      entities.filter((entry) => entry.id === 1 || entry.id === 16),
      self,
      {
        items: FALLBACK_ITEMS,
        availableToolTypes: new Set(["pickaxe"]),
        maxDistance: 1,
      },
    );
    expect(withPickaxe?.eid).toBe(16);
    expect(withPickaxe?.requiresTool).toBe("pickaxe");

    // Carrying capacity filters yields that would not fit.
    const noStone = selectGatherTarget(entities, self, {
      items: FALLBACK_ITEMS,
      canCarry: (itemId) => itemId !== "stone",
    });
    expect(noStone?.eid).toBe(14);

    // Excluded targets are skipped; depleted nodes and other spaces are ignored.
    const excluded = selectGatherTarget(entities, self, {
      items: FALLBACK_ITEMS,
      isExcluded: (eid) => eid === 11 || eid === 14,
    });
    expect(excluded?.eid).toBe(10);

    const onlyDepleted = entities.filter((entry) => entry.id === 1 || entry.id === 13 || entry.id === 17);
    expect(selectGatherTarget(onlyDepleted, self, { items: FALLBACK_ITEMS })).toBeNull();
  });

  it("chooses flee directions and exit codes", () => {
    expect(chooseFleeDirection(null, { x: 2, y: 2 }, [])).toBeNull();
    const direct = chooseFleeDirection(null, { x: 2, y: 2 }, [{ x: 1, y: 2 }]);
    expect(direct).not.toBeNull();
    expect(direct!.dx).toBeCloseTo(1, 6);
    expect(direct!.dy).toBeCloseTo(0, 6);
    const flat: SimpleMap = {
      width: 5,
      height: 5,
      tiles: new Array<number>(25).fill(2),
    };
    const mapFlee = chooseFleeDirection(flat, { x: 4.5, y: 2.5 }, [{ x: 3.5, y: 2.5 }]);
    expect(mapFlee).not.toBeNull();
    expect(Math.hypot(mapFlee!.dx, mapFlee!.dy)).toBeCloseTo(1, 6);
    expect(Math.abs(mapFlee!.dx)).toBeLessThan(1e-6);
    expect(Math.abs(mapFlee!.dy)).toBeCloseTo(1, 6);

    const base: Pick<AutopilotSummary, "joined" | "stopReason"> = {
      joined: true,
      stopReason: "duration",
    };
    expect(autopilotExitCode(base)).toBe(0);
    expect(autopilotExitCode({ joined: true, stopReason: "ticks" })).toBe(0);
    expect(autopilotExitCode({ joined: true, stopReason: "signal" })).toBe(0);
    expect(autopilotExitCode({ joined: true, stopReason: "disconnect" })).toBe(1);
    expect(autopilotExitCode({ joined: false, stopReason: "reject" })).toBe(1);
    expect(autopilotExitCode({ joined: false, stopReason: "connect_failed" })).toBe(1);
    expect(autopilotExitCode({ joined: false, stopReason: "connect_timeout" })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

describe("autopilot CLI args", () => {
  it("parses defaults, flags, env fallbacks and help", () => {
    const defaults = parseAutopilotArgs([], {});
    expect(defaults.ok).toBe(true);
    if (!defaults.ok) return;
    expect(defaults.value).toMatchObject({
      help: false,
      url: "ws://127.0.0.1:3000",
      durationSec: 60,
      durationMs: 60_000,
      intervalMs: 250,
      json: false,
      quiet: false,
    });
    expect(defaults.value.participantKey).toMatch(/^autopilot-[0-9a-f]+$/);
    expect(defaults.value.worldId).toBeUndefined();
    expect(defaults.value.token).toBeUndefined();
    expect(defaults.value.ticks).toBeUndefined();

    const help = parseAutopilotArgs(["--wat", "--help"], {});
    expect(help.ok && help.value.help).toBe(true);
    expect(formatAutopilotUsage()).toContain("--participant-key");
    expect(formatAutopilotUsage()).toContain("--duration");

    const flags = parseAutopilotArgs(
      [
        "--url",
        "ws://example.test:9/ws",
        "--world-id",
        "alpha",
        "--participant-key",
        "bot-1",
        "--token",
        "sekret-token",
        "--duration",
        "2.5",
        "--ticks",
        "7",
        "--interval-ms",
        "100",
        "--json",
        "--quiet",
      ],
      {},
    );
    expect(flags.ok).toBe(true);
    if (!flags.ok) return;
    expect(flags.value).toMatchObject({
      help: false,
      url: "ws://example.test:9/ws",
      worldId: "alpha",
      participantKey: "bot-1",
      token: "sekret-token",
      durationSec: 2.5,
      durationMs: 2500,
      ticks: 7,
      intervalMs: 100,
      json: true,
      quiet: true,
    });

    const equals = parseAutopilotArgs(
      ["--url=wss://example.test", "--duration=0", "--token=abc"],
      {},
    );
    expect(equals.ok).toBe(true);
    if (equals.ok) {
      expect(equals.value.url).toBe("wss://example.test");
      expect(equals.value.durationMs).toBe(0);
      expect(equals.value.token).toBe("abc");
    }

    const fromEnv = parseAutopilotArgs([], {
      WORLD_URL: "ws://env.test:3000",
      WORLD_ID: "env-world",
      PARTICIPANT_KEY: "env-bot",
      WORLD_TOKEN: "env-token",
      AUTH_TOKEN: "ignored-token",
    });
    expect(fromEnv.ok).toBe(true);
    if (fromEnv.ok) {
      expect(fromEnv.value).toMatchObject({
        url: "ws://env.test:3000",
        worldId: "env-world",
        participantKey: "env-bot",
        token: "env-token",
      });
    }

    const authFallback = parseAutopilotArgs([], { AUTH_TOKEN: "server-auth-token" });
    expect(authFallback.ok && authFallback.value.token).toBe("server-auth-token");

    const overridden = parseAutopilotArgs(["--url", "ws://flag.test:3000", "--token", "flag-token"], {
      WORLD_URL: "ws://env.test:3000",
      WORLD_TOKEN: "env-token",
      AUTH_TOKEN: "ignored-token",
    });
    expect(overridden.ok).toBe(true);
    if (overridden.ok) {
      expect(overridden.value.url).toBe("ws://flag.test:3000");
      expect(overridden.value.token).toBe("flag-token");
    }

    // Empty env values are ignored.
    const emptyEnv = parseAutopilotArgs([], {
      WORLD_URL: "",
      WORLD_ID: "",
      PARTICIPANT_KEY: "",
      WORLD_TOKEN: "",
      AUTH_TOKEN: "",
    });
    expect(emptyEnv.ok).toBe(true);
    if (emptyEnv.ok) {
      expect(emptyEnv.value.url).toBe("ws://127.0.0.1:3000");
      expect(emptyEnv.value.token).toBeUndefined();
    }
  });

  it("rejects invalid arguments clearly without echoing tokens", () => {
    const cases: Array<[string[], Record<string, string | undefined>]> = [
      [["--bogus"], {}],
      [["positional"], {}],
      [["--url"], {}],
      [["--url", "http://localhost:3000"], {}],
      [["--url", "not a url"], {}],
      [["--url="], {}],
      [["--world-id="], {}],
      [["--duration", "-1"], {}],
      [["--duration", "abc"], {}],
      [["--duration", "Infinity"], {}],
      [["--duration="], {}],
      [["--ticks", "0"], {}],
      [["--ticks", "-2"], {}],
      [["--ticks", "1.5"], {}],
      [["--interval-ms", "0"], {}],
      [["--interval-ms", "1.5"], {}],
      [["--interval-ms", "9999999"], {}],
      [["--participant-key="], {}],
      [["--participant-key", "x".repeat(129)], {}],
      [["--participant-key", "bad\u0001key"], {}],
      [["--token="], {}],
      [["--json=true"], {}],
      [["--quiet=1"], {}],
      [["--token", "bad\nkey"], {}],
      [["--token", "x".repeat(513)], {}],
    ];
    for (const [argv, env] of cases) {
      const result = parseAutopilotArgs(argv, env);
      expect(result.ok, `expected failure for ${JSON.stringify(argv)}`).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
    const longToken = "s".repeat(600);
    const tokenError = parseAutopilotArgs(["--token", longToken], {});
    expect(tokenError.ok).toBe(false);
    if (!tokenError.ok) expect(tokenError.error).not.toContain(longToken);
    const controlToken = "secret\u0007token";
    const controlError = parseAutopilotArgs(["--token", controlToken], {});
    expect(controlError.ok).toBe(false);
    if (!controlError.ok) expect(controlError.error).not.toContain("secret");
    const badEnvToken = parseAutopilotArgs([], { WORLD_TOKEN: "t".repeat(600) });
    expect(badEnvToken.ok).toBe(false);
    if (!badEnvToken.ok) expect(badEnvToken.error).not.toContain("t".repeat(100));
  });
});

// ---------------------------------------------------------------------------
// Integration with real WorldHost + WsGateway + survivalGame
// ---------------------------------------------------------------------------

describe("autopilot integration", () => {
  it("joins, moves, gathers, eats and drinks with no command errors and closes cleanly", async () => {
    const rig = await startRig({
      tickRate: 20,
      authenticate: createTokenAuthenticator(SECRET),
      start: false,
    });
    const manual = makeManualClock();
    const logs: string[] = [];
    const handle = createAutopilot({
      url: rig.url,
      participantKey: "auto-manual",
      token: SECRET,
      intervalMs: 100,
      durationMs: 0,
      connectTimeoutMs: 1000,
      log: (line) => logs.push(line),
      WebSocket,
      clock: manual.clock,
    });
    handles.push(handle);

    const ready = await handle.ready;
    expect(ready).toEqual({ joined: true });
    expect(handle.client.joined).toBe(true);
    const entityId = handle.client.entityId;
    expect(typeof entityId).toBe("number");
    const playerEid = entityId as number;
    const world = rig.host.server.world;

    // Remove predators so the gathering/eating/drinking checks are deterministic.
    for (const kind of ["boar", "wolf"]) {
      for (const eid of [...world.findByKind(kind)]) {
        if (world.getTransform(eid)?.space === "default") world.destroyEntity(eid);
      }
    }

    rig.host.step(); // delivers full state: self entity + map/content events
    await waitFor(() => {
      const self = handle.client.entities.get(playerEid);
      return self !== undefined && handle.getSummary().contentReceived;
    }, "initial full state");
    const initial = handle.getSummary();
    expect(initial.mapsReceived).toContain("default");
    expect(world.getComponent(playerEid, PlayerInfo)?.name).toBe("auto-manual");

    const drive = async (count: number): Promise<void> => {
      for (let index = 0; index < count; index += 1) {
        manual.advance(100);
        handle.step();
        await sleep(2);
        rig.host.step();
        rig.host.step();
        await sleep(3);
      }
    };

    // Phase 1: move + gather naturally for 5s of game time (50 decisions).
    await drive(50);
    rig.host.step();
    await sleep(5);
    const gathered = handle.getSummary();
    expect(gathered.commandsByName.move ?? 0).toBeGreaterThan(0);
    expect(gathered.commandsByName.gather ?? 0).toBeGreaterThan(0);
    expect(gathered.actions.move ?? 0).toBeGreaterThan(0);
    expect(gathered.actions.gather ?? 0).toBeGreaterThan(0);
    expect(Object.values(gathered.resourcesGathered).reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0);
    expect(gathered.final.inventory.length).toBeGreaterThan(0);

    // Phase 2: force hunger; the bot uses food from its inventory.
    const inventory = world.getComponent(playerEid, Inventory);
    expect(inventory).toBeDefined();
    const slots = (inventory?.slots ?? []).map((slot) =>
      slot !== null && slot !== undefined ? { ...slot } : null,
    );
    const berrySlotIndex = slots.findIndex((slot) => slot?.itemId === "berry");
    if (berrySlotIndex >= 0) {
      const existing = slots[berrySlotIndex];
      if (existing) slots[berrySlotIndex] = { ...existing, count: Math.max(existing.count, 5) };
    } else {
      const emptySlotIndex = slots.findIndex((slot) => slot === null);
      if (emptySlotIndex >= 0) slots[emptySlotIndex] = { itemId: "berry", count: 5 };
      else slots[0] = { itemId: "berry", count: 5 };
    }
    world.setComponent(playerEid, Inventory, { slots });
    world.setComponent(playerEid, Needs, {
      hunger: 30,
      maxHunger: 100,
      thirst: 95,
      maxThirst: 100,
    });
    rig.host.step();
    await waitFor(() => {
      const self = handle.client.entities.get(playerEid);
      const needs = self?.components?.Needs as { hunger?: number } | undefined;
      return typeof needs?.hunger === "number" && needs.hunger <= 30 && needs.hunger > 20;
    }, "hungry state sync");
    await drive(3);
    rig.host.step();
    await sleep(5);
    const afterEat = handle.getSummary();
    expect(afterEat.commandsByName.use ?? 0).toBeGreaterThan(0);
    expect(afterEat.actions.eat ?? 0).toBeGreaterThan(0);
    expect(world.getComponent(playerEid, Needs)?.hunger ?? 0).toBeGreaterThan(30);

    // Phase 3: teleport to the nearest shore, force thirst; the bot drinks.
    const mapPayload = buildMapPayload(SURVIVAL_MAP);
    const mapModel: SimpleMap = {
      width: mapPayload.width,
      height: mapPayload.height,
      tiles: mapPayload.tiles,
      floodable: mapPayload.floodable,
    };
    const transform = world.getTransform(playerEid);
    expect(transform).toBeDefined();
    const shore = findNearestWaterTarget(mapModel, transform!.x, transform!.y, {
      drinkRange: 1.8,
      highTide: false,
    });
    expect(shore).not.toBeNull();
    world.updateTransform(playerEid, { x: shore!.x, y: shore!.y });
    world.setComponent(playerEid, Intent, { dx: 0, dy: 0 });
    world.setComponent(playerEid, Needs, {
      hunger: 95,
      maxHunger: 100,
      thirst: 30,
      maxThirst: 100,
    });
    rig.host.step();
    await waitFor(() => {
      const self = handle.client.entities.get(playerEid);
      const needs = self?.components?.Needs as { thirst?: number } | undefined;
      const selfTransform = self?.transform;
      return (
        typeof needs?.thirst === "number" &&
        needs.thirst <= 30 &&
        needs.thirst > 20 &&
        selfTransform !== undefined &&
        Math.abs(selfTransform.x - shore!.x) < 1e-6 &&
        Math.abs(selfTransform.y - shore!.y) < 1e-6
      );
    }, "thirsty shore state sync");
    await drive(3);
    rig.host.step();
    await sleep(5);
    const afterDrink = handle.getSummary();
    expect(afterDrink.commandsByName.drink ?? 0).toBeGreaterThan(0);
    expect(afterDrink.actions.drink ?? 0).toBeGreaterThan(0);
    expect(world.getComponent(playerEid, Needs)?.thirst ?? 0).toBeGreaterThan(30);

    await handle.close("ticks");
    const summary: AutopilotSummary = handle.getSummary();
    expect(summary.joined).toBe(true);
    expect(summary.participantKey).toBe("auto-manual");
    expect(summary.stopReason).toBe("ticks");
    expect(summary.exitCode).toBe(0);
    expect(summary.entityId).toBe(playerEid);
    expect(summary.commandsSent).toBeGreaterThan(0);
    expect(summary.commandsOk).toBeGreaterThan(0);
    expect(summary.commandsErrors).toBe(0);
    expect(summary.lastCommandError).toBeNull();
    expect(summary.lastReject).toBeNull();
    expect(summary.final.alive).toBe(true);
    expect(summary.final.dead).toBe(false);
    expect(summary.final.health?.current ?? 0).toBeGreaterThan(0);
    expect(summary.final.needs).not.toBeNull();
    expect(summary.final.equipment).not.toBeNull();
    expect(Array.isArray(summary.final.inventory)).toBe(true);
    expect(summary.final.inventory.length).toBeGreaterThan(0);
    expect(summary.final.space).toBe("default");
    expect(summary.mapsReceived).toContain("default");
    expect(summary.contentReceived).toBe(true);
    expect(summary.decisions).toBeGreaterThanOrEqual(56);
    expect(handle.client.isOpen).toBe(false);
    expect(logs.some((line) => line.includes("joined world as auto-manual"))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(SECRET);
    }
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it("runs on a real timer until duration, cleans up, and redacts auth tokens", async () => {
    const rig = await startRig({
      tickRate: 50,
      authenticate: createTokenAuthenticator(SECRET),
      start: true,
    });
    const logs: string[] = [];
    const summary = await runAutopilot({
      url: rig.url,
      participantKey: "auto-timer",
      token: SECRET,
      durationMs: 450,
      intervalMs: 40,
      connectTimeoutMs: 2000,
      log: (line) => logs.push(line),
      WebSocket,
    });
    expect(summary.joined).toBe(true);
    expect(summary.participantKey).toBe("auto-timer");
    expect(summary.stopReason).toBe("duration");
    expect(summary.exitCode).toBe(0);
    expect(summary.entityId).not.toBeNull();
    expect(summary.durationMs).toBeGreaterThanOrEqual(300);
    expect(summary.commandsSent).toBeGreaterThan(0);
    expect(summary.commandsOk).toBeGreaterThan(0);
    expect(summary.commandsErrors).toBe(0);
    expect(summary.lastCommandError).toBeNull();
    expect(summary.contentReceived).toBe(true);
    expect(summary.mapsReceived).toContain("default");
    expect(summary.final.health).not.toBeNull();
    expect(summary.final.needs).not.toBeNull();
    const world = rig.host.server.world;
    const eid = summary.entityId as number;
    expect(world.hasEntity(eid)).toBe(true);
    expect(world.getComponent(eid, PlayerInfo)?.name).toBe("auto-timer");
    expect(logs.some((line) => line.includes("joined world as auto-timer"))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(SECRET);
    }
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it("returns nonzero summaries for rejected joins and unreachable servers without leaking tokens", async () => {
    const rig = await startRig({
      tickRate: 20,
      authenticate: createTokenAuthenticator(SECRET),
      start: false,
    });
    const wrongToken = "wrong-secret-token";
    const rejectedLogs: string[] = [];
    const rejected = await runAutopilot({
      url: rig.url,
      participantKey: "auto-reject",
      token: wrongToken,
      durationMs: 1000,
      intervalMs: 50,
      connectTimeoutMs: 1500,
      log: (line) => rejectedLogs.push(line),
      WebSocket,
    });
    expect(rejected.joined).toBe(false);
    expect(rejected.stopReason).toBe("reject");
    expect(rejected.lastReject).toBe("unauthorized");
    expect(rejected.exitCode).toBe(1);
    expect(rejected.entityId).toBeNull();
    expect(rejectedLogs.some((line) => line.includes("join rejected: unauthorized"))).toBe(true);
    for (const line of rejectedLogs) {
      expect(line).not.toContain(wrongToken);
      expect(line).not.toContain(SECRET);
    }
    expect(JSON.stringify(rejected)).not.toContain(wrongToken);
    expect(JSON.stringify(rejected)).not.toContain(SECRET);

    const probe = createServer();
    await new Promise<void>((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
    const failed = await runAutopilot({
      url: `ws://127.0.0.1:${port}`,
      participantKey: "auto-fail",
      durationMs: 1000,
      intervalMs: 50,
      connectTimeoutMs: 500,
      quiet: true,
      WebSocket,
    });
    expect(failed.joined).toBe(false);
    expect(failed.exitCode).toBe(1);
    expect(["connect_failed", "connect_timeout"]).toContain(failed.stopReason);
    expect(failed.entityId).toBeNull();
  });
});
