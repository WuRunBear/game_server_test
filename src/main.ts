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
 *                            192 survival island-town / island-life scenarios, 128 town;
 *                            town's 128 covers the whole 80x80 map)
 *   SAVE_INTERVAL_TICKS      auto-save cadence in ticks (default 1200; 0 disables)
 *   OFFLINE_CATCHUP          offline progress on restore: "1"/"true" (default) or
 *                            "0"/"false" to disable; other values are rejected
 *   OFFLINE_MAX_HOURS        max offline time applied on load, in hours
 *                            (default 24; finite >= 0)
 *   MAX_COMMANDS_PER_TICK    per-participant command budget per tick (default 8)
 *   MAX_MESSAGES_PER_TICK    inbound frame budget per connection per tick (default 128)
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
 *   SURVIVAL_SCENARIO        optional survival scenario: "island-town" runs the
 *                            island-town NPC town scenario (game id
 *                            "survival-island-town", default 300 villagers);
 *                            "island-life" runs the living-island scenario
 *                            (game id "survival-island-life", default 50
 *                            islanders + local ecology + animal food web);
 *                            unset/empty keeps the default survival-island game
 *   SURVIVAL_TOWN_SEED       island-town scenario map/NPC seed (non-negative
 *                            safe integer; default 0x70a175)
 *   SURVIVAL_TOWN_MAP_SIZE   island-town square island size, 64..192 (default 128)
 *   SURVIVAL_TOWN_NPC_COUNT  island-town villagers, 2..400 (default 300)
 *   SURVIVAL_LIFE_SEED       island-life scenario map/NPC seed (non-negative
 *                            safe integer; default 0x1f1fe)
 *   SURVIVAL_LIFE_MAP_SIZE   island-life square island size, 64..192 (default 128)
 *   SURVIVAL_LIFE_NPC_COUNT  island-life islanders, 2..200 (default 50)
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
 *   TOWN_HISTORY             "1"/"true"/"on" (default) or "0"/"false"/"off" to
 *                            disable per-day town history directories (daily
 *                            trace.jsonl with meta + samples + replayable events).
 *                            Only town worlds record history.
 *   TOWN_HISTORY_DIR         base directory for town history; each world writes
 *                            to <dir>/<worldId>/ (default "${WORLD_DATA_DIR}/town-history")
 *   TOWN_HISTORY_SAMPLE_EVERY positive integer ticks between history samples
 *                            (default: ~120 samples/day, min 120 ticks)
 *   TOWN_HISTORY_RETENTION_DAYS keep at most this many day directories, pruning
 *                            oldest closed days (default 30; 0 = keep all)
 *   SLOW_TICK_MS             tick duration above which a tick counts/logs as slow
 *                            (default 50; finite > 0)
 *   SLOW_TICK_COOLDOWN_MS    minimum ms between slow-tick warnings (default 5000)
 *   SLOW_TICK_TOP_SYSTEMS    number of slowest systems included in slow warnings
 *                            (default 5; integer >= 1)
 *   SIGHUP                   reload allowlisted runtime config keys (SLOW_TICK_*,
 *                            VIEW_RADIUS, MAX_COMMANDS_PER_TICK,
 *                            MAX_MESSAGES_PER_TICK) from TOWN_ENV_FILE/.env
 *                            (only those keys; invalid values keep old config)
 *   POST /admin/config/reload admin route to apply partial overrides or
 *                            reload allowlisted keys from process env
 *   TRANSFER_TICKET_TTL_TICKS transfer ticket lifetime in destination-world ticks
 *                            (default 1200; positive integer)
 *   SHARD_TRANSFER_ENDPOINTS JSON object mapping target worldId -> internal
 *                            destination base URL (e.g.
 *                            {"beta":"http://127.0.0.1:3201"}) for cross-shard
 *                            transfers. Must be paired with SHARD_TRANSFER_SECRET.
 *   SHARD_TRANSFER_SECRET    shared internal bearer secret for destination
 *                            `/internal/transfers/*` endpoints; never logged.
 *                            Absent/empty disables internal transfer endpoints.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createLogger, type Logger } from "./core/logger.js";
