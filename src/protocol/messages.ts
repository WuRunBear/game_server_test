/**
 * Wire protocol v1: JSON text messages over a bidirectional byte stream
 * (WebSocket text frames in the reference gateway).
 *
 * Client -> server: hello, command, ping
 * Server -> client: welcome, reject, state, pong, error, commandResult
 *
 * Additive v2 hello.observer: read-only observer sessions (no owned entity,
 * participantKey or transferTicket; gameplay commands are forbidden). An
 * optional hello.camera anchors the observer's area-of-interest view.
 *
 * The protocol is deliberately transport-agnostic and client-agnostic: any
 * engine (Godot, browser, bot) can implement it from docs/protocol.md.
 */
import { z } from "zod";
import { decodeBinaryClientMessage } from "./binary.js";

export const PROTOCOL_VERSION = 2;
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;
/** Maximum length of hello.transferTicket (one-time cross-world transfer credential). */
export const TRANSFER_TICKET_MAX_LENGTH = 256;
/** Wire encodings a connection may negotiate in hello.encoding. */
export const HELLO_ENCODINGS = ["json", "binary"] as const;
export type HelloEncoding = (typeof HELLO_ENCODINGS)[number];
export const DEFAULT_HELLO_ENCODING: HelloEncoding = "json";
/** Optional AOI anchor for read-only observer sessions (hello.camera). */
export interface ObserverCamera {
  x: number;
  y: number;
  space?: string;
}
export const OBSERVER_DEFAULT_CAMERA_SPACE = "default";
export const OBSERVER_CAMERA_SPACE_MAX = 64;

// ---------------------------------------------------------------------------
// Client -> server
// ---------------------------------------------------------------------------

export interface HelloMessage {
  type: "hello";
  protocol: number;
  /**
   * Stable participant identity. When omitted the server generates a guest key
   * and returns it in welcome. Clients should reuse the key to resume the same
   * owned entities.
   */
  participantKey?: string;
  /**
   * Optional authentication secret. Only interpreted when the server has an
   * authenticator configured; never logged.
   */
  token?: string;
  /**
   * Optional one-time cross-world transfer ticket. When present the server
   * validates it against its outstanding transfer tickets, binds the session
   * to the transferred participant identity, and consumes the ticket on a
   * successful join. Never logged.
   */
  transferTicket?: string;
  /**
   * Optional wire frame encoding request (additive in protocol v2). Default
   * "json". When "binary", after this hello all frames in both directions on
   * the connection use the compact binary codec (including welcome/reject for
   * this hello). Requires a JSON text-frame hello (binary negotiation starts
   * from JSON).
   */
  encoding?: HelloEncoding;
  /**
   * Optional component-delta replication negotiation (additive in protocol v2).
   * Default false: legacy clients receive complete wire entities on every
   * changed upsert. When true, upserts for already-known entities are partial
   * (`components` has only changed/added components, `removedComponents` lists
   * deleted names, `transform` is present only when changed) and clients merge
   * them into their cached entity. The first state (`full: true`) remains
   * complete.
   */
  deltaComponents?: boolean;
  /**
   * Optional read-only observer session (additive in protocol v2). When true
   * the server opens a spectator session: no entity is created or bound, the
   * session is never treated as a participant identity for ownership or
   * resume, `participantKey` and `transferTicket` are rejected, and gameplay
   * commands are forbidden with `forbidden`. Welcome returns a server-generated
   * `observer-*` key and `entityId: null`; state sync streams the public view
   * around the observer camera (see `camera`). Observer sessions do not own
   * entities and leave the world snapshot byte-identical to a world with no
   * observer connected.
   */
  observer?: boolean;
  /**
   * Optional observer camera anchor (additive in protocol v2, requires
   * `observer: true`). Defaults to `{x: 0, y: 0, space: "default"}`. The AOI
   * query is centered here (same visibility radius as a player session);
   * owner-only components are never visible to observers.
   */
  camera?: ObserverCamera;
}

export interface CommandMessage {
  type: "command";
  name: string;
  payload?: unknown;
  /** Optional client-chosen correlation id echoed in commandResult. */
  requestId?: string;
}

export interface PingMessage {
  type: "ping";
  t?: number;
}

export type ClientMessage = HelloMessage | CommandMessage | PingMessage;

const participantKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f]+$/, "participantKey must not contain control characters");

const tokenSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f]+$/, "token must not contain control characters");

const requestIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[^\u0000-\u001f]+$/, "requestId must not contain control characters");

const transferTicketSchema = z
  .string()
  .min(1)
  .max(TRANSFER_TICKET_MAX_LENGTH)
  .regex(/^[^\u0000-\u001f]+$/, "transferTicket must not contain control characters");

const ObserverCameraSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    space: z
      .string()
      .min(1)
      .max(OBSERVER_CAMERA_SPACE_MAX)
      .regex(/^[^\u0000-\u001f]+$/, "camera.space must not contain control characters")
      .optional(),
  })
  .strict();

const HelloSchema = z
  .object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    participantKey: participantKeySchema.optional(),
    token: tokenSchema.optional(),
    transferTicket: transferTicketSchema.optional(),
    encoding: z.enum(HELLO_ENCODINGS).optional(),
    deltaComponents: z.boolean().optional(),
    observer: z.boolean().optional(),
    camera: ObserverCameraSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.observer === true) {
      if (value.participantKey !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["participantKey"],
          message: "observer sessions must not set participantKey",
        });
      }
      if (value.transferTicket !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["transferTicket"],
          message: "observer sessions must not set transferTicket",
        });
      }
    } else if (value.camera !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["camera"],
        message: "camera requires observer: true",
      });
    }
  });

const CommandSchema = z
  .object({
    type: z.literal("command"),
    name: z.string().min(1).max(64),
    payload: z.unknown().optional(),
    requestId: requestIdSchema.optional(),
  })
  .strict();

const PingSchema = z
  .object({
    type: z.literal("ping"),
    t: z.number().finite().optional(),
  })
  .strict();

const ClientMessageSchema = z.discriminatedUnion("type", [
  HelloSchema,
  CommandSchema,
  PingSchema,
]);

// ---------------------------------------------------------------------------
// Server -> client
// ---------------------------------------------------------------------------

export interface WireTransform {
  x: number;
  y: number;
  space: string;
}

export interface WireEntity {
  id: number;
  kind: string;
  /**
   * Complete replicated component map on full states and newly visible
   * entities; for component-delta upserts (negotiated via
   * `hello.deltaComponents`) only changed/added components (possibly `{}`).
   */
  components: Record<string, unknown>;
  transform?: WireTransform;
  /** Delta upserts only: component names deleted since the last sent entity. */
  removedComponents?: string[];
  /** Delta upserts only: true when the entity's transform was removed. */
  removedTransform?: boolean;
}

export interface WireEvent {
  name: string;
  payload?: unknown;
}

export interface WelcomeMessage {
  type: "welcome";
  protocol: number;
  sessionId: string;
  participantKey: string;
  entityId: number | null;
  tick: number;
  tickRate: number;
}

export interface RejectMessage {
  type: "reject";
  reason: string;
}

export interface StateMessage {
  type: "state";
  tick: number;
  /** True for the first state after join: the client must replace its entity cache. */
  full?: boolean;
  upsert: Record<string, WireEntity>;
  remove: number[];
  events?: WireEvent[];
}

export interface PongMessage {
  type: "pong";
  t?: number;
  tick: number;
}

export interface ErrorMessage {
  type: "error";
  code: string;
  message: string;
}

export interface CommandResultMessage {
  type: "commandResult";
  requestId: string;
  name: string;
  ok: boolean;
  /** Stable error code when ok=false: "rate_limited" | "unknown_command" | "handler_error" | "forbidden" (string). Omitted when ok=true. */
  error?: string;
  /** World tick at which the command was handled (or dropped, for rate_limited). */
  tick: number;
}

export type ServerMessage =
  | WelcomeMessage
  | RejectMessage
  | StateMessage
  | PongMessage
  | ErrorMessage
  | CommandResultMessage;

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** Parse and validate one inbound text frame. */
export function parseClientMessage(raw: string): ParseResult<ClientMessage> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  const parsed = ClientMessageSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "(root)";
    return { ok: false, error: `invalid_message: ${path}: ${issue?.message ?? "validation failed"}` };
  }
  return { ok: true, value: parsed.data as ClientMessage };
}

/**
 * Parse and validate one inbound binary frame. Binary decoding is strict and
 * bounded; decoded client messages go through the same zod schema as JSON
 * frames so validation and error wording stay identical.
 */
export function parseClientMessageBinary(raw: Uint8Array): ParseResult<ClientMessage> {
  const decoded = decodeBinaryClientMessage(raw);
  if (!decoded.ok) return { ok: false, error: decoded.error };
  const parsed = ClientMessageSchema.safeParse(decoded.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "(root)";
    return { ok: false, error: `invalid_message: ${path}: ${issue?.message ?? "validation failed"}` };
  }
  return { ok: true, value: parsed.data as ClientMessage };
}

/** Serialize one outbound message. */
export function encodeServerMessage(message: ServerMessage): string {
  return JSON.stringify(message);
}
