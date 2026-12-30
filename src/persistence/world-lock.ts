/**
 * Single-writer world-directory lock.
 *
 * `acquireWorldLock(dir, worldId)` atomically creates
 * `<dir>/<worldId>.lock` with an exclusive `wx` open and writes
 * `{pid, hostname, acquiredAt, worldId, token}` (fsynced). It is intended for
 * the server entrypoint (one writer per world per data directory), not for
 * every transient store/host instance created by tests or scripts.
 *
 * Conflict handling:
 * - Same hostname + dead pid (`ESRCH`; `EPERM` counts as alive): the stale
 *   lock is re-read and checked by inode/mtime before unlinking, then
 *   acquisition is retried once.
 * - Same hostname + live pid, or a different hostname (liveness cannot be
 *   verified): fails with a clear error naming holder pid/hostname.
 * - Malformed/empty lock file: refused while recent; recoverable only after
 *   the stale timeout (`malformedStaleMs`, default 5 minutes).
 *
 * `release()` is idempotent and only unlinks the lock file when it still
 * carries this handle's random token, so an old/recovered holder cannot
 * delete a newer lock. This is a cooperative local-filesystem guard with a
 * same-host PID check, not a distributed lock across hosts/network filesystems.
 */
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";

const WORLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_LOCK_ATTEMPTS = 3;
const MAX_DATE_MS = 8.64e15;

/** Default age after which a malformed/empty lock file may be recovered. */
export const DEFAULT_MALFORMED_LOCK_STALE_MS = 5 * 60 * 1000;

export type WorldLockErrorCode =
  | "invalid_options"
  | "invalid_world_id"
  | "locked"
  | "malformed_lock"
  | "io_error";

export class WorldLockError extends Error {
  readonly code: WorldLockErrorCode;

  constructor(message: string, code: WorldLockErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WorldLockError";
    this.code = code;
  }
}

export interface AcquireWorldLockOptions {
  /** Process id recorded in the lock (default `process.pid`). */
  pid?: number;
  /** Hostname recorded in the lock (default `os.hostname()`). */
  hostname?: string;
  /** Wall-clock source for `acquiredAt` and stale-age checks (default `Date.now`). */
  now?: () => number;
  /**
   * Age in ms after which a malformed/empty lock file may be removed and
   * recovered (default `DEFAULT_MALFORMED_LOCK_STALE_MS` = 5 minutes).
   */
  malformedStaleMs?: number;
}

interface ResolvedAcquireOptions {
  pid: number;
  hostname: string;
  now: () => number;
  malformedStaleMs: number;
}

interface WorldLockRecord {
  pid: number;
  hostname: string;
  acquiredAt: number;
  worldId: string;
  token: string;
}

interface LockFileSnapshot {
  readonly path: string;
  readonly raw: string;
  readonly stats: Stats;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertValidDir(dir: string): void {
  if (typeof dir !== "string" || dir.length === 0 || dir.includes("\0")) {
    throw new WorldLockError(
      "WorldLock: dir must be a non-empty path without NUL bytes",
      "invalid_options",
    );
  }
}

function assertValidWorldId(worldId: string): void {
  if (typeof worldId !== "string" || !WORLD_ID_PATTERN.test(worldId)) {
    throw new WorldLockError(
      `WorldLock: invalid worldId ${JSON.stringify(worldId)} (expected ${WORLD_ID_PATTERN.source})`,
      "invalid_world_id",
    );
  }
}

function resolveOptions(options: AcquireWorldLockOptions | undefined): ResolvedAcquireOptions {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new WorldLockError("WorldLock: options must be an object when provided", "invalid_options");
  }
  const pid = options?.pid ?? process.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    throw new WorldLockError(
      `WorldLock: pid must be a positive integer, got ${String(pid)}`,
      "invalid_options",
    );
  }
  const hostname = options?.hostname ?? osHostname();
  if (
    typeof hostname !== "string" ||
    hostname.length === 0 ||
    hostname.length > 255 ||
    /[\u0000-\u001f\u007f]/.test(hostname)
  ) {
    throw new WorldLockError(
      "WorldLock: hostname must be a non-empty single-line string (<= 255 chars)",
      "invalid_options",
    );
  }
  const now = options?.now ?? Date.now;
  if (typeof now !== "function") {
    throw new WorldLockError("WorldLock: now must be a function", "invalid_options");
  }
  const malformedStaleMs = options?.malformedStaleMs ?? DEFAULT_MALFORMED_LOCK_STALE_MS;
  if (
    typeof malformedStaleMs !== "number" ||
    !Number.isFinite(malformedStaleMs) ||
    malformedStaleMs < 0
  ) {
    throw new WorldLockError(
      `WorldLock: malformedStaleMs must be a finite number >= 0, got ${String(malformedStaleMs)}`,
      "invalid_options",
    );
  }
  return { pid, hostname, now, malformedStaleMs };
}

