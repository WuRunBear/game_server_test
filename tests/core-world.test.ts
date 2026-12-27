import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import type { Transform } from "../src/core/types.js";
import { World } from "../src/core/world.js";

interface PositionValue {
  x: number;
  y: number;
}

const Position = defineComponent<PositionValue>("Position");
const Health = defineComponent<number>("Health", { replicated: true });
const Inventory = defineComponent<{ items: string[] }>("Inventory");
const PlayerLike = defineComponent<{ color: string }>("Player", { replicated: true });

describe("World entity lifecycle", () => {
  it("assigns monotonic ids, never reuses ids after destroy, and lists entities sorted", () => {
    const world = new World();
    const a = world.createEntity("npc");
    const b = world.createEntity("prop");
    const c = world.createEntity("npc");

    expect([a, b, c]).toEqual([1, 2, 3]);
    expect(world.entityCount()).toBe(3);
    expect(world.hasEntity(a)).toBe(true);
    expect(world.getKind(b)).toBe("prop");
    expect(world.getKind(999)).toBeUndefined();
    expect(world.entityIds()).toEqual([1, 2, 3]);
    expect(world.findByKind("npc")).toEqual([1, 3]);
    expect(world.findByKind("missing")).toEqual([]);

    expect(world.destroyEntity(b)).toBe(true);
    expect(world.destroyEntity(b)).toBe(false);
    expect(world.hasEntity(b)).toBe(false);
    expect(world.getKind(b)).toBeUndefined();
    expect(world.entityIds()).toEqual([1, 3]);
    expect(world.entityCount()).toBe(2);

    const d = world.createEntity("npc");
    expect(d).toBe(4);
    expect(world.entityIds()).toEqual([1, 3, 4]);
  });

  it("restoreEntity keeps fixed ids and lifts nextEntityId above restored ids", () => {
    const world = new World();
    const restored = world.restoreEntity({
      id: 10,
      kind: "player",
      ownerKey: "alice",
      transform: { x: 4, y: -2, space: "default" },
      components: [
        [PlayerLike, { color: "red" }],
        [Health, 75],
      ],
    });

    expect(restored).toBe(10);
    expect(world.getKind(10)).toBe("player");
    expect(world.getOwnerKey(10)).toBe("alice");
    expect(world.getTransform(10)).toEqual({ x: 4, y: -2, space: "default" });
    expect(world.getComponent(10, PlayerLike)).toEqual({ color: "red" });
    expect(world.getComponent(10, Health)).toBe(75);
    expect(world.queryRadius("default", 4, -2, 0)).toEqual([10]);
    expect(world.getNextEntityId()).toBe(11);

    expect(world.createEntity("next")).toBe(11);
    expect(world.getNextEntityId()).toBe(12);

    // Restoring a lower id does not lower nextId.
    expect(
      world.restoreEntity({ id: 3, kind: "orb", transform: { x: 1, y: 2, space: "default" } }),
    ).toBe(3);
    expect(world.getNextEntityId()).toBe(12);
    expect(world.createEntity("after")).toBe(12);

    expect(() => world.restoreEntity({ id: 10, kind: "dup" })).toThrow(/already exists/);
    expect(() => world.restoreEntity({ id: 0, kind: "bad" })).toThrow();
    expect(() => world.restoreEntity({ id: -1, kind: "bad" })).toThrow();
    expect(() => world.restoreEntity({ id: 1.5, kind: "bad" })).toThrow();
    expect(() => world.restoreEntity({ id: Number.NaN, kind: "bad" })).toThrow();
  });

  it("destroyEntity cleans the owner index and spatial index", () => {
    const world = new World();
    const eid = world.createEntity("player", {
      ownerKey: "alice",
      transform: { x: 5, y: 0, space: "default" },
    });

    expect(world.findByOwnerKey("alice")).toBe(eid);
    expect(world.queryRadius("default", 5, 0, 0)).toEqual([eid]);
    expect(world.entitiesInSpace("default")).toEqual([eid]);

    expect(world.destroyEntity(eid)).toBe(true);
    expect(world.findByOwnerKey("alice")).toBeUndefined();
    expect(world.queryRadius("default", 5, 0, 100)).toEqual([]);
    expect(world.entitiesInSpace("default")).toEqual([]);

    // The owner key is free again.
    const replacement = world.createEntity("player", { ownerKey: "alice" });
    expect(world.findByOwnerKey("alice")).toBe(replacement);
  });

  it("validates the entity kind on create and restore", () => {
    const world = new World();

    expect(() => world.createEntity("")).toThrow(/kind/);
    expect(() => world.createEntity(null as unknown as string)).toThrow(/kind/);
    expect(() => world.restoreEntity({ id: 1, kind: "" })).toThrow(/kind/);
    expect(() => world.restoreEntity({ id: 1, kind: 7 as unknown as string })).toThrow(/kind/);
    expect(world.entityCount()).toBe(0);

    const ok = world.createEntity("orb");
    expect(world.getKind(ok)).toBe("orb");
  });

  it("returns safe falsy values or throws for missing entities", () => {
    const world = new World();

    expect(world.hasEntity(42)).toBe(false);
    expect(world.getKind(42)).toBeUndefined();
    expect(world.getOwnerKey(42)).toBeUndefined();
    expect(world.getTransform(42)).toBeUndefined();
    expect(world.destroyEntity(42)).toBe(false);
    expect(world.getComponent(42, Health)).toBeUndefined();
    expect(world.hasComponent(42, Health)).toBe(false);
    expect(world.removeComponent(42, Health)).toBe(false);

    expect(() => world.getComponentEntries(42)).toThrow(/unknown entity/);
    expect(() => world.setComponent(42, Health, 1)).toThrow(/unknown entity/);
    expect(() => world.setOwnerKey(42, "alice")).toThrow(/unknown entity/);
    expect(() => world.setOwnerKey(42, undefined)).toThrow(/unknown entity/);
    expect(() => world.setTransform(42, { x: 0, y: 0, space: "default" })).toThrow(
      /unknown entity/,
    );
    expect(() => world.updateTransform(42, { x: 1 })).toThrow(/unknown entity/);
    expect(() => world.removeTransform(42)).toThrow(/unknown entity/);
  });
});

