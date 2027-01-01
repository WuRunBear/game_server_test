# Roadmap — from living town to a persistent virtual world

Status legend: `[x]` done and verified; `[~]` in progress; `[ ]` not started.
Every item follows the same gate: implementation + tests + docs + full
`pnpm test` / `pnpm typecheck` / `pnpm build` / (protocol changes: `pnpm sdk:gen`)
+ client smoke test when the wire contract changes + commit/push to `rewrite`.
Live demo artifacts (data, processes, keys) never enter git.

Branch: `rewrite` (product branch). Snapshot `rewrite-73dccb7` is preserved.

## Phase 0 — Baseline (complete)

- [x] Kernel: fixed-tick deterministic world, entities/components, spatial hash, AOI replication, events, sessions
- [x] Persistence: snapshots, file/SQLite stores, backups, offline catch-up, accounts/auth
- [x] Protocol v2 + generated TS/Godot/C# SDKs, MCP agent, autopilot, ops HTTP server
- [x] Survival Island validation game (ecology, base building, multi-region travel, traces, observer)
- [x] Town validation game (128×128 rich region map, 50 residents, 160 animals, preferences, emotions,
      behavior trees, external AI hook, headless lab, live dashboard, headless-Chrome verification)
- [x] `.env` auto-loading for local configuration (`.env.example` committed, `.env` gitignored)

## Phase 1 — Biology: multi-generation evolution & carrying capacity

- [x] **1.1 Animal genome** — diploid 9-locus genome (`speed`, `fearfulness`, `sociability`,
      `metabolism`, `foraging`, `fertility`, `longevity`, `size`, `coat`) with generation,
      lineage, parent ids, birth tick; deterministic founder genomes; phenotype helpers.
- [x] **1.2 Animal lifecycle** — sex, aging (juvenile/adult/elder), maturity, courtship/mating,
      pregnancy with persisted paternal genome, litter birth, mutation (`TOWN_MUTATION_RATE`),
      old-age/starvation/predation deaths; daily magical restock removed.
- [x] **1.3 Carrying capacity** — persisted `TownForage` biomass pools per biome (9 forage
      biomes on the 17-tile map), weather-scaled regrowth, grazing/hunting/pet-feeding paths,
      satiety links to survival and fertility; 30-day run keeps all 11 species alive with caps.
- [x] **1.4 Resident temperament genome** — heritable diploid 5-locus temperament affecting
      emotional sensitivity, preferences, friend count and need decay; persisted and replicated
      (human births are 1.6).
- [x] **1.5 Evolution lab** — `town-sim` metrics for generations, phenotype means, births/deaths
      by cause, forage; 30-day run shows selection shift + controlled selection test; snapshot
      mid-pregnancy; determinism; ~1.4–1.7 ms/tick default. AI client sends Go endpoint headers
      and `TOWN_AI_REASONING_EFFORT`.
- [x] **1.6 Human lifecycle** — deterministic sex/age founders, aging child→teen→adult→elder,
      courtship/marriage, pregnancy with persisted father genome, named newborn `rNN` residents
      with inherited temperament + mutation, old-age death with family/home cleanup and
      home/job succession; 5d stays 50, 30d 66 pop (22 births/6 deaths), 60d 45 pop (41/46
      births/deaths, gen 0–2), all worker roles staffed, invariants clean. Doc:
      `docs/town-human-lifecycle.md`; live dashboard lifecycle/family/society panel + events + dynamic roster
      (`clients/town`, 19/19 CDP checks, 0 errors, screenshot `docs/screenshots/town-lifecycle.png`).
- [x] **1.7 Memory, learning & relationships** — bounded `ResidentMemory` (24, consolidation/
      forgetting, emotion bias), `ResidentRelationships` (24 edges familiarity/trust/affection/
      conflict, dynamic friends/close/rivals, decay/grief, encounter appraisal), `ResidentSkills`
      (12 role skills, practice/diminishing returns/teaching/skill-aware work & succession);
      AI/offline integration; 30d lab: 1.5k memories, 973 edges, 213 friends, 143 close, 4 rivals,
      avg skill 39, 105 friendships/40 conflicts; doc `docs/town-memory-relationships.md`.
      Dashboard UI: resident memory/relationship/skill sections, roster sort/indicators,
      society cards/meters/skill grid/trend, 关系网 map overlay, relationship events (44/44 CDP
      checks, screenshot `docs/screenshots/town-society.png`); observer lifecycle/society charts
      (37/37 checks, `town-observer.png`).
- [x] **1.8 Evolution observability** — dashboard animal detail (generation, genome/phenotypes,
      lineage, lifecycle/pregnancy), resident temperament genome, evolution/ecology panel with
      forge sparklines + richness overlay, birth/death events; observer supports town traces
      (map/regions/POIs/resident markers + charts, live-follow; survival regression preserved).

## Phase 2 — Town gameplay loop

- [x] **2.1 Economy** — `ResidentEconomy`/`TownEconomy`/`TownCrops` with strict money conservation
      (wallets/market/workplaces/treasury/external), attendance+skill wages, taxes/subsidies/
      pensions/benefits/estates, shared household pantries (home vs purchased vs relief meals),
      14 goods, 16 weather/season crop plots, 7 workplace production chains, stock/prices +
      bounded caravan trade, 15 stats counters/events, AI/memory/offline hooks, lab metrics;
      5d/30d labs healthy (64→66 pop, money conserved, all invariants 0); doc `docs/town-economy.md`;
      observer economy panels/cards/9 linked charts + price/stock table (41/41 CDP checks, 0 errors);
      dashboard resident wallet/pantry/stock detail, crop overlay filter, economy panel + 2 trend
      sparklines + economy events (99/99 CDP checks, screenshot `town-economy.png`).
