import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  parseMcpArgs,
  startMcpWorldAgent,
  type McpWorldAgentHandle,
  type McpWorldAgentOptions,
} from "../agents/mcp-server.js";
import { defineComponent } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import type { World } from "../src/core/world.js";
import {
  defineGame,
  type GameContext,
  type SessionInfo,
} from "../src/game/definition.js";
import { createTokenAuthenticator, type Authenticator } from "../src/server/auth.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";
import { worldUrl, type WireEntity } from "../sdk/ts/protocol.js";
import type { WebSocketCtor } from "../sdk/ts/WorldClient.js";

// ---------------------------------------------------------------------------
// Test game: deterministic entities (near/far), a move command and event
// commands (shout, notice, big payload, content/map snapshots, throwing).
// ---------------------------------------------------------------------------

const Tag = defineComponent<{ label: string }>("Tag", { replicated: true });
const Pulse = defineComponent<{ value: number }>("Pulse", { replicated: true });

const SAMPLE_CONTENT = {
  items: {
    wood: { label: "木头", stack: 20, kind: "material" },
    stone: { label: "石头", stack: 20, kind: "material" },
    berry: { label: "浆果", stack: 10, kind: "food" },
  },
  recipes: [
    { id: "axe", label: "斧头", inputs: { wood: 2, stone: 1 } },
    { id: "campfire", label: "篝火", inputs: { wood: 3, stone: 2 } },
  ],
};

const SAMPLE_MAP = {
  width: 3,
  height: 2,
  tiles: [0, 1, 2, 3, 4, 0],
  biomes: { "0": "water", "1": "sand", "2": "grass", "3": "forest", "4": "rock" },
  extra: { name: "sample" },
};

const LARGE_MAP_WIDTH = 50;
const LARGE_MAP_HEIGHT = 40;

function buildLargeMap(): {
  width: number;
  height: number;
  tiles: number[];
  biomes: Record<string, string>;
} {
  const tiles: number[] = [];
  for (let index = 0; index < LARGE_MAP_WIDTH * LARGE_MAP_HEIGHT; index += 1) {
    tiles.push(index % 5);
  }
  return {
    width: LARGE_MAP_WIDTH,
    height: LARGE_MAP_HEIGHT,
    tiles,
    biomes: { "0": "water", "1": "sand", "2": "grass", "3": "forest", "4": "rock" },
  };
}

const mcpTestGame = defineGame({
  id: "mcp-test",
  components: [Tag, Pulse],
  systems: [
    (ctx: GameContext): void => {
      // Change one replicated component every tick so the server sends a state
      // each tick (WorldServer skips idle states).
      for (const eid of ctx.world.query(Pulse)) {
        const pulse = ctx.world.getComponent(eid, Pulse);
        if (pulse !== undefined) {
          ctx.world.setComponent(eid, Pulse, { value: pulse.value + 1 });
        }
      }
    },
  ],
  commands: {
    move(ctx: GameContext, session: SessionInfo, payload: unknown): void {
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
      const data = payload as Record<string, unknown>;
      if (typeof data.dx !== "number" || typeof data.dy !== "number") return;
      const eid = session.entityId;
      if (eid === null) return;
      const transform = ctx.world.getTransform(eid);
      if (transform === undefined) return;
      ctx.world.updateTransform(eid, {
        x: transform.x + data.dx,
        y: transform.y + data.dy,
      });
    },
    shout(ctx: GameContext, _session: SessionInfo, payload: unknown): void {
      const text =
        typeof payload === "object" &&
        payload !== null &&
        typeof (payload as { text?: unknown }).text === "string"
          ? (payload as { text: string }).text
          : String(payload);
      ctx.emitAll("shout", { text });
    },
    notice(ctx: GameContext, session: SessionInfo, payload: unknown): void {
      ctx.emitTo(session.sessionId, "notice", { who: session.participantKey, payload });
    },
    big(ctx: GameContext, _session: SessionInfo, _payload: unknown): void {
      ctx.emitAll("big", { blob: "x".repeat(5000) });
    },
    content(ctx: GameContext, _session: SessionInfo, _payload: unknown): void {
      ctx.emitAll("content", { data: "y".repeat(20000) });
    },
    teleport(ctx: GameContext, session: SessionInfo, payload: unknown): void {
      const eid = session.entityId;
      if (eid === null) return;
      const data =
        typeof payload === "object" && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {};
      const toSpace =
        typeof data.space === "string" && data.space.length > 0 ? data.space : "islet";
      const transform = ctx.world.getTransform(eid);
      if (transform === undefined) return;
      const x = typeof data.x === "number" && Number.isFinite(data.x) ? data.x : transform.x;
      const y = typeof data.y === "number" && Number.isFinite(data.y) ? data.y : transform.y;
      ctx.world.updateTransform(eid, { x, y, space: toSpace });
      ctx.emitAll("travel", {
        entityId: eid,
        fromSpace: transform.space,
        toSpace,
        x,
        y,
      });
    },
    map(ctx: GameContext, _session: SessionInfo, _payload: unknown): void {
      ctx.emitAll("map", { tiles: "z".repeat(5000) });
    },
    syncWorld(ctx: GameContext): void {
      ctx.emitAll("map", SAMPLE_MAP);
      ctx.emitAll("content", SAMPLE_CONTENT);
    },
    largeMap(ctx: GameContext): void {
      ctx.emitAll("map", buildLargeMap());
    },
    invalidMap(ctx: GameContext): void {
      ctx.emitAll("map", { width: 0, height: 2, tiles: [] });
    },
    rawMap(ctx: GameContext, _session: SessionInfo, payload: unknown): void {
      ctx.emitAll("map", payload);
    },
    malformedMap(ctx: GameContext): void {
      ctx.emitAll("map", "not an object");
    },
    malformedContent(ctx: GameContext): void {
      ctx.emitAll("content", ["not", "an", "object"]);
    },
    boom(): void {
      throw new Error("boom");
    },
  },
  onCreate(world: World): void {
    world.createEntity("beacon", {
      transform: { x: 3, y: 0, space: "default" },
      components: [
        [Tag, { label: "near" }],
        [Pulse, { value: 0 }],
      ],
    });
    world.createEntity("beacon", {
      transform: { x: 100, y: 0, space: "default" },
      components: [[Tag, { label: "far" }]],
    });
  },
  onJoin(ctx: GameContext, session: SessionInfo): void {
    if (session.entityId !== null) return;
    const eid = ctx.world.createEntity("player", {
      transform: { x: 0, y: 0, space: "default" },
      components: [[Tag, { label: session.participantKey }]],
    });
    ctx.bindEntity(session.sessionId, eid);
  },
});

