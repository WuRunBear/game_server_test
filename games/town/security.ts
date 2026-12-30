/**
 * Town security, guard patrols and incidents (roadmap 2.4).
 *
 * `TownSecurity` is a persisted/replicated world singleton with the town
 * safety/trust level, one active incident awaiting guard response and the last
 * finalized incident for UI/trace. Daily deterministic rolls at 18:00 (while
 * the day guard shift is active) consider weekend/weather/hazard/crowding and
 * living guard coverage/skill; coverage can prevent incidents outright, and
 * pending incidents resolve after SECURITY_RESPONSE_TICKS using the best living
 * guard's guarding skill. Outcomes update bounded emotions/memories/
 * relationships/health, guard skills and (only for an unresolved theft) move a
 * small coin loss from the victim to the external counterparty balance so the
 * ledger stays strictly conserved.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  Emotions,
  ResidentEconomy,
  ResidentHealth,
  ResidentInfo,
  ResidentMemory,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownEconomy,
  TownHazards,
  TownRuntime,
  TownSecurity,
  TownStats,
  TownWeather,
  type SecurityIncident,
  type TownSecurityComponent,
} from "./components.js";
import {
  INCIDENT_DEFS,
  INCIDENT_KINDS,
  SECURITY_BASE_INCIDENT_CHANCE,
  SECURITY_COOLDOWN_DAYS,
  SECURITY_GRACE_DAYS,
  SECURITY_INCIDENT_MINUTE,
  SECURITY_INCIDENT_PLACES,
  SECURITY_INITIAL_LEVEL,
  SECURITY_MAX_INJURY_HEALTH_LOSS,
  SECURITY_MAX_THEFT_LOSS,
  SECURITY_RESPONSE_TICKS,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  isWeekendDay,
  tickForMinute,
  townTicks,
  seasonForDay,
  type HazardSeverity,
  type IncidentKind,
  type Season,
  type WeatherKind,
} from "./content.js";
import {
  emitTownEvent,
  ensureRuntime,
  getWorldEntity,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import {
  cloneEconomy,
  computeMoneySupplyTown,
  sumResidentWallets,
  sumVisitorWallets,
} from "./economy.js";
import { nudgeEmotions } from "./emotions.js";
import { recordResidentMemory } from "./memory.js";
import { updateResidentRelationship } from "./relationships.js";
import { hash32, hashString } from "./random.js";
import { applySkillProgress, emptyResidentSkills } from "./skills.js";

export const OFFLINE_SECURITY_MAX_DAYS = 3;

function cloneIncident(incident: SecurityIncident | null): SecurityIncident | null {
  return incident === null ? null : { ...incident };
}

export function cloneSecurity(state: TownSecurityComponent): TownSecurityComponent {
  return {
    lastDailyDay: state.lastDailyDay,
    securityLevel: state.securityLevel,
    activeIncident: cloneIncident(state.activeIncident),
    lastIncident: cloneIncident(state.lastIncident),
    lastIncidentDay: state.lastIncidentDay,
    cooldownUntilDay: state.cooldownUntilDay,
    patrols: state.patrols,
  };
}

export function createInitialSecurity(day = 1): TownSecurityComponent {
  return {
    lastDailyDay: Math.max(1, day),
    securityLevel: SECURITY_INITIAL_LEVEL,
    activeIncident: null,
    lastIncident: null,
    lastIncidentDay: 0,
    cooldownUntilDay: 0,
    patrols: 0,
  };
}

export function ensureSecurity(world: World, day: number): TownSecurityComponent {
  const worldEid = getWorldEntity(world);
  let security = world.getComponent(worldEid, TownSecurity);
  if (security === undefined) {
    security = createInitialSecurity(day);
    world.setComponent(worldEid, TownSecurity, security);
  }
  return security;
}

function clampLevel(value: number): number {
  if (!Number.isFinite(value)) return SECURITY_INITIAL_LEVEL;
  return Math.max(0, Math.min(100, Math.round(value)));
}

interface GuardInfo {
  eid: EntityId;
  id: string;
  skill: number;
  onDuty: boolean;
}

function livingGuards(world: World): GuardInfo[] {
  const guards: GuardInfo[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined || info.role !== "guard") continue;
    const health = world.getComponent(eid, ResidentHealth);
    if (health !== undefined && health.health <= 15) continue;
    const skills = world.getComponent(eid, ResidentSkills);
    const skill = skills?.levels.guarding ?? 0;
    const state = world.getComponent(eid, ResidentState);
    const onDuty =
      state !== undefined &&
      state.activity === "working" &&
      state.placeId === "guard-post";
    guards.push({ eid, id: info.id, skill, onDuty });
  }
  guards.sort(
    (a, b) =>
      b.skill - a.skill ||
      Number(b.onDuty) - Number(a.onDuty) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return guards;
}

interface SecurityResidentRow {
  eid: EntityId;
  id: string;
  name: string;
  role: string;
  ageGroup: string;
  homeId: string;
  workplaceId: string | null;
  activity: string;
  placeId: string | null;
  indoor: boolean;
  wallet: number;
  health: number;
}

function livingResidentRows(world: World): SecurityResidentRow[] {
  const rows: SecurityResidentRow[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    const state = world.getComponent(eid, ResidentState);
    const econ = world.getComponent(eid, ResidentEconomy);
    const health = world.getComponent(eid, ResidentHealth);
    rows.push({
      eid,
      id: info.id,
      name: info.name,
      role: info.role,
      ageGroup: info.ageGroup,
      homeId: info.homeId,
      workplaceId: info.workplaceId,
      activity: state?.activity ?? "idle",
      placeId: state?.placeId ?? null,
      indoor: state?.indoor ?? false,
      wallet: econ?.wallet ?? 0,
      health: health?.health ?? 100,
    });
  }
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows;
}

/** Deterministic incident place for a day. */
export function incidentPlaceForDay(seed: number, day: number): string {
  const idx = hash32(seed, day, 0x91ac) % SECURITY_INCIDENT_PLACES.length;
  return SECURITY_INCIDENT_PLACES[idx]!;
}

