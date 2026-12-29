/**
 * Scale benchmark, soak and chaos/recovery harness for the persistent world
 * server.
 *
 * Modes:
 *   --mode benchmark  In-process real WorldHost + WsGateway/WorldGateway with
 *                     ~10k entities, real WebSocket clients, tick timing
 *                     samples, RSS, AOI/replication bandwidth and snapshot
 *                     timing/size measurements (default).
 *   --mode soak       Same in-process load with random client churn/reconnects,
 *                     command bursts and periodic snapshot saves.
 *   --mode chaos      Spawns a real child server process, drives WebSocket
 *                     clients with churn/commands, kills it (SIGKILL) then
 *                     restarts from snapshot, verifies recovery, runs a
 *                     graceful SIGTERM cycle, then corrupts the primary
 *                     snapshot and verifies fail-fast startup and backup
 *                     recovery via scripts/restore-backup.ts.
 *
 * World selection:
 *   --scale <n>       Survival world scale (0.5..8; scale 8 is ~10.2k entities,
 *                     512x512 + 256x256 maps). Sets SURVIVAL_WORLD_SCALE.
 *   --entities <n>    Synthetic benchmark world with n static entities
 *                     (default 10000). Mutually exclusive with --scale.
 *   --game <name>     Explicit game: survival | synthetic (inferred from
 *                     --scale / --entities otherwise; default synthetic).
 *   --worlds <n>      Host n worlds in the same process (default 1; >1 uses
 *                     WorldManager + WorldGateway multi-world routing).
 *
 * Load options:
 *   --clients <n>             Concurrent WebSocket clients (default 16)
 *   --seconds <n>             Load duration seconds (default 10; 0 = setup only)
 *   --command-hz <n>          Per-client commands/sec (default 2; 0 disables)
 *   --burst-every-ms <n>      Burst interval ms; 0 disables bursts (default 0)
 *   --burst-size <n>          Commands per burst (1..8, default 4)
 *   --churn                   Random disconnect/reconnect churn (soak/benchmark)
 *   --no-churn                Disable churn (chaos mode enables churn by default)
 *   --churn-interval-ms <n>   Average ms between churn drops (default 400)
 *   --save-every-ms <n>       Periodic saveNow interval during load (default 0)
 *   --save-interval-ticks <n> Child auto-save interval in chaos mode (default 20)
 *   --no-snapshot             Skip final snapshot measurement (benchmark/soak)
 *   --max-buffered-bytes <n>  WsGateway outbound backpressure cap (default 2MiB)
 *   --json                    Print JSON summary
 *   --keep-data               Keep temporary data directory (path in summary)
 *   --help                    Show usage
 *
 * Survival LOD/active-radius flags (exported as env to survival module/child):
 *   --active-radius <n>       SURVIVAL_ACTIVE_RADIUS
 *   --lod-sector <n>          SURVIVAL_LOD_SECTOR (sector ActivityGrid LOD)
 *   --lod-radius <n>          SURVIVAL_LOD_RADIUS
 *   --lod-linger <n>          SURVIVAL_LOD_LINGER_TICKS
 *
 * Internal:
 *   --child-server            Run the child server process used by chaos mode.
 *
 * Exit code 0 when all invariants pass, 1 on invariant/runtime failure,
 * 2 on invalid CLI arguments.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import WebSocket, { type RawData } from "ws";
import { defineComponent } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import type { EntityId } from "../src/core/types.js";
import { World } from "../src/core/world.js";
import { defineGame, type GameContext, type GameDefinition, type SessionInfo } from "../src/game/definition.js";
import { encodeSnapshotStorage } from "../src/persistence/codec.js";
import { FileWorldStore } from "../src/persistence/file-store.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WsGateway } from "../src/server/ws-gateway.js";
import { WorldGateway } from "../src/server/world-gateway.js";
import { WorldManager } from "../src/server/world-manager.js";

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const USAGE = `Usage: pnpm exec tsx scripts/soak-test.ts [options]

Modes:
  --mode benchmark|soak|chaos      Scenario (default benchmark)

World:
  --scale <0.5..8>                 Survival scale (scale 8 ~= 10.2k entities)
  --entities <1..50000>            Synthetic static entities (default 10000)
  --game survival|synthetic        Explicit game selection
  --worlds <1..16>                 Number of worlds (default 1)

Load:
  --clients <1..256>               WebSocket clients (default 16)
  --seconds <0..3600>              Load duration seconds (default 10)
  --command-hz <0..1000>           Commands/sec per client (default 2)
  --burst-every-ms <0..60000>      Burst interval ms, 0 disables (default 0)
  --burst-size <1..8>              Commands per burst (default 4)
  --churn / --no-churn             Random disconnect/reconnect churn
  --churn-interval-ms <50..60000>  Average ms between churn drops (default 400)
  --save-every-ms <0..60000>       Periodic saves during load (default 0)
  --save-interval-ticks <0..100000> Child auto-save interval in chaos (default 20)
  --no-snapshot                    Skip final snapshot measurement
  --max-buffered-bytes <0..n>      Outbound buffered-bytes cap (default 2097152)
  --json                           Print JSON summary
  --keep-data                      Keep temporary data directory
  --help                           Show this help

Survival LOD flags (forwarded as SURVIVAL_* env):
  --active-radius <n>              SURVIVAL_ACTIVE_RADIUS
  --lod-sector <n>                 SURVIVAL_LOD_SECTOR
  --lod-radius <n>                 SURVIVAL_LOD_RADIUS
  --lod-linger <n>                 SURVIVAL_LOD_LINGER_TICKS

Examples:
  pnpm exec tsx scripts/soak-test.ts --scale 8 --clients 32 --seconds 20 --json
  pnpm exec tsx scripts/soak-test.ts --entities 10000 --clients 32 --seconds 20 --churn --save-every-ms 1000 --json
  pnpm exec tsx scripts/soak-test.ts --mode chaos --scale 8 --clients 16 --seconds 6 --json
`;

type Mode = "benchmark" | "soak" | "chaos" | "child";
type GameKind = "survival" | "synthetic";

export interface SoakOptions {
  mode: Mode;
  game: GameKind;
  scale?: number;
  entities: number;
  worlds: number;
  clients: number;
  seconds: number;
  commandHz: number;
  burstEveryMs: number;
  burstSize: number;
  churn: boolean;
  churnExplicit: boolean;
  churnIntervalMs: number;
  saveEveryMs: number;
  saveIntervalTicks: number;
  snapshot: boolean;
  maxBufferedBytes: number;
  json: boolean;
  keepData: boolean;
  viewRadius: number;
  tickRate: number;
  activeRadius?: number;
  lodSector?: number;
  lodRadius?: number;
  lodLinger?: number;
  dataDir?: string;
  // Child-only:
  childPort?: number;
  childOpsPort?: number;
}

export class SoakUsageError extends Error {}

function parseIntOption(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new SoakUsageError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new SoakUsageError(`${name} must be an integer in [${min}, ${max}], got ${raw}`);
  }
  return value;
}

function parseFloatOption(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) {
    throw new SoakUsageError(`${name} must be a finite number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function parseSoakArgs(argv: string[]): SoakOptions | "help" {
  const values: Record<string, string | undefined> = {};
  let json = false;
  let churn: boolean | undefined;
  let snapshot = true;
  let keepData = false;
  let mode: Mode = "benchmark";
  let childServer = false;

  const flagsWithValues = new Set([
    "--mode",
    "--scale",
    "--entities",
    "--game",
    "--worlds",
    "--clients",
    "--seconds",
    "--duration",
    "--command-hz",
    "--burst-every-ms",
    "--burst-size",
    "--churn-interval-ms",
    "--save-every-ms",
    "--save-interval-ticks",
    "--max-buffered-bytes",
    "--view-radius",
    "--tick-rate",
    "--active-radius",
    "--lod-sector",
    "--lod-radius",
    "--lod-linger",
    "--data-dir",
    "--port",
    "--ops-port",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--churn") {
      churn = true;
      continue;
    }
    if (arg === "--no-churn") {
      churn = false;
      continue;
    }
    if (arg === "--no-snapshot") {
      snapshot = false;
      continue;
    }
    if (arg === "--keep-data") {
      keepData = true;
      continue;
    }
    if (arg === "--child-server") {
      childServer = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new SoakUsageError(`Unexpected argument ${JSON.stringify(arg)}`);
    }
    let flag = arg;
    let inline: string | undefined;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flag = arg.slice(0, eq);
      inline = arg.slice(eq + 1);
    }
    if (!flagsWithValues.has(flag)) {
      throw new SoakUsageError(`Unknown option ${flag} (try --help)`);
    }
    let value = inline;
    if (value === undefined) {
      i += 1;
      value = argv[i];
      if (value === undefined) throw new SoakUsageError(`Option ${flag} requires a value`);
    }
    if (flag === "--mode") {
      if (value !== "benchmark" && value !== "soak" && value !== "chaos" && value !== "child") {
        throw new SoakUsageError(`--mode must be benchmark, soak or chaos, got ${JSON.stringify(value)}`);
      }
      mode = value;
      continue;
    }
    values[flag.slice(2)] = value;
  }

  if (childServer) mode = "child";
  if (mode === "child") {
    // Child mode defaults are filled by runChildServer; parse leniently.
  }
  const scaleRaw = values.scale;
  let scale: number | undefined;
  if (scaleRaw !== undefined) {
    scale = parseFloatOption("--scale", scaleRaw, 1);
    if (scale < 0.5 || scale > 8) {
      throw new SoakUsageError(`--scale must be in [0.5, 8], got ${scaleRaw}`);
    }
  }
  const gameRaw = values.game;
  if (gameRaw !== undefined && gameRaw !== "survival" && gameRaw !== "synthetic") {
    throw new SoakUsageError(`--game must be survival or synthetic, got ${JSON.stringify(gameRaw)}`);
  }
  const entities = parseIntOption("--entities", values.entities, 10000, 1, 100000);
  const game: GameKind =
    gameRaw !== undefined ? gameRaw : scale !== undefined ? "survival" : "synthetic";
  if (game === "synthetic" && scale !== undefined) {
    throw new SoakUsageError("--scale is only valid with the survival game (omit --game synthetic)");
  }

  const secondsRaw = values.seconds ?? values.duration;
  const seconds = parseFloatOption("--seconds", secondsRaw, 10);
  if (seconds < 0 || seconds > 3600) {
    throw new SoakUsageError(`--seconds must be in [0, 3600], got ${secondsRaw}`);
  }
  const commandHz = parseFloatOption("--command-hz", values["command-hz"], 2);
  if (commandHz < 0 || commandHz > 1000) {
    throw new SoakUsageError(`--command-hz must be in [0, 1000], got ${values["command-hz"]}`);
  }
  const burstSize = parseIntOption("--burst-size", values["burst-size"], 4, 1, 8);
  const churnDefault = mode === "soak" || mode === "chaos";
  const effectiveChurn = churn ?? churnDefault;
  const defaults: SoakOptions = {
    mode,
    game,
    ...(scale !== undefined ? { scale } : {}),
    entities,
    worlds: parseIntOption("--worlds", values.worlds, 1, 1, 16),
    clients: parseIntOption("--clients", values.clients, 16, 1, 256),
    seconds,
    commandHz,
    burstEveryMs: parseFloatOption("--burst-every-ms", values["burst-every-ms"], 0),
    burstSize,
    churn: effectiveChurn,
    churnExplicit: churn !== undefined,
    churnIntervalMs: parseFloatOption("--churn-interval-ms", values["churn-interval-ms"], 400),
    saveEveryMs: parseFloatOption("--save-every-ms", values["save-every-ms"], 0),
    saveIntervalTicks: parseIntOption(
      "--save-interval-ticks",
      values["save-interval-ticks"],
      mode === "child" || mode === "chaos" ? 20 : 0,
      0,
      1_000_000,
    ),
    snapshot,
    maxBufferedBytes: parseIntOption(
      "--max-buffered-bytes",
      values["max-buffered-bytes"],
      2 * 1024 * 1024,
      0,
      1_000_000_000,
    ),
    json,
    keepData,
    viewRadius: parseFloatOption("--view-radius", values["view-radius"], 24),
    tickRate: parseFloatOption("--tick-rate", values["tick-rate"], 20),
    ...(values["active-radius"] !== undefined
      ? { activeRadius: parseFloatOption("--active-radius", values["active-radius"], 0) }
      : {}),
    ...(values["lod-sector"] !== undefined
      ? { lodSector: parseFloatOption("--lod-sector", values["lod-sector"], 0) }
      : {}),
    ...(values["lod-radius"] !== undefined
      ? { lodRadius: parseFloatOption("--lod-radius", values["lod-radius"], 0) }
      : {}),
    ...(values["lod-linger"] !== undefined
      ? { lodLinger: parseIntOption("--lod-linger", values["lod-linger"], 40, 0, 1_000_000) }
      : {}),
    ...(values["data-dir"] !== undefined ? { dataDir: values["data-dir"] } : {}),
    ...(values.port !== undefined
      ? { childPort: parseIntOption("--port", values.port, 0, 0, 65535) }
      : {}),
    ...(values["ops-port"] !== undefined
      ? { childOpsPort: parseIntOption("--ops-port", values["ops-port"], 0, 0, 65535) }
      : {}),
  };
  if (defaults.tickRate <= 0 || defaults.tickRate > 1000) {
    throw new SoakUsageError("--tick-rate must be > 0 and <= 1000");
  }
  if (defaults.viewRadius <= 0) {
    throw new SoakUsageError("--view-radius must be > 0");
  }
  if (defaults.churnIntervalMs < 10) {
    throw new SoakUsageError("--churn-interval-ms must be >= 10");
  }
  if (defaults.burstEveryMs < 0 || defaults.saveEveryMs < 0) {
    throw new SoakUsageError("--burst-every-ms and --save-every-ms must be >= 0");
  }
  for (const [label, value] of [
    ["--active-radius", defaults.activeRadius],
    ["--lod-sector", defaults.lodSector],
    ["--lod-radius", defaults.lodRadius],
  ] as const) {
    if (value !== undefined && (!(value > 0) || !Number.isFinite(value))) {
      throw new SoakUsageError(`${label} must be a finite number > 0`);
    }
  }
  return defaults;
}

// ---------------------------------------------------------------------------
// Synthetic benchmark game (code-first, in-memory, deterministic)
// ---------------------------------------------------------------------------

const SyntheticValue = defineComponent<{ value: number }>("SyntheticValue", {
  replicated: true,
});
const SyntheticTag = defineComponent<{ color: string }>("SyntheticTag", {
  replicated: true,
});
const SyntheticIntent = defineComponent<{ dx: number; dy: number }>("SyntheticIntent", {
  replicated: false,
  persist: false,
});

const SYNTHETIC_SPACING = 4;
const SYNTHETIC_MIN = -512;
const SYNTHETIC_MAX = 512;
const SYNTHETIC_MOVE_SPEED = 6;

function syntheticGridSide(entityCount: number): number {
  return Math.max(1, Math.ceil(Math.sqrt(entityCount)));
}

/** Build a deterministic synthetic game with `entityCount` static entities. */
export function createSyntheticGame(entityCount: number): GameDefinition {
  if (!Number.isInteger(entityCount) || entityCount < 1) {
    throw new Error(`createSyntheticGame: entityCount must be a positive integer, got ${entityCount}`);
  }
  const side = syntheticGridSide(entityCount);
  const half = (side - 1) * SYNTHETIC_SPACING * 0.5;
  return defineGame({
    id: "synthetic-scale",
    components: [SyntheticValue, SyntheticTag, SyntheticIntent],
    systems: [
      function syntheticMovementSystem(ctx: GameContext): void {
        const { world } = ctx;
        const distance = SYNTHETIC_MOVE_SPEED * (ctx.dtMs / 1000);
        for (const eid of world.query(SyntheticIntent)) {
          const intent = world.getComponent(eid, SyntheticIntent);
          const transform = world.getTransform(eid);
          if (!intent || !transform) continue;
          const nx = Math.min(SYNTHETIC_MAX, Math.max(SYNTHETIC_MIN, transform.x + intent.dx * distance));
          const ny = Math.min(SYNTHETIC_MAX, Math.max(SYNTHETIC_MIN, transform.y + intent.dy * distance));
          if (nx !== transform.x || ny !== transform.y) {
            world.updateTransform(eid, { x: nx, y: ny });
          }
        }
      },
    ],
    commands: {
      move(ctx: GameContext, session: SessionInfo, payload: unknown): void {
        if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
        const { dx, dy } = payload as Record<string, unknown>;
        if (typeof dx !== "number" || typeof dy !== "number") return;
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
        const eid = session.entityId;
        if (eid === null || !ctx.world.hasEntity(eid)) return;
        const length = Math.hypot(dx, dy);
        const nx = length > 1 ? dx / length : dx;
        const ny = length > 1 ? dy / length : dy;
        ctx.world.setComponent(eid, SyntheticIntent, { dx: nx, dy: ny });
      },
    },
    onCreate(world: World): void {
      for (let i = 0; i < entityCount; i += 1) {
        const col = i % side;
        const row = Math.floor(i / side);
        world.createEntity("prop", {
          transform: {
            x: col * SYNTHETIC_SPACING - half,
            y: row * SYNTHETIC_SPACING - half,
            space: "default",
          },
          components: [
            [SyntheticValue, { value: i % 11 }],
            [SyntheticTag, { color: i % 2 === 0 ? "green" : "blue" }],
          ],
        });
      }
    },
    onJoin(ctx: GameContext, session: SessionInfo): void {
      if (session.entityId !== null) return;
      const count = ctx.world.query(SyntheticTag).length;
      const col = (count % 10) - 5;
      const row = (Math.floor(count / 10) % 10) - 5;
      const eid = ctx.world.createEntity("player", {
        ownerKey: session.participantKey,
        transform: { x: col * SYNTHETIC_SPACING, y: row * SYNTHETIC_SPACING, space: "default" },
        components: [
          [SyntheticTag, { color: "player" }],
          [SyntheticIntent, { dx: 0, dy: 0 }],
        ],
      });
      ctx.bindEntity(session.sessionId, eid);
    },
    onLeave(ctx: GameContext, session: SessionInfo): void {
      if (session.entityId === null) return;
      if (!ctx.world.hasEntity(session.entityId)) return;
      ctx.world.setComponent(session.entityId, SyntheticIntent, { dx: 0, dy: 0 });
    },
  });
}

