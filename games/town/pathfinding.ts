/**
 * Deterministic A* pathfinding on the town tile grid.
 *
 * - Walkable codes and per-tile costs come from `map.ts` (roads/plaza/bridge
 *   are cheaper than grass/forest; water and building tiles are blocked).
 * - 8-directional movement with diagonal corner-cut prevention.
 * - Deterministic tie-breaking by (f, h, tile index); reusable typed-array
 *   scratch buffers so repeated queries allocate only the returned path.
 */
import { TILE_COST, isWalkableTileCode, type TownMap } from "./map.js";

const SQRT2 = Math.SQRT2;
const MIN_COST10 = 6; // cheapest walkable tile cost * 10 (road/plaza = 0.6)

// Fixed neighbor order: orthogonal first, then diagonals.
const DX = [1, -1, 0, 0, 1, -1, 1, -1] as const;
const DY = [0, 0, 1, -1, 1, 1, -1, -1] as const;

export class GridPathfinder {
  readonly width: number;
  readonly height: number;
  private readonly cost10: Int16Array;
  private readonly gScore: Float64Array;
  private readonly fScore: Float64Array;
  private readonly hScore: Float64Array;
  private readonly cameFrom: Int32Array;
  private readonly seenStamp: Int32Array;
  private readonly closedStamp: Int32Array;
  private readonly heapStamp: Int32Array;
  private readonly heapPos: Int32Array;
  private readonly heap: Int32Array;
  private heapSize = 0;
  private stamp = 0;

  constructor(map: TownMap) {
    this.width = map.width;
    this.height = map.height;
    const n = map.width * map.height;
    this.cost10 = new Int16Array(n);
    this.rebuild(map);
    this.gScore = new Float64Array(n);
    this.fScore = new Float64Array(n);
    this.hScore = new Float64Array(n);
    this.cameFrom = new Int32Array(n);
    this.seenStamp = new Int32Array(n);
    this.closedStamp = new Int32Array(n);
    this.heapStamp = new Int32Array(n);
    this.heapPos = new Int32Array(n);
    this.heap = new Int32Array(n);
  }

  /** Refresh walkable cost grid after map tile mutations (same dimensions). */
  rebuild(map: TownMap): void {
    const n = this.width * this.height;
    this.cost10.fill(0);
    for (let i = 0; i < n; i += 1) {
      const code = map.tiles[i] ?? 7;
      if (isWalkableTileCode(code)) {
        this.cost10[i] = Math.max(1, Math.round((TILE_COST[code] ?? 1) * 10));
      }
    }
  }

  private heuristic(index: number, goalX: number, goalY: number): number {
    const x = index % this.width;
    const y = (index - x) / this.width;
    const dx = Math.abs(x - goalX);
    const dy = Math.abs(y - goalY);
    const min = dx < dy ? dx : dy;
    const max = dx < dy ? dy : dx;
    return (max + (SQRT2 - 1) * min) * MIN_COST10;
  }

  private less(a: number, b: number): boolean {
    const fa = this.fScore[a]!;
    const fb = this.fScore[b]!;
    if (fa !== fb) return fa < fb;
    const ha = this.hScore[a]!;
    const hb = this.hScore[b]!;
    if (ha !== hb) return ha < hb;
    return a < b;
  }