describe("World components", () => {
  it("sets, gets, has, removes and queries components with sorted ids", () => {
    const world = new World();
    const e1 = world.createEntity("a");
    const e2 = world.createEntity("b");
    const e3 = world.createEntity("c");

    world.setComponent(e3, Health, 30);
    world.setComponent(e1, Health, 10);
    world.setComponent(e1, Position, { x: 1, y: 2 });

    expect(world.query(Health)).toEqual([e1, e3]);
    expect(world.query(Position)).toEqual([e1]);
    expect(world.query(Inventory)).toEqual([]);
    expect(world.getComponent(e1, Health)).toBe(10);
    expect(world.getComponent(e2, Health)).toBeUndefined();
    expect(world.hasComponent(e1, Health)).toBe(true);
    expect(world.hasComponent(e2, Health)).toBe(false);

    world.setComponent(e1, Health, 20);
    expect(world.getComponent(e1, Health)).toBe(20);

    expect(world.removeComponent(e1, Health)).toBe(true);
    expect(world.removeComponent(e1, Health)).toBe(false);
    expect(world.hasComponent(e1, Health)).toBe(false);
    expect(world.getComponent(e1, Health)).toBeUndefined();
    expect(world.query(Health)).toEqual([e3]);
    expect(world.hasComponent(e1, Position)).toBe(true);
  });

  it("registerComponentType allows the same token but rejects a different token with the same name", () => {
    const world = new World();
    const first = defineComponent<number>("ConflictComp", { replicated: true });
    const sameNameDifferentToken = defineComponent<number>("ConflictComp", {
      replicated: false,
    });

    expect(world.getComponentType("ConflictComp")).toBeUndefined();
    world.registerComponentType(first);
    expect(world.getComponentType("ConflictComp")).toBe(first);
    expect(() => world.registerComponentType(first)).not.toThrow();
    expect(() => world.registerComponentType(sameNameDifferentToken)).toThrow(
      /already registered/,
    );

    // Using a type with setComponent/createEntity auto-registers it.
    const auto = defineComponent<string>("AutoComp");
    expect(world.getComponentType("AutoComp")).toBeUndefined();
    const eid = world.createEntity("x");
    world.setComponent(eid, auto, "v");
    expect(world.getComponentType("AutoComp")).toBe(auto);
  });

  it("rejects duplicate component tokens in createEntity", () => {
    const world = new World();
    expect(() =>
      world.createEntity("dup", {
        components: [
          [Health, 1],
          [Health, 2],
        ],
      }),
    ).toThrow(/duplicate component/);
    expect(world.entityCount()).toBe(0);
    expect(world.entityIds()).toEqual([]);

    // Restore goes through the same component insertion path.
    expect(() =>
      world.restoreEntity({
        id: 1,
        kind: "dup",
        components: [
          [Health, 1],
          [Health, 2],
        ],
      }),
    ).toThrow(/duplicate component/);
    expect(world.entityCount()).toBe(0);
  });

  it("getComponentEntries returns a copy of the entity's component entries", () => {
    const world = new World();
    const eid = world.createEntity("x");
    world.setComponent(eid, Health, 42);
    world.setComponent(eid, Position, { x: 1, y: 2 });

    const entries = world.getComponentEntries(eid);
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual([Health, 42]);
    expect(entries).toContainEqual([Position, { x: 1, y: 2 }]);

    entries.pop();
    entries.push([Inventory, { items: ["mutated"] }]);

    const again = world.getComponentEntries(eid);
    expect(again).toHaveLength(2);
    expect(again).toContainEqual([Health, 42]);
    expect(again).toContainEqual([Position, { x: 1, y: 2 }]);
    expect(world.hasComponent(eid, Inventory)).toBe(false);
  });
});