// ---------------------------------------------------------------------------
// Math / utility helpers
// ---------------------------------------------------------------------------

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, Math.max(0, ms)));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Percentiles {
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export function percentiles(values: readonly number[]): Percentiles {
  if (values.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[index]!;
  };
  let sum = 0;
  for (const value of sorted) sum += value;
  return {
    count: sorted.length,
    min: round(sorted[0]!),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    p99: round(at(0.99)),
    max: round(sorted[sorted.length - 1]!),
    mean: round(sum / sorted.length),
  };
}

function mb(value: number): number {
  return round(value / (1024 * 1024), 1);
}

function rssSample(): { rssMB: number; heapUsedMB: number; rssBytes: number } {
  const usage = process.memoryUsage();
  return {
    rssMB: mb(usage.rss),
    heapUsedMB: mb(usage.heapUsed),
    rssBytes: usage.rss,
  };
}

function survivalEnv(options: SoakOptions): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.scale !== undefined) env.SURVIVAL_WORLD_SCALE = String(options.scale);
  if (options.activeRadius !== undefined) env.SURVIVAL_ACTIVE_RADIUS = String(options.activeRadius);
  if (options.lodSector !== undefined) env.SURVIVAL_LOD_SECTOR = String(options.lodSector);
  if (options.lodRadius !== undefined) env.SURVIVAL_LOD_RADIUS = String(options.lodRadius);
  if (options.lodLinger !== undefined) env.SURVIVAL_LOD_LINGER_TICKS = String(options.lodLinger);
  return env;
}

function applySurvivalEnv(options: SoakOptions): void {
  for (const [key, value] of Object.entries(survivalEnv(options))) {
    process.env[key] = value;
  }
}

async function loadGameForOptions(options: SoakOptions): Promise<GameDefinition> {
  if (options.game === "survival") {
    applySurvivalEnv(options);
    const S = await import("../games/survival/index.js");
    return S.survivalGame;
  }
  return createSyntheticGame(options.entities);
}

// ---------------------------------------------------------------------------
// Real WebSocket load driver
// ---------------------------------------------------------------------------

interface ClientSlot {
  index: number;
  participantKey: string;
  url: string;
  ws: WebSocket | null;
  welcomed: boolean;
  everOpened: boolean;
  connectAttempts: number;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectCount: number;
  messagesSent: number;
  messagesReceived: number;
  bytesIn: number;
  bytesOut: number;
  stateMessages: number;
  stateUpserts: number;
  stateRemoves: number;
  stateBytesIn: number;
  commandsSent: number;
  commandSeq: number;
  commandResultsOk: number;
  commandResultsError: number;
  commandErrorCodes: Record<string, number>;
  errorMessages: number;
  errorCodes: Record<string, number>;
  protocolErrors: number;
  connectionErrors: number;
  closeCodes: Record<string, number>;
  rejected: boolean;
  rejectedReason?: string;
}

interface LoadDriverOptions {
  urls: readonly string[];
  clients: number;
  commandHz: number;
  burstEveryMs: number;
  burstSize: number;
  churn: boolean;
  churnIntervalMs: number;
  participantPrefix?: string;
  protocol?: number;
  reconnectDelayMs?: number;
  suppressConnectionErrors?: boolean;
}

interface LoadSummary {
  clients: number;
  clientsWelcomedEver: number;
  clientsCurrentlyWelcomed: number;
  messagesSent: number;
  messagesReceived: number;
  bytesOut: number;
  bytesIn: number;
  stateBytesIn: number;
  stateMessages: number;
  stateUpserts: number;
  stateRemoves: number;
  commandsSent: number;
  commandResultsOk: number;
  commandResultsError: number;
  commandErrorsByCode: Record<string, number>;
  errorMessages: number;
  errorCodes: Record<string, number>;
  protocolErrors: number;
  connectionErrors: number;
  rejected: number;
  rejectedReasons: Record<string, number>;
  reconnects: number;
  churnDrops: number;
  closeCodes: Record<string, number>;
}

class LoadDriver {
  private readonly options: LoadDriverOptions;
  private readonly slots: ClientSlot[] = [];
  private readonly suffix = randomBytes(4).toString("hex");
  private readonly rng = mulberry32(0x50a4c0de);
  private commandTimer: NodeJS.Timeout | null = null;
  private burstTimer: NodeJS.Timeout | null = null;
  private churnTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private churnDrops = 0;
  private suppressConnectionErrors: boolean;

  constructor(options: LoadDriverOptions) {
    this.options = options;
    this.suppressConnectionErrors = options.suppressConnectionErrors === true;
    const prefix = options.participantPrefix ?? "soak";
    for (let i = 0; i < options.clients; i += 1) {
      this.slots.push({
        index: i,
        participantKey: `${prefix}-${i}-${this.suffix}`,
        url: options.urls[i % options.urls.length]!,
        ws: null,
        welcomed: false,
        everOpened: false,
        connectAttempts: 0,
        reconnectTimer: null,
        reconnectCount: 0,
        messagesSent: 0,
        messagesReceived: 0,
        bytesIn: 0,
        bytesOut: 0,
        stateMessages: 0,
        stateUpserts: 0,
        stateRemoves: 0,
        stateBytesIn: 0,
        commandsSent: 0,
        commandSeq: 0,
        commandResultsOk: 0,
        commandResultsError: 0,
        commandErrorCodes: {},
        errorMessages: 0,
        errorCodes: {},
        protocolErrors: 0,
        connectionErrors: 0,
        closeCodes: {},
        rejected: false,
      });
    }
  }

