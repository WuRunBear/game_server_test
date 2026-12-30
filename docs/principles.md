# World principles and handoff

Read this first for *why* the project makes the choices it does. Concrete
contracts live in `docs/design.md` (kernel), `docs/protocol.md` (wire),
`docs/town.md` and `docs/survival-validation.md` (validation worlds).

## What we are building

An independent, continuously running, saveable and restorable virtual world
server that humans and AI can share. Clients (browsers, Godot, MCP agents,
scripts) submit intents over a versioned protocol; the server owns time,
state, validation and consequences. Rendering is always a client concern.

Two validation worlds exercise different parts of the goal:

- **Survival Island** (`games/survival/`) proves the persistent world loop:
  gathering/crafting/building, needs, weather/tides, closed-loop vegetation
  ecology, migrations, disease, quests/factions, offline catch-up.
- **Town** (`games/town/`) proves a living society: 50 residents with needs,
  preferences, emotions, memory, relationships, skills, human lifecycles and
  genetics; wildlife and domestic animals with diploid genomes, predation,
  forage carrying capacity, economy, housing/interiors, visitor interaction,
  seasons/hazards/illness/security and optional external model controllers.

## Durable requirements

1. **The world runs without clients.** All participants may disconnect; the
   simulation keeps advancing and restoring a snapshot catches up offline.
2. **Humans and AI are controllers under the same rules.** A human client, a
   behavior tree, a scripted bot and an external model all submit intents.
   Swapping the controller must not change action cost, validation,
   interruption or consequences. Controllers decide *what* to try; the server
   decides *what happens* at execution time.
3. **Capabilities are composed from components.** Entities gain abilities by
   components and state, not by species/role names. Decisions compare feasible
   actions against current needs, goals and environment.
4. **Producers, consumers and decomposers form loops.** Matter has sources and
   destinations; energy enters and dissipates. Closed systems (money, goods,
   biomass in survival) must conserve what the rules say they conserve.
5. **Imbalance and extinction are legitimate outcomes.** Do not add hidden
   restocks, beneficial spawns or scripted rescue to make numbers look nice.
   If a population dies out, first verify the causal chain; if the rules are
   consistent, record the history. Species/factions/settlements are content;
   natural laws and infrastructure are the long-term assets.
6. **Complexity should emerge from interaction.** Prefer simple local rules
   (movement, costs, resources, perception) whose interactions can produce
   competition, cooperation, migration, scarcity and recovery over hard-coded
   scripts for a desired story.
7. **Precision follows consequences.** Add detail only where it changes a
   decision or outcome (for example, money is conserved to the coin; resident
   actions are clipped to walkable tiles and opening hours). Where an
   aggregate is sufficient today (for example, town forage pools), say so in
   the limitations rather than faking precision.
8. **The world should be observable and explainable.** Every meaningful change
   should be traceable through components/events/stats, simulation traces or
   tests: who acted, what changed, why, and what would differ under a
   controlled change.

## Repository rules derived from these principles

- **Code-first TypeScript, kernel stays game-agnostic.** No JSON content DSL,
  editor metadata or registries of game nouns. `src/core`, `src/protocol`,
  `src/server`, `src/persistence`, `src/game` must not learn gameplay concepts;
  game rules live under `games/<name>/`. New abstractions need a consumer.
- **The server is authoritative and transport-neutral.** `WorldServer` exchanges
  frames with `ClientConnection`s; gateways/tickers are adapters. Clients send
  commands, never trusted positions or free-form mutations. Slow clients are
  bounded by backpressure rather than memory growth.
- **Visibility is explicit.** AOI filtering, global entities, owner-only
  components and read-only observer sessions are kernel contracts. Private
  records never leave the owner's view; observers never create, own or modify
  world entities and leave snapshots unchanged.
- **Replicated/persisted values are plain JSON.** Components declare
  `replicated`/`persist` policy; transient inputs are `persist: false`.
  Determinism uses fixed `dtMs`, world tick, stable iteration/tie-break order
  and seeded randomness; wall-clock time is reserved for operational concerns
  (AI HTTP timers, token budgets, offline catch-up bounds).
- **Time is configurable, not hard-coded.** Town scales every per-tick rate and
  duration through `townRate`/`townTicks` and `TOWN_TICKS_PER_DAY`
  (`2400` fast labs by default; `1728000` at `TICK_RATE=20` gives 1 game
  second = 1 real second, 24 real hours per day). New timed rules must scale
  and carry time-scale parity tests.
- **Persistence is fail-fast.** A corrupt, legacy-version or mismatched
  snapshot throws; loading never silently replaces it with a fresh world.
  Backups are rotated on save; incompatible state changes bump the version and
  do not carry legacy compatibility code unless explicitly requested.
  Offline catch-up is capped and closed-form.
