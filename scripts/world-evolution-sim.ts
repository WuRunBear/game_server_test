/**
 * Headless world-evolution lab for the Survival Island game.
 *
 * Runs the real game definition + WorldServer with N simulated days, optional
 * silent participants (bots) and prints ecology/weather/resource metrics so
 * long-run world evolution and scaling can be evaluated without a client.
 *
 * With --record <path> it also streams a JSONL evolution trace: a meta line
 * containing the map payloads for every space, followed by periodic spatial
 * entity samples (see docs/evolution-trace.md).
 *
 * World scale and map seeds are configured through environment variables read
 * at module load:
 *   SURVIVAL_WORLD_SCALE  uniform linear scale 0.5..4 (default 1)
 *   SURVIVAL_MAP_SEED     default-island seed (default 0x15a1d0)
 *   SURVIVAL_ISLET_SEED   islet seed (default 0x15a1e7)
 *   SURVIVAL_ACTIVE_RADIUS  wildlife active-AI radius > 0 (default disabled)
 *
 * Usage:
 *   pnpm tsx scripts/world-evolution-sim.ts --days 30 --players 4
 *   pnpm tsx scripts/world-evolution-sim.ts --days 10 --players 16 --json
 *   pnpm tsx scripts/world-evolution-sim.ts --days 8 --players 4 \
 *     --record examples/traces/evolution-demo.jsonl --sample-every 120
 *   SURVIVAL_WORLD_SCALE=2 pnpm sim:world --days 30 --players 8 --record large.jsonl
 *   pnpm exec tsx scripts/world-evolution-sim.ts --help
 *
 * Exit code 0 on success, 2 on invalid arguments.
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  Campfire,
  Crop,
  Dead,
  Ecology,
  Health,
  HuntCycle,
  ResourceNode,
  Season,
  SPACE_IDS,
  Tide,
  Weather,
  WorldClock,
  ISLET_SPACE,
  DEFAULT_SPACE,
  buildMapPayload,
  ecologyCapacity,
  findIsletSpawnPoint,
  normalizeEcology,
  survivalGame,
  type MapPayload,
  type SeasonName,
} from "../games/survival/index.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import { silentLogger } from "../src/core/logger.js";
import { WorldServer } from "../src/server/world-server.js";
import type { ClientConnection } from "../src/server/connection.js";

export interface Options {
  days: number;
  players: number;
  quiet: boolean;
  json: boolean;
  help: boolean;
  /** Write a JSONL evolution trace to this path when set. */
  recordPath?: string;
  /** Record a trace sample every N ticks (positive integer). */
  sampleEvery: number;
}

export const TICKS_PER_DAY = 1200;
export const TRACE_VERSION = 1;
export const DEFAULT_SAMPLE_EVERY_TICKS = 120;
const NIGHT_START = Math.floor(TICKS_PER_DAY * 0.7);
const TRACE_TICK_RATE = 20;
const TRACE_WORLD_ID = "sim";

const RESOURCE_KINDS = [
  "tree",
  "stone",
  "driftwood",
  "berry_bush",
  "iron_rock",
  "herb",
] as const;
type ResourceKindName = (typeof RESOURCE_KINDS)[number];

export function parseArgs(argv: string[]): Options | string {
  const opts: Options = {
    days: 10,
    players: 2,
    quiet: false,
    json: false,
    help: false,
    sampleEvery: DEFAULT_SAMPLE_EVERY_TICKS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "--days" || arg === "--players") {
      const raw = argv[++i];
      const value = Number(raw);
      const min = arg === "--days" ? 1 : 0;
      if (raw === undefined || raw.length === 0 || !Number.isInteger(value) || value < min) {
        return `Invalid ${arg}: ${raw ?? "(missing)"}`;
      }
      if (arg === "--days") opts.days = Math.min(value, 3650);
      else opts.players = Math.min(value, 200);
    } else if (arg === "--record") {
      const raw = argv[++i];
      if (raw === undefined || raw.length === 0 || raw.startsWith("--")) {
        return `Invalid --record: ${raw ?? "(missing)"}`;
      }
      opts.recordPath = raw;
    } else if (arg === "--sample-every") {
      const raw = argv[++i];
      const value = Number(raw);
      if (
        raw === undefined ||
        raw.length === 0 ||
        !Number.isInteger(value) ||
        value < 1
      ) {
        return `Invalid --sample-every: ${raw ?? "(missing)"}`;
      }
      opts.sampleEvery = value;
    } else {
      return `Unknown argument: ${arg}`;
    }
  }
  return opts;
}

