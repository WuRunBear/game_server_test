import assert from "node:assert/strict";
import { on } from "node:events";
import type { Snapshot } from "../src/contracts.js";

export type Identity = { playerId: string; token: string };
export type View = { snapshot: Snapshot; self: { cellId: string; stamina: number; carrying: number; rested: boolean } };
type Reply = ({ type: "welcome" } & Identity & View) | ({ type: "state" } & View)
  | { type: "result"; seq: number; tick: number; code: string } | { type: "error"; code: string };

export async function joinPost(port: number, signal: AbortSignal, previous?: Identity) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  const send = (packet: object) => socket.send(JSON.stringify(packet));
  socket.onopen = () => send({ type: "join", worldId: "outpost", gameId: "outpost", token: previous?.token });
  async function read(): Promise<Reply> {
    const { done, value } = await messages.next();
    assert(!done, "Unexpected disconnect");
    const reply: Reply = JSON.parse(value[0].data);
    if ("snapshot" in reply) {
      assert(!/"(carrying|stamina|rested|token|tokenHash)":/.test(JSON.stringify(reply.snapshot)));
    }
    return reply;
  }
  const hello = await read();
  assert.equal(hello.type, "welcome");
  if (previous) assert(hello.playerId === previous.playerId && hello.token === previous.token);
  let seq = 0;
  async function act(name: string, target = "h528") {
    send({ type: "act", seq: ++seq, name, target });
    let reply = await read();
    while (reply.type === "state") reply = await read();
    assert.equal(reply.type, "result");
    assert.equal(reply.seq, seq);
    return reply;
  }
  async function state(after: number) {
    for (;;) {
      const frame = await read();
      assert.equal(frame.type, "state");
      if (frame.snapshot.tick > after) return frame;
    }
  }
  async function move(x: number, cell: string) {
    send({ type: "move", seq: ++seq, x, y: 0 });
    let frame = await state(-1);
    while (frame.self.cellId !== cell) frame = await state(frame.snapshot.tick);
  }
  return { ...hello, act, state, move };
}
