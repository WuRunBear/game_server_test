/**
 * Survival Island world-evolution trace schema, sample/meta builders and
 * JSONL recording helpers shared by the headless lab (`scripts/world-evolution-sim.ts`)
 * and the live server (`src/main.ts`, opt-in via `TRACE_RECORD_PATH`).
 *
 * Trace format: JSON Lines with one `meta` line (full map payloads) followed
 * by `sample` lines (global state, counts, resources, ecology and all spatial
 * entities). See `docs/evolution-trace.md`.
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import {
  Campfire,
  Crop,
  Dead,
  Ecology,
  Health,
  ResourceNode,
  Season,
  Tide,
  Weather,
  WorldClock,
} from "./components.js";
import { ecologyCapacity, normalizeEcology } from "./ecology.js";
import { buildMapPayload, DEFAULT_SPACE, SPACE_IDS, type MapPayload } from "./map.js";

export const TRACE_VERSION = 1;
export const TICKS_PER_DAY = 1200;
export const DEFAULT_SAMPLE_EVERY_TICKS = 120;

export const RESOURCE_KINDS = [
  "tree",
  "stone",
  "driftwood",
  "berry_bush",
  "iron_rock",
  "herb",
] as const;
export type ResourceKindName = (typeof RESOURCE_KINDS)[number];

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
  /** Last daily weather modifier when nonzero (omitted for neutral/legacy). */
  weatherModifier?: number;
  /** Weather kind paired with weatherModifier when it is present. */
  weather?: string;
  /** Cumulative animals migrated into/out of this space (omitted when zero). */
  migrationIn?: number;
  migrationOut?: number;
  migrationSeason?: string;
  /** Present only once the space has disease activity (legacy samples stay unchanged). */
  diseaseActive?: boolean;
  diseaseKind?: string;
  diseaseInfected?: number;
  diseasePrevalence?: number;
  diseaseOutbreaks?: number;
  diseaseDeaths?: number;
  diseaseRecovered?: number;
  diseaseBirthsSuppressed?: number;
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

/** Build map payloads for every known survival space, keyed by space id. */
export function buildTraceSpaces(): Record<string, MapPayload> {
  const spaces: Record<string, MapPayload> = {};
  for (const space of SPACE_IDS) {
    spaces[space] = buildMapPayload(space);
  }
  return spaces;
}

export interface BuildTraceMetaOptions {
  worldId: string;
  gameId: string;
  tickRate: number;
  ticksPerDay?: number;
  sampleEveryTicks: number;
  days?: number;
  players?: number;
  recordedAt?: number;
  /** Optional prebuilt map payloads; defaults to `buildTraceSpaces()`. */
  spaces?: Record<string, MapPayload>;
}

/** Build the `meta` line payload (schema v1, includes all map payloads). */
export function buildTraceMeta(options: BuildTraceMetaOptions): TraceMeta {
  return {
    type: "meta",
    version: TRACE_VERSION,
    gameId: options.gameId,
    worldId: options.worldId,
    tickRate: options.tickRate,
    ticksPerDay: options.ticksPerDay ?? TICKS_PER_DAY,
    sampleEveryTicks: options.sampleEveryTicks,
    recordedAt: options.recordedAt ?? Date.now(),
    days: options.days ?? 0,
    players: options.players ?? 0,
    spaces: options.spaces ?? buildTraceSpaces(),
  };
}

export interface BuildTraceSampleOptions {
  /** Diagnostic average milliseconds per tick; rounded to 3 decimals. Default 0. */
  msPerTick?: number;
  /** Cumulative player death transitions tracked by the caller. Default 0. */
  deaths?: number;
  /** Override living player count; default counts live `player` entities. */
  playersAlive?: number;
}

