/**
 * Default server entrypoint: run a game as a persistent world over WebSocket.
 *
 * Environment variables:
 *   GAME                     "survival" (default), "demo" or "town"
 *   PORT                     listen port (default 3000)
 *   HOST                     listen host (default 0.0.0.0)
 *   WORLD_ID                 world/save id (default: game id, e.g. "survival-island")
 *   WORLD_DATA_DIR           data directory for file snapshots and default SQLite DB (default "data/worlds")
 *   WORLD_STORE              persistence backend: "file" (default) or "sqlite"
 *   WORLD_DB_PATH            SQLite database path (default "${WORLD_DATA_DIR}/worlds.sqlite")
 *   SNAPSHOT_BACKUPS         previous snapshots retained per world (default 2; 0 disables)
 *   SNAPSHOT_COMPRESSION     snapshot storage compression: "gzip" (default) or "none"
 *   TICK_RATE                simulation ticks per second (default 20)
 *   VIEW_RADIUS              area-of-interest radius (default: 32 demo, 24 survival,
 *                            128 town; town's 128 covers the whole 80x80 map)
 *   SAVE_INTERVAL_TICKS      auto-save cadence in ticks (default 1200; 0 disables)
 *   OFFLINE_CATCHUP          offline progress on restore: "1"/"true" (default) or
 *                            "0"/"false" to disable; other values are rejected
 *   OFFLINE_MAX_HOURS        max offline time applied on load, in hours
 *                            (default 24; finite >= 0)
 *   MAX_COMMANDS_PER_TICK    per-participant command budget per tick (default 8)
 *   MAX_CONNECTIONS          max concurrent WebSocket connections (0 = unlimited, default 0)
 *   HEARTBEAT_INTERVAL_MS    WebSocket ping interval; 0 disables dead-client detection (default 30000)
 *   MAX_BUFFERED_BYTES       max queued outbound bytes per client before the socket is
 *                            terminated; 0 disables (default 2097152)
 *   OPS_PORT                 HTTP ops port; -1 disables, 0 picks an ephemeral port (default 3001)
 *   OPS_HOST                 HTTP ops bind host (default 127.0.0.1)
 *   ADMIN_TOKEN              optional bearer token enabling admin endpoints
 *                            (/status, /admin/save, /admin/save-all, /admin/kick,
 *                            /admin/accounts account management and their per-world
 *                            /worlds/<id>/... variants); when empty/absent admin
 *                            endpoints are disabled. With ADMIN_TOKEN configured,
 *                            operators bootstrap accounts via POST /admin/accounts.
 *   ACCOUNTS_FILE            optional path to persistent accounts JSON file; when
 *                            set/non-empty, enables per-account token auth and
 *                            /admin/accounts management endpoints. Accounts take
 *                            precedence over AUTH_TOKEN (which is ignored with a
 *                            warning when both are set). Account tokens are never
 *                            logged.
 *   AUTH_TOKEN               optional shared join token; when set/non-empty and
 *                            ACCOUNTS_FILE is unset, clients must send hello.token
 *                            (never logged)
 *   WORLDS                   optional comma-separated <worldId>:<game> entries
 *                            (e.g. "alpha:survival,beta:demo"); when set, hosts all
 *                            worlds in one process via WorldManager + WorldGateway on
 *                            HOST:PORT at /worlds/<worldId>. The first entry is the
 *                            default world (also routed from "/"). World ids must be
 *                            unique, non-empty and match [A-Za-z0-9][A-Za-z0-9._-]{0,63};
 *                            game must be "survival", "demo" or "town". The OpsServer also
 *                            runs in multi-world mode, exposing public /health,
 *                            /worlds, /worlds/<id>/health, /metrics plus admin
 *                            /status, /admin/save, /admin/save-all, /admin/kick,
 *                            /worlds/<id>/status, /worlds/<id>/admin/save and
 *                            /worlds/<id>/admin/kick.
 *   TRACE_RECORD_PATH        optional JSONL evolution trace output path for a
 *                            running survival world (unset/empty disables). In
 *                            single-world mode this is the exact file path; in
 *                            multi-world mode it is a directory receiving one
 *                            <worldId>.jsonl per survival world (demo worlds are
 *                            skipped). Setting it without any survival world (or
 *                            with GAME=demo in single-world mode) fails startup.
 *                            Only survival game worlds are supported. The file is
 *                            truncated on server start and written synchronously
 *                            line-by-line; write errors are logged and disable
 *                            recording without crashing the server.
 *   TRACE_SAMPLE_EVERY       positive integer ticks between trace samples (default
 *                            120; validated at startup).
 *   TOWN_SEED                town map/resident/animal seed (non-negative safe integer;
 *                            default 7377360)
 *   TOWN_RESIDENT_COUNT      town residents, 1..200 (default 50)
 *   TOWN_WILDLIFE_COUNT      town wild animals, 0..400 (default 100)
 *   TOWN_DOMESTIC_COUNT      town domestic animals, 0..300 (default 60)
 *   TOWN_AI_BASE_URL         optional OpenAI-compatible API base URL for external
 *                            town-resident brains (e.g. http://127.0.0.1:11434/v1);
 *                            unset/empty keeps the deterministic behavior tree for
 *                            every resident and starts no AI service. Only applies
 *                            to worlds running the "town" game.
 *   TOWN_AI_API_KEY          optional bearer token for the AI endpoint; never logged
 *   TOWN_AI_MODEL            chat model name (default "gpt-4o-mini")
 *   TOWN_AI_RESIDENTS        "none" (default), "all", or comma-separated resident
 *                            ids/names to assign to the external AI brain
 *   TOWN_AI_INTERVAL_MS      AI polling interval in ms, 10..3600000 (default 3000)
 *   TOWN_AI_TIMEOUT_MS       per-request timeout in ms, 10..600000 (default 5000)
 *   TOWN_AI_MAX_CONCURRENCY  max in-flight AI requests, 1..64 (default 4)
 *   TOWN_AI_TEMPERATURE      sampling temperature, 0..2 (default 0.2)
 *   TOWN_AI_REASONING_EFFORT optional reasoning effort field sent in town AI chat
 *                            requests ("none", "low", ...); unset omits it
 *   SLOW_TICK_MS             tick duration above which a tick counts/logs as slow
 *                            (default 50; finite > 0)
 *   SLOW_TICK_COOLDOWN_MS    minimum ms between slow-tick warnings (default 5000)
 *   SLOW_TICK_TOP_SYSTEMS    number of slowest systems included in slow warnings
 *                            (default 5; integer >= 1)
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { demoGame } from "../games/demo/index.js";
import {
  LiveTraceRecorder,
  parseTraceRecordPath,
  parseTraceSampleEvery,
  survivalGame,
} from "../games/survival/index.js";
import {
  TOWN_DEFAULT_VIEW_RADIUS,
  TownAIService,
  describeTownAIConfig,
  parseTownAIConfig,
  townGame,
  type TownAIConfig,
} from "../games/town/index.js";
import { createLogger, type Logger } from "./core/logger.js";
import type { GameDefinition } from "./game/definition.js";
import { FileWorldStore } from "./persistence/file-store.js";
import type { WorldStore } from "./persistence/types.js";
import { AccountService, createAccountAuthenticator } from "./server/accounts.js";
import { createTokenAuthenticator, type Authenticator } from "./server/auth.js";
import { WorldHost } from "./server/host.js";
import { OpsServer } from "./server/ops-server.js";
import { DEFAULT_MAX_BUFFERED_BYTES } from "./server/backpressure.js";
import { WorldGateway, type WorldGatewayAddress } from "./server/world-gateway.js";
import { WorldManager, type ManagedWorldEntry } from "./server/world-manager.js";
import { WsGateway } from "./server/ws-gateway.js";

const WORLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface ParsedWorldEntry {
  worldId: string;
  gameName: string;
}

interface OpenedStore {
  store: WorldStore;
  close(): void;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${name}: ${raw}`);
  return parsed;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) throw new Error(`Invalid ${name}: ${raw}`);
  return parsed;
}

function parseMaxBufferedBytes(): number {
  const value = envInt("MAX_BUFFERED_BYTES", DEFAULT_MAX_BUFFERED_BYTES);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `Invalid MAX_BUFFERED_BYTES: ${String(process.env.MAX_BUFFERED_BYTES)} (expected a non-negative integer; 0 disables)`,
    );
  }
  return value;
}

function parseOfflineCatchUp(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return true;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new Error(
    `Invalid OFFLINE_CATCHUP: ${raw} (expected "1", "true", "0", "false", or empty)`,
  );
}

function parseOfflineMaxHours(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 24;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid OFFLINE_MAX_HOURS: ${raw} (expected a finite number >= 0)`);
  }
  return parsed;
}

interface OfflineConfig {
  enabled: boolean;
  maxHours: number;
  maxMs: number;
}

function parseOfflineConfig(): OfflineConfig {
  const enabled = parseOfflineCatchUp(process.env.OFFLINE_CATCHUP);
  const maxHours = parseOfflineMaxHours(process.env.OFFLINE_MAX_HOURS);
  const maxMs = maxHours * 3600 * 1000;
  if (!Number.isFinite(maxMs)) {
    throw new Error(
      `Invalid OFFLINE_MAX_HOURS: ${String(process.env.OFFLINE_MAX_HOURS)} (hours value is too large)`,
    );
  }
  return { enabled, maxHours, maxMs };
}

function parseOpsPort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 3001;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || (parsed !== -1 && (parsed < 0 || parsed > 65535))) {
    throw new Error(
      `Invalid OPS_PORT: ${raw} (expected -1 to disable, 0 for an ephemeral port, or 1..65535)`,
    );
  }
  return parsed;
}

function pickGame(name: string): GameDefinition {
  if (name === "survival") return survivalGame;
  if (name === "demo") return demoGame;
  if (name === "town") return townGame;
  throw new Error(`Unknown GAME "${name}" (expected "survival", "demo" or "town")`);
}

function gameDefaultViewRadius(gameName: string): number {
  if (gameName === "survival") return 24;
  if (gameName === "town") return TOWN_DEFAULT_VIEW_RADIUS;
  return 32;
}

function parseWorldsList(raw: string): ParsedWorldEntry[] {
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
    if (gameName !== "survival" && gameName !== "demo" && gameName !== "town") {
      throw new Error(
        `Invalid WORLDS game "${gameName}" for world "${worldId}" (expected "survival", "demo" or "town")`,
      );
    }
    entries.push({ worldId, gameName });
  }
  return entries;
}

async function openStore(
  backend: "file" | "sqlite",
  dataDir: string,
  dbPath: string,
  snapshotBackups: number,
  log: Logger,
): Promise<OpenedStore> {
  let closableStore: { close(): void } | null = null;
  let store: WorldStore;
  if (backend === "sqlite") {
    const { SqliteWorldStore } = await import("./persistence/sqlite-store.js");
    const sqlite = new SqliteWorldStore(dbPath, { history: snapshotBackups });
    store = sqlite;
    closableStore = sqlite;
  } else {
    store = new FileWorldStore(dataDir, { backups: snapshotBackups });
  }
  return {
    store,
    close: () => {
      if (closableStore !== null) {
        try {
          closableStore.close();
        } catch (err) {
          log.error("failed to close store", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        closableStore = null;
      }
    },
  };
}

async function runSingleWorld(log: Logger): Promise<void> {
  const gameName = process.env.GAME ?? "survival";
  const game = pickGame(gameName);
  const port = envInt("PORT", 3000);
  const hostname = process.env.HOST ?? "0.0.0.0";
  const worldId = process.env.WORLD_ID ?? game.id;
  const dataDir = process.env.WORLD_DATA_DIR ?? "data/worlds";
  const storeBackend = process.env.WORLD_STORE ?? "file";
  if (storeBackend !== "file" && storeBackend !== "sqlite") {
    throw new Error(`Invalid WORLD_STORE: ${storeBackend} (expected "file" or "sqlite")`);
  }
  const dbPath = process.env.WORLD_DB_PATH ?? join(dataDir, "worlds.sqlite");
  if (dbPath.length === 0) throw new Error("Invalid WORLD_DB_PATH: must be non-empty");
  const snapshotBackups = envInt("SNAPSHOT_BACKUPS", 2);
  const tickRate = envNumber("TICK_RATE", 20);
  const viewRadius = envNumber("VIEW_RADIUS", gameDefaultViewRadius(gameName));
  const saveIntervalTicks = envInt("SAVE_INTERVAL_TICKS", 1200);
  const maxCommandsPerTick = envInt("MAX_COMMANDS_PER_TICK", 8);
  const maxConnections = envInt("MAX_CONNECTIONS", 0);
  const heartbeatIntervalMs = envInt("HEARTBEAT_INTERVAL_MS", 30000);
  const maxBufferedBytes = parseMaxBufferedBytes();
  const opsPort = parseOpsPort(process.env.OPS_PORT);
  const opsHost = process.env.OPS_HOST ?? "127.0.0.1";
  if (opsHost.length === 0) throw new Error("Invalid OPS_HOST: must be non-empty");
  const rawAdminToken = process.env.ADMIN_TOKEN;
  const adminToken =
    rawAdminToken !== undefined && rawAdminToken.length > 0 ? rawAdminToken : undefined;
  const rawAuthToken = process.env.AUTH_TOKEN;
  const authToken =
    rawAuthToken !== undefined && rawAuthToken.length > 0 ? rawAuthToken : undefined;
  const rawAccountsFile = process.env.ACCOUNTS_FILE;
  const accountsFile =
    rawAccountsFile !== undefined && rawAccountsFile.length > 0 ? rawAccountsFile : undefined;
  const offline = parseOfflineConfig();
  const townAiConfig: TownAIConfig | undefined =
    gameName === "town" ? parseTownAIConfig(process.env) : undefined;
  const tracePath = parseTraceRecordPath(process.env.TRACE_RECORD_PATH);
  const traceSampleEvery = parseTraceSampleEvery(process.env.TRACE_SAMPLE_EVERY);
  if (tracePath !== undefined && gameName !== "survival") {
    throw new Error(
      `TRACE_RECORD_PATH is only supported for the survival game (GAME=${gameName})`,
    );
  }
  if (accountsFile !== undefined && authToken !== undefined) {
    log.warn("ACCOUNTS_FILE is set; AUTH_TOKEN is ignored");
  }
  const accounts =
    accountsFile !== undefined ? await AccountService.open({ filePath: accountsFile }) : undefined;
  const authenticate: Authenticator | undefined =
    accounts !== undefined
      ? createAccountAuthenticator(accounts)
      : authToken !== undefined
        ? createTokenAuthenticator(authToken)
        : undefined;

  const storeHandle = await openStore(storeBackend, dataDir, dbPath, snapshotBackups, log);
  const host = await WorldHost.create({
    server: {
      game,
      worldId,
      tickRate,
      viewRadius,
      maxCommandsPerTick,
      ...(authenticate !== undefined ? { authenticate } : {}),
      logger: createLogger("world-server"),
    },
    store: storeHandle.store,
    saveIntervalTicks,
    offlineProgress: offline.enabled ? { maxOfflineMs: offline.maxMs } : false,
    logger: createLogger("world-host"),
  });
  let townAi: TownAIService | undefined;
  if (townAiConfig !== undefined && townAiConfig.enabled) {
    townAi = new TownAIService({
      config: townAiConfig,
      world: host.server.world,
      worldId,
      logger: createLogger("town-ai"),
    });
  } else if (townAiConfig !== undefined) {
    log.info("town AI disabled; all residents use the behavior tree", {
      worldId,
      ...describeTownAIConfig(townAiConfig),
    });
  }
  let traceRecorder: LiveTraceRecorder | undefined;
  if (tracePath !== undefined) {
    const recorder = new LiveTraceRecorder({
      path: tracePath,
      worldId,
      gameId: game.id,
      tickRate: host.server.tickRate,
      sampleEveryTicks: traceSampleEvery,
      onError: (context, error) => {
        log.warn("trace recording failed", {
          path: tracePath,
          worldId,
          context,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    if (recorder.start(host.server.world)) {
      host.setAfterStepHook((server) => {
        recorder.afterStep(server.world);
      });
      log.info("trace recording started", {
        path: tracePath,
        worldId,
        sampleEveryTicks: traceSampleEvery,
        tick: host.tick,
      });
    } else {
      log.warn("trace recording disabled", { path: tracePath, worldId });
    }
    traceRecorder = recorder;
  }
  const gateway = new WsGateway({
    server: host.server,
    port,
    host: hostname,
    maxConnections,
    heartbeatIntervalMs,
    maxBufferedBytes,
    logger: createLogger("ws-gateway"),
  });
  const address = await gateway.start();
  host.start();
  if (townAi !== undefined && townAiConfig !== undefined) {
    townAi.start();
    log.info("town AI service initialized", {
      worldId,
      ...describeTownAIConfig(townAiConfig),
      assigned: townAi.assignedEntityIds.length,
      unknownResidents: townAi.unknownResidents.length,
    });
  }
  log.info("persistent world server listening", {
    host: address.host,
    port: address.port,
    worldId,
    gameId: game.id,
    storeBackend,
    snapshotBackups,
    tickRate,
    viewRadius,
    maxBufferedBytes,
    authEnabled: authenticate !== undefined,
    accountsEnabled: accounts !== undefined,
    offlineCatchUp: offline.enabled ? { maxHours: offline.maxHours } : false,
    resumedTick: host.tick,
  });

  let ops: OpsServer | null = null;
  if (opsPort === -1) {
    log.info("ops server disabled", { reason: "OPS_PORT=-1" });
  } else {
    const candidate = new OpsServer({
      host,
      port: opsPort,
      bindHost: opsHost,
      ...(adminToken !== undefined ? { adminToken } : {}),
      ...(accounts !== undefined ? { accounts } : {}),
      logger: createLogger("ops-server"),
    });
    try {
      const opsAddress = await candidate.start();
      ops = candidate;
      log.info("ops server listening", {
        multiWorld: false,
        host: opsAddress.host,
        port: opsAddress.port,
        adminEnabled: adminToken !== undefined,
      });
    } catch (err) {
      try {
        await candidate.close();
      } catch {
        // best effort
      }
      try {
        await gateway.close();
      } catch {
        // best effort
      }
      try {
        await host.stop();
      } catch {
        // best effort
      }
      if (townAi !== undefined) {
        try {
          await townAi.stop();
        } catch {
          // best effort
        }
      }
      storeHandle.close();
      throw err;
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    let failure: unknown = null;
    try {
      if (townAi !== undefined) {
        const service = townAi;
        townAi = undefined;
        await service.stop();
      }
    } catch (err) {
      failure = err;
    }
    try {
      if (ops !== null) await ops.close();
    } catch (err) {
      if (failure === null) failure = err;
    }
    try {
      await gateway.close();
    } catch (err) {
      if (failure === null) failure = err;
    }
    try {
      await host.stop();
    } catch (err) {
      if (failure === null) failure = err;
    }
    if (traceRecorder !== undefined) {
      traceRecorder.finish(host.server.world);
      traceRecorder = undefined;
    }
    storeHandle.close();
    if (failure !== null) {
      log.error("shutdown failed", {
        error: failure instanceof Error ? failure.stack : String(failure),
      });
      process.exitCode = 1;
      return;
    }
    log.info("shutdown complete", { worldId, tick: host.tick, saves: host.saves });
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

async function runMultiWorld(log: Logger, worlds: readonly ParsedWorldEntry[]): Promise<void> {
  const port = envInt("PORT", 3000);
  const hostname = process.env.HOST ?? "0.0.0.0";
  const dataDir = process.env.WORLD_DATA_DIR ?? "data/worlds";
  const storeBackend = process.env.WORLD_STORE ?? "file";
  if (storeBackend !== "file" && storeBackend !== "sqlite") {
    throw new Error(`Invalid WORLD_STORE: ${storeBackend} (expected "file" or "sqlite")`);
  }
  const dbPath = process.env.WORLD_DB_PATH ?? join(dataDir, "worlds.sqlite");
  if (dbPath.length === 0) throw new Error("Invalid WORLD_DB_PATH: must be non-empty");
  const snapshotBackups = envInt("SNAPSHOT_BACKUPS", 2);
  const tickRate = envNumber("TICK_RATE", 20);
  const saveIntervalTicks = envInt("SAVE_INTERVAL_TICKS", 1200);
  const maxCommandsPerTick = envInt("MAX_COMMANDS_PER_TICK", 8);
  const maxConnections = envInt("MAX_CONNECTIONS", 0);
  const heartbeatIntervalMs = envInt("HEARTBEAT_INTERVAL_MS", 30000);
  const maxBufferedBytes = parseMaxBufferedBytes();
  const opsPort = parseOpsPort(process.env.OPS_PORT);
  const opsHost = process.env.OPS_HOST ?? "127.0.0.1";
  if (opsHost.length === 0) throw new Error("Invalid OPS_HOST: must be non-empty");
  const rawAdminToken = process.env.ADMIN_TOKEN;
  const adminToken =
    rawAdminToken !== undefined && rawAdminToken.length > 0 ? rawAdminToken : undefined;
  const rawAuthToken = process.env.AUTH_TOKEN;
  const authToken =
    rawAuthToken !== undefined && rawAuthToken.length > 0 ? rawAuthToken : undefined;
  const rawAccountsFile = process.env.ACCOUNTS_FILE;
  const accountsFile =
    rawAccountsFile !== undefined && rawAccountsFile.length > 0 ? rawAccountsFile : undefined;
  const offline = parseOfflineConfig();
  const townAiConfig: TownAIConfig | undefined = worlds.some(
    (entry) => entry.gameName === "town",
  )
    ? parseTownAIConfig(process.env)
    : undefined;
  const traceRoot = parseTraceRecordPath(process.env.TRACE_RECORD_PATH);
  const traceSampleEvery = parseTraceSampleEvery(process.env.TRACE_SAMPLE_EVERY);
  if (traceRoot !== undefined && !worlds.some((entry) => entry.gameName === "survival")) {
    throw new Error(
      "TRACE_RECORD_PATH is set but WORLDS contains no survival world to record",
    );
  }
  if (accountsFile !== undefined && authToken !== undefined) {
    log.warn("ACCOUNTS_FILE is set; AUTH_TOKEN is ignored");
  }
  const accounts =
    accountsFile !== undefined ? await AccountService.open({ filePath: accountsFile }) : undefined;

  const authenticate: Authenticator | undefined =
    accounts !== undefined
      ? createAccountAuthenticator(accounts)
      : authToken !== undefined
        ? createTokenAuthenticator(authToken)
        : undefined;

  const storeHandle = await openStore(storeBackend, dataDir, dbPath, snapshotBackups, log);
  let manager: WorldManager | null = null;
  let gateway: WorldGateway | null = null;
  let address: WorldGatewayAddress | null = null;
  const townAiServices: TownAIService[] = [];
  const stopTownAiServices = async (): Promise<unknown> => {
    let firstError: unknown = null;
    const services = townAiServices.splice(0);
    const results = await Promise.allSettled(services.map((service) => service.stop()));
    for (const result of results) {
      if (result.status === "rejected" && firstError === null) firstError = result.reason;
    }
    return firstError;
  };
  const traceRecorders = new Map<string, LiveTraceRecorder>();
  const finishTraceRecorders = (): void => {
    if (manager !== null) {
      for (const [worldId, recorder] of traceRecorders) {
        const host = manager.get(worldId);
        if (host !== undefined) recorder.finish(host.server.world);
      }
    }
    traceRecorders.clear();
  };
  try {
    const entries: ManagedWorldEntry[] = worlds.map(({ worldId, gameName }) => {
      const game = pickGame(gameName);
      const viewRadius = envNumber("VIEW_RADIUS", gameDefaultViewRadius(gameName));
      return {
        worldId,
        server: {
          game,
          tickRate,
          viewRadius,
          maxCommandsPerTick,
          ...(authenticate !== undefined ? { authenticate } : {}),
        },
        store: storeHandle.store,
        saveIntervalTicks,
        offlineProgress: offline.enabled ? { maxOfflineMs: offline.maxMs } : false,
      };
    });
    const createdManager = await WorldManager.create({
      worlds: entries,
      logger: createLogger("world-host"),
    });
    manager = createdManager;
    if (traceRoot !== undefined) {
      for (const entry of worlds) {
        if (entry.gameName !== "survival") continue;
        const host = createdManager.get(entry.worldId);
        if (host === undefined) continue;
        const tracePath = join(traceRoot, `${entry.worldId}.jsonl`);
        const recorder = new LiveTraceRecorder({
          path: tracePath,
          worldId: entry.worldId,
          gameId: host.gameId,
          tickRate: host.server.tickRate,
          sampleEveryTicks: traceSampleEvery,
          onError: (context, error) => {
            log.warn("trace recording failed", {
              path: tracePath,
              worldId: entry.worldId,
              context,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        });
        if (recorder.start(host.server.world)) {
          host.setAfterStepHook((server) => {
            recorder.afterStep(server.world);
          });
          log.info("trace recording started", {
            path: tracePath,
            worldId: entry.worldId,
            sampleEveryTicks: traceSampleEvery,
            tick: host.tick,
          });
        } else {
          log.warn("trace recording disabled", {
            path: tracePath,
            worldId: entry.worldId,
          });
        }
        traceRecorders.set(entry.worldId, recorder);
      }
    }
    gateway = new WorldGateway({
      worlds: manager,
      port,
      host: hostname,
      defaultWorldId: worlds[0]?.worldId,
      maxConnectionsPerWorld: maxConnections,
      heartbeatIntervalMs,
      maxBufferedBytes,
      logger: createLogger("world-gateway"),
    });
    address = await gateway.start();
    manager.start();
    if (townAiConfig !== undefined && townAiConfig.enabled) {
      for (const entry of worlds) {
        if (entry.gameName !== "town") continue;
        const townHost = createdManager.get(entry.worldId);
        if (townHost === undefined) continue;
        const service = new TownAIService({
          config: townAiConfig,
          world: townHost.server.world,
          worldId: entry.worldId,
          logger: createLogger("town-ai"),
        });
        service.start();
        townAiServices.push(service);
      }
      log.info("town AI services initialized", {
        ...describeTownAIConfig(townAiConfig),
        worlds: townAiServices.map((service) => ({
          worldId: service.worldId,
          assigned: service.assignedEntityIds.length,
          unknownResidents: service.unknownResidents.length,
        })),
      });
    } else if (townAiConfig !== undefined) {
      log.info("town AI disabled; all residents use the behavior tree", {
        ...describeTownAIConfig(townAiConfig),
      });
    }
  } catch (err) {
    try {
      await stopTownAiServices();
    } catch {
      // best effort
    }
    if (gateway !== null) {
      try {
        await gateway.close();
      } catch {
        // best effort
      }
    }
    if (manager !== null) {
      try {
        await manager.stop();
      } catch {
        // best effort
      }
    }
    finishTraceRecorders();
    storeHandle.close();
    throw err;
  }
  if (manager === null || gateway === null || address === null) {
    storeHandle.close();
    throw new Error("multi-world startup failed unexpectedly");
  }
  const activeManager: WorldManager = manager;
  const activeGateway: WorldGateway = gateway;
  const activeAddress: WorldGatewayAddress = address;

  log.info("persistent world server listening", {
    multiWorld: true,
    worlds: worlds.map((entry) => entry.worldId),
    host: activeAddress.host,
    port: activeAddress.port,
    storeBackend,
    snapshotBackups,
    tickRate,
    maxBufferedBytes,
    authEnabled: authenticate !== undefined,
    accountsEnabled: accounts !== undefined,
    offlineCatchUp: offline.enabled ? { maxHours: offline.maxHours } : false,
  });

  let ops: OpsServer | null = null;
  if (opsPort === -1) {
    log.info("ops server disabled", { reason: "OPS_PORT=-1" });
  } else {
    let candidate: OpsServer | null = null;
    try {
      candidate = new OpsServer({
        manager: activeManager,
        port: opsPort,
        bindHost: opsHost,
        ...(adminToken !== undefined ? { adminToken } : {}),
        ...(accounts !== undefined ? { accounts } : {}),
        logger: createLogger("ops-server"),
      });
      const opsAddress = await candidate.start();
      ops = candidate;
      log.info("ops server listening", {
        multiWorld: true,
        host: opsAddress.host,
        port: opsAddress.port,
        adminEnabled: adminToken !== undefined,
      });
    } catch (err) {
      if (candidate !== null) {
        try {
          await candidate.close();
        } catch {
          // best effort
        }
      }
      try {
        await activeGateway.close();
      } catch {
        // best effort
      }
      try {
        await activeManager.stop();
      } catch {
        // best effort
      }
      try {
        await stopTownAiServices();
      } catch {
        // best effort
      }
      finishTraceRecorders();
      storeHandle.close();
      throw err;
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    let failure: unknown = null;
    try {
      const aiError = await stopTownAiServices();
      if (aiError !== null) throw aiError;
    } catch (err) {
      failure = err;
    }
    try {
      if (ops !== null) await ops.close();
    } catch (err) {
      if (failure === null) failure = err;
    }
    try {
      await activeGateway.close();
    } catch (err) {
      if (failure === null) failure = err;
    }
    try {
      await activeManager.stop();
    } catch (err) {
      if (failure === null) failure = err;
    }
    finishTraceRecorders();
    storeHandle.close();
    if (failure !== null) {
      log.error("shutdown failed", {
        error: failure instanceof Error ? failure.stack : String(failure),
      });
      process.exitCode = 1;
      return;
    }
    const statuses = activeManager.status();
    log.info("shutdown complete", {
      worlds: activeManager.worldIds,
      ticks: statuses.map((status) => ({ worldId: status.worldId, tick: status.tick })),
      saves: statuses.reduce((sum, status) => sum + status.saves, 0),
    });
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

/**
 * Load a `.env` file (cwd by default, or `TOWN_ENV_FILE`) into `process.env`
 * before reading configuration. Existing environment variables always win;
 * a missing file is not an error. Uses Node's built-in parser (no dependency).
 */
function loadDotEnv(): void {
  const file = process.env.TOWN_ENV_FILE ?? ".env";
  if (!existsSync(file)) return;
  process.loadEnvFile(file);
}

async function main(): Promise<void> {
  loadDotEnv();
  const log = createLogger("main");
  const rawWorlds = process.env.WORLDS;
  if (rawWorlds !== undefined && rawWorlds.trim() !== "") {
    await runMultiWorld(log, parseWorldsList(rawWorlds));
    return;
  }
  await runSingleWorld(log);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