function readNow(now: () => number): number {
  const value = now();
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new WorldLockError(
      `WorldLock: now() must return a finite non-negative number, got ${String(value)}`,
      "invalid_options",
    );
  }
  return value;
}

function parseLockRecord(raw: string, expectedWorldId: string): WorldLockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  const { pid, hostname, acquiredAt, worldId, token } = value;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (
    typeof hostname !== "string" ||
    hostname.length === 0 ||
    hostname.length > 255 ||
    /[\u0000-\u001f\u007f]/.test(hostname)
  ) {
    return null;
  }
  if (typeof acquiredAt !== "number" || !Number.isFinite(acquiredAt) || acquiredAt < 0) {
    return null;
  }
  if (typeof worldId !== "string" || worldId !== expectedWorldId) return null;
  if (typeof token !== "string" || token.length === 0 || token.length > 256) return null;
  return { pid, hostname, acquiredAt, worldId, token };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ESRCH") return false;
    // EPERM means the process exists but belongs to another user; any
    // unrecognized error is also treated conservatively as alive.
    return true;
  }
}

function formatAcquiredAt(value: number): string {
  if (Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS) {
    try {
      return new Date(value).toISOString();
    } catch {
      // fall through to raw value
    }
  }
  return String(value);
}

function lockedError(
  worldId: string,
  lockPath: string,
  holder: WorldLockRecord,
  sameHost: boolean,
  detail?: string,
): WorldLockError {
  const hostNote = sameHost ? "" : " (different host; liveness cannot be verified)";
  const suffix = detail !== undefined ? ` (${detail})` : "";
  return new WorldLockError(
    `WorldLock: world "${worldId}" is already locked by pid ${holder.pid} ` +
      `on host ${JSON.stringify(holder.hostname)}${hostNote}; ` +
      `lock file "${lockPath}", acquiredAt ${formatAcquiredAt(holder.acquiredAt)}${suffix}`,
    "locked",
  );
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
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

async function readLockSnapshot(path: string): Promise<LockFileSnapshot | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    const stats = await handle.stat();
    const raw = await handle.readFile({ encoding: "utf8" });
    return { path, raw, stats };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return null;
    throw new WorldLockError(
      `WorldLock: failed to read lock file "${path}": ${describeError(error)}`,
      "io_error",
      { cause: error },
    );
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

async function tryCreateLockFile(
  dir: string,
  lockPath: string,
  payload: string,
): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(lockPath, "wx");
  } catch (error) {
    if (isErrnoException(error) && error.code === "EEXIST") return false;
    throw new WorldLockError(
      `WorldLock: failed to create lock file "${lockPath}": ${describeError(error)}`,
      "io_error",
      { cause: error },
    );
  }
  try {
    await handle.writeFile(payload, "utf8");
    await handle.sync();
  } catch (error) {
    try {
      await handle.close();
    } catch {
      // best effort
    }
    try {
      await unlink(lockPath);
    } catch {
      // best effort
    }
    throw new WorldLockError(
      `WorldLock: failed to write lock file "${lockPath}": ${describeError(error)}`,
      "io_error",
      { cause: error },
    );
  }
  try {
    await handle.close();
  } catch (error) {
    try {
      await unlink(lockPath);
    } catch {
      // best effort
    }
    throw new WorldLockError(
      `WorldLock: failed to close lock file "${lockPath}": ${describeError(error)}`,
      "io_error",
      { cause: error },
    );
  }
  await syncDirectoryBestEffort(dir);
  return true;
}

