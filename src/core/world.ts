/**
 * World: the authoritative in-memory state container.
 *
 * Design constraints:
 * - Game logic is code-first: components are typed tokens created with
 *   defineComponent(); there is no schema/registry DSL.
 * - The world owns entity lifecycle, components, optional 2D transforms and the
 *   spatial index used for interest management. It does not know about sockets,
 *   sessions or persistence formats.
 * - Entity ids are monotonic and never reused inside one World instance.
 */
import type { ComponentType } from "./component.js";
import { SpatialIndex } from "./spatial.js";
import type { EntityId, Transform } from "./types.js";

export type ComponentEntry = readonly [ComponentType<any>, unknown];

export interface CreateEntityOptions {
  /** Stable participant identity this entity belongs to (unique per world). */
  ownerKey?: string;
  /** Optional 2D transform; entities without one are treated as global. */
  transform?: Transform;
  components?: readonly ComponentEntry[];
}

export interface RestoreEntityInput {
  id: EntityId;
  kind: string;
  ownerKey?: string;
  transform?: Transform;
  components?: readonly ComponentEntry[];
}

interface EntityRecord {
  id: EntityId;
  kind: string;
  ownerKey?: string;
  transform?: Transform;
  components: Map<ComponentType<any>, unknown>;
}

export interface WorldOptions {
  /** Cell size of the spatial hash (world units). */
  cellSize?: number;
}

const MIN_OWNER_KEY_LENGTH = 1;

export class World {
  private readonly records = new Map<EntityId, EntityRecord>();
  private readonly ownerIndex = new Map<string, EntityId>();
  private readonly componentTypes = new Map<string, ComponentType<any>>();
  private readonly spatial: SpatialIndex;
  private nextId: EntityId = 1;
  private currentTick = 0;

  constructor(options: WorldOptions = {}) {
    this.spatial = new SpatialIndex(options.cellSize);
  }

  // ---------------------------------------------------------------------------
  // Time
  // ---------------------------------------------------------------------------

  get tick(): number {
    return this.currentTick;
  }

  /** Advance the logical tick by one and return the new value. */
  advanceTick(): number {
    this.currentTick += 1;
    return this.currentTick;
  }

  setTick(tick: number): void {
    if (!Number.isInteger(tick) || tick < 0) {
      throw new Error(`World.setTick: tick must be a non-negative integer, got ${tick}`);
    }
    this.currentTick = tick;
  }

  // ---------------------------------------------------------------------------
  // Component types
  // ---------------------------------------------------------------------------

  /**
   * Register a component type by name so snapshots can resolve it on restore.
   * The same type token may be registered repeatedly; two different tokens with
   * the same name are rejected.
   */
  registerComponentType<T>(type: ComponentType<T>): void {
    this.registerTypeInternal(type);
  }

  getComponentType(name: string): ComponentType<any> | undefined {
    return this.componentTypes.get(name);
  }

  // ---------------------------------------------------------------------------
  // Entity lifecycle
  // ---------------------------------------------------------------------------

  createEntity(kind: string, options: CreateEntityOptions = {}): EntityId {
    this.assertKind(kind);
    const id = this.nextId;
    this.nextId += 1;
    this.insertEntity(id, kind, options);
    return id;
  }

  /**
   * Restore an entity with a fixed id (snapshot loading). The id must not be
   * in use; nextId is lifted above it so future ids cannot collide.
   */
  restoreEntity(input: RestoreEntityInput): EntityId {
    if (!Number.isInteger(input.id) || input.id < 1) {
      throw new Error(`World.restoreEntity: id must be a positive integer, got ${input.id}`);
    }
    if (this.records.has(input.id)) {
      throw new Error(`World.restoreEntity: entity ${input.id} already exists`);
    }
    this.assertKind(input.kind);
    this.insertEntity(input.id, input.kind, {
      ownerKey: input.ownerKey,
      transform: input.transform,
      components: input.components,
    });
    this.nextId = Math.max(this.nextId, input.id + 1);
    return input.id;
  }

