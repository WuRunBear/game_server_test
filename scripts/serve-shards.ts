/**
 * Multi-process shard supervisor entrypoint.
 *
 * Usage:
 *   tsx scripts/serve-shards.ts
 *
 * Reads deployment env vars (see docs/deployment.md "Sharding"), partitions
 * WORLDS across SHARD_COUNT workers, spawns each worker as the normal world
 * server entrypoint (`tsx src/main.ts`) with a disjoint WORLDS subset and its
 * own internal PORT (+ optional loopback OPS_PORT), waits for readiness, and
 * serves the public ShardRouter gateway on HOST:PORT. Ctrl-C/SIGTERM performs a
 * graceful shutdown (workers receive SIGTERM and flush final snapshots).
 *
 * Key env vars:
 *   WORLDS                     required comma list of <worldId>:<game>
 *   PORT / HOST                public shard gateway bind (default 3000 / 0.0.0.0)
 *   SHARD_COUNT                number of worker processes (default 1; <= worlds)
 *   SHARD_PORTS                comma list of exact internal worker WS ports
 *   SHARD_BASE_PORT            base internal worker WS port (default 3100; ignored if SHARD_PORTS set)
 *   SHARD_OPS_PORT_BASE        optional base loopback ops port (worker i gets base+i);
 *                              required for cross-shard transfer handoff
 *   SHARD_HOST                 worker internal bind host (default 127.0.0.1)
 *   WORLD_DATA_DIR             data dir (default data/worlds)
 *   SHARD_DATA_MODE            "shared" (default) or "per-shard" data directories
 *   SHARD_TRANSFER_SECRET      optional shared internal transfer secret; generated if unset
 *                              when SHARD_OPS_PORT_BASE is set
 *   SHARD_READY_TIMEOUT_MS     worker readiness timeout (default 30000)
 *   SHARD_SHUTDOWN_GRACE_MS    grace period before SIGKILL on shutdown (default 30000)
 *   SHARD_RESTART_INITIAL_MS   initial restart backoff (default 200)
 *   SHARD_RESTART_MAX_DELAY_MS maximum restart backoff (default 5000)
 *   SHARD_MAX_RESTARTS         maximum consecutive failed restarts (default 5)
 *   SHARD_WORKER_COMMAND       test/override: executable to spawn for each worker
 *   SHARD_WORKER_ARGS          test/override: JSON array or whitespace-separated args
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../src/core/logger.js";
import { ShardSupervisor, type ShardSupervisorOptions, type ShardWorkerSpec } from "../src/server/shard-supervisor.js";

const WORLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface ParsedWorldEntry {
  worldId: string;
  gameName: string;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  return raw;
}

function parseEnvInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `Invalid ${name}=${JSON.stringify(raw)} (expected an integer in [${min}, ${max}])`,
    );
  }
  return parsed;
}

function parsePortList(raw: string, name: string): number[] {
  const parts = raw.split(",");
  const ports: number[] = [];
  const seen = new Set<number>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw new Error(`Invalid ${name}: entries must be non-empty`);
    }
    const value = Number(trimmed);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`Invalid ${name} entry ${JSON.stringify(trimmed)} (expected 1..65535)`);
    }
    if (seen.has(value)) {
      throw new Error(`Invalid ${name}: duplicate port ${value}`);
    }
    seen.add(value);
    ports.push(value);
  }
  return ports;
}

export function parseWorldsSpec(raw: string): ParsedWorldEntry[] {
  if (raw.trim().length === 0) {
    throw new Error("Invalid WORLDS: must not be empty");
  }
  const entries: ParsedWorldEntry[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw new Error(`Invalid WORLDS entry in "${raw}": entries must be non-empty`);
    }
    const colon = trimmed.indexOf(":");
    if (colon <= 0 || colon !== trimmed.lastIndexOf(":")) {
      throw new Error(`Invalid WORLDS entry "${trimmed}" (expected "<worldId>:<game>")`);
    }
    const worldId = trimmed.slice(0, colon).trim();
    const gameName = trimmed.slice(colon + 1).trim();
    if (worldId.length === 0 || gameName.length === 0) {
      throw new Error(`Invalid WORLDS entry "${trimmed}" (expected "<worldId>:<game>")`);
    }
    if (!WORLD_ID_PATTERN.test(worldId)) {
      throw new Error(
        `Invalid WORLDS worldId "${worldId}" (must match ${WORLD_ID_PATTERN.source})`,
      );
    }
    if (seen.has(worldId)) {
      throw new Error(`Duplicate WORLDS worldId "${worldId}"`);
    }
    seen.add(worldId);
    entries.push({ worldId, gameName });
  }
  return entries;
}

function partitionRoundRobin<T>(items: readonly T[], count: number): T[][] {
  const buckets: T[][] = Array.from({ length: count }, () => []);
  items.forEach((item, index) => {
    buckets[index % count]!.push(item);
  });
  return buckets;
}

function parseWorkerCommand(env: NodeJS.ProcessEnv, repoRoot: string): ShardSupervisorOptions["worker"] {
  const rawCommand = envValue(env, "SHARD_WORKER_COMMAND");
  if (rawCommand !== undefined) {
    let args: string[] = [];
    const rawArgs = envValue(env, "SHARD_WORKER_ARGS");
    if (rawArgs !== undefined) {
      const trimmed = rawArgs.trim();
      if (trimmed.startsWith("[")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`Invalid SHARD_WORKER_ARGS JSON: ${reason}`);
        }
        if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
          throw new Error("Invalid SHARD_WORKER_ARGS: expected a JSON array of strings");
        }
        args = parsed as string[];
      } else if (trimmed.length > 0) {
        args = trimmed.split(/\s+/);
      }
    }
    return { command: rawCommand, args, cwd: repoRoot };
  }
  // Run Node directly with the tsx loader (single process per worker, no tsx
  // CLI wrapper child) so signals and crash restarts manage the real server.
  const tsxLoader = resolve(repoRoot, "node_modules/tsx/dist/loader.mjs");
  const tsxPreflight = resolve(repoRoot, "node_modules/tsx/dist/preflight.cjs");
  if (existsSync(tsxLoader)) {
    return {
      command: process.execPath,
      args: [
        ...(existsSync(tsxPreflight) ? ["--require", tsxPreflight] : []),
        "--import",
        "tsx",
        resolve(repoRoot, "src/main.ts"),
      ],
      cwd: repoRoot,
    };
  }
  const tsxBin = resolve(repoRoot, "node_modules/.bin/tsx");
  if (existsSync(tsxBin)) {
    return { command: tsxBin, args: [resolve(repoRoot, "src/main.ts")], cwd: repoRoot };
  }
  throw new Error(
    "serve-shards: cannot locate tsx to spawn workers (run in a project checkout or set SHARD_WORKER_COMMAND)",
  );
}

/**
 * Build supervisor options from env. Exported for tests and tooling; validates
 * all sharding configuration fail-fast before any worker is spawned.
 */
