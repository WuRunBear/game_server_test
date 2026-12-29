/**
 * Lightweight structured audit log for security and operations actions.
 *
 * Every entry is emitted to a structured logger with scope "audit" (and an
 * optional extra sink) while the most recent entries are retained in a bounded
 * in-memory ring buffer for ops inspection. Secrets are redacted defensively;
 * callers must still avoid passing tokens/passwords/Authorization headers.
 */
import { createLogger, type Logger } from "./logger.js";

export const DEFAULT_AUDIT_CAPACITY = 200;
const MAX_SANITIZE_DEPTH = 5;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 100;
const MAX_STRING_LENGTH = 2048;
const REDACTED = "[redacted]";

export type AuditOutcome = "success" | "failure" | "error";

export interface AuditEntry {
  readonly id: number;
  readonly timestamp: number;
  readonly actor: string;
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly target?: string;
  readonly worldId?: string;
  readonly details?: Record<string, unknown>;
}

export interface AuditInput {
  actor?: string;
  action: string;
  outcome: AuditOutcome;
  target?: string;
  worldId?: string;
  details?: Record<string, unknown>;
}

export interface AuditLogOptions {
  /** Maximum retained in-memory entries (default 200; positive integer). */
  capacity?: number;
  /** Wall-clock timestamp source (default Date.now). */
  now?: () => number;
  /** Structured logger; defaults to createLogger("audit"). */
  logger?: Logger;
  /** Optional additional sink invoked after logging each entry. */
  sink?: (entry: AuditEntry) => void;
}

const SENSITIVE_KEY_PATTERN =
  /token|password|passwd|secret|authorization|credential|cookie|api[_-]?key|ticket/i;

const BEARER_PATTERN = /\bBearer\s+[^\s,;]+/gi;

function redactString(value: string): string {
  const redacted = value.replace(BEARER_PATTERN, "Bearer [redacted]");
  if (redacted.length <= MAX_STRING_LENGTH) return redacted;
  return `${redacted.slice(0, MAX_STRING_LENGTH)}…[truncated]`;
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") return redactString(value as string);
  if (type === "boolean") return value;
  if (type === "number") return Number.isFinite(value as number) ? value : null;
  if (type === "bigint") return redactString(String(value));
  if (type === "undefined" || type === "function" || type === "symbol") return undefined;
  if (depth >= MAX_SANITIZE_DEPTH) return "[depth-limit]";

  if (Array.isArray(value)) {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const result: unknown[] = [];
    const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
    for (let index = 0; index < limit; index += 1) {
      const item = sanitizeValue(value[index], depth + 1, seen);
      result.push(item === undefined ? null : item);
    }
    if (value.length > limit) result.push(`[+${value.length - limit} more]`);
    seen.delete(value);
    return result;
  }

  if (type === "object") {
    const object = value as Record<string, unknown>;
    if (seen.has(object)) return "[circular]";
    seen.add(object);
    const result: Record<string, unknown> = {};
    const keys = Object.keys(object);
    const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
    for (let index = 0; index < limit; index += 1) {
      const key = keys[index]!;
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = REDACTED;
        continue;
      }
      const sanitized = sanitizeValue(object[key], depth + 1, seen);
      if (sanitized !== undefined) result[key] = sanitized;
    }
    if (keys.length > limit) result["[truncatedKeys]"] = keys.length - limit;
    seen.delete(object);
    return result;
  }

  return redactString(String(value));
}

/** Deep-sanitize arbitrary details: redact sensitive keys/Bearer values and cap size. */
export function sanitizeAuditDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (details === undefined) return undefined;
  const sanitized = sanitizeValue(details, 0, new WeakSet<object>());
  if (sanitized === null || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return undefined;
  }
  return sanitized as Record<string, unknown>;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function assertNonEmptyString(label: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`AuditLog: ${label} must be a non-empty string`);
  }
  return value;
}

export function isAuditLogLike(value: unknown): value is AuditLog {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as AuditLog).record === "function" &&
    typeof (value as AuditLog).recent === "function"
  );
}

export class AuditLog {
  readonly capacity: number;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly sink: ((entry: AuditEntry) => void) | undefined;
  private readonly buffer: Array<AuditEntry | undefined>;
  private writeIndex = 0;
  private count = 0;
  private nextId = 1;
  private totalRecorded = 0;

