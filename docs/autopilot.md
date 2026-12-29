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