export function usage(): string {
  return [
    "Usage: pnpm tsx scripts/world-evolution-sim.ts [options]",
    "",
    "Options:",
    "  --days <1..3650>     Simulated in-game days (default 10; 1200 ticks/day @20tps)",
    "  --players <0..200>   Silent bots joined (half on main island, half on islet when >=2; default 2)",
    "  --record <path>      Write a JSONL evolution trace (map meta + entity samples) to path",
    "  --sample-every <n>   Record a trace sample every n ticks (positive integer; default 120)",
    "  --quiet              Only print final summary (no per-day lines)",
    "  --json               Print final metrics as JSON (suppresses per-day text)",
    "  --help               Show this help",
    "",
    "Environment (read once at module load):",
    "  SURVIVAL_WORLD_SCALE  Uniform linear world scale in 0.5..4 (default 1)",
    "  SURVIVAL_MAP_SEED     Non-negative integer seed for the default island (default 0x15a1d0)",
    "  SURVIVAL_ISLET_SEED   Non-negative integer seed for the islet (default 0x15a1e7)",
    "  SURVIVAL_ACTIVE_RADIUS  Wildlife active-AI radius > 0 (default disabled/Infinity)",
    "",
    "Examples:",
    "  pnpm tsx scripts/world-evolution-sim.ts --days 30 --players 4",
    "  SURVIVAL_WORLD_SCALE=2 SURVIVAL_MAP_SEED=12345 pnpm sim:world --days 30 --players 8 --record large.jsonl",
  ].join("\n");
}

class SilentConnection implements ClientConnection {
  readonly id: string;
  closed = false;
  constructor(id: string) {
    this.id = id;
  }
  send(_raw: string): void {}
  close(): void {
    this.closed = true;
  }
}

export interface DayMetrics {
  day: number;
  season: SeasonName | "unknown";
  weather: string;
  tide: string;
  playersAlive: number;
  deaths: number;
  rabbits: number;
  boars: number;
  maxWolves: number;
  depletedResources: number;
}

export interface TraceResourceSummary {
  total: number;
  remaining: number;
  depleted: number;
}

/** Vegetation pool, area-scaled capacity and cumulative ecology counters for one space. */
export interface TraceSpaceEcology {
  vegetation: number;
  capacity: number;
  starvationDeaths: number;
  birthsSuppressed: number;
}

/** Per-space ecology state keyed by space id (`default`, `islet`). */
export type TraceEcology = Record<string, TraceSpaceEcology>;

export interface TraceEntity {
  id: number;
  kind: string;
  space: string;
  x: number;
  y: number;
  hp?: number;
  remaining?: number;
  lit?: boolean;
  ready?: boolean;
}

export interface TraceSample {
  type: "sample";
  sampleIndex: number;
  tick: number;
  day: number;
  timeOfDay: number;
  season: string;
  weather: string;
  tide: string;
  playersAlive: number;
  deaths: number;
  counts: Record<string, number>;
  countsBySpace: Record<string, Record<string, number>>;
  resources: Record<ResourceKindName, TraceResourceSummary>;
  /** Optional additive field (schema v1); older traces may omit it. */
  ecology?: TraceEcology;
  entityTotal: number;
  msPerTick: number;
  entities: TraceEntity[];
}

export interface TraceMeta {
  type: "meta";
  version: number;
  gameId: string;
  worldId: string;
  tickRate: number;
  ticksPerDay: number;
  sampleEveryTicks: number;
  recordedAt: number;
  days: number;
  players: number;
  spaces: Record<string, MapPayload>;
}

