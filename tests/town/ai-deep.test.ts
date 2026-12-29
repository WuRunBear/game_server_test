import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ClientConnection } from "../../src/server/connection.js";
import type { Authenticator } from "../../src/server/auth.js";
import { createLogger, silentLogger, type Logger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { PROTOCOL_VERSION } from "../../src/protocol/messages.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  DEFAULT_TOWN_SEED,
  MAX_AI_OBSERVATION_CHARS,
  MAX_AI_PLAN_STEPS,
  ResidentAIPlan,
  ResidentDirective,
  ResidentInfo,
  ResidentMemory,
  ResidentState,
  ResidentVisitorBonds,
  TOWN_AI_ENV_KEYS,
  TOWN_AI_SYSTEM_PROMPT,
  TOWN_DEFAULT_VIEW_RADIUS,
  TownAIStats,
  TownAIService,
  TownClock,
  TownHazards,
  TownSecurity,
  applyAiDecision,
  applyAiPlan,
  applyTownAIConfigPatch,
  buildObservation,
  createTownGame,
  describeTownAIConfig,
  extractUsage,
  getTownAIServiceForWorld,
  normalizeTownAIConfig,
  parseAiDecision,
  parseTownAIConfig,
  tickForMinute,
  validatePlanDecision,
  type FetchLike,
  type FetchResponseLike,
  type TownAIConfig,
  type TownAIServiceStats,
  type TownAIStatus,
} from "../../games/town/index.js";

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;

  constructor(id = "conn") {
    this.id = id;
  }

  send(raw: string | Uint8Array): void {
    this.sent.push(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
  }

  close(): void {
    this.closed = true;
  }

  parsed(): JsonObject[] {
    return this.sent.map((raw) => JSON.parse(raw) as JsonObject);
  }

  clear(): void {
    this.sent.length = 0;
  }
}

function captureLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger("town-ai-deep-test", {
    level: "debug",
    sink: (_lvl, line) => lines.push(line),
  });
  return { logger, lines };
}

function makeAuth(): Authenticator {
  return (request) => {
    if (request.token === "admin-token") {
      return { ok: true, participantKey: "boss", roles: ["admin"] };
    }
    if (request.token === "player-token") {
      return { ok: true, participantKey: "pal", roles: ["player"] };
    }
    if (request.token === "observer-token") {
      return { ok: true, participantKey: "watch", roles: ["observer"] };
    }
    return { ok: false, reason: "unauthorized" };
  };
}

function makeServer(
  residentCount = 8,
  options: { worldId?: string; authenticate?: Authenticator } = {},
) {
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount,
    wildlifeCount: 0,
    domesticCount: 0,
  });
  const server = new WorldServer({
    game,
    worldId: options.worldId ?? "town-ai-deep",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    ...(options.authenticate !== undefined ? { authenticate: options.authenticate } : {}),
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { game, server, world, worldEid };
}

function residentEid(world: any, id: string): number {
  for (const eid of world.query(ResidentInfo) as number[]) {
    if (world.getComponent(eid, ResidentInfo)?.id === id) return eid;
  }
  throw new Error(`resident ${id} not found`);
}

function residentId(world: any, eid: number): string {
  return world.getComponent(eid, ResidentInfo)?.id ?? String(eid);
}

function okResponse(content: string, usage?: Record<string, number>): FetchResponseLike {
  const envelope: Record<string, unknown> = {
    choices: [{ message: { content } }],
  };
  if (usage !== undefined) envelope.usage = usage;
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(envelope),
  };
}

function errorResponse(status: number): FetchResponseLike {
  return { ok: false, status, text: async () => `error ${status}` };
}

function testConfig(overrides: Partial<TownAIConfig> = {}): TownAIConfig {
  return {
    enabled: true,
    baseUrl: "http://mock.local/v1",
    apiKey: null,
    model: "test-model",
    residents: "r01",
    intervalMs: 1000,
    timeoutMs: 1000,
    maxConcurrency: 4,
    temperature: 0.2,
    reasoningEffort: null,
    ...overrides,
  };
}

function hello(
  server: WorldServer,
  conn: FakeConnection,
  fields: { participantKey?: string; token?: string } = {},
): JsonObject {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, ...fields }),
  );
  const messages = conn.parsed();
  return messages[messages.length - 1]!;
}

function sendAiCommand(
  server: WorldServer,
  conn: FakeConnection,
  payload: unknown,
  requestId = "ai-req",
): { messages: JsonObject[]; aiEvent: JsonObject | undefined; commandResults: JsonObject[] } {
  conn.clear();
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "command", name: "ai", payload, requestId }),
  );
  server.step();
  const messages = conn.parsed();
  const aiEvents = messages
    .filter((message) => message.type === "state")
    .flatMap((message) => (message.events as JsonObject[] | undefined) ?? [])
    .filter((event) => event.name === "ai");
  const aiEvent = aiEvents[aiEvents.length - 1]?.payload as JsonObject | undefined;
  const commandResults = messages.filter((message) => message.type === "commandResult");
  return { messages, aiEvent, commandResults };
}

function stateEvents(conn: FakeConnection, name?: string): JsonObject[] {
  return conn
    .parsed()
    .filter((message) => message.type === "state")
    .flatMap((message) => (message.events as JsonObject[] | undefined) ?? [])
    .filter((event) => name === undefined || event.name === name);
}

function makeObservationWorld(residentCount = 20) {
  return makeServer(residentCount, { worldId: "town-ai-obs" });
}

