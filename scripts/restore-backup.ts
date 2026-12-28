/**
 * Offline backup inspection / restore tool for persistent world snapshots.
 *
 * Stop the server before using `--apply`: the chosen backup is written as the
 * new primary snapshot through the selected store, which retains the previous
 * primary as a backup/history entry according to the configured depth. Without
 * `--apply` the command is a dry-run and writes nothing.
 *
 *   pnpm tsx scripts/restore-backup.ts --world <id> [options]
 *
 * Also importable for tests / tooling via `restoreBackup(options)`.
 */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileWorldStore,
  SqliteWorldStore,
  validateSnapshot,
  type WorldSnapshot,
} from "../src/persistence/index.js";

export interface RestoreBackupOptions {
  backend?: "file" | "sqlite";
  dataDir?: string;
  dbPath?: string;
  worldId: string;
  stepsBack?: number;
  apply?: boolean;
  expectGameId?: string;
  backups?: number;
  out?: (line: string) => void;
}

export interface RestoreBackupResult {
  worldId: string;
  backend: "file" | "sqlite";
  stepsBack: number;
  applied: boolean;
  backup: { tick: number; savedAt: number; gameId: string; entities: number };
  backupsAvailable: number;
}

const DEFAULT_BACKEND = "file";
const DEFAULT_DATA_DIR = "data/worlds";
const DEFAULT_BACKUPS = 2;

function formatSavedAt(savedAt: number): string {
  const date = new Date(savedAt);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "invalid-date";
}

/**
 * Inspect (dry-run) or apply restoration of a previous snapshot backup.
 * Throws on invalid options, missing backups, corrupt requested backups or
 * gameId mismatch; a dry-run never writes to the store.
 */
export async function restoreBackup(options: RestoreBackupOptions): Promise<RestoreBackupResult> {
  if (options === null || typeof options !== "object") {
    throw new Error("restoreBackup: options must be an object");
  }
  const defaultOut = (line: string): void => {
    console.log(line);
  };
  const out = options.out ?? defaultOut;

  const backend = options.backend ?? DEFAULT_BACKEND;
  if (backend !== "file" && backend !== "sqlite") {
    throw new Error(
      `restoreBackup: backend must be "file" or "sqlite", got ${JSON.stringify(backend)}`,
    );
  }

  const worldId = options.worldId;
  if (typeof worldId !== "string" || worldId.length === 0) {
    throw new Error("restoreBackup: worldId must be a non-empty string");
  }

  const stepsBack = options.stepsBack ?? 1;
  if (typeof stepsBack !== "number" || !Number.isInteger(stepsBack) || stepsBack < 1) {
    throw new Error(
      `restoreBackup: stepsBack must be an integer >= 1, got ${String(stepsBack)}`,
    );
  }

  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new Error("restoreBackup: dataDir must be a non-empty string");
  }

  const backups = options.backups ?? DEFAULT_BACKUPS;
  if (typeof backups !== "number" || !Number.isInteger(backups) || backups < 0) {
    throw new Error(
      `restoreBackup: backups must be an integer >= 0, got ${String(backups)}`,
    );
  }

  const expectGameId = options.expectGameId;
  if (
    expectGameId !== undefined &&
    (typeof expectGameId !== "string" || expectGameId.length === 0)
  ) {
    throw new Error("restoreBackup: expectGameId must be a non-empty string when provided");
  }

  const apply = options.apply ?? false;
  if (typeof apply !== "boolean") {
    throw new Error("restoreBackup: apply must be a boolean when provided");
  }

  let store: FileWorldStore | SqliteWorldStore;
  let sqliteStore: SqliteWorldStore | undefined;
  if (backend === "file") {
    store = new FileWorldStore(dataDir, { backups });
  } else {
    const dbPath = options.dbPath ?? join(dataDir, "worlds.sqlite");
    if (typeof dbPath !== "string" || dbPath.length === 0) {
      throw new Error("restoreBackup: dbPath must be a non-empty string");
    }
    sqliteStore = new SqliteWorldStore(dbPath, { history: backups });
    store = sqliteStore;
  }

  try {
    const backupList = await store.listBackups(worldId);
    const backupsAvailable = backupList.length;
    if (backupsAvailable === 0) {
      throw new Error(
        `restoreBackup: no backups found for world "${worldId}" (${backend} backend)`,
      );
    }

    const rawBackup = await store.loadBackup(worldId, stepsBack);
    if (rawBackup === null) {
      throw new Error(
        `restoreBackup: backup stepsBack=${stepsBack} not found for world "${worldId}" ` +
          `(only ${backupsAvailable} backup(s) available)`,
      );
    }

    const loadOptions = {
      worldId,
      ...(expectGameId !== undefined ? { gameId: expectGameId } : {}),
    };
    const backup: WorldSnapshot = validateSnapshot(rawBackup, loadOptions);

    const modeLabel = apply ? "apply" : "dry-run";
    out(
      `restore-backup: world=${worldId} backend=${backend} stepsBack=${stepsBack} ` +
        `backupsAvailable=${backupsAvailable} mode=${modeLabel}`,
    );
    out(
      `snapshot: gameId=${backup.gameId} tick=${backup.tick} savedAt=${backup.savedAt} ` +
        `(${formatSavedAt(backup.savedAt)}) entities=${backup.entities.length}`,
    );

    if (apply) {
      await store.save(backup);
      out(
        `mode: applied (primary snapshot for world "${worldId}" replaced with backup ` +
          `stepsBack=${stepsBack}; previous primary retained up to depth ${backups})`,
      );
    } else {
      out("mode: dry-run (no changes written; pass --apply to restore)");
    }

    return {
      worldId,
      backend,
      stepsBack,
      applied: apply,
      backup: {
        tick: backup.tick,
        savedAt: backup.savedAt,
        gameId: backup.gameId,
        entities: backup.entities.length,
      },
      backupsAvailable,
    };
  } finally {
    sqliteStore?.close();
  }
}

