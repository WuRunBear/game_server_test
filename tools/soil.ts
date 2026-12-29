import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { soilDiagnostics } from "../game/soil.js";
import { audit, stores, sum } from "./budget.js";

const plot = 446;
const seed = weatherSeed("wilds");
const world = createEcology(seed, 32, 0);
world.advanceTo(30);
const checkpoint = world.save(), initial = stores(checkpoint);
const csv = ["day,group,rain,moisture,grass,nutrients,litter,rabbits,canopy,burnAge,islandGrass,islandNutrients," +
  "islandLitter,islandRabbitNutrients,islandFoxNutrients,islandRabbitEnergy,islandFoxEnergy," +
  Object.keys(soilDiagnostics()).join(",") + ",islandVoleNutrients,islandVoleEnergy"];
const trials = ["keep", "rake"].map(group => {
  const stats = soilDiagnostics();
  const create = (save: EcologySave) => createEcology(seed, 32, save.day, save, { soilStats: stats });
  let island = create(checkpoint);
  if (group === "rake") assert.equal(island.rake(plot), "ok");
  const repeat = createEcology(seed, 32, checkpoint.day, island.save());
  return {
    sample(day: number) {
      island.advanceTo(day);
      const saved = island.save();
      const { grass, available, debris, rabbits: herbivores, predators, rabbitEnergy, foxEnergy, rodents, voleEnergy } =
        audit(initial, saved, stats);
      const [, moisture, localGrass, rabbits] = saved.cells[plot]!;
      const { nutrients, litter } = island.soil(plot);
      csv.push([day, group, saved.events.rain, moisture, localGrass, nutrients, litter, rabbits, saved.canopy[plot],
        saved.burnAge[plot], grass, available, debris, herbivores, predators, rabbitEnergy, foxEnergy,
        ...Object.values(stats), rodents, voleEnergy].join(","));
      if (day === 37) island = create(JSON.parse(JSON.stringify(saved)));
      return { rain: saved.events.rain, local: [localGrass, nutrients, litter, moisture].join(" / ") };
    },
    verify(day: number) {
      repeat.advanceTo(day);
      assert.deepEqual(island.save(), repeat.save());
    },
  };
});

console.log("从 wilds 第 30 天同一存档出发，仅在移走组清理一次 h%d 的 %d 点枯落物。", plot, checkpoint.litter[plot]);
console.log("岛日　保留组（草量 / 养分 / 枯落物 / 水分）　移走组（同序）");
for (let day = checkpoint.day; day <= 240; day++) {
  const keep = trials[0]!.sample(day), rake = trials[1]!.sample(day);
  assert.equal(keep.rain, rake.rain);
  if ([30, 35, 40, 50, 60, 70, 90, 120, 240].includes(day)) console.log(day, "　", keep.local, "　", rake.local);
}
for (const trial of trials) trial.verify(240);
await writeFile("build/soil.csv", "\ufeff" + csv.join("\n") + "\n");
console.log("已逐日核对天气、六项养分存量和三种动物的能量收支，第 37 天重启后与一次补算完全一致。", resolve("build/soil.csv"));

// Hold founders, habitat and weather fixed. Only the initial energy per rabbit changes.
const founders = createEcology(seed, 32, 0).save();
const feeding = ["day,initialRabbitEnergy,rain,rabbits,foxes,kills,preyEnergy,foxIntake,foxMaintenance,foxEnergy," +
  "voles,voleKills,volePreyEnergy,voleFoxIntake"];
const weather: number[] = [];
console.log("开局每兔能量　岛日　野兔　田鼠　狐狸　累计捕兔　累计捕鼠　累计摄入能量");
for (const reserve of [30, 10]) {
  const saved = { ...founders, rabbitEnergy: founders.cells.map(c => c[3] * reserve) };
  const stocks = stores(saved);
  const soilStats = soilDiagnostics();
  const island = createEcology(seed, saved.cols, 0, saved, { soilStats });
  let resumed: ReturnType<typeof createEcology> | undefined;
  let kills = 0, voleKills = 0;
  for (let day = 0; day <= 240; day++) {
    island.advanceTo(day);
    const state = island.save();
    const { rain, foxDeaths } = state.events;
    if (reserve === 30) weather.push(rain);
    else assert.equal(rain, weather[day]);
    const { foxEnergy } = audit(stocks, state, soilStats);
    const rabbits = sum(state.cells.map(c => c[3])), foxes = state.foxes.length;
    const { preyEnergy, foxIntake, foxMaintenance } = soilStats;
    kills += state.events.kills;
    voleKills += state.events.voleKills;
    const voles = sum(state.voles);
    feeding.push([day, reserve, rain, rabbits, foxes, kills, preyEnergy, foxIntake, foxMaintenance, foxEnergy,
      voles, voleKills, soilStats.volePreyEnergy, soilStats.voleFoxIntake].join(","));
    if ([0, 10, 30, 120, 240].includes(day) || (!foxes && foxDeaths)) {
      console.log(reserve, day, rabbits, voles, foxes, kills, voleKills, foxIntake);
    }
    if (day === 10) resumed = createEcology(seed, saved.cols, day, JSON.parse(JSON.stringify(state)));
  }
  assert(resumed);
  resumed.advanceTo(240);
  assert.deepEqual(resumed.save(), island.save());
}
await writeFile("build/feeding.csv", "\ufeff" + feeding.join("\n") + "\n");
console.log("摄食对照", resolve("build/feeding.csv"));

if (process.argv.includes("--extended")) {
  console.log("无干预长期检验。各数值为全岛库存或从开局累计的数量。");
  for (const name of ["wilds", "survey-1", "survey-3"]) {
    const soilStats = soilDiagnostics();
    const island = createEcology(weatherSeed(name), 32, 0, undefined, { soilStats });
    const start = stores(island.save());
    for (const day of [1440, 7200, 14400]) {
      island.advanceTo(day);
      const { total, empty } = audit(start, island.save(), soilStats);
      assert.equal(soilStats.overflow, 0);
      console.log("%s 第 %d 天，初始 %d + 雨带入 %d − 淋失 %d − 火损 %d − 入海 %d = %d，地表三项全空 %d 格。" +
        "陆地接收 %d，火损中流失灰烬 %d。",
        name, day, start.total, soilStats.deposited, soilStats.leached, soilStats.fireLoss, soilStats.litterToSea,
        total, empty, soilStats.litterArrived, soilStats.ashLost);
    }
  }
}
