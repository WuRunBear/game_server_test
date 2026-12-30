# Town deeper LLM integration (roadmap 2.5)

This document covers the deeper integration of the external OpenAI-compatible
LLM bridge for town residents:

- runtime control of the running `TownAIService` without restarting the server
  (admin RBAC, atomic validation, timer/assignment/in-flight lifecycle);
- richer compact observations (memories, bonds, venues, hazards, health,
  security, directive/plan progress) and an updated system prompt;
- optional bounded multi-step goals/plans executed tick-by-tick;
- provider usage token accounting, per-resident/global daily budgets,
  pause/sleep skipping, and a consecutive-failure circuit breaker with capped
  exponential backoff and half-open probes;
- live verification against the real provider configured in `.env` plus a
  reusable smoke helper.

The deterministic behavior tree remains the default. Setting
`TOWN_AI_BASE_URL` enables `TownAIService` for town worlds; residents not
assigned stay on BT.

## 1. Architecture

| Piece | Location | Notes |
|---|---|---|
| Config/parser/runtime | `games/town/ai.ts` | `parseTownAIConfig`, `normalizeTownAIConfig`, `applyTownAIConfigPatch`, `describeTownAIConfig`, `TownAIService`, `townAiCommand`, plan helpers/system |
| Service registry | `games/town/ai.ts` | `WeakMap<World, TownAIService>`; `getTownAIServiceForWorld(world)` lets game commands find the running service. `WeakMap` avoids kernel coupling and is populated in the `TownAIService` constructor, removed on `dispose()`. |
| Command | `games/town/commands.ts` | `ai` registered alongside `move/say/enter/exit/talk/trade/quest`; intentionally omitted from the public visitor content command catalog. |
| Multi-step runtime component | `games/town/components.ts` | `ResidentAIPlan` (`replicated: true`, `persist: false`); `TownAIStats` expanded. |
| Simulation system | `games/town/ai.ts` → `createTownSystems` | `createAiPlanSystem()` runs before `createResidentSystem`, advancing/expiring plans in tick time. |
| Session roles | `src/game/definition.ts`, `src/server/world-server.ts` | Additive `SessionInfo.roles?: readonly string[]` populated from WorldServer session roles (non-enumerable live getter so existing session-view equality/snapshots are unchanged). Defaults to `["player"]` on open/auth-token joins; `observer` is blocked by kernel RBAC before handlers; `admin` is required by the town `ai` command. |
| Smoke helper | `scripts/town-ai-smoke.ts` | Optional live client using the admin account token from `TOWN_AI_SMOKE_TOKEN`; never prints tokens/keys/URLs. |

No `src/main.ts` wiring change was required: `main.ts` already constructs one
`TownAIService` per town world when `TOWN_AI_BASE_URL` is set and calls
`start()` / `stop()`. Because the service registers itself in the world
registry, the game-side `ai` command can control the same live instance in
single-world and multi-world runs. (`TOWN_AI_RESIDENTS=none` still constructs
and starts the service with zero assigned residents, ready for runtime
`assign`.)

## 2. Environment configuration

All keys are parsed by `parseTownAIConfig(env)` only for town worlds. Original
keys and defaults are unchanged. New optional cost/control keys are omitted
from `parseTownAIConfig({})` so its legacy object shape stays compatible, and
are resolved to defaults by `normalizeTownAIConfig` / `TownAIService` /
`describeTownAIConfig`. Values are validated eagerly; errors never echo the
API key or raw base URL.