// ---------------------------------------------------------------------------
// Harness: real WorldHost + WsGateway, MCP agent over PassThrough streams
// ---------------------------------------------------------------------------

interface Rig {
  host: WorldHost;
  gateway: WsGateway;
  url: string;
}

interface JsonRpcError {
  code: number;
  message: string;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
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
  responses: JsonRpcResponse[];
  logs: string[];
  rawRequest(method: string, params?: unknown): Promise<JsonRpcResponse>;
  notify(method: string, params?: unknown): void;
  sendRawLine(line: string): void;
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
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

async function startRig(
  options: {
    authenticate?: Authenticator;
    start?: boolean;
    tickRate?: number;
    viewRadius?: number;
    worldId?: string;
  } = {},
): Promise<Rig> {
  const host = await WorldHost.create({
    server: {
      game: mcpTestGame,
      worldId: options.worldId ?? "mcp-test",
      tickRate: options.tickRate ?? 50,
      viewRadius: options.viewRadius ?? 200,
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
      if (line.length > 0) {
        responses.push(JSON.parse(line) as JsonRpcResponse);
      }
      newlineIndex = outputBuffer.indexOf("\n");
    }
  });

  const handle = startMcpWorldAgent({
    url,
    participantKey: "alice",
    WebSocket,
    input,
    output,
    log: (line) => logs.push(line),
    connectTimeoutMs: 2000,
    commandTimeoutMs: 1000,
    ...overrides,
  });

  let nextId = 1;

  const waitForResponse = (id: string | number | null): Promise<JsonRpcResponse> =>
    waitFor(
      () => responses.find((response) => response.id === id),
      `JSON-RPC response id ${String(id)}`,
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
    responses,
    logs,
    rawRequest,
    notify(method: string, params?: unknown): void {
      const message: Record<string, unknown> = { jsonrpc: "2.0", method };
      if (params !== undefined) message.params = params;
      input.write(JSON.stringify(message) + "\n");
    },
    sendRawLine(line: string): void {
      input.write(line + "\n");
    },
    rawToolCall,
    async callTool(name: string, args?: unknown): Promise<ToolCallOutcome> {
      const response = await rawToolCall(name, args);
      expect(response.error).toBeUndefined();
      expect(response.result).toBeDefined();
      const result = response.result as ToolResultShape;
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]?.type).toBe("text");
      const text = result.content[0]?.text ?? "";
      return {
        response,
        isError: result.isError === true,
        payload: JSON.parse(text),
      };
    },
  };
  agents.push(agent);
  return agent;
}

async function waitForJoined(agent: TestAgent, timeoutMs = 2000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  for (;;) {
    const { payload } = await agent.callTool("world_status");
    last = payload;
    if (payload.joined === true && payload.connected === true) return payload;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for join: ${JSON.stringify(last)}`);
    }
    await sleep(10);
  }
}

async function waitForObservation(
  agent: TestAgent,
  args: unknown,
  predicate: (payload: any) => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  for (;;) {
    const { payload } = await agent.callTool("world_observe", args);
    last = payload;
    if (predicate(payload)) return payload;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for observation: ${label}; last=${JSON.stringify(last)}`);
    }
    await sleep(10);
  }
}

