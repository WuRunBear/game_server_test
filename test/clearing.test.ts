import assert from "node:assert/strict";
import test from "node:test";
import { createEcology, MIN_GRASS } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";

const seed = weatherSeed("wilds");

test("clearing rejects invalid ground and scarce grass, and accepts exactly 15 even during recovery", () => {
  const saved = createEcology(seed, 8, 0).save();
  const i = 36;
  saved.cells[i]![2] = 15;
  saved.burnAge[i] = 5;
  saved.cells[i + 1]![2] = 14;
  const island = createEcology(seed, 8, 0, saved);
  assert.equal(MIN_GRASS, 15);
  for (const j of [NaN, Infinity, -1, i + 0.5, saved.cells.length, 0]) {
    assert.equal(island.clear(j), "not_on_land");
  }
  assert.equal(island.clear(i + 1), "depleted");
  assert.deepEqual(island.save(), saved);
  assert.equal(island.clear(i), "ok");
  assert.equal(island.cell(i)[2], 0);
  assert.equal(island.woodland(i).burnAge, 5);
  assert.equal(island.clear(i), "depleted");
});

test("clearing north of a wildfire alters its spread and the difference survives a restart", () => {
  const island = createEcology(seed, 32, 0);
  island.advanceTo(108);
  const saved = island.save();
  const control = createEcology(seed, 32, saved.day, saved);
  const cleared = createEcology(seed, 32, saved.day, saved);
  const i = 693;
  assert.equal(cleared.clear(i + saved.cols), "burning");
  assert.deepEqual(cleared.save(), saved);
  assert.equal(cleared.clear(i), "ok");
  assert(cleared.suitability(i) < control.suitability(i));
  const expected = structuredClone(saved);
  expected.cells[i]![2] = 0;
  assert.deepEqual(cleared.save(), expected);
  assert.deepEqual(control.save(), saved);

  const resumed = createEcology(seed, 32, saved.day, JSON.parse(JSON.stringify(cleared.save())));
  assert.equal(resumed.suitability(i), cleared.suitability(i));
  assert.equal(resumed.clear(i), "depleted");
  let fires = 0, firesAfterClearing = 0;
  for (let day = saved.day + 1; day <= saved.day + 14; day++) {
    control.advanceTo(day);
    resumed.advanceTo(day);
    assert.equal(control.view().rain, resumed.view().rain);
    fires += control.view().burning;
    firesAfterClearing += resumed.view().burning;
  }
  cleared.advanceTo(saved.day + 14);
  assert.deepEqual(resumed.save(), cleared.save());
  assert(firesAfterClearing < fires);
  assert(resumed.woodland(i).canopy > control.woodland(i).canopy);
  assert.equal(resumed.clear(i), "ok");
});

test("plots beside the same wildfire differ in whether the remaining litter can carry the fire", () => {
  const island = createEcology(seed, 32, 0);
  island.advanceTo(229);
  const saved = island.save();
  const { day, cols } = saved;
  const fire = 178;
  assert.equal(saved.burnAge[fire], 1);
  for (const [i, needsRaking] of [[fire + cols, false], [fire - 1, true]] as const) {
    for (const clear of [false, true]) {
      for (const rake of [false, true]) {
        const trial = createEcology(seed, 32, day, saved);
        if (clear) assert.equal(trial.clear(i), "ok");
        if (rake) assert.equal(trial.rake(i), "ok");
        const restored = createEcology(seed, 32, day, JSON.parse(JSON.stringify(trial.save())));
        const protectedPlot = clear && (rake || !needsRaking);
        restored.advanceTo(day + 1);
        assert.equal(restored.woodland(i).burnAge, protectedPlot ? 0 : 1);
        restored.advanceTo(day + 13);
        assert.equal(restored.woodland(i).canopy >= 50, protectedPlot);
      }
    }
  }
});
