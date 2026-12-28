import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { on, once } from "node:events";
import test, { type TestContext } from "node:test";
import { TICK_MS, type Snapshot } from "../src/contracts.js";
import type { Control } from "../src/control.js";
import { startServer } from "../src/server.js";
import { World } from "../src/world.js";

const hello = { type: "control", worldId: "demo", actor: "resident", key: randomBytes(32).toString("hex") };
const denied = { type: "error", code: "control_rejected" };
const controlled = { type: "controlled", actor: hello.actor };
const decide = (id: string, answer: unknown = "yes") => ({ type: "decide", id, answer });
const result = (id: string, code: string) => ({ type: "decision_result", id, code });

async function listen(t: TestContext, hooks?: Pick<Control, "observe" | "submit">) {
  const server = await startServer({
    worldId: hello.worldId, port: 0,
    store: { async load() { return null; }, async save() {} },
    ...(hooks && { control: { actor: hello.actor, key: hello.key, ...hooks } }),
  });
  t.after(() => server.close());
  return async (first: object = hello) => {
    const socket = new WebSocket("ws://127.0.0.1:" + server.port);
    const messages = on(socket, "message", { signal: t.signal, close: ["close", "error"] });
    const send = (packet: object) => socket.send(JSON.stringify(packet));
    socket.onopen = () => send(first);
    async function read(): Promise<Record<string, unknown>> {
      const { done, value } = await messages.next();
      assert(!done, "Unexpected disconnect");
      return JSON.parse(value[0].data);
    }
    async function decision(view: object) {
      const packet = await read();
      const { id } = packet;
      assert(typeof id === "string" && id.length > 0);
      assert.deepEqual(packet, { type: "decision", id, view });
      return id;
    }
    return { socket, send, read, decision, reply: await read() };
  };
}

test("control requires an exclusive first-frame grant for this world and actor, separate from join",
  { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const disabled = await listen(t);
    assert.deepEqual((await disabled()).reply, denied);

    const observe = t.mock.fn(() => ({ day: 0 }));
    const submit = t.mock.fn(() => true);
    const open = await listen(t, { observe, submit });
    t.mock.timers.tick(500);
    assert.equal(observe.mock.callCount(), 0);
    const player = await open({ type: "join" });
    assert.equal(player.reply.type, "welcome");
    for (const fields of [{ worldId: "other" }, { actor: "other" }, { key: null }, { key: player.reply.token },
      { key: hello.key.slice(1) }, { extra: true }]) {
      assert.deepEqual((await open({ ...hello, ...fields })).reply, denied);
    }
    const failed = await open({ type: "join", token: hello.key });
    assert.deepEqual(failed.reply, { type: "error", code: "join_rejected" });
    for (const peer of [failed, player]) {
      peer.send(hello);
      assert.deepEqual(await peer.read(), denied);
    }
    assert.equal(observe.mock.callCount(), 0);
    const owner = await open();
    assert.deepEqual(owner.reply, controlled);
    const id = await owner.decision({ day: 0 });
    const busy = await open();
    assert.deepEqual(busy.reply, denied);
    t.mock.timers.tick(TICK_MS);
    const state = await player.read();
    assert.equal(state.type, "state");
    assert.deepEqual((state.snapshot as Snapshot).players.map(p => p.id), [player.reply.playerId]);
    player.send(decide(id));
    assert.deepEqual(await player.read(), denied);
    for (const peer of [owner, busy]) {
      peer.send({ type: "join" });
      assert.deepEqual(await peer.read(), denied);
    }
    assert.equal(submit.mock.callCount(), 0);
  });

test("control with no players cancels changed or closed offers and commits each request at most once",
  { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const snapshots = t.mock.method(World.prototype, "snapshot");
    const view = { day: 3, offer: null as { target: string } | null };
    let active = true;
    const calls: unknown[] = [];
    const open = await listen(t, {
      observe: () => active ? view : undefined,
      submit(day, answer) { calls.push([day, answer]); return answer === "yes"; },
    });
    const owner = await open();
    assert.deepEqual(owner.reply, controlled);
    const first = await owner.decision(view);
    t.mock.timers.tick(500);
    view.offer = { target: "one" };
    owner.send(decide(first)); // Before another clock tick.
    assert.deepEqual(await owner.read(), { type: "cancel", id: first });
    const second = await owner.decision(view);
    assert.notEqual(second, first);
    assert.deepEqual(await owner.read(), result(first, "stale"));

    view.offer.target = "two";
    t.mock.timers.tick(500);
    assert.deepEqual(await owner.read(), { type: "cancel", id: second });
    const current = await owner.decision(view);
    owner.send({ ...decide(current), actor: "other" });
    assert.deepEqual(await owner.read(), { type: "error", code: "invalid_message" });
    owner.send(decide(current, null));
    owner.send(decide(current));
    owner.send(decide(current));
    for (const code of ["rejected", "accepted", "stale"]) assert.deepEqual(await owner.read(), result(current, code));
    assert.deepEqual(calls, [[3, null], [3, "yes"]]);

    view.day++;
    t.mock.timers.tick(500);
    const yesterday = await owner.decision(view);
    view.day++;
    owner.send(decide(yesterday));
    assert.deepEqual(await owner.read(), { type: "cancel", id: yesterday });
    const next = await owner.decision(view);
    assert.deepEqual(await owner.read(), result(yesterday, "stale"));
    active = false;
    t.mock.timers.tick(500);
    assert.deepEqual(await owner.read(), { type: "cancel", id: next });
    active = true;
    // Stay connected past the player join deadline without reissuing the canceled offer.
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(5000);
      owner.send(decide(next));
      assert.deepEqual(await owner.read(), result(next, "stale"));
    }
    assert.equal(calls.length, 2);
    assert.equal(snapshots.mock.callCount(), 0);
  });

test("a replacement controller receives a fresh same-day request and cannot reuse the old id",
  { timeout: 5000 }, async t => {
    const submit = t.mock.fn(() => true);
    const open = await listen(t, { observe: () => ({ day: 4 }), submit });
    const first = await open();
    const oldId = await first.decision({ day: 4 });
    first.socket.close();
    await once(first.socket, "close");
    const second = await open();
    assert.deepEqual(second.reply, controlled);
    const newId = await second.decision({ day: 4 });
    assert.notEqual(newId, oldId);
    second.send(decide(oldId));
    assert.deepEqual(await second.read(), result(oldId, "stale"));
    second.send(decide(newId));
    assert.deepEqual(await second.read(), result(newId, "accepted"));
    assert.equal(submit.mock.callCount(), 1);
  });