export function buildShardSupervisorOptions(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
): ShardSupervisorOptions {
  const rawWorlds = envValue(env, "WORLDS");
  if (rawWorlds === undefined) {
    throw new Error("serve-shards: WORLDS is required (comma-separated <worldId>:<game>)");
  }
  const worlds = parseWorldsSpec(rawWorlds);

  const publicPort = parseEnvInt(env, "PORT", 3000, 0, 65535);
  const publicHost = envValue(env, "HOST") ?? "0.0.0.0";
  if (publicHost.trim().length === 0) throw new Error("Invalid HOST: must be non-empty");
  const workerHost = envValue(env, "SHARD_HOST") ?? "127.0.0.1";
  if (workerHost.trim().length === 0) throw new Error("Invalid SHARD_HOST: must be non-empty");
  const connectHost =
    workerHost === "0.0.0.0" || workerHost === "::" ? "127.0.0.1" : workerHost;

  const rawShardPorts = envValue(env, "SHARD_PORTS");
  const rawBasePort = envValue(env, "SHARD_BASE_PORT");
  if (rawShardPorts !== undefined && rawBasePort !== undefined) {
    throw new Error("serve-shards: set either SHARD_PORTS or SHARD_BASE_PORT, not both");
  }
  let shardPorts: number[];
  let shardCount: number;
  if (rawShardPorts !== undefined) {
    shardPorts = parsePortList(rawShardPorts, "SHARD_PORTS");
    shardCount = shardPorts.length;
    if (envValue(env, "SHARD_COUNT") !== undefined) {
      const explicit = parseEnvInt(env, "SHARD_COUNT", 1, 1, worlds.length);
      if (explicit !== shardCount) {
        throw new Error(
          `Invalid SHARD_COUNT=${explicit}: SHARD_PORTS lists ${shardCount} ports`,
        );
      }
      shardCount = explicit;
    }
  } else {
    shardCount = parseEnvInt(env, "SHARD_COUNT", 1, 1, worlds.length);
    const base = parseEnvInt(env, "SHARD_BASE_PORT", 3100, 1, 65535);
    if (base + shardCount - 1 > 65535) {
      throw new Error(
        `Invalid SHARD_BASE_PORT=${base} for SHARD_COUNT=${shardCount}: port range exceeds 65535`,
      );
    }
    shardPorts = Array.from({ length: shardCount }, (_, index) => base + index);
  }
  if (shardCount < 1 || shardCount > worlds.length) {
    throw new Error(
      `Invalid shard count ${shardCount}: must be between 1 and WORLDS count (${worlds.length})`,
    );
  }

  const rawOpsBase = envValue(env, "SHARD_OPS_PORT_BASE");
  let shardOpsPorts: number[] | undefined;
  if (rawOpsBase !== undefined) {
    const opsBase = parseEnvInt(env, "SHARD_OPS_PORT_BASE", 3200, 1, 65535);
    if (opsBase + shardCount - 1 > 65535) {
      throw new Error(
        `Invalid SHARD_OPS_PORT_BASE=${opsBase} for SHARD_COUNT=${shardCount}: port range exceeds 65535`,
      );
    }
    shardOpsPorts = Array.from({ length: shardCount }, (_, index) => opsBase + index);
  }

  // Fail fast on port collisions across the supervisor and workers.
  const assignedPorts = new Map<number, string>();
  const claimPort = (port: number, owner: string): void => {
    const existing = assignedPorts.get(port);
    if (existing !== undefined) {
      throw new Error(`Port collision: ${owner} and ${existing} both use port ${port}`);
    }
    assignedPorts.set(port, owner);
  };
  if (publicPort !== 0) claimPort(publicPort, "public PORT");
  shardPorts.forEach((port, index) => claimPort(port, `shard-${index} SHARD_PORTS`));
  if (shardOpsPorts !== undefined) {
    shardOpsPorts.forEach((port, index) => claimPort(port, `shard-${index} SHARD_OPS_PORT_BASE`));
  }

  const rawDataDir = envValue(env, "WORLD_DATA_DIR") ?? "data/worlds";
  const dataDir = resolve(process.cwd(), rawDataDir);
  const dataMode = envValue(env, "SHARD_DATA_MODE") ?? "shared";
  if (dataMode !== "shared" && dataMode !== "per-shard") {
    throw new Error(`Invalid SHARD_DATA_MODE=${JSON.stringify(dataMode)} (expected "shared" or "per-shard")`);
  }

  const readyTimeoutMs = parseEnvInt(env, "SHARD_READY_TIMEOUT_MS", 30_000, 1, 3_600_000);
  const shutdownGraceMs = parseEnvInt(env, "SHARD_SHUTDOWN_GRACE_MS", 30_000, 0, 3_600_000);
  const restartInitialMs = parseEnvInt(env, "SHARD_RESTART_INITIAL_MS", 200, 0, 3_600_000);
  const restartMaxDelayMs = parseEnvInt(env, "SHARD_RESTART_MAX_DELAY_MS", 5000, 0, 3_600_000);
  if (restartMaxDelayMs < restartInitialMs) {
    throw new Error("SHARD_RESTART_MAX_DELAY_MS must be >= SHARD_RESTART_INITIAL_MS");
  }
  const maxRestarts = parseEnvInt(env, "SHARD_MAX_RESTARTS", 5, 0, 1000);
  const restartResetMs = parseEnvInt(env, "SHARD_RESTART_RESET_MS", 10_000, 1, 3_600_000);

  const shardWorlds = partitionRoundRobin(worlds, shardCount);
  const shardIds = shardWorlds.map((_, index) => `shard-${index}`);

  let transferSecret: string | undefined;
  let transferEndpoints: Record<string, string> | undefined;
  if (shardOpsPorts !== undefined) {
    transferSecret =
      envValue(env, "SHARD_TRANSFER_SECRET") ?? randomBytes(32).toString("base64url");
    transferEndpoints = {};
    shardWorlds.forEach((entries, index) => {
      for (const entry of entries) {
        transferEndpoints![entry.worldId] = `http://127.0.0.1:${shardOpsPorts![index]}`;
      }
    });
  }

  const baseEnv: NodeJS.ProcessEnv = { ...env };
  delete baseEnv.SHARD_TRANSFER_ENDPOINTS;
  delete baseEnv.SHARD_TRANSFER_SECRET;

  const shards: ShardWorkerSpec[] = shardWorlds.map((entries, index) => {
    const shardId = shardIds[index]!;
    const opsPort = shardOpsPorts?.[index];
    const shardDataDir = dataMode === "per-shard" ? join(dataDir, shardId) : dataDir;
    const envOverrides: Record<string, string> = {
      SHARD_ID: shardId,
      WORLDS: entries.map((entry) => `${entry.worldId}:${entry.gameName}`).join(","),
      PORT: String(shardPorts[index]),
      HOST: workerHost,
      OPS_HOST: "127.0.0.1",
      OPS_PORT: opsPort !== undefined ? String(opsPort) : "-1",
      WORLD_DATA_DIR: shardDataDir,
    };
    if (dataMode === "per-shard") {
      envOverrides.WORLD_DB_PATH = join(shardDataDir, "worlds.sqlite");
    }
    if (transferSecret !== undefined && transferEndpoints !== undefined) {
      envOverrides.SHARD_TRANSFER_SECRET = transferSecret;
      envOverrides.SHARD_TRANSFER_ENDPOINTS = JSON.stringify(transferEndpoints);
    }
    return {
      shardId,
      worlds: entries.map((entry) => entry.worldId),
      host: connectHost,
      port: shardPorts[index]!,
      ...(opsPort !== undefined ? { opsHost: "127.0.0.1", opsPort } : {}),
      env: envOverrides,
    };
  });

  return {
    shards,
    public: {
      host: publicHost,
      port: publicPort,
      defaultWorldId: worlds[0]!.worldId,
    },
    worker: parseWorkerCommand(env, repoRoot),
    baseEnv,
    readyTimeoutMs,
    shutdownGraceMs,
    restartPolicy: {
      initialDelayMs: restartInitialMs,
      maxDelayMs: restartMaxDelayMs,
      maxRestarts,
      resetAfterMs: restartResetMs,
    },
    logger: createLogger("shard-supervisor"),
  };
}