describe("World ownership", () => {
  it("createEntity enforces ownerKey uniqueness and findByOwnerKey finds the entity", () => {
    const world = new World();
    const e1 = world.createEntity("player", { ownerKey: "alice" });
    const e2 = world.createEntity("prop");

    expect(world.getOwnerKey(e1)).toBe("alice");
    expect(world.getOwnerKey(e2)).toBeUndefined();
    expect(world.findByOwnerKey("alice")).toBe(e1);
    expect(world.findByOwnerKey("bob")).toBeUndefined();

    expect(() => world.createEntity("player", { ownerKey: "alice" })).toThrow(
      /already bound/,
    );
    expect(world.entityCount()).toBe(2);

    expect(() => world.createEntity("player", { ownerKey: "" })).toThrow(/ownerKey/);
  });

  it("setOwnerKey binds, reassigns, clears and validates owner keys", () => {
    const world = new World();
    const e1 = world.createEntity("player");
    const e2 = world.createEntity("player");

    world.setOwnerKey(e1, "alice");
    expect(world.getOwnerKey(e1)).toBe("alice");
    expect(world.findByOwnerKey("alice")).toBe(e1);

    // Re-setting the same key on the same entity is a no-op.
    expect(() => world.setOwnerKey(e1, "alice")).not.toThrow();

    // Binding a key used by another live entity throws.
    expect(() => world.setOwnerKey(e2, "alice")).toThrow(/already bound/);
    expect(world.getOwnerKey(e2)).toBeUndefined();

    // Moving an entity to a new key frees the old key.
    world.setOwnerKey(e1, "bob");
    expect(world.getOwnerKey(e1)).toBe("bob");
    expect(world.findByOwnerKey("alice")).toBeUndefined();
    expect(world.findByOwnerKey("bob")).toBe(e1);
    expect(() => world.setOwnerKey(e2, "alice")).not.toThrow();
    expect(world.findByOwnerKey("alice")).toBe(e2);

    // Clearing removes the index entry.
    world.setOwnerKey(e1, undefined);
    expect(world.getOwnerKey(e1)).toBeUndefined();
    expect(world.findByOwnerKey("bob")).toBeUndefined();
    expect(() => world.setOwnerKey(e1, undefined)).not.toThrow();

    expect(() => world.setOwnerKey(e1, "")).toThrow(/ownerKey/);
  });

  it("frees owner keys on destroy and enforces uniqueness on restoreEntity", () => {
    const world = new World();
    const e1 = world.createEntity("player", { ownerKey: "carol" });

    expect(() => world.restoreEntity({ id: 50, kind: "player", ownerKey: "carol" })).toThrow(
      /already bound/,
    );
    expect(world.hasEntity(50)).toBe(false);

    world.destroyEntity(e1);
    expect(world.findByOwnerKey("carol")).toBeUndefined();

    const restored = world.restoreEntity({
      id: 50,
      kind: "player",
      ownerKey: "carol",
    });
    expect(restored).toBe(50);
    expect(world.findByOwnerKey("carol")).toBe(50);
    expect(() => world.createEntity("player", { ownerKey: "carol" })).toThrow(
      /already bound/,
    );

    // Clear then reuse.
    world.setOwnerKey(50, undefined);
    const fresh = world.createEntity("player", { ownerKey: "carol" });
    expect(world.findByOwnerKey("carol")).toBe(fresh);
  });
});

