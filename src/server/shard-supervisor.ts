/**
 * Multi-process shard supervisor.
 *
 * Spawns one worker process per configured shard (each worker runs the normal
 * world server for a disjoint subset of worlds on its own internal port and
 * optional loopback ops port), waits for every worker to become healthy before
 * starting the public `ShardRouter`, restarts workers that exit unexpectedly
 * with bounded exponential backoff, and forwards SIGTERM on shutdown so
 * workers can flush final snapshots.
 *
 * Game-agnostic: workers are arbitrary commands receiving an environment map;
 * `scripts/serve-shards.ts` maps the deployment env vars onto this class.
 */
import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { connect as netConnect } from "node:net";
import { createLogger, type Logger } from "../core/logger.js";
import {
  ShardRouter,
  type ShardRouterAddress,
  type ShardRouterShard,
  type ShardRuntimeStatus,
} from "./shard-router.js";

export type ShardWorkerState =
  | "starting"
  | "ready"
  | "restarting"
  | "failed"
  | "stopping"
  | "stopped";

export interface ShardWorkerSpec {
  shardId: string;
  worlds: readonly string[];
  /** Upstream worker WebSocket bind host (default "127.0.0.1"). */
  host?: string;
  /** Upstream worker WebSocket port (1..65535). */
  port: number;
  /** Optional loopback ops health port. */
  opsHost?: string;
  opsPort?: number;
  /** Extra environment variables merged over the supervisor base env for this worker. */
  env: Record<string, string>;
}

export interface ShardSupervisorPublicOptions {
  host: string;
  port: number;
  pathPrefix?: string;
  defaultWorldId?: string;
  maxBufferedBytes?: number;
  connectTimeoutMs?: number;
}

export interface ShardSupervisorRestartPolicy {
  /** Initial restart delay in ms (default 200). */
  initialDelayMs?: number;
  /** Maximum restart delay in ms (default 5000). */
  maxDelayMs?: number;
  /** Maximum consecutive failures before a shard is marked failed and left stopped (default 5). */
  maxRestarts?: number;
  /** Time a restarted worker must stay ready before resetting the consecutive failure counter (default 10000). */
  resetAfterMs?: number;
}

