# Reference-gap implementation plan

Status legend: `[x]` done and verified; `[~]` in progress; `[ ]` not started.

This backlog records the concrete strengths identified in the external Rust
prototype (read-only observer, client interpolation and principle docs were
absorbed in `defbb1e`) and how they are being implemented in *this* TypeScript
codebase. The prototype branch is no longer a reference; these are native
requirements now.

## A. Timed action adjudication

Goal: actions that occupy game time and contend for shared resources are
started with a lightweight precondition check, **do not reserve resources or
grant benefits at start**, and are re-validated and settled at their completion
tick. Moving, cancelling, danger or invalid targets interrupt them without
partial rewards. Simultaneous completions resolve in a stable deterministic
order. Players and server-driven actors use the same executor.

- [x] A1. `TownWork` component (working task, `lastAction`, counters) persisted
      and replicated, with time-scale-aware durations and interruption codes.
- [x] A2. Shared begin/progress/execute helpers in `games/town/work.ts` and new
      visitor physical actions `forage` / `fish` (later tied to local ecology)
      through a `work` command (`start` / `cancel`); no resource is locked at
      start, completion re-checks range, target stock, inventory capacity and
      safety; completion yields goods and consumes local resources.
- [x] A3. Movement / danger / indoor / cancelled / offline interruptions; stable
      ordering for same-tick contention; persist/resume mid-action; no double
      reward after restore or offline advance.
- [x] A4. Town dashboard shows active work progress + cancel + last result;
      events/log entries use Chinese labels; docs in `docs/town-work.md`
      (headless Chrome smoke: start → complete → inventory → cancel, 0 errors).
- [x] A5. Tests: no reservation, contention, interruption, deterministic order,
      persistence/restart, time-scale parity (durations via `townTicks`),
      offline cancel; headless smoke passed.

## B. Local ecology and environment

Goal: replace the nine biome-wide forage pools with local, conserved stocks.

- [ ] B1. Persisted `TownEcology` model on a 64×64 root-cell grid over the
      128×128 town (2×2 tiles per cell): soil water, nutrients, litter,
      decomposer biomass, standing-water depth, and one rooted plant patch per
      cell with biomass/phenology derived from map biome + local conditions.
      Keep the existing `TownForage` summary component/client overlay rebuilt
      from local stocks for compatibility and lab metrics.
- [ ] B2. Individual patch growth and grazing: animals choose and eat from
      rooted patches near them (competing when several graze the same patch),
      plant growth is limited by local water/nutrients/sunlight/season/space,
      depleted patches regrow only from surviving biomass/seed source; daily
      hazard/weather stress applies locally.
- [ ] B3. Decomposers and nutrient loop: dead plant tissue and animal remains
      become local litter; fungi decompose litter into soil nutrients (with
      temperature/moisture control); `lint`/`litter` conservation invariants
      across growth, grazing, death, decomposition, rain/evaporation/runoff.
      No hidden restock; allow local/global extinction.
- [ ] B4. Hydrology/exposure: local standing-water depth from water proximity,
      wetland, rain and flood hazard; shallow water slows/wets actors, deep
      water drains breath and can drown (shared by residents, visitors and
      animals; offline-safe). HUD/tooltip probe shows local soil/depth/plant
      state; optional compact ecology payload or client overlay.
- [ ] B5. Crop/forest/yard integration: crop growth reads local soil water and
      nutrients; harvest/planting moves residues; fire hazard/locality (if
      introduced) converts burnt biomass to ash/litter conservatively.
- [ ] B6. Tests: initial state, local regrowth parity vs old pool tuning,
      grazing competition, decomposition/nutrient conservation, drought/flood
      effects, extinction/no-restock, snapshots/offline, invariants, perf and
      state-size bounds, client smoke.

## C. Independent per-entity clocks

Goal: natural processes and ongoing tasks are driven by their own due times
rather than scanning every entity every tick.

- [ ] C1. Deterministic due-event scheduling for rooted patches, decomposers,
      animals' digestion/feeding decisions and timed work; wake times are
      persisted or derivable from absolute tick + stable id, survive restart,
      and do not depend on entity/array iteration order.
- [ ] C2. Tick system uses due buckets for B work without changing observable
      behavior; document which operational loops remain per-tick (resident
      needs/emotions, AI timers) and why.
- [ ] C3. Tests: order-independence, wake-time exactness, restore/offline
      determinism, CPU/perf comparison at 50 residents + 160 animals and
      synthetic larger rooted-patch counts.

## D. External resident controller and single-writer lock

- [x] D1. Single-writer world-directory lock for the file store/entrypoint:
      exclusive lock file with pid/host/token/timestamp, stale-lock recovery for
      dead local pids, clear failure for live concurrent writers, release on
      graceful shutdown, cross-process + entrypoint tests and docs
      (`src/persistence/world-lock.ts`, `tests/world-lock.test.ts`, `src/main.ts`).
- [ ] D2. External per-resident controller channel: authenticated controller
      sessions separate from visitors/observers, one controller per resident,
      lease/claim/release handoff, offer/decide (or intent submission) with
      tick deadlines, stale/duplicate decision rejection, no tick blocking, and
      accepted plans persisted through the same `ResidentAIPlan`/directive path
      as the in-server model service; example client + tests + docs.
- [ ] D3. Controller-agent example/runbook and audit/redaction verification.

## Verification gate per item

Focused tests + affected client smoke; after each batch run
`pnpm typecheck`, `pnpm build`, `pnpm sdk:check` for protocol/SDK changes and
the full `pnpm test`; update docs/town/roadmap/AGENTS where contracts change;
commit and push working increments to `rewrite`.
