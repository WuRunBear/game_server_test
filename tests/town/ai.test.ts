import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { createLogger, silentLogger, type Logger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  DEFAULT_TOWN_SEED,
  ResidentDirective,
  ResidentInfo,
  ResidentMotion,
  ResidentState,
  TownAIStats,
  TownAIService,
  applyAiDecision,
  buildChatRequestBody,
  createTownGame,
  describeTownAIConfig,
  extractChatContent,
  parseAiDecision,
  parseTownAIConfig,
  resolveResidentSelection,
  validateDecisionTarget,
  type FetchLike,
  type FetchResponseLike,
  type ResidentInfoComponent,
  type TownAIConfig,
} from "../../games/town/index.js";

interface LogCapture {
  logger: Logger;
  lines: string[];
}

function captureLogger(): LogCapture {
  const lines: string[] = [];
  const logger = createLogger("town-ai-test", {
    level: "debug",
    sink: (_lvl, line) => lines.push(line),
  });
  return { logger, lines };
}

function makeWorld(options: { residentCount?: number; wildlifeCount?: number; domesticCount?: number } = {}) {
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount: options.residentCount ?? 12,
    wildlifeCount: options.wildlifeCount ?? 0,
    domesticCount: options.domesticCount ?? 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-ai-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  return { game, server, world: server.world, worldEid: server.world.findByKind("world")[0]! };
}

function residentEid(world: any, id: string): number {
  for (const eid of world.query(ResidentInfo) as number[]) {
    if (world.getComponent(eid, ResidentInfo).id === id) return eid;
  }
  throw new Error(`resident ${id} not found`);
}

function okResponse(content: string): FetchResponseLike {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
  };
}

