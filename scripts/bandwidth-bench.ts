/**
 * JSON vs binary state-frame bandwidth benchmark.
 *
 * Runs a real in-process WorldServer + GameDefinition (no network), captures
 * the first full state frame and one delta state frame for a session, then
 * compares encoded bytes and encode/decode speed for the JSON and binary v2
 * codecs. Prints a JSON report.
 *
 * Usage:
 *   tsx scripts/bandwidth-bench.ts --json                       # synthetic 200/2600/10000
 *   tsx scripts/bandwidth-bench.ts --game synthetic --entities 10000 --json
 *   SURVIVAL_WORLD_SCALE=4 tsx scripts/bandwidth-bench.ts --game survival --json
 *   tsx scripts/bandwidth-bench.ts --game survival --scale 8 --view-radius 24 --json
 */
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { silentLogger } from "../src/core/logger.js";
import type { GameDefinition } from "../src/game/definition.js";
import {
  decodeBinaryServerMessage,
  encodeBinaryServerMessage,
} from "../src/protocol/binary.js";
import {
  encodeServerMessage,
  PROTOCOL_VERSION,
  type ServerMessage,
  type StateMessage,
  type WelcomeMessage,
} from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer } from "../src/server/world-server.js";
import { createSyntheticGame } from "./soak-test.js";

interface BenchOptions {
  game: "synthetic" | "survival" | "demo";
  entities: number | null;
  scale: number | null;
  viewRadius: number;
  iterations: number | null;
}

class CaptureConnection implements ClientConnection {
  readonly id = "bench-client";
  readonly sent: Array<string | Uint8Array> = [];
  close(): void {
    // no-op
  }
  send(raw: string | Uint8Array): void {
    this.sent.push(raw);
  }
}

interface FrameMetrics {
  tick: number;
  upsertEntities: number;
  removeIds: number;
  events: number;
  jsonBytes: number;
  binaryBytes: number;
  savingsBytes: number;
  savingsPercent: number;
  binaryToJsonRatio: number;
  jsonEncodeMs: number;
  binaryEncodeMs: number;
  jsonDecodeMs: number;
  binaryDecodeMs: number;
  iterations: number;
}

interface ScenarioReport {
  name: string;
  gameId: string;
  worldEntities: number;
  viewRadius: number | "Infinity";
  fullState: FrameMetrics;
  deltaState: FrameMetrics | null;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseArgs(argv: readonly string[]): BenchOptions | "help" {
  const options: BenchOptions = {
    game: "synthetic",
    entities: null,
    scale: null,
    viewRadius: Number.POSITIVE_INFINITY,
    iterations: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--json":
        break;
      case "--help":
      case "-h":
        return "help";
      case "--game": {
        const value = next();
        if (value !== "synthetic" && value !== "survival" && value !== "demo") {
          throw new Error(`--game must be synthetic, survival or demo, got ${value}`);
        }
        options.game = value;
        break;
      }
      case "--entities": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--entities must be a positive integer");
        }
        options.entities = value;
        break;
      }
      case "--scale": {
        const value = Number(next());
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--scale must be a positive number");
        }
        options.scale = value;
        break;
      }
      case "--view-radius": {
        const raw = next();
        const value = raw === "Infinity" ? Number.POSITIVE_INFINITY : Number(raw);
        if (Number.isNaN(value) || value < 0) {
          throw new Error("--view-radius must be a non-negative number or Infinity");
        }
        options.viewRadius = value;
        break;
      }
      case "--iterations": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--iterations must be a positive integer");
        }
        options.iterations = value;
        break;
      }
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

function timeMs(fn: () => void, iterations: number): number {
  fn(); // warm-up
  const started = performance.now();
  for (let index = 0; index < iterations; index += 1) fn();
  return (performance.now() - started) / iterations;
}

