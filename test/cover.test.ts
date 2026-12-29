import assert from "node:assert/strict";
import test from "node:test";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { groundCover, terrainOf, waterDay, waterDiagnostics, type Cell } from "../game/habitat.js";
import { createSoil, MAX_LITTER, soilDiagnostics } from "../game/soil.js";
import { audit, auditWater, stores, waterStores } from "../tools/budget.js";

test("litter protects only exposed ground and saturates even on a deep deposit", () => {
  assert.equal(groundCover(0, 0), 0);
  assert.equal(groundCover(40, 20), 52);
  assert.equal(groundCover(40, 70), 82);
  assert.equal(groundCover(0, MAX_LITTER), 70);
  assert.equal(groundCover(40, MAX_LITTER), 82);
  assert.equal(groundCover(100, MAX_LITTER), 100);
});

function coast({ grass = 80, litter = 40, moisture = 25, surface = 0, rain = 60, heat = 9,
                 waterFeedback = true, litterFilter = true, transportLitter = true } = {}) {
  const cells: Cell[] = [[40, moisture, grass, 0, surface], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0]];
  const stats = soilDiagnostics();
  const soil = createSoil(cells, 1, undefined, stats, { transportLitter });
  soil.deposit(0, litter);
  const water = waterDay(cells, terrainOf(cells, 2), new Int32Array(4), 1, heat, () => rain, soil,
    undefined, { waterFeedback, litterFilter });
  const cell = cells[0]!;
  assert.equal(moisture + surface + rain,
    cell[1] + cell[4] + water.evaporated + water.uptake + water.seepage + water.discharged);
  assert.equal(litter + stats.wilted, soil.litterAt(0) + stats.decomposed + stats.litterToSea);
  return { water, cell, stats, out: soil.flowAt(0).litterOut };
}

test("ground cover increases infiltration and slows runoff but cannot fill saturated pores twice", () => {
  const exposed = coast({ waterFeedback: false }), protectedSite = coast();
  assert.equal(protectedSite.water.evaporated, exposed.water.evaporated);
  assert.equal(protectedSite.water.infiltrated, exposed.water.infiltrated + 5);
  assert(protectedSite.water.discharged < exposed.water.discharged);
  assert(protectedSite.cell[4] > exposed.cell[4]);
  assert.equal(coast({ moisture: 100 }).water.infiltrated, 0);
  assert.equal(coast({ moisture: 99 }).water.infiltrated, 1);
  assert.deepEqual(coast({ grass: 0, litter: 0 }), coast({ grass: 0, litter: 0, waterFeedback: false }));
});

test("mulch reduces evaporation only below the surface, with no extra water on dry soil", () => {
  const dry = { rain: 0, grass: 0, litter: 70 };
  const bare = coast({ ...dry, litter: 0 }), mulched = coast(dry);
  assert.equal(mulched.water.evaporated, bare.water.evaporated - 1);
  assert.equal(mulched.water.surfaceFlow, 0);
  assert.equal(mulched.stats.litterTrapped, 0);
  const pond = coast({ ...dry, surface: 8 });
  assert.equal(pond.water.surfaceEvaporation, 8);
  assert.equal(pond.water.evaporated, 8);
  assert.equal(coast({ ...dry, moisture: 0 }).water.evaporated, 0);
  assert.equal(coast({ ...dry, moisture: 0 }).cell[1], 0);
});

test("tree transpiration and actual grass growth draw from the same soil water", () => {
  for (const moisture of [0, 1, 50]) {
    const cells: Cell[] = [[40, moisture, 10, 0, 0]];
    const soil = createSoil(cells, 1);
    const water = waterDay(cells, terrainOf(cells, 1), new Int32Array(1), 1, 0, () => 0, soil, Uint8Array.of(80));
    const [, remaining, grass] = cells[0]!;
    assert.equal(water.treeUptake, Math.min(moisture, 2));
    assert.equal(water.grassUptake, Math.ceil(Math.max(0, grass - 10) / 3));
    assert.equal(water.grassUptake > 0, moisture === 50);
    assert.equal(remaining + water.treeUptake + water.grassUptake, moisture);
  }
});

test("stems trap only movable litter at a fixed discharge and never consume it twice", () => {
  const storm = { moisture: 100, surface: 90, rain: 40 };
  const open = coast({ ...storm, litterFilter: false }), filtered = coast(storm);
  assert.equal(open.water.discharged, filtered.water.discharged);
  assert.equal(open.out, Math.floor(open.water.discharged / 4));
  assert.equal(open.stats.litterTrapped, 0);
  assert(filtered.out > 0 && filtered.out < open.out);
  assert.equal(filtered.stats.litterTrapped + filtered.out, open.out);
  assert.equal(filtered.stats.litterToSea, filtered.out);
  assert.deepEqual(filtered, coast(storm));
  assert.equal(coast({ ...storm, grass: 0 }).stats.litterTrapped, 0);
  const stopped = coast({ ...storm, transportLitter: false });
  assert.equal(stopped.out + stopped.stats.litterTrapped, 0);
  assert.equal(stopped.water.discharged, filtered.water.discharged);
});

test("raking a real plot before the dry season changes its next morning evaporation and later moisture", () => {
  const seed = weatherSeed("wilds"), i = 439;
  const world = createEcology(seed, 32, 0);
  world.advanceTo(20);
  const save = world.save();
  for (const waterFeedback of [true, false]) {
    const keep = createEcology(seed, 32, 20, save, { waterFeedback });
    const rake = createEcology(seed, 32, 20, save, { waterFeedback });
    assert.equal(rake.rake(i), "ok");
    assert.equal(rake.rake(i), "depleted");
    assert(keep.groundCover(i) > rake.groundCover(i));
    assert.deepEqual(keep.cell(i), rake.cell(i));
    for (const day of [21, 22, 30]) {
      keep.advanceTo(day);
      rake.advanceTo(day);
      assert.equal(keep.view().rain, rake.view().rain);
      if (day < 30) assert.equal(keep.cell(i)[2], rake.cell(i)[2]);
      if (waterFeedback) assert(keep.cell(i)[1] > rake.cell(i)[1]);
      else assert.deepEqual(keep.cell(i), rake.cell(i));
    }
  }
  assert.deepEqual(world.save(), save);
});

test("separate soil, surface and nutrient budgets survive a wet restart with every combination of rules", () => {
  const seed = weatherSeed("wilds"), initial = createEcology(seed, 16, 0).save();
  const start = stores(initial), reservoirs = waterStores(initial);
  for (const waterFeedback of [true, false]) for (const litterFilter of [true, false]) {
    const waterStats = waterDiagnostics(), soilStats = soilDiagnostics();
    const rules = { waterFeedback, litterFilter };
    const open = (s: EcologySave) => createEcology(seed, s.cols, s.day, s, { ...rules, soilStats, waterStats });
    let world = open(initial), restarted = false;
    for (let day = 1; day <= 40; day++) {
      world.advanceTo(day);
      const saved = world.save();
      auditWater(reservoirs, saved, waterStats, soilStats);
      audit(start, saved, soilStats);
      if (!restarted && world.view().litterMoved) {
        const view = world.view();
        world = open(JSON.parse(JSON.stringify(saved)));
        assert.deepEqual(world.view(), view);
        assert.deepEqual(world.save(), saved);
        restarted = true;
      }
    }
    assert(restarted);
    assert.equal(soilStats.litterTrapped > 0, litterFilter);
    const uninterrupted = createEcology(seed, 16, 0, undefined, rules);
    uninterrupted.advanceTo(40);
    assert.deepEqual(world.save(), uninterrupted.save());
  }
});
