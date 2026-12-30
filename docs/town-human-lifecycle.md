# Town — human/resident lifecycle (aging, courtship, birth, death, inheritance)

This document accompanies backlog item 1.6 (`games/town` human lifecycle). It is
the source for merging into `docs/town.md` once the dashboard lane finishes.
Everything is deterministic, code-first TypeScript; no wall-clock time,
`Math.random`, JSON content files or new dependencies are used. All day-based
timings use live `TOWN_TICKS_PER_DAY` (default 2400; realtime
`TOWN_TICKS_PER_DAY=1728000` with `TICK_RATE=20` gives 1:1 real time; see
`docs/town.md` §Time-scale decoupling).

## Files and components added

New source files:

- `games/town/human-lifecycle.ts` — pure deterministic helpers/constants for
  founder sex/age/lifespan, stage boundaries, pregnancy creation, conception
  chance, name generation, kin checks, courtship compatibility and genome
  inheritance helpers usage.
- `games/town/human-system.ts` — `createHumanLifecycleSystem(sim)`, the daily
  lifecycle/death/marriage/birth system (runs after `clockSystem` and
  `ecologySystem`, before `residentSystem`).
- `tests/town/human-lifecycle.test.ts` — lifecycle test suite.
- `docs/town-human-lifecycle.md` — this document.

New components in `games/town/components.ts` (all plain JSON, registered in
`ALL_TOWN_COMPONENTS`; all `replicated: true, persist: true`):

### `ResidentLifecycle` (resident)

```ts
{
  sex: "male" | "female";
  ageTicks: number;                 // accumulated age, 1 day = TOWN_TICKS_PER_DAY (default 2400)
  lifeStage: "child" | "teen" | "adult" | "elder";
  lifespanTicks: number;            // individual effective lifespan
  pregnancy: HumanPregnancy | null;
  reproductionCooldownUntilTick: number;
}
```

`HumanPregnancy`:

```ts
{
  dueTick: number;
  conceivedTick: number;
  fatherId: string;                 // father's stable resident id ("rNN")
  fatherEntityId: number | null;    // entity id at conception (child genome parentIds[1])
  fatherName: string;               // used for the child's surname even if father dies
  fatherGenome: ResidentGenome;     // deep-cloned paternal genome saved at conception
  litterSize: number;               // 1 (mostly) or 2 (rare twins)
}
```

### `ResidentFamily` (resident)

```ts
{
  spouseId: string | null;          // stable resident id of living spouse
  marriageTick: number | null;      // tick of the most recent marriage
  widowed: boolean;                 // true while a spouse is dead and not remarried
  courtshipPartnerId: string | null;
  courtshipStartTick: number | null;
  parentIds: string[];              // [motherId, fatherId] resident ids for births, [] founders
  childrenIds: string[];            // living children resident ids
  homeId: string;                   // synced with ResidentInfo.homeId
}
```

### `TownDemography` (world singleton)

```ts
{
  nextResidentNumber: number;       // first = residentCount + 1; births allocate rNN
  lastLifecycleDay: number;         // day whose daily lifecycle last ran (starts 1)
}
```

`ResidentInfo`, `ResidentGenome` (loci unchanged: 5 loci), `ResidentNeeds`,
`ResidentPreferences`, `Emotions`, `ResidentState`, `ResidentDirective` remain
shape-compatible. Founders keep their ids, names, roles, homes, workplaces,
ageGroups and initial state. `TownStats` gains additive fields:
`residentBirths`, `residentDeaths`, `residentOldAgeDeaths`, `marriages`,
`residentMaxGeneration` (existing animal `births`, `naturalDeaths`,
`oldAgeDeaths`, `maxGeneration` semantics are unchanged).

## Configuration / environment overrides

Pure defaults live in `games/town/content.ts`
(`DEFAULT_TOWN_HUMAN_LIFECYCLE`); env parsing/validation in `config.ts`;
per-game overrides via `createTownGame({ human: { ... } })`
(`TownGameOptions.human`) validated in `resolveTownGameOptions`.

