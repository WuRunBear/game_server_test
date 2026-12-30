# Town visitor interaction: dialogue, trade, gifts, quests & visitor wallet (roadmap 2.3)

This document covers the code-first visitor interaction layer added to
`games/town`: visitor profile/inventory/wallet/standing persisted and
replicated on the visitor entity, deterministic contextual Chinese dialogue
with residents, conserved venue trade and gifts, bounded resident→visitor
bonds, a deterministic daily quest board with progress hooks for
`talk`/`trade`/`gift`/`enter`, and the additive stats/events/trace/offline/lab
integration plus the client contract for future dashboard UI (4.1).

All persistent state is plain JSON in replicated + persisted components. The
simulation remains deterministic fixed-tick (`TOWN_TICKS_PER_DAY`, default
2400; set `1728000` with `TICK_RATE=20` for 1:1 real time — see `docs/town.md`
§Time-scale decoupling): no wall-clock time, no `Math.random`, no new
dependencies, no kernel or protocol wire changes. Visitor command cooldowns
(`TALK_*`, `TRADE_*`, `QUEST_*`) are operational rate limits in live ticks
(not game-time scaled) so interaction stays responsive at high ticks/day.

`docs/town.md`, `docs/town-economy.md`, `docs/town-interiors-housing.md`,
`docs/town-memory-relationships.md`, `docs/town-human-lifecycle.md`,
`clients/**`, `README.md`, `AGENTS.md`, `docs/roadmap.md` and other lanes'
files were intentionally **not** edited by this lane; merge notes are at the
end.

---

## 1. Files changed / added

New files:
- `games/town/interaction.ts` — visitor profile/quests/runtime accessors,
  dialogue composer, `talk`/`trade`/`quest` command handlers, bond updates,
  quest offer generation/progress/turn-in, offline bond decay, interaction
  summary helper.
- `tests/town/interaction.test.ts` — 17 tests covering the interaction layer
  (see §12).
- `docs/town-interaction.md` — this document.

Modified files (write scope only):
- `games/town/content.ts` — interaction constants/types (`INTERACTION_TOPICS`,
  `VISITOR_INITIAL_WALLET`, inventory/bond/quest limits, cooldowns, radii,
  `TRADE_VENUE_DEFS`, `QUEST_TEMPLATES`), `talk`/`trade`/`quest` entries in
  `TOWN_COMMAND_CATALOG`, and additive `interaction` metadata in
  `buildTownContentPayload`.
- `games/town/components.ts` — new components `VisitorProfile`,
  `VisitorQuests`, `ResidentVisitorBonds`, transient
  `VisitorInteractionRuntime`; 7 additive `TownStats` visitor counters;
  `TownStats.moneySupply` comment updated.
- `games/town/helpers.ts` — `defaultTownStats` + `updateTownStats` comparisons
  for the 7 visitor counters.
- `games/town/economy.ts` — `sumVisitorWallets`, `computeMoneySupplyTown(...,
  visitorWallets = 0)`, `MoneyAudit.visitors` included in `townMoney`,
  `auditTownMoney` conservation includes visitor wallets, exported
  `writeTownEconomy` + `marketStockCap`/`workplaceStockCap`, `ensureEconomy`
  and `writeEconomy` recompute `moneySupply` with visitor wallets.
- `games/town/interiors.ts` — `computeMoneySupplyTown` call includes visitor
  wallets; successful `enter` calls `onVisitorEnteredBuilding` to advance
  visit quests.
- `games/town/commands.ts` — registers `talk`, `trade`, `quest` handlers.
- `games/town/index.ts` — registers new components (via
  `ALL_TOWN_COMPONENTS`), exports `interaction.ts`, and ensures a visitor
  profile/quests on join/reconnect (funds initial wallet once from external
  balance).
- `games/town/offline.ts` — calls `advanceTownInteractionOffline` (capped
  bond decay; profiles/quests preserved; no events/stats).
- `scripts/town-sim.ts` — economy accounts `visitors`, `interaction` summary
  in observations/day metrics/trace/final summary, `invalidInteraction`
  invariant counter, formatter lines, `currentStats` defaults.
- `tests/town/lifecycle.test.ts` — minimal update: content command catalog key
  expectation now includes `quest`, `talk`, `trade` (sorted
  `["enter","exit","move","quest","say","talk","trade"]`).
- `tests/town/wellbeing.test.ts` — minimal test-only timeout bump 15s → 30s
  for its 7-day 24-resident regression (passes ~8.5s alone; parallel full-suite
  CPU load pushed it past 15s); assertions unchanged.

---

## 2. Components and persistence policy

All new persistent components use explicit `{ replicated: true, persist: true }`
and contain only plain JSON. `VisitorInfo` keeps its existing `{ name }` shape
(`name` = participantKey and bond key).

| Component | Entity | Shape | Notes |
|---|---|---|---|
| `VisitorProfile` | `visitor` | `{ wallet, inventory, standing, totalEarned, totalSpent, talks, trades, gifts, questsCompleted }` | Created/funded on first join; survives reconnect/restore. |
| `VisitorQuests` | `visitor` | `{ offersDay, offers, active, completedCount }` | Offers ≤3; active ≤3; plain quest records (see §6). |
| `ResidentVisitorBonds` | `resident` | `{ edges: VisitorBondEdge[], lastDecayDay }` | **Lazy-created** on first successful talk/gift/turn-in with that resident; max 8 edges; persisted/replicated. |
| `VisitorInteractionRuntime` | `visitor` | `{ lastTalkTick, lastTradeTick, lastQuestTick, talkCooldownByResident }` | Transient (`replicated: false, persist: false`); cooldowns reset on restore. Per-resident map pruned to the 16 most recent entries. |

`VisitorProfile`:
```ts
interface VisitorProfileComponent {
  wallet: number;                       // integer coins >= 0
  inventory: Partial<Record<GoodId, number>>; // positive integer stacks (<=9 each, <=24 units total)
  standing: number;                     // 0..100 town reputation
  totalEarned: number;                  // coins from sells + quest rewards (not initial grant)
  totalSpent: number;                   // coins spent on buys
  talks: number;                        // successful talk actions
  trades: number;                       // successful buy/sell actions (not units)
  gifts: number;                        // successful gift actions
  questsCompleted: number;              // turned-in quests
}
```

Quest records:
```ts
interface QuestOffer {
  id: string;                    // `q<day>-<index>-<templateId>`
  templateId: QuestTemplateId;
  giverId: string;               // living resident id
  giverName: string;
  title: string;                 // Chinese, server-generated
  description: string;           // Chinese, names the relevant action
  target: number;                // units / distinct count
  goodId?: GoodId;               // deliver_goods only
  rewardCoins: number;
  rewardStanding: number;
  day: number;
}
interface ActiveVisitorQuest extends QuestOffer {
  progress: number;              // 0..target
  progressIds: string[];         // distinct resident/building ids for set objectives
  acceptedDay: number;
  acceptedTick: number;
}
```

