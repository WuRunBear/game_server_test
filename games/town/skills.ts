/**
 * Deterministic resident skills, practice and learning (roadmap 1.7).
 *
 * Skills are persisted as integer levels 0..100 plus integer progress in
 * hundredths (0..99) toward the next level in `ResidentSkills`. Only practiced
 * skills are stored (missing key = level/ progress 0), keeping snapshots small.
 *
 * Practice uses diminishing returns `1 - level/100` and a learning-rate
 * multiplier derived from ageGroup (children/teens learn faster, elders slower),
 * heritable diligence/curiosity and the `diligent` trait. No wall-clock time or
 * `Math.random` is used.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import {
  ResidentSkills,
  type ResidentGenomeComponent,
  type ResidentInfoComponent,
  type ResidentPreferencesComponent,
  type ResidentSkillsComponent,
} from "./components.js";
import {
  ROLE_PRIMARY_SKILL,
  SKILL_IDS,
  townRate,
  type AgeGroup,
  type ResidentRole,
  type SkillId,
} from "./content.js";
import { expressResidentGenome } from "./genetics.js";
import { clamp, hash32, hashString } from "./random.js";

export const SKILL_MAX_LEVEL = 100;
/** One level is 100 progress units (hundredths of a level). */
export const SKILL_PROGRESS_SCALE = 100;

/**
 * Raw practice rates in hundredths of a skill level per active tick.
 * Applies on top of learning-rate and diminishing-return factors.
 */
export const WORK_SKILL_PRACTICE_PER_TICK = townRate(0.25);
export const STUDY_SKILL_PRACTICE_PER_TICK = townRate(0.3);
/** Base social-skill practice per positive encounter (hundredths). */
export const SOCIAL_SKILL_PRACTICE = 10;
/** Offline closed-form practice per simulated day (hundredths before scaling). */
export const OFFLINE_PRACTICE_PER_DAY = 110;

export const AGE_LEARNING_FACTOR: Readonly<Record<AgeGroup, number>> = {
  child: 1.5,
  teen: 1.3,
  adult: 1.0,
  elder: 0.55,
};

const RETIREE_HOBBIES: readonly SkillId[] = [
  "farming",
  "cooking",
  "crafting",
  "teaching",
  "care",
  "trade",
];

export function emptyResidentSkills(): ResidentSkillsComponent {
  return { levels: {}, progress: {} };
}

export function skillLevel(skills: ResidentSkillsComponent | undefined | null, id: SkillId): number {
  if (skills === undefined || skills === null) return 0;
  const value = skills.levels[id];
  return typeof value === "number" && Number.isFinite(value) ? clamp(Math.round(value), 0, 100) : 0;
}

export function rolePrimarySkillFor(role: ResidentRole): SkillId | null {
  return ROLE_PRIMARY_SKILL[role] ?? null;
}

export function roleSkillLevel(
  skills: ResidentSkillsComponent | undefined | null,
  role: ResidentRole,
): number {
  const primary = rolePrimarySkillFor(role);
  return primary === null ? 0 : skillLevel(skills, primary);
}

/** Age x heritable diligence/curiosity x diligent-trait learning multiplier. */
export function learningRateMultiplier(
  info: Pick<ResidentInfoComponent, "ageGroup">,
  prefs: Pick<ResidentPreferencesComponent, "trait"> | undefined | null,
  genome: ResidentGenomeComponent | undefined | null,
): number {
  const ageFactor = AGE_LEARNING_FACTOR[info.ageGroup] ?? 1;
  const temperament =
    genome !== undefined && genome !== null
      ? expressResidentGenome(genome)
      : { fearfulness: 0.5, sociability: 0.5, diligence: 0.5, curiosity: 0.5, metabolism: 0.5 };
  const traitFactor = prefs?.trait === "diligent" ? 1.12 : 1;
  const genomeFactor = 0.75 + 0.45 * temperament.diligence + 0.2 * temperament.curiosity;
  return Math.round(ageFactor * traitFactor * genomeFactor * 1000) / 1000;
}

/** Diminishing returns: 1 at level 0, 0.5 at 50, 0.1 at 90, min 0.05. */
export function diminishingFactor(level: number): number {
  return Math.max(0.05, 1 - clamp(level, 0, 100) / 100);
}

