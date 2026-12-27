# Survival Island — validation game (code-first)

This game is the **validation vehicle** for the persistent world kernel. It lives
entirely under `games/survival/` (TS code, no JSON config) and must not require
kernel changes unless a real bug is found.

It should exercise: persistent shared world, multi-participant AOI sync,
owner-only inventory, authoritative commands, fixed-tick systems, events,
day/night clock, deterministic weather, cold/exposure status, fuel-burning
campfires, simple AI/combat, passive wildlife (rabbits), crafting/building,
death/respawn, corpse looting, snapshot save/restore and reconnect/resume.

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
| `Weather` | `{ kind: "clear" \| "overcast" \| "rain" \| "storm" }` | `true` | `true` |
| `Status` | `{ cold: boolean; nearFire: boolean }` (derived) | `true` | `false` |
| `Campfire` | `{ fuelTicks: number; maxFuelTicks: number; lit: boolean }` | `true` | `true` |
| `Corpse` | `{ name: string; items: Array<InventorySlot \| null>; expiresAtTick: number }` | `true` | `true` |
| `HuntCycle` | `{ lastNightDay: number; lastDay: number }` | `false` | `true` |
| `Intent` | `{ dx: number; dy: number }` | `false` | `false` |
| `Dead` | `{ respawnAtTick: number }` | `false` | `true` |
| `ActionCooldowns` | `{ attackReadyTick: number; drinkReadyTick: number; gatherReadyTick: number }` | `false` | `false` |
| `EnemyBrain` | `{ targetEid: number \| null; attackReadyTick: number; wanderX: number; wanderY: number; nextWanderTick: number; homeX: number; homeY: number }` | `false` | `false` |

Entity kinds:
- `world` — global singleton (no transform): `WorldClock`, `Weather`, `HuntCycle`.
- `player` — `PlayerInfo`, `Health`, `Needs`, `Inventory`, `Equipment`, `Status`,
  `Intent`, `ActionCooldowns`, transform. Dead players also carry `Dead`.
- `tree`, `stone`, `driftwood`, `berry_bush` — resources (`ResourceNode` + transform).
- `campfire` — structure (transform + `Campfire`; no ownerKey). Stays in the world
  even after burning out.
- `corpse` — transform + `Corpse`; no ownerKey. Spawned on player death when the
  player carried items; removed on loot-empty or expiry.
- `boar`, `wolf` — hostile enemies (`Health` + `EnemyBrain` + transform).
- `rabbit` — passive wildlife (`Health` 10 + `EnemyBrain` + transform; no attacks).

`Status` and `EnemyBrain` are `persist: false`; snapshots omit them and systems
recompute them after restore.

## Content (`games/survival/content.ts`)

Items (id, label, stack, kind):

| id | label | stack | kind | effect |
|---|---|---|---|---|
| `wood` | 木头 | 20 | material | also campfire fuel |
| `stone` | 石头 | 20 | material | — |
| `berry` | 浆果 | 10 | food | hunger +12, thirst +4 |
| `raw_meat` | 生肉 | 10 | food | hunger +18, health -5 (min 1) |
| `cooked_meat` | 熟肉 | 10 | food | hunger +40, health +10 |
| `axe` | 斧头 | 1 | tool | toolType `axe` (required for trees) |
| `spear` | 长矛 | 1 | weapon | attack 12 |
| `campfire` | 篝火 | 3 | placeable | places kind `campfire` (lit, with initial fuel) |

Recipes (id, label, inputs, station?):
- `axe`: `{ wood: 2, stone: 1 }`
- `spear`: `{ wood: 2, stone: 1 }`
- `campfire`: `{ wood: 3, stone: 2 }`
- `cooked_meat`: `{ raw_meat: 1 }`, station `campfire` (nearest campfire within
  3.0 must have `Campfire.lit === true`)

Resources (`ResourceNode`): tree (requires equipped tool `axe`): yields `wood` ×1,
max 3, respawn 600 ticks; stone: yields `stone` ×1, max 2, respawn 400; driftwood:
yields `wood` ×1, max 2, respawn 300; berry_bush: yields `berry` ×1, max 3,
respawn 240. Entity kind equals resource type. On depletion (`remaining → 0`)
set `respawnAtTick = tick + respawnTicks`; a system restores `remaining` to max
when due (`respawnAtTick = 0`).

Creature tuning:
- Boar: health 40, damage 6, attack cooldown 10 ticks, range 1.3, aggro 6,
  speed 2.6, wander speed 1.2 radius 6 every 80 ticks. `BOAR_COUNT = 6`.
- Wolf: health 30, damage 8, attack cooldown 10 ticks, range 1.3, aggro 11,
  speed 3.8, wander speed 1.2 radius 6 every 80 ticks. Night spawn count 2.
