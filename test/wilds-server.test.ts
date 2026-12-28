import assert from "node:assert/strict";
import { on } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EcologySave } from "../game/ecology.js";
import { wilds } from "../game/wilds.js";
import { TICK_MS, type EntityView, type Snapshot } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

const worldId = "wilds-test";
type Habitat = EntityView & {
  elevation: number; moisture: number; grass: number; rabbits: number; surface: number; suitability: number;
};
type View = { snapshot: Snapshot; self: { terrain: "land" | "sea"; cellId: string | null } };
type Reply = ({ type: "welcome"; playerId: string; token: string } & View)
  | ({ type: "state" } & View) | { type: "error"; code: string };

function checkView({ snapshot, self }: View, observer: string) {
  assert.equal(snapshot.game?.id, "wilds");
  const state = snapshot.game.state as { size: number; cols: number; day: number; season: unknown };
  assert.equal(state.size, 3200);
  assert.equal(state.cols, 32);
  assert.equal(state.day, Math.floor(snapshot.tick / 1200));
  assert(Object.hasOwn(state, "season"));
  const here = snapshot.players.find(p => p.id === observer)!;
  const cells = snapshot.entities as Habitat[];
  const byId = new Map(cells.map(cell => [cell.id, cell]));
  assert.equal(byId.size, cells.length);
  for (const cell of cells) {
    assert.equal(cell.kind, "habitat");
    assert(cell.x % 100 === 50 && cell.y % 100 === 50);
    assert.equal(cell.id, "h" + (Math.floor(cell.y / 100) * 32 + Math.floor(cell.x / 100)));
    assert(Math.hypot(cell.x - here.x, cell.y - here.y) <= 240);
    assert([cell.elevation, cell.moisture, cell.grass, cell.rabbits].every(Number.isFinite));
    for (const n of [cell.surface, cell.suitability]) assert(Number.isInteger(n) && n >= 0 && n <= 100);
  }
  if (self.terrain === "land") assert(self.cellId && byId.has(self.cellId));
  else assert(self.terrain === "sea" && self.cellId === null);
  return byId;
}

function checkOverlap(first: Map<string, Habitat>, second: Map<string, Habitat>) {
  const shared = [...first.keys()].filter(id => second.has(id));
  assert(shared.length > 0 && shared.length < first.size && shared.length < second.size);
  for (const id of shared) assert.deepEqual(first.get(id), second.get(id));
}

async function joinWilds(port: number, signal: AbortSignal, token?: string) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  const messages = on(socket, "message", { signal, close: ["close", "error"] });
  const send = (data: object) => socket.send(JSON.stringify(data));
  socket.onopen = () => send({ type: "join", worldId, gameId: "wilds", token });
  async function read(): Promise<Reply> {
    const { done, value } = await messages.next();
    assert(!done, "Unexpected disconnect");
    return JSON.parse(value[0].data);
  }
  const hello = await read();
  assert.equal(hello.type, "welcome");
  let view: View = hello, seq = 0;
  const x = () => view.snapshot.players.find(p => p.id === hello.playerId)!.x;
  async function state(atLeast = 0) {
    do {
      const reply = await read();
      assert.equal(reply.type, "state");
      view = reply;
    } while (view.snapshot.tick < atLeast);
    return view;
  }
  async function walkTo(goal: number) {
    while (x() < goal) {
      const from = x();
      if (++seq === 1) send({ type: "move", seq, x: 1, y: 0 });
      else send({ type: "toward", seq, x: goal, y: 1600 });
      do { await state(); } while (x() === from);
      assert(x() > from && x() <= from + 5);
    }
    assert.equal(x(), goal);
    return view;
  }
  return { ...hello, socket, state, walkTo };
}

test("wilds projects nearby habitats and persists a multi-day catch-up with nobody connected",
  { timeout: 15000 }, async t => {
    const root = resolve(tmpdir());
    const dir = await mkdtemp(join(root, "wilds-server-"));
    let now = Date.now();
    let active: Awaited<ReturnType<typeof startServer>> | undefined;
    t.after(async () => {
      try { await active?.close(); } finally {
        assert.equal(dirname(resolve(dir)), root);
        await rm(dir, { recursive: true, force: true });
      }
    });
    async function boot() {
      const store = new FileStore(dir, worldId);
      active = await startServer({ worldId, store, port: 0, scenario: wilds, now: () => now });
      return { ...active, store };
    }

    const live = await boot();
    const a = await joinWilds(live.port, t.signal);
    const b = await joinWilds(live.port, t.signal);
    assert.deepEqual(a.snapshot.players, [{ id: a.playerId, x: 1600, y: 1600 }]);
    assert.equal(a.self.terrain, "land");
    assert.equal(b.snapshot.players.length, 2);
    assert.deepEqual(checkView(a, a.playerId), checkView(b, b.playerId));

    const edge = await a.walkTo(1840);
    assert.equal(edge.snapshot.players.length, 2);
    const far = await a.walkTo(1845);
    const home = await b.state(far.snapshot.tick);
    assert.equal(home.snapshot.tick, far.snapshot.tick);
    assert.equal(far.snapshot.onlineCount, 2);
    assert.equal(home.snapshot.onlineCount, 2);
    assert.deepEqual(far.snapshot.players, [{ id: a.playerId, x: 1845, y: 1600 }]);
    assert.deepEqual(home.snapshot.players, [{ id: b.playerId, x: 1600, y: 1600 }]);
    checkOverlap(checkView(far, a.playerId), checkView(home, b.playerId));

    a.socket.close();
    b.socket.close();
    while (live.snapshot().players.length) await delay(15, undefined, { signal: t.signal });
    await live.close();
    const before = await live.store.load();
    assert(before?.version === 2 && before.size === 3200);
    const expected = new World(worldId, structuredClone(before), wilds);
    const elapsed = 6 * 1200;
    expected.advanceEmpty(elapsed);
    now += elapsed * TICK_MS;

    const idle = await boot();
    assert.deepEqual(idle.snapshot().players, []);
    assert.equal(idle.snapshot().tick, before.tick + elapsed);
    assert.deepEqual(idle.snapshot().game, expected.snapshot().game);
    await idle.close();
    const after = await idle.store.load();
    const reference = expected.save();
    assert(after?.version === 2 && reference.version === 2);
    assert.equal(after.savedAtMs, now);
    assert.equal(after.tick, reference.tick);
    assert.deepEqual(after.game.state, reference.game.state);
    assert.notDeepEqual(after.game.state, before.game.state);

    const restored = await boot();
    assert.equal(restored.snapshot().tick, after.tick);
    const visitor = await joinWilds(restored.port, t.signal, a.token);
    const resident = await joinWilds(restored.port, t.signal, b.token);
    assert.equal(visitor.playerId, a.playerId);
    assert.equal(resident.playerId, b.playerId);
    assert.deepEqual(visitor.snapshot.players, far.snapshot.players);
    assert.deepEqual(resident.snapshot.players, home.snapshot.players);
    const west = checkView(resident, resident.playerId);
    const east = checkView(visitor, visitor.playerId);
    checkOverlap(west, east);
    const saved = after.game.state as EcologySave;
    assert.equal(saved.version, 2);
    const visible = [...west.values(), ...east.values()];
    assert(visible.some(cell => cell.surface > 0), "Expected standing water after the rainy days");
    for (const cell of visible) {
      assert.deepEqual(saved.cells[Number(cell.id.slice(1))],
        [cell.elevation, cell.moisture, cell.grass, cell.rabbits, cell.surface]);
    }
  });
