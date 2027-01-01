/**
 * Headless island-life scenario lab for Survival.
 *
 * Enables `SURVIVAL_SCENARIO=island-life` before importing the game module,
 * creates a fresh living-island world (default 50 islanders on the 128x128
 * 希望岛), steps it for the requested in-game days and prints ecology, animal,
 * NPC action, structure and social metrics.
 *
 * Exit code 0 when the run completes with at least one surviving islander,
 * 1 when no islander survives or recording/run fails, 2 on invalid arguments.
 *
 * Usage:
 *   pnpm sim:island-life
 *   pnpm sim:island-life --days 2 --seed 127486 --npc-count 50 --map-size 128
 *   pnpm sim:island-life --json
 *   pnpm sim:island-life --days 2 --record /tmp/island-life.jsonl
 *   pnpm exec tsx scripts/island-life-sim.ts --help
 */
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SIM_DAYS = 2;
export const DEFAULT_SIM_SEED = 0x1f1fe;
export const DEFAULT_SIM_MAP_SIZE = 128;
export const DEFAULT_SIM_NPC_COUNT = 50;
export const MIN_SIM_MAP_SIZE = 64;
export const MAX_SIM_MAP_SIZE = 192;
export const MIN_SIM_NPC_COUNT = 2;
export const MAX_SIM_NPC_COUNT = 200;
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

