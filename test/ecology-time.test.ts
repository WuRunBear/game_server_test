import assert from "node:assert/strict";
import test from "node:test";
import { CYCLE, terrainAt } from "../game/environment.js";
import { island } from "../game/island.js";
import { TICK_MS, type EntityView, type Located } from "../src/contracts.js";

type Island = ReturnType<typeof island.create>;
type Wildlife = Located & (
  | { kind: "rabbit"; young: boolean; hungry: boolean; activity: string }
  | { kind: "thicket"; remaining: number; capacity: number }
  | { kind: "warren"; remaining: number; capacity: number; population: number; young: number }
);

const observer = { id: "observer", x: 400, y: 350 };
const start = (worldId: string) => island.create({ tick: 0, worldId, playerIds: [] });

function reload(game: Island, worldId: string, tick: number) {
  const saved = JSON.parse(JSON.stringify(game.save()));
  return island.create({ tick, worldId, playerIds: [], saved });
}

function wildlife(game: Island, at = observer) {
  const visible: EntityView[] = game.nearby(at, 160);
  return visible.filter((e): e is Wildlife =>
    e.kind === "rabbit" || e.kind === "thicket" || e.kind === "warren"
  ).sort((a, b) => a.id.localeCompare(b.id));
}

function checkHabitat(game: Island, tick: number) {
  const rows = wildlife(game);
  const rabbits = rows.filter(e => e.kind === "rabbit");
  const patches = rows.filter(e => e.kind === "thicket");
  const home = rows.find(e => e.kind === "warren");
  assert.ok(home && patches.length > 0);
  assert.equal(new Set(rows.map(e => e.id)).size, rows.length);
  assert.ok(rabbits.length > 0 && rabbits.length <= 6, `population at tick ${tick}`);
  assert.equal(home.population, rabbits.length);
  assert.equal(home.young, rabbits.filter(r => r.young).length);
  for (const e of rows) {
    assert.equal(terrainAt(e, tick), "land", `${e.id} at tick ${tick}`);
    if (e.kind === "rabbit") {
      assert.equal(typeof e.young, "boolean");
      assert.equal(typeof e.hungry, "boolean");
      assert.ok(["rest", "forage", "eat", "return"].includes(e.activity));
    } else {
      assert.equal(e.capacity, e.kind === "warren" ? 6 : 3);
      assert.ok(Number.isInteger(e.remaining) && e.remaining >= 0 && e.remaining <= e.capacity);
    }
  }
  return { rows, rabbits, patches, home };
}

test("first-day foraging consumes food and each patch regrows once when rain ends", () => {
  const game = start("island");
  const initial = checkHabitat(game, 0);
  assert.equal(initial.rabbits.length, 2);
  assert.equal(initial.home.young, 0);
  const rainEnd = game.view().weather.rainAt + 300;
  let tick = 0;
  for (const [next, activity] of [[100, "forage"], [300, "eat"], [400, "return"], [600, "rest"]] as const) {
    game.advanceEmpty(tick, next);
    assert.ok(checkHabitat(game, next).rabbits.some(r => r.activity === activity), activity);
    tick = next;
  }

  const growing = start("island");
  growing.advanceEmpty(0, rainEnd - 1);
  const before = checkHabitat(growing, rainEnd - 1).patches;
  assert.ok(before.some(p => p.remaining < p.capacity));
  growing.step(rainEnd, []);
  const after = checkHabitat(growing, rainEnd).patches;
  assert.deepEqual(after, before.map(p => ({ ...p, remaining: Math.min(p.capacity, p.remaining + 1) })));
});

test("individual ticks, a single skip and irregular skips with JSON reloads agree at event boundaries", () => {
  for (const worldId of ["island", "coast"]) {
    const running = start(worldId);
    let resumed = start(worldId);
    const events = [100, 300, 400, 600, running.view().weather.rainAt + 300];
    for (let day = 1; day <= 8; day++) events.push(day * CYCLE, day * CYCLE + 300, day * CYCLE + 600);
    const checkpoints = new Set(events.flatMap(tick => [tick - 1, tick, tick + 1]));
    let from = 0;
    for (const tick of [...checkpoints].sort((a, b) => a - b)) {
      for (let t = from + 1; t <= tick; t++) running.step(t, []);
      const expected = checkHabitat(running, tick).rows;
      const jumped = start(worldId);
      jumped.advanceEmpty(0, tick);
      assert.deepEqual(wildlife(jumped), expected, `${worldId} skip to ${tick}`);
      while (from < tick) {
        const next = Math.min(tick, from + 1 + (from * 37 + 19) % 257);
        resumed.advanceEmpty(from, next);
        resumed = reload(resumed, worldId, next);
        from = next;
      }
      assert.deepEqual(wildlife(resumed), expected, `${worldId} resume at ${tick}`);
    }
  }
});

test("young rabbits observed after the daily return grow up within two island days", () => {
  const game = start("island");
  const firstSeen = new Map<string, number>();
  let matured = false;
  let tick = 0;
  for (let day = 0; day < 31; day++) {
    const next = day * CYCLE + 600;
    game.advanceEmpty(tick, next);
    for (const rabbit of checkHabitat(game, next).rabbits) {
      const since = firstSeen.get(rabbit.id);
      if (rabbit.young && since === undefined) firstSeen.set(rabbit.id, day);
      if (since !== undefined && day >= since + 2) {
        assert.equal(rabbit.young, false);
        matured = true;
      }
    }
    tick = next;
  }
  assert.ok(matured, "at least one observed juvenile should reach adulthood");
});

test("the colony survives a full day offline and repeated weather cycles", () => {
  const worldId = "long-lived";
  const elapsed = 24 * 60 * 60 * 1000 / TICK_MS;
  const jumped = start(worldId);
  jumped.advanceEmpty(0, elapsed);
  const expected = checkHabitat(jumped, elapsed).rows;
  let game = start(worldId);
  let tick = 0;
  for (const next of [37, 31 * CYCLE + 300, 93 * CYCLE + 501, elapsed]) {
    game.advanceEmpty(tick, next);
    game = reload(game, worldId, next);
    checkHabitat(game, next);
    tick = next;
  }
  assert.deepEqual(wildlife(game), expected);
  for (let season = 0; season < 4; season++) {
    const next = tick + 31 * CYCLE;
    game.advanceEmpty(tick, next);
    checkHabitat(game, next);
    tick = next;
  }
});

test("wildlife is filtered by observer position and belongs to one world only", () => {
  const first = start("island");
  const second = start("coast");
  const untouched = structuredClone(wildlife(second));
  first.advanceEmpty(0, 300);
  const { rows, home } = checkHabitat(first, 300);
  const unchanged = structuredClone(rows);
  const edge = { ...observer, x: home.x - 160, y: home.y };
  assert.deepEqual(wildlife(first, edge), rows.filter(e => Math.hypot(e.x - edge.x, e.y - edge.y) <= 160));
  assert.deepEqual(wildlife(first, { ...observer, x: 0, y: 0 }), []);
  assert.deepEqual(wildlife(second), untouched);
  second.advanceEmpty(0, 9 * CYCLE);
  assert.deepEqual(wildlife(first), unchanged);
});
