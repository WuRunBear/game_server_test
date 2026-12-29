/**
 * Game-agnostic tick observability: per-system timing metrics and slow-tick
 * configuration. The kernel only sees ordered system functions and their
 * names; no gameplay concepts belong here.
 *
 * All durations are milliseconds from a monotonic clock (`performance.now` by
 * default, injectable for deterministic tests). Per-system and total tick
 * statistics keep only bounded scalar accumulators (last / EMA / max / total),
 * never per-tick history.
 */

export const DEFAULT_SLOW_TICK_MS = 50;
export const DEFAULT_SLOW_TICK_COOLDOWN_MS = 5000;
export const DEFAULT_SLOW_TICK_TOP_SYSTEMS = 5;
export const DEFAULT_TIMING_EMA_ALPHA = 0.2;

export interface SlowTickOptions {
  /** Tick duration above which a tick is counted/logged as slow. Default 50. */
  slowTickMs?: number;
  /** Minimum wall/monotonic ms between slow-tick warnings. Default 5000. */
  slowTickCooldownMs?: number;
  /** Maximum number of slow systems included in a slow-tick warning. Default 5. */
  slowTickTopSystems?: number;
}

export interface ResolvedSlowTickOptions {
  slowTickMs: number;
  slowTickCooldownMs: number;
  slowTickTopSystems: number;
}

function validateFiniteNumber(label: string, value: unknown, opts: { min?: number; exclusiveMin?: boolean; integer?: boolean }): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number, got ${String(value)}`);
  }
  if (opts.integer === true && !Number.isInteger(value)) {
    throw new Error(`${label} must be an integer, got ${String(value)}`);
  }
  if (opts.exclusiveMin === true && opts.min !== undefined && !(value > opts.min)) {
    throw new Error(`${label} must be > ${opts.min}, got ${String(value)}`);
  }
  if (opts.exclusiveMin !== true && opts.min !== undefined && !(value >= opts.min)) {
    throw new Error(`${label} must be >= ${opts.min}, got ${String(value)}`);
  }
  return value;
}

function readEnvNumber(envName: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ${envName}: ${JSON.stringify(raw)} (expected a finite number)`);
  }
  return parsed;
}

/**
 * Resolve slow-tick thresholds from explicit options, falling back to
 * environment variables (`SLOW_TICK_MS`, `SLOW_TICK_COOLDOWN_MS`,
 * `SLOW_TICK_TOP_SYSTEMS`) and then defaults. Invalid values throw eagerly.
 */
