import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/core/logger.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { createControllerTokenAuthenticator, createTokenAuthenticator } from "../../src/server/auth.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  DEFAULT_TOWN_SEED,
  ResidentAIPlan,
  ResidentDirective,
  ResidentInfo,
  ResidentState,
  TOWN_DEFAULT_VIEW_RADIUS,
  VisitorInfo,
  createTownGame,
  summarizeTownControllers,
} from "../../games/town/index.js";
import {
  CONTROL_OFFER_TTL_TICKS,
  CONTROL_PLAN_STEP_TICKS,
} from "../../games/town/control.js";
import { PROTOCOL_VERSION } from "../../src/protocol/messages.js";

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;
  constructor(id: string) { this.id = id; }
  send(raw: string): void { this.sent.push(raw); }
  close(): void { this.closed = true; }
  parsed(): JsonObject[] { return this.sent.map((r) => JSON.parse(r) as JsonObject); }
  events(name: string): JsonObject[] {
    const out: JsonObject[] = [];
    for (const m of this.parsed()) {
      if (!Array.isArray(m.events)) continue;
      for (const e of m.events) if (e?.name === name && e.payload && typeof e.payload === "object") out.push(e.payload);
    }
    return out;
  }
  clear(): void { this.sent.length = 0; }
}

const CONTROLLER_TOKEN = "ctrl-secret-test-token";

function makeRig(residents = 2) {
  const lines: string[] = [];
  const logger = createLogger("control-test", { level: "debug", sink: (_l, line) => lines.push(line) });
  const game = createTownGame({ seed: DEFAULT_TOWN_SEED, residentCount: residents, wildlifeCount: 0, domesticCount: 0 });
  const server = new WorldServer({
    game,
    worldId: "town-control-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger,
    authenticate: createControllerTokenAuthenticator(CONTROLLER_TOKEN),
  });
  return { server, world: server.world, logger, lines };
}

function join(server: WorldServer, conn: FakeConnection, extra: Record<string, unknown> = {}): JsonObject {
  server.attachConnection(conn);
  server.handleRawMessage(conn, JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, ...extra }));
  return conn.parsed().find((m) => m.type === "welcome" || m.type === "reject") ?? {};
}

function sendControl(server: WorldServer, conn: FakeConnection, payload: unknown, requestId?: string): void {
  server.handleRawMessage(conn, JSON.stringify({
    type: "command",
    name: "control",
    payload,
    ...(requestId !== undefined ? { requestId } : {}),
  }));
}

function lastControl(conn: FakeConnection, action?: string): JsonObject {
  const events = conn.events("control");
  const filtered = action === undefined ? events : events.filter((e) => e.action === action);
  const last = filtered.at(-1);
  if (last === undefined) throw new Error(`expected control event ${action ?? "*"}; got ${JSON.stringify(events)}`);
  return last;
}

