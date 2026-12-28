/**
 * In-memory WorldStore for tests and ephemeral runs. Snapshots are stored as
 * JSON strings so load/save exercise the same serialization boundary as the
 * file store and never share references with callers.
 */
import { validateSnapshot } from "./snapshot.js";
import { SnapshotValidationError, type WorldSnapshot, type WorldStore } from "./types.js";

export class MemoryWorldStore implements WorldStore {
  private readonly snapshots = new Map<string, string>();

  async load(worldId: string): Promise<WorldSnapshot | null> {
    const json = this.snapshots.get(worldId);
    if (json === undefined) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SnapshotValidationError(
        `MemoryWorldStore: failed to parse snapshot for world "${worldId}": ${reason}`,
      );
    }
    return validateSnapshot(parsed);
  }

  async save(snapshot: WorldSnapshot): Promise<void> {
    // Serialized immediately below; validate without deep-cloning the snapshot.
    const validated = validateSnapshot(snapshot, { clone: false });
    const json = JSON.stringify(validated);
    this.snapshots.set(validated.worldId, json);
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
