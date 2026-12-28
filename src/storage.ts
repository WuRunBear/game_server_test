import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { WORLD_SIZE, checkedWorldSize, inWorld, type SavedPlayer, type Store, type WorldSave } from "./contracts.js";

function validId(id: unknown): boolean {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

export function assertWorldId(worldId: string): void {
  if (!validId(worldId)) {
    throw new Error("Invalid world ID. Use 1–64 ASCII letters, digits, underscores or hyphens.");
  }
  if (process.platform === "win32" && /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(worldId)) {
    throw new Error("World ID is a reserved Windows device name");
  }
}

async function checkFilename(file: string): Promise<void> {
  try {
    if (basename(await realpath(file)) !== basename(file)) throw new Error("World ID case mismatch");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function isStateObject(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) &&
    !("toJSON" in value && typeof value.toJSON === "function");
}

function validate(value: unknown, worldId: string): WorldSave {
  const record = value as Partial<WorldSave> | null;
  if (record?.version !== 1 && record?.version !== 2) throw new Error("Unsupported world save version");
  if (record.worldId !== worldId) throw new Error("World ID mismatch");
  if (record.version === 1 && "size" in record) throw new Error("Version 1 saves cannot specify world size");
  const size = checkedWorldSize(record.size);
  const { tick, players } = record;
  if (typeof tick !== "number" || !Number.isSafeInteger(tick) || tick < 0 || !Array.isArray(players)) {
    throw new Error("Invalid world save");
  }

  const ids = new Set<string>();
  const hashes = new Set<string>();
  const saved: SavedPlayer[] = [];
  for (const player of players) {
    if (!player || typeof player !== "object") throw new Error("Invalid saved player");
    const { id, tokenHash, x, y } = player;
    if (typeof id !== "string" || !id.trim() ||
        typeof tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(tokenHash) ||
        !inWorld({ x, y }, size)) {
      throw new Error("Invalid saved player");
    }
    if (ids.has(id) || hashes.has(tokenHash)) throw new Error("Duplicate player ID or token hash");
    ids.add(id);
    hashes.add(tokenHash);
    saved.push({ id, tokenHash, x, y });
  }
  if (record.version !== 2) {
    if ("game" in record) throw new Error("Version 1 saves cannot contain game data");
    return { version: 1, worldId, tick, players: saved };
  }
  const { game, savedAtMs } = record;
  if (!game || !validId(game.id) || !isStateObject(game.state)) throw new Error("Invalid saved game");
  if (savedAtMs !== undefined && (!Number.isSafeInteger(savedAtMs) || savedAtMs < 0)) {
    throw new Error("Invalid save timestamp");
  }
  return {
    version: 2, worldId, tick, players: saved, game: { id: game.id, state: game.state },
    ...(size !== WORLD_SIZE && { size }),
    ...(savedAtMs !== undefined && { savedAtMs }),
  };
}

export class FileStore implements Store {
  private readonly file: string;
  private pending = Promise.resolve();

  constructor(directory: string, private readonly worldId: string) {
    assertWorldId(worldId);
    this.file = join(directory, `${worldId}.json`);
  }

  async acquire(): Promise<() => Promise<void>> {
    await mkdir(dirname(this.file), { recursive: true });
    const directory = await realpath(dirname(this.file));
    const file = join(directory, basename(this.file));
    // Reserve a local IPC name, not a TCP port. Windows pipes and Linux
    // abstract sockets disappear even if a writer crashes before shutdown.
    const key = createHash("sha256").update(file.toLowerCase()).digest("hex");
    const name = "world-runtime-" + key;
    const path = process.platform === "win32" ? "\\\\.\\pipe\\" + name
      : process.platform === "linux" ? "\0" + name : file + ".lock";
    const lock = createServer(socket => socket.destroy());
    try {
      lock.listen({ path, exclusive: true });
      await once(lock, "listening");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new Error("World save already in use: " + this.worldId, { cause: error });
      }
      throw error;
    }
    return () => new Promise((resolve, reject) => {
      lock.close(error => error ? reject(error) : resolve());
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    // The caller sees the error, and later operations can still run.
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  load(): Promise<WorldSave | null> {
    return this.enqueue(async () => {
      let text: string;
      try {
        text = await readFile(this.file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      let record: unknown;
      try {
        record = JSON.parse(text);
      } catch {
        throw new Error(`Invalid JSON in ${this.file}`);
      }
      return validate(record, this.worldId);
    });
  }

  async save(record: WorldSave): Promise<void> {
    // Capture the current tick and positions before waiting for previous writes.
    const text = JSON.stringify(validate(record, this.worldId));
    await this.enqueue(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const temp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, text, { flag: "wx", mode: 0o600, flush: true });
        if (process.platform === "win32") await checkFilename(this.file);
        await rename(temp, this.file);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    });
  }
}
