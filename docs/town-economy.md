# Town economy (roadmap 2.1)

This document covers the code-first town economy added in `games/town/economy.ts`:
money accounts and wages, household pantries and meals, farmland crop plots,
workplace production recipes, shop/market stock and prices, bounded external
caravan trade, lifecycle transfers (birth gifts, allowances, estates), AI/memory
integration, stats/events/trace/lab metrics, the client contract for a future
dashboard overlay, tests and measured lab results.

All economy state is plain JSON in replicated + persisted components. The
simulation is deterministic fixed-tick (`TOWN_TICKS_PER_DAY`, default 2400;
legacy fast labs at 20 tps; set `1728000` with `TICK_RATE=20` for 1:1 real
time — see `docs/town.md` §Time-scale decoupling): no wall-clock time and no
`Math.random`; all variation derives from `sim.seed`, day/tick and
resident/plot ids. There are no new dependencies.

`docs/town.md` intentionally was not edited by this lane; the integration notes
at the end list what the parent should merge into `docs/town.md` after the
dashboard lane finishes.

---

## 1. Components and fields

New components in `games/town/components.ts` (all `replicated: true`,
`persist: true`):

| Component | Entity | Shape | Notes |
|---|---|---|---|
| `ResidentEconomy` | `resident` | `{ wallet, workTicksToday, totalEarned, totalSpent }` | wallet integer coins >= 0; `workTicksToday` resets at daily settlement; totals are integer coins |
| `TownEconomy` | `world` | `{ lastSettledDay, initialMoney, treasury, externalBalance, market: { cash, stock }, workplaces: Record<workplaceId, { cash, stock }>, households: Record<homeId, { stock }>, prices: Record<GoodId, number>, populationScale }` | accounts, inventories, prices; world singleton |
| `TownCrops` | `world` | `{ lastGrowthDay, plots: CropPlot[] }` | 16 compact field plots tied to farm map tiles |

`CropPlot` = `{ id, x, y, crop: CropKind | null, stage: "fallow" | "growing" | "ripe", growth: 0..100, health: 0..100 }`.
`stock` maps are sparse `Partial<Record<GoodId, number>>` with positive integer
quantities only (zero keys are deleted to keep snapshots compact). `prices`
always holds all 14 goods.

Transient changes:

- `ResidentMotion.economyWorkAcc` (`persist: false`) accumulates working ticks
  between 20-tick flushes into persisted `ResidentEconomy.workTicksToday`.
- `ResidentPlan.economy` (planner) seeds founders with deterministic
  `initialResidentWallet(seed, info)`. Newborns spawn with wallet `0`; any money
  they receive is a conserved transfer from parents.
- `TownStats` gains 15 additive counters (see §9).
- `buildTownContentPayload` gains additive metadata: `goods` (id/label/zh/
  basePrice/targetStock/food), `crops` (id/label/zh/good/growDays/baseYield),
  `privateWorkplaces`, and `recipes` grouped by `workplaceId`.

Existing components kept compatible: `ResidentInfo.workplaceId` is still the
employer/workplace key; `ResidentFamily` supplies spouse/children/parent links;
`ResidentSkills` supplies role skills; `ResidentState` (`working` at
`workplaceId`) drives wage/production attendance.

---

## 2. Goods, prices and recipes

### 2.1 Goods (`GOOD_DEFS` in `content.ts`)

| Good | Label / zh | Base price | Target stock @50 | Food |
|---|---|---:|---:|---|
| `grain` | Grain / 谷物 | 2 | 24 | yes |
| `flour` | Flour / 面粉 | 2 | 12 | yes (intermediate) |
| `vegetables` | Vegetables / 蔬菜 | 2 | 24 | yes |
| `eggs` | Eggs / 鸡蛋 | 2 | 16 | yes |
| `milk` | Milk / 牛奶 | 2 | 16 | yes |
| `wool` | Wool / 羊毛 | 2 | 14 | no |
| `fish` | Fish / 鱼 | 2 | 16 | yes |
| `bread` | Bread / 面包 | 2 | 18 | yes |
| `meal` | Cooked Meal / 餐食 | 3 | 16 | yes |
| `ale` | Ale / 麦酒 | 3 | 12 | no |
| `cloth` | Cloth / 布匹 | 3 | 10 | no |
| `clothes` | Clothes / 衣物 | 6 | 5 | no |
| `timber` | Timber / 木材 | 2 | 12 | no |
| `furniture` | Furniture / 家具 | 8 | 3 | no |

`FOOD_GOODS` priority for household meals: `meal, bread, fish, vegetables,
eggs, milk, grain, flour`. `GROCERY_GOODS` purchased on errands: `bread,
vegetables, eggs, milk, fish, grain`. `IMPORTABLE_GOODS`: `grain, vegetables,
eggs, milk, wool, fish, bread, timber`. Flour is a bakery-only intermediate
(not bought by households, not restocked by the shop, not imported).

### 2.2 Price formulas and bounds

- **Reference/retail price** `prices[good]` is an integer coin value.
- **Wholesale price** (what the market pays local producers and charges
  processors/shops for inputs, and the symmetric external trade price):
  `wholesalePrice = max(1, prices[good] - 1)`.
- **Market retail**: `prices[good]`; **shop retail**:
  `prices[good] + SHOP_MARKUP (1)`; bakery/tavern/tailor/carpentry sell their own
  output at `prices[good]`.
- **Bounds**: `min = max(1, round(basePrice * 0.6))`,
  `max = max(min + 1, round(basePrice * 1.6))` (e.g. base 2 → 1..3; base 3 →
  2..5; base 6 → 4..10; base 8 → 5..13).
- **Daily adjustment** (`adjustPrices`): compare total town stock
  (`market.stock + all workplace stock`) against
  `target = GOOD_DEFS[good].targetStock * populationScale`:
  - `total < 0.55 * target` → price `+1` clamped to `max`;
  - `total > 0.85 * target` → price `-1` clamped to `min`;
  - otherwise unchanged. At most ±1 coin/good/day, deterministic and bounded.

`populationScale = clamp(livingResidents / 50, 0.25, 4)` is refreshed at each
daily settlement. Stock targets, production reserves, import/export thresholds
and initial market/shop stock scale with it (small worlds still function).

### 2.3 Workplace recipes (`WORKPLACE_RECIPES`)