- [x] **2.2 Interiors & housing** — `TownInteriors` for 33 buildings/interior layouts/access
      hours/capacities/services; visitor `enter`/`exit` validation/events (`VisitorIndoor`);
      resident occupancy + service gating; 18 homes tiers 4/6/8, furniture (beds/tables/decor),
      conserved upgrades/cleaning/repairs, comfort effects on rest/hygiene/joy; lifecycle
      capacity/inheritance + AI/offline integration; 30d: avg comfort 85.5, 21 upgrades,
      75 furniture, invariants 0, 848 tests pass; dashboard inside-view/detail/housing panel
      (84/84 CDP checks, `town-interiors.png`), observer interiors panel + 6 charts (54/54),
      `docs/town.md` merged (`docs/town-interiors-housing.md`).
- [x] **2.3 Player–resident interaction** — `VisitorProfile` wallet (30 coins from
      external, conserved with visitor wallets)/inventory/standing; `talk` deterministic
      contextual Chinese dialogue + memory/emotion/bonds (≤8/resident); `trade` buy/sell/gift at
      venues (conserved, reserve rules); 7-template daily `quest` board (3 offers, max 3 active,
      progress from talk/trade/gift/enter, giver→treasury rewards); 7 visitor stats, scoped
      events, offline bond decay; dashboard interaction UI (`town-interaction.png`) + docs
      `docs/town-interaction.md`.
- [x] **2.4 Seasons, weather extremes & hazards** — 32-day 4-season year + temperature bands;
      `TownHazards` deterministic heatwave/drought/coldsnap/flood (1–3d, severity) stressing
      crops/forage/market + needs/emotions/shelter; `ResidentHealth`/`TownHealth` illness
      transmission/incubation/recovery/immunity + clinic treatment (conserved fee, doctor care,
      rare illness death via lifecycle); `TownSecurity` incidents (theft/dispute/accident/
      predator sighting), guard prevention/resolution, patrols; 10 counters, `town-hazard`/
      `town-season` + health/security events/memories/AI/offline; lab 30d: 2 hazards/6d,
      14 illnesses/11 recoveries/5 clinic visits, 3 incidents resolved, conserved, invariants 0;
      dashboard UI (65/65 fixture + 33/33 regression checks, `town-hazards.png`), observer
      environment/health/security panel + 6 charts (`town-observer-hazards.png`, 98 assertions),
      docs `docs/town-hazards.md` + merged `docs/town.md`.
- [x] **2.5 Deeper LLM integration** — admin-only `ai` command (`status|assign|unassign|
      pause|resume|set|reload`, RBAC admin + audit, no secrets), programmatic runtime control,
      enriched bounded observations (season/hazard/health/security/memories/bonds/home/economy/
      venue/clinic), multi-step `ResidentAIPlan` (≤4 steps, validation/skip/transient),
      usage tokens + daily global/per-resident budgets + skip-sleeping + circuit breaker
      (exponential cooldown), `scripts/town-ai-smoke.ts` / `pnpm ai:smoke`; live real-key
      verification (50 req/34 ok, plans captured, breaker recover, 0 leaks); `docs/town-llm.md`.

- [x] **2.6 Time-scale decoupling (follow-up)** — configurable `TOWN_TICKS_PER_DAY` (default 2400 fast-lab; `1728000` at `TICK_RATE=20` = 20 Hz smooth + 1:1 real time, 24 h days); all per-tick rates/durations scaled (`townRate`/`townTicks`), precision-safe accumulators/quantities, client reads `content.ticksPerDay`; parity tests at scale 10/720 (`tests/town/time-scale.test.ts`, 13 tests).

## Phase 3 — Kernel, persistence & scale

- [x] **3.1 Observability & audit** — per-system tick timing, slow-tick/query traces, metrics
      endpoint, audit log for admin/account/security actions (`TickMetrics`, `AuditLog`,
      `/metrics` timing series, `GET /admin/audit`, `SLOW_TICK_*`).
- [x] **3.2 RBAC** — roles (`player`/`observer`/`admin`; custom roles no implicit perms),
      account authenticator returns roles, observer commands rejected with `forbidden`,
      admin account tokens accepted on ops routes (when `ADMIN_TOKEN` configured),
      audit-logged; manifest/SDK error code `forbidden`.
- [x] **3.3 Incremental/async persistence** — single-flight background saves with coalescing,
      atomic temp+fsync+rename swap + backup rotation, async gzip container (~6× smaller),
      snapshot v2 migrations (`v1→v2` framework), crash-recovery tests (full snapshots, not
      per-entity deltas — documented).
- [x] **3.4 Multi-process / sharding** — `ShardSupervisor`/`scripts/serve-shards.ts` (partitioned
      `WORLDS`, restart/backoff, graceful shutdown), `ShardRouter` path→shard WS proxy, cross-world
      transfer with one-time hashed TTL ticket (`hello.transferTicket`, `transfer` event, close
      `4002`), `POST /admin/transfer`, source cleanup/rollback, in-process + real 2-worker tests.
- [x] **3.5 LOD & scale** — generic `ActivityGrid` sector LOD (`src/core/lod.ts`), survival LOD +
      scale up to 8 (~10k entities, p50 3.22 ms with LOD), `scripts/soak-test.ts`
      (`bench:scale`/`soak:test`/`chaos:test`), 10k-entity benchmark/soak/chaos-recovery runs,
      fast vitest coverage; docs design/survival-validation updated.
- [x] **3.6 Protocol & bandwidth** — opt-in binary WebSocket codec (hello `encoding:"binary"`,
      strict bounded decoder, TS SDK support, 58–84% full / 43–77% delta byte savings),
      per-session bandwidth metrics + `bench:bandwidth`, hot runtime config reload
      (`/admin/config/reload`, SIGHUP, atomic validation, audit).

## Phase 4 — Clients & participants

