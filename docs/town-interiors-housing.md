# Town building interiors & housing (roadmap 2.2)

This document covers the code-first building interiors and housing layer added
to `games/town`: static interior/room/service schema, sparse dynamic interior
state, visitor `enter`/`exit` commands with scoped server-validated notices,
resident indoor occupancy/service usage, household furniture and home upgrades
connected to the conserved economy, comfort effects on needs/emotions,
human-lifecycle home capacity rules, AI observations, offline evolution,
lab/stats/events/trace additions, tests, measured results and the client
contract for future interior/housing UI.

All persistent state is plain JSON in replicated + persisted components. The
simulation remains deterministic fixed-tick (`TOWN_TICKS_PER_DAY`, default
2400; set `1728000` with `TICK_RATE=20` for 1:1 real time — see `docs/town.md`
§Time-scale decoupling): no wall-clock time, no `Math.random`, no new
dependencies. Daily weather lookup uses `tickForMinute(day, 720)` (legacy
`(day-1)*2400 + 1200` at 2400/day); the 20-tick economy flush and 8-tick
pending-housing event retry are operational cadences, not game-time scaled.

`docs/town.md`, `docs/town-economy.md`, `docs/town-human-lifecycle.md`,
`docs/town-memory-relationships.md`, `clients/**` and other lanes' files were
intentionally not edited by this lane; merge notes are at the end.

---

## 1. Files changed / added

New files:
- `games/town/interiors.ts` — initial/fallback interior state, derived
  occupancy/service usage, `enter`/`exit` command handlers, daily
  housing/interior pass, interiors system, offline housing pass, aggregate
  summary helper.
- `tests/town/interiors-housing.test.ts` — 13 tests covering all layer
  contracts (see §12).
- `docs/town-interiors-housing.md` — this document.

Modified files (write scope only):
- `games/town/content.ts` — interior schema (`INTERIOR_LAYOUTS`,
  `INTERIOR_DEF_LIST`/`INTERIOR_DEFS`, access/hours/services, home tier and
  furniture catalog, comfort/cleaning/effect constants, pure formulas
  `computeHomeComfort`/`computePublicComfort`/`desiredFurnitureCounts`/
  `chooseFurnitureKind`/`isInteriorOpenAt`), `enter`/`exit` command catalog
  entries, content payload additions `interiors`, `interiorLayouts`, `housing`.
- `games/town/components.ts` — `TownInteriors` (world, replicated+persisted),
  `VisitorIndoor` (visitor, replicated+persisted), additive `TownStats`
  counters, optional transient `TownRuntime.pendingHousingEvent`.
- `games/town/helpers.ts` — defaults/comparisons for the 5 new `TownStats`
  counters.
- `games/town/interiors.ts` (new) — mechanics/system/commands/offline.
- `games/town/commands.ts` — `createTownCommands(sim)` now registers `enter`
  and `exit`; `move` is ignored while inside.
- `games/town/index.ts` — registers new components, seeds `TownInteriors` in
  `onCreate`, passes `sim` to commands, exports `interiors.ts`.
- `games/town/systems.ts` — adds `createInteriorsSystem` after economy,
  passes interior comfort/cleanliness context into needs/emotions, visitor
  motion skipped while `VisitorIndoor`.
- `games/town/emotions.ts` — optional `interior` appraisal input (home comfort
  joy, dirty public disgust, clean/comfortable public joy).
- `games/town/brains.ts` — tavern-seat/bakery-counter capacity gate with home
  fallback (and packed lunch at workplace for lunch breaks); AI `eat` honors
  the same gate.
- `games/town/human-system.ts` — marriage destination / home inheritance /
  birth room / conception `homeRoom` use tier capacity via `homeCapacity`.
- `games/town/economy.ts` — furniture purchases from `conductShopping` route
  into the household's home furniture/comfort state and `furnitureBought`
  stat; no money-minting changes.
- `games/town/offline.ts` — calls `advanceTownInteriorsOffline` after offline
  economy (capped, conserved, no stats/events/wallet changes).
- `games/town/ai.ts` — additive `home`/`interiors` observation fields and one
  prompt guidance line.
- `scripts/town-sim.ts` — interior summary in summary/day metrics/trace,
  formatters, `invalidInteriors`/`homeOverCapacity`/`visitorsIndoorInvalid`
  invariants, `housing` event count bucket.
- `tests/town/lifecycle.test.ts` — minimal update: content command catalog
  expectation `["move","say"]` → `["enter","exit","move","say"]` (required by
  the new commands).

---

## 2. Components and persistence policy

All new components use explicit policy (`replicated: true, persist: true`) and
contain only plain JSON.

| Component | Entity | Shape | Notes |
|---|---|---|---|
| `TownInteriors` | `world` | `{ lastDailyDay: number, buildings: Record<buildingId, InteriorState> }` | World singleton; static rooms/access/capacities live in `content.ts`, so only compact dynamic numbers are persisted. |
| `VisitorIndoor` | `visitor` | `{ buildingId: string, enteredTick: number }` | Present **only while inside**; removed on exit, persisted across disconnect/restore. `VisitorInfo` keeps its existing `{ name }` shape for compatibility. |

`InteriorState` (per building, 33 entries):
```ts
interface InteriorState {
  cleanliness: number;        // 0..100 integer
  condition: number;          // 20..100 integer (floor INTERIOR_MIN_CONDITION)
  comfort: number;            // 0..100 integer (derived, kept in sync)
  tier: number;               // homes 1..3; public/staff 0
  furniture?: {               // homes only (optional for public)
    beds: number; tables: number; decor: number;
  };
  lastUpgradeDay?: number;    // omitted until set
  lastCleanDay?: number;
  lastRepairDay?: number;
}
```
Snapshot size impact is ~3–4 KB for all 33 interiors (static rooms are not in
snapshots; content payload carries them).

Other changes:
- `TownStats` additive counters: `interiorVisits`, `homeUpgrades`,
  `furnitureBought`, `homeCleanings`, `homeRepairs` (all default 0).
