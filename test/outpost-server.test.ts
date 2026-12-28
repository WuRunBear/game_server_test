import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startRanger } from "../client/ranger.js";
import { outpost, type OutpostSave } from "../game/outpost.js";
import { CYCLE } from "../game/environment.js";
import { TICK_MS, type WorldSave } from "../src/contracts.js";
import { startOutpost } from "../src/outpost-server.js";
import { World } from "../src/world.js";

test("daily control can plan without a player and an offer supersedes an unanswered request",
  { timeout: 5000 }, async t => {
    const worldId = "outpost", key = randomBytes(32).toString("hex");
    let record: WorldSave | undefined;
    const options = { worldId, port: 0, store: {
      async load() { return record ?? null; },
      async save(save: WorldSave) { record = save; },
    } };
    for (const mode of ["daily", "event"]) {
      await assert.rejects(startOutpost(options, { mode, key: "short" }), /RANGER_KEY/);
    }
    await assert.rejects(startOutpost(options, { mode: "unknown", key }), /RANGER_MODE/);
    const daily = await startOutpost(options, { mode: "daily", key });
    t.after(() => daily.close());
    const socket = new WebSocket("ws://127.0.0.1:" + daily.port);
    const messages = on(socket, "message", { signal: t.signal, close: ["close", "error"] });
    const send = (value: object) => socket.send(JSON.stringify(value));
    socket.onopen = () => send({ type: "control", actor: "ranger-1", worldId, key });
    async function read() {
      const next = await messages.next();
      assert(!next.done);
      return JSON.parse(next.value[0].data);
    }
    assert.equal((await read()).type, "controlled");
    const first = await read();
    assert.equal(first.type, "decision");
    assert.equal(first.view.offer, undefined);
    assert.deepEqual(daily.snapshot().players, []);

    const player = new WebSocket("ws://127.0.0.1:" + daily.port);
    player.onopen = () => {
      player.send(JSON.stringify({ type: "join" }));
      player.send(JSON.stringify({ type: "act", seq: 1, name: "offer", target: "h528" }));
    };
    assert.deepEqual(await read(), { type: "cancel", id: first.id });
    const second = await read();
    assert.equal(second.view.offer.target, "h528");
    send({ type: "decide", id: first.id, answer: { action: "rest" } });
    assert.equal((await read()).code, "stale");
    send({ type: "decide", id: second.id, answer: { action: "clear", target: "h529" } });
    assert.equal((await read()).code, "accepted");
    await daily.close();
    assert(record?.game);
    assert(!JSON.stringify(record).includes(key));
    assert.equal((record.game.state as OutpostSave).ranger.plan, 529);
  });

