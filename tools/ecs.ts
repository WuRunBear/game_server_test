import assert from "node:assert/strict";
import { createEcology } from "../game/ecology.js";
import { weatherSeed } from "../game/environment.js";
import { createFeeding, type Backend, type FeedingSave } from "./ecs/animals.js";
import { clearing, nutrients } from "./ecs/example.js";
import { fromIsland, referenceDay } from "./ecs/reference.js";

const diets = [
  ["不取食", {}], ["只吃草", { graze: 1 }], ["只捕猎", { hunt: 76 }], ["两者都有", { graze: 1, hunt: 76 }],
] as const;
console.log("同一只实验野猪，初始能量 20，与一只兔子争最后一份草。");
for (const [name, diet] of diets) {
  const input = clearing();
  const world = createFeeding(input);
  world.setDiet(1, diet);
  const { grazed, kills, spent } = world.step();
  const result = world.save();
  assert.equal(nutrients(result), nutrients(input));
  assert.equal(spent, 18);
  console.log("%s　野猪剩余能量 %d，合计吃草 %d，捕获 %d，枯落物 %d，养分合计 %d",
    name, result.animals[0]!.energy, grazed, kills, result.sites[0]!.litter, nutrients(result));
}

const days = 5, switches = 100;
function measure(input: FeedingSave, backend: Backend, expected: FeedingSave) {
  const start = performance.now();
  const world = createFeeding(input, backend);
  const load = performance.now() - start;
  // Populate the queries before measuring membership changes and steady use.
  world.step();
  assert.deepEqual(world.save(), expected);
  const herd = expected.animals.find(a => a.graze !== undefined && a.hunt === undefined)!;
  const diet = { graze: herd.graze! };
  const change = performance.now();
  for (let i = 0; i < switches; i++) {
    world.setDiet(herd.id, {});
    world.setDiet(herd.id, diet);
  }
  const toggles = performance.now() - change;
  let overflow = 0;
  const tick = performance.now();
  for (let day = 0; day < days; day++) overflow += world.step().overflow;
  const step = (performance.now() - tick) / days;
  const save = world.save();
  assert.equal(nutrients(save) + overflow, nutrients(expected));
  return { load, toggles, step, save };
}

function median(samples: number[]) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!.toFixed(3);
}

console.log("Node %s。毫秒中位数，预热 3 轮后交替运行 11 轮。仅计动物取食阶段。", process.version);
for (const cols of [32, 128]) {
  const island = createEcology(weatherSeed("wilds"), cols, 0);
  island.advanceTo(10);
  const source = island.save(), input = fromIsland(source), expected = referenceDay(source);
  const backends: Backend[] = ["scan", "ecs"];
  type Timings = Omit<ReturnType<typeof measure>, "save">;
  const samples: Record<Backend, Timings[]> = { scan: [], ecs: [] };
  for (let round = -3; round < 11; round++) {
    let control: FeedingSave | undefined;
    for (const backend of backends.reverse()) {
      const { save, ...times } = measure(input, backend, expected);
      if (control) assert.deepEqual(save, control);
      else control = save;
      if (round >= 0) samples[backend].push(times);
    }
  }
  console.log("%d × %d 地格，%d 个群体或个体，首日与现有规则一致，后续 %d 天两种实现期末一致。",
    cols, cols, input.animals.length, days);
  for (const backend of ["scan", "ecs"] as const) {
    const runs = samples[backend];
    console.log("%s　载入 %s，%d 次移除再装回吃草能力 %s，每个取食日 %s",
      backend, median(runs.map(r => r.load)), switches, median(runs.map(r => r.toggles)), median(runs.map(r => r.step)));
  }
}