function baseConfig(overrides: Partial<TownAIConfig> = {}): TownAIConfig {
  return {
    enabled: true,
    baseUrl: "http://mock.local/v1",
    apiKey: null,
    model: "test-model",
    residents: "all",
    intervalMs: 1000,
    timeoutMs: 1000,
    maxConcurrency: 4,
    temperature: 0.2,
    reasoningEffort: null,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("town AI config", () => {
  it("parses defaults, overrides and normalizes the base URL without leaking secrets in errors", () => {
    const defaults = parseTownAIConfig({});
    expect(defaults).toEqual({
      enabled: false,
      baseUrl: null,
      apiKey: null,
      model: "gpt-4o-mini",
      residents: "none",
      intervalMs: 3000,
      timeoutMs: 5000,
      maxConcurrency: 4,
      temperature: 0.2,
      reasoningEffort: null,
    });

    const cfg = parseTownAIConfig({
      TOWN_AI_BASE_URL: " http://127.0.0.1:11434/v1/ ",
      TOWN_AI_API_KEY: "sk-very-secret",
      TOWN_AI_MODEL: "local-model",
      TOWN_AI_RESIDENTS: "all",
      TOWN_AI_INTERVAL_MS: "250",
      TOWN_AI_TIMEOUT_MS: "900",
      TOWN_AI_MAX_CONCURRENCY: "2",
      TOWN_AI_TEMPERATURE: "0.7",
      TOWN_AI_REASONING_EFFORT: " none ",
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(cfg.apiKey).toBe("sk-very-secret");
    expect(cfg.model).toBe("local-model");
    expect(cfg.residents).toBe("all");
    expect(cfg.intervalMs).toBe(250);
    expect(cfg.timeoutMs).toBe(900);
    expect(cfg.maxConcurrency).toBe(2);
    expect(cfg.temperature).toBe(0.7);
    expect(cfg.reasoningEffort).toBe("none");

    // Full chat-completions URL is normalized to its base.
    expect(
      parseTownAIConfig({ TOWN_AI_BASE_URL: "https://example.test/v1/chat/completions/" }).baseUrl,
    ).toBe("https://example.test/v1");
    // Empty base URL disables AI.
    expect(parseTownAIConfig({ TOWN_AI_BASE_URL: "  ", TOWN_AI_RESIDENTS: "all" }).enabled).toBe(false);

    expect(() => parseTownAIConfig({ TOWN_AI_BASE_URL: "ftp://user:pass@example.test" })).toThrow(
      /Invalid TOWN_AI_BASE_URL/,
    );
    try {
      parseTownAIConfig({ TOWN_AI_BASE_URL: "ftp://user:pass@example.test" });
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain("user");
      expect(message).not.toContain("pass");
    }
    expect(() => parseTownAIConfig({ TOWN_AI_BASE_URL: "not a url" })).toThrow(/TOWN_AI_BASE_URL/);
    expect(() => parseTownAIConfig({ TOWN_AI_INTERVAL_MS: "5" })).toThrow(/TOWN_AI_INTERVAL_MS/);
    expect(() => parseTownAIConfig({ TOWN_AI_INTERVAL_MS: "abc" })).toThrow(/TOWN_AI_INTERVAL_MS/);
    expect(() => parseTownAIConfig({ TOWN_AI_TIMEOUT_MS: "0" })).toThrow(/TOWN_AI_TIMEOUT_MS/);
    expect(() => parseTownAIConfig({ TOWN_AI_MAX_CONCURRENCY: "0" })).toThrow(/TOWN_AI_MAX_CONCURRENCY/);
    expect(() => parseTownAIConfig({ TOWN_AI_TEMPERATURE: "3" })).toThrow(/TOWN_AI_TEMPERATURE/);
    expect(() => parseTownAIConfig({ TOWN_AI_RESIDENTS: "a,,b" })).toThrow(/TOWN_AI_RESIDENTS/);
    expect(() => parseTownAIConfig({ TOWN_AI_MODEL: "x".repeat(121) })).toThrow(/TOWN_AI_MODEL/);
    expect(() => parseTownAIConfig({ TOWN_AI_REASONING_EFFORT: "turbo" })).toThrow(
      /TOWN_AI_REASONING_EFFORT/,
    );
    expect(parseTownAIConfig({ TOWN_AI_REASONING_EFFORT: "  " }).reasoningEffort).toBeNull();
    expect(parseTownAIConfig({ TOWN_AI_REASONING_EFFORT: "HIGH" }).reasoningEffort).toBe("high");

    // describeTownAIConfig never includes the API key or URL.
    const described = JSON.stringify(describeTownAIConfig(cfg));
    expect(described).not.toContain("sk-very-secret");
    expect(described).not.toContain("127.0.0.1");
    expect(described).not.toContain("11434");
    expect(JSON.parse(described)).toMatchObject({
      enabled: true,
      model: "local-model",
      apiKeyConfigured: true,
      baseUrlConfigured: true,
      reasoningEffort: "none",
    });
  });

  it("builds chat request bodies with optional reasoning_effort and includes it only when set", () => {
    const cfg = parseTownAIConfig({});
    const observation = {
      tick: 0,
      day: 1,
      time: "00:00",
      phase: "night",
      weather: "clear",
      weekday: 0,
      resident: {
        id: "r01",
        name: "Test",
        role: "farmer",
        ageGroup: "adult",
        activity: "sleeping",
        goal: "sleep",
        placeId: "home-01",
        indoor: true,
        homeId: "home-01",
        workplaceId: "farm-field",
        needs: { hunger: 80, thirst: 80, energy: 80, social: 70, hygiene: 80 },
      },
      preferences: {
        favoriteSocialPlace: "plaza",
        favoriteLeisurePlace: "pond",
        favoriteMealVenue: "home",
        favoriteWeather: "clear",
        trait: "homebody",
        friends: [],
        emotionalSensitivity: 1,
      },
      emotions: { fear: 10, joy: 50, anger: 10, sadness: 10, disgust: 10, dominant: "joy" },
      temperament: { fearfulness: 0.5, sociability: 0.5, diligence: 0.5, curiosity: 0.5, metabolism: 0.5 },
      position: { x: 0, y: 0 },
      nearbyResidents: [],
      validPlaces: [],
    } as any;
    const without = buildChatRequestBody(cfg, observation) as unknown as Record<string, unknown>;
    expect(without).not.toHaveProperty("reasoning_effort");
    const withEffort = parseTownAIConfig({ TOWN_AI_REASONING_EFFORT: "none" });
    const body = buildChatRequestBody(withEffort, observation) as unknown as Record<string, unknown>;
    expect(body.reasoning_effort).toBe("none");
    // Stable per-resident session header across repeated requests.
    const cfgSession = parseTownAIConfig({
      TOWN_AI_BASE_URL: "http://mock.local/v1",
      TOWN_AI_RESIDENTS: "r01",
      TOWN_AI_MAX_CONCURRENCY: "1",
    });
    const sentHeaders: Array<Record<string, string>> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      sentHeaders.push({ ...init.headers });
      return okResponse('{"action":"wait","target":null,"reason":"rest"}');
    };
    const { world } = makeWorld({ residentCount: 4 });
    const service = new TownAIService({
      config: cfgSession,
      world,
      worldId: "sess",
      fetchImpl,
      autoSchedule: false,
      directiveTtlTicks: 10,
    });
    service.start();
    service.poll();
    service.poll();
    const second = service.poll();
    void second;
    // Two polls in flight for the same resident are skipped by inFlight; poll again after idle.
    return (async () => {
      await service.whenIdle();
      service.poll();
      await service.whenIdle();
      await service.stop();
      expect(sentHeaders.length).toBeGreaterThanOrEqual(2);
      expect(sentHeaders[0]!["user-agent"]).toBe("persistent-world-server/0.1");
      expect(sentHeaders[0]!["x-opencode-session"]).toBe("town-sess-r01");
      expect(sentHeaders[1]!["x-opencode-session"]).toBe("town-sess-r01");
    })();
  });

  it("resolves resident selection by id or name (case-insensitive) and reports unknown entries", () => {
    const { world } = makeWorld({ residentCount: 12 });
    const infos = (world.query(ResidentInfo) as number[]).map(
      (eid) => world.getComponent(eid, ResidentInfo) as ResidentInfoComponent,
    );
    expect(resolveResidentSelection(world, "none")).toEqual({ eids: [], unknown: [] });
    expect(resolveResidentSelection(world, "all").eids).toHaveLength(12);
    const first = infos[0]!;
    const second = infos[1]!;
    const res = resolveResidentSelection(
      world,
      ` ${first.id.toUpperCase()} , ${second.name.toLowerCase()} `,
    );
    expect(res.eids).toHaveLength(2);
    expect(res.unknown).toEqual([]);
    expect(
      (world.getComponent(res.eids[0]!, ResidentInfo) as ResidentInfoComponent).id,
    ).toBe(first.id);
    const withUnknown = resolveResidentSelection(world, `${first.id}, Nobody Here, Nobody Here`);
    expect(withUnknown.eids).toHaveLength(1);
    expect(withUnknown.unknown).toEqual(["Nobody Here"]);
  });
});

describe("town AI decision parsing and application", () => {
  it("parses plain/fenced JSON decisions strictly", () => {
    expect(parseAiDecision('{"action":"go_to","target":"plaza","reason":"Walk"}')).toEqual({
      ok: true,
      decision: { action: "go_to", target: "plaza", reason: "Walk" },
    });
    expect(
      parseAiDecision('```json\n{"action":" EAT ","target":null,"reason":"hungry\\u0000!"}\n```'),
    ).toEqual({
      ok: true,
      decision: { action: "eat", target: null, reason: "hungry !" },
    });
    expect(
      parseAiDecision('Sure! {"action":"wait","target":"","reason":null} hope that helps'),
    ).toEqual({
      ok: true,
      decision: { action: "wait", target: null, reason: "" },
    });
    expect(parseAiDecision('{"action":"wait","target":null,"reason":"' + "x".repeat(300) + '"}'))
      .toMatchObject({ ok: true });
    const longReason = parseAiDecision(
      '{"action":"wait","target":null,"reason":"' + "x".repeat(300) + '"}',
    );
    expect(longReason.ok && longReason.decision.reason.length).toBe(160);

    const invalidCases = [
      "",
      "not json",
      "```json\n{bad}\n```",
      "[]",
      '"hello"',
      '{"target":"plaza"}',
      '{"action":"fly","target":null}',
      '{"action":"go_to","target":null}',
      '{"action":"go_to"}',
      '{"action":"eat","target":123}',
      '{"action":"eat","target":"' + "a".repeat(65) + '"}',
      '{"action":"eat","target":"plaza","reason":5}',
    ];
    for (const raw of invalidCases) {
      expect(parseAiDecision(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });

  it("extracts chat content from string or content-part envelopes", () => {
    expect(extractChatContent({ choices: [{ message: { content: "hi" } }] })).toBe("hi");
    expect(
      extractChatContent({
        choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }],
      }),
    ).toBe("ab");
    expect(extractChatContent({ choices: [{ text: "legacy" }] })).toBe("legacy");
    expect(extractChatContent({ choices: [] })).toBeNull();
    expect(extractChatContent({})).toBeNull();
    expect(extractChatContent(null)).toBeNull();
    expect(extractChatContent({ choices: [{ message: { content: [] } }] })).toBeNull();
  });

  it("validates targets and applies directives with expiry, persisted in snapshots", () => {
    const { game, world } = makeWorld({ residentCount: 6 });
    const eid = residentEid(world, "r01");
    const info = world.getComponent(eid, ResidentInfo)!;
    expect(
      validateDecisionTarget(world, { action: "go_to", target: "plaza", reason: "" }),
    ).toEqual({ ok: true });
    expect(
      validateDecisionTarget(world, { action: "go_to", target: "atlantis", reason: "" }),
    ).toEqual({ ok: false, error: "unknown_target" });
    expect(
      validateDecisionTarget(world, { action: "socialize", target: info.name.toUpperCase(), reason: "" }),
    ).toEqual({ ok: true });
    expect(
      validateDecisionTarget(world, { action: "socialize", target: "nobody", reason: "" }),
    ).toEqual({ ok: false, error: "unknown_target" });
    expect(
      validateDecisionTarget(world, { action: "eat", target: null, reason: "" }),
    ).toEqual({ ok: true });
    expect(
      validateDecisionTarget(world, { action: "go_to", target: null, reason: "" }),
    ).toEqual({ ok: false, error: "target_required" });

    expect(
      applyAiDecision(world, 999999, { action: "wait", target: null, reason: "" }, { tick: 0, ttlTicks: 5 }),
    ).toBe(false);
    expect(
      applyAiDecision(world, eid, { action: "go_to", target: "atlantis", reason: "" }, { tick: 0, ttlTicks: 5 }),
    ).toBe(false);
    expect(() =>
      applyAiDecision(world, eid, { action: "wait", target: null, reason: "" }, { tick: 0, ttlTicks: 0 }),
    ).toThrow();
    expect(
      applyAiDecision(
        world,
        eid,
        { action: "go_to", target: "plaza", reason: "take a walk" },
        { tick: 0, ttlTicks: 5 },
      ),
    ).toBe(true);
    expect(world.getComponent(eid, ResidentDirective)).toEqual({
      action: "go_to",
      target: "plaza",
      reason: "take a walk",
      issuedTick: 0,
      untilTick: 5,
    });
    expect(world.getComponent(eid, ResidentState)!.brain).toBe("ai");

    // Save mid-directive, restore with the same game config.
    const snapshot = serializeWorld(world, { worldId: "town-ai-snap", gameId: "town" });
    const restored = new WorldServer({
      game,
      worldId: "town-ai-snap",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const rworld = restored.world;
    const reid = residentEid(rworld, "r01");
    expect(rworld.getComponent(reid, ResidentDirective)).toEqual({
      action: "go_to",
      target: "plaza",
      reason: "take a walk",
      issuedTick: 0,
      untilTick: 5,
    });
    expect(rworld.getComponent(reid, ResidentState)!.brain).toBe("ai");
    // No transient motion component is persisted.
    expect(rworld.getComponent(reid, ResidentMotion)).toBeUndefined();
    for (let i = 0; i < 4; i += 1) restored.step();
    expect(rworld.tick).toBe(4);
    expect(rworld.getComponent(reid, ResidentDirective)).toBeDefined();
    expect(rworld.getComponent(reid, ResidentState)!.brain).toBe("ai");
    restored.step(); // tick 5 -> directive expires
    expect(rworld.getComponent(reid, ResidentDirective)).toBeUndefined();
    expect(rworld.getComponent(reid, ResidentState)!.brain).toBe("bt");
    expect(rworld.getComponent(reid, ResidentState)!.goal).not.toBe("ai");
  });
});

describe("TownAIService", () => {
  it("sends compact observations, applies valid decisions, tracks stats and resumes BT on expiry", async () => {
    const { world, worldEid } = makeWorld({ residentCount: 12 });
    const config = parseTownAIConfig({
      TOWN_AI_BASE_URL: "http://mock.local/v1/",
      TOWN_AI_API_KEY: "sk-secret-key-123",
      TOWN_AI_MODEL: "town-model",
      TOWN_AI_RESIDENTS: "r01, r03",
      TOWN_AI_INTERVAL_MS: "1000",
      TOWN_AI_TIMEOUT_MS: "1000",
    });
    const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return okResponse('```json\n{"action":"go_to","target":"plaza","reason":"enjoy the plaza"}\n```');
    };
    const { logger, lines } = captureLogger();
    const service = new TownAIService({
      config,
      world,
      worldId: "ai-success",
      fetchImpl,
      logger,
      autoSchedule: false,
      directiveTtlTicks: 10,
    });
    expect(service.assignedEntityIds).toHaveLength(2);
    expect(service.unknownResidents).toEqual([]);
    service.start();
    service.poll();
    await service.whenIdle();

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("http://mock.local/v1/chat/completions");
      expect(call.init.method).toBe("POST");
      expect(call.init.headers.authorization).toBe("Bearer sk-secret-key-123");
      expect(call.init.headers["content-type"]).toBe("application/json");
      expect(call.init.headers["user-agent"]).toBe("persistent-world-server/0.1");
      expect(call.init.headers["x-opencode-session"]).toMatch(/^town-ai-success-r\d+$/);
      const body = JSON.parse(call.init.body) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
        temperature: number;
        max_tokens: number;
        stream: boolean;
      };
      expect(body.model).toBe("town-model");
      expect(body.temperature).toBe(0.2);
      expect(body.max_tokens).toBe(120);
      expect(body.stream).toBe(false);
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0]!.role).toBe("system");
      expect(body.messages[0]!.content).toContain("strict JSON");
      expect(body.messages[0]!.content).toContain("go_to");
      const observation = JSON.parse(body.messages[1]!.content) as any;
      expect(["r01", "r03"]).toContain(observation.resident.id);
      expect(observation.validPlaces).toContain("plaza");
      expect(observation.validPlaces).toContain("bakery");
      expect(observation.resident.needs).toHaveProperty("hunger");
      expect(observation.resident.needs).toHaveProperty("hygiene");
      expect(Array.isArray(observation.nearbyResidents)).toBe(true);
      expect(observation.clock ?? observation.time).toBeTruthy();
      expect(typeof observation.preferences.favoriteSocialPlace).toBe("string");
      expect(typeof observation.preferences.favoriteLeisurePlace).toBe("string");
      expect(typeof observation.preferences.favoriteMealVenue).toBe("string");
      expect(typeof observation.preferences.favoriteWeather).toBe("string");
      expect(typeof observation.preferences.trait).toBe("string");
      expect(Array.isArray(observation.preferences.friends)).toBe(true);
      for (const key of ["fear", "joy", "anger", "sadness", "disgust"]) {
        expect(typeof observation.emotions[key]).toBe("number");
        expect(observation.emotions[key]).toBeGreaterThanOrEqual(0);
        expect(observation.emotions[key]).toBeLessThanOrEqual(100);
      }
      expect(typeof observation.emotions.dominant).toBe("string");
      for (const locus of ["fearfulness", "sociability", "diligence", "curiosity", "metabolism"]) {
        expect(typeof observation.temperament[locus]).toBe("number");
        expect(observation.temperament[locus]).toBeGreaterThanOrEqual(0);
        expect(observation.temperament[locus]).toBeLessThanOrEqual(1);
      }
      expect(call.init.headers["x-opencode-session"]).toBe(
        `town-ai-success-${observation.resident.id}`,
      );
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body.messages[0]!.content.toLowerCase()).toContain("preferences");
      expect(body.messages[0]!.content.toLowerCase()).toContain("emotions");
    }
    const observedIds = calls
      .map((c) => JSON.parse(JSON.parse(c.init.body).messages[1].content).resident.id)
      .sort();
    expect(observedIds).toEqual(["r01", "r03"]);

    const stats = service.getStats();
    expect(stats).toMatchObject({
      enabled: true,
      assigned: 2,
      requests: 2,
      ok: 2,
      invalid: 0,
      errors: 0,
      fallbacks: 0,
    });
    expect(stats.avgLatencyMs).toBeGreaterThanOrEqual(0);
    const component = world.getComponent(worldEid, TownAIStats)!;
    expect(component).toMatchObject({
      enabled: true,
      assigned: 2,
      requests: 2,
      ok: 2,
      invalid: 0,
      errors: 0,
      fallbacks: 0,
    });

    for (const id of ["r01", "r03"]) {
      const eid = residentEid(world, id);
      expect(world.getComponent(eid, ResidentDirective)).toEqual({
        action: "go_to",
        target: "plaza",
        reason: "enjoy the plaza",
        issuedTick: 0,
        untilTick: 10,
      });
      expect(world.getComponent(eid, ResidentState)!.brain).toBe("ai");
    }

    expect(JSON.stringify(stats)).not.toContain("sk-secret-key-123");
    expect(JSON.stringify(component)).not.toContain("sk-secret-key-123");
    expect(lines.join("\n")).not.toContain("sk-secret-key-123");
    expect(lines.join("\n")).toContain("town AI service started");

    await service.stop();
    await service.stop(); // idempotent
    expect(service.getStats().enabled).toBe(false);
    expect(world.getComponent(worldEid, TownAIStats)!.enabled).toBe(false);
    await service.dispose();
    expect(() => service.start()).toThrow(/dispose/);
  });

  it("drives live residents via WorldServer and falls back to the behavior tree after invalid/error/timeout responses", async () => {
    const game = createTownGame({
      seed: DEFAULT_TOWN_SEED,
      residentCount: 4,
      wildlifeCount: 0,
      domesticCount: 0,
    });
    const server = new WorldServer({
      game,
      worldId: "ai-fallback",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: silentLogger(),
    });
    const world = server.world;
    const worldEid = world.findByKind("world")[0]!;
    const eid = residentEid(world, "r01");
    const config = parseTownAIConfig({
      TOWN_AI_BASE_URL: "http://mock.local/v1",
      TOWN_AI_API_KEY: "sk-secret-xyz",
      TOWN_AI_RESIDENTS: "r01",
      TOWN_AI_TIMEOUT_MS: "25",
    });
    let mode: "invalid" | "unknown" | "http" | "reject" | "timeout" | "valid" = "invalid";
    const fetchImpl: FetchLike = async (_url, init) => {
      switch (mode) {
        case "invalid":
          return okResponse("I think I will stay home.");
        case "unknown":
          return okResponse('{"action":"go_to","target":"atlantis","reason":"?"}');
        case "http":
          return { ok: false, status: 503, text: async () => "overloaded" };
        case "reject":
          throw new Error(`connection failed with key sk-secret-xyz in ${init.headers.authorization}`);
        case "timeout":
          return new Promise<FetchResponseLike>(() => {
            // Never resolves; the service timeout must win the race.
          });
        case "valid":
          return okResponse('{"action":"go_to","target":"bakery","reason":"fresh bread"}');
      }
    };
    const { logger, lines } = captureLogger();
    const service = new TownAIService({
      config,
      world,
      worldId: "ai-fallback",
      fetchImpl,
      logger,
      autoSchedule: false,
      directiveTtlTicks: 8,
    });

    // Before start, poll is a no-op.
    service.poll();
    expect(service.getStats().requests).toBe(0);
    service.start();

    const runOnce = async () => {
      service.poll();
      await service.whenIdle();
    };
    await runOnce(); // invalid
    expect(service.getStats()).toMatchObject({ requests: 1, ok: 0, invalid: 1, errors: 0, fallbacks: 1 });
    expect(world.getComponent(eid, ResidentDirective)).toBeUndefined();
    expect(world.getComponent(eid, ResidentState)!.brain).toBe("bt");

    mode = "unknown";
    await runOnce(); // unknown target -> invalid
    expect(service.getStats()).toMatchObject({ requests: 2, invalid: 2, errors: 0, fallbacks: 2 });

    mode = "http";
    await runOnce(); // HTTP 503 -> error
    expect(service.getStats()).toMatchObject({ requests: 3, invalid: 2, errors: 1, fallbacks: 3 });

    mode = "reject";
    await runOnce(); // rejected fetch -> error, secret redacted
    expect(service.getStats()).toMatchObject({ requests: 4, errors: 2, fallbacks: 4 });

    mode = "timeout";
    await runOnce(); // never resolves -> timeout error
    expect(service.getStats()).toMatchObject({ requests: 5, errors: 3, fallbacks: 5 });
    expect(world.getComponent(eid, ResidentDirective)).toBeUndefined();

    // BT still runs the resident while AI fails (midnight -> sleeping at home).
    server.step();
    const stateBt = world.getComponent(eid, ResidentState)!;
    expect(stateBt.brain).toBe("bt");
    expect(stateBt.goal).toBe("sleep");

    mode = "valid";
    await runOnce();
    expect(service.getStats()).toMatchObject({ requests: 6, ok: 1, invalid: 2, errors: 3, fallbacks: 5 });
    expect(world.getComponent(eid, ResidentDirective)).toMatchObject({
      action: "go_to",
      target: "bakery",
      reason: "fresh bread",
      untilTick: 9,
    });
    expect(world.getComponent(eid, ResidentState)!.brain).toBe("ai");
    server.step(); // tick 2
    const stateAi = world.getComponent(eid, ResidentState)!;
    expect(stateAi.brain).toBe("ai");
    expect(stateAi.goal).toBe("ai");
    expect(stateAi.placeId).toBe("bakery");

    // Let the directive expire: BT resumes.
    while (world.tick < 10) server.step();
    const afterExpiry = world.getComponent(eid, ResidentState)!;
    expect(world.getComponent(eid, ResidentDirective)).toBeUndefined();
    expect(afterExpiry.brain).toBe("bt");
    expect(afterExpiry.goal).not.toBe("ai");

    // Secret never appears in logs, stats or the world component.
    const logs = lines.join("\n");
    expect(logs).not.toContain("sk-secret-xyz");
    expect(logs).toContain("[redacted]");
    expect(JSON.stringify(service.getStats())).not.toContain("sk-secret-xyz");
    expect(JSON.stringify(world.getComponent(worldEid, TownAIStats))).not.toContain("sk-secret-xyz");

    await service.stop();
  });

  it("bounds concurrency and rotates fairly across assigned residents", async () => {
    const { world } = makeWorld({ residentCount: 6 });
    const pending: Array<{
      resolve: (res: FetchResponseLike) => void;
      reject: (err: Error) => void;
      residentId: string;
    }> = [];
    let active = 0;
    let maxActive = 0;
    const fetchImpl: FetchLike = (_url, init) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const body = JSON.parse(init.body) as { messages: Array<{ content: string }> };
      const observation = JSON.parse(body.messages[1]!.content) as { resident: { id: string } };
      return new Promise<FetchResponseLike>((resolve, reject) => {
        pending.push({
          resolve: (res) => {
            active -= 1;
            resolve(res);
          },
          reject: (err) => {
            active -= 1;
            reject(err);
          },
          residentId: observation.resident.id,
        });
      });
    };
    const service = new TownAIService({
      config: baseConfig({ residents: "all", maxConcurrency: 2 }),
      world,
      worldId: "ai-concurrency",
      fetchImpl,
      logger: silentLogger(),
      autoSchedule: false,
      directiveTtlTicks: 20,
    });
    service.start();
    service.poll();
    expect(pending).toHaveLength(2);
    expect(service.inFlightCount).toBe(2);
    expect(maxActive).toBe(2);

    const seen: string[] = [];
    const resolveNext = async () => {
      const batch = pending.splice(0);
      for (const call of batch) {
        seen.push(call.residentId);
        call.resolve(okResponse('{"action":"wait","target":null,"reason":"idle"}'));
      }
      await service.whenIdle();
      await flushMicrotasks();
    };
    await resolveNext();
    service.poll();
    expect(pending).toHaveLength(2);
    await resolveNext();
    service.poll();
    expect(pending).toHaveLength(2);
    await resolveNext();
    expect(maxActive).toBe(2);
    expect(new Set(seen).size).toBe(6);
    expect(service.getStats()).toMatchObject({ requests: 6, ok: 6, invalid: 0, errors: 0 });
    await service.stop();
  });

  it("aborts in-flight requests on stop, invalidates late results and applies nothing", async () => {
    const { world, worldEid } = makeWorld({ residentCount: 4 });
    const eid = residentEid(world, "r01");
    let resolveLate!: (res: FetchResponseLike) => void;
    let aborted = false;
    const fetchImpl: FetchLike = (_url, init) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<FetchResponseLike>((resolve) => {
        resolveLate = resolve;
      });
    };
    const service = new TownAIService({
      config: baseConfig({ residents: "r01", timeoutMs: 5000 }),
      world,
      worldId: "ai-stop",
      fetchImpl,
      logger: silentLogger(),
      autoSchedule: false,
      directiveTtlTicks: 10,
    });
    service.start();
    service.poll();
    expect(service.inFlightCount).toBe(1);
    const stopPromise = service.stop();
    await stopPromise;
    expect(aborted).toBe(true);
    expect(service.inFlightCount).toBe(0);
    expect(world.getComponent(worldEid, TownAIStats)!.enabled).toBe(false);
    // Late resolution from a fetch that ignores abort must be ignored.
    resolveLate(okResponse('{"action":"go_to","target":"plaza","reason":"late"}'));
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(world.getComponent(eid, ResidentDirective)).toBeUndefined();
    expect(world.getComponent(eid, ResidentState)!.brain).toBe("bt");
    const stats = service.getStats();
    expect(stats).toMatchObject({ enabled: false, requests: 1, ok: 0, invalid: 0, errors: 0, fallbacks: 0 });
  });

  it("starts no requests and warns when no residents match; logs are secret-free", async () => {
    const { world } = makeWorld({ residentCount: 4 });
    let calls = 0;
    const { logger, lines } = captureLogger();
    const logged = new TownAIService({
      config: baseConfig({ residents: "Nobody Real", apiKey: "sk-hidden" }),
      world,
      worldId: "ai-none",
      fetchImpl: async () => {
        calls += 1;
        return okResponse('{"action":"wait","target":null,"reason":""}');
      },
      logger,
      autoSchedule: false,
    });
    expect(logged.unknownResidents).toEqual(["Nobody Real"]);
    expect(logged.assignedEntityIds).toHaveLength(0);
    logged.start();
    logged.poll();
    expect(calls).toBe(0);
    expect(logged.inFlightCount).toBe(0);
    const logs = lines.join("\n");
    expect(logs).toContain("did not match any resident");
    expect(logs).toContain("no residents matched");
    expect(logs).not.toContain("sk-hidden");
    expect(logged.getStats()).toMatchObject({ enabled: true, assigned: 0, requests: 0 });
    await logged.stop();
  });

  it("works against a real local OpenAI-compatible HTTP endpoint with the interval timer", async () => {
    const requests: Array<{ url: string; authorization: string | undefined; body: any }> = [];
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push({
          url: req.url ?? "",
          authorization: req.headers.authorization,
          body,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '```json\n{"action":"wander","target":null,"reason":"stroll"}\n```',
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const { world } = makeWorld({ residentCount: 4 });
    const eid = residentEid(world, "r02");
    const config = parseTownAIConfig({
      TOWN_AI_BASE_URL: baseUrl,
      TOWN_AI_API_KEY: "local-secret-token",
      TOWN_AI_MODEL: "mock-model",
      TOWN_AI_RESIDENTS: "r02",
      TOWN_AI_INTERVAL_MS: "25",
      TOWN_AI_TIMEOUT_MS: "1500",
    });
    const { logger, lines } = captureLogger();
    const service = new TownAIService({
      config,
      world,
      worldId: "ai-http",
      logger,
      directiveTtlTicks: 50,
    });
    service.start();
    try {
      await waitFor(() => world.getComponent(eid, ResidentDirective) !== undefined, 3000);
      expect(requests.length).toBeGreaterThanOrEqual(1);
      expect(requests[0]!.url).toBe("/v1/chat/completions");
      expect(requests[0]!.authorization).toBe("Bearer local-secret-token");
      expect(requests[0]!.body.model).toBe("mock-model");
      expect(requests[0]!.body.messages).toHaveLength(2);
      expect(world.getComponent(eid, ResidentDirective)).toMatchObject({
        action: "wander",
        target: null,
        reason: "stroll",
      });
      expect(world.getComponent(eid, ResidentState)!.brain).toBe("ai");
      expect(service.getStats().ok).toBeGreaterThanOrEqual(1);
    } finally {
      await service.stop();
      await new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
    expect(lines.join("\n")).not.toContain("local-secret-token");
    expect(JSON.stringify(service.getStats())).not.toContain("local-secret-token");
  });
});