| Env | Values / range | Default | Notes |
|---|---|---|---|
| `TOWN_AI_BASE_URL` | `http://`/`https://` URL | unset = disabled | OpenAI-compatible API base; `/chat/completions` appended; trailing `/chat/completions` stripped. Server-side only (not runtime-settable via command except `reload`). |
| `TOWN_AI_API_KEY` | string | unset | Bearer header only; never logged/returned/stored. Server-side only. |
| `TOWN_AI_MODEL` | non-empty ≤120 chars | `gpt-4o-mini` | Runtime-settable. |
| `TOWN_AI_RESIDENTS` | `none`, `all`, or comma-separated ids/names | `none` | Case-insensitive id/full-name match; unknown entries warned/ignored; runtime `assign`/`unassign`. |
| `TOWN_AI_INTERVAL_MS` | integer `10..3600000` | `3000` | Poll timer; changing at runtime replaces the interval cleanly (never duplicates). |
| `TOWN_AI_TIMEOUT_MS` | integer `10..600000` | `5000` | Per-request timeout. |
| `TOWN_AI_MAX_CONCURRENCY` | integer `1..64` | `4` | Max in-flight requests; runtime change applies to subsequent polls. |
| `TOWN_AI_TEMPERATURE` | finite `0..2` | `0.2` | Sampling temperature. |
| `TOWN_AI_REASONING_EFFORT` | `none`/`minimal`/`low`/`medium`/`high`/`max` (case-insensitive) | unset → omitted | Included in request body only when non-null; runtime `null`/empty omits. |
| `TOWN_AI_MAX_REQUESTS_PER_DAY` | integer `0..1000000` (`0` = unlimited) | `500` | Global wall-clock UTC-day cap across assigned residents; reset at UTC date change. |
| `TOWN_AI_MAX_REQUESTS_PER_RESIDENT_PER_DAY` | integer `0..100000` (`0` = unlimited) | `200` | Per-resident wall-clock UTC-day cap. |
| `TOWN_AI_MAX_CONSECUTIVE_FAILURES` | integer `0..100` (`0` disables breaker) | `5` | Consecutive transport/HTTP/timeout errors (invalid model content does not count) before opening circuit. |
| `TOWN_AI_CIRCUIT_COOLDOWN_MS` | integer `100..3600000` | `30000` | Base cooldown when the breaker opens. |
| `TOWN_AI_CIRCUIT_MAX_COOLDOWN_MS` | integer `100..3600000` ≥ cooldown | `300000` | Cap for exponential backoff (`base * 2^(openCount-1)`). |
| `TOWN_AI_SKIP_SLEEPING` | `1`/`true`/`0`/`false` | `false` | When true, poll skips residents whose `ResidentState.activity === "sleeping"` (counted in `skipped`). Default false preserves legacy behavior/tests. |
| `TOWN_AI_PLAN_STEP_TICKS` | integer `1..600` | `60` | Default duration in **operational ticks** for a plan step without `until` (stored per step at plan acceptance; not scaled by `TOWN_TICKS_PER_DAY` — 60 ticks = 3 s real at 20 tps, see `docs/town.md` §Time-scale decoupling). |
| `TOWN_AI_MAX_PLAN_STEPS` | integer `1..4` | `4` | Maximum plan length accepted (larger plans are `invalid` with `plan_too_long`). |
| `TOWN_AI_MAX_OUTPUT_TOKENS` | integer `16..1024` | `120` | `max_tokens` sent in chat-completions request (unchanged default keeps legacy tests/provider behavior; raise for multi-step plan output if needed). |

`describeTownAIConfig(config)` returns a secret-free summary:
`enabled, model, residents, intervalMs, timeoutMs, maxConcurrency,
temperature, reasoningEffort, maxRequestsPerDay,
maxRequestsPerResidentPerDay, maxConsecutiveFailures, circuitCooldownMs,
circuitMaxCooldownMs, skipSleeping, planStepTicks, maxPlanSteps,
maxOutputTokens, baseUrlConfigured, apiKeyConfigured`. It never contains the
API key or base URL.

Runtime patch validation (`applyTownAIConfigPatch`) accepts only
`model, residents, intervalMs, timeoutMs, maxConcurrency, temperature,
reasoningEffort, maxRequestsPerDay, maxRequestsPerResidentPerDay,
maxConsecutiveFailures, circuitCooldownMs, circuitMaxCooldownMs,
skipSleeping, planStepTicks, maxPlanSteps, maxOutputTokens`. Unknown keys and
server-side keys (`baseUrl`, `apiKey`, `enabled`) are rejected. Validation is
atomic: a rejected patch leaves config, timers and circuit unchanged.

## 3. Runtime control (admin only)

### `ai` participant command

Payload is an object with `action`:

| Action | Payload | Result event payload |
|---|---|---|
| `status` | — | `{ok:true, action:"status", status}` |
| `assign` | `{residents: "none"\|"all"\|"id1,id2"}` | `{ok:true, action:"assign", assigned, assignedEntityIds, unknown, status}` |
| `unassign` | `{residents?: "all"\|"id1,name2"}` (omitted/`all` clears all) | `{ok:true, action:"unassign", removed, removedIds, assigned, assignedEntityIds, unknown, status}` |
| `pause` | — | `{ok:true, action:"pause", status}` |
| `resume` | — | `{ok:true, action:"resume", status}` (also resets circuit breaker) |
| `set` | `{config: {<runtime config keys>}}` | `{ok:true, action:"set", changedKeys, config: describeTownAIConfig, status}` |
| `reload` | — | `{ok:true, action:"reload", config: describeTownAIConfig, status}` |

