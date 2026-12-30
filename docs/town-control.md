# External per-resident controller channel (`control`)

Town residents are normally driven by their behavior tree or (optionally) the
in-process `TownAIService`. The `control` command adds a third, external
controller path for a model/bot process that connects over the normal
WebSocket protocol: it can claim one living resident, poll for time-bounded
decision offers, reply with a validated action/plan, release, and query status.
The simulation never waits for a controller; every accepted decision goes
through the same `ResidentDirective` / `ResidentAIPlan` state used by the
in-server AI bridge and is persisted/saved accordingly.

## Authorization and session role

- New standard RBAC role **`controller`** (`src/server/rbac.ts`). A session
  whose roles include `controller` may execute **only** command names listed in
  `GameDefinition.controllerCommands`; town declares
  `controllerCommands: ["control"]`. `player`/`admin` keep full command access;
  `observer` and other roles still cannot run commands. The kernel exposes the
  flag as the non-enumerable read-only `SessionInfo.controller`.
- **Authentication**: controller clients join with a normal `hello` and
  `hello.token`. Two deployment options:
  1. Persistent accounts (`ACCOUNTS_FILE`): create an account with role
     `["controller"]` and use its bearer token (the account name becomes the
     participant key).
  2. Shared `CONTROLLER_TOKEN` env (optional): the entrypoint composes
     `createControllerTokenAuthenticator(CONTROLLER_TOKEN, baseAuth)`. A
     matching token returns `{ok:true, roles:["controller"]}` **without**
     overriding `participantKey`, so multiple controller connections can use
     their own keys. A non-matching/missing token falls back to the normal
     player authenticator if one is configured (accounts or `AUTH_TOKEN`), or
     to the open-guest/player behavior when no player auth is configured.
     Tokens are compared in constant time and never logged, returned or put in
     audit details.