Bond edge:
```ts
interface VisitorBondEdge {
  visitorKey: string;            // VisitorInfo.name (participantKey)
  familiarity: number;           // 0..100
  trust: number;                 // 0..100
  affection: number;             // 0..100
  gifts: number;                 // gift actions received
  talkCount: number;
  lastTick: number;
}
```

New `TownStats` counters (all default 0, all compared in `updateTownStats`):
`visitorTalks`, `visitorTrades`, `visitorGifts`, `visitorQuestsAccepted`,
`visitorQuestsCompleted`, `visitorCoinsSpent`, `visitorCoinsEarned`.

No new entity kinds; visitor entity count is unchanged.

### Visibility / replication
- `VisitorProfile`, `VisitorQuests` are on the visitor entity (owned via
  `ownerKey`); in the default 192-tile view radius all clients see them; on
  reconnect the same owner entity is rebound and the same profile resumes.
- `ResidentVisitorBonds` is on the resident entity (visible with residents).
- `VisitorInteractionRuntime` is server-only and never appears in snapshots
  or replicated state.

---

## 3. Visitor wallet, inventory & money conservation

### Initial funding (conserved)
- Every visitor entity receives `VISITOR_INITIAL_WALLET = 30` coins **once**
  when its `VisitorProfile` is first created on join (`ensureVisitorProfile`):
  `economy.externalBalance -= 30`, `profile.wallet += 30`, then the economy is
  committed and `moneySupply` is refreshed. Reconnect/restore sees an existing
  profile and does **not** fund again.
- `TownEconomy.externalBalance` is a signed counterparty balance, so it may go
  negative when visitors bring coins into town; total money is strictly
  conserved.

### Conservation identity
`auditTownMoney(world)` now includes visitor wallets:
```
residents + visitors + market.cash + sum(workplace.cash) + treasury + externalBalance
  === initialMoney                  (always)
townMoney = residents + visitors + market.cash + sum(workplace.cash) + treasury
total     = townMoney + externalBalance
moneySupply (TownStats) === townMoney === initialMoney - externalBalance
```
`MoneyAudit` adds `visitors`; `computeMoneySupplyTown(economy,
residentWallets, visitorWallets = 0)` preserves the old result when no visitor
wallets exist (old worlds/labs without visitors unchanged). Every money
mutation in interaction goes through the cloned economy + `writeTownEconomy`,
so `TownStats.moneySupply` stays in sync after buy/sell, gift (no money), quest
turn-in and initial funding.

On the standard lab (single observer visitor), the 30-coin grant is a conserved
transfer: `moneySupply` is **+30** and `external` is **-30** versus the 2.2
baseline while `moneySupply + external = initialMoney` still holds.

### Inventory caps
- Goods are the existing 14 `GoodId`s (`GOOD_DEFS` labels/zh in content).
- Per-stack cap `VISITOR_INVENTORY_MAX_STACK = 9`; total cap
  `VISITOR_INVENTORY_MAX_UNITS = 24`; inventory objects are canonicalized in
  `GOOD_IDS` order with only positive stacks.
- Goods enter visitor inventory only by buying from venue stock; they leave by
  selling back to a venue or gifting into a resident's household pantry
  (`TownEconomy.households[resident.homeId].stock`) — interaction never mints
  goods. Pantry additions are bounded per gift by the visitor inventory cap.

---

## 4. Commands, validation and scoped events

Three new commands are registered and listed in `content.commands`:
`talk`, `trade`, `quest`. Every response is emitted **only** to the acting
session with `ctx.emitTo(...)` under the event names `dialogue`, `trade`,
`quest`; nothing is broadcast globally (`town-event`/`chat` spam avoided).
Rejections emit the same scoped event with `ok: false` + `reason` and perform
no persistent state change (new visitors already have a profile from join;
legacy worlds without a profile lazily create one on the first action).

Payloads are plain objects; malformed/oversized payloads return
`invalid_payload` (or the specific validation reason below). No client
positions are trusted; proximity uses authoritative transforms and interior
state.

### 4.1 `talk`
Payload: `{ residentId?: string (≤64), name?: string (≤40), topic?: string }`
- At least one of `residentId` / `name` is required; `residentId` is matched
  first (exact), otherwise exact resident `name`.
- `topic` defaults to `greet`; normalized lower-case, must be one of
  `greet | work | family | town | mood | quest | help`; unknown string →
  `unknown_topic`.

Validation order / reason codes:
1. `invalid_payload` — non-object, bad id/name/topic types/lengths, missing id+name.
2. `unknown_topic` — topic not in catalog.
3. `no_session_entity` / `not_visitor`.
4. `unknown_resident` — no living resident with that id/name.
5. Reachability (`checkResidentReachability`):
   - `sleeping` — resident activity `sleeping`.
   - `commuting` — resident activity `commuting`.
   - `resident_not_here` — visitor is indoors (`VisitorIndoor.buildingId = B`)
     and the resident is not `state.indoor && state.placeId === B`.
   - `resident_indoors` — visitor is outdoors and resident is indoors (even at
     a public workplace: enter that public building first; private homes are
     not enterable).
   - `too_far` — both outdoors and distance > `TALK_RADIUS = 2.5` tiles.
6. `cooldown` — per-visitor `TALK_VISITOR_COOLDOWN_TICKS = 2` and
   per-visitor+resident `TALK_RESIDENT_COOLDOWN_TICKS = 20` (a tick difference
   ≥ cooldown passes). Includes `retryAfterTicks`.

Working/leisure/social/eating/resting/etc. residents are all talkable when
reachable (work-aware responses); only sleeping/commuting are unavailable.

Effects on success:
- `VisitorProfile.talks++`, `TownStats.visitorTalks++`.
- `ResidentVisitorBonds` created/updated for `visitorKey = VisitorInfo.name`:
  - familiarity `+3` first talk else `+2`;
  - trust `+2` for `family|quest|help`, else `+1`;
  - affection `+2` if resident joy ≥ 40 or trait `socialite`, else `+1`;
  - `talkCount++`, `lastTick = ctx.tick`.
  - Max 8 edges; when over capacity the weakest **other** edge (lowest
    `familiarity + trust + affection + min(20, talkCount) + 2*gifts`, tie
    older `lastTick`, then `visitorKey`) is evicted so the visitor just
    talking is never immediately forgotten. Edges are stored sorted by
    `visitorKey`.
- Standing `+1` on the first talk with each distinct resident (capped 100).
- Resident memory: kind `social`, importance
  `13 + min(5, floor(prevFamiliarity/10)) + (topic mood|family ? 2 : 0)`,
  valence `clamp(6 + floor((joy-40)/10) + floor(standing/25) + (existing?2:0),
  -20, 30)`, `placeId` = resident place / visitor building if any, summary
  `与访客<visitorKey>聊了<topicZh>` (visitorKey truncated to 24 chars; memory
  `residentIds` schema unchanged — visitor is represented in the summary).
  Normal memory consolidation/cap rules apply (`MEMORY_MAX_ENTRIES = 24`), so
  recent same-kind/place entries may merge.
