import {
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname as osHostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireWorldLock,
  acquireWorldLocks,
  DEFAULT_MALFORMED_LOCK_STALE_MS,
  WorldLock,
  WorldLockError,
} from "../src/persistence/world-lock.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const children: ChildProcess[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "world-lock-test-"));
  tempDirs.push(dir);
  return dir;
}

function trackChild<T extends ChildProcess>(child: T): T {
  children.push(child);
  return child;
}

function releaseTrackedChild(child: ChildProcess): void {
  const index = children.indexOf(child);
  if (index !== -1) children.splice(index, 1);
}

function readLockJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function getDeadPid(): number {
  const result = spawnSync(process.execPath, ["-e", ""]);
  if (typeof result.pid === "number" && result.pid > 0) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        process.kill(result.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return result.pid;
      }
    }
  }
  for (let candidate = 4_000_000; candidate > 3_500_000; candidate -= 1) {
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return candidate;
    }
  }
  throw new Error("unable to find a dead pid for test");
}

function waitForOutput(
  child: ChildProcessWithoutNullStreams,
  needle: string,
  timeoutMs = 5000,
): Promise<void> {
  return new Promise((resolveReady, rejectReady) => {
    let stdout = "";
    let stderr = "";
    const cleanup = (): void => {
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("exit", onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      rejectReady(
        new Error(`timeout waiting for "${needle}" (stdout=${stdout}, stderr=${stderr})`),
      );
    }, timeoutMs);
    const onStdout = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      if (stdout.includes(needle)) {
        cleanup();
        resolveReady();
      }
    };
    const onStderr = (chunk: Buffer): void => {
      stderr += chunk.toString("utf8");
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      rejectReady(
        new Error(
          `child exited before "${needle}" (code=${String(code)}, signal=${String(signal)}, stdout=${stdout}, stderr=${stderr})`,
        ),
      );
    };
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("exit", onExit);
  });
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs: number,
  describeOutput: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`timeout waiting for ${label}; output:\n${describeOutput()}`);
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
  }
}

