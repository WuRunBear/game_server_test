export const DAY = 800;
export const CYCLE = DAY + 400;
const HEAT_START = 200;
const HEAT_END = 640;
const RAIN = 300;

export function weatherSeed(worldId: string): number {
  let seed = 0x811c9dc5;
  for (let i = 0; i < worldId.length; i++) {
    seed = Math.imul(seed ^ worldId.charCodeAt(i), 0x01000193);
  }
  return seed >>> 0;
}

// Each draw belongs to one place or individual on one day, independent of observers.
export function draw(seed: number, day: number, index: number) {
  let n = seed ^ Math.imul(day, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca77);
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}

function rainStart(seed: number, day: number): number {
  // A stride from 1 to 30 visits all 31 possible start times before repeating.
  seed >>>= 0;
  const stride = 1 + seed % 30;
  const slot = (seed % 31 + day * stride) % 31;
  return day * CYCLE + 240 + slot * 20;
}

export function rainEnd(seed: number, day: number): number {
  return rainStart(seed, day) + RAIN;
}

type Weather = { kind: "clear" | "rain" | "heat"; nextAt: number; rainAt: number };

export function weatherAt(seed: number, tick: number): Weather {
  const day = Math.floor(tick / CYCLE);
  const start = day * CYCLE;
  const rain = rainStart(seed, day);
  if (tick >= rain && tick < rain + RAIN) {
    return { kind: "rain", nextAt: rain + RAIN, rainAt: rain };
  }
  const rainAt = tick < rain ? rain : rainStart(seed, day + 1);
  if (tick < start + HEAT_START) return { kind: "clear", nextAt: start + HEAT_START, rainAt };
  if (tick < start + HEAT_END) {
    return { kind: "heat", nextAt: Math.min(start + HEAT_END, rainAt), rainAt };
  }
  return { kind: "clear", nextAt: Math.min(start + CYCLE + HEAT_START, rainAt), rainAt };
}

// Every complete day contributes exactly RAIN frames. Count through tick, inclusive.
function rainThrough(seed: number, tick: number): number {
  const day = Math.floor(tick / CYCLE);
  return day * RAIN + Math.max(0, Math.min(RAIN, tick - rainStart(seed, day) + 1));
}

export function rainTicks(seed: number, from: number, to: number): number {
  return to <= from ? 0 : rainThrough(seed, to) - rainThrough(seed, from);
}

export function afterRain(seed: number, from: number, amount: number): number {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("Invalid rain duration");
  if (amount === 0) return from;
  const index = rainThrough(seed, from) + amount - 1;
  return rainStart(seed, Math.floor(index / RAIN)) + index % RAIN;
}

const TIDE = CYCLE / 2;
const TURN = TIDE / 2;

/** Structures must stay dry even at the highest tide. */
export function permanentLand(point: { x: number; y: number }): boolean {
  return terrainAt(point, TURN) === "land";
}

export function tideAt(tick: number) {
  const elapsed = tick % TIDE;
  const progress = Math.min(elapsed, TIDE - elapsed);
  return {
    level: (1 + Math.sin(Math.PI * (progress / TURN - 0.5))) / 2,
    rising: elapsed < TURN,
    turnsAt: tick - tick % TURN + TURN,
  };
}

const BEACH = 30;
type Edge = Readonly<{ x: number; y: number; dx: number; dy: number; length2: number }>;

// Quadratic control points and endpoints of the island, starting at (201, 415).
// Subdivide once, keeping the curve-to-chord error below 0.02 world units.
function coastline() {
  const curves = [
    [189, 382, 228, 351], [251, 341, 276, 308], [310, 274, 365, 294],
    [392, 301, 436, 280], [484, 260, 526, 298], [542, 313, 565, 312],
    [605, 312, 610, 362], [611, 380, 641, 404], [665, 429, 643, 452],
    [636, 467, 605, 474], [590, 480, 582, 516], [566, 559, 511, 547],
    [476, 530, 444, 548], [417, 571, 380, 557], [351, 540, 315, 546],
    [271, 553, 269, 512], [268, 482, 228, 469], [197, 460, 201, 415],
  ] as const;
  const edges: Edge[] = [];
  let x = 201, y = 415;
  for (const [cx, cy, endX, endY] of curves) {
    const startX = x, startY = y;
    for (let i = 1; i <= 32; i++) {
      const t = i / 32, u = 1 - t;
      const nx = u * u * startX + 2 * t * u * cx + t * t * endX;
      const ny = u * u * startY + 2 * t * u * cy + t * t * endY;
      const dx = nx - x, dy = ny - y;
      edges.push({ x, y, dx, dy, length2: dx * dx + dy * dy });
      x = nx;
      y = ny;
    }
  }
  // Index horizontal strips once. No tide can reach farther than BEACH from an edge.
  const strips = Math.ceil(Math.max(...edges.map(edge => edge.y)) / BEACH) + 1;
  return Object.freeze(Array.from({ length: strips }, (_, row) => Object.freeze(
    edges.filter(({ y, dy }) => Math.max(y, y + dy) >= (row - 1) * BEACH &&
      Math.min(y, y + dy) <= (row + 2) * BEACH),
  )));
}

const coast = coastline();

export function terrainAt(point: { x: number; y: number }, tick: number): "land" | "shallows" | "sea" {
  const strip = coast[Math.floor(point.y / BEACH)];
  if (!strip?.length) return "sea";
  let inside = false;
  let distance2 = Infinity;
  for (const edge of strip) {
    const x = point.x - edge.x, y = point.y - edge.y;
    // Crossings of a ray pointing east determine which side of the shore we are on.
    if ((y < 0) !== (y < edge.dy) && x < y * edge.dx / edge.dy) inside = !inside;
    const t = Math.max(0, Math.min(1, (x * edge.dx + y * edge.dy) / edge.length2));
    distance2 = Math.min(distance2, (x - t * edge.dx) ** 2 + (y - t * edge.dy) ** 2);
  }
  const { level } = tideAt(tick);
  const width = inside ? 10 * level : BEACH - 20 * level;
  if (distance2 <= width * width) return "shallows";
  return inside ? "land" : "sea";
}
