/**
 * Transport-neutral authoritative world server.
 *
 * Owns the fixed-tick step (advance tick, drain queued commands, run systems,
 * reconcile sessions, sync per-session state deltas), session/connection
 * lifecycle, command rate limiting and area-of-interest replication.
 *
 * The server only exchanges raw JSON text frames with ClientConnection
 * implementations; it has no dependency on WebSockets, timers or the network.
 */
import { AuditLog, isAuditLogLike, type AuditInput } from "../core/audit.js";
import type { ComponentType } from "../core/component.js";
import { createLogger, createScopedLogger, type Logger } from "../core/logger.js";
import {
  TickMetrics,
  resolveSlowTickOptions,
  resolveSystemNames,
  type SystemTimingSnapshot,
  type TickTimingSnapshot,
  type TickTimingSummary,
} from "../core/observability.js";
import type { EntityId } from "../core/types.js";
import { World } from "../core/world.js";
import type {
  CommandHandler,
  GameContext,
  GameDefinition,
  SessionInfo,
  System,
} from "../game/definition.js";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  OBSERVER_DEFAULT_CAMERA_SPACE,
  PROTOCOL_VERSION,
  TRANSFER_TICKET_MAX_LENGTH,
  encodeServerMessage,
  parseClientMessage,
  parseClientMessageBinary,
  type ClientMessage,
  type CommandMessage,
  type HelloEncoding,
  type HelloMessage,
  type PongMessage,
  type ServerMessage,
  type StateMessage,
  type WireEntity,
  type WireEvent,
} from "../protocol/messages.js";
import { encodeBinaryServerMessage } from "../protocol/binary.js";
import {
  validateRuntimeConfigPatch,
  type RuntimeConfig,
  type RuntimeConfigPatch,
} from "./runtime-config.js";
import { restoreWorld, validateSnapshot } from "../persistence/snapshot.js";
import type { WorldSnapshot } from "../persistence/types.js";
import type { ClientConnection } from "./connection.js";
import type { Authenticator } from "./auth.js";
import { DEFAULT_AUTH_ROLES, canExecuteCommand, normalizeAuthRoles } from "./rbac.js";
import {
  DEFAULT_MAX_TRANSFER_TICKETS,
  DEFAULT_TRANSFER_TICKET_TTL_TICKS,
  TRANSFER_CLOSE_CODE,
  TRANSFER_CLOSE_REASON,
  TransferError,
  TransferTicketStore,
  buildParticipantTransferPayload,
  hashTransferTicket,
  isValidParticipantKey,
  transferFingerprintFromHash,
  transferTicketFingerprint,
  validateTransferPayload,
  type ParticipantTransferImportResult,
  type ParticipantTransferPayload,
  type ParticipantTransferServerOptions,
  type TransferHandoff,
  type TransferReceipt,
  type TransferTicketLookup,
} from "./transfer.js";

const DEFAULT_TICK_RATE = 20;
const DEFAULT_VIEW_RADIUS = 32;
const DEFAULT_MAX_COMMANDS_PER_TICK = 8;
const DEFAULT_MAX_MESSAGES_PER_TICK = 128;

/** Event notification passed to the optional kernel event tap (`onGameEvent`). */
export interface GameEventNotification {
  readonly name: string;
  readonly payload?: unknown;
  readonly scope: "broadcast" | "session";
  /** Present for scoped (`emitTo`) events; omitted for broadcast events. */
  readonly sessionId?: string;
  /** World tick at the moment the event was emitted. */
  readonly tick: number;
}

export interface WorldServerOptions {
  game: GameDefinition;
  worldId: string;
  /** Fixed simulation rate in Hz. Default 20. Must be finite and > 0. */
  tickRate?: number;
  /** Area-of-interest radius in world units. Default 32; may be Infinity. */
  viewRadius?: number;
  /** Maximum queued commands per participant between steps. Default 8. */
  maxCommandsPerTick?: number;
  /** Maximum inbound frames per attached connection between steps. Default 128. */
  maxMessagesPerTick?: number;
  /** Maximum inbound frame size in UTF-8 bytes. Default 65536. */
  maxMessageBytes?: number;
  /** Spatial hash cell size (world units). */
  cellSize?: number;
  /** Logger; defaults to a scoped console logger. */
  logger?: Logger;
  /** When present, restore this snapshot instead of calling game.onCreate. */
  snapshot?: WorldSnapshot | null;
  /** Optional hello authenticator. When omitted, hello.token is ignored. */
  authenticate?: Authenticator;
  /** Monotonic clock in milliseconds for tick timing (default performance.now). */
  now?: () => number;
  /** Slow-tick warning threshold in ms; defaults to SLOW_TICK_MS or 50. */
  slowTickMs?: number;
  /** Cooldown between slow-tick warnings in ms; defaults to SLOW_TICK_COOLDOWN_MS or 5000. */
  slowTickCooldownMs?: number;
  /** Max slow systems included in a slow-tick warning; defaults to SLOW_TICK_TOP_SYSTEMS or 5. */
  slowTickTopSystems?: number;
  /** Optional shared structured audit log sink. */
  audit?: AuditLog;
  /**
   * Optional generic event tap invoked synchronously whenever a game event is
   * enqueued (`emitAll` once per broadcast, `emitTo` once per existing target
   * session), even when no client is connected. Intended for recorders and
   * diagnostics; hook errors are logged and never interrupt the tick/game.
   * Payloads are passed by reference; consumers must serialize/copy
   * synchronously and avoid retaining mutable game state.
   */
  onGameEvent?: (event: GameEventNotification) => void;
  /** Default destination-world tick TTL for issued transfer tickets (default 1200). */
  transferTicketTtlTicks?: number;
  /** Maximum outstanding transfer tickets retained by this server (default 1024). */
  maxTransferTickets?: number;
}

export interface BandwidthTotals {
  /** Total encoded outbound protocol payload bytes (no WebSocket framing). */
  bytesSent: number;
  /** Total outbound protocol frames. */
  frames: number;
  /** Outbound `state` frames. */
  stateFrames: number;
}

export interface SessionBandwidthStats extends BandwidthTotals {
  sessionId: string;
  participantKey: string;
  encoding: HelloEncoding;
}

export interface BandwidthStats {
  totals: BandwidthTotals;
  /** Bounded by the number of active sessions. */
  sessions: SessionBandwidthStats[];
}

export interface WorldServerMetrics {
  tick: number;
  tickRate: number;
  systemTimings: SystemTimingSnapshot[];
  tickTiming: TickTimingSummary;
  bandwidth: BandwidthTotals;
  runtimeConfig: RuntimeConfig;
}

interface SystemRunner {
  readonly name: string;
  readonly run: System;
}

interface ConnectionState {
  readonly connection: ClientConnection;
  sessionId: string | null;
  messagesThisTick: number;
  flooded: boolean;
  encoding: HelloEncoding;
}

interface QueuedCommand {
  readonly sessionId: string;
  readonly name: string;
  readonly payload: unknown;
  readonly requestId?: string;
}

interface NormalizedComponentEntry {
  readonly name: string;
  readonly value: unknown;
}

interface EntitySnapshot {
  readonly id: EntityId;
  kind: string;
  ownerKey: string | undefined;
  transform: { x: number; y: number; space: string } | undefined;
  /** Bumped whenever transform presence or values change. */
  transformVersion: number;
  /** Bumped whenever replicated components change or ownership changes. */
  componentsGeneration: number;
  entries: ReadonlyArray<readonly [ComponentType<any>, unknown]>;
  version: number;
  alwaysReplicatedCount: number;
  ownerReplicatedCount: number;
}

interface EntitySyncState {
  readonly snapshot: EntitySnapshot;
  /**
   * Detached JSON-normalized replicated component values from the last sync,
   * sorted by component name. Compared structurally each tick instead of
   * rebuilding and re-stringifying a canonical document for every entity.
   */
  components: NormalizedComponentEntry[];
  /** Component name -> entity version at which its normalized value last changed. */
  componentVersions: Map<string, number>;
  componentsRevision: number;
}

interface SentEntityDeltaState {
  entityVersion: number;
  kind: string;
  transformVersion: number;
  hasTransform: boolean;
  componentsGeneration: number;
  /** Component names previously sent to this session -> their sent versions. */
  componentVersions: Map<string, number>;
}

interface ObserverView {
  readonly x: number;
  readonly y: number;
  readonly space: string;
}

class SessionState {
  readonly view: SessionInfo;
  queuedCommands = 0;
  events: WireEvent[] = [];
  needsFull = true;
  bytesSent = 0;
  framesSent = 0;
  stateFramesSent = 0;
  readonly lastSent = new Map<EntityId, number>();
  /** Per-entity sent component/transform tracking for negotiated delta sessions. */
  readonly deltaSent = new Map<EntityId, SentEntityDeltaState>();
  /** Reusable per-sync scratch storage (cleared before use). */
  readonly candidateIds: EntityId[] = [];
  readonly visibleIds = new Set<EntityId>();
  readonly visibleComponentNames = new Set<string>();

  constructor(
    readonly sessionId: string,
    readonly participantKey: string,
    public entityId: EntityId | null,
    readonly connectedAtTick: number,
    readonly connection: ClientConnection,
    readonly roles: readonly string[],
    readonly deltaComponents: boolean,
    readonly observer: boolean = false,
    readonly observerView: ObserverView | null = null,
  ) {
    const state = this;
    this.view = {
      sessionId: this.sessionId,
      participantKey: this.participantKey,
      get entityId() {
        return state.entityId;
      },
      connectedAtTick: this.connectedAtTick,
    };
    // Non-enumerable so existing session-view snapshots/equality stay stable;
    // games read roles/observer through the optional SessionInfo properties.
    Object.defineProperty(this.view, "roles", {
      get() {
        return state.roles;
      },
      enumerable: false,
    });
    Object.defineProperty(this.view, "observer", {
      get() {
        return state.observer;
      },
      enumerable: false,
    });
    Object.defineProperty(this.view, "controller", {
      get() {
        return state.roles.includes("controller");
      },
      enumerable: false,
    });
  }
}

export class WorldServer {
  readonly world: World;
  readonly game: GameDefinition;
  /** Shared structured audit log (bounded in-memory ring + logger scope "audit"). */
  readonly auditLog: AuditLog;

  private readonly logger: Logger;
  private readonly onGameEventHook: ((event: GameEventNotification) => void) | undefined;
  private readonly worldIdValue: string;
  private readonly tickRateValue: number;
  private viewRadius: number;
  private maxCommandsPerTick: number;
  private maxMessagesPerTick: number;
  private readonly maxMessageBytes: number;
  private readonly authenticate: Authenticator | undefined;
  private readonly nowFn: () => number;
  private readonly tickMetrics: TickMetrics;
  private readonly systemRunners: readonly SystemRunner[];
  private readonly systemDurationsMs: number[];
  private slowTickTopSystems: number;
  private totalBytesSent = 0;
  private totalFramesSent = 0;
  private totalStateFramesSent = 0;
  private readonly transferTickets: TransferTicketStore;
  private readonly activeTransferKeys = new Set<string>();

  private readonly connections = new Map<ClientConnection, ConnectionState>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly ctx: GameContext;
  private pendingCommands: QueuedCommand[] = [];
  private entityVersions = new Map<EntityId, EntitySyncState>();
  private nextSessionSeq = 1;
  private nextGuestSeq = 1;