  get participantKeys(): string[] {
    return this.slots.map((slot) => slot.participantKey);
  }

  setSuppressConnectionErrors(value: boolean): void {
    this.suppressConnectionErrors = value;
  }

  start(): void {
    this.stopped = false;
    for (const slot of this.slots) this.connect(slot);
    if (this.options.commandHz > 0) {
      const intervalMs = Math.max(5, Math.round(1000 / this.options.commandHz));
      this.commandTimer = setInterval(() => {
        if (this.stopped) return;
        for (const slot of this.slots) {
          if (!slot.welcomed || slot.ws?.readyState !== WebSocket.OPEN) continue;
          this.sendCommand(slot);
        }
      }, intervalMs);
    }
    if (this.options.burstEveryMs > 0) {
      this.burstTimer = setInterval(() => {
        if (this.stopped) return;
        for (const slot of this.slots) {
          if (!slot.welcomed || slot.ws?.readyState !== WebSocket.OPEN) continue;
          for (let i = 0; i < this.options.burstSize; i += 1) {
            this.sendCommand(slot);
          }
        }
      }, Math.max(10, this.options.burstEveryMs));
    }
    this.startChurnTimer();
  }

  private startChurnTimer(): void {
    if (!this.options.churn || this.stopped || this.churnTimer !== null) return;
    this.churnTimer = setInterval(() => {
      if (this.stopped) return;
      const openSlots = this.slots.filter(
        (slot) => slot.welcomed && slot.ws?.readyState === WebSocket.OPEN,
      );
      if (openSlots.length === 0) return;
      const slot = openSlots[Math.floor(this.rng() * openSlots.length)]!;
      this.churnDrops += 1;
      try {
        slot.ws?.terminate();
      } catch {
        // ignore termination failures
      }
    }, Math.max(10, Math.round(this.options.churnIntervalMs)));
  }

  /** Pause/resume churn timer without stopping reconnect handling. */
  setChurnPaused(paused: boolean): void {
    if (paused) {
      if (this.churnTimer !== null) clearInterval(this.churnTimer);
      this.churnTimer = null;
    } else {
      this.startChurnTimer();
    }
  }

  private connect(slot: ClientSlot): void {
    if (this.stopped) return;
    slot.reconnectTimer = null;
    slot.connectAttempts += 1;
    const ws = new WebSocket(slot.url);
    slot.ws = ws;
    const protocol = this.options.protocol ?? PROTOCOL_VERSION;
    ws.on("open", () => {
      if (slot.everOpened) slot.reconnectCount += 1;
      slot.everOpened = true;
      this.sendFrame(slot, JSON.stringify({
        type: "hello",
        protocol,
        participantKey: slot.participantKey,
      }));
    });
    ws.on("message", (data: RawData) => {
      const raw = typeof data === "string" ? data : data.toString();
      this.handleMessage(slot, raw);
    });
    ws.on("error", () => {
      if (!this.suppressConnectionErrors) slot.connectionErrors += 1;
    });
    ws.on("close", (code: number) => {
      slot.welcomed = false;
      if (slot.ws === ws) slot.ws = null;
      const key = String(code);
      slot.closeCodes[key] = (slot.closeCodes[key] ?? 0) + 1;
      if (!this.stopped) this.scheduleReconnect(slot);
    });
  }

