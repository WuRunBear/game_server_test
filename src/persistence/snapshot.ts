/**
 * Snapshot serialization, validation and restoration for World instances.
 *
 * Snapshots are plain JSON documents (see ./types.ts). Serialization detaches
 * all data from the live world through a JSON round-trip; validation enforces
 * the document invariants and returns a detached copy by default (or a shallow
 * canonical wrapper without deep cloning when `clone: false`); restoration
 * requires a fresh, empty world and resolves every component type before
 * mutating it.
 */
import type { ComponentType } from "../core/component.js";
import type { Transform } from "../core/types.js";
import type { World } from "../core/world.js";
import {
  SNAPSHOT_FORMAT,
  SNAPSHOT_VERSION,
  SnapshotValidationError,
  type SnapshotEntity,
  type SnapshotLoadOptions,
  type WorldSnapshot,
} from "./types.js";

export interface SerializeWorldOptions {
  worldId: string;
  gameId: string;
  gameState?: unknown;
  now?: number;
}

function compareComponentNames(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function cloneJson(value: unknown, label: string): unknown {
  if (value === undefined) {
    throw new Error(`${label} is not JSON-serializable (got undefined)`);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is not JSON-serializable: ${reason}`);
  }
  if (json === undefined) {
    throw new Error(`${label} is not JSON-serializable (unsupported value)`);
  }
  return JSON.parse(json) as unknown;
}

/**
 * Build a detached plain-JSON snapshot of the world. Entity ids, entity fields
 * and component names are emitted in a deterministic order.
 */
export function serializeWorld(world: World, options: SerializeWorldOptions): WorldSnapshot {
  if (typeof options.worldId !== "string" || options.worldId.length === 0) {
    throw new Error("serializeWorld: worldId must be a non-empty string");
  }
  if (typeof options.gameId !== "string" || options.gameId.length === 0) {
    throw new Error("serializeWorld: gameId must be a non-empty string");
  }
  if (options.now !== undefined && (typeof options.now !== "number" || !Number.isFinite(options.now))) {
    throw new Error(`serializeWorld: now must be a finite number, got ${describeValue(options.now)}`);
  }

  const entityIds = world.getEntityIdsRef();
  const entities: SnapshotEntity[] = [];

  for (const id of entityIds) {
    const kind = world.getKind(id);
    if (kind === undefined) {
      throw new Error(`serializeWorld: entity ${id} no longer exists`);
    }

    const ownerKey = world.getOwnerKey(id);
    const transform = world.getTransformRef(id);
    const entries: Array<readonly [ComponentType<any>, unknown]> = [];
    for (const pair of world.getComponentEntriesRef(id)) {
      if (pair[0].persist !== false) entries.push(pair);
    }
    entries.sort(([left], [right]) => compareComponentNames(left.name, right.name));

    const components: Record<string, unknown> = {};
    for (const [type, value] of entries) {
      setRecordEntry(
        components,
        type.name,
        cloneJson(value, `serializeWorld: entity ${id} component "${type.name}"`),
      );
    }

    const entity: SnapshotEntity = {
      id,
      kind,
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      ...(transform !== undefined ? { transform: { x: transform.x, y: transform.y, space: transform.space } } : {}),
      components,
    };
    entities.push(entity);
  }

  let gameState: unknown;
  let hasGameState = false;
  if (options.gameState !== undefined) {
    gameState = cloneJson(options.gameState, "serializeWorld: gameState");
    hasGameState = true;
  }

  const savedAt = options.now ?? Date.now();
  const snapshot: WorldSnapshot = {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId: options.worldId,
    gameId: options.gameId,
    tick: world.tick,
    nextEntityId: world.getNextEntityId(),
    savedAt,
    entities,
  };
  if (hasGameState) {
    snapshot.gameState = gameState;
  }
  return snapshot;
}

function setRecordEntry(record: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== "__proto__") {
    record[key] = value;
    return;
  }
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function failInvalid(path: string, message: string): never {
  throw new SnapshotValidationError(`${path}: ${message}`);
}

function validateJsonValue(value: unknown, path: string, clone: boolean): unknown {
  if (value === undefined) {
    failInvalid(path, "value is not JSON-serializable (got undefined)");
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!clone) return value;
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failInvalid(path, `value is not JSON-serializable: ${reason}`);
  }
  if (json === undefined) {
    failInvalid(path, "value is not JSON-serializable (unsupported value)");
  }
  return clone ? (JSON.parse(json) as unknown) : value;
}

/**
 * Validate an untrusted snapshot document and return a canonical snapshot.
 * By default all values are deep-cloned into a detached plain-JSON copy. With
 * `options.clone === false`, identical validation rules are applied but the
 * result is a shallow canonical wrapper sharing component/gameState references
 * with `raw` (no deep clone and no mutation of the input); throws
 * SnapshotValidationError with a field path on any problem.
 */
export function validateSnapshot(raw: unknown, options: SnapshotLoadOptions = {}): WorldSnapshot {
  const clone = options.clone !== false;
  if (!isPlainObject(raw)) {
    failInvalid("snapshot", `expected an object, got ${describeValue(raw)}`);
  }

  const format = raw.format;
  if (format !== SNAPSHOT_FORMAT) {
    failInvalid(
      "snapshot.format",
      `expected ${JSON.stringify(SNAPSHOT_FORMAT)}, got ${describeValue(format)}`,
    );
  }

  const version = raw.version;
  if (version !== SNAPSHOT_VERSION) {
    failInvalid("snapshot.version", `expected ${SNAPSHOT_VERSION}, got ${describeValue(version)}`);
  }

  const worldId = raw.worldId;
  if (!isNonEmptyString(worldId)) {
    failInvalid("snapshot.worldId", `expected a non-empty string, got ${describeValue(worldId)}`);
  }
  if (options.worldId !== undefined && worldId !== options.worldId) {
    failInvalid(
      "snapshot.worldId",
      `mismatch: expected ${JSON.stringify(options.worldId)}, got ${JSON.stringify(worldId)}`,
    );
  }

  const gameId = raw.gameId;
  if (!isNonEmptyString(gameId)) {
    failInvalid("snapshot.gameId", `expected a non-empty string, got ${describeValue(gameId)}`);
  }
  if (options.gameId !== undefined && gameId !== options.gameId) {
    failInvalid(
      "snapshot.gameId",
      `mismatch: expected ${JSON.stringify(options.gameId)}, got ${JSON.stringify(gameId)}`,
    );
  }

  const tick = raw.tick;
  if (typeof tick !== "number" || !Number.isInteger(tick) || tick < 0) {
    failInvalid("snapshot.tick", `expected a non-negative integer, got ${describeValue(tick)}`);
  }

  const nextEntityId = raw.nextEntityId;
  if (typeof nextEntityId !== "number" || !Number.isInteger(nextEntityId) || nextEntityId < 1) {
    failInvalid(
      "snapshot.nextEntityId",
      `expected a positive integer, got ${describeValue(nextEntityId)}`,
    );
  }

  const savedAt = raw.savedAt;
  if (typeof savedAt !== "number" || !Number.isFinite(savedAt)) {
    failInvalid("snapshot.savedAt", `expected a finite number, got ${describeValue(savedAt)}`);
  }

  const rawEntities = raw.entities;
  if (!Array.isArray(rawEntities)) {
    failInvalid("snapshot.entities", `expected an array, got ${describeValue(rawEntities)}`);
  }

  const entities: SnapshotEntity[] = [];
  const seenIds = new Set<number>();
  const ownerKeys = new Map<string, number>();
  let maxEntityId = 0;

  for (let index = 0; index < rawEntities.length; index += 1) {
    const entityPath = `snapshot.entities[${index}]`;
    const rawEntity: unknown = rawEntities[index];
    if (!isPlainObject(rawEntity)) {
      failInvalid(entityPath, `expected an entity object, got ${describeValue(rawEntity)}`);
    }

    const id = rawEntity.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
      failInvalid(`${entityPath}.id`, `expected a positive integer, got ${describeValue(id)}`);
    }
    if (seenIds.has(id)) {
      failInvalid(`${entityPath}.id`, `duplicate entity id ${id}`);
    }
    seenIds.add(id);
    if (id > maxEntityId) maxEntityId = id;

    const kind = rawEntity.kind;
    if (!isNonEmptyString(kind)) {
      failInvalid(`${entityPath}.kind`, `expected a non-empty string, got ${describeValue(kind)}`);
    }

    let ownerKey: string | undefined;
    if (rawEntity.ownerKey !== undefined) {
      const value = rawEntity.ownerKey;
      if (!isNonEmptyString(value)) {
        failInvalid(`${entityPath}.ownerKey`, `expected a non-empty string, got ${describeValue(value)}`);
      }
      const existing = ownerKeys.get(value);
      if (existing !== undefined) {
        failInvalid(
          `${entityPath}.ownerKey`,
          `duplicate ownerKey ${JSON.stringify(value)} (already used by entity ${existing})`,
        );
      }
      ownerKeys.set(value, id);
      ownerKey = value;
    }

    let transform: Transform | undefined;
    if (rawEntity.transform !== undefined) {
      const rawTransform = rawEntity.transform;
      if (!isPlainObject(rawTransform)) {
        failInvalid(
          `${entityPath}.transform`,
          `expected a transform object, got ${describeValue(rawTransform)}`,
        );
      }
      const x = rawTransform.x;
      if (typeof x !== "number" || !Number.isFinite(x)) {
        failInvalid(`${entityPath}.transform.x`, `expected a finite number, got ${describeValue(x)}`);
      }
      const y = rawTransform.y;
      if (typeof y !== "number" || !Number.isFinite(y)) {
        failInvalid(`${entityPath}.transform.y`, `expected a finite number, got ${describeValue(y)}`);
      }
      const space = rawTransform.space;
      if (!isNonEmptyString(space)) {
        failInvalid(
          `${entityPath}.transform.space`,
          `expected a non-empty string, got ${describeValue(space)}`,
        );
      }
      transform = { x, y, space };
    }

    const rawComponents = rawEntity.components;
    if (!isPlainObject(rawComponents)) {
      failInvalid(
        `${entityPath}.components`,
        `expected a plain object map, got ${describeValue(rawComponents)}`,
      );
    }
    const components: Record<string, unknown> = {};
    for (const name in rawComponents) {
      if (!Object.prototype.hasOwnProperty.call(rawComponents, name)) continue;
      if (name.length === 0) {
        failInvalid(`${entityPath}.components`, "component name must be a non-empty string");
      }
      setRecordEntry(
        components,
        name,
        validateJsonValue(
          rawComponents[name],
          `${entityPath}.components[${JSON.stringify(name)}]`,
          clone,
        ),
      );
    }

    const entity: SnapshotEntity = {
      id,
      kind,
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      ...(transform !== undefined ? { transform } : {}),
      components,
    };
    entities.push(entity);
  }

  if (nextEntityId <= maxEntityId) {
    failInvalid(
      "snapshot.nextEntityId",
      `expected a value greater than max entity id ${maxEntityId}, got ${nextEntityId}`,
    );
  }

  let gameState: unknown;
  let hasGameState = false;
  if (raw.gameState !== undefined) {
    gameState = validateJsonValue(raw.gameState, "snapshot.gameState", clone);
    hasGameState = true;
  }

  const snapshot: WorldSnapshot = {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    worldId,
    gameId,
    tick,
    nextEntityId,
    savedAt,
    entities,
  };
  if (hasGameState) {
    snapshot.gameState = gameState;
  }
  return snapshot;
}

function deepCloneJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  return JSON.parse(JSON.stringify(value)) as unknown;
}

/**
 * Restore a validated snapshot into a fresh, empty world. All component types
 * are resolved before the world is mutated, so an unknown component leaves the
 * world untouched.
 */
export function restoreWorld(world: World, snapshot: WorldSnapshot): void {
  if (world.entityCount() !== 0) {
    throw new Error(
      `restoreWorld: target world must be empty, found ${world.entityCount()} entities`,
    );
  }
  if (world.tick !== 0) {
    throw new Error(`restoreWorld: target world tick must be 0, found ${world.tick}`);
  }
  if (world.getNextEntityId() !== 1) {
    throw new Error(
      `restoreWorld: target world nextEntityId must be 1, found ${world.getNextEntityId()}`,
    );
  }

  const validated = validateSnapshot(snapshot, { clone: false });

  const pending: Array<{
    entity: SnapshotEntity;
    entries: Array<[ComponentType<any>, unknown]>;
  }> = [];

  for (const entity of validated.entities) {
    const entries: Array<[ComponentType<any>, unknown]> = [];
    for (const name in entity.components) {
      if (!Object.prototype.hasOwnProperty.call(entity.components, name)) continue;
      const type = world.getComponentType(name);
      if (type === undefined) {
        throw new Error(
          `restoreWorld: component "${name}" on entity ${entity.id} is not registered on the world`,
        );
      }
      entries.push([type, deepCloneJson(entity.components[name])]);
    }
    pending.push({ entity, entries });
  }

  for (const { entity, entries } of pending) {
    world.restoreEntity({
      id: entity.id,
      kind: entity.kind,
      ...(entity.ownerKey !== undefined ? { ownerKey: entity.ownerKey } : {}),
      ...(entity.transform !== undefined ? { transform: { ...entity.transform } } : {}),
      components: entries,
    });
  }

  world.setTick(validated.tick);
  world.setNextEntityId(validated.nextEntityId);
}
