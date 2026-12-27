/**
 * File-backed WorldStore: one JSON document per world id at
 * `<dir>/<worldId>.json`. Writes are serialized through an internal promise
 * queue, written to a temp file in the same directory, flushed and atomically
 * renamed into place.
 */
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { validateSnapshot } from "./snapshot.js";
import { SnapshotValidationError, type WorldSnapshot, type WorldStore } from "./types.js";

const WORLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

let tempFileCounter = 0;

function assertValidWorldId(worldId: string): void {
  if (typeof worldId !== "string" || !WORLD_ID_PATTERN.test(worldId)) {
    throw new Error(
      `FileWorldStore: invalid worldId ${JSON.stringify(worldId)} (expected ${WORLD_ID_PATTERN.source})`,
    );
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

export class FileWorldStore implements WorldStore {
  private readonly dir: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    if (typeof dir !== "string" || dir.length === 0) {
      throw new Error("FileWorldStore: dir must be a non-empty string");
    }
    this.dir = dir;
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

  async save(snapshot: WorldSnapshot): Promise<void> {
    const validated = validateSnapshot(snapshot);
    const worldId = validated.worldId;
    assertValidWorldId(worldId);

    const json = JSON.stringify(validated);
    const targetPath = join(this.dir, `${worldId}.json`);

    const writeTask = this.queue.then(async () => {
      const tempPath = join(
        this.dir,
        `.${worldId}.${process.pid}.${(tempFileCounter += 1)}.tmp`,
      );
      let handle: FileHandle | undefined;
      try {
        await mkdir(this.dir, { recursive: true });
        handle = await open(tempPath, "w");
        await handle.writeFile(json, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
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
}