- **State and secrets stay safe.** Tokens are hashed in accounts, never logged
  or committed; `.env` is local. Ops admin routes require `ADMIN_TOKEN`.
- **Docs drift is a bug.** Protocol, persistence or gameplay contract changes
  update the relevant doc in the same commit. The wire protocol version and SDK
  are single-sourced through `src/protocol/manifest.ts` + `scripts/generate-sdk.ts`.
- **Commit working increments.** Run the relevant tests/typecheck/build/SDK
  check, commit and push to `rewrite` with a clear message.

## How to validate a change

Prefer causal checks over vibe checks:

1. **Same entity, one capability changed.** Does the set of legal actions and
   the execution result change together? Can a direct command bypass the
   missing capability?
2. **Different entities, same capability.** In equivalent conditions, can both
   participate in the same process? If outcomes differ, point to the specific
   body state, target attribute, environment or decision difference.
3. **Same actor, swapped controller (human / tree / AI).** Given the same
   authorization and intent, costs, failure reasons and persistent
   consequences must match. Late or stale external decisions must not override
   accepted state.
4. **One condition changed, controls kept.** Compare same seed/initial state
   with a single rule disabled or input altered; record the first divergence,
   then check whether effects persist, decay or converge on restart. Allow
   natural recovery or stable difference; inspect for double-consumption,
   matter creation or lost history.
5. **Online vs offline/restored.** Save, restore, advance offline and compare
   with uninterrupted execution where the rules promise equivalence; at
   minimum verify determinism, conservation invariants and no double rewards.
6. **Observer/passive clients.** A read-only observer connection must not
   change snapshot bytes, entity ids, ownership, visitor counts or events
   delivered to players.
7. **Frontend-only changes.** Syntax-check the inline script, exercise the real
   server in a headless browser, check console errors and capture a screenshot
   for UI changes. Source transforms are display-only; hit-testing and
   authoritative state remain server-derived.

## Known gaps (as of the current implementation)

These are deliberate reference points for the next iterations, not hidden
assumptions:

- **Ecology granularity in Town.** Local ecology now runs on 64×64 root cells
  (soil water/nutrients/litter/fungi/depth) with one rooted plant patch per
  tile (240 deterministic wake slots/day), local grazing/competition, visitor
  harvest, decomposition nutrient loop, neighbour-only reseeding, local hazard/
  crop coupling and `TownExposure` wet/air/drowning. Limits: patch per tile
  rather than individual blades/trees/fungi; no wildfire ash/erosion/sediment
  transport; animal remains are not yet returned to the litter ledger; crop/
  forage soil effects are cell-resolution; resident needs/emotions and animal
  movement still run per-tick (see `docs/town-ecology.md`).
- **Actions in Town.** Visitor interactions and resident actions are resolved
  at command/tick time rather than as timed tasks whose preconditions are
  re-validated at completion. Residents do have activity durations, cooldowns
  and interruptible paths.
- **Independent clocks.** Town systems iterate active entities on the fixed
  tick; there is no per-entity wake queue for feeding/growth/metabolism beyond
  decision intervals and replication cadence (`replicateEveryTicks`). This is
  fine at 50 residents + 160 animals and tested for scale, but a future
  thousand-agent town would benefit from event scheduling.
- **Town time-scale restore rule.** A snapshot must be restored with the same
  `TOWN_TICKS_PER_DAY`; snapshots store absolute ticks, not the scale value.
- **External model control.** Town AI runs inside the server process against
  an OpenAI-compatible endpoint with budgets/circuit breaker; external
  controllers can alternatively use the authenticated `control` channel
  (`controller` role / `CONTROLLER_TOKEN`, attach/poll/decide plans via
  `ResidentDirective`/`ResidentAIPlan`; `docs/town-control.md`). Leases are
  runtime-only and not persisted; MCP agents and autopilot still cover
  survival/town visitors, not controller leases.
- **Persistence.** File/SQLite stores are single-process with atomic writes,
  backups and fail-fast validation, but no multi-writer lock or historical
  multi-version migration suite; storage is not a distributed database.

## Handoff checklist for a new session

1. Read `AGENTS.md`, `docs/design.md` (sections relevant to your change),
   `docs/town.md` or `docs/survival-validation.md`, and this file.
2. Check `git status -sb`, `git log -5 --oneline`, running demo processes and
   `.env` keys without printing secret values.
3. Pick the smallest end-to-end slice that advances a durable requirement.
   State the causal change you expect; if adding a test, name the control.
4. Keep kernel/game boundaries, update docs/roadmap, run focused tests then the
   full suite/typecheck/build/sdk check when the tree is settled.
5. Commit and push working increments to `rewrite`; leave the demo server in a
   known state (if it was restarted, verify join, clock and bandwidth).