- `TownRuntime.pendingHousingEvent?` (transient, `persist: false`): when the
  day-boundary 4-event budget is exhausted by economy summary events, one
  compact `housing` summary is deferred and flushed on a following tick by
  `createInteriorsSystem` (cleared after 8 ticks if still blocked).
- No new entity kinds. Entity totals are unchanged.

### Visibility / replication
- `TownInteriors` is global on the `world` entity, replicated to all sessions
  (and readable with any AOI radius).
- `VisitorIndoor` is on the visitor entity (same transform, in AOI) and
  replicated; clients see whether any visible visitor is indoors and where.
- Occupant lists and service loads are **derived** from live components
  (`ResidentState.indoor && placeId === buildingId`, `VisitorIndoor`) rather
  than duplicated in persisted state, preventing drift and snapshot growth.

---

## 3. Static interior schema (`content.ts` / `content` event)

33 interiors = 18 private homes (`home-01`..`home-18`, access `private`) +
15 public/staff buildings:
- **public** (visitors may enter during opening hours): `town-hall`,
  `school` (weekdays only 08:00–15:00), `library`, `tavern`, `tailor`,
  `market`, `shop`, `bakery`, `clinic`.
- **staff** (visitor entry denied `staff_only`): `smithy`, `guard-post`,
  `carpentry`, `farmhouse`, `barn`, `stable`.
- **private** (visitor entry denied `private`): all 18 homes.

Each `InteriorDef` contains:
`{ id, buildingId, type, name, zh, access, openMin, closeMin, weekdaysOnly,
capacity, layoutId, tierLayoutIds?, services: [{kind, capacity}], staffRoles? }`.
`openMin`/`closeMin` are game minutes 0..1439/1440 (inclusive open, exclusive
close; wraps when `closeMin <= openMin`; homes `null` = always open, though
access is private). `capacity` is total occupants (residents + visitors);
homes use tier capacity 4/6/8 via `HOME_TIER_DEFS`.

Service metadata:
| Building | Services (capacity) |
|---|---|
| `tavern` | seats 14, counters 2 |
| `clinic` | beds 3, seats 4 |
| `school` | desks 20, shelves 2 |
| `shop` | counters 3, shelves 4 |
| `bakery` | counters 4, workstations 2 |
| `market` | stalls 6, counters 2 |
| `library` | seats 10, shelves 6 |
| `tailor` | counters 2, workstations 2 |
| `town-hall` | workstations 3, shelves 4, seats 8 |
| `guard-post` | workstations 3, seats 3 |
| `smithy`/`carpentry` | workstations 2 (+ storage 4 carpentry) |
| `farmhouse`/`barn`/`stable` | living/stalls/storage metadata |

Room layouts (`INTERIOR_LAYOUTS`, 15 layouts: `home-tier-1/2/3`,
`civic-hall`, `schoolhouse`, `library`, `tavern`, `shop`, `market`, `bakery`,
`clinic`, `workshop`, `farmhouse`, `barn`, `stable`):
`{ id, width, height, rooms: [{ id, label, zh, x, y, w, h, kind }] }` with
small local grid coordinates (`workshop` is shared by smithy/guard-post/
carpentry/tailor). Homes use `tierLayoutIds[0..2]` selected by live tier.

### `content` event additions (additive, join-time)
- `interiors`: array of 33 entries:
  `{ id, buildingId, type, name, zh, access, openMin, closeMin, weekdaysOnly,
  capacity, layout, tierLayouts?, services: [{kind, capacity}], staffRoles?,
  door: { x, y } }` (`door` sourced from the map places; door linkage is the
  same place id as `map.buildings`/`content.places`).
- `interiorLayouts`: `Record<layoutId, { width, height, rooms: [...] }>`.
- `housing`:
  ```jsonc
  {
    "maxHouseholdSize": 8,
    "enterRadius": 1.6,
    "tiers": [
      { "tier": 1, "label": "Cottage", "zh": "小屋", "capacity": 4,
        "baseComfort": 30, "upgradeCoins": 0, "upgradeTimber": 0,
        "layout": "home-tier-1" },
      { "tier": 2, "label": "Family Home", "zh": "家庭住宅", "capacity": 6,
        "baseComfort": 42, "upgradeCoins": 8, "upgradeTimber": 1,
        "layout": "home-tier-2" },
      { "tier": 3, "label": "Grand House", "zh": "大宅", "capacity": 8,
        "baseComfort": 52, "upgradeCoins": 22, "upgradeTimber": 2,
        "layout": "home-tier-3" }
    ],
    "furniture": [
      { "kind": "bed", "label": "Bed", "zh": "床", "good": "furniture",
        "maxPerHome": 8, "comfort": 2, "venues": ["shop", "market"] },
      { "kind": "table", "label": "Table", "zh": "桌子", "good": "furniture",
        "maxPerHome": 2, "comfort": 4, "venues": ["shop", "market"] },
      { "kind": "decor", "label": "Decor", "zh": "装饰", "good": "cloth",
        "maxPerHome": 4, "comfort": 3, "venues": ["tailor", "market"] }
    ],
    "effects": { "homeSleepEnergyPer100": 0.04, "homeRestEnergyPer100": 0.12,
      "homeHygienePer100": 0.004, "homeJoyPer100": 0.02,
      "publicCleanHygieneBonus": 0.004,
      "publicLowCleanlinessThreshold": 45,
      "publicLowCleanlinessDisgust": 0.01,
      "publicHighComfortJoy": 0.005,
      "clinicRecoveryEnergyBonus": 0.08 },
    "cleaning": { "threshold": 82, "restore": 16, "repairThreshold": 70,
      "repairRestore": 12, "repairCostCoins": 3,
      "publicCleanThreshold": 80, "publicCleanRestore": 9,
      "publicRepairThreshold": 65, "publicRepairRestore": 8,
      "publicRepairCostCoins": 2, "minCondition": 20 }
  }
  ```
- `commands` catalog gains:
  - `enter { buildingId: "string (building/place id)" }`
  - `exit` (no payload)
- Content payload is ~55.4 KB (was ~40 KB before 2.2) and the first full state
  frame is 375,192 B (perf-test ceiling 380,000 B still passes).

