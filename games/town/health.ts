/**
 * Resident health, illness, clinic treatment and mortality (roadmap 2.4).
 *
 * `ResidentHealth` is persisted/replicated per resident. `TownHealth` tracks
 * the daily pass. Deterministic daily checks at 07:00 use hash rolls driven by
 * season, weather/temperature band, active hazards, age, immunity, hygiene and
 * household/workplace contact; severe untreated illness can rarely cause
 * death through the shared human-lifecycle death hooks. Clinic treatment is
 * performed per-tick when a symptomatic resident rests at the clinic, bounded
 * by bed capacity and staff care skill, with a conserved resident->treasury fee.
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
  ResidentNeeds,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownEconomy,
  TownHazards,
  TownHealth,
  TownInteriors,
  TownRuntime,
  TownStats,
  TownWeather,
  type ResidentHealthComponent,
  type ResidentIllness,
  type TownHealthComponent,
} from "./components.js";
import {
  CLINIC_DAILY_CAPACITY,
  CLINIC_TREATMENT_FEE,
  CLINIC_TREATMENT_REDUCTION_DAYS,
  HEALTH_DAILY_BASE_RISK,
  HEALTH_DAILY_MINUTE,
  HEALTH_GRACE_DAYS,
  HEALTH_IMMUNITY_DECAY_FLOOR,
  HEALTH_MAX,
  HEALTH_MAX_NEW_ONSETS_FRACTION,
  HEALTH_MAX_SICK_FRACTION,
  HEALTH_MIN,
  HEALTH_RECOVERY_IMMUNITY_BOOST,
  ILLNESS_DEFS,
  INTERIOR_DEFS,
  ROLE_DEFS,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  isInteriorOpenAt,
  townTicks,
  type HazardSeverity,
  type IllnessKind,
} from "./content.js";
import {
  emitTownEvent,
  ensureRuntime,
  getWorldEntity,
  makeInitialResidentHealth,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import { cloneEconomy } from "./economy.js";
import { nudgeEmotions } from "./emotions.js";
import { handleResidentIllnessDeath } from "./human-system.js";
import { recordResidentMemory } from "./memory.js";
import { updateResidentRelationship } from "./relationships.js";
import { hash32 } from "./random.js";
import { applySkillProgress, emptyResidentSkills } from "./skills.js";

export const OFFLINE_HEALTH_MAX_DAYS = 3;
const BASE_DAILY_DRAIN: Readonly<Record<HazardSeverity, number>> = { 1: 3, 2: 8, 3: 16 };
const AGE_VULNERABILITY: Readonly<Record<string, number>> = {
  child: 1.25,
  teen: 1.05,
  adult: 1,
  elder: 1.25,
};

function clampHealth(value: number): number {
  if (!Number.isFinite(value)) return HEALTH_MIN;
  return Math.max(HEALTH_MIN, Math.min(HEALTH_MAX, Math.round(value)));
}

function clampImmunity(value: number): number {
  if (!Number.isFinite(value)) return HEALTH_IMMUNITY_DECAY_FLOOR;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function ensureTownHealthComponent(world: World, day: number): TownHealthComponent {
  const worldEid = getWorldEntity(world);
  let health = world.getComponent(worldEid, TownHealth);
  if (health === undefined) {
    health = { lastDailyDay: Math.max(1, day), lastOnsetDay: 0 };
    world.setComponent(worldEid, TownHealth, health);
  }
  return health;
}

export function ensureResidentHealth(
  world: World,
  seed: number,
  eid: EntityId,
  info: { id: string },
  day: number,
): ResidentHealthComponent {
  let health = world.getComponent(eid, ResidentHealth);
  if (health === undefined) {
    health = makeInitialResidentHealth(seed, info.id, day);
    world.setComponent(eid, ResidentHealth, health);
  }
  return health;
}

/** True when the resident's current illness is past incubation and symptomatic. */
export function isSymptomatic(
  health: ResidentHealthComponent | null | undefined,
  day: number,
): boolean {
  if (health === null || health === undefined || health.illness === null) return false;
  return day >= health.illness.symptomDay && day <= health.illness.endDay;
}

export function isIncubating(
  health: ResidentHealthComponent | null | undefined,
  day: number,
): boolean {
  if (health === null || health === undefined || health.illness === null) return false;
  return day < health.illness.symptomDay;
}