export interface ShardSupervisorOptions {
  shards: readonly ShardWorkerSpec[];
  public: ShardSupervisorPublicOptions;
  worker: { command: string; args: readonly string[]; cwd?: string };
  /** Base env for spawned workers; defaults to process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  logger?: Logger;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
  restartPolicy?: ShardSupervisorRestartPolicy;
  shutdownGraceMs?: number;
  spawnImpl?: typeof spawnProcess;
  fetchImpl?: typeof fetch;
}

export interface ShardWorkerStatus {
  shardId: string;
  worlds: string[];
  host: string;
  port: number;
  opsHost: string | null;
  opsPort: number | null;
  state: ShardWorkerState;
  pid: number | null;
  restarts: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastExit: { code: number | null; signal: NodeJS.Signals | null; at: number } | null;
  lastReadyAt: number | null;
}

export interface ShardSupervisorStatus {
  ready: boolean;
  stopping: boolean;
  startedAt: number;
  shards: ShardWorkerStatus[];
  router: ShardRuntimeStatus;
}

interface ResolvedRestartPolicy {
  initialDelayMs: number;
  maxDelayMs: number;
  maxRestarts: number;
  resetAfterMs: number;
}

interface WorkerRecord {
  readonly spec: ResolvedWorkerSpec;
  state: ShardWorkerState;
  child: ChildProcess | null;
  pid: number | null;
  restarts: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastExit: ShardWorkerStatus["lastExit"];
  lastReadyAt: number | null;
  restartTimer: NodeJS.Timeout | null;
  resetTimer: NodeJS.Timeout | null;
  generation: number;
  exitWaiters: Array<() => void>;
}

interface ResolvedWorkerSpec {
  shardId: string;
  worlds: readonly string[];
  host: string;
  port: number;
  opsHost: string | undefined;
  opsPort: number | undefined;
  env: Record<string, string>;
}

const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_READY_POLL_INTERVAL_MS = 40;
const DEFAULT_SHUTDOWN_GRACE_MS = 30_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // best effort
      }
      resolve(ok);
    };
    const socket = netConnect({ host, port });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function isLogLevel(value: unknown): value is "debug" | "info" | "warn" | "error" {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

export class ShardSupervisor {
  private readonly records: Map<string, WorkerRecord>;
  private readonly shardOrder: string[];
  private readonly router: ShardRouter;
  private readonly logger: Logger;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;
  private readonly restartPolicy: ResolvedRestartPolicy;
  private readonly shutdownGraceMs: number;
  private readonly spawnImpl: typeof spawnProcess;
  private readonly fetchImpl: typeof fetch;
  private readonly workerCommand: string;
  private readonly workerArgs: readonly string[];
  private readonly workerCwd: string | undefined;

  private started = false;
  private ready = false;
  private stopping = false;
  private startedAt = 0;
  private stopPromise: Promise<void> | null = null;

  constructor(options: ShardSupervisorOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("ShardSupervisor: options must be an object");
    }
    if (!Array.isArray(options.shards) || options.shards.length === 0) {
      throw new Error("ShardSupervisor: shards must be a non-empty array");
    }
    if (options.public === null || typeof options.public !== "object") {
      throw new Error("ShardSupervisor: public options are required");
    }
    if (
      options.public.port === undefined ||
      options.worker === null ||
      typeof options.worker !== "object" ||
      typeof options.worker.command !== "string" ||
      options.worker.command.length === 0 ||
      !Array.isArray(options.worker.args)
    ) {
      throw new Error("ShardSupervisor: worker.command and worker.args are required");
    }
    const logger = options.logger ?? createLogger("shard-supervisor");
    const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    if (!Number.isInteger(readyTimeoutMs) || readyTimeoutMs < 1) {
      throw new Error("ShardSupervisor: readyTimeoutMs must be a positive integer");
    }
    const readyPollIntervalMs = options.readyPollIntervalMs ?? DEFAULT_READY_POLL_INTERVAL_MS;
    if (!Number.isInteger(readyPollIntervalMs) || readyPollIntervalMs < 1) {
      throw new Error("ShardSupervisor: readyPollIntervalMs must be a positive integer");
    }
    const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    if (!Number.isInteger(shutdownGraceMs) || shutdownGraceMs < 0) {
      throw new Error("ShardSupervisor: shutdownGraceMs must be a non-negative integer");
    }
    const rawPolicy = options.restartPolicy ?? {};
    const initialDelayMs = rawPolicy.initialDelayMs ?? 200;
    const maxDelayMs = rawPolicy.maxDelayMs ?? 5000;
    const maxRestarts = rawPolicy.maxRestarts ?? 5;
    const resetAfterMs = rawPolicy.resetAfterMs ?? 10_000;
    for (const [name, value, min] of [
      ["initialDelayMs", initialDelayMs, 0],
      ["maxDelayMs", maxDelayMs, 0],
      ["maxRestarts", maxRestarts, 0],
      ["resetAfterMs", resetAfterMs, 1],
    ] as const) {
      if (!Number.isInteger(value) || value < min) {
        throw new Error(
          `ShardSupervisor: restartPolicy.${name} must be an integer >= ${min}, got ${String(value)}`,
        );
      }
    }
    if (maxDelayMs < initialDelayMs) {
      throw new Error("ShardSupervisor: restartPolicy.maxDelayMs must be >= initialDelayMs");
    }
    if (options.spawnImpl !== undefined && typeof options.spawnImpl !== "function") {
      throw new Error("ShardSupervisor: spawnImpl must be a function when provided");
    }
    if (options.fetchImpl !== undefined && typeof options.fetchImpl !== "function") {
      throw new Error("ShardSupervisor: fetchImpl must be a function when provided");
    }

    const records = new Map<string, WorkerRecord>();
    const order: string[] = [];
    const routerShards: ShardRouterShard[] = [];
    for (const raw of options.shards) {
      if (raw === null || typeof raw !== "object") {
        throw new Error("ShardSupervisor: each shard must be an object");
      }
      if (typeof raw.shardId !== "string" || raw.shardId.length === 0) {
        throw new Error("ShardSupervisor: each shard must have a non-empty shardId");
      }
      if (records.has(raw.shardId)) {
        throw new Error(`ShardSupervisor: duplicate shardId "${raw.shardId}"`);
      }
      if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
        throw new Error(
          `ShardSupervisor: shard "${raw.shardId}" port must be an integer in [1, 65535]`,
        );
      }
      if (
        raw.opsPort !== undefined &&
        (!Number.isInteger(raw.opsPort) || raw.opsPort < 1 || raw.opsPort > 65535)
      ) {
        throw new Error(
          `ShardSupervisor: shard "${raw.shardId}" opsPort must be an integer in [1, 65535]`,
        );
      }
      const host = raw.host ?? "127.0.0.1";
      if (typeof host !== "string" || host.length === 0) {
        throw new Error(`ShardSupervisor: shard "${raw.shardId}" host must be non-empty`);
      }
      if (!Array.isArray(raw.worlds) || raw.worlds.length === 0) {
        throw new Error(`ShardSupervisor: shard "${raw.shardId}" worlds must be non-empty`);
      }
      const opsHost = raw.opsHost ?? (raw.opsPort !== undefined ? "127.0.0.1" : undefined);
      const spec: ResolvedWorkerSpec = {
        shardId: raw.shardId,
        worlds: [...raw.worlds],
        host,
        port: raw.port,
        opsHost,
        opsPort: raw.opsPort,
        env: { ...raw.env },
      };
      const record: WorkerRecord = {
        spec,
        state: "stopped",
        child: null,
        pid: null,
        restarts: 0,
        consecutiveFailures: 0,
        lastError: null,
        lastExit: null,
        lastReadyAt: null,
        restartTimer: null,
        resetTimer: null,
        generation: 0,
        exitWaiters: [],
      };
      records.set(spec.shardId, record);
      order.push(spec.shardId);
      routerShards.push({
        shardId: spec.shardId,
        host: spec.host,
        port: spec.port,
        worlds: spec.worlds,
      });
    }

    this.records = records;
    this.shardOrder = order;
    this.logger = logger;
    this.workerCommand = options.worker.command;
    this.workerArgs = [...options.worker.args];
    this.workerCwd = options.worker.cwd;
    this.baseEnv = options.baseEnv ?? process.env;
    this.readyTimeoutMs = readyTimeoutMs;
    this.readyPollIntervalMs = readyPollIntervalMs;
    this.restartPolicy = { initialDelayMs, maxDelayMs, maxRestarts, resetAfterMs };
    this.shutdownGraceMs = shutdownGraceMs;
    this.spawnImpl = options.spawnImpl ?? spawnProcess;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.router = new ShardRouter({
      shards: routerShards,
      port: options.public.port,
      host: options.public.host,
      ...(options.public.pathPrefix !== undefined ? { pathPrefix: options.public.pathPrefix } : {}),
      ...(options.public.defaultWorldId !== undefined
        ? { defaultWorldId: options.public.defaultWorldId }
        : {}),
      ...(options.public.maxBufferedBytes !== undefined
        ? { maxBufferedBytes: options.public.maxBufferedBytes }
        : {}),
      ...(options.public.connectTimeoutMs !== undefined
        ? { connectTimeoutMs: options.public.connectTimeoutMs }
        : {}),
      statusProvider: () => ({
        ready: this.ready,
        stopping: this.stopping,
        shards: this.workerStatuses(),
      }),
      logger,
    });
  }

  get publicRouter(): ShardRouter {
    return this.router;
  }

  /** Spawn every worker, wait for readiness, then start the public router. */
  async start(): Promise<ShardRouterAddress> {
    if (this.started) throw new Error("ShardSupervisor: already started");
    this.started = true;
    this.stopping = false;
    this.ready = false;
    this.startedAt = Date.now();
    const deadline = this.startedAt + this.readyTimeoutMs;
    try {
      for (const record of this.records.values()) {
        this.spawnWorker(record, false);
      }
      const results = await Promise.all(
        this.orderedRecords().map(async (record) => {
          const ok = await this.waitForWorkerReady(record, record.generation, deadline);
          return { shardId: record.spec.shardId, ok };
        }),
      );
      const failedDetails = results
        .filter((result) => !result.ok)
        .map((result) => {
          const record = this.records.get(result.shardId);
          return `${result.shardId}${record?.lastError ? ` (${record.lastError})` : ""}`;
        });
      if (failedDetails.length > 0) {
        throw new Error(
          `ShardSupervisor: workers not ready before timeout: ${failedDetails.join(", ")}`,
        );
      }
      // Treat the supervisor as live before router startup completes so a
      // worker crash during router.start() is still restarted by the policy.
      this.ready = true;
      const address = await this.router.start();
      this.logger.info("shard supervisor ready", {
        host: address.host,
        port: address.port,
        shards: this.workerStatuses().map((shard) => ({
          shardId: shard.shardId,
          worlds: shard.worlds,
          port: shard.port,
          opsPort: shard.opsPort,
          pid: shard.pid,
        })),
      });
      return address;
    } catch (error) {
      try {
        await this.stopInternal(true);
      } catch {
        // best effort cleanup
      }
      throw error;
    }
  }