| Env | Option (`human.*`) | Default | Range | Meaning |
|---|---|---|---|---|
| `TOWN_HUMAN_LIFESPAN_DAYS` | `lifespanDays` | `60` | integer `10..200` | base lifespan in sim days before genome/hash scaling |
| `TOWN_GESTATION_DAYS` | `gestationDays` | `4` | integer `1..30` | conception → birth in sim days |
| `TOWN_HUMAN_CHILD_DAYS` | `childDays` | `3` | integer `1..30` | child stage duration (birth → teen) |
| `TOWN_HUMAN_TEEN_DAYS` | `teenDays` | `6` | integer `1..30` | teen stage duration (teen → adult) |
| `TOWN_HUMAN_COURTSHIP_DAYS` | `courtshipDays` | `2` | integer `0..30` | courtship before marriage |

Other fixed tuning constants (`content.ts`):

- `HUMAN_HOUSEHOLD_MAX_SIZE = 8` (18 homes → max 144 residents; births/merges
  defer when the home has no room).
- `HUMAN_TWINS_CHANCE = 0.04` (4% deterministic twin conceptions).
- `HUMAN_ELDER_FRACTION = 0.75` (elder at 75% of individual lifespan).
- `HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS = 8` (no founder dies within the
  first 7 days; default 5-day behavior stays at ~50 residents).
- `HUMAN_LIFECYCLE_MINUTE = 360` (daily lifecycle processing at 06:00 game
  time; not at midnight, so the 7-day snapshot boundary stays pre-lifecycle).
- `HUMAN_BIRTH_COOLDOWN_DAYS = 2` (after birth, before conceiving again).
- `HUMAN_CONCEPTION_BASE_CHANCE = 0.28` per married couple per day before
  moderation factors.

Compressed timescale at defaults: child 0–3d, teen 3–9d, adult 9d–~32–60d,
elder at 75% lifespan, death at lifespan (~42–80 days depending on metabolism
and deterministic ±6% variation). Founder aging uses the same day counter;
first daily processing is day 2 06:00. Population target = initial resident
count; hard cap = `max(20, initial, round(initial * 1.35))` (68 for default 50).

## Founder initialization (50 default founders, backward compatible)

`planResidents` now also produces deterministic `lifecycle` and `family` per
plan (`founderResidentLifecycle`, `founderResidentFamily`):

- **Sex**: `hash32(seed, index, hashString(id), 0x5e6) % 2` (`female` even,
  `male` odd); default 50 → 24 female / 26 male.
- **Lifespan**: `lifespanDays * (1.25 - 0.5*metabolism) * (0.94 + 0.12*u)`,
  where `u` is a deterministic seed/id hash in `[0,1)`, `metabolism` is the
  `ResidentGenome` phenotype 0..1. Defaults ≈42–80 days; low metabolism lives
  longer.
- **Age by role ageGroup** (consistent with `ageGroupForRole`):
  - child: `childDays * (0.12 + 0.58*u)` → default ~0.36–2.1 days.
  - teen: `childDays+0.2 .. childDays+teenDays-0.25` → default ~3.2–8.75 days.
  - adult: `childDays+teenDays+0.25 .. min(elderDays-1, adultAge+10)` →
    default ~9.25–17–19 days.
  - elder: `elderDays+0.25 .. max(elderDays+0.25, lifespanDays-8)` with
    remaining lifespan at least 8 days.
- **Family**: all founders start single (`spouseId=null`, `marriageTick=null`,
  `widowed=false`, no courtship), generation 0, no kin (`parentIds=[]`,
  `childrenIds=[]`), `homeId` synced with founder `ResidentInfo.homeId`.
  Founder genomes/lineages (`resident-L<n>`) are unchanged.

No founder roles, homes, ids, names, preferences or schedules changed, so
existing roster/household/home/AI tests remain valid. `planResidents` output is
deterministic; founder lifecycle/family are included in `ResidentPlan`.

## Daily lifecycle mechanics (`human-system.ts`)

