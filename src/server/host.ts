/**
 * WorldHost: runs one WorldServer over real time and persists world snapshots.
 *
 * Responsibilities:
 * - Load an existing snapshot on startup (or create a fresh world).
 * - Drive WorldServer.step() from a fixed-rate, drift-compensated ticker.
 * - Auto-save every N ticks and support explicit saves / graceful stop.
 *   Auto-saves are coalesced: at most one automatic save is in flight, and
 *   interval triggers during that write collapse into a single follow-up save
 *   serialized from the latest world state once the current write settles.
 *
 * Persistence failures never crash the tick loop; explicit saveNow()/stop()
 * reject so callers can react.
 */
import { AuditLog, isAuditLogLike } from "../core/audit.js";
import { createLogger, createScopedLogger, type Logger } from "../core/logger.js";
import type {
  SystemTimingSnapshot,
  TickTimingSummary,
} from "../core/observability.js";
import {
  serializeWorld,
  validateSnapshot,
} from "../persistence/snapshot.js";
import type { WorldSnapshot, WorldStore } from "../persistence/types.js";
import { FixedTicker } from "./ticker.js";
import { WorldServer, type WorldServerOptions } from "./world-server.js";

export interface WorldHostMetrics {
  worldId: string;
  gameId: string;
  tick: number;
  tickRate: number;
  systemTimings: SystemTimingSnapshot[];
  tickTiming: TickTimingSummary;
}

export interface WorldHostOptions {
  /** Server options; the snapshot is loaded by the host from the store. */
  server: Omit<WorldServerOptions, "snapshot">;
  /** Durable (or in-memory) snapshot storage. Without it, saves are no-ops. */
  store?: WorldStore;
  /** Auto-save interval in ticks; 0 / undefined disables auto-save. */
  saveIntervalTicks?: number;
  /** Save once more on stop() when a store is configured (default true). */
  saveOnStop?: boolean;
  logger?: Logger;
  /** Max synchronous catch-up steps per ticker wake-up (default 5). */
  maxCatchUpSteps?: number;
  /**
   * Optional game-agnostic observer hook invoked after every successful
   * `WorldServer.step()` (before auto-save scheduling). Intended for
   * diagnostics/tracing; hook errors are logged and never propagate into the
   * tick loop or interrupt stepping/saving.
   */
  onAfterStep?: (server: WorldServer) => void;
  /** Slow-tick warning threshold in ms; overrides server option/env (SLOW_TICK_MS, default 50). */
  slowTickMs?: number;
  /** Cooldown between slow-tick warnings in ms; overrides server option/env (default 5000). */
  slowTickCooldownMs?: number;
  /** Max slow systems included in a slow-tick warning; overrides server option/env (default 5). */
  slowTickTopSystems?: number;
  /** Optional shared audit log; defaults to server.audit or a bounded "audit"-scoped log. */
  audit?: AuditLog;
  /**
   * Optional closed-form offline progress applied after a stored snapshot is
   * restored. Disabled by default; supplying an object enables it unless
   * `enabled` is false. Requires a snapshot loaded from `store`.
   */
  offlineProgress?:
    | false
    | {
        /** Default true when an object is supplied. */
        enabled?: boolean;
        /** Maximum wall-clock ms applied; default 24h = 86_400_000; finite >= 0. */
        maxOfflineMs?: number;
        /** Wall clock source (default Date.now); must return finite ms. */
        now?: () => number;
      };
}

const DEFAULT_MAX_OFFLINE_MS = 86_400_000;

interface ResolvedOfflineProgress {
  readonly maxOfflineMs: number;
  readonly now: () => number;
}

