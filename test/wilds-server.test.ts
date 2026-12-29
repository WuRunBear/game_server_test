import assert from "node:assert/strict";
import { on } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { groundCover, terrainOf } from "../game/habitat.js";
import { wilds } from "../game/wilds.js";
import { TICK_MS, type Action, type EntityView, type Snapshot } from "../src/contracts.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";

const worldId = "wilds-test";
type Habitat = EntityView & {
  elevation: number; moisture: number; grass: number; rabbits: number; surface: number; suitability: number;
  groundCover: number;
  canopy: number; burnAge: number; nutrients: number; litter: number; litterIn: number; litterOut: number; drainTo: string | null;
  rabbitNutrients: number; rabbitEnergy: number;
  voles: number; voleNutrients: number; voleEnergy: number;
  fox: { id: number; age: number; energy: number; nutrients: number } | null;
};
type View = { snapshot: Snapshot; self: { terrain: "land" | "sea"; cellId: string | null } };
type Reply = ({ type: "welcome"; playerId: string; token: string } & View)
  | ({ type: "state" } & View) | { type: "error"; code: string }
  | { type: "result"; seq: number; tick: number; code: string };

function checkView({ snapshot, self }: View, observer: string, saved: EcologySave) {
  assert.equal(snapshot.game?.id, "wilds");
  const state = snapshot.game.state as EcologySave["events"] & { season: string };
  const forested = saved.canopy.filter(cover => cover >= 50).length;
  const burning = saved.burnAge.filter(age => age === 1).length;
  const incoming = saved.cells.map(() => 0);
  const drains: (string | null)[] = [];
  let litterMoved = 0, litterToSea = 0;
  for (const { i, drain } of terrainOf(saved.cells, saved.cols)) {
    drains[i] = i === drain ? null : saved.cells[drain]![0] ? "h" + drain : "sea";
    const amount = saved.litterOut[i]!;
    litterMoved += amount;
    if (saved.cells[drain]![0]) incoming[drain]! += amount;
    else litterToSea += amount;
  }
  assert.equal(typeof state.season, "string");
  assert.deepEqual(state, {
    size: 3200, cols: 32, day: Math.floor(snapshot.tick / CYCLE), season: state.season,
    foxes: saved.foxes.length, forested, burning, litterMoved, litterToSea, ...saved.events,
  });
  assert(Number.isInteger(state.ignitions) && state.ignitions >= 0 && state.ignitions <= burning);
  for (const n of [state.kills, state.foxBirths, state.foxDeaths, state.foxMoves,
    state.voleKills, state.voleBirths, state.voleDeaths, state.voleMoves]) assert(Number.isInteger(n) && n >= 0);
  const hunters = saved.foxes.length - state.foxBirths + state.foxDeaths;
  assert(state.kills <= state.deaths && state.voleKills <= state.voleDeaths);
  assert(state.kills + state.voleKills <= hunters && state.foxBirths <= saved.foxes.length);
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
    assert.equal(cell.nutrients, saved.nutrients[index]);
    assert.equal(cell.litter, saved.litter[index]);
    assert.equal(cell.groundCover, groundCover(cell.grass, cell.litter));
    assert.equal(cell.litterIn, incoming[index]);
    assert.equal(cell.litterOut, saved.litterOut[index]);
    assert.equal(cell.drainTo, drains[index]);
    assert.equal(cell.rabbitNutrients, saved.rabbitNutrients[index]);
    assert.equal(cell.rabbitEnergy, saved.rabbitEnergy[index]);
    assert.equal(cell.voles, saved.voles[index]);
    assert.equal(cell.voleNutrients, saved.voleNutrients[index]);
    assert.equal(cell.voleEnergy, saved.voleEnergy[index]);
    for (const [count, stock, max] of [[cell.rabbits, cell.rabbitNutrients, 6], [cell.rabbits, cell.rabbitEnergy, 40],
      [cell.voles, cell.voleNutrients, 4], [cell.voles, cell.voleEnergy, 24]] as const) {
      assert(Number.isInteger(stock) && stock >= count && stock <= max * count);
    }
    assert.deepEqual(saved.cells[index], [cell.elevation, cell.moisture, cell.grass, cell.rabbits, cell.surface]);
    const fox = saved.foxes.find(f => f.cell === index);
    assert.deepEqual(cell.fox, fox ? { id: fox.id, age: fox.age, energy: fox.energy, nutrients: fox.nutrients } : null);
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
  let view: View = hello, seq = 0, actionSeq = 0;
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
  async function act(action: Omit<Action, "seq">) {
    send({ type: "act", seq: ++actionSeq, ...action });
    let reply = await read();
    while (reply.type === "state") reply = await read();
    assert.equal(reply.type, "result");
    assert.equal(reply.seq, actionSeq);
    return reply;
  }
  return { ...hello, socket, state, walkTo, act };
}