describe("external per-resident controller channel", () => {
  it("authenticates controller sessions separately, spawns no visitor, and only allows the control command", () => {
    const { server, world, lines } = makeRig(1);
    const ctrl = new FakeConnection("ctrl-conn");
    const welcome = join(server, ctrl, { participantKey: "ctrl-a", token: CONTROLLER_TOKEN });
    expect(welcome).toMatchObject({ type: "welcome", entityId: null });
    expect(world.query(VisitorInfo).length).toBe(0);
    const session = server.listSessions().find((s) => s.participantKey === "ctrl-a")!;
    expect(session.controller).toBe(true);
    expect(session.roles).toEqual(["controller"]);
    expect(session.observer).toBe(false);
    // Gameplay command is forbidden (allowlist contains only "control").
    ctrl.clear();
    server.handleRawMessage(ctrl, JSON.stringify({ type: "command", name: "move", payload: { dx: 1, dy: 0 }, requestId: "mv" }));
    server.step();
    expect(ctrl.parsed().find((m) => m.type === "commandResult" && m.requestId === "mv")).toMatchObject({
      ok: false,
      error: "forbidden",
    });
    expect(world.query(VisitorInfo).length).toBe(0);
    // Normal player and observer sessions cannot use control.
    const player = new FakeConnection("player-conn");
    join(server, player, { participantKey: "visitor-one" });
    player.clear();
    sendControl(server, player, { action: "status" }, "p1");
    server.step();
    // Players may execute the control command name, but the handler denies non-controller sessions.
    expect(player.parsed().find((m) => m.type === "commandResult" && m.requestId === "p1")).toMatchObject({ ok: true });
    expect(lastControl(player)).toMatchObject({ action: "status", ok: false, reason: "not_controller" });
    // Token never appears in audit/log output.
    expect(JSON.stringify(server.auditLog.recent())).not.toContain(CONTROLLER_TOKEN);
    expect(lines.join("\n")).not.toContain(CONTROLLER_TOKEN);
    expect(JSON.stringify(ctrl.parsed())).not.toContain(CONTROLLER_TOKEN);
  });

  it("attaches, polls for an offer with observation, and applies a validated decision through the AI directive path", () => {
    const { server, world } = makeRig(1);
    const ctrl = new FakeConnection("ctrl");
    join(server, ctrl, { participantKey: "ctrl-a", token: CONTROLLER_TOKEN });
    const residentEid = world.query(ResidentInfo)[0]!;
    const residentId = world.getComponent(residentEid, ResidentInfo)!.id;

    sendControl(server, ctrl, { action: "attach", residentId, mode: "continuous" });
    server.step();
    expect(lastControl(ctrl, "attach")).toMatchObject({
      ok: true,
      attached: true,
      residentId,
      mode: "continuous",
      pollIntervalTicks: 60,
      offerTtlTicks: CONTROL_OFFER_TTL_TICKS,
      planStepTicks: CONTROL_PLAN_STEP_TICKS,
    });
    expect(world.getComponent(residentEid, ResidentDirective)).toBeUndefined();
    expect(world.getComponent(residentEid, ResidentState)!.brain).toBe("bt");

    ctrl.clear();
    sendControl(server, ctrl, { action: "poll" });
    server.step();
    const offer = lastControl(ctrl, "offer");
    expect(offer).toMatchObject({
      ok: true,
      residentId,
      mode: "continuous",
      pollIntervalTicks: 60,
      offerTtlTicks: CONTROL_OFFER_TTL_TICKS,
      planStepTicks: CONTROL_PLAN_STEP_TICKS,
    });
    expect(typeof offer.offerId).toBe("string");
    expect(offer.deadlineTick).toBe(offer.createdAtTick + CONTROL_OFFER_TTL_TICKS);
    expect(offer.observation).toMatchObject({ resident: { id: residentId } });
    // Polling again while pending re-emits the same offer id (no duplicate offer).
    ctrl.clear();
    sendControl(server, ctrl, { action: "poll" });
    server.step();
    expect(lastControl(ctrl, "offer").offerId).toBe(offer.offerId);

    ctrl.clear();
    sendControl(server, ctrl, {
      action: "decide",
      offerId: offer.offerId,
      answer: { action: "go_to", target: "plaza", reason: "controller test" },
    });
    server.step();
    const result = lastControl(ctrl, "decision_result");
    expect(result).toMatchObject({
      ok: true,
      offerId: offer.offerId,
      residentId,
      applied: { action: "go_to", target: "plaza", reason: "controller test", planSteps: 0 },
    });
    const directive = world.getComponent(residentEid, ResidentDirective)!;
    expect(directive).toMatchObject({ action: "go_to", target: "plaza", reason: "controller test" });
    expect(world.getComponent(residentEid, ResidentState)!.brain).toBe("ai");
    // Duplicate completion of the same accepted offer is stale.
    ctrl.clear();
    sendControl(server, ctrl, {
      action: "decide",
      offerId: offer.offerId,
      answer: { action: "wait", target: null, reason: "dup" },
    });
    server.step();
    expect(lastControl(ctrl, "decision_result")).toMatchObject({ ok: false, reason: "stale" });
    // The behavior/AI simulation continues to advance without waiting for the controller.
    const tickBefore = world.tick;
    for (let i = 0; i < 5; i += 1) server.step();
    expect(world.tick).toBe(tickBefore + 5);
    expect(world.hasEntity(residentEid)).toBe(true);
  });

  it("accepts multi-step plans with the shared plan bounds and validates targets", () => {
    const { server, world } = makeRig(1);
    const ctrl = new FakeConnection("ctrl");
    join(server, ctrl, { participantKey: "ctrl-a", token: CONTROLLER_TOKEN });
    const eid = world.query(ResidentInfo)[0]!;
    const residentId = world.getComponent(eid, ResidentInfo)!.id;
    sendControl(server, ctrl, { action: "attach", residentId });
    server.step();
    ctrl.clear(); sendControl(server, ctrl, { action: "poll" }); server.step();
    const offer = lastControl(ctrl, "offer");
    // Invalid target keeps the offer pending and rejects invalid_decision.
    ctrl.clear();
    sendControl(server, ctrl, { action: "decide", offerId: offer.offerId, answer: { action: "go_to", target: "no-such-place", reason: "bad" } });
    server.step();
    expect(lastControl(ctrl, "decision_result")).toMatchObject({ ok: false, reason: "invalid_decision" });
    // Same pending offer can still be answered with a valid bounded plan.
    ctrl.clear();
    sendControl(server, ctrl, {
      action: "decide",
      offerId: offer.offerId,
      answer: {
        goal: "visit plaza then eat",
        action: "go_to",
        target: "plaza",
        reason: "step one",
        plan: [
          { action: "go_to", target: "plaza", reason: "step one" },
          { action: "eat", target: null, reason: "step two" },
        ],
      },
    });
    server.step();
    const result = lastControl(ctrl, "decision_result");
    expect(result).toMatchObject({ ok: true, applied: { planSteps: 2 } });
    expect(world.hasComponent(eid, ResidentAIPlan)).toBe(true);
    // Too-long plan rejected.
    ctrl.clear(); sendControl(server, ctrl, { action: "poll" }); server.step();
    // Advance to next offer (continuous: nextOfferTick was set; step ticks).
    const ctrlState = summarizeTownControllers(world)[0]!;
    world.setTick(ctrlState.nextOfferTick);
    ctrl.clear(); sendControl(server, ctrl, { action: "poll" }); server.step();
    const nextOffer = lastControl(ctrl, "offer");
    ctrl.clear();
    sendControl(server, ctrl, {
      action: "decide",
      offerId: nextOffer.offerId,
      answer: {
        action: "wait", target: null, reason: "p",
        plan: Array.from({ length: 5 }, () => ({ action: "wait", target: null, reason: "x" })),
      },
    });
    server.step();
    expect(lastControl(ctrl, "decision_result")).toMatchObject({ ok: false, reason: "invalid_decision", error: "plan_too_long" });
  });

  it("enforces one controller per resident/one resident per controller, releases on release and disconnect", () => {
    const { server, world } = makeRig(2);
    const a = new FakeConnection("a");
    const b = new FakeConnection("b");
    join(server, a, { participantKey: "ctrl-a", token: CONTROLLER_TOKEN });
    join(server, b, { participantKey: "ctrl-b", token: CONTROLLER_TOKEN });
    const ids = world.query(ResidentInfo).map((eid) => world.getComponent(eid, ResidentInfo)!.id).sort();
    const [r1, r2] = ids;
    sendControl(server, a, { action: "attach", residentId: r1 });
    server.step();
    expect(lastControl(a, "attach")).toMatchObject({ ok: true, residentId: r1 });
    // Same controller cannot attach a second resident.
    a.clear(); sendControl(server, a, { action: "attach", residentId: r2 }); server.step();
    expect(lastControl(a, "attach")).toMatchObject({ ok: false, reason: "already_attached" });
    // Another controller cannot steal r1.
    sendControl(server, b, { action: "attach", residentId: r1 }); server.step();
    expect(lastControl(b, "attach")).toMatchObject({ ok: false, reason: "resident_controlled" });
    // b can attach r2.
    b.clear(); sendControl(server, b, { action: "attach", residentId: r2 }); server.step();
    expect(lastControl(b, "attach")).toMatchObject({ ok: true, residentId: r2 });
    expect(summarizeTownControllers(world)).toHaveLength(2);
    // Release from a clears directive/AI state and frees r1 for b.
    b.clear(); sendControl(server, b, { action: "release" }); server.step();
    expect(lastControl(b, "release")).toMatchObject({ ok: true, residentId: r2 });
    b.clear(); sendControl(server, b, { action: "attach", residentId: r1 }); server.step();
    expect(lastControl(b, "attach")).toMatchObject({ ok: false, reason: "resident_controlled" });
    a.clear(); sendControl(server, a, { action: "release" }); server.step();
    expect(lastControl(a, "release")).toMatchObject({ ok: true, residentId: r1 });
    const eid1 = world.query(ResidentInfo).find((eid) => world.getComponent(eid, ResidentInfo)!.id === r1)!;
    expect(world.getComponent(eid1, ResidentState)!.brain).toBe("bt");
    b.clear(); sendControl(server, b, { action: "attach", residentId: r1 }); server.step();
    expect(lastControl(b, "attach")).toMatchObject({ ok: true, residentId: r1 });
    // Disconnect releases b's lease; a third controller can attach r1.
    server.detachConnection(b);
    expect(summarizeTownControllers(world).some((s) => s.sessionId === "s3")).toBe(false);
    const c = new FakeConnection("c");
    join(server, c, { participantKey: "ctrl-c", token: CONTROLLER_TOKEN });
    sendControl(server, c, { action: "attach", residentId: r1 }); server.step();
    expect(lastControl(c, "attach")).toMatchObject({ ok: true, residentId: r1 });
  });

  it("composes controller-token auth with player auth without overriding participant keys", () => {
    const fallback = createTokenAuthenticator("player-secret-token");
    const auth = createControllerTokenAuthenticator("ctrl-token-abc", fallback);
    expect(auth({ connectionId: "c1", token: "ctrl-token-abc" })).toEqual({
      ok: true,
      roles: ["controller"],
    });
    expect(auth({ connectionId: "c2", token: "player-secret-token" })).toEqual({ ok: true });
    expect(auth({ connectionId: "c3", token: "wrong" })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(auth({ connectionId: "c4" })).toEqual({ ok: false, reason: "unauthorized" });
    // Without player auth configured, non-controller joins remain open guests/players.
    const open = createControllerTokenAuthenticator("ctrl-token-abc");
    expect(open({ connectionId: "c5" })).toEqual({ ok: true });
    expect(open({ connectionId: "c6", token: "ctrl-token-abc" })).toEqual({
      ok: true,
      roles: ["controller"],
    });
  });

  it("expires offers after their deadline and supports daily scheduling and status", () => {
    const { server, world } = makeRig(1);
    const ctrl = new FakeConnection("ctrl");
    join(server, ctrl, { participantKey: "ctrl-a", token: CONTROLLER_TOKEN });
    const eid = world.query(ResidentInfo)[0]!;
    const residentId = world.getComponent(eid, ResidentInfo)!.id;
    sendControl(server, ctrl, { action: "attach", residentId, mode: "daily" });
    server.step();
    ctrl.clear(); sendControl(server, ctrl, { action: "poll" }); server.step();
    const offer = lastControl(ctrl, "offer");
    // Late decision past deadline is rejected expired and clears pending.
    world.setTick(offer.deadlineTick + 1);
    ctrl.clear();
    sendControl(server, ctrl, { action: "decide", offerId: offer.offerId, answer: { action: "wait", target: null, reason: "late" } });
    server.step();
    expect(lastControl(ctrl, "decision_result")).toMatchObject({ ok: false, reason: "expired", offerId: offer.offerId });
    // Poll immediately after expiry: daily mode is not due until next 07:00 (may be idle or a new offer at 07:00).
    ctrl.clear(); sendControl(server, ctrl, { action: "poll" }); server.step();
    const pollEvent = ctrl.events("control").at(-1)!;
    expect(["idle", "offer"]).toContain(pollEvent.action);
    // Status reports counters and no secrets.
    ctrl.clear(); sendControl(server, ctrl, { action: "status" }); server.step();
    const status = lastControl(ctrl, "status");
    expect(status).toMatchObject({ ok: true, attached: true, residentId, mode: "daily" });
    expect(status.timeouts).toBe(1);
    expect(JSON.stringify(status)).not.toContain(CONTROLLER_TOKEN);
    // A fresh controller (release then reattach) can get a daily offer and decision nextOfferTick is next 07:00.
    ctrl.clear(); sendControl(server, ctrl, { action: "release" }); server.step();
    ctrl.clear(); sendControl(server, ctrl, { action: "attach", residentId, mode: "daily" }); server.step();
    ctrl.clear(); sendControl(server, ctrl, { action: "poll" }); server.step();
    const offer2 = lastControl(ctrl, "offer");
    ctrl.clear();
    sendControl(server, ctrl, { action: "decide", offerId: offer2.offerId, answer: { action: "wait", target: null, reason: "daily ok" } });
    server.step();
    const res = lastControl(ctrl, "decision_result");
    expect(res.ok).toBe(true);
    expect(res.nextOfferTick).toBeGreaterThan(world.tick);
    expect(lastControl(ctrl, "decision_result").nextOfferTick - world.tick).toBeGreaterThan(60);
  });
});