/** Pure deterministic incident kind from place, season, weather and hazard presence. */
export function incidentKindForDay(
  seed: number,
  day: number,
  placeId: string,
  season: Season,
  weather: WeatherKind,
  hasHazard: boolean,
): IncidentKind {
  const roll = hash32(seed, day, hashString(placeId), 0x71ad);
  if (placeId === "tavern") {
    return roll % 100 < (isWeekendDay(day) ? 80 : 60) ? "dispute" : "theft";
  }
  if (placeId === "market" || placeId === "shop") {
    if (hasHazard && roll % 100 < 30) return "accident";
    return roll % 100 < 62 ? "theft" : "dispute";
  }
  if (placeId === "plaza") {
    return roll % 100 < 55 ? "dispute" : "accident";
  }
  if (placeId === "bakery") {
    return roll % 100 < 60 ? "accident" : "theft";
  }
  // farm-field / orchard (town edge)
  if (placeId === "farm-field" || placeId === "orchard") {
    const edgeRisk =
      season === "winter" ||
      season === "autumn" ||
      weather === "storm" ||
      weather === "rain" ||
      hasHazard;
    if (edgeRisk && roll % 100 < 35) return "accident";
    if (roll % 100 < 70) return "predator_sighting";
    return "accident";
  }
  return "accident";
}

