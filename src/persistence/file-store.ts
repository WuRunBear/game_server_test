/**
 * File-backed WorldStore: one JSON document per world id at
 * `<dir>/<worldId>.json`, with optional rolling backups at
 * `<dir>/<worldId>.json.bak.<n>` (n = 1 is the newest previous snapshot,
 * n = `backups` is the oldest). Writes are serialized through an internal
 * promise queue, written to a temp file in the same directory, flushed and
 * atomically renamed into place. Before replacing an existing primary, older
 * backups are rotated and the current primary is copied to `.bak.1`; a failed
 * write leaves the prior primary and backups untouched.
 *
 * `load` reads only the primary and fails fast on corrupt or mismatched data
 * even when a valid backup exists (there is no automatic fallback). Snapshot
 * validation and JSON serialization happen inside the queued write task, so
 * `save` returns promptly without blocking the caller on that work.
 */
import { copyFile, mkdir, open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { validateSnapshot } from "./snapshot.js";
import {
  SnapshotValidationError,
  type BackupInfo,
  type WorldSnapshot,
  type WorldStore,
} from "./types.js";

const WORLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

let tempFileCounter = 0;

function assertValidWorldId(worldId: string): void {
  if (typeof worldId !== "string" || !WORLD_ID_PATTERN.test(worldId)) {
    throw new Error(
      `FileWorldStore: invalid worldId ${JSON.stringify(worldId)} (expected ${WORLD_ID_PATTERN.source})`,
    );
  }
}

function assertValidStepsBack(stepsBack: number): void {
  if (typeof stepsBack !== "number" || !Number.isInteger(stepsBack) || stepsBack < 1) {
    throw new Error(
      `FileWorldStore: stepsBack must be an integer >= 1, got ${String(stepsBack)}`,
    );
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

export interface FileWorldStoreOptions {
  /**
   * Number of previous snapshots retained as `.bak.<n>` files (default 1).
   * Must be an integer >= 0; 0 disables backups.
   */
  backups?: number;
}

export class FileWorldStore implements WorldStore {
  private readonly dir: string;
  private readonly backups: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(dir: string, options: FileWorldStoreOptions = {}) {
    if (typeof dir !== "string" || dir.length === 0) {
      throw new Error("FileWorldStore: dir must be a non-empty string");
    }
    if (options === null || typeof options !== "object") {
      throw new Error("FileWorldStore: options must be an object when provided");
    }
    const backups = options.backups ?? 1;
    if (typeof backups !== "number" || !Number.isInteger(backups) || backups < 0) {
      throw new Error(
        `FileWorldStore: backups must be an integer >= 0, got ${String(backups)}`,
      );
    }
    this.dir = dir;
    this.backups = backups;
  }

  async load(worldId: string): Promise<WorldSnapshot | null> {
    assertValidWorldId(worldId);
    const filePath = join(this.dir, `${worldId}.json`);

    let json: string;
    try {
      json = await readFile(filePath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return null;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `FileWorldStore: failed to read snapshot file "${filePath}" for world "${worldId}": ${reason}`,
        { cause: error },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SnapshotValidationError(
        `FileWorldStore: corrupt snapshot JSON in "${filePath}": ${reason}`,
      );
    }

    return validateSnapshot(parsed);
  }

  async loadBackup(worldId: string, stepsBack = 1): Promise<WorldSnapshot | null> {
    assertValidWorldId(worldId);
    assertValidStepsBack(stepsBack);
    const filePath = this.backupPath(worldId, stepsBack);

    let json: string;
    try {
      json = await readFile(filePath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return null;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `FileWorldStore: failed to read backup snapshot file "${filePath}" for world "${worldId}": ${reason}`,
        { cause: error },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SnapshotValidationError(
        `FileWorldStore: corrupt backup snapshot JSON in "${filePath}": ${reason}`,
      );
    }

    return validateSnapshot(parsed);
  }

  async listBackups(worldId: string): Promise<BackupInfo[]> {
    assertValidWorldId(worldId);

    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return [];
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `FileWorldStore: failed to list backup files in "${this.dir}" for world "${worldId}": ${reason}`,
        { cause: error },
      );
    }

    const prefix = `${worldId}.json.bak.`;
    const indexes: number[] = [];
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (!/^[1-9]\d*$/.test(suffix)) continue;
      const stepsBack = Number(suffix);
      if (!Number.isSafeInteger(stepsBack)) continue;
      indexes.push(stepsBack);
    }
    indexes.sort((a, b) => a - b);

    const infos: BackupInfo[] = [];
    for (const stepsBack of indexes) {
      const filePath = this.backupPath(worldId, stepsBack);
      try {
        const json = await readFile(filePath, "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(json);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new SnapshotValidationError(
            `FileWorldStore: corrupt backup snapshot JSON in "${filePath}": ${reason}`,
          );
        }
        const snapshot = validateSnapshot(parsed);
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
          savedAt: null,
          tick: null,
          valid: false,
          error: reason,
        });
      }
    }
    return infos;
  }

  save(snapshot: WorldSnapshot): Promise<void> {
    const writeTask = this.queue.then(async () => {
      // Validation and serialization are intentionally deferred to the queued
      // task so callers (e.g. the tick loop) only schedule the write. The
      // snapshot is serialized immediately below, so avoid deep-cloning it
      // during validation.
      const validated = validateSnapshot(snapshot, { clone: false });
      const worldId = validated.worldId;
      assertValidWorldId(worldId);

      const targetPath = join(this.dir, `${worldId}.json`);
      const tempPath = join(
        this.dir,
        `.${worldId}.${process.pid}.${(tempFileCounter += 1)}.tmp`,
      );
      let handle: FileHandle | undefined;
      try {
        const json = JSON.stringify(validated);
        await mkdir(this.dir, { recursive: true });
        handle = await open(tempPath, "w");
        await handle.writeFile(json, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await this.rotateBackups(worldId, targetPath);
        await rename(tempPath, targetPath);
      } catch (error) {
        if (handle !== undefined) {
          try {
            await handle.close();
          } catch {
            // best-effort close; ignore secondary failures
          }
        }
        try {
          await unlink(tempPath);
        } catch {
          // temp file may not exist; best-effort cleanup
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `FileWorldStore: failed to save world "${worldId}" to "${targetPath}": ${reason}`,
          { cause: error },
        );
      }
    });

    // The queue must survive a failed write so later saves still run.
    this.queue = writeTask.then(
      () => undefined,
      () => undefined,
    );
    return writeTask;
  }

  private backupPath(worldId: string, index: number): string {
    return join(this.dir, `${worldId}.json.bak.${index}`);
  }

  private async rotateBackups(worldId: string, targetPath: string): Promise<void> {
    if (this.backups === 0) return;

    // Only rotate when the current primary exists; first save creates no backups.
    try {
      await stat(targetPath);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") return;
      throw error;
    }

    // Shift older backups towards the oldest slot, skipping missing entries.
    // Descending order ensures each destination was just vacated (or is absent).
    for (let index = this.backups - 1; index >= 1; index -= 1) {
      const from = this.backupPath(worldId, index);
      const to = this.backupPath(worldId, index + 1);
      try {
        await rename(from, to);
      } catch (error) {
        if (isErrnoException(error) && error.code === "ENOENT") continue;
        throw error;
      }
    }

    await copyFile(targetPath, this.backupPath(worldId, 1));
  }
}
