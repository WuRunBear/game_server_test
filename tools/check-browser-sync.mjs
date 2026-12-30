// Run from any directory with Node, no package installation or bundling.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Script } from "node:vm";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const wire = JSON.parse(read("sdk/godot/contract.json"));
for (const [scene, fn] of [["town", "updated"], ["island", "updateRows"]]) {
  const source = read("client/" + scene + ".html").split("<script>")[1].split("</script>")[0];
  new Script(source, { filename: scene + ".html" });
  const index = source.indexOf("function " + fn + "(");
  assert.ok(index >= 0);
  const update = new Script("(" + source.slice(index, source.indexOf("\n}", index) + 2) + ")")
    .runInThisContext();
  for (const key of ["players", "entities"]) {
    const rows = wire.first.snapshot[key];
    const before = JSON.stringify(rows);
    assert.deepEqual(update(rows, wire.delta[key]), wire.last.snapshot[key]);
    assert.equal(JSON.stringify(rows), before);
    assert.equal(update(rows, { patch: [{ id: "hidden" }] }), null);
  }
  console.log(scene + " fields contract passed");
}
