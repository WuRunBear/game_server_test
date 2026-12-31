/**
 * Headless island-town scenario lab for Survival.
 *
 * Enables `SURVIVAL_SCENARIO=island-town` before importing the game module,
 * creates a fresh scenario world with 300 villagers (by default), steps it for
 * the requested number of in-game days and prints town construction metrics.
 * Exit code 0 when the full building target set is completed within the run,
 * 1 when the town is still incomplete, 2 on invalid arguments.
 *
 * Usage:
 *   pnpm sim:island-town
 *   pnpm sim:island-town --days 3 --seed 12345 --npc-count 300 --map-size 128
 *   pnpm sim:island-town --json
 *   pnpm sim:island-town --days 2 --record /tmp/island-town.jsonl
 *   pnpm exec tsx scripts/island-town-sim.ts --help
 */
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SIM_DAYS = 2;
export const DEFAULT_SIM_SEED = 0x70a175;
export const DEFAULT_SIM_MAP_SIZE = 128;
export const DEFAULT_SIM_NPC_COUNT = 300;
export const MIN_SIM_MAP_SIZE = 64;
export const MAX_SIM_MAP_SIZE = 192;
export const MIN_SIM_NPC_COUNT = 2;
export const MAX_SIM_NPC_COUNT = 400;
export const DEFAULT_SIM_SAMPLE_EVERY = 120;

export interface SimOptions {
  days: number;
  seed: number;
  mapSize: number;
  npcCount: number;
  quiet: boolean;
  json: boolean;
  help: boolean;
  recordPath?: string;
  sampleEvery: number;
}

export interface IslandTownSimResult {
  gameId: string;
  worldId: string;
  seed: number;
  mapSize: number;
  npcCount: number;
  days: number;
  ticks: number;
  elapsedMs: number;
  msPerTick: number;
  completeTick: number | null;
  townComplete: boolean;
  targets: {
    campfire: number;
    shelter: number;
    storehouse: number;
    workshop: number;
    total: number;
  };
  buildings: {
    campfire: number;
    shelter: number;
    storehouse: number;
    workshop: number;
  };
  startedTotal: number;
  completedTotal: number;
  activeSites: number;
  stock: { wood: number; stone: number };
  npcs: {
    count: number;
    roles: { gatherer: number; builder: number; settler: number };
  };
  map: {
    width: number;
    height: number;
    name: string;
  };
  resources: {
    total: number;
    remaining: number;
    depleted: number;
  };
  entities: number;
  tracePath?: string;
}

function parseIntegerArg(
  name: string,
  raw: string | undefined,
  min: number,
  max: number,
): number | string {
  if (raw === undefined || raw.length === 0) return `Invalid ${name}: (missing)`;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < min || value > max) {
    return `Invalid ${name}: ${raw} (expected an integer in ${min}..${max})`;
  }
  return value;
}

