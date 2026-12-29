import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { groundCover, waterDiagnostics } from "../game/habitat.js";
import { soilDiagnostics } from "../game/soil.js";
import { audit, auditWater, stores, sum, waterStores } from "./budget.js";

const extended = process.argv.includes("--extended");
const names = ["wilds"];
if (extended) for (let i = 1; i <= 12; i++) names.push("survey-" + i);
const groups = [
  { name: "baseline", waterFeedback: false, litterFilter: false },
  { name: "water", waterFeedback: true, litterFilter: false },
  { name: "filter", waterFeedback: false, litterFilter: true },
  { name: "both", waterFeedback: true, litterFilter: true },
];
// Compare the same point in each season, including the last drought before the final rains.
const checkpoints = Array.from({ length: extended ? 145 : 25 }, (_, i) => i * 10);
const header = "island,group,day,land,groundCover,moisture,surface,soilWater,surfaceWater,dryCells,grass,litter,nutrients,poorCells," +
  "rabbits,voles,foxes,totalNutrients,rainfall,evaporated,surfaceEvaporation,infiltrated,surfaceFlow,discharged," +
  "seepage,surfaceOverflow,uptake,treeUptake,grassUptake,litterMoved,litterArrived,litterToSea,litterTrapped,leached,fireLoss," +
  "soilWaterWithoutDryFeedback";
const daily = [header], survey = [header];
const drought = { higher: 0, equal: 0, lower: 0 }, paired = { ...drought };

// A long-term control may already be drier or wetter when the drought begins.
// Switch off both effects for just this season on a copy of the current island.
function replayDrought(start: EcologySave) {
  const waterStats = waterDiagnostics(), soilStats = soilDiagnostics();
  const copy = createEcology(start.seed, start.cols, start.day, start,
    { waterFeedback: false, litterFilter: false, waterStats, soilStats });
  copy.advanceTo(start.day + 10);
  const end = copy.save();
  audit(stores(start), end, soilStats);
  return { soil: auditWater(waterStores(start), end, waterStats, soilStats).soil, rain: waterStats.rainfall };
}

console.log("主岛四组均保留植物、树荫与耗水。水分和覆盖度为陆地均值，水流和搬运为开局以来的累计量。");
console.log("组别　天　覆盖度　水分　干地格　入渗　地表流量　水入海　搬运　截留　枯落物入海");
for (const name of names) {
  const seed = weatherSeed(name);
  const initial = createEcology(seed, 32, 0).save();
  const start = stores(initial), reservoirs = waterStores(initial);
  const rainfall: number[] = [];
  const baseline: number[] = [];
  const land = initial.cells.filter(c => c[0]).length;
  const mean = (n: number) => (n / land).toFixed(1);
  const days = name === "wilds"
    ? [...Array.from({ length: 241 }, (_, i) => i), ...checkpoints.filter(day => day > 240)]
    : checkpoints;

  for (const { name: group, waterFeedback, litterFilter } of groups) {
    const water = waterDiagnostics(), soil = soilDiagnostics();
    const rules = { waterFeedback, litterFilter };
    const open = (s: EcologySave) => createEcology(seed, s.cols, s.day, s, { ...rules, waterStats: water, soilStats: soil });
    let island = open(initial);
    let dryStart: EcologySave | undefined;
    assert.deepEqual(island.save(), initial);
    for (const day of days) {
      island.advanceTo(day);
      const saved = island.save();
      const now = audit(start, saved, soil);
      const stock = auditWater(reservoirs, saved, water, soil);
      rainfall[day] ??= water.rainfall;
      assert.equal(water.rainfall, rainfall[day]);
      if (!litterFilter) assert.equal(soil.litterTrapped, 0);
      if (group === "baseline") baseline[day] = stock.soil;
      if (group === "both" && day % 40 === 20) dryStart = saved;
      let withoutDryFeedback: number | undefined;
      if (group === "both" && day % 40 === 30) {
        assert(dryStart && dryStart.day === day - 10);
        const copy = replayDrought(dryStart);
        assert.equal(copy.rain, water.rainfall - rainfall[day - 10]!);
        withoutDryFeedback = copy.soil;
        const delta = stock.soil - baseline[day]!;
        drought[delta > 0 ? "higher" : delta < 0 ? "lower" : "equal"]++;
        const immediate = stock.soil - copy.soil;
        paired[immediate > 0 ? "higher" : immediate < 0 ? "lower" : "equal"]++;
      }
      let cover = 0, dry = 0, poor = 0, rabbits = 0;
      for (const [i, [z, moisture, grass, count]] of saved.cells.entries()) {
        if (!z) continue;
        cover += groundCover(grass, saved.litter[i]!);
        if (moisture < 20) dry++;
        if (grass + saved.nutrients[i]! + saved.litter[i]! < 20) poor++;
        rabbits += count;
      }
      const row = [name, group, day, land, mean(cover), mean(stock.soil), mean(stock.surface), stock.soil, stock.surface, dry,
        now.grass, now.debris, now.available, poor, rabbits, sum(saved.voles), saved.foxes.length, now.total,
        water.rainfall, water.evaporated, water.surfaceEvaporation, water.infiltrated, water.surfaceFlow, water.discharged,
        water.seepage, water.surfaceOverflow, water.uptake, water.treeUptake, water.grassUptake,
        soil.litterMoved, soil.litterArrived, soil.litterToSea, soil.litterTrapped, soil.leached, soil.fireLoss,
        withoutDryFeedback].join(",");
      if (extended && day % 10 === 0) survey.push(row);
      if (name !== "wilds") continue;
      if (day <= 240) daily.push(row);
      if ([10, 30, 240, 720, 1430, 1440].includes(day)) {
        console.log(group, day, mean(cover), mean(stock.soil), dry, water.infiltrated, water.surfaceFlow,
          water.discharged, soil.litterMoved, soil.litterTrapped, soil.litterToSea);
      }
      if (day === 8) island = open(JSON.parse(JSON.stringify(saved)));
      if (day === 240) {
        const repeat = createEcology(seed, initial.cols, 0, initial, rules);
        repeat.advanceTo(day);
        assert.deepEqual(saved, repeat.save());
      }
    }
  }
}

const write = (path: string, rows: string[]) => writeFile(path, "\ufeff" + rows.join("\n") + "\n");
await write("build/cover.csv", daily);
console.log("已核对主岛逐日水量和养分、第 8 天读档续推与连续推进。", resolve("build/cover.csv"));
console.log("每座岛每个旱季末各计一次。两项都开与两项都关相比，土壤储水更多 %d 次、相同 %d 次、更少 %d 次。",
  drought.higher, drought.equal, drought.lower);
console.log("从每次入旱前同一份存档出发，与只关这一季相比，土壤储水更多 %d 次、相同 %d 次、更少 %d 次。",
  paired.higher, paired.equal, paired.lower);
if (extended) {
  await write("build/cover-survey.csv", survey);
  console.log("已核对 %d 座岛的四组收支与同期降水。", names.length, resolve("build/cover-survey.csv"));
}
