import assert from "node:assert/strict";
import { on } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { island } from "../game/island.js";
import type { IslandEntity } from "../game/objects.js";
import type { WildlifeView } from "../game/wildlife.js";
import type { Snapshot } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";

interface IslandState {
  nodes: { id: string; remaining: number; readyAt: number | null }[];
  camp: { litUntil: number | null; dawns: number };
  shelter: { built: number; required: number; water: number; capacity: number };
  garden: { stage: "empty" | "seed" | "growing" | "ripe"; remaining: number };
  crabs: { exposed: boolean; remaining: number; animals: { x: number; y: number }[] };
  pot: { stage: "empty" | "cooking" | "ready"; remaining: number; readyAt: number | null; expiresAt: number | null };
}

type Identity = { token: string; playerId: string };
type View = {
  snapshot: Snapshot;
  self: { berries: number; wood: number; crab: number; hunger: number; thirst: number; warmth: number; terrain: string };
};
type Reply = ({ type: "welcome" } & Identity & View) | ({ type: "state" } & View)
  | { type: "result"; seq: number; code: string; tick: number } | { type: "error"; code: string };
type Client = Awaited<ReturnType<typeof joinIsland>>;
type Team = [Client, Client];
const signal = AbortSignal.timeout(90_000);

function shared(view: Snapshot): IslandState {
  assert.equal(view.game?.id, "island");
  return view.game.state as IslandState;
}

function bush(view: Snapshot) {
  return shared(view).nodes.find(node => node.id === "bush")!;
}

async function joinIsland(port: number, previous?: Identity) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  async function read(): Promise<Reply> {
    const { done, value } = await messages.next();
    assert(!done, "连接提前断开");
    const reply: Reply = JSON.parse(value[0].data);
    if (reply.type === "welcome" || reply.type === "state") {
      const privateKeys = /"(self|berries|wood|crab|hunger|thirst|warmth|terrain|health|deaths|token|tokenHash)":/;
      assert(!privateKeys.test(JSON.stringify(reply.snapshot)), "公开状态含私密数据");
      assert(Number.isFinite(reply.self.warmth) && typeof reply.self.terrain === "string", "缺少体温或地形");
    }
    return reply;
  }
  const send = (message: object) => socket.send(JSON.stringify(message));
  socket.onopen = () => send({ type: "join", worldId: "verify", gameId: "island", token: previous?.token });
  const hello = await read();
  assert(hello.type === "welcome" && hello.token && hello.snapshot.game?.id === "island", "加入荒岛失败");
  if (previous) assert(hello.token === previous.token && hello.playerId === previous.playerId, "重连身份发生变化");
  const position = (view: Snapshot) => view.players.find(p => p.id === hello.playerId)!;
  let { x, y } = position(hello.snapshot);
  let seq = 0;

  // An idle observer can have older frames queued while their partner acts.
  async function state(afterTick = -1) {
    for (;;) {
      const frame = await read();
      assert.equal(frame.type, "state");
      if (frame.snapshot.tick > afterTick) return frame;
    }
  }
  async function act(name: string, target?: string, item?: string) {
    send({ type: "act", seq: ++seq, name, target, item });
    let result = await read();
    while (result.type === "state") result = await read();
    assert.equal(result.type, "result");
    assert.equal(result.seq, seq);
    return result;
  }
  async function perform(name: string, target?: string, item?: string) {
    const result = await act(name, target, item);
    assert.equal(result.code, "ok", `操作 ${name} ${target ?? ""} 未成功，收到 ${result.code}`);
    return result.tick;
  }
  async function walkTo(goalX: number, goalY = 400) {
    while (x !== goalX || y !== goalY) {
      const fromX = x, fromY = y;
      send({ type: "move", seq: ++seq, x: Math.sign(goalX - x), y: x === goalX ? Math.sign(goalY - y) : 0 });
      do { ({ x, y } = position((await state()).snapshot)); } while (x === fromX && y === fromY);
    }
  }
  async function toward(goalX: number, goalY: number) {
    const steps = [];
    while (x !== goalX || y !== goalY) {
      const fromX = x, fromY = y;
      send({ type: "toward", seq: ++seq, x: goalX, y: goalY });
      do { ({ x, y } = position((await state()).snapshot)); } while (x === fromX && y === fromY);
      steps.push({ x, y });
      assert(steps.length <= 24, "绕行未能到达终点");
    }
    return steps;
  }
  return { ...hello, socket, state, act, perform, walkTo, toward, startX: x };
}

async function race([one, two]: Team, target: "bush" | "garden") {
  const [first, second] = await Promise.all([one.act("gather", target), two.act("gather", target)]);
  const [winner, loser] = first.code === "ok" ? [one, two] : [two, one];
  const [win, loss] = first.code === "ok" ? [first, second] : [second, first];
  assert.equal(win.code, "ok");
  assert.equal(loss.code, target === "bush" ? "depleted" : "not_ripe");
  return { winner, loser, tick: win.tick };
}

