import assert from "node:assert/strict";
import { on } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { island } from "../game/island.js";
import type { Action, EntityView, Snapshot } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";

type Identity = { playerId: string; token: string };
type Scene = Omit<Snapshot, "entities"> & { onlineCount: number; entities: (EntityView & { young?: boolean })[] };
type View = { snapshot: Scene; self: { berries: number; wood: number } };
type Reply = ({ type: "welcome" } & Identity & View) | ({ type: "state" } & View)
  | { type: "result"; seq: number; tick: number; code: string } | { type: "error"; code: string };

const objects = (scene: Scene) => scene.entities.filter(e => e.kind === "drop" || e.kind === "chest");

async function connect(port: number, signal: AbortSignal, previous?: Identity) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  const send = (data: object) => socket.send(JSON.stringify(data));
  socket.onopen = () => send({ type: "join", token: previous?.token });
  async function read(): Promise<Reply> {
    const { done, value } = await messages.next();
    assert(!done, "Connection closed unexpectedly");
    const reply: Reply = JSON.parse(value[0].data);
    if ("snapshot" in reply) {
      assert(Array.isArray(reply.snapshot.entities));
      const privateKeys = /"(self|berries|wood|crab|hunger|thirst|warmth|health|token|tokenHash)":/;
      assert(!privateKeys.test(JSON.stringify(reply.snapshot)), "Private state leaked into the public snapshot");
    }
    return reply;
  }
  const hello = await read();
  assert.equal(hello.type, "welcome");
  if (previous) assert(hello.playerId === previous.playerId && hello.token === previous.token);
  const position = (s: Scene) => s.players.find(p => p.id === hello.playerId)!;
  let scene = hello.snapshot, seq = 0;
  async function state(after = -1) {
    for (;;) {
      const frame = await read();
      assert.equal(frame.type, "state");
      if (frame.snapshot.tick > after) return frame;
    }
  }
  async function act(action: Omit<Action, "seq">) {
    send({ type: "act", seq: ++seq, ...action });
    let reply = await read();
    while (reply.type === "state") reply = await read();
    assert.equal(reply.type, "result");
    assert.equal(reply.seq, seq);
    return reply;
  }
  async function walk(goalX: number, goalY = 400) {
    for (;;) {
      const { x, y } = position(scene);
      if (x === goalX && y === goalY) return scene;
      send({ type: "move", seq: ++seq, x: Math.sign(goalX - x), y: x === goalX ? Math.sign(goalY - y) : 0 });
      do { scene = (await state()).snapshot; } while (position(scene).x === x && position(scene).y === y);
    }
  }
  return { ...hello, state, act, walk };
}

async function fixture(t: TestContext) {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "island-entities-"));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let clock = Date.now();
  t.after(async () => {
    try { await server?.close(); } finally {
      assert.equal(dirname(resolve(dir)), root);
      await rm(dir, { recursive: true, force: true });
    }
  });
  return async (first?: Identity, second?: Identity, offlineMs = 0) => {
    await server?.close();
    clock += offlineMs;
    const worldId = "nearby";
    server = await startServer({ worldId, store: new FileStore(dir, worldId), scenario: island, port: 0, now: () => clock });
    return [await connect(server.port, t.signal, first), await connect(server.port, t.signal, second)] as const;
  };
}

test("drops respect each observer's radius and can be picked up exactly once across restarts",
  { timeout: 15000 }, async t => {
    const boot = await fixture(t);
    const [a, b] = await boot();
    assert.equal((await a.act({ name: "gather", target: "bush" })).code, "ok");
    assert.equal((await a.state()).self.berries, 1);
    const dropped = await a.act({ name: "drop", item: "berries" });
    assert.equal(dropped.code, "ok");
    const [owner, observer] = await Promise.all([a.state(dropped.tick), b.state(dropped.tick)]);
    assert(owner.self.berries === 0 && observer.self.berries === 0);
    const drop = owner.snapshot.entities.find(e => e.kind === "drop");
    assert(drop?.id);
    assert.deepEqual(drop, { id: drop.id, kind: "drop", item: "berries", x: 400, y: 400 });
    assert.deepEqual(objects(observer.snapshot), [drop]);
    assert.equal((await a.act({ name: "drop", item: "berries" })).code, "no_item");

    const pickup = { name: "pickup", target: drop.id };
    await b.walk(425);
    assert.equal((await b.act(pickup)).code, "too_far");
    const edge = await b.walk(560);
    for (const scene of [edge, (await a.state(edge.tick)).snapshot]) {
      assert.equal(scene.onlineCount, 2);
      assert.equal(scene.players.length, 2);
      assert.deepEqual(objects(scene), [drop]);
    }
    const outside = await b.walk(565);
    const local = (await a.state(outside.tick)).snapshot;
    assert.equal(local.onlineCount, 2);
    assert.deepEqual(local.players, [{ id: a.playerId, x: 400, y: 400 }]);
    assert.deepEqual(objects(local), [drop]);

    const [left, right] = await boot(a, b);
    assert.deepEqual(objects(left.snapshot), [drop]);
    for (const scene of [outside, right.snapshot]) {
      assert.equal(scene.onlineCount, 2);
      assert.deepEqual(scene.players, [{ id: b.playerId, x: 565, y: 400 }]);
      assert.deepEqual(objects(scene), []);
      assert(!JSON.stringify(scene).includes(JSON.stringify(drop.id)));
    }

    // Both players stand exactly 20 units from the same saved drop.
    const nearby = await Promise.all([left.walk(380), right.walk(420)]);
    for (const scene of nearby) assert.deepEqual(objects(scene), [drop]);
    const results = await Promise.all([left.act(pickup), right.act(pickup)]);
    assert.deepEqual(results.map(r => r.code).sort(), ["not_found", "ok"]);
    const tick = Math.max(...results.map(r => r.tick));
    const live = await Promise.all([left.state(tick), right.state(tick)]);
    const restored = await boot(left, right);
    for (const pair of [live, restored]) {
      assert.deepEqual(pair.map(p => p.self.berries), results.map(r => Number(r.code === "ok")));
      for (const player of pair) assert.deepEqual(objects(player.snapshot), []);
    }
    assert.equal((await restored[0].act(pickup)).code, "not_found");
  });

