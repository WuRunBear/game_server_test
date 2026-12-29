import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE } from "../game/environment.js";
import { outpost, type OutpostSave } from "../game/outpost.js";
import { World } from "../src/world.js";

const start = (tick = 0, saved?: object) =>
  outpost.create({ tick, playerIds: ["visitor"], ...(saved !== undefined && { saved }) });
const east = { action: "clear", target: "h529" };
const rest = { action: "rest" };
const here = { id: "viewer", x: 1650, y: 1650 };
const body = (game: ReturnType<typeof start>) => game.nearby(here, 240).find(e => e.kind === "ranger");

test("only a current, local and still available choice can become the day's plan", () => {
  const game = start();
  const before = game.save();
  const view = game.observe()!;
  assert.deepEqual(view.options.map(h => h.id), ["h496", "h527", "h528", "h529", "h560"]);
  assert.deepEqual(Object.keys(view).sort(), ["cell", "day", "energy", "last", "options", "season"]);
  view.options[0]!.grass = 0;
  view.options[1]!.id = "h300";
  assert.notDeepEqual(view, game.observe());
  for (const answer of [null, "rest", {}, [rest], { ...rest, target: "h528" },
    { ...east, target: "h300" }, { ...east, target: 529 }, { ...east, amount: 40 }, { action: "build" }]) {
    assert.equal(game.submit(0, answer), false);
  }
  assert(!game.submit(1, rest));
  assert.deepEqual(game.save(), before);
  assert.equal(game.act(0, { id: "visitor", x: 1750, y: 1650 }, { name: "clear", target: "h529", seq: 1 }), "ok");
  assert(!game.submit(0, east));
  assert(game.submit(0, rest));
  assert(!game.submit(0, east));
  assert.equal(game.observe(), undefined);
  game.advanceEmpty(0, CYCLE);
  assert.equal(game.observe()?.last, "rested");
  assert(!game.submit(0, east));
  assert(game.submit(1, rest));
});

test("a committed walk survives restart and races a human through the same clear action", () => {
  const game = start();
  assert(game.submit(0, east));
  const accepted = game.save();
  accepted.ranger.plan = 496;
  game.advanceEmpty(0, 220);
  const halfway = game.save();
  assert.equal(halfway.ranger.plan, 529);
  assert.deepEqual(body(game), { id: "ranger-1", kind: "ranger", x: 1700, y: 1650,
    activity: "walking", last: "none" });
  assert(!game.nearby({ ...here, x: 1459 }, 240).some(e => e.kind === "ranger"));
  const interrupted = start(220, JSON.parse(JSON.stringify(halfway)));
  assert.deepEqual(body(interrupted), body(game));
  const player = { id: "visitor", x: 1750, y: 1650 };
  const action = { name: "clear", target: "h529", seq: 1 };
  assert.equal(interrupted.act(220, player, action), "ok");
  const resumed = start(220, interrupted.save());
  assert(!resumed.submit(0, rest));
  for (const island of [game, interrupted, resumed]) island.advanceEmpty(220, 240);
  assert.deepEqual(resumed.save(), interrupted.save());
  assert.equal(resumed.save().ranger.last, "depleted");
  assert.equal(game.save().ranger.last, "ok");
  assert.equal(game.act(240, player, action), "depleted");
  assert.deepEqual(game.save().ecology, resumed.save().ecology);
  assert.equal(game.save().ranger.cell, 529);
  assert.equal(game.save().ranger.energy, 2);
  assert.equal(game.save().ecology.cells[529]![2], 0);
  assert(halfway.ecology.cells[529]![2] > 0);
});

test("outpost v1 to v4 accept ecology v4 through v8 without losing a walk or inventing voles, food or runoff", () => {
  const game = start();
  assert(game.submit(0, east));
  game.advanceEmpty(0, 220);
  const saved = game.save();
  const { litterOut, ...previous } = saved.ecology;
  const web = { ...previous, version: 7 };
  const { voles, voleNutrients, voleEnergy, events, ...rest } = web;
  assert(voles.some(n => n > 0));
  const { voleBirths, voleDeaths, voleMoves, voleKills, ...history } = events;
  const reserves = { ...rest, version: 6, events: history };
  const { nutrients, litter, rabbitNutrients, rabbitEnergy, foxes, ...base } = reserves;
  const legacy = { ...base, version: 4, foxes: foxes.map(({ nutrients, ...fox }) => fox) };
  const soil = { ...legacy, version: 5, nutrients, litter };
  const older = structuredClone(saved);
  older.ecology.voles.fill(0);
  older.ecology.voleNutrients.fill(0);
  older.ecology.voleEnergy.fill(0);
  const withoutVoles = start(220, older);
  withoutVoles.advanceEmpty(220, CYCLE);
  game.advanceEmpty(220, CYCLE);
  for (const ecology of [legacy, soil, reserves, web, saved.ecology]) {
    const legacyPost = { version: 1, ranger: saved.ranger, ecology };
    const partners = { ...legacyPost, version: 2, cooperation: saved.cooperation };
    for (const record of [legacyPost, partners, { ...partners, version: 3, camp: saved.camp }, { ...saved, ecology }]) {
      const resumed = start(220, record);
      assert.deepEqual(resumed.save(), ecology.version >= 7 ? saved : older);
      resumed.advanceEmpty(220, CYCLE);
      assert.deepEqual(resumed.save(), (ecology.version >= 7 ? game : withoutVoles).save());
    }
  }
  for (const ecology of [{ ...legacy, litter }, { ...legacy, version: 5, nutrients },
    { ...soil, rabbitNutrients }, { ...soil, version: 6, foxes, rabbitEnergy }, { ...reserves, voles },
    { ...reserves, version: 7, events, voleNutrients, voleEnergy }, { ...web, litterOut }, previous]) {
    assert.throws(() => start(220, { ...saved, ecology }));
  }
});