| Workplace (role) | Recipe | Inputs | Outputs | Batches/labor | Output goes to |
|---|---|---|---|---|---|
| `stable` (stablehand) | livestock | `grain 1` | `eggs 5, milk 4, wool 3` | 6 | market (wholesale credit) |
| `riverbank` (fisher) | fishing | none | `fish 8` | 5 | market (wholesale credit) |
| `bakery` (baker) | mill | `grain 2` | `flour 2` | 4 | bakery stock |
| `bakery` (baker) | bake | `flour 2` | `bread 4` | 4 | bakery stock |
| `tavern` (tavern_keeper) | cook | `vegetables 2, grain 1, eggs 1` | `meal 5` | 2.5 | tavern stock |
| `tavern` (tavern_keeper) | brew | `grain 2` | `ale 4` | 0.5 | tavern stock |
| `tailor` (tailor) | weave | `wool 2` | `cloth 2` | 2 | tailor stock |
| `tailor` (tailor) | sew | `cloth 2` | `clothes 1` | 2.5 | tailor stock |
| `carpentry` (carpenter) | furniture | `timber 2` | `furniture 1` | 1.2 | market (wholesale credit) |

`farm-field` produces via crops (§3); `market` and `shop` are commerce only.
Exact `batchesPerLabor` values live in `content.ts` (`WORKPLACE_RECIPES`):
stable 6, riverbank 5, bakery mill/bake 4 each, tavern cook 2.5 / brew 0.5,
tailor weave 2 / sew 2.5, carpentry 1.2.

**Production labor** (`settleTownDay`, from actual work ticks):

- For each adult worker with `workTicksToday > 0` (and role category `worker`):
  `attendance = clamp(workTicks / scheduledShiftTicks(role, settledDay), 0, 1.1)`
  where `scheduledShiftTicks = (shiftEndMin - shiftStartMin) * TOWN_TICKS_PER_DAY / 1440`
  using the weekday shift, or the weekend shift if `settledDay` is a weekend
  and that role has one (fallback weekday shift).
- `workerFactor = attendance * (0.6 + 0.8 * roleSkill/100)` (role primary skill
  from `ResidentSkills`); a workplace's `labor` is the sum over its workers and
  its average `skill = sum(factor * skill) / sum(factor)`.
- Per recipe: `maxBatches = min(14, floor(labor * batchesPerLabor *
  (0.75 + 0.5 * skill/100)))`. `maxBatches` is capped by output stock room and
  input availability/cash, so production pauses safely and excess stock does
  not pile up.
- **Input sourcing**: each recipe batch first uses the workplace's own stock of
  an input (e.g. bakery `flour` from the mill recipe, tailor `cloth` from
  weave), then buys the remainder from the central market at
  `marketPrice(good)` if market stock exists and the workplace has cash. If
  either is missing the batch stops (no partial/broken state).
- **Outputs**: processor outputs enter the workplace's stock up to
  `workplaceStockCap(good, scale) = max(4, round(targetStock * scale * 1.25))`.
  Raw producers (`stable`, `riverbank`, `carpentry`) deliver to the market
  (cap `max(12, round(targetStock * scale * 2.5))`) and receive
  `min(market.cash, qty * wholesalePrice(good))` wholesale credit (partial
  credit if the market is temporarily cash-poor, never negative).
- **Bakery surplus**: after production, bread above
  `max(6, round(8 * populationScale))` in the bakery is sold to the market at
  wholesale (up to market room/cash) so shops and market errands can stock
  local bread instead of relying on imports.

Recipes are processed in sorted workplace order: `bakery, carpentry, riverbank,
stable, tailor, tavern`. Inputs are paid into the market account; outputs credit
the workplace. Skills grow through the existing `createSocietySystem` work
practice while residents are `working` at their workplace; those skill levels
feed wages and production quality.

---

## 3. Crops and farmland plots

- `createInitialCrops(map, seed)` selects `CROP_PLOT_COUNT = 16` unique
  farmland tiles (`TILE_FARMLAND`) nearest a deterministic 4×4 grid inside the
  farmlands region (`x = 13 + 8gx`, `y = 108 + 3gy`). Plot `{ id, x, y }` uses
  tile coordinates; initial crop alternates `wheat`/`vegetables` and starts
  growing with growth `30 + hash(seed,x,y,0xc40) % 55`, health 100.
- Crop definitions: `wheat` → good `grain`, `growDays 4`, `baseYield 22`;
  `vegetables` → good `vegetables`, `growDays 5`, `baseYield 20`.
- **Daily pass** (`advanceCropsDay(pure)`), run once per settlement for
  `settledDay` using deterministic weather at 09:00 of that day
  (`weatherForTick(tickForMinute(day, 360), seed)`; legacy `(day-1)*2400 + 600` at 2400/day):
  - Weather growth factors: `clear 1.05, overcast 0.9, rain 1.35, storm 0.6`.
  - Weather health deltas: `clear +1, overcast +1, rain +2, storm -6`; health
    clamps to `[CROP_HEALTH_FLOOR=30, 100]` (storms never wipe a field).
  - Season factor (gentle, 8-day cycle from `(day-1) % 8`):
    `[0.9, 0.94, 0.98, 1.02, 1.08, 1.12, 1.08, 1.02]`.
  - Growth step: `round((100 / growDays) * weatherGrowth * season *
    (0.6 + 0.4 * health/100))`; clamp 0..100; stage becomes `ripe` at 100.
    `seasonYieldFactor(day) = 0.85 + 0.3 * season`.
- **Harvest/planting labor**: farm labor comes from actual farmer work ticks
  (same labor formula as §2.3; 8 farmers in the default roster; weather/shelter
  reduces outdoor work realistically).
  - Harvest slots: `max(1, floor(farmLabor / 0.4))`; when `farmLabor == 0`,
    bounded fallback harvests at most one ripe plot on days where
    `hash(seed, day, 0xfa11) % 3 == 0`.
  - Yield: `max(1, round(baseYield * (0.7 + 0.6*skill/100) * (0.4 +
    0.6*health/100) * seasonYieldFactor(day) * (farmLabor>0 ? 1 : 0.75)))`.
  - Harvest resets the plot to fallow (`crop=null, stage="fallow", growth=0,
    health=100`) and adds the good to market stock, crediting `farm-field`
    `min(market.cash, qty * wholesalePrice(good))`.
  - Planting slots: `max(1, floor(farmLabor / 0.3))`; with no farmer labor a
    bounded fallback plants at most one fallow plot on `hash(seed, day,
    0x91a7) % 2 == 0`. Crop choice alternates `(plot.id + day) % 2 == 0 ?
    "wheat" : "vegetables"`; planted plots start `growth=0, health=100`.