async function deliverWood([a, b]: Team, target: "camp" | "shelter") {
  async function deliver(client: Client) {
    await client.walkTo(400, 450);
    await client.perform("gather", "driftwood");
    assert.equal((await client.state()).self.wood, 1);
    if (target === "camp") {
      await client.walkTo(450, 450);
      return client.perform("fuel", target);
    }
    await client.walkTo(510, 425);
    return client.perform("build", target);
  }
  const lastTick = Math.max(...await Promise.all([deliver(a), deliver(b)]));
  async function inspect(client: Client) {
    const view = await client.state(lastTick);
    assert.equal(view.self.wood, 0);
    return shared(view.snapshot);
  }
  return Promise.all([inspect(a), inspect(b)]);
}

const root = resolve(tmpdir());
const dir = await mkdtemp(join(root, "island-verify-"));
let clock = Date.now();
let server: Awaited<ReturnType<typeof startServer>> | undefined;

async function boot(secondsOffline = 0) {
  await server?.close();
  const savedTick = server?.snapshot().tick ?? 0;
  const elapsedMs = Math.round(secondsOffline * 1000);
  clock += elapsedMs;
  server = await startServer({
    worldId: "verify", store: new FileStore(dir, "verify"), scenario: island, port: 0, now: () => clock,
  });
  assert.equal(server.snapshot().tick, savedTick + Math.floor(elapsedMs / 50), "停机补算帧数不符");
  return server;
}

async function reunite([a, b]: Team, secondsOffline: number): Promise<Team> {
  const { port } = await boot(secondsOffline);
  return Promise.all([joinIsland(port, a), joinIsland(port, b)]);
}

async function survive(): Promise<Team> {
  const live = await boot();
  const pair = await Promise.all([joinIsland(live.port), joinIsland(live.port)]);
  const { winner: a, loser: b, tick } = await race(pair, "bush");
  const [owned, empty] = await Promise.all([a.state(), b.state()]);
  assert(owned.self.berries === 1 && empty.self.berries === 0 && a.playerId !== b.playerId);
  for (const { snapshot } of [owned, empty]) {
    assert.equal(snapshot.players.length, 2);
    assert.equal(bush(snapshot).readyAt, tick + 100);
  }
  console.log("两人同时采集，A 抢到唯一的浆果，B 看到资源耗尽。个人背包相互隔离。");

  await a.perform("eat");
  const fed = await a.state();
  assert(fed.self.berries === 0 && fed.self.hunger > owned.self.hunger);
  await a.walkTo(450);
  await a.perform("drink", "spring");
  const hydrated = await a.state();
  assert(hydrated.self.thirst > fed.self.thirst);
  console.log("A 吃下浆果，向右走到泉眼喝水。饱食度 %d，水分 %d。", hydrated.self.hunger, hydrated.self.thirst);

  a.socket.close();
  b.socket.close();
  while (live.snapshot().players.length) await delay(20, undefined, { signal });
  const idle = live.snapshot();
  assert.equal(bush(idle).remaining, 0);
  while (live.snapshot().tick < idle.tick + 100) await delay(40, undefined, { signal });
  const grown = live.snapshot();
  assert(grown.players.length === 0 && bush(grown).remaining === 1 && bush(grown).readyAt === null);
  console.log("无人在线，世界从第 %d 帧推进到第 %d 帧，浆果已再生。", idle.tick, grown.tick);

  const { port } = await boot();
  const back = await joinIsland(port, a);
  assert(back.startX === 450 && back.self.hunger > owned.self.hunger && back.self.thirst > owned.self.thirst);
  await back.walkTo(400);
  await back.perform("gather", "bush");
  assert.equal((await back.state()).self.berries, 1);
  console.log("重启后 A 恢复原身份、位置和生存状态，走回果丛再次采集。");
  return [back, await joinIsland(port, b)];
}

async function settle(team: Team): Promise<Team> {
  const [first, second] = await deliverWood(team, "camp");
  const lit = first.camp;
  assert.deepEqual(second.camp, lit);
  assert(lit.litUntil && lit.litUntil > 1200 && lit.dawns === 0);
  const morning = await reunite(team, 60);
  assert.deepEqual(shared(morning[1].snapshot).camp, { ...lit, dawns: 1 });
  console.log("两人各添一份柴。模拟停机 60 秒后，B 看到营火仍在燃烧，守过了第一次黎明。");

  for (const view of await deliverWood(morning, "shelter")) assert.equal(view.shelter.built, 2);
  const builders = await reunite(morning, 5);
  for (const client of builders) assert.equal(shared(client.snapshot).shelter.built, 2);
  console.log("避雨棚建好一半。模拟停机 5 秒后，进度保留，两人继续拾柴。");
  for (const { shelter } of await deliverWood(builders, "shelter")) {
    assert(shelter.built === 4 && shelter.required === 4);
  }

  const [a, b] = builders;
  assert(a.self.berries === 1 && b.self.berries === 0);
  await a.walkTo(335, 425);
  const plantedAt = await a.perform("plant", "garden");
  for (const view of await Promise.all([a.state(plantedAt), b.state(plantedAt)])) {
    assert.equal(view.self.berries, 0);
    assert.equal(shared(view.snapshot).garden.stage, "seed");
  }
  console.log("避雨棚完工，两人各交了两份木柴。A 用保留的浆果播种，B 也看到了种子。");
  return builders;
}