Every response is a scoped `ai` event emitted with `ctx.emitTo(sessionId, "ai",
payload)` (delivered with the next state sync only to the requester); all
responses include `tick`. Failures use `{ok:false, action, error, reason?,
message?}` where `error` is one of `forbidden`, `invalid_payload`,
`unknown_action`, `ai_unavailable`, `invalid_request`. The command handler
never throws; the kernel `commandResult` is `ok:true` when the handler runs,
so callers should read the `ai` event for the operation result.

Authorization:

- Requires the real RBAC `admin` role from `SessionInfo.roles`
  (`session.roles.includes("admin")`). Missing/unreadable roles deny by
  default.
- `player` (and open-join guests, whose default role is `["player"]`) reaches
  the handler but receives `{ok:false, error:"forbidden",
  reason:"admin_role_required", roles:[...]}`; nothing is mutated.
- `observer` is rejected by kernel RBAC before the handler (`commandResult`
  `ok:false, error:"forbidden"` and kernel audit `connection.forbidden`); no
  `ai` event is emitted.
- Audit: the kernel audit covers authentication/RBAC observer blocks. The town
  handler logs structured `town AI runtime control` entries through the
  `TownAIService` logger (actor, action, outcome, sanitized details such as
  assigned/changed keys; never secrets/URLs) for both allowed and denied admin
  command attempts. The scoped `ai` event is also an audit-visible response.

`set`/`updateConfig`/`assign`/`pause`/`resume`/`reload` apply immediately on
the running service:

- config patches are validated before mutation (atomic);
- timers are rescheduled only when needed (interval change, assignment,
  pause/resume/enable), never duplicated; `stop()`/`dispose()`/`pause()` clear
  the timer;
- changing config/assignment invalidates the request generation and aborts
  in-flight requests; late/stale responses from the old generation are ignored
  (no directive applied, no stats outcome);
- assignment changes clear plans + directives for removed residents so they
  return to BT; kept residents continue;
- `pause()` clears active multi-step plans and their directives, stops the
  timer and skips polls (`skipped` increments); existing single-action
  directives from earlier decisions expire naturally; in-flight requests are
  aborted;
- `resume()` resets the circuit breaker (manual recovery), reschedules the
  timer and resumes polling;
- `updateConfig` with `residents` (programmatic or `set.config.residents`) is
  supported and behaves like assign; `assign`/`unassign` are the dedicated
  commands;
- `reloadFromEnv()` re-reads allowlisted `TOWN_AI_*` keys from process env plus
  the env file (`TOWN_ENV_FILE` or `.env`, file keys override process env for
  those allowlisted keys). It is fully validated before applying and may
  change `baseUrl`/`apiKey` server-side; the reload response/log only reports
  the sanitized config. If the reloaded config disables AI (`baseUrl` absent),
  the timer stops, in-flight is aborted, and plans + directives are cleared so
  residents return to BT. If `TOWN_AI_RESIDENTS=none` is in `.env`,
  `reload` intentionally resets assignment to `none`.

### Programmatic API (`TownAIService`)

- `updateConfig(partial: TownAIConfigPatch): ResolvedTownAIConfig` — atomic
  patch + immediate apply; returns new resolved config.
- `assignResidents(spec: string): TownAIAssignResult` — `{assigned,
  assignedEntityIds, unknown}`.
- `unassignResidents(spec?: string): TownAIUnassignResult` — adds `{removed,
  removedIds}`; omitted/`all` clears all.
- `pause(): void`, `resume(): void`.
- `getStatus(): TownAIStatus` — `{running, paused, timerScheduled, inFlight,
  assignedEntityIds, unknownResidents, config: describeTownAIConfig, stats,
  circuit: {state, consecutiveFailures, openUntilMs, openCount}, budgets:
  {day, globalUsed, globalLimit, perResidentLimit}}`; secret-free.
- `reloadFromEnv(options?: TownAIReloadOptions): ResolvedTownAIConfig` —
  injectable `{env, envFile, useEnvFile, exists, readFile}` for tests.