async function fixture(t: TestContext) {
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
  async function boot(elapsedMs = 0) {
    now += elapsedMs;
    const store = new FileStore(dir, worldId);
    active = await startServer({ worldId, store, port: 0, scenario: wilds, now: () => now });
    return { ...active, store, now };
  }
  return { boot, store: new FileStore(dir, worldId) };
}

test("wilds projects nearby habitats and persists a multi-day catch-up with nobody connected",
  { timeout: 15000 }, async t => {
    const { boot, store } = await fixture(t);
    // One fox for each exclusive view, one in the overlap and one outside both.
    const initial = new World(worldId, undefined, wilds).save();
    assert(initial.version === 2);
    const start = initial.game.state as EcologySave;
    const locations = [16 * 32 + 15, 16 * 32 + 19, 16 * 32 + 16, 12 * 32 + 16];
    start.foxes = locations.map((cell, i) => ({ id: 10 + i, cell, age: 3 + i, energy: 70 + i, nutrients: 2 + i }));
    for (const [i, cell] of locations.entries()) {
      start.cells[cell]![3] = 3;
      start.rabbitNutrients[cell] = 9 + i;
      start.rabbitEnergy[cell] = 73 + i;
      start.voles[cell] = 4 + i;
      start.voleNutrients[cell] = 10 + i;
      start.voleEnergy[cell] = 55 + i;
    }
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
    await store.save(initial);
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
    const elapsed = 6 * CYCLE;
    expected.advanceEmpty(elapsed);

    const idle = await boot(elapsed * TICK_MS);
    assert.deepEqual(idle.snapshot().players, []);
    assert.equal(idle.snapshot().tick, before.tick + elapsed);
    assert.deepEqual(idle.snapshot().game, expected.snapshot().game);
    await idle.close();
    const after = await idle.store.load();
    const reference = expected.save();
    assert(after?.version === 2 && reference.version === 2);
    assert.equal(after.savedAtMs, idle.now);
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
    assert.equal(saved.version, 8);
    assert.notDeepEqual(saved.voleEnergy, start.voleEnergy);
    const west = checkView(resident, resident.playerId, saved);
    const east = checkView(visitor, visitor.playerId, saved);
    checkOverlap(west, east);
    assert(west.get("h" + sharedFire)!.burnAge > 1, "The shared burn scar should still be recovering");
    const visible = [...west.values(), ...east.values()];
    assert(visible.some(cell => cell.surface > 0), "Expected standing water after the rainy days");
  });

test("two clients see the same inland transfer and remote sea loss across a rake and a restart",
  { timeout: 15000 }, async t => {
    const { boot, store } = await fixture(t);
    const initial = new World(worldId, undefined, wilds).save();
    assert(initial.version === 2);
    const start = initial.game.state as EcologySave;
    const land = terrainOf(start.cells, start.cols);
    const source = land.find(site => site.i === 528)!;
    const coast = land.find(site => !start.cells[site.drain]![0])!;
    assert.equal(source.drain, 529);
    for (const { i } of [source, coast]) {
      start.cells[i]![1] = start.cells[i]![4] = 100;
      start.litter[i] = 300;
    }
    const island = new World(worldId, initial, wilds);
    island.advanceEmpty(CYCLE);
    const checkpoint = island.save();
    assert(checkpoint.version === 2);
    const saved = checkpoint.game.state as EcologySave;
    const inland = saved.litterOut[source.i]!, exported = saved.litterOut[coast.i]!;
    assert(inland > 0 && exported > 0 && saved.litter[source.i]! > 200);
    await store.save(checkpoint);
    const live = await boot();
    const a = await joinWilds(live.port, t.signal);
    const b = await joinWilds(live.port, t.signal);
    const visible = checkView(a, a.playerId, saved);
    assert.deepEqual(visible, checkView(b, b.playerId, saved));
    assert.equal(visible.get("h528")?.litterOut, inland);
    assert.equal(visible.get("h528")?.drainTo, "h529");
    assert.equal(visible.get("h529")?.litterIn, inland);
    assert(!visible.has("h" + coast.i));
    const action = await a.act({ name: "rake", target: "h528" });
    assert.equal(action.code, "ok");
    saved.litter[source.i] = 0;
    const raked = checkView(await b.state(action.tick + 1), b.playerId, saved);
    assert.equal(raked.get("h528")?.litterOut, inland);
    await live.close();
    assert.deepEqual((await store.load())?.game?.state, saved);
    const restored = await boot();
    const back = await joinWilds(restored.port, t.signal, a.token);
    assert.deepEqual(checkView(back, back.playerId, saved), raked);
  });