  private scheduleReconnect(slot: ClientSlot): void {
    if (this.stopped || slot.reconnectTimer !== null) return;
    const delay = this.options.reconnectDelayMs ?? 100;
    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null;
      this.connect(slot);
    }, delay);
  }

  private sendFrame(slot: ClientSlot, raw: string): boolean {
    if (slot.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      slot.ws.send(raw);
      slot.messagesSent += 1;
      slot.bytesOut += Buffer.byteLength(raw, "utf8");
      return true;
    } catch {
      if (!this.suppressConnectionErrors) slot.connectionErrors += 1;
      return false;
    }
  }

  private sendCommand(slot: ClientSlot): void {
    slot.commandSeq += 1;
    const seq = slot.commandSeq;
    const angle = seq * 0.71 + slot.index * 1.37;
    const frame = JSON.stringify({
      type: "command",
      name: "move",
      payload: { dx: Math.cos(angle), dy: Math.sin(angle) },
      requestId: `soak-${slot.index}-${seq}`,
    });
    if (this.sendFrame(slot, frame)) slot.commandsSent += 1;
  }

  private handleMessage(slot: ClientSlot, raw: string): void {
    slot.messagesReceived += 1;
    const byteLength = Buffer.byteLength(raw, "utf8");
    slot.bytesIn += byteLength;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      slot.protocolErrors += 1;
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      slot.protocolErrors += 1;
      return;
    }
    const message = parsed as Record<string, unknown>;
    const type = message.type;
    if (typeof type !== "string") {
      slot.protocolErrors += 1;
      return;
    }
    switch (type) {
      case "welcome":
        slot.welcomed = true;
        break;
      case "reject":
        slot.rejected = true;
        slot.rejectedReason = typeof message.reason === "string" ? message.reason : "unknown";
        break;
      case "state": {
        slot.stateMessages += 1;
        slot.stateBytesIn += byteLength;
        const upsert = message.upsert;
        if (typeof upsert === "object" && upsert !== null && !Array.isArray(upsert)) {
          slot.stateUpserts += Object.keys(upsert).length;
        } else {
          slot.protocolErrors += 1;
        }
        if (Array.isArray(message.remove)) slot.stateRemoves += message.remove.length;
        else slot.protocolErrors += 1;
        break;
      }
      case "commandResult":
        if (message.ok === true) {
          slot.commandResultsOk += 1;
        } else {
          slot.commandResultsError += 1;
          const code = typeof message.error === "string" ? message.error : "unknown";
          slot.commandErrorCodes[code] = (slot.commandErrorCodes[code] ?? 0) + 1;
        }
        break;
      case "error": {
        slot.errorMessages += 1;
        const code = typeof message.code === "string" ? message.code : "unknown";
        slot.errorCodes[code] = (slot.errorCodes[code] ?? 0) + 1;
        break;
      }
      case "pong":
        break;
      default:
        slot.protocolErrors += 1;
    }
  }

  activeWelcomedCount(): number {
    return this.slots.filter((slot) => slot.welcomed && slot.ws?.readyState === WebSocket.OPEN).length;
  }

  async waitForAllWelcomed(timeoutMs: number): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (this.activeWelcomedCount() === this.slots.length) return;
      await sleep(20);
    }
    throw new Error(
      `LoadDriver: timed out waiting for ${this.slots.length} clients to join (welcomed=${this.activeWelcomedCount()})`,
    );
  }

  async waitForAtLeastWelcomed(count: number, timeoutMs: number): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (this.activeWelcomedCount() >= count) return;
      await sleep(20);
    }
    throw new Error(
      `LoadDriver: timed out waiting for ${count} clients (welcomed=${this.activeWelcomedCount()})`,
    );
  }

  summary(): LoadSummary {
    let clientsWelcomedEver = 0;
    let clientsCurrentlyWelcomed = 0;
    const totals: LoadSummary = {
      clients: this.slots.length,
      clientsWelcomedEver: 0,
      clientsCurrentlyWelcomed: 0,
      messagesSent: 0,
      messagesReceived: 0,
      bytesOut: 0,
      bytesIn: 0,
      stateBytesIn: 0,
      stateMessages: 0,
      stateUpserts: 0,
      stateRemoves: 0,
      commandsSent: 0,
      commandResultsOk: 0,
      commandResultsError: 0,
      commandErrorsByCode: {},
      errorMessages: 0,
      errorCodes: {},
      protocolErrors: 0,
      connectionErrors: 0,
      rejected: 0,
      rejectedReasons: {},
      reconnects: 0,
      churnDrops: this.churnDrops,
      closeCodes: {},
    };
    const merge = (target: Record<string, number>, source: Record<string, number>): void => {
      for (const [key, value] of Object.entries(source)) {
        target[key] = (target[key] ?? 0) + value;
      }
    };
    for (const slot of this.slots) {
      if (slot.everOpened) clientsWelcomedEver += 1;
      if (slot.welcomed) clientsCurrentlyWelcomed += 1;
      totals.messagesSent += slot.messagesSent;
      totals.messagesReceived += slot.messagesReceived;
      totals.bytesOut += slot.bytesOut;
      totals.bytesIn += slot.bytesIn;
      totals.stateBytesIn += slot.stateBytesIn;
      totals.stateMessages += slot.stateMessages;
      totals.stateUpserts += slot.stateUpserts;
      totals.stateRemoves += slot.stateRemoves;
      totals.commandsSent += slot.commandsSent;
      totals.commandResultsOk += slot.commandResultsOk;
      totals.commandResultsError += slot.commandResultsError;
      totals.errorMessages += slot.errorMessages;
      totals.protocolErrors += slot.protocolErrors;
      totals.connectionErrors += slot.connectionErrors;
      totals.reconnects += slot.reconnectCount;
      if (slot.rejected) {
        totals.rejected += 1;
        const reason = slot.rejectedReason ?? "unknown";
        totals.rejectedReasons[reason] = (totals.rejectedReasons[reason] ?? 0) + 1;
      }
      merge(totals.commandErrorsByCode, slot.commandErrorCodes);
      merge(totals.errorCodes, slot.errorCodes);
      merge(totals.closeCodes, slot.closeCodes);
    }
    totals.clientsWelcomedEver = clientsWelcomedEver;
    totals.clientsCurrentlyWelcomed = clientsCurrentlyWelcomed;
    return totals;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.commandTimer !== null) clearInterval(this.commandTimer);
    if (this.burstTimer !== null) clearInterval(this.burstTimer);
    if (this.churnTimer !== null) clearInterval(this.churnTimer);
    this.commandTimer = null;
    this.burstTimer = null;
    this.churnTimer = null;
    for (const slot of this.slots) {
      if (slot.reconnectTimer !== null) {
        clearTimeout(slot.reconnectTimer);
        slot.reconnectTimer = null;
      }
    }
    const waiters: Promise<void>[] = [];
    for (const slot of this.slots) {
      const ws = slot.ws;
      if (!ws) continue;
      if (ws.readyState === WebSocket.CLOSED) continue;
      waiters.push(
        new Promise<void>((resolveClose) => {
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveClose();
          };
          const timer = setTimeout(() => {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
            done();
          }, 500);
          ws.once("close", done);
          try {
            if (ws.readyState === WebSocket.OPEN) ws.close(1000, "soak complete");
            else ws.terminate();
          } catch {
            done();
          }
        }),
      );
    }
    await Promise.all(waiters);
    for (const slot of this.slots) slot.ws = null;
  }

  async shutdownAbrupt(): Promise<void> {
    this.stopped = true;
    if (this.commandTimer !== null) clearInterval(this.commandTimer);
    if (this.burstTimer !== null) clearInterval(this.burstTimer);
    if (this.churnTimer !== null) clearInterval(this.churnTimer);
    this.commandTimer = null;
    this.burstTimer = null;
    this.churnTimer = null;
    for (const slot of this.slots) {
      if (slot.reconnectTimer !== null) {
        clearTimeout(slot.reconnectTimer);
        slot.reconnectTimer = null;
      }
      try {
        slot.ws?.terminate();
      } catch {
        // ignore
      }
      slot.ws = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Metrics helpers
// ---------------------------------------------------------------------------

interface HostLike {
  worldId: string;
  gameId: string;
  tick: number;
  saves: number;
  server: WorldHost["server"];
  getMetrics(): ReturnType<WorldHost["getMetrics"]>;
  getSaveStatus(): ReturnType<WorldHost["getSaveStatus"]>;
  saveNow(): Promise<void>;
}

function hostSystemSummary(hosts: readonly HostLike[]): Array<{
  name: string;
  emaMs: number;
  maxMs: number;
  errors: number;
  samples: number;
}> {
  const byName = new Map<string, { emaSum: number; maxMs: number; errors: number; samples: number; worlds: number }>();
  for (const host of hosts) {
    for (const row of host.getMetrics().systemTimings) {
      const existing = byName.get(row.name) ?? { emaSum: 0, maxMs: 0, errors: 0, samples: 0, worlds: 0 };
      existing.emaSum += row.emaMs;
      existing.maxMs = Math.max(existing.maxMs, row.maxMs);
      existing.errors += row.errors;
      existing.samples += row.samples;
      existing.worlds += 1;
      byName.set(row.name, existing);
    }
  }
  return [...byName.entries()].map(([name, row]) => ({
    name,
    emaMs: round(row.emaSum / Math.max(1, row.worlds)),
    maxMs: round(row.maxMs),
    errors: row.errors,
    samples: row.samples,
  }));
}

interface SnapshotWorldMeasurement {
  worldId: string;
  entities: number;
  tick: number;
  rawBytes: number;
  gzipContainerBytes: number;
  serializeMs: number;
  gzipMs: number;
  saveNowMs: number;
  fileBytes: number;
  saveStatus: ReturnType<WorldHost["getSaveStatus"]>;
}

interface SnapshotMeasurement {
  worlds: SnapshotWorldMeasurement[];
  rawBytesTotal: number;
  gzipContainerBytesTotal: number;
  maxSerializeMs: number;
  maxGzipMs: number;
  maxSaveNowMs: number;
  fileBytesTotal: number;
}

async function measureSnapshots(
  hosts: readonly HostLike[],
  dataDir: string,
): Promise<SnapshotMeasurement> {
  const worlds: SnapshotWorldMeasurement[] = [];
  for (const host of hosts) {
    const saveStart = performance.now();
    await host.saveNow();
    const saveNowMs = performance.now() - saveStart;
    const serializeStart = performance.now();
    const snapshot = serializeWorld(host.server.world, {
      worldId: host.worldId,
      gameId: host.gameId,
    });
    const serializeMs = performance.now() - serializeStart;
    const rawBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    const gzipStart = performance.now();
    const container = await encodeSnapshotStorage(snapshot, "gzip");
    const gzipMs = performance.now() - gzipStart;
    const gzipContainerBytes = Buffer.byteLength(container, "utf8");
    let fileBytes = 0;
    try {
      fileBytes = (await stat(join(dataDir, `${host.worldId}.json`))).size;
    } catch {
      fileBytes = 0;
    }
    worlds.push({
      worldId: host.worldId,
      entities: host.server.world.entityCount(),
      tick: host.tick,
      rawBytes,
      gzipContainerBytes,
      serializeMs: round(serializeMs),
      gzipMs: round(gzipMs),
      saveNowMs: round(saveNowMs),
      fileBytes,
      saveStatus: host.getSaveStatus(),
    });
  }
  const sum = (selector: (row: SnapshotWorldMeasurement) => number): number =>
    worlds.reduce((acc, row) => acc + selector(row), 0);
  const max = (selector: (row: SnapshotWorldMeasurement) => number): number =>
    worlds.length === 0 ? 0 : Math.max(...worlds.map(selector));
  return {
    worlds,
    rawBytesTotal: sum((row) => row.rawBytes),
    gzipContainerBytesTotal: sum((row) => row.gzipContainerBytes),
    maxSerializeMs: max((row) => row.serializeMs),
    maxGzipMs: max((row) => row.gzipMs),
    maxSaveNowMs: max((row) => row.saveNowMs),
    fileBytesTotal: sum((row) => row.fileBytes),
  };
}

// ---------------------------------------------------------------------------
// In-process benchmark / soak scenario
// ---------------------------------------------------------------------------

interface InProcessScenarioOptions {
  dataDir: string;
  hosts: HostLike[];
  urls: string[];
  closeServer: () => Promise<void>;
  setupMs: number;
  startRss: { rssMB: number; heapUsedMB: number };
}

async function createInProcessServer(
  options: SoakOptions,
  game: GameDefinition,
  dataDir: string,
  onTickSample: (ms: number) => void,
): Promise<InProcessScenarioOptions> {
  const setupStarted = performance.now();
  const store = new FileWorldStore(dataDir, { backups: 2 });
  const logger = silentLogger();
  if (options.worlds === 1) {
    const host = await WorldHost.create({
      server: {
        game,
        worldId: options.game === "survival" ? "survival-island" : "synthetic-scale",
        tickRate: options.tickRate,
        viewRadius: options.viewRadius,
        logger,
      },
      store,
      saveIntervalTicks: 0,
      saveOnStop: false,
      logger,
    });
    host.setAfterStepHook((server) => {
      onTickSample(server.getMetrics().tickTiming.lastMs);
    });
    const gateway = new WsGateway({
      server: host.server,
      port: 0,
      host: "127.0.0.1",
      maxBufferedBytes: options.maxBufferedBytes,
      logger,
    });
    const address = await gateway.start();
    host.start();
    return {
      dataDir,
      hosts: [host],
      urls: [`ws://127.0.0.1:${address.port}`],
      closeServer: async () => {
        await gateway.close();
        await host.stop();
      },
      setupMs: performance.now() - setupStarted,
      startRss: rssSample(),
    };
  }
  const entries = [];
  const worldIds: string[] = [];
  for (let i = 0; i < options.worlds; i += 1) {
    const worldId = `soak-${i}`;
    worldIds.push(worldId);
    entries.push({
      worldId,
      server: {
        game,
        tickRate: options.tickRate,
        viewRadius: options.viewRadius,
        logger,
      },
      store,
      saveIntervalTicks: 0,
      saveOnStop: false,
    });
  }
  const manager = await WorldManager.create({ worlds: entries, logger });
  const hosts = manager.list();
  for (const host of hosts) {
    host.setAfterStepHook((server) => {
      onTickSample(server.getMetrics().tickTiming.lastMs);
    });
  }
  const gateway = new WorldGateway({
    worlds: manager,
    port: 0,
    host: "127.0.0.1",
    defaultWorldId: worldIds[0]!,
    maxBufferedBytes: options.maxBufferedBytes,
    logger,
  });
  const address = await gateway.start();
  manager.start();
  return {
    dataDir,
    hosts,
    urls: worldIds.map((worldId) => `ws://127.0.0.1:${address.port}/worlds/${encodeURIComponent(worldId)}`),
    closeServer: async () => {
      await gateway.close();
      await manager.stop();
    },
    setupMs: performance.now() - setupStarted,
    startRss: rssSample(),
  };
}

export interface ScenarioSummary {
  ok: boolean;
  mode: "benchmark" | "soak";
  game: string;
  scale?: number;
  requested: Record<string, unknown>;
  worlds: Array<{
    worldId: string;
    gameId: string;
    setupEntities: number;
    endEntities: number;
    tick: number;
    saves: number;
    saveStatus: unknown;
  }>;
  totalEntitiesAtStart: number;
  totalEntitiesAtEnd: number;
  durationSec: number;
  setupMs: number;
  ticks: number;
  tickMs: Percentiles;
  slowTicks: number;
  slowTickMs: number;
  systems: ReturnType<typeof hostSystemSummary>;
  memory: {
    startRssMB: number;
    endRssMB: number;
    peakRssMB: number;
    heapUsedEndMB: number;
    trend: Array<{ tSec: number; rssMB: number; heapUsedMB: number }>;
  };
  snapshot?: Awaited<ReturnType<typeof measureSnapshots>>;
  saves: {
    total: number;
    failed: number;
    periodicSaveRequests: number;
    periodicSaveErrors: number;
    lastSaveDurationMs: number | null;
  };
  network: LoadSummary & {
    durationSec: number;
    bytesInPerSec: number;
    bytesOutPerSec: number;
    stateBytesInPerSec: number;
  };
  errors: string[];
  invariants: Record<string, boolean>;
  dataDir?: string;
  elapsedMs: number;
}

async function runInProcessScenario(options: SoakOptions): Promise<ScenarioSummary> {
  const ownDir = options.dataDir === undefined;
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "pws-soak-")));
  const startedAt = performance.now();
  const tickSamples: number[] = [];
  const errors: string[] = [];
  let driver: LoadDriver | null = null;
  let server: InProcessScenarioOptions | null = null;
  let periodicSaveTimer: NodeJS.Timeout | null = null;
  let memoryTimer: NodeJS.Timeout | null = null;
  let periodicSaveRequests = 0;
  let periodicSaveErrors = 0;
  const memorySamples: Array<{ tSec: number; rssMB: number; heapUsedMB: number }> = [];
  const scenarioStart = performance.now();

  try {
    const game = await loadGameForOptions(options);
    server = await createInProcessServer(options, game, dataDir, (ms) => {
      tickSamples.push(ms);
    });
    const memoryStart = server.startRss;
    memorySamples.push({ tSec: 0, rssMB: memoryStart.rssMB, heapUsedMB: memoryStart.heapUsedMB });
    memoryTimer = setInterval(() => {
      const sample = rssSample();
      memorySamples.push({
        tSec: round((performance.now() - scenarioStart) / 1000, 2),
        rssMB: sample.rssMB,
        heapUsedMB: sample.heapUsedMB,
      });
    }, 500);

    const setupEntities = server.hosts.reduce((sum, host) => sum + host.server.world.entityCount(), 0);
    const initialEntitiesByWorld = new Map(
      server.hosts.map((host) => [host.worldId, host.server.world.entityCount()] as const),
    );
    driver = new LoadDriver({
      urls: server.urls,
      clients: options.clients,
      commandHz: options.commandHz,
      burstEveryMs: options.burstEveryMs,
      burstSize: options.burstSize,
      churn: options.churn,
      churnIntervalMs: options.churnIntervalMs,
      participantPrefix: "soak",
      reconnectDelayMs: 100,
    });
    const loadStarted = performance.now();
    driver.start();
    await driver.waitForAllWelcomed(30_000);

    if (options.saveEveryMs > 0) {
      periodicSaveTimer = setInterval(() => {
        periodicSaveRequests += 1;
        for (const host of server!.hosts) {
          void host.saveNow().catch((error: unknown) => {
            periodicSaveErrors += 1;
            if (errors.length < 20) {
              errors.push(`periodic save failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          });
        }
      }, options.saveEveryMs);
    }

    const durationMs = options.seconds * 1000;
    if (durationMs > 0) {
      await sleep(durationMs);
    } else {
      // Setup-only mode: let a couple of ticks run so clients receive state.
      await sleep(150);
    }
    const loadElapsedMs = performance.now() - loadStarted;

    if (periodicSaveTimer !== null) clearInterval(periodicSaveTimer);
    periodicSaveTimer = null;
    const networkSummary = driver.summary();
    await driver.stop();
    driver = null;

    if (memoryTimer !== null) clearInterval(memoryTimer);
    memoryTimer = null;

    const endRss = rssSample();
    memorySamples.push({
      tSec: round((performance.now() - scenarioStart) / 1000, 2),
      rssMB: endRss.rssMB,
      heapUsedMB: endRss.heapUsedMB,
    });

    let snapshot: Awaited<ReturnType<typeof measureSnapshots>> | undefined;
    if (options.snapshot) {
      snapshot = await measureSnapshots(server.hosts, dataDir);
    }

    const tickStats = percentiles(tickSamples);
    const hostList = server.hosts;
    const slowTicks = hostList.reduce((sum, host) => sum + host.getMetrics().tickTiming.slowTicks, 0);
    const slowTickMs = hostList[0]?.getMetrics().tickTiming.slowTickMs ?? 50;
    const totalSaves = hostList.reduce((sum, host) => sum + host.saves, 0);
    const totalFailedSaves = hostList.reduce((sum, host) => sum + host.getSaveStatus().failedSaves, 0);
    const lastSaveDurationMs = Math.max(
      0,
      ...hostList.map((host) => host.getSaveStatus().lastSaveDurationMs ?? 0),
    );
    const durationSec = loadElapsedMs / 1000;
    const durationWindow = Math.max(durationSec, 0.001);

    const invariants: Record<string, boolean> = {
      serverStarted: true,
      clientsJoined: networkSummary.clientsWelcomedEver === options.clients,
      clientsStillJoined:
        options.churn || networkSummary.clientsCurrentlyWelcomed === options.clients,
      ticksAdvanced: hostList.every((host) => host.tick > 0),
      noProtocolErrors: networkSummary.protocolErrors === 0,
      noServerErrorMessages: networkSummary.errorMessages === 0,
      noCommandFailures: networkSummary.commandResultsError === 0,
      noFailedSaves: totalFailedSaves === 0,
      entitiesPresent: hostList.every((host) => host.server.world.entityCount() > 0),
    };
    if (options.churn) {
      invariants.churnReconnects = networkSummary.reconnects > 0 || networkSummary.churnDrops === 0;
    }
    if (options.snapshot) {
      invariants.snapshotCaptured = (snapshot?.gzipContainerBytesTotal ?? 0) > 0;
    }
    const ok = Object.values(invariants).every(Boolean);

    const worlds = server.hosts.map((host) => ({
      worldId: host.worldId,
      gameId: host.gameId,
      setupEntities: initialEntitiesByWorld.get(host.worldId) ?? 0,
      endEntities: host.server.world.entityCount(),
      tick: host.tick,
      saves: host.saves,
      saveStatus: host.getSaveStatus(),
    }));

    const totalEntitiesAtEnd = worlds.reduce((sum, world) => sum + world.endEntities, 0);
    const summary: ScenarioSummary = {
      ok,
      mode: options.mode === "soak" ? "soak" : "benchmark",
      game: options.game,
      ...(options.scale !== undefined ? { scale: options.scale } : {}),
      requested: {
        entities: options.game === "synthetic" ? options.entities : undefined,
        worlds: options.worlds,
        clients: options.clients,
        seconds: options.seconds,
        commandHz: options.commandHz,
        burstEveryMs: options.burstEveryMs,
        burstSize: options.burstSize,
        churn: options.churn,
        churnIntervalMs: options.churnIntervalMs,
        saveEveryMs: options.saveEveryMs,
        viewRadius: options.viewRadius,
        tickRate: options.tickRate,
        maxBufferedBytes: options.maxBufferedBytes,
        activeRadius: options.activeRadius,
        lodSector: options.lodSector,
        lodRadius: options.lodRadius,
        lodLinger: options.lodLinger,
      },
      worlds,
      totalEntitiesAtStart: setupEntities,
      totalEntitiesAtEnd,
      durationSec: round(durationSec, 2),
      setupMs: round(server.setupMs, 1),
      ticks: tickSamples.length,
      tickMs: tickStats,
      slowTicks,
      slowTickMs,
      systems: hostSystemSummary(server.hosts),
      memory: {
        startRssMB: memoryStart.rssMB,
        endRssMB: endRss.rssMB,
        peakRssMB: Math.max(0, ...memorySamples.map((sample) => sample.rssMB)),
        heapUsedEndMB: endRss.heapUsedMB,
        trend: memorySamples,
      },
      ...(snapshot !== undefined ? { snapshot } : {}),
      saves: {
        total: totalSaves,
        failed: totalFailedSaves,
        periodicSaveRequests,
        periodicSaveErrors,
        lastSaveDurationMs: lastSaveDurationMs > 0 ? round(lastSaveDurationMs) : null,
      },
      network: {
        ...networkSummary,
        durationSec: round(durationSec, 2),
        bytesInPerSec: Math.round(networkSummary.bytesIn / durationWindow),
        bytesOutPerSec: Math.round(networkSummary.bytesOut / durationWindow),
        stateBytesInPerSec: Math.round(networkSummary.stateBytesIn / durationWindow),
      },
      errors,
      invariants,
      ...(options.keepData ? { dataDir } : {}),
      elapsedMs: round(performance.now() - startedAt, 1),
    };

    await server.closeServer();
    server = null;
    if (ownDir && !options.keepData) {
      await rm(dataDir, { recursive: true, force: true });
    }
    return summary;
  } finally {
    if (periodicSaveTimer !== null) clearInterval(periodicSaveTimer);
    if (memoryTimer !== null) clearInterval(memoryTimer);
    if (driver !== null) {
      try {
        await driver.stop();
      } catch {
        // best effort
      }
    }
    if (server !== null) {
      try {
        await server.closeServer();
      } catch {
        // best effort
      }
    }
    if (ownDir && !options.keepData) {
      try {
        await rm(dataDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Child server process (used by chaos mode)
// ---------------------------------------------------------------------------

const CHILD_READY_PREFIX = "SOAK_CHILD_READY ";
const CHILD_STOPPED_PREFIX = "SOAK_CHILD_STOPPED ";
const CHILD_ADMIN_TOKEN = "soak-admin-token";

async function sendIpc(message: Record<string, unknown>): Promise<void> {
  if (typeof process.send !== "function" || !process.connected) return;
  try {
    process.send(message);
  } catch {
    // parent gone / channel closed
  }
}

async function runChildServer(options: SoakOptions): Promise<void> {
  const dataDir = options.dataDir;
  if (dataDir === undefined) throw new Error("child server requires --data-dir");
  const game = await loadGameForOptions(options);
  const logger = silentLogger();
  const store = new FileWorldStore(dataDir, { backups: 2 });
  const worldIds: string[] = [];
  const worldCount = Math.max(1, options.worlds);
  let manager: WorldManager | null = null;
  let host: WorldHost | null = null;
  let wsGateway: WsGateway | null = null;
  let worldGateway: WorldGateway | null = null;
  let ops: OpsServer | null = null;
  let rssTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;

  const attachTickHook = (worldHost: WorldHost): void => {
    worldHost.setAfterStepHook((server) => {
      const ms = server.getMetrics().tickTiming.lastMs;
      void sendIpc({ type: "soak-tick", worldId: worldHost.worldId, tick: server.tick, ms });
    });
  };

  if (worldCount === 1) {
    const worldId = options.game === "survival" ? "survival-island" : "synthetic-scale";
    worldIds.push(worldId);
    host = await WorldHost.create({
      server: {
        game,
        worldId,
        tickRate: options.tickRate,
        viewRadius: options.viewRadius,
        logger,
      },
      store,
      saveIntervalTicks: options.saveIntervalTicks,
      saveOnStop: true,
      offlineProgress: false,
      logger,
    });
    attachTickHook(host);
    wsGateway = new WsGateway({
      server: host.server,
      port: options.childPort ?? 0,
      host: "127.0.0.1",
      maxBufferedBytes: options.maxBufferedBytes,
      logger,
    });
    const address = await wsGateway.start();
    ops = new OpsServer({
      host,
      port: options.childOpsPort ?? 0,
      bindHost: "127.0.0.1",
      adminToken: CHILD_ADMIN_TOKEN,
      logger,
    });
    const opsAddress = await ops.start();
    host.start();
    rssTimer = setInterval(() => {
      const sample = rssSample();
      void sendIpc({
        type: "soak-rss",
        rssBytes: sample.rssBytes,
        rssMB: sample.rssMB,
        heapUsedMB: sample.heapUsedMB,
      });
    }, 500);
    process.stdout.write(
      `${CHILD_READY_PREFIX}${JSON.stringify({
        wsHost: "127.0.0.1",
        wsPort: address.port,
        opsHost: opsAddress.host,
        opsPort: opsAddress.port,
        worlds: [{ worldId, gameId: game.id }],
        pid: process.pid,
      })}\n`,
    );
  } else {
    const entries = [];
    for (let i = 0; i < worldCount; i += 1) {
      const worldId = `soak-${i}`;
      worldIds.push(worldId);
      entries.push({
        worldId,
        server: {
          game,
          tickRate: options.tickRate,
          viewRadius: options.viewRadius,
          logger,
        },
        store,
        saveIntervalTicks: options.saveIntervalTicks,
        saveOnStop: true,
        offlineProgress: false as const,
      });
    }
    manager = await WorldManager.create({ worlds: entries, logger });
    for (const worldHost of manager.list()) attachTickHook(worldHost);
    worldGateway = new WorldGateway({
      worlds: manager,
      port: options.childPort ?? 0,
      host: "127.0.0.1",
      defaultWorldId: worldIds[0]!,
      maxBufferedBytes: options.maxBufferedBytes,
      logger,
    });
    const address = await worldGateway.start();
    ops = new OpsServer({
      manager,
      port: options.childOpsPort ?? 0,
      bindHost: "127.0.0.1",
      adminToken: CHILD_ADMIN_TOKEN,
      logger,
    });
    const opsAddress = await ops.start();
    manager.start();
    rssTimer = setInterval(() => {
      const sample = rssSample();
      void sendIpc({
        type: "soak-rss",
        rssBytes: sample.rssBytes,
        rssMB: sample.rssMB,
        heapUsedMB: sample.heapUsedMB,
      });
    }, 500);
    process.stdout.write(
      `${CHILD_READY_PREFIX}${JSON.stringify({
        wsHost: "127.0.0.1",
        wsPort: address.port,
        opsHost: opsAddress.host,
        opsPort: opsAddress.port,
        worlds: worldIds.map((worldId) => ({ worldId, gameId: game.id })),
        pid: process.pid,
      })}\n`,
    );
  }

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (rssTimer !== null) clearInterval(rssTimer);
    rssTimer = null;
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
    let failure: string | null = null;
    try {
      if (wsGateway !== null) await wsGateway.close();
      if (worldGateway !== null) await worldGateway.close();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    try {
      if (host !== null) await host.stop();
      if (manager !== null) await manager.stop();
    } catch (error) {
      failure = failure ?? (error instanceof Error ? error.message : String(error));
    }
    try {
      if (ops !== null) await ops.close();
    } catch (error) {
      failure = failure ?? (error instanceof Error ? error.message : String(error));
    }
    if (failure !== null) {
      process.stderr.write(`soak child shutdown failed: ${failure}\n`);
      process.exit(1);
      return;
    }
    process.stdout.write(
      `${CHILD_STOPPED_PREFIX}${JSON.stringify({ signal, worlds: worldIds, pid: process.pid })}\n`,
    );
    process.exit(0);
  };
  const onSigterm = (): void => {
    void shutdown("SIGTERM");
  };
  const onSigint = (): void => {
    void shutdown("SIGINT");
  };
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
}

// ---------------------------------------------------------------------------
// Chaos / crash-recovery scenario
// ---------------------------------------------------------------------------

interface ChildReadyInfo {
  wsHost: string;
  wsPort: number;
  opsHost: string;
  opsPort: number;
  worlds: Array<{ worldId: string; gameId: string }>;
  pid: number;
}

interface ChildHandle {
  child: ChildProcess;
  ready: ChildReadyInfo;
  baseUrl: string;
  opsUrl: string;
  urls: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>;
  stderrTail: () => string;
}

async function allocateFreePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => {
      return new Promise<{ server: ReturnType<typeof createNetServer>; port: number }>(
        (resolveServer, rejectServer) => {
          const server = createNetServer();
          server.once("error", rejectServer);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              server.close();
              rejectServer(new Error("failed to allocate ephemeral port"));
              return;
            }
            resolveServer({ server, port: address.port });
          });
        },
      );
    }),
  );
  const ports = servers.map((entry) => entry.port);
  await Promise.all(
    servers.map(
      (entry) =>
        new Promise<void>((resolveClose) => {
          entry.server.close(() => resolveClose());
        }),
    ),
  );
  return ports;
}

function spawnChildServer(
  options: SoakOptions,
  dataDir: string,
  ports: { wsPort: number; opsPort: number },
): Promise<ChildHandle> {
  const scriptPath = fileURLToPath(import.meta.url);
  const args = [
    "--import",
    "tsx",
    scriptPath,
    "--child-server",
    "--game",
    options.game,
    "--worlds",
    String(options.worlds),
    "--data-dir",
    dataDir,
    "--port",
    String(ports.wsPort),
    "--ops-port",
    String(ports.opsPort),
    "--tick-rate",
    String(options.tickRate),
    "--view-radius",
    String(options.viewRadius),
    "--save-interval-ticks",
    String(options.saveIntervalTicks),
    "--max-buffered-bytes",
    String(options.maxBufferedBytes),
  ];
  if (options.entities !== undefined && options.game === "synthetic") {
    args.push("--entities", String(options.entities));
  }
  if (options.scale !== undefined) args.push("--scale", String(options.scale));
  if (options.activeRadius !== undefined) args.push("--active-radius", String(options.activeRadius));
  if (options.lodSector !== undefined) args.push("--lod-sector", String(options.lodSector));
  if (options.lodRadius !== undefined) args.push("--lod-radius", String(options.lodRadius));
  if (options.lodLinger !== undefined) args.push("--lod-linger", String(options.lodLinger));
  const env: NodeJS.ProcessEnv = { ...process.env, ...survivalEnv(options) };
  const child = spawn(process.execPath, args, {
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stdoutBuffer = "";
  let stderrText = "";
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>(
    (resolveExit) => {
      child.once("exit", (code, signal) => {
        resolveExit({ code, signal, timedOut: false });
      });
    },
  );
  const ready = new Promise<ChildHandle>((resolveReady, rejectReady) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      rejectReady(
        new Error(`soak child failed to become ready within 30s; stderr: ${stderrText.slice(-1000)}`),
      );
    }, 30_000);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuffer += chunk.toString();
      for (;;) {
        const newline = stdoutBuffer.indexOf("\n");
        if (newline === -1) break;
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.startsWith(CHILD_READY_PREFIX)) {
          if (settled) continue;
          try {
            const info = JSON.parse(line.slice(CHILD_READY_PREFIX.length)) as ChildReadyInfo;
            settled = true;
            clearTimeout(timeout);
            const baseUrl = `ws://${info.wsHost}:${info.wsPort}`;
            const opsUrl = `http://${info.opsHost}:${info.opsPort}`;
            const urls =
              info.worlds.length === 1
                ? [baseUrl]
                : info.worlds.map(
                    (world) => `${baseUrl}/worlds/${encodeURIComponent(world.worldId)}`,
                  );
            const handle: ChildHandle = {
              child,
              ready: info,
              baseUrl,
              opsUrl,
              urls,
              exited: exitPromise,
              stderrTail: () => stderrText.slice(-2000),
            };
            child.on("message", (message: unknown) => {
              if (typeof message === "object" && message !== null) {
                const record = message as Record<string, unknown>;
                if (record.type === "soak-tick") onChildTick(handle, record);
                else if (record.type === "soak-rss") onChildRss(record);
              }
            });
            resolveReady(handle);
          } catch (error) {
            settled = true;
            clearTimeout(timeout);
            rejectReady(error instanceof Error ? error : new Error(String(error)));
          }
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrText += chunk.toString();
      if (stderrText.length > 20_000) stderrText = stderrText.slice(-20_000);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectReady(error);
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectReady(
        new Error(
          `soak child exited before ready (code=${code}, signal=${signal}): ${stderrText.slice(-1000)}`,
        ),
      );
    });
  });
  return ready;
}

// Child chaos IPC collections scoped to the active chaos run.
let childTickSamples: number[] = [];
let childRssSamples: Array<{ tSec: number; rssMB: number; heapUsedMB: number }> = [];
let childRssStartMs = performance.now();

function onChildTick(_handle: ChildHandle, record: Record<string, unknown>): void {
  if (typeof record.ms === "number" && Number.isFinite(record.ms)) {
    childTickSamples.push(record.ms);
  }
}

function onChildRss(record: Record<string, unknown>): void {
  if (typeof record.rssMB !== "number") return;
  childRssSamples.push({
    tSec: round((performance.now() - childRssStartMs) / 1000, 2),
    rssMB: record.rssMB,
    heapUsedMB: typeof record.heapUsedMB === "number" ? record.heapUsedMB : 0,
  });
}

interface AdminWorldStatus {
  worldId: string;
  gameId: string;
  tick: number;
  entities: number;
  connections: number;
  sessions: Array<{ sessionId: string; participantKey: string; entityId: EntityId | null; connectedAtTick: number }>;
  saves: number;
  saveStatus?: Record<string, unknown>;
  tickTiming?: Record<string, unknown>;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}: ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as T;
}

async function adminStatus(opsUrl: string): Promise<{ raw: Record<string, unknown>; worlds: AdminWorldStatus[] }> {
  const raw = await fetchJson<Record<string, unknown>>(`${opsUrl}/status`, {
    headers: { Authorization: `Bearer ${CHILD_ADMIN_TOKEN}` },
  });
  let worlds: AdminWorldStatus[];
  if (Array.isArray(raw.worlds)) {
    worlds = (raw.worlds as Array<Record<string, unknown>>).map((entry) => ({
      worldId: String(entry.worldId),
      gameId: String(entry.gameId),
      tick: Number(entry.tick ?? 0),
      entities: Number(entry.entities ?? 0),
      connections: Number(entry.connections ?? 0),
      sessions: Array.isArray(entry.sessions)
        ? (entry.sessions as Array<Record<string, unknown>>).map((session) => ({
            sessionId: String(session.sessionId),
            participantKey: String(session.participantKey),
            entityId: session.entityId === null || session.entityId === undefined ? null : Number(session.entityId),
            connectedAtTick: Number(session.connectedAtTick ?? 0),
          }))
        : [],
      saves: Number(entry.saves ?? 0),
      saveStatus: (raw.saveStatus as Record<string, unknown> | undefined)?.[String(entry.worldId)] as
        | Record<string, unknown>
        | undefined,
    }));
  } else {
    worlds = [
      {
        worldId: String(raw.worldId),
        gameId: String(raw.gameId),
        tick: Number(raw.tick ?? 0),
        entities: Number(raw.entities ?? 0),
        connections: Number(raw.connections ?? 0),
        sessions: Array.isArray(raw.sessions)
          ? (raw.sessions as Array<Record<string, unknown>>).map((session) => ({
              sessionId: String(session.sessionId),
              participantKey: String(session.participantKey),
              entityId: session.entityId === null || session.entityId === undefined ? null : Number(session.entityId),
              connectedAtTick: Number(session.connectedAtTick ?? 0),
            }))
          : [],
        saves: Number(raw.saves ?? 0),
        saveStatus: raw.saveStatus as Record<string, unknown> | undefined,
        tickTiming: raw.tickTiming as Record<string, unknown> | undefined,
      },
    ];
  }
  return { raw, worlds };
}

async function adminSave(opsUrl: string): Promise<Record<string, unknown>> {
  return fetchJson<Record<string, unknown>>(`${opsUrl}/admin/save`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CHILD_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
}

function statusMap(status: AdminWorldStatus[]): Map<string, AdminWorldStatus> {
  return new Map(status.map((world) => [world.worldId, world]));
}

function sessionEntityMap(worlds: AdminWorldStatus[]): Map<string, EntityId | null> {
  const result = new Map<string, EntityId | null>();
  for (const world of worlds) {
    for (const session of world.sessions) {
      result.set(session.participantKey, session.entityId);
    }
  }
  return result;
}

async function snapshotDigestFromStore(dataDir: string, worldId: string): Promise<{
  tick: number;
  entities: number;
  digest: string;
  primaryBytes: number;
}> {
  const store = new FileWorldStore(dataDir, { backups: 2 });
  const snapshot = await store.load(worldId);
  if (snapshot === null) throw new Error(`no snapshot for world ${worldId}`);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        tick: snapshot.tick,
        entities: snapshot.entities,
        gameState: snapshot.gameState ?? null,
      }),
    )
    .digest("hex");
  const primaryBytes = (await stat(join(dataDir, `${worldId}.json`))).size;
  return { tick: snapshot.tick, entities: snapshot.entities.length, digest, primaryBytes };
}

