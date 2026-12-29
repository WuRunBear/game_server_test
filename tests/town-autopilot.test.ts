import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  DEFAULT_TOWN_SEED,
  TOWN_DEFAULT_VIEW_RADIUS,
  TILE_DOOR,
  TILE_GRASS,
  TILE_ROAD,
  TILE_WATER,
  TILE_BUILDING,
  createTownGame,
  generateTownMap,
  buildTownMapPayload,
} from "../games/town/index.js";
import {
  DEFAULT_TOWN_TILE_WALKABILITY,
  buildTownTargets,
  findNearestWalkableTile,
  formatTownAutopilotSummary,
  formatTownAutopilotUsage,
  formatTownChatMessage,
  isWalkableAt,
  isWalkableTileCode,
  makeTownChatLine,
  nextTownStepToward,
  parseTownAutopilotArgs,
  parseTownContentPayload,
  parseTownMapPayload,
  pickNextTownTarget,
  regionAt,
  runTownAutopilot,
  townAutopilotExitCode,
  type TownAutopilotSummary,
  type TownMapModel,
} from "../scripts/town-autopilot.js";
import { silentLogger } from "../src/core/logger.js";
import { createTokenAuthenticator } from "../src/server/auth.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";

const SECRET = "town-autopilot-test-secret-token";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Rig {
  host: WorldHost;
  gateway: WsGateway;
  url: string;
}

const rigs: Rig[] = [];

async function startTownRig(
  options: {
    counts?: { residentCount: number; wildlifeCount: number; domesticCount: number };
    authenticate?: ReturnType<typeof createTokenAuthenticator>;
    start?: boolean;
  } = {},
): Promise<Rig> {
  const counts = options.counts ?? { residentCount: 6, wildlifeCount: 12, domesticCount: 6 };
  const host = await WorldHost.create({
    server: {
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: counts.residentCount,
        wildlifeCount: counts.wildlifeCount,
        domesticCount: counts.domesticCount,
      }),
      worldId: "town-autopilot-test",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: silentLogger(),
      ...(options.authenticate !== undefined ? { authenticate: options.authenticate } : {}),
    },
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
  const rig: Rig = { host, gateway, url: `ws://127.0.0.1:${address.port}` };
  if (options.start !== false) host.start();
  rigs.push(rig);
  return rig;
}