test("only one observer can clear the occupied cell and nearby clients see it after restart",
  { timeout: 15000 }, async t => {
    const { boot, store } = await fixture(t);
    const world = new World(worldId, undefined, wilds);
    const offshore = world.connect();
    const initial = world.save();
    assert(initial.version === 2);
    Object.assign(initial.players[0]!, { x: 50, y: 50 });
    const ecology = initial.game.state as EcologySave;
    ecology.cells[528]![2] = 15;
    ecology.litter[528] = 12;
    ecology.cells[529]![2] = 30;
    ecology.burnAge[529] = 1;
    ecology.events.ignitions = 1;
    ecology.cells[530]![2] = 14;
    await store.save(initial);

    const live = await boot();
    const a = await joinWilds(live.port, t.signal);
    const b = await joinWilds(live.port, t.signal);
    const sea = await joinWilds(live.port, t.signal, offshore.token);
    assert.equal(sea.self.terrain, "sea");
    assert.equal((await sea.act({ name: "clear", target: "h0" })).code, "not_on_land");
    const clear = { name: "clear", target: "h528" };
    assert.equal(a.self.cellId, clear.target);
    assert.equal(b.self.cellId, clear.target);
    assert.equal(checkView(a, a.playerId, ecology).get(clear.target)?.groundCover, 25);
    assert.equal((await a.act({ name: "clear" })).code, "invalid_target");
    assert.equal((await a.act({ ...clear, item: "wood" })).code, "invalid_target");
    assert.equal((await a.act({ ...clear, name: "gather" })).code, "invalid_action");
    assert.equal((await a.act({ ...clear, target: "h530" })).code, "too_far");
    assert.equal(checkView(await a.state(), a.playerId, ecology).get(clear.target)?.grass, 15);

    const rake = { name: "rake", target: "h528" };
    assert.equal((await sea.act({ ...rake, target: "h0" })).code, "not_on_land");
    assert.equal((await a.act({ name: "rake" })).code, "invalid_target");
    assert.equal((await a.act({ ...rake, item: "wood" })).code, "invalid_target");
    assert.equal((await a.act({ ...rake, target: "h529" })).code, "too_far");
    const raked = await Promise.all([a.act(rake), b.act(rake)]);
    assert.deepEqual(raked.map(r => r.code).sort(), ["depleted", "ok"]);
    ecology.litter[528] = 0;
    const afterRake = Math.max(...raked.map(r => r.tick)) + 1;
    const rakedView = checkView(await a.state(afterRake), a.playerId, ecology);
    assert.deepEqual(checkView(await b.state(afterRake), b.playerId, ecology), rakedView);
    assert.equal(rakedView.get(rake.target)?.grass, 15);
    assert.equal(rakedView.get(rake.target)?.groundCover, 15);

    const results = await Promise.all([a.act(clear), b.act(clear)]);
    assert.deepEqual(results.map(r => r.code).sort(), ["depleted", "ok"]);
    const next = Math.max(...results.map(r => r.tick)) + 1;
    ecology.cells[528]![2] = 0;
    const near = checkView(await a.state(next), a.playerId, ecology);
    assert.deepEqual(checkView(await b.state(next), b.playerId, ecology), near);
    assert.equal(near.get(clear.target)?.grass, 0);
    assert.equal(near.get(clear.target)?.groundCover, 0);
    assert(!checkView(await sea.state(next), sea.playerId, ecology).has(clear.target));

    await a.walkTo(1700);
    assert.equal((await a.act({ ...rake, target: "h529" })).code, "burning");
    assert.equal((await a.act({ ...clear, target: "h529" })).code, "burning");
    await a.walkTo(1800);
    assert.equal((await a.act({ ...clear, target: "h530" })).code, "depleted");
    assert(!checkView(await a.walkTo(1890), a.playerId, ecology).has(clear.target));
    await live.close();
    const saved = await live.store.load();
    assert.deepEqual(saved?.game?.state, ecology);
    const resumed = await boot();
    const back = await joinWilds(resumed.port, t.signal, b.token);
    assert.equal(back.playerId, b.playerId);
    assert.deepEqual(checkView(back, back.playerId, ecology), near);
    assert.equal((await back.act(clear)).code, "depleted");
    assert.equal((await back.act(rake)).code, "depleted");
  });