- `getStats()`, `start()`, `stop()`, `dispose()`, `whenIdle()`, `poll()`
  (existing contract preserved; `directiveTtlTicks` now follows runtime
  interval unless explicitly overridden).
- Registry: `getTownAIServiceForWorld(world)`, `hasTownAIAdminRole(session)`,
  `extractUsage(envelope)`, `applyTownAIConfigPatch(current, patch)`.

## 4. Enriched observation and prompt

`buildObservation(world, eid)` remains deterministic (fixed object key order
and sorted/capped arrays) and now includes:

- existing top-level clock/weather/season/year/dayOfSeason/temperature/
  temperatureBand/`hazard` (`{kind,severity,startDay,endDay}|null` unchanged);
- `hazardDaysRemaining: number|null` = `endDay - day + 1` (≥0) when a hazard
  is active;
- `resident` existing fields plus:
  - `widowed: boolean`, `courtshipPartnerId: string|null`;
  - `directive: {action,target,untilTick,remainingTicks}|null` from
    `ResidentDirective`;
  - `plan: {goal,index,totalSteps,remainingSteps,currentStep:{action,target,
    reason,untilTick,remainingTicks}}|null` from `ResidentAIPlan`;
  - existing health fields (`health, immunity, ill, illnessKind,
    illnessSeverity, illnessTreated, symptomatic`);
- `memories`: existing `count`, `top` (up to 5 recall memories), plus
  `recent` (up to 3 newest) and `important` (up to 3 highest importance);
  each row `{day,kind,importance,valence,placeId?,residentIds?,summary}`
  (`summary` ≤120 chars);
- `relationships`: existing edges/friends/closeFriends/rivals/top (5), plus
  `visitorBonds` (up to 3 bonds sorted by `lastTick` desc, visitorKey asc):
  `{visitorKey, familiarity, trust, affection, gifts, talkCount, lastDay}`;
- `skills`: existing `top` (4), `roleSkill`, `social`, `learning`;
- `economy`: existing `wallet`, `householdFood`, `workplaceStock`, `prices`;
- `home`: existing tier/capacity/comfort/cleanliness/condition/furniture/
  householdSize/overcrowded;
- `interiors`: existing `current` and service-free counts, plus:
  - `venues`: public interiors sorted by id (9 venues: bakery, clinic, library,
    market, school, shop, tailor, tavern, town-hall) with
    `{id,type,open,capacity,occupants,free}` where `open` uses the current
    minute/weekday opening hours and `free = max(0, capacity - occupants)`;
  - `clinicOpen: boolean`, `clinicStaffed: boolean` (living doctor);
- `security`: existing `level`, `activeIncident` (kind string|null), plus:
  - `incident: {kind,placeId,severity,day,status}|null` for the active incident;
  - `guards: {count,onDuty,preventChance}` from `guardCoveragePreview`;
- existing `preferences`, `emotions`, `temperament`, `position`,
  `nearbyResidents` (≤5 within 6 tiles sorted by distance/id), `validPlaces`.

Caps keep the JSON compact and bounded: baseline 50-resident observation
measured ~4.1 KB (empty memories/plan); tests enforce
`JSON.stringify(observation).length <= MAX_AI_OBSERVATION_CHARS` (`12000`).
`TOWN_AI_SYSTEM_PROMPT` keeps the strict-JSON instruction and adds guidance
for visitor bonds, open venues/clinic availability, hazard remaining days,
security/incident/guards, directive/plan continuity, and the optional
`goal`/`plan` output contract (still listing all 9 allowed actions).

## 5. Output contract, plan schema and validation

Backward-compatible single action:

```json
{ "action": "go_to", "target": "plaza", "reason": "enjoy the plaza" }
```

Optional multi-step plan (still one JSON object; markdown fences stripped,
prose-around-single-object tolerated):

```json
{
  "action": "go_to",
  "target": "clinic",
  "reason": "get care",
  "goal": "recover",
  "plan": [
    { "action": "go_to", "target": "clinic", "reason": "go", "until": 4 },
    { "action": "wait", "target": null, "reason": "rest" },
    { "action": "eat", "target": null, "reason": "lunch", "until": 2 }
  ]
}
```

Rules (`parseAiDecision` / `validatePlanDecision`):

- `action` required for single decisions; trimmed/lowercased; one of
  `go_to,eat,drink,sleep,work,socialize,wander,wait,shelter`.
- `target`: optional string/null, ≤64 chars, no control characters; empty →
  `null`; `go_to` requires non-null.
