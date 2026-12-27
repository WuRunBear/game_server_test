/**
 * Fixed-rate tick driver with drift compensation.
 *
 * Uses a wall-clock accumulator (performance.now) rather than setInterval so
 * slow ticks do not permanently drift the cadence. When ticks run critically
 * late the driver skips ahead after `maxCatchUpSteps` instead of spiraling.
 * Clock and timer functions are injectable for deterministic tests.
 */
import { createLogger, type Logger } from "../core/logger.js";

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface FixedTickerOptions {
  /** Logical ticks per second. */
  tickRate: number;
  /** Maximum synchronous catch-up steps per wake-up (default 5). */
  maxCatchUpSteps?: number;
  /** Monotonic clock in milliseconds (default performance.now). */
  now?: () => number;
  /** Timer scheduler injection (default setTimeout). */
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  /** Timer canceller injection (default clearTimeout). */
  clearTimer?: (handle: TimerHandle) => void;
  logger?: Logger;
}

export class FixedTicker {
  private readonly intervalMs: number;
  private readonly maxCatchUpSteps: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly logger: Logger;
  private handle: TimerHandle | null = null;
  private nextDueMs = 0;
  private running = false;
  private onTick: (() => void) | null = null;

  constructor(options: FixedTickerOptions) {
    if (!Number.isFinite(options.tickRate) || options.tickRate <= 0) {
      throw new Error(`FixedTicker: tickRate must be a positive finite number, got ${options.tickRate}`);
    }
    const maxCatchUp = options.maxCatchUpSteps ?? 5;
    if (!Number.isInteger(maxCatchUp) || maxCatchUp < 1) {
      throw new Error(`FixedTicker: maxCatchUpSteps must be a positive integer, got ${maxCatchUp}`);
    }
    this.intervalMs = 1000 / options.tickRate;
    this.maxCatchUpSteps = maxCatchUp;
    this.now = options.now ?? (() => performance.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h));
    this.logger = options.logger ?? createLogger("ticker");
  }

  get isRunning(): boolean {
    return this.running;
  }

  get tickIntervalMs(): number {
    return this.intervalMs;
  }

  /** Start calling onTick at the fixed rate. Throws if already running. */
  start(onTick: () => void): void {
    if (this.running) throw new Error("FixedTicker: already running");
    if (typeof onTick !== "function") throw new Error("FixedTicker: onTick must be a function");
    this.onTick = onTick;
    this.running = true;
    this.nextDueMs = this.now() + this.intervalMs;
    this.schedule();
  }

  /** Stop scheduling further ticks. Safe to call repeatedly. */
  stop(): void {
    this.running = false;
    this.onTick = null;
    if (this.handle !== null) {
      this.clearTimer(this.handle);
      this.handle = null;
    }
  }

  private schedule(): void {
    if (!this.running || !this.onTick) return;
    const delay = Math.max(0, this.nextDueMs - this.now());
    this.handle = this.setTimer(() => {
      this.handle = null;
      if (!this.running || !this.onTick) return;
      const callback = this.onTick;
      let steps = 0;
      try {
        while (steps < this.maxCatchUpSteps && this.now() >= this.nextDueMs) {
          this.nextDueMs += this.intervalMs;
          steps += 1;
          callback();
          if (!this.running) return;
        }
      } catch (err) {
        // A throwing callback must not permanently stop the ticker; host code
        // normally catches its own errors, this is the last-resort guard.
        this.logger.error("tick callback threw", {
          error: err instanceof Error ? err.stack : String(err),
        });
      }
      if (!this.running) return;
      const overdue = this.nextDueMs - this.now();
      if (overdue <= -this.intervalMs) {
        // Still further behind than one interval (e.g. callback threw or took
        // longer than maxCatchUpSteps can absorb): skip missed ticks.
        const skip = Math.ceil(-overdue / this.intervalMs);
        this.nextDueMs += skip * this.intervalMs;
        this.logger.warn("tick falling behind; skipped intervals", { skipped: skip });
      }
      this.schedule();
    }, delay);
  }
}