export function illnessLabel(kind: IllnessKind): string {
  return ILLNESS_DEFS[kind]?.label ?? kind;
}

/** Clinic open hours (08:00-18:00 every day), matching clinic interior def. */
export function isClinicOpen(minuteOfDay: number, weekday: number): boolean {
  const def = INTERIOR_DEFS["clinic"];
  if (def === undefined) return minuteOfDay >= 480 && minuteOfDay < 1080;
  return isInteriorOpenAt(def, minuteOfDay, weekday);
}

/** Living doctor able to staff the clinic (used by behavior + AI context). */
export function hasLivingDoctor(world: World): boolean {
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined || info.role !== "doctor") continue;
    const health = world.getComponent(eid, ResidentHealth);
    if (health === undefined || health.health > 15) return true;
  }
  return false;
}

function ageVulnerability(ageGroup: string): number {
  return AGE_VULNERABILITY[ageGroup] ?? 1;
}

function contagiousFactor(ilness: ResidentIllness | null, day: number): number {
  if (ilness === null) return 0;
  if (day > ilness.endDay) return 0;
  return day >= ilness.symptomDay ? 1 : 0.5;
}

function makeIllness(
  kind: IllnessKind,
  severity: HazardSeverity,
  startDay: number,
  symptomDay: number,
): ResidentIllness {
  const base = ILLNESS_DEFS[kind]?.baseDurationDays ?? 2;
  const duration = Math.max(1, Math.min(4, base + (severity - 1)));
  return {
    kind,
    severity,
    startDay,
    symptomDay,
    endDay: symptomDay + duration - 1,
    treated: false,
    treatmentDay: 0,
  };
}

function severityForRoll(roll: number): HazardSeverity {
  if (roll < 68) return 1;
  if (roll < 94) return 2;
  return 3;
}

function seasonalKind(
  season: string,
  weather: string,
  roll: number,
): IllnessKind {
  if (season === "winter") return roll < 0.58 || weather === "storm" ? "flu" : "cold";
  if (season === "autumn") return roll < 0.5 ? "cold" : roll < 0.75 ? "flu" : "foodborne";
  if (season === "summer") return roll < 0.45 ? "foodborne" : roll < 0.75 ? "cold" : "heatstroke";
  return roll < 0.45 ? "cold" : roll < 0.78 ? "foodborne" : "flu";
}

interface ResidentRow {
  eid: EntityId;
  info: {
    id: string;
    name: string;
    role: string;
    ageGroup: string;
    homeId: string;
    workplaceId: string | null;
  };
  state: { activity: string; placeId: string | null; indoor: boolean } | undefined;
  needs: { hunger: number; thirst: number; energy: number; social: number; hygiene: number } | undefined;
  skills: ReturnType<typeof emptyResidentSkills> | undefined;
}

function collectRows(world: World): ResidentRow[] {
  const rows: ResidentRow[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    rows.push({
      eid,
      info,
      state: world.getComponent(eid, ResidentState),
      needs: world.getComponent(eid, ResidentNeeds),
      skills: world.getComponent(eid, ResidentSkills),
    });
  }
  rows.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
  return rows;
}

