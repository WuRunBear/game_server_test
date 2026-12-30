# Town hazards, seasons, health & security (roadmap 2.4)

Time/time-scale note: day/minute schedules and day-based illness/hazard/security
windows use live `TOWN_TICKS_PER_DAY` / `tickForMinute` (default 2400,
realtime 1,728,000 with `TICK_RATE=20`; see `docs/town.md` §Time-scale
decoupling). Event cooldown ticks and `SECURITY_RESPONSE_TICKS` scale with game
time; the 20-tick clinic scan (`ctx.tick % 20 === 0`) is an operational cadence
not scaled with `TOWN_TICKS_PER_DAY`.

This document specifies the additive **seasons + extreme weather hazards**,
**resident health / illness / clinic**, and **town security / guard incidents**
layer for `games/town`. It is a companion to `docs/town.md`,
`docs/town-economy.md`, `docs/town-interiors-housing.md`,
`docs/town-human-lifecycle.md`, `docs/town-memory-relationships.md` and
`docs/town-interaction.md`. Existing component shapes for `TownWeather`
(`{ kind }`), `ResidentNeeds`, `ResidentState`, `TownStats` (existing counters)
and all existing event kinds remain compatible; new state is additive in new
persisted/replicated components and new components/stat counters.

## 1. Deterministic calendar, seasons and seasonal weather

- Calendar: **32-day year = 4 seasons × 8 days** (`SEASON_DAYS = 8`,
  `SEASONS_PER_YEAR = 4`, `YEAR_DAYS = 32`). Helpers live in
  `games/town/content.ts`: `seasonForDay(day)` (spring/summer/autumn/winter),
  `yearForDay(day)`, `dayOfSeasonForDay(day)`.
  - Days 1–8 spring, 9–16 summer, 17–24 autumn, 25–32 winter, 33+ year 2.
  - Existing weekday/weekend cycle (`weekdayForDay`) is unchanged and
    independent of season.
- Weather remains deterministic 300-tick (3-hour) segments from
  `weatherForTick(tick, seed)`; day 1 still forces segment 0 clear and uses
  the original spring weights, so the original day-1 schedule/tests are
  preserved exactly. Later segments use the current season's weights:

| Season | clear | overcast | rain | storm |
|---|---:|---:|---:|---:|
| spring | 0.47 | 0.25 | 0.18 | 0.10 |
| summer | 0.54 | 0.16 | 0.12 | 0.18 |
| autumn | 0.42 | 0.26 | 0.22 | 0.10 |
| winter | 0.34 | 0.30 | 0.14 | 0.22 |

- `WeatherKind` is still `"clear" | "overcast" | "rain" | "storm"`; seasonal
  effects are expressed through the new temperature band and hazard state
  rather than a new weather kind.
- **Temperature** (`computeTemperature(day, weather, hazard, phase)`):
  `base[season]` (`spring 16, summer 28, autumn 14, winter 2` °C)
  + weather (`clear +2, overcast -1, rain -3, storm -5`)
  + phase (`day +2, night -4`, dawn/dusk 0)
  + active hazard `tempOffsetPerSeverity * severity`
  (`heatwave +7, drought +5, coldsnap -8, flood -3`), clamped to `-20..45` °C.
  Temperature bands (`temperatureBandFor`): `<= -5 freezing`, `<= 5 cold`,
  `<= 14 cool`, `<= 22 mild`, `<= 29 warm`, `<= 36 hot`, `> 36 scorching`.
- **Crop season factors** replace the old 8-day gentle factor cycle with the
  4-season factor (`SEASON_CROP_GROWTH`: spring `1.0`, summer `1.15`,
  autumn `0.95`, winter `0.5`) used by `seasonYieldFactor` and
  `advanceCropsDay`; `SEASON_FORAGE_REGROWTH` is spring `1.1`, summer `1.05`,
  autumn `0.9`, winter `0.5` and multiplies the existing weather regrowth
  factor in `regrowForageForDay`. Existing single-day crop/weather comparisons
  (rain > clear > storm, skill yield) are unchanged.

## 2. Weather extremes and hazards

Hazard definitions (`HAZARD_DEFS` in `content.ts`):

| Kind | Seasons | Temp offset/sev | Crop health loss/sev | Crop growth loss/sev | Forage loss/day/sev | Forage regrowth × | Market spoil/sev |
|---|---|---|---:|---:|---:|---:|---:|
| `heatwave` | summer | +7 °C | 5 | 5 | 2% | 0.85 | 1 |
| `drought` | summer | +5 °C | 4 | 8 | 5% | 0.45 | 1 |
| `coldsnap` | winter | -8 °C | 6 | 16 | 3% | 0.55 | 0 |
| `flood` | spring, autumn | -3 °C | 12 | 18 | 4% | 0.75 | 2 |

