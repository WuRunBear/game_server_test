# Survival Island — validation game (code-first)

This game is the **validation vehicle** for the persistent world kernel. It lives
entirely under `games/survival/` (TS code, no JSON config) and must not require
kernel changes unless a real bug is found.

It should exercise: persistent shared world, multi-participant AOI sync,
owner-only inventory, authoritative commands, fixed-tick systems, events,
day/night clock, seasons and deterministic seasonal weather, deterministic tides
with floodable sand, cold/exposure status, fuel-burning campfires, farming/crops,
item durability and food spoilage, simple AI/combat, passive wildlife (rabbits),
boar population replenishment, crafting/building, death/respawn, corpse looting,
snapshot save/restore, reconnect/resume and closed-form offline evolution.

## World & map

- Deterministic 64×64 tile island generated from a fixed seed in `games/survival/map.ts`.
  Tiles: `0` water (not walkable), `1` sand, `2` grass, `3` forest, `4` rock.
  Walkable = any non-water tile (except tide-flooded sand during high tide below).
- Transform coordinates are tile coordinates (continuous). Entities use space `"default"`.
- Spawn point: nearest walkable tile to (32, 32); players additionally offset on a
  small deterministic ring/spiral so multiple joiners don't stack. Player spawns
  never land on a tide-floodable tile (fallback skips them).
- Movement collision is grid based: a moving entity checks its destination with
  radius ~0.3; if blocked it tries X-only then Y-only slide, else stays. Never enter water.
  During high tide flooded sand tiles are blocked too, with an escape rule for
  entities already standing in shallow flood (see Tides).
- On join, a session receives events `map` and `content` (see below).
- The `map` payload includes `floodable: number[]`, the sorted row-major tile
  indices of tide-floodable sand tiles.

## Components (`games/survival/components.ts`)

All must be included in the game's `components` list (so snapshots resolve them).

| Component | Shape | replicated | persist |
|---|---|---|---|
| `PlayerInfo` | `{ name: string }` | `true` | `true` |
| `Health` | `{ current: number; max: number }` | `true` | `true` |
| `Needs` | `{ hunger: number; maxHunger: number; thirst: number; maxThirst: number }` | `true` | `true` |
| `Inventory` | `{ slots: Array<InventorySlot \| null> }` (8 slots); `InventorySlot = { itemId: string; count: number; durability?: number; spoilAtTick?: number }` | `"owner"` | `true` |
| `Equipment` | `{ tool: string \| null; weapon: string \| null }` | `true` | `true` |
| `ResourceNode` | `{ remaining: number; respawnAtTick: number }` | `true` | `true` |
| `WorldClock` | `{ day: number; timeOfDay: number; phase: "day" \| "night" }` | `true` | `true` |
| `Weather` | `{ kind: "clear" \| "overcast" \| "rain" \| "storm" }` | `true` | `true` |
| `Season` | `{ name: "spring" \| "summer" \| "autumn" \| "winter" }` | `true` | `true` |
| `Tide` | `{ level: "low" \| "high"; value: number }` | `true` | `true` |
| `Crop` | `{ growth: number; ready: boolean }` | `true` | `true` |
| `Status` | `{ cold: boolean; nearFire: boolean }` (derived) | `true` | `false` |
| `Campfire` | `{ fuelTicks: number; maxFuelTicks: number; lit: boolean }` | `true` | `true` |
| `Corpse` | `{ name: string; items: Array<InventorySlot \| null>; expiresAtTick: number }` | `true` | `true` |
| `HuntCycle` | `{ lastNightDay: number; lastDay: number; lastBoarDay: number }` | `false` | `true` |
| `Intent` | `{ dx: number; dy: number }` | `false` | `false` |
| `Dead` | `{ respawnAtTick: number }` | `false` | `true` |
| `ActionCooldowns` | `{ attackReadyTick: number; drinkReadyTick: number; gatherReadyTick: number }` | `false` | `false` |
| `EnemyBrain` | `{ targetEid: number \| null; attackReadyTick: number; wanderX: number; wanderY: number; nextWanderTick: number; homeX: number; homeY: number }` | `false` | `false` |

Entity kinds:
- `world` — global singleton (no transform): `WorldClock`, `Weather`, `Season`,
  `Tide`, `HuntCycle`.
- `player` — `PlayerInfo`, `Health`, `Needs`, `Inventory`, `Equipment`, `Status`,
  `Intent`, `ActionCooldowns`, transform. Dead players also carry `Dead`.
