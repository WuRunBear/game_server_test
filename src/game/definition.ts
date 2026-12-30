/**
 * Code-first game definition contract.
 *
 * The kernel knows nothing about a particular game. A game is a TS module that
 * exports a GameDefinition: component tokens, ordered systems, command handlers
 * and optional lifecycle/state hooks. No JSON schema, no registry DSL.
 */
import type { ComponentType } from "../core/component.js";
import type { EntityId } from "../core/types.js";
import type { World } from "../core/world.js";

/** Live view of a connected participant. */
export interface SessionInfo {
  readonly sessionId: string;
  readonly participantKey: string;
  /** Entity currently bound to this participant, or null. */
  readonly entityId: EntityId | null;
  readonly connectedAtTick: number;
  /**
   * Validated RBAC roles granted at join (e.g. `["player"]`, `["observer"]`,
   * `["admin"]`). Defaults to `["player"]` when no authenticator is configured.
   * Games must treat this as read-only and deny privileged commands when
   * absent or unreadable.
   */
  readonly roles?: readonly string[];
  /**
   * True for a read-only observer session opened with `hello.observer`.
   * Observer sessions have no bound entity, never own or resume world state,
   * and cannot run gameplay commands. Games should still emit their public
   * map/content events to them but must not spawn a player or visitor entity.
   */
  readonly observer?: boolean;
  /**
   * True when the session carries the standard `controller` role (external
   * actor controller, e.g. an external model deciding for a server-driven
   * NPC). Controller sessions have no gameplay commands by default: only
   * names listed in `GameDefinition.controllerCommands` are accepted, and
   * games should skip spawning a player entity for controller-only sessions.
   */
  readonly controller?: boolean;
}

/**
 * Per-tick context handed to systems and command handlers.
 * Implemented by the server runtime; games only consume it.
 */
export interface GameContext {
  readonly world: World;
  readonly tick: number;
  /** Fixed step duration in milliseconds (1000 / tickRate). */
  readonly dtMs: number;
  readonly tickRate: number;
  readonly worldId: string;

  /** Snapshot list of active sessions. */
  listSessions(): SessionInfo[];
  getSession(sessionId: string): SessionInfo | undefined;

  /**
   * Bind an entity to a session and mark it owned by the session's participant
   * key. Throws when the entity is missing or already owned by someone else.
   */
  bindEntity(sessionId: string, entityId: EntityId): void;
  unbindEntity(sessionId: string): void;

  /** Queue a transient event for one participant (delivered with the next state sync). */
  emitTo(sessionId: string, name: string, payload?: unknown): void;
  /** Queue a transient event for every connected participant. */
  emitAll(name: string, payload?: unknown): void;
}

/**
 * Context passed to `GameDefinition.advanceOffline` after a snapshot has been
 * restored and the world tick has been advanced by the elapsed offline time.
 */
export interface OfflineAdvanceContext {
  /** Saved world tick before the offline jump. */
  fromTick: number;
  /** New world tick after the offline jump. `world.tick` already equals this. */
  toTick: number;
  /** Logical ticks advanced offline after capping. */
  elapsedTicks: number;
  /** Wall-clock milliseconds since snapshot `savedAt` (uncapped, >= 0). */
  elapsedMs: number;
  /** Wall-clock milliseconds applied after the offline cap (>= 0). */
  appliedMs: number;
  tickRate: number;
}

export type System = (ctx: GameContext) => void;

export type CommandHandler = (
  ctx: GameContext,
  session: SessionInfo,
  payload: unknown,
) => void;

export interface GameDefinition {
  /** Stable game identifier written into snapshots; mismatches are rejected on load. */
  id: string;

  /** Component tokens used by this game; registered with the world before restore. */
  components?: readonly ComponentType<any>[];

  /** Ordered simulation systems, executed once per tick after queued commands. */
  systems?: readonly System[];

  /** Client command handlers keyed by command name. Unknown names are rejected. */
  commands?: Readonly<Record<string, CommandHandler>>;

  /**
   * Optional allowlist of command names that `controller` sessions may run
   * (read-only `observer` sessions still cannot run any command; `player` and
   * `admin` keep full access). Omitted/empty means controller sessions cannot
   * execute commands. Kernel stays game-agnostic: the game validates payloads
   * and enforces any per-resident leases itself.
   */
  controllerCommands?: readonly string[];

  /** Called once when a brand-new world is created (no snapshot). */
  onCreate?(world: World): void;

  /** Called after a participant successfully joins; spawn or resume their entity here. */
  onJoin?(ctx: GameContext, session: SessionInfo): void;

  /** Called after a participant disconnects (entity is kept unless the game destroys it). */
  onLeave?(ctx: GameContext, session: SessionInfo): void;

  /** Optional game-owned global state saved alongside entities. Must be JSON-serializable. */
  saveState?(world: World): unknown;

  /** Counterpart to saveState, called after entities have been restored. */
  restoreState?(world: World, state: unknown): void;

  /**
   * Optional closed-form offline evolution hook. Called by `WorldHost` after a
   * snapshot is restored when offline progress is enabled and at least one
   * tick elapsed; `world.tick` has already been advanced to `context.toTick`.
   * The game should update persisted state (clocks, resources, crops, player
   * needs, ...) without replaying every tick. Must not emit client events.
   */
  advanceOffline?(world: World, context: OfflineAdvanceContext): void;
}

/** Identity helper that validates structural constraints eagerly. */
export function defineGame<T extends GameDefinition>(definition: T): T {
  if (typeof definition.id !== "string" || definition.id.length === 0) {
    throw new Error("defineGame: id must be a non-empty string");
  }
  const seenNames = new Set<string>();
  for (const component of definition.components ?? []) {
    if (seenNames.has(component.name)) {
      throw new Error(`defineGame("${definition.id}"): duplicate component "${component.name}"`);
    }
    seenNames.add(component.name);
  }
  if (definition.systems) {
    for (const system of definition.systems) {
      if (typeof system !== "function") {
        throw new Error(`defineGame("${definition.id}"): every system must be a function`);
      }
    }
  }
  if (definition.commands) {
    for (const [name, handler] of Object.entries(definition.commands)) {
      if (name.length === 0) {
        throw new Error(`defineGame("${definition.id}"): command name must be non-empty`);
      }
      if (typeof handler !== "function") {
        throw new Error(`defineGame("${definition.id}"): command "${name}" handler must be a function`);
      }
    }
  }
  return definition;
}