export const USAGE = `Usage: pnpm tsx scripts/restore-backup.ts --world <id> [options]

Inspect or restore a previous snapshot backup offline (stop the server first).

Options:
  --backend file|sqlite    Storage backend (default: file)
  --data-dir <dir>         File backend directory (default: data/worlds)
  --db <path>              SQLite database path (default: <data-dir>/worlds.sqlite)
  --world <id>             World id to restore (required)
  --steps <n>              Backup steps back, 1 = most recent previous (default: 1)
  --apply                  Write the backup as the new primary snapshot
  --expect-game <id>       Require the backup's gameId to match
  --backups <n>            Backup/history depth used when saving (default: 2)
  -h, --help               Show this help

Without --apply the command is a dry-run and writes nothing.
Exit codes: 0 = success/help, 1 = operational error, 2 = invalid arguments.`;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface ParsedCliArgs {
  help: boolean;
  options?: RestoreBackupOptions;
}

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

function parseIntegerArg(flag: string, value: string, min: number): number {
  if (!/^\d+$/.test(value)) {
    throw new CliUsageError(`${flag} requires an integer >= ${min}, got ${JSON.stringify(value)}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new CliUsageError(`${flag} requires an integer >= ${min}, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  let backend: "file" | "sqlite" | undefined;
  let dataDir: string | undefined;
  let dbPath: string | undefined;
  let worldId: string | undefined;
  let stepsBack = 1;
  let apply = false;
  let expectGameId: string | undefined;
  let backups: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const takeValue = (flag: string): string => {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new CliUsageError(`missing value for ${flag}`);
      }
      index += 1;
      return value;
    };

    switch (arg) {
      case "-h":
      case "--help":
        return { help: true };
      case "--apply":
        apply = true;
        break;
      case "--backend": {
        const value = takeValue(arg);
        if (value !== "file" && value !== "sqlite") {
          throw new CliUsageError(
            `--backend must be "file" or "sqlite", got ${JSON.stringify(value)}`,
          );
        }
        backend = value;
        break;
      }
      case "--data-dir":
        dataDir = takeValue(arg);
        break;
      case "--db":
        dbPath = takeValue(arg);
        break;
      case "--world":
        worldId = takeValue(arg);
        break;
      case "--steps":
        stepsBack = parseIntegerArg("--steps", takeValue(arg), 1);
        break;
      case "--expect-game":
        expectGameId = takeValue(arg);
        break;
      case "--backups":
        backups = parseIntegerArg("--backups", takeValue(arg), 0);
        break;
      default:
        throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (worldId === undefined || worldId.length === 0) {
    throw new CliUsageError("--world <id> is required");
  }
  if (dataDir !== undefined && dataDir.length === 0) {
    throw new CliUsageError("--data-dir must be a non-empty path");
  }
  if (dbPath !== undefined && dbPath.length === 0) {
    throw new CliUsageError("--db must be a non-empty path");
  }
  if (expectGameId !== undefined && expectGameId.length === 0) {
    throw new CliUsageError("--expect-game must be a non-empty id");
  }

  const options: RestoreBackupOptions = {
    backend: backend ?? DEFAULT_BACKEND,
    worldId,
    stepsBack,
    apply,
  };
  if (dataDir !== undefined) options.dataDir = dataDir;
  if (dbPath !== undefined) options.dbPath = dbPath;
  if (expectGameId !== undefined) options.expectGameId = expectGameId;
  if (backups !== undefined) options.backups = backups;
  return { help: false, options };
}

const defaultIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`error: ${error.message}`);
      io.stderr("Run with --help for usage.");
      return 2;
    }
    throw error;
  }

  if (parsed.help || parsed.options === undefined) {
    io.stdout(USAGE);
    return 0;
  }

  try {
    await restoreBackup({
      ...parsed.options,
      out: (line: string) => io.stdout(line),
    });
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`error: ${message}`);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return resolve(entry) === resolve(selfPath);
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`error: ${message}`);
      process.exitCode = 1;
    },
  );
}
