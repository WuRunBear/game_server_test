# Survival Island — validation game (code-first)

This game is the **validation vehicle** for the persistent world kernel. It lives
entirely under `games/survival/` (TS code, no JSON config) and must not require
kernel changes unless a real bug is found.

It should exercise: persistent shared world, multi-participant AOI sync,
owner-only inventory, authoritative commands, fixed-tick systems, events,
day/night clock, simple AI/combat, crafting/building, death/respawn, snapshot
save/restore and reconnect/resume.

## World & map

- Deterministic 64×64 tile island generated from a fixed seed in `games/survival/map.ts`.
  Tiles: `0` water (not walkable), `1` sand, `2` grass, `3` forest, `4` rock.
  Walkable = any non-water tile.
- Transform coordinates are tile coordinates (continuous). Entities use space `"default"`.
- Spawn point: nearest walkable tile to (32, 32); players additionally offset on a
  small deterministic ring/spiral so multiple joiners don't stack.
- Movement collision is grid based: a moving entity checks its destination with
  radius ~0.3; if blocked it tries X-only then Y-only slide, else stays. Never enter water.
- On join, a session receives events `map` and `content` (see below).

## Components (`games/survival/components.ts`)

All must be included in the game's `components` list (so snapshots resolve them).

| Component | Shape | replicated | persist |
|---|---|---|---|
| `PlayerInfo` | `{ name: string }` | `true` | `true` |
| `Health` | `{ current: number; max: number }` | `true` | `true` |
| `Needs` | `{ hunger: number; maxHunger: number; thirst: number; maxThirst: number }` | `true` | `true` |
| `Inventory` | `{ slots: Array<{ itemId: string; count: number } \| null> }` (8 slots) | `"owner"` | `true` |
| `Equipment` | `{ tool: string \| null; weapon: string \| null }` | `true` | `true` |
| `ResourceNode` | `{ remaining: number; respawnAtTick: number }` | `true` | `true` |
| `WorldClock` | `{ day: number; timeOfDay: number; phase: "day" \| "night" }` | `true` | `true` |
| `HuntCycle` | `{ lastNightDay: number }` | `false` | `true` |
| `Intent` | `{ dx: number; dy: number }` | `false` | `false` |
| `Dead` | `{ respawnAtTick: number }` | `false` | `true` |
| `ActionCooldowns` | `{ attackReadyTick: number; drinkReadyTick: number; gatherReadyTick: number }` | `false` | `false` |
| `EnemyBrain` | `{ targetEid: number \| null; attackReadyTick: number; wanderX: number; wanderY: number; nextWanderTick: number; homeX: number; homeY: number }` | `false` | `false` |

Entity kinds: `world` (global singleton, no transform, holds `WorldClock` +
`HuntCycle`), `player`, `tree`, `stone`, `driftwood`, `berry_bush` (all resources
have `ResourceNode` + transform), `campfire` (structure; transform only),
`boar`, `wolf` (enemy + `Health` + `EnemyBrain` + transform).

## Content (`games/survival/content.ts`)

Items (id, label, stack, kind):

| id | label | stack | kind | effect |
|---|---|---|---|---|
| `wood` | 木头 | 20 | material | — |
| `stone` | 石头 | 20 | material | — |
| `berry` | 浆果 | 10 | food | hunger +12, thirst +4 |
| `raw_meat` | 生肉 | 10 | food | hunger +18, health -5 (min 1) |
| `cooked_meat` | 熟肉 | 10 | food | hunger +40, health +10 |
| `axe` | 斧头 | 1 | tool | toolType `axe` (required for trees) |
| `spear` | 长矛 | 1 | weapon | attack 12 |
| `campfire` | 篝火 | 3 | placeable | places kind `campfire` |

Recipes (id, label, inputs, station?):
- `axe`: `{ wood: 2, stone: 1 }`
- `spear`: `{ wood: 2, stone: 1 }`
- `campfire`: `{ wood: 3, stone: 2 }`
- `cooked_meat`: `{ raw_meat: 1 }`, station `campfire` (must be within 3.0 of a campfire entity)

Resources (`ResourceNode`): tree (requires equipped tool `axe`): yields `wood` ×1,
max 3, respawn 600 ticks; stone: yields `stone` ×1, max 2, respawn 400; driftwood:
yields `wood` ×1, max 2, respawn 300; berry_bush: yields `berry` ×1, max 3,
respawn 240. Entity kind equals resource type. On depletion (`remaining → 0`)
set `respawnAtTick = tick + respawnTicks`; a system restores `remaining` to max
when due (`respawnAtTick = 0`).

On fresh world (`onCreate`): spawn singleton `world` entity; place resources
deterministically (via seeded PRNG) on matching walkable tiles: ~12 driftwood
(sand), ~12 stone (rock), ~35 tree (forest), ~15 berry_bush (grass/forest).
No duplicates, all on walkable tiles within bounds. Restores never call onCreate.

## Rules & tuning

- Tick rate default 20 (`dtMs = 50` at 20tps); always use `ctx.dtMs` / `ctx.tick`.
- Movement speed 4.5 tiles/s. Input intent `(dx,dy)` is clamped to unit length.
- Needs: hunger 100, thirst 100 start at 70; decay 0.35/s hunger, 0.45/s thirst.
  At 0, health loses 2/s (each empty need adds damage). If hunger > 40 and
  thirst > 40, health regenerates 0.5/s up to max. Health max/start 100.
- Day length 1200 ticks (60s at 20tps): `timeOfDay = (tick % 1200) / 1200`,
  `day = floor(tick / 1200) + 1`, `phase = timeOfDay < 0.7 ? "day" : "night"`.
  `WorldClock` (world entity) updated every tick.
