# Survival Island — Godot 4 example client

A small, self-contained Godot 4 desktop client that joins a running world server
(survival game) using the generated GDScript SDK (`WorldClient` / `WorldProtocol`)
and renders/plays the island with a minimal built-in UI. No plugins, assets or
extra dependencies are needed.

## Files

```
examples/godot/
  project.godot              Godot 4 project (1280x800, canvas_items stretch, gl_compatibility)
  main.tscn                  Main scene: full-rect Control with res://main.gd
  main.gd                    UI (built in code), SDK wiring, input, canvas rendering
  sdk/WorldProtocol.gd       Verbatim copy of sdk/godot/WorldProtocol.gd
  sdk/WorldClient.gd         Verbatim copy of sdk/godot/WorldClient.gd
  README.md                  This file
```

The two SDK files are **byte-for-byte copies** of `sdk/godot/` so this folder is a
standalone Godot project. Do not edit them here; after `pnpm sdk:gen` re-copy
them (see [SDK sync](#sdk-sync)).

## Requirements

- Godot **4.x** (validated with Godot 4.8.stable; uses `config_version=5` and
  `features=PackedStringArray("4.8", "GL Compatibility")`).
- Node.js 22+ and pnpm to run the server from the repository root.

## Quick start

1. Start the server from the repository root (default game is `survival`,
   default address `ws://localhost:3000`):

   ```bash
   pnpm install
   pnpm start
   ```

   Useful server options: `PORT=3100 pnpm start` (different port),
   `AUTH_TOKEN=secret pnpm start` (join token required),
   `WORLDS=alpha:survival,beta:demo pnpm start` (multi-world URLs such as
   `ws://localhost:3000/worlds/alpha`).

2. Import the project once (registers `class_name WorldClient` / `WorldProtocol`
   in the local `.godot/` cache), then run it:

   ```bash
   godot --headless --path examples/godot --import
   godot --path examples/godot
   ```

   Alternatively, open `examples/godot/project.godot` in the Godot 4 editor
   (which imports automatically) and press **Play** (`F5`).

   > On a clean checkout, run the `--import` step (or open the editor) before a
   > direct `godot --path examples/godot` launch; otherwise Godot has not yet
   > scanned the `class_name` scripts. Godot creates `.godot/` and `*.uid`
   > files locally on first import; they are generated caches and are not part
   > of the example sources.

3. In the **连接** (Connection) panel on the right:
   - **服务器** — server URL, default `ws://localhost:3000`. For a multi-world
     server use `ws://localhost:3000/worlds/<worldId>` (the `/` route goes to
     the default world).
   - **参与者** — `participantKey`, prefilled with a locally generated random
     key like `godot-player-<unix-seconds>-<random>`. Reusing the same key
     resumes your saved character; clearing it lets the server assign a guest
     key (written back on join). **随机** generates a new key.
   - **令牌** — optional `token` (masked input); required only when the server
     runs with `AUTH_TOKEN`.
   - Click **连接** (Connect). While connecting/joined the inputs are locked and
     the button becomes **断开** (Disconnect). Enter in any connection field
     also connects.

## Controls

| Input | Action |
| --- | --- |
| `W` `A` `S` `D` / arrow keys | Move (sends `move {dx,dy}` only when the vector changes; zero vector is sent on release, focus loss or when a text field grabs focus) |
| `E` or **采集 (E)** | `gather {}` — gather nearby resource/crop |
| `F` or **攻击 (F)** | `attack {}` — attack nearest hostile/huntable creature |
| `R` or **喝水 (R)** | `drink {}` — drink when near water |
| `G` or **搜刮 (G)** | `loot {}` — loot a nearby corpse |
| `T` or **添柴 (T)** | `refuel {}` — add wood to a nearby campfire |
| Chat field + `Enter` / **发送** | `say {text}` (1–120 chars, control characters stripped) |

Keyboard shortcuts and movement are ignored while a `LineEdit` has focus, so
typing in the chat/connection fields never moves the character. Clicking the
game canvas, any action button, or sending a chat message returns focus to game
controls. Buttons use `FOCUS_NONE` and all input is read from raw keys in
`_unhandled_input`.

## What the client shows

**Header HUD** — day / time (`HH:MM`) / season (`春季/夏季/秋季/冬季`) / phase
(`白天/夜晚`), weather (`晴朗/阴天/小雨/暴雨`), tide (`涨潮/退潮`, from
`Tide.level` on the world entity), short connection status, and tick / tickRate
/ RTT.

**Game canvas** (custom `Control` drawing, 20 px tiles):
- Renders the cached `map` event (`width`, `height`, `tiles`, `biomes`,
  optional `floodable`): water blue, sand tan, grass green, forest dark green,
  rock gray. When `Tide.level == "high"`, tiles listed in `floodable` are drawn
  as water. Unknown/missing tiles are handled gracefully.
- Camera centers on your own bound entity's transform, falling back to the map
  center.
- Draws every spatial entity from `WorldClient.entities` (skipping the global
  `world` entity): players (own player amber with glow and `（你）` label),
  trees, stones, driftwood, berry bushes, campfires (lit flame/glow or unlit
  ash with labels `篝火`/`熄灭`), crops (growth stages plus label
  `作物`/`作物（可收获）`), corpses (`<name>的遗体` with item count), rabbits,
  boars, wolves, and a generic marker for unknown kinds.
- Bars above entities: health bars whenever `Health` is present, campfire fuel
  bars (`fuelTicks/maxFuelTicks`), and crop growth bars (`growth/400`).
- Resource yield pips/counts from `ResourceNode.remaining`; night tint; season
  and weather overlays (rain/storm streaks, snow); dead overlay when own
  `Health.current <= 0`; control hint line.

**Sidebar panels**:
- **连接** — URL / participant key / token fields, Connect/Disconnect button,
  detailed status text (reject reasons: `protocol_mismatch`, `unauthorized`,
  `auth_error`, `participant_online`, `join_failed`; command errors:
  `rate_limited`, `unknown_command`, `handler_error`, `forbidden`; server errors and client
  errors), identity/entity/session meta, and quick-start hint.
- **状态与动作** — own `Health`, `Needs.hunger`, `Needs.thirst` progress bars
  with values; condition badge derived from `Status` (`温暖` when `nearFire`,
  `寒冷` when `cold`, `已倒下` when health <= 0, otherwise `正常`);
  gather/attack/drink/loot/refuel buttons.
- **背包与装备** — equipped tool/weapon labels (`Equipment.tool` /
  `Equipment.weapon`, resolved through the `content` event catalog) and the 8
  inventory slots from the owner-only `Inventory` component: item labels from
  `content.items[*].label`, counts, optional durability (`耐久 N` when the slot
  carries `durability`), and optional spoil countdown (`腐坏 Ns` / `已腐坏`
  computed from `spoilAtTick`, `WorldClient.current_tick` and `tick_rate`,
  falling back to 20 Hz).
- **消息与日志** — plain-text log (last 8 lines; no BBCode/HTML) for
  connection lifecycle, `notice`, `chat`, `gather`, `craft`, `placed`, `drink`,
  `refueled`, `looted`, `hit`, `defeated`, `player-died`, `player-respawned`,
  `resource-respawned`, `weather`, `season`, `tide`, `planted`, `crop-ripe`,
  `fire-out`, `item-broken`, `corpse-spawned`, `corpse-expired`, `boars-returned`,
  `rabbits-returned`, and unknown events; chat input row below.

All UI text is rendered with plain `Label` nodes (never HTML/BBCode), and a
`SystemFont` fallback list is used so Chinese labels render on typical desktop
systems.

### Text description of the window (screenshot not required)

```
+----------------------------------------------------------------------------------+
| 生存岛 · Godot 客户端      第 1 天 08:24 · 季节：春季 · 白天  天气：晴朗  潮汐：退潮  已加入世界  tick 128 · 20 Hz · RTT 12 ms |
+-----------------------------------------------------------+----------------------+
|                                                           | 连接                 |
|                    island map + entities                  | 服务器 [ws://...]    |
|              (centered on your player, 20 px tiles)       | 参与者 [godot-...] 随机 |
|                                                           | 令牌   [********]    |
|                     [你已倒下，等待重生…]                  | [断开] 已加入世界     |
|  WASD / 方向键 移动 · E 采集 · F 攻击 · R 喝水 ...          | 身份 ... · 实体 #92 ... |
|                                                           |----------------------|
| 消息与日志                                                 | 状态与动作            |
| ... last 8 log lines ...                                  | 角色 / 状态：正常     |
| [ 输入聊天内容，回车发送…                    ] [ 发送 ]      | 生命 [====] 100/100  |
|                                                           | 饥饿 [====]  69/100  |
|                                                           | 口渴 [====]  69/100  |
|                                                           | [采集(E)][攻击(F)][喝水(R)] |
|                                                           | [搜刮(G)][添柴(T)]   |
|                                                           |----------------------|
|                                                           | 背包与装备            |
|                                                           | 装备 — 工具：无 ｜ 武器：无 |
|                                                           | 1. 木头 ×3           |
|                                                           | 2. （空） ...         |
+-----------------------------------------------------------+----------------------+
```

## Headless smoke checks

The project parses, imports and runs without a display:

```bash
godot --headless --path examples/godot --import
timeout 8s godot --headless --path examples/godot --quit-after 3
```

Optional automation helpers (also handy for a live headless smoke test) — if
`EXAMPLE_WS_URL` is set, the client fills the form from the environment on
startup and connects automatically:

- `EXAMPLE_WS_URL` — e.g. `ws://127.0.0.1:3100` (also `/worlds/<id>`)
- `EXAMPLE_PLAYER_KEY` — optional participant key (defaults to the random key)
- `EXAMPLE_AUTH_TOKEN` — optional join token

```bash
# terminal 1: temporary server
PORT=3100 WORLD_DATA_DIR=/tmp/godot-smoke-data OPS_PORT=-1 pnpm start

# terminal 2: auto-connecting Godot client (Ctrl+C / timeout to stop)
EXAMPLE_WS_URL=ws://127.0.0.1:3100 EXAMPLE_PLAYER_KEY=godot-smoke \
  timeout 8s godot --headless --path examples/godot
# stdout: "[godot-example] joined as godot-smoke (entity #...)"
```

Validated with Godot 4.8.stable against the current protocol v2 server:
`--import` registers `WorldClient`/`WorldProtocol` classes, then a headless
`SceneTree` smoke using `sdk/WorldClient.gd` connected to a live survival
server, received `welcome` (protocol 2), accumulated replicated entities and
sent `move` with `ok=true` (`SMOKE ... welcome=true joined=true tick=33
entities=122 cmd=move ok=true code=0`). The client uses JSON framing by
default; the generated `WorldProtocol`/`WorldClient` include optional
`encoding`/`transfer_ticket` hello arguments for future use.

## SDK sync

`examples/godot/sdk/WorldProtocol.gd` and `examples/godot/sdk/WorldClient.gd`
are verbatim copies of the generated `sdk/godot/` files. After any protocol
change:

```bash
pnpm sdk:gen
cp sdk/godot/WorldProtocol.gd sdk/godot/WorldClient.gd examples/godot/sdk/
pnpm exec vitest run tests/godot-example.test.ts
```

`tests/godot-example.test.ts` asserts byte-for-byte equality with `sdk/godot/`
and checks the key project/scene/script/README content. It is pure filesystem
checking and does **not** require Godot or any external process, so CI works
without Godot installed.

## Notes and troubleshooting

- **Rejected joins**: the client maps `joined_rejected` reasons to Chinese
  messages (`unauthorized`, `participant_online`, `protocol_mismatch`,
  `join_failed`, `auth_error`). The generated SDK drains buffered packets even
  when `WebSocketPeer` has already transitioned to `STATE_CLOSED`, so a
  `reject` frame sent immediately before close is still delivered; if the
  server is unreachable the UI shows the generic connection-closed error.
- **Movement stops** when the window loses focus, when a text field gains
  focus, or when you disconnect; a zero `move` intent is sent whenever possible.
- **Auto-save / multi-world / auth** are server features: point the URL at
  `/worlds/<worldId>` and enter the token when `AUTH_TOKEN` is enabled.
- The generated SDK's `WorldClient` keeps the raw entity cache keyed by
  integer entity id (`entities[id]`) and exposes `own_entity_id`,
  `participant_key`, `session_id`, `current_tick` and `tick_rate`; this example
  only reads those fields and calls `connect_to_world`, `send_command`,
  `send_ping`, `close_connection` and `is_open`.