test("a slow local model leaves the clock and player actions live, and a restart honors its accepted order",
  { timeout: 15000 }, async t => {
    const requests: { response: ServerResponse; body: string }[] = [];
    const model = createServer((req, response) => {
      let body = "";
      req.setEncoding("utf8").on("data", part => { body += part; });
      req.on("end", () => requests.push({ response, body }));
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const address = model.address();
    assert(address && typeof address === "object");
    const advisor = { url: "http://127.0.0.1:" + address.port + "/v1/chat/completions", model: "mock" };
    const access = { mode: "event", key: randomBytes(32).toString("hex") };

    const worldId = "outpost";
    let now = 1000, record: WorldSave | null = null;
    const store = {
      async load() { return structuredClone(record); },
      async save(value: WorldSave) { record = structuredClone(value); },
    };
    const options = { worldId, store, now: () => now, port: 0, saveEveryTicks: 5 };
    let server: Awaited<ReturnType<typeof startOutpost>> | undefined;
    let stop: (() => void) | undefined;
    t.after(async () => {
      stop?.();
      try { await server?.close(); } finally {
        model.close();
        model.closeAllConnections();
      }
    });
    const state = () => record?.game?.state as OutpostSave | undefined;
    const wait = async (condition: () => boolean) => {
      while (!condition()) await delay(10, undefined, { signal: t.signal });
    };
    async function join(port: number, token?: string) {
      const socket = new WebSocket("ws://127.0.0.1:" + port);
      const replies = on(socket, "message", { signal: t.signal, close: ["close", "error"] });
      const send = (data: object) => socket.send(JSON.stringify(data));
      socket.onopen = () => send({ type: "join", worldId, gameId: worldId, sync: "delta", token });
      async function read() {
        const msg = await replies.next();
        assert(!msg.done, "Unexpected disconnect");
        return JSON.parse(msg.value[0].data);
      }
      const hello = await read();
      assert.equal(hello.type, "welcome");
      assert.equal(hello.snapshot.onlineCount, 1);
      return { send, read, hello };
    }

    server = await startOutpost(options, access);
    stop = startRanger({ ...advisor, key: access.key, worldId, server: "ws://127.0.0.1:" + server.port });
    const a = await join(server.port);
    await wait(() => server!.snapshot().tick >= 10);
    assert.equal(requests.length, 0, "Routine patrol must not query the model in event mode");
    assert.equal(a.hello.self.cellId, "h528");
    a.send({ type: "act", seq: 1, name: "offer", target: "h528" });
    for (;;) {
      const msg = await a.read();
      if (msg.type !== "result") continue;
      assert.equal(msg.code, "ok");
      break;
    }
    await wait(() => requests.length > 0);
    const pending = requests[0]!;
    const perception = JSON.parse(JSON.parse(pending.body).messages[1].content);
    assert.equal(perception.day, 0);
    assert.deepEqual(perception.offer, { target: "h528", previous: null });
    assert(perception.options.some((h: { id: string }) => h.id === "h529"));
    assert(!/players|token|savedAt|worldId/.test(pending.body));
    const waitingSince = server.snapshot().tick;
    a.send({ type: "act", seq: 2, name: "clear", target: "h528" });
    let cleared = false;
    while (true) {
      const msg = await a.read();
      if (msg.type === "result") {
        assert.equal(msg.code, "ok");
        cleared = true;
      }
      if (msg.type === "delta" && msg.entities?.upsert.some((h: { id: string; grass: number }) =>
        h.id === "h528" && h.grass === 0)) break;
    }
    assert(cleared);
    await wait(() => (record?.tick ?? 0) >= waitingSince + 5);
    assert.equal(state()?.ranger.plan, null);
    assert.equal(state()?.ecology.cells[528]![2], 0);
    pending.response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"clear","target":"h529"}' } }] }));
    await wait(() => state()?.ranger.plan === 529);
    stop();
    stop = undefined;
    await server.close();
    const saved = await store.load();
    assert(saved && saved.tick < 200);

    // Simulate an unattended restart halfway through the walk, with the same private save.
    now += (220 - saved.tick) * TICK_MS;
    server = await startOutpost(options, access);
    assert.equal(server.snapshot().tick, 220);
    assert.deepEqual(server.snapshot().players, []);
    const b = await join(server.port, a.hello.token);
    assert.equal(b.hello.playerId, a.hello.playerId);
    assert.equal(b.hello.self.cooperation.status, "kept");
    const walker = b.hello.snapshot.entities.find((row: { id: string }) => row.id === "ranger-1");
    assert.equal(walker.activity, "walking");
    assert(walker.x >= 1700 && walker.x < 1750);
    while (true) {
      const msg = await b.read();
      assert.equal(msg.type, "delta");
      if (msg.tick < 240) continue;
      assert.equal(msg.tick, 240);
      const rows = msg.entities.upsert as { id: string; grass?: number; last?: string }[];
      assert.equal(rows.find(h => h.id === "h529")?.grass, 0);
      assert.equal(rows.find(h => h.id === "ranger-1")?.last, "ok");
      break;
    }
    await server.close();
    const final = await store.load();
    assert(final);
    const reference = new World(worldId, saved, outpost);
    reference.advanceEmpty(final.tick - saved.tick);
    assert.deepEqual(final.game, reference.save().game);
    // The same world continues without a controller and with every client offline.
    now += 4 * CYCLE * TICK_MS;
    server = await startOutpost(options);
    assert.equal(server.snapshot().tick, final.tick + 4 * CYCLE);
    await server.close();
    const unattended = await store.load();
    assert(unattended);
    assert.equal(state()?.cooperation.memories[0]?.result, "kept");
    reference.advanceEmpty(unattended.tick - final.tick);
    assert.deepEqual(unattended.game, reference.save().game);
    assert.equal(requests.length, 1);
  });
