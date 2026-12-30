/**
 * Pure deterministic human/resident lifecycle helpers for the town game.
 *
 * Compressed demographic timescale (configurable through `TownHumanLifecycleConfig`):
 * child -> teen at `childDays`, teen -> adult at `childDays + teenDays`, elder at
 * `HUMAN_ELDER_FRACTION` of the individual lifespan, and old-age death at
 * `ageTicks >= lifespanTicks`. Lifespan is derived from the heritable
 * `metabolism` locus plus a deterministic id/seed variation; pregnancy stores a
 * deep-cloned paternal genome so births survive father death and snapshot
 * restore. No wall-clock time or `Math.random` is used here.
 */
import type {
  EmotionsComponent,
  HumanPregnancyComponent,
  ResidentFamilyComponent,
  ResidentGenomeComponent,
  ResidentInfoComponent,
  ResidentLifecycleComponent,
  ResidentNeedsComponent,
  ResidentPreferencesComponent,
} from "./components.js";
import {
  DEFAULT_TOWN_HUMAN_LIFECYCLE,
  FIRST_NAMES,
  HUMAN_BIRTH_COOLDOWN_DAYS,
  HUMAN_CONCEPTION_BASE_CHANCE,
  HUMAN_ELDER_FRACTION,
  HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS,
  HUMAN_HOUSEHOLD_MAX_SIZE,
  HUMAN_TWINS_CHANCE,
  LAST_NAMES,
  TOWN_TICKS_PER_DAY,
  type AgeGroup,
  type ResidentRole,
  type ResidentSex,
  type TownHumanLifecycleConfig,
} from "./content.js";
import { cloneResidentGenome } from "./genetics.js";
import { residentPhenotype } from "./genetics.js";
import { clamp, hash32, hashString } from "./random.js";

export const HUMAN_TICKS_PER_DAY = TOWN_TICKS_PER_DAY;

/** Deterministic founder sex (roughly balanced via seed/index/id hash). */
export function founderResidentSex(seed: number, index: number, id: string): ResidentSex {
  const h = hash32(seed, index, hashString(id), 0x5e6);
  return h % 2 === 0 ? "female" : "male";
}

/**
 * Effective lifespan in ticks: base lifespan days scaled by the metabolism
 * phenotype (low metabolism -> longer life) and deterministic seed/id variation
 * (±6%). Roughly 39..73 simulated days at the default base of 55 days.
 */
export function effectiveResidentLifespanTicks(
  seed: number,
  info: { id: string },
  genome: ResidentGenomeComponent,
  config: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): number {
  const metabolism = residentPhenotype(genome, "metabolism");
  const metabolismFactor = 1.25 - 0.5 * clamp(metabolism, 0, 1);
  const variation =
    0.94 + 0.12 * ((hash32(seed, hashString(info.id), 0x11fe) % 1000) / 1000);
  const days = config.lifespanDays * metabolismFactor * variation;
  return Math.max(TOWN_TICKS_PER_DAY, Math.round(days * TOWN_TICKS_PER_DAY));
}

export function humanElderAgeTicks(
  lifespanTicks: number,
  config: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): number {
  const adultTicks = (config.childDays + config.teenDays) * TOWN_TICKS_PER_DAY;
  return Math.max(adultTicks, Math.round(lifespanTicks * HUMAN_ELDER_FRACTION));
}

export function residentLifeStageForAge(
  ageTicks: number,
  lifespanTicks: number,
  config: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): AgeGroup {
  if (ageTicks < config.childDays * TOWN_TICKS_PER_DAY) return "child";
  if (ageTicks < (config.childDays + config.teenDays) * TOWN_TICKS_PER_DAY) return "teen";
  if (ageTicks >= humanElderAgeTicks(lifespanTicks, config)) return "elder";
  return "adult";
}

export function residentAgeDays(lifecycle: ResidentLifecycleComponent): number {
  return Math.floor(lifecycle.ageTicks / TOWN_TICKS_PER_DAY);
}