describe("town AI deep config and stats contract", () => {
  it("parses new budget/plan/circuit env vars with validation and secret-free describe", () => {
    const defaults = normalizeTownAIConfig(parseTownAIConfig({}));
    expect(defaults).toMatchObject({
      maxRequestsPerDay: 500,
      maxRequestsPerResidentPerDay: 200,
      maxConsecutiveFailures: 5,
      circuitCooldownMs: 30_000,
      circuitMaxCooldownMs: 300_000,
      skipSleeping: false,
      planStepTicks: 60,
      maxPlanSteps: 4,
      maxOutputTokens: 120,
    });

    const cfg = parseTownAIConfig({
      TOWN_AI_BASE_URL: "http://mock.local/v1",
      TOWN_AI_API_KEY: "sk-deep-secret",
      TOWN_AI_MAX_REQUESTS_PER_DAY: "0",
      TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY: "20",
      TOWN_AI_MAX_CONSECUTIVE_FAILURES: "3",
      TOWN_AI_CIRCUIT_COOLDOWN_MS: "500",
      TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS: "4000",
      TOWN_AI_SKIP_SLEEPING: "true",
      TOWN_AI_PLAN_STEP_TICKS: "25",
      TOWN_AI_MAX_PLAN_STEPS: "2",
      TOWN_AI_MAX_OUTPUT_TOKENS: "200",
    });
    expect(cfg).toMatchObject({
      maxRequestsPerDay: 0,
      maxRequestsPerResidentPerDay: 20,
      maxConsecutiveFailures: 3,
      circuitCooldownMs: 500,
      circuitMaxCooldownMs: 4000,
      skipSleeping: true,
      planStepTicks: 25,
      maxPlanSteps: 2,
      maxOutputTokens: 200,
    });
    expect(parseTownAIConfig({ TOWN_AI_SKIP_SLEEPING: "0" }).skipSleeping).toBe(false);
    expect(parseTownAIConfig({ TOWN_AI_SKIP_SLEEPING: "TRUE" }).skipSleeping).toBe(true);

    const invalidEnvs: Array<[Record<string, string>, RegExp]> = [
      [{ TOWN_AI_MAX_REQUESTS_PER_DAY: "-1" }, /TOWN_AI_MAX_REQUESTS_PER_DAY/],
      [{ TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY: "100001" }, /TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY/],
      [{ TOWN_AI_MAX_CONSECUTIVE_FAILURES: "101" }, /TOWN_AI_MAX_CONSECUTIVE_FAILURES/],
      [{ TOWN_AI_CIRCUIT_COOLDOWN_MS: "50" }, /TOWN_AI_CIRCUIT_COOLDOWN_MS/],
      [{ TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS: "499" }, /TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS/],
      [{ TOWN_AI_CIRCUIT_COOLDOWN_MS: "600", TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS: "500" }, /TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS/],
      [{ TOWN_AI_SKIP_SLEEPING: "maybe" }, /TOWN_AI_SKIP_SLEEPING/],
      [{ TOWN_AI_PLAN_STEP_TICKS: "0" }, /TOWN_AI_PLAN_STEP_TICKS/],
      [{ TOWN_AI_PLAN_STEP_TICKS: "601" }, /TOWN_AI_PLAN_STEP_TICKS/],
      [{ TOWN_AI_MAX_PLAN_STEPS: "0" }, /TOWN_AI_MAX_PLAN_STEPS/],
      [{ TOWN_AI_MAX_PLAN_STEPS: "5" }, /TOWN_AI_MAX_PLAN_STEPS/],
      [{ TOWN_AI_MAX_OUTPUT_TOKENS: "15" }, /TOWN_AI_MAX_OUTPUT_TOKENS/],
      [{ TOWN_AI_MAX_OUTPUT_TOKENS: "1025" }, /TOWN_AI_MAX_OUTPUT_TOKENS/],
    ];
    for (const [env, pattern] of invalidEnvs) {
      expect(() => parseTownAIConfig(env), JSON.stringify(env)).toThrow(pattern);
    }

    const described = JSON.stringify(describeTownAIConfig(cfg));
    expect(described).not.toContain("sk-deep-secret");
    expect(described).not.toContain("mock.local");
    expect(JSON.parse(described)).toMatchObject({
      enabled: true,
      model: "gpt-4o-mini",
      baseUrlConfigured: true,
      apiKeyConfigured: true,
      maxRequestsPerDay: 0,
      skipSleeping: true,
      planStepTicks: 25,
      maxPlanSteps: 2,
      maxOutputTokens: 200,
    });
  });

  it("validates runtime config patches atomically and rejects server-side keys", () => {
    const current = normalizeTownAIConfig(
      testConfig({ residents: "r01", maxOutputTokens: 120, reasoningEffort: "none" }),
    );
    const next = applyTownAIConfigPatch(current, {
      model: "next-model",
      intervalMs: 500,
      temperature: 0.7,
      reasoningEffort: null,
      maxPlanSteps: 2,
      skipSleeping: true,
    });
    expect(next).toMatchObject({
      model: "next-model",
      intervalMs: 500,
      temperature: 0.7,
      reasoningEffort: null,
      maxPlanSteps: 2,
      skipSleeping: true,
    });
    expect(current.model).toBe("test-model");
    expect(() => applyTownAIConfigPatch(current, { intervalMs: 5 })).toThrow(/INTERVAL_MS/);
    expect(() => applyTownAIConfigPatch(current, { maxPlanSteps: 5 })).toThrow(/MAX_PLAN_STEPS/);
    expect(() => applyTownAIConfigPatch(current, { apiKey: "leak" })).toThrow(/server-side/);
    expect(() => applyTownAIConfigPatch(current, { baseUrl: "http://evil" })).toThrow(/server-side/);
    expect(() => applyTownAIConfigPatch(current, { enabled: false })).toThrow(/server-side/);
    expect(() => applyTownAIConfigPatch(current, { nope: 1 })).toThrow(/Unknown/);
    expect(() =>
      applyTownAIConfigPatch(current, { circuitCooldownMs: 1000, circuitMaxCooldownMs: 500 }),
    ).toThrow(/MAX_COOLDOWN/);
  });
});

