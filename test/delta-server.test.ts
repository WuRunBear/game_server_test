import assert from "node:assert/strict";
import { on } from "node:events";
import test from "node:test";
import { island } from "../game/island.js";
import type { EntityView, PlayerView, Snapshot } from "../src/contracts.js";
import { startServer } from "../src/server.js";

type Changes<T> = { upsert?: T[]; remove?: string[] };
type Self = { berries: number; hunger: number };
type View = { snapshot: Required<Snapshot>; self: Self };
type Reply = ({ type: "welcome"; playerId: string; token: string } & View) | ({ type: "state" } & View)
  | { type: "result" | "error"; code: string }
  | { type: "delta"; from: number; tick: number; players?: Changes<PlayerView>; entities?: Changes<EntityView>;
      onlineCount?: number; game?: Record<string, unknown>; self?: Self };

const byId = <T extends { id: string }>(items: T[]) => new Map(items.map(item => [item.id, item]));

function apply<T extends { id: string }>(list: T[], changes?: Changes<T>) {
  if (!changes) return list;
  const rows = byId(list);
  for (const id of changes.remove ?? []) assert(rows.delete(id));
  for (const row of changes.upsert ?? []) rows.set(row.id, row);
  return [...rows.values()];
}

async function join(port: number, signal: AbortSignal, sync?: "delta", token?: string) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const queue = on(socket, "message", { signal, close: ["close", "error"] });
  const send = (message: object) => socket.send(JSON.stringify(message));
  socket.onopen = () => send({ type: "join", sync, token });
  async function read(): Promise<Reply> {
    const { done, value } = await queue.next();
    assert(!done, "Connection closed during sync");
    return JSON.parse(value[0].data);
  }
  const hello = await read();
  assert.equal(hello.type, "welcome");
  assert.equal(hello.snapshot.game.id, "island");
  return { ...hello, read, send, socket };
}

test("delta views reconstruct the legacy feed, refresh within 100 ticks and reset on rejoin",
  { timeout: 15000 }, async t => {
    const server = await startServer({
      worldId: "sync", port: 0, scenario: island, store: { async load() { return null; }, async save() {} },
    });
    t.after(() => server.close());
    const client = await join(server.port, t.signal, "delta");
    const legacy = await join(server.port, t.signal);
    let { snapshot, self } = client;
    let lastFull = snapshot.tick, deltas = 0;
    const x = () => snapshot.players.find(p => p.id === client.playerId)!.x;

    async function advance() {
      let packet = await client.read();
      while (packet.type === "result") {
        assert.equal(packet.code, "ok");
        packet = await client.read();
      }
      const previous = snapshot.tick;
      if (packet.type === "state") {
        ({ snapshot, self } = packet);
        assert(snapshot.tick - lastFull <= 100);
        lastFull = snapshot.tick;
      } else {
        assert.equal(packet.type, "delta");
        assert.equal(packet.from, previous);
        assert(packet.tick - lastFull < 100);
        deltas++;
        snapshot.tick = packet.tick;
        snapshot.players = apply(snapshot.players, packet.players);
        snapshot.entities = apply(snapshot.entities, packet.entities);
        snapshot.onlineCount = packet.onlineCount ?? snapshot.onlineCount;
        Object.assign(snapshot.game.state, packet.game);
        self = packet.self ?? self;
      }
      assert.equal(snapshot.tick, previous + 1);
    }

    // Align by tick. The clients can join on different frames.
    async function compare() {
      do { await advance(); } while (snapshot.tick <= legacy.snapshot.tick);
      let full: Reply;
      do {
        full = await legacy.read();
        assert.equal(full.type, "state");
      } while (full.snapshot.tick < snapshot.tick);
      assert.equal(full.snapshot.tick, snapshot.tick);
      assert.equal(full.self.berries, 0);
      assert.equal(snapshot.onlineCount, 2);
      assert.deepEqual(snapshot.game, full.snapshot.game);
      if (x() <= 560) {
        assert.deepEqual(byId(snapshot.players), byId(full.snapshot.players));
        assert.deepEqual(byId(snapshot.entities), byId(full.snapshot.entities));
      } else {
        assert.deepEqual(snapshot.players.map(p => p.id), [client.playerId]);
        assert.deepEqual(snapshot.entities, []);
        assert.equal(full.snapshot.entities.length, 1);
      }
    }

    async function until(matches: () => boolean) {
      do { await compare(); } while (!matches());
    }

    await compare();
    client.send({ type: "act", name: "gather", target: "bush", seq: 1 });
    await until(() => self.berries === 1);
    client.send({ type: "act", name: "drop", item: "berries", seq: 2 });
    await until(() => self.berries === 0);
    const [drop] = snapshot.entities;
    assert(drop && drop.kind === "drop");
    let seq = 0;
    for (const goal of [565, 560]) {
      while (x() !== goal) {
        const from = x();
        client.send({ type: "move", x: Math.sign(goal - from), y: 0, seq: ++seq });
        await until(() => x() !== from);
      }
    }
    assert.deepEqual(snapshot.entities, [drop]);
    const stationary = snapshot.tick;
    while (snapshot.tick < stationary + 100) await compare();
    assert(deltas > 0 && lastFull > stationary);
    assert(self.hunger < client.self.hunger);

    client.socket.close();
    for (;;) {
      const frame = await legacy.read();
      assert.equal(frame.type, "state");
      if (frame.snapshot.onlineCount === 1) break;
    }
    const back = await join(server.port, t.signal, "delta", client.token);
    assert.equal(back.playerId, client.playerId);
    assert.deepEqual(byId(back.snapshot.players), byId(snapshot.players));
    assert.deepEqual(back.snapshot.entities, [drop]);
    assert.equal(back.self.berries, 0);
  });