- Plots persist in `TownCrops` across snapshots and offline advance (bounded,
  see §8). They are replicated on the world singleton for a client overlay.

---

## 4. Money, accounts, wages and fiscal flows

### 4.1 Accounts and conservation

All money lives in exactly one ledger location:

- resident wallets (`ResidentEconomy.wallet`, integer >= 0),
- town treasury (`TownEconomy.treasury`, >= 0),
- central market account (`TownEconomy.market.cash`, >= 0),
- private workplace accounts (`TownEconomy.workplaces[id].cash`, >= 0 for
  `farm-field, stable, riverbank, bakery, tavern, shop, tailor, carpentry`),
- signed external counterparty balance (`TownEconomy.externalBalance`, can be
  positive or negative).

Invariant (`auditTownMoney` / lab `invalidEconomy`):

```
sum(resident wallets) + treasury + market.cash + sum(workplace.cash)
  + externalBalance === initialMoney          (always)
townMoneySupply = sum(resident wallets) + treasury + market.cash
                  + sum(workplace.cash) = initialMoney - externalBalance
```

Every payment is a transfer between these buckets; nothing mints or destroys
money. Initial money (default 50 residents ≈ 2,697 coins) is the sum of founder
wallets (`initialResidentWallet`: child 2-4, student 5-8, retiree 22-28, adult
worker 12-20, deterministic hash), market cash 500, workplace capital 70-100
each, and treasury 800. `TownEconomy.initialMoney` stores the constant; the
resident/wallet sum at creation is included. `TownStats.moneySupply` mirrors
`townMoneySupply`.

External caravan trade is the only town-money-supply change; it is bounded
(§6) and recorded against `externalBalance`.

### 4.2 Work accrual and wages

- Every tick `createEconomySystem` (after the resident system) checks each
  adult worker: if `ResidentState.activity === "working"` and
  `state.placeId === info.workplaceId`, `ResidentMotion.economyWorkAcc += 1`.
  Every 20 ticks the accumulator flushes into
  `ResidentEconomy.workTicksToday` (bounded replication writes). A day
  boundary flush captures the remainder before settlement.
- Daily settlement (`settleTownDay`) computes for each adult worker with
  `workTicksToday > 0` and role category `worker`:
  - `attendance = clamp(workTicks / scheduledShiftTicks(role, settledDay), 0, 1)`
  - `skill = roleSkillLevel(skills, role)`
  - `skillFactor = 0.7 + 0.6 * skill/100` (0.7..1.3)
  - `gross = round(ROLE_DAILY_WAGE[role] * attendance * skillFactor)`.
- Base daily wages (`ROLE_DAILY_WAGE`, full attendance): farmer 9, baker 10,
  fisher 9, shopkeeper 10, merchant 10, tavern_keeper 10, guard 9, doctor 11,
  teacher 10, carpenter 9, smith 10, clerk 9, tailor 9, stablehand 9,
  student/child/retiree 0.
- No wage is paid for zero work ticks, to children/students/retirees, or for
  roles without a scheduled shift. Days off / bad weather / being away from
  the workplace reduce attendance and therefore pay (farmers/fishers shelter in
  rain/storm, so outdoor work pays less those days).
- **Income tax**: `tax = floor(paid * 0.15)` withheld to the treasury;
  `net = paid - tax` credited to the resident wallet (`totalEarned += net`).
- **Employer funding**: public roles (`guard, doctor, teacher, smith, clerk`)
  are paid directly by the treasury. Private workplaces (`farm-field, stable,
  riverbank, bakery, tavern, market, shop, tailor, carpentry`) pay from their
  own account; if the account cannot cover `gross`, the treasury tops it up
  (`subsidiesPaid += subsidy`), and if the treasury is also empty the worker
  receives partial pay (`paid = min(account + subsidy, gross)`). No account can
  go negative.
- The first wage (`totalEarned == 0` before payment) records a low-importance
  milestone memory ("Earned first wage") on the resident.

### 4.3 Taxes, levy, social transfers, dividends

During daily settlement, after wages/allowances/provisioning:

- **Business levy**: each private account with cash above its operating float
  (`market` float 180, other workplaces float 50) pays
  `floor((cash - float) * 0.25)` to the treasury. This recycles business
  surplus into public payroll/subsidies (and is included in
  `TownStats.taxesCollected`).
- **Civic social transfers** (from treasury, only while it has cash): elder
  pension `PENSION_PER_ELDER = 2`/day to residents whose role is `retiree` or
  ageGroup `elder`; child benefit `CHILD_BENEFIT = 1`/day to `child`/`teen`
  age groups. Transfers conserve money; recorded implicitly in the treasury
  ledger (not a separate TownStats field).
- **Parent allowance**: each child/teen with a co-resident parent (from
  `ResidentFamily.parentIds`, same `homeId`) receives
  `DAILY_ALLOWANCE = 1` coin/day from the lowest-id qualifying parent whose
  wallet exceeds `ALLOWANCE_PARENT_RESERVE + DAILY_ALLOWANCE (3 + 1)`.
- **Treasury surplus rebate**: if `treasury > TREASURY_TARGET (350) +
  livingResidents`, each resident receives `min(3, floor((treasury - 350) /
  livingResidents))` coins (up to `TREASURY_MAX_DIVIDEND = 3`/resident/day),
  subtracting the total from the treasury. This keeps surplus taxes circulating
  without minting and caps idle treasury accumulation.

### 4.4 Lifecycle transfers

- **Birth** (`handleResidentBirthEconomy`, called from `processDueBirths`):
  each parent transfers `min(BIRTH_GIFT=2, parent.wallet)` to the newborn
  (newborn starts at wallet 0; total conserved). Wired into `human-system.ts`
  right after `handleResidentBirthHook`.
- **Marriage**: households share the same `homeId` pantry automatically
  (`TownEconomy.households[homeId]`), so married couples/families pool food;
  wallets remain individual (no forced account merge).