---

## 4. Visitor `enter` / `exit` commands & events

`createTownCommands(sim)` registers `enter` and `exit`; handlers are
implemented in `interiors.ts` (`townEnterInteriorCommand`/
`townExitInteriorCommand`).

### `enter { buildingId }` validation order and reasons
The handler emits a **scoped** `interior` event to the acting session
(`ctx.emitTo(sessionId, "interior", payload)`) on both success and rejection;
it never throws, never broadcasts global `town-event`s (avoids chatty
broadcasts/spam), and never trusts client position:

1. `invalid_payload` — not plain object / non-string / empty or >64-char id.
2. `no_session_entity` — no bound entity or entity vanished.
3. `not_visitor` — entity has no `VisitorInfo`.
4. `already_inside` — entity already has `VisitorIndoor`.
5. `unknown_building` — not a building place/static interior.
6. `too_far` — visitor transform is > `INTERIOR_ENTER_RADIUS` (1.6 tiles)
   from the door tile center `(door.x + 0.5, door.y + 0.5)`.
7. `private` — home interiors (`access: "private"`).
8. `staff_only` — staff interiors (`access: "staff"`).
9. `closed` — outside opening hours / weekdaysOnly on weekend (computed from
   the logical `ctx.tick` via `clockForTick` / `isInteriorOpenAt`, so the
   boundary is exact even though commands run before `clockSystem`).
10. `full` — derived occupants (residents with `state.indoor &&
    state.placeId === id && activity !== "commuting"` + visitors with
    matching `VisitorIndoor`) >= static `capacity`.

On success:
- visitor `VisitorIntent` is cleared to `{ dx: 0, dy: 0 }`;
- transform snaps to the door tile center `(door.x + 0.5, door.y + 0.5)`
  (`space: "default"`);
- `VisitorIndoor = { buildingId, enteredTick: ctx.tick }` is written
  (persisted + replicated);
- `TownStats.interiorVisits += 1`;
- scoped `interior` event:
  ```jsonc
  {
    "action": "enter", "ok": true, "buildingId": "tavern",
    "interiorId": "tavern", "type": "tavern", "name": "The Hearth Tavern",
    "tick": 1200, "occupants": 1, "capacity": 20, "residentOccupants": 0
  }
  ```
Failure event:
`{ action: "enter", ok: false, buildingId: "tavern" | null, reason, tick }`.

### `exit`
- If the visitor has no `VisitorIndoor`: scoped failure event
  `{ action: "exit", ok: false, buildingId: null, reason: "not_inside", tick }`.
- Otherwise removes `VisitorIndoor`, clears `VisitorIntent`, restores the
  transform to the stored building's door tile center (nearest walkable tile
  fallback), and emits `{ action: "exit", ok: true, buildingId, interiorId:
  buildingId, tick }`.

### Movement & lifecycle interactions
- `move` while `VisitorIndoor` is ignored (intent set to `{dx:0,dy:0}`).
- `visitorSystem` skips entities with `VisitorIndoor`.
- `onLeave` still clears intent only; a visitor inside remains inside across
  disconnect/reconnect and snapshot restore (the owned visitor is rebound via
  `ownerKey`, and `exit` works after reconnect).
- Malformed commands/expired sessions do not throw; protocol-level
  `requestId` still yields `commandResult { ok: true }` for handled commands
  (like `move`/`say`; validation failures are communicated via the `interior`
  event).

### Derived service usage (shared by UI/AI/players)
Residents are never blocked by interior capacity/access (they can still work,
sleep and overflow gracefully). Service load is derived:
- `seats` — tavern: residents inside with activity `eating|drinking|
  socializing|leisure|sheltering|resting`; library: `studying|leisure|
  socializing|sheltering|resting`; clinic waiting seats: non-doctor occupants.
- `beds` — clinic: non-doctor occupants with `sleeping|resting|eating`.
- `desks` — school: occupants `studying` or role `student`/`child`.
- `counters` — shop/market/bakery/tailor: occupants `shopping|eating|drinking`.
- Missing service kind = unlimited; `hasInteriorServiceCapacity(world, id,
  kind, extra=1)` checks `used + extra <= service.capacity`.

Tavern/bakery meals require service capacity:
- `brains.ts` `mealPlaceWithCapacity` maps a chosen `tavern` meal to the
  resident's home when tavern `seats` are full, and `bakery` to home when
  bakery `counters` are full; lunch-out falls back to packed lunch at the
  workplace; AI `eat` honors the same gate. Once a meal goal is committed
  (`state.goal === "dinner"/"lunch"` with a place), the venue is not re-rolled
  mid-travel. Direct `consumeMeal` calls are not gated (existing helper
  tests/fallbacks unaffected).

---

## 5. Housing, furniture and upgrade economy

### Initial state (`createInitialInteriors(seed, residents)`)
- Every home: `tier = 1` (capacity 4); `beds = clamp(founderOccupancy, 1, 4)`;
  `tables = 1`; `decor = 0`; `cleanliness = 82 + hash(seed,id,0x1c1e)%13`
  (82..94); `condition = 86 + hash(seed,id,0xc0de)%11` (86..96); `comfort`
  from the formula below.
- Every public/staff building: `tier = 0`; `cleanliness = 80 + hash%15`;
  `condition = 85 + hash%11`; `comfort = computePublicComfort(cleanliness,
  condition)`.
- `lastDailyDay = 1` on fresh worlds (destroys lazy-created fallback uses the
  current clock day). Restored worlds restore the persisted singleton; manual
  worlds without it get a deterministic fallback in `ensureInteriors`.

### Comfort formulas
- Home:
  ```
  comfort = clamp(round(
      tierDef.baseComfort
    + round(clamp(cleanliness,0,100) * 0.25)
    + round(clamp(condition,0,100) * 0.15)
    + min(6, round(beds / capacity * 6))
    + min(10, tables * 4)
    + min(12, decor * 3)
    - max(0, occupancy - capacity) * 6
  ), 0, 100)
  ```
  (`baseComfort` 30/42/52 for tiers 1/2/3; crowding > capacity penalizes 6
  per extra resident).