  /** Status snapshot for health/introspection (includes router status + worker pids/states). */
  status(): ShardSupervisorStatus {
    return {
      ready: this.ready,
      stopping: this.stopping,
      startedAt: this.startedAt,
      shards: this.workerStatuses(),
      router: this.router.status(),
    };
  }

  /**
   * Gracefully shut down: close the public router, SIGTERM every worker, wait
   * up to shutdownGraceMs for final saves, then SIGKILL stragglers.
   */
  stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise;
    this.stopPromise = this.stopInternal(false);
    return this.stopPromise;
  }

  private orderedRecords(): WorkerRecord[] {
    return this.shardOrder.map((id) => this.records.get(id)!);
  }

  private workerStatuses(): ShardWorkerStatus[] {
    return this.orderedRecords().map((record) => ({
      shardId: record.spec.shardId,
      worlds: [...record.spec.worlds],
      host: record.spec.host,
      port: record.spec.port,
      opsHost: record.spec.opsHost ?? null,
      opsPort: record.spec.opsPort ?? null,
      state: record.state,
      pid: record.pid,
      restarts: record.restarts,
      consecutiveFailures: record.consecutiveFailures,
      lastError: record.lastError,
      lastExit: record.lastExit,
      lastReadyAt: record.lastReadyAt,
    }));
  }

  private spawnWorker(record: WorkerRecord, isRestart: boolean): void {
    if (record.restartTimer !== null) {
      clearTimeout(record.restartTimer);
      record.restartTimer = null;
    }
    if (record.resetTimer !== null) {
      clearTimeout(record.resetTimer);
      record.resetTimer = null;
    }
    record.generation += 1;
    const generation = record.generation;
    record.state = "starting";
    record.lastError = null;
    const env: NodeJS.ProcessEnv = { ...this.baseEnv, ...record.spec.env };
    let child: ChildProcess;
    try {
      child = this.spawnImpl(this.workerCommand, [...this.workerArgs], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        ...(this.workerCwd !== undefined ? { cwd: this.workerCwd } : {}),
      });
    } catch (error) {
      record.state = "failed";
      record.lastError = error instanceof Error ? error.message : String(error);
      this.logger.error("failed to spawn shard worker", {
        shardId: record.spec.shardId,
        error: record.lastError,
      });
      return;
    }
    record.child = child;
    record.pid = child.pid ?? null;
    if (isRestart) {
      record.restarts += 1;
    }
    this.logger.info("shard worker spawned", {
      shardId: record.spec.shardId,
      pid: record.pid,
      port: record.spec.port,
      opsPort: record.spec.opsPort ?? null,
      restarts: record.restarts,
      worlds: record.spec.worlds,
    });

    let goneHandled = false;
    const handleGone = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (goneHandled) return;
      goneHandled = true;
      this.onWorkerExit(record, generation, child, code, signal);
    };

    if (child.stdout !== null) {
      this.attachLineForwarder(record.spec.shardId, "stdout", child.stdout);
    }
    if (child.stderr !== null) {
      this.attachLineForwarder(record.spec.shardId, "stderr", child.stderr);
    }
    child.once("error", (error) => {
      record.lastError = `worker process error: ${error.message}`;
      this.logger.error("shard worker process error", {
        shardId: record.spec.shardId,
        error: error.message,
      });
      if (child.pid === undefined) {
        handleGone(null, null);
      }
    });
    child.once("exit", (code, signal) => handleGone(code, signal));

    if (isRestart) {
      void this.waitForWorkerReady(record, generation, Date.now() + this.readyTimeoutMs).then(
        (ok) => {
          if (!ok && !this.stopping && record.generation === generation) {
            record.lastError = record.lastError ?? "worker readiness timeout";
            this.logger.error("restarted shard worker did not become ready; killing", {
              shardId: record.spec.shardId,
              pid: record.pid,
            });
            try {
              child.kill("SIGKILL");
            } catch {
              // best effort
            }
          }
        },
      );
    }
  }

  private attachLineForwarder(
    shardId: string,
    streamName: "stdout" | "stderr",
    stream: NodeJS.ReadableStream,
  ): void {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) this.forwardWorkerLine(shardId, streamName, line);
        newline = buffer.indexOf("\n");
      }
    });
    stream.on("end", () => {
      if (buffer.length > 0) {
        this.forwardWorkerLine(shardId, streamName, buffer.replace(/\r$/, ""));
        buffer = "";
      }
    });
  }

  private forwardWorkerLine(
    shardId: string,
    streamName: "stdout" | "stderr",
    line: string,
  ): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { message?: unknown }).message === "string"
    ) {
      const record = parsed as Record<string, unknown>;
      const level = isLogLevel(record.level) ? record.level : streamName === "stderr" ? "error" : "info";
      const message = record.message as string;
      const fields: Record<string, unknown> = {
        shardId,
        workerStream: streamName,
      };
      for (const [key, value] of Object.entries(record)) {
        if (key === "ts" || key === "level" || key === "message") continue;
        fields[key] = value;
      }
      this.logger[level](message, fields);
      return;
    }
    const level = streamName === "stderr" ? "warn" : "info";
    this.logger[level](line, { shardId, workerStream: streamName });
  }

  private async isWorkerReady(record: WorkerRecord, generation: number): Promise<boolean> {
    const child = record.child;
    if (record.generation !== generation || child === null || child.exitCode !== null) {
      return false;
    }
    const spec = record.spec;
    if (spec.opsPort !== undefined) {
      try {
        const host = spec.opsHost ?? "127.0.0.1";
        const response = await this.fetchImpl(`http://${host}:${spec.opsPort}/health`, {
          signal: AbortSignal.timeout(Math.max(250, Math.min(1000, this.readyTimeoutMs))),
        });
        if (!response.ok) return false;
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          return false;
        }
        if (body === null || typeof body !== "object") return false;
        const health = body as Record<string, unknown>;
        if (health.multiWorld === true && Array.isArray(health.worlds)) {
          const hosted = new Set<string>();
          for (const world of health.worlds) {
            if (
              world !== null &&
              typeof world === "object" &&
              typeof (world as { worldId?: unknown }).worldId === "string"
            ) {
              hosted.add((world as { worldId: string }).worldId);
            }
          }
          return spec.worlds.every((worldId) => hosted.has(worldId));
        }
        return health.ok === true;
      } catch {
        return false;
      }
    }
    return tcpProbe(spec.host, spec.port, 500);
  }

  private async waitForWorkerReady(
    record: WorkerRecord,
    generation: number,
    deadline: number,
  ): Promise<boolean> {
    while (Date.now() < deadline) {
      if (this.stopping || record.generation !== generation) return false;
      if (record.child === null || record.child.exitCode !== null) return false;
      if (await this.isWorkerReady(record, generation)) {
        if (this.stopping || record.generation !== generation) return false;
        record.state = "ready";
        record.lastReadyAt = Date.now();
        if (record.resetTimer !== null) clearTimeout(record.resetTimer);
        record.resetTimer = setTimeout(() => {
          record.resetTimer = null;
          if (!this.stopping && record.generation === generation && record.state === "ready") {
            record.consecutiveFailures = 0;
          }
        }, this.restartPolicy.resetAfterMs);
        record.resetTimer.unref?.();
        this.logger.info("shard worker ready", {
          shardId: record.spec.shardId,
          pid: record.pid,
          port: record.spec.port,
          opsPort: record.spec.opsPort ?? null,
          worlds: record.spec.worlds,
        });
        return true;
      }
      await delay(this.readyPollIntervalMs);
    }
    return false;
  }

  private onWorkerExit(
    record: WorkerRecord,
    generation: number,
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (record.generation !== generation) return;
    if (record.child === child) {
      record.child = null;
      record.pid = null;
    }
    record.lastExit = { code, signal, at: Date.now() };
    const waiters = record.exitWaiters.splice(0);
    for (const waiter of waiters) waiter();
    if (record.resetTimer !== null) {
      clearTimeout(record.resetTimer);
      record.resetTimer = null;
    }
    if (this.stopping) {
      record.state = "stopped";
      return;
    }
    if (!this.ready) {
      record.state = "failed";
      record.lastError =
        record.lastError ??
        `worker exited before ready (code=${String(code)}, signal=${String(signal)})`;
      return;
    }
    record.consecutiveFailures += 1;
    record.lastError = `worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
    if (record.consecutiveFailures > this.restartPolicy.maxRestarts) {
      record.state = "failed";
      record.lastError = `${record.lastError}; max restarts (${this.restartPolicy.maxRestarts}) exceeded`;
      this.logger.error("shard worker failed permanently after max restarts", {
        shardId: record.spec.shardId,
        restarts: record.restarts,
        consecutiveFailures: record.consecutiveFailures,
      });
      return;
    }
    record.state = "restarting";
    const exponent = Math.max(0, record.consecutiveFailures - 1);
    const delayMs = Math.min(
      this.restartPolicy.initialDelayMs * 2 ** exponent,
      this.restartPolicy.maxDelayMs,
    );
    this.logger.warn("shard worker exited unexpectedly; scheduling restart", {
      shardId: record.spec.shardId,
      code,
      signal,
      restarts: record.restarts,
      consecutiveFailures: record.consecutiveFailures,
      delayMs,
    });
    record.restartTimer = setTimeout(() => {
      record.restartTimer = null;
      if (this.stopping || this.ready === false) return;
      this.spawnWorker(record, true);
    }, delayMs);
    record.restartTimer.unref?.();
  }

  private waitForRecordExit(record: WorkerRecord, child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (record.child !== child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      record.exitWaiters.push(() => finish(true));
    });
  }

  private async stopInternal(_startupFailure: boolean): Promise<void> {
    this.stopping = true;
    this.ready = false;
    try {
      await this.router.close();
    } catch (error) {
      this.logger.error("failed to close shard router", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const children: Array<{ record: WorkerRecord; child: ChildProcess }> = [];
    for (const record of this.records.values()) {
      if (record.restartTimer !== null) {
        clearTimeout(record.restartTimer);
        record.restartTimer = null;
      }
      if (record.resetTimer !== null) {
        clearTimeout(record.resetTimer);
        record.resetTimer = null;
      }
      if (record.child !== null) {
        const child = record.child;
        children.push({ record, child });
        record.state = "stopping";
        try {
          child.kill("SIGTERM");
        } catch {
          // best effort
        }
      } else if (record.state !== "failed") {
        record.state = "stopped";
      }
    }
    if (children.length > 0) {
      const deadline = Date.now() + this.shutdownGraceMs;
      const waits = children.map(({ record, child }) =>
        this.waitForRecordExit(record, child, Math.max(0, deadline - Date.now())),
      );
      const results = await Promise.all(waits);
      for (let index = 0; index < results.length; index += 1) {
        if (results[index]) continue;
        const { record, child } = children[index]!;
        this.logger.warn("shard worker did not exit gracefully; killing", {
          shardId: record.spec.shardId,
          pid: child.pid ?? null,
        });
        try {
          child.kill("SIGKILL");
        } catch {
          // best effort
        }
      }
      const stragglers = children.filter(({ record, child }) => record.child === child);
      if (stragglers.length > 0) {
        await Promise.all(
          stragglers.map(({ record, child }) =>
            this.waitForRecordExit(record, child, 1000),
          ),
        );
      }
    }
    this.logger.info("shard supervisor stopped", {
      shards: this.workerStatuses().map((shard) => ({
        shardId: shard.shardId,
        state: shard.state,
        pid: shard.pid,
        restarts: shard.restarts,
      })),
    });
  }
}
