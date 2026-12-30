/**
 * Human/resident lifecycle system: daily aging/stage transitions, courtship and
 * marriage (shared home), conception/pregnancy and births, old-age deaths,
 * household/home inheritance and job succession.
 *
 * The system is deterministic (fixed-tick/seed hashes, no wall-clock time or
 * Math.random), keeps all persistent state in replicated plain-JSON
 * components, and emits bounded events through `emitTownEvent` (shared
 * per-tick budget and per-kind cooldowns). It runs after clock/ecology and
 * before the resident behavior system, so role/home/birth/death changes take
 * effect in the same tick.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  Emotions,
  ResidentFamily,
  ResidentGenome,
  ResidentInfo,
  ResidentLifecycle,
  ResidentNeeds,
  ResidentPreferences,
  ResidentSkills,
  TownClock,
  TownDemography,
  TownStats,
  type HumanPregnancyComponent,
  type ResidentFamilyComponent,
  type ResidentGenomeComponent,
  type ResidentInfoComponent,
  type ResidentLifecycleComponent,
  type ResidentNeedsComponent,
  type ResidentPreferencesComponent,
  type ResidentSkillsComponent,
  type EmotionsComponent,
  type TownDemographyComponent,
} from "./components.js";
import {
  HOME_COUNT,
  HOME_NAMES,
  HUMAN_LIFECYCLE_MINUTE,
  ROLE_DEFS,
  TOWN_TICKS_PER_DAY,
  clockForTick,
  homeHouseholdNumber,
  townTicks,
  initialResidentRoleCounts,
  type AgeGroup,
  type ResidentRole,
  type ResidentSex,
} from "./content.js";
import {
  areCloseKin,
  chooseNewbornName,
  conceiveHumanLitterSize,
  courtshipCompatibilityScore,
  founderResidentFamily,
  founderResidentLifecycle,
  humanBirthCooldownTicks,
  humanConceptionChance,
  humanGestationTicks,
  isWorkerRole,
  makeHumanPregnancy,
  newbornResidentFamily,
  newbornResidentLifecycle,
  residentAgeDays,
  residentLifeStageForAge,
  residentSexForBirth,
  residentSurname,
  WORKER_ROLES,
} from "./human-lifecycle.js";
import { inheritResidentGenome } from "./genetics.js";
import {
  buildResidentPreferences,
} from "./preferences.js";
import { initialResidentEmotions } from "./emotions.js";
import {
  emitTownEvent,
  ensureResidentGenome,
  ensureRuntime,
  getWorldEntity,
  spawnResident,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import { hash32, hashString } from "./random.js";
import { placeTargetTile } from "./map.js";
import { emptyResidentMemory } from "./memory.js";
import {
  handleResidentBirthHook,
  handleResidentDeathHook,
  handleResidentMarriageHook,
} from "./social-system.js";
import {
  newbornResidentSkills,
  rolePrimarySkillFor,
  roleSkillLevel,
  skillLevel,
} from "./skills.js";
import { handleResidentBirthEconomy, handleResidentEstate } from "./economy.js";
import { homeCapacity } from "./interiors.js";

interface LivingResident {
  eid: EntityId;
  info: ResidentInfoComponent;
  lifecycle: ResidentLifecycleComponent;
  family: ResidentFamilyComponent;
  genome: ResidentGenomeComponent;
  prefs: ResidentPreferencesComponent | undefined;
  needs: ResidentNeedsComponent | undefined;
  emotions: EmotionsComponent | undefined;
  skills: ResidentSkillsComponent | undefined;
}

interface Vacancy {
  role: ResidentRole;
  formerId: string;
  formerChildrenIds: string[];
}

function residentNumber(id: string): number {
  const match = /^r(\d+)$/.exec(id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function compareResidents(a: { id: string }, b: { id: string }): number {
  return residentNumber(a.id) - residentNumber(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function homeName(homeId: string): string {
  const idx = homeHouseholdNumber(homeId) - 1;
  return HOME_NAMES[Math.max(0, Math.min(HOME_COUNT - 1, idx))] ?? homeId;
}

function writeInfo(
  world: World,
  entry: LivingResident,
  patch: Partial<ResidentInfoComponent>,
): void {
  const next: ResidentInfoComponent = { ...entry.info, ...patch };
  if (
    next.role === entry.info.role &&
    next.ageGroup === entry.info.ageGroup &&
    next.homeId === entry.info.homeId &&
    next.workplaceId === entry.info.workplaceId &&
    next.household === entry.info.household &&
    next.name === entry.info.name &&
    next.id === entry.info.id
  ) {
    return;
  }
  entry.info = next;
  world.setComponent(entry.eid, ResidentInfo, next);
}

function writeLifecycle(
  world: World,
  entry: LivingResident,
  next: ResidentLifecycleComponent,
): void {
  entry.lifecycle = next;
  world.setComponent(entry.eid, ResidentLifecycle, next);
}

function writeFamily(world: World, entry: LivingResident, next: ResidentFamilyComponent): void {
  entry.family = next;
  world.setComponent(entry.eid, ResidentFamily, next);
}

function writePrefs(world: World, entry: LivingResident, next: ResidentPreferencesComponent): void {
  entry.prefs = next;
  world.setComponent(entry.eid, ResidentPreferences, next);
}

function writeHome(world: World, entry: LivingResident, homeId: string): void {
  const household = homeHouseholdNumber(homeId);
  if (
    entry.info.homeId === homeId &&
    entry.info.household === household &&
    entry.family.homeId === homeId
  ) {
    return;
  }
  writeInfo(world, entry, { homeId, household });
  writeFamily(world, entry, { ...entry.family, homeId });
}

function addFriend(world: World, entry: LivingResident, friendId: string): void {
  if (friendId === entry.info.id) return;
  const prefs = entry.prefs;
  if (prefs === undefined) return;
  if (prefs.friends.includes(friendId)) return;
  writePrefs(world, entry, { ...prefs, friends: [...prefs.friends, friendId] });
}

function ensureDemography(world: World, sim: TownSim, day: number): TownDemographyComponent {
  const worldEid = getWorldEntity(world);
  let demography = world.getComponent(worldEid, TownDemography);
  if (demography !== undefined) return demography;
  let maxNumber = sim.counts.residents;
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info) maxNumber = Math.max(maxNumber, residentNumber(info.id));
  }
  demography = {
    nextResidentNumber: maxNumber + 1,
    lastLifecycleDay: Math.max(1, day - 1),
  };
  world.setComponent(worldEid, TownDemography, demography);
  return demography;
}

function ensureHumanComponents(world: World, sim: TownSim): void {
  let index = 0;
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (!info) continue;
    const genome = ensureResidentGenome(world, eid, sim.seed, index, info);
    if (!world.hasComponent(eid, ResidentLifecycle)) {
      const lifecycle = founderResidentLifecycle(sim.seed, index, info, genome, sim.human);
      world.setComponent(eid, ResidentLifecycle, lifecycle);
    }
    if (!world.hasComponent(eid, ResidentFamily)) {
      world.setComponent(eid, ResidentFamily, founderResidentFamily(info));
    }
    index += 1;
  }
}

function collectResidents(world: World): LivingResident[] {
  const entries: LivingResident[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    const lifecycle = world.getComponent(eid, ResidentLifecycle);
    const family = world.getComponent(eid, ResidentFamily);
    const genome = world.getComponent(eid, ResidentGenome);
    if (!info || !lifecycle || !family || !genome) continue;
    entries.push({
      eid,
      info,
      lifecycle,
      family,
      genome,
      prefs: world.getComponent(eid, ResidentPreferences),
      needs: world.getComponent(eid, ResidentNeeds),
      emotions: world.getComponent(eid, Emotions),
      skills: world.getComponent(eid, ResidentSkills),
    });
  }
  entries.sort((a, b) => compareResidents(a.info, b.info));
  return entries;
}

function homeOccupancy(entries: readonly LivingResident[]): Map<string, number> {
  const occupancy = new Map<string, number>();
  for (const entry of entries) {
    const homeId = entry.info.homeId;
    occupancy.set(homeId, (occupancy.get(homeId) ?? 0) + 1);
  }
  return occupancy;
}

function collectDependentGroup(
  mover: LivingResident,
  byId: ReadonlyMap<string, LivingResident>,
): LivingResident[] {
  const group: LivingResident[] = [mover];
  const spouseId = mover.family.spouseId;
  if (spouseId !== null) {
    const spouse = byId.get(spouseId);
    if (spouse !== undefined && spouse.info.homeId === mover.info.homeId) group.push(spouse);
  }
  for (const childId of mover.family.childrenIds) {
    const child = byId.get(childId);
    if (child === undefined) continue;
    if (child.lifecycle.lifeStage !== "child" && child.lifecycle.lifeStage !== "teen") continue;
    if (child.info.homeId !== mover.info.homeId) continue;
    if (group.some((member) => member.info.id === child.info.id)) continue;
    group.push(child);
  }
  return group;
}

function moveGroup(
  world: World,
  group: readonly LivingResident[],
  homeId: string,
): void {
  for (const member of group) writeHome(world, member, homeId);
}

function findMarriageDestination(
  world: World,
  a: LivingResident,
  b: LivingResident,
  occupancy: ReadonlyMap<string, number>,
  byId: ReadonlyMap<string, LivingResident>,
): { homeId: string; movers: LivingResident[] } | null {
  if (a.info.homeId === b.info.homeId) {
    return { homeId: a.info.homeId, movers: [] };
  }
  const groupA = collectDependentGroup(a, byId);
  const groupB = collectDependentGroup(b, byId);
  const occA = occupancy.get(a.info.homeId) ?? 0;
  const occB = occupancy.get(b.info.homeId) ?? 0;
  const minorInA = a.family.childrenIds.some((id) => {
    const child = byId.get(id);
    return (
      child !== undefined &&
      (child.lifecycle.lifeStage === "child" || child.lifecycle.lifeStage === "teen") &&
      child.info.homeId === a.info.homeId
    );
  });
  const minorInB = b.family.childrenIds.some((id) => {
    const child = byId.get(id);
    return (
      child !== undefined &&
      (child.lifecycle.lifeStage === "child" || child.lifecycle.lifeStage === "teen") &&
      child.info.homeId === b.info.homeId
    );
  });
  const candidates: Array<{ homeId: string; mover: LivingResident; group: LivingResident[]; occ: number; priority: number }> = [
    {
      homeId: a.info.homeId,
      mover: b,
      group: groupB,
      occ: occA,
      priority: (minorInA ? 2 : 0) + (a.info.id < b.info.id ? 0.2 : 0) - occA * 0.01,
    },
    {
      homeId: b.info.homeId,
      mover: a,
      group: groupA,
      occ: occB,
      priority: (minorInB ? 2 : 0) + (b.info.id < a.info.id ? 0.2 : 0) - occB * 0.01,
    },
  ];
  candidates.sort((x, y) => y.priority - x.priority || (x.homeId < y.homeId ? -1 : 1));
  for (const candidate of candidates) {
    if (candidate.occ + candidate.group.length <= homeCapacity(world, candidate.homeId)) {
      return { homeId: candidate.homeId, movers: candidate.group };
    }
  }
  // No room in either partner's home: look for an available home for both
  // (tier capacity: 4/6/8 depending on housing upgrades).
  for (let i = 1; i <= HOME_COUNT; i += 1) {
    const homeId = `home-${String(i).padStart(2, "0")}`;
    const occ = occupancy.get(homeId) ?? 0;
    if (occ + groupA.length + groupB.length <= homeCapacity(world, homeId)) {
      return { homeId, movers: [...groupA, ...groupB] };
    }
  }
  return null;
}

function marryResidents(
  ctx: GameContext,
  world: World,
  runtime: ReturnType<typeof ensureRuntime>,
  a: LivingResident,
  b: LivingResident,
  occupancy: ReadonlyMap<string, number>,
  byId: ReadonlyMap<string, LivingResident>,
): boolean {
  if (
    a.lifecycle.lifeStage !== "adult" ||
    b.lifecycle.lifeStage !== "adult" ||
    a.family.spouseId !== null ||
    b.family.spouseId !== null ||
    a.lifecycle.sex === b.lifecycle.sex ||
    areCloseKin(a.info.id, a.family, b.info.id, b.family)
  ) {
    return false;
  }
  const destination = findMarriageDestination(world, a, b, occupancy, byId);
  if (destination === null) return false;
  const destHome = destination.homeId;
  if (destination.movers.length > 0) moveGroup(world, destination.movers, destHome);
  writeFamily(world, a, {
    ...a.family,
    spouseId: b.info.id,
    marriageTick: ctx.tick,
    widowed: false,
    courtshipPartnerId: null,
    courtshipStartTick: null,
    homeId: destHome,
  });
  writeFamily(world, b, {
    ...b.family,
    spouseId: a.info.id,
    marriageTick: ctx.tick,
    widowed: false,
    courtshipPartnerId: null,
    courtshipStartTick: null,
    homeId: destHome,
  });
  writeHome(world, a, destHome);
  writeHome(world, b, destHome);
  addFriend(world, a, b.info.id);
  addFriend(world, b, a.info.id);
  const worldEid = getWorldEntity(world);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats) updateTownStats(world, { marriages: stats.marriages + 1 });
  handleResidentMarriageHook(world, a.eid, a.info, b.eid, b.info, destHome, ctx.tick);
  emitTownEvent(
    ctx,
    runtime,
    "marriage",
    townTicks(10),
    `${a.info.name} and ${b.info.name} married at ${homeName(destHome)}.`,
    {
      residentId: a.info.id,
      residentName: a.info.name,
      spouseId: b.info.id,
      spouseName: b.info.name,
      homeId: destHome,
      marriageTick: ctx.tick,
    },
  );
  return true;
}

function civicRoleForNewAdult(
  entry: LivingResident,
  byId: ReadonlyMap<string, LivingResident>,
  counts: Record<ResidentRole, number>,
  targets: Record<ResidentRole, number>,
  seed: number,
): ResidentRole {
  const parentRoles: ResidentRole[] = [];
  for (const parentId of entry.family.parentIds) {
    const parent = byId.get(parentId);
    if (parent !== undefined && isWorkerRole(parent.info.role)) parentRoles.push(parent.info.role);
  }
  for (const role of parentRoles) {
    if ((counts[role] ?? 0) < (targets[role] ?? 0) || Object.values(targets).every((t) => t <= 0)) {
      return role;
    }
  }
  let bestRole: ResidentRole | null = null;
  let bestDeficit = 0;
  let bestSkill = -1;
  for (const role of WORKER_ROLES) {
    const target = targets[role] ?? 0;
    const deficit = target - (counts[role] ?? 0);
    if (deficit <= 0) continue;
    const skill = roleSkillLevel(entry.skills, role);
    if (
      deficit > bestDeficit ||
      (deficit === bestDeficit && skill > bestSkill)
    ) {
      bestDeficit = deficit;
      bestRole = role;
      bestSkill = skill;
    }
  }
  if (bestRole !== null) return bestRole;
  if (parentRoles.length > 0) return parentRoles[0]!;
  const available = WORKER_ROLES.filter((role) => (targets[role] ?? 0) > 0);
  const pool = available.length > 0 ? available : WORKER_ROLES;
  const h = hash32(seed, hashString(entry.info.id), 0x70b) % pool.length;
  return pool[h]!;
}

function assignRole(
  world: World,
  entry: LivingResident,
  role: ResidentRole,
  ageGroup: AgeGroup,
): void {
  const def = ROLE_DEFS[role];
  writeInfo(world, entry, {
    role,
    ageGroup,
    workplaceId: def.workplaceId,
  });
  // Small aptitude carry-over from schooling/learning when entering a role.
  const skills = entry.skills ?? world.getComponent(entry.eid, ResidentSkills);
  if (skills !== undefined) {
    const primary = rolePrimarySkillFor(role);
    if (primary !== null) {
      const current = skillLevel(skills, primary);
      const aptitude = Math.min(45, Math.round(skillLevel(skills, "learning") * 0.3) + 8);
      if (current < aptitude) {
        const next: ResidentSkillsComponent = {
          levels: { ...skills.levels, [primary]: aptitude },
          progress: { ...skills.progress },
        };
        world.setComponent(entry.eid, ResidentSkills, next);
        entry.skills = next;
      }
    }
  }
}

function isEssentialRole(role: ResidentRole, targets: Record<ResidentRole, number>): boolean {
  return (targets[role] ?? 0) > 0;
}

function countWorkerRoles(entries: readonly LivingResident[]): Record<ResidentRole, number> {
  const counts = {} as Record<ResidentRole, number>;
  for (const role of WORKER_ROLES) counts[role] = 0;
  for (const entry of entries) {
    if (isWorkerRole(entry.info.role)) counts[entry.info.role] = (counts[entry.info.role] ?? 0) + 1;
  }
  return counts;
}

/**
 * Process a non-old-age resident death (illness or drowning) with the same
 * hooks as old-age death: grief memories/emotions, estate conservation,
 * widowhood, parent child lists, home inheritance, worker vacancy succession,
 * stats and a bounded `resident-died` event. Returns false when the resident
 * is already gone. Deterministic and safe to call from health/hydrology.
 */
