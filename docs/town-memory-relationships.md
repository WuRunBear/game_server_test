# Town — long-term memory, dynamic relationships and skill growth (roadmap 1.7)

This document accompanies backlog item 1.7 in `games/town`. It is self-contained
and written to be merged into `docs/town.md` once the dashboard lane finishes.
Everything is deterministic, code-first TypeScript; there are no new
dependencies, no wall-clock time and no `Math.random`. Day-based timings use
live `TOWN_TICKS_PER_DAY` (default 2400; realtime `1728000` — see
`docs/town.md` §Time-scale decoupling); per-tick skill practice rates are
scaled by `townRate` in `skills.ts`.

## Files and data flow

New source modules:

| File | Contents |
|---|---|
| `games/town/memory.ts` | bounded episodic memory component helpers, record/consolidate/forget/retrieve/bias/decay/offline aging |
| `games/town/relationships.ts` | bounded relationship edge helpers, initial ties, classification, social encounter appraisal, decay/prune, dynamic friend/rival helpers, offline aging |
| `games/town/skills.ts` | skill ids/mapping, founder/newborn skill builders, learning-rate/diminishing-return formulas, progress arithmetic, offline practice |
| `games/town/social-system.ts` | `createSocietySystem(sim)`, per-tick skill practice, daily decay/co-working/recall pass, marriage/birth/death hooks, meal/shelter/favorite/work memory helpers |
| `tests/town/memory-relationships.test.ts` | memory/relationship/skill unit + live integration + offline/restore/AI + 30-day small lab tests |

New exported component tokens (all `replicated: true, persist: true`, plain
JSON, registered in `ALL_TOWN_COMPONENTS`):

- `ResidentMemory` (resident)
- `ResidentRelationships` (resident)
- `ResidentSkills` (resident)

`ResidentMotion` (transient, `persist: false`) gains `skillAcc:
Partial<Record<SkillId, number>>` for fractional practice accumulation, like
the existing need/emotion accumulators. `TownStats` gains additive counters.
`buildTownContentPayload` gains additive `skills`, `memoryKinds`,
`relationshipKinds` and `roles[].primarySkill`. New helpers are re-exported from
`games/town/index.ts`.

## Components

### `ResidentMemory` (persisted, replicated)

```ts
interface MemoryRecord {
  tick: number;          // absolute world tick (record/last consolidation)
  kind: MemoryKind;      // social|conflict|help|work|study|meal|leisure|shelter|wedding|birth|death|milestone
  importance: number;    // integer 1..100
  valence: number;       // integer -100..100 (positive pleasant, negative unpleasant)
  placeId?: string;      // <=40 chars when present
  residentIds?: string[];// sorted unique stable resident ids (<=32 chars each)
  summary?: string;      // optional <=80 char text for major events
}
interface ResidentMemoryComponent {
  memories: MemoryRecord[]; // bounded 0..MEMORY_MAX_ENTRIES = 24
  lastDecayDay: number;     // last simulated day daily pass ran
}
```

Only major life events store `summary`; routine memories are compact plain
objects with derived summaries at read time (`memorySummaryLine`). Memory
records may reference dead resident ids safely (retrieval and summaries only
use ids/place/kind; no live lookup is required).

### `ResidentRelationships` (persisted, replicated)

```ts
interface RelationshipEdge {
  id: string;            // other resident stable id, never self
  familiarity: number;   // 0..100
  trust: number;         // 0..100
  affection: number;     // 0..100
  conflict: number;      // 0..100
  lastContactDay: number;// simulated day of last meaningful contact
}
interface ResidentRelationshipsComponent {
  edges: RelationshipEdge[]; // bounded 0..RELATIONSHIP_MAX_EDGES = 24
  lastDecayDay: number;
}
```

Edges are directed; reciprocal interaction updates both residents' edges.
Scores are clamped integers 0..100.

### `ResidentSkills` (persisted, replicated)

```ts
type SkillId = "farming"|"cooking"|"fishing"|"trade"|"guarding"|"care"|
  "teaching"|"crafting"|"clerical"|"husbandry"|"learning"|"social";
interface ResidentSkillsComponent {
  // Missing key = 0. Levels are integer 0..100; progress is integer 0..99
  // hundredths of a level toward the next level.
  levels: Partial<Record<SkillId, number>>;
  progress: Partial<Record<SkillId, number>>;
}
```

Only practiced skills are stored as keys, which keeps newborn/child snapshots
very small. `SKILL_META` in `games/town/content.ts` provides English/Chinese
labels for content payloads and future UI.

### Additive `TownStats` fields

```ts
memoriesRecorded: number;      // recorded calls accepted (new or consolidated)
memoriesForgotten: number;     // entries dropped by decay/age/capacity eviction
friendshipsFormed: number;     // directed edges newly classified friend/close_friend
conflicts: number;             // conflict social encounters
skillLevelUps: number;         // total skill level increases across residents
relationshipEdgesFormed: number; // new runtime edges (not initial planner edges)
relationshipEdgesPruned: number; // removed by decay/prune/capacity/death cleanup
```