/** Build the persisted lifecycle for a founder, consistent with its role ageGroup. */
export function founderResidentLifecycle(
  seed: number,
  index: number,
  info: ResidentInfoComponent,
  genome: ResidentGenomeComponent,
  config: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): ResidentLifecycleComponent {
  const idHash = hashString(info.id);
  const lifespanTicks = effectiveResidentLifespanTicks(seed, info, genome, config);
  const lifespanDays = lifespanTicks / TOWN_TICKS_PER_DAY;
  const elderDays = humanElderAgeTicks(lifespanTicks, config) / TOWN_TICKS_PER_DAY;
  const adultAgeDays = config.childDays + config.teenDays;
  const unit = (salt: number): number =>
    (hash32(seed, index, idHash, salt) % 1000) / 1000;
  let ageDays: number;
  if (info.ageGroup === "child") {
    ageDays = config.childDays * (0.12 + 0.58 * unit(0x61d));
    ageDays = Math.min(ageDays, Math.max(0, config.childDays - 0.05));
  } else if (info.ageGroup === "teen") {
    const minAge = config.childDays + 0.2;
    const maxAge = Math.max(minAge, adultAgeDays - 0.25);
    ageDays = minAge + (maxAge - minAge) * unit(0x7ee);
  } else if (info.ageGroup === "elder") {
    const minAge = elderDays + 0.25;
    const maxAge = Math.max(
      minAge,
      lifespanDays - HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS,
    );
    ageDays = Math.min(lifespanDays - HUMAN_FOUNDER_ELDER_MIN_REMAINING_DAYS, minAge + (maxAge - minAge) * unit(0xe1d));
    ageDays = Math.max(minAge, ageDays);
  } else {
    const minAge = adultAgeDays + 0.25;
    const maxAge = Math.max(
      minAge,
      Math.min(elderDays - 1, adultAgeDays + 10),
    );
    ageDays = minAge + (maxAge - minAge) * unit(0xad0);
  }
  const ageTicks = Math.max(0, Math.round(ageDays * TOWN_TICKS_PER_DAY));
  const lifeStage = residentLifeStageForAge(ageTicks, lifespanTicks, config);
  return {
    sex: founderResidentSex(seed, index, info.id),
    ageTicks,
    lifeStage,
    lifespanTicks,
    pregnancy: null,
    reproductionCooldownUntilTick: 0,
  };
}

/** Build the persisted family/household component for a founder (single, no kin). */
export function founderResidentFamily(info: ResidentInfoComponent): ResidentFamilyComponent {
  return {
    spouseId: null,
    marriageTick: null,
    widowed: false,
    courtshipPartnerId: null,
    courtshipStartTick: null,
    parentIds: [],
    childrenIds: [],
    homeId: info.homeId,
  };
}

export function newbornResidentLifecycle(
  seed: number,
  info: { id: string },
  genome: ResidentGenomeComponent,
  sex: ResidentSex,
  config: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): ResidentLifecycleComponent {
  return {
    sex,
    ageTicks: 0,
    lifeStage: "child",
    lifespanTicks: effectiveResidentLifespanTicks(seed, info, genome, config),
    pregnancy: null,
    reproductionCooldownUntilTick: 0,
  };
}

export function newbornResidentFamily(
  parentIds: readonly string[],
  homeId: string,
): ResidentFamilyComponent {
  return {
    spouseId: null,
    marriageTick: null,
    widowed: false,
    courtshipPartnerId: null,
    courtshipStartTick: null,
    parentIds: parentIds.slice(0, 2),
    childrenIds: [],
    homeId,
  };
}

/** Deterministic sex for a human birth (~50/50). */
export function residentSexForBirth(
  seed: number,
  birthTick: number,
  motherId: number,
  offspringIndex: number,
): ResidentSex {
  return hash32(seed, birthTick, motherId, offspringIndex, 0x5e7) % 2 === 0 ? "female" : "male";
}

/** Deterministic human litter size: singleton, rarely twins. */
export function conceiveHumanLitterSize(
  seed: number,
  tick: number,
  motherId: number,
  fatherId: number | null,
): number {
  const roll = (hash32(seed, tick, motherId, fatherId ?? 0, 0x1177) % 10000) / 10000;
  return roll < HUMAN_TWINS_CHANCE ? 2 : 1;
}

export interface HumanConceptionParams {
  seed: number;
  day: number;
  tick: number;
  mother: {
    eid: number;
    info: ResidentInfoComponent;
    lifecycle: ResidentLifecycleComponent;
    genome: ResidentGenomeComponent;
    needs: ResidentNeedsComponent;
    emotions: EmotionsComponent;
  };
  father: {
    eid: number;
    info: ResidentInfoComponent;
    lifecycle: ResidentLifecycleComponent;
    genome: ResidentGenomeComponent;
  };
  livingPopulation: number;
  populationTarget: number;
  populationCap: number;
  homeRoom: number;
  config: TownHumanLifecycleConfig;
}

/**
 * Deterministic daily conception chance for one married adult couple. Blends
 * population headroom (1 below target, tapering to 0 at the hard cap), housing
 * room, nutrition (hunger/thirst), happiness/sadness, parental temperament
 * (sociability/diligence/metabolism proxies) and age (later adulthood declines).
 */
