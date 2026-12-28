import type { Point } from "../src/contracts.js";

export type TimedPath = (now: number) => Point;

/** Reach each corner on a whole tick, so consecutive positions never cut across the inside. */
export function timedPath(from: Point, steps: readonly Point[], start: number, end: number): TimedPath {
  if (!steps.length) return () => from;
  const distance = steps.map((point, i) => {
    const last = steps[i - 1] ?? from;
    return Math.hypot(point.x - last.x, point.y - last.y);
  });
  const length = distance.reduce((a, b) => a + b, 0);
  if (!length) return () => from;

  let travelled = 0, previous = start;
  const times = distance.map((span, i) => {
    travelled += span;
    const ideal = start + Math.round((end - start) * travelled / length);
    const latest = end - (steps.length - i - 1);
    previous = Math.max(previous + 1, Math.min(ideal, latest));
    return previous;
  });
  return now => {
    if (now <= start) return from;
    const i = times.findIndex(t => t >= now);
    if (i === -1) return steps.at(-1)!;
    const b = steps[i]!;
    if (now === times[i]) return b;
    const a = steps[i - 1] ?? from;
    const begin = times[i - 1] ?? start;
    const t = (now - begin) / (times[i]! - begin);
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  };
}