Existing counters and `TownStats` semantics are unchanged. Default stats,
`updateTownStats` change detection and `scripts/town-sim.ts` fallback stats all
include the new fields.

## System order and daily cadence

```text
1. clockSystem
2. ecologySystem
3. humanLifecycleSystem   (daily aging/courtship/marriage/birth/death)
4. societySystem          (NEW; memory/relationship/skill practice + daily pass)
5. residentSystem
6. animalSystem
7. visitorSystem
```

The society system runs after human lifecycle so birth/marriage/death hooks are
already applied and new residents exist; it runs before resident/animal systems
so skill/emotion/relationship effects are visible to behavior in the same tick.

Per tick the society system:

1. Ensures missing `ResidentSkills`/`ResidentMemory`/`ResidentRelationships`
   components (lazy fallback for manually built worlds; normal spawns already
   have them).
2. Computes the highest `teaching` skill among working teachers at `school`.
3. Iterates residents: if `activity === "working"` at their workplace, practices
   the role primary skill; if `activity === "studying"` at `school`, practices
   `learning` with teacher bonus. Fractional gain accumulates in transient
   `ResidentMotion.skillAcc`; integer hundredths are applied to persisted
   progress/levels only when a whole hundredth is available.
4. Any resident whose `lastDecayDay < clock.day` is queued for the daily pass:
   - memory importance/valence decay + age/capacity forgetting;
   - bounded daily memory recall emotion tint (`nudgeEmotions`);
   - relationship decay/pruning + dead-edge safety sweep;
   - light co-working bonds between same-workplace workers.
5. Writes one batched `TownStats` update for that tick's level-ups/forgotten
   memories/edge changes.

Initial founder relationships/skills and empty memories are built by
`planResidents` and attached in `spawnResident`. `ResidentPreferences.friends`
remains unchanged for legacy tests and the existing dashboard; runtime behavior
uses dynamic relationship rankings with static friends as initial ties/fallback
when relationship data is absent.

## Memory mechanics

Constants (`games/town/memory.ts`):

- `MEMORY_MAX_ENTRIES = 24`
- `MEMORY_CONSOLIDATION_TICKS = 2 * TOWN_TICKS_PER_DAY` (2 simulated days; 4800 at the default)
- `MEMORY_DECAY_GRACE_DAYS = 2`, `MEMORY_DAILY_IMPORTANCE_DECAY = 1`
- `MEMORY_MAX_AGE_DAYS = 45`, `MEMORY_LOW_IMPORTANCE = 10`
- `MEMORY_RECALL_BIAS_DAYS = 30`, `MEMORY_AI_SUMMARY_LIMIT = 5`
- `OFFLINE_MAX_AGED_DAYS = 120`

Recording (`recordResidentMemory(world, eid, input)`):

- Normalizes tick/importance (`1..100`)/valence (`-100..100`), optional
  `placeId`/sorted unique `residentIds`/<=80-char `summary`; missing memory
  component or dead entity is a no-op.
- **Consolidation**: for kinds `social`, `conflict`, `help`, `work`, `study`,
  `meal`, `leisure`, `shelter`, if an existing entry has the same kind, same
  placeId (including both absent), same resident-id set and lies within
  `MEMORY_CONSOLIDATION_TICKS`, merge: tick = newest, importance =
  `min(100, max(old,new)+2)`, valence = `round(old*0.4 + new*0.6)`, keep/replace
  optional fields. Major memories (`wedding`/`birth`/`death`/`milestone`) never
  consolidate.
- **Capacity**: when over 24, sort by retention score
  `importance * (0.55 + 0.45 * (1 - min(1, ageTicks / (45d))))` (ties: newer tick
  wins), keep top 24, count evictions as forgotten.
- Increments `TownStats.memoriesRecorded` on every accepted record
  (new or consolidated) and `memoriesForgotten` for evictions.

Daily forgetting (`decayMemoryComponent` on day change, `daysPassed = day -
lastDecayDay`):

- For entries with `ageDays > 2`: importance `-= daysPassed`, valence moves
  toward 0 by `daysPassed` (clamped).
- Drop when importance `<= 0` or (`ageDays >= 45` and importance `<= 10`);
  enforce capacity again.
- Sets `lastDecayDay`.

Retrieval helpers (exported): `recentMemories`, `importantMemories`,
`topMemoriesForRecall` (recall score `importance*0.7 + recency*30` where
recency is linear over 30 days), `positiveMemories`, `negativeMemories`,
`memoriesAboutPlace`, `memoriesAboutResident`, `memoryPlaceBias`,
`memoryPlaceBiasMap`, `memoryPersonBias`, `memoryEmotionDelta`,
`memorySummaryLine`.

**Behavior/emotion feedback**:

- **Place bias**: weighted valence sum of memories for a place, scaled and
  clamped to `[-1, 1]` (`memoryPlaceBias`). Brain place weighting multiplies
  candidate weight by `clamp(1 + bias*0.5, 0.4, 1.6)` when a bias map is present.