- Resident emotion nudge (integers, via `nudgeEmotions`): always `joy +1`;
  plus one context adjustment when dominant emotion is elevated: angry ≥55 and
  topic `mood` → `anger -1`; sad ≥50 and topic `mood|family` →
  `sadness -1, joy +2`; fearful ≥50 and topic `greet` → `fear -1`;
  disgusted ≥50 and topic `help` → `disgust -1`.
- Quest progress hook: `meet_residents` adds distinct `residentId` (§6).
- Scoped `dialogue` event:
```jsonc
{
  "action": "talk", "ok": true, "residentId": "r01", "residentName": "…",
  "topic": "work", "text": "…（≤240 字符中文）…",
  "affinity": 3, // equals bond.familiarity
  "bond": { "familiarity": 3, "trust": 1, "affection": 2, "talkCount": 1 },
  "standing": 1, "mood": "joy", // mood = dominant emotion after nudge
  "tick": 1200
}
```
Failure event: `{ action: "talk", ok: false, reason, tick }` plus available
`topic`, `residentId`, `residentName`, `retryAfterTicks`.

---

## 5. Dialogue generation rules

Deterministic, contextual Chinese text (bounded to `DIALOGUE_MAX_CHARS = 240`,
UTF-16 slice with `…`). Variation hash:
`hash32(sim.seed, hashString(resident.id), hashString(visitorKey),
hashString(topic), ctx.tick)`, selecting phrasing variants for opening,
closing and small-talk suffixes. Same state/seed/tick/topic/visitor →
identical text; different residents/topics/ticks vary.

Context consulted from live components:
- `ResidentInfo` name, role (`ROLE_ZH` Chinese labels), age group (`AGE_ZH`);
- `ResidentState` activity/place (Chinese place names from `INTERIOR_DEFS` /
  home zh names / common POI ids);
- `ResidentNeeds` thresholds (hunger ≤30, thirst ≤30, energy ≤30, social ≤25,
  hygiene ≤28 → Chinese need phrases);
- `Emotions` dominant emotion + value (`EMOTION_ZH`, mood phrase: ≥65 very,
  ≥45 somewhat, else calm), `ResidentPreferences` trait, favorite leisure
  place, `ResidentSkills` role skill level + top skill, `ResidentEconomy`
  wallet;
- `ResidentFamily` spouse/children/parents/widowed, `ResidentInfo.homeId` +
  `TownInteriors` home tier (`homeTierDef(tier).zh`) and live comfort;
- `ResidentRelationships`/preferences dynamic friend names and rival name;
- `ResidentMemory` most recent memory (prefers `summary` text);
- `TownClock` phase, `TownWeather` kind, `VisitorProfile.standing`,
  current visitor bond, active quests given by the resident;
- `VisitorIndoor` current building for the help topic.

Topic focus:
| Topic | Content |
|---|---|
| `greet` (default) | opening + name + role/age, phase/weather, current activity; friendlier phrasing when bond familiarity ≥ 30 |
| `work` | role, workplace zh, activity-aware line, primary skill zh + level, wallet coins |
| `family` | spouse/children/parents/widowed, home zh/name, tier zh, comfort |
| `town` | phase/weather, dynamic friends, rival, favorite leisure place, visitor standing |
| `mood` | dominant emotion value + joy/anger, unmet needs, recent memory summary |
| `quest` | active quest given by this resident (title/progress) or active count or quest board hint |
| `help` | current indoor venue hint or public venue/carpentry door/quest board/gift hints |

All topics include the resident's Chinese name and role/age; when mood is
non-calm or a need is unmet a short suffix may be appended (hash-gated for
needs). Output is plain text (no HTML/markdown).

---

## 6. Trade & gifts (`trade`)

Payload:
```jsonc
{
  "action": "buy" | "sell" | "gift" | "list",
  "goodId": "GoodId",              // buy/sell/gift
  "qty": 1,                        // optional integer 1..20 (default 1)
  "residentId": "r01",             // gift: residentId or name
  "name": "…",
  "buildingId": "market"           // optional explicit trade venue/building
}
```
Validation/cooldown:
- `invalid_payload`, `unknown_action`, `no_session_entity`, `not_visitor`,
  `unknown_good`, `invalid_qty`;
- non-list actions share per-visitor `TRADE_VISITOR_COOLDOWN_TICKS = 2`
  (`cooldown` + `retryAfterTicks`); `list` is free;
- `gift` validates resident and reachability (same rules as talk: sleeping /
  commuting / indoor mismatch / 2.5-tile radius / unknown resident) and item
  stock;
- `buy`/`sell` resolve venue access (below), then stock/funds/caps.

### Venue catalog (`TRADE_VENUE_DEFS`, mirrored in `content.interaction.venues`)
| Venue id | Building/Interior | Access for trade | Opening hours (game minutes) | Sells | Buys from visitor |
|---|---|---|---|---|---|
| `market` | `market` (public) | must be inside | 480–1020 (08:00–17:00) | its stock above `productionReserve(economy, good)` | all 14 `GOOD_IDS` |
| `shop` | `shop` (public) | must be inside | 540–1080 (09:00–18:00) | its stock (stock > 0) | bread, vegetables, eggs, milk, fish, grain, furniture |
| `bakery` | `bakery` (public) | must be inside | 300–840 (05:00–14:00) | its stock (bread, flour, …) | grain, flour |
| `tavern` | `tavern` (public) | must be inside | 480–1410 (08:00–23:30) | its stock (meal, ale, …) | vegetables, grain, eggs |
| `tailor` | `tailor` (public) | must be inside | 540–1050 (09:00–17:30) | its stock (cloth, clothes) | wool, cloth |
| `carpentry` | `carpentry` (staff-only) | **door trade**: outdoors within `TRADE_DOOR_RADIUS = 2.0` tiles of the door (interior not enterable) | 480–1020 (08:00–17:00) | its stock (furniture) | timber |

Venue resolution (`resolveVenueAccess`):
- If `buildingId` is supplied it must map to a trade venue (`unknown_venue`).
- Order: venue known → open hours check (`closed`, from logical
  `clockForTick(ctx.tick)` + `isInteriorOpenAt`) → location:
  - public venue: inside that exact building OK; inside another building
    `not_at_venue`; outdoors beyond 2.0 tiles from its door `too_far`; outdoors
    within 2.0 tiles `not_inside` (enter first via `enter`);
  - carpentry: indoors `not_inside`; outdoors > 2.0 tiles `too_far`; within
    2.0 tiles OK.
- Without `buildingId`: if indoors at a public trade venue use it (else
  `not_at_venue`); outdoors choose carpentry if within its door radius, else
  if near a public venue door return `not_inside` (or `closed`), else
  `too_far`.