- Public: `comfort = clamp(round(cleanliness * 0.5 + condition * 0.3 + 10),
  0, 100)`.

### Furniture catalog / desired counts
- `bed`: good `furniture` ×1, venues `shop` then `market`, max 8, comfort 2.
- `table`: good `furniture` ×1, venues `shop` then `market`, max 2, comfort 4.
- `decor`: good `cloth` ×1, venues `tailor` then `market`, max 4, comfort 3.
- Desired counts: `beds = min(capacity, max(2, occupancy))`; `tables = tier>=2
  ? 2 : 1`; `decor = tier>=3 ? 4 : tier===2 ? 2 : 1`.
- `chooseFurnitureKind` picks the first needed kind in order bed → table →
  decor.

### Daily interiors pass (`runDailyInteriorsPass`, once per day when
`clock.day > TownInteriors.lastDailyDay`, system order after economy)
1. Clone dynamic state/economy/resident economies; collect living residents
   sorted by id and group by home; compute occupancy.
2. Weather at the pass tick (`TownWeather.kind`); `stormDay = kind === "storm"`.
3. **Homes** (sorted by interior id):
   - Cleanliness decay: `max(1, 2 - (tier - 1)) + (occupancy >= 4 ? 1 : 0)`.
   - Condition decay: `1 + (stormDay ? 1 : 0)` clamped to floor 20.
   - If occupied and `cleanliness < 82`: `cleanliness += 16 + (tier-1)*2`
     (cap 100), set `lastCleanDay`, `homeCleanings++`.
   - If occupied and `condition < 70`: richest household member (wallet desc,
     id asc) pays `HOME_REPAIR_COST = 3` coins (if wallet >= 5); coins go to
     `workplaces.carpentry.cash` (or treasury if absent), `condition += 12`
     (cap 100), `lastRepairDay`, `homeRepairs++`.
   - Upgrade when `tier < 3` and `occupancy >= tierDef.capacity - 1`:
     - next tier cost `totalCoins = next.upgradeCoins +
       next.upgradeTimber * marketPrice(economy, "timber")` (tier 2: 8 + 1×
       price; tier 3: 22 + 2× price).
     - requires `market.stock.timber - upgradeTimber >=
       productionReserve(economy, "timber")` and richest member wallet >=
       `totalCoins + HOUSING_UPGRADE_RESERVE` where
       `HOUSING_UPGRADE_RESERVE = 2` (coins kept after purchase).
     - conserved transfer: payer wallet −totalCoins; market stock timber
       −upgradeTimber; market cash +materialCoins; `upgradeCoins` split
       `round(0.7 * upgradeCoins)` to `workplaces.carpentry.cash` (or
       treasury) and the rest to treasury; `tier = nextTier`,
       `lastUpgradeDay`, `homeUpgrades++`, payer memory
       `{ kind:"milestone", importance:36, valence:26, placeId:homeId,
       summary:"Upgraded home to <label>" }`; upgrade payload queued for one
       bounded `housing` event per day.
   - Furniture purchase (at most 1 item per home per day): only if a needed
     kind exists and richest member wallet >= `price +
     HOUSING_FURNITURE_RESERVE (3)`:
     - bed/table: source `shop` stock `furniture` if >0, else `market` stock
       `furniture` if above `productionReserve(economy,"furniture")` (0);
       price `retailPrice(venue, "furniture")` (shop = base +1, market =
       base).
     - decor: source `tailor` stock `cloth` if >0, else `market` stock
       `cloth` above reserve; price `retailPrice(venue, "cloth")`.
     - Conserved transfer: venue stock −1, venue cash +price, payer wallet
       −price, payer `totalSpent += price`; furniture count +1; stats
       `furnitureBought++`, `purchases++`, `retailSpent += price`.
     - No per-purchase event/memory (keeps events/memory bounded; on-errand
       furniture purchases still emit the existing `purchase` event and
       milestone memory).
   - Recompute `comfort`.
4. **Public/staff buildings**:
   - `cleanliness -= 1 + (stormDay ? 1 : 0)`; `condition -= 1` (floor 20).
   - If any living resident has `workplaceId === id` (staffed): cleanliness
     below 80 restores +9 (`publicCleanings` internal summary only); condition
     below 65 restores +8 funded by treasury −2 → carpentry cash +2 (conserved,
     only if treasury >= 2); recompute `computePublicComfort`.
5. Commit resident economies (changed rows), `TownEconomy` clone,
   `TownInteriors` (single write, `lastDailyDay = day`), and batched
   `TownStats` increments + `moneySupply = computeMoneySupplyTown(...)`.
6. Emit/reuse `town-event` kind `housing` (cooldown 300):
   - single upgrade: `"<name> upgraded a home to tier N."`;
   - multiple: `"<count> households upgraded their homes (day D)."`;
   - payload `{ day, count, upgrades: [{ homeId, tier, residentId,
     residentName, cost, materials: { timber } }] }`.
   - If the day-boundary budget is exhausted, the summary is stored in
     transient `TownRuntime.pendingHousingEvent` and emitted on the next tick
     with budget (or dropped after 8 ticks).

### On-errand furniture purchase (`conductShopping`)
When a resident buys the `furniture` good at `shop`/`market` (existing
18%-roll major purchase path), the existing stock/cash/wallet transfers are
unchanged, `TownStats.furnitureBought += 1`, and the bought item is routed to
the household home's needed furniture kind (`chooseFurnitureKind`), updating
furniture counts and comfort. `TownStats` `purchases`/`retailSpent` are
unchanged from the existing behavior (still counted by `buyOne`).

### Money conservation
Every housing money flow is a conserved transfer inside resident wallets,
market/workplace accounts, and treasury: furniture/upgrade/repair purchases
debit the payer and credit venue/workplace/market/treasury accounts; no money
is minted or burned. `auditTownMoney(world).conserved` and
`TownStats.moneySupply === audit.townMoney` remain exact after every pass
(verified in tests and lab).