- **Person bias**: same weighted valence for memories referencing a resident,
  clamped `[-1,1]`, used in social encounter quality (`*0.25`).
- **Daily recall tint**: top 3 recall memories weighted by importance/recency;
  weighted valence `>= 0.25` adds joy +1..2, `<= -0.25` adds sadness +1..2; a
  conflict memory aged <=2 days adds anger +1, a death memory aged <=2 days adds
  sadness +1 (bounded per axis to 2 via `memoryEmotionDelta`).
- **AI/trace summary**: top 5 recall memories as compact objects with derived
  one-line summary strings, bounded to 120 chars.

**Recorded from real simulation events**:

| Source | Kind | Importance / valence notes |
|---|---|---|
| social encounter (`socializeEvent`) | `social` / `conflict` / `help` | outcome-specific; conflict `40..70` importance, negative valence; help `34`, positive; normal `18..40`, `10..60` |
| work/school arrival (`actionWorkOrSchool`) | `work` / `study` | importance 19/20; valence from role/learning skill, `diligent` trait, mood |
| meals (`recordMealEvent` via `eatAtPlace`/packed/AI eat) | `meal` | only dinner or favorite venue; importance 15/26, valence 10/24 |
| favorite social/leisure arrival | `social` / `leisure` | favorite place only; importance 24, valence 22 (leisure 14/12 for non-favorite helper) |
| weather shelter arrival | `shelter` | storm 26/-8, rain/other 19/-3 |
| marriage hook | `wedding` | couple importance 70 valence 70; friend/family guests 45/55 |
| birth hook | `birth` | parents 65/65-70; siblings 42/50 |
| death hook | `death` | qualifying survivors `40..95` importance, `-25..-90` valence by closeness |
| offline resume | `milestone` | one per resident per offline advance, importance 12 valence 0, short summary |
| social meal bond | — | no extra memory; familiarity/affection edge update |

## Relationship mechanics

Thresholds (`games/town/relationships.ts`):

- `RELATIONSHIP_MAX_EDGES = 24`
- friend: `affection >= 55 && trust >= 40 && conflict < 35`
- close friend: `affection >= 70 && trust >= 55 && conflict < 25`
- rival: `conflict >= 35`
- acquaintance: `familiarity >= 15`
- stranger otherwise.
- Classification precedence: `rival` → `close_friend` → `friend` →
  `acquaintance` → `stranger`.

Initial edges (`buildInitialRelationships`, deterministic, sorted by id, max
24, trimmed by retention score):

| Source | familiarity / trust / affection / conflict |
|---|---|
| static `ResidentPreferences.friends` | 48 / 48 / 60 / 0 (friend) |
| spouse | 70 / 65 / 75 / 0 (close friend) |
| parent/child family | 60 / 55 / 65 / 0 (close friend) |
| same household | 32 / 30 / 32 / 0 (acquaintance) |
| same workplace (worker roles, up to 4 sorted colleagues) | 24 / 24 / 18 / 0 (acquaintance) |
| newborn → living parent | 55 / 55 / 70 / 0 (close friend) |
| newborn → sibling | 40 / 40 / 50 / 0 (friend) |
| newborn → other housemate | 25 / 25 / 28 / 0 (acquaintance) |

Runtime updates (`applyRelationshipDelta` / `updateResidentRelationship`):
additive deltas, clamp 0..100, set `lastContactDay = day`, create edge if
missing (counts `relationshipEdgesFormed`), trim over capacity by retention
score `familiarity*0.3 + trust*0.35 + affection*0.35 - conflict*0.25` (weakest
evicted, counts `relationshipEdgesPruned`), increment `friendshipsFormed` when
classification crosses from non-friend to `friend`/`close_friend`.

Social encounter quality (`evaluateSocialEncounter`, deterministic hash
jitter):

```text
edgeBias(edge) =
  ((affection-35)/65)*0.25 + ((trust-30)/70)*0.15
  - (conflict/100)*0.9 + ((familiarity-40)/60)*0.05
mood(emotions) = (joy*0.7 - anger*0.85 - sadness*0.5 - fear*0.25 - disgust*0.35)/100
quality = clamp(
  0.14
  + (edgeBias(A→B) + edgeBias(B→A))/2
  + ((socialSkillA + socialSkillB)/200)*0.35
  + ((moodA + moodB)/2)*0.25
  + (same trait ? +0.05 : 0) - |sociabilityA - sociabilityB|*0.06
  + ((memoryPersonBiasA(B) + memoryPersonBiasB(A))/2)*0.25
  + jitter(-0.12..+0.12),
  -1, 1)
```

Outcome branches:

| Branch | Condition | Deltas (both sides) | Memory |
|---|---|---|---|
| conflict | `quality <= -0.22` | familiarity +4, trust `-(8+6*severity)`, affection `-(10+10*severity)`, conflict `+(12+10*severity)` where `severity=clamp(-quality,0,1)` | kind conflict, valence `round(quality*70)` clamped -80..-20, importance `40..70`; emotions anger +8, joy -4, sadness +3; social need +1; `stats.conflicts++` |
| help | not conflict, `quality >= 0.42`, other in distress (`sadness>=40` or `fear>=50` or `anger>=45` or `disgust>=45`), helper `care>=40` or `social>=50` | familiarity +8, trust +9, affection +7, conflict -6 | kind help, valence 30..60, importance 34; helper joy +4/anger -2, other joy +6/sadness -4/fear -2; larger social boost |
| tense | `quality <= 0.02` (not conflict) | familiarity +3, trust -2, affection -3, conflict +4 | kind social, valence negative/0, importance 18; social +2, joy -1, sadness +1 |
| positive | other | familiarity +7, trust `3+round(quality*4)`, affection `4+round(quality*5)`, conflict -2 | kind social, valence `15+quality*45`, importance `18..40`; social boost `5 + friend?3 + min(2,round((socialA+socialB)/200))`, joy +2/+4 friend |

Both participants also practice `social` skill (base hundredths
`max(4, round(8 + max(0, quality)*8))`) and record the outcome memory at the
shared place. The existing emitted `social` event remains the gate for an
encounter (cooldown 25, per-tick event budget); a separate `relationship` event
(cooldown 80, payload `{residentId, otherResidentId, change, placeId}` with
`change` in `friend|close_friend|rival|conflict`) is emitted only when a notable
friendship/rival/conflict transition occurs and budget permits. No `memory`
event is emitted (major memories piggyback on `marriage`/`resident-born`/
`resident-died` events; existing events remain bounded by
`MAX_TOWN_EVENTS_PER_TICK = 4`).

Other relationship updates:

- **Shared meal** (`recordMealEvent` → `recordSharedMealBond`): when another
  resident is already eating/drinking at the same place, both edges gain
  familiarity +1 and (on even days) affection +1. No events.
- **Co-working** (daily pass): each workplace group sorted by id; each worker
  receives contact delta to next 2 colleagues: familiarity +1 daily, trust +1
  every 2nd day and affection +1 every 3rd day if conflict <= 10 (conflict
  <=10 also fades -1).
- **Marriage hook**: raises spouse bonds to familiarity >=75, trust >=70,
  affection >=80, conflict <=5; wedding memories as above; couple joy +8,
  sadness -4, fear -2; friends/family guests get wedding memory.
- **Birth hook**: connects newborn to living parents/siblings/housemates,
  raises reciprocal parent/sibling edges, birth memories and joy nudges.
- **Death hook** (before entity destroy): computes closeness (spouse 1.0,
  parent/child 0.85, sibling 0.7, otherwise
  `clamp((aff*0.5+trust*0.35+fam*0.15)/100 - conflict/300,0,1)`); qualifying
  survivors are family, friend/close_friend, or familiarity >= 15. They record
  a `death` memory (importance `40+closeness*55` capped 95, valence
  `-(25+closeness*65)`), receive sadness `round((5+closeness*18)*sensitivity
  *(1-careMitigation))`, joy loss `2+closeness*10`, small fear for spouse/child;
  `careMitigation = best living doctor's care skill / 100 * 0.25`. Edges to the
  deceased are removed (`relationshipEdgesPruned++`); deceased's own
  skills/memory/relationships vanish with the entity; memories referencing the
  dead id remain safe history.
- **Daily decay** (`decayRelationshipsComponent` on day change): conflict -1
  every 2 days; familiarity -1 every 2 days once idle >=2; affection -1 every 3
  days once idle >=3; trust -1 every 4 days once idle >=4 (idle = day -
  lastContactDay). Prune when `conflict===0 && idle>=14 && fam<=8 && aff<=15 &&
  trust<=15` or `fam<=1 && aff<=5 && trust<=5`; pruned count increments stats.
- **Dynamic friend/rival lists**: `dynamicFriendIds` ranks friend/close edges
  by `affection*0.5 + trust*0.3 + familiarity*0.2 - conflict*0.6` (fallback to
  static prefs when no edges); `closeFriendIds`; `rivalIds`. Brains use dynamic
  friends for place joining/social weighting, close friends only for sadness
  comfort (fallback favorite leisure), rival awake places penalize candidate
  weight ×0.45, and `isDynamicFriendOf`/`isRivalOf` drive friend-company need/
  emotion bonuses and rival anger/disgust appraisal. Existing
  `ResidentPreferences.friends` is untouched apart from legacy marriage/birth
  updates.

## Skills mechanics

### Role mapping (`ROLE_PRIMARY_SKILL`)

| Role | Primary skill | Role | Primary skill |
|---|---|---|---|
| farmer | farming | carpenter | crafting |
| baker | cooking | smith | crafting |
| fisher | fishing | clerk | clerical |
| shopkeeper | trade | tailor | crafting |
| merchant | trade | stablehand | husbandry |
| tavern_keeper | cooking | student | learning |
| guard | guarding | child | learning |
| doctor | care | retiree | null |
| teacher | teaching | | |

All workers also start with modest `social` and `learning` skills.
Retirees get a broad `social` skill and one deterministic hobby skill from
`farming/cooking/crafting/teaching/care/trade`.

