# Autonomous participant bots (`agent:auto` survival, `agent:town` town)

Two standalone, scripted participant bots live here:

- `scripts/autopilot.ts` (`pnpm agent:auto`) plays the Survival Island
  gather/eat/drink/craft/flee loop (documented below).
- `scripts/town-autopilot.ts` (`pnpm agent:town`) joins a Town world as a
  visitor, reads the town map/content, steers around non-walkable tiles, visits
  places/POIs and regions, chats periodically and reports exploration stats
  (see [Town visitor bot](#town-visitor-bot-agenttown) below).

Both connect over the same WebSocket protocol v2 as web, Godot, load-test and
MCP clients, using the generated TypeScript SDK (`sdk/ts/WorldClient.ts`), and
are **real live participants** (commands travel through the normal gateway and
change real world state). They are deliberately simple heuristic bots, not LLM
agents.

# Autonomous survival participant bot (`agent:auto`)

`scripts/autopilot.ts` is a standalone, scripted survival participant. It
connects to a running world over the same WebSocket protocol v2 as web, Godot,
load-test and MCP clients, using the generated TypeScript SDK
(`sdk/ts/WorldClient.ts`), and plays the Survival Island loop autonomously:
move, gather, eat, drink, craft/equip basic tools and flee predators.

Unlike `sim:world` passive bots (which run inside a headless simulation) and the
MCP server (`agents/mcp-server.ts`, which exposes tools for an LLM to decide),
the autopilot is a **real live participant**. Its commands arrive through the
normal gateway, deplete real resource nodes, consume/collect inventory and show
up in the world state and evolution like any human player. It is deliberately a
simple heuristic bot, not an LLM agent.

## Run

Start a world server first, then start one or more autopilots:

```bash
pnpm start
pnpm agent:auto --url ws://127.0.0.1:3000 --duration 120
# stop after N decisions instead of (or in addition to) wall-clock duration:
pnpm agent:auto --url ws://127.0.0.1:3000 --duration 0 --ticks 100
# machine-readable final summary (logs stay on stderr):
pnpm agent:auto --url ws://127.0.0.1:3000 --duration 60 --json
# multi-world routing (/worlds/<id> is appended by the SDK worldUrl helper):
pnpm agent:auto --url ws://127.0.0.1:3000 --world-id alpha --participant-key bot-alpha
# auth required (token is never logged or included in the summary):
WORLD_TOKEN=... pnpm agent:auto --url ws://127.0.0.1:3000
pnpm agent:auto --url ws://127.0.0.1:3000 --token ... --duration 120
# interactive long run: duration 0 runs until SIGINT/SIGTERM
pnpm agent:auto --url ws://127.0.0.1:3000 --duration 0
# help
pnpm agent:auto --help
```

With pnpm you can also separate arguments with `--`
(`pnpm agent:auto -- --url ws://127.0.0.1:3000 --duration 120`).

Multiple bots can join the same world by running multiple processes (the
default `participantKey` is `autopilot-<random>`, so no key collides) or by
passing distinct `--participant-key` values. Deaths are handled: the bot waits
for respawn (stopping its movement intent) and continues playing; a run that
ends by duration/ticks/signal still exits 0 even if the bot died and respawned.

## Options

| Option | Env | Default | Meaning |
|---|---|---|---|
| `--url <ws-url>` | `WORLD_URL` | `ws://127.0.0.1:3000` | World WebSocket base URL (`ws://` or `wss://`). |
| `--world-id <id>` | `WORLD_ID` | — | Multi-world id; connects to `<url>/worlds/<id>`. |
| `--participant-key <key>` | `PARTICIPANT_KEY` | `autopilot-<random hex>` | Participant identity; 1..128 chars, no control chars. |
| `--token <token>` | `WORLD_TOKEN` or `AUTH_TOKEN` | — | Optional hello token for `AUTH_TOKEN`/account auth. Never logged or summarised. |
| `--duration <seconds>` | — | `60` | Run duration; `0` = run until SIGINT/SIGTERM. |
| `--ticks <n>` | — | — | Optional decision limit (stops after `n` decisions). |
| `--interval-ms <ms>` | — | `250` | Decision interval in milliseconds (1..600000). |
| `--json` | — | off | Print the final summary as one JSON line on stdout. |
| `--quiet` | — | off | Suppress action/notice progress logs (summary is still printed). |
| `-h`, `--help` | — | — | Print usage and exit 0. |

Unknown flags, missing values, malformed numbers/URLs, invalid participant
keys/tokens and extra positional arguments are rejected with a clear error and
**exit code 2**. Token values are never echoed in errors.

Diagnostics/progress logs go to **stderr** (only when not `--quiet`); stdout is
reserved for the final summary (JSON with `--json`, human text otherwise).

### Auth token

`--token` takes precedence over `WORLD_TOKEN`, which takes precedence over
`AUTH_TOKEN`. The token is sent only in the WebSocket `hello` message; it is
never printed, never included in the summary JSON, and any log/error line is
defensively redacted if the token string would appear in it.

### Exit codes and stop reasons

| Exit | `stopReason` | Meaning |
|---|---|---|
| `0` | `duration` | Joined run reached `--duration`. |
| `0` | `ticks` | Joined run reached `--ticks`. |
| `0` | `signal` | Joined run stopped on SIGINT/SIGTERM (socket closed cleanly). |
| `1` | `reject` | Server rejected the join (`lastReject`, e.g. `unauthorized`, `participant_online`). |
| `1` | `connect_failed` / `connect_timeout` | Could not connect or no welcome/reject in time. |
| `1` | `disconnect` | Socket closed unexpectedly before duration/ticks/signal. |
| `2` | — | Invalid CLI arguments (no connection attempted). |

The autopilot does not auto-reconnect. On duration, tick limit or signal it
closes the WebSocket cleanly (waiting briefly for the close handshake).

## Behavior and decision priorities

Each decision interval the bot reads its own wire entity (`client.entityId`:
`Health`, `Needs`, `Inventory`, `Equipment`, optional `Dead`), visible entities
from the AOI cache, the latest `content` event (items/recipes) and per-space
`map` event payloads (`width`, `height`, `tiles`, `floodable`, `space`). A
small fallback item/recipe catalog is used briefly before the `content` event
arrives; the `Tide` component is read to avoid tide-flooded tiles at high tide.

Per decision, in priority order:

1. **Dead**: stop movement intent and wait for respawn (`player-respawned`
   event/`Health > 0`).
2. **Drink / find water**: when thirst is low (`<= 60`), drink at the shore if
   within range (respecting the drink cooldown). Otherwise navigate by
   BFS/pathfinding to the nearest walkable shore tile next to water, avoiding
   water and (at high tide) floodable sand. Unreachable shore targets are
   skipped temporarily.
3. **Eat / heal**: when hunger is low (`<= 75`), health is low (`<= 45`) or
   thirst is very low without a usable water map, pick the best food slot from
   the inventory using the content catalog (`hunger`, `thirst`, `health`).
   Eating early also avoids letting gathered berries spoil. Negative-health
   foods are avoided unless healthy enough or critically hungry.
4. **Flee**: when a wolf/boar is within its flee radius and visible, move to
   the walkable neighbor tile that maximizes distance from the threat. The bot
   never fights predators.
5. **Craft basic tools**: when materials and inventory space allow, craft
   `axe` then `pickaxe` from the content recipes (verified by simulating input
   consumption and output capacity).
6. **Gather**: choose the nearest useful resource node/crop in the same space —
   `berry_bush`, `herb`, `driftwood`, `stone`, plus `tree`/`iron_rock` when the
   required tool is carried (it equips the right tool via `use` first) and ready
   `crop`s. Depleted nodes, unready crops, other spaces and yields that cannot
   fit the inventory are skipped; food resources are preferred when hungry or
   out of food. In gather range it sends `gather { target: eid }` (throttled to
   the server cooldown); otherwise it walks toward the node using 8-neighbor
   BFS over walkable map tiles (falling back to direct movement when no map is
   known, and blacklisting unreachable nodes temporarily).
7. **Idle**: when nothing useful is visible (e.g. inventory full), clear the
   movement intent (`move { dx: 0, dy: 0 }`) and wait for changes/respawns.

Movement directions are normalized unit vectors, and `move` is only re-sent
when the desired direction changes (or to stop), keeping command traffic low.
Commands are sent with `requestId` so `commandResult` acknowledgements are
counted as `commandsOk` / `commandsErrors`.

## Summary JSON

`--json` prints the final summary on stdout (single line; pretty-printed here
for readability):

```json
{
  "joined": true,
  "participantKey": "autopilot-1a2b3c4d",
  "worldId": null,
  "url": "ws://127.0.0.1:3000",
  "sessionId": "s12",
  "entityId": 93,
  "stopReason": "duration",
  "exitCode": 0,
  "durationMs": 120014,
  "decisions": 480,
  "tick": 2410,
  "tickRate": 20,
  "commandsSent": 145,
  "commandsOk": 145,
  "commandsErrors": 0,
  "commandsPending": 0,
  "commandsByName": { "move": 64, "gather": 51, "use": 22, "drink": 6, "craft": 2 },
  "actions": {
    "move": 63,
    "gather": 51,
    "eat": 19,
    "drink": 6,
    "craft": 2,
    "equip": 1,
    "flee": 4,
    "waitDead": 0
  },
  "resourcesGathered": { "berry": 18, "stone": 7, "wood": 9, "herb": 2 },
  "deaths": 0,
  "respawns": 0,
  "noticesReceived": 0,
  "lastNotice": null,
  "lastCommandError": null,
  "lastReject": null,
  "lastError": null,
  "contentReceived": true,
  "mapsReceived": ["default"],
  "final": {
    "alive": true,
    "dead": false,
    "space": "default",
    "position": { "x": 34.2, "y": 41.7 },
    "health": { "current": 100, "max": 100 },
    "needs": { "hunger": 68.4, "maxHunger": 100, "thirst": 74.1, "maxThirst": 100 },
    "equipment": { "tool": "axe", "weapon": null },
    "inventory": [
      { "slot": 0, "itemId": "berry", "count": 4 },
      { "slot": 1, "itemId": "stone", "count": 3 },
      { "slot": 2, "itemId": "wood", "count": 5 },
      { "slot": 3, "itemId": "axe", "count": 1 }
    ]
  }
}
```

(`commandsByName` only contains command names actually sent; the sample above
illustrates the shape.)

## Library / test API

`scripts/autopilot.ts` exports the runner and pure decision helpers so tests or
other scripts can embed it without CLI parsing:

- `runAutopilot(options): Promise<AutopilotSummary>` — connect and run with
  real timers (or an injected `clock`, `signal`, `durationMs`, `ticks`,
  `intervalMs`, `WebSocket`).
- `createAutopilot(options): AutopilotHandle` — connection handle with
  `ready`, `closed`, manual `step()`, `getSummary()` and idempotent `close()`.
  Tests inject a mock/clock to drive decisions deterministically against a
  real `WorldHost`/`WsGateway`.
- `parseAutopilotArgs(argv, env)` / `formatAutopilotUsage()` /
  `formatAutopilotSummary(summary)` / `autopilotExitCode(summary)`.
- Pure helpers: `chooseFoodSlot`, `canAddItemToInventory`, `collectAvailableToolTypes`,
  `findToolSlotForType`, `canCraftWithInventory`, `chooseCraftRecipe`,
  `selectGatherTarget`, `nextStepToward`, `findNearestWaterTarget`,
  `isNearWater`, `chooseFleeDirection`.

## Limitations

- **Simple heuristic, not an LLM**: no planning, dialogue, trading, base
  building, fishing, planting, looting or combat; it plays the core survival
  loop (eat/drink/gather/craft/flee) only. Use the MCP server
  (`docs/agent-mcp.md`) for LLM-driven agents.
- **Survival-tuned via wire data**: resource kinds, item stats and recipes come
  from the `content` event with fallback defaults; the bot understands the
  Survival Island command set (`move`, `gather`, `use`, `drink`, `craft`) and
  map tile convention (0 = water). On an unknown game it safely does less or
  nothing.
- **No reconnect / no persistence of its own**: if the socket drops the run
  ends with exit 1; the participant entity persists server-side and can be
  resumed by restarting with the same `--participant-key`.
- **AOI-bound**: it only gathers nodes visible in its area of interest and
  waits rather than exploring forever when none are available; it does not
  intentionally use portals or leave an island.
- **Not a load generator**: for stress/load tests use `pnpm load:test`; this
  bot is a single live participant with throttled commands. It does not depend
  on the Godot example project (`examples/godot/`), which remains only a client
  SDK integration test.

# Town visitor bot (`agent:town`)

`scripts/town-autopilot.ts` is a standalone, scripted Town participant. It
connects to a running town world (`GAME=town pnpm start`), joins as a normal
participant (the server binds it to a `visitor` entity), reads the town `map`
and `content` events, and explores the 128×128 town using ordinary
`move { dx, dy }` and `say { text }` commands through the gateway/SDK. It works
whether or not AI residents are enabled (`TOWN_AI_*`), and exits cleanly if
map/content arrive late or the world disconnects.

## Run

```bash
GAME=town pnpm start
pnpm agent:town --url ws://127.0.0.1:3000 --duration 30
# machine-readable summary (logs stay on stderr):
pnpm agent:town --url ws://127.0.0.1:3000 --duration 30 --json
# named visitor / multi-world / auth (token is never logged or summarised):
pnpm agent:town --url ws://127.0.0.1:3000 --participant-key town-bot-1
pnpm agent:town --url ws://127.0.0.1:3000 --world-id alpha --duration 60
WORLD_TOKEN=... pnpm agent:town --url ws://127.0.0.1:3000 --duration 30
# help
pnpm agent:town --help
```

With pnpm you can separate arguments with `--`
(`pnpm agent:town -- --url ws://127.0.0.1:3000 --duration 30`). Multiple bots
can join the same town (default `participantKey` is `town-bot-<random hex>` or
pass distinct `--participant-key` values); each conversation is broadcast via
state `chat` events.

## Options

| Option | Env | Default | Meaning |
|---|---|---|---|
| `--url <ws-url>` | `WORLD_URL` | `ws://127.0.0.1:3000` | World WebSocket base URL (`ws://` or `wss://`). |
| `--world-id <id>` | `WORLD_ID` | — | Multi-world id; connects to `<url>/worlds/<id>`. |
| `--participant-key <key>` | `PARTICIPANT_KEY` | `town-bot-<random hex>` | Participant identity; 1..128 chars, no control chars. Also used (truncated if long) as the chat bot label. |
| `--token <token>` | `WORLD_TOKEN` or `AUTH_TOKEN` | — | Optional hello token. Never logged or included in the summary; all log/error lines are redacted. |
| `--duration <seconds>` | — | `30` | Run duration; bounded to `1..3600` seconds. |
| `--interval-ms <ms>` | — | `200` | Decision interval in milliseconds (`50..60000`), i.e. ~5 Hz at the default. |
| `--json` | — | off | Print the final summary as one JSON line on stdout. |
| `--quiet` | — | off | Suppress progress/action logs (summary is still printed). |
| `-h`, `--help` | — | — | Print usage and exit 0. |

Unknown flags, missing values, malformed numbers/URLs, invalid participant
keys/tokens, durations outside `1..3600` and extra positional arguments are
rejected with a clear error and **exit code 2**. Token values are never echoed
in errors. Progress logs go to **stderr** (when not `--quiet`); stdout carries
only the final summary (JSON with `--json`, human text otherwise).

Exit codes mirror `agent:auto`:

| Exit | `stopReason` | Meaning |
|---|---|---|
| `0` | `duration` | Joined run reached `--duration` (or ended early on duration timer). |
| `0` | `signal` | Joined run stopped on SIGINT/SIGTERM. |
| `1` | `reject` | Server rejected the join (`lastReject`, e.g. `unauthorized`). |
| `1` | `connect_failed` / `connect_timeout` | Could not connect or no welcome/reject in time. |
| `1` | `disconnect` | Socket closed unexpectedly before duration/signal. |
| `2` | — | Invalid CLI arguments (no connection attempted). |

## Behavior

Each decision (default every 200 ms, ~5 Hz) the bot:

1. Reads its own visitor entity (`VisitorInfo`/`Transform`), samples its
   position (accumulating `distanceMoved` and `positionsSampled`), updates
   visited regions/places by proximity, and records unique observed residents
   and animals from replicated `ResidentInfo`/`AnimalInfo` components
   (including role and species counts — client-agnostic, so new genetics/forage
   components do not need to be known).
2. Counts recent state events (`map`, `content`, `chat`, `town-event`,
   `town-day`, `town-phase`, `town-weather`, ...), parses `map` into tiles,
   legend walkability flags, places (51: 33 buildings + 18 POIs) and 17 named
   regions, and parses `content` for game/place/role metadata.
3. Periodically sends a short `say` chat line (first after ~0.4 s, then at most
   once every 8 s; text is whitespace/control-cleaned, bounded to 120 chars,
   includes the bot label, and mixes Chinese/English greetings and sighting
   counts). Chat never spams and skips when commands are backed up.
4. Picks the nearest unvisited target from places/POIs and region centers
   (regions are visited when the visitor enters their rectangle; the most
   specific overlapping region is reported), and steers toward it with
   8-neighbor BFS over walkable tiles using the map legend's `walkable` flags
   (with corner-cut checks; fallback town tile table). Unreachable targets are
   skipped and reported in `targetsSkipped`.
5. Sends `move { dx, dy }` (direction vector with magnitude <= 1) only when the
   steering vector changes. Near the next waypoint/final target the magnitude is
   scaled down so one decision interval lands near the waypoint instead of
   overshooting (the server keeps the last intent between decisions). The bot
   sends at most one command per decision, caps pending commands at 6, and
   therefore stays far below the server's default 8 commands/tick and 128
   frames/tick budgets. The server stays authoritative for collision,
   movement and chat validation.

The bot does not reconnect: an unexpected socket close ends the run with exit
1, while the visitor entity persists server-side and can be resumed by
restarting with the same `--participant-key`.

## Summary JSON

`--json` prints the final summary on stdout (single line; pretty-printed here
for readability). Measured output from a 10 s live run against `GAME=town pnpm
start` (default 50 residents / 100 wildlife / 60 domestic, AI residents
disabled, dedicated port 3197):

```json
{
  "joined": true,
  "participantKey": "town-bot-e8bbf673",
  "worldId": null,
  "url": "ws://127.0.0.1:3197",
  "sessionId": "s1",
  "entityId": 212,
  "stopReason": "duration",
  "exitCode": 0,
  "durationMs": 10010,
  "decisions": 49,
  "tick": 210,
  "tickRate": 20,
  "game": "town",
  "contentReceived": true,
  "mapsReceived": ["default"],
  "commandsSent": 14,
  "commandsOk": 14,
  "commandsErrors": 0,
  "commandsPending": 0,
  "commandsByName": { "move": 12, "say": 2 },
  "actions": { "move": 12, "say": 2, "explore": 6, "wait": 0 },
  "chatsSent": 2,
  "lastChat": "[town-bot-e8bbf673] Hello from Carpentry Workshop! Just a visitor bot exploring town.",
  "distanceMoved": 52.142,
  "positionsSampled": 49,
  "placesVisited": ["carpentry", "plaza", "tailor", "well", "wildflower-meadow"],
  "buildingsVisited": ["carpentry", "tailor"],
  "poisVisited": ["plaza", "well", "wildflower-meadow"],
  "regionsVisited": ["town-center", "wildflower-meadow"],
  "targetsSkipped": 0,
  "residentsObserved": 50,
  "animalsObserved": 160,
  "residentsByRole": { "baker": 2, "carpenter": 2, "child": 5, "clerk": 2, "doctor": 1, "farmer": 8, "fisher": 2, "guard": 4, "merchant": 2, "retiree": 6, "shopkeeper": 2, "smith": 2, "stablehand": 1, "student": 6, "tailor": 1, "tavern_keeper": 2, "teacher": 2 },
  "animalsBySpecies": { "bird": 28, "cat": 14, "chicken": 12, "cow": 8, "deer": 22, "dog": 10, "fox": 10, "horse": 4, "rabbit": 34, "sheep": 12, "wolf": 6 },
  "eventsSeen": 8,
  "eventsByName": { "map": 1, "content": 1, "chat": 2, "town-event": 4 },
  "chatMessagesSeen": 2,
  "lastCommandError": null,
  "lastReject": null,
  "lastError": null,
  "final": {
    "space": "default",
    "position": { "x": 40.5, "y": 49.5 },
    "tile": { "x": 40, "y": 49, "code": 1, "name": "grass", "walkable": true },
    "region": null,
    "target": "building:smithy"
  }
}
```

Field notes: `placesVisited` includes buildings + POIs; `buildingsVisited` /
`poisVisited` are the subsets; `regionsVisited` uses region ids from the map
payload; `residentsByRole` / `animalsBySpecies` count unique entity ids seen
(sums match `residentsObserved` / `animalsObserved`); `eventsSeen` counts all
state events (including map/content) and `eventsByName` breaks them down;
`chatsSent` counts our `say` commands, `chatMessagesSeen` counts observed
`chat` events (including our own echo); `positionsSampled` is the number of
decision-time position samples; `final.tile.code/name/walkable` come from the
map payload's tiles/legend.

## Library / test API

`scripts/town-autopilot.ts` exports pure helpers and the runner for tests or
other scripts:

- `runTownAutopilot(options)` / `createTownAutopilot(options)` — real
  WebSocket participant via the generated TS SDK with the same options
  (`url`, `worldId`, `participantKey`, `token`, `durationMs`, `intervalMs`,
  `connectTimeoutMs`, `quiet`, `log`, `WebSocket`, `signal`, `clock`).
- `parseTownAutopilotArgs(argv, env)` / `formatTownAutopilotUsage()` /
  `formatTownAutopilotSummary(summary)` / `townAutopilotExitCode(summary)`.
- Map/steering helpers: `parseTownMapPayload`, `parseTownContentPayload`,
  `isWalkableTileCode`, `isWalkableAt`, `findNearestWalkableTile`,
  `nextTownStepToward`, `regionAt`, `buildTownTargets`, `pickNextTownTarget`,
  `DEFAULT_TOWN_TILE_WALKABILITY`.
- Chat helpers: `makeTownChatLine`, `formatTownChatMessage`.

## Limitations

- **Simple heuristic, not an LLM**: it explores nearest unvisited places and
  regions and chats, but does not converse about world state, follow residents,
  or use an LLM (use `agents/mcp-server.ts` for LLM-driven town agents).
- **No reconnect/own persistence** and **no map generation**: it uses only the
  server-sent map/content/state payloads and never reads game internals.
- **Not a load generator**: one throttled live participant per process; see
  `pnpm load:test` for stress tests.