Daily processing runs once per day when `clock.day > lastLifecycleDay` and
`minuteOfDay >= 360` (06:00), then `lastLifecycleDay = clock.day`. Due births
are checked every tick after daily processing. Order inside the daily pass:

1. **Aging**: every living resident's `ageTicks += TOWN_TICKS_PER_DAY`; `lifeStage` is
   recomputed from `ageTicks`/`lifespanTicks`. If `ageTicks >= lifespanTicks`
   the resident is queued for old-age death (no transition).
2. **Old-age death** (see below).
3. **Stage transitions**:
   - child → teen: role `student`, `ageGroup="teen"`, `workplaceId="school"`.
   - teen → adult: marked `ageGroup="adult"`, assigned a worker role in job
     succession (below).
   - adult → elder: role `retiree`, `ageGroup="elder"`, `workplaceId=null`,
     active courtship cleared, worker role vacancy recorded.
   - Bounded `resident-aged` event (cooldown 40) for each transition (budget
     permitting).
4. **Courtship/marriage**.
5. **Job succession** (new adults, vacancies, essential coverage, rebalance).
6. **Conception** for married adult couples.
7. Every tick: **due births** (and deferred-pregnancy retry).

### Courtship & marriage

- Eligible: living, `lifeStage === "adult"`, `spouseId === null`,
  `courtshipPartnerId === null` (widowed adults may remarry), opposite sex,
  not close kin (`areCloseKin`: no parent/child/self/sibling shared-parent
  relation), not already in a valid courtship.
- Daily pairing is deterministic and periodic (no spatial requirement; social
  venue preference is an affinity signal). Pair score
  (`courtshipCompatibilityScore`):
  `hash(seed,day,idA,idB)*1.5 + 2.5*(A friends B) + 2.5*(B friends A)
   + 0.35*(same household) + 0.4*(same trait) + 0.3*(same favorite social
   place) - ageGapDays/30 - 0.5*|sociabilityA - sociabilityB|`.
  Candidates sorted by score descending, tie by pair key; greedy disjoint
  selection up to `max(1, round(singleAdults * 0.12))` new pairs/day. Pairs get
  reciprocal `courtshipPartnerId`/`courtshipStartTick`.
- A courtship progresses when still valid after `courtshipDays * TOWN_TICKS_PER_DAY` ticks
  (default 2 days → earliest marriage day 4 06:00). Invalid courtships
  (death, stage change, kin, marriage) clear both sides.
- `marryResidents` requires both still single/adult/opposite sex/not kin;
  chooses shared home:
  - if same home: no move;
  - otherwise consider keeping each partner's home, moving the other partner
    (plus their living co-resident spouse/minor children group) if occupancy +
    group size ≤ `HUMAN_HOUSEHOLD_MAX_SIZE`; keep the home with minor children
    if possible, otherwise lower occupancy;
  - if neither home fits, scan `home-01..home-18` for a home that fits both
    groups (empty/free homes preferred by low occupancy/id order);
  - if no home fits, marriage is deferred (courtship remains) until a later day.
- On marriage: reciprocal `spouseId`, `marriageTick`, `widowed=false`,
  courtship cleared, both `homeId`/`household`/`family.homeId` synced, spouse
  added to both `friends` lists, `TownStats.marriages++`, `marriage` event
  (cooldown 10).

### Conception & pregnancy

Conception check runs daily for each living married female adult:
requirements: no active pregnancy, `tick >= reproductionCooldownUntilTick`,
husband living and male adult with reciprocal `spouseId`, same home, home room
> 0, living population < hard cap. Daily deterministic chance:

```
chance = 0.28
  * populationFactor
  * (0.45 + 0.55 * nutrition)        // nutrition = (hunger + thirst) / 200
  * (0.45 + 0.55 * mood)             // mood = (joy + (100-sadness) + 0.5*(100-fear)) / 250
  * (0.8 + 0.4 * temperament)        // avg sociability+diligence+(1-metabolism) of both parents
  * ageFactor                        // 0.55 if mother age >= 70% of elder threshold, else 1
```