async function waitForToolSuccess(
  agent: TestAgent,
  name: string,
  args: unknown,
  predicate: (payload: any) => boolean,
  label: string,
  timeoutMs = 2000,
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

async function expectInvalidParams(agent: TestAgent, params: unknown): Promise<void> {
  const response = await agent.rawRequest("tools/call", params);
  expect(response.error).toEqual({ code: -32602, message: "Invalid params" });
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
    await rig.gateway.close();
    await rig.host.stop();
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MCP stdio protocol", () => {
  it("handles initialize, notifications, ping and tools/list", async () => {
    const rig = await startRig({ start: false });
    const agent = createAgent(rig.url);

    const init = await agent.rawRequest("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(init.error).toBeUndefined();
    expect(init.result).toEqual({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "persistent-world-agent", version: "0.1.0" },
    });

    const initDefault = await agent.rawRequest("initialize");
    expect(initDefault.result).toMatchObject({ protocolVersion: "2024-11-05" });

    const beforeCount = agent.responses.length;
    agent.notify("notifications/initialized");
    agent.notify("some/unknownNotification", { x: 1 });
    await sleep(30);
    expect(agent.responses.length).toBe(beforeCount);

    const pong = await agent.rawRequest("ping");
    expect(pong).toEqual({ jsonrpc: "2.0", id: pong.id, result: {} });

    const listed = await agent.rawRequest("tools/list");
    expect(listed.error).toBeUndefined();
    const tools = (listed.result as { tools: any[] }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "world_status",
      "world_observe",
      "world_map",
      "world_content",
      "world_command",
      "world_wait",
    ]);
    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("world_status").inputSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(byName.get("world_map").inputSchema).toMatchObject({
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["json", "ascii"],
          default: "json",
        },
        space: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
      },
      additionalProperties: false,
    });
    expect(byName.get("world_map").inputSchema.required).toBeUndefined();
    expect(byName.get("world_content").inputSchema).toEqual({
      type: "object",
      properties: {
        summary: {
          type: "boolean",
          default: false,
          description: expect.any(String),
        },
      },
      additionalProperties: false,
    });
    expect(byName.get("world_command").inputSchema.required).toEqual(["name"]);
    expect(byName.get("world_observe").inputSchema.properties.radius).toMatchObject({
      type: "number",
    });
    expect(byName.get("world_wait").inputSchema.properties.ticks).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 1000,
    });
  });

  it("returns JSON-RPC errors for malformed input and keeps serving", async () => {
    const rig = await startRig({ start: false });
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);

    agent.sendRawLine("{this is not json");
    const parseError = await waitFor(
      () => agent.responses.find((response) => response.id === null),
      "parse error response",
    );
    expect(parseError).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });

    // Still serving after a parse error.
    const pong = await agent.rawRequest("ping");
    expect(pong.result).toEqual({});

    const unknownMethod = await agent.rawRequest("does/notExist");
    expect(unknownMethod.error).toEqual({ code: -32601, message: "Method not found" });

    const missingJsonrpc = await agent.rawRequest("ping");
    // rawRequest always adds jsonrpc; send a malformed envelope explicitly.
    agent.sendRawLine(JSON.stringify({ id: 9901, method: "ping" }));
    const invalidEnvelope = await waitFor(
      () => agent.responses.find((response) => response.id === 9901),
      "invalid envelope response",
    );
    expect(invalidEnvelope.error).toEqual({ code: -32600, message: "Invalid Request" });
    expect(missingJsonrpc.result).toEqual({});

    agent.sendRawLine(JSON.stringify({ jsonrpc: "2.0", id: 9902 }));
    const missingMethod = await waitFor(
      () => agent.responses.find((response) => response.id === 9902),
      "missing method response",
    );
    expect(missingMethod.error).toEqual({ code: -32600, message: "Invalid Request" });

    agent.sendRawLine(
      JSON.stringify({ jsonrpc: "2.0", id: 9903, method: "ping", params: [] }),
    );
    const badParams = await waitFor(
      () => agent.responses.find((response) => response.id === 9903),
      "bad params response",
    );
    expect(badParams.error).toEqual({ code: -32600, message: "Invalid Request" });

    // A notification for an unknown method gets no response.
    const countBeforeNotification = agent.responses.length;
    agent.sendRawLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/unknown" }));
    await sleep(30);
    expect(agent.responses.length).toBe(countBeforeNotification);
  });

  it("rejects unknown tools and invalid tool arguments with -32602", async () => {
    const rig = await startRig({ start: false });
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);

    const unknownTool = await agent.rawRequest("tools/call", { name: "nope" });
    expect(unknownTool.error).toEqual({ code: -32602, message: "Invalid params" });

    await expectInvalidParams(agent, {});
    await expectInvalidParams(agent, { name: 42 });
    await expectInvalidParams(agent, { name: "world_status", arguments: [] });
    await expectInvalidParams(agent, { name: "world_status", arguments: null });
    await expectInvalidParams(agent, { name: "world_status", arguments: { extra: true } });

    await expectInvalidParams(agent, { name: "world_observe", arguments: { radius: 0 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { radius: -2 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { radius: "5" } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { limit: 0 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { limit: 501 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { limit: 1.5 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { includeEvents: "yes" } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { eventLimit: 0 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { eventLimit: 101 } });
    await expectInvalidParams(agent, { name: "world_observe", arguments: { bogus: 1 } });

    await expectInvalidParams(agent, { name: "world_command", arguments: {} });
    await expectInvalidParams(agent, { name: "world_command", arguments: { name: "" } });
    await expectInvalidParams(agent, {
      name: "world_command",
      arguments: { name: "x".repeat(65) },
    });
    await expectInvalidParams(agent, {
      name: "world_command",
      arguments: { name: "move", waitMs: 0 },
    });
    await expectInvalidParams(agent, {
      name: "world_command",
      arguments: { name: "move", waitMs: 30001 },
    });
    await expectInvalidParams(agent, {
      name: "world_command",
      arguments: { name: "move", waitMs: 1.5 },
    });
    await expectInvalidParams(agent, {
      name: "world_command",
      arguments: { name: "move", extra: true },
    });

    await expectInvalidParams(agent, { name: "world_wait", arguments: { ticks: 0 } });
    await expectInvalidParams(agent, { name: "world_wait", arguments: { ticks: 1001 } });
    await expectInvalidParams(agent, { name: "world_wait", arguments: { ticks: 1.5 } });
    await expectInvalidParams(agent, { name: "world_wait", arguments: { ms: 0 } });
    await expectInvalidParams(agent, { name: "world_wait", arguments: { ms: 30001 } });
    await expectInvalidParams(agent, { name: "world_wait", arguments: { extra: true } });

    await expectInvalidParams(agent, { name: "world_map", arguments: { format: "yaml" } });
    await expectInvalidParams(agent, { name: "world_map", arguments: { format: 1 } });
    await expectInvalidParams(agent, { name: "world_map", arguments: { extra: true } });
    await expectInvalidParams(agent, { name: "world_map", arguments: { space: "" } });
    await expectInvalidParams(agent, { name: "world_map", arguments: { space: "x".repeat(65) } });
    await expectInvalidParams(agent, { name: "world_map", arguments: { space: 1 } });
    await expectInvalidParams(agent, { name: "world_map", arguments: { space: "islet\n" } });
    await expectInvalidParams(agent, {
      name: "world_map",
      arguments: { format: "ascii", space: null },
    });
    await expectInvalidParams(agent, { name: "world_content", arguments: { extra: true } });

    // Agent is still healthy after all invalid requests.
    const pong = await agent.rawRequest("ping");
    expect(pong.result).toEqual({});
  });

  it("uses worldId to build the world URL and generates a default participant key", async () => {
    class RecordingWebSocket {
      static urls: string[] = [];
      readyState = 0;
      onopen: ((event: any) => void) | null = null;
      onmessage: ((event: any) => void) | null = null;
      onclose: ((event: any) => void) | null = null;
      onerror: ((event: any) => void) | null = null;
      constructor(url: string) {
        RecordingWebSocket.urls.push(url);
      }
      send(_data: string): void {}
      close(_code?: number, _reason?: string): void {
        this.readyState = 3;
      }
    }
    RecordingWebSocket.urls = [];

    const input = new PassThrough();
    const output = new PassThrough();
    const responses: JsonRpcResponse[] = [];
    let buffer = "";
    output.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) responses.push(JSON.parse(line) as JsonRpcResponse);
        index = buffer.indexOf("\n");
      }
    });

    const handle = startMcpWorldAgent({
      url: "ws://127.0.0.1:3999",
      worldId: "alpha",
      WebSocket: RecordingWebSocket as unknown as WebSocketCtor,
      input,
      output,
      log: () => {},
      connectTimeoutMs: 1000,
    });
    agents.push({
      handle,
      input,
      output,
      responses,
      logs: [],
      rawRequest: () => Promise.reject(new Error("not used")),
      notify: () => {},
      sendRawLine: () => {},
      rawToolCall: () => Promise.reject(new Error("not used")),
      callTool: () => Promise.reject(new Error("not used")),
    });

    expect(RecordingWebSocket.urls).toEqual([worldUrl("ws://127.0.0.1:3999", "alpha")]);

    const id = 1;
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "world_status" } }) + "\n");
    const response = await waitFor(
      () => responses.find((entry) => entry.id === id),
      "world_status response",
    );
    const result = response.result as ToolResultShape;
    const status = JSON.parse(result.content[0]?.text ?? "{}");
    expect(status.url).toBe(worldUrl("ws://127.0.0.1:3999", "alpha"));
    expect(status.worldId).toBe("alpha");
    expect(status.participantKey).toMatch(/^ai-agent-[0-9a-f]+$/);
    expect(status.joined).toBe(false);
    expect(status.connected).toBe(false);

    await handle.close();
  });

  it("parses CLI arguments and environment variables", () => {
    const defaults = parseMcpArgs([], {});
    expect(defaults.ok).toBe(true);
    if (defaults.ok) {
      expect(defaults.value.help).toBe(false);
      expect(defaults.value.url).toBe("ws://127.0.0.1:3000");
      expect(defaults.value.worldId).toBeUndefined();
      expect(defaults.value.token).toBeUndefined();
      expect(defaults.value.participantKey).toMatch(/^ai-agent-[0-9a-f]+$/);
    }

    const fromEnv = parseMcpArgs([], {
      WORLD_URL: "ws://env-host:1234",
      WORLD_ID: "env-world",
      PARTICIPANT_KEY: "env-agent",
      AUTH_TOKEN: "env-token",
    });
    expect(fromEnv).toEqual({
      ok: true,
      value: {
        help: false,
        url: "ws://env-host:1234",
        worldId: "env-world",
        participantKey: "env-agent",
        token: "env-token",
      },
    });

    const fromFlags = parseMcpArgs(
      [
        "--url",
        "ws://flag-host:4321",
        "--world-id=flag-world",
        "--participant-key",
        "flag-agent",
        "--token=flag-token",
      ],
      {},
    );
    expect(fromFlags).toEqual({
      ok: true,
      value: {
        help: false,
        url: "ws://flag-host:4321",
        worldId: "flag-world",
        participantKey: "flag-agent",
        token: "flag-token",
      },
    });

    const help = parseMcpArgs(["--help"], {});
    expect(help.ok).toBe(true);
    if (help.ok) expect(help.value.help).toBe(true);

    expect(parseMcpArgs(["--bogus"], {}).ok).toBe(false);
    expect(parseMcpArgs(["--url"], {}).ok).toBe(false);
    expect(parseMcpArgs(["positional"], {}).ok).toBe(false);
  });
});

