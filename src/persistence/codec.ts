/**
 * Versioned storage container and compression codec for world snapshots.
 *
 * Stored snapshots are wrapped in a JSON container envelope:
 *
 *   {
 *     "format": "persistent-world-snapshot-container",
 *     "version": 1,
 *     "compression": "gzip" | "none",
 *     "payloadEncoding": "base64" | "utf8",
 *     "snapshotFormat": "persistent-world-snapshot",
 *     "snapshotVersion": 2,
 *     "worldId": "demo",
 *     "gameId": "demo",
 *     "payload": "<base64 gzip bytes | snapshot JSON string>"
 *   }
 *
 * The snapshot document itself is deterministic plain JSON; the container has
 * no timestamps or random metadata. `gzip` is the default compression (zlib
 * async gzip, base64 wrapped for JSON-safe file/TEXT storage). Legacy raw
 * snapshot JSON written by earlier versions is auto-detected and migrated on
 * load. Corrupt containers, invalid base64/gzip payloads, metadata mismatches,
 * unknown container versions and unknown/newer snapshot versions fail fast
 * with `SnapshotValidationError` / `SnapshotMigrationError`.
 */
import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import { migrateSnapshotDocument } from "./migrations.js";
import { validateSnapshot } from "./snapshot.js";
import {
  SNAPSHOT_FORMAT,
  SnapshotValidationError,
  type SnapshotLoadOptions,
  type WorldSnapshot,
} from "./types.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const SNAPSHOT_CONTAINER_FORMAT = "persistent-world-snapshot-container" as const;
export const SNAPSHOT_CONTAINER_VERSION = 1 as const;

export type SnapshotCompression = "gzip" | "none";
export const DEFAULT_SNAPSHOT_COMPRESSION: SnapshotCompression = "gzip";

export interface SnapshotContainerV1 {
  format: typeof SNAPSHOT_CONTAINER_FORMAT;
  version: typeof SNAPSHOT_CONTAINER_VERSION;
  compression: SnapshotCompression;
  payloadEncoding: "base64" | "utf8";
  snapshotFormat: typeof SNAPSHOT_FORMAT;
  snapshotVersion: number;
  worldId: string;
  gameId: string;
  payload: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/**
 * Resolve compression from an explicit option or the SNAPSHOT_COMPRESSION env
 * var (read at store construction; `.env` is loaded before stores are created).
 * Empty/absent env defaults to gzip. Invalid values throw.
 */
export function resolveSnapshotCompression(
  explicit: SnapshotCompression | undefined,
  label = "snapshot compression",
): SnapshotCompression {
  if (explicit !== undefined) {
    if (explicit === "gzip" || explicit === "none") return explicit;
    throw new Error(
      `Invalid ${label}: ${describeValue(explicit)} (expected "gzip" or "none")`,
    );
  }
  const raw = process.env.SNAPSHOT_COMPRESSION;
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_SNAPSHOT_COMPRESSION;
  const normalized = raw.trim();
  if (normalized === "gzip" || normalized === "none") return normalized;
  throw new Error(
    `Invalid SNAPSHOT_COMPRESSION=${JSON.stringify(raw)} (expected "gzip" or "none")`,
  );
}

/** Encode a validated snapshot into the versioned storage container text. */
export async function encodeSnapshotStorage(
  snapshot: WorldSnapshot,
  compression: SnapshotCompression = DEFAULT_SNAPSHOT_COMPRESSION,
): Promise<string> {
  const resolved = resolveSnapshotCompression(compression);
  const snapshotJson = JSON.stringify(snapshot);
  let container: SnapshotContainerV1;
  if (resolved === "gzip") {
    const compressed = await gzipAsync(Buffer.from(snapshotJson, "utf8"));
    container = {
      format: SNAPSHOT_CONTAINER_FORMAT,
      version: SNAPSHOT_CONTAINER_VERSION,
      compression: "gzip",
      payloadEncoding: "base64",
      snapshotFormat: SNAPSHOT_FORMAT,
      snapshotVersion: snapshot.version,
      worldId: snapshot.worldId,
      gameId: snapshot.gameId,
      payload: compressed.toString("base64"),
    };
  } else {
    container = {
      format: SNAPSHOT_CONTAINER_FORMAT,
      version: SNAPSHOT_CONTAINER_VERSION,
      compression: "none",
      payloadEncoding: "utf8",
      snapshotFormat: SNAPSHOT_FORMAT,
      snapshotVersion: snapshot.version,
      worldId: snapshot.worldId,
      gameId: snapshot.gameId,
      payload: snapshotJson,
    };
  }
  return JSON.stringify(container);
}

export interface DecodeSnapshotOptions extends SnapshotLoadOptions {
  /** Diagnostic prefix included in thrown errors (file path, DB label, ...). */
  source?: string;
}

export class SnapshotContainerError extends SnapshotValidationError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SnapshotContainerError";
  }
}

function withSource(source: string | undefined, message: string): string {
  return source === undefined || source.length === 0 ? message : `${source}: ${message}`;
}

function wrapError(error: unknown, source: string | undefined): unknown {
  if (source === undefined || source.length === 0) return error;
  if (error instanceof SnapshotValidationError) {
    const Constructor = error.constructor as new (
      message: string,
      options?: ErrorOptions,
    ) => SnapshotValidationError;
    try {
      return new Constructor(withSource(source, error.message), { cause: error });
    } catch {
      return new SnapshotValidationError(withSource(source, error.message), { cause: error });
    }
  }
  return error;
}