function resolveIntegerEnv(
  name: string,
  envValue: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number | string {
  if (envValue === undefined || envValue.trim() === "") return defaultValue;
  const value = Number(envValue);
  if (!Number.isInteger(value) || value < min || value > max) {
    return `Invalid ${name}: ${JSON.stringify(envValue)} (expected an integer in ${min}..${max})`;
  }
  return value;
}

export function parseArgs(argv: string[]): SimOptions | string {
  let days = DEFAULT_SIM_DAYS;
  let seed: number | undefined;
  let mapSize: number | undefined;
  let npcCount: number | undefined;
  let quiet = false;
  let json = false;
  let help = false;
  let recordPath: string | undefined;
  let sampleEvery = DEFAULT_SIM_SAMPLE_EVERY;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--quiet") {
      quiet = true;
    } else if (arg === "--days") {
      const parsed = parseIntegerArg("--days", argv[++i], 1, 3650);
      if (typeof parsed === "string") return parsed;
      days = parsed;
    } else if (arg === "--seed") {
      const raw = argv[++i];
      if (raw === undefined || raw.trim() === "") return `Invalid --seed: ${raw ?? "(missing)"}`;
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 0) {
        return `Invalid --seed: ${raw} (expected a non-negative safe integer)`;
      }
      seed = value;
    } else if (arg === "--map-size") {
      const parsed = parseIntegerArg(
        "--map-size",
        argv[++i],
        MIN_SIM_MAP_SIZE,
        MAX_SIM_MAP_SIZE,
      );
      if (typeof parsed === "string") return parsed;
      mapSize = parsed;
    } else if (arg === "--npc-count") {
      const parsed = parseIntegerArg(
        "--npc-count",
        argv[++i],
        MIN_SIM_NPC_COUNT,
        MAX_SIM_NPC_COUNT,
      );
      if (typeof parsed === "string") return parsed;
      npcCount = parsed;
    } else if (arg === "--record") {
      const raw = argv[++i];
      if (raw === undefined || raw.length === 0 || raw.startsWith("--")) {
        return `Invalid --record: ${raw ?? "(missing)"}`;
      }
      recordPath = raw;
    } else if (arg === "--sample-every") {
      const parsed = parseIntegerArg("--sample-every", argv[++i], 1, 1_000_000);
      if (typeof parsed === "string") return parsed;
      sampleEvery = parsed;
    } else {
      return `Unknown argument: ${arg}`;
    }
  }

  if (help) {
    return {
      days,
      seed: seed ?? DEFAULT_SIM_SEED,
      mapSize: mapSize ?? DEFAULT_SIM_MAP_SIZE,
      npcCount: npcCount ?? DEFAULT_SIM_NPC_COUNT,
      quiet,
      json,
      help,
      ...(recordPath !== undefined ? { recordPath } : {}),
      sampleEvery,
    };
  }

  let resolvedSeed = seed;
  if (resolvedSeed === undefined) {
    const rawSeed = process.env.SURVIVAL_TOWN_SEED;
    if (rawSeed === undefined || rawSeed.trim() === "") {
      resolvedSeed = DEFAULT_SIM_SEED;
    } else {
      const value = Number(rawSeed);
      if (!Number.isSafeInteger(value) || value < 0) {
        return `Invalid SURVIVAL_TOWN_SEED: ${JSON.stringify(rawSeed)} (expected a non-negative safe integer)`;
      }
      resolvedSeed = value;
    }
  }
  let resolvedMapSize = mapSize;
  if (resolvedMapSize === undefined) {
    const parsed = resolveIntegerEnv(
      "SURVIVAL_TOWN_MAP_SIZE",
      process.env.SURVIVAL_TOWN_MAP_SIZE,
      DEFAULT_SIM_MAP_SIZE,
      MIN_SIM_MAP_SIZE,
      MAX_SIM_MAP_SIZE,
    );
    if (typeof parsed === "string") return parsed;
    resolvedMapSize = parsed;
  }
  let resolvedNpcCount = npcCount;
  if (resolvedNpcCount === undefined) {
    const parsed = resolveIntegerEnv(
      "SURVIVAL_TOWN_NPC_COUNT",
      process.env.SURVIVAL_TOWN_NPC_COUNT,
      DEFAULT_SIM_NPC_COUNT,
      MIN_SIM_NPC_COUNT,
      MAX_SIM_NPC_COUNT,
    );
    if (typeof parsed === "string") return parsed;
    resolvedNpcCount = parsed;
  }

  return {
    days,
    seed: resolvedSeed,
    mapSize: resolvedMapSize,
    npcCount: resolvedNpcCount,
    quiet,
    json,
    help,
    ...(recordPath !== undefined ? { recordPath } : {}),
    sampleEvery,
  };
}

export function usage(): string {
  return [
    "Usage: pnpm sim:island-town [options]",
    "",
    "Options:",
    "  --days <1..3650>        Simulated in-game days (default 2; 1200 ticks/day @20tps)",
    "  --seed <integer>=0      Scenario map/NPC seed (default 0x70a175)",
    "  --map-size <64..192>    Square island size (default 128)",
    "  --npc-count <2..400>    Number of villagers (default 300)",
    "  --record <path>         Write a JSONL evolution trace to path",
    "  --sample-every <n>      Trace sample cadence in ticks (default 120)",
    "  --quiet                 Only print the final summary",
    "  --json                  Print the final metrics as JSON only",
    "  --help                  Show this help",
    "",
    "Environment (read before the game module is imported):",
    "  SURVIVAL_TOWN_SEED / SURVIVAL_TOWN_MAP_SIZE / SURVIVAL_TOWN_NPC_COUNT",
    "  are used as defaults when the matching CLI flag is omitted.",
    "",
    "Exit codes: 0 town completed, 1 town incomplete, 2 invalid arguments.",
  ].join("\n");
}