- `tree`, `stone`, `driftwood`, `berry_bush` — resources (`ResourceNode` + transform).
- `crop` — player-planted crop (`Crop` + transform; no ownerKey).
- `campfire` — structure (transform + `Campfire`; no ownerKey). Stays in the world
  even after burning out.
- `corpse` — transform + `Corpse`; no ownerKey. Spawned on player death when the
  player carried items; removed on loot-empty or expiry.
- `boar`, `wolf` — hostile enemies (`Health` + `EnemyBrain` + transform).
- `rabbit` — passive wildlife (`Health` 10 + `EnemyBrain` + transform; no attacks).

`Status` and `EnemyBrain` are `persist: false`; snapshots omit them and systems
recompute them after restore.

## Content (`games/survival/content.ts`)

Items (id, label, stack, kind, optional durability/spoil fields, effect):

| id | label | stack | kind | extra / effect |
|---|---|---|---|---|
| `wood` | 木头 | 20 | material | also campfire fuel |
| `stone` | 石头 | 20 | material | — |
| `berry` | 浆果 | 10 | food | hunger +12, thirst +4; `spoilTicks: 600`, `spoilInto: "rotten"` |
| `raw_meat` | 生肉 | 10 | food | hunger +18, health -5 (min 1); `spoilTicks: 600`, `spoilInto: "rotten"` |
| `cooked_meat` | 熟肉 | 10 | food | hunger +40, health +10; `spoilTicks: 1200`, `spoilInto: "rotten"` |
| `rotten` | 腐肉 | 10 | food | hunger +4, health -10 (min 1) |
| `axe` | 斧头 | 1 | tool | toolType `axe` (required for trees); `maxDurability: 80` |
| `spear` | 长矛 | 1 | weapon | attack 12; `maxDurability: 50` |
| `campfire` | 篝火 | 3 | placeable | places kind `campfire` (lit, with initial fuel) |

`ItemDef` also carries optional `maxDurability`, `spoilTicks`, `spoilInto`;
`buildContentPayload()` serializes all item fields (including `rotten`).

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
  speed 2.6, wander speed 1.2 radius 6 every 80 ticks. Initial
  `BOAR_COUNT = 6`; daily minimum `BOAR_MIN_PER_DAY = 5`; at most
  `BOAR_DAILY_SPAWN = 2` respawn per day.
- Wolf: health 30, damage 8, attack cooldown 10 ticks, range 1.3, aggro 11,
  speed 3.8, wander speed 1.2 radius 6 every 80 ticks. Night spawn count 2.
- Rabbit: passive (damage 0, no attacks), health 10, flees players within
  `RABBIT_FLEE_RADIUS = 4` at `RABBIT_SPEED = 3.2`, wanders at
  `RABBIT_WANDER_SPEED = 1.4` within `RABBIT_WANDER_RADIUS = 4` of home,
  re-picks its deterministic wander direction every
  `RABBIT_WANDER_INTERVAL_TICKS = 50` ticks. Drops `raw_meat` ×1 when killed.
  Initial count `RABBIT_COUNT = 10`; daily minimum `RABBIT_MIN_PER_DAY = 8`.
  Boars and wolves only consider players as targets, never rabbits.

Seasons (`content.ts`, exported):
- `SEASON_ORDER = ["spring", "summer", "autumn", "winter"]`,
  `SEASON_DAYS = 2` (each season lasts 2 in-game days = 2400 ticks; day length
  stays 1200 ticks).
- `seasonForDay(day)` = `SEASON_ORDER[floor((max(1, day) - 1) / SEASON_DAYS) % 4]`;
  `seasonForTick(tick)` uses the tick's clock day (`floor(tick / 1200) + 1`).
  Days 1–2 spring, 3–4 summer, 5–6 autumn, 7–8 winter, repeating.

Crops (`content.ts`, exported):
- `CROP_MATURE_GROWTH = 400`, `SEASON_GROWTH_MULTIPLIER = { spring: 1.2,
  summer: 1.0, autumn: 0.7, winter: 0.25 }`, `PLANT_RANGE = 3.0`,
  `CROP_MIN_ENTITY_DISTANCE = 0.8`, `CROP_BERRY_YIELD = 2`.

On fresh world (`onCreate`): spawn singleton `world` entity (`WorldClock` day 1,
`Weather` clear, `Season` spring, `Tide { level: "low", value: 0 }`,
`HuntCycle { lastNightDay: 0, lastDay: 1, lastBoarDay: 1 }`); place resources
deterministically (via seeded PRNG) on matching walkable tiles: ~12 driftwood
(sand), ~12 stone (rock), ~35 tree (forest), ~15 berry_bush (grass/forest).
Tide-floodable sand tiles are excluded from resource/spawn planning (so
driftwood is only on non-floodable sand; animal planners also skip floodable
tiles, though they already use grass/forest), and player spawns skip floodable
tiles. Then spawn 6 boars on grass/forest at least 12 tiles from spawn, avoiding
resource tiles. Then spawn 10 rabbits deterministically on grass/forest tiles
avoiding resource/boar tiles, at least 5 tiles from spawn. No duplicates, all on
walkable tiles within bounds. Restores never call `onCreate`.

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