`populationFactor`: `1` below target; above target linearly `1 - (live-target)/(cap-target)`
clamped `0.05..1`; `0` at/above cap (conception skipped). Pre-check also
returns 0 if home is full. Deterministic roll:
`hash32(seed, day, motherEid, fatherEid, 0xc0ce) / 2^32 < chance`.

Conception stores `pregnancy` on the mother with `dueTick = tick + gestationDays*TOWN_TICKS_PER_DAY`,
`conceivedTick`, `fatherId`, `fatherEntityId`, `fatherName`,
`fatherGenome = cloneResidentGenome(fatherGenome)` (deep clone, survives father
death/restore), `litterSize = 1` or `2` (4% deterministic twins via
`conceiveHumanLitterSize`). Mother's cooldown is set to
`dueTick + 2*TOWN_TICKS_PER_DAY` (birth cooldown). While pregnant she keeps normal needs/
schedule; no special pregnancy schedule.

### Birth

Checked every tick: a living female with `pregnancy !== null && tick >= dueTick`.
If home room < `litterSize` or the hard population cap would be exceeded, the
pregnancy is deferred (`dueTick = tick + townTicks(600)`, 6 game hours; 600 ticks at 2400/day); otherwise it
births the full litter (twins together).

For each child:
- New id allocated from persisted `TownDemography.nextResidentNumber` (`rNN`,
  zero-padded to at least 2 digits; skips any existing id).
- Name: father's surname (from saved `fatherName`; mother's if empty) preferred
  plus a `FIRST_NAMES` given name, selected deterministically by hash with
  retries over given names/surnames until the full name is unique among living
  residents; pool exhaustion fallback appends a deterministic suffix.
- `ResidentGenome`: `inheritResidentGenome` — per-locus Mendelian choice of
  one maternal and one paternal allele + per-allele mutation using
  `sim.mutationRate` (`TOWN_MUTATION_RATE`), bounded by `MUTATION_MAX_DELTA`;
  `generation = max(mother.generation, fatherGenome.generation) + 1`;
  `lineageId = mother.lineageId` (maternal lineage);
  `parentIds = [motherEid, pregnancy.fatherEntityId]`; `birthTick = tick`.
- Sex deterministic ~50/50 (`residentSexForBirth`).
- `ResidentLifecycle`: sex, `ageTicks=0`, `lifeStage="child"`, effective
  lifespan from child genome, no pregnancy/cooldown.
- `ResidentFamily`: `parentIds = [motherId, fatherId]`, `homeId` = mother's
  home, `childrenIds=[]`, single.
- `ResidentInfo`: role `"child"`, ageGroup `"child"`, `workplaceId=null`,
  home = parents' home, `household = homeHouseholdNumber(homeId)`.
- Preferences: `buildResidentPreferences(seed, residentNumber, info, roster,
  genome)` (genome-derived), then living parents and living siblings are
  added to `friends`; the child is added to living parents' and siblings'
  `friends`; `childrenIds` updated on living mother and father; needs start at
  `INITIAL_NEEDS`; emotions from `initialResidentEmotions`; spawned via
  `spawnResident` at the home door with `ResidentState` sleeping/sleep at home
  (same as founders), so it is a normal resident entity for spatial queries,
  behavior tree, social encounters, replication and snapshots.
- `TownStats.residentBirths++`, `residents` synced, `residentMaxGeneration`
  updated; `resident-born` event (cooldown 5, bounded; twins/share tick may
  emit one event due cooldown).
- Mother's `pregnancy` cleared; cooldown extended to at least
  `tick + 2*TOWN_TICKS_PER_DAY`.

### Death

Only cause currently: old age (`ageTicks >= lifespanTicks` at daily +1 day).
Old-age death:

1. Surviving spouse (if not dying this tick): `spouseId=null`, `widowed=true`,
   courtship cleared; home stays with spouse.
2. Remove deceased from living parents' `childrenIds`; children keep
   historical `parentIds`.