### Human lifecycle / housing availability
`homeCapacity(world, homeId)` returns `homeTierCapacity(tier)` (4/6/8) from
`TownInteriors` (fallback to `HUMAN_HOUSEHOLD_MAX_SIZE = 8` only when the
component is absent on a legacy/manual world; missing home entry falls back to
tier 1 = 4). Used by:
- `findMarriageDestination`: candidate partner home and available-home scan
  require `occupancy + movingGroup <= homeCapacity` (new couples respect tier
  capacity; if no home fits marriage remains deferred until upgrade/death
  frees room).
- `runDaily` death inheritance: adult child may move into deceased parent's
  home only if `targetOcc + group <= homeCapacity`.
- `processDueBirths`: `room = homeCapacity(mother.homeId) - occupancy`; litter
  larger than room (or population cap) defers pregnancy by `townTicks(600)` (+600 at default 2400/day).
- `humanConceptionChance` `homeRoom = max(0, homeCapacity - occupancy)`.
Home state (`tier`, furniture, cleanliness/condition/comfort) is **not**
reset on death, inheritance or move-in; founders start at tier 1; upgrades
raise capacity so families can grow. Newborns spawn in the mother's home and
inherit its current state.

---

## 6. Comfort effects (needs / emotions / service interactions)

Interior context is computed per resident per tick when
`state.indoor && state.placeId` is one of the 33 interiors:
`{ atHome, homeComfort, publicComfort, publicCleanliness, clinic }`.
`atHome` is `state.placeId === info.homeId`. Values default to 50/80 when
components are missing.

Per-tick need-rate effects (added to existing rates; `ENERGY`/`HYGIENE` are
signed per-tick deltas):
- Sleeping at home: `energy += 0.04 * comfort/100`; `hygiene += 0.004 *
  comfort/100` (reduces hygiene decay).
- Resting at home: `energy += 0.12 * comfort/100`; `hygiene += 0.004 *
  comfort/100`.
- Awake at home: `hygiene += 0.002 * comfort/100`.
- Indoor public: `hygiene += 0.004 * cleanliness/100`.
- Clinic while `resting` or `sleeping`: `energy += 0.08` (recovery support;
  no health/illness system yet).

Emotion appraisal effects per tick:
- At home indoors: `joy += ((comfort - 50)/100) * 0.02` (can be slightly
  negative for very uncomfortable homes).
- Public interior: if `cleanliness < 45`, `disgust += 0.01`, `joy -= 0.005`;
  else if `comfort >= 70`, `joy += 0.005`.
- Existing favorite-place/family/companion/appraisal rules are unchanged.

Service/economy interactions:
- Tavern meal requires a free `seats` unit (14) and bakery meal a free
  `counters` unit (4); full venues fall back to home (or packed workplace
  lunch), as described in §4.
- Clinic beds/school desks/shop counters are derived/monitored via schema and
  summary/AI; residents never block on them (graceful overflow). Clinic beds
  support rest recovery when occupied.

---

## 7. AI compatibility (`ai.ts`)

`buildObservation` gains two additive compact blocks (existing fields,
schema version and directives unchanged):
```jsonc
"home": {
  "homeId": "home-01", "tier": 1, "capacity": 4, "comfort": 72,
  "cleanliness": 86, "condition": 92,
  "furniture": { "beds": 2, "tables": 1, "decor": 0 },
  "householdSize": 3, "overcrowded": false
},
"interiors": {
  "current": { "buildingId": "tavern", "type": "tavern",
               "access": "public", "cleanliness": 88, "comfort": 79,
               "occupants": 2 } /* or null when not indoors at an interior */,
  "services": {
    "tavernSeatsFree": 12, "clinicBedsFree": 3,
    "schoolDesksFree": 20, "shopCountersFree": 3
  }
}
```
The system prompt adds one guidance line: comfortable/upgraded homes restore
energy/hygiene and lift mood; tavern meals need a free seat and bakery meals
a free counter (otherwise choose home); clinic beds aid recovery; avoid
dirty/crowded interiors. Directives (`go_to`, `eat`, `drink`, `sleep`, `work`,
`socialize`, `wander`, `wait`, `shelter`) continue to work indoors/outdoors;
`wait` preserves `placeId/indoor`, `go_to` exits and travels normally, and
`eat` applies the tavern/bakery service gate.

---

## 8. System order and offline evolution

Updated system order (`createTownSystems` in `systems.ts`):
1. `clockSystem`
2. `ecologySystem`
3. `humanLifecycleSystem`
4. `societySystem`
5. `residentSystem` (needs/emotions include interior context; seat-gated meal
   choices)
6. `economySystem`
7. **`interiorsSystem`** (new) — ensures `TownInteriors`; if
   `clock.day > lastDailyDay` runs the daily interiors pass; flushes a deferred
   `pendingHousingEvent`
8. `animalSystem`
9. `visitorSystem` (skips visitors with `VisitorIndoor`)

### Offline (`advanceTownInteriorsOffline`)
Called from `advanceTownOffline` after `advanceTownEconomyOffline`. Rules:
- Elapsed whole days are capped at `OFFLINE_HOUSING_MAX_DAYS = 7` (bounded
  O(days × 33 interiors + residents), no per-tick replay).
- Per day (deterministic weather from `weatherForTick(tickForMinute(day, 720))`):
  - homes: cleanliness −(1 + storm?1:0), condition −1 (floor 20), occupied
    homes below 75 cleanliness self-clean +12 (`lastCleanDay` updated); comfort
    recomputed;
  - public/staff: cleanliness −1, condition −1 (floor 20); staffed buildings
    below 80 cleanliness self-maintain +8; comfort recomputed.
- Upgrade progression: at most **one** overcrowded home (occupancy > tier
  capacity) per offline advance upgrades one tier when the treasury can cover
  `totalCoins = upgradeCoins + upgradeTimber * marketPrice(economy,"timber")`
  and market has the timber. Conserved transfers: treasury −totalCoins;
  `workplaces.carpentry.cash += upgradeCoins` (or treasury if absent);
  `market.cash += materialCoins`; market stock timber −upgradeTimber. No
  resident wallet is touched; no memory; **no events and no `TownStats`
  changes**; money remains conserved.