### Prices, stock, account flows (strictly conserved)
- Retail (visitor buys):
  `retailPrice(economy, venueId, good) = max(1, economy.prices[good]) + (venueId === "shop" ? SHOP_MARKUP(1) : 0)`.
- Wholesale (visitor sells): `wholesalePrice(economy, good) = max(1, economy.prices[good] - 1)`.
- Account: `market` → `TownEconomy.market`; all other venues →
  `economy.workplaces[venueId]` (ensured if missing). No per-transaction price
  recalculation; stocks/prices feed the existing next-day settlement/price
  adjustment.
- **Buy**:
  - available stock = market: `max(0, marketStock(good) - productionReserve(economy, good))`;
    others: `stock(good)`. `qty > available` → `insufficient_stock` (+`available`).
  - `unitPrice = retailPrice`; `total = unitPrice * qty`; wallet < total →
    `insufficient_funds`.
  - inventory checks (before charging): stack + qty > 9 →
    `inventory_stack_full`; total units + qty > 24 → `inventory_full`.
  - success: venue stock `-= qty`, venue `cash += total`;
    visitor `wallet -= total`, `inventory += qty`, `totalSpent += total`,
    `trades++`; stats `visitorTrades++`, `visitorCoinsSpent += total`.
- **Sell**:
  - good must be in venue `buys` else `venue_does_not_buy`;
  - visitor stock ≥ qty else `insufficient_items` (+`available`);
  - venue stock cap `venueBuyStockCap`:
    - market `marketStockCap(economy, good) = max(12, round(targetStock * populationScale * 2.5))`;
    - shop `max(1, round(targetStock * populationScale * (good === "furniture" ? 0.4 : 0.6)))`;
    - other workplaces `workplaceStockCap(economy, good) = max(4, round(targetStock * populationScale * 1.25))`.
    `stock + qty > cap` → `venue_stock_full` (+`capacity`,`stock`).
  - `total = wholesalePrice * qty`; venue `cash < total` → `venue_cash_low`
    (+`availableCash`); no treasury subsidy (rejected).
  - success: visitor inventory `-= qty`, venue stock `+= qty`, venue
    `cash -= total`; visitor `wallet += total`, `totalEarned += total`,
    `trades++`; stats `visitorTrades++`, `visitorCoinsEarned += total`.
- **Gift** (no money):
  - requires inventory ≥ qty else `insufficient_items`;
  - success: visitor inventory `-= qty`; `qty` units are added to the
    resident household pantry `economy.households[resident.homeId].stock[good]`;
    visitor `gifts++`, standing `+1` (cap 100); stats `visitorGifts++`;
  - bond (visitorKey): familiarity `+2`, trust `+1 + min(3, qty)`,
    affection `+2 + min(2, qty)`, `gifts++`, `lastTick = tick` (created if
    absent, bounded/eviction as talk);
  - resident: `joy +2 + min(3, qty)` and `sadness -1` when sadness ≥45
    (clamped); memory kind `help`, importance `20 + min(4, qty)`, valence
    `18`, placeId current place, summary
    `收到访客<visitorKey>赠送的<goodZh>x<qty>`;
  - deterministic Chinese thank-you `text` (one of three templates hashed by
    seed/visitor/resident/good/tick);
  - quest progress hooks: `deliver_goods` (matching giver + good + qty),
    `gift_resident` (qty).
- **Buy/sell quest hooks**: any successful buy/sell adds qty to
  `market_trade`; a successful **sell** of `grain` or `vegetables` at the
  `market` adds qty to `help_farmer`.
- **`list`**: free read-only scoped response:
```jsonc
{
  "action": "list", "ok": true, "tick": 1200,
  "wallet": 30, "inventory": {}, "inventoryUnits": 0,
  "maxUnits": 24, "maxStack": 9, "standing": 0,
  "accessibleVenueId": null, // indoor public trade venue id or null
  "venues": [
    { "id": "market", "buildingId": "market", "name": "Market Hall", "zh": "集市大厅",
      "requiresInside": true, "open": true,
      "sells": [{ "goodId": "bread", "price": 2, "stock": 2 }],
      "buys": [{ "goodId": "bread", "price": 1, "stock": 2, "cap": 12 }] }
  ]
}
```

Success event shapes (scoped `trade`):
- buy: `{ action:"buy", ok:true, venueId, buildingId, goodId, qty, unitPrice, total, wallet, inventory, inventoryUnits, stock, tick }`
- sell: same shape with `action:"sell"` (`stock` = venue stock after sell)
- gift: `{ action:"gift", ok:true, goodId, qty, residentId, residentName, text, bond:{familiarity,trust,affection,gifts}, standing, inventory, tick }`
- failure: `{ action, ok:false, reason, tick }` plus relevant context
  (`venueId`, `buildingId`, `goodId`, `qty`, `residentId`, `residentName`,
  `available`, `capacity`, `stock`, `wallet`, `unitPrice`, `total`,
  `availableCash`, `maxStack`, `maxUnits`, `retryAfterTicks`).

Trade reason codes: `invalid_payload`, `unknown_action`, `no_session_entity`,
`not_visitor`, `unknown_good`, `invalid_qty`, `unknown_venue`, `closed`,
`not_at_venue`, `not_inside`, `too_far`, `unknown_resident`,
`resident_not_here`, `resident_indoors`, `sleeping`, `commuting`, `cooldown`,
`insufficient_funds`, `insufficient_stock`, `inventory_full`,
`inventory_stack_full`, `insufficient_items`, `venue_does_not_buy`,
`venue_stock_full`, `venue_cash_low`.

---

## 7. Quests (`quest`)

Payload: `{ action: "list" | "accept" | "abandon" | "turnin", questId?: string }`
(`questId` required for accept/abandon/turnin, ≤80 chars).
Validation order / reasons: `invalid_payload`, `unknown_action`,
`no_session_entity`, `not_visitor`, `cooldown` (non-list actions share
`QUEST_VISITOR_COOLDOWN_TICKS = 1` per visitor; list is free and does not set
it), `already_active`, `unknown_offer`, `too_many_active` (+`maxActive`),
`too_far`, `not_active`, `not_complete` (+`progress`,`target`),
`giver_unavailable`, `resident_not_here`, `resident_indoors`, `sleeping`,
`commuting`.

### Templates (`QUEST_TEMPLATES`, 7 code-first types)
| Template id | zh | Target | Progress hook | Reward base + per target | Standing |
|---|---|---|---|---|---|
| `deliver_goods` | 递送物资 | 1–2 units of a good (one of bread, meal, vegetables, eggs, milk, fish) | `trade gift` with matching `goodId` to the quest giver | 4 + 2×target | +4 |
| `meet_residents` | 走访镇民 | 2–3 distinct residents | `talk` to distinct residents | 4 + 2×target | +3 |
| `visit_places` | 参观公共场所 | 2 distinct public interiors | successful `enter` distinct buildings | 3 + 2×target | +3 |
| `market_trade` | 集市买卖 | 2–4 units | successful buy/sell at any trade venue (qty) | 3 + 1×target | +3 |
| `help_farmer` | 帮助农夫 | 2–3 units | sell `grain`/`vegetables` at `market` (qty) | 4 + 2×target | +4 |
| `gift_resident` | 赠送心意 | 1–2 units | any successful `gift` (qty) | 3 + 1×target | +3 |
| `town_tour` | 小镇深度游 | 3 distinct public interiors | successful `enter` distinct buildings | 2 + 2×target | +4 |

