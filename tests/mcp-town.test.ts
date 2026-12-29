import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  parseMcpArgs,
  startMcpWorldAgent,
  type McpWorldAgentHandle,
  type McpWorldAgentOptions,
} from "../agents/mcp-server.js";
import {
  DEFAULT_TOWN_SEED,
  TOWN_DEFAULT_VIEW_RADIUS,
  buildTownMapPayload,
  createTownGame,
  generateTownMap,
} from "../games/town/index.js";
import { silentLogger } from "../src/core/logger.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";
import type { WireEntity } from "../sdk/ts/protocol.js";

const TOWN_COUNTS = { residentCount: 12, wildlifeCount: 20, domesticCount: 10 };

interface Rig {
  host: WorldHost;
  gateway: WsGateway;
  url: string;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolResultShape {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

interface ToolCallOutcome {
  response: JsonRpcResponse;
  isError: boolean;
  payload: any;
}

interface TestAgent {
  handle: McpWorldAgentHandle;
  input: PassThrough;
  output: PassThrough;
  logs: string[];
  rawRequest(method: string, params?: unknown): Promise<JsonRpcResponse>;
  rawToolCall(name: string, args?: unknown): Promise<JsonRpcResponse>;
  callTool(name: string, args?: unknown): Promise<ToolCallOutcome>;
}

const rigs: Rig[] = [];
const agents: TestAgent[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

async function startTownRig(): Promise<Rig> {
  const host = await WorldHost.create({
    server: {
      game: createTownGame({ seed: DEFAULT_TOWN_SEED, ...TOWN_COUNTS }),
      worldId: "mcp-town-test",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: silentLogger(),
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
  host.start();
  rigs.push(rig);
  return rig;
}

function createAgent(url: string, overrides: Partial<McpWorldAgentOptions> = {}): TestAgent {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs: string[] = [];
  const responses: JsonRpcResponse[] = [];
  let outputBuffer = "";
  output.on("data", (chunk: Buffer | string) => {
    outputBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newlineIndex = outputBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = outputBuffer.slice(0, newlineIndex).trim();
      outputBuffer = outputBuffer.slice(newlineIndex + 1);
      if (line.length > 0) responses.push(JSON.parse(line) as JsonRpcResponse);
      newlineIndex = outputBuffer.indexOf("\n");
    }
  });
  const handle = startMcpWorldAgent({
    url,
    participantKey: "town-tester",
    WebSocket,
    input,
    output,
    log: (line) => logs.push(line),
    connectTimeoutMs: 3000,
    commandTimeoutMs: 2000,
    ...overrides,
  });
  let nextId = 1;
  const waitForResponse = (id: number): Promise<JsonRpcResponse> =>
    waitFor(
      () => responses.find((response) => response.id === id),
      `JSON-RPC response id ${id}`,
    );
  const rawRequest = (method: string, params?: unknown): Promise<JsonRpcResponse> => {
    const id = nextId++;
    const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    input.write(JSON.stringify(message) + "\n");
    return waitForResponse(id);
  };
  const rawToolCall = (name: string, args?: unknown): Promise<JsonRpcResponse> => {
    const params: Record<string, unknown> = { name };
    if (args !== undefined) params.arguments = args;
    return rawRequest("tools/call", params);
  };
  const agent: TestAgent = {
    handle,
    input,
    output,
    logs,
    rawRequest,
    rawToolCall,
    async callTool(name: string, args?: unknown): Promise<ToolCallOutcome> {
      const response = await rawToolCall(name, args);
      expect(response.error).toBeUndefined();
      const result = response.result as ToolResultShape;
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]?.type).toBe("text");
      return {
        response,
        isError: result.isError === true,
        payload: JSON.parse(result.content[0]?.text ?? "null"),
      };
    },
  };
  agents.push(agent);
  return agent;
}

async function waitForJoined(agent: TestAgent, timeoutMs = 3000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  for (;;) {
    const { payload } = await agent.callTool("world_status");
    last = payload;
    if (payload.joined === true && payload.connected === true) return payload;
    if (Date.now() > deadline) throw new Error(`timeout waiting for join: ${JSON.stringify(last)}`);
    await sleep(10);
  }
}

async function waitForToolSuccess(
  agent: TestAgent,
  name: string,
  args: unknown,
  predicate: (payload: any) => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  for (;;) {
    const outcome = await agent.callTool(name, args);
    last = outcome.payload;
    if (!outcome.isError && predicate(outcome.payload)) return outcome.payload;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
    }
    await sleep(10);
  }
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.handle.close();
    } catch {
      // best effort
    }
    agent.input.end();
    agent.output.destroy();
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

describe("MCP town world support", () => {
  it("reports town status/counts and serves map JSON, ASCII (full and windowed) and content", async () => {
    const rig = await startTownRig();
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(3000);
    const status = await waitForJoined(agent);

    // Wait for join-delivered map/content and full entity cache.
    await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.game === "town" && payload.width === 128,
      "town map payload",
    );
    await waitForToolSuccess(
      agent,
      "world_content",
      undefined,
      (payload) => payload.game === "town" && Array.isArray(payload.residents),
      "town content payload",
    );
    await waitForToolSuccess(
      agent,
      "world_observe",
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "town self entity",
    );

    // world_status: game detection and entity kind/role counts.
    const townStatus = (await agent.callTool("world_status")).payload;
    expect(townStatus).toMatchObject({
      participantKey: "town-tester",
      joined: true,
      connected: true,
      game: "town",
      entityCount: 1 + TOWN_COUNTS.residentCount + TOWN_COUNTS.wildlifeCount + TOWN_COUNTS.domesticCount + 1,
      counts: {
        residents: TOWN_COUNTS.residentCount,
        animals: TOWN_COUNTS.wildlifeCount + TOWN_COUNTS.domesticCount,
        visitors: 1,
      },
    });
    expect(townStatus.entityKinds.resident).toBe(TOWN_COUNTS.residentCount);
    expect(townStatus.entityKinds.visitor).toBe(1);
    expect(townStatus.entityKinds.world).toBe(1);
    expect(townStatus.entityKinds.deer).toBeGreaterThan(0);
    expect(townStatus.entityKinds.wolf).toBeGreaterThan(0);

    // world_map JSON returns the raw town payload.
    const rawMap = buildTownMapPayload(generateTownMap(DEFAULT_TOWN_SEED));
    const mapJson = await agent.callTool("world_map");
    expect(mapJson.isError).toBe(false);
    expect(mapJson.payload).toEqual(rawMap);
    expect(mapJson.payload.width).toBe(128);
    expect(mapJson.payload.height).toBe(128);
    expect(mapJson.payload.tiles).toHaveLength(128 * 128);
    expect(Object.keys(mapJson.payload.legend)).toHaveLength(17);
    expect(Object.keys(mapJson.payload.biomes).sort()).toEqual(
      Object.keys(mapJson.payload.legend).sort(),
    );
    expect(mapJson.payload.places).toHaveLength(51);
    expect(mapJson.payload.regions).toHaveLength(17);

    // world_map ASCII: 17 distinct symbols, no mislabeling of deep_forest/rock etc.
    const fullAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(fullAscii.isError).toBe(false);
    expect(fullAscii.payload.width).toBe(128);
    expect(fullAscii.payload.height).toBe(128);
    expect(fullAscii.payload.rows).toHaveLength(128);
    expect(fullAscii.payload.rows.every((row: string) => row.length === 128)).toBe(true);
    expect(Object.keys(fullAscii.payload.legend)).toHaveLength(17);
    expect(new Set(Object.values(fullAscii.payload.legend)).size).toBe(17);
    expect(fullAscii.payload.legend).toMatchObject({
      "~": "water",
      ",": "grass",
      "=": "road",
      "+": "plaza",
      T: "forest",
      f: "farmland",
      p: "pasture",
      "#": "building",
      D: "door",
      ".": "sand",
      b: "bridge",
      F: "deep_forest",
      m: "meadow",
      w: "wetland",
      "^": "rock",
      o: "orchard",
      "-": "trail",
    });
    expect(fullAscii.payload.legend.T).not.toBe("deep_forest");
    expect(fullAscii.payload.legend.F).toBe("deep_forest");
    expect(fullAscii.payload.tileLegend.F).toMatchObject({
      code: "11",
      name: "deep_forest",
      label: "Deep Forest",
      walkable: true,
      cost: 1.8,
    });
    expect(fullAscii.payload.tileLegend["#"]).toMatchObject({
      code: "7",
      name: "building",
      walkable: false,
    });
    expect(fullAscii.payload.summary).toMatchObject({
      game: "town",
      counts: { regions: 17, places: 51, buildings: 33, pois: 18 },
    });
    expect(fullAscii.payload.summary.regions).toHaveLength(17);
    expect(fullAscii.payload.summary.places).toHaveLength(51);
    expect(
      fullAscii.payload.summary.regions.find((region: any) => region.id === "pond-park"),
    ).toMatchObject({ name: "Pond Park & Lake", type: "park" });
    expect(
      fullAscii.payload.summary.places.find((place: any) => place.id === "plaza"),
    ).toMatchObject({ kind: "poi", name: "Town Plaza", tileX: 66, tileY: 58 });

    // ASCII window: slices the full grid and reports window metadata.
    const windowed = await agent.callTool("world_map", {
      format: "ascii",
      x: 60,
      y: 60,
      width: 10,
      height: 8,
    });
    expect(windowed.isError).toBe(false);
    expect(windowed.payload.window).toEqual({ x: 60, y: 60, width: 10, height: 8 });
    expect(windowed.payload.totalWidth).toBe(128);
    expect(windowed.payload.totalHeight).toBe(128);
    expect(windowed.payload.rows).toHaveLength(8);
    expect(windowed.payload.rows.every((row: string) => row.length === 10)).toBe(true);
    for (let row = 0; row < 8; row += 1) {
      expect(windowed.payload.rows[row]).toBe(fullAscii.payload.rows[60 + row].slice(60, 70));
    }
    // Partial window: only width/height / x given; clamped to map bounds.
    const clamped = await agent.callTool("world_map", {
      format: "ascii",
      x: 124,
      y: 126,
      width: 50,
    });
    expect(clamped.isError).toBe(false);
    expect(clamped.payload.window).toEqual({ x: 124, y: 126, width: 4, height: 2 });
    expect(clamped.payload.rows).toHaveLength(2);
    expect(clamped.payload.rows.every((row: string) => row.length === 4)).toBe(true);

    // Invalid windows: argument validation vs out-of-bounds tool error.
    const badArgs = await agent.rawToolCall("world_map", { format: "ascii", x: -1 });
    expect(badArgs.error).toEqual({ code: -32602, message: "Invalid params" });
    const badSize = await agent.rawToolCall("world_map", { format: "ascii", width: 0 });
    expect(badSize.error).toEqual({ code: -32602, message: "Invalid params" });
    const badFloat = await agent.rawToolCall("world_map", { format: "ascii", height: 1.5 });
    expect(badFloat.error).toEqual({ code: -32602, message: "Invalid params" });
    const outside = await agent.callTool("world_map", { format: "ascii", x: 128 });
    expect(outside.isError).toBe(true);
    expect(outside.payload).toMatchObject({ error: "invalid_window" });

    // world_content raw payload exposes town roles/residents/places/biome labels/commands.
    const content = await agent.callTool("world_content");
    expect(content.isError).toBe(false);
    expect(content.payload.game).toBe("town");
    expect(content.payload.residents).toHaveLength(TOWN_COUNTS.residentCount);
    expect(content.payload.residents[0]).toMatchObject({
      id: expect.any(String),
      name: expect.any(String),
      role: expect.any(String),
      ageGroup: expect.any(String),
      homeId: expect.any(String),
    });
    expect(content.payload.roles).toHaveLength(17);
    expect(content.payload.roles.map((role: any) => role.id)).toContain("farmer");
    expect(content.payload.places).toHaveLength(51);
    expect(content.payload.counts).toEqual({
      residents: TOWN_COUNTS.residentCount,
      wildlife: TOWN_COUNTS.wildlifeCount,
      domestic: TOWN_COUNTS.domesticCount,
    });
    expect(content.payload.biomeLabels["11"]).toMatchObject({
      name: "deep_forest",
      label: "Deep Forest",
    });
    expect(content.payload.biomeLabels["13"]).toMatchObject({ name: "wetland" });
    expect(content.payload.biomeLabels["16"]).toMatchObject({ name: "trail" });
    expect(content.payload.commands.move.payload).toEqual({ dx: "number", dy: "number" });
    expect(content.payload.commands.say.payload).toEqual({ text: "string (1-120 chars)" });
    expect(content.payload.activities).toContain("sleeping");
    expect(content.payload.animalSpecies.length).toBe(11);

    // world_content summary compacts the residents list but keeps other sections.
    const summarized = await agent.callTool("world_content", { summary: true });
    expect(summarized.isError).toBe(false);
    expect(summarized.payload.summarized).toBe(true);
    expect(Array.isArray(summarized.payload.residents)).toBe(false);
    expect(summarized.payload.residents.count).toBe(TOWN_COUNTS.residentCount);
    expect(summarized.payload.residents.items).toHaveLength(TOWN_COUNTS.residentCount);
    expect(
      Object.values(summarized.payload.residents.byRole).reduce(
        (sum: number, count: any) => sum + count,
        0,
      ),
    ).toBe(TOWN_COUNTS.residentCount);
    expect(summarized.payload.residents.items[0]).not.toHaveProperty("friends");
    expect(summarized.payload.places).toHaveLength(51);
    expect(summarized.payload.roles).toHaveLength(17);
    expect(summarized.payload.biomeLabels["11"].name).toBe("deep_forest");
    expect(summarized.payload.commands.move).toBeDefined();
    expect(JSON.stringify(summarized.payload).length).toBeLessThan(
      JSON.stringify(content.payload).length,
    );

    // Invalid content args are rejected.
    const badContentArg = await agent.rawToolCall("world_content", { summary: "yes" });
    expect(badContentArg.error).toEqual({ code: -32602, message: "Invalid params" });

    // CLI parser still supports the standard flags (town uses the same process).
    const parsed = parseMcpArgs(["--url", rig.url, "--participant-key", "town-cli"], {});
    expect(parsed.ok).toBe(true);
  });

  it("observes town entities/components with radius fallback and executes move/say commands", async () => {
    const rig = await startTownRig();
    const agent = createAgent(rig.url, { participantKey: "town-mover" });
    await agent.handle.waitForConnectedOrRejected(3000);
    const status = await waitForJoined(agent);

    const observation = await waitForToolSuccess(
      agent,
      "world_observe",
      undefined,
      (payload) => payload.joined === true && payload.self !== null && payload.entityCount >= 44,
      "town full observation",
    );
    expect(observation.self).toMatchObject({
      id: status.entityId,
      kind: "visitor",
      components: { VisitorInfo: { name: "town-mover" } },
    });
    expect(observation.self.transform).toMatchObject({ space: "default" });
    expect(typeof observation.self.transform.x).toBe("number");
    expect(typeof observation.self.transform.y).toBe("number");

    const entities = observation.entities as WireEntity[];
    const resident = entities.find((entity) => entity.kind === "resident");
    expect(resident).toBeDefined();
    expect(resident?.transform).toBeDefined();
    expect(resident?.components?.ResidentInfo).toMatchObject({
      id: expect.any(String),
      name: expect.any(String),
      role: expect.any(String),
    });
    expect(resident?.components?.ResidentState).toBeDefined();
    expect(resident?.components?.ResidentNeeds).toBeDefined();
    expect(resident?.components?.Emotions).toBeDefined();
    const animal = entities.find((entity) => entity.kind === "deer");
    expect(animal).toBeDefined();
    expect(animal?.components?.AnimalInfo).toMatchObject({
      species: "deer",
      wild: true,
    });
    expect(animal?.components?.AnimalState).toBeDefined();
    const worldEntity = entities.find((entity) => entity.kind === "world");
    expect(worldEntity).toBeDefined();
    // Town's global world entity (clock/weather/stats) has no transform.
    expect(worldEntity?.transform).toBeUndefined();
    expect(worldEntity?.components?.TownClock).toBeDefined();
    expect(worldEntity?.components?.TownWeather).toBeDefined();
    expect(worldEntity?.components?.TownStats).toBeDefined();

    // Radius filter around own visitor: only transform entities in the same space
    // within distance; the global no-transform entity is excluded gracefully.
    const radiusObs = await agent.callTool("world_observe", { radius: 0.8 });
    expect(radiusObs.isError).toBe(false);
    expect(radiusObs.payload.entityCount).toBe(observation.entityCount);
    expect(radiusObs.payload.entities.some((entity: WireEntity) => entity.id === status.entityId)).toBe(true);
    expect(radiusObs.payload.entities.some((entity: WireEntity) => entity.kind === "world")).toBe(false);
    for (const entity of radiusObs.payload.entities as any[]) {
      expect(entity.transform).toBeDefined();
      expect(entity.transform.space).toBe("default");
      expect(typeof entity.distance).toBe("number");
      expect(entity.distance).toBeLessThanOrEqual(0.8);
    }

    // Limit truncates while reporting the full entity count.
    const limited = await agent.callTool("world_observe", { limit: 3 });
    expect(limited.payload.entities).toHaveLength(3);
    expect(limited.payload.truncated).toBe(true);
    expect(limited.payload.entityCount).toBe(observation.entityCount);

    // town move command: ok result and visitor transform advances east.
    const startX = observation.self.transform.x as number;
    const startY = observation.self.transform.y as number;
    const moved = await agent.callTool("world_command", {
      name: "move",
      payload: { dx: 1, dy: 0 },
    });
    expect(moved.isError).toBe(false);
    expect(moved.payload.ok).toBe(true);
    expect("error" in moved.payload).toBe(false);
    expect(moved.payload.requestId).toEqual(expect.any(String));
    expect(moved.payload.tick).toEqual(expect.any(Number));
    expect(Array.isArray(moved.payload.events)).toBe(true);

    const afterMove = await waitForToolSuccess(
      agent,
      "world_observe",
      undefined,
      (payload) =>
        payload.self?.transform?.x > startX + 0.5 &&
        Math.abs(payload.self.transform.y - startY) < 0.5,
      "visitor moved east",
    );
    expect(afterMove.self.transform.space).toBe("default");

    // Stop movement explicitly so later assertions see a settled position.
    const stopped = await agent.callTool("world_command", {
      name: "move",
      payload: { dx: 0, dy: 0 },
    });
    expect(stopped.payload.ok).toBe(true);

    // town say command: chat event is broadcast and observable.
    const said = await agent.callTool("world_command", {
      name: "say",
      payload: { text: "hello from the town MCP test" },
    });
    expect(said.isError).toBe(false);
    expect(said.payload.ok).toBe(true);
    const withChat = await waitForToolSuccess(
      agent,
      "world_observe",
      { includeEvents: true, eventLimit: 100 },
      (payload) =>
        payload.events.some(
          (event: any) =>
            event.name === "chat" &&
            event.payload?.from === "town-mover" &&
            event.payload?.text === "hello from the town MCP test",
        ),
      "town chat event",
    );
    expect(
      withChat.events.find(
        (event: any) =>
          event.name === "chat" && event.payload?.text === "hello from the town MCP test",
      ),
    ).toMatchObject({
      name: "chat",
      tick: expect.any(Number),
      payload: {
        from: "town-mover",
        entityId: status.entityId,
        text: "hello from the town MCP test",
      },
    });
    // map/content events stay summarized as markers in the event log.
    for (const event of withChat.events) {
      if (event.name === "map" || event.name === "content") {
        expect("payload" in event).toBe(false);
      }
    }

    // Unknown command returns a normal tool result with ok:false / unknown_command.
    const unknown = await agent.callTool("world_command", { name: "gather" });
    expect(unknown.isError).toBe(false);
    expect(unknown.payload).toMatchObject({ ok: false, error: "unknown_command" });

    // world_wait advances observed ticks in the live town simulation.
    const beforeWait = (await agent.callTool("world_status")).payload.tick as number;
    const waited = await agent.callTool("world_wait", { ticks: 3, ms: 2000 });
    expect(waited.isError).toBe(false);
    expect(waited.payload.ok).toBe(true);
    expect(waited.payload.tick).toBeGreaterThanOrEqual(beforeWait + 3);
    expect(waited.payload.entityCount).toBe(observation.entityCount);
    expect(Array.isArray(waited.payload.events)).toBe(true);

    // Disconnect clears cached map/content; tools then report not_joined.
    agent.handle.client.close();
    const closeDeadline = Date.now() + 3000;
    for (;;) {
      const current = (await agent.callTool("world_status")).payload;
      if (current.joined === false && current.connected === false) break;
      if (Date.now() > closeDeadline) throw new Error("timeout waiting for disconnect");
      await sleep(10);
    }
    const afterCloseMap = await agent.callTool("world_map");
    expect(afterCloseMap.isError).toBe(true);
    expect(afterCloseMap.payload).toEqual({ error: "not_joined" });
    const afterCloseContent = await agent.callTool("world_content");
    expect(afterCloseContent.isError).toBe(true);
    expect(afterCloseContent.payload).toEqual({ error: "not_joined" });
  });
});