  constructor(options: WorldServerOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("WorldServer: options must be an object");
    }
    const { game, worldId } = options;
    if (
      game === null ||
      typeof game !== "object" ||
      typeof game.id !== "string" ||
      game.id.length === 0
    ) {
      throw new Error("WorldServer: game must be a GameDefinition with a non-empty id");
    }
    if (typeof worldId !== "string" || worldId.length === 0) {
      throw new Error("WorldServer: worldId must be a non-empty string");
    }

    const tickRate = options.tickRate === undefined ? DEFAULT_TICK_RATE : options.tickRate;
    if (typeof tickRate !== "number" || !Number.isFinite(tickRate) || tickRate <= 0) {
      throw new Error(`WorldServer: tickRate must be a finite number > 0, got ${String(tickRate)}`);
    }

    const viewRadius = options.viewRadius === undefined ? DEFAULT_VIEW_RADIUS : options.viewRadius;
    if (typeof viewRadius !== "number" || Number.isNaN(viewRadius) || viewRadius < 0) {
      throw new Error(
        `WorldServer: viewRadius must be a non-negative number or Infinity, got ${String(viewRadius)}`,
      );
    }

    const maxCommandsPerTick =
      options.maxCommandsPerTick === undefined
        ? DEFAULT_MAX_COMMANDS_PER_TICK
        : options.maxCommandsPerTick;
    if (
      typeof maxCommandsPerTick !== "number" ||
      !Number.isInteger(maxCommandsPerTick) ||
      maxCommandsPerTick < 1
    ) {
      throw new Error(
        `WorldServer: maxCommandsPerTick must be an integer >= 1, got ${String(maxCommandsPerTick)}`,
      );
    }

    const maxMessagesPerTick =
      options.maxMessagesPerTick === undefined
        ? DEFAULT_MAX_MESSAGES_PER_TICK
        : options.maxMessagesPerTick;
    if (
      typeof maxMessagesPerTick !== "number" ||
      !Number.isInteger(maxMessagesPerTick) ||
      maxMessagesPerTick < 1
    ) {
      throw new Error(
        `WorldServer: maxMessagesPerTick must be an integer >= 1, got ${String(maxMessagesPerTick)}`,
      );
    }

    const maxMessageBytes =
      options.maxMessageBytes === undefined ? DEFAULT_MAX_MESSAGE_BYTES : options.maxMessageBytes;
    if (
      typeof maxMessageBytes !== "number" ||
      !Number.isInteger(maxMessageBytes) ||
      maxMessageBytes <= 0
    ) {
      throw new Error(
        `WorldServer: maxMessageBytes must be an integer > 0, got ${String(maxMessageBytes)}`,
      );
    }

    this.game = game;
    this.worldIdValue = worldId;
    this.tickRateValue = tickRate;
    this.viewRadius = viewRadius;
    this.maxCommandsPerTick = maxCommandsPerTick;
    this.maxMessagesPerTick = maxMessagesPerTick;
    this.maxMessageBytes = maxMessageBytes;
    this.logger = options.logger ?? createLogger("world-server");
    if (options.onGameEvent !== undefined && typeof options.onGameEvent !== "function") {
      throw new Error("WorldServer: onGameEvent must be a function");
    }
    this.onGameEventHook = options.onGameEvent;
    if (options.authenticate !== undefined && typeof options.authenticate !== "function") {
      throw new Error("WorldServer: authenticate must be a function");
    }
    this.authenticate = options.authenticate;

    const now = options.now ?? (() => performance.now());
    if (typeof now !== "function") {
      throw new Error("WorldServer: now must be a function");
    }
    if (options.audit !== undefined && !isAuditLogLike(options.audit)) {
      throw new Error("WorldServer: audit must be an AuditLog");
    }
    const slowTick = resolveSlowTickOptions({
      ...(options.slowTickMs !== undefined ? { slowTickMs: options.slowTickMs } : {}),
      ...(options.slowTickCooldownMs !== undefined
        ? { slowTickCooldownMs: options.slowTickCooldownMs }
        : {}),
      ...(options.slowTickTopSystems !== undefined
        ? { slowTickTopSystems: options.slowTickTopSystems }
        : {}),
    });
    const transferTicketTtlTicks =
      options.transferTicketTtlTicks ?? DEFAULT_TRANSFER_TICKET_TTL_TICKS;
    if (!Number.isInteger(transferTicketTtlTicks) || transferTicketTtlTicks < 1) {
      throw new Error(
        `WorldServer: transferTicketTtlTicks must be a positive integer, got ${String(transferTicketTtlTicks)}`,
      );
    }
    const maxTransferTickets = options.maxTransferTickets ?? DEFAULT_MAX_TRANSFER_TICKETS;
    if (!Number.isInteger(maxTransferTickets) || maxTransferTickets < 1) {
      throw new Error(
        `WorldServer: maxTransferTickets must be a positive integer, got ${String(maxTransferTickets)}`,
      );
    }
    this.transferTickets = new TransferTicketStore({
      ttlTicks: transferTicketTtlTicks,
      maxTickets: maxTransferTickets,
    });
    this.nowFn = now;
    this.auditLog =
      options.audit ?? new AuditLog({ logger: createScopedLogger("audit", this.logger) });
    const rawSystems = (game.systems ?? []) as readonly unknown[];
    const systemNames = resolveSystemNames(rawSystems);
    this.systemRunners = rawSystems.map((rawSystem, index) => {
      const name = systemNames[index]!;
      if (typeof rawSystem === "function") {
        return { name, run: rawSystem as System };
      }
      if (
        rawSystem !== null &&
        typeof rawSystem === "object" &&
        typeof (rawSystem as { run?: unknown }).run === "function"
      ) {
        const run = (rawSystem as { run: System }).run;
        return { name, run: (ctx) => run.call(rawSystem, ctx) };
      }
      return {
        name,
        run: (() => {
          throw new Error(`system "${name}" is not a function`);
        }) as System,
      };
    });
    this.systemDurationsMs = new Array<number>(this.systemRunners.length).fill(0);
    this.slowTickTopSystems = slowTick.slowTickTopSystems;
    this.tickMetrics = new TickMetrics(systemNames, {
      now,
      slowTickMs: slowTick.slowTickMs,
      slowTickCooldownMs: slowTick.slowTickCooldownMs,
    });

    const world = new World(options.cellSize !== undefined ? { cellSize: options.cellSize } : {});
    for (const type of game.components ?? []) {
      world.registerComponentType(type);
    }
    this.world = world;

    const snapshot = options.snapshot ?? null;
    if (snapshot !== null) {
      const validated = validateSnapshot(snapshot, { worldId, gameId: game.id });
      restoreWorld(world, validated);
      if (validated.gameState !== undefined) {
        if (typeof game.restoreState !== "function") {
          throw new Error(
            `WorldServer: snapshot has gameState but game "${game.id}" does not define restoreState`,
          );
        }
        game.restoreState(world, validated.gameState);
      }
    } else {
      game.onCreate?.(world);
    }