async function harvest(team: Team) {
  const [a, b] = await reunite(team, 120);
  for (const client of [a, b]) {
    const { shelter, garden } = shared(client.snapshot);
    assert(shelter.built === 4 && shelter.water === 4 && shelter.capacity === 4);
    assert(garden.stage === "ripe" && garden.remaining === 3);
  }
  console.log("模拟停机 120 秒后，避雨棚积满了 4 份雨水，种下的浆果结出 3 颗果实。");
  const thirsty = b.self.thirst < 100 ? b : await b.state(b.snapshot.tick + 39);
  await b.perform("drink", "shelter");
  const hydrated = await b.state();
  assert(hydrated.self.thirst > thirsty.self.thirst && shared(hydrated.snapshot).shelter.water === 3);
  await b.walkTo(335, 425);
  await Promise.all([a.perform("gather", "garden"), b.perform("gather", "garden")]);
  const { winner, loser, tick } = await race([a, b], "garden");
  const [won, lost] = await Promise.all([winner.state(tick), loser.state(tick)]);
  assert(won.self.berries === 2 && lost.self.berries === 1);
  console.log("B 喝到雨水，和 A 各采一颗果实。两人争最后一颗，只有一人成功。");

  const restored = await reunite([a, b], 0);
  for (const client of restored) {
    assert.equal(client.self.berries, client.playerId === winner.playerId ? 2 : 1);
    const { garden, shelter } = shared(client.snapshot);
    assert(garden.stage === "empty" && garden.remaining === 0 && shelter.water === 3);
  }
  console.log("再次重启后，两人的背包、已采空的果园和剩余的 3 份雨水都已保留。");
  return restored;
}

async function crabSoup(team: Team) {
  await team[0].walkTo(335, 415);
  await team[0].walkTo(220, 415);
  const tick = (await team[0].state()).snapshot.tick;
  const untilLowTide = (520 - tick % 600 + 600) % 600;
  const [a, b] = await reunite(team, untilLowTide / 20);
  assert(a.startX === 220 && a.self.terrain === "land");
  const { crabs, camp } = shared(a.snapshot);
  assert(crabs.exposed && crabs.remaining === 3 && crabs.animals.length === 3 && camp.litUntil === null);
  assert(a.self.crab === 0 && b.self.crab === 0);
  const caught = await a.perform("gather", "crabs");
  const [owner, observer] = await Promise.all([a.state(caught), b.state(caught)]);
  assert(owner.self.crab === 1 && observer.self.crab === 0);
  for (const view of [owner, observer]) assert.equal(shared(view.snapshot).crabs.remaining, 2);
  console.log("退潮后 A 沿西岸捉到一只蟹。两人都看到滩上剩两只，只有 A 的背包增加了。");

  await deliverWood([a, b], "camp");
  const started = await a.perform("cook", "camp");
  const cooking = await a.state(started);
  const { pot } = shared(cooking.snapshot);
  assert(cooking.self.crab === 0 && pot.stage === "cooking" && pot.readyAt === started + 160);
  const [chef, diner] = await reunite([a, b], 10);
  const soup = shared(diner.snapshot).pot;
  assert(soup.stage === "ready" && soup.remaining === 2 && soup.expiresAt === pot.readyAt + 1200);
  const served = await diner.perform("serve", "camp");
  const [seen, fed] = await Promise.all([chef.state(served), diner.state(served)]);
  assert(fed.self.hunger > diner.self.hunger);
  for (const view of [seen, fed]) assert.equal(shared(view.snapshot).pot.remaining, 1);
  console.log("两人回营生火，A 煮蟹汤。模拟停机 10 秒后，B 喝下一份，饱食度增加，锅里还剩一份。");

  const rested = await reunite([chef, diner], 60);
  for (const client of rested) {
    const expired = shared(client.snapshot).pot;
    assert(expired.stage === "empty" && expired.remaining === 0);
  }
  console.log("再模拟停机 60 秒，剩汤已变质，重启后两人都看到空锅。");
  return rested;
}

