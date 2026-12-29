import assert from "node:assert/strict";
import { CYCLE } from "../game/environment.js";
import { outpost, type OutpostSave } from "../game/outpost.js";
import { wilds } from "../game/wilds.js";
import { World } from "../src/world.js";

const duration = 240;
const policies = ["休息", "自主巡护", "仅清理无兔的干地"] as const;
type Order = { action: "rest" } | { action: "clear"; target: string };

// Intervene through the same movement and action commands as an ordinary client.
function shareHarvest() {
  const world = new World("outpost", undefined, outpost);
  const { playerId, token } = world.connect();
  for (let tick = 0; tick < 240; tick++) world.step();
  const first = world.save();
  const harvest = (first.game!.state as OutpostSave).camp.sites[0]!;
  console.log("第 240 帧，巡林员在 h%d 割下 %d 点草料。", harvest.cell, harvest.cutGrass);
  for (const move of [false, true]) {
    const trial = new World("outpost", first, outpost);
    trial.connect(token);
    let seq = 0;
    const act = (name: string, target: string) =>
      assert.equal(trial.act(playerId, { seq: ++seq, name, target }).code, "ok");
    if (move) {
      assert(trial.move(playerId, { seq: 1, x: 0, y: -1 }));
      trial.step();
      act("take", "h496");
      assert(trial.move(playerId, { seq: 2, x: 0, y: 1 }));
      trial.step();
      act("drop", "h528");
      act("build", "h528");
    }
    trial.disconnect(playerId);
    const saved = trial.save();
    const resumed = new World("outpost", JSON.parse(JSON.stringify(saved)), outpost);
    resumed.advanceEmpty(600 - saved.tick);
    const site = (resumed.save().game!.state as OutpostSave).camp.sites[0]!;
    assert.equal(site.cell, move ? 528 : harvest.cell);
    assert.equal(site.cutGrass + site.thatch, harvest.cutGrass);
    resumed.advanceEmpty(4 * CYCLE - 600);
    trial.advanceEmpty(4 * CYCLE - saved.tick);
    assert.deepEqual(resumed.save(), trial.save());
    const { ranger, ecology } = resumed.save().game!.state as OutpostSave;
    console.log("%s。第 600 帧草棚在 h%d。无人四天后，巡林员在 h%d，h528 枯落物 %d 点、可用养分 %d 点。",
      move ? "玩家把草带回出生地搭棚" : "留在原地交给巡林员", site.cell, ranger.cell, ecology.litter[528], ecology.nutrients[528]);
  }
}

function compare(worldId: string) {
  const context = { worldId, tick: 0, playerIds: [] };
  const control = wilds.create(context);
  const start = outpost.create(context).save();
  assert.deepEqual(start.ecology, control.save());
  const weather: number[] = [];
  for (let day = 0; day < duration; day++) {
    control.advanceEmpty(day * CYCLE, (day + 1) * CYCLE);
    weather.push(control.view().rain);
  }

  console.log("\n世界 %s，%d 天，同一初始存档。", worldId, duration);
  for (const policy of policies) {
    const game = outpost.create({ ...context, saved: start });
    const orders = new Map<number, Order>();
    let cleared = 0, fires = 0;
    for (let day = 0; day < duration; day++) {
      const view = game.observe();
      if (view && policy !== "自主巡护") {
        const target = policy === "休息" ? undefined : view.options
          .filter(h => !h.rabbits && h.moisture <= 24)
          .sort((a, b) => b.grass - a.grass)[0];
        const order: Order = target ? { action: "clear", target: target.id } : { action: "rest" };
        assert(game.submit(day, order));
        orders.set(day, order);
      }
      game.advanceEmpty(day * CYCLE, (day + 1) * CYCLE);
      assert.equal(game.view().rain, weather[day]);
      fires += game.view().burning;
      if (game.save().ranger.last === "ok") cleared++;
    }
    const final = game.save();
    if (policy === "休息") assert.deepEqual(final.ecology, control.save());

    // Replay only accepted orders. Reboot mid-shift, then skip directly to the next input.
    let replay = outpost.create({ ...context, saved: start });
    let tick = 0;
    for (const [day, order] of orders) {
      replay.advanceEmpty(tick, day * CYCLE);
      assert(replay.submit(day, order));
      tick = day * CYCLE;
      if (day === 0) {
        replay.advanceEmpty(tick, 220);
        tick = 220;
        replay = outpost.create({ ...context, tick, saved: JSON.parse(JSON.stringify(replay.save())) });
      }
    }
    replay.advanceEmpty(tick, duration * CYCLE);
    assert.deepEqual(replay.save(), final);
    const rabbits = final.ecology.cells.reduce((sum, cell) => sum + cell[3], 0);
    const voles = final.ecology.voles.reduce((sum, n) => sum + n, 0);
    console.log("%s　清草 %d 次，累计过火 %d 格次，期末成林 %d 格，野兔 %d 只，田鼠 %d 只，狐狸 %d 只。",
      policy, cleared, fires, game.view().forested, rabbits, voles, game.view().foxes);
  }
}

console.log("仅使用本地规则和固定策略，不调用模型，不读写玩家存档。");
shareHarvest();
for (const id of ["outpost", "wilds", "survey-1"]) compare(id);
console.log("\n已核对每日降雨、休息组与无人岛的生态，以及重放后的完整存档。");
