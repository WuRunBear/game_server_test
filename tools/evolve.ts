import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { climate, type EcologySave } from "../game/ecology.js";
import { CYCLE } from "../game/environment.js";
import { createWilds, wilds } from "../game/wilds.js";
import { TICK_MS } from "../src/contracts.js";
import { World } from "../src/world.js";

const duration = 120;
const seed = "wilds";
const dayLimit = 24 * 60 * 60 * 1000 / TICK_MS / CYCLE;
const world = new World(seed, undefined, wilds);
const initial = world.save();
const state = (w: World) => w.save().game!.state as EcologySave;

// Paired run: same terrain, vegetation, water and weather, but no grazing.
const control = structuredClone(initial);
for (const cell of (control.game!.state as EcologySave).cells) cell[3] = 0;
const ungrazed = new World(seed, control, wilds);

function totals({ cells }: EcologySave) {
  let land = 0, grass = 0, moisture = 0, rabbits = 0, occupied = 0;
  for (const [z, m, g, r] of cells) {
    if (!z) continue;
    land++;
    grass += g;
    moisture += m;
    rabbits += r;
    if (r) occupied++;
  }
  return { land, grass: grass / land, moisture: moisture / land, rabbits, occupied };
}

const days = [];
const csv = ["day,season,land,rain,moisture,grass,rabbits,occupied,births,deaths,moves,grassWithoutRabbits"];
let population = 0;
console.log("无人演化    降雨  水分  草量  兔群  有兔地块  无兔对照组草量");
for (let day = 0; day <= duration; day++) {
  if (day) {
    world.advanceEmpty(CYCLE);
    ungrazed.advanceEmpty(CYCLE);
  }
  const current = state(world);
  const comparison = state(ungrazed);
  const { land, moisture, grass, rabbits, occupied } = totals(current);
  const { rain, births, deaths, moves } = current.events;
  if (day) assert.equal(population + births - deaths, rabbits);
  population = rabbits;
  assert.equal(current.day, day);
  assert.equal(rain, comparison.events.rain);
  const season = climate(day).name;
  const reference = totals(comparison).grass.toFixed(1);
  days.push({ day, season, ...current.events, cells: current.cells, ungrazed: Number(reference) });
  csv.push([day, season, land, rain, moisture.toFixed(1), grass.toFixed(1), rabbits, occupied,
    births, deaths, moves, reference].join(","));
  if (day % 10 === 0 || day === 75) {
    console.log(String(day).padStart(3), season, "  ", rain, moisture.toFixed(1), grass.toFixed(1),
      rabbits, occupied + "/" + land, "  ", reference);
  }
}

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
const counts = [];
let recovered = 0;
for (let n = 1; n <= 12; n++) {
  const sample = new World("survey-" + n, undefined, wilds);
  sample.advanceEmpty(60 * CYCLE);
  const warm = totals(state(sample));
  sample.advanceEmpty(10 * CYCLE);
  const dry = totals(state(sample));
  sample.advanceEmpty(20 * CYCLE);
  const wet = totals(state(sample));
  if (dry.grass < warm.grass && wet.grass > dry.grass) recovered++;
  sample.advanceEmpty((dayLimit - 90) * CYCLE);
  counts.push(totals(state(sample)).rabbits);
}
console.log(`另测 12 个种子，${recovered} 个在第 60→70 天草量下降、第 70→90 天回升。`);
console.log(`第 ${dayLimit} 天，12 个岛的兔群数量范围为 ${Math.min(...counts)} 至 ${Math.max(...counts)} 只。`);

const template = await readFile("client/ecology.html", "utf8");
const marker = "/*ECOLOGY_DATA*/null";
assert.equal(template.split(marker).length, 2, "Missing or repeated ecology data marker");
const data = JSON.stringify({ size: wilds.size, cols: state(world).cols, days }).replaceAll("<", "\\u003c");
const html = template.replace(marker, () => data);
await writeFile("build/ecology.html", html);
await writeFile("build/ecology.csv", "\ufeff" + csv.join("\n") + "\n");
console.log("离线回放", resolve("build/ecology.html"));
console.log("逐日数据", resolve("build/ecology.csv"));