- **Scheduling** (`rollHazardForDay(seed, day, lastHazardEndDay)`):
  - No hazard starts on days 1–2 (`HAZARD_GRACE_DAYS = 2`).
  - No hazard starts while another is active or within
    `HAZARD_COOLDOWN_DAYS = 1` hazard-free day after the last end day.
  - Per-season daily probability table (`SEASON_HAZARD_TABLE`):
    spring `flood 0.055`, summer `heatwave 0.075` + `drought 0.045`,
    autumn `flood 0.06`, winter `coldsnap 0.10`.
  - Roll: `roll = hash32(seed, day, 0x4a2a) / 2^32`; if `roll < seasonTotal`
    select a weighted kind. Severity `1 + hash32(seed, day, 0x5e7) % 3`
    (1..3); duration `1 + hash32(seed, day, 0xd002) % 3` days (1..3);
    `startDay = day`, `endDay = day + duration - 1`.
  - Hazard windows expire as soon as `clock.day > endDay`; `lastHazardEndDay`
    records the last end day for cooldown.
- **Daily pass** (`createHazardsSystem`, runs after clock and before ecology):
  - Keeps `TownHazards` calendar (`season/year/dayOfSeason`), temperature and
    band synced from the clock/weather/active hazard, writing only on change.
    Emits `town-season` on season/year change.
  - At/after `HAZARD_DAILY_MINUTE = 420` (07:00) once per day: expires an
    ended hazard, rolls a new hazard when eligible, applies one day of hazard
    stress when active, increments `TownStats.hazards` (start) and
    `TownStats.hazardDays` (active day), and emits bounded hazard events.
  - At hazard start, one bounded `hazard` memory is recorded per existing
    resident (importance `20 + 6*severity`, negative valence).
  - **Hazard daily effects** (`applyHazardDayEffects`):
    - Crops: plotted crop health decreases by `cropHealthLossPerSeverity *
      severity` clamped at `CROP_HEALTH_FLOOR = 30`; non-ripe crop growth
      decreases by `cropGrowthLossPerSeverity * severity` clamped `0..100`;
      ripe crops take health damage only (no un-ripening).
    - Forage: every biome biomass × `(1 - forageLossPerSeverity * severity)`
      (rounded to 3 decimals), on top of the reduced daily regrowth factor
      while a hazard remains active.
    - Market spoilage: each perishable good
      (`vegetables, eggs, milk, fish, bread, meal`) loses up to
      `marketSpoilPerSeverity * severity` units from market stock. Goods only;
      no coin movement.
    - Hazard start/end: `town-hazard` event `{ action: "start"|"end", kind,
      label, severity, startDay, endDay, ... }` plus one `town-event` kind
      `hazard` (cooldown 120 ticks, budget bounded).
- **Needs/emotions/shelter coupling**:
  - `updateNeeds` adds temperature-band penalties: cold/freezing drains energy
    outdoors (and slightly hygiene/temperature hazard drain during coldsnap),
    mitigated indoors by home/public comfort (home comfort ≥ threshold gives
    strongest insulation); hot/scorching accelerates thirst and slightly
    energy drain, also mitigated by comfort. Heatwave/drought add extra thirst,
    flood slightly lowers hygiene.
  - `updateResidentEmotions` adds small fear/sadness for outdoor cold/heat and
    outdoor hazards, small relief at a comfortable home while a hazard is
    active, and illness discomfort (more when symptomatic/untreated).
  - Behavior tree treats `isBadWeather(weather) || active hazard ||
    temperatureBand freezing/scorching` as `isHarshEnvironment`; residents
    whose scheduled activity is not indoor shelter at the existing
    shelter-venue logic (children home, students library, adults nearest
    tavern/library), record a shelter memory and emit a `shelter` event with
    `{ hazard }` when applicable. Existing rain/storm shelter behavior is
    preserved.
- **AI**: observations include `season, year, dayOfSeason, temperature,
  temperatureBand, hazard {kind, severity, startDay, endDay} | null`; the
  prompt instructs sheltering during hazards/extreme temperatures.

## 3. Health, illness and clinic

New persisted/replicated per-resident `ResidentHealth`:

```ts
interface ResidentHealthComponent {
  health: number;       // 1..100 general condition
  immunity: number;     // 0..100 resistance
  illness: {
    kind: "cold" | "flu" | "heatstroke" | "foodborne" | "injury";
    severity: 1 | 2 | 3;
    startDay: number;   // exposure/start day
    symptomDay: number; // startDay or startDay+1 (incubation)
    endDay: number;     // last symptomatic day (recovery when day >= endDay in daily pass)
    treated: boolean;
    treatmentDay: number; // 0 when untreated
  } | null;
  lastCheckDay: number;
  lastClinicDay: number;
}
```

World singleton `TownHealth`: `{ lastDailyDay, lastOnsetDay }` (daily pass
bookkeeping). New residents (founders and births) spawn with
`health = 100`, deterministic `immunity = 40 + hash32(seed, id) % 16`,
`illness = null`, `lastClinicDay = 0`.