- `TownInteriors.lastDailyDay` advances to `max(old, floor(toTick/TOWN_TICKS_PER_DAY)+1)`
  so no backlog daily passes burst on resume. Wallets, stats, crops/economy
  invariants and determinism are preserved (existing offline wallet/stats
  equality tests still pass).
- Visitor `VisitorIndoor` persists through offline; exit works on resume.

---

## 9. Stats, events, trace and lab metrics

### TownStats additions (all cumulative integers)
| Field | Meaning |
|---|---|
| `interiorVisits` | Successful visitor `enter` commands |
| `homeUpgrades` | Home tier upgrades completed online |
| `furnitureBought` | Furniture/decor items added to homes (daily pass + `conductShopping` furniture purchases) |
| `homeCleanings` | Household home cleaning actions in daily passes |
| `homeRepairs` | Household-funded home repair actions |

Existing counters unchanged. `updateTownStats` compares all five so patches
persist/replicate.

### Events
| Event | Scope | Payload |
|---|---|---|
| `interior` | Scoped to acting session (`emitTo`) | `{ action: "enter"\|"exit", ok, buildingId: string\|null, interiorId?, type?, name?, reason?, tick, occupants?, capacity?, residentOccupants? }` |
| `town-event` kind `housing` | Broadcast (shared 4/tick budget + cooldown 300; deferred one tick if budget exhausted) | `{ kind, text, tick, day, count, upgrades: [{ homeId, tier, residentId, residentName, cost, materials: { timber } }] }` |

Visitor enter/exit deliberately does **not** broadcast global `town-event`s
(avoids spam); denials/successes are scoped notices. Upgrade summaries are at
most one per day, cooldown/budget bounded.

### Lab (`scripts/town-sim.ts`)
- `TownInteriorSummary` added to `summary.interiors`,
  `daysMetrics[i].interiors`, and trace `sample.interiors`:
  `{ buildings: 33, homes: 18, publicBuildings: 15, residentsIndoor,
  visitorsIndoor, residentsAtHome, residentsInPublic, visitorsAtHome,
  visitorsInPublic, occupiedHomes, overcrowdedHomes, avgTier, tiers:
  {"1","2","3"}, avgHomeComfort, avgHomeCleanliness, avgHomeCondition,
  avgPublicComfort, avgPublicCleanliness, avgPublicCondition, furniture:
  {beds,tables,decor}, serviceUsage: { tavernSeats, tavernSeatCapacity,
  clinicBeds, clinicBedCapacity, schoolDesks, schoolDeskCapacity, shopCounters,
  shopCounterCapacity } }`.
- New `TownInvariantReport` counters: `invalidInteriors` (missing/malformed
  `TownInteriors`, missing interior ids, out-of-range numbers, bad home
  tier/furniture, bad public tier), `homeOverCapacity` (living residents >
  tier capacity), `visitorsIndoorInvalid` (`VisitorIndoor` referencing an
  unknown building, bad enteredTick, missing/non-door transform or unwalkable
  tile). `invariants.ok` requires all counters 0.
- `events` includes `town-event.housing` initialized even when 0.
- Human formatters (`formatDayLine`, `formatSummary`) include compact
  `interiors[...]`, `housing: ...` and `interiors services: ...` lines and the
  new invariant counters.
- Additions are additive to JSON/trace (observer parser tolerates them).

---

## 10. Client contract (future interior overlay / housing panel)

All data needed is in existing/additive replicated state + content payloads;
do not hardcode buildings, rooms, access, capacities, hours, tiers, furniture
or effects.

- **Content** (`content` event on join):
  - `content.interiors` — 33 entries keyed by `id`/`buildingId`; join with
    `map.buildings`/`content.places` by id; `door` and `map` footprint give
    placement. `access`: `public|private|staff`; `openMin`/`closeMin`
    (minutes; null = always; wrap when close <= open) + `weekdaysOnly`;
    `capacity`; `services`; `layout`/`tierLayouts` ids into
    `content.interiorLayouts` (`width,height,rooms[{id,label,zh,x,y,w,h,
    kind}]`) — render a local interior grid/panel from rooms.
  - `content.housing` — tier table (`capacity, baseComfort, upgradeCoins,
    upgradeTimber, layout`), furniture catalog (`kind,label,zh,good,
    maxPerHome, comfort, venues`), effect/cleaning constants.
  - `content.commands.enter` / `.exit` — command metadata.
- **Live state** (state upserts):
  - World entity `TownInteriors` — per building dynamic
    `{ cleanliness, condition, comfort, tier, furniture?, lastUpgradeDay?,
    lastCleanDay?, lastRepairDay? }`; homes use `tier` to pick current
    `tierLayouts[tier-1]`; clients should tolerate missing optional fields
    (placeholders/legacy).
  - Visitor entity `VisitorIndoor` — present only while inside
    `{ buildingId, enteredTick }` (owner and other visible clients see it).
  - Residents: derive occupancy from `ResidentState.indoor === true &&
    placeId === buildingId && activity !== "commuting"`; resident identity via
    `ResidentInfo`. Service usage derivation matches §4 (show bars from
    `content.interiors[].services` capacity vs derived use).
  - `TownStats` new counters for HUD (`interiorVisits, homeUpgrades,
    furnitureBought, homeCleanings, homeRepairs`; treat missing as 0).
  - `TownEconomy` still drives prices/stocks; housing panel can show market
    timber/furniture, tailor cloth stock, carpentry cash and resident wallet
    for affordability hints.
- **Commands/events**:
  - Send `command` `enter { buildingId }` when the player is near a public
    building door; `exit` when indoors; optionally supply `requestId` for
    protocol `commandResult`. Treat `commandResult ok` as command accepted,
    and use the scoped `interior` event for business success/denial reason
    (`private`, `staff_only`, `closed`, `full`, `too_far`, `unknown_building`,
    `already_inside`, `not_inside`, `invalid_payload`, `no_session_entity`,
    `not_visitor`). On `ok:true enter`, player transform snaps to the door
    tile and `VisitorIndoor` appears; show interior panel/overlay and hide/
    ghost the outdoor avatar; movement commands are ignored indoors.
  - `town-event` kind `housing`: show notification/toast; observe new
    `TownInteriors` tier/furniture deltas. Clients must tolerate unknown
    future event kinds (render `text`).