/** Run the once-per-day health/illness pass (deterministic). */
export function runDailyHealthPass(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  runtime: ReturnType<typeof ensureRuntime>,
  day: number,
): void {
  const worldEid = getWorldEntity(world);
  const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const hazards = world.getComponent(worldEid, TownHazards);
  const activeHazard = hazards?.activeHazard ?? null;
  const season = hazards?.season ?? "spring";
  let rows = collectRows(world);
  if (rows.length === 0) return;
  const healthByEid = new Map<EntityId, ResidentHealthComponent>();
  for (const row of rows) {
    healthByEid.set(row.eid, ensureResidentHealth(world, sim.seed, row.eid, row.info, day));
  }

  let recoveries = 0;
  const dying: ResidentRow[] = [];

  // 1) Progress existing illnesses and recoveries.
  for (const row of rows) {
    const current = healthByEid.get(row.eid)!;
    const next: ResidentHealthComponent = { ...current };
    if (next.illness !== null) {
      const ill = { ...next.illness };
      if (day >= ill.endDay) {
        // Recovery.
        next.illness = null;
        next.health = clampHealth(next.health + 8 + ill.severity * 2);
        next.immunity = clampImmunity(next.immunity + HEALTH_RECOVERY_IMMUNITY_BOOST);
        recoveries += 1;
        if (world.hasComponent(row.eid, ResidentMemory)) {
          recordResidentMemory(world, row.eid, {
            tick: ctx.tick,
            kind: "recovery",
            importance: 30 + ill.severity * 5,
            valence: 20 + ill.severity * 4,
            placeId: row.info.homeId,
            summary: `Recovered from ${illnessLabel(ill.kind)}`,
          });
        }
        const emotions = world.getComponent(row.eid, Emotions);
        if (emotions !== undefined) {
          nudgeEmotions(world, row.eid, emotions, { joy: 4, sadness: -3, fear: -2 });
        }
        // Household care during recovery strengthens one deterministic bond.
        const helper = rows.find(
          (other) =>
            other.eid !== row.eid &&
            other.info.homeId === row.info.homeId &&
            world.hasEntity(other.eid),
        );
        if (helper !== undefined) {
          updateResidentRelationship(
            world,
            row.eid,
            helper.info.id,
            { familiarity: 1, trust: 2, affection: 2 },
            day,
          );
          updateResidentRelationship(
            world,
            helper.eid,
            row.info.id,
            { familiarity: 1, trust: 1, affection: 1 },
            day,
          );
        }
      } else if (day >= ill.symptomDay) {
        if (day === ill.symptomDay && ill.startDay !== day && world.hasComponent(row.eid, ResidentMemory)) {
          recordResidentMemory(world, row.eid, {
            tick: ctx.tick,
            kind: "illness",
            importance: 20 + ill.severity * 7,
            valence: -14 - ill.severity * 6,
            placeId: row.info.homeId,
            summary: `${illnessLabel(ill.kind)} symptoms began`,
          });
        }
        const vuln = ageVulnerability(row.info.ageGroup);
        const treatedFactor = ill.treated ? 0.4 : 1;
        const drain = Math.max(
          1,
          Math.round(BASE_DAILY_DRAIN[ill.severity] * vuln * treatedFactor),
        );
        next.health = Math.max(0, next.health - drain);
        const deathRoll =
          hash32(sim.seed, day, row.eid, 0xdead) / 4294967296;
        const severeUntreatedRisk =
          next.health <= 0 ||
          (ill.severity === 3 &&
            !ill.treated &&
            next.health <= 35 &&
            deathRoll < 0.5);
        if (severeUntreatedRisk) {
          dying.push(row);
        }
      } else {
        // Incubating: no drain, light immunity response.
        if (next.immunity < 100 && day % 2 === 0) next.immunity = clampImmunity(next.immunity + 1);
      }
      next.illness = next.illness === null ? null : ill;
    } else {
      if (next.health < HEALTH_MAX) next.health = clampHealth(next.health + 2);
      if (next.immunity > HEALTH_IMMUNITY_DECAY_FLOOR && day % 2 === 0) {
        next.immunity = clampImmunity(next.immunity - 1);
      }
    }
    next.lastCheckDay = day;
    healthByEid.set(row.eid, next);
  }

  const dyingIds = new Set(dying.map((row) => row.info.id));
  for (const row of rows) {
    if (dyingIds.has(row.info.id)) continue;
    const next = healthByEid.get(row.eid)!;
    const before = world.getComponent(row.eid, ResidentHealth);
    if (
      before === undefined ||
      before.health !== next.health ||
      before.immunity !== next.immunity ||
      before.illness !== next.illness ||
      before.lastCheckDay !== next.lastCheckDay
    ) {
      world.setComponent(row.eid, ResidentHealth, next);
    }
  }

  // 2) Illness deaths via the shared human-lifecycle death path.
  let illnessDeaths = 0;
  for (const row of dying) {
    if (!world.hasEntity(row.eid)) continue;
    if (handleResidentIllnessDeath(ctx, world, sim, row.info.id)) {
      illnessDeaths += 1;
    }
  }

  // 3) New illnesses (bounded per day and by active prevalence).
  rows = collectRows(world);
  let newOnsets = 0;
  const onsetKinds: Record<string, number> = {};
  if (rows.length > 0 && day > HEALTH_GRACE_DAYS) {
    const contagious: Array<{
      id: string;
      homeId: string;
      workplaceId: string | null;
      placeId: string | null;
      indoor: boolean;
      kind: IllnessKind;
      factor: number;
    }> = [];
    let activeIllCount = 0;
    for (const row of rows) {
      const health = world.getComponent(row.eid, ResidentHealth);
      if (health === undefined || health.illness === null) continue;
      activeIllCount += 1;
      const factor = contagiousFactor(health.illness, day);
      if (factor > 0) {
        contagious.push({
          id: row.info.id,
          homeId: row.info.homeId,
          workplaceId: row.info.workplaceId,
          placeId: row.state?.placeId ?? null,
          indoor: row.state?.indoor === true,
          kind: health.illness.kind,
          factor,
        });
      }
    }
    const maxNewOnsets = Math.max(1, Math.ceil(rows.length * HEALTH_MAX_NEW_ONSETS_FRACTION));
    const maxSick = Math.max(1, Math.floor(rows.length * HEALTH_MAX_SICK_FRACTION));
    const allowNew = activeIllCount < maxSick;
    if (allowNew) {
      for (const row of rows) {
        if (newOnsets >= maxNewOnsets) break;
        if (world.getComponent(row.eid, ResidentHealth)?.illness != null) continue;
        const health = world.getComponent(row.eid, ResidentHealth)!;
        const needs = row.needs;
        const ageFactor = ageVulnerability(row.info.ageGroup);
        const immunityFactor = Math.max(0.6, Math.min(1.15, 1.15 - health.immunity / 200));
        const hygieneFactor = needs !== undefined && needs.hygiene < 35 ? 1.35 : 1;
        const seasonFactor =
          season === "winter"
            ? 1.6
            : season === "autumn"
              ? 1.15
              : season === "summer"
                ? 0.75
                : 1;
        let risk = HEALTH_DAILY_BASE_RISK * ageFactor * immunityFactor * hygieneFactor * seasonFactor;
        let hazardRisk = 0;
        let hazardKind: IllnessKind | null = null;
        if (activeHazard !== null) {
          const roleDef = ROLE_DEFS[row.info.role as keyof typeof ROLE_DEFS];
          const outdoor = roleDef?.outdoorWork === true;
          let indoorFactor = 1.2;
          if (row.state?.indoor === true) {
            const interiors = world.getComponent(worldEid, TownInteriors);
            const homeComfort = interiors?.buildings[row.info.homeId]?.comfort ?? 50;
            indoorFactor = homeComfort >= 70 ? 0.35 : 0.6;
          }
          const exposure = outdoor ? 2.2 : indoorFactor;
          if (activeHazard.kind === "heatwave") {
            hazardRisk = 0.018 * activeHazard.severity * exposure;
            hazardKind = "heatstroke";
          } else if (activeHazard.kind === "drought") {
            hazardRisk = 0.008 * activeHazard.severity * exposure;
            hazardKind = "heatstroke";
          } else if (activeHazard.kind === "coldsnap") {
            hazardRisk = 0.016 * activeHazard.severity * exposure;
            hazardKind = "cold";
          } else if (activeHazard.kind === "flood") {
            hazardRisk = 0.014 * activeHazard.severity * exposure;
            hazardKind = "injury";
          }
        }
        let contactRisk = 0;
        let contactKind: IllnessKind | null = null;
        for (const other of contagious) {
          if (other.id === row.info.id) continue;
          const sameHome = other.homeId === row.info.homeId;
          const sameWork =
            row.info.workplaceId !== null &&
            other.workplaceId === row.info.workplaceId &&
            ROLE_DEFS[row.info.role as keyof typeof ROLE_DEFS]?.category === "worker";
          const sameIndoorPlace =
            other.placeId !== null &&
            other.indoor &&
            row.state?.indoor === true &&
            row.state.placeId === other.placeId;
          if (!sameHome && !sameWork && !sameIndoorPlace) continue;
          const base = sameHome ? 0.024 : sameWork ? 0.012 : 0.01;
          contactRisk += base * other.factor * (needs !== undefined && needs.hygiene < 40 ? 1.3 : 1);
          if (contactKind === null) contactKind = other.kind;
        }
        contactRisk = Math.min(0.25, contactRisk) * Math.max(0.7, 1.2 - health.immunity / 250);
        const chance = Math.min(0.35, risk + hazardRisk + contactRisk);
        const roll = hash32(sim.seed, day, row.eid, 0x111) / 4294967296;
        if (roll >= chance) continue;
        let kind: IllnessKind;
        if (contactKind !== null && hash32(sim.seed, day, row.eid, 0x222) % 100 < 60) {
          kind = contactKind;
        } else if (
          hazardKind !== null &&
          hazardRisk > 0 &&
          hash32(sim.seed, day, row.eid, 0x333) % 100 < 65
        ) {
          kind = hazardKind;
        } else {
          kind = seasonalKind(
            season,
            weather,
            hash32(sim.seed, day, row.eid, 0x444) / 4294967296,
          );
        }
        const severity = severityForRoll(hash32(sim.seed, day, row.eid, 0x555) % 100);
        const symptomDelay = hash32(sim.seed, day, row.eid, 0x666) % 3 === 0 ? 1 : 0;
        const symptomDay = day + symptomDelay;
        const illness = makeIllness(kind, severity, day, symptomDay);
        const next: ResidentHealthComponent = {
          ...health,
          health: clampHealth(health.health - (severity === 1 ? 2 : 4)),
          illness,
          lastCheckDay: day,
        };
        world.setComponent(row.eid, ResidentHealth, next);
        newOnsets += 1;
        onsetKinds[kind] = (onsetKinds[kind] ?? 0) + 1;
        if (symptomDay === day && world.hasComponent(row.eid, ResidentMemory)) {
          recordResidentMemory(world, row.eid, {
            tick: ctx.tick,
            kind: "illness",
            importance: 20 + severity * 7,
            valence: -14 - severity * 6,
            placeId: row.info.homeId,
            summary: `${illnessLabel(kind)} symptoms began`,
          });
        }
      }
    }
  }

  // 4) Bounded summary event + stats + bookkeeping.
  const stats = world.getComponent(worldEid, TownStats);
  if (stats !== undefined && (newOnsets > 0 || recoveries > 0)) {
    updateTownStats(world, {
      illnesses: stats.illnesses + newOnsets,
      recoveries: stats.recoveries + recoveries,
    });
  }
  if (newOnsets > 0 || recoveries > 0 || illnessDeaths > 0) {
    const parts: string[] = [];
    if (newOnsets > 0) parts.push(`${newOnsets} new illness${newOnsets === 1 ? "" : "es"}`);
    if (recoveries > 0) parts.push(`${recoveries} recovered`);
    if (illnessDeaths > 0) parts.push(`${illnessDeaths} died`);
    emitTownEvent(
      ctx,
      runtime,
      "illness",
      townTicks(60),
      `Town health: ${parts.join(", ")} (day ${day}).`,
      {
        day,
        newOnsets,
        recoveries,
        deaths: illnessDeaths,
        kinds: Object.fromEntries(Object.entries(onsetKinds).sort()),
      },
    );
  }
  const healthState = ensureTownHealthComponent(world, day);
  world.setComponent(worldEid, TownHealth, {
    lastDailyDay: day,
    lastOnsetDay: newOnsets > 0 ? day : healthState.lastOnsetDay,
  });
  void clock;
  void weather;
}