- **Daily health pass** (`createHealthSystem`/`runDailyHealthPass`) runs at
  `HEALTH_DAILY_MINUTE = 420` (07:00), after hazards and before resident
  behavior:
  1. **Progress existing illness**:
     - Recovery when `day >= endDay`: clear illness, `health += 8 + 2*severity`
       (clamp 1..100), `immunity += 25` (clamp 100), increment
       `TownStats.recoveries`, record `recovery` memory, small joy/sadness
       emotion relief, and strengthen one deterministic housemate relationship
       (familiarity/trust/affection).
     - Symptomatic days (`day >= symptomDay`): daily health drain
       `round(base[severity] * ageVulnerability * (treated ? 0.4 : 1))`, with
       `base = {1: 3, 2: 8, 3: 16}` and age vulnerability `child 1.25,
       teen 1.05, adult 1.0, elder 1.25`. `illness` memory is recorded on the
       symptom onset day.
     - Death check: `health <= 0` or severe untreated (`severity === 3`,
       `!treated`, `health <= 35` and `hash32(seed, day, eid, 0xdead) / 2^32 <
       0.5`). Death goes through
       `human-system.handleResidentIllnessDeath`: same grief/estate/widow/
       parent-child/home-inheritance/job-succession path as old-age death,
       increments `residentDeaths` + `illnessDeaths`, emits `resident-died`
       with `cause: "illness"` (cooldown 10). `residentOldAgeDeaths` is not
       incremented.
     - Incubating days (`day < symptomDay`): no health drain; small immunity
       bump on even days.
     - Healthy residents recover `+2 health/day` up to 100 and decay immunity
       `-1` on even days down to a floor of 35.
  2. **New illnesses** (only `day > HEALTH_GRACE_DAYS = 2`; suppressed when
     active illness count ≥ `floor(living * HEALTH_MAX_SICK_FRACTION)` with
     `0.18`; at most `max(1, ceil(living * 0.06))` new onsets/day):
     - Baseline daily risk `0.0045` × age factor (`1/1.35/1.45` for
       adult/child/elder) × immunity factor `clamp(1.15 - immunity/200, 0.6,
       1.15)` × hygiene factor (`1.35` when hygiene `< 35`) × seasonal factor
       (`spring 1.0, summer 0.75, autumn 1.15, winter 1.6`).
     - Hazard exposure risk: heatwave `0.018 * severity * exposure`, drought
       `0.008 * severity * exposure` (heatstroke); coldsnap `0.016 * severity *
       exposure` (cold); flood `0.014 * severity * exposure` (injury).
       Exposure = `2.2` for outdoor-work roles, otherwise `1.2` outdoors and
       `0.35` indoors in a comfortable home (`homeComfort >= 70`) or `0.6`
       indoors otherwise (comfort/insulation mitigation).
     - Contact transmission: for each contagious resident (factor `1` when
       symptomatic, `0.5` incubating): same household contributes
       `0.024 * factor`, same workplace (worker roles) `0.012 * factor`, other
       shared indoor place `0.010 * factor`, hygiene `< 40` ×1.3; total contact
       risk capped at `0.25` × immunity factor `max(0.7, 1.2 - immunity/250)`.
     - Total chance capped `0.35`; roll `hash32(seed, day, eid, 0x111) / 2^32`.
     - Kind selection: 60% contact source kind if any, else 65% hazard hint
       when a hazard risk contributed, else seasonal roll (winter flu/cold,
       autumn cold/flu/foodborne, summer foodborne/cold/heatstroke, spring
       cold/foodborne/flu).
     - Severity roll `hash32(... 0x555) % 100`: `<68` mild, `<94` moderate,
       else severe. Symptom delay `1 day` when `hash32(... 0x666) % 3 === 0`,
       else same day. Duration = `min(4, ILLNESS_DEFS[kind].baseDurationDays +
       severity - 1)` (`cold 2, flu 3, heatstroke 1, foodborne 1, injury 2`
       base), `endDay = symptomDay + duration - 1`.
     - Stats `illnesses += newOnsets`; one bounded `illness` summary event per
       day (`cooldown 60`).
- **Clinic treatment**:
  - Clinic interior is unchanged (`clinic`, open 08:00–18:00 daily, 3 beds).
  - Behavior tree checks `needsClinicVisit`: symptomatic untreated illness
    with severity ≥ 2 or past symptom day 1, doctor available
    (`hasLivingDoctor`), clinic open (or already resting at clinic), then
    travels to `clinic` with goal `rest` / activity `resting`. Otherwise any
    symptomatic resident rests at home (`actionIllnessRest`). These branches
    run after urgent hunger/thirst/sleep/fear and before work/school.
  - `createHealthSystem` checks every 20 ticks: a symptomatic untreated
    resident resting (or sleeping) at the clinic is treated if a living doctor
    exists and fewer than `CLINIC_DAILY_CAPACITY = 3` treatments occurred that
    day. Best living doctor by `care` skill is selected.
  - Treatment fee `CLINIC_TREATMENT_FEE = 2`: if resident wallet ≥ 2, wallet −2
    (`totalSpent += 2`) and treasury +2 (conserved transfer; no minting);
    otherwise free civic care. Treatment sets `illness.treated = true`,
    `treatmentDay = day`, reduces `endDay` by `1 + (careSkill >= 50 ? 1 : 0)`
    (min `day + 1`), restores `4 + round(careSkill / 25)` health (clamped
    4..8), marks `lastClinicDay`, records patient `clinic` memory + small
    emotion relief, updates patient→doctor relationship, records doctor
    `clinic` memory, practices doctor `care` skill, increments
    `TownStats.clinicVisits` (+ `skillLevelUps` on levels), and emits one
    bounded `clinic` event per check (`cooldown 30`).
  - Symptoms also affect per-tick needs/emotions in the resident system
    (energy recovery/drain slowed, hygiene slightly lower, sadness/fear/anger
    up and joy down; treated halves symptom discomfort). AI observations
    include health/immunity/illness fields and prompt guidance.

