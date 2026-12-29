import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE } from "../game/environment.js";
import { outpost, type OutpostSave } from "../game/outpost.js";
import { MAX_LITTER, soilDiagnostics } from "../game/soil.js";
import { audit, stores } from "../tools/budget.js";

const playerIds = ["alice", "bob"];
const start = (tick = 0, saved?: OutpostSave, stats = soilDiagnostics()) =>
  outpost.create({ tick, playerIds, ...(saved && { saved }) }, stats);
const center = (i: number) => ({ x: (i % 32 + 0.5) * 100, y: (Math.floor(i / 32) + 0.5) * 100 });
const act = (game: ReturnType<typeof start>, tick: number, name: string, i: number, id = "alice") =>
  game.act(tick, { ...center(i), id }, { name, seq: 1, target: "h" + i });
const stock = ({ camp }: OutpostSave) => camp.sites.reduce((sum, s) => sum + s.cutGrass + s.thatch, 0)
  + camp.workers.reduce((sum, w) => sum + w.carrying, 0);

test("shared piles can cross plots, labor is limited and rest depends on the shelter underfoot", () => {
  const game = start();
  const initial = stores(game.save().ecology).total;
  const use = (name: string, i: number, code = "ok") => {
    const before = game.save();
    assert.equal(act(game, 0, name, i), code);
    const after = game.save();
    assert.equal(stores(after.ecology).total + stock(after), initial);
    if (code !== "ok") assert.deepEqual(after, before);
  };
  use("take", 528, "depleted");
  use("build", 528, "not_enough_grass");
  use("drop", 528, "empty_hands");
  use("rest", 528, "not_tired");
  for (const i of [528, 529, 527]) {
    use("clear", i);
    use("take", i);
  }
  assert.equal(game.personal("alice").carrying, 100);
  use("take", 527, "bag_full");
  use("clear", 560, "exhausted");
  use("drop", 560);
  use("build", 560);
  use("build", 560, "already_built");
  const saved = game.save();
  use("rest", 527);
  assert.equal(game.personal("alice").stamina, 1);
  use("rest", 560, "already_rested");
  const other = start(0, saved);
  assert.equal(act(other, 0, "rest", 560), "ok");
  assert.equal(other.personal("alice").stamina, 3);
  assert.equal(other.personal("bob").rested, false);
  const back = start(0, JSON.parse(JSON.stringify(game.save())));
  assert.equal(act(back, 0, "rest", 560), "already_rested");
  back.advanceEmpty(0, CYCLE);
  assert.equal(act(back, CYCLE, "rest", 560), "ok");
  assert.equal(back.personal("alice").stamina, 3);
});

test("invalid camps, extra material and impossible labor or travel records cannot load", () => {
  const saved = start().save();
  const site = { cell: 528, cutGrass: 21, thatch: 30 };
  const worker = { playerId: "alice", carrying: 80, stamina: 2, restDay: 0 };
  const valid = { sites: [site], workers: [worker] };
  const load = (camp: unknown) => outpost.create({ tick: 0, playerIds, saved: { ...saved, camp } });
  for (const record of [undefined, null, {}, { ...valid, extra: 0 }, { ...valid, sites: null },
    { ...valid, workers: [worker, worker] }, { ...valid, sites: [site, site] }]) assert.throws(() => load(record));
  for (const patch of [{ cell: 0 }, { cell: 528.5 }, { cutGrass: -1 }, { cutGrass: 201 }, { thatch: 31 },
    { thatch: 0, cutGrass: 0 }, { thatch: 1.5 }, { fuel: 0 }]) {
    assert.throws(() => load({ ...valid, sites: [{ ...site, ...patch }] }));
  }
  for (const patch of [{ playerId: "missing" }, { carrying: 101 }, { carrying: -1 }, { stamina: 4 },
    { stamina: -1 }, { restDay: 1 }, { restDay: -1 }, { restDay: 0.5 }, { extra: true }]) {
    assert.throws(() => load({ ...valid, workers: [{ ...worker, ...patch }] }));
  }
  const copy = load(valid);
  site.cutGrass = worker.carrying = 0;
  const snapshot = copy.save();
  snapshot.camp.workers[0]!.carrying = snapshot.camp.sites[0]!.cutGrass = 0;
  assert.equal(stock(copy.save()), 131);
  saved.ecology.burnAge[528] = 1;
  assert.throws(() => load(valid));
  const fire = start(0, saved);
  for (const name of ["clear", "take", "drop", "build", "rest"]) {
    assert.equal(act(fire, 0, name, 528), "burning");
    assert.equal(act(fire, 0, name, 0), "not_on_land");
    assert.equal(fire.act(0, { ...center(528), id: "alice" }, { seq: 1, name, target: "h529" }), "too_far");
    assert.equal(fire.act(0, { ...center(528), id: "alice" }, { seq: 1, name, target: "h528", item: "x" }), "invalid_target");
  }
  assert.deepEqual(fire.save(), saved);
});

