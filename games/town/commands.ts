/**
 * Participant commands for the town game: `move` (visitor direction intent),
 * `say` (short text broadcast), `enter { buildingId }` and `exit` (validated
 * visitor building interiors). Town residents are server-driven NPCs and are
 * not controllable through commands.
 */
import type { CommandHandler, GameContext, SessionInfo } from "../../src/game/definition.js";
import { VisitorIndoor, VisitorIntent } from "./components.js";
import type { TownSim } from "./helpers.js";
import { townEnterInteriorCommand, townExitInteriorCommand } from "./interiors.js";
import { townQuestCommand, townTalkCommand, townTradeCommand } from "./interaction.js";
import { townWorkCommand } from "./work.js";
import { townEcologyViewCommand } from "./ecology.js";
import { townControlCommand } from "./control.js";
import { isTownActorAlive } from "./hydrology.js";
import { townAiCommand } from "./ai.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** `move`: `{ dx, dy }` finite numbers, direction clamped to unit length. Ignored while indoors. */
export const townMoveCommand: CommandHandler = (
  ctx: GameContext,
  session: SessionInfo,
  payload: unknown,
): void => {
  if (!isPlainObject(payload)) return;
  const { dx, dy } = payload;
  if (typeof dx !== "number" || typeof dy !== "number") return;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
  let nx = dx;
  let ny = dy;
  const length = Math.hypot(dx, dy);
  if (length > 1) {
    nx = dx / length;
    ny = dy / length;
  }
  const run = (payload as { run?: unknown }).run === true;
  const eid = session.entityId;
  if (eid === null) return;
  if (!ctx.world.hasEntity(eid)) return;
  if (!isTownActorAlive(ctx.world, eid)) {
    ctx.world.setComponent(eid, VisitorIntent, { dx: 0, dy: 0 });
    return;
  }
  if (ctx.world.hasComponent(eid, VisitorIndoor)) {
    // Visitors cannot walk while inside a building; keep intent neutral.
    ctx.world.setComponent(eid, VisitorIntent, { dx: 0, dy: 0 });
    return;
  }
  ctx.world.setComponent(eid, VisitorIntent, {
    dx: Number.isFinite(nx) ? nx : 0,
    dy: Number.isFinite(ny) ? ny : 0,
    ...(run ? { run: true } : {}),
  });
};

/** `say`: `{ text }` 1..120 characters after trimming/control-char stripping. */
export const townSayCommand: CommandHandler = (
  ctx: GameContext,
  session: SessionInfo,
  payload: unknown,
): void => {
  if (!isPlainObject(payload)) return;
  if (typeof payload.text !== "string") return;
  const cleaned = payload.text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > 120) return;
  ctx.emitAll("chat", {
    from: session.participantKey,
    entityId: session.entityId,
    text: cleaned,
  });
};

export function createTownCommands(sim: TownSim): Record<string, CommandHandler> {
  return {
    move: townMoveCommand,
    say: townSayCommand,
    enter: townEnterInteriorCommand(sim),
    exit: townExitInteriorCommand(sim),
    talk: townTalkCommand(sim),
    trade: townTradeCommand(sim),
    quest: townQuestCommand(sim),
    work: townWorkCommand(sim),
    ecology: townEcologyViewCommand(sim),
    control: townControlCommand,
    ai: townAiCommand,
  };
}
