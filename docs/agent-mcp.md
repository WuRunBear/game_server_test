# AI agent participants (MCP stdio)

`agents/mcp-server.ts` lets an AI agent join a running world as a real
participant. It is a dependency-free MCP server speaking newline-delimited
JSON-RPC 2.0 over stdio, built on the generated TypeScript SDK
(`sdk/ts/WorldClient.ts`). It uses the same WebSocket protocol v2 as web, Godot
and other clients — same auth token, world routing, AOI state and command
results.

For scripted, non-LLM autonomous participants that drive the same live world
over the WebSocket SDK, see [`docs/autopilot.md`](autopilot.md): the Survival
Island bot (`scripts/autopilot.ts`, `pnpm agent:auto`) and the Town visitor bot
(`scripts/town-autopilot.ts`, `pnpm agent:town`). The MCP server here remains
the interface for LLM agents in either game.

The same MCP server works with both **Survival Island** and **Town** worlds: it
detects the game from the `map`/`content` payloads (or town entity kinds),
reports town residents/animals/visitors, renders Town's 17-tile 128×128 map,
compacts large town content payloads on request, and exposes each game's
commands through `world_command`.

## Run

Start a world server first (`pnpm start`, or multi-world `WORLDS=... pnpm start`),
then start the MCP server as a stdio child process of your MCP client:

```bash
pnpm agent:mcp --url ws://localhost:3000 --participant-key my-ai-agent
# town world:     GAME=town pnpm start
#                 pnpm agent:mcp --url ws://localhost:3000 --participant-key my-town-agent
# multi-world:    pnpm agent:mcp --url ws://localhost:3000 --world-id alpha ...
# auth required:  AUTH_TOKEN=... pnpm agent:mcp ... (or --token ...)
# same via env:   WORLD_URL=... WORLD_ID=... PARTICIPANT_KEY=... AUTH_TOKEN=...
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

For a town world (`GAME=town pnpm start`), point the same configuration at the
town world's URL (or pass `--world-id <id>` for a multi-world process). The
agent joins as a **visitor** entity with `VisitorInfo`/`Transform` components;
`onJoin` sends the `map` and `content` events right away, so retry
`world_map`/`world_content` briefly if they are not cached yet.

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
  "game": "town",
  "entityKinds": { "deer": 22, "resident": 50, "visitor": 1, "world": 1 },
  "counts": { "residents": 50, "animals": 160, "visitors": 1 },
  "currentSpace": "default",
  "connected": true,
  "lastReject": null,
  "lastError": null
}
```

`game` is detected from the cached `map`/`content` payload's `game` field
(Town sends `"town"`), inferred as `"town"` from resident/visitor/animal entity
components, inferred as `"survival"` from the Survival Island content shape, or
`null` when unknown. `entityKinds` counts visible entities by `kind`;
`counts.residents`, `counts.animals` and `counts.visitors` classify by
`ResidentInfo`/`AnimalInfo`/`VisitorInfo` components (or kind fallbacks). Counts
cover the agent's current AOI view; Town's default view radius 192 covers the
whole 128×128 map.

`currentSpace` is the agent's current space: the `transform.space` of its own
entity in the client cache (falling back to the most recent `travel` event for
that entity, then `"default"`). In Survival Island this is `"default"` (主岛)
or `"islet"` (副岛), and it changes after portal travel. Town uses
`"default"`.

### `world_observe`

Optional inputs:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `radius` | number > 0 | — | Only include entities within this Euclidean distance of the agent's own entity (same `space`). |
| `limit` | integer 1..500 | 200 | Maximum entities returned (sorted by distance from self, then id). |
| `includeEvents` | boolean | true | Include recent events observed from `state.events`. |
| `eventLimit` | integer 1..100 | 30 | Number of recent events to include. |

Returns `{ joined, tick, self, entities, entityCount, truncated, events }`.
`self` is the agent's bound `WireEntity` (Survival Island player with
components such as `Health`, `Needs`, `Inventory`, `Equipment`, `Status`,
`Transform`; Town visitor with `VisitorInfo`/`Transform`), `entities` are the
current client-side visible entity cache (AOI already applied by the server),
with `distance` added when the agent has a transform. Town entities carry their
replicated components, e.g. residents have `ResidentInfo`, `ResidentState`,
`ResidentNeeds`, `ResidentPreferences`, `Emotions`; animals (entities with
species kinds such as `deer`/`wolf`) have `AnimalInfo`, `AnimalState`,
`AnimalPreferences`, `AnimalLifecycle`; the global `world` entity carries
`TownClock`, `TownWeather`, `TownStats`, `TownForage` and has **no transform**
(it is included only when no `radius` filter is requested). `map` and `content`
events are summarized as `{ name, tick }` markers (their payloads are large);
other events keep their payloads (truncated beyond 2000 serialized chars),
including `travel { entityId, fromSpace, toSpace, x, y }` events on portal use
and Town `chat { from, entityId, text }`, `town-event { kind, text, tick, ... }`,
`town-day`, `town-phase`, `town-weather`. The full `map` and `content` payloads
are cached separately — use `world_map` and `world_content` to read them.

