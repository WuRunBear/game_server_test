/**
 * External per-resident controller channel for the town.
 *
 * An authenticated session carrying the kernel `controller` role can attach
 * to one living resident at a time and receive time-bounded decision offers.
 * The world never waits for a controller: behavior trees keep simulating the
 * resident until a valid decision is applied; offers expire after a deadline;
 * stale, duplicate, out-of-lease, invalid or late decisions are rejected.
 * Accepted decisions go through the same `applyAiDecision`/`applyAiPlan`
 * helpers (ResidentDirective/ResidentAIPlan, persistence, AI plan system) as
 * the in-server model service.
 *
 * Runtime leases/offers live in a WeakMap per world and are never persisted or
 * replicated (a save/reload returns residents to behavior trees; controllers
 * re-attach). One resident can have at most one controller; one connection can
 * control at most one resident. Releasing/disconnecting clears AI state back to
 * the behavior tree. `control` command is allowed for the `controller` role via
 * `GameDefinition.controllerCommands` in `index.ts`.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, CommandHandler, SessionInfo } from "../../src/game/definition.js";
import { ResidentInfo } from "./components.js";
import {
  DEFAULT_TOWN_AI_PLAN_STEP_TICKS,
  MAX_AI_PLAN_STEPS,
  MAX_AI_RESPONSE_CHARS,
  applyAiDecision,
  applyAiPlan,
  buildObservation,
  clearResidentAiState,
  parseAiDecision,
  validateDecisionTarget,
  validatePlanDecision,
} from "./ai.js";
import { clockForTick, tickForMinute } from "./content.js";

export const CONTROL_MODES = ["continuous", "daily"] as const;
export type ControlMode = (typeof CONTROL_MODES)[number];

/** Operational controller cadence/deadline in live ticks (not game-time scaled). */
export const CONTROL_POLL_INTERVAL_TICKS = 60;
export const CONTROL_OFFER_TTL_TICKS = 120;
export const CONTROL_DECISION_TTL_TICKS = 180;
export const CONTROL_PLAN_STEP_TICKS = DEFAULT_TOWN_AI_PLAN_STEP_TICKS;
const MAX_OFFER_ID_CHARS = 32;
const MAX_RESIDENT_REF_CHARS = 64;

interface PendingOffer {
  offerId: string;
  createdAtTick: number;
  deadlineTick: number;
}

interface ControlSessionState {
  readonly sessionId: string;
  readonly residentEid: EntityId;
  readonly residentId: string;
  mode: ControlMode;
  nextOfferTick: number;
  pending: PendingOffer | null;
  offers: number;
  accepted: number;
  rejected: number;
  timeouts: number;
  lastDecisionTick: number;
}

interface ControlWorldState {
  readonly bySession: Map<string, ControlSessionState>;
  readonly byResident: Map<EntityId, string>;
  nextOfferSeq: number;
}

const controlStates = new WeakMap<World, ControlWorldState>();

function stateFor(world: World): ControlWorldState {
  let state = controlStates.get(world);
  if (state === undefined) {
    state = { bySession: new Map(), byResident: new Map(), nextOfferSeq: 0 };
    controlStates.set(world, state);
  }
  return state;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function emitControl(ctx: GameContext, sessionId: string, payload: Record<string, unknown>): void {
  ctx.emitTo(sessionId, "control", payload);
}

function isControllerSession(session: SessionInfo): boolean {
  return session.controller === true || session.roles?.includes("controller") === true;
}

function findResident(
  world: World,
  ref: string,
): { eid: EntityId; id: string; name: string } | null {
  const needle = ref.trim().toLowerCase();
  if (needle.length === 0) return null;
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    if (info.id.toLowerCase() === needle || info.name.toLowerCase() === needle) {
      return { eid, id: info.id, name: info.name };
    }
  }
  return null;
}

function nextOfferTickAfter(mode: ControlMode, tick: number): number {
  if (mode === "continuous") return tick + CONTROL_POLL_INTERVAL_TICKS;
  const clock = clockForTick(tick);
  const minute = 7 * 60;
  if (clock.minuteOfDay < minute) return tickForMinute(clock.day, minute);
  return tickForMinute(clock.day + 1, minute);
}