- **Death / estate** (`handleResidentEstate`, called from `runDaily` before the
  entity is destroyed): wallet goes to the living spouse if any; otherwise to
  living children sorted by id, split equally with remainder to the lowest id;
  otherwise to the treasury. The deceased wallet is zeroed. Money is conserved
  in all paths.

---

## 5. Households, meals, shopping and consumption

### 5.1 Pantry and dining

- Households are keyed by `homeId` (`home-01..home-18`); all co-residents
  share `TownEconomy.households[homeId].stock`. Initial founders' households get
  a small founder pantry: bread `2 + floor(size/2)`, vegetables
  `2 + floor(size/2)`, eggs `1 + (size>=3 ? 1 : 0)`, milk 1, grain 1.
- **Meal consumption** (`consumeMeal`, called from `eatAtPlace`,
  packed-lunch `actionLunch`, and AI `eat` directives):
  - **Home / packed lunch**: take 1 unit from the household pantry in
    `FOOD_GOODS` priority order; `mealsHome += 1`, `goodsConsumed += 1`,
    `TownStats.meals` still increments as before via the existing meal path.
    No wallet change. Existing hunger/thirst restore values and needs behavior
    are unchanged.
  - **Tavern**: buy 1 `meal` from tavern stock at `retailPrice("tavern",
    "meal")` if stock > 0 and `wallet >= price`; transfer wallet → tavern,
    decrement stock, `mealsPurchased += 1`, `purchases += 1`,
    `retailSpent += price`, `goodsConsumed += 1`; brains add a small joy bonus
    (`+2 joy`, `-1 sadness`) for a paid meal on top of existing favorite venue
    joy.
  - **Bakery**: same with `bread` stock at bakery price.
  - **Safety net relief** (`provideRelief`): if pantry is empty or the venue
    has no stock / the resident cannot afford the price, the resident still
    eats a basic town ration: `mealsRelief += 1`, `goodsConsumed += 1`, wallet
    unchanged (no negative balance), venue stock is **not** decremented (a
    prepared meal stays for paying customers), and if
    `treasury >= RELIEF_COST (1)` the treasury pays 1 coin to the venue/market
    account and `reliefSpent += 1`. The ration is an in-kind civic safety net;
    it prevents starvation purely from poverty without minting money or
    draining market/venue stock.
- **Drinks** (`consumeDrink`, called when an urgent drink happens at the
  tavern): buys 1 `ale` from tavern stock at tavern price if stock > 0 and
  wallet >= price; `purchases`, `retailSpent`, `goodsConsumed` update.
  Home/well drinks are free and unchanged.
- Existing lunch-out and dinner venue choices are untouched; favorite meal
  venue bonus and memories work as before.

### 5.2 Errands and grocery shopping

- `buildRoutine` errand window: after a worker's shift end (+5 min) or after
  school/from 10:00 for non-workers, until 17:45 game time (before dinner and
  evening social windows, preserving the existing live-tree behavior tests).
  `shouldShop` still rolls once/eligibility per day; `SHOP_CHANCE_PER_DAY =
  0.85` (`diligent` 0.9) so most households get a chance to restock during
  clear/overcast spells (bad weather still shelters residents).
- `actionShop` chooses a venue smartly: if household food units
  (`householdFoodUnits`) < `householdSize * 3.5`, it picks `shop` or `market`
  by deterministic hash; otherwise the original 4-way hash among
  `shop/market/bakery/tailor`. On arrival `conductShopping` runs:
  - **Shop/market/bakery groceries**: fills household pantry toward
    `perGoodTarget = max(2, round(householdSize * 0.85))` per grocery good
    (lowest-count first), up to `basketLimit = min(12, max(5,
    ceil(householdSize * 3.5)))` items per trip, only buying goods with venue
    stock and while `wallet >= price + GROCERY_RESERVE (2)`. Market purchases
    additionally respect the production reserve (§6). Each item decrements
    venue stock, adds to household pantry, transfers wallet → venue cash, and
    increments `purchases`, `retailSpent`, resident `totalSpent`.
  - **Tailor**: buys 1 `clothes` if stock > 0 and
    `wallet >= price + LUXURY_RESERVE (3)`.
  - **Luxury furniture**: at shop/market, if furniture is in stock,
    `wallet >= price + FURNITURE_RESERVE (12)` and a deterministic roll
    `hashString(info.id), day, 0xf00d % 100 < 18`, buys 1 furniture.
  - Major purchases (clothes/furniture) record a light `milestone` memory
    ("Bought new clothes"/"Bought furniture"), nudge joy `+2`, and emit a
    bounded `purchase` town-event (cooldown 240 ticks) from the behavior tree.
- **Household provisioning fallback** (daily settlement): because bad weather
  or errands can leave a pantry low, each occupied household with food units
  below `size * 4` may buy up to 10 units/day (lowest-pantry grocery good
  first) from the shop (retail price) first, then the market above its
  production reserve, paid by the richest member's wallet while keeping
  `PROVISION_RESERVE = 2` coins. This is a bounded end-of-day top-up, not a
  free source: stock decrements, venue cash increases, wallet decreases, and
  `purchases`/`retailSpent` increment. Visible errands remain the primary
  channel and the shop stock/price dynamics still respond to demand.

---

## 6. Market restocking, shop, reserves and external trade

- **Market stock** holds wholesale/retail goods from local producers (farm
  harvest, stable, fisher, carpenter, bakery surplus) and imports. **Shop
  stock** is restocked daily before external trade: for each of `bread,
  vegetables, eggs, milk, fish, grain, furniture` (no `flour`), the shop buys
  toward `max(1, round(targetStock * popScale * (furniture ? 0.4 : 0.6)))`
  from market stock above `productionReserve(good)`, paying the market at
  `marketPrice` (limited by shop cash). Shop sells at `prices + 1`.