export interface EvolutionSummary {
  days: number;
  players: number;
  ticks: number;
  elapsedMs: number;
  msPerTick: number;
  snapshotMs: number;
  snapshotBytes: number;
  totalEntities: number;
  final: DayMetrics | null;
  maxRabbits: number;
  maxBoars: number;
  maxWolves: number;
  seasonSequence: string[];
  weatherKinds: string[];
  tideKinds: string[];
  mapBytes: {
    default: number;
    islet: number;
  };
  world: {
    default: { width: number; height: number };
    islet: { width: number; height: number };
  };
  healthSample: Array<number | null>;
  daysMetrics: DayMetrics[];
  tracePath?: string;
  samples?: number;
}

export interface EvolutionSimOptions {
  days?: number;
  players?: number;
  recordPath?: string;
  sampleEvery?: number;
  /** Called after each simulated day completes (used by the CLI for progress lines). */
  onDay?: (
    metrics: DayMetrics,
    hunt?: { lastDay: number; lastNightDay: number },
  ) => void;
}

export interface EvolutionRunResult {
  summary: EvolutionSummary;
  dayMetrics: DayMetrics[];
  samples: number;
  tracePath?: string;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isResourceKindName(kind: string): kind is ResourceKindName {
  return (RESOURCE_KINDS as readonly string[]).includes(kind);
}

/**
 * Normalize raw `Ecology` component data into a trace ecology snapshot for
 * every known space. Malformed/missing input yields deterministic normalized
 * defaults via `normalizeEcology` (fresh initial vegetation, zero counters).
 */
export function traceEcologyFromRaw(raw: unknown): TraceEcology {
  const normalized = normalizeEcology(raw);
  const out: TraceEcology = {};
  for (const space of SPACE_IDS) {
    const capacity = ecologyCapacity(space);
    const state = normalized.spaces[space];
    const vegetation =
      state !== undefined && Number.isFinite(state.vegetation) ? state.vegetation : 0;
    out[space] = {
      vegetation: roundTo(Math.min(capacity, Math.max(0, vegetation)), 3),
      capacity: roundTo(capacity, 3),
      starvationDeaths: Math.max(0, Math.floor(state?.starvationDeaths ?? 0)),
      birthsSuppressed: Math.max(0, Math.floor(state?.birthsSuppressed ?? 0)),
    };
  }
  return out;
}

function emptyResources(): Record<ResourceKindName, TraceResourceSummary> {
  return {
    tree: { total: 0, remaining: 0, depleted: 0 },
    stone: { total: 0, remaining: 0, depleted: 0 },
    driftwood: { total: 0, remaining: 0, depleted: 0 },
    berry_bush: { total: 0, remaining: 0, depleted: 0 },
    iron_rock: { total: 0, remaining: 0, depleted: 0 },
    herb: { total: 0, remaining: 0, depleted: 0 },
  };
}

function writeAll(fd: number, text: string): void {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error("Failed to write evolution trace");
    offset += written;
  }
}

