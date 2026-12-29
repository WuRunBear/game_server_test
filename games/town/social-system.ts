/**
 * Long-term memory / relationship / skill system and lifecycle hooks (1.7).
 *
 * Runs after clock/ecology/human-lifecycle and before the resident behavior
 * system. Per tick it applies bounded skill practice from active work/study
 * states (with teacher bonus and learning-rate modifiers) and, once per day,
 * runs memory forget/consolidation, relationship decay/pruning, small memory
 * recall emotion tints, dead-edge cleanup and light co-working bonds. Life
 * events (marriage/birth/death) call the exported hooks from human-system.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext, System } from "../../src/game/definition.js";
import {
  Emotions,
  ResidentFamily,
  ResidentGenome,
  ResidentInfo,
  ResidentMemory,
  ResidentMotion,
  ResidentPreferences,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  TownClock,
  TownStats,
  TownWeather,
  type ResidentFamilyComponent,
  type ResidentInfoComponent,
  type ResidentPreferencesComponent,
  type ResidentRelationshipsComponent,
  type ResidentSkillsComponent,
} from "./components.js";
import {
  TOWN_TICKS_PER_DAY,
  clockForTick,
  type SkillId,
} from "./content.js";
import { nudgeEmotions } from "./emotions.js";
import {
  ensureResidentMotion,
  getWorldEntity,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import { areCloseKin, isWorkerRole } from "./human-lifecycle.js";
import {
  decayMemoryComponent,
  emptyResidentMemory,
  memoryEmotionDelta,
  recordResidentMemory,
  type MemoryInput,
} from "./memory.js";
import {
  NEWBORN_PARENT_STRENGTHS,
  NEWBORN_SIBLING_STRENGTHS,
  SPOUSE_BOND_STRENGTHS,
  applyRelationshipDelta,
  buildInitialRelationships,
  buildNewbornRelationships,
  classifyRelationship,
  cleanupDeadEdges,
  coworkContactDelta,
  decayRelationshipsComponent,
  getRelationshipEdge,
  isFriendKind,
  raiseResidentRelationship,
  removeDeadRelationship,
  updateResidentRelationship,
  type RelationshipDelta,
  type RelationshipRosterEntry,
} from "./relationships.js";
import {
  STUDY_SKILL_PRACTICE_PER_TICK,
  WORK_SKILL_PRACTICE_PER_TICK,
  applySkillProgress,
  emptyResidentSkills,
  founderResidentSkills,
  learningRateMultiplier,
  practiceSkillOnce,
  rolePrimarySkillFor,
  skillLevel,
  skillPracticePerTick,
} from "./skills.js";

function livingRoster(world: World): {
  roster: RelationshipRosterEntry[];
  byId: Map<string, EntityId>;
  infoById: Map<string, ResidentInfoComponent>;
} {
  const roster: RelationshipRosterEntry[] = [];
  const byId = new Map<string, EntityId>();
  const infoById = new Map<string, ResidentInfoComponent>();
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    roster.push({
      id: info.id,
      household: info.household,
      workplaceId: info.workplaceId,
      role: info.role,
    });
    byId.set(info.id, eid);
    infoById.set(info.id, info);
  }
  roster.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { roster, byId, infoById };
}

function ensureComponents(
  world: World,
  sim: TownSim,
  eid: EntityId,
  info: ResidentInfoComponent,
  day: number,
  rosterCache: { value: RelationshipRosterEntry[] | null },
): {
  skills: ResidentSkillsComponent;
  memory: ReturnType<typeof emptyResidentMemory>;
  relationships: ResidentRelationshipsComponent;
} {
  let skills = world.getComponent(eid, ResidentSkills);
  if (skills === undefined) {
    const genome = world.getComponent(eid, ResidentGenome);
    const prefs = world.getComponent(eid, ResidentPreferences);
    skills = founderResidentSkills(sim.seed, eid, info, genome, prefs);
    world.setComponent(eid, ResidentSkills, skills);
  }
  let memory = world.getComponent(eid, ResidentMemory);
  if (memory === undefined) {
    memory = emptyResidentMemory(day);
    world.setComponent(eid, ResidentMemory, memory);
  }
  let relationships = world.getComponent(eid, ResidentRelationships);
  if (relationships === undefined) {
    if (rosterCache.value === null) rosterCache.value = livingRoster(world).roster;
    relationships = buildInitialRelationships({
      info,
      prefs: world.getComponent(eid, ResidentPreferences),
      family: world.getComponent(eid, ResidentFamily),
      roster: rosterCache.value,
      day,
    });
    world.setComponent(eid, ResidentRelationships, relationships);
  }
  return { skills, memory, relationships };
}

function maxWorkingTeacherSkill(world: World, residentEids: readonly EntityId[]): number {
  let max = 0;
  for (const eid of residentEids) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined || info.role !== "teacher") continue;
    const state = world.getComponent(eid, ResidentState);
    if (state === undefined || state.activity !== "working" || state.placeId !== "school") continue;
    const level = skillLevel(world.getComponent(eid, ResidentSkills), "teaching");
    if (level > max) max = level;
  }
  return max;
}

export function createSocietySystem(sim: TownSim): System {
  return (ctx: GameContext): void => {
    const { world } = ctx;
    const worldEid = getWorldEntity(world);
    const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(ctx.tick);
    const day = clock.day;
    const tick = ctx.tick;
    const residentEids = world.query(ResidentInfo);
    if (residentEids.length === 0) return;

    const rosterCache: { value: RelationshipRosterEntry[] | null } = { value: null };
    const teacherSkill = maxWorkingTeacherSkill(world, residentEids);
    let skillLevelUps = 0;
    const staleEids: EntityId[] = [];

    for (const eid of residentEids) {
      if (!world.hasEntity(eid)) continue;
      const info = world.getComponent(eid, ResidentInfo);
      if (info === undefined) continue;
      const ensured = ensureComponents(world, sim, eid, info, day, rosterCache);
      const memory = ensured.memory;
      const relationships = ensured.relationships;
      if (memory.lastDecayDay < day || relationships.lastDecayDay < day) {
        staleEids.push(eid);
      }
      const state = world.getComponent(eid, ResidentState);
      if (state === undefined) continue;
      const skills = ensured.skills;
      let practiceSkill: SkillId | null = null;
      let baseRate = 0;
      if (
        state.activity === "working" &&
        info.workplaceId !== null &&
        state.placeId === info.workplaceId
      ) {
        const primary = rolePrimarySkillFor(info.role);
        if (primary !== null) {
          practiceSkill = primary;
          baseRate = WORK_SKILL_PRACTICE_PER_TICK;
        }
      } else if (state.activity === "studying" && state.placeId === "school") {
        practiceSkill = "learning";
        baseRate = STUDY_SKILL_PRACTICE_PER_TICK * (1 + 0.35 * (teacherSkill / 100));
      }
      if (practiceSkill === null) continue;
      let motion = world.getComponent(eid, ResidentMotion);
      if (motion === undefined) motion = ensureResidentMotion(world, eid, info, sim.seed);
      const prefs = world.getComponent(eid, ResidentPreferences);
      const genome = world.getComponent(eid, ResidentGenome);
      const rate = learningRateMultiplier(info, prefs, genome);
      const gain = skillPracticePerTick(skills, practiceSkill, baseRate, rate);
      const acc = motion.skillAcc ?? {};
      motion.skillAcc = acc;
      const total = (acc[practiceSkill] ?? 0) + gain;
      const whole = Math.trunc(total);
      if (whole > 0) {
        acc[practiceSkill] = total - whole;
        const result = applySkillProgress(skills, practiceSkill, whole);
        if (result.changed) {
          world.setComponent(eid, ResidentSkills, result.skills);
          skillLevelUps += result.levelUps;
        }
      } else {
        acc[practiceSkill] = total;
      }
    }

    let memoriesForgotten = 0;
    let relationshipEdgesFormed = 0;
    let relationshipEdgesPruned = 0;

    if (staleEids.length > 0) {
      const all = livingRoster(world);
      const livingIds = new Set<string>();
      for (const id of all.byId.keys()) livingIds.add(id);
      // 1) Memory decay, recall emotion tint, relationship decay + dead-edge sweep.
      for (const eid of staleEids) {
        if (!world.hasEntity(eid)) continue;
        const memory = world.getComponent(eid, ResidentMemory);
        if (memory !== undefined && memory.lastDecayDay < day) {
          const decayed = decayMemoryComponent(memory, day, tick);
          if (decayed.changed) {
            world.setComponent(eid, ResidentMemory, decayed.memory);
            memoriesForgotten += decayed.forgotten;
          }
          const tint = memoryEmotionDelta(decayed.memory, tick);
          if (Object.keys(tint).length > 0) {
            const emotions = world.getComponent(eid, Emotions);
            if (emotions !== undefined) nudgeEmotions(world, eid, emotions, tint);
          }
        }
        const relationships = world.getComponent(eid, ResidentRelationships);
        if (relationships !== undefined && relationships.lastDecayDay < day) {
          const decayed = decayRelationshipsComponent(relationships, day);
          if (decayed.changed) {
            world.setComponent(eid, ResidentRelationships, decayed.relationships);
            relationshipEdgesPruned += decayed.pruned;
          }
          const swept = cleanupDeadEdges(decayed.relationships, livingIds);
          if (swept.pruned > 0) {
            world.setComponent(eid, ResidentRelationships, swept.relationships);
            relationshipEdgesPruned += swept.pruned;
          }
        }
      }
      // 2) Light daily co-working bonds between same-workplace workers.
      const workplaceGroups = new Map<string, EntityId[]>();
      for (const eid of staleEids) {
        if (!world.hasEntity(eid)) continue;
        const info = world.getComponent(eid, ResidentInfo);
        if (info === undefined || info.workplaceId === null || !isWorkerRole(info.role)) continue;
        let group = workplaceGroups.get(info.workplaceId);
        if (group === undefined) {
          group = [];
          workplaceGroups.set(info.workplaceId, group);
        }
        group.push(eid);
      }
      for (const group of workplaceGroups.values()) {
        group.sort((a, b) => {
          const ia = world.getComponent(a, ResidentInfo)?.id ?? "";
          const ib = world.getComponent(b, ResidentInfo)?.id ?? "";
          return ia < ib ? -1 : ia > ib ? 1 : 0;
        });
        if (group.length < 2) continue;
        for (let i = 0; i < group.length; i += 1) {
          const eid = group[i]!;
          const info = world.getComponent(eid, ResidentInfo);
          if (info === undefined) continue;
          const rel = world.getComponent(eid, ResidentRelationships);
          if (rel === undefined) continue;
          let next = rel;
          const neighborIndexes = [(i + 1) % group.length, (i + 2) % group.length];
          for (const ni of neighborIndexes) {
            if (ni === i && group.length > 1) continue;
            if (ni === i) continue;
            const otherEid = group[ni]!;
            const otherInfo = world.getComponent(otherEid, ResidentInfo);
            if (otherInfo === undefined || otherInfo.id === info.id) continue;
            const existing = getRelationshipEdge(next, otherInfo.id);
            const delta = coworkContactDelta(day, existing);
            const result = applyRelationshipDelta(next, otherInfo.id, delta, day);
            next = result.relationships;
            if (result.formed) relationshipEdgesFormed += 1;
            if (result.evicted > 0) relationshipEdgesPruned += result.evicted;
          }
          if (next !== rel) world.setComponent(eid, ResidentRelationships, next);
        }
      }
    }

    if (
      skillLevelUps !== 0 ||
      memoriesForgotten !== 0 ||
      relationshipEdgesFormed !== 0 ||
      relationshipEdgesPruned !== 0
    ) {
      const stats = world.getComponent(worldEid, TownStats);
      if (stats !== undefined) {
        const patch: Partial<typeof stats> = {};
        if (skillLevelUps !== 0) patch.skillLevelUps = stats.skillLevelUps + skillLevelUps;
        if (memoriesForgotten !== 0) patch.memoriesForgotten = stats.memoriesForgotten + memoriesForgotten;
        if (relationshipEdgesFormed !== 0) {
          patch.relationshipEdgesFormed = stats.relationshipEdgesFormed + relationshipEdgesFormed;
        }
        if (relationshipEdgesPruned !== 0) {
          patch.relationshipEdgesPruned = stats.relationshipEdgesPruned + relationshipEdgesPruned;
        }
        updateTownStats(world, patch);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Lifecycle + interaction hooks
// ---------------------------------------------------------------------------

function dayOf(tick: number): number {
  return Math.floor(tick / TOWN_TICKS_PER_DAY) + 1;
}

export function handleResidentMarriageHook(
  world: World,
  aEid: EntityId,
  aInfo: ResidentInfoComponent,
  bEid: EntityId,
  bInfo: ResidentInfoComponent,
  homeId: string,
  tick: number,
): void {
  const day = dayOf(tick);
  raiseResidentRelationship(world, aEid, bInfo.id, SPOUSE_BOND_STRENGTHS, day);
  raiseResidentRelationship(world, bEid, aInfo.id, SPOUSE_BOND_STRENGTHS, day);
  const summary = `${aInfo.name} married ${bInfo.name}`;
  recordResidentMemory(world, aEid, {
    tick,
    kind: "wedding",
    importance: 70,
    valence: 70,
    placeId: homeId,
    residentIds: [bInfo.id],
    summary: summary.slice(0, 80),
  });
  recordResidentMemory(world, bEid, {
    tick,
    kind: "wedding",
    importance: 70,
    valence: 70,
    placeId: homeId,
    residentIds: [aInfo.id],
    summary: summary.slice(0, 80),
  });
  for (const c of [aEid, bEid]) {
    if (!world.hasEntity(c)) continue;
    const emotions = world.getComponent(c, Emotions);
    if (emotions !== undefined) {
      nudgeEmotions(world, c, emotions, { joy: 8, sadness: -4, fear: -2 });
    }
  }
  // Friends/family share the joy as lower-importance memories.
  for (const eid of world.query(ResidentInfo)) {
    if (eid === aEid || eid === bEid) continue;
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    const rel = world.getComponent(eid, ResidentRelationships);
    const family = world.getComponent(eid, ResidentFamily);
    let guest = false;
    for (const target of [aInfo.id, bInfo.id]) {
      const edge = getRelationshipEdge(rel, target);
      if (edge !== undefined && isFriendKind(classifyRelationship(edge))) guest = true;
      if (
        family !== undefined &&
        (family.spouseId === target ||
          family.parentIds.includes(target) ||
          family.childrenIds.includes(target))
      ) {
        guest = true;
      }
    }
    if (!guest) continue;
    recordResidentMemory(world, eid, {
      tick,
      kind: "wedding",
      importance: 45,
      valence: 55,
      placeId: homeId,
      residentIds: [aInfo.id, bInfo.id],
      summary: summary.slice(0, 80),
    });
  }
}

export function handleResidentBirthHook(
  world: World,
  motherEid: EntityId,
  motherInfo: ResidentInfoComponent,
  fatherEid: EntityId | null,
  fatherInfo: ResidentInfoComponent | null,
  newbornEid: EntityId,
  newbornInfo: ResidentInfoComponent,
  homeId: string,
  tick: number,
): void {
  const day = dayOf(tick);
  const all = livingRoster(world);
  const motherFamily = world.getComponent(motherEid, ResidentFamily);
  const fatherFamily = fatherEid !== null ? world.getComponent(fatherEid, ResidentFamily) : undefined;
  const siblingIds = new Set<string>();
  for (const id of motherFamily?.childrenIds ?? []) {
    if (id !== newbornInfo.id && all.byId.has(id)) siblingIds.add(id);
  }
  for (const id of fatherFamily?.childrenIds ?? []) {
    if (id !== newbornInfo.id && all.byId.has(id)) siblingIds.add(id);
  }
  const housemateIds: string[] = [];
  for (const [id, info] of all.infoById) {
    if (id === newbornInfo.id) continue;
    if (info.homeId === homeId) housemateIds.push(id);
  }
  const newbornRelationships = buildNewbornRelationships({
    id: newbornInfo.id,
    parentIds: [motherInfo.id, fatherInfo?.id ?? null],
    siblingIds: [...siblingIds].sort(),
    housemateIds,
    day,
  });
  if (world.hasEntity(newbornEid)) {
    if (!world.hasComponent(newbornEid, ResidentSkills)) {
      world.setComponent(newbornEid, ResidentSkills, emptyResidentSkills());
    }
    if (!world.hasComponent(newbornEid, ResidentMemory)) {
      world.setComponent(newbornEid, ResidentMemory, emptyResidentMemory(day));
    }
    world.setComponent(newbornEid, ResidentRelationships, newbornRelationships);
  }
  if (world.hasEntity(motherEid)) {
    raiseResidentRelationship(world, motherEid, newbornInfo.id, NEWBORN_PARENT_STRENGTHS, day);
  }
  if (fatherEid !== null && world.hasEntity(fatherEid) && fatherInfo !== null) {
    raiseResidentRelationship(world, fatherEid, newbornInfo.id, NEWBORN_PARENT_STRENGTHS, day);
  }
  for (const siblingId of siblingIds) {
    const siblingEid = all.byId.get(siblingId);
    if (siblingEid === undefined) continue;
    raiseResidentRelationship(world, siblingEid, newbornInfo.id, NEWBORN_SIBLING_STRENGTHS, day);
    if (world.hasEntity(newbornEid)) {
      raiseResidentRelationship(world, newbornEid, siblingId, NEWBORN_SIBLING_STRENGTHS, day);
    }
  }
  const summary = `${motherInfo.name} gave birth to ${newbornInfo.name}`.slice(0, 80);
  recordResidentMemory(world, motherEid, {
    tick,
    kind: "birth",
    importance: 65,
    valence: 70,
    placeId: homeId,
    residentIds: [newbornInfo.id],
    summary,
  });
  const motherEmotions = world.getComponent(motherEid, Emotions);
  if (motherEmotions !== undefined) {
    nudgeEmotions(world, motherEid, motherEmotions, { joy: 8, sadness: -4, fear: -2 });
  }
  if (fatherEid !== null && fatherInfo !== null && world.hasEntity(fatherEid)) {
    recordResidentMemory(world, fatherEid, {
      tick,
      kind: "birth",
      importance: 65,
      valence: 65,
      placeId: homeId,
      residentIds: [newbornInfo.id],
      summary,
    });
    const fatherEmotions = world.getComponent(fatherEid, Emotions);
    if (fatherEmotions !== undefined) {
      nudgeEmotions(world, fatherEid, fatherEmotions, { joy: 6, sadness: -2 });
    }
  }
  for (const siblingId of siblingIds) {
    const siblingEid = all.byId.get(siblingId);
    if (siblingEid === undefined || !world.hasEntity(siblingEid)) continue;
    recordResidentMemory(world, siblingEid, {
      tick,
      kind: "birth",
      importance: 42,
      valence: 50,
      placeId: homeId,
      residentIds: [newbornInfo.id],
      summary,
    });
    const siblingEmotions = world.getComponent(siblingEid, Emotions);
    if (siblingEmotions !== undefined) {
      nudgeEmotions(world, siblingEid, siblingEmotions, { joy: 3, sadness: -1 });
    }
  }
}

export function handleResidentDeathHook(
  world: World,
  deceasedEid: EntityId,
  deceasedInfo: ResidentInfoComponent,
  deceasedFamily: ResidentFamilyComponent | null,
  tick: number,
): void {
  const day = dayOf(tick);
  const survivors = livingRoster(world);
  let maxCareSkill = 0;
  for (const eid of survivors.byId.values()) {
    if (eid === deceasedEid) continue;
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined || info.role !== "doctor") continue;
    const level = skillLevel(world.getComponent(eid, ResidentSkills), "care");
    if (level > maxCareSkill) maxCareSkill = level;
  }
  const careMitigation = (maxCareSkill / 100) * 0.25;
  for (const eid of survivors.byId.values()) {
    if (eid === deceasedEid) continue;
    if (!world.hasEntity(eid)) continue;
    const info = world.getComponent(eid, ResidentInfo);
    if (info === undefined) continue;
    const family = world.getComponent(eid, ResidentFamily);
    const rel = world.getComponent(eid, ResidentRelationships);
    const edge = getRelationshipEdge(rel, deceasedInfo.id);
    const isSpouse = deceasedFamily?.spouseId === info.id || family?.spouseId === deceasedInfo.id;
    const isParent = deceasedFamily?.childrenIds.includes(info.id) === true;
    const isChild = deceasedFamily?.parentIds.includes(info.id) === true;
    let isSibling = false;
    if (deceasedFamily !== null && family !== undefined) {
      isSibling = areCloseKin(info.id, family, deceasedInfo.id, deceasedFamily);
      if (isParent || isChild || isSpouse) isSibling = false;
    }
    let closeness = 0;
    if (isSpouse) closeness = 1;
    else if (isParent || isChild) closeness = 0.85;
    else if (isSibling) closeness = 0.7;
    else if (edge !== undefined) {
      closeness = Math.max(
        0,
        Math.min(
          1,
          (edge.affection * 0.5 + edge.trust * 0.35 + edge.familiarity * 0.15) / 100 -
            edge.conflict / 300,
        ),
      );
    }
    const qualifies =
      isSpouse ||
      isParent ||
      isChild ||
      isSibling ||
      (edge !== undefined &&
        (isFriendKind(classifyRelationship(edge)) || edge.familiarity >= 15));
    if (qualifies) {
      const prefs = world.getComponent(eid, ResidentPreferences);
      const sensitivity = prefs?.emotionalSensitivity ?? 1;
      recordResidentMemory(world, eid, {
        tick,
        kind: "death",
        importance: Math.max(40, Math.min(95, Math.round(40 + closeness * 55))),
        valence: -Math.max(25, Math.min(90, Math.round(25 + closeness * 65))),
        placeId: deceasedInfo.homeId,
        residentIds: [deceasedInfo.id],
        summary: `${deceasedInfo.name} passed away`.slice(0, 80),
      });
      const emotions = world.getComponent(eid, Emotions);
      if (emotions !== undefined) {
        const sadness = Math.max(
          1,
          Math.round((5 + closeness * 18) * sensitivity * (1 - careMitigation)),
        );
        const joyLoss = Math.max(1, Math.round((2 + closeness * 10) * sensitivity));
        const fear = isSpouse || isChild ? Math.round((1 + closeness * 4) * sensitivity) : 0;
        nudgeEmotions(world, eid, emotions, {
          sadness,
          joy: -joyLoss,
          fear,
        });
      }
    }
    if (edge !== undefined) removeDeadRelationship(world, eid, deceasedInfo.id);
  }
  void day;
}

/**
 * Shared-meal bond: when a resident starts eating at a place with another
 * resident already eating/drinking there, both sides gain a little familiarity
 * and (every other day) affection. Deterministic; no events.
 */