- Night wolves: when phase transitions to night and `HuntCycle.lastNightDay !==
  day`, spawn 2 `wolf` entities (health 30) at forest tiles at least 10 tiles from
  every living player; set `lastNightDay = day`. During day, any remaining
  `wolf` entities are removed. Boars (health 40) exist from `onCreate` (~6 spawned
  on grass/forest); wolves (health 30). Boar damage 6, wolf damage 8; attack
  cooldown 10 ticks (0.5s); attack range 1.3; aggro radius boar 6, wolf 11;
  speeds boar 2.6, wolf 3.8 tiles/s. Idle wander speed 1.2 within 6 tiles of home
  (re-pick direction every ~80 ticks deterministically without Math.random).
- Player commands validation: payloads must be plain JSON with finite numbers /
  strings; never trust client. Invalid payload → ignore (or notice where useful).
  Commands requiring a living bound player are ignored when dead/unbound.
- Player combat: attack nearest living enemy within 2.5; damage = equipped
  weapon's `attack` or 3 (fists); cooldown 10 ticks; kill → destroy enemy, try
  add `raw_meat` ×1 to attacker inventory (notice if full), emit `defeated`.
- Enemy AI: each tick find nearest living player in same space within aggro
  radius; chase and attack when in range (reduce Health, cooldown, emit `hit`).
  With no target: wander near home. Never enter water (grid collision).
- Death: when player Health reaches 0, clear inventory to empty 8 slots, zero
  Intent, add/update `Dead { respawnAtTick: tick + 60 }` (3s), emit `player-died`.
  When due: teleport to spawn, Health=100, Hunger=70, Thirst=70, remove Dead,
  emit `player-respawned`. Dead players skip movement/AI/commands (chat allowed).
- Inventory: 8 slots, stack by item maxStack, gather/craft outputs respect space;
  if output doesn't fit, reject action with notice and no side effects.
- Gathering: command `gather { target?: number }` — nearest resource within 2.2
  (or explicit target must be resource within 2.2 with `remaining > 0`). Tool
  check: tree requires `Equipment.tool === "axe"`. Cooldown 10 ticks via
  `ActionCooldowns.gatherReadyTick`. On success decrement remaining, add yield,
  update cooldown, emit `gather`. Insufficient tool / nothing nearby / full
  inventory → `notice` to actor, no mutation.
- Use item: command `use { slot }` — food: consume 1, apply effects (clamp health
  1..max, hunger/thirst 0..max); tool/weapon: set Equipment field; else notice.
- Craft: command `craft { recipeId }` — check inputs, station proximity, output
  fits; consume inputs and add output atomically; emit `craft`; failures notice.
- Place: command `place { slot, x, y }` (or `{ itemId, x, y }`? use slot) —
  item must be placeable; target within 3.0 of player, walkable, in bounds, same
  space, and not within 0.8 of another non-player entity; consume 1; create
  entity kind `campfire` at target with transform; emit `placed`.
- Drink: command `drink {}` — requires a water tile within 2.0 of player;
  cooldown 20 ticks; thirst +30 clamped; emit `drink` `{ entityId, thirst }` or
  notice if no water/cooldown.
- Say: command `say { text }` — string 1..120 chars, strip control chars; emit
  `chat { from: participantKey, text }` to all.
- Move: command `move { dx, dy }` — finite numbers, clamp magnitude ≤1, set
  player's Intent component.

## Commands summary (client → server `command` name/payload)

`move {dx,dy}`, `gather {target?}`, `use {slot}`, `craft {recipeId}`,
`place {slot,x,y}`, `drink {}`, `attack {}`, `say {text}`.

## Events summary (delivered in `state.events`)

| name | target | payload |
|---|---|---|
| `map` | on join, `emitTo` | `{ width: 64, height: 64, tiles: number[] (row-major), biomes: { "0": "water", "1": "sand", "2": "grass", "3": "forest", "4": "rock" } }` |
| `content` | on join, `emitTo` | `{ items: Record<id, {label,stack,kind,...}>, recipes: Array<{id,label,inputs,station?}> }` |
| `notice` | actor `emitTo` | `{ level: "info" \| "warn", message: string }` |
| `chat` | all | `{ from: string, text: string }` |
| `gather` | all | `{ entityId, kind, itemId, count }` |
| `craft` | all | `{ entityId, recipeId }` |
| `placed` | all | `{ entityId, itemId, x, y }` |
| `drink` | all | `{ entityId, thirst }` |
| `hit` | all | `{ by, target, damage }` |
| `defeated` | all | `{ by, kind, x, y }` |
| `player-died` | all | `{ entityId }` |
| `player-respawned` | all | `{ entityId }` |
| `resource-respawned` | all | `{ entityId, kind }` |

## System order (fixed)

1. `clock` — WorldClock update, night wolf spawn / day despawn.
2. `needs` — hunger/thirst decay, starvation/regen, death & respawn.
3. `movement` — player intent movement with grid collision.
4. `resources` — resource respawn.
5. `enemies` — AI chase/attack/wander.

Commands are drained by the kernel before systems run each tick.

## Validation checklist

- Unit/integration tests under `tests/survival/` (or `tests/survival-*.test.ts`):
  map determinism/walkability, world init, join spawn, owner-only inventory,
  movement collision, gather/tool checks/respawn, craft/station/full-inventory,
  use/drink/place, attack/combat/AI damage, death/respawn, day/night wolves,
  chat, snapshot save/restore + resume (no duplicate resources, clock/brain/state
  preserved), command validation.
- At least one real WebSocket e2e test with two participants on `survivalGame`
  (join, map/content events, visibility, chat, gather/craft, save/restart resume).
