import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { soilDiagnostics } from "../game/soil.js";
import { foxDiagnostics } from "../game/foxes.js";
import { audit, stores, sum } from "./budget.js";

const extended = process.argv.includes("--extended");
const duration = extended ? 1440 : 240;
const groups = ["rabbits", "competition", "web", "voles"] as const;
const rows = ["island,group,day,rain,grass,rabbits,voles,foxes,rabbitEnergy,voleEnergy,foxEnergy,totalNutrients," +
  "rabbitGrazed,voleGrazed,contested,rabbitDisplaced,voleDisplaced,hunts,kills,voleKills,voleOnlyKills," +
  "foxIntake,voleFoxIntake,foxBirths,noMate,noDen,lowPrey,voleBirths,voleStarved,voleOtherDeaths,lastVoleBirth," +
  "voleGroupCells,lastVoleKill"];

function run(name: string, group: typeof groups[number], founders: EcologySave, rain: number[]) {
  const { seed, cols } = founders;
  // Removing the entire founder stock also removes its nutrients and energy.
  const initial = structuredClone(founders);
  if (group === "rabbits") {
    initial.voles.fill(0);
    initial.voleNutrients.fill(0);
    initial.voleEnergy.fill(0);
  } else if (group === "voles") {
    for (const cell of initial.cells) cell[3] = 0;
    initial.rabbitNutrients.fill(0);
    initial.rabbitEnergy.fill(0);
  }
  const start = stores(initial);
  const stats = soilDiagnostics(), pack = foxDiagnostics();
  const huntVoles = group !== "competition";
  const open = (save: EcologySave) => createEcology(seed, cols, save.day, save, { huntVoles, soilStats: stats });
  let island = open(initial);
  let kills = 0, voleKills = 0, voleLoss = 0, foxLoss = 0;
  let voleBirths = 0, voleDeaths = 0, lastVoleBirth = 0, lastVoleKill = 0;
  const rabbitsIn = (s: EcologySave) => s.cells.reduce((total, c) => total + c[3], 0);
  let rabbits = rabbitsIn(initial), voles = sum(initial.voles), foxes = initial.foxes.length;
  for (let day = 0; day <= duration; day++) {
    island.advanceTo(day, pack);
    const state = island.save(), e = state.events;
    const now = audit(start, state, stats);
    if (group === "rabbits") rain.push(e.rain);
    else assert.equal(e.rain, rain[day]);
    assert(e.kills + e.voleKills <= foxes && e.kills <= e.deaths && e.voleKills <= e.voleDeaths);
    kills += e.kills;
    voleKills += e.voleKills;
    voleBirths += e.voleBirths;
    voleDeaths += e.voleDeaths;
    if (e.voleBirths) lastVoleBirth = day;
    if (e.voleKills) lastVoleKill = day;
    const voleGroupCells = state.voles.reduce((n, count) => n + Number(count >= 2), 0);
    const voleOtherDeaths = voleDeaths - voleKills - stats.voleStarved;
    assert(voleOtherDeaths >= 0);
    rabbits += e.births - e.deaths;
    voles += e.voleBirths - e.voleDeaths;
    foxes += e.foxBirths - e.foxDeaths;
    assert.equal(rabbits, rabbitsIn(state));
    assert.equal(voles, sum(state.voles));
    assert.equal(foxes, state.foxes.length);
    assert(pack.hunts >= kills + voleKills && stats.voleOnlyKills <= voleKills);
    if (!huntVoles) assert.equal(voleKills + stats.voleFoxIntake, 0);
    if (group === "rabbits") assert.equal(voles + stats.contested + stats.voleGrazed, 0);
    if (group === "voles") assert.equal(rabbits + stats.contested + kills + stats.grazed - stats.voleGrazed, 0);
    if (voleLoss) assert.equal(voles, 0);
    if (foxLoss) assert.equal(foxes, 0);
    if (!voles && e.voleDeaths) voleLoss = day;
    if (!foxes && e.foxDeaths) foxLoss = day;
    rows.push([name, group, day, e.rain, now.grass, rabbits, voles, foxes, now.rabbitEnergy, now.voleEnergy,
      now.foxEnergy, now.total, stats.grazed - stats.voleGrazed, stats.voleGrazed, stats.contested,
      stats.rabbitDisplaced, stats.voleDisplaced, pack.hunts, kills, voleKills, stats.voleOnlyKills,
      stats.foxIntake, stats.voleFoxIntake, pack.births, pack.noMate, pack.noDen, pack.lowPrey,
      voleBirths, stats.voleStarved, voleOtherDeaths, lastVoleBirth, voleGroupCells, lastVoleKill].join(","));
    if (name === "wilds" && [0, 10, 30, 120, 240, 1440].includes(day)) {
      console.log(group, day, rabbits, voles, foxes, stats.contested, kills, voleKills, stats.voleOnlyKills,
        stats.foxIntake, stats.voleFoxIntake);
    }
    if (day === 37) island = open(JSON.parse(JSON.stringify(state)));
  }
  const uninterrupted = createEcology(seed, cols, 0, initial, { huntVoles });
  uninterrupted.advanceTo(duration);
  assert.deepEqual(island.save(), uninterrupted.save());
  if (name === "wilds" && group !== "rabbits") {
    console.log("%s 田鼠末次出生在第 %d 天，累计出生 %d 只。能量耗尽 %d 只，被捕 %d 只，其他死亡 %d 只。",
      group, lastVoleBirth, voleBirths, stats.voleStarved, voleKills, voleDeaths - voleKills - stats.voleStarved);
  }
  return { voles, foxes, voleLoss, foxLoss };
}

console.log("主岛各列为组别、岛日、野兔、田鼠、狐狸、累计争食格次、捕兔、捕鼠、无兔格捕鼠、总摄入能量、来自田鼠的能量。");
const names = ["wilds"];
if (extended) for (let n = 1; n <= 12; n++) names.push("survey-" + n);
const results = names.map(name => {
  const initial = createEcology(weatherSeed(name), 32, 0).save();
  const rain: number[] = [];
  if (name === "wilds") console.log("田鼠初始数量 %d，携带养分 %d、能量 %d。",
    sum(initial.voles), sum(initial.voleNutrients), sum(initial.voleEnergy));
  const runs = groups.map(group => run(name, group, initial, rain));
  if (extended) console.log("%s　无田鼠、仅争食、食物网、无野兔各组的田鼠和狐狸消失日（— 表示未发生）", name,
    runs.map(r => [r.voleLoss || "—", r.foxLoss || "—"].join("/")).join("　"));
  return runs;
});
for (const [i, group] of groups.entries()) {
  console.log("%s 第 %d 天，%d 座岛中有田鼠 %d 座，有狐狸 %d 座。", group, duration, results.length,
    results.filter(r => r[i]!.voles).length, results.filter(r => r[i]!.foxes).length);
}
await writeFile("build/foodweb.csv", "\ufeff" + rows.join("\n") + "\n");
console.log("天气、取食、种群和收支已逐日核对，第 37 天重启后与连续推进一致。", resolve("build/foodweb.csv"));