describe("World transforms and spatial queries", () => {
  it("getTransform returns a copy; set/update/remove maintain transforms", () => {
    const world = new World();
    const eid = world.createEntity("mover");

    expect(world.getTransform(eid)).toBeUndefined();
    expect(() => world.updateTransform(eid, { x: 1 })).toThrow(/no transform/);
    expect(world.removeTransform(eid)).toBe(false);

    const input: Transform = { x: 1, y: 2, space: "default" };
    world.setTransform(eid, input);
    input.x = 999; // world must have copied the input
    expect(world.getTransform(eid)).toEqual({ x: 1, y: 2, space: "default" });

    const got = world.getTransform(eid);
    expect(got).toBeDefined();
    (got as { x: number }).x = 777; // mutating the returned copy is harmless
    expect(world.getTransform(eid)).toEqual({ x: 1, y: 2, space: "default" });

    world.updateTransform(eid, { x: 5 });
    expect(world.getTransform(eid)).toEqual({ x: 5, y: 2, space: "default" });
    expect(world.queryRadius("default", 5, 2, 0)).toEqual([eid]);
    expect(world.queryRadius("default", 1, 2, 0)).toEqual([]);

    const updated = world.updateTransform(eid, { space: "room2", y: -3 });
    expect(updated).toEqual({ x: 5, y: -3, space: "room2" });
    (updated as { x: number }).x = -100;
    expect(world.getTransform(eid)).toEqual({ x: 5, y: -3, space: "room2" });
    expect(world.entitiesInSpace("default")).toEqual([]);
    expect(world.entitiesInSpace("room2")).toEqual([eid]);

    expect(world.removeTransform(eid)).toBe(true);
    expect(world.removeTransform(eid)).toBe(false);
    expect(world.getTransform(eid)).toBeUndefined();
    expect(world.entitiesInSpace("room2")).toEqual([]);

    // Transform can be attached again later.
    world.setTransform(eid, { x: 0, y: 0, space: "default" });
    expect(world.getTransform(eid)).toEqual({ x: 0, y: 0, space: "default" });
  });

  it("validates transform coordinates and space, leaving existing state unchanged on failure", () => {
    const world = new World();

    expect(() => world.createEntity("bad", { transform: { x: Number.NaN, y: 0, space: "s" } })).toThrow();
    expect(() =>
      world.createEntity("bad", { transform: { x: 0, y: Infinity, space: "s" } }),
    ).toThrow();
    expect(() =>
      world.createEntity("bad", { transform: { x: 0, y: 0, space: "" } }),
    ).toThrow(/space/);
    expect(world.entityCount()).toBe(0);

    const eid = world.createEntity("mover", {
      transform: { x: 2, y: 3, space: "default" },
    });

    expect(() => world.setTransform(eid, { x: -Infinity, y: 0, space: "default" })).toThrow();
    expect(() => world.setTransform(eid, { x: 0, y: Number.NaN, space: "default" })).toThrow();
    expect(() => world.setTransform(eid, { x: 0, y: 0, space: "" })).toThrow(/space/);
    expect(world.getTransform(eid)).toEqual({ x: 2, y: 3, space: "default" });

    expect(() => world.updateTransform(eid, { x: Number.NaN })).toThrow();
    expect(() => world.updateTransform(eid, { space: "" })).toThrow(/space/);
    expect(world.getTransform(eid)).toEqual({ x: 2, y: 3, space: "default" });
    expect(world.queryRadius("default", 2, 3, 0)).toEqual([eid]);

    expect(() =>
      world.restoreEntity({ id: 9, kind: "bad", transform: { x: 0, y: 0, space: "" } }),
    ).toThrow(/space/);
    expect(world.hasEntity(9)).toBe(false);
  });

  it("spatial queries include only transformed entities in the requested space, sorted by id", () => {
    const world = new World();
    const inDefaultFar = world.createEntity("a", {
      transform: { x: 50, y: 0, space: "default" },
    });
    const globalEntity = world.createEntity("global");
    const inOther = world.createEntity("b", {
      transform: { x: 0, y: 0, space: "other" },
    });
    const inDefaultNear = world.createEntity("c", {
      transform: { x: 0, y: 0, space: "default" },
    });
    const boundary = world.createEntity("d", {
      transform: { x: 3, y: 4, space: "default" },
    });
    const noTransform = world.createEntity("e");
    world.setComponent(noTransform, Position, { x: 0, y: 0 });

    expect(world.queryRadius("default", 0, 0, 10)).toEqual([
      inDefaultNear,
      boundary,
    ]);
    // Exact boundary (3-4-5 triangle) is included; just under is not.
    expect(world.queryRadius("default", 0, 0, 5)).toContain(boundary);
    expect(world.queryRadius("default", 0, 0, 4.999)).not.toContain(boundary);
    // Far entity only appears when radius reaches it.
    expect(world.queryRadius("default", 0, 0, 49.99)).not.toContain(inDefaultFar);
    expect(world.queryRadius("default", 0, 0, 50)).toContain(inDefaultFar);

    expect(world.queryRadius("other", 0, 0, 100)).toEqual([inOther]);
    expect(world.queryRadius("missing", 0, 0, Infinity)).toEqual([]);

    expect(world.entitiesInSpace("default")).toEqual([
      inDefaultFar,
      inDefaultNear,
      boundary,
    ]);
    expect(world.entitiesInSpace("other")).toEqual([inOther]);
    expect(world.entitiesInSpace("missing")).toEqual([]);

    // Global entities (no transform) are never part of spatial results.
    expect(world.queryRadius("default", 0, 0, Infinity)).not.toContain(globalEntity);
    expect(world.queryRadius("default", 0, 0, Infinity)).not.toContain(noTransform);

    // Removing the transform or destroying the entity drops it from queries.
    world.removeTransform(boundary);
    expect(world.queryRadius("default", 0, 0, 10)).toEqual([inDefaultNear]);
    world.destroyEntity(inOther);
    expect(world.entitiesInSpace("other")).toEqual([]);
    expect(world.entitiesInSpace("default")).not.toContain(inOther);
  });

  it("updates the spatial index when entities move or change space", () => {
    const world = new World();
    const eid = world.createEntity("mover", {
      transform: { x: 1, y: 1, space: "default" },
    });

    expect(world.queryRadius("default", 1, 1, 0.5)).toEqual([eid]);
    world.updateTransform(eid, { x: 40, y: -40 });
    expect(world.queryRadius("default", 1, 1, 0.5)).toEqual([]);
    expect(world.queryRadius("default", 40, -40, 0.5)).toEqual([eid]);

    world.setTransform(eid, { x: 1, y: 1, space: "arena2" });
    expect(world.queryRadius("default", 40, -40, 100)).toEqual([]);
    expect(world.queryRadius("arena2", 1, 1, 0.5)).toEqual([eid]);
    expect(world.entitiesInSpace("default")).toEqual([]);
    expect(world.entitiesInSpace("arena2")).toEqual([eid]);
  });
});

