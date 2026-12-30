# Town timed actions (`games/town/work.ts`)

Timed actions occupy an actor for several game-time ticks and settle at
completion. The town implementation follows the same principle as its
survival/ecological simulations: **a submitted intent is not a result**. A
start only records a task; resources are never reserved and no goods are
granted early. At the completion tick a shared executor revalidates the live
world and applies the effect exactly once.

## Component

`TownWork` (`replicated: true`, `persist: true`) is attached lazily to an actor
(visitors today; the executor is entity-generic):

| Field | Meaning |
| --- | --- |
| `working` | `WorkTaskComponent \| null`: `action` (`"forage" \| "fish"`), absolute `startedTick` / `endsTick`, `targetTile`, optional `biome`, `originX` / `originY`. |
| `lastAction` | `WorkOutcomeComponent \| null`: last finished/aborted action with `action`, `tick`, `code`, optional `targetTile`, `goodId`, `qty`. |
| `completed` / `failed` / `cancelled` | counters (`failed` includes interruptions and offline cancellation; `cancelled` counts explicit `cancel` commands). |

`startedTick`/`endsTick` use absolute world ticks. The dashboard derives
progress from the current world tick (`(tick - startedTick) / (endsTick -
startedTick)`); no per-tick component writes are needed for progress.

## Commands and events

`work { action }`:
- `action: "forage"` — start gathering wild greens (yields 1 `vegetables`). The
  actor must stand on a forage biome tile (`forageBiomeAtTile`), outdoors, with
  inventory space and at least `FORAGE_MIN_BIOMASS = 0.04` biomass in the
  matching `TownForage` pool. Completion consumes up to
  `FORAGE_CONSUME_BIOMASS = 0.25` from that pool and adds 1 `vegetables`.
- `action: "fish"` — start fishing near water (yields 1 `fish`). The actor must
  have a `TILE_WATER` tile within Chebyshev radius 2 and inventory space. The
  nearest water tile is recorded as `targetTile` (tie-break: smaller tile
  index).
- `action: "cancel"` — interrupt the active task explicitly.

Durations are game-time constants expressed in legacy ticks and scaled at
module load through `townTicks`:

| Action | Legacy ticks | Default 2400 ticks/day | Realtime (`TOWN_TICKS_PER_DAY=1728000`) |
| --- | ---: | ---: | ---: |
| `forage` | 6 | 6 ticks (0.3 s at 20 tps) | 4320 ticks (3.6 game minutes = 216 s real at 20 tps) |
| `fish` | 10 | 10 ticks (0.5 s at 20 tps) | 7200 ticks (6 game minutes = 360 s real at 20 tps) |

Start/complete/interrupt operations emit `work` events (broadcast via
`emitAll` for started/completed/failed/cancelled) with fields `phase`
(`started | completed | failed | cancelled | rejected`), `action`, `tick`,
`actorEntityId`, `actorName`, optional `targetTile`, `startedTick`, `endsTick`,
`code`, `goodId`, `qty`. Per-session rejections (invalid payload, busy, not
here, hands full, not working) use `emitTo` to the acting session only.

## Adjudication rules

- **No reservation / no early effect.** `beginVisitorWork` only validates and
  writes `working`; inventory and `TownForage` are untouched until completion.
- **Completion revalidation.** At `tick >= endsTick` the executor re-checks
  actor position (`origin` displacement ≤ 0.08 tiles, still on the target
  forage tile), not indoors, target pool still has ≥ `FORAGE_MIN_BIOMASS`,
  target water tile still reachable (`≤ 2.5` tiles from its center) and
  inventory capacity (24 total units, 9 per stack). Failures record a code
  (`moved`, `depleted`, `hands_full`, `out_of_range`, `not_here`, `unsafe`,
  `not_visitor`) with no yield and no resource deduction.
- **Interruptions.** A non-zero `VisitorIntent` command, any displacement,
  entering a building (`VisitorIndoor`), or teleport cancels the task with
  `moved` (no partial reward). Explicit `cancel` records `cancelled`. The time
  already spent is not refunded; no action is restarted automatically.
- **Deterministic contention.** Due tasks within a tick are sorted by
  `(endsTick, entityId)` before execution; the first success may consume the
  last biomass and later completions on the same pool fail `depleted`. Results
  never depend on storage/query iteration or command arrival order.
- **Persistence / offline.** `TownWork` round-trips through snapshots;
  restoring mid-action resumes at the saved tick and settles at `endsTick`.
  Closed-form offline advance cannot replay skipped ticks, so
  `advanceTownWorkOffline` cancels in-flight tasks with `offline` (no yield, no
  resource change, no events) and never double-awards.
- **Observability.** `TownWork` is replicated (delta sessions receive it on the
  visitor entity); the town dashboard shows a progress bar, remaining ticks,
  action buttons and the last result, and handles `work` events in the log,
  toast and live region.

## Integration

- `createTownCommands`: `work: townWorkCommand(sim)`.
- `createTownSystems`: `createWorkSystem(sim)` runs after `visitorSystem` so
  movement commands issued in the same tick interrupt before completion.
- `offline.ts`: `advanceTownWorkOffline(world, toTick)` runs after visitor
  interaction offline handling.
- Client: visitor panel `#visitor-work-wrap` with `#btn-work-forage`,
  `#btn-work-fish`, `#btn-work-cancel`, progress bar and status;
  `handleWorkEvent` maps event codes to Chinese labels.
- Tests: `tests/town/work.test.ts` (no reservation, start rejection, movement
  and cancel interruption, same-tick contention and deterministic ordering,
  inventory revalidation, fishing, snapshot restore and offline cancellation).

## Limits (next steps)

- Timed visitor `forage` now reads/consumes the live rooted patch on the
  actor's tile through local ecology (`grazeLocalPlant(..., preserveRoot =
  false)`) and keeps the `TownForage` summary in sync; completion fails
  `depleted` if the patch was eaten/removed or falls below
  `FORAGE_MIN_BIOMASS`. See `docs/town-ecology.md`. `fish` remains a shoreline
  check against water depth/tiles (no fish stock model yet).
- Resident activities still use their own `busyAction`/`busyUntilTick` timers
  and immediate settlement; migrating them onto `TownWork` is tracked in the
  gap plan.
- Drowned visitors (`TownExposure.alive=false`) reject `work` with `dead`; any
  active task is interrupted with `dead` by the work system.
