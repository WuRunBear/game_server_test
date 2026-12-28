import assert from "node:assert/strict";
import test from "node:test";
import { WORLD_SIZE, type Navigation, type Point } from "../src/contracts.js";
import { SquareObstacles } from "../src/navigation.js";

const p = (x: number, y: number) => ({ x, y });
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

// Follow the proposed route in small increments, as the movement loop would.
function walk(nav: Navigation, start: Point, goal: Point) {
  const path = nav.route(start, goal);
  assert.ok(path.length);
  let current = start;
  for (const waypoint of path) {
    const length = distance(current, waypoint);
    assert.ok(length > 0);
    assert.deepEqual(nav.clip(current, waypoint), waypoint);
    const steps = Math.ceil(length / 2.25);
    for (let n = steps; n > 0; n--) {
      const next = p(current.x + (waypoint.x - current.x) / n, current.y + (waypoint.y - current.y) / n);
      current = nav.clip(current, next);
      assert.ok(distance(current, next) < 1e-8);
    }
    assert.ok(distance(current, waypoint) < 1e-8);
  }
  return path;
}

test("clear paths are direct and manual movement stops on the world boundary", () => {
  const nav = new SquareObstacles([], 8);
  const from = p(100, 100), goal = { ...p(250, 100), private: true };
  assert.deepEqual(nav.route(from, goal), [p(250, 100)]);
  assert.deepEqual(nav.clip(from, goal), p(250, 100));
  assert.deepEqual(nav.clip(from, p(-100, 200)), p(0, 150));
  assert.deepEqual(nav.clip(p(799, 400), p(802, 403)), p(WORLD_SIZE, 401));
  assert.deepEqual(nav.route(from, p(801, 100)), []);
  assert.deepEqual(new SquareObstacles([p(400, 400)], 500).route(from, goal), []);
});

test("a swept segment stops at the nearest face or corner, but may graze or follow it", () => {
  const nav = new SquareObstacles([p(150, 100), p(100, 100)], 8);
  assert.deepEqual(nav.clip(p(20, 100), p(500, 100)), p(92, 100));
  assert.deepEqual(nav.clip(p(500, 100), p(20, 100)), p(158, 100));
  assert.deepEqual(nav.clip(p(100, 200), p(100, 0)), p(100, 108));
  assert.deepEqual(nav.clip(p(0, 0), p(200, 200)), p(92, 92));
  assert.deepEqual(nav.clip(p(92, 92), p(108, 108)), p(92, 92));
  assert.deepEqual(nav.clip(p(92, 92), p(108, 92)), p(108, 92));
  assert.deepEqual(nav.clip(p(80, 104), p(104, 80)), p(104, 80));
  const cut = nav.clip(p(80, 104.0001), p(104, 80.0001));
  assert.ok(distance(cut, p(92, 92.0001)) < 1e-9);
});

test("fractional contact stays on a face and can continue along it to the corner", () => {
  const center = p(300.1, 315.35);
  const nav = new SquareObstacles([center], 8);
  const hit = nav.clip(p(50.67, 316.12), p(720.4, 310.38));
  assert.equal(hit.x, center.x - 8);
  assert.deepEqual(nav.clip(p(hit.x + 1e-12, hit.y), center), hit);
  const corner = p(hit.x, center.y - 8);
  assert.deepEqual(nav.clip(hit, corner), corner);
  assert.deepEqual(nav.clip(corner, p(center.x + 11, corner.y)), p(center.x + 11, corner.y));
  const goal = p(758.272, 311.837);
  assert.deepEqual(walk(nav, hit, goal).at(-1), goal);
});

test("a mover enclosed by new construction can leave but cannot cross a second box", () => {
  const start = p(100, 100);
  const nav = new SquareObstacles([start, p(140, 100)], 8);
  assert.deepEqual(nav.clip(start, p(105, 100)), p(105, 100));
  assert.deepEqual(nav.clip(p(105, 100), p(180, 100)), p(132, 100));
  assert.deepEqual(nav.clip(p(108, 100), start), p(108, 100));
  assert.deepEqual(walk(nav, start, p(180, 100)).at(-1), p(180, 100));
  assert.deepEqual(walk(nav, p(95, 100), start), [p(92, 100)]);
});

test("an occupied goal ends on its approach face, including when another box blocks the way", () => {
  const target = p(150, 100);
  const nav = new SquareObstacles([p(100, 100), target], 8);
  const path = walk(nav, p(30, 100), target);
  assert.deepEqual(path.at(-1), p(142, 100));
  assert.ok(distance(path.at(-1)!, target) <= 20);
  assert.deepEqual(walk(nav, p(200, 150), target), [p(158, 108)]);
  assert.deepEqual(walk(nav, p(150, 50), p(150, 103)), [p(150, 92)]);
});

test("multiple detours simplify to visible corners and do not depend on input order", () => {
  const centers = Array.from({ length: 24 }, (_, i) => p(80 + i * 26, 110.125));
  const nav = new SquareObstacles(centers, 8);
  const start = p(10, 110.125), end = p(790, 110.125);
  const route = walk(nav, start, end);
  assert.equal(route.length, 3);
  assert.deepEqual(new SquareObstacles(centers.reverse(), 8).route(start, end), route);
  centers[0]!.x = 5;
  route[0]!.x = 0;
  assert.equal(nav.route(start, end)[0]?.x, 72);
  const edge = new SquareObstacles([p(400, 4)], 8);
  assert.deepEqual(walk(edge, p(10, 0), p(790, 0)).at(-1), p(790, 0));
});
