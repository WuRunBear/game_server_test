import assert from "node:assert/strict";
import { on, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { outpost, type OutpostSave } from "../game/outpost.js";
import { CYCLE } from "../game/environment.js";
import { TICK_MS, type WorldSave } from "../src/contracts.js";
import { startOutpost } from "../src/outpost-server.js";
import { World } from "../src/world.js";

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
    const advisor = { url: "http://127.0.0.1:" + address.port + "/v1/chat/completions", model: "mock", pollMs: 10 };

    const worldId = "outpost";
    let now = 1000, record: WorldSave | null = null;
    const store = {
      async load() { return structuredClone(record); },
      async save(value: WorldSave) { record = structuredClone(value); },
    };
    const options = { worldId, store, now: () => now, port: 0, saveEveryTicks: 5 };
    let server: Awaited<ReturnType<typeof startOutpost>> | undefined;
    t.after(async () => {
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

    server = await startOutpost(options, advisor);
    await wait(() => requests.length > 0);
    const pending = requests[0]!;
    const perception = JSON.parse(JSON.parse(pending.body).messages[1].content);
    assert.equal(perception.day, 0);
    assert(perception.options.some((h: { id: string }) => h.id === "h529"));
    assert(!/players|token|savedAt|worldId/.test(pending.body));
    const a = await join(server.port);
    assert.equal(a.hello.self.cellId, "h528");
    a.send({ type: "act", seq: 1, name: "clear", target: "h528" });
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
    await wait(() => (record?.tick ?? 0) >= a.hello.snapshot.tick + 5);
    assert.equal(state()?.ranger.plan, null);
    assert.equal(state()?.ecology.cells[528]![2], 0);
    pending.response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"clear","target":"h529"}' } }] }));
    await wait(() => state()?.ranger.plan === 529);
    await server.close();
    const saved = await store.load();
    assert(saved && saved.tick < 200);

    // Simulate an unattended restart halfway through the walk, with the same private save.
    now += (220 - saved.tick) * TICK_MS;
    server = await startOutpost(options, advisor);
    assert.equal(server.snapshot().tick, 220);
    assert.deepEqual(server.snapshot().players, []);
    const b = await join(server.port, a.hello.token);
    assert.equal(b.hello.playerId, a.hello.playerId);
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
    reference.advanceEmpty(unattended.tick - final.tick);
    assert.deepEqual(unattended.game, reference.save().game);
    assert.equal(requests.length, 1);
  });