function loadDotEnv(): void {
  const file = process.env.TOWN_ENV_FILE ?? ".env";
  if (!existsSync(file)) return;
  process.loadEnvFile(file);
}

async function main(): Promise<void> {
  loadDotEnv();
  const log = createLogger("serve-shards");
  const supervisor = new ShardSupervisor({
    ...buildShardSupervisorOptions(process.env),
    logger: log,
  });
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down shard supervisor", { signal });
    void supervisor
      .stop()
      .then(() => {
        log.info("shard supervisor shutdown complete");
      })
      .catch((error: unknown) => {
        log.error("shard supervisor shutdown failed", {
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        });
        process.exitCode = 1;
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  try {
    const address = await supervisor.start();
    const status = supervisor.status();
    const routes: Record<string, { shardId: string; host: string; port: number }> = {};
    for (const route of status.router.worlds) {
      routes[route.worldId] = {
        shardId: route.shardId,
        host: route.host,
        port: route.port,
      };
    }
    log.info("shard gateway listening", {
      host: address.host,
      port: address.port,
      defaultWorldId: status.router.defaultWorldId,
      routes,
    });
  } catch (error) {
    log.error("shard supervisor startup failed", {
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    try {
      await supervisor.stop();
    } catch {
      // best effort
    }
    process.exitCode = 1;
  }
}

const scriptPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] !== undefined ? resolve(process.argv[1]) : "";
if (resolve(scriptPath) === invokedPath) {
  void main();
}
