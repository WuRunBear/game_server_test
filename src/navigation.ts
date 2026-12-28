import { checkedWorldSize, inWorld, type Navigation, type Point } from "./contracts.js";

type Box = { left: number; top: number; right: number; bottom: number };
type Hit = { box: Box; enter: number; leave: number };

const EPS = 1e-9;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const inside = (p: Point, b: Box) => p.x > b.left + EPS && p.x < b.right - EPS &&
  p.y > b.top + EPS && p.y < b.bottom - EPS;

// Intersect the open x and y intervals. A single corner contact is not a crossing.
function crossing(a: Point, b: Point, box: Box, size: number): Hit | undefined {
  const { left, right, top, bottom } = box;
  if (Math.max(a.x, b.x) <= left + EPS || Math.min(a.x, b.x) >= right - EPS ||
      Math.max(a.y, b.y) <= top + EPS || Math.min(a.y, b.y) >= bottom - EPS) return;
  // A newly placed obstacle may surround the mover. Only that box permits an exit.
  if (inside(a, box)) return;
  const dx = b.x - a.x, dy = b.y - a.y;
  const enter = Math.max(0,
    dx ? ((dx > 0 ? left : right) - a.x) / dx : -Infinity,
    dy ? ((dy > 0 ? top : bottom) - a.y) / dy : -Infinity);
  const leave = Math.min(1,
    dx ? ((dx > 0 ? right : left) - a.x) / dx : Infinity,
    dy ? ((dy > 0 ? bottom : top) - a.y) / dy : Infinity);
  if (leave - enter > EPS / size) return { box, enter, leave };
}

// Contact points lie in a closed rectangle. Snap roundoff at its edges so
// subsequent steps stay exactly on the face even for fractional coordinates.
function contact(a: Point, b: Point, t: number, box: Box): Point {
  const x = a.x + t * (b.x - a.x), y = a.y + t * (b.y - a.y);
  return {
    x: x <= box.left + EPS ? box.left : x >= box.right - EPS ? box.right : x,
    y: y <= box.top + EPS ? box.top : y >= box.bottom - EPS ? box.bottom : y,
  };
}

function approach(a: Point, goal: Point, box: Box, size: number): Point | undefined {
  if (!inside(a, box)) return contact(a, goal, crossing(a, goal, box, size)?.enter ?? 0, box);
  const exits = [
    { x: box.left, y: a.y }, { x: box.right, y: a.y },
    { x: a.x, y: box.top }, { x: a.x, y: box.bottom },
  ];
  return exits.filter(p => inWorld(p, size)).sort((p, q) => distance(a, p) - distance(a, q))[0];
}

// Take the shorter of the two perimeter walks, excluding corners outside the map.
function detour(start: Point, end: Point, box: Box, size: number): Point[] | undefined {
  const { left, right, top, bottom } = box;
  const corners = [
    { x: left, y: top }, { x: right, y: top },
    { x: right, y: bottom }, { x: left, y: bottom },
  ];
  const side = (p: Point) => p.y === top ? 0 : p.x === right ? 1 : p.y === bottom ? 2 : 3;
  function clockwise(a: Point, b: Point) {
    const path = [a];
    for (let i = side(a); i !== side(b); i = (i + 1) % 4) path.push(corners[(i + 1) % 4]!);
    path.push(b);
    return path;
  }
  const length = (path: Point[]) => path.reduce((d, p, i) => i ? d + distance(path[i - 1]!, p) : d, 0);
  return [clockwise(start, end), clockwise(end, start).reverse()]
    .filter(path => path.every(p => inWorld(p, size))).sort((p, q) => length(p) - length(q))[0];
}

/** Static, separated square obstacles. Boundaries can be walked along. */
export class SquareObstacles implements Navigation {
  private readonly boxes: Box[];
  private readonly size: number;

  constructor(centers: readonly Point[], halfSize: number, size?: number) {
    this.size = checkedWorldSize(size);
    if (!Number.isFinite(halfSize) || halfSize <= 0) throw new RangeError("Invalid obstacle size");
    this.boxes = centers.map(center => {
      if (!inWorld(center, this.size)) throw new RangeError("Invalid obstacle center");
      return {
        left: center.x - halfSize, right: center.x + halfSize,
        top: center.y - halfSize, bottom: center.y + halfSize,
      };
    });
  }

  clip(from: Point, to: Point): Point {
    if (!inWorld(from, this.size) || !Number.isFinite(to.x) || !Number.isFinite(to.y)) {
      throw new RangeError("Invalid movement");
    }
    const dx = to.x - from.x, dy = to.y - from.y;
    const fraction = Math.min(1,
      dx ? ((dx > 0 ? this.size : 0) - from.x) / dx : Infinity,
      dy ? ((dy > 0 ? this.size : 0) - from.y) / dy : Infinity);
    const end = !inWorld(to, this.size)
      ? contact(from, to, fraction, { left: 0, top: 0, right: this.size, bottom: this.size })
      : { x: to.x, y: to.y };
    let first: Hit | undefined;
    for (const box of this.boxes) {
      const hit = crossing(from, end, box, this.size);
      if (hit && (!first || hit.enter < first.enter)) first = hit;
    }
    return first ? contact(from, end, first.enter, first.box) : end;
  }

  route(from: Point, goal: Point): Point[] {
    if (!inWorld(from, this.size) || !inWorld(goal, this.size)) return [];
    const target = this.boxes.find(box => inside(goal, box));
    const end = target ? approach(from, goal, target, this.size) : { x: goal.x, y: goal.y };
    if (!end || !inWorld(end, this.size)) return [];

    // With separated boxes, replacing each blocked interval by its perimeter
    // yields a valid path without building a visibility graph for the whole map.
    const hits: Hit[] = [];
    for (const box of this.boxes) {
      const hit = crossing(from, end, box, this.size);
      if (hit) hits.push(hit);
    }
    if (!hits.length) return [end];
    hits.sort((a, b) => a.enter - b.enter);
    const path = [from];
    const clear = (a: Point, b: Point) => !this.boxes.some(box => crossing(a, b, box, this.size));
    function append(p: Point): boolean {
      const last = path.at(-1)!;
      if (distance(last, p) < EPS) return true;
      if (!clear(last, p)) return false;
      while (path.length >= 2 && clear(path.at(-2)!, p)) path.pop();
      path.push(p);
      return true;
    }
    for (const { box, enter, leave } of hits) {
      const arc = detour(contact(from, end, enter, box), contact(from, end, leave, box), box, this.size);
      if (!arc?.every(append)) return [];
    }
    return append(end) ? path.slice(1) : [];
  }
}