function resolveOfflineProgress(
  raw: WorldHostOptions["offlineProgress"],
): ResolvedOfflineProgress | null {
  if (raw === undefined || raw === false) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `WorldHost.create: offlineProgress must be false or an object, got ${String(raw)}`,
    );
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") {
    throw new Error(
      `WorldHost.create: offlineProgress.enabled must be a boolean, got ${String(enabled)}`,
    );
  }
  const maxOfflineMs = raw.maxOfflineMs === undefined ? DEFAULT_MAX_OFFLINE_MS : raw.maxOfflineMs;
  if (typeof maxOfflineMs !== "number" || !Number.isFinite(maxOfflineMs) || maxOfflineMs < 0) {
    throw new Error(
      `WorldHost.create: offlineProgress.maxOfflineMs must be a finite number >= 0, got ${String(maxOfflineMs)}`,
    );
  }
  const now = raw.now === undefined ? Date.now : raw.now;
  if (typeof now !== "function") {
    throw new Error("WorldHost.create: offlineProgress.now must be a function");
  }
  if (!enabled) return null;
  return { maxOfflineMs, now };
}

export class WorldHost {
  readonly server: WorldServer;
  readonly store?: WorldStore;
  readonly worldId: string;
  readonly gameId: string;
  /** Shared structured audit log used by the server and (by default) OpsServer. */
  readonly auditLog: AuditLog;

  private readonly logger: Logger;
  private readonly saveIntervalTicks: number;
  private readonly saveOnStop: boolean;
  private afterStepHook: ((server: WorldServer) => void) | undefined;
  private readonly ticker: FixedTicker;
  private readonly inFlightSaves = new Set<Promise<void>>();
  private saveCount = 0;
  /** True while the automatic (interval-triggered) save chain is in flight. */
  private autoSaveInFlight = false;
  /** True when one or more intervals fired while an auto-save was in flight. */
  private autoSavePending = false;
  /** Set by stop(); suppresses new auto-saves and coalesced follow-ups. */
  private stopping = false;

  private constructor(options: WorldHostOptions, server: WorldServer, logger: Logger) {
    this.server = server;
    this.store = options.store;
    this.worldId = options.server.worldId;
    this.gameId = server.game.id;
    this.auditLog = server.auditLog;
    this.logger = logger;
    this.saveIntervalTicks = options.saveIntervalTicks ?? 0;
    this.saveOnStop = options.saveOnStop ?? true;
    this.afterStepHook = options.onAfterStep;
    this.ticker = new FixedTicker({
      tickRate: server.tickRate,
      logger,
      ...(options.maxCatchUpSteps !== undefined ? { maxCatchUpSteps: options.maxCatchUpSteps } : {}),
    });
  }