  /** Destroy an entity and remove it from the spatial index. */
  destroyEntity(eid: EntityId): boolean {
    const record = this.records.get(eid);
    if (!record) return false;
    this.spatial.remove(eid);
    if (record.ownerKey !== undefined) {
      if (this.ownerIndex.get(record.ownerKey) === eid) this.ownerIndex.delete(record.ownerKey);
    }
    this.records.delete(eid);
    return true;
  }

  hasEntity(eid: EntityId): boolean {
    return this.records.has(eid);
  }

  entityCount(): number {
    return this.records.size;
  }

  /** All live entity ids in ascending order. */
  entityIds(): EntityId[] {
    return [...this.records.keys()].sort((a, b) => a - b);
  }

  getKind(eid: EntityId): string | undefined {
    return this.records.get(eid)?.kind;
  }

  findByKind(kind: string): EntityId[] {
    const ids: EntityId[] = [];
    for (const record of this.records.values()) {
      if (record.kind === kind) ids.push(record.id);
    }
    return ids.sort((a, b) => a - b);
  }

  // ---------------------------------------------------------------------------
  // Entity ids for persistence
  // ---------------------------------------------------------------------------

  getNextEntityId(): EntityId {
    return this.nextId;
  }

  setNextEntityId(value: EntityId): void {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`World.setNextEntityId: id must be a positive integer, got ${value}`);
    }
    let maxId = 0;
    for (const id of this.records.keys()) {
      if (id > maxId) maxId = id;
    }
    if (value <= maxId) {
      throw new Error(`World.setNextEntityId: ${value} must be greater than max live entity id ${maxId}`);
    }
    this.nextId = value;
  }

  // ---------------------------------------------------------------------------
  // Ownership
  // ---------------------------------------------------------------------------

  getOwnerKey(eid: EntityId): string | undefined {
    return this.records.get(eid)?.ownerKey;
  }

  /**
   * Bind or clear the owner key of an entity. Owner keys are unique across the
   * world; binding a key already used by another live entity throws.
   */
  setOwnerKey(eid: EntityId, ownerKey: string | undefined): void {
    const record = this.require(eid);
    if (ownerKey === undefined) {
      if (record.ownerKey !== undefined && this.ownerIndex.get(record.ownerKey) === eid) {
        this.ownerIndex.delete(record.ownerKey);
      }
      delete record.ownerKey;
      return;
    }
    this.assertOwnerKey(ownerKey);
    const existing = this.ownerIndex.get(ownerKey);
    if (existing !== undefined && existing !== eid) {
      throw new Error(`World.setOwnerKey: ownerKey "${ownerKey}" is already bound to entity ${existing}`);
    }
    if (record.ownerKey !== undefined && record.ownerKey !== ownerKey) {
      if (this.ownerIndex.get(record.ownerKey) === eid) this.ownerIndex.delete(record.ownerKey);
    }
    record.ownerKey = ownerKey;
    this.ownerIndex.set(ownerKey, eid);
  }

  findByOwnerKey(ownerKey: string): EntityId | undefined {
    return this.ownerIndex.get(ownerKey);
  }

  // ---------------------------------------------------------------------------
  // Transforms and spatial queries
  // ---------------------------------------------------------------------------

  getTransform(eid: EntityId): Readonly<Transform> | undefined {
    const t = this.records.get(eid)?.transform;
    return t ? { x: t.x, y: t.y, space: t.space } : undefined;
  }

  /** Attach or replace the transform of an entity. */
  setTransform(eid: EntityId, transform: Transform): void {
    const record = this.require(eid);
    const clean = validateTransform(transform);
    record.transform = clean;
    this.spatial.set(eid, clean.space, clean.x, clean.y);
  }

  /** Partially update an existing transform; throws when the entity has none. */
  updateTransform(eid: EntityId, patch: Partial<Transform>): Readonly<Transform> {
    const record = this.require(eid);
    if (!record.transform) {
      throw new Error(`World.updateTransform: entity ${eid} has no transform (use setTransform first)`);
    }
    const merged = validateTransform({ ...record.transform, ...patch });
    record.transform = merged;
    this.spatial.set(eid, merged.space, merged.x, merged.y);
    return { x: merged.x, y: merged.y, space: merged.space };
  }

  removeTransform(eid: EntityId): boolean {
    const record = this.require(eid);
    if (!record.transform) return false;
    delete record.transform;
    this.spatial.remove(eid);
    return true;
  }

  queryRadius(space: string, x: number, y: number, radius: number): EntityId[] {
    return this.spatial.queryRadius(space, x, y, radius);
  }

  entitiesInSpace(space: string): EntityId[] {
    return this.spatial.queryRadius(space, 0, 0, Infinity);
  }

  // ---------------------------------------------------------------------------
  // Components
  // ---------------------------------------------------------------------------

  setComponent<T>(eid: EntityId, type: ComponentType<T>, value: T): void {
    const record = this.require(eid);
    this.registerTypeInternal(type);
    record.components.set(type, value);
  }

  getComponent<T>(eid: EntityId, type: ComponentType<T>): T | undefined {
    const record = this.records.get(eid);
    if (!record) return undefined;
    return record.components.get(type) as T | undefined;
  }

  hasComponent<T>(eid: EntityId, type: ComponentType<T>): boolean {
    return this.records.get(eid)?.components.has(type) ?? false;
  }

  removeComponent<T>(eid: EntityId, type: ComponentType<T>): boolean {
    const record = this.records.get(eid);
    if (!record) return false;
    return record.components.delete(type);
  }

  /** Entries of every component attached to an entity (copy of the map entries). */
  getComponentEntries(eid: EntityId): Array<[ComponentType<any>, unknown]> {
    const record = this.require(eid);
    return [...record.components.entries()];
  }

  /** Entities having the given component, sorted ascending by id. */
  query<T>(type: ComponentType<T>): EntityId[] {
    const ids: EntityId[] = [];
    for (const record of this.records.values()) {
      if (record.components.has(type)) ids.push(record.id);
    }
    return ids.sort((a, b) => a - b);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private insertEntity(id: EntityId, kind: string, options: CreateEntityOptions): void {
    let ownerKey: string | undefined;
    if (options.ownerKey !== undefined) {
      this.assertOwnerKey(options.ownerKey);
      const existing = this.ownerIndex.get(options.ownerKey);
      if (existing !== undefined) {
        throw new Error(`World: ownerKey "${options.ownerKey}" is already bound to entity ${existing}`);
      }
      ownerKey = options.ownerKey;
    }

    const transform = options.transform ? validateTransform(options.transform) : undefined;
    const components = new Map<ComponentType<any>, unknown>();
    for (const [type, value] of options.components ?? []) {
      this.registerTypeInternal(type);
      if (components.has(type)) {
        throw new Error(`World: duplicate component "${type.name}" for entity ${id}`);
      }
      components.set(type, value);
    }

    const record: EntityRecord = { id, kind, components };
    if (ownerKey !== undefined) {
      record.ownerKey = ownerKey;
      this.ownerIndex.set(ownerKey, id);
    }
    if (transform) {
      record.transform = transform;
    }
    this.records.set(id, record);
    if (transform) {
      this.spatial.set(id, transform.space, transform.x, transform.y);
    }
  }

  private registerTypeInternal<T>(type: ComponentType<T>): void {
    const existing = this.componentTypes.get(type.name);
    if (existing && existing !== type) {
      throw new Error(`World: component name "${type.name}" is already registered by another component type`);
    }
    this.componentTypes.set(type.name, type);
  }

  private require(eid: EntityId): EntityRecord {
    const record = this.records.get(eid);
    if (!record) throw new Error(`World: unknown entity ${eid}`);
    return record;
  }

  private assertKind(kind: string): void {
    if (typeof kind !== "string" || kind.length === 0) {
      throw new Error("World: entity kind must be a non-empty string");
    }
  }

  private assertOwnerKey(ownerKey: string): void {
    if (typeof ownerKey !== "string" || ownerKey.length < MIN_OWNER_KEY_LENGTH) {
      throw new Error("World: ownerKey must be a non-empty string");
    }
  }
}

function validateTransform(transform: Transform): Transform {
  if (!Number.isFinite(transform.x) || !Number.isFinite(transform.y)) {
    throw new Error(`World: transform coordinates must be finite numbers, got (${transform.x}, ${transform.y})`);
  }
  if (typeof transform.space !== "string" || transform.space.length === 0) {
    throw new Error("World: transform space must be a non-empty string");
  }
  return { x: transform.x, y: transform.y, space: transform.space };
}