export interface SkillProgressResult {
  skills: ResidentSkillsComponent;
  changed: boolean;
  levelUps: number;
}

/**
 * Add integer progress hundredths to one skill, carrying levels and clamping at
 * 100. Returns a fresh component only when something changed.
 */
export function applySkillProgress(
  current: ResidentSkillsComponent,
  id: SkillId,
  hundredths: number,
): SkillProgressResult {
  if (!Number.isFinite(hundredths) || hundredths <= 0) {
    return { skills: current, changed: false, levelUps: 0 };
  }
  const levelBefore = skillLevel(current, id);
  if (levelBefore >= SKILL_MAX_LEVEL) {
    return { skills: current, changed: false, levelUps: 0 };
  }
  const progressBefore = current.progress[id] ?? 0;
  const total = Math.max(0, Math.round(progressBefore + hundredths));
  const carry = Math.floor(total / SKILL_PROGRESS_SCALE);
  const nextProgress = total % SKILL_PROGRESS_SCALE;
  const nextLevel = Math.min(SKILL_MAX_LEVEL, levelBefore + carry);
  if (nextLevel === levelBefore && nextProgress === progressBefore) {
    return { skills: current, changed: false, levelUps: 0 };
  }
  const levels: Partial<Record<SkillId, number>> = { ...current.levels };
  const progress: Partial<Record<SkillId, number>> = { ...current.progress };
  if (nextLevel > levelBefore) levels[id] = nextLevel;
  if (nextLevel >= SKILL_MAX_LEVEL || nextProgress === 0) {
    delete progress[id];
  } else {
    progress[id] = nextProgress;
  }
  return {
    skills: { levels, progress },
    changed: true,
    levelUps: Math.max(0, nextLevel - levelBefore),
  };
}

/** Raw fractional practice gain for one active tick (hundredths). */
export function skillPracticePerTick(
  skills: ResidentSkillsComponent,
  id: SkillId,
  basePerTick: number,
  rateMultiplier: number,
): number {
  return basePerTick * rateMultiplier * diminishingFactor(skillLevel(skills, id));
}

/** One-off scaled practice (encounters) with at least 1 hundredth on success. */
export function practiceSkillOnce(
  skills: ResidentSkillsComponent,
  id: SkillId,
  baseHundredths: number,
  rateMultiplier: number,
): SkillProgressResult {
  if (baseHundredths <= 0) return { skills, changed: false, levelUps: 0 };
  const raw = baseHundredths * rateMultiplier * diminishingFactor(skillLevel(skills, id));
  const whole = Math.max(1, Math.round(raw));
  return applySkillProgress(skills, id, whole);
}

/**
 * Deterministic founder skill profile. Role workers start with a competent
 * primary skill, plus modest social/learning; children/teens start small; elders
 * (retirees) retain a broad social skill and one hobby skill.
 */
export function founderResidentSkills(
  seed: number,
  index: number,
  info: Pick<ResidentInfoComponent, "id" | "role" | "ageGroup">,
  genome?: ResidentGenomeComponent | null,
  prefs?: Pick<ResidentPreferencesComponent, "trait"> | null,
): ResidentSkillsComponent {
  const h = hashString(info.id);
  const roll = (salt: number, mod: number): number => hash32(seed, index, h, salt) % mod;
  const temperament =
    genome !== undefined && genome !== null
      ? expressResidentGenome(genome)
      : { fearfulness: 0.5, sociability: 0.5, diligence: 0.5, curiosity: 0.5, metabolism: 0.5 };
  const trait = prefs?.trait ?? "homebody";
  const levels: Partial<Record<SkillId, number>> = {};
  const set = (id: SkillId, value: number): void => {
    levels[id] = clamp(Math.round(value), 0, 80);
  };
  const primary = rolePrimarySkillFor(info.role);
  if (info.role === "child") {
    set("learning", 2 + roll(0x5a1, 5));
    set("social", 2 + roll(0x5a2, 5));
    set("farming", roll(0x5a3, 4));
  } else if (info.role === "student") {
    set("learning", 12 + roll(0x5a1, 8) + Math.round(temperament.diligence * 4));
    set("social", 8 + roll(0x5a2, 8) + (trait === "socialite" ? 3 : 0));
    set("farming", 2 + roll(0x5a3, 5));
  } else if (info.role === "retiree") {
    set("social", 14 + roll(0x5a1, 12) + (trait === "socialite" ? 5 : 0));
    set("learning", 8 + roll(0x5a2, 8) + Math.round(temperament.curiosity * 4));
    const hobby = RETIREE_HOBBIES[roll(0x5a3, RETIREE_HOBBIES.length)] ?? "cooking";
    set(hobby, 10 + roll(0x5a4, 12) + Math.round(temperament.diligence * 4));
  } else if (primary !== null) {
    set(
      primary,
      22 + roll(0x5a1, 12) + Math.round(temperament.diligence * 6) + (trait === "diligent" ? 2 : 0),
    );
    set("social", 12 + roll(0x5a2, 10) + (trait === "socialite" ? 6 : 0));
    set("learning", 8 + roll(0x5a3, 8) + Math.round(temperament.curiosity * 4));
  } else {
    set("social", 10 + roll(0x5a1, 8));
  }
  return { levels, progress: {} };
}