describe("town AI runtime control command and RBAC", () => {
  it("supports admin status/assign/set/pause/resume with timers, scoped events, atomic validation and API safety", async () => {
    const { server, world, worldEid } = makeServer(8, {
      worldId: "town-ai-control",
      authenticate: makeAuth(),
    });
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    let mode: "ok" | "pending" = "ok";
    const deferredResolvers: Array<(res: FetchResponseLike) => void> = [];
    let aborted = false;
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      init.signal.addEventListener("abort", () => {
        aborted = true;
      });
      if (mode === "pending") {
        return new Promise<FetchResponseLike>((resolve) => {
          deferredResolvers.push(resolve);
        });
      }
      return okResponse('{"action":"wait","target":null,"reason":"idle"}');
    };
    const intervals: Array<{ handle: number; ms: number; cb: () => void; cleared: boolean }> = [];
    let nextHandle = 1;
    const setIntervalFn = (cb: () => void, ms: number): number => {
      const handle = nextHandle;
      nextHandle += 1;
      intervals.push({ handle, ms, cb, cleared: false });
      return handle;
    };
    const clearIntervalFn = (handle: unknown): void => {
      const row = intervals.find((item) => item.handle === handle);
      if (row !== undefined) row.cleared = true;
    };
    const activeIntervals = () => intervals.filter((item) => !item.cleared);
    const { logger, lines } = captureLogger();
    const service = new TownAIService({
      config: parseTownAIConfig({
        TOWN_AI_BASE_URL: "http://mock.local/v1",
        TOWN_AI_API_KEY: "sk-runtime-secret",
        TOWN_AI_MODEL: "start-model",
        TOWN_AI_RESIDENTS: "none",
        TOWN_AI_INTERVAL_MS: "1000",
      }),
      world,
      worldId: "town-ai-control",
      fetchImpl,
      logger,
      setIntervalFn,
      clearIntervalFn,
    });
    expect(getTownAIServiceForWorld(world)).toBe(service);
    service.start();
    expect(activeIntervals()).toHaveLength(0);

    const admin = new FakeConnection("admin");
    const player = new FakeConnection("player");
    const observer = new FakeConnection("observer");
    expect(hello(server, admin, { token: "admin-token" })).toMatchObject({
      type: "welcome",
      participantKey: "boss",
    });
    expect(hello(server, player, { token: "player-token" })).toMatchObject({
      type: "welcome",
      participantKey: "pal",
    });
    expect(hello(server, observer, { token: "observer-token" })).toMatchObject({
      type: "welcome",
      participantKey: "watch",
    });
    server.step();

    // status
    const statusRes = sendAiCommand(server, admin, { action: "status" });
    expect(statusRes.aiEvent).toMatchObject({
      ok: true,
      action: "status",
    });
    const status0 = statusRes.aiEvent!.status as TownAIStatus;
    expect(status0).toMatchObject({
      running: true,
      paused: false,
      timerScheduled: false,
      assignedEntityIds: [],
      config: {
        enabled: true,
        model: "start-model",
        apiKeyConfigured: true,
        baseUrlConfigured: true,
      },
    });
    expect(statusRes.commandResults.map((r) => r.ok)).toEqual([true]);

    // assign 2 residents + one unknown; timer starts exactly once
    const assignRes = sendAiCommand(server, admin, {
      action: "assign",
      residents: "r01, r03, Nobody Real",
    });
    expect(assignRes.aiEvent).toMatchObject({
      ok: true,
      action: "assign",
      assigned: 2,
      unknown: ["Nobody Real"],
    });
    expect(assignRes.aiEvent!.assignedEntityIds).toEqual(["r01", "r03"]);
    expect(service.assignedEntityIds).toHaveLength(2);
    expect(activeIntervals()).toHaveLength(1);
    expect(activeIntervals()[0]!.ms).toBe(1000);
    expect(lines.join("\n")).toContain("did not match any resident");

    // set runtime fields; interval change replaces the timer cleanly
    const setRes = sendAiCommand(server, admin, {
      action: "set",
      config: {
        model: "town-model-2",
        intervalMs: 250,
        maxConcurrency: 2,
        temperature: 0.5,
        reasoningEffort: "none",
        maxRequestsPerDay: 100,
        planStepTicks: 30,
        maxOutputTokens: 200,
      },
    });
    expect(setRes.aiEvent).toMatchObject({
      ok: true,
      action: "set",
      config: {
        model: "town-model-2",
        intervalMs: 250,
        maxConcurrency: 2,
        temperature: 0.5,
        reasoningEffort: "none",
        maxRequestsPerDay: 100,
        planStepTicks: 30,
        maxOutputTokens: 200,
      },
    });
    expect(activeIntervals()).toHaveLength(1);
    expect(activeIntervals()[0]!.ms).toBe(250);
    expect(intervals[0]!.cleared).toBe(true);

    // maxConcurrency-only update keeps the same timer handle (no duplicate interval)
    const sameTimerHandle = activeIntervals()[0]!.handle;
    const mcRes = sendAiCommand(server, admin, {
      action: "set",
      config: { maxConcurrency: 3 },
    });
    expect(mcRes.aiEvent!.ok).toBe(true);
    expect(activeIntervals()).toHaveLength(1);
    expect(activeIntervals()[0]!.handle).toBe(sameTimerHandle);

    // invalid update is atomic: config/timer unchanged; secret/url rejected
    const badTimerHandle = activeIntervals()[0]!.handle;
    const invalidRes = sendAiCommand(server, admin, {
      action: "set",
      config: { intervalMs: 5, model: "should-not-apply" },
    });
    expect(invalidRes.aiEvent).toMatchObject({
      ok: false,
      action: "set",
      error: "invalid_request",
    });
    expect(invalidRes.aiEvent!.message).not.toContain("sk-runtime-secret");
    expect(service.config.model).toBe("town-model-2");
    expect(service.config.intervalMs).toBe(250);
    expect(activeIntervals()).toHaveLength(1);
    expect(activeIntervals()[0]!.handle).toBe(badTimerHandle);
    const secretSet = sendAiCommand(server, admin, {
      action: "set",
      config: { apiKey: "sk-evil-client-key" },
    });
    expect(secretSet.aiEvent).toMatchObject({ ok: false, error: "invalid_request" });
    expect(JSON.stringify(secretSet.messages)).not.toContain("sk-evil-client-key");
    expect(service.config.apiKey).toBe("sk-runtime-secret");

    // player is rejected with a clear forbidden event scoped to the requester
    admin.clear();
    const playerRes = sendAiCommand(server, player, { action: "status" });
    expect(playerRes.aiEvent).toMatchObject({
      ok: false,
      action: "status",
      error: "forbidden",
      reason: "admin_role_required",
      roles: ["player"],
    });
    expect(playerRes.messages.some((m) => m.type === "state" && m.events !== undefined)).toBe(true);
    // admin did not receive the player's scoped response
    server.step();
    expect(stateEvents(admin, "ai")).toHaveLength(0);
    // player attempted status did not change config
    expect(service.config.model).toBe("town-model-2");

    // observer is blocked by kernel RBAC before the handler runs
    observer.clear();
    server.handleRawMessage(
      observer,
      JSON.stringify({ type: "command", name: "ai", payload: { action: "status" }, requestId: "obs-1" }),
    );
    server.step();
    const observerMessages = observer.parsed();
    expect(
      observerMessages.find((m) => m.type === "commandResult" && m.requestId === "obs-1"),
    ).toMatchObject({ ok: false, error: "forbidden" });
    expect(stateEvents(observer, "ai")).toHaveLength(0);
    expect(server.auditLog.recent().some((e) => e.action === "connection.forbidden")).toBe(true);

    // pause clears timer and skips requests; resume resets circuit and schedules requests
    const pauseRes = sendAiCommand(server, admin, { action: "pause" });
    expect(pauseRes.aiEvent).toMatchObject({ ok: true, action: "pause" });
    expect((pauseRes.aiEvent!.status as TownAIStatus).paused).toBe(true);
    expect(activeIntervals()).toHaveLength(0);
    expect(world.getComponent(worldEid, TownAIStats)).toMatchObject({ paused: true });
    const skippedBefore = service.getStats().skipped;
    service.poll();
    expect(calls).toHaveLength(0);
    expect(service.getStats().skipped).toBeGreaterThan(skippedBefore);

    const resumeRes = sendAiCommand(server, admin, { action: "resume" });
    expect(resumeRes.aiEvent).toMatchObject({ ok: true, action: "resume" });
    expect((resumeRes.aiEvent!.status as TownAIStatus).paused).toBe(false);
    expect(activeIntervals()).toHaveLength(1);
    expect(activeIntervals()[0]!.ms).toBe(250);
    service.poll();
    await service.whenIdle();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("http://mock.local/v1/chat/completions");
      expect(call.headers.authorization).toBe("Bearer sk-runtime-secret");
      expect(call.body.model).toBe("town-model-2");
      expect(call.body.max_tokens).toBe(200);
      expect(call.body.reasoning_effort).toBe("none");
      expect(call.body.temperature).toBe(0.5);
    }
    expect(service.getStats()).toMatchObject({
      requests: 2,
      ok: 2,
      model: "town-model-2",
      paused: false,
    });
    expect(world.getComponent(worldEid, TownAIStats)).toMatchObject({
      enabled: true,
      paused: false,
      model: "town-model-2",
      assigned: 2,
      requests: 2,
      ok: 2,
    });

    // unassign aborts/ignores in-flight results for removed residents and clears timer
    mode = "pending";
    service.poll();
    expect(service.inFlightCount).toBe(2);
    expect(service.getStats().requests).toBe(4);
    const r01Eid = residentEid(world, "r01");
    const unassignRes = sendAiCommand(server, admin, {
      action: "unassign",
      residents: "r01",
    });
    expect(unassignRes.aiEvent).toMatchObject({
      ok: true,
      action: "unassign",
      removed: 1,
      removedIds: ["r01"],
      assigned: 1,
      assignedEntityIds: ["r03"],
    });
    expect(aborted).toBe(true);
    expect(activeIntervals()).toHaveLength(1); // r03 still assigned
    for (const resolve of deferredResolvers.splice(0)) {
      resolve(okResponse('{"action":"go_to","target":"plaza","reason":"late"}'));
    }
    await service.whenIdle();
    expect(world.getComponent(r01Eid, ResidentDirective)).toBeUndefined();
    expect(service.getStats().ok).toBe(2); // late results from old generation ignored

    // stop clears the timer and registered service survives until dispose
    const stopPromise = service.stop();
    await stopPromise;
    expect(activeIntervals()).toHaveLength(0);
    expect(service.getStats().enabled).toBe(false);
    expect(world.getComponent(worldEid, TownAIStats)!.enabled).toBe(false);

    // audit/control logs and all sent messages are secret-free
    const allSent = [...admin.sent, ...player.sent, ...observer.sent].join("\n");
    const allLogs = lines.join("\n");
    for (const text of [allSent, allLogs, JSON.stringify(service.getStats())]) {
      expect(text).not.toContain("sk-runtime-secret");
      expect(text).not.toContain("sk-evil-client-key");
      expect(text).not.toContain("mock.local");
    }
    expect(allLogs).toContain("town AI runtime control");
    expect(allLogs).toContain("admin_role_required");
    await service.dispose();
    expect(getTownAIServiceForWorld(world)).toBeUndefined();
  });

  it("rejects unauthenticated open-join guests (default player role) and observer/player direct calls", async () => {
    const { server } = makeServer(4, { worldId: "town-ai-open" });
    const guest = new FakeConnection("guest");
    expect(hello(server, guest, {})).toMatchObject({ type: "welcome", participantKey: "guest-1" });
    const res = sendAiCommand(server, guest, { action: "status" });
    expect(res.aiEvent).toMatchObject({
      ok: false,
      action: "status",
      error: "forbidden",
      reason: "admin_role_required",
      roles: ["player"],
    });

    // Direct handler invocation with observer roles is also denied (safe default).
    const direct = makeServer(4, { worldId: "town-ai-direct" });
    const conn = new FakeConnection("direct");
    const session = {
      sessionId: "s-direct",
      participantKey: "direct-player",
      entityId: null,
      connectedAtTick: 0,
      roles: ["observer"] as const,
    };
    let emitted: { name: string; payload: any } | undefined;
    const ctx = {
      world: direct.world,
      tick: 0,
      dtMs: 50,
      tickRate: 20,
      worldId: "town-ai-direct",
      listSessions: () => [],
      getSession: () => undefined,
      bindEntity: () => {},
      unbindEntity: () => {},
      emitTo: (_sessionId: string, name: string, payload?: unknown) => {
        emitted = { name, payload };
      },
      emitAll: () => {},
    };
    const handler = direct.game.commands!.ai!;
    handler(ctx as any, session as any, { action: "status" });
    expect(emitted).toMatchObject({
      name: "ai",
      payload: {
        ok: false,
        error: "forbidden",
        reason: "admin_role_required",
        roles: ["observer"],
      },
    });
    void conn;
  });

  it("reloads allowlisted TOWN_AI_* from env file atomically (no secret leakage)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "town-ai-env-"));
    const envFile = join(dir, ".env");
    const savedEnvFile = process.env.TOWN_ENV_FILE;
    const saved = new Map<string, string | undefined>();
    for (const key of TOWN_AI_ENV_KEYS) saved.set(key, process.env[key]);
    const { server, world, worldEid } = makeServer(6, {
      worldId: "town-ai-reload",
      authenticate: makeAuth(),
    });
    const calls: Array<{ body: any; headers: Record<string, string> }> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      calls.push({ body: JSON.parse(init.body), headers: init.headers });
      return okResponse('{"action":"wait","target":null,"reason":"idle"}');
    };
    const intervals: Array<{ handle: number; ms: number; cleared: boolean }> = [];
    let handleSeq = 1;
    const { logger, lines } = captureLogger();
    const service = new TownAIService({
      config: testConfig({
        apiKey: "sk-before-reload",
        model: "before-model",
        residents: "r01",
        intervalMs: 1000,
      }),
      world,
      worldId: "town-ai-reload",
      fetchImpl,
      logger,
      autoSchedule: false,
      setIntervalFn: (_cb, ms) => {
        const handle = handleSeq++;
        intervals.push({ handle, ms, cleared: false });
        return handle;
      },
      clearIntervalFn: (handle) => {
        const row = intervals.find((item) => item.handle === handle);
        if (row !== undefined) row.cleared = true;
      },
    });
    service.start();
    const admin = new FakeConnection("admin");
    hello(server, admin, { token: "admin-token" });
    server.step();

    try {
      for (const key of TOWN_AI_ENV_KEYS) delete process.env[key];
      writeFileSync(
        envFile,
        [
          "TOWN_AI_BASE_URL=http://mock.local/v2",
          "TOWN_AI_API_KEY=sk-reloaded-secret",
          "TOWN_AI_MODEL=reloaded-model",
          "TOWN_AI_RESIDENTS=r01",
          "TOWN_AI_INTERVAL_MS=500",
          "TOWN_AI_TEMPERATURE=0.3",
          "TOWN_AI_REASONING_EFFORT=low",
          "TOWN_AI_MAX_REQUESTS_PER_DAY=50",
        ].join("\n"),
        "utf8",
      );
      process.env.TOWN_ENV_FILE = envFile;
      const reloadRes = sendAiCommand(server, admin, { action: "reload" });
      expect(reloadRes.aiEvent).toMatchObject({ ok: true, action: "reload" });
      const status = reloadRes.aiEvent!.status as TownAIStatus;
      expect(status.config).toMatchObject({
        model: "reloaded-model",
        residents: "r01",
        intervalMs: 500,
        temperature: 0.3,
        reasoningEffort: "low",
        maxRequestsPerDay: 50,
        apiKeyConfigured: true,
        baseUrlConfigured: true,
      });
      expect(service.config.apiKey).toBe("sk-reloaded-secret");
      expect(service.config.baseUrl).toBe("http://mock.local/v2");
      expect(world.getComponent(worldEid, TownAIStats)).toMatchObject({ model: "reloaded-model" });

      // invalid env file reload is atomic (old config retained)
      writeFileSync(envFile, "TOWN_AI_INTERVAL_MS=5\n", "utf8");
      const badReload = sendAiCommand(server, admin, { action: "reload" });
      expect(badReload.aiEvent).toMatchObject({
        ok: false,
        action: "reload",
        error: "invalid_request",
      });
      expect(service.config.model).toBe("reloaded-model");
      expect(service.config.intervalMs).toBe(500);
      expect(service.config.apiKey).toBe("sk-reloaded-secret");
      const allText = [...admin.sent, ...lines].join("\n");
      expect(allText).not.toContain("sk-reloaded-secret");
      expect(allText).not.toContain("sk-before-reload");
      expect(allText).not.toContain("mock.local");
    } finally {
      await service.dispose();
      for (const key of TOWN_AI_ENV_KEYS) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (savedEnvFile === undefined) delete process.env.TOWN_ENV_FILE;
      else process.env.TOWN_ENV_FILE = savedEnvFile;
      rmSync(dir, { recursive: true, force: true });
    }
    void calls;
  });
});

