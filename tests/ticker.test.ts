import { describe, expect, it } from "vitest";
import { FixedTicker, type TimerHandle } from "../src/server/ticker.js";
import { silentLogger } from "../src/core/logger.js";

interface ScheduledTimer {
  fn: () => void;
  ms: number;
  handle: TimerHandle;
  cleared: boolean;
}

function harness(tickRate: number, maxCatchUpSteps?: number) {
  let currentNow = 1000;
  let nextHandle = 1;
  const timers: ScheduledTimer[] = [];
  const ticker = new FixedTicker({
    tickRate,
    ...(maxCatchUpSteps !== undefined ? { maxCatchUpSteps } : {}),
    now: () => currentNow,
    setTimer: (fn, ms) => {
      const handle = nextHandle++ as unknown as TimerHandle;
      timers.push({ fn, ms, handle, cleared: false });
      return handle;
    },
    clearTimer: (handle) => {
      const t = timers.find((x) => x.handle === handle);
      if (t) t.cleared = true;
    },
    logger: silentLogger(),
  });
  return {
    ticker,
    timers,
    advance(ms: number) {
      currentNow += ms;
    },
    now: () => currentNow,
    fireNext() {
      const t = timers.find((x) => !x.cleared);
      if (!t) throw new Error("no active timer");
      t.cleared = true;
      t.fn();
      return t;
    },
  };
}

describe("FixedTicker", () => {
  it("validates options and start/stop state", () => {
    expect(() => new FixedTicker({ tickRate: 0 })).toThrow(/tickRate/);
    expect(() => new FixedTicker({ tickRate: Number.NaN })).toThrow(/tickRate/);
    expect(() => new FixedTicker({ tickRate: 20, maxCatchUpSteps: 0 })).toThrow(/maxCatchUpSteps/);
    const h = harness(20);
    expect(h.ticker.isRunning).toBe(false);
    expect(h.ticker.tickIntervalMs).toBe(50);
    h.ticker.start(() => {});
    expect(h.ticker.isRunning).toBe(true);
    expect(() => h.ticker.start(() => {})).toThrow(/already running/);
    h.ticker.stop();
    expect(h.ticker.isRunning).toBe(false);
    h.ticker.stop(); // idempotent
    expect(h.timers.every((t) => t.cleared)).toBe(true);
  });

  it("runs one tick per interval with drift-compensated scheduling", () => {
    const h = harness(20);
    let ticks = 0;
    h.ticker.start(() => {
      ticks += 1;
    });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(50);
    h.advance(50);
    h.fireNext();
    expect(ticks).toBe(1);
    // Next due was recomputed relative to the fixed cadence: 50ms from start.
    expect(h.timers[1]!.ms).toBe(50);
    h.advance(50);
    h.fireNext();
    expect(ticks).toBe(2);
    h.ticker.stop();
  });

  it("catches up late wake-ups up to maxCatchUpSteps and skips the rest", () => {
    const h = harness(20, 3);
    let ticks = 0;
    h.ticker.start(() => {
      ticks += 1;
    });
    // Woke 180ms late => 3 intervals due (steps limited to 3), remainder skipped.
    h.advance(180);
    h.fireNext();
    expect(ticks).toBe(3);
    const next = h.timers.find((t) => !t.cleared)!;
    expect(next.ms).toBeGreaterThan(0);
    expect(next.ms).toBeLessThanOrEqual(50);
    h.ticker.stop();
  });

  it("keeps ticking after a callback throws", () => {
    const h = harness(20);
    let calls = 0;
    h.ticker.start(() => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
    });
    h.advance(50);
    expect(() => h.fireNext()).not.toThrow();
    expect(calls).toBe(1);
    h.advance(50);
    h.fireNext();
    expect(calls).toBe(2);
    h.ticker.stop();
  });

  it("does not reschedule after stop inside a tick callback", () => {
    const h = harness(20);
    let calls = 0;
    h.ticker.start(() => {
      calls += 1;
      h.ticker.stop();
    });
    h.advance(50);
    h.fireNext();
    expect(calls).toBe(1);
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(0);
  });
});