## 4. Security and guard incidents

New persisted/replicated world singleton `TownSecurity`:

```ts
type IncidentKind = "theft" | "dispute" | "accident" | "predator_sighting";
type IncidentStatus = "pending" | "resolved" | "prevented" | "unresolved";
interface SecurityIncident {
  id: string; kind: IncidentKind; day: number; placeId: string;
  severity: 1 | 2 | 3; status: IncidentStatus;
  victimId: string | null; otherId: string | null; responderId: string | null;
  reportedTick: number; resolveTick: number; resolvedTick: number | null;
  lossCoins: number; injuryHealthLoss: number;
}
interface TownSecurityComponent {
  lastDailyDay: number;
  securityLevel: number; // 0..100 safety/trust, starts 70
  activeIncident: SecurityIncident | null; // pending response
  lastIncident: SecurityIncident | null;   // most recent finalized
  lastIncidentDay: number;
  cooldownUntilDay: number;
  patrols: number; // persisted guard response/resolution count
}
```

- **Guard coverage** (`guardCoveragePreview`): living guards with health > 15;
  `onDuty` = guards currently `working` at `guard-post`; `avgSkill` =
  guarding skill mean; `preventChance = clamp(onDuty*0.15 + avgSkill/400 +
  (securityLevel-50)/500, 0, 0.55)`.
- **Daily incident roll** at `SECURITY_INCIDENT_MINUTE = 1080` (18:00, during
  the day guard shift), after `SECURITY_GRACE_DAYS = 2` and not before
  `cooldownUntilDay`, once per day:
  - `chance = 0.16 × (weekend ? 1.1 : 1) + weather rain +0.02 / storm +0.04 +
    winter +0.02 + active hazard +0.02 + min(0.05, crowded/300)`, multiplied by
    `1 - min(0.65, onDuty*0.12 + avgSkill/500)`, clamped `0.02..0.4`, where
    `crowded` counts residents in tavern/market/plaza/shop.
  - Roll `hash32(seed, day, 0x1d1d) / 2^32`.
  - Place `INCIDENT_PLACES` weighted by `hash32(seed, day, 0x91ac)`
    (`market, tavern, shop, plaza, bakery, farm-field, orchard`); kind from
    place/season/weather/hazard (`incidentKindForDay`): tavern dispute/theft,
    market/shop theft/dispute/accident, plaza dispute/accident, bakery
    accident/theft, farm-field/orchard predator sighting/accident (edge risk
    higher in winter/autumn/storm/rain/hazard).
  - Participants: theft targets wealthiest resident (tie id); dispute picks
    two distinct adults/teens (or residents); accident picks someone at the
    place (or deterministic resident); predator sighting picks rural
    workers/roles first. Severity `1 + hash32(seed, day, 0x5e7, 0x1d) % 3`.
  - `TownStats.incidents += 1` for every generated incident (including
    prevented). Prevention roll `hash32(seed, day, 0x9e1)/2^32 <
    coverage.preventChance` with a living guard → incident finalized
    `prevented`, `securityLevel +3`, `patrols`, `incidentsResolved += 1`,
    `incidentsPrevented += 1`, guard memory/emotion, immediate `incident`
    event.
  - Otherwise `activeIncident` is set with
    `resolveTick = tick + SECURITY_RESPONSE_TICKS (60)` and a `security`
    report event (`cooldown 60`); cooldown advances by
    `SECURITY_COOLDOWN_DAYS = 4`.
- **Resolution** (per tick while pending and `tick >= resolveTick`):
  - Best living guard (highest guarding skill, on-duty tie-break, id) responds;
    `successChance = clamp(0.55 + skill/250 + (onDuty ? 0.15 : 0) +
    (securityLevel-50)/400 - severity*0.08, 0.2, 0.95)`; roll
    `hash32(seed, incident.day, hashString(incident.id), 0x7e5)/2^32`.
  - `resolved` on success, `unresolved` on failure or no guard;
    `securityLevel +2` resolved / `-4` unresolved; `patrols` and
    `TownStats.patrols` increment when a guard responds; guard practices
    `guarding` skill (12 + 6*severity hundredths; level-ups to
    `skillLevelUps`), records `incident` memory and receives a small emotion
    nudge; victim→guard relationship becomes more familiar/trusting on
    resolved theft.
  - Outcomes (all bounded):
    - `theft`: resolved/prevented → stolen coins recovered/no loss. Unresolved
      → victim wallet loses `min(wallet, SECURITY_MAX_THEFT_LOSS=3,
      1+severity)` and `TownEconomy.externalBalance` increases by the same
      amount (thief escaped; town money supply drops, `totalMoney =
      townMoney + externalBalance` stays conserved; `TownStats.moneySupply`
      is refreshed). Victim fear/anger up, joy down, `incident` memory.
    - `dispute`: both participants get anger up, joy down, fear +2,
      relationship `conflict += 4` (resolved/prevented) or `8` (unresolved),
      `incident` memory; no money.
    - `accident`: victim loses health `severity` (resolved/prevented) or
      `severity*2+2` (unresolved), capped at
      `SECURITY_MAX_INJURY_HEALTH_LOSS = 8` and health floor 1; fear/sadness
      up, `incident` memory.
    - `predator_sighting`: victim fear/sadness up (less when guards resolve/
      prevent), `incident` memory.
  - Final `activeIncident = null`, `lastIncident = finalized`, bounded
    `incident` event (cooldown 60) with incident metadata.