- `reason`: optional string/null, control chars → spaces, trimmed, ≤160
  chars; non-string invalid.
- `goal`: optional string/null, control chars → spaces, trimmed, ≤120 chars;
  non-string → `invalid_goal`.
- `plan`: optional array; must have 1..4 steps (`invalid_plan` /
  `plan_too_long`). Each step is a plain object with required valid `action`,
  optional `target`/`reason` (same rules, `go_to` target required) and
  optional `until` integer ticks `1..600` (`invalid_plan_until`). Malformed
  steps → `invalid_plan`.
- If both top-level `action` and `plan` are present, top-level action must
  equal the first step action (`plan_mismatch`); if top-level action is
  omitted with a plan, the first step supplies `action/target/reason` for the
  returned decision. Plan without top-level action is accepted.
- `validatePlanDecision(world, decision, maxPlanSteps)` enforces configured
  `maxPlanSteps` and validates every step target with
  `validateDecisionTarget` (known place id, or resident id/name for
  `socialize`). Any invalid target at acceptance makes the whole response
  `invalid` (`invalid_plan_target`); no plan/directive is applied.
- Plain single-action parsing output is unchanged (existing tests pass).

## 6. Multi-step execution semantics

- Accepted plans write `ResidentAIPlan { goal, steps:[{action,target,reason,
  untilTicks}], index, issuedTick, stepStartedTick, stepUntilTick,
  updatedTick }` and immediately write the first step as `ResidentDirective`
  via `applyAiPlan` (same validation/target rules, busy-state clear, brain
  `ai`). `untilTicks = step.until ?? config.planStepTicks` (captured at
  acceptance; later config changes do not rewrite stored plans).
- `createAiPlanSystem` runs before the resident system each tick:
  - advances to the next valid step when `tick >= stepUntilTick`, the
    directive is missing/expired/mismatched, or the current step target is
    invalid;
  - skips subsequent steps whose target has become invalid (for example a
    `socialize` resident target died/disappeared); if none remain, removes
    `ResidentAIPlan` + directive, clears busy state and sets brain `bt`;
  - applies each new step as a fresh `ResidentDirective` with
    `issuedTick = tick`, `untilTick = tick + step.untilTicks`;
  - records `planSteps` on component update and `planCompletions` when a plan
    ends/skips out.
- Steps are duration-driven in simulation ticks; action completion itself does
  not shorten a step (no early-completion detection). Every step is validated
  by the same action/target rules; there are no shortcuts around validation.
- While a resident has an active `ResidentAIPlan`, `poll()` does not launch a
  model request for that resident (counted in `skipped`), so a plan runs to
  completion and the next poll asks the model for a new decision/plan.
  Users can lower `TOWN_AI_PLAN_STEP_TICKS`/`until` for faster plans.
- A new AI decision (single action or new plan) replaces an existing plan
  cleanly (`applyAiDecision` removes `ResidentAIPlan`; `applyAiPlan`
  overwrites it); `applyAiDecision`/`applyAiPlan` are exported for tests.
- `pause()`, `unassign`, assignment removal, `stop()`, `reload` disabling AI,
  and `updateConfig` disabling AI clear active plans (and their directives for
  removed/unassigned residents) so residents safely return to BT.
- Persistence: `ResidentAIPlan` is `replicated: true, persist: false`
  (transient). Snapshots keep `ResidentDirective` but drop the plan; after
  restore the restored directive runs to its stored expiry and the resident
  returns to BT; the next service poll asks for a fresh decision/plan. This is
  documented and covered by tests.

## 7. Cost and reliability controls

### Usage tokens and stats

Responses are parsed for OpenAI-compatible `usage` tolerantly:
`prompt_tokens`, `completion_tokens`, `total_tokens` (missing fields count 0;
missing `total_tokens` falls back to prompt+completion; invalid/negative values
ignored via `extractUsage`). Tokens are accumulated for valid and invalid
model-content responses whose envelope parsed (stale/aborted results are
ignored entirely). No hardcoded price/cost estimate is computed; token counts
are the cost signal.

`TownAIStats` (world component, replicated, transient) and
`TownAIService.getStats()` expose:

`enabled, paused, model, assigned, requests, totalRequests (alias), ok,
invalid, errors, fallbacks, skipped, rateLimited, planSteps, planCompletions,
promptTokens, completionTokens, totalTokens, avgLatencyMs, circuitState,
consecutiveFailures` (service stats also include `totalLatencyMs` and
`completed`). Stats are secrets-free and `main.ts` logs use
`describeTownAIConfig`.

