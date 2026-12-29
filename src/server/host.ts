/**
 * WorldHost: runs one WorldServer over real time and persists world snapshots.
 *
 * Responsibilities:
 * - Load an existing snapshot on startup (or create a fresh world).
 * - Drive WorldServer.step() from a fixed-rate, drift-compensated ticker.
 * - Auto-save every N ticks and support explicit saves / graceful stop.
 *   All saves are single-flight: at most one snapshot write is in flight per
 *   host, and triggers arriving during a write (interval ticks and explicit
 *   saveNow() calls) coalesce into at most one pending follow-up serialized
 *   from the latest world state once the current write settles. The tick loop
 *   never awaits the write.
 *
 * Persistence failures never crash the tick loop; explicit saveNow()/stop()
 * reject so callers can react. Save status (last tick/duration, in-flight,
 * pending, counters, bounded last error) is exposed via `getSaveStatus()`.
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
import type { RuntimeConfig, RuntimeConfigPatch } from "./runtime-config.js";
import { FixedTicker } from "./ticker.js";
import {
  TransferError,
  type ParticipantTransferRequestOptions,
  type TransferHandoff,
  type TransferReceipt,
  type TransferTargetResolver,
} from "./transfer.js";
import {
  WorldServer,
  type BandwidthTotals,
  type WorldServerOptions,
} from "./world-server.js";

export interface HostParticipantTransferOptions extends ParticipantTransferRequestOptions {
  /** Explicit destination handoff; overrides the configured resolver. */
  handoff?: TransferHandoff;
  /** WebSocket close code used on the source connection (default 4002). */
  closeCode?: number;
  /** WebSocket close reason used on the source connection (default "transferred"). */
  closeReason?: string;
}

export interface WorldHostSaveStatus {
  /** Tick of the most recent successful snapshot, or null before any save. */
  lastSaveTick: number | null;
  /** Wall-clock duration of the most recent save attempt in ms, or null before any save. */
  lastSaveDurationMs: number | null;
  /** True while a store.save() is executing. */
  inFlight: boolean;
  /** True when triggers arrived during the in-flight write and coalesced into one follow-up. */
  pending: boolean;
  /** Successful saves initiated by this host. */
  saves: number;
  /** Failed save attempts (auto or explicit) since host creation. */
  failedSaves: number;
  /** Bounded error message from the most recent failed attempt; cleared on success. */
  lastError: string | null;
}

export interface WorldHostMetrics {
  worldId: string;
  gameId: string;
  tick: number;
  tickRate: number;
  systemTimings: SystemTimingSnapshot[];
  tickTiming: TickTimingSummary;
  saveStatus: WorldHostSaveStatus;
  bandwidth: BandwidthTotals;
  runtimeConfig: RuntimeConfig;
}

interface SaveWaiter {
  resolve(): void;
  reject(error: unknown): void;
}

interface SaveCycleMeta {
  auto: boolean;
}