async function waitForExit(
  handle: ChildHandle,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }> {
  const result = await Promise.race([
    handle.exited,
    sleep(timeoutMs).then(() => ({ code: null, signal: null, timedOut: true })),
  ]);
  return result;
}

async function waitForStatus(
  opsUrl: string,
  predicate: (status: AdminWorldStatus[]) => boolean,
  timeoutMs: number,
  errorLabel: string,
): Promise<AdminWorldStatus[]> {
  const deadline = performance.now() + timeoutMs;
  let lastError = "";
  while (performance.now() < deadline) {
    try {
      const status = await adminStatus(opsUrl);
      if (predicate(status.worlds)) return status.worlds;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${errorLabel} (${lastError})`);
}

async function waitForChildReadyExit(
  options: SoakOptions,
  dataDir: string,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  // Spawn an intentionally failing child and wait for its exit without ready.
  const scriptPath = fileURLToPath(import.meta.url);
  const args = [
    "--import",
    "tsx",
    scriptPath,
    "--child-server",
    "--game",
    options.game,
    "--worlds",
    String(options.worlds),
    "--data-dir",
    dataDir,
    "--tick-rate",
    String(options.tickRate),
    "--view-radius",
    String(options.viewRadius),
    "--save-interval-ticks",
    String(options.saveIntervalTicks),
  ];
  if (options.game === "synthetic") args.push("--entities", String(options.entities));
  if (options.scale !== undefined) args.push("--scale", String(options.scale));
  const env: NodeJS.ProcessEnv = { ...process.env, ...survivalEnv(options) };
  const child = spawn(process.execPath, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
    if (stderr.length > 10_000) stderr = stderr.slice(-10_000);
  });
  const exit = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    }),
    sleep(timeoutMs).then(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      return { code: null, signal: null };
    }),
  ]);
  return {
    code: exit.code,
    signal: exit.signal,
    stderr: `${stderr}\n${stdout.includes(CHILD_READY_PREFIX) ? "UNEXPECTED_READY" : ""}`,
  };
}

export interface ChaosSummary {
  ok: boolean;
  mode: "chaos";
  game: string;
  scale?: number;
  requested: Record<string, unknown>;
  durationSec: number;
  phases: Array<{
    name: string;
    ok: boolean;
    details: Record<string, unknown>;
  }>;
  ticks: number;
  tickMs: Percentiles;
  slowSamples: number;
  slowTickMs: number;
  memory: {
    startRssMB: number;
    endRssMB: number;
    peakRssMB: number;
    trend: Array<{ tSec: number; rssMB: number; heapUsedMB: number }>;
  };
  saves: {
    totalObserved: number;
    autoSaveIntervalTicks: number;
    lastSaveDurationMs: number | null;
    maxPrimaryBytes: number;
  };
  network: LoadSummary;
  recovery: {
    snapshotTick: number | null;
    snapshotEntities: number | null;
    snapshotDigest: string | null;
    restoredTick: number | null;
    restoredEntities: number | null;
    participantsExpected: number;
    participantsReconnected: number;
    participantEntityMatches: number;
    gracefulSnapshotTick: number | null;
    backupTick: number | null;
    backupEntities: number | null;
    corruptPrimaryFailFast: boolean;
    corruptPrimaryUnchanged: boolean;
  };
  errors: string[];
  invariants: Record<string, boolean>;
  dataDir?: string;
  elapsedMs: number;
}

async function runChaosScenario(options: SoakOptions): Promise<ChaosSummary> {
  const ownDir = options.dataDir === undefined;
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "pws-chaos-")));
  const startedAt = performance.now();
  const errors: string[] = [];
  const phases: ChaosSummary["phases"] = [];
  childTickSamples = [];
  childRssSamples = [];
  childRssStartMs = performance.now();
  let driver: LoadDriver | null = null;
  let activeChild: ChildHandle | null = null;
  let activeChildPid: number | null = null;

  const stopActiveChild = async (): Promise<void> => {
    if (activeChild === null) return;
    const handle = activeChild;
    activeChild = null;
    if (handle.child.exitCode === null && handle.child.signalCode === null) {
      try {
        handle.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await waitForExit(handle, 10_000);
    }
  };

  try {
    const worldCount = Math.max(1, options.worlds);
    const loadMs = Math.max(1000, options.seconds * 1000);
    const churnEnabled = options.churnExplicit ? options.churn : true;
    const [wsPort, opsPort] = await allocateFreePorts(2);
    const ports = { wsPort: wsPort!, opsPort: opsPort! };
    const observedSaveCounts: number[] = [];
    const saveFailures: number[] = [];
    let observedSaveDurationMs = 0;
    const recordSaveStats = (status: { worlds: AdminWorldStatus[] }): void => {
      observedSaveCounts.push(Math.max(0, ...status.worlds.map((world) => world.saves)));
      for (const world of status.worlds) {
        const failed = world.saveStatus?.failedSaves;
        if (typeof failed === "number") saveFailures.push(failed);
        const duration = world.saveStatus?.lastSaveDurationMs;
        if (typeof duration === "number" && Number.isFinite(duration)) {
          observedSaveDurationMs = Math.max(observedSaveDurationMs, duration);
        }
      }
    };

    // Phase A: hard crash (SIGKILL) and snapshot recovery.
    const handle1 = await spawnChildServer(options, dataDir, ports);
    activeChild = handle1;
    activeChildPid = handle1.ready.pid;
    const urls = handle1.urls;
    driver = new LoadDriver({
      urls,
      clients: options.clients,
      commandHz: options.commandHz,
      burstEveryMs: options.burstEveryMs > 0 ? options.burstEveryMs : 1000,
      burstSize: options.burstSize,
      churn: churnEnabled,
      churnIntervalMs: options.churnIntervalMs,
      participantPrefix: "chaos",
      reconnectDelayMs: 200,
    });
    driver.start();
    await driver.waitForAllWelcomed(30_000);
    await sleep(Math.max(600, loadMs * 0.5));
    // Pause churn and let every slot rejoin so the captured participant map is
    // complete, then force an explicit save as the crash restore point.
    driver.setChurnPaused(true);
    await driver.waitForAllWelcomed(10_000);
    await adminSave(handle1.opsUrl);
    const preKillStatus = await adminStatus(handle1.opsUrl);
    recordSaveStats(preKillStatus);
    const preKillMap = statusMap(preKillStatus.worlds);
    const participantEntityBefore = sessionEntityMap(preKillStatus.worlds);
    const primaryWorldId = preKillStatus.worlds[0]!.worldId;
    const snapshotBeforeKill = await snapshotDigestFromStore(dataDir, primaryWorldId);
    // Let clients keep mutating briefly after the save so kill discards some work.
    await sleep(250);
    try {
      handle1.child.kill("SIGKILL");
    } catch (error) {
      errors.push(`SIGKILL failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const killed = await waitForExit(handle1, 10_000);
    activeChild = null;
    activeChildPid = null;
    // Keep clients retrying while the server is down, but suppress expected
    // connection-refused noise in the summary.
    driver.setSuppressConnectionErrors(true);
    const handle2 = await spawnChildServer(options, dataDir, ports);
    activeChild = handle2;
    activeChildPid = handle2.ready.pid;
    await driver.waitForAllWelcomed(30_000);
    driver.setSuppressConnectionErrors(false);
    const restoredStatus = await waitForStatus(
      handle2.opsUrl,
      (worlds) => worlds.length === worldCount && worlds.every((world) => world.tick >= snapshotBeforeKill.tick),
      15_000,
      "restored world status after SIGKILL",
    );
    const restoredMap = statusMap(restoredStatus);
    const restoredSessions = sessionEntityMap(restoredStatus);
    let participantEntityMatches = 0;
    for (const [key, eid] of participantEntityBefore) {
      if (restoredSessions.get(key) === eid) participantEntityMatches += 1;
    }
    const mainRestored = restoredMap.get(primaryWorldId)!;
    const killPhaseOk =
      killed.code === null &&
      killed.signal === "SIGKILL" &&
      mainRestored.tick >= snapshotBeforeKill.tick &&
      mainRestored.entities === snapshotBeforeKill.entities &&
      participantEntityMatches === participantEntityBefore.size &&
      participantEntityBefore.size >= options.clients;
    if (!killPhaseOk) {
      errors.push(
        `SIGKILL recovery mismatch: snapshot tick=${snapshotBeforeKill.tick} entities=${snapshotBeforeKill.entities}, restored tick=${mainRestored.tick} entities=${mainRestored.entities}, participants ${participantEntityMatches}/${participantEntityBefore.size}`,
      );
    }
    phases.push({
      name: "sigkill_crash_recovery",
      ok: killPhaseOk,
      details: {
        signal: killed.signal,
        snapshotTick: snapshotBeforeKill.tick,
        snapshotEntities: snapshotBeforeKill.entities,
        snapshotDigest: snapshotBeforeKill.digest,
        restoredTick: mainRestored.tick,
        restoredEntities: mainRestored.entities,
        participantsBefore: participantEntityBefore.size,
        participantsReconnected: restoredSessions.size,
        participantEntityMatches,
        savesBeforeKill: preKillMap.get(primaryWorldId)?.saves ?? 0,
      },
    });

    // Phase B: graceful SIGTERM flush and recovery (resume churn during load).
    driver.setChurnPaused(false);
    await sleep(Math.max(500, loadMs * 0.25));
    driver.setChurnPaused(true);
    await driver.waitForAllWelcomed(10_000);
    await adminSave(handle2.opsUrl);
    const preStopStatus = await adminStatus(handle2.opsUrl);
    recordSaveStats(preStopStatus);
    const preStopPrimary = preStopStatus.worlds[0]!;
    const preStopMap = sessionEntityMap(preStopStatus.worlds);
    handle2.child.kill("SIGTERM");
    const graceful = await waitForExit(handle2, 10_000);
    const gracefulExitOk = graceful.code === 0 && graceful.timedOut !== true;
    if (!gracefulExitOk) {
      errors.push(`graceful stop failed: code=${graceful.code} signal=${graceful.signal}`);
    }
    const gracefulSnapshot = await snapshotDigestFromStore(dataDir, primaryWorldId);
    activeChild = null;
    activeChildPid = null;
    const handle3 = await spawnChildServer(options, dataDir, ports);
    activeChild = handle3;
    activeChildPid = handle3.ready.pid;
    await driver.waitForAllWelcomed(30_000);
    const afterGracefulStatus = await waitForStatus(
      handle3.opsUrl,
      (worlds) => worlds.every((world) => world.tick >= gracefulSnapshot.tick),
      15_000,
      "restored world after SIGTERM",
    );
    const afterGraceful = statusMap(afterGracefulStatus).get(primaryWorldId)!;
    const afterGracefulSessions = sessionEntityMap(afterGracefulStatus);
    let gracefulParticipantMatches = 0;
    for (const [key, eid] of preStopMap) {
      if (afterGracefulSessions.get(key) === eid) gracefulParticipantMatches += 1;
    }
    const gracefulPhaseOk =
      gracefulExitOk &&
      gracefulSnapshot.tick >= preStopPrimary.tick &&
      gracefulSnapshot.entities === preStopPrimary.entities &&
      afterGraceful.tick >= gracefulSnapshot.tick &&
      afterGraceful.entities === gracefulSnapshot.entities &&
      gracefulParticipantMatches === preStopMap.size;
    if (!gracefulPhaseOk) {
      errors.push(
        `SIGTERM recovery mismatch: preStop tick=${preStopPrimary.tick} entities=${preStopPrimary.entities}, snapshot tick=${gracefulSnapshot.tick} entities=${gracefulSnapshot.entities}, restored tick=${afterGraceful.tick} entities=${afterGraceful.entities}, participants ${gracefulParticipantMatches}/${preStopMap.size}`,
      );
    }
    phases.push({
      name: "sigterm_graceful_recovery",
      ok: gracefulPhaseOk,
      details: {
        exitCode: graceful.code,
        preStopTick: preStopPrimary.tick,
        snapshotTick: gracefulSnapshot.tick,
        snapshotEntities: gracefulSnapshot.entities,
        snapshotDigest: gracefulSnapshot.digest,
        restoredTick: afterGraceful.tick,
        restoredEntities: afterGraceful.entities,
        participantsReconnected: afterGracefulSessions.size,
        participantEntityMatches: gracefulParticipantMatches,
      },
    });

    const finalNetwork = driver.summary();
    await driver.stop();
    driver = null;
    await stopActiveChild();

    // Phase C: corrupt primary fail-fast + backup recovery.
    const primaryPath = join(dataDir, `${primaryWorldId}.json`);
    const backupPath = join(dataDir, `${primaryWorldId}.json.bak.1`);
    const backupStore = new FileWorldStore(dataDir, { backups: 2 });
    const backupSnap = await backupStore.loadBackup(primaryWorldId, 1);
    if (backupSnap === null) throw new Error(`no backup snapshot for world ${primaryWorldId}`);
    const backupInfo = {
      tick: backupSnap.tick,
      entities: backupSnap.entities.length,
    };
    const primaryBeforeCorrupt = await readFile(primaryPath);
    const garbage = Buffer.from("{ definitely-not-a-valid-snapshot\n", "utf8");
    await writeFile(primaryPath, garbage);
    const corruptedRun = await waitForChildReadyExit(options, dataDir, 15_000);
    const corruptFailFast =
      corruptedRun.code !== null &&
      corruptedRun.code !== 0 &&
      !corruptedRun.stderr.includes("UNEXPECTED_READY");
    const primaryAfterCorrupt = await readFile(primaryPath);
    const corruptUnchanged =
      primaryAfterCorrupt.length === garbage.length &&
      primaryAfterCorrupt.equals(garbage);
    if (!corruptFailFast) {
      errors.push(`corrupt primary did not fail fast: code=${corruptedRun.code} stderr=${corruptedRun.stderr.slice(0, 400)}`);
    }
    if (!corruptUnchanged) {
      errors.push("corrupt primary snapshot was modified or overwritten on failed startup");
    }
    void primaryBeforeCorrupt;
    // Restore the backup through the operator CLI helper (lazy import keeps
    // benchmark/soak runs free of the experimental node:sqlite import warning).
    const { restoreBackup } = await import("./restore-backup.js");
    await restoreBackup({
      backend: "file",
      dataDir,
      worldId: primaryWorldId,
      stepsBack: 1,
      apply: true,
      backups: 2,
      out: () => {},
    });
    const restoredBackupMeta = await snapshotDigestFromStore(dataDir, primaryWorldId);
    const handle4 = await spawnChildServer(options, dataDir, ports);
    activeChild = handle4;
    activeChildPid = handle4.ready.pid;
    const backupStatus = await waitForStatus(
      handle4.opsUrl,
      (worlds) =>
        worlds.length === worldCount &&
        worlds.every((world) => world.worldId !== primaryWorldId || world.tick >= restoredBackupMeta.tick),
      15_000,
      "restored backup status",
    );
    const backupRestored = statusMap(backupStatus).get(primaryWorldId)!;
    const corruptPhaseOk =
      corruptFailFast &&
      corruptUnchanged &&
      backupRestored.tick >= restoredBackupMeta.tick &&
      backupRestored.entities === restoredBackupMeta.entities &&
      backupPath.length > 0;
    if (!corruptPhaseOk) {
      errors.push(
        `backup recovery mismatch: backup tick=${restoredBackupMeta.tick} entities=${restoredBackupMeta.entities}, restored tick=${backupRestored.tick} entities=${backupRestored.entities}`,
      );
    }
    phases.push({
      name: "corrupt_primary_failfast_backup_recovery",
      ok: corruptPhaseOk,
      details: {
        corruptExitCode: corruptedRun.code,
        corruptFailFast,
        corruptPrimaryUnchanged: corruptUnchanged,
        backupTick: backupInfo.tick,
        backupEntities: backupInfo.entities,
        restoredTick: backupRestored.tick,
        restoredEntities: backupRestored.entities,
        restoredDigest: restoredBackupMeta.digest,
      },
    });

    // Collect final save/memory stats before shutting the last child.
    let finalStatuses: AdminWorldStatus[] = [];
    try {
      const finalStatusResult = await adminStatus(handle4.opsUrl);
      finalStatuses = finalStatusResult.worlds;
      recordSaveStats(finalStatusResult);
    } catch {
      finalStatuses = [];
    }
    await stopActiveChild();
    activeChild = null;

    // Pull child stderr for diagnostics if health checks failed.
    if (errors.length > 0) {
      const tail = handle4.stderrTail();
      if (tail.length > 0) errors.push(`child stderr tail: ${tail.slice(-800)}`);
    }

    const tickStats = percentiles(childTickSamples);
    const slowSamples = childTickSamples.filter((ms) => ms > 50).length;
    const lastSaveDurationMs = observedSaveDurationMs;
    let maxPrimaryBytes = 0;
    for (const world of finalStatuses) {
      try {
        const bytes = (await stat(join(dataDir, `${world.worldId}.json`))).size;
        maxPrimaryBytes = Math.max(maxPrimaryBytes, bytes);
      } catch {
        // ignore
      }
    }
    const memoryTrend = [...childRssSamples];
    const peakRssMB = memoryTrend.length > 0 ? Math.max(...memoryTrend.map((s) => s.rssMB)) : 0;
    const startRssMB = memoryTrend.length > 0 ? memoryTrend[0]!.rssMB : 0;
    const endRssMB = memoryTrend.length > 0 ? memoryTrend[memoryTrend.length - 1]!.rssMB : 0;
    const savesTotal = observedSaveCounts.reduce((sum, count) => sum + count, 0);
    const failedSavesObserved = saveFailures.reduce((sum, count) => sum + count, 0);
    if (failedSavesObserved > 0) {
      errors.push(`observed ${failedSavesObserved} failed save attempt(s) in child status`);
    }

    const invariants: Record<string, boolean> = {
      sigkillRecovery: phases.find((phase) => phase.name === "sigkill_crash_recovery")?.ok === true,
      sigtermRecovery: phases.find((phase) => phase.name === "sigterm_graceful_recovery")?.ok === true,
      corruptFailFast: corruptFailFast && corruptUnchanged,
      backupRecovery: phases.find((phase) => phase.name === "corrupt_primary_failfast_backup_recovery")?.ok === true,
      clientsConnected: finalNetwork.clientsWelcomedEver > 0,
      noProtocolErrors: finalNetwork.protocolErrors === 0,
      noServerErrorMessages: finalNetwork.errorMessages === 0,
      noFailedSaves: failedSavesObserved === 0,
      noErrors: errors.length === 0,
    };
    const ok = Object.values(invariants).every(Boolean);
    const summary: ChaosSummary = {
      ok,
      mode: "chaos",
      game: options.game,
      ...(options.scale !== undefined ? { scale: options.scale } : {}),
      requested: {
        entities: options.game === "synthetic" ? options.entities : undefined,
        worlds: worldCount,
        clients: options.clients,
        seconds: options.seconds,
        commandHz: options.commandHz,
        burstEveryMs: options.burstEveryMs,
        burstSize: options.burstSize,
        churn: churnEnabled,
        saveIntervalTicks: options.saveIntervalTicks,
        viewRadius: options.viewRadius,
        tickRate: options.tickRate,
      },
      durationSec: round((performance.now() - startedAt) / 1000, 2),
      phases,
      ticks: childTickSamples.length,
      tickMs: tickStats,
      slowSamples,
      slowTickMs: 50,
      memory: {
        startRssMB,
        endRssMB,
        peakRssMB,
        trend: memoryTrend,
      },
      saves: {
        totalObserved: savesTotal,
        autoSaveIntervalTicks: options.saveIntervalTicks,
        lastSaveDurationMs: lastSaveDurationMs > 0 ? round(lastSaveDurationMs) : null,
        maxPrimaryBytes,
      },
      network: finalNetwork,
      recovery: {
        snapshotTick:
          (phases[0]?.details.snapshotTick as number | undefined) ?? null,
        snapshotEntities:
          (phases[0]?.details.snapshotEntities as number | undefined) ?? null,
        snapshotDigest:
          (phases[0]?.details.snapshotDigest as string | undefined) ?? null,
        restoredTick:
          (phases[0]?.details.restoredTick as number | undefined) ?? null,
        restoredEntities:
          (phases[0]?.details.restoredEntities as number | undefined) ?? null,
        participantsExpected: participantEntityBefore.size,
        participantsReconnected: restoredSessions.size,
        participantEntityMatches,
        gracefulSnapshotTick: gracefulSnapshot.tick,
        backupTick: backupInfo.tick,
        backupEntities: backupInfo.entities,
        corruptPrimaryFailFast: corruptFailFast,
        corruptPrimaryUnchanged: corruptUnchanged,
      },
      errors,
      invariants,
      ...(options.keepData ? { dataDir } : {}),
      elapsedMs: round(performance.now() - startedAt, 1),
    };
    if (ownDir && !options.keepData) {
      await rm(dataDir, { recursive: true, force: true });
    }
    return summary;
  } finally {
    if (driver !== null) {
      try {
        await driver.shutdownAbrupt();
      } catch {
        // best effort
      }
    }
    await stopActiveChild();
    void activeChildPid;
    if (ownDir && !options.keepData) {
      try {
        await rm(dataDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Text formatting / main
// ---------------------------------------------------------------------------

function formatLoadSummary(summary: ScenarioSummary | ChaosSummary): string {
  if (summary.mode === "chaos") {
    const lines = [
      "soak chaos summary",
      `  ok: ${summary.ok}`,
      `  game: ${summary.game}${summary.scale !== undefined ? ` scale=${summary.scale}` : ""}`,
      `  duration: ${summary.durationSec}s elapsed=${summary.elapsedMs}ms`,
      `  ticks: ${summary.ticks} p50=${summary.tickMs.p50}ms p95=${summary.tickMs.p95}ms p99=${summary.tickMs.p99}ms max=${summary.tickMs.max}ms slowSamples=${summary.slowSamples}`,
      `  memory: start=${summary.memory.startRssMB}MB end=${summary.memory.endRssMB}MB peak=${summary.memory.peakRssMB}MB`,
      `  saves: observed=${summary.saves.totalObserved} autoIntervalTicks=${summary.saves.autoSaveIntervalTicks} lastDurationMs=${summary.saves.lastSaveDurationMs ?? "-"} maxPrimaryBytes=${summary.saves.maxPrimaryBytes}`,
      `  network: clients=${summary.network.clients} welcomed=${summary.network.clientsWelcomedEver} reconnects=${summary.network.reconnects} churnDrops=${summary.network.churnDrops} sent=${summary.network.messagesSent} received=${summary.network.messagesReceived} bytesIn=${summary.network.bytesIn} stateBytesIn=${summary.network.stateBytesIn}`,
      `  commands: sent=${summary.network.commandsSent} ok=${summary.network.commandResultsOk} failed=${summary.network.commandResultsError}`,
      `  recovery: snapshotTick=${summary.recovery.snapshotTick} snapshotEntities=${summary.recovery.snapshotEntities} restoredTick=${summary.recovery.restoredTick} restoredEntities=${summary.recovery.restoredEntities} participants=${summary.recovery.participantEntityMatches}/${summary.recovery.participantsExpected}`,
    ];
    for (const phase of summary.phases) {
      lines.push(`  phase ${phase.name}: ok=${phase.ok}`);
    }
    if (summary.errors.length > 0) {
      lines.push("  errors:");
      for (const error of summary.errors) lines.push(`    - ${error}`);
    }
    return lines.join("\n");
  }
  const lines = [
    "soak summary",
    `  ok: ${summary.ok}`,
    `  mode: ${summary.mode} game: ${summary.game}${summary.scale !== undefined ? ` scale=${summary.scale}` : ""}`,
    `  worlds: ${summary.worlds.map((world) => `${world.worldId}(${world.endEntities}e,${world.tick}t,${world.saves}s)`).join(" ")}`,
    `  entities: start=${summary.totalEntitiesAtStart} end=${summary.totalEntitiesAtEnd}`,
    `  duration: ${summary.durationSec}s setup=${summary.setupMs}ms elapsed=${summary.elapsedMs}ms`,
    `  ticks: ${summary.ticks} p50=${summary.tickMs.p50}ms p95=${summary.tickMs.p95}ms p99=${summary.tickMs.p99}ms max=${summary.tickMs.max}ms mean=${summary.tickMs.mean}ms slowTicks=${summary.slowTicks} (threshold ${summary.slowTickMs}ms)`,
    `  memory: start=${summary.memory.startRssMB}MB end=${summary.memory.endRssMB}MB peak=${summary.memory.peakRssMB}MB heapEnd=${summary.memory.heapUsedEndMB}MB`,
    `  saves: total=${summary.saves.total} failed=${summary.saves.failed} periodic=${summary.saves.periodicSaveRequests} lastDurationMs=${summary.saves.lastSaveDurationMs ?? "-"}`,
  ];
  if (summary.snapshot !== undefined) {
    lines.push(
      `  snapshot: rawBytes=${summary.snapshot.rawBytesTotal} gzipContainerBytes=${summary.snapshot.gzipContainerBytesTotal} serializeMs=${summary.snapshot.maxSerializeMs} gzipMs=${summary.snapshot.maxGzipMs} saveNowMs=${summary.snapshot.maxSaveNowMs}`,
    );
  }
  lines.push(
    `  network: clients=${summary.network.clients} welcomed=${summary.network.clientsWelcomedEver} currently=${summary.network.clientsCurrentlyWelcomed} reconnects=${summary.network.reconnects} churnDrops=${summary.network.churnDrops}`,
    `  traffic: in=${summary.network.bytesIn} (${summary.network.bytesInPerSec}B/s) stateIn=${summary.network.stateBytesIn} (${summary.network.stateBytesInPerSec}B/s) out=${summary.network.bytesOut} (${summary.network.bytesOutPerSec}B/s)`,
    `  replication: stateMessages=${summary.network.stateMessages} upserts=${summary.network.stateUpserts} removes=${summary.network.stateRemoves}`,
    `  commands: sent=${summary.network.commandsSent} ok=${summary.network.commandResultsOk} failed=${summary.network.commandResultsError}`,
  );
  const systems = summary.systems.map((row) => `${row.name}=${row.emaMs}ms(max ${row.maxMs})`);
  if (systems.length > 0) lines.push(`  systems: ${systems.join(" ")}`);
  if (summary.errors.length > 0) {
    lines.push("  errors:");
    for (const error of summary.errors) lines.push(`    - ${error}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  let options: SoakOptions | "help";
  try {
    options = parseSoakArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof SoakUsageError) {
      console.error(`soak-test: ${error.message}`);
      console.error("Run with --help for usage.");
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  if (options === "help") {
    console.log(USAGE);
    return;
  }
  if (options.mode === "child") {
    await runChildServer(options);
    return;
  }
  const summary =
    options.mode === "chaos"
      ? await runChaosScenario(options)
      : await runInProcessScenario(options);
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatLoadSummary(summary));
  }
  process.exitCode = summary.ok ? 0 : 1;
}

const entryPath = process.argv[1] !== undefined ? resolve(process.argv[1]) : "";
if (entryPath === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(`soak-test failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = 1;
  });
}
