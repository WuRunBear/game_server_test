/**
 * Spatial hash used for interest management (area-of-interest queries).
 * Pure in-memory index; it is never persisted and is rebuilt from entity
 * transforms on restore.
 */
import type { EntityId } from "./types.js";

export interface SpatialPosition {
  readonly space: string;
  readonly x: number;
  readonly y: number;
  readonly cellX: number;
  readonly cellY: number;
}

const DEFAULT_CELL_SIZE = 32;

export class SpatialIndex {
  private readonly cellSize: number;
  private readonly cells = new Map<string, Set<EntityId>>();
  private readonly positions = new Map<EntityId, SpatialPosition>();
  private readonly spaceEntities = new Map<string, Set<EntityId>>();

  constructor(cellSize: number = DEFAULT_CELL_SIZE) {
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new Error(`SpatialIndex cellSize must be a positive finite number, got ${cellSize}`);
    }
    this.cellSize = cellSize;
  }

  /** Insert or move an entity. */
  set(eid: EntityId, space: string, x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`SpatialIndex.set: non-finite position (${x}, ${y}) for entity ${eid}`);
    }
    if (typeof space !== "string" || space.length === 0) {
      throw new Error(`SpatialIndex.set: space must be a non-empty string`);
    }
    const cellX = Math.floor(x / this.cellSize);
    const cellY = Math.floor(y / this.cellSize);
    const prev = this.positions.get(eid);
    if (prev && prev.space === space && prev.cellX === cellX && prev.cellY === cellY) {
      // Same cell: only update the exact coordinates.
      this.positions.set(eid, { space, x, y, cellX, cellY });
      return;
    }
    if (prev) this.unlink(eid, prev);

    const cellKey = cellKeyOf(space, cellX, cellY);
    let cell = this.cells.get(cellKey);
    if (!cell) {
      cell = new Set<EntityId>();
      this.cells.set(cellKey, cell);
    }
    cell.add(eid);
    let inSpace = this.spaceEntities.get(space);
    if (!inSpace) {
      inSpace = new Set<EntityId>();
      this.spaceEntities.set(space, inSpace);
    }
    inSpace.add(eid);
    this.positions.set(eid, { space, x, y, cellX, cellY });
  }

  /** Remove an entity from the index (no-op when absent). */
  remove(eid: EntityId): void {
    const prev = this.positions.get(eid);
    if (!prev) return;
    this.unlink(eid, prev);
    this.positions.delete(eid);
  }

  /** Remove everything (used on world teardown / test reset). */
  clear(): void {
    this.cells.clear();
    this.positions.clear();
    this.spaceEntities.clear();
  }

  /** Number of indexed entities. */
  get size(): number {
    return this.positions.size;
  }

  /**
   * Entities in `space` within `radius` (Euclidean, inclusive) of (x, y),
   * sorted ascending by entity id. `radius === Infinity` returns every entity
   * in the space. A negative radius returns an empty array.
   */
  queryRadius(space: string, x: number, y: number, radius: number): EntityId[] {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`SpatialIndex.queryRadius: non-finite center (${x}, ${y})`);
    }
    if (Number.isNaN(radius) || radius < 0) return [];
    if (radius === Infinity) {
      const all = this.spaceEntities.get(space);
      if (!all) return [];
      return [...all].sort((a, b) => a - b);
    }
    const minCellX = Math.floor((x - radius) / this.cellSize);
    const maxCellX = Math.floor((x + radius) / this.cellSize);
    const minCellY = Math.floor((y - radius) / this.cellSize);
    const maxCellY = Math.floor((y + radius) / this.cellSize);
    const radiusSq = radius * radius;
    const result: EntityId[] = [];
    for (let cx = minCellX; cx <= maxCellX; cx += 1) {
      for (let cy = minCellY; cy <= maxCellY; cy += 1) {
        const cell = this.cells.get(cellKeyOf(space, cx, cy));
        if (!cell) continue;
        for (const eid of cell) {
          const pos = this.positions.get(eid);
          if (!pos) continue;
          const dx = pos.x - x;
          const dy = pos.y - y;
          if (dx * dx + dy * dy <= radiusSq) result.push(eid);
        }
      }
    }
    return result.sort((a, b) => a - b);
  }

  private unlink(eid: EntityId, pos: SpatialPosition): void {
    const key = cellKeyOf(pos.space, pos.cellX, pos.cellY);
    const cell = this.cells.get(key);
    if (cell) {
      cell.delete(eid);
      if (cell.size === 0) this.cells.delete(key);
    }
    const inSpace = this.spaceEntities.get(pos.space);
    if (inSpace) {
      inSpace.delete(eid);
      if (inSpace.size === 0) this.spaceEntities.delete(pos.space);
    }
  }
}

function cellKeyOf(space: string, cellX: number, cellY: number): string {
  return `${space}\u0000${cellX},${cellY}`;
}