test("a full pile blocks a delivery and a committed cut without losing either stock", () => {
  const saved = start().save();
  saved.camp.sites.push({ cell: 529, cutGrass: 150, thatch: 0 });
  saved.camp.workers.push({ playerId: "alice", carrying: 100, stamina: 3, restDay: null });
  const game = start(0, saved);
  assert(game.submit(0, { action: "clear", target: "h529" }));
  assert.equal(act(game, 0, "drop", 529), "pile_full");
  assert.equal(game.personal("alice").carrying, 100);
  assert.equal(act(game, 0, "drop", 528), "ok");
  assert.equal(act(game, 0, "clear", 527, "bob"), "ok");
  assert.equal(act(game, 0, "take", 527, "bob"), "ok");
  assert.equal(act(game, 0, "drop", 529, "bob"), "ok");
  const before = game.save();
  assert.equal(act(game, 0, "clear", 529), "pile_full");
  assert.deepEqual(game.save(), before);
  game.advanceEmpty(0, 240);
  assert.equal(game.save().ranger.last, "pile_full");
  assert.deepEqual(game.save().ecology.cells[529], saved.ecology.cells[529]);
  assert.equal(stock(game.save()), stock(before));
});

test("the ranger uses only grass still on site at building time, including deliveries from a player", () => {
  const game = start();
  game.advanceEmpty(0, 240);
  const saved = game.save(), i = saved.ranger.cell;
  assert.equal(i, 496);
  assert.equal(saved.camp.sites[0]!.cutGrass, 65);
  for (const restorePile of [false, true]) {
    const fork = start(240, saved);
    assert.equal(act(fork, 240, "take", i), "ok");
    fork.advanceEmpty(240, 599);
    if (restorePile) assert.equal(act(fork, 599, "drop", i), "ok");
    const replay = start(599, JSON.parse(JSON.stringify(fork.save())));
    replay.advanceEmpty(599, 600);
    assert.equal(replay.save().camp.sites[0]?.thatch ?? 0, restorePile ? 30 : 0);
    assert.equal(stock(replay.save()), 65);
    replay.advanceEmpty(600, CYCLE);
    assert.equal(stock(replay.save()), restorePile ? 29 : 65);
    fork.advanceEmpty(599, CYCLE);
    assert.deepEqual(fork.save(), replay.save());
  }
});

test("an exhausted ranger chooses a nearby player shelter, remembers the walk and otherwise rests outside", () => {
  const initial = start().save();
  initial.ranger.energy = 0;
  const exposed = start(0, initial);
  exposed.advanceEmpty(0, 240);
  assert.equal(exposed.save().ranger.energy, 1);
  const game = start(0, initial);
  assert.equal(act(game, 0, "clear", 529), "ok");
  assert.equal(act(game, 0, "build", 529), "ok");
  game.advanceEmpty(0, 220);
  const saved = game.save();
  assert.deepEqual(saved.ranger.plan, { restAt: 529 });
  const walker = game.nearby({ ...center(528), id: "alice" }, 240).find(h => h.kind === "ranger");
  assert.equal(walker?.x, 1700);
  const resumed = start(220, saved);
  for (const restAt of [527, 528, 800, "529"]) {
    assert.throws(() => start(220, { ...saved, ranger: { ...saved.ranger, plan: { restAt } } } as OutpostSave));
  }
  assert.throws(() => start(199, saved));
  assert.throws(() => start(220, { ...saved, ranger: { ...saved.ranger, energy: 1 } }));
  Object.assign(saved.ranger.plan!, { restAt: 527 });
  game.advanceEmpty(220, 240);
  resumed.advanceEmpty(220, 240);
  assert.deepEqual(resumed.save(), game.save());
  assert.deepEqual(resumed.save().ranger, { cell: 529, plan: null, last: "rested", energy: 3 });
  assert.equal(resumed.personal("alice").stamina, 2);
});

test("fire turns the remaining roof into ash and loss once, with no shelter left after a restart", () => {
  const day = 25 * CYCLE;
  const world = start();
  world.advanceEmpty(0, day);
  const saved = world.save();
  saved.camp.sites.push({ cell: 814, cutGrass: 0, thatch: 30 });
  const stats = soilDiagnostics(), camp = start(day, saved, stats);
  camp.advanceEmpty(day, day + CYCLE);
  const end = camp.save();
  assert.equal(end.ecology.burnAge[814], 1);
  assert(!end.camp.sites.some(s => s.cell === 814));
  assert.equal(stats.burntStructures, 29);
  audit(stores(saved.ecology), end.ecology, stats);
  assert.equal(stock(end), stock(saved) + stats.cleared - stats.returned - stats.burntStructures);
  assert.deepEqual(start(day + CYCLE, end).save(), end);
});

test("unattended camps account for every cut unit through weathering, decomposition, spill and fire", () => {
  const initial = start().save();
  initial.camp.sites.push({ cell: 528, cutGrass: 5, thatch: 1 });
  initial.ecology.litter[528] = MAX_LITTER;
  const stats = soilDiagnostics(), opening = stores(initial.ecology);
  let camp = start(0, initial, stats), tick = 0;
  for (let day = 1; day <= 80; day++) {
    camp.advanceEmpty(tick, day * CYCLE);
    tick = day * CYCLE;
    const saved = camp.save();
    if (day === 1) {
      assert.equal(stats.overflow, 6);
      assert(!saved.camp.sites.some(s => s.cell === 528));
    }
    audit(opening, saved.ecology, stats);
    assert.equal(stock(saved), stock(initial) + stats.cleared - stats.returned - stats.burntStructures);
    if (day === 31) camp = start(tick, JSON.parse(JSON.stringify(saved)), stats);
  }
  assert(stats.returned > 6 && stats.cleared > 0);
  const repeat = start(0, initial);
  repeat.advanceEmpty(0, tick);
  assert.deepEqual(camp.save(), repeat.save());
});