- **Legacy compatibility**: when connected to a pre-2.2 server,
  `content.interiors`/`interiorLayouts`/`housing`, `TownInteriors`,
  `VisitorIndoor`, new `TownStats` fields and `enter`/`exit` commands may be
  absent — hide interior/housing panels and show legacy notes; do not crash on
  missing fields or unknown optional object keys. Older clients receiving new
  components/events ignore unknown components and unknown command/event
  metadata safely; `VisitorInfo` remains `{name}`.

---

## 11. Tests and lab

### Automated tests (new `tests/town/interiors-housing.test.ts`, 13 tests)
- Visitor `enter`/`exit`: proximity, unknown building, private/staff access,
  closed hours, malformed payload, exit not inside, capacity full (residents
  overflow gracefully), success snapping/intent clear/stats, scoped `interior`
  events (no broadcast spam), replicated `VisitorIndoor`, indoor movement
  ignored, exit to walkable door and movement restored, `VisitorInfo`
  unchanged.
- Resident indoor occupancy + derived service usage (seats/beds/desks/
  counters), summary counts, home occupancy overflow grace.
- Home comfort effects: high vs low comfort sleep energy/hygiene/joy, comfort
  formula monotonic/crowding, tier capacities 4/6/8; clinic recovery energy +
  dirty public disgust.
- Tavern seat capacity fallback to home meal (deterministic clear dinner
  window, 14 occupants busy).
- Housing economy: daily upgrade + furniture purchase transfers/stock/stats/
  memory/conservation/bounded summary; second-day table purchase; insufficient
  savings no upgrade/negative wallet; cleaning/repair/public staffed
  maintenance/conserved transfers; `conductShopping` furniture routes into
  home state and `furnitureBought`.
- Human lifecycle: tier capacity marriage destination (tier 1 full moves to
  other home; tier 2 stays), birth deferral when full and birth after upgrade,
  home state preserved through birth and death/inheritance.
- Snapshots: mid-indoor visitor + home state restore, reconnect ownership,
  indoor movement ignored, deterministic continuation; fresh-run determinism
  across daily house progression; AI observations + directives indoors/
  outdoors; offline capped/deterministic/conserved/stats+wallets unchanged +
  one treasury-funded overcrowded-home upgrade; 30-day 12-resident lab
  stability (8 founders over 30 days: interiors tiers/upgrades, economy,
  needs/emotions, invariants, snapshot/perf bounds).
- Minimal existing test update: `tests/town/lifecycle.test.ts` command catalog
  keys now include `enter`/`exit` (rationale: new public commands).

Results in this workspace (Node 22):
- `pnpm exec vitest run tests/town tests/town-sim.test.ts`: **16 test files
  passed, 141 tests passed** (15 files/128 tests before 2.2 + 13 new; the
  filter also picks `tests/town-autopilot.test.ts`). New file alone: 13
  passed in ~20–23 s (mostly the 30-day small lab).
- `pnpm typecheck`, `pnpm build`, full `pnpm test` run recorded in final lane
  report (other lanes may add unrelated WIP failures; town suites pass).

### Measured 5-day / 30-day default lab
`pnpm exec tsx scripts/town-sim.ts --days 5 --quiet --json` and `--days 30
--quiet --json` (default seed `0x70a1d0`, 50 founders + 100 wildlife + 60
domestic, observer visitor attached; timings vary by machine):

| Run | ms/tick | Entities | Snapshot bytes | Residents / births / deaths / marriages | Home tiers (1/2/3) | Avg home comfort / cleanliness / condition | Furniture beds/tables/decor | Upgrades / furnitureBought / cleanings / repairs | Housing events | Invariants |
|---|---:|---:|---:|---|---|---|---:|---:|---:|---|
| 5 days | 2.063 | 263 (50 res + 211 animals + world + visitor) | 418,938 | 50 / 0 / 0 / 7 | 5 / 12 / 1 (avgTier 1.78) | 83.83 / 90.22 / 86.50 | 52 / 21 / 6 | 14 / 11 / 10 / 0 | 4 | all zero (101 samples) |
| 30 days | 2.301 | 242 (67 res + 173 animals + world + visitor) | 518,887 | 67 / 23 / 6 / 26 | 5 / 5 / 8 (avgTier 2.17) | 85.50 / 81.00 / 68.83 | 82 / 27 / 34 | 21 / 75 / 43 / 17 | 11 | all zero (601 samples) |

- 5-day: needs final avg hunger 68.36 / thirst 43.28 / energy 50.98 / social
  77.16 / hygiene 52.56; emotions avg fear 4.42 / joy 72.64 / anger 19.60 /
  sadness 6.50 / disgust 14.88; money conserved 2656 town + 41 external =
  2697 initial (residents 1052 / market 269 / workplaces 792 / treasury 543);
  meals 707 (home 556 / purchased 92 / relief 59); purchases 683, retailSpent
  1369, wages 1109, crops 325, produced 537; public avg comfort 77.87 /
  cleanliness 83.93 / condition 85.93; `missingWorkerRoles=[]`; indoor=50 all
  at home at day end (sleeping), visitorsIndoor 0 (lab observer is passive;
  `interiorVisits` 0; visitor enter/exit exercised by tests).
- 30-day: needs final avg hunger 61.72 / thirst 44.00 / energy 53.63 / social
  78.09 / hygiene 59.00; emotions avg fear 5.24 / joy 73.36 / anger 49.66 /
  sadness 6.46 / disgust 35.12; population 67 (child 1 / teen 5 / adult 48 /
  elder 13), households 12, couples 26, pregnancies 3, generations
  `{0:44,1:22,2:1}` max 2; money conserved 2421 town + 276 external = 2697
  (residents 1232 / market 336 / workplaces 628 / treasury 225); price index
  1.1994; meals 4913 (home 3484 / purchased 534 / relief 895), purchases 4119,
  retailSpent 8221, wages 8227, crops 2152, produced 3001; public avg comfort
  69.33 / cleanliness 78.33 / condition 66.80; all essential worker roles
  staffed (`missingWorkerRoles=[]`), overcrowdedHomes 0; final indoor=67 at
  home (sleeping).