/** Build one `sample` line payload from the current world state. */
export function buildTraceSample(
  world: World,
  tick: number,
  sampleIndex: number,
  options: BuildTraceSampleOptions = {},
): TraceSample {
  const worldEid = world.findByKind("world")[0];
  const clock = worldEid !== undefined ? world.getComponent(worldEid, WorldClock) : undefined;
  const season = worldEid !== undefined ? world.getComponent(worldEid, Season) : undefined;
  const weather = worldEid !== undefined ? world.getComponent(worldEid, Weather) : undefined;
  const tide = worldEid !== undefined ? world.getComponent(worldEid, Tide) : undefined;
  const rawEcology =
    worldEid !== undefined ? world.getComponent(worldEid, Ecology) : undefined;
  const ecology =
    rawEcology !== undefined ? traceEcologyFromRaw(rawEcology) : undefined;
  if (ecology !== undefined && rawEcology !== undefined) {
    const normalized = normalizeEcology(rawEcology);
    for (const space of SPACE_IDS) {
      const entry = ecology[space];
      if (!entry) continue;
      const weatherState = normalized.weather[space];
      if (
        weatherState &&
        (weatherState.modifier !== 0 || weatherState.kind !== "clear")
      ) {
        entry.weatherModifier = roundTo(weatherState.modifier, 3);
        entry.weather = weatherState.kind;
      }
      const migrationState = normalized.migration.bySpace[space];
      if (migrationState && (migrationState.in > 0 || migrationState.out > 0)) {
        entry.migrationIn = migrationState.in;
        entry.migrationOut = migrationState.out;
        if (migrationState.lastSeason !== null) {
          entry.migrationSeason = migrationState.lastSeason;
        }
      }
      const diseaseState = normalized.disease[space];
      if (
        diseaseState &&
        (diseaseState.active ||
          diseaseState.outbreaks > 0 ||
          diseaseState.deaths > 0 ||
          diseaseState.recovered > 0)
      ) {
        entry.diseaseActive = diseaseState.active;
        if (diseaseState.kind !== null) entry.diseaseKind = diseaseState.kind;
        entry.diseaseInfected = diseaseState.active ? diseaseState.infected : 0;
        entry.diseasePrevalence =
          diseaseState.active && diseaseState.population > 0
            ? roundTo(
                Math.min(1, diseaseState.infected / diseaseState.population),
                3,
              )
            : 0;
        entry.diseaseOutbreaks = diseaseState.outbreaks;
        entry.diseaseDeaths = diseaseState.deaths;
        entry.diseaseRecovered = diseaseState.recovered;
        if (diseaseState.birthsSuppressed > 0) {
          entry.diseaseBirthsSuppressed = diseaseState.birthsSuppressed;
        }
      }
    }
  }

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

  const playersAlive =
    options.playersAlive ??
    world.findByKind("player").filter((eid) => !world.hasComponent(eid, Dead)).length;

  return {
    type: "sample",
    sampleIndex,
    tick,
    day: clock?.day ?? Math.floor(tick / TICKS_PER_DAY) + 1,
    timeOfDay: clock?.timeOfDay ?? (tick % TICKS_PER_DAY) / TICKS_PER_DAY,
    season: season?.name ?? "unknown",
    weather: weather?.kind ?? "unknown",
    tide: tide?.level ?? "unknown",
    playersAlive,
    deaths: options.deaths ?? 0,
    counts,
    countsBySpace,
    resources,
    ...(ecology !== undefined ? { ecology } : {}),
    entityTotal: entities.length,
    msPerTick: roundTo(options.msPerTick ?? 0, 3),
    entities,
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

/**
 * Synchronous JSONL trace writer. Each `writeRecord`/`writeLine` call writes
 * one complete line ending in `\n` immediately (no buffering); failures throw
 * to the caller. Higher-level `LiveTraceRecorder` catches/reports them.
 */
export class JsonlTraceWriter {
  readonly path: string;
  private fd: number | null = null;

  constructor(path: string) {
    this.path = path;
  }

  /** Create parent directories and open the target (truncating by default). */
  open(options: { truncate?: boolean } = {}): void {
    if (this.fd !== null) throw new Error(`JsonlTraceWriter: already open (${this.path})`);
    mkdirSync(dirname(this.path), { recursive: true });
    this.fd = openSync(this.path, options.truncate === false ? "a" : "w");
  }

  writeLine(value: unknown): void {
    if (this.fd === null) {
      throw new Error(`JsonlTraceWriter: trace file is not open (${this.path})`);
    }
    writeAll(this.fd, `${JSON.stringify(value)}\n`);
  }

  writeRecord(record: TraceMeta | TraceSample): void {
    this.writeLine(record);
  }

  close(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    closeSync(fd);
  }

  closeQuietly(): void {
    try {
      this.close();
    } catch {
      // best effort cleanup after a write failure
    }
  }

  get isOpen(): boolean {
    return this.fd !== null;
  }
}

/**
 * Parse `TRACE_SAMPLE_EVERY`: unset/empty uses the default (120); otherwise a
 * positive integer is required.
 */
export function parseTraceSampleEvery(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SAMPLE_EVERY_TICKS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `Invalid TRACE_SAMPLE_EVERY: ${raw} (expected a positive integer)`,
    );
  }
  return value;
}

