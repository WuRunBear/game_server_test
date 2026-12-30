/**
 * Optional binary wire codec (protocol v2 additive encoding).
 *
 * This module is intentionally self-contained (one type-only import for the
 * wire message types) so the SDK generator can emit it verbatim as
 * `sdk/ts/binary.ts` with the import path rewritten to `./protocol.js`. It
 * uses only standard Uint8Array / DataView / TextEncoder / TextDecoder APIs,
 * so it runs in Node and browsers.
 *
 * Frame layout (all integers little-endian / LEB128):
 *   0x50 0x57            magic "PW"
 *   0x01                 binary format version
 *   typeId               message type id (client 0x01..0x03, server 0x81..0x86)
 *   ...payload
 *
 * Strings use a per-frame string table: first occurrence is a literal
 * (tag 0x05 + uvarint UTF-8 byte length + bytes) and repeated occurrences are
 * references (tag 0x06 + uvarint table index). Object keys use the same string
 * encoding. Generic JSON values are tagged:
 *   0x00 null, 0x01 false, 0x02 true,
 *   0x10..0x3F immediate integer 0..47, 0x40..0x5F immediate integer -1..-32,
 *   0x03 zigzag-varint integer, 0x04 IEEE-754 float64 (8 bytes LE),
 *   0x05/0x06 string, 0x08 object, 0x07 array.
 *
 * Decoding is strict and bounded: bad magic/version/type, truncated input,
 * trailing bytes, non-canonical or overflowing varints, invalid UTF-8,
 * out-of-range string refs, invalid flags/tags, non-finite floats, excessive
 * nesting depth and oversized declared counts return `{ok:false, error}` (they
 * never throw or allocate unbounded memory).
 */
import type { ClientMessage, ServerMessage, WireEntity } from "./messages.js";

export const BINARY_MAGIC_0 = 0x50; // "P"
export const BINARY_MAGIC_1 = 0x57; // "W"
export const BINARY_FORMAT_VERSION = 1;

const CLIENT_HELLO = 0x01;
const CLIENT_COMMAND = 0x02;
const CLIENT_PING = 0x03;

const SERVER_WELCOME = 0x81;
const SERVER_REJECT = 0x82;
const SERVER_STATE = 0x83;
const SERVER_COMMAND_RESULT = 0x84;
const SERVER_PONG = 0x85;
const SERVER_ERROR = 0x86;

const TAG_NULL = 0x00;
const TAG_FALSE = 0x01;
const TAG_TRUE = 0x02;
const TAG_INT = 0x03;
const TAG_FLOAT = 0x04;
const TAG_STRING = 0x05;
const TAG_STRING_REF = 0x06;
const TAG_ARRAY = 0x07;
const TAG_OBJECT = 0x08;

const MAX_VALUE_DEPTH = 64;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const ZIGZAG_MAX = Math.floor(MAX_SAFE / 2);

export interface BinaryParseSuccess<T> {
  ok: true;
  value: T;
}
export interface BinaryParseFailure {
  ok: false;
  error: string;
}
export type BinaryParseResult<T> = BinaryParseSuccess<T> | BinaryParseFailure;

class BinaryDecodeError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(detail);
    this.detail = detail;
  }
}

function fail(detail: string): never {
  throw new BinaryDecodeError(detail);
}