### Budgets and skipping

- Daily caps use injected clock `now()` mapped to UTC date `YYYY-MM-DD`; when
  the date changes counters reset. Caps are `0 = unlimited`.
- Requests increment global and per-resident counters at launch (aborted
  requests still count as launched). Polls consult the caps before launch and
  count blocked candidates in `skipped`; no model call is made.
- `skipSleeping` (default false) skips residents whose current activity is
  `sleeping` (`skipped` increments).
- `paused` polls, active-plan residents, circuit-open skips, budget caps and
  sleeping skips all increment `skipped` without making requests.

### Circuit breaker

- Counts consecutive **error** outcomes (non-2xx HTTP including 429, network
  errors, timeouts, oversized responses). Invalid model content / unknown
  targets are counted as `invalid`, reset consecutive failures and close a
  half-open breaker (the provider was reachable), and fall back to BT without
  tripping the breaker. `rateLimited` increments on HTTP 429.
- When `consecutiveFailures >= maxConsecutiveFailures` (and threshold > 0),
  circuit opens until `now + min(circuitMaxCooldownMs,
  circuitCooldownMs * 2^(openCount-1))`. While open, polls skip all assigned
  residents (no requests).
- After cooldown, state becomes `half_open`; `poll()` launches at most one
  probe request (concurrency 1, only when nothing is in flight). Success (ok or
  invalid) closes/reset the circuit; an error re-opens with the next doubled
  backoff capped at `circuitMaxCooldownMs`.
- `resume()` (programmatic or admin command) and changing any circuit config
  field reset the breaker manually. `pause()` stops the timer; `resume()`
  reschedules it.
- State is transient per service process (not persisted across restart).
  Existing directives keep their stored `untilTick`; changing `intervalMs`
  changes `directiveTtlTicks` for new single-action directives unless an
  explicit constructor override is used.

## 8. Security and logging

- API key stays server-side: `apiKey`/`baseUrl` are never accepted by runtime
  `set` (rejected as server-side keys), never returned by `status`/`getStats`/
  `describeTownAIConfig` (booleans only), and never logged; error strings are
  sanitized (`Bearer` and literal key redacted, ≤160 chars). `reload` reads
  them only from server-side env/env file and logs only sanitized config.
- Admin-only control uses kernel RBAC `admin` role; open joins default to
  `player` and cannot control AI. Observer role is kernel-forbidden before the
  handler.
- Runtime control audit log entries (`scope: "town-ai"`, message `town AI
  runtime control`) contain actor/action/outcome and non-secret details;
  forbidden attempts are logged too. Kernel audit records auth success/failure
  and observer `connection.forbidden`.
- Raw prompts, observations, model responses and control tokens are never
  logged; debug logs only outcome category, action, resident id, latency.
- Live `.env` was not modified or printed; verification scanned server log,
  summaries and stderr for the real key/URL/account tokens (0 leaks).

## 9. Tests

New: `tests/town/ai-deep.test.ts` (15 tests, deterministic mock fetch/clock/
timers, fast ~0.2s) covering:

- new env parsing/defaults/ranges, `normalizeTownAIConfig`,
  `applyTownAIConfigPatch` atomic validation, secret-free `describe`;
- admin `ai` command through `WorldServer` with admin/player/observer roles
  and open-join guest default role; scoped `ai` events, kernel observer
  forbidden, atomic invalid updates, secret/URL non-leakage, timer single
  ownership/replacement, pause/resume, in-flight abort/late-result ignore on
  unassign, service registry/dispose;
- `reloadFromEnv`/command reload from temp env file, invalid reload atomic,
  no secret leakage;
- enriched observation schema/caps/sorting/determinism/bounds/prompt
  (memories recent/important, visitor bonds, venues, clinic, hazard remaining,
  security incident/guards, directive/plan progress);
- plan parsing (plain/fenced/plan/goal/until, invalid cases), validation,
  execution step-by-step in tick time, skipping model poll while active,
  plan completion, next single action; malformed/too-long plans;
  runtime invalid target skip; replacement via `applyAiDecision`; pause and
  unassign clearing; snapshot drops plan keeps directive and restores to BT;