afterEach(async () => {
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
// Pure helper tests
// ---------------------------------------------------------------------------

function smallTownMap(): TownMapModel {
  // 7x5 with a water column at x=3 (open passage only at y=3) and buildings.
  const width = 7;
  const height = 5;
  const tiles = [
    1, 1, 1, 0, 1, 1, 1,
    1, 7, 7, 0, 1, 7, 1,
    1, 7, 8, 0, 1, 1, 1,
    1, 1, 1, 1, 1, 2, 2,
    1, 1, 1, 0, 1, 1, 1,
  ];
  return {
    width,
    height,
    tiles,
    space: "default",
    game: "town",
    legend: {
      "0": { name: "water", walkable: false, cost: 0 },
      "1": { name: "grass", walkable: true, cost: 1 },
      "2": { name: "road", walkable: true, cost: 0.6 },
      "7": { name: "building", walkable: false, cost: 0 },
      "8": { name: "door", walkable: true, cost: 0.9 },
    },
    tileNames: { "0": "water", "1": "grass", "2": "road", "7": "building", "8": "door" },
    places: [
      { id: "plaza", kind: "poi", type: "plaza", name: "Town Plaza", tileX: 1, tileY: 0, x: 1.5, y: 0.5 },
      { id: "house", kind: "building", type: "home", name: "Home", tileX: 2, tileY: 2, x: 2.5, y: 2.5 },
    ],
    regions: [
      { id: "big", name: "Big Region", type: "meadow", x0: 0, y0: 0, x1: 6, y1: 4 },
      { id: "small", name: "Small Region", type: "park", x0: 1, y0: 1, x1: 2, y1: 2 },
    ],
    spawn: { x: 1, y: 0 },
  };
}

describe("town autopilot pure helpers", () => {
  it("parses real town map/content payloads into a steerable model", () => {
    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const payload = buildTownMapPayload(map);
    const parsed = parseTownMapPayload(payload);
    expect(parsed).not.toBeNull();
    expect(parsed!.width).toBe(128);
    expect(parsed!.height).toBe(128);
    expect(parsed!.tiles).toHaveLength(128 * 128);
    expect(parsed!.tiles).toEqual(map.tiles);
    expect(parsed!.space).toBe("default");
    expect(parsed!.game).toBe("town");
    expect(Object.keys(parsed!.legend)).toHaveLength(17);
    expect(parsed!.legend["11"]).toMatchObject({ name: "deep_forest", walkable: true, cost: 1.8 });
    expect(parsed!.legend["0"]).toMatchObject({ name: "water", walkable: false });
    expect(parsed!.legend["7"]).toMatchObject({ name: "building", walkable: false });
    expect(parsed!.tileNames["11"]).toBe("deep_forest");
    expect(parsed!.tileNames["16"]).toBe("trail");
    expect(parsed!.places).toHaveLength(51);
    expect(parsed!.regions).toHaveLength(17);
    expect(parsed!.spawn).toEqual(map.spawn);
    expect(parsed!.places.find((place) => place.id === "plaza")).toMatchObject({
      kind: "poi",
      type: "plaza",
      tileX: 66,
      tileY: 58,
      x: 66.5,
      y: 58.5,
    });
    expect(parsed!.places.find((place) => place.id === "town-hall")).toMatchObject({
      kind: "building",
      tileX: 74,
      tileY: 15,
    });

    // Buildings + POIs fallback when a payload omits the combined `places` list.
    const fallback = parseTownMapPayload({
      width: 4,
      height: 2,
      tiles: [1, 1, 1, 1, 1, 1, 1, 1],
      buildings: [{ id: "hut", type: "home", name: "Hut", x: 0, y: 0, w: 2, h: 1, door: { x: 1, y: 1 } }],
      pois: [{ id: "well", type: "well", name: "Well", x: 3, y: 0 }],
      biomes: { "1": "grass" },
    });
    expect(fallback).not.toBeNull();
    expect(fallback!.legend).toEqual({});
    expect(fallback!.places.map((place) => place.id)).toEqual(["hut", "well"]);
    expect(fallback!.places[0]).toMatchObject({ kind: "building", tileX: 1, tileY: 1 });
    expect(fallback!.places[1]).toMatchObject({ kind: "poi", tileX: 3, tileY: 0 });

    expect(parseTownMapPayload(null)).toBeNull();
    expect(parseTownMapPayload({ width: 0, height: 2, tiles: [] })).toBeNull();
    expect(parseTownMapPayload({ width: 2, height: 2, tiles: [1, 1, 1] })).toBeNull();

    const content = parseTownContentPayload({
      game: "town",
      roles: [{ id: "farmer" }, { id: "baker" }],
      places: [{ id: "plaza", name: "Town Plaza" }],
    });
    expect(content).toEqual({
      game: "town",
      roleIds: ["farmer", "baker"],
      placeNames: { plaza: "Town Plaza" },
    });
    expect(parseTownContentPayload("bad")).toBeNull();
  });

  it("resolves tile walkability from legend flags with a town fallback table", () => {
    expect(DEFAULT_TOWN_TILE_WALKABILITY[TILE_WATER]).toBe(false);
    expect(DEFAULT_TOWN_TILE_WALKABILITY[TILE_BUILDING]).toBe(false);
    expect(DEFAULT_TOWN_TILE_WALKABILITY[TILE_DOOR]).toBe(true);
    expect(DEFAULT_TOWN_TILE_WALKABILITY[TILE_GRASS]).toBe(true);
    expect(DEFAULT_TOWN_TILE_WALKABILITY[TILE_ROAD]).toBe(true);
    expect(isWalkableTileCode(0)).toBe(false);
    expect(isWalkableTileCode(7)).toBe(false);
    expect(isWalkableTileCode(11)).toBe(true);
    expect(isWalkableTileCode(16)).toBe(true);
    expect(isWalkableTileCode(99)).toBe(false);

    const legend = {
      "1": { name: "grass", walkable: false },
      "42": { name: "custom", walkable: true },
      "43": { name: "custom-blocked", walkable: false },
    };
    expect(isWalkableTileCode(1, legend)).toBe(false);
    expect(isWalkableTileCode(42, legend)).toBe(true);
    expect(isWalkableTileCode(43, legend)).toBe(false);
    // Known fallback still applies for codes without a legend entry.
    expect(isWalkableTileCode(11, legend)).toBe(true);

    const map = smallTownMap();
    expect(isWalkableAt(map, 0, 0)).toBe(true);
    expect(isWalkableAt(map, 3, 0)).toBe(false);
    expect(isWalkableAt(map, 1, 1)).toBe(false);
    expect(isWalkableAt(map, 2, 2)).toBe(true); // door is walkable
    expect(isWalkableAt(map, -1, 0)).toBe(false);
    expect(isWalkableAt(map, 7, 0)).toBe(false);
    expect(isWalkableAt(map, 0.5, 0.5)).toBe(false);

    const nearest = findNearestWalkableTile(map, 3, 0, 4);
    expect(nearest).not.toBeNull();
    expect(isWalkableAt(map, nearest!.tileX, nearest!.tileY)).toBe(true);
    expect(findNearestWalkableTile(map, 3, 0, 0)).toBeNull();
  });

  it("steers around non-walkable tiles with BFS and respects corner cutting", () => {
    const map = smallTownMap();
    // Direct vector without a map.
    const direct = nextTownStepToward(null, { x: 0, y: 0 }, { x: 3, y: 4 });
    expect(direct.reachable).toBe(true);
    expect(direct.arrived).toBe(false);
    expect(direct.dx).toBeCloseTo(0.6, 6);
    expect(direct.dy).toBeCloseTo(0.8, 6);
    const arrived = nextTownStepToward(null, { x: 1, y: 1 }, { x: 1.1, y: 1 }, { stopDistance: 0.2 });
    expect(arrived).toEqual({ dx: 0, dy: 0, arrived: true, reachable: true });

    // Water column at x=3 blocks the direct route on y=0..2; the passage is at y=3.
    let position = { x: 1.5, y: 0.5 };
    const destination = { x: 6.5, y: 0.5 };
    let reached = false;
    for (let index = 0; index < 200; index += 1) {
      const step = nextTownStepToward(map, position, destination, { stopDistance: 0.25 });
      expect(step.reachable).toBe(true);
      if (step.arrived) {
        reached = true;
        break;
      }
      expect(Math.hypot(step.dx, step.dy)).toBeCloseTo(1, 6);
      position = { x: position.x + step.dx * 0.4, y: position.y + step.dy * 0.4 };
      const tx = Math.floor(position.x);
      const ty = Math.floor(position.y);
      expect(isWalkableAt(map, tx, ty), `stepped onto non-walkable tile (${tx},${ty})`).toBe(true);
    }
    expect(reached).toBe(true);

    // Door tiles are walkable targets even though building tiles are not.
    const toDoor = nextTownStepToward(map, { x: 2.5, y: 3.5 }, { x: 2.5, y: 2.5 });
    expect(toDoor.reachable).toBe(true);
    expect(toDoor.dy).toBeLessThan(0);

    // Outside the same tile as goal: steer directly to target point.
    const sameTile = nextTownStepToward(map, { x: 1, y: 4 }, { x: 1.8, y: 4.2 });
    expect(sameTile.reachable).toBe(true);
    expect(sameTile.dx).toBeGreaterThan(0);

    // Unwalkable goal is unreachable.
    expect(nextTownStepToward(map, { x: 0.5, y: 0.5 }, { x: 3.5, y: 0.5 }).reachable).toBe(false);

    // Corner cutting: diagonal between two building tiles must be blocked.
    const diagonalMap: TownMapModel = {
      width: 2,
      height: 2,
      tiles: [1, 7, 7, 1],
      space: "default",
      game: null,
      legend: {
        "1": { name: "grass", walkable: true },
        "7": { name: "building", walkable: false },
      },
      tileNames: { "1": "grass", "7": "building" },
      places: [],
      regions: [],
      spawn: null,
    };
    expect(nextTownStepToward(diagonalMap, { x: 0.5, y: 0.5 }, { x: 1.5, y: 1.5 }).reachable).toBe(false);

    // Legend walkable flags override the fallback table in steering.
    const customLegendMap: TownMapModel = {
      width: 4,
      height: 1,
      tiles: [1, 1, 1, 1],
      space: "default",
      game: null,
      legend: { "1": { name: "grass", walkable: false } },
      tileNames: { "1": "grass" },
      places: [],
      regions: [],
      spawn: null,
    };
    expect(nextTownStepToward(customLegendMap, { x: 0.5, y: 0.5 }, { x: 3.5, y: 0.5 }).reachable).toBe(false);
  });

  it("picks the most specific region, builds targets and selects nearest unvisited ones", () => {
    const map = smallTownMap();
    expect(regionAt(map, 1.5, 1.5)).toMatchObject({ id: "small" });
    expect(regionAt(map, 0.5, 0.5)).toMatchObject({ id: "big" });
    expect(regionAt(map, 7.5, 0.5)).toBeNull();

    const targets = buildTownTargets(map);
    expect(targets.map((target) => target.key)).toEqual([
      "place:plaza",
      "place:house",
      "region:big",
      "region:small",
    ]);
    expect(targets.find((target) => target.key === "place:plaza")).toMatchObject({
      kind: "poi",
      name: "Town Plaza",
      x: 1.5,
      y: 0.5,
    });

    // Region center on water snaps to a nearby walkable tile.
    const waterRegionMap: TownMapModel = {
      ...map,
      places: [],
      regions: [
        { id: "orchard", name: "Orchard", type: "orchard", x0: 0, y0: 0, x1: 6, y1: 0 },
        { id: "lake", name: "Lake", type: "park", x0: 0, y0: 0, x1: 6, y1: 4 },
      ],
    };
    const regionTargets = buildTownTargets(waterRegionMap);
    expect(regionTargets.map((target) => target.key)).toEqual([
      "region:orchard",
      "region:lake",
    ]);
    for (const target of regionTargets) {
      expect(isWalkableAt(waterRegionMap, target.tileX, target.tileY)).toBe(true);
    }

    // Duplicate ids across places and regions stay namespaced.
    const dupMap: TownMapModel = {
      ...map,
      places: [{ ...map.places[0]!, id: "orchard" }],
      regions: [{ id: "orchard", name: "Orchard", type: "orchard", x0: 0, y0: 0, x1: 1, y1: 1 }],
    };
    const dupTargets = buildTownTargets(dupMap);
    expect(dupTargets.map((target) => target.key)).toEqual(["place:orchard", "region:orchard"]);

    const completed = new Set<string>();
    const nearest = pickNextTownTarget(targets, { x: 1.5, y: 0.5 }, completed);
    expect(nearest?.key).toBe("place:plaza");
    completed.add("place:plaza");
    completed.add("region:small");
    completed.add("region:big");
    const next = pickNextTownTarget(targets, { x: 1.5, y: 0.5 }, completed);
    expect(next?.key).toBe("place:house");
    const excluded = new Set<string>(["place:house"]);
    const withoutHouse = pickNextTownTarget(targets, { x: 1.5, y: 0.5 }, completed, excluded);
    expect(withoutHouse).toBeNull();
    expect(
      pickNextTownTarget(
        targets,
        { x: 1.5, y: 0.5 },
        new Set(targets.map((target) => target.key)),
      ),
    ).toBeNull();

    // Ties break deterministically by key.
    const tieTargets = [
      { key: "place:b", id: "b", kind: "poi" as const, type: "x", name: "B", x: 1, y: 0, tileX: 1, tileY: 0 },
      { key: "place:a", id: "a", kind: "poi" as const, type: "x", name: "A", x: -1, y: 0, tileX: -1, tileY: 0 },
    ];
    expect(pickNextTownTarget(tieTargets, { x: 0, y: 0 }, new Set())?.key).toBe("place:a");
  });

  it("builds bounded bilingual chat lines with the bot label and checks exit codes", () => {
    const zh = makeTownChatLine("town-bot-1234", 0, { placeName: "Town Plaza", residents: 5, animals: 9 });
    expect(zh).toContain("[town-bot-1234]");
    expect(zh.length).toBeLessThanOrEqual(120);
    expect(/[\u4e00-\u9fff]/.test(zh)).toBe(true);

    const en = makeTownChatLine("town-bot-1234", 1, { placeName: "Town Plaza" });
    expect(en).toContain("[town-bot-1234]");
    expect(en).toContain("Town Plaza");

    const countsZh = makeTownChatLine("bot", 2, { regionName: "Town Center", residents: 6, animals: 18 });
    expect(countsZh).toContain("6");
    expect(countsZh).toContain("18");
    const countsEn = makeTownChatLine("bot", 3, { regionName: "Town Center", residents: 6, animals: 18 });
    expect(countsEn).toContain("6 residents");
    expect(countsEn).toContain("18 animals");

    const longLabel = makeTownChatLine("x".repeat(200), 0, { placeName: "p".repeat(200) });
    expect(longLabel.length).toBeLessThanOrEqual(120);
    expect(longLabel.startsWith("[")).toBe(true);
    const controls = makeTownChatLine("bad\u0000name\n", 1, { placeName: "line\nbreak" });
    expect(controls).not.toMatch(/[\u0000-\u001f\u007f]/);

    expect(formatTownChatMessage("  \n\t ")).toBeNull();
    expect(formatTownChatMessage("hello\u0007world\n")).toBe("hello world");
    expect(formatTownChatMessage("x".repeat(300))?.length).toBe(120);

    const base: Pick<TownAutopilotSummary, "joined" | "stopReason"> = {
      joined: true,
      stopReason: "duration",
    };
    expect(townAutopilotExitCode(base)).toBe(0);
    expect(townAutopilotExitCode({ joined: true, stopReason: "signal" })).toBe(0);
    expect(townAutopilotExitCode({ joined: true, stopReason: "disconnect" })).toBe(1);
    expect(townAutopilotExitCode({ joined: false, stopReason: "reject" })).toBe(1);
    expect(townAutopilotExitCode({ joined: false, stopReason: "connect_failed" })).toBe(1);
    expect(townAutopilotExitCode({ joined: false, stopReason: "connect_timeout" })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

describe("town autopilot CLI args", () => {
  it("parses defaults, flags, env fallbacks and help", () => {
    const defaults = parseTownAutopilotArgs([], {});
    expect(defaults.ok).toBe(true);
    if (!defaults.ok) return;
    expect(defaults.value).toMatchObject({
      help: false,
      url: "ws://127.0.0.1:3000",
      durationSec: 30,
      durationMs: 30_000,
      intervalMs: 200,
      json: false,
      quiet: false,
    });
    expect(defaults.value.participantKey).toMatch(/^town-bot-[0-9a-f]+$/);
    expect(defaults.value.worldId).toBeUndefined();
    expect(defaults.value.token).toBeUndefined();

    const help = parseTownAutopilotArgs(["--wat", "--help"], {});
    expect(help.ok && help.value.help).toBe(true);
    expect(formatTownAutopilotUsage()).toContain("--participant-key");
    expect(formatTownAutopilotUsage()).toContain("--duration");
    expect(formatTownAutopilotUsage()).toContain("--interval-ms");

    const flags = parseTownAutopilotArgs(
      [
        "--url",
        "ws://example.test:9/ws",
        "--world-id",
        "alpha",
        "--participant-key",
        "town-bot-1",
        "--token",
        "sekret-token",
        "--duration",
        "12.5",
        "--interval-ms",
        "150",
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
      participantKey: "town-bot-1",
      token: "sekret-token",
      durationSec: 12.5,
      durationMs: 12_500,
      intervalMs: 150,
      json: true,
      quiet: true,
    });

    const equals = parseTownAutopilotArgs(
      ["--url=wss://example.test", "--duration=3600", "--token=abc"],
      {},
    );
    expect(equals.ok).toBe(true);
    if (equals.ok) {
      expect(equals.value.url).toBe("wss://example.test");
      expect(equals.value.durationMs).toBe(3_600_000);
      expect(equals.value.token).toBe("abc");
    }

    const fromEnv = parseTownAutopilotArgs([], {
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
    const authFallback = parseTownAutopilotArgs([], { AUTH_TOKEN: "server-auth-token" });
    expect(authFallback.ok && authFallback.value.token).toBe("server-auth-token");

    const emptyEnv = parseTownAutopilotArgs([], {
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
      [["--duration", "0"], {}],
      [["--duration", "-1"], {}],
      [["--duration", "3601"], {}],
      [["--duration", "abc"], {}],
      [["--duration", "Infinity"], {}],
      [["--duration="], {}],
      [["--interval-ms", "0"], {}],
      [["--interval-ms", "49"], {}],
      [["--interval-ms", "60001"], {}],
      [["--interval-ms", "150.5"], {}],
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
      const result = parseTownAutopilotArgs(argv, env);
      expect(result.ok, `expected failure for ${JSON.stringify(argv)}`).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
    const longToken = "s".repeat(600);
    const tokenError = parseTownAutopilotArgs(["--token", longToken], {});
    expect(tokenError.ok).toBe(false);
    if (!tokenError.ok) expect(tokenError.error).not.toContain(longToken);
    const controlToken = "secret\u0007token";
    const controlError = parseTownAutopilotArgs(["--token", controlToken], {});
    expect(controlError.ok).toBe(false);
    if (!controlError.ok) expect(controlError.error).not.toContain("secret");
    const badEnvToken = parseTownAutopilotArgs([], { WORLD_TOKEN: "t".repeat(600) });
    expect(badEnvToken.ok).toBe(false);
    if (!badEnvToken.ok) expect(badEnvToken.error).not.toContain("t".repeat(100));
  });
});

// ---------------------------------------------------------------------------
// Integration with real WorldHost + WsGateway + town game
// ---------------------------------------------------------------------------

describe("town autopilot integration", () => {
  it("joins a live town, moves, visits places/regions, chats and reports sane stats", async () => {
    const rig = await startTownRig({
      counts: { residentCount: 6, wildlifeCount: 12, domesticCount: 6 },
      authenticate: createTokenAuthenticator(SECRET),
    });
    const logs: string[] = [];
    const summary = await runTownAutopilot({
      url: rig.url,
      participantKey: "town-auto",
      token: SECRET,
      durationMs: 2400,
      intervalMs: 150,
      connectTimeoutMs: 2000,
      log: (line) => logs.push(line),
      WebSocket,
    });

    expect(summary.joined).toBe(true);
    expect(summary.participantKey).toBe("town-auto");
    expect(summary.stopReason).toBe("duration");
    expect(summary.exitCode).toBe(0);
    expect(summary.entityId).not.toBeNull();
    expect(summary.durationMs).toBeGreaterThanOrEqual(2000);
    expect(summary.decisions).toBeGreaterThanOrEqual(5);
    expect(summary.tick).toBeGreaterThan(0);
    expect(summary.tickRate).toBe(20);
    expect(summary.game).toBe("town");
    expect(summary.contentReceived).toBe(true);
    expect(summary.mapsReceived).toEqual(["default"]);

    // Valid commands only: move + say, no handler/rate errors.
    expect(summary.commandsSent).toBeGreaterThan(0);
    expect(summary.commandsOk).toBeGreaterThan(0);
    expect(summary.commandsErrors).toBe(0);
    expect(summary.lastCommandError).toBeNull();
    expect(summary.lastReject).toBeNull();
    expect(summary.lastError).toBeNull();
    expect(summary.commandsPending).toBeLessThanOrEqual(2);
    expect(summary.commandsOk + summary.commandsErrors + summary.commandsPending).toBe(
      summary.commandsSent,
    );
    expect(summary.commandsByName.move ?? 0).toBeGreaterThan(0);
    expect(summary.commandsByName.say ?? 0).toBeGreaterThanOrEqual(1);
    expect(summary.actions.move).toBeGreaterThan(0);
    expect(summary.actions.explore).toBeGreaterThanOrEqual(1);

    // Chat: at least one bounded bilingual line containing the bot label.
    expect(summary.chatsSent).toBeGreaterThanOrEqual(1);
    expect(summary.lastChat).not.toBeNull();
    expect(summary.lastChat).toContain("[town-auto]");
    expect((summary.lastChat ?? "").length).toBeLessThanOrEqual(120);
    expect(summary.lastChat).not.toMatch(/[\u0000-\u001f\u007f]/);

    // Movement and visits on the real 128x128 town map.
    expect(summary.distanceMoved).toBeGreaterThan(2);
    expect(summary.positionsSampled).toBeGreaterThan(0);
    expect(summary.regionsVisited).toContain("town-center");
    expect(summary.placesVisited.length).toBeGreaterThanOrEqual(1);
    expect(summary.placesVisited).toContain("plaza");
    expect(summary.poisVisited).toContain("plaza");
    expect(summary.targetsSkipped).toBe(0);

    // Observed residents/animals from replicated components, unique by entity id.
    expect(summary.residentsObserved).toBe(6);
    expect(summary.animalsObserved).toBe(18);
    expect(
      Object.values(summary.residentsByRole).reduce((sum, count) => sum + count, 0),
    ).toBe(6);
    expect(
      Object.values(summary.animalsBySpecies).reduce((sum, count) => sum + count, 0),
    ).toBe(18);
    expect(summary.animalsBySpecies.deer ?? 0).toBeGreaterThan(0);

    // Events seen include join map/content and our chat broadcast.
    expect(summary.eventsSeen).toBeGreaterThan(0);
    expect(summary.eventsByName.map ?? 0).toBeGreaterThanOrEqual(1);
    expect(summary.eventsByName.content ?? 0).toBeGreaterThanOrEqual(1);
    expect(summary.eventsByName.chat ?? 0).toBeGreaterThanOrEqual(1);
    expect(summary.chatMessagesSeen).toBeGreaterThanOrEqual(1);

    // Final snapshot matches the live server world.
    expect(summary.final.space).toBe("default");
    expect(summary.final.position).not.toBeNull();
    expect(summary.final.tile).not.toBeNull();
    expect(summary.final.tile?.walkable).toBe(true);
    expect(summary.final.tile?.name).toEqual(expect.any(String));
    expect(summary.final.region).toMatchObject({ id: expect.any(String), name: expect.any(String) });
    expect(summary.final.target).toEqual(expect.any(String));

    const world = rig.host.server.world;
    const eid = summary.entityId as number;
    expect(world.hasEntity(eid)).toBe(true);
    expect(world.getKind(eid)).toBe("visitor");
    const visitorInfo = world.getComponent(eid, (await import("../games/town/index.js")).VisitorInfo);
    expect(visitorInfo?.name).toBe("town-auto");

    // No token leaks anywhere.
    expect(logs.some((line) => line.includes("joined world as town-auto"))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(SECRET);
    }
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(formatTownAutopilotSummary(summary)).toContain("town autopilot summary");
    expect(formatTownAutopilotSummary(summary)).not.toContain(SECRET);
  });

  it("still starts and exits cleanly when map/content arrive late", async () => {
    const rig = await startTownRig({
      counts: { residentCount: 3, wildlifeCount: 0, domesticCount: 0 },
      start: false,
    });
    const runPromise = runTownAutopilot({
      url: rig.url,
      participantKey: "town-late",
      durationMs: 1600,
      intervalMs: 100,
      connectTimeoutMs: 2000,
      quiet: true,
      WebSocket,
    });
    // Start ticking after the bot has connected, so map/content/entities arrive late.
    await sleep(450);
    rig.host.start();
    const summary = await runPromise;
    expect(summary.joined).toBe(true);
    expect(summary.stopReason).toBe("duration");
    expect(summary.exitCode).toBe(0);
    expect(summary.contentReceived).toBe(true);
    expect(summary.mapsReceived).toEqual(["default"]);
    expect(summary.commandsErrors).toBe(0);
    expect(summary.distanceMoved).toBeGreaterThan(0);
    expect(summary.residentsObserved).toBe(3);
    expect(summary.animalsObserved).toBe(0);
    expect(summary.placesVisited.length + summary.regionsVisited.length).toBeGreaterThan(0);
  });

  it("returns a nonzero summary for rejected joins without leaking tokens", async () => {
    const rig = await startTownRig({
      counts: { residentCount: 3, wildlifeCount: 0, domesticCount: 0 },
      authenticate: createTokenAuthenticator(SECRET),
    });
    const wrongToken = "wrong-town-secret-token";
    const logs: string[] = [];
    const summary = await runTownAutopilot({
      url: rig.url,
      participantKey: "town-reject",
      token: wrongToken,
      durationMs: 1000,
      intervalMs: 100,
      connectTimeoutMs: 1500,
      log: (line) => logs.push(line),
      WebSocket,
    });
    expect(summary.joined).toBe(false);
    expect(summary.stopReason).toBe("reject");
    expect(summary.lastReject).toBe("unauthorized");
    expect(summary.exitCode).toBe(1);
    expect(summary.entityId).toBeNull();
    expect(summary.commandsSent).toBe(0);
    expect(logs.some((line) => line.includes("join rejected: unauthorized"))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(wrongToken);
      expect(line).not.toContain(SECRET);
    }
    expect(JSON.stringify(summary)).not.toContain(wrongToken);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });
});
