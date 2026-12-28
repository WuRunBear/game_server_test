import assert from "node:assert/strict";
import { on } from "node:events";
import test from "node:test";
import { island } from "../game/island.js";
import type { Snapshot, Store, WorldSave } from "../src/contracts.js";
import { startServer } from "../src/server.js";

type Identity = { playerId: string; token: string };
type Reply = ({ type: "welcome"; snapshot: Snapshot } & Identity) | { type: "state"; snapshot: Snapshot }
  | { type: "result"; code: string; tick: number } | { type: "error"; code: string };

async function login(port: number, signal: AbortSignal, previous?: Identity) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  const send = (message: object) => socket.send(JSON.stringify(message));
  socket.onopen = () => send({ type: "join", token: previous?.token });
  async function read(): Promise<Reply> {
    const { done, value } = await messages.next();
    assert(!done, "Socket closed before the expected reply");
    return JSON.parse(value[0].data);
  }
  const hello = await read();
  assert.equal(hello.type, "welcome");
  if (previous) assert.equal(hello.playerId, previous.playerId);
  let scene = hello.snapshot, seq = 0;
  const position = () => scene.players.find(p => p.id === hello.playerId)!;
  async function state(after = -1) {
    do {
      const frame = await read();
      assert.equal(frame.type, "state");
      scene = frame.snapshot;
    } while (scene.tick <= after);
    return scene;
  }
  async function request(message: object) {
    send(message);
    let reply = await read();
    while (reply.type === "state") reply = await read();
    return reply;
  }
  async function reject(message: object, code = "move_rejected") {
    assert.deepEqual(await request(message), { type: "error", code });
  }
  async function act(name: string, target: string) {
    const result = await request({ type: "act", name, target, seq: ++seq });
    assert.equal(result.type, "result");
    assert.equal(result.code, "ok");
    return result.tick;
  }
  async function step(type: "move" | "toward", x: number, y: number) {
    const from = position();
    send({ type, seq: ++seq, x, y });
    do { await state(); } while (position().x === from.x && position().y === from.y);
    const to = position();
    assert(Math.hypot(to.x - from.x, to.y - from.y) <= 5 + 1e-8);
    return to;
  }
  async function blockedMove(x: number, y: number) {
    const from = position();
    const input = { type: "move", seq: ++seq, x, y };
    send(input);
    // Rejection of the replay confirms receipt of the first move before checking the next frame.
    await reject(input);
    await state();
    assert.deepEqual(position(), from);
  }
  return { ...hello, position, state, reject, act, step, blockedMove };
}

test("toward shares move sequencing, routes around a saved chest and crosses after dismantling",
  { timeout: 15000 }, async t => {
    let save: WorldSave | null = null;
    const store: Store = { async load() { return save; }, async save(record) { save = structuredClone(record); } };
    const boot = async () => {
      const server = await startServer({ worldId: "paths", port: 0, store, scenario: island });
      t.after(() => server.close());
      return server;
    };
    const server = await boot();
    const builder = await login(server.port, t.signal);
    const walker = await login(server.port, t.signal);
    const goal = { type: "toward", seq: 1, x: 400, y: 500 };
    await walker.reject({ ...goal, x: -1 });
    await walker.reject({ ...goal, y: 801 });
    await walker.reject({ ...goal, playerId: builder.playerId }, "invalid_message");
    assert.equal((await walker.step("toward", 400, 500)).y, 405);
    await walker.state();
    assert.equal(walker.position().y, 405, "A target is valid for one step only");
    await walker.reject(goal);
    await walker.reject({ type: "move", seq: 1, x: 1, y: 0 });
    assert.equal((await walker.step("move", 0, 1)).y, 410);
    await walker.reject({ ...goal, seq: 2 });

    for (let i = 0; i < 10; i++) await builder.step("move", 0, 1);
    await builder.act("gather", "driftwood");
    await builder.act("gather", "driftwood");
    for (let i = 0; i < 7; i++) await builder.step("move", 0, 1);
    const built = await builder.state(await builder.act("build", "chest"));
    const chest = built.entities?.find(e => e.kind === "chest");
    assert(chest && chest.x === 400 && chest.y === 485);
    assert.equal(built.players.find(p => p.id === walker.playerId)?.y, 410);
    assert.equal((await builder.step("move", 1, 0)).x, 405);
    assert.equal((await builder.step("move", 1, 0)).x, 410);
    for (let i = 0; i < 14; i++) await walker.step("move", 0, 1);
    assert.equal(walker.position().y, 477);
    await server.close();

    const resumed = await boot();
    const owner = await login(resumed.port, t.signal, builder);
    const guest = await login(resumed.port, t.signal, walker);
    assert.deepEqual(guest.position(), { id: walker.playerId, x: 400, y: 477 });
    assert(guest.snapshot.entities?.some(e => e.id === chest.id));
    const game = guest.snapshot.game?.state as { navigation: { chestHalfSize: number } };
    assert.equal(game.navigation.chestHalfSize, 8);

    await guest.blockedMove(0, 1);
    let detoured = false;
    for (let i = 0; i < 20; i++) {
      const { x, y } = await guest.step("toward", 400, 505);
      assert(Math.abs(x - 400) >= 8 || Math.abs(y - 485) >= 8, "Entered the chest");
      if (y > 477 && y < 493) detoured = true;
      if (x === 400 && y === 505) break;
    }
    assert(detoured);
    assert.deepEqual(guest.position(), { id: walker.playerId, x: 400, y: 505 });
    const cleared = await guest.state(await owner.act("dismantle", chest.id));
    assert(!cleared.entities?.some(e => e.id === chest.id));
    for (const y of [500, 495, 490, 485, 480, 477]) {
      assert.deepEqual(await guest.step("toward", 400, 477), { id: walker.playerId, x: 400, y });
    }
  });