    this.ctx = this.createContext();
  }

  get tick(): number {
    return this.world.tick;
  }

  get tickRate(): number {
    return this.tickRateValue;
  }

  get dtMs(): number {
    return 1000 / this.tickRateValue;
  }

  get worldId(): string {
    return this.worldIdValue;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  /** Bounded per-system and total tick timing snapshot. */
  getTickTiming(): TickTimingSnapshot {
    return this.tickMetrics.snapshot();
  }

  /** Per-system timing rows (same order as game.systems). */
  get systemTimings(): SystemTimingSnapshot[] {
    return this.tickMetrics.snapshot().systems;
  }

  /** Total tick timing summary (last / EMA / max / counters). */
  get tickTiming(): TickTimingSummary {
    return this.tickMetrics.summary();
  }

  /** Status/metrics snapshot for the world server. */
  getMetrics(): WorldServerMetrics {
    const snapshot = this.tickMetrics.snapshot();
    const { systems, ...tickTiming } = snapshot;
    return {
      tick: this.world.tick,
      tickRate: this.tickRateValue,
      systemTimings: systems,
      tickTiming,
      bandwidth: this.bandwidthTotals(),
      runtimeConfig: this.getRuntimeConfig(),
    };
  }

  private bandwidthTotals(): BandwidthTotals {
    return {
      bytesSent: this.totalBytesSent,
      frames: this.totalFramesSent,
      stateFrames: this.totalStateFramesSent,
    };
  }

  /** Current hot-reloadable runtime configuration snapshot. */
  getRuntimeConfig(): RuntimeConfig {
    return {
      slowTickMs: this.tickMetrics.slowThresholdMs,
      slowTickCooldownMs: this.tickMetrics.slowCooldownMs,
      slowTickTopSystems: this.slowTickTopSystems,
      viewRadius: this.viewRadius,
      maxCommandsPerTick: this.maxCommandsPerTick,
      maxMessagesPerTick: this.maxMessagesPerTick,
    };
  }

  /**
   * Validate and apply a partial hot runtime config update atomically. Invalid
   * patches throw RuntimeConfigError and leave the previous config intact.
   * Takes effect on the next tick/frame (no restart, no world reset).
   */
  updateRuntimeConfig(patch: RuntimeConfigPatch): RuntimeConfig {
    const validated = validateRuntimeConfigPatch(patch);
    if (validated.slowTickMs !== undefined || validated.slowTickCooldownMs !== undefined) {
      this.tickMetrics.updateOptions({
        ...(validated.slowTickMs !== undefined ? { slowTickMs: validated.slowTickMs } : {}),
        ...(validated.slowTickCooldownMs !== undefined
          ? { slowTickCooldownMs: validated.slowTickCooldownMs }
          : {}),
      });
    }
    if (validated.slowTickTopSystems !== undefined) {
      this.slowTickTopSystems = validated.slowTickTopSystems;
    }
    if (validated.viewRadius !== undefined) this.viewRadius = validated.viewRadius;
    if (validated.maxCommandsPerTick !== undefined) {
      this.maxCommandsPerTick = validated.maxCommandsPerTick;
    }
    if (validated.maxMessagesPerTick !== undefined) {
      this.maxMessagesPerTick = validated.maxMessagesPerTick;
    }
    const config = this.getRuntimeConfig();
    this.logger.info("runtime config updated", {
      worldId: this.worldIdValue,
      changed: Object.keys(validated),
      config,
    });
    return config;
  }

  /** Outbound bandwidth counters: bounded totals + per-active-session stats. */
  getBandwidthStats(): BandwidthStats {
    const sessions: SessionBandwidthStats[] = [...this.sessions.values()]
      .map((session) => ({
        sessionId: session.sessionId,
        participantKey: session.participantKey,
        encoding: this.connections.get(session.connection)?.encoding ?? "json",
        bytesSent: session.bytesSent,
        frames: session.framesSent,
        stateFrames: session.stateFramesSent,
      }))
      .sort((left, right) =>
        left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0,
      );
    return { totals: this.bandwidthTotals(), sessions };
  }

  listSessions(): SessionInfo[] {
    const sessions = [...this.sessions.values()].map((session) => session.view);
    sessions.sort((left, right) =>
      left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0,
    );
    return sessions;
  }

  // ---------------------------------------------------------------------------
  // Connections and sessions
  // ---------------------------------------------------------------------------

  attachConnection(conn: ClientConnection): void {
    if (this.connections.has(conn)) {
      throw new Error(
        `WorldServer.attachConnection: connection "${conn.id}" is already attached`,
      );
    }
    this.connections.set(conn, {
      connection: conn,
      sessionId: null,
      messagesThisTick: 0,
      flooded: false,
      encoding: "json",
    });
  }

  detachConnection(conn: ClientConnection): void {
    const connectionState = this.connections.get(conn);
    if (connectionState === undefined) return;

    const sessionId = connectionState.sessionId;
    connectionState.sessionId = null;

    if (sessionId !== null) {
      const session = this.sessions.get(sessionId);
      if (session !== undefined) {
        this.leaveSession(session);
      }
    }

    this.connections.delete(conn);
  }

  /** Kick an active session: runs onLeave once, cleans session state, closes connection. Returns false if unknown/inactive. */
  kickSession(sessionId: string, reason?: string): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return false;

    const conn = session.connection;
    const connectionState = this.connections.get(conn);
    if (connectionState !== undefined) {
      connectionState.sessionId = null;
    }
    this.leaveSession(session);
    this.connections.delete(conn);
    this.closeConnection(conn, 4001, reason ?? "kicked");
    return true;
  }

  /** Kick the active session with this participantKey (active keys are unique). */
  kickParticipant(participantKey: string, reason?: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.participantKey === participantKey) {
        return this.kickSession(session.sessionId, reason);
      }
    }
    return false;
  }

  private leaveSession(session: SessionState): void {
    const sessionId = session.sessionId;
    try {
      this.game.onLeave?.(this.ctx, session.view);
    } catch (error) {
      this.logger.error("game onLeave threw", {
        sessionId,
        participantKey: session.participantKey,
        error: describeError(error),
      });
    }
    this.sessions.delete(sessionId);
    this.pendingCommands = this.pendingCommands.filter(
      (command) => command.sessionId !== sessionId,
    );
    session.events = [];
    session.queuedCommands = 0;
    session.lastSent.clear();
    session.deltaSent.clear();
  }

  /**
   * Handle one inbound protocol frame: a JSON string or (after binary
   * negotiation) a Uint8Array binary frame. Other values are rejected as
   * invalid_message. Never throws on malformed input.
   */
  handleRawMessage(conn: ClientConnection, raw: string | Uint8Array): void {
    const connectionState = this.connections.get(conn);
    if (connectionState === undefined) {
      this.logger.warn("ignoring message from unattached connection", {
        connectionId: conn.id,
      });
      return;
    }
    if (connectionState.flooded) {
      return;
    }

    // Count every inbound frame for the current tick before any validation or
    // parsing so invalid/hostile traffic still consumes the connection's budget.
    connectionState.messagesThisTick += 1;
    if (connectionState.messagesThisTick > this.maxMessagesPerTick) {
      this.handleMessageFlood(connectionState);
      return;
    }

    const isText = typeof raw === "string";
    const isBinary = !isText && raw instanceof Uint8Array;
    if (!isText && !isBinary) {
      this.sendMessage(connectionState.connection, {
        type: "error",
        code: "invalid_message",
        message: "Message must be a text or binary frame",
      });
      this.closeConnection(connectionState.connection);
      return;
    }

    const byteLength = isText
      ? Buffer.byteLength(raw as string, "utf8")
      : (raw as Uint8Array).byteLength;
    if (byteLength > this.maxMessageBytes) {
      this.sendMessage(connectionState.connection, {
        type: "error",
        code: "message_too_large",
        message: `Message exceeds maximum size of ${this.maxMessageBytes} bytes`,
      });
      this.closeConnection(connectionState.connection, 1009);
      return;
    }

    let message: ClientMessage;
    if (isText) {
      if (connectionState.encoding === "binary") {
        this.sendMessage(connectionState.connection, {
          type: "error",
          code: "invalid_message",
          message: "Expected binary frame on binary-encoded connection",
        });
        this.closeConnection(connectionState.connection);
        return;
      }
      const parsed = parseClientMessage(raw as string);
      if (!parsed.ok) {
        this.sendMessage(connectionState.connection, {
          type: "error",
          code: "invalid_message",
          message: parsed.error,
        });
        this.closeConnection(connectionState.connection);
        return;
      }
      message = parsed.value;
    } else {
      if (connectionState.encoding !== "binary") {
        this.sendMessage(connectionState.connection, {
          type: "error",
          code: "invalid_message",
          message: "Binary frame received before binary encoding negotiation",
        });
        this.closeConnection(connectionState.connection);
        return;
      }
      const parsed = parseClientMessageBinary(raw as Uint8Array);
      if (!parsed.ok) {
        this.sendMessage(connectionState.connection, {
          type: "error",
          code: "invalid_message",
          message: parsed.error,
        });
        this.closeConnection(connectionState.connection);
        return;
      }
      message = parsed.value;
    }

    // Binary encoding is negotiated by a JSON hello when still unjoined; all
    // frames after that hello (including welcome/reject) use binary encoding.
    if (
      message.type === "hello" &&
      connectionState.sessionId === null &&
      message.encoding !== undefined
    ) {
      connectionState.encoding = message.encoding;
    }

    if (message.type === "ping") {
      const pong: PongMessage = {
        type: "pong",
        tick: this.world.tick,
        ...(message.t !== undefined ? { t: message.t } : {}),
      };
      this.sendMessage(connectionState.connection, pong);
      return;
    }

    const session =
      connectionState.sessionId !== null
        ? this.sessions.get(connectionState.sessionId)
        : undefined;

    if (session === undefined) {
      if (message.type !== "hello") {
        this.sendMessage(connectionState.connection, {
          type: "error",
          code: "not_joined",
          message: `Expected hello before "${message.type}"`,
        });
        this.closeConnection(connectionState.connection);
        return;
      }
      this.handleHello(connectionState, message);
      return;
    }

    if (message.type === "hello") {
      this.sendMessage(connectionState.connection, {
        type: "error",
        code: "already_joined",
        message: "Already joined",
      });
      return;
    }

    this.handleCommand(session, message);
  }

  private handleMessageFlood(connectionState: ConnectionState): void {
    connectionState.flooded = true;
    const conn = connectionState.connection;
    this.logger.warn("closing connection: inbound message flood limit exceeded", {
      connectionId: conn.id,
      limit: this.maxMessagesPerTick,
    });
    this.recordAudit({
      actor: "anonymous",
      action: "connection.flood",
      outcome: "failure",
      target: conn.id,
      details: { connectionId: conn.id, limit: this.maxMessagesPerTick },
    });
    this.sendMessage(conn, {
      type: "error",
      code: "message_flood",
      message: "Too many messages in one tick",
    });
    this.clearConnectionSession(connectionState);
    this.closeConnection(conn, 1008, "message flood");
  }

  private clearConnectionSession(connectionState: ConnectionState): void {
    const sessionId = connectionState.sessionId;
    if (sessionId === null) return;
    connectionState.sessionId = null;
    const session = this.sessions.get(sessionId);
    if (session !== undefined) {
      this.leaveSession(session);
    }
  }

  private handleHello(connectionState: ConnectionState, message: HelloMessage): void {
    const conn = connectionState.connection;
    if (message.protocol !== PROTOCOL_VERSION) {
      this.recordAudit({
        actor:
          typeof message.participantKey === "string" && message.participantKey.length > 0
            ? message.participantKey
            : "anonymous",
        action: "session.reject",
        outcome: "failure",
        target: conn.id,
        details: { connectionId: conn.id, reason: "protocol_mismatch" },
      });
      this.sendMessage(conn, { type: "reject", reason: "protocol_mismatch" });
      this.closeConnection(conn);
      return;
    }

    const onlineKeys = new Set<string>();
    for (const session of this.sessions.values()) {
      onlineKeys.add(session.participantKey);
    }

    const wantsObserver = message.observer === true;
    const observerView: ObserverView | null = wantsObserver
      ? {
          x: message.camera?.x ?? 0,
          y: message.camera?.y ?? 0,
          space: message.camera?.space ?? OBSERVER_DEFAULT_CAMERA_SPACE,
        }
      : null;
    let requestedKey = message.participantKey;
    let sessionRoles: readonly string[] = wantsObserver ? ["observer"] : DEFAULT_AUTH_ROLES;
    if (this.authenticate !== undefined) {
      const authRequest = {
        connectionId: conn.id,
        ...(message.token !== undefined ? { token: message.token } : {}),
        ...(message.participantKey !== undefined ? { participantKey: message.participantKey } : {}),
      };
      let authResult;
      try {
        authResult = this.authenticate(authRequest);
      } catch (error) {
        this.logger.error("authentication threw", {
          connectionId: conn.id,
          error: describeError(error),
        });
        this.recordAudit({
          actor: "anonymous",
          action: "auth.error",
          outcome: "error",
          target: conn.id,
          details: { connectionId: conn.id, reason: "auth_error" },
        });
        this.sendMessage(conn, { type: "reject", reason: "auth_error" });
        this.closeConnection(conn);
        return;
      }
      if (!authResult.ok) {
        const reason =
          typeof authResult.reason === "string" && authResult.reason.length > 0
            ? authResult.reason
            : "unauthorized";
        this.logger.warn("authentication rejected", {
          connectionId: conn.id,
          reason,
        });
        this.recordAudit({
          actor: "anonymous",
          action: "auth.failure",
          outcome: "failure",
          target: conn.id,
          details: { connectionId: conn.id, reason },
        });
        this.sendMessage(conn, { type: "reject", reason });
        this.closeConnection(conn);
        return;
      }
      if (authResult.participantKey !== undefined) {
        const override = authResult.participantKey;
        if (
          typeof override !== "string" ||
          override.length === 0 ||
          override.length > 128 ||
          /[\u0000-\u001f]/.test(override)
        ) {
          this.logger.error("authentication returned invalid participantKey", {
            connectionId: conn.id,
          });
          this.recordAudit({
            actor: "anonymous",
            action: "auth.error",
            outcome: "error",
            target: conn.id,
            details: { connectionId: conn.id, reason: "invalid_participant_key" },
          });
          this.sendMessage(conn, { type: "reject", reason: "auth_error" });
          this.closeConnection(conn);
          return;
        }
        requestedKey = override;
      }
      const normalizedRoles = normalizeAuthRoles(authResult.roles);
      if (normalizedRoles === null) {
        this.logger.error("authentication returned invalid roles", {
          connectionId: conn.id,
        });
        this.recordAudit({
          actor: "anonymous",
          action: "auth.error",
          outcome: "error",
          target: conn.id,
          details: { connectionId: conn.id, reason: "invalid_roles" },
        });
        this.sendMessage(conn, { type: "reject", reason: "auth_error" });
        this.closeConnection(conn);
        return;
      }
      // Observer sessions are read-only regardless of the account's roles.
      sessionRoles = wantsObserver ? ["observer"] : normalizedRoles;
      this.recordAudit({
        actor: requestedKey ?? "anonymous",
        action: "auth.success",
        outcome: "success",
        target: conn.id,
        details: {
          connectionId: conn.id,
          ...(requestedKey !== undefined ? { participantKey: requestedKey } : {}),
          roles: [...sessionRoles],
        },
      });
    }

    let transferLookup: Extract<TransferTicketLookup, { ok: true }> | undefined;
    if (message.transferTicket !== undefined) {
      const lookup = this.transferTickets.lookup(message.transferTicket, this.world.tick);
      if (!lookup.ok) {
        const reason = lookup.reason === "expired" ? "transfer_expired" : "transfer_invalid";
        this.logger.warn("transfer ticket rejected", {
          connectionId: conn.id,
          reason,
          ...(lookup.fingerprint !== undefined ? { transferDigest: lookup.fingerprint } : {}),
        });
        this.recordAudit({
          actor: requestedKey ?? "anonymous",
          action: "session.reject",
          outcome: "failure",
          target: conn.id,
          details: {
            connectionId: conn.id,
            ...(requestedKey !== undefined ? { participantKey: requestedKey } : {}),
            reason,
            transfer: true,
            ...(lookup.fingerprint !== undefined ? { transferDigest: lookup.fingerprint } : {}),
          },
        });
        this.sendMessage(conn, { type: "reject", reason });
        this.closeConnection(conn);
        return;
      }
      const ticketParticipant = lookup.record.participantKey;
      if (requestedKey !== undefined && requestedKey !== ticketParticipant) {
        this.logger.warn("transfer ticket rejected: participant mismatch", {
          connectionId: conn.id,
          transferDigest: lookup.fingerprint,
        });
        this.recordAudit({
          actor: requestedKey,
          action: "session.reject",
          outcome: "failure",
          target: conn.id,
          details: {
            connectionId: conn.id,
            participantKey: requestedKey,
            reason: "transfer_invalid",
            transfer: true,
            transferDigest: lookup.fingerprint,
          },
        });
        this.sendMessage(conn, { type: "reject", reason: "transfer_invalid" });
        this.closeConnection(conn);
        return;
      }
      requestedKey = ticketParticipant;
      transferLookup = lookup;
    }

    let participantKey: string;
    if (wantsObserver) {
      do {
        participantKey = `observer-${this.nextGuestSeq}`;
        this.nextGuestSeq += 1;
      } while (
        onlineKeys.has(participantKey) ||
        this.world.findByOwnerKey(participantKey) !== undefined
      );
    } else if (requestedKey !== undefined) {
      participantKey = requestedKey;
    } else {
      do {
        participantKey = `guest-${this.nextGuestSeq}`;
        this.nextGuestSeq += 1;
      } while (
        onlineKeys.has(participantKey) ||
        this.world.findByOwnerKey(participantKey) !== undefined
      );
    }

    if (!wantsObserver && onlineKeys.has(participantKey)) {
      this.recordAudit({
        actor: participantKey,
        action: "session.reject",
        outcome: "failure",
        target: conn.id,
        details: { connectionId: conn.id, participantKey, reason: "participant_online" },
      });
      this.sendMessage(conn, { type: "reject", reason: "participant_online" });
      this.closeConnection(conn);
      return;
    }

    const sessionId = `s${this.nextSessionSeq}`;
    this.nextSessionSeq += 1;
    const boundEntity = wantsObserver ? undefined : this.world.findByOwnerKey(participantKey);
    const session = new SessionState(
      sessionId,
      participantKey,
      boundEntity ?? null,
      this.world.tick,
      conn,
      sessionRoles,
      message.deltaComponents === true,
      wantsObserver,
      observerView,
    );
    connectionState.sessionId = sessionId;
    this.sessions.set(sessionId, session);

    try {
      this.game.onJoin?.(this.ctx, session.view);
    } catch (error) {
      this.logger.error("game onJoin threw", {
        sessionId,
        participantKey,
        error: describeError(error),
      });
      this.recordAudit({
        actor: participantKey,
        action: "session.reject",
        outcome: "failure",
        target: conn.id,
        details: { connectionId: conn.id, participantKey, reason: "join_failed" },
      });
      this.sessions.delete(sessionId);
      if (connectionState.sessionId === sessionId) {
        connectionState.sessionId = null;
      }
      this.pendingCommands = this.pendingCommands.filter(
        (command) => command.sessionId !== sessionId,
      );
      session.events = [];
      session.queuedCommands = 0;
      session.lastSent.clear();
      session.deltaSent.clear();
      this.sendMessage(conn, { type: "reject", reason: "join_failed" });
      this.closeConnection(conn);
      return;
    }

    if (transferLookup !== undefined) {
      // Consume only after the join hook accepted the session so a failed join
      // can be retried with the same ticket (still subject to TTL/one-time use).
      this.transferTickets.take(transferLookup.hash);
      this.recordAudit({
        actor: participantKey,
        action: "transfer.consume",
        outcome: "success",
        target: this.worldIdValue,
        details: {
          connectionId: conn.id,
          participantKey,
          sessionId,
          entityId: session.entityId,
          transferDigest: transferLookup.fingerprint,
        },
      });
    }

    session.needsFull = true;
    this.sendMessage(conn, {
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId,
      participantKey,
      entityId: session.entityId,
      tick: this.world.tick,
      tickRate: this.tickRateValue,
    });
    this.recordAudit({
      actor: participantKey,
      action: "session.join",
      outcome: "success",
      target: sessionId,
      details: {
        connectionId: conn.id,
        participantKey,
        sessionId,
        entityId: session.entityId,
        roles: [...session.roles],
        ...(session.observer ? { observer: true } : {}),
        ...(transferLookup !== undefined
          ? { transfer: true, transferDigest: transferLookup.fingerprint }
          : {}),
      },
    });
    // At very low tick rates (e.g. a 1:1 real-time world where one tick lasts
    // tens of seconds) waiting for the next step to send the first full state
    // would stall join/map load until then. Flush the new session's full state
    // immediately from the current world snapshot instead.
    if (this.tickRateValue < 5) this.syncSessionNow(session);
  }

  /** Send a session's pending diff/full state without advancing the world tick. */
  private syncSessionNow(session: SessionState): void {
    try {
      const versions = this.computeEntityVersions();
      const globalIds = this.computeGlobalEntityIds(versions);
      this.syncSession(session, versions, globalIds);
    } catch (error) {
      this.logger.error("state sync threw for new session", {
        sessionId: session.sessionId,
        error: describeError(error),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Cross-world participant transfer
  // ---------------------------------------------------------------------------

  /** Number of outstanding (unused) transfer tickets currently retained. */
  get transferTicketCount(): number {
    return this.transferTickets.size;
  }

  private findSessionByParticipantKey(participantKey: string): SessionState | undefined {
    for (const session of this.sessions.values()) {
      if (session.participantKey === participantKey) return session;
    }
    return undefined;
  }

  /**
   * Export one participant's owned entity state as a detached plain-JSON
   * payload. Only persisted components (`persist !== false`) are included.
   * Does not mutate the source world.
   */
  exportParticipantTransfer(
    participantKey: string,
    targetWorldId: string,
  ): ParticipantTransferPayload {
    if (!isValidParticipantKey(participantKey)) {
      throw new TransferError("invalid_payload", "participantKey is invalid");
    }
    if (typeof targetWorldId !== "string" || targetWorldId.length === 0) {
      throw new TransferError("invalid_payload", "targetWorldId must be a non-empty string");
    }
    if (targetWorldId === this.worldIdValue) {
      throw new TransferError("same_world", "source and target worlds are the same");
    }
    const owned = this.world.findByOwnerKey(participantKey);
    const session = this.findSessionByParticipantKey(participantKey);
    if (owned === undefined && session === undefined) {
      throw new TransferError(
        "participant_not_found",
        `participant "${participantKey}" was not found in world "${this.worldIdValue}"`,
      );
    }
    return buildParticipantTransferPayload({
      world: this.world,
      gameId: this.game.id,
      sourceWorldId: this.worldIdValue,
      targetWorldId,
      participantKey,
      entityId: owned,
    });
  }

  /**
   * Validate and import a transfer payload into this world, then issue a
   * one-time ticket bound to the transferred participant. All validation and
   * conflict checks happen before any world mutation; if ticket issuance fails
   * the created entity is removed so the world stays untouched.
   */
  importParticipantTransfer(
    rawPayload: unknown,
    options: { ttlTicks?: number } = {},
  ): ParticipantTransferImportResult {
    let validated: ParticipantTransferPayload | undefined;
    try {
      if (options === null || typeof options !== "object") {
        throw new TransferError("invalid_payload", "transfer import options must be an object");
      }
      if (
        options.ttlTicks !== undefined &&
        (!Number.isInteger(options.ttlTicks) || options.ttlTicks < 1)
      ) {
        throw new TransferError("invalid_payload", "ttlTicks must be a positive integer");
      }
      const payload = validateTransferPayload(rawPayload);
      validated = payload;
      if (payload.targetWorldId !== this.worldIdValue) {
        throw new TransferError(
          "unknown_world",
          `transfer payload targets world "${payload.targetWorldId}", not "${this.worldIdValue}"`,
        );
      }
      if (payload.gameId !== this.game.id) {
        throw new TransferError(
          "incompatible_game",
          `transfer game "${payload.gameId}" is incompatible with destination game "${this.game.id}"`,
        );
      }

      const entries: Array<[ComponentType<any>, unknown]> = [];
      if (payload.entity !== null) {
        const missing: string[] = [];
        const transient: string[] = [];
        for (const [name, value] of Object.entries(payload.entity.components)) {
          const type = this.world.getComponentType(name);
          if (type === undefined) {
            missing.push(name);
          } else if (type.persist === false) {
            transient.push(name);
          } else {
            entries.push([type, value]);
          }
        }
        if (missing.length > 0) {
          throw new TransferError(
            "incompatible_components",
            `destination world "${this.worldIdValue}" (game "${this.game.id}") is missing component(s): ${missing.join(", ")}`,
          );
        }
        if (transient.length > 0) {
          throw new TransferError(
            "incompatible_components",
            `destination component(s) are transient (persist:false): ${transient.join(", ")}`,
          );
        }
      }

      if (
        this.world.findByOwnerKey(payload.participantKey) !== undefined ||
        this.findSessionByParticipantKey(payload.participantKey) !== undefined
      ) {
        throw new TransferError(
          "destination_conflict",
          `destination world "${this.worldIdValue}" already has a participant or entity for "${payload.participantKey}"`,
        );
      }

      this.transferTickets.ensureCapacity(this.world.tick);

      let entityId: EntityId | null = null;
      if (payload.entity !== null) {
        const entity = payload.entity;
        entityId = this.world.createEntity(entity.kind, {
          ownerKey: payload.participantKey,
          ...(entity.transform !== undefined ? { transform: { ...entity.transform } } : {}),
          components: entries,
        });
      }

      let issued;
      try {
        issued = this.transferTickets.issue({
          participantKey: payload.participantKey,
          entityId,
          currentTick: this.world.tick,
          ...(options.ttlTicks !== undefined ? { ttlTicks: options.ttlTicks } : {}),
          sourceWorldId: payload.sourceWorldId,
        });
      } catch (error) {
        if (entityId !== null && this.world.hasEntity(entityId)) {
          this.world.destroyEntity(entityId);
        }
        throw error;
      }

      this.recordAudit({
        actor: payload.participantKey,
        action: "transfer.import",
        outcome: "success",
        target: this.worldIdValue,
        details: {
          participantKey: payload.participantKey,
          sourceWorldId: payload.sourceWorldId,
          targetWorldId: this.worldIdValue,
          gameId: this.game.id,
          entityId,
          entityTransferred: payload.entity !== null,
          expiresAtTick: issued.expiresAtTick,
          transferDigest: issued.fingerprint,
        },
      });
      return {
        entityId,
        ticket: issued.ticket,
        expiresAtTick: issued.expiresAtTick,
        fingerprint: issued.fingerprint,
        rollback: () => this.abortParticipantTransfer(issued.ticket),
      };
    } catch (error) {
      const code = error instanceof TransferError ? error.code : "invalid_payload";
      this.recordAudit({
        actor: "system",
        action: "transfer.import",
        outcome: "failure",
        target: this.worldIdValue,
        details: {
          reason: code,
          ...(validated !== undefined
            ? {
                participantKey: validated.participantKey,
                sourceWorldId: validated.sourceWorldId,
                targetWorldId: validated.targetWorldId,
              }
            : {}),
        },
      });
      if (error instanceof TransferError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new TransferError("invalid_payload", message);
    }
  }

  /** Alias for `importParticipantTransfer` (destination-side handoff naming). */
  receiveParticipantTransfer(
    rawPayload: unknown,
    options: { ttlTicks?: number } = {},
  ): ParticipantTransferImportResult {
    return this.importParticipantTransfer(rawPayload, options);
  }

  /**
   * Abort an unused transfer ticket and remove the entity it imported (unless
   * a session is already bound to that entity). Returns false when unknown.
   */
  abortParticipantTransfer(ticket: string): boolean {
    if (
      typeof ticket !== "string" ||
      ticket.length < 1 ||
      ticket.length > TRANSFER_TICKET_MAX_LENGTH
    ) {
      return false;
    }
    const hash = hashTransferTicket(ticket);
    const record = this.transferTickets.take(hash);
    if (record === undefined) return false;
    let entityRemoved = false;
    if (
      record.entityId !== null &&
      this.world.hasEntity(record.entityId) &&
      this.world.getOwnerKey(record.entityId) === record.participantKey
    ) {
      let bound = false;
      for (const session of this.sessions.values()) {
        if (session.entityId === record.entityId) {
          bound = true;
          break;
        }
      }
      if (!bound) {
        entityRemoved = this.world.destroyEntity(record.entityId);
      }
    }
    const fingerprint = transferFingerprintFromHash(hash);
    this.recordAudit({
      actor: "system",
      action: "transfer.abort",
      outcome: "success",
      target: this.worldIdValue,
      details: {
        participantKey: record.participantKey,
        entityId: record.entityId,
        entityRemoved,
        transferDigest: fingerprint,
      },
    });
    return true;
  }

  /**
   * Move a participant from this world to another world.
   *
   * Export and destination import happen first; if the destination rejects the
   * payload the source world is untouched. On success, the source queues a
   * `transfer` event, flushes it in an immediate `state` frame, runs leave
   * cleanup, destroys the source entity, closes the source connection, and
   * returns the one-time ticket receipt.
   */
  async requestParticipantTransfer(
    participantKey: string,
    targetWorldId: string,
    handoff: TransferHandoff,
    options: ParticipantTransferServerOptions = {},
  ): Promise<TransferReceipt> {
    if (!isValidParticipantKey(participantKey)) {
      throw new TransferError("invalid_payload", "participantKey is invalid");
    }
    if (typeof targetWorldId !== "string" || targetWorldId.length === 0) {
      throw new TransferError("invalid_payload", "targetWorldId must be a non-empty string");
    }
    if (typeof handoff !== "function") {
      throw new TransferError("invalid_payload", "handoff must be a function");
    }
    if (options === null || typeof options !== "object") {
      throw new TransferError("invalid_payload", "transfer options must be an object");
    }
    if (options.ttlTicks !== undefined && (!Number.isInteger(options.ttlTicks) || options.ttlTicks < 1)) {
      throw new TransferError("invalid_payload", "ttlTicks must be a positive integer");
    }
    if (options.endpoint !== undefined && (typeof options.endpoint !== "string" || options.endpoint.length === 0)) {
      throw new TransferError("invalid_payload", "endpoint must be a non-empty string when provided");
    }
    const closeCode = options.closeCode ?? TRANSFER_CLOSE_CODE;
    if (!Number.isInteger(closeCode) || closeCode < 1000 || closeCode > 4999) {
      throw new TransferError("invalid_payload", "closeCode must be an integer in [1000, 4999]");
    }
    const closeReason = options.closeReason ?? TRANSFER_CLOSE_REASON;
    if (typeof closeReason !== "string" || Buffer.byteLength(closeReason, "utf8") > 123) {
      throw new TransferError("invalid_payload", "closeReason must be a string of at most 123 UTF-8 bytes");
    }
    if (targetWorldId === this.worldIdValue) {
      throw new TransferError("same_world", "source and target worlds are the same");
    }
    if (this.activeTransferKeys.has(participantKey)) {
      throw new TransferError(
        "transfer_in_progress",
        `a transfer for participant "${participantKey}" is already in progress`,
      );
    }
    this.activeTransferKeys.add(participantKey);
    try {
      const payload = this.exportParticipantTransfer(participantKey, targetWorldId);
      const initialSession = this.findSessionByParticipantKey(participantKey);
      const handoffCall = handoff(
        payload,
        options.ttlTicks !== undefined ? { ttlTicks: options.ttlTicks } : undefined,
      );
      const acceptance = isPromiseLike(handoffCall) ? await handoffCall : handoffCall;
      if (
        acceptance === null ||
        typeof acceptance !== "object" ||
        typeof acceptance.ticket !== "string" ||
        acceptance.ticket.length < 1 ||
        acceptance.ticket.length > TRANSFER_TICKET_MAX_LENGTH ||
        /[\u0000-\u001f]/.test(acceptance.ticket) ||
        typeof acceptance.expiresAtTick !== "number" ||
        !Number.isInteger(acceptance.expiresAtTick) ||
        acceptance.expiresAtTick < 0
      ) {
        if (
          acceptance !== null &&
          typeof acceptance === "object" &&
          typeof (acceptance as { rollback?: unknown }).rollback === "function"
        ) {
          try {
            await (acceptance as { rollback: () => unknown }).rollback();
          } catch {
            // best effort compensation for a malformed acceptance
          }
        }
        throw new TransferError(
          "invalid_response",
          "transfer handoff returned an invalid acceptance",
        );
      }

      // Revalidate the source after an async handoff: if the participant state
      // or session changed while waiting, compensate the destination import and
      // keep the source untouched.
      const currentSession = this.findSessionByParticipantKey(participantKey);
      let sourceChanged = currentSession !== initialSession;
      if (!sourceChanged) {
        try {
          const currentPayload = this.exportParticipantTransfer(participantKey, targetWorldId);
          sourceChanged = JSON.stringify(currentPayload) !== JSON.stringify(payload);
        } catch {
          sourceChanged = true;
        }
      }
      if (sourceChanged) {
        if (acceptance.rollback !== undefined) {
          try {
            await acceptance.rollback();
          } catch (error) {
            this.logger.warn("transfer rollback failed", {
              worldId: this.worldIdValue,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        throw new TransferError(
          "source_changed",
          "participant state changed during transfer; source state was kept",
        );
      }

      const activeSession = currentSession;
      const ownedEntityId = this.world.findByOwnerKey(participantKey);
      const entityTransferred = payload.entity !== null;
      let delivered = false;
      if (activeSession !== undefined) {
        activeSession.events.push({
          name: "transfer",
          payload: {
            targetWorldId,
            ticket: acceptance.ticket,
            expiresAtTick: acceptance.expiresAtTick,
            ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
          },
        });
        this.flushSessionEvents(activeSession);
        const connectionState = this.connections.get(activeSession.connection);
        this.leaveSession(activeSession);
        if (connectionState !== undefined) connectionState.sessionId = null;
        this.connections.delete(activeSession.connection);
        if (ownedEntityId !== undefined && this.world.hasEntity(ownedEntityId)) {
          this.world.destroyEntity(ownedEntityId);
        }
        this.closeConnection(activeSession.connection, closeCode, closeReason);
        delivered = true;
      } else if (ownedEntityId !== undefined && this.world.hasEntity(ownedEntityId)) {
        this.world.destroyEntity(ownedEntityId);
      }

      const fingerprint = transferTicketFingerprint(acceptance.ticket);
      const receipt: TransferReceipt = {
        sourceWorldId: this.worldIdValue,
        targetWorldId,
        participantKey,
        ticket: acceptance.ticket,
        ticketFingerprint: fingerprint,
        expiresAtTick: acceptance.expiresAtTick,
        ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
        delivered,
        entityTransferred,
      };
      this.recordAudit({
        actor: participantKey,
        action: "transfer.request",
        outcome: "success",
        target: targetWorldId,
        worldId: this.worldIdValue,
        details: {
          participantKey,
          sourceWorldId: this.worldIdValue,
          targetWorldId,
          entityTransferred,
          delivered,
          expiresAtTick: acceptance.expiresAtTick,
          transferDigest: fingerprint,
        },
      });
      return receipt;
    } catch (error) {
      const code = error instanceof TransferError ? error.code : "invalid_payload";
      this.recordAudit({
        actor: participantKey,
        action: "transfer.request",
        outcome: "failure",
        target: targetWorldId,
        worldId: this.worldIdValue,
        details: {
          participantKey,
          sourceWorldId: this.worldIdValue,
          targetWorldId,
          reason: code,
          message: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    } finally {
      this.activeTransferKeys.delete(participantKey);
    }
  }

  private flushSessionEvents(session: SessionState): boolean {
    const events = session.events;
    if (events.length === 0) return false;
    session.events = [];
    const message: StateMessage = {
      type: "state",
      tick: this.world.tick,
      upsert: {},
      remove: [],
      events,
    };
    this.sendMessage(session.connection, message);
    return true;
  }

  private handleCommand(session: SessionState, message: CommandMessage): void {
    session.queuedCommands += 1;
    if (session.queuedCommands > this.maxCommandsPerTick) {
      this.logger.debug("dropping command over per-tick limit", {
        sessionId: session.sessionId,
        command: message.name,
        limit: this.maxCommandsPerTick,
      });
      if (message.requestId !== undefined) {
        this.sendMessage(session.connection, {
          type: "commandResult",
          requestId: message.requestId,
          name: message.name,
          ok: false,
          error: "rate_limited",
          tick: this.world.tick,
        });
      }
      return;
    }
    if (!canExecuteCommand(session.roles, message.name, this.game.controllerCommands)) {
      this.recordAudit({
        actor: session.participantKey,
        action: "connection.forbidden",
        outcome: "failure",
        target: session.sessionId,
        details: {
          connectionId: session.connection.id,
          sessionId: session.sessionId,
          participantKey: session.participantKey,
          command: message.name,
          roles: [...session.roles],
          reason: "forbidden",
        },
      });
      if (message.requestId !== undefined) {
        this.sendMessage(session.connection, {
          type: "commandResult",
          requestId: message.requestId,
          name: message.name,
          ok: false,
          error: "forbidden",
          tick: this.world.tick,
        });
      } else {
        this.sendMessage(session.connection, {
          type: "error",
          code: "forbidden",
          message: `Role lacks permission to run command "${message.name}"`,
        });
      }
      return;
    }
    this.pendingCommands.push({
      sessionId: session.sessionId,
      name: message.name,
      payload: message.payload,
      ...(message.requestId !== undefined ? { requestId: message.requestId } : {}),
    });
  }

  // ---------------------------------------------------------------------------
  // Tick
  // ---------------------------------------------------------------------------

  step(): void {
    const tickStart = this.readClock();
    this.systemDurationsMs.fill(0);
    try {
      this.world.advanceTick();
      this.transferTickets.purge(this.world.tick);

      const commands = this.pendingCommands;
      this.pendingCommands = [];
      for (const command of commands) {
        const session = this.sessions.get(command.sessionId);
        if (session === undefined) continue;
        const handler = this.findCommandHandler(command.name);
        if (handler === undefined) {
          if (command.requestId !== undefined) {
            this.sendMessage(session.connection, {
              type: "commandResult",
              requestId: command.requestId,
              name: command.name,
              ok: false,
              error: "unknown_command",
              tick: this.world.tick,
            });
          } else {
            this.sendMessage(session.connection, {
              type: "error",
              code: "unknown_command",
              message: `Unknown command "${command.name}"`,
            });
          }
          continue;
        }
        try {
          handler(this.ctx, session.view, command.payload);
        } catch (error) {
          this.logger.error("command handler threw", {
            command: command.name,
            sessionId: session.sessionId,
            error: describeError(error),
          });
          if (command.requestId !== undefined && this.sessions.get(command.sessionId) === session) {
            this.sendMessage(session.connection, {
              type: "commandResult",
              requestId: command.requestId,
              name: command.name,
              ok: false,
              error: "handler_error",
              tick: this.world.tick,
            });
          }
          continue;
        }
        if (command.requestId !== undefined && this.sessions.get(command.sessionId) === session) {
          this.sendMessage(session.connection, {
            type: "commandResult",
            requestId: command.requestId,
            name: command.name,
            ok: true,
            tick: this.world.tick,
          });
        }
      }

      for (const session of this.sessions.values()) {
        session.queuedCommands = 0;
      }

      for (let index = 0; index < this.systemRunners.length; index += 1) {
        const runner = this.systemRunners[index]!;
        const start = this.readClock();
        let failed = false;
        try {
          runner.run(this.ctx);
        } catch (error) {
          failed = true;
          this.logger.error("system threw", { error: describeError(error) });
        }
        const elapsedMs = this.elapsedSince(start);
        this.systemDurationsMs[index] = elapsedMs;
        this.tickMetrics.recordSystem(index, elapsedMs, failed);
      }

      for (const session of this.sessions.values()) {
        if (session.entityId !== null && !this.world.hasEntity(session.entityId)) {
          session.entityId = null;
        }
      }

      try {
        this.syncAll();
      } catch (error) {
        this.logger.error("sync phase threw", { error: describeError(error) });
      }

      for (const connectionState of this.connections.values()) {
        connectionState.messagesThisTick = 0;
      }
    } finally {
      this.finishTick(this.elapsedSince(tickStart));
    }
  }

  private readClock(): number {
    const value = this.nowFn();
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  private elapsedSince(start: number): number {
    const end = this.readClock();
    const elapsed = end - start;
    return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
  }

  private finishTick(totalMs: number): void {
    const result = this.tickMetrics.recordTick(totalMs);
    if (!result.warned) return;
    const summary = this.tickMetrics.summary();
    this.logger.warn("slow tick", {
      worldId: this.worldIdValue,
      tick: this.world.tick,
      totalMs,
      thresholdMs: summary.slowTickMs,
      slowTicks: summary.slowTicks,
      suppressedSlowTicks: summary.suppressedSlowTicks,
      topSystems: this.collectTopSystems(),
    });
  }

  private collectTopSystems(): Array<{ name: string; ms: number }> {
    const ranked: Array<{ index: number; ms: number }> = [];
    for (let index = 0; index < this.systemDurationsMs.length; index += 1) {
      const ms = this.systemDurationsMs[index]!;
      if (ms > 0) ranked.push({ index, ms });
    }
    ranked.sort((left, right) => right.ms - left.ms || left.index - right.index);
    return ranked.slice(0, this.slowTickTopSystems).map((entry) => ({
      name: this.systemRunners[entry.index]!.name,
      ms: entry.ms,
    }));
  }

  private recordAudit(input: AuditInput): void {
    try {
      this.auditLog.record({ ...input, worldId: input.worldId ?? this.worldIdValue });
    } catch (error) {
      this.logger.error("audit record failed", {
        action: input.action,
        error: describeError(error),
      });
    }
  }

  private findCommandHandler(name: string): CommandHandler | undefined {
    const commands = this.game.commands;
    if (commands === undefined || !Object.prototype.hasOwnProperty.call(commands, name)) {
      return undefined;
    }
    const handler = commands[name];
    return typeof handler === "function" ? handler : undefined;
  }

  // ---------------------------------------------------------------------------
  // Game context operations
  // ---------------------------------------------------------------------------

  private createContext(): GameContext {
    const server = this;
    return {
      get world() {
        return server.world;
      },
      get tick() {
        return server.world.tick;
      },
      get dtMs() {
        return server.dtMs;
      },
      get tickRate() {
        return server.tickRate;
      },
      get worldId() {
        return server.worldId;
      },
      listSessions() {
        return server.listSessions();
      },
      getSession(sessionId: string) {
        return server.sessions.get(sessionId)?.view;
      },
      bindEntity(sessionId: string, entityId: EntityId) {
        server.bindEntity(sessionId, entityId);
      },
      unbindEntity(sessionId: string) {
        server.unbindEntity(sessionId);
      },
      emitTo(sessionId: string, name: string, payload?: unknown) {
        server.emitTo(sessionId, name, payload);
      },
      emitAll(name: string, payload?: unknown) {
        server.emitAll(name, payload);
      },
    };
  }

  private bindEntity(sessionId: string, entityId: EntityId): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new Error(`bindEntity: unknown session "${sessionId}"`);
    }
    if (session.observer) {
      throw new Error(`bindEntity: session "${sessionId}" is a read-only observer`);
    }
    if (!this.world.hasEntity(entityId)) {
      throw new Error(`bindEntity: unknown entity ${entityId}`);
    }
    const ownerKey = this.world.getOwnerKey(entityId);
    if (ownerKey !== undefined && ownerKey !== session.participantKey) {
      throw new Error(
        `bindEntity: entity ${entityId} is owned by "${ownerKey}", not "${session.participantKey}"`,
      );
    }
    if (ownerKey === undefined) {
      this.world.setOwnerKey(entityId, session.participantKey);
    }
    session.entityId = entityId;
  }

  private unbindEntity(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new Error(`unbindEntity: unknown session "${sessionId}"`);
    }
    session.entityId = null;
  }

  private assertEventName(method: string, name: string): void {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(`${method}: event name must be a non-empty string`);
    }
  }

  private notifyGameEvent(event: GameEventNotification): void {
    const hook = this.onGameEventHook;
    if (hook === undefined) return;
    try {
      hook(event);
    } catch (error) {
      this.logger.error("onGameEvent hook failed", {
        name: event.name,
        scope: event.scope,
        error: describeError(error),
      });
    }
  }

  private emitTo(sessionId: string, name: string, payload?: unknown): void {
    this.assertEventName("emitTo", name);
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    session.events.push(payload === undefined ? { name } : { name, payload });
    this.notifyGameEvent({
      name,
      ...(payload !== undefined ? { payload } : {}),
      scope: "session",
      sessionId,
      tick: this.world.tick,
    });
  }

  private emitAll(name: string, payload?: unknown): void {
    this.assertEventName("emitAll", name);
    const event = payload === undefined ? { name } : { name, payload };
    for (const session of this.sessions.values()) {
      session.events.push(event);
    }
    this.notifyGameEvent({
      name,
      ...(payload !== undefined ? { payload } : {}),
      scope: "broadcast",
      tick: this.world.tick,
    });
  }

  // ---------------------------------------------------------------------------
  // Area-of-interest replication and delta sync
  // ---------------------------------------------------------------------------

  private syncAll(): void {
    const versions = this.computeEntityVersions();
    const globalIds = this.computeGlobalEntityIds(versions);
    for (const session of [...this.sessions.values()]) {
      try {
        this.syncSession(session, versions, globalIds);
      } catch (error) {
        this.logger.error("state sync threw for session", {
          sessionId: session.sessionId,
          error: describeError(error),
        });
      }
    }
  }

  /** Entities without a transform are global and visible to every session. */
  private computeGlobalEntityIds(versions: Map<EntityId, EntitySyncState>): EntityId[] {
    const globalIds: EntityId[] = [];
    for (const [eid, state] of versions) {
      if (state.snapshot.transform === undefined) globalIds.push(eid);
    }
    // Versions are maintained in ascending entity id order, so globalIds is sorted.
    return globalIds;
  }

  /**
   * Reconcile per-entity replication state in place: the version map is
   * reused across ticks (destroyed ids pruned) to avoid allocating and
   * rebuilding a 10k-entry map every tick on large worlds.
   *
   * Component values are diffed structurally per component name. Unchanged
   * normalized component entries are reused (no deep clone of large
   * memory/relationship components on transform-only moves); added/changed/
   * removed components bump only their per-component version so negotiated
   * delta sessions can send partial upserts.
   */
  private computeEntityVersions(): Map<EntityId, EntitySyncState> {
    const versions = this.entityVersions;
    const world = this.world;
    const tick = world.tick;

    for (const eid of world.entityIds()) {
      const view = world.getEntityView(eid);
      if (view === undefined) continue;
      const kind = view.kind;
      const ownerKey = view.ownerKey;
      const rawTransform = view.transform;
      const revision = view.componentsRevision;

      const prior = versions.get(eid);
      let entries: ReadonlyArray<readonly [ComponentType<any>, unknown]>;
      let alwaysReplicatedCount: number;
      let ownerReplicatedCount: number;
      if (prior !== undefined && prior.componentsRevision === revision) {
        const cached = prior.snapshot;
        entries = cached.entries;
        alwaysReplicatedCount = cached.alwaysReplicatedCount;
        ownerReplicatedCount = cached.ownerReplicatedCount;
      } else {
        const rawEntries = view.componentEntries;
        const collected: Array<readonly [ComponentType<any>, unknown]> = [];
        alwaysReplicatedCount = 0;
        ownerReplicatedCount = 0;
        for (const pair of rawEntries) {
          const replicated = pair[0].replicated;
          if (replicated === true) {
            collected.push(pair);
            alwaysReplicatedCount += 1;
          } else if (replicated === "owner") {
            collected.push(pair);
            ownerReplicatedCount += 1;
          }
        }
        collected.sort(([left], [right]) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
        entries = collected;
      }

      if (prior === undefined) {
        const transform = rawTransform
          ? { x: rawTransform.x, y: rawTransform.y, space: rawTransform.space }
          : undefined;
        const components = buildNormalizedComponents(entries);
        const componentVersions = new Map<string, number>();
        for (const entry of components) componentVersions.set(entry.name, 1);
        const snapshot: EntitySnapshot = {
          id: eid,
          kind,
          ownerKey,
          transform,
          transformVersion: transform !== undefined ? 1 : 0,
          componentsGeneration: 1,
          entries,
          version: 1,
          alwaysReplicatedCount,
          ownerReplicatedCount,
        };
        versions.set(eid, {
          snapshot,
          components,
          componentVersions,
          componentsRevision: revision,
        });
        continue;
      }

      const snapshot = prior.snapshot;
      const kindChanged = snapshot.kind !== kind;
      const ownerChanged = snapshot.ownerKey !== ownerKey;
      const transformChanged = !transformEquals(snapshot.transform, rawTransform);

      // Two-pointer canonical diff of current replicated entries against the
      // previous normalized components. `nextComponents` stays null while
      // everything matches, so unchanged entities allocate nothing.
      const prevComponents = prior.components;
      let nextComponents: NormalizedComponentEntry[] | null = null;
      let changedNames: string[] | null = null;
      let removedNames: string[] | null = null;
      let pi = 0;
      for (const [type, value] of entries) {
        if (isOmittedCanonicalValue(value)) continue;
        const name = type.name;
        const cadence = type.replicateEveryTicks;
        const throttledOffCadence = cadence > 1 && tick % cadence !== 0;
        while (pi < prevComponents.length && prevComponents[pi]!.name < name) {
          if (nextComponents === null) nextComponents = prevComponents.slice(0, pi);
          (removedNames ??= []).push(prevComponents[pi]!.name);
          pi += 1;
        }
        if (nextComponents === null) {
          if (pi < prevComponents.length && prevComponents[pi]!.name === name) {
            const previous = prevComponents[pi]!;
            if (throttledOffCadence || canonicalEqualsJson(previous.value, value)) {
              // Throttled component: keep the prior replicated value until the
              // next cadence tick, even though the world value changed.
              pi += 1;
              continue;
            }
            nextComponents = prevComponents.slice(0, pi);
            const normalized = normalizeComponentValue(value);
            if (normalized === OMIT_VALUE) {
              (removedNames ??= []).push(name);
            } else {
              nextComponents.push({ name, value: normalized });
              (changedNames ??= []).push(name);
            }
            pi += 1;
            continue;
          }
          // New component inserted in sorted order.
          nextComponents = prevComponents.slice(0, pi);
          const normalized = normalizeComponentValue(value);
          if (normalized !== OMIT_VALUE) {
            nextComponents.push({ name, value: normalized });
            (changedNames ??= []).push(name);
          }
          continue;
        }
        if (pi < prevComponents.length && prevComponents[pi]!.name === name) {
          const previous = prevComponents[pi]!;
          if (throttledOffCadence || canonicalEqualsJson(previous.value, value)) {
            nextComponents.push(previous);
          } else {
            const normalized = normalizeComponentValue(value);
            if (normalized === OMIT_VALUE) {
              (removedNames ??= []).push(name);
            } else {
              nextComponents.push({ name, value: normalized });
              (changedNames ??= []).push(name);
            }
          }
          pi += 1;
        } else {
          const normalized = normalizeComponentValue(value);
          if (normalized !== OMIT_VALUE) {
            nextComponents.push({ name, value: normalized });
            (changedNames ??= []).push(name);
          }
        }
      }
      if (nextComponents === null) {
        if (pi < prevComponents.length) {
          nextComponents = prevComponents.slice(0, pi);
          while (pi < prevComponents.length) {
            (removedNames ??= []).push(prevComponents[pi]!.name);
            pi += 1;
          }
        }
      } else {
        while (pi < prevComponents.length) {
          (removedNames ??= []).push(prevComponents[pi]!.name);
          pi += 1;
        }
      }
      const componentsChanged = nextComponents !== null;

      if (!kindChanged && !ownerChanged && !transformChanged && !componentsChanged) {
        prior.componentsRevision = revision;
        snapshot.entries = entries;
        snapshot.alwaysReplicatedCount = alwaysReplicatedCount;
        snapshot.ownerReplicatedCount = ownerReplicatedCount;
        continue;
      }

      const nextVersion = snapshot.version + 1;
      snapshot.version = nextVersion;
      if (kindChanged) snapshot.kind = kind;
      if (ownerChanged) snapshot.ownerKey = ownerKey;
      if (transformChanged) {
        snapshot.transform = rawTransform
          ? { x: rawTransform.x, y: rawTransform.y, space: rawTransform.space }
          : undefined;
        snapshot.transformVersion += 1;
      }
      if (componentsChanged) {
        prior.components = nextComponents!;
        if (changedNames !== null) {
          for (const name of changedNames) prior.componentVersions.set(name, nextVersion);
        }
        if (removedNames !== null) {
          for (const name of removedNames) prior.componentVersions.delete(name);
        }
      }
      if (ownerChanged || componentsChanged) snapshot.componentsGeneration += 1;
      snapshot.entries = entries;
      snapshot.alwaysReplicatedCount = alwaysReplicatedCount;
      snapshot.ownerReplicatedCount = ownerReplicatedCount;
      prior.componentsRevision = revision;
    }

    // Live ids were added/updated above; any extra entry is a destroyed entity.
    // Skip the full scan in the common case where no entity was destroyed.
    if (versions.size !== world.entityCount()) {
      for (const eid of versions.keys()) {
        if (!world.hasEntity(eid)) versions.delete(eid);
      }
    }
    return versions;
  }

  private buildWireEntity(snapshot: EntitySnapshot, participantKey: string): WireEntity | null {
    const components: Record<string, unknown> = {};
    let includedCount = 0;
    for (const [type, value] of snapshot.entries) {
      if (type.replicated === true) {
        components[type.name] = value;
        includedCount += 1;
      } else if (type.replicated === "owner" && snapshot.ownerKey === participantKey) {
        components[type.name] = value;
        includedCount += 1;
      }
    }

    if (snapshot.transform === undefined && includedCount === 0) {
      return null;
    }
    if (snapshot.transform !== undefined) {
      return {
        id: snapshot.id,
        kind: snapshot.kind,
        transform: {
          x: snapshot.transform.x,
          y: snapshot.transform.y,
          space: snapshot.transform.space,
        },
        components,
      };
    }
    return { id: snapshot.id, kind: snapshot.kind, components };
  }

  /** Complete wire entity for a delta session (full state or newly visible entity). */
  private buildCompleteDeltaWire(
    syncState: EntitySyncState,
    participantKey: string,
  ): WireEntity | null {
    const snapshot = syncState.snapshot;
    const components: Record<string, unknown> = {};
    let includedCount = 0;
    for (const [type, value] of snapshot.entries) {
      if (type.replicated === true) {
        // included for all viewers
      } else if (type.replicated === "owner" && snapshot.ownerKey === participantKey) {
        // included for owner only
      } else {
        continue;
      }
      if (!syncState.componentVersions.has(type.name)) continue;
      components[type.name] = value;
      includedCount += 1;
    }

    if (snapshot.transform === undefined && includedCount === 0) return null;
    if (snapshot.transform !== undefined) {
      return {
        id: snapshot.id,
        kind: snapshot.kind,
        transform: {
          x: snapshot.transform.x,
          y: snapshot.transform.y,
          space: snapshot.transform.space,
        },
        components,
      };
    }
    return { id: snapshot.id, kind: snapshot.kind, components };
  }

  private createSentDeltaState(
    syncState: EntitySyncState,
    participantKey: string,
  ): SentEntityDeltaState {
    const snapshot = syncState.snapshot;
    const componentVersions = new Map<string, number>();
    for (const [type] of snapshot.entries) {
      const allowed =
        type.replicated === true ||
        (type.replicated === "owner" && snapshot.ownerKey === participantKey);
      if (!allowed) continue;
      const version = syncState.componentVersions.get(type.name);
      if (version !== undefined) componentVersions.set(type.name, version);
    }
    return {
      entityVersion: snapshot.version,
      kind: snapshot.kind,
      transformVersion: snapshot.transformVersion,
      hasTransform: snapshot.transform !== undefined,
      componentsGeneration: snapshot.componentsGeneration,
      componentVersions,
    };
  }

  /**
   * Build a partial delta upsert for an entity already in the session's cache,
   * updating the per-session sent state in place. Returns null when the wire
   * representation visible to this session did not actually change.
   */
  private syncDeltaEntity(
    session: SessionState,
    syncState: EntitySyncState,
    sent: SentEntityDeltaState,
    participantKey: string,
  ): WireEntity | null {
    const snapshot = syncState.snapshot;
    const hasTransform = snapshot.transform !== undefined;
    let includeTransform = false;
    let removedTransform = false;
    if (hasTransform) {
      if (!sent.hasTransform || sent.transformVersion !== snapshot.transformVersion) {
        includeTransform = true;
      }
    } else if (sent.hasTransform) {
      removedTransform = true;
    }

    let changedComponents: Record<string, unknown> | null = null;
    let removedComponents: string[] | null = null;
    if (sent.componentsGeneration !== snapshot.componentsGeneration) {
      const visibleNames = session.visibleComponentNames;
      visibleNames.clear();
      for (const [type, value] of snapshot.entries) {
        if (type.replicated === true) {
          // always replicated
        } else if (type.replicated === "owner" && snapshot.ownerKey === participantKey) {
          // owner replicated
        } else {
          continue;
        }
        const version = syncState.componentVersions.get(type.name);
        if (version === undefined) continue;
        visibleNames.add(type.name);
        if (sent.componentVersions.get(type.name) !== version) {
          if (changedComponents === null) changedComponents = {};
          changedComponents[type.name] = value;
        }
      }
      for (const name of sent.componentVersions.keys()) {
        if (!visibleNames.has(name)) {
          if (removedComponents === null) removedComponents = [];
          removedComponents.push(name);
        }
      }
      if (removedComponents !== null) removedComponents.sort();
    }

    const kindChanged = sent.kind !== snapshot.kind;
    const wireChanged =
      includeTransform ||
      removedTransform ||
      changedComponents !== null ||
      removedComponents !== null ||
      kindChanged;

    if (!wireChanged) {
      sent.entityVersion = snapshot.version;
      sent.kind = snapshot.kind;
      sent.transformVersion = snapshot.transformVersion;
      sent.hasTransform = hasTransform;
      sent.componentsGeneration = snapshot.componentsGeneration;
      return null;
    }

    const wire: WireEntity = {
      id: snapshot.id,
      kind: snapshot.kind,
      components: changedComponents ?? {},
    };
    if (includeTransform && snapshot.transform !== undefined) {
      wire.transform = {
        x: snapshot.transform.x,
        y: snapshot.transform.y,
        space: snapshot.transform.space,
      };
    }
    if (removedTransform) wire.removedTransform = true;
    if (removedComponents !== null) wire.removedComponents = removedComponents;

    sent.entityVersion = snapshot.version;
    sent.kind = snapshot.kind;
    sent.transformVersion = snapshot.transformVersion;
    sent.hasTransform = hasTransform;
    sent.componentsGeneration = snapshot.componentsGeneration;
    if (changedComponents !== null) {
      for (const name of Object.keys(changedComponents)) {
        const version = syncState.componentVersions.get(name);
        if (version !== undefined) sent.componentVersions.set(name, version);
      }
    }
    if (removedComponents !== null) {
      for (const name of removedComponents) sent.componentVersions.delete(name);
    }
    return wire;
  }

  private syncSession(
    session: SessionState,
    versions: Map<EntityId, EntitySyncState>,
    globalIds: EntityId[],
  ): void {
    const radius = this.viewRadius;
    const viewerTransform = session.observer
      ? session.observerView ?? undefined
      : session.entityId !== null
        ? versions.get(session.entityId)?.snapshot.transform
        : undefined;

    // Gather only the candidates this session can see: globals, its own entity,
    // and spatial-index matches in the viewer's space/radius. This keeps the
    // per-session cost O(candidates) instead of O(all entities).
    const spatialIds =
      viewerTransform === undefined
        ? undefined
        : radius === Infinity
          ? this.world.entitiesInSpace(viewerTransform.space)
          : this.world.queryRadius(
              viewerTransform.space,
              viewerTransform.x,
              viewerTransform.y,
              radius,
            );
    const candidateIds = session.candidateIds;
    candidateIds.length = 0;
    fillCandidateIds(
      candidateIds,
      globalIds,
      spatialIds,
      session.observer ? null : session.entityId,
    );
    const participantKey = session.participantKey;
    const tick = this.world.tick;

    if (session.needsFull) {
      session.needsFull = false;
      if (session.deltaComponents) {
        session.deltaSent.clear();
      } else {
        session.lastSent.clear();
      }
      const upsert: Record<string, WireEntity> = {};
      for (const eid of candidateIds) {
        // The spatial index is kept in sync with World transforms; guard against
        // stale index entries that have no version state.
        const syncState = versions.get(eid);
        if (syncState === undefined) continue;
        const snapshot = syncState.snapshot;
        if (session.deltaComponents) {
          const wire = this.buildCompleteDeltaWire(syncState, participantKey);
          if (wire === null) continue;
          upsert[String(eid)] = wire;
          session.deltaSent.set(eid, this.createSentDeltaState(syncState, participantKey));
        } else {
          const wire = this.buildWireEntity(snapshot, participantKey);
          if (wire === null) continue;
          upsert[String(eid)] = wire;
          session.lastSent.set(eid, snapshot.version);
        }
      }

      const pendingEvents = session.events;
      const message: StateMessage = {
        type: "state",
        tick,
        upsert,
        remove: [],
      };
      message.full = true;
      if (pendingEvents.length > 0) {
        message.events = pendingEvents;
        session.events = [];
      }
      this.sendMessage(session.connection, message);
      return;
    }

    const upsert: Record<string, WireEntity> = {};
    let hasUpsert = false;
    const visibleIds = session.visibleIds;
    visibleIds.clear();

    if (session.deltaComponents) {
      for (const eid of candidateIds) {
        const syncState = versions.get(eid);
        if (syncState === undefined) continue;
        const snapshot = syncState.snapshot;
        if (!isSnapshotVisibleTo(snapshot, participantKey)) continue;
        const sent = session.deltaSent.get(eid);
        if (sent === undefined) {
          // Newly visible entity (AOI enter, newly created, etc.): send the
          // complete entity, never a partial patch.
          const wire = this.buildCompleteDeltaWire(syncState, participantKey);
          if (wire === null) continue;
          visibleIds.add(eid);
          upsert[String(eid)] = wire;
          hasUpsert = true;
          session.deltaSent.set(eid, this.createSentDeltaState(syncState, participantKey));
          continue;
        }
        visibleIds.add(eid);
        if (sent.entityVersion === snapshot.version) continue;
        const wire = this.syncDeltaEntity(session, syncState, sent, participantKey);
        if (wire !== null) {
          upsert[String(eid)] = wire;
          hasUpsert = true;
        }
      }

      const remove: EntityId[] = [];
      for (const eid of session.deltaSent.keys()) {
        if (!visibleIds.has(eid)) {
          remove.push(eid);
          session.deltaSent.delete(eid);
        }
      }
      if (remove.length > 1) remove.sort((left, right) => left - right);

      const pendingEvents = session.events;
      if (!hasUpsert && remove.length === 0 && pendingEvents.length === 0) return;

      const message: StateMessage = {
        type: "state",
        tick,
        upsert,
        remove,
      };
      if (pendingEvents.length > 0) {
        message.events = pendingEvents;
        session.events = [];
      }
      this.sendMessage(session.connection, message);
      return;
    }

    // Legacy sessions keep the original complete-entity upsert behavior.
    for (const eid of candidateIds) {
      const snapshot = versions.get(eid)?.snapshot;
      if (snapshot === undefined) continue;
      if (!isSnapshotVisibleTo(snapshot, participantKey)) continue;
      visibleIds.add(eid);
      if (session.lastSent.get(eid) !== snapshot.version) {
        const wire = this.buildWireEntity(snapshot, participantKey);
        if (wire === null) continue;
        upsert[String(eid)] = wire;
        hasUpsert = true;
        session.lastSent.set(eid, snapshot.version);
      }
    }

    const remove: EntityId[] = [];
    for (const eid of session.lastSent.keys()) {
      if (!visibleIds.has(eid)) {
        remove.push(eid);
        session.lastSent.delete(eid);
      }
    }
    if (remove.length > 1) remove.sort((left, right) => left - right);

    const pendingEvents = session.events;
    if (!hasUpsert && remove.length === 0 && pendingEvents.length === 0) {
      return;
    }

    const message: StateMessage = {
      type: "state",
      tick,
      upsert,
      remove,
    };
    if (pendingEvents.length > 0) {
      message.events = pendingEvents;
      session.events = [];
    }
    this.sendMessage(session.connection, message);
  }

  // ---------------------------------------------------------------------------
  // Wire I/O
  // ---------------------------------------------------------------------------

  private sendMessage(conn: ClientConnection, message: ServerMessage): void {
    const connectionState = this.connections.get(conn);
    const encoding: HelloEncoding = connectionState?.encoding ?? "json";
    let encoded: string | Uint8Array;
    try {
      encoded =
        encoding === "binary"
          ? encodeBinaryServerMessage(message)
          : encodeServerMessage(message);
    } catch (error) {
      this.logger.error("failed to encode server message", {
        type: message.type,
        encoding,
        error: describeError(error),
      });
      return;
    }
    try {
      conn.send(encoded);
    } catch (error) {
      this.logger.error("failed to send server message", {
        type: message.type,
        connectionId: conn.id,
        encoding,
        error: describeError(error),
      });
      return;
    }
    const bytes =
      typeof encoded === "string" ? Buffer.byteLength(encoded, "utf8") : encoded.byteLength;
    this.totalBytesSent += bytes;
    this.totalFramesSent += 1;
    if (message.type === "state") this.totalStateFramesSent += 1;
    const session =
      connectionState?.sessionId !== null && connectionState?.sessionId !== undefined
        ? this.sessions.get(connectionState.sessionId)
        : undefined;
    if (session !== undefined) {
      session.bytesSent += bytes;
      session.framesSent += 1;
      if (message.type === "state") session.stateFramesSent += 1;
    }
  }

  private closeConnection(conn: ClientConnection, code?: number, reason?: string): void {
    try {
      if (code !== undefined) {
        if (reason !== undefined) {
          conn.close(code, reason);
        } else {
          conn.close(code);
        }
      } else {
        conn.close();
      }
    } catch (error) {
      this.logger.error("failed to close connection", {
        connectionId: conn.id,
        error: describeError(error),
      });
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

const OMIT_VALUE = Symbol("canonical-omit");
const EXOTIC_VALUE = Symbol("canonical-exotic");
const hasOwnProperty = Object.prototype.hasOwnProperty;

function isOmittedCanonicalValue(value: unknown): boolean {
  if (value === undefined) return true;
  const type = typeof value;
  return type === "function" || type === "symbol";
}

/**
 * Produce a detached canonical-JSON value for a plain JSON input, mirroring
 * `JSON.parse(stableStringify(value))` for normal data. Non-finite numbers
 * become null, -0 becomes 0, undefined/function/symbol object properties are
 * omitted, and exotic values (BigInt, own `toJSON`/`__proto__`) signal the
 * caller to fall back to the exact stringify path.
 */
function normalizeCanonicalJson(value: unknown): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (type === "undefined" || type === "function" || type === "symbol") {
    return OMIT_VALUE;
  }
  if (type === "bigint") return EXOTIC_VALUE;
  if (Array.isArray(value)) {
    const length = value.length;
    const result = new Array<unknown>(length);
    for (let index = 0; index < length; index += 1) {
      const item = normalizeCanonicalJson(value[index]);
      if (item === EXOTIC_VALUE) return EXOTIC_VALUE;
      result[index] = item === OMIT_VALUE ? null : item;
    }
    return result;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      if (key === "__proto__" || key === "toJSON") return EXOTIC_VALUE;
      const normalized = normalizeCanonicalJson(record[key]);
      if (normalized === EXOTIC_VALUE) return EXOTIC_VALUE;
      if (normalized === OMIT_VALUE) continue;
      result[key] = normalized;
    }
    return result;
  }
  return EXOTIC_VALUE;
}

function normalizeComponentValue(value: unknown): unknown {
  const normalized = normalizeCanonicalJson(value);
  if (normalized !== EXOTIC_VALUE) return normalized;
  const json = stableStringify(value);
  if (json === undefined) return OMIT_VALUE;
  return JSON.parse(json) as unknown;
}

function buildNormalizedComponents(
  entries: ReadonlyArray<readonly [ComponentType<any>, unknown]>,
): NormalizedComponentEntry[] {
  const components: NormalizedComponentEntry[] = [];
  for (const [type, value] of entries) {
    const normalized = normalizeComponentValue(value);
    if (normalized === OMIT_VALUE) continue;
    components.push({ name: type.name, value: normalized });
  }
  return components;
}

function canonicalEqualsSlow(previous: unknown, current: unknown): boolean {
  const currentCanonical = stableStringify(current);
  if (currentCanonical === undefined) return false;
  return stableStringify(previous) === currentCanonical;
}

/**
 * Structural equivalent of `stableStringify(previous) === stableStringify(current)`
 * for JSON-normalized `previous` and arbitrary `current`, without allocating output.
 */
function canonicalEqualsJson(previous: unknown, current: unknown): boolean {
  if (current === null) return previous === null;
  const type = typeof current;
  if (type === "string" || type === "boolean") return previous === current;
  if (type === "number") {
    if (!Number.isFinite(current)) return previous === null;
    return typeof previous === "number" && previous === current;
  }
  if (type === "undefined" || type === "function" || type === "symbol") return false;
  if (type === "bigint") return canonicalEqualsSlow(previous, current);
  if (type !== "object") return false;

  if (Array.isArray(current)) {
    if (!Array.isArray(previous) || previous.length !== current.length) return false;
    for (let index = 0; index < current.length; index += 1) {
      const item = current[index];
      if (
        item === undefined ||
        typeof item === "function" ||
        typeof item === "symbol" ||
        (typeof item === "number" && !Number.isFinite(item))
      ) {
        if (previous[index] !== null) return false;
      } else if (!canonicalEqualsJson(previous[index], item)) {
        return false;
      }
    }
    return true;
  }

  if (previous === null || typeof previous !== "object" || Array.isArray(previous)) {
    return false;
  }
  const previousRecord = previous as Record<string, unknown>;
  const currentRecord = current as Record<string, unknown>;
  let matched = 0;
  for (const key in currentRecord) {
    if (!hasOwnProperty.call(currentRecord, key)) continue;
    if (key === "__proto__" || key === "toJSON") {
      return canonicalEqualsSlow(previous, current);
    }
    const value = currentRecord[key];
    if (!hasOwnProperty.call(previousRecord, key)) {
      if (isOmittedCanonicalValue(value)) continue;
      return false;
    }
    if (isOmittedCanonicalValue(value)) continue;
    if (!canonicalEqualsJson(previousRecord[key], value)) return false;
    matched += 1;
  }
  let previousKeyCount = 0;
  for (const key in previousRecord) {
    if (hasOwnProperty.call(previousRecord, key)) previousKeyCount += 1;
  }
  return matched === previousKeyCount;
}

function transformEquals(
  previous: { x: number; y: number; space: string } | undefined,
  current: { readonly x: number; readonly y: number; readonly space: string } | undefined,
): boolean {
  if (previous === undefined) return current === undefined;
  if (current === undefined) return false;
  return previous.x === current.x && previous.y === current.y && previous.space === current.space;
}

function isSnapshotVisibleTo(snapshot: EntitySnapshot, participantKey: string): boolean {
  if (snapshot.transform !== undefined) return true;
  if (snapshot.alwaysReplicatedCount > 0) return true;
  return snapshot.ownerReplicatedCount > 0 && snapshot.ownerKey === participantKey;
}

/** Linear merge of sorted global ids, sorted spatial ids and the optional own id. */
function fillCandidateIds(
  merged: EntityId[],
  globalIds: EntityId[],
  spatialIds: EntityId[] | undefined,
  ownId: EntityId | null,
): void {
  const spatialCount = spatialIds === undefined ? 0 : spatialIds.length;
  let globalIndex = 0;
  let spatialIndex = 0;
  let ownPending = ownId !== null;
  while (globalIndex < globalIds.length || spatialIndex < spatialCount || ownPending) {
    const globalValue = globalIndex < globalIds.length ? globalIds[globalIndex]! : Infinity;
    const spatialValue = spatialIndex < spatialCount ? spatialIds![spatialIndex]! : Infinity;
    const ownValue = ownPending ? ownId! : Infinity;
    let next = globalValue;
    if (spatialValue < next) next = spatialValue;
    if (ownValue < next) next = ownValue;
    if (next === Infinity) break;
    merged.push(next);
    if (globalValue === next) globalIndex += 1;
    if (spatialValue === next) spatialIndex += 1;
    if (ownValue === next) ownPending = false;
  }
}

function sortForJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortForJson);
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      result[key] = sortForJson((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortForJson(value));
}