- Controller-only sessions (`session.controller === true` and no
  `player`/`admin` role) do **not** spawn a visitor in town, a player avatar in
  survival/demo; town still emits the public `map`/`content` events (the
  world's `onLeave` releases any lease when the connection closes).
- The handler also independently rejects non-controller sessions
  (`action + ok:false, reason:"not_controller"`), so a normal player sending
  `control` gets a scoped rejection event rather than access (player command
  dispatch still returns `commandResult ok:true`, since command-level RBAC
  lets players invoke any game command).

## Runtime state and leases

Controller state lives in a per-world `WeakMap` in `games/town/control.ts`
(`controlStates`); session ids, leases, offers and tokens are **never saved or
replicated**. After snapshot restore, residents return to behavior trees and
controllers re-attach.

- One controller connection controls **at most one resident**; one resident is
  controlled by **at most one controller**.
- Attaching stores `{residentEid, residentId, mode, nextOfferTick, pending
  offer, counters}`; `mode` is `"continuous"` (default) or `"daily"`.
- Releasing (`{action:"release"}`) or disconnecting (`onLeave`) clears the
  resident's `ResidentDirective`/`ResidentAIPlan` via `clearResidentAiState`
  and returns it to the behavior tree, then frees the claim for another
  controller.
- If a controlled resident dies/leaves (missing entity), the next
  poll/decide/status releases the lease and replies `resident_gone`.

## Command and events

All responses are scoped to the requesting session via `emitTo(sessionId,
"control", payload)` (never broadcast and never counted against the global
`town-event` budget). Command: `control { action, ... }`.

| Action | Payload | Success reply | Failure reasons |
| --- | --- | --- | --- |
| `attach` | `residentId` (id or name; alias `resident`), optional `mode: "continuous" \| "daily"` | `{action:"attach", ok:true, attached:true, residentId, residentName, mode, tick, pollIntervalTicks:60, offerTtlTicks:120, planStepTicks:60}` (idempotent for the same resident) | `invalid_payload`, `invalid_mode`, `unknown_resident`, `already_attached`, `resident_controlled`, `not_controller` |
| `poll` | — | If pending offer: `offer` with the same `offerId` and a fresh observation. If due: a new `offer`. Otherwise `{action:"idle", ok:true, residentId, nextOfferTick, tick}` (plus `expiredOfferId` when an old offer was just expired) | `not_attached`, `resident_gone` |
| `decide` | `offerId`, `answer` (object or JSON string matching the AI decision schema: `{action, target?, reason?, goal?, plan?}`) | `{action:"decision_result", ok:true, offerId, residentId, mode, tick, applied:{action,target,reason,goal?,planSteps}, nextOfferTick}` | `invalid_payload`, `stale` (no pending offer / wrong offerId / already accepted), `expired`, `invalid_decision` (with bounded `error`), `rejected`, `not_attached`, `resident_gone` |
| `release` | — | `{action:"release", ok:true, residentId, tick}` | `not_attached` |
| `status` | — | `{action:"status", ok:true, attached:true, residentId, residentName, mode, pendingOfferId, pendingDeadlineTick, nextOfferTick, offers, accepted, rejected, timeouts, lastDecisionTick, tick}` | `not_attached` |

Operational timing (live ticks at the world tick rate, not game-time scaled):

- `CONTROL_POLL_INTERVAL_TICKS = 60` (~3 s at 20 tps): continuous mode next
  offer becomes due this many ticks after a decision.
- `CONTROL_OFFER_TTL_TICKS = 120` (~6 s at 20 tps): a pending offer may be
  answered while `tick <= deadlineTick`; after that `decide` replies
  `expired` and clears the pending offer. `poll` can re-emit the pending offer
  without extending its deadline.
- `CONTROL_DECISION_TTL_TICKS = 180`: single-action `ResidentDirective`
  lifetime (unless a plan step specifies `until`).
- `CONTROL_PLAN_STEP_TICKS = 60` (`DEFAULT_TOWN_AI_PLAN_STEP_TICKS`): default
  duration of each plan step; plan limits use `MAX_AI_PLAN_STEPS = 4`,
  observation/answer size uses `MAX_AI_RESPONSE_CHARS = 65536`.
- Daily mode: after a decision, the next offer is due at 07:00 of the current
  day if it is still before 07:00, otherwise 07:00 of the next day
  (`nextOfferTickAfter`). The first offer after `attach` is immediate.
- Offers include `observation` from the same `buildObservation(world, eid)`
  used by the in-server AI bridge (`TownAIObservation`: tick/clock/season/
  hazard, resident state/needs/emotions/preferences/genome/lifecycle/memory/
  relationships/skills/economy/home/interiors, weather/security/economy
  context) and `expiredOfferId` when one expired in that poll.
- Decision parsing/validation is identical to the AI bridge:
  `parseAiDecision` → `validateDecisionTarget` → `validatePlanDecision`;
  applying uses `applyAiDecision`/`applyAiPlan`, writes `ResidentDirective`
  (and `ResidentAIPlan` when `plan` present), tags `ResidentState.brain="ai"`,
  and lets the existing `createAiPlanSystem` advance/expire plans. Rejected
  decisions do not mutate the resident and leave a still-valid offer pending
  so the controller can retry before its deadline; accepted/stale/expired
  decisions cannot be replayed because the pending offer is cleared.

## Example client

`scripts/town-controller.ts` (`pnpm town:controller`) is a reference external
controller using `ws`:

```bash
# With CONTROLLER_TOKEN=... on the server (and no player auth configured):
TOWN_CONTROLLER_TOKEN=... pnpm town:controller -- \
  --url ws://127.0.0.1:3000 --resident r01 --plan --decisions 1

# With accounts: pass the controller account's bearer token
pnpm town:controller -- --url ws://127.0.0.1:3000 --token "$TOKEN" --resident r01 --mode daily
```

It connects as `town-controller-<pid>`, attaches, polls every 1500 ms
(`--poll-ms`), answers offers with `go_to plaza` (or a 2-step
`go_to plaza` → `wait` plan with `--plan`), logs results without printing the
token, and releases on SIGINT/SIGTERM. `--decisions N` exits after N accepted
decisions (useful for smoke tests); `--quiet` suppresses informational lines.

## Kernel support changes

- `src/server/rbac.ts`: `STANDARD_ROLES` gains `controller`;
  `canExecuteCommand(roles, commandName, controllerCommands)` (player/admin
  allow all; controller only allowlisted names; observer/unknown none).
- `src/server/auth.ts`: `createControllerTokenAuthenticator(expected, fallback?)`.
- `src/game/definition.ts`: `SessionInfo.controller`, `GameDefinition.controllerCommands`.
- `src/server/world-server.ts`: exposes `controller` getter; command gate uses
  `canExecuteCommand` with the game's allowlist.
- `src/main.ts`: optional `CONTROLLER_TOKEN` composed with accounts/`AUTH_TOKEN`
  in single- and multi-world entrypoints.
- Games: town registers `control` + `controllerCommands` and skips visitor
  spawn for controller-only sessions; survival/demo also skip player spawning.

## Tests and verification

- `tests/town/control.test.ts` (6 tests): token auth composition/redaction,
  controller session creates no visitor and is denied gameplay commands,
  non-controller `control` denied by handler, attach/poll/offer observation/
  decide/apply directive, duplicate stale, multi-step plan + invalid target +
  plan-too-long, one-controller-per-resident and one-resident-per-controller,
  release/clear-to-BT and disconnect cleanup, expiry after deadline, daily
  scheduling and status counters.
- Live smoke: temporary authenticated server + `town-controller --plan
  --decisions 1` produced `joined (entity none)` → `attached to r01` →
  `offer offer-1` → `accepted ... go_to plaza`; wrong token joined as player
  and attach was rejected `not_controller`.
- Kernel/world tests (`pnpm test`) cover RBAC command gating; full suite run
  recorded in README.

## Limits

- Leases/offers are in-memory only and intentionally not part of snapshots;
  restart/transfer requires re-attach. Only one resident per controller
  connection; no negotiated handoff or queue of waiting controllers.
- The controller receives the same observation as the in-process AI service;
  there is no fog-of-war beyond what `buildObservation` already has, and no
  separate per-controller request token bucket beyond the kernel's
  `maxCommandsPerTick` + offer deadlines.
- `control` is not added to the generated SDK client helpers (it is an
  ordinary game command); clients send a standard `command` frame. No protocol
  version bump was needed (existing hello/token/command/event contract).
- Controller decisions are not counted in `TownAIStats` (those counters are
  specific to the HTTP model service) and are not added to the global audit
  ring beyond normal auth/forbidden entries; controller enforcement events are
  scoped to the controller session.
