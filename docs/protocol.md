# Persistent World Wire Protocol — Version 1

This document is the complete wire contract between the game server and external
clients (for example a Godot, browser, or bot client). It is implemented by the
server's WebSocket gateway and the message parsers in `src/protocol/messages.ts`.

- **Protocol version:** `1` (`PROTOCOL_VERSION = 1`).
- **Transport:** WebSocket, one JSON message per **text frame**, UTF-8 encoded.
- **Default maximum message size:** `maxMessageBytes = 65536` bytes (UTF-8 length
  of the text frame, `DEFAULT_MAX_MESSAGE_BYTES`).
- **Direction:** Client → Server: `hello`, `command`, `ping`.
  Server → Client: `welcome`, `reject`, `state`, `pong`, `error`.

Any change to message shapes, field names/types, or semantics requires bumping
`PROTOCOL_VERSION` to a new value and publishing a new protocol version. Servers
within version 1 must not silently add or change fields. A client must send
`protocol: 1` in `hello`; the server rejects any other protocol integer with
`reject {reason: "protocol_mismatch"}`.

---

## 1. Transport and framing

- Every protocol message is a single UTF-8 JSON **object** in one WebSocket text
  frame. Do not send arrays, primitives, binary frames, or multiple messages in
  one frame.
- Client → Server messages are validated strictly: **unknown top-level fields are
  rejected**, not ignored. Send only the fields documented for each message.
- Clients should ignore unknown fields in Server → Client messages they do not
  recognize (the server only sends fields listed here in version 1).
- All numbers in protocol fields are finite JSON numbers unless stated otherwise.
  Entity ids are positive integers. Ticks are non-negative integers.
- Optional fields are omitted when absent (unless a field is explicitly nullable,
  such as `welcome.entityId`). Do not send `null` for an optional field unless the
  schema permits it.
- `state.upsert` and `WireEntity.components` are JSON objects keyed by strings:
  entity ids are represented as decimal strings in object keys (for example
  `"12"`), while `WireEntity.id` and `state.remove` entries are JSON numbers.
- Frame size: if an inbound text frame's UTF-8 byte length exceeds
  `maxMessageBytes` (default 65536), the server sends
  `error {code: "message_too_large"}` and closes the connection.
- WebSocket control-frame ping/pong is a transport concern and separate from the
  JSON `ping` / `pong` messages defined below. The reference gateway pings every
  `heartbeatIntervalMs` (default 30000, `0` disables) and terminates sockets that
  do not answer with a control-frame pong; standard WebSocket stacks reply
  automatically.
- The reference gateway may enforce `maxConnections`; when full, new sockets are
  closed with WebSocket close code 1013 ("try again later") before joining.

---

## 2. Connection lifecycle and handshake

A connection starts **unjoined**. It becomes **joined** only after a valid
`hello` is accepted and `welcome` is sent.

Sequence (successful join):