export function handleResidentDeath(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  residentId: string,
  cause: "illness" | "drowning" = "illness",
): boolean {
  const worldEid = getWorldEntity(world);
  const runtime = ensureRuntime(world);
  const entries = collectResidents(world);
  const entry = entries.find((e) => e.info.id === residentId);
  if (entry === undefined || !world.hasEntity(entry.eid)) return false;
  const byId = new Map<string, LivingResident>();
  for (const other of entries) {
    if (other.info.id === residentId) continue;
    byId.set(other.info.id, other);
  }
  const survivingForOccupancy = entries.filter((e) => e.info.id !== residentId);
  const occupancy = homeOccupancy(survivingForOccupancy);
  const oldRole = entry.info.role;
  const oldHome = entry.info.homeId;

  handleResidentDeathHook(world, entry.eid, entry.info, entry.family, ctx.tick);
  handleResidentEstate(world, entry.eid, entry.info, entry.family);

  if (entry.family.spouseId !== null) {
    const spouse = byId.get(entry.family.spouseId);
    if (spouse !== undefined) {
      writeFamily(world, spouse, {
        ...spouse.family,
        spouseId: null,
        widowed: true,
        courtshipPartnerId: null,
        courtshipStartTick: null,
      });
    }
  }
  for (const parentId of entry.family.parentIds) {
    const parent = byId.get(parentId);
    if (parent === undefined) continue;
    if (!parent.family.childrenIds.includes(entry.info.id)) continue;
    writeFamily(world, parent, {
      ...parent.family,
      childrenIds: parent.family.childrenIds.filter((id) => id !== entry.info.id),
    });
  }
  const hasSurvivingSpouse =
    entry.family.spouseId !== null && byId.has(entry.family.spouseId);
  if (!hasSurvivingSpouse) {
    const adultChildren = entry.family.childrenIds
      .map((id) => byId.get(id))
      .filter(
        (child): child is LivingResident =>
          child !== undefined &&
          child.lifecycle.lifeStage === "adult" &&
          child.info.homeId !== oldHome,
      )
      .sort(
        (a, b) =>
          b.lifecycle.ageTicks - a.lifecycle.ageTicks || compareResidents(a.info, b.info),
      );
    if (adultChildren.length > 0) {
      for (const child of adultChildren) {
        const group = collectDependentGroup(child, byId);
        if (group.length === 0) continue;
        const targetOcc = occupancy.get(oldHome) ?? 0;
        if (targetOcc + group.length <= homeCapacity(world, oldHome)) {
          const oldHomeId = child.info.homeId;
          moveGroup(world, group, oldHome);
          occupancy.set(oldHome, targetOcc + group.length);
          occupancy.set(
            oldHomeId,
            Math.max(0, (occupancy.get(oldHomeId) ?? group.length) - group.length),
          );
          break;
        }
      }
    }
  }

  const vacated: Vacancy[] = [];
  if (isWorkerRole(oldRole)) {
    vacated.push({
      role: oldRole,
      formerId: entry.info.id,
      formerChildrenIds: [...entry.family.childrenIds],
    });
  }
  world.destroyEntity(entry.eid);
  byId.delete(entry.info.id);
  const current = world.getComponent(worldEid, TownStats);
  if (current) {
    updateTownStats(world, {
      residents: Math.max(0, current.residents - 1),
      residentDeaths: current.residentDeaths + 1,
      ...(cause === "illness" ? { illnessDeaths: current.illnessDeaths + 1 } : {}),
    });
  }
  emitTownEvent(
    ctx,
    runtime,
    "resident-died",
    townTicks(10),
    cause === "illness"
      ? `${entry.info.name} died after a severe illness (${residentAgeDays(entry.lifecycle)} days).`
      : `${entry.info.name} drowned in the floodwater (${residentAgeDays(entry.lifecycle)} days).`,
    {
      residentId: entry.info.id,
      residentName: entry.info.name,
      cause,
      ageDays: Math.floor(entry.lifecycle.ageTicks / TOWN_TICKS_PER_DAY),
      generation: entry.genome.generation,
      homeId: oldHome,
      sex: entry.lifecycle.sex,
    },
  );

  const survivors = collectResidents(world);
  const survivorById = new Map<string, LivingResident>();
  for (const survivor of survivors) survivorById.set(survivor.info.id, survivor);
  runJobSuccession(world, sim, survivors, survivorById, [], vacated);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats !== undefined && stats.residents !== survivors.length) {
    updateTownStats(world, { residents: survivors.length });
  }
  return true;
}

