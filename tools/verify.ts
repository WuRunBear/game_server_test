import assert from "node:assert/strict";
import { on } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { island } from "../game/island.js";
import type { Snapshot } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";

type View = { snapshot: Snapshot; self: { berries: number; hunger: number; thirst: number } };
type Reply = ({ type: "welcome"; token: string; playerId: string } & View) | ({ type: "state" } & View)
  | { type: "result"; seq: number; code: string; tick: number } | { type: "error"; code: string };
const signal = AbortSignal.timeout(25_000);

function camp(view: Snapshot) {
  return (view.game?.state as { camp: { litUntil: number | null; dawns: number } }).camp;
}

function bush(view: Snapshot) {
  const state = view.game?.state as { nodes: { id: string; remaining: number; readyAt: number | null }[] };
  return state.nodes.find(node => node.id === "bush")!;
}

async function joinIsland(port: number, token?: string) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  async function read(): Promise<Reply> {
    const { done, value } = await messages.next();
    assert(!done, "连接提前断开");
    return JSON.parse(value[0].data);
  }
  const send = (message: object) => socket.send(JSON.stringify(message));
  socket.onopen = () => send({ type: "join", worldId: "verify", gameId: "island", token });
  const hello = await read();
  assert(hello.type === "welcome" && hello.token && hello.snapshot.game?.id === "island", "加入荒岛失败");
  const position = (view: Snapshot) => view.players.find(p => p.id === hello.playerId)!;
  let { x, y } = position(hello.snapshot);
  let seq = 0;
  async function state() {
    const frame = await read();
    assert.equal(frame.type, "state");
    return frame;
  }
  async function act(name: string, target?: string) {
    send({ type: "act", seq: ++seq, name, target });
    let result = await read();
    while (result.type === "state") result = await read();
    assert.equal(result.type, "result");
    assert.equal(result.seq, seq);
    return result;
  }
  async function walkTo(goalX: number, goalY = 400) {
    while (x !== goalX || y !== goalY) {
      const fromX = x, fromY = y;
      send({ type: "move", seq: ++seq, x: Math.sign(goalX - x), y: x === goalX ? Math.sign(goalY - y) : 0 });
      do { ({ x, y } = position((await state()).snapshot)); } while (x === fromX && y === fromY);
    }
  }
  return { ...hello, socket, state, act, walkTo, startX: x };
}

const root = resolve(tmpdir());
const dir = await mkdtemp(join(root, "island-verify-"));
let clock = Date.now();
const boot = () => startServer({
  worldId: "verify", store: new FileStore(dir, "verify"), scenario: island, port: 0, now: () => clock,
});
let server: Awaited<ReturnType<typeof boot>> | undefined;
try {
  server = await boot();
  const [one, two] = await Promise.all([joinIsland(server.port), joinIsland(server.port)]);
  const [first, second] = await Promise.all([one.act("gather", "bush"), two.act("gather", "bush")]);
  // Whichever request reached the server first is player A.
  const [a, b] = first.code === "ok" ? [one, two] : [two, one];
  const [win, loss] = first.code === "ok" ? [first, second] : [second, first];
  assert.equal(win.code, "ok");
  assert.equal(loss.code, "depleted");
  const [owned, empty] = await Promise.all([a.state(), b.state()]);
  assert(owned.self.berries === 1 && empty.self.berries === 0 && a.playerId !== b.playerId);
  for (const { snapshot } of [owned, empty]) {
    assert.equal(snapshot.players.length, 2);
    assert.equal(bush(snapshot).readyAt, win.tick + 100);
    assert(!/"(berries|hunger|thirst|token|tokenHash)":/.test(JSON.stringify(snapshot)), "公开状态含私密数据");
  }
  console.log("两人同时采集，A 抢到唯一的浆果，B 看到资源耗尽。个人背包相互隔离。");

  assert.equal((await a.act("eat")).code, "ok");
  const fed = await a.state();
  assert(fed.self.berries === 0 && fed.self.hunger > owned.self.hunger);
  await a.walkTo(450);
  assert.equal((await a.act("drink", "spring")).code, "ok");
  const hydrated = await a.state();
  assert(hydrated.self.thirst > fed.self.thirst);
  console.log("A 吃下浆果，向右走到泉眼喝水。饱食度 %d，水分 %d。", hydrated.self.hunger, hydrated.self.thirst);

  a.socket.close();
  b.socket.close();
  while (server.snapshot().players.length) await delay(20, undefined, { signal });
  const idle = server.snapshot();
  assert.equal(bush(idle).remaining, 0);
  while (server.snapshot().tick < idle.tick + 100) await delay(40, undefined, { signal });
  const grown = server.snapshot();
  assert(grown.players.length === 0 && bush(grown).remaining === 1 && bush(grown).readyAt === null);
  console.log("无人在线，世界从第 %d 帧推进到第 %d 帧，浆果已再生。", idle.tick, grown.tick);

  await server.close();
  const savedTick = server.snapshot().tick;
  server = await boot();
  const back = await joinIsland(server.port, a.token);
  assert(back.token === a.token && back.playerId === a.playerId && back.snapshot.tick >= savedTick);
  assert(back.startX === 450 && back.self.hunger > owned.self.hunger && back.self.thirst > owned.self.thirst);
  await back.walkTo(400);
  assert.equal((await back.act("gather", "bush")).code, "ok");
  assert.equal((await back.state()).self.berries, 1);
  console.log("重启后 A 恢复原身份、位置和生存状态，走回果丛再次采集。");

  const partner = await joinIsland(server.port, b.token);
  assert.equal(partner.playerId, b.playerId);
  await Promise.all([back, partner].map(async client => {
    await client.walkTo(400, 450);
    assert.equal((await client.act("gather", "driftwood")).code, "ok");
    await client.walkTo(450, 450);
    assert.equal((await client.act("fuel", "camp")).code, "ok");
  }));
  const lit = camp(server.snapshot());
  assert(lit.litUntil && lit.litUntil > 1200 && lit.dawns === 0);
  await server.close();
  clock += 60_000;
  server = await boot();
  const morning = await joinIsland(server.port, b.token);
  assert.deepEqual(camp(morning.snapshot), { ...lit, dawns: 1 });
  console.log("两人各添一份柴。模拟停机 60 秒后，B 看到营火仍在燃烧，守过了第一次黎明。");
} catch (error) {
  console.error("荒岛验收失败。", signal.aborted ? "等待超时" : error instanceof assert.AssertionError ? error.message : "服务或通信异常");
  process.exitCode = 1;
} finally {
  try { await server?.close(); } finally {
    assert.equal(dirname(resolve(dir)), root);
    await rm(dir, { recursive: true, force: true });
  }
}
if (!process.exitCode) console.log("荒岛验收通过。");
