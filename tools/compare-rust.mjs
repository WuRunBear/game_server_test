// Run after pnpm build and cargo build --release --bin simulate.
// No disk saves or credentials are read. Only the path of a mismatch is reported.
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { World } from "../build/src/world.js";
import { createWilds } from "../build/game/wilds.js";
import { outpost } from "../build/game/outpost.js";
import WebSocket from "ws";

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

// Replay real WebSocket messages against the TS kernel at the exact server ticks.
// A temporary v2 save lets both runtimes share one player without printing a token.
async function network(scenario, start) {
  const game = scenario.id;
  const id = "wire-" + game;
  const ts = new World(id, undefined, scenario);
  const { token, playerId } = ts.connect();
  ts.disconnect(playerId);
  ts.advanceEmpty(start);
  const dir = await mkdtemp(join(tmpdir(), "world-runtime-wire-"));
  const server = fileURLToPath(new URL("../target/release/world-runtime" +
    (process.platform === "win32" ? ".exe" : ""), import.meta.url));
  let processUnderTest, ws, exited;
  const signal = AbortSignal.timeout(10000);
  try {
    await writeFile(join(dir, id + ".json"), JSON.stringify(ts.save()));
    processUnderTest = spawn(server, [game], {
      env: { ...process.env, HOST: "127.0.0.1", PORT: "0", WORLD_ID: id, SAVE_DIR: dir, COLS: "32" },
      stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
    });
    exited = once(processUnderTest, "exit");
    const lines = createInterface({ input: processUnderTest.stdout });
    const [ready] = await once(lines, "line", { signal });
    const url = ready.match(/ws:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!url) throw new Error("No loopback address from Rust");
    ws = new WebSocket(url);
    const packets = on(ws, "message", { signal });
    await once(ws, "open", { signal });
    ws.send(JSON.stringify({ type: "join", token, worldId: id, gameId: game }));
    const names = game === "outpost" ?
      ["offer", "forage", "eat", "clear", "take", "drop", "build", "rest", "rake"] :
      ["clear", "clear", "rake", "forage"];
    let target, replies = 0;
    for await (const [bytes] of packets) {
      const packet = JSON.parse(bytes.toString());
      if (packet.type === "result") {
        const seq = ++replies;
        const result = ts.act(playerId, { seq, name: names[seq - 1], target });
        check({ type: "result", seq, ...result }, packet, game + " action " + seq);
        continue;
      }
      if (packet.type === "welcome") {
        ts.advanceEmpty(packet.snapshot.tick - start);
        ts.connect(token);
        target = ts.personal(playerId).cellId;
        for (const [i, name] of names.entries()) {
          ws.send(JSON.stringify({ type: "act", seq: i + 1, name, target }));
        }
      } else if (packet.type === "state") {
        ts.step();
      } else {
        throw new Error(game + " unexpected packet " + packet.type);
      }
      check(ts.project(playerId, ts.snapshot()), packet.snapshot, game + " public view");
      check(ts.personal(playerId), packet.self, game + " personal view");
      if (packet.type === "state" && replies === names.length && packet.snapshot.tick >= start + 6) {
        console.log(game, replies, "identical action replies, public and personal views match");
        return;
      }
    }
    throw new Error("No completed client replay");
  } finally {
    ws?.terminate();
    if (processUnderTest?.pid) {
      processUnderTest.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--network")) {
  await network(createWilds(32), 1197);
  await network(outpost, 237);
}
