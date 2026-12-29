import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { climate, createEcology, type EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { FOREST } from "../game/forest.js";
import { groundCover, suitability, terrainOf } from "../game/habitat.js";
import { createWilds, wilds } from "../game/wilds.js";
import { TICK_MS } from "../src/contracts.js";
import { World } from "../src/world.js";

const duration = 240;
const seed = "wilds";
const dayLimit = 24 * 60 * 60 * 1000 / TICK_MS / CYCLE;
const world = new World(seed, undefined, wilds);
const initial = world.save();
const state = (w: World) => w.save().game!.state as EcologySave;

// Removing rabbits leaves voles as both grazers and prey.
const control = structuredClone(initial);
const noRabbits = control.game!.state as EcologySave;
for (const cell of noRabbits.cells) cell[3] = 0;
noRabbits.rabbitNutrients.fill(0);
noRabbits.rabbitEnergy.fill(0);
const rabbitFree = new World(seed, control, wilds);
const safe = structuredClone(initial);
(safe.game!.state as EcologySave).foxes = [];
const foxFree = new World(seed, safe, wilds);
const grid = state(world);
const fireFree = createEcology(grid.seed, grid.cols, 0, grid, { wildfires: false });
// Keep vegetation, canopy shade and plant water use on both islands.
const noFeedback = createEcology(grid.seed, grid.cols, 0, grid, { waterFeedback: false, litterFilter: false });
assert.deepEqual(noFeedback.save(), grid);
const habitatCover = new Uint8Array(grid.cells.length);
const drain = grid.cells.map(() => -1);
const terrain = terrainOf(grid.cells, grid.cols);
for (const site of terrain) {
  habitatCover[site.i] = site.cover;
  drain[site.i] = site.drain;
}

function totals({ cells, voles }: EcologySave) {
  let land = 0, grass = 0, moisture = 0, rabbits = 0, occupied = 0, surface = 0, flooded = 0;
  let voleCount = 0, voleOccupied = 0;
  for (const [i, [z, m, g, r, s]] of cells.entries()) {
    if (!z) continue;
    land++;
    grass += g;
    moisture += m;
    rabbits += r;
    if (r) occupied++;
    voleCount += voles[i]!;
    if (voles[i]) voleOccupied++;
    surface += s;
    if (s > 20) flooded++;
  }
  return { land, grass: grass / land, moisture: moisture / land, rabbits, occupied, surface: surface / land,
    flooded, voles: voleCount, voleOccupied };
}

const days = [];
const csv = ["day,season,land,rain,moisture,grass,rabbits,occupied,births,deaths,moves,grassWithoutRabbits," +
  "surface,flooded,suitability,foxes,kills,foxBirths,foxDeaths,foxMoves,rabbitsWithoutFoxes,grassWithoutFoxes," +
  "canopy,forested,burning,ignitions,forestedWithoutFire,nutrients,litter,rabbitNutrients,foxNutrients,rabbitEnergy,foxEnergy," +
  "voles,voleOccupied,voleBirths,voleDeaths,voleMoves,voleKills,voleNutrients,voleEnergy," +
  "volesWithoutFoxes,volesWithoutRabbits,foxesWithoutRabbits,voleKillsWithoutRabbits,litterMoved,litterToSea," +
  "groundCover,moistureWithoutCover,litterMovedWithoutCover,litterToSeaWithoutCover"];
let population = 0, voleCount = 0, predators = 0, totalKills = 0, totalVoleKills = 0, voleKillsWithoutRabbits = 0;
let previous = grid, firstFire = 0, fires = 0, sparks = 0;
let extinct: number | undefined, extinctWithoutFire: number | undefined;
const burned = new Set<number>(), burnedForest = new Set<number>(), regrown = new Set<number>();
console.log("岛日 季节  降雨  野兔  田鼠  狐狸  捕兔  捕鼠  无狐岛兔数   草量  无狐草量  无兔草量  林格  无火林格");
for (let day = 0; day <= duration; day++) {
  if (day) {
    world.advanceEmpty(CYCLE);
    rabbitFree.advanceEmpty(CYCLE);
    foxFree.advanceEmpty(CYCLE);
    fireFree.advanceTo(day);
    noFeedback.advanceTo(day);
  }
  const current = state(world);
  const comparison = state(rabbitFree);
  const withoutRabbits = totals(comparison);
  const withoutFoxes = state(foxFree);
  const baseline = totals(withoutFoxes);
  const { land, moisture, grass, rabbits, occupied, surface, flooded, voles, voleOccupied } = totals(current);
  const { rain, births, deaths, moves, kills, foxBirths, foxDeaths, foxMoves, ignitions } = current.events;
  const { voleBirths, voleDeaths, voleMoves, voleKills } = current.events;
  const protectedIsland = fireFree.view();
  const referenceWater = noFeedback.view();
  assert.equal(referenceWater.day, day);
  assert.equal(referenceWater.rain, rain);
  const moistureWithoutCover = terrain.reduce((sum, { i }) => sum + noFeedback.cell(i)[1], 0) / land;
  assert.equal(protectedIsland.rain, rain);
  assert.equal(protectedIsland.burning, 0);
  if (day) {
    assert.equal(population + births - deaths, rabbits);
    assert.equal(voleCount + voleBirths - voleDeaths, voles);
    assert.equal(predators + foxBirths - foxDeaths, current.foxes.length);
    assert(kills + voleKills <= predators);
  }
  population = rabbits;
  voleCount = voles;
  predators = current.foxes.length;
  if (!predators) extinct ??= day;
  if (!protectedIsland.foxes) extinctWithoutFire ??= day;
  totalKills += kills;
  totalVoleKills += voleKills;
  voleKillsWithoutRabbits += comparison.events.voleKills;
  assert.equal(withoutRabbits.rabbits, 0);
  assert.equal(comparison.events.kills, 0);
  assert(!comparison.rabbitNutrients.some(Boolean) && !comparison.rabbitEnergy.some(Boolean));
  assert.equal(withoutFoxes.foxes.length, 0);
  assert.equal(withoutFoxes.events.kills + withoutFoxes.events.voleKills, 0);
  assert(kills <= deaths && voleKills <= voleDeaths);
  assert.equal(current.day, day);
  assert.equal(rain, comparison.events.rain);
  assert.equal(rain, withoutFoxes.events.rain);
  const season = climate(day).name;
  const reference = withoutRabbits.grass.toFixed(1);
  // Reconstruct receipts from the actual single-step transfers. Several tributaries
  // may reach one plot, and an outlet to the sea has no receiving stock.
  const litterIn = current.cells.map(() => 0);
  const litterMoved = current.litterOut.reduce((sum, n) => sum + n, 0);
  let litterToSea = 0;
  for (const { i, drain: to } of terrain) {
    const amount = current.litterOut[i]!;
    if (!amount) continue;
    assert.notEqual(to, i);
    if (current.cells[to]![0]) litterIn[to]! += amount;
    else litterToSea += amount;
  }
  assert.equal(litterMoved, litterIn.reduce((sum, n) => sum + n, 0) + litterToSea);
  const observed = world.snapshot().game!.state as { litterMoved: number; litterToSea: number };
  assert.equal(litterMoved, observed.litterMoved);
  assert.equal(litterToSea, observed.litterToSea);
  let ratingTotal = 0, canopyTotal = 0, forested = 0, burning = 0;
  let nutrientTotal = 0, litterTotal = 0, coverTotal = 0;
  let rabbitNutrients = 0, rabbitEnergy = 0, voleNutrients = 0, voleEnergy = 0;
  const cells = current.cells.map((cell, i) => {
    const canopy = current.canopy[i]!, age = current.burnAge[i]!;
    const nutrients = current.nutrients[i]!, litter = current.litter[i]!;
    const herdNutrients = current.rabbitNutrients[i]!, herdEnergy = current.rabbitEnergy[i]!;
    rabbitNutrients += herdNutrients;
    rabbitEnergy += herdEnergy;
    voleNutrients += current.voleNutrients[i]!;
    voleEnergy += current.voleEnergy[i]!;
    const rating = suitability(cell, habitatCover[i]!, canopy, age);
    const coverage = cell[0] ? groundCover(cell[2], litter) : 0;
    coverTotal += coverage;
    ratingTotal += rating;
    canopyTotal += canopy;
    if (cell[0]) {
      nutrientTotal += nutrients;
      litterTotal += litter;
    }
    if (age === 1) {
      burned.add(i);
      burning++;
      if (previous.canopy[i]! >= FOREST) burnedForest.add(i);
    }
    if (canopy >= FOREST) {
      forested++;
      if (burnedForest.has(i)) regrown.add(i);
    }
    return [...cell, rating, canopy, age, nutrients, litter, herdNutrients, herdEnergy,
      current.voles[i]!, current.voleNutrients[i]!, current.voleEnergy[i]!, current.litterOut[i]!, litterIn[i]!, coverage];
  });
  const foxNutrients = current.foxes.reduce((sum, f) => sum + f.nutrients, 0);
  const foxEnergy = current.foxes.reduce((sum, f) => sum + f.energy, 0);
  if (burning && !firstFire) firstFire = day;
  if (!firstFire) assert.deepEqual(fireFree.save(), current);
  previous = current;
  fires += burning;
  sparks += ignitions;
  const meanRating = (ratingTotal / land).toFixed(1);
  days.push({ day, season, ...current.events, cells, foxes: current.foxes, litterMoved, litterToSea,
    groundCover: coverTotal / land, noFeedback: { moisture: moistureWithoutCover,
      litterMoved: referenceWater.litterMoved, litterToSea: referenceWater.litterToSea },
    rabbitFree: { grass: Number(reference), voles: withoutRabbits.voles, foxes: comparison.foxes.length,
      voleKills: comparison.events.voleKills },
    foxFree: { rabbits: baseline.rabbits, voles: baseline.voles, grass: baseline.grass },
    forested, burning, fireFree: { forested: protectedIsland.forested } });
  csv.push([day, season, land, rain, moisture.toFixed(1), grass.toFixed(1), rabbits, occupied,
    births, deaths, moves, reference, surface.toFixed(1), flooded, meanRating, predators, kills, foxBirths,
    foxDeaths, foxMoves, baseline.rabbits, baseline.grass.toFixed(1),
    (canopyTotal / land).toFixed(1), forested, burning, ignitions, protectedIsland.forested,
    (nutrientTotal / land).toFixed(1), (litterTotal / land).toFixed(1),
    rabbitNutrients, foxNutrients, rabbitEnergy, foxEnergy, voles, voleOccupied,
    voleBirths, voleDeaths, voleMoves, voleKills, voleNutrients, voleEnergy,
    baseline.voles, withoutRabbits.voles, comparison.foxes.length, comparison.events.voleKills,
    litterMoved, litterToSea, (coverTotal / land).toFixed(1), moistureWithoutCover.toFixed(1),
    referenceWater.litterMoved, referenceWater.litterToSea].join(","));
  if (day % 20 === 0) {
    console.log(String(day).padStart(3), season, "  ", rain, rabbits, voles, predators, kills, voleKills, baseline.rabbits,
      grass.toFixed(1), baseline.grass.toFixed(1), reference, forested, protectedIsland.forested);
  }
}
console.log(`${duration} 天主岛累计捕兔 ${totalKills} 只、捕鼠 ${totalVoleKills} 只。` +
  `无兔组仍有田鼠参与演化，累计捕鼠 ${voleKillsWithoutRabbits} 只，期末狐狸 ${state(rabbitFree).foxes.length} 只。`);
console.log(`火灾波及 ${burned.size} 格，自然起火 ${sparks} 格次，蔓延 ${fires - sparks} 格次。`);
console.log(`其中 ${burnedForest.size} 格在起火前一天已成林，${regrown.size} 格在观察期内至少重新成林一次。`);

// Compare a single jump and a restart mid-day to the recorded daily steps.
const jump = new World(seed, initial, wilds);
jump.advanceEmpty(duration * CYCLE);
assert.deepEqual(jump.save(), world.save());
const before = new World(seed, initial, wilds);
const half = (firstFire || 57) * CYCLE + 581;
before.advanceEmpty(half);
const back = new World(seed, JSON.parse(JSON.stringify(before.save())), wilds);
back.advanceEmpty(duration * CYCLE - half);
assert.deepEqual(back.save(), world.save());
console.log("逐日推进、一次补算、途中读档续跑的最终存档一致。");

// Extend both runs with only aggregate readings. Keep the interactive replay at six cycles.
for (let day = duration + 1; day <= dayLimit; day++) {
  world.advanceEmpty(CYCLE);
  fireFree.advanceTo(day);
  const live = world.snapshot().game!.state as { foxes: number; rain: number };
  const other = fireFree.view();
  assert.equal(live.rain, other.rain);
  if (!live.foxes) extinct ??= day;
  if (!other.foxes) extinctWithoutFire ??= day;
}
jump.advanceEmpty((dayLimit - duration) * CYCLE);
assert.deepEqual(jump.save(), world.save());
function outcome(label: string, saved: EcologySave, lostOn?: number) {
  const foxes = lostOn === undefined ? `狐狸 ${saved.foxes.length} 只` : `狐狸在第 ${lostOn} 天灭绝`;
  const forested = saved.canopy.filter(n => n >= FOREST).length;
  const { rabbits, voles } = totals(saved);
  console.log(`${label}第 ${saved.day} 天，林地 ${forested} 格，野兔 ${rabbits} 只，田鼠 ${voles} 只，${foxes}。`);
}
outcome("主岛", state(world), extinct);
outcome("无火组", fireFree.save(), extinctWithoutFire);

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
const counts = [], voleCounts = [], foxCounts = [], coverage = [], forestCover = [];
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
  const saved = state(sample);
  const last = totals(saved);
  forestCover.push(saved.canopy.filter(n => n >= FOREST).length / last.land * 100);
  foxCounts.push(saved.foxes.length);
  counts.push(last.rabbits);
  voleCounts.push(last.voles);
  coverage.push(last.occupied / last.land * 100);
}
console.log(`另测 12 个种子，${recovered} 个在第 60→70 天草量下降、第 70→90 天回升。`);
console.log(`前 ${duration} 天合计 ${duration * counts.length} 个岛日，兔群占地至少 95% 的有 ${crowded} 个，其中全覆盖 ${full} 个。`);
console.log(`第 ${dayLimit} 天，有兔地块占陆地的 ${Math.min(...coverage).toFixed(1)}% 至 ${Math.max(...coverage).toFixed(1)}%。`);
console.log(`第 ${dayLimit} 天，林地占陆地的 ${Math.min(...forestCover).toFixed(1)}% 至 ${Math.max(...forestCover).toFixed(1)}%。`);
console.log(`第 ${dayLimit} 天，12 个岛的兔群数量范围为 ${Math.min(...counts)} 至 ${Math.max(...counts)} 只。`);
console.log(`第 ${dayLimit} 天，12 个岛的田鼠数量范围为 ${Math.min(...voleCounts)} 至 ${Math.max(...voleCounts)} 只。`);
console.log(`第 ${dayLimit} 天，${foxCounts.filter(Boolean).length} 个岛仍有狐狸。各岛狐群数量依次为 ${foxCounts.join("、")}。`);

const template = await readFile("client/ecology.html", "utf8");
const marker = "/*ECOLOGY_DATA*/null";
assert.equal(template.split(marker).length, 2, "Missing or repeated ecology data marker");
const data = JSON.stringify({ size: wilds.size, cols: grid.cols, drain, days }).replaceAll("<", "\\u003c");
const html = template.replace(marker, () => data);
await writeFile("build/ecology.html", html);
await writeFile("build/ecology.csv", "\ufeff" + csv.join("\n") + "\n");
console.log("离线回放", resolve("build/ecology.html"));
console.log("逐日数据", resolve("build/ecology.csv"));