export function humanConceptionChance(params: HumanConceptionParams): number {
  const { mother, father, livingPopulation, populationTarget, populationCap, homeRoom, config } =
    params;
  if (mother.lifecycle.lifeStage !== "adult" || father.lifecycle.lifeStage !== "adult") return 0;
  if (mother.lifecycle.pregnancy !== null) return 0;
  if (params.tick < mother.lifecycle.reproductionCooldownUntilTick) return 0;
  if (mother.lifecycle.sex !== "female" || father.lifecycle.sex !== "male") return 0;
  if (homeRoom <= 0) return 0;
  if (populationCap > 0 && livingPopulation >= populationCap) return 0;
  const populationFactor =
    livingPopulation < populationTarget
      ? 1
      : clamp(
          1 - (livingPopulation - populationTarget) / Math.max(1, populationCap - populationTarget),
          0.05,
          1,
        );
  const nutrition = clamp((mother.needs.hunger + mother.needs.thirst) / 200, 0, 1);
  const mood = clamp(
    (mother.emotions.joy + (100 - mother.emotions.sadness) + (100 - mother.emotions.fear) * 0.5) /
      250,
    0,
    1,
  );
  const motherTemp = mother.genome;
  const fatherTemp = father.genome;
  const temperament =
    (residentPhenotype(motherTemp, "sociability") +
      residentPhenotype(fatherTemp, "sociability") +
      residentPhenotype(motherTemp, "diligence") +
      residentPhenotype(fatherTemp, "diligence") +
      (1 - residentPhenotype(motherTemp, "metabolism")) +
      (1 - residentPhenotype(fatherTemp, "metabolism"))) /
    6;
  const elderThreshold = humanElderAgeTicks(mother.lifecycle.lifespanTicks, config);
  const ageFraction = elderThreshold > 0 ? mother.lifecycle.ageTicks / elderThreshold : 1;
  const ageFactor = ageFraction >= 0.7 ? 0.55 : 1;
  const chance =
    HUMAN_CONCEPTION_BASE_CHANCE *
    populationFactor *
    (0.45 + 0.55 * nutrition) *
    (0.45 + 0.55 * mood) *
    (0.8 + 0.4 * clamp(temperament, 0, 1)) *
    ageFactor;
  return clamp(chance, 0, 0.85);
}

export function humanGestationTicks(
  config: TownHumanLifecycleConfig = DEFAULT_TOWN_HUMAN_LIFECYCLE,
): number {
  return Math.max(1, Math.round(config.gestationDays * TOWN_TICKS_PER_DAY));
}

export function humanBirthCooldownTicks(): number {
  return HUMAN_BIRTH_COOLDOWN_DAYS * TOWN_TICKS_PER_DAY;
}

export function makeHumanPregnancy(params: {
  dueTick: number;
  conceivedTick: number;
  fatherId: string;
  fatherEntityId: number | null;
  fatherName: string;
  fatherGenome: ResidentGenomeComponent;
  litterSize: number;
}): HumanPregnancyComponent {
  return {
    dueTick: params.dueTick,
    conceivedTick: params.conceivedTick,
    fatherId: params.fatherId,
    fatherEntityId: params.fatherEntityId,
    fatherName: params.fatherName,
    fatherGenome: cloneResidentGenome(params.fatherGenome),
    litterSize: params.litterSize,
  };
}

/** First (surname) part of a Chinese resident name. */
export function residentSurname(name: string): string {
  let best = "";
  for (const surname of LAST_NAMES) {
    if (name.startsWith(surname) && surname.length > best.length) best = surname;
  }
  if (best.length > 0) return best;
  return name.length > 0 ? name[0]! : LAST_NAMES[0]!;
}

/**
 * Deterministic unique newborn name: father's surname preferred, given name
 * picked from FIRST_NAMES by hash, retrying other given names/surnames until
 * the full name is not used by any living resident.
 */
export function chooseNewbornName(params: {
  seed: number;
  birthTick: number;
  motherId: number;
  offspringIndex: number;
  preferredSurname: string;
  livingNames: ReadonlySet<string>;
}): string {
  const { seed, birthTick, motherId, offspringIndex, preferredSurname, livingNames } = params;
  const surnameOrder: string[] = [];
  const preferredIndex = LAST_NAMES.indexOf(preferredSurname);
  if (preferredIndex >= 0) surnameOrder.push(preferredSurname);
  else if (preferredSurname.length > 0) surnameOrder.push(preferredSurname);
  const surnameStart = hash32(seed, birthTick, motherId, offspringIndex, 0xa11) % LAST_NAMES.length;
  for (let i = 0; i < LAST_NAMES.length; i += 1) {
    const surname = LAST_NAMES[(surnameStart + i) % LAST_NAMES.length]!;
    if (!surnameOrder.includes(surname)) surnameOrder.push(surname);
  }
  const givenStart = hash32(seed, birthTick, motherId, offspringIndex, 0xa12) % FIRST_NAMES.length;
  for (const surname of surnameOrder) {
    for (let i = 0; i < FIRST_NAMES.length; i += 1) {
      const candidate = `${surname}${FIRST_NAMES[(givenStart + i) % FIRST_NAMES.length]!}`;
      if (!livingNames.has(candidate)) return candidate;
    }
  }
  // Pool exhausted (unreachable with population caps, 1000 combinations): deterministic suffix.
  let suffix = 1;
  for (;;) {
    const candidate = `${preferredSurname}${FIRST_NAMES[givenStart % FIRST_NAMES.length]!}${suffix}`;
    if (!livingNames.has(candidate)) return candidate;
    suffix += 1;
  }
}