test("a shared chest hides its contents at range and returns its materials only once", { timeout: 15000 }, async t => {
  const boot = await fixture(t);
  const [a, b] = await boot();
  const gather = { name: "gather", target: "driftwood" };
  const build = { name: "build", target: "chest" };
  await Promise.all([a, b].map(async client => {
    await client.walk(400, 450);
    assert.equal((await client.act(gather)).code, "ok");
  }));
  const gift = await b.act({ name: "drop", item: "wood" });
  assert.equal(gift.code, "ok");
  const [wood] = objects((await a.state(gift.tick)).snapshot);
  assert(wood && wood.kind === "drop");
  assert.equal((await a.act({ name: "pickup", target: wood.id })).code, "ok");
  assert.equal((await a.act(build)).code, "occupied");
  await a.walk(400, 485);
  assert.equal((await a.act(build)).code, "ok");
  const built = await a.state();
  const [box] = objects(built.snapshot);
  assert(box?.id && built.self.wood === 0);
  const empty = { id: box.id, kind: "chest", x: 400, y: 485, capacity: 8, used: 0 };
  assert.deepEqual(box, { ...empty, contents: [] });

  // The driftwood pile replenishes during five seconds of simulated downtime.
  const [builder, helper] = await boot(a, b, 5000);
  assert.deepEqual(objects(helper.snapshot), [empty]);
  assert.equal((await helper.act(gather)).code, "ok");
  const deposit = { name: "deposit", target: box.id, item: "wood" };
  const withdraw = { ...deposit, name: "withdraw" };
  const dismantle = { name: "dismantle", target: box.id };
  assert.equal((await helper.act(deposit)).code, "too_far");
  await helper.walk(400, 465);
  const stored = await helper.act(deposit);
  assert.equal(stored.code, "ok");
  const closed = { ...empty, used: 1 };
  const open = { ...closed, contents: [{ item: "wood", count: 1 }] };
  const near = await helper.state(stored.tick);
  assert.equal(near.self.wood, 0);
  assert.deepEqual(objects(near.snapshot), [open]);
  assert.deepEqual(objects((await builder.state(stored.tick)).snapshot), [open]);
  assert.equal((await builder.act(dismantle)).code, "not_empty");
  assert.deepEqual(objects(await helper.walk(400, 460)), [closed]);
  assert.equal((await helper.act(withdraw)).code, "too_far");

  const [owner, partner] = await boot(builder, helper);
  assert.deepEqual(objects(owner.snapshot), [open]);
  assert.deepEqual(objects(partner.snapshot), [closed]);
  assert.deepEqual(objects(await partner.walk(400, 465)), [open]);
  const results = await Promise.all([owner.act(withdraw), partner.act(withdraw)]);
  assert.deepEqual(results.map(r => r.code).sort(), ["no_item", "ok"]);
  assert.equal((await partner.act(dismantle)).code, "ok");
  assert.equal((await owner.act(dismantle)).code, "not_found");
  const restored = await boot(owner, partner);
  for (const player of restored) assert.deepEqual(objects(player.snapshot), []);
  assert.equal(restored[0].self.wood, Number(results[0].code === "ok"));
  assert.equal(restored[1].self.wood, 2 + Number(results[1].code === "ok"));
});

test("both observers see a donated berry persist and feed one new rabbit during downtime",
  { timeout: 10000 }, async t => {
    const boot = await fixture(t);
    const [a, b] = await boot();
    function checkWarren(scene: Scene, remaining: number, young: number) {
      const nest = scene.entities.find(e => e.kind === "warren");
      assert.deepEqual(nest, { kind: "warren", id: "warren", x: 414, y: 369, capacity: 6,
        remaining, population: 2 + young, young });
      const rabbits = scene.entities.filter(e => e.kind === "rabbit");
      assert.equal(rabbits.length, 2 + young);
      assert.equal(rabbits.filter(r => r.young === false).length, 2);
      assert.equal(rabbits.filter(r => r.young === true).length, young);
      assert(scene.entities.some(e => e.kind === "thicket"));
      return new Set(rabbits.map(r => r.id));
    }
    const adults = checkWarren(a.snapshot, 0, 0);
    const feed = { name: "feed", target: "warren" };
    assert.equal((await a.act({ name: "gather", target: "bush" })).code, "ok");
    assert.equal((await a.act(feed)).code, "too_far");
    assert.equal((await a.state()).self.berries, 1);
    await a.walk(415, 370);
    const fed = await a.act(feed);
    assert.equal(fed.code, "ok");
    for (const view of await Promise.all([a.state(fed.tick), b.state(fed.tick)])) {
      assert.equal(view.self.berries, 0);
      assert.deepEqual(checkWarren(view.snapshot, 1, 0), adults);
    }

    const [first, second] = await boot(a, b);
    for (const client of [first, second]) assert.deepEqual(checkWarren(client.snapshot, 1, 0), adults);
    const [left, right] = await boot(first, second, 32_000);
    const family = checkWarren(left.snapshot, 0, 1);
    assert.deepEqual(checkWarren(right.snapshot, 0, 1), family);
    assert.equal(family.size, 3);
    for (const id of adults) assert(family.has(id));
    assert(left.self.berries === 0 && right.self.berries === 0);
  });