3. Home inheritance if no surviving spouse: oldest living adult child (by
   `ageTicks` desc, then resident id) may move into the deceased's home along
   with their co-resident spouse/minor children if it fits
   (`HUMAN_HOUSEHOLD_MAX_SIZE`). If no child or no room, nothing moves; an
   empty home simply becomes available to later marriage placement.
4. Worker role vacancy is recorded for job succession (with the deceased's
   `childrenIds` for family job inheritance).
5. Entity is destroyed (`world.destroyEntity`), removing it from all indices,
   spatial hash and AI lookups; `TownStats.residents--`,
   `residentDeaths++`, `residentOldAgeDeaths++`.
6. `resident-died` event (cooldown 10, payload includes resident id/name,
   cause `"old_age"`, ageDays, generation, homeId, sex).

### Job / role system and succession

Roles are the existing 17 `ResidentRole`s; worker roles are the 14 non
`student/child/retiree` roles (`WORKER_ROLES`). Initial role targets are
`initialResidentRoleCounts(initialResidentCount)` from `ROLE_TEMPLATE` (for 50:
33 worker slots including 8 farmer, 4 guard, 2 teacher, 1 doctor, 1 tailor,
1 stablehand, etc.). `ResidentInfo.workplaceId = ROLE_DEFS[role].workplaceId`.

Daily job succession (after stage transitions, before next resident tick):

- **Named vacancies** (from deaths/retirements; roles under target): oldest
  living adult child of the former holder inherits the role if their current
  worker role has more than one holder (so their old role stays staffed);
  `assignRole` updates role/workplace/ageGroup.
- **New adults** (teen→adult): prefer an underfilled parental role (family
  job inheritance), else the largest underfilled worker-role deficit, else a
  deterministic role hash (or parent role if no deficit).
- **Essential coverage**: for every target role with living count 0, reassign
  a worker from a role with >1 holder (preferring above-target surplus, then
  larger role, then resident id order).
- **Rebalance**: underfilled target roles are filled from above-target
  surplus roles (>1 holder) up to bounded loops, keeping role counts near
  targets without ever dropping a role to zero when avoidable.

For the default 50-resident town `missingWorkerRoles` stays empty over 5/30/
60-day lab runs; all 14 worker roles remain staffed.

## Schedules, behavior tree, relations and AI

- Stages map directly to existing roles/schedules: child (`child`, school
  09:00–12:00, no work), teen (`student`, school 08:30–14:30, no work),
  adult (worker role shift/workplace or `retiree` after elder transition),
  elder (`retiree`, no workplace). Existing behavior tree (`brains.ts`) needs
  no special case: dynamic residents are queried each tick, routines built
  from current `ResidentInfo`, friends looked up by map, and children/teens
  never run a work branch because their role has no shift. Newborns start
  sleeping/sleep at home and behave like any child resident.
- Social encounters, occupancy/company/friend needs, preferences and emotions
  include new residents automatically; death removes them before the resident
  system runs.
- AI observation `TownAIObservation.resident` adds fields: `sex`, `lifeStage`,
  `ageDays`, `spouseId`, `spouseName`, `childrenCount`, `parentIds`, `pregnant`,
  `pregnancyDueDay` (existing fields unchanged); the system prompt mentions
  lifecycle/family guidance. `TownAIService` prunes assigned entity ids that
  died/disappeared in `poll()` (updating `TownAIStats.assigned`), skips any
  missing entity, and ignores late in-flight results via existing
  `hasEntity`/`applyAiDecision` guards. New births stay on the behavior tree
  unless explicitly selected (selection is resolved at service construction).
- `content` join payload is now built from the current living residents and
  current wildlife/domestic counts (fresh joins identical to before; later
  joins see births/deaths). `content.roles` is unchanged.

## Persistence, determinism and offline evolution

- All new components (`ResidentLifecycle`, `ResidentFamily`, `TownDemography`)
  are `replicated: true, persist: true` and plain JSON. Snapshot restore
  preserves sex/age/stage/lifespan/pregnancy with deep-cloned paternal genome,
  spouse/courtship/children/household links, nextResidentNumber and
  lastLifecycleDay. Transient `ResidentMotion` is still lazily rebuilt.