export interface IslandLifeSimResult {
  scenario: "island-life";
  gameId: string;
  worldId: string;
  seed: number;
  mapSize: number;
  npcCount: number;
  days: number;
  ticks: number;
  elapsedMs: number;
  msPerTick: number;
  survivors: number;
  deaths: number;
  deathsByCause: Record<string, number>;
  avgNeeds: {
    hunger: number;
    thirst: number;
    energy: number;
    warmth: number;
    social: number;
    health: number;
  };
  minNeeds: {
    hunger: number;
    thirst: number;
    energy: number;
    warmth: number;
    social: number;
    health: number;
  };
  goals: Record<string, number>;
  actions: Record<string, number>;
  actionTotals: {
    eats: number;
    drinks: number;
    cooks: number;
    fish: number;
    hunts: number;
    crafts: number;
    builds: number;
    shelters: number;
    gathers: number;
    warms: number;
    rests: number;
    heals: number;
    refuels: number;
    leisure: number;
    deposit: number;
    withdraw: number;
    eat_from_storage: number;
    plant: number;
    harvest: number;
    build_storehouse: number;
    build_workshop: number;
  };
  actionFailures: Record<string, number>;
  storage: {
    storehouses: number;
    capacity: number;
    total: number;
    food: number;
    wood: number;
    stone: number;
    deposits: number;
    withdrawals: number;
    depositedUnits: number;
    withdrawnUnits: number;
  };
  cropPlanted: number;
  cropHarvested: number;
  cropsPlanted: number;
  cropsReady: number;
  leisures: number;
  tasks: {
    active: number;
    created: number;
    completed: number;
    expired: number;
    completedByKind: Record<string, number>;
    goals: Array<{
      settlementId: string;
      stage: string;
      targetStage: string;
      maintain: boolean;
      requirements: Array<{
        key: string;
        current: number;
        target: number;
        met: boolean;
      }>;
      metCount: number;
      totalCount: number;
      updatedTick: number;
    }>;
    list: Array<{
      id: string;
      settlementId: string;
      kind: string;
      progress: number;
      target: number;
      assigneeId: string | null;
      createdTick: number;
      updatedTick: number;
      expiresTick: number;
    }>;
  };
  settlements: {
    count: number;
    totalMembers: number;
    unaffiliated: number;
    byStage: Record<string, number>;
    transitions: {
      founded: number;
      merged: number;
      advanced: number;
      regressed: number;
      dissolved: number;
    };
    list: Array<{
      id: string;
      x: number;
      y: number;
      stage: string;
      members: number;
      campfires: number;
      litCampfires: number;
      shelters: number;
      shelterCapacity: number;
      storehouses: number;
      storageCapacity: number;
      storageFood: number;
      storageWood: number;
      storageStone: number;
      workshops: number;
      crops: number;
      tools: number;
      foodUnits: number;
      stableTicks: number;
      foundedTick: number;
      stageSinceTick: number;
    }>;
  };
  population: {
    initial: number;
    survivors: number;
    deaths: number;
    deathsByCause: Record<string, number>;
  };
  animals: {
    counts: { rabbit: number; boar: number; wolf: number };
    herds: {
      count: number;
      bySpecies: { rabbit: number; boar: number; wolf: number };
      list: Array<{ id: string; species: string; members: number; x: number; y: number }>;
    };
    births: { rabbit: number; boar: number; wolf: number };
    deaths: { rabbit: number; boar: number; wolf: number };
    predation: number;
    hunts: number;
    grazes: number;
    animalDrinks: number;
    animalHunts: number;
  };
  ecology: {
    cells: number;
    grassTotal: number;
    grassAvg: number;
    moistureAvg: number;
    fishTotal: number;
    grassCells: number;
    waterCells: number;
  };
  resources: {
    total: number;
    remaining: number;
    depleted: number;
    byKind: Record<string, { total: number; remaining: number; depleted: number }>;
    recovered: Record<string, number>;
  };
  structures: {
    campfires: number;
    litCampfires: number;
    shelters: number;
    storehouses: number;
    workshops: number;
  };
  social: {
    talks: number;
    speeches: number;
    shares: number;
    bondEntries: number;
    bondedPairs: number;
  };
  events: {
    speech: number;
    lifeEvents: number;
    lifeEventKinds: Record<string, number>;
  };
  map: { width: number; height: number; name: string };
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
    const rawSeed = process.env.SURVIVAL_LIFE_SEED;
    if (rawSeed === undefined || rawSeed.trim() === "") {
      resolvedSeed = DEFAULT_SIM_SEED;
    } else {
      const value = Number(rawSeed);
      if (!Number.isSafeInteger(value) || value < 0) {
        return `Invalid SURVIVAL_LIFE_SEED: ${JSON.stringify(rawSeed)} (expected a non-negative safe integer)`;
      }
      resolvedSeed = value;
    }
  }
  let resolvedMapSize = mapSize;
  if (resolvedMapSize === undefined) {
    const parsed = resolveIntegerEnv(
      "SURVIVAL_LIFE_MAP_SIZE",
      process.env.SURVIVAL_LIFE_MAP_SIZE,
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
      "SURVIVAL_LIFE_NPC_COUNT",
      process.env.SURVIVAL_LIFE_NPC_COUNT,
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
    "Usage: pnpm sim:island-life [options]",
    "",
    "Options:",
    "  --days <1..3650>        Simulated in-game days (default 2; 1200 ticks/day @20tps)",
    "  --seed <integer>=0      Scenario map/NPC seed (default 0x1f1fe)",
    "  --map-size <64..192>    Square island size (default 128)",
    "  --npc-count <2..200>    Number of islanders (default 50)",
    "  --record <path>         Write a JSONL evolution trace to path",
    "  --sample-every <n>      Trace sample cadence in ticks (default 120)",
    "  --quiet                 Suppress the readable summary (still prints JSON)",
    "  --json                  Print the final metrics as plain JSON only",
    "  --help                  Show this help",
    "",
    "Environment (read before the game module is imported):",
    "  SURVIVAL_LIFE_SEED / SURVIVAL_LIFE_MAP_SIZE / SURVIVAL_LIFE_NPC_COUNT",
    "  are used as defaults when the matching CLI flag is omitted.",
    "",
    "Exit codes: 0 run completed with survivors, 1 no survivors/run error, 2 invalid arguments.",
  ].join("\n");
}