/** Apply one clinic treatment if the resident is eligible; returns true when treated. */
function tryTreatAtClinic(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  row: ResidentRow,
  day: number,
): { treated: boolean; feePaid: number; levelUps: number; doctorId: string | null } {
  if (!hasLivingDoctor(world)) return { treated: false, feePaid: 0, levelUps: 0, doctorId: null };
  const healthRaw = world.getComponent(row.eid, ResidentHealth);
  if (healthRaw === undefined || healthRaw.illness === null) {
    return { treated: false, feePaid: 0, levelUps: 0, doctorId: null };
  }
  const state = world.getComponent(row.eid, ResidentState);
  if (
    state === undefined ||
    !state.indoor ||
    state.placeId !== "clinic" ||
    (state.activity !== "resting" && state.activity !== "sleeping")
  ) {
    return { treated: false, feePaid: 0, levelUps: 0, doctorId: null };
  }
  if (healthRaw.illness.treated || day < healthRaw.illness.symptomDay) {
    return { treated: false, feePaid: 0, levelUps: 0, doctorId: null };
  }
  // Daily clinic capacity (matches clinic beds = 3).
  let treatedToday = 0;
  for (const eid of world.query(ResidentInfo)) {
    const h = world.getComponent(eid, ResidentHealth);
    if (h !== undefined && h.lastClinicDay === day) treatedToday += 1;
  }
  if (treatedToday >= CLINIC_DAILY_CAPACITY) {
    return { treated: false, feePaid: 0, levelUps: 0, doctorId: null };
  }

  // Pick the most skilled living doctor (tie-break entity id).
  let doctorEid: EntityId | null = null;
  let doctorId: string | null = null;
  let doctorCare = -1;
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined || info.role !== "doctor") continue;
    const doctorHealth = world.getComponent(eid, ResidentHealth);
    if (doctorHealth !== undefined && doctorHealth.health <= 15) continue;
    const skills = world.getComponent(eid, ResidentSkills);
    const care = skills?.levels.care ?? 0;
    if (care > doctorCare) {
      doctorCare = care;
      doctorEid = eid;
      doctorId = info.id;
    }
  }
  if (doctorEid === null || doctorId === null) {
    return { treated: false, feePaid: 0, levelUps: 0, doctorId: null };
  }

  const worldEid = getWorldEntity(world);
  let feePaid = 0;
  const econRaw = world.getComponent(row.eid, ResidentEconomy);
  if (econRaw !== undefined && econRaw.wallet >= CLINIC_TREATMENT_FEE) {
    world.setComponent(row.eid, ResidentEconomy, {
      ...econRaw,
      wallet: econRaw.wallet - CLINIC_TREATMENT_FEE,
      totalSpent: econRaw.totalSpent + CLINIC_TREATMENT_FEE,
    });
    const townEcoRaw = world.getComponent(worldEid, TownEconomy);
    if (townEcoRaw !== undefined) {
      const economy = cloneEconomy(townEcoRaw);
      economy.treasury += CLINIC_TREATMENT_FEE;
      world.setComponent(worldEid, TownEconomy, economy);
    }
    feePaid = CLINIC_TREATMENT_FEE;
  }

  const illness = { ...healthRaw.illness };
  illness.treated = true;
  illness.treatmentDay = day;
  const careBonus = doctorCare >= 50 ? 1 : 0;
  illness.endDay = Math.max(
    day + 1,
    illness.endDay - CLINIC_TREATMENT_REDUCTION_DAYS - careBonus,
  );
  const nextHealth: ResidentHealthComponent = {
    ...healthRaw,
    health: clampHealth(healthRaw.health + Math.max(4, Math.min(8, 4 + Math.round(doctorCare / 25)))),
    illness,
    lastClinicDay: day,
  };
  world.setComponent(row.eid, ResidentHealth, nextHealth);
  updateResidentRelationship(
    world,
    row.eid,
    doctorId,
    { familiarity: 3, trust: 4, affection: 3 },
    day,
  );
  if (world.hasComponent(row.eid, ResidentMemory)) {
    recordResidentMemory(world, row.eid, {
      tick: ctx.tick,
      kind: "clinic",
      importance: 30 + illness.severity * 5,
      valence: 14 + illness.severity * 3,
      placeId: "clinic",
      residentIds: [doctorId],
      summary: `Treated by ${doctorId} at the clinic`,
    });
  }
  const patientEmotions = world.getComponent(row.eid, Emotions);
  if (patientEmotions !== undefined) {
    nudgeEmotions(world, row.eid, patientEmotions, { joy: 2, fear: -2, sadness: -2 });
  }

  // Doctor practices care skill + records a memory.
  let levelUps = 0;
  const doctorSkills = world.getComponent(doctorEid, ResidentSkills) ?? emptyResidentSkills();
  const result = applySkillProgress(
    doctorSkills,
    "care",
    12 + illness.severity * 8,
  );
  if (result.changed) {
    world.setComponent(doctorEid, ResidentSkills, result.skills);
    levelUps = result.levelUps;
  }
  if (world.hasComponent(doctorEid, ResidentMemory)) {
    recordResidentMemory(world, doctorEid, {
      tick: ctx.tick,
      kind: "clinic",
      importance: 22,
      valence: 10,
      placeId: "clinic",
      residentIds: [row.info.id],
      summary: `Treated ${row.info.name}`,
    });
  }
  const doctorEmotions = world.getComponent(doctorEid, Emotions);
  if (doctorEmotions !== undefined) {
    nudgeEmotions(world, doctorEid, doctorEmotions, { joy: 2, sadness: -1 });
  }
  void sim;
  return { treated: true, feePaid, levelUps, doctorId };
}