Quest titles/descriptions are generated in Chinese at offer time from the
giver's name, target, good zh and action (`talk`/`trade`/`exit` hints).

### Offers (deterministic, persisted)
- Offers are generated only when `VisitorQuests.offersDay !== currentDay`
  (triggered by `quest list`/accept/abandon/turnin), 3 unique templates per
  day (`QUEST_OFFER_COUNT = 3`):
  - PRNG `mulberry32(hash32(sim.seed, hashString(visitorKey), day, 0x5157))`;
  - shuffle `QUEST_TEMPLATES` → take 3; shuffle living residents (sorted id
    first) → assign distinct givers where possible;
  - `help_farmer` prefers a living `farmer` giver; `deliver_goods` picks its
    good deterministically from `QUEST_DELIVER_GOODS`;
  - target deterministic from `hash32(seed, visitorKeyHash, day, index, 0x7a2)`;
  - `rewardCoins = rewardCoinsBase + rewardCoinsPerTarget * target + min(4, floor(standing / 25))`
    (`standing` = visitor standing at offer generation);
  - id `q<day>-<index>-<templateId>`; title/description stored on offer.
- Same day/visitor/standing → identical offers; different day or visitor
  differs. Offers are persisted in `VisitorQuests.offers`; accepted offers are
  removed (remaining offers stay until day change; if all 3 are accepted the
  list is empty until the next day). Active quests persist across days. No
  expiry; offers not accepted on their day are replaced next day.

### Accept
- Location requirement: at the quest board — standing on a `TILE_PLAZA` tile
  or indoors at `town-hall` — **or** near the giver (within
  `QUEST_ACCEPT_RADIUS = 4` tiles with both outdoors, or both indoors in the
  same building; sleeping/commuting do not block proximity for accepting).
  Otherwise `too_far`.
- Max `QUEST_MAX_ACTIVE = 3` active (`too_many_active`).
- Success copies the offer into `active` with `progress: 0`, `progressIds: []`,
  `acceptedDay`, `acceptedTick`; removes it from `offers`;
  `TownStats.visitorQuestsAccepted++`.
- Event: `{ action:"accept", ok:true, quest: ActiveVisitorQuest, activeCount, tick }`.

### Progress
- `advanceQuestProgress` runs after successful talk / trade / gift / enter
  (enter hook called from `interiors.ts` on successful `enter`). Progress is
  clamped to target; `progressIds` holds distinct resident/building ids;
  duplicate ids do not advance set objectives.
- Each changed quest emits a scoped event:
  `{ action:"progress", ok:true, questId, templateId, title, progress, target, ready: progress >= target, tick }`.
- `enter` progress only fires when `VisitorQuests` already exists (visitors
  created through join always have it).

### Abandon
- `{ action:"abandon", questId }`: removes an active quest; no penalty.
  Failure `not_active`.
- Event: `{ action:"abandon", ok:true, questId, activeCount, tick }`.

### Turn-in
- Requires active quest (`not_active`), `progress >= target` (`not_complete`),
  living giver (`giver_unavailable`), and reachability:
  - visitor indoors B → giver must be `state.indoor && placeId === B`, else
    `resident_not_here`;
  - visitor outdoors → giver not indoors (`resident_indoors`) and distance
    ≤ `QUEST_TURNIN_RADIUS = 3` tiles (`too_far`);
  - giver sleeping → `sleeping`; commuting → `commuting`.
- **Reward payment (conserved, never mints)**:
  - `giverPay = min(rewardCoins, giver.wallet)` (giver `ResidentEconomy`
    reduced);
  - `treasuryPay = min(rewardCoins - giverPay, max(0, economy.treasury))`
    (treasury reduced);
  - `totalPaid = giverPay + treasuryPay` (may be less only if both giver and
    treasury are exhausted; reported in event);
  - visitor `wallet += totalPaid`, `totalEarned += totalPaid`,
    `questsCompleted++`, standing `+ rewardStanding` (cap 100);
  - stats `visitorQuestsCompleted++`, `visitorCoinsEarned += totalPaid`;
  - giver bond `+4` familiarity/trust/affection (bounded), giver joy `+4`,
    memory kind `help` importance 26 valence 22 summary
    `访客<visitorKey>完成了委托「<title>」`;
  - quest removed from `active`; `VisitorQuests.completedCount++`.
- Event: `{ action:"turnin", ok:true, quest: ActiveVisitorQuest,
  paidCoins, paidByGiver, paidByTreasury, rewardStanding, standing, wallet,
  activeCount, completedCount, bond:{familiarity,trust,affection}, tick }`.

### List
- Event: `{ action:"list", ok:true, offers: QuestOffer[],
  active: ActiveVisitorQuest[], completedCount, standing, tick }`.
- `quest list` does not require proximity/board access.

---

## 8. Offline, persistence & determinism

### Snapshot/restore
- Persisted: `VisitorProfile`, `VisitorQuests`, `ResidentVisitorBonds`
  (lazy-created), `VisitorIndoor`, new `TownStats` counters, and the economy
  changes (visitor wallet included in `moneySupply` recomputation).
- Snapshot restore keeps the visitor entity id/ownerKey; reconnect with the
  same `participantKey` rebinds the same visitor; wallet, inventory, standing,
  active quests/offers/progress, bonds and indoor state resume. Initial wallet
  is not re-funded.
- Transient `VisitorInteractionRuntime` is not persisted, so cooldowns reset
  on restore; `advanceOffline` leaves it transient/ignored (tick advance makes
  old cooldowns pass).

### Offline (`advanceTownInteractionOffline`, called from `offline.ts`)
- `VisitorProfile` and `VisitorQuests` are preserved **untouched** (no
  earnings, quest expiry/progress, or offer regeneration offline).
- Resident `ResidentVisitorBonds` edges decay a small bounded amount:
  `days = min(floor((toTick - fromTick) / TOWN_TICKS_PER_DAY), OFFLINE_BOND_MAX_DAYS = 14)`;
  each edge `familiarity/trust/affection -= days * 1` floored at 0; gifts,
  talkCount, lastTick unchanged; `lastDecayDay` set to the resume day. Bonds
  with 0 edges only update `lastDecayDay`.
- No events, no `TownStats` changes; money/goods untouched; deterministic.

### Determinism
- No wall-clock/`Math.random`; only `hash32`/`hashString`/`mulberry32`/
  `shuffled` with seed/ids/day/tick. Dialogue text, offer ordering/targets/
  rewards, bond eviction order and thank-you lines are deterministic. Identical
  command sequences produce identical snapshots/events (tested).

