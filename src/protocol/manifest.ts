/**
 * Single source of protocol facts used by the SDK generator and clients.
 *
 * Numeric version / size limits are imported from messages.ts so there is no
 * second copy of those literals; message-type lists are checked against the
 * wire types at compile time below.
 */
import {
  DEFAULT_HELLO_ENCODING,
  DEFAULT_MAX_MESSAGE_BYTES,
  HELLO_ENCODINGS,
  OBSERVER_CAMERA_SPACE_MAX,
  OBSERVER_DEFAULT_CAMERA_SPACE,
  PROTOCOL_VERSION,
  TRANSFER_TICKET_MAX_LENGTH,
  type ClientMessage,
  type ServerMessage,
} from "./messages.js";
import { BINARY_FORMAT_VERSION, BINARY_MAGIC_0, BINARY_MAGIC_1 } from "./binary.js";

export const PROTOCOL_MANIFEST = {
  protocolVersion: PROTOCOL_VERSION,
  defaultMaxMessageBytes: DEFAULT_MAX_MESSAGE_BYTES,

  encodings: HELLO_ENCODINGS,
  defaultEncoding: DEFAULT_HELLO_ENCODING,
  binaryFormatVersion: BINARY_FORMAT_VERSION,
  binaryMagic: String.fromCharCode(BINARY_MAGIC_0, BINARY_MAGIC_1),

  // Additive v2 per-component delta replication negotiation (opt-in per
  // session via hello.deltaComponents; default false keeps legacy complete
  // entity upserts). Delta upserts use WireEntity.removedComponents (names
  // deleted since the previous state) and WireEntity.removedTransform.
  deltaComponents: {
    helloField: "deltaComponents",
    default: false,
    removedComponentsField: "removedComponents",
    removedTransformField: "removedTransform",
  },

  // Additive v2 read-only observer sessions (opt-in via hello.observer).
  observer: {
    helloField: "observer",
    cameraField: "camera",
    defaultCameraSpace: OBSERVER_DEFAULT_CAMERA_SPACE,
    cameraSpaceMax: OBSERVER_CAMERA_SPACE_MAX,
  },

  clientMessages: ["hello", "command", "ping"],
  serverMessages: ["welcome", "reject", "state", "commandResult", "pong", "error"],

  rejectReasons: {
    protocol_mismatch: "hello.protocol is not the server's protocol version.",
    unauthorized: "Authentication was required and hello.token was missing or invalid.",
    auth_error: "The authentication hook failed or returned an invalid identity.",
    participant_online: "Another active session already uses this participantKey.",
    join_failed: "The server failed to accept the join (for example the game's join hook threw).",
    transfer_invalid:
      "hello.transferTicket is unknown, already used, or does not match this world/participant.",
    transfer_expired: "hello.transferTicket has expired.",
  },

  commandErrorCodes: {
    rate_limited: "The participant queued too many commands between ticks.",
    unknown_command: "No command with this name is registered by the game.",
    handler_error: "The command handler threw an error.",
    forbidden: "The session's roles do not permit executing gameplay commands.",
  },

  limits: {
    participantKeyMin: 1,
    participantKeyMax: 128,
    tokenMin: 1,
    tokenMax: 512,
    transferTicketMax: TRANSFER_TICKET_MAX_LENGTH,
    commandNameMax: 64,
    requestIdMax: 64,
  },

  worldRoutePrefix: "/worlds",
} as const;

export type ProtocolManifest = typeof PROTOCOL_MANIFEST;

// Compile-time consistency guard: manifest message lists must match the wire
// message union in messages.ts exactly.
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type ManifestClientType = (typeof PROTOCOL_MANIFEST.clientMessages)[number];
type ManifestServerType = (typeof PROTOCOL_MANIFEST.serverMessages)[number];
const clientMessagesMatch: SameUnion<ClientMessage["type"], ManifestClientType> = true;
const serverMessagesMatch: SameUnion<ServerMessage["type"], ManifestServerType> = true;
void clientMessagesMatch;
void serverMessagesMatch;