function pickParticipants(
  rows: readonly SecurityResidentRow[],
  kind: IncidentKind,
  placeId: string,
  day: number,
  seed: number,
): { victimId: string | null; otherId: string | null; severity: HazardSeverity } {
  if (rows.length === 0) return { victimId: null, otherId: null, severity: 1 };
  const roll = hash32(seed, day, 0x9a71);
  let victimId: string | null = null;
  let otherId: string | null = null;
  if (kind === "theft") {
    // Wealthiest resident (tie-break id) is the theft victim.
    const sorted = rows.slice().sort((a, b) => b.wallet - a.wallet || (a.id < b.id ? -1 : 1));
    victimId = sorted[0]?.id ?? null;
  } else if (kind === "dispute") {
    const adults = rows.filter((r) => r.ageGroup === "adult" || r.ageGroup === "teen");
    const pool = adults.length >= 2 ? adults : rows;
    const first = pool[roll % pool.length]?.id ?? null;
    let second: string | null = null;
    for (let i = 1; i < pool.length; i += 1) {
      const candidate = pool[(roll + i) % pool.length]!;
      if (candidate.id !== first) {
        second = candidate.id;
        break;
      }
    }
    victimId = first;
    otherId = second;
  } else if (kind === "accident") {
    const atPlace = rows.filter((r) => r.placeId === placeId);
    const pool = atPlace.length > 0 ? atPlace : rows;
    victimId = pool[roll % pool.length]?.id ?? null;
  } else {
    // Predator sighting: rural workers first, else deterministic resident.
    const rural = rows.filter(
      (r) =>
        r.workplaceId === "farm-field" ||
        r.workplaceId === "stable" ||
        r.workplaceId === "riverbank" ||
        r.role === "farmer" ||
        r.role === "stablehand",
    );
    const pool = rural.length > 0 ? rural : rows;
    victimId = pool[roll % pool.length]?.id ?? null;
  }
  const severity = (1 + (hash32(seed, day, 0x5e7, 0x1d) % 3)) as HazardSeverity;
  return { victimId, otherId, severity };
}

/** Deterministic guard coverage/prevention/resolution preview used by tests. */
export function guardCoveragePreview(
  world: World,
): { guardCount: number; onDuty: number; avgSkill: number; preventChance: number } {
  const guards = livingGuards(world);
  if (guards.length === 0) {
    return { guardCount: 0, onDuty: 0, avgSkill: 0, preventChance: 0 };
  }
  let skillSum = 0;
  let onDuty = 0;
  for (const guard of guards) {
    skillSum += guard.skill;
    if (guard.onDuty) onDuty += 1;
  }
  const avgSkill = skillSum / guards.length;
  const security = world.getComponent(getWorldEntity(world), TownSecurity);
  const level = security?.securityLevel ?? SECURITY_INITIAL_LEVEL;
  const preventChance = Math.max(
    0,
    Math.min(0.55, onDuty * 0.15 + avgSkill / 400 + (level - 50) / 500),
  );
  return { guardCount: guards.length, onDuty, avgSkill, preventChance };
}

function findResidentEid(world: World, id: string | null): EntityId | null {
  if (id === null) return null;
  for (const eid of world.query(ResidentInfo)) {
    if (world.getComponent(eid, ResidentInfo)?.id === id) return eid;
  }
  return null;
}

function recordIncidentMemory(
  world: World,
  eid: EntityId | null,
  tick: number,
  kind: "incident",
  importance: number,
  valence: number,
  placeId: string,
  otherId: string | null,
  summary: string,
): void {
  if (eid === null || !world.hasEntity(eid) || !world.hasComponent(eid, ResidentMemory)) return;
  const input: {
    tick: number;
    kind: "incident";
    importance: number;
    valence: number;
    placeId: string;
    residentIds?: string[];
    summary: string;
  } = {
    tick,
    kind,
    importance,
    valence,
    placeId,
    summary: summary.slice(0, 80),
  };
  if (otherId !== null) input.residentIds = [otherId];
  recordResidentMemory(world, eid, input);
}

function practiceGuarding(
  world: World,
  guardEid: EntityId | null,
  amount: number,
): number {
  if (guardEid === null || !world.hasEntity(guardEid)) return 0;
  const skills = world.getComponent(guardEid, ResidentSkills) ?? emptyResidentSkills();
  const result = applySkillProgress(skills, "guarding", amount);
  if (result.changed) world.setComponent(guardEid, ResidentSkills, result.skills);
  return result.levelUps;
}

interface ResolveOutcome {
  incident: SecurityIncident;
  levelUps: number;
  encounterDelta: number;
}

/**
 * Apply outcomes of a finalized incident (status already set to resolved,
 * prevented or unresolved). Used by online resolution and prevention paths.
 */