function formatBoundedSaveError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  const limit = 300;
  return singleLine.length > limit ? `${singleLine.slice(0, limit)}...` : singleLine;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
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
  /** Optional cross-world transfer target resolver (local manager or remote shards). */
  transferResolver?: TransferTargetResolver;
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
  private transferResolver: TransferTargetResolver | undefined;
  private afterStepHook: ((server: WorldServer) => void) | undefined;
  private readonly ticker: FixedTicker;
  private saveCount = 0;
  private failedSaveCount = 0;
  private lastSaveTick: number | null = null;
  private lastSaveDurationMs: number | null = null;
  private lastSaveError: string | null = null;
  /** True while a save cycle (build + store.save) is in flight. */
  private saveInFlight = false;
  /** Active save cycle promise (always settles, never rejects). */
  private activeSavePromise: Promise<void> | null = null;
  /** Coalesced follow-up requested by interval triggers or saveNow while busy. */
  private savePending = false;
  private pendingAuto = false;
  private pendingWaiters: SaveWaiter[] = [];
  /** Set by stop(); suppresses new auto-saves and coalesced follow-ups. */
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  private constructor(options: WorldHostOptions, server: WorldServer, logger: Logger) {
    this.server = server;
    this.store = options.store;
    this.worldId = options.server.worldId;
    this.gameId = server.game.id;
    this.auditLog = server.auditLog;
    this.logger = logger;
    this.saveIntervalTicks = options.saveIntervalTicks ?? 0;
    this.saveOnStop = options.saveOnStop ?? true;
    this.transferResolver = options.transferResolver;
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
    if (options.transferResolver !== undefined && typeof options.transferResolver !== "function") {
      throw new Error("WorldHost.create: transferResolver must be a function when provided");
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

  /** Current save coordination state and bounded counters (no sensitive data). */
  getSaveStatus(): WorldHostSaveStatus {
    return {
      lastSaveTick: this.lastSaveTick,
      lastSaveDurationMs: this.lastSaveDurationMs,
      inFlight: this.saveInFlight,
      pending: this.savePending,
      saves: this.saveCount,
      failedSaves: this.failedSaveCount,
      lastError: this.lastSaveError,
    };
  }

  get saveStatus(): WorldHostSaveStatus {
    return this.getSaveStatus();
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
      saveStatus: this.getSaveStatus(),
      bandwidth: metrics.bandwidth,
      runtimeConfig: metrics.runtimeConfig,
    };
  }

  /** Current hot-reloadable runtime configuration snapshot. */
  getRuntimeConfig(): RuntimeConfig {
    return this.server.getRuntimeConfig();
  }

  /**
   * Validate and apply a partial hot runtime configuration update (atomic;
   * invalid values throw and leave the old config in place).
   */
  reloadConfig(patch: RuntimeConfigPatch): RuntimeConfig {
    return this.server.updateRuntimeConfig(patch);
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
   * Replace or clear the cross-world transfer target resolver. Used by
   * `WorldManager` to route to sibling worlds and by the entrypoint for remote
   * shards.
   */
  setTransferResolver(resolver: TransferTargetResolver | undefined): void {
    if (resolver !== undefined && typeof resolver !== "function") {
      throw new Error("WorldHost.setTransferResolver: resolver must be a function or undefined");
    }
    this.transferResolver = resolver;
  }

  /**
   * Request a game-agnostic cross-world transfer of one participant. The
   * destination is resolved through the configured transfer resolver unless an
   * explicit `handoff` option is supplied.
   */
  async requestParticipantTransfer(
    participantKey: string,
    targetWorldId: string,
    options: HostParticipantTransferOptions = {},
  ): Promise<TransferReceipt> {
    if (options === null || typeof options !== "object") {
      throw new TransferError("invalid_payload", "transfer options must be an object");
    }
    let handoff = options.handoff;
    let resolvedEndpoint: string | undefined;
    if (handoff === undefined) {
      const target = this.transferResolver?.(targetWorldId);
      if (target === undefined) {
        throw new TransferError(
          "target_unavailable",
          `no transfer route configured for target world "${targetWorldId}"`,
        );
      }
      handoff = target.handoff;
      resolvedEndpoint = target.endpoint;
    }
    const endpoint = options.endpoint ?? resolvedEndpoint;
    return this.server.requestParticipantTransfer(participantKey, targetWorldId, handoff, {
      ...(options.ttlTicks !== undefined ? { ttlTicks: options.ttlTicks } : {}),
      ...(endpoint !== undefined ? { endpoint } : {}),
      ...(options.closeCode !== undefined ? { closeCode: options.closeCode } : {}),
      ...(options.closeReason !== undefined ? { closeReason: options.closeReason } : {}),
    });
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
   * Stop the ticker, wait for any in-flight save, and flush persistence.
   *
   * All saves are single-flight. A coalesced pending save that arrived while
   * an in-flight write was running is waited for: with `saveOnStop` enabled it
   * is superseded by one final save covering the latest state; with
   * `saveOnStop` disabled the pending coalesced save is executed once. Save
   * failures reject stop() when the final save fails.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.ticker.stop();
    if (this.stopPromise !== null) return this.stopPromise;
    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  }

  private async stopInternal(): Promise<void> {
    let didFinalFlush = false;
    for (;;) {
      while (this.activeSavePromise !== null) {
        const active = this.activeSavePromise;
        // Active cycles resolve even on failure; failure is recorded/logged/rejected
        // to explicit waiters inside the cycle.
        await active;
      }

      const pendingWaiters = this.pendingWaiters.splice(0);
      const hadPending = this.savePending;
      const pendingWasAuto = this.pendingAuto;
      this.savePending = false;
      this.pendingAuto = false;

      if (this.store === undefined) return;

      if (!didFinalFlush && this.saveOnStop) {
        // Final flush covers latest state and supersedes any pending auto-save.
        didFinalFlush = true;
        await this.runExclusiveSave(pendingWaiters, { auto: false });
        continue;
      }
      if (hadPending || pendingWaiters.length > 0) {
        // No final flush requested (or a saveNow() arrived during the final
        // flush): execute/await the coalesced pending save once.
        try {
          await this.runExclusiveSave(pendingWaiters, { auto: pendingWasAuto });
        } catch (error) {
          if (!pendingWasAuto) throw error;
          // Auto pending failures were already logged by runExclusiveSave.
        }
        continue;
      }
      return;
    }
  }

  /** Build and persist a snapshot now. Resolves after the store has written it. */
  saveNow(): Promise<void> {
    if (!this.store) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter: SaveWaiter = { resolve, reject };
      if (!this.saveInFlight) {
        const cycle = this.startSaveCycle([waiter], { auto: false });
        // The waiter promise carries the rejection; swallow the internal cycle
        // rejection so it never becomes an unhandled rejection.
        void cycle.catch(() => {});
        return;
      }
      // Single-flight: coalesce behind the in-flight write. All callers waiting
      // on this coalesced follow-up resolve/reject together.
      this.savePending = true;
      this.pendingWaiters.push(waiter);
    });
  }

  private onAutoSaveInterval(): void {
    if (this.stopping || this.store === undefined) return;
    if (this.saveInFlight) {
      // Coalesce multiple triggers behind the current write. Do not build a
      // snapshot here: the follow-up serializes the latest state when it starts.
      this.savePending = true;
      this.pendingAuto = true;
      return;
    }
    const cycle = this.startSaveCycle([], { auto: true });
    void cycle.catch(() => {});
  }

  /**
   * Run one exclusive save cycle. Validation/encoding/writes are deferred to
   * the store task; this only builds the snapshot synchronously when the cycle
   * starts (documented full-snapshot tradeoff) and schedules the async write.
   * The returned promise rejects on failure for callers that need it, while
   * the internal active cycle promise always resolves after finalization.
   */
  private startSaveCycle(waiters: SaveWaiter[], meta: SaveCycleMeta): Promise<void> {
    const store = this.store;
    if (store === undefined) {
      for (const waiter of waiters) waiter.resolve();
      return Promise.resolve();
    }
    this.saveInFlight = true;
    const startedAt = nowMs();
    let snapshotTick: number | null = null;
    let writePromise: Promise<void>;

    try {
      const gameState = this.server.game.saveState?.(this.server.world);
      const snapshot = serializeWorld(this.server.world, {
        worldId: this.worldId,
        gameId: this.gameId,
        ...(gameState !== undefined ? { gameState } : {}),
      });
      snapshotTick = snapshot.tick;
      writePromise = Promise.resolve(store.save(snapshot));
    } catch (error) {
      writePromise = Promise.reject(error);
    }

    const settled = writePromise.then(
      () => {
        this.saveCount += 1;
        this.lastSaveTick = snapshotTick;
        this.lastSaveDurationMs = Math.max(0, nowMs() - startedAt);
        this.lastSaveError = null;
      },
      (error: unknown) => {
        this.failedSaveCount += 1;
        this.lastSaveDurationMs = Math.max(0, nowMs() - startedAt);
        this.lastSaveError = formatBoundedSaveError(error);
        if (meta.auto) {
          this.logger.error("auto-save failed", {
            worldId: this.worldId,
            tick: this.server.tick,
            error: error instanceof Error ? (error.stack ?? error.message) : String(error),
          });
        }
        throw error;
      },
    );

    const finalized = settled.then(
      () => {
        this.finishSaveCycle();
        for (const waiter of waiters) waiter.resolve();
      },
      (error: unknown) => {
        this.finishSaveCycle();
        for (const waiter of waiters) waiter.reject(error);
        throw error;
      },
    );
    this.activeSavePromise = finalized.then(
      () => undefined,
      () => undefined,
    );
    return finalized;
  }

  private finishSaveCycle(): void {
    this.saveInFlight = false;
    this.activeSavePromise = null;
    if (this.savePending && !this.stopping) {
      const waiters = this.pendingWaiters.splice(0);
      const auto = this.pendingAuto;
      this.savePending = false;
      this.pendingAuto = false;
      const cycle = this.startSaveCycle(waiters, { auto });
      void cycle.catch(() => {});
    }
  }

  private runExclusiveSave(waiters: SaveWaiter[], meta: SaveCycleMeta): Promise<void> {
    if (this.store === undefined) {
      for (const waiter of waiters) waiter.resolve();
      return Promise.resolve();
    }
    return this.startSaveCycle(waiters, meta);
  }
}
