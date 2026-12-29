/**
 * Cross-world participant transfer primitives.
 *
 * A transfer moves one participant's owned entity state from a source world to
 * a destination world (same game definition). The destination validates and
 * imports the entity, issues a random one-time ticket (only its SHA-256 hash is
 * stored), and returns it to the source over a trusted handoff channel. The
 * source delivers the ticket to the connected participant in a `transfer` event,
 * cleans up the source session/entity, and closes the source connection. The
 * participant reconnects to the destination with `hello.transferTicket`.
 *
 * No raw ticket is ever logged or audited; audit records only carry a short
 * fingerprint derived from the ticket hash.
 */
import { createHash, randomBytes } from "node:crypto";
import type { EntityId } from "../core/types.js";
import type { World } from "../core/world.js";
import { TRANSFER_TICKET_MAX_LENGTH } from "../protocol/messages.js";

export const TRANSFER_PAYLOAD_VERSION = 1 as const;
export const DEFAULT_TRANSFER_TICKET_TTL_TICKS = 1200;
export const DEFAULT_MAX_TRANSFER_TICKETS = 1024;
export const DEFAULT_TRANSFER_HTTP_TIMEOUT_MS = 5000;
export const TRANSFER_CLOSE_CODE = 4002;
export const TRANSFER_CLOSE_REASON = "transferred";
export const TRANSFER_TICKET_BYTES = 32;
export const TRANSFER_FINGERPRINT_LENGTH = 16;

export type TransferErrorCode =
  | "invalid_payload"
  | "unknown_world"
  | "same_world"
  | "participant_not_found"
  | "destination_conflict"
  | "incompatible_game"
  | "incompatible_components"
  | "transfer_invalid"
  | "transfer_expired"
  | "transfer_capacity"
  | "transfer_in_progress"
  | "target_unavailable"
  | "invalid_response"
  | "source_changed"
  | "not_configured";

export class TransferError extends Error {
  readonly code: TransferErrorCode;

  constructor(code: TransferErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransferError";
    this.code = code;
  }
}

export interface TransferTransform {
  x: number;
  y: number;
  space: string;
}

export interface TransferEntityState {
  kind: string;
  ownerKey: string;
  transform?: TransferTransform;
  components: Record<string, unknown>;
}

export interface ParticipantTransferPayload {
  version: typeof TRANSFER_PAYLOAD_VERSION;
  sourceWorldId: string;
  targetWorldId: string;
  gameId: string;
  participantKey: string;
  /** Owned entity state, or null when the participant had no owned entity. */
  entity: TransferEntityState | null;
}

export interface TransferHandoffOptions {
  /** Destination-world tick TTL override for the issued ticket. */
  ttlTicks?: number;
}

export interface TransferAcceptance {
  ticket: string;
  expiresAtTick: number;
  /** Compensating rollback used when the source changes during an async handoff. */
  rollback?: () => unknown;
}

export type TransferHandoff = (
  payload: ParticipantTransferPayload,
  options?: TransferHandoffOptions,
) => Promise<TransferAcceptance> | TransferAcceptance;

export interface TransferTarget {
  handoff: TransferHandoff;
  /** Optional client-facing endpoint hint copied into the transfer event. */
  endpoint?: string;
}

export type TransferTargetResolver = (targetWorldId: string) => TransferTarget | undefined;

export interface ParticipantTransferRequestOptions {
  /** Destination-world tick TTL override for the issued ticket. */
  ttlTicks?: number;
  endpoint?: string;
}

export interface ParticipantTransferServerOptions extends ParticipantTransferRequestOptions {
  /** WebSocket close code used on the source connection after the event is queued (default 4002). */
  closeCode?: number;
  /** WebSocket close reason used on the source connection (default "transferred"). */
  closeReason?: string;
}

export interface ParticipantTransferImportResult {
  /** Newly created destination entity id, or null when no entity was transferred. */
  entityId: EntityId | null;
  /** Raw one-time ticket (returned to the source handoff only; never logged). */
  ticket: string;
  expiresAtTick: number;
  fingerprint: string;
  /** Remove the imported entity and invalidate the ticket if still unused. */
  rollback(): boolean;
}

export interface TransferReceipt {
  sourceWorldId: string;
  targetWorldId: string;
  participantKey: string;
  /** Raw one-time ticket (returned programmatically only; never logged/audited). */
  ticket: string;
  /** Short hash fingerprint safe for logs/audit. */
  ticketFingerprint: string;
  expiresAtTick: number;
  endpoint?: string;
  /** True when an active source session received the `transfer` event. */
  delivered: boolean;
  entityTransferred: boolean;
}