### Initial values and learning

- Founder primary skill: `22 + hash%12 + round(diligence*6) + (diligent trait ? 2 : 0)`
  (roughly 22..42). Founder social: `12 + hash%10 + (socialite ? 6 : 0)`;
  learning: `8 + hash%8 + round(curiosity*4)`. Children/teens start small
  (learning/social ~2..20), children also tiny farming exposure. Newborns start
  with **no skill levels or progress** (`newbornResidentSkills()`), no
  inherited skills.
- Learning rate multiplier:
  `ageFactor * (prefs.trait==="diligent" ? 1.12 : 1) * (0.75 + 0.45*diligence + 0.2*curiosity)`
  with `ageFactor`: child 1.5, teen 1.3, adult 1.0, elder 0.55; diligence and
  curiosity are expressed genome phenotypes 0..1 (default 0.5 when genome
  missing).
- Diminishing returns: `diminishingFactor(level) = max(0.05, 1 - level/100)`.
- Practice rates (hundredths of a level per active tick):
  - work: `0.25` (role primary skill while `working` at own workplace)
  - study: `0.30` (learning while `studying` at school), multiplied by
    `1 + 0.35 * (best working teacher's teaching skill / 100)`
  - social encounters: `max(4, round(8 + max(0, quality)*8))` hundredths, once
    per encounter, scaled by learning rate/diminishing returns.
  - offline: `110` hundredths per simulated day for workers/students.
- Progress arithmetic: one level = 100 progress units; add integer hundredths,
  carry into `levels` (clamped 100), drop progress key at 0/level 100. Level-ups
  increment `TownStats.skillLevelUps`. Fractional per-tick gain lives in
  transient `ResidentMotion.skillAcc` (reset on restore/offline, like existing
  need/emotion accumulators).

### Observable effects

- **Work/study satisfaction**: resident emotion appraisal adds per tick while
  working: joy `+0.02*(skill/100)`, anger `-0.008*(skill/100)`, and for guards
  fear `-0.006*(skill/100)`; while studying: joy `+0.02*(skill/100)`, anger
  `-0.006*(skill/100)` (direct `updateResidentEmotions` callers without optional
  `workSkill`/`studySkill` are unchanged).
- **Teaching**: working teachers at school boost student `learning` practice
  as above.
- **Care**: living doctors' highest `care` skill mitigates grief sadness on
  death by up to 25%; `care` skill also enables `help` social encounters.
- **Job succession** (`human-system.ts`): family child candidates for a vacancy
  sort by role skill desc, then age desc, then resident order; essential
  coverage donors prefer higher target-role skill; rebalance donors prefer
  higher target-role skill; new-adult underfilled-role tie-break prefers higher
  skill. Assigning a worker role carries a small aptitude floor
  `min(45, round(learning*0.3) + 8)` to its primary skill (never lowers an
  existing skill). Essential roles remain staffed by existing succession and
  coverage passes.
- **Practice memories**: work/study arrival memories record valence informed by
  current skill, trait and mood.

## Behavior, AI, snapshot and offline integration

- **Brains**: dynamic friend/rival place lists, memory place bias in social/
  leisure weighting, close-friend-only sadness comfort, rival avoidance weight,
  and memory records on work/study/meal/shelter/favorite arrivals. AI
  directives still run through `ResidentDirective` unchanged; actions they take
  (meals etc.) can record memories via the shared action code.
- **AI bridge (`ai.ts`)**: `buildObservation` adds top-level:
  - `memories: { count, top: [{ day, kind, importance, valence, placeId?, residentIds?, summary }] }`
    (top 5 by recall score, compact summary strings);
  - `relationships: { edges, friends, closeFriends, rivals, top: [{ id, kind, familiarity, trust, affection, conflict }] }`
    (top 5 by score);
  - `skills: { top: [{ id, level }] (top 4), roleSkill: { id, level } | null, social, learning }`.
  The system prompt now mentions memories/relationships/skills in addition to
  existing preferences/emotions guidance. Invalid/fallback AI handling and dead
  resident pruning are unchanged; observations for dead/unknown entities are
  never built (`buildObservation` returns null as before).
- **Snapshot/restore**: all three components are persisted and restored
  verbatim; transient `ResidentMotion.skillAcc` is omitted like other scratch.
  A restored snapshot continues deterministically with bounded sizes; manually
  missing components are lazily initialized by the society system.
- **Offline (`advanceTownOffline`)**: for full simulated days elapsed
  (`floor((toTick-fromTick)/TOWN_TICKS_PER_DAY)`), capped to 120 days:
  - `offlineAgeMemory`: closed-form age decay, forgetting, capacity trim, plus
    one compact `milestone` reflection memory (`importance 12`, valence 0,
    summary `"resumed after N days away"`).
  - `offlineAgeRelationships`: loops the daily decay/prune rules up to 120 days
    and updates `lastDecayDay` to the resume day.
  - `offlineAgeSkills`: one simplified role/learning practice step per simulated
    day for workers/students using learning-rate/diminishing formulas, capped
    at level 100.
  - No events, no `TownStats` changes, no population/lifecycle replay (human
    aging/courtship/births remain paused with timers shifted as before), no
    unbounded loops; deterministic and safe after extreme jumps.
  - Major existing lifecycle memories age normally; offline does not fabricate
    births/deaths (consistent with paused offline demography).

