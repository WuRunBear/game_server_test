/**
 * Persistence contracts: a world snapshot is a plain JSON document containing
 * core world state (tick, entities, transforms, components) plus an optional
 * game-owned state blob. Stores only know how to load and save snapshots.
 */
import type { EntityId, Transform } from "../core/types.js";

export const SNAPSHOT_FORMAT = "persistent-world-snapshot" as const;
export const SNAPSHOT_VERSION = 1 as const;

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
}

/**
 * Durable snapshot storage. `load` returns null only when no snapshot exists;
 * corrupt or unreadable data must throw instead of being treated as "no save".
 */
export interface WorldStore {
  load(worldId: string): Promise<WorldSnapshot | null>;
  save(snapshot: WorldSnapshot): Promise<void>;
}

export class SnapshotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotValidationError";
  }
}
