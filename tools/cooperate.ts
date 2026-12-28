import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { on } from "node:events";
import { CYCLE } from "../game/environment.js";
import { TICK_MS, type EntityView, type Store, type WorldSave } from "../src/contracts.js";
import { startOutpost } from "../src/outpost-server.js";

type Identity = { playerId: string; token: string };
type View = {
  snapshot: { players: { id: string }[]; entities: (EntityView & { grass?: number; last?: string })[] };
  self: { cellId: string; cooperation?: { status: string; rangerTarget?: string }; lastCooperation?: { result: string } };
};
type Replies = {
  welcome: View & Identity;
  state: View;
  result: { seq: number; code: string };
  controlled: { actor: string };
  decision: { id: string; view: { day: number; offer: { target: string; previous: string | null };
    options: { id: string; grass: number }[] } };
  decision_result: { id: string; code: string };
};

const worldId = "outpost", actor = "ranger-1";
const key = randomBytes(32).toString("hex");
const signal = AbortSignal.timeout(10_000);

function connect(port: number, hello: object) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  const send = (message: object) => socket.send(JSON.stringify(message));
  socket.onopen = () => send(hello);
  async function read<T extends keyof Replies>(type: T): Promise<Replies[T]> {
    for (;;) {
      const { done, value } = await messages.next();
      assert(!done, "连接提前断开");
      const reply = JSON.parse(value[0].data);
      if (type === "result" && reply.type === "state") continue;
      assert.equal(reply.type, type);
      return reply;
    }
  }
  return { send, read };
}

// 控制器只在收到决策请求时回答，居民的行动和进度由世界维护。
async function controlRanger(port: number) {
  const { send, read } = connect(port, { type: "control", actor, worldId, key });
  assert.equal((await read("controlled")).actor, actor);
  return async () => {
    const { id, view } = await read("decision");
    assert.equal(view.day, 0);
    assert.equal(view.offer.target, "h528");
    assert.equal(view.offer.previous, null);
    const east = view.options.find(option => option.id === "h529");
    assert(east && east.grass > 0);
    send({ type: "decide", id, answer: { action: "clear", target: east.id } });
    const result = await read("decision_result");
    assert.equal(result.id, id);
    assert.equal(result.code, "accepted");
    console.log("巡林员收到提议后选择东侧 h529，服务端已采纳计划。");
  };
}

// AI 玩家使用普通玩家协议，根据自己的视野和私有状态主动提议、履约。
async function play(port: number) {
  const { send, read } = connect(port, { type: "join", worldId, gameId: "outpost" });
  const { playerId, token, snapshot, self } = await read("welcome");
  assert(token && playerId);
  assert.deepEqual(snapshot.players.map(p => p.id), [playerId]);
  assert.equal(self.cellId, "h528");
  const target = self.cellId;
  async function act(seq: number, name: string) {
    send({ type: "act", seq, name, target });
    const result = await read("result");
    assert.equal(result.seq, seq);
    assert.equal(result.code, "ok");
  }
  console.log("AI 玩家主动提议清理脚下的 h528。巡林员常驻世界，不占玩家名额。");
  await act(1, "offer");
  let state = await read("state");
  while (state.self.cooperation?.status !== "accepted") state = await read("state");
  assert.equal(state.self.cooperation.rangerTarget, "h529");
  await act(2, "clear");
  const kept = await read("state");
  assert.equal(kept.self.cooperation?.status, "kept");
  assert.equal(kept.snapshot.entities.find(e => e.id === target)?.grass, 0);
  assert(kept.snapshot.entities.some(e => e.id === "h529" && e.grass! > 0));
  console.log("玩家确认分工后已清理 h528。h529 还有草，现在关闭服务和两个客户端。");
  return { playerId, token };
}

let now = Date.now(), saved: WorldSave | null = null;
const store: Store = {
  async load() { return structuredClone(saved); },
  async save(record) { saved = structuredClone(record); },
};

async function run<T>(tick: number, visit: (port: number) => Promise<T>) {
  const skipped = tick - (saved?.tick ?? 0);
  assert(skipped >= 0);
  now += skipped * TICK_MS;
  const server = await startOutpost({ worldId, store, port: 0, now: () => now }, { mode: "event", key });
  try {
    assert.equal(server.snapshot().tick, tick);
    return await visit(server.port);
  } finally {
    await server.close();
  }
}

function resume(tick: number, identity: Identity) {
  return run(tick, async port => {
    const { read } = connect(port, { type: "join", worldId, gameId: "outpost", token: identity.token });
    const player = await read("welcome");
    assert(player.playerId === identity.playerId && player.token === identity.token, "重连身份不符");
    return player;
  });
}

console.log("在内存中启动临时前哨站。两个客户端都使用固定策略，不调用模型。");
const player = await run(0, async port => {
  const decide = await controlRanger(port);
  const [identity] = await Promise.all([play(port), decide()]);
  return identity;
});
const { snapshot } = await resume(240, player);
const home = snapshot.entities.find(e => e.id === "h528");
const east = snapshot.entities.find(e => e.id === "h529");
const ranger = snapshot.entities.find(e => e.id === actor);
assert(home?.grass === 0 && east?.grass === 0);
assert(ranger?.last === "ok" && ranger.x === east.x && ranger.y === east.y);
console.log("停机补算至第 240 帧。仅玩家重连，看到巡林员已到 h529，两格草量均为 0。");
const dawn = await resume(CYCLE, player);
assert.equal(dawn.self.lastCooperation?.result, "kept");
console.log("次日黎明，玩家上次合作的记录为 kept（已履约）。合作验收通过。");