async function stockpile([a, b]: Team): Promise<Team> {
  const entity = (view: Snapshot) =>
    view.entities?.find(e => e.kind === "drop" || e.kind === "chest") as IslandEntity | undefined;
  await Promise.all([a.walkTo(400, 450), b.walkTo(400, 450)]);
  await Promise.all([a.perform("gather", "driftwood"), b.perform("gather", "driftwood")]);
  const dropped = await b.perform("drop", undefined, "wood");
  const gift = entity((await a.state(dropped)).snapshot);
  assert(gift?.kind === "drop" && gift.item === "wood");
  await a.perform("pickup", gift.id);
  await a.walkTo(400, 485);
  const built = await a.perform("build", "chest");
  const chest = entity((await b.state(built)).snapshot);
  assert(chest?.kind === "chest" && !("contents" in chest) && chest.used === 0);
  const deposited = await a.perform("deposit", chest.id, "berries");
  assert.equal(entity((await a.state(deposited)).snapshot)?.id, chest.id);
  console.log("B 放下木柴，A 拾起后到空地建箱并存入一颗浆果。B 能看到木箱，走近前看不到内容。");

  const [builder, visitor] = await reunite([a, b], 60);
  const saved = entity(builder.snapshot);
  assert(saved?.kind === "chest" && saved.id === chest.id && saved.used === 1);
  assert.deepEqual(saved.contents, [{ item: "berries", count: 1 }]);
  const around = await visitor.toward(400, 500);
  assert(around.some(p => Math.abs(p.x - 400) >= 8));
  assert(around.every(p => Math.abs(p.x - 400) >= 8 || Math.abs(p.y - 485) >= 8));
  const taken = await visitor.perform("withdraw", chest.id, "berries");
  assert.equal((await visitor.state(taken)).self.berries, visitor.self.berries + 1);
  assert.equal((await builder.act("withdraw", chest.id, "berries")).code, "no_item");
  const dismantled = await visitor.perform("dismantle", chest.id);
  const end = await visitor.state(dismantled);
  assert.equal(end.self.wood, 2);
  assert.equal(entity(end.snapshot), undefined);
  const back = await visitor.toward(400, 450);
  assert(back.every(p => p.x === 400) && back.some(p => p.y === 485));
  console.log("重启后 B 绕到箱后取走浆果，A 无法重复领取。B 拆箱收回两份木柴，沿直线走回浮木堆。");
  return [builder, visitor];
}

async function forage([a, b]: Team) {
  const habitat = (snapshot: Snapshot) => {
    const rows = snapshot.entities?.filter((e): e is WildlifeView =>
      e.kind === "rabbit" || e.kind === "warren" || e.kind === "thicket") ?? [];
    const home = rows.find(e => e.kind === "warren");
    const patches = rows.filter(e => e.kind === "thicket");
    assert(home && patches.length === 3);
    return { home, fruit: patches.reduce((sum, p) => sum + p.remaining, 0),
      eating: rows.some(e => e.kind === "rabbit" && e.activity === "eat") };
  };
  await Promise.all([a.walkTo(335, 340), b.walkTo(415, 370)]);
  // Regrowth finishes before dawn. Stop well before the animals reach the bushes.
  const tick = server!.snapshot().tick;
  const [picker, helper] = await reunite([a, b], (1200 - tick % 1200 + 10) / 20);
  const initial = habitat(picker.snapshot);
  const gathered = await picker.perform("gather", "patch1");
  const fed = await helper.perform("feed", "warren");
  for (const client of [picker, helper]) {
    const view = await client.state(Math.max(gathered, fed));
    const current = habitat(view.snapshot);
    assert.equal(current.fruit, initial.fruit - 1);
    assert.equal(current.home.remaining, 1);
    assert.equal(view.self.berries, client.self.berries + (client === picker ? 1 : -1));
  }
  console.log("北部野果被 A 摘下一颗，B 给兔窝添粮，两人看到的野果和存粮相同。");
  const camp = await reunite([picker, helper], 16);
  const eaten = habitat(camp[1].snapshot);
  assert(eaten.fruit < initial.fruit - 1 && eaten.home.remaining === 1);
  assert(eaten.eating);
  const resting = await reunite(camp, 16);
  assert.deepEqual(habitat(resting[0].snapshot), habitat(resting[1].snapshot));
  const { home } = habitat(resting[1].snapshot);
  console.log(`停机期间野兔自行取食并回巢。当前兔群 ${home.population} 只，幼兔 ${home.young} 只，存粮 ${home.remaining} 份。`);
}

try {
  console.log("启动临时荒岛，用两名玩家验证采集、守夜、建棚、种植和赶海煮汤。");
  const survivors = await survive();
  const builders = await settle(survivors);
  const gardeners = await harvest(builders);
  const cooks = await crabSoup(gardeners);
  const partners = await stockpile(cooks);
  await forage(partners);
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