- usage token accumulation (missing/invalid tolerant) and stats fields;
- per-resident/global daily budgets with injected UTC clock reset;
- circuit breaker 503/429, open/half-open probes, exponential backoff capped,
  recovery on success and manual `resume`;
- skip sleeping default false vs enabled, pause/resume skip counts;
- stale in-flight invalidation on model config update, atomic invalid patch,
  new model in next request body, runtime concurrency change;
- secret-free `getStatus`.

Existing `tests/town/ai.test.ts` passes unchanged (legacy config shape,
`max_tokens: 120`, header/secret checks, concurrency, stop/abort, HTTP mock,
timeout/fallback).

Commands run:

```bash
pnpm exec vitest run tests/town/ai.test.ts tests/town/ai-deep.test.ts
pnpm exec vitest run tests/town tests/town-sim.test.ts   # 19 files, 190 tests passed
pnpm typecheck
pnpm build
pnpm test                                                # full suite
pnpm exec tsx scripts/town-sim.ts --days 5 --quiet       # 5-day lab default
```

5-day lab default (`TOWN_AI_RESIDENTS=none`, 50 residents/100 wildlife/60
domestic): elapsed ~24.6s, ~2.05 ms/tick, snapshot ~425 KB (new transient
components `TownAIStats`/`ResidentAIPlan` are `persist:false`, so snapshot and
determinism are unaffected; plan system scans zero entities when no plans).

## 10. Live verification (real `.env` provider)

Setup: dedicated server from working tree on `127.0.0.1:3311` (ops 3312) with
temporary `WORLD_DATA_DIR`, `ACCOUNTS_FILE`, `ADMIN_TOKEN`, and shell override
`TOWN_AI_RESIDENTS=none`, `TOWN_RESIDENT_COUNT=20`, `TOWN_WILDLIFE_COUNT=10`,
`TOWN_DOMESTIC_COUNT=10`, `OFFLINE_CATCHUP=0`, `SAVE_INTERVAL_TICKS=0`.
`.env` was not modified/printed; its provider model is
`deepseek-v4.1-flash` with `reasoningEffort: "none"` and real API key/base URL
(configured booleans only in status). A temporary admin account was created
through `POST /admin/accounts` (token passed only via env to the smoke helper).
Runtime `set` used `intervalMs:1500, maxConcurrency:2, maxOutputTokens:300`.

Results (cumulative service counters; all real provider calls):

- Initial: `model=deepseek-v4.1-flash`, `reasoningEffort=none`,
  `baseUrlConfigured=true`, `apiKeyConfigured=true`, assigned 0, timer not
  scheduled; startup logged expected zero-match warning with residents=none.
- Run 1 (`r01,r02` assigned 20s): pause froze requests at 24; resume resumed
  (27 launched); final `requests=27, ok=24, invalid=0, errors=0, fallbacks=0,
  skipped=1, rateLimited=0, planSteps=1, planCompletions=0,
  promptTokens=57,588, completionTokens=777, totalTokens=58,365,
  avgLatencyMs=1,266`; sample decisions were `sleep home-01` for both
  residents at dawn; `unassign all` left `assigned=0`, timer unscheduled.
- Run 2 (`r03,r04` assigned 28s): `requests=37, ok=30, invalid=2, errors=0,
  fallbacks=1, skipped=24, planSteps=13, planCompletions=3,
  promptTokens=78,592, completionTokens=1,559, totalTokens=80,151,
  avgLatencyMs=1,376` (run delta: +10 requests, +6 ok, +2 invalid, +1
  fallback, +12 planSteps, +3 completions). Real multi-step plan samples:
  - `r03`: goal `"Start shopkeeping shift"`, index 0/3, current step
    `go_to shop` (`"Arrive at workplace"`, `untilTicks:30`);
  - `r04`: goal `"Start baking shift at the bakery"`, index 1/3, current step
    `work bakery` (`"Bake and earn wages"`, `untilTicks:240`).
  Invalid responses fell back to BT/directives (`fallbacks=1`).