/** Run the scenario simulation. Call this only from a fresh process (sets env). */
export async function runIslandLifeSim(options: SimOptions): Promise<IslandLifeSimResult> {
  process.env.SURVIVAL_SCENARIO = "island-life";
  process.env.SURVIVAL_LIFE_SEED = String(options.seed);
  process.env.SURVIVAL_LIFE_MAP_SIZE = String(options.mapSize);
  process.env.SURVIVAL_LIFE_NPC_COUNT = String(options.npcCount);

  const S = await import("../games/survival/index.js");
  const { WorldServer } = await import("../src/server/world-server.js");
  const { silentLogger } = await import("../src/core/logger.js");

  const worldId = "island-life-sim";
  const events = {
    speech: 0,
    lifeEvents: 0,
    lifeEventKinds: {} as Record<string, number>,
  };
  const server = new WorldServer({
    game: S.survivalGame,
    worldId,
    tickRate: 20,
    viewRadius: S.SURVIVAL_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
    onGameEvent: (event) => {
      if (event.name === "speech") events.speech += 1;
      if (event.name === "life-event") {
        events.lifeEvents += 1;
        const kind = (event.payload as { kind?: unknown } | undefined)?.kind;
        if (typeof kind === "string") {
          events.lifeEventKinds[kind] = (events.lifeEventKinds[kind] ?? 0) + 1;
        }
      }
    },
  });
  const world = server.world;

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
  const started = performance.now();
  for (let tick = 0; tick < totalTicks; tick += 1) {
    server.step();
    recorder?.afterStep(world);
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

  const stats = S.getIslandLifeStats(world);
  return {
    scenario: "island-life",
    gameId: S.survivalGame.id,
    worldId,
    seed: S.ISLAND_LIFE_CONFIG.seed,
    mapSize: S.ISLAND_LIFE_CONFIG.mapSize,
    npcCount: S.ISLAND_LIFE_CONFIG.npcCount,
    days: options.days,
    ticks: totalTicks,
    elapsedMs: Math.round(elapsedMs * 1000) / 1000,
    msPerTick: totalTicks > 0 ? Math.round((elapsedMs / totalTicks) * 1000) / 1000 : 0,
    survivors: stats.survivors,
    deaths: stats.deaths,
    deathsByCause: { ...stats.deathsByCause },
    avgNeeds: { ...stats.avgNeeds },
    minNeeds: { ...stats.minNeeds },
    goals: { ...stats.goals },
    actions: { ...stats.actions },
    actionTotals: { ...stats.actionTotals },
    actionFailures: { ...stats.actionFailures },
    storage: { ...stats.storage },
    cropPlanted: stats.cropPlanted,
    cropHarvested: stats.cropHarvested,
    cropsPlanted: stats.cropsPlanted,
    cropsReady: stats.cropsReady,
    leisures: stats.actionTotals.leisure,
    tasks: {
      active: stats.tasks.active,
      created: stats.tasks.created,
      completed: stats.tasks.completed,
      expired: stats.tasks.expired,
      completedByKind: { ...stats.tasks.completedByKind },
      goals: stats.tasks.goals.map((goal) => ({
        ...goal,
        requirements: goal.requirements.map((requirement) => ({ ...requirement })),
      })),
      list: stats.tasks.list.map((task) => ({ ...task })),
    },
    settlements: {
      count: stats.settlements.count,
      totalMembers: stats.settlements.totalMembers,
      unaffiliated: stats.settlements.unaffiliated,
      byStage: { ...stats.settlements.byStage },
      transitions: { ...stats.settlements.transitions },
      list: stats.settlements.list.map((settlement) => ({ ...settlement })),
    },
    population: {
      initial: stats.npcCount,
      survivors: stats.survivors,
      deaths: stats.deaths,
      deathsByCause: { ...stats.deathsByCause },
    },
    animals: {
      counts: { ...stats.animals.counts },
      herds: {
        count: stats.animals.herds.count,
        bySpecies: { ...stats.animals.herds.bySpecies },
        list: stats.animals.herds.list.map((entry) => ({ ...entry })),
      },
      births: { ...stats.animals.births },
      deaths: { ...stats.animals.deaths },
      predation: stats.animals.predation,
      hunts: stats.animals.hunts,
      grazes: stats.animals.grazes,
      animalDrinks: stats.animals.animalDrinks,
      animalHunts: stats.animals.animalHunts,
    },
    ecology: { ...stats.ecology },
    resources: {
      total: stats.resources.total,
      remaining: stats.resources.remaining,
      depleted: stats.resources.depleted,
      byKind: Object.fromEntries(
        Object.entries(stats.resources.byKind).map(([kind, value]) => [kind, { ...value }]),
      ),
      recovered: { ...stats.resources.recovered },
    },
    structures: { ...stats.structures },
    social: { ...stats.social },
    events,
    map: { width: S.MAP_WIDTH, height: S.MAP_HEIGHT, name: S.SPACE_NAMES.default ?? "default" },
    entities: world.entityCount(),
    ...(options.recordPath !== undefined ? { tracePath: options.recordPath } : {}),
  };
}

function printSummary(result: IslandLifeSimResult, quiet: boolean): void {
  if (quiet) return;
  console.log(
    `scenario=${result.scenario} game=${result.gameId} seed=${result.seed}` +
      ` map=${result.mapSize}x${result.mapSize} (${result.map.name}) npc=${result.npcCount}` +
      ` days=${result.days} ticks=${result.ticks} ms/tick=${result.msPerTick}`,
  );
  console.log(
    `survivors=${result.survivors}/${result.population.initial} deaths=${result.deaths}` +
      ` causes=${JSON.stringify(result.deathsByCause)}` +
      ` avgNeeds=${JSON.stringify(result.avgNeeds)} minNeeds=${JSON.stringify(result.minNeeds)}`,
  );
  console.log(
    `goals=${JSON.stringify(result.goals)} actions=${JSON.stringify(result.actions)}`,
  );
  console.log(
    `actionTotals=${JSON.stringify(result.actionTotals)} leisures=${result.leisures}`,
  );
  console.log(
    `storage=${JSON.stringify(result.storage)} crops planted=${result.cropsPlanted}` +
      ` ready=${result.cropsReady} totalPlanted=${result.cropPlanted}` +
      ` totalHarvested=${result.cropHarvested}`,
  );
  console.log(
    `tasks active=${result.tasks.active} created=${result.tasks.created}` +
      ` completed=${result.tasks.completed} expired=${result.tasks.expired}` +
      ` byKind=${JSON.stringify(result.tasks.completedByKind)}` +
      ` goals=${JSON.stringify(result.tasks.goals.map((goal) => ({
        settlementId: goal.settlementId,
        stage: goal.stage,
        targetStage: goal.targetStage,
        met: goal.metCount + "/" + goal.totalCount,
        maintain: goal.maintain,
      })))}`,
  );
  console.log(
    `animals=${JSON.stringify(result.animals.counts)} births=${JSON.stringify(result.animals.births)}` +
      ` deaths=${JSON.stringify(result.animals.deaths)} predation=${result.animals.predation}` +
      ` hunts=${result.animals.hunts} animalHunts=${result.animals.animalHunts}` +
      ` grazes=${result.animals.grazes} animalDrinks=${result.animals.animalDrinks}`,
  );
  console.log(
    `ecology=${JSON.stringify(result.ecology)} structures=${JSON.stringify(result.structures)}`,
  );
  console.log(
    `resources total=${result.resources.total} remaining=${result.resources.remaining}` +
      ` depleted=${result.resources.depleted} recovered=${JSON.stringify(result.resources.recovered)}`,
  );
  console.log(
    `social=${JSON.stringify(result.social)} events=${JSON.stringify(result.events)}`,
  );
  console.log(
    `settlements=${JSON.stringify({
      count: result.settlements.count,
      totalMembers: result.settlements.totalMembers,
      unaffiliated: result.settlements.unaffiliated,
      byStage: result.settlements.byStage,
      transitions: result.settlements.transitions,
      list: result.settlements.list,
    })}`,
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
    const result = await runIslandLifeSim(parsed);
    if (parsed.json) {
      console.log(JSON.stringify(result));
    } else {
      printSummary(result, parsed.quiet);
      console.log("--- summary ---");
      console.log(JSON.stringify(result, null, 2));
    }
    if (result.survivors <= 0) {
      console.error(`No islanders survived after ${result.days} day(s)`);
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