---

## 9. Events, stats, trace & lab integration

### Scoped events (never broadcast)
| Event | Emitted by | Payload highlights |
|---|---|---|
| `dialogue` | `talk` | success text/bond/standing/mood/topic; failure `ok:false,reason[,retryAfterTicks]` |
| `trade` | `trade` | list/buy/sell/gift success payloads; failure `ok:false,reason` |
| `quest` | `quest`, `enter` hook | list/accept/abandon/turnin/progress payloads; failure reasons |

Existing `interior` event is unchanged; successful `enter` may additionally
emit scoped `quest` progress event(s) after the `interior` notice.

### `TownStats` additions (7)
`visitorTalks`, `visitorTrades`, `visitorGifts`, `visitorQuestsAccepted`,
`visitorQuestsCompleted`, `visitorCoinsSpent`, `visitorCoinsEarned` (all
cumulative non-negative integers; default 0; unchanged offline and by systems;
incremented only by command actions).

### `TownSim` lab/trace additions (additive)
- `TownEconomySummary.accounts.visitors` = sum of visitor wallets.
- `TownInteractionSummary` (`interaction` field on observations, day metrics,
  trace samples, final summary):
  `{ visitors, visitorWallets, inventoryUnits, bonds, activeQuests, offers }`.
- `TownInvariantReport.invalidInteraction` validates visitor profiles
  (wallet/standing/counters/inventory caps + valid GoodIds), quests
  (offers/active ≤3, progress 0..target, unique active ids, rewards), and
  resident visitor bonds (≤8 edges, unique keys, 0..100 fields); included in
  `invariants.ok`.
- Economy audit/conservation now includes visitor wallets; lab observer visitor
  receives the 30-coin external grant, so vs. 2.2 baselines `moneySupply` is
  +30 and `external` −30 while `moneySupply + external = initialMoney`
  remains exact.
- Human formatters (`formatDayLine`, `formatSummary`) include compact
  `interaction[...]` segments/line, `accounts[...,visitors=...]` and
  `invalidInteraction`.
- Scoped `dialogue`/`trade`/`quest` events do not reach the lab observer
  session (observer issues no interaction commands), so lab event counts remain
  unchanged and interaction stats stay 0.

### Interaction with existing systems
- **Society/memory/emotions**: talk/gift/turn-in add resident memories
  (social/help), nudge resident emotions, and update bond state; existing
  memory decay/consolidation/caps and emotion dynamics run unchanged.
- **AI**: no dedicated visitor block was added to `TownAIObservation`; AI
  residents see interaction memories through the existing `memories.top`
  summary, and resident mood/needs/relationships continue to drive behavior.
- **Lifecycle**: quest givers are living residents at offer generation; if a
  giver dies while a quest is active, turn-in returns `giver_unavailable`
  while abandon still works. Visitor entities persist across disconnect.
- **Interiors**: public venue trade and indoor talk/gift require the visitor
  to be inside the public interior (opening hours/capacity/enter validation
  unchanged); carpentry is staff-only and trades outdoors at its door while
  open.
- **Economy**: stock/cash transfers integrate with the next daily settlement
  (wages/prices/restock/external trade use the mutated venue/market state);
  money remains strictly conserved with visitor wallets in the audit.

---

## 10. Client contract (future 4.1 dashboard UI)

All interaction data is available from additive content metadata + replicated
components + scoped command events; do not hardcode goods/venue lists/quest
labels/reason strings.

### Content (`content` event on join)
`content.interaction`:
```jsonc
{
  "initialWallet": 30,
  "inventoryMaxUnits": 24,
  "inventoryMaxStack": 9,
  "bondMaxEdges": 8,
  "talkRadius": 2.5,
  "tradeDoorRadius": 2,
  "maxTradeQty": 20,
  "questMaxActive": 3,
  "questOfferCount": 3,
  "questAcceptRadius": 4,
  "questTurninRadius": 3,
  "topics": [{ "id": "greet", "zh": "问候" }, /* 7 topics */],
  "venues": [{ "id": "market", "buildingId": "market", "zh": "集市大厅",
               "requiresInside": true,
               "buys": ["grain", "flour", /* all 14 goods for market */] }],
  "questTemplates": [{ "id": "deliver_goods", "zh": "递送物资",
                       "rewardCoinsBase": 4, "rewardCoinsPerTarget": 2,
                       "rewardStanding": 4 }]
}
```
Join with `content.places` / `content.interiors` (names, doors, access, open
hours, capacity) and `content.goods` (labels/zh/basePrice) for venue panels
and item labels. `content.commands.talk/.trade/.quest` carry command metadata.

### Live state (state upserts)
- Own/visible visitor entity components:
  - `VisitorProfile`: HUD wallet/inventory grid/standing/totals/stat counters;
  - `VisitorQuests`: offers + active quests with `progress/progressIds/target`
    (render quest panel/board tracker);
  - `VisitorIndoor` (existing): whether inside a building (disable outdoor
    trade/enter prompts, route to exit/interior panel);
  - `ResidentVisitorBonds` on residents: render bond level/gifts/talk count for
    the local visitor key (`VisitorInfo.name` of own entity) if present; remember
    it is lazy-created and may be absent before first interaction.
