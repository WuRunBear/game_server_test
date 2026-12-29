/**
 * Hosts multiple independent WorldHost instances in one process.
 *
 * Each managed world owns its own WorldServer, ticker, auto-save loop and
 * (optional) shared store keyed by worldId. The manager validates the world
 * list up front, creates every host before starting anything, and aggregates
 * start/stop/save failures without hiding secondary errors.
 */
import { AuditLog, isAuditLogLike } from "../core/audit.js";
import { createLogger, createScopedLogger, type Logger } from "../core/logger.js";
import type { WorldStore } from "../persistence/types.js";
import {
  WorldHost,
  type HostParticipantTransferOptions,
  type WorldHostOptions,
} from "./host.js";
import type { TransferReceipt, TransferTargetResolver } from "./transfer.js";
import type { WorldServerOptions } from "./world-server.js";

export interface ManagedWorldEntry {
  worldId: string;
  /** Server options for this world (worldId is supplied by the entry; snapshot is loaded by the host). */
  server: Omit<WorldServerOptions, "worldId" | "snapshot">;
  store?: WorldStore;
  saveIntervalTicks?: number;
  saveOnStop?: boolean;
  maxCatchUpSteps?: number;
  /** Optional per-world audit log override (defaults to the manager's shared audit log). */
  audit?: AuditLog;
  slowTickMs?: number;
  slowTickCooldownMs?: number;
  slowTickTopSystems?: number;
  /** Optional closed-form offline progress applied after restoring a snapshot. */
  offlineProgress?: WorldHostOptions["offlineProgress"];
}

export interface WorldManagerOptions {
  worlds: readonly ManagedWorldEntry[];
  logger?: Logger;
  /** Optional shared audit log across all managed worlds (and default OpsServer audit). */
  audit?: AuditLog;
  /** Optional resolver for transfers targeting worlds hosted outside this manager. */
  transferResolver?: TransferTargetResolver;
}

export interface ManagedWorldStatus {
  worldId: string;
  gameId: string;
  tick: number;
  tickRate: number;
  running: boolean;
  sessions: number;
  connections: number;
  entities: number;
  saves: number;
}

export class WorldManager {
  private readonly hosts: Map<string, WorldHost>;
  /** Shared structured audit log across managed worlds. */
  readonly auditLog: AuditLog;

  private constructor(hosts: Map<string, WorldHost>, auditLog: AuditLog) {
    this.hosts = hosts;
    this.auditLog = auditLog;
  }

  static async create(options: WorldManagerOptions): Promise<WorldManager> {
    if (options === null || typeof options !== "object") {
      throw new Error("WorldManager: options must be an object");
    }
    if (!Array.isArray(options.worlds) || options.worlds.length === 0) {
      throw new Error("WorldManager: options.worlds must be a non-empty array");
    }
    if (options.audit !== undefined && !isAuditLogLike(options.audit)) {
      throw new Error("WorldManager: audit must be an AuditLog");
    }
    if (options.transferResolver !== undefined && typeof options.transferResolver !== "function") {
      throw new Error("WorldManager: transferResolver must be a function when provided");
    }

    const seen = new Set<string>();
    for (const entry of options.worlds) {
      if (entry === null || typeof entry !== "object") {
        throw new Error("WorldManager: each world entry must be an object");
      }
      if (typeof entry.worldId !== "string" || entry.worldId.length === 0) {
        throw new Error("WorldManager: each world entry must have a non-empty string worldId");
      }
      if (seen.has(entry.worldId)) {
        throw new Error(`WorldManager: duplicate worldId "${entry.worldId}"`);
      }
      seen.add(entry.worldId);
      if (entry.server === null || typeof entry.server !== "object") {
        throw new Error(
          `WorldManager: world "${entry.worldId}" must provide a server options object`,
        );
      }
      if (entry.audit !== undefined && !isAuditLogLike(entry.audit)) {
        throw new Error(
          `WorldManager: world "${entry.worldId}" audit must be an AuditLog`,
        );
      }
    }

    const audit =
      options.audit ??
      new AuditLog({
        logger: createScopedLogger(
          "audit",
          options.logger ?? createLogger("world-manager"),
        ),
      });
    const hosts = new Map<string, WorldHost>();
    for (const entry of options.worlds) {
      const logger = options.logger ?? entry.server.logger;
      const host = await WorldHost.create({
        server: {
          ...entry.server,
          worldId: entry.worldId,
          ...(logger !== undefined ? { logger } : {}),
        },
        ...(entry.store !== undefined ? { store: entry.store } : {}),
        ...(entry.saveIntervalTicks !== undefined
          ? { saveIntervalTicks: entry.saveIntervalTicks }
          : {}),
        ...(entry.saveOnStop !== undefined ? { saveOnStop: entry.saveOnStop } : {}),
        ...(entry.maxCatchUpSteps !== undefined
          ? { maxCatchUpSteps: entry.maxCatchUpSteps }
          : {}),
        ...(entry.audit !== undefined ? { audit: entry.audit } : { audit }),
        ...(entry.slowTickMs !== undefined ? { slowTickMs: entry.slowTickMs } : {}),
        ...(entry.slowTickCooldownMs !== undefined
          ? { slowTickCooldownMs: entry.slowTickCooldownMs }
          : {}),
        ...(entry.slowTickTopSystems !== undefined
          ? { slowTickTopSystems: entry.slowTickTopSystems }
          : {}),
        ...(entry.offlineProgress !== undefined
          ? { offlineProgress: entry.offlineProgress }
          : {}),
        ...(logger !== undefined ? { logger } : {}),
      });
      hosts.set(entry.worldId, host);
    }
    const resolveTransferTarget: TransferTargetResolver = (targetWorldId) => {
      const targetHost = hosts.get(targetWorldId);
      if (targetHost !== undefined) {
        const server = targetHost.server;
        return {
          handoff: (payload, handoffOptions) =>
            server.importParticipantTransfer(payload, handoffOptions ?? {}),
        };
      }
      return options.transferResolver?.(targetWorldId);
    };
    for (const host of hosts.values()) {
      host.setTransferResolver(resolveTransferTarget);
    }
    return new WorldManager(hosts, audit);
  }

