/**
 * Persistent multi-account service with per-account bearer tokens.
 *
 * Accounts are stored in a small versioned JSON document (when a filePath is
 * configured) containing only SHA-256 token hashes; plaintext tokens are
 * returned once on creation/rotation and are never persisted or logged.
 * Mutations are serialized through a promise queue; each mutation computes the
 * next state, persists it atomically (temp file + fsync + rename) and only then
 * commits it in memory, so a failed save leaves the service consistent.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Authenticator } from "./auth.js";

const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROLE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;
const ACCOUNTS_FILE_VERSION = 1;
const TOKEN_BYTES = 32;

let tempFileCounter = 0;

export interface PublicAccount {
  name: string;
  roles: string[];
  disabled: boolean;
  createdAt: number;
}

export interface CreatedAccount {
  account: PublicAccount;
  token: string;
}

export interface AccountServiceOptions {
  filePath?: string;
  now?: () => number;
}

export class AccountValidationError extends Error {
  readonly code = "invalid_request";

  constructor(message: string) {
    super(message);
    this.name = "AccountValidationError";
  }
}

export class AccountExistsError extends Error {
  readonly code = "account_exists";

  constructor(message: string) {
    super(message);
    this.name = "AccountExistsError";
  }
}

export class AccountNotFoundError extends Error {
  readonly code = "account_not_found";

  constructor(message: string) {
    super(message);
    this.name = "AccountNotFoundError";
  }
}

interface AccountRecord {
  readonly name: string;
  readonly roles: string[];
  readonly disabled: boolean;
  readonly createdAt: number;
  readonly tokenHash: string;
}

interface AccountFileDocument {
  version: number;
  accounts: AccountRecord[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function generateToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

function validateName(name: unknown): string {
  if (typeof name !== "string" || !ACCOUNT_NAME_PATTERN.test(name)) {
    throw new AccountValidationError(
      `Invalid account name ${JSON.stringify(name)} (must match ${ACCOUNT_NAME_PATTERN.source})`,
    );
  }
  return name;
}

function normalizeRoles(roles: unknown): string[] {
  if (roles === undefined) return ["player"];
  if (!Array.isArray(roles)) {
    throw new AccountValidationError("roles must be an array of strings");
  }
  if (roles.length === 0) {
    throw new AccountValidationError("roles must contain at least one role");
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const role of roles) {
    if (typeof role !== "string" || !ROLE_PATTERN.test(role)) {
      throw new AccountValidationError(
        `Invalid role ${JSON.stringify(role)} (must match ${ROLE_PATTERN.source})`,
      );
    }
    if (seen.has(role)) continue;
    seen.add(role);
    result.push(role);
  }
  return result;
}

function toPublicAccount(record: AccountRecord): PublicAccount {
  return {
    name: record.name,
    roles: [...record.roles],
    disabled: record.disabled,
    createdAt: record.createdAt,
  };
}

function parseAccountRecord(raw: unknown, filePath: string, index: number): AccountRecord {
  const where = `accounts file "${filePath}" entry ${index}`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AccountValidationError(`${where}: account must be an object`);
  }
  const entry = raw as Record<string, unknown>;
  let name: string;
  try {
    name = validateName(entry.name);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AccountValidationError(`${where}: ${reason}`);
  }
  if (!Array.isArray(entry.roles) || entry.roles.length === 0) {
    throw new AccountValidationError(`${where}: roles must be a non-empty array`);
  }
  let roles: string[];
  try {
    roles = normalizeRoles(entry.roles);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AccountValidationError(`${where}: ${reason}`);
  }
  if (typeof entry.disabled !== "boolean") {
    throw new AccountValidationError(`${where}: disabled must be a boolean`);
  }
  if (typeof entry.createdAt !== "number" || !Number.isFinite(entry.createdAt)) {
    throw new AccountValidationError(`${where}: createdAt must be a finite number`);
  }
  if (typeof entry.tokenHash !== "string" || !TOKEN_HASH_PATTERN.test(entry.tokenHash)) {
    throw new AccountValidationError(
      `${where}: tokenHash must be a 64-character lowercase hex string`,
    );
  }
  return {
    name,
    roles,
    disabled: entry.disabled,
    createdAt: entry.createdAt,
    tokenHash: entry.tokenHash,
  };
}

function parseAccountFile(raw: unknown, filePath: string): Map<string, AccountRecord> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AccountValidationError(`accounts file "${filePath}" must contain a JSON object`);
  }
  const doc = raw as Record<string, unknown>;
  if (doc.version !== ACCOUNTS_FILE_VERSION) {
    throw new AccountValidationError(
      `accounts file "${filePath}" has unsupported version ${JSON.stringify(doc.version)} (expected ${ACCOUNTS_FILE_VERSION})`,
    );
  }
  if (!Array.isArray(doc.accounts)) {
    throw new AccountValidationError(`accounts file "${filePath}": accounts must be an array`);
  }
  const records = new Map<string, AccountRecord>();
  const hashes = new Set<string>();
  for (let index = 0; index < doc.accounts.length; index += 1) {
    const record = parseAccountRecord(doc.accounts[index], filePath, index);
    if (records.has(record.name)) {
      throw new AccountValidationError(
        `accounts file "${filePath}" contains duplicate account name "${record.name}"`,
      );
    }
    if (hashes.has(record.tokenHash)) {
      throw new AccountValidationError(
        `accounts file "${filePath}" contains duplicate tokenHash for account "${record.name}"`,
      );
    }
    records.set(record.name, record);
    hashes.add(record.tokenHash);
  }
  return records;
}

export class AccountService {
  private readonly filePath: string | undefined;
  private readonly now: () => number;
  private accounts = new Map<string, AccountRecord>();
  private tokenOwners = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();

  private constructor(options: AccountServiceOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("AccountService: options must be an object when provided");
    }
    if (options.filePath !== undefined) {
      if (typeof options.filePath !== "string" || options.filePath.length === 0) {
        throw new Error("AccountService: filePath must be a non-empty string when provided");
      }
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new Error("AccountService: now must be a function when provided");
    }
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
  }

  static async open(options: AccountServiceOptions = {}): Promise<AccountService> {
    const service = new AccountService(options);
    if (service.filePath === undefined) return service;

    let json: string;
    try {
      json = await readFile(service.filePath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return service;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `AccountService: failed to read accounts file "${service.filePath}": ${reason}`,
        { cause: error },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `AccountService: corrupt accounts JSON in "${service.filePath}": ${reason}`,
        { cause: error },
      );
    }

    const records = parseAccountFile(parsed, service.filePath);
    service.commit(records);
    return service;
  }

  async createAccount(name: string, roles?: string[]): Promise<CreatedAccount> {
    const validName = validateName(name);
    const validRoles = normalizeRoles(roles);
    return this.enqueue(async () => {
      if (this.accounts.has(validName)) {
        throw new AccountExistsError(`Account "${validName}" already exists`);
      }
      const createdAt = this.now();
      if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
        throw new AccountValidationError("now() must return a finite number");
      }
      const token = generateToken();
      const record: AccountRecord = {
        name: validName,
        roles: validRoles,
        disabled: false,
        createdAt,
        tokenHash: hashToken(token),
      };
      const next = this.cloneAccounts();
      next.set(validName, record);
      await this.persist(next);
      this.commit(next);
      return { account: toPublicAccount(record), token };
    });
  }

  verifyToken(token: string): PublicAccount | null {
    if (typeof token !== "string" || token.length === 0) return null;
    const owner = this.tokenOwners.get(hashToken(token));
    if (owner === undefined) return null;
    const record = this.accounts.get(owner);
    if (record === undefined || record.disabled) return null;
    return toPublicAccount(record);
  }

  getAccount(name: string): PublicAccount | null {
    if (typeof name !== "string") return null;
    const record = this.accounts.get(name);
    return record === undefined ? null : toPublicAccount(record);
  }

  listAccounts(): PublicAccount[] {
    return [...this.accounts.values()].map(toPublicAccount);
  }

  async rotateToken(name: string): Promise<CreatedAccount> {
    return this.enqueue(async () => {
      const existing = typeof name === "string" ? this.accounts.get(name) : undefined;
      if (existing === undefined) {
        throw new AccountNotFoundError(`Account "${String(name)}" not found`);
      }
      const token = generateToken();
      const record: AccountRecord = {
        name: existing.name,
        roles: [...existing.roles],
        disabled: existing.disabled,
        createdAt: existing.createdAt,
        tokenHash: hashToken(token),
      };
      const next = this.cloneAccounts();
      next.set(existing.name, record);
      await this.persist(next);
      this.commit(next);
      return { account: toPublicAccount(record), token };
    });
  }

  async setDisabled(name: string, disabled: boolean): Promise<PublicAccount> {
    if (typeof disabled !== "boolean") {
      throw new AccountValidationError("disabled must be a boolean");
    }
    return this.enqueue(async () => {
      const existing = typeof name === "string" ? this.accounts.get(name) : undefined;
      if (existing === undefined) {
        throw new AccountNotFoundError(`Account "${String(name)}" not found`);
      }
      const record: AccountRecord = {
        name: existing.name,
        roles: [...existing.roles],
        disabled,
        createdAt: existing.createdAt,
        tokenHash: existing.tokenHash,
      };
      const next = this.cloneAccounts();
      next.set(existing.name, record);
      await this.persist(next);
      this.commit(next);
      return toPublicAccount(record);
    });
  }

  async deleteAccount(name: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (typeof name !== "string" || !this.accounts.has(name)) return false;
      const next = this.cloneAccounts();
      next.delete(name);
      await this.persist(next);
      this.commit(next);
      return true;
    });
  }

  /** Wait for all currently queued mutations to settle. */
  async flush(): Promise<void> {
    await this.queue;
  }

  private cloneAccounts(): Map<string, AccountRecord> {
    const next = new Map<string, AccountRecord>();
    for (const [name, record] of this.accounts) {
      next.set(name, { ...record, roles: [...record.roles] });
    }
    return next;
  }

  private commit(records: Map<string, AccountRecord>): void {
    const owners = new Map<string, string>();
    for (const record of records.values()) {
      owners.set(record.tokenHash, record.name);
    }
    this.accounts = records;
    this.tokenOwners = owners;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    // Keep the queue alive after a failed mutation so later operations run.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(records: Map<string, AccountRecord>): Promise<void> {
    const targetPath = this.filePath;
    if (targetPath === undefined) return;
    const dir = dirname(targetPath);
    const tempPath = join(
      dir,
      `.${basename(targetPath)}.${process.pid}.${(tempFileCounter += 1)}.tmp`,
    );
    const document: AccountFileDocument = {
      version: ACCOUNTS_FILE_VERSION,
      accounts: [...records.values()].map((record) => ({
        name: record.name,
        roles: [...record.roles],
        disabled: record.disabled,
        createdAt: record.createdAt,
        tokenHash: record.tokenHash,
      })),
    };
    let handle: FileHandle | undefined;
    try {
      const json = JSON.stringify(document, null, 2);
      await mkdir(dir, { recursive: true });
      handle = await open(tempPath, "w", 0o600);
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
          // best effort
        }
      }
      try {
        await unlink(tempPath);
      } catch {
        // temp file may not exist
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `AccountService: failed to save accounts to "${targetPath}": ${reason}`,
        { cause: error },
      );
    }
  }
}

/**
 * Build an Authenticator backed by AccountService. A valid, enabled account
 * token overrides participantKey with the account name; tokens are never
 * logged by this helper.
 */
export function createAccountAuthenticator(service: AccountService): Authenticator {
  if (
    service === null ||
    typeof service !== "object" ||
    typeof (service as AccountService).verifyToken !== "function"
  ) {
    throw new Error("createAccountAuthenticator: service must be an AccountService");
  }
  return (request) => {
    if (typeof request.token !== "string" || request.token.length === 0) {
      return { ok: false, reason: "unauthorized" };
    }
    const account = service.verifyToken(request.token);
    if (account === null) {
      return { ok: false, reason: "unauthorized" };
    }
    return { ok: true, participantKey: account.name, roles: [...account.roles] };
  };
}