export function recordSharedMealBond(
  world: World,
  eid: EntityId,
  info: ResidentInfoComponent,
  placeId: string | null,
  tick: number,
): void {
  if (placeId === null) return;
  const day = dayOf(tick);
  let partnerEid: EntityId | null = null;
  let partnerInfo: ResidentInfoComponent | null = null;
  for (const otherEid of world.query(ResidentInfo)) {
    if (otherEid === eid) continue;
    const otherInfo = world.getComponent(otherEid, ResidentInfo);
    if (otherInfo === undefined) continue;
    const otherState = world.getComponent(otherEid, ResidentState);
    if (otherState === undefined || otherState.placeId !== placeId) continue;
    if (otherState.activity !== "eating" && otherState.activity !== "drinking") continue;
    if (partnerEid === null || otherInfo.id < partnerInfo!.id) {
      partnerEid = otherEid;
      partnerInfo = otherInfo;
    }
  }
  if (partnerEid === null || partnerInfo === null) return;
  const delta: RelationshipDelta = { familiarity: 1 };
  if (day % 2 === 0) delta.affection = 1;
  updateResidentRelationship(world, eid, partnerInfo.id, delta, day);
  updateResidentRelationship(world, partnerEid, info.id, delta, day);
}

/** Positive social skill practice for both participants in an encounter. */
export function practiceEncounterSocialSkill(
  world: World,
  eid: EntityId,
  quality: number,
): number {
  const skills = world.getComponent(eid, ResidentSkills);
  if (skills === undefined) return 0;
  const prefs = world.getComponent(eid, ResidentPreferences);
  const info = world.getComponent(eid, ResidentInfo);
  const genome = world.getComponent(eid, ResidentGenome);
  if (info === undefined) return 0;
  const rate = learningRateMultiplier(info, prefs, genome);
  const base = Math.max(4, Math.round(8 + Math.max(0, quality) * 8));
  const result = practiceSkillOnce(skills, "social", base, rate);
  if (!result.changed) return 0;
  world.setComponent(eid, ResidentSkills, result.skills);
  return result.levelUps;
}