### Seasons, weather, cold and Status

- `clockSystem` derives the current season from the clock day
  (`seasonForDay(day)`), stores `Season` on the world entity (updating when
  missing or changed), and emits `"season" { name, day }` to all sessions only
  when the season name differs from the previously stored name. Initial
  `onCreate` season is `"spring"`; a restored midsummer entity keeps its
  persisted `Season` and emits no event when the derived name is unchanged.
- Deterministic pure schedule `weatherForTick(tick)` (`content.ts`):
  `WEATHER_SEGMENT_TICKS = 300`; segment index `seg = floor(tick / 300)`.
  For `tick < 300` (first segment / opening day) weather is always `"clear"`.
  Afterwards a fixed-seed integer hash of `seg` picks from
  `clear/overcast/rain/storm` using the weights of the season containing the
  tick (`WEATHER_WEIGHTS_BY_SEASON`, exported):

  | Season | clear | overcast | rain | storm |
  |---|---|---|---|---|
  | spring | 0.45 | 0.25 | 0.20 | 0.10 |
  | summer | 0.55 | 0.20 | 0.15 | 0.10 |
  | autumn | 0.35 | 0.30 | 0.22 | 0.13 |
  | winter | 0.30 | 0.28 | 0.18 | 0.24 |

  Same tick always yields the same kind; weather varies across segments/days.
- `clockSystem` computes the weather each tick and stores `Weather` on the world
  entity. When the kind differs from the previously stored kind, it emits
  `"weather" { kind, day, tick }` to all sessions. No event is emitted when the
  computed kind equals the stored kind (including after restore when the derived
  value is unchanged). Initial `onCreate` weather is `"clear"`, so tick 1 emits no
  event.
- `needsSystem` updates each player's derived `Status` when it changes:
  - `nearFire` = within `CAMPFIRE_RANGE = 3.0` (same space) of a campfire entity
    with `Campfire.lit === true`.
  - `coldRisk` = phase `"night"` OR weather `"rain"` OR weather `"storm"` OR
    season `"winter"`.
  - `cold = coldRisk && !nearFire`.
  - Cold multiplies hunger decay by `COLD_HUNGER_MULTIPLIER = 1.25`; it blocks
    health regeneration.
  - Weather separately scales thirst decay: rain × `RAIN_THIRST_MULTIPLIER = 0.6`,
    storm × `STORM_THIRST_MULTIPLIER = 0.5`, clear/overcast ×1.
  - Unlit campfires never warm. Starvation damage is unchanged.

### Tides and floodable sand

- Exported constants (`content.ts`, implemented in `tide.ts`):
  `TIDE_PERIOD_TICKS = 600` (30s at 20tps), `TIDE_HIGH_THRESHOLD = 0.5`.
  Pure helper `tideAtTick(tick)` computes `p = (tick % 600) / 600`,
  `value = round3(0.5 - 0.5 * cos(2πp))` (0 at tick 0, 0.5 at 150/450, 1 at
  300) and `level = value >= 0.5 ? "high" : "low"`. Over each 600-tick cycle
  the tide is high for ~301 ticks and low for ~299 ticks (low around the start
  and end of the cycle, high centered on the half-period peak).
- `clockSystem` stores `Tide { level, value }` on the world entity every tick
  (rounded to 3 decimals). When the level changes from the previously stored
  level it emits `"tide" { level, value }` to all sessions. `Tide` is replicated
  and persisted; a restored entity with the same level emits no duplicate event.
- Floodable sea sand: `isTideFloodableTile(tx, ty, tile)` selects sand tiles
  (`tile === 1`) deterministically with a fixed-seed `hash32` of tile
  coordinates and threshold `TIDE_FLOODABLE_RATIO = 0.42` (`hash / 2^32 <
  0.42`). A tile is flooded at a tick iff `tideAtTick(tick).level === "high"`
  and it is floodable sand: `isTileTideFloodedAt(map, tx, ty, tick)`.