export interface TransferTicketRecord {
  readonly hash: string;
  readonly participantKey: string;
  readonly entityId: EntityId | null;
  readonly createdAtTick: number;
  readonly expiresAtTick: number;
  readonly sourceWorldId?: string;
}

export interface IssuedTransferTicket {
  ticket: string;
  hash: string;
  fingerprint: string;
  expiresAtTick: number;
}

export type TransferTicketLookup =
  | {
      ok: true;
      hash: string;
      fingerprint: string;
      record: TransferTicketRecord;
    }
  | {
      ok: false;
      reason: "invalid" | "expired";
      fingerprint?: string;
    };

const PARTICIPANT_KEY_MAX = 128;
const WORLD_ID_MAX = 64;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function setRecordEntry(record: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== "__proto__") {
    record[key] = value;
    return;
  }
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new TransferError("invalid_payload", `${label}: unexpected field "${key}"`);
    }
  }
}

function cloneJsonValue(value: unknown, label: string): unknown {
  if (value === undefined) {
    throw new TransferError("invalid_payload", `${label} is not JSON-serializable (got undefined)`);
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TransferError("invalid_payload", `${label} is not JSON-serializable: ${reason}`);
  }
  if (json === undefined) {
    throw new TransferError("invalid_payload", `${label} is not JSON-serializable (unsupported value)`);
  }
  return JSON.parse(json) as unknown;
}

export function isValidParticipantKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= PARTICIPANT_KEY_MAX &&
    !CONTROL_CHAR_PATTERN.test(value)
  );
}

function normalizeWorldId(value: unknown, label: string): string {
  if (!isNonEmptyString(value) || value.length > WORLD_ID_MAX || CONTROL_CHAR_PATTERN.test(value)) {
    throw new TransferError("invalid_payload", `${label} must be a non-empty world id`);
  }
  return value;
}

export function validateTransferPayload(raw: unknown): ParticipantTransferPayload {
  if (!isPlainObject(raw)) {
    throw new TransferError("invalid_payload", "transfer payload must be an object");
  }
  assertKnownKeys(
    raw,
    ["version", "sourceWorldId", "targetWorldId", "gameId", "participantKey", "entity"],
    "transfer payload",
  );
  if (raw.version !== TRANSFER_PAYLOAD_VERSION) {
    throw new TransferError(
      "invalid_payload",
      `unsupported transfer payload version ${String(raw.version)}`,
    );
  }
  const sourceWorldId = normalizeWorldId(raw.sourceWorldId, "sourceWorldId");
  const targetWorldId = normalizeWorldId(raw.targetWorldId, "targetWorldId");
  if (!isNonEmptyString(raw.gameId) || raw.gameId.length > 128 || CONTROL_CHAR_PATTERN.test(raw.gameId)) {
    throw new TransferError("invalid_payload", "gameId must be a non-empty string");
  }
  const gameId = raw.gameId;
  if (!isValidParticipantKey(raw.participantKey)) {
    throw new TransferError("invalid_payload", "participantKey is invalid");
  }
  const participantKey = raw.participantKey;
  if (!("entity" in raw)) {
    throw new TransferError("invalid_payload", "transfer payload must include entity (object or null)");
  }

  let entity: TransferEntityState | null = null;
  if (raw.entity !== null) {
    const rawEntity = raw.entity;
    if (!isPlainObject(rawEntity)) {
      throw new TransferError("invalid_payload", "transfer entity must be an object or null");
    }
    assertKnownKeys(rawEntity, ["kind", "ownerKey", "transform", "components"], "transfer entity");
    if (!isNonEmptyString(rawEntity.kind)) {
      throw new TransferError("invalid_payload", "transfer entity kind must be a non-empty string");
    }
    if (rawEntity.ownerKey !== participantKey) {
      throw new TransferError(
        "invalid_payload",
        "transfer entity ownerKey must equal the transferred participantKey",
      );
    }
    let transform: TransferTransform | undefined;
    if (rawEntity.transform !== undefined) {
      const rawTransform = rawEntity.transform;
      if (!isPlainObject(rawTransform)) {
        throw new TransferError("invalid_payload", "transfer entity transform must be an object");
      }
      assertKnownKeys(rawTransform, ["x", "y", "space"], "transfer entity transform");
      if (
        typeof rawTransform.x !== "number" ||
        !Number.isFinite(rawTransform.x) ||
        typeof rawTransform.y !== "number" ||
        !Number.isFinite(rawTransform.y) ||
        !isNonEmptyString(rawTransform.space)
      ) {
        throw new TransferError("invalid_payload", "transfer entity transform is invalid");
      }
      transform = { x: rawTransform.x, y: rawTransform.y, space: rawTransform.space };
    }
    const rawComponents = rawEntity.components;
    if (!isPlainObject(rawComponents)) {
      throw new TransferError("invalid_payload", "transfer entity components must be an object");
    }
    const componentNames = Object.keys(rawComponents).sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const components: Record<string, unknown> = {};
    for (const name of componentNames) {
      if (name.length === 0) {
        throw new TransferError("invalid_payload", "component name must be non-empty");
      }
      setRecordEntry(
        components,
        name,
        cloneJsonValue(rawComponents[name], `transfer component "${name}"`),
      );
    }
    entity = {
      kind: rawEntity.kind,
      ownerKey: participantKey,
      ...(transform !== undefined ? { transform } : {}),
      components,
    };
  }

  return {
    version: TRANSFER_PAYLOAD_VERSION,
    sourceWorldId,
    targetWorldId,
    gameId,
    participantKey,
    entity,
  };
}

