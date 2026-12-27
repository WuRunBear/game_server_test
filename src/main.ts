/**
 * Default server entrypoint: run a game as a persistent world over WebSocket.
 *
 * Environment variables:
 *   GAME                     "survival" (default) or "demo"
 *   PORT                     listen port (default 3000)
 *   HOST                     listen host (default 0.0.0.0)
 *   WORLD_ID                 world/save id (default: game id, e.g. "survival-island")
 *   WORLD_DATA_DIR           snapshot directory (default "data/worlds")
 *   TICK_RATE                simulation ticks per second (default 20)
 *   VIEW_RADIUS              area-of-interest radius (default: 32 demo, 24 survival)
 *   SAVE_INTERVAL_TICKS      auto-save cadence in ticks (default 1200; 0 disables)
 *   MAX_COMMANDS_PER_TICK    per-participant command budget per tick (default 8)
 */
import { demoGame } from "../games/demo/index.js";
import { survivalGame } from "../games/survival/index.js";
import { createLogger } from "./core/logger.js";
import type { GameDefinition } from "./game/definition.js";
import { FileWorldStore } from "./persistence/file-store.js";
import { WorldHost } from "./server/host.js";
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
  const tickRate = envNumber("TICK_RATE", 20);
  const viewRadius = envNumber("VIEW_RADIUS", gameName === "survival" ? 24 : 32);
  const saveIntervalTicks = envInt("SAVE_INTERVAL_TICKS", 1200);
  const maxCommandsPerTick = envInt("MAX_COMMANDS_PER_TICK", 8);

  const store = new FileWorldStore(dataDir);
  const host = await WorldHost.create({
    server: {
      game,
      worldId,
      tickRate,
      viewRadius,
      maxCommandsPerTick,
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
    logger: createLogger("ws-gateway"),
  });
  const address = await gateway.start();
  host.start();
  log.info("persistent world server listening", {
    host: address.host,
    port: address.port,
    worldId,
    gameId: game.id,
    tickRate,
    viewRadius,
    resumedTick: host.tick,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    try {
      await gateway.close();
      await host.stop();
      log.info("shutdown complete", { worldId, tick: host.tick, saves: host.saves });
    } catch (err) {
      log.error("shutdown failed", { error: err instanceof Error ? err.stack : String(err) });
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