  private heapPushOrDecrease(index: number): void {
    const stamp = this.stamp;
    if (this.heapStamp[index] !== stamp) {
      this.heapStamp[index] = stamp;
      this.heapPos[index] = this.heapSize;
      this.heap[this.heapSize] = index;
      this.heapSize += 1;
    }
    let pos = this.heapPos[index]!;
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      const parentIndex = this.heap[parent]!;
      if (!this.less(index, parentIndex)) break;
      this.heap[pos] = parentIndex;
      this.heapPos[parentIndex] = pos;
      pos = parent;
    }
    this.heap[pos] = index;
    this.heapPos[index] = pos;
  }

  private heapPop(): number {
    const top = this.heap[0]!;
    const stamp = this.stamp;
    this.heapStamp[top] = 0;
    this.heapPos[top] = -1;
    this.heapSize -= 1;
    if (this.heapSize === 0) return top;
    const last = this.heap[this.heapSize]!;
    let pos = 0;
    for (;;) {
      const left = pos * 2 + 1;
      if (left >= this.heapSize) break;
      const right = left + 1;
      let child = left;
      if (right < this.heapSize && this.less(this.heap[right]!, this.heap[left]!)) {
        child = right;
      }
      const childIndex = this.heap[child]!;
      if (!this.less(childIndex, last)) break;
      this.heap[pos] = childIndex;
      this.heapPos[childIndex] = pos;
      pos = child;
    }
    this.heap[pos] = last;
    this.heapPos[last] = pos;
    void stamp;
    return top;
  }

  /**
   * Find a tile path from `startTile` to `goalTile` (tile indices). Returns the
   * sequence of tiles to step through excluding the start tile (empty array
   * when already there), or null when unreachable/blocked.
   */
  findPath(startTile: number, goalTile: number): number[] | null {
    const n = this.width * this.height;
    if (!Number.isInteger(startTile) || !Number.isInteger(goalTile)) return null;
    if (startTile < 0 || startTile >= n || goalTile < 0 || goalTile >= n) return null;
    if (this.cost10[startTile] === 0 || this.cost10[goalTile] === 0) return null;
    if (startTile === goalTile) return [];

    this.stamp += 1;
    if (this.stamp >= 0x7fffffff) {
      this.seenStamp.fill(0);
      this.closedStamp.fill(0);
      this.heapStamp.fill(0);
      this.stamp = 1;
    }
    const stamp = this.stamp;
    this.heapSize = 0;

    const goalX = goalTile % this.width;
    const goalY = (goalTile - goalX) / this.width;

    this.seenStamp[startTile] = stamp;
    this.gScore[startTile] = 0;
    this.hScore[startTile] = this.heuristic(startTile, goalX, goalY);
    this.fScore[startTile] = this.hScore[startTile]!;
    this.cameFrom[startTile] = -1;
    this.heapPushOrDecrease(startTile);

    let found = false;
    while (this.heapSize > 0) {
      const current = this.heapPop();
      if (current === goalTile) {
        found = true;
        break;
      }
      if (this.closedStamp[current] === stamp) continue;
      this.closedStamp[current] = stamp;

      const cx = current % this.width;
      const cy = (current - cx) / this.width;
      const currentG = this.gScore[current]!;

      for (let dir = 0; dir < 8; dir += 1) {
        const nx = cx + DX[dir]!;
        const ny = cy + DY[dir]!;
        if (nx < 0 || ny < 0 || nx >= this.width || ny >= this.height) continue;
        const neighbor = ny * this.width + nx;
        const tileCost = this.cost10[neighbor]!;
        if (tileCost === 0) continue;
        if (this.closedStamp[neighbor] === stamp) continue;
        const diagonal = dir >= 4;
        if (diagonal) {
          // No corner cutting: both orthogonal neighbors must be walkable.
          if (
            this.cost10[cy * this.width + nx] === 0 ||
            this.cost10[ny * this.width + cx] === 0
          ) {
            continue;
          }
        }
        const stepCost = diagonal ? tileCost * SQRT2 : tileCost;
        const tentativeG = currentG + stepCost;
        if (this.seenStamp[neighbor] !== stamp) {
          this.seenStamp[neighbor] = stamp;
          this.gScore[neighbor] = tentativeG;
          this.cameFrom[neighbor] = current;
          this.hScore[neighbor] = this.heuristic(neighbor, goalX, goalY);
          this.fScore[neighbor] = tentativeG + this.hScore[neighbor]!;
          this.heapPushOrDecrease(neighbor);
        } else if (tentativeG < this.gScore[neighbor]!) {
          this.gScore[neighbor] = tentativeG;
          this.cameFrom[neighbor] = current;
          this.fScore[neighbor] = tentativeG + this.hScore[neighbor]!;
          this.heapPushOrDecrease(neighbor);
        }
      }
    }

    if (!found) return null;
    const reversed: number[] = [];
    let node = goalTile;
    while (node !== startTile) {
      reversed.push(node);
      const prev = this.cameFrom[node]!;
      if (prev < 0) return null;
      node = prev;
    }
    reversed.reverse();
    return reversed;
  }
}

/** Convenience one-off path query (creates a fresh pathfinder; avoid in hot loops). */
export function findTilePath(map: TownMap, startTile: number, goalTile: number): number[] | null {
  return new GridPathfinder(map).findPath(startTile, goalTile);
}