  /**
   * Create a host. Loads the stored snapshot when present (validated against
   * worldId/gameId); corrupt or mismatched snapshots throw instead of being
   * silently replaced.
   */
  static async create(options: WorldHostOptions): Promise<WorldHost> {
    if (options === null || typeof options !== "object" || options.server === null || typeof options.server !== "object") {
      throw new Error("WorldHost.create: options.server is required");
    }
    const saveIntervalTicks = options.saveIntervalTicks ?? 0;
    if (!Number.isInteger(saveIntervalTicks) || saveIntervalTicks < 0) {
      throw new Error(
        `WorldHost.create: saveIntervalTicks must be a non-negative integer, got ${String(saveIntervalTicks)}`,
      );
    }
    if (options.onAfterStep !== undefined && typeof options.onAfterStep !== "function") {
      throw new Error(
        `WorldHost.create: onAfterStep must be a function, got ${String(options.onAfterStep)}`,
      );
    }
    if (options.audit !== undefined && !isAuditLogLike(options.audit)) {
      throw new Error("WorldHost.create: audit must be an AuditLog");
    }
    if (options.server.audit !== undefined && !isAuditLogLike(options.server.audit)) {
      throw new Error("WorldHost.create: server.audit must be an AuditLog");
    }
    const logger = options.logger ?? options.server.logger ?? createLogger("world-host");
    const worldId = options.server.worldId;
    const gameId = options.server.game?.id;
    const offlineProgress = resolveOfflineProgress(options.offlineProgress);

    let snapshot: WorldSnapshot | null = null;
    if (options.store) {
      const loaded = await options.store.load(worldId);
      if (loaded !== null) {
        // Validate expected identity here so callers get a clear fail-fast error
        // before any ticker or network layer starts.
        snapshot = validateSnapshot(loaded, { worldId, gameId });
      }
    }

    const audit =
      options.audit ??
      options.server.audit ??
      new AuditLog({ logger: createScopedLogger("audit", logger) });
    const server = new WorldServer({
      ...options.server,
      snapshot,
      logger,
      audit,
      ...(options.slowTickMs !== undefined ? { slowTickMs: options.slowTickMs } : {}),
      ...(options.slowTickCooldownMs !== undefined
        ? { slowTickCooldownMs: options.slowTickCooldownMs }
        : {}),
      ...(options.slowTickTopSystems !== undefined
        ? { slowTickTopSystems: options.slowTickTopSystems }
        : {}),
    });

    // Offline progress only applies when a stored snapshot was restored and
    // offlineProgress is enabled. The hook runs after WorldServer restored
    // entities/gameState and before the ticker starts.
    if (snapshot !== null && offlineProgress !== null) {
      const nowMs = offlineProgress.now();
      if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
        throw new Error(
          `WorldHost.create: offlineProgress.now() must return a finite number, got ${String(nowMs)}`,
        );
      }
      const elapsedMs = Math.max(0, nowMs - snapshot.savedAt);
      const appliedMs = Math.min(elapsedMs, offlineProgress.maxOfflineMs);
      const tickRate = server.tickRate;
      const elapsedTicks = Math.floor(appliedMs / (1000 / tickRate));
      if (elapsedTicks > 0) {
        const fromTick = server.world.tick;
        const toTick = fromTick + elapsedTicks;
        server.world.setTick(toTick);
        server.game.advanceOffline?.(server.world, {
          fromTick,
          toTick,
          elapsedTicks,
          elapsedMs,
          appliedMs,
          tickRate,
        });
        if (elapsedMs > offlineProgress.maxOfflineMs) {
          logger.warn("offline progress capped", {
            worldId,
            fromTick,
            toTick,
            elapsedTicks,
            elapsedMs,
            appliedMs,
            maxOfflineMs: offlineProgress.maxOfflineMs,
          });
        } else {
          logger.info("offline progress applied", {
            worldId,
            fromTick,
            toTick,
            elapsedTicks,
            elapsedMs,
            appliedMs,
          });
        }
      }
    }