- Security level starts at 70; AI observations include `security { level,
  activeIncident }`.

## 5. Components, persistence and replication

`ALL_TOWN_COMPONENTS` (`games/town/components.ts`) adds:

| Component | Entity | replicated | persist | Shape |
|---|---|---|---|---|
| `TownHazards` | world | true | true | `{ season, year, dayOfSeason, temperature, temperatureBand, activeHazard: { kind, severity, startDay, endDay } \| null, lastHazardDay, lastHazardEndDay, lastDailyDay }` |
| `TownHealth` | world | true | true | `{ lastDailyDay, lastOnsetDay }` |
| `TownSecurity` | world | true | true | `{ lastDailyDay, securityLevel, activeIncident: SecurityIncident \| null, lastIncident: SecurityIncident \| null, lastIncidentDay, cooldownUntilDay, patrols }` |
| `ResidentHealth` | resident | true | true | `{ health, immunity, illness: ResidentIllness \| null, lastCheckDay, lastClinicDay }` |

- `TownWeather` stays `{ kind }`; `TownClock`, `TownInteriors`,
  `TownEconomy`, `TownCrops`, `TownForage`, `ResidentNeeds`,
  `ResidentState`, `ResidentEconomy`, `ResidentMemory`, `ResidentSkills`,
  `Emotions`, `ResidentLifecycle`, `ResidentFamily` shapes are unchanged.
- `TownStats` adds 10 additive counters: `hazards`, `hazardDays`, `illnesses`,
  `recoveries`, `illnessDeaths`, `clinicVisits`, `incidents`,
  `incidentsResolved` (resolved + prevented), `incidentsPrevented`,
  `patrols`. `residentDeaths` now counts old-age + illness deaths;
  `residentOldAgeDeaths` remains old-age-only; `illnessDeaths` counts illness
  deaths. Animal counters are untouched.
- `MemoryKind` adds `"illness" | "recovery" | "clinic" | "hazard" |
  "incident"` (still bounded to 24 entries per resident by the existing memory
  system; new kinds are not consolidated to avoid masking episodes).
- All new state is plain JSON (snapshot/serializer validation passes), no
  transient fields, no new dependencies and no new entity kinds.

## 6. Systems order (deterministic)

`createTownSystems` order is now:

1. `clockSystem` — unchanged `TownClock`/`TownWeather` and weather/phase/day
   events.
2. `hazardsSystem` (new, `hazards.ts`) — season/temperature sync, daily 07:00
   hazard roll/expiry/stress/stats/events.
3. `ecologySystem` — daily forage regrowth now multiplied by seasonal and
   active-hazard regrowth factors (`regrowForageForDay(..., seasonFactor,
   hazardFactor)`); existing 3-argument calls default factors to `1`.
4. `humanLifecycleSystem` — unchanged 06:00 daily aging/marriage/birth/old-age
   death/succession; also exports `handleResidentIllnessDeath` used by health.
5. `healthSystem` (new, `health.ts`) — every 20 ticks clinic treatment checks;
   once/day at/after 07:00 `runDailyHealthPass` (illness progression,
   recovery, deaths, new onsets, stats/events).
6. `societySystem` — unchanged.
7. `securitySystem` (new, `security.ts`) — resolves pending incidents when
   due; once/day at/after 18:00 daily incident roll/prevention.
8. `residentSystem` — now passes hazard/health environment into
   `updateNeeds`, `updateResidentEmotions`, and behavior-tree context; uses
   `isSymptomatic`/`hasLivingDoctor` for illness/clinic branches.
9. `economySystem` — unchanged except crops use 4-season factor and seasonal
   weather schedule; hazard daily stress runs in hazards system before this.
10. `interiorsSystem` — unchanged (home comfort already feeds needs/emotions
    and health hazard mitigation).
11. `animalSystem` — unchanged.
12. `visitorSystem` — unchanged.

## 7. Offline advance (bounded, deterministic, no events)

`advanceTownOffline` additionally calls (after syncing clock/weather):

- `advanceTownHazardsOffline`: syncs `TownHazards` calendar/temperature/band
  to the resume clock; clears an active hazard whose `endDay` passed and
  records `lastHazardEndDay`; moves `lastDailyDay` forward. No new hazards
  start, no crop/forage/market stress, no stats/events/memories run offline.