```text
Client                                   Server
  | -- WebSocket open ------------------> |
  | -- hello {protocol:1, participantKey}> |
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
   (`1`), the server sends `reject {reason: "protocol_mismatch"}` and closes.
4. If `hello.participantKey` matches an already-active participant session, the
   server sends `reject {reason: "participant_online"}` and closes.
5. If `participantKey` was omitted, the server generates a guest key and returns
   it in `welcome.participantKey`. The key format is opaque; store it if you want
   to resume later.
6. On acceptance the server allocates a session (`sessionId`, `participantKey`,
   `connectedAtTick`). If the world already contains an entity whose `ownerKey`
   equals the `participantKey` (for example from a saved world or a previous
   connection), that entity is bound to the session automatically.
7. The game's join hook runs. It may create and bind an entity for the session.
   If joining fails (for example the game hook throws), the server sends
   `reject {reason: "join_failed"}` and closes the connection.
8. The server sends `welcome` with the resulting `entityId` (or `null` if no
   entity is bound).
9. On the next sync phase the session receives its first `state` message with
   `"full": true`, containing every currently visible entity.
10. A second `hello` on an already-joined connection produces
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
- Version 1 has no authentication or account system: `participantKey` is an
  identity/resume key, not a credential.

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
| `protocol`       | integer | yes      | Protocol version. Must be `1`; any other value yields `reject` with `reason: "protocol_mismatch"`. |
| `participantKey` | string  | no       | Stable participant identity, 1–128 chars, no control chars `U+0000`–`U+001F`. If omitted, the server generates a guest key. |

With a participant key:

```json
{
  "type": "hello",
  "protocol": 1,
  "participantKey": "alice"
}
```

Without a participant key (request a generated guest key):

```json
{
  "type": "hello",
  "protocol": 1
}
```

#### `command`

Sends a gameplay command to the game module. Commands are queued and executed on
the next simulation tick, before that tick's systems run.

| Field     | Type   | Required | Description |
| --------- | ------ | -------- | ----------- |
| `type`    | string | yes      | Must be `"command"`. |
| `name`    | string | yes      | Command name, 1–64 characters. Must match a command registered by the game; unknown names produce `error` with `code: "unknown_command"` at tick processing time. |
| `payload` | any JSON value | no  | Optional command argument: object, array, string, number, boolean, or `null`. The game validates the payload; an invalid payload may be ignored. |

With an object payload (the demo game's `move` command):

```json
{
  "type": "command",
  "name": "move",
  "payload": { "dx": 1, "dy": 0 }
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
  by the server; no error frame is sent for dropped excess commands.
- On each tick, queued commands for each participant are drained in arrival
  order and passed to the matching handler. They take effect before the tick's
  systems run and are observed in that tick's state sync.
- Unknown command names produce `error {code: "unknown_command"}` for that
  session. The connection stays open.
- If a command handler throws, the server logs the error and continues the tick.
  No error frame is sent to the client for handler exceptions in version 1.
- There is no per-command acknowledgement; observe results through `state`
  updates and `events`.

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
| `protocol`       | integer        | yes      | Server protocol version, always `1` in this version. Clients should verify it equals `1`. |
| `sessionId`      | string         | yes      | Opaque identifier for this connection's session. Changes on every new connection; do not use it to resume. |
| `participantKey` | string         | yes      | The participant key for the session: either the key sent in `hello` or the server-generated guest key. |
| `entityId`       | integer / null | yes      | Entity bound to this session, or `null` if none is bound (yet). May be auto-bound from an existing entity owned by `participantKey`, or assigned by the game's join hook. |
| `tick`           | integer        | yes      | World tick at the time of joining. |
| `tickRate`       | number         | yes      | Simulation ticks per second (default `20`). One tick step is `dtMs = 1000 / tickRate` milliseconds. |

```json
{
  "type": "welcome",
  "protocol": 1,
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
  "protocol": 1,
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
| `protocol_mismatch`  | `hello.protocol` is not the server's protocol version (`1`). | Closed after `reject`. |
| `participant_online` | Another active session already uses this `participantKey`. | Closed after `reject`. |
| `join_failed`        | The server failed to accept the join (for example the game's join hook threw). | Closed after `reject`. |

Clients should branch on `reason` and treat unrecognized reasons as a generic
join refusal.

```json
{ "type": "reject", "reason": "participant_online" }
```

```json
{ "type": "reject", "reason": "protocol_mismatch" }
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
| `upsert`  | object (id → `WireEntity`) | yes     | Entities that are newly visible or whose wire state changed since the last state sent to this session. Always present; may be `{}`. Object keys are entity ids as decimal strings. |
| `remove`  | array of integers         | yes      | Entity ids that are no longer visible or were destroyed. Always present; may be `[]`. |
| `events`  | array of `WireEvent`      | no       | Transient events queued for this session since its previous state. Omitted when there are none. |

**`WireEntity`** (value in `upsert`):

| Field        | Type   | Required | Description |
| ------------ | ------ | -------- | ----------- |
| `id`         | integer | yes     | Entity id (same as its `upsert` key and snapshot/remove id). |
| `kind`       | string | yes      | Entity kind (game-defined, e.g. `"player"` or `"orb"`). |
| `transform`  | object | no       | Present for spatial entities: `{ "x": number, "y": number, "space": string }`. Omitted for global entities (no transform). |
| `components` | object | yes      | Map of component name → JSON value for all components replicated to this session. May be `{}`. Always the entity's complete replicated component set, never a partial patch. |

**`WireEvent`**:

| Field     | Type   | Required | Description |
| --------- | ------ | -------- | ----------- |
| `name`    | string | yes      | Game-defined event name (e.g. `"collected"`). |
| `payload` | any JSON value | no | Optional game-defined event payload; omitted if the game emitted no payload. |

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
  must clear its entity cache and use `upsert` as the new cache.
- Later states are deltas (`full` omitted). `upsert` contains only entities that
  are newly visible to this session or whose wire state changed since the
  previous state sent to this session. Each upsert value is the entity's
  **complete** wire state; replace the cached entity as a whole, do not merge
  component objects.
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

Suggested client cache update:

```text
on state(msg):
  if msg.full === true:
    cache.clear()
  for id in msg.remove:
    cache.delete(id)
  for (key, entity) in msg.upsert:
    cache.set(entity.id, entity)       # key == String(entity.id)
  if msg.events:
    for event in msg.events:
      dispatch(event.name, event.payload)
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
| `invalid_message`    | Inbound frame is malformed JSON or fails schema validation (unknown type, missing/invalid field, unknown top-level field, etc.). `message` carries the parser detail (for malformed JSON the parser detail string is `invalid_json`; for schema failures it starts with `invalid_message: <path>: <reason>`). | Server sends `error`, then closes the connection. |
| `message_too_large`  | Inbound text frame exceeds `maxMessageBytes` UTF-8 bytes (default 65536). | Server sends `error`, then closes the connection (WebSocket close code 1009). |
| `not_joined`         | A `command` (any non-`hello`, non-`ping` message) arrives before the connection completed `hello`/`welcome`. | Server sends `error`, then closes the connection. |
| `already_joined`     | A second `hello` arrives on a connection that is already joined. | Connection **stays open** and joined; the duplicate `hello` is ignored. |
| `unknown_command`    | A `command` names a command the game has not registered. Sent while processing the command queue on a tick. | Connection **stays open**; the command is ignored. |

Notes:

- Exceeding `maxCommandsPerTick` drops excess commands with a server-side log;
  it does not send an `error` frame.
- Errors thrown by game systems or command handlers are logged by the server and
  never crash the simulation loop; they are not reported to clients in version
  1.
- Fatal protocol/transport errors (`invalid_message`, `message_too_large`,
  `not_joined`) send the `error` frame and then close the WebSocket. Reconnect
  and perform the handshake again. Only `message_too_large` fixes a specific
  close code (`1009`); otherwise the close code/reason is implementation-defined
  — rely on `error.code` (or `reject.reason`).
- `reject` (handshake refusal) is likewise followed by connection close.
- Non-fatal errors are `unknown_command` and `already_joined`: the connection
  remains open (and, for `already_joined`, remains joined).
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

---

## 4. Timing model

- The server runs a fixed-tick simulation. Default `tickRate` is `20` ticks per
  second, so `dtMs = 1000 / tickRate = 50` ms. `welcome.tickRate` tells the
  client the active rate.
- Each server tick:
  1. Tick counter advances.
  2. Queued client commands are drained per participant in arrival order and
     dispatched to game handlers (up to `maxCommandsPerTick`, default 8, per
     participant between steps).
  3. Game systems run in declared order.
  4. Sync phase: sessions whose bound entity vanished are unbound, replicated
     wire states are rebuilt, per-session visibility/deltas are computed, and
     `state` messages are sent to sessions that need one.
  5. Per-tick command counters reset.
- Join, leave, `hello`, `ping`, and frame validation happen as connections and
  frames are processed by the transport, between ticks. `welcome`, `reject`,
  `pong`, and `error` are sent immediately in response to the triggering frame;
  `state` is sent during the sync phase.
- There is no client prediction, lag compensation, or binary encoding in
  version 1. The server is authoritative; clients render the latest state cache.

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
   { "type": "hello", "protocol": 1, "participantKey": "alice" }
   ```

3. Receive `welcome` (bound player entity id `6`, placeholder `sessionId`):

   ```json
   {
     "type": "welcome",
     "protocol": 1,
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
   { "type": "hello", "protocol": 1, "participantKey": "alice" }
   ```

3. The server finds the existing entity owned by `"alice"` and binds it
   automatically. The game's join hook sees a non-null `entityId` and does not
   spawn a duplicate.
4. `welcome` returns the same `entityId` (`6`) and a **new** `sessionId`:

   ```json
   {
     "type": "welcome",
     "protocol": 1,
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
  no characters in `U+0000`–`U+001F`.
- `command`: `name` string length 1–64; `payload` optional and may be any JSON
  value (`null`, boolean, number, string, array, object).
- `ping`: `t` optional finite number.
- Malformed JSON (including `NaN`/`Infinity` literals, trailing commas, empty
  frames) is invalid JSON → `invalid_message` with parser detail `invalid_json`.
- JSON numbers that overflow to non-finite values (for example `1e999` in
  `ping.t`) are rejected by validation as `invalid_message`.