test("raking litter in sight of the ranger cannot fulfill an agreement to clear living grass", () => {
  const saved = start().save();
  saved.ecology.litter[528] = 17;
  const resume = (state: OutpostSave) => outpost.create({ tick: 0, playerIds: [here.id], saved: state });
  const game = resume(saved);
  const target = "h528";
  assert.equal(game.act(0, here, { seq: 1, name: "offer", target }), "ok");
  assert(game.submit(0, east));
  assert.equal(game.act(0, here, { seq: 2, name: "rake", target }), "ok");
  const raked = game.save();
  assert.equal(raked.ecology.litter[528], 0);
  assert.deepEqual(raked.ecology.cells[528], saved.ecology.cells[528]);
  assert.equal(raked.cooperation.offer?.witnessed, false);
  const resumed = resume(raked);
  resumed.advanceEmpty(0, CYCLE);
  assert.equal(resumed.personal(here.id).lastCooperation?.result, "unconfirmed");
});

test("a missed deadline starts a local plan, fatigue forces a rest and the ranger stays out of player counts", () => {
  const game = start();
  game.advanceEmpty(0, 199);
  assert(game.observe());
  game.step(200);
  assert(!game.submit(0, rest));
  assert.equal(game.observe(), undefined);
  assert.equal(typeof game.save().ranger.plan, "number");
  game.advanceEmpty(200, 3 * CYCLE);
  assert.equal(game.save().ranger.energy, 0);
  assert.equal(game.observe(), undefined);
  const camp = game.save().camp;
  assert(camp.sites.some(s => s.cell === game.save().ranger.cell && s.thatch > 0));
  assert(!game.submit(3, east));
  game.advanceEmpty(3 * CYCLE, 4 * CYCLE);
  assert.equal(game.observe()?.energy, 3);
  assert.equal(game.observe()?.last, "rested");

  const world = new World("outpost", undefined, outpost);
  assert.deepEqual(world.snapshot().players, []);
  const { playerId } = world.connect();
  const view = world.project(playerId, world.snapshot());
  assert.equal(view.onlineCount, 1);
  assert.equal(view.players.length, 1);
  assert.equal(view.entities?.filter(e => e.kind === "ranger").length, 1);
  assert(!("ranger" in view.game!.state));
  world.disconnect(playerId);
  world.advanceEmpty(4 * CYCLE);
  assert.deepEqual(world.save().game!.state, game.save());
});

test("fire overrides exhaustion immediately, even during catch-up or with no escape", () => {
  const saved = start().save();
  saved.ranger.energy = 0;
  saved.ecology.burnAge[528] = 1;
  const game = start(0, saved);
  assert.equal(game.observe(), undefined);
  assert(!game.submit(0, rest));
  game.advanceEmpty(0, 20);
  assert.equal(body(game)?.y, 1600);
  const resumed = start(20, game.save());
  assert.deepEqual(body(resumed), body(game));
  game.advanceEmpty(20, 240);
  resumed.advanceEmpty(20, 240);
  assert.deepEqual(game.save(), resumed.save());
  assert.deepEqual(game.save().ranger, { energy: 0, cell: 496, last: "fled", plan: null });
  assert.deepEqual(game.save().ecology, saved.ecology);
  for (const i of [496, 527, 529, 560]) saved.ecology.burnAge[i] = 1;
  const trapped = start(0, saved);
  trapped.advanceEmpty(0, 240);
  assert.equal(trapped.save().ranger.last, "trapped");
  assert.equal(trapped.save().ranger.cell, 528);
});

test("the same initial order and 40 days of unattended work agree across ticks, gaps and JSON restarts", () => {
  const first = start();
  assert(first.submit(0, east));
  const initial = first.save();
  const end = CYCLE * 40 + 219;
  for (let n = 1; n <= end; n++) first.step(n);
  const fast = start(0, initial);
  fast.advanceEmpty(0, end);
  assert.deepEqual(fast.save(), first.save());
  let split = start(0, initial), from = 0;
  for (const to of [199, 200, 239, 240, 241, CYCLE, CYCLE + 203, 3 * CYCLE + 200, 24 * CYCLE, end]) {
    split.advanceEmpty(from, to);
    split = start(to, JSON.parse(JSON.stringify(split.save())));
    from = to;
  }
  assert.deepEqual(split.save(), first.save());
  assert.deepEqual(body(split), body(first));
  assert.throws(() => split.advanceEmpty(end - 1, end));
  assert.throws(() => split.advanceEmpty(end, end - 1));
});

test("reject damaged outpost records and impossible plans without replacing the save", () => {
  const saved = start().save();
  const invalid = (changes: object, tick = 0) =>
    assert.throws(() => start(tick, { ...saved, ranger: { ...saved.ranger, ...changes } }), /ranger|outpost/);
  for (const bad of [null, {}, saved.ecology, { ...saved, version: 5 }, { ...saved, ecology: null },
    { ...saved, ranger: null }, { ...saved, ecology: { ...saved.ecology, seed: 0 } }]) {
    assert.throws(() => start(0, bad as OutpostSave));
  }
  for (const patch of [{ cell: 0 }, { energy: 4 }, { last: "unknown" }, { plan: 560.5 },
    { plan: 530 }, { plan: "529" }, { plan: 529, energy: 0 }, { extra: true }]) invalid(patch);
  invalid({ plan: null }, 200);
  invalid({ plan: 529 }, 240);
  saved.ecology.burnAge[529] = 1;
  invalid({ plan: 529 });
});