- Rabbit: passive (damage 0, no attacks), health 10, flees players within
  `RABBIT_FLEE_RADIUS = 4` at `RABBIT_SPEED = 3.2`, wanders at
  `RABBIT_WANDER_SPEED = 1.4` within `RABBIT_WANDER_RADIUS = 4` of home,
  re-picks its deterministic wander direction every
  `RABBIT_WANDER_INTERVAL_TICKS = 50` ticks. Drops `raw_meat` ×1 when killed.
  Initial count `RABBIT_COUNT = 10`; daily minimum `RABBIT_MIN_PER_DAY = 8`.
  Boars and wolves only consider players as targets, never rabbits.

On fresh world (`onCreate`): spawn singleton `world` entity (`WorldClock` day 1,
`Weather` clear, `HuntCycle { lastNightDay: 0, lastDay: 1 }`); place resources
deterministically (via seeded PRNG) on matching walkable tiles: ~12 driftwood
(sand), ~12 stone (rock), ~35 tree (forest), ~15 berry_bush (grass/forest). Then
spawn 6 boars on grass/forest at least 12 tiles from spawn, avoiding resource
tiles. Then spawn 10 rabbits deterministically on grass/forest tiles avoiding
resource/boar tiles, at least 5 tiles from spawn. No duplicates, all on walkable
tiles within bounds. Restores never call `onCreate`.

## Rules & tuning

- Tick rate default 20 (`dtMs = 50` at 20tps); always use `ctx.dtMs` / `ctx.tick`.
  Everything is deterministic; no `Math.random` or wall-clock time.
- Movement speed 4.5 tiles/s. Input intent `(dx,dy)` is clamped to unit length.
- Needs: hunger 100, thirst 100 start at 70; base decay 0.35/s hunger, 0.45/s
  thirst. At 0, health loses 2/s (each empty need adds damage). Health regenerates
  0.5/s up to max only when **not cold** and hunger > 40 and thirst > 40.
  Health max/start 100.
- Day length 1200 ticks (60s at 20tps): `timeOfDay = (tick % 1200) / 1200`,
  `day = floor(tick / 1200) + 1`, `phase = timeOfDay < 0.7 ? "day" : "night"`.
  `WorldClock` (world entity) updated every tick.

### Weather, cold and Status

- Deterministic pure schedule `weatherForTick(tick)` (`content.ts`):
  `WEATHER_SEGMENT_TICKS = 300`; segment index `seg = floor(tick / 300)`.
  For `tick < 300` (first segment / opening day) weather is always `"clear"`.
  Afterwards a fixed-seed integer hash of `seg` picks by weight:
  `"clear"` 40%, `"overcast"` 25%, `"rain"` 22%, `"storm"` 13%. Same tick always
  yields the same kind; weather varies across segments and days.
- `clockSystem` computes the weather each tick and stores `Weather` on the world
  entity. When the kind differs from the previously stored kind, it emits
  `"weather" { kind, day, tick }` to all sessions. No event is emitted when the
  computed kind equals the stored kind (including after restore when the derived
  value is unchanged). Initial `onCreate` weather is `"clear"`, so tick 1 emits no
  event.
- `needsSystem` updates each player's derived `Status` when it changes:
  - `nearFire` = within `CAMPFIRE_RANGE = 3.0` (same space) of a campfire entity
    with `Campfire.lit === true`.
  - `coldRisk` = phase `"night"` OR weather `"rain"` OR weather `"storm"`.
  - `cold = coldRisk && !nearFire`.
  - Cold multiplies hunger decay by `COLD_HUNGER_MULTIPLIER = 1.25`; it blocks
    health regeneration.
  - Weather separately scales thirst decay: rain × `RAIN_THIRST_MULTIPLIER = 0.6`,
    storm × `STORM_THIRST_MULTIPLIER = 0.5`, clear/overcast ×1.
  - Unlit campfires never warm. Starvation damage is unchanged.

### Campfire fuel and refueling

- Tuning: `CAMPFIRE_INITIAL_FUEL_TICKS = 1200`,
  `CAMPFIRE_MAX_FUEL_TICKS = 2400`, `WOOD_FUEL_TICKS = 600`,
  `CAMPFIRE_RANGE = 3.0`.
- `place` creates a `campfire` entity with transform and
  `Campfire { fuelTicks: 1200, maxFuelTicks: 2400, lit: true }`.