function applyIncidentOutcome(
  ctx: GameContext | null,
  world: World,
  sim: TownSim,
  incident: SecurityIncident,
  status: "resolved" | "prevented" | "unresolved",
  responder: GuardInfo | null,
  tick: number,
): ResolveOutcome {
  const worldEid = getWorldEntity(world);
  const finalIncident: SecurityIncident = {
    ...incident,
    status,
    responderId: responder?.id ?? incident.responderId,
    resolvedTick: tick,
    reportedTick: incident.reportedTick,
    resolveTick: incident.resolveTick,
  };
  const victimEid = findResidentEid(world, finalIncident.victimId);
  const otherEid = findResidentEid(world, finalIncident.otherId);
  const guardEid = findResidentEid(world, finalIncident.responderId);
  const placeName = finalIncident.placeId;
  let levelUps = 0;
  let encounterDelta = 0;
  let lossCoins = 0;
  let injuryHealthLoss = 0;

  if (finalIncident.kind === "theft") {
    if (status === "unresolved" && victimEid !== null) {
      const econ = world.getComponent(victimEid, ResidentEconomy);
      if (econ !== undefined && econ.wallet > 0) {
        const maxLoss = Math.min(
          SECURITY_MAX_THEFT_LOSS,
          1 + finalIncident.severity,
        );
        lossCoins = Math.min(econ.wallet, maxLoss);
        world.setComponent(victimEid, ResidentEconomy, {
          ...econ,
          wallet: econ.wallet - lossCoins,
        });
        // Thief escapes with the coins: add to the external counterparty
        // balance so townMoney + externalBalance stays conserved.
        const townEcoRaw = world.getComponent(worldEid, TownEconomy);
        if (townEcoRaw !== undefined) {
          const economy = cloneEconomy(townEcoRaw);
          economy.externalBalance += lossCoins;
          world.setComponent(worldEid, TownEconomy, economy);
          const stats = world.getComponent(worldEid, TownStats);
          if (stats !== undefined) {
            updateTownStats(world, {
              moneySupply: computeMoneySupplyTown(
                economy,
                sumResidentWallets(world),
                sumVisitorWallets(world),
              ),
            });
          }
        }
      }
    }
    if (victimEid !== null) {
      const emotions = world.getComponent(victimEid, Emotions);
      if (emotions !== undefined) {
        nudgeEmotions(
          world,
          victimEid,
          emotions,
          status === "unresolved"
            ? { fear: 6, joy: -4, anger: 5 }
            : { fear: 3, joy: -2, anger: 2 },
        );
      }
      recordIncidentMemory(
        world,
        victimEid,
        tick,
        "incident",
        status === "unresolved" ? 42 : 30,
        status === "unresolved" ? -32 : -12,
        placeName,
        finalIncident.responderId,
        status === "unresolved"
          ? `Theft at ${placeName}`
          : `Theft at ${placeName} resolved by guard`,
      );
      if (guardEid !== null) {
        encounterDelta += 1;
        updateResidentRelationship(
          world,
          victimEid,
          finalIncident.responderId!,
          { familiarity: 4, trust: 4, affection: 2 },
          finalIncident.day,
        );
      }
    }
  } else if (finalIncident.kind === "dispute") {
    const conflictDelta = status === "resolved" || status === "prevented" ? 4 : 8;
    for (const [eid, otherId] of [
      [victimEid, finalIncident.otherId],
      [otherEid, finalIncident.victimId],
    ] as const) {
      if (eid === null || otherId === null) continue;
      const emotions = world.getComponent(eid, Emotions);
      if (emotions !== undefined) {
        nudgeEmotions(world, eid, emotions, {
          anger: status === "resolved" || status === "prevented" ? 4 : 8,
          joy: -3,
          fear: 2,
        });
      }
      updateResidentRelationship(
        world,
        eid,
        otherId,
        { familiarity: 2, conflict: conflictDelta },
        finalIncident.day,
      );
      recordIncidentMemory(
        world,
        eid,
        tick,
        "incident",
        28 + conflictDelta,
        -18 - conflictDelta,
        placeName,
        otherId,
        `Dispute at ${placeName}`,
      );
    }
  } else if (finalIncident.kind === "accident") {
    if (victimEid !== null) {
      const baseLoss =
        status === "resolved" || status === "prevented"
          ? finalIncident.severity
          : finalIncident.severity * 2 + 2;
      injuryHealthLoss = Math.max(0, Math.min(SECURITY_MAX_INJURY_HEALTH_LOSS, baseLoss));
      if (injuryHealthLoss > 0) {
        const health = world.getComponent(victimEid, ResidentHealth);
        if (health !== undefined) {
          world.setComponent(victimEid, ResidentHealth, {
            ...health,
            health: Math.max(1, health.health - injuryHealthLoss),
          });
        }
      }
      const emotions = world.getComponent(victimEid, Emotions);
      if (emotions !== undefined) {
        nudgeEmotions(world, victimEid, emotions, { fear: 5, sadness: 2, joy: -2 });
      }
      recordIncidentMemory(
        world,
        victimEid,
        tick,
        "incident",
        30 + injuryHealthLoss,
        -12 - injuryHealthLoss * 2,
        placeName,
        finalIncident.responderId,
        `Accident at ${placeName}`,
      );
    }
  } else {
    // predator_sighting
    if (victimEid !== null) {
      const emotions = world.getComponent(victimEid, Emotions);
      if (emotions !== undefined) {
        nudgeEmotions(
          world,
          victimEid,
          emotions,
          status === "resolved" || status === "prevented"
            ? { fear: 4, sadness: 1 }
            : { fear: 8, sadness: 2, joy: -2 },
        );
      }
      recordIncidentMemory(
        world,
        victimEid,
        tick,
        "incident",
        30,
        -14,
        placeName,
        finalIncident.responderId,
        `Predator sighting at ${placeName}`,
      );
    }
  }

  if (guardEid !== null) {
    levelUps += practiceGuarding(world, guardEid, 12 + finalIncident.severity * 6);
    const guardEmotions = world.getComponent(guardEid, Emotions);
    if (guardEmotions !== undefined) {
      nudgeEmotions(world, guardEid, guardEmotions, {
        joy: status === "unresolved" ? 1 : 3,
        fear: status === "unresolved" ? 1 : -1,
      });
    }
    recordIncidentMemory(
      world,
      guardEid,
      tick,
      "incident",
      status === "prevented" ? 34 : 38,
      status === "unresolved" ? -10 : 18,
      placeName,
      finalIncident.victimId,
      `${INCIDENT_DEFS[finalIncident.kind].label} at ${placeName}: ${status}`,
    );
  }

  finalIncident.lossCoins = lossCoins;
  finalIncident.injuryHealthLoss = injuryHealthLoss;

  const stats = world.getComponent(worldEid, TownStats);
  if (stats !== undefined) {
    const patch: Partial<typeof stats> = {};
    if (status === "resolved") patch.incidentsResolved = stats.incidentsResolved + 1;
    if (status === "prevented") {
      patch.incidentsResolved = (patch.incidentsResolved ?? stats.incidentsResolved) + 1;
      patch.incidentsPrevented = stats.incidentsPrevented + 1;
    }
    if (responder !== null) {
      patch.patrols = stats.patrols + 1;
    }
    if (levelUps > 0) {
      patch.skillLevelUps = stats.skillLevelUps + levelUps;
    }
    if (Object.keys(patch).length > 0) updateTownStats(world, patch);
  }
  void sim;
  void encounterDelta;
  void INCIDENT_KINDS;
  return { incident: finalIncident, levelUps, encounterDelta };
}