- [x] **4.1 Town interactive web gameplay** — visitor HUD/panel (wallet/standing/inventory/quests),
      enter/exit + interior view, resident talk topics + bond + inline dialogue, trade/gift
      dialogs (venue-aware prices/stock/failure reasons), quest board (accept/progress/
      turn-in/abandon), indoor interaction bar, modal focus/Esc/a11y/mobile; live CDP verified
      with real market/tavern/trade/gift/quest/turn-in flows (no JS errors), legacy fallback;
      screenshot `docs/screenshots/town-interaction.png`. Visitor construction/planting is not
      included (town farmland/crops are managed by farmer NPCs; visitors interact through
      trade, gifts, quests and buildings).
- [x] **4.2 MCP + autopilot town support** — town-aware `world_status`/`world_map` (17-tile
      ASCII, windows, region/POI summary)/`world_content` (resident summary)/`world_observe`/
      `world_command`; `pnpm agent:town` BFS visitor bot with chat, places/regions, JSON summary
      and live/MCP smoke runs.
- [x] **4.3 Mobile & accessibility polish** — all three clients: landmarks/ARIA/live regions, skip links,
      keyboard flows/focus restoration, contrast AA audit (0 failures across 1,300+ nodes),
      reduced-motion/high-contrast modes, 44px touch targets, 320/390/768 no overflow; verified
      36/36 CDP checks, 0 JS errors; `docs/accessibility.md`.
- [x] **4.4 Godot verification client** — generated GDScript SDK synced (`forbidden`, sharding
      `transferTicket`, binary/encoding constants); Godot 4.8 headless import + live WebSocket
      smoke (`welcome` protocol 2, 122 entities, `move ok=true`); no feature investment.

- [x] **4.5 Live read-only observer & display interpolation** — additive v2 `hello.observer`
      + optional `hello.camera` creates a no-entity, read-only session (`roles: ["observer"]`,
      commands forbidden, snapshot byte-identical, `SessionInfo.observer` lets games skip
      spawning); town dashboard `只读观察` button (visitor panel/interior/chat/movement hidden
      or disabled) plus display-only one-tick actor interpolation and updated protocol/SDK/
      principles docs. Kernel + town tests in `tests/observer-mode.test.ts`; headless Chrome
      smoke verified observer → disconnect → player flow with 0 JS errors.

- [x] **4.6 Timed action adjudication** — shared `TownWork` component +
      `games/town/work.ts`: visitor `work` command (`forage`/`fish`/`cancel`)
      with start without reservation, completion revalidation, movement/cancel/
      offline interrupts, deterministic same-tick ordering, inventory capacity
      checks, persistence/restore, `work` events and dashboard progress/cancel/
      last-result UI; 7 tests in `tests/town/work.test.ts`, headless Chrome
      smoke 0 JS errors; `docs/town-work.md`.

- [x] **4.7 Local ecology, hydrology & exposure** — `TownEcology`
      (64×64 root cells: soil water/nutrients/litter/fungi/depth + one rooted
      patch per tile, 240 deterministic wake slots/day), local animal grazing
      with root reserve, visitor harvest, decomposition/nutrient ledger,
      neighbour-only reseeding/extinction, local hazard stress, crop soil/
      residue coupling, `TownExposure` wet/air/drowning across residents/
      visitors/animals with speed penalties, compact `ecology` command + client
      `生态` overlay/probe, lab `forage.ecology` + `invalidEcology`; tests in
      `tests/town/ecology.test.ts` and `hydrology.test.ts`; docs
      `docs/town-ecology.md`.
- [x] **4.8 Deterministic wake-slot clocks (ecology)** — rooted patches and
      soil cells wake once/day via pure `(seed, id, tick)` slots with no timer
      arrays; restart/offline determinism and wake-slice size tested; resident
      needs/emotions and AI timers deliberately remain per-tick (documented).
      External controller channel remains in `docs/gap-plan.md` D2/D3.

- [x] **4.9 External per-resident controller channel** — new `controller` RBAC
      role + `GameDefinition.controllerCommands` allowlist and
      `CONTROLLER_TOKEN` auth composition; town `control` command
      (`attach`/`poll`/`decide`/`release`/`status`) with one controller per
      resident, offer deadlines, stale/expired/invalid rejection, validated
      single-action/plan decisions through `applyAiDecision`/`applyAiPlan`,
      observation snapshots, release-on-disconnect back to BT, runtime-only
      leases; `scripts/town-controller.ts` (`pnpm town:controller`); tests in
      `tests/town/control.test.ts`; docs `docs/town-control.md`.

- [x] **4.10 Town daily history, replayable event stream & pixel-art observer** —
      generic `DailyHistoryArchive` (`src/server/daily-history.ts`) + `WorldServer`
      `onGameEvent` tap; town `TownHistoryRecorder`/`captureTownHistorySample`/
      `buildTownHistoryEvent` (`games/town/history.ts`) writing
      `<TOWN_HISTORY_DIR>/<worldId>/index.json` + `day-NNNN/{day.json,trace.jsonl}`
      (meta + samples + categorized `event` lines, day rollover/close/resume/
      retention/corrupt-index rebuild, `TOWN_HISTORY*` env in single/multi-world);
      lab traces add individual `animals` positions; observer server
      `GET /api/history?path=<dir>`; observer `?history=` day selector + live
      follow/auto day-switch + `事件流` panel (filters, click-to-jump, auto-scroll)
      + band event ticks; town map replaced with top-down pixel art (terrain
      atlas, roofed buildings with windows/doors/signs/night lights, procedural
      resident/visitor/animal sprites, POI props, day/night tint, rain streaks,
      hover tooltips/filters for all groups); the live town dashboard
      (`clients/town/index.html`) uses the same pixel-art terrain, buildings
      and resident/visitor/animal sprites with existing hover/select/overlay
      behavior preserved; tests `tests/town-history.test.ts`
      + `tests/observer-server.test.ts`; docs `docs/evolution-trace.md` §Town
      daily history directories + `docs/town.md` §Daily history;
      screenshot `docs/screenshots/town-history-observer.png`.

