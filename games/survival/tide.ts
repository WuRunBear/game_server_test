/**
 * Deterministic tide cycle for the survival island game.
 *
 * Pure and stateless: no wall clock, no Math.random, no shared mutable state.
 */

export const TIDE_PERIOD_TICKS = 600;
export const TIDE_HIGH_THRESHOLD = 0.5;

export type TideLevel = "low" | "high";

export interface TideState {
  level: TideLevel;
  value: number;
}

/**
 * Tide state at a world tick.
 *
 * `p = (tick % TIDE_PERIOD_TICKS) / TIDE_PERIOD_TICKS` and
 * `value = 0.5 - 0.5 * cos(2 * PI * p)`, rounded to 3 decimals:
 * 0 at tick 0, 0.5 at a quarter period, 1 at half period. The tide is high
 * while `value >= TIDE_HIGH_THRESHOLD` (roughly half of every cycle, centered
 * on the half-period peak) and low otherwise.
 */
// Single-entry memo for the last normalized tick (simulation advances one tick
// at a time and collision checks query the same tick many times per step).
let cachedTick = -1;
let cachedLevel: TideLevel = "low";
let cachedValue = 0;

export function tideAtTick(tick: number): TideState {
  const safeTick = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  if (safeTick !== cachedTick) {
    const p = (safeTick % TIDE_PERIOD_TICKS) / TIDE_PERIOD_TICKS;
    const raw = 0.5 - 0.5 * Math.cos(2 * Math.PI * p);
    const value = Math.round(raw * 1000) / 1000;
    cachedTick = safeTick;
    cachedValue = value;
    cachedLevel = value >= TIDE_HIGH_THRESHOLD ? "high" : "low";
  }
  return { level: cachedLevel, value: cachedValue };
}
