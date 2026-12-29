/**
 * SQLite-backed WorldStore using Node's built-in `node:sqlite` module.
 *
 * `node:sqlite` is available in Node 22.5+ but still marked experimental in
 * Node 22.x, so importing this module emits an ExperimentalWarning
 * ("SQLite is an experimental feature..."). That warning is expected and
 * acceptable; no third-party/native dependency is required.
 *
 * Storage layout:
 * - `world_snapshots`: current (primary) snapshot per world id.
 * - `world_snapshot_history`: previous snapshots per world id, newest first
 *   by autoincrement `id`, pruned to the configured `history` depth on save.
 *
 * All SQLite calls are synchronous; async store methods serialize saves (and
 * make reads wait for pending saves) through an internal promise queue so
 * transactions never interleave and call order is preserved. File databases
 * use WAL journaling and synchronous=FULL for durable commits (at some cost
 * in write throughput); `:memory:` databases skip WAL since SQLite reports
 * journal_mode='memory' there.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  decodeSnapshotStorage,
  encodeSnapshotStorage,
  resolveSnapshotCompression,
  type SnapshotCompression,
} from "./codec.js";
import { validateSnapshot } from "./snapshot.js";
import {
  SnapshotValidationError,
  type BackupInfo,
  type WorldSnapshot,
  type WorldStore,
} from "./types.js";

const WORLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MEMORY_DB_PATH = ":memory:";
const DEFAULT_HISTORY = 2;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS world_snapshots (
  world_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS world_snapshot_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_snapshot_history_world_id_id
  ON world_snapshot_history (world_id, id);
`;

export interface SqliteWorldStoreOptions {
  /**
   * Number of previous snapshots kept per world id (default 2). `0` disables
   * history retention.
   */
  history?: number;
  /**
   * Snapshot payload compression: "gzip" (default) or "none". Falls back to
   * SNAPSHOT_COMPRESSION env (gzip when unset/empty); invalid values throw.
   */
  compression?: SnapshotCompression;
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function assertValidWorldId(worldId: string): void {
  if (typeof worldId !== "string" || !WORLD_ID_PATTERN.test(worldId)) {
    throw new Error(
      `SqliteWorldStore: invalid worldId ${describeValue(worldId)} ` +
        `(expected ${WORLD_ID_PATTERN.source})`,
    );
  }
}

function resolveHistory(options: SqliteWorldStoreOptions | undefined): number {
  if (options === undefined) return DEFAULT_HISTORY;
  if (typeof options !== "object" || options === null) {
    throw new Error("SqliteWorldStore: options must be an object");
  }
  const history = options.history === undefined ? DEFAULT_HISTORY : options.history;
  if (typeof history !== "number" || !Number.isInteger(history) || history < 0) {
    throw new Error(
      `SqliteWorldStore: history must be an integer >= 0, got ${describeValue(history)}`,
    );
  }
  return history;
}

export class SqliteWorldStore implements WorldStore {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly history: number;
  private readonly compression: SnapshotCompression;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(dbPath: string, options?: SqliteWorldStoreOptions) {
    if (typeof dbPath !== "string" || dbPath.length === 0) {
      throw new Error("SqliteWorldStore: dbPath must be a non-empty string");
    }
    const history = resolveHistory(options);
    const compression = resolveSnapshotCompression(
      options?.compression,
      "SqliteWorldStore compression",
    );

    if (dbPath !== MEMORY_DB_PATH) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const db = new DatabaseSync(dbPath);
    try {
      if (dbPath !== MEMORY_DB_PATH) {
        // WAL improves concurrent read/write behavior for file databases.
        db.exec("PRAGMA journal_mode = WAL");
      }
      // FULL fsyncs on commit; chosen over NORMAL for maximum durability.
      db.exec("PRAGMA synchronous = FULL");
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(SCHEMA_SQL);
    } catch (error) {
      try {
        db.close();
      } catch {
        // Best-effort cleanup; preserve the initialization failure.
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SqliteWorldStore: failed to initialize database "${dbPath}": ${reason}`,
        { cause: error },
      );
    }

    this.db = db;
    this.dbPath = dbPath;
    this.history = history;
    this.compression = compression;
  }

  async load(worldId: string): Promise<WorldSnapshot | null> {
    this.assertOpen();
    assertValidWorldId(worldId);
    await this.queue;
    this.assertOpen();

    let json: unknown;
    try {
      const row = this.db
        .prepare("SELECT snapshot_json FROM world_snapshots WHERE world_id = ?")
        .get(worldId);
      if (row === undefined) return null;
      json = row.snapshot_json;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SqliteWorldStore: failed to load world "${worldId}" from "${this.dbPath}": ${reason}`,
        { cause: error },
      );
    }

    return this.parseSnapshotJson(json, `snapshot for world "${worldId}"`);
  }

  save(snapshot: WorldSnapshot): Promise<void> {
    try {
      this.assertOpen();
    } catch (error) {
      return Promise.reject(error);
    }

    const saveTask = this.queue.then(async () => {
      this.assertOpen();
      // Serialized immediately below; validate without deep-cloning the snapshot.
      const validated = validateSnapshot(snapshot, { clone: false });
      const worldId = validated.worldId;
      assertValidWorldId(worldId);
      const encoded = await encodeSnapshotStorage(validated, this.compression);
      this.assertOpen();
      this.saveSync(worldId, encoded, validated.savedAt);
    });
    // The queue must survive a failed save so later saves still run.
    this.queue = saveTask.then(
      () => undefined,
      () => undefined,
    );
    return saveTask;
  }

