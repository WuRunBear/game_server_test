import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createEcology, type EcologySave } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { foxDiagnostics } from "../game/foxes.js";

const duration = 1440;
const rabbitCount = (save: EcologySave) => save.cells.reduce((n, cell) => n + cell[3], 0);
const voleCount = (save: EcologySave) => save.voles.reduce((n, count) => n + count, 0);
const csv = ["island,strategy,day,rain,rabbits,foxes,hunts,kills,births,oldAge,starved,immature,tired,firebound,skipped,noMate,noDen,lowPrey,lowNutrients,voles,voleKills"];
type Series = [foxes: number, rabbits: number, births: number, oldAge: number, starved: number,
  noMate: number, noDen: number, lowPrey: number, voles: number, hunts: number, kills: number, voleKills: number][];

function survey(name: string, initial: EcologySave, seekMates: boolean, rain: number[]) {
  const { seed, cols } = initial;
  const island = createEcology(seed, cols, 0, initial, { seekMates });
  const strategy = seekMates ? "seek" : "baseline";
  let rabbits = rabbitCount(initial), voles = voleCount(initial);
  const series: Series = [];
  for (let day = 0; day <= duration; day++) {
    const before = island.view().foxes;
    const stats = foxDiagnostics();
    island.advanceTo(day, stats);
    const view = island.view();
    if (seekMates) assert.equal(view.rain, rain[day]);
    else rain.push(view.rain);
    rabbits += view.births - view.deaths;
    voles += view.voleBirths - view.voleDeaths;

    const { hunts, births, oldAge, starved, immature, tired, firebound, skipped, noMate, noDen, lowPrey } = stats;
    assert.equal(oldAge + starved, view.foxDeaths);
    assert.equal(births, view.foxBirths);
    assert.equal(before + births - oldAge - starved, view.foxes);
    assert(hunts <= before && hunts >= view.kills + view.voleKills);
    assert(view.kills <= view.deaths && view.voleKills <= view.voleDeaths);
    assert(rabbits >= 0 && voles >= 0);
    // Every survivor gets one turn before the newborns of this day enter the population.
    if (day) assert.equal(immature + tired + stats.lowNutrients + firebound + skipped + noMate + noDen + lowPrey + births,
      view.foxes - births);
    series.push([view.foxes, rabbits, births, oldAge, starved, noMate, noDen, lowPrey,
      voles, hunts, view.kills, view.voleKills]);
    csv.push([name, strategy, day, view.rain, rabbits, view.foxes, hunts, view.kills, births, oldAge, starved,
      immature, tired, firebound, skipped, noMate, noDen, lowPrey, stats.lowNutrients, voles, view.voleKills].join(","));
  }
  const final = island.save();
  assert.equal(rabbitCount(final), rabbits);
  assert.equal(voleCount(final), voles);
  return series;
}

function outcome(series: Series) {
  const day = series.findIndex(row => !row[0]);
  if (day < 0) return "余 " + series.at(-1)![0] + " 只";
  const lastBirth = series.findLastIndex(row => row[2] > 0);
  const tail = series.slice(Math.max(0, lastBirth) + 1, day + 1);
  const sum = (index: number) => tail.reduce((n, row) => n + row[index]!, 0);
  return "第 " + day + " 天归零，" + (lastBirth < 0 ? "初始后" : "末次出生后") +
    "衰老 " + sum(3) + "、能量耗尽 " + sum(4) + "，未找到配偶 " + sum(5) + " 次";
}

function compare(name: string) {
  const initial = createEcology(weatherSeed(name), 32, 0).save();
  const rain: number[] = [];
  const baseline = survey(name, initial, false, rain);
  const seek = survey(name, initial, true, rain);
  console.log("%s　觅食优先组 %s。寻偶组 %s。", name, outcome(baseline), outcome(seek));
  return { name, baseline, seek };
}

function summarize(group: ReturnType<typeof compare>[]) {
  const survivors = (strategy: "baseline" | "seek") => group.filter(row => row[strategy].at(-1)![0]).length;
  console.log("第 %d 天，%d 个世界中仍有狐狸的世界数，原规则 %d，寻偶规则 %d。",
    duration, group.length, survivors("baseline"), survivors("seek"));
}

console.log("对照组和寻偶组始于相同存档，每日核对天气、捕猎、繁殖和死亡。");
const islands = ["wilds", ...Array.from({ length: 12 }, (_, i) => "survey-" + (i + 1))].map(compare);
summarize(islands);
if (process.argv.includes("--extended")) {
  const extra = Array.from({ length: 24 }, (_, i) => compare("coast-" + (i + 1)));
  summarize(extra);
  islands.push(...extra);
  summarize(islands);
}

for (const strategy of ["baseline", "seek"] as const) {
  let attempts = 0, isolated = 0;
  for (const island of islands) {
    for (const [, , births, , , noMate, noDen, lowPrey] of island[strategy]) {
      isolated += noMate;
      attempts += births + noMate + noDen + lowPrey;
    }
  }
  const rate = attempts ? (100 * isolated / attempts).toFixed(1) + "%" : "无尝试";
  console.log("%s共尝试 %d 次，未遇合格配偶 %d 次（%s）。",
    strategy === "seek" ? "寻偶组" : "对照组", attempts, isolated, rate);
}

const marker = "/*FOX_DATA*/null";
const template = await readFile("client/foxes.html", "utf8");
assert.equal(template.split(marker).length, 2);
const data = JSON.stringify({ islands }).replaceAll("<", "\\u003c");
await writeFile("build/foxes.html", template.replace(marker, () => data));
await writeFile("build/foxes.csv", "\ufeff" + csv.join("\n") + "\n");
console.log("对照图", resolve("build/foxes.html"));
console.log("逐日统计", resolve("build/foxes.csv"));
