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

- [x] B1. Persisted `TownEcology` model on a 64×64 root-cell grid over the
      128×128 town (2×2 tiles per cell): soil water, nutrients, litter,
      decomposer biomass, standing-water depth, and one rooted plant patch per
      tile (biomass/capacity derived from map biome + local conditions).
      `TownForage` remains the replicated summary/client overlay rebuilt from
      local stocks for compatibility and lab metrics.
- [x] B2. Individual patch growth and grazing: animals eat from the nearest
      live rooted patches in a 5×5 neighbourhood (root reserve 0.08), competing
      naturally; growth is limited by local water/nutrients/season/weather/
      hazard; empty patches establish only from a living neighbour (no
      hidden restock); local hazard stress applies via `applyEcologyHazardDay`.
- [x] B3. Decomposers and nutrient loop: dead plant tissue/senescence and
      grazing dung enter local litter; fungi decompose litter into soil
      nutrients with temperature/moisture activity; nutrient ledger conserved
      in tests (25% dung return / 75% respiration documented); local extinction
      without neighbours verified. Animal remains are not returned to litter
      yet (limitation noted in `docs/town-ecology.md`).
- [x] B4. Hydrology/exposure: local standing-water depth from water proximity,
      wetland, weather, flood/drought/heatwave; shallow water wets, depth >5
      slows movement, depth >20 drains breath and drowns residents/visitors/
      animals (`TownExposure`); dashboard `生态` overlay + hover probe and
      on-demand compact `ecology` payload.
- [x] B5. Crop/forest/yard integration: crop growth reads local soil water/
      depth through `cropSoilFactor`; harvest/planting moves residue/water/
      nutrients into local cells; local wild forage fully integrated. Wildfire
      hazard/ash was not added (current hazards are heatwave/drought/coldsnap/
      flood; documented as a limit).
- [x] B6. Tests: initial grid/summary consistency, local grazing isolation,
      wake-slot determinism/partial-day slice, growth limitation, decomposition
      and full-day ledger conservation, extinction/reseeding, local hazard
      stress, offline freeze, snapshot-restore determinism, crop coupling,
      hydrology thresholds/drowning/recovery, compact view decode, lab
      invariants (`invalidEcology`), perf/state-size bounds updated and client
      smoke (see final verification).

## C. Independent per-entity clocks

Goal: natural processes and ongoing tasks are driven by their own due times
rather than scanning every entity every tick.

- [x] C1. Deterministic wake-slot scheduling for rooted patches and soil
      cells/decomposers (240 slots/day from seed+id+absolute tick, no timer
      arrays, restart/offline safe); animal feeding decisions use due
      `nextDecisionTick`; timed work completes on `endsTick` via `TownWork`
      with deterministic `(endsTick, entityId)` ordering. Animal digestion
      remains a continuous per-tick satiety model rather than a discrete event.
- [x] C2. Ecology system processes only the due wake slice (~1/240 of patches/
      cells per slot; tested); remaining per-tick loops are deliberately
      resident needs/emotions, movement, AI timers, animal lifecycle/emotions
      and exposure — documented in `docs/town-ecology.md`.
- [x] C3. Tests: wake-slot purity/coverage, partial-day processing size,
      deterministic snapshot restore of ecology, offline freeze; perf/lab
      guards run at 50 residents + 160 animals (full `tests/town/perf.test.ts`
      and town lab). No separate synthetic-scale microbenchmark was added.

## D. External resident controller and single-writer lock

- [x] D1. Single-writer world-directory lock for the file store/entrypoint:
      exclusive lock file with pid/host/token/timestamp, stale-lock recovery for
      dead local pids, clear failure for live concurrent writers, release on
      graceful shutdown, cross-process + entrypoint tests and docs
      (`src/persistence/world-lock.ts`, `tests/world-lock.test.ts`, `src/main.ts`).
- [x] D2. External per-resident controller channel: authenticated controller
      sessions (`controller` RBAC role, `CONTROLLER_TOKEN` composition,
      `controllerCommands` allowlist), one controller per resident, attach/
      poll/decide/release/status with tick-deadline offers, stale/duplicate/
      expired/invalid rejection, no tick blocking, accepted actions/plans via
      `applyAiDecision`/`applyAiPlan` (`ResidentDirective`/`ResidentAIPlan`),
      release on disconnect back to BT; `games/town/control.ts`,
      `tests/town/control.test.ts`, `docs/town-control.md`.
- [x] D3. Controller-agent example and runbook: `scripts/town-controller.ts`
      (`pnpm town:controller`, token from env/arg never printed, `--plan`,
      `--decisions`, `--mode`), live smoke with authenticated temp server
      (valid token offer/accept; wrong token player + attach rejected
      `not_controller`), token redaction checked in tests/audit/logs;
      `docs/town-control.md`.

## Verification gate per item

Focused tests + affected client smoke; after each batch run
`pnpm typecheck`, `pnpm build`, `pnpm sdk:check` for protocol/SDK changes and
the full `pnpm test`; update docs/town/roadmap/AGENTS where contracts change;
commit and push working increments to `rewrite`.
