/**
 * Wire protocol v1: JSON text messages over a bidirectional byte stream
 * (WebSocket text frames in the reference gateway).
 *
 * Client -> server: hello, command, ping
 * Server -> client: welcome, reject, state, pong, error
 *
 * The protocol is deliberately transport-agnostic and client-agnostic: any
 * engine (Godot, browser, bot) can implement it from docs/protocol.md.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;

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
}

export interface CommandMessage {
  type: "command";
  name: string;
  payload?: unknown;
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

const HelloSchema = z
  .object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    participantKey: participantKeySchema.optional(),
  })
  .strict();

const CommandSchema = z
  .object({
    type: z.literal("command"),
    name: z.string().min(1).max(64),
    payload: z.unknown().optional(),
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
  components: Record<string, unknown>;
  transform?: WireTransform;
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

export type ServerMessage =
  | WelcomeMessage
  | RejectMessage
  | StateMessage
  | PongMessage
  | ErrorMessage;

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

/** Serialize one outbound message. */
export function encodeServerMessage(message: ServerMessage): string {
  return JSON.stringify(message);
}
