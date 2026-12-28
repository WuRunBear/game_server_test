/**
 * Default server entrypoint: run a game as a persistent world over WebSocket.
 *
 * Environment variables:
 *   GAME                     "survival" (default) or "demo"
 *   PORT                     listen port (default 3000)
 *   HOST                     listen host (default 0.0.0.0)
 *   WORLD_ID                 world/save id (default: game id, e.g. "survival-island")
 *   WORLD_DATA_DIR           data directory for file snapshots and default SQLite DB (default "data/worlds")
 *   WORLD_STORE              persistence backend: "file" (default) or "sqlite"
 *   WORLD_DB_PATH            SQLite database path (default "${WORLD_DATA_DIR}/worlds.sqlite")
 *   SNAPSHOT_BACKUPS         previous snapshots retained per world (default 2; 0 disables)
 *   TICK_RATE                simulation ticks per second (default 20)
 *   VIEW_RADIUS              area-of-interest radius (default: 32 demo, 24 survival)
 *   SAVE_INTERVAL_TICKS      auto-save cadence in ticks (default 1200; 0 disables)
 *   MAX_COMMANDS_PER_TICK    per-participant command budget per tick (default 8)
 *   MAX_CONNECTIONS          max concurrent WebSocket connections (0 = unlimited, default 0)
 *   HEARTBEAT_INTERVAL_MS    WebSocket ping interval; 0 disables dead-client detection (default 30000)
 *   OPS_PORT                 HTTP ops port; -1 disables, 0 picks an ephemeral port (default 3001)
 *   OPS_HOST                 HTTP ops bind host (default 127.0.0.1)
 *   ADMIN_TOKEN              optional bearer token enabling /status and /admin/save;
 *                            when empty/absent admin endpoints are disabled
 *   AUTH_TOKEN               optional shared join token; when set/non-empty, clients
 *                            must send hello.token (never logged)
 */
import { join } from "node:path";
import { demoGame } from "../games/demo/index.js";
import { survivalGame } from "../games/survival/index.js";
import { createLogger } from "./core/logger.js";
import type { GameDefinition } from "./game/definition.js";
import { FileWorldStore } from "./persistence/file-store.js";
import type { WorldStore } from "./persistence/types.js";
import { createTokenAuthenticator } from "./server/auth.js";
import { WorldHost } from "./server/host.js";
import { OpsServer } from "./server/ops-server.js";
import { WsGateway } from "./server/ws-gateway.js";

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
  throw new Error(`Unknown GAME "${name}" (expected "survival" or "demo")`);
}

async function main(): Promise<void> {
  const log = createLogger("main");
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
  const viewRadius = envNumber("VIEW_RADIUS", gameName === "survival" ? 24 : 32);
  const saveIntervalTicks = envInt("SAVE_INTERVAL_TICKS", 1200);
  const maxCommandsPerTick = envInt("MAX_COMMANDS_PER_TICK", 8);
  const maxConnections = envInt("MAX_CONNECTIONS", 0);
  const heartbeatIntervalMs = envInt("HEARTBEAT_INTERVAL_MS", 30000);
  const opsPort = parseOpsPort(process.env.OPS_PORT);
  const opsHost = process.env.OPS_HOST ?? "127.0.0.1";
  if (opsHost.length === 0) throw new Error("Invalid OPS_HOST: must be non-empty");
  const rawAdminToken = process.env.ADMIN_TOKEN;
  const adminToken =
    rawAdminToken !== undefined && rawAdminToken.length > 0 ? rawAdminToken : undefined;
  const rawAuthToken = process.env.AUTH_TOKEN;
  const authToken =
    rawAuthToken !== undefined && rawAuthToken.length > 0 ? rawAuthToken : undefined;

  let store: WorldStore;
  let closableStore: { close(): void } | null = null;
  if (storeBackend === "sqlite") {
    const { SqliteWorldStore } = await import("./persistence/sqlite-store.js");
    const sqlite = new SqliteWorldStore(dbPath, { history: snapshotBackups });
    store = sqlite;
    closableStore = sqlite;
  } else {
    store = new FileWorldStore(dataDir, { backups: snapshotBackups });
  }
  const closeStore = () => {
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
  };
  const host = await WorldHost.create({
    server: {
      game,
      worldId,
      tickRate,
      viewRadius,
      maxCommandsPerTick,
      ...(authToken !== undefined
        ? { authenticate: createTokenAuthenticator(authToken) }
        : {}),
      logger: createLogger("world-server"),
    },
    store,
    saveIntervalTicks,
    logger: createLogger("world-host"),
  });
  const gateway = new WsGateway({
    server: host.server,
    port,
    host: hostname,
    maxConnections,
    heartbeatIntervalMs,
    logger: createLogger("ws-gateway"),
  });
  const address = await gateway.start();
  host.start();
  log.info("persistent world server listening", {
    host: address.host,
    port: address.port,
    worldId,
    gameId: game.id,
    storeBackend,
    snapshotBackups,
    tickRate,
    viewRadius,
    authEnabled: authToken !== undefined,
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
      logger: createLogger("ops-server"),
    });
    try {
      const opsAddress = await candidate.start();
      ops = candidate;
      log.info("ops server listening", {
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
      closeStore();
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
      if (ops !== null) await ops.close();
    } catch (err) {
      failure = err;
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
    closeStore();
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

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
