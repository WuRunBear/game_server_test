import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Snapshot, WorldSave } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";

type Welcome = { type: "welcome"; playerId: string; token: string; snapshot: Snapshot };
type Reply = Welcome | { type: "error"; code: string } | { type: "state"; snapshot: Snapshot };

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
    async boot(worldId: string) {
      const store = new FileStore(dir, worldId);
      const server = await startServer({ store, worldId, port: 0, saveEveryTicks: 2 });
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
  assert.equal(await readFile(file, "utf8"), "{");
});

test("shutdown drains a slow checkpoint, performs one final save and reports failure",
  { timeout: 5000 }, async () => {
    const writes: number[] = [];
    let release!: () => void;
    const blocker = new Promise<void>(resolve => { release = resolve; });
    const store = {
      async load() { return null; },
      async save(record: WorldSave) {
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
      release();
      await assert.rejects(stopping, /Disk full/);
      assert.deepEqual(writes, [1, server.snapshot().tick]);
    } finally {
      release();
      await server.close().catch(() => {});
    }
  });