/** Parse `TRACE_RECORD_PATH`: unset/empty disables trace recording. */
export function parseTraceRecordPath(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (raw.includes("\0")) {
    throw new Error("Invalid TRACE_RECORD_PATH: path must not contain NUL bytes");
  }
  return raw;
}

export interface LiveTraceRecorderOptions {
  /** Output JSONL file path (parent directories are created; truncated on start). */
  path: string;
  worldId: string;
  gameId: string;
  /** Actual server tick rate in Hz. */
  tickRate: number;
  /** Record a sample every N ticks since recording started (positive integer). */
  sampleEveryTicks: number;
  ticksPerDay?: number;
  /** Meta `days` hint; live servers default to 0 (open-ended). */
  days?: number;
  /** Meta `players` hint; live servers default to 0 (unknown at startup). */
  players?: number;
  /**
   * Non-fatal error callback (open/write/close failures). Called at most a
   * few times: the recorder disables itself after the first failure.
   */
  onError?: (context: "start" | "sample" | "finish", error: unknown) => void;
}

/**
 * Live JSONL recorder for a running Survival Island world.
 *
 * - `start(world)` truncates/creates the file, writes the `meta` line and the
 *   initial sample at `world.tick`. Call after snapshot restore / offline
 *   catch-up and before starting the ticker.
 * - `afterStep(world)` tracks player death transitions and records a sample
 *   every `sampleEveryTicks` ticks relative to the start tick.
 * - `finish(world)` records a final sample at the current tick if that tick
 *   was not already recorded, then closes the file.
 *
 * All file/JSON errors are reported via `onError` and disable the recorder;
 * no method throws into the tick loop.
 */
export class LiveTraceRecorder {
  readonly path: string;
  private readonly worldId: string;
  private readonly gameId: string;
  private readonly tickRate: number;
  private readonly sampleEveryTicks: number;
  private readonly ticksPerDay: number;
  private readonly days: number;
  private readonly players: number;
  private readonly onError:
    | ((context: "start" | "sample" | "finish", error: unknown) => void)
    | undefined;
  private readonly writer: JsonlTraceWriter;
  private sampleIndex = 0;
  private recordedSamples = 0;
  private lastRecordedTick = -1;
  private startTick = 0;
  private deaths = 0;
  private readonly wasDead = new Set<EntityId>();
  private active = false;
  private failed = false;
  private closed = false;
  private lastStepAt = 0;
  private totalStepMs = 0;
  private measuredSteps = 0;

  constructor(options: LiveTraceRecorderOptions) {
    this.path = options.path;
    this.worldId = options.worldId;
    this.gameId = options.gameId;
    this.tickRate = options.tickRate;
    this.sampleEveryTicks = options.sampleEveryTicks;
    this.ticksPerDay = options.ticksPerDay ?? TICKS_PER_DAY;
    this.days = options.days ?? 0;
    this.players = options.players ?? 0;
    this.onError = options.onError;
    this.writer = new JsonlTraceWriter(options.path);
  }

  get sampleCount(): number {
    return this.recordedSamples;
  }

  get isActive(): boolean {
    return this.active;
  }

