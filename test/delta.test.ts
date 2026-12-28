import assert from "node:assert/strict";
import { test } from "node:test";
import type { Snapshot } from "../src/contracts.js";
import { DeltaStream } from "../src/delta.js";

function scene(tick: number): Snapshot {
  return {
    tick, worldId: "test", players: [{ id: "a", x: 30, y: 30 }], onlineCount: 1, entities: [],
    game: { id: "demo", state: { day: 1, weather: { kind: "sun", end: 10 } } },
  };
}

test("unchanged frames send only the clock and each connection starts from its own welcome", () => {
  const early = new DeltaStream(), late = new DeltaStream();
  early.reset(scene(10), { fruit: 1 });
  late.reset(scene(109), { fruit: 2 });
  for (let tick = 11; tick < 110; tick++) {
    assert.deepEqual(JSON.parse(early.encode(scene(tick), { fruit: 1 })), { type: "delta", from: tick - 1, tick });
  }
  assert.deepEqual(JSON.parse(early.encode(scene(110), { fruit: 1 })), {
    type: "state", snapshot: scene(110), self: { fruit: 1 },
  });
  assert.deepEqual(JSON.parse(late.encode(scene(110), { fruit: 2 })), { type: "delta", from: 109, tick: 110 });
});

test("upserts replace whole rows and changed game keys, even if the producer reuses references", () => {
  const stream = new DeltaStream();
  const view = scene(8);
  const crate = { id: "c", kind: "box", x: 35, y: 35, contents: ["secret"] };
  const self = { fruit: 0 };
  view.entities = [crate];
  stream.reset(view, self);
  view.tick++;
  view.players[0]!.x = 60;
  view.players.push({ id: "b", x: 60, y: 31 });
  view.onlineCount = 2;
  const { contents, ...far } = crate;
  view.entities = [far];
  Object.assign(view.game!.state, { weather: { kind: "fog" } });
  self.fruit++;
  assert.deepEqual(JSON.parse(stream.encode(view, self)), {
    type: "delta", from: 8, tick: 9, onlineCount: 2,
    players: { upsert: view.players }, entities: { upsert: [far] }, game: { weather: { kind: "fog" } }, self,
  });
  view.tick++;
  view.players = [view.players[0]!];
  view.entities = [];
  assert.deepEqual(JSON.parse(stream.encode(view, self)), {
    type: "delta", from: 9, tick: 10, players: { remove: ["b"] }, entities: { remove: ["c"] },
  });
});

test("missing baselines, time jumps and removed top-level fields send a full replacement", () => {
  const stream = new DeltaStream();
  const full = (snapshot: Snapshot) =>
    assert.deepEqual(JSON.parse(stream.encode(snapshot, undefined)), { type: "state", snapshot });
  full(scene(1));
  full(scene(4));
  const { onlineCount, ...withoutCount } = scene(5);
  full(withoutCount);
  stream.reset(scene(5), { value: 1 });
  full(scene(6));
  full({ ...scene(7), game: { id: "demo", state: { day: 1 } } });
  full({ ...scene(8), game: { id: "demo", state: [] } });
  full(scene(9));
  full({ ...scene(10), worldId: "other" });
  stream.reset({ tick: 100, worldId: "empty", players: [] }, undefined);
  assert.deepEqual(JSON.parse(stream.encode({ tick: 101, worldId: "empty", players: [] }, undefined)),
    { type: "delta", from: 100, tick: 101 });
});