## Stats, events, content, trace and lab metrics

- **`TownStats`** new counters listed above.
- **Events**: existing kinds unchanged; new optional `relationship` event
  (cooldown 80, bounded by shared 4/tick budget) on notable friendship/rival/
  conflict transitions with payload
  `{kind:"relationship", text, tick, residentId, otherResidentId, change, placeId}`.
  Social encounters still emit existing `social` events; major life events use
  existing `marriage`/`resident-born`/`resident-died` events. No per-memory
  event spam.
- **Content payload**: roles gain `primarySkill`; top-level gains
  `skills: [{id,label,zh}]`, `memoryKinds`, `relationshipKinds`.
- **Lab (`scripts/town-sim.ts`)**: `TownDayMetrics`, `TownSimSummary` and
  `TownTraceSample` gain `society`:
  ```ts
  society: {
    memories: { total, avgPerResident, maxPerResident, capacity, avgImportance, kinds: Record<string, number> },
    relationships: { edges, avgPerResident, maxPerResident, maxEdges, avgAffection, avgTrust, avgFamiliarity, avgConflict, friends, closeFriends, rivals },
    skills: { avgBySkill: Record<SkillId, number>, topSkills: [{id,avg}], avgRoleSkill, avgSocial, avgLearning, maxLevel },
    stats: { memoriesRecorded, memoriesForgotten, friendshipsFormed, conflicts, skillLevelUps, relationshipEdgesFormed, relationshipEdgesPruned }
  }
  ```
  `friendshipsFormed` and `conflicts` are cumulative counters; day-over-day
  deltas give new friendships/conflicts; `relationshipEdgesFormed`/
  `relationshipEdgesPruned` give new/dissolved edge counts (initial planner
  edges are not counted as formed). `TownResidentSample` adds `memoryCount`,
  `relationshipCount`, `friendCount`, `rivalCount`, `avgAffection`, `avgTrust`,
  `topSkill`, `roleSkill`, `socialSkill`. Trace samples include the aggregate
  `society` plus per-resident compact fields (topSkill cloned per sample).
  `formatDayLine`/`formatSummary` print a `society[...]` segment and three
  summary lines.
- **Lab invariants**: `TownInvariantReport` adds `invalidMemory`,
  `memoryOverCapacity`, `invalidRelationships`, `relationshipOverCapacity`,
  `relationshipsWithDeadEdges`, `invalidSkills`; `invariants.ok` requires all
  to be zero. Validation covers kinds/ranges/capacity, duplicate/self/dead
  edges, skill ids/ranges/progress 0..99.

## Client contract for future dashboard UI

The current `clients/town/index.html` was not modified and keeps working
(unknown replicated components are ignored; it still renders
`ResidentPreferences.friends`). The future UI can consume:

- **Per-resident replicated components** via state `upsert`:
  `ResidentMemory.memories[]` (`tick, kind, importance, valence, placeId?,
  residentIds?, summary?`), `ResidentRelationships.edges[]` (`id, familiarity,
  trust, affection, conflict, lastContactDay`), `ResidentSkills.levels` /
  `progress` keyed by `SkillId`. Missing skill keys mean 0. Relations may refer
  to dead resident ids only in memory `residentIds` (not in edges).
- **Derived labels**: `classifyRelationship(edge)` →
  `stranger|acquaintance|friend|close_friend|rival`; `SKILL_META[id].label/zh`;
  `MEMORY_KINDS`; `RELATIONSHIP_KINDS`; suggestion: color friends green, close
  friends gold, rivals red, acquaintances muted; memory valence sign drives
  positive/negative styling.
- **Content payload**: `skills` legend, `memoryKinds`, `relationshipKinds`,
  `roles[].primarySkill` for labels/tooltips.
- **Events**: `town-event` with `kind:"relationship"` payload fields above;
  existing `social` event payload unchanged with `friends` boolean.
- **AI observation** fields `memories`/`relationships`/`skills` (top-N compact)
  are safe to render in an inspector panel.
- **Lab/trace**: `society` aggregate in summary/day metrics/trace samples and
  new per-resident sample fields; `stats` counters for sparklines (memory
  total/importance, edges/friends/rivals/affection/trust, avgRoleSkill/max,
  formed/pruned/friendshipsFormed/conflicts/skillLevelUps). Existing trace
  fields remain stable; new fields are additive.

## Tests

`tests/town/memory-relationships.test.ts` covers:

1. Memory recording/consolidation/capacity/forgetting/retrieval/bias/AI
   summary/snapshot restore and place-rival weight effects.
2. Relationship initialization from static friends/family/housemates/
   co-workers, threshold classification, capacity trimming, positive/negative
   interaction updates, friendship/rival crossing, decay/pruning, deterministic
   social encounter appraisal (positive/conflict/help).