- `fireSystem` processes every entity kind `"campfire"` that has a `Campfire`
  component (missing component → ignored):
  - `fuelTicks > 0`: decrement by 1 and write the component. If it reaches 0,
    set `lit = false`; emit `"fire-out" { entityId }` only when transitioning
    `lit true → false`.
  - `fuelTicks <= 0`: if still `lit`, fix it to `lit = false` once, emitting
    `"fire-out"` for the true→false transition; no repeated events afterwards.
  - Campfire entities stay in the world after burning out; an unlit campfire
    cannot be used as a cooking station and does not warm players.
- `refuel {}` (no payload required): living bound player finds nearest campfire
  entity (lit or unlit, must have `Campfire`) within 3.0 in the same space, else
  notice `附近没有篝火`. Requires at least 1 `wood` in inventory, else notice
  `没有木头` (both checks happen before any mutation). Consumes 1 wood, sets
  `fuelTicks = min(maxFuelTicks, fuelTicks + WOOD_FUEL_TICKS)`, sets `lit = true`,
  emits `"refueled" { entityId: campfireEid, fuelTicks, by: playerEid }` and an
  info notice with the new fuel amount.

### Day/night, wolves and rabbits

- Night wolves: when phase transitions to night and `HuntCycle.lastNightDay !==
  day`, spawn 2 `wolf` entities (health 30) at forest tiles at least 10 tiles from
  every living player; set `lastNightDay = day`. During day, any remaining
  `wolf` entities are removed.
- Daily rabbits: when `HuntCycle.lastDay !== clock.day`, set `lastDay = day`,
  count living rabbits, and if count < `RABBIT_MIN_PER_DAY` (8), deterministically
  spawn the deficit on grass/forest tiles at least 8 tiles from living players
  and not overlapping existing entity tiles; emit `"rabbits-returned" { day,
  spawned }` when `spawned > 0`. No duplicate spawn same day after restore.
- Rabbit AI: if any living player is in the same space within 4 tiles, move
  directly away from the nearest player at 3.2 tiles/s with grid collision
  (x/y slide); otherwise wander around `EnemyBrain.home` at 1.4 tiles/s within
  4 tiles, re-picking direction deterministically every 50 ticks. Never enters
  water or leaves bounds. Fleeing laterally uses collision so it stays walkable.
- Boars/wolves keep the chase/attack/wander behavior (aggro by nearest living
  player only; attack when in range with cooldown; emit `hit`; apply death).
- Rabbits are huntable: player `attack` targets the nearest living enemy/huntable
  creature within 2.5 (including rabbits), applies weapon/fist damage, emits
  `hit`; on death emits `defeated` with `kind: "rabbit"`, destroys the entity and
  tries to add `raw_meat` ×1 to the killer's inventory (notice if full).

### Player commands, death, corpses and loot

- Player commands validation: payloads must be plain JSON with finite numbers /
  strings; never trust client. Invalid payload → ignore (or notice where useful).
  Commands requiring a living bound player are ignored when dead/unbound.
- Player combat: attack nearest living enemy within 2.5; damage = equipped
  weapon's `attack` or 3 (fists); cooldown 10 ticks; kill → destroy enemy, try
  add `raw_meat` ×1 to attacker inventory (notice if full), emit `defeated`.
- Death: when player Health reaches 0, before clearing inventory: if inventory
  has any item, create a `corpse` entity at the player's current transform/space
  (no ownerKey) with `Corpse { name: PlayerInfo.name ?? "未知", items:
  cloneInventory(inv).slots, expiresAtTick: tick + CORPSE_TTL_TICKS (1200) }`
  and emit `"corpse-spawned" { entityId, ownerEntityId, x, y }`. Empty inventory
  spawns no corpse/event. Then clear player inventory to 8 empty slots, zero
  Intent, add/update `Dead { respawnAtTick: tick + 60 }` (3s), emit
  `player-died`. When due: teleport to spawn, Health=100, Hunger=70, Thirst=70,
  remove Dead, emit `player-respawned`. Dead players skip movement/AI/commands
  (chat allowed).
- Corpse expiry: `resourcesSystem` destroys any `corpse` entity with
  `tick >= expiresAtTick` and emits `"corpse-expired" { entityId }` (exactly at
  the due tick).
- Inventory: 8 slots, stack by item maxStack, gather/craft outputs respect space;
  if output doesn't fit, reject action with notice and no side effects.
- Looting: command `loot {}` (living bound player). Finds nearest `corpse` with
  `Corpse` within `CORPSE_LOOT_RANGE = 1.5` in the same space, else notice
  `附近没有可搜刮的遗体`. Transfers items stack-aware from corpse slots into the
  player inventory as far as they fit (top up existing stacks first, then empty
  slots; partial stack split allowed; leftovers stay in the corpse). Both
  components updated atomically. If nothing can be taken (inventory full), notice
  `背包已满` with no event/mutation. If `taken > 0`: emit `"looted" { entityId:
  corpseEid, by: playerEid, taken, remaining }` (item counts), info notice, and
  destroy the corpse if no items remain.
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
  Station `campfire` requires nearest campfire within 3.0 to have `lit === true`,
  otherwise notice `需要在点燃的篝火旁`.
