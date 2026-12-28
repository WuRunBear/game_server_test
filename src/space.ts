import { WORLD_SIZE, type Located } from "./contracts.js";

type Point = Pick<Located, "x" | "y">;
const CELL_SIZE = 64;
const COLUMNS = Math.floor(WORLD_SIZE / CELL_SIZE) + 1;

function checkPosition(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > WORLD_SIZE || y > WORLD_SIZE) {
    throw new RangeError("Invalid entity position");
  }
}

function cell(value: number): number {
  return Math.max(0, Math.min(COLUMNS - 1, Math.floor(value / CELL_SIZE)));
}

function key(x: number, y: number): number {
  return cell(y) * COLUMNS + cell(x);
}

/** Each occupied cell references the space's own records. Public snapshots are shallow copies. */
export class EntitySpace<T extends Located> {
  private readonly entities = new Map<string, T>();
  private readonly cells = new Map<number, Set<T>>();

  get size(): number {
    return this.entities.size;
  }

  private attach(index: number, entity: T): void {
    let bucket = this.cells.get(index);
    if (!bucket) {
      bucket = new Set();
      this.cells.set(index, bucket);
    }
    bucket.add(entity);
  }

  private detach(index: number, entity: T): void {
    const bucket = this.cells.get(index);
    if (bucket?.delete(entity) && !bucket.size) this.cells.delete(index);
  }

  add(entity: T): void {
    const copy = { ...entity };
    if (typeof copy.id !== "string" || !copy.id.trim()) throw new Error("Invalid entity ID");
    if (this.entities.has(copy.id)) throw new Error("Duplicate entity ID");
    checkPosition(copy.x, copy.y);
    this.entities.set(copy.id, copy);
    this.attach(key(copy.x, copy.y), copy);
  }

  replace(entity: T): boolean {
    const copy = { ...entity };
    const previous = this.entities.get(copy.id);
    if (!previous) return false;
    checkPosition(copy.x, copy.y);
    this.detach(key(previous.x, previous.y), previous);
    this.entities.set(copy.id, copy);
    this.attach(key(copy.x, copy.y), copy);
    return true;
  }

  move(id: string, point: Point): boolean {
    const entity = this.entities.get(id);
    if (!entity) return false;
    const { x, y } = point;
    checkPosition(x, y);
    const from = key(entity.x, entity.y);
    const to = key(x, y);
    if (from !== to) {
      this.detach(from, entity);
      this.attach(to, entity);
    }
    entity.x = x;
    entity.y = y;
    return true;
  }

  remove(id: string): boolean {
    const entity = this.entities.get(id);
    if (!entity) return false;
    this.detach(key(entity.x, entity.y), entity);
    return this.entities.delete(id);
  }

  get(id: string): T | undefined {
    const entity = this.entities.get(id);
    return entity && { ...entity };
  }

  all(): T[] {
    return Array.from(this.entities.values(), entity => ({ ...entity }));
  }

  nearby({ x, y }: Point, radius: number): T[] {
    checkPosition(x, y);
    if (!Number.isFinite(radius) || radius < 0) throw new RangeError("Invalid search radius");
    const left = cell(x - radius), right = cell(x + radius);
    const top = cell(y - radius), bottom = cell(y + radius);
    const result: T[] = [];
    for (let row = top; row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        const bucket = this.cells.get(row * COLUMNS + col);
        if (!bucket) continue;
        for (const entity of bucket) {
          if (Math.hypot(entity.x - x, entity.y - y) <= radius) result.push({ ...entity });
        }
      }
    }
    return result;
  }
}