- Model-switch / circuit probe (`r05`, `r06` runs): `set` model to
  `invalid-model-smoke-probe` with `maxConsecutiveFailures=2,
  circuitCooldownMs=5000` produced provider errors `+2` each probe, opened the
  circuit (`state=open`, `openCount=1`, `openUntilMs` set, `consecutiveFailures=2`),
  and fallbacks; switching back via `set` to `deepseek-v4.1-flash` +
  `reasoningEffort=none` and `resume` reset circuit (`state=closed`,
  `consecutiveFailures=0`, `openUntilMs=null`) and subsequent real calls
  succeeded (`ok` delta +1). Final cumulative:
  `requests=50, totalRequests=50, ok=34, invalid=2, errors=4, fallbacks=3,
  skipped=29, rateLimited=0, planSteps=15, planCompletions=3,
  promptTokens=90,060, completionTokens=1,773, totalTokens=91,833,
  avgLatencyMs=1,319, completed=40, circuitState=closed`.
- Secret scan over server log, four smoke summaries and stderr: 0 matches for
  the real API key, base URL, admin token or smoke account token; no literal
  `Bearer` header in logs; 0 error log lines, 1 expected warning
  (residents=none startup). Audit lines `town AI runtime control` present
  with actor/action/outcome and no secrets.
- Cleanup: server stopped (SIGTERM), temp data/accounts/log/token files
  removed; ports 3311/3312 free.

Smoke helper usage (optional):

```bash
# create/obtain an admin account token via OpsServer /admin/accounts, then:
TOWN_AI_SMOKE_TOKEN=... pnpm exec tsx scripts/town-ai-smoke.ts \
  --url ws://127.0.0.1:3300 --assign r01,r02 --seconds 12 \
  --interval-ms 1500 --max-output-tokens 300 --pause-seconds 2 \
  [--bad-model-probe] [--bad-model invalid-model-smoke-probe]
```

## 11. Limitations and caveats

- Runtime `ai` control requires a running `TownAIService`; this is created when
  `TOWN_AI_BASE_URL` is configured at server startup. There is no way to
  supply a new base URL/API key over the game protocol; `set` rejects them and
  `reload` only reads server-side env/env file.
- Budgets and circuit breaker state are wall-clock/in-memory per service
  process; restart resets counters/budgets/circuit and stats. The daily budget
  uses UTC date from injected `now()` (not in-game day).
- Plan steps are duration-based in simulation ticks; there is no explicit
  early-completion detector for actions (validation failures still skip
  immediately). The `ResidentAIPlan` component is transient (not persisted)
  and replicated for observability; snapshot restore drops plan progress while
  preserving the current directive until expiry.
- Plan acceptance validates every step target; future/closed venue semantics
  are not treated as invalid targets (only known place/resident checks).
  Runtime invalidation checks the same target rules each advance.
- No price/cost estimation is included; tokens are tracked raw. No new actions
  were added (still the 9 existing actions).
- `skipSleeping` defaults off to preserve legacy behavior; enable it to save
  cost during sleep hours.
- Observation remains bounded but can approach the 12 KB ceiling only with
  maximal memory/bond/venue data; deterministic tests assert the bound.

## 12. Merge notes for `docs/town.md`

Parent can merge this doc into `docs/town.md` later:

- Extend/replace the `## External AI brain bridge (ai.ts)` env table with the
  new env rows in §2; add a short pointer to `docs/town-llm.md`, the runtime
  `ai` command/RBAC section, `ResidentAIPlan`, enriched observation fields,
  multi-step plan contract, budgets/circuit breaker, expanded `TownAIStats`
  fields (`paused, model, totalRequests, skipped, rateLimited, planSteps,
  planCompletions, promptTokens, completionTokens, totalTokens, circuitState,
  consecutiveFailures`), and `scripts/town-ai-smoke.ts`.
- Component table: add `ResidentAIPlan` (`replicated: true`, `persist: false`,
  transient plan progress; snapshot drops it) and update `TownAIStats` row.
- Persistence/snapshot section: note `ResidentAIPlan` is omitted from
  snapshots; restored directives still expire to BT; plans resume only from a
  new model decision. 5-day lab snapshot ~425 KB unchanged in kind.
- RBAC/kernel note: `SessionInfo.roles?` was added additively in
  `src/game/definition.ts` and populated non-enumerably in
  `src/server/world-server.ts`; document in `docs/design.md`/relevant kernel
  docs if desired. No `main.ts` diff was needed.
- Roadmap: mark 2.5 done after review/tests; mention `tests/town/ai-deep.test.ts`
  and live smoke results in §10.
- `docs/town-hazard/economy/interiors/interaction` docs remain unchanged; the
  richer observation consumes their existing components/helpers only.
- Do not commit temporary live-verification artifacts (none remain in repo);
  `.env` untouched, no new dependencies.
