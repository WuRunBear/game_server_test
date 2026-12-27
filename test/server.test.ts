import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { island } from "../game/island.js";
import type { Scenario, Snapshot, WorldSave } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

type Needs = { hunger: number; thirst: number; health: number; berries: number };
type Welcome = { self?: Needs; type: "welcome"; playerId: string; token: string; snapshot: Snapshot };
type Reply = Welcome | { type: "result"; seq: number; code: string; tick: number } | { type: "error"; code: string } | { type: "state"; snapshot: Snapshot; self?: Needs };

async function waitUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!(await check())) {
    if (Date.now() >= deadline) assert.fail("Condition not met within 3 seconds");
    await delay(15);
  }
}

async function fixture(t: TestContext) {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "runtime-test-"));
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];
  t.after(async () => {
    await Promise.all(servers.map(server => server.close()));
    assert.equal(dirname(resolve(dir)), root);
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    async boot(worldId: string, scenario?: Scenario, now = Date.now) {
      const store = new FileStore(dir, worldId);
      const server = await startServer({ store, worldId, port: 0, saveEveryTicks: 2, now, ...(scenario && { scenario }) });
      servers.push(server);
      return { ...server, store };
    },
  };
}

// Use Node's built-in client, independent from the server's ws library.
async function receive(socket: WebSocket): Promise<Reply> {
  const [event] = await once(socket, "message", { signal: AbortSignal.timeout(3000) });
  return JSON.parse(event.data);
}

async function enter(port: number, token?: string) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "join", token }));
  return { socket, reply: await receive(socket) };
}

async function login(port: number, token?: string) {
  const { socket, reply } = await enter(port, token);
  assert.equal(reply.type, "welcome");
  return { socket, ...reply };
}

async function observe(socket: WebSocket, check: (view: Snapshot) => boolean) {
  for (let i = 0; i < 40; i++) {
    const reply = await receive(socket);
    assert.equal(reply.type, "state");
    if (check(reply.snapshot)) return reply.snapshot;
  }
  assert.fail("State did not arrive within 40 frames");
}

test("two clients share motion; empty world advances and recovers both players after restart",
  { timeout: 10000 }, async (t) => {
    const { boot, dir } = await fixture(t);
    const server = await boot("alpha");
    const a = await login(server.port);
    const b = await login(server.port);
    const both = await observe(a.socket, s => s.players.length === 2);
    assert.deepEqual(both.players, b.snapshot.players);
    assert.ok(!JSON.stringify(both).includes(a.token));

    const seesMotion = (s: Snapshot) => s.players.some(p => p.id === a.playerId && p.x === 405)
      && s.players.some(p => p.id === b.playerId && p.y === 395);
    const views = Promise.all([observe(a.socket, seesMotion), observe(b.socket, seesMotion)]);
    a.socket.send(JSON.stringify({ type: "move", seq: 1, x: 1, y: 0 }));
    b.socket.send(JSON.stringify({ type: "move", seq: 1, x: 0, y: -1 }));
    const [one, two] = await views;
    assert.deepEqual(one.players, two.players);

    a.socket.close();
    await observe(b.socket, s => s.players.length === 1 && s.players[0]?.id === b.playerId);
    b.socket.close();
    await once(b.socket, "close");
    // The peer may see the close handshake before the server releases the session.
    await waitUntil(() => server.snapshot().players.length === 0);
    const leftAt = server.snapshot().tick;
    await waitUntil(async () => ((await server.store.load())?.tick ?? 0) > leftAt);
    const idle = await server.store.load();
    assert.ok(idle && idle.tick > leftAt && idle.players.length === 2);
    await server.close();
    const final = await server.store.load();
    assert.equal(final?.tick, server.snapshot().tick);
    assert.ok(!(await readFile(join(dir, "alpha.json"), "utf8")).includes(a.token));

    const reboot = await boot("alpha");
    assert.equal(reboot.snapshot().players.length, 0);
    assert.ok(reboot.snapshot().tick >= idle.tick);
    const back = await login(reboot.port, a.token);
    assert.equal(back.playerId, a.playerId);
    const other = await login(reboot.port, b.token);
    assert.equal(other.playerId, b.playerId);
    assert.deepEqual(other.snapshot.players, one.players);
    const duplicate = await enter(reboot.port, a.token);
    assert.deepEqual(duplicate.reply, { type: "error", code: "join_rejected" });
    await reboot.close();
  });

