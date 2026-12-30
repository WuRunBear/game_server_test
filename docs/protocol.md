# Persistent World Wire Protocol — Version 2

This document is the complete wire contract between the game server and external
clients (for example a Godot, browser, or bot client). It is implemented by the
server's WebSocket gateway and the message parsers in `src/protocol/messages.ts`.

- **Protocol version:** `2` (`PROTOCOL_VERSION = 2`).
- **Transport:** WebSocket. By default one JSON message per **text frame**, UTF-8
  encoded. A connection may optionally negotiate the compact **binary** frame
  codec with `hello.encoding: "binary"` (additive optional field in v2; see
  sections 1.1, 2.2 and 3.3). JSON remains the default and existing JSON
  clients are unchanged.
  - Single-world `WsGateway` accepts any path (it binds one `WorldServer`).
  - Multi-world `WorldGateway` routes by URL path: `/worlds/<worldId>`
    (URL-encoded single segment; query ignored); `/` and `/worlds` route to the
    configured default world when present. Unknown worlds fail the WebSocket
    upgrade with HTTP 404 (`{"error":"unknown_world"}`), other paths with
    `{"error":"not_found"}`. `sdk/ts/protocol.ts` exposes `worldUrl(baseUrl,
    worldId)` to build this URL.
  - A sharded deployment fronts the same URL contract with `ShardRouter`, which
    proxies the upgrade/frames to the worker hosting `/worlds/<worldId>` (and
    `/` to the configured default world). Unknown worlds still get HTTP 404
    before the upgrade; an unreachable worker returns HTTP 502
    (`{"error":"upstream_unavailable"}`). Clients use the same URLs and protocol
    through either gateway.
  - Reference SDKs (TS, Godot GDScript, C# helpers) are generated into `sdk/`
    by `scripts/generate-sdk.ts` from `src/protocol/manifest.ts`; run
    `pnpm sdk:check` after protocol edits. See `docs/sdk.md`.
- **Default maximum message size:** `maxMessageBytes = 65536` bytes (UTF-8
  length of a JSON text frame, or byte length of a binary frame,
  `DEFAULT_MAX_MESSAGE_BYTES`; it applies to both encodings).
- **Direction:** Client → Server: `hello`, `command`, `ping`.
  Server → Client: `welcome`, `reject`, `state`, `commandResult`, `pong`, `error`.

Any **breaking** change to message shapes, field names/types, or semantics
requires bumping `PROTOCOL_VERSION` to a new value and publishing a new protocol
version. Version 2 uses optional additive fields documented below (notably
`hello.transferTicket`, the `transfer` event, the opt-in
`hello.encoding: "binary"` frame codec, negotiated per-component delta
replication via `hello.deltaComponents`, and read-only observer sessions via
`hello.observer` + optional `hello.camera`); existing v2 JSON clients that omit
them continue to work, and clients must ignore unknown Server → Client fields.
`PROTOCOL_VERSION` stays `2` for these opt-in features because they are
negotiated per connection and all JSON frames keep their v2 contract. A binary
or delta-components client requires a server that supports the corresponding
`hello` field (older strict v2 servers reject the unknown `hello` field with
`invalid_message`). A client must send `protocol: 2` in `hello`; the server
rejects any other protocol integer with `reject {reason: "protocol_mismatch"}`.

---

## 1. Transport and framing

- Every JSON protocol message is a single UTF-8 JSON **object** in one WebSocket
  text frame. In JSON mode do not send arrays, primitives, binary frames, or
  multiple messages in one frame. (An optional negotiated binary encoding is
  described in section 1.1; a connection is either JSON or binary, never
  mixed.)
- Client → Server messages are validated strictly: **unknown top-level fields are
  rejected**, not ignored. Send only the fields documented for each message.
- Clients should ignore unknown fields in Server → Client messages they do not
  recognize (the server only sends fields listed here in version 2).
- All numbers in protocol fields are finite JSON numbers unless stated otherwise.
  Entity ids are positive integers. Ticks are non-negative integers.
- Optional fields are omitted when absent (unless a field is explicitly nullable,
  such as `welcome.entityId`). Do not send `null` for an optional field unless the
  schema permits it.
- `state.upsert` and `WireEntity.components` are JSON objects keyed by strings:
  entity ids are represented as decimal strings in object keys (for example
  `"12"`), while `WireEntity.id` and `state.remove` entries are JSON numbers.
- Frame size: if an inbound text frame's UTF-8 byte length (or a negotiated
  binary frame's byte length) exceeds `maxMessageBytes` (default 65536), the
  server sends `error {code: "message_too_large"}` and closes the connection
  (WebSocket close code 1009).
- WebSocket control-frame ping/pong is a transport concern and separate from the
  JSON `ping` / `pong` messages defined below. The reference gateway pings every
  `heartbeatIntervalMs` (default 30000, `0` disables) and terminates sockets that
  do not answer with a control-frame pong; standard WebSocket stacks reply
  automatically.
- The reference gateway may enforce `maxConnections`; when full, new sockets are
  closed with WebSocket close code 1013 ("try again later") before joining.

### 1.1 Optional binary frame encoding (additive in v2)

- **Default:** JSON text frames. Clients that never send `hello.encoding` keep
  the exact JSON behaviour described in this document.
- **Negotiation:** a client opts in by sending its first `hello` as a **JSON
  text frame** with `"encoding": "binary"` (section 2.2). `hello.encoding` is
  the only negotiation signal; the server does not infer encoding from frame
  type and offers no `welcome` field for it.
- **After negotiation:** the connection uses **WebSocket binary frames** in
  both directions for every subsequent message. The `welcome` (or `reject` /
  `error`) produced in response to that `hello` is already binary. Client
  `command` and `ping` frames must be binary; server `welcome`, `reject`,
  `state`, `commandResult`, `pong` and `error` frames are binary.
- **Frame boundary:** one protocol message per WebSocket binary frame (same
  one-message-per-frame rule as JSON). The binary codec is specified in section
  3.3; it is deterministic for a given message value/key order, compact
  (per-frame string table + immediate small integers), self-describing
  (magic/version/type ids) and strictly validated.
- **Strictness / errors:**
  - A binary frame received before negotiation, a JSON text frame received
    after binary negotiation, or a malformed/truncated/oversized binary frame
    is rejected exactly like malformed JSON: the server sends
    `error {code: "invalid_message"}` (in the connection's current encoding,
    with a message starting `invalid_binary:` for codec failures) and closes
    the connection. Oversized frames use `message_too_large` + close code 1009.
    Malformed binary input never crashes the server and is never logged with
    raw payload bytes.
  - Decoded binary client messages are validated by the same schema/rules as
    JSON client messages (unknown/extra data cannot be expressed by the codec,
    but field constraints such as length/control characters/protocol integer
    still apply) and produce the same error wording.
  - A binary frame may not be used to negotiate (`hello` must be JSON text on
    an unjoined connection). A second `hello` on an already-joined binary
    connection is encoded binary and still produces `already_joined`.
  - The negotiated encoding is fixed for the connection's lifetime.
- **Compatibility:** `PROTOCOL_VERSION` remains `2`. Optional reference SDK
  support is generated for TypeScript (`sdk/ts/binary.ts` and
  `WorldClient({ encoding: "binary" })`); Godot/C# generated constants include
  `ENCODINGS` / `DEFAULT_ENCODING` / `BINARY_FORMAT_VERSION` / `BINARY_MAGIC`
  and `build_hello(..., encoding)`, while their binary codec is not generated
  (they use JSON by default). See `docs/sdk.md`.

---

## 2. Connection lifecycle and handshake

A connection starts **unjoined**. It becomes **joined** only after a valid
`hello` is accepted and `welcome` is sent.

Sequence (successful join):

```text
Client                                   Server
  | -- WebSocket open ------------------> |
  | -- hello {protocol:2, participantKey}> |
  | <-- welcome {sessionId, entityId,...}-- |   (join accepted)
  | <-- state {full:true, upsert, ...} ---- |   (first sync, next sync phase)
  | -- command {name:"move", payload} ----> |
  | <-- state {upsert, remove, events?} --- |   (after a later tick, if changed)
  | -- ping {t} --------------------------> |
  | <-- pong {t, tick} --------------------- |
  | <-- (connection closes) --------------- |
```

Handshake rules:

1. The first non-`ping` message on a connection must be `hello`. Sending a
   `command` before joining produces `error {code: "not_joined"}` and closes the
   connection. `ping` is allowed at any time, including before `hello`.
2. The server validates the frame and schema. Malformed JSON or schema violations
   produce `error {code: "invalid_message"}` and close the connection.
3. The server checks `hello.protocol`. If it is not the server's protocol version
   (`2`), the server sends `reject {reason: "protocol_mismatch"}` and closes.
4. If the server has an authentication hook configured (`AUTH_TOKEN` in the
   reference entrypoint, or a custom `authenticate` hook in code), it validates
   `hello.token` (and optionally overrides the participant identity and grants
   roles). Missing or invalid credentials produce `reject {reason: "unauthorized"}`
   (or a custom reason) and close; a throwing hook, an invalid identity or
   malformed role data produces `reject {reason: "auth_error"}` and close. The
   hook's optional `roles` default to `["player"]` when omitted; standard roles
   are `player`, `observer` and `admin`, and role permissions are enforced
   server-side (for example `observer` may join and receive state/events but
   gameplay commands are rejected with `forbidden`). `hello` has no client role
   field. When no hook is configured, `hello.token` is ignored and the session
   is a `player`. With `hello.observer: true`, roles are always forced to
   `["observer"]` after authentication succeeds (section 2.3).
5. If `hello.transferTicket` is present (optional cross-world transfer
   credential, 1–256 chars, no control characters):
   - The server looks up the ticket hash in the destination world's outstanding
     transfer tickets. Unknown, already-used or wrong-world tickets produce
     `reject {reason: "transfer_invalid"}`; expired tickets produce
     `reject {reason: "transfer_expired"}`.
   - The ticket is bound to one `participantKey` and target world. If
     `hello.participantKey` is also present it must equal the ticket's
     participant; if omitted, the ticket supplies the participant identity.
     A mismatch is rejected with `transfer_invalid` without consuming the
     ticket (prevents cross-participant hijacking).
   - If the destination has an authentication hook (`AUTH_TOKEN`, accounts, or
     custom), normal authentication still runs first; the client should send
     its usual `hello.token` alongside `transferTicket`. The authenticated
     identity must match the ticket's participant.
   - On a successful join the ticket is consumed (single-use). A failed join
     (for example `participant_online` or a throwing join hook) leaves it
     unused until TTL expiry.
6. If `hello.participantKey` matches an already-active participant session, the
   server sends `reject {reason: "participant_online"}` and closes.
7. If the participant identity was omitted (and not supplied by the auth hook or
   transfer ticket), the server generates a guest key and returns it in
   `welcome.participantKey`. The key format is opaque; store it if you want to
   resume later.
8. On acceptance the server allocates a session (`sessionId`, `participantKey`,
   `connectedAtTick` and its resolved roles, stored server-side). If the world
   already contains an entity whose `ownerKey`
   equals the `participantKey` (for example from a saved world, a transferred
   entity imported before reconnect, or a previous connection), that entity is
   bound to the session automatically.
9. The game's join hook runs. It may create and bind an entity for the session.
   If joining fails (for example the game hook throws), the server sends
   `reject {reason: "join_failed"}` and closes the connection.
10. The server sends `welcome` with the resulting `entityId` (or `null` if no
    entity is bound).
11. On the next sync phase the session receives its first `state` message with
    `"full": true`, containing every currently visible entity.
12. A second `hello` on an already-joined connection produces
    `error {code: "already_joined"}`. The error is non-fatal: the connection
    stays open and the existing session continues unchanged.

Join and leave are processed synchronously by the server between simulation
ticks. On disconnect, the game's leave hook runs and the session is removed. The
kernel does not automatically destroy the participant's entity: a game may keep
it (so the same `participantKey` resumes it) or destroy/clean it in its leave
hook.

### 2.1 `participantKey` rules

- Optional in `hello`; when present it is a string of **1 to 128 characters**.
- Must not contain control characters `U+0000` through `U+001F` (including
  newline, tab, and NUL). Other characters, including Unicode text, are allowed.
- Must be unique among **currently active** sessions. A duplicate active key is
  rejected with `reject {reason: "participant_online"}`.
- Reusing the same key after the previous connection has closed resumes any
  entity still owned by that key in the world (the server auto-binds it; the
  game's join hook sees a non-null `entityId` and normally does not spawn a
  duplicate).
- When omitted, the server generates a key and returns it in
  `welcome.participantKey`. Without that key a later connection cannot resume
  the previous guest identity/entity.
- Version 2 supports an optional authentication hook. The reference server
  enables a shared join token when `AUTH_TOKEN` is set; clients then send
  `hello.token`. Authentication is a deployment/application concern: custom
  servers may plug arbitrary credential verification into the auth hook and may
  override the participant identity and roles it returns (omitted roles default
  to `["player"]`; `observer` is read-only; `admin` includes player commands and
  ops admin routes). `participantKey` itself remains an identity/resume key, not
  a credential.

### 2.2 Binary encoding negotiation

Binary encoding is negotiated once per connection and has no effect on JSON
connections:

1. While unjoined, the client sends a **JSON text frame** `hello` with
   `"encoding": "binary"` (optional `participantKey`/`token`/`transferTicket`
   as usual). Malformed JSON or a schema-invalid `hello` (including an
   unsupported `encoding` value) still produces a JSON
   `error {code: "invalid_message"}` and closes the connection, because
   negotiation did not succeed.
2. Once the JSON `hello` parses and validates, the server marks the connection
   as binary **before** processing the join, so the response to that `hello` —
   `welcome` on success, or `reject` (`protocol_mismatch`, `unauthorized`,
   `participant_online`, `transfer_*`, `join_failed`) on failure — is a binary
   WebSocket frame. The session's first `state` and every later server frame
   are binary too.
3. From that point onward, every client frame on the connection must be a
   WebSocket binary frame (`command`, `ping`, or a duplicate binary `hello`).
   A JSON text frame after negotiation produces `error {code:
   "invalid_message"}` encoded as a binary frame and closes the connection.
4. A binary frame before negotiation (including as the very first frame)
   produces a JSON `error {code: "invalid_message"}` and closes. A connection
   can never switch encoding after negotiation.
5. The binary frame codec, type ids, string table and per-message layouts are
   specified in section 3.3. Errors from codec validation use the normal
   `error {code: "invalid_message", message: "invalid_binary: ..."}` frame
   (binary on a binary connection) followed by close; oversized frames use
   `error {code: "message_too_large"}` and close code 1009.

The generated TypeScript `WorldClient` option `encoding: "binary"` performs
this handshake automatically (the hello is still sent as JSON text).

### 2.3 Read-only observer sessions

`hello.observer: true` opens a **read-only spectator session** for a client
that wants to watch the world without becoming a participant:

- `hello.participantKey` and `hello.transferTicket` must be omitted (schema
  rejection `invalid_message`). `hello.token` is still checked when the server
  has an authentication hook; the session's roles are forced to `["observer"]`.
- The server generates a fresh `observer-<N>` key in `welcome.participantKey`
  and always returns `welcome.entityId: null`. No entity is created, bound,
  resumed or owned; a game's join hook reads `SessionInfo.observer === true` and
  should only emit its public map/content events.
- Optional `hello.camera` (`{ x, y, space? }`, default `{ x: 0, y: 0, space:
  "default" }`) centers the session's area-of-interest query. The same view
  radius as a player session applies, and owner-only components remain hidden.
  Spatial entity presence/transform is public as for any viewer.
- Gameplay commands from an observer session are rejected with `forbidden`
  (or `commandResult { ok: false, error: "forbidden" }` when `requestId` is
  present). The world still emits its public events (for example `map`,
  `content`, `chat`) to observers.
- Observers never appear as visitors/players, never receive owner components
  or private records, and leave no world state behind: a world stepped with an
  observer connected serializes identically to a world without one.
- An observer connection cannot later switch to a player role: reconnect to
  join as a player. `hello.camera` is rejected unless `observer: true`.

```json
{
  "type": "hello",
  "protocol": 2,
  "observer": true,
  "camera": { "x": 64, "y": 64 },
  "deltaComponents": true
}
```

The generated SDK `buildHello` / `BuildHello` / `build_hello` builders accept
optional `observer` and `camera` arguments, and the TypeScript `WorldClient`
accepts `observer: true` plus `camera` in its options.

---

## 3. Message reference

All examples show valid JSON text frames.

### 3.1 Client → Server

#### `hello`

Request to join the world. Must be sent once per connection before any
`command`. Unknown top-level fields are rejected.

| Field            | Type    | Required | Description |
| ---------------- | ------- | -------- | ----------- |
| `type`           | string  | yes      | Must be `"hello"`. |
| `protocol`       | integer | yes      | Protocol version. Must be `2`; any other value yields `reject` with `reason: "protocol_mismatch"`. |
| `participantKey` | string  | no       | Stable participant identity, 1–128 chars, no control chars `U+0000`–`U+001F`. If omitted, the server generates a guest key (or uses the participant bound to `transferTicket`). |
| `token`          | string  | no       | Optional authentication credential, 1–512 chars, no control chars `U+0000`–`U+001F`. Required when the server has an authentication hook that demands it; ignored when no auth is configured. |
| `transferTicket` | string  | no       | Optional one-time cross-world transfer ticket, 1–256 chars, no control chars `U+0000`–`U+001F`, received in a `transfer` event from the source world. Single-use and TTL-bounded in destination ticks. Never logged. |
| `encoding`       | string  | no       | Optional wire encoding request: `"json"` (default) or `"binary"`. `"binary"` switches the connection to binary WebSocket frames after this JSON hello (section 1.1/2.2). Any other value is `invalid_message`. |
| `deltaComponents`| boolean | no       | Optional per-component delta replication negotiation (additive v2; default `false`). When `true`, later upserts for already-known entities are partial component/transform patches (`removedComponents`/`removedTransform` signal deletions) and the client must merge them into its entity cache. `full: true` first states and newly visible entities remain complete. Legacy/omitted clients keep receiving complete entities on every upsert. Must be a boolean if present. |
| `observer`       | boolean | no       | Optional read-only observer session (additive v2, default `false`). Opens a spectator session with no bound entity and role `observer`; mutually exclusive with `participantKey` and `transferTicket`. Commands are forbidden; `welcome.participantKey` is a generated `observer-*` key and `welcome.entityId` is `null` (section 2.3). |
| `camera`         | object  | no       | Optional AOI anchor for an observer session (requires `observer: true`): `{ "x": number, "y": number, "space"?: string }` with finite `x`/`y` and optional 1–64 char `space` without control characters. Defaults to `{ x: 0, y: 0, space: "default" }`. Must be omitted for non-observer sessions. |

With a participant key:

```json
{
  "type": "hello",
  "protocol": 2,
  "participantKey": "alice"
}
```

With a join token (server started with `AUTH_TOKEN`):

```json
{
  "type": "hello",
  "protocol": 2,
  "participantKey": "alice",
  "token": "shared-secret-token"
}
```

Without a participant key (request a generated guest key):

```json
{
  "type": "hello",
  "protocol": 2
}
```

Negotiating the optional binary encoding (JSON hello; subsequent frames binary):

```json
{
  "type": "hello",
  "protocol": 2,
  "participantKey": "alice",
  "encoding": "binary"
}
```

Negotiating component-delta replication (can be combined with `encoding`):

```json
{
  "type": "hello",
  "protocol": 2,
  "participantKey": "alice",
  "deltaComponents": true
}
```

Reconnecting to the destination world with a one-time transfer ticket (the
ticket's bound participant identity is used if `participantKey` is omitted; if
the destination requires auth, include `token` as usual):

```json
{
  "type": "hello",
  "protocol": 2,
  "participantKey": "alice",
  "transferTicket": "8Kd...one-time-random-ticket..."
}
```

Read-only observer session anchored at a camera position:

```json
{
  "type": "hello",
  "protocol": 2,
  "observer": true,
  "camera": { "x": 64, "y": 64 }
}
```

#### `command`

Sends a gameplay command to the game module. Commands are queued and executed on
the next simulation tick, before that tick's systems run.

| Field       | Type   | Required | Description |
| ----------- | ------ | -------- | ----------- |
| `type`      | string | yes      | Must be `"command"`. |
| `name`      | string | yes      | Command name, 1–64 characters. Must match a command registered by the game. |
| `payload`   | any JSON value | no  | Optional command argument: object, array, string, number, boolean, or `null`. The game validates the payload; an invalid payload may be ignored. |
| `requestId` | string | no       | Optional client-chosen correlation id, 1–64 chars, no control chars `U+0000`–`U+001F`. When present, the server sends exactly one `commandResult` for this command (success or error). |

With an object payload (the demo game's `move` command):

```json
{
  "type": "command",
  "name": "move",
  "payload": { "dx": 1, "dy": 0 }
}
```

With a request id for acknowledgement:

```json
{
  "type": "command",
  "name": "craft",
  "payload": { "recipeId": "axe" },
  "requestId": "r42"
}
```

Without a payload:

```json
{
  "type": "command",
  "name": "ping_world"
}
```

Command processing rules:

- A participant may queue at most `maxCommandsPerTick` commands between steps
  (default **8**). Excess commands from that participant are dropped and logged
  by the server. If an excess command carried a `requestId`, the server immediately
  sends `commandResult {ok: false, error: "rate_limited"}`; commands without a
  `requestId` are dropped silently.
- On each tick, queued commands for each participant are drained in arrival
  order and passed to the matching handler. They take effect before the tick's
  systems run and are observed in that tick's state sync.
- Role authorization happens after schema validation and the per-tick rate
  limit, before a command is queued: sessions whose roles do not grant gameplay
  commands (for example `observer` or an unknown/custom role) are forbidden.
  Forbidden commands never reach game handlers and do not mutate world state.
  With a `requestId` the server immediately sends
  `commandResult {ok: false, error: "forbidden"}`; without a `requestId` it sends
  the legacy non-fatal `error {code: "forbidden"}` frame. The connection stays
  open, and state/events continue to be delivered.
- Unknown command names: with a `requestId` the server sends
  `commandResult {ok: false, error: "unknown_command"}` (no legacy `error`
  frame); without a `requestId` it sends the legacy `error {code: "unknown_command"}`.
  The connection stays open in both cases.
- If a command handler throws, the server logs the error and continues the tick.
  With a `requestId` it sends `commandResult {ok: false, error: "handler_error"}`;
  without one no error frame is sent.
- With a `requestId`, a successfully dispatched command (handler invoked and
  returned normally) produces `commandResult {ok: true}` at the tick it ran.
  Gameplay outcome (insufficient materials, cooldowns, etc.) is still reported
  through `state` updates, `events`, and `notice` events — `commandResult.ok`
  only confirms dispatch. Commands without `requestId` receive no result.

#### `ping`

Application-level liveness/clock probe. Allowed at any time: before `hello`,
after joining, or while unjoined. Never closes the connection.

| Field  | Type   | Required | Description |
| ------ | ------ | -------- | ----------- |
| `type` | string | yes      | Must be `"ping"`. |
| `t`    | number | no       | Any finite client-chosen value (commonly a timestamp). Echoed back in `pong.t` when present. |

With `t`:

```json
{ "type": "ping", "t": 1767000000123 }
```

Without `t`:

```json
{ "type": "ping" }
```

### 3.2 Server → Client

#### `welcome`

Sent once when a `hello` is accepted, before any `state` for that session.

| Field            | Type           | Required | Description |
| ---------------- | -------------- | -------- | ----------- |
| `type`           | string         | yes      | `"welcome"`. |
| `protocol`       | integer        | yes      | Server protocol version, always `2` in this version. Clients should verify it equals `2`. |
| `sessionId`      | string         | yes      | Opaque identifier for this connection's session. Changes on every new connection; do not use it to resume. |
| `participantKey` | string         | yes      | The participant key for the session: either the key sent in `hello`, the server-generated guest key, or a generated `observer-*` key for observer sessions. |
| `entityId`       | integer / null | yes      | Entity bound to this session, or `null` if none is bound (yet). May be auto-bound from an existing entity owned by `participantKey`, or assigned by the game's join hook. Always `null` for observer sessions. |
| `tick`           | integer        | yes      | World tick at the time of joining. |
| `tickRate`       | number         | yes      | Simulation ticks per second (default `20`). One tick step is `dtMs = 1000 / tickRate` milliseconds. |

```json
{
  "type": "welcome",
  "protocol": 2,
  "sessionId": "sess_7f3a2c",
  "participantKey": "alice",
  "entityId": 6,
  "tick": 0,
  "tickRate": 20
}
```

A guest welcome with no bound entity yet:

```json
{
  "type": "welcome",
  "protocol": 2,
  "sessionId": "sess_91b0e4",
  "participantKey": "guest_5c1d9a",
  "entityId": null,
  "tick": 12,
  "tickRate": 20
}
```

#### `reject`

Sent in response to a refused `hello`. The connection is closed immediately
afterwards; no session is created and no `welcome` or `state` follows.

| Field    | Type   | Required | Description |
| -------- | ------ | -------- | ----------- |
| `type`   | string | yes      | `"reject"`. |
| `reason` | string | yes      | Machine-readable rejection reason (see table). |

| `reason`             | Meaning | Connection |
| -------------------- | ------- | ---------- |
| `protocol_mismatch`  | `hello.protocol` is not the server's protocol version (`2`). | Closed after `reject`. |
| `unauthorized`       | Authentication was required and `hello.token` was missing or invalid. | Closed after `reject`. |
| `auth_error`         | The configured authentication hook threw or returned an invalid identity. | Closed after `reject`. |
| `participant_online` | Another active session already uses this `participantKey`. | Closed after `reject`. |
| `join_failed`        | The server failed to accept the join (for example the game's join hook threw). | Closed after `reject`. |
| `transfer_invalid`   | `hello.transferTicket` is unknown, already used, not valid for this world, or does not match the supplied/authenticated participant. | Closed after `reject`. |
| `transfer_expired`   | `hello.transferTicket` has expired (TTL in destination ticks). | Closed after `reject`. |

Clients should branch on `reason` and treat unrecognized reasons as a generic
join refusal.

```json
{ "type": "reject", "reason": "participant_online" }
```

```json
{ "type": "reject", "reason": "protocol_mismatch" }
```

```json
{ "type": "reject", "reason": "unauthorized" }
```

```json
{ "type": "reject", "reason": "join_failed" }
```

#### `state`

Authoritative world snapshot or per-session delta. Sent during the server's
sync phase; at most one `state` per session per tick.

| Field     | Type                      | Required | Description |
| --------- | ------------------------- | -------- | ----------- |
| `type`    | string                    | yes      | `"state"`. |
| `tick`    | integer                   | yes      | World tick this sync corresponds to. |
| `full`    | boolean                   | no       | `true` for the first state after joining: the client must replace its whole entity cache with `upsert`. Omitted (treat as `false`) on later delta states. |
| `upsert`  | object (id → `WireEntity`) | yes     | Entities that are newly visible or whose wire state changed since the last state sent to this session. Always present; may be `{}`. Object keys are entity ids as decimal strings. For legacy sessions each value is complete; for `hello.deltaComponents` sessions, upserts for entities already sent to this session are partial patches. |
| `remove`  | array of integers         | yes      | Entity ids that are no longer visible or were destroyed. Always present; may be `[]`. |
| `events`  | array of `WireEvent`      | no       | Transient events queued for this session since its previous state. Omitted when there are none. |

**`WireEntity`** (value in `upsert`):

| Field               | Type      | Required | Description |
| ------------------- | --------- | -------- | ----------- |
| `id`                | integer   | yes      | Entity id (same as its `upsert` key and snapshot/remove id). |
| `kind`              | string    | yes      | Entity kind (game-defined, e.g. `"player"` or `"orb"`). Always present (even on partial delta upserts). |
| `transform`         | object    | no       | Present for spatial entities: `{ "x": number, "y": number, "space": string }`. Omitted for global entities (no transform). In negotiated delta mode on an already-known entity it is present only when the transform was added/changed; absence means "unchanged, keep cached transform". |
| `components`        | object    | yes      | Map of component name → JSON value. Legacy sessions (and `full: true` / newly visible entities in delta mode) receive the complete replicated component set for this viewer. In negotiated delta mode on an already-known entity, this is a patch containing only added/changed components (possibly `{}`); unchanged cached components are kept and deleted names are listed in `removedComponents`. Never contains `null` sentinels for deletions. |
| `removedComponents` | string[]  | no       | Delta upserts only: component names that were deleted or became non-replicated for this viewer since the previous state sent to this session. Omitted when empty. Clients delete these keys from the cached entity's `components`. |
| `removedTransform`  | boolean   | no       | Delta upserts only: `true` when the entity's transform was removed (it became global). Clients delete the cached `transform`. Omitted otherwise. |

**`WireEvent`**:

| Field     | Type   | Required | Description |
| --------- | ------ | -------- | ----------- |
| `name`    | string | yes      | Game-defined event name (e.g. `"collected"`) or the kernel `"transfer"` event. |
| `payload` | any JSON value | no | Optional game-defined event payload (for `transfer`: see below); omitted if the game emitted no payload. |

**Kernel `transfer` event.** When a participant is transferred to another
world, the source server queues an event named `"transfer"` on the participant's
session and flushes it immediately in a `state` message (tick = current source
tick, empty `upsert`/`remove`, `events: [{name:"transfer", payload:...}]`), then
closes the source connection with WebSocket close code **4002** and reason
`"transferred"`:

```json
{
  "name": "transfer",
  "payload": {
    "targetWorldId": "beta",
    "ticket": "8Kd...one-time-random-ticket...",
    "expiresAtTick": 1200,
    "endpoint": "wss://example.com/worlds/beta"
  }
}
```

- `targetWorldId` (string, required): destination world id in the same sharded
  cluster/gateway.
- `ticket` (string, required): one-time random credential for the destination's
  `hello.transferTicket`; never log it. The source's own state/entity is already
  removed when the event is delivered.
- `expiresAtTick` (integer, optional): destination world tick after which the
  ticket is rejected with `reject {reason:"transfer_expired"}`. Clients should
  reconnect promptly.
- `endpoint` (string, optional): client-facing endpoint hint when configured;
  when omitted, connect to the same gateway using
  `/worlds/<targetWorldId>` (or the shard router's public base URL).

Reconnect flow: close/ignore the source connection -> connect to
`ws://<gateway>/worlds/<targetWorldId>` -> send `hello` with
`transferTicket` (plus `participantKey` and `token` if normally used). The
destination materialized the participant's owned entity during the handoff, so
the ticket join binds the preserved entity (`welcome.entityId`) and the first
`state` (`full: true`) reflects the transferred components. Tickets are
single-use: a second join attempt with the same ticket is rejected with
`transfer_invalid`.

Full state (first state after join; abridged — a real full state contains every
currently visible entity, here only orb `1` and player `6` are shown):

```json
{
  "type": "state",
  "tick": 1,
  "full": true,
  "upsert": {
    "1": {
      "id": 1,
      "kind": "orb",
      "transform": { "x": 3, "y": 0, "space": "default" },
      "components": { "Orb": { "value": 1 } }
    },
    "6": {
      "id": 6,
      "kind": "player",
      "transform": { "x": -3, "y": 0, "space": "default" },
      "components": {
        "Player": { "color": "#4ade80" },
        "Score": { "value": 0 }
      }
    }
  },
  "remove": []
}
```

Delta state with an update, a removal, and an event (the player moved and
collected orb `1`):

```json
{
  "type": "state",
  "tick": 2,
  "upsert": {
    "6": {
      "id": 6,
      "kind": "player",
      "transform": { "x": -2.7, "y": 0, "space": "default" },
      "components": {
        "Player": { "color": "#4ade80" },
        "Score": { "value": 1 }
      }
    }
  },
  "remove": [1],
  "events": [
    { "name": "collected", "payload": { "entityId": 6, "value": 1 } }
  ]
}
```

Event-only state (nothing visible changed, but an event is queued):

```json
{
  "type": "state",
  "tick": 3,
  "upsert": {},
  "remove": [],
  "events": [
    { "name": "collected", "payload": { "entityId": 6, "value": 1 } }
  ]
}
```

##### State synchronization semantics

**Visibility / area of interest (AOI).** For each session:

- The **viewer** is the session's bound entity if it exists and has a transform.
- A session with a spatial viewer sees:
  1. every entity with a transform in the viewer's `space` whose Euclidean
     distance to the viewer is `<= viewRadius` (inclusive; `viewRadius` is a
     server setting, default `32` world units, possibly `Infinity` meaning the
     whole space);
  2. every **global** entity (no transform), in any space;
  3. the viewer's own bound entity, always (even if no transform).
- A session with no bound transform (no bound entity, or its bound entity has no
  transform) sees all global entities plus its own bound entity (if any). It
  does not see other entities that have transforms.
- Entities with no transform are global and are not part of spatial queries.

**Component replication.** For each visible entity, `WireEntity.components`
contains only components whose replication policy allows this viewer:

- `replicated: true` — included for every session that can see the entity.
- `replicated: "owner"` — included only when
  `entity.ownerKey === session.participantKey`.
- `replicated: false` / unspecified — server-only, never sent.

An entity that has a transform is always present in the wire state (its
position is observable). A **global** entity (no transform) that has no
components replicated to this viewer is omitted entirely from `upsert`.

**Full vs delta.**

- The first `state` sent to a session has `"full": true`. It lists every entity
  currently visible to that session in `upsert` (`remove` is `[]`). The client
  must clear its entity cache and use `upsert` as the new cache. A full state is
  always complete, even for `hello.deltaComponents` sessions.
- Later states are deltas (`full` omitted). `upsert` contains only entities that
  are newly visible to this session or whose wire state changed since the
  previous state sent to this session.
- **Legacy sessions** (`hello.deltaComponents` omitted or `false`): every upsert
  value is the entity's **complete** wire state; replace the cached entity as a
  whole. This is unchanged from earlier v2 behavior.
- **Negotiated delta sessions** (`hello.deltaComponents: true`): an upsert for
  an entity the session has not received before (newly visible via AOI enter,
  newly created, or first state after (re)connect) is **complete** (transform +
  all replicated components for this viewer). An upsert for an
  already-known entity is a **partial patch**:
  - `id` and `kind` are always present;
  - `transform` is present only when created or changed (add/update; removal is
    signalled by `removedTransform: true`);
  - `components` contains only components added or changed since the last state
    sent to this session (possibly `{}`);
  - `removedComponents` (when non-empty) lists component names deleted from the
    entity or no longer replicated to this viewer (for example an
    `"owner"`-replicated component after ownership transfer).
  - The server tracks per-entity per-component versions and per-session sent
    names/versions, so an in-place mutation of a component value, addition,
    removal, ownership change or transform-only change sends only the affected
    pieces. Transform-only changes send `transform` with `components: {}`.
    Components declaring a `replicateEveryTicks` cadence (e.g. town
    `AnimalLifecycle`, every 10 ticks) coalesce off-cadence changes until the
    next cadence tick; full states/newly visible entities carry current values.
- **Transport compression**: servers enable WebSocket `permessage-deflate`
  (threshold 1024 bytes); RFC 6455 clients that request it (browsers/`ws`
  default) receive compressed frames transparently. Bandwidth metrics count
  uncompressed frame bytes.
- `remove` lists ids that left visibility (for example the viewer moved to
  another space or another entity moved out of range) or were destroyed.
- `state` is **skipped** for a session when there is nothing to upsert, nothing
  to remove, and no queued events. Do not expect an empty state every tick.
- **Events** queued for a session (via the game's `emitTo` / `emitAll`) are
  delivered in order, attached to that session's next `state` message
  (`events`). If there are events but no entity changes, the server still sends
  a `state` with `upsert: {}`, `remove: []`, and `events`. Events are transient:
  they are not replayed after reconnect, and they do not feed back into world
  state.
- If a bound entity is destroyed, the session becomes unbound (`entityId` becomes
  `null` internally); the destroyed entity is removed from the client cache via
  `remove`. A game may later create and bind a replacement entity, which appears
  as a normal upsert with a new id.

Suggested client cache update (handles both legacy complete upserts and
negotiated partial upserts):

```text
on state(msg):
  if msg.full === true:
    cache.clear()
  for id in msg.remove:
    cache.delete(id)
  for (key, entity) in msg.upsert:
    existing = cache.get(entity.id)
    if existing is missing:
      cache.set(entity.id, entity)             # complete for new entities
    else:
      merged = copy(existing)                  # keep id/kind/transform
      merged.kind = entity.kind
      if entity.transform is present:
        merged.transform = entity.transform
      if entity.removedTransform === true:
        delete merged.transform
      merged.components = shallowCopy(existing.components)
      for (name, value) in entity.components:
        merged.components[name] = value
      for name in entity.removedComponents ?? []:
        delete merged.components[name]
      cache.set(entity.id, merged)
  if msg.events:
    for event in msg.events:
      dispatch(event.name, event.payload)
```

Legacy complete upserts are safe under the same merge (every replicated
component is present and overwritten); only keys deleted from a complete legacy
entity would differ, which is why legacy servers never send partial patches.
The reference SDKs (`WorldClient` TS/Godot) and browser clients negotiate
`deltaComponents: true` by default and implement this merge.

#### `commandResult`

Sent only for commands that included a `requestId`. Exactly one `commandResult`
is produced per such command, matching the `requestId` and `name`.

| Field       | Type    | Required | Description |
| ----------- | ------- | -------- | ----------- |
| `type`      | string  | yes      | `"commandResult"`. |
| `requestId` | string  | yes      | The `requestId` sent with the command. |
| `name`      | string  | yes      | The command name sent with the command. |
| `ok`        | boolean | yes      | `true` when the handler was invoked and returned normally; `false` otherwise. |
| `error`     | string  | no       | Stable error code when `ok` is `false`: `rate_limited`, `unknown_command`, `handler_error`, or `forbidden`. Omitted when `ok` is `true`. |
| `tick`      | integer | yes      | World tick at which the command was handled (or, for `rate_limited` or `forbidden`, the current tick when rejected at receipt). |

`ok: true` only confirms dispatch; gameplay outcomes are still communicated via
`state` updates and `events` (for example `notice`, `gather`, `craft`).

```json
{ "type": "commandResult", "requestId": "r42", "name": "craft", "ok": true, "tick": 128 }
```

```json
{ "type": "commandResult", "requestId": "r43", "name": "craft", "ok": false, "error": "rate_limited", "tick": 128 }
```

```json
{ "type": "commandResult", "requestId": "r44", "name": "craft", "ok": false, "error": "forbidden", "tick": 128 }
```

#### `pong`

Response to a JSON `ping`. Sent at any time a `ping` is received.

| Field  | Type   | Required | Description |
| ------ | ------ | -------- | ----------- |
| `type` | string | yes      | `"pong"`. |
| `t`    | number | no       | Echo of `ping.t` if the client supplied one; omitted otherwise. |
| `tick` | integer | yes     | Current world tick when the `pong` was produced. |

```json
{ "type": "pong", "t": 1767000000123, "tick": 57 }
```

```json
{ "type": "pong", "tick": 57 }
```

#### `error`

Protocol or command error report.

| Field     | Type   | Required | Description |
| --------- | ------ | -------- | ----------- |
| `type`    | string | yes      | `"error"`. |
| `code`    | string | yes      | Machine-readable error code (see table). Branch on this, not on `message`. |
| `message` | string | yes      | Human-readable detail for logs/debugging. Not a stable contract. |

| `code`               | When | Connection |
| -------------------- | ---- | ---------- |
| `invalid_message`    | Inbound frame is malformed JSON, a malformed/truncated binary frame, the wrong frame kind for the negotiated encoding, or fails schema validation (unknown type, missing/invalid field, unknown top-level field, etc.). `message` carries the parser detail (for malformed JSON the parser detail string is `invalid_json`; for schema failures it starts with `invalid_message: <path>: <reason>`; for binary codec failures it starts with `invalid_binary: <detail>`). | Server sends `error`, then closes the connection. |
| `message_too_large`  | Inbound text frame exceeds `maxMessageBytes` UTF-8 bytes (default 65536), or a binary frame exceeds it in byte length. | Server sends `error`, then closes the connection (WebSocket close code 1009). |
| `not_joined`         | A `command` (any non-`hello`, non-`ping` message) arrives before the connection completed `hello`/`welcome`. | Server sends `error`, then closes the connection. |
| `already_joined`     | A second `hello` arrives on a connection that is already joined. | Connection **stays open** and joined; the duplicate `hello` is ignored. |
| `unknown_command`    | A `command` without a `requestId` names a command the game has not registered. Sent while processing the command queue on a tick. | Connection **stays open**; the command is ignored. With a `requestId`, `commandResult {ok:false, error:"unknown_command"}` is sent instead of `error`. |
| `forbidden`          | A `command` without a `requestId` came from a session whose roles lack gameplay command permission (for example `observer` or an unknown/custom role). Sent immediately after rate-limit checks. | Connection **stays open**; the command is ignored and state/events continue. With a `requestId`, `commandResult {ok:false, error:"forbidden"}` is sent instead of `error`. |

Notes:

- Exceeding `maxCommandsPerTick` drops excess commands with a server-side log;
  commands without a `requestId` get no frame, commands with a `requestId` get
  an immediate `commandResult {ok:false, error:"rate_limited"}`.
- Errors thrown by game systems or command handlers are logged by the server and
  never crash the simulation loop; dispatch errors are reported via `commandResult`
  when the command carried a `requestId`.
- Fatal protocol/transport errors (`invalid_message`, `message_too_large`,
  `not_joined`) send the `error` frame and then close the WebSocket. Reconnect
  and perform the handshake again. Only `message_too_large` fixes a specific
  close code (`1009`); otherwise the close code/reason is implementation-defined
  — rely on `error.code` (or `reject.reason`).
- `reject` (handshake refusal) is likewise followed by connection close.
- Non-fatal errors are `unknown_command`, `forbidden` and `already_joined`: the
  connection remains open (and, for `already_joined`, remains joined).
- A client receiving `invalid_message`, `message_too_large`, or `not_joined`
  should not retry the same frame blindly; it indicates a bug or protocol
  mismatch and the connection is being closed.

```json
{ "type": "error", "code": "invalid_message", "message": "invalid_json" }
```

```json
{
  "type": "error",
  "code": "invalid_message",
  "message": "invalid_message: protocol: Invalid input: expected number, received string"
}
```

```json
{
  "type": "error",
  "code": "message_too_large",
  "message": "Message exceeds maximum size of 65536 bytes"
}
```

```json
{
  "type": "error",
  "code": "not_joined",
  "message": "Expected hello before \"command\""
}
```

```json
{ "type": "error", "code": "already_joined", "message": "Already joined" }
```

```json
{
  "type": "error",
  "code": "unknown_command",
  "message": "Unknown command \"dance\""
}
```

### 3.3 Binary frame encoding (optional, `hello.encoding: "binary"`)

Reference implementation: `src/protocol/binary.ts` (also emitted as
`sdk/ts/binary.ts` by `scripts/generate-sdk.ts`). The encoding is deterministic
for a given message value and key insertion order.

#### 3.3.1 Frame header and primitives

```text
byte 0      0x50 'P'
byte 1      0x57 'W'
byte 2      0x01 binary format version (BINARY_FORMAT_VERSION)
byte 3      message type id (see below)
bytes 4..   message payload (no separate length prefix; frame boundary is the
            WebSocket message; trailing bytes are rejected)
```

Message type ids:

| Direction | Type | Id |
| --------- | ---- | -- |
| Client → Server | `hello` | `0x01` |
| Client → Server | `command` | `0x02` |
| Client → Server | `ping` | `0x03` |
| Server → Client | `welcome` | `0x81` |
| Server → Client | `reject` | `0x82` |
| Server → Client | `state` | `0x83` |
| Server → Client | `commandResult` | `0x84` |
| Server → Client | `pong` | `0x85` |
| Server → Client | `error` | `0x86` |

Primitives (all multi-byte integers are little-endian/LEB128):

- **`uvarint`**: unsigned LEB128 over 1–8 bytes, canonical (overlong forms such
  as `0x80 0x00` are rejected), values up to `Number.MAX_SAFE_INTEGER`.
  Used for ticks, ids, counts and string lengths.
- **String**: per-frame string table. First occurrence:
  `0x05 uvarint(byteLength) utf8Bytes` (strict UTF-8; invalid UTF-8 rejected;
  added to the table in encounter order). Repeated occurrence:
  `0x06 uvarint(tableIndex)`. Out-of-range indices are rejected. Object keys
  and component/event names use the same string encoding.
- **Number** (typed numeric positions such as transform `x`/`y`, `tickRate`,
  `ping.t`, and generic JSON numbers): small integers are immediate:
  - `0x10..0x3F` = integers `0..47` (byte value minus `0x10`);
  - `0x40..0x5F` = integers `-1..-32` (negative of byte value minus `0x3F`);
  - `0x03 uvarint(zigzag(n))` for other safe integers in
    `[-4503599627370495, 4503599627370495]`;
  - `0x04 float64LE` for other finite numbers (non-finite floats are rejected
    on decode).
- **Generic JSON value** (used for `command.payload`, `WireEntity.components`
  values, `WireEvent.payload`):
  - `0x00` null, `0x01` false, `0x02` true;
  - numbers as above (encoder maps non-finite generic numbers to null like
    `JSON.stringify`; `-0` becomes `0`);
  - strings as above;
  - `0x07 uvarint(count)` followed by `count` values (array);
  - `0x08 uvarint(pairCount)` followed by `pairCount` × (`string` key, value)
    (object; encoder preserves key insertion order and omits properties whose
    value is `undefined`/function/symbol; arrays encode those as null).
  - Nesting depth is limited to 64 (encode throws/decode rejects with
    `invalid_binary` above the limit). Object keys are decoded with safe own
    property definitions (no prototype pollution).

#### 3.3.2 Message layouts

Layouts list fields in exact wire order; `[x]` means present only when the
corresponding flag bit is set. Optional fields follow the JSON rules (absent
fields are omitted, not null, unless explicitly nullable).

- **`hello` (`0x01`)**: `flags:u8` (bit0 `participantKey`, bit1 `token`,
  bit2 `transferTicket`, bit3 `encoding`, bit4 `deltaComponents`),
  `protocol:Number`, `[participantKey:string]`, `[token:string]`,
  `[transferTicket:string]`, `[encoding:u8 (0="json", 1="binary")]`,
  `[deltaComponents:u8 (0=false, 1=true)]`.
- **`command` (`0x02`)**: `flags:u8` (bit0 `payload`, bit1 `requestId`),
  `name:string`, `[payload:value]`, `[requestId:string]`.
- **`ping` (`0x03`)**: `flags:u8` (bit0 `t`), `[t:Number]`.
- **`welcome` (`0x81`)**: `protocol:uvarint`, `sessionId:string`,
  `participantKey:string`, `entityFlag:u8` (`0` = `entityId: null`, `1` =
  `entityId:uvarint`), `tick:uvarint`, `tickRate:Number`.
- **`reject` (`0x82`)**: `reason:string`.
- **`state` (`0x83`)**: `tick:uvarint`, `flags:u8` (bit0 `full: true` present,
  bit1 `events` present), `upsertCount:uvarint`, then for each upserted entity:
  `entityFlags:u8` (bit0 transform present, bit1 `removedComponents` present,
  bit2 `removedTransform` true), `id:uvarint` (positive safe integer; the JSON
  upsert key is `String(id)` and must equal `entity.id`), `kind:string`,
  `[transformX:Number transformY:Number space:string]`, `componentCount:uvarint`,
  then `componentCount` × (`name:string`, `value:value`); if bit1 is set:
  `removedCount:uvarint`, then `removedCount` × `name:string`; then
  `removeCount:uvarint`, then `removeCount` × `id:uvarint` (positive); if the
  events flag is set: `eventCount:uvarint`, then `eventCount` × (`name:string`,
  `payloadFlag:u8` (`0` absent / `1` present), `[payload:value]`). Empty
  `remove`/`events`/`upsert` are still encoded with count 0; `full` absent
  encodes as flags bit0=0; `events` absent vs `[]` is preserved by bit1;
  `removedComponents: []` vs omitted is preserved by entityFlags bit1 and
  `removedTransform: true` by bit2 (false/absent both encode as bit2=0).
- **`commandResult` (`0x84`)**: `flags:u8` (bit0 `ok`, bit1 `error`),
  `requestId:string`, `name:string`, `tick:uvarint`, `[error:string]`.
- **`pong` (`0x85`)**: `flags:u8` (bit0 `t`), `tick:uvarint`, `[t:Number]`.
- **`error` (`0x86`)**: `code:string`, `message:string`.

#### 3.3.3 Validation limits and errors

- The frame is checked against `maxMessageBytes` before decoding (byte length).
- Decoder rejects with `invalid_binary: <detail>` (mapped to
  `error {code: "invalid_message"}`): frames shorter than 4 bytes, bad magic,
  unsupported version, unknown/wrong-direction type id, truncated fields,
  trailing bytes, non-canonical/overflowing/overlong varints, invalid UTF-8,
  invalid string-ref indices, unknown flag bits/tags, reserved/invalid flag
  values, non-finite float64, impossible counts (larger than remaining frame
  bytes allow), nesting depth > 64, non-positive entity/remove ids, and state
  upsert keys not matching entity ids on encode.
- Decoder operand errors never include raw payload contents, never throw out of
  the server message loop and never allocate unbounded containers. Client
  messages are afterwards validated with the same schema as JSON; errors keep
  the `invalid_message: <path>: <reason>` wording.
- A client-side decoder should treat any `{ok:false}` binary decode as a
  protocol error (`clientError` in the reference SDK) and not apply the frame.

---

## 4. Timing model

- The server runs a fixed-tick simulation. Default `tickRate` is `20` ticks per
  second, so `dtMs = 1000 / tickRate = 50` ms. `welcome.tickRate` tells the
  client the active rate.
- Each server tick:
  1. Tick counter advances.
  2. Queued client commands are drained per participant in arrival order and
     dispatched to game handlers (up to `maxCommandsPerTick`, default 8, per
     participant between steps). Forbidden commands are rejected on receipt
     before queueing (see command processing rules).
  3. Game systems run in declared order.
  4. Sync phase: sessions whose bound entity vanished are unbound, replicated
     wire states are rebuilt, per-session visibility/deltas are computed, and
     `state` messages are sent to sessions that need one.
  5. Per-tick command counters reset.
- Join, leave, `hello`, `ping`, and frame validation happen as connections and
  frames are processed by the transport, between ticks. `welcome`, `reject`,
  `pong`, and `error` are sent immediately in response to the triggering frame;
  `state` is sent during the sync phase.
- There is no client prediction, lag compensation or UDP/WebRTC transport in
  version 2. The server is authoritative; clients render the latest state cache.
  JSON is the default wire encoding; the optional per-connection binary codec
  (section 1.1/3.3) changes only framing, not timing or semantics.

---

## 5. Example client flows

### 5.1 Join, move, and observe sync

The demo game (`games/demo`, game id `"demo"`) is used for the concrete values
below. Its arena is `[-64, 64]` on both axes in space `"default"`; the `move`
command accepts `{dx, dy}` (finite numbers, vector length clamped to 1) and sets
the movement intent applied each tick at 6 units/second (0.3 units per tick at
20 Hz). Players collect orbs within 1.0 unit and the game emits a `collected`
event with payload `{entityId, value}` where `value` is the player's new score.

1. Open a WebSocket connection.
2. Send:

   ```json
   { "type": "hello", "protocol": 2, "participantKey": "alice" }
   ```

3. Receive `welcome` (bound player entity id `6`, placeholder `sessionId`):

   ```json
   {
     "type": "welcome",
     "protocol": 2,
     "sessionId": "sess_7f3a2c",
     "participantKey": "alice",
     "entityId": 6,
     "tick": 0,
     "tickRate": 20
   }
   ```

4. Receive the first `state` with `"full": true` containing all visible
   entities (orbs and the player). Replace the local cache with `upsert`.
5. Send a movement command:

   ```json
   { "type": "command", "name": "move", "payload": { "dx": 1, "dy": 0 } }
   ```

6. On the next tick (`dtMs = 50` ms), the player moves `1 * 6 * 0.05 = 0.3`
   units in x. If the server sync sees a change, it sends a delta state:

   ```json
   {
     "type": "state",
     "tick": 2,
     "upsert": {
       "6": {
         "id": 6,
         "kind": "player",
         "transform": { "x": -2.7, "y": 0, "space": "default" },
         "components": {
           "Player": { "color": "#4ade80" },
           "Score": { "value": 0 }
         }
       }
     },
     "remove": []
   }
   ```

   (The player spawned at `x = -3`; after one tick at 0.3 units/tick it is at
   `x = -2.7`.)

7. When the player reaches the orb at `(3, 0)` on the twentieth movement tick
   (tick 21), that state removes the orb id in `remove`, updates the player's
   `Score` and transform in `upsert`, and includes `events`, for example:

   ```json
   {
     "type": "state",
     "tick": 21,
     "upsert": {
       "6": {
         "id": 6,
         "kind": "player",
         "transform": { "x": 3, "y": 0, "space": "default" },
         "components": {
           "Player": { "color": "#4ade80" },
           "Score": { "value": 1 }
         }
       }
     },
     "remove": [1],
     "events": [
       { "name": "collected", "payload": { "entityId": 6, "value": 1 } }
     ]
   }
   ```

   (Coordinates are shown rounded; the wire values are JSON numbers.)

8. Optionally send `{ "type": "ping", "t": 123 }` at any time and receive
   `{ "type": "pong", "t": 123, "tick": <current tick> }`.
9. On disconnect, the session ends. In the demo game the player entity remains
   in the world under `ownerKey: "alice"`.

### 5.2 Reconnect and resume

1. The WebSocket drops (or the client closes it). The server runs its leave hook
   and removes the session; in the demo game the player entity is kept.
2. Open a new WebSocket and send the **same** participant key:

   ```json
   { "type": "hello", "protocol": 2, "participantKey": "alice" }
   ```

3. The server finds the existing entity owned by `"alice"` and binds it
   automatically. The game's join hook sees a non-null `entityId` and does not
   spawn a duplicate.
4. `welcome` returns the same `entityId` (`6`) and a **new** `sessionId`:

   ```json
   {
     "type": "welcome",
     "protocol": 2,
     "sessionId": "sess_c40d11",
     "participantKey": "alice",
     "entityId": 6,
     "tick": 340,
     "tickRate": 20
   }
   ```

5. The next `state` has `"full": true`; the client discards its previous cache
   and rebuilds it from this full state. Previously emitted transient events are
   not replayed.
6. If the old connection were still active (for example a half-open socket the
   server has not yet noticed), the same `hello` would receive
   `reject {reason: "participant_online"}` and close. Wait for the old session
   to be cleaned up (or use a different key) before retrying.
7. If the client connects without a `participantKey`, the server generates a
   new guest key and (in the demo) spawns a new player; the old entity is not
   resumed.

### 5.3 Error handling examples

- Sending `{"type":"command","name":"move"}` before `hello`:
  `error {code: "not_joined"}` then connection close.
- Sending `{"type":"hello","protocol":2}`:
  `reject {reason: "protocol_mismatch"}` then connection close.
- Sending malformed JSON `{`:
  `error {code: "invalid_message", message: "invalid_json"}` then close.
- Sending a frame larger than `maxMessageBytes`:
  `error {code: "message_too_large"}` then close (close code 1009).
- Sending a second `hello` on an already-joined connection:
  `error {code: "already_joined"}`; the connection stays open and joined.
- Sending a command with an unregistered name while joined:
  `error {code: "unknown_command"}`; connection remains open and the session
  keeps receiving `state` messages.
- Sending a command without `requestId` as an `observer` (or unknown role):
  `error {code: "forbidden"}`; connection remains open, the command is not
  executed, and `state`/`events` continue normally. With `requestId` the reply is
  `commandResult {ok:false, error:"forbidden"}`.
- Sending a valid `ping` at any time (joined or not) returns `pong`; it never
  closes the connection.

---

## 6. Message validation summary (client → server)

The server enforces these constraints online; clients should validate the same
way before sending:

- Top-level value must be a JSON object with a string `type` of `"hello"`,
  `"command"`, or `"ping"`.
- **Strict fields:** any additional top-level key causes `invalid_message`.
- `hello`: `protocol` integer; `participantKey` optional string, length 1–128,
  no characters in `U+0000`–`U+001F`; `token` optional string, length 1–512,
  no characters in `U+0000`–`U+001F`; `transferTicket` optional string, length
  1–256, no characters in `U+0000`–`U+001F`; `encoding` optional `"json"` or
  `"binary"` (default `"json"`). Binary frames are accepted only after a JSON
  `hello` negotiated `"binary"`; see sections 1.1, 2.2 and 3.3.
- `command`: `name` string length 1–64; `payload` optional and may be any JSON
  value (`null`, boolean, number, string, array, object); `requestId` optional
  string length 1–64, no control characters.
- `ping`: `t` optional finite number.
- Malformed JSON (including `NaN`/`Infinity` literals, trailing commas, empty
  frames) is invalid JSON → `invalid_message` with parser detail `invalid_json`.
- JSON numbers that overflow to non-finite values (for example `1e999` in
  `ping.t`) are rejected by validation as `invalid_message`.
- Binary frames add magic/version/type checks, strict primitive/value/flag
  validation, length/count/depth bounds and exact trailing-byte checks; see
  section 3.3.3. Binary client messages are validated by the same per-field
  schema as JSON after decoding.
