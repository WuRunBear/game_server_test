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
    map(ctx: GameContext, _session: SessionInfo, _payload: unknown): void {
      ctx.emitAll("map", { tiles: "z".repeat(5000) });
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
