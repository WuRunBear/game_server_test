/**
 * File-backed WorldStore: one versioned container file per world id at
 * `<dir>/<worldId>.json` (gzip-compressed snapshot payload by default; legacy
 * raw snapshot JSON is auto-detected and migrated on load), with optional
 * rolling backups at `<dir>/<worldId>.json.bak.<n>` (n = 1 is the newest
 * previous snapshot, n = `backups` is the oldest).
 *
 * Write sequence (per world, serialized through an internal promise queue):
 * 1. validate + encode snapshot into the versioned container (async gzip);
 * 2. write temp file in the same directory, fsync, sync directory, close;
 * 3. stage the existing primary (hard link, falling back to a durable copy) so
 *    it can become `.bak.1` after the swap;
 * 4. atomically rename the temp file over the primary, sync directory;
 * 5. rotate backups (`.bak.1` -> `.bak.2`, ..., staging -> `.bak.1`) and sync.
 *
 * Before rename, a failure leaves the prior primary/backups untouched and
 * removes temp files. After rename, a rotation failure still leaves the new
 * primary valid; the failed save rejects so callers can retry/rotate later.
 * Crash leftovers (`.world.tmp.*`, `.world.bak.tmp.*` and legacy `.world.*.tmp`)
 * are ignored by loads and best-effort cleaned on subsequent load/save.
 *
 * `load` reads only the primary and fails fast on corrupt/mismatched data (or
 * corrupt gzip/container payloads) even when a valid backup exists.
 */
import { link, mkdir, open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeSnapshotStorage,
  encodeSnapshotStorage,
  resolveSnapshotCompression,
  type SnapshotCompression,
} from "./codec.js";
import { validateSnapshot } from "./snapshot.js";
import type { BackupInfo, WorldSnapshot, WorldStore } from "./types.js";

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

async function syncDirectory(dir: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // Directory fsync is not supported on every platform/filesystem; best effort.
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // best effort
      }
    }
  }
}

export interface FileWorldStoreOptions {
  /**
   * Number of previous snapshots retained as `.bak.<n>` files (default 1).
   * Must be an integer >= 0; 0 disables backups.
   */
  backups?: number;
  /**
   * Snapshot payload compression: "gzip" (default) or "none". Falls back to
   * SNAPSHOT_COMPRESSION env (gzip when unset/empty); invalid values throw.
   */
  compression?: SnapshotCompression;
}