- `advanceTownHealthOffline`: capped `OFFLINE_HEALTH_MAX_DAYS = 3` whole days;
  existing illnesses clear if their `endDay` passed (immunity/health boosted),
  otherwise health loses a capped small amount (never below 1, no deaths);
  healthy residents recover at most +6; `lastCheckDay`/`lastDailyDay` move
  forward; no new illnesses, stats/events/memories.
- `advanceTownSecurityOffline`: `OFFLINE_SECURITY_MAX_DAYS = 3` rolled days;
  pending incident finalizes abstractly; simplified daily rolls can set
  `lastIncident`/security level/cooldown/patrol bookkeeping only. No events,
  no stats, no memory, no wallet/money movement and no injuries offline; money
  conservation trivially holds and offline tests keep resident wallets and
  `TownStats` byte-identical. A zero-length offline advance is a no-op.

## 8. Events and content payload

New events (all bounded; existing events unchanged):

- `town-season` (global, rare): `{ season, year, day, dayOfSeason }` on
  season/year change.
- `town-hazard` (global, rare): start `{ action: "start", kind, label,
  severity, startDay, endDay, day }` / end `{ action: "end", kind, label,
  severity, startDay, endDay }`.
- `town-event` kind `hazard` (cooldown 120, budget bounded): hazard start/end
  summary text + metadata.
- `town-event` kind `illness` (cooldown 60): one daily summary
  `{ day, newOnsets, recoveries, deaths, kinds }`.
- `town-event` kind `clinic` (cooldown 30): one summary per treatment check
  `{ day, treated, fee, doctorId }`.
- `town-event` kind `security` (cooldown 60): pending report
  `{ day, incidentId, incident, placeId, severity, status: "pending",
  victimId, otherId }`.
- `town-event` kind `incident` (cooldown 60): finalized prevention/resolution
  `{ day, incidentId, incident, placeId, severity, status, responderId,
  victimId, otherId, lossCoins, injuryHealthLoss }`.
- `resident-died` event now may carry `cause: "illness"` with the same payload
  shape as old-age deaths.
- `shelter` town-event payload gains optional `hazard` when sheltering from a
  hazard.

`buildTownContentPayload` adds additive top-level metadata:

```jsonc
{
  "seasons": [{ "id": "spring", "days": 8, "baseTemperature": 16,
                "weatherWeights": [{"kind":"clear","weight":0.47}, ...],
                "hazardWeights": [{"kind":"flood","weight":0.055}],
                "cropGrowth": 1.0, "forageRegrowth": 1.1 }, ...],
  "calendar": { "daysPerSeason": 8, "seasonsPerYear": 4, "yearDays": 32 },
  "hazards": [{ "id": "heatwave", "label": "Heatwave", "zh": "热浪",
                "seasons": ["summer"], "tempOffsetPerSeverity": 7, ... }, ...],
  "temperatureBands": ["freezing","cold","cool","mild","warm","hot","scorching"],
  "illnesses": [{ "id": "cold", "label": "Cold", "zh": "感冒", "baseDurationDays": 2 }, ...],
  "incidents": [{ "id": "theft", "label": "Theft", "zh": "盗窃", "weight": 1 }, ...],
  "health": { "min": 1, "max": 100, "initial": 100, "dailyMinute": 420,
              "dailyBaseRisk": 0.0045, "maxSickFraction": 0.18,
              "clinicDailyCapacity": 3, "clinicTreatmentFee": 2 },
  "security": { "initialLevel": 70, "incidentMinute": 1080,
                "cooldownDays": 4, "responseTicks": 60,
                "baseIncidentChance": 0.16 }
}
```

`roles`/`places`/`interiors`/etc. remain unchanged; new `memoryKinds` values
are included automatically.

## 9. Lab, trace and invariants (`scripts/town-sim.ts`)

- `TownDayMetrics` and `TownSimSummary` add `environment`
  (`season, year, dayOfSeason, temperature, temperatureBand, hazard,
  hazardsStarted, hazardDays`), `health` (`avgHealth/minHealth/maxHealth,
  avgImmunity, sick, symptomatic, incubating, illnesses, recoveries,
  illnessDeaths, clinicVisits`) and `security` (`level, activeIncident,
  lastIncident, lastIncidentDay, cooldownUntilDay, patrols, incidents,
  resolved, prevented`).
- `TownResidentSample` adds `health, immunity, illnessKind, illnessSeverity,
  illnessTreated, symptomatic`.
- `TownTraceSample` adds top-level `season, year, dayOfSeason, temperature,
  temperatureBand, hazard, healthAvg, sickCount, securityLevel,
  activeIncidentKind` plus cloned `environment/health/security` summaries.
  `TOWN_TRACE_VERSION` remains `1`; all changes are additive so existing
  observer/legacy readers ignore unknown fields.
- `formatDayLine` appends bounded `env[...]`, `health[...]`, `security[...]`
  sections; `formatSummary` prints `environment:`, `health:` and
  `security:` lines; existing lines remain present.
