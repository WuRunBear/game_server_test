import assert from "node:assert/strict";
import { island } from "../game/island.js";
import { WORLD_SIZE, type Scenario } from "../src/contracts.js";
import { DeltaStream } from "../src/delta.js";
import { World } from "../src/world.js";

const FRAMES = 100;
// The control world uses exactly the same projection, with a radius spanning the diagonal.
const unrestricted: Scenario = {
  id: island.id,
  create: context => ({ ...island.create(context), viewRadius: Math.hypot(WORLD_SIZE, WORLD_SIZE) }),
};
const initial = new World("island", undefined, island);
initial.advanceEmpty(100); // Start as the rabbits leave the warren.
const tokens = Array.from({ length: 100 }, () => initial.connect().token);

function reduction(bytes: number, baseline: number) {
  return ((1 - bytes / baseline) * 100).toFixed(2) + "%";
}

function measure(spread: boolean) {
  const saved = initial.save();
  if (spread) {
    saved.players.forEach((player, i) => {
      player.x = 40 + (i % 10) * 80;
      player.y = 40 + Math.floor(i / 10) * 80;
    });
  }
  const world = new World(saved.worldId, saved, island);
  const control = new World(saved.worldId, saved, unrestricted);
  const clients = tokens.map(token => {
    const { playerId } = world.connect(token);
    assert.equal(control.connect(token).playerId, playerId);
    const stream = new DeltaStream();
    stream.reset(world.project(playerId, world.snapshot()), world.personal(playerId));
    return { playerId, stream };
  });
  // One mover per row, staggered across columns to sample different terrain.
  const movers = clients.filter((_, i) => i % 10 === Math.floor(i / 10));
  let full = 0, local = 0, delta = 0, visible = 0, visibleEntities = 0;
  for (let frame = 1; frame <= FRAMES; frame++) {
    const x = (frame - 1) % 10 < 5 ? 1 : -1;
    for (const simulation of [world, control]) {
      for (const { playerId } of movers) assert(simulation.move(playerId, { seq: frame, x, y: 0 }));
      simulation.step();
    }
    const shared = world.snapshot();
    const complete = control.snapshot();
    assert.deepEqual(complete, shared);
    for (const { playerId, stream } of clients) {
      const snapshot = world.project(playerId, shared);
      const self = world.personal(playerId);
      const global = control.project(playerId, complete);
      assert.equal(global.players.length, clients.length);
      assert(global.entities && snapshot.entities);
      assert(global.entities.some(e => e.kind === "rabbit"));
      assert(snapshot.entities.length <= global.entities.length);
      full += Buffer.byteLength(JSON.stringify({ type: "state", snapshot: global, self }));
      local += Buffer.byteLength(JSON.stringify({ type: "state", snapshot, self }));
      delta += Buffer.byteLength(stream.encode(snapshot, self));
      visible += snapshot.players.length;
      visibleEntities += snapshot.entities.length;
    }
  }

  const average = (visible / (FRAMES * clients.length)).toFixed(2);
  const objects = (visibleEntities / (FRAMES * clients.length)).toFixed(2);
  console.log(`\n${spread ? "10×10 网格分散" : "出生点聚集"}，每人平均可见 ${average} 人（含自己）和 ${objects} 个世界实体`);
  console.log(`  全图全量 ${full} B`);
  console.log(`  视野全量 ${local} B，较全图减少 ${reduction(local, full)}`);
  console.log(`  视野增量 ${delta} B，较全图减少 ${reduction(delta, full)}，较视野全量减少 ${reduction(delta, local)}`);
}

console.log(`内存估算，${tokens.length} 名玩家中 10 人持续左右移动，野兔外出觅食，共 ${FRAMES} 帧。`);
console.log("只统计 state 和 delta 的 UTF-8 JSON 字节，含周期全量帧，排除 welcome 和传输开销。未实测带宽或服务器负载。");
measure(true);
measure(false);
