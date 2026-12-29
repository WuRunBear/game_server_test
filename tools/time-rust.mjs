// End-to-end empty simulation, excluding construction, save serialization, and I/O.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createWilds } from "../build/game/wilds.js";
import { World } from "../build/src/world.js";

const exe = fileURLToPath(new URL("../target/release/simulate" +
  (process.platform === "win32" ? ".exe" : ""), import.meta.url));
const id = "watershed", cols = 128, days = 240;
const samples = { ts: [], rust: [] };
function ts() {
  const world = new World(id, undefined, createWilds(cols));
  const start = performance.now();
  world.advanceEmpty(days * 1200);
  const elapsed = performance.now() - start;
  const { foxes, cells, voles } = world.save().game.state;
  return { elapsed, totals: [foxes.length, cells.reduce((n, c) => n + c[3], 0), voles.reduce((n, v) => n + v, 0)] };
}
function rust() {
  const text = execFileSync(exe, ["wilds", id, String(cols), String(days), "--time"], { encoding: "utf8" });
  const [, ms, foxes, rabbits, voles] = /([\d.]+) ms, (\d+) foxes, (\d+) rabbits, (\d+) voles/.exec(text);
  return { elapsed: Number(ms), totals: [foxes, rabbits, voles].map(Number) };
}
for (let i = 0; i < 4; i++) {
  const [a, b] = i % 2 ? [ts(), rust()] : [rust(), ts()].reverse();
  if (a.totals.some((value, j) => value !== b.totals[j])) throw new Error("Population totals differ");
  if (i) {
    samples.ts.push(a.elapsed);
    samples.rust.push(b.elapsed);
  }
}
const median = v => v.sort((a, b) => a - b)[1].toFixed(2);
console.log(id, cols + "x" + cols, days, "days, median of 3 after warmup");
console.log("Node", process.version, median(samples.ts), "ms, Rust release", median(samples.rust), "ms");
