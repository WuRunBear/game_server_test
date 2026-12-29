import assert from "node:assert/strict";
import test from "node:test";
import type { EntityView, WorldSave } from "../src/contracts.js";
import { startOutpost } from "../src/outpost-server.js";
import { joinPost, type View } from "./outpost-client.js";

function plot({ snapshot }: View) {
  const site = snapshot.entities?.find(e => e.id === "h528") as
    (EntityView & { grass: number; greens: number; litter: number }) | undefined;
  assert(site?.kind === "habitat");
  return [site.grass, site.greens, site.litter] as const;
}

test("two outpost clients see the same greens after restart and only one can eat them",
  { timeout: 10000 }, async t => {
    let record: WorldSave | null = null;
    const start = () => startOutpost({ worldId: "outpost", port: 0, now: () => 1000, store: {
      async load() { return structuredClone(record); },
      async save(value) { record = structuredClone(value); },
    } });
    let server = await start();
    t.after(() => server.close());
    const a = await joinPost(server.port, t.signal), b = await joinPost(server.port, t.signal);
    const [grass, , litter] = plot(a);
    assert.equal((await a.act("forage")).code, "ok");
    assert.equal((await b.act("eat")).code, "not_tired");
    // Spend one stamina on a different plot so both players can claim the serving.
    await b.move(-1, "h527");
    assert.equal((await b.act("clear", "h527")).code, "ok");
    await b.move(1, "h528");
    const denied = await b.act("forage");
    assert.equal(denied.code, "food_waiting");
    const live = await Promise.all([a.state(denied.tick), b.state(denied.tick)]);
    await server.close();
    server = await start();
    const clients = await Promise.all([a, b].map(c => joinPost(server.port, t.signal, c)));
    for (const view of [...live, ...clients]) {
      assert.deepEqual(plot(view), [grass - 4, 1, litter]);
      assert.equal(view.self.stamina, 2);
    }
    const claims = await Promise.all(clients.map(c => c.act("eat")));
    assert.deepEqual(claims.map(r => r.code).sort(), ["depleted", "ok"]);
    const tick = Math.max(...claims.map(r => r.tick));
    const final = await Promise.all(clients.map(c => c.state(tick)));
    for (const view of final) assert.deepEqual(plot(view), [grass - 4, 0, litter + 4]);
    assert.deepEqual(final.map(v => v.self.stamina), claims.map(r => r.code === "ok" ? 3 : 2));
  });
