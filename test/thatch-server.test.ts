import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { outpost, type OutpostSave } from "../game/outpost.js";
import type { EntityView } from "../src/contracts.js";
import { startOutpost } from "../src/outpost-server.js";
import { FileStore } from "../src/storage.js";
import { World } from "../src/world.js";
import { joinPost, type Identity, type View } from "./outpost-client.js";

const worldId = "outpost";

function checkSite({ snapshot }: View, id: string, cutGrass: number, thatch: number) {
  const site = snapshot.entities?.find(e => e.id === id) as
    (EntityView & { grass: number; cutGrass: number; thatch: number }) | undefined;
  assert(site && site.kind === "habitat");
  assert.deepEqual([site.grass, site.cutGrass, site.thatch], [0, cutGrass, thatch]);
}

test("two outpost clients carry one contested harvest across restart and build a shared shelter on another plot",
  { timeout: 10000 }, async t => {
    const root = resolve(tmpdir());
    const dir = await mkdtemp(join(root, "outpost-thatch-"));
    const store = new FileStore(dir, worldId);
    let server: Awaited<ReturnType<typeof startOutpost>> | undefined;
    t.after(async () => {
      try { await server?.close(); } finally {
        assert.equal(dirname(resolve(dir)), root);
        await rm(dir, { recursive: true, force: true });
      }
    });
    const initial = new World(worldId, undefined, outpost).save();
    assert(initial.game);
    const { cells } = (initial.game.state as OutpostSave).ecology;
    cells[528]![2] = 70;
    cells[527]![2] = 20;
    await store.save(initial);
    async function boot(first?: Identity, second?: Identity) {
      await server?.close();
      server = await startOutpost({ worldId, store, port: 0, now: () => 1000 });
      return [await joinPost(server.port, t.signal, first), await joinPost(server.port, t.signal, second)] as const;
    }

    const [a, b] = await boot();
    const cut = await a.act("clear", "h528");
    assert.equal(cut.code, "ok");
    const views = await Promise.all([a.state(cut.tick), b.state(cut.tick)]);
    for (const view of views) checkSite(view, "h528", 70, 0);
    assert.deepEqual(views.map(v => v.self.stamina), [2, 3]);
    const claims = await Promise.all([a.act("take", "h528"), b.act("take", "h528")]);
    assert.deepEqual(claims.map(r => r.code).sort(), ["depleted", "ok"]);
    const tick = Math.max(...claims.map(r => r.tick));
    const live = await Promise.all([a.state(tick), b.state(tick)]);
    const resumed = await boot(a, b);
    for (const pair of [live, resumed]) {
      assert.deepEqual(pair.map(v => v.self.carrying), claims.map(r => r.code === "ok" ? 70 : 0));
      assert.deepEqual(pair.map(v => v.self.stamina), [2, 3]);
      for (const view of pair) checkSite(view, "h528", 0, 0);
    }

    const carrier = claims[0].code === "ok" ? resumed[0] : resumed[1];
    assert.equal((await carrier.act("drop", "h527")).code, "too_far");
    await Promise.all(resumed.map(client => client.move(-1, "h527")));
    assert.equal((await resumed[0].act("clear", "h527")).code, "ok");
    const dropped = await carrier.act("drop", "h527");
    assert.equal(dropped.code, "ok");
    const ready = await Promise.all(resumed.map(client => client.state(dropped.tick)));
    for (const view of ready) {
      checkSite(view, "h527", 90, 0);
      assert.equal(view.self.carrying, 0);
    }
    assert.equal(ready[0]!.self.stamina, 1);

    // Even with enough grass to pay twice, only one construction may succeed.
    const builds = await Promise.all(resumed.map(client => client.act("build", "h527")));
    assert.deepEqual(builds.map(r => r.code).sort(), ["already_built", "ok"]);
    const rest = await resumed[0].act("rest", "h527");
    assert.equal(rest.code, "ok");
    const built = await Promise.all(resumed.map(client => client.state(rest.tick)));
    const restored = await boot(...resumed);
    for (const pair of [built, restored]) {
      assert.deepEqual(pair.map(view => view.self.rested), [true, false]);
      for (const view of pair) {
        checkSite(view, "h527", 60, 30);
        checkSite(view, "h528", 0, 0);
        assert.equal(view.self.stamina, 3);
        assert.equal(view.self.carrying, 0);
      }
    }
  });