describe("World tick and persistence ids", () => {
  it("advanceTick increments and setTick validates non-negative integers", () => {
    const world = new World();
    expect(world.tick).toBe(0);
    expect(world.advanceTick()).toBe(1);
    expect(world.advanceTick()).toBe(2);
    expect(world.tick).toBe(2);

    world.setTick(42);
    expect(world.tick).toBe(42);
    expect(world.advanceTick()).toBe(43);

    expect(() => world.setTick(-1)).toThrow(/non-negative integer/);
    expect(() => world.setTick(1.5)).toThrow(/non-negative integer/);
    expect(() => world.setTick(Number.NaN)).toThrow(/non-negative integer/);
    expect(() => world.setTick(Infinity)).toThrow(/non-negative integer/);
    expect(world.tick).toBe(43);
  });

  it("getNextEntityId/setNextEntityId validate and control future ids", () => {
    const world = new World();
    expect(world.getNextEntityId()).toBe(1);

    const first = world.createEntity("a");
    expect(first).toBe(1);
    expect(world.getNextEntityId()).toBe(2);

    world.setNextEntityId(10);
    expect(world.getNextEntityId()).toBe(10);
    const atTen = world.createEntity("b");
    expect(atTen).toBe(10);
    expect(world.getNextEntityId()).toBe(11);

    // Must be greater than the maximum live entity id.
    expect(() => world.setNextEntityId(10)).toThrow(/greater than max live/);
    expect(() => world.setNextEntityId(5)).toThrow(/greater than max live/);
    expect(() => world.setNextEntityId(0)).toThrow(/positive integer/);
    expect(() => world.setNextEntityId(-3)).toThrow(/positive integer/);
    expect(() => world.setNextEntityId(2.5)).toThrow(/positive integer/);
    expect(() => world.setNextEntityId(Number.NaN)).toThrow(/positive integer/);
    expect(world.getNextEntityId()).toBe(11);

    world.setNextEntityId(11);
    expect(world.createEntity("c")).toBe(11);
  });
});