- Helpers: `isTileWalkableAtTime(map, tx, ty, tick)` (water/bounds/flood),
  `isPositionWalkableAtTime(map, x, y, radius, tick)` and
  `isWalkableAtTime(map, x, y, tick, radius = 0.3)` check the entity circle
  samples; `moveWithCollision(map, x, y, dx, dy, radius, tick = 0)` accepts the
  current tick. Movement and enemy AI pass `ctx.tick`.
- High-tide collision: entities on dry land cannot walk into flooded sand (the
  circle is blocked like water). Escape rule: if the entity's current circle
  already touches a flooded tile (e.g. the tide rose under it), it may move as
  long as the destination stays in bounds and off deep water, so it can walk
  out and is never trapped. Entities can therefore stand in shallow flood
  during high tide and leave it, but dry-land entities cannot enter it.
- `place` and `plant` reject targets whose tile is not walkable at the current
  tick (including tide-flooded sand) with the usual warn notices. `drink`
  continues to use fresh water tiles only (`nearestWaterDistance` on water).
- Resource/spawn planning avoids floodable tiles (driftwood remains on
  non-floodable sand); player spawns skip floodable tiles.
- `buildMapPayload` (and the `map` event) adds `floodable: number[]`: sorted
  ascending row-major tile indices (`ty * width + tx`) of floodable sand tiles,
  matching `isTideFloodableTile`. `width`/`height`/`tiles`/`biomes` unchanged.
- Offline: `advanceOffline` sets `Tide` on the world entity to
  `tideAtTick(toTick)` with no events.

### Item metadata, durability and food spoilage

- `InventorySlot` has optional `durability?: number` and `spoilAtTick?: number`;
  existing slots without them remain valid plain data. All copies (inventory
  helpers, corpse creation/copy, loot transfer, plant consumption) preserve
  these fields.
- New stacks created by item additions (`gather` resources/crops, `craft`
  output, enemy drops, loot into a new/merged slot) initialize
  `durability = maxDurability` when defined and
  `spoilAtTick = currentTick + spoilTicks` when defined. Helpers:
  `createItemSlot(itemId, count, currentTick)` and
  `addItem(inv, itemId, count, currentTick = 0)`. Pre-existing stacks without
  metadata still work: wear initializes missing durability to `maxDurability`
  before decrementing; loot/splitting preserves existing metadata and newly
  created destination stacks fill missing metadata from the item defaults using
  the current tick.
- Stacking merge: spoilable stacks keep the earliest `spoilAtTick` (min when
  both defined; keep whichever is defined when only one is). Durable items
  (`axe` 80, `spear` 50) have `stack: 1`.
- Durability wear:
  - Gathering a tree with an `axe` equipped decrements the equipped tool's
    matching slot by 1 after the yield is added (slot with defined durability
    preferred, else first matching). Reaching 0 removes the item slot, clears
    `Equipment.tool` if it matches, emits `"item-broken" { entityId, itemId,
    slot }` to all and sends a warn notice; the gather still succeeds.
  - A successful attack that deals damage with an equipped weapon having
    `attack` (spear) decrements its slot the same way. Reaching 0 removes the
    item, clears `Equipment.weapon`, emits `"item-broken"` and a warn notice;
    the damage/hit still applies. Fist attacks and non-tool gathers (driftwood,
    stone, berries, crops) cause no wear.
- Spoilage system (`spoilSystem`, ordered after `crops` and before `needs`):
  every tick, player inventories and corpse items have slots whose ItemDef has
  `spoilTicks`/`spoilInto`, whose `spoilAtTick` is defined, and where
  `tick >= spoilAtTick`, converted to `spoilInto` (if that item exists) keeping
  `count` and dropping `spoilAtTick`/`durability`. Player owners active in a
  session receive a warn `notice` `物品腐坏了：<from> → <to>` per spoiled slot;
  corpses update silently. Null/unknown/malformed slots are skipped. `rotten`
  (腐肉) is food: hunger +4, health -10 (clamped to min 1), stack 10; it does
  not spoil further.
- Offline: `advanceOffline` converts spoiled player/corpse slots using
  `toTick` (`spoilAtTick <= toTick`) with no notices/events. Expired corpses
  are destroyed first and not spoiled.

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

### Crops and farming

- Component `Crop { growth: number; ready: boolean }` (replicated, persisted) on
  entities kind `"crop"` (transform, no ownerKey).
