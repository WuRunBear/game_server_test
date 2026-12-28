import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createConnection } from "node:net";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { Action, Gateway, Move, Snapshot } from "../src/contracts.js";
import { listen } from "../src/transport.js";
import { World } from "../src/world.js";

const host = "127.0.0.1";
const initial: Snapshot = { worldId: "demo", tick: 0, players: [] };
const move = JSON.stringify({ type: "move", seq: 1, x: 1, y: 0 });
const join = JSON.stringify({ type: "join" });

async function openSocket(port: number, autoPong = true) {
  const socket = new WebSocket("ws://" + host + ":" + port, { autoPong });
  await once(socket, "open");
  return socket;
}

async function fixture(t: TestContext) {
  const events = new EventEmitter();
  const disconnected: string[] = [];
  const moves: [string, Move][] = [];
  const actions: [string, Action][] = [];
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
    act(id, action) {
      actions.push([id, action]);
      return { tick: 12, code: action.target ? "denied" : "ok" };
    },
    personal: () => undefined,
    snapshot: () => initial,
  };
  const server = await listen(gateway, { host, port: 0 });
  t.after(() => server.close());
  const open = () => openSocket(server.port);
  return { gateway, server, open, events, disconnected, moves, actions };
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

test("optional join checks reject the wrong world or game before creating a character", { timeout: 5000 }, async t => {
  const { open, gateway } = await fixture(t);
  const socket = await open();
  const enter = (fields: object) => request(socket, JSON.stringify({ type: "join", ...fields }));
  for (const fields of [
    { worldId: null }, { gameId: "!" }, { worldId: "demo", untrusted: true },
    { sync: true }, { sync: null }, { sync: "unsupported" }, { sync: "delta", id: "spoofed" },
  ]) {
    assert.deepEqual(await enter(fields), { type: "error", code: "invalid_message" });
  }
  for (const fields of [{ worldId: "wrong" }, { worldId: "demo", gameId: "other" }]) {
    assert.deepEqual(await enter(fields), { type: "error", code: "world_mismatch" });
  }
  const snapshot = { ...initial, game: { id: "other", state: {} } };
  gateway.snapshot = () => snapshot;
  assert.deepEqual(await enter({ worldId: "demo", gameId: "other", token: "returning" }), {
    type: "welcome", playerId: "1", token: "returning", snapshot,
  });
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

test("private views and action receipts stay on their own connections", { timeout: 5000 }, async (t) => {
  const { gateway, open, server, actions } = await fixture(t);
  gateway.personal = (id) => ({ owner: id, count: actions.filter(([owner]) => owner === id).length });
  const first = await open();
  const second = await open();
  for (const [socket, id] of [[first, "1"], [second, "2"]] as const) {
    assert.deepEqual(await request(socket, join), {
      type: "welcome", playerId: id, token: "token-" + id, snapshot: initial, self: { owner: id, count: 0 },
    });
  }

  const firstReply = receive(first);
  const action = { seq: 1, name: "A_1-test", target: "1" };
  assert.deepEqual(await request(second, JSON.stringify({ type: "act", ...action })), {
    type: "result", seq: 1, code: "denied", tick: 12,
  });
  assert.deepEqual(actions, [["2", action]]);

  const secondReply = receive(second);
  const state = { type: "state", snapshot: { ...initial, tick: 13, game: { id: "demo", state: { turn: 4 } } } };
  server.publish(state.snapshot);
  assert.deepEqual(await firstReply, { ...state, self: { owner: "1", count: 0 } });
  assert.deepEqual(await secondReply, { ...state, self: { owner: "2", count: 1 } });

  gateway.personal = (id) => id === "1" ? { owner: id } : undefined;
  const both = Promise.all([receive(first), receive(second)]);
  server.publish(state.snapshot);
  assert.deepEqual(await both, [{ ...state, self: { owner: "1" } }, state]);

  gateway.personal = (id) => {
    if (id === "1") throw new Error("Private details");
    return { owner: id };
  };
  const afterError = Promise.all([receive(first), receive(second)]);
  server.publish(state.snapshot);
  assert.deepEqual(await afterError, [
    { type: "error", code: "internal_error" }, { ...state, self: { owner: "2" } },
  ]);
});

test("actions require a session and reject spoofed identities and malformed fields", { timeout: 5000 }, async (t) => {
  const { open, actions } = await fixture(t);
  const socket = await open();
  const act = (fields: object) => request(socket, JSON.stringify({ type: "act", seq: 1, name: "a", ...fields }));
  assert.deepEqual(await act({}), { type: "error", code: "not_joined" });
  await request(socket, join);
  for (const fields of [
    { playerId: "2" }, { target: "1", token: "secret" }, { x: 1 }, { self: {} },
    { seq: 0 }, { seq: -1 }, { seq: 0.1 }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { seq: "1" },
    { name: "" }, { name: "a".repeat(65) }, { name: "a b" }, { name: ["a"] },
    { target: "" }, { target: "a".repeat(65) }, { target: "é" }, { target: null }, { target: { id: 1 } },
    { item: null }, { item: "" }, { item: "a".repeat(65) }, { item: 1 }, { item: ["a"] },
    { item: "wood", target: "e1", count: 8 }, { item: "wood", x: 100 },
  ]) {
    assert.deepEqual(await act(fields), { type: "error", code: "invalid_message" });
  }
  assert.deepEqual(actions, []);
  const drop = { seq: 1, name: "drop", item: "wood" };
  assert.deepEqual(await act(drop), { type: "result", seq: 1, code: "ok", tick: 12 });
  const transfer = { seq: 2, name: "deposit", target: "e1", item: "wood" };
  assert.deepEqual(await act(transfer), { type: "result", seq: 2, code: "denied", tick: 12 });
  const input = { seq: Number.MAX_SAFE_INTEGER, name: "Z".repeat(64) };
  assert.deepEqual(await act(input), { type: "result", seq: input.seq, code: "ok", tick: 12 });
  assert.deepEqual(actions, [["1", drop], ["1", transfer], ["1", input]]);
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

test("two unanswered pings release the character; only joined, responsive peers stay", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const world = new World("demo");
  const server = await listen(world, { host, port: 0 });
  t.after(() => server.close());
  const lost = await openSocket(server.port, false);
  const idle = await openSocket(server.port);
  const waiting = await openSocket(server.port);
  const { playerId, token } = await request(lost, join) as { playerId: string; token: string };
  await request(idle, join);
  const dropped = Promise.all([once(lost, "close"), once(waiting, "close")]);

  for (let i = 0; i < 2; i++) {
    const probes = [idle, waiting, lost].map(socket => once(socket, "ping"));
    t.mock.timers.tick(5000);
    await Promise.all(probes);
    // A round trip on the same stream ensures the server has read each automatic pong.
    await Promise.all([idle, waiting].map(socket => {
      const reply = once(socket, "pong");
      socket.ping();
      return reply;
    }));
  }
  t.mock.timers.tick(4999);
  assert.equal(world.snapshot().players.length, 2);
  assert.equal(waiting.readyState, WebSocket.OPEN);
  t.mock.timers.tick(1);
  await dropped;
  assert.equal(world.snapshot().players.length, 1);
  const state = receive(idle);
  server.publish(world.snapshot());
  assert.deepEqual(await state, { type: "state", snapshot: world.snapshot() });

  const returning = await openSocket(server.port);
  const welcome = await request(returning, JSON.stringify({ type: "join", token })) as { playerId: string };
  assert.equal(welcome.playerId, playerId);
  await server.close();
  assert.equal(world.snapshot().players.length, 0);
});