- Newborn ids are deterministic from `TownDemography.nextResidentNumber`;
  world entity ids still come from the core monotonic entity counter persisted
  by snapshots. Two identical fresh runs produce byte-identical snapshots
  (tested over 60 simulated daily steps).
- Offline advance (`advanceTownOffline`) stays closed-form and pause-style:
  - `TownClock`/`TownWeather` advance to `toTick`, `TownRuntime` dropped,
    expired directives removed, transient motion removed, `TownForage`
    biomass frozen and `lastRegrowthDay` moved to the new day (existing
    frontier behavior unchanged).
  - Human aging pauses (`ageTicks` unchanged); pregnancy `dueTick` and
    `conceivedTick`, `reproductionCooldownUntilTick` and `courtshipStartTick`
    are shifted to preserve their remaining duration at `toTick`; marriage
    history (`marriageTick`) is unchanged.
  - `TownDemography.lastLifecycleDay` is aligned to the resume clock
    (`clock.day` if resumed at/after 06:00, else `clock.day - 1`, only moving
    forward) so the next daily lifecycle runs at the next 06:00 boundary with
    no backlog aging/births/deaths burst. No events, stats or entity changes
    happen offline; O(residents) work, bounded regardless of offline length;
    `WorldHost` offline caps still apply. Full online-vs-offline parity is not
    expected because biological processes are paused by design.

## Events and lab metrics

New bounded town events via `emitTownEvent` (shared `MAX_TOWN_EVENTS_PER_TICK
= 4` budget and per-kind cooldown in `TownRuntime`):

| Kind | Cooldown | Emitted when | Payload highlights |
|---|---|---|---|
| `marriage` | 10 | couple marries | `residentId/Name`, `spouseId/Name`, `homeId`, `marriageTick` |
| `resident-aged` | 40 | child→teen, teen→adult, adult→elder | `residentId/Name`, `fromStage`, `toStage`, `ageDays`, `role` |
| `resident-born` | 5 | birth(s) | `residentId/Name`, `motherId/Name`, `fatherId/Name`, `sex`, `generation`, `homeId`, `birthTick`, `twins` |
| `resident-died` | 10 | old-age death | `residentId/Name`, `cause: "old_age"`, `ageDays`, `generation`, `homeId`, `sex` |

Animal `birth`/`death` events remain unchanged. Existing event budget/cooldown
tests still pass; long-run event counts are lower than raw births/deaths
because of bounded cooldown/budget (see lab numbers below).

`TownStats` additive fields: `residentBirths`, `residentDeaths`,
`residentOldAgeDeaths`, `marriages`, `residentMaxGeneration`.

`scripts/town-sim.ts` additive metrics (existing fields unchanged):

- `TownSimSummary.stats` exposes the final `TownStats` (cumulative human/animal
  births, deaths, marriages, max generations).
- `TownResidentSample` adds `ageGroup`, `sex`, `ageDays`, `generation`,
  `spouseId`, `childrenCount` (existing fields preserved).
- `TownResidentLifecycleSummary` on day metrics, summary, trace samples:
  - `population`, `ageGroups {child,teen,adult,elder}`, `sex {male,female}`,
    `generations {min,max,mean,maxGeneration,counts}`,
    `households` (occupied homes), `couples` (living married pairs),
    `pregnancies`, `occupations` (all roles), `targetOccupations` (initial
    template targets), `missingWorkerRoles`.
- `TownInvariantReport`: `residentCountMismatch` now checks live residents vs
  `TownStats.residents` (configured count no longer fixed), plus
  `residentCountOverCap` and `invalidResidentLifecycles`.
- `formatDayLine` adds `life[child=..,teen=..,adult=..,elder=..]`,
  `gen=min..max(mean=..)`, `hh=`, `couples=`, `preg=`, `rb=`, `rd=`,
  `marriages=`; `formatSummary` adds `residents lifecycle:`,
  `resident generations:`, `resident occupations:` lines.