3. Live behavior: sadness comfort seeks a close friend's place; memory/place
   weighting; marriage hook memories/spouse bonds; natural marriage flow;
   newborn fresh skills/memory/parent edges; death grief memory + emotion +
   edge cleanup; skill-based job succession; updated `tests/town-sim.test.ts`
   assertions for `society` metrics/trace/invariants/formatting.
4. Skills: role mapping, founder determinism, newborn empty, age/genome/trait
   learning rate, diminishing returns/bounds, live work/study growth, teacher
   bonus data path, high-skill work joy/anger effect.
5. Live 1-day determinism (byte-identical memory/relationship/skill rows and
   stats across identical runs), snapshot restore mid-state continuation, AI
   observation/prompt fields, offline aging safety/determinism/extreme jumps,
   pure offline helpers, and a 30-day small-town lab run (6 residents, 0
   animals, `sampleEvery=2400` at the default 2400-ticks/day scale) checking invariants, bounds, evolution, healthy
   needs/emotions, performance and snapshot bytes.

Existing town suites (human lifecycle, preferences/emotions, AI, residents,
wellbeing, evolution, perf, lifecycle, animals, etc.) pass; `tests/town-sim.test.ts`
is extended with society/trace/invariant assertions.

## Measured lab numbers (default seed 0x70a1d0, Node 22, single process)

Commands:

```bash
pnpm exec tsx scripts/town-sim.ts --days 5 --json
pnpm exec tsx scripts/town-sim.ts --days 30 --json
```

### Default 5-day run (50 residents + 100 wild + 60 domestic)

- **Performance/size**: 12,000 ticks, **1.78–1.86 ms/tick** (~21.4–22.3 s), snapshot
  **397,817 B** (~388 KiB), 259 entities (50 residents, 207 animals: 123 wild /
  84 domestic). Existing 5-day baseline was ~1.60–1.71 ms/tick / 256.8 KB
  snapshot before the three new persisted components; default behavior remains
  healthy (`pnpm test` town suites pass).
- **Invariants**: all zero across 101 observations (`ok: true`, including new
  memory/relationship/skill counters).
- **Society**: memories total **719** (avg **14.38**/resident, max **24**/24,
  avg importance 28.77; kinds `social 389, meal 96, shelter 95, wedding 52,
  work 38, leisure 28, study 11, conflict 10`); relationships **529** edges
  (avg 10.58, max 23/24; avg affection 27.32, trust 23.47, familiarity 26.64,
  conflict 0.62; friends **156**, close friends **26**, rivals **2**); skills:
  avgRoleSkill **32.18** (from initial ~27.3), max level **47**, cumulative
  level-ups 292; social avg 16.74, learning 14.16, top averages social 16.74,
  learning 16.74/14.16, farming 5.82, crafting 4.50, cooking 3.98.
- **Stats**: memoriesRecorded 2046, forgotten 34, friendshipsFormed 6,
  conflicts 6, skillLevelUps 292, relationshipEdgesFormed 399, pruned 138;
  socialEncounters 246, meals 706, resident stats unchanged (0 resident
  births/deaths, 7 marriages by day 5).
- **Needs final avg**: hunger 70.48, thirst 45.64, energy 41.94, social 78.10,
  hygiene 48.62. **Emotions final avg**: fear 3.86, joy 69.14, anger 19.38,
  sadness 7.56, disgust 14.34. No missing worker roles.
- Emitted events include `social 246`, `work 233`, `meal 178`, `shelter 81`,
  `relationship 5`, `birth 49`, `death 15`, `marriage 2`, `resident-aged 4`
  (all within 4/tick).

### Default 30-day run (50 founders, growth to 66 residents + 169 animals)

- **Performance/size**: 72,000 ticks, **2.28 ms/tick** (~164.2 s), snapshot
  **504,405 B** (~493 KiB), 237 entities (66 residents, 169 animals: 122 wild /
  47 domestic). Bounded per-resident components keep snapshot growth sub-linear
  in days; per-resident average ~7.6 KB including all pre-existing state.
- **Invariants**: all zero across 601 observations (`ok: true`); no dead-edge
  leakage, no capacity overflow, no invalid skills/memories.
- **Society**: memories **1,502** (avg **22.76**/resident, max 24/24, avg
  importance 32.67; kinds social 678, shelter 225, meal 143, wedding 117, work
  96, leisure 82, birth 53, conflict 39, study 35, death 32, help 2);
  relationships **973** edges (avg 14.74, max 24/24; avg affection 28.03, trust
  23.90, familiarity 28.70, conflict 0.70; friends **213**, close friends
  **143**, rivals **4**); skills avgRoleSkill **39.08** (from 27.32), max level
  **71**, avg social 13.58, avg learning 15.47; top skill averages learning
  15.47, social 13.58, farming 7.83, crafting 6.97, cooking 6.41; cumulative
  skillLevelUps **1,834**.
