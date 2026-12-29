import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { soilDiagnostics, type SoilDiagnostics } from "../game/soil.js";

const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);

function stores({ cells, nutrients, litter, rabbitNutrients, rabbitEnergy, foxes }: EcologySave) {
  let available = 0, debris = 0, grass = 0, empty = 0;
  for (const [i, cell] of cells.entries()) {
    const local = nutrients[i]! + litter[i]! + cell[2];
    assert(local >= 0 && local <= (cell[0] ? 200 : 0));
    assert(rabbitNutrients[i]! >= cell[3] && rabbitNutrients[i]! <= 6 * cell[3]);
    assert(rabbitEnergy[i]! >= cell[3] && rabbitEnergy[i]! <= 40 * cell[3]);
    if (cell[0] && !local) empty++;
    available += nutrients[i]!;
    debris += litter[i]!;
    grass += cell[2];
  }
  const rabbits = sum(rabbitNutrients), predators = sum(foxes.map(f => f.nutrients));
  return { available, debris, grass, empty, rabbits, predators, rabbitEnergy: sum(rabbitEnergy),
    foxEnergy: sum(foxes.map(f => f.energy)), total: available + debris + grass + rabbits + predators };
}

// Audit each pool independently so an accidental transfer cannot hide behind a balanced island total.
function audit(initial: ReturnType<typeof stores>, saved: EcologySave, stats: SoilDiagnostics) {
  const now = stores(saved);
  const { deposited, leached, decomposed, absorbed, wilted, grazed, burntGrass, burntLitter,
    ash, fireLoss, cleared, raked, overflow, rabbitWaste, rabbitCarcasses, preyNutrients, foxWaste, foxCarcasses,
    rabbitIntake, rabbitMaintenance, rabbitBirthCost, rabbitDeathEnergy, preyEnergy,
    foxIntake, foxMaintenance, foxDeathEnergy } = stats;
  assert.equal(now.grass, initial.grass + absorbed - wilted - grazed - burntGrass - cleared);
  const residues = rabbitWaste + rabbitCarcasses + foxWaste + foxCarcasses;
  assert.equal(now.debris, initial.debris + wilted + residues - overflow - decomposed - burntLitter - raked);
  assert.equal(now.available, initial.available + deposited - leached + decomposed - absorbed + ash);
  assert.equal(now.rabbits, initial.rabbits + grazed - rabbitWaste - rabbitCarcasses - preyNutrients);
  assert.equal(now.predators, initial.predators + preyNutrients - foxWaste - foxCarcasses);
  assert.equal(ash + fireLoss, burntGrass + burntLitter);
  assert.equal(now.total, initial.total + deposited - leached - fireLoss - cleared - raked - overflow);
  assert(rabbitIntake <= 14 * grazed && foxIntake * 10 <= 7 * preyEnergy);
  assert.equal(now.rabbitEnergy, initial.rabbitEnergy + rabbitIntake - rabbitMaintenance -
    rabbitBirthCost - rabbitDeathEnergy - preyEnergy);
  assert.equal(now.foxEnergy, initial.foxEnergy + foxIntake - foxMaintenance - foxDeathEnergy);
  return now;
}

const plot = 446;
const seed = weatherSeed("wilds");
const world = createEcology(seed, 32, 0);
world.advanceTo(30);
const checkpoint = world.save(), initial = stores(checkpoint);
const csv = ["day,group,rain,moisture,grass,nutrients,litter,rabbits,canopy,burnAge,islandGrass,islandNutrients," +
  "islandLitter,islandRabbitNutrients,islandFoxNutrients,islandRabbitEnergy,islandFoxEnergy," +
  Object.keys(soilDiagnostics()).join(",")];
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
      const { grass, available, debris, rabbits: herbivores, predators, rabbitEnergy, foxEnergy } = audit(initial, saved, stats);
      const [, moisture, localGrass, rabbits] = saved.cells[plot]!;
      const { nutrients, litter } = island.soil(plot);
      csv.push([day, group, saved.events.rain, moisture, localGrass, nutrients, litter, rabbits, saved.canopy[plot],
        saved.burnAge[plot], grass, available, debris, herbivores, predators, rabbitEnergy, foxEnergy,
        ...Object.values(stats)].join(","));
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
console.log("已逐日核对天气、五项养分存量和两种动物的能量收支，第 37 天重启后与一次补算完全一致。", resolve("build/soil.csv"));

// Hold founders, habitat and weather fixed. Only the initial energy per rabbit changes.
const founders = createEcology(seed, 32, 0).save();
const feeding = ["day,initialRabbitEnergy,rain,rabbits,foxes,kills,preyEnergy,foxIntake,foxMaintenance,foxEnergy"];
const weather: number[] = [];
console.log("开局每兔能量　岛日　野兔　狐狸　累计捕兔　累计摄入能量");
for (const reserve of [30, 10]) {
  const saved = { ...founders, rabbitEnergy: founders.cells.map(c => c[3] * reserve) };
  const stocks = stores(saved);
  const soilStats = soilDiagnostics();
  const island = createEcology(seed, saved.cols, 0, saved, { soilStats });
  let resumed: ReturnType<typeof createEcology> | undefined;
  let kills = 0;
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
    feeding.push([day, reserve, rain, rabbits, foxes, kills, preyEnergy, foxIntake, foxMaintenance, foxEnergy].join(","));
    if ([0, 10, 30, 120, 240].includes(day) || (!foxes && foxDeaths)) {
      console.log(reserve, day, rabbits, foxes, kills, foxIntake);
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
      console.log("%s 第 %d 天，初始 %d + 雨带入 %d − 淋失 %d − 火损 %d − 残体溢出 %d = %d，地表三项全空 %d 格。",
        name, day, start.total, soilStats.deposited, soilStats.leached, soilStats.fireLoss, soilStats.overflow, total, empty);
    }
  }
}