- Event counts now include `town-event.resident-born`,
  `town-event.resident-died`, `town-event.marriage`,
  `town-event.resident-aged`.

## Tests

New `tests/town/human-lifecycle.test.ts` (10 tests):

1. Founder lifecycle/family determinism, role/age consistency, sex balance,
   lifespan derivation/range, stage boundary helpers.
2. Aging stage transitions, new-adult job assignment, retirement, old-age
   death/cleanup stats, bounded events/cooldown budget.
3. Courtship → marriage (reciprocal spouse links, shared home, friend links),
   pregnancies only for married adult couples, no births/deaths in first 7 days.
4. Natural conception with saved paternal genome; snapshot mid-pregnancy
   restore; father dies before due birth; birth names/home/genome lineage/
   Mendelian alleles; mutation helper bounded/deterministic; twins/litter bounds.
5. Child/teen school schedule (studying at school, never working) and elder
   retirement behavior.
6. Old-age death cleanup, surviving spouse widowed, home+job inherited by adult
   child, fallback donor coverage when no child, essential role coverage.
7. Offline pause/shift boundedness (60-day offline jump: no stats/entity
   change, timer shifts, no backlog on resume).
8. 60-day deterministic fast-forward stability: identical snapshots across
   fresh runs, population 25..68, births/deaths/marriages, generations >= 2,
   all age groups present, home sync/capacity, essential worker roles staffed.
9. Mid-marriage and mid-childhood snapshot restore + human option validation.
10. AI observation lifecycle fields and dead assigned-resident cleanup.

Existing test updates (and why):

- `tests/town/map.test.ts`: `parseTownGameEnv` expected object now includes
  the five new env fields; added validation cases for the new env vars.
- `tests/town/perf.test.ts`: first full-state bytes ceiling changed
  `300_000` → `350_000` because replicated `ResidentLifecycle`/`ResidentFamily`
  add ~15 KB for 50 residents (actual ~310,026 B); snapshot `400_000` bound
  unchanged and still passes.
- `tests/town-sim.test.ts`: added assertions for new lifecycle metrics,
  trace resident fields, invariant fields, and new formatted summary lines.

All town tests: **13 files, 102 tests** (`pnpm exec vitest run tests/town
tests/town-sim.test.ts`) pass. During implementation `pnpm typecheck` and
`pnpm build` passed after the lifecycle changes; later full-repo runs were
blocked only by concurrent-lane edits (`tests/chaos-recovery.test.ts`)
outside this scope, and full `pnpm test` passed 776/777 with the one failure
in the unrelated concurrent `tests/world-server.test.ts` sync-exception test.

## Measured lab results

Measured on Node 22, 20 tps, local machine, default seed `0x70a1d0`,
50 residents + 100 wildlife + 60 domestic (timings vary with load; invariants
are zero across all samples; observer visitor included in entities/snapshots):

| Run | Ticks | ms/tick | Elapsed | Snapshot bytes | End entities | End residents | Resident births / deaths / marriages (cumulative stats) | Max resident gen |
|---|---|---|---|---|---|---|---|---|
| 5 days | 12,000 | 1.466 | 17,588 ms | 275,633 | 261 | 50 | 0 / 0 / 7 | 0 |
| 30 days | 72,000 | 1.573 | 113,238 ms | 240,868 | 219 | 66 | 22 / 6 / 26 | 1 |
| 60 days | 144,000 | 1.514 | 217,974 ms | 236,743 | 220 | 45 | 41 / 46 / 36 | 2 |

Details:

