# Client SDKs (generated)

Protocol v2 has generated client SDKs checked into `sdk/` (plus byte-identical
Godot SDK copies inside the `examples/godot/` project). Do not edit them by
hand: edit `src/protocol/manifest.ts` / `scripts/generate-sdk.ts`, then run:

```bash
pnpm sdk:gen     # regenerate checked-in SDK files + examples/godot/sdk copies
pnpm sdk:check   # fail if any generated SDK/example copy is stale (CI/test)
```

The generator reads protocol constants from `src/protocol/messages.ts` through
`src/protocol/manifest.ts`, so protocol version, limits, message names, reject
reasons and command error codes stay in one place. Command error codes include
`rate_limited`, `unknown_command`, `handler_error` and the RBAC-denied
`forbidden` code.

## TypeScript (`sdk/ts/`)

- `protocol.ts`: constants, wire types, `buildHello/buildCommand/buildPing`,
  `parseServerMessage(raw)`, `worldUrl(baseUrl, worldId)`. `buildHello` accepts
  optional `participantKey`, `token`, and `transferTicket` (protocol v2
  additive field; see `TRANSFER_TICKET_MAX = 256`).
- `WorldClient.ts`: dependency-free WebSocket client (uses global `WebSocket`,
  or pass `{ WebSocket }`), entity cache applying `full`/`upsert`/`remove`,
  typed `on(event, handler)` events, `sendCommand(name, payload?, requestId?)`
  with auto-generated request ids, `sendPing`, `connect`, `close`. Pass
  `transferTicket` in the client options to send it in the first `hello`; the
  client clears it after sending (tickets are single-use). Infer/forward a
  `"transfer"` event from `state.events`, then create a new `WorldClient` for
  `/worlds/<targetWorldId>` with `transferTicket` set.

```ts
import { WorldClient } from "../sdk/ts/WorldClient.js";
import { worldUrl } from "../sdk/ts/protocol.js";
const client = new WorldClient({
  url: worldUrl("ws://localhost:3000", "alpha"),
  participantKey: "alice",
  token: process.env.AUTH_TOKEN,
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

- `WorldProtocol.gd` (`class_name WorldProtocol`): protocol constants,
  `build_hello(participant_key, token, transfer_ticket)`, `build_command`,
  `build_ping`, `parse_server_message`, `world_url`.
- `WorldClient.gd` (`class_name WorldClient extends Node`): `WebSocketPeer`
  client. Add a `WorldClient` node to the scene tree, call
  `connect_to_world(url, participant_key, token, transfer_ticket = "")` (the
  fourth argument is the optional one-time cross-world ticket, cleared after
  the first `hello`), connect the signals
  (`connected_to_world`, `joined_rejected`, `state_received`,
  `command_result_received`, `server_error_received`, `pong_received`,
  `connection_closed`, `client_error`), read `entities` (Dictionary id →
  wire entity) and call `send_command(name, payload, request_id)` /
  `send_ping()`. `_process(delta)` polls the socket; the node must be in the
  scene tree.

Both scripts are syntax-checked with Godot 4 headless in the generator
validation flow (see repository history / tests); the generator output itself
is guarded by `tests/sdk-codegen.test.ts`.

## C# (`sdk/csharp/WorldProtocol.cs`)

Static `PersistentWorld.WorldProtocol` constants and JSON builders
(`BuildHello(participantKey, token, protocolVersion, transferTicket)`,
`BuildCommand`, `BuildPing`, `WorldUrl`) using `System.Text.Json`; works in
Godot C# or plain .NET. `TransferTicketMax = 256` and the transfer reject
reasons are generated from the manifest. The environment used to
generate this repo has no `dotnet` toolchain, so this file is generated and
content-checked but not compiler-tested here.

## World routing reminder

- Single-world server: `ws://host:port` (any path).
- Multi-world `WorldGateway`: `ws://host:port/worlds/<worldId>`; `/` routes to
  the default world. Use `worldUrl()` / `world_url()` helpers.
