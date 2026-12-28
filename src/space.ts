import { checkedWorldSize, inWorld, type Located, type Point } from "./contracts.js";

const CELL_SIZE = 64;

/** Each occupied cell references the space's own records. Public snapshots are shallow copies. */
export class EntitySpace<T extends Located> {
  private readonly entities = new Map<string, T>();
  private readonly cells = new Map<number, Set<T>>();
  private readonly side: number;
  private readonly columns: number;

  constructor(size?: number) {
    this.side = checkedWorldSize(size);
    this.columns = Math.floor(this.side / CELL_SIZE) + 1;
  }

  get size(): number {
    return this.entities.size;
  }

  private cell(value: number): number {
    return Math.max(0, Math.min(this.columns - 1, Math.floor(value / CELL_SIZE)));
  }

  private key(point: Point): number {
    if (!inWorld(point, this.side)) throw new RangeError("Invalid entity position");
    return this.cell(point.y) * this.columns + this.cell(point.x);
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
    const index = this.key(copy);
    this.entities.set(copy.id, copy);
    this.attach(index, copy);
  }

  replace(entity: T): boolean {
    const copy = { ...entity };
    const previous = this.entities.get(copy.id);
    if (!previous) return false;
    const index = this.key(copy);
    this.detach(this.key(previous), previous);
    this.entities.set(copy.id, copy);
    this.attach(index, copy);
    return true;
  }

  move(id: string, point: Point): boolean {
    const entity = this.entities.get(id);
    if (!entity) return false;
    const { x, y } = point;
    const from = this.key(entity);
    const to = this.key({ x, y });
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
    this.detach(this.key(entity), entity);
    return this.entities.delete(id);
  }

  get(id: string): T | undefined {
    const entity = this.entities.get(id);
    return entity && { ...entity };
  }

  all(): T[] {
    return Array.from(this.entities.values(), entity => ({ ...entity }));
  }

  nearby(point: Point, radius: number): T[] {
    if (!inWorld(point, this.side)) throw new RangeError("Invalid search center");
    if (!Number.isFinite(radius) || radius < 0) throw new RangeError("Invalid search radius");
    const { x, y } = point;
    const left = this.cell(x - radius), right = this.cell(x + radius);
    const top = this.cell(y - radius), bottom = this.cell(y + radius);
    const result: T[] = [];
    for (let row = top; row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        const bucket = this.cells.get(row * this.columns + col);
        if (!bucket) continue;
        for (const entity of bucket) {
          if (Math.hypot(entity.x - x, entity.y - y) <= radius) result.push({ ...entity });
        }
      }
    }
    return result;
  }
}