export function runEvolutionSim(options: EvolutionSimOptions = {}): EvolutionRunResult {
  const days = options.days ?? 10;
  const players = options.players ?? 2;
  const sampleEvery = options.sampleEvery ?? DEFAULT_SAMPLE_EVERY_TICKS;
  const recordPath = options.recordPath;
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`runEvolutionSim: days must be a positive integer, got ${String(days)}`);
  }
  if (!Number.isInteger(players) || players < 0) {
    throw new Error(`runEvolutionSim: players must be a non-negative integer, got ${String(players)}`);
  }
  if (!Number.isInteger(sampleEvery) || sampleEvery < 1) {
    throw new Error(
      `runEvolutionSim: sampleEvery must be a positive integer, got ${String(sampleEvery)}`,
    );
  }

  const server = new WorldServer({
    game: survivalGame,
    worldId: TRACE_WORLD_ID,
    tickRate: TRACE_TICK_RATE,
    viewRadius: 24,
    logger: silentLogger(),
  });
  const world = server.world;
  const connections: SilentConnection[] = [];
  const playerIds: number[] = [];
  let traceFd: number | undefined;

  try {
    for (let i = 0; i < players; i += 1) {
      const conn = new SilentConnection(`sim-${i}`);
      connections.push(conn);
      server.attachConnection(conn);
      server.handleRawMessage(
        conn,
        JSON.stringify({ type: "hello", protocol: 2, participantKey: `sim-bot-${i}` }),
      );
      const eid = world.findByOwnerKey(`sim-bot-${i}`);
      if (eid !== undefined) playerIds.push(eid);
    }
    // If there are at least two bots, move half of them to the islet so both
    // regions carry participants (and therefore nightly wolves).
    if (players >= 2) {
      const isletPos = findIsletSpawnPoint();
      for (let i = 0; i < playerIds.length; i += 1) {
        if (i % 2 === 1) {
          world.updateTransform(playerIds[i]!, { x: isletPos.x, y: isletPos.y, space: ISLET_SPACE });
        }
      }
    }

    const countKind = (kind: string, space: string): number =>
      world.findByKind(kind).filter((eid) => world.getTransform(eid)?.space === space).length;
    const countAll = (kind: string): number =>
      world.findByKind(kind).filter((eid) => {
        const t = world.getTransform(eid);
        return t?.space === DEFAULT_SPACE || t?.space === ISLET_SPACE;
      }).length;
    const isDead = (eid: number): boolean => world.hasComponent(eid, Dead);
    const countLivingPlayers = (): number =>
      world.findByKind("player").filter((eid) => !isDead(eid)).length;

    let deaths = 0;
    const wasDead = new Set<number>();
    const tidesSeen = new Set<string>();
    const dayMetrics: DayMetrics[] = [];

    let sampleIndex = 0;
    let recordedSamples = 0;
    let lastRecordedTick = -1;

    const buildSample = (tick: number): TraceSample => {
      const worldEid = world.findByKind("world")[0];
      const clock = worldEid !== undefined ? world.getComponent(worldEid, WorldClock) : undefined;
      const season = worldEid !== undefined ? world.getComponent(worldEid, Season) : undefined;
      const weather = worldEid !== undefined ? world.getComponent(worldEid, Weather) : undefined;
      const tide = worldEid !== undefined ? world.getComponent(worldEid, Tide) : undefined;
      const ecology =
        worldEid !== undefined
          ? traceEcologyFromRaw(world.getComponent(worldEid, Ecology))
          : undefined;

      const counts: Record<string, number> = {};
      const countsBySpace: Record<string, Record<string, number>> = {};
      for (const space of SPACE_IDS) countsBySpace[space] = {};
      const resources = emptyResources();
      const entities: TraceEntity[] = [];

      for (const eid of world.entityIds()) {
        const transform = world.getTransform(eid);
        if (!transform) continue;
        const kind = world.getKind(eid);
        if (kind === undefined) continue;
        const space = transform.space || DEFAULT_SPACE;
        const entry: TraceEntity = {
          id: eid,
          kind,
          space,
          x: roundTo(transform.x, 2),
          y: roundTo(transform.y, 2),
        };
        const health = world.getComponent(eid, Health);
        if (health !== undefined) entry.hp = roundTo(health.current, 1);
        const node = world.getComponent(eid, ResourceNode);
        if (node !== undefined) entry.remaining = node.remaining;
        const campfire = world.getComponent(eid, Campfire);
        if (campfire !== undefined) entry.lit = campfire.lit;
        const crop = world.getComponent(eid, Crop);
        if (crop !== undefined) entry.ready = crop.ready;
        entities.push(entry);

        counts[kind] = (counts[kind] ?? 0) + 1;
        const spaceCounts = countsBySpace[space] ?? (countsBySpace[space] = {});
        spaceCounts[kind] = (spaceCounts[kind] ?? 0) + 1;

        if (isResourceKindName(kind)) {
          const resource = resources[kind];
          resource.total += 1;
          const remaining = node?.remaining ?? 0;
          resource.remaining += remaining;
          if (remaining <= 0) resource.depleted += 1;
        }
      }

      const elapsedNow = performance.now() - started;
      const msPerTick = ticks === 0 ? 0 : roundTo(elapsedNow / ticks, 3);
      return {
        type: "sample",
        sampleIndex,
        tick,
        day: clock?.day ?? Math.floor(tick / TICKS_PER_DAY) + 1,
        timeOfDay: clock?.timeOfDay ?? (tick % TICKS_PER_DAY) / TICKS_PER_DAY,
        season: season?.name ?? "unknown",
        weather: weather?.kind ?? "unknown",
        tide: tide?.level ?? "unknown",
        playersAlive: countLivingPlayers(),
        deaths,
        counts,
        countsBySpace,
        resources,
        ...(ecology !== undefined ? { ecology } : {}),
        entityTotal: entities.length,
        msPerTick,
        entities,
      };
    };

    const recordSample = (tick: number): void => {
      if (traceFd === undefined || tick === lastRecordedTick) return;
      writeAll(traceFd, `${JSON.stringify(buildSample(tick))}\n`);
      sampleIndex += 1;
      recordedSamples += 1;
      lastRecordedTick = tick;
    };

    if (recordPath !== undefined) {
      mkdirSync(dirname(recordPath), { recursive: true });
      traceFd = openSync(recordPath, "w");
      const spaces: Record<string, MapPayload> = {};
      for (const space of SPACE_IDS) {
        spaces[space] = buildMapPayload(space);
      }
      const meta: TraceMeta = {
        type: "meta",
        version: TRACE_VERSION,
        gameId: survivalGame.id,
        worldId: TRACE_WORLD_ID,
        tickRate: TRACE_TICK_RATE,
        ticksPerDay: TICKS_PER_DAY,
        sampleEveryTicks: sampleEvery,
        recordedAt: Date.now(),
        days,
        players,
        spaces,
      };
      writeAll(traceFd, `${JSON.stringify(meta)}\n`);
    }

    const started = performance.now();
    let ticks = 0;
    let maxWolves = 0;

    // Initial sample at tick 0, after world creation and bots joined/teleported.
    recordSample(0);

    for (let day = 1; day <= days; day += 1) {
      for (let local = 0; local < TICKS_PER_DAY; local += 1) {
        server.step();
        ticks += 1;
        // Track player deaths across all participant entities.
        for (const eid of playerIds) {
          const dead = isDead(eid);
          if (dead && !wasDead.has(eid)) deaths += 1;
          if (dead) wasDead.add(eid);
          else wasDead.delete(eid);
        }
        if (traceFd !== undefined && ticks % sampleEvery === 0) {
          recordSample(ticks);
        }
        // Sample wolves a few times during the night to catch their peak.
        if (local >= NIGHT_START && local % 60 === 0) {
          const wolves = countAll("wolf");
          if (wolves > maxWolves) maxWolves = wolves;
        }
        if (local % 60 === 0) {
          const worldEid = world.findByKind("world")[0];
          const tideNow = worldEid !== undefined ? world.getComponent(worldEid, Tide) : undefined;
          if (tideNow) tidesSeen.add(tideNow.level);
        }
      }

      const worldEid = world.findByKind("world")[0]!;
      const clock = world.getComponent(worldEid, WorldClock);
      const season = world.getComponent(worldEid, Season);
      const weather = world.getComponent(worldEid, Weather);
      const tide = world.getComponent(worldEid, Tide);
      const hunt = world.getComponent(worldEid, HuntCycle);
      const alive = countLivingPlayers();
      let depletedNodes = 0;
      for (const kind of RESOURCE_KINDS) {
        for (const eid of world.findByKind(kind)) {
          const node = world.getComponent(eid, ResourceNode);
          if (node && node.remaining <= 0) depletedNodes += 1;
        }
      }
      const metrics: DayMetrics = {
        day,
        season: season?.name ?? "unknown",
        weather: weather?.kind ?? "unknown",
        tide: tide?.level ?? "unknown",
        playersAlive: alive,
        deaths,
        rabbits: countAll("rabbit"),
        boars: countAll("boar"),
        maxWolves,
        depletedResources: depletedNodes,
      };
      dayMetrics.push(metrics);
      options.onDay?.(
        metrics,
        hunt ? { lastDay: hunt.lastDay, lastNightDay: hunt.lastNightDay } : undefined,
      );
      maxWolves = 0;
    }

    // Final sample after the last day unless that tick was already recorded.
    recordSample(ticks);

    const elapsedMs = performance.now() - started;
    const snapshotStart = performance.now();
    const snapshot = serializeWorld(world, { worldId: TRACE_WORLD_ID, gameId: survivalGame.id });
    const snapshotMs = performance.now() - snapshotStart;
    const snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    const totalEntities = world.entityCount();
    const last = dayMetrics[dayMetrics.length - 1];
    const defaultMapPayload = buildMapPayload(DEFAULT_SPACE);
    const isletMapPayload = buildMapPayload(ISLET_SPACE);

    const summary: EvolutionSummary = {
      days,
      players,
      ticks,
      elapsedMs: Math.round(elapsedMs),
      msPerTick: Number((elapsedMs / ticks).toFixed(3)),
      snapshotMs: Math.round(snapshotMs),
      snapshotBytes,
      totalEntities,
      final: last ?? null,
      maxRabbits: Math.max(...dayMetrics.map((d) => d.rabbits), 0),
      maxBoars: Math.max(...dayMetrics.map((d) => d.boars), 0),
      maxWolves: Math.max(...dayMetrics.map((d) => d.maxWolves), 0),
      seasonSequence: [...new Set(dayMetrics.map((d) => d.season))],
      weatherKinds: [...new Set(dayMetrics.map((d) => d.weather))],
      tideKinds: [...tidesSeen].sort(),
      mapBytes: {
        default: Buffer.byteLength(JSON.stringify(defaultMapPayload), "utf8"),
        islet: Buffer.byteLength(JSON.stringify(isletMapPayload), "utf8"),
      },
      world: {
        default: { width: defaultMapPayload.width, height: defaultMapPayload.height },
        islet: { width: isletMapPayload.width, height: isletMapPayload.height },
      },
      healthSample: playerIds.slice(0, 4).map((eid) => world.getComponent(eid, Health)?.current ?? null),
      ...(recordPath !== undefined ? { tracePath: recordPath, samples: recordedSamples } : {}),
      daysMetrics: dayMetrics,
    };

    return {
      summary,
      dayMetrics,
      samples: recordedSamples,
      ...(recordPath !== undefined ? { tracePath: recordPath } : {}),
    };
  } finally {
    for (const conn of connections) server.detachConnection(conn);
    if (traceFd !== undefined) {
      closeSync(traceFd);
    }
  }
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(parsed);
    console.error(usage());
    process.exit(2);
  }
  const opts = parsed;
  if (opts.help) {
    console.log(usage());
    return;
  }

  const result = runEvolutionSim({
    days: opts.days,
    players: opts.players,
    recordPath: opts.recordPath,
    sampleEvery: opts.sampleEvery,
    onDay:
      opts.quiet || opts.json
        ? undefined
        : (metrics, hunt) => {
            const huntInfo = hunt ? ` hd=${hunt.lastDay}/hn=${hunt.lastNightDay}` : "";
            console.log(
              `Day ${String(metrics.day).padStart(2)} ${String(metrics.season).padEnd(6)} ${String(metrics.weather).padEnd(8)} tide=${String(metrics.tide).padEnd(4)}` +
                ` players=${metrics.playersAlive} deaths=${metrics.deaths} rabbits=${metrics.rabbits} boars=${metrics.boars}` +
                ` maxWolves=${metrics.maxWolves} depleted=${metrics.depletedResources}${huntInfo}`,
            );
          },
  });

  if (opts.json) {
    console.log(JSON.stringify(result.summary));
  } else {
    console.log("--- summary ---");
    console.log(JSON.stringify({ ...result.summary, daysMetrics: undefined }, null, 2));
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && resolve(entryPath) === fileURLToPath(import.meta.url)) {
  main();
}