export interface ExportTransferPayloadOptions {
  world: World;
  gameId: string;
  sourceWorldId: string;
  targetWorldId: string;
  participantKey: string;
  entityId: EntityId | undefined;
}

/**
 * Build a detached plain-JSON transfer payload for one participant. Only
 * components with `persist !== false` are included (transient server state is
 * rebuilt by the destination). Component names are sorted deterministically.
 */
export function buildParticipantTransferPayload(
  options: ExportTransferPayloadOptions,
): ParticipantTransferPayload {
  const { world, gameId, sourceWorldId, targetWorldId, participantKey, entityId } = options;
  if (!isValidParticipantKey(participantKey)) {
    throw new TransferError("invalid_payload", "participantKey is invalid");
  }
  if (!isNonEmptyString(gameId)) {
    throw new TransferError("invalid_payload", "gameId must be a non-empty string");
  }
  if (!isNonEmptyString(sourceWorldId) || !isNonEmptyString(targetWorldId)) {
    throw new TransferError("invalid_payload", "source and target world ids must be non-empty");
  }

  let entity: TransferEntityState | null = null;
  if (entityId !== undefined) {
    const view = world.getEntityView(entityId);
    if (view === undefined) {
      throw new TransferError("participant_not_found", `source entity ${entityId} no longer exists`);
    }
    if (view.ownerKey !== participantKey) {
      throw new TransferError(
        "invalid_payload",
        `source entity ${entityId} is not owned by "${participantKey}"`,
      );
    }
    const collected: Array<[string, unknown]> = [];
    for (const pair of view.componentEntries) {
      const type = pair[0];
      if (type.persist === false) continue;
      collected.push([
        type.name,
        cloneJsonValue(pair[1], `source component "${type.name}"`),
      ]);
    }
    collected.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const components: Record<string, unknown> = {};
    for (const [name, value] of collected) {
      setRecordEntry(components, name, value);
    }
    const transform = view.transform;
    entity = {
      kind: view.kind,
      ownerKey: participantKey,
      ...(transform !== undefined
        ? { transform: { x: transform.x, y: transform.y, space: transform.space } }
        : {}),
      components,
    };
  }

  return {
    version: TRANSFER_PAYLOAD_VERSION,
    sourceWorldId,
    targetWorldId,
    gameId,
    participantKey,
    entity,
  };
}

export function hashTransferTicket(ticket: string): string {
  return createHash("sha256").update(ticket, "utf8").digest("hex");
}

export function transferFingerprintFromHash(hash: string): string {
  return hash.slice(0, TRANSFER_FINGERPRINT_LENGTH);
}

export function transferTicketFingerprint(ticket: string): string {
  return transferFingerprintFromHash(hashTransferTicket(ticket));
}

function isValidTicketString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= TRANSFER_TICKET_MAX_LENGTH &&
    !CONTROL_CHAR_PATTERN.test(value)
  );
}

export interface TransferTicketStoreOptions {
  /** Default TTL in destination ticks for issued tickets; positive integer. */
  ttlTicks?: number;
  /** Maximum outstanding tickets retained; positive integer. */
  maxTickets?: number;
}

/**
 * Bounded in-memory single-use transfer tickets keyed by ticket hash. Raw
 * ticket values are returned once on issue and never retained.
 */
export class TransferTicketStore {
  readonly ttlTicks: number;
  readonly maxTickets: number;
  private readonly records = new Map<string, TransferTicketRecord>();
  /** Bounded tombstones so expired tickets can be distinguished from invalid ones. */
  private readonly expired = new Set<string>();

