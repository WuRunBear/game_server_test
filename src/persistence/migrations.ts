/**
 * Ordered snapshot document migrations.
 *
 * Snapshot files/storage rows carry a snapshot document `version`. When a
 * structural snapshot change is made, bump `SNAPSHOT_VERSION` and add a
 * migration from the previous version to the next one in
 * `SNAPSHOT_MIGRATIONS`. Migrations are applied sequentially on load, then the
 * migrated document is validated against the current schema before restore.
 *
 * Unknown, missing or newer versions fail fast with `SnapshotMigrationError`
 * (a `SnapshotValidationError` subclass); corrupt/older worlds are never
 * silently replaced with a fresh world.
 */
import { SNAPSHOT_VERSION, SnapshotValidationError } from "./types.js";

export class SnapshotMigrationError extends SnapshotValidationError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SnapshotMigrationError";
  }
}

export type SnapshotMigration = (
  document: Record<string, unknown>,
) => Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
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

function describeVersion(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function canonicalizeComponents(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    setRecordEntry(sorted, key, value[key]);
  }
  return sorted;
}

/**
 * v1 -> v2: canonicalize legacy snapshot ordering (entities by numeric id,
 * component object keys alphabetically). Data is otherwise unchanged. Missing
 * optional fields (gameState, ownerKey, transform) remain absent.
 */
function migrateV1ToV2(document: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...document, version: 2 };
  if (Array.isArray(document.entities)) {
    const entities = document.entities.map((entity) => {
      if (!isPlainObject(entity)) return entity;
      if (!("components" in entity)) return entity;
      return { ...entity, components: canonicalizeComponents(entity.components) };
    });
    entities.sort((left, right) => {
      const leftId = isPlainObject(left) ? left.id : undefined;
      const rightId = isPlainObject(right) ? right.id : undefined;
      if (typeof leftId === "number" && typeof rightId === "number") return leftId - rightId;
      return 0;
    });
    next.entities = entities;
  }
  return next;
}

/** Built-in migration table keyed by the source snapshot version. */
export const SNAPSHOT_MIGRATIONS: ReadonlyMap<number, SnapshotMigration> = new Map([
  [1, migrateV1ToV2],
]);

export interface MigrateSnapshotOptions {
  /** Target snapshot version (defaults to `SNAPSHOT_VERSION`); intended for tests. */
  targetVersion?: number;
  /** Override migration table (defaults to `SNAPSHOT_MIGRATIONS`); intended for tests. */
  migrations?: ReadonlyMap<number, SnapshotMigration>;
}

/**
 * Migrate an untrusted snapshot document from its recorded version to the
 * target version by applying registered migrations sequentially. Non-object
 * input is returned unchanged so `validateSnapshot` can report its usual
 * error. Unknown/older versions without a migration and newer-than-supported
 * versions throw `SnapshotMigrationError`.
 */
export function migrateSnapshotDocument(
  raw: unknown,
  options: MigrateSnapshotOptions = {},
): unknown {
  if (!isPlainObject(raw)) return raw;

  const targetVersion = options.targetVersion ?? SNAPSHOT_VERSION;
  if (typeof targetVersion !== "number" || !Number.isInteger(targetVersion) || targetVersion < 1) {
    throw new Error(`migrateSnapshotDocument: invalid targetVersion ${String(targetVersion)}`);
  }
  const migrations = options.migrations ?? SNAPSHOT_MIGRATIONS;

  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new SnapshotMigrationError(
      `snapshot.version: unsupported snapshot version ${describeVersion(version)} ` +
        `(expected an integer in 1..${targetVersion})`,
    );
  }
  if (version > targetVersion) {
    throw new SnapshotMigrationError(
      `snapshot.version: snapshot version ${version} is newer than supported version ${targetVersion}`,
    );
  }
  if (version === targetVersion) return raw;

  let currentVersion = version;
  let document = raw;
  while (currentVersion < targetVersion) {
    const migration = migrations.get(currentVersion);
    if (migration === undefined) {
      throw new SnapshotMigrationError(
        `snapshot.version: no migration registered from version ${currentVersion} ` +
          `to ${currentVersion + 1}`,
      );
    }
    let migrated: Record<string, unknown>;
    try {
      migrated = migration(document);
    } catch (error) {
      if (error instanceof SnapshotMigrationError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new SnapshotMigrationError(
        `snapshot.version: migration from version ${currentVersion} to ${currentVersion + 1} ` +
          `failed: ${reason}`,
        { cause: error },
      );
    }
    if (!isPlainObject(migrated)) {
      throw new SnapshotMigrationError(
        `snapshot.version: migration from version ${currentVersion} to ${currentVersion + 1} ` +
          "did not return a snapshot object",
      );
    }
    const nextVersion = migrated.version;
    if (
      typeof nextVersion !== "number" ||
      !Number.isInteger(nextVersion) ||
      nextVersion <= currentVersion
    ) {
      throw new SnapshotMigrationError(
        `snapshot.version: migration from version ${currentVersion} to ${currentVersion + 1} ` +
          `did not advance version (got ${describeVersion(nextVersion)})`,
      );
    }
    if (nextVersion > targetVersion) {
      throw new SnapshotMigrationError(
        `snapshot.version: migration from version ${currentVersion} produced version ` +
          `${nextVersion}, newer than supported version ${targetVersion}`,
      );
    }
    document = migrated;
    currentVersion = nextVersion;
  }
  return document;
}