function releaseState(
  world: World,
  state: ControlWorldState,
  session: ControlSessionState,
  clearAi: boolean,
): void {
  state.bySession.delete(session.sessionId);
  if (state.byResident.get(session.residentEid) === session.sessionId) {
    state.byResident.delete(session.residentEid);
  }
  if (clearAi && world.hasEntity(session.residentEid)) {
    clearResidentAiState(world, session.residentEid);
  }
}

/** Release any controller lease held by a session (call from onLeave/parent). */
export function releaseControllerSession(world: World, sessionId: string): void {
  const state = controlStates.get(world);
  if (state === undefined) return;
  const session = state.bySession.get(sessionId);
  if (session === undefined) return;
  releaseState(world, state, session, true);
}

/** Release all controller leases on a resident (for tests/admin helpers). */
export function releaseResidentController(world: World, residentEid: EntityId): void {
  const state = controlStates.get(world);
  if (state === undefined) return;
  const sessionId = state.byResident.get(residentEid);
  if (sessionId === undefined) return;
  const session = state.bySession.get(sessionId);
  if (session !== undefined) releaseState(world, state, session, true);
}

/** Snapshot of active controller leases for diagnostics/tests (no tokens). */
export function summarizeTownControllers(world: World): Array<{
  sessionId: string;
  residentId: string;
  mode: ControlMode;
  pendingOfferId: string | null;
  nextOfferTick: number;
  offers: number;
  accepted: number;
  rejected: number;
  timeouts: number;
}> {
  const state = controlStates.get(world);
  if (state === undefined) return [];
  return [...state.bySession.values()]
    .map((session) => ({
      sessionId: session.sessionId,
      residentId: session.residentId,
      mode: session.mode,
      pendingOfferId: session.pending?.offerId ?? null,
      nextOfferTick: session.nextOfferTick,
      offers: session.offers,
      accepted: session.accepted,
      rejected: session.rejected,
      timeouts: session.timeouts,
    }))
    .sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
}

function buildOffer(
  ctx: GameContext,
  session: ControlSessionState,
  resident: { eid: EntityId; id: string; name: string },
  state: ControlWorldState,
): Record<string, unknown> | null {
  const tick = ctx.world.tick;
  state.nextOfferSeq += 1;
  const offerId = `offer-${state.nextOfferSeq}`;
  session.pending = {
    offerId,
    createdAtTick: tick,
    deadlineTick: tick + CONTROL_OFFER_TTL_TICKS,
  };
  session.offers += 1;
  const observation = buildObservation(ctx.world, resident.eid);
  if (observation === null) return null;
  return {
    action: "offer",
    ok: true,
    offerId,
    residentId: resident.id,
    residentName: resident.name,
    mode: session.mode,
    tick,
    createdAtTick: tick,
    deadlineTick: session.pending.deadlineTick,
    pollIntervalTicks: CONTROL_POLL_INTERVAL_TICKS,
    offerTtlTicks: CONTROL_OFFER_TTL_TICKS,
    planStepTicks: CONTROL_PLAN_STEP_TICKS,
    observation,
  };
}

