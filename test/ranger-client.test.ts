import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { startRanger } from "../client/ranger.js";

const key = "x".repeat(32), worldId = "outpost", actor = "ranger-1";

test("ranger retries rejected control and cancels work on withdrawal, disconnect and shutdown",
  { timeout: 10000 }, async t => {
    const requests: ServerResponse[] = [];
    const model = createServer((request, response) => {
      request.resume();
      requests.push(response);
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    model.listen(0, "127.0.0.1");
    await Promise.all([once(server, "listening"), once(model, "listening")]);
    const http = model.address(), ws = server.address();
    assert(http && typeof http === "object" && ws && typeof ws === "object");
    const peers: WebSocket[] = [];
    const replies: unknown[] = [];
    server.on("connection", socket => {
      peers.push(socket);
      socket.on("message", data => replies.push(JSON.parse(data.toString())));
    });
    const stop = startRanger({ server: "ws://127.0.0.1:" + ws.port, worldId, key,
      url: "http://127.0.0.1:" + http.port, model: "test" });
    t.after(() => {
      stop();
      server.close();
      model.close();
      model.closeAllConnections();
    });
    async function until(check: () => boolean) {
      while (!check()) await delay(10, undefined, { signal: t.signal });
    }
    async function authenticate(index: number, reject = false) {
      await until(() => replies.length > index);
      assert.deepEqual(replies[index], { type: "control", actor, worldId, key });
      const peer = peers[index]!;
      peer.send(JSON.stringify(reject ? { type: "error", code: "control_rejected" } : { type: "controlled", actor }));
      return peer;
    }
    const decision = (id: string) => JSON.stringify({ type: "decision", id, view: { day: 3 } });
    await authenticate(0, true);
    const first = await authenticate(1);
    first.send(decision("a"));
    first.send(decision("a"));
    await until(() => requests.length > 0);
    first.send(JSON.stringify({ type: "cancel", id: "a" }));
    await until(() => requests[0]!.destroyed);
    first.send(decision("b"));
    await until(() => requests.length > 1);
    first.terminate();
    await until(() => requests[1]!.destroyed);
    const next = await authenticate(2);
    next.send(decision("c"));
    await until(() => requests.length > 2);
    requests[2]!.end(JSON.stringify({ choices: [{ message: { content: '{"action":"rest"}' } }] }));
    await until(() => replies.length > 3);
    assert.deepEqual(replies[3], { type: "decide", id: "c", answer: { action: "rest" } });
    next.send(decision("d"));
    await until(() => requests.length > 3);
    stop();
    await until(() => requests[3]!.destroyed);
    assert.equal(requests.length, 4);
    assert.equal(replies.length, 4);
  });

test("ranger validates the server and control key before connecting", () => {
  const options = { worldId, key, url: "http://localhost", model: "test" };
  for (const server of ["ws://remote.invalid", "http://localhost", "ws://secret@localhost"]) {
    assert.throws(() => startRanger({ ...options, server }), /WORLD_URL/);
  }
  assert.throws(() => startRanger({ ...options, server: "ws://localhost", key: "short" }), /RANGER_KEY/);
});