- Content/first-state budget: `content` payload 55,402 B (~40 KB before 2.2),
  map 51,903 B, first full state frame 375,192 B (perf test ceiling 380,000
  B). Perf test (1000 ticks + 200-resident determinism) passes. Snapshot
  growth is bounded/sub-linear: +~2 KB at 5d vs the 2.1 economy baseline and
  ~519 KB at 30d (~8 KB smaller than the 2.1 30d measurement due to run
  variation), well within budgets.
- `tests/town/perf.test.ts` measured 1000-tick connected bench and ceilings
  pass; 30d lab ms/tick 2.301 and 5d 2.063 are within the <3.5 ms/tick target.

---

## 12. Limitations & design notes

- Interiors are **abstract single-space rooms** (no per-room navigation or
  collision inside); rooms exist as client/UI layout metadata.
- Visitor enter/exit only; no visitor movement indoors, no private-home
  invitations, no owner/guest ACL beyond `private` denial. Visitors cannot
  enter staff buildings; residents are server-driven and ignore interior
  capacity for work/sleep (graceful overflow).
- Opening hours are one interval (`openMin`/`closeMin`, optional
  weekdaysOnly); no holiday/seasonal schedules or per-role shifts.
- Furniture is counts (beds/tables/decor) affecting comfort, not placed
  objects; no item durability/spoilage. Upgrades consume coins + market
  timber, not furniture goods; furniture/decor purchases consume
  `furniture`/`cloth` venue stock.
- No rent/upkeep/taxes; repairs are household-paid (3 coins) to
  carpentry/treasury; public repairs are treasury-funded (2 coins) only when
  staffed. No home ownership deeds beyond household membership by `homeId`
  (state persists across inheritance/ownership changes).
- Clinic supports recovery only via rest/sleep energy bonus (no illness/health
  system yet, roadmap 2.4); school desks/shop counters are informational
  service loads (not blocking students/customers); only tavern seats and
  bakery counters gate meals.
- Offline progression is a closed-form cap (7 days), does not perform
  household purchases or wallet-paid upgrades; overcrowded-home upgrade is
  treasury-funded renewal capped at one per advance. No events/TownStats
  offline.
- Housing `housing` event is one summary per day (details array), deferred to
  the next tick if the shared 4-event budget was spent by day-boundary economy
  summaries; some individual upgrades may only be visible in stats/components
  during extreme event contention.
- AI observations include compact summaries only; prompt guidance is
  heuristic. Legacy worlds lacking `TownInteriors` get a lazily created
  fallback; human lifecycle uses 8-capacity fallback on the very first tick
  before the interiors system creates the component.
- No kernel/protocol wire changes; no new dependencies; content payload grew
  ~15 KB (first state 375,192 B under the 380,000 B perf ceiling; if future
  work adds more content metadata, revisit the perf test ceiling or trim
  duplicated labels).

---

## 13. Merge notes for the parent (`docs/town.md`, etc.)

This lane did not edit `docs/town.md`, `docs/town-economy.md`,
`docs/town-human-lifecycle.md`, `docs/town-memory-relationships.md` or
`clients/**`. Suggested merges later:

- `docs/town.md`:
  - Module layout: add `interiors.ts`; components table: add `TownInteriors`,
    `VisitorIndoor`, `TownStats` 5 counters, `TownRuntime.pendingHousingEvent`;
    system order: insert `interiorsSystem` after `economySystem`;
    `onCreate`: seeds `TownInteriors`; commands: add `enter`/`exit` (+ updated
    `content.commands` catalog), movement ignored indoors; map/content: add
    `interiors`/`interiorLayouts`/`housing` payload additions and new payload
    sizes; events table: scoped `interior` event + `town-event` `housing`;
    persistence/offline: add `TownInteriors`/`VisitorIndoor` restore and
    offline housing rules; performance numbers: 5d 2.063 ms/tick 418,938 B,
    30d 2.301 ms/tick 518,887 B, first state 375,192 B; tests count: +13
    tests in `tests/town/interiors-housing.test.ts` (141 town tests); link to
    this new doc for full schema/formulas/client contract.
  - Client contract: point to §10 here for interior overlay/housing panel,
    `interior` events, `VisitorIndoor`, content metadata and legacy fallback.
- `docs/town-economy.md`:
  - Mention household furniture/upgrades as conserved flows (coins split
    payer → market timber material + carpentry labor + treasury permit; venue
    stock furniture/cloth → home furniture), new stats counters
    (`homeUpgrades`, `furnitureBought`, `homeCleanings`, `homeRepairs`,
    `interiorVisits`), `conductShopping` furniture routing into home state,
    and that money conservation/account ledger rules are unchanged. Lab
    5d/30d rows in this doc supersede or can be listed alongside the 2.1
    baseline.
- `docs/town-human-lifecycle.md`:
  - Home capacity is now tier-based (4/6/8) via `homeCapacity(world, homeId)`
    for marriage destination/available-home scan, birth room/deferral,
    conception `homeRoom`, and death inheritance room checks; home state
    persists through death/inheritance; upgrades expand capacity. Legacy
    absence of `TownInteriors` falls back to `HUMAN_HOUSEHOLD_MAX_SIZE` (8).
  - Existing lifecycle tests remain valid (all 128 prior town tests pass;
    only `tests/town/lifecycle.test.ts` command-key expectation updated).
- `docs/town-memory-relationships.md`:
  - Home upgrade records a single `milestone` memory on the paying resident
    (`importance 36`, `valence 26`, summary `"Upgraded home to <label>"`);
    shared meal/social/memory caps unchanged. AI observation prompt/fields
    gained `home` and `interiors` blocks (see §7).
- `docs/roadmap.md` / final commit (parent-owned): mark 2.2 when merged;
  optional follow-up items: room-level movement, invited home visits/ownership
  deeds, health/illness clinic mechanics, more public service gating.
