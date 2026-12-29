// Run after pnpm build and cargo build --release --bin simulate.
// No disk saves or credentials are read. Only the path of a mismatch is reported.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { World } from "../build/src/world.js";
import { createWilds } from "../build/game/wilds.js";
import { outpost } from "../build/game/outpost.js";

const executable = fileURLToPath(new URL("../target/release/simulate" +
  (process.platform === "win32" ? ".exe" : ""), import.meta.url));

function check(a, b, path) {
  if (a === b) return;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a)) {
      check(a.length, b.length, path + ".length");
      for (let i = 0; i < a.length; i++) check(a[i], b[i], path + "[" + i + "]");
    } else {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) check(a[key], b[key], path + "." + key);
    }
    return;
  }
  const detail = typeof a === "number" && typeof b === "number" ? " (TS " + a + ", Rust " + b + ")" : "";
  throw new Error("Mismatch at " + path + detail);
}

async function run(game, worldId, cols, days, resume = false) {
  const scenario = game === "wilds" ? createWilds(cols) : outpost;
  const ts = new World(worldId, undefined, scenario);
  const args = [game, worldId, String(cols), String(days)];
  if (resume) {
    ts.advanceEmpty(1200 * 5 + 219);
    const { playerId } = ts.connect();
    const target = ts.personal(playerId).cellId;
    ts.act(playerId, { seq: 1, name: "clear", target });
    ts.disconnect(playerId);
    args.push("--restore");
  }
  const child = spawn(executable, args, { stdio: ["pipe", "pipe", "inherit"] });
  const done = once(child, "exit");
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdin.end(resume ? JSON.stringify(ts.save()) : "");
  let day = 0;
  try {
    for await (const line of lines) {
      if (day) ts.advanceEmpty(1200);
      const rust = JSON.parse(line);
      check(ts.save(), rust, game + "/" + worldId + " tick " + rust.tick);
      if (day === days) {
        // Reverse direction too. A Rust save must resume the same next day in TS.
        const restored = new World(worldId, rust, scenario);
        restored.advanceEmpty(1200);
        ts.advanceEmpty(1200);
        check(ts.save(), restored.save(), game + " reverse load");
      }
      day++;
    }
    const [status] = await done;
    if (status !== 0 || day !== days + 1) throw new Error("Incomplete simulation for " + worldId);
    console.log(game, worldId, cols + "x" + cols, day, "identical snapshots" + (resume ? " after TS import" : ""));
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

await run("wilds", "wilds", 32, 240);
await run("wilds", "dry-coast", 8, 365);
await run("wilds", "watershed", 128, 30);
await run("outpost", "outpost", 32, 240);
await run("wilds", "watershed", 32, 60, true);
await run("outpost", "camp-resume", 32, 60, true);