/** Record a work/study memory and update the resident's skill if needed. */
export function recordWorkOrStudyMemory(params: {
  world: World;
  eid: EntityId;
  info: ResidentInfoComponent;
  kind: "work" | "study";
  placeId: string;
  tick: number;
  prefs?: ResidentPreferencesComponent | null;
  skills?: ResidentSkillsComponent | null;
  emotions?: { joy: number; anger: number; sadness: number } | null;
}): void {
  const { world, eid, info, kind, placeId, tick } = params;
  const skills = params.skills ?? world.getComponent(eid, ResidentSkills);
  const prefs = params.prefs ?? world.getComponent(eid, ResidentPreferences);
  const skillId = kind === "study" ? "learning" : rolePrimarySkillFor(info.role);
  const level = skillId === null ? 0 : skillLevel(skills, skillId);
  const mood = params.emotions?.joy ?? 50;
  const valence = Math.round(
    4 + (level / 100) * 12 + (prefs?.trait === "diligent" ? 4 : 0) + (mood >= 60 ? 3 : 0),
  );
  recordResidentMemory(world, eid, {
    tick,
    kind,
    importance: kind === "study" ? 20 : 19,
    valence,
    placeId,
  });
}

/** Record a shelter memory (weather shelter at a venue/home). */
export function recordShelterMemory(
  world: World,
  eid: EntityId,
  placeId: string,
  tick: number,
  weather: string,
): void {
  const storm = weather === "storm";
  recordResidentMemory(world, eid, {
    tick,
    kind: "shelter",
    importance: storm ? 26 : 19,
    valence: storm ? -8 : -3,
    placeId,
  });
}

