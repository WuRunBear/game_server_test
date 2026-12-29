import { describe, expect, it } from "vitest";
import {
  ActivityGrid,
  circleIntersectsSectorBounds,
  type ActivityGridSnapshot,
} from "../src/core/lod.js";
import { performance } from "node:perf_hooks";

function sectorList(grid: ActivityGrid): Array<[number, number]> {
  return grid.activeSectors.map((sector) => [sector.sx, sector.sy]);
}

describe("ActivityGrid", () => {
  it("validates options eagerly", () => {
    expect(() => new ActivityGrid({ sectorSize: 0 })).toThrow(/sectorSize/);
    expect(() => new ActivityGrid({ sectorSize: -1 })).toThrow(/sectorSize/);
    expect(() => new ActivityGrid({ sectorSize: Infinity })).toThrow(/sectorSize/);
    expect(() => new ActivityGrid({ sectorSize: 8, activeRadius: -1 })).toThrow(/activeRadius/);
    expect(() => new ActivityGrid({ sectorSize: 8, activeRadius: NaN })).toThrow(/activeRadius/);
    expect(() => new ActivityGrid({ sectorSize: 8, lingerTicks: 1.5 })).toThrow(/lingerTicks/);
    expect(() => new ActivityGrid({ sectorSize: 8, lingerTicks: -1 })).toThrow(/lingerTicks/);
    expect(
      () => new ActivityGrid({ sectorSize: 8, bounds: { width: 0, height: 10 } }),
    ).toThrow(/width/);
    expect(
      () => new ActivityGrid({ sectorSize: 8, bounds: { width: 10, height: -2 } }),
    ).toThrow(/height/);
    expect(
      () => new ActivityGrid({ sectorSize: 8, onEmptyFocus: "weird" as any }),
    ).toThrow(/onEmptyFocus/);
    expect(
      () => new ActivityGrid({ sectorSize: 8, onEmptyFocus: "all-active" }),
    ).toThrow(/requires bounds/);
  });

  it("maps points to sectors and marks bounded/unbounded sectors deterministically", () => {
    const bounded = new ActivityGrid({
      sectorSize: 10,
      bounds: { width: 30, height: 20, originX: 100, originY: -50 },
    });
    expect(bounded.sectorColumns).toBe(3);
    expect(bounded.sectorRows).toBe(2);
    expect(bounded.activeSectorCount).toBe(0);
    expect(bounded.isActive(100, -50)).toBe(false);
    expect(bounded.isActive(99.9, -50)).toBe(false);

    bounded.update(1, [{ x: 105, y: -45 }]);
    expect(sectorList(bounded)).toEqual([[0, 0]]);
    expect(bounded.isActive(100, -50)).toBe(true);
    expect(bounded.isActive(109.999, -40.001)).toBe(true);
    expect(bounded.isActive(110, -45)).toBe(false);
    expect(bounded.isActive(99.9, -45)).toBe(false);
    expect(bounded.isActive(130, -45)).toBe(false);
    expect(bounded.isActive(NaN, -45)).toBe(false);
    expect(bounded.isSectorActive(0, 0)).toBe(true);
    expect(bounded.isSectorActive(1, 0)).toBe(false);
    expect(bounded.isSectorActive(-1, 0)).toBe(false);
    expect(bounded.isSectorActive(0, 2)).toBe(false);
    expect(bounded.isSectorActive(0.5, 0)).toBe(false);

    // Out-of-bounds focus marks nothing.
    bounded.update(2, [{ x: 0, y: 0 }]);
    expect(bounded.activeSectorCount).toBe(0);

    // Unbounded grids support negative coordinates and string keys.
    const unbounded = new ActivityGrid({ sectorSize: 4 });
    unbounded.update(1, [
      { x: -1, y: -1 },
      { x: 10, y: 3 },
    ]);
    expect(unbounded.isActive(-0.1, -0.1)).toBe(true);
    expect(unbounded.isActive(10, 3)).toBe(true);
    expect(unbounded.isActive(4, 4)).toBe(false);
    expect(sectorList(unbounded)).toEqual([
      [-1, -1],
      [2, 0],
    ]);
  });

  it("marks every sector intersecting the active-radius circle (not just the AABB)", () => {
    const grid = new ActivityGrid({ sectorSize: 10, activeRadius: 6 });
    grid.update(1, [{ x: 5, y: 5 }]);
    // Circle radius 6 centered in sector (0,0) crosses the four edge-neighbors
    // but not the diagonal corner sectors (distance sqrt(50) > 6).
    expect(sectorList(grid)).toEqual([
      [0, -1],
      [-1, 0],
      [0, 0],
      [1, 0],
      [0, 1],
    ]);
    // Per-focus radius override.
    grid.update(2, [{ x: 5, y: 5, radius: 0 }]);
    expect(sectorList(grid)).toEqual([[0, 0]]);
    // A radius that reaches the corner marks diagonal sectors.
    grid.update(3, [{ x: 5, y: 5, radius: 8 }]);
    expect(grid.isSectorActive(-1, -1)).toBe(true);
    expect(grid.isSectorActive(1, 1)).toBe(true);
    expect(grid.isSectorActive(-2, 0)).toBe(false);
    expect(
      circleIntersectsSectorBounds(5, 5, 6, 10, 0, 20, 10),
    ).toBe(true);
    expect(
      circleIntersectsSectorBounds(5, 5, 6, 10, 10, 20, 20),
    ).toBe(false);
  });

  it("applies linger hysteresis and refreshes on re-mark", () => {
    const grid = new ActivityGrid({
      sectorSize: 8,
      activeRadius: 2,
      lingerTicks: 5,
      bounds: { width: 64, height: 64 },
    });
    // Focus at tick 10 in sector (2,1), adjacent sectors also touched by radius
    // (center at 17,9 radius 2 -> still only sector 2,1? x 15..19 spans sector 1? sectorSize 8: sector 1 is [8,16), so yes 1 too).
    grid.update(10, [{ x: 17, y: 9 }]);
    expect(grid.isActive(17, 9)).toBe(true);
    expect(grid.sectorColumns).toBe(8);

    // Remains active through tick 10 + 5 = 15 inclusive with no focus updates.
    for (let tick = 11; tick <= 15; tick += 1) {
      grid.update(tick, []);
      expect(grid.isActive(17, 9), `tick ${tick}`).toBe(true);
      expect(grid.activeSectorCount, `tick ${tick}`).toBeGreaterThan(0);
    }
    grid.update(16, []);
    expect(grid.isActive(17, 9)).toBe(false);
    expect(grid.activeSectorCount).toBe(0);

    // Re-marking at tick 21 refreshes expiry to 26, then 27 clears.
    grid.update(20, [{ x: 17, y: 9 }]);
    grid.update(21, [{ x: 17, y: 9 }]);
    grid.update(22, []);
    grid.update(26, []);
    expect(grid.isActive(17, 9)).toBe(true);
    grid.update(27, []);
    expect(grid.isActive(17, 9)).toBe(false);
  });

  it("supports multiple foci and prevents border thrash during linger", () => {
    const grid = new ActivityGrid({
      sectorSize: 16,
      activeRadius: 4,
      lingerTicks: 10,
      bounds: { width: 128, height: 128 },
    });
    grid.update(1, [
      { x: 8, y: 8 },
      { x: 101, y: 105 },
    ]);
    expect(grid.isActive(8, 8)).toBe(true);
    expect(grid.isActive(101, 105)).toBe(true);
    expect(grid.isActive(50, 50)).toBe(false);
    expect(grid.activeSectorCount).toBe(2);

    // Player near border leaves radius: sector lingers, creature in next sector
    // remains active (no insta-sleep), then sleeps after linger expires.
    grid.update(2, [{ x: 101, y: 105 }]);
    expect(grid.isActive(8, 8)).toBe(true);
    grid.update(11, [{ x: 101, y: 105 }]);
    expect(grid.isActive(8, 8)).toBe(true);
    grid.update(12, [{ x: 101, y: 105 }]);
    expect(grid.isActive(8, 8)).toBe(false);
    expect(grid.isActive(101, 105)).toBe(true);

    // Linger 0 behaves as exact current-tick activation.
    const noLinger = new ActivityGrid({
      sectorSize: 16,
      activeRadius: 4,
      bounds: { width: 128, height: 128 },
    });
    noLinger.update(1, [{ x: 8, y: 8 }]);
    expect(noLinger.isActive(8, 8)).toBe(true);
    noLinger.update(2, []);
    expect(noLinger.isActive(8, 8)).toBe(false);
  });

  it("handles empty focus behavior (dormant vs all-active)", () => {
    const dormant = new ActivityGrid({
      sectorSize: 8,
      bounds: { width: 24, height: 16 },
      lingerTicks: 2,
    });
    dormant.update(1, [{ x: 1, y: 1 }]);
    expect(dormant.activeSectorCount).toBe(1);
    dormant.update(2, []);
    expect(dormant.activeSectorCount).toBe(1);
    dormant.update(4, []);
    expect(dormant.activeSectorCount).toBe(0);

    const allActive = new ActivityGrid({
      sectorSize: 8,
      bounds: { width: 24, height: 16 },
      onEmptyFocus: "all-active",
      lingerTicks: 0,
    });
    allActive.update(1, [{ x: 1, y: 1 }]);
    expect(allActive.activeSectorCount).toBe(1);
    allActive.update(2, []);
    expect(allActive.activeSectorCount).toBe(6);
    expect(allActive.isActive(5, 5)).toBe(true);
    expect(allActive.isActive(23.9, 15.9)).toBe(true);
    expect(allActive.isActive(24, 5)).toBe(false);
    const seen: string[] = [];
    allActive.forEachActiveSector((sx, sy) => seen.push(`${sx},${sy}`));
    expect(seen).toEqual(["0,0", "1,0", "2,0", "0,1", "1,1", "2,1"]);
    expect(allActive.snapshot().activeSectors).toEqual(allActive.activeSectors);
  });

  it("is deterministic across identical update sequences and exposes snapshots", () => {
    const make = (): ActivityGrid =>
      new ActivityGrid({
        sectorSize: 12,
        activeRadius: 18,
        lingerTicks: 7,
        bounds: { width: 96, height: 72, originX: -10, originY: -5 },
      });
    const a = make();
    const b = make();
    let tick = 0;
    const snapshotsA: ActivityGridSnapshot[] = [];
    for (let step = 0; step < 40; step += 1) {
      tick += 1;
      const foci =
        step % 7 === 0
          ? []
          : [
              { x: -10 + ((step * 13) % 90), y: -5 + ((step * 17) % 70) },
              { x: -10 + ((step * 7 + 5) % 90), y: -5 + ((step * 11 + 3) % 70), radius: 5 },
            ];
      a.update(tick, foci);
      b.update(tick, foci);
      snapshotsA.push(a.snapshot());
      expect(b.snapshot()).toEqual(a.snapshot());
      expect(a.getStats()).toEqual(b.getStats());
    }
    expect(a.activeSectorCount).toBeGreaterThan(0);
    expect(a.getStats().updates).toBe(40);
    expect(a.getStats().totalActiveSectorTicks).toBeGreaterThan(0);
    expect(new Set(snapshotsA.map((s) => JSON.stringify(s.activeSectors))).size).toBeGreaterThan(1);

    // Reset clears activity and counters.
    a.reset();
    expect(a.activeSectorCount).toBe(0);
    expect(a.getStats()).toMatchObject({
      tick: 0,
      updates: 0,
      activeSectorCount: 0,
      lastFocusCount: 0,
      markedSectorsLastUpdate: 0,
      totalActiveSectorTicks: 0,
    });
  });

  it("handles a 512x512 world with 4096 sectors cheaply", () => {
    // 512x512 / sectorSize 8 = 64x64 = 4096 sectors.
    const grid = new ActivityGrid({
      sectorSize: 8,
      activeRadius: 24,
      lingerTicks: 20,
      bounds: { width: 512, height: 512 },
    });
    expect(grid.sectorColumns).toBe(64);
    expect(grid.sectorRows).toBe(64);

    const allGrid = new ActivityGrid({
      sectorSize: 8,
      bounds: { width: 512, height: 512 },
      onEmptyFocus: "all-active",
    });
    allGrid.update(1, []);
    expect(allGrid.activeSectorCount).toBe(4096);
    expect(allGrid.activeSectors).toHaveLength(4096);
    expect(allGrid.activeSectors[0]).toEqual({ sx: 0, sy: 0 });
    expect(allGrid.activeSectors[4095]).toEqual({ sx: 63, sy: 63 });

    // Marking 8 foci across the grid stays local and fast.
    const foci = Array.from({ length: 8 }, (_, i) => ({
      x: 20 + i * 62,
      y: 30 + ((i * 47) % 450),
    }));
    grid.update(1, foci);
    const activeAtStart = grid.activeSectorCount;
    expect(activeAtStart).toBeGreaterThan(0);
    expect(activeAtStart).toBeLessThan(4096);

    const started = performance.now();
    const updates = 500;
    for (let tick = 2; tick <= updates; tick += 1) {
      const moving = foci.map((focus, index) => ({
        x: (focus.x + tick * (index % 2 === 0 ? 0.5 : -0.25) + 512) % 512,
        y: focus.y,
      }));
      grid.update(tick, moving);
      if (tick % 125 === 0) {
        expect(grid.isActive(moving[0]!.x, moving[0]!.y)).toBe(true);
      }
    }
    const elapsedMs = performance.now() - started;
    // Generous upper bound: the operation is a few hundred small map updates,
    // this only guards against accidental O(sectors) full scans thrashing.
    expect(elapsedMs).toBeLessThan(2000);
    expect(grid.getStats().updates).toBe(updates);
    expect(grid.getStats().activeSectorCount).toBeLessThan(4096);
  });
});