/** Backwards-compatible illness wrapper used by the health system. */
export function handleResidentIllnessDeath(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  residentId: string,
): boolean {
  return handleResidentDeath(ctx, world, sim, residentId, "illness");
}

/**
 * Daily lifecycle system factory.
 */
export function createHumanLifecycleSystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const runtime = ensureRuntime(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    if (
      world.query(ResidentLifecycle).length < world.query(ResidentInfo).length ||
      world.query(ResidentFamily).length < world.query(ResidentInfo).length
    ) {
      ensureHumanComponents(world, sim);
    }
    let demography = ensureDemography(world, sim, clock.day);
    if (clock.day > demography.lastLifecycleDay && clock.minuteOfDay >= HUMAN_LIFECYCLE_MINUTE) {
      runDaily(ctx, world, sim, runtime, clock.day);
      const latest = world.getComponent(worldEid, TownDemography) ?? demography;
      demography = { ...latest, lastLifecycleDay: clock.day };
      world.setComponent(worldEid, TownDemography, demography);
    }
    // Fast path: only collect/sort residents when a pregnancy is actually due.
    let anyDue = false;
    for (const eid of world.query(ResidentLifecycle)) {
      const lifecycle = world.getComponent(eid, ResidentLifecycle);
      if (
        lifecycle !== undefined &&
        lifecycle.sex === "female" &&
        lifecycle.pregnancy !== null &&
        ctx.tick >= lifecycle.pregnancy.dueTick
      ) {
        anyDue = true;
        break;
      }
    }
    if (anyDue) processDueBirths(ctx, world, sim, runtime);
  };
}

