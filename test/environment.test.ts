import assert from "node:assert/strict";
import test from "node:test";
import {
  CYCLE, DAY, afterRain, rainTicks, terrainAt, tideAt, weatherAt, weatherSeed,
} from "../game/environment.js";

test("rain masks heat and forecasts skip changes that do not affect the weather", () => {
  assert.equal(DAY, 800);
  assert.equal(CYCLE, 1200);
  assert.deepEqual(weatherAt(0, 199), { kind: "clear", nextAt: 200, rainAt: 240 });
  assert.deepEqual(weatherAt(0, 200), { kind: "heat", nextAt: 240, rainAt: 240 });
  assert.deepEqual(weatherAt(0, 240), { kind: "rain", nextAt: 540, rainAt: 240 });
  assert.deepEqual(weatherAt(0, 540), { kind: "heat", nextAt: 640, rainAt: 1460 });
  assert.deepEqual(weatherAt(0, 640), { kind: "clear", nextAt: 1400, rainAt: 1460 });
  assert.deepEqual(weatherAt(6, 639), { kind: "rain", nextAt: 660, rainAt: 360 });
  assert.deepEqual(weatherAt(20, 640), { kind: "rain", nextAt: 940, rainAt: 640 });
  assert.deepEqual(weatherAt(30, 640), { kind: "clear", nextAt: 840, rainAt: 840 });
});

test("a world visits every rain slot, with one 300-frame storm per day", () => {
  const seed = weatherSeed("island");
  assert.equal(seed, 3479331564);
  assert.notEqual(seed, weatherSeed("coast"));
  const slots = new Set<number>();
  for (let day = 0; day < 31; day++) {
    const start = day * CYCLE;
    const rain: number = weatherAt(seed, start).rainAt;
    const slot = rain - start;
    assert.ok(slot >= 240 && slot <= 840 && slot % 20 === 0);
    slots.add(slot);
    const tomorrow: number = weatherAt(seed, start + CYCLE).rainAt;
    for (let offset = 0; offset < CYCLE; offset++) {
      const tick = start + offset;
      const { kind, nextAt, rainAt } = weatherAt(seed, tick);
      const dry = offset >= 200 && offset < 640 ? "heat" : "clear";
      assert.equal(kind, tick >= rain && tick < rain + 300 ? "rain" : dry);
      assert.equal(rainAt, tick < rain + 300 ? rain : tomorrow);
      assert.ok(nextAt > tick);
      assert.equal(weatherAt(seed, nextAt - 1).kind, kind);
      assert.notEqual(weatherAt(seed, nextAt).kind, kind);
    }
  }
  assert.equal(slots.size, 31);
});

test("rain totals exclude the start tick and their inverse matches frame-by-frame counting", () => {
  for (const from of [0, 239, 240, 479, 480, 539, 540, 1199, 1200]) {
    assert.equal(rainTicks(0, from, from), 0);
    assert.equal(afterRain(0, from, 0), from);
    let amount = 0;
    for (let tick = from + 1; tick <= from + 3 * CYCLE; tick++) {
      if (weatherAt(0, tick).kind === "rain") {
        amount++;
        assert.equal(afterRain(0, from, amount), tick);
      }
      assert.equal(rainTicks(0, from, tick), amount);
    }
  }
  assert.equal(afterRain(0, 479, 60), 539);
  assert.equal(afterRain(0, 480, 60), 1460);
  assert.throws(() => afterRain(0, 0, -1), RangeError);
  assert.throws(() => afterRain(0, 0, 1.5), RangeError);
});

test("long time skips preserve complete days and the next partial rain", () => {
  const seed = weatherSeed("coast");
  const days = 1_000_000_000;
  const end = days * CYCLE;
  assert.equal(rainTicks(seed, 0, end), days * 300);
  const tick = afterRain(seed, 0, days * 300 + 60);
  assert.equal(tick, weatherAt(seed, end).rainAt + 59);
  assert.equal(rainTicks(seed, end, tick), 60);
});

test("two tides per day reverse direction at the exact turn", () => {
  assert.deepEqual(tideAt(0), { level: 0, rising: true, turnsAt: 300 });
  assert.deepEqual(tideAt(150), { level: 0.5, rising: true, turnsAt: 300 });
  assert.deepEqual(tideAt(300), { level: 1, rising: false, turnsAt: 600 });
  assert.deepEqual(tideAt(450), { level: 0.5, rising: false, turnsAt: 600 });
  for (let tick = 0; tick < CYCLE; tick++) {
    const { level, rising, turnsAt } = tideAt(tick);
    assert.ok(level >= 0 && level <= 1);
    assert.equal(rising, tideAt(tick + 1).level > level);
    assert.equal(tideAt(tick + 600).level, level);
    assert.ok(turnsAt > tick && turnsAt <= tick + 300);
    assert.notEqual(tideAt(turnsAt).rising, rising);
  }
});

test("the shore follows the curved coast and tide changes both edges of the shallows", () => {
  assert.equal(terrainAt({ x: 206, y: 415 }, 0), "land");
  assert.equal(terrainAt({ x: 206, y: 415 }, 300), "shallows");
  assert.equal(terrainAt({ x: 181, y: 415 }, 0), "shallows");
  assert.equal(terrainAt({ x: 181, y: 415 }, 300), "sea");
  for (const tick of [0, 150, 300, 450, 600]) {
    for (const [x, y] of [[201, 415], [315.25, 287.5], [641, 404], [380, 557]] as const) {
      assert.equal(terrainAt({ x, y }, tick), "shallows");
    }
    for (const [x, y] of [[400, 400], [390, 400], [450, 400], [400, 450], [450, 450]] as const) {
      assert.equal(terrainAt({ x, y }, tick), "land");
    }
    for (const [x, y] of [[0, 0], [800, 800], [400, 200], [100, 415], [700, 415]] as const) {
      assert.equal(terrainAt({ x, y }, tick), "sea");
    }
  }
});