- `cropsSystem` (after `fire`, before `needs`): for each entity kind `"crop"`
  with a `Crop` component that is not `ready`, read the current season from the
  world entity's `Season` component (fallback `"spring"` if missing) and advance
  `growth = min(CROP_MATURE_GROWTH, roundTo3(growth +
  SEASON_GROWTH_MULTIPLIER[season] * (dtMs / 50)))` (at 20 tps: +1.2 spring,
  +1.0 summer, +0.7 autumn, +0.25 winter per tick; growth kept rounded to 3
  decimals). When growth reaches `CROP_MATURE_GROWTH` (400) and the crop was not
  ready, set `ready = true` and emit `"crop-ripe" { entityId }` to all. Ready
  crops skip updates (partial restored `Crop` growth resumes from the persisted
  value). `Crop` values are plain JSON.
- `plant { slot, x, y }` (living bound player only, same dead/unbound guards as
  other commands):
  - `slot` must be an integer in `0..7`; the slot must be non-null with
    `itemId === "berry"` and `count >= 1`, else notice warn (e.g. `需要浆果`).
  - `x`/`y` must be finite; target must be within `PLANT_RANGE = 3.0` (Euclidean)
    of the player (uses the player's space), else notice warn `距离太远`.
  - Target tile must be in bounds and walkable via the map helpers, else notice
    warn `这里无法种植`.
  - No other transformed entity in the player's space may be within
    `CROP_MIN_ENTITY_DISTANCE = 0.8` of the target (the acting player is
    excluded; all transformed entities count: resources, crops, buildings,
    creatures, players), else notice warn `这里无法种植`.
  - All checks happen before mutation (atomic). On success consume 1 berry from
    the chosen slot (slot becomes null when count reaches 0), create entity kind
    `"crop"` at `{ x, y, space: playerSpace }` with
    `Crop { growth: 0, ready: false }` and no ownerKey, emit `"planted"
    { entityId, by: playerEid, x, y }`, and send an info notice. Commands run
    before systems, so the crop also receives that tick's growth if the tick
    is not yet over.
- `gather` harvests crops as well as resource nodes:
  - Explicit `target` is used when the entity exists within `GATHER_RANGE = 2.2`
    and is a resource node with `remaining > 0` or a crop (`kind === "crop"` with
    a `Crop` component). Otherwise selection falls back to the nearest eligible
    candidate (resources with `remaining > 0` and crops within 2.2, same space;
    deterministic tie-break by distance then ascending entity id).
  - Cooldown is checked before target selection (`ActionCooldowns.gatherReadyTick`,
    10 ticks) and applies to both resources and crops.
  - Chosen crop not ready: notice warn `作物尚未成熟`, no cooldown, no mutation.
  - Chosen crop ready: dry-run inventory fit for `berry` × `CROP_BERRY_YIELD` (2);
    if full notice warn `背包已满` with no mutation; else add 2 berries, reset
    `Crop` to `{ growth: 0, ready: false }` via `setComponent`, set the 10-tick
    gather cooldown, emit `"gather" { entityId: playerEid, kind: "crop",
    itemId: "berry", count: 2 }`, and send an info notice.
  - Resource gathering behavior is unchanged (tree requires axe, yields 1,
    depletes/respawns); explicit depleted resource with no other nearby candidate
    keeps the `资源已耗尽` warning.

### Day/night, wolves, boars and rabbits

- Night wolves: when phase transitions to night and `HuntCycle.lastNightDay !==
  day`, spawn 2 `wolf` entities (health 30) at forest tiles at least 10 tiles from
  every living player; set `lastNightDay = day`. During day, any remaining
  `wolf` entities are removed.
- Daily rabbits: when `HuntCycle.lastDay !== clock.day`, set `lastDay = day`,
  count living rabbits, and if count < `RABBIT_MIN_PER_DAY` (8), deterministically
  spawn the deficit on grass/forest tiles at least 8 tiles from living players
  and not overlapping existing entity tiles; emit `"rabbits-returned" { day,
  spawned }` when `spawned > 0`. No duplicate spawn same day after restore.
- Daily boars: `HuntCycle.lastBoarDay` starts at 1. When
  `HuntCycle.lastBoarDay !== clock.day`, set `lastBoarDay = day`, count living
  boars (kind `"boar"` with Health > 0), and if count < `BOAR_MIN_PER_DAY` (5),
  deterministically spawn `min(BOAR_DAILY_SPAWN (2), BOAR_MIN_PER_DAY - count)`
  boars on grass/forest tiles (seed derived from the day) at least 8 tiles from
  every living player and not within 0.8 of existing transformed entities; emit
  `"boars-returned" { day, spawned }` when `spawned > 0`. No duplicate spawn same
  day (including after restore); killing boars below the minimum only restores
  up to 2 per day.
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
  weapon's `attack` or 3 (fists); cooldown 10 ticks; successful weapon hits wear
  the equipped weapon by 1 durability (breaking removes it/clears `Equipment.weapon`
  with `item-broken` + warn notice while damage still applies); kill → destroy
  enemy, try add `raw_meat` ×1 (with current-tick spoil metadata) to attacker
  inventory (notice if full), emit `defeated`.
- Death: when player Health reaches 0, before clearing inventory: if inventory
  has any item, create a `corpse` entity at the player's current transform/space
  (no ownerKey) with `Corpse { name: PlayerInfo.name ?? "未知", items:
  cloneInventory(inv).slots (metadata preserved), expiresAtTick: tick +
  CORPSE_TTL_TICKS (1200) }`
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
  slots; partial stack split allowed; leftovers stay in the corpse). Existing
  durability/spoilAtTick metadata is preserved (never refreshed); merged stacks
  keep the earliest spoil tick; missing metadata on new destination stacks is
  initialized from item defaults using the current tick. Both components updated
  atomically. If nothing can be taken (inventory full), notice `背包已满` with no
  event/mutation. If `taken > 0`: emit `"looted" { entityId: corpseEid, by:
  playerEid, taken, remaining }` (item counts), info notice, and destroy the
  corpse if no items remain.