  get hasFailed(): boolean {
    return this.failed;
  }

  /** Open/truncate the file, write meta + initial sample. Returns false on failure. */
  start(world: World): boolean {
    if (this.closed || this.active || this.failed) return false;
    this.startTick = world.tick;
    this.lastRecordedTick = -1;
    this.sampleIndex = 0;
    this.recordedSamples = 0;
    this.deaths = 0;
    this.wasDead.clear();
    for (const eid of world.findByKind("player")) {
      if (world.hasComponent(eid, Dead)) this.wasDead.add(eid);
    }
    try {
      this.writer.open({ truncate: true });
      const meta = buildTraceMeta({
        worldId: this.worldId,
        gameId: this.gameId,
        tickRate: this.tickRate,
        ticksPerDay: this.ticksPerDay,
        sampleEveryTicks: this.sampleEveryTicks,
        days: this.days,
        players: this.players,
        spaces: buildTraceSpaces(),
      });
      this.writer.writeRecord(meta);
    } catch (error) {
      this.fail("start", error);
      return false;
    }
    this.active = true;
    this.lastStepAt = performance.now();
    this.totalStepMs = 0;
    this.measuredSteps = 0;
    if (!this.recordSample(world, world.tick, 0)) return false;
    return true;
  }

  /**
   * Observer hook called after each world step. Tracks deaths and records a
   * sample on the configured cadence. Returns false if the recorder is
   * inactive/failed; never throws.
   */
  afterStep(world: World): boolean {
    if (!this.active) return false;
    try {
      const now = performance.now();
      if (this.lastStepAt > 0) {
        const delta = now - this.lastStepAt;
        if (delta > 0) {
          this.totalStepMs += delta;
          this.measuredSteps += 1;
        }
      }
      this.lastStepAt = now;
      this.trackDeaths(world);
      const tick = world.tick;
      if (
        tick !== this.lastRecordedTick &&
        (tick - this.startTick) % this.sampleEveryTicks === 0
      ) {
        const msPerTick = this.measuredSteps > 0 ? this.totalStepMs / this.measuredSteps : 0;
        return this.recordSample(world, tick, msPerTick);
      }
      return true;
    } catch (error) {
      this.fail("sample", error);
      return false;
    }
  }

  /**
   * Record the final sample (if the current tick was not already recorded)
   * and close the file. Safe to call multiple times; never throws.
   */
  finish(world: World): boolean {
    if (this.closed) return !this.failed;
    this.closed = true;
    try {
      if (this.active) {
        this.trackDeaths(world);
        const tick = world.tick;
        if (tick !== this.lastRecordedTick) {
          const msPerTick = this.measuredSteps > 0 ? this.totalStepMs / this.measuredSteps : 0;
          if (!this.recordSample(world, tick, msPerTick)) return false;
        }
        this.active = false;
        this.writer.close();
      }
      return !this.failed;
    } catch (error) {
      this.fail("finish", error);
      return false;
    }
  }

  private trackDeaths(world: World): void {
    for (const eid of world.findByKind("player")) {
      const dead = world.hasComponent(eid, Dead);
      if (dead && !this.wasDead.has(eid)) this.deaths += 1;
      if (dead) this.wasDead.add(eid);
      else this.wasDead.delete(eid);
    }
  }

  private recordSample(world: World, tick: number, msPerTick: number): boolean {
    if (!this.active) return false;
    try {
      const sample = buildTraceSample(world, tick, this.sampleIndex, {
        msPerTick,
        deaths: this.deaths,
      });
      this.writer.writeRecord(sample);
      this.sampleIndex += 1;
      this.recordedSamples += 1;
      this.lastRecordedTick = tick;
      return true;
    } catch (error) {
      this.fail("sample", error);
      return false;
    }
  }

  private fail(context: "start" | "sample" | "finish", error: unknown): void {
    this.failed = true;
    this.active = false;
    this.writer.closeQuietly();
    try {
      this.onError?.(context, error);
    } catch {
      // Error reporting must never throw into the tick loop.
    }
  }
}