function invalidBinary(error: unknown): string {
  if (error instanceof BinaryDecodeError) return `invalid_binary: ${error.detail}`;
  if (error instanceof Error) return `invalid_binary: ${error.message}`;
  return "invalid_binary: decode failed";
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;
  private readonly strings = new Map<string, number>();
  private readonly stringList: string[] = [];

  constructor() {
    this.buf = new Uint8Array(256);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < needed) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  u8(value: number): void {
    this.ensure(1);
    this.buf[this.pos] = value & 0xff;
    this.pos += 1;
  }

  rawBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  f64(value: number): void {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error("binary: non-finite number");
    }
    this.ensure(8);
    this.view.setFloat64(this.pos, value, true);
    this.pos += 8;
  }

  uvarint(value: number): void {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_SAFE) {
      throw new Error(`binary: uvarint value out of range: ${String(value)}`);
    }
    let n = value;
    while (n >= 0x80) {
      this.u8((n % 128) | 0x80);
      n = Math.floor(n / 128);
    }
    this.u8(n);
  }

  string(value: string): void {
    if (typeof value !== "string") {
      throw new Error("binary: string expected");
    }
    const existing = this.strings.get(value);
    if (existing !== undefined) {
      this.u8(TAG_STRING_REF);
      this.uvarint(existing);
      return;
    }
    const encoded = textEncoder.encode(value);
    this.strings.set(value, this.stringList.length);
    this.stringList.push(value);
    this.u8(TAG_STRING);
    this.uvarint(encoded.length);
    this.rawBytes(encoded);
  }

  number(value: unknown): void {
    if (typeof value !== "number") {
      throw new Error("binary: number expected");
    }
    if (!Number.isFinite(value)) {
      throw new Error("binary: non-finite number");
    }
    const normalized = value === 0 ? 0 : value;
    if (Number.isInteger(normalized)) {
      if (normalized >= 0 && normalized <= 47) {
        this.u8(0x10 + normalized);
        return;
      }
      if (normalized <= -1 && normalized >= -32) {
        this.u8(0x3f + -normalized);
        return;
      }
      if (normalized >= -ZIGZAG_MAX && normalized <= ZIGZAG_MAX) {
        this.u8(TAG_INT);
        this.uvarint(normalized >= 0 ? normalized * 2 : -normalized * 2 - 1);
        return;
      }
    }
    this.u8(TAG_FLOAT);
    this.f64(normalized);
  }

  value(value: unknown, depth = 0): void {
    if (depth > MAX_VALUE_DEPTH) throw new Error("binary: value nesting too deep");
    if (value === null) {
      this.u8(TAG_NULL);
      return;
    }
    const type = typeof value;
    if (type === "boolean") {
      this.u8(value ? TAG_TRUE : TAG_FALSE);
      return;
    }
    if (type === "number") {
      const num = value as number;
      if (!Number.isFinite(num)) {
        // Mirrors JSON.stringify: non-finite numbers become null.
        this.u8(TAG_NULL);
        return;
      }
      this.number(num);
      return;
    }
    if (type === "string") {
      this.string(value as string);
      return;
    }
    if (type === "undefined" || type === "function" || type === "symbol") {
      // Mirrors JSON.stringify array-item semantics (object callers skip these).
      this.u8(TAG_NULL);
      return;
    }
    if (type === "bigint") throw new Error("binary: BigInt is not JSON-serializable");
    if (Array.isArray(value)) {
      this.u8(TAG_ARRAY);
      this.uvarint(value.length);
      for (let index = 0; index < value.length; index += 1) {
        this.value(value[index], depth + 1);
      }
      return;
    }
    if (type === "object") {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      const pairs: Array<[string, unknown]> = [];
      for (const key of keys) {
        const item = record[key];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") {
          continue;
        }
        pairs.push([key, item]);
      }
      this.u8(TAG_OBJECT);
      this.uvarint(pairs.length);
      for (const [key, item] of pairs) {
        this.string(key);
        this.value(item, depth + 1);
      }
      return;
    }
    throw new Error(`binary: unsupported value type ${type}`);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

class ByteReader {
  private pos: number;
  private readonly view: DataView;
  private readonly strings: string[] = [];