- Lab invariants add `invalidHazards` (missing component, bad season/date/
  temperature/band/hazard window or expired active hazard), `invalidHealth`
  (missing TownHealth/ResidentHealth, out-of-range health/immunity, invalid
  illness timeline/treatment fields) and `invalidSecurity` (missing
  component, bad level/incident fields/status or impossible resolved/prevented
  counters); all are included in `invariants.ok`.
- `events` counts now include `town-hazard`, `town-season` and
  `town-event.{hazard,illness,clinic,incident,security}` alongside existing
  keys.

## 10. Client contract (future UI)

Clients can render the new layer from replicated components + content
metadata without extra commands:

- World `TownHazards`: season/year/day-of-season, temperature °C + band,
  active hazard `{ kind, severity, startDay, endDay }`; use content
  `seasons/hazards/temperatureBands` labels and event `town-hazard` /
  `town-season` transitions. Existing `town-weather` remains the current
  sky/weather banner.
- Resident `ResidentHealth`: health/immunity bars (1..100 / 0..100), illness
  icon/name/severity/symptom window/treated state; combine with
  `ResidentState` (`resting` at home/clinic) for status chips. `content.health`
  documents clinic capacity/fee and `content.illnesses` labels.
- World `TownSecurity`: security level bar (0..100), active incident banner
  (`pending` with place/kind/severity/resolveTick), last incident history
  entry/status (`resolved/prevented/unresolved`), cooldown/patrols; guard
  responders/victims are resident ids resolvable from `content.residents` /
  state roster. `content.incidents` labels; events `security` / `incident`.
- `TownStats` new counters for HUD/analytics; `TownHealth` is world-level
  bookkeeping not normally shown.
- Optional overlay hooks: `TownWeather.kind`, `TownHazards.activeHazard`,
  `ResidentHealth.illness`, `TownSecurity.activeIncident` replicate with the
  normal visibility rules; no client commands are required for this layer.
- Trace/dashboard contract: all new lab/trace fields are additive; old
  observer code ignores them.

## 11. Tests

- New `tests/town/hazards-health-security.test.ts` (17 tests): calendar/season
  cycle & day-1 weather stability; hazard schedule/grace/cooldown/windows;
  day-8 flood trigger + crop/forage/market stress + temp band + live hazard
  snapshot/restore + expiry; pure hazard damage determinism & money
  conservation; heatwave shelter behavior; illness recovery/immunity/memory/
  stats; severe untreated illness death (estate conserved, roles staffed,
  `illnessDeaths`); clinic fee/treated/care skill/capacity/money conservation;
  household contact transmission with bounded onsets; symptomatic rest/clinic
  behavior; guard coverage prevention + dispute resolution relationship/
  emotion/memory effects + money conservation; unresolved theft external
  counterparty conservation and `moneySupply` refresh; conservative offline
  hazards/health/security; AI observation fields; content payload metadata;
  deterministic forced hazard/illness/incident runs; 32-day small-town lab
  (seasons, hazards, illnesses/recoveries, incidents, invariants, needs/
  emotions, roles, snapshot/perf bounds).
- Updated `tests/town/perf.test.ts` first-state ceiling from 380 KB to 395 KB
  with rationale (measured 387,171 B at 50 residents after adding 4 new
  components + content metadata; snapshot at 1000 ticks measured ~281 KB,
  still under the 400 KB bound).
- Updated `tests/town-sim.test.ts` checks new day/summary/trace fields,
  formatters, resident health fields and invariant counters (existing default
  one-day trace test still passes unchanged in behavior).
- Existing suites remain green (new systems are additive; day-1 schedule and
  all existing component shapes/events preserved).

## 12. Measured lab (default seed `0x70a1d0`, 50 residents + 100 wildlife + 60 domestic)

| Run | ms/tick | Snapshot | Entities | Seasons/Hazards | Health | Security | Money | Invariants |
|---|---:|---:|---:|---|---|---|---|---|
| 5 days (12,000 ticks) | 2.347 | 425,201 B | 263 | spring year 1 day 6, 14 °C cool, no hazard (0 starts / 0 days) | avg 100, 0 sick, 0 new / 0 recovered / 0 deaths / 0 clinic | level 70, 0 incidents | supply 2686 + external 11 = 2697 conserved | ok=true, 101 samples, all counters 0 |
| 30 days (72,000 ticks) | 2.72 | 525,162 B | 245 (65 residents, 178 animals, world + visitor) | winter year 1 day 7, -5 °C freezing, no active hazard (2 starts / 6 hazard days: day 8 flood 3 days, day 15 drought severity 3 3 days) | avg 99.89 (min 95), 2 sick, 14 illnesses / 11 recoveries / 0 illness deaths / 5 clinic visits | level 77, 3 incidents / 3 resolved (incl. 1 prevented) / 3 patrols; last day 24 accident@orchard resolved | supply 2286 + external 411 = 2697 conserved | ok=true, 601 samples, all counters 0 |