export class FileWorldStore implements WorldStore {
  private readonly dir: string;
  private readonly backups: number;
  private readonly compression: SnapshotCompression;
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
    const compression = resolveSnapshotCompression(options.compression, "FileWorldStore compression");
    this.dir = dir;
    this.backups = backups;
    this.compression = compression;
  }

  async load(worldId: string): Promise<WorldSnapshot | null> {
    assertValidWorldId(worldId);
    await this.queue;
    await this.cleanupStaleTempFiles(worldId);
    const filePath = join(this.dir, `${worldId}.json`);

    let text: string;
    try {
      text = await readFile(filePath, "utf8");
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

    return decodeSnapshotStorage(text, {
      source: `FileWorldStore: snapshot file "${filePath}"`,
    });
  }

  async loadBackup(worldId: string, stepsBack = 1): Promise<WorldSnapshot | null> {
    assertValidWorldId(worldId);
    assertValidStepsBack(stepsBack);
    await this.queue;
    await this.cleanupStaleTempFiles(worldId);
    const filePath = this.backupPath(worldId, stepsBack);

    let text: string;
    try {
      text = await readFile(filePath, "utf8");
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

    return decodeSnapshotStorage(text, {
      source: `FileWorldStore: backup snapshot file "${filePath}"`,
    });
  }

  async listBackups(worldId: string): Promise<BackupInfo[]> {
    assertValidWorldId(worldId);
    await this.queue;
    await this.cleanupStaleTempFiles(worldId);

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
        const text = await readFile(filePath, "utf8");
        const snapshot = await decodeSnapshotStorage(text, {
          source: `FileWorldStore: backup snapshot file "${filePath}"`,
        });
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
      // Validation/encoding are intentionally deferred to the queued task so
      // callers (e.g. the tick loop) only schedule the write.
      const validated = validateSnapshot(snapshot, { clone: false });
      const worldId = validated.worldId;
      assertValidWorldId(worldId);

      await this.mkdirBestEffort();
      await this.cleanupStaleTempFiles(worldId);
      const encoded = await encodeSnapshotStorage(validated, this.compression);

      const targetPath = join(this.dir, `${worldId}.json`);
      const pid = process.pid;
      const primaryTempPath = join(
        this.dir,
        `.${worldId}.tmp.${pid}.${(tempFileCounter += 1)}`,
      );
      const backupStagingPath = join(
        this.dir,
        `.${worldId}.bak.tmp.${pid}.${(tempFileCounter += 1)}`,
      );
      let handle: FileHandle | undefined;
      let stagedBackup = false;
      try {
        await mkdir(this.dir, { recursive: true });
        handle = await open(primaryTempPath, "w");
        await handle.writeFile(encoded, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await syncDirectory(this.dir);

        const primaryExists = await fileExists(targetPath);
        if (primaryExists && this.backups > 0) {
          await this.stagePreviousPrimary(targetPath, backupStagingPath);
          stagedBackup = true;
        }

        // Atomic swap: new primary becomes visible in one rename.
        await rename(primaryTempPath, targetPath);
        await syncDirectory(this.dir);

        if (stagedBackup) {
          await this.rotateBackups(worldId, backupStagingPath);
          stagedBackup = false;
          await this.syncAndPruneBackups(worldId);
        }
      } catch (error) {
        if (handle !== undefined) {
          try {
            await handle.close();
          } catch {
            // best-effort close; ignore secondary failures
          }
        }
        await unlinkBestEffort(primaryTempPath);
        if (stagedBackup) {
          await unlinkBestEffort(backupStagingPath);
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

  private async mkdirBestEffort(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
    } catch {
      // Real errors surface in the save task itself.
    }
  }

  private async stagePreviousPrimary(targetPath: string, stagingPath: string): Promise<void> {
    try {
      await link(targetPath, stagingPath);
      return;
    } catch (error) {
      const code = isErrnoException(error) ? error.code : undefined;
      if (code === "ENOENT") throw error;
      if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES" && code !== "ENOTSUP") {
        throw error;
      }
    }
    // Fallback for filesystems without hard links: durable copy to staging.
    const data = await readFile(targetPath);
    let handle: FileHandle | undefined;
    try {
      handle = await open(stagingPath, "w");
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = undefined;
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          // best effort
        }
      }
    }
  }

  private async rotateBackups(worldId: string, stagingPath: string): Promise<void> {
    // Shift older backups towards the oldest slot, skipping missing entries.
    // Descending order ensures each destination was just vacated (or absent).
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

    await rename(stagingPath, this.backupPath(worldId, 1));
  }

  private async syncAndPruneBackups(worldId: string): Promise<void> {
    await syncDirectory(this.dir);
    if (this.backups <= 0) return;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    const prefix = `${worldId}.json.bak.`;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (!/^[1-9]\d*$/.test(suffix)) continue;
      const stepsBack = Number(suffix);
      if (!Number.isSafeInteger(stepsBack) || stepsBack <= this.backups) continue;
      await unlinkBestEffort(join(this.dir, name));
    }
  }

  private async cleanupStaleTempFiles(worldId: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    const prefix = `.${worldId}.`;
    const tempSegment = /(^|\.)tmp(\.|$)/;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const rest = name.slice(prefix.length);
      if (tempSegment.test(rest)) {
        await unlinkBestEffort(join(this.dir, name));
      }
    }
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

async function unlinkBestEffort(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // temp file may not exist; best-effort cleanup
  }
}