function runDaily(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  runtime: ReturnType<typeof ensureRuntime>,
  day: number,
): void {
  const worldEid = getWorldEntity(world);
  let entries = collectResidents(world);

  // 1) Age everyone by one day and determine old-age deaths + stage changes.
  const dying: Array<{ entry: LivingResident; nextAge: number }> = [];
  const stageChanges: Array<{ entry: LivingResident; from: AgeGroup; to: AgeGroup }> = [];
  for (const entry of entries) {
    const nextAge = entry.lifecycle.ageTicks + TOWN_TICKS_PER_DAY;
    if (nextAge >= entry.lifecycle.lifespanTicks) {
      dying.push({ entry, nextAge });
      continue;
    }
    const nextStage = residentLifeStageForAge(nextAge, entry.lifecycle.lifespanTicks, sim.human);
    if (nextStage !== entry.lifecycle.lifeStage) {
      stageChanges.push({ entry, from: entry.lifecycle.lifeStage, to: nextStage });
    }
    writeLifecycle(world, entry, {
      ...entry.lifecycle,
      ageTicks: nextAge,
      lifeStage: nextStage,
    });
  }

  const dyingIds = new Set(dying.map((d) => d.entry.info.id));
  const byId = new Map<string, LivingResident>();
  for (const entry of entries) {
    if (!dyingIds.has(entry.info.id)) byId.set(entry.info.id, entry);
  }

  // 2) Process old-age deaths (relations, home inheritance, stats, events).
  const vacated: Vacancy[] = [];
  const deathsById = new Map(dying.map((d) => [d.entry.info.id, d]));
  const dyingSorted = dying.slice().sort((a, b) => compareResidents(a.entry.info, b.entry.info));
  for (const { entry, nextAge } of dyingSorted) {
    const oldRole = entry.info.role;
    const oldHome = entry.info.homeId;
    // Memory/relationship grief hooks must run before family links are cleared
    // and before the entity is destroyed.
    handleResidentDeathHook(world, entry.eid, entry.info, entry.family, ctx.tick);
    // Estate inheritance (spouse -> children -> treasury; conserved transfer).
    handleResidentEstate(world, entry.eid, entry.info, entry.family);
    // Surviving spouse becomes widowed.
    if (entry.family.spouseId !== null) {
      const spouse = byId.get(entry.family.spouseId);
      if (spouse !== undefined) {
        writeFamily(world, spouse, {
          ...spouse.family,
          spouseId: null,
          widowed: true,
          courtshipPartnerId: null,
          courtshipStartTick: null,
        });
      }
    }
    // Remove the deceased from living parents' children lists.
    for (const parentId of entry.family.parentIds) {
      const parent = byId.get(parentId);
      if (parent === undefined) continue;
      if (!parent.family.childrenIds.includes(entry.info.id)) continue;
      writeFamily(world, parent, {
        ...parent.family,
        childrenIds: parent.family.childrenIds.filter((id) => id !== entry.info.id),
      });
    }
    // Home inheritance: without a surviving spouse, the oldest living adult
    // child may move into the deceased parent's home if there is room.
    const hasSurvivingSpouse = entry.family.spouseId !== null && byId.has(entry.family.spouseId);
    if (!hasSurvivingSpouse) {
      const adultChildren = entry.family.childrenIds
        .map((id) => byId.get(id))
        .filter(
          (child): child is LivingResident =>
            child !== undefined &&
            child.lifecycle.lifeStage === "adult" &&
            child.info.homeId !== oldHome,
        )
        .sort(
          (a, b) =>
            b.lifecycle.ageTicks - a.lifecycle.ageTicks || compareResidents(a.info, b.info),
        );
      if (adultChildren.length > 0) {
        const occupancy = homeOccupancy(entries.filter((e) => !dyingIds.has(e.info.id)));
        const targetOcc = occupancy.get(oldHome) ?? 0;
        for (const child of adultChildren) {
          const group = collectDependentGroup(child, byId);
          if (group.length === 0) continue;
          if (targetOcc + group.length <= homeCapacity(world, oldHome)) {
            const oldHomeId = child.info.homeId;
            moveGroup(world, group, oldHome);
            // Update occupancy for any later siblings in this same death.
            occupancy.set(oldHome, targetOcc + group.length);
            occupancy.set(oldHomeId, Math.max(0, (occupancy.get(oldHomeId) ?? group.length) - group.length));
            break;
          }
        }
      }
    }
    if (isWorkerRole(oldRole)) {
      vacated.push({
        role: oldRole,
        formerId: entry.info.id,
        formerChildrenIds: [...entry.family.childrenIds],
      });
    }
    world.destroyEntity(entry.eid);
    byId.delete(entry.info.id);
    const current = world.getComponent(worldEid, TownStats);
    if (current) {
      updateTownStats(world, {
        residents: Math.max(0, current.residents - 1),
        residentDeaths: current.residentDeaths + 1,
        residentOldAgeDeaths: current.residentOldAgeDeaths + 1,
      });
    }
    emitTownEvent(
      ctx,
      runtime,
      "resident-died",
      townTicks(10),
      `${entry.info.name} died peacefully at home of old age (${residentAgeDays({
        ...entry.lifecycle,
        ageTicks: nextAge,
      })} days).`,
      {
        residentId: entry.info.id,
        residentName: entry.info.name,
        cause: "old_age",
        ageDays: Math.floor(nextAge / TOWN_TICKS_PER_DAY),
        generation: entry.genome.generation,
        homeId: oldHome,
        sex: entry.lifecycle.sex,
      },
    );
  }

  entries = entries.filter((entry) => !dyingIds.has(entry.info.id));

  // 3) Stage transitions for survivors.
  const newAdults: LivingResident[] = [];
  const stageChangedAdults: Array<{ entry: LivingResident; from: AgeGroup; to: AgeGroup }> = [];
  for (const change of stageChanges) {
    const entry = change.entry;
    if (dyingIds.has(entry.info.id)) continue;
    if (change.to === "teen") {
      assignRole(world, entry, "student", "teen");
      emitTownEvent(
        ctx,
        runtime,
        "resident-aged",
        townTicks(40),
        `${entry.info.name} became a student.`,
        {
          residentId: entry.info.id,
          residentName: entry.info.name,
          fromStage: change.from,
          toStage: change.to,
          ageDays: residentAgeDays(entry.lifecycle),
          role: "student",
        },
      );
    } else if (change.to === "adult") {
      writeInfo(world, entry, { ageGroup: "adult" });
      newAdults.push(entry);
      stageChangedAdults.push(change);
    } else if (change.to === "elder") {
      const oldRole = entry.info.role;
      if (isWorkerRole(oldRole)) {
        vacated.push({
          role: oldRole,
          formerId: entry.info.id,
          formerChildrenIds: [...entry.family.childrenIds],
        });
      }
      assignRole(world, entry, "retiree", "elder");
      if (entry.family.courtshipPartnerId !== null) {
        const partner = byId.get(entry.family.courtshipPartnerId);
        if (partner !== undefined && partner.family.courtshipPartnerId === entry.info.id) {
          writeFamily(world, partner, {
            ...partner.family,
            courtshipPartnerId: null,
            courtshipStartTick: null,
          });
        }
        writeFamily(world, entry, {
          ...entry.family,
          courtshipPartnerId: null,
          courtshipStartTick: null,
        });
      }
      emitTownEvent(
        ctx,
        runtime,
        "resident-aged",
        townTicks(40),
        `${entry.info.name} retired.`,
        {
          residentId: entry.info.id,
          residentName: entry.info.name,
          fromStage: change.from,
          toStage: change.to,
          ageDays: residentAgeDays(entry.lifecycle),
          role: "retiree",
        },
      );
    }
  }

  // 4) Courtship progression, marriage and new courtships.
  const occupied = homeOccupancy(entries);
  const sortedEntries = entries.slice().sort((a, b) => compareResidents(a.info, b.info));
  const cleared = new Set<string>();
  for (const entry of sortedEntries) {
    if (cleared.has(entry.info.id)) continue;
    if (entry.family.courtshipPartnerId === null) continue;
    const partner = byId.get(entry.family.courtshipPartnerId);
    const valid =
      partner !== undefined &&
      entry.lifecycle.lifeStage === "adult" &&
      partner.lifecycle.lifeStage === "adult" &&
      entry.family.spouseId === null &&
      partner.family.spouseId === null &&
      entry.lifecycle.sex !== partner.lifecycle.sex &&
      partner.family.courtshipPartnerId === entry.info.id &&
      !areCloseKin(entry.info.id, entry.family, partner.info.id, partner.family);
    if (!valid) {
      cleared.add(entry.info.id);
      const next = {
        ...entry.family,
        courtshipPartnerId: null,
        courtshipStartTick: null,
      };
      writeFamily(world, entry, next);
      if (partner !== undefined && partner.family.courtshipPartnerId === entry.info.id) {
        cleared.add(partner.info.id);
        writeFamily(world, partner, {
          ...partner.family,
          courtshipPartnerId: null,
          courtshipStartTick: null,
        });
      }
      continue;
    }
    if (partner === undefined) continue;
    const pairKeyA = entry.info.id < partner.info.id ? entry.info.id : partner.info.id;
    if (pairKeyA !== entry.info.id) continue;
    const duration = sim.human.courtshipDays * TOWN_TICKS_PER_DAY;
    const startTick = entry.family.courtshipStartTick ?? ctx.tick;
    if (ctx.tick - startTick >= duration) {
      const married = marryResidents(ctx, world, runtime, entry, partner, occupied, byId);
      if (married) {
        for (const [homeId, count] of homeOccupancy(entries).entries()) occupied.set(homeId, count);
      }
    }
  }

  // Start new deterministic courtships (limited per day so marriages/births stagger).
  const singleAdults = sortedEntries.filter(
    (entry) =>
      entry.lifecycle.lifeStage === "adult" &&
      entry.family.spouseId === null &&
      entry.family.courtshipPartnerId === null,
  );
  if (singleAdults.length >= 2 && sim.human.courtshipDays >= 0) {
    const candidates: Array<{
      a: LivingResident;
      b: LivingResident;
      score: number;
      key: string;
    }> = [];
    for (let i = 0; i < singleAdults.length; i += 1) {
      const a = singleAdults[i]!;
      for (let j = i + 1; j < singleAdults.length; j += 1) {
        const b = singleAdults[j]!;
        if (a.lifecycle.sex === b.lifecycle.sex) continue;
        if (areCloseKin(a.info.id, a.family, b.info.id, b.family)) continue;
        if (a.prefs === undefined || b.prefs === undefined) continue;
        const score = courtshipCompatibilityScore({
          seed: sim.seed,
          day,
          a: {
            id: a.info.id,
            genome: a.genome,
            lifecycle: a.lifecycle,
            prefs: a.prefs,
            family: a.family,
            household: a.info.household,
          },
          b: {
            id: b.info.id,
            genome: b.genome,
            lifecycle: b.lifecycle,
            prefs: b.prefs,
            family: b.family,
            household: b.info.household,
          },
        });
        candidates.push({ a, b, score, key: `${a.info.id}:${b.info.id}` });
      }
    }
    candidates.sort((x, y) => y.score - x.score || (x.key < y.key ? -1 : 1));
    const maxNewPairs = Math.max(1, Math.round(singleAdults.length * 0.12));
    const used = new Set<string>();
    let paired = 0;
    for (const candidate of candidates) {
      if (paired >= maxNewPairs) break;
      if (used.has(candidate.a.info.id) || used.has(candidate.b.info.id)) continue;
      used.add(candidate.a.info.id);
      used.add(candidate.b.info.id);
      writeFamily(world, candidate.a, {
        ...candidate.a.family,
        courtshipPartnerId: candidate.b.info.id,
        courtshipStartTick: ctx.tick,
      });
      writeFamily(world, candidate.b, {
        ...candidate.b.family,
        courtshipPartnerId: candidate.a.info.id,
        courtshipStartTick: ctx.tick,
      });
      paired += 1;
    }
  }

  // 5) Job assignment/succession for new adults, vacancies and rebalancing.
  runJobSuccession(world, sim, sortedEntries, byId, newAdults, vacated);

  for (const change of stageChangedAdults) {
    const entry = change.entry;
    emitTownEvent(
      ctx,
      runtime,
      "resident-aged",
      townTicks(40),
      `${entry.info.name} became a ${ROLE_DEFS[entry.info.role].label.toLowerCase()}.`,
      {
        residentId: entry.info.id,
        residentName: entry.info.name,
        fromStage: change.from,
        toStage: change.to,
        ageDays: residentAgeDays(entry.lifecycle),
        role: entry.info.role,
      },
    );
  }

  // 6) Conception for married adult couples.
  const occupancy = homeOccupancy(entries);
  let livingPopulation = entries.length;
  if (livingPopulation < sim.residentPopulationCap) {
    for (const entry of sortedEntries) {
      if (entry.lifecycle.sex !== "female") continue;
      if (entry.lifecycle.lifeStage !== "adult") continue;
      if (entry.family.spouseId === null) continue;
      if (entry.lifecycle.pregnancy !== null) continue;
      if (ctx.tick < entry.lifecycle.reproductionCooldownUntilTick) continue;
      const father = byId.get(entry.family.spouseId);
      if (father === undefined) continue;
      if (father.lifecycle.sex !== "male" || father.lifecycle.lifeStage !== "adult") continue;
      if (father.family.spouseId !== entry.info.id) continue;
      if (father.info.homeId !== entry.info.homeId) continue;
      if (entry.needs === undefined || entry.emotions === undefined) continue;
      const occupancyAtHome = occupancy.get(entry.info.homeId) ?? 0;
      const chance = humanConceptionChance({
        seed: sim.seed,
        day,
        tick: ctx.tick,
        mother: {
          eid: entry.eid,
          info: entry.info,
          lifecycle: entry.lifecycle,
          genome: entry.genome,
          needs: entry.needs,
          emotions: entry.emotions,
        },
        father: {
          eid: father.eid,
          info: father.info,
          lifecycle: father.lifecycle,
          genome: father.genome,
        },
        livingPopulation,
        populationTarget: sim.residentPopulationTarget,
        populationCap: sim.residentPopulationCap,
        homeRoom: Math.max(0, homeCapacity(world, entry.info.homeId) - occupancyAtHome),
        config: sim.human,
      });
      if (chance <= 0) continue;
      const roll = hash32(sim.seed, day, entry.eid, father.eid, 0xc0ce) / 4294967296;
      if (roll >= chance) continue;
      const gestation = humanGestationTicks(sim.human);
      const dueTick = ctx.tick + gestation;
      const pregnancy = makeHumanPregnancy({
        dueTick,
        conceivedTick: ctx.tick,
        fatherId: father.info.id,
        fatherEntityId: father.eid,
        fatherName: father.info.name,
        fatherGenome: father.genome,
        litterSize: conceiveHumanLitterSize(sim.seed, ctx.tick, entry.eid, father.eid),
      });
      writeLifecycle(world, entry, {
        ...entry.lifecycle,
        pregnancy,
        reproductionCooldownUntilTick: Math.max(
          entry.lifecycle.reproductionCooldownUntilTick,
          dueTick + humanBirthCooldownTicks(),
        ),
      });
    }
  }

  // Refresh resident count in stats when stage/death changes happened.
  const stats = world.getComponent(worldEid, TownStats);
  if (stats !== undefined && stats.residents !== entries.length) {
    updateTownStats(world, { residents: entries.length });
  }
}

