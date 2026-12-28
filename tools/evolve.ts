import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { climate, type EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { suitability, terrainOf } from "../game/habitat.js";
import { createWilds, wilds } from "../game/wilds.js";
import { TICK_MS } from "../src/contracts.js";
import { World } from "../src/world.js";

const duration = 240;
const seed = "wilds";
const dayLimit = 24 * 60 * 60 * 1000 / TICK_MS / CYCLE;
const world = new World(seed, undefined, wilds);
const initial = world.save();
const state = (w: World) => w.save().game!.state as EcologySave;

// Each control differs from the reference at day zero by just one species.
const control = structuredClone(initial);
for (const cell of (control.game!.state as EcologySave).cells) cell[3] = 0;
const ungrazed = new World(seed, control, wilds);
const safe = structuredClone(initial);
(safe.game!.state as EcologySave).foxes = [];
const foxFree = new World(seed, safe, wilds);
const grid = state(world);
const cover = new Uint8Array(grid.cells.length);
for (const site of terrainOf(grid.cells, grid.cols)) cover[site.i] = site.cover;

function totals({ cells }: EcologySave) {
  let land = 0, grass = 0, moisture = 0, rabbits = 0, occupied = 0, surface = 0, flooded = 0;
  for (const [z, m, g, r, s] of cells) {
    if (!z) continue;
    land++;
    grass += g;
    moisture += m;
    rabbits += r;
    if (r) occupied++;
    surface += s;
    if (s > 20) flooded++;
  }
  return { land, grass: grass / land, moisture: moisture / land, rabbits, occupied, surface: surface / land, flooded };
}

const days = [];
const csv = ["day,season,land,rain,moisture,grass,rabbits,occupied,births,deaths,moves,grassWithoutRabbits," +
  "surface,flooded,suitability,foxes,kills,foxBirths,foxDeaths,foxMoves,rabbitsWithoutFoxes,grassWithoutFoxes"];
let population = 0, predators = 0, lastHungryDay = 0, totalKills = 0;
console.log("岛日 季节  降雨  兔群  狐狸  捕兔  无狐岛兔数   草量  无狐草量  无兔草量");
for (let day = 0; day <= duration; day++) {
  if (day) {
    world.advanceEmpty(CYCLE);
    ungrazed.advanceEmpty(CYCLE);
    foxFree.advanceEmpty(CYCLE);
  }
  const current = state(world);
  const comparison = state(ungrazed);
  const withoutFoxes = state(foxFree);
  const baseline = totals(withoutFoxes);
  const { land, moisture, grass, rabbits, occupied, surface, flooded } = totals(current);
  const { rain, births, deaths, moves, kills, foxBirths, foxDeaths, foxMoves } = current.events;
  if (day) {
    assert.equal(population + births - deaths, rabbits);
    assert.equal(predators + foxBirths - foxDeaths, current.foxes.length);
  }
  population = rabbits;
  predators = current.foxes.length;
  totalKills += kills;
  if (comparison.foxes.length) lastHungryDay = day;
  assert.equal(comparison.events.kills, 0);
  assert.equal(withoutFoxes.foxes.length, 0);
  assert(kills <= deaths);
  assert.equal(current.day, day);
  assert.equal(rain, comparison.events.rain);
  assert.equal(rain, withoutFoxes.events.rain);
  const season = climate(day).name;
  const reference = totals(comparison).grass.toFixed(1);
  let ratingTotal = 0;
  const cells = current.cells.map((cell, i) => {
    const rating = suitability(cell, cover[i]!);
    ratingTotal += rating;
    return [...cell, rating];
  });
  const meanRating = (ratingTotal / land).toFixed(1);
  days.push({ day, season, ...current.events, cells, ungrazed: Number(reference), foxes: current.foxes,
    foxFree: { rabbits: baseline.rabbits, grass: baseline.grass } });
  csv.push([day, season, land, rain, moisture.toFixed(1), grass.toFixed(1), rabbits, occupied,
    births, deaths, moves, reference, surface.toFixed(1), flooded, meanRating, predators, kills, foxBirths,
    foxDeaths, foxMoves, baseline.rabbits, baseline.grass.toFixed(1)].join(","));
  if (day % 20 === 0) {
    console.log(String(day).padStart(3), season, "  ", rain, rabbits, predators, kills, baseline.rabbits,
      grass.toFixed(1), baseline.grass.toFixed(1), reference);
  }
}
console.log(`${duration} 天累计捕兔 ${totalKills} 只。无兔组最后出现狐狸的日期为第 ${lastHungryDay} 天。`);

// Compare a single jump and a restart mid-day to the recorded daily steps.
const jump = new World(seed, initial, wilds);
jump.advanceEmpty(duration * CYCLE);
assert.deepEqual(jump.save(), world.save());
const before = new World(seed, initial, wilds);
const half = 57 * CYCLE + 581;
before.advanceEmpty(half);
const back = new World(seed, JSON.parse(JSON.stringify(before.save())), wilds);
back.advanceEmpty(duration * CYCLE - half);
assert.deepEqual(back.save(), world.save());
console.log("逐日推进、一次补算、途中读档续跑的最终存档一致。");

function benchmark(cols: number) {
  const scenario = createWilds(cols);
  const timings = [];
  let bytes = 0;
  for (let run = 0; run < 6; run++) {
    const instance = new World(seed, undefined, scenario);
    const start = performance.now();
    instance.advanceEmpty(dayLimit * CYCLE);
    const ms = performance.now() - start;
    if (run > 0) timings.push(ms);
    bytes = Buffer.byteLength(JSON.stringify(instance.save()));
  }
  const median = timings.sort((a, b) => a - b)[2]!;
  console.log(`${scenario.size} × ${scenario.size}，补算 ${dayLimit} 个岛日耗时中位数 ${median.toFixed(1)} ms，空服存档 ${bytes} 字节。`);
}
console.log("仅测无人内存补算，预热一次后测五次，不含读写、建图、快照、网络或客户端。");
benchmark(8);
benchmark(32);

// Check that the main island's response is not confined to one particular weather sequence.
const counts = [], foxCounts = [], coverage = [];
let recovered = 0, full = 0, crowded = 0;
for (let n = 1; n <= 12; n++) {
  const sample = new World("survey-" + n, undefined, wilds);
  const grass: number[] = [];
  for (let day = 1; day <= duration; day++) {
    sample.advanceEmpty(CYCLE);
    const result = totals(state(sample));
    grass[day] = result.grass;
    if (result.occupied === result.land) full++;
    if (result.occupied / result.land >= 0.95) crowded++;
  }
  if (grass[70]! < grass[60]! && grass[90]! > grass[70]!) recovered++;
  sample.advanceEmpty((dayLimit - duration) * CYCLE);
  const last = totals(state(sample));
  foxCounts.push(state(sample).foxes.length);
  counts.push(last.rabbits);
  coverage.push(last.occupied / last.land * 100);
}
console.log(`另测 12 个种子，${recovered} 个在第 60→70 天草量下降、第 70→90 天回升。`);
console.log(`前 ${duration} 天合计 ${duration * counts.length} 个岛日，兔群占地至少 95% 的有 ${crowded} 个，其中全覆盖 ${full} 个。`);
console.log(`第 ${dayLimit} 天，有兔地块占陆地的 ${Math.min(...coverage).toFixed(1)}% 至 ${Math.max(...coverage).toFixed(1)}%。`);
console.log(`第 ${dayLimit} 天，12 个岛的兔群数量范围为 ${Math.min(...counts)} 至 ${Math.max(...counts)} 只。`);
console.log(`第 ${dayLimit} 天，${foxCounts.filter(Boolean).length} 个岛仍有狐狸。各岛狐群数量依次为 ${foxCounts.join("、")}。`);

const template = await readFile("client/ecology.html", "utf8");
const marker = "/*ECOLOGY_DATA*/null";
assert.equal(template.split(marker).length, 2, "Missing or repeated ecology data marker");
const data = JSON.stringify({ size: wilds.size, cols: grid.cols, days }).replaceAll("<", "\\u003c");
const html = template.replace(marker, () => data);
await writeFile("build/ecology.html", html);
await writeFile("build/ecology.csv", "\ufeff" + csv.join("\n") + "\n");
console.log("离线回放", resolve("build/ecology.html"));
console.log("逐日数据", resolve("build/ecology.csv"));