- World: `TownEconomy` for prices/stocks/venue cash; `TownStats` visitor
  counters (`visitorTalks/...`, treat missing as 0 on legacy servers);
  `TownInteriors`/places for open state; residents' `ResidentState/Emotions/
  Needs` for dialogue context/side panel.

### Suggested panels / flows
1. **Visitor HUD**: wallet (`VisitorProfile.wallet`), standing, inventory chips
   (use `content.goods[goodId].zh`, stack counts, `inventoryUnits/24`), quest
   tracker (`VisitorQuests.active` progress/target + giver name). Disable/ghost
   when `VisitorProfile` absent.
2. **Dialogue panel** (click/tap a nearby visible resident or roster row):
   choose topic from `content.interaction.topics`; send
   `command talk { residentId, topic }`; render the latest scoped `dialogue`
   event text/bond/standing/mood. On `ok:false`, display localized reason
   (`sleeping`, `commuting`, `too_far`, `resident_indoors` → "enter the
   building first", `resident_not_here`, `cooldown` + `retryAfterTicks`,
   `unknown_resident`, `unknown_topic`). No optimistic local mutation.
3. **Trade panel**:
   - Show venue list from `content.interaction.venues` joined with
     `content.interiors` (hours/access). Public venues show "进入后交易"; when
     `VisitorIndoor.buildingId` matches a venue, enable buy/sell; carpentry
     enabled within `tradeDoorRadius` of its door outdoors.
   - Send `command trade { action: "list" }` on open/refresh to render current
     prices/stock (`venues[].sells/buys`, `accessibleVenueId`) plus wallet and
     inventory; `buy`/`sell` send `{ action, goodId, qty }` (qty 1..maxTradeQty);
     gift sends `{ action:"gift", goodId, qty, residentId }` for a selected
     nearby resident (same reachability rules as talk).
   - Render `trade` event results (wallet/inventory/stock/bond/text) and
     localized failure reasons (`not_inside`, `closed`, `too_far`,
     `venue_cash_low`, `venue_stock_full`, `insufficient_stock`,
     `insufficient_funds`, `inventory_full`, `inventory_stack_full`,
     `insufficient_items`, `venue_does_not_buy`, `cooldown`, ...).
4. **Quest board panel** (open from plaza/town-hall or anywhere for browsing):
   - `command quest { action:"list" }` → render offers (title/description/
     giver/target/rewardCoins/rewardStanding) and active quests/progress;
   - `accept { questId }` when on plaza/inside town-hall or near giver; show
     `too_far`/`too_many_active`/`unknown_offer` feedback;
   - `abandon { questId }`; `turnin { questId }` when ready near giver; render
     `turnin` reward breakdown (`paidByGiver`,`paidByTreasury`,`standing`,bond)
     and `not_complete`/`sleeping`/`resident_indoors`/`too_far` hints;
   - Listen for scoped `quest` `action:"progress"` events to toast
     "progress/ready" and refresh the tracker.
5. **Legacy fallback**: when `VisitorProfile`/`VisitorQuests`/
   `content.interaction` or `talk`/`trade`/`quest` command metadata are absent,
   hide interaction panels and keep 2.2 move/say/enter/exit behavior; ignore
   unknown event names/components safely. Old clients ignore additive
   components/events/content fields.

Suggested command flow example:
```jsonc
// talk
{ "type": "command", "name": "talk", "payload": { "residentId": "r01", "topic": "work" }, "requestId": "t1" }
// buy 1 bread while inside shop
{ "type": "command", "name": "trade", "payload": { "action": "buy", "goodId": "bread", "qty": 1 } }
// gift bread to nearby resident
{ "type": "command", "name": "trade", "payload": { "action": "gift", "goodId": "bread", "qty": 1, "residentId": "r01" } }
// quest board
{ "type": "command", "name": "quest", "payload": { "action": "list" } }
{ "type": "command", "name": "quest", "payload": { "action": "accept", "questId": "q1-0-meet_residents" } }
```
Treat protocol `commandResult` as envelope acceptance only; business
success/rejection is the scoped `dialogue`/`trade`/`quest` event.

---

## 11. Limitations & design notes

- Dialogue is deterministic templated Chinese from live resident context (not
  LLM-generated); free-form visitor text (`say`) is not processed by residents.
- Quests are code-first templates with deterministic daily offers; no branching
  story, no quest item rewards (coins/standing/bond only), no expiry, no
  abandon penalty, and max 3 active. `visit_places` and `town_tour` share the
  distinct public-interior entry hook with different targets (2 vs 3).
- Trade has no haggling, per-visitor reputation discounts, shopkeeper presence
  requirement, order book, or immediate price impact; prices/stock changes feed
  the next daily settlement. Venue sell rejections (`venue_cash_low`,
  `venue_stock_full`) are deliberate to avoid treasury subsidy/minting;
  carpentry trades at the door because its interior is staff-only.
- Gifts transfer goods into the household pantry (no item-use/decoration
  effects); gift quantity adds to bond/trust/affection/joy as defined.
- Visitor inventory has no equipment/consumption/crafting; visitor needs are
  not simulated. Visitor standing only comes from first meetings with distinct
  residents (+1), gifts (+1) and quests; there is no negative standing or
  crime/conflict path. Bond state is resident-directed (a visitor's total
  standing is aggregate); bonds decay offline but not online daily yet.
- Resident memories record visitor interactions in `summary` (not
  `residentIds`, preserving the resident-id schema); repeated recent memories
  may consolidate per existing memory rules. AI observations have no dedicated
  visitor block (interaction memories appear in `memories.top`).
- Initial visitor wallet is an external-counterparty grant (may make
  `externalBalance` negative); visitor entities are never deleted, so profiles
  persist across disconnects (reconnect resumes). Reward payment can be partial
  if both giver wallet and treasury are exhausted (`paidCoins` reports actual).
- Content payload grew from 55,402 B to 58,411 B (+~3 KB); first full 50-resident
  state frame is 378,572 B, still under the perf test 380,000 B ceiling (only
  ~1.4 KB headroom — future content additions should trim/raise that budget).
  Snapshot growth is small (~+0.4 KB fresh at 5d due to the observer profile;
  resident bonds are lazy-created so lab samples are unaffected until
  interaction occurs).
- No kernel/protocol wire changes; no new dependencies; legacy worlds lacking
  new components lazily create profiles/quests/bonds on join/action.

---

## 12. Tests and measured lab

### Automated tests
- `tests/town/interaction.test.ts` — **17 tests**:
  (plus a minimal timeout bump in `tests/town/wellbeing.test.ts` from 15s to 30s
  for its 7-day 24-resident regression: alone it passes in ~8.5s, but parallel
  full-suite CPU contention pushed it over 15s; no behavior assertions changed)
  1. visitor profile funding/conservation/replication/reconnect no re-fund;
  2. talk validation failures (payload/topic/resident/sleeping/commuting/
     distance/indoor rules) + scoped events + no mutation + cooldowns;
  3. deterministic contextual Chinese dialogue for all 7 topics with role/
     family/home/mood/needs/skill/memory/standing/quest/trade context and
     baker variation;
  4. talk effects on bond/memory/emotion/standing/stats + bond cap eviction;
  5. `trade list` prices/stock/venue metadata;
  6. public venue enter requirement, closed hours, proximity/payload errors,
     shop markup buy, market wholesale sell/conservation, production reserve,
     scoped events;
  7. inventory stack/total caps, insufficient funds/items, venue stock cap/cash
     limit;
  8. carpentry staff-only door trade open/closed/out-of-range + buy/sell;
  9. gift transfer to pantry/bond/memory/joy/standing/no duplication + failure
     cases + indoor gift;
  10. deterministic quest offers + list/accept at board/near giver/duplicate/
      abandon/unknown/too_far;
  11. meet_residents / visit_places / town_tour progress via talk & enter
      (distinct ids) + turn-in validation and conserved reward;
  12. deliver_goods / gift_resident / help_farmer / market_trade progress,
      giver-pays-first + treasury fallback reward, conservation;
  13. max active quests, day-2 offer regeneration, active persistence;
  14. snapshot restore mid-quest/trade/interior, reconnect same visitor,
      deterministic continuation;
  15. fresh-run deterministic scripted interaction (snapshots + dialogue/offers);
  16. offline profiles/quests preserved, capped deterministic bond decay,
      stats unchanged, conserved;
  17. 30-day small-town lab: invariants/invalidInteraction 0, conservation
      incl. visitor wallets, bounded snapshot (<350 KB) and ms/tick (<10).
- Existing minimal update: `tests/town/lifecycle.test.ts` command catalog keys
  now `["enter","exit","move","quest","say","talk","trade"]`.

### Results in this workspace (Node 22)
- `pnpm exec vitest run tests/town tests/town-sim.test.ts`: **17 test files
  passed, 158 tests passed** (all town suites + town-sim; includes the 17 new
  interaction tests). New interaction file alone: 17 passed (~25 s).
- `pnpm typecheck` and `pnpm build` pass; `pnpm test` passes 865/865 (see
  measured lab below).
- Existing suites that check money conservation/audit pass unchanged because
  visitor wallets are included in `TownMoney`; fresh worlds with no visitors
  have the same values, and the lab's observer visitor adds the conserved
  30-coin grant as described in §3/§9.

### Measured lab
5-day default run (`pnpm exec tsx scripts/town-sim.ts --days 5 --quiet --json`;
default seed `0x70a1d0`, 50 residents + 100 wildlife + 60 domestic + observer
visitor, timings vary by machine):
- `ms/tick` **2.085**, entities 263, snapshot **419,304 B**, content **58,411 B**.
- `interaction`: `{ visitors: 1, visitorWallets: 30, inventoryUnits: 0,
  bonds: 0, activeQuests: 0, offers: 0 }`.
- Economy accounts: residents 1052 / **visitors 30** / market 269 /
  workplaces 792 / treasury 543 / external 11; `moneySupply` 2686 + external
  11 = initialMoney 2697, `conserved: true` (vs 2.2: moneySupply 2656 +
  external 41; difference is exactly the conserved visitor grant).
- All invariants zero (`invalidEconomy 0`, `invalidInteriors 0`,
  `invalidInteraction 0`, 101 samples, `ok: true`); all 7 visitor stat counters
  0 (observer issues no commands).
- 30-day small-town run (8 residents, no animals): ms/tick **0.27**, snapshot
  **89,815 B**, entities 19, accounts residents 1107 / visitors 30 / market 65
  / workplaces 463 / treasury 446 / external -60, `moneySupply` 2111 +
  external -60 = initialMoney 2051 (conserved), 601 samples, all invariants
  zero incl. `invalidInteraction 0`, snapshot <350,000 B and ms/tick <10.
- 30-day default run (`--days 30 --quiet --json`, same default seed/counts,
  timings vary by machine/load): `ms/tick` **2.93**, entities 242 (67
  residents after 23 births / 6 deaths / 26 marriages), snapshot **519,253 B**
  (+366 B vs the 2.2 baseline 518,887 B), content 58,411 B, 601 samples.
  Economy accounts residents 1232 / **visitors 30** / market 336 / workplaces
  628 / treasury 225 / external 246; `moneySupply` 2451 + external 246 =
  initialMoney 2697, `conserved: true` (vs 2.2: moneySupply 2421 + external
  276, again the conserved 30-coin visitor grant). All 7 visitor stat counters
  0, `interaction { visitors:1, visitorWallets:30, inventoryUnits:0, bonds:0,
  activeQuests:0, offers:0 }`, all invariants zero incl. `invalidInteraction 0`
  (`ok: true`), price index 1.1994.
- Full suite: `pnpm test` **86 files / 865 tests passed** (848 baseline + 17 new
  tests; one timeout bump in `wellbeing.test.ts` noted above).

---

## 13. Merge notes for the parent (`docs/town.md`, etc.)

This lane did not edit `docs/town.md`, `docs/town-economy.md`,
`docs/town-interiors-housing.md`, `docs/town-memory-relationships.md`,
`docs/town-human-lifecycle.md`, `clients/**`, `README.md`, `AGENTS.md` or
`docs/roadmap.md`. Suggested merges later:

- `docs/town.md`:
  - Module layout: add `interaction.ts`; components table: add `VisitorProfile`,
    `VisitorQuests`, `ResidentVisitorBonds` (lazy-created resident component),
    transient `VisitorInteractionRuntime`; `TownStats`: add the 7 visitor
    counters (`visitorTalks`, `visitorTrades`, `visitorGifts`,
    `visitorQuestsAccepted`, `visitorQuestsCompleted`, `visitorCoinsSpent`,
    `visitorCoinsEarned`); commands: add `talk`/`trade`/`quest` + updated
    `content.commands` catalog; `onJoin`: ensure visitor profile/quests and
    fund initial wallet once; `enter` hook advances visit quests; events table:
    add scoped `dialogue`/`trade`/`quest` (never global); persistence/offline:
    add profile/quests/bonds restore + offline bond decay rules; performance:
    content 58,411 B, first state 378,572 B (ceiling 380,000 B), 5d snapshot
    419,304 B / 2.085 ms/tick; tests: +17 in
    `tests/town/interaction.test.ts` (158 town-lab tests); link to this doc for
    full schema/formulas/client contract.
  - Economy conservation section in `docs/town.md` (and `docs/town-economy.md`)
    must update the identity/formula:
    `residents + visitors + market + workplaces + treasury + external === initialMoney`,
    `moneySupply = residents + visitors + market + workplaces + treasury`,
    `MoneyAudit` adds `visitors`; visitor initial 30 coins come from
    `externalBalance -= 30` (lab 5d accounts external changes from 41 to 11,
    moneySupply 2656 to 2686; total still 2697). Mention `writeTownEconomy`
    export and `marketStockCap`/`workplaceStockCap` exports.
  - Client contract: point to §10 here for dialogue/trade/quest panels,
    `VisitorProfile`/`VisitorQuests`/`ResidentVisitorBonds`, scoped event
    shapes/reasons, content interaction metadata, and legacy fallback.
- `docs/town-economy.md`:
  - Update conservation identity + audit shape (`visitors`), visitor wallet
    external funding, trade/gift money/goods flows, venue buy/sell formulas,
    `TownStats` visitor counters, quest reward payment (giver → treasury
    fallback, conserved), and that prices adjust only at next daily settlement.
- `docs/town-interiors-housing.md`:
  - Public venue interiors now host visitor trade/talk/gift (inside required);
    carpentry staff-only door trade within 2.0 tiles; successful `enter` also
    emits scoped `quest` progress events when active visit quests exist.
- `docs/town-memory-relationships.md`:
  - New resident→visitor bonds (`ResidentVisitorBonds`, max 8, lazy-created,
    offline decay capped 14 days, eviction protects current visitor); talk/gift/
    turn-in memory kinds `social`/`help` with visitor in summary; small emotion
    nudges; visitor standing aggregate; visitor bond not part of resident
    relationship edges (kept separate schema).
- `docs/town-human-lifecycle.md`:
  - Quest givers are living residents at offer time; if a giver dies with an
    active quest, turn-in returns `giver_unavailable` (abandon still allowed).
- `docs/roadmap.md` / final commit (parent-owned): mark 2.3 backend completed
  when merged (dashboard UI remains 4.1); optional follow-up ideas: visitor
  needs/consumption/crafting, AI observation visitor block, haggling/
  reputation discounts, shopkeeper presence, online bond decay, quest item
  rewards, client dashboard panels.
