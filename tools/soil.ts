import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { soilDiagnostics, type SoilDiagnostics } from "../game/soil.js";

function stores({ cells, nutrients, litter }: EcologySave) {
  let available = 0, debris = 0, grass = 0, empty = 0;
  for (const [i, cell] of cells.entries()) {
    const local = nutrients[i]! + litter[i]! + cell[2];
    assert(local >= 0 && local <= (cell[0] ? 200 : 0));
    if (cell[0] && !local) empty++;
    available += nutrients[i]!;
    debris += litter[i]!;
    grass += cell[2];
  }
  return { available, debris, grass, empty, total: available + debris + grass };
}

// Audit each pool independently so an accidental transfer cannot hide behind a balanced island total.
function audit(initial: ReturnType<typeof stores>, saved: EcologySave, stats: SoilDiagnostics) {
  const now = stores(saved);
  const { deposited, leached, decomposed, absorbed, wilted, grazed, burntGrass, burntLitter,
    ash, fireLoss, cleared, raked } = stats;
  assert.equal(now.grass, initial.grass + absorbed - wilted - grazed - burntGrass - cleared);
  assert.equal(now.debris, initial.debris + wilted + grazed - decomposed - burntLitter - raked);
  assert.equal(now.available, initial.available + deposited - leached + decomposed - absorbed + ash);
  assert.equal(ash + fireLoss, burntGrass + burntLitter);
  assert.equal(now.total, initial.total + deposited - leached - fireLoss - cleared - raked);
  return now;
}

const plot = 446;
const seed = weatherSeed("wilds");
const world = createEcology(seed, 32, 0);
world.advanceTo(30);
const checkpoint = world.save(), initial = stores(checkpoint);
const csv = ["day,group,rain,moisture,grass,nutrients,litter,rabbits,canopy,burnAge,islandGrass,islandNutrients," +
  "islandLitter," + Object.keys(soilDiagnostics()).join(",")];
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
      const { grass, available, debris } = audit(initial, saved, stats);
      const [, moisture, localGrass, rabbits] = saved.cells[plot]!;
      const { nutrients, litter } = island.soil(plot);
      csv.push([day, group, saved.events.rain, moisture, localGrass, nutrients, litter, rabbits, saved.canopy[plot],
        saved.burnAge[plot], grass, available, debris, ...Object.values(stats)].join(","));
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
console.log("已逐日核对两组天气和各项养分收支，第 37 天重启后与一次补算完全一致。", resolve("build/soil.csv"));

if (process.argv.includes("--extended")) {
  console.log("无干预长期检验。各数值为全岛库存或从开局累计的数量。");
  for (const name of ["wilds", "survey-1", "survey-3"]) {
    const soilStats = soilDiagnostics();
    const island = createEcology(weatherSeed(name), 32, 0, undefined, { soilStats });
    const start = stores(island.save());
    for (const day of [1440, 7200, 14400]) {
      island.advanceTo(day);
      const { total, empty } = audit(start, island.save(), soilStats);
      console.log("%s 第 %d 天，初始 %d + 雨带入 %d − 淋失 %d − 火损 %d = %d，三项库存全空的陆地 %d 格。",
        name, day, start.total, soilStats.deposited, soilStats.leached, soilStats.fireLoss, total, empty);
    }
  }
}