  constructor(options: AuditLogOptions = {}) {
    if (options === null || typeof options !== "object") {
      throw new Error("AuditLog: options must be an object");
    }
    const capacity = options.capacity ?? DEFAULT_AUDIT_CAPACITY;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`AuditLog: capacity must be a positive integer, got ${String(capacity)}`);
    }
    const now = options.now ?? Date.now;
    if (typeof now !== "function") {
      throw new Error("AuditLog: now must be a function");
    }
    if (options.logger !== undefined && typeof options.logger !== "object") {
      throw new Error("AuditLog: logger must be a Logger");
    }
    if (options.sink !== undefined && typeof options.sink !== "function") {
      throw new Error("AuditLog: sink must be a function");
    }
    this.capacity = capacity;
    this.now = now;
    this.logger = options.logger ?? createLogger("audit");
    this.sink = options.sink;
    this.buffer = new Array<AuditEntry | undefined>(capacity);
  }

  /** Number of entries currently retained. */
  get size(): number {
    return this.count;
  }

  /** Total entries ever recorded (including evicted ones). */
  get total(): number {
    return this.totalRecorded;
  }

  /** Record an audit entry, emit it to the logger/sink and retain it in memory. */
  record(input: AuditInput): AuditEntry {
    if (input === null || typeof input !== "object") {
      throw new Error("AuditLog: entry must be an object");
    }
    const action = assertNonEmptyString("action", input.action);
    if (input.outcome !== "success" && input.outcome !== "failure" && input.outcome !== "error") {
      throw new Error(`AuditLog: outcome must be success, failure or error, got ${String(input.outcome)}`);
    }
    const rawActor = input.actor === undefined ? "system" : input.actor;
    const actor = redactString(assertNonEmptyString("actor", rawActor));
    if (input.target !== undefined && typeof input.target !== "string") {
      throw new Error("AuditLog: target must be a string when provided");
    }
    if (input.worldId !== undefined && typeof input.worldId !== "string") {
      throw new Error("AuditLog: worldId must be a string when provided");
    }
    if (
      input.details !== undefined &&
      (typeof input.details !== "object" || input.details === null || Array.isArray(input.details))
    ) {
      throw new Error("AuditLog: details must be a plain object when provided");
    }
    const rawTimestamp = this.now();
    if (typeof rawTimestamp !== "number" || !Number.isFinite(rawTimestamp)) {
      throw new Error(`AuditLog: now() must return a finite number, got ${String(rawTimestamp)}`);
    }
    const details = sanitizeAuditDetails(input.details);
    const entry: AuditEntry = deepFreeze({
      id: this.nextId,
      timestamp: rawTimestamp,
      actor,
      action,
      outcome: input.outcome,
      ...(input.target !== undefined ? { target: redactString(input.target) } : {}),
      ...(input.worldId !== undefined ? { worldId: redactString(input.worldId) } : {}),
      ...(details !== undefined ? { details } : {}),
    });
    this.nextId += 1;
    this.totalRecorded += 1;

    this.buffer[this.writeIndex] = entry;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) this.count += 1;

    const fields: Record<string, unknown> = { ...entry };
    if (entry.outcome === "error") this.logger.error(action, fields);
    else if (entry.outcome === "failure") this.logger.warn(action, fields);
    else this.logger.info(action, fields);

    if (this.sink !== undefined) {
      try {
        this.sink(entry);
      } catch (error) {
        this.logger.error("audit sink failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return entry;
  }

  /** Retained entries, newest first; limited to `limit` when supplied. */
  recent(limit?: number): AuditEntry[] {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error(`AuditLog.recent: limit must be a positive integer, got ${String(limit)}`);
    }
    const take = limit === undefined ? this.count : Math.min(limit, this.count);
    const entries: AuditEntry[] = [];
    for (let offset = 0; offset < take; offset += 1) {
      const index = (this.writeIndex - 1 - offset + this.capacity * 2) % this.capacity;
      const entry = this.buffer[index];
      if (entry === undefined) break;
      entries.push(entry);
    }
    return entries;
  }
}