/** Run the scenario simulation. Call this only from a fresh process (sets env). */
export async function runIslandTownSim(options: SimOptions): Promise<IslandTownSimResult> {
  process.env.SURVIVAL_SCENARIO = "island-town";
  process.env.SURVIVAL_TOWN_SEED = String(options.seed);
  process.env.SURVIVAL_TOWN_MAP_SIZE = String(options.mapSize);
  process.env.SURVIVAL_TOWN_NPC_COUNT = String(options.npcCount);

  const S = await import("../games/survival/index.js");
  const { WorldServer } = await import("../src/server/world-server.js");
  const { silentLogger } = await import("../src/core/logger.js");

  const worldId = "island-town-sim";
  const server = new WorldServer({
    game: S.survivalGame,
    worldId,
    tickRate: 20,
    viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0];
  const targets = S.computeIslandTownTargets(options.npcCount);

  let recorder: InstanceType<typeof S.LiveTraceRecorder> | undefined;
  let traceFailure: string | undefined;
  if (options.recordPath !== undefined) {
    recorder = new S.LiveTraceRecorder({
      path: options.recordPath,
      worldId,
      gameId: S.survivalGame.id,
      tickRate: 20,
      sampleEveryTicks: options.sampleEvery,
      days: options.days,
      players: 0,
      onError: (context, error) => {
        if (traceFailure === undefined) {
          traceFailure = `${context}: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
    });
    if (!recorder.start(world) || recorder.hasFailed) {
      throw new Error(
        `Failed to start trace recording at ${options.recordPath}: ${traceFailure ?? "unknown error"}`,
      );
    }
  }

  const totalTicks = options.days * S.DAY_LENGTH_TICKS;
  let completeTick: number | null = null;
  const started = performance.now();
  for (let tick = 0; tick < totalTicks; tick += 1) {
    server.step();
    recorder?.afterStep(world);
    if (completeTick === null && worldEid !== undefined) {
      const settlement = world.getComponent(worldEid, S.Settlement);
      if (
        settlement !== undefined &&
        settlement.buildings.campfire >= targets.campfire &&
        settlement.buildings.shelter >= targets.shelter &&
        settlement.buildings.storehouse >= targets.storehouse &&
        settlement.buildings.workshop >= targets.workshop
      ) {
        completeTick = tick + 1;
      }
    }
  }
  const elapsedMs = performance.now() - started;
  if (recorder !== undefined) {
    const finished = recorder.finish(world);
    if (!finished || recorder.hasFailed) {
      throw new Error(
        `Failed to finish trace recording at ${options.recordPath}: ${traceFailure ?? "unknown error"}`,
      );
    }
  }

  const stats = S.getIslandTownStats(world);
  let remaining = 0;
  let depleted = 0;
  let resourceTotal = 0;
  for (const eid of world.query(S.ResourceNode)) {
    const node = world.getComponent(eid, S.ResourceNode);
    if (!node) continue;
    resourceTotal += 1;
    remaining += Math.max(0, node.remaining);
    if (node.remaining <= 0) depleted += 1;
  }

  return {
    gameId: S.survivalGame.id,
    worldId,
    seed: S.ISLAND_TOWN_CONFIG.seed,
    mapSize: S.ISLAND_TOWN_CONFIG.mapSize,
    npcCount: S.ISLAND_TOWN_CONFIG.npcCount,
    days: options.days,
    ticks: totalTicks,
    elapsedMs: Math.round(elapsedMs * 1000) / 1000,
    msPerTick: totalTicks > 0 ? Math.round((elapsedMs / totalTicks) * 1000) / 1000 : 0,
    completeTick,
    townComplete: stats.townComplete,
    targets: {
      campfire: stats.targets.campfire,
      shelter: stats.targets.shelter,
      storehouse: stats.targets.storehouse,
      workshop: stats.targets.workshop,
      total: stats.targets.total,
    },
    buildings: { ...stats.buildings },
    startedTotal: stats.startedTotal,
    completedTotal: stats.completedTotal,
    activeSites: stats.activeSites,
    stock: { ...stats.stock },
    npcs: { count: stats.npcCount, roles: { ...stats.roles } },
    map: { width: S.MAP_WIDTH, height: S.MAP_HEIGHT, name: S.SPACE_NAMES.default ?? "default" },
    resources: { total: resourceTotal, remaining, depleted },
    entities: world.entityCount(),
    ...(options.recordPath !== undefined ? { tracePath: options.recordPath } : {}),
  };
}

function printSummary(result: IslandTownSimResult, quiet: boolean): void {
  if (quiet) return;
  console.log(
    `seed=${result.seed} map=${result.mapSize}x${result.mapSize} (${result.map.name}) npc=${result.npcs.count}` +
      ` roles=${result.npcs.roles.gatherer}/${result.npcs.roles.builder}/${result.npcs.roles.settler}` +
      ` days=${result.days} ticks=${result.ticks} ms/tick=${result.msPerTick}`,
  );
  console.log(
    `townComplete=${result.townComplete} completeTick=${result.completeTick ?? "-"}` +
      ` buildings=${JSON.stringify(result.buildings)} targets=${JSON.stringify(result.targets)}`,
  );
  console.log(
    `started=${result.startedTotal} completed=${result.completedTotal} activeSites=${result.activeSites}` +
      ` stock=${JSON.stringify(result.stock)} resourcesRemaining=${result.resources.remaining}` +
      ` depleted=${result.resources.depleted}`,
  );
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(parsed);
    console.error(usage());
    process.exit(2);
  }
  if (parsed.help) {
    console.log(usage());
    return;
  }
  try {
    const result = await runIslandTownSim(parsed);
    if (parsed.json) {
      console.log(JSON.stringify(result));
    } else {
      printSummary(result, parsed.quiet);
      console.log("--- summary ---");
      console.log(JSON.stringify(result, null, 2));
    }
    if (!result.townComplete) {
      console.error(
        `Town incomplete after ${result.days} day(s): ${JSON.stringify(result.buildings)} vs targets ${JSON.stringify(result.targets)}`,
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && resolve(entryPath) === fileURLToPath(import.meta.url)) {
  void main();
}