function waitForExit(
  child: ChildProcess,
  timeoutMs = 8000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      rejectExit(new Error(`timeout waiting for child ${String(child.pid)} to exit`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // best effort
      }
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("world lock", () => {
  it("acquires a lock file with holder metadata and releases idempotently", async () => {
    const dir = join(makeTempDir(), "nested", "data");
    const acquiredAt = 1_800_000_000_000;
    const lock = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: "test-host",
      now: () => acquiredAt,
    });
    expect(lock).toBeInstanceOf(WorldLock);
    expect(lock.worldId).toBe("alpha");
    expect(lock.dir).toBe(dir);
    expect(lock.path).toBe(join(dir, "alpha.lock"));
    expect(lock.pid).toBe(process.pid);
    expect(lock.hostname).toBe("test-host");
    expect(lock.acquiredAt).toBe(acquiredAt);
    expect(lock.isReleased).toBe(false);
    expect(existsSync(lock.path)).toBe(true);

    const parsed = readLockJson(lock.path);
    expect(parsed).toEqual({
      pid: process.pid,
      hostname: "test-host",
      acquiredAt,
      worldId: "alpha",
      token: expect.any(String),
    });
    expect((parsed.token as string).length).toBeGreaterThan(0);
    expect(Object.keys(parsed).sort()).toEqual([
      "acquiredAt",
      "hostname",
      "pid",
      "token",
      "worldId",
    ]);

    await lock.release();
    expect(lock.isReleased).toBe(true);
    expect(existsSync(lock.path)).toBe(false);
    await lock.release();
    await lock.release();
    expect(existsSync(lock.path)).toBe(false);

    const again = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: "test-host",
      now: () => acquiredAt + 1,
    });
    expect(again.acquiredAt).toBe(acquiredAt + 1);
    await again.release();
    expect(existsSync(again.path)).toBe(false);
  });

  it("rejects a second acquisition in the same process with a clear holder error", async () => {
    const dir = makeTempDir();
    const lock = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: "host-same",
      now: () => 1000,
    });
    try {
      let failure: unknown;
      try {
        await acquireWorldLock(dir, "alpha", {
          pid: process.pid,
          hostname: "host-same",
          now: () => 2000,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(WorldLockError);
      const error = failure as WorldLockError;
      expect(error.code).toBe("locked");
      expect(error.message).toContain("already locked");
      expect(error.message).toContain(`pid ${process.pid}`);
      expect(error.message).toContain("host-same");
      expect(error.message).not.toContain(JSON.parse(readFileSync(lock.path, "utf8")).token);
      expect(existsSync(lock.path)).toBe(true);
    } finally {
      await lock.release();
    }

    const reacquired = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: "host-same",
    });
    await reacquired.release();
    expect(existsSync(reacquired.path)).toBe(false);
  });

  it("recovers a stale same-host dead-pid lock and refuses a different-host lock", async () => {
    const dir = makeTempDir();
    const deadPid = getDeadPid();
    const lockPath = join(dir, "alpha.lock");

    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        hostname: "other-host",
        acquiredAt: 5000,
        worldId: "alpha",
        token: "foreign-token",
      }),
      "utf8",
    );
    let foreignFailure: unknown;
    try {
      await acquireWorldLock(dir, "alpha", { pid: process.pid, hostname: "local-host" });
    } catch (error) {
      foreignFailure = error;
    }
    expect(foreignFailure).toBeInstanceOf(WorldLockError);
    expect((foreignFailure as Error).message).toContain("already locked");
    expect((foreignFailure as Error).message).toContain(`pid ${deadPid}`);
    expect((foreignFailure as Error).message).toContain("other-host");
    expect((foreignFailure as Error).message).toContain("different host");
    expect(readLockJson(lockPath).token).toBe("foreign-token");

    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        hostname: "local-host",
        acquiredAt: 5000,
        worldId: "alpha",
        token: "stale-token",
      }),
      "utf8",
    );
    const recovered = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: "local-host",
      now: () => 9000,
    });
    const parsed = readLockJson(lockPath);
    expect(parsed.pid).toBe(process.pid);
    expect(parsed.hostname).toBe("local-host");
    expect(parsed.acquiredAt).toBe(9000);
    expect(parsed.token).not.toBe("stale-token");
    await recovered.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("prevents a recovered stale holder from deleting the new holder's lock", async () => {
    const dir = makeTempDir();
    const deadPid = getDeadPid();
    const oldHandle = await acquireWorldLock(dir, "alpha", {
      pid: deadPid,
      hostname: osHostname(),
      now: () => 1000,
    });
    const oldToken = readLockJson(oldHandle.path).token as string;

    const newHandle = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: osHostname(),
      now: () => 2000,
    });
    const newRecord = readLockJson(newHandle.path);
    expect(newRecord.pid).toBe(process.pid);
    expect(newRecord.acquiredAt).toBe(2000);
    expect(newRecord.token).not.toBe(oldToken);

    await oldHandle.release();
    await oldHandle.release();
    expect(existsSync(newHandle.path)).toBe(true);
    expect(readLockJson(newHandle.path).token).toBe(newRecord.token);

    await newHandle.release();
    expect(existsSync(newHandle.path)).toBe(false);
  });

  it("treats malformed and empty lock files cautiously and recovers only stale ones", async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "alpha.lock");

    writeFileSync(lockPath, "", "utf8");
    await expect(acquireWorldLock(dir, "alpha", { hostname: "host-a" })).rejects.toThrow(
      /malformed or empty/,
    );
    expect(readFileSync(lockPath, "utf8")).toBe("");

    writeFileSync(lockPath, "{not json", "utf8");
    await expect(acquireWorldLock(dir, "alpha", { hostname: "host-a" })).rejects.toThrow(
      /malformed or empty/,
    );
    expect(readFileSync(lockPath, "utf8")).toBe("{not json");

    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: "not-a-pid",
        hostname: "host-a",
        acquiredAt: 1000,
        worldId: "alpha",
        token: "token-a",
      }),
      "utf8",
    );
    await expect(acquireWorldLock(dir, "alpha", { hostname: "host-a" })).rejects.toThrow(
      /malformed or empty/,
    );
    expect(readLockJson(lockPath).token).toBe("token-a");

    const oldTime = new Date(Date.now() - DEFAULT_MALFORMED_LOCK_STALE_MS - 60_000);
    utimesSync(lockPath, oldTime, oldTime);
    const recovered = await acquireWorldLock(dir, "alpha", {
      pid: process.pid,
      hostname: "host-a",
    });
    const parsed = readLockJson(lockPath);
    expect(parsed.pid).toBe(process.pid);
    expect(parsed.worldId).toBe("alpha");
    expect(parsed.token).not.toBe("token-a");
    await recovered.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("rejects path traversal and invalid world ids before creating files", async () => {
    const dir = makeTempDir();
    const invalidIds = [
      "",
      ".",
      "..",
      "../escape",
      "alpha/beta",
      "alpha\\beta",
      ".hidden",
      "x".repeat(65),
      "alpha\0",
    ];
    for (const worldId of invalidIds) {
      let failure: unknown;
      try {
        await acquireWorldLock(dir, worldId);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(WorldLockError);
      expect((failure as WorldLockError).code).toBe("invalid_world_id");
      expect((failure as Error).message).toContain("invalid worldId");
      expect((failure as Error).message).not.toContain("token");
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("rolls back partial batch acquisitions and rejects duplicate world ids", async () => {
    const dir = makeTempDir();
    const existing = await acquireWorldLock(dir, "beta", {
      pid: process.pid,
      hostname: osHostname(),
    });
    try {
      await expect(
        acquireWorldLocks(dir, ["alpha", "beta"], {
          pid: process.pid,
          hostname: osHostname(),
        }),
      ).rejects.toThrow(/already locked/);
      expect(existsSync(join(dir, "alpha.lock"))).toBe(false);
      expect(existsSync(join(dir, "beta.lock"))).toBe(true);
    } finally {
      await existing.release();
    }

    await expect(
      acquireWorldLocks(dir, ["alpha", "alpha"], {
        pid: process.pid,
        hostname: osHostname(),
      }),
    ).rejects.toThrow(/duplicate worldId/);
    expect(existsSync(join(dir, "alpha.lock"))).toBe(false);

    const locks = await acquireWorldLocks(dir, ["alpha", "beta"], {
      pid: process.pid,
      hostname: osHostname(),
    });
    expect(locks.map((lock) => lock.worldId)).toEqual(["alpha", "beta"]);
    expect(existsSync(join(dir, "alpha.lock"))).toBe(true);
    expect(existsSync(join(dir, "beta.lock"))).toBe(true);
    for (const lock of locks) {
      await lock.release();
    }
    expect(existsSync(join(dir, "alpha.lock"))).toBe(false);
    expect(existsSync(join(dir, "beta.lock"))).toBe(false);
  });

  it("release is safe when the lock file was externally removed", async () => {
    const dir = makeTempDir();
    const lock = await acquireWorldLock(dir, "alpha");
    unlinkSync(lock.path);
    await expect(lock.release()).resolves.toBeUndefined();
    expect(lock.isReleased).toBe(true);
    await expect(lock.release()).resolves.toBeUndefined();
    expect(existsSync(lock.path)).toBe(false);
    expect(() => statSync(lock.path)).toThrow();
  });

  it("blocks another process while a child holds the lock and succeeds after it exits", async () => {
    const dir = makeTempDir();
    const moduleUrl = pathToFileURL(resolve(REPO_ROOT, "src/persistence/world-lock.ts")).href;
    const script = `
      import { acquireWorldLock } from ${JSON.stringify(moduleUrl)};
      const lock = await acquireWorldLock(process.env.WORLD_LOCK_TEST_DIR, "cross-process");
      process.stdin.resume();
      process.stdin.on("end", async () => {
        await lock.release();
        process.exit(0);
      });
      process.stdout.write("LOCKED\\n");
    `;
    const child = trackChild(
      spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          WORLD_LOCK_TEST_DIR: dir,
          TOWN_ENV_FILE: "/nonexistent/opencode-test-env",
        },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    const lockPath = join(dir, "cross-process.lock");
    try {
      await waitForOutput(child, "LOCKED");
      expect(typeof child.pid).toBe("number");
      expect(readLockJson(lockPath).pid).toBe(child.pid);

      let conflict: unknown;
      try {
        await acquireWorldLock(dir, "cross-process");
      } catch (error) {
        conflict = error;
      }
      expect(conflict).toBeInstanceOf(WorldLockError);
      expect((conflict as Error).message).toContain("already locked");
      expect((conflict as Error).message).toContain(`pid ${String(child.pid)}`);
      expect(readLockJson(lockPath).pid).toBe(child.pid);

      const exitPromise = waitForExit(child);
      child.stdin.end();
      const exit = await exitPromise;
      expect(exit).toEqual({ code: 0, signal: null });
      releaseTrackedChild(child);
      expect(existsSync(lockPath)).toBe(false);

      const lock = await acquireWorldLock(dir, "cross-process");
      await lock.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      releaseTrackedChild(child);
    }
  }, 8000);

  it("server entrypoint rejects a second writer for the same data dir/world and releases on SIGTERM", async () => {
    const dataDir = makeTempDir();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      "WORLDS",
      "WORLD_STORE",
      "WORLD_DB_PATH",
      "ACCOUNTS_FILE",
      "AUTH_TOKEN",
      "ADMIN_TOKEN",
      "TRACE_RECORD_PATH",
    ]) {
      delete env[key];
    }
    Object.assign(env, {
      TOWN_ENV_FILE: "/nonexistent/opencode-test-env",
      LOG_LEVEL: "info",
      GAME: "demo",
      WORLD_ID: "entry-lock-world",
      WORLD_DATA_DIR: dataDir,
      PORT: "0",
      OPS_PORT: "-1",
      HOST: "127.0.0.1",
      SAVE_INTERVAL_TICKS: "0",
      OFFLINE_CATCHUP: "0",
    });

    const first = trackChild(
      spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
        cwd: REPO_ROOT,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const lockPath = join(dataDir, "entry-lock-world.lock");
    let firstOutput = "";
    first.stdout.on("data", (chunk: Buffer) => {
      firstOutput += chunk.toString("utf8");
    });
    first.stderr.on("data", (chunk: Buffer) => {
      firstOutput += chunk.toString("utf8");
    });

    try {
      await waitForCondition(
        () =>
          existsSync(lockPath) &&
          firstOutput.includes("persistent world server listening"),
        "first server listening with lock",
        8000,
        () => firstOutput,
      );
      expect(readLockJson(lockPath).pid).toBe(first.pid);

      const second = trackChild(
        spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
          cwd: REPO_ROOT,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      let secondOutput = "";
      second.stdout.on("data", (chunk: Buffer) => {
        secondOutput += chunk.toString("utf8");
      });
      second.stderr.on("data", (chunk: Buffer) => {
        secondOutput += chunk.toString("utf8");
      });
      const secondExit = await waitForExit(second, 8000);
      releaseTrackedChild(second);
      expect(secondExit.code).toBe(1);
      expect(secondOutput).toContain("world lock acquisition failed");
      expect(secondOutput).toContain("already locked");
      expect(secondOutput).toContain(`pid ${String(first.pid)}`);
      expect(existsSync(lockPath)).toBe(true);

      const firstExitPromise = waitForExit(first, 8000);
      first.kill("SIGTERM");
      const firstExit = await firstExitPromise;
      releaseTrackedChild(first);
      expect(firstExit.code).toBe(0);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      for (const child of [first]) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        releaseTrackedChild(child);
      }
    }
  }, 15000);
});