function containerFail(
  source: string | undefined,
  message: string,
  options?: ErrorOptions,
): never {
  throw new SnapshotContainerError(withSource(source, message), options);
}

async function parseJson(text: string, source: string | undefined): Promise<unknown> {
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SnapshotContainerError(
      withSource(source, `corrupt snapshot JSON: ${reason}`),
      { cause: error },
    );
  }
}

function validateContainerEnvelope(
  raw: Record<string, unknown>,
  source: string | undefined,
): SnapshotContainerV1 {
  if (raw.format !== SNAPSHOT_CONTAINER_FORMAT) {
    containerFail(source, `invalid snapshot container format ${describeValue(raw.format)}`);
  }
  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    containerFail(
      source,
      `snapshot container version must be an integer, got ${describeValue(version)}`,
    );
  }
  if (version !== SNAPSHOT_CONTAINER_VERSION) {
    throw new SnapshotContainerError(
      withSource(
        source,
        `unsupported snapshot container version ${version} (expected ${SNAPSHOT_CONTAINER_VERSION})`,
      ),
    );
  }
  const compression = raw.compression;
  if (compression !== "gzip" && compression !== "none") {
    containerFail(source, `invalid snapshot container compression ${describeValue(compression)}`);
  }
  const expectedEncoding = compression === "gzip" ? "base64" : "utf8";
  if (raw.payloadEncoding !== expectedEncoding) {
    containerFail(
      source,
      `invalid snapshot container payloadEncoding ${describeValue(raw.payloadEncoding)} ` +
        `for compression "${compression}" (expected ${JSON.stringify(expectedEncoding)})`,
    );
  }
  if (raw.snapshotFormat !== SNAPSHOT_FORMAT) {
    containerFail(
      source,
      `snapshot container snapshotFormat mismatch: expected ${JSON.stringify(SNAPSHOT_FORMAT)}, ` +
        `got ${describeValue(raw.snapshotFormat)}`,
    );
  }
  const snapshotVersion = raw.snapshotVersion;
  if (
    typeof snapshotVersion !== "number" ||
    !Number.isInteger(snapshotVersion) ||
    snapshotVersion < 1
  ) {
    containerFail(
      source,
      `invalid snapshot container snapshotVersion ${describeValue(snapshotVersion)}`,
    );
  }
  if (typeof raw.worldId !== "string" || raw.worldId.length === 0) {
    containerFail(source, `invalid snapshot container worldId ${describeValue(raw.worldId)}`);
  }
  if (typeof raw.gameId !== "string" || raw.gameId.length === 0) {
    containerFail(source, `invalid snapshot container gameId ${describeValue(raw.gameId)}`);
  }
  if (typeof raw.payload !== "string") {
    containerFail(source, "snapshot container payload must be a string");
  }
  return raw as unknown as SnapshotContainerV1;
}

async function decodePayloadDocument(
  container: SnapshotContainerV1,
  source: string | undefined,
): Promise<unknown> {
  let jsonText: string;
  if (container.compression === "gzip") {
    let compressed: Buffer;
    try {
      compressed = Buffer.from(container.payload, "base64");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      containerFail(source, `corrupt base64 snapshot payload: ${reason}`, { cause: error });
    }
    let uncompressed: Buffer;
    try {
      uncompressed = await gunzipAsync(compressed);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SnapshotContainerError(
        withSource(source, `corrupt gzip snapshot payload: ${reason}`),
        { cause: error },
      );
    }
    jsonText = uncompressed.toString("utf8");
  } else {
    jsonText = container.payload;
  }
  return parseJson(jsonText, source);
}

/**
 * Decode stored snapshot text (current container or legacy raw snapshot JSON),
 * run sequential version migrations, then validate against the current schema.
 */
export async function decodeSnapshotStorage(
  text: string,
  options: DecodeSnapshotOptions = {},
): Promise<WorldSnapshot> {
  const source = options.source;
  const parsed = await parseJson(text, source);

  let document: unknown = parsed;
  if (isPlainObject(parsed) && parsed.format === SNAPSHOT_CONTAINER_FORMAT) {
    const container = validateContainerEnvelope(parsed, source);
    const payload = await decodePayloadDocument(container, source);
    if (!isPlainObject(payload)) {
      containerFail(source, "snapshot container payload is not a snapshot object");
    }
    if (payload.format !== container.snapshotFormat) {
      containerFail(
        source,
        `snapshot container metadata mismatch: snapshotFormat expected ` +
          `${JSON.stringify(container.snapshotFormat)}, got ${describeValue(payload.format)}`,
      );
    }
    if (payload.version !== container.snapshotVersion) {
      containerFail(
        source,
        `snapshot container metadata mismatch: snapshotVersion expected ` +
          `${container.snapshotVersion}, got ${describeValue(payload.version)}`,
      );
    }
    if (payload.worldId !== container.worldId) {
      containerFail(
        source,
        `snapshot container metadata mismatch: worldId expected ` +
          `${JSON.stringify(container.worldId)}, got ${describeValue(payload.worldId)}`,
      );
    }
    if (payload.gameId !== container.gameId) {
      containerFail(
        source,
        `snapshot container metadata mismatch: gameId expected ` +
          `${JSON.stringify(container.gameId)}, got ${describeValue(payload.gameId)}`,
      );
    }
    document = payload;
  }

  try {
    const migrated = migrateSnapshotDocument(document);
    return validateSnapshot(migrated, options);
  } catch (error) {
    throw wrapError(error, source);
  }
}
