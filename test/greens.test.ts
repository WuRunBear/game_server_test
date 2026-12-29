import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE } from "../game/environment.js";
import { GREENS } from "../game/foraging.js";
import { outpost, type OutpostSave } from "../game/outpost.js";
import { soilDiagnostics } from "../game/soil.js";
import { audit, stores } from "../tools/budget.js";

const start = (tick = 0, saved?: OutpostSave, stats = soilDiagnostics()) =>
  outpost.create({ tick, playerIds: ["alice"], ...(saved && { saved }) }, stats);
const at = (i: number) => ({ id: "alice", x: (i % 32 + 0.5) * 100, y: (Math.floor(i / 32) + 0.5) * 100 });
const act = (game: ReturnType<typeof start>, tick: number, name: string, i: number) =>
  game.act(tick, at(i), { name, seq: 1, target: "h" + i });
const stock = ({ camp, greens }: OutpostSave) => greens.length * GREENS +
  camp.sites.reduce((sum, s) => sum + s.cutGrass + s.thatch, 0) + camp.workers.reduce((sum, w) => sum + w.carrying, 0);

test("picking a meal competes with wild grazers even if the uneaten meal rots overnight", () => {
  const tick = 30 * CYCLE;
  const first = start();
  first.advanceEmpty(0, tick);
  const saved = first.save(), opening = stores(saved.ecology);
  const i = 181;
  assert.equal(saved.ecology.cells[i]![2], 7);
  assert.equal(saved.ecology.cells[i]![3], 1);
  assert.equal(saved.ecology.voles[i], 3);
  const runs = ["leave", "rot", "eat"].map(choice => {
    const stats = soilDiagnostics(), game = start(tick, saved, stats);
    if (choice !== "leave") {
      assert.equal(act(game, tick, "forage", i), "ok");
      assert.equal(game.save().ecology.cells[i]![2], 3);
      assert.equal(stats.gathered, GREENS);
      if (choice === "eat") assert.equal(act(game, tick, "eat", i), "ok");
    }
    const before = game.save();
    assert.equal(stores(before.ecology).total + stock(before), opening.total + stock(saved));
    const resumed = start(tick, JSON.parse(JSON.stringify(before)), stats);
    resumed.advanceEmpty(tick, tick + CYCLE);
    const after = resumed.save();
    assert.deepEqual(after.greens, []);
    audit(opening, after.ecology, stats);
    assert.equal(stock(after), stock(saved) + stats.cleared + stats.gathered - stats.returned - stats.burntStructures);
    return { after, stats };
  });
  const [untouched, spoiled, eaten] = runs;
  assert.deepEqual(spoiled!.after.ecology, eaten!.after.ecology);
  assert.equal(untouched!.stats.grazed, spoiled!.stats.grazed + 1);
  assert.equal(untouched!.stats.voleGrazed, spoiled!.stats.voleGrazed);
  assert.deepEqual(runs.map(r => r.after.ecology.rabbitEnergy[i]), [40, 30, 30]);
});

test("walk to a shared meal survives restart with or without the last serving", () => {
  const saved = start().save();
  saved.ranger.energy = 0;
  const game = start(0, saved);
  assert.equal(act(game, 0, "forage", 529), "ok");
  game.advanceEmpty(0, 220);
  const halfway = game.save();
  assert.deepEqual(halfway.ranger.plan, { eatAt: 529 });
  const walker = game.nearby(at(528), 240).find(e => e.kind === "ranger");
  assert.equal(walker?.x, 1700);
  for (const take of [true, false]) {
    const fork = start(220, halfway);
    if (take) assert.equal(act(fork, 220, "eat", 529), "ok");
    const resumed = start(220, JSON.parse(JSON.stringify(fork.save())));
    for (let tick = 221; tick <= 240; tick++) fork.step(tick);
    resumed.advanceEmpty(220, 240);
    const end = resumed.save();
    assert.deepEqual(fork.save(), end);
    assert.deepEqual(end.greens, []);
    assert.deepEqual(end.ranger, { energy: take ? 1 : 2, cell: 529, plan: null, last: take ? "missed_meal" : "ate" });
    assert.equal(end.ecology.litter[529], saved.ecology.litter[529]! + GREENS);
    fork.advanceEmpty(240, 10 * CYCLE);
    resumed.advanceEmpty(240, 10 * CYCLE);
    assert.deepEqual(fork.save(), resumed.save());
  }
  assert.deepEqual(game.save(), halfway);
});

test("a short harvest is atomic, does not fulfill a clearing promise and cannot be duplicated", () => {
  const saved = start().save();
  saved.ecology.cells[529]![2] = 3;
  saved.ecology.cells[527]![2] = 4;
  const game = start(0, saved);
  assert.equal(act(game, 0, "forage", 529), "depleted");
  assert.equal(act(game, 0, "eat", 0), "not_on_land");
  assert.equal(game.act(0, at(528), { seq: 1, name: "forage", target: "h527" }), "too_far");
  assert.deepEqual(game.save(), saved);
  assert.equal(act(game, 0, "offer", 528), "ok");
  assert.equal(act(game, 0, "forage", 528), "ok");
  assert.equal(game.save().cooperation.offer?.witnessed, false);
  assert.equal(act(game, 0, "forage", 527), "ok");
  assert.equal(game.save().ecology.cells[527]![2], 0);
  assert.equal(act(game, 0, "clear", 527), "depleted");
  assert.deepEqual(game.save().greens, [527, 528]);
});

test("an exhausted ranger prefers shelter to food and leaves the serving available", () => {
  const shelter = start().save();
  shelter.ranger.energy = 0;
  shelter.greens = [528];
  shelter.camp.sites.push({ cell: 529, cutGrass: 0, thatch: 30 });
  const tired = start(0, shelter);
  tired.advanceEmpty(0, 240);
  assert.equal(tired.save().ranger.last, "rested");
  assert.deepEqual(tired.save().greens, [528]);
});

test("outpost rejects invalid meals and destinations while migrating a v3 shelter in use", () => {
  const saved = start().save();
  saved.ranger.energy = 0;
  const { greens, ...prior } = saved;
  const load = (tick: number, saved: object) => outpost.create({ tick, playerIds: ["alice"], saved });
  assert.throws(() => load(0, prior));
  assert.throws(() => load(0, { ...saved, version: 3 }));
  for (const greens of [[0], [529, 529], [1024], [null], {}, null]) assert.throws(() => load(0, { ...saved, greens }));
  const legacy = { ...prior, version: 3, camp: { workers: [], sites: [{ cell: 529, cutGrass: 0, thatch: 30 }] } };
  const eating = { ...saved.ranger, plan: { eatAt: 529 } };
  assert.throws(() => load(220, { ...legacy, ranger: eating }));
  const old = load(220, { ...legacy, ranger: { ...saved.ranger, plan: { restAt: 529 } } });
  old.advanceEmpty(220, 240);
  assert.equal(old.save().ranger.energy, 3);
  assert.deepEqual(old.save().greens, []);
  assert.throws(() => load(199, { ...saved, ranger: eating }));
  assert.throws(() => load(220, { ...saved, ranger: { ...eating, energy: 1 } }));
  for (const plan of [{ eatAt: 530 }, { eatAt: "529" }, { eatAt: 529, restAt: 529 }]) {
    assert.throws(() => load(220, { ...saved, ranger: { ...eating, plan } }));
  }
  saved.ecology.burnAge[529] = 1;
  assert.throws(() => load(0, { ...saved, greens: [529] }));
  assert.throws(() => load(220, { ...saved, ranger: eating }));
  assert.equal(act(start(0, saved), 0, "forage", 529), "burning");
});