- [x] **4.11 Emergent animal foraging & shared base behaviors** — finite
      local `TownEcology.plantBiomass` patch consumption (`grazeLocalPatch`),
      depletion/ratio-improvement-triggered relocation with failed-search
      backoff, shared six base behaviors (`rest/forage/move/flee/pursue/social`)
      mapped onto existing wire labels, per-species `SPECIES_FORAGE_DEFS`
      params/bouts, heritable foraging strategy derived from existing genome
      loci (no schema/locus changes), wild free-roaming vs domestic home range,
      livestock pasture preference with forage fallback, short realtime bouts,
      multi-day balance/perf/relocation tests (`tests/town/foraging-emergence.test.ts`);
      dashboard hover/detail shows base behavior, gait and walk/run speeds;
      docs `docs/town.md` §locomotion/shared base behaviors, `docs/town-ecology.md`.

- [x] **4.12 NPC need-driven house construction** — persisted+replicated
      `TownConstruction` singleton + `CONSTRUCTION_DEFS.house` (5×4 grass/meadow
      footprint, tier-1 capacity 4 home, timber 3/laborCoins 20/laborRequired
      `townTicks(60)`, max 2 builders, `New Home N`/`新居 N` from 19); daily
      07:00 demand evaluation (overcrowded, headroom ≤6, or density >3
      residents per home; max 1 site/day, concurrent sites 1), deterministic
      reachable site placement near spawn/plaza (≤24 trials) with
      tile/zone/pathfinder/forage-capacity updates, conserved treasury → market
      (3 × timber market price) + carpentry funding with density-only external
      timber import and upgrade timber-kit holdback, carpenters-first builder
      assignment + BT `build-site` branch (activity `building`, goal `build`,
      outdoor site, 07:00–19:00 progress, pause outside window/no builders),
      completion tier-aware deterministic subset household move/pantry split
      (nuclear5 one-parent+children split, single-parent+4 sibling cohort,
      orphan cohorts allowed, spouse/courtship pair preservation, first ranked
      home never bypassed to non-overcrowded)/dynamic home interiors
      (`homes.ts`), dynamic-home AI/preferences support, active construction
      sites excluded from non-builder brain destination candidates while
      builders route only via the dedicated `build-site` branch, `mapDelta`
      start/complete broadcasts recorded as history/trace event lines with
      recorder meta-map rebuild + incremental dashboard updates
      (camera/selection preserved, `施工中` site rendering), `town-event`
      `construction`/`housing` move events, `construction` history category,
      offline freeze/restore map sync; 16 tests in
      `tests/town/construction.test.ts` (full suite 101 files / 1014 tests,
      typecheck/build/sdk:check green; default 50-resident 20-day probe: 3
      completed houses `home-19..21`, 21 homes, pop 61, conserved money); docs
      `docs/town-construction.md`.

## Phase 5 — Operations & release

- [x] **5.1 Production deployment** — hardened `docker-compose.prod.yml` (read-only, town +
      survival profile, loopback ops, optional `.env`), Caddy automatic TLS + nginx WS configs,
      CI Docker build/smoke job, GHCR release workflow, deployment docs.