- **Production reserve** (`productionReserve`, scaled) keeps wholesale inputs
  for next day's producers: `grain 5, flour 2, vegetables 4, eggs 3, milk 2,
  wool 3, timber 2` (scaled by `clamp(popScale, 0.5, 1.5)`, min 1). Neither
  shop restocking, household provisioning from market, nor market errands may
  dip market stock below this reserve; producers can always buy the reserved
  inputs at the next settlement.
- **External caravan** (`runExternalTrade`, once/day):
  - **Exports first** (fund imports/cash): for each good, if total town stock
    (`market + workplaces`) > `1.6 * target` and market stock >
    `round(marketTarget * 1.3)` (where `marketTarget = max(2, round(0.6 *
    target))`), export up to `min(excess, 6 units/good, value cap 80)` at
    `wholesalePrice`. Proceeds go to market cash; `externalBalance -=
    proceeds`; `TownStats.tradeExports += qty`.
  - **Imports** (only `IMPORTABLE_GOODS`): if total town stock <
    `0.55 * target` and market stock < `0.8 * marketTarget`, import up to
    `min(fill to 0.8 * marketTarget, 6 units/good)` at `wholesalePrice`,
    limited by market cash, remaining daily value cap 80, and
    `EXTERNAL_TRADE_MAX_NET_OUTFLOW = 20` (`exportValue + 20 - importValue`
    budget). Cost is paid from market cash; `externalBalance += cost`;
    `TownStats.tradeImports += qty`.
  - Trade value is symmetric (wholesale both ways) and the daily net money
    outflow is capped at 20 coins, keeping town money supply bounded and
    avoiding a persistent trade-drain spiral. Imports/exports use total town
    stock so goods sitting in shop/workplace stock do not trigger spurious
    imports.

---

## 7. AI, memory, skills, human lifecycle and society integration

- **AI observation** (`turnAIObservation` in `ai.ts`): additive compact
  `economy: { wallet, householdFood, workplaceStock, prices: { bread, meal,
  ale, vegetables, eggs, milk } }` block; prompt gains one economy guidance
  line (work to earn wages, buy affordable food, safety net exists). All
  existing AI directive actions still work; `eat` and `drink` now route through
  `consumeMeal`/`consumeDrink` (paid meal joy bonus included).
- **Memory**: first wage (`milestone`, importance 32), major clothes/furniture
  purchase (`milestone`, importance 24), paid meal memories unchanged, shared
  meal bonds still run through `recordSharedMealBond`. Bounded by existing
  memory capacity/decay and light enough to avoid event/memory spam.
- **Skills**: existing `createSocietySystem` practices role primary skills on
  working ticks; wages and production/harvest quality read those skills.
  Skill level-ups/stat counting are unchanged.
- **Human lifecycle**: births spawn wallet 0 and receive conserved parent
  gifts; children/teens get no wages (child benefit/allowance only); elders
  receive pension; job succession and roles unchanged; deaths distribute
  estates before entity destruction; household pantries are shared by married
  couples/families.
- **Society/emotions/needs**: meal/packed-lunch/dinner behavior and hunger
  restore values are unchanged; relief guarantees meals even at zero wallet.
  Paid meals add a tiny joy bonus; favorite-venue, social meal, relationship
  and memory behavior continue to work.
- **Offline** (`advanceOffline` → `advanceTownOffline` calls
  `advanceTownEconomyOffline`): capped at `OFFLINE_ECONOMY_MAX_DAYS = 3`.
  For up to 3 whole elapsed days, crops grow with deterministic weather and
  are partially harvested/planted (simplified farm labor 0.5 when farmers
  exist, otherwise fallback), workplaces run simplified production at
  `0.4 * workerCount` labor (same recipes/input/cash rules, no wages),
  households consume up to one pantry unit per resident/day (no relief, no
  stats), and no wages/taxes/prices/trade/events run. `TownEconomy.lastSettledDay`
  and `TownCrops.lastGrowthDay` are moved to the resume day so no backlog
  settlement burst occurs on resume. Money is conserved (only transfers inside
  production/harvest) and `TownStats` is unchanged. Deterministic and O(3 days).

---

## 8. Systems, settlement order, events and stats

### 8.1 System order (`createTownSystems` in `systems.ts`)

1. `createClockSystem`
2. `createEcologySystem`
3. `createHumanLifecycleSystem` (06:00 daily lifecycle; births call economy
   gift hook; deaths call estate hook)
4. `createSocietySystem` (skill practice/memory/relationships)
5. `createResidentSystem` (needs/emotions/AI/BT/movement; meal and errand
   economy hooks run inside brain actions)
6. **`createEconomySystem`** (new)
7. `createAnimalSystem`
8. `createVisitorSystem`

`createEconomySystem` each tick:
- ensures `TownEconomy`/`TownCrops` and resident `ResidentEconomy` components,
- if `clock.day > economy.lastSettledDay`, runs `settleTownDay` for the
  completed day with `nextDay = clock.day`,
- accrues work ticks for adult workers `working` at their `workplaceId` and
  flushes `ResidentMotion.economyWorkAcc` into persisted `workTicksToday` every
  20 ticks.

**Daily settlement order** (`settleTownDay`, deterministic):
1. Gather living residents, flush work accumulators, compute workplace labor
   and farm labor/skill from actual work ticks.
2. Grow/harvest/plant crops (weather at 09:00 of the settled day); harvested
   goods → market stock, farm wholesale credit.
3. Workplace production in sorted workplace order (inputs from own stock/market,
   outputs to stock/market; partial pauses safe), then move bakery bread surplus
   to market.
4. Shop restock from market above production reserve.
5. Adjust prices (±1 bounded), then external trade (exports first, imports
   limited by net budget/cash/value caps).
6. Pay wages (gross = base × attendance × skill; 15% tax withheld; private
   employer accounts with treasury shortfall subsidy; public roles from
   treasury), write milestone first-wage memory, reset `workTicksToday`.
7. Social transfers: elder pension, child benefit from treasury.
8. Parent allowance transfers.
9. Household provisioning fallback (bounded grocery top-up).
10. Business levy on private cash above float → treasury.
11. Treasury surplus rebate/dividends if treasury above target.
12. Commit resident economies, `TownEconomy`, `TownCrops`, update `TownStats`
    (moneySupply + flow deltas), emit bounded summary events.

(Code step order: crops → production → bakery surplus → shop restock → price
adjust/trade → wages → social transfers → allowances → provisioning → business
levy → dividends → commit/write/events.)

### 8.2 Events (bounded by shared 4/tick budget + cooldowns)

| kind | Trigger | Cooldown | Payload extras |
|---|---|---:|---|
| `wage` | daily settlement with ≥1 paid worker | 1200 | `{ day, workers, paid, tax, subsidies }` |
| `harvest` | daily settlement with harvests | 300 | `{ day, crops: {wheat,vegetables}, goods: {grain,vegetables} }` |
| `production` | daily settlement with output | 220 | `{ day, produced: Partial<Record<GoodId, number>> }` |
| `trade` | daily settlement with imports/exports | 400 | `{ day, imports, exports, importValue, exportValue }` |
| `purchase` | major clothes/furniture purchase (brain) | 240 | `{ residentId, residentName, placeId, item, spent }` |

All use `emitTownEvent` (`MAX_TOWN_EVENTS_PER_TICK = 4` per tick, per-kind cooldowns); existing
`meal`/`work`/`social`/`shelter`/etc. events are unchanged. Economy events run
at day boundary when residents are asleep, so they do not starve daytime
meal/work events.

### 8.3 Additive `TownStats` counters

| Field | Meaning |
|---|---|
| `moneySupply` | current town money: wallets + market + workplaces + treasury (excludes external balance) |
| `wagesPaid` | cumulative gross wages paid (including withheld tax) |
| `taxesCollected` | cumulative income tax + business levy to treasury |
| `subsidiesPaid` | cumulative treasury wage-shortfall subsidies to private employers |
| `reliefSpent` | cumulative treasury coins paid for safety-net relief meals |
| `purchases` | cumulative retail transactions (meal/drink/grocery/luxury items) |
| `retailSpent` | cumulative coins spent by residents at retail venues |
| `mealsHome` | meals eaten from household pantries |
| `mealsPurchased` | meals bought at tavern/bakery |
| `mealsRelief` | safety-net relief meals |
| `cropsHarvested` | crop units harvested from town fields |
| `goodsProduced` | goods units produced by workplace recipes (intermediates included) |
| `goodsConsumed` | meal/drink/ration units consumed by residents |
| `tradeImports` | goods units imported from external caravan |
| `tradeExports` | goods units exported to external caravan |

Existing counters (`meals`, `births`, `residentBirths`, etc.) are unchanged.
`updateTownStats` compares all new fields so economy-only patches persist.

---

## 9. Client contract (future town dashboard overlay / panels)

All new components are replicated with explicit policy (`replicated: true,
persist: true`):

- **World entity** (`kind === "world"`, global, visible with any AOI radius):
  - `TownEconomy { lastSettledDay, initialMoney, treasury, externalBalance,
    market: { cash, stock }, workplaces: { [id]: { cash, stock } }, households:
    { [homeId]: { stock } }, prices: Record<GoodId, number>, populationScale }`.
    Use `prices`, `market.stock`, `workplaces[id].stock`, `households[homeId].stock`
    and account balances for market/treasury/price panels; `externalBalance` for
    trade balance tooltip; `audit` conservation is derivable if needed.
  - `TownCrops { lastGrowthDay, plots: [{ id, x, y, crop, stage, growth, health }] }`.
    Draw a field overlay at tile `(x, y)` (floor tile coordinates, same grid as
    `map.tiles`): color by `crop` (`wheat` gold / `vegetables` green), show
    stage (`fallow` bare soil, `growing` progress ring/height from
    `growth/100`, `ripe` harvest marker), storm damage via `health/100`
    (e.g. dim/brown), tooltip with crop label (from `content.crops`), growth,
    health and plot id. Plots are 16 farmland tiles in the farmlands region
    near `farm-field`/`farmhouse`/`barn`.
- **Resident entities** (`kind === "resident"`):
  - `ResidentEconomy { wallet, workTicksToday, totalEarned, totalSpent }`:
    wallet badge/tooltip, daily work progress (`workTicksToday` vs shift),
    earnings/spending profile. Wallet is always non-negative integer coins.
- **Content payload additions** (join `content` event): `goods` (with English/
  Chinese labels, base price, target stock, food flag), `crops`, `recipes` per
  workplace, `privateWorkplaces`. Clients should tolerate missing fields from
  older servers and ignore unknown future fields/events.
- **Events**: existing `town-event` kinds plus `wage`, `harvest`, `production`,
  `trade`, `purchase` (use `kind`, display-ready `text`, and optional extras
  listed in §8.2). `town-event` budget/cooldowns unchanged.
- **Observer/trace compatibility**: trace samples add a compact `economy`
  summary (supply/accounts/wallets/prices/stocks/crops) and per-resident
  `wallet`; old observer clients ignore additive fields. `TOWN_TRACE_VERSION`
  remains 1 (additive schema).
- **Commands**: no new commands; visitors remain observers/participants
  (`move`/`say`). Residents are server-driven.

Suggested panels: top-bar economy HUD (money supply, avg/median wallet,
treasury, price index, conservation badge), market table (14 prices, stock,
reserve, import/export highlights), crops panel (stage counts, avg growth/
health, top ripe plots), household/reader panel (`ResidentEconomy` +
household pantry from `TownEconomy.households[homeId]`), map crop overlay, and
event feed filtering `wage`/`harvest`/`production`/`trade`/`purchase`.

---

## 10. Tests and lab tooling

### 10.1 Automated tests

- New `tests/town/economy.test.ts` (13 tests): initial wallets/accounts/prices/
  crops/conservation/determinism; wage payment only for actual work and skill
  scaling (no child/student wages); estate inheritance spouse→children→
  treasury and conserved birth gifts; parent allowance/child benefit/pension;
  home vs tavern/bakery meal flows, stock/cash/wallet/stat changes, relief
  safety net, ale drinks; grocery shopping basket, reserves, tailor luxury and
  broke-resident no-op; crop weather/season growth, storm health, skill yield,
  fallback, long-run bounds; production input→output, missing-input pause,
  skill scaling, raw producer market delivery; shop restock/production reserve,
  price bounds, bounded export/import trade and conservation; full settlement
  conservation/counters; snapshot restore mid-day economy/crops/production with
  deterministic continuation; identical fresh-run determinism; capped
  deterministic offline bounds with unchanged `TownStats`; 30-day small-town
  lab stability/performance/snapshot bounds.
- Existing town tests remain green. Final validation: full `pnpm test` **84
  files / 835 tests passed**; `pnpm exec vitest run tests/town
  tests/town-sim.test.ts` **15 files / 128 tests passed**; `pnpm typecheck` and
  `pnpm build` pass. Existing test adjustments (minimal, rationale):
  - `tests/town/perf.test.ts` first-full-state byte ceiling 350 KB → 380 KB
    (measured 354,983 B with the new replicated economy/crops components plus
    content economy metadata; snapshot/entity/aspect ceilings unchanged).
  - `tests/town/residents.test.ts` full-day live-tree test timeout 10 s → 20 s
    (added economy work-accrual/settlement work; avoids flakiness under full
    parallel suite load; isolated runtime well under 10 s).

### 10.2 Lab (`scripts/town-sim.ts`)

New summary/day/trace fields:
- `summary.economy`, `dayMetrics[].economy`, `traceSample.economy`
  (`TownEconomySummary`): `moneySupply`, `totalMoney`, `initialMoney`,
  `conserved`, `accounts { residents, market, workplaces, treasury, external }`,
  `wallets { total, avg, median, min, max, zero }`, `prices`,
  `priceIndex` (mean `price/basePrice` across goods), `stocks` (town total per
  good: market + workplaces), `householdsFood`, `crops { plots, growing, ripe,
  fallow, byCrop, avgGrowth, avgHealth }`.
- `TownResidentSample.wallet`; `TownStats` copy includes the 15 new flow
  counters.
- Invariants: `invalidEconomy` (bad/missing accounts, negative/non-integer
  cash/wallets, price out of bounds, negative stock, `moneySupply` mismatch or
  broken conservation) and `invalidCrops` (missing/count mismatch, bad tile/id/
  range/stage consistency, plot not on farmland tile). `invariants.ok` requires
  both zero.
- Human-readable `formatDayLine` includes an `economy[...]` block; `formatSummary`
  prints economy money/accounts, wallets stats, flows, prices, stocks and crops
  lines; invariant line includes `invalidEconomy`/`invalidCrops`.

### 10.3 Measured lab results

Default seed/config, Node 22, 20 tps, 50 residents + 100 wildlife + 60 domestic,
observer attached (`pnpm exec tsx scripts/town-sim.ts --days N --quiet`):

| Run | Lab ms/tick | Entities | Snapshot bytes | Needs (final avg hunger/thirst/energy/social/hygiene) | Notes |
|---|---:|---:|---:|---|---|
| Baseline 5d (pre-economy, task reference) | ~1.67 | ~259 | ~398 KB raw | healthy | before economy |
| **5-day** | **1.886** | 264 (50 res + 212 animals + world + observer) | **416,784 B** | 68.34 / 45.38 / 41.98 / 76.44 / 48.90 | economy active, invariants ok |
| **30-day** | **2.349** | 252 (66 res + 184 animals + world + observer) | **526,593 B** | 58.32 / 44.00 / 44.23 / 79.35 / 57.76 | population 66, roles staffed, invariants ok |

Reproduce with `pnpm exec tsx scripts/town-sim.ts --days 5 --quiet` and
`--days 30 --quiet` (default seed/config; timings vary by machine).

Key economy outcomes (5-day default lab):
- Money supply conserved exactly: `moneySupply 2682 + external 15 = initial
  2697`; accounts residents 1287 / market 247 / workplaces 669 / treasury 479;
  wallets avg 25.74, median 24.5, min 7, max 54, zero 0.
- Flows: `wagesPaid 1097`, `taxesCollected 1110`, `subsidiesPaid 84`,
  `reliefSpent 55`, `purchases 675`, `retailSpent 1298`; meals home 554 /
  purchased 91 / relief 55 out of `goodsConsumed 716` (~8% relief, no
  starvation); crops harvested 325 units across 16 active plots (all growing
  at end, avg growth 45.19 / health 98.13); goods produced 537; external trade
  imports 45 / exports 51 units.
- Prices bounded: price index 0.958; grain2 flour2 vegetables1 eggs1 milk1
  wool1 fish3 bread1 meal2 ale5 cloth5 clothes4 timber3 furniture10 (all
  inside base×[0.6,1.6]); stocks: grain5 flour10 vegetables4 eggs3 milk2 wool17
  fish0 bread8 meal19 ale4 cloth6 clothes6 timber6 furniture3
  householdsFood187.
- Needs/emotions healthy (hunger 68.34, social 76.44, joy 69.1, anger 19.1),
  population 50 with 7 marriages / 4 pregnancies, all worker roles staffed
  (`missingWorkerRoles=none`), all invariants (including `invalidEconomy`,
  `invalidCrops`) zero violations.
- Events bounded: 5× wage/harvest/production/trade, 2 purchase, plus existing
  meal/work/social/shelter/animal events (total 926 captures over 5 days).

Key economy outcomes (30-day default lab):
- Population 66 (50 adult, 13 elder, 3 teen), 22 births, 6 old-age deaths,
  26 marriages, no missing worker roles; needs healthy (hunger avg 58.32;
  joy 70.2; anger 49.4; fear 4.4); all invariants zero violations.
- Money conserved: `moneySupply 2542 + external 155 = initial 2697`;
  residents 1440 / market 311 / workplaces 582 / treasury 209; wallets avg
  21.82, median 13, min 1, zero 0. External trade balanced (imports 341 /
  exports 393 units across 30 days; net outflow bounded by 20 coins/day).
- Flows: wages 7915, taxes 5960, subsidies 1857, relief spent 918, purchases
  4046, retailSpent 7813; meals home 3450 / purchased 546 / relief 918 out of
  consumed 5002 (~18% relief: safety net supports aging/non-working households
  and stock-out moments; nobody starves); harvest 2142, produced 2869;
  price index 1.199, every price inside bounds; crops 16 plots (8 wheat /
  8 vegetables, all growing at end, avg growth 71.5 / health 100).

### 10.4 Performance and snapshot budget

- Per-tick overhead of `createEconomySystem` is small: resident component
  checks/work accrual with persisted writes batched every 20 ticks; meals and
  shopping are event-driven; daily settlement runs once per game day (`TOWN_TICKS_PER_DAY` ticks; 2400 at the default).
  Measured 5-day default lab **1.886 ms/tick** (baseline ~1.67; budget
  ~<3 ms/tick), 30-day default **2.349 ms/tick** (baseline ~2.3).
- Snapshot growth from economy components is bounded and compact: `TownCrops`
  16 plots (~1.5 KB), `TownEconomy` sparse stocks/accounts/prices (~4-6 KB),
  `ResidentEconomy` ~80-100 B/resident (~4-5 KB for 50 residents). Default 5d
  snapshot **416,784 B** raw vs ~398 KB baseline (+~19 KB); 30d **526,593 B**
  vs ~504 KB baseline (+~23 KB); no arrays grow with time; trade/resident
  counts bounded by existing caps.

---

## 11. Limitations and design notes

- Single town-wide reference price per good (with a +1 shop retail markup);
  no per-venue auctions/order book, no haggling. Prices move ±1/day between
  bounded min/max; smooth enough for a dashboard and deterministic.
- One shared household pantry keyed by `homeId`; no individual carried
  inventories or spoilage/quality degradation. Wallets are individual; families
  share food but not cash (except gifted/allowance/estate transfers).
- Safety-net relief is an in-kind ration (does not decrement market/venue
  stock, does not create money); `reliefSpent` counts only treasury→venue coin
  transfers when the treasury can pay. It guarantees no resident starves from
  poverty; `mealsRelief` remains a small share of meals in normal runs.
- Some treasury flows (public wages, pensions/child benefits, dividends) are
  accounted in the ledger/accounts and `wagesPaid`/`taxesCollected` where
  applicable; only flow categories listed in §8.3 have dedicated `TownStats`
  counters. `moneySupply` + account ledger always conserve exactly.
- External trade is daily, bounded per good/day and net money outflow; it is a
  stabilizing caravan, not a full trade simulation. Luxury prices (furniture/
  clothes/ale/cloth) can sit near bounds when supply exceeds low demand; that
  is harmless and bounded.
- Offline simplifies to ≤3 days of crops/simple production/pantry consumption
  and freezes wages, taxes, prices, trade, events and `TownStats` (consistent
  with frozen needs/human lifecycle); resume markers prevent backlog bursts.
- Existing town behavior (schedules, needs, emotions, AI directives, human
  lifecycle, animal evolution, memory/relationships/skills, weather shelter)
  is preserved. The only behavior tuning changes: shop errand chance 0.85
  (diligent 0.9), earlier errand-window start after early shifts, still ending
  before dinner (17:45) so evening social tests/behavior are unchanged; and
  smart venue selection toward shop/market when pantry food < 3.5×household size.
- Tests use deterministic direct helpers (`settleTownDay`,
  `advanceCropsDay`, `runProductionForWorkplace`, `consumeMeal`,
  `conductShopping`, `adjustPrices`, `restockShop`, `runExternalTrade`,
  `handleResidentEstate`, `handleResidentBirthEconomy`,
  `advanceTownEconomyOffline`, `auditTownMoney`) and small-town lab runs; no
  wall-clock/random dependencies.

---

## 12. Files changed and merge notes

New files:
- `games/town/economy.ts` — all economy content logic/settlement/helpers.
- `tests/town/economy.test.ts` — 13 economy tests.
- `docs/town-economy.md` — this document.

Modified files (write scope):
- `games/town/content.ts` — goods/crops/recipes/wages tables,
  `initialResidentWallet`, content payload additions.
- `games/town/components.ts` — `ResidentEconomy`, `TownEconomy`, `TownCrops`,
  `ResidentMotion.economyWorkAcc`, additive `TownStats` counters.
- `games/town/helpers.ts` — stats defaults/comparison, spawn `ResidentEconomy`,
  motion acc field, `ResidentPlan.economy`.
- `games/town/planner.ts` — founder wallet seeding.
- `games/town/index.ts` — world singleton economy/crops creation, exports.
- `games/town/systems.ts` — economy system wired into tick order.
- `games/town/brains.ts` — meal/drink/shopping hooks, smart errands, major
  purchase event/joy, shop chance 0.85/diligent 0.9, errand window earlier
  start (end 17:45 preserved before dinner).
- `games/town/human-system.ts` — birth gift and estate hooks.
- `games/town/offline.ts` — bounded offline economy hook.
- `games/town/ai.ts` — compact economy observation block + prompt note.
- `scripts/town-sim.ts` — economy summaries/day/trace fields, per-resident
  wallet, economy/crop invariants and formatters.
- `tests/town/perf.test.ts` — first full-state byte ceiling 350 KB → 380 KB
  (additive replicated economy/crops/content metadata; rationale above).
- `tests/town/residents.test.ts` — full-day live-tree test timeout 10 s → 20 s
  (parallel-suite load with economy work accrual; rationale above).
- `tests/town-sim.test.ts` — additive assertions for `summary.economy`,
  day/trace `economy` conservation/crops/priceIndex, per-resident `wallet`,
  and `invalidEconomy`/`invalidCrops` invariants.

Not touched (by instruction): `docs/town.md`, `docs/roadmap.md`,
`README.md`, `AGENTS.md`, `clients/town/index.html`, `docs/screenshots/`,
`src/**`, `sdk/**`, `scripts/generate-sdk.ts`, non-town tests/protocol docs,
`.env*`, `package.json`, `agents/**`, `scripts/town-autopilot.ts`, other games.

Merge notes for the parent (after the dashboard lane finishes):
1. Add the three new components (`ResidentEconomy`, `TownEconomy`,
   `TownCrops`) and additive `TownStats` fields to the `docs/town.md` component
   table; add `ResidentMotion.economyWorkAcc` to the transient list.
2. Update `docs/town.md` system order to include `createEconomySystem` between
   `createResidentSystem` and `createAnimalSystem`, and document the daily
   settlement order/wage/crop/production/trade/estate/offline behavior (or
   link to this document).
3. Add the new `town-event` kinds (`wage`, `harvest`, `production`, `trade`,
   `purchase`) to the events table; add stats fields, trace/lab economy metrics,
   `invalidEconomy`/`invalidCrops` invariants and snapshot/full-state wording
   (~+19 KB at 5d / +22 KB at 30d).
4. Add the client contract additions (economy/crops components, content
   metadata, crop overlay and panels) to the `docs/town.md` client-contract
   section, coordinating with the dashboard lane's UI additions.
5. Update `docs/town.md` limitations/roadmap prose (money/inventory/crops are
   now implemented), performance numbers/baseline, test counts (15 files / 128
   tests) and offline notes; link to `docs/town-economy.md`.
6. Update the root `AGENTS.md` docs list/roadmap entry only after review/commit
   as appropriate (this lane did not edit them).
