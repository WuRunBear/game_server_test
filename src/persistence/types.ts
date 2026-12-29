/**
 * Persistence contracts: a world snapshot is a plain JSON document containing
 * core world state (tick, entities, transforms, components) plus an optional
 * game-owned state blob. Stores only know how to load and save snapshots.
 */
import type { EntityId, Transform } from "../core/types.js";

export const SNAPSHOT_FORMAT = "persistent-world-snapshot" as const;
export const SNAPSHOT_VERSION = 2 as const;

export interface SnapshotEntity {
  id: EntityId;
  kind: string;
  ownerKey?: string;
  transform?: Transform;
  /** Component name -> JSON value. Component names must be registered on restore. */
  components: Record<string, unknown>;
}

export interface WorldSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  version: typeof SNAPSHOT_VERSION;
  worldId: string;
  gameId: string;
  tick: number;
  nextEntityId: EntityId;
  savedAt: number;
  entities: SnapshotEntity[];
  gameState?: unknown;
}

export interface SnapshotLoadOptions {
  /** Expected world id; mismatch fails validation. */
  worldId?: string;
  /** Expected game id; mismatch fails validation. */
  gameId?: string;
  /**
   * Deep-clone and normalize all values into a detached copy (default true).
   * When false, validation applies identical rules and returns a shallow
   * canonical snapshot whose component values and gameState are shared with
   * the input (no deep clone and no mutation of the input). The returned
   * wrapper must not be mutated through its shared nested values; intended for
   * stores that immediately JSON-serialize the result.
   */
  clone?: boolean;
}

export interface BackupInfo {
  /** 1 = most recent previous snapshot, 2 = older, ... */
  stepsBack: number;
  /** Snapshot savedAt epoch ms, or null if the backup file/row could not be parsed/validated. */
  savedAt: number | null;
  /** Snapshot tick, or null if unreadable/invalid. */
  tick: number | null;
  /** Whether the backup parsed and passed validateSnapshot. */
  valid: boolean;
  /** Present when valid=false (short reason, no stack). */
  error?: string;
}

/**
 * Durable snapshot storage. `load` returns null only when no snapshot exists;
 * corrupt or unreadable data must throw instead of being treated as "no save".
 */
export interface WorldStore {
  load(worldId: string): Promise<WorldSnapshot | null>;
  save(snapshot: WorldSnapshot): Promise<void>;
  /** Load a previous snapshot (1 = most recent backup); null when absent. */
  loadBackup?(worldId: string, stepsBack?: number): Promise<WorldSnapshot | null>;
  /** List previous snapshots in stepsBack ascending order (1 = newest). */
  listBackups?(worldId: string): Promise<BackupInfo[]>;
}

export class SnapshotValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SnapshotValidationError";
  }
}