Radius filtering uses Euclidean distance from the agent's own transform in the
same space; entities without a transform (global world entities) are excluded
when `radius` is set. If the agent's own entity has no transform, `radius` is
ignored and the full visible entity list is returned sorted by id instead of
failing. Town's default ~211 entities can exceed the default `limit` 200; pass
a larger `limit` (up to 500) to see all of them, or use `world_status.counts`.

### `world_map`

Optional inputs:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `format` | `"json"` \| `"ascii"` | `"json"` | Output format. |
| `space` | string 1..64 (no control chars) | current space | Space id to read, e.g. `"default"` or `"islet"`. |
| `x` | integer >= 0 | `0` | ASCII window start tile x. |
| `y` | integer >= 0 | `0` | ASCII window start tile y. |
| `width` | integer >= 1 | to map right edge | ASCII window width in tiles. |
| `height` | integer >= 1 | to map bottom edge | ASCII window height in tiles. |

`x`/`y`/`width`/`height` only affect `format: "ascii"` and are handy for
Town's 128×128 map (the full ASCII grid is 128 rows × 128 columns, ~17 KB plus
legend/summary). A window clamps to the map bounds and adds
`window: { x, y, width, height }`, `totalWidth` and `totalHeight` to the ASCII
result; the top-level `width`/`height` remain the full map dimensions and
`rows` are `window.height` strings of `window.width` characters. A window
origin outside the map returns `{ "error": "invalid_window", "message": ... }`
(`isError: true`).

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
  Survival Island `{ space, name, width, height, tiles, biomes, floodable, ... }`;
  Town `{ game: "town", space, width: 128, height: 128, seed, tiles, biomes,
  legend, buildings, pois, places, spawn, regions, river, bridge }`).
- `format: "ascii"` returns
  `{ width, height, biomes, rows, legend, space?, name? }` (`space`/`name` are
  included when present in the cached payload), where `rows` has `height`
  strings of `width` characters built from row-major `tiles[y * width + x]`.
  Symbols are chosen from the biome **name** (`biomes[code]` or
  `legend[code].name`), so Town's 17 tile codes get distinct symbols and
  `forest` is never confused with `deep_forest`:

  | Biome name | Symbol | Town tile id |
  |---|---|---|
  | `water` | `~` | 0 |
  | `grass` | `,` | 1 |
  | `road` | `=` | 2 |
  | `plaza` | `+` | 3 |
  | `forest` | `T` | 4 |
  | `farmland` | `f` | 5 |
  | `pasture` | `p` | 6 |
  | `building` | `#` | 7 |
  | `door` | `D` | 8 |
  | `sand` | `.` | 9 |
  | `bridge` | `b` | 10 |
  | `deep_forest` | `F` | 11 |
  | `meadow` | `m` | 12 |
  | `wetland` | `w` | 13 |
  | `rock` | `^` | 14 |
  | `orchard` | `o` | 15 |
  | `trail` | `-` | 16 |
  | unknown | `?` | other |

  Survival Island's biomes use the same names (`water ~`, `sand .`, `grass ,`,
  `forest T`, `rock ^`), plus `path =` for island-life planned lanes/lots and
  trails (`TILE_PATH=5`). If a biome name is unavailable, legacy tile ids 0..5
  fall back to the Survival Island symbols above; unknown/custom ids use `?`.

  `legend` maps each used symbol to `map.biomes[String(tileId)]` when present,
  otherwise to the legend/name or `String(tileId)`; unknown/custom ids also use
  `?` and work when `biomes` is missing. `biomes` is the cached `biomes` object
  or `{}` when absent. For payloads that carry a `legend` object (Town),
  `tileLegend` maps each symbol to its legend entry plus `code` (`name`,
  `label`, `zh`, `walkable`, `cost`). For payloads with regions/places/game
  (Town), `summary` contains `game`, `regions` (id/name/type/bounds), `places`
  (id/kind/type/name/tileX/tileY) and `counts` (`regions`, `places`,
  `buildings`, `pois`).
- Resolution: an explicit `space` is used when provided, otherwise the agent's
  current space (`world_status.currentSpace`). Not joined returns a tool error
  `{ "error": "not_joined" }`; joined but no map event cached for the resolved
  space returns `{ "error": "not_available", "message": "map event for space '<space>' not received yet" }`;
  a map payload that fails ASCII validation (non-positive/non-integer
  `width`/`height` or missing/short `tiles`) returns
  `{ "error": "invalid_map_data" }`. All are `isError: true` tool results.

### `world_content`

Optional inputs:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `summary` | boolean | `false` | Compact large resident lists into counts plus small rows. |

Returns the most recent cached `content` event payload as JSON. For Survival
Island that is `{ items, recipes, commands, trades, quests, ... }` — `commands`
lists every available game command with description and payload field hints,
and `trades` lists barter offers for the trader NPC, so an agent can discover
how to act without hard-coding the command table. For **Town** the payload has
`{ game: "town", roles, residents, places, biomeLabels, animalSpecies,
activities, goals, aiActions, commands, counts, ... }` (17 roles, 50 residents,
51 places, 17 biome labels, `move`/`say` command hints).