  constructor(options: TransferTicketStoreOptions = {}) {
    const ttlTicks = options.ttlTicks ?? DEFAULT_TRANSFER_TICKET_TTL_TICKS;
    if (!Number.isInteger(ttlTicks) || ttlTicks < 1) {
      throw new TransferError(
        "invalid_payload",
        `transferTicketTtlTicks must be a positive integer, got ${String(ttlTicks)}`,
      );
    }
    const maxTickets = options.maxTickets ?? DEFAULT_MAX_TRANSFER_TICKETS;
    if (!Number.isInteger(maxTickets) || maxTickets < 1) {
      throw new TransferError(
        "invalid_payload",
        `maxTransferTickets must be a positive integer, got ${String(maxTickets)}`,
      );
    }
    this.ttlTicks = ttlTicks;
    this.maxTickets = maxTickets;
  }

  get size(): number {
    return this.records.size;
  }

  private markExpired(hash: string): void {
    this.expired.add(hash);
    while (this.expired.size > this.maxTickets) {
      const oldest = this.expired.values().next().value;
      if (oldest === undefined) break;
      this.expired.delete(oldest);
    }
  }

  /** Remove tickets whose expiry tick is strictly before currentTick. */
  purge(currentTick: number): number {
    let removed = 0;
    for (const [hash, record] of this.records) {
      if (currentTick > record.expiresAtTick) {
        this.records.delete(hash);
        this.markExpired(hash);
        removed += 1;
      }
    }
    return removed;
  }

  /** Fail before mutating world state when no ticket capacity is available. */
  ensureCapacity(currentTick: number): void {
    this.purge(currentTick);
    if (this.records.size >= this.maxTickets) {
      throw new TransferError(
        "transfer_capacity",
        "too many outstanding transfer tickets; retry later",
      );
    }
  }

  issue(options: {
    participantKey: string;
    entityId: EntityId | null;
    currentTick: number;
    ttlTicks?: number;
    sourceWorldId?: string;
  }): IssuedTransferTicket {
    const ttlTicks = options.ttlTicks ?? this.ttlTicks;
    if (!Number.isInteger(ttlTicks) || ttlTicks < 1) {
      throw new TransferError(
        "invalid_payload",
        `ttlTicks must be a positive integer, got ${String(ttlTicks)}`,
      );
    }
    const expiresAtTick = options.currentTick + ttlTicks;
    if (!Number.isSafeInteger(expiresAtTick)) {
      throw new TransferError("invalid_payload", "ticket expiry tick is out of range");
    }
    this.ensureCapacity(options.currentTick);
    let ticket: string;
    let hash: string;
    do {
      ticket = randomBytes(TRANSFER_TICKET_BYTES).toString("base64url");
      hash = hashTransferTicket(ticket);
    } while (this.records.has(hash));
    const record: TransferTicketRecord = {
      hash,
      participantKey: options.participantKey,
      entityId: options.entityId,
      createdAtTick: options.currentTick,
      expiresAtTick,
      ...(options.sourceWorldId !== undefined ? { sourceWorldId: options.sourceWorldId } : {}),
    };
    this.records.set(hash, record);
    return {
      ticket,
      hash,
      fingerprint: transferFingerprintFromHash(hash),
      expiresAtTick,
    };
  }

  lookup(ticket: string, currentTick: number): TransferTicketLookup {
    if (!isValidTicketString(ticket)) return { ok: false, reason: "invalid" };
    const hash = hashTransferTicket(ticket);
    const fingerprint = transferFingerprintFromHash(hash);
    const record = this.records.get(hash);
    if (record === undefined) {
      if (this.expired.has(hash)) return { ok: false, reason: "expired", fingerprint };
      return { ok: false, reason: "invalid" };
    }
    if (currentTick > record.expiresAtTick) {
      this.records.delete(hash);
      this.markExpired(hash);
      return { ok: false, reason: "expired", fingerprint };
    }
    return { ok: true, hash, fingerprint, record };
  }

  /** Remove and return the record for a hash (consume/abort). */
  take(hash: string): TransferTicketRecord | undefined {
    const record = this.records.get(hash);
    if (record === undefined) return undefined;
    this.records.delete(hash);
    return record;
  }
}