describe("MCP world agent against a real server", () => {
  it("joins, reports status, observes entities and applies radius/limit filters", async () => {
    const rig = await startRig();
    const agent = createAgent(rig.url);

    await agent.handle.waitForConnectedOrRejected(1000);
    const status = await waitForJoined(agent);
    expect(status).toMatchObject({
      url: rig.url,
      participantKey: "alice",
      joined: true,
      connected: true,
      tickRate: 50,
    });
    expect(typeof status.sessionId).toBe("string");
    expect(typeof status.entityId).toBe("number");
    expect(status.lastReject).toBeUndefined();
    expect(status.lastError).toBeUndefined();
    expect(agent.handle.client.joined).toBe(true);

    const observation = await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "full state with self entity",
    );
    expect(observation.tick).toBeGreaterThanOrEqual(1);
    expect(observation.self).toMatchObject({
      id: status.entityId,
      kind: "player",
      transform: { x: 0, y: 0, space: "default" },
      components: { Tag: { label: "alice" } },
    });
    expect(observation.entityCount).toBe(3);
    expect(observation.truncated).toBe(false);
    expect(observation.events).toEqual([]);
    expect(observation.entities.map((entity: WireEntity) => entity.id)).toEqual([1, 2, 3]);
    const near = observation.entities.find((entity: WireEntity) => entity.id === 1);
    expect(near).toMatchObject({
      kind: "beacon",
      transform: { x: 3, y: 0, space: "default" },
      components: { Tag: { label: "near" } },
    });

    // Radius filter around self (0,0): self + near (3,0), excludes far (100,0).
    const radiusObs = await agent.callTool("world_observe", { radius: 10 });
    expect(radiusObs.isError).toBe(false);
    expect(radiusObs.payload.entityCount).toBe(3);
    expect(radiusObs.payload.truncated).toBe(false);
    expect(radiusObs.payload.entities.map((entity: any) => entity.id)).toEqual([
      status.entityId,
      1,
    ]);
    expect(radiusObs.payload.entities[0].distance).toBe(0);
    expect(radiusObs.payload.entities[1].distance).toBe(3);

    // Limit truncates and sorts by ascending entity id without radius.
    const limited = await agent.callTool("world_observe", { limit: 1 });
    expect(limited.payload.entities).toHaveLength(1);
    expect(limited.payload.entities[0].id).toBe(1);
    expect(limited.payload.truncated).toBe(true);
    expect(limited.payload.entityCount).toBe(3);
  });

  it("sends commands, reports results, and tracks/truncates events", async () => {
    const rig = await startRig();
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "initial state",
    );

    // Unknown command => ok:false / unknown_command as a normal tool result.
    const unknown = await agent.callTool("world_command", { name: "does_not_exist" });
    expect(unknown.isError).toBe(false);
    expect(unknown.payload).toMatchObject({ ok: false, error: "unknown_command" });
    expect(typeof unknown.payload.requestId).toBe("string");
    expect(typeof unknown.payload.tick).toBe("number");
    expect(Array.isArray(unknown.payload.events)).toBe(true);

    // Throwing handler => handler_error.
    const boom = await agent.callTool("world_command", { name: "boom" });
    expect(boom.isError).toBe(false);
    expect(boom.payload).toMatchObject({ ok: false, error: "handler_error" });

    // Valid command => ok:true without an error field, entity transform changes.
    const moved = await agent.callTool("world_command", {
      name: "move",
      payload: { dx: 5, dy: 2 },
    });
    expect(moved.isError).toBe(false);
    expect(moved.payload.ok).toBe(true);
    expect("error" in moved.payload).toBe(false);
    expect(typeof moved.payload.tick).toBe("number");
    expect(typeof moved.payload.requestId).toBe("string");
    expect(Array.isArray(moved.payload.events)).toBe(true);

    const afterMove = await waitForObservation(
      agent,
      undefined,
      (payload) =>
        payload.self?.transform?.x === 5 && payload.self?.transform?.y === 2,
      "moved self transform",
    );
    expect(afterMove.tick).toBeGreaterThanOrEqual(moved.payload.tick);

    const shout = await agent.callTool("world_command", {
      name: "shout",
      payload: { text: "hello world" },
    });
    expect(shout.payload.ok).toBe(true);

    const withShout = await waitForObservation(
      agent,
      { includeEvents: true, eventLimit: 30 },
      (payload) => payload.events.some((event: any) => event.name === "shout"),
      "shout event",
    );
    const shoutEvent = withShout.events.find((event: any) => event.name === "shout");
    expect(shoutEvent).toMatchObject({
      name: "shout",
      payload: { text: "hello world" },
      tick: expect.any(Number),
    });

    const notice = await agent.callTool("world_command", {
      name: "notice",
      payload: { n: 7 },
    });
    expect(notice.payload.ok).toBe(true);
    const withNotice = await waitForObservation(
      agent,
      undefined,
      (payload) => payload.events.some((event: any) => event.name === "notice"),
      "notice event",
    );
    expect(withNotice.events.find((event: any) => event.name === "notice")).toMatchObject({
      name: "notice",
      payload: { who: "alice", payload: { n: 7 } },
      tick: expect.any(Number),
    });

    // Large payload gets truncated with a preview.
    const big = await agent.callTool("world_command", { name: "big" });
    expect(big.payload.ok).toBe(true);
    const withBig = await waitForObservation(
      agent,
      undefined,
      (payload) => payload.events.some((event: any) => event.name === "big"),
      "big event",
    );
    const bigEvent = withBig.events.find((event: any) => event.name === "big");
    expect(bigEvent.payload).toEqual({
      truncated: true,
      preview: expect.any(String),
    });
    expect(bigEvent.payload.preview.length).toBe(2000);

    const noEvents = await agent.callTool("world_observe", { includeEvents: false });
    expect(noEvents.payload.events).toEqual([]);

    const oneEvent = await agent.callTool("world_observe", { eventLimit: 1 });
    expect(oneEvent.payload.events).toHaveLength(1);
    expect(oneEvent.payload.events[0].name).toBe("big");
  });

  it("summarizes content/map events as markers and filters them when real events exist", async () => {
    const rig = await startRig();
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "initial state",
    );

    const content = await agent.callTool("world_command", { name: "content" });
    expect(content.payload.ok).toBe(true);
    const withContent = await waitForObservation(
      agent,
      undefined,
      (payload) => payload.events.length > 0,
      "content marker event",
    );
    expect(withContent.events).toEqual([
      { name: "content", tick: expect.any(Number) },
    ]);
    expect("payload" in withContent.events[0]).toBe(false);
    expect(JSON.stringify(withContent.events).length).toBeLessThan(200);

    const map = await agent.callTool("world_command", { name: "map" });
    expect(map.payload.ok).toBe(true);
    const withMap = await waitForObservation(
      agent,
      undefined,
      (payload) => payload.events.some((event: any) => event.name === "map"),
      "map marker event",
    );
    expect(withMap.events).toEqual([
      { name: "content", tick: expect.any(Number) },
      { name: "map", tick: expect.any(Number) },
    ]);
    expect(withMap.events.every((event: any) => !("payload" in event))).toBe(true);

    const shout = await agent.callTool("world_command", {
      name: "shout",
      payload: { text: "after markers" },
    });
    expect(shout.payload.ok).toBe(true);
    const withReal = await waitForObservation(
      agent,
      undefined,
      (payload) => payload.events.some((event: any) => event.name === "shout"),
      "real event after markers",
    );
    // Once real events exist, content/map markers are filtered out.
    expect(withReal.events.every((event: any) => event.name !== "content" && event.name !== "map")).toBe(true);
    expect(withReal.events.find((event: any) => event.name === "shout")).toMatchObject({
      payload: { text: "after markers" },
    });
  });

  it("caches map/content payloads and serves JSON/ASCII views across state updates", async () => {
    const rig = await startRig();
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "initial state",
    );

    // No map/content events have been delivered yet.
    const missingMap = await agent.callTool("world_map");
    expect(missingMap.isError).toBe(true);
    expect(missingMap.payload).toEqual({
      error: "not_available",
      message: "map event for space 'default' not received yet",
    });
    const missingAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(missingAscii.isError).toBe(true);
    expect(missingAscii.payload).toEqual({
      error: "not_available",
      message: "map event for space 'default' not received yet",
    });
    const missingContent = await agent.callTool("world_content");
    expect(missingContent.isError).toBe(true);
    expect(missingContent.payload).toEqual({
      error: "not_available",
      message: "content event not received yet",
    });

    const sync = await agent.callTool("world_command", { name: "syncWorld" });
    expect(sync.payload.ok).toBe(true);
    await waitForObservation(
      agent,
      undefined,
      (payload) =>
        payload.events.some((event: any) => event.name === "map") &&
        payload.events.some((event: any) => event.name === "content"),
      "map/content markers",
    );

    const content = await agent.callTool("world_content");
    expect(content.isError).toBe(false);
    expect(content.payload).toEqual(SAMPLE_CONTENT);

    const mapJson = await agent.callTool("world_map");
    expect(mapJson.isError).toBe(false);
    expect(mapJson.payload).toEqual(SAMPLE_MAP);
    const mapJsonExplicit = await agent.callTool("world_map", { format: "json" });
    expect(mapJsonExplicit.isError).toBe(false);
    expect(mapJsonExplicit.payload).toEqual(SAMPLE_MAP);

    const mapAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(mapAscii.isError).toBe(false);
    expect(mapAscii.payload).toEqual({
      width: 3,
      height: 2,
      biomes: SAMPLE_MAP.biomes,
      rows: ["~.,", "T^~"],
      legend: {
        "~": "water",
        ".": "sand",
        ",": "grass",
        T: "forest",
        "^": "rock",
      },
    });
    expect(mapAscii.payload.rows).toHaveLength(2);
    expect(mapAscii.payload.rows.every((row: string) => row.length === 3)).toBe(true);

    // Cached payloads survive later state updates and other events.
    const shout = await agent.callTool("world_command", {
      name: "shout",
      payload: { text: "still cached" },
    });
    expect(shout.payload.ok).toBe(true);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.events.some((event: any) => event.name === "shout"),
      "shout after cache",
    );
    expect((await agent.callTool("world_map")).payload).toEqual(SAMPLE_MAP);
    expect((await agent.callTool("world_content")).payload).toEqual(SAMPLE_CONTENT);

    // Malformed/non-object payloads are ignored instead of overwriting cache.
    const malformed = await agent.callTool("world_command", { name: "malformedMap" });
    expect(malformed.payload.ok).toBe(true);
    const malformedContent = await agent.callTool("world_command", {
      name: "malformedContent",
    });
    expect(malformedContent.payload.ok).toBe(true);
    const waited = await agent.callTool("world_wait", { ticks: 2, ms: 2000 });
    expect(waited.payload.ok).toBe(true);
    expect((await agent.callTool("world_map")).payload).toEqual(SAMPLE_MAP);
    expect((await agent.callTool("world_content")).payload).toEqual(SAMPLE_CONTENT);

    // Disconnect clears cached payloads; tools then report not_joined.
    agent.handle.client.close();
    const deadline = Date.now() + 2000;
    for (;;) {
      const status = (await agent.callTool("world_status")).payload;
      if (status.joined === false && status.connected === false) break;
      if (Date.now() > deadline) throw new Error("timeout waiting for disconnect");
      await sleep(10);
    }
    const afterCloseMap = await agent.callTool("world_map");
    expect(afterCloseMap.isError).toBe(true);
    expect(afterCloseMap.payload).toEqual({ error: "not_joined" });
    const afterCloseContent = await agent.callTool("world_content");
    expect(afterCloseContent.isError).toBe(true);
    expect(afterCloseContent.payload).toEqual({ error: "not_joined" });
  });

  it("caches maps per space and follows current space across portal travel", async () => {
    const rig = await startRig();
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "initial state",
    );

    expect((await agent.callTool("world_status")).payload.currentSpace).toBe("default");

    const defaultMap = {
      ...SAMPLE_MAP,
      space: "default",
      name: "主岛",
      floodable: [1],
    };
    const isletMap = {
      width: 2,
      height: 2,
      tiles: [3, 2, 2, 3],
      biomes: { "2": "grass", "3": "forest" },
      floodable: [2],
      space: "islet",
      name: "副岛",
    };

    // Initial map for the default space.
    await agent.callTool("world_command", { name: "rawMap", payload: defaultMap });
    const loadedDefault = await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.space === "default" && payload.name === "主岛",
      "default space map",
    );
    expect(loadedDefault).toEqual(defaultMap);
    expect((await agent.callTool("world_map")).payload).toEqual(defaultMap);
    expect(
      (await agent.callTool("world_map", { format: "json", space: "default" })).payload,
    ).toEqual(defaultMap);
    const defaultAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(defaultAscii.isError).toBe(false);
    expect(defaultAscii.payload).toEqual({
      width: 3,
      height: 2,
      biomes: SAMPLE_MAP.biomes,
      rows: ["~.,", "T^~"],
      legend: {
        "~": "water",
        ".": "sand",
        ",": "grass",
        T: "forest",
        "^": "rock",
      },
      space: "default",
      name: "主岛",
    });

    const unknownSpace = await agent.callTool("world_map", { space: "moon" });
    expect(unknownSpace.isError).toBe(true);
    expect(unknownSpace.payload).toEqual({
      error: "not_available",
      message: "map event for space 'moon' not received yet",
    });

    // A second region's map arrives while the agent is still in "default".
    await agent.callTool("world_command", { name: "rawMap", payload: isletMap });
    const isletJson = await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json", space: "islet" },
      (payload) => payload.space === "islet" && payload.name === "副岛",
      "islet space map",
    );
    expect(isletJson).toEqual(isletMap);
    // Without an explicit space the agent's current space ("default") wins.
    expect((await agent.callTool("world_map")).payload).toEqual(defaultMap);
    expect((await agent.callTool("world_map", { space: "islet" })).payload).toEqual(isletMap);
    const isletAscii = await agent.callTool("world_map", { format: "ascii", space: "islet" });
    expect(isletAscii.isError).toBe(false);
    expect(isletAscii.payload).toEqual({
      width: 2,
      height: 2,
      biomes: isletMap.biomes,
      rows: ["T,", ",T"],
      legend: { T: "forest", ",": "grass" },
      space: "islet",
      name: "副岛",
    });

    // Portal travel updates the self transform space and emits a travel event.
    const teleport = await agent.callTool("world_command", {
      name: "teleport",
      payload: { space: "islet", x: 4, y: 5 },
    });
    expect(teleport.isError).toBe(false);
    expect(teleport.payload.ok).toBe(true);

    const statusAfterTravel = await waitForToolSuccess(
      agent,
      "world_status",
      undefined,
      (payload) => payload.currentSpace === "islet",
      "currentSpace islet",
    );
    expect(statusAfterTravel.joined).toBe(true);
    const travelObs = await waitForObservation(
      agent,
      undefined,
      (payload) =>
        payload.self?.transform?.space === "islet" &&
        payload.events.some((event: any) => event.name === "travel"),
      "travel event and self space",
    );
    expect(travelObs.self.transform).toMatchObject({ space: "islet", x: 4, y: 5 });
    expect(travelObs.events.find((event: any) => event.name === "travel")).toMatchObject({
      name: "travel",
      payload: {
        entityId: statusAfterTravel.entityId,
        fromSpace: "default",
        toSpace: "islet",
        x: 4,
        y: 5,
      },
      tick: expect.any(Number),
    });

    // Default world_map target is now the current space ("islet"); both maps
    // remain cached and can be requested explicitly.
    expect((await agent.callTool("world_map")).payload).toEqual(isletMap);
    expect((await agent.callTool("world_map", { format: "ascii" })).payload).toMatchObject({
      space: "islet",
      name: "副岛",
      rows: ["T,", ",T"],
    });
    expect((await agent.callTool("world_map", { space: "default" })).payload).toEqual(
      defaultMap,
    );
    expect(
      (await agent.callTool("world_map", { format: "ascii", space: "default" })).payload,
    ).toMatchObject({
      space: "default",
      name: "主岛",
      rows: ["~.,", "T^~"],
    });

    // A map payload without a space field defaults to the "default" space.
    const legacyMap = { width: 1, height: 1, tiles: [1], biomes: { "1": "sand" } };
    await agent.callTool("world_command", { name: "rawMap", payload: legacyMap });
    await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json", space: "default" },
      (payload) => payload.width === 1 && payload.tiles?.[0] === 1,
      "space-less map cached under default",
    );
    expect((await agent.callTool("world_map")).payload).toEqual(isletMap);

    // Malformed (non-object) map payloads are ignored for every space.
    await agent.callTool("world_command", { name: "malformedMap" });
    await agent.callTool("world_command", {
      name: "rawMap",
      payload: ["not", "an", "object"],
    });
    const shout = await agent.callTool("world_command", {
      name: "shout",
      payload: { text: "after malformed maps" },
    });
    expect(shout.payload.ok).toBe(true);
    await waitForObservation(
      agent,
      undefined,
      (payload) =>
        payload.events.some(
          (event: any) => event.name === "shout" && event.payload?.text === "after malformed maps",
        ),
      "shout after malformed maps",
    );
    expect((await agent.callTool("world_map")).payload).toEqual(isletMap);
    expect((await agent.callTool("world_map", { space: "islet" })).payload).toEqual(isletMap);
    expect((await agent.callTool("world_map", { space: "default" })).payload).toEqual(
      legacyMap,
    );

    // Disconnect + fresh welcome clears all cached maps.
    agent.handle.client.close();
    const closeDeadline = Date.now() + 2000;
    for (;;) {
      const status = (await agent.callTool("world_status")).payload;
      if (status.joined === false && status.connected === false) break;
      if (Date.now() > closeDeadline) throw new Error("timeout waiting for disconnect");
      await sleep(10);
    }
    agent.handle.client.connect();
    const rejoined = await waitForToolSuccess(
      agent,
      "world_status",
      undefined,
      (payload) =>
        payload.joined === true &&
        payload.connected === true &&
        payload.currentSpace === "islet",
      "rejoined after disconnect",
    );
    // The persistent player entity rebinds in "islet"; maps are not re-sent.
    expect(rejoined.currentSpace).toBe("islet");
    for (const entry of [
      { args: { space: "default" }, space: "default" },
      { args: { space: "islet" }, space: "islet" },
      { args: {}, space: "islet" },
    ]) {
      const cleared = await agent.callTool("world_map", entry.args);
      expect(cleared.isError).toBe(true);
      expect(cleared.payload).toEqual({
        error: "not_available",
        message: `map event for space '${entry.space}' not received yet`,
      });
    }
  });

  it("handles custom maps, invalid map data, and large map payloads", async () => {
    const rig = await startRig();
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "initial state",
    );

    // Unknown tile id with missing biomes and extra payload fields.
    const customMap = {
      width: 2,
      height: 1,
      tiles: [9, 2],
      extra: true,
    };
    const raw = await agent.callTool("world_command", {
      name: "rawMap",
      payload: customMap,
    });
    expect(raw.payload.ok).toBe(true);
    const mapJson = await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.width === 2 && payload.tiles?.[0] === 9,
      "custom map json",
    );
    expect(mapJson).toEqual(customMap);
    const mapAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(mapAscii.isError).toBe(false);
    expect(mapAscii.payload).toEqual({
      width: 2,
      height: 1,
      biomes: {},
      rows: ["?,"],
      legend: { "?": "9", ",": "2" },
    });

    // Unknown id with a custom biome name still uses "?" plus the legend name.
    await agent.callTool("world_command", {
      name: "rawMap",
      payload: { width: 1, height: 1, tiles: [7], biomes: { "7": "lava" } },
    });
    await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.width === 1 && payload.tiles?.[0] === 7,
      "custom map with biome name",
    );
    const lavaAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(lavaAscii.payload).toEqual({
      width: 1,
      height: 1,
      biomes: { "7": "lava" },
      rows: ["?"],
      legend: { "?": "lava" },
    });

    // Invalid map payload for ASCII rendering (json still returns it raw).
    await agent.callTool("world_command", { name: "invalidMap" });
    const invalidJson = await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.width === 0,
      "invalid map json",
    );
    expect(invalidJson).toEqual({ width: 0, height: 2, tiles: [] });
    const invalidAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(invalidAscii.isError).toBe(true);
    expect(invalidAscii.payload).toEqual({ error: "invalid_map_data" });

    await agent.callTool("world_command", {
      name: "rawMap",
      payload: { width: 2, height: 2, tiles: [0, 1] },
    });
    await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.width === 2 && payload.height === 2,
      "short tiles map",
    );
    const shortTilesAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(shortTilesAscii.isError).toBe(true);
    expect(shortTilesAscii.payload).toEqual({ error: "invalid_map_data" });

    // Large map payload is cached in full even though the event log keeps only
    // a small { name, tick } marker (event payloads over 2000 chars truncate).
    const largeMap = buildLargeMap();
    expect(JSON.stringify(largeMap).length).toBeGreaterThan(2000);
    await agent.callTool("world_command", { name: "largeMap" });
    const cachedLarge = await waitForToolSuccess(
      agent,
      "world_map",
      { format: "json" },
      (payload) => payload.tiles?.length === LARGE_MAP_WIDTH * LARGE_MAP_HEIGHT,
      "large map json",
    );
    expect(cachedLarge).toEqual(largeMap);

    const largeAscii = await agent.callTool("world_map", { format: "ascii" });
    expect(largeAscii.isError).toBe(false);
    expect(largeAscii.payload.width).toBe(LARGE_MAP_WIDTH);
    expect(largeAscii.payload.height).toBe(LARGE_MAP_HEIGHT);
    expect(largeAscii.payload.rows).toHaveLength(LARGE_MAP_HEIGHT);
    expect(
      largeAscii.payload.rows.every((row: string) => row.length === LARGE_MAP_WIDTH),
    ).toBe(true);
    expect(largeAscii.payload.rows[0]).toBe("~.,T^".repeat(10));
    expect(largeAscii.payload.legend).toEqual({
      "~": "water",
      ".": "sand",
      ",": "grass",
      T: "forest",
      "^": "rock",
    });

    const observation = await agent.callTool("world_observe");
    const mapMarkers = observation.payload.events.filter(
      (event: any) => event.name === "map",
    );
    expect(mapMarkers.length).toBeGreaterThan(0);
    for (const marker of mapMarkers) {
      expect(marker).toEqual({ name: "map", tick: expect.any(Number) });
      expect("payload" in marker).toBe(false);
    }
  });

  it("waits for observed tick progress and times out when the world does not tick", async () => {
    const rig = await startRig({ tickRate: 100 });
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);
    await waitForObservation(
      agent,
      undefined,
      (payload) => payload.joined === true && payload.self !== null,
      "initial state",
    );

    const before = agent.handle.client.tick;
    const waited = await agent.callTool("world_wait", { ticks: 2, ms: 2000 });
    expect(waited.isError).toBe(false);
    expect(waited.payload.ok).toBe(true);
    expect(waited.payload.tick).toBeGreaterThanOrEqual(before + 2);
    expect(waited.payload.entityCount).toBe(3);
    expect(Array.isArray(waited.payload.events)).toBe(true);

    // Manual (non-ticking) world: wait times out.
    const frozenRig = await startRig({ start: false });
    const frozenAgent = createAgent(frozenRig.url, { participantKey: "bob" });
    await frozenAgent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(frozenAgent);

    const timedOut = await frozenAgent.callTool("world_wait", { ticks: 1, ms: 120 });
    expect(timedOut.isError).toBe(true);
    expect(timedOut.payload).toEqual({ ok: false, error: "timeout", tick: 0 });
  });

  it("returns a timeout tool error for world_command when no tick occurs", async () => {
    const rig = await startRig({ start: false });
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);

    const timedOut = await agent.callTool("world_command", {
      name: "move",
      payload: { dx: 1, dy: 0 },
      waitMs: 80,
    });
    expect(timedOut.isError).toBe(true);
    expect(timedOut.payload).toEqual({
      ok: false,
      error: "timeout",
      requestId: expect.any(String),
      tick: 0,
    });
    expect(Object.keys(timedOut.payload).sort()).toEqual(["error", "ok", "requestId", "tick"]);
  });

  it("supports authentication: reports rejects for wrong tokens and joins with the right token", async () => {
    const secretToken = "secret-token-do-not-log";
    const wrongToken = "wrong-token-do-not-log";
    const rig = await startRig({ authenticate: createTokenAuthenticator(secretToken), start: false });

    const wrongAgent = createAgent(rig.url, {
      participantKey: "eve",
      token: wrongToken,
    });
    await wrongAgent.handle.waitForConnectedOrRejected(1000);
    const rejectedStatus = await waitForJoinedOrRejected(wrongAgent);
    expect(rejectedStatus).toMatchObject({
      url: rig.url,
      participantKey: "eve",
      joined: false,
      connected: false,
      lastReject: "unauthorized",
      sessionId: null,
      entityId: null,
      entityCount: 0,
    });
    expect(rejectedStatus.lastError).toBeUndefined();

    const rejectedObserve = await wrongAgent.callTool("world_observe");
    expect(rejectedObserve.isError).toBe(false);
    expect(rejectedObserve.payload).toEqual({
      joined: false,
      tick: 0,
      self: null,
      entities: [],
      entityCount: 0,
      truncated: false,
      events: [],
    });

    const rejectedCommand = await wrongAgent.callTool("world_command", {
      name: "move",
      payload: { dx: 1, dy: 0 },
    });
    expect(rejectedCommand.isError).toBe(true);
    expect(rejectedCommand.payload).toEqual({ error: "not_joined" });

    const rejectedWait = await wrongAgent.callTool("world_wait", { ticks: 1, ms: 100 });
    expect(rejectedWait.isError).toBe(true);
    expect(rejectedWait.payload).toEqual({ error: "not_joined" });

    const rejectedMap = await wrongAgent.callTool("world_map");
    expect(rejectedMap.isError).toBe(true);
    expect(rejectedMap.payload).toEqual({ error: "not_joined" });

    const rejectedContent = await wrongAgent.callTool("world_content");
    expect(rejectedContent.isError).toBe(true);
    expect(rejectedContent.payload).toEqual({ error: "not_joined" });

    // The agent stays alive serving status after rejection.
    const stillThere = await wrongAgent.callTool("world_status");
    expect(stillThere.payload.lastReject).toBe("unauthorized");
    expect(wrongAgent.logs.some((line) => line.includes(wrongToken))).toBe(false);

    const goodAgent = createAgent(rig.url, {
      participantKey: "alice",
      token: secretToken,
    });
    await goodAgent.handle.waitForConnectedOrRejected(1000);
    const goodStatus = await waitForJoined(goodAgent);
    expect(goodStatus).toMatchObject({
      participantKey: "alice",
      joined: true,
      connected: true,
    });
    expect(typeof goodStatus.entityId).toBe("number");
    expect(goodAgent.logs.some((line) => line.includes(secretToken))).toBe(false);
  });

  it("close() is idempotent and settles pending tool calls instead of hanging", async () => {
    const rig = await startRig({ start: false });
    const agent = createAgent(rig.url);
    await agent.handle.waitForConnectedOrRejected(1000);
    await waitForJoined(agent);

    const waitPromise = agent.callTool("world_wait", { ticks: 5, ms: 30000 });
    const commandPromise = agent.callTool("world_command", {
      name: "move",
      payload: { dx: 1, dy: 0 },
      waitMs: 30000,
    });

    // A ping response confirms both prior tool calls were dispatched and are
    // now waiting (on a tick / commandResult).
    const ping = await agent.rawRequest("ping");
    expect(ping.result).toEqual({});

    await agent.handle.close();
    await agent.handle.close();

    const [waitOutcome, commandOutcome] = await Promise.all([waitPromise, commandPromise]);
    expect(waitOutcome.isError).toBe(true);
    expect(waitOutcome.payload).toEqual({ ok: false, error: "not_connected", tick: 0 });
    expect(commandOutcome.isError).toBe(true);
    expect(commandOutcome.payload).toEqual({
      ok: false,
      error: "not_connected",
      requestId: expect.any(String),
      tick: 0,
    });

    // Input is no longer read after close.
    const countAfterClose = agent.responses.length;
    agent.input.write(JSON.stringify({ jsonrpc: "2.0", id: 4242, method: "ping" }) + "\n");
    await sleep(30);
    expect(agent.responses.length).toBe(countAfterClose);
  });
});

async function waitForJoinedOrRejected(agent: TestAgent, timeoutMs = 2000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  for (;;) {
    const { payload } = await agent.callTool("world_status");
    last = payload;
    if (payload.joined === false && payload.lastReject !== undefined) return payload;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for rejection: ${JSON.stringify(last)}`);
    }
    await sleep(10);
  }
}