describe("town AI enriched observation", () => {
  it("includes bounded deterministic context for memories, bonds, venues, health, security and plan progress", () => {
    const { server, world, worldEid } = makeObservationWorld(20);
    world.setTick(tickForMinute(1, 600) - 1);
    server.step();
    const eid = residentEid(world, "r01");
    const clock = world.getComponent(worldEid, TownClock)!;

    // 5 memories with distinct recency/importance.
    const memories = [10, 20, 30, 40, 50].map((tick, index) => ({
      tick,
      kind: "meal" as const,
      importance: [10, 80, 20, 90, 30][index]!,
      valence: 10,
      summary: `memory-${index}`,
    }));
    world.setComponent(eid, ResidentMemory, { memories, lastDecayDay: 1 });

    // 4 visitor bonds; top 3 by lastTick.
    world.setComponent(eid, ResidentVisitorBonds, {
      edges: [
        { visitorKey: "v-old", familiarity: 10, trust: 5, affection: 7, gifts: 0, talkCount: 1, lastTick: 50 },
        { visitorKey: "v-new", familiarity: 40, trust: 30, affection: 25, gifts: 2, talkCount: 6, lastTick: 400 },
        { visitorKey: "v-mid", familiarity: 20, trust: 15, affection: 12, gifts: 1, talkCount: 3, lastTick: 250 },
        { visitorKey: "v-2nd", familiarity: 30, trust: 20, affection: 18, gifts: 0, talkCount: 4, lastTick: 300 },
      ],
      lastDecayDay: 1,
    });

    const hazards = world.getComponent(worldEid, TownHazards)!;
    world.setComponent(worldEid, TownHazards, {
      ...hazards,
      activeHazard: {
        kind: "heatwave",
        severity: 2,
        startDay: clock.day,
        endDay: clock.day + 2,
      },
      lastHazardDay: clock.day,
      lastDailyDay: clock.day,
    });
    const security = world.getComponent(worldEid, TownSecurity)!;
    world.setComponent(worldEid, TownSecurity, {
      ...security,
      activeIncident: {
        id: "inc-obs",
        kind: "dispute",
        day: clock.day,
        placeId: "plaza",
        severity: 2,
        status: "pending",
        victimId: "r01",
        otherId: "r02",
        responderId: null,
        reportedTick: world.tick,
        resolveTick: world.tick + 100,
        resolvedTick: null,
        lossCoins: 0,
        injuryHealthLoss: 0,
      },
    });

    const planDecision = {
      action: "wait" as const,
      target: null,
      reason: "wait",
      goal: "rest then walk",
      plan: [
        { action: "wait" as const, target: null, reason: "rest", until: 10 },
        { action: "go_to" as const, target: "plaza", reason: "walk", until: 8 },
      ],
    };
    expect(
      applyAiPlan(world, eid, planDecision, { tick: world.tick, planStepTicks: 5 }),
    ).toBe(true);

    const obs = buildObservation(world, eid)!;
    expect(obs).not.toBeNull();
    expect(obs.hazard).toEqual({
      kind: "heatwave",
      severity: 2,
      startDay: clock.day,
      endDay: clock.day + 2,
    });
    expect(obs.hazardDaysRemaining).toBe(3);
    expect(obs.memories.count).toBe(5);
    expect(obs.memories.top).toHaveLength(5);
    expect(obs.memories.recent).toHaveLength(3);
    expect(obs.memories.recent.map((row) => row.summary)).toEqual([
      "d1 meal (imp 30, +10) memory-4",
      "d1 meal (imp 90, +10) memory-3",
      "d1 meal (imp 20, +10) memory-2",
    ]);
    expect(obs.memories.important).toHaveLength(3);
    expect(obs.memories.important.map((row) => row.importance)).toEqual([90, 80, 30]);
    expect(obs.relationships.visitorBonds).toHaveLength(3);
    expect(obs.relationships.visitorBonds.map((bond) => bond.visitorKey)).toEqual([
      "v-new",
      "v-2nd",
      "v-mid",
    ]);
    expect(obs.relationships.visitorBonds[0]).toMatchObject({
      gifts: 2,
      talkCount: 6,
      lastDay: 1,
    });
    expect(obs.interiors.venues).toHaveLength(9);
    expect(obs.interiors.venues.map((venue) => venue.id)).toEqual(
      [...obs.interiors.venues.map((venue) => venue.id)].sort(),
    );
    expect(obs.interiors.venues.find((venue) => venue.id === "tavern")).toMatchObject({
      type: "tavern",
      open: true,
      capacity: 20,
    });
    expect(obs.interiors.clinicOpen).toBe(true);
    expect(obs.interiors.clinicStaffed).toBe(true);
    expect(obs.security).toMatchObject({
      activeIncident: "dispute",
      incident: {
        kind: "dispute",
        placeId: "plaza",
        severity: 2,
        day: clock.day,
        status: "pending",
      },
    });
    expect(obs.security.guards.count).toBeGreaterThanOrEqual(1);
    expect(obs.security.guards.preventChance).toBeGreaterThanOrEqual(0);
    expect(obs.resident.widowed).toBe(false);
    expect(obs.resident.courtshipPartnerId).toBeNull();
    expect(obs.resident.directive).toMatchObject({
      action: "wait",
      target: null,
      untilTick: world.tick + 10,
      remainingTicks: 10,
    });
    expect(obs.resident.plan).toMatchObject({
      goal: "rest then walk",
      index: 0,
      totalSteps: 2,
      remainingSteps: 1,
      currentStep: {
        action: "wait",
        target: null,
        reason: "rest",
        untilTick: world.tick + 10,
      },
    });
    expect(obs.resident.health).toBeGreaterThan(0);
    expect(obs.resident.illnessKind).toBeNull();

    const serialized = JSON.stringify(obs);
    expect(serialized.length).toBeLessThanOrEqual(MAX_AI_OBSERVATION_CHARS);
    expect(JSON.stringify(buildObservation(world, eid))).toBe(serialized);
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("plan");
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("visitorBonds");
    expect(TOWN_AI_SYSTEM_PROMPT.toLowerCase()).toContain("interiors.venues");
  });
});