/**
 * Health/clinic system: per-tick clinic treatment (staggered every 20 ticks)
 * plus the daily 07:00 health pass.
 */
export function createHealthSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const runtime = world.getComponent(worldEid, TownRuntime) ?? ensureRuntime(world);
    ensureTownHealthComponent(world, clock.day);

    // Clinic treatment check every 20 ticks (operational cadence, not game
    // time: treatment itself is a one-off daily capacity effect). Lazy
    // fallback health creation also runs at this cadence (fresh spawns always
    // have ResidentHealth from helpers.spawnResident).
    if (ctx.tick % 20 === 0) {
      let treatedCount = 0;
      let feeTotal = 0;
      let levelUps = 0;
      let lastDoctorId: string | null = null;
      for (const row of collectRows(world)) {
        ensureResidentHealth(world, sim.seed, row.eid, row.info, clock.day);
        const res = tryTreatAtClinic(ctx, world, sim, row, clock.day);
        if (!res.treated) continue;
        treatedCount += 1;
        feeTotal += res.feePaid;
        levelUps += res.levelUps;
        if (res.doctorId !== null) lastDoctorId = res.doctorId;
      }
      if (treatedCount > 0) {
        const stats = world.getComponent(worldEid, TownStats);
        if (stats !== undefined) {
          updateTownStats(world, {
            clinicVisits: stats.clinicVisits + treatedCount,
            ...(levelUps > 0 ? { skillLevelUps: stats.skillLevelUps + levelUps } : {}),
          });
        }
        emitTownEvent(
          ctx,
          runtime,
          "clinic",
          townTicks(30),
          `Clinic treated ${treatedCount} patient${treatedCount === 1 ? "" : "s"} (${feeTotal} coins in fees).`,
          {
            day: clock.day,
            treated: treatedCount,
            fee: feeTotal,
            doctorId: lastDoctorId,
          },
        );
      }
    }

    if (clock.day > ensureTownHealthComponent(world, clock.day).lastDailyDay && clock.minuteOfDay >= HEALTH_DAILY_MINUTE) {
      runDailyHealthPass(ctx, world, sim, runtime, clock.day);
    }
  };
}

