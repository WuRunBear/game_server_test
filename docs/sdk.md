# Client SDKs (generated)

Protocol v2 has generated client SDKs checked into `sdk/` (plus byte-identical
Godot SDK copies inside the `examples/godot/` project). Do not edit them by
hand: edit `src/protocol/manifest.ts` / `scripts/generate-sdk.ts` (and
`src/protocol/binary.ts` for the TS binary codec), then run:

```bash
pnpm sdk:gen     # regenerate checked-in SDK files + examples/godot/sdk copies
pnpm sdk:check   # fail if any generated SDK/example copy is stale (CI/test)
```

The generator reads protocol constants from `src/protocol/messages.ts` through
`src/protocol/manifest.ts`, so protocol version, limits, message names, reject
reasons, command error codes, encodings and binary format constants stay in one
place. Command error codes include `rate_limited`, `unknown_command`,
`handler_error`, `forbidden`, and additive v2 fields include `hello.encoding`
and `hello.deltaComponents` (plus `WireEntity.removedComponents` /
`removedTransform`).
Eight files are generated: `sdk/ts/protocol.ts`, `sdk/ts/binary.ts`,
`sdk/ts/WorldClient.ts`, `sdk/godot/WorldProtocol.gd`, `sdk/godot/WorldClient.gd`,
their byte-identical `examples/godot/sdk/` copies, and
`sdk/csharp/WorldProtocol.cs`.

## TypeScript (`sdk/ts/`)

- `protocol.ts`: constants (`PROTOCOL_VERSION`, `ENCODINGS`, `DEFAULT_ENCODING`,
  `BINARY_FORMAT_VERSION`, `BINARY_MAGIC`, `DELTA_COMPONENTS`,
  `DEFAULT_DELTA_COMPONENTS` (wire default `false`), `OBSERVER`,
  `OBSERVER_DEFAULT_CAMERA_SPACE`, limits), wire types, `ObserverCamera`,
  `buildHello/buildCommand/buildPing`, `parseServerMessage(raw)` (JSON),
  `worldUrl(baseUrl, worldId)`. `buildHello` accepts optional `participantKey`,
  `token`, `transferTicket`, `encoding: "json" | "binary"`,
  `deltaComponents: boolean`, `observer: boolean` and `camera: {x, y, space?}`
  (all v2 additive fields; `TRANSFER_TICKET_MAX = 256`).
  `encoding`/`deltaComponents` are omitted from the hello unless explicitly
  passed (boolean `deltaComponents` is preserved when passed). `WorldClient`
  options accept `observer` and `camera` for read-only observation (no entity
  is created/bound; see `docs/protocol.md` §2.3). `WireEntity` includes optional
  `removedComponents` and `removedTransform`.
- `binary.ts`: generated verbatim from `src/protocol/binary.ts` (only the type
  import path is rewritten to `./protocol.js`). Exposes
  `encodeBinaryClientMessage`, `decodeBinaryClientMessage`,
  `encodeBinaryServerMessage`, `decodeBinaryServerMessage` and `isBinaryFrame`.
  The codec is dependency-free (`Uint8Array`/`DataView`/`TextEncoder`/
  `TextDecoder`) and returns `{ok:true,value}` or `{ok:false,error}` on decode
  (never throws on malformed frames). See `docs/protocol.md` §3.3 for the
  format.
- `WorldClient.ts`: dependency-free WebSocket client (uses global `WebSocket`,
  or pass `{ WebSocket }`), entity cache applying `full`/`upsert`/`remove`,
  typed `on(event, handler)` events, `sendCommand(name, payload?, requestId?)`
  with auto-generated request ids, `sendPing`, `connect`, `close`, `sendRaw`.
  Pass `transferTicket` in the client options to send it in the first `hello`;
  the client clears it after sending (tickets are single-use). Infer/forward a
  `"transfer"` event from `state.events`, then create a new `WorldClient` for
  `/worlds/<targetWorldId>` with `transferTicket` set.
  - **Component-delta merge (default):** `deltaComponents?: boolean` defaults
    to `true`; the first `hello` includes `"deltaComponents": true`, and the
    client merges each incoming upsert into its cached entity: on `full: true`
    the cache is cleared first, `remove` deletes entities, new entities are
    stored complete, and existing entities keep cached fields while
    `components` are shallow-merged, `transform` is updated when present (or
    deleted on `removedTransform: true`), `removedComponents` names are deleted
    and `kind` is updated. The `"state"` event still delivers the raw wire
    message. Pass `deltaComponents: false` only for legacy-server compatibility
    tests (the hello field is then omitted and complete upserts still merge
    correctly). `client.deltaComponents` exposes the configured value.
  - `encoding?: "json" | "binary"` (default `"json"`): with `"binary"` the
    client still sends its first `hello` as a JSON text frame with
    `encoding: "binary"`, then encodes every outgoing `command`/`ping`/raw frame
    as binary and decodes incoming binary frames (`welcome`/`reject`/`state`/
    `commandResult`/`pong`/`error`). The decoded message objects are identical
    to the JSON client's, and the entity cache/event API are unchanged. A
    binary client against an older server that rejects `hello.encoding` gets a
    normal `error`/close; JSON clients are unaffected.
  - `client.encoding` returns the configured encoding; injecting a malformed
    binary server frame emits `clientError` instead of mutating state.