test("an empty server keeps simulating and saving without building network views", async t => {
  let views = 0;
  const monitored: Scenario = {
    id: island.id,
    create(context) {
      const game = island.create(context);
      return { ...game, view() { views++; return game.view(); } };
    },
  };
  const { boot } = await fixture(t);
  const server = await boot("idle", monitored);
  await waitUntil(async () => ((await server.store.load())?.tick ?? 0) >= 2);
  assert.equal(views, 0);
  const player = await login(server.port);
  await observe(player.socket, state => state.tick > player.snapshot.tick);
  assert(views >= 2);
  player.socket.close();
  await waitUntil(() => server.snapshot().players.length === 0);
  const left = server.snapshot().tick;
  const drawn = views;
  await waitUntil(async () => ((await server.store.load())?.tick ?? 0) >= left + 2);
  assert.equal(views, drawn);
  const back = await login(server.port, player.token);
  assert(back.snapshot.tick >= left + 2);
  assert.equal(back.playerId, player.playerId);
});

test("two live worlds isolate positions, identities and files", { timeout: 6000 }, async (t) => {
  const { boot } = await fixture(t);
  const [left, right] = await Promise.all([boot("left"), boot("right")]);
  const a = await login(left.port);
  const rejected = await enter(right.port, a.token);
  assert.deepEqual(rejected.reply, { type: "error", code: "join_rejected" });
  const b = await login(right.port);
  b.socket.send(JSON.stringify({ type: "move", seq: 1, x: -1, y: 0 }));
  await observe(b.socket, s => s.players[0]?.x === 395);
  assert.deepEqual(left.snapshot().players, [{ id: a.playerId, x: 400, y: 400 }]);
  await Promise.all([left.close(), right.close()]);
  assert.equal((await left.store.load())?.players[0]?.id, a.playerId);
  assert.equal((await right.store.load())?.players[0]?.id, b.playerId);
});

test("startup refuses a broken world without modifying the file", async (t) => {
  const { dir, boot } = await fixture(t);
  const file = join(dir, "broken.json");
  await writeFile(file, "{");
  await assert.rejects(boot("broken"), /Invalid JSON/);
  await assert.rejects(boot("broken"), /Invalid JSON/);
  assert.equal(await readFile(file, "utf8"), "{");
});

test("file-backed worlds exclude a second writer until shutdown, even on another port", async t => {
  const { dir, boot } = await fixture(t);
  const owner = await boot("owner");
  const player = await login(owner.port);
  await assert.rejects(boot("owner"), /already in use/);
  const busy = new FileStore(dir, "busy");
  await assert.rejects(startServer({ worldId: "busy", store: busy, port: owner.port }), { code: "EADDRINUSE" });
  await boot("busy"); // Failed listen released its reservation.
  await owner.close();
  const next = await boot("owner");
  assert.equal((await login(next.port, player.token)).playerId, player.playerId);
});

test("a different process cannot acquire the save, and abrupt exit releases the OS reservation", {
  skip: process.platform !== "win32" && process.platform !== "linux",
  timeout: 10000,
}, async t => {
  const { dir, boot } = await fixture(t);
  const probe = () => promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("./fixtures/claim-save.js", import.meta.url)), dir,
  ], { windowsHide: true, timeout: 4000 });
  const owner = await boot("owner");
  await assert.rejects(probe(), /already in use/);
  await owner.close();
  await probe();
  await boot("owner");
});

test("shutdown drains a slow checkpoint, performs one final save and reports failure",
  { timeout: 5000 }, async () => {
    const writes: number[] = [];
    let locked = false;
    let release!: () => void;
    const blocker = new Promise<void>(resolve => { release = resolve; });
    const store = {
      async acquire() {
        locked = true;
        return async () => { locked = false; };
      },
      async load() { return null; },
      async save(record: WorldSave) {
        assert.ok(locked);
        writes.push(record.tick);
        if (writes.length === 1) return blocker;
        throw new Error("Disk full");
      },
    };
    const server = await startServer({ worldId: "slow", store, port: 0, saveEveryTicks: 1 });
    try {
      await waitUntil(() => server.snapshot().tick >= 3);
      const stopping = server.close();
      assert.equal(server.close(), stopping);
      assert.deepEqual(writes, [1]);
      assert.ok(locked);
      release();
      await assert.rejects(stopping, /Disk full/);
      assert.equal(locked, false);
      assert.deepEqual(writes, [1, server.snapshot().tick]);
    } finally {
      release();
      await server.close().catch(() => {});
    }
  });

async function act(socket: WebSocket, seq: number, name: string, target?: string) {
  socket.send(JSON.stringify({ type: "act", seq, name, target }));
  for (;;) {
    const reply = await receive(socket);
    if (reply.type === "state") continue;
    assert.equal(reply.type, "result");
    assert.equal(reply.seq, seq);
    return reply;
  }
}

