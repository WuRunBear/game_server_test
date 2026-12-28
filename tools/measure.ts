import { island } from "../game/island.js";
import { DeltaStream } from "../src/delta.js";
import { World } from "../src/world.js";

const FRAMES = 100;
const initial = new World("island", undefined, island);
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
  const clients = tokens.map(token => {
    const { playerId } = world.connect(token);
    const stream = new DeltaStream();
    stream.reset(world.project(playerId, world.snapshot()), world.personal(playerId));
    return { playerId, stream };
  });
  // One mover per row, staggered across columns to sample different terrain.
  const movers = clients.filter((_, i) => i % 10 === Math.floor(i / 10));
  let full = 0, local = 0, delta = 0, visible = 0;
  for (let frame = 1; frame <= FRAMES; frame++) {
    const x = (frame - 1) % 10 < 5 ? 1 : -1;
    for (const { playerId } of movers) world.move(playerId, { seq: frame, x, y: 0 });
    world.step();
    const shared = world.snapshot();
    for (const { playerId, stream } of clients) {
      const snapshot = world.project(playerId, shared);
      const self = world.personal(playerId);
      const global = { ...snapshot, players: shared.players };
      full += Buffer.byteLength(JSON.stringify({ type: "state", snapshot: global, self }));
      local += Buffer.byteLength(JSON.stringify({ type: "state", snapshot, self }));
      delta += Buffer.byteLength(stream.encode(snapshot, self));
      visible += snapshot.players.length;
    }
  }

  const average = (visible / (FRAMES * clients.length)).toFixed(2);
  console.log(`\n${spread ? "10×10 网格分散" : "出生点聚集"}，每人平均可见 ${average} 人（含自己）`);
  console.log(`  全图全量 ${full} B`);
  console.log(`  视野全量 ${local} B，较全图减少 ${reduction(local, full)}`);
  console.log(`  视野增量 ${delta} B，较全图减少 ${reduction(delta, full)}，较视野全量减少 ${reduction(delta, local)}`);
}

console.log(`内存估算，${tokens.length} 名玩家中 10 人持续左右移动，共 ${FRAMES} 帧。`);
console.log("只统计 state 和 delta 的 UTF-8 JSON 字节，含周期全量帧，排除 welcome 和传输开销。未实测带宽或服务器负载。");
measure(true);
measure(false);