/** Resolve a pending incident using the best living guard (or fail without one). */
export function resolveActiveIncident(
  ctx: GameContext | null,
  world: World,
  sim: TownSim,
  runtime: ReturnType<typeof ensureRuntime>,
  state: TownSecurityComponent,
  tick: number,
): TownSecurityComponent {
  const incident = state.activeIncident;
  if (incident === null) return state;
  const next = cloneSecurity(state);
  const guard = livingGuards(world)[0] ?? null;
  let status: "resolved" | "unresolved" = "unresolved";
  if (guard !== null) {
    const skillPart = guard.skill / 250;
    const dutyPart = guard.onDuty ? 0.15 : 0;
    const levelPart = (next.securityLevel - 50) / 400;
    const chance = Math.max(
      0.2,
      Math.min(0.95, 0.55 + skillPart + dutyPart + levelPart - incident.severity * 0.08),
    );
    const roll =
      hash32(sim.seed, incident.day, hashString(incident.id), 0x7e5) / 4294967296;
    if (roll < chance) status = "resolved";
  }
  const outcome = applyIncidentOutcome(
    ctx,
    world,
    sim,
    incident,
    status,
    guard,
    tick,
  );
  const finalIncident = outcome.incident;
  next.activeIncident = null;
  next.lastIncident = finalIncident;
  next.lastIncidentDay = finalIncident.day;
  next.securityLevel = clampLevel(
    next.securityLevel + (status === "resolved" ? 2 : -4),
  );
  next.cooldownUntilDay = Math.max(
    next.cooldownUntilDay,
    finalIncident.day + SECURITY_COOLDOWN_DAYS,
  );
  if (guard !== null) next.patrols += 1;
  if (ctx !== null) {
    emitTownEvent(
      ctx,
      runtime,
      "incident",
      townTicks(60),
      status === "resolved"
        ? `Guards resolved a ${INCIDENT_DEFS[finalIncident.kind].label.toLowerCase()} at ${finalIncident.placeId}.`
        : `A ${INCIDENT_DEFS[finalIncident.kind].label.toLowerCase()} at ${finalIncident.placeId} went unresolved.`,
      {
        day: finalIncident.day,
        incidentId: finalIncident.id,
        incident: finalIncident.kind,
        placeId: finalIncident.placeId,
        severity: finalIncident.severity,
        status,
        responderId: finalIncident.responderId,
        victimId: finalIncident.victimId,
        otherId: finalIncident.otherId,
        lossCoins: finalIncident.lossCoins,
        injuryHealthLoss: finalIncident.injuryHealthLoss,
      },
    );
  }
  return next;
}