- **5-day run**: resident ageGroups `{child:0, teen:6, adult:38, elder:6}`,
  households 18, couples 7, pregnancies 4, generations `{0:50}`,
  `missingWorkerRoles=[]`; resident events `marriage=2`, `resident-aged=4`,
  `resident-born=0`, `resident-died=0` (event cooldowns suppress some);
  needs avg `{hunger 69.22, thirst 45.00, energy 41.06, social 76.72,
  hygiene 48.28}`, emotions avg `{fear 4.26, joy 67.84, anger 19.30, sadness
  7.52, disgust 14.34}`; animal events unchanged in scale (`birth=50,
  death=14, hunt=16`). Default behavior remains ~50 residents with no births/
  deaths and healthy needs/emotions.
- **30-day run**: population trajectory 50 → 66 (day 30; capped ≤68), ageGroups
  `{child:0, teen:3, adult:50, elder:13}`, generations `{0:44, 1:22}`
  (min 0, max 1, mean 0.333), households 13, couples 26, pregnancies 1,
  `missingWorkerRoles=[]`; events `marriage=16`, `resident-born=10`,
  `resident-died=5`, `resident-aged=25`; needs avg `{hunger 64.89, thirst
  47.17, energy 42.88, social 76.35, hygiene 58.21}`, emotions avg `{fear
  2.71, joy 68.68, anger 49.39, sadness 7.98, disgust 34.09}`; invariants ok.
- **60-day run**: population trajectory 50 → 66 (d30) → 59 (d45) → 45 (d60);
  ageGroups `{child:1, teen:8, adult:21, elder:15}`, generations `{0:4,
  1:25, 2:16}` (min 0, max 2, mean 1.267), households 10, couples 15,
  pregnancies 0, `missingWorkerRoles=[]`; events `marriage=26`,
  `resident-born=25`, `resident-died=27`, `resident-aged=53`; needs avg
  `{hunger 70.00, thirst 42.02, energy 43.67, social 81.44, hygiene 50.78}`,
  emotions avg `{fear 6.60, joy 68.49, anger 18.51, sadness 6.18, disgust
  13.56}`; invariants ok; multiple generations + succession (all 14 worker
  roles staffed by 21 adults). No extinction/explosion; housing capacity and
  population cap bound growth; population remains below target at day 60
  (45), with 41 births and 46 old-age deaths cumulative.

Note: the 60-day fast-forward test in `human-lifecycle.test.ts` jumps daily
06:00 ticks; full lab runs above simulate every tick including needs/emotions.
`ms/tick` remains well under the ~3 ms/tick target and slightly below the
pre-lifecycle 5-day baseline (~1.60–1.71 ms/tick).

## Limitations & integration notes for `docs/town.md`

- Couples are opposite-sex only; no same-sex/configurable pairing switch yet.
- No divorce, illness, starvation/maternal mortality, stillbirth, fertility
  treatment or inherited wealth; death is old age only. Widowed residents can
  remarry through the same courtship logic.
- Children have no separate infancy stage: newborns are `child` role and follow
  the existing child school/play schedule immediately. No childcare need or
  parent escorting requirement.
- Home ownership is occupancy-based (no deed registry): surviving spouse keeps
  the home; otherwise oldest adult child may move in when space allows; empty
  homes are available to later marriage placement (marriage prefers partner
  homes with room, then searches all homes for capacity).
- Names use the existing Chinese single-character surname pool × given-name
  pool (preferred father surname); uniqueness is checked among living residents.
- AI assignment is snapshot-at-service-start; newborns stay behavior-tree
  driven unless a future service supports dynamic `all` refresh. Dead assigned
  residents are pruned safely on polling.
- Offline evolution pauses human biology and shifts timers rather than running
  an online-equivalent closed form; parity tests cover deterministic fresh runs
  and snapshot restore, not online-vs-offline identity.
- To integrate into `docs/town.md`, insert this content under Residents/
  Components/Systems/Persistence/Events/Lab/Limitations; update the existing
  component table rows for `ResidentInfo`? (unchanged), `ResidentGenome`
  (now human births implemented, remove "foundation only/fixed roster"
  wording), add new component rows, update `TownStats` shape, system order
  (`humanLifecycleSystem` after ecology before resident), event table rows,
  offline bullet, lab metrics/benchmark table, and limitations paragraphs that
  currently say human births/aging are not implemented.