/** Record a favorite/leisure place memory. */
export function recordFavoritePlaceMemory(
  world: World,
  eid: EntityId,
  placeId: string,
  tick: number,
  kind: "leisure" | "social",
  favorite: boolean,
): void {
  recordResidentMemory(world, eid, {
    tick,
    kind: kind === "social" ? "social" : "leisure",
    importance: favorite ? 24 : 14,
    valence: favorite ? 22 : 12,
    placeId,
  });
}

/** Record a meal memory (dinner or favorite venue only, to save capacity). */
export function recordMealMemory(
  world: World,
  eid: EntityId,
  placeId: string,
  tick: number,
  favorite: boolean,
  dinner: boolean,
): void {
  if (!favorite && !dinner) return;
  recordResidentMemory(world, eid, {
    tick,
    kind: "meal",
    importance: favorite ? 26 : 15,
    valence: favorite ? 24 : 10,
    placeId,
  });
}

/** Record a conflict/negative interaction memory for both sides. */
export function recordEncounterMemory(params: {
  world: World;
  eid: EntityId;
  otherId: string;
  placeId: string | null;
  tick: number;
  kind: "social" | "conflict" | "help";
  importance: number;
  valence: number;
}): void {
  const input: MemoryInput = {
    tick: params.tick,
    kind: params.kind,
    importance: params.importance,
    valence: params.valence,
    residentIds: [params.otherId],
  };
  if (params.placeId !== null) input.placeId = params.placeId;
  recordResidentMemory(params.world, params.eid, input);
}