export interface OfflineSkillPracticeContext {
  info: Pick<ResidentInfoComponent, "role" | "ageGroup" | "workplaceId">;
  prefs?: Pick<ResidentPreferencesComponent, "trait"> | null;
  genome?: ResidentGenomeComponent | null;
}

/**
 * Bounded closed-form offline skill aging: one simplified practice step per
 * simulated day for workers/students (no events/stats). Levels cap at 100.
 */
export function offlineAgeSkills(
  current: ResidentSkillsComponent,
  context: OfflineSkillPracticeContext,
  days: number,
): ResidentSkillsComponent {
  const effectiveDays = Math.max(0, Math.min(366, Math.floor(days)));
  if (effectiveDays <= 0) return current;
  const rate = learningRateMultiplier(context.info, context.prefs, context.genome);
  const skillId =
    context.info.role === "student" || context.info.role === "child"
      ? "learning"
      : context.info.workplaceId !== null
        ? rolePrimarySkillFor(context.info.role)
        : null;
  if (skillId === null) return current;
  let skills = current;
  for (let day = 0; day < effectiveDays; day += 1) {
    if (skillLevel(skills, skillId) >= SKILL_MAX_LEVEL) break;
    const raw = OFFLINE_PRACTICE_PER_DAY * rate * diminishingFactor(skillLevel(skills, skillId));
    const step = Math.max(1, Math.round(raw));
    const result = applySkillProgress(skills, skillId, step);
    if (!result.changed) break;
    skills = result.skills;
  }
  return skills;
}

export interface SkillPatchOutcome {
  skills: ResidentSkillsComponent;
  changed: boolean;
  levelUps: number;
}

/** World helper: atomically apply integer progress to a resident's skill. */
export function addSkillProgress(
  world: World,
  eid: EntityId,
  skillId: SkillId,
  hundredths: number,
): SkillPatchOutcome {
  const current = world.getComponent(eid, ResidentSkills);
  if (current === undefined) {
    return { skills: emptyResidentSkills(), changed: false, levelUps: 0 };
  }
  const result = applySkillProgress(current, skillId, hundredths);
  if (result.changed) world.setComponent(eid, ResidentSkills, result.skills);
  return { skills: result.skills, changed: result.changed, levelUps: result.levelUps };
}

/** Top skills sorted by level desc, tie by SKILL_IDS order; zero skills omitted. */
export function topSkills(
  skills: ResidentSkillsComponent | undefined | null,
  limit = 4,
): Array<{ id: SkillId; level: number }> {
  if (skills === undefined || skills === null) return [];
  const out: Array<{ id: SkillId; level: number }> = [];
  for (const id of SKILL_IDS) {
    const level = skillLevel(skills, id);
    if (level > 0) out.push({ id, level });
  }
  out.sort((a, b) => b.level - a.level || SKILL_IDS.indexOf(a.id) - SKILL_IDS.indexOf(b.id));
  return out.slice(0, Math.max(0, limit));
}

/** Newborns inherit no skill levels/progress (only genome/trait learning rate). */
export function newbornResidentSkills(): ResidentSkillsComponent {
  return emptyResidentSkills();
}
