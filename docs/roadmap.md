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
      links/tables/fences checked); final `pnpm test` 921 / typecheck / build / sdk:check green (then 1026 tests across 102 files after 4.5–4.12, 6.3 island-town, locomotion gait, reference-gap and construction edge work; now 1054 tests across 103 files after 6.4 island-life and its regression fixes).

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
      `generateIslandTownMap`; ignores `SURVIVAL_MAP_SEED`), 33 components
      (reused `Villager` + `LifeAgent`/`LifeCreature`/`LifeShelter`/
      `LifeBonds`/`LifeEcology`; `ALL_COMPONENTS` stays 27) and
      `[...survivalSystems, lifeEcologySystem, lifeAnimalSystem,
      lifeAgentSystem]`; 50 deterministic safe interior islanders with needs
      decay/death (energy 0 adds exhaustion damage; cause-free `<name>倒下了`
      death text) and utility + bounded cached GOAP (`life-goap.ts`: 21
      actions incl `refuel_fire`, gather→craft→fish/hunt→cook→eat chains,
      campfire/shelter, warm/rest/socialize/heal, aligned +1 gather yields,
      `eat_raw` cost 20, `fireNearby`/low-fuel ≤600 refuel-or-relight before
      new fires, cook/warm walk to stale/out/low fires only when carrying wood
      and consume wood/relight only in proximity ≤2.4/≤2.0 (no remote refuel),
      reserved-node fallback, rotten-stack cleanup, reservations, failure
      penalties/action counters, 20–60 tick staggered thinking; cached per-map
      tide-safe tile nav grid + deterministic A* `findLifeTilePath`
      (8-neighbor, no corner cutting, bounded, snaps start/goal), transient
      `LifeMoveNavState` waypoint following/replanning in `moveTowardPoint`,
      progress-based stuck detection `advanceLifeMoveProgress`
      (`ISLAND_LIFE_MOVE_STUCK_TICKS=30`, reset on plan/action changes), and
      emergency food below `ISLAND_LIFE_EMERGENCY_EAT_HUNGER=30` (carried
      edible → immediate `["eat"]` override, else `chooseEmergencyFoodPlan`
      nearest raw `gather_berries`/`fish`/`hunt`→`eat` skipping long cook/fire
      chains and penalized actions));
      64×64 `LifeEcology` (30-tick moisture/weather/season, local grass growth
      with neighbor seed sources + soil seed-bank sprouts, slow fish regrowth,
      grazing/fishing/harvest depletion, neighbor-gated/seed-bank-fallback
      slow tree/berry_bush/herb recovery resetting `respawnAtTick` 0, slow
      stone scree recovery from per-cell/adjacent `rockFrac` substrate cadence
      80 starting step 80, finite iron/driftwood, no timer respawns, persisted
      cumulative counters in `LifeEcology.stats`); `LifeCreature`
      rabbit/boar/wolf food web (fractional energy/water persisted to 3
      decimals, area-scaled initial animals + 4 founder wolves 2m/2f, shared
      exact shore-target geometry `lifeWaterAccessTarget` (within 1.5 static
      water, stop 0.45), grazing/drinking/fleeing/hunting/predation, tuned
      maturity 220/380/650 + cooldowns 360/620/1100 + density/food-limited
      rabbit/boar reproduction (above 60% of caps births require rising local
      grass toward ~87 and a deterministic fertility roll down to 0.08; caps
      110/55/8 remain safety rails; 2–20d rabbits 97–107 / boars 34–53, wolves
      8 by 20d), starvation/dehydration/old-age deaths, hunt yields raw_meat 2/3, births
      as events, no magic spawn; main island only/islet static); social
      `speech`/`life-event` (birth/death/hunt/predation/build/shelter/craft/
      cook/share; `byName` on action events, predation `byName:"狼"`, stable
      `by` ids, metadata-preserving food sharing preserving counts/spoil/
      durability, dead knowledge fields removed), `LifeBonds` ≤12
      familiarity/trust/talks, deterministic Chinese contextual dialogue;
      legacy daily ecology/wildlife/wolf cycle + timer respawns + `enemiesSystem`
      skipped; content `scenario`/`life`; snapshot `gameState` `{scenario,seed,
      mapSize,npcCount,worldScale,isletSeed,isletWidth,isletHeight}` fail-fast;
      offline freezes islanders/animals/ecology/NPC inventory spoil/recovery
      while base clock/crops/campfires/player spoil/progression advance (no
      events); WeakMap runtime rebuilt on restore while persisted
      `LifeEcology.stats` counters survive (restored worlds deterministic
      relative to each other, continuation may differ slightly);
      `getIslandLifeStats` read-only; caveats: no corpse on death, legacy
      player `fish` doesn't consume `LifeEcology.fish`, 2-day zero deaths not
      immortality (5/10/20-day default probes all 50/50 survivors, 0 NPC deaths;
      prior 10/20-day 47/50 with 3 starvation deaths were movement-trap deaths
      fixed by A*+stuck detection+emergency eat; stone saturates ~96 by day 10;
      20d action failures socialize 129/cook 128/rest 13/fish 10/hunt 10/
      gather_berries 6/gather_wood 5/gather_stone 4/eat_berries 3/warm_up 2/
      warm_up_shelter 1, drink/craft/build 0); web client `岛民 N · 庇护所 N ·
      篝火 N` life HUD chip + `LifeAgent`/`LifeCreature` hover needs/goal/action
      + speech log/bubbles + Chinese `life-event` formatting with localized
      death cause incl missing labels (exhaustion/food/boar/injury/oldAge/
      unknown) and preferring `p.byName` over resolving `by` (island-town HUD
      preserved); observer unchanged via survival trace schema
      (`meta.gameId: "survival-island-life"`); `pnpm sim:island-life` lab
      (default 2 days: 2400 ticks, ~0.56 ms/tick, 50/50 survivors, 0 deaths,
      action totals eats 415/drinks 250/cooks 96/fish 28/hunts 46/crafts 30/
      builds 6/shelters 6/gathers 375/warms 18/rests 221/refuels 1, action
      failures socialize 16/gather_berries 1/gather_stone 1/cook 3, 164 talks,
      12 shares, 270 bond entries/135 pairs, animals rabbit 104/boar 34/wolf 6
      (births 101/29/2, deaths 37/19/0, predation 10, grazes 39220,
      animalDrinks 279), grass 99497.8/fish 89036.1/moisture 91.39, 61
      depleted/94 berry+86 tree recovered, 6 campfires (6 lit)/6 shelters, 623
      entities; 5d 50/50 animals 107/52/8 refuels 26; 10d 50/50 animals
      104/53/8 refuels 59; 20d 50/50 animals 97/52/8, refuels 120, campfires 7
      (2 lit), recovered berry 1188/tree 247/stone 91, remaining tree 418/
      driftwood 61/stone 95/berry 108/iron 48/herb 80; 5d/10d/20d all 0 NPC
      deaths; `--record` survival trace; exit 0/1/2); 28 tests in
      `tests/survival/island-life.test.ts` (survival suite 24 files / 288
      tests; full suite 103 files / 1054 tests; incl nav/stuck/emergency/
      proximity regressions, 10-day viability asserting day5/day10 starvation
      0 and survivors ≥48/≥47, actual 50); docs `docs/island-life.md`.

## Execution order

1. Phase 1.1–1.5 (animal evolution core + lab) — then dashboard/observer (1.8)
2. Phase 1.6–1.7 (human lifecycle, memory/learning/relationships)
3. Phase 2.1–2.5 (economy, interiors, visitor interaction, hazards, LLM depth)
4. Phase 3.1–3.6 (observability, RBAC, persistence, sharding, LOD, protocol)
5. Phase 4.1–4.4 (town interactive client, MCP/bot, polish, Godot sync)
6. Phase 6.1–6.4 (survival content) interleaved when independent
7. Final audit: full test/typecheck/build/sdk check, docs/screenshots refresh, long-run
   default lab and soak run, release notes.