/** True when two residents are close kin and may not court/marry. */
export function areCloseKin(
  idA: string,
  familyA: ResidentFamilyComponent,
  idB: string,
  familyB: ResidentFamilyComponent,
): boolean {
  if (idA === idB) return true;
  if (familyA.parentIds.includes(idB) || familyB.parentIds.includes(idA)) return true;
  if (familyA.childrenIds.includes(idB) || familyB.childrenIds.includes(idA)) return true;
  for (const parentA of familyA.parentIds) {
    if (parentA.length > 0 && familyB.parentIds.includes(parentA)) return true;
  }
  return false;
}

/** Deterministic courtship compatibility score (friends/housemates/traits/age gap/hash). */
export function courtshipCompatibilityScore(params: {
  seed: number;
  day: number;
  a: {
    id: string;
    genome: ResidentGenomeComponent;
    lifecycle: ResidentLifecycleComponent;
    prefs: ResidentPreferencesComponent;
    family: ResidentFamilyComponent;
    household: number;
  };
  b: {
    id: string;
    genome: ResidentGenomeComponent;
    lifecycle: ResidentLifecycleComponent;
    prefs: ResidentPreferencesComponent;
    family: ResidentFamilyComponent;
    household: number;
  };
}): number {
  const { seed, day, a, b } = params;
  const unit = (hash32(seed, day, hashString(a.id), hashString(b.id), 0xc0a) % 1000) / 1000;
  let score = unit * 1.5;
  if (a.prefs.friends.includes(b.id)) score += 2.5;
  if (b.prefs.friends.includes(a.id)) score += 2.5;
  if (a.household === b.household) score += 0.35;
  if (a.prefs.trait === b.prefs.trait) score += 0.4;
  if (a.prefs.favoriteSocialPlace === b.prefs.favoriteSocialPlace) score += 0.3;
  const ageGapDays = Math.abs(a.lifecycle.ageTicks - b.lifecycle.ageTicks) / TOWN_TICKS_PER_DAY;
  score -= ageGapDays / 30;
  const socDiff = Math.abs(
    residentPhenotype(a.genome, "sociability") - residentPhenotype(b.genome, "sociability"),
  );
  score -= socDiff * 0.5;
  return score;
}

export function isWorkerRole(role: ResidentRole): boolean {
  return ROLE_CATEGORY_WORKER.has(role);
}

const ROLE_CATEGORY_WORKER: ReadonlySet<ResidentRole> = new Set<ResidentRole>([
  "farmer",
  "baker",
  "fisher",
  "shopkeeper",
  "merchant",
  "tavern_keeper",
  "guard",
  "doctor",
  "teacher",
  "carpenter",
  "smith",
  "clerk",
  "tailor",
  "stablehand",
]);

export const WORKER_ROLES: readonly ResidentRole[] = [
  "farmer",
  "baker",
  "fisher",
  "shopkeeper",
  "merchant",
  "tavern_keeper",
  "guard",
  "doctor",
  "teacher",
  "carpenter",
  "smith",
  "clerk",
  "tailor",
  "stablehand",
];

export function householdCapacityReached(occupancy: number): boolean {
  return occupancy >= HUMAN_HOUSEHOLD_MAX_SIZE;
}

/** Deep-copy a pregnancy payload (keeps stored father genome immutable). */
export function cloneHumanPregnancy(pregnancy: HumanPregnancyComponent): HumanPregnancyComponent {
  return {
    dueTick: pregnancy.dueTick,
    conceivedTick: pregnancy.conceivedTick,
    fatherId: pregnancy.fatherId,
    fatherEntityId: pregnancy.fatherEntityId,
    fatherName: pregnancy.fatherName,
    fatherGenome: cloneResidentGenome(pregnancy.fatherGenome),
    litterSize: pregnancy.litterSize,
  };
}