- Gathering: command `gather { target?: number }` — resource nodes with
  `remaining > 0` and crops (see crops rules above). Tool check: tree requires
  `Equipment.tool === "axe"`. Cooldown 10 ticks via
  `ActionCooldowns.gatherReadyTick`. On resource success decrement remaining, add
  yield (with metadata at current tick), update cooldown, emit `gather`; tree
  gathers with an axe also wear the equipped axe by 1 (breaking clears the slot
  and `Equipment.tool`, emits `item-broken` + warn notice; gather still yields).
  Insufficient tool / nothing nearby / full inventory → `notice` to actor, no
  mutation.
- Plant: command `plant { slot, x, y }` — consumes 1 `berry` from the slot and
  creates a `crop` entity at the target (see crops rules above); validates slot,
  item, range, walkability/in-bounds at the current tick (rejecting tide-flooded
  target tiles) and entity overlap before mutation; emits `planted` and a notice.
- Use item: command `use { slot }` — food: consume 1, apply effects (clamp health
  1..max, hunger/thirst 0..max; includes `rotten`: hunger +4, health -10);
  tool/weapon: set Equipment field; else notice.
- Craft: command `craft { recipeId }` — check inputs, station proximity, output
  fits; consume inputs and add output atomically; emit `craft`; failures notice.
  Station `campfire` requires nearest campfire within 3.0 to have `lit === true`,
  otherwise notice `需要在点燃的篝火旁`.
- Place: command `place { slot, x, y }` — item must be placeable; target within
  3.0 of player, walkable at the current tick (including not tide-flooded), in
  bounds, same space, and not within 0.8 of another non-player entity; consume 1;
  create entity kind `campfire` at target with transform + `Campfire { fuelTicks:
  1200, maxFuelTicks: 2400, lit: true }`; emit `placed`.
- Drink: command `drink {}` — requires a water tile within 2.0 of player;
  cooldown 20 ticks; thirst +30 clamped; emit `drink` `{ entityId, thirst }` or
  notice if no water/cooldown.
- Say: command `say { text }` — string 1..120 chars, strip control chars; emit
  `chat { from: participantKey, text }` to all.
- Move: command `move { dx, dy }` — finite numbers, clamp magnitude ≤1, set
  player's Intent component.

### Offline evolution (`advanceOffline`)

When the host restores a snapshot with offline progress enabled, it advances
`world.tick` to `toTick = fromTick + elapsedTicks` and calls the game's
`advanceOffline(world, context)` hook. Survival Island implements closed-form
offline evolution in `games/survival/offline.ts`, mutating persisted state only
via `setComponent`/`createEntity`/`destroyEntity` and **never emitting events**:

1. **Clock/season/weather/tide**: set `WorldClock`, `Season`, `Weather`, and
   `Tide` on the world entity to exactly what `clockSystem` would compute at
   `toTick` (day, `timeOfDay`, phase, `seasonForDay(day)`,
   `weatherForTick(toTick)`, `tideAtTick(toTick)`). No events.