/** `control` command: attach | poll | decide | release | status. */
export const townControlCommand: CommandHandler = (
  ctx: GameContext,
  session: SessionInfo,
  payload: unknown,
): void => {
  const { world } = ctx;
  const tick = world.tick;
  if (!isPlainObject(payload) || typeof payload.action !== "string") {
    emitControl(ctx, session.sessionId, {
      action: "control",
      ok: false,
      reason: "invalid_payload",
      tick,
    });
    return;
  }
  const action = payload.action.trim().toLowerCase();
  if (!isControllerSession(session)) {
    emitControl(ctx, session.sessionId, {
      action,
      ok: false,
      reason: "not_controller",
      tick,
    });
    return;
  }
  if (action === "attach") {
    const residentRef =
      typeof payload.residentId === "string"
        ? payload.residentId.trim()
        : typeof payload.resident === "string"
          ? payload.resident.trim()
          : "";
    if (residentRef.length === 0 || residentRef.length > MAX_RESIDENT_REF_CHARS) {
      emitControl(ctx, session.sessionId, {
        action: "attach",
        ok: false,
        reason: "invalid_payload",
        tick,
      });
      return;
    }
    const modeRaw = payload.mode === undefined ? "continuous" : payload.mode;
    if (typeof modeRaw !== "string" || !(CONTROL_MODES as readonly string[]).includes(modeRaw)) {
      emitControl(ctx, session.sessionId, {
        action: "attach",
        ok: false,
        reason: "invalid_mode",
        tick,
      });
      return;
    }
    const mode = modeRaw as ControlMode;
    const state = stateFor(world);
    const existing = state.bySession.get(session.sessionId);
    const resident = findResident(world, residentRef);
    if (resident === null) {
      emitControl(ctx, session.sessionId, {
        action: "attach",
        ok: false,
        reason: "unknown_resident",
        tick,
      });
      return;
    }
    if (existing !== undefined) {
      if (existing.residentEid === resident.eid) {
        emitControl(ctx, session.sessionId, {
          action: "attach",
          ok: true,
          attached: true,
          residentId: existing.residentId,
          residentName: resident.name,
          mode: existing.mode,
          tick,
          pollIntervalTicks: CONTROL_POLL_INTERVAL_TICKS,
          offerTtlTicks: CONTROL_OFFER_TTL_TICKS,
          planStepTicks: CONTROL_PLAN_STEP_TICKS,
        });
      } else {
        emitControl(ctx, session.sessionId, {
          action: "attach",
          ok: false,
          reason: "already_attached",
          residentId: existing.residentId,
          tick,
        });
      }
      return;
    }
    const owner = state.byResident.get(resident.eid);
    if (owner !== undefined && owner !== session.sessionId) {
      emitControl(ctx, session.sessionId, {
        action: "attach",
        ok: false,
        reason: "resident_controlled",
        residentId: resident.id,
        tick,
      });
      return;
    }
    const control: ControlSessionState = {
      sessionId: session.sessionId,
      residentEid: resident.eid,
      residentId: resident.id,
      mode,
      nextOfferTick: tick,
      pending: null,
      offers: 0,
      accepted: 0,
      rejected: 0,
      timeouts: 0,
      lastDecisionTick: 0,
    };
    state.bySession.set(session.sessionId, control);
    state.byResident.set(resident.eid, session.sessionId);
    emitControl(ctx, session.sessionId, {
      action: "attach",
      ok: true,
      attached: true,
      residentId: resident.id,
      residentName: resident.name,
      mode,
      tick,
      pollIntervalTicks: CONTROL_POLL_INTERVAL_TICKS,
      offerTtlTicks: CONTROL_OFFER_TTL_TICKS,
      planStepTicks: CONTROL_PLAN_STEP_TICKS,
    });
    return;
  }

  const state = stateFor(world);
  const control = state.bySession.get(session.sessionId);
  if (control === undefined) {
    emitControl(ctx, session.sessionId, {
      action,
      ok: false,
      reason: "not_attached",
      tick,
    });
    return;
  }
  const resident = findResident(world, control.residentId);
  if (resident === null || resident.eid !== control.residentEid) {
    releaseState(world, state, control, true);
    emitControl(ctx, session.sessionId, {
      action,
      ok: false,
      reason: "resident_gone",
      residentId: control.residentId,
      tick,
    });
    return;
  }

  if (action === "poll") {
    const expiredOfferId =
      control.pending !== null && tick > control.pending.deadlineTick
        ? control.pending.offerId
        : null;
    if (expiredOfferId !== null) {
      control.pending = null;
      control.timeouts += 1;
    }
    if (control.pending !== null) {
      const observation = buildObservation(world, resident.eid);
      if (observation === null) {
        emitControl(ctx, session.sessionId, {
          action: "poll",
          ok: false,
          reason: "resident_gone",
          residentId: control.residentId,
          tick,
        });
        return;
      }
      emitControl(ctx, session.sessionId, {
        action: "offer",
        ok: true,
        offerId: control.pending.offerId,
        residentId: control.residentId,
        residentName: resident.name,
        mode: control.mode,
        tick,
        createdAtTick: control.pending.createdAtTick,
        deadlineTick: control.pending.deadlineTick,
        pollIntervalTicks: CONTROL_POLL_INTERVAL_TICKS,
        offerTtlTicks: CONTROL_OFFER_TTL_TICKS,
        planStepTicks: CONTROL_PLAN_STEP_TICKS,
        observation,
      });
      return;
    }
    if (tick >= control.nextOfferTick) {
      const offer = buildOffer(ctx, control, resident, state);
      if (offer === null) {
        emitControl(ctx, session.sessionId, {
          action: "poll",
          ok: false,
          reason: "resident_gone",
          residentId: control.residentId,
          tick,
        });
        return;
      }
      if (expiredOfferId !== null) offer.expiredOfferId = expiredOfferId;
      emitControl(ctx, session.sessionId, offer);
      return;
    }
    emitControl(ctx, session.sessionId, {
      action: "idle",
      ok: true,
      residentId: control.residentId,
      nextOfferTick: control.nextOfferTick,
      ...(expiredOfferId !== null ? { expiredOfferId } : {}),
      tick,
    });
    return;
  }

  if (action === "decide") {
    const offerId = typeof payload.offerId === "string" ? payload.offerId.trim() : "";
    if (offerId.length === 0 || offerId.length > MAX_OFFER_ID_CHARS) {
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "invalid_payload",
        residentId: control.residentId,
        tick,
      });
      return;
    }
    const answer = payload.answer;
    if (answer === undefined || (typeof answer !== "string" && !isPlainObject(answer))) {
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "invalid_payload",
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    control.rejected += 0;
    if (control.pending === null) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "stale",
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    if (control.pending.offerId !== offerId) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "stale",
        offerId,
        currentOfferId: control.pending.offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    if (tick > control.pending.deadlineTick) {
      control.pending = null;
      control.timeouts += 1;
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "expired",
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    let raw: string;
    try {
      raw = typeof answer === "string" ? answer : JSON.stringify(answer);
    } catch {
      raw = "";
    }
    if (raw.length === 0 || raw.length > MAX_AI_RESPONSE_CHARS) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "invalid_decision",
        error: "too_large",
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    const parsed = parseAiDecision(raw);
    if (!parsed.ok) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "invalid_decision",
        error: parsed.error,
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    const targetCheck = validateDecisionTarget(world, parsed.decision);
    if (!targetCheck.ok) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "invalid_decision",
        error: targetCheck.error,
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    const planCheck = validatePlanDecision(world, parsed.decision, MAX_AI_PLAN_STEPS);
    if (!planCheck.ok) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "invalid_decision",
        error: planCheck.error,
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    const applied =
      parsed.decision.plan !== undefined && parsed.decision.plan.length > 0
        ? applyAiPlan(world, resident.eid, parsed.decision, {
            tick,
            planStepTicks: CONTROL_PLAN_STEP_TICKS,
          })
        : applyAiDecision(world, resident.eid, parsed.decision, {
            tick,
            ttlTicks: CONTROL_DECISION_TTL_TICKS,
          });
    if (!applied) {
      control.rejected += 1;
      emitControl(ctx, session.sessionId, {
        action: "decision_result",
        ok: false,
        reason: "rejected",
        offerId,
        residentId: control.residentId,
        tick,
      });
      return;
    }
    const acceptedOfferId = control.pending.offerId;
    control.pending = null;
    control.accepted += 1;
    control.lastDecisionTick = tick;
    control.nextOfferTick = nextOfferTickAfter(control.mode, tick);
    emitControl(ctx, session.sessionId, {
      action: "decision_result",
      ok: true,
      offerId: acceptedOfferId,
      residentId: control.residentId,
      mode: control.mode,
      tick,
      applied: {
        action: parsed.decision.action,
        target: parsed.decision.target,
        reason: parsed.decision.reason,
        ...(parsed.decision.goal !== undefined ? { goal: parsed.decision.goal } : {}),
        planSteps: parsed.decision.plan?.length ?? 0,
      },
      nextOfferTick: control.nextOfferTick,
    });
    return;
  }

  if (action === "release") {
    const residentId = control.residentId;
    releaseState(world, state, control, true);
    emitControl(ctx, session.sessionId, {
      action: "release",
      ok: true,
      residentId,
      tick,
    });
    return;
  }

  if (action === "status") {
    emitControl(ctx, session.sessionId, {
      action: "status",
      ok: true,
      attached: true,
      residentId: control.residentId,
      residentName: resident.name,
      mode: control.mode,
      pendingOfferId: control.pending?.offerId ?? null,
      pendingDeadlineTick: control.pending?.deadlineTick ?? null,
      nextOfferTick: control.nextOfferTick,
      offers: control.offers,
      accepted: control.accepted,
      rejected: control.rejected,
      timeouts: control.timeouts,
      lastDecisionTick: control.lastDecisionTick,
      tick,
    });
    return;
  }

  emitControl(ctx, session.sessionId, {
    action,
    ok: false,
    reason: "unknown_action",
    tick,
  });
};
