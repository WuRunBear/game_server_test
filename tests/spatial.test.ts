import { describe, expect, it } from "vitest";
import { SpatialIndex } from "../src/core/spatial.js";

describe("SpatialIndex", () => {
  it("validates cellSize", () => {
    const index = new SpatialIndex();
    expect(index.size).toBe(0);
    expect(new SpatialIndex(8).size).toBe(0);
    expect(new SpatialIndex(0.5).size).toBe(0);

    expect(() => new SpatialIndex(0)).toThrow(/cellSize/);
    expect(() => new SpatialIndex(-1)).toThrow(/cellSize/);
    expect(() => new SpatialIndex(Number.NaN)).toThrow(/cellSize/);
    expect(() => new SpatialIndex(Infinity)).toThrow(/cellSize/);
    expect(() => new SpatialIndex(-Infinity)).toThrow(/cellSize/);
  });

  it("supports set, same-cell moves, and remove", () => {
    const index = new SpatialIndex(32);
    index.set(1, "default", 1, 1);
    expect(index.size).toBe(1);
    expect(index.queryRadius("default", 1, 1, 0)).toEqual([1]);

    // Same cell (cell 0,0): coordinates update, size stays the same.
    index.set(1, "default", 20, 20);
    expect(index.size).toBe(1);
    expect(index.queryRadius("default", 1, 1, 0.5)).toEqual([]);
    expect(index.queryRadius("default", 20, 20, 0.5)).toEqual([1]);

    index.remove(1);
    expect(index.size).toBe(0);
    expect(index.queryRadius("default", 20, 20, 100)).toEqual([]);

    // Removing an absent entity is a no-op.
    expect(() => index.remove(1)).not.toThrow();
    expect(() => index.remove(999)).not.toThrow();
    expect(index.size).toBe(0);
  });

  it("supports moving across cells and across spaces", () => {
    const index = new SpatialIndex(4);
    index.set(1, "a", 1, 1);
    index.set(2, "a", 1, 1);
    expect(index.queryRadius("a", 1, 1, 0)).toEqual([1, 2]);

    // Move entity 1 far away (different cell, same space).
    index.set(1, "a", 35, 35);
    expect(index.queryRadius("a", 1, 1, 1)).toEqual([2]);
    expect(index.queryRadius("a", 35, 35, 1)).toEqual([1]);
    expect(index.size).toBe(2);

    // Move entity 1 to a different space at the same coordinates.
    index.set(1, "b", 35, 35);
    expect(index.queryRadius("a", 35, 35, 1)).toEqual([]);
    expect(index.queryRadius("b", 35, 35, 100)).toEqual([1]);
    expect(index.queryRadius("a", 0, 0, Infinity)).toEqual([2]);
    expect(index.queryRadius("b", 0, 0, Infinity)).toEqual([1]);

    // Move entity 2 into "b" too, then back into an old cell.
    index.set(2, "b", 35, 35);
    expect(index.queryRadius("a", 0, 0, Infinity)).toEqual([]);
    expect(index.queryRadius("b", 35, 35, 0)).toEqual([1, 2]);
    index.set(2, "a", 1, 1);
    expect(index.queryRadius("b", 35, 35, 100)).toEqual([1]);
    expect(index.queryRadius("a", 1, 1, 1)).toEqual([2]);
  });

  it("queryRadius boundary is inclusive and uses exact Euclidean distance", () => {
    const index = new SpatialIndex(2);
    index.set(1, "s", 3, 4); // distance 5 from origin
    index.set(2, "s", 1, 1); // distance sqrt(2) from origin

    expect(index.queryRadius("s", 0, 0, 5)).toContain(1);
    expect(index.queryRadius("s", 0, 0, 5.0001)).toContain(1);
    expect(index.queryRadius("s", 0, 0, 4.9999)).not.toContain(1);

    expect(index.queryRadius("s", 0, 0, Math.SQRT2)).toContain(2);
    expect(index.queryRadius("s", 0, 0, Math.SQRT2 - 1e-9)).not.toContain(2);

    // Works across cell boundaries with negative coordinates.
    index.set(3, "s", -3, -4);
    expect(index.queryRadius("s", 0, 0, 5)).toEqual([1, 2, 3].sort((a, b) => a - b));
    expect(index.queryRadius("s", -3, -4, 0)).toEqual([3]);
    expect(index.queryRadius("s", -3, -4, 9.99)).toEqual([2, 3]);
    expect(index.queryRadius("s", -3, -4, 10)).toEqual([1, 2, 3]);
  });

  it("returns [] for negative or NaN radius; zero radius matches only exact points", () => {
    const index = new SpatialIndex(10);
    index.set(1, "s", 5, 5);
    index.set(2, "s", 6, 5);

    expect(index.queryRadius("s", 5, 5, -1)).toEqual([]);
    expect(index.queryRadius("s", 5, 5, -0.0001)).toEqual([]);
    expect(index.queryRadius("s", 5, 5, Number.NaN)).toEqual([]);
    expect(index.queryRadius("s", 5, 5, -Infinity)).toEqual([]);

    expect(index.queryRadius("s", 5, 5, 0)).toEqual([1]);
    expect(index.queryRadius("s", 5.5, 5, 0)).toEqual([]);
  });

  it("Infinity returns the whole space sorted ascending", () => {
    const index = new SpatialIndex(8);
    index.set(5, "a", -100, 50);
    index.set(1, "a", 0, 0);
    index.set(3, "a", 100, -50);
    index.set(2, "b", 0, 0);
    index.set(4, "a", 7, 7);

    expect(index.queryRadius("a", 1234, -5678, Infinity)).toEqual([1, 3, 4, 5]);
    expect(index.queryRadius("b", 0, 0, Infinity)).toEqual([2]);
    expect(index.queryRadius("c", 0, 0, Infinity)).toEqual([]);
  });

  it("isolates spaces even at identical coordinates", () => {
    const index = new SpatialIndex(16);
    index.set(1, "alpha", 0, 0);
    index.set(2, "beta", 0, 0);
    index.set(3, "alpha", 0, 0);

    expect(index.queryRadius("alpha", 0, 0, 1)).toEqual([1, 3]);
    expect(index.queryRadius("beta", 0, 0, 1)).toEqual([2]);
    expect(index.queryRadius("gamma", 0, 0, 1)).toEqual([]);

    index.set(1, "beta", 0, 0);
    expect(index.queryRadius("alpha", 0, 0, 1)).toEqual([3]);
    expect(index.queryRadius("beta", 0, 0, 1)).toEqual([1, 2]);
  });

  it("returns results sorted ascending by entity id regardless of insertion order", () => {
    const index = new SpatialIndex(10);
    index.set(9, "s", 0, 0);
    index.set(2, "s", 1, 0);
    index.set(7, "s", 20, 20);
    index.set(1, "s", 3, 4);
    index.set(4, "s", 0, 0);

    expect(index.queryRadius("s", 0, 0, 2)).toEqual([2, 4, 9]);
    expect(index.queryRadius("s", 0, 0, 10)).toEqual([1, 2, 4, 9]);
    expect(index.queryRadius("s", 0, 0, Infinity)).toEqual([1, 2, 4, 7, 9]);
  });

  it("throws on non-finite set coordinates or empty space and leaves state unchanged", () => {
    const index = new SpatialIndex(10);
    index.set(1, "s", 0, 0);

    expect(() => index.set(2, "s", Number.NaN, 0)).toThrow(/non-finite/);
    expect(() => index.set(2, "s", 0, Infinity)).toThrow(/non-finite/);
    expect(() => index.set(2, "s", -Infinity, 0)).toThrow(/non-finite/);
    expect(() => index.set(2, "", 0, 0)).toThrow(/space/);
    expect(() => index.set(2, 123 as unknown as string, 0, 0)).toThrow(/space/);

    expect(index.size).toBe(1);
    expect(index.queryRadius("s", 0, 0, 100)).toEqual([1]);

    // Failed moves must not corrupt existing entries.
    expect(() => index.set(1, "s", Number.NaN, Number.NaN)).toThrow(/non-finite/);
    expect(index.queryRadius("s", 0, 0, 0)).toEqual([1]);

    index.set(2, "s", 1, 1);
    expect(index.size).toBe(2);
  });

  it("throws on non-finite query centers", () => {
    const index = new SpatialIndex(10);
    index.set(1, "s", 0, 0);

    expect(() => index.queryRadius("s", Number.NaN, 0, 1)).toThrow(/non-finite center/);
    expect(() => index.queryRadius("s", 0, Infinity, 1)).toThrow(/non-finite center/);
    expect(() => index.queryRadius("s", -Infinity, 0, 1)).toThrow(/non-finite center/);
    expect(() => index.queryRadius("s", 0, Number.NaN, Infinity)).toThrow(/non-finite center/);

    // Empty/unknown space with valid center is an empty result, not an error.
    expect(index.queryRadius("unknown", 0, 0, 1)).toEqual([]);
  });

  it("clear() removes all entries and the index remains usable", () => {
    const index = new SpatialIndex(8);
    index.set(1, "a", 0, 0);
    index.set(2, "b", 4, 4);
    expect(index.size).toBe(2);

    index.clear();
    expect(index.size).toBe(0);
    expect(index.queryRadius("a", 0, 0, Infinity)).toEqual([]);
    expect(index.queryRadius("b", 0, 0, Infinity)).toEqual([]);
    expect(() => index.remove(1)).not.toThrow();

    index.set(3, "a", 1, 1);
    expect(index.size).toBe(1);
    expect(index.queryRadius("a", 1, 1, 0)).toEqual([3]);
  });

  it("removed entities are absent from all query forms and can be re-inserted", () => {
    const index = new SpatialIndex(8);
    index.set(1, "s", 0, 0);
    index.set(2, "s", 1, 1);
    index.set(3, "s", 2, 2);

    index.remove(2);
    expect(index.size).toBe(2);
    expect(index.queryRadius("s", 1, 1, 5)).toEqual([1, 3]);
    expect(index.queryRadius("s", 0, 0, Infinity)).toEqual([1, 3]);

    // Re-insert at a completely different location/space.
    index.set(2, "t", 50, 50);
    expect(index.size).toBe(3);
    expect(index.queryRadius("s", 0, 0, Infinity)).toEqual([1, 3]);
    expect(index.queryRadius("t", 50, 50, 1)).toEqual([2]);

    index.remove(1);
    expect(index.queryRadius("s", 0, 0, Infinity)).toEqual([3]);
    index.remove(3);
    expect(index.queryRadius("s", 0, 0, Infinity)).toEqual([]);
  });
});