```ts
import { WorldClient } from "../sdk/ts/WorldClient.js";
import { worldUrl } from "../sdk/ts/protocol.js";
const client = new WorldClient({
  url: worldUrl("ws://localhost:3000", "alpha"),
  participantKey: "alice",
  token: process.env.AUTH_TOKEN,
  // encoding: "binary", // optional compact binary frames (default "json")
});
client.on("welcome", (w) => console.log("joined entity", w.entityId));
client.on("state", (s) => console.log("tick", s.tick, "entities", client.entities.size));
client.on("commandResult", (r) => console.log(r.requestId, r.ok, r.error));
client.connect();
// after welcome / state:
const requestId = client.sendCommand("move", { dx: 1, dy: 0 });
```

The SDK is compiled/typechecked with the repo and integration-tested in
`tests/sdk-ts.test.ts` against a real `WorldServer` + WebSocket gateway.

## Godot 4 GDScript (`sdk/godot/`)

- `WorldProtocol.gd` (`class_name WorldProtocol`): protocol constants
  (`ENCODINGS`, `DEFAULT_ENCODING`, `BINARY_FORMAT_VERSION`, `BINARY_MAGIC`),
  `build_hello(participant_key, token, transfer_ticket, encoding = "", delta_components = false)`,
  `build_command`, `build_ping`, `parse_server_message`, `world_url`.
  JSON is the default; `encoding` is only added to the hello dictionary when a
  non-empty value is passed, and `deltaComponents: true` is added only when
  `delta_components` is true. The Godot client does not implement the binary
  codec (binary frames are an optional additive v2 encoding; use JSON).
- `WorldClient.gd` (`class_name WorldClient extends Node`): `WebSocketPeer`
  client. Add a `WorldClient` node to the scene tree, call
  `connect_to_world(url, participant_key, token, transfer_ticket = "", delta_components = true)`
  (the fourth argument is the optional one-time cross-world ticket, cleared
  after the first `hello`; the fifth selects component-delta negotiation and
  defaults to `true`), connect the signals
  (`connected_to_world`, `joined_rejected`, `state_received`,
  `command_result_received`, `server_error_received`, `pong_received`,
  `connection_closed`, `client_error`), read `entities` (Dictionary id → wire
  entity) and call `send_command(name, payload, request_id)` / `send_ping()`.
  The client merges partial upserts into `entities` (clearing first on
  `full: true`, merging components, deleting `removedComponents`, updating
  transform when present and deleting it on `removedTransform: true`).
  `_process(delta)` polls the socket; the node must be in the scene tree.

Both scripts are syntax-checked with Godot 4 headless in the generator
validation flow (see repository history / tests); the generator output itself
is guarded by `tests/sdk-codegen.test.ts`.

## C# (`sdk/csharp/WorldProtocol.cs`)

Static `PersistentWorld.WorldProtocol` constants
(`ProtocolVersion`, `EncodingJson`, `EncodingBinary`, `DefaultEncoding`,
`BinaryFormatVersion`, `BinaryMagic`, limits) and JSON builders
(`BuildHello(participantKey, token, protocolVersion, transferTicket, encoding, deltaComponents, observer, camera)`,
`BuildCommand`, `BuildPing`, `WorldUrl`) using `System.Text.Json`; works in
Godot C# or plain .NET. `encoding` and nullable `bool? deltaComponents` are
optional and omitted unless passed; the C# SDK has no binary codec or entity
cache (JSON default). `TransferTicketMax = 256` and the
transfer reject reasons are generated from the manifest. The environment used
to generate this repo has no `dotnet` toolchain, so this file is generated and
content-checked but not compiler-tested here.

## World routing reminder

- Single-world server: `ws://host:port` (any path).
- Multi-world `WorldGateway`: `ws://host:port/worlds/<worldId>`; `/` routes to
  the default world. Use `worldUrl()` / `world_url()` helpers.