  get(worldId: string): WorldHost | undefined {
    return this.hosts.get(worldId);
  }

  require(worldId: string): WorldHost {
    const host = this.hosts.get(worldId);
    if (host === undefined) {
      const known = [...this.hosts.keys()];
      throw new Error(
        `WorldManager: unknown world "${worldId}" (known worlds: ${known.length > 0 ? known.join(", ") : "none"})`,
      );
    }
    return host;
  }

  /** Managed world ids in insertion order. */
  get worldIds(): string[] {
    return [...this.hosts.keys()];
  }

  list(): WorldHost[] {
    return [...this.hosts.values()];
  }

  /**
   * Start every world's ticker. If one host fails to start, best-effort stop
   * hosts that were already started by this call and rethrow the error.
   */
  start(): void {
    const started: WorldHost[] = [];
    try {
      for (const host of this.hosts.values()) {
        host.start();
        started.push(host);
      }
    } catch (err) {
      for (const host of started) {
        void host.stop().catch(() => {
          // best effort during failed startup
        });
      }
      throw err;
    }
  }

  /** Stop all worlds, awaiting every host; throws the first rejection after all settle. */
  async stop(): Promise<void> {
    const results = await Promise.allSettled(this.list().map((host) => host.stop()));
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected !== undefined) throw rejected.reason;
  }

  /**
   * Request a cross-world transfer of one participant from `sourceWorldId` to
   * `targetWorldId`. Sibling worlds in this manager are handed off in-process;
   * targets outside the manager use the configured transfer resolver.
   */
  async requestParticipantTransfer(
    sourceWorldId: string,
    participantKey: string,
    targetWorldId: string,
    options: HostParticipantTransferOptions = {},
  ): Promise<TransferReceipt> {
    const sourceHost = this.require(sourceWorldId);
    return sourceHost.requestParticipantTransfer(participantKey, targetWorldId, options);
  }

  /** Save every world now, awaiting all writes; throws the first rejection after all settle. */
  async saveAll(): Promise<void> {
    const results = await Promise.allSettled(this.list().map((host) => host.saveNow()));
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected !== undefined) throw rejected.reason;
  }

  status(): ManagedWorldStatus[] {
    return this.list().map((host) => ({
      worldId: host.worldId,
      gameId: host.gameId,
      tick: host.tick,
      tickRate: host.server.tickRate,
      running: host.running,
      sessions: host.server.listSessions().length,
      connections: host.server.connectionCount,
      entities: host.server.world.entityCount(),
      saves: host.saves,
    }));
  }
}