function runJobSuccession(
  world: World,
  sim: TownSim,
  entries: readonly LivingResident[],
  byId: ReadonlyMap<string, LivingResident>,
  newAdults: readonly LivingResident[],
  vacancies: readonly Vacancy[],
): void {
  const targets = initialResidentRoleCounts(sim.counts.residents);
  const counts = countWorkerRoles(entries);
  const adultForId = (id: string): LivingResident | undefined => {
    const entry = byId.get(id);
    return entry !== undefined && entry.lifecycle.lifeStage === "adult" ? entry : undefined;
  };
  const used = new Set<string>();

  // A) Named vacancies: family succession first - the oldest adult child of the
  // former holder inherits the role when their current role can spare them.
  for (const vacancy of vacancies) {
    const role = vacancy.role;
    if (!isEssentialRole(role, targets)) continue;
    if ((counts[role] ?? 0) >= (targets[role] ?? 0)) continue;
    const childCandidates: LivingResident[] = [];
    for (const childId of vacancy.formerChildrenIds) {
      if (used.has(childId)) continue;
      const child = adultForId(childId);
      if (child === undefined) continue;
      if (!isWorkerRole(child.info.role)) continue;
      if (child.info.role === role) continue;
      if ((counts[child.info.role] ?? 0) <= 1) continue;
      childCandidates.push(child);
    }
    childCandidates.sort(
      (a, b) =>
        roleSkillLevel(b.skills, role) - roleSkillLevel(a.skills, role) ||
        b.lifecycle.ageTicks - a.lifecycle.ageTicks ||
        compareResidents(a.info, b.info),
    );
    const child = childCandidates[0];
    if (child === undefined) continue;
    const oldRole = child.info.role;
    counts[oldRole] = Math.max(0, (counts[oldRole] ?? 0) - 1);
    counts[role] = (counts[role] ?? 0) + 1;
    assignRole(world, child, role, "adult");
    used.add(child.info.id);
  }

  // B) New adults enter the workforce, preferring underfilled parental roles
  // (family job inheritance), then any underfilled role, then a deterministic role.
  const sortedNewAdults = newAdults
    .filter((entry) => byId.has(entry.info.id) && !used.has(entry.info.id))
    .slice()
    .sort((a, b) => compareResidents(a.info, b.info));
  for (const entry of sortedNewAdults) {
    const role = civicRoleForNewAdult(entry, byId, counts, targets, sim.seed);
    if (isWorkerRole(entry.info.role)) counts[entry.info.role] = Math.max(0, (counts[entry.info.role] ?? 0) - 1);
    counts[role] = (counts[role] ?? 0) + 1;
    assignRole(world, entry, role, "adult");
    used.add(entry.info.id);
  }

  // C) Essential coverage: no target worker role may stay vacant. Reassign a
  // worker from a role with more than one holder (prefer above-target surplus).
  for (const role of WORKER_ROLES) {
    if (!isEssentialRole(role, targets)) continue;
    if ((counts[role] ?? 0) > 0) continue;
    const donors: Array<{ entry: LivingResident; donorRole: ResidentRole; surplus: number }> = [];
    for (const entry of entries) {
      if (used.has(entry.info.id)) continue;
      if (entry.lifecycle.lifeStage !== "adult") continue;
      if (!isWorkerRole(entry.info.role)) continue;
      const count = counts[entry.info.role] ?? 0;
      if (count <= 1) continue;
      const surplus = count - Math.max(1, targets[entry.info.role] ?? 1);
      donors.push({ entry, donorRole: entry.info.role, surplus });
    }
    donors.sort(
      (a, b) =>
        b.surplus - a.surplus ||
        roleSkillLevel(b.entry.skills, role) - roleSkillLevel(a.entry.skills, role) ||
        (counts[b.donorRole] ?? 0) - (counts[a.donorRole] ?? 0) ||
        compareResidents(a.entry.info, b.entry.info),
    );
    const candidate = donors[0]?.entry;
    if (candidate === undefined) continue;
    const oldRole = candidate.info.role;
    counts[oldRole] = Math.max(0, (counts[oldRole] ?? 0) - 1);
    counts[role] = (counts[role] ?? 0) + 1;
    assignRole(world, candidate, role, "adult");
    used.add(candidate.info.id);
  }

  // D) Rebalance underfilled target roles from above-target surplus roles.
  for (let guard = 0; guard < WORKER_ROLES.length * 2; guard += 1) {
    let underfilled: ResidentRole | null = null;
    let bestDeficit = 0;
    for (const role of WORKER_ROLES) {
      const deficit = (targets[role] ?? 0) - (counts[role] ?? 0);
      if (deficit > bestDeficit) {
        bestDeficit = deficit;
        underfilled = role;
      }
    }
    if (underfilled === null) break;
    let donorRole: ResidentRole | null = null;
    let bestSurplus = 0;
    for (const role of WORKER_ROLES) {
      const count = counts[role] ?? 0;
      if (count <= 1) continue;
      const surplus = count - Math.max(1, targets[role] ?? 1);
      if (surplus > bestSurplus) {
        bestSurplus = surplus;
        donorRole = role;
      }
    }
    if (donorRole === null) break;
    const donor = entries
      .filter(
        (entry) =>
          entry.lifecycle.lifeStage === "adult" &&
          entry.info.role === donorRole &&
          byId.has(entry.info.id),
      )
      .sort(
        (a, b) =>
          roleSkillLevel(b.skills, underfilled) - roleSkillLevel(a.skills, underfilled) ||
          compareResidents(a.info, b.info),
      )[0];
    if (donor === undefined) break;
    counts[donorRole] = Math.max(0, (counts[donorRole] ?? 0) - 1);
    counts[underfilled] = (counts[underfilled] ?? 0) + 1;
    assignRole(world, donor, underfilled, "adult");
  }
}