/** Roll the daily incident at 18:00; returns next state + whether incident generated. */
export function runDailySecurityRoll(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  runtime: ReturnType<typeof ensureRuntime>,
  state: TownSecurityComponent,
  clock: { day: number; minuteOfDay: number },
  tick: number,
): TownSecurityComponent {
  const next = cloneSecurity(state);
  next.lastDailyDay = clock.day;
  if (next.activeIncident !== null) return next;
  if (clock.day <= SECURITY_GRACE_DAYS) return next;
  if (clock.day < next.cooldownUntilDay) return next;
  const worldEid = getWorldEntity(world);
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const hazards = world.getComponent(worldEid, TownHazards);
  const hazard = hazards?.activeHazard ?? null;
  const season = seasonForDay(clock.day);
  const coverage = guardCoveragePreview(world);
  const rows = livingResidentRows(world);
  const crowded = rows.filter(
    (r) =>
      r.placeId === "tavern" ||
      r.placeId === "market" ||
      r.placeId === "plaza" ||
      r.placeId === "shop",
  ).length;
  let chance = SECURITY_BASE_INCIDENT_CHANCE;
  if (isWeekendDay(clock.day)) chance *= 1.1;
  if (weather === "rain") chance += 0.02;
  else if (weather === "storm") chance += 0.04;
  if (season === "winter") chance += 0.02;
  if (hazard !== null) chance += 0.02;
  chance += Math.min(0.05, crowded / 300);
  const guardMitigation = Math.min(
    0.65,
    coverage.onDuty * 0.12 + coverage.avgSkill / 500,
  );
  chance *= 1 - guardMitigation;
  chance = Math.max(0.02, Math.min(0.4, chance));
  const roll = hash32(sim.seed, clock.day, 0x1d1d) / 4294967296;
  if (roll >= chance) return next;

  const placeId = incidentPlaceForDay(sim.seed, clock.day);
  const kind = incidentKindForDay(
    sim.seed,
    clock.day,
    placeId,
    season,
    weather,
    hazard !== null,
  );
  const participants = pickParticipants(rows, kind, placeId, clock.day, sim.seed);
  const incident: SecurityIncident = {
    id: `inc-${clock.day}-${(hash32(sim.seed, clock.day, 0x1d) % 1000).toString(36)}`,
    kind,
    day: clock.day,
    placeId,
    severity: participants.severity,
    status: "pending",
    victimId: participants.victimId,
    otherId: participants.otherId,
    responderId: null,
    reportedTick: tick,
    resolveTick: tick + SECURITY_RESPONSE_TICKS,
    resolvedTick: null,
    lossCoins: 0,
    injuryHealthLoss: 0,
  };
  const statsBefore = world.getComponent(worldEid, TownStats);
  if (statsBefore !== undefined) {
    updateTownStats(world, { incidents: statsBefore.incidents + 1 });
  }
  next.cooldownUntilDay = Math.max(
    next.cooldownUntilDay,
    clock.day + SECURITY_COOLDOWN_DAYS,
  );

  // Guard coverage can prevent the incident before it escalates.
  const preventRoll = hash32(sim.seed, clock.day, 0x9e1) / 4294967296;
  const guard = livingGuards(world)[0] ?? null;
  if (guard !== null && preventRoll < coverage.preventChance) {
    const outcome = applyIncidentOutcome(
      ctx,
      world,
      sim,
      incident,
      "prevented",
      guard,
      tick,
    );
    next.lastIncident = outcome.incident;
    next.lastIncidentDay = clock.day;
    next.securityLevel = clampLevel(next.securityLevel + 3);
    next.patrols += 1;
    emitTownEvent(
      ctx,
      runtime,
      "incident",
      townTicks(60),
      `Guard ${guard.id} prevented a ${INCIDENT_DEFS[kind].label.toLowerCase()} at ${placeId}.`,
      {
        day: clock.day,
        incidentId: incident.id,
        incident: kind,
        placeId,
        severity: incident.severity,
        status: "prevented",
        responderId: guard.id,
        victimId: incident.victimId,
        otherId: incident.otherId,
        lossCoins: 0,
        injuryHealthLoss: 0,
      },
    );
    return next;
  }

  next.activeIncident = incident;
  emitTownEvent(
    ctx,
    runtime,
    "security",
    townTicks(60),
    `Report: ${INCIDENT_DEFS[kind].label.toLowerCase()} at ${placeId}.`,
    {
      day: clock.day,
      incidentId: incident.id,
      incident: kind,
      placeId,
      severity: incident.severity,
      status: "pending",
      victimId: incident.victimId,
      otherId: incident.otherId,
    },
  );
  return next;
}