    return new WorldHost(options, server, logger);
  }

  get tick(): number {
    return this.server.tick;
  }

  get running(): boolean {
    return this.ticker.isRunning;
  }

  /** Number of successful snapshot writes initiated by this host. */
  get saves(): number {
    return this.saveCount;
  }

  /** Status/metrics snapshot including bounded system/tick timing fields. */
  getMetrics(): WorldHostMetrics {
    const metrics = this.server.getMetrics();
    return {
      worldId: this.worldId,
      gameId: this.gameId,
      tick: metrics.tick,
      tickRate: metrics.tickRate,
      systemTimings: metrics.systemTimings,
      tickTiming: metrics.tickTiming,
    };
  }

  get metrics(): WorldHostMetrics {
    return this.getMetrics();
  }

  get systemTimings(): SystemTimingSnapshot[] {
    return this.server.systemTimings;
  }

  get tickTiming(): TickTimingSummary {
    return this.server.tickTiming;
  }

  /**
   * Replace or clear the post-step observer hook. The hook runs after each
   * successful `server.step()` and its errors are logged non-fatally.
   */
  setAfterStepHook(hook: ((server: WorldServer) => void) | undefined): void {
    if (hook !== undefined && typeof hook !== "function") {
      throw new Error(
        `WorldHost.setAfterStepHook: hook must be a function or undefined, got ${String(hook)}`,
      );
    }
    this.afterStepHook = hook;
  }

  /** Advance the world by exactly one tick (used by tests, bots and the ticker). */
  step(): void {
    this.server.step();
    this.runAfterStepHook();
    if (
      this.store !== undefined &&
      this.saveIntervalTicks > 0 &&
      this.server.tick % this.saveIntervalTicks === 0
    ) {
      this.onAutoSaveInterval();
    }
  }

  private runAfterStepHook(): void {
    const hook = this.afterStepHook;
    if (hook === undefined) return;
    try {
      hook(this.server);
    } catch (err) {
      this.logger.error("step hook failed", {
        worldId: this.worldId,
        tick: this.server.tick,
        error: err instanceof Error ? err.stack : String(err),
      });
    }
  }

  /** Start the fixed-rate ticker. Throws when already running. */
  start(): void {
    if (this.ticker.isRunning) throw new Error("WorldHost: already running");
    this.ticker.start(() => {
      try {
        this.step();
      } catch (err) {
        this.logger.error("tick failed", {
          worldId: this.worldId,
          error: err instanceof Error ? err.stack : String(err),
        });
      }
    });
  }

  /**
   * Stop the ticker, wait for in-flight saves and (by default) flush a final
   * snapshot when a store is configured. Save failures reject.
   *
   * stop() suppresses the coalescing follow-up: a pending coalesced auto-save
   * is not started separately because (when saveOnStop is enabled) the final
   * saveNow() snapshot covers the latest state. With saveOnStop disabled, a
   * pending coalesced auto-save is intentionally dropped on stop.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.autoSavePending = false;
    this.ticker.stop();
    await Promise.allSettled([...this.inFlightSaves]);
    if (this.store && this.saveOnStop) {
      await this.saveNow();
    }
  }

  /** Build and persist a snapshot now. Resolves after the store has written it. */
  saveNow(): Promise<void> {
    if (!this.store) return Promise.resolve();
    return this.track(this.buildSnapshotAndSave());
  }

  private onAutoSaveInterval(): void {
    if (this.stopping) return;
    if (this.autoSaveInFlight) {
      // Coalesce multiple interval triggers behind the current write. Do not
      // build a snapshot here: the follow-up serializes the latest state when
      // it actually starts.
      this.autoSavePending = true;
      return;
    }
    this.startAutoSave();
  }

  /**
   * Start one automatic save. Snapshot building is synchronous on the current
   * tick; store.save may settle later. Failures are logged via the auto-save
   * path and still release the in-flight slot so a pending follow-up runs.
   */
  private startAutoSave(): void {
    if (!this.store || this.stopping) return;
    this.autoSaveInFlight = true;

    let write: Promise<void>;
    try {
      write = this.buildSnapshotAndSave();
    } catch (err) {
      // Route synchronous snapshot/store errors through the same non-fatal
      // auto-save path so in-flight/pending state is always released.
      write = Promise.reject(err);
    }

    const save = write
      .catch((err: unknown) => {
        this.logger.error("auto-save failed", {
          worldId: this.worldId,
          tick: this.server.tick,
          error: err instanceof Error ? err.stack : String(err),
        });
      })
      .then(() => {
        this.autoSaveInFlight = false;
        if (!this.autoSavePending) return;
        this.autoSavePending = false;
        if (!this.stopping) {
          // All interval triggers during the in-flight write coalesce into
          // this one follow-up, built from the world as it is now.
          this.startAutoSave();
        }
      });
    this.track(save);
  }

  private buildSnapshotAndSave(): Promise<void> {
    const store = this.store;
    if (!store) return Promise.resolve();
    const gameState = this.server.game.saveState?.(this.server.world);
    const snapshot = serializeWorld(this.server.world, {
      worldId: this.worldId,
      gameId: this.gameId,
      ...(gameState !== undefined ? { gameState } : {}),
    });
    const write = store.save(snapshot).then(() => {
      this.saveCount += 1;
    });
    return write;
  }

  private track(promise: Promise<void>): Promise<void> {
    this.inFlightSaves.add(promise);
    promise.then(
      () => {
        this.inFlightSaves.delete(promise);
      },
      () => {
        this.inFlightSaves.delete(promise);
      },
    );
    return promise;
  }
}