export interface HttpTransferClusterOptions {
  /** Map of target world id -> internal base URL (e.g. http://127.0.0.1:3201). */
  endpoints: Readonly<Record<string, string>>;
  /** Shared internal secret (sent as Bearer token to the destination handoff endpoint). */
  secret: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const TRANSFER_ERROR_CODES = new Set<string>([
  "invalid_payload",
  "unknown_world",
  "same_world",
  "participant_not_found",
  "destination_conflict",
  "incompatible_game",
  "incompatible_components",
  "transfer_invalid",
  "transfer_expired",
  "transfer_capacity",
  "transfer_in_progress",
  "target_unavailable",
  "invalid_response",
  "source_changed",
  "not_configured",
]);

function toTransferErrorCode(code: unknown): TransferErrorCode {
  if (typeof code === "string" && TRANSFER_ERROR_CODES.has(code)) {
    return code as TransferErrorCode;
  }
  return "target_unavailable";
}

/**
 * Build a resolver that hands transfers to remote shards via their internal
 * authenticated HTTP endpoint. Secrets and tickets are never logged.
 */
export function createHttpTransferResolver(
  options: HttpTransferClusterOptions,
): TransferTargetResolver {
  if (options === null || typeof options !== "object") {
    throw new TransferError("invalid_payload", "HTTP transfer cluster options must be an object");
  }
  if (!isPlainObject(options.endpoints)) {
    throw new TransferError("invalid_payload", "transfer endpoints must be an object");
  }
  if (!isNonEmptyString(options.secret)) {
    throw new TransferError("invalid_payload", "transfer internal secret must be non-empty");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TRANSFER_HTTP_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TransferError("invalid_payload", "transfer timeout must be a finite number > 0");
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new TransferError("invalid_payload", "fetch is not available for HTTP transfer handoff");
  }
  const endpoints = new Map<string, string>();
  for (const [worldId, rawBase] of Object.entries(options.endpoints)) {
    if (!isNonEmptyString(worldId)) {
      throw new TransferError("invalid_payload", "transfer endpoint world id must be non-empty");
    }
    if (!isNonEmptyString(rawBase)) {
      throw new TransferError(
        "invalid_payload",
        `transfer endpoint for world "${worldId}" must be a non-empty URL`,
      );
    }
    let url: URL;
    try {
      url = new URL(rawBase);
    } catch {
      throw new TransferError(
        "invalid_payload",
        `transfer endpoint for world "${worldId}" is not a valid URL`,
      );
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new TransferError(
        "invalid_payload",
        `transfer endpoint for world "${worldId}" must use http or https`,
      );
    }
    endpoints.set(worldId, rawBase.replace(/\/+$/, ""));
  }
  const secret = options.secret;
  const authHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${secret}`,
  };

  return (targetWorldId: string): TransferTarget | undefined => {
    const base = endpoints.get(targetWorldId);
    if (base === undefined) return undefined;
    const handoff: TransferHandoff = async (payload, handoffOptions) => {
      let response: Response;
      try {
        response = await fetchImpl(`${base}/internal/transfers/handoff`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            payload,
            ...(handoffOptions?.ttlTicks !== undefined ? { ttlTicks: handoffOptions.ttlTicks } : {}),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new TransferError(
          "target_unavailable",
          `transfer target "${targetWorldId}" is unavailable`,
          { cause: error },
        );
      }
      let bodyText: string;
      try {
        bodyText = await response.text();
      } catch (error) {
        throw new TransferError(
          "target_unavailable",
          `transfer target "${targetWorldId}" response could not be read`,
          { cause: error },
        );
      }
      let body: unknown;
      try {
        body = bodyText.length > 0 ? JSON.parse(bodyText) : null;
      } catch {
        body = null;
      }
      if (!response.ok) {
        const errorBody = isPlainObject(body) ? body : {};
        const code = toTransferErrorCode(errorBody.error);
        const message =
          typeof errorBody.message === "string" && errorBody.message.length > 0
            ? errorBody.message
            : `transfer target "${targetWorldId}" rejected the transfer (HTTP ${response.status})`;
        throw new TransferError(code, message);
      }
      if (!isPlainObject(body)) {
        throw new TransferError(
          "invalid_response",
          `transfer target "${targetWorldId}" returned an invalid response`,
        );
      }
      const ticket = body.ticket;
      const expiresAtTick = body.expiresAtTick;
      if (
        !isValidTicketString(ticket) ||
        typeof expiresAtTick !== "number" ||
        !Number.isInteger(expiresAtTick) ||
        expiresAtTick < 0
      ) {
        throw new TransferError(
          "invalid_response",
          `transfer target "${targetWorldId}" returned an invalid ticket`,
        );
      }
      return {
        ticket,
        expiresAtTick,
        rollback: async () => {
          try {
            await fetchImpl(`${base}/internal/transfers/abort`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({ worldId: payload.targetWorldId, ticket }),
              signal: AbortSignal.timeout(timeoutMs),
            });
          } catch {
            // Best-effort compensation; the destination ticket still expires.
          }
        },
      };
    };
    return { handoff };
  };
}