- **Stats**: memoriesRecorded **13,416**, memoriesForgotten **3,217**,
  friendshipsFormed **105**, conflicts **40**, skillLevelUps 1,834,
  relationshipEdgesFormed **2,455**, relationshipEdgesPruned **1,793**;
  socialEncounters 1,423, residentBirths 22, residentDeaths 6, marriages 26.
- **Trajectory** (day → memories/avg, edges, friends, close, rivals, avg role
  skill, friendshipsFormed, conflicts):
  - d1: 238 / 4.76, 318, 150, 1, 0, 27.32, 0, 1
  - d5: 719 / 14.38, 529, 156, 26, 2, 32.18, 6, 6
  - d10: 1127 / 20.13, 789, 196, 68, 3, 32.14, 34, 14
  - d15: 1191 / 22.06, 738, 194, 90, 2, 35.45, 57, 18
  - d20: 1294 / 20.54, 851, 190, 123, 6, 34.21, 82, 28
  - d25: 1419 / 21.50, 927, 204, 130, 8, 37.51, 95, 35
  - d30: 1502 / 22.76, 973, 213, 143, 4, 39.08, 105, 40
- **Health**: final needs avg hunger 60.09, thirst 44.92, energy 44.12, social
  80.27, hygiene 55.23; final emotions avg fear 5.65, joy 70.18, anger 50.09,
  sadness 7.11, disgust 35.36; population 66 with no missing worker roles and
  all essential roles staffed (`occupations` covers all 14 worker roles; 26
  couples, 13 elders, 3 teens). Relationships actually evolve (friends/close
  friends up, rivals/conflicts moderate, many new folded/pruned edges each day)
  and skills grow without collapse (avg role skill +11.8, max 71, no cap
  saturation). Emitted `relationship` events 48 over 30 days (cooldown/budget
  bounded).

Small lab (used in tests): 6 residents, zero animals, 30 days — ~0.13 ms/tick,
~50.6 KB snapshot, 11 residents end, invariants ok, healthy needs/emotions,
memories bounded at 24/resident, friendships/skills evolved.

## Limitations & future work

- Memories are structured episodic records with derived summaries; no
  generative free-text diary or memory replay scene. Only major events persist
  a short `summary` string.
- Relationship encounter partner selection still uses the existing deterministic
  first nearby resident; dynamic ranking affects place choice, sadness comfort,
  rival/memory weighting and encounter appraisal, not a dedicated target picker.
- Conflict/help outcomes are deterministic approximations from a compact formula;
  not every social nuance is modeled. Conflict events are rare in default runs
  (40 over 30 days) but rivalry/conflict edges and memories do form and fade.
- Skills affect work satisfaction, teaching bonus, care grief mitigation, social
  encounter outcomes and job succession preference/aptitude, but there is no
  full economy, task-completion speed, inventory quality or wage system.
- Memory/relationship caps (24/24) use retention-score eviction; evicted old
  memories/edges are forgotten rather than summarized into coarser long-term
  facts beyond periodic consolidation.
- Offline aging is simplified to capped per-day loops (120 days) with a single
  reflection memory; human demographic events remain paused offline by existing
  design. Offline does not increment cumulative `TownStats` counters.
- No legacy snapshot conversion layer is kept; additive components are lazily
  created if missing, and the new stats default to zero.
- The new UI surface (relationships/skills/memory panels) belongs to the client
  lane; this round only adds the replicated components, content metadata,
  events, trace/lab metrics and the contract above.

## Integration notes for `docs/town.md` (parent merge)

Suggested additions:

1. **Module layout table**: add `memory.ts`, `relationships.ts`, `skills.ts`,
   `social-system.ts` rows; mention new tests.
2. **Components**: list `ResidentMemory`, `ResidentRelationships`,
   `ResidentSkills` (replicated/persisted plain JSON, bounds 24/24/100,
   progress 0..99); `ResidentMotion.skillAcc` transient; additive `TownStats`
   counters.
3. **System order**: `clock → ecology → humanLifecycle → society → resident →
   animal → visitor`; describe per-tick practice and daily decay/co-working.
4. **Behavior/AI**: mention dynamic friend/rival/place-memory weighting, sad
   close-friend comfort, memory records, skill work satisfaction/teacher/care/
   succession effects; AI observation new `memories`/`relationships`/`skills`
   summaries and prompt guidance.
5. **Stats/events/content**: add `TownStats` fields, `relationship` event kind
   (cooldown 80, budget shared), content payload `skills`/`memoryKinds`/
   `relationshipKinds`/`primarySkill`.
6. **Lab/trace**: add `society` summary to day/summary/trace sample and new
   resident sample fields, new invariant counters and `society[...]` format
   lines; include 5d/30d benchmark table rows above.
7. **Limitations**: update old "resident genome foundation only / no human
   lifecycle" paragraph (already superseded by 1.6) with memory/relationship/
   skill limitations and offline note.
8. **Docs link**: add a section/link for `docs/town-memory-relationships.md`;
   merge key schema/formulas into `docs/town.md` and keep this file as detailed
   reference or remove after merge per parent preference.
