/**
 * In-memory WorldStore for tests and ephemeral runs. Snapshots are encoded as
 * versioned container JSON strings (same codec/compression boundary as the
 * file and SQLite stores) so load/save exercise parsing, gzip and migration.
 */
import {
  decodeSnapshotStorage,
  encodeSnapshotStorage,
  resolveSnapshotCompression,
  type SnapshotCompression,
} from "./codec.js";
import { validateSnapshot } from "./snapshot.js";
import type { WorldSnapshot, WorldStore } from "./types.js";

export interface MemoryWorldStoreOptions {
  /** Snapshot payload compression: "gzip" (default) or "none". */
  compression?: SnapshotCompression;
}

export class MemoryWorldStore implements WorldStore {
  private readonly snapshots = new Map<string, string>();
  private readonly compression: SnapshotCompression;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: MemoryWorldStoreOptions = {}) {
    if (options === null || typeof options !== "object") {
      throw new Error("MemoryWorldStore: options must be an object when provided");
    }
    this.compression = resolveSnapshotCompression(options.compression, "MemoryWorldStore compression");
  }

  async load(worldId: string): Promise<WorldSnapshot | null> {
    await this.queue;
    const encoded = this.snapshots.get(worldId);
    if (encoded === undefined) return null;
    return decodeSnapshotStorage(encoded, {
      source: `MemoryWorldStore: snapshot for world "${worldId}"`,
    });
  }

  save(snapshot: WorldSnapshot): Promise<void> {
    const saveTask = this.queue.then(async () => {
      // Serialized immediately below; validate without deep-cloning the snapshot.
      const validated = validateSnapshot(snapshot, { clone: false });
      const encoded = await encodeSnapshotStorage(validated, this.compression);
      this.snapshots.set(validated.worldId, encoded);
    });
    this.queue = saveTask.then(
      () => undefined,
      () => undefined,
    );
    return saveTask;
  }

  has(worldId: string): boolean {
    return this.snapshots.has(worldId);
  }

  clear(): void {
    this.snapshots.clear();
  }

  get size(): number {
    return this.snapshots.size;
  }
}