function processDueBirths(
  ctx: GameContext,
  world: World,
  sim: TownSim,
  runtime: ReturnType<typeof ensureRuntime>,
): void {
  const worldEid = getWorldEntity(world);
  let demography = ensureDemography(world, sim, world.getComponent(worldEid, TownClock)?.day ?? 1);
  let demographyChanged = false;
  const entries = collectResidents(world);
  const pending = entries.filter(
    (entry) =>
      entry.lifecycle.sex === "female" &&
      entry.lifecycle.pregnancy !== null &&
      ctx.tick >= entry.lifecycle.pregnancy.dueTick,
  );
  if (pending.length === 0) return;
  pending.sort((a, b) => compareResidents(a.info, b.info));
  for (const mother of pending) {
    if (!world.hasEntity(mother.eid)) continue;
    const pregnancy = mother.lifecycle.pregnancy;
    if (pregnancy === null) continue;
    if (ctx.tick < pregnancy.dueTick) continue;
    const all = collectResidents(world);
    const occupancy = homeOccupancy(all);
    const room = homeCapacity(world, mother.info.homeId) - (occupancy.get(mother.info.homeId) ?? 0);
    const livingCount = all.length;
    const litter = Math.max(1, Math.min(2, pregnancy.litterSize));
    if (
      room < litter ||
      (sim.residentPopulationCap > 0 && livingCount + litter > sim.residentPopulationCap)
    ) {
      writeLifecycle(world, mother, {
        ...mother.lifecycle,
        pregnancy: { ...pregnancy, dueTick: ctx.tick + townTicks(600) },
      });
      continue;
    }
    const livingNames = new Set<string>();
    for (const other of all) livingNames.add(other.info.name);
    let stats = world.getComponent(worldEid, TownStats);
    for (let i = 0; i < litter; i += 1) {
      let number = demography.nextResidentNumber;
      const existingIds = new Set<string>();
      for (const other of collectResidents(world)) existingIds.add(other.info.id);
      while (existingIds.has(`r${String(number).padStart(2, "0")}`)) number += 1;
      demography = { ...demography, nextResidentNumber: number + 1 };
      demographyChanged = true;
      const id = `r${String(number).padStart(2, "0")}`;
      const preferredSurname = residentSurname(
        pregnancy.fatherName.length > 0 ? pregnancy.fatherName : mother.info.name,
      );
      const name = chooseNewbornName({
        seed: sim.seed,
        birthTick: ctx.tick,
        motherId: mother.eid,
        offspringIndex: i,
        preferredSurname,
        livingNames,
      });
      livingNames.add(name);
      const genome = inheritResidentGenome({
        seed: sim.seed,
        motherGenome: mother.genome,
        motherId: mother.eid,
        fatherGenome: pregnancy.fatherGenome,
        fatherId: pregnancy.fatherEntityId,
        birthTick: ctx.tick,
        offspringIndex: i,
        mutationRate: sim.mutationRate,
      });
      const sex: ResidentSex = residentSexForBirth(sim.seed, ctx.tick, mother.eid, i);
      const homeId = mother.info.homeId;
      const info: ResidentInfoComponent = {
        id,
        name,
        role: "child",
        ageGroup: "child",
        homeId,
        workplaceId: null,
        household: homeHouseholdNumber(homeId),
      };
      const lifecycle = newbornResidentLifecycle(sim.seed, info, genome, sex, sim.human);
      const family = newbornResidentFamily([mother.info.id, pregnancy.fatherId], homeId);
      const rosterRefs: Array<{ id: string; household: number }> = [];
      for (const other of all) rosterRefs.push({ id: other.info.id, household: other.info.household });
      rosterRefs.push({ id: info.id, household: info.household });
      const prefs = buildResidentPreferences(sim.seed, number, info, rosterRefs, genome);
      // Family members are friends too (parents + living siblings).
      const livingIds = new Set<string>();
      for (const other of all) livingIds.add(other.info.id);
      const fatherEntry = all.find((e) => e.info.id === pregnancy.fatherId);
      const familyFriends = new Set<string>([mother.info.id, pregnancy.fatherId]);
      for (const sibling of mother.family.childrenIds) familyFriends.add(sibling);
      if (fatherEntry !== undefined) {
        for (const sibling of fatherEntry.family.childrenIds) familyFriends.add(sibling);
      }
      familyFriends.delete(info.id);
      for (const friendId of familyFriends) {
        if (friendId.length === 0 || !livingIds.has(friendId)) continue;
        if (!prefs.friends.includes(friendId)) prefs.friends.push(friendId);
      }
      const homeTile =
        placeTargetTile(sim.map, homeId) ?? sim.map.spawn.y * sim.map.width + sim.map.spawn.x;
      const birthDay = Math.floor(ctx.tick / TOWN_TICKS_PER_DAY) + 1;
      const childEntityId = spawnResident(world, sim, {
        info,
        preferences: prefs,
        genome,
        lifecycle,
        family,
        homeTile,
        skills: newbornResidentSkills(),
        memory: emptyResidentMemory(birthDay),
      });
      // Update parents' children/friend lists (living parents only).
      const freshMother = collectResidents(world).find((e) => e.info.id === mother.info.id);
      if (freshMother !== undefined) {
        writeFamily(world, freshMother, {
          ...freshMother.family,
          childrenIds: freshMother.family.childrenIds.includes(id)
            ? freshMother.family.childrenIds
            : [...freshMother.family.childrenIds, id],
        });
        addFriend(world, freshMother, id);
      }
      if (fatherEntry !== undefined) {
        const freshFather = collectResidents(world).find(
          (e) => e.info.id === pregnancy.fatherId,
        );
        if (freshFather !== undefined) {
          writeFamily(world, freshFather, {
            ...freshFather.family,
            childrenIds: freshFather.family.childrenIds.includes(id)
              ? freshFather.family.childrenIds
              : [...freshFather.family.childrenIds, id],
          });
          addFriend(world, freshFather, id);
        }
      }
      // Also add the new child's own friends to siblings/parents (both ways).
      const freshChild = collectResidents(world).find((e) => e.info.id === id);
      if (freshChild !== undefined) {
        for (const friendId of [...prefs.friends]) {
          const friend = collectResidents(world).find((e) => e.info.id === friendId);
          if (friend !== undefined) addFriend(world, friend, id);
        }
      }
      const newbornEid = freshChild?.eid;
      if (newbornEid !== undefined) {
        const freshMotherNow = collectResidents(world).find((e) => e.info.id === mother.info.id);
        const freshFatherNow = collectResidents(world).find(
          (e) => e.info.id === pregnancy.fatherId,
        );
        handleResidentBirthHook(
          world,
          freshMotherNow?.eid ?? mother.eid,
          freshMotherNow?.info ?? mother.info,
          freshFatherNow?.eid ?? null,
          freshFatherNow?.info ?? null,
          newbornEid,
          freshChild!.info,
          homeId,
          ctx.tick,
        );
        handleResidentBirthEconomy(
          world,
          freshMotherNow?.eid ?? mother.eid,
          freshFatherNow?.eid ?? null,
          childEntityId,
        );
      }
      if (stats !== undefined) {
        updateTownStats(world, {
          residents: (world.getComponent(worldEid, TownStats)?.residents ?? livingCount) + 1,
          residentBirths: stats.residentBirths + 1,
          residentMaxGeneration: Math.max(stats.residentMaxGeneration, genome.generation),
        });
      }
      emitTownEvent(
        ctx,
        runtime,
        "resident-born",
        townTicks(5),
        `${mother.info.name} gave birth to ${name}.`,
        {
          residentId: id,
          residentName: name,
          motherId: mother.info.id,
          motherName: mother.info.name,
          fatherId: pregnancy.fatherId,
          fatherName: pregnancy.fatherName,
          sex,
          generation: genome.generation,
          homeId,
          birthTick: ctx.tick,
          twins: litter > 1,
        },
      );
      void freshChild;
      stats = world.getComponent(worldEid, TownStats) ?? stats;
    }
    // Clear pregnancy on the mother (re-read in case components were updated).
    const currentMother = collectResidents(world).find((e) => e.info.id === mother.info.id);
    if (currentMother !== undefined) {
      writeLifecycle(world, currentMother, {
        ...currentMother.lifecycle,
        pregnancy: null,
        reproductionCooldownUntilTick: Math.max(
          currentMother.lifecycle.reproductionCooldownUntilTick,
          ctx.tick + humanBirthCooldownTicks(),
        ),
      });
    }
  }
  if (demographyChanged) {
    const latest = world.getComponent(worldEid, TownDemography) ?? demography;
    world.setComponent(worldEid, TownDemography, {
      ...latest,
      nextResidentNumber: Math.max(latest.nextResidentNumber, demography.nextResidentNumber),
    });
  }
  const living = collectResidents(world);
  const stats = world.getComponent(worldEid, TownStats);
  if (stats !== undefined && stats.residents !== living.length) {
    updateTownStats(world, { residents: living.length });
  }
}
