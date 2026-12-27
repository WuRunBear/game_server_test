import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { World } from "../src/core/world.js";
import { restoreWorld, serializeWorld } from "../src/persistence/snapshot.js";

const Saved = defineComponent<{ value: number }>("SavedPolicy", { replicated: true });
const Transient = defineComponent<{ intent: string }>("TransientPolicy", { persist: false });

describe("component persistence policy", () => {
  it("omits persist:false components from snapshots while keeping default components", () => {
    const world = new World();
    world.registerComponentType(Saved);
    world.registerComponentType(Transient);
    const eid = world.createEntity("thing", {
      ownerKey: "p1",
      transform: { x: 1, y: 2, space: "default" },
      components: [
        [Saved, { value: 9 }],
        [Transient, { intent: "moving" }],
      ],
    });
    const snapshot = serializeWorld(world, { worldId: "w", gameId: "g", now: 123 });
    expect(snapshot.entities).toHaveLength(1);
    expect(snapshot.entities[0]!.components).toEqual({ SavedPolicy: { value: 9 } });

    const restored = new World();
    restored.registerComponentType(Saved);
    restored.registerComponentType(Transient);
    restoreWorld(restored, snapshot);
    expect(restored.getComponent(eid, Saved)).toEqual({ value: 9 });
    expect(restored.hasComponent(eid, Transient)).toBe(false);
  });
});