describe("town AI multi-step plans", () => {
  it("parses plain and plan responses strictly", () => {
    expect(
      parseAiDecision('{"action":"wait","reason":"rest","goal":"recover"}'),
    ).toEqual({
      ok: true,
      decision: { action: "wait", target: null, reason: "rest", goal: "recover" },
    });
    const planRaw = JSON.stringify({
      action: "go_to",
      target: "clinic",
      reason: "get care",
      goal: "recover",
      plan: [
        { action: "go_to", target: "clinic", reason: "go", until: 4 },
        { action: "wait", target: null, reason: "rest" },
        { action: "eat", target: null, reason: "lunch", until: 2 },
      ],
    });
    const parsed = parseAiDecision(planRaw);
    expect(parsed).toEqual({
      ok: true,
      decision: {
        action: "go_to",
        target: "clinic",
        reason: "go",
        goal: "recover",
        plan: [
          { action: "go_to", target: "clinic", reason: "go", until: 4 },
          { action: "wait", target: null, reason: "rest" },
          { action: "eat", target: null, reason: "lunch", until: 2 },
        ],
      },
    });
    // Plan without a duplicate top-level action is accepted; first step becomes the decision.
    expect(
      parseAiDecision(
        '{"goal":"x","plan":[{"action":"wait","target":null,"reason":"r"}]}',
      ),
    ).toEqual({
      ok: true,
      decision: {
        action: "wait",
        target: null,
        reason: "r",
        goal: "x",
        plan: [{ action: "wait", target: null, reason: "r" }],
      },
    });
    const invalidPlans: Array<[string, RegExp]> = [
      ['{"action":"wait","plan":[]}', /invalid_plan/],
      ['{"action":"wait","plan":"no"}', /invalid_plan/],
      [
        '{"action":"wait","plan":[' +
          Array.from({ length: MAX_AI_PLAN_STEPS + 1 }, () => '{"action":"wait"}').join(",") +
          "]}",
        /plan_too_long/,
      ],
      ['{"action":"wait","plan":[{"action":"fly"}]}', /invalid_plan/],
      ['{"action":"wait","plan":[{"action":"go_to","target":null}]}', /invalid_plan/],
      ['{"action":"wait","plan":[{"action":"wait","until":0}]}', /invalid_plan_until/],
      ['{"action":"wait","plan":[{"action":"wait","until":1.5}]}', /invalid_plan_until/],
      ['{"action":"wait","plan":[{"action":"wait","until":601}]}', /invalid_plan_until/],
      ['{"action":"eat","plan":[{"action":"wait"}]}', /plan_mismatch/],
      ['{"action":"wait","goal":5}', /invalid_goal/],
    ];
    for (const [raw, pattern] of invalidPlans) {
      expect(parseAiDecision(raw), raw).toMatchObject({ ok: false });
      expect((parseAiDecision(raw) as { ok: false; error: string }).error, raw).toMatch(pattern);
    }

    const { world } = makeServer(4, { worldId: "town-ai-plan-parse" });
    expect(
      validatePlanDecision(
        world,
        {
          action: "wait",
          target: null,
          reason: "",
          plan: [
            { action: "wait", target: null, reason: "" },
            { action: "go_to", target: "atlantis", reason: "" },
          ],
        },
        4,
      ),
    ).toEqual({ ok: false, error: "invalid_plan_target" });
    expect(
      validatePlanDecision(
        world,
        {
          action: "wait",
          target: null,
          reason: "",
          plan: [
            { action: "wait", target: null, reason: "" },
            { action: "wait", target: null, reason: "" },
          ],
        },
        1,
      ),
    ).toEqual({ ok: false, error: "plan_too_long" });
  });

  it("applies plans step-by-step in tick time, skips polling while active and returns to single actions", async () => {
    const { server, world, worldEid } = makeServer(6, { worldId: "town-ai-plan-run" });
    const eid = residentEid(world, "r01");
    const calls: Array<any> = [];
    let responseIndex = 0;
    const responses = [
      JSON.stringify({
        action: "go_to",
        target: "clinic",
        reason: "checkup",
        goal: "recover",
        plan: [
          { action: "go_to", target: "clinic", reason: "go clinic", until: 3 },
          { action: "wait", target: null, reason: "rest" },
          { action: "socialize", target: "r02", reason: "chat", until: 2 },
        ],
      }),
      '{"action":"eat","target":null,"reason":"lunch"}',
    ];
    const fetchImpl: FetchLike = async (_url, init) => {
      calls.push(JSON.parse(init.body));
      const content = responses[Math.min(responseIndex, responses.length - 1)]!;
      responseIndex += 1;
      return okResponse(content);
    };
    const service = new TownAIService({
      config: testConfig({
        residents: "r01",
        planStepTicks: 4,
        maxPlanSteps: 3,
        maxOutputTokens: 160,
      }),
      world,
      worldId: "town-ai-plan-run",
      fetchImpl,
      logger: silentLogger(),
      autoSchedule: false,
      directiveTtlTicks: 50,
    });
    service.start();
    try {
      service.poll();
      await service.whenIdle();
      expect(calls).toHaveLength(1);
      expect(calls[0].max_tokens).toBe(160);
      expect(world.getComponent(eid, ResidentDirective)).toEqual({
        action: "go_to",
        target: "clinic",
        reason: "go clinic",
        issuedTick: 0,
        untilTick: 3,
      });
      expect(world.getComponent(eid, ResidentAIPlan)).toMatchObject({
        goal: "recover",
        index: 0,
        issuedTick: 0,
        stepStartedTick: 0,
        stepUntilTick: 3,
        steps: [
          { action: "go_to", target: "clinic", reason: "go clinic", untilTicks: 3 },
          { action: "wait", target: null, reason: "rest", untilTicks: 4 },
          { action: "socialize", target: "r02", reason: "chat", untilTicks: 2 },
        ],
      });
      expect(service.getStats()).toMatchObject({
        requests: 1,
        ok: 1,
        planSteps: 1,
        planCompletions: 0,
      });
      expect(world.getComponent(worldEid, TownAIStats)).toMatchObject({
        planSteps: 1,
        planCompletions: 0,
      });
      const obs = buildObservation(world, eid)!;
      expect(obs.resident.directive).toMatchObject({ action: "go_to", remainingTicks: 3 });
      expect(obs.resident.plan).toMatchObject({
        goal: "recover",
        index: 0,
        totalSteps: 3,
        remainingSteps: 2,
      });

      // While a plan is active no model request is launched.
      service.poll();
      expect(calls).toHaveLength(1);
      expect(service.getStats().skipped).toBeGreaterThanOrEqual(1);

      server.step(); // tick 1
      server.step(); // tick 2
      expect(world.getComponent(eid, ResidentAIPlan)!.index).toBe(0);
      server.step(); // tick 3 -> step 2
      expect(world.tick).toBe(3);
      expect(world.getComponent(eid, ResidentDirective)).toMatchObject({
        action: "wait",
        target: null,
        issuedTick: 3,
        untilTick: 7,
      });
      expect(world.getComponent(eid, ResidentAIPlan)).toMatchObject({
        index: 1,
        stepStartedTick: 3,
        stepUntilTick: 7,
      });
      expect(service.getStats().planSteps).toBe(2);
      for (let i = 0; i < 3; i += 1) server.step(); // ticks 4,5,6
      server.step(); // tick 7 -> step 3
      expect(world.getComponent(eid, ResidentDirective)).toMatchObject({
        action: "socialize",
        target: "r02",
        issuedTick: 7,
        untilTick: 9,
      });
      expect(world.getComponent(eid, ResidentAIPlan)!.index).toBe(2);
      expect(service.getStats().planSteps).toBe(3);
      server.step(); // tick 8
      server.step(); // tick 9 -> completes
      expect(world.getComponent(eid, ResidentAIPlan)).toBeUndefined();
      expect(world.getComponent(eid, ResidentDirective)).toBeUndefined();
      expect(world.getComponent(eid, ResidentState)!.brain).toBe("bt");
      expect(service.getStats()).toMatchObject({
        planSteps: 3,
        planCompletions: 1,
      });
      expect(world.getComponent(worldEid, TownAIStats)).toMatchObject({
        planSteps: 3,
        planCompletions: 1,
      });

      // Next poll asks the model again and accepts a plain single action.
      service.poll();
      await service.whenIdle();
      expect(calls).toHaveLength(2);
      expect(world.getComponent(eid, ResidentAIPlan)).toBeUndefined();
      expect(world.getComponent(eid, ResidentDirective)).toMatchObject({
        action: "eat",
        target: null,
        reason: "lunch",
        issuedTick: world.tick,
        untilTick: world.tick + 50,
      });
      expect(service.getStats()).toMatchObject({
        requests: 2,
        ok: 2,
        planSteps: 3,
        planCompletions: 1,
      });
    } finally {
      await service.dispose();
    }
  });

  it("handles malformed/too-long plans, runtime invalid targets, replacement, pause/unassign clearing and snapshot restore", async () => {
    // 1) malformed/too-long plan response is invalid and falls back
    const worldA = makeWorldWithService("town-ai-plan-invalid");
    const eidA = residentEid(worldA.world, "r01");
    let response = JSON.stringify({
      action: "wait",
      plan: [
        { action: "wait" },
        { action: "wait" },
        { action: "wait" },
      ],
    });
    const serviceA = new TownAIService({
      config: testConfig({ residents: "r01", maxPlanSteps: 2 }),
      world: worldA.world,
      worldId: "town-ai-plan-invalid",
      fetchImpl: async () => okResponse(response),
      logger: silentLogger(),
      autoSchedule: false,
    });
    serviceA.start();
    try {
      serviceA.poll();
      await serviceA.whenIdle();
      expect(serviceA.getStats()).toMatchObject({
        requests: 1,
        ok: 0,
        invalid: 1,
        fallbacks: 1,
        planSteps: 0,
      });
      // unknown target in a later step is rejected at plan acceptance
      response = JSON.stringify({
        action: "wait",
        plan: [
          { action: "wait" },
          { action: "go_to", target: "atlantis" },
        ],
      });
      serviceA.poll();
      await serviceA.whenIdle();
      expect(serviceA.getStats()).toMatchObject({ requests: 2, invalid: 2 });
      expect(worldA.world.getComponent(eidA, ResidentAIPlan)).toBeUndefined();
      expect(worldA.world.getComponent(eidA, ResidentDirective)).toBeUndefined();
    } finally {
      await serviceA.dispose();
    }

    // 2) runtime invalid target is skipped; pause/unassign clear plans; new decision replaces plan
    const worldB = makeWorldWithService("town-ai-plan-runtime");
    const eidB = residentEid(worldB.world, "r01");
    const r02Eid = residentEid(worldB.world, "r02");
    let mode: "invalid-skip" | "replacement" | "pause" | "unassign" = "invalid-skip";
    const serviceB = new TownAIService({
      config: testConfig({ residents: "r01", planStepTicks: 2 }),
      world: worldB.world,
      worldId: "town-ai-plan-runtime",
      fetchImpl: async () => {
        if (mode === "invalid-skip") {
          return okResponse(
            JSON.stringify({
              action: "wait",
              target: null,
              reason: "first",
              plan: [
                { action: "wait", target: null, reason: "wait1", until: 2 },
                { action: "socialize", target: "r02", reason: "gone", until: 2 },
                { action: "wait", target: null, reason: "wait2", until: 2 },
              ],
            }),
          );
        }
        return okResponse(
          JSON.stringify({
            action: "wait",
            target: null,
            reason: "long",
            plan: [
              { action: "wait", target: null, reason: "s1", until: 10 },
              { action: "wait", target: null, reason: "s2", until: 10 },
            ],
          }),
        );
      },
      logger: silentLogger(),
      autoSchedule: false,
    });
    serviceB.start();
    try {
      serviceB.poll();
      await serviceB.whenIdle();
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeDefined();
      worldB.world.destroyEntity(r02Eid);
      worldB.server.step(); // tick 1
      worldB.server.step(); // tick 2: step 2 target invalid -> skips to step 3
      const planB = worldB.world.getComponent(eidB, ResidentAIPlan)!;
      expect(planB.index).toBe(2);
      expect(worldB.world.getComponent(eidB, ResidentDirective)).toMatchObject({
        action: "wait",
        reason: "wait2",
        issuedTick: 2,
        untilTick: 4,
      });
      expect(serviceB.getStats().planSteps).toBe(2);
      worldB.server.step(); // tick 3
      worldB.server.step(); // tick 4: completes
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeUndefined();
      expect(worldB.world.getComponent(eidB, ResidentState)!.brain).toBe("bt");
      expect(serviceB.getStats().planCompletions).toBe(1);

      // Existing active plan is cleanly replaced by applyAiDecision.
      mode = "replacement";
      serviceB.poll();
      await serviceB.whenIdle();
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeDefined();
      expect(
        applyAiDecision(
          worldB.world,
          eidB,
          { action: "eat", target: null, reason: "lunch" },
          { tick: worldB.world.tick, ttlTicks: 5 },
        ),
      ).toBe(true);
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeUndefined();
      expect(worldB.world.getComponent(eidB, ResidentDirective)).toMatchObject({
        action: "eat",
        reason: "lunch",
      });

      // Pause clears active plans + their directives and returns the resident to BT.
      serviceB.poll();
      await serviceB.whenIdle();
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeDefined();
      serviceB.pause();
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeUndefined();
      expect(worldB.world.getComponent(eidB, ResidentDirective)).toBeUndefined();
      expect(worldB.world.getComponent(eidB, ResidentState)!.brain).toBe("bt");
      const requestsWhilePaused = serviceB.getStats().requests;
      serviceB.poll();
      expect(serviceB.getStats().requests).toBe(requestsWhilePaused);
      serviceB.resume();

      // Unassign clears plans and directives and stops polling the resident.
      serviceB.poll();
      await serviceB.whenIdle();
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeDefined();
      const unassign = serviceB.unassignResidents("r01");
      expect(unassign.assigned).toBe(0);
      expect(unassign.removedIds).toEqual(["r01"]);
      expect(worldB.world.getComponent(eidB, ResidentAIPlan)).toBeUndefined();
      expect(worldB.world.getComponent(eidB, ResidentDirective)).toBeUndefined();
      expect(worldB.world.getComponent(eidB, ResidentState)!.brain).toBe("bt");
      expect(serviceB.assignedEntityIds).toHaveLength(0);
    } finally {
      await serviceB.dispose();
    }

    // 3) snapshot drops the transient plan, keeps the directive; restore resumes BT after expiry
    const snapshotWorld = makeWorldWithService("town-ai-plan-snapshot");
    const sEid = residentEid(snapshotWorld.world, "r01");
    expect(
      applyAiPlan(
        snapshotWorld.world,
        sEid,
        {
          action: "wait",
          target: null,
          reason: "rest",
          goal: "snap",
          plan: [
            { action: "wait", target: null, reason: "s1", until: 10 },
            { action: "wait", target: null, reason: "s2", until: 10 },
          ],
        },
        { tick: snapshotWorld.world.tick, planStepTicks: 5 },
      ),
    ).toBe(true);
    expect(snapshotWorld.world.getComponent(sEid, ResidentAIPlan)).toBeDefined();
    const snapshot = serializeWorld(snapshotWorld.world, {
      worldId: "town-ai-plan-snapshot",
      gameId: "town",
    });
    const entityJson = JSON.stringify(snapshot.entities);
    expect(entityJson).not.toContain("ResidentAIPlan");
    expect(entityJson).toContain("ResidentDirective");
    const restored = new WorldServer({
      game: snapshotWorld.game,
      worldId: "town-ai-plan-snapshot",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const restoredEid = residentEid(restored.world, "r01");
    expect(restored.world.getComponent(restoredEid, ResidentAIPlan)).toBeUndefined();
    expect(restored.world.getComponent(restoredEid, ResidentDirective)).toMatchObject({
      action: "wait",
      reason: "s1",
      untilTick: 10,
    });
    for (let i = 0; i < 10; i += 1) restored.step();
    expect(restored.world.getComponent(restoredEid, ResidentDirective)).toBeUndefined();
    expect(restored.world.getComponent(restoredEid, ResidentState)!.brain).toBe("bt");
  });
});

function makeWorldWithService(worldId: string) {
  return makeServer(4, { worldId });
}

describe("town AI budgets, tokens, circuit breaker and lifecycle controls", () => {
  it("accumulates provider usage tokens tolerantly across valid/invalid responses", async () => {
    const { server, world, worldEid } = makeServer(4, { worldId: "town-ai-tokens" });
    void server;
    const queue: FetchResponseLike[] = [
      okResponse('{"action":"wait","target":null,"reason":"a"}', {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      }),
      okResponse('{"action":"wait","target":null,"reason":"b"}', {
        prompt_tokens: 7,
        completion_tokens: 3,
      }),
      okResponse('{"action":"wait","target":null,"reason":"c"}'),
      okResponse("not json at all", {
        prompt_tokens: 4,
        completion_tokens: 1,
        total_tokens: 5,
      }),
    ];
    const service = new TownAIService({
      config: testConfig({ residents: "r01", maxConcurrency: 1 }),
      world,
      worldId: "town-ai-tokens",
      fetchImpl: async () => queue.shift()!,
      logger: silentLogger(),
      autoSchedule: false,
    });
    service.start();
    try {
      for (let i = 0; i < 4; i += 1) {
        service.poll();
        await service.whenIdle();
      }
      const stats = service.getStats();
      expect(stats).toMatchObject({
        enabled: true,
        paused: false,
        model: "test-model",
        assigned: 1,
        requests: 4,
        ok: 3,
        invalid: 1,
        errors: 0,
        promptTokens: 21,
        completionTokens: 9,
        totalTokens: 30,
        circuitState: "closed",
        consecutiveFailures: 0,
      });
      expect(world.getComponent(worldEid, TownAIStats)).toMatchObject({
        requests: 4,
        ok: 3,
        invalid: 1,
        promptTokens: 21,
        completionTokens: 9,
        totalTokens: 30,
      });
      expect(extractUsage({ usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 8 } })).toEqual({
        promptTokens: 2,
        completionTokens: 3,
        totalTokens: 8,
      });
      expect(extractUsage({ usage: { prompt_tokens: 2, completion_tokens: 3 } })).toEqual({
        promptTokens: 2,
        completionTokens: 3,
        totalTokens: 5,
      });
      expect(extractUsage({ usage: "bad" })).toEqual({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      });
    } finally {
      await service.dispose();
    }
  });

  it("enforces per-resident and global daily budgets with UTC day reset on an injected clock", async () => {
    const { world } = makeServer(4, { worldId: "town-ai-budget" });
    let now = Date.UTC(2026, 0, 15, 12, 0, 0);
    let calls = 0;
    const service = new TownAIService({
      config: testConfig({
        residents: "r01, r02",
        maxConcurrency: 1,
        maxRequestsPerDay: 3,
        maxRequestsPerResidentPerDay: 1,
      }),
      world,
      worldId: "town-ai-budget",
      now: () => now,
      fetchImpl: async () => {
        calls += 1;
        return okResponse('{"action":"wait","target":null,"reason":"ok"}');
      },
      logger: silentLogger(),
      autoSchedule: false,
    });
    service.start();
    try {
      const runPoll = async () => {
        service.poll();
        await service.whenIdle();
      };
      await runPoll(); // r01 (per-resident 1/1, global 1/3)
      await runPoll(); // r02 (per-resident 1/1, global 2/3)
      expect(calls).toBe(2);
      await runPoll(); // both per-resident capped -> skipped, no calls
      expect(calls).toBe(2);
      expect(service.getStats().skipped).toBeGreaterThanOrEqual(2);
      let status = service.getStatus();
      expect(status.budgets).toMatchObject({
        day: "2026-01-15",
        globalUsed: 2,
        globalLimit: 3,
        perResidentLimit: 1,
      });

      service.updateConfig({ maxRequestsPerResidentPerDay: 0 }); // unlimited per resident
      await runPoll(); // r01 -> global 3/3
      expect(calls).toBe(3);
      await runPoll(); // global cap -> skipped
      expect(calls).toBe(3);
      status = service.getStatus();
      expect(status.budgets).toMatchObject({ globalUsed: 3, globalLimit: 3 });

      now += 24 * 60 * 60 * 1000; // next UTC day resets counters
      await runPoll();
      expect(calls).toBe(4);
      status = service.getStatus();
      expect(status.budgets).toMatchObject({
        day: "2026-01-16",
        globalUsed: 1,
        globalLimit: 3,
      });
    } finally {
      await service.dispose();
    }
  });

  it("opens on repeated 429/5xx with capped exponential backoff, probes half-open and recovers on success/resume", async () => {
    const { world } = makeServer(4, { worldId: "town-ai-circuit" });
    let now = Date.UTC(2026, 0, 1, 12, 0, 0);
    let mode: "503" | "429" | "ok" = "503";
    let calls = 0;
    const service = new TownAIService({
      config: testConfig({
        residents: "r01",
        maxConcurrency: 1,
        maxConsecutiveFailures: 2,
        circuitCooldownMs: 1000,
        circuitMaxCooldownMs: 4000,
      }),
      world,
      worldId: "town-ai-circuit",
      now: () => now,
      fetchImpl: async () => {
        calls += 1;
        if (mode === "503") return errorResponse(503);
        if (mode === "429") return errorResponse(429);
        return okResponse('{"action":"wait","target":null,"reason":"ok"}');
      },
      logger: silentLogger(),
      autoSchedule: false,
    });
    service.start();
    try {
      const runPoll = async () => {
        service.poll();
        await service.whenIdle();
      };
      await runPoll(); // error 1
      expect(service.getStats()).toMatchObject({ errors: 1, circuitState: "closed" });
      await runPoll(); // error 2 -> open
      expect(calls).toBe(2);
      expect(service.getStats()).toMatchObject({
        requests: 2,
        errors: 2,
        fallbacks: 2,
        circuitState: "open",
        consecutiveFailures: 2,
      });
      const openStatus = service.getStatus();
      expect(openStatus.circuit).toMatchObject({
        state: "open",
        consecutiveFailures: 2,
        openUntilMs: now + 1000,
        openCount: 1,
      });
      // No requests while circuit open.
      await runPoll();
      expect(calls).toBe(2);
      expect(service.getStats().skipped).toBeGreaterThanOrEqual(1);
      now += 999;
      await runPoll();
      expect(calls).toBe(2);

      // Half-open probe fails with 429 -> doubles cooldown (capped at max 4000).
      now += 1;
      expect(service.getStats().circuitState).toBe("half_open");
      mode = "429";
      await runPoll();
      expect(calls).toBe(3);
      expect(service.getStats()).toMatchObject({
        errors: 3,
        rateLimited: 1,
        circuitState: "open",
      });
      expect(service.getStatus().circuit).toMatchObject({
        state: "open",
        openUntilMs: now + 2000,
        openCount: 2,
      });
      now += 1999;
      await runPoll();
      expect(calls).toBe(3);
      now += 1;
      mode = "ok";
      await runPoll(); // successful probe closes circuit
      expect(calls).toBe(4);
      expect(service.getStats()).toMatchObject({
        ok: 1,
        errors: 3,
        rateLimited: 1,
        circuitState: "closed",
        consecutiveFailures: 0,
      });
      expect(service.getStatus().circuit.openUntilMs).toBeNull();

      // Re-open and verify capped exponential backoff math + manual resume reset.
      mode = "503";
      await runPoll();
      await runPoll(); // openCount 1 -> now + 1000
      expect(service.getStats().circuitState).toBe("open");
      expect(service.getStatus().circuit).toMatchObject({
        openCount: 1,
        openUntilMs: now + 1000,
      });
      now += 1000;
      await runPoll(); // half-open probe fails -> openCount 2 -> now + 2000
      expect(service.getStatus().circuit).toMatchObject({
        openCount: 2,
        openUntilMs: now + 2000,
      });
      now += 2000;
      await runPoll(); // probe fails -> openCount 3 -> capped at now + 4000
      expect(service.getStatus().circuit).toMatchObject({
        openCount: 3,
        openUntilMs: now + 4000,
      });
      now += 4000;
      await runPoll(); // probe fails -> openCount 4 -> still capped at now + 4000
      expect(service.getStatus().circuit).toMatchObject({
        openCount: 4,
        openUntilMs: now + 4000,
      });
      // Manual resume resets the circuit even while not paused.
      service.resume();
      expect(service.getStats().circuitState).toBe("closed");
      expect(service.getStats().consecutiveFailures).toBe(0);
      expect(service.getStatus().circuit.openUntilMs).toBeNull();
      mode = "ok";
      const before = calls;
      await runPoll();
      expect(calls).toBe(before + 1);
      expect(service.getStats().ok).toBeGreaterThanOrEqual(2);
    } finally {
      await service.dispose();
    }
  });

  it("skips sleeping residents when configured, preserves default behavior and supports pause/resume", async () => {
    const { world } = makeServer(4, { worldId: "town-ai-skip" });
    const eid = residentEid(world, "r01");
    const state = world.getComponent(eid, ResidentState)!;
    world.setComponent(eid, ResidentState, {
      ...state,
      activity: "sleeping",
      goal: "sleep",
      indoor: true,
      placeId: world.getComponent(eid, ResidentInfo)!.homeId,
    });
    let calls = 0;
    const service = new TownAIService({
      config: testConfig({ residents: "r01", maxConcurrency: 1 }),
      world,
      worldId: "town-ai-skip",
      fetchImpl: async () => {
        calls += 1;
        return okResponse('{"action":"wait","target":null,"reason":"ok"}');
      },
      logger: silentLogger(),
      autoSchedule: false,
    });
    service.start();
    try {
      service.poll();
      await service.whenIdle();
      expect(calls).toBe(1); // default skipSleeping=false preserves legacy behavior
      service.updateConfig({ skipSleeping: true });
      service.poll();
      await service.whenIdle();
      expect(calls).toBe(1);
      expect(service.getStats().skipped).toBeGreaterThanOrEqual(1);
      world.setComponent(eid, ResidentState, {
        ...world.getComponent(eid, ResidentState)!,
        activity: "leisure",
        goal: "leisure",
      });
      service.poll();
      await service.whenIdle();
      expect(calls).toBe(2);
      service.pause();
      const skippedBefore = service.getStats().skipped;
      service.poll();
      expect(calls).toBe(2);
      expect(service.getStats().skipped).toBeGreaterThan(skippedBefore);
      expect(service.getStats().paused).toBe(true);
      service.resume();
      service.poll();
      await service.whenIdle();
      expect(calls).toBe(3);
    } finally {
      await service.dispose();
    }
  });

  it("invalidates stale in-flight results on config update and respects runtime concurrency changes", async () => {
    const { world } = makeServer(4, { worldId: "town-ai-stale" });
    const eid = residentEid(world, "r01");
    let pending: Array<{
      body: any;
      resolve: (res: FetchResponseLike) => void;
      aborted: boolean;
    }> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const entry: (typeof pending)[number] = {
        body: JSON.parse(init.body),
        resolve: () => {},
        aborted: false,
      };
      init.signal.addEventListener("abort", () => {
        entry.aborted = true;
      });
      const result = new Promise<FetchResponseLike>((resolve) => {
        entry.resolve = resolve;
      });
      pending.push(entry);
      return result;
    };
    const service = new TownAIService({
      config: testConfig({
        model: "old-model",
        residents: "r01, r02",
        maxConcurrency: 1,
      }),
      world,
      worldId: "town-ai-stale",
      fetchImpl,
      logger: silentLogger(),
      autoSchedule: false,
    });
    service.start();
    try {
      service.poll();
      expect(service.inFlightCount).toBe(1);
      expect(pending[0]!.body.model).toBe("old-model");
      service.updateConfig({ model: "new-model" });
      expect(pending[0]!.aborted).toBe(true);
      pending[0]!.resolve(okResponse('{"action":"go_to","target":"plaza","reason":"stale"}'));
      await service.whenIdle();
      expect(world.getComponent(eid, ResidentDirective)).toBeUndefined();
      expect(service.getStats()).toMatchObject({ requests: 1, ok: 0, invalid: 0, errors: 0 });

      // Invalid update is atomic and preserves old config.
      expect(() => service.updateConfig({ maxConcurrency: 0 })).toThrow(/MAX_CONCURRENCY/);
      expect(service.config.model).toBe("new-model");
      expect(service.config.maxConcurrency).toBe(1);

      // Next poll uses the new model; runtime concurrency increase launches 2 at once.
      pending = [];
      service.updateConfig({ maxConcurrency: 2 });
      service.poll();
      expect(pending).toHaveLength(2);
      expect(service.inFlightCount).toBe(2);
      for (const entry of pending) {
        expect(entry.body.model).toBe("new-model");
        entry.resolve(okResponse('{"action":"wait","target":null,"reason":"ok"}'));
      }
      await service.whenIdle();
      expect(service.getStats()).toMatchObject({ requests: 3, ok: 2, errors: 0 });
      expect(world.getComponent(eid, ResidentDirective)).toMatchObject({
        action: "wait",
        reason: "ok",
      });
    } finally {
      await service.dispose();
    }
  });

  it("exposes a secret-free status snapshot for programmatic API consumers", async () => {
    const { world } = makeServer(4, { worldId: "town-ai-status" });
    const service = new TownAIService({
      config: testConfig({
        apiKey: "sk-status-secret",
        residents: "r01",
        maxOutputTokens: 240,
      }),
      world,
      worldId: "town-ai-status",
      logger: silentLogger(),
      autoSchedule: false,
    });
    service.start();
    try {
      service.pause();
      const status = service.getStatus();
      expect(status).toMatchObject({
        running: true,
        paused: true,
        timerScheduled: false,
        assignedEntityIds: ["r01"],
        config: {
          model: "test-model",
          residents: "r01",
          maxOutputTokens: 240,
          apiKeyConfigured: true,
          baseUrlConfigured: true,
        },
        stats: { paused: true, enabled: true, assigned: 1 },
      });
      const text = JSON.stringify(status);
      expect(text).not.toContain("sk-status-secret");
      expect(text).not.toContain("mock.local");
      const stats: TownAIServiceStats = service.getStats();
      expect(stats.circuitState).toBe("closed");
      service.resume();
      expect(service.getStatus().paused).toBe(false);
    } finally {
      await service.dispose();
    }
  });
});