async function removeStaleLockSafely(snapshot: LockFileSnapshot): Promise<void> {
  // Re-read immediately before unlinking and compare content + inode/mtime so
  // a lock freshly installed by a competing process is never deleted.
  const current = await readLockSnapshot(snapshot.path);
  if (current === null) return;
  const unchanged =
    current.raw === snapshot.raw &&
    current.stats.dev === snapshot.stats.dev &&
    current.stats.ino === snapshot.stats.ino &&
    current.stats.mtimeMs === snapshot.stats.mtimeMs &&
    current.stats.size === snapshot.stats.size;
  if (!unchanged) {
    throw new WorldLockError(
      `WorldLock: lock file "${snapshot.path}" changed while checking for a stale lock; refusing to remove it`,
      "locked",
    );
  }
  try {
    await unlink(snapshot.path);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return;
    throw new WorldLockError(
      `WorldLock: failed to remove stale lock file "${snapshot.path}": ${describeError(error)}`,
      "io_error",
      { cause: error },
    );
  }
  await syncDirectoryBestEffort(dirname(snapshot.path));
}

interface WorldLockParams {
  dir: string;
  worldId: string;
  path: string;
  pid: number;
  hostname: string;
  acquiredAt: number;
  token: string;
}

export class WorldLock {
  readonly dir: string;
  readonly worldId: string;
  readonly path: string;
  readonly pid: number;
  readonly hostname: string;
  readonly acquiredAt: number;
  private readonly token: string;
  private released = false;
  private releasePromise: Promise<void> | null = null;

  constructor(params: WorldLockParams) {
    this.dir = params.dir;
    this.worldId = params.worldId;
    this.path = params.path;
    this.pid = params.pid;
    this.hostname = params.hostname;
    this.acquiredAt = params.acquiredAt;
    this.token = params.token;
  }

  get isReleased(): boolean {
    return this.released;
  }

  /**
   * Release the lock. Idempotent; only unlinks the lock file when it still
   * contains this handle's token, so an older/recovered holder cannot delete a
   * newer holder's lock.
   */
  async release(): Promise<void> {
    if (this.released) return;
    if (this.releasePromise !== null) {
      await this.releasePromise;
      return;
    }
    const pending = this.releaseInternal();
    this.releasePromise = pending;
    try {
      await pending;
      this.released = true;
    } finally {
      if (!this.released) this.releasePromise = null;
    }
  }

  private async releaseInternal(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") return;
      throw new WorldLockError(
        `WorldLock: failed to release lock "${this.path}" for world "${this.worldId}": ${describeError(error)}`,
        "io_error",
        { cause: error },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const value = parsed as Record<string, unknown>;
    if (
      value.token !== this.token ||
      value.worldId !== this.worldId ||
      value.pid !== this.pid
    ) {
      return;
    }

    try {
      await unlink(this.path);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") return;
      throw new WorldLockError(
        `WorldLock: failed to unlink lock "${this.path}" for world "${this.worldId}": ${describeError(error)}`,
        "io_error",
        { cause: error },
      );
    }
    await syncDirectoryBestEffort(this.dir);
  }
}

/**
 * Acquire the single-writer lock for `worldId` in `dir`.
 *
 * Throws `WorldLockError` (code `locked` / `malformed_lock` / `io_error` /
 * `invalid_world_id` / `invalid_options`) on failure. Never includes tokens or
 * unrelated secrets in error messages.
 */
export async function acquireWorldLock(
  dir: string,
  worldId: string,
  options?: AcquireWorldLockOptions,
): Promise<WorldLock> {
  assertValidDir(dir);
  assertValidWorldId(worldId);
  const resolved = resolveOptions(options);
  const acquiredAt = readNow(resolved.now);
  const lockPath = join(dir, `${worldId}.lock`);
  const token = randomUUID();
  const record: WorldLockRecord = {
    pid: resolved.pid,
    hostname: resolved.hostname,
    acquiredAt,
    worldId,
    token,
  };
  const payload = `${JSON.stringify(record)}\n`;

  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    throw new WorldLockError(
      `WorldLock: failed to create data directory "${dir}": ${describeError(error)}`,
      "io_error",
      { cause: error },
    );
  }

