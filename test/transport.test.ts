import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createConnection } from "node:net";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { Gateway, Move, Snapshot } from "../src/contracts.js";
import { listen } from "../src/transport.js";

const host = "127.0.0.1";
const initial: Snapshot = { worldId: "demo", tick: 0, players: [] };
const move = JSON.stringify({ type: "move", seq: 1, x: 1, y: 0 });
const join = JSON.stringify({ type: "join" });

async function fixture(t: TestContext) {
  const events = new EventEmitter();
  const disconnected: string[] = [];
  const moves: [string, Move][] = [];
  let nextId = 1;
  const gateway: Gateway = {
    connect(token) {
      if (token === "secret") throw new Error("Rejected secret");
      const playerId = String(nextId++);
      return { playerId, token: token ?? "token-" + playerId };
    },
    disconnect(id) {
      disconnected.push(id);
      events.emit("disconnect", id);
    },
    move(id, input) {
      if (input.seq === 3) throw new Error("Private details");
      moves.push([id, input]);
      return input.seq === 1;
    },
    snapshot: () => initial,
  };
  const server = await listen(gateway, { host, port: 0 });
  t.after(() => server.close());
  async function open() {
    const socket = new WebSocket("ws://" + host + ":" + server.port);
    await once(socket, "open");
    return socket;
  }
  return { gateway, server, open, events, disconnected, moves };
}

async function receive(socket: WebSocket): Promise<unknown> {
  const [data] = await once(socket, "message");
  return JSON.parse(data.toString());
}

function request(socket: WebSocket, message: string | Buffer) {
  const reply = receive(socket);
  socket.send(message);
  return reply;
}

test("only joined peers get states, and movement uses the socket's identity", { timeout: 5000 }, async (t) => {
  const { server, open, events, disconnected, moves } = await fixture(t);
  const first = await open();
  const second = await open();
  assert.deepEqual(await request(first, join), {
    type: "welcome", playerId: "1", token: "token-1", snapshot: initial,
  });
  const state = { type: "state", snapshot: { ...initial, tick: 1 } };
  const firstReply = receive(first);
  const secondReply = receive(second);
  server.publish(state.snapshot);
  second.send(JSON.stringify({ type: "join", token: "returning" }));
  assert.deepEqual(await firstReply, state);
  assert.deepEqual(await secondReply, {
    type: "welcome", playerId: "2", token: "returning", snapshot: initial,
  });
  const both = Promise.all([receive(first), receive(second)]);
  server.publish(state.snapshot);
  assert.deepEqual(await both, [state, state]);

  const left = once(events, "disconnect");
  first.close();
  await left;
  second.send(move);
  assert.deepEqual(await request(second, join), { type: "error", code: "already_joined" });
  assert.deepEqual(moves, [["2", { seq: 1, x: 1, y: 0 }]]);
  assert.deepEqual(disconnected, ["1"]);
  await server.close();
  assert.deepEqual(disconnected, ["1", "2"]);
});

test("rejects malformed input and hides credentials and gateway exceptions", { timeout: 5000 }, async (t) => {
  const { open, moves } = await fixture(t);
  const socket = await open();
  for (const bad of [
    "{", "null", "[]", Buffer.from(join), '{"type":"other"}', '{"type":"join","token":42}',
    '{"type":"move","seq":1,"x":"1","y":0}', '{"type":"move","seq":1,"x":1,"y":0,"playerId":"2"}',
  ]) {
    assert.deepEqual(await request(socket, bad), { type: "error", code: "invalid_message" });
  }
  assert.deepEqual(await request(socket, move), { type: "error", code: "not_joined" });
  assert.deepEqual(await request(socket, '{"type":"join","token":"secret"}'), {
    type: "error", code: "join_rejected",
  });
  assert.deepEqual(moves, []);
  await request(socket, join);
  const input = (seq: number) => JSON.stringify({ type: "move", seq, x: 1, y: 0 });
  assert.deepEqual(await request(socket, input(2)), { type: "error", code: "move_rejected" });
  assert.deepEqual(await request(socket, input(3)), { type: "error", code: "internal_error" });
});

test("rejects a busy port and closes oversized messages with code 1009", { timeout: 5000 }, async (t) => {
  const { gateway, server, open, disconnected } = await fixture(t);
  await assert.rejects(listen(gateway, { host, port: server.port }), { code: "EADDRINUSE" });
  const socket = await open();
  await request(socket, join);
  const closed = once(socket, "close");
  socket.send("a".repeat(4097));
  const [code] = await closed;
  assert.equal(code, 1009);
  await server.close();
  assert.deepEqual(disconnected, ["1"]);
});

test("shutdown releases pre-handshake and unjoined connections", { timeout: 5000 }, async (t) => {
  const { server, open, disconnected } = await fixture(t);
  const pending = createConnection({ host, port: server.port });
  await once(pending, "connect");
  const idle = await open();
  await Promise.all([once(pending, "close"), once(idle, "close"), server.close()]);
  assert.deepEqual(disconnected, []);
});