export function createSecuritySystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const runtime = world.getComponent(worldEid, TownRuntime) ?? ensureRuntime(world);
    let security = ensureSecurity(world, clock.day);
    let changed = false;

    if (
      security.activeIncident !== null &&
      ctx.tick >= security.activeIncident.resolveTick
    ) {
      security = resolveActiveIncident(ctx, world, sim, runtime, security, ctx.tick);
      changed = true;
    }

    if (
      clock.day > security.lastDailyDay &&
      clock.minuteOfDay >= SECURITY_INCIDENT_MINUTE
    ) {
      security = runDailySecurityRoll(
        ctx,
        world,
        sim,
        runtime,
        security,
        clock,
        ctx.tick,
      );
      changed = true;
    }

    if (changed) world.setComponent(worldEid, TownSecurity, security);
  };
}

/**
 * Bounded simplified offline security advance: pending incidents finalize
 * deterministically, and up to OFFLINE_SECURITY_MAX_DAYS daily rolls can
 * produce abstract incidents that only update TownSecurity bookkeeping. No
 * events, no stats, no memories, no money movement and no injuries offline.
 */
export function advanceTownSecurityOffline(
  world: World,
  seed: number,
  fromTick: number,
  toTick: number,
): void {
  const worldEid = getWorldEntity(world);
  const clock = clockForTick(toTick);
  const current = ensureSecurity(world, clock.day);
  if (toTick <= fromTick) return;
  const next = cloneSecurity(current);
  const elapsedDays = Math.max(0, Math.floor((toTick - fromTick) / TOWN_TICKS_PER_DAY));
  const daysApplied = Math.min(elapsedDays, OFFLINE_SECURITY_MAX_DAYS);
  const resumeDay = Math.floor(toTick / TOWN_TICKS_PER_DAY) + 1;
  const firstRollDay = Math.max(1, resumeDay - daysApplied + 1);

  if (next.activeIncident !== null) {
    const guard = livingGuards(world)[0] ?? null;
    next.lastIncident = {
      ...next.activeIncident,
      status: guard !== null ? "resolved" : "unresolved",
      responderId: guard?.id ?? null,
      resolvedTick: toTick,
      lossCoins: 0,
      injuryHealthLoss: 0,
    };
    next.lastIncidentDay = next.activeIncident.day;
    next.activeIncident = null;
    next.securityLevel = clampLevel(next.securityLevel + (guard !== null ? 2 : -2));
    if (guard !== null) next.patrols += 1;
  }

  for (let i = 0; i < daysApplied; i += 1) {
    const day = firstRollDay + i;
    if (day <= SECURITY_GRACE_DAYS) continue;
    if (day < next.cooldownUntilDay) continue;
    if (next.activeIncident !== null) continue;
    const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
    const hazards = world.getComponent(worldEid, TownHazards);
    const hazard = hazards?.activeHazard ?? null;
    const coverage = guardCoveragePreview(world);
    let chance = SECURITY_BASE_INCIDENT_CHANCE;
    if (isWeekendDay(day)) chance *= 1.1;
    if (weather === "storm") chance += 0.04;
    if (hazard !== null) chance += 0.02;
    chance *= 1 - Math.min(0.65, coverage.onDuty * 0.12 + coverage.avgSkill / 500);
    chance = Math.max(0.02, Math.min(0.4, chance));
    const roll = hash32(seed, day, 0x1d1d) / 4294967296;
    if (roll >= chance) continue;
    const placeId = incidentPlaceForDay(seed, day);
    const kind = incidentKindForDay(
      seed,
      day,
      placeId,
      seasonForDay(day),
      weather,
      hazard !== null,
    );
    const rows = livingResidentRows(world);
    const participants = pickParticipants(rows, kind, placeId, day, seed);
    const guard = livingGuards(world)[0] ?? null;
    const resolveRoll = hash32(seed, day, 0x9e1) / 4294967296;
    const resolved = guard !== null && resolveRoll < 0.65;
    const status = guard !== null && resolveRoll < coverage.preventChance
      ? "prevented"
      : resolved
        ? "resolved"
        : "unresolved";
    const incident: SecurityIncident = {
      id: `inc-${day}-${(hash32(seed, day, 0x1d) % 1000).toString(36)}`,
      kind,
      day,
      placeId,
      severity: participants.severity,
      status,
      victimId: participants.victimId,
      otherId: participants.otherId,
      responderId: guard?.id ?? null,
      reportedTick: tickForMinute(day, SECURITY_INCIDENT_MINUTE),
      resolveTick: tickForMinute(day, SECURITY_INCIDENT_MINUTE) + SECURITY_RESPONSE_TICKS,
      resolvedTick: tickForMinute(day, SECURITY_INCIDENT_MINUTE) + SECURITY_RESPONSE_TICKS,
      lossCoins: 0,
      injuryHealthLoss: 0,
    };
    next.lastIncident = incident;
    next.lastIncidentDay = day;
    next.cooldownUntilDay = Math.max(next.cooldownUntilDay, day + SECURITY_COOLDOWN_DAYS);
    next.securityLevel = clampLevel(
      next.securityLevel + (status === "unresolved" ? -2 : 2),
    );
    if (guard !== null) next.patrols += 1;
  }

  const resumedDay =
    clock.minuteOfDay >= SECURITY_INCIDENT_MINUTE ? clock.day : Math.max(1, clock.day - 1);
  next.lastDailyDay = Math.max(next.lastDailyDay, resumedDay);
  world.setComponent(worldEid, TownSecurity, next);
}