import type { World } from "./core/world.js";
import type { TownAIConfig, TownHistoryRecorder } from "../games/town/index.js";
import type { GameDefinition } from "./game/definition.js";
import { FileWorldStore } from "./persistence/file-store.js";
import type { WorldStore } from "./persistence/types.js";
import { acquireWorldLocks, type WorldLock } from "./persistence/world-lock.js";
import { AccountService, createAccountAuthenticator } from "./server/accounts.js";
import { createControllerTokenAuthenticator, createTokenAuthenticator, type Authenticator } from "./server/auth.js";
import { WorldHost } from "./server/host.js";
import { OpsServer } from "./server/ops-server.js";
import { DEFAULT_MAX_BUFFERED_BYTES } from "./server/backpressure.js";
import { WorldGateway, type WorldGatewayAddress } from "./server/world-gateway.js";
import {
  createHttpTransferResolver,
  type TransferTargetResolver,
} from "./server/transfer.js";
import { WorldManager, type ManagedWorldEntry } from "./server/world-manager.js";
import { reloadRuntimeConfigEnvFile } from "./server/runtime-config.js";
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

interface TransferEnvConfig {
  transferResolver?: TransferTargetResolver;
  internalSecret?: string;
  ticketTtlTicks?: number;
}

function parseTransferEnv(): TransferEnvConfig {
  const rawEndpoints = process.env.SHARD_TRANSFER_ENDPOINTS;
  const rawSecret = process.env.SHARD_TRANSFER_SECRET;
  const hasEndpoints = rawEndpoints !== undefined && rawEndpoints.trim().length > 0;
  const hasSecret = rawSecret !== undefined && rawSecret.length > 0;
  if (hasEndpoints !== hasSecret) {
    throw new Error(
      "SHARD_TRANSFER_ENDPOINTS and SHARD_TRANSFER_SECRET must be configured together",
    );
  }
  let transferResolver: TransferTargetResolver | undefined;
  let internalSecret: string | undefined;
  if (hasEndpoints && hasSecret) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawEndpoints!);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid SHARD_TRANSFER_ENDPOINTS JSON: ${reason}`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid SHARD_TRANSFER_ENDPOINTS: expected a JSON object");
    }
    const endpoints: Record<string, string> = {};
    for (const [worldId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (worldId.length === 0 || typeof value !== "string" || value.length === 0) {
        throw new Error(
          `Invalid SHARD_TRANSFER_ENDPOINTS entry for "${worldId}": expected a non-empty URL string`,
        );
      }
      endpoints[worldId] = value;
    }
    if (Object.keys(endpoints).length === 0) {
      throw new Error("Invalid SHARD_TRANSFER_ENDPOINTS: must contain at least one world endpoint");
    }
    transferResolver = createHttpTransferResolver({ endpoints, secret: rawSecret! });
    internalSecret = rawSecret!;
  }
  let ticketTtlTicks: number | undefined;
  const rawTtl = process.env.TRANSFER_TICKET_TTL_TICKS;
  if (rawTtl !== undefined && rawTtl !== "") {
    const parsed = Number(rawTtl);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid TRANSFER_TICKET_TTL_TICKS: ${rawTtl} (expected a positive integer)`,
      );
    }
    ticketTtlTicks = parsed;
  }
  return {
    ...(transferResolver !== undefined ? { transferResolver } : {}),
    ...(internalSecret !== undefined ? { internalSecret } : {}),
    ...(ticketTtlTicks !== undefined ? { ticketTtlTicks } : {}),
  };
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

type DemoModule = typeof import("../games/demo/index.js");
type SurvivalModule = typeof import("../games/survival/index.js");
type TownModule = typeof import("../games/town/index.js");

let demoModulePromise: Promise<DemoModule> | undefined;
let survivalModulePromise: Promise<SurvivalModule> | undefined;
let townModulePromise: Promise<TownModule> | undefined;

function loadDemoModule(): Promise<DemoModule> {
  demoModulePromise ??= import("../games/demo/index.js");
  return demoModulePromise;
}

