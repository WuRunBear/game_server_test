import assert from "node:assert/strict";
import { CYCLE } from "../game/environment.js";
import { outpost } from "../game/outpost.js";
import { wilds } from "../game/wilds.js";

const duration = 240;
const policies = ["休息", "自主巡护", "仅清理无兔的干地"] as const;
type Order = { action: "rest" } | { action: "clear"; target: string };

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
for (const id of ["outpost", "wilds", "survey-1"]) compare(id);
console.log("\n已核对每日降雨、休息组与无人岛的生态，以及重放后的完整存档。");