  let staleRecovered = false;
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    if (await tryCreateLockFile(dir, lockPath, payload)) {
      return new WorldLock({
        dir,
        worldId,
        path: lockPath,
        pid: resolved.pid,
        hostname: resolved.hostname,
        acquiredAt,
        token,
      });
    }

    const snapshot = await readLockSnapshot(lockPath);
    if (snapshot === null) continue;

    const holder = parseLockRecord(snapshot.raw, worldId);
    if (holder !== null) {
      const sameHost = holder.hostname === resolved.hostname;
      if (sameHost && !isProcessAlive(holder.pid)) {
        if (staleRecovered) {
          throw lockedError(worldId, lockPath, holder, sameHost, "stale lock changed during recovery");
        }
        await removeStaleLockSafely(snapshot);
        staleRecovered = true;
        continue;
      }
      throw lockedError(worldId, lockPath, holder, sameHost);
    }

    // Malformed/empty lock: be cautious. Refuse while recent (or future-dated),
    // and allow recovery only after the stale timeout.
    const nowMs = readNow(resolved.now);
    const ageMs = nowMs - snapshot.stats.mtimeMs;
    if (!Number.isFinite(ageMs) || ageMs <= resolved.malformedStaleMs) {
      const ageText = Number.isFinite(ageMs) ? `${Math.round(ageMs)}ms` : "unknown";
      throw new WorldLockError(
        `WorldLock: lock file "${lockPath}" for world "${worldId}" is malformed or empty ` +
          `and was modified ${ageText} ago (must be stale for more than ` +
          `${resolved.malformedStaleMs}ms to recover); inspect or remove it manually if no server is running`,
        "malformed_lock",
      );
    }
    if (staleRecovered) {
      throw new WorldLockError(
        `WorldLock: lock file "${lockPath}" for world "${worldId}" is malformed or empty ` +
          "and changed during recovery; refusing to remove it",
        "malformed_lock",
      );
    }
    await removeStaleLockSafely(snapshot);
    staleRecovered = true;
  }

  throw new WorldLockError(
    `WorldLock: failed to acquire lock "${lockPath}" for world "${worldId}" after ${MAX_LOCK_ATTEMPTS} attempts`,
    "locked",
  );
}

/**
 * Acquire locks for several worlds in one data directory. If any acquisition
 * fails, all locks already acquired by this call are released before the error
 * is rethrown. Duplicate/invalid world ids are rejected before any lock is
 * acquired.
 */
export async function acquireWorldLocks(
  dir: string,
  worldIds: readonly string[],
  options?: AcquireWorldLockOptions,
): Promise<WorldLock[]> {
  assertValidDir(dir);
  if (!Array.isArray(worldIds)) {
    throw new WorldLockError("WorldLock: worldIds must be an array", "invalid_options");
  }
  const seen = new Set<string>();
  for (const worldId of worldIds) {
    assertValidWorldId(worldId);
    if (seen.has(worldId)) {
      throw new WorldLockError(
        `WorldLock: duplicate worldId "${worldId}" in lock acquisition batch`,
        "invalid_options",
      );
    }
    seen.add(worldId);
  }

  const locks: WorldLock[] = [];
  try {
    for (const worldId of worldIds) {
      locks.push(await acquireWorldLock(dir, worldId, options));
    }
    return locks;
  } catch (error) {
    for (const lock of locks.reverse()) {
      try {
        await lock.release();
      } catch {
        // best effort rollback; preserve the original acquisition error
      }
    }
    throw error;
  }
}