- Place: command `place { slot, x, y }` — item must be placeable; target within
  3.0 of player, walkable, in bounds, same space, and not within 0.8 of another
  non-player entity; consume 1; create entity kind `campfire` at target with
  transform + `Campfire { fuelTicks: 1200, maxFuelTicks: 2400, lit: true }`;
  emit `placed`.
- Drink: command `drink {}` — requires a water tile within 2.0 of player;
  cooldown 20 ticks; thirst +30 clamped; emit `drink` `{ entityId, thirst }` or
  notice if no water/cooldown.
- Say: command `say { text }` — string 1..120 chars, strip control chars; emit
  `chat { from: participantKey, text }` to all.
- Move: command `move { dx, dy }` — finite numbers, clamp magnitude ≤1, set
  player's Intent component.

## Commands summary (client → server `command` name/payload)

`move {dx,dy}`, `gather {target?}`, `use {slot}`, `craft {recipeId}`,
`place {slot,x,y}`, `drink {}`, `refuel {}`, `loot {}`, `attack {}`, `say {text}`.

`refuel` and `loot` accept empty/undefined payload (extra payload fields are
ignored if the payload is a plain object; malformed payloads are ignored).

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
| `refueled` | all | `{ entityId, fuelTicks, by }` |
| `looted` | all | `{ entityId, by, taken, remaining }` |
| `hit` | all | `{ by, target, damage }` |
| `defeated` | all | `{ by, kind, x, y }` |
| `player-died` | all | `{ entityId }` |
| `player-respawned` | all | `{ entityId }` |
| `corpse-spawned` | all | `{ entityId, ownerEntityId, x, y }` |
| `corpse-expired` | all | `{ entityId }` |
| `resource-respawned` | all | `{ entityId, kind }` |
| `weather` | all | `{ kind, day, tick }` |
| `fire-out` | all | `{ entityId }` |
| `rabbits-returned` | all | `{ day, spawned }` |

## System order (fixed)

1. `clock` — `WorldClock` update; compute/store `Weather` (+ `weather` event on
   kind change); `HuntCycle` day rollover + deterministic daily rabbit
   replenishment (`rabbits-returned`); night wolf spawn (once per night, sets
   `lastNightDay`) / day wolf despawn.
2. `fire` — decrement `Campfire.fuelTicks`, extinguish at 0 with `fire-out`,
   one-time fix for already-empty lit fires; ignores campfires without component.
3. `needs` — derive/update `Status` (nearFire/cold), hunger/thirst decay with
   cold and weather multipliers, starvation/regen (no regen while cold), death &
   respawn.
4. `movement` — player intent movement with grid collision.
5. `resources` — resource respawn; corpse expiry at `expiresAtTick` with
   `corpse-expired`.
6. `enemies` — boar/wolf chase/attack/wander (players only); rabbit flee/wander.

Commands are drained by the kernel before systems run each tick.

## Validation checklist

- Unit/integration tests under `tests/survival/` (or `tests/survival-*.test.ts`):
  map determinism/walkability, world init (world singleton, resources, boars,
  rabbits, Weather/HuntCycle defaults), join spawn, owner-only inventory,
  movement collision, gather/tool checks/respawn, craft/station(requires lit
  campfire)/full-inventory, use/drink/place(campfire with fuel), weather schedule
  determinism/first-segment clear/variation, weather component/event transitions,
  rain/storm thirst multipliers, night/rain/storm cold (`hunger ×1.25`, no regen),
  lit campfire warming vs unlit, `Status` updates, campfire fuel decrement/
  fire-out/one-time fix, refuel (wood consumption, clamp, relight, atomic
  failures), attack/combat/AI damage, rabbit spawns/biome/flee/wander/attack/
  drop/daily replenish/restart `lastDay`, boar/wolf behavior unchanged and not
  targeting rabbits, death/respawn, corpse spawn/empty-death, loot transfer
  (all/partial/stack limits/full inventory/range/space/destroy emptied), corpse
  expiry at exact tick, day/night wolves, chat, snapshot save/restore + resume
  (Weather, Campfire fuel/lit burning continues, Corpse items/expires and loot/
  expiry after restore, rabbits/EnemyBrain rebuild, HuntCycle/its lastDay,
  Status omitted and recomputed, no duplicate resources or weather events),
  command validation including `refuel`/`loot`.
- At least one real WebSocket e2e test with two participants on `survivalGame`
  (join, map/content events, visibility, chat, gather/craft, save/restart resume).