  constructor(private readonly bytes: Uint8Array) {
    this.pos = 0;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  u8(): number {
    if (this.pos >= this.bytes.length) fail("truncated frame");
    const value = this.bytes[this.pos]!;
    this.pos += 1;
    return value;
  }

  peek(): number | undefined {
    return this.pos < this.bytes.length ? this.bytes[this.pos] : undefined;
  }

  f64(): number {
    if (this.remaining < 8) fail("truncated float64");
    const value = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    if (!Number.isFinite(value)) fail("non-finite float64");
    return value;
  }

  uvarint(): number {
    let value = 0;
    let multiplier = 1;
    for (let index = 0; index < 8; index += 1) {
      const byte = this.u8();
      const digit = byte & 0x7f;
      if (digit !== 0) {
        if (digit > (MAX_SAFE - value) / multiplier) fail("varint overflow");
        value += digit * multiplier;
      }
      if ((byte & 0x80) === 0) {
        if (index > 0 && byte === 0) fail("non-canonical varint");
        return value;
      }
      multiplier *= 128;
    }
    fail("varint too long");
  }

  svarint(): number {
    const encoded = this.uvarint();
    if (encoded % 2 === 0) return encoded / 2;
    const magnitude = (encoded + 1) / 2;
    if (!Number.isSafeInteger(magnitude)) fail("varint overflow");
    return -magnitude;
  }

  string(): string {
    const tag = this.u8();
    if (tag === TAG_STRING_REF) {
      const index = this.uvarint();
      if (index >= this.strings.length) fail("string table index out of range");
      return this.strings[index]!;
    }
    if (tag !== TAG_STRING) fail("expected string");
    const length = this.uvarint();
    if (length > this.remaining) fail("string length exceeds frame");
    const slice = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    let decoded: string;
    try {
      decoded = textDecoder.decode(slice);
    } catch {
      fail("invalid UTF-8 string");
    }
    this.strings.push(decoded);
    return decoded;
  }

  number(): number {
    const tag = this.u8();
    if (tag >= 0x10 && tag <= 0x3f) return tag - 0x10;
    if (tag >= 0x40 && tag <= 0x5f) return -(tag - 0x3f);
    if (tag === TAG_INT) return this.svarint();
    if (tag === TAG_FLOAT) return this.f64();
    return fail("expected number");
  }

  value(depth = 0): unknown {
    if (depth > MAX_VALUE_DEPTH) fail("value nesting too deep");
    const tag = this.u8();
    if (tag >= 0x10 && tag <= 0x3f) return tag - 0x10;
    if (tag >= 0x40 && tag <= 0x5f) return -(tag - 0x3f);
    switch (tag) {
      case TAG_NULL:
        return null;
      case TAG_FALSE:
        return false;
      case TAG_TRUE:
        return true;
      case TAG_INT:
        return this.svarint();
      case TAG_FLOAT:
        return this.f64();
      case TAG_STRING:
      case TAG_STRING_REF: {
        this.pos -= 1;
        return this.string();
      }
      case TAG_ARRAY: {
        const length = this.uvarint();
        if (length > this.remaining) fail("array length exceeds frame");
        const result: unknown[] = new Array(length);
        for (let index = 0; index < length; index += 1) {
          result[index] = this.value(depth + 1);
        }
        return result;
      }
      case TAG_OBJECT: {
        const count = this.uvarint();
        if (count > Math.floor(this.remaining / 2)) fail("object size exceeds frame");
        const result: Record<string, unknown> = {};
        for (let index = 0; index < count; index += 1) {
          const key = this.string();
          const item = this.value(depth + 1);
          Object.defineProperty(result, key, {
            value: item,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return result;
      }
      default:
        return fail("invalid value tag");
    }
  }

  requireEnd(): void {
    if (this.pos !== this.bytes.length) fail("trailing bytes");
  }
}

function readHeader(bytes: Uint8Array): { typeId: number; reader: ByteReader } {
  if (!(bytes instanceof Uint8Array)) fail("frame must be a byte array");
  if (bytes.length < 4) fail("frame too short");
  if (bytes[0] !== BINARY_MAGIC_0 || bytes[1] !== BINARY_MAGIC_1) fail("bad magic");
  if (bytes[2] !== BINARY_FORMAT_VERSION) fail("unsupported binary version");
  const typeId = bytes[3]!;
  const reader = new ByteReader(bytes);
  reader.u8();
  reader.u8();
  reader.u8();
  reader.u8();
  return { typeId, reader };
}

function writeHeader(writer: ByteWriter, typeId: number): void {
  writer.u8(BINARY_MAGIC_0);
  writer.u8(BINARY_MAGIC_1);
  writer.u8(BINARY_FORMAT_VERSION);
  writer.u8(typeId);
}

function reservedFlags(flags: number, allowed: number, label: string): void {
  if ((flags & ~allowed) !== 0) {
    throw new Error(`binary: invalid ${label} flags`);
  }
}

// ---------------------------------------------------------------------------
// Client -> Server
// ---------------------------------------------------------------------------

export function encodeBinaryClientMessage(message: ClientMessage): Uint8Array {
  if (message === null || typeof message !== "object") {
    throw new Error("binary: client message must be an object");
  }
  const writer = new ByteWriter();
  switch (message.type) {
    case "hello": {
      writeHeader(writer, CLIENT_HELLO);
      let flags = 0;
      if (message.participantKey !== undefined) flags |= 0x01;
      if (message.token !== undefined) flags |= 0x02;
      if (message.transferTicket !== undefined) flags |= 0x04;
      if (message.encoding !== undefined) flags |= 0x08;
      if (message.deltaComponents !== undefined) flags |= 0x10;
      writer.u8(flags);
      if (typeof message.protocol !== "number" || !Number.isInteger(message.protocol)) {
        throw new Error("binary: hello.protocol must be an integer");
      }
      writer.number(message.protocol);
      if (message.participantKey !== undefined) writer.string(message.participantKey);
      if (message.token !== undefined) writer.string(message.token);
      if (message.transferTicket !== undefined) writer.string(message.transferTicket);
      if (message.encoding !== undefined) {
        if (message.encoding === "json") writer.u8(0);
        else if (message.encoding === "binary") writer.u8(1);
        else throw new Error("binary: invalid hello.encoding");
      }
      if (message.deltaComponents !== undefined) {
        if (typeof message.deltaComponents !== "boolean") {
          throw new Error("binary: hello.deltaComponents must be a boolean");
        }
        writer.u8(message.deltaComponents ? 1 : 0);
      }
      break;
    }
    case "command": {
      writeHeader(writer, CLIENT_COMMAND);
      let flags = 0;
      if (message.payload !== undefined) flags |= 0x01;
      if (message.requestId !== undefined) flags |= 0x02;
      writer.u8(flags);
      writer.string(message.name);
      if (message.payload !== undefined) writer.value(message.payload);
      if (message.requestId !== undefined) writer.string(message.requestId);
      break;
    }
    case "ping": {
      writeHeader(writer, CLIENT_PING);
      const hasT = message.t !== undefined;
      writer.u8(hasT ? 0x01 : 0x00);
      if (hasT) writer.number(message.t);
      break;
    }
    default:
      throw new Error("binary: unknown client message type");
  }
  return writer.finish();
}

export function decodeBinaryClientMessage(bytes: Uint8Array): BinaryParseResult<ClientMessage> {
  try {
    const { typeId, reader } = readHeader(bytes);
    let message: ClientMessage;
    switch (typeId) {
      case CLIENT_HELLO: {
        const flags = reader.u8();
        reservedFlags(flags, 0x1f, "hello");
        const protocol = reader.number();
        const hello: ClientMessage = { type: "hello", protocol };
        if (flags & 0x01) hello.participantKey = reader.string();
        if (flags & 0x02) hello.token = reader.string();
        if (flags & 0x04) hello.transferTicket = reader.string();
        if (flags & 0x08) {
          const encoding = reader.u8();
          if (encoding === 0) hello.encoding = "json";
          else if (encoding === 1) hello.encoding = "binary";
          else fail("invalid hello encoding");
        }
        if (flags & 0x10) {
          const deltaComponents = reader.u8();
          if (deltaComponents === 0) hello.deltaComponents = false;
          else if (deltaComponents === 1) hello.deltaComponents = true;
          else fail("invalid hello deltaComponents flag");
        }
        message = hello;
        break;
      }
      case CLIENT_COMMAND: {
        const flags = reader.u8();
        reservedFlags(flags, 0x03, "command");
        const name = reader.string();
        const command: ClientMessage = { type: "command", name };
        if (flags & 0x01) command.payload = reader.value();
        if (flags & 0x02) command.requestId = reader.string();
        message = command;
        break;
      }
      case CLIENT_PING: {
        const flags = reader.u8();
        reservedFlags(flags, 0x01, "ping");
        const ping: ClientMessage = { type: "ping" };
        if (flags & 0x01) ping.t = reader.number();
        message = ping;
        break;
      }
      default:
        return fail("unknown client message type");
    }
    reader.requireEnd();
    return { ok: true, value: message };
  } catch (error) {
    return { ok: false, error: invalidBinary(error) };
  }
}

// ---------------------------------------------------------------------------
// Server -> Client
// ---------------------------------------------------------------------------

function writeWireEntity(writer: ByteWriter, entity: unknown): void {
  if (entity === null || typeof entity !== "object" || Array.isArray(entity)) {
    throw new Error("binary: wire entity must be an object");
  }
  const record = entity as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > MAX_SAFE) {
    throw new Error("binary: entity id must be a positive safe integer");
  }
  if (typeof record.kind !== "string") throw new Error("binary: entity kind must be a string");
  if (
    record.components === null ||
    typeof record.components !== "object" ||
    Array.isArray(record.components)
  ) {
    throw new Error("binary: entity components must be an object");
  }
  let flags = 0;
  if (record.transform !== undefined) flags |= 0x01;
  if (record.removedComponents !== undefined) flags |= 0x02;
  if (record.removedTransform === true) flags |= 0x04;
  writer.u8(flags);
  writer.uvarint(id);
  writer.string(record.kind);
  if (record.transform !== undefined) {
    const transform = record.transform;
    if (transform === null || typeof transform !== "object" || Array.isArray(transform)) {
      throw new Error("binary: transform must be an object");
    }
    const t = transform as Record<string, unknown>;
    if (typeof t.space !== "string") throw new Error("binary: transform.space must be a string");
    writer.number(t.x);
    writer.number(t.y);
    writer.string(t.space);
  }
  const components = record.components as Record<string, unknown>;
  const keys = Object.keys(components);
  writer.uvarint(keys.length);
  for (const key of keys) {
    writer.string(key);
    writer.value(components[key]);
  }
  if (record.removedComponents !== undefined) {
    const removed = record.removedComponents;
    if (!Array.isArray(removed)) {
      throw new Error("binary: entity removedComponents must be an array");
    }
    writer.uvarint(removed.length);
    for (const name of removed) {
      if (typeof name !== "string") {
        throw new Error("binary: entity removedComponents entries must be strings");
      }
      writer.string(name);
    }
  }
  if (record.removedTransform !== undefined && typeof record.removedTransform !== "boolean") {
    throw new Error("binary: entity removedTransform must be a boolean");
  }
}

function readWireEntity(reader: ByteReader): {
  id: number;
  kind: string;
  components: Record<string, unknown>;
  transform?: { x: number; y: number; space: string };
  removedComponents?: string[];
  removedTransform?: boolean;
} {
  const flags = reader.u8();
  reservedFlags(flags, 0x07, "entity");
  const id = reader.uvarint();
  if (id < 1) fail("entity id must be positive");
  const kind = reader.string();
  let transform: { x: number; y: number; space: string } | undefined;
  if (flags & 0x01) {
    const x = reader.number();
    const y = reader.number();
    const space = reader.string();
    transform = { x, y, space };
  }
  const componentCount = reader.uvarint();
  if (componentCount > Math.floor(reader.remaining / 2)) {
    fail("component count exceeds frame");
  }
  const components: Record<string, unknown> = {};
  for (let index = 0; index < componentCount; index += 1) {
    const name = reader.string();
    const value = reader.value();
    Object.defineProperty(components, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  let removedComponents: string[] | undefined;
  if (flags & 0x02) {
    const removedCount = reader.uvarint();
    if (removedCount > Math.floor(reader.remaining / 1)) {
      fail("removed component count exceeds frame");
    }
    removedComponents = new Array<string>(removedCount);
    for (let index = 0; index < removedCount; index += 1) {
      removedComponents[index] = reader.string();
    }
  }
  const removedTransform = (flags & 0x04) !== 0 ? true : undefined;
  const entity: {
    id: number;
    kind: string;
    components: Record<string, unknown>;
    transform?: { x: number; y: number; space: string };
    removedComponents?: string[];
    removedTransform?: boolean;
  } = { id, kind, components };
  if (transform !== undefined) entity.transform = transform;
  if (removedComponents !== undefined) entity.removedComponents = removedComponents;
  if (removedTransform !== undefined) entity.removedTransform = removedTransform;
  return entity;
}

export function encodeBinaryServerMessage(message: ServerMessage): Uint8Array {
  if (message === null || typeof message !== "object") {
    throw new Error("binary: server message must be an object");
  }
  const writer = new ByteWriter();
  switch (message.type) {
    case "welcome": {
      writeHeader(writer, SERVER_WELCOME);
      writer.uvarint(message.protocol);
      writer.string(message.sessionId);
      writer.string(message.participantKey);
      if (message.entityId === null) {
        writer.u8(0x00);
      } else {
        if (
          typeof message.entityId !== "number" ||
          !Number.isInteger(message.entityId) ||
          message.entityId < 0 ||
          message.entityId > MAX_SAFE
        ) {
          throw new Error("binary: welcome.entityId must be a non-negative safe integer or null");
        }
        writer.u8(0x01);
        writer.uvarint(message.entityId);
      }
      writer.uvarint(message.tick);
      writer.number(message.tickRate);
      break;
    }
    case "reject": {
      writeHeader(writer, SERVER_REJECT);
      writer.string(message.reason);
      break;
    }
    case "state": {
      writeHeader(writer, SERVER_STATE);
      writer.uvarint(message.tick);
      let flags = 0;
      if (message.full === true) flags |= 0x01;
      if (message.events !== undefined) flags |= 0x02;
      writer.u8(flags);
      const upsert = message.upsert;
      if (upsert === null || typeof upsert !== "object" || Array.isArray(upsert)) {
        throw new Error("binary: state.upsert must be an object");
      }
      const keys = Object.keys(upsert);
      writer.uvarint(keys.length);
      for (const key of keys) {
        const entity = upsert[key];
        if (entity === null || typeof entity !== "object" || Array.isArray(entity)) {
          throw new Error("binary: upsert value must be a wire entity");
        }
        const entityId = (entity as { id?: unknown }).id;
        if (typeof entityId !== "number" || String(entityId) !== key) {
          throw new Error("binary: upsert key must equal entity.id");
        }
        writeWireEntity(writer, entity);
      }
      if (!Array.isArray(message.remove)) throw new Error("binary: state.remove must be an array");
      writer.uvarint(message.remove.length);
      for (const id of message.remove) {
        if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > MAX_SAFE) {
          throw new Error("binary: remove id must be a positive safe integer");
        }
        writer.uvarint(id);
      }
      if (message.events !== undefined) {
        if (!Array.isArray(message.events)) throw new Error("binary: state.events must be an array");
        writer.uvarint(message.events.length);
        for (const event of message.events) {
          if (event === null || typeof event !== "object" || Array.isArray(event)) {
            throw new Error("binary: event must be an object");
          }
          if (typeof event.name !== "string") throw new Error("binary: event.name must be a string");
          writer.string(event.name);
          if (event.payload === undefined) {
            writer.u8(0x00);
          } else {
            writer.u8(0x01);
            writer.value(event.payload);
          }
        }
      }
      break;
    }
    case "commandResult": {
      writeHeader(writer, SERVER_COMMAND_RESULT);
      let flags = 0;
      if (message.ok === true) flags |= 0x01;
      if (message.error !== undefined) flags |= 0x02;
      writer.u8(flags);
      writer.string(message.requestId);
      writer.string(message.name);
      writer.uvarint(message.tick);
      if (message.error !== undefined) writer.string(message.error);
      break;
    }
    case "pong": {
      writeHeader(writer, SERVER_PONG);
      const hasT = message.t !== undefined;
      writer.u8(hasT ? 0x01 : 0x00);
      writer.uvarint(message.tick);
      if (hasT) writer.number(message.t);
      break;
    }
    case "error": {
      writeHeader(writer, SERVER_ERROR);
      writer.string(message.code);
      writer.string(message.message);
      break;
    }
    default:
      throw new Error("binary: unknown server message type");
  }
  return writer.finish();
}

export function decodeBinaryServerMessage(bytes: Uint8Array): BinaryParseResult<ServerMessage> {
  try {
    const { typeId, reader } = readHeader(bytes);
    let message: ServerMessage;
    switch (typeId) {
      case SERVER_WELCOME: {
        const protocol = reader.uvarint();
        const sessionId = reader.string();
        const participantKey = reader.string();
        const hasEntity = reader.u8();
        if (hasEntity !== 0 && hasEntity !== 1) fail("invalid welcome entity flag");
        let entityId: number | null = null;
        if (hasEntity === 1) {
          entityId = reader.uvarint();
          if (entityId < 0) fail("invalid welcome entityId");
        }
        const tick = reader.uvarint();
        const tickRate = reader.number();
        message = {
          type: "welcome",
          protocol,
          sessionId,
          participantKey,
          entityId,
          tick,
          tickRate,
        };
        break;
      }
      case SERVER_REJECT: {
        message = { type: "reject", reason: reader.string() };
        break;
      }
      case SERVER_STATE: {
        const tick = reader.uvarint();
        const flags = reader.u8();
        reservedFlags(flags, 0x03, "state");
        const entityCount = reader.uvarint();
        if (entityCount > Math.floor(reader.remaining / 3)) {
          fail("entity count exceeds frame");
        }
        const upsert: Record<string, WireEntity> = {};
        for (let index = 0; index < entityCount; index += 1) {
          const entity = readWireEntity(reader);
          Object.defineProperty(upsert, String(entity.id), {
            value: entity,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        const removeCount = reader.uvarint();
        if (removeCount > Math.floor(reader.remaining / 1)) {
          fail("remove count exceeds frame");
        }
        const remove: number[] = new Array(removeCount);
        for (let index = 0; index < removeCount; index += 1) {
          const id = reader.uvarint();
          if (id < 1) fail("remove id must be positive");
          remove[index] = id;
        }
        const state: ServerMessage = { type: "state", tick, upsert, remove };
        if (flags & 0x01) state.full = true;
        if (flags & 0x02) {
          const eventCount = reader.uvarint();
          if (eventCount > Math.floor(reader.remaining / 2)) {
            fail("event count exceeds frame");
          }
          const events: Array<{ name: string; payload?: unknown }> = new Array(eventCount);
          for (let index = 0; index < eventCount; index += 1) {
            const name = reader.string();
            const hasPayload = reader.u8();
            if (hasPayload !== 0 && hasPayload !== 1) fail("invalid event payload flag");
            const event: { name: string; payload?: unknown } = { name };
            if (hasPayload === 1) event.payload = reader.value();
            events[index] = event;
          }
          state.events = events;
        }
        message = state;
        break;
      }
      case SERVER_COMMAND_RESULT: {
        const flags = reader.u8();
        reservedFlags(flags, 0x03, "commandResult");
        const requestId = reader.string();
        const name = reader.string();
        const tick = reader.uvarint();
        const ok = (flags & 0x01) !== 0;
        let error: string | undefined;
        if (flags & 0x02) error = reader.string();
        message = {
          type: "commandResult",
          requestId,
          name,
          ok,
          tick,
          ...(error !== undefined ? { error } : {}),
        };
        break;
      }
      case SERVER_PONG: {
        const flags = reader.u8();
        reservedFlags(flags, 0x01, "pong");
        const tick = reader.uvarint();
        const pong: ServerMessage = { type: "pong", tick };
        if (flags & 0x01) pong.t = reader.number();
        message = pong;
        break;
      }
      case SERVER_ERROR: {
        const code = reader.string();
        const detail = reader.string();
        message = { type: "error", code, message: detail };
        break;
      }
      default:
        return fail("unknown server message type");
    }
    reader.requireEnd();
    return { ok: true, value: message };
  } catch (error) {
    return { ok: false, error: invalidBinary(error) };
  }
}

/** True when the frame starts with the binary protocol magic and version. */
export function isBinaryFrame(bytes: Uint8Array): boolean {
  return (
    bytes instanceof Uint8Array &&
    bytes.length >= 4 &&
    bytes[0] === BINARY_MAGIC_0 &&
    bytes[1] === BINARY_MAGIC_1 &&
    bytes[2] === BINARY_FORMAT_VERSION
  );
}
