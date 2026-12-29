# AI agent participants (MCP stdio)

`agents/mcp-server.ts` lets an AI agent join a running world as a real
participant. It is a dependency-free MCP server speaking newline-delimited
JSON-RPC 2.0 over stdio, built on the generated TypeScript SDK
(`sdk/ts/WorldClient.ts`). It uses the same WebSocket protocol v2 as web, Godot
and other clients — same auth token, world routing, AOI state and command
results.

For a scripted, non-LLM autonomous survival participant that drives the same
live world over the WebSocket SDK, see [`docs/autopilot.md`](autopilot.md)
(`scripts/autopilot.ts`, `pnpm agent:auto`). The MCP server here remains the
interface for LLM agents.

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

The server exposes six tools: `world_status`, `world_observe`, `world_map`,
`world_content`, `world_command` and `world_wait`. All tool results are MCP
text content containing JSON.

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
  "currentSpace": "default",
  "connected": true,
  "welcome": { "...": "latest welcome message" },
  "lastReject": null,
  "lastError": null
}
```

`currentSpace` is the agent's current space: the `transform.space` of its own
entity in the client cache (falling back to the most recent `travel` event for
that entity, then `"default"`). In Survival Island this is `"default"` (主岛)
or `"islet"` (副岛), and it changes after portal travel.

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
other events keep their payloads (truncated beyond 2000 serialized chars),
including `travel { entityId, fromSpace, toSpace, x, y }` events emitted when a
player uses a portal. The full `map` and `content` payloads are cached
separately — use `world_map` and `world_content` to read them.

### `world_map`

Optional inputs:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `format` | `"json"` \| `"ascii"` | `"json"` | Output format. |
| `space` | string 1..64 (no control chars) | current space | Space id to read, e.g. `"default"` or `"islet"`. |

The agent caches `state.events` entries named `map` whose payload is a JSON
object (deep-copied; malformed/non-object payloads are ignored) **per space**.
The space key is the payload's string `space` field (Survival Island sends
`space: "default"` for 主岛 and `space: "islet"` for 副岛, plus a display `name`);
a payload without a `space` field (or with an empty/non-string one) is cached
under `"default"`. A newer `map` payload for the same space replaces the
previous one, while maps for other spaces stay cached. The cache persists across
later state updates and other events, and is cleared on disconnect/reject/new
welcome/agent close; games that send `map` on join re-deliver it after
reconnecting. The full payload is kept even if the event payload would be
truncated in the event log.

On portal travel the server emits a new `map` event for the destination space
and a `travel` event; the own entity's `transform.space` updates, so
`world_map` without `space` follows the new current space, and `world_status`
reports the updated `currentSpace`. Use `space` to read a previously visited
region explicitly (for example `space: "default"` while on the islet).

- `format: "json"` returns the cached map payload as received (e.g.
  `{ space, name, width, height, tiles, biomes, floodable, ...extra fields }`).
- `format: "ascii"` returns
  `{ width, height, biomes, rows, legend, space?, name? }` (`space`/`name` are
  included when present in the cached payload), where `rows` has `height`
  strings of `width` characters built from row-major `tiles[y * width + x]`.
  Known biome ids render as:

  | Tile id | Biome name | Symbol |
  |---|---|---|
  | `0` | `water` | `~` |
  | `1` | `sand` | `.` |
  | `2` | `grass` | `,` |
  | `3` | `forest` | `T` |
  | `4` | `rock` | `^` |
  | other | unknown | `?` |

  `legend` maps each used symbol to `map.biomes[String(tileId)]` when present,
  otherwise to `String(tileId)`; unknown/custom ids also use `?` and work when
  `biomes` is missing. `biomes` is the cached `biomes` object or `{}` when
  absent.
- Resolution: an explicit `space` is used when provided, otherwise the agent's
  current space (`world_status.currentSpace`). Not joined returns a tool error
  `{ "error": "not_joined" }`; joined but no map event cached for the resolved
  space returns `{ "error": "not_available", "message": "map event for space '<space>' not received yet" }`;
  a map payload that fails ASCII validation (non-positive/non-integer
  `width`/`height` or missing/short `tiles`) returns
  `{ "error": "invalid_map_data" }`. All are `isError: true` tool results.

### `world_content`

No arguments. Returns the most recent cached `content` event payload as JSON
(for Survival Island: `{ items, recipes, commands, trades }` — `commands` lists
every available game command with description and payload field hints, and
`trades` lists barter offers for the trader NPC, so an agent can discover how
to act without hard-coding the command table). Like
`world_map`, the payload is deep-copied from `state.events`, kept until
replaced, persists across state updates, and clears on disconnect/reject/new
welcome/agent close. Errors: `{ "error": "not_joined" }` when not joined,
`{ "error": "not_available", "message": "content event not received yet" }`
before any content event arrives (both `isError: true`).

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
3. `world_map` to read the world map for the current space (`format: "ascii"`
   for a quick visual grid with legend, or `format: "json"` for full
   tiles/biomes/floodable and `space`/`name`; pass `space` to inspect another
   cached region such as `"default"` or `"islet"`) and `world_content` to
   inspect items/recipes; retry briefly if the game sends them on join and the
   event has not arrived yet (`not_available`).
4. `world_observe` to inspect self, nearby entities/components and recent events
   (including `travel` events after portal travel).
5. `world_command` with a game command (for Survival Island: e.g. `move` to
   navigate, `gather` near resources/crops, `use` to eat/equip, `craft`,
   `place`/`plant`, `attack`, `say`, `refuel`, `store`/`take`/`loot`).
6. `world_wait` / `world_observe` to see the world evolve (ticks, weather,
   seasons, AI creatures, other participants). Use `world_map` again if a new
   `map` event updates the current space, and after portal travel (`travel`
   event / changed `world_status.currentSpace`) read the destination map with
   `world_map` (or request a specific region with `space`).

Example JSON-RPC lines to call tools:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"world_map","arguments":{"format":"ascii"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"world_map","arguments":{"format":"ascii","space":"islet"}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"world_content","arguments":{}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"world_command","arguments":{"name":"say","payload":{"text":"hello from an AI agent"}}}}
```

## Errors

- Malformed JSON line → JSON-RPC parse error `-32700`, server stays up.
- Unknown method → `-32601`; unknown tool or invalid/missing arguments → `-32602`.
- Operational failures (`not_joined`, `not_available`, `invalid_map_data`,
  timeout, connection closed) are tool results with `isError: true`, not
  JSON-RPC errors.