function measureState(state: StateMessage, iterationOverride: number | null): FrameMetrics {
  const json = encodeServerMessage(state);
  const jsonBytes = Buffer.byteLength(json, "utf8");
  const binary = encodeBinaryServerMessage(state);
  const decoded = decodeBinaryServerMessage(binary);
  if (!decoded.ok) throw new Error(`binary roundtrip decode failed: ${decoded.error}`);
  // Semantic equivalence: normalized wire state must deep-equal the JSON state.
  if (!isDeepStrictEqual(decoded.value, state)) {
    throw new Error("binary decoded state differs from JSON state");
  }
  const iterations =
    iterationOverride ??
    (jsonBytes > 1_000_000 ? 10 : jsonBytes > 200_000 ? 30 : jsonBytes > 20_000 ? 100 : 500);
  const jsonEncodeMs = timeMs(() => {
    encodeServerMessage(state);
  }, iterations);
  const binaryEncodeMs = timeMs(() => {
    encodeBinaryServerMessage(state);
  }, iterations);
  const jsonDecodeMs = timeMs(() => {
    JSON.parse(json);
  }, iterations);
  const binaryDecodeMs = timeMs(() => {
    decodeBinaryServerMessage(binary);
  }, iterations);
  const savingsBytes = jsonBytes - binary.byteLength;
  return {
    tick: state.tick,
    upsertEntities: Object.keys(state.upsert).length,
    removeIds: state.remove.length,
    events: state.events?.length ?? 0,
    jsonBytes,
    binaryBytes: binary.byteLength,
    savingsBytes,
    savingsPercent: round(jsonBytes > 0 ? (savingsBytes / jsonBytes) * 100 : 0, 2),
    binaryToJsonRatio: round(jsonBytes > 0 ? binary.byteLength / jsonBytes : 0, 4),
    jsonEncodeMs: round(jsonEncodeMs),
    binaryEncodeMs: round(binaryEncodeMs),
    jsonDecodeMs: round(jsonDecodeMs),
    binaryDecodeMs: round(binaryDecodeMs),
    iterations,
  };
}

function captureFrames(
  server: WorldServer,
  conn: CaptureConnection,
): { full: StateMessage; delta: StateMessage | null; welcome: WelcomeMessage } {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bench" }),
  );
  server.step();
  const welcome = conn.sent
    .filter((raw): raw is string => typeof raw === "string")
    .map((raw) => JSON.parse(raw) as ServerMessage)
    .find((message): message is WelcomeMessage => message.type === "welcome");
  if (welcome === undefined) throw new Error("benchmark session did not receive welcome");

  // Send a move command and step so the player's transform changes; real game
  // systems may also change other replicated components, producing a delta.
  server.handleRawMessage(
    conn,
    JSON.stringify({
      type: "command",
      name: "move",
      payload: { dx: 1, dy: 0 },
      requestId: "bench-move",
    }),
  );
  server.step();

  const states = conn.sent
    .filter((raw): raw is string => typeof raw === "string")
    .map((raw) => JSON.parse(raw) as ServerMessage)
    .filter((message): message is StateMessage => message.type === "state");
  const full = states.find((state) => state.full === true);
  if (full === undefined) throw new Error("benchmark session did not receive a full state");
  const delta = states.find((state) => state.full !== true && state.tick > full.tick) ?? null;
  return { full, delta, welcome };
}

async function runScenario(
  name: string,
  game: GameDefinition,
  options: BenchOptions,
): Promise<ScenarioReport> {
  const server = new WorldServer({
    game,
    worldId: "bandwidth-bench",
    tickRate: 20,
    viewRadius: options.viewRadius,
    logger: silentLogger(),
  });
  const conn = new CaptureConnection();
  const { full, delta } = captureFrames(server, conn);
  return {
    name,
    gameId: game.id,
    worldEntities: server.world.entityCount(),
    viewRadius: Number.isFinite(options.viewRadius) ? options.viewRadius : "Infinity",
    fullState: measureState(full, options.iterations),
    deltaState: delta === null ? null : measureState(delta, options.iterations),
  };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") {
    console.log(
      [
        "Usage: tsx scripts/bandwidth-bench.ts [--game synthetic|survival|demo]",
        "  [--entities N] [--scale N] [--view-radius R|Infinity] [--iterations N] [--json]",
      ].join("\n"),
    );
    return;
  }
  const scenarios: ScenarioReport[] = [];
  if (parsed.game === "survival") {
    if (parsed.scale !== null) {
      process.env.SURVIVAL_WORLD_SCALE = String(parsed.scale);
    }
    const survival = await import("../games/survival/index.js");
    const game = survival.createSurvivalGame();
    const scaleLabel =
      parsed.scale !== null
        ? `scale${parsed.scale}`
        : `scale${process.env.SURVIVAL_WORLD_SCALE ?? "1"}`;
    scenarios.push(await runScenario(`survival-${scaleLabel}`, game, parsed));
  } else if (parsed.game === "demo") {
    const demo = await import("../games/demo/index.js");
    scenarios.push(await runScenario("demo", demo.demoGame, parsed));
  } else if (parsed.entities !== null) {
    scenarios.push(
      await runScenario(`synthetic-${parsed.entities}`, createSyntheticGame(parsed.entities), {
        ...parsed,
        iterations: parsed.iterations,
      }),
    );
  } else {
    for (const entities of [200, 2600, 10_000]) {
      scenarios.push(
        await runScenario(`synthetic-${entities}`, createSyntheticGame(entities), parsed),
      );
    }
  }
  console.log(JSON.stringify({ scenarios }, null, 2));
}

main().catch((error: unknown) => {
  console.error(`bandwidth-bench failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exitCode = 1;
});