- [x] **5.2 Docs & screenshots** — README, AGENTS.md, docs/* (design, protocol, sdk, deployment,
      accessibility, survival-validation, island-town, island-life, evolution-trace, town + 8 companion deep-dives,
      agent-mcp, autopilot, roadmap), `.env.example`, screenshots (survival-preview, evolution
      observer, town dashboard/lifecycle/society/economy/interiors/interaction/hazards + town
      observer society/economy/interiors/hazards) synced and validated (`git diff --check`,
      links/tables/fences checked); final `pnpm test` 921 / typecheck / build / sdk:check green (then 1026 tests across 102 files after 4.5–4.12, 6.3 island-town, locomotion gait, reference-gap and construction edge work; now 1082 tests across 103 files after 6.4 island-life, its regression fixes, 6.5 stages/settlements slice, 6.6 village facilities/shared economy/farming slice and its facility ownership/restore fixes).

## Phase 6 — Survival Island depth

- [x] **6.1 Quests, achievements & factions** — code-first quest chains (`quest` command,
      5 quests), 12 achievements, 2 factions with reputation + daily supply perk; persisted
      per participant, offline-aware, events (`quest*`, `achievement`, `reputation`, `faction`).
- [x] **6.2 Living ecology depth** — weather modifiers on vegetation (`Ecology.weather`),
      scarcity-driven bounded herd migration between island/islet (`migration` events),
      deterministic wildlife disease outbreaks (`disease` events, immunity, birth suppression),
      exact online/offline parity, additive trace/day metrics; 60-day labs measured.
- [x] **6.3 Island-town scenario** — `SURVIVAL_SCENARIO=island-town` opt-in survival
      scenario (default unchanged): generated 128×128 `希望岛` island (`SURVIVAL_TOWN_SEED`
      `0x70a175`, `SURVIVAL_TOWN_MAP_SIZE` 64..192, `SURVIVAL_TOWN_NPC_COUNT` 2..400,
      fail-fast invalid env), game id `survival-island-town`, view radius 192; 300
      deterministic villagers (30 gatherers, 15 builders, 255 settlers) spawning/placing
      sites only on non-tide-floodable grass/forest/rock (sand/beach excluded) with
      tide-floodable/unsafe movement rejected and idle/homing/wander movement at stride 2
      (10 Hz doubled step; task-bound gatherers/builders per tick) plus scenario-only
      `Villager`/`Settlement`/`ConstructionSite` components (30 total; `ALL_COMPONENTS`
      stays 27) and `WeakMap` runtime rebuilt after restore (restored worlds deterministic
      relative to each other; continuation may differ slightly from an uninterrupted run);
      gatherers harvest wood/stone
      into settlement stock (3:1 split, depletion/respawn), builders construct 42 target
      buildings (5 campfires/30 shelters/3 storehouses/4 workshops; max 2 sites, max 4
      builders/site, workshop +1 bonus every 4th tick, atomic material deduction,
      deterministic site placement), settlers converge to golden-angle town rings;
      events `settlement-founded`/`construction-started`/`construction-completed`;
      additive content `scenario`/`buildings` on join; scenario snapshot `gameState`
      `{scenario, seed, mapSize, npcCount, worldScale, isletSeed, isletWidth, isletHeight}`
      config mismatch fails fast (islet/portal scale env persisted; main map ignores
      `SURVIVAL_MAP_SEED`) and offline catch-up freezes village/construction while
      base survival evolves; `pnpm sim:island-town` lab (default 2 days completes at tick
      1900, ~0.27 ms/tick, 407 resources, 851 entities; `--record` survival trace,
      failures exit 1 and emit no `tracePath`; `--npc-count` 2..400); web-client
      villager/construction/building rendering + authoritative-`Settlement` HUD chip
      (campfires, active sites, `scenario.npcCount`, partial-role `视野内` marker) +
      localized events; 300 villagers at `VIEW_RADIUS=192` ≈180 KB join state /
      ~0.4–0.6 MB/s peak per active client; observer `聚落` group/rows/labels; 12 tests in
      `tests/survival/island-town.test.ts`
      (survival suite 23 files/260 tests; full suite 102 files/1026 tests);
      docs `docs/island-town.md`.
- [x] **6.4 Island-life living-island vertical slice** — `SURVIVAL_SCENARIO=island-life`
      opt-in scenario (default survival and island-town unchanged; island-town
      remains the prior 300-NPC fixed-script construction lab): game id
      `survival-island-life`, view radius 192, deterministic 128×128 `希望岛`
      (`SURVIVAL_LIFE_SEED` default `0x1f1fe`=127486, `SURVIVAL_LIFE_MAP_SIZE`
      64..192 default 128, `SURVIVAL_LIFE_NPC_COUNT` 2..200 default 50,
      validated even when disabled; `generateIslandLifeMap` reuses
      `generateIslandTownMap`; ignores `SURVIVAL_MAP_SEED`), 50 deterministic
      safe interior islanders with needs decay/death (energy 0 adds exhaustion
      damage; cause-free `<name>倒下了` death text), local 64×64 `LifeEcology`
      (30-tick moisture/weather/season, neighbor seed sources + soil seed-bank
      sprouts, slow fish regrowth, neighbor-gated/seed-bank plant recovery,
      stone scree `rockFrac` cadence 80, finite iron/driftwood, no timer
      respawns, persisted `LifeEcology.stats`), `LifeCreature` rabbit/boar/wolf
      food web (fractional needs, shared shore water geometry
      `lifeWaterAccessTarget`, density/food-limited births, predation, no
      magic spawn), cached tide-safe tile A* `findLifeTilePath` +
      `LifeMoveNavState` + progress stuck detection
      `advanceLifeMoveProgress` (`ISLAND_LIFE_MOVE_STUCK_TICKS=30`) and
      emergency food below hunger 30 (`ISLAND_LIFE_EMERGENCY_EAT_HUNGER=30`),
      bounded cached GOAP (`life-goap.ts`; 22 actions at this slice, extended
      to 30 by 6.6, incl `refuel_fire` and stage-gated `leisure`; aligned +1
      gather yields, `eat_raw` cost 20, low-fuel ≤600 refuel/relight preferred
      over new fires, proximity-only ≤2.4/≤2.0 wood refuel/relight,
      reserved-node fallback, rotten cleanup, failure penalties, 20–60 tick
      staggered thinking), `LifeBonds` ≤12,
      deterministic Chinese dialogue, metadata-preserving food sharing, legacy
      daily ecology/wildlife/wolf cycle + timer respawns + `enemiesSystem`
      skipped, content `scenario`/`life`, snapshot `gameState` fail-fast,
      offline freeze, WeakMap runtime rebuild. Extended by 6.5 and 6.6 below
      (at that point 34 components = 27 base + 7 scenario; 22 GOAP actions;
      38 tests; current component/GOAP/test counts and default metrics/totals
      live in 6.6).
- [x] **6.5 Island-life stages & settlements slice** — adds `LifeStage =
      survival|camp|village|town` and persisted+replicated `LifeSettlements`
      world singleton (cadence 10; `{settlements: LifeSettlement[], nextId}`;
      `LifeSettlement = { id, x, y, stage, members, campfires, litCampfires,
      shelters, shelterCapacity, tools, foodUnits, stableTicks, foundedTick,
      stageSinceTick }`) plus persisted/replicated `LifeAgent.settlementId:
      string|null` + `stage`; 34 scenario components at this slice (7 scenario;
      extended to 35/8 by 6.6; default `ALL_COMPONENTS` stays 27; island-town
      30), systems add
      `lifeSettlementSystem` (order `lifeEcologySystem`, `lifeAnimalSystem`,
      `lifeSettlementSystem`, `lifeAgentSystem`). Every 30 ticks deterministic
      aggregation clusters campfires/shelters (LINK=12, MERGE=15); every
      disconnected structure cluster creates a settlement even with 0 nearby
      members; matches saved ids by runtime structure-id overlap then center
      fallback MATCH_RADIUS=16 (split keeps old id on best-overlap cluster/new
      id on others; merge keeps min numeric id and emits `settlement` phase
      `merged` with `absorbedId`; nextId monotonic); retains prior
      zero-structure settlements as regressing candidates and dissolves only at
      survival + zero structures (emits `settlement` phase `dissolved`,
      increments persisted `settlementDissolved`, `transitions` includes
      `dissolved`); assigns living `default`-space NPCs nearest candidate
      within JOIN=26, otherwise existing membership only within STAY_RADIUS=38
      and not farther than strictly closer candidate, else unaffiliated
      `survival` (bounded unaffiliated expected at this slice: day10 7; 6.6 probes updated);
      talk recruitment uses non-mutating `lifeSettlementRecruitEligible`
      (within JOIN, target nearest, no stealing, survival members need target
      ≥2 units closer) with actual membership resolved next cadence. Metrics:
      tools/food sets, `foodDays = foodUnits/(members*2)`, criticalNeeds (<20
      hunger/thirst/warmth, <35 health), 0.1-rounded averages. Pure stage
      evaluation thresholds: camp members≥3, structures≥1, minLitCampfires 0,
      minStableTicks≥90; village members≥8, structures≥2, campfires≥1,
      litCampfires≥1, shelters≥1, shelterCapacity≥ceil(members*0.5), tools≥2,
      foodDays≥0.1, stableTicks≥210; town members≥15, structures≥3,
      campfires≥2, litCampfires≥1, shelters≥3, shelterCapacity≥members, tools≥4,
      foodDays≥0.2, stableTicks≥360; common stable needs hunger/thirst≥45
      warmth≥40 health≥70 criticalNeeds=0; one stage per evaluation,
      `stableTicks` persists/resets on stage change, regression hysteresis
      camp180/village240/town300 under crisis/loss plus structures<=0 all
      settled stages and litCampfires<1 for village/town (runtime
      `settlementRegressTicks` transient); events `settlement` phases
      `founded|merged|dissolved` (`merged` adds `absorbedId`; `dissolved` has
      `{kind,phase,settlementId,x,y,members,text}`), `stage
      {kind,phase:"advanced"|"regressed",settlementId,fromStage,toStage,
      members,x,y,text}`, `leisure {kind,entityId,name,x,y,text}`; content
      `scenario.stages` adds order/labels/thresholds/regressTicks and goals
      `leisure`/actions `relaxing`/`healing`. Stage-gated utility/GOAP:
      survival socialize only social<35 or safe share/help, shelter
      cold/rain/storm/warmth<55 (no homestead bonus), no leisure; camp
      moderated socialize, shelter+fire coverage around settlement center
      (`lifeSettlementCampfireTarget` survival0/camp1/village+town2,
      `lifeSettlementLitCampfireTarget` survival0/camp/village/town1;
      own-settlement fires preferred for projection/refuel), no leisure;
      village/town full socialize + `leisure` (`canLeisure`; live action
      `relaxing`, 30 ticks at preferred own-settlement lit fire/shelter,
      fallback bounded STAY_RADIUS=38, social+30/energy+10, cooldown
      420+jitter, sparse `leisure` event); stage-aware dialogue + communal
      sharing; camp+ build ring 2.6..5.5 using
      `LIFE_SETTLEMENT_CENTER_CLEAR_RADIUS=2.5`; 22 GOAP actions / 8 goals at
      this slice (30/12 after 6.6; facility/storage/farm fields, thresholds
      and tests live in 6.6). Snapshot restore strictly validates every `LifeSettlements` field
      (finite/nonnegative ints, unique `settlement-<N>` ids, lit<=campfires,
      nextId>=1 & >max suffix, finite x/y) and every `LifeAgent.settlementId`
      (existing/null) and stage enum consistent with settlement stage
      (unaffiliated survival), recomputes restored metrics from actual
      agents/inventories, resets regression hysteresis; offline freezes them (0
      events). Web client: `LifeSettlements`-backed HUD (`阶段：<primary stage> ·
      岛民 N · 庇护所 N · 篝火 N` with counts totaled across settlements,
      `聚落 N` when multiple, highest-stage primary, per-settlement title with
      id/stage/members/shelters/capacity/campfires/lit/tools/food, fallback
      `岛民 N · 庇护所 N · 篝火 N`), inspector stage + settlement id/`野外` and
      labels `leisure` 休闲/`relaxing` 放松/`healing` 治疗, Chinese
      `settlement`/`stage`/`leisure` event labels; server sends Chinese text for
      founded/merged/dissolved (client fallbacks cover dissolved/absorbedId); observer unchanged (trace schema unchanged; settlements/
      stages/events not traced). Headless lab: `leisures`,
      `actionTotals.leisure`, `settlements {count,totalMembers,unaffiliated,
      byStage,transitions{...dissolved},list}`; **at this 6.5 slice** default probes (50 islanders) were:
      2d 3 settlements (1 camp, 2 village; 50/0 members/unaff; transitions
      3/0/5/0/0), 1 leisure, 1 refuel, 10/10 lit fires, 8 shelters, max dist
      29.31, 50/50 survivors, ~0.54–0.58 ms/tick, 637 entities; 5d 3 settlements
      (1 camp, 1 village, 1 town; 49/1; 3/0/8/2/0), 43 refuels, 73 leisure,
      5/10 lit fires, 12 shelters, animals 107/49/8, max dist 30.25; 10d 3
      settlements (1 camp, 1 village, 1 town; 43/7; 3/0/11/5/0), 99 refuels, 245
      leisure, 5/10 lit fires, 16 shelters, animals 103/53/8, max dist 32.64;
      20d 4 settlements (1 survival, 2 village, 1 town; 50/0; 4/0/16/9/0), 229
      refuels, 733 leisure, 6/12 lit fires, 21 shelters, animals 103/52/8, max
      dist 22.88, 50/50 survivors, 0 NPC deaths; day20 `survival` settlement
      retains 4 fires/3 shelters with 0 spatial members by design; transitions
      regressed 9 / dissolved 0. Those 6.5 probe numbers/stages are superseded
      by 6.6 below (current: 2d 3 camp, 5d 1 camp/1 village/1 town, 10d 1
      survival/2 town (3 settlements), 20d 1 camp/2 village/1 town (4
      settlements)). Thresholds are slice tuning, not full town content; future stages/buildings/life remain; main island only, no corpse,
      legacy player fish remains uncoupled. Tests: `tests/survival/
      island-life.test.ts` 38 tests in six groups (stages/settlement group adds
      pure thresholds/hysteresis incl lit/zero-structure, stage-gated utility/
      GOAP/leisure/dialogue, clustering/membership/advance/dissolve with
      dissolved event, min-id merge with absorbedId + split, STAY_RADIUS
      bounding, talk recruitment eligibility deferred to cadence,
      zero-structure regression/dissolve, corrupt snapshot fail-fast, snapshot
      restore/offline freeze; 10-day viability also checks
      settlements/leisure); at this slice survival suite 24 files / 298 tests;
      full suite 103 files / 1064 tests (`vitest list`; full parallel run can
      show unrelated town/animals timeout 1063/1064, targeted stable); now 56
      tests / 316 survival / 1082 full after 6.6 and its facility ownership/
      restore fixes; docs `docs/island-life.md`, `docs/survival-validation.md`,
      `README.md`, `AGENTS.md`, `docs/evolution-trace.md`,
      `docs/deployment.md`.

- [x] **6.6 Island-life village facilities, shared economy & farming slice** —
      adds persisted+replicated `LifeStorage` (cadence 8; `{capacity: 60,
      stock: {berry, raw_fish, raw_meat, cooked_fish, cooked_meat, wood,
      stone}}`, exact key order, total ≤ capacity, stored stock never spoils,
      withdraw creates fresh spoil metadata, counts conserved) on kind
      `storehouse`; island-life components 35 = 27 base + 8 scenario
      (`ISLAND_LIFE_COMPONENTS` 8; `ALL_COMPONENTS` stays 27; island-town 30).
      Camp+ one `storehouse` per settlement (`LIFE_STOREHOUSE_COST {wood:6,
      stone:2}`, work 90, cap 60), village/town one `workshop`
      (`LIFE_WORKSHOP_COST {wood:6,stone:3}`, work 100, transform-only; own
      workshop speeds NPC tool craft 30→20 ticks) and berry crops (target
      `max(1, ceil(members/6))`, deterministic safe ring 2.6..10; crops belong
      only to strictly nearest settlement center within
      `LIFE_SETTLEMENT_CROP_RADIUS = 20`, ties unowned; plant gathers 1 berry
      from the nearest remaining berry_bush when one exists (else uses a
      carried berry), then consumes 1 berry for `crop {growth:0,ready:false}`;
      harvest yields `CROP_BERRY_YIELD = 2` and resets `{growth:0,ready:false}`
      keeping the entity; base `cropsSystem` grows it). Facility ownership is
      strict own-settlement cluster sets (campfires/shelters/storehouses/
      workshops) rebuilt deterministically on restore/pre-cadence from
      four-kind clusters + nearest persisted ids; metrics/storage handlers/
      craft bonus/crops are own-only (multiple own storehouses nearest-first;
      neighbor facilities/crops/storehouses never usable); handlers recheck
      ownership+stage at start/completion; facility builds superseded by an
      existing/reserved facility return `superseded` (replan penalty, no
      `actionFailures` telemetry). Camp+ storage actions within 2.2: deposit
      surplus keeping personal reserves (food 1, wood 2, stone 2; 6 ticks),
      withdraw wood/stone 1 unit (4 ticks), eat best stored food
      (`eat_from_storage`, 8 ticks, priority cooked_meat > cooked_fish >
      raw_meat > raw_fish > berry); no deposit/withdraw/eat-from-storage
      events. GOAP grows to 30 actions / 12 goals (+ `build_storehouse`,
      `build_workshop`, `eat_from_storage`, `withdraw_wood`, `withdraw_stone`,
      `deposit_surplus`, `plant_crop`, `harvest_crop`; goals
      `build_storehouse`, `build_workshop`, `farm`, `stockpile`; material caps
      wood 9 / stone 5; workshop preconditions 6 wood + 3 stone; per-settlement
      `${settlementId}:${kind}` facility reservations; workshop vs farm
      utility competes through deterministic per-agent `workPreference` +
      optional `settlementCrops` context and zero-crop farm urgency +4;
      emergency plan adds `eat_from_storage` and `harvest_crop`→`eat_berries`).
      Content `life.goals` adds codes, `life.actions` adds
      `farming`/`storing`, `life.buildings` adds storehouse/workshop defs
      (workshop cost `{wood:6,stone:3}`). `LifeSettlement` adds `storehouses,
      storageCapacity, storageFood, storageWood, storageStone, workshops,
      crops`; clustering anchors include storehouse/workshop (crops owned only
      by strict nearest center within radius 20, not anchors); `structures =
      campfires + shelters + storehouses + workshops`; `foodUnits = carried
      food + storageFood`; stage thresholds add `minStorehouses` (camp 0,
      village 1, town 1) and `minWorkshops` (camp 0, village 0, town 1);
      regression adds village storehouses<1, town storehouses<1||workshops<1,
      zero structures = all four kinds, camp `members<1` (empty camps regress;
      surviving resident + structures stays camp); lit/fire thresholds
      unchanged. Stage gates: survival no facility/farm/stockpile/storage;
      camp storehouse/stockpile/storage; village/town workshop/farm/full
      social/leisure. Events: build storehouse/workshop `{kind:"build",
      buildingKind:"storehouse"|"workshop", entityId,name,by,byName,x,y,text}`,
      plant `{kind:"plant", entityId:cropEid,item:"berry",...}`, harvest
      `{kind:"harvest", entityId:cropEid, item:"berry", count:2,...}`.
      Telemetry adds `actionTotals.deposit/withdraw/eat_from_storage/plant/
      harvest/build_storehouse/build_workshop`, `storage {storehouses,
      capacity,total,food,wood,stone,deposits,withdrawals,depositedUnits,
      withdrawnUnits}`, `cropPlanted`/`cropHarvested` (cumulative),
      `cropsPlanted`/`cropsReady` (live), `structures.storehouses/workshops`;
      snapshot validation strict for new settlement fields/invariants
      (storehouses==0 ⇒ capacity/total 0, storehouses>0 ⇒ capacity>0, total ≤
      capacity), every storehouse must have valid positive-capacity
      `LifeStorage` and `LifeStorage` on non-storehouse (e.g. villager)
      rejected (capacity positive integer, exact stock keys/unknown rejected,
      nonneg ints, total ≤ capacity); restore reconciles world-derived
      settlement aggregates (`campfires/lit/shelters/shelterCapacity/
      storehouses/storage*/workshops/crops/foodUnits`) from actual entities/
      agents/storage/crops via deterministic four-kind clusters + nearest
      persisted ids (clusters spanning multiple persisted settlements partition
      structures by nearest old center so pending-merge snapshots merge
      normally on the next cadence; stale/tampered aggregates overwritten;
      stable `id,x,y,stage,members,stableTicks,foundedTick,stageSinceTick,tools`
      remain saved; runtime needs/tools/food recomputed; cross-settlement
      ownership isolated); center fallback skips only when all four structure
      counts sum to 0, so facility-only restored settlements keep their ids;
      build completion rechecks target-site own-center ownership;
      offline freezes storage/settlements/planting-harvesting while base
      `Crop` growth still advances (caveat); runtime rebuild reconciles
      ownership/metrics and resets facility reservations/regression window.
      Web client: HUD chip shows
      `阶段：… · 岛民 N · 庇护所 N · [仓库 N · 工坊 N · 农田 N ·] 篝火 N`
      (facility counts only when new fields present, totals across
      settlements, `聚落 N` prefix, title per settlement with warehouse
      capacity/food/wood/stone/workshops/crops; old shape fallback), storehouse
      hover `LifeStorage` details + canvas sub-label `库存 total/capacity` (stock
      total/capacity), new labels `build_storehouse` 建造仓库/`build_workshop`
      建造工坊/`farm` 农耕/`stockpile` 囤货/`farming` 农耕/`storing` 收纳 and
      `plant` 种植/`harvest` 收获 event labels/fallbacks + `build`
      `buildingKind` (`仓库`/`工坊`) formatting; client does not display
      building costs (content workshop cost updates automatically) and no
      client schema contract change; observer unchanged (schema same; new
      fields/events not traced; storehouse/workshop/crop reuse existing kinds).
      Headless lab adds storage/crop/actionTotals keys; default probes (50
      islanders, this probe run 0.549/0.609/0.623/0.612 ms/tick for 2/5/10/20d):
      2d 3 camps, 50/0 members/unaffiliated, 1 storehouse/0 workshops, storage
      total 0/deposits 0/withdrawals 0/eat 0, 0 crops, 0 leisure, 1 refuel, 10
      campfires (10 lit)/5 shelters, 635 entities, transitions 3/0/3/0/0; 5d
      1 camp/1 village/1 town, 49/1, 3 storehouses/2 workshops, deposits
      5/withdrawals 10/eat 1, storage total 1 (stone 1), crops live 6/ready 4
      (plant 6/harvest 5), 1 leisure, 53 refuels, 10 campfires (6 lit)/8
      shelters, transitions 3/0/8/2/0, 662 entities; 10d 1 survival/2 town, 48/2,
      3 storehouses/3 workshops, deposits 17/withdrawals 20/eat 3, storage
      total 15 (wood 13/stone 2), live crops 8/ready 7 (plant 8/harvest 27), 28
      leisure, 85 refuels, 10 campfires (3 lit)/13 shelters, transitions
      3/0/10/4/0, 669 entities; 20d 1 camp/2 village/1 town, 50/0, 4
      storehouses/4 workshops, deposits 59/withdrawals 43/eat 29, storage total
      24 (food 5/wood 15/stone 4), live crops 17/ready 17 (plant 17/harvest 83),
      267 leisure, 204 refuels, 12 campfires (6 lit)/18 shelters, transitions
      4/0/16/8/0, 685 entities; all 50/50 survivors 0 NPC deaths; day10
      `survival` settlement has 0 members/4 fires/2 shelters/1 storehouse/1
      workshop by design and recovers to camp 5 by day20; storage food is 0 at
      2/5/10d and 5 at 20d (eaten; stockpile keeps food reserve 1); facility
      gates plus preference split produce all three settled stages by day 5;
      rabbits 104–107 / boars 42–53 food-limited, wolves 8 by day 5, stone 95
      day10/92 day20; thresholds slice tuning not full town content. Tests: 11
      slice tests plus later facility ownership/restore/tuning tests
      (20-day progression in group 5; group 7 has facility ownership/restore/
      isolation tests incl pending-merge restore) in
      `tests/survival/island-life.test.ts` (56 tests / 7 groups: 4 + 1 + 4 +
      7 + 13 + 10 + 17; survival suite 24 files / 316 tests; full suite 103
      files / 1082 tests per `vitest list`; full parallel run passed 1082/1082); docs
      `docs/island-life.md`, `docs/survival-validation.md`, `README.md`,
      `AGENTS.md`, `docs/evolution-trace.md`, `docs/deployment.md`.

## Execution order

1. Phase 1.1–1.5 (animal evolution core + lab) — then dashboard/observer (1.8)
2. Phase 1.6–1.7 (human lifecycle, memory/learning/relationships)
3. Phase 2.1–2.5 (economy, interiors, visitor interaction, hazards, LLM depth)
4. Phase 3.1–3.6 (observability, RBAC, persistence, sharding, LOD, protocol)
5. Phase 4.1–4.4 (town interactive client, MCP/bot, polish, Godot sync)
6. Phase 6.1–6.6 (survival content) interleaved when independent
7. Final audit: full test/typecheck/build/sdk check, docs/screenshots refresh, long-run
   default lab and soak run, release notes.