function loadSurvivalModule(): Promise<SurvivalModule> {
  survivalModulePromise ??= import("../games/survival/index.js");
  return survivalModulePromise;
}

function loadTownModule(): Promise<TownModule> {
  townModulePromise ??= import("../games/town/index.js");
  return townModulePromise;
}

async function pickGame(name: string): Promise<GameDefinition> {
  if (name === "survival") return (await loadSurvivalModule()).survivalGame;
  if (name === "demo") return (await loadDemoModule()).demoGame;
  if (name === "town") return (await loadTownModule()).townGame;
  throw new Error(`Unknown GAME "${name}" (expected "survival", "demo" or "town")`);
}

async function gameDefaultViewRadius(gameName: string): Promise<number> {
  if (gameName === "survival") {
    return (await loadSurvivalModule()).SURVIVAL_DEFAULT_VIEW_RADIUS;
  }
  if (gameName === "town") return (await loadTownModule()).TOWN_DEFAULT_VIEW_RADIUS;
  return 32;
}

const DEFAULT_TRACE_SAMPLE_EVERY_TICKS = 120;

function parseTraceSampleEvery(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TRACE_SAMPLE_EVERY_TICKS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid TRACE_SAMPLE_EVERY: ${raw} (expected a positive integer)`);
  }
  return value;
}

function parseTraceRecordPath(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (raw.includes("\0")) {
    throw new Error("Invalid TRACE_RECORD_PATH: path must not contain NUL bytes");
  }
  return raw;
}

interface TownHistoryEnvConfig {
  enabled: boolean;
  baseDir: string;
  sampleEvery: number | undefined;
  retentionDays: number;
}

function parseTownHistoryConfig(env: NodeJS.ProcessEnv, dataDir: string): TownHistoryEnvConfig {
  let enabled = true;
  const toggleRaw = env.TOWN_HISTORY;
  if (toggleRaw !== undefined && toggleRaw.trim() !== "") {
    const normalized = toggleRaw.trim().toLowerCase();
    if (normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no") {
      enabled = false;
    } else if (
      normalized === "1" ||
      normalized === "true" ||
      normalized === "on" ||
      normalized === "yes"
    ) {
      enabled = true;
    } else {
      throw new Error(
        `Invalid TOWN_HISTORY: ${toggleRaw} (expected 0/1/true/false/on/off)`,
      );
    }
  }
  const rawDir = env.TOWN_HISTORY_DIR;
  const baseDir =
    rawDir !== undefined && rawDir.trim() !== "" ? rawDir.trim() : join(dataDir, "town-history");
  if (baseDir.includes("\0")) {
    throw new Error("Invalid TOWN_HISTORY_DIR: must not contain NUL bytes");
  }
  let sampleEvery: number | undefined;
  const rawSampleEvery = env.TOWN_HISTORY_SAMPLE_EVERY;
  if (rawSampleEvery !== undefined && rawSampleEvery.trim() !== "") {
    const value = Number(rawSampleEvery);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(
        `Invalid TOWN_HISTORY_SAMPLE_EVERY: ${rawSampleEvery} (expected a positive integer)`,
      );
    }
    sampleEvery = value;
  }
  let retentionDays = 30;
  const rawRetention = env.TOWN_HISTORY_RETENTION_DAYS;
  if (rawRetention !== undefined && rawRetention.trim() !== "") {
    const value = Number(rawRetention);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(
        `Invalid TOWN_HISTORY_RETENTION_DAYS: ${rawRetention} (expected an integer >= 0)`,
      );
    }
    retentionDays = value;
  }
  return { enabled, baseDir, sampleEvery, retentionDays };
}

function createTownHistoryRecorder(
  townModule: TownModule,
  worldId: string,
  tickRate: number,
  config: TownHistoryEnvConfig,
  log: Logger,
): TownHistoryRecorder | undefined {
  const resolved = townModule.resolveTownGameOptions();
  const map = townModule.generateTownMap(resolved.seed);
  const ticksPerDay = townModule.TOWN_TICKS_PER_DAY;
  const sampleEveryTicks = config.sampleEvery ?? townModule.defaultTownHistorySampleEvery(ticksPerDay);
  const root = join(config.baseDir, worldId);
  try {
    const recorder = new townModule.TownHistoryRecorder({
      root,
      worldId,
      tickRate,
      ticksPerDay,
      sampleEveryTicks,
      map,
      seed: resolved.seed,
      config: {
        residentCount: resolved.residentCount,
        wildlifeCount: resolved.wildlifeCount,
        domesticCount: resolved.domesticCount,
      },
      retentionDays: config.retentionDays,
      onError: (context, error) => {
        log.warn("town history failed", {
          worldId,
          root,
          context,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    log.info("town history recording started", {
      worldId,
      root,
      ticksPerDay,
      sampleEveryTicks,
      retentionDays: config.retentionDays,
    });
    return recorder;
  } catch (error) {
    log.warn("town history disabled", {
      worldId,
      root,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

interface TownAIServiceLike {
  readonly worldId: string;
  readonly assignedEntityIds: readonly number[];
  readonly unknownResidents: readonly string[];
  start(): void;
  stop(): Promise<void>;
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

async function acquireStartupWorldLocks(
  dataDir: string,
  worldIds: readonly string[],
  log: Logger,
): Promise<WorldLock[]> {
  try {
    const locks = await acquireWorldLocks(dataDir, worldIds);
    log.info("world locks acquired", {
      dataDir,
      worlds: locks.map((lock) => ({ worldId: lock.worldId, lockPath: lock.path })),
    });
    return locks;
  } catch (error) {
    log.error("world lock acquisition failed", {
      dataDir,
      worlds: [...worldIds],
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function releaseStartupWorldLocks(locks: WorldLock[], log: Logger): Promise<unknown> {
  let firstError: unknown = null;
  for (const lock of locks.splice(0).reverse()) {
    try {
      await lock.release();
    } catch (error) {
      log.error("failed to release world lock", {
        worldId: lock.worldId,
        lockPath: lock.path,
        error: error instanceof Error ? error.message : String(error),
      });
      if (firstError === null) firstError = error;
    }
  }
  return firstError;
}

async function runSingleWorld(log: Logger): Promise<void> {
  const gameName = process.env.GAME ?? "survival";
  const game = await pickGame(gameName);
  const townModule = gameName === "town" ? await loadTownModule() : undefined;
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
  const viewRadius = envNumber("VIEW_RADIUS", await gameDefaultViewRadius(gameName));
  const saveIntervalTicks = envInt("SAVE_INTERVAL_TICKS", 1200);
  const maxCommandsPerTick = envInt("MAX_COMMANDS_PER_TICK", 8);
  const maxMessagesPerTick = envInt("MAX_MESSAGES_PER_TICK", 128);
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
  const rawControllerToken = process.env.CONTROLLER_TOKEN;
  const controllerToken =
    rawControllerToken !== undefined && rawControllerToken.length > 0
      ? rawControllerToken
      : undefined;
  const rawAccountsFile = process.env.ACCOUNTS_FILE;
  const accountsFile =
    rawAccountsFile !== undefined && rawAccountsFile.length > 0 ? rawAccountsFile : undefined;
  const offline = parseOfflineConfig();
  const transferEnv = parseTransferEnv();
  const townAiConfig: TownAIConfig | undefined =
    townModule !== undefined ? townModule.parseTownAIConfig(process.env) : undefined;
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
  const townHistoryConfig =
    townModule !== undefined ? parseTownHistoryConfig(process.env, dataDir) : undefined;
  const accounts =
    accountsFile !== undefined ? await AccountService.open({ filePath: accountsFile }) : undefined;
  const baseAuthenticate: Authenticator | undefined =
    accounts !== undefined
      ? createAccountAuthenticator(accounts)
      : authToken !== undefined
        ? createTokenAuthenticator(authToken)
        : undefined;
  const authenticate: Authenticator | undefined =
    controllerToken !== undefined
      ? createControllerTokenAuthenticator(controllerToken, baseAuthenticate)
      : baseAuthenticate;

  const locks = await acquireStartupWorldLocks(dataDir, [worldId], log);
  let storeHandle: OpenedStore | null = null;
  let host: WorldHost | null = null;
  let gateway: WsGateway | null = null;
  let townAi: TownAIServiceLike | undefined;
  let townHistory: TownHistoryRecorder | undefined;
  let traceRecorder: { finish(world: World): void } | undefined;

  try {
    const createdStore = await openStore(storeBackend, dataDir, dbPath, snapshotBackups, log);
    storeHandle = createdStore;
    if (
      townModule !== undefined &&
      townHistoryConfig !== undefined &&
      townHistoryConfig.enabled
    ) {
      townHistory = createTownHistoryRecorder(townModule, worldId, tickRate, townHistoryConfig, log);
    }
    const createdHost = await WorldHost.create({
      server: {
        game,
        worldId,
        tickRate,
        viewRadius,
        maxCommandsPerTick,
        maxMessagesPerTick,
        ...(authenticate !== undefined ? { authenticate } : {}),
        ...(transferEnv.ticketTtlTicks !== undefined
          ? { transferTicketTtlTicks: transferEnv.ticketTtlTicks }
          : {}),
        ...(townHistory !== undefined
          ? { onGameEvent: (event) => townHistory!.onGameEvent(event) }
          : {}),
        logger: createLogger("world-server"),
      },
      store: createdStore.store,
      saveIntervalTicks,
      offlineProgress: offline.enabled ? { maxOfflineMs: offline.maxMs } : false,
      ...(transferEnv.transferResolver !== undefined
        ? { transferResolver: transferEnv.transferResolver }
        : {}),
      logger: createLogger("world-host"),
    });
    host = createdHost;
    if (townHistory !== undefined) {
      const recorder = townHistory;
      createdHost.setAfterStepHook((server) => {
        recorder.afterStep(server.world, server.world.tick);
      });
    }
    if (townModule !== undefined && townAiConfig !== undefined && townAiConfig.enabled) {
      townAi = new townModule.TownAIService({
        config: townAiConfig,
        world: createdHost.server.world,
        worldId,
        logger: createLogger("town-ai"),
      });
    } else if (townModule !== undefined && townAiConfig !== undefined) {
      log.info("town AI disabled; all residents use the behavior tree", {
        worldId,
        ...townModule.describeTownAIConfig(townAiConfig),
      });
    }
    if (tracePath !== undefined) {
      const survivalModule = await loadSurvivalModule();
      const recorder = new survivalModule.LiveTraceRecorder({
        path: tracePath,
        worldId,
        gameId: game.id,
        tickRate: createdHost.server.tickRate,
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
      if (recorder.start(createdHost.server.world)) {
        createdHost.setAfterStepHook((server) => {
          recorder.afterStep(server.world);
        });
        log.info("trace recording started", {
          path: tracePath,
          worldId,
          sampleEveryTicks: traceSampleEvery,
          tick: createdHost.tick,
        });
      } else {
        log.warn("trace recording disabled", { path: tracePath, worldId });
      }
      traceRecorder = recorder;
    }
    const createdGateway = new WsGateway({
      server: createdHost.server,
      port,
      host: hostname,
      maxConnections,
      heartbeatIntervalMs,
      maxBufferedBytes,
      logger: createLogger("ws-gateway"),
    });
    gateway = createdGateway;
    const address = await createdGateway.start();
    createdHost.start();
    if (townAi !== undefined && townAiConfig !== undefined) {
      townAi.start();
      log.info("town AI service initialized", {
        worldId,
        ...(townModule !== undefined ? townModule.describeTownAIConfig(townAiConfig) : {}),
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
      resumedTick: createdHost.tick,
    });
  } catch (err) {
    if (townAi !== undefined) {
      const service = townAi;
      townAi = undefined;
      try {
        await service.stop();
      } catch {
        // best effort
      }
    }
    if (gateway !== null) {
      try {
        await gateway.close();
      } catch {
        // best effort
      }
    }
    if (host !== null) {
      try {
        await host.stop();
      } catch {
        // best effort
      }
    }
    if (traceRecorder !== undefined && host !== null) {
      try {
        traceRecorder.finish(host.server.world);
      } catch {
        // best effort
      }
      traceRecorder = undefined;
    }
    if (townHistory !== undefined && host !== null) {
      try {
        townHistory.finish(host.server.world, host.server.world.tick);
      } catch {
        // best effort
      }
      townHistory = undefined;
    }
    if (storeHandle !== null) {
      storeHandle.close();
      storeHandle = null;
    }
    await releaseStartupWorldLocks(locks, log);
    throw err;
  }
  if (storeHandle === null || host === null || gateway === null) {
    await releaseStartupWorldLocks(locks, log);
    throw new Error("single-world startup failed unexpectedly");
  }
  const activeStore = storeHandle;
  const activeHost = host;
  const activeGateway = gateway;

  let ops: OpsServer | null = null;
  if (opsPort === -1) {
    log.info("ops server disabled", { reason: "OPS_PORT=-1" });
  } else {
    const candidate = new OpsServer({
      host: activeHost,
      port: opsPort,
      bindHost: opsHost,
      ...(adminToken !== undefined ? { adminToken } : {}),
      ...(transferEnv.internalSecret !== undefined
        ? { internalToken: transferEnv.internalSecret }
        : {}),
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
        await activeGateway.close();
      } catch {
        // best effort
      }
      try {
        await activeHost.stop();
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
      activeStore.close();
      await releaseStartupWorldLocks(locks, log);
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
      await activeGateway.close();
    } catch (err) {
      if (failure === null) failure = err;
    }
    try {
      await activeHost.stop();
    } catch (err) {
      if (failure === null) failure = err;
    }
    if (traceRecorder !== undefined) {
      const recorder = traceRecorder;
      traceRecorder = undefined;
      try {
        recorder.finish(activeHost.server.world);
      } catch (err) {
        if (failure === null) failure = err;
      }
    }
    if (townHistory !== undefined) {
      const recorder = townHistory;
      townHistory = undefined;
      try {
        recorder.finish(activeHost.server.world, activeHost.server.world.tick);
      } catch (err) {
        if (failure === null) failure = err;
      }
    }
    activeStore.close();
    const lockError = await releaseStartupWorldLocks(locks, log);
    if (failure === null && lockError !== null) failure = lockError;
    if (failure !== null) {
      log.error("shutdown failed", {
        error: failure instanceof Error ? failure.stack : String(failure),
      });
      process.exitCode = 1;
      return;
    }
    log.info("shutdown complete", { worldId, tick: activeHost.tick, saves: activeHost.saves });
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP", () => {
    if (shuttingDown) return;
    try {
      const result = reloadRuntimeConfigEnvFile({
        ...(process.env.TOWN_ENV_FILE !== undefined
          ? { envFile: process.env.TOWN_ENV_FILE }
          : {}),
        env: process.env,
      });
      const config = activeHost.reloadConfig(result.patch);
      log.info("runtime config reloaded", {
        source: "SIGHUP",
        envFile: result.envFile,
        fileLoaded: result.fileLoaded,
        changed: Object.keys(result.patch),
        worldId,
        config,
      });
    } catch (err) {
      log.error("runtime config reload failed", {
        source: "SIGHUP",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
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
  const maxMessagesPerTick = envInt("MAX_MESSAGES_PER_TICK", 128);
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
  const rawControllerToken = process.env.CONTROLLER_TOKEN;
  const controllerToken =
    rawControllerToken !== undefined && rawControllerToken.length > 0
      ? rawControllerToken
      : undefined;
  const rawAccountsFile = process.env.ACCOUNTS_FILE;
  const accountsFile =
    rawAccountsFile !== undefined && rawAccountsFile.length > 0 ? rawAccountsFile : undefined;
  const offline = parseOfflineConfig();
  const transferEnv = parseTransferEnv();
  const townModule = worlds.some((entry) => entry.gameName === "town")
    ? await loadTownModule()
    : undefined;
  const townAiConfig: TownAIConfig | undefined =
    townModule !== undefined ? townModule.parseTownAIConfig(process.env) : undefined;
  const traceRoot = parseTraceRecordPath(process.env.TRACE_RECORD_PATH);
  const traceSampleEvery = parseTraceSampleEvery(process.env.TRACE_SAMPLE_EVERY);
  if (traceRoot !== undefined && !worlds.some((entry) => entry.gameName === "survival")) {
    throw new Error(
      "TRACE_RECORD_PATH is set but WORLDS contains no survival world to record",
    );
  }
  const traceSurvivalModule = traceRoot !== undefined ? await loadSurvivalModule() : undefined;
  const townHistoryConfig =
    townModule !== undefined ? parseTownHistoryConfig(process.env, dataDir) : undefined;
  if (accountsFile !== undefined && authToken !== undefined) {
    log.warn("ACCOUNTS_FILE is set; AUTH_TOKEN is ignored");
  }
  const accounts =
    accountsFile !== undefined ? await AccountService.open({ filePath: accountsFile }) : undefined;

  const baseAuthenticate: Authenticator | undefined =
    accounts !== undefined
      ? createAccountAuthenticator(accounts)
      : authToken !== undefined
        ? createTokenAuthenticator(authToken)
        : undefined;
  const authenticate: Authenticator | undefined =
    controllerToken !== undefined
      ? createControllerTokenAuthenticator(controllerToken, baseAuthenticate)
      : baseAuthenticate;

  const locks = await acquireStartupWorldLocks(
    dataDir,
    worlds.map((entry) => entry.worldId),
    log,
  );
  let storeHandle: OpenedStore;
  try {
    storeHandle = await openStore(storeBackend, dataDir, dbPath, snapshotBackups, log);
  } catch (err) {
    await releaseStartupWorldLocks(locks, log);
    throw err;
  }
  let manager: WorldManager | null = null;
  let gateway: WorldGateway | null = null;
  let address: WorldGatewayAddress | null = null;
  const townAiServices: TownAIServiceLike[] = [];
  const stopTownAiServices = async (): Promise<unknown> => {
    let firstError: unknown = null;
    const services = townAiServices.splice(0);
    const results = await Promise.allSettled(services.map((service) => service.stop()));
    for (const result of results) {
      if (result.status === "rejected" && firstError === null) firstError = result.reason;
    }
    return firstError;
  };
  const traceRecorders = new Map<string, { finish(world: World): void }>();
  const finishTraceRecorders = (): void => {
    if (manager !== null) {
      for (const [worldId, recorder] of traceRecorders) {
        const host = manager.get(worldId);
        if (host !== undefined) recorder.finish(host.server.world);
      }
    }
    traceRecorders.clear();
  };
  const townHistoryRecorders = new Map<string, TownHistoryRecorder>();
  const finishTownHistoryRecorders = (): void => {
    if (manager !== null) {
      for (const [worldId, recorder] of townHistoryRecorders) {
        const host = manager.get(worldId);
        if (host !== undefined) recorder.finish(host.server.world, host.server.world.tick);
      }
    }
    townHistoryRecorders.clear();
  };
  try {
    const entries: ManagedWorldEntry[] = [];
    for (const { worldId, gameName } of worlds) {
      const game = await pickGame(gameName);
      const viewRadius = envNumber("VIEW_RADIUS", await gameDefaultViewRadius(gameName));
      if (
        gameName === "town" &&
        townModule !== undefined &&
        townHistoryConfig !== undefined &&
        townHistoryConfig.enabled
      ) {
        const recorder = createTownHistoryRecorder(
          townModule,
          worldId,
          tickRate,
          townHistoryConfig,
          log,
        );
        if (recorder !== undefined) townHistoryRecorders.set(worldId, recorder);
      }
      const townHistory = townHistoryRecorders.get(worldId);
      entries.push({
        worldId,
        server: {
          game,
          tickRate,
          viewRadius,
          maxCommandsPerTick,
          maxMessagesPerTick,
          ...(authenticate !== undefined ? { authenticate } : {}),
          ...(transferEnv.ticketTtlTicks !== undefined
            ? { transferTicketTtlTicks: transferEnv.ticketTtlTicks }
            : {}),
          ...(townHistory !== undefined
            ? { onGameEvent: (event) => townHistory.onGameEvent(event) }
            : {}),
        },
        store: storeHandle.store,
        saveIntervalTicks,
        offlineProgress: offline.enabled ? { maxOfflineMs: offline.maxMs } : false,
      });
    }
    const createdManager = await WorldManager.create({
      worlds: entries,
      ...(transferEnv.transferResolver !== undefined
        ? { transferResolver: transferEnv.transferResolver }
        : {}),
      logger: createLogger("world-host"),
    });
    manager = createdManager;
    for (const [worldId, recorder] of townHistoryRecorders) {
      const host = createdManager.get(worldId);
      if (host === undefined) continue;
      host.setAfterStepHook((server) => {
        recorder.afterStep(server.world, server.world.tick);
      });
    }
    if (traceRoot !== undefined) {
      for (const entry of worlds) {
        if (entry.gameName !== "survival") continue;
        const host = createdManager.get(entry.worldId);
        if (host === undefined) continue;
        const tracePath = join(traceRoot, `${entry.worldId}.jsonl`);
        if (traceSurvivalModule === undefined) {
          throw new Error("trace recorder module was not loaded");
        }
        const recorder = new traceSurvivalModule.LiveTraceRecorder({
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
    if (townModule !== undefined && townAiConfig !== undefined && townAiConfig.enabled) {
      for (const entry of worlds) {
        if (entry.gameName !== "town") continue;
        const townHost = createdManager.get(entry.worldId);
        if (townHost === undefined) continue;
        const service = new townModule.TownAIService({
          config: townAiConfig,
          world: townHost.server.world,
          worldId: entry.worldId,
          logger: createLogger("town-ai"),
        });
        service.start();
        townAiServices.push(service);
      }
      log.info("town AI services initialized", {
        ...townModule.describeTownAIConfig(townAiConfig),
        worlds: townAiServices.map((service) => ({
          worldId: service.worldId,
          assigned: service.assignedEntityIds.length,
          unknownResidents: service.unknownResidents.length,
        })),
      });
    } else if (townModule !== undefined && townAiConfig !== undefined) {
      log.info("town AI disabled; all residents use the behavior tree", {
        ...townModule.describeTownAIConfig(townAiConfig),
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
    try {
      finishTraceRecorders();
    } catch {
      // best effort
    }
    try {
      finishTownHistoryRecorders();
    } catch {
      // best effort
    }
    storeHandle.close();
    await releaseStartupWorldLocks(locks, log);
    throw err;
  }
  if (manager === null || gateway === null || address === null) {
    storeHandle.close();
    await releaseStartupWorldLocks(locks, log);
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
        ...(transferEnv.internalSecret !== undefined
          ? { internalToken: transferEnv.internalSecret }
          : {}),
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
      try {
        finishTraceRecorders();
      } catch {
        // best effort
      }
      try {
        finishTownHistoryRecorders();
      } catch {
        // best effort
      }
      storeHandle.close();
      await releaseStartupWorldLocks(locks, log);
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
    try {
      finishTraceRecorders();
    } catch (err) {
      if (failure === null) failure = err;
    }
    try {
      finishTownHistoryRecorders();
    } catch (err) {
      if (failure === null) failure = err;
    }
    storeHandle.close();
    const lockError = await releaseStartupWorldLocks(locks, log);
    if (failure === null && lockError !== null) failure = lockError;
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
  process.on("SIGHUP", () => {
    if (shuttingDown) return;
    try {
      const result = reloadRuntimeConfigEnvFile({
        ...(process.env.TOWN_ENV_FILE !== undefined
          ? { envFile: process.env.TOWN_ENV_FILE }
          : {}),
        env: process.env,
      });
      const hosts = activeManager.list();
      const configs = hosts.map((host) => ({
        worldId: host.worldId,
        config: host.reloadConfig(result.patch),
      }));
      log.info("runtime config reloaded", {
        source: "SIGHUP",
        envFile: result.envFile,
        fileLoaded: result.fileLoaded,
        changed: Object.keys(result.patch),
        worlds: configs.map((entry) => ({ worldId: entry.worldId, config: entry.config })),
      });
    } catch (err) {
      log.error("runtime config reload failed", {
        source: "SIGHUP",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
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
