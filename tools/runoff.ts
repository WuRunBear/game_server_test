import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { terrainOf } from "../game/habitat.js";
import { soilDiagnostics } from "../game/soil.js";
import { audit, stores, sum } from "./budget.js";

const seed = weatherSeed("wilds");
const upstream = 371, downstream = 372;
const world = createEcology(seed, 32, 0);
world.advanceTo(129);
const initial = world.save();
const terrain = terrainOf(initial.cells, initial.cols);
assert.equal(world.flow(upstream).drainTo, "h" + downstream);
const start = stores(initial);
const rows = ["day,transport,raked,rain,sourceLitter,sourceOut,downstreamIn,downstreamOut,downstreamLitter," +
  "downstreamNutrients,downstreamGrass,downstreamRabbits,litterMoved,litterArrived,litterToSea,totalNutrients"];
const weather: number[] = [];

console.log("从主岛第 %d 天分出四组，在 h%d 保留或移走 %d 点枯落物，观察下游 h%d。",
  initial.day, upstream, initial.litter[upstream], downstream);
console.log("搬运　清理　岛日　上游流出　下游收到　下游流出　下游枯落物　养分　草");
for (const transportLitter of [true, false]) {
  for (const rake of [false, true]) {
    const stats = soilDiagnostics();
    const open = (save: EcologySave) => createEcology(seed, save.cols, save.day, save, { transportLitter, soilStats: stats });
    let island = open(initial);
    if (rake) assert.equal(island.rake(upstream), "ok");
    const repeat = createEcology(seed, initial.cols, initial.day, island.save(), { transportLitter });
    for (let day = initial.day; day <= 240; day++) {
      island.advanceTo(day);
      const saved = island.save(), view = island.view();
      const { total } = audit(start, saved, stats);
      weather[day] ??= view.rain;
      assert.equal(view.rain, weather[day]);
      const src = island.flow(upstream), dst = island.flow(downstream);
      const { nutrients, litter } = island.soil(downstream);
      const [, , grass, rabbits] = island.cell(downstream);
      const delivered = terrain.reduce((n, site) => n + island.flow(site.i).litterIn, 0);
      assert.equal(sum(saved.litterOut), view.litterMoved);
      assert.equal(delivered + view.litterToSea, view.litterMoved);
      // The initial day's flow belongs to the archive, before either intervention.
      if (!transportLitter && day > initial.day) assert.equal(view.litterMoved, 0);
      rows.push([day, +transportLitter, +rake, view.rain, island.soil(upstream).litter, src.litterOut, dst.litterIn,
        dst.litterOut, litter, nutrients, grass, rabbits, view.litterMoved, delivered, view.litterToSea, total].join(","));
      if ([130, 131, 133, 137, 240].includes(day)) {
        console.log(transportLitter ? "开" : "关", rake ? "清理" : "保留", day, src.litterOut, dst.litterIn,
          dst.litterOut, litter, nutrients, grass);
      }
      if (day === initial.day + 1) {
        island = open(JSON.parse(JSON.stringify(saved)));
        assert.deepEqual(island.view(), view);
        assert.deepEqual(island.flow(downstream), dst);
      }
    }
    repeat.advanceTo(240);
    assert.deepEqual(island.save(), repeat.save());
  }
}
await writeFile("build/runoff.csv", "\ufeff" + rows.join("\n") + "\n");
console.log("已核对每组收支、每日去向与第 %d 天重启后的状态。", initial.day + 1, resolve("build/runoff.csv"));

if (process.argv.includes("--extended")) {
  const samples = ["island,transport,day,grass,litter,nutrients,poorCells,peakLitter,rabbits,voles,foxes," +
    "litterMoved,litterArrived,litterToSea,leached,fireLoss,totalNutrients"];
  const names = ["wilds", ...Array.from({ length: 12 }, (_, i) => "survey-" + (i + 1))];
  for (const transportLitter of [false, true]) {
    let stillRabbits = 0, stillVoles = 0, stillFoxes = 0;
    for (const name of names) {
      const stats = soilDiagnostics();
      const island = createEcology(weatherSeed(name), 32, 0, undefined, { transportLitter, soilStats: stats });
      const opening = stores(island.save());
      for (const day of [0, 240, 720, 1440]) {
        island.advanceTo(day);
        const saved = island.save();
        const { grass, debris, available, total } = audit(opening, saved, stats);
        const rabbits = sum(saved.cells.map(c => c[3])), voles = sum(saved.voles), foxes = saved.foxes.length;
        const poor = saved.cells.filter(([z, , g], i) => z && g + saved.litter[i]! + saved.nutrients[i]! < 20).length;
        samples.push([name, +transportLitter, day, grass, debris, available, poor, Math.max(...saved.litter),
          rabbits, voles, foxes, stats.litterMoved, stats.litterArrived, stats.litterToSea,
          stats.leached, stats.fireLoss, total].join(","));
        if (!transportLitter) assert.equal(stats.litterMoved, 0);
        if (day === 1440) {
          stillRabbits += Number(rabbits > 0);
          stillVoles += Number(voles > 0);
          stillFoxes += Number(foxes > 0);
        }
      }
    }
    console.log("%s搬运，第 1440 天 %d 岛中仍有野兔 %d 座、田鼠 %d 座、狐狸 %d 座。",
      transportLitter ? "开启" : "关闭", names.length, stillRabbits, stillVoles, stillFoxes);
  }
  await writeFile("build/runoff-survey.csv", "\ufeff" + samples.join("\n") + "\n");
  console.log("各岛从第 0 天使用对应规则，统计搬运总量和各期存量。", resolve("build/runoff-survey.csv"));
}
