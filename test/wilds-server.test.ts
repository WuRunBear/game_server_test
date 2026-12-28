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
  canopy: number; burnAge: number;
  fox: { id: number; age: number; energy: number } | null;
};
type View = { snapshot: Snapshot; self: { terrain: "land" | "sea"; cellId: string | null } };
type Reply = ({ type: "welcome"; playerId: string; token: string } & View)
  | ({ type: "state" } & View) | { type: "error"; code: string };

function checkView({ snapshot, self }: View, observer: string, saved: EcologySave) {
  assert.equal(snapshot.game?.id, "wilds");
  const state = snapshot.game.state as EcologySave["events"] & { season: string };
  const forested = saved.canopy.filter(cover => cover >= 50).length;
  const burning = saved.burnAge.filter(age => age === 1).length;
  assert.equal(typeof state.season, "string");
  assert.deepEqual(state, {
    size: 3200, cols: 32, day: Math.floor(snapshot.tick / 1200), season: state.season,
    foxes: saved.foxes.length, forested, burning, ...saved.events,
  });
  assert(Number.isInteger(state.ignitions) && state.ignitions >= 0 && state.ignitions <= burning);
  for (const n of [state.kills, state.foxBirths, state.foxDeaths, state.foxMoves]) assert(Number.isInteger(n) && n >= 0);
  assert(state.kills <= state.deaths && state.foxBirths <= saved.foxes.length);
  const here = snapshot.players.find(p => p.id === observer)!;
  const cells = snapshot.entities as Habitat[];
  const byId = new Map(cells.map(cell => [cell.id, cell]));
  assert.equal(byId.size, cells.length);
  for (const cell of cells) {
    assert.equal(cell.kind, "habitat");
    assert(cell.x % 100 === 50 && cell.y % 100 === 50);
    const index = Math.floor(cell.y / 100) * 32 + Math.floor(cell.x / 100);
    assert.equal(cell.id, "h" + index);
    assert(Math.hypot(cell.x - here.x, cell.y - here.y) <= 240);
    assert([cell.elevation, cell.moisture, cell.grass, cell.rabbits].every(Number.isFinite));
    for (const n of [cell.surface, cell.suitability, cell.canopy]) assert(Number.isInteger(n) && n >= 0 && n <= 100);
    assert(Number.isInteger(cell.burnAge) && cell.burnAge >= 0 && cell.burnAge <= 12);
    assert.equal(cell.canopy, saved.canopy[index]);
    assert.equal(cell.burnAge, saved.burnAge[index]);
    assert.deepEqual(saved.cells[index], [cell.elevation, cell.moisture, cell.grass, cell.rabbits, cell.surface]);
    const fox = saved.foxes.find(f => f.cell === index);
    assert.deepEqual(cell.fox, fox ? { id: fox.id, age: fox.age, energy: fox.energy } : null);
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

    // One fox for each exclusive view, one in the overlap and one outside both.
    const initial = new World(worldId, undefined, wilds).save();
    assert(initial.version === 2);
    const start = initial.game.state as EcologySave;
    const locations = [16 * 32 + 15, 16 * 32 + 19, 16 * 32 + 16, 12 * 32 + 16];
    start.foxes = locations.map((cell, i) => ({ id: 10 + i, cell, age: 3 + i, energy: 70 + i }));
    start.nextFoxId = 20;
    // A shared fire and a distant fire both count globally, but only one is visible.
    const sharedFire = 16 * 32 + 17;
    for (const i of [sharedFire, 12 * 32 + 17]) {
      start.burnAge[i] = 1;
      start.canopy[i] = 0;
    }
    start.events.ignitions = 1;
    start.canopy[15 * 32 + 15] = 49;
    start.canopy[15 * 32 + 19] = 50;
    await new FileStore(dir, worldId).save(initial);
    const live = await boot();
    const a = await joinWilds(live.port, t.signal);
    const b = await joinWilds(live.port, t.signal);
    assert.deepEqual(a.snapshot.players, [{ id: a.playerId, x: 1600, y: 1600 }]);
    assert.equal(a.self.terrain, "land");
    assert.equal(b.snapshot.players.length, 2);
    assert.deepEqual(checkView(a, a.playerId, start), checkView(b, b.playerId, start));

    const edge = await a.walkTo(1840);
    assert.equal(edge.snapshot.players.length, 2);
    const far = await a.walkTo(1845);
    const home = await b.state(far.snapshot.tick);
    assert.equal(home.snapshot.tick, far.snapshot.tick);
    assert.equal(far.snapshot.onlineCount, 2);
    assert.equal(home.snapshot.onlineCount, 2);
    assert.deepEqual(far.snapshot.players, [{ id: a.playerId, x: 1845, y: 1600 }]);
    assert.deepEqual(home.snapshot.players, [{ id: b.playerId, x: 1600, y: 1600 }]);
    const distant = checkView(far, a.playerId, start);
    const origin = checkView(home, b.playerId, start);
    checkOverlap(distant, origin);
    for (const view of [origin, distant]) {
      assert.deepEqual([...view.values()].filter(c => c.burnAge === 1).map(c => c.id), ["h" + sharedFire]);
    }
    const ids = (view: Map<string, Habitat>) => new Set([...view.values()].flatMap(c => c.fox ? [c.fox.id] : []));
    assert.deepEqual(ids(origin), new Set([10, 12]));
    assert.deepEqual(ids(distant), new Set([11, 12]));

    a.socket.close();
    b.socket.close();
    while (live.snapshot().players.length) await delay(15, undefined, { signal: t.signal });
    await live.close();
    const before = await live.store.load();
    assert(before?.version === 2 && before.size === 3200);
    assert.deepEqual(before.game.state, start);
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
    const saved = after.game.state as EcologySave;
    assert.equal(saved.version, 4);
    const west = checkView(resident, resident.playerId, saved);
    const east = checkView(visitor, visitor.playerId, saved);
    checkOverlap(west, east);
    assert(west.get("h" + sharedFire)!.burnAge > 1, "The shared burn scar should still be recovering");
    const visible = [...west.values(), ...east.values()];
    assert(visible.some(cell => cell.surface > 0), "Expected standing water after the rainy days");
  });