Additional 30-day observations: population 65 (21 births, 6 old-age deaths,
0 illness deaths; 26 marriages), roles `missingWorkerRoles=[]`, needs (final
avg/min/max) hunger 61.23/24/81, thirst 42.98/23/67, energy 45.32/20/100,
social 79.69/7/98, hygiene 62.52/32/98, emotions fear 4.43/0/21, joy
71.09/53/99, anger 46.98/17/69, sadness 10.83/0/37, disgust 31.37/3/39;
snapshot size stayed in the historical 419–527 KB range, and the money ledger
audited `conserved=true` with external counterparty movements only from
trade/theft. A 32-day small-town run (16 residents, 0 animals; ~40 s in the
new test) also observes all four seasons, hazards, illnesses/recoveries and
incidents with all invariants zero. Runs were measured on the final code with
the 5-day/30-day default lab commands (`pnpm exec tsx scripts/town-sim.ts
--days 5|30 --quiet`); pre-optimization 30-day ms/tick was 3.114 before moving
lazy ResidentHealth creation to the 20-tick clinic cadence.

## 13. Limitations and intentional simplifications

- No snow weather kind / precipitation physics, no cloud simulation or
  client visual assets; temperature is a deterministic band from season,
  weather, phase and hazard. Hazard windows are town-wide (not per-tile).
- Hazards have 4 kinds and 1–3 severity; crop stress clamps at the existing
  `CROP_HEALTH_FLOOR = 30` (no crop destruction), market spoilage affects only
  perishable market stock. Offline hazards do not start new hazards or apply
  crop/forage stress (conservative closed-form state sync).
- Illness is one active episode per resident; contagion is modeled at the
  daily 07:00 pass using household/workplace/shared-indoor contacts, not
  individual-pathogen or continuous exposure; transmission is probabilistic
  deterministic hash (no individual mask/ventilation simulation). Clinic
  treatment is capacity-limited per day (3, matching beds) and requires a
  living doctor; there is no medicine good or inventory item for treatment.
- Injury from accidents is a direct health loss on `ResidentHealth` (not a
  full `injury` illness episode) and residents have no individual clothing
  insulation inventory; housing comfort/furniture and indoor shelter are the
  mitigation model.
- Security incidents are abstract town events (no physical culprit/movement
  or jail); unresolved theft is the only money-moving incident (to the
  external counterparty, conserved); resolved/prevented incidents cause
  emotion/relationship/health/skill/memory effects. Offline security is
  booking-only and never moves money.
- Old `docs/town.md` narrative still contains pre-2.4 statements (no
  seasons/health/illness); see merge notes below — do not treat those lines as
  current after merge.

## 14. Merge notes for `docs/town.md` (parent lane to apply)

When merging this layer into `docs/town.md` and the other town docs, update:

1. **Weather/clock** (§ Weather and seasonal helpers): replace "no seasons /
   8-day gentle crop factor" with the 32-day 4-season calendar, seasonal
   weather weights, temperature formulas and `SEASON_CROP_GROWTH` /
   `SEASON_FORAGE_REGROWTH`; note `TownWeather` remains `{ kind }` and
   `TownHazards` holds season/temperature/hazard state.
2. **Roles/needs/behavior**: add temperature/illness modifiers in the needs
   table, `isHarshEnvironment` shelter trigger, and the new `illness-clinic`
   / `illness-rest` behavior branches before work/school; mention `Hazard`
   shelter event payload.
3. **Crops/economy**: note crop season factors are now 4-season and hazard
   stress/spoilage runs in hazards system (money unaffected); update the old
   "seasons are the 8-day yield/growth factor only" limitation.
4. **Components table**: add `TownHazards`, `TownHealth`, `TownSecurity`,
   `ResidentHealth`; expand `TownStats` field list/notes with the 10 new
   counters and `residentDeaths = oldAge + illness`; expand `MemoryKind` list.
5. **Systems list**: insert hazards (after clock), health (after human
   lifecycle), security (after society) and update ecology/resident/emotions
   paragraphs.
6. **Events table**: add `town-season`, `town-hazard`, `hazard`, `illness`,
   `clinic`, `security`, `incident`; update `resident-died` cause union and
   `shelter` optional `hazard`.
7. **Content payload**: add `seasons/calendar/hazards/temperatureBands/
   illnesses/incidents/health/security` to the content field list.
8. **AI prompt/observation**: add season/hazard/temperature/health/security
   fields and guidance lines.
9. **Offline section**: append bounded hazards/health/security offline notes
   (no events/stats, wallets untouched, hazards expiry only).
10. **Lab/trace/formatters/invariants/limits**: add `environment/health/
    security` day/summary/trace fields, new event counters and invariant
    counters, and measured numbers from §12; remove old limitations "no
    resident health/illness", "non-old-age death only old age", "no four-season
    weather or hazards", "crops only 8-day factor"; update roadmap 2.4 status
    and performance/snapshot tables.
11. **Client/dashboard section**: add the client contract from §10 (future UI
    lane).
12. Other docs: `docs/town-human-lifecycle.md` (illness deaths reuse death/
    estate/succession), `docs/town-memory-relationships.md` (new memory kinds
    and clinic/guard relationship effects), `docs/town-economy.md` (clinic
    fee conserved resident→treasury; unresolved theft→externalBalance;
    seasonal crop factors/market spoilage), `docs/town-interiors-housing.md`
    (comfort mitigates temperature/hazard risk; clinic capacity used by
    treatment).