With `summary: true`, a Town payload's large `residents` array becomes
`{ count, byRole, byAgeGroup, items: [{ id, name, role, ageGroup, homeId,
workplaceId }] }` and `summarized: true` is added; roles/places/biome labels/
commands/animals stay intact. Payloads without a `residents` array are
returned unchanged. Like `world_map`, the payload is deep-copied from
`state.events`, kept until replaced, persists across state updates, and clears
on disconnect/reject/new welcome/agent close. Errors: `{ "error": "not_joined" }`
when not joined, `{ "error": "not_available", "message": "content event not
received yet" }` before any content event arrives (both `isError: true`).

### `world_command`

| Field | Type | Required | Meaning |
|---|---|---|---|
| `name` | string 1..64 | yes | Game command name (Survival Island: `move`, `gather`, `use`, `craft`, `place`, `plant`, `drink`, `attack`, `say`, `refuel`, `loot`; Town: `move`, `say`). |
| `payload` | any JSON | no | Command payload; see `docs/survival-validation.md` and `games/town/commands.ts` for per-command shapes. |
| `waitMs` | integer 1..30000 | 3000 | How long to wait for the matching `commandResult`. |

For **Town**:

- `move { dx, dy }` sets the visitor's direction intent (`dx`/`dy` finite
  numbers, length clamped by the server to 1; the server moves the visitor each
  tick with collision). `{ dx: 0, dy: 0 }` stops it. The handler returns
  `ok: true` (invalid payloads are ignored by the handler).
- `say { text }` broadcasts chat to all connected participants after trimming
  whitespace/control characters; `text` must be 1..120 characters or the
  handler ignores it. The resulting `chat` event (`{ from, entityId, text }`)
  arrives in a following state update — read it via `world_observe`.

The server attaches a fresh `requestId`, waits for `commandResult`, and returns
`{ ok, error?, tick, requestId, events }` where `events` are non-map/content
events observed during the wait. `ok: true` means the handler was dispatched;
gameplay outcome is in `events`/state (e.g. `notice`, `chat`). Unknown commands
return `ok: false, error: "unknown_command"`; command rate overflow returns
`"rate_limited"`; role-denied commands return `"forbidden"`; throwing handlers
return `"handler_error"` — all as normal tool results (`isError` not set).
Timeout returns a tool error (`isError: true`) with
`{ ok: false, error: "timeout", requestId, tick }`. Not joined/connected returns
`isError: true` with `{ error: "not_joined" }` or `{ error: "not_connected" }`.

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
   cached region such as `"default"` or `"islet"`; for Town use `x`/`y`/
   `width`/`height` to crop a window of the 128×128 grid) and `world_content`
   to inspect items/recipes (Survival Island) or roles/residents/places/biome
   labels (Town; `summary: true` compacts residents); retry briefly if the game
   sends them on join and the event has not arrived yet (`not_available`).
4. `world_observe` to inspect self, nearby entities/components and recent events
   (including `travel` events after portal travel and Town `chat`/`town-event`
   messages).
5. `world_command` with a game command (Survival Island: e.g. `move` to
   navigate, `gather` near resources/crops, `use` to eat/equip, `craft`,
   `place`/`plant`, `attack`, `say`, `refuel`, `store`/`take`/`loot`; Town:
   `move { dx, dy }` and `say { text }`).
6. `world_wait` / `world_observe` to see the world evolve (ticks, weather,
   seasons, AI creatures, residents/animals, other participants). Use
   `world_map` again if a new `map` event updates the current space, and after
   portal travel (`travel` event / changed `world_status.currentSpace`) read
   the destination map with `world_map` (or request a specific region with
   `space`).

Example JSON-RPC lines to call tools:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"world_map","arguments":{"format":"ascii"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"world_map","arguments":{"format":"ascii","space":"islet"}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"world_content","arguments":{}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"world_command","arguments":{"name":"say","payload":{"text":"hello from an AI agent"}}}}
```

Town examples (map window around the plaza, compact content, visitor commands):

```json
{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"world_map","arguments":{"format":"ascii","x":56,"y":54,"width":20,"height":12}}}
{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"world_content","arguments":{"summary":true}}}
{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"world_command","arguments":{"name":"move","payload":{"dx":0.7,"dy":-0.7}}}}
{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"world_command","arguments":{"name":"say","payload":{"text":"大家好，我是 AI 访客！"}}}}
```

## Errors

- Malformed JSON line → JSON-RPC parse error `-32700`, server stays up.
- Unknown method → `-32601`; unknown tool or invalid/missing arguments → `-32602`.
- Operational failures (`not_joined`, `not_available`, `invalid_map_data`,
  `invalid_window`, timeout, connection closed) are tool results with
  `isError: true`, not JSON-RPC errors.