/**
 * Bounded conservative offline health advance (no events, no stats, no new
 * illnesses, no deaths): existing illnesses recover if their end day passed or
 * lose at most a small capped health amount; healthy residents recover a
 * capped amount. Timers/lastCheckDay are moved forward so no backlog pass runs
 * on resume.
 */
export function advanceTownHealthOffline(
  world: World,
  seed: number,
  _fromTick: number,
  toTick: number,
): void {
  const worldEid = getWorldEntity(world);
  const clock = clockForTick(toTick);
  ensureTownHealthComponent(world, clock.day);
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    ensureResidentHealth(world, seed, eid, info, clock.day);
  }
  const elapsedDays = Math.max(0, Math.floor((toTick - _fromTick) / TOWN_TICKS_PER_DAY));
  if (elapsedDays <= 0) return;
  const daysApplied = Math.min(elapsedDays, OFFLINE_HEALTH_MAX_DAYS);
  const rows = collectRows(world);
  for (const row of rows) {
    const current = world.getComponent(row.eid, ResidentHealth);
    if (current === undefined) continue;
    const next: ResidentHealthComponent = { ...current };
    if (next.illness !== null) {
      if (clock.day >= next.illness.endDay) {
        next.illness = null;
        next.health = clampHealth(next.health + 8);
        next.immunity = clampImmunity(next.immunity + HEALTH_RECOVERY_IMMUNITY_BOOST);
      } else {
        const drain = Math.min(10, daysApplied * next.illness.severity * 2);
        next.health = Math.max(HEALTH_MIN, next.health - (next.illness.treated ? Math.ceil(drain / 2) : drain));
      }
    } else {
      next.health = clampHealth(next.health + daysApplied * 2);
    }
    const resumedDay =
      clock.minuteOfDay >= HEALTH_DAILY_MINUTE ? clock.day : Math.max(1, clock.day - 1);
    next.lastCheckDay = Math.max(next.lastCheckDay, resumedDay);
    world.setComponent(row.eid, ResidentHealth, next);
  }
  const healthState = ensureTownHealthComponent(world, clock.day);
  const resumedDay =
    clock.minuteOfDay >= HEALTH_DAILY_MINUTE ? clock.day : Math.max(1, clock.day - 1);
  if (resumedDay > healthState.lastDailyDay) {
    world.setComponent(worldEid, TownHealth, {
      lastDailyDay: resumedDay,
      lastOnsetDay: healthState.lastOnsetDay,
    });
  }
}
