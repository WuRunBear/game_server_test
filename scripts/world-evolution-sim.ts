/**
 * Headless world-evolution lab for the Survival Island game.
 *
 * Runs the real game definition + WorldServer with N simulated days, optional
 * silent participants (bots) and prints ecology/weather/resource metrics so
 * long-run world evolution and scaling can be evaluated without a client.
 *
 * Usage:
 *   pnpm tsx scripts/world-evolution-sim.ts --days 30 --players 4
 *   pnpm tsx scripts/world-evolution-sim.ts --days 10 --players 16 --json
 *   pnpm exec tsx scripts/world-evolution-sim.ts --help
 *
 * Exit code 0 on success, 2 on invalid arguments.
 */
import { performance } from "node:perf_hooks";
import {
  Dead,
  Health,
  HuntCycle,
  ResourceNode,
  Season,
  Tide,
  Weather,
  WorldClock,
  ISLET_SPACE,
  DEFAULT_SPACE,
  buildMapPayload,
  findIsletSpawnPoint,
  survivalGame,
  type SeasonName,
} from "../games/survival/index.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import { silentLogger } from "../src/core/logger.js";
import { WorldServer } from "../src/server/world-server.js";
import type { ClientConnection } from "../src/server/connection.js";

interface Options {
  days: number;
  players: number;
  quiet: boolean;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Options | string {
  const opts: Options = { days: 10, players: 2, quiet: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "--days" || arg === "--players") {
      const raw = argv[++i];
      const value = Number(raw);
      const min = arg === "--days" ? 1 : 0;
      if (!Number.isInteger(value) || value < min) {
        return `Invalid ${arg}: ${raw ?? "(missing)"}`;
      }
      if (arg === "--days") opts.days = Math.min(value, 3650);
      else opts.players = Math.min(value, 200);
    } else {
      return `Unknown argument: ${arg}`;
    }
  }
  return opts;
}

function usage(): string {
  return [
    "Usage: pnpm tsx scripts/world-evolution-sim.ts [options]",
    "",
    "Options:",
    "  --days <1..3650>     Simulated in-game days (default 10; 1200 ticks/day @20tps)",
    "  --players <0..200>   Silent bots joined (half on main island, half on islet when >=2; default 2)",
    "  --quiet              Only print final summary (no per-day lines)",
    "  --json               Print final metrics as JSON (suppresses per-day text)",
    "  --help               Show this help",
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

interface DayMetrics {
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

const TICKS_PER_DAY = 1200;
const NIGHT_START = Math.floor(TICKS_PER_DAY * 0.7);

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

  const server = new WorldServer({
    game: survivalGame,
    worldId: "sim",
    tickRate: 20,
    viewRadius: 24,
    logger: silentLogger(),
  });
  const world = server.world;
  const connections: SilentConnection[] = [];
  const playerIds: number[] = [];
  for (let i = 0; i < opts.players; i += 1) {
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
  if (opts.players >= 2) {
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

  let deaths = 0;
  const wasDead = new Set<number>();
  const tidesSeen = new Set<string>();
  const dayMetrics: DayMetrics[] = [];
  const started = performance.now();
  let ticks = 0;
  let maxWolves = 0;

  for (let day = 1; day <= opts.days; day += 1) {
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
    const alive = playerIds.filter((eid) => !isDead(eid)).length;
    let depletedNodes = 0;
    for (const kind of ["tree", "stone", "driftwood", "berry_bush", "iron_rock", "herb"]) {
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
    if (!opts.quiet && !opts.json) {
      const huntInfo = hunt ? ` hd=${hunt.lastDay}/hn=${hunt.lastNightDay}` : "";
      console.log(
        `Day ${String(day).padStart(2)} ${String(metrics.season).padEnd(6)} ${String(metrics.weather).padEnd(8)} tide=${String(metrics.tide).padEnd(4)}` +
          ` players=${metrics.playersAlive} deaths=${metrics.deaths} rabbits=${metrics.rabbits} boars=${metrics.boars}` +
          ` maxWolves=${metrics.maxWolves} depleted=${metrics.depletedResources}${huntInfo}`,
      );
    }
    maxWolves = 0;
  }

  const elapsedMs = performance.now() - started;
  const snapshotStart = performance.now();
  const snapshot = serializeWorld(world, { worldId: "sim", gameId: survivalGame.id });
  const snapshotMs = performance.now() - snapshotStart;
  const snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  const totalEntities = world.entityCount();
  const last = dayMetrics[dayMetrics.length - 1];

  const summary = {
    days: opts.days,
    players: opts.players,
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
      default: Buffer.byteLength(JSON.stringify(buildMapPayload(DEFAULT_SPACE)), "utf8"),
      islet: Buffer.byteLength(JSON.stringify(buildMapPayload(ISLET_SPACE)), "utf8"),
    },
    healthSample: playerIds.slice(0, 4).map((eid) => world.getComponent(eid, Health)?.current ?? null),
    daysMetrics: opts.json ? dayMetrics : undefined,
  };
  if (opts.json) {
    console.log(JSON.stringify(summary));
  } else {
    console.log("--- summary ---");
    console.log(JSON.stringify({ ...summary, daysMetrics: undefined }, null, 2));
  }

  for (const conn of connections) server.detachConnection(conn);
}

main();
