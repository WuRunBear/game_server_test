# AI agent participants (MCP stdio)

`agents/mcp-server.ts` lets an AI agent join a running world as a real
participant. It is a dependency-free MCP server speaking newline-delimited
JSON-RPC 2.0 over stdio, built on the generated TypeScript SDK
(`sdk/ts/WorldClient.ts`). It uses the same WebSocket protocol v2 as web, Godot
and other clients — same auth token, world routing, AOI state and command
results.

## Run

Start a world server first (`pnpm start`, or multi-world `WORLDS=... pnpm start`),
then start the MCP server as a stdio child process of your MCP client:

```bash
pnpm agent:mcp --url ws://localhost:3000 --participant-key my-ai-agent
# multi-world:   pnpm agent:mcp --url ws://localhost:3000 --world-id alpha ...
# auth required: AUTH_TOKEN=... pnpm agent:mcp ... (or --token ...)
# same via env:  WORLD_URL=... WORLD_ID=... PARTICIPANT_KEY=... AUTH_TOKEN=...
```

The process stays connected; diagnostic logs go to **stderr** only, stdout is
reserved for JSON-RPC. `--help` prints usage. It does not auto-reconnect after a
rejection/disconnect (tools then report `not_joined`/`not_connected`; `world_status`
exposes `lastReject`/`lastError` for diagnosis).

Example MCP client configuration (cwd = repository root):

```json
{
  "mcpServers": {
    "persistent-world": {
      "command": "pnpm",
      "args": ["agent:mcp", "--", "--url", "ws://localhost:3000", "--participant-key", "my-ai-agent"]
    }
  }
}
```

## Tools

All tool results are MCP text content containing JSON.

### `world_status`

No arguments. Returns:

```json
{
  "url": "ws://localhost:3000",
  "worldId": null,
  "participantKey": "my-ai-agent",
  "joined": true,
  "sessionId": "s1",
  "entityId": 92,
  "tick": 1042,
  "tickRate": 20,
  "entityCount": 37,
  "connected": true,
  "welcome": { "...": "latest welcome message" },
  "lastReject": null,
  "lastError": null
}
```

### `world_observe`

Optional inputs:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `radius` | number > 0 | — | Only include entities within this Euclidean distance of the agent's own entity (same `space`). |
| `limit` | integer 1..500 | 200 | Maximum entities returned (sorted by distance from self, then id). |
| `includeEvents` | boolean | true | Include recent events observed from `state.events`. |
| `eventLimit` | integer 1..100 | 30 | Number of recent events to include. |

Returns `{ joined, tick, self, entities, entityCount, truncated, events }`.
`self` is the agent's bound `WireEntity` (with components such as `Health`,
`Needs`, `Inventory`, `Equipment`, `Status`, `Transform`), `entities` are the
current client-side visible entity cache (AOI already applied by the server),
with `distance` added when the agent has a transform. `map` and `content`
events are summarized as `{ name, tick }` markers (their payloads are large);
other events keep their payloads (truncated beyond 2000 serialized chars).

### `world_command`

| Field | Type | Required | Meaning |
|---|---|---|---|
| `name` | string 1..64 | yes | Game command name (for Survival Island: `move`, `gather`, `use`, `craft`, `place`, `plant`, `drink`, `attack`, `say`, `refuel`, `loot`). |
| `payload` | any JSON | no | Command payload; see `docs/survival-validation.md` for per-command shapes. |
| `waitMs` | integer 1..30000 | 3000 | How long to wait for the matching `commandResult`. |

The server attaches a fresh `requestId`, waits for `commandResult`, and returns
`{ ok, error?, tick, requestId, events }` where `events` are non-map/content
events observed during the wait. `ok: true` means the handler was dispatched;
gameplay outcome is in `events`/state (e.g. `notice`). Timeout returns a tool
error (`isError: true`) with `{ ok: false, error: "timeout", requestId, tick }`.
Not joined/connected returns `isError: true` with `{ error: "not_joined" }` or
`{ error: "not_connected" }`.

### `world_wait`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `ticks` | integer 1..1000 | 1 | Wait until the observed state tick has advanced by at least this many ticks from the call time. |
| `ms` | integer 1..30000 | 5000 | Timeout. |

Returns `{ ok: true, tick, entityCount, events }` (events seen while waiting) or
a tool error (`isError: true`) `{ ok: false, error: "timeout", tick }`. An idle
server only sends state when something changes or events are queued, so waits
may time out on a quiet world.

## Typical agent loop

1. `initialize` / `notifications/initialized` (handled by your MCP client).
2. `world_status` until `joined: true` (the server sends `welcome`
   immediately after the handshake; `entityId` is your participant entity).
3. `world_observe` to inspect self, nearby entities/components and recent events.
4. `world_command` with a game command (for Survival Island: e.g. `move` to
   navigate, `gather` near resources/crops, `use` to eat/equip, `craft`,
   `place`/`plant`, `attack`, `say`, `refuel`, `loot`).
5. `world_wait` / `world_observe` to see the world evolve (ticks, weather,
   seasons, AI creatures, other participants).

Example JSON-RPC line to call a tool:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"world_command","arguments":{"name":"say","payload":{"text":"hello from an AI agent"}}}}
```

## Errors

- Malformed JSON line → JSON-RPC parse error `-32700`, server stays up.
- Unknown method → `-32601`; unknown tool or invalid/missing arguments → `-32602`.
- Operational failures (`not_joined`, timeout, connection closed) are tool
  results with `isError: true`, not JSON-RPC errors.