export function resolveSlowTickOptions(
  options: SlowTickOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedSlowTickOptions {
  let slowTickMs: number;
  if (options.slowTickMs !== undefined) {
    slowTickMs = validateFiniteNumber("slowTickMs", options.slowTickMs, {
      min: 0,
      exclusiveMin: true,
    });
  } else {
    const fromEnv = readEnvNumber("SLOW_TICK_MS", env.SLOW_TICK_MS);
    slowTickMs =
      fromEnv === undefined
        ? DEFAULT_SLOW_TICK_MS
        : validateFiniteNumber("SLOW_TICK_MS", fromEnv, { min: 0, exclusiveMin: true });
  }

  let slowTickCooldownMs: number;
  if (options.slowTickCooldownMs !== undefined) {
    slowTickCooldownMs = validateFiniteNumber(
      "slowTickCooldownMs",
      options.slowTickCooldownMs,
      { min: 0 },
    );
  } else {
    const fromEnv = readEnvNumber("SLOW_TICK_COOLDOWN_MS", env.SLOW_TICK_COOLDOWN_MS);
    slowTickCooldownMs =
      fromEnv === undefined
        ? DEFAULT_SLOW_TICK_COOLDOWN_MS
        : validateFiniteNumber("SLOW_TICK_COOLDOWN_MS", fromEnv, { min: 0 });
  }

  let slowTickTopSystems: number;
  if (options.slowTickTopSystems !== undefined) {
    slowTickTopSystems = validateFiniteNumber(
      "slowTickTopSystems",
      options.slowTickTopSystems,
      { min: 1, integer: true },
    );
  } else {
    const fromEnv = readEnvNumber("SLOW_TICK_TOP_SYSTEMS", env.SLOW_TICK_TOP_SYSTEMS);
    slowTickTopSystems =
      fromEnv === undefined
        ? DEFAULT_SLOW_TICK_TOP_SYSTEMS
        : validateFiniteNumber("SLOW_TICK_TOP_SYSTEMS", fromEnv, { min: 1, integer: true });
  }

  return { slowTickMs, slowTickCooldownMs, slowTickTopSystems };
}

export interface SystemTimingSnapshot {
  name: string;
  lastMs: number;
  emaMs: number;
  maxMs: number;
  totalMs: number;
  samples: number;
  errors: number;
}

export interface TickTimingSummary {
  /** Number of measured ticks. */
  ticks: number;
  lastMs: number;
  emaMs: number;
  maxMs: number;
  slowTicks: number;
  suppressedSlowTicks: number;
  slowTickMs: number;
  slowTickCooldownMs: number;
}

export interface TickTimingSnapshot extends TickTimingSummary {
  systems: SystemTimingSnapshot[];
}

export interface TickMetricsOptions {
  /** Monotonic clock in milliseconds (default performance.now). */
  now?: () => number;
  slowTickMs?: number;
  slowTickCooldownMs?: number;
  /** EMA smoothing factor in (0, 1]; default 0.2. */
  emaAlpha?: number;
}

export interface TickRecordResult {
  slow: boolean;
  /** True when this slow tick emitted a warning (cooldown elapsed). */
  warned: boolean;
  /** True when this slow tick was suppressed by the warning cooldown. */
  suppressed: boolean;
}

interface SystemTimingState {
  readonly name: string;
  lastMs: number;
  emaMs: number;
  maxMs: number;
  totalMs: number;
  samples: number;
  errors: number;
}

function normalizeDuration(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function nextEma(previous: number, sample: number, samplesBefore: number, alpha: number): number {
  return samplesBefore === 0 ? sample : previous + alpha * (sample - previous);
}

/**
 * Bounded per-system and total tick timing accumulator. Only scalar last/EMA/
 * max/total fields are kept, so memory is O(number of systems) regardless of
 * how many ticks are measured.
 */
export class TickMetrics {
  private readonly nowFn: () => number;
  private slowTickMs: number;
  private slowTickCooldownMs: number;
  private readonly emaAlpha: number;
  private readonly systems: SystemTimingState[];
  private ticks = 0;
  private lastMs = 0;
  private emaMs = 0;
  private maxMs = 0;
  private slowTicks = 0;
  private suppressedSlowTicks = 0;
  private lastSlowWarningAtMs: number | null = null;

  constructor(systemNames: readonly string[], options: TickMetricsOptions = {}) {
    const now = options.now ?? (() => performance.now());
    if (typeof now !== "function") {
      throw new Error("TickMetrics: now must be a function");
    }
    const slowTickMs =
      options.slowTickMs === undefined
        ? DEFAULT_SLOW_TICK_MS
        : validateFiniteNumber("slowTickMs", options.slowTickMs, {
            min: 0,
            exclusiveMin: true,
          });
    const slowTickCooldownMs =
      options.slowTickCooldownMs === undefined
        ? DEFAULT_SLOW_TICK_COOLDOWN_MS
        : validateFiniteNumber("slowTickCooldownMs", options.slowTickCooldownMs, { min: 0 });
    const emaAlpha =
      options.emaAlpha === undefined
        ? DEFAULT_TIMING_EMA_ALPHA
        : validateFiniteNumber("emaAlpha", options.emaAlpha, { min: 0, exclusiveMin: true });
    if (emaAlpha > 1) {
      throw new Error(`emaAlpha must be <= 1, got ${String(emaAlpha)}`);
    }
    this.nowFn = now;
    this.slowTickMs = slowTickMs;
    this.slowTickCooldownMs = slowTickCooldownMs;
    this.emaAlpha = emaAlpha;
    this.systems = systemNames.map((name) => ({
      name,
      lastMs: 0,
      emaMs: 0,
      maxMs: 0,
      totalMs: 0,
      samples: 0,
      errors: 0,
    }));
  }

  /** Monotonic clock used by this instance. */
  now(): number {
    return this.nowFn();
  }

  get slowThresholdMs(): number {
    return this.slowTickMs;
  }

  get slowCooldownMs(): number {
    return this.slowTickCooldownMs;
  }

  /**
   * Update slow-tick threshold/cooldown live (hot config reload). All supplied
   * values are validated before any is applied; counters and timing history
   * are preserved. Throws on invalid input.
   */
  updateOptions(options: { slowTickMs?: number; slowTickCooldownMs?: number } = {}): void {
    if (options === null || typeof options !== "object") {
      throw new Error("TickMetrics.updateOptions: options must be an object");
    }
    let nextSlowTickMs = this.slowTickMs;
    let nextSlowTickCooldownMs = this.slowTickCooldownMs;
    if (options.slowTickMs !== undefined) {
      nextSlowTickMs = validateFiniteNumber("slowTickMs", options.slowTickMs, {
        min: 0,
        exclusiveMin: true,
      });
    }
    if (options.slowTickCooldownMs !== undefined) {
      nextSlowTickCooldownMs = validateFiniteNumber(
        "slowTickCooldownMs",
        options.slowTickCooldownMs,
        { min: 0 },
      );
    }
    this.slowTickMs = nextSlowTickMs;
    this.slowTickCooldownMs = nextSlowTickCooldownMs;
  }

  get systemNames(): readonly string[] {
    return this.systems.map((system) => system.name);
  }

  /** Record one system's execution time by index into the configured names. */
  recordSystem(index: number, durationMs: number, failed = false): void {
    const state = this.systems[index];
    if (state === undefined) return;
    const ms = normalizeDuration(durationMs);
    state.lastMs = ms;
    state.emaMs = nextEma(state.emaMs, ms, state.samples, this.emaAlpha);
    state.samples += 1;
    if (ms > state.maxMs) state.maxMs = ms;
    state.totalMs += ms;
    if (failed) state.errors += 1;
  }

  /** Record one system's execution time by name (must match a configured name). */
  recordSystemByName(name: string, durationMs: number, failed = false): void {
    const index = this.systems.findIndex((system) => system.name === name);
    if (index !== -1) this.recordSystem(index, durationMs, failed);
  }

  /**
   * Record one completed tick. Returns whether it was slow and whether a
   * warning should be emitted under the configured cooldown.
   */
  recordTick(totalMs: number): TickRecordResult {
    const ms = normalizeDuration(totalMs);
    const samplesBefore = this.ticks;
    this.ticks += 1;
    this.lastMs = ms;
    this.emaMs = nextEma(this.emaMs, ms, samplesBefore, this.emaAlpha);
    if (ms > this.maxMs) this.maxMs = ms;

    if (!(ms > this.slowTickMs)) {
      return { slow: false, warned: false, suppressed: false };
    }

    this.slowTicks += 1;
    const rawNow = this.nowFn();
    const nowMs = typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : 0;
    if (
      this.lastSlowWarningAtMs === null ||
      nowMs - this.lastSlowWarningAtMs >= this.slowTickCooldownMs
    ) {
      this.lastSlowWarningAtMs = nowMs;
      return { slow: true, warned: true, suppressed: false };
    }
    this.suppressedSlowTicks += 1;
    return { slow: true, warned: false, suppressed: true };
  }

  summary(): TickTimingSummary {
    return {
      ticks: this.ticks,
      lastMs: this.lastMs,
      emaMs: this.emaMs,
      maxMs: this.maxMs,
      slowTicks: this.slowTicks,
      suppressedSlowTicks: this.suppressedSlowTicks,
      slowTickMs: this.slowTickMs,
      slowTickCooldownMs: this.slowTickCooldownMs,
    };
  }

  snapshot(): TickTimingSnapshot {
    return {
      ...this.summary(),
      systems: this.systems.map((state) => ({
        name: state.name,
        lastMs: state.lastMs,
        emaMs: state.emaMs,
        maxMs: state.maxMs,
        totalMs: state.totalMs,
        samples: state.samples,
        errors: state.errors,
      })),
    };
  }
}

/**
 * Stable display name for a system entry: the function's own name when
 * available, otherwise `system-<index>`. Object entries `{name, run}` are also
 * accepted defensively.
 */
export function resolveSystemName(system: unknown, index: number): string {
  if (typeof system === "function") {
    const name = system.name;
    if (typeof name === "string" && name.trim().length > 0) return name.trim();
  } else if (system !== null && typeof system === "object") {
    const candidate = system as { name?: unknown };
    if (typeof candidate.name === "string" && candidate.name.trim().length > 0) {
      return candidate.name.trim();
    }
  }
  return `system-${index}`;
}

/** Resolve unique, ordered system names (duplicate names get `#2`, `#3`, ...). */
export function resolveSystemNames(systems: readonly unknown[] | undefined): string[] {
  const counts = new Map<string, number>();
  return (systems ?? []).map((system, index) => {
    const base = resolveSystemName(system, index);
    const seen = (counts.get(base) ?? 0) + 1;
    counts.set(base, seen);
    return seen === 1 ? base : `${base}#${seen}`;
  });
}