  async loadBackup(worldId: string, stepsBack = 1): Promise<WorldSnapshot | null> {
    this.assertOpen();
    assertValidWorldId(worldId);
    if (typeof stepsBack !== "number" || !Number.isInteger(stepsBack) || stepsBack < 1) {
      throw new Error(
        `SqliteWorldStore: stepsBack must be an integer >= 1, got ${describeValue(stepsBack)}`,
      );
    }
    await this.queue;
    this.assertOpen();

    let json: unknown;
    try {
      const row = this.db
        .prepare(
          `SELECT snapshot_json FROM world_snapshot_history
           WHERE world_id = ?
           ORDER BY id DESC
           LIMIT 1 OFFSET ?`,
        )
        .get(worldId, stepsBack - 1);
      if (row === undefined) return null;
      json = row.snapshot_json;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SqliteWorldStore: failed to load backup snapshot for world "${worldId}" ` +
          `from "${this.dbPath}": ${reason}`,
        { cause: error },
      );
    }

    return this.parseSnapshotJson(
      json,
      `backup snapshot for world "${worldId}" (stepsBack=${stepsBack})`,
    );
  }

  async listBackups(worldId: string): Promise<BackupInfo[]> {
    this.assertOpen();
    assertValidWorldId(worldId);
    await this.queue;
    this.assertOpen();

    let rows: Array<Record<string, unknown>>;
    try {
      rows = this.db
        .prepare(
          `SELECT snapshot_json, saved_at FROM world_snapshot_history
           WHERE world_id = ?
           ORDER BY id DESC`,
        )
        .all(worldId) as Array<Record<string, unknown>>;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SqliteWorldStore: failed to list backup snapshots for world "${worldId}" ` +
          `from "${this.dbPath}": ${reason}`,
        { cause: error },
      );
    }

    const infos: BackupInfo[] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const stepsBack = index + 1;
      const rawJson = row.snapshot_json;
      const rawSavedAt = row.saved_at;
      try {
        const snapshot = await this.parseSnapshotJson(
          rawJson,
          `backup snapshot for world "${worldId}" (stepsBack=${stepsBack})`,
        );
        infos.push({
          stepsBack,
          savedAt: snapshot.savedAt,
          tick: snapshot.tick,
          valid: true,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        infos.push({
          stepsBack,
          savedAt:
            typeof rawSavedAt === "number" && Number.isFinite(rawSavedAt)
              ? rawSavedAt
              : null,
          tick: null,
          valid: false,
          error: reason,
        });
      }
    }
    return infos;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("SqliteWorldStore is closed");
    }
  }

  private parseSnapshotJson(json: unknown, label: string): Promise<WorldSnapshot> {
    if (typeof json !== "string") {
      return Promise.reject(
        new SnapshotValidationError(
          `SqliteWorldStore: corrupt ${label} in "${this.dbPath}": snapshot_json is not text`,
        ),
      );
    }
    return decodeSnapshotStorage(json, {
      source: `SqliteWorldStore: ${label} in "${this.dbPath}"`,
    });
  }

  private saveSync(worldId: string, json: string, savedAt: number): void {
    let inTransaction = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      inTransaction = true;

      if (this.history > 0) {
        const existing = this.db
          .prepare("SELECT snapshot_json, updated_at FROM world_snapshots WHERE world_id = ?")
          .get(worldId);
        if (existing !== undefined) {
          const previousJson = existing.snapshot_json;
          if (typeof previousJson !== "string") {
            throw new Error("existing snapshot_json is not text");
          }
          const previousUpdatedAt = existing.updated_at;
          const historySavedAt =
            typeof previousUpdatedAt === "number" && Number.isFinite(previousUpdatedAt)
              ? previousUpdatedAt
              : Date.now();
          this.db
            .prepare(
              `INSERT INTO world_snapshot_history (world_id, snapshot_json, saved_at)
               VALUES (?, ?, ?)`,
            )
            .run(worldId, previousJson, historySavedAt);
        }
      }

      const updatedAt = Number.isFinite(savedAt) ? savedAt : Date.now();
      this.db
        .prepare(
          `INSERT INTO world_snapshots (world_id, snapshot_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(world_id) DO UPDATE SET
             snapshot_json = excluded.snapshot_json,
             updated_at = excluded.updated_at`,
        )
        .run(worldId, json, updatedAt);

      // Keep only the newest `history` backups for this world. With history=0
      // the subquery is empty, so all stale backups for the world are removed.
      this.db
        .prepare(
          `DELETE FROM world_snapshot_history
           WHERE world_id = ?
             AND id NOT IN (
               SELECT id FROM world_snapshot_history
               WHERE world_id = ?
               ORDER BY id DESC
               LIMIT ?
             )`,
        )
        .run(worldId, worldId, this.history);

      this.db.exec("COMMIT");
      inTransaction = false;
    } catch (error) {
      if (inTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Best-effort rollback; preserve the original failure.
        }
      }
      if (error instanceof SnapshotValidationError) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SqliteWorldStore: failed to save world "${worldId}" to "${this.dbPath}": ${reason}`,
        { cause: error },
      );
    }
  }
}