2. **Resources, crops, campfires, spoilage, corpses, dead players**:
   - **Campfires**: subtract `ctx.elapsedTicks` from `fuelTicks` (clamp 0);
     unlit fires with remaining fuel stay unlit (matching `fireSystem`),
     reaching 0 sets `lit = false`, and already-zero lit fires are repaired to
     unlit.
   - **Crops**: for each not-ready crop add
     `integrateCropGrowth(fromTick, toTick, tickRate)` growth, where the
     integral covers online ticks `t = fromTick + 1 .. toTick` inclusive using
     `SEASON_GROWTH_MULTIPLIER[seasonForTick(t)] * (dtMs / 50)` (closed-form
     season cycle sum; identical to online stepping across season boundaries),
     cap at 400 and set `ready = true` without emitting `crop-ripe`. Ready crops
     are skipped.
   - **Resources**: any `ResourceNode` with `remaining <= 0`, `respawnAtTick > 0`
     and `respawnAtTick <= toTick` is restored to the kind's max with
     `respawnAtTick = 0`.
   - **Corpses**: destroy kind `"corpse"` entities whose `expiresAtTick <=
     toTick`; for remaining corpses and all player `Inventory` components,
     convert any slot with `spoilAtTick <= toTick` to its `spoilInto` item
     keeping count and dropping spoil/durability metadata (no notices/events;
     expired corpses need no spoilage).
   - **Dead players**: players with `Dead.respawnAtTick <= toTick` respawn at
     the same deterministic spawn offset as `needsSystem` (Health to max=100,
     hunger/thirst to start values 70, remove `Dead`) with no events. Living
     players' `Needs`/`Health` are intentionally **not** decayed offline (player
     vitals pause while offline); no online combat/AI is simulated.
3. **Day-based wildlife**: for each distinct clock day crossed by ticks
   `(fromTick, toTick]` (including a lagging `lastDay`/`lastBoarDay`), apply
   rabbit replenishment to `RABBIT_MIN_PER_DAY` and boar replenishment up to
   `BOAR_MIN_PER_DAY` with at most `BOAR_DAILY_SPAWN = 2` per day, using the same
   deterministic `spawnDailyRabbits`/`spawnDailyBoars` planners (seed = day,
   away from living players/entities at the end tick); update `HuntCycle.lastDay`
   and `lastBoarDay`. The loop is bounded by the number of crossed days (24h
   offline cap default = at most 1440 days).
4. **Final wolves state**: if `toTick` is night and
   `HuntCycle.lastNightDay !== finalDay`, replace any old wolves and spawn 2
   deterministic wolves via the night planner, then set `lastNightDay =
   finalDay`; if already the same night, keep existing wolves. If `toTick` is
   day, destroy any remaining `"wolf"` entities (`lastNightDay` unchanged).
   Missing spawn positions/spots are handled gracefully (no throw).

Ordering is clock/season/weather/tide → resources/crops/campfires/spoilage/
corpses/dead respawn → day transitions/wildlife → final wolves. The hook uses
only game modules/constants (no closure state, no wall clock, no `Math.random`).

## Commands summary (client → server `command` name/payload)

`move {dx,dy}`, `gather {target?}`, `use {slot}`, `craft {recipeId}`,
`place {slot,x,y}`, `plant {slot,x,y}`, `drink {}`, `refuel {}`, `loot {}`,
`attack {}`, `say {text}`.

`refuel` and `loot` accept empty/undefined payload (extra payload fields are
ignored if the payload is a plain object; malformed payloads are ignored).

## Events summary (delivered in `state.events`)

| name | target | payload |
|---|---|---|
| `map` | on join, `emitTo` | `{ width: 64, height: 64, tiles: number[] (row-major), biomes: { "0": "water", "1": "sand", "2": "grass", "3": "forest", "4": "rock" }, floodable: number[] (sorted row-major floodable sand indices) }` |
| `content` | on join, `emitTo` | `{ items: Record<id, {label,stack,kind,maxDurability?,spoilTicks?,spoilInto?,...}>, recipes: Array<{id,label,inputs,station?}> }` |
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
| `season` | all | `{ name, day }` (emitted when the derived season name changes) |
| `tide` | all | `{ level: "low" \| "high", value: number }` (emitted when `Tide.level` changes) |
| `item-broken` | all | `{ entityId, itemId, slot }` (equipped tool/weapon durability reached 0) |
| `fire-out` | all | `{ entityId }` |
| `rabbits-returned` | all | `{ day, spawned }` |
| `boars-returned` | all | `{ day, spawned }` |
| `planted` | all | `{ entityId, by, x, y }` |
| `crop-ripe` | all | `{ entityId }` |

## System order (fixed)

1. `clock` — `WorldClock` update; derive/store `Season` (+ `season` event on
   name change); compute/store `Weather` (+ `weather` event on kind change);
   compute/store `Tide` (+ `tide` event on level change); `HuntCycle` day
   rollover + deterministic daily rabbit replenishment (`rabbits-returned`) and
   daily boar replenishment (`boars-returned`); night wolf spawn (once per
   night, sets `lastNightDay`) / day wolf despawn.