test("island sessions share resources, keep private needs and resume the same cooldown after reboot",
  { timeout: 10000 }, async (t) => {
    const { boot } = await fixture(t);
    const server = await boot("coast", island);
    const a = await login(server.port);
    const b = await login(server.port);
    assert.equal(a.snapshot.game?.id, "island");
    assert.equal(a.self?.berries, 0);
    const harvested = await act(a.socket, 1, "gather", "bush");
    assert.equal(harvested.code, "ok");
    assert.equal((await act(a.socket, 1, "eat")).code, "stale_action");
    assert.equal((await act(b.socket, 1, "gather", "bush")).code, "depleted");
    assert.equal((await act(b.socket, 2, "drink", "spring")).code, "too_far");
    const [aView, bView] = await Promise.all([receive(a.socket), receive(b.socket)]);
    for (const frame of [aView, bView]) {
      assert.equal(frame.type, "state");
      assert.ok(!JSON.stringify(frame.snapshot).includes("berries"));
      const state = frame.snapshot.game?.state as { nodes: { id: string; readyAt: number }[] };
      assert.equal(state.nodes.find(n => n.id === "bush")?.readyAt, harvested.tick + 100);
    }
    assert.equal(aView.type === "state" && aView.self?.berries, 1);
    assert.equal(bView.type === "state" && bView.self?.berries, 0);
    await server.close();

    const checkpoint = await server.store.load();
    await assert.rejects(boot("coast"), /Incompatible/);
    assert.deepEqual(await server.store.load(), checkpoint);
    const restored = await boot("coast", island);
    const back = await login(restored.port, a.token);
    assert.equal(back.playerId, a.playerId);
    assert.equal(back.self?.berries, 1);
    assert.equal((await act(back.socket, 1, "gather", "bush")).code, "depleted");
    assert.equal((await act(back.socket, 2, "eat")).code, "ok");
    const after = await receive(back.socket);
    assert.equal(after.type, "state");
    assert.equal(after.self?.berries, 0);
    assert.ok(after.self.hunger > back.self.hunger);
  });

test("empty worlds remain usable and reject game actions or accidental conversions", async (t) => {
  const { boot } = await fixture(t);
  const server = await boot("plain");
  const { socket } = await login(server.port);
  assert.equal((await act(socket, 1, "eat")).code, "no_game");
  await server.close();
  await assert.rejects(boot("plain", island), /Incompatible/);
  assert.equal((await server.store.load())?.version, 1);
});

test("downtime advances shared resources and counts a lit dawn once, without draining offline players", async t => {
  const { dir, boot } = await fixture(t);
  const world = new World("dawn", undefined, island);
  const { playerId, token } = world.connect();
  assert.throws(() => world.advanceEmpty(1), /online/);
  assert.equal(world.act(playerId, { seq: 1, name: "gather", target: "bush" }).code, "ok");
  for (let i = 1; i <= 20; i++) {
    world.move(playerId, { seq: i, x: i > 10 ? 1 : 0, y: i > 10 ? 0 : 1 });
    world.step();
    if (i === 10) {
      for (const seq of [2, 3]) {
        assert.equal(world.act(playerId, { seq, name: "gather", target: "driftwood" }).code, "ok");
      }
    }
  }
  for (const seq of [4, 5]) {
    assert.equal(world.act(playerId, { seq, name: "fuel", target: "camp" }).code, "ok");
  }
  const before = world.personal(playerId);
  const record = world.save();
  assert.equal(record.version, 2);
  const store = new FileStore(dir, "dawn");
  await store.save({ ...record, savedAtMs: 0 });
  const now = () => (1200 - record.tick) * 50 + 49;
  const resumed = await boot("dawn", island, now);
  const shared = resumed.snapshot();
  assert.equal(shared.tick, 1200);
  assert.equal(shared.players.length, 0);
  world.disconnect(playerId);
  while (world.snapshot().tick < 1200) world.step();
  assert.deepEqual(shared, world.snapshot());
  assert.equal((shared.game?.state as {camp: {dawns: number}}).camp.dawns, 1);
  await resumed.close();
  const reboot = await boot("dawn", island, now);
  assert.deepEqual(reboot.snapshot(), resumed.snapshot());
  assert.deepEqual((await login(reboot.port, token)).self, before);
});

test("legacy saves pause, clock rollback cannot replay time, and long catch-up is capped at 24 hours", async t => {
  const { dir, boot } = await fixture(t);
  const store = new FileStore(dir, "time");
  await store.save(new World("time", undefined, island).save());
  let now = 10_000;
  const resume = async (expected: number) => {
    const server = await boot("time", island, () => now);
    assert.equal(server.snapshot().tick, expected);
    await server.close();
    return server.snapshot().tick;
  };
  let tick = await resume(0);
  now = 0;
  tick = await resume(tick);
  now = 10_050;
  tick = await resume(tick + 1);
  now += 48 * 60 * 60 * 1000;
  tick = await resume(tick + 1_728_000);
  await resume(tick);
});