2. `fire` — decrement `Campfire.fuelTicks`, extinguish at 0 with `fire-out`,
   one-time fix for already-empty lit fires; ignores campfires without component.
3. `crops` — grow not-ready `Crop` entities by the current season multiplier,
   emit `crop-ripe` on reaching maturity, skip ready crops.
4. `spoil` — convert overdue perishables (`spoilAtTick <= tick`) in player
   inventories (warn notice to owning session) and corpse items (silent) to
   `spoilInto` (`rotten`), keeping counts and dropping spoil/durability metadata.
5. `needs` — derive/update `Status` (nearFire/cold including winter), hunger/
   thirst decay with cold and weather multipliers, starvation/regen (no regen
   while cold), death & respawn.
6. `movement` — player intent movement with grid collision (tide-aware at
   `ctx.tick`; escape from flooded tiles).
7. `resources` — resource respawn; corpse expiry at `expiresAtTick` with
   `corpse-expired`.
8. `enemies` — boar/wolf chase/attack/wander (players only); rabbit flee/wander
   (tide-aware collision at `ctx.tick`).

Commands are drained by the kernel before systems run each tick.

## Validation checklist

- Unit/integration tests under `tests/survival/` (or `tests/survival-*.test.ts`):
  map determinism/walkability, world init (world singleton, resources, boars,
  rabbits, Weather/Season/Tide/HuntCycle defaults), join spawn, owner-only inventory,
  movement collision, gather/tool checks/respawn, craft/station(requires lit
  campfire)/full-inventory, use/drink/place(campfire with fuel), weather schedule
  determinism/first-segment clear/seasonal weights/variation, weather and season
  component/event transitions (persisted midsummer season no duplicate event),
  rain/storm thirst multipliers, night/rain/storm/winter cold (`hunger ×1.25`,
  no regen), lit campfire warming vs unlit, `Status` updates, campfire fuel
  decrement/fire-out/one-time fix, refuel (wood consumption, clamp, relight,
  atomic failures), crop component policies, `plant` validation (slot/item/range/
  walkability/overlap/flooded target/atomic failures/dead-unbound ignore), crop
  growth per season/rounding/partial restore/ready event/ready skip/season
  fallback, crop gather (immature warn, yield 2, reset, cooldown, full inventory,
  explicit and nearest selection, tie-break, resource gather unchanged),
  tide `tideAtTick` determinism/period/levels/values, `clock` Tide component +
  `tide` event transitions, floodable sand subset/hash/map payload indices,
  resource/spawn/wildlife avoidance of floodable tiles, movement into flooded
  sand blocked at high tide / allowed low tide / escape when trapped, place/plant
  blocked on flooded targets, offline Tide update, item metadata creation/merge
  (earliest spoil) / gather/craft/drop metadata, axe durability wear/break on
  trees + legacy init + no wear on other resources, spear wear/break on attacks
  + legacy init + damage still applied, `spoilSystem` conversions in inventories
  (notices) and corpses (silent), malformed slots, rotten food effects, loot/
  corpse metadata preservation & missing-metadata init, offline spoilage,
  attack/combat/AI damage, rabbit spawns/biome/flee/wander/attack/drop/daily replenish/restart
  `lastDay`, boar daily replenishment (min 5, 2/day cap, no spawn above min,
  event, deterministic, persistence `lastBoarDay`, no same-day duplicate),
  boar/wolf behavior unchanged and not targeting rabbits, death/respawn, corpse
  spawn/empty-death, loot transfer (all/partial/stack limits/full inventory/
  range/space/destroy emptied), corpse expiry at exact tick, day/night wolves,
  chat, snapshot save/restore + resume (Weather/Season/Tide, Crop partial growth,
  Campfire fuel/lit burning continues, Corpse items/expires and loot/expiry
  after restore, rabbits/EnemyBrain rebuild, HuntCycle/its lastDay/lastBoarDay,
  Status omitted and recomputed, no duplicate resources or weather/season/tide
  events), offline `advanceOffline` direct and host integration (clock/season/
  weather/tide at toTick, campfire burn, crop growth crossing season boundary matching
  online stepping, resource respawn, corpse expiry, spoilage of player/corpse
  items at toTick, dead respawn, living vitals unchanged, deterministic daily
  rabbit/boar replenishment no duplicates, final night wolves/day despawn, no
  events), command validation including `refuel`/`loot`/`plant`.
- At least one real WebSocket e2e test with two participants on `survivalGame`
  (join, map/content events, visibility, chat, gather/craft, save/restart resume).
